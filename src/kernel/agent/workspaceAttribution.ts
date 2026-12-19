import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import { atomic, read } from "../../infra/gateway/storage";
import type { RpcData } from "../acpRpc";
import { isAttachmentDirectoryOrFile } from "../attachmentPaths";
import { now, type IndexDb } from "../db";
import { inside } from "../filePreview";
import { normalizeRepoRelPath } from "../harness/harnessPathClassifier";
import {
  inferToolKind,
  isReadOnlyToolKind,
  isStructuredWriteToolKind,
  type EngineHost,
  type Item,
  type Session,
  type Turn,
} from "./types";

const runFile = promisify(execFile);
const GIT_SNAPSHOT_TIMEOUT_MS = 4_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;
const ACTIVITY_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVITY_ENTRIES = 2_000;

export interface WorkspaceLiteEntry {
  xy: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface WorkspaceLiteSnapshot {
  isGitRepo: boolean;
  realCwd: string;
  prefix: string;
  ts: number;
  head: string | null;
  entries: Map<string, WorkspaceLiteEntry>;
}

export interface ThreadAmbiguousEntry {
  relPath: string;
  status: "待核对";
  reason: string;
  detectedAt: string;
  runId?: string;
  otherThreadIds?: string[];
}

export interface ThreadAttributionRecord {
  threadId: string;
  status: "ok" | "needs_check";
  statusLabel?: "待核对";
  updatedAt: string;
  ambiguousPaths: string[];
  entries?: ThreadAmbiguousEntry[];
}

interface StructuredWriteEvent {
  threadId: string;
  relPath: string;
  ts: number;
  exists: boolean;
  size: number;
  mtimeMs: number;
}

interface UnstructuredWindow {
  threadId: string;
  toolCallId: string;
  startTs: number;
  endTs: number | null;
}

interface RepoActivityLog {
  structuredWrites: StructuredWriteEvent[];
  unstructuredWindows: UnstructuredWindow[];
  activeTurnThreads: Set<string>;
}

interface ThreadRuntimeAttributionState {
  realCwd: string;
  lastSnapshot: WorkspaceLiteSnapshot | null;
  blockingPreSnapshots: Map<string, { ts: number; snapshot: WorkspaceLiteSnapshot }>;
  queuedBlockingSnapshots: Array<{ ts: number; snapshot: WorkspaceLiteSnapshot }>;
  observationalPreSnapshots: Map<string, WorkspaceLiteSnapshot>;
  attributedTools: Set<string>;
  toolMetaCache: Map<string, { kind?: string; locations?: string[]; commandText?: string }>;
  pendingChain: Promise<void>;
}

const repoActivityLogs = new Map<string, RepoActivityLog>();
const threadStates = new Map<string, ThreadRuntimeAttributionState>();

function safeRealpath(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      console.warn("[workspaceAttribution] realpath fallback:", dirPath, err);
    }
    return path.resolve(dirPath);
  }
}

function hasGitMarker(dirPath: string): boolean {
  const startDir = safeRealpath(dirPath);
  const realTmp = safeRealpath(os.tmpdir());
  let cur = startDir;
  for (;;) {
    if (cur === realTmp && cur !== startDir) return false;
    const gitPath = path.join(cur, ".git");
    try {
      const st = fs.lstatSync(gitPath);
      if (st.isFile()) return true;
      if (st.isDirectory() && fs.existsSync(path.join(gitPath, "HEAD"))) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        console.warn("[workspaceAttribution] lstat .git failed:", gitPath, err);
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function lstatLite(absPath: string): { exists: boolean; size: number; mtimeMs: number; ctimeMs: number } {
  try {
    const st = fs.lstatSync(absPath);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.warn("[workspaceAttribution] lstat fallback:", absPath, err);
    }
    return { exists: false, size: -1, mtimeMs: -1, ctimeMs: -1 };
  }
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

function isNotGitRepoError(error: unknown): boolean {
  const err = error as { stderr?: string | Buffer; message?: string };
  const text = `${String(err?.stderr ?? "")} ${err?.message ?? ""}`;
  return /not a git repository/i.test(text);
}

async function gitLite(cwd: string, args: string[], maxBuffer = 1024 * 1024): Promise<string> {
  const { stdout } = await runFile(
    "git",
    ["-c", "core.hooksPath=/dev/null", "--no-optional-locks", "--literal-pathspecs", ...args],
    {
      cwd,
      env: sanitizedGitEnv(),
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      maxBuffer,
    },
  );
  return stdout;
}

function stripGitPrefix(repoPath: string, prefix: string): string | null {
  const clean = repoPath.replace(/\\/g, "/");
  if (prefix && !clean.startsWith(prefix)) return null;
  const rel = normalizeRepoRelPath(prefix ? clean.slice(prefix.length) : clean);
  return rel || null;
}

/**
 * Lightweight git working-tree snapshot: runs `git status --porcelain=v1 -z -uall`
 * and `fs.lstatSync` on dirty paths only. Zero file body reads.
 */
export async function captureWorkspaceLiteSnapshot(cwd: string): Promise<WorkspaceLiteSnapshot> {
  const realCwd = safeRealpath(cwd);
  const ts = Date.now();
  if (!hasGitMarker(realCwd)) {
    return { isGitRepo: false, realCwd, prefix: "", ts, head: null, entries: new Map() };
  }
  let prefix = "";
  let statusOut = "";
  let head: string | null = null;
  try {
    const [prefixRaw, statusRaw, headRaw] = await Promise.all([
      gitLite(realCwd, ["rev-parse", "--show-prefix"]),
      gitLite(realCwd, ["status", "--porcelain=v1", "-z", "-uall", "--", "."], GIT_STATUS_MAX_BUFFER),
      gitLite(realCwd, ["rev-parse", "HEAD"]).catch((err) => {
        if (isNotGitRepoError(err)) throw err;
        return "";
      }),
    ]);
    prefix = prefixRaw.replace(/\r?\n$/, "");
    statusOut = statusRaw;
    const trimmedHead = headRaw.trim();
    head = trimmedHead || null;
  } catch (err) {
    if (!isNotGitRepoError(err)) {
      console.warn("[workspaceAttribution] git snapshot failed:", realCwd, err);
    }
    return { isGitRepo: false, realCwd, prefix: "", ts, head: null, entries: new Map() };
  }

  const entries = new Map<string, WorkspaceLiteEntry>();
  const tokens = statusOut.split("\0");
  for (let idx = 0; idx < tokens.length; idx++) {
    const record = tokens[idx];
    if (!record || record.length < 4 || record[2] !== " ") continue;
    const x = record[0]!;
    const y = record[1]!;
    const repoPath = record.slice(3);
    let origRel: string | null = null;
    if ((x === "R" || x === "C" || y === "R" || y === "C") && idx + 1 < tokens.length) {
      const origRaw = tokens[++idx] ?? "";
      origRel = stripGitPrefix(origRaw, prefix);
    }
    const relPath = stripGitPrefix(repoPath, prefix);
    if (!relPath) continue;
    if (isAttachmentDirectoryOrFile(relPath) || (origRel && isAttachmentDirectoryOrFile(origRel))) continue;
    const stat = lstatLite(path.join(realCwd, relPath));
    entries.set(relPath, { xy: `${x}${y}`, ...stat });
  }
  return { isGitRepo: true, realCwd, prefix, ts: Date.now(), head, entries };
}

export async function diffWorkspaceSnapshots(
  before: WorkspaceLiteSnapshot,
  after: WorkspaceLiteSnapshot,
): Promise<string[]> {
  if (!before.isGitRepo || !after.isGitRepo) return [];
  const changed = new Set<string>();

  if (before.head && after.head && before.head !== after.head) {
    try {
      const diffOut = await gitLite(
        after.realCwd,
        ["diff", "--name-only", "-z", `${before.head}..${after.head}`, "--", "."],
        GIT_STATUS_MAX_BUFFER,
      );
      for (const token of diffOut.split("\0")) {
        if (!token) continue;
        const rel = stripGitPrefix(token, after.prefix);
        if (rel && !isAttachmentDirectoryOrFile(rel)) changed.add(rel);
      }
    } catch (err) {
      console.warn("[workspaceAttribution] git diff HEAD range failed:", err);
    }
  } else if (!before.head && after.head) {
    try {
      const diffOut = await gitLite(
        after.realCwd,
        ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", after.head, "--", "."],
        GIT_STATUS_MAX_BUFFER,
      );
      for (const token of diffOut.split("\0")) {
        if (!token) continue;
        const rel = stripGitPrefix(token, after.prefix);
        if (rel && !isAttachmentDirectoryOrFile(rel)) changed.add(rel);
      }
    } catch (err) {
      console.warn("[workspaceAttribution] git diff-tree initial commit failed:", err);
    }
  }

  for (const [relPath, afterEntry] of after.entries) {
    if (isAttachmentDirectoryOrFile(relPath)) continue;
    const prevEntry = before.entries.get(relPath);
    if (
      !prevEntry ||
      prevEntry.xy !== afterEntry.xy ||
      prevEntry.exists !== afterEntry.exists ||
      prevEntry.size !== afterEntry.size ||
      prevEntry.mtimeMs !== afterEntry.mtimeMs ||
      prevEntry.ctimeMs !== afterEntry.ctimeMs
    ) {
      changed.add(relPath);
    }
  }

  for (const relPath of before.entries.keys()) {
    if (isAttachmentDirectoryOrFile(relPath)) continue;
    if (!after.entries.has(relPath)) {
      changed.add(relPath);
    }
  }

  return [...changed].sort();
}

function getRepoLog(realCwd: string): RepoActivityLog {
  let log = repoActivityLogs.get(realCwd);
  if (!log) {
    log = { structuredWrites: [], unstructuredWindows: [], activeTurnThreads: new Set() };
    repoActivityLogs.set(realCwd, log);
  }
  const cutoff = Date.now() - ACTIVITY_TTL_MS;
  if (log.structuredWrites.length > MAX_ACTIVITY_ENTRIES) {
    log.structuredWrites = log.structuredWrites.filter((e) => e.ts >= cutoff).slice(-MAX_ACTIVITY_ENTRIES);
  }
  if (log.unstructuredWindows.length > MAX_ACTIVITY_ENTRIES) {
    log.unstructuredWindows = log.unstructuredWindows
      .filter((w) => w.endTs === null || w.endTs >= cutoff)
      .slice(-MAX_ACTIVITY_ENTRIES);
  }
  return log;
}

export function registerStructuredWrite(cwd: string, threadId: string, relPath: string, ts = Date.now()): void {
  const norm = normalizeRepoRelPath(relPath);
  if (!norm || isAttachmentDirectoryOrFile(norm)) return;
  const realCwd = safeRealpath(cwd);
  const stat = lstatLite(path.join(realCwd, norm));
  getRepoLog(realCwd).structuredWrites.push({
    threadId,
    relPath: norm,
    ts,
    exists: stat.exists,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  });
}

export function startUnstructuredWindow(cwd: string, threadId: string, toolCallId: string, ts = Date.now()): void {
  const realCwd = safeRealpath(cwd);
  const log = getRepoLog(realCwd);
  const existing = log.unstructuredWindows.find(
    (w) => w.threadId === threadId && w.toolCallId === toolCallId && w.endTs === null,
  );
  if (existing) return;
  log.unstructuredWindows.push({ threadId, toolCallId, startTs: ts, endTs: null });
}

export function endUnstructuredWindow(cwd: string, threadId: string, toolCallId: string, ts = Date.now()): void {
  const realCwd = safeRealpath(cwd);
  const log = repoActivityLogs.get(realCwd);
  if (!log) return;
  for (let i = log.unstructuredWindows.length - 1; i >= 0; i--) {
    const w = log.unstructuredWindows[i]!;
    if (w.threadId === threadId && w.toolCallId === toolCallId && w.endTs === null) {
      w.endTs = ts;
      break;
    }
  }
}

export function closeAllUnstructuredWindowsForThread(threadId: string, ts = Date.now()): void {
  for (const log of repoActivityLogs.values()) {
    for (const w of log.unstructuredWindows) {
      if (w.threadId === threadId && w.endTs === null) {
        w.endTs = ts;
      }
    }
  }
}

export function disambiguateCommandDelta(params: {
  cwd: string;
  threadId: string;
  windowStart: number;
  windowEnd: number;
  deltaPaths: readonly string[];
  afterSnapshot?: WorkspaceLiteSnapshot;
  forceObservationalAmbiguous?: boolean;
  observationalRiskReason?: string;
  otherActiveThreadIds?: readonly string[];
}): {
  confirmed: string[];
  ambiguous: Array<{ relPath: string; otherThreadIds: string[]; reason: string }>;
  excludedByOtherStructured: string[];
} {
  const realCwd = safeRealpath(params.cwd);
  const log = repoActivityLogs.get(realCwd);
  const confirmed: string[] = [];
  const ambiguous: Array<{ relPath: string; otherThreadIds: string[]; reason: string }> = [];
  const excludedByOtherStructured: string[] = [];

  const overlappingOtherUnstructured = new Set<string>(params.otherActiveThreadIds ?? []);
  if (log) {
    for (const w of log.unstructuredWindows) {
      if (w.threadId === params.threadId) continue;
      const overlaps = w.startTs <= params.windowEnd && (w.endTs === null || w.endTs >= params.windowStart);
      if (overlaps) overlappingOtherUnstructured.add(w.threadId);
    }
  }

  for (const rawPath of params.deltaPaths) {
    const p = normalizeRepoRelPath(rawPath);
    if (!p || isAttachmentDirectoryOrFile(p)) continue;

    let otherStructured: StructuredWriteEvent | undefined;
    if (log) {
      for (let i = log.structuredWrites.length - 1; i >= 0; i--) {
        const ev = log.structuredWrites[i]!;
        if (ev.threadId === params.threadId || ev.relPath !== p) continue;
        if (ev.ts >= params.windowStart - 25 && ev.ts <= params.windowEnd + 50) {
          otherStructured = ev;
          break;
        }
      }
    }

    const diskStat = params.afterSnapshot?.entries.get(p) ?? lstatLite(path.join(realCwd, p));
    if (otherStructured) {
      const sameState =
        diskStat.exists === otherStructured.exists &&
        (!diskStat.exists ||
          (diskStat.size === otherStructured.size && Math.abs(diskStat.mtimeMs - otherStructured.mtimeMs) < 2));
      if (sameState) {
        excludedByOtherStructured.push(p);
        continue;
      }
      const otherIds = [...new Set([otherStructured.threadId, ...overlappingOtherUnstructured])];
      ambiguous.push({
        relPath: p,
        otherThreadIds: otherIds,
        reason: "同一时间窗内其他线程也修改了该文件，无法唯一归属",
      });
      continue;
    }

    if (overlappingOtherUnstructured.size > 0) {
      ambiguous.push({
        relPath: p,
        otherThreadIds: [...overlappingOtherUnstructured],
        reason: params.observationalRiskReason ?? "同一工作区时间窗内存在并发命令行活动，归属待核对",
      });
      continue;
    }

    if (params.forceObservationalAmbiguous) {
      ambiguous.push({
        relPath: p,
        otherThreadIds: [],
        reason:
          params.observationalRiskReason ??
          "共享工作区观察模式命令无阻塞前置采样，无法排除外部或跨窗口改动，归属待核对",
      });
      continue;
    }

    confirmed.push(p);
  }

  return { confirmed, ambiguous, excludedByOtherStructured };
}

function safeAttributionFilename(threadId: string): string {
  const cleaned = threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Invalid threadId for attribution store");
  }
  return `${cleaned}.json`;
}

export function threadAttributionPath(dataDir: string, threadId: string): string {
  return path.join(dataDir, "modules", "conversations", "thread-attribution", safeAttributionFilename(threadId));
}

export function readThreadAttribution(dataDir: string, threadId: string): ThreadAttributionRecord | null {
  try {
    const filePath = threadAttributionPath(dataDir, threadId);
    if (!fs.existsSync(filePath)) return null;
    const raw = read<Partial<ThreadAttributionRecord> | null>(filePath, null);
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.ambiguousPaths)) return null;
    const ambiguousPaths = raw.ambiguousPaths
      .filter((p): p is string => typeof p === "string")
      .map((p) => normalizeRepoRelPath(p))
      .filter((p) => Boolean(p) && !isAttachmentDirectoryOrFile(p));
    return {
      threadId: typeof raw.threadId === "string" ? raw.threadId : threadId,
      status: ambiguousPaths.length > 0 ? "needs_check" : "ok",
      ...(ambiguousPaths.length > 0 ? { statusLabel: "待核对" as const } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now(),
      ambiguousPaths: [...new Set(ambiguousPaths)].sort(),
      ...(Array.isArray(raw.entries) ? { entries: raw.entries } : {}),
    };
  } catch (err) {
    console.warn("[workspaceAttribution] readThreadAttribution failed:", threadId, err);
    return null;
  }
}

export function recordThreadAmbiguousPaths(
  dataDir: string,
  threadId: string,
  items: ReadonlyArray<{ relPath: string; reason: string; otherThreadIds?: string[] }>,
  runId?: string,
): ThreadAttributionRecord | null {
  const filtered = items
    .map((item) => ({ ...item, relPath: normalizeRepoRelPath(item.relPath) }))
    .filter((item) => Boolean(item.relPath) && !isAttachmentDirectoryOrFile(item.relPath));
  if (!filtered.length) return null;

  const filePath = threadAttributionPath(dataDir, threadId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withBoundedFileLock(`${filePath}.lock`, () => {
    const prev = readThreadAttribution(dataDir, threadId);
    const byPath = new Map<string, ThreadAmbiguousEntry>();
    for (const entry of prev?.entries ?? []) {
      const norm = normalizeRepoRelPath(entry.relPath);
      if (norm && !isAttachmentDirectoryOrFile(norm)) byPath.set(norm, { ...entry, relPath: norm });
    }
    const at = now();
    for (const item of filtered) {
      byPath.set(item.relPath, {
        relPath: item.relPath,
        status: "待核对",
        reason: item.reason,
        detectedAt: at,
        ...(runId ? { runId } : {}),
        ...(item.otherThreadIds?.length ? { otherThreadIds: [...new Set(item.otherThreadIds)].sort() } : {}),
      });
    }
    const ambiguousPaths = [...new Set([...(prev?.ambiguousPaths ?? []), ...byPath.keys()])].sort();
    const record: ThreadAttributionRecord = {
      threadId,
      status: "needs_check",
      statusLabel: "待核对",
      updatedAt: at,
      ambiguousPaths,
      entries: ambiguousPaths.map((p) => byPath.get(p) ?? { relPath: p, status: "待核对", reason: "归属待核对", detectedAt: at }),
    };
    atomic(filePath, JSON.stringify(record, null, 2));
    return record;
  });
}

const PATCH_INDICATOR_RE =
  /^\*\*\*\s+(?:Begin Patch|(?:Add|Update|Delete)\s+File:|Move to(?:\s+File)?:)|^(?:diff --git\s+|(?:rename|copy)\s+(?:from|to)\s+)/m;
const PATCH_DELETE_OR_MOVE_RE =
  /^\*\*\*\s+(?:Delete\s+File|Move\s+to(?:\s+File)?)\s*:|^(?:rename\s+(?:from|to)\s+|deleted\s+file\s+mode\b)|\+\+\+\s+\/dev\/null\s*$/mi;

function parsePatchPaths(patchText: string): string[] {
  const out: string[] = [];
  const pushClean = (raw: string | undefined) => {
    const cleaned = raw?.trim().replace(/^["']|["']$/g, "");
    if (cleaned && cleaned !== "/dev/null") out.push(cleaned);
  };
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const applyFileMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/i.exec(line);
    if (applyFileMatch?.[1]) {
      pushClean(applyFileMatch[1]);
      continue;
    }
    const moveToMatch = /^\*\*\*\s+Move\s+to(?:\s+File)?:\s+(.+)$/i.exec(line);
    if (moveToMatch?.[1]) {
      pushClean(moveToMatch[1]);
      continue;
    }
    const renameCopyMatch = /^(?:rename|copy)\s+(?:from|to)\s+(.+)$/i.exec(line);
    if (renameCopyMatch?.[1]) {
      pushClean(renameCopyMatch[1]);
      continue;
    }
    const gitDiffMatch = /^diff\s+--git\s+(?:a\/)?(\S+)\s+(?:b\/)?(\S+)$/.exec(line);
    if (gitDiffMatch) {
      pushClean(gitDiffMatch[1]);
      pushClean(gitDiffMatch[2]);
      continue;
    }
    const diffMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)$/.exec(line);
    if (diffMatch?.[1] && diffMatch[1] !== "/dev/null") {
      pushClean(diffMatch[1]);
    }
  }
  return out;
}

export function containsPatchDeleteOrMove(rawInput: unknown): boolean {
  if (typeof rawInput === "string") return PATCH_DELETE_OR_MOVE_RE.test(rawInput);
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const obj = rawInput as Record<string, unknown>;
  for (const key of ["patch", "diff", "input", "content", "changes"] as const) {
    const val = obj[key];
    if (typeof val === "string" && PATCH_DELETE_OR_MOVE_RE.test(val)) return true;
  }
  for (const listKey of ["patches", "edits", "files"] as const) {
    const list = obj[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && PATCH_DELETE_OR_MOVE_RE.test(item)) return true;
      if (item && typeof item === "object" && containsPatchDeleteOrMove(item)) return true;
    }
  }
  return false;
}

const DIRECT_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "filepath",
  "oldPath",
  "newPath",
  "old_path",
  "new_path",
  "source",
  "source_path",
  "sourcePath",
  "destination",
  "dest",
  "dest_path",
  "destPath",
  "target",
  "target_path",
  "targetPath",
  "notebook_path",
  "notebookPath",
  "TargetFile",
  "AbsolutePath",
] as const;

export function extractToolTargetPaths(rawInput: unknown, locations?: unknown, title?: unknown): string[] {
  const out = new Set<string>();
  const addPath = (val: unknown) => {
    if (typeof val === "string" && val.trim()) out.add(val.trim());
  };

  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (typeof loc === "string") addPath(loc);
      else if (loc && typeof loc === "object") addPath((loc as RpcData).path);
    }
  }

  const collectObj = (obj: Record<string, unknown>) => {
    for (const key of DIRECT_PATH_KEYS) addPath(obj[key]);
    for (const listKey of ["paths", "files", "targets", "edits", "patches"] as const) {
      const list = obj[listKey];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry === "string") addPath(entry);
        else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const row = entry as Record<string, unknown>;
          for (const key of DIRECT_PATH_KEYS) addPath(row[key]);
        }
      }
    }
    const titleStr = typeof title === "string" ? title : "";
    for (const patchKey of ["patch", "diff", "input"] as const) {
      const val = obj[patchKey];
      if (typeof val === "string" && (/patch/i.test(titleStr) || PATCH_INDICATOR_RE.test(val))) {
        for (const parsed of parsePatchPaths(val)) addPath(parsed);
      }
    }
  };

  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    collectObj(rawInput as Record<string, unknown>);
  } else if (typeof rawInput === "string" && PATCH_INDICATOR_RE.test(rawInput)) {
    for (const parsed of parsePatchPaths(rawInput)) addPath(parsed);
  }

  return [...out];
}

export function recordTouchedFile(
  host: EngineHost,
  threadId: string,
  relPath: string,
  action: string,
  runId?: string,
): boolean {
  const norm = normalizeRepoRelPath(relPath);
  if (!norm || isAttachmentDirectoryOrFile(norm)) return false;
  const dbWithTouch = host.db as IndexDb & {
    touchFile?: (tid: string, rel: string, act: string, rid?: string) => void;
  };
  if (typeof dbWithTouch.touchFile === "function") {
    dbWithTouch.touchFile(threadId, norm, action, runId);
  } else {
    host.db.sql
      .prepare("INSERT OR REPLACE INTO touched_files(thread_id,rel_path,action,updated_at,run_id) VALUES(?,?,?,?,?)")
      .run(threadId, norm, action, now(), runId ?? null);
  }
  return true;
}

function getOrCreateThreadState(threadId: string, cwd: string): ThreadRuntimeAttributionState {
  const realCwd = safeRealpath(cwd);
  let state = threadStates.get(threadId);
  if (!state) {
    state = {
      realCwd,
      lastSnapshot: null,
      blockingPreSnapshots: new Map(),
      queuedBlockingSnapshots: [],
      observationalPreSnapshots: new Map(),
      attributedTools: new Set(),
      toolMetaCache: new Map(),
      pendingChain: Promise.resolve(),
    };
    threadStates.set(threadId, state);
  } else if (state.realCwd !== realCwd) {
    state.realCwd = realCwd;
    state.lastSnapshot = null;
    state.blockingPreSnapshots.clear();
    state.queuedBlockingSnapshots = [];
    state.observationalPreSnapshots.clear();
  }
  return state;
}

function enqueueThreadAttribution(state: ThreadRuntimeAttributionState, fn: () => Promise<void>): Promise<void> {
  const next = state.pendingChain
    .then(fn)
    .catch((err) => {
      console.warn("[workspaceAttribution] queued attribution task failed:", err);
    });
  state.pendingChain = next;
  return next;
}

export function beginTurnAttribution(threadId: string, cwd: string, skip: boolean): Promise<void> | void {
  if (skip || !hasGitMarker(cwd)) return;
  const state = getOrCreateThreadState(threadId, cwd);
  getRepoLog(state.realCwd).activeTurnThreads.add(threadId);
  return enqueueThreadAttribution(state, async () => {
    state.lastSnapshot = await captureWorkspaceLiteSnapshot(cwd);
  });
}

/**
 * Captures a blocking pre-command snapshot while the agent is paused inside a Syn
 * host permission callback (`session/request_permission` / Claude `stdio` hook).
 */
export function captureBlockingPreCommandSnapshot(
  threadId: string,
  cwd: string,
  toolCallId?: string,
): Promise<void> | void {
  if (!hasGitMarker(cwd)) return;
  const state = getOrCreateThreadState(threadId, cwd);
  return captureWorkspaceLiteSnapshot(cwd)
    .then((snap) => {
      const entry = { ts: snap.ts, snapshot: snap };
      state.lastSnapshot = snap;
      if (toolCallId && toolCallId.trim()) {
        state.blockingPreSnapshots.set(toolCallId.trim(), entry);
        if (state.blockingPreSnapshots.size > 100) {
          const oldest = state.blockingPreSnapshots.keys().next().value;
          if (oldest) state.blockingPreSnapshots.delete(oldest);
        }
      } else {
        state.queuedBlockingSnapshots.push(entry);
        if (state.queuedBlockingSnapshots.length > 32) {
          state.queuedBlockingSnapshots.shift();
        }
      }
    })
    .catch((err) => {
      console.warn("[workspaceAttribution] blocking pre-command snapshot failed:", threadId, err);
    });
}

export function runWithPreCommandSnapshot(
  threadId: string,
  cwd: string,
  toolCallId: string | undefined,
  isUnstructuredCmd: boolean,
  onReady: () => void,
): void {
  if (!isUnstructuredCmd) {
    onReady();
    return;
  }
  const task = captureBlockingPreCommandSnapshot(threadId, cwd, toolCallId);
  if (!task) {
    onReady();
    return;
  }
  void task.finally(onReady);
}

function consumePreCommandSnapshot(
  state: ThreadRuntimeAttributionState,
  toolCallId: string,
): { before: WorkspaceLiteSnapshot | null; hasBlockingPreSnapshot: boolean } {
  const exact = state.blockingPreSnapshots.get(toolCallId);
  if (exact) {
    state.blockingPreSnapshots.delete(toolCallId);
    state.observationalPreSnapshots.delete(toolCallId);
    return { before: exact.snapshot, hasBlockingPreSnapshot: true };
  }
  const cutoff = Date.now() - 60_000;
  while (state.queuedBlockingSnapshots.length > 0) {
    const queued = state.queuedBlockingSnapshots.shift()!;
    if (queued.ts >= cutoff) {
      state.observationalPreSnapshots.delete(toolCallId);
      return { before: queued.snapshot, hasBlockingPreSnapshot: true };
    }
  }
  const obs = state.observationalPreSnapshots.get(toolCallId);
  state.observationalPreSnapshots.delete(toolCallId);
  return { before: obs ?? state.lastSnapshot, hasBlockingPreSnapshot: false };
}

function extractCommandText(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const obj = rawInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "CommandLine"] as const) {
    if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
  }
  return undefined;
}

function collectOtherActiveThreadsOnRepo(host: EngineHost, threadId: string, realCwd: string): string[] {
  const others = new Set<string>();
  const log = repoActivityLogs.get(realCwd);
  if (log) {
    for (const tid of log.activeTurnThreads) {
      if (tid !== threadId) others.add(tid);
    }
  }
  for (const [otherId, sess] of host.sessions) {
    if (otherId === threadId || !sess.turn || sess.turn.internal) continue;
    if (safeRealpath(sess.cwd) === realCwd) others.add(otherId);
  }
  return [...others];
}

function enqueueUnstructuredCompletionSample(
  host: EngineHost,
  state: ThreadRuntimeAttributionState,
  threadId: string,
  cwd: string,
  toolCallId: string,
  runId: string,
  commandText?: string,
): void {
  void enqueueThreadAttribution(state, async () => {
    try {
      const { before, hasBlockingPreSnapshot } = consumePreCommandSnapshot(state, toolCallId);
      const after = await captureWorkspaceLiteSnapshot(cwd);
      state.lastSnapshot = after;
      if (!before || !before.isGitRepo || !after.isGitRepo) return;
      const deltaPaths = await diffWorkspaceSnapshots(before, after);
      if (!deltaPaths.length) return;

      const isIsolatedWorktree = Boolean(host.meta.read().threads[threadId]?.worktree?.path);
      const otherActiveThreads =
        !isIsolatedWorktree && !hasBlockingPreSnapshot
          ? collectOtherActiveThreadsOnRepo(host, threadId, after.realCwd)
          : [];
      const forceObservationalAmbiguous = !hasBlockingPreSnapshot && !isIsolatedWorktree;
      const observationalRiskReason = forceObservationalAmbiguous
        ? otherActiveThreads.length > 0
          ? "共享工作区存在其他活跃对话且本命令无阻塞前置采样，归属待核对"
          : "共享工作区观察模式命令无阻塞前置采样，无法排除外部或跨窗口改动，归属待核对"
        : undefined;

      const { confirmed, ambiguous } = disambiguateCommandDelta({
        cwd,
        threadId,
        windowStart: before.ts,
        windowEnd: after.ts,
        deltaPaths,
        afterSnapshot: after,
        forceObservationalAmbiguous,
        observationalRiskReason,
        otherActiveThreadIds: otherActiveThreads,
      });
      let wroteAny = false;
      for (const relPath of confirmed) {
        if (recordTouchedFile(host, threadId, relPath, "command", runId)) {
          wroteAny = true;
        }
      }
      if (wroteAny) {
        host.bus.emit({ type: "touched-files-updated", threadId, touchedFiles: host.db.touched(threadId) });
      }
      if (ambiguous.length > 0) {
        recordThreadAmbiguousPaths(host.dir, threadId, ambiguous, runId);
      }
    } finally {
      endUnstructuredWindow(cwd, threadId, toolCallId);
    }
  });
}

export function handleToolCallAttribution(
  host: EngineHost,
  threadId: string,
  s: Session,
  turn: Turn,
  nextItem: Item<"tool_call"> & { kind?: string; locations?: string[] },
  u: RpcData,
): void {
  const state = getOrCreateThreadState(threadId, s.cwd);
  const incomingRawPaths = extractToolTargetPaths(u.rawInput, u.locations, u.title ?? nextItem.title);
  const cached = state.toolMetaCache.get(nextItem.toolCallId);
  const mergedLocs = [
    ...new Set([...(cached?.locations ?? []), ...(nextItem.locations ?? []), ...incomingRawPaths]),
  ];
  const mergedKind = nextItem.kind ?? cached?.kind;
  const commandText = extractCommandText(u.rawInput) ?? extractCommandText(nextItem.rawInput) ?? cached?.commandText;
  if (mergedLocs.length) nextItem.locations = mergedLocs;
  state.toolMetaCache.set(nextItem.toolCallId, { kind: mergedKind, locations: mergedLocs, commandText });
  if (state.toolMetaCache.size > 400) {
    const oldest = state.toolMetaCache.keys().next().value;
    if (oldest) state.toolMetaCache.delete(oldest);
  }

  const inferredKind = inferToolKind(mergedKind, undefined, nextItem.title);
  const isStructured = isStructuredWriteToolKind(inferredKind);
  const isReadOnly = isReadOnlyToolKind(inferredKind);

  if (!isStructured && !isReadOnly) {
    if (nextItem.status === "pending" || nextItem.status === "in_progress") {
      startUnstructuredWindow(s.cwd, threadId, nextItem.toolCallId);
      if (
        hasGitMarker(s.cwd) &&
        !state.blockingPreSnapshots.has(nextItem.toolCallId) &&
        !state.observationalPreSnapshots.has(nextItem.toolCallId)
      ) {
        const tcid = nextItem.toolCallId;
        const cwd = s.cwd;
        void enqueueThreadAttribution(state, async () => {
          if (state.blockingPreSnapshots.has(tcid) || state.observationalPreSnapshots.has(tcid)) return;
          const snap = await captureWorkspaceLiteSnapshot(cwd);
          state.observationalPreSnapshots.set(tcid, snap);
          if (!state.lastSnapshot) state.lastSnapshot = snap;
        });
      }
      return;
    }
    if (nextItem.status === "completed" || nextItem.status === "failed" || nextItem.status === "cancelled") {
      if (state.attributedTools.has(nextItem.toolCallId)) return;
      state.attributedTools.add(nextItem.toolCallId);
      if (state.attributedTools.size > 500) {
        const oldest = state.attributedTools.values().next().value;
        if (oldest) state.attributedTools.delete(oldest);
      }
      enqueueUnstructuredCompletionSample(host, state, threadId, s.cwd, nextItem.toolCallId, turn.runId, commandText);
    }
    return;
  }

  if (nextItem.status !== "completed") return;
  if (state.attributedTools.has(nextItem.toolCallId)) return;
  state.attributedTools.add(nextItem.toolCallId);
  if (state.attributedTools.size > 500) {
    const oldest = state.attributedTools.values().next().value;
    if (oldest) state.attributedTools.delete(oldest);
  }

  if (isStructured) {
    const rawTargets = [
      ...new Set([
        ...mergedLocs,
        ...extractToolTargetPaths(u.rawInput, u.locations, nextItem.title),
        ...extractToolTargetPaths(nextItem.rawInput, mergedLocs, nextItem.title),
      ]),
    ];
    let wroteAny = false;
    for (const rawFile of rawTargets) {
      const target = path.resolve(s.cwd, rawFile);
      const rel = normalizeRepoRelPath(path.relative(s.cwd, target));
      if (!rel || !inside(s.cwd, target) || isAttachmentDirectoryOrFile(rel)) continue;
      if (recordTouchedFile(host, threadId, rel, inferredKind, turn.runId)) {
        wroteAny = true;
        registerStructuredWrite(s.cwd, threadId, rel);
      }
    }
    if (wroteAny) {
      host.bus.emit({ type: "touched-files-updated", threadId, touchedFiles: host.db.touched(threadId) });
      void enqueueThreadAttribution(state, async () => {
        if (state.lastSnapshot?.isGitRepo) {
          state.lastSnapshot = await captureWorkspaceLiteSnapshot(s.cwd);
        }
      });
    }
  }
}

export function finishTurnAttribution(threadId: string, host?: EngineHost, s?: Session, turn?: Turn): void {
  const state = threadStates.get(threadId);
  if (host && s && state && hasGitMarker(s.cwd)) {
    const realCwd = safeRealpath(s.cwd);
    const log = repoActivityLogs.get(realCwd);
    const openWindows = log?.unstructuredWindows.filter((w) => w.threadId === threadId && w.endTs === null) ?? [];
    for (const w of openWindows) {
      if (state.attributedTools.has(w.toolCallId)) continue;
      state.attributedTools.add(w.toolCallId);
      const cached = state.toolMetaCache.get(w.toolCallId);
      enqueueUnstructuredCompletionSample(
        host,
        state,
        threadId,
        s.cwd,
        w.toolCallId,
        turn?.runId ?? "",
        cached?.commandText,
      );
    }
  }
  for (const log of repoActivityLogs.values()) {
    log.activeTurnThreads.delete(threadId);
  }
  if (!host || !s) {
    closeAllUnstructuredWindowsForThread(threadId);
  } else {
    const curState = threadStates.get(threadId);
    if (curState) {
      void enqueueThreadAttribution(curState, async () => {
        closeAllUnstructuredWindowsForThread(threadId);
      });
    } else {
      closeAllUnstructuredWindowsForThread(threadId);
    }
  }
}

export async function awaitPendingAttribution(threadId: string): Promise<void> {
  const state = threadStates.get(threadId);
  if (!state) return;
  await state.pendingChain;
}

export function resetWorkspaceAttributionStateForTest(): void {
  repoActivityLogs.clear();
  threadStates.clear();
}
