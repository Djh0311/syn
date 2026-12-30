import { join, resolve } from "node:path";
import { metadata } from "../../adapters/legacy-magpie/routerStateProjection";
import { isDeprecatedLennySource, LENNY_SOURCES } from "../../shared/gatewayVaultProtocol";
import { CONFLICT_ERROR_CODES } from "../../shared/errorEnvelope";
import { isClaudeTeamProvider } from "../../shared/renewalOwnership";
import { guardAccount } from "../../infra/gateway/redlineGate";
import { resolveMagpieConfigDir } from "../../adapters/legacy-magpie/paths";
import { fail, nonempty, read, rowsOf, type Locations, type Row } from "../../infra/gateway/storage";
import { loadRuntimeSettings } from "../config";
import { SettingsManager } from "../settingsManager";
import { lennyModels } from "../acpEntries";
import { detectClaudeBinary, getClaudeMode, probeClaudeAuth, probeClaudeUsageQuota } from "../claudeAdapter";
import { redactSecrets } from "../../shared/redaction";
import { isLiveFreeModel } from "../../shared/liveModelCurator";
import { resolveOriginalModelVendor } from "../../shared/modelIdentity";
import { getModelRoleTagsSummary } from "../../shared/modelRoleTags";
import {
  GatewayRealtimeStateResponse as GatewayRealtimeStateResponseSchema,
  type AcpEntryDescriptor,
  type AcpModelDescriptor,
  type ClaudeStatus,
  type GatewayMcpImportRequest,
  type GatewayMcpOAuthCompleteRequest,
  type GatewayMcpOAuthStartRequest,
  type GatewayMcpProbeAllRequest,
  type GatewayMcpUpdateRequest,
  type GatewayRealtimeStateResponse,
  type GatewayRoutingResponse,
  type MagpieStatus,
  type SetAccountOrderRequest,
  type SetRoutingStrategyRequest,
  type UpdateModelsRequest,
} from "../../shared/protocol";
import type { GatewayBackend, BackendStatus, GatewayControls } from "./backend";
import { annotateQuotas, compactPlan, quotaTierInfoForAccount } from "../../infra/gateway/ssot";
import { cachedAccounts, claudeQuota, inspectClaudeSnapshot, MIN_VALID_RESET_MS } from "../../infra/gateway/quotas";
import { OwnGatewayBackend, readGatewayStorageId } from "./ownGatewayBackend";
import { inspectSelectorClosure } from "./selectorDiagnostic";
import { canonicalAgent, readSelector, removed, setAccountAutoSwitchInSelector, setVendorAutoSwitchInSelector, updateSelector, type Selector } from "../../infra/gateway/selector";
import { publicField } from "../../infra/gateway/publicField";

export { LENNY_SOURCES };
export {
  AGY_CODEX_STRATEGIES,
  LENNY_STRATEGIES,
  LENNY_AFFINITIES,
  ROUTING_LABELS,
  AFFINITY_LABELS,
} from "../../infra/gateway/ssot";
export type ClaudeStatusOverride = Partial<ClaudeStatus> & { loggedIn: boolean };
export interface GatewayOptions extends Locations {
  backend?: GatewayBackend | "own";
  ownGatewayUrl?: string;
  ownMcpUrl?: string;
  userHome?: string;
  magpieBin?: string;
  accountStrategyPath?: string;
  entriesFile?: string;
  entries?: ReadonlyArray<{ id: string; env?: NodeJS.ProcessEnv }>;
  getEntries?: () => ReadonlyArray<{ id: string; env?: NodeJS.ProcessEnv }>;
  readFleetReport?: () => string | null;
  execFileImpl?: (...args: any[]) => any;
  claudeStatusProvider?: () => ClaudeStatus | ClaudeStatusOverride | Promise<ClaudeStatus | ClaudeStatusOverride>;
  allowClaudeUsageProbe?: boolean;
  onGatewayUpdate?: () => void;
}
export async function auxiliaryAlerts(report: string) {
  const alerts: NonNullable<GatewayRoutingResponse["auxiliaryAlerts"]> = [];
  for (const line of report.split(/\r?\n/)) {
    const detail = /^\s*- 不对劲[：:]\s*(.+)/.exec(line)?.[1];
    const service = detail?.match(/lenny|magpie|3446|mcp/i)?.[0];
    if (service && detail && !alerts.some((a) => a.detail === detail))
      alerts.push({
        id: "fleet-" + alerts.length,
        name: /magpie|lenny/i.test(service) ? "你的账号网关" : service,
        status: "warn",
        detail: detail.replace(/magpie(?:\s*插件)?/gi, "你的账号网关"),
      });
  }
  return alerts;
}
const claudeProbes = new Map<string, { until: number; provider: GatewayOptions["claudeStatusProvider"]; value: Promise<ClaudeStatus> }>();
export type ClaudeAuthHint = "ready" | "logged_out" | "unknown";
export async function localClaudeQuota(options: GatewayOptions, passive = false, authHint?: ClaudeAuthHint) {
  let stopped = false;
  try {
    stopped = new SettingsManager(options.dataDir).read().claudeOfficialStopped === true;
  } catch {
    stopped = false;
  }
  if (stopped) {
    return claudeQuota({ loggedIn: false, stopped: true }, {});
  }
  const file = join(options.dataDir, "gateway/claude-rate-limit.json");
  const record = read<Row | null>(file, {}) ?? {};
  const snap = inspectClaudeSnapshot(record);
  if (passive) {
    if (authHint === "logged_out") {
      return claudeQuota({ loggedIn: false, error: "未登录 Claude CLI" }, record);
    }
    if (authHint === "ready") {
      return claudeQuota({ loggedIn: true }, record);
    }
    return claudeQuota({ loggedIn: false, authUnknown: true }, snap.hasRecord ? record : {});
  }
  const status = async (): Promise<ClaudeStatus> => {
    if (options.claudeStatusProvider) {
      const provided = await options.claudeStatusProvider();
      return {
        installed: provided.installed ?? provided.loggedIn,
        mode: provided.mode ?? "structured",
        ...provided,
      };
    }
    const bin = detectClaudeBinary();
    return bin ? probeClaudeAuth(bin) : { installed: false, loggedIn: false, mode: "structured" };
  };
  const node = JSON.stringify([resolve(options.dataDir), options.machine.machineId]);
  let probe = claudeProbes.get(node);
  if (!probe || probe.until <= Date.now() || probe.provider !== options.claudeStatusProvider) {
    probe = {
      until: Date.now() + 300_000,
      provider: options.claudeStatusProvider,
      value: status().catch(() => ({
        installed: false,
        loggedIn: false,
        mode: "structured" as const,
        error: "无法确认 Claude 登录状态",
      })),
    };
    for (const [key, entry] of claudeProbes) if (entry.until <= Date.now()) claudeProbes.delete(key);
    claudeProbes.set(node, probe);
  }
  const auth = await probe.value;
  const quota = claudeQuota(auth, record);
  const readAt = Date.parse(quota.readAt ?? "");
  if (
    auth.loggedIn &&
    (options.allowClaudeUsageProbe || (!options.claudeStatusProvider && !options.execFileImpl)) &&
    (!quota.pools.length || !Number.isFinite(readAt) || Date.now() - readAt > 600_000)
  ) {
    const bin = detectClaudeBinary();
    if (bin) {
      void probeClaudeUsageQuota(bin, options.dataDir).catch(() => {});
    }
  }
  return quota;
}
export interface PassiveGatewayAccount {
  provider: string; // e.g. "antigravity" | "codex" | "cursor" | "factory" | "devin" | "warp"
  accountId: string;
  alias?: string;
  planLabel?: string;
  planTier?: "ultra" | "max" | "pro" | "plus" | "free" | "unknown";
  state?: string;
  poolRemoved?: boolean;
  monthlyResetHint?: string; // 仅当存在 >=25 天窗口时提取 YYYY-MM-DD，绝不取 5h/7d 限流重置
}
const PASSIVE_TIERS = new Set(["ultra", "max", "pro", "plus", "free", "unknown"] as const);
type PassiveTier = NonNullable<PassiveGatewayAccount["planTier"]>;
const MONTHLY_WINDOW_MINUTES = 25 * 24 * 60;

function asPlanTier(raw: unknown): PassiveTier | undefined {
  return typeof raw === "string" && PASSIVE_TIERS.has(raw as PassiveTier)
    ? (raw as PassiveTier)
    : undefined;
}
function canonicalGatewayProvider(raw: string): string {
  return canonicalAgent(raw.trim().toLowerCase());
}
function isExcludedAccount(provider: string, accountId: string, row?: Record<string, unknown>): boolean {
  if (!provider || !accountId) return true;
  if (isClaudeTeamProvider(provider) || isDeprecatedLennySource(provider)) return true;
  try {
    guardAccount(provider, accountId, row);
    return false;
  } catch {
    return true;
  }
}
function extractMonthlyResetHint(
  windows: ReadonlyArray<{
    id?: string;
    name?: string;
    label?: string;
    period?: string;
    windowMinutes?: number;
    resetsAt?: string | null;
  }>,
): string | undefined {
  for (const w of windows) {
    const minutes =
      typeof w.windowMinutes === "number" && Number.isFinite(w.windowMinutes) ? w.windowMinutes : undefined;
    const text = [w.id, w.name, w.label, w.period].filter(Boolean).join(" ");
    const isRateLimitText = /(?:five_hour|seven_day|\b5\s*h\b|\b7\s*d\b|5\s*小时|7\s*天|5\s*hours?|7\s*days?)/i.test(
      text,
    );
    const isMonthly =
      (minutes !== undefined && minutes >= MONTHLY_WINDOW_MINUTES) ||
      (!isRateLimitText && /(?:month(?:ly)?|月|30\s*d(?:ays?)?|30\s*天)/i.test(text));
    if (!isMonthly || !w.resetsAt || typeof w.resetsAt !== "string") continue;
    const ms = Date.parse(w.resetsAt);
    if (!Number.isFinite(ms) || ms <= MIN_VALID_RESET_MS) continue;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return undefined;
}
export function legacyStatus(s: BackendStatus): MagpieStatus {
  return (
    s.magpie ?? {
      running: s.running,
      installed: s.running,
      gatewayPort: s.port,
      webPort: s.port,
      ownership: s.running ? "external" : "none",
      error: s.detail,
    }
  );
}
export function alignCatalog(enabled: AcpModelDescriptor[] | null, probed: AcpModelDescriptor[]) {
  const key = (id:string) => id.replace(/^lenny(?::model)?\//,"");
  const actual = new Map(probed.map(m => [key(m.modelId), m]));
  return enabled?.map(m => {
    const p = actual.get(key(m.modelId));
    return p ? {...m, ...p, efforts:p.efforts ?? m.efforts} : m;
  }) ?? null;
}
export class GatewayService {
  readonly backend: GatewayBackend;
  readonly ownGatewayUrl?: string;
  readonly ownMcpUrl?: string;
  constructor(private options: GatewayOptions) {
    const runtime = loadRuntimeSettings(options.dataDir);
    const mode = options.backend;
    const ownGatewayUrl = options.ownGatewayUrl ?? process.env.SYN_OWN_GATEWAY_URL ?? runtime.ownGatewayUrl;
    const ownMcpUrl = options.ownMcpUrl ?? process.env.SYN_OWN_MCP_URL ?? runtime.ownMcpUrl;
    if (typeof mode === "object") {
      this.backend = mode;
      return;
    }
    const own = new OwnGatewayBackend(ownGatewayUrl, ownMcpUrl, true, options.dataDir);
    this.ownGatewayUrl = own.gatewayUrl;
    this.ownMcpUrl = own.mcpUrl;
    this.backend = own;
  }
  // Compatibility for synchronous local catalog consumers.
  getEnabledLennyModels() {
    return this.backend.getEnabledLennyModels();
  }
  async modelCatalog(probed: AcpModelDescriptor[]) {
    const enabled = this.getEnabledLennyModels();
    // In own-gateway mode the C3 projection is the sole capability authority.
    // ACP/session output may map a wire id, but must never overwrite efforts,
    // context windows, versions, names, or availability proven by C3.
    const filterEnabled = (list: AcpModelDescriptor[] | null) =>
      list ? list.filter((m) => m.enabled !== false) : null;
    if (enabled instanceof Promise) {
      const models = await enabled;
      // Versioned v0.2.5 gateway responses are authoritative C3 projections.
      // Older/unversioned daemons only provide display metadata, so retain the
      // session-probed wire ids/efforts for backward compatibility.
      if (!this.accountGateway?.lastSnapshotVersion) {
        return filterEnabled(models === null ? null : alignCatalog(models, probed));
      }
      return filterEnabled(models);
    }
    return filterEnabled(enabled === null ? null : alignCatalog(lennyModels(enabled, probed), probed));
  }
  get lastSnapshotVersion(): string | undefined {
    return this.accountGateway?.lastSnapshotVersion;
  }
  get routeMetadataPaths() {
    return {
      config: resolveMagpieConfigDir(this.options),
      stateDir: join(this.options.dataDir, "account-gateway")
    };
  }
  get selectorClosureOptions() {
    return {
      userHome: this.options.userHome,
      magpieConfigDir: this.options.magpieConfigDir,
      lennyDir: this.options.lennyDir,
      accountStrategyPath: this.options.accountStrategyPath,
      magpieBin: this.options.magpieBin,
      hasInjectedCliExecutor: !!this.options.execFileImpl,
      entriesFile: this.options.entriesFile,
      entries: this.options.getEntries ? this.options.getEntries() : this.options.entries,
    };
  }
  get accountGateway() {
    if (this.backend instanceof OwnGatewayBackend) return this.backend;
    return undefined;
  }
  // Read the preimage for account order from the same instance that will
  // receive the write, even when the general routing view is in fallback.
  getAccountRouting() {
    return this.accountGateway?.routingPayload() ?? this.backend.getRouting();
  }
  async routingSnapshot(): Promise<GatewayRoutingResponse | null> {
    try {
      return await (this.accountGateway ? this.accountGateway.routingPayload() : this.backend.getRouting());
    } catch (err) {
      if (!process.env.VITEST) {
        console.warn("[GatewayService] 读取路由快照失败:", err instanceof Error ? err.message : String(err));
      }
      return null;
    }
  }
  async getApiKeyProviders(): Promise<
    Array<{ providerId: string; enabled?: boolean; models?: Array<{ id: string; enabled?: boolean }> }> | null
  > {
    const gw = this.accountGateway;
    if (!gw) return [];
    try {
      const res = await fetch(`${gw.gatewayUrl}/api/api-key-providers`, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { providers?: unknown };
      return Array.isArray(data?.providers) ? data.providers : [];
    } catch (err) {
      if (!process.env.VITEST) {
        console.warn("[GatewayService] 读取 API Key 渠道列表失败:", err instanceof Error ? err.message : String(err));
      }
      return null;
    }
  }
  get accountAdminTarget() {
    const own = this.accountGateway;
    return own?.target ?? "本机 " + resolve(this.routeMetadataPaths.config) + "（状态目录：" + resolve(this.options.dataDir) + "）";
  }
  get accountAdmin() {
    if (this.accountGateway) return this.accountGateway;
    if (!this.backend.accountAdmin) throw Object.assign(Error("当前网关不支持账号管理：" + this.accountAdminTarget), { status: 409 });
    return this.backend.accountAdmin;
  }
  async resolveAccountTarget() { return this.accountGateway?.managedTarget() ?? this.accountAdminTarget; }
  requireAccountGateway() { return this.accountGateway ?? fail("此操作需要自有账号网关", 409); }
  listMcpConnections() {
    return this.backend.listMcpConnections();
  }
  private control<K extends keyof GatewayControls>(method: K): GatewayControls[K] {
    const call = this.backend[method];
    if (!call) fail("当前为兼容网关模式，此操作需要自有账号网关", 409);
    return call.bind(this.backend) as GatewayControls[K];
  }
  async startMcpOAuth(serviceId: string, body?: GatewayMcpOAuthStartRequest) {
    return this.control("startMcpOAuth")(serviceId, body);
  }
  async completeMcpOAuth(body: GatewayMcpOAuthCompleteRequest) {
    return this.control("completeMcpOAuth")(body);
  }
  async getMcpOAuthStatus(serviceId: string) {
    return this.control("getMcpOAuthStatus")(serviceId);
  }
  async logoutMcpService(serviceId: string) {
    return this.control("logoutMcpService")(serviceId);
  }
  async importMcpAuth(req: GatewayMcpImportRequest) {
    return this.control("importMcpAuth")(req);
  }
  async probeAllMcpServices(req: GatewayMcpProbeAllRequest) {
    return this.control("probeAllMcpServices")(req);
  }
  async probeMcpService(serviceId: string) {
    return this.control("probeMcpService")(serviceId);
  }
  async reconnectMcpService(serviceId: string) {
    return this.control("reconnectMcpService")(serviceId);
  }
  async updateMcpService(serviceId: string, patch: GatewayMcpUpdateRequest) {
    return this.control("updateMcpService")(serviceId, patch);
  }
  async getPluginStatuses() {
    return this.control("getPluginStatuses")();
  }
  async collectPluginUsage(sources?: string[], updated = this.options.onGatewayUpdate, accountId?: string) {
    const result = await this.control("collectPluginUsage")(sources, accountId);
    if (result.results.some(row => row.ok && row.wrote)) updated?.();
    return result;
  }
  getMcpHubUrl() {
    return this.backend.getMcpHubUrl?.() ?? null;
  }
  probeStatus() {
    return this.backend.probeStatus();
  }
  ensureRunning() {
    return this.backend.ensureRunning();
  }
  dispose() {
    return this.backend.dispose();
  }
  private readLocalSelectorSafe(): Selector | undefined {
    if (!this.options.dataDir) return undefined;
    try {
      return readSelector(this.options.dataDir);
    } catch (error) {
      console.warn("[GatewayService] 读取本地选号配置失败:", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }
  private async routing(result: ReturnType<GatewayBackend["getRouting"]>): ReturnType<GatewayBackend["getRouting"]> {
    const r = await result;
    const alerts = await auxiliaryAlerts(this.options.readFleetReport?.() ?? "");
    const localSelector =
      r.vendorAutoSwitch === undefined || r.autoSwitchExcluded === undefined
        ? this.readLocalSelectorSafe()
        : undefined;
    return {
      ...r,
      ...(r.vendorAutoSwitch === undefined
        ? { vendorAutoSwitch: localSelector?.vendorAutoSwitch ?? {} }
        : {}),
      ...(r.autoSwitchExcluded === undefined
        ? {
            autoSwitchExcluded: Object.entries(localSelector?.autoSwitchExcluded ?? {}).flatMap(
              ([provider, accounts]) => accounts.map((account) => ({ provider, account })),
            ),
          }
        : {}),
      machine: this.options.machine,
      auxiliaryAlerts: [...(r.auxiliaryAlerts ?? []).filter((a) => !alerts.some((b) => a.id === b.id)), ...alerts],
    };
  }
  getRouting() {
    return this.routing(this.backend.getRouting());
  }
  async getQuotas(passiveClaude = false, claudeAuthHint?: ClaudeAuthHint) {
    const [q, claude] = await Promise.all([
      this.backend.getQuotas(),
      localClaudeQuota(this.options, passiveClaude, claudeAuthHint),
    ]);
    return {...q, machine:this.options.machine, sources:[...q.sources.filter(s=>s.id!=="claude"), ...annotateQuotas([claude])]};

  }
  async getRealtimeState(
    entries: AcpEntryDescriptor[] = [],
    signal?: AbortSignal,
    options: {
      detail?: "summary" | "full";
      includePermissions?: boolean;
      entryId?: string;
      source?: string;
    } = {},
  ): Promise<GatewayRealtimeStateResponse> {
    const detail: "summary" | "full" = options.detail === "full" ? "full" : "summary";
    const includeAllPermissions = detail === "full" || options.includePermissions === true;
    const entryIdFilter = options.entryId?.trim().toLowerCase() || undefined;
    const sourceFilter = options.source?.trim().toLowerCase() || undefined;
    const claudeEntry = entries.find((e) => e.id === "claude");
    const claudeAuthHint: ClaudeAuthHint | undefined =
      claudeEntry?.authState === "logged_out"
        ? "logged_out"
        : claudeEntry?.installed && claudeEntry?.authState === "ready"
          ? "ready"
          : claudeEntry
            ? "unknown"
            : undefined;

    const [statusRes, quotasRes, routingRes, capsRes] = await Promise.allSettled([
      this.probeStatus(),
      this.getQuotas(true, claudeAuthHint),
      this.getRouting(),
      this.accountGateway?.getModelCapabilities(signal) ?? Promise.resolve(null),
    ]);

    const notes: string[] = [
      "以下为实时只读状态信息，仅供判断参考；账号切换与路由策略由网关自动执行，系统不替 AI 做决定。",
    ];
    const addDegradedNote = (prefix: string, error: unknown) => {
      const raw = error instanceof Error ? error.message : String(error);
      const clean = redactSecrets(raw).split(/\r?\n/, 1)[0].slice(0, 160);
      notes.push(clean ? `${prefix}：${clean}` : prefix);
    };

    const status = statusRes.status === "fulfilled" ? statusRes.value : undefined;
    if (statusRes.status === "rejected") {
      addDegradedNote("网关状态探测失败，已降级", statusRes.reason);
    } else if (!status?.running) {
      notes.push(
        status?.detail
          ? `账号网关当前未运行（${redactSecrets(status.detail)}）`
          : "账号网关当前未运行或不可达，部分路由/额度信息可能为空。",
      );
    }

    const quotas = quotasRes.status === "fulfilled" ? quotasRes.value : undefined;
    if (quotasRes.status === "rejected") {
      addDegradedNote("额度快照暂不可用（已优雅降级）", quotasRes.reason);
    }

    const routing = routingRes.status === "fulfilled" ? routingRes.value : undefined;
    if (routingRes.status === "rejected") {
      addDegradedNote("路由策略快照暂不可用（已优雅降级）", routingRes.reason);
    }

    const modelCaps = capsRes.status === "fulfilled" ? capsRes.value : null;
    if (capsRes.status === "rejected") {
      addDegradedNote("模型能力快照暂不可用（已优雅降级）", capsRes.reason);
    }

    let claudeSource = quotas?.sources.find((s) => s.id === "claude");
    if (!claudeSource) {
      claudeSource = await localClaudeQuota(this.options, true, claudeAuthHint).catch(() => undefined);
    }
    const claudeMode = getClaudeMode(this.options.dataDir).mode;
    const claudeAccount = claudeSource?.accounts[0];
    const claudeStopped = Boolean(claudeSource?.health === "paused" && claudeSource.note?.includes("已停订"));
    const claudeSnapshotExpired = Boolean(claudeSource?.stale && claudeSource?.health === "unknown");
    const claudeLoggedIn = !claudeStopped && claudeAuthHint === "ready";

    const routingCooldownBySource = new Map<string, Set<string>>();
    for (const [key, engine] of [
      ["agy", routing?.agy],
      ["codex", routing?.codex],
    ] as const) {
      if (!engine) continue;
      const cooldownSet = new Set<string>();
      for (const row of engine.accounts) {
        if (row.state === "cooldown" || row.pools?.some((p) => p.state === "cooldown")) {
          cooldownSet.add(row.user.toLowerCase());
        }
      }
      routingCooldownBySource.set(key, cooldownSet);
    }

    const rawSources = (quotas?.sources ?? []).filter(
      (s) => !sourceFilter || s.id.toLowerCase() === sourceFilter,
    );
    const sources: GatewayRealtimeStateResponse["sources"] = rawSources.map((s) => {
      const cooldownSet = routingCooldownBySource.get(s.id);
      let availableAccounts = 0;
      let cooldownAccounts = 0;
      let exhaustedAccounts = 0;
      let firstResetText: string | undefined;
      const tierBuckets = new Map<string, { count: number; available: number }>();

      for (const acc of s.accounts) {
        if (acc.available) availableAccounts++;
        if (acc.state === "cooldown" || cooldownSet?.has(acc.id.toLowerCase())) cooldownAccounts++;
        if (acc.state === "exhausted") exhaustedAccounts++;
        if (!firstResetText) {
          firstResetText = acc.windows?.find((w) => w.resetText?.trim())?.resetText?.trim();
        }

        const tier = acc.planLabel ?? acc.plan ?? acc.planTier ?? "unknown";
        const bucket = tierBuckets.get(tier) ?? { count: 0, available: 0 };
        bucket.count++;
        if (acc.available) bucket.available++;
        tierBuckets.set(tier, bucket);
      }

      const tierBreakdown = tierBuckets.size
        ? [...tierBuckets.entries()].map(([tier, b]) => ({ tier, count: b.count, available: b.available }))
        : s.tierBreakdown?.map((t) => ({
            tier: t.planLabel || t.planTier,
            count: t.accountCount,
            available: 0,
          }));

      let limitReason: string | null = null;
      if (s.note?.trim()) {
        limitReason = redactSecrets(s.note.trim()).slice(0, 140);
      } else if (s.accounts.length > 0 && availableAccounts === 0) {
        const suffix = firstResetText ? `（${firstResetText}）` : "";
        if (exhaustedAccounts > 0 && cooldownAccounts > 0) {
          limitReason = `全部账号已耗尽或冷却中${suffix}`;
        } else if (exhaustedAccounts > 0) {
          limitReason = `账号额度已耗尽${suffix}`;
        } else if (cooldownAccounts > 0) {
          limitReason = `账号冷却中${suffix}`;
        } else {
          limitReason = "暂无可用账号";
        }
      } else if (s.stale) {
        limitReason = "额度快照已过期";
      }

      return {
        source: s.id,
        label: s.name,
        health: s.health,
        remainingPct: s.remainingPct,
        bottleneckPct: s.bottleneckPct ?? s.remainingPct ?? null,
        stale: Boolean(s.stale),
        sampledAt: s.readAt ?? null,
        ...(limitReason ? { limitReason } : {}),
        totalAccounts: s.accounts.length,
        availableAccounts,
        cooldownAccounts,
        exhaustedAccounts,
        ...(tierBreakdown?.length ? { tierBreakdown } : {}),
      };
    });

    const nextPools: Record<string, unknown> = {};
    if (routing?.agy?.nextPools?.length && (!sourceFilter || sourceFilter === "agy")) nextPools.agy = routing.agy.nextPools;
    if (routing?.codex?.nextPools?.length && (!sourceFilter || sourceFilter === "codex")) nextPools.codex = routing.codex.nextPools;

    const gatewayRunning = Boolean(status?.running);
    const filteredEntries = entries.filter(
      (e) => !entryIdFilter || e.id.toLowerCase() === entryIdFilter,
    );
    const mappedEntries: GatewayRealtimeStateResponse["entries"] = filteredEntries.map((e) => {
      const enabledModels = e.models.filter((m) => m.enabled !== false).map((m) => m.modelId);
      let available: boolean;
      let limitReason: string | undefined;

      if (e.managedCatalog) {
        available = gatewayRunning && e.capabilitySource === "gateway_snapshot" && enabledModels.length > 0;
        if (!available) {
          if (!gatewayRunning) limitReason = "账号网关未运行";
          else if (e.capabilitySource !== "gateway_snapshot") {
            limitReason = e.probeError ? redactSecrets(e.probeError).slice(0, 140) : "网关模型快照尚未就绪";
          } else {
            limitReason = "无已启用模型";
          }
        }
      } else if (e.id === "claude") {
        const claudeReady = e.installed && e.authState === "ready";
        const claudeSourceSummary = sources.find((s) => s.source === "claude");
        const claudeExhausted = Boolean(
          claudeSource &&
            !claudeSnapshotExpired &&
            (claudeSource.health === "exhausted" ||
              claudeSource.remainingPct === 0 ||
              (claudeSourceSummary
                ? claudeSourceSummary.availableAccounts === 0 && claudeSourceSummary.exhaustedAccounts > 0
                : claudeSource.accounts.some((a) => a.state === "exhausted") &&
                  !claudeSource.accounts.some((a) => a.available))),
        );
        if (!e.installed) {
          available = false;
          limitReason = "CLI 未安装";
        } else if (e.authState === "logged_out") {
          available = false;
          limitReason = "未登录";
        } else if (claudeStopped) {
          available = false;
          limitReason = claudeSourceSummary?.limitReason ?? claudeSource?.note ?? "Claude 官方订阅已停订";
        } else if (claudeReady) {
          if (claudeExhausted) {
            available = false;
            limitReason = "账号额度已耗尽";
          } else {
            available = enabledModels.length > 0 || e.probeSucceeded !== false;
            if (e.probeSucceeded === false) {
              const errText = e.probeError ? redactSecrets(e.probeError).slice(0, 120) : "目录未完全探测";
              limitReason = `已登录可用，目录探测受限（${errText}）`;
            } else if (e.automationAllowed === false) {
              limitReason = "禁止自动化调用";
            }
          }
        } else {
          available = false;
          limitReason =
            e.probeSucceeded === false
              ? (e.probeError ? redactSecrets(e.probeError).slice(0, 120) : "探测失败")
              : claudeSnapshotExpired
                ? "未确认登录或额度快照已过期"
                : (claudeSourceSummary?.limitReason ?? claudeSource?.note ?? "未确认 Claude 登录状态");
        }
      } else if (e.id === "opencode" || /^opencode[:-]/i.test(e.id)) {
        const hasEnabledFreeModel = e.models.some(
          (m) =>
            m.enabled !== false &&
            (m.isFree === true || isLiveFreeModel({ id: m.modelId, displayName: m.name, isFree: m.isFree })),
        );
        available =
          e.installed &&
          e.probeSucceeded !== false &&
          (e.authState !== "logged_out" || hasEnabledFreeModel);
        if (!e.installed) limitReason = "CLI 未安装";
        else if (e.authState === "logged_out" && !hasEnabledFreeModel) limitReason = "未登录";
        else if (e.probeSucceeded === false) {
          limitReason = e.probeError ? redactSecrets(e.probeError).slice(0, 140) : "探测失败";
        } else if (e.automationAllowed === false) {
          limitReason = "禁止自动化调用";
        }
      } else {
        available = e.installed && e.probeSucceeded !== false && e.authState !== "logged_out";
        if (!e.installed) limitReason = "CLI 未安装";
        else if (e.authState === "logged_out") limitReason = "未登录";
        else if (e.probeSucceeded === false) {
          limitReason = e.probeError ? redactSecrets(e.probeError).slice(0, 140) : "探测失败";
        } else if (e.automationAllowed === false) {
          limitReason = "禁止自动化调用";
        }
      }

      const resolvedAuthState =
        e.id === "claude" ? (e.authState ?? (claudeLoggedIn ? "ready" : "unknown")) : e.authState;
      return {
        id: e.id,
        label: e.label,
        available,
        ...(resolvedAuthState !== undefined ? { authState: resolvedAuthState } : {}),
        ...(e.automationAllowed !== undefined ? { automationAllowed: e.automationAllowed } : {}),
        ...(e.capabilitySource ? { capabilitySource: e.capabilitySource } : {}),
        ...(limitReason ? { limitReason } : {}),
        models: enabledModels,
      };
    });

    const stripPrefix = (id: string) => id.replace(/^lenny(?::model)?\//, "");
    type CapOffer = NonNullable<typeof modelCaps>["snapshot"]["offers"][number];
    const offersBySlug = new Map<string, CapOffer[]>();
    for (const offer of modelCaps?.snapshot.offers ?? []) {
      const slug = stripPrefix(offer.displayId);
      const list = offersBySlug.get(slug) ?? [];
      list.push(offer);
      offersBySlug.set(slug, list);
    }

    const modelPermissions: GatewayRealtimeStateResponse["modelPermissions"] = [];
    const seenSlugs = new Set<string>();

    for (const model of routing?.models ?? []) {
      const slug = stripPrefix(model.id);
      seenSlugs.add(slug);
      const offers = offersBySlug.get(slug) ?? [];
      const enabledOffers = model.offers.map((o) => ({
        source: o.source,
        enabled: o.enabled,
        ...(o.calls24h !== undefined ? { calls24h: o.calls24h } : {}),
      }));
      const enabledSourceMap = new Map(enabledOffers.map((o) => [o.source, o.enabled]));
      const deniedSlots = new Set<string>();
      const allowedSourceSet = new Set<string>();

      if (offers.length > 0) {
        for (const o of offers) {
          if (o.entitlement === "denied") {
            deniedSlots.add(`${o.source}:${o.accountKey}`);
          } else if (!enabledSourceMap.has(o.source) || enabledSourceMap.get(o.source) === true) {
            allowedSourceSet.add(o.source);
          }
        }
      } else {
        for (const o of enabledOffers) {
          if (o.enabled) allowedSourceSet.add(o.source);
        }
      }

      modelPermissions.push({
        modelId: model.id,
        allowedSources: [...allowedSourceSet],
        deniedAccounts: deniedSlots.size,
        enabledOffers,
      });
    }

    for (const [slug, offers] of offersBySlug) {
      if (seenSlugs.has(slug)) continue;
      const deniedSlots = new Set<string>();
      const allowedSourceSet = new Set<string>();
      const offerSources = new Set<string>();
      for (const o of offers) {
        offerSources.add(o.source);
        if (o.entitlement === "denied") deniedSlots.add(`${o.source}:${o.accountKey}`);
        else allowedSourceSet.add(o.source);
      }
      modelPermissions.push({
        modelId: offers[0]?.modelId ?? slug,
        allowedSources: [...allowedSourceSet],
        deniedAccounts: deniedSlots.size,
        enabledOffers: [...offerSources].map((source) => ({ source, enabled: true })),
      });
    }

    const scopedPermissions = sourceFilter
      ? modelPermissions.filter(
          (p) =>
            p.allowedSources.some((src) => src.toLowerCase() === sourceFilter) ||
            p.enabledOffers.some((o) => o.source.toLowerCase() === sourceFilter),
        )
      : modelPermissions;
    const outputModelPermissions = includeAllPermissions
      ? scopedPermissions
      : scopedPermissions.filter((p) => p.deniedAccounts > 0);
    if (!includeAllPermissions && scopedPermissions.length > outputModelPermissions.length) {
      notes.push(
        `默认 summary 模式已省略 ${scopedPermissions.length - outputModelPermissions.length} 条无拒绝异常的模型权限明细；需全量请传 detail="full" 或 includePermissions=true。`,
      );
    }

    const roleSummary = getModelRoleTagsSummary();
    const resolveTagVendor = (modelId: string, fallback: string) => {
      const resolved = resolveOriginalModelVendor(modelId);
      return resolved !== "unknown" ? resolved : fallback;
    };
    const modelTags = roleSummary.tags.map((t) => {
      const vendor = resolveTagVendor(t.id, t.vendor);
      return detail === "full"
        ? {
            id: t.id,
            vendor,
            shortTag: t.shortTag,
            roles: [...t.roles],
            ...(t.recommendedEffort ? { recommendedEffort: t.recommendedEffort } : {}),
            ...(t.caution ? { caution: t.caution } : {}),
            ...(t.preferPureLabor ? { preferPureLabor: true } : {}),
            ...(t.avoidFrontend ? { avoidFrontend: true } : {}),
          }
        : {
            id: t.id,
            vendor,
            shortTag: t.shortTag,
            ...(t.recommendedEffort ? { recommendedEffort: t.recommendedEffort } : {}),
            ...(t.preferPureLabor ? { preferPureLabor: true } : {}),
            ...(t.avoidFrontend ? { avoidFrontend: true } : {}),
          };
    });
    const lowCostTestTiers = roleSummary.lowCostTestTiers.map((tier) => ({
      tier: tier.tier,
      label: tier.label,
      modelRef: tier.modelRef,
      ...(tier.recommendedEffort ? { recommendedEffort: tier.recommendedEffort } : {}),
      sensitiveAllowed: tier.sensitiveAllowed,
      note: tier.note,
    }));

    const parsed = GatewayRealtimeStateResponseSchema.parse({
      generatedAt: new Date().toISOString(),
      detail,
      backendMode: this.backend.kind,
      gatewayRunning,
      mcpRunning: Boolean(status?.mcpRunning),
      claude: {
        loggedIn: claudeLoggedIn,
        subscriptionType: claudeAccount?.plan ?? null,
        mode: claudeMode,
      },
      sources,
      ...(Object.keys(nextPools).length > 0 ? { nextPools } : {}),
      entries: mappedEntries,
      modelPermissions: outputModelPermissions,
      modelTags,
      lowCostTestTiers,
      notes,
    });
    return {
      ...parsed,
      ...(parsed.modelTags
        ? {
            modelTags: parsed.modelTags.map((tag) => ({
              ...tag,
              originalVendor: resolveOriginalModelVendor(tag.id),
            })),
          }
        : {}),
    };
  }
  async setRoutingStrategy(req: SetRoutingStrategyRequest) {
    const hasStrategyFields =
      req.routing !== undefined ||
      req.affinity !== undefined ||
      req.lennyChannelOrder !== undefined ||
      req.lennyPausedSources !== undefined;
    const hasAutoSwitchFields =
      (req.vendorAutoSwitch !== undefined && Object.keys(req.vendorAutoSwitch).length > 0) ||
      req.accountAutoSwitch !== undefined;

    if (req.engine !== "lenny" && (hasStrategyFields || !hasAutoSwitchFields)) {
      const own = this.accountGateway;
      if (own) {
        const closure = inspectSelectorClosure({
          ...this.selectorClosureOptions,
          dataDir: this.options.dataDir,
          kernelMode: "own",
          storageMatches: true,
        });
        const configuredMode = closure.override ?? closure.diskMode;
        if (configuredMode && configuredMode !== "own") {
          fail("目标节点内核与选号配置模式不一致。请在空闲窗口按当前配置重启该节点 Syn 内核，重新自检后保存", 409);
        }
        if (closure.hasEntryConflict) {
          fail("入口环境覆盖与当前选号模式或路径不一致，请消除读写分裂后重新自检再保存", 409);
        }
        if (closure.detection.state === "drifted" || closure.detection.state === "blocked") {
          throw Object.assign(
            new Error(
              "选号脚本状态异常（" + closure.detection.state + "：" + closure.detection.reason + "），无法验证有效读者，请恢复或重新应用迁移 #1 后再保存",
            ),
            { status: 409, statusCode: 409, code: CONFLICT_ERROR_CODES.MIGRATION_PENDING },
          );
        }
        const status = await own.probeStatus();
        if (!status.running) fail("自有账号网关不可达，请核对目标节点的服务和地址", 502);
        if (!status.storageId || status.storageId !== readGatewayStorageId(this.options.dataDir))
          fail("账号网关存储身份不符，请核对目标节点的数据目录", 409);
        return this.routing(own.setRoutingStrategy(req, status.storageId));
      }
    }
    if (hasAutoSwitchFields) {
      const own = this.accountGateway;
      if (own) {
        const status = await own.probeStatus();
        if (!status.running) fail("自有账号网关不可达，请核对目标节点的服务和地址", 502);
        if (!status.storageId || status.storageId !== readGatewayStorageId(this.options.dataDir))
          fail("账号网关存储身份不符，请核对目标节点的数据目录", 409);
        return this.routing(own.setRoutingStrategy(req, status.storageId));
      }
      const res = await this.backend.setRoutingStrategy(req);
      if (this.options.dataDir) {
        updateSelector(this.options.dataDir, (s) => {
          if (req.vendorAutoSwitch) {
            for (const [provider, enabled] of Object.entries(req.vendorAutoSwitch)) {
              setVendorAutoSwitchInSelector(s, provider, enabled);
            }
          }
          if (req.accountAutoSwitch) {
            setAccountAutoSwitchInSelector(
              s,
              req.accountAutoSwitch.provider,
              req.accountAutoSwitch.account,
              req.accountAutoSwitch.enabled,
            );
          }
        });
      }
      return this.routing(Promise.resolve(res));
    }
    return this.routing(this.backend.setRoutingStrategy(req));
  }
  async setAccountOrder(req: SetAccountOrderRequest) {
    const own = this.accountGateway;
    if (own) {
      const status = await own.probeStatus();
      if (!status.running) fail("自有账号网关不可达，请核对目标节点的服务和地址", 502);
      if (!status.storageId || status.storageId !== readGatewayStorageId(this.options.dataDir))
        fail("账号网关存储身份不符，请核对目标节点的数据目录", 409);
      return this.routing(own.setAccountOrder(req, status.storageId));
    }
    return this.routing(this.backend.setAccountOrder(req));
  }
  updateModels(req: UpdateModelsRequest) {
    return this.routing(this.backend.updateModels(req));
  }
  listPassiveAccountsForReconcileStrict(): Promise<PassiveGatewayAccount[]> {
    return this.listPassiveAccountsForReconcile({ strict: true });
  }
  async listPassiveAccountsForReconcile(options?: { strict?: boolean }): Promise<PassiveGatewayAccount[]> {
    const strict = options?.strict === true;
    const own = this.accountGateway;
    if (own) {
      const [accountsRes, quotasRes] = await Promise.allSettled([own.listAccounts(), own.getQuotas()]);
      if (strict) {
        if (accountsRes.status === "rejected") {
          throw accountsRes.reason instanceof Error
            ? accountsRes.reason
            : new Error(String(accountsRes.reason ?? "账号网关账号列表读取失败"));
        }
        if (quotasRes.status === "rejected") {
          throw quotasRes.reason instanceof Error
            ? quotasRes.reason
            : new Error(String(quotasRes.reason ?? "账号网关状态读取失败"));
        }
      }
      if (accountsRes.status === "fulfilled" || quotasRes.status === "fulfilled") {
        const merged = new Map<string, PassiveGatewayAccount>();
        if (quotasRes.status === "fulfilled") {
          for (const source of quotasRes.value.sources) {
            if (source.kind === "claude" || isClaudeTeamProvider(source.id) || isDeprecatedLennySource(source.id)) {
              continue;
            }
            const provider = canonicalGatewayProvider(source.id);
            if (isClaudeTeamProvider(provider) || isDeprecatedLennySource(provider)) continue;
            for (const qa of source.accounts) {
              const accountId = qa.id.trim();
              if (isExcludedAccount(provider, accountId, qa as unknown as Record<string, unknown>)) continue;
              const key = `${provider}/${accountId.toLowerCase()}`;
              const tierInfo = quotaTierInfoForAccount(provider, qa.planLabel ?? qa.plan);
              const planLabel =
                qa.planLabel ??
                compactPlan(qa.plan) ??
                (tierInfo.planLabel !== "未知" ? tierInfo.planLabel : undefined);
              const planTier = asPlanTier(qa.planTier ?? tierInfo.planTier);
              const monthlyResetHint = extractMonthlyResetHint(qa.windows ?? []);
              merged.set(key, {
                provider,
                accountId,
                ...(planLabel ? { planLabel } : {}),
                ...(planTier ? { planTier } : {}),
                state: qa.state,
                ...(qa.state === "off" ? { poolRemoved: true } : {}),
                ...(monthlyResetHint ? { monthlyResetHint } : {}),
              });
            }
          }
        }
        if (accountsRes.status === "fulfilled") {
          for (const acc of accountsRes.value.accounts) {
            if (acc.renewalOwner === "claude-cli") continue;
            const provider = canonicalGatewayProvider(acc.agent);
            const accountId = acc.email.trim();
            if (isExcludedAccount(provider, accountId, acc as unknown as Record<string, unknown>)) continue;
            const key = `${provider}/${accountId.toLowerCase()}`;
            const prev = merged.get(key);
            const alias = acc.alias ? (publicField(acc.alias) ?? undefined) : undefined;
            const poolRemoved = Boolean(acc.poolRemoved);
            merged.set(key, {
              ...prev,
              provider,
              accountId,
              ...(alias ? { alias } : {}),
              poolRemoved,
              state: poolRemoved ? "off" : prev?.state,
            });
          }
        }
        return [...merged.values()];
      }
      if (strict) {
        throw new Error("自有账号网关不可用");
      }
    }
    return this.readPassiveCachedAccounts();
  }
  private readPassiveCachedAccounts(): PassiveGatewayAccount[] {
    const config = resolveMagpieConfigDir(this.options);
    const quotas = read<Record<string, Row>>(join(config, "quotas.json"), {});
    let plugins: Row[] = [];
    try {
      plugins = rowsOf(
        metadata(config, "plugin-providers.json", {
          id: true,
          accounts: {
            accountId: true,
            alias: true,
            first: true,
            on: true,
            plan: true,
            subscriptionType: true,
            lapsed: true,
            needsLogin: true,
            listError: true,
          },
        }),
      );
    } catch {
      plugins = [];
    }
    let providers: Row[] = [];
    try {
      const data = metadata(config, "providers.json", {
        providers: { id: true, accountNames: { "*": true } },
      });
      providers = rowsOf(data?.providers);
    } catch {
      providers = [];
    }
    let selector: ReturnType<typeof readSelector> | undefined;
    try {
      selector = readSelector(this.options.dataDir);
    } catch {
      selector = undefined;
    }
    const agyQuotas = read<Record<string, Row>>(
      join(config, "plugins/lenny-subscriptions/state/agy-quotas.json"),
      {},
    );
    const rows = cachedAccounts(quotas, plugins, undefined, agyQuotas);
    const out: PassiveGatewayAccount[] = [];
    for (const row of rows) {
      const rawAgent = nonempty(row.agent) ? row.agent.trim() : "";
      const accountId = nonempty(row.user) ? row.user.trim() : "";
      const provider = canonicalGatewayProvider(rawAgent);
      if (isExcludedAccount(provider, accountId, row)) continue;
      const p = providers.find((item) => {
        const pid = nonempty(item.id) ? canonicalGatewayProvider(item.id) : "";
        return pid === provider;
      });
      const configuredAlias = Object.entries(p?.accountNames ?? {}).find(
        ([k]) => k.toLowerCase() === accountId.toLowerCase(),
      )?.[1];
      const alias = publicField(configuredAlias ?? row.alias) ?? undefined;
      const isRemoved = selector
        ? removed(selector, provider, accountId) || removed(selector, rawAgent, accountId)
        : false;
      const poolRemoved = row.on === false || isRemoved;
      const state = poolRemoved ? "off" : row.needsLogin || row.lapsed ? "needsLogin" : undefined;
      const rawPlan = nonempty(row.plan)
        ? row.plan
        : nonempty(row.subscriptionType)
          ? row.subscriptionType
          : undefined;
      const tierInfo = rawPlan ? quotaTierInfoForAccount(provider, rawPlan) : undefined;
      const planLabel =
        (tierInfo && tierInfo.planLabel !== "未知" ? tierInfo.planLabel : compactPlan(rawPlan)) ?? undefined;
      const planTier = asPlanTier(tierInfo?.planTier);
      const monthlyResetHint = extractMonthlyResetHint(rowsOf(row.windows));
      out.push({
        provider,
        accountId,
        ...(alias ? { alias } : {}),
        ...(planLabel ? { planLabel } : {}),
        ...(planTier ? { planTier } : {}),
        ...(state ? { state } : {}),
        ...(poolRemoved ? { poolRemoved } : {}),
        ...(monthlyResetHint ? { monthlyResetHint } : {}),
      });
    }
    return out;
  }
}
