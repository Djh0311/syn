import { readApiKeyProviderMetadataUnlocked } from "../../infra/gateway/credentialBundleOwner";
import {
  PURE_LABOR_POOL_PROVIDER_ID,
  parseApiKeyModelId,
} from "../../shared/contracts/apiKeyProviders";
import {
  normalizeManualSelectedTarget,
  type ManualSelectedApiKeyTarget,
} from "../../shared/contracts/paidBillingPolicy";
import { redactImageData, redactSecrets } from "../../shared/redaction";
import { createExactStreamSanitizer } from "../../shared/redaction";
import type {
  AcpConfigOption,
  AssistantContentBlock,
  CreateNotificationRequest,
  ErrorEnvelope,
  PendingApproval,
  PendingQuestionCard,
  QueueMessageRequest,
  RetryLineage,
  ThreadRecord,
  TranscriptItem,
  WorkflowItem,
} from "../../shared/protocol";
import type { QuestionCardExpireReason, QuestionCardState } from "../../shared/contracts/questionCardStateMachine";
import {
  deriveTurnCallerRole,
  type SynHubCallerIdentity,
} from "../../shared/contracts/synHubAuthz";
import type { TurnState } from "./turnStateMachine";
import type { StagedAssistantImage } from "../filePreview";
import type { Rpc, RpcData } from "../acpRpc";

export type NativeVaultProvider = "devin" | "factory" | "cursor";

export type SessionRpc = Pick<Rpc, "send" | "call" | "init" | "close"> & {
  readonly child?: Rpc["child"];
  hasRotatedCredentials?(opts?: { requireValid?: boolean }): Promise<boolean>;
};
import type { ClaudeCliRunner } from "../claudeAdapter";
import type { Entry } from "../acpEntries";
import type { IndexDb, ThreadPatch } from "../db";
import type { TranscriptStore } from "../transcriptStore";
import type { EventBus } from "../eventBus";
import type { ConversationMeta } from "../conversationMeta";
import type { SessionRouteBindingStore } from "../sessionRouteBinding";
import type { LennyAutoResume } from "../lennyAutoResume";
import type { GatewayService } from "../gateway/gatewayService";
import type { turnPrice } from "../usage/turnLedger";

/** Shown when a cancelled turn could not be fully stopped; conversations.ts keys the 500 response on this exact text. */
export const CLEANUP_FAILED_MESSAGE = "上一轮任务没能完全停下来，请稍后点「重试」";

export type Item<K extends TranscriptItem["type"]> = Extract<TranscriptItem, { type: K }>;
export type Outcome = "ok" | "error" | "cancelled";
export type RestrictedWriteScope = "harness_docs_only";
export interface TurnSettledMeta {
  willContinueCloseout?: boolean;
  runId?: string;
  requestId?: string;
  summary?: string;
  userText?: string;
  createdBy?: string;
  startedAt?: string;
  finishedAt?: string;
  touchedFiles?: string[];
  outcome?: Outcome;
}
export const HARNESS_RESTRICTED_CREATED_BY = new Set(["harness_closeout_auto", "harness_align_docs"]);
export function isHarnessRestrictedCreatedBy(createdBy?: string | null): boolean {
  return Boolean(createdBy && HARNESS_RESTRICTED_CREATED_BY.has(createdBy));
}

export const MAX_PROMPT_RPC_MS = Math.max(1000, Number(process.env.SYN_V2_PROMPT_TIMEOUT_MS ?? 6 * 60 * 60 * 1000));
export const DEFAULT_PROBE_WAIT_MS = 5000;
export const ACTIVE_STREAM_WINDOW_MS = 4_000;
export const MAX_REPLAY_TEXT_BYTES = 4 * 1024 * 1024;
export const MAX_LOAD_HISTORY_TEXT_BYTES = 8 * 1024 * 1024;

export type TurnRequest = QueueMessageRequest & {
  interruptedTask?: string;
  workflows?: WorkflowItem[];
  retryOf?: RetryLineage;
  hidden?: boolean;
  canAuthorize?: boolean;
};

export type ResumeContext = {
  sinceSwitch: number;
  failoverFrom: string;
  retryCount: number;
  requestId?: string;
  failedCallId?: string;
  failedTurnId?: string;
};

export type LaunchOptions = Pick<QueueMessageRequest, "creationSource" | "createdBy" | "attachments" | "effort"> & {
  resume?: ResumeContext;
  runId?: string;
  requestId?: string;
  interruptedTask?: string;
  rawText?: string;
  retryOf?: RetryLineage;
  canAuthorize?: boolean;
};

export interface InternalResult {
  compacted?: boolean;
  timeoutMs: number;
  text: string;
  used?: number | null;
  size?: number | null;
  error?: string;
  stopReason?: string;
}

export type StagedReplayBlock =
  | { type: "text"; text: string }
  | { type: "image"; staged: StagedAssistantImage };

export type ReplayPart =
  | { type: "thought"; text: string }
  | { type: "assistant"; text: string; blocks: StagedReplayBlock[] };

export interface StagedHistoryTurn {
  userText?: string;
  parts: ReplayPart[];
  tools: (Item<"tool_call"> & { kind?: string })[];
}

export interface LoadingHistoryState {
  targetSid: string;
  turns: StagedHistoryTurn[];
  stagedImages: Set<string>;
  imageBudget: { remainingBytes: number; remainingCount: number };
  textBytes: number;
  overflowed: boolean;
}

export interface Turn {
  officialAccounts?: import("./officialAccountCli").OfficialIdentity[];
  prompt: string;
  userText?: string;
  echo?: string;
  replay?: {
    knownTools: Set<string>;
    previous: (Item<"thought"> | Item<"assistant">)[];
    segments: { user: string; parts: ReplayPart[] }[];
    stagedImages: Set<string>;
    imageBudget: { remainingBytes: number; remainingCount: number };
    textBytes: number;
    frozen?: boolean;
    echoAmbiguous?: boolean;
  };
  echoAmbiguous?: boolean;
  hasActivity?: boolean;
  textBytes?: number;
  outputBudgetExceeded?: boolean;
  hadToolSideEffect?: boolean;
  restrictedWriteScope?: RestrictedWriteScope;
  createdBy?: string;
  runId: string;
  requestId?: string;
  turnId: string;
  turnIdentity?: SynHubCallerIdentity;
  manualSelectedTarget?: ManualSelectedApiKeyTarget;
  parentCallId?: string;
  parentTurnId?: string;
  callIds: Set<string>;
  usage?: RpcData;
  price?: ReturnType<typeof turnPrice>;
  actualModel?: string;
  internal?: InternalResult;
  entryId: string;
  concurrentRouting?: boolean;
  start: number;
  assistant: Item<"assistant">;
  assistantBlocks: AssistantContentBlock[];
  hasAssistantImage: boolean;
  imageBudget: { remainingBytes: number; remainingCount: number };
  thought: Item<"thought">;
  tools: Map<string, Item<"tool_call"> & { kind?: string; locations?: string[] }>;
  output?: Record<"assistant" | "thought", ReturnType<typeof createExactStreamSanitizer>>;
  streamingOutput?: boolean;
  lastVisibleOutputAt?: number;
  visibleIdleTimer?: ReturnType<typeof setTimeout>;
  inlineThinkOpen?: boolean;
  questionCard?: PendingQuestionCard;
  questionTextFilter?: { push(delta: string): string; flush(): string };
}

export interface Session {
  promptSupportsImages?: boolean;
  supportsImages?: boolean;
  cliVersion?: string;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: RpcData;
  configOptions?: AcpConfigOption[];
  settingConfig?: boolean;
  permissionSync?: Promise<void>;
  lastActiveAt: number;
  restorable: boolean;
  reloadOfficialAccount?: boolean;
  mcpConfig?: string;
  mountedManagedHubUrl?: string | null;
  resolvedAccount?: string;
  rpc: SessionRpc | ClaudeCliRunner;
  cwd: string;
  sid?: string;
  loadingHistory?: LoadingHistoryState;
  turn?: Turn;
  lastSettledRunId?: string;
  lastSettledMeta?: TurnSettledMeta;
  activeTurnSeed?: { runId?: string; requestId?: string; userText?: string; createdBy?: string; startedAt: string };
  task?: Promise<void>;
  stopping?: Promise<void>;
  earlyUpdates?: RpcData[];
  steering?: boolean;
  steeredUserCancel?: boolean;
  activeRunToken?: symbol;
  closing: boolean;
  outcome?: Outcome;
  turnStateRef?: { current: TurnState };
  pendingRetry?: Parameters<LennyAutoResume["exhausted"]>[0] & { failedCallId?: string; failedTurnId?: string };
  userTask?: boolean;
  taskText?: string;
  model?: string;
  legacyModel?: string;
  modelConfigId?: string;
  modelConfigReadOnlyReason?: string;
  modelOptions?: Set<string>;
  advertisedModels?: Set<string>;
  effort?: string;
  effortConfigId?: string;
  effortConfigReadOnlyReason?: string;
  effortOptions?: Set<string>;
  configCatalogComplete?: boolean;
  configCatalogNote?: string;
  defaultModel?: string;
  needsDefaultProbe?: boolean;
  defaultProbe?: Promise<void>;
  restored?: boolean;
  rebuiltForRotationFrom?: string;
  lastCreationSource?: string;
  lastRestrictedContext?: { scope: RestrictedWriteScope; createdBy?: string; runId: string };
}

export interface ManagedModelResolution {
  modelId?: string;
  skippedEffort?: string;
  effortNote?: string;
  error?: string;
  code?: string;
  status?: number;
}

export type ManagedModelResolver = (
  entryId: string,
  requestedModelId?: string | null,
  sessionCurrentModel?: string,
  requestedEffort?: string | null,
) => ManagedModelResolution | Promise<ManagedModelResolution>;

export interface StartupContextProvider {
  resolveWorkflows?(threadId: string, ids?: string[]): WorkflowItem[];
  getPromptBlock(thread: ThreadRecord): string | null;
  markApplied(threadId: string): void;
}

/** Shared host state & orchestration hooks owned by AcpEngine and passed to agent modules. */
export type TurnIdentityListenerResult =
  | Promise<boolean | { ok: boolean; skipped?: boolean } | void>
  | boolean
  | { ok: boolean; skipped?: boolean }
  | void;

export type TurnIdentityListener = (
  identity: SynHubCallerIdentity | null,
  threadId: string,
  turnId?: string,
  mountedManagedHubUrl?: string | null,
) => TurnIdentityListenerResult;

export interface EngineHost {
  readonly db: IndexDb;
  readonly store: TranscriptStore;
  readonly bus: EventBus;
  readonly dir: string;
  readonly servers: unknown[];
  readonly meta: ConversationMeta;
  readonly routeBinding: SessionRouteBindingStore;
  readonly sessions: Map<string, Session>;
  readonly failureEnvelopes: Map<string, ErrorEnvelope>;
  readonly retryCleanup: Map<string, SessionRpc | ClaudeCliRunner>;
  readonly probes: Set<SessionRpc>;
  readonly approvals: Map<string, { approval: PendingApproval; rpcId: string | number }>;
  readonly questions: Map<string, PendingQuestionCard>;
  readonly closedQuestions: Map<string, PendingQuestionCard>;
  readonly closedQuestionToolCallIds?: Map<string, Set<string>>;
  readonly questionStates?: Map<string, QuestionCardState>;
  readonly queues: Map<string, { req: TurnRequest; runId: string }[]>;
  readonly listeners: Set<() => void>;
  readonly callbacks: Set<(thread: ThreadRecord, outcome: Outcome, meta?: TurnSettledMeta) => void | Promise<void>>;
  readonly startCallbacks: Set<(thread: ThreadRecord, meta?: { runId?: string; requestId?: string }) => void>;
  readonly callbacksInFlight: Set<Promise<void>>;
  isDisposed(): boolean;
  lookup(id: string): Entry;
  notify(request: CreateNotificationRequest): void;
  getStartupContextProvider(): StartupContextProvider | undefined;
  getResolveManagedModel(): ManagedModelResolver | undefined;
  checkBotExecution?: (botId: string) => void;
  getEnvProvider(): ((thread: ThreadRecord) => NodeJS.ProcessEnv) | undefined;
  getMcpProvider(): ((thread?: ThreadRecord) => unknown[]) | undefined;
  getAutoResume(): LennyAutoResume | undefined;
  setAutoResume(ar: LennyAutoResume | undefined): void;
  getRoutePaths(): GatewayService["routeMetadataPaths"] | undefined;
  setRoutePaths(paths: GatewayService["routeMetadataPaths"] | undefined): void;
  getOwnGatewayUrl(): string | undefined;
  setOwnGatewayUrl(url: string | undefined): void;
  getClaudeAccountLabel(): string | undefined;
  setClaudeAccountLabel(label: string | undefined): void;
  getDevinAccountLabel(): string | undefined;
  setDevinAccountLabel(label: string | undefined): void;
  getDevinAccountTier?(): string | undefined;
  setDevinAccountTier?(tier: string | undefined): void;
  getNativeAccountLabel?(provider: NativeVaultProvider): string | undefined;
  setNativeAccountLabel?(provider: NativeVaultProvider, label: string | undefined): void;
  getMachineId?(): string | undefined;
  notifyTurnIdentity?: TurnIdentityListener;
  busy(id: string): boolean;
  pending(id?: string): PendingApproval[];
  pendingQuestion?(id: string): PendingQuestionCard | null;
  setQuestion?(id: string, card: PendingQuestionCard): void;
  expireQuestion?(id: string, reason?: QuestionCardExpireReason): void;
  rememberClosedQuestionToolCallId?(id: string, toolCallId: string): void;
  isQuestionToolCallClosed?(id: string, toolCallId: string): boolean;
  update(id: string, patch: ThreadPatch): ThreadRecord;
  emitThreadState?(id: string): void;
  item(item: TranscriptItem): void;
  receive(id: string, s: Session, m: RpcData): void;
  launch(
    thread: ThreadRecord,
    entry: Entry,
    text?: string,
    fresh?: boolean,
    opts?: LaunchOptions,
    internal?: InternalResult,
  ): Promise<void>;
  cancel(id: string, preserveQueue?: boolean): Promise<void>;
  resolve(id: string, approvalId: string, answer: import("../../shared/protocol").ResolveApprovalRequest, source?: "user" | "system"): ThreadRecord;
  settled(thread: ThreadRecord, outcome: Outcome, meta?: TurnSettledMeta): void;
  recordSettledRunId?(threadId: string, runId: string): void;
  preflightCwd(id: string): string;
  summary(thread: ThreadRecord, untilItemId?: string): string;
}

export function isStickyAgyEntry(entryId: string): boolean {
  return entryId === "agy" || entryId === "antigravity";
}

export function extractTurnSettledSummary(turn: Turn | undefined, status: Outcome, failure?: unknown): string | undefined {
  const text = turn?.assistant?.text?.replace(/\s+/g, " ").trim();
  if (text) return text.length > 240 ? text.slice(0, 240) + "…" : text;
  if (status === "error" && failure) {
    const msg = (failure instanceof Error ? failure.message : String(failure)).replace(/\s+/g, " ").trim();
    if (msg) return msg.length > 240 ? msg.slice(0, 240) + "…" : msg;
  }
  return undefined;
}

export function collectTurnTouchedFiles(host: EngineHost, threadId: string, runId?: string): string[] {
  if (!runId) return [];
  try {
    return (host.db?.touched?.(threadId) ?? [])
      .filter((f) => f.runId === runId)
      .map((f) => f.relPath)
      .sort();
  } catch (err) {
    console.warn("[turnRunner] failed to read touched files for turn:", threadId, runId, err);
    return [];
  }
}

export function snapshotTurnSettledMeta(meta: TurnSettledMeta): TurnSettledMeta {
  const copy: TurnSettledMeta = {
    ...(meta.willContinueCloseout ? { willContinueCloseout: true } : {}),
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
    ...(meta.summary !== undefined ? { summary: meta.summary } : {}),
    ...(meta.userText !== undefined ? { userText: meta.userText } : {}),
    ...(meta.createdBy !== undefined ? { createdBy: meta.createdBy } : {}),
    ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
    ...(meta.finishedAt !== undefined ? { finishedAt: meta.finishedAt } : {}),
    ...(meta.touchedFiles !== undefined ? { touchedFiles: Object.freeze([...meta.touchedFiles]) as string[] } : {}),
    ...(meta.outcome !== undefined ? { outcome: meta.outcome } : {}),
  };
  return Object.freeze(copy);
}

export function estimateTranscriptUsed(host: EngineHost, id: string): number | null {
  const chars = host.store
    .read(id)
    .reduce(
      (n, item) =>
        n + ("text" in item ? item.text.length : "message" in item ? item.message.length : JSON.stringify(item).length),
      0,
    );
  return chars > 0 ? Math.ceil(chars / 3) : null;
}

export function isSteeredCancelRpcError(s: Session, error: unknown): boolean {
  if (!s.steering) return false;
  const err = error as { code?: unknown; upstreamMessage?: unknown; errorEnvelope?: { category?: unknown }; message?: unknown } | null;
  const code = err?.code;
  const category = err?.errorEnvelope?.category;
  if (code === "process-exit" || code === "oversized-frame" || code === "timeout" || category === "process_exit") return false;
  if (s.rpc.child?.exitCode != null || s.rpc.child?.signalCode != null) return false;
  const rawMessage = String(err?.upstreamMessage ?? (error instanceof Error ? error.message : error ?? ""));
  const fullMessage = error instanceof Error ? error.message : String(error ?? "");
  if (/process[-_ ]?exit|epipe|broken pipe|err_stream_destroyed|socket hang up|premature close|\beof\b/i.test(fullMessage)) return false;
  return code === -32800 || code === "-32800" || /cancel|abort/i.test(rawMessage) || /cancel|abort/i.test(fullMessage);
}

export function buildSettledMetaForTurn(opts: {
  host: EngineHost;
  threadId: string;
  outcome: Outcome;
  turn?: Turn;
  seed?: Session["activeTurnSeed"];
  launchOpts?: Pick<LaunchOptions, "runId" | "requestId" | "rawText" | "createdBy">;
  fallbackText?: string;
  failure?: unknown;
  finishedAt?: string;
}): TurnSettledMeta {
  const { host, threadId, outcome, turn, seed, launchOpts, fallbackText, failure } = opts;
  const runId = turn?.runId ?? seed?.runId ?? launchOpts?.runId;
  const requestId = turn?.requestId ?? seed?.requestId ?? launchOpts?.requestId;
  const userText = turn?.userText ?? seed?.userText ?? launchOpts?.rawText ?? fallbackText;
  const createdBy = turn?.createdBy ?? seed?.createdBy ?? launchOpts?.createdBy;
  const startedAt = turn ? new Date(turn.start).toISOString() : seed?.startedAt;
  const finishedAt = opts.finishedAt ?? new Date().toISOString();
  const summary = extractTurnSettledSummary(turn, outcome, failure);
  const touchedFiles = collectTurnTouchedFiles(host, threadId, runId);
  return snapshotTurnSettledMeta({
    ...(runId ? { runId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(summary ? { summary } : {}),
    ...(userText !== undefined ? { userText } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(startedAt ? { startedAt } : {}),
    finishedAt,
    touchedFiles,
    outcome,
  });
}

export function buildTurnCallerIdentity(
  host: EngineHost,
  thread: ThreadRecord,
  turnId: string,
  runId: string,
  creationSource?: string | null,
): SynHubCallerIdentity {
  const machineId = host.getMachineId?.();
  const parentBotId = thread.botId ? host.db.bots().find((b) => b.botId === thread.botId)?.parentBotId ?? null : null;
  return {
    role: deriveTurnCallerRole({
      originKind: thread.originKind,
      parentThreadId: thread.parentThreadId,
      ...(parentBotId ? { parentBotId } : {}),
      creationSource,
    } as Parameters<typeof deriveTurnCallerRole>[0]),
    projectId: thread.projectId,
    threadId: thread.threadId,
    ...(thread.botId ? { botId: thread.botId } : {}),
    ...(machineId ? { machineId } : {}),
    turnId,
    runId,
    ...(creationSource ? { creationSource } : {}),
    verifiedManagedHub: true,
  };
}

const AUTOMATED_MANUAL_TARGET_CREATED_BY = new Set([
  "acp_replay_recovery",
  "handoff_auto",
  "handoff_preamble",
  "room_dispatch",
  "harness_closeout_auto",
  "harness_align_docs",
  "decision_delivery",
]);

function isAutomatedOrRelayedCreatedBy(createdBy?: string | null): boolean {
  const clean = createdBy?.trim();
  if (!clean) return false;
  return (
    AUTOMATED_MANUAL_TARGET_CREATED_BY.has(clean) ||
    clean.startsWith("schedule:") ||
    clean.startsWith("agent:") ||
    clean.startsWith("relay:")
  );
}

/**
 * Lock manual API Key target (including concrete keyId) at turn start ONLY for direct owner turns
 * on user threads targeting a concrete non-virtual-pool `apikey/<providerId>/<modelId>` model.
 */
export function resolveLockedManualSelectedTarget(
  host: EngineHost,
  thread: ThreadRecord,
  opts: Pick<LaunchOptions, "creationSource" | "createdBy" | "resume" | "canAuthorize">,
  internal?: InternalResult,
): ManualSelectedApiKeyTarget | undefined {
  if (internal || opts.resume) return undefined;
  if (thread.originKind !== "user" || thread.parentThreadId) return undefined;
  if (opts.creationSource !== "user" || opts.canAuthorize === false) return undefined;
  if (isAutomatedOrRelayedCreatedBy(opts.createdBy)) return undefined;

  let liveThread: ThreadRecord = thread;
  try {
    const dbThread = host.db?.thread?.(thread.threadId);
    if (dbThread) liveThread = host.meta?.thread ? host.meta.thread(dbThread) : dbThread;
  } catch (err) {
    console.warn("[turnRunner] failed to read live thread while locking manual target:", thread.threadId, err);
    return undefined;
  }
  if (liveThread.originKind !== "user" || liveThread.parentThreadId) return undefined;

  const configuredModelId = liveThread.modelId?.trim();
  const parsed = configuredModelId ? parseApiKeyModelId(configuredModelId) : null;
  if (!parsed || parsed.providerId === PURE_LABOR_POOL_PROVIDER_ID) return undefined;

  const liveOverride = host.meta?.getAccountOverride?.(thread.threadId);
  const normOverrideProvider = liveOverride?.provider?.trim().toLowerCase();
  const overrideAccount = liveOverride?.account?.trim();
  let keyId: string | undefined =
    overrideAccount && (normOverrideProvider === `apikey:${parsed.providerId}` || normOverrideProvider === parsed.providerId)
      ? overrideAccount
      : undefined;

  if (!keyId) {
    if (!host.dir) return undefined;
    try {
      const provider = readApiKeyProviderMetadataUnlocked(host.dir).find((p) => p.providerId === parsed.providerId);
      if (!provider) return undefined;
      if (provider.keys?.length) {
        // Match proxy candidate eligibility: prefer healthy keys, fall back to chat-capable keys (`responses_unsupported`).
        const activeKey =
          provider.keys.find((k) => k.enabled && !k.skipReason) ??
          provider.keys.find(
            (k) =>
              k.enabled &&
              k.skipReason !== "manual_disabled" &&
              k.skipReason !== "fake_free_super_balance",
          );
        if (!activeKey) return undefined;
        keyId = activeKey.id;
      } else {
        keyId = provider.hasApiKey ? "default" : "keyless";
      }
    } catch (err) {
      console.warn("[turnRunner] failed to resolve manual target keyId:", parsed.providerId, err);
      return undefined;
    }
  }

  return normalizeManualSelectedTarget({ providerId: parsed.providerId, upstreamModelId: parsed.modelId, keyId }) ?? undefined;
}

export async function syncTurnIdentityBestEffort(
  host: EngineHost,
  identity: SynHubCallerIdentity | null,
  threadId: string,
  turnId?: string,
  mountedManagedHubUrl?: string | null,
  silentOnError = false,
): Promise<boolean> {
  if (!host.notifyTurnIdentity) return true;
  try {
    const resolvedHubUrl =
      mountedManagedHubUrl !== undefined
        ? mountedManagedHubUrl
        : (host.sessions?.get?.(threadId)?.mountedManagedHubUrl ?? undefined);
    const res = await host.notifyTurnIdentity(identity, threadId, turnId ?? identity?.turnId, resolvedHubUrl);
    return typeof res === "boolean"
      ? res
      : res && typeof res === "object" && "ok" in res
        ? Boolean(res.ok || res.skipped)
        : true;
  } catch (err) {
    if (!silentOnError) console.warn(`[turnRunner] notifyTurnIdentity(${identity ? "start" : "clear"}) failed:`, threadId, err);
    return false;
  }
}

/**
 * Best-effort Syn Hub turn identity sync before starting a turn.
 * Sync failures only log a warning and never throw `turn_identity_sync_failed`.
 */
export async function assertTurnIdentitySynced(
  host: EngineHost,
  identity: SynHubCallerIdentity,
  threadId: string,
  turnId: string,
  mountedManagedHubUrl?: string | null,
): Promise<void> {
  const synced = await syncTurnIdentityBestEffort(host, identity, threadId, turnId, mountedManagedHubUrl, true);
  if (!synced) {
    console.warn(
      `[turnRunner] Syn Hub 轮次身份同步未成功，已降级告警放行 (role=${identity.role}, thread=${threadId}, turn=${turnId}, source=${identity.creationSource ?? "unknown"})`,
    );
  }
}

export function safePublicText(value: string): string {
  return redactImageData(value);
}

function redactToolImages(value: unknown): unknown {
  if (typeof value === "string") return redactImageData(value);
  if (Array.isArray(value)) return value.map(redactToolImages);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const isImageObj = obj.type === "image" && typeof obj.data === "string";
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, isImageObj && k === "data" ? "[image omitted]" : redactToolImages(v)]),
    );
  }
  return value;
}

const CLIP_PRESERVED_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "filepath",
  "oldPath",
  "newPath",
  "old_path",
  "new_path",
  "target",
  "target_path",
  "targetPath",
  "destination",
  "dest_path",
  "notebook_path",
  "TargetFile",
  "AbsolutePath",
] as const;

export function clipToolPayload(value: Item<"tool_call">["rawInput"]): Item<"tool_call">["rawInput"] {
  if (value === undefined) return;
  value = redactToolImages(value) as Item<"tool_call">["rawInput"];
  const serialized = JSON.stringify(value);
  const bytes = Buffer.byteLength(serialized);
  if (bytes <= 16 * 1024) return value;
  const preserved: Record<string, string> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of CLIP_PRESERVED_PATH_KEYS) {
      const raw = obj[key];
      if (typeof raw === "string" && raw.trim() && raw.length <= 1024) {
        preserved[key] = raw;
      }
    }
  }
  return { truncated: true, bytes, ...preserved, preview: serialized.slice(0, 2048) };
}

/** Retain clipToolInput alias for clarity at call sites. */
export const clipToolInput = clipToolPayload;

/** Capture turn usage and correlation IDs across incremental updates. */
export function captureTurnUsage(turn: Turn, usage?: RpcData, ...correlations: (RpcData | undefined)[]) {
  // ACP updates and final prompt replies are snapshots, not additive deltas.
  // Some adapters only put call IDs on the last frame, or wrap usage in _meta.
  const nested = correlations.map((frame) => frame?.usage).filter((v) => v && typeof v === "object" && !Array.isArray(v));
  if (usage || nested.length) turn.usage = Object.assign({}, turn.usage, ...nested, usage);
  for (const fields of [usage, ...correlations]) {
    const ids = fields?.callIds;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") turn.callIds.add(id);
    const id = fields?.callId ?? fields?.call_id;
    if (typeof id === "string") turn.callIds.add(id);
  }
}

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);
const STRUCTURED_WRITE_TOOL_KINDS = new Set(["edit", "write", "delete", "move", "create"]);
const COMMAND_TOOL_KINDS = new Set(["execute", "command", "bash", "shell", "terminal"]);

const STRUCTURED_EDIT_NAME_RE =
  /^(?:edit|multiedit|multi[_-]?edit|edit[_ -]?file|str[_-]?replace(?:[_-]?editor)?|replace[_-]?file[_-]?content|multi[_-]?replace[_-]?file[_-]?content|apply[_-]?patch|patch|notebook[_-]?edit)(?:\b|$)/i;
const STRUCTURED_WRITE_NAME_RE =
  /^(?:write|write[_ -]?file|write[_-]?to[_-]?file|create[_ -]?file|file[_-]?write)(?:\b|$)/i;
const STRUCTURED_DELETE_NAME_RE = /^(?:delete|delete[_ -]?file|remove[_ -]?file|rm[_-]?file)(?:\b|$)/i;
const STRUCTURED_MOVE_NAME_RE = /^(?:move|move[_ -]?file|rename[_ -]?file)(?:\b|$)/i;
const STRUCTURED_CREATE_NAME_RE = /^create(?:\b|$)/i;
const COMMAND_NAME_RE =
  /^(?:bash|shell|sh|zsh|cmd|powershell|pwsh|terminal|run[_-]?(?:command|shell|terminal)|exec|execute|command|computer)(?:\b|$)/i;
const READ_NAME_RE =
  /^(?:read|read[_ -]?file|view[_-]?file(?:[_-]?outline)?|view[_-]?code[_-]?item|cat|ls|list[_-]?(?:dir|files)|find[_-]?by[_-]?name)(?:\b|$)/i;
const SEARCH_NAME_RE = /^(?:grep|grep[_-]?search|glob|search|search[_ -]?files|ripgrep|find)(?:\b|$)/i;
const FETCH_NAME_RE = /^(?:webfetch|web[_-]?fetch|fetch|websearch|web[_-]?search|read[_-]?url[_-]?content)(?:\b|$)/i;
const THINK_NAME_RE =
  /^(?:think|todo[_-]?(?:write|read)|task[_-]?(?:create|update|list|get)|ask[_-]?user[_-]?question)(?:\b|$)/i;

export function inferToolKind(kind?: unknown, toolName?: unknown, title?: unknown): string {
  const rawKind = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (rawKind && rawKind !== "other" && rawKind !== "unknown") {
    if (READ_ONLY_TOOL_KINDS.has(rawKind) || STRUCTURED_WRITE_TOOL_KINDS.has(rawKind)) return rawKind;
    if (COMMAND_TOOL_KINDS.has(rawKind)) return "execute";
  }
  const candidates = [toolName, title]
    .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    .map((v) => v.trim());
  for (const cand of candidates) {
    if (THINK_NAME_RE.test(cand)) return "think";
    if (STRUCTURED_EDIT_NAME_RE.test(cand)) return "edit";
    if (STRUCTURED_WRITE_NAME_RE.test(cand)) return "write";
    if (STRUCTURED_DELETE_NAME_RE.test(cand)) return "delete";
    if (STRUCTURED_MOVE_NAME_RE.test(cand)) return "move";
    if (STRUCTURED_CREATE_NAME_RE.test(cand)) return "create";
    if (COMMAND_NAME_RE.test(cand)) return "execute";
    if (SEARCH_NAME_RE.test(cand)) return "search";
    if (FETCH_NAME_RE.test(cand)) return "fetch";
    if (READ_NAME_RE.test(cand)) return "read";
  }
  return rawKind || "other";
}

export function isStructuredWriteToolKind(kind: string): boolean {
  return STRUCTURED_WRITE_TOOL_KINDS.has(kind);
}

export function isReadOnlyToolKind(kind: string): boolean {
  return READ_ONLY_TOOL_KINDS.has(kind);
}

export function isCommandToolKind(kind: string): boolean {
  return kind === "execute" || COMMAND_TOOL_KINDS.has(kind);
}

export function toolMayHaveSideEffect(kind: unknown, title: unknown): boolean {
  return !isReadOnlyToolKind(inferToolKind(kind, undefined, title));
}

function clipSummaryText(text: string, max = 1500): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max - 1)).join("") + "…";
}

function toolTargetSummary(rawInput: Item<"tool_call">["rawInput"]): string {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return "";
  const input = rawInput as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "target", "target_path", "command", "cmd"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return clipSummaryText(value.trim(), 180);
  }
  return "";
}

export function buildLennyToolSummary(tools: Turn["tools"]): string | undefined {
  if (!tools.size) return undefined;
  const readOnly: string[] = [];
  const sideEffects: string[] = [];
  for (const tool of tools.values()) {
    const title = clipSummaryText((tool.title || tool.toolCallId).trim() || tool.toolCallId, 160);
    const target = toolTargetSummary(tool.rawInput);
    const label = target ? `${title}（${target}）` : title;
    (toolMayHaveSideEffect(tool.kind, tool.title) ? sideEffects : readOnly).push(label);
  }
  const parts: string[] = [];
  if (readOnly.length) parts.push("已执行的只读工具：" + readOnly.join("、"));
  if (sideEffects.length)
    parts.push("已执行并产生写入/副作用的工具（请勿重复执行已完成写入）：已写入/执行 " + sideEffects.join("、"));
  if (!parts.length) return undefined;
  return clipSummaryText(redactSecrets(parts.join("\n")), 1500);
}

const builtinSynMcpServers = new WeakSet<object>();
export function registerBuiltinSynMcpServer(server: object) {
  builtinSynMcpServers.add(server);
}

export function buildMcpSessionParams(
  builtinServers: unknown[],
  entry: Entry,
  cwd: string,
  managed: unknown[] = [],
  _available = managed,
  disabled: Set<string> = new Set(),
  thread?: ThreadRecord,
  readThreadEnv?: () => NodeJS.ProcessEnv | undefined,
) {
  const mcpServers: unknown[] = [];
  if (!entry.capabilities.mcp) return { cwd, mcpServers };
  const names = new Map<string, string>();
  const sources = [["entry", entry.mcpServers ?? []], ["managed", managed], ["builtin", builtinServers]] as const;
  for (const [source, servers] of sources) {
    for (const server of servers) {
      const name = (server as { name?: string })?.name;
      if (source === "entry" && name && disabled.has(name)) continue;
      const winner = name && names.get(name);
      if (name && winner) {
        console.warn("MCP duplicate " + JSON.stringify(redactSecrets(name)) + ": kept " + winner + ", ignored " + source);
        continue;
      }
      if (name) names.set(name, source);
      const isBuiltinSynMcp =
        name === "syn" &&
        server &&
        typeof server === "object" &&
        Array.isArray((server as { env?: unknown }).env) &&
        (source === "builtin" ||
          (Array.isArray((server as { args?: unknown }).args) &&
            (server as { args: unknown[] }).args.some((a) => String(a).endsWith("syn-mcp.cjs"))));
      if (thread && isBuiltinSynMcp) {
        const threadEnv = builtinSynMcpServers.has(server as object) ? readThreadEnv?.() : undefined;
        const prevEnv = ((server as { env: { name: string; value: string }[] }).env).filter(
          (item) => !["SYN_V2_THREAD_ID", "SYN_V2_PROJECT_ID", "SYN_V2_MANUS_ORIGIN"].includes(item.name)
            && !(threadEnv?.SYN_V2_URL && item.name === "SYN_V2_URL"),
        );
        // Only the built-in server receives the origin proof explicitly. Entry overrides are user-configurable.
        const manusEnv = threadEnv?.SYN_V2_MANUS_ORIGIN && threadEnv.SYN_V2_URL
          ? [
              { name: "SYN_V2_MANUS_ORIGIN", value: threadEnv.SYN_V2_MANUS_ORIGIN },
              { name: "SYN_V2_URL", value: threadEnv.SYN_V2_URL },
            ]
          : [];
        mcpServers.push({
          ...(server as Record<string, unknown>),
          env: [
            ...prevEnv,
            { name: "SYN_V2_THREAD_ID", value: thread.threadId },
            { name: "SYN_V2_PROJECT_ID", value: thread.projectId },
            ...manusEnv,
          ],
        });
      } else {
        mcpServers.push(server);
      }
    }
  }
  return { cwd, mcpServers };
}
