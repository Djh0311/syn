import { z } from "zod";
import * as P from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import { CAPABILITY_SUMMARIES, formatCapabilitySummary } from "../shared/capabilitySummaries";
import { RemoteHttpError, type RemoteKernelClient } from "../shared/remoteClient";

export interface RemoteNodeDescriptor {
  nodeId: string;
  label?: string;
  isLocal?: boolean;
  online?: boolean;
  reachable?: boolean;
  hostname?: string;
  machineId?: string;
}

export interface RemoteCatalogFetchResult {
  status: P.CapabilityCatalogRemoteNodeStatus;
  items: P.CapabilityCatalogEntry[];
  warnings?: string[];
}

export interface FetchRemoteNodeCatalogOptions {
  nodeId: string;
  nodeLabel?: string;
  fallbackMachine: string;
  localMachineId?: string;
  skipExternalMcp?: boolean;
  client: RemoteKernelClient;
  signal: AbortSignal;
}

export interface MergeRemoteCatalogOptions {
  nodes: readonly RemoteNodeDescriptor[];
  localMachineId?: string;
  timeoutMs: number;
  fetchRemoteCatalog?: (nodeId: string, signal: AbortSignal) => Promise<RemoteCatalogFetchResult>;
  fetchRemoteCapabilities?: (nodeId: string, signal: AbortSignal) => Promise<P.CapabilityDescriptor[]>;
}

export interface MergeRemoteCatalogResult {
  items: P.CapabilityCatalogEntry[];
  remoteNodesQueried: string[];
  remoteNodeStatuses: P.CapabilityCatalogRemoteNodeStatus[];
  incomplete: boolean;
  warnings: string[];
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Remote node timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isLegacyCatalogUnsupportedError(error: unknown): boolean {
  if (error instanceof RemoteHttpError) {
    return error.status === 404 || error.status === 405 || error.status === 501;
  }
  return error instanceof z.ZodError;
}

function formatRemoteErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw).split(/\r?\n/, 1)[0].slice(0, 120);
}

function mergeTags(existing: readonly string[] | undefined, extra: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...(existing ?? []), ...extra]) {
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

const LEGACY_INVOKE_CAPABILITY_ALIASES: Record<string, string> = {
  "toolbox.run": "run_tool",
  "toolbox.start": "start_tool",
};

function normalizeLegacyInvokeCapabilityId(capabilityId: string): string {
  return LEGACY_INVOKE_CAPABILITY_ALIASES[capabilityId] ?? capabilityId;
}

function normalizeRemoteEntry(
  entry: P.CapabilityCatalogEntry,
  nodeId: string,
  remoteMachine: string,
  remoteMachineId: string,
): P.CapabilityCatalogEntry {
  const idPrefix = `remote:${nodeId}:`;
  return {
    ...entry,
    id: entry.id.startsWith(idPrefix) ? entry.id : `${idPrefix}${entry.id}`,
    invokeCapabilityId: normalizeLegacyInvokeCapabilityId(entry.invokeCapabilityId),
    node: nodeId,
    machine: entry.machine || remoteMachine,
    machineId: entry.machineId || remoteMachineId,
    source: entry.source || `remote:${nodeId}`,
    tags: mergeTags(entry.tags, ["remote", nodeId]),
  };
}

function mapLegacyToolEntry(
  tool: P.ToolRecord,
  nodeId: string,
  remoteMachine: string,
  remoteMachineId: string,
): P.CapabilityCatalogEntry {
  return {
    id: `remote:${nodeId}:tool:${tool.toolId}`,
    invokeCapabilityId: tool.kind === "daemon" ? "start_tool" : "run_tool",
    presetArgs: { toolId: tool.toolId },
    node: nodeId,
    machine: remoteMachine,
    machineId: remoteMachineId,
    ...(tool.projectId ? { projectId: tool.projectId } : {}),
    toolKey: tool.toolId,
    kind: "tool",
    moduleId: "toolbox",
    title: tool.name,
    description: tool.purpose
      ? `${tool.purpose}（${tool.kind} · ${tool.status}）`
      : `${tool.kind} 工具（${tool.status}）`,
    mutating: true,
    permission: "normal",
    available: true,
    callable: true,
    source: "toolbox",
    tags: ["remote", nodeId, "tool", tool.kind, tool.status],
  };
}

function mapLegacyCapabilityEntry(
  cap: P.CapabilityDescriptor,
  nodeId: string,
  remoteMachine: string,
  remoteMachineId?: string,
): P.CapabilityCatalogEntry {
  const rawDesc = cap.description && cap.description !== cap.id ? cap.description : CAPABILITY_SUMMARIES[cap.id];
  return {
    id: `remote:${nodeId}:${cap.id}`,
    invokeCapabilityId: normalizeLegacyInvokeCapabilityId(cap.id),
    node: nodeId,
    machine: cap.machine ?? remoteMachine,
    ...(remoteMachineId ? { machineId: remoteMachineId } : {}),
    kind: "capability",
    moduleId: cap.moduleId,
    title: cap.title,
    description: formatCapabilitySummary(rawDesc, cap.title || cap.id),
    mutating: cap.mutating,
    permission: cap.permission,
    ...(cap.gavelCategory ? { gavelCategory: cap.gavelCategory } : {}),
    ...(cap.redlineReason ? { redlineReason: cap.redlineReason } : {}),
    available: true,
    callable: true,
    source: `remote:${nodeId}`,
    tags: ["remote", nodeId, cap.moduleId],
  };
}

/**
 * Fetch a single paired node's local capability catalog with identity verification,
 * anti-recursion (`includeRemoteNodes: false`), and graceful fallback for older nodes.
 */
export async function fetchRemoteNodeCatalog(
  opts: FetchRemoteNodeCatalogOptions,
): Promise<RemoteCatalogFetchResult> {
  const { nodeId, nodeLabel, fallbackMachine, localMachineId, skipExternalMcp, client, signal } = opts;
  const label = nodeLabel || nodeId;
  const health = await client.health(signal);
  const remoteMachineId = health.machine.machineId;
  const remoteMachine = health.machine.hostname || fallbackMachine || nodeId;

  if (localMachineId && remoteMachineId === localMachineId) {
    const reason = `远程节点 ${label} 与本机 machineId 相同（${remoteMachineId}），已拒绝递归自环拉取`;
    return {
      status: {
        nodeId,
        machineId: remoteMachineId,
        complete: false,
        degraded: "self_loop",
        reason,
      },
      items: [],
      warnings: [`${reason}。`],
    };
  }

  try {
    const remoteCatalog = await client.listCapabilityCatalog(
      { includeRemoteNodes: false, skipExternalMcp: skipExternalMcp ?? true },
      signal,
    );
    const catalogMachine = remoteCatalog.localMachine || remoteMachine;
    const items = remoteCatalog.items
      .filter((entry) => entry.id !== "issue_token" && entry.invokeCapabilityId !== "issue_token")
      .map((entry) => normalizeRemoteEntry(entry, nodeId, catalogMachine, remoteMachineId));
    const complete = remoteCatalog.incomplete !== true;
    return {
      status: {
        nodeId,
        machineId: remoteMachineId,
        complete,
        ...(!complete ? { reason: "远端节点返回的目录不完整" } : {}),
      },
      items,
      ...(remoteCatalog.warnings?.length ? { warnings: remoteCatalog.warnings } : {}),
    };
  } catch (error) {
    if (signal.aborted || !isLegacyCatalogUnsupportedError(error)) {
      throw error;
    }
  }

  const [toolsRes, capsRes] = await Promise.allSettled([
    client.listTools(signal),
    client.listCapabilities(signal),
  ]);
  if (toolsRes.status === "rejected" && capsRes.status === "rejected") {
    throw toolsRes.reason;
  }

  const degradedItems: P.CapabilityCatalogEntry[] = [];
  if (toolsRes.status === "fulfilled") {
    for (const tool of toolsRes.value) {
      degradedItems.push(mapLegacyToolEntry(tool, nodeId, remoteMachine, remoteMachineId));
    }
  }
  if (capsRes.status === "fulfilled") {
    for (const cap of capsRes.value) {
      if (cap.id === "issue_token") continue;
      degradedItems.push(mapLegacyCapabilityEntry(cap, nodeId, remoteMachine, remoteMachineId));
    }
  }

  const reason = `远程节点 ${label} 不支持完整能力目录接口，已降级拉取工具箱与能力列表（目录不完整）`;
  return {
    status: {
      nodeId,
      machineId: remoteMachineId,
      complete: false,
      degraded: "legacy_list_tools",
      reason,
    },
    items: degradedItems,
    warnings: [`${reason}。`],
  };
}

/**
 * Fan out remote capability catalog fetches across paired non-local nodes with per-node
 * short timeouts, legacy `fetchRemoteCapabilities` compatibility, and explicit completeness status.
 */
export async function mergeRemoteCatalogNodes(
  opts: MergeRemoteCatalogOptions,
): Promise<MergeRemoteCatalogResult> {
  const { nodes, localMachineId, timeoutMs, fetchRemoteCatalog, fetchRemoteCapabilities } = opts;
  const items: P.CapabilityCatalogEntry[] = [];
  const warnings: string[] = [];
  const remoteNodeStatuses: P.CapabilityCatalogRemoteNodeStatus[] = [];
  let incomplete = false;

  const remoteTargets = nodes.filter((n) => !n.isLocal);
  const onlineTargets: RemoteNodeDescriptor[] = [];

  for (const node of remoteTargets) {
    const label = node.label || node.nodeId;
    if (node.online === false || node.reachable === false) {
      warnings.push(`远程节点 ${label} 当前离线，已跳过能力目录拉取。`);
      remoteNodeStatuses.push({
        nodeId: node.nodeId,
        ...(node.machineId ? { machineId: node.machineId } : {}),
        complete: false,
        degraded: "offline",
        reason: "远程节点离线或不可达",
      });
      incomplete = true;
      continue;
    }
    if (!fetchRemoteCatalog && localMachineId && node.machineId && node.machineId === localMachineId) {
      const reason = `远程节点 ${label} 与本机 machineId 相同（${localMachineId}），已拒绝递归自环拉取`;
      warnings.push(`${reason}。`);
      remoteNodeStatuses.push({
        nodeId: node.nodeId,
        machineId: node.machineId,
        complete: false,
        degraded: "self_loop",
        reason,
      });
      incomplete = true;
      continue;
    }
    onlineTargets.push(node);
  }

  const remoteNodesQueried = onlineTargets.map((n) => n.nodeId);
  const results = await Promise.allSettled(
    onlineTargets.map(async (node) => {
      const controller = new AbortController();
      if (fetchRemoteCatalog) {
        const fetched = await withTimeout(fetchRemoteCatalog(node.nodeId, controller.signal), timeoutMs, controller);
        return { mode: "catalog" as const, node, fetched, aborted: controller.signal.aborted };
      }
      const caps = await withTimeout(fetchRemoteCapabilities!(node.nodeId, controller.signal), timeoutMs, controller);
      return { mode: "legacy_caps" as const, node, caps, aborted: controller.signal.aborted };
    }),
  );

  for (let i = 0; i < results.length; i++) {
    const res = results[i]!;
    const node = onlineTargets[i]!;
    const label = node.label || node.nodeId;
    if (res.status === "rejected") {
      const reason = formatRemoteErrorReason(res.reason);
      const isTimeout = /timed?\s*out|abort/i.test(reason) || (res.reason instanceof Error && /Abort|Timeout/.test(res.reason.name));
      warnings.push(`远程节点 ${label} 能力目录拉取失败或超时（${reason || "timeout"}）。`);
      remoteNodeStatuses.push({
        nodeId: node.nodeId,
        ...(node.machineId ? { machineId: node.machineId } : {}),
        complete: false,
        degraded: isTimeout ? "timeout" : "error",
        reason: reason || "timeout",
      });
      incomplete = true;
      continue;
    }

    if (res.value.mode === "catalog") {
      const { fetched } = res.value;
      for (const entry of fetched.items) {
        if (entry.id === "issue_token" || entry.invokeCapabilityId === "issue_token") continue;
        const normalizedInvokeId = normalizeLegacyInvokeCapabilityId(entry.invokeCapabilityId);
        items.push(
          normalizedInvokeId === entry.invokeCapabilityId
            ? entry
            : { ...entry, invokeCapabilityId: normalizedInvokeId },
        );
      }
      remoteNodeStatuses.push(fetched.status);
      if (!fetched.status.complete) incomplete = true;
      if (fetched.warnings?.length) warnings.push(...fetched.warnings);
      continue;
    }

    const remoteMachine = node.hostname ?? node.label ?? node.nodeId;
    for (const cap of res.value.caps) {
      if (cap.id === "issue_token") continue;
      items.push(mapLegacyCapabilityEntry(cap, node.nodeId, remoteMachine, node.machineId));
    }
    remoteNodeStatuses.push({
      nodeId: node.nodeId,
      ...(node.machineId ? { machineId: node.machineId } : {}),
      complete: true,
    });
  }

  return {
    items,
    remoteNodesQueried,
    remoteNodeStatuses,
    incomplete,
    warnings,
  };
}
