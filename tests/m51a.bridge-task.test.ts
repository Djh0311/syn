import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startSupervisedBridge } from "../src/bridge/winWslBridge";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "syn-bridge-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
function cli(...args: string[]) {
  return promisify(execFile)(process.execPath, [path.resolve("dist/main/bridge.cjs"), ...args], {
    cwd: dir, timeout: 5000, env: { ...process.env, SYN_V2_DATA_DIR: dir, SYN_V2_ALREADY_RUNNING_EXIT_CODE: "78" },
  });
}
async function listen(server: net.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}
function close(server: net.Server) {
  return new Promise<void>(resolve => server.close(() => resolve()));
}
test("waits for the adapter, forwards bytes, rebinds after adapter loss and stops polling", async () => {
  const echo = net.createServer(socket => socket.pipe(socket));
  const targetPort = await listen(echo);
  let available = false;
  const nic: NetworkInterfaceInfo = { address: "127.0.0.1", family: "IPv4", internal: true,
    netmask: "255.0.0.0", mac: "", cidr: "127.0.0.1/8" };
  let transient = 0;
  const nics = vi.fn(() => {
    if (transient > 0) { transient--; return {}; }
    return available ? { test: [nic] } : {};
  });
  const onListening = vi.fn((_host: string, _port: number) => {});
  const bridge = startSupervisedBridge({ nics, selectAddress: interfaces => interfaces.test?.[0].address,
    listenPort: 0, targetPort, pollMs: 10, onListening });
  try {
    await vi.waitFor(() => expect(nics.mock.calls.length).toBeGreaterThan(1));
    expect(onListening).not.toHaveBeenCalled();
    available = true;
    await vi.waitFor(() => expect(onListening).toHaveBeenCalledTimes(1));
    const port = onListening.mock.calls[0][1];
    const client = net.connect(port, "127.0.0.1");
    try {
      client.write("bridge probe");
      expect(String((await once(client, "data"))[0])).toBe("bridge probe");
      transient = 2;
      await vi.waitFor(()=>expect(transient).toBe(0));
      client.write("after two missing samples");
      expect(String((await once(client,"data"))[0])).toBe("after two missing samples");
      expect(onListening).toHaveBeenCalledTimes(1);
      const closed = once(client, "close");
      available = false;
      await closed;
    } finally { client.destroy(); }
    available = true;
    await vi.waitFor(() => expect(onListening).toHaveBeenCalledTimes(2));
  } finally {
    await bridge.dispose();
    await close(echo);
  }
  const count = nics.mock.calls.length;
  await delay(40);
  expect(nics).toHaveBeenCalledTimes(count);
});

test("watch retries a busy port and binds after the original listener releases it", async () => {
  const owner = net.createServer();
  const port = await listen(owner);
  const args = ["--listen-host", "127.0.0.1", "--listen-port", String(port)];
  let child;
  try {
    await expect(cli(...args)).rejects.toMatchObject({ code: 78 });
    child = spawn(process.execPath, [path.resolve("dist/main/bridge.cjs"), ...args,
      "--watch", "--already-running-ok", "--poll-ms", "40", "--log-dir", dir],
      {cwd:dir, stdio:["ignore","pipe","pipe"], env:{...process.env, HOME:dir, SYN_V2_DATA_DIR:dir}});
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    await vi.waitFor(async () => expect(await readFile(path.join(dir,"bridge.log"),"utf8")).toContain("EADDRINUSE"));
    expect(child.exitCode).toBeNull();
    await close(owner);
    await vi.waitFor(() => expect(output).toContain("listening on 127.0.0.1:" + port));
  } finally {
    if (owner.listening) await close(owner);
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child,"close");
      child.kill("SIGTERM");
      await closed;
    }
  }
});

test.skipIf(process.platform === "win32")("cross-system task generation requires an explicit Windows path", async () => {
  for (const args of [["--print-task"], ["--print-service","windows-task"]]) {
    await expect(cli(...args)).rejects.toMatchObject({ code:1, stdout:"",
      stderr:expect.stringContaining("跨系统生成计划任务需要显式提供 Windows 路径") });
  }
});

test("both task switches generate escaped login task XML with a versioned bridge", async () => {
  const args = ["--data-dir", "D:\\data & <syn>", "--version", "3.1", "--node-bin", "D:\\Node & Co\\node.exe",
    "--user", "A&B", "--target-port", "12345"];
  const { stdout } = await cli("--print-service", "windows-task", ...args);
  expect((await cli("--print-task", ...args)).stdout).toBe(stdout);
  for (const part of ["<LogonTrigger>", "<UserId>A&amp;B</UserId>", "<ExecutionTimeLimit>PT0S",
    "<MultipleInstancesPolicy>IgnoreNew", "<RestartOnFailure>", "<Hidden>true</Hidden>",
    "<DisallowStartIfOnBatteries>false", "<StopIfGoingOnBatteries>false",
    "<Command>D:\\Node &amp; Co\\node.exe</Command>",
    "&quot;D:\\data &amp; &lt;syn&gt;\\versions\\3.1\\bridge.cjs&quot;",
    "--watch --listen-port 18940 --target-host 127.0.0.1 --target-port 12345", "--already-running-ok"]) {
    expect(stdout).toContain(part);
  }
  expect((await cli("--print-task", "--script-path", "D:\\custom.cjs")).stdout).toContain("D:\\custom.cjs");
  for (const bad of ["bad\npath", "bad\tpath"]) {
    await expect(cli("--print-task", "--script-path", bad)).rejects.toMatchObject({ code: 1, stdout: "" });
  }
});
