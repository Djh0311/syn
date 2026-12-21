import {
  ResticBackupSummarySchema,
  type ResticAssetGroupStatus,
  type ResticBackupSummary,
} from "../../shared/protocol";
import { loadRuntimeSettings } from "../config";
import { resolveUserEnvConfig } from "../userEnvConfig";
import { run, runRemoteOpsCommand, type DetailedRunner, type Runner } from "./io";
import { redactSecrets } from "./opsSanitizeGuard";
import {
  ASSET_PROTECTION_CATALOG,
  DEFAULT_LOG_TZ_OFFSET,
  RESTIC_OFFSITE_STALE_DAYS,
  RESTIC_PROBE_FAST_COMMAND,
  RESTIC_PROBE_FULL_COMMAND,
  RESTIC_STALE_DEFAULT_HOURS,
  RESTIC_STALE_MAC_HOURS,
  RESTIC_STATS_CACHE_TTL_MS,
  RESTIC_SUMMARY_CACHE_TTL_MS,
  SEC_DU,
  SEC_JOURNAL,
  SEC_SNAPSHOTS,
  SEC_SNAPSHOT_COUNT,
  SEC_STATS,
  SEC_STATS_RESTORE,
  SEC_SYSTEMCTL,
  SEC_UNCONFIGURED,
  buildAssetGroups,
  detectResticSourceLeak,
  extractJsonValue,
  hostStaleThresholdHours,
  isUnitFailed,
  normalizeSnapshots,
  parseExplicitBackupTimestamp,
  parseJournalLines,
  parseSystemctlShow,
  splitProbeSections,
  type CachedStatsEntry,
  type GitRepoBackupFact,
  type ParsedUnitState,
  type ResticAssetCatalogEntry,
  type ResticBackupSummaryWithLeaks,
  type ResticRawProbeInput,
  type ResticSnapshotRecord,
  type ResticSourceLeak,
  type ResticStatsRecord,
} from "./resticProbeParser";

export {
  ASSET_PROTECTION_CATALOG,
  RESTIC_OFFSITE_STALE_DAYS,
  RESTIC_PROBE_FAST_COMMAND,
  RESTIC_PROBE_FULL_COMMAND,
  RESTIC_STALE_DEFAULT_HOURS,
  RESTIC_STALE_MAC_HOURS,
  RESTIC_STATS_CACHE_TTL_MS,
  RESTIC_SUMMARY_CACHE_TTL_MS,
  detectResticSourceLeak,
  parseExplicitBackupTimestamp,
  type GitRepoBackupFact,
  type ResticAssetCatalogEntry,
  type ResticBackupSummaryWithLeaks,
  type ResticRawProbeInput,
  type ResticSnapshotRecord,
  type ResticSourceLeak,
  type ResticStatsRecord,
};

interface CachedSummaryEntry {
  at: number;
  data: ResticBackupSummaryWithLeaks;
}

export interface GetResticBackupSummaryOptions {
  dataDir?: string;
  host?: string;
  expectedGroups?: readonly ResticAssetCatalogEntry[];
  forceRefresh?: boolean;
  runner?: Runner;
  detailedRunner?: DetailedRunner;
  unbackedRepos?: readonly GitRepoBackupFact[];
  defaultTimezoneOffset?: string;
  now?: () => Date;
  timeoutMs?: number;
}

let testRunner: Runner | null = null;
let testDetailedRunner: DetailedRunner | null = null;
let summaryCache: CachedSummaryEntry | null = null;
let lastGoodSummary: ResticBackupSummaryWithLeaks | null = null;
let statsCache: CachedStatsEntry | null = null;
let inFlightPromise: Promise<ResticBackupSummaryWithLeaks> | null = null;

/** Inject or clear a test command runner and reset cached restic probe state. */
export function setResticRunnerForTest(runner: Runner | DetailedRunner | null, opts?: { detailed?: boolean }): void {
  if (runner === null) {
    testRunner = null;
    testDetailedRunner = null;
  } else if (opts?.detailed) {
    testDetailedRunner = runner as DetailedRunner;
    testRunner = null;
  } else {
    testRunner = runner as Runner;
    testDetailedRunner = null;
  }
  summaryCache = null;
  lastGoodSummary = null;
  statsCache = null;
  inFlightPromise = null;
}

/** Clear cached restic summary, stats, and in-flight promises for tests. */
export function clearResticCacheForTest(): void {
  summaryCache = null;
  lastGoodSummary = null;
  statsCache = null;
  inFlightPromise = null;
}

function isIsolatedEnvironment(): boolean {
  return Boolean(process.env.VITEST) || process.env.SYN_V2_ISOLATED_NETNS === "1";
}

/** Assemble a full ResticBackupSummaryWithLeaks from normalized raw probe sections. */
export function buildResticSummaryFromRaw(
  input: ResticRawProbeInput & { expectedGroups?: readonly ResticAssetCatalogEntry[] },
): ResticBackupSummaryWithLeaks {
  const nowDate = input.now ?? new Date();
  const nowMs = nowDate.getTime();
  const checkedAt = nowDate.toISOString();

  const snapshots = normalizeSnapshots(input.snapshots);
  const stats =
    input.stats && typeof input.stats === "object" && !Array.isArray(input.stats)
      ? (input.stats as ResticStatsRecord)
      : undefined;
  const restoreStats =
    input.restoreStats && typeof input.restoreStats === "object" && !Array.isArray(input.restoreStats)
      ? (input.restoreStats as ResticStatsRecord)
      : undefined;
  const defaultTz = input.defaultTimezoneOffset ?? DEFAULT_LOG_TZ_OFFSET;
  const journal = parseJournalLines(input.journalLines ?? [], defaultTz);
  const units = input.units ?? {};

  const hasSnapshots = Array.isArray(input.snapshots);
  const hasStats = Boolean(stats && typeof stats.total_size === "number");
  const hasRestoreStats = Boolean(restoreStats && typeof restoreStats.total_size === "number");
  const hasRepoSnapshotCount =
    typeof input.repoSnapshotCount === "number" &&
    Number.isFinite(input.repoSnapshotCount) &&
    input.repoSnapshotCount >= 0;
  const hasDu = typeof input.duBytes === "number" && Number.isFinite(input.duBytes) && input.duBytes >= 0;
  const hasJournalOrUnits =
    journal.summaries.length > 0 ||
    Boolean(journal.copy || journal.check || journal.prune) ||
    Object.values(units).some((u) => u.loadState === "loaded");

  if (!hasSnapshots && !hasStats && !hasRestoreStats && !hasRepoSnapshotCount && !hasDu && !hasJournalOrUnits) {
    return { configured: false, reachable: false };
  }

  // Group snapshots by host to find latest state per host.
  const byHostMap = new Map<string, { ms: number; iso: string; tags: Set<string> }>();
  for (const snap of snapshots) {
    const host = (snap.hostname ?? snap.host ?? "unknown").trim() || "unknown";
    const ms = Date.parse(snap.time);
    if (!Number.isFinite(ms)) continue;
    const prev = byHostMap.get(host);
    if (!prev || ms > prev.ms) {
      byHostMap.set(host, {
        ms,
        iso: new Date(ms).toISOString(),
        tags: new Set(snap.tags ?? []),
      });
    } else if (ms === prev.ms) {
      for (const t of snap.tags ?? []) prev.tags.add(t);
    }
  }

  const latestByHost: NonNullable<ResticBackupSummary["latestByHost"]> = {};
  for (const [host, entry] of byHostMap.entries()) {
    const staleHours = Math.max(0, Number(((nowMs - entry.ms) / 3_600_000).toFixed(2)));
    const ok = staleHours <= hostStaleThresholdHours(host);
    latestByHost[host] = {
      lastSnapshotAt: entry.iso,
      tags: [...entry.tags],
      ok,
      staleHours,
    };
  }

  // True snapshot count prioritizes restore-size snapshots_count or full repo snapshots directory count,
  // never degrading to `--latest 1 --group-by host,tags` group count when du -sb fallback is active.
  const countCandidate =
    typeof restoreStats?.snapshots_count === "number" && Number.isFinite(restoreStats.snapshots_count)
      ? restoreStats.snapshots_count
      : typeof stats?.snapshots_count === "number" && Number.isFinite(stats.snapshots_count)
        ? stats.snapshots_count
        : hasRepoSnapshotCount
          ? input.repoSnapshotCount!
          : undefined;
  const snapshotCount =
    countCandidate !== undefined && countCandidate >= 0
      ? Math.max(Math.trunc(countCandidate), snapshots.length)
      : snapshots.length;

  let dedupBytes: number | undefined;
  let usedFallbackDu = false;
  if (hasStats && !input.statsTimedOut) {
    dedupBytes = stats!.total_size;
    usedFallbackDu = false;
  } else if (hasDu) {
    dedupBytes = input.duBytes!;
    usedFallbackDu = true;
  }

  const journalSummaryBySnap = new Map<string, { totalBytesProcessed?: number; dataAdded?: number; at?: string }>();
  for (const s of journal.summaries) {
    if (s.snapshotId) {
      journalSummaryBySnap.set(s.snapshotId, s);
    }
  }

  // Logical rawBytes MUST come from restore-size (total_size across all snapshots),
  // NEVER from raw-data's total_uncompressed_size.
  let rawBytes: number | undefined;
  if (typeof restoreStats?.total_size === "number" && Number.isFinite(restoreStats.total_size) && restoreStats.total_size >= 0) {
    rawBytes = restoreStats.total_size;
  } else if (typeof stats?.total_restore_size === "number" && Number.isFinite(stats.total_restore_size) && stats.total_restore_size >= 0) {
    rawBytes = stats.total_restore_size;
  } else if (typeof stats?.raw_bytes === "number" && Number.isFinite(stats.raw_bytes) && stats.raw_bytes >= 0) {
    rawBytes = stats.raw_bytes;
  }

  const dedupRatio =
    typeof rawBytes === "number" && rawBytes > 0 && typeof dedupBytes === "number" && dedupBytes >= 0
      ? Math.max(0, 1 - dedupBytes / rawBytes)
      : undefined;

  const sevenDaysAgoMs = nowMs - 7 * 86_400_000;
  let recentAddedSum = 0;
  let hasRecentAdded = false;
  const seenAddedIds = new Set<string>();
  for (const snap of snapshots) {
    const sid = snap.id ?? snap.short_id;
    const ms = Date.parse(snap.time);
    const added =
      typeof snap.summary?.data_added === "number"
        ? snap.summary.data_added
        : sid
          ? journalSummaryBySnap.get(sid)?.dataAdded
          : undefined;
    if (typeof added === "number" && Number.isFinite(added) && Number.isFinite(ms) && ms >= sevenDaysAgoMs) {
      recentAddedSum += added;
      hasRecentAdded = true;
      if (sid) seenAddedIds.add(sid);
    }
  }
  for (const s of journal.summaries) {
    if (s.snapshotId && seenAddedIds.has(s.snapshotId)) continue;
    if (typeof s.dataAdded !== "number" || !Number.isFinite(s.dataAdded)) continue;
    const ms = s.at ? Date.parse(s.at) : nowMs;
    if (Number.isFinite(ms) && ms >= sevenDaysAgoMs) {
      recentAddedSum += s.dataAdded;
      hasRecentAdded = true;
      if (s.snapshotId) seenAddedIds.add(s.snapshotId);
    }
  }

  const offsiteUnit = units["syn-restic-offsite.service"];
  const offsiteConfigured = Boolean(
    journal.copy || journal.check || offsiteUnit?.loadState === "loaded",
  );
  let lastCopyOk = journal.copy?.ok;
  let lastCopyAt = journal.copy?.at;
  const lastCheckOk = journal.check?.ok;
  const lastCheckAt = journal.check?.at;
  if (isUnitFailed(offsiteUnit) && lastCopyOk !== false && lastCheckOk !== false) {
    const unitTs = offsiteUnit?.execMainExitTimestamp;
    const copyMs = lastCopyAt ? Date.parse(lastCopyAt) : 0;
    const unitMs = unitTs ? Date.parse(unitTs) : 0;
    if (!lastCopyAt || unitMs >= copyMs) {
      lastCopyOk = false;
      lastCopyAt = unitTs ?? lastCopyAt;
    }
  }
  const offsiteDetails = [journal.copy?.detail, journal.check?.detail].filter(Boolean).join("；");

  const pruneUnit = units["syn-restic-prune.service"];
  let pruneOk = journal.prune?.ok;
  let pruneAt = journal.prune?.at ?? pruneUnit?.execMainExitTimestamp;
  let pruneDetail = journal.prune?.detail;
  if (isUnitFailed(pruneUnit)) {
    const unitMs = pruneUnit?.execMainExitTimestamp ? Date.parse(pruneUnit.execMainExitTimestamp) : 0;
    const journalMs = journal.prune?.at ? Date.parse(journal.prune.at) : 0;
    if (pruneOk === undefined || unitMs >= journalMs) {
      pruneOk = false;
      pruneAt = pruneUnit?.execMainExitTimestamp ?? pruneAt;
      pruneDetail = pruneDetail ?? (pruneUnit?.result ? `unit=${pruneUnit.result}` : "prune failed");
    }
  } else if (pruneOk === undefined && pruneUnit?.loadState === "loaded" && pruneUnit?.result === "success") {
    pruneOk = true;
  }

  const sourceLeaks = detectResticSourceLeak(snapshots);
  const hasLeak = sourceLeaks.length > 0 || journal.postIngestLeakDetected;
  const leakError = hasLeak
    ? redactSecrets(
        sourceLeaks.length > 0
          ? `快照路径泄露：${sourceLeaks.map((l) => l.path).join("、")}`
          : "快照路径泄露：Post-ingest verification failed",
      )
    : undefined;

  const assetGroups = buildAssetGroups(
    true,
    snapshots,
    latestByHost,
    nowMs,
    input.unbackedRepos,
    input.expectedGroups,
  );

  return {
    configured: true,
    reachable: true,
    checkedAt,
    ...(leakError ? { error: leakError } : {}),
    snapshotCount,
    ...(dedupBytes !== undefined ? { dedupBytes } : {}),
    ...(rawBytes !== undefined ? { rawBytes } : {}),
    ...(dedupRatio !== undefined ? { dedupRatio } : {}),
    ...(hasRecentAdded ? { recentAddedBytes7d: recentAddedSum } : {}),
    usedFallbackDu,
    latestByHost,
    offsite: {
      configured: offsiteConfigured,
      ...(lastCopyAt ? { lastCopyAt } : {}),
      ...(lastCopyOk !== undefined ? { lastCopyOk } : {}),
      ...(lastCheckAt ? { lastCheckAt } : {}),
      ...(lastCheckOk !== undefined ? { lastCheckOk } : {}),
      ...(offsiteDetails ? { detail: offsiteDetails } : {}),
    },
    ...(pruneAt !== undefined || pruneOk !== undefined || pruneDetail
      ? {
          prune: {
            ...(pruneAt ? { lastRunAt: pruneAt } : {}),
            ...(pruneOk !== undefined ? { ok: pruneOk } : {}),
            ...(pruneDetail ? { detail: pruneDetail } : {}),
          },
        }
      : {}),
    assetGroups,
    ...(sourceLeaks.length > 0 ? { sourceLeaks } : {}),
  };
}

/** Parse combined stdout from a remote restic probe command into a summary and stats cache entry. */
export function parseResticProbeOutput(
  stdout: string,
  opts?: {
    now?: Date;
    cachedStats?: CachedStatsEntry | null;
    unbackedRepos?: readonly GitRepoBackupFact[];
    defaultTimezoneOffset?: string;
    expectedGroups?: readonly ResticAssetCatalogEntry[];
  },
): { summary: ResticBackupSummaryWithLeaks; newStatsCache?: CachedStatsEntry; emptyOutput?: boolean } {
  const nowDate = opts?.now ?? new Date();
  const nowMs = nowDate.getTime();
  const trimmed = stdout.trim();
  if (trimmed.includes(SEC_UNCONFIGURED)) {
    return {
      summary: {
        configured: false,
        reachable: true,
        checkedAt: nowDate.toISOString(),
      },
    };
  }
  if (!trimmed) {
    return {
      emptyOutput: true,
      summary: {
        configured: false,
        reachable: false,
        checkedAt: nowDate.toISOString(),
        error: "restic 探针返回空输出",
      },
    };
  }

  const defaultTz = opts?.defaultTimezoneOffset ?? DEFAULT_LOG_TZ_OFFSET;
  const sections = splitProbeSections(stdout);
  const snapshotsRaw = extractJsonValue(sections[SEC_SNAPSHOTS] ?? "");
  const countMatch = /^\s*(\d+)\s*$/m.exec(sections[SEC_SNAPSHOT_COUNT] ?? "");
  const parsedRepoSnapshotCount = countMatch ? Number(countMatch[1]) : null;
  const restoreStatsRaw = extractJsonValue(sections[SEC_STATS_RESTORE] ?? "");
  const statsRaw = extractJsonValue(sections[SEC_STATS] ?? "");
  const duMatch = /^(\d+)\s+/m.exec(sections[SEC_DU] ?? "");
  const duBytes = duMatch ? Number(duMatch[1]) : null;
  const units = parseSystemctlShow(sections[SEC_SYSTEMCTL] ?? "", defaultTz);
  const journalLines = (sections[SEC_JOURNAL] ?? "").split(/\r?\n/).filter(Boolean);

  const hasFreshRestoreStats = Boolean(
    restoreStatsRaw &&
      typeof restoreStatsRaw === "object" &&
      !Array.isArray(restoreStatsRaw) &&
      typeof (restoreStatsRaw as ResticStatsRecord).total_size === "number",
  );
  const hasFreshStats = Boolean(
    statsRaw &&
      typeof statsRaw === "object" &&
      !Array.isArray(statsRaw) &&
      typeof (statsRaw as ResticStatsRecord).total_size === "number",
  );
  const hasDu = duBytes !== null && Number.isFinite(duBytes);

  const restoreRec = hasFreshRestoreStats ? (restoreStatsRaw as ResticStatsRecord) : undefined;
  const rawRec = hasFreshStats ? (statsRaw as ResticStatsRecord) : undefined;

  const resolvedRawBytes =
    typeof restoreRec?.total_size === "number" && Number.isFinite(restoreRec.total_size)
      ? restoreRec.total_size
      : typeof rawRec?.total_restore_size === "number" && Number.isFinite(rawRec.total_restore_size)
        ? rawRec.total_restore_size
        : typeof rawRec?.raw_bytes === "number" && Number.isFinite(rawRec.raw_bytes)
          ? rawRec.raw_bytes
          : undefined;

  const resolvedSnapshotsCount =
    typeof restoreRec?.snapshots_count === "number" && Number.isFinite(restoreRec.snapshots_count)
      ? restoreRec.snapshots_count
      : typeof rawRec?.snapshots_count === "number" && Number.isFinite(rawRec.snapshots_count)
        ? rawRec.snapshots_count
        : parsedRepoSnapshotCount !== null && Number.isFinite(parsedRepoSnapshotCount)
          ? parsedRepoSnapshotCount
          : opts?.cachedStats?.snapshotsCount;

  let effectiveStats: unknown = statsRaw;
  let effectiveRestoreStats: unknown = restoreStatsRaw;
  let effectiveRepoSnapshotCount: number | null = parsedRepoSnapshotCount;
  let effectiveDuBytes: number | null = duBytes;
  let newStatsCache: CachedStatsEntry | undefined;

  if (hasFreshStats) {
    newStatsCache = {
      at: nowMs,
      dedupBytes: rawRec!.total_size,
      rawBytes: resolvedRawBytes,
      snapshotsCount: resolvedSnapshotsCount,
      usedFallbackDu: false,
    };
  } else if (hasDu) {
    newStatsCache = {
      at: nowMs,
      dedupBytes: duBytes!,
      rawBytes: resolvedRawBytes,
      snapshotsCount: resolvedSnapshotsCount,
      usedFallbackDu: true,
    };
  } else if (opts?.cachedStats && nowMs - opts.cachedStats.at < RESTIC_STATS_CACHE_TTL_MS) {
    effectiveRepoSnapshotCount = parsedRepoSnapshotCount ?? opts.cachedStats.snapshotsCount ?? null;
    if (opts.cachedStats.rawBytes !== undefined || opts.cachedStats.snapshotsCount !== undefined) {
      effectiveRestoreStats = {
        ...(opts.cachedStats.rawBytes !== undefined ? { total_size: opts.cachedStats.rawBytes } : {}),
        ...(opts.cachedStats.snapshotsCount !== undefined
          ? { snapshots_count: opts.cachedStats.snapshotsCount }
          : {}),
      };
    }
    if (opts.cachedStats.usedFallbackDu) {
      effectiveStats = undefined;
      effectiveDuBytes = opts.cachedStats.dedupBytes ?? null;
    } else {
      effectiveStats = {
        total_size: opts.cachedStats.dedupBytes,
        ...(opts.cachedStats.rawBytes !== undefined ? { raw_bytes: opts.cachedStats.rawBytes } : {}),
        ...(opts.cachedStats.snapshotsCount !== undefined
          ? { snapshots_count: opts.cachedStats.snapshotsCount }
          : {}),
      };
    }
  }

  const summary = buildResticSummaryFromRaw({
    snapshots: snapshotsRaw,
    stats: effectiveStats,
    restoreStats: effectiveRestoreStats,
    repoSnapshotCount: effectiveRepoSnapshotCount,
    duBytes: effectiveDuBytes,
    units,
    journalLines,
    unbackedRepos: opts?.unbackedRepos,
    expectedGroups: opts?.expectedGroups,
    defaultTimezoneOffset: defaultTz,
    now: nowDate,
  });

  return { summary, newStatsCache };
}

const GIT_DETAIL_SUFFIX_RE = /（(?:未提供 Git 未备份仓巡检结果，状态未知|发现 \d+ 个未提交或未推送代码仓|已核验全部代码仓已同步)）$/;

function applyUnbackedReposToSummary(
  summary: ResticBackupSummaryWithLeaks,
  unbackedRepos?: readonly GitRepoBackupFact[],
): ResticBackupSummaryWithLeaks {
  if (unbackedRepos === undefined || !summary.assetGroups?.some((g) => g.mode === "git")) {
    return summary;
  }
  const hasProbeError = unbackedRepos.some((r) => Boolean(r.error));
  const status: ResticAssetGroupStatus["status"] =
    unbackedRepos.length > 0 ? (hasProbeError ? "missing" : "stale") : "ok";
  const suffix =
    unbackedRepos.length > 0
      ? `（发现 ${unbackedRepos.length} 个未提交或未推送代码仓）`
      : "（已核验全部代码仓已同步）";
  return {
    ...summary,
    assetGroups: summary.assetGroups.map((g) => {
      if (g.mode !== "git") return g;
      const baseDetail = (g.detail ?? "").replace(GIT_DETAIL_SUFFIX_RE, "");
      return { ...g, status, detail: `${baseDetail}${suffix}` };
    }),
  };
}

function resolveResticTargetHost(
  opts: Pick<GetResticBackupSummaryOptions, "dataDir" | "host">,
  backupCfg: ReturnType<typeof resolveUserEnvConfig>["ops"]["backup"],
  hasInjectedRunner: boolean,
): string {
  const explicitHost = opts.host?.trim();
  if (explicitHost) return explicitHost;
  const configuredHost = backupCfg.host?.trim();
  if (configuredHost) return configuredHost;
  const kbPrimaryHost = loadRuntimeSettings(opts.dataDir).kbPrimary?.host?.trim();
  if (
    kbPrimaryHost &&
    backupCfg.expectedGroups?.some((g) => g.mode === "restic" && g.hosts.includes(kbPrimaryHost))
  ) {
    return kbPrimaryHost;
  }
  return hasInjectedRunner ? "remote" : "";
}

function readMockEnvSummary(
  nowDate: Date,
  unbackedRepos?: readonly GitRepoBackupFact[],
): ResticBackupSummaryWithLeaks | null {
  const rawEnv = process.env.SYN_V2_RESTIC_MOCK_JSON;
  if (!rawEnv || !rawEnv.trim()) return null;
  try {
    const parsed = JSON.parse(rawEnv) as Record<string, unknown>;
    if (typeof parsed.configured === "boolean") {
      const checked = ResticBackupSummarySchema.safeParse(parsed);
      if (!checked.success) {
        return { configured: false, reachable: false, error: "SYN_V2_RESTIC_MOCK_JSON 格式无效" };
      }
      const data = checked.data;
      const sourceLeaks = Array.isArray(parsed.sourceLeaks)
        ? (parsed.sourceLeaks as ResticSourceLeak[])
        : undefined;
      const assetGroups =
        data.assetGroups ??
        buildAssetGroups(data.configured, [], data.latestByHost, nowDate.getTime(), unbackedRepos);
      return applyUnbackedReposToSummary(
        {
          ...data,
          assetGroups,
          ...(sourceLeaks?.length ? { sourceLeaks } : {}),
        },
        unbackedRepos,
      );
    }
    return buildResticSummaryFromRaw({
      snapshots: parsed.snapshots,
      stats: parsed.stats,
      restoreStats: parsed.restoreStats,
      repoSnapshotCount: typeof parsed.repoSnapshotCount === "number" ? parsed.repoSnapshotCount : null,
      duBytes: typeof parsed.duBytes === "number" ? parsed.duBytes : null,
      units:
        parsed.units && typeof parsed.units === "object"
          ? (parsed.units as Record<string, Partial<ParsedUnitState>>)
          : undefined,
      journalLines: Array.isArray(parsed.journalLines)
        ? parsed.journalLines.filter((l): l is string => typeof l === "string")
        : typeof parsed.journal === "string"
          ? parsed.journal.split(/\r?\n/)
          : undefined,
      unbackedRepos,
      now: nowDate,
    });
  } catch {
    return { configured: false, reachable: false, error: "SYN_V2_RESTIC_MOCK_JSON 解析失败" };
  }
}

/**
 * Pure in-memory read (< 1ms, zero SSH).
 * Used by /api/ops/alerts and collectOpsAlerts.
 */
export function getCachedResticSummary(now = new Date()): ResticBackupSummaryWithLeaks | undefined {
  const mock = readMockEnvSummary(now);
  if (mock) return mock;
  if (!summaryCache) return undefined;
  if (now.getTime() - summaryCache.at >= RESTIC_SUMMARY_CACHE_TTL_MS) return undefined;
  return summaryCache.data;
}

function buildPreservedFailureSummary(
  errMsg: string,
  fetchNow: Date,
  unbackedRepos?: readonly GitRepoBackupFact[],
): ResticBackupSummaryWithLeaks {
  const checkedAt = fetchNow.toISOString();
  const fetchNowMs = fetchNow.getTime();
  const safeErr = redactSecrets(errMsg);
  if (!lastGoodSummary) {
    return {
      configured: false,
      reachable: false,
      checkedAt,
      error: safeErr,
    };
  }

  // F-057: Preserve last good cached snapshot on SSH/probe failure and recompute staleness honestly.
  let updatedLatestByHost: ResticBackupSummary["latestByHost"] | undefined;
  if (lastGoodSummary.latestByHost) {
    updatedLatestByHost = {};
    for (const [host, info] of Object.entries(lastGoodSummary.latestByHost)) {
      const lastMs = info.lastSnapshotAt ? Date.parse(info.lastSnapshotAt) : Number.NaN;
      const staleHours = Number.isFinite(lastMs)
        ? Math.max(0, Number(((fetchNowMs - lastMs) / 3_600_000).toFixed(2)))
        : info.staleHours;
      const ok =
        staleHours !== undefined
          ? staleHours <= hostStaleThresholdHours(host)
          : info.ok;
      updatedLatestByHost[host] = {
        ...info,
        ...(staleHours !== undefined ? { staleHours } : {}),
        ok,
      };
    }
  }

  const updatedAssetGroups = lastGoodSummary.assetGroups
    ? lastGoodSummary.assetGroups.map((g) => {
        if (g.mode === "git" && unbackedRepos !== undefined) {
          return {
            ...g,
            status: (unbackedRepos.length > 0 ? "stale" : "ok") as ResticAssetGroupStatus["status"],
          };
        }
        if (g.mode === "restic" && g.status === "ok") {
          return {
            ...g,
            status: "stale" as ResticAssetGroupStatus["status"],
          };
        }
        return g;
      })
    : undefined;

  return {
    ...lastGoodSummary,
    reachable: false,
    checkedAt,
    error: safeErr,
    ...(updatedLatestByHost ? { latestByHost: updatedLatestByHost } : {}),
    ...(updatedAssetGroups ? { assetGroups: updatedAssetGroups } : {}),
  };
}

/**
 * Read-only restic backup summary collector with 10-min summary cache,
 * 30-min stats cache (degrading to du -sb), single-flight dedup,
 * and hard isolation refusal in VITEST / SYN_V2_ISOLATED_NETNS.
 */
export async function getResticBackupSummary(
  opts: GetResticBackupSummaryOptions = {},
): Promise<ResticBackupSummaryWithLeaks> {
  const nowDate = opts.now?.() ?? new Date();
  const nowMs = nowDate.getTime();

  const mock = readMockEnvSummary(nowDate, opts.unbackedRepos);
  if (mock) {
    summaryCache = { at: nowMs, data: mock };
    if (mock.configured) lastGoodSummary = mock;
    return mock;
  }

  const effectiveRunner =
    testRunner ?? (opts.runner && opts.runner !== run ? opts.runner : undefined);
  const effectiveDetailed = testDetailedRunner ?? opts.detailedRunner;

  if (!opts.forceRefresh && summaryCache && nowMs - summaryCache.at < RESTIC_SUMMARY_CACHE_TTL_MS) {
    const updated = applyUnbackedReposToSummary(summaryCache.data, opts.unbackedRepos);
    if (updated !== summaryCache.data) {
      summaryCache = { at: summaryCache.at, data: updated };
    }
    return updated;
  }

  if (isIsolatedEnvironment() && !effectiveRunner && !effectiveDetailed) {
    return { configured: false, reachable: false };
  }

  const backupCfg = resolveUserEnvConfig(opts.dataDir).ops.backup;
  const expectedGroups = opts.expectedGroups ?? backupCfg.expectedGroups;
  const targetHost = resolveResticTargetHost(
    opts,
    backupCfg,
    Boolean(effectiveRunner || effectiveDetailed),
  );

  if (!targetHost) {
    return { configured: false, reachable: false };
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  inFlightPromise = (async (): Promise<ResticBackupSummaryWithLeaks> => {
    const fetchNow = opts.now?.() ?? new Date();
    const fetchNowMs = fetchNow.getTime();
    const statsWarm = Boolean(statsCache && fetchNowMs - statsCache.at < RESTIC_STATS_CACHE_TTL_MS);
    const command = statsWarm ? RESTIC_PROBE_FAST_COMMAND : RESTIC_PROBE_FULL_COMMAND;

    try {
      const res = await runRemoteOpsCommand(targetHost, ["bash", "-lc", command], {
        dataDir: opts.dataDir,
        allowCustomHost: Boolean(effectiveRunner || effectiveDetailed),
        runner: effectiveRunner,
        detailedRunner: effectiveDetailed,
        timeoutMs: opts.timeoutMs ?? 15_000,
      });

      if (!res.ok) {
        const failSummary = buildPreservedFailureSummary(
          res.stderr.trim() || `SSH exit ${res.code}`,
          fetchNow,
          opts.unbackedRepos,
        );
        summaryCache = { at: fetchNowMs, data: failSummary };
        return failSummary;
      }

      const { summary, newStatsCache, emptyOutput } = parseResticProbeOutput(res.stdout, {
        now: fetchNow,
        cachedStats: statsWarm ? statsCache : null,
        unbackedRepos: opts.unbackedRepos,
        expectedGroups,
        defaultTimezoneOffset: opts.defaultTimezoneOffset,
      });
      if (emptyOutput) {
        const failSummary = buildPreservedFailureSummary(
          summary.error ?? "restic 探针返回空输出",
          fetchNow,
          opts.unbackedRepos,
        );
        summaryCache = { at: fetchNowMs, data: failSummary };
        return failSummary;
      }
      if (newStatsCache) {
        statsCache = newStatsCache;
      }
      if (summary.configured) {
        lastGoodSummary = summary;
      }
      summaryCache = { at: fetchNowMs, data: summary };
      return summary;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const failSummary = buildPreservedFailureSummary(msg, fetchNow, opts.unbackedRepos);
      summaryCache = { at: fetchNowMs, data: failSummary };
      return failSummary;
    } finally {
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}
