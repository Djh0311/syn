import path from "node:path";
import { redactSecrets } from "./blackbox";
import { createDesktopUpgradeTracker } from "./desktopUpgradeStateMachine";
import {
  detectDesktopFileLocks,
  detectDesktopPairLayout,
  verifyAsarIntegrity,
  verifyDesktopPairPackage,
} from "./desktopUpgrade/integrityAndLocks";
import { writeDesktopRecoveryLauncher } from "./desktopUpgrade/recoveryLaunchers";
import {
  executeTransactionalPairSwap,
  loadRawDesktopState,
  readDesktopUpgradeState,
  saveDesktopState,
  snapshotLiveInstallPair,
  syncInstallRecoveryMirror,
} from "./desktopUpgrade/stateAndBackup";
import {
  acquireUpgradeOperationLock,
  assertDisjointDirectories,
  assertNotSourceDirectory,
  computeDirectoryTreeDigest,
  type DesktopBackupRecord,
  desktopBackupsRoot,
  type DesktopFileLockProbe,
  desktopInstallRecoveryDir,
  desktopUpgradeLockPath,
  type DesktopLockReport,
  type DesktopPairManifest,
  DesktopUpgradeError,
  type DesktopUpgradeStateView,
  DesktopVersionId,
  lstatSafe,
  nowIso,
  resolveInside,
  sha256File,
} from "./desktopUpgrade/typesAndFs";

export {
  setDesktopUpgradeRawFsForTest,
  getDesktopRawFs,
  DesktopVersionId,
  DesktopPairManifestSchema,
  type DesktopPairManifest,
  DesktopBackupRecordSchema,
  type DesktopBackupRecord,
  DesktopUpgradeHistoryEntrySchema,
  type DesktopUpgradeHistoryEntry,
  DesktopUpgradeStateSchema,
  type DesktopUpgradeState,
  type DesktopUpgradeStateView,
  type AsarIntegrityErrorCode,
  type AsarIntegrityResult,
  type DesktopLockBlocker,
  type DesktopLockReport,
  type DesktopFileLockProbe,
  DesktopUpgradeError,
  INSTALL_RECOVERY_DIR_NAME,
  desktopInstallRecoveryDir,
  desktopUpgradeLockPath,
  desktopStatePath,
  desktopBackupsRoot,
  desktopInstanceLockPath,
  desktopRecoveryLauncherPath,
  desktopRecoveryPs1Path,
  formatDesktopRecoveryCommand,
  acquireDesktopInstanceLock,
  releaseDesktopInstanceLock,
  assertNotSourceDirectory,
  computeDirectoryTreeDigest,
} from "./desktopUpgrade/typesAndFs";

export {
  verifyAsarIntegrity,
  detectDesktopPairLayout,
  buildDesktopPairManifest,
  verifyDesktopPairPackage,
  detectDesktopFileLocks,
} from "./desktopUpgrade/integrityAndLocks";

export { writeDesktopRecoveryLauncher } from "./desktopUpgrade/recoveryLaunchers";
export { readDesktopUpgradeState } from "./desktopUpgrade/stateAndBackup";

/**
 * B3 / N6: Idempotently adopts an existing healthy manual installation (e.g. Stage 1 swap)
 * as the initial verified rollback baseline in `<dataDir>/upgrade/` (mirrored only on non-bundle installs),
 * and writes both offline recovery launchers immediately on first healthy boot.
 */
export function adoptDesktopBaseline(opts: {
  dataDir: string;
  installDir: string;
  version?: string;
}): { adopted: boolean; backupId: string | null; state: DesktopUpgradeStateView } {
  const installDir = assertNotSourceDirectory(opts.installDir);
  const existing = readDesktopUpgradeState(opts.dataDir, { installDir });
  if (existing.lastGoodBackupId && existing.backups.some((b) => b.backupId === existing.lastGoodBackupId && b.rollbackEligible)) {
    // Ensure offline launchers exist even on previously upgraded installations.
    writeDesktopRecoveryLauncher(opts.dataDir);
    return { adopted: false, backupId: existing.lastGoodBackupId, state: existing };
  }

  const layout = detectDesktopPairLayout(installDir);
  if (!layout.exeRelPath || !layout.asarRelPath) {
    return { adopted: false, backupId: null, state: existing };
  }
  const asarCheck = verifyAsarIntegrity(resolveInside(installDir, layout.asarRelPath));
  if (!asarCheck.ok) {
    return { adopted: false, backupId: null, state: existing };
  }

  const releaseLock = acquireUpgradeOperationLock(opts.dataDir, installDir, layout.asarRelPath);
  try {
    const state = readDesktopUpgradeState(opts.dataDir, { installDir });
    const version = opts.version && DesktopVersionId.safeParse(opts.version).success ? opts.version : "baseline";
    const backup = snapshotLiveInstallPair({
      installDir,
      backupsRoot: desktopBackupsRoot(opts.dataDir),
      versionLabel: version,
      exeRelPath: layout.exeRelPath,
      asarRelPath: layout.asarRelPath,
    });
    if (!backup || !backup.rollbackEligible) {
      return { adopted: false, backupId: null, state: readDesktopUpgradeState(opts.dataDir, { installDir }) };
    }
    const saved = saveDesktopState(opts.dataDir, {
      schemaVersion: 1,
      activeVersion: state.activeVersion ?? version,
      previousVersion: state.previousVersion,
      installDir,
      exeRelPath: layout.exeRelPath,
      asarRelPath: layout.asarRelPath,
      activeExeSha256: backup.exeSha256,
      activeAsarSha256: backup.asarSha256,
      lastGoodBackupId: backup.backupId,
      backups: [...state.backups, backup],
      history: [
        ...state.history,
        {
          action: "adopt",
          version,
          backupId: backup.backupId,
          exeSha256: backup.exeSha256 ?? undefined,
          asarSha256: backup.asarSha256 ?? undefined,
          ok: true,
          note: "adopted healthy desktop baseline",
          at: nowIso(),
        },
      ],
      updatedAt: nowIso(),
    });
    writeDesktopRecoveryLauncher(opts.dataDir);
    try {
      syncInstallRecoveryMirror(installDir, saved, { record: backup, sourceBackupDir: backup.backupDir });
    } catch {
      // Mirror is best-effort if installDir root is read-only.
    }
    return {
      adopted: true,
      backupId: backup.backupId,
      state: readDesktopUpgradeState(opts.dataDir, { installDir }),
    };
  } finally {
    releaseLock?.();
  }
}

export type ApplyDesktopPairOptions = {
  dataDir: string;
  installDir: string;
  packageDir: string;
  version: string;
  exeRelPath?: string;
  asarRelPath?: string;
  currentPid?: number;
  probeFileLock?: DesktopFileLockProbe;
  requiredAsarEntries?: string[];
  injectFailureAt?: "after_exe" | "after_asar" | "after_unpacked";
};

export type ApplyDesktopPairResult = {
  ok: true;
  version: string;
  previousVersion: string | null;
  installDir: string;
  backupId: string | null;
  exeRelPath: string;
  asarRelPath: string;
  exeSha256: string;
  asarSha256: string;
  lockReport: DesktopLockReport;
  manifest: DesktopPairManifest;
  state: DesktopUpgradeStateView;
};

/**
 * D3 Transactional Paired Desktop Self-Upgrade.
 * Enforces:
 *   1. Never touches source/git directories (no source mutation, no remote push).
 *   2. Rejects single-file partial packages (requires paired exe + resources/app.asar).
 *   3. Verifies candidate ASAR integrity BEFORE mutating live files.
 *   4. Runs D2 lock/occupancy detection BEFORE mutating live files (409 on busy).
 *   5. Snapshots live pair into desktop-backups and, on non-bundle installs, the portable mirror (B3).
 */
export function applyDesktopPair(opts: ApplyDesktopPairOptions): ApplyDesktopPairResult {
  const version = DesktopVersionId.parse(opts.version);
  const installDir = assertNotSourceDirectory(opts.installDir);
  const packageDir = assertNotSourceDirectory(opts.packageDir);
  assertDisjointDirectories(installDir, packageDir);

  const { manifest } = verifyDesktopPairPackage(packageDir, {
    version, exeRelPath: opts.exeRelPath, asarRelPath: opts.asarRelPath, requiredAsarEntries: opts.requiredAsarEntries,
  });

  const releaseLock = acquireUpgradeOperationLock(opts.dataDir, installDir, manifest.asar.relPath);
  const tracker = createDesktopUpgradeTracker();
  try {
    const state = readDesktopUpgradeState(opts.dataDir, { installDir });
    tracker.step({ type: "BEGIN_CHECK_LOCKS", operation: "apply", version });
    const lockReport = detectDesktopFileLocks(installDir, {
      dataDir: opts.dataDir, exeRelPath: manifest.exe.relPath, asarRelPath: manifest.asar.relPath,
      currentPid: opts.currentPid, probeFileLock: opts.probeFileLock,
    });
    if (lockReport.locked) {
      const msg = `D2 占用检测拦截：${lockReport.blockers.map((b) => b.detail).join("；")}`;
      tracker.settleOnce({ type: "FAIL", code: "DESKTOP_FILES_LOCKED", message: msg }, () => {});
      throw new DesktopUpgradeError(409, "DESKTOP_FILES_LOCKED", msg, { blockers: lockReport.blockers, strategy: lockReport.strategy });
    }

    tracker.step({ type: "BEGIN_BACKUP", version });
    const backupRecord = snapshotLiveInstallPair({
      installDir, backupsRoot: desktopBackupsRoot(opts.dataDir), versionLabel: state.activeVersion ?? "pre-upgrade",
      exeRelPath: manifest.exe.relPath, asarRelPath: manifest.asar.relPath,
    });

    const lastGoodBackupId = backupRecord?.rollbackEligible ? backupRecord.backupId : state.lastGoodBackupId;
    const backups = backupRecord ? [...state.backups, backupRecord] : state.backups;
    const operation = { action: "apply" as const, version, fromVersion: state.activeVersion,
      ...(backupRecord && { backupId: backupRecord.backupId }) };
    let swapped: ReturnType<typeof executeTransactionalPairSwap>;
    let saved!: ReturnType<typeof saveDesktopState>;
    try {
      tracker.step({ type: "BEGIN_SWAP", backupId: backupRecord?.backupId });
      swapped = executeTransactionalPairSwap({
        installDir, sourceDir: packageDir, exeRelPath: manifest.exe.relPath, asarRelPath: manifest.asar.relPath,
        unpackedRelPath: manifest.unpacked?.relPath ?? null, bootAppRelPath: manifest.bootApp?.relPath ?? null,
        expectedExeSha256: manifest.exe.sha256, expectedAsarSha256: manifest.asar.sha256, injectFailureAt: opts.injectFailureAt,
        saveState(pair) {
          tracker.step({ type: "BEGIN_VERIFY" });
          saved = saveDesktopState(opts.dataDir, {
            schemaVersion: 1, activeVersion: version, previousVersion: state.activeVersion, installDir,
            exeRelPath: manifest.exe.relPath, asarRelPath: manifest.asar.relPath,
            activeExeSha256: pair.exeSha256, activeAsarSha256: pair.asarSha256,
            lastGoodBackupId, backups,
            history: [...state.history, { ...operation, ...pair, ok: true, at: nowIso() }],
            updatedAt: nowIso(),
          });
        },
      });
    } catch (err) {
      const note = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
      const rolledBack = !(err instanceof DesktopUpgradeError && err.code === "DESKTOP_RESTORE_INCOMPLETE");
      tracker.settleOnce({ type: "FAIL", message: note }, () => {});
      try {
        const recovery = recoveryAfterFailure(state, backupRecord);
        const failed = saveDesktopState(opts.dataDir, {
          schemaVersion: 1, installDir, lastGoodBackupId: recovery?.backupId ?? null, backups, updatedAt: nowIso(),
          activeVersion: rolledBack ? state.activeVersion : null, previousVersion: state.previousVersion,
          exeRelPath: state.exeRelPath ?? manifest.exe.relPath, asarRelPath: state.asarRelPath ?? manifest.asar.relPath,
          activeExeSha256: rolledBack ? state.activeExeSha256 : null,
          activeAsarSha256: rolledBack ? state.activeAsarSha256 : null,
          history: [...state.history, { ...operation, ok: false, rolledBack, note, at: nowIso() }],
        });
        if (recovery) {
          writeDesktopRecoveryLauncher(opts.dataDir);
          syncInstallRecoveryMirror(installDir, failed, { record: recovery, sourceBackupDir: recovery.backupDir });
        }
      } catch (saveErr) {
        console.warn("[desktop-upgrade] 保存失败记录或恢复镜像失败，保留备份", redactSecrets(String(saveErr)));
      }
      throw err;
    }

    tracker.settleOnce({ type: "COMMIT", backupId: backupRecord?.backupId ?? null }, () => {});
    try {
      writeDesktopRecoveryLauncher(opts.dataDir);
      // B3: Mirror verified backup & portable state beside installDir so Windows Safe Mode can always find WSL-created backups.
      syncInstallRecoveryMirror(installDir, saved, backupRecord ? { record: backupRecord, sourceBackupDir: backupRecord.backupDir } : null);
    } catch (recoveryErr) {
      console.warn(
        "[desktop-upgrade] 提交后写入恢复镜像失败（已保留提交状态与备份）:",
        redactSecrets(recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)),
      );
    }

    return {
      ok: true, version, previousVersion: saved.previousVersion, installDir, backupId: backupRecord?.backupId ?? null,
      exeRelPath: manifest.exe.relPath, asarRelPath: manifest.asar.relPath,
      exeSha256: swapped.exeSha256, asarSha256: swapped.asarSha256,
      lockReport, manifest, state: readDesktopUpgradeState(opts.dataDir, { installDir }),
    };
  } finally {
    releaseLock?.();
  }
}

export type RollbackDesktopPairOptions = {
  dataDir: string;
  installDir?: string;
  backupId?: string;
  currentPid?: number;
  allowSelfBinaryRename?: boolean;
  selfExecPath?: string;
  probeFileLock?: DesktopFileLockProbe;
};

export type DesktopRollbackResult = {
  ok: true;
  restoredVersion: string;
  previousVersion: string | null;
  backupId: string;
  installDir: string;
  exeRelPath: string;
  asarRelPath: string;
  exeSha256: string;
  asarSha256: string;
  state: DesktopUpgradeStateView;
};

function verifyBackupContents(targetBackup: DesktopBackupRecord, backupDir: string) {
  const backupExe = resolveInside(backupDir, targetBackup.exeRelPath);
  const backupAsar = resolveInside(backupDir, targetBackup.asarRelPath);
  if (sha256File(backupExe).sha256 !== targetBackup.exeSha256) {
    throw new DesktopUpgradeError(500, "BACKUP_EXE_CORRUPT", "备份中的可执行文件 SHA-256 校验失败，拒绝回退");
  }
  const asarCheck = verifyAsarIntegrity(backupAsar, { expectedSha256: targetBackup.asarSha256 ?? undefined });
  if (!asarCheck.ok) throw new DesktopUpgradeError(500, "BACKUP_ASAR_CORRUPT", `备份中的 app.asar 已损坏：${asarCheck.reason}`);
  if (targetBackup.unpackedRelPath && targetBackup.unpackedTreeSha256) {
    if (computeDirectoryTreeDigest(resolveInside(backupDir, targetBackup.unpackedRelPath)).treeSha256 !== targetBackup.unpackedTreeSha256) {
      throw new DesktopUpgradeError(500, "BACKUP_UNPACKED_CORRUPT", "备份中的 app.asar.unpacked 摘要校验失败");
    }
  }
  if (targetBackup.bootAppRelPath && targetBackup.bootAppTreeSha256) {
    if (computeDirectoryTreeDigest(resolveInside(backupDir, targetBackup.bootAppRelPath)).treeSha256 !== targetBackup.bootAppTreeSha256) {
      throw new DesktopUpgradeError(500, "BACKUP_BOOT_APP_CORRUPT", "备份中的外部引导层目录摘要校验失败");
    }
  }
}

// A failed swap must not move a known-good recovery point if the live
// installation was already backed up and that copy still verifies.
function recoveryAfterFailure(state: DesktopUpgradeStateView, fresh: DesktopBackupRecord | null) {
  const prior = state.backups.find(b => b.backupId === state.lastGoodBackupId && b.rollbackEligible);
  if (!fresh?.rollbackEligible) return prior;
  if (!prior || prior.version !== fresh.version || prior.exeSha256 !== fresh.exeSha256 ||
      prior.asarSha256 !== fresh.asarSha256 || prior.unpackedTreeSha256 !== fresh.unpackedTreeSha256 ||
      prior.bootAppTreeSha256 !== fresh.bootAppTreeSha256) return fresh;
  try {
    verifyBackupContents(prior, prior.backupDir);
    return prior;
  } catch {
    return fresh;
  }
}

/**
 * Paired Desktop Rollback (used by CLI, Kernel capability, Boot Shim, and Safe Mode Recovery Window).
 * Automatically discovers backups from either `<dataDir>/upgrade/` or portable `<installDir>/.syn-recovery/` (B3).
 */
export function rollbackDesktopPair(opts: RollbackDesktopPairOptions): DesktopRollbackResult {
  // Peek installDir/asarRelPath before acquiring the canonical install-adjacent lock,
  // then re-read authoritative desktop upgrade state under the lock and revalidate that
  // the resolved target still maps to the acquired lock path (retry once on target drift).
  const peekView = readDesktopUpgradeState(opts.dataDir, { installDir: opts.installDir });
  const peekBackup = opts.backupId
    ? peekView.backups.find((b) => b.backupId === opts.backupId)
    : peekView.backups.find((b) => b.backupId === peekView.lastGoodBackupId && b.rollbackEligible) ??
      [...peekView.backups].reverse().find((b) => b.rollbackEligible);
  const rawLockInstall = opts.installDir ?? peekBackup?.installDir ?? peekView.installDir;
  let lockInstallDir = rawLockInstall?.trim() ? assertNotSourceDirectory(rawLockInstall) : undefined;
  let lockAsarRelPath: string | null | undefined = peekBackup?.asarRelPath ?? peekView.asarRelPath;
  let releaseLock: (() => void) | null = null;
  let view!: DesktopUpgradeStateView;
  let targetBackup!: DesktopBackupRecord;
  let installDir!: string;
  let expectedExeSha256!: string;
  let expectedAsarSha256!: string;
  const tracker = createDesktopUpgradeTracker();
  try {
    for (let lockTry = 0; lockTry < 2; lockTry++) {
      const acquiredLockPath = desktopUpgradeLockPath(opts.dataDir, lockInstallDir, lockAsarRelPath);
      releaseLock = acquireUpgradeOperationLock(opts.dataDir, lockInstallDir, lockAsarRelPath);
      const nextView = readDesktopUpgradeState(opts.dataDir, { installDir: opts.installDir });
      const nextBackup = opts.backupId
        ? nextView.backups.find((b) => b.backupId === opts.backupId)
        : nextView.backups.find((b) => b.backupId === nextView.lastGoodBackupId && b.rollbackEligible) ??
          [...nextView.backups].reverse().find((b) => b.rollbackEligible);
      if (!nextBackup || !nextBackup.rollbackEligible || !nextBackup.exeSha256 || !nextBackup.asarSha256) {
        throw new DesktopUpgradeError(404, "NO_ELIGIBLE_BACKUP", "没有可回退的完整上一版成对桌面备份");
      }
      const nextInstallDir = assertNotSourceDirectory(opts.installDir ?? nextBackup.installDir ?? nextView.installDir ?? "");
      const canonicalLockPath = desktopUpgradeLockPath(opts.dataDir, nextInstallDir, nextBackup.asarRelPath);
      if (canonicalLockPath === acquiredLockPath) {
        view = nextView;
        targetBackup = nextBackup;
        installDir = nextInstallDir;
        expectedExeSha256 = nextBackup.exeSha256;
        expectedAsarSha256 = nextBackup.asarSha256;
        break;
      }
      releaseLock();
      releaseLock = null;
      if (lockTry === 1) {
        throw new DesktopUpgradeError(409, "UPGRADE_LOCK_BUSY", "回退目标安装目录在获取锁期间发生变更，请重试");
      }
      lockInstallDir = nextInstallDir;
      lockAsarRelPath = nextBackup.asarRelPath;
    }
    const backupDir = assertNotSourceDirectory(targetBackup.backupDir);
    const installRecoveryPrefix = desktopInstallRecoveryDir(installDir) + path.sep;
    if (!path.resolve(backupDir).startsWith(installRecoveryPrefix)) assertDisjointDirectories(installDir, backupDir);

    verifyBackupContents(targetBackup, backupDir);

    tracker.step({ type: "BEGIN_CHECK_LOCKS", operation: "rollback", version: targetBackup.version, backupId: targetBackup.backupId });
    const lockReport = detectDesktopFileLocks(installDir, {
      dataDir: opts.dataDir, exeRelPath: targetBackup.exeRelPath, asarRelPath: targetBackup.asarRelPath,
      currentPid: opts.currentPid, allowSelfBinaryRename: opts.allowSelfBinaryRename,
      selfExecPath: opts.selfExecPath, probeFileLock: opts.probeFileLock,
    });
    if (lockReport.locked) {
      const msg = `回退前 D2 占用检测拦截：${lockReport.blockers.map((b) => b.detail).join("；")}`;
      tracker.settleOnce({ type: "FAIL", code: "DESKTOP_FILES_LOCKED", message: msg }, () => {});
      throw new DesktopUpgradeError(409, "DESKTOP_FILES_LOCKED", msg, { blockers: lockReport.blockers, strategy: lockReport.strategy });
    }

    const primaryState = loadRawDesktopState(opts.dataDir);
    const mergedBackupMap = new Map<string, DesktopBackupRecord>();
    for (const item of [...primaryState.backups, ...view.backups]) {
      if (lstatSafe(item.backupDir)?.isDirectory()) mergedBackupMap.set(item.backupId, item);
    }
    const nextLastGoodBackupId =
      view.source === "install_mirror"
        ? view.lastGoodBackupId ?? targetBackup.backupId
        : primaryState.lastGoodBackupId ?? view.lastGoodBackupId ?? targetBackup.backupId;
    const backups = [...mergedBackupMap.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let saved!: ReturnType<typeof saveDesktopState>;
    tracker.step({ type: "BEGIN_SWAP", backupId: targetBackup.backupId });
    let swapped: ReturnType<typeof executeTransactionalPairSwap>;
    try {
      swapped = executeTransactionalPairSwap({
        installDir, sourceDir: backupDir, exeRelPath: targetBackup.exeRelPath, asarRelPath: targetBackup.asarRelPath,
        unpackedRelPath: targetBackup.unpackedRelPath ?? null, bootAppRelPath: targetBackup.bootAppRelPath ?? null,
        expectedExeSha256, expectedAsarSha256, pruneMissingBootApp: true,
        saveState(pair) {
          tracker.step({ type: "BEGIN_VERIFY" });
          saved = saveDesktopState(opts.dataDir, {
            schemaVersion: 1, activeVersion: targetBackup.version, previousVersion: view.activeVersion, installDir,
            exeRelPath: targetBackup.exeRelPath, asarRelPath: targetBackup.asarRelPath,
            activeExeSha256: pair.exeSha256, activeAsarSha256: pair.asarSha256,
            lastGoodBackupId: nextLastGoodBackupId, backups,
            history: [...view.history, { action: "rollback", version: targetBackup.version, fromVersion: view.activeVersion,
              backupId: targetBackup.backupId, ...pair, ok: true, at: nowIso() }],
            updatedAt: nowIso(),
          });
        },
      });
    } catch (err) {
      const note = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
      tracker.settleOnce({ type: "FAIL", message: note }, () => {});
      if (err instanceof DesktopUpgradeError && err.code === "DESKTOP_RESTORE_INCOMPLETE") {
        try {
          const failed = saveDesktopState(opts.dataDir, {
            schemaVersion: 1, activeVersion: null, previousVersion: view.previousVersion, installDir,
            exeRelPath: view.exeRelPath, asarRelPath: view.asarRelPath,
            activeExeSha256: null, activeAsarSha256: null,
            lastGoodBackupId: nextLastGoodBackupId, backups,
            history: [...view.history, { action: "rollback", version: targetBackup.version, fromVersion: view.activeVersion,
              backupId: targetBackup.backupId, ok: false, rolledBack: false, note, at: nowIso() }],
            updatedAt: nowIso(),
          });
          syncInstallRecoveryMirror(installDir, failed, null);
        } catch (saveErr) {
          console.warn("[desktop-upgrade] 记录回退失败状态时出错，保留备份", redactSecrets(String(saveErr)));
        }
      }
      throw err;
    }
    tracker.settleOnce({ type: "ROLLBACK_COMPLETE" }, () => {});
    try { writeDesktopRecoveryLauncher(opts.dataDir); }
    catch (e) { console.warn("[desktop-upgrade] 回退已完成，写入恢复脚本失败", redactSecrets(String(e))); }
    try { syncInstallRecoveryMirror(installDir, saved, null); } catch {}

    return {
      ok: true, restoredVersion: targetBackup.version, previousVersion: view.activeVersion, backupId: targetBackup.backupId,
      installDir, exeRelPath: targetBackup.exeRelPath, asarRelPath: targetBackup.asarRelPath,
      exeSha256: swapped.exeSha256, asarSha256: swapped.asarSha256,
      state: readDesktopUpgradeState(opts.dataDir, { installDir }),
    };
  } catch (err) {
    tracker.settleOnce({ type: "FAIL", message: err instanceof Error ? err.message : String(err) }, () => {});
    throw err;
  } finally {
    releaseLock?.();
  }
}
