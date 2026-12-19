import { createBlackboxLogger, installCrashHandlers, mirrorProcessOutput } from "../shared/blackbox";
import net from "node:net";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { findTailscaleIPv4 as findBridgeListenIPv4 } from "../main/services";
import { getAppVersion, isAlreadyRunningError, resolveAlreadyRunningExitCode, resolveVersionedScript,
  validateServiceArgs } from "../shared/serviceUnit";

export { findBridgeListenIPv4 };
interface BridgeOptions {
  listenHost?: string;
  listenPort?: number;
  targetHost?: string;
  targetPort?: number;
  onError?: (error: Error) => void;
}

export async function startTcpBridge(options: BridgeOptions = {}) {
  const {
    listenHost = "127.0.0.1",
    listenPort = 18940,
    targetHost = "127.0.0.1",
    targetPort = 18940,
  } = options;
  const peers = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    // Identical endpoints would forward each accepted connection back into this listener.
    if (client.localAddress === targetHost && client.localPort === targetPort) {
      client.destroy();
      return;
    }
    const target = net.createConnection({ host: targetHost, port: targetPort, allowHalfOpen: true });
    for (const socket of [client, target]) {
      peers.add(socket);
      socket.on("error", error => {
        options.onError?.(error);
        client.destroy();
        target.destroy();
      });
      socket.on("close", () => {
        peers.delete(socket);
        (socket === client ? target : client).destroy();
      });
    }
    client.pipe(target);
    target.pipe(client);
  });
  server.listen(listenPort, listenHost);
  await once(server, "listening");
  return {
    server,
    port: (server.address() as net.AddressInfo).port,
    dispose: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const peer of peers) peer.destroy();
      }),
  };
}
interface SupervisionOptions extends BridgeOptions {
  pollMs?: number;
  nics?: typeof os.networkInterfaces;
  selectAddress?: typeof findBridgeListenIPv4;
  onListening?: (host: string, port: number) => void;
}

function checkedPollMs(pollMs = 5000) {
  if (!Number.isInteger(pollMs) || pollMs < 1 || pollMs > 2 ** 31 - 1) throw Error("Invalid poll interval");
  return pollMs;
}

export function startSupervisedBridge(options: SupervisionOptions = {}) {
  const pollMs = checkedPollMs(options.pollMs);
  const controller = new AbortController();
  const { signal } = controller;
  async function supervise() {
    let active: Awaited<ReturnType<typeof startTcpBridge>> | undefined;
    let boundHost: string | undefined;
    let failure: Error | undefined;
    let backoff = pollMs;
    let emptyPolls = 0;
    try {
      while (!signal.aborted) {
        let wait = pollMs;
        try {
          if (failure) throw failure;
          const host = options.listenHost ?? (options.selectAddress ?? findBridgeListenIPv4)(
            (options.nics ?? os.networkInterfaces)(), process.platform);
          if (active && !active.server.listening) throw Error("Bridge listener closed");
          emptyPolls = host ? 0 : emptyPolls + 1;
          if (active && host !== boundHost && (host || emptyPolls >= 3)) {
            await active.dispose();
            active = undefined;
          }
          if (active || !host) backoff = pollMs;
          if (host && !active && !signal.aborted) {
            active = await startTcpBridge({ ...options, listenHost: host });
            boundHost = host;
            active.server.on("error", error => { failure = error; });
            options.onListening?.(host, active.port);
          }
        } catch (error) {
          failure = undefined;
          options.onError?.(error instanceof Error ? error : new Error(String(error)));
          await active?.dispose();
          active = undefined;
          wait = backoff;
          backoff = Math.min(Math.max(pollMs, 60_000), backoff * 2);
        }
        try { await delay(wait, undefined, { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
      }
    } finally {
      await active?.dispose();
    }
  }
  const done = supervise();
  return { done, dispose() { controller.abort(); return done; } };
}

interface TaskOptions {
  nodeBin: string;
  scriptPath: string;
  listenPort: number;
  targetHost: string;
  targetPort: number;
  user?: string;
  listenHost?: string;
  pollMs?: number;
  logDir?: string;
}

function checkTaskStrings(options: Record<string, unknown>) {
  validateServiceArgs(options);
  if (Object.values(options).some(value => typeof value === "string" && /\p{Cc}/u.test(value)))
    throw Error("Control character in task configuration");
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

// Exec.Arguments uses Windows argv quoting after the scheduler decodes the XML.
function windowsArg(value: string) {
  if (value && !/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
}

export function renderWindowsBridgeTaskXml(options: TaskOptions) {
  checkTaskStrings({ ...options });
  const args = [options.scriptPath, "--watch", "--listen-port", String(options.listenPort),
    "--target-host", options.targetHost, "--target-port", String(options.targetPort)];
  args.push("--already-running-ok");
  if (options.listenHost) args.push("--listen-host", options.listenHost);
  if (options.pollMs !== undefined) args.push("--poll-ms", String(options.pollMs));
  if (options.logDir) args.push("--log-dir", options.logDir);
  const user = options.user ? '<UserId>' + xml(options.user) + '</UserId>' : '';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled>${user}</LogonTrigger></Triggers>
  <Principals><Principal id="Author">${user}<LogonType>S4U</LogonType></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>${xml(options.nodeBin)}</Command>
    <Arguments>${xml(args.map(windowsArg).join(" "))}</Arguments>
  </Exec></Actions>
</Task>`;
}

function port(value: string | undefined, minimum = 1) {
  const n = Number(value ?? 18940);
  if (!Number.isInteger(n) || n < minimum || n > 65535) throw Error("Invalid TCP port");
  return n;
}

let logger = createBlackboxLogger({ name: "bridge" });
export function bridgeTaskUser(user: string | undefined, platform = process.platform, env = process.env) {
  return user ?? (platform === "win32" && env.USERDOMAIN && env.USERNAME ? env.USERDOMAIN + "\\" + env.USERNAME : undefined);
}

async function main() {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;
  const { values } = parseArgs({ options: {
    "listen-host": string, "listen-port": string, "target-host": string, "target-port": string,
    "log-dir": string, "data-dir": string, "node-bin": string, "script-path": string,
    "print-service": string, "print-task": boolean, version: string, user: string,
    watch: boolean, "already-running-ok": boolean, "poll-ms": string, help: boolean,
  } });
  if (values.help) {
    console.log("syn-v2 bridge [--watch] [--poll-ms MS] [--listen-host HOST] [--listen-port PORT] [--target-host HOST] [--target-port PORT] [--log-dir DIR]\n" +
      "  --print-service windows-task | --print-task [--user USER] [--node-bin FILE] [--script-path FILE] [--data-dir DIR] [--version VERSION]");
    return;
  }
  logger = createBlackboxLogger({ name: "bridge", logsDir: values["log-dir"], dataDir: values["data-dir"] });
  const listenPort = port(values["listen-port"], 0), targetPort = port(values["target-port"]);
  const targetHost = values["target-host"] ?? "127.0.0.1", listenHost = values["listen-host"];
  const pollMs = values["poll-ms"] === undefined ? undefined : checkedPollMs(Number(values["poll-ms"]));
  if (values["print-task"] || values["print-service"] !== undefined) {
    checkTaskStrings(values);
    if (values["print-service"] !== undefined && values["print-service"] !== "windows-task") throw Error("Expected windows-task");
    if (process.platform !== "win32" && !values["script-path"] && !values["data-dir"]) {
      console.error("跨系统生成计划任务需要显式提供 Windows 路径（--data-dir 或 --script-path）");
      process.exitCode = 1;
      return;
    }
    values.user = bridgeTaskUser(values.user);
    if (!values.user?.trim() && (process.platform === "win32" || !values["script-path"])) {
      console.error("生成计划任务需要显式提供 --user DOMAIN\\USERNAME");
      process.exitCode = 1;
      return;
    }
    const win = path.win32;
    const dataDir = values["data-dir"] ?? process.env.SYN_V2_DATA_DIR ?? win.join(os.homedir(), ".syn-v2");
    const scriptPath = values["script-path"] ?? win.normalize(resolveVersionedScript(dataDir, values.version ?? getAppVersion(), "bridge.cjs"));
    const nodeBin = values["node-bin"] ?? (process.platform === "win32" ? process.execPath : "C:\\Program Files\\nodejs\\node.exe");
    console.log(renderWindowsBridgeTaskXml({ nodeBin, scriptPath, listenHost, listenPort, targetHost, targetPort,
      pollMs, user: values.user, logDir: values["log-dir"] ?? win.join(dataDir, "logs") }));
    return;
  }
  // Task Scheduler restarts every failed exit. Treat a duplicate as success only for this invocation.
  if (values["already-running-ok"]) process.env.SYN_V2_ALREADY_RUNNING_EXIT_CODE = "0";
  installCrashHandlers(logger, { component: "bridge" });
  mirrorProcessOutput(logger);
  const options = { listenHost, listenPort, targetHost, targetPort, pollMs,
    onError: (error: Error) => logger.write("error", error.message),
    onListening: (host: string, boundPort: number) => console.log(`syn-v2 bridge listening on ${host}:${boundPort}`),
  };
  if (values.watch) {
    const bridge = startSupervisedBridge(options);
    const stop = () => { void bridge.dispose().catch(() => {}); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try { await bridge.done; }
    finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
  } else {
    const bridge = await startTcpBridge(options);
    options.onListening(listenHost ?? "127.0.0.1", bridge.port);
    const stop = () => void bridge.dispose();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
}
if (
  process.argv[1] &&
  (pathToFileURL(process.argv[1]).href === import.meta.url ||
    /[\\/]bridge\.cjs$/i.test(process.argv[1]))
)
  void main().catch(error => {
    logger.write("error", "Bridge startup failed " + error);
    console.error("Bridge startup failed");
    process.exitCode = isAlreadyRunningError(error) ? resolveAlreadyRunningExitCode() : 1;
  });
