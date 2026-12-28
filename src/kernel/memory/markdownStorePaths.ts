import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { httpError } from "../db";
import { checkSecrets } from "../../shared/redaction";
import type { KbSyncPublishResult, MemoryChange } from "../../shared/protocol";

export const KB_HISTORY_RETENTION_LIMIT = 2000;
export const LOCAL_DISTILL_MOUNT = "本机沉淀";
export const LOCAL_DISTILL_FALLBACK_MOUNT = "本机沉淀-本机";
export const LOCAL_DAILY_SUMMARY_MOUNT = "每日总结";
export const LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT = "每日总结-本机";
export const DEPRECATED_LEDGER_DOC = "想法台账.md";
// 未归属想法唯一归《我的想法.md》，待拍板与已拍板归《总览.md》/《项目卡-*.md》（严禁在项目卡中存放想法）。
export const DEPRECATED_LEDGER_MESSAGE =
  "想法台账.md 已废止，未归属想法以《我的想法.md》为准，待拍板与已拍板以《总览.md》/《项目卡-*.md》为准";
export const READ_ONLY_KB_MESSAGE =
  "本机知识库已设为只读（kbWriteMode=read-only），禁止写入知识库业务文件。";

export const KB_PROFILE_DOC = "我是谁.md";
export const KB_ESSENCE_PREFIX = "01-精华层";
export const KB_META_DIR = ".syn-memory/";
export const KB_HISTORY_FILE = KB_META_DIR + "history.json";
export const KB_VERIFICATION_HINT =
  "以上仅带入精简版「我是谁」，未自动注入可能过期的项目卡；碰到查知识库、项目现状、历史决定、设备运维、代码结构、外部剪藏、网页操作等问题时，优先调用 Syn 工具目录（list_capability_catalog）获取当前实时可用工具清单（并可调用 gateway_realtime_state 查看账号实时额度与可用性），再自主判断调用哪一个、什么时候调用，不要凭猜。";

/** Compute a SHA-256 hex digest of UTF-8 text. */
export const hashContent = (text: string): string => createHash("sha256").update(text).digest("hex");

export const versionFileSchema = z.object({
  relPath: z.string(),
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
});
export type VersionFile = z.infer<typeof versionFileSchema>;

export const jobWriteSchema = z.object({
  changeId: z.uuid(),
  snapshotId: z.uuid(),
  versionFiles: versionFileSchema.array(),
});

/** Aggregate file version hashes across one or more KB change records. */
export function kbVersions(changes: { versionFiles: VersionFile[] }[]) {
  const before = new Map<string, string | null>();
  const after = new Map<string, string | null>();
  for (const change of changes) {
    for (const file of change.versionFiles) {
      if (!before.has(file.relPath)) before.set(file.relPath, file.beforeHash);
      after.set(file.relPath, file.afterHash);
    }
  }
  const paths = [...before.keys()].sort();
  const digest = (map: typeof before) =>
    hashContent(JSON.stringify(Object.fromEntries(paths.map((p) => [p, map.get(p)]))));
  return { target: "kb:" + paths.join(","), beforeVersion: digest(before), afterVersion: digest(after) };
}

/** Error thrown when attempting to mutate a read-only or fail-safe KB. */
export class KbReadOnlyError extends Error {
  readonly status = 403;
}

export type ChangeInfo = { by: string; summary: string; kind?: string; sourceId?: string; undoOf?: string };
export type FileEdit = { relPath: string; content: string; expectedFileHash?: string };
export type Mutation = { relPath: string; content: string | null; expectedFileHash?: string };
export type KbStorageMode = "read-only" | "primary" | "fail-safe" | "local";
export type ReadOnlyShelf = { shelf: string; mountPrefix: string; dir: string };

export interface StagedTxFile {
  content: string | null;
  explicitExpectedHash?: string | null;
}

export interface PendingBatchMeta {
  isRevert: boolean;
  changeId: string;
  entry: MemoryChange & { jobId?: string };
  details: Array<{
    relPath: string;
    beforeContent: string | null;
    afterContent: string;
    deleted: boolean;
    diffLines: ReturnType<typeof diff>;
  }>;
  versionFiles: VersionFile[];
  snapshotId: string;
  jobManifest?: { relPath: string; content: string };
  extraLocalMutations: Mutation[];
  expiredChangeIds: string[];
  kbSync: KbSyncPublishResult;
  summary: string;
  by: string;
  revertRecord?: MemoryChange;
}

export interface StoreTxState {
  stagedFiles: Map<string, StagedTxFile>;
  readBaselineHashes: Map<string, string | null>;
  pendingBatches: PendingBatchMeta[];
  deferredLocalWrites: Mutation[];
  pendingRevertedIds: Set<string>;
}

export const isIgnoredKbSegment = (s: string): boolean =>
  [".git", ".syn-memory", ".vault-index", ".ds_store", "node_modules"].includes(s.toLowerCase()) ||
  s.startsWith("._");

function stripLeadingKbPrefixParts(parts: string[]): string[] {
  let idx = 0;
  while (idx < parts.length && parts[idx] === KB_ESSENCE_PREFIX) {
    idx++;
  }
  return idx > 0 ? parts.slice(idx) : parts;
}

export function isInternalKbMetaPath(rel: string): boolean {
  const clean = rel.normalize("NFC").replace(/\\/g, "/");
  const stripped = stripLeadingKbPrefixParts(clean.split("/").filter(Boolean)).join("/");
  return stripped === ".syn-memory" || stripped.startsWith(".syn-memory/");
}

/**
 * Single source of truth for protected long-term identity/rule KB documents:
 * `我是谁.md`, `AGENTS.md`, `工作流.md`, and `工作流/*.md`.
 * Strips leading `01-精华层/` prefixes, normalizes backslashes, and matches case-insensitively.
 */
export function isProtectedRuleDocPath(relPath: string): boolean {
  if (typeof relPath !== "string") return false;
  const clean = relPath.normalize("NFC").replace(/\\/g, "/").trim();
  if (!clean || clean.includes("\0")) return false;
  const normalizedPosix = path.posix.normalize(clean).replace(/^\/+/, "");
  const rawParts = normalizedPosix.split("/").filter((s) => s && s !== ".");
  if (!rawParts.length || rawParts.some((s) => s === "..")) return false;
  const stripped = stripLeadingKbPrefixParts(rawParts).join("/");
  if (!stripped) return false;
  const lower = stripped.toLowerCase();
  return (
    lower === KB_PROFILE_DOC.toLowerCase() ||
    lower === "agents.md" ||
    lower === "工作流.md" ||
    lower.startsWith("工作流/")
  );
}

/** Validate that business markdown documents contain no detectable secrets before writing. */
export function assertBusinessDocsCleanOfSecrets(
  files: Array<{ relPath: string; content: string | null }>,
): void {
  for (const file of files) {
    if (file.content === null) continue;
    const clean = normalized(file.relPath);
    if (clean === ".syn-memory" || clean.startsWith(".syn-memory/")) continue;
    const check = checkSecrets(file.content);
    if (!check.ok) {
      if (clean.toLowerCase() === "工作流.md" || clean.startsWith("工作流/")) {
        throw Object.assign(Error("工作流不可包含密文、密码、Token 或卡号"), { status: 400, statusCode: 400 });
      }
      const categories = check.matches.length ? check.matches.join("、") : "敏感凭据";
      throw Object.assign(
        Error(`密文预检未通过（${clean}，命中类别：${categories}），已中止写入`),
        { status: 400, statusCode: 400, code: "secret_detected" },
      );
    }
  }
}

/** Normalize and validate a relative KB path. */
export function normalized(rel: string): string {
  rel = rel.normalize("NFC").replace(/\\/g, "/");
  if (path.win32.isAbsolute(rel) || /[\\:\0]/.test(rel)) throw httpError(400, "Invalid KB path");
  const rawParts = path.posix
    .normalize(rel)
    .split("/")
    .filter((s) => s && s !== ".");
  if (!rawParts.length || rawParts.some((s) => s === ".." || /[. ]$/.test(s))) throw httpError(400, "Invalid KB path");
  const parts = stripLeadingKbPrefixParts(rawParts);
  if (!parts.length) throw httpError(400, "Invalid KB path");
  return parts.join("/");
}

/** Identify legacy/protected paths dropped during transaction journal recovery. */
export function isLegacyProtectedRecoveryPath(relPath: string): boolean {
  const key = normalized(relPath);
  return (
    key.toLowerCase() === DEPRECATED_LEDGER_DOC.toLowerCase() ||
    key === "体检.md" ||
    key === "沉淀" ||
    key.startsWith("沉淀/") ||
    key === LOCAL_DISTILL_MOUNT ||
    key.startsWith(LOCAL_DISTILL_MOUNT + "/") ||
    key === LOCAL_DISTILL_FALLBACK_MOUNT ||
    key.startsWith(LOCAL_DISTILL_FALLBACK_MOUNT + "/") ||
    key === LOCAL_DAILY_SUMMARY_MOUNT ||
    key.startsWith(LOCAL_DAILY_SUMMARY_MOUNT + "/") ||
    key === LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT ||
    key.startsWith(LOCAL_DAILY_SUMMARY_FALLBACK_MOUNT + "/")
  );
}

export const MORNING_COMPANION_JSON_RE =
  /^(?:晨报\/(?:(?:\d{4}-\d{2}-\d{2}|decisions)\.companion|decisions\.deferred)|(?:工具\/)?每日任务记录\/(?:\d{8}|\d{4}-\d{2}-\d{2})\.companion|每日总结\/\d{4}-\d{2}-\d{2}\.companion)\.json$/i;

/** Validate and normalize a business Markdown document (or paired morning companion JSON) path. */
export function business(rel: string): string {
  if (rel.split("/").some(isIgnoredKbSegment)) throw httpError(400, "Reserved KB path");
  const key = normalized(rel);
  const lower = key.toLowerCase();
  const isAllowedDoc = lower.endsWith(".md") || MORNING_COMPANION_JSON_RE.test(key);
  if (!isAllowedDoc || key.split("/").some(isIgnoredKbSegment))
    throw httpError(400, "知识库笔记接口仅支持 .md 文档（图片、PDF、表格等附件请走文件预览接口）");
  return key;
}

/** Map a normalized KB path to its shelf category. */
export function shelfOf(key: string): string {
  if (/^(?:工具\/)?每日任务记录\//.test(key)) return "每日任务记录";
  if (/^(教训|教训候选)\.md$/.test(key)) return "教训库";
  if (/^(项目卡-[^/]+\.md$|项目决定\/)/.test(key)) return "项目档案";
  if (/^(沉淀|本机沉淀(?:-本机)?|每日总结(?:-本机)?)\//.test(key)) return "沉淀与日报";
  return key.includes("/") ? key.split("/")[0] : "精华层";
}

/** Compute a line-by-line diff between two document versions. */
export function diff(before: string | null, after: string) {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  let prefix = 0;
  let suffix = 0;
  while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  while (suffix < Math.min(a.length, b.length) - prefix && a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;
  type Diff = { type: "ctx" | "add" | "del"; text: string };
  const result: Diff[] = a.slice(0, prefix).map((text) => ({ type: "ctx", text }));
  const aEnd = a.length - suffix;
  const bEnd = b.length - suffix;
  let left = prefix;
  let right = prefix;
  while (left < aEnd && right < bEnd) {
    if (a[left] === b[right]) {
      result.push({ type: "ctx", text: a[left++] });
      right++;
      continue;
    }
    const ahead = new Map<string, number>();
    for (let i = left; i < Math.min(aEnd, left + 64); i++) if (!ahead.has(a[i])) ahead.set(a[i], i);
    let matchLeft = -1;
    let matchRight = -1;
    let shortest = Infinity;
    for (let j = right; j < Math.min(bEnd, right + 64); j++) {
      const i = ahead.get(b[j]);
      if (i !== undefined && i - left + j - right < shortest) {
        matchLeft = i;
        matchRight = j;
        shortest = i - left + j - right;
      }
    }
    if (matchLeft < 0) {
      result.push({ type: "del", text: a[left++] }, { type: "add", text: b[right++] });
    } else {
      while (left < matchLeft) result.push({ type: "del", text: a[left++] });
      while (right < matchRight) result.push({ type: "add", text: b[right++] });
    }
  }
  while (left < aEnd) result.push({ type: "del", text: a[left++] });
  while (right < bEnd) result.push({ type: "add", text: b[right++] });
  for (const text of b.slice(bEnd)) result.push({ type: "ctx", text });
  return result;
}

export const TOPIC_CLIPS_MOUNT_PREFIX = "主题剪藏收件箱";
const topicClipMountRoots = new Set<string>();
const DESIGNATED_TOPIC_CLIP_DIRS = new Set(["剪藏", "主题剪藏", "剪藏收件箱"]);
const DESIGNATED_TOPIC_CLIP_FILE_RE = /^(?:剪藏(?:汇总)?|随手记)-[^/]+\.md$/i;

function stripTopicClipMountPrefix(relPath: string): string {
  return relPath
    .normalize("NFC")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^主题剪藏收件箱\//, "")
    .replace(/^02-Topics\//i, "");
}

function isAllowedTopicClipMountTraversal(relative: string, includeAllTopicClips = true): boolean {
  const segments = relative.normalize("NFC").replaceAll("\\", "/").split("/");
  if (segments.some(part => !part || part.startsWith(".") || isIgnoredKbSegment(part) || /^assets$/i.test(part))
    || segments[0] === "情报雷达") return false;
  return includeAllTopicClips || DESIGNATED_TOPIC_CLIP_DIRS.has(segments[0])
    || (segments.length === 1 && DESIGNATED_TOPIC_CLIP_FILE_RE.test(segments[0]));
}

/** Accept mount paths and paths relative to the Topics directory. */
export function isAllowedTopicClipRelPath(relPath: string, includeAllTopicClips = true): boolean {
  const relative = stripTopicClipMountPrefix(relPath);
  return /\.md$/i.test(relative) && isAllowedTopicClipMountTraversal(relative, includeAllTopicClips);
}

/** Resolve a relative path under a KB root while rejecting symlinks, hardlinks, and escapes. */
export function resolveChecked(root: string, rel: string, includeAllTopicClips?: boolean): string {
  const realRoot = fs.realpathSync(root);
  if (realRoot !== root) throw Error("KB root changed");
  const topic = includeAllTopicClips !== undefined || topicClipMountRoots.has(realRoot);
  const key = normalized(rel);
  if (topic && (!isAllowedTopicClipMountTraversal(rel, includeAllTopicClips) ||
      !isAllowedTopicClipMountTraversal(key, includeAllTopicClips))) {
    return path.join(realRoot, `.syn-clip-excluded-${randomUUID()}`);
  }
  let target = root;
  for (const part of key.split("/")) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) ||
        path.relative(root, fs.realpathSync(target)).split(path.sep)[0] === "..")
    )
      throw httpError(400, "Unsafe KB path");
    if (topic && stat?.isFile() && !/\.md$/i.test(part)) throw httpError(400, "Invalid topic document");
  }
  return target;
}

/** Safely read a regular, single-link file under a verified KB root. */
export function readCheckedFile(root: string, rel: string, includeAllTopicClips?: boolean) {
  const target = resolveChecked(root, rel, includeAllTopicClips);
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.statSync(resolveChecked(root, rel, includeAllTopicClips));
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev)
      throw Error("KB file changed");
    return { content: fs.readFileSync(fd, "utf8"), stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** Check whether a path is a real, non-symlinked directory. */
export function safeDirectory(dir: string): boolean {
  return Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync(dir) === dir);
}

function hasClipFilesOrDir(topicsDir: string, includeAllTopicClips = true): boolean {
  try {
    return fs.readdirSync(topicsDir, { withFileTypes: true }).some(
      (entry) =>
        (entry.isFile() && isAllowedTopicClipRelPath(entry.name, includeAllTopicClips)) ||
        (entry.isDirectory() && isAllowedTopicClipMountTraversal(entry.name, includeAllTopicClips)),
    );
  } catch (err) {
    console.warn("[markdownStorePaths] scan 02-Topics clips failed:", topicsDir, err);
    return false;
  }
}

/** Discover read-only radar and topic-clip mounts relative to the KB directory. */
export function radarMounts(kbDir: string, configured?: string, opts?: { includeAllTopicClips?: boolean }): ReadOnlyShelf[] {
  const selected = process.env.SYN_V2_RADAR_DIR || configured;
  const dirs = selected ? [selected] : [path.resolve(kbDir, "../02-Topics/情报雷达")];
  const dir = dirs.map((d) => path.resolve(d)).find(safeDirectory);
  const mounts: ReadOnlyShelf[] = dir ? [{ dir, shelf: "情报雷达", mountPrefix: "情报雷达收件箱" }] : [];
  const topicsDir = path.resolve(kbDir, "../02-Topics");
  const realKb = safeDirectory(kbDir) ? fs.realpathSync(kbDir) : path.resolve(kbDir);
  if (
    safeDirectory(topicsDir) &&
    topicsDir !== realKb &&
    !topicsDir.startsWith(realKb + path.sep) &&
    !realKb.startsWith(topicsDir + path.sep) &&
    !fs.existsSync(path.join(realKb, TOPIC_CLIPS_MOUNT_PREFIX)) &&
    hasClipFilesOrDir(topicsDir, opts?.includeAllTopicClips)
  ) {
    topicClipMountRoots.add(fs.realpathSync(topicsDir));
    mounts.push({ dir: topicsDir, shelf: "主题剪藏", mountPrefix: TOPIC_CLIPS_MOUNT_PREFIX });
  }
  return mounts;
}

/** Ensure or inspect a private memory subdirectory under dataDir without touching kbDir. */
export function ensurePrivateMemorySubdir(
  dataDir: string,
  kbDir: string,
  subDirName: "distill" | "daily-summary",
  createIfMissing = true,
): string | null {
  try {
    const dataStat = fs.lstatSync(dataDir, { throwIfNoEntry: false });
    if (dataStat?.isSymbolicLink()) return null;
    if (!createIfMissing) {
      if (!dataStat?.isDirectory()) return null;
      const realDataDir = fs.realpathSync(dataDir);
      const candidate = path.join(realDataDir, "modules", "memory", subDirName);
      if (
        candidate === kbDir ||
        candidate.startsWith(kbDir + path.sep) ||
        kbDir.startsWith(candidate + path.sep)
      ) {
        return null;
      }
      return safeDirectory(candidate) ? candidate : null;
    }
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const realDataDir = fs.realpathSync(dataDir);
    const candidate = path.join(realDataDir, "modules", "memory", subDirName);
    if (
      candidate === kbDir ||
      candidate.startsWith(kbDir + path.sep) ||
      kbDir.startsWith(candidate + path.sep)
    ) {
      return null;
    }
    let current = realDataDir;
    for (const seg of ["modules", "memory", subDirName]) {
      current = path.join(current, seg);
      const st = fs.lstatSync(current, { throwIfNoEntry: false });
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } else {
        fs.mkdirSync(current, { mode: 0o700 });
      }
      try {
        fs.chmodSync(current, 0o700);
      } catch {
        /* Best-effort mode enforcement */
      }
    }
    return safeDirectory(current) ? current : null;
  } catch {
    return null;
  }
}

/** Atomically write a private local Markdown document inside an ensured directory. */
export function writePrivateMemoryDoc(
  dir: string,
  fileName: string,
  tempPrefix: string,
  unsafeMessage: string,
  content: string,
): void {
  const target = path.join(dir, fileName);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw httpError(400, unsafeMessage);
  }
  const temp = path.join(dir, tempPrefix + randomUUID());
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Atomically write a JSON state file into dataDir/modules/memory. */
export function writePrivateMemoryJson(dataDir: string, name: string, value: unknown): void {
  const base = fs.realpathSync(dataDir);
  let current = base;
  for (const seg of ["modules", "memory"]) {
    current = path.join(current, seg);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw Error("Unsafe memory state directory");
    if (!st) fs.mkdirSync(current, { mode: 0o700 });
    try {
      fs.chmodSync(current, 0o700);
    } catch {
      /* best effort */
    }
  }
  const target = path.join(current, name);
  const tmp = target + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Read and schema-validate a JSON state file from dataDir/modules/memory. */
export function readPrivateMemoryJson<T>(
  dataDir: string,
  name: string,
  schema: z.ZodType<T>,
  fallback: T,
): T {
  try {
    const file = path.join(fs.realpathSync(dataDir), "modules", "memory", name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return fallback;
    return schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return fallback;
  }
}
