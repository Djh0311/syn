import fs from "node:fs";
import path from "node:path";
import { httpError } from "./db";
import { inside, isManagedAttachmentPath } from "./filePreview";
import { effectiveThreadCwd } from "./gitWorktree";
import type { KernelContext } from "./modules/context";
import { isWslPathNegativelyCached } from "./nodeFileLocator";
import { FILE_ERROR_CODES } from "../shared/fileLinkProtocol";

function realFilesDirectory(dir: string, worktree = false, allowNegativelyCachedRaw = false): string {
  if (isWslPathNegativelyCached(dir)) {
    if (allowNegativelyCachedRaw) return dir;
    throw Object.assign(
      httpError(worktree ? 409 : 404, worktree ? "原工作副本目录已不存在，请恢复工作副本后重试" : "项目目录已不存在"),
      { code: worktree ? FILE_ERROR_CODES.WORKTREE_UNAVAILABLE : FILE_ERROR_CODES.NOT_FOUND },
    );
  }
  try {
    const real = fs.realpathSync(dir);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  throw Object.assign(httpError(worktree ? 409 : 404, worktree ? "原工作副本目录已不存在，请恢复工作副本后重试" : "项目目录已不存在"), {
    code: worktree ? FILE_ERROR_CODES.WORKTREE_UNAVAILABLE : FILE_ERROR_CODES.NOT_FOUND,
  });
}

/** For reads only. Uploads, terminals and turns must still belong to the current owner. */
export function filesRoot(
  ctx: KernelContext,
  projectId: string,
  threadId: string | null,
  relPath?: string | null,
  opts?: { allowNegativelyCachedRaw?: boolean },
): string {
  const allowNegativelyCachedRaw = Boolean(opts?.allowNegativelyCachedRaw);
  const { cwd } = ctx.db.project(projectId);
  if (!threadId) return realFilesDirectory(cwd, false, allowNegativelyCachedRaw);
  if (ctx.db.thread(threadId).projectId !== projectId) throw httpError(400, "对话不属于此项目");

  const threads = ctx.engine.meta.requireReadable().threads;
  const source = threads[threadId]?.worktree;
  if (!source) return realFilesDirectory(cwd, false, allowNegativelyCachedRaw);
  let wt = source;
  if (wt.status === "handed_off") {
    const missing = () => httpError(409, "找不到原工作副本的接手对话，无法确认文件来源");
    const visited = new Set([threadId]);
    while (wt.status === "handed_off") {
      const id: string | undefined = wt.handedOffTo;
      const next = id && threads[id]?.worktree;
      if (!next && wt.discardedAt) throw httpError(409, "原工作副本已丢弃");
      if (!next && wt.mergeCommit && wt.mergedAt) return realFilesDirectory(cwd, false, allowNegativelyCachedRaw);
      if (!id || visited.has(id) || !next || next.path !== wt.path || next.branch !== wt.branch ||
          (next.subdir ?? "") !== (wt.subdir ?? "")) throw missing();
      try {
        if (ctx.db.thread(id).projectId !== projectId) throw missing();
      } catch (e) {
        if ((e as {status?: number}).status === 404) throw missing();
        throw e;
      }
      visited.add(id);
      wt = next;
    }
    if (wt.status !== "active" && wt.status !== "merged") throw httpError(409, "原工作副本已丢弃");
  }

  // Older merges can leave an ignored original only in a pending worktree.
  // Read it there until cleanup verifies its copy. Project files follow main.
  if (wt.status === "merged" && (wt.cleanupStatus === "pending" || wt.cleanupStatus === "failed") &&
      relPath && (relPath === ".syn/attachments" || isManagedAttachmentPath(relPath))) {
    const root = path.resolve(wt.path, wt.subdir ?? "");
    if (!inside(wt.path, root)) throw httpError(409, "工作副本子目录无效");
    if (!isWslPathNegativelyCached(root) && !isWslPathNegativelyCached(wt.path) && fs.existsSync(path.join(root, relPath))) {
      const real = realFilesDirectory(root, true, allowNegativelyCachedRaw);
      if (!inside(realFilesDirectory(wt.path, true, allowNegativelyCachedRaw), real)) throw httpError(409, "工作副本子目录无效");
      return real;
    }
  }
  if (wt.status === "active") {
    const activeTarget = path.resolve(wt.path, wt.subdir ?? "");
    if (!inside(wt.path, activeTarget)) throw httpError(409, "工作副本子目录无效");
    if (isWslPathNegativelyCached(wt.path) || isWslPathNegativelyCached(activeTarget)) {
      if (allowNegativelyCachedRaw) return activeTarget;
      throw Object.assign(httpError(409, "原工作副本目录已不存在，请恢复工作副本后重试"), {
        code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE,
      });
    }
  }
  const real = realFilesDirectory(effectiveThreadCwd(cwd, wt), wt.status === "active", allowNegativelyCachedRaw);
  if (wt.status === "active" && !inside(realFilesDirectory(wt.path, true, allowNegativelyCachedRaw), real)) throw httpError(409, "工作副本子目录无效");
  return real;
}

