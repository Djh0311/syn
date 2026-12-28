import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { MorningDecisionsLedgerDoc } from "../../shared/contracts/morningCompanion";
import { promisify } from "node:util";
import type { ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import type { MorningMissingSource } from "../../shared/contracts/morningCompanion";
import {
  isDefaultProjectToolsDocRelPath,
  isManagedProjectToolDocRelPath as isConfiguredProjectToolDocRelPath,
} from "../harness/projectHarnessTools";

import type { FleetClientLike, LocalFileActivity } from "./projectAssistantFleet";

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "coverage", ".cache", ".turbo", ".next", ".nuxt", ".svelte-kit",
  ".parcel-cache", ".output", "target", ".gradle", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  ".ruff_cache", ".worktrees", ".syn", ".syn-memory", "晨报", ".harness", ".agents", ".claude", ".vscode", ".idea",
  "cache", "tmp", "temp",
]);
const IGNORED_STATIC_ASSET_EXTS = new Set([
  ".woff", ".woff2", ".ttf", ".eot", ".otf", ".ico", ".map", ".pyc", ".pyo", ".wasm",
  ".sqlite", ".db", ".class", ".o", ".a", ".so", ".dylib", ".dll", ".exe", ".bin", ".dat",
]);
const STATIC_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".avif", ".mp4", ".mov", ".avi", ".mkv", ".webm",
  ".wav", ".mp3", ".ogg", ".flac",
]);
const STATIC_ASSET_SUBDIR_RE = /(?:^|\/)(?:public\/(?:images?|img|fonts?|media|assets|static|audio|videos?|sounds?)|static|assets|fonts|images?|audio)\//i;
const MANAGED_PROJECT_TOOL_DOC_PATHS = new Set([
  "tools.md",
  "tools/readme.md",
  "scripts/readme.md",
  ".syn/tools.json",
]);
export function isManagedProjectToolDocRelPath(
  relPath: string,
  projectCwd?: string,
  dataDir?: string,
  projectId?: string,
): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (normalized.startsWith(".syn/") || MANAGED_PROJECT_TOOL_DOC_PATHS.has(normalized)) return true;
  if (isDefaultProjectToolsDocRelPath(relPath)) return true;
  return projectCwd ? isConfiguredProjectToolDocRelPath(projectCwd, relPath, dataDir, projectId) : false;
}
const IGNORED_BASENAMES = new Set([
  "agents.md", "claude.md", ".rgignore",
  "tsconfig.json", ".editorconfig", ".gitignore", ".gitattributes", ".npmrc",
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock",
]);
const IGNORED_BASENAME_RES = [
  /^tsconfig\..+\.json$/,
  /^\.prettierrc/,
  /^prettier\.config\..+$/,
  /^\.eslintrc/,
  /^eslint\.config\..+$/,
];
const DELIVERY_EXTENSIONS = new Set([
  ".psd", ".ai", ".fig", ".pdf", ".mov", ".mp4", ".webp", ".png", ".jpg", ".jpeg", ".wav", ".mp3", ".docx", ".xlsx", ".pptx", ".c", ".cc", ".cpp", ".css", ".drawio", ".excalidraw", ".go", ".h", ".hpp", ".html", ".java",
  ".js", ".json", ".jsx", ".kt", ".md", ".mdx", ".mjs", ".py", ".rs", ".scss", ".sql", ".svg",
  ".swift", ".tsx", ".ts", ".txt", ".vue", ".xml", ".yaml", ".yml",
]);


export type MorningActivityReason = "user_message" | "valid_reply" | "delivery_file_change";
export interface MorningActivityWindow { startMs: number; endMs: number; startIso: string; endIso: string; timeZone: string; }
export interface MorningFileActivity { paths: string[]; latestMtimeMs: number | null; latestCommitMs: number | null; checked: boolean; }
export interface MorningProjectActivity { hasActivity: boolean; reasons: MorningActivityReason[]; userMessageCount: number; validReplyCount: number; fileActivity: MorningFileActivity; }

/** Return activity window: defaults to yesterday [00:00, 00:00) Asia/Shanghai, or explicit `[sinceMs, untilMs)`. */
export function morningActivityWindow(
  reportDay: string,
  opts?: { sinceMs?: number; untilMs?: number },
): MorningActivityWindow {
  const dayStartMs = Date.parse(reportDay + "T00:00:00+08:00");
  if (!Number.isFinite(dayStartMs)) throw new Error("无效业务日期：" + reportDay);
  const defaultStartMs = dayStartMs - 86_400_000;
  const endMs = opts?.untilMs !== undefined && Number.isFinite(opts.untilMs) ? opts.untilMs : dayStartMs;
  const startMs = opts?.sinceMs !== undefined && Number.isFinite(opts.sinceMs)
    ? Math.min(opts.sinceMs, endMs)
    : Math.min(defaultStartMs, endMs - 86_400_000);
  return { startMs, endMs, startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString(), timeZone: "Asia/Shanghai" };
}
function inWindow(value: string | number | undefined, window: MorningActivityWindow): boolean {
  const ms = typeof value === "number" ? value : Date.parse(value ?? "");
  return Number.isFinite(ms) && ms >= window.startMs && ms < window.endMs;
}
interface ToolDocCheckContext {
  projectCwd?: string;
  dataDir?: string;
  projectId?: string;
}

function ignoredFilePath(relPath: string, docCtx?: ToolDocCheckContext): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return true;
  const parts = normalized.split("/");
  const basename = parts.at(-1)?.toLowerCase() ?? "";
  const ext = path.extname(basename);
  return parts.some((part) => IGNORED_DIRS.has(part.toLowerCase()) || part.startsWith(".tmp."))
    || IGNORED_STATIC_ASSET_EXTS.has(ext)
    || (STATIC_MEDIA_EXTS.has(ext) && STATIC_ASSET_SUBDIR_RE.test(normalized))
    || isManagedProjectToolDocRelPath(normalized, docCtx?.projectCwd, docCtx?.dataDir, docCtx?.projectId)
    || /^(?:modules\/morning\/|docs\/harness(?:\/|$))/i.test(normalized)
    || IGNORED_BASENAMES.has(basename)
    || IGNORED_BASENAME_RES.some((re) => re.test(basename))
    || /(?:^|\/)docs\/tech_spec\.md$/i.test(normalized)
    || basename.endsWith(".example.md");
}
export function isMorningDeliveryFilePath(relPath: string, docCtx?: ToolDocCheckContext): boolean {
  if (ignoredFilePath(relPath, docCtx)) return false;
  return DELIVERY_EXTENSIONS.has(path.extname(relPath).toLowerCase()) || /(?:^|\/)(?:src|lib|app|tests?|docs?|design|output|artifacts)(?:\/|$)/i.test(relPath);
}
function hasValidReply(item: Extract<TranscriptItem, { type: "assistant" }>): boolean {
  if (!item.text?.trim() || item.status === "error" || item.status === "cancelled") return false;
  if (item.text.startsWith("[子代理完工回传]")) return false;
  return item.status === undefined || item.status === "completed";
}
function eventEndMs(item: TranscriptItem, at: number): number {
  if (item.type === "assistant" && typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0) {
    return at + item.durationMs;
  }
  return at;
}
export function inspectMorningThreadActivity(thread: ThreadRecord, items: readonly TranscriptItem[], window: MorningActivityWindow): Pick<MorningProjectActivity, "reasons" | "userMessageCount" | "validReplyCount"> {
  if (thread.originKind === "schedule") return { reasons: [], userMessageCount: 0, validReplyCount: 0 };
  let userMessageCount = 0;
  let validReplyCount = 0;
  let lastHumanUserAt = -Infinity;
  let ignoredRound = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (Date.parse(item.createdAt) >= window.endMs) continue;
    if (item.type === "user") {
      const direct: boolean = isHumanDirectTranscriptItem(item, { thread, prevItem: i > 0 ? items[i - 1] ?? null : null, itemIndex: i });
      if (!direct && !(thread.parentThreadId && !item.createdBy && item.creationSource !== "schedule")) { ignoredRound = true; lastHumanUserAt = -Infinity; continue; }
      ignoredRound = false;
      if (inWindow(item.createdAt, window)) userMessageCount++;
      lastHumanUserAt = Date.parse(item.createdAt);
    } else if (item.type === "assistant" && !ignoredRound && Number.isFinite(lastHumanUserAt) && inWindow(item.createdAt, window) && hasValidReply(item)) {
      validReplyCount++;
    }
  }
  const reasons: MorningActivityReason[] = [];
  if (userMessageCount > 0) reasons.push("user_message");
  if (validReplyCount > 0) reasons.push("valid_reply");
  return { reasons, userMessageCount, validReplyCount };
}
export async function scanLocalMorningDeliveryFiles(
  cwd: string,
  window: MorningActivityWindow,
  include: (rel: string, at: number) => boolean,
  opts?: { dataDir?: string; projectId?: string },
): Promise<MorningFileActivity> {
  const docCtx: ToolDocCheckContext = { projectCwd: cwd, dataDir: opts?.dataDir, projectId: opts?.projectId };
  const paths: string[] = [];
  let latestMtimeMs: number | null = null;
  let scanned = 0;
  let checked = true;
  const walk = async (dir: string, relBase: string, depth: number) => {
    if (depth > 12 || scanned >= 12000) { if (scanned >= 12000) checked = false; return; }
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) { checked = false; console.warn("[morningActivity] file scan failed:", err); return; }
    for (const entry of entries) {
      if (scanned >= 12000) { checked = false; break; }
      if (entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      const rel = relBase ? relBase + "/" + entry.name : entry.name;
      if (entry.isFile() && ignoredFilePath(rel, docCtx)) continue;
      scanned++;
      const full = path.join(dir, entry.name);
      let stat: fs.Stats;
      try { stat = await fs.promises.lstat(full); } catch (err) { checked = false; console.warn("[morningActivity] file stat failed:", err); continue; }
      if (stat.isDirectory()) await walk(full, rel, depth + 1);
      else if (stat.isFile() && isMorningDeliveryFilePath(rel, docCtx) && include(rel, stat.mtimeMs) && stat.mtimeMs >= window.startMs && stat.mtimeMs < window.endMs) {
        latestMtimeMs = latestMtimeMs === null ? stat.mtimeMs : Math.max(latestMtimeMs, stat.mtimeMs);
        if (paths.length < 40) paths.push(rel);
      }
    }
  };
  try { if (fs.lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) await walk(cwd, "", 0); else checked = false; } catch { return { paths, latestMtimeMs, latestCommitMs: null, checked: false }; }
  let latestCommitMs: number | null = null;
  try {
    const result = await execFileAsync("git", ["-C", cwd, "-c", "core.quotePath=false", "log", "--relative", "--format=%ct", "--name-only", "--since=" + window.startIso, "--until=" + window.endIso, "--", "."], { timeout: 2000, windowsHide: true, maxBuffer: 1024 * 1024 });
    let commitMs = NaN;
    for (const line of result.stdout.split(/\r?\n/)) {
      if (/^\d+$/.test(line)) { commitMs = Number(line) * 1000; continue; }
      if (inWindow(commitMs, window) && isMorningDeliveryFilePath(line, docCtx) && include(line, commitMs)) {
        latestCommitMs = Math.max(latestCommitMs ?? 0, commitMs);
        if (paths.length < 40 && !paths.includes(line)) paths.push(line);
      }
    }
  } catch (err) {
    if ((err as { code?: unknown }).code !== 128) { checked = false; console.warn("[morningActivity] git activity check failed:", err); }
  }
  return { paths, latestMtimeMs, latestCommitMs, checked };
}

export async function scanRemoteMorningDeliveryFiles(client: FleetClientLike, projectId: string, window: MorningActivityWindow, include: (rel: string, at: number) => boolean): Promise<MorningFileActivity> {
  const paths: string[] = [];
  let latestMtimeMs: number | null = null;
  let latestCommitMs: number | null = null;
  let checked = Boolean(client.listProjectFiles);
  const queue: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  const seen = new Set<string>();
  try {
    const git = await client.getProjectGitStatus?.(projectId);
    const head = git?.headCommittedAt ?? git?.lastCommitAt;
    // The remote status has no files for this commit, so its timestamp cannot establish project activity.
    if (head && inWindow(head, window)) checked = false;
    for (const file of git?.files ?? []) {
      const rel = file.relPath ?? file.path;
      if (rel && isMorningDeliveryFilePath(rel)) queue.push({dir: path.posix.dirname(rel), depth: 3});
    }
  } catch { checked = false; }
  while (queue.length && seen.size < 200) {
    const next = queue.shift()!;
    if (seen.has(next.dir)) continue;
    seen.add(next.dir);
    try {
      const res = await client.listProjectFiles?.(projectId, next.dir);
      for (const entry of res?.entries ?? []) {
        const name = entry.name ?? path.posix.basename(entry.relPath ?? "");
        if (!name || IGNORED_DIRS.has(name.toLowerCase())) continue;
        const rel = entry.relPath ?? (next.dir ? next.dir + "/" + name : name);
        if (entry.isDir) { if (next.depth < 12) queue.push({ dir: rel, depth: next.depth + 1 }); continue; }
        if (isMorningDeliveryFilePath(rel) && typeof entry.mtimeMs === "number" && inWindow(entry.mtimeMs, window) && include(rel, entry.mtimeMs)) {
          latestMtimeMs = latestMtimeMs === null ? entry.mtimeMs : Math.max(latestMtimeMs, entry.mtimeMs);
          if (paths.length < 40 && !paths.includes(rel)) paths.push(rel);
        }
      }
    } catch (err) { checked = false; console.warn("[morningActivity] remote file scan failed:", err); }
  }
  return { paths, latestMtimeMs, latestCommitMs, checked: checked && queue.length === 0 };
}

export interface DailyScreen {
  window: MorningActivityWindow;
  missingSources: MorningMissingSource[];
  decisions: MorningDecisionsLedgerDoc;
  readLocal: (id: string) => TranscriptItem[];
  dataDir?: string;
  remote?: FleetClientLike;
}

export async function screenMorningProject(
  screen: DailyScreen, nodeId: string, project: { projectId: string; name: string; cwd: string; machineId?: string }, threads: ThreadRecord[],
): Promise<{ decisionIds: string[]; threads: ThreadRecord[]; files: LocalFileActivity }> {
  const { window, remote } = screen;
  const matchesNode = (sourceNodeId?: string) =>
    !sourceNodeId || sourceNodeId === nodeId || (Boolean(project.machineId) && sourceNodeId === project.machineId);
  const decisions = [...Object.values(screen.decisions.receipts), ...Object.values(screen.decisions.deferredNotes ?? {})]
    .filter((r) => {
      if (!matchesNode(r.sourceNodeId)) return false;
      const sourceProjectId = "sourceProjectId" in r ? r.sourceProjectId?.trim() : undefined;
      const projectMatched = sourceProjectId ? sourceProjectId === project.projectId : r.projectName === project.name;
      if (!projectMatched) return false;
      return [r.decidedAt, "amendedAt" in r ? r.amendedAt : undefined, "revokedAt" in r ? r.revokedAt : undefined]
        .some((at) => inWindow(at, window));
    });
  const active: ThreadRecord[] = [];
  const closeouts: [number, number][] = [];
  let complete = true;
  for (const thread of threads) {
    if (thread.originKind === "schedule" || ![thread.lastActivityAt, thread.updatedAt, thread.createdAt].some(t => Date.parse(t) >= window.startMs)) continue;
    try {
      const items = remote ? (await remote.getThreadDetail?.(thread.threadId))?.items : screen.readLocal(thread.threadId);
      if (!items) { complete = false; continue; }
      if (inspectMorningThreadActivity(thread, items, window).reasons.length) active.push(thread);
      let interval: [number, number] | undefined;
      for (const item of items) {
        const at = Date.parse(item.createdAt);
        if (!Number.isFinite(at)) continue;
        if (item.type === "user") {
          if (interval) {
            // A new user turn closes the prior auto-closeout interval. Its assistant
            // duration may run longer, but must not hide the next round's activity.
            interval[1] = Math.min(interval[1], Math.max(interval[0], at - 1));
            closeouts.push(interval);
          }
          interval = item.createdBy === "harness_closeout_auto" ? [at, at] : undefined;
        } else if (interval) {
          interval[1] = Math.max(interval[1], eventEndMs(item, at));
        }
      }
      if (interval) closeouts.push(interval);
    } catch { complete = false; }
  }
  const include = (rel: string, at: number) => !rel.startsWith("docs/harness/") ||
    !closeouts.some(([start, end]) => start <= at && at <= end);
  const scan = remote ? await scanRemoteMorningDeliveryFiles(remote, project.projectId, window, include)
    : await scanLocalMorningDeliveryFiles(project.cwd, window, include, { dataDir: screen.dataDir, projectId: project.projectId });
  if (!complete || (!scan.checked && !active.length && !scan.paths.length)) screen.missingSources.push({
    sourceKind: "project_assistant", nodeId, label: project.name, projectId: project.projectId,
    reason: "部分对话或文件未检查，无法确认全部活动",
  });
  return { decisionIds: decisions.map(r => r.decisionId), threads: active, files: { changed: !!scan.paths.length, recentPaths: scan.paths,
    latestMtimeMs: scan.latestMtimeMs, latestGitCommitMs: scan.latestCommitMs } };
}
