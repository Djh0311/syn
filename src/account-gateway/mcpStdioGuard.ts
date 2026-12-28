import { pipeStreamToBlackbox, redactSecrets } from "../shared/blackbox";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Row } from "../infra/gateway/storage";

export type McpLog = (level: "info" | "warn" | "error", message: string) => void;
type Child = ChildProcessByStdio<Writable, Readable, Readable>;
type Pending = {
  resolve: (r: Row) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};
export type StdioMcpOptions = {
  env?: () => Record<string, string> | undefined;
  inlineSource?: string;
  redact?: (text: string) => string;
  redactValue?: <T>(value: T) => T;
};

class Disconnected extends Error {}

export const initFrame = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "syn-account-gateway", version: "1" },
  },
};

const safeReplay = (method: string) =>
  method === "initialize" ||
  method === "ping" ||
  method.startsWith("notifications/");

export class StdioMcpGuard {
  private child?: Child;
  private exits = new Set<Promise<void>>();
  async closeAndWait() {
    this.close();
    await Promise.all(this.exits);
  }
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private handshake?: Promise<Row>;
  private disposed = false;
  private ready = false;
  private retryAt = 0;
  constructor(
    private command: string,
    private args: string[],
    private initMs = 180000,
    private requestMs = 90000,
    private cwd?: string,
    private onLog?: McpLog,
    private options?: StdioMcpOptions,
  ) {}
  get running() {
    return this.ready;
  }
  private retire(child: Child, error: Error) {
    if (this.child !== child) return;
    this.child = undefined;
    this.ready = false;
    this.handshake = undefined;
    if (child.pid) {
      try {
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }
  close() {
    this.disposed = true;
    if (this.child) this.retire(this.child, Error("Closed"));
  }
  private redact(text: string) {
    return this.options?.redact?.(redactSecrets(text)) ?? redactSecrets(text);
  }
  private start() {
    if (this.disposed) throw Error("Closed");
    if (Date.now() < this.retryAt) throw Error("MCP cooling down");
    const sealed = this.options?.env?.() ?? {};
    const env: Record<string, string> = {};
    for (const key of [
      "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE",
      "TERM", "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
      "NODE_ENV", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
      "http_proxy", "https_proxy", "all_proxy", "no_proxy",
      "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "COMSPEC", "PATHEXT",
    ]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, sealed);
    const isNodeExe = (arg: string) => {
      const base = path.posix.basename(arg.trim().replace(/\\/g, "/")).toLowerCase();
      return base === "node" || base === "node.exe";
    };
    const effectiveArgs =
      isNodeExe(this.command) && this.args.length >= 2 && isNodeExe(this.args[0]!)
        ? this.args.slice(1)
        : this.args;
    const source = this.options?.inlineSource;
    const options = { cwd: this.cwd, detached: process.platform !== "win32", env };
    const child = source === undefined
      ? spawn(this.command, effectiveArgs, { ...options, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(this.command, effectiveArgs, { ...options, stdio: ["pipe", "pipe", "pipe", "ipc"] }) as Child;
    this.child = child;
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    this.exits.add(exited);
    void exited.then(() => this.exits.delete(exited));
    const lost = () => this.retire(child, new Disconnected("MCP disconnected"));
    const log = (level: "warn" | "error", message: string) => {
      try { this.onLog?.(level, this.redact(message)); } catch { /* Optional diagnostic sink. */ }
    };
    pipeStreamToBlackbox(child.stderr, {
      write: (_, line) => {
        log("warn", "stderr " + line);
      },
    }, "stderr");
    child.once("error", error => { log("error", "spawn failed " + this.redact(error.message)); lost(); });
    child.once("exit", (code, signal) => {
      if (!this.disposed && (code !== 0 || signal)) log("error", `exitCode=${code} signal=${signal}`);
      lost();
    });
    child.stdin.on("error", lost);
    child.stdout.once("end", lost);
    let raw = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      if (this.child !== child) return;
      raw += data;
      if (raw.length > 8 * 1024 * 1024) {
        this.retire(child, Error("Frame too large"));
        return;
      }
      for (let i; (i = raw.indexOf("\n")) >= 0; ) {
        const line = raw.slice(0, i);
        raw = raw.slice(i + 1);
        let reply: Row;
        try {
          reply = JSON.parse(line);
        } catch {
          continue;
        }
        if (reply?.method || reply?.jsonrpc !== "2.0") continue;
        const p = this.pending.get(reply.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(reply.id);
          p.resolve(reply);
        }
      }
    });
    if (source !== undefined) child.send(source, error => {
      if (error) {
        log("error", "inline MCP script delivery failed");
        lost();
      }
    });
    return child;
  }
  private send(child: Child, frame: Row): Promise<Row> {
    if (this.child !== child) return Promise.reject(new Disconnected());
    if (frame.id === undefined)
      return new Promise((resolve, reject) =>
        child.stdin.write(JSON.stringify(frame) + "\n", (e) =>
          e ? reject(new Disconnected()) : resolve({}),
        ),
      );
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.retryAt = Date.now() + 30000;
          this.retire(child, Error("MCP deadline exceeded"));
        },
        frame.method === "initialize" ? this.initMs : this.requestMs,
      );
      this.pending.set(id, {
        resolve: (r) => {
          // F-002: Business MCP tool call & list payloads MUST pass through verbatim.
          resolve({ ...r, id: frame.id });
        },
        reject,
        timer,
      });
      child.stdin.write(JSON.stringify({ ...frame, id }) + "\n");
    });
  }
  async request(frame: Row) {
    for (let attempt = 0; ; attempt++) {
      let sent = false;
      try {
        const child = this.child ?? this.start();
        const init = frame.method === "initialize" ? frame : initFrame;
        this.handshake ??= this.send(child, init).then(async (r) => {
          if (r.error) {
            this.retire(child, Error("Initialize failed"));
            throw Error("Initialize failed");
          }
          await this.send(child, {
            jsonrpc: "2.0",
            method: "notifications/initialized",
          });
          this.ready = this.child === child;
          return r;
        });
        const hello = await this.handshake;
        if (frame.method === "initialize") return { ...hello, id: frame.id };
        if (frame.method === "notifications/initialized") return {};
        sent = true;
        return await this.send(child, frame);
      } catch (e) {
        if (e instanceof Disconnected && attempt >= 2)
          this.retryAt = Date.now() + 30000;
        if (
          !(e instanceof Disconnected) ||
          attempt >= 2 ||
          (sent && !safeReplay(frame.method))
        )
          throw e;
      }
    }
  }
}
