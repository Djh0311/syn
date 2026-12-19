import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { findExecutable, pathCandidates } from "./processHelpers";
import { killProcessTree, spawnDetachedProcess, watchProcessTree } from "./processTree";

const bridge = String.raw`
import base64, errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

def size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def emit(**frame):
    print(json.dumps(frame), flush=True)

# Adopt background jobs on Linux so they can also be waited for after shell exit.
if sys.platform.startswith("linux"):
    import ctypes
    ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)

master, slave = pty.openpty()
size(slave, int(sys.argv[1]), int(sys.argv[2]))
def controlling_tty():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

stopping = False
def stop(*_):
    global stopping
    stopping = True
signal.signal(signal.SIGTERM, stop)

shell = subprocess.Popen(sys.argv[3:], stdin=slave, stdout=slave, stderr=slave,
                         preexec_fn=controlling_tty)
os.close(slave)
os.set_blocking(master, False)
pending = bytearray()
frames = bytearray()
def read_master():
    try:
        data = os.read(master, 32768)
    except BlockingIOError:
        return False
    except OSError as e:
        if e.errno != errno.EIO:
            raise
        return False
    if data:
        emit(type="data", data=base64.b64encode(data).decode())
    return bool(data)

try:
    while not stopping and shell.poll() is None:
        readable, writable, _ = select.select([0, master], [master] if pending else [], [], 0.1)
        if master in readable and not read_master():
            break
        if master in writable:
            try:
                del pending[:os.write(master, pending[:32768])]
            except BlockingIOError:
                pass
        if 0 in readable:
            packet = os.read(0, 65536)
            if not packet:
                break
            frames.extend(packet)
            parts = frames.split(b"\n")
            frames = parts.pop()
            for line in parts:
                try:
                    frame = json.loads(line)
                except Exception:
                    continue
                if frame.get("type") == "data":
                    pending.extend(base64.b64decode(frame["data"]))
                elif frame.get("type") == "resize":
                    size(master, frame["cols"], frame["rows"])
finally:
    # Job control puts foreground/background jobs in different process groups.
    # Include adopted descendants even if they started a separate session.
    def remaining():
        rows = subprocess.check_output(["/bin/ps", "-eo", "pid=,ppid="]).splitlines()
        children = {}
        for row in rows:
            pid, parent = map(int, row.split())
            children.setdefault(parent, []).append(pid)
        found = set()
        stack = children.get(os.getpid(), [])[:]
        for row in rows:
            pid = int(row.split()[0])
            try:
                if os.getsid(pid) == shell.pid:
                    stack.append(pid)
            except OSError:
                pass
        while stack:
            pid = stack.pop()
            if pid not in found:
                found.add(pid)
                stack.extend(children.get(pid, []))
        return found

    code = shell.poll()
    while True:
        for pid in remaining():
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        code = shell.wait() if code is None else code
        try:
            # A child may have forked between the snapshot and the signal.
            # Rescan after adoption instead of blocking on an unsignalled job.
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            break
        time.sleep(0.01)
    while read_master():
        pass
    os.close(master)
    emit(type="exit", exitCode=code if code >= 0 else 128-code)
`;

interface PtyOptions {
  cwd: string;
  shell: string;
  args?: string[];
  cols?: number;
  rows?: number;
  env?: NodeJS.ProcessEnv;
  pythonPath?: string;
  onData(data: string): void;
  onExit(exitCode: number): void;
}

export function spawnPty(options: PtyOptions) {
  if (process.platform === "win32") throw Error("内置 PTY 需要 Linux、WSL 或 macOS 内核");
  const pythonBin =
    options.pythonPath ??
    findExecutable(
      [
        process.env.SYN_PYTHON3_BIN,
        "/usr/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
        ...pathCandidates("python3"),
      ].filter((p): p is string => Boolean(p)),
    ) ??
    "python3";
  const child = spawnDetachedProcess(pythonBin, [
    "-I", "-u", "-c", bridge, String(options.cols ?? 80), String(options.rows ?? 24),
    options.shell, ...(options.args ?? []),
  ], options.cwd, options.env, Boolean(options.env));
  watchProcessTree(child);
  const decoder = new StringDecoder("utf8");
  let exitCode: number | undefined;
  let cleanup: Promise<void> | undefined;
  const cleanupTree = () => cleanup ??= killProcessTree(child);
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const frame = JSON.parse(line);
      if (frame.type === "data") {
        const data = decoder.write(Buffer.from(frame.data, "base64"));
        if (data) options.onData(data);
      } else if (frame.type === "exit") exitCode = frame.exitCode;
    } catch (err) {
      console.warn("PTY 输出帧解析失败:", err);
    }
  });
  child.stderr.setEncoding("utf8").on("data", data => options.onData(String(data)));
  child.on("error", error => options.onData(error.message));
  child.stdin.on("error", () => {}); // The bridge can exit with input in flight.
  const closed = new Promise<void>((resolve, reject) => child.once("close", code => {
    const tail = decoder.end();
    if (tail) options.onData(tail);
    cleanupTree().then(() => {
      options.onExit(exitCode ?? code ?? 1);
      resolve();
    }).catch(reject);
  }));
  void closed.catch(() => {}); // kill() also reports cleanup errors to the caller.
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + "\n");
  return {
    pid: child.pid,
    write: (data: string) => send({ type: "data", data: Buffer.from(data).toString("base64") }),
    resize: (cols: number, rows: number) => send({ type: "resize", cols, rows }),
    async kill() {
      await cleanupTree();
      await closed;
    },
  };
}
