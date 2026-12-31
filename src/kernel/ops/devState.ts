import fs from "node:fs";
import path from "node:path";
import { assessWorktreeCleanupSafety } from "../gitWorktree";
import { httpError } from "../db";
import { resolveUserEnvConfig } from "../userEnvConfig";
import { entries, run, safePath, type Runner } from "./io";
import { OpsDevStateCleanRequest as OpsDevStateCleanRequestSchema } from "../../shared/protocol";
import {
  type DevStateContainerEntry,
  type DevStateSummary,
  type OpsDevStateCleanRequest,
  type OpsDevStateCleanResult,
} from "./types";
import {
  ACTIVE_REPORT_PREFIX,
  CACHE_TTL_MS,
  DOCKER_PS_ARGS,
  DOCKER_VOL_ARGS,
  buildWorktreeProtectors,
  collectBackupInfo,
  collectDocker,
  collectProcessAndAiCaches,
  collectReposAndWorktrees,
  countPorcelainChanges,
  isProtectedAsset,
  isProtectedProdAsset,
  isSameOrInside,
  isSensitivePath,
  makeGit,
  parseDanglingVolumes,
  parseExitedContainers,
  parseWorktreePorcelain,
  realOrResolved,
  resolveHome,
  type DevStateAiCacheDirSpec,
  type DevStateCleanOptions,
  type DevStateCollectOptions,
  type DevStateConfig,
  type DevStateProcessDirSpec,
  type DevStateSynThreadInfo,
} from "./devStateCollectors";

export {
  isProtectedAsset,
  isProtectedProdAsset,
  type DevStateAiCacheDirSpec,
  type DevStateCleanOptions,
  type DevStateCollectOptions,
  type DevStateConfig,
  type DevStateProcessDirSpec,
  type DevStateSynThreadInfo,
};

const summaryCache = new Map<string, { at: number; data: DevStateSummary }>();

/** Clear cached dev-state summaries for one dataDir or all dataDirs. */
export function invalidateDevStateCache(dataDir?: string): void {
  if (!dataDir) {
    summaryCache.clear();
    return;
  }
  summaryCache.delete(dataDir);
  summaryCache.delete(path.resolve(dataDir));
}

/** Collect git repos, worktrees, docker assets, process/AI caches, and backup summary. */
export async function collectDevState(opts: DevStateCollectOptions): Promise<DevStateSummary> {
  const nowDate = opts.now?.() ?? new Date();
  const nowMs = nowDate.getTime();
  const cacheKey = path.resolve(opts.dataDir);
  if (!opts.refresh) {
    const cached = summaryCache.get(cacheKey);
    if (cached && nowMs - cached.at < CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const home = resolveHome();
  const workspaceDir = opts.workspaceDir ?? path.join(home, "workspace");
  const runner = opts.runner ?? run;
  const userOps = opts.dataDir ? resolveUserEnvConfig(opts.dataDir).ops : undefined;

  const [{ repos, worktrees }, docker] = await Promise.all([
    collectReposAndWorktrees(opts, workspaceDir, runner, nowMs),
    collectDocker(runner, {
      assetPatterns: userOps?.businessContainerPatterns,
      prodPatterns: userOps?.protectedServices,
    }),
  ]);
  const { processFiles, processTotalBytes, aiCaches, aiCacheTotalBytes } =
    await collectProcessAndAiCaches(opts, home, workspaceDir, repos);
  const backup = collectBackupInfo(opts, home, nowMs);

  const summary: DevStateSummary = {
    collectedAt: nowDate.toISOString(),
    repos,
    totalRepos: repos.length,
    uncommittedTotal: repos.reduce((sum, r) => sum + r.changed + r.untracked, 0),
    unpushedTotal: repos.reduce((sum, r) => sum + (r.unpushed ?? 0), 0),
    noUpstreamCount: repos.filter((r) => r.noUpstream).length,
    worktrees,
    idleWorktreeCount: worktrees.filter((w) => w.idle).length,
    dockerAvailable: docker.dockerAvailable,
    exitedContainers: docker.exitedContainers,
    protectedUnusedVolumes: docker.protectedUnusedVolumes,
    processFiles,
    processTotalBytes,
    aiCaches,
    aiCacheTotalBytes,
    backup,
  };

  summaryCache.set(cacheKey, { at: nowMs, data: summary });
  return summary;
}

function formatDateTag(now: Date): string {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("");
}

async function inspectWorktreeDirtyCount(
  worktreePath: string,
  runner: Runner,
): Promise<{ count: number | null; error?: string }> {
  if (!worktreePath || isSensitivePath(worktreePath)) return { count: null, error: "路径受限" };
  let resolved: string;
  try {
    resolved = safePath(worktreePath);
  } catch (err) {
    return { count: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!fs.existsSync(resolved)) return { count: 0 };
  try {
    const git = makeGit(runner);
    const wtStatus = await git(resolved, ["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
    const counts = countPorcelainChanges(wtStatus.split("\0"));
    return { count: counts.changed + counts.untracked };
  } catch (err) {
    return { count: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Build gavel category and human summary metadata for a dev-state cleanup request. */
export function devStateCleanGavelMeta(
  input: OpsDevStateCleanRequest,
  opts?: { dirtyCount?: number | null },
): {
  category: "destructive_delete" | "archive_item";
  summary: string;
} {
  switch (input.action) {
    case "clean_worktree": {
      const dirtyCount = opts?.dirtyCount;
      const dirtySuffix =
        dirtyCount === null
          ? "，无法读取 Git 脏改动状态（Git 异常），请确认后再清理"
          : (dirtyCount ?? 0) > 0
            ? `，含 ${dirtyCount} 处未提交改动，将一并删除`
            : "，工作树目录将被删除";
      return {
        category: "destructive_delete",
        summary: `清理闲置 worktree：${input.worktreePath}${input.branch ? `（分支 ${input.branch}）` : ""}${dirtySuffix}`,
      };
    }
    case "clean_exited_containers":
      return {
        category: "destructive_delete",
        summary: `批量清理 ${input.containerIds.length} 个常规已退出容器（${input.containerIds.slice(0, 3).join(", ")}${input.containerIds.length > 3 ? " 等" : ""}）`,
      };
    case "clean_protected_container":
      return {
        category: "destructive_delete",
        summary: `单独清理受保护业务已退出容器 ${input.containerName}（ID: ${input.containerId}）`,
      };
    case "clean_protected_volume":
      return {
        category: "destructive_delete",
        summary: `单独删除受保护业务闲置数据卷 ${input.volumeName}，卷内数据将永久清除`,
      };
    case "archive_reports": {
      const tag = input.versionTag ?? `legacy-${formatDateTag(new Date())}`;
      return {
        category: "archive_item",
        summary: `归档历史阶段报告（${input.repoRoot}）：仅移动目录至 docs/harness/archive/${tag}/，不删文件`,
      };
    }
  }
}

/** Resolve gavel metadata and dirty-count binding for a dev-state cleanup request. */
export async function resolveDevStateCleanGavelMeta(
  input: OpsDevStateCleanRequest,
  opts?: { runner?: Runner },
): Promise<{
  category: "destructive_delete" | "archive_item";
  summary: string;
  bind?: Record<string, unknown>;
}> {
  if (input.action === "clean_worktree") {
    const inspected = await inspectWorktreeDirtyCount(input.worktreePath, opts?.runner ?? run);
    const meta = devStateCleanGavelMeta(input, { dirtyCount: inspected.count });
    return {
      ...meta,
      bind: { dirtyCount: inspected.count },
    };
  }
  return devStateCleanGavelMeta(input);
}

function matchContainerById(
  exited: DevStateContainerEntry[],
  rawId: string,
  notFoundMsg: string,
): DevStateContainerEntry {
  const targetId = rawId.trim();
  const exactMatches = exited.filter((c) => c.id === targetId);
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    throw httpError(400, `容器 ID ${rawId} 匹配到多个容器，请提供完整 ID`);
  }
  if (targetId.length < 12) {
    throw httpError(400, `容器 ID ${rawId} 过短或未精确匹配`);
  }
  const prefixMatches = exited.filter((c) => c.id.startsWith(targetId) || targetId.startsWith(c.id));
  if (prefixMatches.length === 0) {
    throw httpError(400, notFoundMsg);
  }
  if (prefixMatches.length > 1) {
    throw httpError(400, `容器 ID ${rawId} 匹配不唯一`);
  }
  return prefixMatches[0];
}

function assertSafePath(target: string): string {
  try {
    return safePath(target);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "路径无效";
    throw httpError(msg.includes("凭据") ? 403 : 400, msg);
  }
}

/** Execute a validated dev-state cleanup or archive action and invalidate the cache. */
export async function executeDevStateClean(
  input: OpsDevStateCleanRequest,
  opts: DevStateCleanOptions = {},
): Promise<OpsDevStateCleanResult> {
  const parsed = OpsDevStateCleanRequestSchema.safeParse(input);
  if (!parsed.success) throw httpError(400, "清理请求参数无效");
  const req = parsed.data;
  const runner = opts.runner ?? run;
  const nowDate = opts.now?.() ?? new Date();

  let result: OpsDevStateCleanResult;

  switch (req.action) {
    case "clean_worktree": {
      const repoRoot = assertSafePath(req.repoRoot);
      const worktreePath = assertSafePath(req.worktreePath);
      const realRepo = realOrResolved(repoRoot);
      const realWt = realOrResolved(worktreePath);
      const realCwd = realOrResolved(opts.currentCwd ?? process.cwd());

      if (realWt === realRepo) throw httpError(400, "禁止删除主仓库工作树");
      if (isSameOrInside(realWt, realCwd)) {
        throw httpError(409, "禁止删除当前运行目录或其祖先 worktree");
      }
      if (opts.worktreeProtectionsUnreadable === true || opts.unreadable === true) {
        throw httpError(409, "对话工作副本元数据不可读，为保护已归档或活跃工作副本已拒绝清理");
      }

      const { activeSet, threadMap } = buildWorktreeProtectors(
        opts.activeWorktreePaths,
        opts.synWorktreeThreads,
      );
      if (activeSet.has(worktreePath) || activeSet.has(realWt)) {
        throw httpError(409, "禁止删除活跃中的 worktree");
      }
      const threadInfo =
        threadMap.get(req.worktreePath) ?? threadMap.get(worktreePath) ?? threadMap.get(realWt);
      if (
        threadInfo &&
        (threadInfo.busy || threadInfo.state === "running" || threadInfo.state === "waiting_approval")
      ) {
        throw httpError(409, "禁止删除关联 Syn 对话运行中的 worktree");
      }

      const git = makeGit(runner);
      const rawWt = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]).catch(() => "");
      const stanzas = parseWorktreePorcelain(rawWt);
      if (stanzas.length > 0) {
        const mainPath = realOrResolved(stanzas[0].path);
        if (realWt === mainPath) throw httpError(400, "禁止删除主仓库工作树");
        const matched = stanzas.find((s) => realOrResolved(s.path) === realWt);
        if (matched?.locked) throw httpError(409, "禁止删除已锁定的 worktree");
      }

      if (fs.existsSync(worktreePath)) {
        const safety = await assessWorktreeCleanupSafety(worktreePath, undefined, {
          run: git,
          checkUnmergedCommits: false,
        });
        const inspected = await inspectWorktreeDirtyCount(worktreePath, runner);
        if (inspected.count === null) {
          throw httpError(500, `无法检查 worktree 脏改动状态，拒绝执行清理：${inspected.error ?? "Git 异常"}`);
        }
        if (!safety.safe && inspected.count === 0) {
          throw httpError(409, safety.reason ?? "工作副本不满足安全清理条件，已拒绝删除");
        }
        if (safety.reason === "工作副本处于游离提交且含独有未合并提交") {
          throw httpError(409, safety.reason);
        }
        const args =
          inspected.count > 0
            ? ["-C", repoRoot, "worktree", "remove", "--force", worktreePath]
            : ["-C", repoRoot, "worktree", "remove", worktreePath];
        await runner("git", args, repoRoot);
      } else {
        await runner("git", ["-C", repoRoot, "worktree", "prune"], repoRoot);
      }

      result = {
        action: "clean_worktree",
        summary: `已清理闲置 worktree：${worktreePath}`,
        affected: [worktreePath],
      };
      break;
    }

    case "clean_exited_containers": {
      const userOps = opts.dataDir ? resolveUserEnvConfig(opts.dataDir).ops : undefined;
      const patternOpts = {
        assetPatterns: userOps?.businessContainerPatterns,
        prodPatterns: userOps?.protectedServices,
      };
      const exited = parseExitedContainers(await runner("docker", DOCKER_PS_ARGS), patternOpts);
      const matchedIds: string[] = [];
      for (const cid of req.containerIds) {
        const match = matchContainerById(exited, cid, `容器 ${cid} 不存在或未处于已退出状态`);
        if (match.isProtectedProd) {
          throw httpError(403, "禁止删除现役生产栈容器");
        }
        if (match.isProtectedAsset) {
          throw httpError(400, "受保护业务容器必须逐项单独确认，禁止批量清理");
        }
        if (!matchedIds.includes(match.id)) matchedIds.push(match.id);
      }
      await runner("docker", ["rm", ...matchedIds]);
      result = {
        action: "clean_exited_containers",
        summary: `已清理 ${matchedIds.length} 个常规已退出容器`,
        affected: matchedIds,
      };
      break;
    }

    case "clean_protected_container": {
      const userOps = opts.dataDir ? resolveUserEnvConfig(opts.dataDir).ops : undefined;
      const patternOpts = {
        assetPatterns: userOps?.businessContainerPatterns,
        prodPatterns: userOps?.protectedServices,
      };
      if (isProtectedProdAsset(req.containerName, patternOpts.prodPatterns)) {
        throw httpError(403, "禁止删除现役生产栈容器");
      }
      const exited = parseExitedContainers(await runner("docker", DOCKER_PS_ARGS), patternOpts);
      const match = matchContainerById(
        exited,
        req.containerId,
        `受保护容器 ${req.containerName} 不存在或未处于已退出状态`,
      );
      if (match.name !== req.containerName) {
        throw httpError(
          400,
          `容器 ID（${req.containerId}）与名称（${req.containerName}）不指向同一个容器`,
        );
      }
      if (match.isProtectedProd) {
        throw httpError(403, "禁止删除现役生产栈容器");
      }
      await runner("docker", ["rm", match.id]);
      result = {
        action: "clean_protected_container",
        summary: `已单独清理受保护已退出容器 ${match.name}`,
        affected: [match.name],
      };
      break;
    }

    case "clean_protected_volume": {
      const userOps = opts.dataDir ? resolveUserEnvConfig(opts.dataDir).ops : undefined;
      const patternOpts = {
        assetPatterns: userOps?.businessContainerPatterns,
        prodPatterns: userOps?.protectedServices,
      };
      if (isProtectedProdAsset(req.volumeName, patternOpts.prodPatterns)) {
        throw httpError(403, "禁止删除现役生产栈数据卷");
      }
      const dangling = parseDanglingVolumes(await runner("docker", DOCKER_VOL_ARGS), patternOpts);
      const match = dangling.find((v) => v.name === req.volumeName);
      if (!match) {
        throw httpError(409, `数据卷 ${req.volumeName} 仍在挂载或不存在，拒绝删除`);
      }
      if (match.isProtectedProd) {
        throw httpError(403, "禁止删除现役生产栈数据卷");
      }
      await runner("docker", ["volume", "rm", match.name]);
      result = {
        action: "clean_protected_volume",
        summary: `已单独删除受保护闲置数据卷 ${match.name}`,
        affected: [match.name],
      };
      break;
    }

    case "archive_reports": {
      const repoRoot = assertSafePath(req.repoRoot);
      const reportsDir = assertSafePath(path.join(repoRoot, "docs", "harness", "reports"));
      const tag = req.versionTag ?? `legacy-${formatDateTag(nowDate)}`;
      if (tag === "." || tag === ".." || tag.includes("/") || tag.includes("\\")) {
        throw httpError(400, "归档目录标签无效");
      }
      const archiveRoot = path.resolve(repoRoot, "docs", "harness", "archive");
      const destDir = path.resolve(archiveRoot, tag);
      if (!isSameOrInside(repoRoot, archiveRoot) || !isSameOrInside(archiveRoot, destDir)) {
        throw httpError(400, "归档目标路径越界");
      }

      const affected: string[] = [];
      if (fs.existsSync(reportsDir)) {
        const candidates = entries(reportsDir).filter(
          (e) => !e.name.startsWith(".") && !ACTIVE_REPORT_PREFIX.test(e.name),
        );
        if (candidates.length > 0) {
          fs.mkdirSync(destDir, { recursive: true });
          const moved: Array<{ src: string; dst: string }> = [];
          try {
            for (const entry of candidates) {
              const src = path.resolve(reportsDir, entry.name);
              const dst = path.resolve(destDir, entry.name);
              if (!isSameOrInside(reportsDir, src) || !isSameOrInside(destDir, dst)) {
                throw httpError(400, "归档文件路径越界");
              }
              if (fs.existsSync(dst)) {
                throw httpError(409, `归档目标已存在同名项：${entry.name}`);
              }
              fs.renameSync(src, dst);
              moved.push({ src, dst });
              affected.push(entry.name);
            }
          } catch (err) {
            for (let idx = moved.length - 1; idx >= 0; idx--) {
              const pair = moved[idx];
              try {
                if (fs.existsSync(pair.dst) && !fs.existsSync(pair.src)) {
                  fs.renameSync(pair.dst, pair.src);
                }
              } catch (rollbackErr) {
                console.error("archive_reports 回滚失败:", pair.dst, rollbackErr);
              }
            }
            throw err;
          }
        }
      }

      result = {
        action: "archive_reports",
        summary: affected.length
          ? `已归档 ${affected.length} 项历史报告至 docs/harness/archive/${tag}/`
          : "没有可归档的历史报告",
        affected,
        archivedTo: destDir,
      };
      break;
    }
  }

  invalidateDevStateCache(opts.dataDir);
  return result;
}
