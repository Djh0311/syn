import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readGlobalRulesSource,
  renderManagedGlobalRulesBlock,
} from "../../infra/config/globalRulesDistribute.js";
import type { ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import { isCodexEntry } from "../claudeAdapter";

/** Global personal instruction files inside $CODEX_HOME that must be excluded from Syn-managed Codex sessions. */
export const CODEX_SKIPPED_GLOBAL_DOC_NAMES = new Set(["agents.md", "agents.override.md"]);

export function resolveCodexSourceHome(
  baseEnv?: NodeJS.ProcessEnv,
  entryEnv?: NodeJS.ProcessEnv,
  homeDir = os.homedir(),
): string {
  const explicit =
    baseEnv?.CODEX_HOME?.trim() ||
    entryEnv?.CODEX_HOME?.trim() ||
    process.env.CODEX_HOME?.trim();
  return path.resolve(explicit || path.join(homeDir, ".codex"));
}

function safeRealpathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[codexHomeIsolation] realpath fallback:", target, err);
    }
    return path.resolve(target);
  }
}

function hasGlobalAgentsDocInDir(dir: string): boolean {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return false;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(name.toLowerCase())) return true;
    }
    return false;
  } catch (err) {
    console.warn("[codexHomeIsolation] inspect dir for global AGENTS doc failed:", dir, err);
    for (const candidate of ["AGENTS.md", "AGENTS.override.md"]) {
      try {
        if (fs.lstatSync(path.join(dir, candidate), { throwIfNoEntry: false })) return true;
      } catch (statErr) {
        console.warn("[codexHomeIsolation] stat global AGENTS doc failed:", candidate, statErr);
        return true;
      }
    }
    return false;
  }
}

function codexIsolationError(message: string, code: string, cause?: unknown): Error {
  const err = new Error(message, cause !== undefined ? { cause } : undefined) as Error & { code?: string };
  err.code = code;
  return err;
}

const MANAGED_AGENTS_FILENAME = "AGENTS.md";

function writeManagedAgentsFileAtomically(isolatedDir: string, content: string): void {
  const dstPath = path.join(isolatedDir, MANAGED_AGENTS_FILENAME);
  const existing = fs.lstatSync(dstPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      fs.rmSync(dstPath, { force: true, recursive: true });
    } else {
      try {
        const currentContent = fs.readFileSync(dstPath, "utf8");
        if (currentContent === content) {
          if ((existing.mode & 0o777) !== 0o600) {
            fs.chmodSync(dstPath, 0o600);
          }
          return;
        }
      } catch (err) {
        console.warn("[codexHomeIsolation] read existing managed AGENTS.md failed, rewriting:", dstPath, err);
      }
    }
  }

  const tmpPath = path.join(
    isolatedDir,
    `.syn-managed-agents-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      console.warn("[codexHomeIsolation] cleanup managed AGENTS.md temp failed:", tmpPath, cleanupErr);
    }
    throw codexIsolationError(
      `无法写入隔离 CODEX_HOME 的受管 AGENTS.md：${err instanceof Error ? err.message : String(err)}`,
      "CODEX_ISOLATION_RESIDUAL_AGENTS",
      err,
    );
  }
}

interface PreparedIsolatedCodexHome {
  isolatedDir: string;
  hasManagedGlobalRules: boolean;
}

interface ResolvedManagedGlobalRules {
  expectedManagedContent: string | null;
}

function resolveManagedGlobalRulesForIsolation(dataDir: string): ResolvedManagedGlobalRules {
  let globalRules: string | null;
  try {
    globalRules = readGlobalRulesSource(dataDir);
  } catch (err) {
    const errCode = (err as { code?: unknown })?.code;
    if (errCode === "GLOBAL_RULES_SYMLINK_FORBIDDEN") {
      throw codexIsolationError(
        `全局规则源文件安全校验失败，拒绝写入隔离 CODEX_HOME：${err instanceof Error ? err.message : String(err)}`,
        "CODEX_ISOLATION_FAILED",
        err,
      );
    }
    console.warn(
      `[codexHomeIsolation] 全局规则快照缺失或损坏（code=${String(errCode ?? "UNKNOWN")}），已按无托管全局规则继续启动 Codex:`,
      err,
    );
    return { expectedManagedContent: null };
  }
  if (!globalRules || !globalRules.trim()) {
    return { expectedManagedContent: null };
  }
  try {
    return { expectedManagedContent: `${renderManagedGlobalRulesBlock(globalRules)}\n` };
  } catch (err) {
    console.warn(
      "[codexHomeIsolation] 全局规则正文解析/格式异常，已按无托管全局规则继续启动 Codex:",
      err,
    );
    return { expectedManagedContent: null };
  }
}

function prepareIsolatedCodexHomeInternal(
  dataDir: string,
  sourceHome: string,
  preResolvedRules?: ResolvedManagedGlobalRules,
): PreparedIsolatedCodexHome {
  const canonicalSource = safeRealpathOrResolve(sourceHome);
  const hash = createHash("sha256").update(canonicalSource).digest("hex").slice(0, 16);
  const isolatedRoot = path.join(dataDir, "runtime", "codex-home-isolated");
  const isolatedDir = path.join(isolatedRoot, hash);

  const assertSafeIsolatedDir = (dir: string, mustExist: boolean): void => {
    const rootStat = fs.lstatSync(isolatedRoot, { throwIfNoEntry: false });
    if (rootStat?.isSymbolicLink()) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 根目录不得为符号链接（${isolatedRoot}），已拒绝操作以保护原 CODEX_HOME`,
        "CODEX_ISOLATION_FAILED",
      );
    }
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) {
      if (mustExist) {
        throw codexIsolationError(
          `隔离 CODEX_HOME 目录不存在（${dir}）`,
          "CODEX_ISOLATION_FAILED",
        );
      }
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 路径不得为符号链接或非目录（${dir}），已拒绝清理与写入以保护原 CODEX_HOME`,
        "CODEX_ISOLATION_FAILED",
      );
    }
    let realIsolated: string;
    try {
      realIsolated = fs.realpathSync(dir);
    } catch (err) {
      throw codexIsolationError(
        `无法解析隔离 CODEX_HOME 真实路径（${dir}）`,
        "CODEX_ISOLATION_FAILED",
        err,
      );
    }
    if (realIsolated === canonicalSource) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 真实路径指向原 CODEX_HOME（${canonicalSource}），已拒绝操作以避免破坏用户个人目录`,
        "CODEX_ISOLATION_FAILED",
      );
    }
  };

  assertSafeIsolatedDir(isolatedDir, false);
  fs.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
  assertSafeIsolatedDir(isolatedDir, true);

  const { expectedManagedContent } = preResolvedRules ?? resolveManagedGlobalRulesForIsolation(dataDir);

  const sourceStat = fs.lstatSync(canonicalSource, { throwIfNoEntry: false });
  const sourceEntries = new Set<string>();

  if (sourceStat?.isDirectory()) {
    for (const dirent of fs.readdirSync(canonicalSource, { withFileTypes: true })) {
      const name = dirent.name;
      if (CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(name.toLowerCase())) continue;
      sourceEntries.add(name);
      const srcPath = path.join(canonicalSource, name);
      const dstPath = path.join(isolatedDir, name);
      const existing = fs.lstatSync(dstPath, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink()) {
          let currentTarget = "";
          try {
            currentTarget = fs.readlinkSync(dstPath);
          } catch (err) {
            console.warn("[codexHomeIsolation] readlink failed:", dstPath, err);
          }
          if (currentTarget === srcPath) continue;
          fs.unlinkSync(dstPath);
        } else {
          continue;
        }
      }
      const linkType = process.platform === "win32" && dirent.isDirectory() ? "junction" : undefined;
      try {
        fs.symlinkSync(srcPath, dstPath, linkType);
      } catch (err) {
        console.warn("[codexHomeIsolation] symlink entry skipped:", name, err);
      }
    }
  }

  for (const existingName of fs.readdirSync(isolatedDir)) {
    const dstPath = path.join(isolatedDir, existingName);
    const lower = existingName.toLowerCase();
    const isGlobalAgentsDoc = CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(lower);
    const isKeepableManagedAgents =
      expectedManagedContent !== null && existingName === MANAGED_AGENTS_FILENAME;
    const st = fs.lstatSync(dstPath, { throwIfNoEntry: false });
    const mustDropManagedCandidate =
      isKeepableManagedAgents && (!st || st.isSymbolicLink() || !st.isFile());
    const shouldDrop =
      (isGlobalAgentsDoc && !isKeepableManagedAgents) ||
      mustDropManagedCandidate ||
      (!isKeepableManagedAgents && sourceStat?.isDirectory() && !sourceEntries.has(existingName));
    if (!shouldDrop) continue;
    if (st?.isSymbolicLink() || isGlobalAgentsDoc) {
      try {
        fs.rmSync(dstPath, { force: true, recursive: true });
      } catch (err) {
        if (isGlobalAgentsDoc) {
          throw codexIsolationError(
            `无法清理隔离 CODEX_HOME 中的残留全局指令文件 ${existingName}，已阻止启动 Codex 以避免误读个人全局 AGENTS.md`,
            "CODEX_ISOLATION_RESIDUAL_AGENTS",
            err,
          );
        }
        console.warn("[codexHomeIsolation] remove stale entry skipped:", dstPath, err);
      }
    }
  }

  if (expectedManagedContent !== null) {
    writeManagedAgentsFileAtomically(isolatedDir, expectedManagedContent);
  }

  let foundManagedAgents = false;
  for (const remainingName of fs.readdirSync(isolatedDir)) {
    const lower = remainingName.toLowerCase();
    if (!CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(lower)) continue;

    if (expectedManagedContent === null || lower === "agents.override.md" || remainingName !== MANAGED_AGENTS_FILENAME) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 中仍残留全局指令文件 ${remainingName}，已阻止启动 Codex 以避免误读个人全局 AGENTS.md`,
        "CODEX_ISOLATION_RESIDUAL_AGENTS",
      );
    }

    const dstPath = path.join(isolatedDir, remainingName);
    const st = fs.lstatSync(dstPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 中的 ${remainingName} 不是普通文件（疑似符号链接），已阻止启动 Codex`,
        "CODEX_ISOLATION_RESIDUAL_AGENTS",
      );
    }
    let actualContent = "";
    try {
      actualContent = fs.readFileSync(dstPath, "utf8");
    } catch (err) {
      throw codexIsolationError(
        `无法校验隔离 CODEX_HOME 中的受管 ${remainingName}`,
        "CODEX_ISOLATION_RESIDUAL_AGENTS",
        err,
      );
    }
    if (actualContent !== expectedManagedContent) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 中的 ${remainingName} 内容与 Syn 受管全局规则不一致，已阻止启动 Codex`,
        "CODEX_ISOLATION_RESIDUAL_AGENTS",
      );
    }
    foundManagedAgents = true;
  }

  if (expectedManagedContent !== null && !foundManagedAgents) {
    throw codexIsolationError(
      "隔离 CODEX_HOME 中缺少预期的 Syn 受管 AGENTS.md，已阻止启动 Codex",
      "CODEX_ISOLATION_RESIDUAL_AGENTS",
    );
  }

  return { isolatedDir, hasManagedGlobalRules: expectedManagedContent !== null };
}

/**
 * Prepare a minimal isolated CODEX_HOME directory that mirrors auth, config, sessions, and skills
 * from `sourceHome` via symlinks while deliberately omitting `$CODEX_HOME/AGENTS.md` and
 * `$CODEX_HOME/AGENTS.override.md`. When `<dataDir>/modules/config/global-rules.md` exists and is
 * non-empty, writes a regular Syn-managed `AGENTS.md` (0600) into the isolated directory.
 * Project-level `<cwd>/AGENTS.md` remains untouched and active.
 */
export function prepareIsolatedCodexHome(dataDir: string, sourceHome: string): string {
  return prepareIsolatedCodexHomeInternal(dataDir, sourceHome).isolatedDir;
}

/**
 * Apply isolated CODEX_HOME environment for Syn-managed Codex sessions so personal
 * `$CODEX_HOME/AGENTS.md` never leaks into Syn threads (whether Syn's AGENTS.md switch
 * is on or off), while preserving project `<cwd>/AGENTS.md` and Codex auth/state.
 */
export function applyCodexHomeIsolationEnv(
  dataDir: string,
  _thread: ThreadRecord,
  entry: Entry,
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | undefined {
  if (!isCodexEntry(entry)) return baseEnv;
  const sourceHome = resolveCodexSourceHome(baseEnv, entry.env);
  const canonicalSource = safeRealpathOrResolve(sourceHome);
  const resolvedRules = resolveManagedGlobalRulesForIsolation(dataDir);
  const hasManagedRules = resolvedRules.expectedManagedContent !== null;
  try {
    const { isolatedDir: isolatedHome, hasManagedGlobalRules } = prepareIsolatedCodexHomeInternal(
      dataDir,
      sourceHome,
      resolvedRules,
    );
    const nextEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      CODEX_HOME: isolatedHome,
      SYN_CODEX_SKIP_GLOBAL_AGENTS_MD: "1",
    };
    if (hasManagedGlobalRules) {
      nextEnv.SYN_CODEX_MANAGED_GLOBAL_RULES = "1";
      nextEnv.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE = path.join(isolatedHome, MANAGED_AGENTS_FILENAME);
    } else {
      delete nextEnv.SYN_CODEX_MANAGED_GLOBAL_RULES;
      delete nextEnv.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE;
    }
    return nextEnv;
  } catch (err) {
    const errCode = (err as { code?: unknown })?.code;
    const isResidualAgentsErr = errCode === "CODEX_ISOLATION_RESIDUAL_AGENTS";
    const isIsolationFailedErr = errCode === "CODEX_ISOLATION_FAILED";
    if (hasManagedRules || isResidualAgentsErr || isIsolationFailedErr || hasGlobalAgentsDocInDir(canonicalSource)) {
      throw codexIsolationError(
        `Codex 全局 AGENTS.md 隔离目录准备失败，已拒绝回退至原 CODEX_HOME（${canonicalSource}）以避免误读个人全局指令：${err instanceof Error ? err.message : String(err)}`,
        isResidualAgentsErr ? "CODEX_ISOLATION_RESIDUAL_AGENTS" : "CODEX_ISOLATION_FAILED",
        err,
      );
    }
    console.warn("[codexHomeIsolation] failed to prepare isolated CODEX_HOME:", err);
    const degradedEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      SYN_CODEX_SKIP_GLOBAL_AGENTS_MD: "1",
    };
    delete degradedEnv.SYN_CODEX_MANAGED_GLOBAL_RULES;
    delete degradedEnv.SYN_CODEX_MANAGED_GLOBAL_RULES_FILE;
    return degradedEnv;
  }
}
