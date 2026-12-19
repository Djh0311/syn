import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectMigrationDiagnostics, type MigrationName } from "../../adapters/external-bridges/lennyMigrationBridge";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { readApiKeyProviderMetadataUnlocked } from "../../infra/gateway/credentialBundleOwner";
import { parseApiKeyModelId, PURE_LABOR_POOL_PROVIDER_ID } from "../../shared/contracts/apiKeyProviders";
import * as P from "../../shared/protocol";
import { hasPrebakedEffortModelId } from "../../shared/modelIdentity";
import { doctorOrigin } from "../../shared/remoteClient";
import type { AcpEngine } from "../acpEngine";
import { agyCatalogModels, describe, entries, lennyModels, type Entry } from "../acpEntries";
import { applyDevinCatalogEfforts } from "../agent/modelCatalog";
import { createCliAuthWatcher, type CliAuthWatcher, type DirectCliAuthEntryId } from "../agent/cliAuthWatch";
import { applyEntryModelVisibility } from "../agent/opencodeAuth";
import type { ObservedNodeAlert } from "../alerts/alertStateStore";
import { inspectEntryModelEnablement, isEntryModelDisabled } from "../gateway/modelEnablementGuard";
import {
  detectClaudeBinary,
  getClaudeMode,
  normalizeModelId,
  probeClaudeAuth,
  probeClaudeCapabilities,
  splitModelEffort,
} from "../claudeAdapter";
import { isReadOnlyMachine, loadRuntimeSettings } from "../config";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { withModuleFileLock } from "../moduleHost";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { GatewayService, legacyStatus } from "../gateway/gatewayService";
import { DEFAULT_OWN_GATEWAY_URL } from "../gateway/ownGatewayBackend";
import { UpgradeService, type UpgradeOptions } from "../gateway/upgradeService";
import { AgentAutoUpdater, registerAgentUpdateCapabilities } from "../gateway/agentAutoUpdater";
import type { CapabilityDefinition } from "../capabilityRegistry";
import type { JobQueue } from "../jobQueue";
import type { RenewalStore } from "../memory/renewals";
import type { ModuleRegistry } from "../moduleRegistry";
import type { SettingsManager } from "../settingsManager";
import type { TerminalManager } from "../terminalManager";
import type { KernelOptions } from "../modules/context";

interface CachedEntryCatalog {
  schemaVersion?: number;
  models: P.AcpModelDescriptor[];
  defaultModelId?: string;
  version?: string;
  updatedAt: string;
}

export interface GatewayDomainDeps {
  db: IndexDb;
  dir: string;
  machine: P.MachineDescriptor;
  bus: EventBus;
  settings: SettingsManager;
  commands: ModuleRegistry;
  options: KernelOptions;
  getCatalog: () => Map<string, Entry>;
  setCatalog: (next: Map<string, Entry>) => void;
  entry: (id: string) => Entry;
  descriptors: () => P.AcpEntryDescriptor[];
  getEngine: () => AcpEngine;
  getTerminals: () => TerminalManager;
  getDeleting: () => Set<string>;
  getJobs: () => JobQueue;
  getRenewals: () => RenewalStore | undefined;
  getMemoryOptional: (relPath: string) => string | null;
  getUsageSummary: (range: P.UsageRange) => ReturnType<NonNullable<KernelOptions["usageService"]>["getSummary"]>;
  usageRange: ReturnType<typeof P.UsageRange.default>;
  notify: (req: P.CreateNotificationRequest) => void;
  isClosing: () => boolean;
  definitions?: CapabilityDefinition[];
}

export interface GatewayDomain {
  readonly control: GatewayService;
  readonly gateway: Pick<
    GatewayService,
    "getQuotas" | "getRouting" | "setRoutingStrategy" | "setAccountOrder" | "updateModels"
  > &
    Partial<Pick<GatewayService, "getEnabledLennyModels" | "listMcpConnections">>;
  readonly gatewayInitError: unknown;
  readonly upgrades: Pick<UpgradeService, "getUpgrades" | "stageAndVerify" | "rollback">;
  readonly agentUpdater: AgentAutoUpdater;
  readonly cliAuthWatch: CliAuthWatcher;
  listCliAuthAlerts(): ObservedNodeAlert[];
  refreshCliAuthAlerts(): Promise<ObservedNodeAlert[]>;
  reportCliAuthExpiredSignal(entryId: DirectCliAuthEntryId, detail?: string): void;
  registerAgentUpdateCapabilities(definitions: CapabilityDefinition[]): void;
  dispose(): void;
  readonly probing: Map<string, Promise<P.AcpEntryDescriptor>>;
  isClaudeOfficialStopped(): boolean;
  invalidateClaudeStatusCache(): void;
  claudeStatus(): Promise<P.ClaudeStatus>;
  gatewayStatus(): Promise<P.GatewayStatusResponse>;
  claudeTerminal(projectId: string, args: string[], title: string, threadId?: string): unknown;
  syncLenny(): Promise<void>;
  probe(id: string): Promise<P.AcpEntryDescriptor>;
  resolveManagedModel(
    id: string,
    requested?: string | null,
    sessionCurrentModel?: string,
    requestedEffort?: string | null,
    projectContext?: {
      projectName?: string | null;
      projectCwd?: string | null;
      kbDir?: string | null;
      additionalSources?: readonly { projectName?: string | null; projectCwd?: string | null; label?: string | null }[] | null;
    },
  ): Promise<{
    modelId?: string;
    skippedEffort?: string;
    effortNote?: string;
    error?: string;
    code?: string;
    status?: number;
  }>;
  startBackgroundTasks(): void;
}

/**
 * Thin gateway domain facade delegating gateway operations to `src/kernel/gateway/*`,
 * managing Singleflight-cached `claudeStatus()` (with RC-05 0ms stopped short-circuit),
 * local model catalog persistence cache, and Lenny drift watch.
 */
export function createGatewayDomain(deps: GatewayDomainDeps): GatewayDomain {
  const { db, dir, machine, bus, settings, commands, options, entry, descriptors, notify } = deps;
  const readOnly = () => isReadOnlyMachine(dir);

  const entriesStorage = createModuleStorage(dir, "entries");
  const catalogCachePath = entriesStorage.resolve("catalog-cache.json");

  function readCatalogCache(): Record<string, CachedEntryCatalog> {
    try {
      if (!fs.existsSync(catalogCachePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(catalogCachePath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, CachedEntryCatalog>)
        : {};
    } catch (error) {
      console.warn("读取 catalog-cache.json 失败:", error);
      return {};
    }
  }

  function clearCatalogCacheEntries(ids?: readonly string[]): void {
    if (options.entries || readOnly()) return;
    try {
      withModuleFileLock(entriesStorage, "catalog-cache.json", () => {
        const current = readCatalogCache();
        const keys = ids?.length ? ids : Object.keys(current);
        let changed = false;
        for (const id of keys) {
          if (id in current) {
            delete current[id];
            changed = true;
          }
        }
        if (changed) entriesStorage.writeJson("catalog-cache.json", current);
      });
    } catch (error) {
      console.warn("清理 catalog-cache.json 失败:", error);
    }
  }

  function persistCatalogCache(id: string, item: Pick<Entry, "models" | "defaultModelId" | "version">): void {
    if (options.entries || readOnly() || !item.models.length) return;
    try {
      withModuleFileLock(entriesStorage, "catalog-cache.json", () => {
        const current = readCatalogCache();
        current[id] = {
          schemaVersion: 2,
          models: item.models,
          ...(item.defaultModelId ? { defaultModelId: item.defaultModelId } : {}),
          ...(item.version ? { version: item.version } : {}),
          updatedAt: new Date().toISOString(),
        };
        entriesStorage.writeJson("catalog-cache.json", current);
      });
    } catch (error) {
      console.warn("写入 catalog-cache.json 失败:", error);
    }
  }

  function activeClaudeBinary() {
    const claude = deps.getCatalog().get("claude");
    return claude?.installed ? claude.command : detectClaudeBinary();
  }

  function isClaudeOfficialStopped(): boolean {
    try {
      return settings.read().claudeOfficialStopped === true;
    } catch (err) {
      console.warn("读取 claudeOfficialStopped 设置失败:", err);
      return false;
    }
  }

  const claudeStatusCache = new SingleflightSwrCache<string, P.ClaudeStatus>({
    ttlMs: 60_000,
    swr: false,
    maxEntries: 8,
  });

  function invalidateClaudeStatusCache(): void {
    claudeStatusCache.clear();
  }

  async function claudeStatus(): Promise<P.ClaudeStatus> {
    const bin = activeClaudeBinary();
    // RC-05: 0ms short-circuit without spawning any claude child process when stopped.
    if (isClaudeOfficialStopped()) {
      return {
        installed: Boolean(bin),
        ...(bin ? { binaryPath: bin } : {}),
        loggedIn: false,
        subscriptionType: "已停订",
        error: null,
        ...getClaudeMode(dir),
        lastRateLimits: undefined,
      };
    }

    const cacheKey = bin ? `bin:${bin}` : "missing";
    const auth = bin
      ? await claudeStatusCache.getOrLoad(cacheKey, () => probeClaudeAuth(bin))
      : { installed: false, loggedIn: false };

    let lastRateLimits: P.ClaudeStatus["lastRateLimits"];
    try {
      const contents = fs.readFileSync(path.join(dir, "gateway/claude-rate-limit.json"), "utf8");
      lastRateLimits = P.ClaudeStatus.shape.lastRateLimits.parse(JSON.parse(contents));
    } catch {
      /* Optional snapshot can be absent or mid-write. */
    }
    return { ...auth, ...getClaudeMode(dir), lastRateLimits };
  }

  let gatewayInitError: unknown;
  const runtimeSettings = loadRuntimeSettings(dir);
  const backendMode = process.env.SYN_GATEWAY_BACKEND ?? runtimeSettings.gatewayBackend;
  const gatewayOptions = {
    dataDir: dir,
    machine,
    entriesFile: options.entriesFile,
    getEntries: () => Array.from(deps.getCatalog().values()),
    onGatewayUpdate: () => bus.emit({ type: "gateway-updated", at: new Date().toISOString() }),
    readFleetReport: (() => {
      let cached: { at: number; value: string | null } | undefined;
      return () => {
        if (process.env.VITEST) return deps.getMemoryOptional("在跑的东西.md");
        const ts = Date.now();
        if (cached && ts - cached.at < 1000) return cached.value;
        const value = deps.getMemoryOptional("在跑的东西.md");
        cached = { at: ts, value };
        return value;
      };
    })(),
    claudeStatusProvider: claudeStatus,
    allowClaudeUsageProbe: !options.entries,
  };

  let control: GatewayService;
  try {
    if (
      !(options.gatewayService instanceof GatewayService) &&
      backendMode === "own"
    ) {
      for (const url of [
        process.env.SYN_OWN_GATEWAY_URL ?? runtimeSettings.ownGatewayUrl,
        process.env.SYN_OWN_MCP_URL ?? runtimeSettings.ownMcpUrl,
      ]) {
        if (url) doctorOrigin(url);
      }
    }
    control =
      options.gatewayService instanceof GatewayService
        ? options.gatewayService
        : new GatewayService({ ...gatewayOptions });
  } catch (error) {
    gatewayInitError = error;
    console.warn("GatewayService 初始化失败，保持 own 网关模式降级启动:", error);
    control = new GatewayService({
      ...gatewayOptions,
      backend: "own",
      ownGatewayUrl: DEFAULT_OWN_GATEWAY_URL,
      ownMcpUrl: "http://127.0.0.1:3450",
    });
  }
  const gateway = options.gatewayService ?? control;

  let lennyDriftAlert: { signature: string; names: MigrationName[] } | undefined;
  function resolveLennyDriftNotifications(exceptKey?: string) {
    for (const item of db
      .notifications()
      .filter((n) => !n.resolved && n.dedupKey?.startsWith("lenny.drift:") && n.dedupKey !== exceptKey)) {
      const notification = db.updateNotification(item.notificationId, { resolved: true });
      bus.emit({ type: "notification-resolved", notification });
    }
  }

  async function checkLennyDrift() {
    try {
      if (deps.isClosing() || readOnly()) return;
      const home = path.resolve(
        control.selectorClosureOptions.userHome ?? process.env.HOME ?? os.homedir(),
      );
      const lennyRoot = path.resolve(
        control.selectorClosureOptions.lennyDir ??
          process.env.LENNY_HOME ??
          path.join(home, ".local/share/lenny"),
      );
      if (!fs.existsSync(lennyRoot)) {
        lennyDriftAlert = undefined;
        return;
      }
      const diagnostics = await inspectMigrationDiagnostics({
        home,
        lennyRoot,
        dataDir: path.resolve(dir),
        backupRoot: path.resolve(dir, "modules", "migrations", "backups"),
        platform: process.platform,
      });
      const watched = diagnostics.items.filter(
        (item) => item.name === "pi_gateway_cutover" || item.name === "agy_native_refresh",
      );
      const drifted = watched.filter((item) => item.state === "drifted");
      if (!drifted.length) {
        const byName = new Map(watched.map((item) => [item.name, item]));
        if (lennyDriftAlert?.names.every((name) => byName.get(name)?.state === "matched")) {
          lennyDriftAlert = undefined;
          resolveLennyDriftNotifications();
        }
        return;
      }
      const signature = drifted
        .map((item) => item.name)
        .sort()
        .join("|");
      if (lennyDriftAlert?.signature === signature) return;
      lennyDriftAlert = { signature, names: drifted.map((item) => item.name) };
      const signatureHash = createHash("sha256").update(signature).digest("hex").slice(0, 16);
      const dedupKey = "lenny.drift:" + signatureHash;
      resolveLennyDriftNotifications(dedupKey);
      const driftedNames = drifted.map((item) => item.name).join("、");
      if (deps.isClosing()) return;
      notify({
        dedupKey,
        title: "Lenny 网关补丁已漂移",
        message: `检测到 Lenny 同步覆盖了 Syn 网关补丁（${driftedNames}），本机 Lenny 可能报登录失效。请执行恢复补丁以切回 Syn 自建网关。`,
        level: "error",
      });
    } catch (err) {
      console.warn("checkLennyDrift 检查失败:", err);
    }
  }

  function isPureLaborCatalogModel(modelId: string, desc?: Pick<P.AcpModelDescriptor, "apiKeyGroup">): boolean {
    if (desc?.apiKeyGroup === "pure_labor") return true;
    const parsed = parseApiKeyModelId(modelId);
    if (!parsed) return false;
    if (parsed.providerId === PURE_LABOR_POOL_PROVIDER_ID) return true;
    if (desc?.apiKeyGroup === "standard") return false;
    try {
      return readApiKeyProviderMetadataUnlocked(dir).some(
        (p) => p.providerId === parsed.providerId && p.group === "pure_labor",
      );
    } catch (err) {
      void err;
      return false;
    }
  }

  let rawProbedModels: P.AcpModelDescriptor[] = [];
  let rawDefaultModelId: string | undefined;
  let lastKnownApiKeyDisabled: string[] = [];
  let lastKnownRoutingDisabled: string[] = [];
  async function syncLenny() {
    try {
      const backing = Array.from(deps.getCatalog().values()).find((e) => e.id === "lenny");
      if (!backing) return;
      let managed;
      if (gateway instanceof GatewayService) managed = await gateway.modelCatalog(rawProbedModels);
      else {
        const enabled = gateway.getEnabledLennyModels?.();
        managed =
          enabled instanceof Promise
            ? await enabled
            : enabled == null
              ? null
              : lennyModels(enabled, rawProbedModels);
      }
      const rawCatalog = managed ?? rawProbedModels;
      const models = rawCatalog.filter((m) => m.enabled !== false);
      const disabledSet = new Set<string>();
      for (const m of rawCatalog) {
        if (m.enabled === false) disabledSet.add(m.modelId);
      }
      const gwAny = gateway as {
        getApiKeyProviders?: () => Promise<
          Array<{ providerId: string; enabled?: boolean; models?: Array<{ id: string; enabled?: boolean }> }> | null
        >;
        routingSnapshot?: () => Promise<{
          models?: Array<{ id: string; offers: Array<{ enabled: boolean }> }>;
        } | null>;
      };
      const canQueryLiveGatewayMetadata =
        managed != null && (!(gateway instanceof GatewayService) || Boolean(gateway.lastSnapshotVersion));
      if (canQueryLiveGatewayMetadata) {
        const [providersRes, routingRes] = await Promise.all([
          typeof gwAny.getApiKeyProviders === "function"
            ? gwAny.getApiKeyProviders().catch((err) => {
                console.warn("[syncLenny] 读取 API Key 渠道禁用模型失败:", err instanceof Error ? err.message : String(err));
                return null;
              })
            : Promise.resolve(undefined),
          typeof gwAny.routingSnapshot === "function"
            ? gwAny.routingSnapshot().catch((err) => {
                console.warn("[syncLenny] 读取路由禁用模型失败:", err instanceof Error ? err.message : String(err));
                return null;
              })
            : Promise.resolve(undefined),
        ]);
        if (Array.isArray(providersRes)) {
          const nextApiKeyDisabled: string[] = [];
          for (const p of providersRes) {
            if (p.enabled === false) continue;
            for (const m of p.models ?? []) {
              if (m.enabled === false && m.id) {
                nextApiKeyDisabled.push(m.id, `apikey/${p.providerId}/${m.id}`);
              }
            }
          }
          lastKnownApiKeyDisabled = nextApiKeyDisabled;
        }
        if (routingRes && Array.isArray(routingRes.models)) {
          const nextRoutingDisabled: string[] = [];
          for (const rm of routingRes.models) {
            if (rm.offers.length > 0 && rm.offers.every((o) => o.enabled === false)) {
              nextRoutingDisabled.push(rm.id);
            }
          }
          lastKnownRoutingDisabled = nextRoutingDisabled;
        }
        for (const id of lastKnownApiKeyDisabled) disabledSet.add(id);
        for (const id of lastKnownRoutingDisabled) disabledSet.add(id);
      }
      const activeKeys = new Set<string>();
      for (const m of models) {
        const lower = m.modelId.trim().toLowerCase();
        const bare = lower.replace(/^lenny(?::model)?\//i, "");
        if (lower) activeKeys.add(lower);
        if (bare) {
          activeKeys.add(bare);
          activeKeys.add(`lenny/${bare}`);
          activeKeys.add(`lenny:model/${bare}`);
        }
      }
      for (const candidate of [...disabledSet]) {
        const lower = candidate.trim().toLowerCase();
        const bare = lower.replace(/^lenny(?::model)?\//i, "");
        if (activeKeys.has(lower) || activeKeys.has(bare)) {
          disabledSet.delete(candidate);
        }
      }
      const snapshotVersion =
        models.find((m) => m.snapshotVersion)?.snapshotVersion ??
        (gateway instanceof GatewayService ? gateway.lastSnapshotVersion : undefined);
      Object.assign(backing, {
        models,
        disabledModelIds: [...disabledSet],
        managedCatalog: managed != null,
        ...(managed != null
          ? {
              probeSucceeded: true,
              probeError: null,
              capabilitySource: "gateway_snapshot" as const,
              ...(snapshotVersion ? { snapshotVersion } : {}),
            }
          : {}),
        defaultModelId:
          managed == null
            ? rawDefaultModelId
            : (models.find(
                (m) =>
                  m.modelId === rawDefaultModelId &&
                  !parseApiKeyModelId(m.modelId) &&
                  m.isApiKeyModel !== true &&
                  !isPureLaborCatalogModel(m.modelId, m),
              )?.modelId ??
              models.find(
                (m) =>
                  !parseApiKeyModelId(m.modelId) &&
                  m.isApiKeyModel !== true &&
                  !isPureLaborCatalogModel(m.modelId, m),
              )?.modelId),
      });
    } catch (error) {
      const backing = Array.from(deps.getCatalog().values()).find((e) => e.id === "lenny");
      if (backing) {
        backing.models = [];
        delete backing.defaultModelId;
        delete (backing as Entry & { disabledModelIds?: string[] }).disabledModelIds;
        backing.managedCatalog = true;
        backing.probeSucceeded = false;
        backing.probeError = error instanceof Error ? error.message : "Lenny 模型目录读取失败";
        backing.capabilitySource = "probe_failed";
      }
      console.warn("读取 Lenny 模型目录失败，已将 Lenny 标为不可执行");
    }
  }

  function hydrateCatalogDefaults(catalogMap: Map<string, Entry>): void {
    if (options.entries) return;
    const cachedCatalog = readCatalogCache();
    for (const item of catalogMap.values()) {
      const cached = cachedCatalog[item.id];
      const versionMatches = !item.version || !cached?.version || cached.version === item.version;
      if (cached?.models?.length && !item.models.length && item.id !== "lenny" && versionMatches) {
        const stripLegacyEfforts = cached.schemaVersion !== 2 && item.id !== "claude";
        const baseCached = stripLegacyEfforts
          ? cached.models.map((m) => {
              const prebaked = Boolean(m.variantEffort || hasPrebakedEffortModelId(m.modelId));
              if (m.capabilitySource === "session_verified" || prebaked) return m;
              const { efforts: _efforts, defaultEffort: _defaultEffort, ...rest } = m;
              return rest;
            })
          : cached.models;
        item.models =
          item.id === "devin" || item.id === "devin-cli"
            ? applyDevinCatalogEfforts(baseCached)
            : baseCached;
        if (cached.defaultModelId && !item.defaultModelId) item.defaultModelId = cached.defaultModelId;
        if (cached.version && !item.version) item.version = cached.version;
        item.capabilitySource ??= "static_seed";
      }
    }
    try {
      const agy = Array.from(catalogMap.values()).find((e) => e.id === "agy");
      if (agy && !agy.models.length) {
        agy.models = agyCatalogModels();
        if (agy.models.length) agy.capabilitySource = "static_seed";
      }
    } catch {
      console.warn("读取 AGY 模型目录失败，保留当前清单");
    }
  }

  // Hydrate persisted model catalog cache on startup for 0ms model picker opening.
  hydrateCatalogDefaults(deps.getCatalog());

  const probing = new Map<string, Promise<P.AcpEntryDescriptor>>();
  function probe(id: string) {
    if (readOnly()) return Promise.resolve(descriptors().find((e) => e.id === id)!);
    const existing = probing.get(id);
    if (existing) return existing;
    const current = deps.getCatalog();
    const snapshot = { ...entry(id) };
    const job = deps
      .getEngine()
      .probe(snapshot, dir)
      .then(async () => {
        if (current === deps.getCatalog() && !deps.isClosing()) {
          const backing = Array.from(deps.getCatalog().values()).find((e) => e.id === id)!;
          const probeOk = snapshot.probeSucceeded === true;
          Object.assign(backing, {
            ...(id === "lenny"
              ? {}
              : probeOk
                ? {
                    models: applyEntryModelVisibility(dir, id, snapshot.models),
                    defaultModelId: snapshot.defaultModelId,
                    capabilities: snapshot.capabilities,
                  }
                : backing.capabilitySource === "session_verified"
                  ? { models: [], defaultModelId: undefined }
                  : {}),
            probeSucceeded: snapshot.probeSucceeded,
            probeError: snapshot.probeError,
            capabilitySource:
              id === "lenny" && backing.managedCatalog
                ? "gateway_snapshot"
                : snapshot.capabilitySource ?? (probeOk ? "session_verified" : "probe_failed"),
            authState: snapshot.authState,
            authDetail: snapshot.authDetail,
            version: snapshot.version,
          });
          if (probeOk) persistCatalogCache(id, id === "lenny" ? backing : snapshot);
          if (id === "lenny") {
            if (probeOk) {
              rawProbedModels = snapshot.models;
              rawDefaultModelId = snapshot.defaultModelId;
            }
            await syncLenny();
          }
          bus.emit({ type: "entries-updated", entries: descriptors() });
        }
        return descriptors().find((e) => e.id === id) ?? describe(entry(id));
      })
      .finally(() => probing.delete(id));
    probing.set(id, job);
    return job;
  }

  async function resolveManagedModel(
    id: string,
    requested?: string | null,
    _sessionCurrentModel?: string,
    requestedEffort?: string | null,
    projectContext?: {
      projectName?: string | null;
      projectCwd?: string | null;
      kbDir?: string | null;
      additionalSources?: readonly { projectName?: string | null; projectCwd?: string | null; label?: string | null }[] | null;
    },
  ): Promise<{
    modelId?: string;
    skippedEffort?: string;
    effortNote?: string;
    error?: string;
    code?: string;
    status?: number;
  }> {
    const cleanEffort = typeof requestedEffort === "string" && requestedEffort.trim() ? requestedEffort.trim() : undefined;
    const guardOpts = { dir, ...projectContext };
    if (id === "lenny") {
      await syncLenny();
      const current = entry(id);
      if (!current.managedCatalog) {
        if (requested) {
          const check = inspectEntryModelEnablement(current, requested, { ...guardOpts, effort: cleanEffort });
          if (!check.enabled) return { error: check.reason!, code: "model_not_found", status: 400 };
        }
        return {};
      }
      if (!requested) {
        const defaultDesc = current.defaultModelId
          ? current.models.find((m) => m.modelId === current.defaultModelId)
          : undefined;
        const canImplicitlySelect = (mid: string, desc?: P.AcpModelDescriptor) =>
          !parseApiKeyModelId(mid) &&
          desc?.isApiKeyModel !== true &&
          !isPureLaborCatalogModel(mid, desc) &&
          !isEntryModelDisabled(current, mid, guardOpts);
        const defaultCandidate =
          current.defaultModelId && canImplicitlySelect(current.defaultModelId, defaultDesc)
            ? current.defaultModelId
            : current.models.find((m) => canImplicitlySelect(m.modelId, m))?.modelId;
        return defaultCandidate
          ? { modelId: defaultCandidate }
          : {
              error: "当前入口没有已启用的模型，请先在模型开关与分流中开启",
              code: "model_not_found",
              status: 404,
            };
      }
      const enablement = inspectEntryModelEnablement(current, requested, { ...guardOpts, effort: cleanEffort });
      if (!enablement.enabled) {
        return { error: enablement.reason!, code: "model_not_found", status: 400 };
      }
      const norm = normalizeModelId(requested, current.models.map((m) => m.modelId));
      const parsed = splitModelEffort(norm);
      const exact = current.models.find((m) => m.modelId === norm && !isEntryModelDisabled(current, m.modelId, { dir }));
      const baseMatched =
        !exact && parsed.model
          ? current.models.find((m) => m.modelId === parsed.model && !isEntryModelDisabled(current, m.modelId, { dir }))
          : undefined;
      const matched = exact ?? baseMatched;
      if (!matched) {
        return {
          error: current.models.length
            ? `模型「${requested}」当前无可用账号或已停用，请重新选择模型`
            : "当前入口没有已启用的模型，请先在模型开关与分流中开启",
          code: "model_not_found",
          status: 404,
        };
      }
      const desiredEffort = parsed.effort ?? cleanEffort;
      const supportsExactEfforts = Boolean(matched.efforts?.length);
      const effortMissingOrVerifiedUnsupported =
        Boolean(desiredEffort) &&
        (!matched.variantEffort || matched.variantEffort.toLowerCase() !== desiredEffort!.toLowerCase()) &&
        (supportsExactEfforts
          ? !matched.efforts!.some((e) => e.toLowerCase() === desiredEffort!.toLowerCase())
          : Boolean(
              baseMatched ||
                matched.efforts !== undefined ||
                matched.capabilitySource === "session_verified",
            ));
      if (effortMissingOrVerifiedUnsupported && desiredEffort) {
        return {
          modelId: matched.modelId,
          skippedEffort: desiredEffort,
          effortNote: `模型「${matched.name || matched.modelId}」不支持思考档位「${desiredEffort}」，已按模型默认运行`,
        };
      }
      return { modelId: matched.modelId };
    }

    let current = entry(id);
    const modelToGuard = requested || _sessionCurrentModel;
    if (modelToGuard) {
      const enablement = inspectEntryModelEnablement(current, modelToGuard, { ...guardOpts, effort: cleanEffort });
      if (!enablement.enabled) {
        return { error: enablement.reason!, code: "model_not_found", status: 400 };
      }
    }
    if (!requested) return {};
    const participatesInCatalogVerification =
      current.probeSucceeded !== undefined ||
      current.capabilitySource !== undefined ||
      current.managedCatalog === true;
    if (!participatesInCatalogVerification) return {};
    if (current.probeSucceeded !== true && current.capabilitySource !== "session_verified") {
      if (probing.has(id)) {
        await probing.get(id)!.catch(() => undefined);
        current = entry(id);
      } else if (
        !options.entries &&
        current.installed &&
        current.probeSucceeded === undefined &&
        (current.capabilitySource === "static_seed" || current.capabilitySource === "unprobed") &&
        process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1" &&
        !process.env.VITEST
      ) {
        await probe(id).catch(() => undefined);
        current = entry(id);
      }
    }
    if (current.probeSucceeded !== true && current.capabilitySource !== "session_verified") {
      return {
        error: current.probeError
          ? `模型清单探测失败（${current.probeError}），请刷新后重试`
          : "模型清单尚未完成验证，请刷新模型清单后重试",
        code: "model_not_found",
        status: 503,
      };
    }
    if (!current.models.length) {
      return {
        error: "当前入口权威模型枚举为空，显式模型不可执行",
        code: "model_not_found",
        status: 404,
      };
    }
    const postProbeCheck = inspectEntryModelEnablement(current, requested, { ...guardOpts, effort: cleanEffort });
    if (!postProbeCheck.enabled) {
      return { error: postProbeCheck.reason!, code: "model_not_found", status: 400 };
    }
    const norm = normalizeModelId(requested, current.models.map((m) => m.modelId));
    const parsed = splitModelEffort(norm);
    const exact = current.models.find((m) => m.modelId === norm && !isEntryModelDisabled(current, m.modelId, { dir }));
    const baseMatched =
      !exact && parsed.model
        ? current.models.find((m) => m.modelId === parsed.model && !isEntryModelDisabled(current, m.modelId, { dir }))
        : undefined;
    const matched = exact ?? baseMatched;
    if (!matched) {
      const familyKey = parsed.model ?? norm;
      const familyVariants = current.models.filter(
        (m) => m.familyId === familyKey && !isEntryModelDisabled(current, m.modelId, { dir }),
      );
      if (familyVariants.length > 0) {
        const desiredEffort = parsed.effort ?? cleanEffort;
        if (desiredEffort) {
          const eff = desiredEffort.toLowerCase();
          const byEffort = familyVariants.find((m) => m.variantEffort?.toLowerCase() === eff);
          if (byEffort) return { modelId: byEffort.modelId };
          const preferred =
            familyVariants.find((m) => m.modelId === current.defaultModelId) ??
            familyVariants[0];
          return {
            modelId: preferred.modelId,
            skippedEffort: desiredEffort,
            effortNote: `模型「${familyVariants[0].familyName || familyKey}」不支持思考档位「${desiredEffort}」，已按模型默认运行`,
          };
        }
        const preferred =
          familyVariants.find((m) => m.modelId === current.defaultModelId) ??
          familyVariants[0];
        return { modelId: preferred.modelId };
      }
      return {
        error: `模型「${requested}」不在已验证可用清单中，请刷新或重新选择模型`,
        code: "model_not_found",
        status: 404,
      };
    }
    const desiredEffort = parsed.effort ?? cleanEffort;
    const supportsExactEfforts = Boolean(matched.efforts?.length);
    const effortMissingOrVerifiedUnsupported =
      Boolean(desiredEffort) &&
      (!matched.variantEffort || matched.variantEffort.toLowerCase() !== desiredEffort!.toLowerCase()) &&
      (supportsExactEfforts
        ? !matched.efforts!.some((e) => e.toLowerCase() === desiredEffort!.toLowerCase())
        : Boolean(
            baseMatched ||
              matched.efforts !== undefined ||
              matched.capabilitySource === "session_verified",
          ));
    if (effortMissingOrVerifiedUnsupported && desiredEffort) {
      return {
        modelId: matched.modelId,
        skippedEffort: desiredEffort,
        effortNote: `模型「${matched.name || matched.modelId}」不支持思考档位「${desiredEffort}」，已按模型默认运行`,
      };
    }
    return {};
  }

  async function gatewayStatus(): Promise<P.GatewayStatusResponse> {
    const [status, claude] = await Promise.all([control.probeStatus(), claudeStatus()]);
    return {
      machine,
      backendMode: control.backend.kind,
      storageId: status.storageId,
      vault: status.vault,
      ownGatewayUrl: control.ownGatewayUrl,
      ownMcpUrl: control.ownMcpUrl,
      mcpRunning: status.mcpRunning,
      mcpPort: status.mcpPort,
      detail: status.detail,
      magpie: legacyStatus(status),
      claude,
      updatedAt: now(),
    };
  }

  const MANAGED_AGENT_ENTRY_MAP: Record<string, readonly string[]> = {
    agy: ["agy", "lenny"],
    codex: ["codex", "lenny"],
    "codex-acp": ["codex", "lenny"],
    claude: ["claude"],
    devin: ["devin", "lenny"],
    opencode: ["opencode"],
    omp: ["omp"],
    pi: ["lenny"],
    "pi-acp": ["lenny"],
  };

  const refreshActiveEntries = async (upgradedAgentIds?: readonly string[]) => {
    const affectedEntries = upgradedAgentIds?.length
      ? [...new Set(upgradedAgentIds.flatMap((id) => MANAGED_AGENT_ENTRY_MAP[id] ?? [id]))]
      : undefined;
    if (!affectedEntries || affectedEntries.includes("claude")) {
      invalidateClaudeStatusCache();
    }
    clearCatalogCacheEntries(affectedEntries);
    const prevCatalog = deps.getCatalog();
    const affectedSet = affectedEntries ? new Set(affectedEntries) : undefined;
    const next = entries(dir, options.entries, options.entriesFile);
    if (affectedSet) {
      for (const item of next.values()) {
        if (affectedSet.has(item.id) || item.id === "lenny") continue;
        const prev = prevCatalog.get(item.id);
        const versionMatches = !item.version || !prev?.version || prev.version === item.version;
        const shouldCarryPrev =
          Boolean(prev?.models.length) &&
          versionMatches &&
          (!item.models.length ||
            prev?.probeSucceeded === true ||
            prev?.capabilitySource === "session_verified" ||
            prev?.capabilitySource === "gateway_snapshot");
        if (prev && shouldCarryPrev) {
          item.models = prev.models;
          if (prev.defaultModelId && (!item.defaultModelId || prev.probeSucceeded === true)) {
            item.defaultModelId = prev.defaultModelId;
          }
          if (prev.probeSucceeded !== undefined) item.probeSucceeded = prev.probeSucceeded;
          if (prev.probeError !== undefined) item.probeError = prev.probeError;
          if (prev.capabilitySource !== undefined) item.capabilitySource = prev.capabilitySource;
          if (prev.snapshotVersion !== undefined) item.snapshotVersion = prev.snapshotVersion;
          if (prev.managedCatalog !== undefined) item.managedCatalog = prev.managedCatalog;
        }
      }
    }
    hydrateCatalogDefaults(next);
    if (!options.entries) {
      for (const item of next.values()) {
        if (item.models.length) {
          item.models = applyEntryModelVisibility(dir, item.id, item.models);
        }
      }
    }
    deps.setCatalog(next);
    await syncLenny();
    bus.emit({ type: "entries-updated", entries: descriptors() });
    if (affectedEntries?.length && !options.entries && !readOnly() && !deps.isClosing()) {
      for (const entryId of affectedEntries) {
        const item = next.get(entryId);
        if (item?.installed) {
          void probe(entryId).catch((err) => {
            console.warn(`[gatewayDomain] 升级后刷新入口 ${entryId} 模型缓存失败:`, err);
          });
        }
      }
    }
  };

  const upgradeOptions: UpgradeOptions = {
    dataDir: dir,
    machine,
    notify: (n) => notify({ ...n, dedupKey: "upgrade:" + n.title }),
    onActiveVersionsChanged: refreshActiveEntries,
  };
  const upgrades =
    typeof options.upgradeService === "function"
      ? options.upgradeService(upgradeOptions)
      : (options.upgradeService ?? new UpgradeService(upgradeOptions));

  const agentUpdater = new AgentAutoUpdater({
    dataDir: dir,
    getActivityState: () => {
      const reasons: string[] = [];
      const engine = deps.getEngine();
      const threads = typeof deps.db?.threads === "function" ? deps.db.threads() : [];
      const isThreadBusy = typeof engine?.busy === "function" ? (id: string) => engine.busy(id) : () => false;
      const activeThreadsList = threads.filter(
        (t) =>
          !t.archived &&
          (t.status === "running" || t.status === "waiting_approval" || isThreadBusy(t.threadId)),
      );
      if (activeThreadsList.length > 0) {
        reasons.push(`存在 ${activeThreadsList.length} 个运行中或等待审批对话`);
      }
      const jobs = deps.getJobs();
      const runningJobs = typeof jobs?.list === "function" ? jobs.list({ status: "running" }) : [];
      if (runningJobs.length > 0) {
        reasons.push(`存在 ${runningJobs.length} 个运行中定时/后台任务`);
      }
      return {
        activeThreads: activeThreadsList.length,
        activeJobs: runningJobs.length,
        reasons,
      };
    },
    onUpdated: refreshActiveEntries,
    notify: (n) => notify({ ...n, dedupKey: "agent-updater:" + n.title }),
  });

  if (deps.definitions) {
    registerAgentUpdateCapabilities({ definitions: deps.definitions, updater: agentUpdater });
  }

  commands.registerModule("model-gateway", [
    {
      commandId: "gateway.status",
      mutating: false,
      title: "网关状态",
      description: "查询你的账号网关和 Claude 状态",
      handler: gatewayStatus,
    },
    {
      commandId: "gateway.quotas",
      mutating: false,
      title: "网关额度",
      description: "查询各入口的剩余额度",
      handler: () => gateway.getQuotas(),
    },
    {
      commandId: "gateway.usage",
      mutating: false,
      title: "模型用量",
      description: "按时间范围查询用量",
      inputHint: "range: 24h | 7d | 30d | 90d",
      handler: (input) => deps.getUsageSummary(deps.usageRange.parse(input.range)),
    },
  ]);

  function claudeTerminal(projectId: string, args: string[], title: string, threadId?: string) {
    if (deps.getDeleting().has(projectId)) throw httpError(409, "Project being deleted");
    const file = activeClaudeBinary();
    if (!file) throw httpError(404, "Claude CLI not installed");
    const env = { ...process.env };
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    return deps.getTerminals().create({ projectId, threadId }, { file, args, title, env });
  }

  const cliAuthWatch = createCliAuthWatcher({
    dir,
    nodeId: machine.machineId,
    bus,
    getCatalog: deps.getCatalog,
    isClaudeOfficialStopped,
    isClosing: deps.isClosing,
  });

  function startBackgroundTasks(): void {
    cliAuthWatch.start();
    deps.getJobs().registerPeriodic({
      id: "lenny.drift-watch",
      intervalMs: 15 * 60 * 1000,
      run: checkLennyDrift,
    });
    deps.getJobs().registerPeriodic({
      id: "gateway.agent-auto-updater",
      intervalMs: 15 * 60 * 1000,
      run: () => {
        if (deps.isClosing() || readOnly()) return;
        return agentUpdater.maybeRunScheduledCycle();
      },
    });
    if (process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1" && !process.env.VITEST) {
      setTimeout(() => {
        void checkLennyDrift();
      }, 5000).unref();
    }

    const claudeEntry = deps.getCatalog().get("claude");
    if (
      !options.entries &&
      process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1" &&
      claudeEntry?.installed &&
      !isClaudeOfficialStopped()
    ) {
      void probeClaudeCapabilities(claudeEntry.command, undefined, dir)
        .then((caps) => {
          if (!deps.isClosing() && caps.probeSucceeded !== false && caps.models.length) {
            const backing = Array.from(deps.getCatalog().values()).find((e) => e.id === "claude") ?? claudeEntry;
            backing.models = applyEntryModelVisibility(dir, "claude", caps.models);
            backing.probeSucceeded = true;
            backing.probeError = null;
            backing.capabilitySource = "session_verified";
            if (caps.defaultModelId) backing.defaultModelId = caps.defaultModelId;
            persistCatalogCache("claude", {
              models: caps.models,
              defaultModelId: caps.defaultModelId ?? backing.defaultModelId,
              version: backing.version,
            });
            bus.emit({ type: "entries-updated", entries: descriptors() });
          }
        })
        .catch((err) => {
          console.warn("启动探测 Claude CLI 模型能力失败:", err);
        });
    }
  }

  return {
    control,
    gateway,
    gatewayInitError,
    upgrades,
    agentUpdater,
    cliAuthWatch,
    listCliAuthAlerts: () => cliAuthWatch.getCachedCliAuthAlerts(),
    refreshCliAuthAlerts: () => cliAuthWatch.refreshNow(),
    reportCliAuthExpiredSignal: (entryId: DirectCliAuthEntryId, detail?: string) =>
      cliAuthWatch.reportCliAuthExpiredSignal(entryId, detail),
    registerAgentUpdateCapabilities: (definitions: CapabilityDefinition[]) =>
      registerAgentUpdateCapabilities({ definitions, updater: agentUpdater }),
    dispose: () => {
      cliAuthWatch.dispose();
      agentUpdater.dispose();
    },
    probing,
    isClaudeOfficialStopped,
    invalidateClaudeStatusCache,
    claudeStatus,
    gatewayStatus,
    claudeTerminal,
    syncLenny,
    probe,
    resolveManagedModel,
    startBackgroundTasks,
  };
}
