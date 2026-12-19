import { randomUUID } from "node:crypto";
import { checkBrowserUrlPolicy, sanitizeSnapshotText } from "../../shared/browserBlacklist";
import {
  BrowserActRequestSchema,
  computeBrowserActTaskDigest,
  resolveBatchTaskIdempotencyKey,
  resolveSingleTaskIdempotencyKey,
  validateBrowserActRequest,
  type BrowserActRequest,
  type BrowserActResult,
  type BrowserActTaskResult,
  type BrowserActTaskStatus,
  type BrowserActionReceipt,
  type BrowserActionStep,
  type BrowserControlMode,
  type BrowserHumanRequiredReason,
  type BrowserInspectResult,
  type BrowserSpace,
  type BrowserSpaceActivity,
} from "../../shared/contracts/browser";
import { BROWSER_ACT_TASK_TIMEOUT_MS } from "../../shared/remoteClientTimeout";
import type {
  BrowserDriverWebContentsLike,
  BrowserStepExecutionContext,
  BrowserWarmSurfaceResult,
  IBrowserCdpDriver,
  IBrowserDomBrain,
  StepExecutionOutcome,
} from "./browserTypes";

export interface SpaceRuntimeSnapshot {
  controlMode: BrowserControlMode;
  humanRequired: { reason: string; detail: string } | null;
  loading: boolean;
  activity: BrowserSpaceActivity;
  controlEpoch: number;
  sessionEpoch: number;
  surfaceReady: boolean;
  navSeq: number;
  runningTasks: number;
  mutatingSessionCount: number;
}

export interface BrowserTaskSchedulerHost {
  readonly cdpDriver: IBrowserCdpDriver;
  readonly domBrain: IBrowserDomBrain;
  ensureSpacesLoaded(): Promise<void>;
  getActiveSpaceId(): string;
  getClientId(): string | undefined;
  resolveSpace(spaceId?: string): { ok: true; space: BrowserSpace; runtime: SpaceRuntimeSnapshot } | { ok: false; error: string };
  getSpaceRuntime(spaceId: string): SpaceRuntimeSnapshot | undefined;
  getSpaceSummary(spaceId?: string): { spaceId: string; url: string; title: string; controlMode: BrowserControlMode };
  getWebContentsIfExists?(spaceId: string): BrowserDriverWebContentsLike | undefined;
  getOrCreateWebContents(spaceId: string, opts?: { skipInitialHomeLoad?: boolean }): Promise<BrowserDriverWebContentsLike>;
  setSpaceActivity(spaceId: string, activity: BrowserSpaceActivity): void;
  setSpaceTaskRunning(spaceId: string, running: boolean): void;
  registerSpaceAbortController(spaceId: string, controller: AbortController): () => void;
  applyHumanLock(
    spaceId: string,
    reason: BrowserHumanRequiredReason | string,
    detail: string,
  ): Promise<{ reason: string; detail: string }> | { reason: string; detail: string };
  formatHumanRequiredDetail(spaceId: string, detail: string): string;
  ensureWarmSurface(spaceId: string): Promise<BrowserWarmSurfaceResult>;
  getNavSeq(spaceId: string): number;
  waitForLoadQuiet(spaceId: string, timeoutMs?: number): Promise<void>;
  probeSecurityBlock?(wc: BrowserDriverWebContentsLike): Promise<{ reason: string; detail: string } | null>;
  syncSpaceMetadata(spaceId: string): void;
  inspectSpaceForAct(
    spaceId: string,
    opts: { returnDiff?: boolean; maxElements?: number; maxTextExcerpt?: number; signal?: AbortSignal },
  ): Promise<BrowserInspectResult>;
  emitState(): void;
}

interface NormalizedActTask {
  taskId: string;
  spaceId: string;
  steps: BrowserActionStep[];
  effectiveKey?: string;
  returnDiff: boolean;
  isBatch: boolean;
}

interface IdempotencyCheckpoint {
  spaceId: string;
  digest: string;
  sessionEpoch: number;
  originAtCheckpoint: string | null;
  completedReceipts: BrowserActionReceipt[];
  finalResult: BrowserActTaskResult | null;
  updatedAtMs: number;
  expiresAtMs: number;
}

interface ExecutedLedgerEntry {
  kind: "completed" | "uncertain" | "session_changed";
  spaceId: string;
  digest: string;
  sessionEpoch: number;
  origin: string | null;
  actionReceiptId: string;
  error?: string;
  receipts?: BrowserActionReceipt[];
  updatedAtMs: number;
  expiresAtMs: number;
}

interface InFlightTaskEntry {
  spaceId: string;
  digest: string;
  promise: Promise<BrowserActTaskResult>;
}

const CHECKPOINT_TTL_MS = 30 * 60_000;
const MAX_CHECKPOINT_ENTRIES = 1_000;
const LEDGER_TTL_MS = 30 * 60_000;
const MAX_LEDGER_ENTRIES = 16_384;
const WRITE_STEP_TYPES = new Set<BrowserActionStep["type"]>(["click", "type", "select", "press"]);
const POST_STEP_PROBE_TYPES = new Set<BrowserActionStep["type"]>([
  "navigate", "back", "forward", "reload", "click", "type", "select", "press", "wait", "scroll",
]);
const BATCH_SNAPSHOT_MAX_ELEMENTS = 80;
const BATCH_SNAPSHOT_MAX_TEXT = 1500;
const SINGLE_SNAPSHOT_MAX_ELEMENTS = 120;
const SINGLE_SNAPSHOT_MAX_TEXT = 4000;

const nowIso = (): string => new Date().toISOString();
const createReceiptId = (prefix = "act"): string => `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;

function safeGetUrl(wc: BrowserDriverWebContentsLike): string {
  try { return wc.isDestroyed?.() ? "about:blank" : wc.getURL() || "about:blank"; }
  catch { return "about:blank"; }
}

function safeGetTitle(wc: BrowserDriverWebContentsLike): string {
  try { return wc.isDestroyed?.() ? "" : sanitizeSnapshotText(wc.getTitle() || "", 300); }
  catch { return ""; }
}

function extractHttpOrigin(rawUrl: string): string | null {
  if (!rawUrl || rawUrl === "about:blank") return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

function makeReceipt(
  actionReceiptId: string,
  stepIndex: number,
  stepType: string,
  ok: boolean,
  extra: Partial<BrowserActionReceipt> = {},
): BrowserActionReceipt {
  return { actionReceiptId, stepIndex, stepType, ok, at: nowIso(), ...extra };
}

function stripReceiptsExtractedText(receipts: readonly BrowserActionReceipt[]): BrowserActionReceipt[] {
  return receipts.map(({ extractedText: _omitted, ...rest }) => ({ ...rest }));
}

function deduplicateTaskResult(result: BrowserActTaskResult, requestedTaskId: string): BrowserActTaskResult {
  return {
    ...result,
    taskId: requestedTaskId,
    deduplicated: true,
    status: "deduplicated",
    receipts: result.receipts.map((r) => ({ ...r, deduplicated: true })),
  };
}

function buildInvalidActResult(
  error: string,
  spaceId: string,
  controlMode: BrowserControlMode = "ai",
  clientId?: string,
): BrowserActResult {
  return {
    ok: false, spaceId, actionReceiptId: createReceiptId("err"),
    receipts: [], url: "about:blank", title: "", controlMode,
    error: sanitizeSnapshotText(error, 500), ...(clientId ? { clientId } : {}),
  };
}

export class BrowserTaskScheduler {
  private readonly spaceQueues = new Map<string, Promise<void>>();
  private readonly checkpoints = new Map<string, IdempotencyCheckpoint>();
  private readonly executedLedger = new Map<string, ExecutedLedgerEntry>();
  private readonly inFlightByKey = new Map<string, InFlightTaskEntry>();

  constructor(private readonly host: BrowserTaskSchedulerHost) {}

  async executeAct(
    rawReq: unknown,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<BrowserActResult> {
    await this.host.ensureSpacesLoaded();
    const clientId = this.host.getClientId();
    const activeSummary = this.host.getSpaceSummary();

    const parsed = BrowserActRequestSchema.safeParse(rawReq ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ");
      return buildInvalidActResult(`INVALID_ACT_REQUEST: ${detail}`, activeSummary.spaceId, activeSummary.controlMode, clientId);
    }

    const req: BrowserActRequest = parsed.data;
    const validation = validateBrowserActRequest(req);
    if (!validation.ok) {
      return buildInvalidActResult(validation.error, req.spaceId ?? activeSummary.spaceId, activeSummary.controlMode, clientId);
    }

    const timeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : BROWSER_ACT_TASK_TIMEOUT_MS;

    const batchAbort = new AbortController();
    const onOuterAbort = () => {
      if (!batchAbort.signal.aborted) batchAbort.abort(opts.signal?.reason ?? new Error("REQUEST_CANCELLED"));
    };
    if (opts.signal) {
      if (opts.signal.aborted) onOuterAbort();
      else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const deadlineTimer = setTimeout(() => {
      if (!batchAbort.signal.aborted) batchAbort.abort(new Error(`TASK_TIMEOUT: 执行超过 ${timeoutMs}ms 上限`));
    }, timeoutMs);

    try {
      if (validation.mode === "single") {
        const resolved = this.host.resolveSpace(req.spaceId);
        if (!resolved.ok) {
          return buildInvalidActResult(resolved.error, req.spaceId ?? activeSummary.spaceId, "ai", clientId);
        }
        const task: NormalizedActTask = {
          taskId: "single",
          spaceId: resolved.space.spaceId,
          steps: req.steps!,
          effectiveKey: resolveSingleTaskIdempotencyKey(req.idempotencyKey),
          returnDiff: Boolean(req.returnDiff),
          isBatch: false,
        };
        const taskResult = await this.dispatchNormalizedTaskSafe(task, batchAbort.signal);
        return {
          ok: taskResult.ok,
          spaceId: taskResult.spaceId,
          actionReceiptId: taskResult.actionReceiptId,
          ...(taskResult.deduplicated ? { deduplicated: true } : {}),
          receipts: taskResult.receipts,
          url: taskResult.url,
          title: taskResult.title,
          controlMode: taskResult.controlMode,
          ...(taskResult.snapshot ? { snapshot: taskResult.snapshot } : {}),
          ...(taskResult.humanRequired ? { humanRequired: taskResult.humanRequired } : {}),
          ...(taskResult.error ? { error: taskResult.error } : {}),
          ...(clientId ? { clientId } : {}),
          ...(taskResult.snapshot?.truncatedDom ? { truncatedDom: true } : {}),
        };
      }

      const normalizedTasks: NormalizedActTask[] = req.tasks!.map((t) => ({
        taskId: t.taskId.trim(),
        spaceId: t.spaceId,
        steps: t.steps,
        effectiveKey: resolveBatchTaskIdempotencyKey(t, req.idempotencyKey),
        returnDiff: Boolean(t.returnDiff ?? req.returnDiff),
        isBatch: true,
      }));

      // Per-task exception isolation guarantees Promise.all never abandons sibling tasks (B12).
      const taskResults = await Promise.all(normalizedTasks.map((t) => this.dispatchNormalizedTaskSafe(t, batchAbort.signal)));
      const postSummary = this.host.getSpaceSummary();
      const firstHr = taskResults.find((r) => r.humanRequired)?.humanRequired;
      const firstErr = taskResults.find((r) => !r.ok && r.error)?.error;
      const summaryReceipts = taskResults
        .map((r) => r.receipts[r.receipts.length - 1])
        .filter((r): r is BrowserActionReceipt => Boolean(r));
      const truncatedDom = taskResults.some((r) => Boolean(r.snapshot?.truncatedDom));

      return {
        ok: taskResults.every((r) => r.ok),
        spaceId: postSummary.spaceId,
        actionReceiptId: createReceiptId("batch"),
        ...(taskResults.length > 0 && taskResults.every((r) => Boolean(r.deduplicated)) ? { deduplicated: true } : {}),
        receipts: summaryReceipts,
        url: postSummary.url,
        title: postSummary.title,
        controlMode: postSummary.controlMode,
        ...(firstHr ? { humanRequired: firstHr } : {}),
        ...(firstErr ? { error: firstErr } : {}),
        ...(clientId ? { clientId } : {}),
        tasks: taskResults,
        ...(truncatedDom ? { truncatedDom: true } : {}),
      };
    } finally {
      clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  private pruneCheckpointsOnNewKey(nowMs: number): void {
    for (const [key, entry] of this.checkpoints) {
      if (entry.expiresAtMs <= nowMs) this.checkpoints.delete(key);
    }
    while (this.checkpoints.size >= MAX_CHECKPOINT_ENTRIES) {
      const oldestKey = this.checkpoints.keys().next().value;
      if (!oldestKey) break;
      this.checkpoints.delete(oldestKey);
    }
  }

  private pruneLedgerOnNewKey(nowMs: number): void {
    for (const [key, entry] of this.executedLedger) {
      if (entry.expiresAtMs <= nowMs) this.executedLedger.delete(key);
    }
    while (this.executedLedger.size >= MAX_LEDGER_ENTRIES) {
      const oldestKey = this.executedLedger.keys().next().value;
      if (!oldestKey) break;
      this.executedLedger.delete(oldestKey);
    }
  }

  private saveCheckpoint(
    effectiveKey: string | undefined,
    entry: Omit<IdempotencyCheckpoint, "updatedAtMs" | "expiresAtMs">,
  ): void {
    if (!effectiveKey) return;
    const nowMs = Date.now();
    if (!this.checkpoints.has(effectiveKey)) this.pruneCheckpointsOnNewKey(nowMs);
    this.checkpoints.set(effectiveKey, { ...entry, updatedAtMs: nowMs, expiresAtMs: nowMs + CHECKPOINT_TTL_MS });
  }

  private saveLedgerEntry(
    effectiveKey: string | undefined,
    entry: Omit<ExecutedLedgerEntry, "updatedAtMs" | "expiresAtMs">,
  ): void {
    if (!effectiveKey) return;
    const nowMs = Date.now();
    if (entry.kind !== "completed") this.checkpoints.delete(effectiveKey);
    if (!this.executedLedger.has(effectiveKey)) this.pruneLedgerOnNewKey(nowMs);
    this.executedLedger.set(effectiveKey, {
      ...entry,
      ...(entry.receipts ? { receipts: stripReceiptsExtractedText(entry.receipts) } : {}),
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + LEDGER_TTL_MS,
    });
  }

  private buildTaskFailure(
    task: NormalizedActTask,
    status: BrowserActTaskStatus,
    error: string,
    opts: {
      actionReceiptId?: string;
      receipts?: BrowserActionReceipt[];
      controlMode?: BrowserControlMode;
      url?: string;
      title?: string;
      humanRequired?: { reason: string; detail: string };
      snapshot?: BrowserInspectResult;
    } = {},
  ): BrowserActTaskResult {
    const summary = this.host.getSpaceSummary(task.spaceId);
    return {
      taskId: task.taskId,
      spaceId: task.spaceId,
      ok: false,
      status,
      actionReceiptId: opts.actionReceiptId ?? createReceiptId("act"),
      receipts: opts.receipts ?? [],
      url: opts.url ?? summary.url,
      title: opts.title ?? summary.title,
      controlMode: opts.controlMode ?? summary.controlMode,
      ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
      ...(opts.humanRequired ? { humanRequired: opts.humanRequired } : {}),
      error: sanitizeSnapshotText(error, 500),
    };
  }

  /** Strict gate-chained per-space serial queue: cancelling a queued task never lets later tasks overtake a running predecessor (R2-2). */
  private async enqueueSpaceRun<T>(
    spaceId: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
    onCancelled: () => T,
  ): Promise<T> {
    if (signal.aborted) return onCancelled();
    const prev = this.spaceQueues.get(spaceId) ?? Promise.resolve();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const nextChain = prev.then(() => gate, () => gate);
    this.spaceQueues.set(spaceId, nextChain);
    void nextChain.finally(() => {
      if (this.spaceQueues.get(spaceId) === nextChain) this.spaceQueues.delete(spaceId);
    });

    const abortedBeforeTurn = await new Promise<boolean>((resolveWait) => {
      let settled = false;
      const finish = (aborted: boolean) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolveWait(aborted);
      };
      const onAbort = () => finish(true);
      if (signal.aborted) { finish(true); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      void prev.then(() => finish(false), () => finish(false));
    });

    if (abortedBeforeTurn || signal.aborted) {
      releaseGate();
      return onCancelled();
    }
    try {
      return await fn();
    } finally {
      releaseGate();
    }
  }

  /** Verifies live control mode, URL policy, security probe, AND re-checks controlEpoch/sessionEpoch right before returning (R2-5). */
  private async verifyLiveSecurityForReplay(
    task: NormalizedActTask,
    spaceId: string,
    actionReceiptId?: string,
  ): Promise<BrowserActTaskResult | null> {
    const rtEntry = this.host.getSpaceRuntime(spaceId);
    if (!rtEntry || rtEntry.controlMode !== "ai") {
      const hr = {
        reason: rtEntry?.humanRequired?.reason ?? "human_takeover",
        detail: this.host.formatHumanRequiredDetail(spaceId, rtEntry?.humanRequired?.detail ?? "当前处于人工接管模式"),
      };
      return this.buildTaskFailure(task, "human_required", hr.detail, {
        actionReceiptId, controlMode: "human", receipts: [], humanRequired: hr,
      });
    }

    const epochAtEntry = rtEntry.controlEpoch;
    const sessionAtEntry = rtEntry.sessionEpoch;
    const wc = this.host.getWebContentsIfExists?.(spaceId);
    if (wc && !wc.isDestroyed?.()) {
      const liveUrl = safeGetUrl(wc);
      const policy = checkBrowserUrlPolicy(liveUrl);
      if (!policy.allowed) {
        const locked = await this.host.applyHumanLock(spaceId, policy.reason ?? "forbidden_protocol", policy.detail ?? "当前页面 URL 触发安全策略拦截");
        this.host.emitState();
        const hr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(spaceId, locked.detail) };
        return this.buildTaskFailure(task, "human_required", hr.detail, {
          actionReceiptId, controlMode: "human", receipts: [], url: liveUrl, title: safeGetTitle(wc), humanRequired: hr,
        });
      }
      if (liveUrl !== "about:blank" && this.host.probeSecurityBlock) {
        let block: { reason: string; detail: string } | null = null;
        try {
          block = await this.host.probeSecurityBlock(wc);
        } catch (err) {
          if (!wc.isDestroyed?.()) {
            return this.buildTaskFailure(
              task, "failed",
              `SECURITY_PROBE_FAILED: 幂等回放前页面安检失败 (${err instanceof Error ? err.message : String(err)})`,
              { actionReceiptId, receipts: [], url: liveUrl, title: safeGetTitle(wc) },
            );
          }
        }
        if (block) {
          const locked = await this.host.applyHumanLock(spaceId, block.reason, block.detail);
          this.host.emitState();
          const hr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(spaceId, locked.detail) };
          return this.buildTaskFailure(task, "human_required", hr.detail, {
            actionReceiptId, controlMode: "human", receipts: [], url: liveUrl, title: safeGetTitle(wc), humanRequired: hr,
          });
        }
      }
    }

    // Final post-await control & epoch verification right before exit (R2-5).
    const rtAfter = this.host.getSpaceRuntime(spaceId);
    if (!rtAfter || rtAfter.controlMode !== "ai" || rtAfter.controlEpoch !== epochAtEntry || rtAfter.sessionEpoch !== sessionAtEntry) {
      if (rtAfter?.controlMode === "human") {
        const hr = {
          reason: rtAfter.humanRequired?.reason ?? "human_takeover",
          detail: this.host.formatHumanRequiredDetail(spaceId, rtAfter.humanRequired?.detail ?? "当前处于人工接管模式"),
        };
        return this.buildTaskFailure(task, "human_required", hr.detail, {
          actionReceiptId, controlMode: "human", receipts: [], humanRequired: hr,
        });
      }
      return this.buildTaskFailure(task, "stopped", "SPACE_CONTROL_CHANGED: 校验期间工作区控制代次已变化", {
        actionReceiptId, receipts: [], controlMode: rtAfter?.controlMode ?? "human",
      });
    }
    return null;
  }

  private async evaluateCheckpoint(
    task: NormalizedActTask,
    spaceId: string,
    digest: string,
    sessionEpoch: number,
    actionReceiptId?: string,
  ): Promise<{ immediate?: BrowserActTaskResult; resume?: IdempotencyCheckpoint }> {
    if (!task.effectiveKey) return {};
    const nowMs = Date.now();
    const curMode = this.host.getSpaceRuntime(spaceId)?.controlMode ?? "ai";

    // 1. Check unified lightweight executedLedger FIRST (R2-4: never evicted by normal snapshot checkpoints).
    const ledger = this.executedLedger.get(task.effectiveKey);
    if (ledger && ledger.expiresAtMs > nowMs) {
      if (ledger.spaceId !== spaceId || ledger.digest !== digest) {
        return {
          immediate: this.buildTaskFailure(task, "failed", "IDEMPOTENCY_CONFLICT: 幂等键已绑定其他工作区或操作参数", { actionReceiptId }),
        };
      }
      if (ledger.kind === "uncertain") {
        // Never leak extractedText or snapshot from uncertain records, especially in human mode (R2-5).
        return {
          immediate: this.buildTaskFailure(
            task, "uncertain",
            ledger.error ?? "UNCERTAIN_STEP_OUTCOME: 上次写步骤结果未知，禁止自动重试以防重复提交，请先 inspect 核实",
            {
              actionReceiptId,
              controlMode: curMode,
              receipts: stripReceiptsExtractedText(ledger.receipts ?? []).map((r) => ({ ...r, deduplicated: true })),
            },
          ),
        };
      }
      if (ledger.kind === "session_changed") {
        return {
          immediate: this.buildTaskFailure(
            task, "failed",
            ledger.error ?? "IDEMPOTENCY_SESSION_CHANGED: 工作区会话已变更，旧幂等键已失效",
            { actionReceiptId, controlMode: curMode },
          ),
        };
      }
      // ledger.kind === "completed"
      if (ledger.sessionEpoch !== sessionEpoch) {
        const err = "IDEMPOTENCY_SESSION_CHANGED: 工作区会话已变更（接管/清空/导新 Cookie），旧幂等记录已失效，请更换新幂等键并 inspect 核实";
        this.saveLedgerEntry(task.effectiveKey, {
          kind: "session_changed", spaceId, digest, sessionEpoch, origin: ledger.origin,
          actionReceiptId: ledger.actionReceiptId, error: err,
        });
        return { immediate: this.buildTaskFailure(task, "failed", err, { actionReceiptId, controlMode: curMode }) };
      }
      // Check origin drift if a live view exists.
      const liveWc = this.host.getWebContentsIfExists?.(spaceId);
      if (ledger.origin && liveWc && !liveWc.isDestroyed?.()) {
        const liveOrigin = extractHttpOrigin(safeGetUrl(liveWc));
        if (liveOrigin && liveOrigin !== ledger.origin) {
          const err = `IDEMPOTENCY_SESSION_CHANGED: 页面站点已从 ${ledger.origin} 变更至 ${liveOrigin}，旧幂等记录已失效`;
          this.saveLedgerEntry(task.effectiveKey, {
            kind: "session_changed", spaceId, digest, sessionEpoch, origin: liveOrigin,
            actionReceiptId: ledger.actionReceiptId, error: err,
          });
          return { immediate: this.buildTaskFailure(task, "failed", err, { actionReceiptId, controlMode: curMode }) };
        }
      }
      const blocked = await this.verifyLiveSecurityForReplay(task, spaceId, actionReceiptId);
      if (blocked) return { immediate: blocked };

      // Prefer rich checkpoint result if still resident, else return lightweight ledger deduplication (zero re-click!).
      const rich = this.checkpoints.get(task.effectiveKey);
      if (rich && rich.expiresAtMs > nowMs && rich.finalResult?.ok && rich.spaceId === spaceId && rich.digest === digest) {
        return { immediate: deduplicateTaskResult(rich.finalResult, task.taskId) };
      }
      const summary = this.host.getSpaceSummary(spaceId);
      return {
        immediate: {
          taskId: task.taskId, spaceId, ok: true, status: "deduplicated",
          actionReceiptId: ledger.actionReceiptId, deduplicated: true,
          receipts: [], url: summary.url, title: summary.title, controlMode: "ai",
        },
      };
    }

    // 2. Check partial checkpoints without pruning on read (B09).
    const existing = this.checkpoints.get(task.effectiveKey);
    if (!existing || existing.expiresAtMs <= nowMs) return {};

    if (existing.spaceId !== spaceId || existing.digest !== digest) {
      return {
        immediate: this.buildTaskFailure(task, "failed", "IDEMPOTENCY_CONFLICT: 幂等键已绑定其他工作区或操作参数", { actionReceiptId }),
      };
    }
    if (existing.finalResult && existing.finalResult.ok) {
      if (existing.sessionEpoch !== sessionEpoch) {
        const err = "IDEMPOTENCY_SESSION_CHANGED: 工作区会话已变更（接管/清空/导新 Cookie），旧幂等记录已失效，请更换新幂等键并 inspect 核实";
        this.saveLedgerEntry(task.effectiveKey, {
          kind: "session_changed", spaceId, digest, sessionEpoch, origin: existing.originAtCheckpoint,
          actionReceiptId: existing.finalResult.actionReceiptId, error: err,
        });
        return { immediate: this.buildTaskFailure(task, "failed", err, { actionReceiptId, controlMode: curMode }) };
      }
      const blocked = await this.verifyLiveSecurityForReplay(task, spaceId, actionReceiptId);
      if (blocked) return { immediate: blocked };
      return { immediate: deduplicateTaskResult(existing.finalResult, task.taskId) };
    }
    if (existing.completedReceipts.length > 0) {
      if (existing.sessionEpoch !== sessionEpoch) {
        const err = "IDEMPOTENCY_SESSION_CHANGED: 工作区会话已变更（接管/清空/导新 Cookie），旧步骤检查点已失效，请更换新幂等键并 inspect 核实";
        this.saveLedgerEntry(task.effectiveKey, {
          kind: "session_changed", spaceId, digest, sessionEpoch, origin: existing.originAtCheckpoint,
          actionReceiptId: existing.completedReceipts[0]?.actionReceiptId ?? createReceiptId("act"), error: err,
        });
        return { immediate: this.buildTaskFailure(task, "failed", err, { actionReceiptId, controlMode: curMode }) };
      }
      return { resume: existing };
    }
    return {};
  }

  private async dispatchNormalizedTaskSafe(task: NormalizedActTask, runSignal: AbortSignal): Promise<BrowserActTaskResult> {
    try {
      return await this.dispatchNormalizedTask(task, runSignal);
    } catch (err) {
      return this.buildTaskFailure(task, "failed", err instanceof Error ? err.message : String(err));
    }
  }

  private async dispatchNormalizedTask(task: NormalizedActTask, runSignal: AbortSignal): Promise<BrowserActTaskResult> {
    const resolved = this.host.resolveSpace(task.spaceId);
    if (!resolved.ok) {
      return {
        taskId: task.taskId, spaceId: task.spaceId, ok: false, status: "failed",
        actionReceiptId: createReceiptId("err"), receipts: [], url: "about:blank", title: "",
        controlMode: "ai", error: resolved.error,
      };
    }

    const { space, runtime } = resolved;
    const digest = computeBrowserActTaskDigest({
      clientId: this.host.getClientId() ?? null,
      spaceId: space.spaceId,
      steps: task.steps,
      returnDiff: task.returnDiff,
    });

    // Synchronously check & claim global inFlightByKey BEFORE any await to seal cross-space same-key races (R2-4).
    let releaseFlight: ((res: BrowserActTaskResult) => void) | undefined;
    let flightPromise: Promise<BrowserActTaskResult> | undefined;
    if (task.effectiveKey) {
      const existingFlight = this.inFlightByKey.get(task.effectiveKey);
      if (existingFlight) {
        if (existingFlight.spaceId !== space.spaceId || existingFlight.digest !== digest) {
          return this.buildTaskFailure(task, "failed", "IDEMPOTENCY_CONFLICT: 幂等键已绑定其他工作区或操作参数");
        }
        const awaited = await existingFlight.promise;
        if (!awaited.ok) {
          return {
            ...awaited,
            taskId: task.taskId,
            ...(awaited.status === "uncertain" || awaited.status === "human_required"
              ? { receipts: stripReceiptsExtractedText(awaited.receipts), snapshot: undefined }
              : {}),
          };
        }
        const blocked = await this.verifyLiveSecurityForReplay(task, space.spaceId);
        return blocked ?? deduplicateTaskResult(awaited, task.taskId);
      }
      flightPromise = new Promise<BrowserActTaskResult>((resolve) => { releaseFlight = resolve; });
      this.inFlightByKey.set(task.effectiveKey, { spaceId: space.spaceId, digest, promise: flightPromise });
    }

    let finalResult: BrowserActTaskResult | undefined;
    try {
      if (task.effectiveKey) {
        const checked = await this.evaluateCheckpoint(task, space.spaceId, digest, runtime.sessionEpoch);
        if (checked.immediate) {
          finalResult = checked.immediate;
          return finalResult;
        }
      }

      // Lock controlEpoch & sessionEpoch at enqueue time (B07 / R2-B02).
      const enqueuedEpoch = runtime.controlEpoch;
      const enqueuedSessionEpoch = runtime.sessionEpoch;
      finalResult = await this.enqueueSpaceRun(
        space.spaceId,
        runSignal,
        () => this.runQueuedTask(task, space, digest, enqueuedEpoch, enqueuedSessionEpoch, runSignal),
        () => this.buildTaskFailure(task, "stopped", "TASK_CANCELLED: 请求在排队期间已取消或超时"),
      );
      return finalResult;
    } finally {
      if (task.effectiveKey && releaseFlight) {
        const resolvedRes = finalResult ?? this.buildTaskFailure(task, "failed", "TASK_EXECUTION_ABORTED: 任务异常中止");
        if (this.inFlightByKey.get(task.effectiveKey)?.promise === flightPromise) {
          this.inFlightByKey.delete(task.effectiveKey);
        }
        releaseFlight(resolvedRes);
      }
    }
  }

  private async runQueuedTask(
    task: NormalizedActTask,
    space: BrowserSpace,
    digest: string,
    enqueuedEpoch: number,
    enqueuedSessionEpoch: number,
    runSignal: AbortSignal,
  ): Promise<BrowserActTaskResult> {
    const actionReceiptId = createReceiptId("act");
    const rtStart = this.host.getSpaceRuntime(space.spaceId);
    if (!rtStart) {
      return this.buildTaskFailure(task, "stopped", "SPACE_CONTROL_CHANGED: 工作区已被移除", { actionReceiptId });
    }
    if (runSignal.aborted) {
      return this.buildTaskFailure(task, "stopped", "TASK_CANCELLED: 请求在排队期间已取消或超时", {
        actionReceiptId, controlMode: rtStart.controlMode,
      });
    }
    if (rtStart.controlEpoch !== enqueuedEpoch || rtStart.sessionEpoch !== enqueuedSessionEpoch || rtStart.controlMode !== "ai") {
      const isHuman = rtStart.controlMode === "human";
      const hr = isHuman
        ? {
            reason: rtStart.humanRequired?.reason ?? "human_takeover",
            detail: this.host.formatHumanRequiredDetail(space.spaceId, rtStart.humanRequired?.detail ?? "当前处于人工接管模式"),
          }
        : undefined;
      const errMsg = isHuman ? `SPACE_CONTROL_CHANGED: ${hr!.detail}` : "SPACE_CONTROL_CHANGED: 工作区控制代次或会话已变化，排队旧任务已作废";
      return this.buildTaskFailure(task, isHuman ? "human_required" : "stopped", errMsg, {
        actionReceiptId, controlMode: rtStart.controlMode, humanRequired: hr,
        receipts: [
          makeReceipt(actionReceiptId, 0, task.steps[0]?.type ?? "unknown", false, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: "blocked", blockedReason: hr?.reason ?? "space_control_changed",
            ...(hr ? { humanRequired: hr } : {}), error: sanitizeSnapshotText(errMsg, 400),
          }),
        ],
      });
    }

    const checked = await this.evaluateCheckpoint(task, space.spaceId, digest, rtStart.sessionEpoch, actionReceiptId);
    if (checked.immediate) return checked.immediate;
    const checkpoint = checked.resume;

    const taskAbort = new AbortController();
    const onRunAbort = () => {
      if (!taskAbort.signal.aborted) taskAbort.abort(runSignal.reason ?? new Error("TASK_CANCELLED"));
    };
    runSignal.addEventListener("abort", onRunAbort, { once: true });
    const unregisterAbort = this.host.registerSpaceAbortController(space.spaceId, taskAbort);
    this.host.setSpaceTaskRunning(space.spaceId, true);

    try {
      const wc = await this.host.getOrCreateWebContents(space.spaceId, {
        skipInitialHomeLoad: task.steps[0]?.type === "navigate",
      });

      if (checkpoint?.originAtCheckpoint) {
        const liveOrigin = extractHttpOrigin(safeGetUrl(wc));
        if (liveOrigin && liveOrigin !== checkpoint.originAtCheckpoint) {
          const err = `IDEMPOTENCY_SESSION_CHANGED: 页面站点已从 ${checkpoint.originAtCheckpoint} 变更至 ${liveOrigin}，旧步骤检查点已失效`;
          this.saveLedgerEntry(task.effectiveKey, {
            kind: "session_changed", spaceId: space.spaceId, digest,
            sessionEpoch: enqueuedSessionEpoch, origin: liveOrigin, actionReceiptId, error: err,
          });
          return this.buildTaskFailure(task, "failed", err, { actionReceiptId, url: safeGetUrl(wc), title: safeGetTitle(wc) });
        }
      }

      const completedReceipts: BrowserActionReceipt[] = checkpoint ? checkpoint.completedReceipts.map((r) => ({ ...r })) : [];
      const receipts: BrowserActionReceipt[] = checkpoint ? checkpoint.completedReceipts.map((r) => ({ ...r, deduplicated: true })) : [];
      let originAtCheckpoint: string | null = checkpoint?.originAtCheckpoint ?? extractHttpOrigin(safeGetUrl(wc));

      const isControlAlive = (): boolean => {
        if (taskAbort.signal.aborted) return false;
        const rt = this.host.getSpaceRuntime(space.spaceId);
        return Boolean(rt && rt.controlEpoch === enqueuedEpoch && rt.sessionEpoch === enqueuedSessionEpoch && rt.controlMode === "ai" && !wc.isDestroyed?.());
      };

      const persistPartial = () => {
        if (completedReceipts.length > 0) {
          this.saveCheckpoint(task.effectiveKey, {
            spaceId: space.spaceId, digest, sessionEpoch: enqueuedSessionEpoch,
            originAtCheckpoint, completedReceipts, finalResult: null,
          });
        }
      };

      let haltedStatus: BrowserActTaskStatus | undefined;
      let haltedHr: { reason: string; detail: string } | undefined;
      let lastError: string | undefined;

      // Pre-step-0 security probe when first pending step is NOT navigate (including extract) (B04 / R2-6).
      const firstPendingStep = task.steps[completedReceipts.length];
      if (firstPendingStep && firstPendingStep.type !== "navigate" && isControlAlive()) {
        const entryUrl = safeGetUrl(wc);
        const entryPolicy = checkBrowserUrlPolicy(entryUrl);
        if (!entryPolicy.allowed) {
          persistPartial();
          const locked = await this.host.applyHumanLock(space.spaceId, entryPolicy.reason ?? "forbidden_protocol", entryPolicy.detail ?? "当前页面 URL 触发安全策略拦截");
          haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
          haltedStatus = "human_required";
          lastError = haltedHr.detail;
          receipts.push(makeReceipt(actionReceiptId, completedReceipts.length, firstPendingStep.type, false, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: "blocked", blockedReason: haltedHr.reason, humanRequired: haltedHr,
            error: sanitizeSnapshotText(lastError, 400),
          }));
        } else if (entryUrl !== "about:blank" && this.host.probeSecurityBlock) {
          let preBlock: { reason: string; detail: string } | null = null;
          let probeErr: string | undefined;
          try {
            preBlock = await this.host.probeSecurityBlock(wc);
          } catch (err) {
            if (!wc.isDestroyed?.()) probeErr = sanitizeSnapshotText(err instanceof Error ? err.message : String(err), 300);
          }
          if (probeErr) {
            persistPartial();
            haltedStatus = "failed";
            lastError = `SECURITY_PROBE_FAILED: 执行前安全探测异常 (${probeErr})`;
            receipts.push(makeReceipt(actionReceiptId, completedReceipts.length, firstPendingStep.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
              verification: "blocked", error: lastError,
            }));
          } else if (preBlock) {
            persistPartial();
            const locked = await this.host.applyHumanLock(space.spaceId, preBlock.reason, preBlock.detail);
            haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
            haltedStatus = "human_required";
            lastError = haltedHr.detail;
            receipts.push(makeReceipt(actionReceiptId, completedReceipts.length, firstPendingStep.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
              verification: "blocked", blockedReason: haltedHr.reason, humanRequired: haltedHr,
              error: sanitizeSnapshotText(lastError, 400),
            }));
          }
        }
      }

      for (let i = completedReceipts.length; !haltedStatus && i < task.steps.length; i++) {
        const step = task.steps[i]!;
        this.host.setSpaceActivity(space.spaceId, {
          status: "running",
          summary: sanitizeSnapshotText(`步骤 ${i + 1}/${task.steps.length}: ${step.type}`, 120),
          stepIndex: i,
          totalSteps: task.steps.length,
          updatedAt: nowIso(),
        });

        if (!isControlAlive()) {
          persistPartial();
          const rtNow = this.host.getSpaceRuntime(space.spaceId);
          if (rtNow?.controlMode === "human") {
            haltedHr = {
              reason: rtNow.humanRequired?.reason ?? "human_takeover",
              detail: this.host.formatHumanRequiredDetail(space.spaceId, rtNow.humanRequired?.detail ?? "人工已接管，终止后续 AI 动作"),
            };
            haltedStatus = "human_required";
            lastError = `SPACE_CONTROL_CHANGED: ${haltedHr.detail}`;
          } else {
            haltedStatus = "stopped";
            lastError = taskAbort.signal.aborted ? "TASK_CANCELLED: 任务已取消或超时" : "SPACE_CONTROL_CHANGED: 工作区控制状态变更，任务已终止";
          }
          receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: "blocked", blockedReason: haltedHr?.reason ?? "space_control_changed",
            ...(haltedHr ? { humanRequired: haltedHr } : {}), error: sanitizeSnapshotText(lastError, 400),
          }));
          break;
        }

        const liveUrl = safeGetUrl(wc);
        const livePolicy = step.type !== "navigate" ? checkBrowserUrlPolicy(liveUrl) : { allowed: true as const };
        const risk = livePolicy.allowed
          ? this.host.domBrain.inspectStepForHighRisk(space.spaceId, step, step.type === "navigate" ? undefined : liveUrl)
          : { blocked: true, reason: livePolicy.reason ?? "forbidden_protocol", detail: livePolicy.detail ?? "当前页面 URL 触发安全策略拦截" };

        if (risk.blocked) {
          persistPartial();
          const locked = await this.host.applyHumanLock(space.spaceId, risk.reason ?? "payment_blocked", risk.detail ?? "触发高危动作安全拦截");
          haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
          haltedStatus = "human_required";
          lastError = haltedHr.detail;
          receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: "blocked", blockedReason: haltedHr.reason, humanRequired: haltedHr,
            error: sanitizeSnapshotText(lastError, 400),
          }));
          break;
        }

        const stepCtx: BrowserStepExecutionContext = {
          spaceId: space.spaceId,
          partition: space.partition,
          enqueuedEpoch,
          signal: taskAbort.signal,
          isControlAlive,
          ensureWarmSurface: () => this.host.ensureWarmSurface(space.spaceId),
          getNavSeq: () => this.host.getNavSeq(space.spaceId),
          waitForLoadQuiet: (ms?: number) => this.host.waitForLoadQuiet(space.spaceId, ms),
        };

        let outcome: StepExecutionOutcome;
        try {
          outcome = await this.host.cdpDriver.executeStep(wc, step, stepCtx, this.host.domBrain);
        } catch (err) {
          const errText = sanitizeSnapshotText(err instanceof Error ? err.message : String(err), 400);
          if (WRITE_STEP_TYPES.has(step.type) || wc.isDestroyed?.() === true) {
            const uErr = `UNCERTAIN_STEP_OUTCOME: 第 ${i} 步(${step.type})执行异常(${errText})，结果未知，禁止自动重试以防重复提交，请先 inspect 核实`;
            this.saveLedgerEntry(task.effectiveKey, {
              kind: "uncertain", spaceId: space.spaceId, digest, sessionEpoch: enqueuedSessionEpoch,
              origin: originAtCheckpoint, actionReceiptId, error: uErr, receipts: [...completedReceipts],
            });
            haltedStatus = "uncertain";
            lastError = uErr;
            receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}), verification: "uncertain", error: uErr,
            }));
          } else {
            persistPartial();
            haltedStatus = taskAbort.signal.aborted ? "stopped" : "failed";
            lastError = errText;
            receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}), verification: "blocked", error: errText,
            }));
          }
          break;
        }

        if (outcome.ok) {
          const extractedText = outcome.extractedText !== undefined ? sanitizeSnapshotText(outcome.extractedText) : undefined;
          const stepReceipt = makeReceipt(actionReceiptId, i, step.type, true, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: outcome.verification,
            ...(extractedText !== undefined ? { extractedText } : {}),
          });
          receipts.push(stepReceipt);
          completedReceipts.push(stepReceipt);
          const nextOrigin = extractHttpOrigin(safeGetUrl(wc));
          if (nextOrigin) originAtCheckpoint = nextOrigin;
          this.host.syncSpaceMetadata(space.spaceId);
          persistPartial();
          if (i + 1 < task.steps.length && POST_STEP_PROBE_TYPES.has(step.type) && this.host.probeSecurityBlock) {
            let postBlock: { reason: string; detail: string } | null = null;
            let postProbeErr: string | undefined;
            try {
              postBlock = await this.host.probeSecurityBlock(wc);
            } catch (err) {
              if (!wc.isDestroyed?.()) postProbeErr = sanitizeSnapshotText(err instanceof Error ? err.message : String(err), 300);
            }
            if (postProbeErr) {
              const locked = await this.host.applyHumanLock(space.spaceId, "human_takeover", `步骤后安全探测异常，已中止后续动作 (${postProbeErr})`);
              haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
              haltedStatus = "human_required";
              lastError = `SECURITY_PROBE_FAILED: ${haltedHr.detail}`;
              break;
            }
            if (postBlock) {
              await this.host.applyHumanLock(space.spaceId, postBlock.reason, postBlock.detail);
            }
          }
          continue;
        }

        // R2-3: Any failed step that ALREADY dispatched input (even if it also triggered humanRequired such as file_picker_required)
        // MUST record an uncertain ledger tombstone so retries after handback never double-click!
        if (outcome.dispatchedInput || outcome.verification === "uncertain") {
          const rawReason = sanitizeSnapshotText(outcome.error ?? outcome.humanRequired?.detail ?? "步骤执行结果未知", 300);
          const uErr = `UNCERTAIN_STEP_OUTCOME: 第 ${i} 步(${step.type})已发出输入但结果未知(${rawReason})，禁止自动重试以防重复提交，请先 inspect 核实`;
          this.saveLedgerEntry(task.effectiveKey, {
            kind: "uncertain", spaceId: space.spaceId, digest, sessionEpoch: enqueuedSessionEpoch,
            origin: originAtCheckpoint, actionReceiptId, error: uErr, receipts: [...completedReceipts],
          });
          const rtNow = this.host.getSpaceRuntime(space.spaceId);
          const effectiveHrReason =
            outcome.humanRequired?.reason ??
            outcome.blockedReason ??
            (rtNow?.controlMode === "human" ? rtNow.humanRequired?.reason : undefined);
          const effectiveHrDetail =
            outcome.humanRequired?.detail ??
            (rtNow?.controlMode === "human" ? rtNow.humanRequired?.detail : undefined);
          if (effectiveHrReason) {
            const locked = await this.host.applyHumanLock(
              space.spaceId,
              effectiveHrReason,
              effectiveHrDetail ?? rawReason,
            );
            haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
            haltedStatus = "human_required";
            lastError = haltedHr.detail;
            receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
              verification: "uncertain", blockedReason: haltedHr.reason, humanRequired: haltedHr, error: sanitizeSnapshotText(lastError, 400),
            }));
          } else {
            haltedStatus = "uncertain";
            lastError = uErr;
            receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
              ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}), verification: "uncertain", error: uErr,
            }));
          }
          break;
        }

        persistPartial();
        if (outcome.humanRequired || outcome.blockedReason) {
          const locked = await this.host.applyHumanLock(
            space.spaceId,
            outcome.humanRequired?.reason ?? outcome.blockedReason ?? "human_takeover",
            outcome.humanRequired?.detail ?? outcome.error ?? "触发安全策略拦截",
          );
          haltedHr = { reason: locked.reason, detail: this.host.formatHumanRequiredDetail(space.spaceId, locked.detail) };
          haltedStatus = "human_required";
          lastError = haltedHr.detail;
          receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
            ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}),
            verification: outcome.verification, blockedReason: haltedHr.reason, humanRequired: haltedHr,
            error: sanitizeSnapshotText(lastError, 400),
          }));
          break;
        }

        const rtAfter = this.host.getSpaceRuntime(space.spaceId);
        const controlBroken = taskAbort.signal.aborted || !rtAfter || rtAfter.controlEpoch !== enqueuedEpoch || rtAfter.controlMode !== "ai";
        haltedStatus = controlBroken ? (rtAfter?.controlMode === "human" ? "human_required" : "stopped") : "failed";
        lastError = sanitizeSnapshotText(outcome.error ?? "步骤执行失败", 400);
        receipts.push(makeReceipt(actionReceiptId, i, step.type, false, {
          ...(task.effectiveKey ? { idempotencyKey: task.effectiveKey } : {}), verification: outcome.verification, error: lastError,
        }));
        break;
      }

      let snapshot: BrowserInspectResult | undefined;
      if (!taskAbort.signal.aborted && !wc.isDestroyed?.() && haltedStatus !== "human_required" && !haltedHr) {
        try {
          snapshot = await this.host.inspectSpaceForAct(space.spaceId, {
            returnDiff: task.returnDiff,
            maxElements: task.isBatch ? BATCH_SNAPSHOT_MAX_ELEMENTS : SINGLE_SNAPSHOT_MAX_ELEMENTS,
            maxTextExcerpt: task.isBatch ? BATCH_SNAPSHOT_MAX_TEXT : SINGLE_SNAPSHOT_MAX_TEXT,
            signal: taskAbort.signal,
          });
          if (snapshot.humanRequired) {
            haltedHr = {
              reason: snapshot.humanRequired.reason,
              detail: this.host.formatHumanRequiredDetail(space.spaceId, snapshot.humanRequired.detail),
            };
            haltedStatus ??= "human_required";
            lastError ??= haltedHr.detail;
          }
        } catch (err) {
          lastError ??= sanitizeSnapshotText(err instanceof Error ? err.message : String(err), 400);
        }
      }

      const finalControlMode: BrowserControlMode = this.host.getSpaceRuntime(space.spaceId)?.controlMode ?? "ai";
      const ok = !haltedStatus && !lastError && !haltedHr && receipts.every((r) => r.ok);
      const finalStatus: BrowserActTaskStatus = ok ? "completed" : haltedStatus ?? (haltedHr ? "human_required" : "failed");

      // R2-6: Zero text/snapshot exfiltration whenever a task halts for human/security lock!
      const isSecurityOrHumanHalt = finalStatus === "human_required" || Boolean(haltedHr) || finalControlMode === "human";
      const finalReceipts = isSecurityOrHumanHalt ? stripReceiptsExtractedText(receipts) : receipts;
      const finalSnapshot = isSecurityOrHumanHalt ? undefined : snapshot;

      const taskResult: BrowserActTaskResult = {
        taskId: task.taskId,
        spaceId: space.spaceId,
        ok,
        status: finalStatus,
        actionReceiptId,
        receipts: finalReceipts,
        url: finalSnapshot?.url ?? safeGetUrl(wc),
        title: sanitizeSnapshotText(finalSnapshot?.title ?? safeGetTitle(wc), 300),
        controlMode: finalControlMode,
        ...(finalSnapshot ? { snapshot: finalSnapshot } : {}),
        ...(haltedHr ? { humanRequired: haltedHr } : {}),
        ...(lastError ? { error: sanitizeSnapshotText(lastError, 500) } : {}),
      };

      if (ok && task.effectiveKey) {
        this.saveCheckpoint(task.effectiveKey, {
          spaceId: space.spaceId, digest, sessionEpoch: enqueuedSessionEpoch,
          originAtCheckpoint, completedReceipts, finalResult: taskResult,
        });
        this.saveLedgerEntry(task.effectiveKey, {
          kind: "completed", spaceId: space.spaceId, digest,
          sessionEpoch: enqueuedSessionEpoch, origin: originAtCheckpoint, actionReceiptId,
        });
      }

      this.host.setSpaceActivity(space.spaceId, {
        status: ok ? "idle" : finalStatus === "human_required" ? "paused" : "error",
        summary: sanitizeSnapshotText(ok ? `已完成 ${task.steps.length} 步操作` : lastError ?? "操作未完成", 120),
        updatedAt: nowIso(),
      });
      this.host.emitState();
      return taskResult;
    } finally {
      runSignal.removeEventListener("abort", onRunAbort);
      unregisterAbort();
      this.host.setSpaceTaskRunning(space.spaceId, false);
    }
  }
}
