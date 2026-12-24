import { create } from "zustand";
import { createStore } from "zustand/vanilla";
import type { ZodType } from "zod";
import type { DesktopAPI } from "../../shared/contracts/desktopBridge";
import { CONFLICT_ERROR_CODES, type StructuredConflictCode } from "../../shared/errorEnvelope";
import { FILE_ERROR_CODES } from "../../shared/fileLinkProtocol";
import {
  ActionReceipt,
  type DoctorReport,
  type GavelTicket,
  type HttpProxyRequest,
  type HttpProxyResponse,
  type KernelHealth,
  type KernelNodeStatus,
  type KernelSnapshot,
  type MachineNodeConfig,
  type PermissionMode,
  type TranscriptItem,
  type UserPromptSummary,
  type WsEventPayload,
} from "../../shared/protocol";
import {
  doctorOrigin,
  RemoteHttpError,
  RemoteKernelClient,
  RemoteSocketCoordinator,
  type SocketConnectionState,
} from "../../shared/remoteClient";
import type { RemoteSocketRoundtripSample } from "../../shared/socketPolicy";
import { probeFailureStage } from "../connectionProbe";
import { humanizeToastError } from "./errorHumanize";
import { safeLoginUrl } from "./gatewayLoginUrl";
import { readPersisted } from "./persistedState";
import { dropNodeQuota } from "./quotaStore";
import { invalidateModule, invalidateNode, setResourceNodeGeneration } from "./resourceStore";

export type HttpSummary = Readonly<{
  seq: number;
  requestSeq: number;
  nextRequestSeq: number;
  at: number;
  method: string;
  origin: string;
  path: string;
  status: number;
  quotaCollection?: Readonly<{ revision: number; wrote: boolean }>;
}>;

declare global {
  interface Window {
    synDesktop?: DesktopAPI & {
      probeNode?: (target: { url: string; method?: "GET" | "POST"; authorization?: string }) => Promise<HttpProxyResponse>;
      probeWsTicket?: (target: { url: string; authorization?: string }) => Promise<HttpProxyResponse>;
      spotlightOpenFile?: (target: {
        nodeId: string;
        projectId: string;
        relPath: string;
        threadId?: string | null;
        line?: number;
        kbRelPath?: string;
        nodeScope?: "kb" | "user_root";
        nodePath?: string;
      }) => Promise<void>;
      onSpotlightOpenFile?: (
        callback: (target: {
          nodeId: string;
          projectId: string;
          relPath: string;
          threadId?: string | null;
          line?: number;
          kbRelPath?: string;
          nodeScope?: "kb" | "user_root";
          nodePath?: string;
        }) => void,
      ) => () => void;
    };
    readonly __synHttpTrace?: readonly HttpSummary[];
    readonly __synHttpTraceMeta?: Readonly<{ nextSeq: number; nextRequestSeq: number }>;
  }
}

const httpTrace = typeof window === "undefined" ? [] : [...(window.__synHttpTrace ?? [])];
let nextHttpSeq = typeof window === "undefined" ? 1 : (window.__synHttpTraceMeta?.nextSeq ?? 1);
let nextHttpRequest = typeof window === "undefined" ? 1 : (window.__synHttpTraceMeta?.nextRequestSeq ?? 1);
if (typeof window !== "undefined") {
  Object.defineProperty(window, "__synHttpTrace", { configurable: true, get: () => httpTrace.slice() });
  Object.defineProperty(window, "__synHttpTraceMeta", {
    configurable: true,
    get: () => Object.freeze({ nextSeq: nextHttpSeq, nextRequestSeq: nextHttpRequest }),
  });
}

export const desktopFetch: typeof fetch = async (input, init) => {
  const applyDesktopHeader = (rawHeaders?: HeadersInit) => {
    const h = new Headers(rawHeaders);
    if (!h.has("x-syn-desktop-ui")) h.set("x-syn-desktop-ui", "1");
    return h;
  };
  if (!window.synDesktop?.httpRequest) {
    return fetch(input, {
      ...init,
      headers: applyDesktopHeader(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
    });
  }
  const request = new Request(input, init);
  if (!request.headers.has("x-syn-desktop-ui")) request.headers.set("x-syn-desktop-ui", "1");
  request.signal.throwIfAborted();
  const { pathname: path, origin } = new URL(request.url);
  const requestSeq = nextHttpRequest++;
  const binary = path.endsWith("/files/raw");
  const requestId = crypto.randomUUID();
  const onAbort = () => window.synDesktop?.httpAbort?.(requestId);
  const requestBody = request.body ? await request.text() : undefined;
  request.signal.throwIfAborted();
  request.signal.addEventListener("abort", onAbort, { once: true });
  let res;
  try {
    res = await window.synDesktop.httpRequest({
      requestId,
      url: request.url,
      method: request.method as HttpProxyRequest["method"],
      headers: Object.fromEntries(request.headers),
      binary,
      body: requestBody,
    });
  } finally {
    request.signal.removeEventListener("abort", onAbort);
  }
  if (res.cancelled) throw new DOMException("请求已取消", "AbortError");
  let quotaCollection: HttpSummary["quotaCollection"];
  if (
    (path === "/api/gateway/plugins/collect" || path === "/api/gateway/quotas/refresh") &&
    request.method === "POST" &&
    res.status === 200
  ) {
    invalidateModule("quotas");
    invalidateModule("accounts");
  }
  if (path === "/api/gateway/plugins/collect" && request.method === "POST" && res.status === 200 && res.bodyText) {
    try {
      const body = JSON.parse(res.bodyText);
      if (Number.isSafeInteger(body.quotaRevision) && Array.isArray(body.results)) {
        quotaCollection = Object.freeze({
          revision: body.quotaRevision,
          wrote: body.results.some(
            (row: unknown) =>
              !!row && typeof row === "object" && "ok" in row && row.ok === true && "wrote" in row && row.wrote === true,
          ),
        });
      }
    } catch {
      /* Retain validated diagnostic counters, never the response. */
    }
  }
  httpTrace.push(
    Object.freeze({
      seq: nextHttpSeq++,
      requestSeq,
      nextRequestSeq: nextHttpRequest,
      at: Date.now(),
      method: request.method,
      origin,
      path,
      status: res.status,
      quotaCollection,
    }),
  );
  if (httpTrace.length > 500) httpTrace.shift();
  request.signal.throwIfAborted();
  let body: BodyInit | undefined = res.bodyText;
  if (res.bodyBase64 !== undefined) {
    const decoded = atob(res.bodyBase64);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    body = bytes;
  }
  return new Response([204, 205, 304].includes(res.status) ? null : body, {
    status: res.status,
    headers: res.headers,
  });
};

export type NodeObservation = Omit<KernelNodeStatus, "lastProbedAt"> & { lastProbedAt?: string | null };
export interface NodeView {
  /** Local connection identity. Never put an endpoint or its credential into a cache key. */
  connectionGeneration?: number;
  config: MachineNodeConfig;
  status: SocketConnectionState;
  health?: KernelHealth;
  probe?: NodeObservation;
  healthObservedAt?: string;
  snapshotObservedAt?: string;
  observedVersion?: string;
  versionSource?: "live_health" | "cached_probe" | "snapshot";
  versionObservedAt?: string;
  snapshot?: KernelSnapshot;
}
export type DocRef = { relPath: string; title: string; nodeId: string };
export interface DraftChat {
  modelPicked?: boolean;
  useWorktree?: boolean;
  permissionMode?: PermissionMode | null;
  referencedThreadIds?: string[];
  workflowIds?: string[];
  draftId?: string;
  nodeId: string;
  projectId: string;
  entryId: string;
  modelId: string;
  effort?: string | null;
  text?: string;
  contextEnabled?: boolean;
  openingWhoamiEnabled?: boolean;
  openingAgentsMdEnabled?: boolean;
}
export interface DraftBotChat {
  nodeId: string;
  botId: string;
  text?: string;
  openingWhoamiEnabled?: boolean;
  openingAgentsMdEnabled?: boolean;
}
export type ActiveLoginSession = Awaited<ReturnType<RemoteKernelClient["gatewayLoginStatus"]>> & {
  agent: string;
  urlRejected?: boolean;
  relayId?: string;
  relayError?: string;
};

export interface WorkbenchState {
  activeLoginSessions: Record<string, ActiveLoginSession>;
  visibleChat?: boolean;
  referencedIdsByKey: Record<string, string[]>;
  mcpRevision: number;
  auditVersion: number;
  trashVersion: number;
  alertsVersion: number;
  gatewayRevision: number;
  newChatPulseSeq: number;
  optimisticArchivedIds: Record<string, true>;
  gavelOutcomes: Record<string, Exclude<GavelTicket["status"], "pending">>;
  gavelReceipts: Record<string, GavelTicket>;
  focusedGavel?: { nodeId: string; ticketId: string };
  memoryVersion: number;
  opsVersion: number;
  overviewVersion: number;
  pageNodeChoice?: string;
  pendingDocRef?: DocRef | null;
  nodes: Record<string, NodeView>;
  selected?: { nodeId: string; threadId: string };
  draftChat?: DraftChat;
  draftBotChat?: DraftBotChat;
  savedDraftChat?: DraftChat;
  selectedWorkflowIdsByKey: Record<string, string[]>;
  draftsByThread: Record<string, string>;
  sendingThreads: Record<string, boolean>;
  botItemsByThread: Record<string, TranscriptItem[]>;
  pendingTerminalId?: { nodeId: string; terminalId: string; projectId: string; seq: number };
  pendingFilePreview?: {
    nodeScope?: "kb" | "user_root";
    nodePath?: string;
    line?: number;
    anchor?: string | null;
    terminalSource?: boolean;
    preserveMainSelection?: boolean;
    /** Omitted follows the active worktree. null pins an explicitly resolved project root. */
    threadId?: string | null;
    nodeId: string;
    projectId: string;
    relPath: string;
    kbRelPath?: string;
    seq: number;
  };
  pendingTranscriptJump?: { nodeId: string; threadId: string; itemId?: string; query: string; seq: number };
  pendingOpsTab?: "机器与算力" | "监控与告警" | "备份与维护" | "主机与机器" | "监控图表" | "告警与证书" | "定时与后台" | "备份与日志";
  mainOpenSeq: number;
  mainOpenTarget?: "chat" | "bots" | "draft";
  items: TranscriptItem[];
  userPrompts: UserPromptSummary[];
  loading: boolean;
  detailError: boolean;
  rebuildError: boolean;
  tailReadRevision: number;
  unreadRevision: number;
  oldestPageCursor?: string;
}

export const useWorkbench = create<WorkbenchState>(() => ({
  activeLoginSessions: {},
  gatewayRevision: 0,
  alertsVersion: 0,
  newChatPulseSeq: 0,
  optimisticArchivedIds: {},
  referencedIdsByKey: {},
  gavelOutcomes: {},
  gavelReceipts: {},
  mcpRevision: 0,
  auditVersion: 0,
  trashVersion: 0,
  memoryVersion: 0,
  opsVersion: 0,
  overviewVersion: 0,
  pageNodeChoice: readPersisted<string | undefined>(
    "syn-ui:page-node-choice",
    undefined,
    (v): v is string | undefined => typeof v === "string",
  ),
  nodes: {},
  selectedWorkflowIdsByKey: {},
  draftsByThread: {},
  sendingThreads: {},
  botItemsByThread: {},
  mainOpenSeq: 0,
  items: [],
  userPrompts: [],
  loading: false,
  detailError: false,
  rebuildError: false,
  tailReadRevision: 0,
  unreadRevision: 0,
}));

export const { getState, setState } = useWorkbench;

export type ConnectionCursor = { epoch: string; seq: number };

let navigationGen = 0;
export const getNavigationGeneration = () => navigationGen;
export const bumpNavigationGeneration = () => ++navigationGen;

export const connections = new Map<string, { client: RemoteKernelClient; socket: RemoteSocketCoordinator }>();

// Keep heartbeat display updates out of the main workbench state so each device
// card or drawer subscribes only to the sample for its own node.
export const heartbeatLatencyStore = createStore<Record<string, RemoteSocketRoundtripSample>>(() => ({}));

function clearHeartbeatLatency(nodeId: string) {
  heartbeatLatencyStore.setState((samples) => {
    if (!Object.prototype.hasOwnProperty.call(samples, nodeId)) return samples;
    const next = { ...samples };
    delete next[nodeId];
    return next;
  }, true);
}

export function client(id: string): RemoteKernelClient {
  const connection = connections.get(id);
  if (!connection) throw new Error("机器已移除");
  return connection.client;
}

export function getNodeActiveOrigin(id: string): string | undefined {
  const connection = connections.get(id);
  const active = connection?.client.getActiveOrigin?.();
  if (active && URL.canParse(active)) return new URL(active).origin;
  const baseUrl = getState().nodes[id]?.config.baseUrl;
  return baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl).origin : undefined;
}

export const governanceClient = client;

export interface ConnectionCallbacks {
  onGavelRequired?: (
    nodeId: string,
    ticket: GavelTicket,
    signal: AbortSignal | undefined,
    isClientCurrent: () => boolean,
  ) => Promise<void | { autoExecuted?: true; ticket?: GavelTicket; executionData?: unknown }>;
  onCancelNodeWaits?: (nodeId: string) => void;
  onVerifyOpenTickets?: (nodeId: string, snapshot?: KernelSnapshot) => void;
  onSnapshot?: (nodeId: string, config: MachineNodeConfig, next: KernelSnapshot, remote: RemoteKernelClient) => void;
  onEvent?: (nodeId: string, event: WsEventPayload, cursor?: ConnectionCursor) => void;
  onInvalidateNodeAuth?: (nodeId: string, observedAuthVersion?: number) => void;
  onDropNodeThreadCache?: (nodeId: string, loadingOnSelected?: boolean) => void;
  onClearNodeSubmissionCaches?: (nodeId: string) => void;
  onDropSelectedState?: () => void;
  onSelectThread?: (nodeId: string, threadId: string) => Promise<void>;
}

const connectionCallbacks: ConnectionCallbacks = {};

export function registerConnectionCallbacks(callbacks: Partial<ConnectionCallbacks>): void {
  Object.assign(connectionCallbacks, callbacks);
}

class WorkbenchClient extends RemoteKernelClient {
  private readonly automaticRetries = new Set<string>();
  constructor(private config: MachineNodeConfig) {
    super(config.baseUrl, { alternateUrls: config.alternateUrls, token: config.token, fetch: desktopFetch });
  }
  override async request<T>(path: string, schema: ZodType<T>, init: RequestInit = {}): Promise<T> {
    const wasOnline = getState().nodes[this.config.nodeId]?.status === "online";
    try {
      return await super.request(path, schema, init);
    } catch (error) {
      if (
        !(error instanceof RemoteHttpError) ||
        error.code !== "GAVEL_REQUIRED" ||
        !error.ticket ||
        new Headers(init.headers).has("X-Gavel-Ticket")
      ) {
        throw error;
      }
      const ticket = error.ticket;
      const id = this.config.nodeId;
      if (connections.get(id)?.client !== this) throw new WorkbenchInputError("机器连接已切换，请重新操作");
      if (wasOnline && getState().nodes[id]?.status !== "online") throw new WorkbenchInputError("机器已断线，操作已中断");
      if (!connectionCallbacks.onGavelRequired) {
        throw new WorkbenchInputError("安全确认处理器尚未初始化");
      }
      const gavelResult = await connectionCallbacks.onGavelRequired(
        id,
        ticket,
        init.signal ?? undefined,
        () => connections.get(id)?.client === this,
      );
      if (connections.get(id)?.client !== this || init.signal?.aborted) {
        throw new WorkbenchInputError("操作已中断，请重新操作");
      }
      if (gavelResult && "autoExecuted" in gavelResult && gavelResult.autoExecuted) {
        if (gavelResult.ticket?.execution?.status === "failed") {
          throw new WorkbenchInputError(gavelResult.ticket.execution.error ?? "确认后执行失败");
        }
        if (gavelResult.ticket?.execution?.status === "succeeded") {
          const raw = gavelResult.executionData;
          if (raw === undefined) {
            throw new WorkbenchInputError("确认后命令已自动执行，请刷新查看最新状态");
          }
          const normalizedPath = new URL(path, "http://localhost").pathname;
          const isCapabilityEnvelope =
            typeof raw === "object" &&
            raw !== null &&
            !Array.isArray(raw) &&
            "result" in raw &&
            "idempotentReplay" in raw &&
            typeof (raw as Record<string, unknown>).idempotentReplay === "boolean";
          let payload: unknown = raw;
          if (isCapabilityEnvelope) {
            const rec = raw as Record<string, unknown>;
            const receiptCheck = ActionReceipt.safeParse(rec.receipt);
            if (receiptCheck.success) this.lastReceipt = receiptCheck.data;
            if (/^\/api\/capabilities\/[^/]+\/invoke$/.test(normalizedPath)) {
              payload = raw;
            } else if (normalizedPath === "/api/commands/invoke") {
              payload = { ok: true, result: rec.result };
            } else {
              payload = rec.result;
            }
          } else if (raw && typeof raw === "object" && "receipt" in raw) {
            const receiptCheck = ActionReceipt.safeParse((raw as Record<string, unknown>).receipt);
            if (receiptCheck.success) this.lastReceipt = receiptCheck.data;
          }
          return schema.parse(payload);
        }
        throw new WorkbenchInputError("确认后命令已自动执行；为避免重复操作，本次请求不会再次提交");
      }
      // A confirmation authorizes exactly one side effect, not one per waiter.
      if (Date.now() >= ticket.expiresAt) throw new WorkbenchInputError("确认已超时，操作没有执行");
      // Scope the retry claim to this client and the issued ticket's immutable binding.
      const claim = JSON.stringify([ticket.id, ticket.capabilityId, ticket.caller, ticket.argsDigest, ticket.createdAt]);
      if (this.automaticRetries.has(claim)) {
        throw new WorkbenchInputError("这项确认已经用于执行，为避免重复操作未再次提交");
      }
      this.automaticRetries.add(claim);
      setTimeout(() => this.automaticRetries.delete(claim), Math.max(0, ticket.expiresAt - Date.now()));
      const result = await this.withGavelTicket(ticket.id).request(path, schema, init);
      const { toast } = await import("sonner");
      toast.success("已确认，操作已执行");
      return result;
    }
  }
}

export function makeClient(config: MachineNodeConfig): RemoteKernelClient {
  return new WorkbenchClient(config);
}

// In-memory workspace state survives page unmounts without writing OAuth data to disk.
function closeLoginRelay(relayId?: string) {
  if (relayId && typeof window !== "undefined") void window.synDesktop?.oauthRelayCancel?.(relayId).catch(() => {});
}

export function finishGatewayLoginRelay(nodeId: string, relayId: string, error?: string) {
  const sessions = getState().activeLoginSessions;
  const current = sessions[nodeId];
  if (current?.relayId !== relayId) return false;
  setState({ activeLoginSessions: { ...sessions, [nodeId]: { ...current, relayId: undefined, relayError: error } } });
  return true;
}

export function saveGatewayLoginSession(nodeId: string, agent: string, next: Omit<ActiveLoginSession, "agent">) {
  const prior = getState().activeLoginSessions[nodeId];
  const same = prior?.sessionId === next.sessionId;
  const continuing = same && next.state === "running";
  const relayId = next.relayId ?? (continuing ? prior.relayId : undefined);
  if (prior?.relayId !== relayId) closeLoginRelay(prior?.relayId);
  useWorkbench.setState((s) => {
    const sanitizedNext = safeLoginUrl(next.url);
    const nextRejected = Boolean(next.url?.trim()) && !sanitizedNext;
    const url = sanitizedNext ?? (nextRejected ? undefined : same ? safeLoginUrl(prior.url) : undefined);
    const urlRejected = nextRejected || (!sanitizedNext && same && Boolean(prior.urlRejected));
    return {
      activeLoginSessions: {
        ...s.activeLoginSessions,
        [nodeId]: {
          ...next,
          agent,
          url,
          urlRejected,
          relayId,
          relayError: continuing && !next.relayId ? prior.relayError : undefined,
          warning: next.warning ?? (same ? prior.warning : undefined),
        },
      },
    };
  });
}

export function clearGatewayLoginSession(nodeId: string, sessionId: string) {
  const prior = getState().activeLoginSessions[nodeId];
  if (prior?.sessionId !== sessionId) return;
  closeLoginRelay(prior.relayId);
  useWorkbench.setState((s) => {
    const next = { ...s.activeLoginSessions };
    delete next[nodeId];
    return { activeLoginSessions: next };
  });
}

export function patchNodeView(id: string, change: Partial<NodeView>) {
  const { nodes } = getState();
  if (!nodes[id]) return;
  const node = { ...nodes[id], ...change };
  if (change.health) node.healthObservedAt = new Date().toISOString();
  if (change.probe?.failureKind === "address_restricted" && !change.probe.lastProbedAt) {
    node.probe = { ...change.probe, lastProbedAt: nodes[id].probe?.lastProbedAt ?? null };
  }
  const { probe, health, snapshot } = node;
  // A registry probe and a desktop health request can use different machine clocks.
  // Keep the last received live observation until another one arrives.
  const useLiveProbe =
    probe?.source === "live" &&
    probe.version &&
    (change.probe ||
      !health?.version ||
      (!change.health && node.observedVersion === probe.version && node.versionObservedAt === probe.checkedAt));
  if (useLiveProbe) {
    node.observedVersion = probe.version ?? undefined;
    node.versionSource = "live_health";
    node.versionObservedAt = probe.checkedAt;
  } else if (health?.version) {
    node.observedVersion = health.version;
    node.versionSource = "live_health";
    node.versionObservedAt = node.healthObservedAt;
  } else if (probe?.version) {
    node.observedVersion = probe.version;
    node.versionSource = "cached_probe";
    node.versionObservedAt = probe.lastProbedAt ?? undefined;
  } else {
    node.observedVersion = snapshot?.version;
    node.versionSource = snapshot?.version ? "snapshot" : undefined;
    node.versionObservedAt = node.snapshotObservedAt;
  }
  setState({ nodes: { ...nodes, [id]: node } });
}

export function conflictCodeOf(error: unknown): StructuredConflictCode | undefined {
  if (!(error instanceof RemoteHttpError) || error.status !== 409) return undefined;
  const code = error.errorEnvelope?.conflictCode ?? error.code;
  if (code === CONFLICT_ERROR_CODES.REVISION_CONFLICT || code === CONFLICT_ERROR_CODES.MIGRATION_PENDING) {
    return code;
  }
  return undefined;
}

export class WorkbenchInputError extends Error {}

export function errorLabel(error: unknown) {
  if (error instanceof WorkbenchInputError) return error.message;
  if (error instanceof RemoteHttpError && error.code === "REDLINE_BLOCKED") return error.reason ?? "这项操作触碰了红线";
  if (error instanceof RemoteHttpError && error.code === "GAVEL_INVALID") return "这项确认已过期或已处理，请重新操作一次";
  if (error instanceof RemoteHttpError) {
    if (
      error.code === FILE_ERROR_CODES.OUTSIDE_SCOPE ||
      (error.status === 403 && /outside|forbidden|scope|项目外|无权|只读/i.test(error.detail ?? error.reason ?? ""))
    ) {
      return error.detail?.includes("只读") ? error.detail : "当前无权预览该文件（超出项目与知识库授权范围）";
    }
    if (error.code === FILE_ERROR_CODES.WORKTREE_UNAVAILABLE) {
      return error.detail?.trim() || "原工作副本已清理或不可用，原件已移走";
    }
    if (error.code === FILE_ERROR_CODES.NOT_FOUND) {
      return "原件已移走或不存在，可能已被移动、重命名或删除";
    }
    if ([401, 403].includes(error.status)) return "这台机器的连接凭证已失效，请在「设置 → 机器」里重新连接";
    if (error.status === 409) {
      const conflictCode = conflictCodeOf(error);
      if (conflictCode === CONFLICT_ERROR_CODES.REVISION_CONFLICT) {
        return "内容刚刚被别处改过，正在自动刷新最新状态";
      }
      const structuredMsg =
        error.reason?.trim() ||
        error.detail?.trim() ||
        error.errorEnvelope?.redactedText?.trim();
      if (conflictCode === CONFLICT_ERROR_CODES.MIGRATION_PENDING) {
        return structuredMsg || "请升级 Syn 选号策略补丁后再保存（迁移待对齐）";
      }
      if (structuredMsg) return structuredMsg;
      return "当前服务状态暂不支持此操作，请查看提示后重试";
    }
    if (error.errorEnvelope) {
      return humanizeToastError(
        error.reason ?? error.detail ?? error.errorEnvelope.redactedText ?? "",
        error.errorEnvelope,
      );
    }
    const detail = error.detail?.trim() ?? "";
    if (error.status === 504 && error.code === "unknown_outcome") {
      return detail ? `远端知识主本写入结果核对中（${detail}）` : "远端知识主本写入结果核对中，连上后将自动确认";
    }
    if (
      [
        "unreachable",
        "circuit_open",
        "busy",
        "non_fast_forward",
        "write_not_committed",
        "rejected_by_policy",
        "mock_transport_missing",
        "invalid_request",
        "invalid_path",
      ].includes(error.code ?? "") ||
      (error.status === 503 && (detail.includes("远端知识主本") || detail.includes("主本")))
    ) {
      return detail.includes("未写入远端知识主本") || (detail.includes("未写入") && detail.includes("主本"))
        ? detail
        : `未写入远端知识主本（本机没有改动）：${detail || "远端知识主本当前不可达"}`;
    }
    return error.status === 404
      ? "要操作的内容已不存在，可能已被删除或移动"
      : error.status >= 500
        ? "机器暂时没处理成功，请稍后再试"
        : "操作没有成功，请检查后再试";
  }
  return "操作失败，请检查机器连接后重试";
}

export const statusLabel = { online: "在线", reconnecting: "重连中", offline: "离线", unauthorized: "需重新连接" };
export const statusColor = {
  online: "bg-ok",
  reconnecting: "bg-warn animate-pulse",
  offline: "bg-muted-foreground/50",
  unauthorized: "bg-destructive",
};

export function changedFields<T extends object>(initial: T, edited: T): Partial<T> {
  const patch: Partial<T> = {};
  for (const key in edited) {
    if (edited[key] !== initial[key]) patch[key] = edited[key];
  }
  return patch;
}

function diagnosticOrigin(config: MachineNodeConfig) {
  return doctorOrigin(config.baseUrl);
}

async function diagnosticHealth(config: MachineNodeConfig) {
  const origin = diagnosticOrigin(config);
  return new RemoteKernelClient(origin, {
    fetch: desktopFetch,
    ...(config.token ? { token: config.token } : {}),
  }).health(AbortSignal.timeout(1500));
}

let probeGeneration = 0;
export async function refreshProbeList() {
  const generation = ++probeGeneration;
  const local = Object.values(getState().nodes).find((n) => n.config.isLocal);
  const remote = local && connections.get(local.config.nodeId)?.client;
  if (!local || !remote) return;
  try {
    const { nodes } = await remote.listNodes(AbortSignal.timeout(10000));
    if (generation !== probeGeneration || connections.get(local.config.nodeId)?.client !== remote) return;
    for (const probe of nodes) {
      const config = getState().nodes[probe.nodeId]?.config;
      if (config && ((config.isLocal && probe.isLocal) || new URL(config.baseUrl).origin === probe.baseUrl)) {
        patchNodeView(probe.nodeId, { probe: { ...probe, lastProbedAt: probe.lastProbedAt ?? null } });
      }
    }
  } catch {
    /* Keep the last dated observation while the registry is offline. */
  }
}

let diagnosticGeneration = 0;
export async function refreshDiagnostics() {
  const generation = ++diagnosticGeneration;
  await Promise.all([
    refreshProbeList(),
    ...Object.values(getState().nodes).map(async ({ config }) => {
      const health = await diagnosticHealth(config).catch(() => undefined);
      if (generation === diagnosticGeneration && getState().nodes[config.nodeId]?.config === config) {
        patchNodeView(config.nodeId, { health });
      }
    }),
  ]);
}

export async function diagnoseNode(
  nodeId: string,
): Promise<Pick<DoctorReport, "alive" | "ready" | "summary" | "overall" | "checks" | "kbSyncStatus">> {
  const config = getState().nodes[nodeId]?.config;
  if (!config) throw Error("机器已移除");
  let attempted = false;
  try {
    diagnosticOrigin(config);
    attempted = true;
    const report = await (connections.get(nodeId)?.client ?? makeClient(config)).doctor();
    void refreshDiagnostics();
    return report;
  } catch (error) {
    const restricted =
      !attempted ||
      (error instanceof RemoteHttpError &&
        (error.code === "REDLINE_BLOCKED" ||
          /address[_ -]restricted|仅限本机|非本机|loopback.only|地址受限/i.test(error.message)));
    const health = restricted ? undefined : await diagnosticHealth(config).catch(() => undefined);
    const unauthorized = error instanceof RemoteHttpError && [401, 403].includes(error.status);
    const alive = !restricted && (health?.ok === true || unauthorized);
    const network =
      error instanceof Error &&
      /fetch failed|network|abort|timeout|无法完成内核 HTTP 请求/i.test(error.name + error.message);
    const failureKind = restricted
      ? "address_restricted"
      : unauthorized
        ? "auth_failed"
        : !alive && network
          ? "unreachable"
          : "protocol_error";
    const checkedAt = new Date().toISOString();
    if (getState().nodes[nodeId]?.config === config) {
      const previous = getState().nodes[nodeId].probe;
      patchNodeView(nodeId, {
        health,
        probe: {
          nodeId,
          label: config.label,
          baseUrl: config.baseUrl,
          isLocal: config.isLocal,
          online: alive,
          reachable: alive,
          authorized: unauthorized || restricted ? false : null,
          version: health?.version ?? null,
          failureKind,
          checkedAt,
          cachedAt: previous?.cachedAt,
          lastProbedAt: restricted ? null : checkedAt,
        },
      });
    }
    const label = {
      address_restricted: "地址访问受限",
      unreachable: "网络连接",
      auth_failed: "连接口令",
      protocol_error: "自检接口",
    }[failureKind];
    const summary = {
      address_restricted: "地址访问受限，本次未实测",
      unreachable: "连不上这台机器，请确认它已开机、Syn 正在运行，网络或转发通道正常",
      auth_failed: "连接口令无效或已被吊销，请重新添加这台机器",
      protocol_error: "机器有响应但自检结果异常，可能是 Syn 版本不一致，请升级后再试",
    }[failureKind];
    const checks: DoctorReport["checks"] = alive
      ? [{ id: "network", label: "网络连接", category: "liveness", status: "ok", summary: "机器有响应", alive }]
      : [];
    checks.push({
      id: failureKind,
      label,
      category: alive ? "readiness" : "liveness",
      status: "fail",
      summary,
      alive,
      ready: false,
    });
    return { alive, ready: false, overall: "fail", summary: config.label + " · " + label + "失败", checks };
  }
}

export const runDoctor = async (nodeId: string) => {
  try {
    return await client(nodeId).doctor();
  } finally {
    await refreshDiagnostics();
  }
};

let nextConnectionGeneration = 0;

function discardConnectionData(id: string) {
  invalidateNode(id);
  dropNodeQuota(id);
  const session = getState().activeLoginSessions[id];
  if (session) clearGatewayLoginSession(id, session.sessionId);
}

export function connect(config: MachineNodeConfig, snapshot?: KernelSnapshot) {
  const id = config.nodeId;
  clearHeartbeatLatency(id);
  connectionCallbacks.onCancelNodeWaits?.(id);
  if (connections.has(id)) discardConnectionData(id);
  const connectionGeneration = ++nextConnectionGeneration;
  setResourceNodeGeneration(id, connectionGeneration);
  const remote = makeClient(config);
  const socket = new RemoteSocketCoordinator(remote, {
    onSnapshot(next) {
      if (connections.get(id)?.client !== remote) return;
      connectionCallbacks.onSnapshot?.(id, config, next, remote);
    },
    onEvent(e, cursor) {
      if (connections.get(id)?.client !== remote) return;
      if (config.isLocal && e.type === "nodes-updated") {
        refreshNodeConfigs();
        void refreshProbeList();
      }
      connectionCallbacks.onEvent?.(id, e, cursor);
    },
    onStatusChange(status) {
      if (connections.get(id)?.client !== remote) return;
      if (status !== "online") clearHeartbeatLatency(id);
      const previous = getState().nodes[id]?.status;
      if (status === "unauthorized") {
        discardConnectionData(id);
        connectionCallbacks.onInvalidateNodeAuth?.(id);
      } else {
        if (status === "offline" || (status === "reconnecting" && previous === "online")) {
          connectionCallbacks.onCancelNodeWaits?.(id);
        }
        patchNodeView(id, { status, health: undefined });
      }
      if (status === "online") {
        connectionCallbacks.onVerifyOpenTickets?.(id);
        if (config.isLocal) void refreshProbeList();
      }
      if (status === "online" || status === "unauthorized") {
        void diagnosticHealth(config)
          .then((health) => {
            if (connections.get(id)?.client === remote && getState().nodes[id]?.status === status) {
              patchNodeView(id, { health });
            }
          })
          .catch(() => {});
      }
    },
    onHeartbeatRoundtrip(sample) {
      if (connections.get(id)?.client !== remote) return;
      heartbeatLatencyStore.setState((samples) => ({ ...samples, [id]: sample }));
    },
  }, { isLocal: config.isLocal });
  connections.set(id, { client: remote, socket });
  setState((s) => ({
    nodes: {
      ...s.nodes,
      [id]: {
        config,
        connectionGeneration,
        snapshot,
        snapshotObservedAt: snapshot ? new Date().toISOString() : undefined,
        status: "offline",
      },
    },
  }));
  socket.start(snapshot);
}

let initialized: Promise<void> | undefined;
export function bootstrap() {
  return (initialized ??= (async () => {
    const initial = await window.synDesktop?.getBootstrap();
    initial?.nodes.forEach((n) => connect(n));
  })().catch((error) => {
    initialized = undefined;
    throw error;
  }));
}

let configWrite = Promise.resolve();
function serialize(task: () => Promise<void>) {
  const result = configWrite.then(task);
  configWrite = result.catch(() => {});
  return result;
}
const configs = () => Object.values(getState().nodes).map((n) => n.config);

export function disconnectNode(id: string) {
  clearHeartbeatLatency(id);
  setResourceNodeGeneration(id, undefined);
  connectionCallbacks.onDropNodeThreadCache?.(id);
  connectionCallbacks.onCancelNodeWaits?.(id);
  connections.get(id)?.socket.dispose();
  connections.delete(id);
  connectionCallbacks.onClearNodeSubmissionCaches?.(id);
  const {
    nodes,
    selected,
    pendingDocRef,
    pendingFilePreview,
    pendingTranscriptJump,
    pendingTerminalId,
    draftChat,
    draftBotChat,
    savedDraftChat,
    focusedGavel,
  } = getState();
  const remaining = { ...nodes };
  delete remaining[id];
  const patch: Partial<WorkbenchState> = { nodes: remaining };
  if (pendingDocRef?.nodeId === id) patch.pendingDocRef = null;
  if (pendingFilePreview?.nodeId === id) patch.pendingFilePreview = undefined;
  if (pendingTranscriptJump?.nodeId === id) patch.pendingTranscriptJump = undefined;
  if (pendingTerminalId?.nodeId === id) patch.pendingTerminalId = undefined;
  if (draftChat?.nodeId === id) patch.draftChat = undefined;
  if (draftBotChat?.nodeId === id) patch.draftBotChat = undefined;
  if (savedDraftChat?.nodeId === id) patch.savedDraftChat = undefined;
  if (focusedGavel?.nodeId === id) patch.focusedGavel = undefined;
  if (selected?.nodeId === id) {
    bumpNavigationGeneration();
    connectionCallbacks.onDropSelectedState?.();
    patch.pendingDocRef = null;
    patch.selected = undefined;
    patch.items = [];
    patch.userPrompts = [];
    patch.oldestPageCursor = undefined;
    patch.loading = false;
    patch.detailError = false;
  }
  setState(patch);
  discardConnectionData(id);
}

export function refreshNodeConfigs() {
  void serialize(async () => {
    const latest = await window.synDesktop?.getBootstrap();
    if (!latest) return;
    const ids = new Set(latest.nodes.map((n) => n.nodeId));
    for (const current of configs()) if (!ids.has(current.nodeId)) disconnectNode(current.nodeId);
    for (const config of latest.nodes) {
      const old = getState().nodes[config.nodeId]?.config;
      const sameAlternates =
        JSON.stringify(old?.alternateUrls ?? []) === JSON.stringify(config.alternateUrls ?? []);
      if (
        old &&
        old.baseUrl === config.baseUrl &&
        sameAlternates &&
        old.label === config.label &&
        old.token === config.token &&
        old.isLocal === config.isLocal
      ) {
        continue;
      }
      connections.get(config.nodeId)?.socket.dispose();
      connectionCallbacks.onDropNodeThreadCache?.(config.nodeId);
      connect(config);
    }
  }).catch(() => {});
}

const pairingProbeFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const parsed = new URL(req.url);
  const method = req.method.toUpperCase();
  const isReadProbe = method === "GET" && (parsed.pathname === "/api/health" || parsed.pathname === "/api/snapshot");
  const isTicketProbe = method === "POST" && parsed.pathname === "/api/ws-ticket";
  const probeNode = window.synDesktop?.probeNode;
  if (probeNode && (isReadProbe || isTicketProbe)) {
    req.signal.throwIfAborted();
    const res = await probeNode({
      url: req.url,
      method: method as "GET" | "POST",
      authorization: req.headers.get("authorization") ?? undefined,
    });
    req.signal.throwIfAborted();
    return new Response(res.bodyText ?? "", { status: res.status, headers: res.headers });
  }
  const probeTicket = window.synDesktop?.probeWsTicket;
  if (probeTicket && isTicketProbe) {
    req.signal.throwIfAborted();
    const res = await probeTicket({
      url: req.url,
      authorization: req.headers.get("authorization") ?? undefined,
    });
    req.signal.throwIfAborted();
    return new Response(res.bodyText ?? "", { status: res.status, headers: res.headers });
  }
  return desktopFetch(input, init);
};

export async function addNode(config: MachineNodeConfig, editingId?: string) {
  const remote = new RemoteKernelClient(config.baseUrl, {
    alternateUrls: config.alternateUrls,
    token: config.token,
    fetch: pairingProbeFetch,
  });
  if (!(await remote.health()).ok) throw new Error("内核未就绪");
  const probe = await remote.probeConnectionWithSnapshot();
  if (!probe.ok || !probe.snapshot) {
    const failedStage = probeFailureStage(probe);
    throw new WorkbenchInputError(failedStage + "失败" + (probe.error ? "：" + probe.error : ""));
  }
  const snapshot = probe.snapshot;
  await serialize(async () => {
    const sameAddress = configs().find((n) => n.baseUrl === config.baseUrl);
    const old = editingId ? getState().nodes[editingId]?.config : sameAddress;
    if (editingId && (!old || (sameAddress && sameAddress.nodeId !== editingId))) {
      throw new WorkbenchInputError("机器已移除或地址已被另一台机器使用");
    }
    if (old) config = { ...config, nodeId: old.nodeId, isLocal: old.isLocal };
    else if (configs().some((n) => n.isLocal)) config = { ...config, isLocal: false };
    await window.synDesktop?.saveNodes([...configs().filter((n) => n.nodeId !== config.nodeId), config]);
    connections.get(config.nodeId)?.socket.dispose();
    connectionCallbacks.onDropNodeThreadCache?.(config.nodeId);
    connect(config, snapshot);
    const curSel = getState().selected;
    if (curSel?.nodeId === config.nodeId) {
      if (snapshot.threads.some((t) => t.threadId === curSel.threadId)) {
        void connectionCallbacks.onSelectThread?.(config.nodeId, curSel.threadId);
      } else {
        setState({
          pendingDocRef: null,
          selected: undefined,
          items: [],
          userPrompts: [],
          oldestPageCursor: undefined,
          loading: false,
          detailError: false,
          rebuildError: false,
        });
      }
    }
  });
}

export function removeNode(id: string) {
  return serialize(async () => {
    if (getState().nodes[id]?.config.isLocal) throw Error("无法移除本机节点");
    if (window.synDesktop?.deleteNode) await window.synDesktop.deleteNode(id);
    else {
      const local = configs().find((n) => n.isLocal);
      if (!local) throw Error("本机内核尚未连接");
      await client(local.nodeId).deleteNode(id);
    }
    disconnectNode(id);
  });
}
