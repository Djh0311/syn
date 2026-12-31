import { assessWorktreeCleanupSafety } from "../gitWorktree";
import { isSensitiveLexicalPath } from "../../shared/sensitivePaths";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBackupStatus } from "../backup";
import { isCredentialPath } from "../../infra/gateway/redlineGate";
import { readBackupLog } from "./freshness";
import { entries, run, runWithTimeout, safePath, type Runner } from "./io";
import { resolvePoracodeDataDir } from "../../adapters/external-bridges/poracodeBridge";
import {
  type DevStateBackupInfo,
  type DevStateContainerEntry,
  type DevStateRepoEntry,
  type DevStateSizeItem,
  type DevStateVolumeEntry,
  type DevStateWorktreeEntry,
  type SynBackupState,
} from "./types";

export const DEFAULT_IDLE_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000;
export const STALE_BACKUP_MS = 26 * 60 * 60 * 1000;
export const CACHE_TTL_MS = 60_000;
export const DEFAULT_DU_TIMEOUT_MS = 45_000;
export const DU_CONCURRENCY = 4;
// Compatibility for the report cleaner in devState.ts. Only hidden entries are excluded.
const hiddenReport = /^\./;
export { hiddenReport as ACTIVE_REPORT_PREFIX };
export const BUCKET_D_NAMES = new Set([".tmp", ".m1-tmp", "probes", "release", "dist"]);
function compilePatternList(patterns?: readonly string[]): RegExp | null {
  const escaped = (patterns ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return escaped.length > 0 ? new RegExp(`(?:${escaped.join("|")})`, "i") : null;
}

export const DOCKER_PS_ARGS = [
  "ps",
  "-a",
  "--filter",
  "status=exited",
  "--filter",
  "status=dead",
  "--filter",
  "status=created",
  "--format",
  "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.CreatedAt}}",
];

export const DOCKER_VOL_ARGS = [
  "volume",
  "ls",
  "--filter",
  "dangling=true",
  "--format",
  "{{.Name}}\t{{.Driver}}",
];

export interface DevStateProcessDirSpec {
  id: string;
  label: string;
  bucket: "B" | "C" | "D";
  path: string;
}

export interface DevStateAiCacheDirSpec {
  id: string;
  label: string;
  path: string;
}

export interface DevStateSynThreadInfo {
  threadId: string;
  busy?: boolean;
  state?: string;
}

export interface DevStateConfig {
  projectPaths: string[];
  kbDir?: string;
  workspaceDir?: string;
  dataDir: string;
  runner?: Runner;
  dirSizer?: (dir: string) => Promise<number>;
  duTimeoutMs?: number;
  backupLogPath?: string;
  backupStatus?: () => SynBackupState;
  processDirs?: DevStateProcessDirSpec[];
  aiCacheDirs?: DevStateAiCacheDirSpec[];
  activeWorktreePaths?: string[];
  synWorktreeThreads?: Record<string, DevStateSynThreadInfo>;
  unreadable?: boolean;
  worktreeProtectionsUnreadable?: boolean;
  idleWorktreeMs?: number;
  now?: () => Date;
  currentCwd?: string;
}

export interface DevStateCollectOptions extends DevStateConfig {
  refresh?: boolean;
}

export interface DevStateCleanOptions {
  dataDir?: string;
  runner?: Runner;
  activeWorktreePaths?: string[];
  synWorktreeThreads?: Record<string, DevStateSynThreadInfo>;
  unreadable?: boolean;
  worktreeProtectionsUnreadable?: boolean;
  currentCwd?: string;
  now?: () => Date;
}

export interface ParsedWorktreeStanza {
  path: string;
  head?: string;
  branch: string | null;
  locked: boolean;
  bare: boolean;
}

/** Return true if a Docker container or volume name matches configured production stack patterns. */
export function isProtectedProdAsset(text: string, prodPatterns?: readonly string[]): boolean {
  const re = compilePatternList(prodPatterns);
  return re ? re.test(text) : false;
}

/** Return true if a Docker container or volume name matches configured business container patterns. */
export function isProtectedAsset(
  text: string,
  assetPatterns?: readonly string[],
  prodPatterns?: readonly string[],
): boolean {
  if (isProtectedProdAsset(text, prodPatterns)) return true;
  const re = compilePatternList(assetPatterns);
  return re ? re.test(text) : false;
}

export function resolveHome(): string {
  return process.env.HOME || os.homedir();
}

export function isSensitivePath(targetPath: string): boolean {
  const normalized = targetPath.normalize("NFKC").replaceAll("\\", "/");
  return isCredentialPath(normalized) || isSensitiveLexicalPath(normalized);
}

export function realOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isSameOrInside(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

export function makeGit(runner: Runner) {
  return (cwd: string, args: string[]) =>
    runner(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
      cwd,
    );
}

export function countPorcelainChanges(records: string[]): { changed: number; untracked: number } {
  let changed = 0;
  let untracked = 0;
  for (let i = 0; i < records.length && records[i]; i++) {
    const code = records[i].slice(0, 2);
    if (code === "??") untracked++;
    else changed++;
    if (/[RC]/.test(code)) i++;
  }
  return { changed, untracked };
}

export function parseWorktreePorcelain(raw: string): ParsedWorktreeStanza[] {
  if (!raw) return [];
  const result: ParsedWorktreeStanza[] = [];
  for (const stanza of raw.split("\0\0").filter(Boolean)) {
    const lines = stanza.split("\0").filter(Boolean);
    const wtLine = lines.find((l) => l.startsWith("worktree "));
    if (!wtLine) continue;
    const headLine = lines.find((l) => l.startsWith("HEAD "));
    const branchLine = lines.find((l) => l.startsWith("branch "));
    result.push({
      path: wtLine.slice("worktree ".length),
      head: headLine ? headLine.slice("HEAD ".length) : undefined,
      branch: branchLine ? branchLine.slice("branch ".length).replace(/^refs\/heads\//, "") : null,
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
      bare: lines.includes("bare"),
    });
  }
  return result;
}

export function buildWorktreeProtectors(
  activeWorktreePaths?: string[],
  synWorktreeThreads?: Record<string, DevStateSynThreadInfo>,
) {
  const activeSet = new Set<string>();
  for (const p of activeWorktreePaths ?? []) {
    activeSet.add(path.resolve(p));
    activeSet.add(realOrResolved(p));
  }
  const threadMap = new Map<string, DevStateSynThreadInfo>();
  for (const [k, info] of Object.entries(synWorktreeThreads ?? {})) {
    threadMap.set(k, info);
    threadMap.set(path.resolve(k), info);
    threadMap.set(realOrResolved(k), info);
  }
  return { activeSet, threadMap };
}

function repoPriority(r: DevStateRepoEntry): number {
  const dirty = r.changed + r.untracked;
  const unpushed = r.unpushed ?? 0;
  if (r.error || dirty > 0 || unpushed > 0 || r.noUpstream || (r.unpushedBranches?.length ?? 0) > 0) {
    return 1 + dirty + unpushed + (r.noUpstream ? 1 : 0);
  }
  return 0;
}

function countFilesSync(target: string): number {
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return 0;
  if (st.isFile()) return 1;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    total += countFilesSync(path.join(target, entry.name));
  }
  return total;
}

function inspectReportsDir(reportsDir: string): { fileCount: number; reportCount: number } {
  let fileCount = 0;
  try {
    for (const entry of entries(reportsDir)) {
      if (entry.name.startsWith(".")) continue;
      const count = countFilesSync(path.join(reportsDir, entry.name));
      fileCount += count;
    }
  } catch {
    return { fileCount: 0, reportCount: 0 };
  }
  return { fileCount, reportCount: fileCount };
}

class MeasureTimeoutError extends Error {
  constructor(message = "统计超时") {
    super(message);
    this.name = "MeasureTimeoutError";
  }
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof MeasureTimeoutError) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as {
    timedOut?: unknown;
    killed?: unknown;
    signal?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  return (
    e.timedOut === true ||
    e.killed === true ||
    e.signal === "SIGTERM" ||
    e.code === "ETIMEDOUT" ||
    e.name === "AbortError" ||
    /timed?\s*out|超时/i.test(String(e.message ?? ""))
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new MeasureTimeoutError()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

interface MeasureSizeResult {
  bytes: number;
  sizeError?: string;
}

async function measureDirSize(
  targetPath: string,
  opts: { runner?: Runner; dirSizer?: (dir: string) => Promise<number>; duTimeoutMs?: number },
): Promise<MeasureSizeResult> {
  if (isSensitivePath(targetPath)) return { bytes: 0 };
  const lstat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (lstat?.isSymbolicLink()) return { bytes: 0 };
  const timeoutMs = opts.duTimeoutMs ?? DEFAULT_DU_TIMEOUT_MS;
  if (opts.dirSizer) {
    try {
      const size = await withTimeout(opts.dirSizer(targetPath), timeoutMs);
      if (Number.isFinite(size) && size >= 0) return { bytes: size };
      return { bytes: 0, sizeError: "统计失败" };
    } catch (err) {
      return { bytes: 0, sizeError: isTimeoutError(err) ? "统计超时" : "统计失败" };
    }
  }
  if (!lstat) return { bytes: 0 };
  if (lstat.isFile()) return { bytes: lstat.size };
  try {
    const out =
      opts.runner && opts.runner !== run
        ? await withTimeout(opts.runner("du", ["-sk", targetPath]), timeoutMs)
        : await runWithTimeout("du", ["-sk", targetPath], { timeoutMs });
    const kb = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    if (Number.isFinite(kb) && kb >= 0) return { bytes: kb * 1024 };
    return { bytes: 0, sizeError: "统计失败" };
  } catch (err) {
    return { bytes: 0, sizeError: isTimeoutError(err) ? "统计超时" : "统计失败" };
  }
}

/** Collect git repository and worktree status entries across configured roots. */
export async function collectReposAndWorktrees(
  opts: DevStateCollectOptions,
  workspaceDir: string,
  runner: Runner,
  nowMs: number,
): Promise<{ repos: DevStateRepoEntry[]; worktrees: DevStateWorktreeEntry[] }> {
  const git = makeGit(runner);
  const candidates = [...opts.projectPaths];
  if (opts.kbDir) candidates.push(opts.kbDir);
  if (workspaceDir) {
    candidates.push(workspaceDir);
    try {
      for (const entry of entries(workspaceDir)) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          candidates.push(path.join(workspaceDir, entry.name));
        }
      }
    } catch {
      // Ignore inaccessible workspaceDir.
    }
  }

  const repoStanzas = new Map<string, ParsedWorktreeStanza[]>();
  const discoveredRoots: string[] = [];
  const seenRoots = new Set<string>();

  for (const candidate of candidates) {
    if (!candidate || isSensitivePath(candidate)) continue;
    let root: string;
    try {
      root = safePath(candidate);
    } catch {
      continue;
    }
    try {
      const top = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
      if (top) {
        root = safePath(top);
      } else if (!fs.existsSync(path.join(root, ".git"))) {
        continue;
      }
    } catch {
      if (!fs.existsSync(path.join(root, ".git"))) continue;
    }
    const rawWt = await git(root, ["worktree", "list", "--porcelain", "-z"]).catch(() => "");
    const stanzas = parseWorktreePorcelain(rawWt);
    let mainRoot = root;
    if (stanzas.length > 0 && !stanzas[0].bare) {
      try {
        mainRoot = safePath(stanzas[0].path);
      } catch {
        mainRoot = root;
      }
    }
    if (seenRoots.has(mainRoot)) continue;
    seenRoots.add(mainRoot);
    discoveredRoots.push(mainRoot);
    if (stanzas.length > 0) repoStanzas.set(mainRoot, stanzas);
  }

  const repos: DevStateRepoEntry[] = [];
  const worktrees: DevStateWorktreeEntry[] = [];
  const seenWorktrees = new Set<string>();
  const realCwd = realOrResolved(opts.currentCwd ?? process.cwd());
  const { activeSet, threadMap } = buildWorktreeProtectors(
    opts.activeWorktreePaths,
    opts.synWorktreeThreads,
  );
  const idleThresholdMs = opts.idleWorktreeMs ?? DEFAULT_IDLE_WORKTREE_MS;

  for (const root of discoveredRoots) {
    const repoName = path.basename(root) || root;
    try {
      const [header, ...records] = (
        await git(root, ["status", "--porcelain=v1", "-b", "--untracked-files=all", "-z"])
      ).split("\0");
      const { changed, untracked } = countPorcelainChanges(records);
      const branch =
        header
          .replace(/^## (?:No commits yet on |Initial commit on )?/, "")
          .split("...")[0]
          .trim() || null;
      const noUpstream = !header.includes("...") || header.endsWith("[gone]");
      let unpushed: number | null = null;
      if (!noUpstream) {
        const counts = (await git(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]))
          .trim()
          .split(/\s+/);
        const parsed = Number(counts[1]);
        unpushed = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
      }
      const lastCommitAt = /^## (?:No commits yet|Initial commit)/.test(header)
        ? null
        : (await git(root, ["log", "-1", "--format=%cI"])).trim() || null;
      const refs = await git(root, [
        "for-each-ref",
        "--format=%(refname:short)%00%(upstream:short)%00%(upstream:track)",
        "refs/heads",
      ]);
      const unpushedBranches = refs
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          const [name, upstream, track] = line.split("\0");
          return !name.startsWith("syn/wt-") && (!upstream || /ahead \d+|gone/.test(track))
            ? [name]
            : [];
        });
      repos.push({
        path: root,
        name: repoName,
        branch,
        changed,
        untracked,
        unpushed,
        noUpstream,
        lastCommitAt,
        unpushedBranches,
      });
    } catch {
      repos.push({
        path: root,
        name: repoName,
        branch: null,
        changed: 0,
        untracked: 0,
        unpushed: null,
        noUpstream: false,
        lastCommitAt: null,
        error: "无法检查",
      });
    }

    const stanzas = repoStanzas.get(root) ?? [];
    const realRepoRoot = realOrResolved(root);
    // Index 0 is always the main working tree; never treat it as a removable worktree.
    for (const stanza of stanzas.slice(1)) {
      if (isSensitivePath(stanza.path)) continue;
      const resolvedWt = path.resolve(stanza.path);
      const realWt = realOrResolved(resolvedWt);
      if (realWt === realRepoRoot || seenWorktrees.has(realWt)) continue;
      seenWorktrees.add(realWt);

      const threadInfo =
        threadMap.get(stanza.path) ?? threadMap.get(resolvedWt) ?? threadMap.get(realWt);
      const source: "syn" | "git" =
        threadInfo ||
        Boolean(stanza.branch?.startsWith("syn/wt-")) ||
        resolvedWt.includes(`${path.sep}modules${path.sep}conversations${path.sep}worktrees`)
          ? "syn"
          : "git";

      const safety = await assessWorktreeCleanupSafety(resolvedWt, undefined, {
        run: git,
        checkUnmergedCommits: false,
      });
      const dirtyCount = safety.dirtyFiles.length;
      let lastCommitAt: string | null = null;
      if (fs.existsSync(resolvedWt)) {
        lastCommitAt =
          (await git(resolvedWt, ["log", "-1", "--format=%cI"]).catch(() => "")).trim() || null;
      } else if (stanza.head) {
        lastCommitAt =
          (await git(root, ["log", "-1", "--format=%cI", stanza.head]).catch(() => "")).trim() || null;
      }

      const commitMs = lastCommitAt ? Date.parse(lastCommitAt) : NaN;
      const elapsedMs = Number.isFinite(commitMs) ? Math.max(0, nowMs - commitMs) : null;
      const idleDays = elapsedMs !== null ? Math.floor(elapsedMs / 86_400_000) : null;

      let protectedReason: string | null = null;
      if (isSameOrInside(realWt, realCwd)) {
        protectedReason = "当前运行目录";
      } else if (stanza.locked) {
        protectedReason = "已锁定 (locked)";
      } else if (opts.worktreeProtectionsUnreadable === true || opts.unreadable === true) {
        protectedReason = "对话工作副本元数据不可读";
      } else if (activeSet.has(resolvedWt) || activeSet.has(realWt)) {
        protectedReason = "活跃工作树";
      } else if (
        threadInfo &&
        (threadInfo.busy || threadInfo.state === "running" || threadInfo.state === "waiting_approval")
      ) {
        protectedReason = "关联 Syn 对话运行中";
      }

      if (!safety.safe) protectedReason ??= safety.reason ?? "无法核实工作副本状态";
      const isProtected = protectedReason !== null;
      const synFinished = threadInfo?.state === "merged" || threadInfo?.state === "discarded";
      const isIdle =
        !isProtected &&
        ((elapsedMs !== null && elapsedMs >= idleThresholdMs) || synFinished);

      worktrees.push({
        repoRoot: root,
        repoName,
        path: resolvedWt,
        branch: stanza.branch,
        idle: isIdle,
        protected: isProtected,
        protectedReason,
        locked: stanza.locked,
        dirtyCount,
        lastCommitAt,
        idleDays,
        threadId: threadInfo?.threadId ?? null,
        source,
      });
    }
  }

  repos.sort((a, b) => repoPriority(b) - repoPriority(a) || a.name.localeCompare(b.name));
  return { repos, worktrees };
}

export interface DockerPatternOptions {
  assetPatterns?: readonly string[];
  prodPatterns?: readonly string[];
}

export function parseExitedContainers(
  raw: string,
  patternOpts?: DockerPatternOptions,
): DevStateContainerEntry[] {
  const list: DevStateContainerEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [id = "", name = "", image = "", status = "", createdAt = ""] = line.split("\t");
    if (!id) continue;
    const combined = `${name} ${image}`;
    const isProtectedProd = isProtectedProdAsset(combined, patternOpts?.prodPatterns);
    const isProtected = isProtectedProd || isProtectedAsset(combined, patternOpts?.assetPatterns, patternOpts?.prodPatterns);
    list.push({
      id: id.trim(),
      name: name.trim() || id.trim(),
      image: image.trim() || "unknown",
      status: status.trim() || "exited",
      createdAt: createdAt.trim() || null,
      isProtectedAsset: isProtected,
      isProtectedProd,
    });
  }
  return list;
}

export function parseDanglingVolumes(
  raw: string,
  patternOpts?: DockerPatternOptions,
): DevStateVolumeEntry[] {
  const list: DevStateVolumeEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = "", driver = "local"] = line.split("\t");
    const trimmed = name.trim();
    if (!trimmed) continue;
    list.push({
      name: trimmed,
      driver: driver.trim() || "local",
      isProtectedAsset: isProtectedAsset(trimmed, patternOpts?.assetPatterns, patternOpts?.prodPatterns),
      isProtectedProd: isProtectedProdAsset(trimmed, patternOpts?.prodPatterns),
    });
  }
  return list;
}

/** Collect exited Docker containers and unused business-stack volumes. */
export async function collectDocker(
  runner: Runner,
  patternOpts?: DockerPatternOptions,
): Promise<{
  dockerAvailable: boolean;
  exitedContainers: DevStateContainerEntry[];
  protectedUnusedVolumes: DevStateVolumeEntry[];
}> {
  let psRaw: string;
  try {
    psRaw = await runner("docker", DOCKER_PS_ARGS);
  } catch {
    return { dockerAvailable: false, exitedContainers: [], protectedUnusedVolumes: [] };
  }
  const exitedContainers = parseExitedContainers(psRaw, patternOpts);
  let protectedUnusedVolumes: DevStateVolumeEntry[] = [];
  try {
    const volRaw = await runner("docker", DOCKER_VOL_ARGS);
    protectedUnusedVolumes = parseDanglingVolumes(volRaw, patternOpts).filter((v) => v.isProtectedAsset);
  } catch {
    protectedUnusedVolumes = [];
  }
  return { dockerAvailable: true, exitedContainers, protectedUnusedVolumes };
}

/** Measure process report/artifact directories and AI CLI cache footprints. */
export async function collectProcessAndAiCaches(
  opts: DevStateCollectOptions,
  home: string,
  workspaceDir: string,
  repos: DevStateRepoEntry[],
): Promise<{
  processFiles: DevStateSizeItem[];
  processTotalBytes: number;
  aiCaches: DevStateSizeItem[];
  aiCacheTotalBytes: number;
}> {
  type SizeTask =
    | { kind: "process"; item: Omit<DevStateSizeItem, "bytes" | "sizeError"> }
    | { kind: "ai"; item: Omit<DevStateSizeItem, "bytes" | "sizeError"> };

  const tasks: SizeTask[] = [];
  const seenProcessPaths = new Set<string>();

  if (opts.processDirs) {
    for (const spec of opts.processDirs) {
      if (!spec.path || isSensitivePath(spec.path)) continue;
      const resolved = path.resolve(spec.path);
      if (seenProcessPaths.has(resolved)) continue;
      seenProcessPaths.add(resolved);
      if (spec.bucket === "B") {
        const { fileCount, reportCount } = inspectReportsDir(resolved);
        const inferredRepoRoot = path.resolve(resolved, "../../..");
        tasks.push({
          kind: "process",
          item: {
            id: spec.id,
            label: spec.label,
            bucket: "B",
            path: resolved,
            fileCount,
            reportCount,
            archivable: reportCount > 0,
            repoRoot: fs.existsSync(inferredRepoRoot) ? inferredRepoRoot : undefined,
          },
        });
      } else {
        tasks.push({
          kind: "process",
          item: {
            id: spec.id,
            label: spec.label,
            bucket: spec.bucket,
            path: resolved,
          },
        });
      }
    }
  } else {
    for (const repo of repos) {
      const reportsDir = path.join(repo.path, "docs", "harness", "reports");
      if (!fs.existsSync(reportsDir) || isSensitivePath(reportsDir)) continue;
      const resolved = path.resolve(reportsDir);
      if (seenProcessPaths.has(resolved)) continue;
      seenProcessPaths.add(resolved);
      const { fileCount, reportCount } = inspectReportsDir(resolved);
      tasks.push({
        kind: "process",
        item: {
          id: `reports:${repo.name}`,
          label: `${repo.name} 阶段报告`,
          bucket: "B",
          path: resolved,
          fileCount,
          reportCount,
          archivable: reportCount > 0,
          repoRoot: repo.path,
        },
      });
    }

    if (workspaceDir && fs.existsSync(workspaceDir)) {
      try {
        for (const entry of entries(workspaceDir)) {
          const full = path.join(workspaceDir, entry.name);
          if (isSensitivePath(full)) continue;
          const isBucketC =
            entry.name.startsWith(".syn-") ||
            entry.name.endsWith("-wt") ||
            entry.name.endsWith(".bak") ||
            entry.name.endsWith(".old");
          if (isBucketC) {
            const resolved = path.resolve(full);
            if (!seenProcessPaths.has(resolved)) {
              seenProcessPaths.add(resolved);
              tasks.push({
                kind: "process",
                item: {
                  id: `proc-c:${entry.name}`,
                  label: entry.name,
                  bucket: "C",
                  path: resolved,
                },
              });
            }
          }
          if (BUCKET_D_NAMES.has(entry.name)) {
            const resolved = path.resolve(full);
            if (!seenProcessPaths.has(resolved)) {
              seenProcessPaths.add(resolved);
              tasks.push({
                kind: "process",
                item: {
                  id: `proc-d:ws:${entry.name}`,
                  label: `workspace/${entry.name}`,
                  bucket: "D",
                  path: resolved,
                },
              });
            }
          }
        }
      } catch {
        // Ignore inaccessible workspaceDir.
      }
    }

    const projectContainers = new Set<string>([
      ...repos.map((r) => r.path),
      ...opts.projectPaths.map((p) => path.resolve(p)),
    ]);
    for (const root of projectContainers) {
      if (!root || isSensitivePath(root) || !fs.existsSync(root)) continue;
      for (const name of BUCKET_D_NAMES) {
        const candidate = path.join(root, name);
        if (!fs.existsSync(candidate) || isSensitivePath(candidate)) continue;
        const resolved = path.resolve(candidate);
        if (seenProcessPaths.has(resolved)) continue;
        seenProcessPaths.add(resolved);
        tasks.push({
          kind: "process",
          item: {
            id: `proc-d:${path.basename(root)}:${name}`,
            label: `${path.basename(root)}/${name}`,
            bucket: "D",
            path: resolved,
          },
        });
      }
    }
  }

  const cacheSpecs: DevStateAiCacheDirSpec[] = opts.aiCacheDirs ?? [
    { id: "gemini", label: "Gemini CLI 缓存", path: path.join(home, ".gemini") },
    {
      id: "agy-cli-homes",
      label: "Antigravity CLI 会话",
      path: path.join(home, ".local/state/lenny/agy-cli-homes"),
    },
    { id: "claude-projects", label: "Claude 项目缓存", path: path.join(home, ".claude/projects") },
    { id: "codex-sessions", label: "Codex 会话", path: path.join(home, ".codex/sessions") },
    { id: "pi-sessions", label: "Pi 会话", path: path.join(home, ".pi/agent/sessions") },
    { id: "poracode", label: "Poracode 数据", path: resolvePoracodeDataDir(home) },
    {
      id: "syn-session-history",
      label: "Syn 会话历史缓存",
      path: path.join(opts.dataDir, "modules/session-history"),
    },
  ];

  for (const spec of cacheSpecs) {
    if (!spec.path || isSensitivePath(spec.path)) continue;
    const resolved = path.resolve(spec.path);
    if (!opts.dirSizer && !fs.existsSync(resolved)) continue;
    tasks.push({
      kind: "ai",
      item: {
        id: spec.id,
        label: spec.label,
        bucket: "ai_cache",
        path: resolved,
      },
    });
  }

  const measured = await mapWithConcurrency(tasks, DU_CONCURRENCY, async (task) => {
    const size = await measureDirSize(task.item.path, {
      runner: opts.runner,
      dirSizer: opts.dirSizer,
      duTimeoutMs: opts.duTimeoutMs,
    });
    return {
      kind: task.kind,
      item: {
        ...task.item,
        bytes: size.bytes,
        ...(size.sizeError ? { sizeError: size.sizeError } : {}),
      } satisfies DevStateSizeItem,
    };
  });

  const processFiles: DevStateSizeItem[] = [];
  const aiCaches: DevStateSizeItem[] = [];
  for (const entry of measured) {
    if (entry.kind === "process") processFiles.push(entry.item);
    else aiCaches.push(entry.item);
  }

  const processTotalBytes = processFiles.reduce((sum, item) => sum + item.bytes, 0);
  const aiCacheTotalBytes = aiCaches.reduce((sum, item) => sum + item.bytes, 0);
  return { processFiles, processTotalBytes, aiCaches, aiCacheTotalBytes };
}

/** Collect Syn local backup status and system 04:15 backup log freshness. */
export function collectBackupInfo(
  opts: DevStateCollectOptions,
  home: string,
  nowMs: number,
): DevStateBackupInfo {
  let syn: SynBackupState;
  if (opts.backupStatus) {
    syn = opts.backupStatus();
  } else {
    try {
      syn = getBackupStatus({ dataDir: opts.dataDir });
    } catch {
      syn = {
        exists: false,
        backedUpAt: null,
        integrityOk: null,
      };
    }
  }

  const defaultLog = path.join(home, "backup.log");
  const explicitLog = opts.backupLogPath;
  const sysApplicable = Boolean(explicitLog) || fs.existsSync(defaultLog);
  const logToRead = explicitLog ?? defaultLog;
  const sysResult = sysApplicable ? readBackupLog(logToRead) : { lastOkAt: null, failed: false };
  const system0415 = {
    applicable: sysApplicable,
    lastOkAt: sysResult.lastOkAt,
    failed: sysResult.failed,
  };

  const validTimestamps: number[] = [];
  if (syn.integrityOk !== false && syn.backedUpAt) {
    const t = Date.parse(syn.backedUpAt);
    if (Number.isFinite(t)) validTimestamps.push(t);
  }
  if (system0415.applicable && system0415.lastOkAt) {
    const t = Date.parse(system0415.lastOkAt);
    if (Number.isFinite(t)) validTimestamps.push(t);
  }
  const latestSuccessAt = validTimestamps.length
    ? new Date(Math.max(...validTimestamps)).toISOString()
    : null;

  const isStale = (iso: string | null | undefined) => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return !Number.isFinite(ms) || nowMs - ms > STALE_BACKUP_MS;
  };

  let status: DevStateBackupInfo["status"] = "idle";
  if (syn.integrityOk === false || (system0415.applicable && system0415.failed)) {
    status = "bad";
  } else if (
    (syn.backedUpAt && isStale(syn.backedUpAt)) ||
    (system0415.applicable && system0415.lastOkAt && isStale(system0415.lastOkAt)) ||
    (syn.exists && !syn.backedUpAt)
  ) {
    status = "warn";
  } else if (latestSuccessAt) {
    status = "ok";
  }

  return { syn, system0415, latestSuccessAt, status };
}
