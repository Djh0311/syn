import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createEnvProxyFetch } from "../../infra/envProxyFetch";
import {
  MANAGED_AGENT_METADATA,
  compareAgentVersions,
  type AgentUpdateItem,
  type ManagedAgentId,
  type ManagedAgentMetadata,
} from "../../shared/contracts/agentUpdates";
import { detectDevinBinary, detectOmpBinary, detectOpenCodeBinary } from "../acpEntries";
import { detectClaudeBinary } from "../claudeAdapter";
import { findExecutable } from "../processHelpers";
import {
  AGY_WRAPPER_FINGERPRINT,
  DEFAULT_AGY_RELEASE_URL,
  DEFAULT_DEVIN_RELEASE_URL,
  DOWNLOAD_TIMEOUT_MS,
  UPGRADE_COMMAND_TIMEOUT_MS,
  captureBinaryFingerprint,
  cleanupBackupRecord,
  createBackupRecord,
  defaultExecImpl,
  detectLocalVersion,
  detectStandaloneInstaller,
  extractChangelogLatestVersion,
  extractLatestVersionFromCheck,
  extractVersionString,
  fetchJsonReleaseLatest,
  fetchRemoteLatest,
  findInCandidates,
  findLatestVendorPackage,
  getLennyVendorSafeNote,
  hasBinaryChanged,
  hasValidBackupRecord,
  isLennyVendorManagedBinary,
  parseWrapperTarget,
  resolveEnvPathDirs,
  resolveWindowsExecInvocation,
  restoreBackupRecord,
  runSmokeCheck,
  sha256File,
  sha256Text,
  type AgentCatalogDeps,
  type BinaryBackup,
  type BinaryDetection,
  type ExecCommandResult,
  type ExecImpl,
  type RemoteReleaseInfo,
} from "./agentUpdateHelpers";

export {
  AGY_WRAPPER_FINGERPRINT,
  DEFAULT_AGY_RELEASE_URL,
  DEFAULT_DEVIN_RELEASE_URL,
  DOWNLOAD_TIMEOUT_MS,
  UPGRADE_COMMAND_TIMEOUT_MS,
  defaultExecImpl,
  detectLocalVersion,
  extractChangelogLatestVersion,
  extractLatestVersionFromCheck,
  extractVersionString,
  fetchJsonReleaseLatest,
  resolveWindowsExecInvocation,
  sha256File,
  type AgentCatalogDeps,
  type BinaryDetection,
  type ExecCommandResult,
  type ExecImpl,
  type RemoteReleaseInfo,
};

export interface UpgradeExecutionResult {
  agentId: ManagedAgentId;
  fromVersion: string | null;
  toVersion: string | null;
  ok: boolean;
  rolledBack: boolean;
  smokeOk: boolean;
  summary: string;
  backupPath?: string;
}

/** Detect binary path, wrapper layout, standalone mode, and Lenny vendor management for an agent. */
export function detectManagedAgentBinary(
  id: ManagedAgentId,
  deps: Pick<AgentCatalogDeps, "homeDir" | "lennyDir" | "env" | "platform"> = {},
): BinaryDetection {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME?.trim() ?? os.homedir();
  const lennyDir = deps.lennyDir ?? env.LENNY_HOME?.trim() ?? path.join(homeDir, ".local", "share", "lenny");
  const platform = deps.platform ?? process.platform;
  const isWin = platform === "win32";
  const localBin = path.join(homeDir, ".local", "bin");
  const pathDirs = resolveEnvPathDirs(env);

  switch (id) {
    case "agy": {
      const explicit = env.SYN_AGY_BIN?.trim();
      const names = isWin ? ["agy-bin.exe", "agy-bin.cmd", "agy-bin"] : ["agy-bin"];
      const binaryPath = explicit ? findExecutable([explicit]) : findInCandidates(names, [localBin, ...pathDirs]);
      const sameDirWrapper = path.join(binaryPath ? path.dirname(binaryPath) : localBin, isWin ? "agy.cmd" : "agy");
      const localWrapper = path.join(localBin, isWin ? "agy.cmd" : "agy");
      const wrapperPath = !fs.existsSync(sameDirWrapper) && fs.existsSync(localWrapper) ? localWrapper : sameDirWrapper;
      return { installed: Boolean(binaryPath), binaryPath, wrapperPath };
    }
    case "codex": {
      const explicit = env.SYN_CODEX_BIN?.trim();
      const names = isWin ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];
      const nonLennyDirs = [localBin, ...pathDirs].filter((d) => !d.startsWith(path.join(lennyDir, "bin")));
      const binaryPath = explicit ? findExecutable([explicit]) : findInCandidates(names, nonLennyDirs);
      return {
        installed: Boolean(binaryPath),
        binaryPath,
        isStandalone: detectStandaloneInstaller("codex", binaryPath),
      };
    }
    case "codex-acp": {
      const explicit = env.SYN_CODEX_ACP_BIN?.trim();
      let det: BinaryDetection;
      if (explicit) {
        const bin = findExecutable([explicit]);
        det = { installed: Boolean(bin), binaryPath: bin, ...parseWrapperTarget(bin ?? "") };
      } else {
        const lennyBin = path.join(lennyDir, "bin", isWin ? "codex-acp.cmd" : "codex-acp");
        const binaryPath =
          findExecutable([lennyBin]) ??
          findInCandidates(isWin ? ["codex-acp.cmd", "codex-acp.exe", "codex-acp"] : ["codex-acp"], [localBin, ...pathDirs]);
        if (binaryPath) {
          det = { installed: true, binaryPath, ...parseWrapperTarget(binaryPath) };
        } else {
          const vendor = findLatestVendorPackage(path.join(lennyDir, "vendor", "codex-acp"), "@agentclientprotocol/codex-acp");
          det = {
            installed: Boolean(vendor),
            binaryPath: vendor?.entryPath,
            packageJsonPath: vendor?.packageJsonPath,
            targetScriptPath: vendor?.entryPath,
          };
        }
      }
      const isManaged = det.installed && isLennyVendorManagedBinary("codex-acp", det, lennyDir);
      return { ...det, isLennyVendorManaged: isManaged, wrapperSafeNote: getLennyVendorSafeNote(isManaged) };
    }
    case "devin": {
      const binaryPath = detectDevinBinary(env, homeDir);
      return { installed: Boolean(binaryPath), binaryPath };
    }
    case "omp": {
      const binaryPath = detectOmpBinary(env, homeDir);
      return { installed: Boolean(binaryPath), binaryPath };
    }
    case "opencode": {
      const binaryPath = detectOpenCodeBinary(env, homeDir);
      return { installed: Boolean(binaryPath), binaryPath };
    }
    case "pi": {
      const explicit = env.SYN_PI_BIN?.trim();
      const names = isWin ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
      const lennyPi = path.join(lennyDir, "bin", isWin ? "pi.cmd" : "pi");
      const binaryPath = explicit
        ? findExecutable([explicit])
        : findInCandidates(names, [localBin, ...pathDirs]) ?? findExecutable([lennyPi]);
      let det: BinaryDetection;
      if (binaryPath) {
        det = { installed: true, binaryPath, ...parseWrapperTarget(binaryPath) };
      } else {
        const vendor = findLatestVendorPackage(path.join(lennyDir, "vendor", "pi"), "@earendil-works/pi-coding-agent");
        det = { installed: Boolean(vendor), packageJsonPath: vendor?.packageJsonPath, targetScriptPath: vendor?.entryPath };
      }
      const isManaged = det.installed && isLennyVendorManagedBinary("pi", det, lennyDir);
      return { ...det, isLennyVendorManaged: isManaged, wrapperSafeNote: getLennyVendorSafeNote(isManaged) };
    }
    case "pi-acp": {
      const explicit = env.SYN_PI_ACP_BIN?.trim();
      let det: BinaryDetection;
      if (explicit) {
        const bin = findExecutable([explicit]);
        det = { installed: Boolean(bin), binaryPath: bin, ...parseWrapperTarget(bin ?? "") };
      } else {
        const lennyWrapper = findExecutable([
          path.join(lennyDir, "bin", "lenny-pi-acp"),
          path.join(lennyDir, "bin", "pi-acp"),
        ]);
        const binaryPath =
          lennyWrapper ??
          findInCandidates(isWin ? ["pi-acp.cmd", "pi-acp.exe", "pi-acp"] : ["pi-acp"], [localBin, ...pathDirs]);
        if (binaryPath) {
          det = { installed: true, binaryPath, ...parseWrapperTarget(binaryPath) };
        } else {
          const vendor = findLatestVendorPackage(path.join(lennyDir, "vendor", "pi-acp"), "pi-acp");
          det = {
            installed: Boolean(vendor),
            binaryPath: vendor?.entryPath,
            packageJsonPath: vendor?.packageJsonPath,
            targetScriptPath: vendor?.entryPath,
          };
        }
      }
      const isManaged = det.installed && isLennyVendorManagedBinary("pi-acp", det, lennyDir);
      return { ...det, isLennyVendorManaged: isManaged, wrapperSafeNote: getLennyVendorSafeNote(isManaged) };
    }
    case "claude": {
      const explicit = env.SYN_CLAUDE_BIN?.trim();
      if (explicit) {
        const bin = findExecutable([explicit]);
        return {
          installed: Boolean(bin),
          binaryPath: bin,
          isStandalone: detectStandaloneInstaller("claude", bin),
        };
      }
      const names = isWin ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
      const found = findInCandidates(names, [localBin, ...pathDirs]) ?? (deps.homeDir ? undefined : detectClaudeBinary());
      return {
        installed: Boolean(found),
        binaryPath: found,
        isStandalone: detectStandaloneInstaller("claude", found),
      };
    }
  }
}

/** Check local & remote versions for all (or selected) managed agents. */
export async function checkAllManagedAgents(
  deps: AgentCatalogDeps & { lockedIds?: ReadonlySet<string>; agentIds?: readonly ManagedAgentId[] } = {},
): Promise<AgentUpdateItem[]> {
  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  const filterSet = deps.agentIds?.length ? new Set(deps.agentIds) : null;
  const locked = deps.lockedIds ?? new Set<string>();
  const specs = filterSet ? MANAGED_AGENT_METADATA.filter((m) => filterSet.has(m.id)) : MANAGED_AGENT_METADATA;

  return Promise.all(
    specs.map(async (meta): Promise<AgentUpdateItem> => {
      const detection = detectManagedAgentBinary(meta.id, deps);
      const currentVersion = await detectLocalVersion(meta, detection, deps);
      const remote = await fetchRemoteLatest(meta, detection, deps, currentVersion);
      const updateAvailable = Boolean(
        detection.installed &&
          currentVersion &&
          remote.latestVersion &&
          compareAgentVersions(remote.latestVersion, currentVersion) > 0,
      );
      const wrapperSafeNote = detection.wrapperSafeNote ?? meta.wrapperSafeNote;
      return {
        id: meta.id,
        family: meta.family,
        name: meta.name,
        kind: meta.kind,
        installed: detection.installed,
        ...(detection.binaryPath ? { binaryPath: detection.binaryPath } : {}),
        currentVersion,
        latestVersion: remote.latestVersion,
        updateAvailable,
        locked: locked.has(meta.id),
        checkedAt,
        ...(remote.error ? { error: remote.error } : {}),
        ...(wrapperSafeNote ? { wrapperSafeNote } : {}),
      };
    }),
  );
}

/** Upgrade a single managed agent with pre-upgrade backup, smoke check, and symlink-safe rollback. */
export async function upgradeManagedAgent(
  id: ManagedAgentId,
  deps: AgentCatalogDeps & { targetVersion?: string | null } = {},
): Promise<UpgradeExecutionResult> {
  const meta = MANAGED_AGENT_METADATA.find((m) => m.id === id);
  if (!meta) throw new Error(`未知 Agent 组件: ${id}`);

  const detection = detectManagedAgentBinary(id, deps);
  if (!detection.installed || (!detection.binaryPath && !detection.isLennyVendorManaged)) {
    return {
      agentId: id,
      fromVersion: null,
      toVersion: null,
      ok: false,
      rolledBack: false,
      smokeOk: false,
      summary: `${meta.name} 未安装，跳过升级`,
    };
  }

  const oldVersion = await detectLocalVersion(meta, detection, deps);
  if ((id === "pi" || id === "codex-acp" || id === "pi-acp") && detection.isLennyVendorManaged) {
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: oldVersion,
      ok: false,
      rolledBack: false,
      smokeOk: true,
      summary: `${meta.name} ${detection.wrapperSafeNote ?? "由 Lenny vendor 托管槽位管理，跳过全局 npm install -g 覆盖"}`,
    };
  }

  if (!detection.binaryPath) {
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: null,
      ok: false,
      rolledBack: false,
      smokeOk: false,
      summary: `${meta.name} 未找到可执行路径，跳过升级`,
    };
  }

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const execImpl = deps.execImpl ?? defaultExecImpl;
  const fetchImpl = deps.fetchImpl ?? createEnvProxyFetch(env);
  const upgradeTimeoutMs = deps.upgradeTimeoutMs ?? UPGRADE_COMMAND_TIMEOUT_MS;

  if (id === "agy") {
    return upgradeAgySafe(meta, detection, oldVersion, deps, execImpl, fetchImpl);
  }

  const beforeFingerprint = await captureBinaryFingerprint(detection.binaryPath);
  const backup = await createBackupRecord(detection.binaryPath, oldVersion ?? "unknown");
  const npmCmd = env.SYN_NPM_BIN?.trim() || (platform === "win32" ? "npm.cmd" : "npm");
  const useStandaloneUpdate = Boolean(detection.isStandalone && (meta.id === "claude" || meta.id === "codex"));
  const isStandaloneBinaryUpgrade =
    meta.id === "devin" || meta.id === "opencode" || meta.id === "omp" || useStandaloneUpdate;
  const hasNpmRollback = Boolean(!isStandaloneBinaryUpgrade && meta.npmPackage && oldVersion);
  if (!hasValidBackupRecord(backup) && !hasNpmRollback) {
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: deps.targetVersion ?? null,
      ok: false,
      rolledBack: false,
      smokeOk: false,
      summary: `安全中止：未能为 ${detection.binaryPath} 创建有效恢复备份，拒绝执行升级`,
    };
  }
  let upgradeOk = true;
  let upgradeError = "";

  try {
    if (meta.id === "devin") {
      // N-8 safety constraint: only explicit `devin update` is permitted.
      const res = await execImpl(detection.binaryPath, ["update"], { env, timeoutMs: upgradeTimeoutMs, platform });
      if (res.exitCode !== 0) {
        upgradeOk = false;
        upgradeError = (res.stderr || res.stdout || `devin update exit ${res.exitCode}`).trim();
      }
    } else if (meta.id === "opencode") {
      const res = await execImpl(detection.binaryPath, ["upgrade"], {
        env,
        timeoutMs: upgradeTimeoutMs,
        platform,
      });
      if (res.exitCode !== 0) {
        upgradeOk = false;
        upgradeError = (res.stderr || res.stdout || `opencode upgrade exit ${res.exitCode}`).trim();
      }
    } else if (useStandaloneUpdate || meta.id === "omp") {
      const res = await execImpl(detection.binaryPath, ["update"], { env, timeoutMs: upgradeTimeoutMs, platform });
      if (res.exitCode !== 0) {
        upgradeOk = false;
        upgradeError = (res.stderr || res.stdout || `${meta.id} update exit ${res.exitCode}`).trim();
      }
    } else if (meta.npmPackage) {
      const verSpec = deps.targetVersion ? `${meta.npmPackage}@${deps.targetVersion}` : `${meta.npmPackage}@latest`;
      const res = await execImpl(npmCmd, ["install", "-g", verSpec], { env, timeoutMs: upgradeTimeoutMs, platform });
      if (res.exitCode !== 0) {
        upgradeOk = false;
        upgradeError = (res.stderr || res.stdout || `npm install exit ${res.exitCode}`).trim();
      }
    }
  } catch (err) {
    upgradeOk = false;
    upgradeError = err instanceof Error ? err.message : String(err);
  }

  if (!upgradeOk) {
    const rb = await rollbackAndVerifyGeneric({
      meta,
      detection,
      oldVersion,
      backup,
      useStandaloneUpdate,
      npmCmd,
      deps,
      execImpl,
      env,
      platform,
      timeoutMs: upgradeTimeoutMs,
    });
    const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: rb.ok ? (rb.restoredVersion ?? oldVersion) : (deps.targetVersion ?? null),
      ok: false,
      rolledBack: rb.ok,
      smokeOk: false,
      summary: rb.ok
        ? `升级命令失败，已回退至 ${rb.restoredVersion ?? oldVersion ?? "原版本"}: ${upgradeError}`
        : `升级命令失败 (${upgradeError})，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
      ...(!cleaned && backup?.backupPath ? { backupPath: backup.backupPath } : {}),
    };
  }

  const smoke = await runSmokeCheck(meta, detection, deps);
  if (!smoke.ok) {
    const rb = await rollbackAndVerifyGeneric({
      meta,
      detection,
      oldVersion,
      backup,
      useStandaloneUpdate,
      npmCmd,
      deps,
      execImpl,
      env,
      platform,
      timeoutMs: upgradeTimeoutMs,
    });
    const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: rb.ok ? (rb.restoredVersion ?? oldVersion) : (deps.targetVersion ?? null),
      ok: false,
      rolledBack: rb.ok,
      smokeOk: false,
      summary: rb.ok
        ? `升级后冒烟失败，已自动回退至 ${rb.restoredVersion ?? oldVersion ?? "原版本"} (${smoke.detail})`
        : `升级后冒烟失败 (${smoke.detail})，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
      ...(!cleaned && backup?.backupPath ? { backupPath: backup.backupPath } : {}),
    };
  }

  const detectedVersion = await detectLocalVersion(meta, detection, deps);
  const advancement = verifyVersionAdvanced(oldVersion, detectedVersion, deps.targetVersion);
  if (!advancement.ok) {
    const binaryChanged = await hasBinaryChanged(detection.binaryPath, beforeFingerprint);
    if (!detectedVersion || advancement.downgraded || binaryChanged) {
      const rb = await rollbackAndVerifyGeneric({
        meta,
        detection,
        oldVersion,
        backup,
        useStandaloneUpdate,
        npmCmd,
        deps,
        execImpl,
        env,
        platform,
        timeoutMs: upgradeTimeoutMs,
      });
      const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
      return {
        agentId: id,
        fromVersion: oldVersion,
        toVersion: rb.ok ? (rb.restoredVersion ?? oldVersion) : detectedVersion,
        ok: false,
        rolledBack: rb.ok,
        smokeOk: true,
        summary: rb.ok
          ? `${advancement.reason}，已自动回退至 ${rb.restoredVersion ?? oldVersion ?? "原版本"}`
          : `${advancement.reason}，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
        ...(!cleaned && backup?.backupPath ? { backupPath: backup.backupPath } : {}),
      };
    }
    const cleaned = await cleanupBackupRecord(backup);
    return {
      agentId: id,
      fromVersion: oldVersion,
      toVersion: detectedVersion,
      ok: false,
      rolledBack: false,
      smokeOk: true,
      summary: advancement.reason!,
      ...(!cleaned && backup?.backupPath ? { backupPath: backup.backupPath } : {}),
    };
  }

  const cleaned = await cleanupBackupRecord(backup);
  return {
    agentId: id,
    fromVersion: oldVersion,
    toVersion: detectedVersion,
    ok: true,
    rolledBack: false,
    smokeOk: true,
    summary: `已升级至 ${detectedVersion} 并通过冒烟自检`,
    ...(!cleaned && backup?.backupPath ? { backupPath: backup.backupPath } : {}),
  };
}

function verifyVersionAdvanced(
  oldVersion: string | null,
  detectedVersion: string | null,
  targetVersion?: string | null,
): { ok: boolean; downgraded?: boolean; reason?: string } {
  if (!detectedVersion) {
    return { ok: false, reason: "升级后未能检测到本机真实版本号，拒绝虚报成功" };
  }
  if (oldVersion) {
    const cmp = compareAgentVersions(detectedVersion, oldVersion);
    if (cmp < 0) {
      return {
        ok: false,
        downgraded: true,
        reason: `升级后本机版本意外降级（当前 ${detectedVersion}，低于升级前 ${oldVersion}）`,
      };
    }
    if (cmp === 0) {
      return {
        ok: false,
        downgraded: false,
        reason: `升级后本机版本未前进（仍为 ${detectedVersion}，升级前为 ${oldVersion}）`,
      };
    }
  }
  if (!oldVersion && targetVersion && compareAgentVersions(detectedVersion, targetVersion) < 0) {
    return {
      ok: false,
      downgraded: false,
      reason: `升级后本机版本 (${detectedVersion}) 低于目标版本 (${targetVersion})`,
    };
  }
  return { ok: true };
}

async function rollbackAndVerifyGeneric(opts: {
  meta: ManagedAgentMetadata;
  detection: BinaryDetection;
  oldVersion: string | null;
  backup?: BinaryBackup;
  useStandaloneUpdate: boolean;
  npmCmd: string;
  deps: AgentCatalogDeps;
  execImpl: ExecImpl;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  timeoutMs: number;
}): Promise<{ ok: boolean; restoredVersion: string | null; reason?: string }> {
  const binaryPath = opts.detection.binaryPath!;
  let restored = await restoreBackupRecord(binaryPath, opts.backup);
  if (!restored && !opts.useStandaloneUpdate && opts.meta.npmPackage && opts.oldVersion) {
    try {
      const rb = await opts.execImpl(opts.npmCmd, ["install", "-g", `${opts.meta.npmPackage}@${opts.oldVersion}`], {
        env: opts.env,
        timeoutMs: opts.timeoutMs,
        platform: opts.platform,
      });
      if (rb.exitCode !== 0) {
        return {
          ok: false,
          restoredVersion: null,
          reason: (rb.stderr || rb.stdout || `npm 回装旧版失败 (exit ${rb.exitCode})`).trim(),
        };
      }
      restored = true;
    } catch (err) {
      return {
        ok: false,
        restoredVersion: null,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (!restored) {
    return { ok: false, restoredVersion: null, reason: "备份副本不可用或还原文件失败" };
  }
  if (!fs.existsSync(binaryPath)) {
    return { ok: false, restoredVersion: null, reason: `还原后未找到可执行文件 ${binaryPath}` };
  }
  const restoredVersion = await detectLocalVersion(opts.meta, opts.detection, opts.deps);
  if (opts.oldVersion && (!restoredVersion || compareAgentVersions(restoredVersion, opts.oldVersion) !== 0)) {
    return {
      ok: false,
      restoredVersion,
      reason: `回退后版本复核不符（期望 ${opts.oldVersion}，实际 ${restoredVersion ?? "无法读取"}）`,
    };
  }
  if (!opts.oldVersion && !restoredVersion) {
    return { ok: false, restoredVersion: null, reason: "回退后无法读取可执行版本" };
  }
  return { ok: true, restoredVersion };
}

async function upgradeAgySafe(
  meta: ManagedAgentMetadata,
  detection: BinaryDetection,
  oldVersion: string | null,
  deps: AgentCatalogDeps & { targetVersion?: string | null },
  execImpl: ExecImpl,
  fetchImpl: typeof fetch,
): Promise<UpgradeExecutionResult> {
  const binaryPath = detection.binaryPath!;
  const wrapperPath = detection.wrapperPath!;
  const platform = deps.platform ?? process.platform;
  const upgradeTimeoutMs = deps.upgradeTimeoutMs ?? UPGRADE_COMMAND_TIMEOUT_MS;
  const wrapperExisted = fs.existsSync(wrapperPath);
  let beforeWrapperContent = "";
  let beforeWrapperHash = "";
  let beforeWrapperMode = 0o755;

  if (wrapperExisted) {
    beforeWrapperContent = await fs.promises.readFile(wrapperPath, "utf8");
    if (!beforeWrapperContent.includes(AGY_WRAPPER_FINGERPRINT)) {
      return {
        agentId: "agy",
        fromVersion: oldVersion,
        toVersion: deps.targetVersion ?? null,
        ok: false,
        rolledBack: false,
        smokeOk: false,
        summary: `安全中止：${wrapperPath} 缺少 ${AGY_WRAPPER_FINGERPRINT} 指纹，拒绝升级`,
      };
    }
    beforeWrapperHash = sha256Text(beforeWrapperContent);
    beforeWrapperMode = (await fs.promises.stat(wrapperPath)).mode & 0o777;
  }

  const beforeBinaryHash = await sha256File(binaryPath);
  const backup = await createBackupRecord(binaryPath, oldVersion ?? "unknown");
  const backupPath = backup?.backupPath;
  if (!hasValidBackupRecord(backup)) {
    return {
      agentId: "agy",
      fromVersion: oldVersion,
      toVersion: deps.targetVersion ?? null,
      ok: false,
      rolledBack: false,
      smokeOk: false,
      summary: `安全中止：未能留存 ${binaryPath}.bak-${oldVersion ?? "unknown"} 有效恢复备份`,
    };
  }

  const env = deps.env ?? process.env;
  let upgradeErr = "";
  try {
    if (deps.agyUpgradeImpl) {
      await deps.agyUpgradeImpl({
        binaryPath,
        wrapperPath,
        targetVersion: deps.targetVersion ?? null,
      });
    } else {
      const explicitUrl = deps.releaseUrls?.agy ?? env.SYN_AGY_RELEASE_URL?.trim();
      const remote =
        explicitUrl || deps.fetchImpl
          ? await fetchJsonReleaseLatest("AGY", explicitUrl ?? DEFAULT_AGY_RELEASE_URL, fetchImpl)
          : undefined;
      if (remote?.downloadUrl) {
        const res = await fetchImpl(remote.downloadUrl, {
          signal: AbortSignal.timeout(deps.upgradeTimeoutMs ?? DOWNLOAD_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`下载 agy-bin 失败: HTTP ${res.status}`);
        const tmpBin = `${binaryPath}.tmp-${Date.now()}-${randomUUID().slice(0, 6)}`;
        try {
          if (res.body) {
            const readable = Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
            await pipeline(readable, fs.createWriteStream(tmpBin, { mode: 0o755 }));
          } else {
            const bytes = Buffer.from(await res.arrayBuffer());
            await fs.promises.writeFile(tmpBin, bytes, { mode: 0o755 });
          }
          const downloadedStat = await fs.promises.stat(tmpBin);
          if (downloadedStat.size === 0) throw new Error("下载的 agy-bin 为空");
          await fs.promises.chmod(tmpBin, 0o755);
          await fs.promises.rename(tmpBin, binaryPath);
        } catch (dlErr) {
          await fs.promises.rm(tmpBin, { force: true }).catch((rmErr) => {
            console.warn(`[agentUpdateCatalog] 清理 agy-bin 临时下载文件失败 (${tmpBin}):`, rmErr);
          });
          throw dlErr;
        }
      } else {
        const res = await execImpl(binaryPath, ["update"], { env, timeoutMs: upgradeTimeoutMs, platform });
        if (res.exitCode !== 0) {
          throw new Error((res.stderr || res.stdout || `agy-bin update exit ${res.exitCode}`).trim());
        }
      }
    }
  } catch (err) {
    upgradeErr = err instanceof Error ? err.message : String(err);
  }

  const verifyExecutable = (target: string): boolean => {
    if (platform === "win32") return fs.existsSync(target);
    try {
      fs.accessSync(target, fs.constants.X_OK);
      return true;
    } catch (err) {
      console.warn(`[agentUpdateCatalog] 可执行权限校验失败 (${target}):`, err);
      return false;
    }
  };

  const rollbackAndVerifyAgy = async (): Promise<{ ok: boolean; reason?: string }> => {
    const binRestored = await restoreBackupRecord(binaryPath, backup);
    if (!binRestored || !fs.existsSync(binaryPath)) {
      return { ok: false, reason: `还原 ${path.basename(binaryPath)} 本体失败` };
    }
    try {
      const restoredBinHash = await sha256File(binaryPath);
      if (restoredBinHash !== beforeBinaryHash) {
        return { ok: false, reason: `${path.basename(binaryPath)} 本体内容校验失败` };
      }
      if (!verifyExecutable(binaryPath)) {
        return { ok: false, reason: `${path.basename(binaryPath)} 本体缺少可执行权限` };
      }
      if (oldVersion) {
        const restoredVer = await detectLocalVersion(meta, detection, deps);
        if (!restoredVer || compareAgentVersions(restoredVer, oldVersion) !== 0) {
          return {
            ok: false,
            reason: `回退后版本复核不符（期望 ${oldVersion}，实际 ${restoredVer ?? "无法读取"}）`,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `校验 ${path.basename(binaryPath)} 本体失败: ${msg}` };
    }

    if (wrapperExisted) {
      try {
        const needsRestore = (() => {
          if (!fs.existsSync(wrapperPath)) return true;
          const st = fs.statSync(wrapperPath);
          if (!st.isFile()) return true;
          const content = fs.readFileSync(wrapperPath, "utf8");
          if (!content.includes(AGY_WRAPPER_FINGERPRINT) || sha256Text(content) !== beforeWrapperHash) return true;
          if (platform !== "win32" && (st.mode & 0o777) !== beforeWrapperMode) return true;
          return false;
        })();
        if (needsRestore) {
          await fs.promises.writeFile(wrapperPath, beforeWrapperContent, { mode: beforeWrapperMode });
          await fs.promises.chmod(wrapperPath, beforeWrapperMode);
        }
        const afterSt = await fs.promises.stat(wrapperPath);
        if (!afterSt.isFile()) {
          return { ok: false, reason: `包装壳 ${wrapperPath} 不是常规文件` };
        }
        const afterContent = await fs.promises.readFile(wrapperPath, "utf8");
        if (!afterContent.includes(AGY_WRAPPER_FINGERPRINT) || sha256Text(afterContent) !== beforeWrapperHash) {
          return { ok: false, reason: `包装壳 ${wrapperPath} 指纹或内容校验失败` };
        }
        if (platform !== "win32" && (afterSt.mode & 0o777) !== beforeWrapperMode) {
          return { ok: false, reason: `包装壳 ${wrapperPath} 文件权限恢复不一致` };
        }
        if (!verifyExecutable(wrapperPath)) {
          return { ok: false, reason: `包装壳 ${wrapperPath} 缺少可执行权限` };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[agentUpdateCatalog] 恢复或校验 AGY 包装壳失败 (${wrapperPath}):`, err);
        return { ok: false, reason: `恢复 AGY 包装壳失败 (${wrapperPath}): ${msg}` };
      }
    }

    return { ok: true };
  };

  const wrapperIntact = (() => {
    if (!wrapperExisted) return true;
    try {
      if (!fs.existsSync(wrapperPath)) return false;
      const st = fs.statSync(wrapperPath);
      if (!st.isFile()) return false;
      const after = fs.readFileSync(wrapperPath, "utf8");
      if (!after.includes(AGY_WRAPPER_FINGERPRINT) || sha256Text(after) !== beforeWrapperHash) return false;
      if (platform !== "win32" && (st.mode & 0o777) !== beforeWrapperMode) return false;
      return true;
    } catch (err) {
      console.warn(`[agentUpdateCatalog] 校验 AGY 包装壳状态失败 (${wrapperPath}):`, err);
      return false;
    }
  })();

  const backupLabel = backupPath ? path.basename(backupPath) : `${path.basename(binaryPath)} 符号链接`;
  if (!wrapperIntact) {
    const rb = await rollbackAndVerifyAgy();
    const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
    return {
      agentId: "agy",
      fromVersion: oldVersion,
      toVersion: rb.ok ? oldVersion : (deps.targetVersion ?? null),
      ok: false,
      rolledBack: rb.ok,
      smokeOk: false,
      summary: rb.ok
        ? `检测到 ${wrapperPath} 选号包装壳被改写或删除，已还原 ${backupLabel}`
        : `检测到 ${wrapperPath} 选号包装壳被改写或删除，但回退恢复失败: ${rb.reason ?? "未知错误"}`,
      ...(!cleaned && backupPath ? { backupPath } : {}),
    };
  }

  if (upgradeErr) {
    const rb = await rollbackAndVerifyAgy();
    const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
    return {
      agentId: "agy",
      fromVersion: oldVersion,
      toVersion: rb.ok ? oldVersion : (deps.targetVersion ?? null),
      ok: false,
      rolledBack: rb.ok,
      smokeOk: false,
      summary: rb.ok
        ? `AGY 本体升级失败，已还原 ${backupLabel}: ${upgradeErr}`
        : `AGY 本体升级失败 (${upgradeErr})，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
      ...(!cleaned && backupPath ? { backupPath } : {}),
    };
  }

  const smoke = await runSmokeCheck(meta, detection, deps);
  if (!smoke.ok) {
    const rb = await rollbackAndVerifyAgy();
    const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
    return {
      agentId: "agy",
      fromVersion: oldVersion,
      toVersion: rb.ok ? oldVersion : (deps.targetVersion ?? null),
      ok: false,
      rolledBack: rb.ok,
      smokeOk: false,
      summary: rb.ok
        ? `AGY 本体冒烟失败，已还原 ${backupLabel} (${smoke.detail})`
        : `AGY 本体冒烟失败 (${smoke.detail})，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
      ...(!cleaned && backupPath ? { backupPath } : {}),
    };
  }

  const detectedVersion = await detectLocalVersion(meta, detection, deps);
  const advancement = verifyVersionAdvanced(oldVersion, detectedVersion, deps.targetVersion);
  if (!advancement.ok) {
    let binaryChanged = false;
    try {
      binaryChanged = (await sha256File(binaryPath)) !== beforeBinaryHash;
    } catch (hashErr) {
      console.warn(`[agentUpdateCatalog] 升级后读取 agy-bin 哈希失败 (${binaryPath}):`, hashErr);
      binaryChanged = true;
    }
    if (!detectedVersion || advancement.downgraded || binaryChanged) {
      const rb = await rollbackAndVerifyAgy();
      const cleaned = rb.ok ? await cleanupBackupRecord(backup) : false;
      return {
        agentId: "agy",
        fromVersion: oldVersion,
        toVersion: rb.ok ? oldVersion : detectedVersion,
        ok: false,
        rolledBack: rb.ok,
        smokeOk: true,
        summary: rb.ok
          ? `${advancement.reason}，已还原 ${backupLabel}`
          : `${advancement.reason}，且回退恢复失败: ${rb.reason ?? "未知错误"}`,
        ...(!cleaned && backupPath ? { backupPath } : {}),
      };
    }
    const cleaned = await cleanupBackupRecord(backup);
    return {
      agentId: "agy",
      fromVersion: oldVersion,
      toVersion: detectedVersion,
      ok: false,
      rolledBack: false,
      smokeOk: true,
      summary: advancement.reason!,
      ...(!cleaned && backupPath ? { backupPath } : {}),
    };
  }

  const cleaned = await cleanupBackupRecord(backup);
  return {
    agentId: "agy",
    fromVersion: oldVersion,
    toVersion: detectedVersion,
    ok: true,
    rolledBack: false,
    smokeOk: true,
    summary: `仅升级 agy-bin 至 ${detectedVersion}（已通过冒烟并清理临时备份，包装壳完整）`,
    ...(!cleaned && backupPath ? { backupPath } : {}),
  };
}
