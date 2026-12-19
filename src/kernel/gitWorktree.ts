import type { ConversationMeta } from "./conversationMeta";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { WorktreeMeta } from "../shared/protocol";
import { redactSecrets } from "../shared/redaction";
import { httpError } from "./db";
import { inside, isManagedAttachmentPath, readProjectFile, writeVerifiedAttachmentFile } from "./filePreview";

const runGit = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  try {
    return (await runGit("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd, encoding: "utf8", timeout: 30000, maxBuffer: 512 * 1024 * 1024,
      env: {...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS:"0"},
    })).stdout.replace(/\n$/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS" || (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw httpError(413, "Git 输出超过 512 MiB，操作已停止，请先缩小改动范围");
    const rawStderr = (error as { stderr?: string | Buffer }).stderr;
    const detail = rawStderr ? redactSecrets(String(rawStderr)).trim().slice(0, 300) : "";
    throw httpError(409, "Git 操作失败：" + args[0] + (detail ? ` (${detail})` : ""));
  }
}
async function maybe(cwd: string, ...args: string[]) { try { return await git(cwd, ...args); } catch { return ""; } }
export function effectiveThreadCwd(cwd: string, wt?: WorktreeMeta) {
  if (wt?.status === "handed_off") throw httpError(409,"工作副本已交给子对话，请在子对话中继续");
  if (wt?.status !== "active") return cwd;
  if (!fs.statSync(wt.path, {throwIfNoEntry:false})?.isDirectory())
    throw httpError(409, "工作副本目录已不存在，请先处理工作副本，不能退回主仓");
  const target = path.resolve(wt.path, wt.subdir ?? "");
  const relative = path.relative(wt.path,target);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw httpError(409,"工作副本子目录无效");
  if (!fs.statSync(target,{throwIfNoEntry:false})?.isDirectory()) throw httpError(409,"工作副本项目目录已不存在，不能退回主仓");
  return target;
}
export async function projectGitInfo(cwd: string) {
  const isGitRepo = await maybe(cwd, "rev-parse", "--is-inside-work-tree") === "true";
  const branch = isGitRepo ? await maybe(cwd, "symbolic-ref", "--short", "HEAD") : "";
  const headCommit = isGitRepo ? await maybe(cwd, "rev-parse", "--verify", "HEAD") : "";
  return {isGitRepo, branch, headCommit, isDirty:isGitRepo && !!await git(cwd,"status","--porcelain","--untracked-files=all"),
    worktreeAllowed:isGitRepo && !!headCommit && !!branch,
    reason:!isGitRepo ? "不是 Git 仓库" : !headCommit ? "仓库至少需要一次 commit" : !branch ? "请先切换到本地分支" : undefined};
}
export async function createWorktree(dir: string, cwd: string, projectId: string, threadId: string, base?: string): Promise<WorktreeMeta> {
  const info = await projectGitInfo(cwd);
  if (!info.worktreeAllowed) throw httpError(400, info.reason ?? "不能创建工作副本");
  const baseBranch = base ?? info.branch;
  await git(cwd, "check-ref-format", "--branch", baseBranch);
  const baseCommit = await git(cwd,"rev-parse","--verify","refs/heads/" + baseBranch);
  let branch = "syn/wt-" + threadId.slice(0,8);
  if (await maybe(cwd,"rev-parse","--verify","refs/heads/"+branch)) branch += "-" + randomUUID().slice(0,6);
  const dest = path.join(dir,"modules/conversations/worktrees",projectId,threadId);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  const subdir = await git(cwd,"rev-parse","--show-prefix");
  await git(cwd,"worktree","add","-b",branch,dest,baseCommit);
  return {path:dest,branch,baseBranch,baseCommit,subdir,cleanupStatus:"none",status:"active",createdAt:new Date().toISOString()};
}
async function branchCommit(cwd: string, branch: string) {
  const ref = "refs/heads/" + branch;
  // Enumeration must succeed even when a branch was intentionally removed after merge.
  const refs = (await git(cwd,"for-each-ref","--format=%(refname)",ref)).split("\n");
  return refs.includes(ref) ? await git(cwd,"rev-parse","--verify",ref + "^{commit}") : undefined;
}
async function mergeHead(cwd: string) {
  const file = path.resolve(cwd,await git(cwd,"rev-parse","--git-path","MERGE_HEAD"));
  return fs.existsSync(file) ? await git(cwd,"rev-parse","--verify","MERGE_HEAD") : undefined;
}
function worktreeSubdirPrefix(wt: Pick<WorktreeMeta, "subdir">) {
  const normalized = (wt.subdir ?? "").replace(/\\/g, "/");
  return normalized && !normalized.endsWith("/") ? `${normalized}/` : normalized;
}
async function changedPaths(cwd: string) {
  const rows = (await git(cwd,"status","--porcelain","-z","--untracked-files=all")).split("\0");
  const paths: string[] = [];
  for (let i=0;i<rows.length;i++) {
    const row=rows[i]; if (!row) continue;
    paths.push(row.slice(3));
    if (/R|C/.test(row.slice(0,2)) && rows[i+1]) paths.push(rows[++i]);
  }
  return paths;
}
async function nonAttachmentDirtyPaths(cwd: string, subdir = "") {
  const prefix = worktreeSubdirPrefix({ subdir });
  const rows = (await git(cwd,"status","--porcelain","-z","--untracked-files=all")).split("\0");
  const paths: string[] = [];
  for (let i=0;i<rows.length;i++) {
    const row=rows[i]; if (!row) continue;
    const code = row.slice(0,2);
    const file = row.slice(3);
    const rel = !prefix ? file : file.startsWith(prefix) ? file.slice(prefix.length) : "";
    if (!(code === "??" && rel && isManagedAttachmentPath(rel))) paths.push(file);
    if (/R|C/.test(code) && rows[i+1]) paths.push(rows[++i]);
  }
  return paths;
}
export async function worktreeStatus(cwd: string, wt: WorktreeMeta) {
  const exists = fs.existsSync(wt.path);
  if (!exists && (!fs.existsSync(cwd) || (await maybe(cwd, "rev-parse", "--is-inside-work-tree")) !== "true")) {
    return {
      ...wt,
      exists: false,
      branchMissing: true,
      dirtyFiles: [] as string[],
      aheadCount: 0,
      hasUnmergedChanges: false,
      conflictInProgress: false,
      conflictFiles: [] as string[],
    };
  }
  const dirtyFiles = exists ? await nonAttachmentDirtyPaths(wt.path, wt.subdir ?? "") : [];
  const branch = await branchCommit(cwd, wt.branch);
  const branchMissing = !branch;
  if (branchMissing && !exists && wt.status === "active") {
    return {
      ...wt,
      exists: false,
      branchMissing: true,
      dirtyFiles: [] as string[],
      aheadCount: 0,
      hasUnmergedChanges: false,
      conflictInProgress: false,
      conflictFiles: [] as string[],
    };
  }
  if (branchMissing && wt.status === "active") throw httpError(409, "工作副本分支无法读取，已保留现场");
  let aheadCount = 0;
  if (branch) {
    const base =
      (await maybe(cwd, "rev-parse", "--verify", "refs/heads/" + wt.baseBranch + "^{commit}")) ||
      (await maybe(cwd, "rev-parse", "--verify", wt.baseCommit + "^{commit}"));
    if (!base) throw httpError(409, "无法解析工作副本基础提交");
    aheadCount = Number(await git(cwd, "rev-list", "--count", base + ".." + branch));
  }
  const conflictInProgress = !!branch && (await mergeHead(cwd)) === branch;
  const conflictFiles = conflictInProgress
    ? (await git(cwd, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean)
    : [];
  return {
    ...wt,
    exists,
    ...(branchMissing ? { branchMissing: true } : {}),
    dirtyFiles,
    aheadCount,
    hasUnmergedChanges: !!dirtyFiles.length || aheadCount > 0,
    conflictInProgress,
    conflictFiles,
  };
}
export async function discardWorktree(cwd: string, wt: WorktreeMeta) {
  if (wt.status !== "active") throw httpError(409, "工作副本已结束");
  if (!fs.existsSync(wt.path)) {
    if (!fs.existsSync(cwd) || (await maybe(cwd, "rev-parse", "--is-inside-work-tree")) !== "true") {
      return;
    }
    if (!(await branchCommit(cwd, wt.branch))) {
      await maybe(cwd, "worktree", "prune");
      return;
    }
  }
  await removeOwned(cwd, wt, true);
}
// Keep Syn's new untracked chat attachments local in the main project without
// committing them into Git (whether or not the project ignores .syn/attachments).
async function untrackedManagedAttachments(wt: WorktreeMeta, onlyUnignored = false) {
  const source = path.resolve(wt.path, wt.subdir ?? "");
  const folder = ".syn/attachments";
  if (!inside(wt.path, source)) throw httpError(409, "工作副本子目录无效");
  if (!fs.lstatSync(path.join(source, ".syn"), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(path.join(source, folder), { throwIfNoEntry: false })?.isDirectory()) return [];
  if (!inside(fs.realpathSync(wt.path), fs.realpathSync(source))) throw httpError(409, "工作副本子目录无效");
  const args = onlyUnignored
    ? ["ls-files", "--others", "--exclude-standard", "-z", "--", folder]
    : ["ls-files", "--others", "-z", "--", folder];
  const files = await git(source, ...args);
  return files.split("\0").filter(isManagedAttachmentPath);
}

async function keepLocalAttachments(cwd: string, wt: WorktreeMeta) {
  const source = path.resolve(wt.path, wt.subdir ?? "");
  const rels = await untrackedManagedAttachments(wt);
  for (const rel of rels) {
    const name = path.basename(rel);
    const { bytes, preview } = readProjectFile(source, "", rel, true);
    if (preview.absPath !== path.join(fs.realpathSync(source), rel) || bytes.length !== preview.sizeBytes)
      throw httpError(409, `附件来源已变化：${name}`);
    if (!fs.lstatSync(path.join(cwd, rel), { throwIfNoEntry: false })) {
      writeVerifiedAttachmentFile(cwd, name, bytes);
    }
    const copy = readProjectFile(cwd, "", rel, true);
    if (copy.preview.absPath !== path.join(fs.realpathSync(cwd), rel) || !bytes.equals(copy.bytes))
      throw httpError(409, `主项目有同名但内容不同的附件：${name}`);
  }
  return rels;
}

export async function mergeWorktree(cwd: string, wt: WorktreeMeta, remove = true) {
  effectiveThreadCwd(cwd,wt);
  const state = await worktreeStatus(cwd,wt);
  if (wt.status !== "active") throw httpError(409,"工作副本已结束");
  if (await git(cwd,"symbolic-ref","--short","HEAD") !== wt.baseBranch || await mergeHead(cwd) || (await nonAttachmentDirtyPaths(cwd, wt.subdir ?? "")).length > 0)
    throw httpError(409,"请确保主仓在基础分支、没有未提交改动或未结束的合并");
  const currentBranch = await maybe(wt.path,"symbolic-ref","--short","HEAD") || "detached HEAD";
  if (currentBranch !== wt.branch) throw httpError(409,"工作副本当前为 " + currentBranch + "，应为 " + wt.branch + "，请先切回原分支");
  const incoming = new Set([...state.dirtyFiles,...(await git(cwd,"diff","--name-only","-z","--diff-filter=AC",wt.baseBranch+"..."+wt.branch)).split("\0")]);
  const ignored = (await git(cwd,"ls-files","--others","--ignored","--exclude-standard","-z")).split("\0").filter(Boolean);
  if (ignored.some(name=>incoming.has(name))) throw httpError(409,"主仓存在同名的被忽略文件，请先移走该文件再合并");
  const identity = ["-c","user.name="+(await maybe(cwd,"config","user.name") || "Syn Worktree"),
    "-c","user.email="+(await maybe(cwd,"config","user.email") || "syn-worktree@local")];
  if (state.dirtyFiles.length) {
    const prefix = worktreeSubdirPrefix(wt);
    const excludeSpecs = (await untrackedManagedAttachments(wt, true)).map((rel) => `:(exclude,literal)${prefix}${rel}`);
    await git(wt.path,"add","-A","--",".",...excludeSpecs);
    if (await git(wt.path,"diff","--cached","--name-only")) {
      await git(wt.path,...identity,"commit","-m","Syn: save worktree changes");
    }
  }
  const mergedBranchCommit = await git(cwd,"rev-parse","--verify","refs/heads/"+wt.branch+"^{commit}");
  try { await git(cwd,...identity,"merge","--no-ff","--no-edit","--no-overwrite-ignore",wt.branch); }
  catch (e) {
    const state = await worktreeStatus(cwd,wt);
    if (state.conflictInProgress) return {ok:false as const,conflicted:true,conflictFiles:state.conflictFiles,message:"本机合并冲突，请处理或中止"};
    throw e;
  }
  const mergeCommit = await git(cwd,"rev-parse","HEAD");
  const merged = {...wt, status:"merged" as const, mergedAt:new Date().toISOString(), mergeCommit,
    mergedBranchCommit, cleanupStatus:"pending" as const};
  if (remove) return {ok:true as const, ...merged, ...await cleanupWorktree(cwd,merged)};
  try {
    await keepLocalAttachments(cwd, merged);
    return {ok:true as const, ...merged};
  } catch (err) {
    const cleanupError = `聊天附件未保存到主项目，已保留工作副本：${(err as Error).message}`;
    return {ok:true as const, ...merged, cleanupStatus:"failed" as const, cleanupError};
  }
}
export async function abortWorktreeMerge(cwd: string, wt: WorktreeMeta) {
  const head = await mergeHead(cwd);
  if (head) {
    if (head !== await branchCommit(cwd,wt.branch)) throw httpError(409,"当前冲突不属于此对话");
    await git(cwd,"merge","--abort");
  }
  return {ok:true};
}

// Bind confirmation to content, not merely file names or commit counts.
export async function worktreeFingerprint(cwd: string, wt: WorktreeMeta) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(await worktreeStatus(cwd,wt)));
  hash.update(await branchCommit(cwd,wt.branch) ?? "");
  if (fs.existsSync(wt.path)) {
    hash.update(await git(wt.path,"diff","--binary","HEAD"));
    hash.update(await git(wt.path,"diff","--binary","--cached"));
    for (const name of (await git(wt.path,"ls-files","--others","--exclude-standard","-z")).split("\0").filter(Boolean)) {
      const file = path.join(wt.path,name);
      hash.update(name);
      if (fs.lstatSync(file).isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else {
        const fd = fs.openSync(file,"r"), buffer = Buffer.allocUnsafe(256 * 1024);
        try { let size: number; while ((size=fs.readSync(fd,buffer,0,buffer.length,null))>0) hash.update(buffer.subarray(0,size)); }
        finally { fs.closeSync(fd); }
      }
    }
  }
  return hash.digest("hex");
}

/** All archive/delete paths must use this same sidecar guard. */
export async function guardThreadWorktree(
  meta: ConversationMeta,
  threadId: string,
  cleanup?: { cwd: string; dryRun?: boolean },
) {
  const wt = meta.requireReadable().threads[threadId]?.worktree;
  if (wt?.status !== "active") return;
  if (!cleanup || (await worktreeStatus(cleanup.cwd, wt)).hasUnmergedChanges)
    throw httpError(409, "请先合并或丢弃工作副本，再删除或归档对话");
  // "git status" / non-attachment status is clean even when automatic removal would destroy chat uploads.
  if ((await untrackedManagedAttachments(wt)).length)
    throw httpError(409, "工作副本中有未合并的聊天附件，请先点「合并回去」保存附件，或明确丢弃副本");
  if (cleanup.dryRun) return;
  await discardWorktree(cleanup.cwd, wt);
  meta.setWorktree(threadId, { ...wt, status: "discarded", discardedAt: new Date().toISOString() });
}

async function removeOwned(cwd: string, wt: WorktreeMeta, force: boolean) {
  if (!/^syn\/wt-[a-zA-Z0-9-]+$/.test(wt.branch)) throw httpError(409,"工作副本分支不属于当前对话");
  const ref = "branch refs/heads/" + wt.branch;
  const target = path.resolve(wt.path);
  const threadPrefix = path.basename(target).slice(0,8);
  if (wt.branch !== "syn/wt-"+threadPrefix && !wt.branch.startsWith("syn/wt-"+threadPrefix+"-"))
    throw httpError(409,"工作副本路径与分支记录不匹配");
  const records = (await git(cwd,"worktree","list","--porcelain","-z")).split("\0\0").map(row=>row.split("\0"));
  const own = records.find(fields=>fields[0] === "worktree " + target);
  if ((own && !own.includes(ref)) || (!own && fs.existsSync(target)) ||
      records.some(fields=>fields !== own && fields.includes(ref))) throw httpError(409,"工作副本归属已变化");
  const tip = await branchCommit(cwd, wt.branch);
  if (!force && tip) {
    // Older merged sidecars did not record the worktree tip. Only accept the exact merge parent.
    const expected = wt.mergedBranchCommit ?? (wt.mergeCommit && await maybe(cwd,"rev-parse","--verify",wt.mergeCommit+"^2"));
    if (tip !== expected) throw httpError(409,"分支在合并后已变化");
  }
  if (own && !force) {
    let preserved: string[];
    try { preserved = await keepLocalAttachments(cwd, wt); }
    catch (err) { throw httpError(409, `聊天附件未保存到主项目，已保留工作副本：${(err as Error).message}`); }
    if (preserved.length) {
      const prefix = worktreeSubdirPrefix(wt);
      const preservedWtRels = new Set(preserved.map((rel) => `${prefix}${rel}`));
      const rawDirty = await changedPaths(wt.path);
      if (rawDirty.every((file) => preservedWtRels.has(file))) {
        const source = path.resolve(wt.path, wt.subdir ?? "");
        for (const rel of preserved) {
          fs.rmSync(path.join(source, rel), { force: true });
        }
        for (const dir of [path.join(source, ".syn", "attachments"), path.join(source, ".syn")]) {
          if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && fs.readdirSync(dir).length === 0) {
            fs.rmdirSync(dir);
          }
        }
      }
    }
  }
  if (own) await git(cwd,"worktree","remove",...(force ? ["--force"] : []),target);
  if (tip) await git(cwd,"branch",force ? "-D" : "-d",wt.branch);
}

export async function cleanupWorktree(cwd: string, wt: WorktreeMeta) {
  if (wt.status !== "merged") throw httpError(409,"工作副本尚未合并");
  if (wt.cleanupStatus === "cleaned") return {cleanupStatus:"cleaned" as const};
  try {
    await removeOwned(cwd,wt,false);
    return {cleanupStatus:"cleaned" as const,cleanupError:undefined};
  } catch (e) {
    return {cleanupStatus:"failed" as const,cleanupError:(e as Error).message};
  }
}
