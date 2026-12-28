import { AI_HIGH_BAR_IDEA_TAG } from "../../shared/contracts/evolution";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  extractCanonicalDiscussionRef,
  normalizeCanonicalDiscussionRef,
  type PromoteProjectIdeaRequest,
  type PromoteProjectIdeaResponse,
  type ProjectIdeaItem,
  type ProjectTodoItem,
} from "../../shared/contracts/projectHarnessPlan";
import type { RoomHarnessSyncReceipt } from "../../shared/contracts/rooms";
import { httpError } from "../db";
import {
  DISCUSSION_ITEM_ANCHOR_SUFFIX_RE,
  computeDiscussionItemRef,
} from "./discussionItemRef";
import {
  checkStrictHarnessDocsInternalPath,
  isStrictHarnessDocsWriteTarget,
} from "./harnessPathClassifier";
import {
  iterateNonFencedLines,
  parseProjectIdeaBox,
  parseProjectTodoList,
  stripInlineMarkdown,
} from "./projectPlanMarkdown";
import {
  resolveProjectHarnessPlan,
  type ResolveProjectHarnessPlanOptions,
} from "./projectPlanReader";

const LOCK_FILE_NAME = ".plan-write.lock";
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;
const LOCK_RETRY_SLEEP_MS = 20;
const MAX_CAS_RETRIES = 6;
const REF_TAG_RE = /\[ref:([^\]]+)\]/i;

const inProcessQueueByRoot = new Map<string, Promise<void>>();

function isErrnoCode(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && codes.includes(code);
}

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (isErrnoCode(err, "EPERM")) return true;
    return false;
  }
}

function localDateYmd(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeMatchText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function resolveRealHarnessDir(projectCwd: string): { realProjectRoot: string; harnessDir: string } | null {
  const absProject = path.resolve(projectCwd);
  const projStat = fs.lstatSync(absProject, { throwIfNoEntry: false });
  if (!projStat || projStat.isSymbolicLink() || !projStat.isDirectory()) return null;
  const realProjectRoot = fs.realpathSync(absProject);
  let cursor = realProjectRoot;
  for (const seg of ["docs", "harness"]) {
    cursor = path.join(cursor, seg);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) throw httpError(403, `禁止写入含软链接的计划目录: ${seg}`);
    if (!st.isDirectory()) return null;
  }
  return { realProjectRoot, harnessDir: fs.realpathSync(cursor) };
}

function assertWritableHarnessFile(realProjectRoot: string, relPath: string): string {
  if (!isStrictHarnessDocsWriteTarget(realProjectRoot, relPath)) {
    throw httpError(403, `目标路径超出 docs/harness 允许写入范围或包含软链接: ${relPath}`);
  }
  const absPath = path.resolve(realProjectRoot, relPath);
  const existing = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
      throw httpError(403, `目标文件为软链接、硬链接或非普通文件: ${relPath}`);
    }
  }
  return absPath;
}

function acquireCrossProcessLock(realProjectRoot: string, harnessDir: string): () => void {
  const lockRel = `docs/harness/${LOCK_FILE_NAME}`;
  if (!checkStrictHarnessDocsInternalPath(realProjectRoot, lockRel).ok) {
    throw httpError(403, "计划写锁路径安全校验失败");
  }
  const lockPath = path.join(harnessDir, LOCK_FILE_NAME);
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;

  for (;;) {
    const existing = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) {
      throw httpError(403, "计划写锁路径包含软链接");
    }
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
          if (st && st.isFile() && !st.isSymbolicLink()) {
            const raw = fs.readFileSync(lockPath, "utf8");
            if (raw.includes(token)) fs.unlinkSync(lockPath);
          }
        } catch (err) {
          if (!isErrnoCode(err, "ENOENT")) {
            console.warn("[projectPlanWriter] 释放计划写锁失败:", err);
          }
        }
      };
    } catch (err) {
      if (!isErrnoCode(err, "EEXIST")) throw err;
    }

    // Check stale lock
    try {
      const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) {
        let stale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
        if (!stale) {
          try {
            const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; createdAt?: number };
            if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) stale = true;
            if (typeof parsed.createdAt === "number" && Date.now() - parsed.createdAt > LOCK_STALE_MS) stale = true;
          } catch {
            if (Date.now() - st.mtimeMs > 2000) stale = true;
          }
        }
        if (stale) {
          try {
            fs.unlinkSync(lockPath);
          } catch (unlinkErr) {
            if (!isErrnoCode(unlinkErr, "ENOENT")) {
              console.warn("[projectPlanWriter] 清理过期锁失败:", unlinkErr);
            }
          }
          continue;
        }
      }
    } catch (statErr) {
      if (!isErrnoCode(statErr, "ENOENT")) throw statErr;
    }

    if (Date.now() >= deadline) {
      throw httpError(409, "计划文档正被其他进程写入，请稍后重试");
    }
    sleepSync(LOCK_RETRY_SLEEP_MS);
  }
}

export async function withHarnessPlanWriteLock<T>(
  projectCwd: string,
  fn: (ctx: { realProjectRoot: string; harnessDir: string }) => T | Promise<T>,
): Promise<T> {
  const resolved = resolveRealHarnessDir(projectCwd);
  if (!resolved) {
    throw httpError(404, "项目尚未初始化 docs/harness 目录");
  }
  const key = resolved.harnessDir;
  const prev = inProcessQueueByRoot.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prev.then(() => gate);
  inProcessQueueByRoot.set(key, tail);
  await prev;
  try {
    const releaseFileLock = acquireCrossProcessLock(resolved.realProjectRoot, resolved.harnessDir);
    try {
      return await fn(resolved);
    } finally {
      releaseFileLock();
    }
  } finally {
    releaseQueue();
    if (inProcessQueueByRoot.get(key) === tail) {
      inProcessQueueByRoot.delete(key);
    }
  }
}

interface FileSnapshot {
  exists: boolean;
  ino: number;
  size: number;
  mtimeMs: number;
  content: string;
}

function readSnapshot(absPath: string): FileSnapshot {
  const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!st) return { exists: false, ino: 0, size: 0, mtimeMs: 0, content: "" };
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw httpError(403, `禁止读写软链接或非普通文件: ${path.basename(absPath)}`);
  }
  const content = fs.readFileSync(absPath, "utf8");
  return { exists: true, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, content };
}

function readAllFromFd(fd: number): Buffer {
  const chunks: Buffer[] = [];
  const chunk = Buffer.alloc(65_536);
  let offset = 0;
  for (;;) {
    const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
    if (n <= 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, n)));
    offset += n;
  }
  return Buffer.concat(chunks);
}

function readRangeFromFd(fd: number, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const out = Buffer.alloc(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, out, totalRead, length - totalRead, start + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  return out.subarray(0, totalRead);
}

function writeAllToFdAt(fd: number, buf: Buffer, startPos: number): void {
  let written = 0;
  while (written < buf.length) {
    const n = fs.writeSync(fd, buf, written, buf.length - written, startPos + written);
    if (n <= 0) throw new Error("short write on harness plan file");
    written += n;
  }
}

function createNewFileAtomically(absPath: string, nextBuf: Buffer): boolean {
  const dir = path.dirname(absPath);
  const base = path.basename(absPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomUUID()}.tmp`);
  let tmpFd: number | undefined;
  try {
    tmpFd = fs.openSync(tmpPath, "wx", 0o644);
    writeAllToFdAt(tmpFd, nextBuf, 0);
    fs.fsyncSync(tmpFd);
    fs.closeSync(tmpFd);
    tmpFd = undefined;
    if (fs.lstatSync(absPath, { throwIfNoEntry: false })) {
      fs.unlinkSync(tmpPath);
      return false;
    }
    fs.renameSync(tmpPath, absPath);
    return true;
  } catch (err) {
    if (tmpFd !== undefined) {
      try {
        fs.closeSync(tmpFd);
      } catch (closeErr) {
        console.warn("[projectPlanWriter] close temp failed:", closeErr);
      }
    }
    if (fs.lstatSync(tmpPath, { throwIfNoEntry: false })) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (unlinkErr) {
        console.warn("[projectPlanWriter] unlink temp failed:", unlinkErr);
      }
    }
    throw err;
  }
}

/**
 * Re-read + transform + same-inode in-place update (`openSync("r+")`) with CAS check and tail rescue:
 * - Preserves the existing file's inode across edits so any external process holding a long-lived
 *   `O_APPEND` handle (e.g. SSH `>> ideas.md`) writes to the live EOF even after `promoteIdeaToTodo` returns.
 * - If an external `O_APPEND` write lands during `writeSync` before `ftruncateSync`, `[beforeLen, curSize)`
 *   is immediately rescued from the same `fd`, merged after `nextBuf`, and truncated to the merged length.
 * - Creates brand-new files atomically via same-dir temp + `renameSync`.
 * - Never blindly overwrites after CAS retries exhaust — throws HTTP 409 conflict instead.
 */
function mutateFileWithCas(
  realProjectRoot: string,
  relPath: string,
  transform: (currentContent: string, exists: boolean) => { changed: boolean; nextContent: string },
): boolean {
  const absPath = assertWritableHarnessFile(realProjectRoot, relPath);
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const preLstat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (preLstat && (preLstat.isSymbolicLink() || !preLstat.isFile() || preLstat.nlink !== 1)) {
      throw httpError(403, `禁止读写软链接或非普通文件: ${path.basename(absPath)}`);
    }

    if (!preLstat) {
      const { changed, nextContent } = transform("", false);
      if (!changed) return false;
      const finalText = nextContent.length > 0 && !nextContent.endsWith("\n") ? `${nextContent}\n` : nextContent;
      if (createNewFileAtomically(absPath, Buffer.from(finalText, "utf8"))) {
        return true;
      }
      continue;
    }

    let fd: number | undefined;
    try {
      fd = fs.openSync(absPath, "r+");
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile() || fdStat.nlink !== 1 || fdStat.ino !== preLstat.ino) {
        continue;
      }

      const beforeBuf = readAllFromFd(fd);
      const beforeLen = beforeBuf.byteLength;
      const { changed, nextContent } = transform(beforeBuf.toString("utf8"), true);
      if (!changed) return false;

      const finalText = nextContent.length > 0 && !nextContent.endsWith("\n") ? `${nextContent}\n` : nextContent;
      const nextBuf = Buffer.from(finalText, "utf8");

      // Pre-write CAS verification: re-read entire fd to ensure no concurrent write occurred during transform
      const verifyBuf = readAllFromFd(fd);
      if (!verifyBuf.equals(beforeBuf)) {
        continue;
      }

      // Pure suffix append optimization: write only the suffix at current EOF so any external append is preserved
      if (nextBuf.length > beforeLen && nextBuf.subarray(0, beforeLen).equals(beforeBuf)) {
        const suffixBuf = nextBuf.subarray(beforeLen);
        const curSize = fs.fstatSync(fd).size;
        const needSep =
          curSize > beforeLen &&
          suffixBuf.length > 0 &&
          suffixBuf[0] !== 0x0a &&
          suffixBuf[0] !== 0x0d &&
          readRangeFromFd(fd, curSize - 1, 1)[0] !== 0x0a;
        const payload = needSep ? Buffer.concat([Buffer.from("\n", "utf8"), suffixBuf]) : suffixBuf;
        writeAllToFdAt(fd, payload, curSize);
        fs.fsyncSync(fd);
        return true;
      }

      // In-place rewrite at offset 0 on the SAME inode
      writeAllToFdAt(fd, nextBuf, 0);

      if (nextBuf.length < beforeLen) {
        const curSize = fs.fstatSync(fd).size;
        if (curSize > beforeLen) {
          // Rescue external O_APPEND bytes that landed past original EOF during writeSync
          const tailBuf = readRangeFromFd(fd, beforeLen, curSize - beforeLen);
          const needSep =
            nextBuf.length > 0 &&
            nextBuf[nextBuf.length - 1] !== 0x0a &&
            tailBuf.length > 0 &&
            tailBuf[0] !== 0x0a &&
            tailBuf[0] !== 0x0d;
          const tailPayload = needSep ? Buffer.concat([Buffer.from("\n", "utf8"), tailBuf]) : tailBuf;
          writeAllToFdAt(fd, tailPayload, nextBuf.length);
          fs.ftruncateSync(fd, nextBuf.length + tailPayload.length);
        } else {
          fs.ftruncateSync(fd, nextBuf.length);
        }
      }

      fs.fsyncSync(fd);
      return true;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch (closeErr) {
          console.warn("[projectPlanWriter] close fd failed:", closeErr);
        }
      }
    }
  }

  throw httpError(409, "想法箱并发写入冲突，请稍后重试");
}

function insertTodoLinesIntoPlanMarkdown(planContent: string, exists: boolean, todoLines: readonly string[]): string {
  if (todoLines.length === 0) return planContent;
  const newline = planContent.includes("\r\n") ? "\r\n" : "\n";
  if (!exists || !planContent.trim()) {
    return ["# 项目计划", "", "## 待办清单", "", ...todoLines, ""].join(newline);
  }
  const lines = planContent.split(/\r?\n/);
  let todoSectionStart = -1;
  let todoSectionEnd = lines.length;
  iterateNonFencedLines(planContent, (line, idx) => {
    const h = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) return undefined;
    if (todoSectionStart >= 0) {
      todoSectionEnd = idx;
      return false;
    }
    if (h[1].length === 2 && /^待办清单(?:\s|$|·|：|:)/.test(stripInlineMarkdown(h[2]))) {
      todoSectionStart = idx;
    }
    return undefined;
  });

  if (todoSectionStart < 0) {
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
    trimmed.push("", "## 待办清单", "", ...todoLines, "");
    return trimmed.join(newline);
  }

  let insertIdx = todoSectionEnd;
  while (insertIdx > todoSectionStart + 1 && lines[insertIdx - 1]!.trim() === "") {
    insertIdx--;
  }
  lines.splice(insertIdx, 0, ...todoLines);
  const out = lines.join(newline);
  return out.endsWith(newline) ? out : out + newline;
}

function appendIdeaLinesToIdeaBoxMarkdown(
  ideasContent: string,
  exists: boolean,
  ideaLines: readonly string[],
): string {
  if (ideaLines.length === 0) return ideasContent;
  const newline = ideasContent.includes("\r\n") ? "\r\n" : "\n";
  if (!exists || !ideasContent.trim()) {
    return ["# 想法箱", "", ...ideaLines, ""].join(newline);
  }
  const lines = ideasContent.split(/\r?\n/);
  let sectionStart = -1;
  let sectionEnd = lines.length;
  iterateNonFencedLines(ideasContent, (line, idx) => {
    const h = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) return undefined;
    const clean = stripInlineMarkdown(h[2]);
    if (sectionStart >= 0) {
      if (h[1].length <= 2) {
        sectionEnd = idx;
        return false;
      }
      return undefined;
    }
    if ((h[1].length === 1 && /想法箱/.test(clean)) || (h[1].length === 2 && /^(?:后续)?想法箱/.test(clean))) {
      sectionStart = idx;
    }
    return undefined;
  });

  if (sectionStart < 0) {
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
    trimmed.push("", "# 想法箱", "", ...ideaLines, "");
    return trimmed.join(newline);
  }

  let insertIdx = sectionEnd;
  while (insertIdx > sectionStart + 1 && lines[insertIdx - 1]!.trim() === "") {
    insertIdx--;
  }
  lines.splice(insertIdx, 0, ...ideaLines);
  const out = lines.join(newline);
  return out.endsWith(newline) ? out : out + newline;
}

function extractCanonicalRefFromFormattedLine(line: string): string | null {
  const m = REF_TAG_RE.exec(line);
  return m ? normalizeCanonicalDiscussionRef(m[1]) : null;
}

function isSameOriginTodoForIdea(todo: ProjectTodoItem, idea: ProjectIdeaItem): boolean {
  const ideaCanonicalRef = extractCanonicalDiscussionRef(idea);
  if (ideaCanonicalRef) {
    const todoCanonicalRef = extractCanonicalDiscussionRef(todo);
    return Boolean(todoCanonicalRef && todoCanonicalRef === ideaCanonicalRef);
  }
  if (idea.discussionRef) {
    return Boolean(todo.discussionRef && todo.discussionRef.trim() === idea.discussionRef.trim());
  }
  const sameTitle = normalizeMatchText(todo.title) === normalizeMatchText(idea.title);
  if (!sameTitle) return false;
  if (idea.source?.href) {
    return todo.source?.href?.trim() === idea.source.href.trim();
  }
  if (todo.discussionRef || todo.source?.href) return false;
  if (idea.date && todo.date && idea.date !== todo.date) return false;
  return true;
}

export function formatPromotedTodoLine(idea: ProjectIdeaItem, fallbackDate = localDateYmd()): string {
  const parts: string[] = [];
  const prefix = idea.authorKind === "ai" ? "- [待办] [AI 提] " : "- [待办] ";
  parts.push(`${prefix}${idea.title.trim()}`);
  if (idea.source) {
    parts.push(`出处：[${idea.source.label}](${idea.source.href})`);
  }
  const dateStr = idea.date ?? fallbackDate;
  const tagSuffix = idea.tags.length > 0 ? ` ${idea.tags.map((t) => `#${t}`).join(" ")}` : "";
  const refSuffix = idea.discussionRef ? ` [ref:${idea.discussionRef}]` : "";
  parts.push(`${dateStr}${tagSuffix}${refSuffix}`);
  return parts.join(" ｜ ");
}

function removeMatchedIdeaLine(content: string, targetIdea: ProjectIdeaItem): { changed: boolean; nextContent: string } {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const freshIdeas = parseProjectIdeaBox(content, "docs/harness/ideas.md");
  const matched =
    freshIdeas.find((it) => it.rawLine === targetIdea.rawLine) ??
    freshIdeas.find((it) => it.itemId === targetIdea.itemId && normalizeMatchText(it.title) === normalizeMatchText(targetIdea.title));
  if (!matched) return { changed: false, nextContent: content };
  const idx = matched.lineNumber - 1;
  if (idx < 0 || idx >= lines.length) return { changed: false, nextContent: content };
  lines.splice(idx, 1);
  const out = lines.join(newline);
  return { changed: true, nextContent: out.endsWith(newline) || out === "" ? out : out + newline };
}

/**
 * Atomically promote one idea from `docs/harness/ideas.md` into `docs/harness/plan.md` (`## 待办清单`).
 * Strictly writes `plan.md` first, then removes the source line from `ideas.md` with CAS merge against external appends.
 */
export async function promoteIdeaToTodo(
  projectCwd: string,
  req: PromoteProjectIdeaRequest,
  planOptions?: ResolveProjectHarnessPlanOptions,
): Promise<PromoteProjectIdeaResponse> {
  let promoted = false;
  let deduplicated = false;
  let todoLine: string | null = null;

  await withHarnessPlanWriteLock(projectCwd, ({ realProjectRoot }) => {
    const ideasAbs = assertWritableHarnessFile(realProjectRoot, "docs/harness/ideas.md");
    const ideasSnap = readSnapshot(ideasAbs);
    if (!ideasSnap.exists) {
      throw httpError(404, "项目尚无 docs/harness/ideas.md");
    }
    const parsedIdeas = parseProjectIdeaBox(ideasSnap.content, "docs/harness/ideas.md");
    const targetIdea =
      (req.rawLine ? parsedIdeas.find((i) => i.itemId === req.ideaItemId && i.rawLine.trim() === req.rawLine!.trim()) : undefined) ??
      parsedIdeas.find((i) => i.itemId === req.ideaItemId) ??
      (req.rawLine ? parsedIdeas.find((i) => i.rawLine.trim() === req.rawLine!.trim()) : undefined);
    if (!targetIdea) {
      throw httpError(404, "未找到要转待办的想法条目，可能已被移除或内容已变化");
    }

    const formatted = formatPromotedTodoLine(targetIdea);
    // Step 1: Write plan.md first (idempotent if already present with same ref/origin)
    mutateFileWithCas(realProjectRoot, "docs/harness/plan.md", (currentPlan, exists) => {
      const existingTodos = exists ? parseProjectTodoList(currentPlan, "docs/harness/plan.md") : [];
      const existingMatch = existingTodos.find((t) => isSameOriginTodoForIdea(t, targetIdea));
      if (existingMatch) {
        deduplicated = true;
        promoted = false;
        todoLine = existingMatch.rawLine;
        return { changed: false, nextContent: currentPlan };
      }
      deduplicated = false;
      promoted = true;
      todoLine = formatted;
      return {
        changed: true,
        nextContent: insertTodoLinesIntoPlanMarkdown(currentPlan, exists, [formatted]),
      };
    });

    // Step 2: Only after plan.md write succeeded (or already deduplicated), remove the source line from ideas.md
    mutateFileWithCas(realProjectRoot, "docs/harness/ideas.md", (currentIdeas) =>
      removeMatchedIdeaLine(currentIdeas, targetIdea),
    );
  });

  return {
    promoted,
    deduplicated,
    todoLine,
    plan: resolveProjectHarnessPlan(projectCwd, planOptions),
  };
}

export interface SyncRoomConclusionsToHarnessParams {
  discussionRelPath: string;
  exportedAt: string;
  approved: readonly string[];
  pending: readonly string[];
  suggestions: readonly string[];
}

function cleanConclusionLine(raw: string): string {
  const cleaned = raw.replace(DISCUSSION_ITEM_ANCHOR_SUFFIX_RE, "").trim();
  if (!cleaned || /^（暂无.+事项）$/.test(cleaned)) return "";
  return cleaned;
}

/**
 * Sync server-adjudicated room conclusions into `docs/harness/plan.md` & `docs/harness/ideas.md`.
 * - Approved items -> `plan.md` (`## 待办清单`)
 * - Pending / suggestions -> `ideas.md` (`# 想法箱`, tagged `[AI 提]`)
 * - Same-state idempotency & cross-state upgrade (pending/suggest in `ideas.md` -> approved in `plan.md`).
 */
export async function syncRoomConclusionsToProjectHarness(
  projectCwd: string,
  params: SyncRoomConclusionsToHarnessParams,
): Promise<RoomHarnessSyncReceipt> {
  const resolved = resolveRealHarnessDir(projectCwd);
  if (!resolved) {
    return {
      synced: false,
      addedTodos: 0,
      addedIdeas: 0,
      upgradedToTodos: 0,
      skippedDuplicates: 0,
      skippedReason: "harness_absent",
    };
  }

  const dateStr = /^\d{4}-\d{2}-\d{2}/.test(params.exportedAt) ? params.exportedAt.slice(0, 10) : localDateYmd();
  const approvedItems = params.approved
    .map(cleanConclusionLine)
    .filter(Boolean)
    .map((text) => {
      const ref = computeDiscussionItemRef(params.discussionRelPath, text);
      return {
        text,
        ref,
        canonicalRef: normalizeCanonicalDiscussionRef(ref) ?? ref.toLowerCase(),
      };
    });
  const approvedRefs = new Set(approvedItems.map((i) => i.canonicalRef));

  const pendingItems = params.pending
    .map(cleanConclusionLine)
    .filter(Boolean)
    .map((text) => {
      const ref = computeDiscussionItemRef(params.discussionRelPath, text);
      return {
        text,
        ref,
        canonicalRef: normalizeCanonicalDiscussionRef(ref) ?? ref.toLowerCase(),
        channelTag: "来源:讨论组·待拍板",
      };
    })
    .filter((i) => !approvedRefs.has(i.canonicalRef));

  const pendingRefs = new Set(pendingItems.map((i) => i.canonicalRef));
  const suggestionItems = params.suggestions
    .map(cleanConclusionLine)
    .filter(Boolean)
    .map((text) => {
      const ref = computeDiscussionItemRef(params.discussionRelPath, text);
      return {
        text,
        ref,
        canonicalRef: normalizeCanonicalDiscussionRef(ref) ?? ref.toLowerCase(),
        channelTag: "来源:讨论组·仅建议",
      };
    })
    .filter((i) => !approvedRefs.has(i.canonicalRef) && !pendingRefs.has(i.canonicalRef));

  if (approvedItems.length === 0 && pendingItems.length === 0 && suggestionItems.length === 0) {
    return {
      synced: true,
      addedTodos: 0,
      addedIdeas: 0,
      upgradedToTodos: 0,
      skippedDuplicates: 0,
      skippedReason: null,
    };
  }

  let addedTodos = 0;
  let addedIdeas = 0;
  let upgradedToTodos = 0;
  let skippedDuplicates = 0;

  await withHarnessPlanWriteLock(projectCwd, ({ realProjectRoot }) => {
    const planAbs = assertWritableHarnessFile(realProjectRoot, "docs/harness/plan.md");
    const ideasAbs = assertWritableHarnessFile(realProjectRoot, "docs/harness/ideas.md");
    const planSnap = readSnapshot(planAbs);
    const ideasSnap = readSnapshot(ideasAbs);

    const existingTodos = planSnap.exists ? parseProjectTodoList(planSnap.content, "docs/harness/plan.md") : [];
    const existingIdeas = ideasSnap.exists ? parseProjectIdeaBox(ideasSnap.content, "docs/harness/ideas.md") : [];

    const existingTodoRefs = new Set(
      existingTodos.map((t) => extractCanonicalDiscussionRef(t)).filter((v): v is string => Boolean(v)),
    );
    const existingIdeaRefs = new Set(
      existingIdeas.map((i) => extractCanonicalDiscussionRef(i)).filter((v): v is string => Boolean(v)),
    );

    const todoLinesToAppend: string[] = [];
    const ideaRefsToRemove = new Set<string>();
    const seenApproved = new Set<string>();

    for (const item of approvedItems) {
      if (seenApproved.has(item.canonicalRef)) continue;
      seenApproved.add(item.canonicalRef);
      if (existingTodoRefs.has(item.canonicalRef)) {
        skippedDuplicates++;
        if (existingIdeaRefs.has(item.canonicalRef)) {
          ideaRefsToRemove.add(item.canonicalRef);
          upgradedToTodos++;
        }
        continue;
      }
      todoLinesToAppend.push(`- [待办] ${item.text} ｜ 出处：[讨论结论](${item.ref}) ｜ ${dateStr} [ref:${item.ref}]`);
      existingTodoRefs.add(item.canonicalRef);
      addedTodos++;
      if (existingIdeaRefs.has(item.canonicalRef)) {
        ideaRefsToRemove.add(item.canonicalRef);
        upgradedToTodos++;
      }
    }

    const ideaLinesToAppend: string[] = [];
    const seenIdeas = new Set<string>();
    for (const item of [...pendingItems, ...suggestionItems]) {
      if (seenIdeas.has(item.canonicalRef)) continue;
      seenIdeas.add(item.canonicalRef);
      if (existingTodoRefs.has(item.canonicalRef) || existingIdeaRefs.has(item.canonicalRef)) {
        skippedDuplicates++;
        continue;
      }
      ideaLinesToAppend.push(
        `- [${dateStr}] [AI 提] [${item.channelTag}] ${item.text} ｜ 出处：[讨论结论](${item.ref}) [ref:${item.ref}]`,
      );
      existingIdeaRefs.add(item.canonicalRef);
      addedIdeas++;
    }

    // Step 1: Write plan.md FIRST so upgrades never lose an item on crash
    if (todoLinesToAppend.length > 0) {
      mutateFileWithCas(realProjectRoot, "docs/harness/plan.md", (currentPlan, exists) => {
        const currentTodos = exists ? parseProjectTodoList(currentPlan, "docs/harness/plan.md") : [];
        const currentRefs = new Set(
          currentTodos.map((t) => extractCanonicalDiscussionRef(t)).filter((v): v is string => Boolean(v)),
        );
        const filtered = todoLinesToAppend.filter((line) => {
          const ref = extractCanonicalRefFromFormattedLine(line);
          return !ref || !currentRefs.has(ref);
        });
        if (filtered.length === 0) return { changed: false, nextContent: currentPlan };
        return {
          changed: true,
          nextContent: insertTodoLinesIntoPlanMarkdown(currentPlan, exists, filtered),
        };
      });
    }

    // Step 2: Update ideas.md (remove upgraded lines + append new pending/suggestion lines) with CAS merge
    if (ideaRefsToRemove.size > 0 || ideaLinesToAppend.length > 0) {
      mutateFileWithCas(realProjectRoot, "docs/harness/ideas.md", (currentIdeas, exists) => {
        const newline = currentIdeas.includes("\r\n") ? "\r\n" : "\n";
        let working = currentIdeas;
        let changed = false;

        if (exists && ideaRefsToRemove.size > 0) {
          const parsed = parseProjectIdeaBox(working, "docs/harness/ideas.md");
          const linesToRemove = new Set(
            parsed
              .filter((it) => {
                const ref = extractCanonicalDiscussionRef(it);
                return Boolean(ref && ideaRefsToRemove.has(ref));
              })
              .map((it) => it.lineNumber - 1),
          );
          if (linesToRemove.size > 0) {
            const kept = working.split(/\r?\n/).filter((_, idx) => !linesToRemove.has(idx));
            working = kept.join(newline);
            if (working && !working.endsWith(newline)) working += newline;
            changed = true;
          }
        }

        if (ideaLinesToAppend.length > 0) {
          const currentParsed = working ? parseProjectIdeaBox(working, "docs/harness/ideas.md") : [];
          const currentRefs = new Set(
            currentParsed.map((it) => extractCanonicalDiscussionRef(it)).filter((v): v is string => Boolean(v)),
          );
          const filtered = ideaLinesToAppend.filter((line) => {
            const ref = extractCanonicalRefFromFormattedLine(line);
            return !ref || !currentRefs.has(ref);
          });
          if (filtered.length > 0) {
            working = appendIdeaLinesToIdeaBoxMarkdown(working, Boolean(working.trim()), filtered);
            changed = true;
          }
        }

        return { changed, nextContent: working };
      });
    }
  });

  return {
    synced: true,
    addedTodos,
    addedIdeas,
    upgradedToTodos,
    skippedDuplicates,
    skippedReason: null,
  };
}

export async function appendGatedAiIdeaToHarness(projectCwd: string, formattedLine: string): Promise<boolean> {
  const datePrefix = /^- \[\d{4}-\d{2}-\d{2}\] /;
  if (!datePrefix.test(formattedLine) || !formattedLine.replace(datePrefix, "").startsWith(AI_HIGH_BAR_IDEA_TAG + " ") ||
      /[\r\n\u2028\u2029]/.test(formattedLine) || !/ \[score:\d+(?:\.\d+)?\]$/.test(formattedLine)) {
    throw httpError(400, "AI 高权提案须为带来源和分数标记的单行");
  }
  const key = (line: string) => normalizeMatchText(line.trim().replace(datePrefix, "").replace(/ \[score:[\d.]+\]$/, ""));
  const target = key(formattedLine);
  return withHarnessPlanWriteLock(projectCwd, ({ realProjectRoot }) =>
    mutateFileWithCas(realProjectRoot, "docs/harness/ideas.md", (current, exists) => {
      let found = false;
      iterateNonFencedLines(current, line => {
        if (key(line) === target) {
          found = true;
          return false;
        }
      });
      return found ? { changed: false, nextContent: current } :
        { changed: true, nextContent: appendIdeaLinesToIdeaBoxMarkdown(current, exists, [formattedLine]) };
    }));
}
