import { bindOmpSession } from "./officialAccounts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { configHome } from "../../adapters/legacy-magpie/paths";
import { getAgyNativeRefreshAccount } from "../../adapters/legacy-magpie/agyNativeRefreshState";
import { publicField } from "../../adapters/legacy-magpie/liveFeed";
import { createBlackboxLogger } from "../../shared/blackbox";
import {
  assistantHasContent,
  buildErrorEnvelope,
  generateSafeCorrelationId,
  sanitizeErrorText,
  sanitizePublicErrorEnvelope,
  type ErrorEnvelope,
  type ResolveApprovalRequest,
  type ThreadRecord,
} from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { SYN_HUB_HEADER_THREAD_ID } from "../../shared/contracts/synHubAuthz";
import { isSameBaseModelId, normalizeBaseModelId } from "../../shared/modelIdentity";
import type { LennyTurnGatewayReceipt } from "./routeAttribution";
import {
  startLennySessionProxy,
  type ActiveTurnTrace,
  type LennySessionProxy,
} from "./lennySessionProxy";
import { isPureLaborThreadModel, PURE_LABOR_IDLE_TTL_MS, PureLaborSession } from "./pureLaborSession";
import { isThreadSensitive } from "./sensitiveReferenceGuard";
import { isOfficialCursorEntry, isOfficialDevinEntry, isOfficialFactoryEntry, type Entry } from "../acpEntries";
import { createNativeAccountRpc } from "./devinAuth";
import {
  assertDevinSessionAuthenticated,
  canonicalNativeVaultProvider,
  nativeVaultProviderForEntry,
  withCursorAntiHangEnv,
} from "./nativeAcpAuth";
import { Rpc, type RpcData } from "../acpRpc";
import { ClaudeCliRunner } from "../claudeAdapter";
import { httpError, now } from "../db";
import { MAX_ASSISTANT_TURN_IMAGE_BYTES } from "../filePreview";
import { captureTreeAsync } from "../processTree";
import { applyRuntimeUpdate } from "./configOptions";
import { finalizeAsyncContinuation } from "./asyncContinuation";
import { invalidateContextUsage } from "./contextUsageState";
import { clearCancelledQueue } from "./queueJournal";
import { clearThreadCommandWait, disposeThreadStatusTracker, syncThreadBackgroundWait } from "./threadStatusProjector";
import { isTurnTerminal, stepTurnState, transitionTurnState, type TurnState } from "./turnStateMachine";
import {
  buildThreadAccountEnv,
  resolveLennyUpstreamGatewayUrl,
} from "./accountSwitch";
import { managedAcpEnv, probeEntry } from "./modelCatalog";
import {
  captureLoadingHistoryUpdate,
  cleanupStagedSet,
  flushTurnOutput,
  reconcileLoadedHistory,
  resetTurnStreamingOutput,
} from "./replayProjector";
import {
  CLEANUP_FAILED_MESSAGE,
  buildMcpSessionParams,
  buildSettledMetaForTurn,
  isStickyAgyEntry,
  snapshotTurnSettledMeta,
  type EngineHost,
  type InternalResult,
  type LaunchOptions,
  type Session,
  type SessionRpc,
  type Turn,
  type TurnSettledMeta,
} from "./types";

export type { LennyTurnGatewayReceipt };

interface LennyProxySpec {
  ownGatewayUrl: string;
  threadId?: string;
  threadAccount?: string;
  isSensitiveProject?: () => boolean;
  getActiveTurn?: () => ActiveTurnTrace | undefined;
}

export { startLennySessionProxy };

class LennyRpc {
  private inner?: Rpc;
  private proxy?: LennySessionProxy;
  private closed = false;
  private closing?: Promise<void>;
  private starting?: Promise<void>;
  private activePromptTrace?: ActiveTurnTrace;

  constructor(
    private readonly entry: Entry,
    private readonly cwd: string,
    private readonly dir: string,
    private readonly receive: (m: RpcData) => void,
    private readonly onExit: () => void,
    private readonly extraEnv?: NodeJS.ProcessEnv,
    private readonly proxySpec?: LennyProxySpec,
  ) {
    if (!proxySpec) {
      this.inner = new Rpc(entry, cwd, dir, receive, onExit, extraEnv);
    }
  }

  get child() {
    return this.inner?.child;
  }

  getTurnGatewayReceipts(turnId: string): LennyTurnGatewayReceipt[] {
    return this.proxy?.getTurnReceipts(turnId) ?? [];
  }

  private async ensureStarted(): Promise<Rpc> {
    if (this.inner) return this.inner;
    if (this.closed) {
      throw Object.assign(Error("Lenny RPC closed before start"), { code: "process-exit", source: "local" });
    }
    if (!this.starting) {
      this.starting = (async () => {
        const spec = this.proxySpec;
        if (!spec) {
          this.inner = new Rpc(this.entry, this.cwd, this.dir, this.receive, this.onExit, this.extraEnv);
          return;
        }
        let proxy: LennySessionProxy | undefined;
        try {
          proxy = await startLennySessionProxy(spec.ownGatewayUrl, {
            threadId: spec.threadId,
            threadAccount: spec.threadAccount,
            isSensitiveProject: spec.isSensitiveProject,
            getActiveTrace: () => this.activePromptTrace ?? spec.getActiveTurn?.(),
          });
        } catch (err) {
          if (spec.threadAccount) throw err;
          this.inner = new Rpc(this.entry, this.cwd, this.dir, this.receive, this.onExit, this.extraEnv);
          return;
        }
        if (this.closed) {
          await proxy.close();
          throw Object.assign(Error("Lenny RPC closed during proxy startup"), { code: "process-exit", source: "local" });
        }
        this.proxy = proxy;
        const childEnv: NodeJS.ProcessEnv = {
          ...this.extraEnv,
          SYN_GATEWAY_URL: proxy.origin,
          SYN_PI_TRUSTED_GATEWAY_ORIGIN: proxy.origin,
          LENNY_GATEWAY: `${proxy.origin}/v1`,
        };
        this.inner = new Rpc(this.entry, this.cwd, this.dir, this.receive, this.onExit, childEnv);
      })();
    }
    await this.starting;
    if (!this.inner) {
      throw Object.assign(Error("Lenny RPC unavailable"), { code: "process-exit", source: "local" });
    }
    return this.inner;
  }

  send(obj: RpcData) {
    this.inner?.send(obj);
  }

  async init() {
    const rpc = await this.ensureStarted();
    return rpc.init();
  }

  async call(method: string, params: RpcData, timeout?: number) {
    const rpc = await this.ensureStarted();
    const prevTrace = this.activePromptTrace;
    const isPrompt = method === "session/prompt";
    if (isPrompt && params && typeof params === "object") {
      const meta = (params as { _meta?: Record<string, unknown> })._meta;
      const liveTurn = this.proxySpec?.getActiveTurn?.();
      this.activePromptTrace = {
        turnId: typeof meta?.turnId === "string" ? meta.turnId : liveTurn?.turnId,
        runId: typeof meta?.runId === "string" ? meta.runId : liveTurn?.runId,
        callId: typeof meta?.callId === "string" ? meta.callId : liveTurn?.callId,
        recordCallId: liveTurn?.recordCallId,
        ...(liveTurn?.manualSelectedTarget
          ? { manualSelectedTarget: liveTurn.manualSelectedTarget }
          : {}),
      };
    }
    try {
      return timeout === undefined ? await rpc.call(method, params) : await rpc.call(method, params, timeout);
    } finally {
      if (isPrompt) this.activePromptTrace = prevTrace;
    }
  }

  close(): Promise<void> {
    this.closed = true;
    return (this.closing ??= (async () => {
      if (this.starting) {
        try {
          await this.starting;
        } catch {
          /* Ignore startup failure while tearing down proxy and child RPC. */
        }
      }
      const proxyClose = this.proxy ? this.proxy.close() : undefined;
      this.proxy = undefined;
      const errors: unknown[] = [];
      if (this.inner) {
        try {
          await this.inner.close();
        } catch (err) {
          errors.push(err);
        }
      }
      if (proxyClose) {
        try {
          await proxyClose;
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length) {
        this.closing = undefined;
        throw errors[0];
      }
    })());
  }
}

export function settleSessionTurnOnce(
  host: EngineHost,
  turnStateRef: { current: TurnState } | undefined,
  thread: ThreadRecord,
  outcome: "ok" | "error" | "cancelled",
  meta?: TurnSettledMeta,
): boolean {
  if (!turnStateRef) {
    if (meta !== undefined) host.settled(thread, outcome, meta);
    else host.settled(thread, outcome);
    return true;
  }
  if (isTurnTerminal(turnStateRef.current)) return false;
  const step = stepTurnState(turnStateRef.current, { type: "SETTLE", outcome });
  turnStateRef.current = step.state;
  if (!step.transitioned) return false;
  const finalOutcome = isTurnTerminal(step.state) ? step.state.outcome : outcome;
  if (meta !== undefined) host.settled(thread, finalOutcome, meta);
  else host.settled(thread, finalOutcome);
  return true;
}

export interface LifecycleState {
  memoryTimer: ReturnType<typeof setInterval>;
  idleTimeoutMs: number;
  pureLaborIdleTtlMs?: number;
  idleLimit: number;
  hibernations: Set<Promise<void>>;
  hibernating: Map<string, Promise<void>>;
}

export function resolveApproval(
  host: EngineHost,
  id: string,
  approvalId: string,
  answer: ResolveApprovalRequest,
  source: "user" | "system" = "user",
) {
  const row = host.approvals.get(approvalId);
  if (!row || row.approval.threadId !== id) throw httpError(404, "Unknown approval");
  const { approval, rpcId } = row;
  const cancelled = answer.cancelled === true;
  const optionId = cancelled ? null : answer.optionId;
  if (!cancelled && !approval.options.some((o) => o.optionId === optionId)) {
    throw httpError(400, "Unknown approval option");
  }
  host.sessions.get(id)?.rpc.send({
    id: rpcId,
    result: { outcome: cancelled ? { outcome: "cancelled" } : { outcome: "selected", optionId } },
  });
  host.approvals.delete(approvalId);
  host.item({
    type: "approval",
    itemId: approvalId,
    threadId: id,
    createdAt: approval.createdAt,
    approval,
    optionId,
    decidedBy: source,
    cancelledBy: cancelled ? source : undefined,
    cancelled,
  });
  host.bus.emit({
    type: "approval-resolved",
    threadId: id,
    approvalId,
    optionId: optionId ?? null,
    cancelled,
  });
  const remainingCount = host.pending(id).length;
  const sess = host.sessions.get(id);
  if (sess?.turnStateRef) {
    sess.turnStateRef.current = transitionTurnState(sess.turnStateRef.current, {
      type: "RESOLVE_APPROVAL",
      remainingCount,
    });
  }
  return host.update(id, { status: remainingCount ? "waiting_approval" : "running" });
}

export function clearApprovals(host: EngineHost, id: string) {
  for (const a of host.pending(id)) host.resolve(id, a.approvalId, { cancelled: true }, "system");
}

export function clearQueue(host: EngineHost, id: string, releaseReceipts = false) {
  const queue = host.queues.get(id);
  if (!queue) return;
  if (releaseReceipts) {
    host.db.transaction(() => {
      const forget = host.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?");
      for (const { req } of queue) forget.run(id, req.requestId);
    });
  }
  host.queues.delete(id);
  host.update(id, { queuedCount: 0 });
}

export function hibernatable(host: EngineHost, id: string, s: Session): boolean {
  return (
    (s.rpc instanceof PureLaborSession ? s.rpc.idle : s.restorable === true) &&
    !!s.sid &&
    host.db.thread(id).status === "idle" &&
    !host.busy(id) &&
    !s.task &&
    !s.turn &&
    !s.steering &&
    !s.closing &&
    host.pending(id).length === 0 &&
    !(host.queues.get(id)?.length ?? 0) &&
    !host.getAutoResume()?.pending(id)
  );
}

export function memoryStats(host: EngineHost) {
  const rows = [...host.sessions].map(([id, s]) => ({
    threadId: id,
    pid: s.rpc.child?.pid,
    idle: hibernatable(host, id, s),
    restorable: s.restorable === true,
  }));
  return {
    liveSessions: rows.length,
    runningSessions: rows.filter((r) => !r.idle).length,
    idleSessions: rows.filter((r) => r.idle).length,
    pinnedSessions: rows.filter((r) => !r.idle && host.db.thread(r.threadId).status === "idle").length,
    pids: rows.flatMap((r) => (r.pid ? [r.pid] : [])),
    sessions: rows,
  };
}

export async function reclaimIdle(host: EngineHost, state: LifecycleState, all = false): Promise<number> {
  const idle = [...host.sessions]
    .filter(([id, s]) => hibernatable(host, id, s))
    .sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);
  let count = 0;
  const closes: Promise<void>[] = [];
  let regularExcess = idle.filter(([, s]) => !(s.rpc instanceof PureLaborSession)).length - state.idleLimit;
  for (const [id, s] of idle) {
    const isolated = s.rpc instanceof PureLaborSession;
    const ttl = isolated ? state.pureLaborIdleTtlMs ?? PURE_LABOR_IDLE_TTL_MS : state.idleTimeoutMs;
    const overLimit = !isolated && regularExcess-- > 0;
    if (!all && !overLimit && Date.now() - s.lastActiveAt < ttl) continue;
    if (!hibernatable(host, id, s)) continue;
    s.closing = true;
    s.mountedManagedHubUrl = null;
    host.sessions.delete(id);
    const close = Promise.resolve()
      .then(() => s.rpc.close())
      .then(
        () => {
          count++;
        },
        () => {
          host.retryCleanup.set(id, s.rpc);
        },
      );
    state.hibernations.add(close);
    state.hibernating.set(id, close);
    void close.finally(() => {
      state.hibernations.delete(close);
      if (state.hibernating.get(id) === close) state.hibernating.delete(id);
    });
    closes.push(close);
  }
  await Promise.all(closes);
  return count;
}

export async function retryClose(host: EngineHost, id: string) {
  const rpc = host.retryCleanup.get(id);
  if (rpc) {
    await rpc.close();
    if (host.retryCleanup.get(id) === rpc) host.retryCleanup.delete(id);
  }
}

export function resolveFailureEnvelope(
  _id: string,
  error: unknown,
  opts: { turn?: Turn; statusHint?: number; loading?: boolean } = {},
): ErrorEnvelope {
  const clean = (s: string) => sanitizeErrorText(s);
  const errObj = error && typeof error === "object" ? (error as Record<string, any>) : undefined;
  const existing = errObj?.errorEnvelope as ErrorEnvelope | undefined;
  const rawDetail = error instanceof Error ? error.message : String(error ?? "");
  const rawCode = errObj?.code;
  const statusHint = opts.statusHint ?? (typeof errObj?.statusHint === "number" ? errObj.statusHint : undefined);
  const sourceHint = errObj?.source as ErrorEnvelope["source"] | undefined;
  const hasUpstreamResponse = errObj?.hasUpstreamResponse === true;
  const stageHint = errObj?.stage as "preflight" | "handshake" | "prompt" | undefined;
  const callId = [...(opts.turn?.callIds ?? [])].at(-1) ?? existing?.callId ?? generateSafeCorrelationId("call");
  const turnId = opts.turn?.turnId ?? existing?.turnId;
  const parentCallId = opts.turn?.parentCallId ?? existing?.parentCallId;
  const parentTurnId = opts.turn?.parentTurnId ?? existing?.parentTurnId;
  if (existing) {
    const merged = buildErrorEnvelope({
      code: rawCode,
      message: clean(rawDetail),
      status: statusHint,
      source: sourceHint,
      hasUpstreamResponse,
      stage: stageHint,
      callId,
      turnId,
      parentCallId,
      parentTurnId,
      existingEnvelope: {
        ...existing,
        ...(existing.status === undefined && statusHint !== undefined ? { status: statusHint } : {}),
      },
    });
    // Re-classify if statusHint disambiguates an unclassified or generic -32000 429/401
    const reclassified =
      (merged.category === "unknown" || (merged.category === "login_expired" && merged.code === -32000)) &&
      existing.status === undefined &&
      statusHint !== undefined
        ? buildErrorEnvelope({
            code: merged.code,
            message: merged.redactedText,
            status: statusHint,
            source: merged.source,
            hasUpstreamResponse: true,
            callId,
            turnId,
            parentCallId,
            parentTurnId,
            attempts: merged.attempts,
          })
        : merged;
    return (
      sanitizePublicErrorEnvelope(reclassified, {
        fallbackCallId: callId,
        turnId,
        parentCallId,
        parentTurnId,
      }) ?? reclassified
    );
  }
  const isLocal =
    opts.loading ||
    sourceHint === "local" ||
    rawCode === "load_error" ||
    rawCode === "spawn" ||
    rawCode === "process-exit" ||
    (typeof rawCode === "string" && /^E[A-Z]+$/.test(rawCode));
  return buildErrorEnvelope({
    code: typeof rawCode === "string" || typeof rawCode === "number" ? rawCode : opts.loading ? "load_error" : undefined,
    message: clean(rawDetail) || "智能体未返回错误详情",
    status: statusHint,
    source: isLocal ? "local" : sourceHint,
    hasUpstreamResponse,
    stage: stageHint ?? (opts.loading ? "handshake" : undefined),
    callId,
    turnId,
    parentCallId,
    parentTurnId,
  });
}

export function reportFailure(
  host: EngineHost,
  id: string,
  loading: boolean,
  error: unknown,
  opts: { turn?: Turn; statusHint?: number; prebuiltEnvelope?: ErrorEnvelope; deferThreadErrorState?: boolean } = {},
) {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  const reason = sanitizeErrorText(detail) || "智能体未返回错误详情";
  const message = loading ? "没能接上这个对话的上次会话：" + reason + "。可重试恢复会话。" : reason;
  const errorEnvelope = opts.prebuiltEnvelope ?? resolveFailureEnvelope(id, error, { ...opts, loading });
  host.failureEnvelopes.set(id, errorEnvelope);
  const traceParts = [
    opts.turn?.runId ? `runId=${opts.turn.runId}` : undefined,
    errorEnvelope.turnId ? `turnId=${errorEnvelope.turnId}` : undefined,
    errorEnvelope.callId ? `callId=${errorEnvelope.callId}` : undefined,
  ].filter(Boolean);
  createBlackboxLogger({ name: "kernel", dataDir: host.dir }).write(
    "acp/failure",
    traceParts.length ? `${message} (${traceParts.join(" ")})` : message,
  );
  if (!opts.deferThreadErrorState) {
    host.update(
      id,
      loading
        ? {
            status: "load_error",
            loadErrorCode: String((error as NodeJS.ErrnoException)?.code ?? "load"),
            loadErrorMessage: message,
          }
        : { status: "error", errorMessage: message },
    );
  }
  host.item({
    type: "system_error",
    threadId: id,
    itemId: randomUUID(),
    createdAt: now(),
    message,
    errorEnvelope,
  });
}

export function assertStickyAgyAccountActive(
  host: EngineHost,
  thread: ThreadRecord,
  entry: Entry,
  internal?: InternalResult,
) {
  if (!isStickyAgyEntry(entry.id) || internal) return;
  const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
  const boundAccount = host.routeBinding.resolveAgyThreadRoute(thread, config)?.account;
  if (boundAccount && getAgyNativeRefreshAccount(host.dir, boundAccount)?.statusNote === "账号已删除") {
    // 1a-B6: AGY sessions never spawn or silently fail over after bound account deletion.
    throw Object.assign(Error("该账号已删除，请切换或新开对话"), {
      code: "account_deleted",
      source: "local",
      stage: "preflight",
    });
  }
}

export function createSessionRpc(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  cwd: string,
  getSession: () => Session,
): SessionRpc | ClaudeCliRunner {
  const receive = (m: RpcData) => host.receive(id, getSession(), m);
  const exit = () => {
    const s = getSession();
    if (!s.task && !s.closing) void host.cancel(id).catch(() => {});
  };
  const isPureLabor = isPureLaborThreadModel(host.dir, thread, entry);
  const getActiveTurn = (): ActiveTurnTrace | undefined => {
    const turn = getSession().turn;
    if (!turn) return undefined;
    return {
      turnId: turn.turnId,
      runId: turn.runId,
      callId: [...turn.callIds].at(-1),
      recordCallId: (cid: string) => { turn.callIds.add(cid); },
      ...(turn.manualSelectedTarget
        ? { manualSelectedTarget: turn.manualSelectedTarget }
        : {}),
    };
  };
  if (isPureLabor) {
    return new PureLaborSession({ host, thread, entry, cwd, getActiveTurn, receive, onExit: exit });
  }
  const envProvider = host.getEnvProvider();
  const threadEnv = envProvider?.(thread);
  const managedEnv = managedAcpEnv(host.dir, entry);
  const override = host.meta.getAccountOverride(id);
  const threadAccountEnv = buildThreadAccountEnv(host.dir, thread, entry, override);
  if (entry.transport === "claude-cli") {
    return new ClaudeCliRunner(entry, cwd, host.dir, receive, exit, threadEnv, id, (sid) => {
      getSession().sid = sid;
      host.update(id, { acpSessionId: sid });
    });
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...threadEnv,
    ...managedEnv,
    ...threadAccountEnv,
    ...(entry.id === "omp" ? bindOmpSession(host, thread, entry) : {}),
  };
  if (entry.id === "lenny") {
    const ownGatewayUrl = resolveLennyUpstreamGatewayUrl(host.dir, entry, { threadEnv, managedEnv, hostOwnGatewayUrl: host.getOwnGatewayUrl() });
    const proxySpec: LennyProxySpec = {
      ownGatewayUrl,
      threadId: id,
      ...(override ? { threadAccount: `${override.provider}:${override.account}` } : {}),
      isSensitiveProject: () => isThreadSensitive(host, id),
      getActiveTurn,
    };
    return new LennyRpc(entry, cwd, host.dir, receive, exit, childEnv, proxySpec);
  }
  const nativeProvider = nativeVaultProviderForEntry(entry);
  if (nativeProvider) {
    const explicitAccount =
      override?.account?.trim() && canonicalNativeVaultProvider(override.provider) === nativeProvider
        ? override.account.trim()
        : undefined;
    return createNativeAccountRpc(nativeProvider, {
      entry,
      cwd,
      dir: host.dir,
      receive,
      exit,
      env: childEnv,
      ownGatewayUrl: host.getOwnGatewayUrl?.(),
      accountId: explicitAccount,
      onResolvedAccount: (accountId) => {
        const session = getSession();
        session.resolvedAccount = accountId;
        host.setNativeAccountLabel?.(nativeProvider, accountId);
      },
    });
  }
  return new Rpc(entry, cwd, host.dir, receive, exit, withCursorAntiHangEnv(entry, childEnv));
}

function applyInitResultToSession(s: Session, entry: Entry, initResult: RpcData) {
  const caps = initResult.agentCapabilities ?? {};
  const initVersion = publicField(initResult?.agentInfo?.version);
  if (initVersion) {
    s.cliVersion = initVersion;
    entry.version = initVersion;
  }
  s.agentInfo =
    initResult?.agentInfo && typeof initResult.agentInfo === "object"
      ? {
          name: publicField(initResult.agentInfo.name) ?? undefined,
          title: publicField(initResult.agentInfo.title) ?? undefined,
          version: initVersion ?? undefined,
        }
      : undefined;
  s.agentCapabilities = caps;
  s.promptSupportsImages = caps.promptCapabilities?.image === true;
  s.supportsImages = s.promptSupportsImages;
  s.restorable =
    entry.transport === "claude-cli" ||
    !!(caps.loadSession ?? entry.capabilities.loadSession) ||
    !!caps.sessionCapabilities?.resume;
  return caps;
}

function detectMountedManagedHubUrl(mcpServers: readonly unknown[]): string | null {
  let namedSynHubUrl: string | null = null;
  for (const raw of mcpServers) {
    if (!raw || typeof raw !== "object") continue;
    const srv = raw as {
      type?: unknown;
      name?: unknown;
      url?: unknown;
      headers?: unknown;
    };
    if (srv.type !== "http" && srv.type !== "sse") continue;
    if (typeof srv.url !== "string" || !srv.url.trim()) continue;
    const url = srv.url.trim();
    const headers = Array.isArray(srv.headers) ? srv.headers : [];
    const hasSynThreadHeader = headers.some(
      (h) =>
        h &&
        typeof h === "object" &&
        typeof (h as { name?: unknown }).name === "string" &&
        (h as { name: string }).name.toLowerCase() === SYN_HUB_HEADER_THREAD_ID,
    );
    if (hasSynThreadHeader) return url;
    if (srv.name === "syn-hub" && namedSynHubUrl === null) {
      namedSynHubUrl = url;
    }
  }
  return namedSynHubUrl;
}

function bindStickyAgyOnConnect(host: EngineHost, id: string, entry: Entry, sid: string, internal?: InternalResult) {
  if (!isStickyAgyEntry(entry.id) || internal) return;
  const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
  host.routeBinding.bindOnConnect(id, entry.id, sid, config);
}

export async function ensureSessionConnected(
  host: EngineHost,
  probeFlights: Map<string, Promise<Entry | undefined>>,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  text: string | undefined,
  fresh: boolean,
  opts: LaunchOptions,
  internal: InternalResult | undefined,
  initialLoading: boolean,
): Promise<{
  loading: boolean;
  newAcpSession: boolean;
  combinedTask: boolean;
  text: string | undefined;
  aborted: boolean;
}> {
  const isolated = s.rpc instanceof PureLaborSession;
  let loading = initialLoading && !isolated;
  let newAcpSession = false;
  let combinedTask = false;
  const allowFresh = fresh && !(isStickyAgyEntry(entry.id) && thread.acpSessionId);

  const mcpConfig = JSON.stringify([...(host.meta.read().threads[id]?.disabledMcpNames ?? [])].sort());
  // Re-open the same saved session on the next user prompt after an explicit
  // provider switch. A resident adapter can keep its old account in memory.
  let rebuiltLiveSession = false;
  const reloadAccount = entry.id === "opencode" && s.reloadOfficialAccount;
  const rotatedCredentials =
    s.sid && "hasRotatedCredentials" in s.rpc && typeof s.rpc.hasRotatedCredentials === "function"
      ? await s.rpc.hasRotatedCredentials().catch((err: unknown) => {
          console.warn("[sessionLifecycle] 检查驻留会话凭据轮换失败:", err);
          throw err;
        })
      : false;
  if (s.sid && (reloadAccount || rotatedCredentials || (!isolated && entry.capabilities.mcp && s.mcpConfig !== mcpConfig))) {
    const prevResolvedAccount = s.resolvedAccount;
    await s.rpc.close();
    if (s.closing) return { loading, newAcpSession, combinedTask, text, aborted: true };
    s.rpc = createSessionRpc(host, id, thread, entry, s.cwd, () => s);
    s.sid = undefined;
    s.mountedManagedHubUrl = null;
    s.reloadOfficialAccount = false;
    if (rotatedCredentials) {
      delete s.resolvedAccount;
      if (prevResolvedAccount) s.rebuiltForRotationFrom = prevResolvedAccount;
    }
    rebuiltLiveSession = true;
    loading = !!thread.acpSessionId && !allowFresh;
  }

  if (s.sid) {
    return { loading, newAcpSession, combinedTask, text, aborted: false };
  }

  const rebuiltForRotationFrom = s.rebuiltForRotationFrom;
  delete s.rebuiltForRotationFrom;
  const rebuiltForRotation = Boolean(rebuiltForRotationFrom || (rebuiltLiveSession && rotatedCredentials));

  s.mcpConfig = mcpConfig;
  const disabled = new Set<string>(JSON.parse(mcpConfig));
  // Recover the entry default alongside the restored session. Its current model may be a thread override.
  if (loading && entry.transport !== "claude-cli" && !opts.interruptedTask && !entry.defaultModelId) {
    s.defaultProbe = probeEntry(host, probeFlights, { ...entry }, s.cwd)
      .then((result) => {
        if (result.defaultModelId) s.defaultModel = result.defaultModelId;
      })
      .catch(() => {});
  }
  delete s.cliVersion;
  delete s.agentInfo;
  delete s.agentCapabilities;
  const initResult = await s.rpc.init();
  const caps = applyInitResultToSession(s, isolated ? { ...entry } : entry, initResult);
  if (s.closing) return { loading, newAcpSession, combinedTask, text, aborted: true };

  const available = !isolated && entry.capabilities.mcp ? host.getMcpProvider()?.(thread) ?? [] : [];
  const managed = available.filter((server) => {
    const m = server as RpcData;
    if (disabled.has(m.name)) return false;
    if ((m.type === "http" || m.type === "sse") && caps.mcpCapabilities?.[m.type] === false) {
      console.warn("此 Agent 不支持 " + m.type.toUpperCase() + "，未挂载 " + redactSecrets(String(m.name)));
      return false;
    }
    return true;
  });
  const builtinServers = disabled.has("syn")
    ? host.servers.filter((srv) => (srv as RpcData)?.name !== "syn")
    : host.servers;
  const params = isolated ? { cwd: "/workspace", mcpServers: [] } : buildMcpSessionParams(
    builtinServers, entry, s.cwd, managed, available, disabled, thread, () => host.getEnvProvider()?.(thread),
  );
  s.mountedManagedHubUrl = detectMountedManagedHubUrl(params.mcpServers);
  if (isolated) s.restorable = false;
  if (s.rpc instanceof ClaudeCliRunner) {
    s.rpc.setManagedMcpServers(managed.filter((m) => params.mcpServers.includes(m)));
  }

  let settings: RpcData = {};
  let restored = false;
  if (loading) {
    const method =
      (caps.loadSession ?? entry.capabilities.loadSession)
        ? "session/load"
        : caps.sessionCapabilities?.resume
          ? "session/resume"
          : null;
    if (!internal) {
      s.loadingHistory = {
        targetSid: thread.acpSessionId!,
        turns: [],
        stagedImages: new Set(),
        imageBudget: { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES * 2, remainingCount: 64 },
        textBytes: 0,
        overflowed: false,
      };
    }
    try {
      if (!method) throw Object.assign(Error("智能体不支持恢复会话"), { code: "unsupported", source: "local" });
      settings = await s.rpc.call(method, { ...params, sessionId: thread.acpSessionId });
      restored = true;
      s.sid = thread.acpSessionId!;
      bindStickyAgyOnConnect(host, id, entry, s.sid, internal);
      if (s.loadingHistory) {
        const captured = s.loadingHistory;
        delete s.loadingHistory;
        if (!internal) reconcileLoadedHistory(host, id, s, captured);
        else cleanupStagedSet(s.cwd, captured.stagedImages);
      }
    } catch (error) {
      if (s.loadingHistory) {
        cleanupStagedSet(s.cwd, s.loadingHistory.stagedImages);
        delete s.loadingHistory;
      }
      if (rebuiltForRotation && thread.acpSessionId) {
        const switched =
          rebuiltForRotationFrom && s.resolvedAccount && rebuiltForRotationFrom !== s.resolvedAccount
            ? `（账号已由 ${rebuiltForRotationFrom} 切换至 ${s.resolvedAccount}）`
            : "";
        const detail = error instanceof Error ? error.message : String(error ?? "");
        throw Object.assign(
          Error(
            `凭据轮换后无法恢复原会话上下文${switched}，为避免丢失历史记录已中止本次续聊，请新建对话或使用交接功能继续${detail ? `（${detail}）` : ""}`,
          ),
          {
            code: (error as { code?: unknown })?.code ?? "session_load_failed_after_rotation",
            source: (error as { source?: unknown })?.source ?? "local",
            stage: "handshake",
          },
        );
      }
      if ((isStickyAgyEntry(entry.id) && thread.acpSessionId) || !opts.interruptedTask || s.closing || entry.transport === "claude-cli") {
        throw error;
      }
      if (method) {
        // A failed load may terminate the ACP peer. Start the fallback session on a fresh connection.
        await s.rpc.close();
        if (s.closing) return { loading, newAcpSession, combinedTask, text, aborted: true };
        s.rpc = createSessionRpc(host, id, thread, entry, s.cwd, () => s);
        s.earlyUpdates = [];
        const retryInit = await s.rpc.init();
        applyInitResultToSession(s, entry, retryInit);
        if (s.closing) return { loading, newAcpSession, combinedTask, text, aborted: true };
      }
      loading = false;
    }
  }

  let mcpDowngradeNotice: string | undefined;
  if (!restored) {
    newAcpSession = !isolated && entry.transport !== "claude-cli";
    try {
      settings = await s.rpc.call("session/new", params);
    } catch (error) {
      const local = params.mcpServers.filter(
        (m) => !m || typeof m !== "object" || !("type" in m) || (m.type !== "http" && m.type !== "sse"),
      );
      const errText = String(error);
      const isMcpTransportUnsupported =
        /(?:mcp\s+(?:server|transport)\s+(?:is\s+)?(?:not\s+supported|unsupported)|(?:http|sse)\s+(?:mcp\s+)?(?:server|transport)\s+(?:is\s+)?(?:not\s+supported|unsupported)|unsupported\s+(?:mcp\s+)?(?:server\s+)?(?:type|transport)\s*[:=]?\s*["']?(?:http|sse)|unknown\s+mcp\s+(?:server\s+)?(?:type|transport))/i.test(
          errText,
        );
      if (
        s.closing ||
        local.length === params.mcpServers.length ||
        !isMcpTransportUnsupported ||
        [-32000, "timeout", "process-exit"].includes((error as RpcData).code)
      ) {
        throw error;
      }
      console.warn("[AcpEngine] HTTP/SSE MCP 挂载失败，已降级仅保留本地 stdio MCP 重试:", error);
      mcpDowngradeNotice = "部分远端 HTTP/SSE MCP 挂载失败，本轮已降级仅使用本地 stdio MCP";
      host.update(id, { loadErrorMessage: mcpDowngradeNotice });
      s.mountedManagedHubUrl = detectMountedManagedHubUrl(local);
      settings = await s.rpc.call("session/new", { ...params, mcpServers: local });
    }
    if (typeof settings.sessionId !== "string" || !settings.sessionId) {
      throw Error("智能体没有返回有效的会话 ID");
    }
    s.sid = settings.sessionId;
    bindStickyAgyOnConnect(host, id, entry, s.sid, internal);
  }

  assertDevinSessionAuthenticated(entry, settings.configOptions);

  if (s.closing) return { loading, newAcpSession, combinedTask, text, aborted: true };

  if (s.rpc instanceof ClaudeCliRunner) {
    const plan = restored ? host.meta.read().threads[id]?.runtime?.plan : undefined;
    s.rpc.initializePlan(plan ?? []);
    if (!restored && host.meta.read().threads[id]?.runtime?.plan?.length) {
      applyRuntimeUpdate(host, id, s, { sessionUpdate: "plan", entries: [] });
    }
  }
  if (!restored && opts.interruptedTask && text) {
    text = opts.interruptedTask + "\n\n---\n\n" + text;
    s.taskText = text;
    combinedTask = true;
  }

  s.legacyModel = settings.models?.currentModelId;
  s.model = s.legacyModel;
  s.advertisedModels = Array.isArray(settings.models?.availableModels)
    ? new Set(settings.models.availableModels.map((m: RpcData) => m.modelId).filter((mid: unknown) => typeof mid === "string"))
    : undefined;
  s.modelOptions = s.advertisedModels;
  s.modelConfigId = undefined;
  s.effortConfigId = undefined;
  s.effortOptions = undefined;
  s.effort = undefined;
  s.configOptions = undefined;
  if (settings.modes) {
    applyRuntimeUpdate(host, id, s, { ...settings.modes, sessionUpdate: "current_mode_update" });
  }
  if (Array.isArray(settings.configOptions)) {
    applyRuntimeUpdate(host, id, s, {
      configOptions: settings.configOptions,
      sessionUpdate: "config_option_update",
    });
  } else if (s.cliVersion) {
    const runtime = host.meta.runtime(id, { cliVersion: s.cliVersion });
    host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
  }
  const modelChanged = Boolean(
    normalizeBaseModelId(thread.modelId) &&
      normalizeBaseModelId(s.model) &&
      !isSameBaseModelId(thread.modelId, s.model),
  );
  const lostPersistedSession =
    !restored && (Boolean(thread.acpSessionId) || thread.usageUsed != null || thread.usageSize != null);
  if (!internal && (rebuiltLiveSession || modelChanged || lostPersistedSession)) {
    invalidateContextUsage(host, id, "reconnected", s.model ?? thread.modelId ?? null);
  }
  for (const m of s.earlyUpdates ?? []) host.receive(id, s, m);
  delete s.earlyUpdates;
  if (!isolated && !loading && s.model && !thread.modelId && !entry.defaultModelId) entry.defaultModelId = s.model;
  s.restored = restored;
  s.needsDefaultProbe = entry.transport === "claude-cli" && loading && !!s.model && !entry.defaultModelId;
  s.defaultModel = entry.defaultModelId ?? (loading && thread.modelId ? undefined : s.model);
  loading = false;
  const trimmedSessionModel = typeof s.model === "string" ? s.model.trim() : "";
  const isRecognizedVendorModel = /^(?:[a-z0-9._~-]+(?::model)?\/){0,2}(?:gemini|claude|opus|sonnet|haiku|fable|gpt|o[134]|deepseek|glm|qwen|kimi|moonshot|minimax|mistral|codestral|gemma|orchestrator|swe-|devin|grok|llama|muse|big-pickle|flint|mimo|nemotron)/i.test(
    trimmedSessionModel,
  );
  const backfillModelId =
    !internal &&
    !isolated &&
    !thread.modelId &&
    !entry.managedCatalog &&
    isRecognizedVendorModel
      ? trimmedSessionModel
      : undefined;
  if (backfillModelId) thread.modelId = backfillModelId;
  host.update(id, {
    ...(fresh && !restored && thread.acpSessionId ? { acpSessionId: null } : {}),
    ...(backfillModelId ? { modelId: backfillModelId } : {}),
    loadErrorCode: null,
    loadErrorMessage: mcpDowngradeNotice ?? null,
    errorMessage: null,
  });

  return { loading, newAcpSession, combinedTask, text, aborted: false };
}

export async function rebuildSessionForCredentialRotation(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  error: unknown,
): Promise<boolean> {
  if (s.closing || s.steering || s.stopping) return false;
  if (s.turn && (s.turn.hasActivity || s.turn.tools.size > 0 || s.turn.hadToolSideEffect)) return false;
  if (!("hasRotatedCredentials" in s.rpc) || typeof s.rpc.hasRotatedCredentials !== "function") return false;
  const env = resolveFailureEnvelope(id, error, { turn: s.turn });
  if (env.category !== "login_expired") return false;
  const rotated = await s.rpc.hasRotatedCredentials({ requireValid: true }).catch((err: unknown) => {
    console.warn("[sessionLifecycle] 校验新凭据失败:", err);
    return false;
  });
  if (!rotated || s.closing) return false;
  const prevResolvedAccount = s.resolvedAccount;
  s.turn = undefined;
  s.earlyUpdates = undefined;
  clearApprovals(host, id);
  try {
    await s.rpc.close();
  } catch (closeErr) {
    console.warn("[sessionLifecycle] 关闭失效驻留会话失败:", closeErr);
  }
  if (s.closing) return false;
  s.rpc = createSessionRpc(host, id, thread, entry, s.cwd, () => s);
  s.sid = undefined;
  s.mountedManagedHubUrl = null;
  delete s.resolvedAccount;
  if (prevResolvedAccount) s.rebuiltForRotationFrom = prevResolvedAccount;
  return true;
}

export async function runWithCredentialRotationRetry(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  allowFresh: boolean,
  runAttempt: (loading: boolean) => Promise<void>,
): Promise<void> {
  const wasResident = Boolean(s.sid);
  let loading = !s.sid && !!thread.acpSessionId && !allowFresh;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await runAttempt(loading);
      return;
    } catch (err) {
      if (attempt === 0 && wasResident && (await rebuildSessionForCredentialRotation(host, id, thread, entry, s, err))) {
        loading = !!thread.acpSessionId && !allowFresh;
        continue;
      }
      throw err;
    }
  }
}

export function captureEarlyLoadingUpdate(id: string, s: Session, p: RpcData, u: RpcData, m: RpcData) {
  captureLoadingHistoryUpdate(id, s, p, u);
  const pending = (s.earlyUpdates ??= []);
  if (
    pending.length < 100 &&
    ["current_mode_update", "available_commands_update", "config_option_update", "config_options_update", "plan", "usage_update"].includes(
      u.sessionUpdate,
    )
  ) {
    pending.push(m);
  }
}

export async function cancelSession(host: EngineHost, id: string, preserveQueue = true) {
  const s = host.sessions.get(id);
  const isSteeringReplace = Boolean(preserveQueue && s?.steering);
  if (!isSteeringReplace && !s?.turn?.internal) host.expireQuestion?.(id, "session_cancelled");
  if (!isSteeringReplace && !s?.turn?.internal && !host.isDisposed() && host.getAutoResume()?.pending(id)) {
    host.getAutoResume()?.cancel(id);
  }
  const clearing = !preserveQueue && !host.isDisposed() ? clearCancelledQueue(host, id, s?.steering) : undefined;
  if (!preserveQueue) clearQueue(host, id);
  await Promise.all([clearing, stopSession(host, id, s, preserveQueue, isSteeringReplace)]);
}

async function stopSession(host: EngineHost, id: string, s: Session | undefined, preserveQueue: boolean, isSteeringReplace: boolean) {
  clearThreadCommandWait(host, id);
  if (!s) return retryClose(host, id);
  if (!preserveQueue) s.steering = false;
  if (s.stopping) return s.stopping;
  resetTurnStreamingOutput(host, s.turn, false);
  const notifyCancel = !!s.userTask;
  const cancellingTurnRef = s.turnStateRef;
  const preCancelTurn = s.turn;
  const preCancelSeed = s.activeTurnSeed;
  if (cancellingTurnRef) {
    cancellingTurnRef.current = transitionTurnState(cancellingTurnRef.current, { type: "CANCEL", reason: "user" });
  }
  s.closing = true;
  finalizeAsyncContinuation(host, id, { reason: "cancelled" });
  s.stopping = (async () => {
    if (s.rpc.child) await captureTreeAsync(s.rpc.child);
    clearApprovals(host, id);
    if (s.sid && !(isSteeringReplace && s.turn && !(s.rpc instanceof ClaudeCliRunner))) {
      s.rpc.send({ method: "session/cancel", params: { sessionId: s.sid } });
    }
    if (s.task && !isSteeringReplace) await Promise.race([s.task, delay(1500)]);
    await s.rpc.close();
    await s.task;
    if (!isSteeringReplace && host.db.thread(id).status !== "idle") host.update(id, { status: "idle" });
  })();
  try {
    await s.stopping;
  } catch (error) {
    host.retryCleanup.set(id, s.rpc);
    clearApprovals(host, id);
    if (s.turn?.internal) s.turn = undefined;
    if (s.turn) flushTurnOutput(host, s.turn);
    if (s.turn?.thought.text) host.item(s.turn.thought);
    if (s.turn && assistantHasContent(s.turn.assistant)) {
      host.item({ ...s.turn.assistant, status: "error", durationMs: Date.now() - s.turn.start });
    }
    s.turn = undefined;
    const message = CLEANUP_FAILED_MESSAGE;
    host.update(id, { status: "error", errorMessage: message });
    host.item({ type: "system_error", threadId: id, itemId: randomUUID(), createdAt: now(), message });
    throw error;
  } finally {
    s.mountedManagedHubUrl = null;
    host.sessions.delete(id);
    s.stopping = undefined;
    clearThreadCommandWait(host, id);
    const parentId = host.meta?.read?.()?.threads[id]?.parentThreadId;
    if (parentId) syncThreadBackgroundWait(host, parentId);
    if (notifyCancel) {
      const cancelMeta = s.lastSettledMeta
        ? snapshotTurnSettledMeta({ ...s.lastSettledMeta, outcome: "cancelled" })
        : (preCancelTurn || preCancelSeed)
          ? buildSettledMetaForTurn({ host, threadId: id, outcome: "cancelled", turn: preCancelTurn, seed: preCancelSeed, fallbackText: s.taskText })
          : undefined;
      settleSessionTurnOnce(host, cancellingTurnRef, host.db.thread(id), "cancelled", cancelMeta);
    }
  }
}

export async function disposeEngine(
  host: EngineHost,
  state: LifecycleState,
  markDisposed: () => void,
) {
  clearInterval(state.memoryTimer);
  await Promise.allSettled(state.hibernations);
  host.getAutoResume()?.dispose();
  disposeThreadStatusTracker(host);
  markDisposed();
  await Promise.allSettled([
    ...Array.from(host.sessions.keys(), (id) => host.cancel(id, false)),
    ...Array.from(host.probes, (r) => r.close()),
  ]);
  await Promise.allSettled(host.callbacksInFlight);
  await Promise.allSettled(Array.from(host.retryCleanup.keys(), (id) => retryClose(host, id)));
  host.store.closeStreams();
}
