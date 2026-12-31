import fs from "node:fs";
import path from "node:path";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { readPoracodeSchedules } from "../../adapters/external-bridges/poracodeBridge";
import { AlertStateStore } from "../alerts/alertStateStore";
import { getBackupStatus } from "../backup";
import { isReadOnlyMachine, loadRuntimeSettings } from "../config";
import { isFeishuGloballyEnabled } from "../feishuEvents";
import { collectDefaultScanTargets, localOpsMachineIds } from "../userEnvConfig";
import { httpError } from "../db";
import { yieldToEventLoop } from "../eventLoopYield";
import { radarMounts } from "../memory/markdownStore";
import { docPath, parseRenewalTable } from "../memory/renewals";
import * as O from "../ops";
import type { DetailedRunner, Runner } from "../ops/io";
import { day, optionalText } from "../ops/io";
import { getCachedResticSummary, getResticBackupSummary } from "../ops/resticBackup";
import type { KernelContext } from "./context";
import { registerPreSerializedJson } from "./core";
import { listRemoteMachines, readOpsCredentials } from "./settingsMcp";
import { isThreadSensitive } from "../agent/sensitiveReferenceGuard";

export interface OpsDeps {
  exec?: Runner;
  detailedRunner?: DetailedRunner;
  fetch?: typeof fetch;
  probeTls?: typeof O.probeTls;
  probeDomain?: typeof O.probeDomain;
  feishuSender?: typeof fetch;
  poracodeReader?: () => Promise<P.UnifiedScheduleEntry[]> | P.UnifiedScheduleEntry[];
  now?: () => Date;
  backupStatus?: O.DevStateConfig["backupStatus"];
  devState?: Partial<O.DevStateConfig>;
  disableDailyFleetScan?: boolean;
}

export function cloudComputeContext(ctx: KernelContext) {
  return {
    dataDir: ctx.dir,
    kbDir: ctx.memory?.kbDir ?? path.join(ctx.dir, "kb"),
    runner: ctx.opsDeps?.exec,
    detailedRunner: ctx.opsDeps?.detailedRunner,
    resolveProject: (projectId: string) => ctx.db.project(projectId),
    resolveThread: (threadId: string) => {
      try {
        const row = ctx.db.thread(threadId);
        return { threadId: row.threadId, projectId: row.projectId };
      } catch (err) {
        void err;
        return null;
      }
    },
    isThreadSensitive: (threadId: string) => isThreadSensitive(ctx, threadId),
  };
}

export function readCloudTasks(ctx: KernelContext, url: URL) {
  const query = P.CloudComputeTasksQuery.parse({
    projectId: url.searchParams.get("projectId") ?? undefined,
    threadId: url.searchParams.get("threadId") ?? undefined,
    provider: url.searchParams.get("provider") ?? undefined,
    status: url.searchParams.get("status") ?? undefined,
  });
  return O.listCloudTasksView(query, ctx.dir);
}

export interface OpsReadContext {
  dir: string;
  kbDir: string;
  osKind?: string;
  deps?: OpsDeps;
  projects: () => string[];
  scheduler: Pick<KernelContext["scheduler"], "list">;
  queue?: Pick<KernelContext["jobs"], "list">;
  devStateProtections?: () => {
    activeWorktreePaths: string[];
    synWorktreeThreads: Record<string, O.DevStateSynThreadInfo>;
    unreadable?: boolean;
    worktreeProtectionsUnreadable?: boolean;
  };
  getQuotas?: () => Promise<P.GatewayQuotasPayload>;
  listGatewayConnections?: () => Promise<unknown[]>;
  listLocalMcp?: () => O.LocalMcpSummaryItem[];
  readRenewals?: () => P.RenewalsPayload | Promise<P.RenewalsPayload>;
}

/** Build the lazy view of ops config, probes, devices, schedules, and alert evaluation. */
export function opsView(ctx: OpsReadContext) {
  const { dir: dataDir, kbDir, deps = {} } = ctx;
  const settings = loadRuntimeSettings(dataDir);
  const cfg = settings.ops ?? {};
  const { credentials, credentialsUnavailable } = readOpsCredentials(dataDir);
  const nowDate = deps.now?.() ?? new Date();
  const feishu = {
    configured: !!credentials.feishuWebhookUrl,
    enabled: isFeishuGloballyEnabled(dataDir),
    signingConfigured: !!credentials.feishuSigningSecret,
    ...(credentials.feishuWebhookUrl ? { maskedUrl: "https://open.feishu.cn/…" } : {}),
  };
  const config = {
    ...cfg,
    credentialsUnavailable,
    feishu,
    sentry: { configured: !!credentials.sentryToken },
  };
  const devices = () => O.readFleetDevices({ kbDir, dataDir, now: nowDate });
  const backup = () => getBackupStatus({ dataDir });
  const missedJobs = () =>
    O.assessMissedJobs({
      kbDir,
      now: nowDate,
      backup,
      backupLog: cfg.backupLogPath,
      radarDir: radarMounts(kbDir, settings.radarDir)[0]?.dir ?? null,
    });
  const monitors = () =>
    O.getMonitoringSummary({
      ...cfg,
      dataDir,
      kumaUrl: cfg.uptimeKumaUrl,
      kumaSlug: cfg.uptimeKumaSlug,
      sentryToken: credentials.sentryToken ?? "",
      fetch: deps.fetch,
      now: deps.now ? nowDate : undefined,
    });
  const probes = {
    domains: cfg.watchedDomains,
    now: nowDate,
    probeTls: deps.probeTls,
    probeDomain: deps.probeDomain ?? ((d: string, n: Date) => O.probeDomain(d, n, deps.fetch)),
  };
  const certs = () => {
    const text = optionalText(path.join(kbDir, docPath));
    return O.checkCertDomains(probes, text === null ? [] : parseRenewalTable(text, { tolerant: true }).rows);
  };
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const schedules = (
    fleet: NonNullable<Parameters<typeof O.getUnifiedSchedules>[0]>["devices"] = devices,
    forAlerts = false,
  ) =>
    O.getUnifiedSchedules({
      scheduler: ctx.scheduler,
      queue: ctx.queue,
      devices: fleet,
      dataDir,
      osKind: ctx.osKind,
      cache: !(isTestEnv && forAlerts && !deps.exec),
      runner: deps.exec ?? (isTestEnv && forAlerts ? async () => "" : undefined),
      now: nowDate,
      ...(isTestEnv && forAlerts && !deps.poracodeReader
        ? {}
        : {
            poracode: async () => {
              try {
                return await (deps.poracodeReader ?? readPoracodeSchedules)();
              } catch {
                return [
                  {
                    id: "poracode:unavailable",
                    source: "poracode",
                    name: "Poracode 定时任务",
                    machine: "local",
                    schedule: null,
                    enabled: null,
                    nextRunAt: null,
                    lastRunAt: null,
                    lastStatus: null,
                    detail: "暂时无法读取定时任务",
                  },
                ];
              }
            },
          }),
    });

  async function evaluate() {
    const yieldEvalLoop = yieldToEventLoop;
    const probeErrors: string[] = [];
    const recordProbeError = (label: string, err: unknown) => {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      console.warn(`[ops] ${label}:`, msg);
      probeErrors.push(`${label}：${msg}`);
    };
    const monitoringPromise = monitors();
    const certificate = await Promise.resolve()
      .then(certs)
      .catch((err) => {
        recordProbeError("证书/域名巡检失败", err);
        return null;
      });
    await yieldEvalLoop();
    const fleet = await Promise.resolve()
      .then(devices)
      .catch((err) => {
        recordProbeError("机队设备读取失败", err);
        return null;
      });
    await yieldEvalLoop();
    const jobs = await Promise.resolve()
      .then(missedJobs)
      .catch((err) => {
        recordProbeError("任务漏跑检查失败", err);
        return null;
      });
    await yieldEvalLoop();
    const backupState = await Promise.resolve()
      .then(() => ({ syn: backup(), wsl: O.readBackupLog(cfg.backupLogPath), unbackedRepos: [] }))
      .catch((err) => {
        recordProbeError("备份状态读取失败", err);
        return undefined;
      });
    const monitoring = await monitoringPromise;
    await yieldEvalLoop();
    const scheduleRows = await schedules(fleet ?? [], true).catch((err) => {
      recordProbeError("定时任务巡检失败", err);
      return null;
    });
    await yieldEvalLoop();
    const resticCached = getCachedResticSummary(nowDate);
    const alerts = O.collectOpsAlerts({
      devices: fleet ?? [],
      jobs: jobs ?? [],
      monitoring,
      certs: certificate?.results,
      backup: backupState,
      restic: resticCached,
      schedules: scheduleRows ?? [],
      now: nowDate,
    });
    if (probeErrors.length) {
      alerts.push({
        alertKey: "ops:probe-error",
        message: `运维巡检部分探针失败（${probeErrors.length} 项）：${probeErrors[0]}`,
      });
    }
    function retainUnknown(key: string) {
      const [kind, id] = key.split(":");
      if (["disk", "traffic", "offline"].includes(kind)) {
        const node = monitoring.komari.nodes.find((n) => n.uuid === id);
        return (
          !node ||
          !monitoring.komari.configured ||
          !!node.failureReason ||
          (!!node &&
            (kind === "offline" ? node.online : kind === "disk" ? node.diskPercent : node.trafficPercent) ===
              null)
        );
      }
      if (kind === "job") return jobs === null;
      if (kind === "schedule") return scheduleRows === null;
      if (kind === "service") {
        const m = monitoring.uptimeKuma.monitors.find((mon) => "kuma-" + mon.id === id);
        return monitoring.uptimeKuma.status !== "ok" || m?.status !== 1;
      }
      if (kind === "backup") {
        if (["restic-stale", "offsite-failed", "offsite-stale", "prune-failed", "source-leak"].includes(id)) {
          return !resticCached || !resticCached.reachable;
        }
        return (
          !backupState ||
          (O.wslLogApplicable(cfg.backupLogPath) &&
            backupState.wsl.lastOkAt === null &&
            !backupState.wsl.failed)
        );
      }
      if (kind === "device") return fleet?.find((d) => d.id === id)?.freshness !== "fresh";
      if (!certificate) return true;
      const domain = certificate.results.find((r) => r.domain === id);
      return (
        !!domain &&
        !!(kind === "证书" ? domain.tls.error : kind === "域名" ? domain.registration.error : null)
      );
    }
    return { alerts, missedJobs: jobs ?? [], feishu, retainUnknown, ...(probeErrors.length ? { probeErrors } : {}) };
  }

  return { cfg, config, devices, missedJobs, credentials, now: nowDate, monitors, certs, schedules, evaluate, probes };
}

const alertsResponseCache = new SingleflightSwrCache<string, unknown>({
  ttlMs: 5000,
  swr: false,
  maxEntries: 8,
});
const schedulesResponseCache = new SingleflightSwrCache<string, unknown>({
  ttlMs: 5000,
  swr: false,
  maxEntries: 8,
});
const devicesResponseCache = new SingleflightSwrCache<string, unknown>({
  ttlMs: 3000,
  swr: false,
  maxEntries: 8,
});

const opsStatMemo = new Map<string, { checkedAt: number; stamp: string }>();

/** Invalidate cached ops HTTP read responses and file stat memos. */
export function invalidateOpsResponseCaches(): void {
  devicesResponseCache.clear();
  alertsResponseCache.clear();
  schedulesResponseCache.clear();
  opsStatMemo.clear();
  O.clearComputeStatusCache();
  O.clearKomariProbeCache();
  O.clearRenewalSourcesCache();
}

const lastOpsBackupLogPath = new Map<string, string>();
function opsFileStamp(targetPath: string): string {
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    const nowMs = Date.now();
    const memo = opsStatMemo.get(targetPath);
    if (memo && nowMs - memo.checkedAt < 200) return memo.stamp;
  }
  let stamp = "missing";
  try {
    const st = fs.statSync(targetPath, { throwIfNoEntry: false });
    stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    stamp = "missing";
  }
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    if (opsStatMemo.size >= 64 && !opsStatMemo.has(targetPath)) {
      const oldest = opsStatMemo.keys().next().value;
      if (oldest !== undefined) opsStatMemo.delete(oldest);
    }
    opsStatMemo.set(targetPath, { checkedAt: Date.now(), stamp });
  }
  return stamp;
}

/** Handle read-only GET queries under `/api/ops/*`. */
export async function readOps(ctx: OpsReadContext, url: URL) {
  let cachedView: ReturnType<typeof opsView> | undefined;
  const getV = () => {
    if (!cachedView) {
      cachedView = opsView(ctx);
      if (cachedView.cfg.backupLogPath) {
        lastOpsBackupLogPath.set(path.resolve(ctx.dir), cachedView.cfg.backupLogPath);
      } else {
        lastOpsBackupLogPath.delete(path.resolve(ctx.dir));
      }
    }
    return cachedView;
  };
  const { dir: dataDir, kbDir, deps = {} } = ctx;
  switch (url.pathname) {
    case "/api/ops/config":
      return getV().config;
    case "/api/ops/remote-machines":
      return { machines: listRemoteMachines(dataDir) };
    case "/api/ops/devices": {
      const computeDevices = async () => {
        const v = getV();
        const yieldDevicesLoop = yieldToEventLoop;
        const fleetDevices = v.devices();
        await yieldDevicesLoop();
        const stamp = new Date().toISOString();
        return registerPreSerializedJson({
          devices: fleetDevices,
          missedJobs: v.missedJobs(),
          observedAt: stamp,
          generatedAt: stamp,
        });
      };
      if (deps.now || deps.backupStatus || deps.devState) {
        return computeDevices();
      }
      const backupLogPath = lastOpsBackupLogPath.get(path.resolve(dataDir));
      const devicesKey = [
        path.resolve(dataDir),
        path.resolve(kbDir),
        opsFileStamp(path.join(dataDir, "settings.json")),
        opsFileStamp(path.join(kbDir, "工具", "扫描摘要.md")),
        opsFileStamp(path.join(kbDir, "在跑的东西.md")),
        backupLogPath ? opsFileStamp(backupLogPath) : "nobackup",
      ].join("\0");
      return devicesResponseCache.getOrLoad(devicesKey, computeDevices);
    }
    case "/api/ops/certs":
      return getV().certs();
    case "/api/ops/monitors":
      return getV().monitors();
    case "/api/ops/alerts": {
      const computeAlerts = async () => {
        const v = getV();
        const { retainUnknown, ...result } = await v.evaluate();
        const active =
          createModuleStorage(dataDir, "ops").readJson("alerts-state.json", P.FeishuAlertState)?.active ?? {};
        const observed = new Set(result.alerts.map((a) => a.alertKey));
        for (const [alertKey, prior] of Object.entries(active)) {
          if (!observed.has(alertKey) && retainUnknown(alertKey))
            result.alerts.push({ alertKey, message: prior.message });
        }
        result.alerts = O.deduplicateOpsAlerts(result.alerts);
        const stamp = new Date().toISOString();
        return registerPreSerializedJson({ ...result, observedAt: stamp, generatedAt: stamp });
      };
      const hasCustomDeps = Boolean(
        deps.exec ||
          deps.fetch ||
          deps.now ||
          deps.probeTls ||
          deps.probeDomain ||
          deps.poracodeReader ||
          deps.backupStatus ||
          deps.devState ||
          deps.disableDailyFleetScan,
      );
      if (hasCustomDeps) return computeAlerts();
      const backupLogPath = lastOpsBackupLogPath.get(path.resolve(dataDir));
      const alertsCacheKey = [
        path.resolve(dataDir),
        path.resolve(kbDir),
        ctx.osKind ?? "",
        opsFileStamp(path.join(dataDir, "modules", "ops", "alerts-state.json")),
        opsFileStamp(path.join(dataDir, "modules", "notifications", "feishu-config.json")),
        opsFileStamp(path.join(dataDir, "settings.json")),
        opsFileStamp(path.join(kbDir, docPath)),
        backupLogPath ? opsFileStamp(backupLogPath) : "nobackup",
        ctx.scheduler
          .list()
          .map((s) => `${s.scheduleId}:${s.enabled ? 1 : 0}:${s.updatedAt}`)
          .join(","),
        ctx.queue
          ?.list()
          .map((j) => `${j.id}:${j.status}`)
          .join(",") ?? "",
      ].join("\0");
      return alertsResponseCache.getOrLoad(alertsCacheKey, computeAlerts);
    }
    case "/api/ops/schedules": {
      const computeSchedules = async () => {
        const result = await getV().schedules(undefined, false);
        return Array.isArray(result) ? registerPreSerializedJson(result) : result;
      };
      const hasCustomDeps = Boolean(
        deps.exec || deps.now || deps.poracodeReader || deps.backupStatus || deps.devState,
      );
      if (hasCustomDeps || process.env.VITEST || process.env.NODE_ENV === "test") {
        return computeSchedules();
      }
      const schedulesKey = [
        path.resolve(dataDir),
        path.resolve(kbDir),
        ctx.osKind ?? "",
        opsFileStamp(path.join(dataDir, "settings.json")),
        ctx.scheduler
          .list()
          .map((s) => `${s.scheduleId}:${s.enabled ? 1 : 0}:${s.updatedAt}`)
          .join(","),
        String(ctx.queue?.list().length ?? 0),
      ].join("\0");
      return schedulesResponseCache.getOrLoad(schedulesKey, computeSchedules);
    }
    case "/api/ops/backup-card": {
      const v = getV();
      const refresh = url.searchParams.get("refresh") === "1";
      const card = await O.getBackupCardSummary({
        dataDir,
        kbDir,
        projectPaths: ctx.projects(),
        backupLog: v.cfg.backupLogPath,
        runner: deps.exec,
        refresh,
        now: deps.now,
        ...(deps.backupStatus ? { backupStatus: deps.backupStatus } : {}),
      });
      const restic = await getResticBackupSummary({
        dataDir,
        forceRefresh: refresh,
        runner: deps.exec,
        now: deps.now,
        unbackedRepos: card.unbackedRepos,
      });
      return { ...card, restic };
    }
    case "/api/ops/dev-state": {
      const v = getV();
      const protections = ctx.devStateProtections?.() ?? {
        activeWorktreePaths: [],
        synWorktreeThreads: {},
      };
      return O.collectDevState({
        dataDir,
        projectPaths: ctx.projects(),
        kbDir,
        runner: deps.exec,
        backupLogPath: v.cfg.backupLogPath,
        ...(deps.backupStatus ? { backupStatus: deps.backupStatus } : {}),
        now: deps.now,
        ...protections,
        refresh: url.searchParams.get("refresh") === "1",
        ...deps.devState,
      });
    }
    case "/api/ops/compute-status": {
      const refresh = url.searchParams.get("refresh") === "1";
      return O.getComputeStatus({
        dataDir,
        refresh,
        runner: deps.exec,
        detailedRunner: deps.detailedRunner,
        fetch: deps.fetch,
        now: deps.now,
      });
    }
    case "/api/ops/cloud-tasks": {
      const query = P.CloudComputeTasksQuery.parse({
        projectId: url.searchParams.get("projectId") ?? undefined,
        threadId: url.searchParams.get("threadId") ?? undefined,
        provider: url.searchParams.get("provider") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
      });
      return O.listCloudTasksView(query, dataDir);
    }
    case "/api/ops/komari": {
      const refresh = url.searchParams.get("refresh") === "1";
      return O.getKomariProbe({
        dataDir,
        refresh,
        fetch: deps.fetch,
        now: deps.now,
      });
    }
    case "/api/ops/renewals-sources": {
      const refresh = url.searchParams.get("refresh") === "1";
      return O.getRenewalSources({
        dataDir,
        kbDir,
        refresh,
        runner: deps.exec,
        fetch: deps.fetch,
        probeTls: deps.probeTls,
        probeDomain: deps.probeDomain,
        getQuotas: ctx.getQuotas,
        listGatewayConnections: ctx.listGatewayConnections,
        listLocalMcp: ctx.listLocalMcp,
        readRenewals: ctx.readRenewals,
        now: deps.now,
      });
    }
    case "/api/ops/logs": {
      const v = getV();
      const q = P.OpsLogQuery.parse(Object.fromEntries(url.searchParams));
      if (O.isCredentialPath(q.target)) throw httpError(403, "禁止访问凭据路径");
      if (q.host && (q.source === "launchd" || q.source === "syn-blackbox"))
        throw httpError(400, "无效的远程日志类型");
      const target: P.ServiceLogTarget =
        q.host && q.source !== "launchd" && q.source !== "syn-blackbox"
          ? { type: "remote-ssh", host: q.host, kind: q.source, name: q.target }
          : { type: q.source, name: q.target };
      const result = await O.tailServiceLog(target, {
        dataDir,
        lines: q.lines,
        runner: deps.exec,
        knownSecrets: Object.values(v.credentials),
      });
      result.lines = result.lines.map((line) =>
        Object.values(v.credentials).reduce(
          (s, secret) => (secret ? s.replaceAll(secret, "[REDACTED]") : s),
          line,
        ),
      );
      return {
        ...result,
        ...(v.config.credentialsUnavailable && {
          redactionDegraded: true,
          warning: "凭据无法解封，仅使用模式脱敏",
        }),
      };
    }
  }
  const id = /^\/api\/ops\/devices\/([\w-]+)$/.exec(url.pathname)?.[1];
  if (id) {
    const device = getV().devices().find((d) => d.id === id);
    if (device) return device;
  }
  throw httpError(404, "未知 Ops 资源");
}

function collectWorktreeProtections(ctx: KernelContext): {
  activeWorktreePaths: string[];
  synWorktreeThreads: Record<string, O.DevStateSynThreadInfo>;
  unreadable?: boolean;
  worktreeProtectionsUnreadable?: boolean;
} {
  const activeWorktreePaths: string[] = [];
  const synWorktreeThreads: Record<string, O.DevStateSynThreadInfo> = {};
  const hasCustomMetaStub = Boolean((ctx as { conversationMeta?: unknown }).conversationMeta);
  const metaSource =
    (ctx as { conversationMeta?: { read?: () => ReturnType<KernelContext["engine"]["meta"]["read"]> } })
      .conversationMeta ?? ctx.engine?.meta;
  const prefsFile = ctx.dir ? path.join(ctx.dir, "modules", "conversations", "preferences.json") : "";
  const worktreesDir = ctx.dir ? path.join(ctx.dir, "modules", "conversations", "worktrees") : "";
  if (
    !hasCustomMetaStub &&
    prefsFile &&
    !fs.existsSync(prefsFile) &&
    (ctx.db.threads().length > 0 || fs.existsSync(worktreesDir))
  ) {
    return {
      activeWorktreePaths: [],
      synWorktreeThreads: {},
      unreadable: true,
      worktreeProtectionsUnreadable: true,
    };
  }
  let metaThreads: Record<string, { worktree?: P.WorktreeMeta }> = {};
  try {
    const meta = metaSource?.read?.();
    if (!meta || meta.unreadable !== false) {
      return {
        activeWorktreePaths: [],
        synWorktreeThreads: {},
        unreadable: true,
        worktreeProtectionsUnreadable: true,
      };
    }
    metaThreads = meta.threads ?? {};
  } catch {
    return {
      activeWorktreePaths: [],
      synWorktreeThreads: {},
      unreadable: true,
      worktreeProtectionsUnreadable: true,
    };
  }
  for (const t of ctx.db.threads()) {
    const wt = metaThreads[t.threadId]?.worktree;
    if (!wt?.path) continue;
    const busy = ctx.engine.busy(t.threadId);
    const running = busy || t.status === "running" || t.status === "waiting_approval";
    const state = wt.status === "merged" || wt.status === "discarded" ? wt.status : t.status;
    synWorktreeThreads[wt.path] = { threadId: t.threadId, busy, state };
    // Protect active, handed_off, and uncleaned merged worktrees (including archived ones) from dev-state cleanup.
    if (
      running ||
      wt.status === "active" ||
      wt.status === "handed_off" ||
      (wt.status === "merged" && wt.cleanupStatus !== "cleaned")
    ) {
      activeWorktreePaths.push(wt.path);
    }
  }
  return { activeWorktreePaths, synWorktreeThreads };
}

/** Build an OpsReadContext from a KernelContext. */
export function opsContext(ctx: KernelContext): OpsReadContext {
  return {
    dir: ctx.dir,
    kbDir: ctx.memory?.kbDir ?? path.join(ctx.dir, "kb"),
    osKind: ctx.machine.osKind,
    deps: ctx.opsDeps,
    projects: () => ctx.db.projects().map((p) => p.cwd),
    scheduler: ctx.scheduler,
    queue: ctx.jobs,
    devStateProtections: () => collectWorktreeProtections(ctx),
    getQuotas: ctx.gateway?.getQuotas ? () => ctx.gateway.getQuotas(true) : undefined,
    listGatewayConnections: ctx.listGatewayConnections,
    listLocalMcp: ctx.mcp?.list ? () => ctx.mcp.list() : undefined,
    readRenewals: ctx.readRenewals,
  };
}

/** Scan configured fleet machines and return lists of succeeded and failed machine IDs. */
export async function scanFleetMachines(ctx: KernelContext, v: ReturnType<typeof opsView>) {
  const scanned: P.FleetDeviceDetail["id"][] = [];
  const failed: P.FleetDeviceDetail["id"][] = [];
  for (const machine of new Set(v.cfg.scanTargets ?? collectDefaultScanTargets(ctx.dir, ctx.machine.osKind))) {
    if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
    try {
      await O.runFleetScan({
        machine,
        dataDir: ctx.dir,
        now: v.now,
        runner: ctx.opsDeps?.exec,
        knownSecrets: Object.values(v.credentials),
        local: localOpsMachineIds(ctx.machine.osKind).includes(machine),
      });
      scanned.push(machine);
    } catch {
      failed.push(machine);
    }
  }
  return { scanned, failed };
}

/** Evaluate ops alerts and dispatch unsuppressed alerts via Feishu webhook. */
export async function dispatchOps(ctx: KernelContext) {
  const v = opsView(opsContext(ctx));
  if (!v.config.feishu.enabled || !v.credentials.feishuWebhookUrl || isReadOnlyMachine(ctx.dir))
    return { configured: v.config.feishu.configured, sent: [], recovered: [], failed: [], skipped: 0 };
  const state = await v.evaluate();
  if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
  const current = opsView(opsContext(ctx));
  if (!current.config.feishu.enabled || !current.credentials.feishuWebhookUrl)
    return { configured: current.config.feishu.configured, sent: [], recovered: [], failed: [], skipped: 0 };
  const nowMs = v.now instanceof Date ? v.now.getTime() : Date.now();
  const suppressed = new AlertStateStore(ctx.dir).suppressedIds(nowMs);
  const sanitizeKey = (raw: string) => raw.replace(/[/\\?#\s]+/g, "_");
  const isSuppressedOpsKey = (alertKey: string) => {
    if (suppressed.has(`ops:${sanitizeKey(alertKey)}`)) return true;
    if (alertKey.startsWith("job:") && suppressed.has(`missed:${sanitizeKey(alertKey.slice(4))}`)) return true;
    if (alertKey.startsWith("schedule:")) {
      const rest = alertKey.slice("schedule:".length);
      const sep = rest.indexOf(":");
      if (sep >= 0 && suppressed.has(`schedule:${sanitizeKey(rest.slice(sep + 1))}`)) return true;
    }
    return false;
  };
  const visibleAlerts = state.alerts.filter((item) => !isSuppressedOpsKey(item.alertKey));
  const report = await O.dispatchFeishuAlerts({
    dataDir: ctx.dir,
    items: visibleAlerts,
    retainUnknown: (key) => Boolean(state.retainUnknown?.(key) || isSuppressedOpsKey(key)),
    webhookUrl: current.credentials.feishuWebhookUrl,
    signingSecret: current.credentials.feishuSigningSecret ?? "",
    now: v.now,
    fetch: ctx.opsDeps?.feishuSender,
  });
  for (const [keys, title] of [
    [report.sent, "告警"],
    [report.recovered, "已恢复"],
    [report.failed, "推送失败"],
  ] as const) {
    for (const key of keys) {
      ctx.deliver({
        source: "ops",
        eventType: "ops.alerts",
        level: title === "已恢复" ? "info" : "warn",
        title,
        body: key,
      });
    }
  }
  return report;
}
