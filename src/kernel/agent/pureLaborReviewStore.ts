import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { httpError } from "../db";
import { cleanupOrphanPureLaborContainers as reapContainers, stopIsolatedCodex } from "./pureLaborIsolation";
import { createPureLaborWorkspace, openPureLaborWorkspace, type PureLaborReview } from "./pureLaborWorkspace";

const workspaceRecord = z.strictObject({
  version: z.literal(1),
  workspace: z.strictObject({
    folder: z.string(), projectDir: z.string(), repo: z.string(), head: z.string(), repoIdentity: z.string(),
    excludedPrefixes: z.array(z.string()).optional(),
  }),
  containerName: z.string().regex(/^syn-pure-labor-[a-f0-9-]{36}$/),
  phase: z.enum(["stopped", "may_be_running"]),
  engineId: z.string().regex(/^[a-zA-Z0-9:_-]{1,128}$/).optional(),
  archivedFrozen: z.boolean().optional(),
});
type WorkspaceRecord = z.infer<typeof workspaceRecord>;
type Workspace = ReturnType<typeof openPureLaborWorkspace>;
type PendingReview = {
  workspace: Workspace;
  record: WorkspaceRecord;
  stop?: () => Promise<void>;
  review?: { id: string; canApply: boolean };
  inUse: boolean;
  finishing?: boolean;
};
const cached = new Map<string, PendingReview>();
const starting = new Set<string>();
const deleting = new Set<string>();
const archivedFrozenFiles = new Set<string>();
const runtime = (dir: string) => path.resolve(dir, "runtime", "labor");
const reviewFile = (dir: string, threadId: string) =>
  path.join(runtime(dir), createHash("sha256").update(threadId).digest("hex") + ".json");

function saveRecord(file: string, record: WorkspaceRecord, create = false) {
  if (create) {
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    return;
  }
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readPending(file: string): PendingReview | undefined {
  const current = cached.get(file);
  if (current) return current;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 8192) throw httpError(409, "苦力工作副本登记无效，保留现场");
  const record = workspaceRecord.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  const pending = { workspace: openPureLaborWorkspace(path.dirname(file), record.workspace), record, inUse: false };
  cached.set(file, pending);
  return pending;
}

function setPhase(file: string, entry: PendingReview, phase: WorkspaceRecord["phase"], engineId = entry.record.engineId) {
  const archivedFrozen = archivedFrozenFiles.has(file) ? true : entry.record.archivedFrozen;
  if (
    entry.record.phase === phase &&
    entry.record.engineId === engineId &&
    entry.record.archivedFrozen === archivedFrozen
  ) return;
  const record: WorkspaceRecord = {
    ...entry.record,
    phase,
    ...(engineId !== undefined ? { engineId } : {}),
    ...(archivedFrozen ? { archivedFrozen: true } : {}),
  };
  saveRecord(file, record);
  entry.record = record;
}

function removePending(file: string, entry: PendingReview) {
  entry.workspace.close();
  fs.rmSync(file, { force: true });
  cached.delete(file);
  archivedFrozenFiles.delete(file);
}

/**
 * Mark pure-labor workspace(s) as frozen while owning thread/project is archived,
 * preventing `workerStopped` / `cleanupOrphanPureLaborContainers` from dropping clean copies.
 */
export function setPureLaborWorkspaceArchived(
  dir: string,
  threadIds: readonly string[],
  archived: boolean,
): void {
  for (const threadId of new Set(threadIds)) {
    if (!threadId) continue;
    const file = reviewFile(dir, threadId);
    if (archived) {
      archivedFrozenFiles.add(file);
    } else {
      archivedFrozenFiles.delete(file);
    }
    try {
      const entry = readPending(file);
      if (!entry) continue;
      const nextFrozen = archived ? true : undefined;
      if (entry.record.archivedFrozen === nextFrozen) continue;
      const nextRecord: WorkspaceRecord = archived
        ? { ...entry.record, archivedFrozen: true }
        : (() => {
            const { archivedFrozen: _removed, ...rest } = entry.record;
            return rest;
          })();
      saveRecord(file, nextRecord);
      entry.record = nextRecord;
    } catch (error) {
      console.warn(`[pure-labor] 更新归档冻结标记失败 (archived=${archived}):`, threadId, error);
    }
  }
}

function isArchivedFrozen(file: string, entry: PendingReview): boolean {
  return archivedFrozenFiles.has(file) || entry.record.archivedFrozen === true;
}

async function dropEmpty(file: string, entry: PendingReview) {
  if (isArchivedFrozen(file, entry)) return false;
  if (entry.inUse || entry.finishing || entry.record.phase !== "stopped") return false;
  entry.finishing = true;
  try {
    if (!await entry.workspace.isEmpty()) return false;
    if (isArchivedFrozen(file, entry)) return false;
    removePending(file, entry);
    return true;
  } catch {
    // Unreadable or unsafe work still needs explicit handling.
    return false;
  } finally {
    entry.finishing = false;
  }
}

export async function cleanupOrphanPureLaborContainers(dir: string) {
  try {
    const root = runtime(dir);
    const pending = new Map<string, PendingReview>();
    const reservations = new Map<string, string>();
    if (fs.existsSync(root)) for (const name of await fs.promises.readdir(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(root, name);
      try {
        const entry = readPending(file);
        if (!entry || entry.inUse || starting.has(file)) continue;
        pending.set(file, entry);
        if (entry.record.phase === "may_be_running" && entry.record.engineId)
          reservations.set(entry.record.containerName, entry.record.engineId);
      } catch { continue; }
    }
    const stopped = await reapContainers(dir, reservations);
    for (const [file, entry] of pending) {
      if (cached.get(file) !== entry || entry.inUse || entry.finishing || starting.has(file)) continue;
      if (stopped.has(entry.record.containerName)) setPhase(file, entry, "stopped");
      await dropEmpty(file, entry);
    }
  } catch (error) {
    console.warn("[pure-labor] 启动回收未完成，保留工作副本", error);
  }
}

export function hasPureLaborWorkspace(dir: string, threadId: string): boolean {
  return fs.existsSync(reviewFile(dir, threadId));
}

export async function reservePureLaborWorkspace(dir: string, threadId: string, cwd: string, stop: () => Promise<void>, kbDir?: string | null) {
  const file = reviewFile(dir, threadId);
  if (deleting.has(file)) throw httpError(409, "对话正在删除，不能创建苦力工作副本");
  if (starting.has(file)) throw httpError(409, "此对话的苦力工作副本正在准备");
  starting.add(file);
  try {
    const pending = readPending(file);
    if (pending && !await dropEmpty(file, pending)) throw httpError(409, "请先审阅并处理上一份苦力工作副本");
    const root = runtime(dir);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const files = fs.readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    const reserved = [...starting].filter(key => path.dirname(key) === root).length;
    // Reviews persist after the container stops. Only reservations and live or
    // unconfirmed workers consume runtime capacity.
    let occupied = reserved;
    for (const name of files) {
      const existing = path.join(root, name);
      if (starting.has(existing)) continue;
      try {
        const entry = readPending(existing);
        if (entry?.inUse || entry?.record.phase === "may_be_running") occupied++;
      } catch {
        occupied++;
      }
    }
    if (occupied > 32) throw httpError(409, "苦力容器运行槽已满，请稍后重试");
    const workspace = await createPureLaborWorkspace(cwd, root, kbDir);
    const record: WorkspaceRecord = {
      version: 1, workspace: workspace.reference, containerName: "syn-pure-labor-" + randomUUID(), phase: "stopped",
      ...(archivedFrozenFiles.has(file) ? { archivedFrozen: true } : {}),
    };
    try {
      saveRecord(file, record, true);
    } catch (error) {
      workspace.close();
      throw error;
    }
    const entry: PendingReview = { workspace, record, stop, inUse: true };
    cached.set(file, entry);
    return {
      dir: workspace.dir,
      coversKnowledgeBase: workspace.coversKnowledgeBase,
      containerName: record.containerName,
      beforeCreate: (engineId: string) => setPhase(file, entry, "may_be_running", engineId),
      async workerStopped() {
        setPhase(file, entry, "stopped");
        entry.inUse = false;
        entry.stop = undefined;
        if (!entry.finishing && cached.get(file) === entry) await dropEmpty(file, entry);
      },
      async startFailed() {
        entry.inUse = false;
        entry.stop = undefined;
        if (cached.get(file) === entry) await dropEmpty(file, entry);
      },
    };
  } finally {
    starting.delete(file);
  }
}

async function sealWorkspace(file: string, entry: PendingReview) {
  if (entry.stop) await entry.stop();
  else if (entry.record.phase !== "stopped") {
    if (!entry.record.engineId) throw httpError(503, "无法核实苦力 Codex 原 Docker 宿主，已保留工作副本");
    await stopIsolatedCodex(entry.record.containerName, entry.record.engineId);
  }
  if (entry.inUse) throw httpError(409, "仍无法确认苦力 Codex 工作副本已停止");
  setPhase(file, entry, "stopped");
}

/** Hold the same reservation gate until the owning threads are deleted. */
export async function guardPureLaborWorkspaceDeletion(dir: string, threadIds: readonly string[], isBusy: (threadId: string) => boolean) {
  const files = [...new Set(threadIds)].map(threadId => ({ threadId, file: reviewFile(dir, threadId) }));
  const blocked = () => httpError(409, "此对话有待处理的苦力工作副本，请先审阅并应用或丢弃副本");
  if (files.some(({ file }) => starting.has(file) || deleting.has(file))) throw blocked();
  for (const { file } of files) deleting.add(file);
  const release = () => { for (const { file } of files) deleting.delete(file); };
  try {
    for (const { threadId, file } of files) {
      const entry = readPending(file);
      if (!entry) continue;
      if (entry.finishing || (entry.inUse && isBusy(threadId))) throw blocked();
      entry.finishing = true;
      try {
        await sealWorkspace(file, entry);
        if (!await entry.workspace.isEmpty()) throw blocked();
        removePending(file, entry);
      } finally {
        entry.finishing = false;
      }
    }
    return release;
  } catch {
    release();
    throw blocked();
  }
}

type WorkspaceReviewPreview = PureLaborReview & { blockedReason?: string };

export async function closeAndReviewPureLaborWorkspace(dir: string, threadId: string): Promise<WorkspaceReviewPreview | null> {
  const file = reviewFile(dir, threadId);
  const pending = readPending(file);
  if (!pending) return null;
  if (pending.finishing) throw httpError(409, "苦力工作副本操作正在执行");
  pending.finishing = true;
  try {
    pending.review = undefined;
    await sealWorkspace(file, pending);
    let review: PureLaborReview;
    try {
      review = await pending.workspace.review();
    } catch {
      // The worker is stopped. Issue a discard-only confirmation without
      // exposing paths or contents from an unsafe or unreadable workspace.
      const id = randomBytes(32).toString("hex");
      pending.review = { id, canApply: false };
      return { id, patch: "", blockedReason: "无法安全审阅此副本。你可以保留现场，或确认丢弃这份副本。" };
    }
    if (!review.patch) removePending(file, pending);
    else pending.review = { id: review.id, canApply: true };
    return review;
  } finally {
    pending.finishing = false;
  }
}

export async function finishPureLaborReview(dir: string, threadId: string, action: "apply" | "discard", id?: string, expectedCwd?: string) {
  const file = reviewFile(dir, threadId);
  const pending = readPending(file);
  if (!pending) throw httpError(404, "此对话没有苦力工作副本");
  if (pending.finishing) throw httpError(409, "苦力工作副本操作正在执行");
  pending.finishing = true;
  try {
    const review = pending.review;
    if (!review || review.id !== id || pending.inUse || pending.record.phase !== "stopped")
      throw httpError(409, "审核凭证与当前工作副本不匹配，请重新审阅");
    if (action === "apply") {
      if (!review.canApply) throw httpError(409, "应用改动前需要完成安全审阅");
      await pending.workspace.apply(review.id, expectedCwd);
    }
    removePending(file, pending);
    return { ok: true };
  } finally {
    pending.finishing = false;
  }
}
