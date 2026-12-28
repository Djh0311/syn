import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { parseUnifiedDiff, type FileDiffResponse } from "../shared/fileDiff";
import type {
  GitChangedFileEntry,
  GitChangedFileStatus,
  ProjectFileSearchHit,
  ProjectFileSearchResponse,
  ProjectGitStatusResponse,
} from "../shared/contracts/projectFiles";
import type { ProjectFilesResponse } from "../shared/protocol";
import { isAttachmentDirectoryOrFile } from "./attachmentPaths";
import { defaultDataDir } from "./config";
import { httpError } from "./db";
import { IGNORED_NODE_FILE_SEGMENTS, createSensitivePathChecker } from "./nodeFileLocator";

const SEARCH_IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  "dist",
  "dist-electron",
  "out",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "target",
  ".DS_Store",
  "Thumbs.db",
]);

const MAX_SEARCH_SCAN_ENTRIES = 60_000;
const MAX_SEARCH_SCAN_DEPTH = 16;
const MAX_SEARCH_SCAN_MS = 2_000;
const SEARCH_BATCH_ENTRIES = 128;
const SEARCH_BATCH_SLICE_MS = 8;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
const MAX_GIT_STATUS_FILES = 2_000;
const GIT_STATUS_TIMEOUT_MS = 4_000;
const MAX_DIFF_CHARS = 256 * 1024;

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function assertSafeRelativeInput(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    path.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed) ||
    trimmed.split(/[\\/]/).includes("..")
  ) {
    throw httpError(403, "Outside project");
  }
  const clean = trimmed.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.split("/").includes("..")) {
    throw httpError(403, "Outside project");
  }
  return clean;
}

function assertCleanProjectRoot(cwd: string): string {
  if (!cwd || !fs.existsSync(cwd)) {
    throw httpError(404, "Project directory missing");
  }
  const root = fs.realpathSync(cwd);
  if (!fs.statSync(root).isDirectory()) {
    throw httpError(400, "Expected project directory");
  }
  return root;
}

export function listProjectFiles(cwd: string, relDir = "", dataDir?: string): ProjectFilesResponse {
  const root = fs.realpathSync(cwd);
  const isSensitive = createSensitivePathChecker({ dir: dataDir ?? defaultDataDir() }, root, { projectScoped: true });
  const clean = relDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (
    clean.includes("\0") ||
    path.isAbsolute(clean) ||
    path.win32.isAbsolute(clean) ||
    clean.split("/").includes("..")
  )
    throw httpError(403, "Outside project");
  const joined = clean ? path.join(root, clean) : root;
  if (isSensitive(joined)) throw httpError(403, "不能访问敏感目录");
  const target = fs.realpathSync(joined);
  if (!isInsideRoot(root, target)) throw httpError(403, "Outside project");
  if (isSensitive(target)) throw httpError(403, "不能访问敏感目录");
  if (!fs.statSync(target).isDirectory()) throw httpError(400, "Expected directory");

  const out: ProjectFilesResponse["entries"] = [];
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (IGNORED_NODE_FILE_SEGMENTS.has(entry.name.toLowerCase()) || entry.name.startsWith("._")) continue;
    const childPath = path.join(target, entry.name);
    if (isSensitive(childPath)) continue;
    const child = directoryChild(root, target, entry);
    if (!child || isSensitive(child.file)) continue;
    const relPath = clean ? `${clean}/${entry.name}` : entry.name;
    out.push({
      name: entry.name,
      relPath,
      isDir: child.isDir,
      ...(child.size !== undefined ? { sizeBytes: child.size } : {}),
      ...(child.mtimeMs !== undefined ? { mtimeMs: child.mtimeMs } : {}),
    });
  }
  out.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, "zh"));
  // Size is optional. Keep it for the original first screen, without a
  // metadata lookup per off-screen file in a large directory.
  for (const entry of out.slice(0, 500)) {
    if (!entry.isDir && entry.sizeBytes === undefined) entry.sizeBytes = fileSize(path.join(target, entry.name));
  }
  return { dir: clean, entries: out };
}

function directoryChild(
  root: string,
  dir: string,
  entry: fs.Dirent,
): { file: string; isDir: boolean; size?: number; mtimeMs?: number } | undefined {
  const file = path.join(dir, entry.name);
  if (entry.isDirectory() || entry.isFile()) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return {
      file,
      isDir: entry.isDirectory(),
      ...(st ? { mtimeMs: st.mtimeMs } : {}),
    };
  }
  if (!entry.isSymbolicLink()) return;
  try {
    const resolved = fs.realpathSync(file);
    if (!isInsideRoot(root, resolved)) return;
    const st = fs.statSync(resolved);
    if (st.isDirectory()) return { file: resolved, isDir: true, mtimeMs: st.mtimeMs };
    if (st.isFile()) return { file: resolved, isDir: false, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return undefined; // Broken links cannot be previewed or searched.
  }
}

function fileSize(file: string) {
  try { return fs.lstatSync(file).size; } catch { return undefined; }
}

function subsequenceScore(target: string, query: string): number {
  if (!query || query.length > target.length) return 0;
  let ti = 0;
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  let firstMatch = -1;

  while (ti < target.length && qi < query.length) {
    if (target.charCodeAt(ti) === query.charCodeAt(qi)) {
      if (firstMatch < 0) firstMatch = ti;
      consecutive += 1;
      const prev = ti > 0 ? target[ti - 1] : "/";
      const boundary = ti === 0 || prev === "/" || prev === "_" || prev === "-" || prev === ".";
      score += 10 + consecutive * 6 + (boundary ? 12 : 0);
      qi += 1;
    } else {
      consecutive = 0;
    }
    ti += 1;
  }

  if (qi !== query.length) return 0;
  const spanPenalty = Math.max(0, ti - firstMatch - query.length) * 0.4;
  return Math.max(1, score - firstMatch * 0.2 - spanPenalty - target.length * 0.05);
}

function scoreProjectFile(relPath: string, name: string, cleanQuery: string): number {
  if (!cleanQuery) return 1;
  const q = cleanQuery.toLowerCase();
  const nameLower = name.toLowerCase();
  const relLower = relPath.toLowerCase();
  const depth = relPath.split("/").length - 1;

  if (nameLower === q) return 1000 - depth * 2;
  if (relLower === q) return 960;
  if (relLower.endsWith("/" + q)) return 920 - depth;
  if (nameLower.startsWith(q)) return 820 - (nameLower.length - q.length) * 0.5 - depth;

  const nameIdx = nameLower.indexOf(q);
  if (nameIdx >= 0) return 680 - nameIdx * 2 - (nameLower.length - q.length) * 0.2 - depth;

  const relIdx = relLower.indexOf(q);
  if (relIdx >= 0) return 520 - relIdx * 0.4 - relLower.length * 0.1;

  if (!q.includes("/")) {
    const nameSub = subsequenceScore(nameLower, q);
    if (nameSub > 0) return 260 + nameSub - depth * 1.5;
  }

  const relSub = subsequenceScore(relLower, q);
  if (relSub > 0) return 120 + relSub;
  return 0;
}

function prepareProjectSearch(cwd: string, query: string, limit: number, dataDir?: string) {
  const root = assertCleanProjectRoot(cwd);
  const isSensitive = createSensitivePathChecker({ dir: dataDir ?? defaultDataDir() }, root, { projectScoped: true });
  const rawQuery = String(query ?? "");
  const trimmed = rawQuery.trim();
  const cleanQuery = trimmed.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    path.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed) ||
    cleanQuery.split("/").includes("..")
  ) {
    throw httpError(403, "Outside project");
  }
  const boundedLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_SEARCH_LIMIT)));
  return { root, isSensitive, rawQuery, cleanQuery, boundedLimit };
}

function shouldSkipSearchEntry(name: string): boolean {
  return SEARCH_IGNORED_NAMES.has(name) || IGNORED_NODE_FILE_SEGMENTS.has(name.toLowerCase()) || name.startsWith("._");
}

function collectSearchMatch(
  root: string,
  filePath: string,
  name: string,
  cleanQuery: string,
  matches: ProjectFileSearchHit[],
): void {
  const relPath = path.relative(root, filePath).split(path.sep).join("/");
  if (!relPath) return;
  const score = scoreProjectFile(relPath, name, cleanQuery);
  if (score <= 0) return;
  const slash = relPath.lastIndexOf("/");
  matches.push({
    relPath,
    name,
    dir: slash > 0 ? relPath.slice(0, slash) : "",
    score: Math.round(score * 100) / 100,
  });
}

function rankSearchMatches(matches: ProjectFileSearchHit[], scanTruncated: boolean, boundedLimit: number) {
  matches.sort(
    (a, b) => b.score - a.score || a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath),
  );
  return {
    truncated: scanTruncated || matches.length > boundedLimit,
    top: matches.slice(0, boundedLimit),
  };
}

async function directoryChildAsync(
  root: string,
  dir: string,
  entry: fs.Dirent,
): Promise<{ file: string; isDir: boolean } | undefined> {
  const file = path.join(dir, entry.name);
  if (entry.isDirectory() || entry.isFile()) {
    return { file, isDir: entry.isDirectory() };
  }
  if (!entry.isSymbolicLink()) return undefined;
  try {
    const resolved = await fs.promises.realpath(file);
    if (!isInsideRoot(root, resolved)) return undefined;
    const st = await fs.promises.stat(resolved);
    if (st.isDirectory()) return { file: resolved, isDir: true };
    if (st.isFile()) return { file: resolved, isDir: false };
  } catch {
    return undefined;
  }
  return undefined;
}

function createSearchAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message || "Project file search aborted"
      : typeof reason === "string" && reason.trim()
        ? reason
        : "Project file search aborted";
  return Object.assign(new Error(message), {
    name: "AbortError",
    code: "ABORT_ERR",
    status: 499,
    statusCode: 499,
    ...(reason !== undefined ? { cause: reason } : {}),
  });
}

const yieldSearchLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function searchProjectFiles(
  cwd: string,
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
  dataDir?: string,
): ProjectFileSearchResponse {
  const { root, isSensitive, rawQuery, cleanQuery, boundedLimit } = prepareProjectSearch(cwd, query, limit, dataDir);
  const deadline = performance.now() + MAX_SEARCH_SCAN_MS;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const visitedDirs = new Set<string>();
  const matches: ProjectFileSearchHit[] = [];
  let visitedEntries = 0;
  let scanTruncated = false;

  scan: for (let i = 0; i < queue.length; i++) {
    const { dir, depth } = queue[i]!;
    if (visitedEntries >= MAX_SEARCH_SCAN_ENTRIES || performance.now() >= deadline) {
      scanTruncated = true;
      break;
    }
    let resolvedDir: string;
    try {
      resolvedDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (!isInsideRoot(root, resolvedDir) || visitedDirs.has(resolvedDir)) continue;
    visitedDirs.add(resolvedDir);

    let handle: fs.Dir | undefined;
    try {
      handle = fs.opendirSync(resolvedDir);
      for (;;) {
        if (visitedEntries >= MAX_SEARCH_SCAN_ENTRIES || performance.now() >= deadline) {
          scanTruncated = true;
          break scan;
        }
        const ent = handle.readSync();
        if (!ent) break;
        visitedEntries += 1;
        if (shouldSkipSearchEntry(ent.name)) continue;

        const candidatePath = path.join(resolvedDir, ent.name);
        if (isSensitive(candidatePath)) continue;
        const child = directoryChild(root, resolvedDir, ent);
        if (!child || isSensitive(child.file)) continue;
        if (child.isDir) {
          if (depth + 1 <= MAX_SEARCH_SCAN_DEPTH && !visitedDirs.has(child.file)) {
            queue.push({ dir: child.file, depth: depth + 1 });
          }
          continue;
        }
        collectSearchMatch(root, child.file, ent.name, cleanQuery, matches);
      }
    } catch {
      /* Ignore unreadable subdirectory during bounded search. */
    } finally {
      handle?.closeSync();
    }
  }

  const { truncated, top } = rankSearchMatches(matches, scanTruncated, boundedLimit);
  return {
    query: rawQuery,
    truncated,
    matches: top.map((hit) => ({ ...hit, sizeBytes: fileSize(path.join(root, hit.relPath)) })),
  };
}

/**
 * Non-blocking batched async project file search. Yields to the event loop after each entry
 * batch or short time slice and supports `AbortSignal` cancellation for superseded/closed requests.
 */
export async function searchProjectFilesAsync(
  cwd: string,
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
  dataDir?: string,
  options?: { signal?: AbortSignal; batchEntries?: number; batchTimeSliceMs?: number },
): Promise<ProjectFileSearchResponse> {
  const signal = options?.signal;
  if (signal?.aborted) throw createSearchAbortError(signal);
  const { root, isSensitive, rawQuery, cleanQuery, boundedLimit } = prepareProjectSearch(cwd, query, limit, dataDir);
  const batchEntries = Math.max(1, options?.batchEntries ?? SEARCH_BATCH_ENTRIES);
  const batchSliceMs = Math.max(1, options?.batchTimeSliceMs ?? SEARCH_BATCH_SLICE_MS);
  const deadline = performance.now() + MAX_SEARCH_SCAN_MS;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const visitedDirs = new Set<string>();
  const matches: ProjectFileSearchHit[] = [];
  let visitedEntries = 0;
  let batchCount = 0;
  let sliceStart = performance.now();
  let scanTruncated = false;

  const maybeYield = async () => {
    if (signal?.aborted) throw createSearchAbortError(signal);
    if (batchCount >= batchEntries || performance.now() - sliceStart >= batchSliceMs) {
      batchCount = 0;
      await yieldSearchLoop();
      if (signal?.aborted) throw createSearchAbortError(signal);
      sliceStart = performance.now();
    }
  };

  scan: for (let i = 0; i < queue.length; i++) {
    if (signal?.aborted) throw createSearchAbortError(signal);
    const { dir, depth } = queue[i]!;
    if (visitedEntries >= MAX_SEARCH_SCAN_ENTRIES || performance.now() >= deadline) {
      scanTruncated = true;
      break;
    }
    let resolvedDir: string;
    try {
      resolvedDir = await fs.promises.realpath(dir);
    } catch {
      continue;
    }
    if (!isInsideRoot(root, resolvedDir) || visitedDirs.has(resolvedDir)) continue;
    visitedDirs.add(resolvedDir);

    let handle: fs.Dir | undefined;
    try {
      handle = await fs.promises.opendir(resolvedDir);
      for (;;) {
        if (signal?.aborted) throw createSearchAbortError(signal);
        if (visitedEntries >= MAX_SEARCH_SCAN_ENTRIES || performance.now() >= deadline) {
          scanTruncated = true;
          break scan;
        }
        const ent = await handle.read();
        if (!ent) break;
        visitedEntries += 1;
        batchCount += 1;
        if (!shouldSkipSearchEntry(ent.name)) {
          const candidatePath = path.join(resolvedDir, ent.name);
          if (!isSensitive(candidatePath)) {
            const child = await directoryChildAsync(root, resolvedDir, ent);
            if (child && !isSensitive(child.file)) {
              if (child.isDir) {
                if (depth + 1 <= MAX_SEARCH_SCAN_DEPTH && !visitedDirs.has(child.file)) {
                  queue.push({ dir: child.file, depth: depth + 1 });
                }
              } else {
                collectSearchMatch(root, child.file, ent.name, cleanQuery, matches);
              }
            }
          }
        }
        await maybeYield();
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") throw err;
      /* Ignore unreadable subdirectory during bounded search. */
    } finally {
      if (handle) {
        await handle.close().catch((closeErr) => {
          console.warn("[projectFileSearch] close dir handle failed:", closeErr);
        });
      }
    }
  }

  if (signal?.aborted) throw createSearchAbortError(signal);
  const { truncated, top } = rankSearchMatches(matches, scanTruncated, boundedLimit);
  const sized = await Promise.all(
    top.map(async (hit) => {
      let sizeBytes: number | undefined;
      try {
        sizeBytes = (await fs.promises.lstat(path.join(root, hit.relPath))).size;
      } catch {
        sizeBytes = undefined;
      }
      return { ...hit, ...(sizeBytes !== undefined ? { sizeBytes } : {}) };
    }),
  );
  return {
    query: rawQuery,
    truncated,
    matches: sized,
  };
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.LC_ALL = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

function parseBranchHeader(header: string): string | undefined {
  const raw = header.slice(3).trim();
  if (!raw || raw.startsWith("HEAD (no branch)")) return undefined;
  const noCommitsMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/.exec(raw);
  if (noCommitsMatch) return noCommitsMatch[1]?.trim() || undefined;
  const trackingIdx = raw.indexOf("...");
  const base = trackingIdx >= 0 ? raw.slice(0, trackingIdx) : raw;
  const spaceIdx = base.indexOf(" ");
  return (spaceIdx >= 0 ? base.slice(0, spaceIdx) : base).trim() || undefined;
}

function resolveGitStatusCode(x: string, y: string): GitChangedFileStatus {
  if (x === "?" && y === "?") return "?";
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "U";
  if (x === "R" || y === "R") return "R";
  if (x === "C" || y === "C") return "C";
  if (x === "D" || y === "D") return "D";
  if (x === "A" || y === "A") return "A";
  return "M";
}

function isNotGitRepoError(error: unknown): boolean {
  const err = error as { stderr?: string | Buffer; message?: string };
  const text = `${String(err?.stderr ?? "")} ${err?.message ?? ""}`;
  return /not a git repository/i.test(text);
}

const runFile = promisify(execFile);

async function gitText(root: string, args: string[], maxBuffer = MAX_DIFF_CHARS * 2) {
  const { stdout } = await runFile("git", ["--no-optional-locks", "--literal-pathspecs", ...args], {
    cwd: root, env: sanitizedGitEnv(), encoding: "utf8", windowsHide: true, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer,
  });
  return stdout;
}

export async function getProjectGitStatus(cwd: string): Promise<ProjectGitStatusResponse> {
  const root = assertCleanProjectRoot(cwd);
  let output: string, prefix: string, headCommittedAt: string | undefined;
  try {
    // Porcelain -z paths stay rooted at the repository even with a pathspec.
    const [base, status, logHead] = await Promise.all([
      gitText(root, ["rev-parse", "--show-prefix"]),
      gitText(root, ["status", "--porcelain=v1", "-z", "-b", "-uall", "--", "."], 8 * 1024 * 1024),
      gitText(root, ["log", "-1", "--format=%cI", "--", "."]).catch(() => ""),
    ]);
    prefix = base.replace(/\r?\n$/, "");
    output = status;
    const scopedHead = logHead.trim();
    if (scopedHead) {
      headCommittedAt = scopedHead;
    } else {
      const repoHead = (await gitText(root, ["log", "-1", "--format=%cI"]).catch(() => "")).trim();
      if (repoHead) headCommittedAt = repoHead;
    }
  } catch (error) {
    if (isNotGitRepoError(error)) {
      return { isGitRepo: false, cwd: root, truncated: false, files: [] };
    }
    throw httpError(409, "读取 Git 状态失败");
  }

  const tokens = output.split("\0");
  let idx = 0;
  let branch: string | undefined;
  if (tokens[0]?.startsWith("## ")) {
    branch = parseBranchHeader(tokens[0]);
    idx = 1;
  }

  const files: GitChangedFileEntry[] = [];
  let truncated = false;
  for (; idx < tokens.length; idx++) {
    const record = tokens[idx];
    if (!record) continue;
    if (record.length < 4 || record[2] !== " ") continue;
    const x = record[0]!;
    const y = record[1]!;
    const repoPath = record.slice(3);
    let origPath: string | undefined;
    if ((x === "R" || x === "C" || y === "R" || y === "C") && idx + 1 < tokens.length) {
      const original = tokens[++idx];
      if (original?.startsWith(prefix)) origPath = original.slice(prefix.length);
    }
    if (!repoPath.startsWith(prefix)) continue;
    const relPath = repoPath.slice(prefix.length);
    if (!relPath) continue;
    if (isAttachmentDirectoryOrFile(relPath) || (origPath && isAttachmentDirectoryOrFile(origPath))) continue;
    if (files.length >= MAX_GIT_STATUS_FILES) {
      truncated = true;
      break;
    }
    const status = resolveGitStatusCode(x, y);
    const untracked = x === "?" && y === "?";
    files.push({
      relPath,
      ...(origPath ? { origPath } : {}),
      status,
      staged: !untracked && x !== " " && x !== "?",
      unstaged: !untracked && y !== " " && y !== "?",
      ...(untracked ? { untracked: true } : {}),
    });
  }

  return {
    isGitRepo: true,
    cwd: root,
    ...(branch ? { branch } : {}),
    ...(headCommittedAt ? { headCommittedAt } : {}),
    truncated,
    files,
  };
}

function validateDeletedTarget(root: string, cleanRel: string): string {
  const target = path.join(root, cleanRel);
  const directStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (directStat?.isSymbolicLink()) {
    throw httpError(403, "Outside project");
  }

  let ancestor = path.dirname(target);
  let resolvedAncestor: string;
  for (;;) {
    const st = fs.lstatSync(ancestor, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw httpError(403, "Outside project");
      }
      resolvedAncestor = fs.realpathSync(ancestor);
      break;
    }
    if (!isInsideRoot(root, ancestor) || ancestor === root) {
      throw httpError(403, "Outside project");
    }
    ancestor = path.dirname(ancestor);
  }
  if (!isInsideRoot(root, resolvedAncestor)) {
    throw httpError(403, "Outside project");
  }
  const canonicalTarget = path.join(resolvedAncestor, path.relative(ancestor, target));
  const rel = path.relative(root, canonicalTarget).split(path.sep).join("/");
  if (!rel || !isInsideRoot(root, canonicalTarget)) {
    throw httpError(403, "Outside project");
  }
  return rel;
}

export function readDeletedFileDiff(cwd: string, relPath: string): Promise<FileDiffResponse> {
  const cleanRel = assertSafeRelativeInput(relPath);
  const root = assertCleanProjectRoot(cwd);
  return readGitFileDiff(root, validateDeletedTarget(root, cleanRel));
}

// Callers validate the existing file or the nearest ancestor of a deletion.
export async function readGitFileDiff(root: string, normalizedRel: string, fileContent = ""): Promise<FileDiffResponse> {
  let isGitRepo = false;
  try {
    isGitRepo = (await gitText(root, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch (error) {
    if (!isNotGitRepoError(error)) throw httpError(409, "无法读取项目的 Git 信息");
  }
  let rawDiff = "";
  if (isGitRepo) {
    const args = ["-c", "core.quotePath=false", "diff", "--relative", "--no-color", "--unified=3"];
    const diff = (...ref: string[]) => gitText(root, [...args, ...ref, "--", normalizedRel]);
    try {
      rawDiff = await diff("HEAD");
    } catch (error) {
      // A new repository has no HEAD until the first commit.
      if (!/bad revision|unknown revision|ambiguous argument/i.test(String(error))) throw httpError(409, "读取文件差异失败");
      rawDiff = await diff() || await diff("--cached");
    }
    if (!rawDiff.trim() && fileContent && (await gitText(root, ["ls-files", "--others", "--exclude-standard", "--", normalizedRel])).trim()) {
      const textLines = fileContent.replace(/\r\n/g, "\n").split("\n");
      if (textLines.length > 0 && textLines[textLines.length - 1] === "") textLines.pop();
      rawDiff = [
        `--- /dev/null`,
        `+++ b/${normalizedRel}`,
        `@@ -0,0 +1,${textLines.length} @@`,
        ...textLines.map((l) => `+${l}`),
      ].join("\n");
    }
  }
  const truncated = rawDiff.length > MAX_DIFF_CHARS;
  const boundedDiff = truncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff;
  const parsedLines = boundedDiff.trim() ? parseUnifiedDiff(boundedDiff) : [];
  return {
    relPath: normalizedRel,
    isGitRepo,
    hasDiff: parsedLines.some((l) => l.kind === "add" || l.kind === "del"),
    unifiedDiff: boundedDiff,
    lines: parsedLines,
    truncated,
  };
}
