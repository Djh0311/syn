import {
  authorizeToolCall,
  DEFAULT_PERMISSIONS_POLICY,
  GLOBAL_CONFIG_WRITE_CAPABILITIES,
  resolveEffectiveAllowWrite,
  type SynHubAuthzMode,
  type SynHubCallerIdentity,
  type SynHubCallerRole,
  type ToolAuthzContext,
  type ToolAuthzDecision,
} from "../shared/contracts/synHubAuthz";
import type { PermissionsDomain } from "../shared/contracts/unifiedConfig";
import { isRow, type Row } from "../infra/gateway/storage";
import type { Entry } from "./mcpHubCatalog";
import { SYN_LOCAL_SERVICE_ID, type SynHubLocalBridge } from "./synHubLocalBridge";

export interface McpHubAuthzHostLike {
  readonly entries: ReadonlyMap<string, Entry>;
  readonly localBridge: SynHubLocalBridge;
  getListRevision(): number;
  getListCache(): { at: number; key: string; tools: Row[] } | undefined;
  getPermissionsPolicy?(): PermissionsDomain;
  getServiceAllowWriteOverride?(serviceId: string): boolean | undefined;
  hasActiveTurnIdentity?(threadId: string, expectedTurnId?: string): boolean;
  resolveLiveCaller?(caller: SynHubCallerIdentity): SynHubCallerIdentity;
}

export interface CachedToolMeta {
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
  mutating?: boolean;
}

const TOOL_META_CACHE_TTL_MS = 30_000;
const serviceToolMetaCache = new WeakMap<
  McpHubAuthzHostLike,
  Map<string, { at: number; revision: number; byFullName: Map<string, CachedToolMeta> }>
>();

function getHostServiceMetaCache(host: McpHubAuthzHostLike) {
  let map = serviceToolMetaCache.get(host);
  if (!map) {
    map = new Map();
    serviceToolMetaCache.set(host, map);
  }
  return map;
}

export function extractAnnotations(
  tool: Row,
): { readOnlyHint?: boolean; destructiveHint?: boolean } | null {
  if (!isRow(tool.annotations)) return null;
  const readOnlyHint =
    typeof tool.annotations.readOnlyHint === "boolean" ? tool.annotations.readOnlyHint : undefined;
  const destructiveHint =
    typeof tool.annotations.destructiveHint === "boolean"
      ? tool.annotations.destructiveHint
      : undefined;
  return readOnlyHint !== undefined || destructiveHint !== undefined
    ? {
        ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
        ...(destructiveHint !== undefined ? { destructiveHint } : {}),
      }
    : null;
}

export function extractToolMutating(tool: Row | undefined): boolean | undefined {
  if (!tool) return undefined;
  if (isRow(tool._meta) && typeof tool._meta.mutating === "boolean") return tool._meta.mutating;
  if (typeof tool.mutating === "boolean") return tool.mutating;
  return undefined;
}

export function recordServiceToolMeta(
  host: McpHubAuthzHostLike,
  serviceId: string,
  tools: Row[],
  revision: number,
): void {
  const byFullName = new Map<string, CachedToolMeta>();
  for (const t of tools) {
    if (!t || typeof t.name !== "string" || !t.name) continue;
    byFullName.set(t.name, {
      annotations: extractAnnotations(t),
      mutating: extractToolMutating(t),
    });
  }
  getHostServiceMetaCache(host).set(serviceId, { at: Date.now(), revision, byFullName });
}

export function isServiceToolMetaWarm(host: McpHubAuthzHostLike, serviceId: string): boolean {
  const revision = host.getListRevision?.() ?? 0;
  const bucket = getHostServiceMetaCache(host).get(serviceId);
  if (
    bucket &&
    bucket.revision === revision &&
    Date.now() - bucket.at < TOOL_META_CACHE_TTL_MS
  ) {
    return true;
  }
  return Boolean(
    host.getListCache?.()?.tools.some(
      (t) => typeof t.name === "string" && t.name.startsWith(`${serviceId}__`),
    ),
  );
}

export function lookupCachedToolMeta(
  host: McpHubAuthzHostLike,
  fullToolName: string,
  serviceId?: string,
): CachedToolMeta | null {
  if (serviceId) {
    const revision = host.getListRevision?.() ?? 0;
    const bucket = getHostServiceMetaCache(host).get(serviceId);
    if (
      bucket &&
      bucket.revision === revision &&
      Date.now() - bucket.at < TOOL_META_CACHE_TTL_MS
    ) {
      const hit = bucket.byFullName.get(fullToolName);
      if (hit) return hit;
    }
  }
  const cached = host.getListCache?.()?.tools;
  const hit = cached?.find((t) => t.name === fullToolName);
  if (hit) {
    return {
      annotations: extractAnnotations(hit),
      mutating: extractToolMutating(hit),
    };
  }
  return null;
}

export const getHostPermissionsPolicy = (host: McpHubAuthzHostLike): PermissionsDomain =>
  host.getPermissionsPolicy?.() ?? DEFAULT_PERMISSIONS_POLICY;

export function resolveServiceAllowWriteInputs(
  host: McpHubAuthzHostLike,
  serviceId: string,
  permissions: PermissionsDomain,
): { sharedAllowWrite?: boolean; legacyCodeModeAllowWrite?: boolean } {
  const sharedAllowWrite = Object.hasOwn(permissions.allowWrite, serviceId)
    ? permissions.allowWrite[serviceId]
    : undefined;
  if (serviceId === SYN_LOCAL_SERVICE_ID) {
    return { sharedAllowWrite };
  }
  const runtimeOverride = host.getServiceAllowWriteOverride?.(serviceId);
  const entryAllowWrite = host.entries.get(serviceId)?.info.allowWrite;
  const legacyCodeModeAllowWrite =
    runtimeOverride !== undefined ? runtimeOverride : entryAllowWrite;
  return { sharedAllowWrite, legacyCodeModeAllowWrite };
}

export function buildToolAuthzContext(
  host: McpHubAuthzHostLike,
  caller: SynHubCallerIdentity | undefined,
  serviceId: string,
  toolInfo?: ToolAuthzContext["toolInfo"],
  permissionsOverride?: PermissionsDomain,
): ToolAuthzContext {
  const permissions = permissionsOverride ?? getHostPermissionsPolicy(host);
  const { sharedAllowWrite, legacyCodeModeAllowWrite } = resolveServiceAllowWriteInputs(
    host,
    serviceId,
    permissions,
  );
  return {
    caller: caller ?? { role: "main" },
    sharedAllowWrite,
    legacyCodeModeAllowWrite,
    toolInfo: toolInfo ?? null,
    codeModeWriteExceptions: permissions.codeModeWriteExceptions,
    globalConfigWriteRoles: permissions.globalConfigWriteRoles,
    rolePolicies: permissions.rolePolicies,
    groups: permissions.groups,
  };
}

export async function resolveSynLocalToolMeta(
  host: McpHubAuthzHostLike,
  fullToolName: string,
  callerRole: SynHubCallerRole,
  mode: SynHubAuthzMode,
  permissions: PermissionsDomain,
): Promise<CachedToolMeta | null> {
  let matchedLocal: Row | undefined;
  try {
    const localTools = await host.localBridge.listTools();
    matchedLocal = localTools.find((t) => t.name === fullToolName);
  } catch (err) {
    console.warn("[mcpHubRpc] syn-local listTools failed during authz metadata lookup:", fullToolName, err);
  }
  if (matchedLocal) {
    return {
      annotations: extractAnnotations(matchedLocal),
      mutating: extractToolMutating(matchedLocal),
    };
  }
  const allowWriteResolved = resolveEffectiveAllowWrite(
    resolveServiceAllowWriteInputs(host, SYN_LOCAL_SERVICE_ID, permissions),
  );
  if (
    callerRole === "room" ||
    mode === "execute_code" ||
    allowWriteResolved.explicitlyBlockedAllModes ||
    (permissions.groups && permissions.groups.length > 0)
  ) {
    return { annotations: null, mutating: true };
  }
  return null;
}

export function applyExternalToolMetaFailClosed(
  host: McpHubAuthzHostLike,
  serviceId: string,
  toolMeta: CachedToolMeta | null,
  callerRole: SynHubCallerRole,
  mode: SynHubAuthzMode,
  permissionsOverride?: PermissionsDomain,
): CachedToolMeta | null {
  if (toolMeta) return toolMeta;
  const permissions = permissionsOverride ?? getHostPermissionsPolicy(host);
  const allowWriteResolved = resolveEffectiveAllowWrite(
    resolveServiceAllowWriteInputs(host, serviceId, permissions),
  );
  if (
    allowWriteResolved.explicitlyBlockedAllModes ||
    callerRole === "room" ||
    mode === "execute_code" ||
    (permissions.groups && permissions.groups.length > 0)
  ) {
    return { annotations: null, mutating: true };
  }
  return null;
}

export interface TurnEntryBinding {
  threadId?: string;
  turnId?: string;
  boundAtEntry: boolean;
}

export function captureTurnEntryBinding(
  host: McpHubAuthzHostLike,
  caller: SynHubCallerIdentity,
): TurnEntryBinding {
  const threadId = caller.threadId;
  const turnId = threadId && caller.turnId ? caller.turnId : undefined;
  const boundAtEntry = Boolean(
    threadId && turnId && host.hasActiveTurnIdentity?.(threadId, turnId),
  );
  return { threadId, turnId, boundAtEntry };
}

export function getEndedTurnWriteError(
  host: McpHubAuthzHostLike,
  binding: TurnEntryBinding,
  isReadOnly: boolean,
  toolName: string,
): string | null {
  if (
    isReadOnly ||
    !binding.boundAtEntry ||
    !binding.threadId ||
    !binding.turnId ||
    !host.hasActiveTurnIdentity ||
    host.hasActiveTurnIdentity(binding.threadId, binding.turnId)
  ) {
    return null;
  }
  return `原轮次已结束，已中止延迟写入（turnId=${binding.turnId}，tool=${toolName}）。`;
}

export const turnEndedDeniedRpcError = (
  id: unknown,
  message: string,
  callerRole: SynHubCallerRole,
): Row => ({
  jsonrpc: "2.0",
  id,
  error: {
    code: -32003,
    message,
    data: { kind: "SYN_HUB_AUTHZ_DENIED", code: "TURN_ENDED", callerRole },
  },
});

export const authzDeniedRpcError = (
  id: unknown,
  decision: ToolAuthzDecision,
  toolName: string,
): Row => ({
  jsonrpc: "2.0",
  id,
  error: {
    code: -32003,
    message: decision.reason ?? `工具 ${toolName} 已被权限策略拦截。`,
    data: { kind: "SYN_HUB_AUTHZ_DENIED", code: decision.code, callerRole: decision.callerRole },
  },
});

export function filterAuthorizedListedTools(
  host: McpHubAuthzHostLike,
  rawTools: Row[],
  caller: SynHubCallerIdentity,
  resolvePrefix: (name: string) => string | undefined,
): Row[] {
  const permissions = getHostPermissionsPolicy(host);
  const liveCaller = host.resolveLiveCaller ? host.resolveLiveCaller(caller) : caller;
  return rawTools.filter((t) => {
    const fullName = String(t.name ?? "");
    const sid = resolvePrefix(fullName);
    if (!sid) return true;
    const bareName = fullName.startsWith(`${sid}__`) ? fullName.slice(sid.length + 2) : fullName;
    const auth = authorizeToolCall(
      buildToolAuthzContext(host, liveCaller, sid, { annotations: extractAnnotations(t), mutating: extractToolMutating(t) }, permissions),
      sid,
      bareName,
      "find_tools",
    );
    if (
      !auth.allowed &&
      (auth.code === "GROUP_PERMISSION_DENIED" ||
        (sid === SYN_LOCAL_SERVICE_ID && GLOBAL_CONFIG_WRITE_CAPABILITIES.has(bareName.toLowerCase()) && auth.code === "GLOBAL_CONFIG_ROLE_DENIED"))
    ) {
      return false;
    }
    return true;
  });
}
