import { createContext } from "react";
import {
  FILE_ERROR_CODES,
  type MessageFileErrorKind,
  type ResolvedFileMatch,
  type ResolveFilesResponse,
} from "../../shared/fileLinkProtocol";
import { findNodeStatusByIdentity, normalizeNodeRef } from "../../shared/nodeIdentity";
import { RemoteHttpError } from "../../shared/remoteClient";
import { client, openFilePreview, resolveProjectFiles, type NodeView } from "./workbenchStore";

export type MessageShellKind = "main" | "bot_shortcut" | "spotlight";
export const MessageShellContext = createContext<MessageShellKind>("main");

export interface MessageOriginInfo {
  nodeId?: string;
  machineId?: string;
  projectId?: string;
  threadId?: string;
  offline?: boolean;
  sourceLabel?: string;
}
export const MessageOriginContext = createContext<MessageOriginInfo | undefined>(undefined);

export function formatNodeSourceLabel(node?: NodeView): string {
  const osKind = node?.snapshot?.machine?.osKind;
  if (osKind === "mac") return "Mac";
  if (osKind === "wsl") return "WSL";
  if (osKind === "win") return "Windows";
  if (osKind === "linux") return "Linux";
  return node?.config?.label || "来源设备";
}

export function resolveNodeListForOrigin(nodes: Record<string, NodeView>) {
  return Object.values(nodes).map((n) => ({
    nodeId: n.config.nodeId,
    machineId: n.snapshot?.machine?.machineId ?? null,
    status: n.status,
  }));
}

export function isNodeExplicitlyOffline(status?: string): boolean {
  return status === "offline" || status === "error";
}

function nodeStatusRank(status?: string): number {
  if (status === "online") return 2;
  if (!isNodeExplicitlyOffline(status)) return 1;
  return 0;
}

export function resolveMessageOriginNodeId(
  origin: { nodeId?: string | null; machineId?: string | null },
  nodes: readonly { nodeId: string; machineId?: string | null; status?: string }[],
): { nodeId: string | null; offline: boolean } {
  const wantedNode = origin.nodeId?.trim() || "";
  const wantedMachine = origin.machineId?.trim() || "";
  const normalized = nodes.map((n) => ({
    ...n,
    machineId: normalizeNodeRef(n.machineId) || null,
    online: !isNodeExplicitlyOffline(n.status),
    rank: nodeStatusRank(n.status),
  }));
  if (wantedMachine) {
    // 1. Prefer confirmed machineId matches first: online > connecting > offline, then nodeId === wantedNode.
    const confirmed = normalized
      .filter((n) => n.machineId === wantedMachine)
      .sort((a, b) => (b.rank - a.rank) || (Number(b.nodeId === wantedNode) - Number(a.nodeId === wantedNode)));
    const chosen = confirmed.length ? (findNodeStatusByIdentity(confirmed, wantedMachine) ?? confirmed[0]) : undefined;
    if (chosen && chosen.machineId === wantedMachine) {
      return { nodeId: chosen.nodeId, offline: !chosen.online };
    }
    // 2. Only when NO node has confirmed this machineId, fallback to an unconfirmed entry matching wantedNode.
    const explicitNode = wantedNode ? normalized.find((n) => n.nodeId === wantedNode) : undefined;
    if (explicitNode && !explicitNode.machineId) {
      return { nodeId: explicitNode.nodeId, offline: !explicitNode.online };
    }
    return { nodeId: null, offline: true };
  }
  const explicitNode = wantedNode ? normalized.find((n) => n.nodeId === wantedNode) : undefined;
  if (explicitNode) {
    return { nodeId: explicitNode.nodeId, offline: !explicitNode.online };
  }
  return { nodeId: null, offline: true };
}

export function resolveMatchTargetNodeId(
  match: Pick<ResolvedFileMatch, "targetNodeId" | "targetMachineId"> | undefined,
  fallbackNodeId: string | undefined,
  nodes: Record<string, NodeView>,
): { nodeId: string | undefined; offline: boolean } {
  const targetNodeId = match?.targetNodeId?.trim() || undefined;
  const targetMachineId = match?.targetMachineId?.trim() || undefined;
  if (!targetNodeId && !targetMachineId) {
    const fbNode = fallbackNodeId ? nodes[fallbackNodeId] : undefined;
    return { nodeId: fallbackNodeId, offline: isNodeExplicitlyOffline(fbNode?.status) };
  }
  const nodeList = resolveNodeListForOrigin(nodes);
  if (!targetMachineId && targetNodeId && nodeList.length === 0) {
    return { nodeId: targetNodeId, offline: false };
  }
  const preferredNodeId = targetNodeId ?? fallbackNodeId;
  const resolved = resolveMessageOriginNodeId(
    { nodeId: preferredNodeId, machineId: targetMachineId },
    nodeList,
  );
  if (resolved.nodeId) {
    return { nodeId: resolved.nodeId, offline: resolved.offline };
  }
  if (!targetMachineId && targetNodeId) {
    return { nodeId: targetNodeId, offline: resolved.offline };
  }
  // Local same-node resolve returned targetMachineId without targetNodeId:
  // if no store entry claims that machineId yet (e.g. cold snapshot or test fixture),
  // fall back to the origin node that actually resolved the file.
  if (!targetNodeId && fallbackNodeId) {
    const fbNode = nodes[fallbackNodeId];
    return { nodeId: fallbackNodeId, offline: isNodeExplicitlyOffline(fbNode?.status) };
  }
  return { nodeId: undefined, offline: true };
}

export function classifyMessageFileError(
  error: unknown,
  opts?: { nodeStatus?: string; isBareFilename?: boolean; status?: string; incomplete?: boolean },
): { kind: MessageFileErrorKind; label: string; detail?: string } {
  const errObj = error && typeof error === "object" ? (error as { code?: unknown; errorCode?: string; errorKind?: string; errorDetail?: string; status?: unknown; statusCode?: unknown; detail?: unknown; reason?: unknown; message?: unknown }) : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : errObj?.errorCode;
  const httpStatus = error instanceof RemoteHttpError
    ? error.status
    : typeof errObj?.status === "number"
      ? errObj.status
      : typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : undefined;
  const msg = [
    error instanceof Error ? error.message : typeof error === "string" ? error : "",
    typeof errObj?.detail === "string" ? errObj.detail : "",
    typeof errObj?.reason === "string" ? errObj.reason : "",
    errObj?.errorDetail ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  if (errObj?.errorKind === "node_offline" || isNodeExplicitlyOffline(opts?.nodeStatus) || httpStatus === 401 ||
      [502, 503, 504].includes(httpStatus ?? 0) || /offline|unreachable|econnrefused|fetch|network|timeout|超时|离线|无法连接/i.test(msg)) {
    return { kind: "node_offline", label: "来源设备离线", detail: httpStatus === 401
      ? "来源设备连接凭证已失效，请在「设置 → 机器」里重新连接"
      : "文件原件位于来源节点；跨节点读取需要该设备在线，请连接来源设备后重试" };
  }
  if (
    errObj?.errorKind === "preview_forbidden" || code === FILE_ERROR_CODES.SENSITIVE_PATH ||
    opts?.status === "outside" ||
    code === FILE_ERROR_CODES.OUTSIDE_SCOPE ||
    (httpStatus === 403 && !/unauthorized|revoked|凭证/i.test(msg))
  ) {
    return {
      kind: "preview_forbidden",
      label: "当前无权预览",
      detail: code === FILE_ERROR_CODES.SENSITIVE_PATH
        ? "密钥、凭据、内核数据等敏感目录禁止预览或下载，跨节点访问同样受限"
        : "只能读取来源节点的项目、知识库及用户受控只读目录；跨节点文件需由所属节点授权读取",
    };
  }
  if (errObj?.errorKind === "ambiguous_location" || opts?.status === "ambiguous" || (opts?.status === "missing" && opts?.isBareFilename)) {
    return {
      kind: "ambiguous_location",
      label: "位置不明确",
      detail: opts?.incomplete
        ? "目录较大未扫描完，请提供包含目录的完整路径"
        : "当前或其他节点存在同名文件，请选择所属节点与目录，或提供完整路径",
    };
  }
  if (
    opts?.status === "missing" ||
    code === FILE_ERROR_CODES.NOT_FOUND ||
    code === FILE_ERROR_CODES.WORKTREE_UNAVAILABLE ||
    code === "ENOENT" ||
    httpStatus === 404 ||
    (httpStatus === 409 && /worktree|工作副本/i.test(msg))
  ) {
    const worktreeDetail =
      code === FILE_ERROR_CODES.WORKTREE_UNAVAILABLE || (httpStatus === 409 && /worktree|工作副本/i.test(msg))
        ? ((error instanceof RemoteHttpError ? error.detail?.trim() : typeof errObj?.detail === "string" ? errObj.detail.trim() : "") ||
            "原工作副本已清理或不可用")
        : undefined;
    return {
      kind: "missing_original",
      label: "原件已移走",
      detail: worktreeDetail ?? "来源节点上的原文件可能已被移动、重命名或删除，请提供该节点上的新路径",
    };
  }
  return {
    kind: "missing_original",
    label: "原件已移走",
    detail: msg || "无法读取该文件",
  };
}

export interface OpenMessageFileTargetInput {
  nodeId: string;
  targetNodeId?: string;
  projectId?: string;
  nodeScope?: "kb" | "user_root";
  nodePath?: string;
  relPath: string;
  threadId?: string | null;
  line?: number;
  kbRelPath?: string;
  preserveMainSelection?: boolean;
  shell?: MessageShellKind;
}

// Only in-app file clicks inherit the view. Direct openFilePreview requests keep their navigation contract.
let botsViewActive = false;
export function bindMessageFileView(view: string) {
  botsViewActive = view === "bots";
  return () => { botsViewActive = false; };
}
export function preserveFileClickSelection() {
  return botsViewActive;
}

function detectWindowShell(): MessageShellKind {
  if (typeof window === "undefined" || typeof window.location?.search !== "string") return "main";
  return new URLSearchParams(window.location.search).get("window") === "spotlight" ? "spotlight" : "main";
}

export async function openMessageFileTarget(target: OpenMessageFileTargetInput): Promise<void> {
  const shell = target.shell ?? detectWindowShell();
  const nodeId = target.targetNodeId ?? target.nodeId;
  const nodeFields = { nodeScope: target.nodeScope, nodePath: target.nodePath };
  if (shell === "spotlight") {
    const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
    if (desktop?.spotlightOpenFile) {
      await desktop.spotlightOpenFile({
        nodeId,
        projectId: target.projectId ?? "",
        ...nodeFields,
        relPath: target.relPath,
        ...(target.threadId !== undefined ? { threadId: target.threadId } : {}),
        ...(target.line !== undefined ? { line: target.line } : {}),
        ...(target.kbRelPath ? { kbRelPath: target.kbRelPath } : {}),
      });
      return;
    }
  }
  openFilePreview({
    nodeId,
    projectId: target.projectId ?? "",
    ...nodeFields,
    relPath: target.relPath,
    threadId: target.threadId,
    line: target.line,
    kbRelPath: target.kbRelPath,
    preserveMainSelection: target.preserveMainSelection ?? (shell === "bot_shortcut" || preserveFileClickSelection()),
  });
}

export function subscribeSpotlightOpenFile(): (() => void) | undefined {
  const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
  return desktop?.onSpotlightOpenFile?.((target) => {
    if (!target?.nodeId || (!target?.projectId && !target.nodeScope) || !target?.relPath) return;
    openFilePreview({
      nodeId: target.nodeId,
      projectId: target.projectId,
      relPath: target.relPath,
      threadId: target.threadId,
      line: target.line,
      kbRelPath: target.kbRelPath,
      nodeScope: target.nodeScope,
      nodePath: target.nodePath,
      preserveMainSelection: true,
    });
  });
}

const requests = new Map<string, Promise<ResolveFilesResponse>>();
const resolvedCache = new Map<string, ResolveFilesResponse>();
type MessageKey = [nodeId: string, projectId: string | undefined, threadId: string | undefined, messageId: string, candidates: string[]];

export function invalidateMessageFiles(...parts: MessageKey) {
  const key = JSON.stringify(parts);
  resolvedCache.delete(key);
  requests.delete(key);
}

export function peekMessageFiles(...parts: MessageKey) {
  const key = JSON.stringify(parts);
  return resolvedCache.get(key);
}
export function resolveMessageFiles(...parts: MessageKey) {
  const cached = peekMessageFiles(...parts);
  if (cached) return Promise.resolve(cached);
  const key = JSON.stringify(parts);
  const pending = requests.get(key);
  if (pending) return pending;
  const [nodeId, projectId, threadId, , candidates] = parts;
  function remember(response: ResolveFilesResponse) {
    if (requests.get(key) !== batch || response.results.some((r) => r.status !== "resolved" || r.incomplete)) return response;
    resolvedCache.set(key, response);
    if (resolvedCache.size > 500) resolvedCache.delete(resolvedCache.keys().next().value!);
    return response;
  }
  const batch = Promise.resolve()
    .then(() => projectId
      ? resolveProjectFiles(nodeId, projectId, { candidates, threadId })
      : client(nodeId).resolveNodeFiles({ candidates, threadId, allowCrossNode: true }))
    .then(remember)
    .finally(() => { if (requests.get(key) === batch) requests.delete(key); });
  requests.set(key, batch);
  return batch;
}

const listeners = new Map<string, Set<() => void>>();
export function watchProjectFileLinks(nodeId: string, projectId: string, refresh: () => void) {
  const key = JSON.stringify([nodeId, projectId]);
  const set = listeners.get(key) ?? new Set();
  set.add(refresh);
  listeners.set(key, set);
  return () => {
    set.delete(refresh);
    if (!set.size) listeners.delete(key);
  };
}

export function invalidateProjectFileLinks(nodeId: string, projectId: string) {
  const scope = JSON.stringify([nodeId, projectId]);
  const prefix = scope.slice(0, -1) + ",";
  for (const map of [requests, resolvedCache]) {
    for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
  }
  listeners.get(scope)?.forEach((refresh) => refresh());
}
