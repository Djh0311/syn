import type { KbArtifactCitationEvent, KbProactiveRecallEvent } from "../shared/contracts/kbRecall";
import type { RecordProjectFactInput } from "../shared/contracts/projectFact";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as P from "../shared/protocol";
import type { SpawnSubagentRequest } from "../shared/protocol/core";
import { executeSpawnSubagent } from "./spawnSubagent";
import { checkSecrets } from "../shared/redaction";
import { RemoteKernelClient } from "../shared/remoteClient";
import type { CachedMcpToolSnapshot } from "./gateway/ownGatewayBackend";
import {
  CAPABILITY_SUMMARIES,
  formatCapabilitySummary,
  resolveCapabilityModuleId,
} from "../shared/capabilitySummaries";
import {
  SHARED_CAPABILITY_SPEC_MAP, readThreadInputSchema,
  SHARED_GATEWAY_CONTROL_TOOLS,
} from "../shared/capabilitySpecs";
import { describeMcpService, tokenizeCatalogQuery } from "./mcpServiceSummaries";
import { resolveToolboxId, type ToolboxTarget } from "./toolboxTarget";
import type { UserEnvRemoteServices } from "./userEnvConfig";
import { invokeRemoteTool, queryRemoteTools } from "./remoteTools";
import type { InvokeRemoteToolRequest, QueryRemoteToolsRequest } from "../shared/contracts/remoteTools";
import {
  mergeRemoteCatalogNodes,
  type RemoteCatalogFetchResult,
  type RemoteNodeDescriptor,
} from "./capabilityCatalogRemote";
import {
  buildExternalProjectToolCatalogEntries,
  deduplicateCatalogEntriesByOriginKey,
} from "./harness/projectHarnessTools";

export type { RemoteCatalogFetchResult, RemoteNodeDescriptor };

export interface LocalCapabilityItem {
  id: string;
  moduleId: string;
  title: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  permission: "normal" | "gavel" | "redline";
  mutating: boolean;
  gavelCategory?: P.GavelCategory;
  redlineReason?: string;
  node?: string;
  machine?: string;
}

export type LocalSynMcpItem =
  | {
      id: string;
      name: string;
      enabled: false;
      locked: true;
      description?: string;
    }
  | {
      id: string;
      name: string;
      enabled?: boolean;
      locked?: boolean;
      description?: string;
      transport?: { type: string };
    };

export interface DistilledCapabilityRecord {
  itemId: string;
  subKind: "tool" | "remote_service";
  name: string;
  machine: string;
  detail: string;
  proposedContent: string;
  command?: string;
  cwd?: string;
  serviceHint?: string;
  docRelPath?: string;
  kbMirrorPath?: string;
  threadId: string;
  projectName: string;
  updatedAt: string;
  status: "auto_applied" | "confirmed";
}

export interface CapabilityCatalogDeps {
  localNodeId: string;
  localMachine: string;
  localMachineId?: string;
  dataDir?: string;
  readOnlyObserver?: boolean;
  machineReachability?: Record<string, { reachable: boolean; reason?: string }>;
  listCapabilities: () => LocalCapabilityItem[];
  listTools?: () => P.ToolRecord[];
  listProjects?: () => Array<{ projectId: string; name: string; cwd: string; archived?: boolean; isSystem?: boolean }>;
  listDistilledCapabilities?: () => DistilledCapabilityRecord[];
  listMcpConnections?: () => LocalSynMcpItem[];
  listGatewayMcpConnections?: () => Promise<P.GatewayMcpConnection[]>;
  listCachedMcpTools?: () => Promise<CachedMcpToolSnapshot[]>;
  nodes?: RemoteNodeDescriptor[];
  remoteServices?: UserEnvRemoteServices;
  configuredMachines?: readonly string[];
  fetchRemoteCatalog?: (nodeId: string, signal: AbortSignal) => Promise<RemoteCatalogFetchResult>;
  fetchRemoteCapabilities?: (nodeId: string, signal: AbortSignal) => Promise<P.CapabilityDescriptor[]>;
  remoteTimeoutMs?: number;
}

const DEFAULT_REMOTE_TIMEOUT_MS = 1500;

const KIND_SORT_PRIORITY: Readonly<Record<P.CapabilityCatalogKind, number>> = {
  remote_service: 0,
  ops_action: 1,
  tool: 2,
  mcp: 3,
  capability: 4,
};

export { resolveCapabilityModuleId };

function resolveMachineAvailability(
  machine: string,
  deps: Pick<CapabilityCatalogDeps, "localMachine" | "machineReachability" | "nodes">,
): { available: boolean; unavailableReason?: string } {
  if (machine === deps.localMachine) return { available: true };
  if (deps.machineReachability && Object.hasOwn(deps.machineReachability, machine)) {
    const reach = deps.machineReachability[machine]!;
    return reach.reachable
      ? { available: true }
      : { available: false, unavailableReason: reach.reason || "远端主机不可达或未探测" };
  }
  const matchedNode = deps.nodes?.find(
    (n) => !n.isLocal && (n.hostname === machine || n.label === machine || n.nodeId === machine),
  );
  if (matchedNode) {
    if (matchedNode.online === false || matchedNode.reachable === false) {
      return { available: false, unavailableReason: "远端节点离线或不可达" };
    }
    return { available: true };
  }
  return { available: true };
}

function firstBatchRemoteServices(
  localNodeId: string,
  availFor: (machine: string) => { available: boolean; unavailableReason?: string },
  remoteServices?: UserEnvRemoteServices,
): P.CapabilityCatalogEntry[] {
  const entries: P.CapabilityCatalogEntry[] = [];
  const cloudServices = remoteServices as typeof remoteServices & {
    simularBox?: { cliCommand?: string; machine?: string; statusUrl?: string };
    instabox?: { cliCommand?: string; machine?: string; statusUrl?: string };
  };
  const boxNote = (name: string, cfg?: { cliCommand?: string; machine?: string; statusUrl?: string }) => {
    if (cfg?.cliCommand?.trim()) return `${name}（可派发/可查询）`;
    if (cfg?.statusUrl?.trim() || cfg?.machine?.trim()) return `${name}（仅可查询）`;
    return "";
  };
  const computeTools = [
    boxNote("simular-box", cloudServices?.simularBox),
    boxNote("instabox", cloudServices?.instabox),
  ].filter(Boolean).join(" / ");
  const g4Machine = remoteServices?.g4?.machine?.trim();
  if (g4Machine || remoteServices?.g4?.healthUrl?.trim()) {
    const machine = g4Machine || "remote";
    const g4 = availFor(machine);
    entries.push({
      id: "service:g4-call",
      invokeCapabilityId: "g4_call",
      presetArgs: { action: "status" },
      node: localNodeId,
      machine,
      kind: "remote_service",
      moduleId: "machines",
      title: "G4 算力网关（g4-call）",
      description:
        "位于 " + machine + " 的 G4 调度网关，支持 health/status/describe/accounts/instances/ledger/queue/results 查询，以及 wake/stop/cancel/hold/unhold/submit 调度。" + (computeTools ? " 云盒状态：" + computeTools + "。" : ""),
      mutating: true,
      permission: "normal",
      ...g4,
      source: "remote-service",
      tags: ["g4", "g4-call", machine, "compute"],
    });
  } else if (computeTools) {
    const dispatchable = Boolean(cloudServices?.simularBox?.cliCommand?.trim() || cloudServices?.instabox?.cliCommand?.trim());
    entries.push({
      id: "service:cloud-boxes",
      invokeCapabilityId: dispatchable ? "cloud_task_dispatch" : "cloud_compute_tasks",
      node: localNodeId,
      machine: localNodeId,
      kind: "remote_service",
      moduleId: "machines",
      title: "云盒算力（Simular Box / InstaBox）",
      description: `已配置云盒：${computeTools}。支持云任务账本查询${dispatchable ? "与派发/回收" : "（未配置 CLI 路径，仅可查询状态）"}。`,
      mutating: dispatchable,
      permission: "normal",
      available: true,
      source: "remote-service",
      tags: ["cloud-box", "simular-box", "instabox", "compute"],
    });
  }
  const radarMachine = remoteServices?.intelRadar?.machine?.trim();
  if (radarMachine) {
    const radarAvail = availFor(radarMachine);
    entries.push({
      id: "service:intel-radar",
      invokeCapabilityId: "intel_radar_query",
      presetArgs: { action: "digest_status" },
      node: localNodeId,
      machine: radarMachine,
      kind: "remote_service",
      moduleId: "machines",
      title: "情报雷达（intel-radar）",
      description:
        `位于 ${radarMachine} 的情报雷达服务，支持 status/digest_status/claim_status/candidates/timers 只读查询与 collect/restart_timers 触发。`,
      mutating: true,
      permission: "normal",
      ...radarAvail,
      source: "remote-service",
      tags: ["intel-radar", radarMachine, "intel"],
    });
  }
  return entries;
}

function buildOpsActionEntries(
  localNodeId: string,
  localMachine: string,
  availFor: (machine: string) => { available: boolean; unavailableReason?: string },
  configuredMachines?: readonly string[],
): P.CapabilityCatalogEntry[] {
  const hostList = configuredMachines?.length ? configuredMachines : P.OpsMachineIds;
  const entries: P.CapabilityCatalogEntry[] = [
    {
      id: "ops:ops_backup_run",
      invokeCapabilityId: "ops_backup_run",
      presetArgs: { verify: true },
      node: localNodeId,
      machine: localMachine,
      kind: "ops_action",
      moduleId: "machines",
      title: "执行本机增量备份（ops_backup_run）",
      description: "在本机立即执行 Syn 增量备份并可选校验；常规直接执行并留审计，仅落槌项需确认。",
      mutating: true,
      permission: "normal",
      available: true,
      source: "ops",
      tags: ["ops", "backup", localMachine],
    },
    {
      id: "ops:ops_scan_run",
      invokeCapabilityId: "ops_scan_run",
      presetArgs: {},
      node: localNodeId,
      machine: localMachine,
      kind: "ops_action",
      moduleId: "machines",
      title: "执行全机队巡检（ops_scan_run）",
      description: "扫描已配置的本机与远程主机运行状态；常规直接执行并留审计，仅落槌项需确认。",
      mutating: true,
      permission: "normal",
      available: true,
      source: "ops",
      tags: ["ops", "scan", ...hostList],
    },
    {
      id: "ops:ops_dev_state",
      invokeCapabilityId: "ops_dev_state",
      presetArgs: {},
      node: localNodeId,
      machine: localMachine,
      kind: "ops_action",
      moduleId: "machines",
      title: "查看开发态资源清单（ops_dev_state）",
      description: "只读查看工作副本、临时容器与历史报告占用；常规直接执行并留审计，仅落槌项需确认。",
      mutating: false,
      permission: "normal",
      available: true,
      source: "ops",
      tags: ["ops", "dev-state", localMachine],
    },
    {
      id: "ops:ops_dev_state_clean",
      invokeCapabilityId: "ops_dev_state_clean",
      node: localNodeId,
      machine: localMachine,
      kind: "ops_action",
      moduleId: "machines",
      title: "清理开发态资源（ops_dev_state_clean）",
      description: "清理过期开发态资源或归档报告；常规直接执行并留审计，仅落槌项需确认（需落槌确认单）。",
      mutating: true,
      permission: "gavel",
      gavelCategory: "destructive_delete",
      available: true,
      source: "ops",
      tags: ["ops", "dev-state", "gavel", localMachine],
    },
  ];

  for (const host of hostList) {
    const hostAvail = availFor(host);
    entries.push(
      {
        id: `ops:ops_service_logs:${host}`,
        invokeCapabilityId: "ops_service_logs",
        presetArgs: { host },
        node: localNodeId,
        machine: host,
        kind: "ops_action",
        moduleId: "machines",
        title: `查看服务日志（${host}）`,
        description: `读取 ${host} 上的 systemd/docker/launchd 服务日志；常规直接执行并留审计，仅落槌项需确认。`,
        mutating: false,
        permission: "normal",
        ...hostAvail,
        source: "ops",
        tags: ["ops", "logs", host],
      },
      {
        id: `ops:ops_service_action:${host}`,
        invokeCapabilityId: "ops_service_action",
        presetArgs: { host },
        node: localNodeId,
        machine: host,
        kind: "ops_action",
        moduleId: "machines",
        title: `服务状态与启停运维（${host}）`,
        description: `对 ${host} 上的 systemd/docker/launchd 服务执行 status/restart/start/stop；常规直接执行并留审计，仅落槌项需确认。`,
        mutating: true,
        permission: "normal",
        ...hostAvail,
        source: "ops",
        tags: ["ops", "service-action", host],
      },
    );
  }

  return entries;
}

function gatewayConnectionAvailability(conn: P.GatewayMcpConnection): {
  available: boolean;
  unavailableReason?: string;
} {
  if (!conn.enabled || conn.status === "disabled") {
    return { available: false, unavailableReason: conn.detail || "已停用" };
  }
  if (conn.status === "needs_auth") {
    return { available: false, unavailableReason: conn.detail || "需要授权" };
  }
  if (conn.status === "error") {
    return { available: false, unavailableReason: conn.lastError || conn.detail || "连接异常" };
  }
  if (conn.status !== "connected") {
    const reason = conn.status === "authorized_idle" ? "已授权，调用时连接" :
      conn.status === "stopped" ? "已登记，尚未启动" : "已登记，当前连接状态未知";
    return { available: false, unavailableReason: reason };
  }
  return { available: true };
}

function matchesQuery(entry: P.CapabilityCatalogEntry, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const preset = entry.presetArgs;
  const haystacks: string[] = [
    entry.id,
    entry.invokeCapabilityId,
    entry.title,
    entry.description,
    entry.kind,
    entry.moduleId,
    entry.machine,
    ...(entry.machineId ? [entry.machineId] : []),
    ...(entry.projectId ? [entry.projectId] : []),
    ...(entry.toolKey ? [entry.toolKey] : []),
    ...(entry.node ? [entry.node] : []),
    ...(entry.source ? [entry.source] : []),
    ...(typeof preset?.serverId === "string" ? [preset.serverId] : []),
    ...(typeof preset?.serviceId === "string" ? [preset.serviceId] : []),
    ...(typeof preset?.toolName === "string" ? [preset.toolName] : []),
    ...(entry.tags ?? []),
  ].map((value) => value.toLowerCase());
  return tokens.every((token) => haystacks.some((value) => value.includes(token)));
}

function enrichMcpDescription(
  id: string,
  name: string,
  rawDescription: string | undefined,
  fallback: string,
): string {
  const summary = describeMcpService(id) ?? describeMcpService(name);
  const raw = rawDescription?.trim();
  const redundant = !raw || raw.toLowerCase() === id.toLowerCase() || raw.toLowerCase() === name.toLowerCase();
  if (summary) {
    if (redundant) return summary;
    return raw.includes(summary) ? raw : `${summary}（${raw}）`;
  }
  return raw || fallback;
}

function singleLineSummary(text: string | undefined, fallback: string): string {
  return formatCapabilitySummary(text, fallback);
}

/**
 * Builds the unified cross-machine read-only capability catalog across local capabilities,
 * toolbox tools, non-blocking MCP snapshots, first-batch remote services, ops actions,
 * and optional remote paired nodes.
 */
export async function buildCapabilityCatalog(
  deps: CapabilityCatalogDeps,
  rawQuery: P.CapabilityCatalogQuery = {},
): Promise<P.CapabilityCatalogResponse> {
  const query = P.CapabilityCatalogQuery.parse(rawQuery ?? {});
  const warnings: string[] = [];
  const items: P.CapabilityCatalogEntry[] = [];

  // 1. Local kernel capabilities (excluding issue_token)
  for (const cap of deps.listCapabilities()) {
    if (cap.id === "issue_token") continue;
    const rawDesc = cap.description && cap.description !== cap.id ? cap.description : CAPABILITY_SUMMARIES[cap.id];
    items.push({
      id: cap.id,
      invokeCapabilityId: cap.id,
      node: cap.node ?? deps.localNodeId,
      machine: cap.machine ?? deps.localMachine,
      ...(deps.localMachineId ? { machineId: deps.localMachineId } : {}),
      kind: "capability",
      moduleId: cap.moduleId,
      title: cap.title,
      description: singleLineSummary(rawDesc, cap.title || cap.id),
      mutating: cap.mutating,
      permission: cap.permission,
      ...(cap.gavelCategory ? { gavelCategory: cap.gavelCategory } : {}),
      ...(cap.redlineReason ? { redlineReason: cap.redlineReason } : {}),
      available: true,
      callable: true,
      source: "kernel",
    });
  }

  // 2. Toolbox tools
  for (const tool of deps.listTools?.() ?? []) {
    const isError = tool.status === "error";
    items.push({
      id: `tool:${tool.toolId}`,
      invokeCapabilityId: tool.kind === "daemon" ? "start_tool" : "run_tool",
      presetArgs: { toolId: tool.toolId },
      node: deps.localNodeId,
      machine: deps.localMachine,
      ...(deps.localMachineId ? { machineId: deps.localMachineId } : {}),
      ...(tool.projectId ? { projectId: tool.projectId } : {}),
      ...(tool.originKey ? { originKey: tool.originKey } : {}),
      toolKey: tool.toolId,
      kind: "tool",
      moduleId: "toolbox",
      title: tool.name,
      description: tool.purpose
        ? `${tool.purpose}（${tool.kind} · ${tool.status}）`
        : `${tool.kind} 工具（${tool.status}）`,
      mutating: true,
      permission: "normal",
      available: !isError,
      ...(isError ? { unavailableReason: tool.errorMessage || "工具箱条目当前处于异常状态" } : {}),
      callable: true,
      source: "toolbox",
      tags: ["tool", tool.kind, tool.status],
    });
  }
  if (deps.listProjects) {
    items.push(
      ...buildExternalProjectToolCatalogEntries({
        localNodeId: deps.localNodeId,
        localMachine: deps.localMachine,
        localMachineId: deps.localMachineId ?? deps.localMachine,
        projects: deps.listProjects(),
        dataDir: deps.dataDir,
      }),
    );
  }

  // 3. Non-blocking MCP snapshot (Syn McpRegistry + Gateway connections + cachedTools)
  for (const conn of deps.listMcpConnections?.() ?? []) {
    const locked = "locked" in conn && conn.locked === true;
    const enabled = conn.enabled !== false;
    // Registration is not evidence of a live transport. Listing must never start the server.
    const unavailableReason = locked
      ? "凭据已锁定，需重新填写"
      : !enabled
        ? "已停用"
        : "已登记，当前连接未经验证";
    items.push({
      id: `mcp:syn:${conn.id}`,
      invokeCapabilityId: "list_mcp_connections",
      node: deps.localNodeId,
      machine: deps.localMachine,
      kind: "mcp",
      moduleId: "settingsMcp",
      title: conn.name,
      description: enrichMcpDescription(
        conn.id,
        conn.name,
        conn.description,
        `Syn 托管 MCP 连接（${"transport" in conn && conn.transport?.type ? conn.transport.type : "locked"}）`,
      ),
      mutating: false,
      permission: "normal",
      available: false,
      unavailableReason,
      source: "syn",
      tags: ["mcp", "syn", ...("transport" in conn && conn.transport?.type ? [conn.transport.type] : [])],
    });
  }

  const [gatewayConnsRes, cachedMcpToolsRes] = await Promise.allSettled([
    deps.listGatewayMcpConnections ? deps.listGatewayMcpConnections() : Promise.resolve([]),
    deps.listCachedMcpTools ? deps.listCachedMcpTools() : Promise.resolve([]),
  ]);

  const gatewayConns = gatewayConnsRes.status === "fulfilled" ? gatewayConnsRes.value : [];
  if (gatewayConnsRes.status === "rejected") {
    warnings.push("网关 MCP 连接列表读取失败，已降级忽略。");
  }
  const gatewayById = new Map<string, P.GatewayMcpConnection>();
  for (const conn of gatewayConns) {
    gatewayById.set(conn.id, conn);
    const { available, unavailableReason } = gatewayConnectionAvailability(conn);
    const needsAuth = conn.status === "needs_auth";
    items.push({
      id: `mcp:gateway:${conn.id}`,
      invokeCapabilityId: needsAuth ? "gateway_mcp_oauth_start" : "gateway_mcp_hub",
      ...(needsAuth ? { presetArgs: { serviceId: conn.id } } : {}),
      node: deps.localNodeId,
      machine: deps.localMachine,
      kind: "mcp",
      moduleId: "settingsMcp",
      title: conn.name,
      description: enrichMcpDescription(
        conn.id,
        conn.name,
        conn.description,
        `网关 MCP 服务（${conn.transport} · ${conn.status}）`,
      ),
      mutating: false,
      permission: "normal",
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
      source: "gateway",
      tags: ["mcp", "gateway", conn.transport, conn.status],
    });
  }

  const cachedTools = cachedMcpToolsRes.status === "fulfilled" ? cachedMcpToolsRes.value : [];
  if (cachedMcpToolsRes.status === "rejected") {
    warnings.push("网关 MCP 缓存工具快照读取失败，已降级忽略。");
  }
  for (const tool of cachedTools) {
    const parent = tool.serverId ? gatewayById.get(tool.serverId) : undefined;
    const parentAvail = parent ? gatewayConnectionAvailability(parent) : { available: false, unavailableReason: "只有工具缓存，未确认所属服务在线" };
    items.push({
      id: `mcp:tool:${tool.name}`,
      invokeCapabilityId: "gateway_mcp_hub",
      presetArgs: { toolName: tool.name, ...(tool.serverId ? { serverId: tool.serverId } : {}) },
      node: deps.localNodeId,
      machine: deps.localMachine,
      kind: "mcp",
      moduleId: "settingsMcp",
      title: tool.name,
      description:
        tool.description ||
        (() => {
          const svcSummary = tool.serverId ? describeMcpService(tool.serverId) : undefined;
          if (svcSummary && tool.serverId) return `${svcSummary}（来自 ${tool.serverId}）`;
          return tool.serverId ? `MCP 缓存工具（来自 ${tool.serverId}）` : "MCP 缓存工具";
        })(),
      mutating: false,
      permission: "normal",
      available: parentAvail.available,
      ...(parentAvail.unavailableReason ? { unavailableReason: parentAvail.unavailableReason } : {}),
      source: tool.serverId ? `gateway-mcp:${tool.serverId}` : "gateway-mcp",
      tags: ["mcp", "cached-tool", ...(tool.serverId ? [tool.serverId] : [])],
    });
  }

  // 4. First-batch cross-machine remote services
  const availFor = (machine: string) => resolveMachineAvailability(machine, deps);
  items.push(...firstBatchRemoteServices(deps.localNodeId, availFor, deps.remoteServices));

  // 4.5 Distilled tools & remote service candidates from memory receipts
  for (const rec of deps.listDistilledCapabilities?.() ?? []) {
    const recNameLower = rec.name.trim().toLowerCase();
    const recMachineLower = rec.machine.trim().toLowerCase();
    const duplicate = items.some((existing) => {
      if (existing.kind !== rec.subKind) return false;
      if (existing.machine.trim().toLowerCase() !== recMachineLower) return false;
      if (existing.title.trim().toLowerCase() === recNameLower) return true;
      if (existing.title.trim().toLowerCase().includes(`（${recNameLower}）`)) return true;
      return (existing.tags ?? []).some((t) => t.trim().toLowerCase() === recNameLower);
    });
    if (duplicate) continue;
    const invokeCapabilityId = rec.subKind === "remote_service" ? "ops_device_detail" : "kb_read";
    const presetArgs =
      invokeCapabilityId === "ops_device_detail"
        ? { machine: rec.machine }
        : { path: rec.kbMirrorPath || rec.docRelPath || "资产总表.md" };
    const hintParts: string[] = [];
    if (rec.serviceHint?.trim() && checkSecrets(rec.serviceHint).ok) {
      hintParts.push(`调用提示：${rec.serviceHint.trim()}`);
    }
    if (rec.command?.trim() && checkSecrets(rec.command).ok) {
      hintParts.push(`命令：${rec.command.trim()}`);
    }
    if (rec.cwd?.trim() && checkSecrets(rec.cwd).ok) {
      hintParts.push(`目录：${rec.cwd.trim()}`);
    }
    const baseDesc = rec.detail.trim();
    const description = hintParts.length ? `${baseDesc}（${hintParts.join(" · ")}）` : baseDesc;
    items.push({
      id: `distill:${rec.subKind}:${rec.itemId}`,
      invokeCapabilityId,
      presetArgs,
      node: deps.localNodeId,
      machine: rec.machine,
      ...(rec.machine === deps.localMachine && deps.localMachineId ? { machineId: deps.localMachineId } : {}),
      kind: rec.subKind,
      moduleId: rec.subKind === "remote_service" ? "machines" : "toolbox",
      title: rec.name,
      description,
      mutating: rec.subKind === "tool",
      permission: "normal",
      available: true,
      callable: false,
      source: "memory-distill",
      ...(rec.docRelPath ? { docRelPath: rec.docRelPath } : {}),
      ...(rec.threadId ? { evidenceRef: `thread:${rec.threadId}` } : {}),
      ...(rec.updatedAt ? { observedAt: rec.updatedAt } : {}),
      tags: ["memory-distill", rec.subKind, rec.machine, rec.projectName],
    });
  }

  // 5. Routine cross-machine ops actions
  items.push(...buildOpsActionEntries(deps.localNodeId, deps.localMachine, availFor, deps.configuredMachines));

  if (deps.localMachineId) {
    for (const entry of items) {
      if (!entry.machineId && entry.machine === deps.localMachine) {
        entry.machineId = deps.localMachineId;
      }
    }
  }

  // 6. Optional multi-node remote capability merge (1500ms short timeout)
  let remoteNodesQueried: string[] | undefined;
  let remoteNodeStatuses: P.CapabilityCatalogRemoteNodeStatus[] | undefined;
  let incomplete: boolean | undefined;
  if (
    query.includeRemoteNodes === true &&
    deps.nodes?.length &&
    (deps.fetchRemoteCatalog || deps.fetchRemoteCapabilities)
  ) {
    const remote = await mergeRemoteCatalogNodes({
      nodes: deps.nodes,
      localMachineId: deps.localMachineId,
      timeoutMs: deps.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
      fetchRemoteCatalog: deps.fetchRemoteCatalog,
      fetchRemoteCapabilities: deps.fetchRemoteCapabilities,
    });
    items.push(...remote.items);
    warnings.push(...remote.warnings);
    remoteNodesQueried = remote.remoteNodesQueried;
    remoteNodeStatuses = remote.remoteNodeStatuses;
    incomplete = remote.incomplete;
  }

  if (deps.readOnlyObserver) {
    for (const entry of items) {
      if ((entry.kind === "ops_action" || entry.kind === "remote_service") && entry.mutating) {
        entry.available = false;
        entry.callable = false;
        entry.unavailableReason = "只读观察者模式不可执行写动作";
      }
    }
  }

  const dedupedItems = deduplicateCatalogEntriesByOriginKey(items);
  dedupedItems.sort((a, b) => KIND_SORT_PRIORITY[a.kind] - KIND_SORT_PRIORITY[b.kind]);

  // 7. Filter, summarize & paginate
  const queryTokens = tokenizeCatalogQuery(query.query ?? "");
  const machineFilter = query.machine?.trim().toLowerCase();
  const machineIdFilter = query.machineId?.trim().toLowerCase();
  const projectIdFilter = query.projectId?.trim();
  const sourceFilter = query.source?.trim().toLowerCase();
  const filtered = dedupedItems.filter((entry) => {
    if (query.kind !== undefined && entry.kind !== query.kind) return false;
    if (machineFilter && entry.machine.toLowerCase() !== machineFilter) return false;
    if (machineIdFilter && (entry.machineId ?? "").toLowerCase() !== machineIdFilter) return false;
    if (projectIdFilter && entry.projectId !== projectIdFilter) return false;
    if (query.callable !== undefined && (entry.callable ?? entry.available) !== query.callable) return false;
    if (sourceFilter && (entry.source ?? "").toLowerCase() !== sourceFilter) return false;
    if (query.mutating !== undefined && entry.mutating !== query.mutating) return false;
    if (queryTokens.length > 0 && !matchesQuery(entry, queryTokens)) return false;
    return true;
  });

  const byKind: Record<string, number> = {};
  const byMachine: Record<string, number> = {};
  let availableCount = 0;
  let mutatingCount = 0;
  for (const entry of filtered) {
    if (entry.available) availableCount++;
    if (entry.mutating) mutatingCount++;
    byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1;
    byMachine[entry.machine] = (byMachine[entry.machine] ?? 0) + 1;
  }

  const offset = query.offset ?? 0;
  const pagedItems =
    query.limit !== undefined
      ? filtered.slice(offset, offset + query.limit)
      : offset > 0
        ? filtered.slice(offset)
        : filtered;

  return P.CapabilityCatalogResponse.parse({
    generatedAt: new Date().toISOString(),
    localNodeId: deps.localNodeId,
    localMachine: deps.localMachine,
    items: pagedItems,
    summary: {
      total: filtered.length,
      availableCount,
      mutatingCount,
      byKind,
      byMachine,
    },
    ...(incomplete !== undefined ? { incomplete } : {}),
    ...(remoteNodesQueried !== undefined ? { remoteNodesQueried } : {}),
    ...(remoteNodeStatuses !== undefined ? { remoteNodeStatuses } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

export type CapabilityToolContext = {
  client: RemoteKernelClient;
  listNodes: () => Promise<Omit<P.MachineNodeConfig, "token">[]>;
  source: "cli" | "mcp" | "user" | "bot" | "schedule" | "room" | "feishu";
};
export type CapabilityToolMeta = {
  moduleId?: string;
  permission?: "normal" | "gavel" | "redline";
  mutating?: boolean;
};
export interface CapabilityTool extends CapabilityToolMeta {
  schema: z.ZodObject;
  description?: string;
  run(ctx: CapabilityToolContext, args: unknown): unknown;
}

const toolCatalog = new Map<string, CapabilityTool>();
const workbenchMap = new Map<string, CapabilityTool>();
const nodeExtend = { node: z.string().optional().describe("Node ID or label (default: local)") };

function bindHandler<TArgs = Record<string, unknown>>(
  name: string,
  handler: (ctx: CapabilityToolContext, args: TArgs) => unknown,
  override?: {
    schema?: z.ZodObject;
    description?: string;
    meta?: CapabilityToolMeta;
  },
) {
  const spec = SHARED_CAPABILITY_SPEC_MAP.get(name);
  const baseSchema = override?.schema ?? spec?.schema;
  if (!baseSchema) {
    throw new Error(`Missing shared capability spec for "${name}"`);
  }
  const hasExplicitMeta = Boolean(
    override?.meta ||
      (spec &&
        (spec.moduleId !== resolveCapabilityModuleId(name) ||
          spec.permission !== "normal" ||
          spec.id.startsWith("kb_recall_") ||
          spec.id === "kb_write" ||
          spec.id === "ops_backup_run" ||
          spec.id === "ops_service_action" ||
          spec.id === "g4_call" ||
          spec.id === "cloud_compute_tasks" ||
          spec.id === "cloud_task_dispatch" ||
          spec.id === "cloud_task_finish" ||
          spec.id === "intel_radar_query" ||
          spec.id === "get_distill_digest" ||
          spec.id === "resolve_distill_item" ||
          spec.id === "gateway_routing" ||
          spec.id === "gateway_realtime_state" ||
          spec.id === "list_capability_catalog" ||
          spec.id === "reconcile_gateway_renewals")),
  );
  const meta: CapabilityToolMeta = override?.meta ?? (hasExplicitMeta && spec
    ? { moduleId: spec.moduleId, permission: spec.permission, mutating: spec.mutating }
    : {});
  const tool: CapabilityTool = {
    ...meta,
    description: singleLineSummary(override?.description ?? spec?.description, name),
    schema: baseSchema.extend(nodeExtend),
    run: (ctx, args) => handler(ctx, baseSchema.parse(args) as TArgs),
  };
  toolCatalog.set(name, tool);
  if (spec?.workbench !== false) {
    workbenchMap.set(name, tool);
  }
}

bindHandler("ops_devices", ({ client }) => client.opsDevices());
bindHandler<{ id: string }>("ops_device_detail", ({ client }, args) =>
  client.opsDeviceDetail(args.id),
);
bindHandler<z.infer<typeof P.OpsScanRequest>>("ops_scan_run", ({ client }, args) => client.opsScanRun(args));
bindHandler("ops_kb_summary_write", ({ client }) => client.opsKbSummaryWrite());
bindHandler("ops_certs_check", ({ client }) => client.opsCertsCheck());
bindHandler("ops_certs_sync", ({ client }) => client.opsCertsSync());
bindHandler("ops_monitors", ({ client }) => client.opsMonitors());
bindHandler("ops_alerts", ({ client }) => client.opsAlerts());
bindHandler("ops_alerts_dispatch", ({ client }) => client.opsAlertsDispatch());
bindHandler("ops_config_get", ({ client }) => client.opsConfigGet());
bindHandler<P.OpsConfigUpdate>("ops_config_update", ({ client }, args) => client.opsConfigUpdate(args));
bindHandler("ops_remote_machines_list", ({ client }) => client.opsRemoteMachinesList());
bindHandler<P.OpsRemoteMachineInput>("ops_remote_machine_upsert", ({ client }, args) =>
  client.opsRemoteMachineUpsert(args),
);
bindHandler<P.OpsRemoteMachineDeleteRequest>("ops_remote_machine_delete", ({ client }, args) =>
  client.opsRemoteMachineDelete(args.id),
);
bindHandler("ops_schedules", ({ client }) => client.opsSchedules());
bindHandler("ops_backup_card", ({ client }) => client.opsBackupCard());
bindHandler<P.OpsLogQuery>("ops_service_logs", ({ client }, args) => client.opsServiceLogs(args));
bindHandler<{ refresh?: boolean | string }>("ops_dev_state", ({ client }, args) =>
  client.opsDevState(args.refresh === true || args.refresh === "1" || args.refresh === "true"),
);
bindHandler<P.OpsBackupRunRequest>("ops_backup_run", ({ client }, args) => client.opsBackupRun(args));
bindHandler<P.OpsServiceActionRequest>("ops_service_action", ({ client }, args) => client.opsServiceAction(args));
bindHandler<P.G4CallRequest>("g4_call", ({ client }, args) => client.g4Call(args));
bindHandler<P.CloudComputeTasksQuery>("cloud_compute_tasks", ({ client }, args) => client.cloudComputeTasks(args));
bindHandler<P.CloudTaskDispatchRequest>("cloud_task_dispatch", ({ client }, args) => client.cloudTaskDispatch(args));
bindHandler<P.CloudTaskFinishRequest>("cloud_task_finish", ({ client }, args) => client.cloudTaskFinish(args));
bindHandler<P.IntelRadarQueryRequest>("intel_radar_query", ({ client }, args) => client.intelRadarQuery(args));
bindHandler("doctor", ({ client }) => client.doctor());
bindHandler("get_startup_context", async ({ client }) => (await client.getMemoryState()).startupContext);
bindHandler("kb_recall_status", ({ client }) => client.getKbRecallStatus());
bindHandler<Omit<KbProactiveRecallEvent, "at">>("kb_recall_proactive", ({ client }, input) =>
  client.recordKbProactiveRecall(input));
bindHandler<Omit<KbArtifactCitationEvent, "at">>("kb_recall_cite", ({ client }, input) =>
  client.recordKbArtifactCitation(input));
bindHandler("evolution_owner_correction", ({ client }, input) => client.evolutionOwnerCorrection(input));
bindHandler("propose_ai_idea", ({ client }, input) => client.proposeAiIdea(input));
bindHandler<{ query: string }>("kb_search", ({ client }, { query }) => client.searchKb(query));
bindHandler<{ path: string }>("kb_read", ({ client }, { path }) => client.readDoc(path));
bindHandler<{ relPath: string; content: string; summary?: string; expectedFileHash?: string }>(
  "kb_write",
  ({ client }, args) =>
    client.request("/api/kb/doc", z.unknown(), {
      method: "POST",
      body: JSON.stringify(args),
    }),
);
bindHandler("workflows_list", ({ client }) => client.getWorkflows());
bindHandler("renewals_list", ({ client }) => client.getRenewals());
bindHandler<z.infer<typeof P.MorningQuery>>("get_morning_report", ({ client }, q) => client.getMorningReport(q));
bindHandler<Partial<P.CrossProjectOverviewQuery>>("get_cross_project_overview", ({ client }, q) =>
  client.getCrossProjectOverview(q),
);
bindHandler<z.infer<typeof P.MaterialQuery>>("list_distill_materials", ({ client }, q) => client.listDistillMaterials(q));
bindHandler<{ date?: string; since?: string }>("get_distill_digest", ({ client }, q) => client.getDistillDigest(q));
bindHandler<P.ResolveDistillItemRequest & { itemId: string }>(
  "resolve_distill_item",
  ({ client }, { itemId, ...body }) => client.resolveDistillItem(itemId, body),
);
bindHandler<z.infer<typeof P.MorningUndoRequest>>("undo_morning_change", ({ client }, q) => client.undoMorningChange(q));
bindHandler<z.infer<typeof P.MorningDecideRequest>>("decide_morning_item", ({ client }, q) => client.decideMorningItem(q));
bindHandler<z.input<typeof P.MorningInstructRequest>>("instruct_morning_item", ({ client }, q) => client.instructMorningItem(q));
bindHandler<z.input<typeof P.MorningInstructBatchRequest>>("instruct_morning_batch", ({ client }, q) => client.instructMorningBatch(q));
bindHandler<RecordProjectFactInput>("record_project_fact", ({ client }, input) => client.recordProjectFact(input));
bindHandler("list_overview_items", ({ client }) => client.getOverview());
bindHandler("refresh_overview", ({ client }) => client.refreshOverview());
bindHandler<{ threadId: string }>("distill_thread", ({ client }, { threadId }) => client.distillThread(threadId));
bindHandler("gateway_status", ({ client }) => client.gatewayStatus());
bindHandler<z.infer<typeof P.GatewayAccountInputs.alias>>("gateway_account_alias", ({ client }, args) => client.gatewayAccountAlias(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.preferred>>("gateway_account_set_preferred", ({ client }, args) => client.gatewayAccountPreferred(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.lock>>("gateway_account_lock", ({ client }, args) => client.gatewayAccountLock(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.pool>>("gateway_account_pool_toggle", ({ client }, args) => client.gatewayAccountPool(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.delete>>("gateway_account_delete", ({ client }, args) => client.gatewayAccountDelete(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.login>>("gateway_account_login", ({ client }, args) => client.gatewayAccountLogin(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.import>>("gateway_account_import", ({ client }, args) => client.gatewayAccountImport(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs["reset-quota"]>>("gateway_account_reset_quota", ({ client }, args) => client.gatewayAccountResetQuota(args));
bindHandler<z.infer<typeof P.GatewayAccountInputs.refresh>>("gateway_quota_refresh", ({ client }, args) => client.gatewayQuotaRefresh(args));
bindHandler("gateway_accounts_list", ({ client }) => client.gatewayAccounts());
bindHandler("gateway_live_feed", ({ client }) => client.gatewayLiveFeed());
bindHandler<{ threadId: string }>("cancel_auto_resume", ({ client }, a) => client.cancelAutoResume(a.threadId));
bindHandler<{ sessionId: string }>("gateway_login_status", ({ client }, a) => client.gatewayLoginStatus(a.sessionId));
bindHandler<{ sessionId: string }>("gateway_login_cancel", ({ client }, a) => client.gatewayLoginStatus(a.sessionId, true));
bindHandler<P.SetAccountOrderRequest>("gateway_account_set_order", ({ client }, args) => client.setAccountOrder(args));
bindHandler("gateway_quotas", ({ client }) => client.gatewayQuotas());
bindHandler("gateway_routing", ({ client }) => client.gatewayRouting());
bindHandler<P.GatewayRealtimeStateQuery>("gateway_realtime_state", ({ client }, args) =>
  client.gatewayRealtimeState(args),
);
bindHandler("usage_ledger", ({ client }) => client.usageLedger());
bindHandler("usage_agy_metering", ({ client }) => client.usageAgyMetering());
bindHandler<{ range?: P.UsageRange }>("usage_summary", ({ client }, { range }) => client.usage(range ?? "30d"));
bindHandler("list_nodes", (ctx) => ctx.listNodes());
bindHandler<QueryRemoteToolsRequest>("query_remote_tools", ({ client }, request) => queryRemoteTools(client, request));
bindHandler<InvokeRemoteToolRequest>("invoke_remote_tool", ({ client }, request) => invokeRemoteTool(client, request));
bindHandler("list_entries", (ctx) => ctx.client.entries());
bindHandler("list_projects", async ({ client }) => {
  const snap = await client.snapshot();
  return snap.projects.map((p) => {
    const threads = snap.threads.filter((t) => !t.archived && t.projectId === p.projectId);
    return {
      ...p,
      runningCount: threads.filter((t) => t.status === "running").length,
      waitingApprovalCount: threads.filter((t) => t.status === "waiting_approval").length,
    };
  });
});
bindHandler<{ projectId: string }>("get_project", async ({ client }, { projectId }) => {
  const snap = await client.snapshot();
  const found = snap.projects.find((p) => p.projectId === projectId);
  if (!found) throw Object.assign(Error("Unknown project"), { status: 404 });
  const activeThreads = snap.threads.filter(
    (t) => t.projectId === projectId && !t.archived && ["running", "waiting_approval"].includes(t.status),
  );
  return { ...found, activeThreads, touchedFiles: activeThreads.flatMap((t) => snap.touchedFilesByThread[t.threadId] ?? []) };
});
bindHandler<P.CreateProjectRequest>("create_project", ({ client }, req) => client.createProject(req));
bindHandler<P.UpdateProjectRequest & { projectId: string }>("update_project", ({ client }, { projectId, ...req }) =>
  client.updateProject(projectId, req),
);
bindHandler<{ projectId: string }>("get_project_git_info", ({ client }, { projectId }) => client.getProjectGitInfo(projectId));
bindHandler<{ projectId: string }>("get_project_harness_plan", ({ client }, { projectId }) =>
  client.request(`/api/projects/${encodeURIComponent(projectId)}/harness-plan`, z.unknown()),
);
bindHandler<{ threadId: string }>("get_thread_worktree", ({ client }, { threadId }) => client.getThreadWorktree(threadId));
bindHandler<{ threadId: string; removeAfterMerge?: boolean }>(
  "merge_thread_worktree",
  ({ client }, { threadId, removeAfterMerge }) => client.mergeThreadWorktree(threadId, removeAfterMerge),
);
bindHandler<{ threadId: string }>("abort_thread_worktree_merge", ({ client }, { threadId }) =>
  client.abortThreadWorktreeMerge(threadId),
);
bindHandler<{ threadId: string }>("thread_worktree_cleanup", ({ client }, { threadId }) =>
  client.cleanupThreadWorktree(threadId),
);
bindHandler<{ threadId: string }>("discard_thread_worktree", ({ client }, { threadId }) =>
  client.discardThreadWorktree(threadId),
);
bindHandler<{ threadId: string } & z.infer<typeof P.ForkThreadRequest>>("fork_thread", ({ client }, { threadId, untilItemId }) =>
  client.forkThread(threadId, undefined, undefined, { untilItemId }),
);
bindHandler<{ threadId: string }>("compact_thread", ({ client }, { threadId }) => client.compactThread(threadId));
bindHandler<{ threadId: string } & z.infer<typeof P.HandoffRequest>>(
  "handoff_thread",
  ({ client }, { threadId, ...req }) => client.handoffThread(threadId, req),
);
bindHandler<{ projectId?: string }>("list_threads", async ({ client }, { projectId }) =>
  (await client.snapshot()).threads.filter((t) => !projectId || projectId === t.projectId),
);
bindHandler<z.infer<typeof readThreadInputSchema>>(
  "read_thread",
  ({ client }, a) => {
    const effectiveTail = a.tail ?? (a.beforeItemId !== undefined ? 50 : undefined);
    const hasPage =
      a.itemId !== undefined ||
      a.around !== undefined ||
      a.userOnly !== undefined ||
      effectiveTail !== undefined ||
      a.beforeItemId !== undefined ||
      a.maxChars !== undefined;
    return client.getThreadDetail(
      a.threadId,
      undefined,
      hasPage
        ? {
            itemId: a.itemId,
            around: a.around,
            userOnly: a.userOnly,
            tail: effectiveTail,
            beforeItemId: a.beforeItemId,
            maxChars: a.maxChars,
          }
        : undefined,
    );
  },
);
bindHandler<P.CreateThreadRequest>("create_thread", ({ client }, req) => client.createThread(req));
bindHandler<SpawnSubagentRequest>("spawn_subagent", executeSpawnSubagent);
bindHandler<
  Omit<P.SendMessageRequest, "creationSource"> & { threadId: string; delivery?: "auto" | "queue" | "steer" }
>(
  "send_message",
  async (
    { client, source },
    { threadId, requestId = randomUUID(), delivery = "auto", ...req },
  ) => {
    const payload = { ...req, requestId, creationSource: source };
    if (delivery === "steer") return client.steerMessage(threadId, payload);
    const queueOrSend = async () => {
      try {
        return await client.queueMessage(threadId, payload);
      } catch (err) {
        if ((err as { status?: number })?.status === 409) return client.sendMessage(threadId, payload);
        throw err;
      }
    };
    const snap = await client.snapshot();
    const target = snap.threads.find((t) => t.threadId === threadId);
    const isLive = Boolean(target && (target.status === "running" || target.status === "waiting_approval"));
    if (delivery === "queue") return isLive ? queueOrSend() : client.sendMessage(threadId, payload);
    if (isLive) return (target as { streamingOutput?: boolean }).streamingOutput ? queueOrSend() : client.steerMessage(threadId, payload);
    return client.sendMessage(threadId, payload);
  },
);
for (const [name, method] of [
  ["queue_message", "queueMessage"],
  ["steer_thread", "steerMessage"],
] as const) {
  bindHandler<Omit<P.SendMessageRequest, "creationSource"> & { threadId: string }>(
    name,
    ({ client, source }, { threadId, requestId = randomUUID(), ...req }) =>
      client[method](threadId, { ...req, requestId, creationSource: source }),
  );
}
bindHandler<P.WaitThreadRequest>("wait_threads", ({ client }, req) => client.waitThreads(req));
bindHandler<{ threadId: string }>("cancel_thread", ({ client }, a) => client.cancelThread(a.threadId));
bindHandler<Omit<P.UpdateThreadRequest, "queuedCount"> & { threadId: string }>(
  "update_thread",
  ({ client }, { threadId, ...req }) => client.updateThread(threadId, req),
);
bindHandler("list_terminals", ({ client }) => client.listTerminals());
bindHandler<{ terminalId: string; afterByte?: number; maxChars?: number; stripAnsi?: boolean }>(
  "read_terminal",
  ({ client }, a) => client.readTerminalOutput(a.terminalId, a.maxChars, a.stripAnsi, undefined, a.afterByte),
);
bindHandler("list_schedules", ({ client }) => client.listSchedules());
bindHandler<P.CreateScheduleRequest>("create_schedule", ({ client }, req) => client.createSchedule(req));
bindHandler<P.UpdateScheduleRequest & { scheduleId: string }>("update_schedule", ({ client }, { scheduleId, ...req }) =>
  client.updateSchedule(scheduleId, req),
);
bindHandler<{ scheduleId: string }>("run_schedule", ({ client }, a) => client.runSchedule(a.scheduleId));
bindHandler<{ scheduleId: string }>("delete_schedule", ({ client }, a) => client.deleteSchedule(a.scheduleId));
bindHandler("list_tools", ({ client }) => client.listTools());
bindHandler<P.CreateToolRequest>("create_tool", ({ client }, req) => client.createTool(req));
bindHandler<P.UpdateToolRequest & { toolId: string }>("update_tool", ({ client }, { toolId, ...req }) =>
  client.updateTool(toolId, req),
);
for (const [name, method] of [
  ["start_tool", "startTool"],
  ["stop_tool", "stopTool"],
  ["run_tool", "runTool"],
  ["delete_tool", "deleteTool"],
  ["read_tool_logs", "readToolLogs"],
] as const) {
  bindHandler<ToolboxTarget>(name, async ({ client }, a) => {
    const id = name === "delete_tool" ? z.string().parse(a.toolId)
      : await resolveToolboxId(a, () => client.listTools());
    return client[method](id);
  });
}
bindHandler("list_bots", ({ client }) => client.listBots());
bindHandler<Omit<P.SendBotMessageRequest, "creationSource" | "requestId"> & { botId: string; requestId?: string }>(
  "send_bot_message",
  ({ client, source }, { botId, requestId = randomUUID(), ...req }) =>
    client.sendBotMessage(botId, { ...req, requestId, creationSource: source }),
);
bindHandler<P.CreateNotificationRequest>("notify_user", ({ client }, req) => client.createNotification(req));
bindHandler<P.OpenFilePreviewRequest>("open_file_preview", ({ client }, req) => client.openFilePreview(req));
bindHandler("list_commands", ({ client }) => client.listCommands());
bindHandler<P.InvokeCommandRequest>("invoke_command", ({ client }, req) => client.invokeCommand(req));
bindHandler("list_capabilities", ({ client }) => client.listCapabilities());
bindHandler<P.CapabilityCatalogQuery>("list_capability_catalog", ({ client }, args) => client.listCapabilityCatalog(args));
bindHandler<{ id: string; input: Record<string, unknown> }>("invoke_capability", ({ client }, a) =>
  client.invokeCapability(a.id, a.input),
);
bindHandler("list_gavel_tickets", ({ client }) => client.listGavelTickets());
bindHandler<{ id: string; reason?: string }>("reject_gavel_ticket", ({ client }, a) =>
  client.rejectGavelTicket(a.id, a.reason),
);
bindHandler("list_redlines", ({ client }) => client.listRedlines());
bindHandler("list_audit_log", ({ client }) => client.listAudit());
bindHandler<{ id: string }>("undo_action", ({ client }, a) => client.undoAudit(a.id));
bindHandler("list_trash", ({ client }) => client.listTrashItems());
bindHandler<{ id: string }>("restore_trash_item", ({ client }, a) => client.restoreTrashItem(a.id));
bindHandler("list_tokens", ({ client }) => client.listTokens());
bindHandler<Pick<P.PublicTokenRecord, "caller" | "label">>("issue_token", ({ client }, a) =>
  client.issueToken(a),
);
bindHandler<P.RevokeTokenRequest>("revoke_token", ({ client }, a) => client.revokeToken(a));
bindHandler<{ projectId: string }>("delete_project", ({ client }, a) => client.deleteProject(a.projectId));
bindHandler<{ botId: string }>("delete_bot", ({ client }, a) => client.deleteBot(a.botId));
bindHandler<{ id: string }>("delete_trash_item", ({ client }, a) =>
  client.request("/api/trash/" + encodeURIComponent(a.id), z.object({ ok: z.boolean() }), { method: "DELETE" }),
);
bindHandler("purge_expired_trash", ({ client }) => client.purgeExpiredTrash());

export const workbenchTools: ReadonlyMap<string, CapabilityTool> = workbenchMap;

bindHandler<{ id: string }>("recover_module", ({ client }, args) => client.recoverModule(args.id));
bindHandler("list_modules", ({ client }) => client.listModules());
bindHandler("list_jobs", ({ client }) => client.listJobs());
bindHandler<{ id: string }>("retry_job", ({ client }, a) => client.retryJob(a.id));
bindHandler<{ id: string }>("cancel_job", ({ client }, a) => client.cancelJob(a.id));
bindHandler("get_settings", ({ client }) => client.getSettings());
bindHandler<P.SafeSettingsPatch>("update_settings", ({ client }, a) => client.updateSettings(a));
bindHandler<{ includeRevisions?: boolean; includeGlobalRules?: boolean; machineId?: string }>("get_unified_config", ({ client }, a) => client.getUnifiedConfig(a));
bindHandler<{ baseRev?: number; domains?: Record<string, unknown>; globalRulesMd?: string; summary?: string; localPatch?: Record<string, unknown>; machineId?: string }>(
  "update_unified_config",
  ({ client }, { localPatch, machineId, ...commitBody }) => {
    const hasShared = commitBody.baseRev !== undefined || commitBody.domains !== undefined || commitBody.globalRulesMd !== undefined;
    if (localPatch !== undefined && hasShared) {
      throw Object.assign(new Error("共享配置更新与本机 localPatch 不可混在同一请求中，请分别提交"), {
        status: 400, statusCode: 400, code: "INVALID_CONFIG_INPUT",
      });
    }
    return localPatch !== undefined ? client.updateUnifiedConfigLocal(localPatch, machineId) : client.commitUnifiedConfig(commitBody);
  },
);
bindHandler<{ baseRev: number; targetRev: number; summary?: string }>("rollback_unified_config", ({ client }, a) => client.rollbackUnifiedConfig(a));
bindHandler("list_mcp_connections", ({ client }) => client.listMcpConnectionRecords());
bindHandler<P.CreateMcpConnectionRequest>("create_mcp_connection", ({ client }, a) => client.createMcpConnection(a));
bindHandler<Partial<P.CreateMcpConnectionRequest> & { id: string }>("update_mcp_connection", ({ client }, { id, ...patch }) => client.updateMcpConnection(id, patch));
bindHandler<{ id: string }>("delete_mcp_connection", ({ client }, a) => client.deleteMcpConnection(a.id));
bindHandler<Partial<P.CreateMcpConnectionRequest> & { id?: string }>("probe_mcp_connection", ({ client }, a) => client.probeMcpConnection(a));
bindHandler<P.ReplayNotificationsRequest>("replay_notifications", ({ client }, a) => client.replayNotificationDeliveries(a));
bindHandler<P.ConsumerAck>("ack_notifications", ({ client }, a) => client.ackNotificationDeliveries(a.consumerId, a.cursor));
bindHandler<P.DispatchNotificationRequest>("dispatch_notification", ({ client }, a) => client.dispatchNotification(a));
bindHandler<{ id: string }>("get_gavel_ticket", ({ client }, a) => client.getGavelTicket(a.id));
bindHandler<P.CreateBotRequest>("create_bot", ({ client }, a) => client.createBot(a));
bindHandler<P.UpdateBotRequest & { botId: string }>("update_bot", ({ client }, { botId, ...patch }) => client.updateBot(botId, patch));
bindHandler<P.CreateWorkflowRequest>("create_workflow", ({ client }, a) => client.createWorkflow(a));
bindHandler<P.UpdateWorkflowRequest & { id: string }>("update_workflow", ({ client }, { id, ...patch }) => client.updateWorkflow(id, patch));
bindHandler<{ id: string }>("delete_workflow", ({ client }, a) => client.deleteWorkflow(a.id));
bindHandler<P.CreateRenewalRequest>("create_renewal", ({ client }, a) => client.createRenewal(a));
bindHandler<P.UpdateRenewalRequest & { id: string }>("update_renewal", ({ client }, { id, ...patch }) => client.updateRenewal(id, patch));
bindHandler<{ id: string }>("delete_renewal", ({ client }, a) => client.deleteRenewal(a.id));
bindHandler<P.MarkRenewedRequest & { id: string }>("mark_renewal_renewed", ({ client }, { id, ...patch }) => client.markRenewalRenewed(id, patch));
bindHandler<P.ReconcileGatewayRenewalsRequest>("reconcile_gateway_renewals", ({ client }, args) => client.reconcileGatewayRenewals(args));
bindHandler<{ threadId: string }>("read_queue", ({ client }, { threadId }) => client.getQueuedMessages(threadId));
bindHandler<{ threadId: string; mutation: P.QueueMutation }>("mutate_queue", ({ client }, { threadId, mutation }) => client.mutateQueue(threadId, mutation));
bindHandler<{ threadId: string } & z.infer<typeof P.SessionMcpRequest>>("set_session_mcp", ({ client }, { threadId, ...body }) => client.setSessionMcp(threadId, body));

export const capabilityTools: ReadonlyMap<string, CapabilityTool> = toolCatalog;
export function listFallbackCapabilityDescriptors(): LocalCapabilityItem[] {
  return [...toolCatalog.entries()]
    .filter(([id]) => id !== "issue_token")
    .map(([id, tool]) => ({
      id,
      moduleId: tool.moduleId ?? resolveCapabilityModuleId(id),
      title: id,
      description: singleLineSummary(tool.description, id),
      permission: tool.permission ?? "normal",
      mutating: Boolean(tool.mutating),
    }));
}
// Controls are dispatched by the Kernel registry, not the ordinary workbench handler.
export const gatewayControlTools = SHARED_GATEWAY_CONTROL_TOOLS;

