import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

/**
 * Prepare a minimal isolated CODEX_HOME directory that mirrors auth, config, sessions, and skills
 * from `sourceHome` via symlinks while deliberately omitting `$CODEX_HOME/AGENTS.md` and
 * `$CODEX_HOME/AGENTS.override.md`. Project-level `<cwd>/AGENTS.md` remains untouched and active.
 */
export function prepareIsolatedCodexHome(dataDir: string, sourceHome: string): string {
  const canonicalSource = safeRealpathOrResolve(sourceHome);
  const hash = createHash("sha256").update(canonicalSource).digest("hex").slice(0, 16);
  const isolatedRoot = path.join(dataDir, "runtime", "codex-home-isolated");
  const isolatedDir = path.join(isolatedRoot, hash);
  fs.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });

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
    const isGlobalAgentsDoc = CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(existingName.toLowerCase());
    const shouldDrop =
      isGlobalAgentsDoc ||
      (sourceStat?.isDirectory() && !sourceEntries.has(existingName));
    if (!shouldDrop) continue;
    const st = fs.lstatSync(dstPath, { throwIfNoEntry: false });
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

  for (const remainingName of fs.readdirSync(isolatedDir)) {
    if (CODEX_SKIPPED_GLOBAL_DOC_NAMES.has(remainingName.toLowerCase())) {
      throw codexIsolationError(
        `隔离 CODEX_HOME 中仍残留全局指令文件 ${remainingName}，已阻止启动 Codex 以避免误读个人全局 AGENTS.md`,
        "CODEX_ISOLATION_RESIDUAL_AGENTS",
      );
    }
  }

  return isolatedDir;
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
  try {
    const isolatedHome = prepareIsolatedCodexHome(dataDir, sourceHome);
    return {
      ...baseEnv,
      CODEX_HOME: isolatedHome,
      SYN_CODEX_SKIP_GLOBAL_AGENTS_MD: "1",
    };
  } catch (err) {
    const isResidualAgentsErr = (err as { code?: unknown })?.code === "CODEX_ISOLATION_RESIDUAL_AGENTS";
    if (isResidualAgentsErr || hasGlobalAgentsDocInDir(canonicalSource)) {
      throw codexIsolationError(
        `Codex 全局 AGENTS.md 隔离目录准备失败，已拒绝回退至原 CODEX_HOME（${canonicalSource}）以避免误读个人全局指令：${err instanceof Error ? err.message : String(err)}`,
        isResidualAgentsErr ? "CODEX_ISOLATION_RESIDUAL_AGENTS" : "CODEX_ISOLATION_FAILED",
        err,
      );
    }
    console.warn("[codexHomeIsolation] failed to prepare isolated CODEX_HOME:", err);
    return baseEnv;
  }
}
