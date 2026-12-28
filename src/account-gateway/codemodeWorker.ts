import { createInterface } from "node:readline";
import { CodeMode, Namespace, Tool, toolError, toolExpression } from "@opencode/codemode";
import * as Effect from "../../node_modules/.pnpm/effect@4.1.0/node_modules/effect/dist/Effect.js";
import {
  classifyToolForCodeMode,
  resolveSynHubCodeModeLimits,
  SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS,
  type CodeModeCatalogTool,
  type CodeModeTriageTier,
  type SynHubCodeModeSettings,
} from "../shared/contracts/synHubCodeMode";
import { describeMcpService } from "../shared/mcpServiceSummaries";

/**
 * Standalone ESM worker entrypoint for @opencode/codemode@2.5.1 (`dist/main/codemode-worker.mjs`).
 *
 * Strict "Keep 6, Cut 3" isolation boundary:
 * - CUT: (1) No `extensions` (no `fs`, no free `fetch`, no Node module imports)
 *        (2) No `program.suspend` / `runtime.resume` snapshot continuation
 *        (3) No `OpenAPI.fromSpec`
 * - KEEP: (1) Confined JS subset executor (`CodeMode.make` + `runtime.execute`)
 *         (2) Per-service namespaces `tools.<service>.<tool>(...)` / `tools["service-id"].<tool>(...)`
 *         (3) Built-in `search(...)` on-demand discovery
 *         (4) Three configurable fuses (`timeoutMs`, `maxToolCalls`, `maxOutputBytes`) + burst concurrency semaphore (`maxConcurrentCalls`)
 *         (5) `hooks["tool.before"]` / `hooks["tool.after"]` secondary `classifyToolForCodeMode` gate & usage accounting
 *         (6) Actionable diagnostics with executed `toolCalls` list and Settings tuning guidance
 */
export const CODEMODE_WORKER_VERSION = "2.5.1";

export const CODEMODE_SETTINGS_TUNING_HINT =
  "可在设置页 → Syn Hub Code Mode 调宽上限（设置 → 智能体与默认值 → Syn Hub 批量短代码保险丝）。";

export type WorkerCatalogTool = CodeModeCatalogTool;

export interface WorkerBlockedTool {
  fullToolName: string;
  serviceId: string;
  bareToolName: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
  serviceAllowWrite?: boolean;
  mutating?: boolean;
  denyCode?: string;
  denyReason?: string;
}

export interface WorkerRecordedToolCall {
  callKey?: string;
  ok: boolean;
  path: string;
  expression: string;
  fullToolName: string;
  serviceId: string;
  bareToolName: string;
  isReadOnly: boolean;
  status: "success" | "failure" | "interrupted";
}

export interface WorkerBlockedCallRecord {
  path: string;
  fullToolName: string;
  serviceId: string;
  bareToolName: string;
  tier: CodeModeTriageTier;
  reason: string;
}

export interface WorkerExecutionReport {
  ok: boolean;
  value?: unknown;
  error?: {
    kind: string;
    message: string;
    location?: { line: number; column: number };
    suggestions?: readonly string[];
  };
  logs?: readonly string[];
  warnings?: ReadonlyArray<{
    kind: string;
    message: string;
    location?: { line: number; column: number };
    suggestions?: readonly string[];
  }>;
  truncated?: boolean;
  toolCalls: ReadonlyArray<{ name: string }>;
  executedCalls: readonly WorkerRecordedToolCall[];
  blockedCalls: readonly WorkerBlockedCallRecord[];
  limits: SynHubCodeModeSettings;
  peakConcurrentCalls: number;
  concurrencyQueuedCalls: number;
  concurrencyThrottled: boolean;
  fuseTriggered?: "timeoutMs" | "maxToolCalls" | "maxOutputBytes" | "maxConcurrentCalls";
  tuningHint?: string;
}

export type ParentToWorkerFrame =
  | { type: "ping"; id?: string }
  | {
      type: "execute";
      requestId: string;
      code: string;
      limits?: Partial<SynHubCodeModeSettings>;
      catalog: WorkerCatalogTool[];
      blockedCatalog?: WorkerBlockedTool[];
    }
  | {
      type: "tool_result";
      callKey: string;
      ok: boolean;
      value?: unknown;
      error?: string;
    }
  | { type: "shutdown" };

export type WorkerToParentFrame =
  | { type: "pong"; id?: string; version: string; pid: number }
  | {
      type: "tool_call";
      requestId: string;
      callKey: string;
      fullToolName: string;
      serviceId: string;
      bareToolName: string;
      input: unknown;
    }
  | {
      type: "execute_result";
      requestId: string;
      result: WorkerExecutionReport;
    };

export function sanitizeCodeModeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/\.+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "tool";
}

interface AsyncSemaphore {
  acquire(signal?: AbortSignal): Promise<{ release: () => void; wasQueued: boolean }>;
  getPeakConcurrency(): number;
  getQueuedCount(): number;
}

function createBurstSemaphore(maxConcurrent: number): AsyncSemaphore {
  const cap = Math.max(1, Math.trunc(maxConcurrent));
  let active = 0;
  let peak = 0;
  let queuedCount = 0;
  const queue: Array<{ grant: () => void; cancel: () => void }> = [];

  const releaseOne = () => {
    active = Math.max(0, active - 1);
    while (active < cap && queue.length > 0) {
      const next = queue.shift();
      if (next) {
        next.grant();
        break;
      }
    }
  };

  return {
    acquire(signal?: AbortSignal) {
      if (signal?.aborted) {
        return Promise.reject(new Error("Tool call aborted before acquiring concurrency slot"));
      }
      if (active < cap) {
        active += 1;
        if (active > peak) peak = active;
        let released = false;
        return Promise.resolve({
          wasQueued: false,
          release: () => {
            if (released) return;
            released = true;
            releaseOne();
          },
        });
      }

      queuedCount += 1;
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new Error("Tool call aborted while queued on maxConcurrentCalls semaphore"));
        };
        const entry = {
          grant: () => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            active += 1;
            if (active > peak) peak = active;
            let released = false;
            resolve({
              wasQueued: true,
              release: () => {
                if (released) return;
                released = true;
                releaseOne();
              },
            });
          },
          cancel: onAbort,
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        queue.push(entry);
      });
    },
    getPeakConcurrency: () => peak,
    getQueuedCount: () => queuedCount,
  };
}

export type HostToolBridge = (call: {
  requestId: string;
  callKey: string;
  fullToolName: string;
  serviceId: string;
  bareToolName: string;
  input: unknown;
  signal?: AbortSignal;
}) => Promise<unknown>;

export async function executeCodeModeRequest(
  params: {
    requestId: string;
    code: string;
    limits?: Partial<SynHubCodeModeSettings>;
    catalog: readonly WorkerCatalogTool[];
    blockedCatalog?: readonly WorkerBlockedTool[];
  },
  callHostTool: HostToolBridge,
): Promise<WorkerExecutionReport> {
  const limits = resolveSynHubCodeModeLimits(params.limits);
  const semaphore = createBurstSemaphore(limits.maxConcurrentCalls);

  const catalogByPath = new Map<string, WorkerCatalogTool>();
  const blockedByPath = new Map<string, WorkerBlockedTool>();
  const blockedKeys = new Set<string>();
  const callStateByHookKey = new Map<string, { callKey: string; ok: boolean }>();
  const executedCalls: WorkerRecordedToolCall[] = [];
  const blockedCalls: WorkerBlockedCallRecord[] = [];

  for (const blocked of params.blockedCatalog ?? []) {
    const ns = sanitizeCodeModeSegment(blocked.serviceId);
    const fn = sanitizeCodeModeSegment(blocked.bareToolName);
    blockedByPath.set(`${ns}.${fn}`, blocked);
  }

  const byNamespace = new Map<
    string,
    {
      serviceId: string;
      descriptionParts: Set<string>;
      tools: Record<string, Tool.Tool>;
    }
  >();

  let callCounter = 0;

  for (const item of params.catalog) {
    const nsKey = sanitizeCodeModeSegment(item.serviceId);
    const fnKey = sanitizeCodeModeSegment(item.bareToolName);
    const fullPath = `${nsKey}.${fnKey}`;
    catalogByPath.set(fullPath, item);

    let group = byNamespace.get(nsKey);
    if (!group) {
      const descParts = new Set<string>();
      const zhSummary = describeMcpService(item.serviceId) ?? (item.serviceName ? describeMcpService(item.serviceName) : undefined);
      if (zhSummary) descParts.add(zhSummary);
      if (item.serviceDescription?.trim()) descParts.add(item.serviceDescription.trim());
      if (item.serviceName?.trim() && item.serviceName.trim() !== item.serviceId) {
        descParts.add(item.serviceName.trim());
      }
      group = {
        serviceId: item.serviceId,
        descriptionParts: descParts,
        tools: Object.create(null) as Record<string, Tool.Tool>,
      };
      byNamespace.set(nsKey, group);
    }

    const normalizedInputSchema: Tool.JsonSchema =
      item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
        ? (item.inputSchema as Tool.JsonSchema)
        : { type: "object", properties: {} };

    // CRITICAL (@opencode/codemode@2.5.1): passing `output: undefined` makes `decodeOutput` drop return values to `undefined`.
    // Passing `{}` renders `: Promise<unknown>` and preserves full runtime JSON return payloads.
    const normalizedOutputSchema: Tool.JsonSchema =
      item.outputSchema && typeof item.outputSchema === "object" && !Array.isArray(item.outputSchema)
        ? (item.outputSchema as Tool.JsonSchema)
        : {};

    group.tools[fnKey] = Tool.make({
      description: item.description || `${item.serviceId} ${item.bareToolName}`,
      input: normalizedInputSchema,
      output: normalizedOutputSchema,
      execute: (input, context) =>
        Effect.tryPromise({
          try: async (signal) => {
            const lease = await semaphore.acquire(signal);
            try {
              const callKey = `${params.requestId}:${context.key}:${++callCounter}`;
              callStateByHookKey.set(context.key, { callKey, ok: false });
              const result = await callHostTool({
                requestId: params.requestId,
                callKey,
                fullToolName: item.fullToolName,
                serviceId: item.serviceId,
                bareToolName: item.bareToolName,
                input,
                signal,
              });
              callStateByHookKey.set(context.key, { callKey, ok: true });
              return result;
            } finally {
              lease.release();
            }
          },
          catch: (err) => toolError(err instanceof Error ? err.message : String(err)),
        }),
    });
  }

  const rootTools: Record<string, Namespace.Namespace> = Object.create(null);
  for (const [nsKey, group] of byNamespace) {
    const nsDesc = [...group.descriptionParts].join(" · ");
    rootTools[nsKey] = Namespace.make({
      ...(nsDesc ? { description: nsDesc } : {}),
      tools: group.tools,
    });
  }

  const runtime = CodeMode.make({
    tools: rootTools,
    limits: {
      timeoutMs: limits.timeoutMs,
      maxToolCalls: limits.maxToolCalls,
      maxOutputBytes: limits.maxOutputBytes,
    },
    hooks: {
      "tool.before": (call) => {
        if (call.name === "search") return Effect.void;
        const meta = catalogByPath.get(call.name);
        if (!meta) return Effect.void;
        const verdict = classifyToolForCodeMode({
          serviceId: meta.serviceId,
          bareToolName: meta.bareToolName,
          annotations: meta.annotations,
          serviceAllowWrite: meta.serviceAllowWrite,
          mutating: meta.mutating,
        });
        const isHardBlocked =
          verdict.tier === "hard_blocked_high_risk" ||
          (meta.serviceId.trim().toLowerCase() === "syn-local" &&
            SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(meta.bareToolName.trim().toLowerCase()));
        if (isHardBlocked || (!verdict.admitted && meta.admittedByException !== true)) {
          blockedKeys.add(call.key);
          const reason =
            verdict.reason ?? `工具 ${meta.fullToolName} 未获准进入批量 Code Mode，请改用单步 call_tool。`;
          blockedCalls.push({
            path: call.name,
            fullToolName: meta.fullToolName,
            serviceId: meta.serviceId,
            bareToolName: meta.bareToolName,
            tier: verdict.tier,
            reason,
          });
          return Effect.fail(toolError(reason));
        }
        return Effect.void;
      },
      "tool.after": (call, outcome) =>
        Effect.sync(() => {
          const recordedState = callStateByHookKey.get(call.key);
          callStateByHookKey.delete(call.key);
          if (call.name === "search" || blockedKeys.has(call.key)) return;
          const meta = catalogByPath.get(call.name);
          if (!meta) return;
          const verdict = classifyToolForCodeMode({
            serviceId: meta.serviceId,
            bareToolName: meta.bareToolName,
            annotations: meta.annotations,
            serviceAllowWrite: meta.serviceAllowWrite,
            mutating: meta.mutating,
          });
          const isReadOnly =
            meta.mutating === true
              ? false
              : meta.admittedByException === true
                ? false
                : verdict.isReadOnly;
          const ok = outcome.status === "success" && (recordedState ? recordedState.ok : true);
          executedCalls.push({
            ...(recordedState ? { callKey: recordedState.callKey } : {}),
            ok,
            path: call.name,
            expression: toolExpression(call.name),
            fullToolName: meta.fullToolName,
            serviceId: meta.serviceId,
            bareToolName: meta.bareToolName,
            isReadOnly,
            status: outcome.status,
          });
        }),
    },
  });

  const rawResult = await Effect.runPromise(runtime.execute(params.code));
  const peakConcurrentCalls = semaphore.getPeakConcurrency();
  const concurrencyQueuedCalls = semaphore.getQueuedCount();
  const concurrencyThrottled = concurrencyQueuedCalls > 0;

  let fuseTriggered: WorkerExecutionReport["fuseTriggered"];
  let tuningHint: string | undefined;

  if (!rawResult.ok) {
    let errorObj = {
      kind: String(rawResult.error.kind),
      message: rawResult.error.message,
      ...(rawResult.error.location ? { location: rawResult.error.location } : {}),
      ...(rawResult.error.suggestions ? { suggestions: rawResult.error.suggestions } : {}),
    };

    // Translate attempts to call known write/high-risk tools excluded from `catalog` into actionable block diagnostics.
    const unknownMatch = /Unknown tool '([^']+)'/.exec(errorObj.message);
    if (unknownMatch) {
      const attemptedPath = unknownMatch[1];
      const blockedMeta = attemptedPath ? blockedByPath.get(attemptedPath) : undefined;
      if (attemptedPath && blockedMeta) {
        const verdict = classifyToolForCodeMode({
          serviceId: blockedMeta.serviceId,
          bareToolName: blockedMeta.bareToolName,
          annotations: blockedMeta.annotations,
          serviceAllowWrite: blockedMeta.serviceAllowWrite,
          mutating: blockedMeta.mutating,
        });
        const isPolicyHardDeny = Boolean(
          blockedMeta.denyReason &&
            blockedMeta.denyCode &&
            !["CODEMODE_WRITE_NOT_ALLOWED", "CODEMODE_HARD_BLOCKED"].includes(blockedMeta.denyCode),
        );
        const reason =
          blockedMeta.denyReason ??
          verdict.reason ??
          `工具 ${blockedMeta.fullToolName} 未获准进入批量 Code Mode，请改用单步 call_tool。`;
        blockedCalls.push({
          path: attemptedPath,
          fullToolName: blockedMeta.fullToolName,
          serviceId: blockedMeta.serviceId,
          bareToolName: blockedMeta.bareToolName,
          tier: verdict.tier,
          reason,
        });
        errorObj = {
          kind: "ToolFailure",
          message: reason,
          ...(errorObj.location ? { location: errorObj.location } : {}),
          suggestions: isPolicyHardDeny
            ? ["当前权限策略或分组已禁止该调用，请勿改用单步 call_tool 重试，请向用户说明权限受限原因。"]
            : ["请改用 syn-hub 的单步 call_tool 工具执行该操作。"],
        };
      }
    }

    if (errorObj.kind === "ToolCallLimitExceeded") {
      fuseTriggered = "maxToolCalls";
      tuningHint = `已触发单脚本最大工具调用次数保险丝（当前上限 ${limits.maxToolCalls} 次，已执行 ${rawResult.toolCalls.length} 次）。${CODEMODE_SETTINGS_TUNING_HINT}`;
      errorObj = { ...errorObj, message: `${errorObj.message} ${tuningHint}` };
    } else if (errorObj.kind === "TimeoutExceeded") {
      fuseTriggered = "timeoutMs";
      tuningHint = `已触发单脚本执行超时保险丝（当前上限 ${Math.round(limits.timeoutMs / 1000)} 秒，已执行 ${rawResult.toolCalls.length} 次工具调用）。${CODEMODE_SETTINGS_TUNING_HINT}`;
      errorObj = { ...errorObj, message: `${errorObj.message} ${tuningHint}` };
    } else if (rawResult.truncated === true || errorObj.kind === "Truncated") {
      fuseTriggered = "maxOutputBytes";
      tuningHint = `输出或日志已超过字节保险丝（当前上限 ${Math.round(limits.maxOutputBytes / 1024)} KB）。${CODEMODE_SETTINGS_TUNING_HINT}`;
    }

    return {
      ok: false,
      error: errorObj,
      ...(rawResult.logs ? { logs: rawResult.logs } : {}),
      ...(rawResult.truncated !== undefined ? { truncated: rawResult.truncated } : {}),
      toolCalls: rawResult.toolCalls,
      executedCalls,
      blockedCalls,
      limits,
      peakConcurrentCalls,
      concurrencyQueuedCalls,
      concurrencyThrottled,
      ...(fuseTriggered ? { fuseTriggered } : {}),
      ...(tuningHint ? { tuningHint } : {}),
    };
  }

  const warnings: Array<{
    kind: string;
    message: string;
    location?: { line: number; column: number };
    suggestions?: readonly string[];
  }> = rawResult.warnings ? [...rawResult.warnings] : [];

  if (rawResult.truncated === true) {
    fuseTriggered = "maxOutputBytes";
    tuningHint = `脚本输出超过 ${Math.round(limits.maxOutputBytes / 1024)} KB 上限，部分内容已截断（已执行 ${rawResult.toolCalls.length} 次工具调用）。${CODEMODE_SETTINGS_TUNING_HINT}`;
    if (!warnings.some((w) => w.kind === "Truncated")) {
      warnings.push({ kind: "Truncated", message: tuningHint });
    }
  }
  if (concurrencyThrottled) {
    fuseTriggered ??= "maxConcurrentCalls";
    const burstMsg = `单脚本突发并发达到上限 ${limits.maxConcurrentCalls}，已自动排队限流 ${concurrencyQueuedCalls} 次（峰值并发 ${peakConcurrentCalls}）。${CODEMODE_SETTINGS_TUNING_HINT}`;
    tuningHint = tuningHint ? `${tuningHint} ${burstMsg}` : burstMsg;
    warnings.push({ kind: "ConcurrencyThrottled", message: burstMsg });
  }

  return {
    ok: true,
    value: rawResult.value,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(rawResult.logs ? { logs: rawResult.logs } : {}),
    ...(rawResult.truncated !== undefined ? { truncated: rawResult.truncated } : {}),
    toolCalls: rawResult.toolCalls,
    executedCalls,
    blockedCalls,
    limits,
    peakConcurrentCalls,
    concurrencyQueuedCalls,
    concurrencyThrottled,
    ...(fuseTriggered ? { fuseTriggered } : {}),
    ...(tuningHint ? { tuningHint } : {}),
  };
}

export function runCodeModeWorker(
  inputStream: NodeJS.ReadableStream = process.stdin,
  outputStream: Pick<NodeJS.WritableStream, "write"> = process.stdout,
): void {
  const pendingCalls = new Map<
    string,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      cleanupAbort?: () => void;
    }
  >();

  const writeFrame = (frame: WorkerToParentFrame) => {
    outputStream.write(JSON.stringify(frame) + "\n");
  };

  const callHostTool: HostToolBridge = ({
    requestId,
    callKey,
    fullToolName,
    serviceId,
    bareToolName,
    input,
    signal,
  }) =>
    new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Tool call aborted"));
        return;
      }
      const onAbort = () => {
        if (pendingCalls.delete(callKey)) {
          reject(new Error("Tool call interrupted"));
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pendingCalls.set(callKey, {
        resolve,
        reject,
        cleanupAbort: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
      });
      writeFrame({
        type: "tool_call",
        requestId,
        callKey,
        fullToolName,
        serviceId,
        bareToolName,
        input,
      });
    });

  const rl = createInterface({ input: inputStream, crlfDelay: Infinity });

  rl.on("line", (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let frame: ParentToWorkerFrame;
    try {
      frame = JSON.parse(trimmed) as ParentToWorkerFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;

    if (frame.type === "ping") {
      writeFrame({ type: "pong", id: frame.id, version: CODEMODE_WORKER_VERSION, pid: process.pid });
      return;
    }

    if (frame.type === "shutdown") {
      rl.close();
      process.exitCode = 0;
      return;
    }

    if (frame.type === "tool_result") {
      const pending = pendingCalls.get(frame.callKey);
      if (!pending) return;
      pendingCalls.delete(frame.callKey);
      pending.cleanupAbort?.();
      if (frame.ok) {
        pending.resolve(frame.value);
      } else {
        pending.reject(new Error(frame.error || "Host tool execution failed"));
      }
      return;
    }

    if (frame.type === "execute") {
      const reqId = frame.requestId;
      void executeCodeModeRequest(
        {
          requestId: reqId,
          code: typeof frame.code === "string" ? frame.code : "",
          limits: frame.limits,
          catalog: Array.isArray(frame.catalog) ? frame.catalog : [],
          blockedCatalog: Array.isArray(frame.blockedCatalog) ? frame.blockedCatalog : undefined,
        },
        callHostTool,
      )
        .then((result) => {
          writeFrame({ type: "execute_result", requestId: reqId, result });
        })
        .catch((err) => {
          const limits = resolveSynHubCodeModeLimits(frame.limits);
          writeFrame({
            type: "execute_result",
            requestId: reqId,
            result: {
              ok: false,
              error: {
                kind: "ExecutionFailure",
                message: err instanceof Error ? err.message : String(err),
              },
              toolCalls: [],
              executedCalls: [],
              blockedCalls: [],
              limits,
              peakConcurrentCalls: 0,
              concurrencyQueuedCalls: 0,
              concurrencyThrottled: false,
            },
          });
        });
    }
  });

  rl.on("close", () => {
    for (const [key, pending] of pendingCalls) {
      pendingCalls.delete(key);
      pending.cleanupAbort?.();
      pending.reject(new Error("Parent stdio stream closed"));
    }
  });
}

const isVitestInProcess = Boolean((globalThis as { __vitest_worker__?: unknown }).__vitest_worker__);
if (!isVitestInProcess) {
  runCodeModeWorker();
}
