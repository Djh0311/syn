import path from "node:path";
import { atomicWriteFile, upgradeRoot } from "./typesAndFs";

function buildNodeRecoveryScript(recoveryDir: string, portable: boolean): string {
  const dirExpr = portable ? "path.dirname(fileURLToPath(import.meta.url))" : JSON.stringify(path.resolve(recoveryDir));
  return `#!/usr/bin/env node
// Standalone Syn Desktop Safe Mode offline recovery launcher (zero app.asar dependency).
// Sets process.noAsar = true and loads original-fs if ever executed under Electron (B2).
process.noAsar = true;
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

let fs = nodeFs;
if (process.versions && process.versions.electron) {
  try {
    const loaded = createRequire(import.meta.url)(["original", "fs"].join("-"));
    if (loaded && typeof loaded.lstatSync === "function") fs = loaded;
  } catch {}
}

const recoveryDir = ${dirExpr};
const statePath = path.join(recoveryDir, "desktop-state.json");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const relaunchAfter = args.includes("--relaunch");
const installIdx = args.indexOf("--install-dir");
const installOverride = installIdx >= 0 ? args[installIdx + 1] : null;
const waitPidIdx = args.indexOf("--wait-pid");
const waitPid = waitPidIdx >= 0 ? Number(args[waitPidIdx + 1]) : NaN;
const bootGuardIdx = args.indexOf("--boot-guard");
const bootGuardOverride = bootGuardIdx >= 0 ? args[bootGuardIdx + 1] : null;
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function resolveRef(baseDir, rawPath) {
  if (!rawPath) return "";
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, ...String(rawPath).replaceAll("\\\\", "/").split("/"));
}

function assertSafeInside(rootDir, relPath) {
  const root = path.resolve(rootDir);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("Invalid root directory: " + root);
  const realRoot = fs.realpathSync(root);
  const normalized = String(relPath).replaceAll("\\\\", "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) throw new Error("Unsafe relPath: " + relPath);
  const parts = normalized.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) throw new Error("Path traversal relPath: " + relPath);
  let cursor = root;
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) break;
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink()) throw new Error("Symlink forbidden: " + cursor);
    const realCur = fs.realpathSync(cursor);
    if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) throw new Error("Escaped root: " + relPath);
  }
  return path.resolve(root, ...parts);
}

function copyRegularDir(src, dest) {
  const srcStat = fs.lstatSync(src);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) throw new Error("Invalid unpacked backup dir");
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) throw new Error("Symlink forbidden in unpacked dir: " + entry.name);
    if (st.isDirectory()) copyRegularDir(from, to);
    else if (st.isFile()) fs.writeFileSync(to, fs.readFileSync(from), { mode: st.mode & 0o777 || 0o644 });
  }
}

function verifyAsarHeader(asarPath) {
  const buf = fs.readFileSync(asarPath);
  if (buf.length < 16) return { ok: false, reason: "truncated header" };
  const sizePickle = buf.readUInt32LE(0);
  const headerSize = buf.readUInt32LE(4);
  const headerPickle = buf.readUInt32LE(8);
  const strLen = buf.readUInt32LE(12);
  if (sizePickle !== 4 || headerSize < 8 || 8 + headerSize > buf.length || 4 + strLen > headerPickle) {
    return { ok: false, reason: "invalid pickle header" };
  }
  const parsed = JSON.parse(buf.subarray(16, 16 + strLen).toString("utf8"));
  if (!parsed || typeof parsed.files !== "object") return { ok: false, reason: "missing files index" };
  return { ok: true };
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}

if (Number.isSafeInteger(waitPid) && waitPid > 0) {
  const deadline = Date.now() + 30_000;
  while (isAlive(waitPid) && Date.now() < deadline) {
    await delay(150);
  }
  await delay(250);
}

function resolveCanonicalLockDir(targetInstall, asarRel) {
  let resolvedLockDir = path.dirname(statePath);
  if (targetInstall) {
    const resolvedLockInstall = path.resolve(targetInstall);
    const isMacBundle = asarRel === "Contents/Resources/app.asar" ||
      (/\\.app$/i.test(resolvedLockInstall) && (process.platform === "darwin" || fs.existsSync(path.join(resolvedLockInstall, "Contents"))));
    const isSourceTree = fs.existsSync(path.join(resolvedLockInstall, ".git")) ||
      (fs.existsSync(path.join(resolvedLockInstall, "src", "main", "main.ts")) && fs.existsSync(path.join(resolvedLockInstall, "package.json")));
    if (!isMacBundle && !isSourceTree) {
      resolvedLockDir = path.join(resolvedLockInstall, ".syn-recovery");
    }
  }
  return resolvedLockDir;
}

const FOREIGN_LOCK_TTL_MS = 10 * 60 * 1000;
const RECLAIM_LOCK_TTL_MS = 30 * 1000;
function isSameLockNamespace(existing) {
  if (typeof existing.ownerPlatform !== "string" || existing.ownerPlatform.toLowerCase() !== process.platform.toLowerCase()) return false;
  if (typeof existing.ownerHost === "string" && existing.ownerHost.trim()) {
    return existing.ownerHost.trim().toLowerCase() === os.hostname().trim().toLowerCase();
  }
  return true;
}
function tryReclaimStaleLock(targetLockPath, expectedToken) {
  const reclaimPath = targetLockPath + ".reclaim";
  let reclaimFd;
  try {
    try {
      reclaimFd = fs.openSync(reclaimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    } catch (e) {
      if (e && e.code === "EEXIST") {
        const st = fs.lstatSync(reclaimPath, { throwIfNoEntry: false });
        if (st && (Date.now() - st.mtimeMs) > RECLAIM_LOCK_TTL_MS) {
          try { fs.unlinkSync(reclaimPath); } catch {}
          reclaimFd = fs.openSync(reclaimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        } else return false;
      } else return false;
    }
    const curStat = fs.lstatSync(targetLockPath, { throwIfNoEntry: false });
    if (!curStat) return true;
    if (expectedToken !== null) {
      try {
        const cur = JSON.parse(fs.readFileSync(targetLockPath, "utf8"));
        if (!cur || cur.lockToken !== expectedToken) return false;
      } catch { return false; }
    } else if ((Date.now() - curStat.mtimeMs) < 5000) {
      return false;
    }
    fs.unlinkSync(targetLockPath);
    return true;
  } catch {
    return false;
  } finally {
    if (reclaimFd !== undefined) {
      try { fs.closeSync(reclaimFd); } catch {}
      try { fs.unlinkSync(reclaimPath); } catch {}
    }
  }
}

let activeLockPath = null;
let activeLockToken = null;
const releaseRecoveryLock = () => {
  if (!activeLockPath || !activeLockToken) return;
  const p = activeLockPath;
  const tok = activeLockToken;
  activeLockPath = null;
  activeLockToken = null;
  try {
    const cur = JSON.parse(fs.readFileSync(p, "utf8"));
    if (cur && cur.lockToken === tok) fs.unlinkSync(p);
  } catch {}
};
process.once("exit", releaseRecoveryLock);

function acquireRecoveryLock(targetLockDir) {
  const dirStat = fs.lstatSync(targetLockDir, { throwIfNoEntry: false });
  if (dirStat && dirStat.isSymbolicLink()) {
    console.error("Refusing symlink lock directory: " + targetLockDir);
    process.exit(1);
  }
  fs.mkdirSync(targetLockDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(targetLockDir, "desktop-upgrade.lock");
  const lockToken = randomUUID();
  const lockPayload = JSON.stringify({
    pid: process.pid,
    ownerPlatform: process.platform,
    ownerHost: os.hostname(),
    lockToken,
    acquiredAt: new Date().toISOString(),
  }) + "\\n";
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const lockTmp = lockPath + "." + lockToken + ".tmp";
    try {
      fs.writeFileSync(lockTmp, lockPayload, { mode: 0o600, flag: "wx" });
      try {
        fs.linkSync(lockTmp, lockPath);
        acquired = true;
      } catch (e) {
        const code = e && e.code;
        if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "ENOTSUP") {
          const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
          try { fs.writeFileSync(fd, lockPayload); } finally { fs.closeSync(fd); }
          acquired = true;
        } else if (code !== "EEXIST") {
          throw e;
        }
      }
    } finally {
      try { fs.unlinkSync(lockTmp); } catch {}
    }
    if (acquired) {
      activeLockPath = lockPath;
      activeLockToken = lockToken;
      return lockPath;
    }
    let stale = false;
    let staleToken = null;
    try {
      const st = fs.lstatSync(lockPath);
      const ageMs = Date.now() - st.mtimeMs;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch {}
      if (!existing) {
        stale = ageMs >= 5000;
      } else {
        staleToken = typeof existing.lockToken === "string" ? existing.lockToken : null;
        if (isSameLockNamespace(existing) && typeof existing.pid === "number") {
          stale = existing.pid !== process.pid && !isAlive(existing.pid);
        } else {
          stale = ageMs >= FOREIGN_LOCK_TTL_MS;
        }
      }
    } catch {
      stale = true;
    }
    if (stale && attempt === 0 && tryReclaimStaleLock(lockPath, staleToken)) continue;
    console.error("Another desktop upgrade/recovery operation holds desktop-upgrade.lock: " + lockPath);
    process.exit(1);
  }
}

let peekInstall = installOverride;
let peekAsarRel = null;
try {
  if (fs.existsSync(statePath)) {
    const peekState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const peekBackups = Array.isArray(peekState.backups) ? peekState.backups : [];
    const peekBackup = peekBackups.find((b) => b.backupId === peekState.lastGoodBackupId && b.rollbackEligible)
      ?? [...peekBackups].reverse().find((b) => b.rollbackEligible);
    if (!peekInstall) peekInstall = resolveRef(recoveryDir, (peekBackup && peekBackup.installDir) || peekState.installDir);
    peekAsarRel = (peekBackup && peekBackup.asarRelPath) || peekState.asarRelPath || null;
  }
} catch {}

let state;
let backup;
let installDir;
try {
for (let lockTry = 0; lockTry < 2; lockTry++) {
  const desiredLockDir = resolveCanonicalLockDir(peekInstall, peekAsarRel);
  const acquiredPath = acquireRecoveryLock(desiredLockDir);
  const nextState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const nextBackup = nextState.backups.find((b) => b.backupId === nextState.lastGoodBackupId && b.rollbackEligible)
    ?? [...nextState.backups].reverse().find((b) => b.rollbackEligible);
  if (!nextBackup) {
    console.error("No eligible desktop pair backup found in " + statePath);
    process.exit(1);
  }
  const nextInstallDir = path.resolve(installOverride || resolveRef(recoveryDir, nextBackup.installDir || nextState.installDir));
  const canonicalPath = path.join(resolveCanonicalLockDir(nextInstallDir, nextBackup.asarRelPath), "desktop-upgrade.lock");
  if (canonicalPath === acquiredPath) {
    state = nextState;
    backup = nextBackup;
    installDir = nextInstallDir;
    break;
  }
  releaseRecoveryLock();
  if (lockTry === 1) {
    console.error("Desktop recovery target changed during lock acquisition: " + nextInstallDir);
    process.exit(1);
  }
  peekInstall = nextInstallDir;
  peekAsarRel = nextBackup.asarRelPath || null;
}
const backupDir = resolveRef(recoveryDir, backup.backupDir);
if (fs.existsSync(path.join(installDir, ".git")) || (fs.existsSync(path.join(installDir, "src", "main", "main.ts")) && fs.existsSync(path.join(installDir, "package.json")))) {
  console.error("Refusing to modify a source/git directory: " + installDir);
  process.exit(1);
}
const backupExe = assertSafeInside(backupDir, backup.exeRelPath);
const backupAsar = assertSafeInside(backupDir, backup.asarRelPath);
if (sha256(backupExe) !== backup.exeSha256 || sha256(backupAsar) !== backup.asarSha256) {
  console.error("Backup digest verification failed");
  process.exit(1);
}
const check = verifyAsarHeader(backupAsar);
if (!check.ok) {
  console.error("Backup ASAR integrity failed: " + check.reason);
  process.exit(1);
}
const targetExe = assertSafeInside(installDir, backup.exeRelPath);
const targetAsar = assertSafeInside(installDir, backup.asarRelPath);
const unpackedRel = backup.unpackedRelPath || (backup.asarRelPath + ".unpacked");
const targetUnpacked = assertSafeInside(installDir, unpackedRel);
const backupUnpacked = backup.unpackedRelPath ? assertSafeInside(backupDir, backup.unpackedRelPath) : null;
const bootAppRel = backup.bootAppRelPath || backup.asarRelPath.replace(/app\\.asar$/, "app");
const targetBootApp = bootAppRel !== backup.asarRelPath ? assertSafeInside(installDir, bootAppRel) : null;
const backupBootApp = backup.bootAppRelPath ? assertSafeInside(backupDir, backup.bootAppRelPath) : null;

if (dryRun) {
  console.log(JSON.stringify({ ok: true, dryRun: true, backupId: backup.backupId, version: backup.version, installDir }, null, 2));
  process.exit(0);
}

fs.mkdirSync(path.dirname(targetAsar), { recursive: true });
for (const liveFile of [targetExe, targetAsar]) {
  if (!fs.existsSync(liveFile)) continue;
  let opened = false;
  for (let i = 0; i < 10; i++) {
    try {
      const fd = fs.openSync(liveFile, fs.constants.O_RDWR);
      fs.closeSync(fd);
      opened = true;
      break;
    } catch (e) {
      if (i < 9) await delay(200);
      else throw e;
    }
  }
  if (!opened) throw new Error("Target file remained locked: " + liveFile);
}

const token = randomUUID().slice(0, 8);
const stageExe = targetExe + ".syn-recover-" + token;
const stageAsar = targetAsar + ".syn-recover-" + token;
const stageUnpacked = targetUnpacked + ".syn-recover-" + token;
const stageBootApp = targetBootApp ? targetBootApp + ".syn-recover-" + token : null;
const prevExe = targetExe + ".syn-prev-" + token;
const prevAsar = targetAsar + ".syn-prev-" + token;
const prevUnpacked = targetUnpacked + ".syn-prev-" + token;
const prevBootApp = targetBootApp ? targetBootApp + ".syn-prev-" + token : null;
const now = new Date().toISOString();
const stateTmp = statePath + "." + randomUUID() + ".tmp";
let swappedExe = false, swappedAsar = false, swappedUnpacked = false, swappedBootApp = false;
function saveRecoveryState(ok) {
  const nextState = {
    ...state,
    previousVersion: ok ? state.activeVersion : state.previousVersion,
    activeVersion: ok ? backup.version : null,
    exeRelPath: backup.exeRelPath,
    asarRelPath: backup.asarRelPath,
    activeExeSha256: ok ? backup.exeSha256 : null,
    activeAsarSha256: ok ? backup.asarSha256 : null,
    history: [
      ...(Array.isArray(state.history) ? state.history : []),
      {
        action: "rollback",
        version: backup.version,
        fromVersion: state.activeVersion ?? null,
        backupId: backup.backupId,
        exeSha256: backup.exeSha256,
        asarSha256: backup.asarSha256,
        ok, rolledBack: ok,
        note: "offline desktop-recovery.mjs",
        at: now,
      },
    ].slice(-50),
    updatedAt: now,
  };
  fs.writeFileSync(stateTmp, JSON.stringify(nextState, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(stateTmp, statePath);
}
let hadExe = false, hadAsar = false, hadUnpacked = false, hadBootApp = false;

try {
  fs.copyFileSync(backupExe, stageExe);
  fs.copyFileSync(backupAsar, stageAsar);
  if (backupUnpacked && fs.existsSync(backupUnpacked)) copyRegularDir(backupUnpacked, stageUnpacked);
  if (backupBootApp && stageBootApp && fs.existsSync(backupBootApp)) copyRegularDir(backupBootApp, stageBootApp);

  if (fs.existsSync(targetExe)) { fs.renameSync(targetExe, prevExe); hadExe = true; }
  fs.renameSync(stageExe, targetExe);
  swappedExe = true;

  if (fs.existsSync(targetAsar)) { fs.renameSync(targetAsar, prevAsar); hadAsar = true; }
  fs.renameSync(stageAsar, targetAsar);
  swappedAsar = true;

  if (fs.existsSync(targetUnpacked)) { fs.renameSync(targetUnpacked, prevUnpacked); hadUnpacked = true; }
  if (backupUnpacked && fs.existsSync(stageUnpacked)) { fs.renameSync(stageUnpacked, targetUnpacked); }
  swappedUnpacked = true;

  if (targetBootApp && (fs.existsSync(targetBootApp) || (backupBootApp && stageBootApp && fs.existsSync(stageBootApp)))) {
    if (fs.existsSync(targetBootApp)) { fs.renameSync(targetBootApp, prevBootApp); hadBootApp = true; }
    if (backupBootApp && stageBootApp && fs.existsSync(stageBootApp)) { fs.renameSync(stageBootApp, targetBootApp); }
    swappedBootApp = true;
  }

  if (sha256(targetExe) !== backup.exeSha256 || sha256(targetAsar) !== backup.asarSha256) {
    throw new Error("Post-recovery digest verification failed");
  }

  saveRecoveryState(true);
} catch (err) {
  const failures = [];
  for (const [live, prev, moved, installed] of [
    [targetBootApp, prevBootApp, hadBootApp, swappedBootApp],
    [targetUnpacked, prevUnpacked, hadUnpacked, swappedUnpacked],
    [targetAsar, prevAsar, hadAsar, swappedAsar],
    [targetExe, prevExe, hadExe, swappedExe],
  ]) {
    try {
      if (installed) fs.rmSync(live, { recursive: true, force: true });
      if (moved) fs.renameSync(prev, live);
    } catch { failures.push(live); }
  }
  for (const tmp of [stateTmp, stageExe, stageAsar, stageUnpacked, stageBootApp]) {
    if (tmp) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
  if (failures.length) {
    try { saveRecoveryState(false); }
    catch (saveErr) {
      console.error("Recording incomplete rollback failed:", String(saveErr));
      try { fs.rmSync(stateTmp, { force: true }); } catch {}
    }
  }
  const outcome = failures.length ? "rollback incomplete, originals retained: " + failures.join(", ") : "rolled back";
  console.error("Recovery failed (" + outcome + "): " + (err && err.message ? err.message : String(err)));
  process.exit(1);
}

// B2: Best-effort cleanup of .syn-prev slots AFTER verified swap — never reverts a verified rollback!
for (const old of [prevExe, prevAsar, prevUnpacked, prevBootApp]) {
  if (old) try { fs.rmSync(old, { recursive: true, force: true }); } catch {}
}

for (const guardPath of [bootGuardOverride, path.join(recoveryDir, "desktop-boot-guard.json")].filter(Boolean)) {
  if (fs.existsSync(guardPath)) {
    const guardTmp = guardPath + "." + randomUUID() + ".tmp";
    fs.writeFileSync(guardTmp, JSON.stringify({
      schemaVersion: 1,
      inFlightBootAt: null,
      uncleanBootTimestamps: [],
      lastHealthyAt: now,
      lastSafeModeAt: null,
      lastSafeModeReason: null,
    }, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(guardTmp, guardPath);
  }
}

if (relaunchAfter && fs.existsSync(targetExe)) {
  const child = spawn(targetExe, [], { detached: true, stdio: "ignore" });
  child.unref();
}

console.log(JSON.stringify({ ok: true, restoredVersion: backup.version, backupId: backup.backupId, installDir, relaunched: relaunchAfter }, null, 2));
} finally {
  releaseRecoveryLock();
}
`;
}

// Both PowerShell entry points must serialize the entire stale check and
// replacement. The file remains the long-lived lock during the upgrade.
function withDesktopLockMutex(body: string): string {
  return `$LockMutex = [System.Threading.Mutex]::new($false, 'Global\\SynV2.DesktopUpgrade.Lock')
$MutexHeld = $false
try {
  try {
    $MutexHeld = $LockMutex.WaitOne(15000)
  } catch [System.Threading.AbandonedMutexException] {
    $MutexHeld = $true
  }
  if (-not $MutexHeld) { throw "Timed out waiting for desktop-upgrade.lock" }
${body}
} finally {
  try {
    if ($MutexHeld) { $LockMutex.ReleaseMutex() }
  } finally {
    $LockMutex.Dispose()
  }
}`;
}

export const acquireDesktopLockPs1 = `if ([string]::IsNullOrWhiteSpace($LockDir)) { $LockDir = $RecoveryDir }
[System.IO.Directory]::CreateDirectory($LockDir) | Out-Null
$LockPath = Join-Path $LockDir "desktop-upgrade.lock"
$LockToken = [System.Guid]::NewGuid().ToString("N")
$LockAcquired = $false
${withDesktopLockMutex(`  if ((Test-Path -LiteralPath $LockDir) -and ((Get-Item -LiteralPath $LockDir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw "Refusing reparse-point lock directory: $LockDir" }
  for ($lockAttempt = 0; $lockAttempt -lt 2; $lockAttempt++) {
    try {
      $LockPayload = (@{ pid = $PID; ownerPlatform = "win32"; ownerHost = $env:COMPUTERNAME; lockToken = $LockToken; acquiredAt = [DateTime]::UtcNow.ToString("o") } | ConvertTo-Json -Compress) + [Environment]::NewLine
      $LockStream = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $Bytes = [System.Text.Encoding]::UTF8.GetBytes($LockPayload)
        $LockStream.Write($Bytes, 0, $Bytes.Length)
      } finally {
        $LockStream.Close()
      }
      $LockAcquired = $true
      break
    } catch {
      $LockStale = $false
      $StaleToken = $null
      if (Test-Path -LiteralPath $LockPath) {
        $LockAgeMs = ((Get-Date) - (Get-Item -LiteralPath $LockPath).LastWriteTime).TotalMilliseconds
        try {
          $ExistingLock = Get-Content -LiteralPath $LockPath -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($null -ne $ExistingLock.lockToken) { $StaleToken = $ExistingLock.lockToken.ToString() }
          $SamePlatform = ($null -ne $ExistingLock.ownerPlatform) -and ($ExistingLock.ownerPlatform.ToString().ToLowerInvariant() -eq "win32")
          $SameHost = ($null -eq $ExistingLock.ownerHost) -or [string]::IsNullOrWhiteSpace($ExistingLock.ownerHost.ToString()) -or ($ExistingLock.ownerHost.ToString().ToLowerInvariant() -eq $env:COMPUTERNAME.ToLowerInvariant())
          if ($SamePlatform -and $SameHost -and $ExistingLock.pid) {
            $Proc = Get-Process -Id ([int]$ExistingLock.pid) -ErrorAction SilentlyContinue
            if ($null -eq $Proc) { $LockStale = $true }
          } else {
            # Foreign OS namespace (e.g. WSL Node) or missing ownerPlatform: fail closed until 10m TTL.
            $LockStale = $LockAgeMs -gt 600000
          }
        } catch {
          $LockStale = $LockAgeMs -gt 5000
        }
      } else {
        $LockStale = $true
      }
      if ($LockStale -and $lockAttempt -eq 0) {
        # Share the exact .reclaim sidecar protocol with Node so PowerShell never unlinks a freshly acquired Node lock.
        $ReclaimPath = "$LockPath.reclaim"
        $ReclaimStream = $null
        $Reclaimed = $false
        try {
          try {
            $ReclaimStream = [System.IO.File]::Open($ReclaimPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
          } catch {
            if ((Test-Path -LiteralPath $ReclaimPath) -and (((Get-Date) - (Get-Item -LiteralPath $ReclaimPath).LastWriteTime).TotalMilliseconds -gt 30000)) {
              Remove-Item -LiteralPath $ReclaimPath -Force -ErrorAction SilentlyContinue
              try {
                $ReclaimStream = [System.IO.File]::Open($ReclaimPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
              } catch { $ReclaimStream = $null }
            }
          }
          if ($null -ne $ReclaimStream) {
            if (-not (Test-Path -LiteralPath $LockPath)) {
              $Reclaimed = $true
            } else {
              $CanDelete = $false
              if ($null -ne $StaleToken) {
                try {
                  $CurCheck = Get-Content -LiteralPath $LockPath -Raw -Encoding UTF8 | ConvertFrom-Json
                  if ($null -ne $CurCheck.lockToken -and $CurCheck.lockToken.ToString() -eq $StaleToken) { $CanDelete = $true }
                } catch {}
              } else {
                $CurAgeMs = ((Get-Date) - (Get-Item -LiteralPath $LockPath).LastWriteTime).TotalMilliseconds
                if ($CurAgeMs -ge 5000) { $CanDelete = $true }
              }
              if ($CanDelete) {
                Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue
                $Reclaimed = $true
              }
            }
          }
        } finally {
          if ($null -ne $ReclaimStream) {
            $ReclaimStream.Close()
            Remove-Item -LiteralPath $ReclaimPath -Force -ErrorAction SilentlyContinue
          }
        }
        if ($Reclaimed) { continue }
      }
      throw "Another desktop upgrade/recovery operation holds desktop-upgrade.lock: $LockPath"
    }
  }`)}
`;
export const releaseDesktopLockPs1 = withDesktopLockMutex(`  if ($LockAcquired -and (Test-Path -LiteralPath $LockPath)) {
    try {
      $CurLock = Get-Content -LiteralPath $LockPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($CurLock.lockToken -eq $LockToken) { Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue }
    } catch { Write-Warning "Unable to release desktop lock: $_" }
  }`);

/**
 * B2 / N6: Generates a pure Windows PowerShell recovery script (`desktop-recovery.ps1`)
 * that runs completely outside `installDir` (via `powershell.exe`), requiring ZERO Node.js
 * and ZERO self-locking of `syn-v2.exe`, using only Wait-Process (never killing any process).
 */
function buildWindowsRecoveryPs1(): string {
  return `# Standalone Syn Desktop Safe Mode Windows Recovery Script (zero Node / app.asar / syn-v2.exe dependency)
param(
  [int]$WaitPid = 0,
  [string]$InstallDir = "",
  [string]$BootGuardPath = "",
  [switch]$Relaunch,
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$RecoveryDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$StatePath = Join-Path $RecoveryDir "desktop-state.json"

function Resolve-PortablePath([string]$BaseDir, [string]$RawPath) {
  if ([string]::IsNullOrWhiteSpace($RawPath)) { return "" }
  if ([System.IO.Path]::IsPathRooted($RawPath)) { return [System.IO.Path]::GetFullPath($RawPath) }
  return [System.IO.Path]::GetFullPath((Join-Path $BaseDir ($RawPath.Replace('/', '\\'))))
}

function Assert-SafeInside([string]$RootDir, [string]$RelPath) {
  $Root = [System.IO.Path]::GetFullPath($RootDir)
  $RootItem = Get-Item -LiteralPath $Root -Force
  if ($RootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    throw "Root directory must not be a symlink/junction: $Root"
  }
  $Norm = $RelPath.Replace('\\', '/')
  if ([string]::IsNullOrWhiteSpace($Norm) -or $Norm.StartsWith("/") -or $Norm -match '^[A-Za-z]:') {
    throw "Unsafe relative path: $RelPath"
  }
  $Parts = $Norm.Split('/')
  foreach ($Seg in $Parts) {
    if ([string]::IsNullOrWhiteSpace($Seg) -or $Seg -eq "." -or $Seg -eq "..") {
      throw "Path traversal rejected: $RelPath"
    }
  }
  $Cursor = $Root
  foreach ($Seg in $Parts) {
    $Cursor = Join-Path $Cursor $Seg
    if (Test-Path -LiteralPath $Cursor) {
      $Item = Get-Item -LiteralPath $Cursor -Force
      if ($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw "Symlink/junction forbidden: $Cursor"
      }
    }
  }
  $Full = [System.IO.Path]::GetFullPath((Join-Path $Root ($Norm.Replace('/', '\\'))))
  if ($Full -ne $Root -and -not $Full.StartsWith($Root + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Path escaped root: $RelPath"
  }
  return $Full
}

function Test-AsarHeader([string]$AsarPath) {
  $Bytes = [System.IO.File]::ReadAllBytes($AsarPath)
  if ($Bytes.Length -lt 16) { throw "ASAR header truncated" }
  $SizePickle = [System.BitConverter]::ToUInt32($Bytes, 0)
  $HeaderSize = [System.BitConverter]::ToUInt32($Bytes, 4)
  $HeaderPickle = [System.BitConverter]::ToUInt32($Bytes, 8)
  $StrLen = [System.BitConverter]::ToUInt32($Bytes, 12)
  if ($SizePickle -ne 4 -or $HeaderSize -lt 8 -or (8 + $HeaderSize) -gt $Bytes.Length -or $HeaderPickle -gt ($HeaderSize - 4) -or (4 + $StrLen) -gt $HeaderPickle -or (16 + $StrLen) -gt (8 + $HeaderSize)) {
    throw "ASAR pickle header invalid"
  }
  $JsonText = [System.Text.Encoding]::UTF8.GetString($Bytes, 16, [int]$StrLen)
  $Parsed = $JsonText | ConvertFrom-Json
  if ($null -eq $Parsed.files) { throw "ASAR header missing files index" }
}

if ($WaitPid -gt 0) {
  try { Wait-Process -Id $WaitPid -Timeout 30 -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Milliseconds 350
}

$LockDir = $RecoveryDir
$ResolvedLockInstall = ""
if ($InstallDir) {
  $ResolvedLockInstall = [System.IO.Path]::GetFullPath($InstallDir)
} elseif (Test-Path -LiteralPath $StatePath) {
  try {
    $PeekState = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $PeekBackup = $PeekState.backups | Where-Object { $_.backupId -eq $PeekState.lastGoodBackupId -and $_.rollbackEligible } | Select-Object -First 1
    if ($null -eq $PeekBackup) {
      $PeekBackup = @($PeekState.backups | Where-Object { $_.rollbackEligible }) | Select-Object -Last 1
    }
    if ($null -ne $PeekBackup -and -not [string]::IsNullOrWhiteSpace($PeekBackup.installDir)) {
      $ResolvedLockInstall = Resolve-PortablePath $RecoveryDir ($PeekBackup.installDir)
    } elseif (-not [string]::IsNullOrWhiteSpace($PeekState.installDir)) {
      $ResolvedLockInstall = Resolve-PortablePath $RecoveryDir ($PeekState.installDir)
    }
  } catch {}
}
if (-not [string]::IsNullOrWhiteSpace($ResolvedLockInstall)) {
  $IsForbiddenLockTarget = (Test-Path -LiteralPath (Join-Path $ResolvedLockInstall ".git")) -or ((Test-Path -LiteralPath (Join-Path $ResolvedLockInstall "src\\main\\main.ts")) -and (Test-Path -LiteralPath (Join-Path $ResolvedLockInstall "package.json")))
  $LockTargetOk = (-not $IsForbiddenLockTarget) -and (Test-Path -LiteralPath $ResolvedLockInstall -PathType Container) -and -not ((Get-Item -LiteralPath $ResolvedLockInstall -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)
  if ($LockTargetOk) {
    $CandidateLockDir = Join-Path $ResolvedLockInstall ".syn-recovery"
    if ((Test-Path -LiteralPath $CandidateLockDir) -and ((Get-Item -LiteralPath $CandidateLockDir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      throw "Recovery directory must not be a symlink/junction: $CandidateLockDir"
    }
    $LockDir = $CandidateLockDir
  }
}

${acquireDesktopLockPs1}

try {
$State = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
$Backup = $State.backups | Where-Object { $_.backupId -eq $State.lastGoodBackupId -and $_.rollbackEligible } | Select-Object -First 1
if ($null -eq $Backup) {
  $Backup = @($State.backups | Where-Object { $_.rollbackEligible }) | Select-Object -Last 1
}
if ($null -eq $Backup) { throw "No eligible desktop pair backup found in $StatePath" }

$TargetInstall = if ($InstallDir) { [System.IO.Path]::GetFullPath($InstallDir) } else { Resolve-PortablePath $RecoveryDir ($Backup.installDir) }
$BackupDir = Resolve-PortablePath $RecoveryDir ($Backup.backupDir)

if ((Test-Path -LiteralPath (Join-Path $TargetInstall ".git")) -or ((Test-Path -LiteralPath (Join-Path $TargetInstall "src\\main\\main.ts")) -and (Test-Path -LiteralPath (Join-Path $TargetInstall "package.json")))) {
  throw "Refusing to modify a source/git directory: $TargetInstall"
}

$CanonicalLockDir = Join-Path $TargetInstall ".syn-recovery"
if ((Test-Path -LiteralPath $CanonicalLockDir) -and ((Get-Item -LiteralPath $CanonicalLockDir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
  throw "Recovery directory must not be a symlink/junction: $CanonicalLockDir"
}
$CanonicalLockPath = [System.IO.Path]::GetFullPath((Join-Path $CanonicalLockDir "desktop-upgrade.lock"))
if (-not [System.String]::Equals([System.IO.Path]::GetFullPath($LockPath), $CanonicalLockPath, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Desktop recovery target changed during lock acquisition: $TargetInstall (held=$LockPath expected=$CanonicalLockPath)"
}

$BackupExe = Assert-SafeInside $BackupDir $Backup.exeRelPath
$BackupAsar = Assert-SafeInside $BackupDir $Backup.asarRelPath
$ExeHash = (Get-FileHash -LiteralPath $BackupExe -Algorithm SHA256).Hash.ToLowerInvariant()
$AsarHash = (Get-FileHash -LiteralPath $BackupAsar -Algorithm SHA256).Hash.ToLowerInvariant()
if ($ExeHash -ne $Backup.exeSha256 -or $AsarHash -ne $Backup.asarSha256) {
  throw "Backup SHA-256 verification failed"
}
Test-AsarHeader $BackupAsar

$TargetExe = Assert-SafeInside $TargetInstall $Backup.exeRelPath
$TargetAsar = Assert-SafeInside $TargetInstall $Backup.asarRelPath
$UnpackedRel = if ($Backup.unpackedRelPath) { $Backup.unpackedRelPath } else { $Backup.asarRelPath + ".unpacked" }
$TargetUnpacked = Assert-SafeInside $TargetInstall $UnpackedRel
$BackupUnpacked = if ($Backup.unpackedRelPath) { Assert-SafeInside $BackupDir $Backup.unpackedRelPath } else { "" }
$BootAppRel = if ($Backup.bootAppRelPath) { $Backup.bootAppRelPath } else { $Backup.asarRelPath -replace 'app\\.asar$', 'app' }
$TargetBootApp = if ($BootAppRel -ne $Backup.asarRelPath) { Assert-SafeInside $TargetInstall $BootAppRel } else { "" }
$BackupBootApp = if ($Backup.bootAppRelPath) { Assert-SafeInside $BackupDir $Backup.bootAppRelPath } else { "" }

if ($DryRun) {
  Write-Output (@{ ok = $true; dryRun = $true; backupId = $Backup.backupId; version = $Backup.version; installDir = $TargetInstall } | ConvertTo-Json -Compress)
  exit 0
}

$Token = [System.Guid]::NewGuid().ToString("N").Substring(0, 8)
$StageExe = "$TargetExe.syn-recover-$Token"
$StageAsar = "$TargetAsar.syn-recover-$Token"
$StageUnpacked = "$TargetUnpacked.syn-recover-$Token"
$StageBootApp = if ($TargetBootApp) { "$TargetBootApp.syn-recover-$Token" } else { "" }
$PrevExe = "$TargetExe.syn-prev-$Token"
$PrevAsar = "$TargetAsar.syn-prev-$Token"
$PrevUnpacked = "$TargetUnpacked.syn-prev-$Token"
$PrevBootApp = if ($TargetBootApp) { "$TargetBootApp.syn-prev-$Token" } else { "" }

$StateTmp = "$StatePath.$Token.tmp"
$SwappedExe = $false; $SwappedAsar = $false; $SwappedUnpacked = $false; $SwappedBootApp = $false
$HadExe = $false; $HadAsar = $false; $HadUnpacked = $false; $HadBootApp = $false

# Wait briefly for Windows NTFS handle release after target PID exit
foreach ($LiveFile in @($TargetExe, $TargetAsar)) {
  if (-not (Test-Path -LiteralPath $LiveFile)) { continue }
  $Ready = $false
  for ($i = 0; $i -lt 15; $i++) {
    try {
      $Stream = [System.IO.File]::Open($LiveFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $Stream.Close()
      $Ready = $true
      break
    } catch {
      Start-Sleep -Milliseconds 250
    }
  }
  if (-not $Ready) { throw "Target file remained locked: $LiveFile" }
}

$NowIso = [DateTime]::UtcNow.ToString("o")
function Save-RecoveryState([bool]$Complete) {
  $Next = $State.PSObject.Copy()
  if ($Complete) { $Next.previousVersion = $State.activeVersion }
  $Next.activeVersion = if ($Complete) { $Backup.version } else { $null }
  $Next.exeRelPath = $Backup.exeRelPath
  $Next.asarRelPath = $Backup.asarRelPath
  $Next.activeExeSha256 = if ($Complete) { $Backup.exeSha256 } else { $null }
  $Next.activeAsarSha256 = if ($Complete) { $Backup.asarSha256 } else { $null }
  $Next.updatedAt = $NowIso
  $HistoryEntry = [PSCustomObject]@{
    action = "rollback"
    version = $Backup.version
    fromVersion = $State.activeVersion
    backupId = $Backup.backupId
    exeSha256 = $Backup.exeSha256
    asarSha256 = $Backup.asarSha256
    ok = $Complete
    rolledBack = $Complete
    note = "offline desktop-recovery.ps1"
    at = $NowIso
  }
  $Next.history = @(@($Next.history) + @($HistoryEntry) | Select-Object -Last 50)
  [System.IO.File]::WriteAllText($StateTmp, ($Next | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $StateTmp -Destination $StatePath -Force
}

try {
  $AsarParent = Split-Path -Parent $TargetAsar
  if (-not (Test-Path -LiteralPath $AsarParent)) { New-Item -ItemType Directory -Path $AsarParent -Force | Out-Null }
  Copy-Item -LiteralPath $BackupExe -Destination $StageExe -Force
  Copy-Item -LiteralPath $BackupAsar -Destination $StageAsar -Force
  if ($BackupUnpacked -and (Test-Path -LiteralPath $BackupUnpacked)) {
    Copy-Item -LiteralPath $BackupUnpacked -Destination $StageUnpacked -Recurse -Force
  }
  if ($BackupBootApp -and $StageBootApp -and (Test-Path -LiteralPath $BackupBootApp)) {
    Copy-Item -LiteralPath $BackupBootApp -Destination $StageBootApp -Recurse -Force
  }

  if (Test-Path -LiteralPath $TargetExe) { Move-Item -LiteralPath $TargetExe -Destination $PrevExe -Force; $HadExe = $true }
  Move-Item -LiteralPath $StageExe -Destination $TargetExe -Force
  $SwappedExe = $true

  if (Test-Path -LiteralPath $TargetAsar) { Move-Item -LiteralPath $TargetAsar -Destination $PrevAsar -Force; $HadAsar = $true }
  Move-Item -LiteralPath $StageAsar -Destination $TargetAsar -Force
  $SwappedAsar = $true

  if (Test-Path -LiteralPath $TargetUnpacked) { Move-Item -LiteralPath $TargetUnpacked -Destination $PrevUnpacked -Force; $HadUnpacked = $true }
  if ($BackupUnpacked -and (Test-Path -LiteralPath $StageUnpacked)) { Move-Item -LiteralPath $StageUnpacked -Destination $TargetUnpacked -Force }
  $SwappedUnpacked = $true

  if ($TargetBootApp -and ((Test-Path -LiteralPath $TargetBootApp) -or ($BackupBootApp -and $StageBootApp -and (Test-Path -LiteralPath $StageBootApp)))) {
    if (Test-Path -LiteralPath $TargetBootApp) { Move-Item -LiteralPath $TargetBootApp -Destination $PrevBootApp -Force; $HadBootApp = $true }
    if ($BackupBootApp -and $StageBootApp -and (Test-Path -LiteralPath $StageBootApp)) { Move-Item -LiteralPath $StageBootApp -Destination $TargetBootApp -Force }
    $SwappedBootApp = $true
  }

  $FinalExeHash = (Get-FileHash -LiteralPath $TargetExe -Algorithm SHA256).Hash.ToLowerInvariant()
  $FinalAsarHash = (Get-FileHash -LiteralPath $TargetAsar -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($FinalExeHash -ne $Backup.exeSha256 -or $FinalAsarHash -ne $Backup.asarSha256) {
    throw "Post-recovery SHA-256 verification failed"
  }

  Save-RecoveryState $true
} catch {
  $Failure = $_
  $Incomplete = @()
  foreach ($Part in @(
    @{ Live=$TargetBootApp; Prev=$PrevBootApp; Had=$HadBootApp; Swapped=$SwappedBootApp }
    @{ Live=$TargetUnpacked; Prev=$PrevUnpacked; Had=$HadUnpacked; Swapped=$SwappedUnpacked }
    @{ Live=$TargetAsar; Prev=$PrevAsar; Had=$HadAsar; Swapped=$SwappedAsar }
    @{ Live=$TargetExe; Prev=$PrevExe; Had=$HadExe; Swapped=$SwappedExe }
  )) {
    try {
      if ($Part.Swapped -and (Test-Path -LiteralPath $Part.Live)) {
        Remove-Item -LiteralPath $Part.Live -Recurse -Force
      }
      if ($Part.Had) { Move-Item -LiteralPath $Part.Prev -Destination $Part.Live -Force }
    } catch { $Incomplete += $Part.Live }
  }
  foreach ($Tmp in @($StateTmp, $StageExe, $StageAsar, $StageUnpacked, $StageBootApp)) {
    if ($Tmp -and (Test-Path -LiteralPath $Tmp)) { Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($Incomplete.Count) {
    try { Save-RecoveryState $false } catch {
      Write-Warning "Recording incomplete rollback failed: $_"
      Remove-Item -LiteralPath $StateTmp -Force -ErrorAction SilentlyContinue
    }
    throw "Recovery failed, rollback incomplete, originals retained: $($Incomplete -join ', '). $Failure"
  }
  throw $Failure
}

# Best-effort cleanup of .syn-prev slots AFTER verified swap (never triggers rollback)
foreach ($Old in @($PrevExe, $PrevAsar, $PrevUnpacked, $PrevBootApp)) {
  if ($Old -and (Test-Path -LiteralPath $Old)) { Remove-Item -LiteralPath $Old -Recurse -Force -ErrorAction SilentlyContinue }
}

foreach ($Guard in @($BootGuardPath, (Join-Path $RecoveryDir "desktop-boot-guard.json"))) {
  if ($Guard -and (Test-Path -LiteralPath $Guard)) {
    $GuardObj = [PSCustomObject]@{
      schemaVersion = 1
      inFlightBootAt = $null
      uncleanBootTimestamps = @()
      lastHealthyAt = $NowIso
      lastSafeModeAt = $null
      lastSafeModeReason = $null
    }
    $GuardTmp = "$Guard.$Token.tmp"
    [System.IO.File]::WriteAllText($GuardTmp, ($GuardObj | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $GuardTmp -Destination $Guard -Force
  }
}

$Relaunch = $Relaunch -and ((Get-Process -Id $PID).SessionId -gt 0)
if ($Relaunch -and (Test-Path -LiteralPath $TargetExe)) {
  Start-Process -FilePath $TargetExe -WorkingDirectory $TargetInstall
}
} finally {
${releaseDesktopLockPs1}
}
Write-Output (@{ ok = $true; restoredVersion = $Backup.version; backupId = $Backup.backupId; installDir = $TargetInstall; relaunched = [bool]$Relaunch } | ConvertTo-Json -Compress)
`;
}

export function writeDesktopRecoveryLaunchersInDir(
  recoveryDir: string,
  opts: { portable: boolean },
): { mjsPath: string; ps1Path: string } {
  const dir = path.resolve(recoveryDir);
  const mjsPath = path.join(dir, "desktop-recovery.mjs");
  const ps1Path = path.join(dir, "desktop-recovery.ps1");
  atomicWriteFile(mjsPath, buildNodeRecoveryScript(dir, opts.portable), 0o700);
  atomicWriteFile(ps1Path, buildWindowsRecoveryPs1(), 0o600);
  return { mjsPath, ps1Path };
}

/**
 * Writes BOTH standalone zero-dependency offline recovery launchers (`desktop-recovery.mjs` and
 * Windows `desktop-recovery.ps1`) under `<dataDir>/upgrade/` (and optionally `<installDir>/.syn-recovery/`).
 */
export function writeDesktopRecoveryLauncher(dataDir: string, opts: { recoveryDir?: string; portable?: boolean } = {}): string {
  const dir = opts.recoveryDir ? path.resolve(opts.recoveryDir) : upgradeRoot(dataDir);
  const { mjsPath } = writeDesktopRecoveryLaunchersInDir(dir, { portable: Boolean(opts.portable) });
  return mjsPath;
}
