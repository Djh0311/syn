import type http from "node:http";
import type { MachineNodeConfig } from "../shared/protocol";
import type { NodeIdentityStatus } from "../shared/nodeIdentity";
import { resolveNodeTarget, type NodeTargetingResult } from "../shared/nodeTargeting";
import { RemoteKernelClient } from "../shared/remoteClient";
import type { InvocationContext } from "./capabilityRegistry";
import { httpError } from "./db";
import type { KernelContext } from "./modules/context";

type ForwardContext = Pick<KernelContext, "machine" | "nodeConfigs" | "nodeStatus" | "lastNodeStatus">;

export function toolboxTargetNode(input: Record<string, unknown>): string | undefined {
  return typeof input.targetNode === "string" && input.targetNode.trim() ? input.targetNode.trim()
    : typeof input.node === "string" && input.node.trim() ? input.node.trim() : undefined;
}

function resolveToolboxTarget(
  ctx: ForwardContext,
  target: string,
  statuses: readonly NodeIdentityStatus[],
  configs = ctx.nodeConfigs(),
): NodeTargetingResult {
  const localConfig = configs.find((n) => n.isLocal);
  return resolveNodeTarget({
    target,
    nodes: configs,
    statuses,
    local: {
      machineId: ctx.machine.machineId,
      nodeId: localConfig?.nodeId,
      displayName: ctx.machine.displayName,
      hostname: ctx.machine.hostname,
      label: localConfig?.label,
    },
    requireToken: true,
  });
}

/** Resolve exclusively via shared node targeting: exact nodeId/machineId first, rejecting ambiguous labels. */
export function resolveToolboxRemoteNode(
  ctx: ForwardContext,
  input: Record<string, unknown>,
  liveStatuses?: readonly NodeIdentityStatus[],
): MachineNodeConfig | undefined {
  const target = toolboxTargetNode(input);
  if (!target) return;
  const statuses = liveStatuses?.length
    ? [...(ctx.lastNodeStatus ?? []), ...liveStatuses]
    : (ctx.lastNodeStatus ?? []);
  const resolved = resolveToolboxTarget(ctx, target, statuses);
  return resolved.kind === "remote" ? resolved.node : undefined;
}

export function hasToolActionArguments(input: Record<string, unknown>): boolean {
  return input.action !== undefined || Boolean(input.args && typeof input.args === "object" && Object.keys(input.args).length);
}

export async function forwardToolboxCapabilityToNode(
  ctx: ForwardContext,
  id: "run_tool" | "start_tool",
  input: Record<string, unknown>,
  invocation: InvocationContext,
  headers: http.IncomingHttpHeaders = {},
): Promise<unknown> {
  const target = toolboxTargetNode(input);
  if (!target) throw httpError(400, "跨机工具转发必须指定已配对的远端节点");
  const configs = ctx.nodeConfigs();
  let initialResolved: NodeTargetingResult | undefined;
  let initialError: unknown;
  try {
    initialResolved = resolveToolboxTarget(ctx, target, ctx.lastNodeStatus ?? [], configs);
  } catch (err) {
    initialError = err;
  }
  if (initialResolved?.kind === "local") {
    throw httpError(400, "跨机工具转发必须指定已配对的远端节点");
  }

  // Probe live node statuses before forwarding: when targeting was not by exact nodeId
  // (or failed against possibly stale/read-only cached statuses), probe all configured nodes
  // so fresh live status.machineId overrides stale cached machineId consistently with CLI.
  const exactNodeIdMatch =
    initialResolved?.kind === "remote" && initialResolved.matchedBy === "nodeId" ? initialResolved : undefined;
  const probeAll = !exactNodeIdMatch;
  const probeTargets = exactNodeIdMatch ? [exactNodeIdMatch.node] : configs;
  let liveNodes: Array<
    NodeIdentityStatus & {
      source?: string;
      lastProbedAt?: string | null;
      checkedAt?: string | null;
      hostname?: string | null;
      label?: string | null;
    }
  > = [];
  try {
    const status = await ctx.nodeStatus(probeTargets);
    liveNodes = status.nodes;
  } catch (error) {
    if (invocation.signal?.aborted) throw error;
    if (!initialResolved && initialError) throw initialError;
    throw Object.assign(httpError(503, "目标节点离线，无法执行归属机工具"), {
      code: "REMOTE_TOOL_NODE_OFFLINE",
      isolateFault: true,
    });
  }

  const finalResolved: NodeTargetingResult = probeAll
    ? resolveToolboxTarget(
        ctx,
        target,
        [
          ...(ctx.lastNodeStatus ?? []),
          ...liveNodes.map((row) => ({ ...row, source: row.source ?? "live" })),
        ],
        configs,
      )
    : exactNodeIdMatch;
  if (finalResolved.kind !== "remote") {
    throw httpError(400, "跨机工具转发必须指定已配对的远端节点");
  }
  const node = finalResolved.node;
  const online = liveNodes.some((row) => row.nodeId === node.nodeId && !row.isLocal && row.online);
  if (!online) {
    throw Object.assign(httpError(503, "目标节点离线，无法执行归属机工具"), {
      code: "REMOTE_TOOL_NODE_OFFLINE",
      isolateFault: true,
    });
  }
  const callerHeaders = new Headers();
  for (const key of [
    "x-syn-caller-role", "x-syn-thread-id", "x-syn-project-id", "x-syn-machine-id", "x-syn-turn-id", "x-syn-bot-id",
    "x-syn-origin-thread-id", "x-syn-origin-project-id", "x-syn-mcp-caller", "traceparent", "tracestate",
  ]) {
    const value = headers[key];
    if (typeof value === "string") callerHeaders.set(key, value);
  }
  callerHeaders.set("x-syn-forwarded-caller", invocation.authCaller ?? invocation.caller);
  if (!callerHeaders.has("x-syn-caller-role")) {
    const rawCaller = String(invocation.authCaller ?? invocation.caller ?? "").toLowerCase();
    if (rawCaller.includes("room")) callerHeaders.set("x-syn-caller-role", "room");
    else if (rawCaller.includes("schedule")) callerHeaders.set("x-syn-caller-role", "schedule");
    else if (rawCaller.includes("subagent")) callerHeaders.set("x-syn-caller-role", "subagent");
  }
  if (invocation.originThreadId && !callerHeaders.has("x-syn-origin-thread-id")) {
    callerHeaders.set("x-syn-origin-thread-id", invocation.originThreadId);
  }
  const client = new RemoteKernelClient(node.baseUrl, {
    token: node.token, alternateUrls: node.alternateUrls, defaultTimeoutMs: 310_000,
    fetch: (url, init) => {
      const forwarded = new Headers(init?.headers);
      callerHeaders.forEach((value, key) => forwarded.set(key, value));
      const signals = [init?.signal, invocation.signal].filter((signal): signal is AbortSignal => Boolean(signal));
      return globalThis.fetch(url, { ...init, headers: forwarded, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) });
    },
  });
  if (hasToolActionArguments(input)) {
    client.invalidateCapabilityCache();
    const capabilities = await client.listCapabilities(AbortSignal.timeout(5000));
    const properties = capabilities.find(capability => capability.id === id)?.inputSchema.properties;
    if (!properties || typeof properties !== "object" || !Object.hasOwn(properties, "action") || !Object.hasOwn(properties, "args")) {
      throw Object.assign(httpError(409, "目标节点版本过旧，不支持受限参数模板，已拒绝丢参执行默认动作"), {
        code: "REMOTE_TOOL_ARGS_UNSUPPORTED",
      });
    }
  }
  // The owning kernel resolves its own tool name and applies its own action policy.
  const { targetNode: _target, node: _node, ...forwardInput } = input;
  return (await client.invokeCapability(id, forwardInput, {
    gavelTicketId: invocation.gavelTicketId, idempotencyKey: invocation.idempotencyKey,
  })).result;
}
