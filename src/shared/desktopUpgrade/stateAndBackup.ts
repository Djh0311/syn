import path from "node:path";
import { randomUUID } from "node:crypto";
import { verifyAsarIntegrity } from "./integrityAndLocks";
import { writeDesktopRecoveryLaunchersInDir } from "./recoveryLaunchers";
import {
  atomicWriteFile,
  computeDirectoryTreeDigest,
  copyDirectoryRegular,
  type DesktopBackupRecord,
  DesktopBackupRecordSchema,
  desktopInstallRecoveryDir,
  desktopBackupsRoot,
  desktopRecoveryLauncherPath,
  desktopRecoveryPs1Path,
  desktopStatePath,
  type DesktopUpgradeState,
  DesktopUpgradeStateSchema,
  type DesktopUpgradeStateView,
  DesktopUpgradeError,
  formatDesktopRecoveryCommand,
  lstatSafe,
  MAX_BACKUPS_RETAINED,
  MAX_HISTORY_ENTRIES,
  nowIso,
  rawFs,
  readRegularFileBytes,
  resolveInside,
  sha256File,
  upgradeRoot,
} from "./typesAndFs";

function emptyDesktopState(): DesktopUpgradeState {
  return {
    schemaVersion: 1,
    activeVersion: null,
    previousVersion: null,
    installDir: null,
    exeRelPath: null,
    asarRelPath: null,
    activeExeSha256: null,
    activeAsarSha256: null,
    lastGoodBackupId: null,
    backups: [],
    history: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function loadStateFile(file: string): DesktopUpgradeState | null {
  if (!lstatSafe(file)) return null;
  try {
    return DesktopUpgradeStateSchema.parse(JSON.parse(readRegularFileBytes(file).toString("utf8")));
  } catch {
    // Read-only path MUST NOT rename or destroy desktop-state.json without an exclusive upgrade lock.
    return null;
  }
}

export function loadRawDesktopState(dataDir: string): DesktopUpgradeState {
  return loadStateFile(desktopStatePath(dataDir)) ?? emptyDesktopState();
}

/**
 * B3: Loads portable `<installDir>/.syn-recovery/desktop-state.json` and resolves relative
 * `installDir: ".."` and `backupDir: "backups/<id>"` into host-native absolute paths
 * so backups created by WSL kernel are directly readable & restorable by Windows Safe Mode.
 */
function loadInstallMirrorState(installDir: string): DesktopUpgradeState | null {
  const resolvedInstall = path.resolve(installDir);
  const mirrorDir = desktopInstallRecoveryDir(resolvedInstall);
  const mirrorState = loadStateFile(path.join(mirrorDir, "desktop-state.json"));
  if (!mirrorState) return null;
  return {
    ...mirrorState,
    installDir: resolvedInstall,
    backups: mirrorState.backups.map((b) => ({
      ...b,
      installDir: resolvedInstall,
      backupDir: path.isAbsolute(b.backupDir)
        ? b.backupDir
        : path.resolve(mirrorDir, ...b.backupDir.replaceAll("\\", "/").split("/")),
    })),
  };
}

function hasEligibleBackup(state: DesktopUpgradeState | null): boolean {
  if (!state) return false;
  return state.backups.some((b) => b.rollbackEligible);
}

export function saveDesktopState(dataDir: string, state: DesktopUpgradeState): DesktopUpgradeState {
  const validated = DesktopUpgradeStateSchema.parse({
    ...state,
    backups: retainedBackups(state.backups, state.lastGoodBackupId),
    history: state.history.slice(-MAX_HISTORY_ENTRIES),
    updatedAt: nowIso(),
  });
  atomicWriteFile(desktopStatePath(dataDir), JSON.stringify(validated, null, 2) + "\n", 0o600);
  // The previous state must still be usable if writing the new one failed.
  const retained = new Set(validated.backups.map(b => b.backupId));
  for (const b of state.backups) {
    if (retained.has(b.backupId) || path.dirname(b.backupDir) !== desktopBackupsRoot(dataDir) ||
        path.basename(b.backupDir) !== b.backupId) continue;
    try { rawFs().rmSync(b.backupDir, { recursive: true, force: true }); } catch {}
  }
  return validated;
}

/**
 * B3: Syncs a portable install-adjacent recovery mirror inside `<installDir>/.syn-recovery/`
 * using OS-independent relative paths (`installDir: ".."`, `backupDir: "backups/<id>"`).
 */
export function syncInstallRecoveryMirror(
  installDir: string,
  state: DesktopUpgradeState,
  newBackup?: { record: DesktopBackupRecord; sourceBackupDir: string } | null,
): string | null {
  // A macOS signature covers the bundle root. Its rollback copy stays in dataDir.
  if (state.asarRelPath === "Contents/Resources/app.asar") return null;
  const rfs = rawFs();
  const resolvedInstall = path.resolve(installDir);
  const mirrorDir = desktopInstallRecoveryDir(resolvedInstall);
  const mirrorBackupsDir = path.join(mirrorDir, "backups");
  rfs.mkdirSync(mirrorBackupsDir, { recursive: true, mode: 0o700 });

  if (newBackup) {
    const destBackupDir = path.join(mirrorBackupsDir, newBackup.record.backupId);
    if (!lstatSafe(destBackupDir)) {
      copyDirectoryRegular(newBackup.sourceBackupDir, destBackupDir);
      const portableManifest = {
        ...newBackup.record,
        installDir: "..",
        backupDir: `backups/${newBackup.record.backupId}`,
      };
      atomicWriteFile(path.join(destBackupDir, "backup-manifest.json"), JSON.stringify(portableManifest, null, 2) + "\n", 0o600);
    }
  }

  const mirrorBackups: DesktopBackupRecord[] = [];
  for (const b of state.backups) {
    const candidateDir = path.join(mirrorBackupsDir, b.backupId);
    if (lstatSafe(candidateDir)?.isDirectory()) {
      mirrorBackups.push({
        ...b,
        installDir: "..",
        backupDir: `backups/${b.backupId}`,
      });
    }
  }

  const mirrorLastGood =
    mirrorBackups.some((b) => b.backupId === state.lastGoodBackupId && b.rollbackEligible)
      ? state.lastGoodBackupId
      : [...mirrorBackups].reverse().find((b) => b.rollbackEligible)?.backupId ?? null;

  const portableState = DesktopUpgradeStateSchema.parse({
    ...state,
    installDir: "..",
    lastGoodBackupId: mirrorLastGood,
    backups: mirrorBackups,
  });
  atomicWriteFile(path.join(mirrorDir, "desktop-state.json"), JSON.stringify(portableState, null, 2) + "\n", 0o600);
  // Keep only backups that exist inside mirrorBackupsDir (pruning deleted backups cleanly).
  const retainedIds = new Set(state.backups.map((b) => b.backupId));
  try {
    for (const entry of rfs.readdirSync(mirrorBackupsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !retainedIds.has(entry.name)) {
        try {
          rfs.rmSync(path.join(mirrorBackupsDir, entry.name), { recursive: true, force: true });
        } catch {}
      }
    }
  } catch {}

  writeDesktopRecoveryLaunchersInDir(mirrorDir, { portable: true });
  return mirrorDir;
}

export function readDesktopUpgradeState(
  dataDir: string,
  opts: { installDir?: string | null; platform?: NodeJS.Platform } = {},
): DesktopUpgradeStateView {
  const primary = loadRawDesktopState(dataDir);
  const candidateInstall = opts.installDir ?? primary.installDir;
  const mirror = candidateInstall ? loadInstallMirrorState(candidateInstall) : null;

  const primaryTime = Date.parse(primary.updatedAt) || 0;
  const mirrorTime = mirror ? Date.parse(mirror.updatedAt) || 0 : -1;
  const preferMirror =
    mirror !== null &&
    ((!hasEligibleBackup(primary) && hasEligibleBackup(mirror)) ||
      (hasEligibleBackup(mirror) && mirrorTime > primaryTime));

  const chosen = preferMirror && mirror ? mirror : primary;
  const recoveryDir = preferMirror && candidateInstall ? desktopInstallRecoveryDir(candidateInstall) : upgradeRoot(dataDir);
  return {
    ...chosen,
    recoveryDir,
    recoveryLauncherPath: desktopRecoveryLauncherPath(dataDir, recoveryDir),
    recoveryPs1Path: desktopRecoveryPs1Path(dataDir, recoveryDir),
    recoveryCommand: formatDesktopRecoveryCommand(dataDir, { platform: opts.platform, recoveryDir }),
    source: preferMirror ? "install_mirror" : "data_dir",
  };
}

type SwapSlot = {
  kind: "file" | "dir";
  livePath: string;
  stagePath: string | null;
  prevPath: string;
  hadLive: boolean;
  swapped: boolean;
};

export function executeTransactionalPairSwap(opts: {
  installDir: string;
  sourceDir: string;
  exeRelPath: string;
  asarRelPath: string;
  unpackedRelPath: string | null;
  bootAppRelPath: string | null;
  expectedExeSha256: string;
  expectedAsarSha256: string;
  saveState: (verified: { exeSha256: string; asarSha256: string }) => void;
  pruneMissingBootApp?: boolean;
  injectFailureAt?: "after_exe" | "after_asar" | "after_unpacked";
}): { exeSha256: string; asarSha256: string } {
  const rfs = rawFs();
  const token = randomUUID().slice(0, 12);
  const liveExe = resolveInside(opts.installDir, opts.exeRelPath);
  const liveAsar = resolveInside(opts.installDir, opts.asarRelPath);
  const srcExe = resolveInside(opts.sourceDir, opts.exeRelPath);
  const srcAsar = resolveInside(opts.sourceDir, opts.asarRelPath);

  rfs.mkdirSync(path.dirname(liveExe), { recursive: true });
  rfs.mkdirSync(path.dirname(liveAsar), { recursive: true });

  const stageExe = `${liveExe}.syn-stage-${token}`;
  const stageAsar = `${liveAsar}.syn-stage-${token}`;
  const prevExe = `${liveExe}.syn-prev-${token}`;
  const prevAsar = `${liveAsar}.syn-prev-${token}`;

  const unpackedRel = opts.unpackedRelPath ?? `${opts.asarRelPath}.unpacked`;
  const liveUnpacked = resolveInside(opts.installDir, unpackedRel);
  const srcUnpacked = opts.unpackedRelPath ? resolveInside(opts.sourceDir, opts.unpackedRelPath) : null;
  const stageUnpacked = srcUnpacked ? `${liveUnpacked}.syn-stage-${token}` : null;
  const prevUnpacked = `${liveUnpacked}.syn-prev-${token}`;

  const bootAppRel = opts.bootAppRelPath ?? opts.asarRelPath.replace(/app\.asar$/, "app");
  const hasBootAppPath = bootAppRel !== opts.asarRelPath;
  const liveBootApp = hasBootAppPath ? resolveInside(opts.installDir, bootAppRel) : null;
  const srcBootApp = opts.bootAppRelPath ? resolveInside(opts.sourceDir, opts.bootAppRelPath) : null;
  const stageBootApp = liveBootApp && srcBootApp ? `${liveBootApp}.syn-stage-${token}` : null;
  const prevBootApp = liveBootApp ? `${liveBootApp}.syn-prev-${token}` : null;

  const slots: SwapSlot[] = [
    { kind: "file", livePath: liveExe, stagePath: stageExe, prevPath: prevExe, hadLive: false, swapped: false },
    { kind: "file", livePath: liveAsar, stagePath: stageAsar, prevPath: prevAsar, hadLive: false, swapped: false },
  ];

  const liveUnpackedExists = lstatSafe(liveUnpacked) !== null;
  if (srcUnpacked || liveUnpackedExists) {
    slots.push({
      kind: "dir",
      livePath: liveUnpacked,
      stagePath: stageUnpacked,
      prevPath: prevUnpacked,
      hadLive: false,
      swapped: false,
    });
  }

  const liveBootAppExists = liveBootApp ? lstatSafe(liveBootApp) !== null : false;
  if (liveBootApp && prevBootApp && ((srcBootApp && stageBootApp) || (opts.pruneMissingBootApp && liveBootAppExists))) {
    slots.push({
      kind: "dir",
      livePath: liveBootApp,
      stagePath: stageBootApp,
      prevPath: prevBootApp,
      hadLive: false,
      swapped: false,
    });
  }

  const cleanupPath = (p: string | null) => {
    if (!p) return;
    try {
      rfs.rmSync(p, { recursive: true, force: true });
    } catch {}
  };

  let verifiedResult: { exeSha256: string; asarSha256: string };
  try {
    const exeBytes = readRegularFileBytes(srcExe);
    const exeMode = rfs.lstatSync(srcExe).mode & 0o777;
    rfs.writeFileSync(stageExe, exeBytes, { mode: exeMode || 0o755, flag: "wx" });
    if (sha256File(stageExe).sha256 !== opts.expectedExeSha256) {
      throw new DesktopUpgradeError(500, "STAGE_VERIFY_FAILED", "暂存可执行文件 SHA-256 校验失败");
    }

    const asarBytes = readRegularFileBytes(srcAsar);
    const asarMode = rfs.lstatSync(srcAsar).mode & 0o777;
    rfs.writeFileSync(stageAsar, asarBytes, { mode: asarMode || 0o644, flag: "wx" });
    if (sha256File(stageAsar).sha256 !== opts.expectedAsarSha256) {
      throw new DesktopUpgradeError(500, "STAGE_VERIFY_FAILED", "暂存 app.asar SHA-256 校验失败");
    }

    if (srcUnpacked && stageUnpacked) copyDirectoryRegular(srcUnpacked, stageUnpacked);
    if (srcBootApp && stageBootApp) copyDirectoryRegular(srcBootApp, stageBootApp);

    const swapSlot = (slot: SwapSlot) => {
      if (lstatSafe(slot.livePath)) {
        rfs.renameSync(slot.livePath, slot.prevPath);
        slot.hadLive = true;
      }
      if (slot.stagePath) {
        rfs.renameSync(slot.stagePath, slot.livePath);
      }
      slot.swapped = true;
    };

    swapSlot(slots[0]); // exe
    if (opts.injectFailureAt === "after_exe") {
      throw new DesktopUpgradeError(500, "INJECTED_SWAP_FAILURE", "模拟故障：替换可执行文件后中断");
    }

    swapSlot(slots[1]); // resources/app.asar
    if (opts.injectFailureAt === "after_asar") {
      throw new DesktopUpgradeError(500, "INJECTED_SWAP_FAILURE", "模拟故障：替换 app.asar 后中断");
    }

    for (let i = 2; i < slots.length; i++) {
      swapSlot(slots[i]);
      if (i === 2 && opts.injectFailureAt === "after_unpacked") {
        throw new DesktopUpgradeError(500, "INJECTED_SWAP_FAILURE", "模拟故障：替换 unpacked 目录后中断");
      }
    }

    const finalExe = sha256File(liveExe);
    const finalAsar = verifyAsarIntegrity(liveAsar, { expectedSha256: opts.expectedAsarSha256 });
    if (finalExe.sha256 !== opts.expectedExeSha256 || !finalAsar.ok) {
      throw new DesktopUpgradeError(500, "POST_SWAP_VERIFY_FAILED", "替换后成对完整性校验未通过，正在自动回滚");
    }

    verifiedResult = { exeSha256: finalExe.sha256, asarSha256: finalAsar.sha256 };
    // The swap is still reversible until the version has been durably recorded.
    opts.saveState(verifiedResult);
  } catch (err) {
    const failed: string[] = [];
    for (const slot of [...slots].reverse()) {
      cleanupPath(slot.stagePath);
      try {
        if (slot.swapped && slot.stagePath) rfs.rmSync(slot.livePath, { recursive: true, force: true });
        // The old file may have moved even if publishing its replacement failed.
        if (slot.hadLive) rfs.renameSync(slot.prevPath, slot.livePath);
      } catch {
        // Leave .syn-prev and the independent backup intact for later recovery.
        failed.push(path.relative(opts.installDir, slot.livePath));
      }
    }
    if (failed.length) throw new DesktopUpgradeError(500, "DESKTOP_RESTORE_INCOMPLETE",
      "桌面回退未完成，已保留原件和备份，请先恢复：" + failed.join("、"));
    throw err;
  }

  // Best-effort cleanup of .syn-prev slots AFTER verified swap — never reverts a verified upgrade/rollback.
  for (const slot of slots) {
    cleanupPath(slot.prevPath);
  }
  return verifiedResult;
}

function retainedBackups(backups: DesktopBackupRecord[], keepBackupId: string | null): DesktopBackupRecord[] {
  if (backups.length <= MAX_BACKUPS_RETAINED) return backups;
  // Prefer the pinned recovery copy, then distinct usable versions. Identical
  // retries must not evict every other working version when the ring fills.
  const newest = [...backups].reverse();
  const kept = newest.filter(b => b.backupId === keepBackupId);
  const fingerprint = (b: DesktopBackupRecord) =>
    [b.version, b.exeSha256, b.asarSha256, b.unpackedTreeSha256, b.bootAppTreeSha256].join(":");
  const seen = new Set(kept.map(fingerprint));
  for (const b of newest) {
    if (!b.rollbackEligible || seen.has(fingerprint(b))) continue;
    kept.push(b);
    seen.add(fingerprint(b));
  }
  return [...kept, ...newest.filter(b => !kept.includes(b))]
    .slice(0, MAX_BACKUPS_RETAINED).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function snapshotLiveInstallPair(opts: {
  installDir: string;
  backupsRoot: string;
  versionLabel: string;
  exeRelPath: string;
  asarRelPath: string;
}): DesktopBackupRecord | null {
  const rfs = rawFs();
  const liveExePath = resolveInside(opts.installDir, opts.exeRelPath);
  const liveAsarPath = resolveInside(opts.installDir, opts.asarRelPath);
  const liveUnpackedRel = `${opts.asarRelPath}.unpacked`;
  const liveUnpackedPath = resolveInside(opts.installDir, liveUnpackedRel);
  const liveBootAppRel = opts.asarRelPath.replace(/app\.asar$/, "app");
  const liveBootAppPath = liveBootAppRel !== opts.asarRelPath ? resolveInside(opts.installDir, liveBootAppRel) : null;

  const hasLiveExe = lstatSafe(liveExePath)?.isFile() === true;
  const hasLiveAsar = lstatSafe(liveAsarPath)?.isFile() === true;
  if (!hasLiveExe && !hasLiveAsar) return null;

  const safeStamp = nowIso().replace(/[:.]/g, "-");
  const backupId = `${opts.versionLabel.replace(/[^a-zA-Z0-9._-]/g, "_")}-${safeStamp}-${randomUUID().slice(0, 6)}`;
  const backupDir = path.join(opts.backupsRoot, backupId);
  rfs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  let exeSha256: string | null = null;
  let asarSha256: string | null = null;
  let asarValid = false;
  let unpackedTreeSha256: string | undefined;
  let bootAppTreeSha256: string | undefined;

  if (hasLiveExe) {
    const destExe = resolveInside(backupDir, opts.exeRelPath);
    rfs.mkdirSync(path.dirname(destExe), { recursive: true });
    rfs.writeFileSync(destExe, readRegularFileBytes(liveExePath), { mode: rfs.lstatSync(liveExePath).mode & 0o777 || 0o755 });
    exeSha256 = sha256File(destExe).sha256;
  }
  if (hasLiveAsar) {
    const destAsar = resolveInside(backupDir, opts.asarRelPath);
    rfs.mkdirSync(path.dirname(destAsar), { recursive: true });
    rfs.writeFileSync(destAsar, readRegularFileBytes(liveAsarPath), { mode: rfs.lstatSync(liveAsarPath).mode & 0o777 || 0o644 });
    const check = verifyAsarIntegrity(destAsar);
    asarValid = check.ok;
    asarSha256 = sha256File(destAsar).sha256;
  }
  if (lstatSafe(liveUnpackedPath)?.isDirectory()) {
    const destUnpacked = resolveInside(backupDir, liveUnpackedRel);
    copyDirectoryRegular(liveUnpackedPath, destUnpacked);
    unpackedTreeSha256 = computeDirectoryTreeDigest(destUnpacked).treeSha256;
  }
  if (liveBootAppPath && lstatSafe(liveBootAppPath)?.isDirectory()) {
    const destBootApp = resolveInside(backupDir, liveBootAppRel);
    copyDirectoryRegular(liveBootAppPath, destBootApp);
    bootAppTreeSha256 = computeDirectoryTreeDigest(destBootApp).treeSha256;
  }

  const record = DesktopBackupRecordSchema.parse({
    backupId,
    version: opts.versionLabel,
    installDir: opts.installDir,
    backupDir,
    exeRelPath: opts.exeRelPath,
    asarRelPath: opts.asarRelPath,
    exeSha256,
    asarSha256,
    ...(unpackedTreeSha256 ? { unpackedRelPath: liveUnpackedRel, unpackedTreeSha256 } : {}),
    ...(bootAppTreeSha256 ? { bootAppRelPath: liveBootAppRel, bootAppTreeSha256 } : {}),
    asarValid,
    rollbackEligible: Boolean(hasLiveExe && hasLiveAsar && exeSha256 && asarSha256 && asarValid),
    createdAt: nowIso(),
  });
  atomicWriteFile(path.join(backupDir, "backup-manifest.json"), JSON.stringify(record, null, 2) + "\n", 0o600);
  return record;
}
