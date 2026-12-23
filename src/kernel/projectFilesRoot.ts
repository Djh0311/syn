import fs from "node:fs";
import path from "node:path";
import { httpError } from "./db";
import { inside, isManagedAttachmentPath } from "./filePreview";
import { effectiveThreadCwd } from "./gitWorktree";
import type { KernelContext } from "./modules/context";
import { FILE_ERROR_CODES } from "../shared/fileLinkProtocol";

function realFilesDirectory(dir: string, worktree = false): string {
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
export function filesRoot(ctx: KernelContext, projectId: string, threadId: string | null, relPath?: string | null): string {
  const { cwd } = ctx.db.project(projectId);
  if (!threadId) return realFilesDirectory(cwd);
  if (ctx.db.thread(threadId).projectId !== projectId) throw httpError(400, "对话不属于此项目");

  const threads = ctx.engine.meta.requireReadable().threads;
  const source = threads[threadId]?.worktree;
  if (!source) return realFilesDirectory(cwd);
  let wt = source;
  if (wt.status === "handed_off") {
    const missing = () => httpError(409, "找不到原工作副本的接手对话，无法确认文件来源");
    const visited = new Set([threadId]);
    while (wt.status === "handed_off") {
      const id: string | undefined = wt.handedOffTo;
      const next = id && threads[id]?.worktree;
      if (!next && wt.discardedAt) throw httpError(409, "原工作副本已丢弃");
      if (!next && wt.mergeCommit && wt.mergedAt) return realFilesDirectory(cwd);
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
    if (fs.existsSync(path.join(root, relPath))) {
      const real = realFilesDirectory(root, true);
      if (!inside(realFilesDirectory(wt.path, true), real)) throw httpError(409, "工作副本子目录无效");
      return real;
    }
  }
  const real = realFilesDirectory(effectiveThreadCwd(cwd, wt), wt.status === "active");
  if (wt.status === "active" && !inside(realFilesDirectory(wt.path, true), real)) throw httpError(409, "工作副本子目录无效");
  return real;
}

