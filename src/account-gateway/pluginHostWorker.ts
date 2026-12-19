import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeStreamToBlackbox } from "../shared/blackbox";
import { type FromWorker, type ToWorker } from "./pluginWorker";
import {
  CHILD_ENV_KEYS,
  FRAMING_HEADERS,
  MAX_FRAME,
  PluginTimeoutError,
  WorkerTerminatedError,
  type Child,
  type HostOptions,
  type Pending,
  type PluginWorkerStatus,
  type Source,
  type WorkerRec,
} from "./pluginHostTypes";

// One process-level safety net kills groups still alive at parent exit.
// Hosts without an explicit close must not hold the event loop open.
const liveGroups = new Set<Child>();
let exitHookArmed = false;

function killGroup(child: Child, log?: (message: string) => void) {
  try {
    if (process.platform === "win32") child.kill();
    else if (typeof child.pid === "number") process.kill(-child.pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") log?.(String(e));
  }
}

function trackGroup(child: Child) {
  liveGroups.add(child);
  if (!exitHookArmed) {
    exitHookArmed = true;
    process.once("exit", () => {
      for (const c of liveGroups) killGroup(c);
    });
  }
}

function workerArgs(options: HostOptions): string[] {
  if (options.workerEntry) return [resolve(options.workerEntry), "--plugin-worker"];
  const argvEntry = process.argv[1];
  if (argvEntry && basename(argvEntry) === "account-gateway.cjs")
    return [argvEntry, "--plugin-worker"];
  const bundle = fileURLToPath(
    new URL("../../dist/main/account-gateway.cjs", import.meta.url),
  );
  if (existsSync(bundle)) return [bundle, "--plugin-worker"];
  const worker = new URL("./pluginWorker.ts", import.meta.url).href;
  return [
    "--input-type=module",
    "--eval",
    `import { runPluginWorker } from ${JSON.stringify(worker)}; await runPluginWorker();`,
  ];
}

export interface WorkerHostAdapter {
  readonly workers: Map<Source, WorkerRec>;
  readonly statuses: Map<Source, PluginWorkerStatus>;
  readonly reaping: Set<Promise<void>>;
  isClosed(): boolean;
  cooldownMs(): number;
  onWorkerSpawned(source: Source): void;
  recordCrashCooldownMs(source: Source): number;
  log(level: "warn" | "error", message: string): void;
  onWorkerFrame(rec: WorkerRec, frame: FromWorker): void;
  settleOk(p: Pending, value: unknown): void;
  failCall(p: Pending, error: unknown): void;
  finishPending(p: Pending): void;
  markOutcome(p: Pending, ok: boolean, error?: unknown): void;
  resetStreamIdle(p: Pending): void;
}

export function refWorkerHandles(rec: WorkerRec, ref: boolean) {
  const child = rec.child;
  if (!child) return;
  const apply = (target: unknown) => {
    const handle = target as { ref?(): void; unref?(): void } | undefined;
    try {
      if (ref) handle?.ref?.();
      else handle?.unref?.();
    } catch {
      /* Optional handle. */
    }
  };
  if (ref) {
    apply(child);
    for (const s of [child.stdin, child.stdout, child.stderr]) apply(s);
  } else {
    for (const s of [child.stdin, child.stdout, child.stderr]) apply(s);
    apply(child);
  }
}

export function writeWorkerFrame(
  rec: WorkerRec,
  frame: ToWorker,
  host: WorkerHostAdapter,
): boolean {
  const child = rec.child;
  if (!child || rec.retired) return false;
  let line: string;
  try {
    line = JSON.stringify(frame) + "\n";
  } catch {
    return false;
  }
  if (line.length > MAX_FRAME) return false;
  try {
    child.stdin.write(line, (err) => {
      if (err && !rec.retired)
        retireWorkerProcess(rec, { crash: true, reason: "stdin write" }, host);
    });
    return true;
  } catch {
    return false;
  }
}

export function spawnWorkerProcess(
  configHome: string,
  options: HostOptions,
  source: Source,
  host: WorkerHostAdapter,
): WorkerRec {
  const existing = host.workers.get(source);
  if (existing && !existing.retired) return existing;
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  const child = spawn(process.execPath, workerArgs(options), {
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env,
  });
  const rec: WorkerRec = {
    source,
    child,
    pending: new Map(),
    partial: "",
    retired: false,
  };
  host.workers.set(source, rec);
  host.onWorkerSpawned(source);
  host.statuses.get(source)!.pid = child.pid ?? null;
  trackGroup(child);
  const tag = (level: "warn" | "error", message: string) =>
    host.log(level, `${source} ${message}`);
  pipeStreamToBlackbox(
    child.stderr,
    { write: (_, line) => tag("warn", line) },
    "stderr",
  );
  const lost = (reason: string) => {
    if (rec.retired) return;
    if (!host.isClosed()) tag("error", reason);
    retireWorkerProcess(rec, { crash: true, reason }, host);
  };
  child.once("error", (e) => lost("spawn " + e.message));
  child.once("exit", (code, signal) =>
    lost(`exit code=${code} signal=${signal}`),
  );
  child.stdin.on("error", () => lost("stdin"));
  child.stdout.once("end", () => lost("stdout closed"));
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    if (rec.retired) return;
    rec.partial += data;
    if (rec.partial.length > MAX_FRAME) {
      lost("frame bound");
      return;
    }
    let index: number;
    while ((index = rec.partial.indexOf("\n")) >= 0) {
      const line = rec.partial.slice(0, index);
      rec.partial = rec.partial.slice(index + 1);
      if (!line) continue;
      let frame: FromWorker;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        host.onWorkerFrame(rec, frame);
      } catch (e) {
        tag("error", e instanceof Error ? e.message : "frame");
      }
    }
  });
  refWorkerHandles(rec, false);
  writeWorkerFrame(rec, {
    type: "init",
    source,
    configHome,
    hasPersistence: !!options.setAuth,
  }, host);
  return rec;
}

export function retireWorkerProcess(
  rec: WorkerRec,
  opts: { crash?: boolean; closing?: boolean; reason: string },
  host: WorkerHostAdapter,
) {
  if (rec.retired) return;
  rec.retired = true;
  if (host.workers.get(rec.source) === rec) host.workers.delete(rec.source);
  const st = host.statuses.get(rec.source)!;
  st.pid = null;
  if (opts.crash) {
    st.crashCount++;
    st.state = "degraded";
    st.cooldownUntil = Date.now() + host.recordCrashCooldownMs(rec.source);
  }
  const child = rec.child;
  rec.child = undefined;
  for (const p of [...rec.pending.values()]) {
    const error = p.timeoutInitiator
      ? new PluginTimeoutError()
      : new WorkerTerminatedError(
          opts.closing ? "Plugin host closed" : "Plugin worker terminated",
        );
    host.failCall(p, error);
    host.finishPending(p);
  }
  if (child) {
    child.stdout.removeAllListeners("data");
    try {
      child.stdin.end();
    } catch {
      /* Already destroyed. */
    }
    const reap = new Promise<void>((resolve) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        child.off("exit", finish);
        child.off("error", finish);
        resolve();
      };
      const timer = setTimeout(finish, 5000);
      child.once("exit", finish);
      child.once("error", finish);
    }).finally(() => {
      liveGroups.delete(child);
      host.reaping.delete(reap);
    });
    host.reaping.add(reap);
    killGroup(child, (m) => host.log("error", `${rec.source} ${m}`));
  }
  if (opts.closing) st.state = "stopped";
}

export function handleWorkerHead(
  rec: WorkerRec,
  p: Pending,
  frame: {
    status: number;
    statusText: string;
    headers: [string, string][];
    body: boolean;
  },
  host: WorkerHostAdapter,
) {
  if (p.settled || p.interrupted) return;
  const headers = new Headers();
  if (Array.isArray(frame.headers))
    for (const pair of frame.headers)
      if (
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string" &&
        !FRAMING_HEADERS.has(pair[0].toLowerCase())
      ) {
        try {
          headers.append(pair[0], pair[1]);
        } catch {
          /* Skip malformed header pairs. */
        }
      }
  try {
    const response = new Response(frame.body === true ? p.stream! : null, {
      status: Number.isSafeInteger(frame.status) ? frame.status : 502,
      statusText: typeof frame.statusText === "string" ? frame.statusText : "",
      headers,
    });
    host.settleOk(p, response);
    host.resetStreamIdle(p);
  } catch (e) {
    host.failCall(p, e);
    p.interrupted = true;
    if (!rec.retired) writeWorkerFrame(rec, { type: "cancel", id: p.id }, host);
  }
}

export function tapInProcessBody(
  p: Pending,
  body: ReadableStream<Uint8Array>,
  host: WorkerHostAdapter,
) {
  const reader = body.getReader();
  const aborted = () =>
    new Promise<never>((_, reject) => {
      const s = p.composite!;
      if (s.aborted) reject(s.reason);
      else
        s.addEventListener("abort", () => reject(s.reason), { once: true });
    });
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      p.controller = controller;
      p.streamOpen = true;
    },
    pull: async (controller) => {
      try {
        const { done, value } = await Promise.race([reader.read(), aborted()]);
        if (p.done) return;
        if (done) {
          try {
            controller.close();
          } catch {
            /* Closed already. */
          }
          host.finishPending(p);
          host.markOutcome(p, true);
        } else {
          controller.enqueue(value);
          host.resetStreamIdle(p);
        }
      } catch (e) {
        try {
          controller.error(e);
        } catch {
          /* Closed already. */
        }
        if (!p.done) {
          host.finishPending(p);
          if (!p.interrupted) host.markOutcome(p, false, e);
        }
      }
    },
    cancel: (reason) => {
      p.interrupted = true;
      host.finishPending(p);
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}
