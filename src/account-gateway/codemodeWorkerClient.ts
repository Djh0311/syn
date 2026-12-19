import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeStreamToBlackbox, redactSecrets } from "../shared/blackbox";
import {
  resolveSynHubCodeModeLimits,
  type SynHubCodeModeSettings,
} from "../shared/contracts/synHubCodeMode";
import type {
  ParentToWorkerFrame,
  WorkerBlockedTool,
  WorkerCatalogTool,
  WorkerExecutionReport,
  WorkerToParentFrame,
} from "./codemodeWorker";
import type { McpLog } from "./mcpStdioGuard";
import { CHILD_ENV_KEYS, MAX_FRAME, type Child } from "./pluginHostTypes";

const DEFAULT_IDLE_RECYCLE_MS = 5 * 60_000;
const WORKER_MEMORY_CAP_ARG = "--max-old-space-size=384";
const HOST_WATCHDOG_GRACE_MS = 5_000;

const liveCodeModeChildren = new Set<Child>();
let exitCleanupRegistered = false;

function registerExitCleanup(child: Child): void {
  liveCodeModeChildren.add(child);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once("exit", () => {
      for (const c of liveCodeModeChildren) {
        try {
          c.kill();
        } catch (err) {
          void err;
        }
      }
    });
  }
}

export function rewriteAsarToUnpacked(candidatePath: string): string {
  return candidatePath.replace(/([/\\])app\.asar([/\\])/i, "$1app.asar.unpacked$2");
}

export function resolveCodeModeWorkerPath(options?: {
  workerPath?: string;
  argv1?: string;
  moduleUrl?: string;
  cwd?: string;
  exists?: (filePath: string) => boolean;
}): string {
  if (options?.workerPath && options.workerPath.trim()) {
    return rewriteAsarToUnpacked(resolve(options.workerPath.trim()));
  }

  const checkExists = options?.exists ?? existsSync;
  const candidates: string[] = [];

  const pushCandidate = (rawPath: string) => {
    const unpacked = rewriteAsarToUnpacked(rawPath);
    if (!candidates.includes(unpacked)) candidates.push(unpacked);
    if (!candidates.includes(rawPath)) candidates.push(rawPath);
  };

  const argv1 = options?.argv1 ?? process.argv[1];
  if (argv1 && typeof argv1 === "string") {
    pushCandidate(join(dirname(resolve(argv1)), "codemode-worker.mjs"));
  }

  const moduleUrl = options?.moduleUrl ?? import.meta.url;
  try {
    const selfFile = fileURLToPath(moduleUrl);
    const selfDir = dirname(selfFile);
    pushCandidate(join(selfDir, "codemode-worker.mjs"));
    pushCandidate(resolve(selfDir, "../../dist/main/codemode-worker.mjs"));
  } catch (err) {
    void err;
  }

  const baseCwd = options?.cwd ?? process.cwd();
  pushCandidate(resolve(baseCwd, "dist/main/codemode-worker.mjs"));

  for (const candidate of candidates) {
    if (checkExists(candidate)) return candidate;
  }

  return candidates[0] ?? resolve(baseCwd, "dist/main/codemode-worker.mjs");
}

export function buildCodeModeSpawnSpec(options?: {
  workerPath?: string;
  execPath?: string;
  electronVersion?: string;
  electronRunAsNode?: boolean;
}): {
  command: string;
  args: string[];
  env: Record<string, string>;
  workerScriptPath: string;
} {
  const workerScriptPath = resolveCodeModeWorkerPath({ workerPath: options?.workerPath });
  const command = options?.execPath ?? process.execPath;
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  const electronVer = options?.electronVersion ?? process.versions.electron;
  if (electronVer || process.env.ELECTRON_RUN_AS_NODE === "1" || options?.electronRunAsNode === true) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return {
    command,
    args: [WORKER_MEMORY_CAP_ARG, workerScriptPath],
    env,
    workerScriptPath,
  };
}

export type CodeModeToolExecutor = (call: {
  requestId: string;
  callKey: string;
  fullToolName: string;
  serviceId: string;
  bareToolName: string;
  input: unknown;
}) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;

export type CodeModeClientOutcome =
  | {
      ok: true;
      report: WorkerExecutionReport;
    }
  | {
      ok: false;
      degraded: true;
      reason: string;
      message: string;
    };

export interface CodeModeWorkerClientOptions {
  workerPath?: string;
  execPath?: string;
  electronRunAsNode?: boolean;
  idleRecycleMs?: number;
  onLog?: McpLog;
}

interface PendingExecute {
  requestId: string;
  onToolCall: CodeModeToolExecutor;
  watchdog: NodeJS.Timeout;
  settled: boolean;
  resolve: (outcome: CodeModeClientOutcome) => void;
}

interface ActiveWorkerInstance {
  child: Child;
  partialStdout: string;
  retired: boolean;
  pending: Map<string, PendingExecute>;
}

function refChildHandles(child: Child, ref: boolean): void {
  const apply = (target: unknown) => {
    const handle = target as { ref?(): void; unref?(): void } | null | undefined;
    try {
      if (ref) handle?.ref?.();
      else handle?.unref?.();
    } catch (err) {
      void err;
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

function formatDegradedFallbackMessage(rawReason: string): string {
  const cleanReason = redactSecrets(rawReason).replace(/\s+/g, " ").trim().slice(0, 180) || "worker unavailable";
  return `Code Mode 批量短代码子进程暂不可用（${cleanReason}），已触发 fail-open 分电闸自动降级；网关与单步工具完全正常，请立即改用 find_tools + call_tool 单步调用继续完成任务。`;
}

export class CodeModeWorkerClient {
  private active?: ActiveWorkerInstance;
  private idleTimer?: NodeJS.Timeout;
  private closed = false;
  private workerPathOverride?: string;

  constructor(private readonly opts: CodeModeWorkerClientOptions = {}) {
    this.workerPathOverride = opts.workerPath;
  }

  setWorkerPath(workerPath: string | undefined): void {
    if (this.workerPathOverride === workerPath) return;
    this.workerPathOverride = workerPath;
    if (this.active) {
      this.retireWorker(this.active, "worker path updated");
    }
  }

  getActivePid(): number | null {
    return this.active && !this.active.retired ? (this.active.child.pid ?? null) : null;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer();
    const rec = this.active;
    if (!rec || rec.retired || rec.pending.size > 0 || this.closed) return;
    const idleMs = this.opts.idleRecycleMs ?? DEFAULT_IDLE_RECYCLE_MS;
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.active === rec && !rec.retired && rec.pending.size === 0) {
        this.retireWorker(rec, "idle recycle");
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  private sendFrame(rec: ActiveWorkerInstance, frame: ParentToWorkerFrame): boolean {
    if (rec.retired) return false;
    let serialized: string;
    try {
      serialized = JSON.stringify(frame) + "\n";
    } catch (err) {
      this.opts.onLog?.("warn", `codemode-worker frame serialize failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (serialized.length > MAX_FRAME) {
      this.opts.onLog?.("warn", `codemode-worker frame exceeded MAX_FRAME (${serialized.length})`);
      return false;
    }
    try {
      rec.child.stdin.write(serialized, (err) => {
        if (err && !rec.retired) {
          this.retireWorker(rec, `stdin write failed: ${err.message}`);
        }
      });
      return true;
    } catch (err) {
      this.retireWorker(rec, `stdin write threw: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private ensureWorker(): ActiveWorkerInstance | { error: string } {
    if (this.closed) return { error: "CodeModeWorkerClient is closed" };
    if (this.active && !this.active.retired) return this.active;

    const spec = buildCodeModeSpawnSpec({
      workerPath: this.workerPathOverride,
      execPath: this.opts.execPath,
      electronRunAsNode: this.opts.electronRunAsNode,
    });

    let child: Child;
    try {
      child = spawn(spec.command, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: spec.env,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.onLog?.("warn", `codemode-worker spawn failed: ${msg}`);
      return { error: `spawn failed: ${msg}` };
    }

    const rec: ActiveWorkerInstance = {
      child,
      partialStdout: "",
      retired: false,
      pending: new Map(),
    };
    this.active = rec;
    registerExitCleanup(child);

    pipeStreamToBlackbox(
      child.stderr,
      {
        write: (_level, line) => {
          this.opts.onLog?.("warn", `codemode-worker stderr: ${redactSecrets(line).slice(0, 240)}`);
        },
      },
      "stderr",
    );

    const onLost = (reason: string) => {
      if (rec.retired) return;
      if (!this.closed) {
        this.opts.onLog?.("warn", `codemode-worker lost (${reason})`);
      }
      this.retireWorker(rec, reason);
    };

    child.once("error", (err) => onLost(`process error: ${err.message}`));
    child.once("exit", (code, signal) => onLost(`worker exited (code=${String(code)}, signal=${String(signal)})`));
    child.stdin.on("error", (err) => onLost(`stdin error: ${err.message}`));
    child.stdout.once("end", () => onLost("stdout closed"));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (rec.retired) return;
      rec.partialStdout += chunk;
      if (rec.partialStdout.length > MAX_FRAME) {
        onLost("stdout frame exceeded MAX_FRAME");
        return;
      }
      let nlIndex: number;
      while ((nlIndex = rec.partialStdout.indexOf("\n")) >= 0) {
        const line = rec.partialStdout.slice(0, nlIndex).trim();
        rec.partialStdout = rec.partialStdout.slice(nlIndex + 1);
        if (!line) continue;
        let frame: WorkerToParentFrame;
        try {
          frame = JSON.parse(line) as WorkerToParentFrame;
        } catch (err) {
          this.opts.onLog?.("warn", `codemode-worker malformed stdout line: ${err instanceof Error ? err.message : "invalid json"}`);
          continue;
        }
        this.handleWorkerFrame(rec, frame);
      }
    });

    refChildHandles(child, false);
    return rec;
  }

  private handleWorkerFrame(rec: ActiveWorkerInstance, frame: WorkerToParentFrame): void {
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "pong") return;

    if (frame.type === "tool_call") {
      const pending = rec.pending.get(frame.requestId);
      if (!pending || pending.settled) {
        this.sendFrame(rec, {
          type: "tool_result",
          callKey: frame.callKey,
          ok: false,
          error: "Unknown or already finished Code Mode execution request",
        });
        return;
      }
      void pending
        .onToolCall({
          requestId: frame.requestId,
          callKey: frame.callKey,
          fullToolName: frame.fullToolName,
          serviceId: frame.serviceId,
          bareToolName: frame.bareToolName,
          input: frame.input,
        })
        .then((outcome) => {
          if (rec.retired) return;
          if (outcome.ok) {
            const sent = this.sendFrame(rec, {
              type: "tool_result",
              callKey: frame.callKey,
              ok: true,
              value: outcome.value,
            });
            if (!sent && !rec.retired) {
              this.sendFrame(rec, {
                type: "tool_result",
                callKey: frame.callKey,
                ok: false,
                error: "Tool result payload exceeded worker IPC frame limit",
              });
            }
          } else {
            this.sendFrame(rec, {
              type: "tool_result",
              callKey: frame.callKey,
              ok: false,
              error: outcome.error,
            });
          }
        })
        .catch((err) => {
          if (rec.retired) return;
          const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
          this.sendFrame(rec, {
            type: "tool_result",
            callKey: frame.callKey,
            ok: false,
            error: safeMsg || "Tool execution failed",
          });
        });
      return;
    }

    if (frame.type === "execute_result") {
      const pending = rec.pending.get(frame.requestId);
      if (!pending || pending.settled) return;
      this.settlePending(rec, pending, { ok: true, report: frame.result });
    }
  }

  private settlePending(rec: ActiveWorkerInstance, pending: PendingExecute, outcome: CodeModeClientOutcome): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.watchdog);
    rec.pending.delete(pending.requestId);
    if (rec.pending.size === 0 && !rec.retired) {
      refChildHandles(rec.child, false);
      this.scheduleIdleRecycle();
    }
    pending.resolve(outcome);
  }

  private retireWorker(rec: ActiveWorkerInstance, reason: string): void {
    if (rec.retired) return;
    rec.retired = true;
    if (this.active === rec) {
      this.active = undefined;
      this.clearIdleTimer();
    }

    for (const pending of [...rec.pending.values()]) {
      this.settlePending(rec, pending, {
        ok: false,
        degraded: true,
        reason,
        message: formatDegradedFallbackMessage(reason),
      });
    }

    const child = rec.child;
    child.stdout.removeAllListeners("data");
    try {
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch (err) {
      void err;
    }
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    } catch (err) {
      void err;
    }
    const cleanup = () => {
      liveCodeModeChildren.delete(child);
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      cleanup();
    } else {
      const timer = setTimeout(cleanup, 3_000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        cleanup();
      });
      child.once("error", () => {
        clearTimeout(timer);
        cleanup();
      });
    }
  }

  async execute(params: {
    code: string;
    limits?: Partial<SynHubCodeModeSettings>;
    catalog: WorkerCatalogTool[];
    blockedCatalog?: WorkerBlockedTool[];
    onToolCall: CodeModeToolExecutor;
  }): Promise<CodeModeClientOutcome> {
    if (this.closed) {
      const reason = "MCP Hub 已关闭";
      return {
        ok: false,
        degraded: true,
        reason,
        message: formatDegradedFallbackMessage(reason),
      };
    }

    const resolvedLimits = resolveSynHubCodeModeLimits(params.limits);
    const workerOrErr = this.ensureWorker();
    if ("error" in workerOrErr) {
      return {
        ok: false,
        degraded: true,
        reason: workerOrErr.error,
        message: formatDegradedFallbackMessage(workerOrErr.error),
      };
    }

    const rec = workerOrErr;
    this.clearIdleTimer();
    refChildHandles(rec.child, true);

    const requestId = randomUUID();
    return new Promise<CodeModeClientOutcome>((resolvePromise) => {
      const watchdogMs = resolvedLimits.timeoutMs + HOST_WATCHDOG_GRACE_MS;
      const watchdog = setTimeout(() => {
        this.retireWorker(rec, `worker watchdog exceeded ${Math.round(watchdogMs / 1000)}s`);
      }, watchdogMs);
      watchdog.unref();

      const pending: PendingExecute = {
        requestId,
        onToolCall: params.onToolCall,
        watchdog,
        settled: false,
        resolve: resolvePromise,
      };
      rec.pending.set(requestId, pending);

      const sent = this.sendFrame(rec, {
        type: "execute",
        requestId,
        code: params.code,
        limits: resolvedLimits,
        catalog: params.catalog,
        blockedCatalog: params.blockedCatalog,
      });

      if (!sent) {
        this.settlePending(rec, pending, {
          ok: false,
          degraded: true,
          reason: "failed to dispatch execute frame to codemode-worker",
          message: formatDegradedFallbackMessage("failed to dispatch execute frame"),
        });
      }
    });
  }

  close(): void {
    this.closed = true;
    this.clearIdleTimer();
    if (this.active) {
      this.retireWorker(this.active, "client closed");
    }
  }
}
