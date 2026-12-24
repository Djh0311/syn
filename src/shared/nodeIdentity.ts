/**
 * Pure L0 SSOT for machine & node identity matching across kernel, renderer, and remote clients.
 * Always match by stable `machineId` first, fall back to `nodeId` for backward compatibility,
 * and NEVER index or match nodes by mutable display `label`.
 */

export interface LocalNodeIdentity {
  machineId?: string | null;
  nodeId?: string | null;
}

export interface NodeIdentityConfig {
  nodeId: string;
  isLocal?: boolean;
}

export interface NodeIdentityStatus {
  nodeId: string;
  machineId?: string | null;
  isLocal?: boolean;
  online?: boolean;
  osKind?: string | null;
}

export function normalizeNodeRef(ref?: string | null): string {
  return typeof ref === "string" ? ref.trim() : "";
}

/**
 * Returns true if `ref` refers to the local machine (either by `machineId`, local `nodeId`,
 * or any explicitly configured local nodeId). Never matches by display label.
 */
export function isLocalNodeRef(
  ref: string | null | undefined,
  local: LocalNodeIdentity,
  extraLocalNodeIds?: readonly string[],
): boolean {
  const target = normalizeNodeRef(ref);
  if (!target) return false;
  const localMachineId = normalizeNodeRef(local.machineId);
  if (localMachineId && target === localMachineId) return true;
  const localNodeId = normalizeNodeRef(local.nodeId);
  if (localNodeId && target === localNodeId) return true;
  if (extraLocalNodeIds?.length) {
    for (const id of extraLocalNodeIds) {
      if (normalizeNodeRef(id) === target) return true;
    }
  }
  return false;
}

/**
 * Checks whether a node configuration + optional status matches a target ref
 * (prioritizing `status.machineId`, with backward-compatible fallback to `node.nodeId`).
 */
export function matchesNodeIdentity(
  node: NodeIdentityConfig,
  status: NodeIdentityStatus | undefined,
  ref: string | null | undefined,
): boolean {
  const target = normalizeNodeRef(ref);
  if (!target) return false;
  const statusMachineId = normalizeNodeRef(status?.machineId);
  if (statusMachineId && statusMachineId === target) return true;
  return normalizeNodeRef(node.nodeId) === target;
}

/**
 * Resolves a node status entry by identity (`machineId` first, then `nodeId`).
 */
export function findNodeStatusByIdentity<TStatus extends NodeIdentityStatus>(
  statuses: readonly TStatus[],
  ref: string | null | undefined,
): TStatus | undefined {
  const target = normalizeNodeRef(ref);
  if (!target) return undefined;
  const byMachine = statuses.find((s) => normalizeNodeRef(s.machineId) === target);
  if (byMachine) return byMachine;
  return statuses.find((s) => normalizeNodeRef(s.nodeId) === target);
}

/**
 * Resolves a peer node configuration + optional status by identity reference.
 * Priority: `status.machineId === ref` first, then `node.nodeId === ref`.
 * Never matches by mutable `label`.
 */
export function resolvePeerNodeByIdentity<
  TNode extends NodeIdentityConfig,
  TStatus extends NodeIdentityStatus,
>(
  nodes: readonly TNode[],
  statuses: readonly TStatus[],
  ref: string | null | undefined,
): { node: TNode; status?: TStatus; matchedBy: "machineId" | "nodeId" } | undefined {
  const target = normalizeNodeRef(ref);
  if (!target) return undefined;
  const statusByNodeId = new Map<string, TStatus>();
  for (const status of statuses) {
    const key = normalizeNodeRef(status.nodeId);
    if (key) statusByNodeId.set(key, status);
  }
  const byMachineStatus = statuses.find((s) => normalizeNodeRef(s.machineId) === target);
  if (byMachineStatus) {
    const node = nodes.find((n) => normalizeNodeRef(n.nodeId) === normalizeNodeRef(byMachineStatus.nodeId));
    if (node) return { node, status: byMachineStatus, matchedBy: "machineId" };
  }
  const byNodeId = nodes.find((n) => normalizeNodeRef(n.nodeId) === target);
  if (byNodeId) {
    return {
      node: byNodeId,
      status: statusByNodeId.get(normalizeNodeRef(byNodeId.nodeId)),
      matchedBy: "nodeId",
    };
  }
  return undefined;
}
