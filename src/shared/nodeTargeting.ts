import type { MachineNodeConfig } from "./protocol";
import { normalizeNodeRef, type NodeIdentityStatus } from "./nodeIdentity";

export interface LocalMachineTargetIdentity {
  machineId?: string | null;
  nodeId?: string | null;
  displayName?: string | null;
  hostname?: string | null;
  label?: string | null;
}

export interface NodeTargetingInput {
  target?: unknown;
  nodes: readonly MachineNodeConfig[];
  statuses?: readonly NodeIdentityStatus[];
  local?: LocalMachineTargetIdentity;
  requireToken?: boolean;
}

export type NodeTargetingErrorCode = "UNKNOWN_NODE" | "AMBIGUOUS_NODE_TARGET" | "UNPAIRED_NODE";

export class NodeTargetingError extends Error {
  readonly status: number;
  readonly code: NodeTargetingErrorCode;

  constructor(status: number, code: NodeTargetingErrorCode, message: string) {
    super(message);
    this.name = "NodeTargetingError";
    this.status = status;
    this.code = code;
  }
}

export type NodeTargetingResult =
  | {
      kind: "local";
      node?: MachineNodeConfig;
      matchedBy: "default" | "local_alias" | "machineId" | "nodeId" | "label";
    }
  | {
      kind: "remote";
      node: MachineNodeConfig;
      matchedBy: "machineId" | "nodeId" | "label";
    };

type TargetingStatusLike = NodeIdentityStatus & {
  source?: string;
  lastProbedAt?: string | null;
  checkedAt?: string | null;
  hostname?: string | null;
  label?: string | null;
};

type NodeWithOptionalMachineId = MachineNodeConfig & {
  machineId?: string | null;
};

function addNormalized(target: Set<string>, value?: string | null): void {
  const normalized = normalizeNodeRef(value);
  if (normalized) target.add(normalized);
}

function statusFreshnessRank(status: TargetingStatusLike): number {
  if (status.source === "live") return 2;
  if (status.source === "cached" || status.source === "cache") return 0;
  return 1;
}

function statusTimestampMs(status: TargetingStatusLike): number {
  const raw = status.lastProbedAt ?? status.checkedAt;
  return raw ? Date.parse(raw) : Number.NaN;
}

/**
 * Pick the single effective `machineId` for a node: live/newer non-empty `status.machineId`
 * always overrides stale cached values on the node record or older cached status rows.
 */
function pickAuthoritativeMachineId(
  fallbackMachineId: string | null | undefined,
  matchingStatuses: readonly TargetingStatusLike[],
): string | undefined {
  let bestId: string | undefined;
  let bestRank = -1;
  let bestTs = Number.NaN;
  for (const s of matchingStatuses) {
    const mid = normalizeNodeRef(s.machineId);
    if (!mid) continue;
    const rank = statusFreshnessRank(s);
    const ts = statusTimestampMs(s);
    const shouldReplace =
      bestId === undefined ||
      rank > bestRank ||
      (rank === bestRank &&
        (Number.isFinite(ts) && Number.isFinite(bestTs) ? ts >= bestTs : !Number.isFinite(bestTs) || !Number.isFinite(ts)));
    if (shouldReplace) {
      bestId = mid;
      bestRank = rank;
      bestTs = ts;
    }
  }
  if (bestId) return bestId;
  const fallback = normalizeNodeRef(fallbackMachineId);
  return fallback || undefined;
}

/**
 * Single shared node targeting resolver used by both CLI (`cli/workbench.ts`) and Kernel
 * (`kernel/toolboxRemoteForward.ts`).
 *
 * Resolution rules:
 * 1. Exact stable identity (`machineId`, then `nodeId`) across local & remote nodes ALWAYS takes
 *    priority over mutable display labels — even if another machine's display label equals that ID.
 *    Live/newer non-empty `status.machineId` overrides stale cached `machineId` for the same `nodeId`.
 * 2. Display labels are checked across a single combined pool of local & remote nodes. Any collision
 *    (duplicate remote labels, local+remote label collision) OR any missing `machineId` on another
 *    candidate node that could hide an exact-ID match is strictly rejected with 409
 *    `AMBIGUOUS_NODE_TARGET` requiring a unique `nodeId`.
 * 3. Unknown nodes are strictly rejected with 404 `UNKNOWN_NODE`; never guess or pick the first match.
 */
export function resolveNodeTarget(input: NodeTargetingInput): NodeTargetingResult {
  const localNodes = input.nodes.filter((n) => n.isLocal);
  const remoteNodes = input.nodes.filter((n) => !n.isLocal);
  const defaultLocal = localNodes[0];

  if (input.target === undefined || input.target === null) {
    return { kind: "local", node: defaultLocal, matchedBy: "default" };
  }
  if (typeof input.target !== "string") {
    throw new NodeTargetingError(400, "UNKNOWN_NODE", "目标节点标识必须为字符串");
  }
  const ref = normalizeNodeRef(input.target);
  if (!ref) {
    return { kind: "local", node: defaultLocal, matchedBy: "default" };
  }

  // 0. Explicit local aliases
  if (ref === "local" || ref === "本机") {
    return { kind: "local", node: defaultLocal, matchedBy: "local_alias" };
  }

  const statuses = (input.statuses ?? []) as readonly TargetingStatusLike[];

  // Build unified local identity set from explicit `input.local`, local `nodes`, and local `statuses`.
  const localNodeIds = new Set<string>();
  addNormalized(localNodeIds, input.local?.nodeId);
  for (const n of localNodes) addNormalized(localNodeIds, n.nodeId);

  const localLabels = new Set<string>();
  addNormalized(localLabels, input.local?.displayName);
  addNormalized(localLabels, input.local?.hostname);
  addNormalized(localLabels, input.local?.label);
  for (const n of localNodes) addNormalized(localLabels, n.label);

  const matchingLocalStatuses: TargetingStatusLike[] = [];
  for (const s of statuses) {
    const statusNodeId = normalizeNodeRef(s.nodeId);
    if (s.isLocal || (statusNodeId && localNodeIds.has(statusNodeId))) {
      matchingLocalStatuses.push(s);
      addNormalized(localNodeIds, s.nodeId);
      addNormalized(localLabels, s.hostname);
      addNormalized(localLabels, s.label);
    }
  }

  const localMachineIds = new Set<string>();
  const liveLocalStatuses = matchingLocalStatuses.filter((s) => statusFreshnessRank(s) === 2);
  const localNodeFallbackMachineId = localNodes
    .map((n) => normalizeNodeRef((n as NodeWithOptionalMachineId).machineId))
    .find(Boolean);
  const effectiveLocalMachineId =
    pickAuthoritativeMachineId(undefined, liveLocalStatuses) ??
    (normalizeNodeRef(input.local?.machineId) || undefined) ??
    pickAuthoritativeMachineId(localNodeFallbackMachineId, matchingLocalStatuses);
  addNormalized(localMachineIds, effectiveLocalMachineId);

  // Build unified remote candidate records with normalized nodeId, authoritative machineId, and label.
  const remoteCandidates = remoteNodes.map((node) => {
    const nodeId = normalizeNodeRef(node.nodeId);
    const matchingStatuses = statuses.filter((s) => !s.isLocal && normalizeNodeRef(s.nodeId) === nodeId);
    const effectiveMachineId = pickAuthoritativeMachineId(
      (node as NodeWithOptionalMachineId).machineId,
      matchingStatuses,
    );
    const machineIds = new Set<string>();
    addNormalized(machineIds, effectiveMachineId);
    return {
      node,
      nodeId,
      machineIds,
      label: normalizeNodeRef(node.label),
    };
  });

  const ensurePaired = (node: MachineNodeConfig): void => {
    if (input.requireToken && !node.token.trim()) {
      throw new NodeTargetingError(403, "UNPAIRED_NODE", "目标节点尚未完成配对");
    }
  };

  // 1. Exact stable `machineId` across ALL nodes (local + remote) — always wins over mutable display labels
  const localMatchedByMachineId = localMachineIds.has(ref);
  const remoteMatchedByMachineId = remoteCandidates.filter((c) => c.machineIds.has(ref));
  const totalMachineIdMatches = (localMatchedByMachineId ? 1 : 0) + remoteMatchedByMachineId.length;
  if (totalMachineIdMatches > 1) {
    throw new NodeTargetingError(409, "AMBIGUOUS_NODE_TARGET", `目标节点「${ref}」匹配到多个机器编号，请指定唯一 nodeId`);
  }
  if (localMatchedByMachineId) {
    return { kind: "local", node: defaultLocal, matchedBy: "machineId" };
  }
  if (remoteMatchedByMachineId.length === 1) {
    const selected = remoteMatchedByMachineId[0]!.node;
    ensurePaired(selected);
    return { kind: "remote", node: selected, matchedBy: "machineId" };
  }

  // 2. Exact stable `nodeId` across ALL nodes (local + remote) — always wins over mutable display labels
  const localMatchedByNodeId = localNodeIds.has(ref);
  const remoteMatchedByNodeId = remoteCandidates.filter((c) => c.nodeId === ref);
  const totalNodeIdMatches = (localMatchedByNodeId ? 1 : 0) + remoteMatchedByNodeId.length;
  if (totalNodeIdMatches > 1) {
    throw new NodeTargetingError(409, "AMBIGUOUS_NODE_TARGET", `目标节点「${ref}」不唯一，请指定唯一 nodeId`);
  }
  if (localMatchedByNodeId) {
    const matchedLocal = localNodes.find((n) => normalizeNodeRef(n.nodeId) === ref);
    return { kind: "local", node: matchedLocal ?? defaultLocal, matchedBy: "nodeId" };
  }
  if (remoteMatchedByNodeId.length === 1) {
    const selected = remoteMatchedByNodeId[0]!.node;
    ensurePaired(selected);
    return { kind: "remote", node: selected, matchedBy: "nodeId" };
  }

  // 3. Display label lookup across a single combined pool of local & remote nodes
  const localLabelMatched = localLabels.has(ref);
  const remoteLabelMatches = remoteCandidates.filter((c) => c.label === ref);
  const totalLabelMatches = (localLabelMatched ? 1 : 0) + remoteLabelMatches.length;
  if (totalLabelMatches > 1) {
    throw new NodeTargetingError(409, "AMBIGUOUS_NODE_TARGET", `目标节点「${ref}」不唯一，请指定唯一 nodeId`);
  }
  if (remoteLabelMatches.length === 1) {
    const matched = remoteLabelMatches[0]!;
    const missingOtherIdentity =
      localMachineIds.size === 0 ||
      remoteCandidates.some((c) => c !== matched && c.machineIds.size === 0);
    if (missingOtherIdentity) {
      throw new NodeTargetingError(
        409,
        "AMBIGUOUS_NODE_TARGET",
        `目标节点「${ref}」按显示名匹配但部分机器缺少完整身份编号，请指定唯一 nodeId`,
      );
    }
    ensurePaired(matched.node);
    return { kind: "remote", node: matched.node, matchedBy: "label" };
  }
  if (localLabelMatched) {
    const missingRemoteIdentity = remoteCandidates.some((c) => c.machineIds.size === 0);
    if (missingRemoteIdentity) {
      throw new NodeTargetingError(
        409,
        "AMBIGUOUS_NODE_TARGET",
        `目标节点「${ref}」按显示名匹配但部分机器缺少完整身份编号，请指定唯一 nodeId`,
      );
    }
    return { kind: "local", node: defaultLocal, matchedBy: "label" };
  }

  throw new NodeTargetingError(404, "UNKNOWN_NODE", "目标节点未配对或不存在，已拒绝执行");
}
