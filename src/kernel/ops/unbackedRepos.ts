import fs from "node:fs";
import path from "node:path";
import { run, entries, safePath, type Runner } from "./io";
import { readBackupLog } from "./freshness";
import { getBackupStatus } from "../backup";
import type { BackupCardSummary, UnbackedRepoEntry, SynBackupState } from "./types";

const UNBACKED_REPOS_CACHE_TTL_MS = 30_000;

interface UnbackedCacheEntry {
  at: number;
  data: UnbackedRepoEntry[];
}

const unbackedCache = new Map<string, UnbackedCacheEntry>();
const unbackedInFlight = new Map<string, Promise<UnbackedRepoEntry[]>>();
const runnerIds = new WeakMap<Runner, number>();
let nextRunnerId = 1;

function getRunnerCacheId(runner?: Runner): string {
  if (!runner || runner === run) return "default";
  let id = runnerIds.get(runner);
  if (!id) {
    id = nextRunnerId++;
    runnerIds.set(runner, id);
  }
  return `custom:${id}`;
}

function buildCacheKey(opts: {
  projectPaths: readonly string[];
  kbDir?: string;
  workspaceDir?: string;
  runner?: Runner;
}): string {
  const norm = (p?: string) => (p ? path.resolve(p) : "");
  const projects = [...new Set(opts.projectPaths.map((p) => path.resolve(p)))].sort();
  return JSON.stringify([
    projects,
    norm(opts.kbDir),
    norm(opts.workspaceDir),
    getRunnerCacheId(opts.runner),
  ]);
}

export function clearUnbackedReposCache(): void {
  unbackedCache.clear();
  unbackedInFlight.clear();
}

async function computeUnbackedRepos(opts: {
  projectPaths: string[];
  kbDir?: string;
  workspaceDir?: string;
  runner?: Runner;
}): Promise<UnbackedRepoEntry[]> {
  const paths = [...opts.projectPaths];
  if (opts.kbDir) paths.push(opts.kbDir);
  if (opts.workspaceDir)
    paths.push(
      opts.workspaceDir,
      ...entries(opts.workspaceDir)
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => path.join(opts.workspaceDir!, e.name)),
    );
  const roots = new Set<string>(),
    results: UnbackedRepoEntry[] = [];
  const git = (cwd: string, args: string[]) =>
    (opts.runner ?? run)(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
      cwd,
    );
  for (const candidate of paths) {
    let root: string;
    try {
      root = safePath(candidate);
    } catch {
      continue;
    }
    try {
      root = safePath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
    } catch {
      if (!fs.existsSync(path.join(candidate, ".git"))) continue;
    }
    if (roots.has(root)) continue;
    roots.add(root);
    try {
      const [header, ...records] = (
        await git(root, ["status", "--porcelain=v1", "-b", "--untracked-files=all", "-z"])
      ).split("\0");
      let changed = 0,
        untracked = 0;
      for (let i = 0; i < records.length && records[i]; i++) {
        const code = records[i].slice(0, 2);
        if (code === "??") untracked++;
        else changed++;
        if (/[RC]/.test(code)) i++;
      }
      const branch = header.replace(/^## (?:No commits yet on |Initial commit on )?/, "").split("...")[0];
      const noUpstream = !header.includes("...") || header.endsWith("[gone]");
      const unpushed = noUpstream
        ? null
        : Number(
            (await git(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"])).trim().split(/\s+/)[1],
          );
      const lastCommitAt = /^## (No commits yet|Initial commit)/.test(header)
        ? null
        : (await git(root, ["log", "-1", "--format=%cI"])).trim();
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
          return !name.startsWith("syn/wt-") && (!upstream || /ahead \d+|gone/.test(track)) ? [name] : [];
        });
      if (changed || untracked || unpushed || noUpstream || unpushedBranches.length)
        results.push({
          path: root,
          branch,
          changed,
          untracked,
          unpushed,
          noUpstream,
          lastCommitAt,
          unpushedBranches,
        });
    } catch {
      results.push({
        path: root,
        branch: null,
        changed: 0,
        untracked: 0,
        unpushed: null,
        noUpstream: false,
        lastCommitAt: null,
        error: "无法检查",
      });
    }
  }
  return results;
}

export async function listUnbackedRepos(opts: {
  projectPaths: string[];
  kbDir?: string;
  workspaceDir?: string;
  runner?: Runner;
  refresh?: boolean;
  now?: () => Date;
}) {
  const nowMs = (opts.now?.() ?? new Date()).getTime();
  const key = buildCacheKey(opts);
  if (!opts.refresh) {
    const cached = unbackedCache.get(key);
    if (cached && nowMs - cached.at < UNBACKED_REPOS_CACHE_TTL_MS) {
      return cached.data;
    }
  }
  const existingFlight = unbackedInFlight.get(key);
  if (existingFlight) {
    return existingFlight;
  }
  const promise = computeUnbackedRepos(opts)
    .then((data) => {
      unbackedCache.set(key, { at: (opts.now?.() ?? new Date()).getTime(), data });
      return data;
    })
    .finally(() => {
      unbackedInFlight.delete(key);
    });
  unbackedInFlight.set(key, promise);
  return promise;
}

export const scanUnbackedRepos = listUnbackedRepos;

export async function getBackupCardSummary(
  opts: Parameters<typeof listUnbackedRepos>[0] & {
    dataDir: string;
    backupLog?: string;
    backupStatus?: () => SynBackupState;
  },
): Promise<BackupCardSummary> {
  return {
    syn: opts.backupStatus?.() ?? getBackupStatus({ dataDir: opts.dataDir }),
    wsl: readBackupLog(opts.backupLog),
    unbackedRepos: await listUnbackedRepos(opts),
  };
}
