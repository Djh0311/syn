import type { ResticAssetGroupStatus, ResticBackupSummary } from "../../shared/protocol";

export const RESTIC_SUMMARY_CACHE_TTL_MS = 10 * 60 * 1000;
export const RESTIC_STATS_CACHE_TTL_MS = 30 * 60 * 1000;
export const RESTIC_STALE_DEFAULT_HOURS = 30;
export const RESTIC_STALE_MAC_HOURS = 72;
export const RESTIC_OFFSITE_STALE_DAYS = 12;

export const SEC_UNCONFIGURED = "__SYN_RESTIC_UNCONFIGURED__";
export const SEC_SNAPSHOTS = "__SYN_SEC_SNAPSHOTS__";
export const SEC_SNAPSHOT_COUNT = "__SYN_SEC_SNAPSHOT_COUNT__";
export const SEC_STATS_RESTORE = "__SYN_SEC_STATS_RESTORE__";
export const SEC_STATS = "__SYN_SEC_STATS__";
export const SEC_DU = "__SYN_SEC_DU__";
export const SEC_SYSTEMCTL = "__SYN_SEC_SYSTEMCTL__";
export const SEC_JOURNAL = "__SYN_SEC_JOURNAL__";

export const DEFAULT_LOG_TZ_OFFSET = "+08:00";

const RESTIC_PROBE_HEADER = [
  "REPO=/data/backups/restic",
  'PASS="$HOME/.config/syn-backup/restic-password"',
  '[ -f "$PASS" ] || PASS="$HOME/.config/restic/repo.pass"',
  `[ -d "$REPO" ] || { echo "${SEC_UNCONFIGURED}"; exit 0; }`,
  `echo "${SEC_SNAPSHOTS}"`,
  'restic -r "$REPO" --password-file "$PASS" --no-lock snapshots --json --latest 1 --group-by host,tags || true',
  `echo "${SEC_SNAPSHOT_COUNT}"`,
  'if [ -d "$REPO/snapshots" ]; then find "$REPO/snapshots" -maxdepth 1 -type f | wc -l; fi',
];

const RESTIC_PROBE_FOOTER = [
  `echo "${SEC_SYSTEMCTL}"`,
  "systemctl show syn-restic-ingest.service syn-restic-offsite.service syn-restic-prune.service -p Id,LoadState,ActiveState,SubState,Result,ExecMainExitTimestamp,ExecMainStatus --no-pager 2>/dev/null || true",
  `echo "${SEC_JOURNAL}"`,
  "journalctl -u 'syn-restic-*' -n 50 --no-pager -o short-iso 2>/dev/null || true",
  "journalctl -t syn-restic-ingest -n 50 --no-pager -o short-iso 2>/dev/null || true",
];

// Constant read-only commands with zero shell interpolation.
export const RESTIC_PROBE_FULL_COMMAND = [
  ...RESTIC_PROBE_HEADER,
  `echo "${SEC_STATS_RESTORE}"`,
  'timeout 8 restic -r "$REPO" --password-file "$PASS" --no-lock stats --mode restore-size --json || true',
  `echo "${SEC_STATS}"`,
  'if ! timeout 8 restic -r "$REPO" --password-file "$PASS" --no-lock stats --mode raw-data --json; then',
  `  echo "${SEC_DU}"`,
  '  du -sb "$REPO" || true',
  "fi",
  ...RESTIC_PROBE_FOOTER,
].join("\n");

export const RESTIC_PROBE_FAST_COMMAND = [
  ...RESTIC_PROBE_HEADER,
  ...RESTIC_PROBE_FOOTER,
].join("\n");

export interface ResticSnapshotRecord {
  id?: string;
  short_id?: string;
  time: string;
  hostname?: string;
  host?: string;
  tags?: string[];
  paths?: string[];
  summary?: {
    files_new?: number;
    files_changed?: number;
    files_unmodified?: number;
    data_added?: number;
    data_added_packed?: number;
    total_bytes_processed?: number;
    total_files_processed?: number;
  };
}

export interface ResticStatsRecord {
  total_size?: number;
  total_uncompressed_size?: number;
  total_restore_size?: number;
  raw_bytes?: number;
  total_file_count?: number;
  snapshots_count?: number;
}

export interface ResticSourceLeak {
  snapshotId?: string;
  host?: string;
  path: string;
  reason: string;
}

export type ResticBackupSummaryWithLeaks = ResticBackupSummary & {
  sourceLeaks?: ResticSourceLeak[];
};

export interface ResticAssetCatalogEntry {
  id: string;
  label: string;
  hosts: readonly string[];
  mode: "restic" | "git" | "excluded";
  requiredTags?: readonly string[];
  requireAllHosts?: boolean;
  detail: string;
}

/**
 * Default asset protection catalog is intentionally empty; users can configure
 * custom backup asset groups in `settings.json` under `ops.backup.expectedGroups`.
 */
export const ASSET_PROTECTION_CATALOG: readonly ResticAssetCatalogEntry[] = [];

export interface CachedStatsEntry {
  at: number;
  dedupBytes?: number;
  rawBytes?: number;
  snapshotsCount?: number;
  usedFallbackDu: boolean;
}

export interface ParsedUnitState {
  id: string;
  loadState?: string;
  activeState?: string;
  subState?: string;
  result?: string;
  execMainExitTimestamp?: string;
  execMainStatus?: number;
}

export interface ParsedJournalInfo {
  summaries: Array<{
    snapshotId?: string;
    totalBytesProcessed?: number;
    dataAdded?: number;
    at?: string;
  }>;
  copy?: { ok: boolean; at?: string; detail?: string };
  check?: { ok: boolean; at?: string; detail?: string };
  prune?: { ok: boolean; at?: string; detail?: string };
  postIngestLeakDetected: boolean;
}

export interface GitRepoBackupFact {
  path: string;
  changed?: number;
  untracked?: number;
  unpushed?: number | null;
  noUpstream?: boolean;
  error?: string;
}

export interface ResticRawProbeInput {
  snapshots?: unknown;
  stats?: unknown;
  restoreStats?: unknown;
  repoSnapshotCount?: number | null;
  duBytes?: number | null;
  units?: Record<string, Partial<ParsedUnitState>>;
  journalLines?: string[];
  unbackedRepos?: readonly GitRepoBackupFact[];
  defaultTimezoneOffset?: string;
  now?: Date;
  statsTimedOut?: boolean;
}

function normalizePosixPath(raw: string): string {
  const replaced = raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  if (replaced.length > 1 && replaced.endsWith("/")) {
    return replaced.slice(0, -1);
  }
  return replaced;
}

function inspectPathForLeak(rawPath: string): string | null {
  const norm = normalizePosixPath(rawPath);
  if (!norm) return null;

  const synMatch = /(?:^|\/)\.syn-v2(?:\/(.*))?$/.exec(norm);
  if (synMatch) {
    const sub = synMatch[1] ?? "";
    if (sub !== "backup/latest" && !sub.startsWith("backup/latest/")) {
      return "禁止备份裸 .syn-v2 根或非 backup/latest 子路径";
    }
  }

  if (/(?:^|\/)CREDENTIALS\.txt$/.test(norm)) {
    return "禁止备份凭据文件 CREDENTIALS.txt";
  }
  if (/(?:^|\/)rclone\.conf$/.test(norm)) {
    return "禁止备份凭据文件 rclone.conf";
  }
  if (/(?:^|\/)[^/]+\.(?:key|pem|token)$/.test(norm)) {
    return "禁止备份密钥或令牌文件（.key/.pem/.token）";
  }
  if (/(?:^|\/)\.env(?:\.[^/]+)?$/.test(norm)) {
    return "禁止备份环境变量文件 .env";
  }
  if (/(?:^|\/)(?:restic-password|repo\.pass|offsite\.pass)$/.test(norm)) {
    return "禁止备份 restic 口令文件";
  }
  if (/(?:^|\/)\.ssh(?:\/|$)/.test(norm)) {
    return "禁止备份 SSH 私钥目录";
  }
  return null;
}

/**
 * Pure leak detector for restic snapshot source paths (Redline 2).
 * Allows ~/.syn-v2/backup/latest while precisely blocking bare ~/.syn-v2,
 * CREDENTIALS.txt, rclone.conf, .key/.pem/.token, .env, and password files.
 */
export function detectResticSourceLeak(
  snapshots: ReadonlyArray<
    | string
    | {
        id?: string;
        short_id?: string;
        hostname?: string;
        host?: string;
        paths?: readonly string[];
        snapshots?: ReadonlyArray<{
          id?: string;
          short_id?: string;
          hostname?: string;
          host?: string;
          paths?: readonly string[];
        }>;
      }
  >,
): ResticSourceLeak[] {
  const leaks: ResticSourceLeak[] = [];
  const checkPaths = (
    paths: readonly string[] | undefined,
    meta: { id?: string; short_id?: string; hostname?: string; host?: string },
  ) => {
    for (const rawPath of paths ?? []) {
      const reason = inspectPathForLeak(rawPath);
      if (reason) {
        leaks.push({
          snapshotId: meta.short_id ?? meta.id,
          host: meta.hostname ?? meta.host,
          path: rawPath,
          reason,
        });
      }
    }
  };

  for (const item of snapshots) {
    if (typeof item === "string") {
      const reason = inspectPathForLeak(item);
      if (reason) leaks.push({ path: item, reason });
      continue;
    }
    if (Array.isArray(item.snapshots)) {
      for (const inner of item.snapshots) {
        checkPaths(inner.paths, {
          id: inner.id,
          short_id: inner.short_id,
          hostname: inner.hostname ?? item.hostname,
          host: inner.host ?? item.host,
        });
      }
    }
    checkPaths(item.paths, item);
  }
  return leaks;
}

/** Normalize raw `restic snapshots --json` output into flat snapshot records. */
export function normalizeSnapshots(raw: unknown): ResticSnapshotRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: ResticSnapshotRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    if (Array.isArray(obj.snapshots)) {
      const gk = (obj.group_key && typeof obj.group_key === "object"
        ? obj.group_key
        : {}) as Record<string, unknown>;
      const groupHost = typeof gk.hostname === "string" ? gk.hostname : typeof gk.host === "string" ? gk.host : undefined;
      const groupTags = Array.isArray(gk.tags) ? gk.tags.filter((t): t is string => typeof t === "string") : undefined;
      for (const inner of obj.snapshots) {
        if (!inner || typeof inner !== "object") continue;
        const s = inner as Record<string, unknown>;
        if (typeof s.time !== "string") continue;
        records.push({
          id: typeof s.id === "string" ? s.id : undefined,
          short_id: typeof s.short_id === "string" ? s.short_id : undefined,
          time: s.time,
          hostname: typeof s.hostname === "string" ? s.hostname : typeof s.host === "string" ? s.host : groupHost,
          tags: Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === "string") : groupTags,
          paths: Array.isArray(s.paths) ? s.paths.filter((p): p is string => typeof p === "string") : undefined,
          summary: s.summary && typeof s.summary === "object" ? (s.summary as ResticSnapshotRecord["summary"]) : undefined,
        });
      }
      continue;
    }
    if (typeof obj.time === "string") {
      records.push({
        id: typeof obj.id === "string" ? obj.id : undefined,
        short_id: typeof obj.short_id === "string" ? obj.short_id : undefined,
        time: obj.time,
        hostname: typeof obj.hostname === "string" ? obj.hostname : typeof obj.host === "string" ? obj.host : undefined,
        tags: Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === "string") : undefined,
        paths: Array.isArray(obj.paths) ? obj.paths.filter((p): p is string => typeof p === "string") : undefined,
        summary: obj.summary && typeof obj.summary === "object" ? (obj.summary as ResticSnapshotRecord["summary"]) : undefined,
      });
    }
  }
  return records;
}

/** Return true when a backup host identifier represents a macOS laptop/workstation. */
export function isMacBackupHost(host: string): boolean {
  return /^mac(?:os|book)?(?:[-_].*)?$/i.test(host.trim());
}

/** Return the stale threshold in hours for a given host. */
export function hostStaleThresholdHours(host: string): number {
  return isMacBackupHost(host) ? RESTIC_STALE_MAC_HOURS : RESTIC_STALE_DEFAULT_HOURS;
}

function normalizeOffset(offset: string): string {
  return /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : DEFAULT_LOG_TZ_OFFSET;
}

/**
 * Parse log / systemd timestamps explicitly without silent host-timezone skew (F-057).
 * - Explicit ISO offsets (`Z`, `+08:00`, `+0800`) are preserved as-is.
 * - `UTC` / `GMT` are converted to `Z`.
 * - Naive `YYYY-MM-DD HH:mm:ss`, `BACKUP_OK_YYYYMMDD-HHMMSS`, and `CST` timestamps use explicit `defaultOffset` (`+08:00`).
 */
export function parseExplicitBackupTimestamp(
  raw: string | undefined,
  defaultOffset = DEFAULT_LOG_TZ_OFFSET,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "n/a") return undefined;

  const backupStamp = /^BACKUP_OK_(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(trimmed);
  if (backupStamp) {
    const [, y, m, d, hh, mm, ss] = backupStamp;
    const ms = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}${normalizeOffset(defaultOffset)}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }

  // Strip optional leading weekday name from `systemctl show` timestamps (e.g., "Mon 2026-12-01 05:00:00 UTC")
  const noWeekday = trimmed.replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+/i, "");

  // Explicit ISO offset or Z
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(noWeekday)) {
    const normalized = noWeekday.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }

  // Named UTC / GMT / CST / HKT / SGT suffixes
  const named = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(UTC|GMT|CST|HKT|SGT)$/i.exec(noWeekday);
  if (named) {
    const zone = named[3].toUpperCase();
    const suffix =
      zone === "UTC" || zone === "GMT" ? "Z" : zone === "HKT" || zone === "SGT" ? "+08:00" : normalizeOffset(defaultOffset);
    const ms = Date.parse(`${named[1]}T${named[2]}${suffix}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }

  // Naive date-time without timezone suffix -> apply explicit offset instead of host local TZ
  const naive = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(noWeekday);
  if (naive) {
    const ms = Date.parse(`${naive[1]}T${naive[2]}${normalizeOffset(defaultOffset)}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }

  return undefined;
}

function parseKeyValTokens(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)=([^\s]+)/g)) {
    out[match[1]] = match[2];
  }
  return out;
}

/** Parse restic-related journal lines into summary, copy, check, prune, and leak flags. */
export function parseJournalLines(
  lines: readonly string[],
  defaultOffset = DEFAULT_LOG_TZ_OFFSET,
): ParsedJournalInfo {
  const info: ParsedJournalInfo = {
    summaries: [],
    postIngestLeakDetected: false,
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const prefixTsMatch = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+/.exec(line);
    const lineTs = prefixTsMatch ? parseExplicitBackupTimestamp(prefixTsMatch[1], defaultOffset) : undefined;

    if (/Post-ingest verification failed|\[SYN_RESTIC_LEAK\]/i.test(line)) {
      info.postIngestLeakDetected = true;
    }

    const summaryIdx = line.indexOf("RESTIC_SUMMARY ");
    if (summaryIdx !== -1) {
      const jsonPart = line.slice(summaryIdx + "RESTIC_SUMMARY ".length).trim();
      try {
        const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
        info.summaries.push({
          snapshotId: typeof parsed.snapshot_id === "string" ? parsed.snapshot_id : undefined,
          totalBytesProcessed:
            typeof parsed.total_bytes_processed === "number" && Number.isFinite(parsed.total_bytes_processed)
              ? parsed.total_bytes_processed
              : undefined,
          dataAdded:
            typeof parsed.data_added === "number" && Number.isFinite(parsed.data_added)
              ? parsed.data_added
              : undefined,
          at: lineTs,
        });
      } catch {
        // Ignore malformed RESTIC_SUMMARY line.
      }
      continue;
    }

    if (line.includes("[SYN_RESTIC_COPY]")) {
      const kv = parseKeyValTokens(line);
      const ok = kv.status === "ok";
      const at = parseExplicitBackupTimestamp(kv.at, defaultOffset) ?? lineTs;
      info.copy = {
        ok,
        at,
        detail: ok ? undefined : kv.reason || (kv.exit ? `exit=${kv.exit}` : "copy failed"),
      };
      continue;
    }

    if (line.includes("[SYN_RESTIC_CHECK]")) {
      const kv = parseKeyValTokens(line);
      const ok = kv.status === "ok";
      const at = parseExplicitBackupTimestamp(kv.at, defaultOffset) ?? lineTs;
      info.check = {
        ok,
        at,
        detail: ok ? (kv.subset ? `subset=${kv.subset}` : undefined) : kv.exit ? `exit=${kv.exit}` : "check failed",
      };
      continue;
    }

    if (line.includes("[SYN_RESTIC_PRUNE]")) {
      const kv = parseKeyValTokens(line);
      const ok = kv.status === "ok";
      const at = parseExplicitBackupTimestamp(kv.at, defaultOffset) ?? lineTs;
      info.prune = {
        ok,
        at,
        detail: ok ? undefined : kv.reason || (kv.exit ? `exit=${kv.exit}` : "prune failed"),
      };
    }
  }

  return info;
}

/** Parse `systemctl show` multi-unit output into keyed unit status records. */
export function parseSystemctlShow(
  text: string,
  defaultOffset = DEFAULT_LOG_TZ_OFFSET,
): Record<string, ParsedUnitState> {
  const units: Record<string, ParsedUnitState> = {};
  for (const block of text.split(/\r?\n\r?\n+/)) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const raw: Record<string, string> = {};
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq > 0) raw[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const id = raw.Id;
    if (!id) continue;
    const exitStatus = raw.ExecMainStatus !== undefined ? Number(raw.ExecMainStatus) : undefined;
    units[id] = {
      id,
      loadState: raw.LoadState,
      activeState: raw.ActiveState,
      subState: raw.SubState,
      result: raw.Result,
      execMainExitTimestamp: parseExplicitBackupTimestamp(raw.ExecMainExitTimestamp, defaultOffset),
      execMainStatus: Number.isFinite(exitStatus) ? exitStatus : undefined,
    };
  }
  return units;
}

/** Extract the first JSON array or object found inside a probe output section. */
export function extractJsonValue(section: string): unknown {
  const trimmed = section.trim();
  if (!trimmed) return undefined;
  const arrIdx = trimmed.indexOf("[");
  const objIdx = trimmed.indexOf("{");
  const start = arrIdx === -1 ? objIdx : objIdx === -1 ? arrIdx : Math.min(arrIdx, objIdx);
  if (start === -1) return undefined;
  try {
    return JSON.parse(trimmed.slice(start));
  } catch {
    return undefined;
  }
}

/** Split raw probe stdout by sentinel section markers. */
export function splitProbeSections(stdout: string): Record<string, string> {
  const markers = [
    SEC_UNCONFIGURED,
    SEC_SNAPSHOTS,
    SEC_SNAPSHOT_COUNT,
    SEC_STATS_RESTORE,
    SEC_STATS,
    SEC_DU,
    SEC_SYSTEMCTL,
    SEC_JOURNAL,
  ];
  const sections: Record<string, string> = {};
  let current: string | null = null;
  const buf: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const marker = markers.find((m) => line.trim() === m);
    if (marker) {
      if (current) sections[current] = buf.join("\n");
      current = marker;
      buf.length = 0;
    } else if (current) {
      buf.push(line);
    }
  }
  if (current) sections[current] = buf.join("\n");
  return sections;
}

/** Determine whether a systemd unit state indicates failure. */
export function isUnitFailed(unit: Partial<ParsedUnitState> | undefined): boolean {
  if (!unit) return false;
  if (unit.activeState === "failed") return true;
  if (unit.result && unit.result !== "success" && unit.result !== "exit-code") return true;
  if (unit.result === "exit-code" || (unit.execMainStatus !== undefined && unit.execMainStatus !== 0)) {
    return true;
  }
  return false;
}

function snapshotMatchesGroup(snap: ResticSnapshotRecord, group: ResticAssetCatalogEntry): boolean {
  const host = (snap.hostname ?? snap.host ?? "").trim();
  const tags = snap.tags ?? [];
  if (group.hosts.includes(host)) {
    if (!group.requiredTags?.length || !tags.length) return true;
    return group.requiredTags.some((t) => tags.includes(t));
  }
  // Edge collectors may ingest under --host edge with matching requiredTags.
  if (host === "edge" && group.requiredTags?.length) {
    return group.requiredTags.some((t) => tags.includes(t));
  }
  return false;
}

/** Build asset-group protection status entries from snapshots, host state, and git repo facts. */
export function buildAssetGroups(
  configured: boolean,
  snapshots: readonly ResticSnapshotRecord[],
  latestByHost: ResticBackupSummary["latestByHost"],
  nowMs: number,
  unbackedRepos?: readonly GitRepoBackupFact[],
  catalog: readonly ResticAssetCatalogEntry[] = ASSET_PROTECTION_CATALOG,
): ResticAssetGroupStatus[] {
  return catalog.map((entry): ResticAssetGroupStatus => {
    if (entry.mode === "git") {
      if (unbackedRepos === undefined) {
        return {
          id: entry.id,
          label: entry.label,
          hosts: [...entry.hosts],
          mode: "git",
          status: "unconfigured",
          detail: `${entry.detail}（未提供 Git 未备份仓巡检结果，状态未知）`,
        };
      }
      if (unbackedRepos.length > 0) {
        const hasProbeError = unbackedRepos.some((r) => Boolean(r.error));
        return {
          id: entry.id,
          label: entry.label,
          hosts: [...entry.hosts],
          mode: "git",
          status: hasProbeError ? "missing" : "stale",
          detail: `${entry.detail}（发现 ${unbackedRepos.length} 个未提交或未推送代码仓）`,
        };
      }
      return {
        id: entry.id,
        label: entry.label,
        hosts: [...entry.hosts],
        mode: "git",
        status: "ok",
        detail: `${entry.detail}（已核验全部代码仓已同步）`,
      };
    }
    if (entry.mode === "excluded") {
      return {
        id: entry.id,
        label: entry.label,
        hosts: [...entry.hosts],
        mode: "excluded",
        status: "excluded",
        detail: entry.detail,
      };
    }
    if (!configured) {
      return {
        id: entry.id,
        label: entry.label,
        hosts: [...entry.hosts],
        mode: "restic",
        status: "unconfigured",
        detail: entry.detail,
      };
    }

    const matched = snapshots.filter((s) => snapshotMatchesGroup(s, entry));
    if (matched.length === 0) {
      // Fall back to latestByHost when mock summary had no raw snapshots list (e.g. SYN_V2_RESTIC_MOCK_JSON).
      const hostEntries = entry.hosts
        .map((h) => ({ host: h, info: latestByHost?.[h] }))
        .filter((x) => Boolean(x.info));
      if (hostEntries.length === 0) {
        return {
          id: entry.id,
          label: entry.label,
          hosts: [...entry.hosts],
          mode: "restic",
          status: "missing",
          detail: entry.detail,
        };
      }
      const allCovered = !entry.requireAllHosts || hostEntries.length === entry.hosts.length;
      const anyStale = hostEntries.some((x) => !x.info!.ok);
      const timestamps = hostEntries
        .map((x) => x.info?.lastSnapshotAt)
        .filter((t): t is string => Boolean(t))
        .sort();
      return {
        id: entry.id,
        label: entry.label,
        hosts: [...entry.hosts],
        mode: "restic",
        status: allCovered && !anyStale ? "ok" : "stale",
        lastBackupAt: timestamps.at(-1),
        detail: entry.detail,
      };
    }

    const latestTimeMs = Math.max(
      ...matched.map((s) => Date.parse(s.time)).filter((t) => Number.isFinite(t)),
    );
    const lastBackupAt = Number.isFinite(latestTimeMs) ? new Date(latestTimeMs).toISOString() : undefined;

    let anyStale = false;
    const missingHosts: string[] = [];
    if (entry.requireAllHosts) {
      for (const h of entry.hosts) {
        const hostSnaps = matched.filter((s) => (s.hostname ?? s.host) === h);
        if (!hostSnaps.length) {
          missingHosts.push(h);
          continue;
        }
        const newestMs = Math.max(...hostSnaps.map((s) => Date.parse(s.time)).filter(Number.isFinite));
        const ageHours = (nowMs - newestMs) / 3_600_000;
        if (!Number.isFinite(ageHours) || ageHours > hostStaleThresholdHours(h)) {
          anyStale = true;
        }
      }
    } else {
      for (const s of matched) {
        const host = s.hostname ?? s.host ?? "";
        const ms = Date.parse(s.time);
        const ageHours = (nowMs - ms) / 3_600_000;
        if (Number.isFinite(ageHours) && ageHours > hostStaleThresholdHours(host)) {
          anyStale = true;
        }
      }
    }

    const status: ResticAssetGroupStatus["status"] =
      missingHosts.length === entry.hosts.length
        ? "missing"
        : anyStale || missingHosts.length > 0
          ? "stale"
          : "ok";
    const detail =
      missingHosts.length > 0 ? `${entry.detail}（缺少：${missingHosts.join("、")}）` : entry.detail;

    return {
      id: entry.id,
      label: entry.label,
      hosts: [...entry.hosts],
      mode: "restic",
      status,
      ...(lastBackupAt ? { lastBackupAt } : {}),
      detail,
    };
  });
}
