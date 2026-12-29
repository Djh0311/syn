import { z } from "zod";
import { CliAdapterVersionRefSchema } from "../../shared/contracts/cliAdapter";
import { CliAdapterProviderSchema, assertAdapterWriter, cliAdapterStatus, exportCliAdapterSyncBundle, mirrorCliAdapterSyncBundle, writeCliAdapter } from "../agent/cliAdapterLoader";
import { verifyCliAdapter } from "../agent/cliAdapterVerify";
import { assertOwnerPersonalAction } from "../agent/userOriginPolicy";
import { digestArgs, GavelRequiredError } from "../gavelGate";
import os from "node:os";
import {
  storedDomainsSchema, UnifiedConfigError, commitUnifiedConfig, listUnifiedConfigRevisions, mirrorCommittedRevisionFromPrimary,
  readCommittedUnifiedConfig, readUnifiedConfigLocal, rollbackUnifiedConfig, updateUnifiedConfigLocal,
} from "../../infra/config/unifiedConfigStore";
import {
  PORACODE_ACTIVE_CODE_RETENTION_LIST, auditRetiredGlobalRules, autoDistributeGlobalRulesBestEffort,
  discoverGlobalRuleTargets, distributeGlobalRules, readGlobalRulesSource, type GlobalRuleTargetSpec,
} from "../../infra/config/globalRulesDistribute";
import { parseSynHubIdentityHeaders } from "../../shared/contracts/synHubAuthz";
import {
  PRIMARY_WRITER_OFFLINE_MESSAGE, UnifiedConfigCurrentSchema,
  UnifiedConfigErrorCodeSchema, UnifiedConfigRevisionMetaSchema,
  type UnifiedConfigCallerRole, type UnifiedConfigCommitInput, type UnifiedConfigCommittedView,
  type UnifiedConfigCurrent, type UnifiedConfigDomains, type UnifiedConfigErrorCode, type UnifiedConfigRevisionMeta,
} from "../../shared/contracts/unifiedConfig";
import type * as P from "../../shared/protocol";
import { loadRuntimeSettings } from "../config";
import { httpError } from "../db";
import { syncSharedFactsToProjects } from "../harness/sharedFactSync";
import type { DomainRequest, KernelContext } from "./context";
import { OperationFailure } from "./domain";

export interface PrimaryNodeTarget { baseUrl: string; token?: string; nodeId: string }
export type UnifiedConfigWriterContext = Pick<KernelContext, "dir" | "machine" | "nodeConfigs" | "nodeStatus" | "lastNodeStatus">;

export function pickRequestHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof first === "string" ? first.trim() : "";
  return trimmed.length > 0 ? trimmed : undefined;
}

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuidLike = (value?: string | null): boolean => Boolean(value && UUID_LIKE_RE.test(value.trim()));

function osKindFriendlyLabel(osKind?: string | null): string | undefined {
  const norm = (osKind ?? "").trim().toLowerCase();
  if (norm === "wsl") return "WSL 主机";
  if (norm === "mac" || norm === "macos") return "Mac";
  if (norm === "win" || norm === "windows") return "Windows 电脑";
  if (norm === "linux") return "Linux 主机";
  return undefined;
}

function pickFriendlyMachineLabel(opts: { label?: string | null; displayName?: string | null; osKind?: string | null; isLocal?: boolean }): string {
  const cleanLabel = (opts.label ?? "").trim();
  if (cleanLabel && cleanLabel.toLowerCase() !== "local" && !isUuidLike(cleanLabel)) return cleanLabel;
  const byOs = osKindFriendlyLabel(opts.osKind);
  if (byOs) return byOs;
  const cleanDisplay = (opts.displayName ?? "").trim();
  if (cleanDisplay && cleanDisplay.toLowerCase() !== "local" && !isUuidLike(cleanDisplay)) return cleanDisplay;
  return opts.isLocal ? "本机" : "远端设备";
}

function buildFriendlyMachineLabels(ctx: UnifiedConfigWriterContext, targetMachineId: string, primaryWriterMachineId: string) {
  const allNodes = ctx.nodeConfigs();
  const cachedNodes = ctx.lastNodeStatus ?? [];
  const cfgByNodeId = new Map(allNodes.map((n) => [n.nodeId, n]));
  const localCfg = allNodes.find((n) => n.isLocal);
  const machineLabels: Record<string, string> = {};

  const localLabel = pickFriendlyMachineLabel({ label: localCfg?.label, displayName: ctx.machine.displayName, osKind: ctx.machine.osKind, isLocal: true });
  machineLabels[ctx.machine.machineId] = localLabel;
  if (localCfg?.nodeId) machineLabels[localCfg.nodeId] = localLabel;

  for (const node of cachedNodes) {
    const label = pickFriendlyMachineLabel({ label: cfgByNodeId.get(node.nodeId)?.label || node.label, osKind: node.osKind, isLocal: node.isLocal });
    if (node.machineId) machineLabels[node.machineId] = label;
    if (node.nodeId) machineLabels[node.nodeId] = label;
  }
  for (const cfg of allNodes) {
    if (!machineLabels[cfg.nodeId]) machineLabels[cfg.nodeId] = pickFriendlyMachineLabel({ label: cfg.label, isLocal: cfg.isLocal });
  }

  const machineLabel = machineLabels[targetMachineId] ?? (targetMachineId === ctx.machine.machineId ? localLabel : isUuidLike(targetMachineId) ? "本机" : targetMachineId);
  const primaryWriterMachineLabel = machineLabels[primaryWriterMachineId] ??
    (primaryWriterMachineId === ctx.machine.machineId ? localLabel : isUuidLike(primaryWriterMachineId) ? "主写机" : primaryWriterMachineId);
  return { machineLabels, machineLabel, primaryWriterMachineLabel };
}

export function resolveUnifiedConfigCallerRole(ctx: KernelContext, req: DomainRequest): UnifiedConfigCallerRole {
  const parsed = parseSynHubIdentityHeaders(req.headers);
  const engine = ctx.engine as { getLiveRunningTurnIdentity?: (id: string) => { role: UnifiedConfigCallerRole; turnId?: string } | null } | undefined;
  const live = parsed.threadId ? (engine?.getLiveRunningTurnIdentity?.(parsed.threadId) ?? null) : null;
  return live?.role ?? parsed.role ?? "main";
}

/**
 * Synchronous, network-free default primary writer resolution for cold-start shared-domain init:
 * explicit `primaryWriterMachineId` -> `machineRole` -> WSL node ->
 * paired non-WSL without cached WSL peer returns `null` (defer shared init, local-only backfill) -> standalone local.
 */
export function resolveDefaultPrimaryWriterMachineId(
  dir: string,
  machine: Pick<P.MachineDescriptor, "machineId" | "osKind">,
  allNodes: readonly P.MachineNodeConfig[],
  cachedNodes: readonly P.KernelNodeStatus[] = [],
  committed?: UnifiedConfigCommittedView,
): string | null {
  const view = committed ?? readCommittedUnifiedConfig(dir);
  const explicit = view.current?.primaryWriterMachineId ?? view.domains["roles-and-preferences"].primaryWriterMachineId;
  if (explicit) return explicit;
  const runtimeSettings = loadRuntimeSettings(dir);
  const remoteConfigs = allNodes.filter((n) => !n.isLocal);
  if (runtimeSettings.machineRole === "primary") return machine.machineId;
  if (runtimeSettings.machineRole === "secondary") {
    return cachedNodes.find((n) => !n.isLocal && n.machineId)?.machineId ?? remoteConfigs[0]?.nodeId ?? "primary";
  }
  if (machine.osKind === "wsl") return machine.machineId;
  if (remoteConfigs.length > 0) {
    const cachedWslPeer = cachedNodes.find((n) => !n.isLocal && n.osKind === "wsl");
    return cachedWslPeer ? (cachedWslPeer.machineId || cachedWslPeer.nodeId) : null;
  }
  return machine.machineId;
}

export async function resolveUnifiedConfigWriterState(
  ctx: UnifiedConfigWriterContext,
  committed: UnifiedConfigCommittedView,
  probeRemote: boolean,
): Promise<{
  localMachineId: string;
  primaryWriterMachineId: string;
  isPrimaryWriter: boolean;
  primaryWriterOnline: boolean;
  primaryNodeConfig?: PrimaryNodeTarget;
}> {
  const localMachineId = ctx.machine.machineId;
  const runtimeSettings = loadRuntimeSettings(ctx.dir);
  const allNodes = ctx.nodeConfigs();
  const remoteConfigs = allNodes.filter((n) => !n.isLocal);
  const cachedNodes = ctx.lastNodeStatus ?? [];

  type ProbedNodeStatus = Awaited<ReturnType<KernelContext["nodeStatus"]>>["nodes"][number];
  let probedNodes: ProbedNodeStatus[] | null = null;
  const ensureProbedNodes = async (): Promise<ProbedNodeStatus[]> => {
    if (probedNodes !== null) return probedNodes;
    if (remoteConfigs.length === 0) return (probedNodes = []);
    try {
      return (probedNodes = (await ctx.nodeStatus(allNodes)).nodes);
    } catch (err) {
      console.warn("[unifiedConfigRoutes] 检查主写机在线状态失败，按离线处理:", err);
      return (probedNodes = []);
    }
  };

  let primaryWriterMachineId = committed.current?.primaryWriterMachineId ?? committed.domains["roles-and-preferences"].primaryWriterMachineId;
  if (!primaryWriterMachineId) {
    if (runtimeSettings.machineRole === "primary" || ctx.machine.osKind === "wsl") {
      primaryWriterMachineId = localMachineId;
    } else if (runtimeSettings.machineRole === "secondary") {
      primaryWriterMachineId = cachedNodes.find((n) => !n.isLocal && n.machineId)?.machineId ?? remoteConfigs[0]?.nodeId ?? "primary";
    } else if (remoteConfigs.length > 0) {
      const cachedWslPeer = cachedNodes.find((n) => !n.isLocal && n.osKind === "wsl");
      if (cachedWslPeer) {
        primaryWriterMachineId = cachedWslPeer.machineId || cachedWslPeer.nodeId;
      } else {
        const liveNodes = probeRemote || cachedNodes.length === 0 ? await ensureProbedNodes() : cachedNodes;
        const wslPeer = liveNodes.find((n) => !n.isLocal && n.osKind === "wsl");
        if (wslPeer) {
          primaryWriterMachineId = wslPeer.machineId || wslPeer.nodeId;
        } else {
          // Paired non-WSL machine must NOT self-promote while any remote peer is offline/unverified.
          const allRemotesOnline = liveNodes.length > 0 && remoteConfigs.every((rc) =>
            liveNodes.some((n) => !n.isLocal && n.nodeId === rc.nodeId && n.online === true),
          );
          primaryWriterMachineId = allRemotesOnline ? localMachineId : (remoteConfigs[0]?.nodeId ?? "primary");
        }
      }
    } else {
      primaryWriterMachineId = localMachineId;
    }
  }

  if (primaryWriterMachineId === localMachineId) {
    return { localMachineId, primaryWriterMachineId, isPrimaryWriter: true, primaryWriterOnline: true };
  }

  const resolvePrimaryTarget = (matchedNodeId?: string): PrimaryNodeTarget | undefined => {
    const cfg = remoteConfigs.find((n) => n.nodeId === matchedNodeId || n.nodeId === primaryWriterMachineId);
    const baseUrl = cfg?.baseUrl?.trim().replace(/\/+$/, "");
    if (!cfg || !baseUrl) return undefined;
    const token = cfg.token?.trim();
    return { nodeId: cfg.nodeId, baseUrl, ...(token ? { token } : {}) };
  };

  const cachedMatch = cachedNodes.find((n) => !n.isLocal && (n.machineId === primaryWriterMachineId || n.nodeId === primaryWriterMachineId));
  if (!probeRemote && probedNodes === null && cachedMatch) {
    const primaryNodeConfig = resolvePrimaryTarget(cachedMatch.nodeId);
    return { localMachineId, primaryWriterMachineId, isPrimaryWriter: false, primaryWriterOnline: Boolean(cachedMatch.online), ...(primaryNodeConfig ? { primaryNodeConfig } : {}) };
  }

  let primaryWriterOnline = false;
  let primaryNodeConfig = resolvePrimaryTarget(cachedMatch?.nodeId);
  if (remoteConfigs.length > 0) {
    const liveNodes = await ensureProbedNodes();
    const match = liveNodes.find((n) => !n.isLocal && (n.machineId === primaryWriterMachineId || n.nodeId === primaryWriterMachineId));
    primaryWriterOnline = Boolean(match?.online);
    primaryNodeConfig = resolvePrimaryTarget(match?.nodeId) ?? primaryNodeConfig;
  }
  return { localMachineId, primaryWriterMachineId, isPrimaryWriter: false, primaryWriterOnline, ...(primaryNodeConfig ? { primaryNodeConfig } : {}) };
}

export interface AutoSharedFactsSyncStatus {
  ok: boolean;
  updatedProjects: number;
  error?: string;
}

function autoSyncSharedFactsBestEffort(ctx: {
  dir?: string;
  db?: { projects?: () => ReturnType<KernelContext["db"]["projects"]> };
}): AutoSharedFactsSyncStatus | undefined {
  if (!ctx.dir || !ctx.db || typeof ctx.db.projects !== "function") return undefined;
  try {
    const res = syncSharedFactsToProjects({ dataDir: ctx.dir, projects: ctx.db.projects(), dryRun: false });
    return { ok: true, updatedProjects: res.updatedProjects };
  } catch (err) {
    console.warn("[unifiedConfigRoutes] 自动同步公共设施提醒失败（非致命）:", err);
    return { ok: false, updatedProjects: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function pullCommittedFromPrimary(
  ctx: Pick<KernelContext, "dir"> & { db?: Pick<KernelContext["db"], "projects"> },
  primaryNode: PrimaryNodeTarget,
  knownLocalRev?: number,
): Promise<boolean> {
  try {
    const headers: Record<string, string> = { accept: "application/json", "x-syn-unified-config-pull": "1" };
    if (primaryNode.token) headers.authorization = `Bearer ${primaryNode.token}`;
    const res = await fetch(`${primaryNode.baseUrl}/api/settings/unified-config?includeRevisions=false&includeGlobalRules=true`, {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const raw = (await res.json()) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw.initialized !== true || raw.isPrimaryWriter !== true) return false;
    const parsedCurrent = UnifiedConfigCurrentSchema.safeParse(raw.current);
    const parsedDomains = storedDomainsSchema.safeParse(raw.domains);
    if (!parsedCurrent.success || !parsedDomains.success) return false;
    const localCurrentRev = knownLocalRev ?? readCommittedUnifiedConfig(ctx.dir).current?.currentRev ?? 0;
    const current = parsedCurrent.data;
    const mirrorAdapters = () => {
      if (raw.cliAdapterBundle == null) return;
      try { mirrorCliAdapterSyncBundle(ctx.dir, raw.cliAdapterBundle); }
      catch (error) { console.warn("[CLI] 适配器镜像同步失败，保留本地版本", error); }
    };
    if (current.currentRev <= localCurrentRev || current.currentRev <= 0) {
      mirrorAdapters();
      return false;
    }
    const parsedMeta = UnifiedConfigRevisionMetaSchema.safeParse({
      schemaVersion: current.schemaVersion, rev: current.currentRev, parentRev: Math.max(0, current.currentRev - 1),
      updatedAt: current.updatedAt, updatedByMachineId: current.updatedByMachineId, primaryWriterMachineId: current.primaryWriterMachineId,
      ...(current.summary !== undefined ? { summary: current.summary } : {}),
      ...(current.rollbackFromRev !== undefined ? { rollbackFromRev: current.rollbackFromRev } : {}),
      changedDomains: [], globalRulesUpdated: false,
    });
    if (!parsedMeta.success) return false;
    const globalRulesUnavailable = raw.globalRulesUnavailable === true;
    mirrorCommittedRevisionFromPrimary(ctx.dir, {
      current, meta: parsedMeta.data, domains: parsedDomains.data,
      globalRulesMd: typeof raw.globalRulesMd === "string" ? raw.globalRulesMd : "",
      ...(globalRulesUnavailable ? { globalRulesUnavailable: true } : {}),
    });
    mirrorAdapters();
    if (!globalRulesUnavailable) {
      autoDistributeGlobalRulesBestEffort(ctx.dir);
    }
    autoSyncSharedFactsBestEffort(ctx);
    return true;
  } catch (err) {
    console.warn("[unifiedConfigRoutes] 从主写机拉取统一配置快照失败（已忽略，保留本机缓存）:", err);
    return false;
  }
}

export async function forwardUnifiedConfigMutationToPrimary(
  action: "commit" | "rollback",
  primaryNode: PrimaryNodeTarget,
  headers: Record<string, string | string[] | undefined>,
  callerRole: UnifiedConfigCallerRole,
  payload: unknown,
): Promise<{ ok: true; current: UnifiedConfigCurrent; meta: UnifiedConfigRevisionMeta; domains: UnifiedConfigDomains; globalRulesMd: string; globalRulesUnavailable?: boolean }> {
  if (pickRequestHeader(headers, "x-syn-unified-config-forwarded") === "1") {
    throw new UnifiedConfigError("PRIMARY_WRITER_REQUIRED", "仅主写机可执行共享配置提交，请通过主写机转发", 409);
  }
  const forwardHeaders: Record<string, string> = {
    "content-type": "application/json", accept: "application/json", "x-syn-unified-config-forwarded": "1",
    "x-syn-caller-role": pickRequestHeader(headers, "x-syn-caller-role") ?? callerRole,
  };
  if (primaryNode.token) forwardHeaders.authorization = `Bearer ${primaryNode.token}`;
  for (const h of ["x-syn-thread-id", "x-syn-project-id", "x-syn-machine-id"] as const) {
    const val = pickRequestHeader(headers, h);
    if (val) forwardHeaders[h] = val;
  }
  let res: Response;
  try {
    res = await fetch(`${primaryNode.baseUrl}/api/settings/unified-config/${action}`, {
      method: "POST", headers: forwardHeaders, body: JSON.stringify(payload ?? {}), redirect: "error", signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn(`[unifiedConfigRoutes] 转发统一配置 ${action} 至主写机失败:`, err);
    throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503);
  }
  const rawText = await res.text().catch(() => "");
  let parsedBody: Record<string, unknown> = {};
  if (rawText.trim()) {
    try {
      const json = JSON.parse(rawText);
      if (json && typeof json === "object" && !Array.isArray(json)) parsedBody = json as Record<string, unknown>;
    } catch { parsedBody = {}; }
  }
  if (!res.ok) {
    const errObj = parsedBody.error && typeof parsedBody.error === "object" ? (parsedBody.error as { code?: unknown; message?: unknown }) : undefined;
    const rawCode = typeof parsedBody.code === "string" ? parsedBody.code : typeof errObj?.code === "string" ? errObj.code : undefined;
    const fallbackCode: UnifiedConfigErrorCode =
      res.status === 409 ? "REVISION_CONFLICT" : res.status === 403 ? "CONFIG_WRITE_ROLE_FORBIDDEN"
        : res.status === 404 ? "ROLLBACK_TARGET_NOT_FOUND" : res.status === 503 ? "PRIMARY_WRITER_OFFLINE" : "INVALID_CONFIG_INPUT";
    const parsedCode = rawCode ? UnifiedConfigErrorCodeSchema.safeParse(rawCode) : null;
    const code: UnifiedConfigErrorCode = parsedCode?.success ? parsedCode.data : fallbackCode;
    const errMsg = (typeof parsedBody.error === "string" && parsedBody.error) || (typeof parsedBody.message === "string" && parsedBody.message) ||
      (typeof errObj?.message === "string" && errObj.message) || `主写机拒绝请求 (HTTP ${res.status})`;
    const details = parsedBody.details && typeof parsedBody.details === "object" && !Array.isArray(parsedBody.details)
      ? (parsedBody.details as Record<string, unknown>) : undefined;
    throw new UnifiedConfigError(code, errMsg, res.status, details);
  }
  return {
    ok: true,
    current: parsedBody.current as UnifiedConfigCurrent,
    meta: parsedBody.meta as UnifiedConfigRevisionMeta,
    domains: parsedBody.domains as UnifiedConfigDomains,
    globalRulesMd: typeof parsedBody.globalRulesMd === "string" ? parsedBody.globalRulesMd : "",
    ...(parsedBody.globalRulesUnavailable === true ? { globalRulesUnavailable: true } : {}),
  };
}

function assertConfigWriteRoleAllowed(committed: UnifiedConfigCommittedView, callerRole: UnifiedConfigCallerRole, actionDesc = "修改全局统一配置"): void {
  const allowedRoles = committed.domains.permissions.globalConfigWriteRoles ?? ["main"];
  if (!allowedRoles.includes(callerRole)) {
    throw new UnifiedConfigError("CONFIG_WRITE_ROLE_FORBIDDEN", `角色 "${callerRole}" 无权${actionDesc}，仅允许：${allowedRoles.join(", ")}`, 403, { callerRole, allowedRoles });
  }
}

async function forwardAndMirrorPrimaryMutation(
  ctx: Pick<KernelContext, "dir">,
  action: "commit" | "rollback",
  primaryNode: PrimaryNodeTarget,
  headers: Record<string, string | string[] | undefined>,
  callerRole: UnifiedConfigCallerRole,
  payload: unknown,
  knownLocalRev: number,
) {
  let forwarded: Awaited<ReturnType<typeof forwardUnifiedConfigMutationToPrimary>>;
  try {
    forwarded = await forwardUnifiedConfigMutationToPrimary(action, primaryNode, headers, callerRole, payload);
  } catch (err) {
    if (err instanceof UnifiedConfigError && err.statusCode === 409 && err.code === "REVISION_CONFLICT") {
      await pullCommittedFromPrimary(ctx, primaryNode, knownLocalRev);
    }
    throw err;
  }
  mirrorCommittedRevisionFromPrimary(ctx.dir, forwarded);
  if (forwarded.meta.globalRulesUpdated && !forwarded.globalRulesUnavailable) {
    autoDistributeGlobalRulesBestEffort(ctx.dir);
  }
  return forwarded;
}

export async function commitOrForwardSharedUnifiedConfig(
  ctx: UnifiedConfigWriterContext,
  opts: {
    callerRole?: UnifiedConfigCallerRole;
    headers?: Record<string, string | string[] | undefined>;
    buildInput: (committed: UnifiedConfigCommittedView) => UnifiedConfigCommitInput;
    preResolvedPrimaryNode?: PrimaryNodeTarget;
  },
): Promise<{ ok: true; current: UnifiedConfigCurrent; meta: UnifiedConfigRevisionMeta; domains: UnifiedConfigDomains; globalRulesMd: string; globalRulesUnavailable?: boolean }> {
  const callerRole = opts.callerRole ?? "main";
  const committed = readCommittedUnifiedConfig(ctx.dir);
  assertConfigWriteRoleAllowed(committed, callerRole);
  if (opts.preResolvedPrimaryNode) {
    return forwardAndMirrorPrimaryMutation(ctx, "commit", opts.preResolvedPrimaryNode, opts.headers ?? {}, callerRole, opts.buildInput(committed), committed.current?.currentRev ?? 0);
  }
  const writerState = await resolveUnifiedConfigWriterState(ctx, committed, true);
  const input = opts.buildInput(committed);
  if (!writerState.isPrimaryWriter) {
    if (!writerState.primaryWriterOnline || !writerState.primaryNodeConfig) {
      throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503, { machineId: ctx.machine.machineId, primaryWriterMachineId: writerState.primaryWriterMachineId });
    }
    return forwardAndMirrorPrimaryMutation(ctx, "commit", writerState.primaryNodeConfig, opts.headers ?? {}, callerRole, input, committed.current?.currentRev ?? 0);
  }
  return {
    ok: true,
    ...commitUnifiedConfig(ctx.dir, {
      machineId: ctx.machine.machineId, primaryWriterMachineId: writerState.primaryWriterMachineId,
      primaryWriterOnline: writerState.primaryWriterOnline, callerRole, input,
    }),
  };
}

function notifyUnifiedConfigSettingsChanged(ctx: KernelContext, refreshPermissions: boolean): void {
  if (!ctx.bus || !ctx.engine?.meta) return;
  ctx.bus.emit({ type: "settings-updated", settings: ctx.engine.meta.safeSettings() });
  if (refreshPermissions && ctx.db) {
    for (const project of ctx.db.projects()) ctx.bus.emit({ type: "project-updated", project });
    for (const thread of ctx.db.threads()) ctx.bus.emit({ type: "thread-updated", thread });
  }
}

export async function assertUnifiedConfigSharedWriteReady(ctx: KernelContext, callerRole: UnifiedConfigCallerRole): Promise<void> {
  const committed = readCommittedUnifiedConfig(ctx.dir);
  assertConfigWriteRoleAllowed(committed, callerRole);
  const writerState = await resolveUnifiedConfigWriterState(ctx, committed, true);
  if (!writerState.isPrimaryWriter && (!writerState.primaryWriterOnline || !writerState.primaryNodeConfig)) {
    throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503, { machineId: ctx.machine.machineId, primaryWriterMachineId: writerState.primaryWriterMachineId });
  }
}

async function cliAdaptersRoute(ctx: KernelContext, req: DomainRequest) {
  const { sub, data, method } = req;
  const requested = req.url.searchParams.get("provider") ?? undefined;
  const provider = CliAdapterProviderSchema.default("factory").parse(data?.provider ?? requested);
  if (requested !== undefined && requested !== provider) throw httpError(400, "请求中的 CLI 标识不一致");
  if (method === "GET" && !sub) return { ok: true, ...cliAdapterStatus(ctx.dir, provider) };
  if (method !== "POST" || !["write", "verify", "switch"].includes(sub)) throw httpError(404, "未知适配器操作");
  assertOwnerPersonalAction({ caller: req.auth?.caller, headers: req.headers }, "修改或验证 CLI 适配器");
  const state = await resolveUnifiedConfigWriterState(ctx, readCommittedUnifiedConfig(ctx.dir), false);
  const writer = { dataDir: ctx.dir, machineId: ctx.machine.machineId, primaryWriterMachineId: state.primaryWriterMachineId };
  if (!state.isPrimaryWriter || ctx.machine.osKind === "mac") throw httpError(403, "从机仅可读取适配器状态");
  const adapterState = assertAdapterWriter(writer, provider);
  const capabilityId = "settings.unified-config.cli-adapters." + sub;
  const category = "architecture_or_service_switch" as const;
  const caller = req.auth.tokenId;
  const args = {
    machineId: writer.machineId, operation: sub, provider, inputDigest: digestArgs(data),
    activeSha: adapterState.manifest.providers[provider]?.active?.sha256 ?? "builtin", configRev: adapterState.configRev,
  };
  const ticketId = req.current().options.gavelTicketId;
  if (!ticketId || ctx.gavel.getTicket(ticketId)?.status !== "confirmed") {
    throw new GavelRequiredError(ctx.gavel.requestTicket({
      category, capabilityId, caller, args,
      summary: ({ write: "写入", verify: "实机验证", switch: "验证并切换" }[sub] ?? "") +
        " " + provider + " CLI 适配器（" + args.inputDigest.slice(0, 12) + "）",
    }));
  }
  const ticket = ctx.gavel.consumeConfirmedTicket(ticketId, { category, caller, capabilityId, argsDigest: digestArgs(args) });
  ctx.bus.emit({ type: "gavel-resolved", ticket });
  const providerField = CliAdapterProviderSchema.default(provider);
  if (sub === "write") {
    const input = z.strictObject({ provider: providerField, source: z.string().min(1).max(512000) }).parse(data);
    return { ok: true, candidate: writeCliAdapter(writer, input.source, provider) };
  }
  const input = z.strictObject({ provider: providerField, candidate: CliAdapterVersionRefSchema.optional() }).parse(data);
  if (sub === "switch" && !input.candidate) throw httpError(400, "请提供待切换的版本指纹");
  const result = await verifyCliAdapter({
    dataDir: ctx.dir, provider, writer, candidate: input.candidate ?? adapterState.manifest.providers[provider]?.active,
    command: provider === "factory" ? undefined : ctx.entry(provider).command,
    ownGatewayUrl: ctx.control.ownGatewayUrl, switchActive: sub === "switch",
  });
  if (result.switched) {
    await ctx.probing.get(provider)?.catch(() => console.warn(provider, "旧目录探测失败"));
    await ctx.probe(provider).catch(() => console.warn(provider, "切换后刷新模型目录失败"));
  }
  return result;
}

/** Handles `/api/settings/unified-config*` routes delegated from `settingsMcp.ts`. */
export async function handleUnifiedConfigRoute(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { action, method, data } = req;
  try {
    if (action === "cli-adapters") return await cliAdaptersRoute(ctx, req);
    if (!action && method === "GET") {
      const sp = req.url.searchParams;
      const parseBoolParam = (key: string, defaultVal: boolean) => {
        const raw = sp.get(key);
        return raw === null ? defaultVal : raw !== "false" && raw !== "0";
      };
      const includeRevisions = parseBoolParam("includeRevisions", true);
      const includeGlobalRules = parseBoolParam("includeGlobalRules", true);
      const targetMachineId = sp.get("machineId")?.trim() || ctx.machine.machineId;
      let committed = readCommittedUnifiedConfig(ctx.dir);
      const writerState = await resolveUnifiedConfigWriterState(ctx, committed, false);
      if (
        !writerState.isPrimaryWriter && writerState.primaryWriterOnline && writerState.primaryNodeConfig &&
        pickRequestHeader(req.headers, "x-syn-unified-config-pull") !== "1" &&
        await pullCommittedFromPrimary(ctx, writerState.primaryNodeConfig, committed.current?.currentRev ?? 0)
      ) {
        committed = readCommittedUnifiedConfig(ctx.dir);
        notifyUnifiedConfigSettingsChanged(ctx, true);
      }
      const local = readUnifiedConfigLocal(ctx.dir, targetMachineId);
      const { machineLabels, machineLabel, primaryWriterMachineLabel } = buildFriendlyMachineLabels(ctx, targetMachineId, writerState.primaryWriterMachineId);
      return {
        initialized: committed.initialized, current: committed.current, domains: committed.domains,
        ...(includeGlobalRules ? { globalRulesMd: committed.globalRulesMd } : {}),
        ...(writerState.isPrimaryWriter && includeGlobalRules ? { cliAdapterBundle: exportCliAdapterSyncBundle(ctx.dir) } : {}),
        ...(committed.globalRulesUnavailable ? { globalRulesUnavailable: true } : {}), local,
        ...(includeRevisions ? { revisions: listUnifiedConfigRevisions(ctx.dir) } : {}),
        machineId: targetMachineId, machineLabel, machineLabels, machineHomeDir: os.homedir(),
        isPrimaryWriter: writerState.isPrimaryWriter, primaryWriterMachineId: writerState.primaryWriterMachineId,
        primaryWriterMachineLabel, primaryWriterOnline: writerState.primaryWriterOnline,
      };
    }
    if ((action === "commit" || action === "rollback") && method === "POST") {
      const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
      const committed = readCommittedUnifiedConfig(ctx.dir);
      assertConfigWriteRoleAllowed(committed, callerRole);
      const writerState = await resolveUnifiedConfigWriterState(ctx, committed, true);
      if (!writerState.isPrimaryWriter) {
        if (!writerState.primaryWriterOnline || !writerState.primaryNodeConfig) {
          throw new UnifiedConfigError("PRIMARY_WRITER_OFFLINE", PRIMARY_WRITER_OFFLINE_MESSAGE, 503, { machineId: ctx.machine.machineId, primaryWriterMachineId: writerState.primaryWriterMachineId });
        }
        const forwarded = await forwardAndMirrorPrimaryMutation(ctx, action, writerState.primaryNodeConfig, req.headers, callerRole, data, committed.current?.currentRev ?? 0);
        const sharedFactsSync =
          action === "rollback" || forwarded.meta.changedDomains.includes("runtime-and-automation")
            ? autoSyncSharedFactsBestEffort(ctx)
            : undefined;
        req.versions(committed.current, forwarded.current, "unified-config");
        notifyUnifiedConfigSettingsChanged(ctx, true);
        return { ...forwarded, ...(sharedFactsSync ? { sharedFactsSync } : {}) };
      }
      const mutateOpts = { machineId: ctx.machine.machineId, primaryWriterMachineId: writerState.primaryWriterMachineId, primaryWriterOnline: writerState.primaryWriterOnline, callerRole, input: data };
      const saved = action === "commit" ? commitUnifiedConfig(ctx.dir, mutateOpts) : rollbackUnifiedConfig(ctx.dir, mutateOpts);
      const savedCommitted = readCommittedUnifiedConfig(ctx.dir);
      if ((saved.meta.globalRulesUpdated || action === "rollback") && !savedCommitted.globalRulesUnavailable) {
        autoDistributeGlobalRulesBestEffort(ctx.dir);
      }
      const sharedFactsSync =
        action === "rollback" || saved.meta.changedDomains.includes("runtime-and-automation")
          ? autoSyncSharedFactsBestEffort(ctx)
          : undefined;
      req.versions(committed.current, saved.current, "unified-config");
      notifyUnifiedConfigSettingsChanged(ctx, true);
      return {
        ok: true,
        ...saved,
        ...(savedCommitted.globalRulesUnavailable ? { globalRulesUnavailable: true } : {}),
        ...(sharedFactsSync ? { sharedFactsSync } : {}),
      };
    }
    if (action === "local" && method === "PATCH") {
      const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
      assertConfigWriteRoleAllowed(readCommittedUnifiedConfig(ctx.dir), callerRole, "修改本机配置");
      const targetMachineId = req.url.searchParams.get("machineId")?.trim() || ctx.machine.machineId;
      const saved = updateUnifiedConfigLocal(ctx.dir, targetMachineId, data);
      if (data && typeof data === "object" && "claudeOfficialStopped" in (data as Record<string, unknown>)) ctx.invalidateClaudeStatusCache?.();
      notifyUnifiedConfigSettingsChanged(ctx, false);
      return { ok: true, local: saved };
    }
    if (action === "distribute-global-rules" && method === "POST") {
      const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
      assertConfigWriteRoleAllowed(readCommittedUnifiedConfig(ctx.dir), callerRole, "触发全局规则分发");
      const body = (data && typeof data === "object" ? data : {}) as { homeDir?: string; agyHomesDir?: string; targets?: GlobalRuleTargetSpec[]; dryRun?: boolean; sourceContent?: string };
      const dryRun = body.dryRun !== false;
      if (!dryRun) {
        if (body.sourceContent !== undefined) throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "真实分发（dryRun=false）禁止通过请求体覆盖 sourceContent，必须从已提交的统一配置版本读取", 400);
        if (body.targets !== undefined) throw new UnifiedConfigError("INVALID_CONFIG_INPUT", "真实分发（dryRun=false）禁止指定任意 targets，必须提供 homeDir 以仅分发至受支持的 CLI 规则文件", 400);
      }
      const targets = dryRun && Array.isArray(body.targets)
        ? body.targets
        : typeof body.homeDir === "string" && body.homeDir.trim().length > 0
          ? discoverGlobalRuleTargets(body.homeDir.trim(), { ...(body.agyHomesDir ? { agyHomesDir: body.agyHomesDir.trim() } : {}) })
          : null;
      if (!targets) {
        throw new UnifiedConfigError("INVALID_CONFIG_INPUT", dryRun ? "显式触发全局规则分发必须提供 targets 或 homeDir（默认不隐式改动宿主家目录）" : "真实分发（dryRun=false）必须提供显式 homeDir", 400);
      }
      const useBodySource = dryRun && typeof body.sourceContent === "string";
      const result = distributeGlobalRules({ ...(useBodySource ? { sourceContent: body.sourceContent! } : { dataDir: ctx.dir }), targets, dryRun, enforceRuleFileNames: !dryRun });
      let sourceText = "";
      if (useBodySource) sourceText = body.sourceContent!;
      else { try { sourceText = readGlobalRulesSource(ctx.dir) ?? ""; } catch { sourceText = ""; } }
      return { ok: result.errors.length === 0, result, retiredAudit: auditRetiredGlobalRules(sourceText), activeCodeRetentionCount: PORACODE_ACTIVE_CODE_RETENTION_LIST.length };
    }
    if (action === "sync-shared-facts" && method === "POST") {
      const body = (data && typeof data === "object" ? data : {}) as { factIds?: unknown; dryRun?: boolean };
      const dryRun = body.dryRun !== false;
      if (!dryRun) {
        const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
        assertConfigWriteRoleAllowed(readCommittedUnifiedConfig(ctx.dir), callerRole, "同步公共设施提醒至项目文档");
      }
      const factIds = Array.isArray(body.factIds)
        ? body.factIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const result = syncSharedFactsToProjects({
        dataDir: ctx.dir,
        projects: ctx.db.projects(),
        ...(factIds?.length ? { factIds } : {}),
        dryRun,
      });
      return { ok: true, ...result };
    }
  } catch (error) {
    if (error instanceof UnifiedConfigError) return new OperationFailure(error);
    throw error;
  }
  throw httpError(404, "Not found");
}
