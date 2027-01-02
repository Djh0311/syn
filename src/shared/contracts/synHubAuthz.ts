import { z } from "zod";
import {
  classifyToolForCodeMode,
  isToolReadOnlyByHeuristic,
  SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS,
} from "./synHubCodeMode.js";

/**
 * Pure L0 Layer-1 authorization contract (`src/shared/contracts/synHubAuthz.ts`).
 *
 * Single shared pure decision function `evaluatePermissionAccess` covering:
 * - Catalog visibility (`find_tools`)
 * - Direct MCP (`raw_mcp`), `call_tool`, `execute_code`, `syn_local`
 * - Model / entry routing (`model_route`)
 * - Scheduled / background automation (`automation`)
 *
 * Rules (Batch 2 realignment):
 * 1. Global config writes (`update_unified_config`, `rollback_unified_config`) stay limited to `globalConfigWriteRoles` (default `["main"]`).
 * 2. Explicit denies ALWAYS win: `allowWrite=false`, explicit `rolePolicies[role].allow*=false`, `channelAutomation[entryId].automationAllowed=false`, and read-only discussion rooms (`room`).
 * 3. `subagent` / `schedule` are NOT blanket-blocked from external MCP writes; only explicit rules & groups restrict them.
 * 4. Group isolation (`groups`): same group must satisfy member + resource + action together (never cross-group stitched).
 */

export const SYN_HUB_CALLER_ROLES = ["main", "subagent", "schedule", "room"] as const;
export const SynHubCallerRoleSchema = z.enum(SYN_HUB_CALLER_ROLES);
export type SynHubCallerRole = z.infer<typeof SynHubCallerRoleSchema>;

export const SYN_HUB_AUTHZ_MODES = [
  "find_tools",
  "call_tool",
  "execute_code",
  "raw_mcp",
  "syn_local",
] as const;
export type SynHubAuthzMode = (typeof SYN_HUB_AUTHZ_MODES)[number];

export const SYN_HUB_HEADER_ROLE = "x-syn-caller-role";
export const SYN_HUB_HEADER_PROJECT_ID = "x-syn-project-id";
export const SYN_HUB_HEADER_THREAD_ID = "x-syn-thread-id";
export const SYN_HUB_HEADER_MACHINE_ID = "x-syn-machine-id";
export const SYN_HUB_HEADER_TURN_ID = "x-syn-turn-id";
export const SYN_HUB_HEADER_BOT_ID = "x-syn-bot-id";

export const GLOBAL_CONFIG_WRITE_CAPABILITIES = new Set<string>([
  "update_unified_config",
  "rollback_unified_config",
  "manus_config_set",
]);

export const SynHubCallerIdentitySchema = z.object({
  role: SynHubCallerRoleSchema.default("main"),
  projectId: z.string().trim().min(1).max(128).optional(),
  threadId: z.string().trim().min(1).max(128).optional(),
  botId: z.string().trim().min(1).max(128).optional(),
  machineId: z.string().trim().min(1).max(128).optional(),
  turnId: z.string().trim().min(1).max(128).optional(),
  runId: z.string().trim().min(1).max(128).optional(),
  creationSource: z.string().trim().min(1).max(64).optional(),
  verifiedManagedHub: z.boolean().optional(),
});
export type SynHubCallerIdentity = z.infer<typeof SynHubCallerIdentitySchema>;

export interface RoleWritePolicy {
  allowExternalWrite?: boolean;
  allowSynLocalWrite?: boolean;
}

export interface PermissionGroupRule {
  id: string;
  name: string;
  members: string[];
  resources: string[];
  allowRead: boolean;
  allowWrite: boolean;
  allowAutomation: boolean;
  note?: string;
}

export interface ChannelAutomationRule {
  automationAllowed?: boolean;
  note?: string;
}

export const DEFAULT_PERMISSIONS_POLICY = {
  allowWrite: {} as Record<string, boolean>,
  codeModeWriteExceptions: [] as string[],
  globalConfigWriteRoles: ["main"] as SynHubCallerRole[],
  rolePolicies: {} as Partial<Record<SynHubCallerRole, RoleWritePolicy>>,
  groups: [] as PermissionGroupRule[],
  channelAutomation: undefined as Record<string, ChannelAutomationRule> | undefined,
};

export interface EffectiveAllowWriteInput {
  /** Shared SSOT from `modules/config/revisions/<rev>/permissions.json#allowWrite[serviceId]` */
  sharedAllowWrite?: boolean;
  /** Legacy local Code Mode toggle from `overrides.json#allowWrite[serviceId]` / `entry.info.allowWrite` */
  legacyCodeModeAllowWrite?: boolean;
  /** Backward-compatible direct unified flag */
  serviceAllowWrite?: boolean;
}

export interface EffectiveAllowWriteResolution {
  explicitlyBlockedAllModes: boolean;
  effectiveWriteAllowed: boolean;
  codeModeAllowWrite: boolean;
  displayAllowWrite: boolean;
}

export function resolveEffectiveAllowWrite(
  input: EffectiveAllowWriteInput,
): EffectiveAllowWriteResolution {
  if (input.sharedAllowWrite === false) {
    return {
      explicitlyBlockedAllModes: true,
      effectiveWriteAllowed: false,
      codeModeAllowWrite: false,
      displayAllowWrite: false,
    };
  }
  if (input.sharedAllowWrite === true) {
    return {
      explicitlyBlockedAllModes: false,
      effectiveWriteAllowed: true,
      codeModeAllowWrite: true,
      displayAllowWrite: true,
    };
  }
  if (input.serviceAllowWrite === false) {
    return {
      explicitlyBlockedAllModes: input.legacyCodeModeAllowWrite === undefined,
      effectiveWriteAllowed: false,
      codeModeAllowWrite: false,
      displayAllowWrite: false,
    };
  }
  const effectiveWriteAllowed =
    input.legacyCodeModeAllowWrite === true || input.serviceAllowWrite === true;
  return {
    explicitlyBlockedAllModes: false,
    effectiveWriteAllowed,
    codeModeAllowWrite: effectiveWriteAllowed,
    displayAllowWrite: effectiveWriteAllowed,
  };
}

export interface ToolAuthzContext {
  caller?: Partial<SynHubCallerIdentity> | null;
  sharedAllowWrite?: boolean;
  legacyCodeModeAllowWrite?: boolean;
  serviceAllowWrite?: boolean;
  toolInfo?: {
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
    mutating?: boolean;
  } | null;
  codeModeWriteExceptions?: readonly string[];
  globalConfigWriteRoles?: readonly SynHubCallerRole[];
  rolePolicies?: Partial<Record<SynHubCallerRole, RoleWritePolicy>>;
  groups?: readonly PermissionGroupRule[];
}

export type ToolAuthzDenyCode =
  | "GLOBAL_CONFIG_ROLE_DENIED"
  | "SERVICE_ALLOW_WRITE_DISABLED"
  | "ROLE_EXTERNAL_WRITE_DENIED"
  | "ROLE_SYN_LOCAL_WRITE_DENIED"
  | "CODEMODE_HARD_BLOCKED"
  | "CODEMODE_WRITE_NOT_ALLOWED"
  | "GROUP_PERMISSION_DENIED"
  | "AUTOMATION_NOT_ALLOWED";

export interface ToolAuthzDecision {
  allowed: boolean;
  isReadOnly: boolean;
  callerRole: SynHubCallerRole;
  mode: SynHubAuthzMode;
  code?: ToolAuthzDenyCode;
  reason?: string;
  admittedByException?: boolean;
  matchedGroupId?: string;
}

export type PermissionAccessRequest =
  | {
      kind: "tool";
      context: ToolAuthzContext;
      serviceId: string;
      toolId: string;
      mode: SynHubAuthzMode;
    }
  | {
      kind: "model_route";
      caller?: Partial<SynHubCallerIdentity> | null;
      entryId: string;
      account?: string | null;
      groups?: readonly PermissionGroupRule[];
    }
  | {
      kind: "automation";
      caller?: Partial<SynHubCallerIdentity> | null;
      entryId: string;
      entryDefaultAllowed?: boolean;
      channelAutomation?: Record<string, ChannelAutomationRule>;
      groups?: readonly PermissionGroupRule[];
    };

export interface PermissionAccessDecision {
  allowed: boolean;
  isReadOnly: boolean;
  callerRole: SynHubCallerRole;
  code?: ToolAuthzDenyCode;
  reason?: string;
  admittedByException?: boolean;
  matchedGroupId?: string;
}

export function deriveTurnCallerRole(input: {
  originKind?: string | null;
  parentThreadId?: string | null;
  parentBotId?: string | null;
  creationSource?: string | null;
}): SynHubCallerRole {
  const source = (input.creationSource ?? "").trim().toLowerCase();
  const origin = (input.originKind ?? "").trim().toLowerCase();
  if (source === "room" || origin === "room") return "room";
  if (source === "schedule" || origin === "schedule") return "schedule";
  if (source === "sidechat" || origin === "sidechat") return "subagent";
  if (
    (typeof input.parentThreadId === "string" && input.parentThreadId.trim().length > 0) ||
    (typeof input.parentBotId === "string" && input.parentBotId.trim().length > 0)
  ) {
    return "subagent";
  }
  return "main";
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function isVerifiedManagedSynHubUrl(
  rawUrl: string,
  managedBaseUrls: readonly (string | null | undefined)[],
): boolean {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  if (!isLoopbackHost(target.hostname)) return false;
  const targetPath = target.pathname.replace(/\/+$/, "") || "/";
  if (targetPath !== "/mcp/hub" && targetPath !== "/mcp") return false;

  for (const candidate of managedBaseUrls) {
    if (!candidate) continue;
    try {
      const base = new URL(candidate);
      if (!isLoopbackHost(base.hostname)) continue;
      if (base.origin === target.origin) return true;
    } catch {
      // ignore invalid base url candidate
    }
  }
  return false;
}

export function buildSynHubIdentityHeaders(
  identity: SynHubCallerIdentity,
): Array<{ name: string; value: string }> {
  const headers: Array<{ name: string; value: string }> = [
    { name: SYN_HUB_HEADER_ROLE, value: identity.role },
  ];
  if (identity.projectId) headers.push({ name: SYN_HUB_HEADER_PROJECT_ID, value: identity.projectId });
  if (identity.threadId) headers.push({ name: SYN_HUB_HEADER_THREAD_ID, value: identity.threadId });
  if (identity.botId) headers.push({ name: SYN_HUB_HEADER_BOT_ID, value: identity.botId });
  if (identity.machineId) headers.push({ name: SYN_HUB_HEADER_MACHINE_ID, value: identity.machineId });
  if (identity.turnId) headers.push({ name: SYN_HUB_HEADER_TURN_ID, value: identity.turnId });
  return headers;
}

export function parseSynHubIdentityHeaders(
  headers: Record<string, string | string[] | undefined>,
): Partial<SynHubCallerIdentity> {
  const pick = (name: string): string | undefined => {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (typeof first !== "string") return undefined;
    const trimmed = first.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
  };
  const rawRole = pick(SYN_HUB_HEADER_ROLE);
  const parsedRole = rawRole ? SynHubCallerRoleSchema.safeParse(rawRole) : null;
  const botId = pick(SYN_HUB_HEADER_BOT_ID);
  return {
    ...(parsedRole?.success ? { role: parsedRole.data } : {}),
    ...(pick(SYN_HUB_HEADER_PROJECT_ID) ? { projectId: pick(SYN_HUB_HEADER_PROJECT_ID) } : {}),
    ...(pick(SYN_HUB_HEADER_THREAD_ID) ? { threadId: pick(SYN_HUB_HEADER_THREAD_ID) } : {}),
    ...(botId ? { botId } : {}),
    ...(pick(SYN_HUB_HEADER_MACHINE_ID) ? { machineId: pick(SYN_HUB_HEADER_MACHINE_ID) } : {}),
    ...(pick(SYN_HUB_HEADER_TURN_ID) ? { turnId: pick(SYN_HUB_HEADER_TURN_ID) } : {}),
  };
}

function matchesCodeModeWriteException(
  exceptions: readonly string[] | undefined,
  serviceId: string,
  bareToolId: string,
): boolean {
  if (!exceptions || exceptions.length === 0) return false;
  const fullLower = `${serviceId}__${bareToolId}`.toLowerCase();
  const serviceLower = serviceId.toLowerCase();
  for (const item of exceptions) {
    const norm = item.trim().toLowerCase();
    if (!norm) continue;
    if (norm === fullLower || norm === serviceLower) return true;
  }
  return false;
}

function collectCallerMemberTokens(caller: Partial<SynHubCallerIdentity> | null | undefined, callerRole: SynHubCallerRole): Set<string> {
  const tokens = new Set<string>([callerRole.toLowerCase(), `role:${callerRole.toLowerCase()}`]);
  const botId = caller?.botId?.trim();
  if (botId) {
    tokens.add(botId.toLowerCase());
    tokens.add(`bot:${botId.toLowerCase()}`);
  }
  const projectId = caller?.projectId?.trim();
  if (projectId) {
    tokens.add(projectId.toLowerCase());
    tokens.add(`project:${projectId.toLowerCase()}`);
  }
  return tokens;
}

function groupMatchesMember(group: PermissionGroupRule, memberTokens: ReadonlySet<string>): boolean {
  for (const raw of group.members) {
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    if (norm === "*" || memberTokens.has(norm)) return true;
  }
  return false;
}

function groupMatchesResource(
  group: PermissionGroupRule,
  resourceTokens: ReadonlySet<string>,
  resourceWildcards: readonly string[],
): boolean {
  for (const raw of group.resources) {
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    if (norm === "*" || resourceTokens.has(norm)) return true;
    for (const wild of resourceWildcards) {
      if (norm === wild) return true;
    }
  }
  return false;
}

/**
 * Evaluates group isolation:
 * - Only applies when `groups` has at least one group binding this caller.
 * - Requires a SINGLE group to satisfy (member + resource + action) simultaneously; NEVER cross-group stitched.
 */
function checkGroupIsolation(params: {
  groups: readonly PermissionGroupRule[] | undefined;
  caller: Partial<SynHubCallerIdentity> | null | undefined;
  callerRole: SynHubCallerRole;
  resourceTokens: ReadonlySet<string>;
  resourceWildcards: readonly string[];
  action: "read" | "write" | "automation";
  resourceLabel: string;
}): { allowed: true; matchedGroupId?: string } | { allowed: false; reason: string } {
  const groups = params.groups;
  if (!groups || groups.length === 0) return { allowed: true };

  const memberTokens = collectCallerMemberTokens(params.caller, params.callerRole);
  const boundGroups = groups.filter((g) => groupMatchesMember(g, memberTokens));
  if (boundGroups.length === 0) return { allowed: true };

  for (const g of boundGroups) {
    if (!groupMatchesResource(g, params.resourceTokens, params.resourceWildcards)) continue;
    const actionOk =
      params.action === "read"
        ? g.allowRead !== false
        : params.action === "write"
          ? g.allowWrite === true
          : g.allowAutomation === true;
    if (actionOk) {
      return { allowed: true, matchedGroupId: g.id };
    }
  }

  const groupNames = boundGroups.map((g) => g.name || g.id).join("、");
  const actionLabel = params.action === "read" ? "读取/使用" : params.action === "write" ? "写入" : "后台自动化";
  return {
    allowed: false,
    reason: `所属权限分组（${groupNames}）未同时允许对「${params.resourceLabel}」执行${actionLabel}操作。`,
  };
}

function checkRoleWriteAllowed(
  context: ToolAuthzContext,
  callerRole: SynHubCallerRole,
  isSynLocal: boolean,
  serviceId: string,
  bareTool: string,
): { code: ToolAuthzDenyCode; reason: string } | null {
  const rolePolicy = context.rolePolicies?.[callerRole];

  if (isSynLocal) {
    // Only discussion rooms are read-only by default; explicit rolePolicy=false also denies.
    const defaultAllowSynLocalWrite = callerRole !== "room";
    const allowed = rolePolicy?.allowSynLocalWrite ?? defaultAllowSynLocalWrite;
    if (!allowed) {
      return {
        code: "ROLE_SYN_LOCAL_WRITE_DENIED",
        reason:
          callerRole === "room"
            ? `只读讨论组（room）不允许调用本机写工具 "${bareTool}"。`
            : `权限策略已禁止当前角色调用本机写工具 "${bareTool}"。`,
      };
    }
    return null;
  }

  // External MCP write:
  // - `room`: read-only by default unless explicitly opted in via `rolePolicies.room.allowExternalWrite === true`.
  // - `main` / `subagent` / `schedule`: allowed unless explicitly denied by `rolePolicies[role].allowExternalWrite === false`
  //   (or `allowWrite=false` / group policy checked separately).
  if (callerRole === "room") {
    if (rolePolicy?.allowExternalWrite !== true) {
      return {
        code: "ROLE_EXTERNAL_WRITE_DENIED",
        reason: `只读讨论组（room）不允许写入外部工具 "${serviceId}__${bareTool}"。`,
      };
    }
    return null;
  }

  if (rolePolicy?.allowExternalWrite === false) {
    return {
      code: "ROLE_EXTERNAL_WRITE_DENIED",
      reason: `权限策略已禁止当前角色写入外部服务 "${serviceId}__${bareTool}"。`,
    };
  }
  return null;
}

/**
 * Single shared Layer-1 permission evaluator across tools, catalog, model routing, and automation.
 */
export function evaluatePermissionAccess(request: PermissionAccessRequest): PermissionAccessDecision {
  if (request.kind === "model_route") {
    const callerRole: SynHubCallerRole = request.caller?.role ?? "main";
    const entryLower = request.entryId.trim().toLowerCase();
    const resourceTokens = new Set<string>([entryLower, `entry:${entryLower}`]);
    const accountLower = request.account?.trim().toLowerCase();
    if (accountLower) {
      resourceTokens.add(`account:${accountLower}`);
      resourceTokens.add(`entry:${entryLower}:${accountLower}`);
    }
    const groupRes = checkGroupIsolation({
      groups: request.groups,
      caller: request.caller,
      callerRole,
      resourceTokens,
      resourceWildcards: ["entry:*", ...(accountLower ? ["account:*"] : [])],
      action: "read",
      resourceLabel: accountLower ? `${request.entryId} (${request.account})` : request.entryId,
    });
    if (!groupRes.allowed) {
      return { allowed: false, isReadOnly: true, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
    }
    return { allowed: true, isReadOnly: true, callerRole, ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}) };
  }

  if (request.kind === "automation") {
    const callerRole: SynHubCallerRole = request.caller?.role ?? "schedule";
    const entryId = request.entryId.trim();
    const channelExplicit = request.channelAutomation?.[entryId]?.automationAllowed;
    if (channelExplicit === false) {
      return {
        allowed: false,
        isReadOnly: false,
        callerRole,
        code: "AUTOMATION_NOT_ALLOWED",
        reason: `入口「${entryId}」未开放后台定时自动化`,
      };
    }
    if (channelExplicit !== true && request.entryDefaultAllowed === false) {
      return {
        allowed: false,
        isReadOnly: false,
        callerRole,
        code: "AUTOMATION_NOT_ALLOWED",
        reason: "该入口未开放后台定时自动化",
      };
    }
    const entryLower = entryId.toLowerCase();
    const groupRes = checkGroupIsolation({
      groups: request.groups,
      caller: request.caller,
      callerRole,
      resourceTokens: new Set<string>([entryLower, `entry:${entryLower}`]),
      resourceWildcards: ["entry:*"],
      action: "automation",
      resourceLabel: entryId,
    });
    if (!groupRes.allowed) {
      return { allowed: false, isReadOnly: false, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
    }
    return { allowed: true, isReadOnly: false, callerRole, ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}) };
  }

  // Tool authorization (`find_tools`, `call_tool`, `execute_code`, `raw_mcp`, `syn_local`)
  const { context, serviceId, toolId, mode } = request;
  const callerRole: SynHubCallerRole = context.caller?.role ?? "main";
  const normalizedService = serviceId.trim();
  const bareTool = toolId.startsWith(`${normalizedService}__`)
    ? toolId.slice(normalizedService.length + 2)
    : toolId.trim();
  const bareLower = bareTool.toLowerCase();
  const serviceLower = normalizedService.toLowerCase();
  const isSynLocal = serviceLower === "syn-local";
  const allowWrite = resolveEffectiveAllowWrite(context);

  const explicitMutating = context.toolInfo?.mutating;
  const isReadOnly =
    explicitMutating === true
      ? false
      : explicitMutating === false && isSynLocal && !SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(bareLower)
        ? true
        : isToolReadOnlyByHeuristic({
            serviceId: normalizedService,
            bareToolName: bareTool,
            annotations: context.toolInfo?.annotations ?? null,
            mutating: explicitMutating,
          });

  // 1. Global config writes strictly limited to `globalConfigWriteRoles` (default `["main"]`)
  if (isSynLocal && GLOBAL_CONFIG_WRITE_CAPABILITIES.has(bareLower)) {
    const allowedRoles = context.globalConfigWriteRoles ?? DEFAULT_PERMISSIONS_POLICY.globalConfigWriteRoles;
    if (!allowedRoles.includes(callerRole)) {
      return {
        allowed: false,
        isReadOnly: false,
        callerRole,
        code: "GLOBAL_CONFIG_ROLE_DENIED",
        reason: `角色 "${callerRole}" 无权修改全局统一配置（${bareTool}），仅主对话允许执行。`,
      };
    }
  }

  const toolResourceTokens = new Set<string>(
    isSynLocal
      ? [serviceLower, `${serviceLower}__${bareLower}`]
      : [serviceLower, `${serviceLower}__${bareLower}`, `mcp:${serviceLower}`, `mcp:${serviceLower}__${bareLower}`],
  );
  const toolWildcards = isSynLocal ? ["syn-local:*"] : ["mcp:*"];

  // 2. Code Mode evaluation
  if (mode === "execute_code") {
    const exceptionMatched = matchesCodeModeWriteException(
      context.codeModeWriteExceptions,
      normalizedService,
      bareTool,
    );
    const classification = classifyToolForCodeMode({
      serviceId: normalizedService,
      bareToolName: bareTool,
      annotations: context.toolInfo?.annotations ?? null,
      serviceAllowWrite: allowWrite.codeModeAllowWrite,
      mutating: explicitMutating,
    });

    if (classification.tier === "hard_blocked_high_risk") {
      return { allowed: false, isReadOnly: false, callerRole, code: "CODEMODE_HARD_BLOCKED", reason: classification.reason };
    }
    if (isSynLocal && SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(bareLower)) {
      return { allowed: false, isReadOnly: false, callerRole, code: "CODEMODE_WRITE_NOT_ALLOWED", reason: classification.reason };
    }

    if (classification.isReadOnly && isReadOnly) {
      const groupRes = checkGroupIsolation({
        groups: context.groups,
        caller: context.caller,
        callerRole,
        resourceTokens: toolResourceTokens,
        resourceWildcards: toolWildcards,
        action: "read",
        resourceLabel: `${normalizedService}/${bareTool}`,
      });
      if (!groupRes.allowed) {
        return { allowed: false, isReadOnly: true, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
      }
      return { allowed: true, isReadOnly: true, callerRole, ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}) };
    }

    if (allowWrite.explicitlyBlockedAllModes) {
      return {
        allowed: false,
        isReadOnly: false,
        callerRole,
        code: "SERVICE_ALLOW_WRITE_DISABLED",
        reason: `服务 "${normalizedService}" 已关闭写入权限（allowWrite=false），已拦截写工具 "${bareTool}"。`,
      };
    }

    const roleDeny = checkRoleWriteAllowed(context, callerRole, isSynLocal, normalizedService, bareTool);
    if (roleDeny) return { allowed: false, isReadOnly: false, callerRole, ...roleDeny };

    const groupRes = checkGroupIsolation({
      groups: context.groups,
      caller: context.caller,
      callerRole,
      resourceTokens: toolResourceTokens,
      resourceWildcards: toolWildcards,
      action: "write",
      resourceLabel: `${normalizedService}/${bareTool}`,
    });
    if (!groupRes.allowed) {
      return { allowed: false, isReadOnly: false, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
    }

    if (classification.admitted) {
      return { allowed: true, isReadOnly: false, callerRole, ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}) };
    }
    if (exceptionMatched) {
      return {
        allowed: true,
        isReadOnly: false,
        callerRole,
        admittedByException: true,
        ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}),
      };
    }
    return { allowed: false, isReadOnly: false, callerRole, code: "CODEMODE_WRITE_NOT_ALLOWED", reason: classification.reason };
  }

  // 3. Single-step & discovery modes (`find_tools`, `call_tool`, `raw_mcp`, `syn_local`)
  if (isReadOnly) {
    const groupRes = checkGroupIsolation({
      groups: context.groups,
      caller: context.caller,
      callerRole,
      resourceTokens: toolResourceTokens,
      resourceWildcards: toolWildcards,
      action: "read",
      resourceLabel: `${normalizedService}/${bareTool}`,
    });
    if (!groupRes.allowed) {
      return { allowed: false, isReadOnly: true, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
    }
    return { allowed: true, isReadOnly: true, callerRole, ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}) };
  }

  if (allowWrite.explicitlyBlockedAllModes) {
    return {
      allowed: false,
      isReadOnly: false,
      callerRole,
      code: "SERVICE_ALLOW_WRITE_DISABLED",
      reason: `服务 "${normalizedService}" 已关闭写入权限（allowWrite=false），已拦截写工具 "${bareTool}"。`,
    };
  }

  const roleDeny = checkRoleWriteAllowed(context, callerRole, isSynLocal, normalizedService, bareTool);
  if (roleDeny) return { allowed: false, isReadOnly: false, callerRole, ...roleDeny };

  const groupRes = checkGroupIsolation({
    groups: context.groups,
    caller: context.caller,
    callerRole,
    resourceTokens: toolResourceTokens,
    resourceWildcards: toolWildcards,
    action: "write",
    resourceLabel: `${normalizedService}/${bareTool}`,
  });
  if (!groupRes.allowed) {
    return { allowed: false, isReadOnly: false, callerRole, code: "GROUP_PERMISSION_DENIED", reason: groupRes.reason };
  }

  return {
    allowed: true,
    isReadOnly: false,
    callerRole,
    ...(groupRes.matchedGroupId ? { matchedGroupId: groupRes.matchedGroupId } : {}),
  };
}

/** Thin wrapper delegating to the single shared pure evaluator `evaluatePermissionAccess`. */
export function authorizeToolCall(
  context: ToolAuthzContext,
  serviceId: string,
  toolId: string,
  mode: SynHubAuthzMode,
): ToolAuthzDecision {
  const decision = evaluatePermissionAccess({
    kind: "tool",
    context,
    serviceId,
    toolId,
    mode,
  });
  return { ...decision, mode };
}

/** Single shared automation eligibility helper used by both `scheduler.ts` and `automationDomain.ts`. */
export function isEntryAutomationAllowed(params: {
  entryId: string;
  entryDefaultAllowed?: boolean;
  channelAutomation?: Record<string, ChannelAutomationRule>;
  groups?: readonly PermissionGroupRule[];
  caller?: Partial<SynHubCallerIdentity> | null;
}): PermissionAccessDecision {
  return evaluatePermissionAccess({
    kind: "automation",
    entryId: params.entryId,
    entryDefaultAllowed: params.entryDefaultAllowed,
    channelAutomation: params.channelAutomation,
    groups: params.groups,
    caller: params.caller,
  });
}
