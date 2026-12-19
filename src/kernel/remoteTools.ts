import { z } from "zod";
import * as P from "../shared/protocol";
import { InvokeRemoteToolRequest, QueryRemoteToolsRequest } from "../shared/contracts/remoteTools";
import { doctorOrigin, type RemoteKernelClient } from "../shared/remoteClient";
import { createPeerBridge } from "./peerBridge";
import {
  prepareRemoteToolScope, remoteTargetCall, remoteToolBlockReason, remoteToolError, RemoteToolSnapshot,
  verifyRemoteToolDirectories,
} from "./remoteToolScope";

const timeoutMs = 5000;
const inFlight = new Set<string>();
const peerBridge = createPeerBridge();

async function pairedTarget(source: RemoteKernelClient, name: string) {
  const configs = await source.listNodeConfigs(AbortSignal.timeout(timeoutMs));
  const matches = configs.filter(node => node.nodeId === name || node.label === name);
  if (matches.length !== 1) remoteToolError("REMOTE_TOOL_NODE_UNKNOWN", "目标节点未配对或名称不唯一", 400);
  const node = matches[0];
  if (node.isLocal || !node.token.trim())
    remoteToolError("REMOTE_TOOL_NODE_UNPAIRED", "跨机工具需要已配对的远程目标和有效授权");
  const origin = doctorOrigin(node.baseUrl);
  if (configs.some(other => other !== node && doctorOrigin(other.baseUrl) === origin))
    remoteToolError("REMOTE_TOOL_NODE_AMBIGUOUS", "目标地址与其他节点冲突", 409);
  return { node, origin, client: peerBridge.createClient(node, { timeoutMs, trackBackoff: false }) };
}

async function targetHealth(client: RemoteKernelClient) {
  const health = await remoteTargetCall(() => client.health(AbortSignal.timeout(timeoutMs)));
  if (!health.ok) remoteToolError("REMOTE_TOOL_OFFLINE", "目标节点未在线，未派工", 503);
  return health;
}

function capabilities(client: RemoteKernelClient) {
  return remoteTargetCall(() =>
    client.request("/api/capabilities", z.array(P.CapabilityDescriptor), { signal: AbortSignal.timeout(timeoutMs) }),
  );
}

function snapshot(client: RemoteKernelClient) {
  return client.request("/api/snapshot", RemoteToolSnapshot, { signal: AbortSignal.timeout(timeoutMs) });
}

function targetSnapshot(client: RemoteKernelClient) {
  return remoteTargetCall(() => snapshot(client));
}

function selectCapability(items: P.CapabilityDescriptor[], name: string) {
  const matches = items.filter(item => item.id === name || item.title === name);
  if (matches.length !== 1) remoteToolError("REMOTE_TOOL_UNKNOWN", "目标实际工具不存在或名称不唯一", 400);
  const tool = matches[0];
  const reason = remoteToolBlockReason(tool);
  if (reason) remoteToolError("REMOTE_TOOL_FORBIDDEN", reason);
  return tool;
}

/** Query live target registrations, never cached catalog entries or caller metadata. */
export async function queryRemoteTools(source: RemoteKernelClient, rawRequest: QueryRemoteToolsRequest) {
  const request = QueryRemoteToolsRequest.parse(rawRequest);
  const target = await pairedTarget(source, request.targetNode);
  const [health, sourceState, actualCapabilities, actualTools] = await Promise.all([
    targetHealth(target.client), snapshot(source),
    capabilities(target.client), remoteTargetCall(() => target.client.listTools(AbortSignal.timeout(timeoutMs))),
  ]);
  if (health.machine.machineId === sourceState.machine.machineId)
    remoteToolError("REMOTE_TOOL_MACHINE_CHANGED", "目标节点指向本机", 409);
  const needle = request.name.toLocaleLowerCase();
  const matches = (names: string[]) => names.some(name => name.toLocaleLowerCase().includes(needle));
  const tools = [
    ...actualCapabilities.filter(tool => matches([tool.id, tool.title])).map(tool => {
      const blockedReason = remoteToolBlockReason(tool);
      return {
        kind: "capability" as const, id: tool.id, name: tool.title, description: tool.description,
        readOnly: blockedReason === undefined, permission: tool.permission,
        callable: blockedReason === undefined, requiresProjectMapping: true,
        ...(blockedReason ? { blockedReason } : {}),
      };
    }),
    ...actualTools.filter(tool => matches([tool.toolId, tool.name])).map(tool => ({
      kind: "tool" as const, id: tool.toolId, name: tool.name, description: tool.purpose,
      readOnly: false, callable: false, blockedReason: "工具箱脚本没有可信只读实现，禁止跨机执行",
    })),
  ];
  return { nodeId: target.node.nodeId, label: target.node.label, machineId: health.machine.machineId, checkedAt: new Date().toISOString(), tools };
}

/** Every invocation obtains its own evidence; query output grants no authority. */
export async function invokeRemoteTool(source: RemoteKernelClient, rawRequest: InvokeRemoteToolRequest) {
  const request = InvokeRemoteToolRequest.parse(rawRequest);
  const target = await pairedTarget(source, request.targetNode);
  const originLease = "origin:" + target.origin;
  let machineLease: string | undefined;
  if (inFlight.has(originLease)) remoteToolError("REMOTE_TOOL_BUSY", "目标已有跨机工具调用占用", 409);
  inFlight.add(originLease);
  try {
    const [health, actualCapabilities, sourceState, targetState] = await Promise.all([
      targetHealth(target.client), capabilities(target.client), snapshot(source), targetSnapshot(target.client),
    ]);
    if (health.machine.machineId !== targetState.machine.machineId || sourceState.machine.machineId === targetState.machine.machineId)
      remoteToolError("REMOTE_TOOL_MACHINE_CHANGED", "目标机器身份不符或指向本机", 409);
    const identityLease = "machine:" + health.machine.machineId;
    if (inFlight.has(identityLease)) remoteToolError("REMOTE_TOOL_BUSY", "目标机器已有跨机工具调用占用", 409);
    inFlight.add(identityLease);
    machineLease = identityLease;
    const tool = selectCapability(actualCapabilities, request.name);
    const scope = prepareRemoteToolScope(request, tool, sourceState, targetState);
    await verifyRemoteToolDirectories(source, target.client, scope.paths);

    // Recheck after directory I/O: a prior query, probe or snapshot cannot
    // authorize dispatch after unpairing, tool edits or new project activity.
    const [currentTarget, currentHealth, currentCapabilities, currentSource, currentState] = await Promise.all([
      pairedTarget(source, target.node.nodeId), targetHealth(target.client), capabilities(target.client),
      snapshot(source), targetSnapshot(target.client),
    ]);
    if (currentTarget.origin !== target.origin || currentTarget.node.token !== target.node.token ||
        currentHealth.machine.machineId !== health.machine.machineId || currentState.machine.machineId !== health.machine.machineId ||
        currentSource.machine.machineId !== sourceState.machine.machineId)
      remoteToolError("REMOTE_TOOL_TARGET_CHANGED", "目标配对或机器身份已变化，请重新查询", 409);
    const currentTool = selectCapability(currentCapabilities, request.name);
    if (currentTool.id !== tool.id) remoteToolError("REMOTE_TOOL_CHANGED", "目标工具已变化，请重新查询", 409);
    const currentScope = prepareRemoteToolScope(request, currentTool, currentSource, currentState);
    if (JSON.stringify(currentScope.paths) !== JSON.stringify(scope.paths))
      remoteToolError("REMOTE_TOOL_PATH_CHANGED", "互认目录已变化，请重新查询", 409);
    await verifyRemoteToolDirectories(source, target.client, currentScope.paths);
    const checkedAt = new Date().toISOString();
    // Use the target capability boundary so its current token, policy and
    // implementation are checked again. No shell or generic command fallback.
    const response = await remoteTargetCall(() => target.client.invokeCapability(currentTool.id, currentScope.input));
    return {
      nodeId: target.node.nodeId, toolId: currentTool.id, checkedAt,
      paths: { source: scope.paths.sourceCwd, target: scope.paths.targetCwd },
      result: response.result,
    };
  } finally {
    inFlight.delete(originLease);
    if (machineLease) inFlight.delete(machineLease);
  }
}
