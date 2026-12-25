import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSyntheticAsar, sha256File, writeDesktopBundle } from "./desktopPairFixture";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import {
  acquireDesktopInstanceLock,
  adoptDesktopBaseline,
  applyDesktopPair,
  computeDirectoryTreeDigest,
  desktopInstallRecoveryDir,
  desktopRecoveryPs1Path,
  DesktopUpgradeError,
  detectDesktopFileLocks,
  formatDesktopRecoveryCommand,
  readDesktopUpgradeState,
  releaseDesktopInstanceLock,
  rollbackDesktopPair,
  setDesktopUpgradeRawFsForTest,
  verifyAsarIntegrity,
} from "../src/shared/desktopUpgrade";
import {
  buildSafeModeDataUrl,
  buildSafeModeHtml,
  canUseDetachedSelfRecovery,
  evaluateDesktopBoot,
  executeSafeModeRollback,
  markBootHealthy,
  prepareDetachedSafeModeRecovery,
  readBootGuardState,
  resolveDesktopInstallDir,
  safeModePreloadPath,
} from "../src/main/safeMode";
import { startKernel } from "../src/kernel/server";
import { RemoteKernelClient } from "../src/shared/remoteClient";

describe("Stage 5c — Desktop Paired Self-Upgrade (D2/D3), Safe Mode Recovery & G4", () => {
  let root: string;
  let dataDir: string;
  let installDir: string;
  let pkgV1: string;
  let pkgV2: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-stage5c-"));
    dataDir = path.join(root, "data");
    installDir = path.join(root, "install");
    pkgV1 = path.join(root, "pkg-v1");
    pkgV2 = path.join(root, "pkg-v2");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeDesktopBundle(installDir, "0.2.5", { includeUnpacked: true });
    writeDesktopBundle(pkgV1, "0.2.5", { includeUnpacked: true, writeManifest: true });
    writeDesktopBundle(pkgV2, "0.2.6", { includeUnpacked: true, writeManifest: true });
  });

  afterEach(() => {
    setDesktopUpgradeRawFsForTest(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("5c-1: verifyAsarIntegrity accepts valid ASAR and rejects truncated, corrupt, traversal, out-of-bounds, and bit-flipped payloads", () => {
    const validPath = path.join(root, "valid.asar");
    const validBuf = buildSyntheticAsar({
      "package.json": '{"name":"syn-v2"}',
      "dist/main/main.cjs": "console.log('syn');",
    });
    fs.writeFileSync(validPath, validBuf);
    const ok = verifyAsarIntegrity(validPath, { requiredEntries: ["package.json", "dist/main/main.cjs"] });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.fileCount).toBe(2);
      expect(ok.verifiedPayloadEntries).toBe(2);
    }

    // Missing required entry
    const missing = verifyAsarIntegrity(validPath, { requiredEntries: ["dist/renderer/missing.html"] });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_REQUIRED_ENTRY");

    // Truncated header
    const truncPath = path.join(root, "trunc.asar");
    fs.writeFileSync(truncPath, Buffer.from("short"));
    const trunc = verifyAsarIntegrity(truncPath);
    expect(trunc.ok).toBe(false);
    if (!trunc.ok) expect(trunc.code).toBe("TRUNCATED_HEADER");

    // Corrupt pickle size
    const badPicklePath = path.join(root, "bad-pickle.asar");
    const badPickle = Buffer.from(validBuf);
    badPickle.writeUInt32LE(999, 0);
    fs.writeFileSync(badPicklePath, badPickle);
    const pickleRes = verifyAsarIntegrity(badPicklePath);
    expect(pickleRes.ok).toBe(false);
    if (!pickleRes.ok) expect(pickleRes.code).toBe("INVALID_PICKLE");

    // Payload 1-byte bit flip caught by embedded per-file SHA-256
    const flippedPath = path.join(root, "flipped.asar");
    const flipped = Buffer.from(validBuf);
    flipped[flipped.length - 1] ^= 0xff;
    fs.writeFileSync(flippedPath, flipped);
    const flippedRes = verifyAsarIntegrity(flippedPath);
    expect(flippedRes.ok).toBe(false);
    if (!flippedRes.ok) expect(flippedRes.code).toBe("PAYLOAD_INTEGRITY_MISMATCH");

    // Path traversal inside header JSON
    const evilHeader = Buffer.from(JSON.stringify({ files: { "..": { size: 1, offset: "0" } } }), "utf8");
    const evilPadded = Math.ceil((4 + evilHeader.length) / 4) * 4;
    const evilBuf = Buffer.alloc(8 + 4 + evilPadded + 1);
    evilBuf.writeUInt32LE(4, 0);
    evilBuf.writeUInt32LE(4 + evilPadded, 4);
    evilBuf.writeUInt32LE(4 + evilHeader.length, 8);
    evilBuf.writeUInt32LE(evilHeader.length, 12);
    evilHeader.copy(evilBuf, 16);
    const evilPath = path.join(root, "evil.asar");
    fs.writeFileSync(evilPath, evilBuf);
    const evilRes = verifyAsarIntegrity(evilPath);
    expect(evilRes.ok).toBe(false);
    if (!evilRes.ok) expect(evilRes.code).toBe("PATH_TRAVERSAL");

    // Out-of-bounds offset
    const oobHeader = Buffer.from(JSON.stringify({ files: { "a.txt": { size: 99999, offset: "0" } } }), "utf8");
    const oobPadded = Math.ceil((4 + oobHeader.length) / 4) * 4;
    const oobBuf = Buffer.alloc(8 + 4 + oobPadded + 2);
    oobBuf.writeUInt32LE(4, 0);
    oobBuf.writeUInt32LE(4 + oobPadded, 4);
    oobBuf.writeUInt32LE(4 + oobHeader.length, 8);
    oobBuf.writeUInt32LE(oobHeader.length, 12);
    oobHeader.copy(oobBuf, 16);
    const oobPath = path.join(root, "oob.asar");
    fs.writeFileSync(oobPath, oobBuf);
    const oobRes = verifyAsarIntegrity(oobPath);
    expect(oobRes.ok).toBe(false);
    if (!oobRes.ok) expect(oobRes.code).toBe("OUT_OF_BOUNDS");
  });

  it("5c-1: refuses single-file partial packages, corrupt candidate asar, and source/git directories", () => {
    const beforeExeSha = sha256File(path.join(installDir, "syn-v2.exe"));
    const beforeAsarSha = sha256File(path.join(installDir, "resources", "app.asar"));

    // Only asar (missing exe)
    const asarOnly = path.join(root, "asar-only");
    writeDesktopBundle(asarOnly, "0.2.6", { includeExe: false, includeAsar: true });
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: asarOnly, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ code: "INCOMPLETE_DESKTOP_PAIR", statusCode: 400 }));

    // Only exe (missing asar)
    const exeOnly = path.join(root, "exe-only");
    writeDesktopBundle(exeOnly, "0.2.6", { includeExe: true, includeAsar: false });
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: exeOnly, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ code: "INCOMPLETE_DESKTOP_PAIR", statusCode: 400 }));

    // Corrupt candidate asar
    const corruptPkg = path.join(root, "corrupt-pkg");
    writeDesktopBundle(corruptPkg, "0.2.6");
    fs.writeFileSync(path.join(corruptPkg, "resources", "app.asar"), Buffer.from("NOT_A_VALID_ASAR_ARCHIVE_PAYLOAD"));
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: corruptPkg, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ code: "CORRUPT_CANDIDATE_ASAR", statusCode: 400 }));

    // Source / git repository directory must NEVER be touched
    const fakeRepo = path.join(root, "fake-repo");
    writeDesktopBundle(fakeRepo, "0.2.5");
    fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
    expect(() =>
      applyDesktopPair({ dataDir, installDir: fakeRepo, packageDir: pkgV2, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ code: "SOURCE_DIR_FORBIDDEN", statusCode: 400 }));

    // Live installDir remained 100% untouched
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(beforeExeSha);
    expect(sha256File(path.join(installDir, "resources", "app.asar"))).toBe(beforeAsarSha);
  });

  it("5c-1: D2 occupancy detection blocks locked files & live instance locks with 409 without touching live files", () => {
    const beforeExeSha = sha256File(path.join(installDir, "syn-v2.exe"));
    const beforeAsarSha = sha256File(path.join(installDir, "resources", "app.asar"));

    // 1. Live instance lock from another PID (process.ppid is guaranteed alive and !== process.pid)
    acquireDesktopInstanceLock(dataDir, { pid: process.ppid, installDir });
    const lockReport = detectDesktopFileLocks(installDir, { dataDir, currentPid: process.pid });
    expect(lockReport.locked).toBe(true);
    expect(lockReport.strategy).toBe("close_desktop_and_retry");
    expect(lockReport.blockers.some((b) => b.kind === "instance_lock" && b.pid === process.ppid)).toBe(true);

    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6", currentPid: process.pid }),
    ).toThrowError(expect.objectContaining({ code: "DESKTOP_FILES_LOCKED", statusCode: 409 }));
    releaseDesktopInstanceLock(dataDir, process.ppid);

    // 2. Simulated Windows EBUSY file lock on syn-v2.exe
    expect(() =>
      applyDesktopPair({
        dataDir,
        installDir,
        packageDir: pkgV2,
        version: "0.2.6",
        probeFileLock: (file) =>
          file.endsWith("syn-v2.exe") ? { busy: true, detail: "EBUSY: syn-v2.exe 正在被桌面进程占用" } : false,
      }),
    ).toThrowError(expect.objectContaining({ code: "DESKTOP_FILES_LOCKED", statusCode: 409 }));

    // 3. Stale PID in instance lock does NOT block
    acquireDesktopInstanceLock(dataDir, { pid: 99999999, installDir });
    const staleReport = detectDesktopFileLocks(installDir, { dataDir, currentPid: process.pid });
    expect(staleReport.locked).toBe(false);

    // Live files untouched throughout all D2 rejections
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(beforeExeSha);
    expect(sha256File(path.join(installDir, "resources", "app.asar"))).toBe(beforeAsarSha);
  });

  it("5c-1: D3 paired swap updates exe + asar + unpacked atomically, rolls back on mid-swap fault, and supports explicit rollback", () => {
    const v1ExeSha = sha256File(path.join(installDir, "syn-v2.exe"));
    const v1AsarSha = sha256File(path.join(installDir, "resources", "app.asar"));
    const v1Unpacked = computeDirectoryTreeDigest(path.join(installDir, "resources", "app.asar.unpacked"));

    const v2ExeSha = sha256File(path.join(pkgV2, "syn-v2.exe"));
    const v2AsarSha = sha256File(path.join(pkgV2, "resources", "app.asar"));
    const v2Unpacked = computeDirectoryTreeDigest(path.join(pkgV2, "resources", "app.asar.unpacked"));

    // Mid-swap fault injection AFTER exe & AFTER asar must restore exact v1 bytes!
    for (const faultPoint of ["after_exe", "after_asar", "after_unpacked"] as const) {
      expect(() =>
        applyDesktopPair({
          dataDir,
          installDir,
          packageDir: pkgV2,
          version: "0.2.6",
          injectFailureAt: faultPoint,
        }),
      ).toThrowError(expect.objectContaining({ code: "INJECTED_SWAP_FAILURE" }));

      expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(v1ExeSha);
      expect(sha256File(path.join(installDir, "resources", "app.asar"))).toBe(v1AsarSha);
      expect(computeDirectoryTreeDigest(path.join(installDir, "resources", "app.asar.unpacked"))).toEqual(v1Unpacked);
    }

    const failedHistory = readDesktopUpgradeState(dataDir).history;
    expect(failedHistory.filter((h) => !h.ok && h.rolledBack)).toHaveLength(3);

    // Clean full paired swap v1 -> v2
    const applied = applyDesktopPair({
      dataDir,
      installDir,
      packageDir: pkgV2,
      version: "0.2.6",
    });
    expect(applied.ok).toBe(true);
    expect(applied.version).toBe("0.2.6");
    expect(applied.exeSha256).toBe(v2ExeSha);
    expect(applied.asarSha256).toBe(v2AsarSha);
    expect(applied.backupId).toBeTruthy();
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(v2ExeSha);
    expect(sha256File(path.join(installDir, "resources", "app.asar"))).toBe(v2AsarSha);
    expect(computeDirectoryTreeDigest(path.join(installDir, "resources", "app.asar.unpacked"))).toEqual(v2Unpacked);
    expect(fs.existsSync(applied.state.recoveryLauncherPath)).toBe(true);

    // Explicit rollback restores v1 byte-for-byte
    const rolled = rollbackDesktopPair({ dataDir, installDir });
    expect(rolled.ok).toBe(true);
    expect(rolled.exeSha256).toBe(v1ExeSha);
    expect(rolled.asarSha256).toBe(v1AsarSha);
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(v1ExeSha);
    expect(sha256File(path.join(installDir, "resources", "app.asar"))).toBe(v1AsarSha);
    expect(computeDirectoryTreeDigest(path.join(installDir, "resources", "app.asar.unpacked"))).toEqual(v1Unpacked);
  });

  it("5c-2: deliberately corrupted app.asar triggers compiled Electron main Safe Mode window & one-click paired rollback", async () => {
    // Establish v0.2.5 baseline then upgrade to v0.2.6 so a verified rollback backup exists
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV1, version: "0.2.5" });
    const v1ExeSha = sha256File(path.join(installDir, "syn-v2.exe"));
    const v1AsarSha = sha256File(path.join(installDir, "resources", "app.asar"));
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6" });

    // Deliberately corrupt live resources/app.asar!
    const liveAsar = path.join(installDir, "resources", "app.asar");
    fs.writeFileSync(liveAsar, Buffer.from("CORRUPTED_ASAR_BYTES_SIMULATING_BROKEN_PACKAGE"));

    // Boot REAL compiled dist/main/main.cjs + dist/main/preload.cjs with mocked Electron shell
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    const webContents = {
      mainFrame: {},
      on: vi.fn(),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isLoadingMainFrame: () => false,
    };
    const event = { sender: webContents, senderFrame: webContents.mainFrame };
    let loadedUrl: string | null = null;
    let loadFileCalled = false;
    let resolveLoaded!: () => void;
    const loadedPromise = new Promise<void>((r) => {
      resolveLoaded = r;
    });

    const desktopProcess = Object.assign(new EventEmitter(), {
      platform: "linux",
      pid: process.pid,
      argv: ["electron"],
      env: {
        SYN_V2_DATA_DIR: dataDir,
        SYN_V2_ASAR_PATH: liveAsar,
        SYN_V2_INSTALL_DIR: installDir,
      },
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });

    let exposedDesktopApi: Record<string, (...args: unknown[]) => unknown> | undefined;
    let capturedPreloadPath: string | null = null;
    const electronMock = {
      app: {
        on: vi.fn(),
        whenReady: () => Promise.resolve(),
        isPackaged: true,
        relaunch: vi.fn(),
        exit: vi.fn(),
      },
      BrowserWindow: class {
        webContents = webContents;
        on = vi.fn();
        once = vi.fn();
        isDestroyed = () => false;
        constructor(opts?: { webPreferences?: { preload?: string } }) {
          capturedPreloadPath = opts?.webPreferences?.preload ?? null;
        }
        loadURL(url: string) {
          loadedUrl = url;
          resolveLoaded();
          return Promise.resolve();
        }
        loadFile() {
          loadFileCalled = true;
          resolveLoaded();
          return Promise.resolve();
        }
      },
      ipcMain: {
        handle: (name: string, fn: (e: unknown, payload?: unknown) => unknown) => handlers.set(name, fn),
        on: vi.fn(),
      },
      ipcRenderer: {
        invoke: vi.fn(async (channel: string, payload?: unknown) => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`Missing IPC handler ${channel}`);
          return handler(event, payload);
        }),
        send: vi.fn(),
        on: vi.fn(),
      },
      contextBridge: {
        exposeInMainWorld: (_name: string, api: Record<string, (...args: unknown[]) => unknown>) => {
          exposedDesktopApi = api;
        },
      },
    };

    const nativeRequire = createRequire(import.meta.url);
    const distDir = path.resolve("dist/main");
    const customRequire = (mod: string) => (mod === "electron" ? electronMock : nativeRequire(mod));
    for (const entry of ["main", "preload"]) {
      const file = path.join(distDir, `${entry}.cjs`);
      const runner = compileFunction(
        fs.readFileSync(file, "utf8"),
        ["module", "exports", "require", "__dirname", "__filename", "process", "fetch"],
        { filename: file },
      );
      const mod = { exports: {} };
      runner(mod, mod.exports, customRequire, distDir, file, desktopProcess, vi.fn(async () => new Response("{}")));
    }

    await loadedPromise;

    // SF-5: Safe Mode window uses standalone preload decoupled from corrupted app.asar
    expect(capturedPreloadPath).toBe(safeModePreloadPath(dataDir));
    expect(fs.existsSync(safeModePreloadPath(dataDir))).toBe(true);
    expect(fs.statSync(safeModePreloadPath(dataDir)).mode & 0o777).toBe(0o600);

    // Safe Mode window MUST load self-contained recovery HTML, NEVER normal broken renderer
    expect(loadFileCalled).toBe(false);
    expect(loadedUrl).toBeTruthy();
    expect(loadedUrl!.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    const decodedHtml = decodeURIComponent(loadedUrl!.slice("data:text/html;charset=utf-8,".length));
    expect(decodedHtml).toContain("Syn 安全恢复模式 · Safe Mode");
    expect(decodedHtml).toContain("corrupt_asar");
    expect(decodedHtml).toContain("一键回退到上一正常版本");
    expect(decodedHtml).toContain("0.2.5");
    // SF-3: frameless drag bar, light/dark titlebar theme sync, and command copy button
    expect(decodedHtml).toContain("-webkit-app-region: drag");
    expect(decodedHtml).toContain("setTitleBarTheme");
    expect(decodedHtml).toContain("safe-mode-copy-cmd-btn");

    // Verify status IPC and execute ONE-CLICK ROLLBACK through real preload bridge!
    expect(exposedDesktopApi).toBeTruthy();
    const status = (await exposedDesktopApi!.safeModeStatus()) as { safeMode: boolean; reason: string; canOneClickRollback: boolean };
    expect(status.safeMode).toBe(true);
    expect(status.reason).toBe("corrupt_asar");
    expect(status.canOneClickRollback).toBe(true);

    const rollbackOutcome = (await exposedDesktopApi!.safeModeRollback()) as {
      ok: boolean;
      restoredVersion: string;
      exeSha256: string;
      asarSha256: string;
    };
    expect(rollbackOutcome.ok).toBe(true);
    expect(rollbackOutcome.restoredVersion).toBe("0.2.5");
    expect(rollbackOutcome.exeSha256).toBe(v1ExeSha);
    expect(rollbackOutcome.asarSha256).toBe(v1AsarSha);

    // Live paired files are restored byte-for-byte & next boot passes cleanly!
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(v1ExeSha);
    expect(sha256File(liveAsar)).toBe(v1AsarSha);
    expect(verifyAsarIntegrity(liveAsar).ok).toBe(true);

    const nextBoot = evaluateDesktopBoot({ dataDir, asarPath: liveAsar, installDir });
    expect(nextBoot.safeMode).toBe(false);
    expect(nextBoot.asarCheck?.ok).toBe(true);

    // Release lock written by main.cjs
    releaseDesktopInstanceLock(dataDir, process.pid);
  });

  it("5c-2: 3 consecutive unclean boots trigger crash_loop Safe Mode, XSS is escaped, and offline desktop-recovery.mjs restores pair", () => {
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV1, version: "0.2.5" });
    const v1ExeSha = sha256File(path.join(installDir, "syn-v2.exe"));
    const v1AsarSha = sha256File(path.join(installDir, "resources", "app.asar"));
    const applied = applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6" });
    const liveAsar = path.join(installDir, "resources", "app.asar");

    const baseTime = Date.UTC(2026, 11, 5, 10, 0, 0);
    // 3 unclean boots without markBootHealthy -> 4th boot enters crash_loop Safe Mode
    expect(evaluateDesktopBoot({ dataDir, asarPath: liveAsar, installDir, nowMs: baseTime }).safeMode).toBe(false);
    expect(evaluateDesktopBoot({ dataDir, asarPath: liveAsar, installDir, nowMs: baseTime + 5_000 }).safeMode).toBe(false);
    expect(evaluateDesktopBoot({ dataDir, asarPath: liveAsar, installDir, nowMs: baseTime + 10_000 }).safeMode).toBe(false);
    const fourth = evaluateDesktopBoot({ dataDir, asarPath: liveAsar, installDir, nowMs: baseTime + 15_000 });
    expect(fourth.safeMode).toBe(true);
    expect(fourth.reason).toBe("crash_loop");
    expect(fourth.uncleanBootCount).toBe(3);

    // XSS safety check on buildSafeModeHtml / buildSafeModeDataUrl
    const html = buildSafeModeHtml({
      ...fourth,
      detail: 'bad <script>alert("xss")</script> payload',
      asarPath: '/tmp/<img src=x onerror=alert(1)>/app.asar',
    });
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(buildSafeModeDataUrl(fourth).startsWith("data:text/html;charset=utf-8,")).toBe(true);

    // Healthy boot clears crash counter
    markBootHealthy(dataDir, baseTime + 20_000);
    expect(readBootGuardState(dataDir).uncleanBootTimestamps).toEqual([]);

    // Corrupt app.asar and run standalone zero-dependency offline recovery launcher!
    fs.writeFileSync(liveAsar, Buffer.from("BROKEN_OFFLINE_ASAR"));
    const dryRunOut = execFileSync(process.execPath, [applied.state.recoveryLauncherPath, "--dry-run"], {
      encoding: "utf8",
    });
    expect(JSON.parse(dryRunOut)).toMatchObject({ ok: true, dryRun: true, version: "0.2.5" });

    const runOut = execFileSync(process.execPath, [applied.state.recoveryLauncherPath, "--wait-pid", "99999999"], { encoding: "utf8" });
    expect(JSON.parse(runOut)).toMatchObject({ ok: true, restoredVersion: "0.2.5" });
    expect(sha256File(path.join(installDir, "syn-v2.exe"))).toBe(v1ExeSha);
    expect(sha256File(liveAsar)).toBe(v1AsarSha);
    expect(verifyAsarIntegrity(liveAsar).ok).toBe(true);
    // SF-2: offline desktop-recovery.mjs updates desktop-state.json atomically!
    const afterOffline = readDesktopUpgradeState(dataDir);
    expect(afterOffline.activeVersion).toBe("0.2.5");
    expect(afterOffline.activeAsarSha256).toBe(v1AsarSha);
    expect(afterOffline.history.at(-1)).toMatchObject({ action: "rollback", version: "0.2.5", ok: true });

    // Verify Safe Mode rollback returns structured error when files are locked (never kills any process!)
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6" });
    const lockedOutcome = executeSafeModeRollback({
      dataDir,
      installDir,
      probeFileLock: () => ({ busy: true, detail: "EBUSY: 模拟 Windows 占用" }),
    });
    expect(lockedOutcome.ok).toBe(false);
    if (!lockedOutcome.ok) {
      expect(lockedOutcome.code).toBe("DESKTOP_FILES_LOCKED");
      expect(lockedOutcome.blockers?.length).toBeGreaterThan(0);
    }
  });

  it("5c-1: Kernel HTTP capabilities & CLI gate desktop_upgrade_apply / desktop_upgrade_rollback behind gavel and record audit versions", async () => {
    const token = "stage5c-test-token-0123456789";
    const kernel = await startKernel({
      dataDir,
      port: 0,
      authToken: token,
      disableAutoMagpie: true,
      entries: [],
    });
    try {
      const client = new RemoteKernelClient(kernel.baseUrl, { token });

      // Direct REST GET /api/upgrade/desktop/status?installDir=... works without gavel
      const restRes = await fetch(
        `${kernel.baseUrl}/api/upgrade/desktop/status?installDir=${encodeURIComponent(installDir)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(restRes.status).toBe(200);
      expect(await restRes.json()).toMatchObject({
        lockReport: { locked: false, strategy: "ready" },
      });

      // Compiled CLI `syn upgrade desktop-status` reports D2 status cleanly
      const cliOut = execFileSync(
        process.execPath,
        [path.resolve("dist/main/syn.cjs"), "--data-dir", dataDir, "--json", "upgrade", "desktop-status", "--install-dir", installDir],
        { encoding: "utf8" },
      );
      expect(JSON.parse(cliOut)).toMatchObject({
        lockReport: { locked: false, strategy: "ready" },
      });

      // MF-2: Compiled CLI `syn upgrade desktop-apply` & `desktop-rollback` accept --url / --gavel-ticket / --idempotency-key end-to-end
      const runSynCli = async (args: string[]) => {
        try {
          const { stdout, stderr } = await execFileAsync(
            process.execPath,
            [path.resolve("dist/main/syn.cjs"), ...args],
            { encoding: "utf8", env: { ...process.env, SYN_V2_AUTH_TOKEN: token } },
          );
          return { status: 0, stdout: String(stdout), stderr: String(stderr) };
        } catch (err: any) {
          return { status: err.code ?? 1, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
        }
      };

      const cliGavelReq = await runSynCli([
        "--data-dir", dataDir, "--url", kernel.baseUrl, "--json",
        "upgrade", "desktop-apply",
        "--version", "0.2.6", "--from", pkgV2, "--install-dir", installDir,
        "--idempotency-key", "cli-apply-5c",
      ]);
      expect(cliGavelReq.status).toBe(1);
      const cliErrPayload = JSON.parse(cliGavelReq.stderr.trim());
      expect(cliErrPayload).toMatchObject({ status: 428, code: "GAVEL_REQUIRED" });
      // v0.3.13 explicit two-step mode for CLI --gavel-ticket & gavelTicketId retry
      await client.confirmGavelTicket(cliErrPayload.ticket.id, { autoExecute: false });

      const cliApplied = await runSynCli([
        "--data-dir", dataDir, "--url", kernel.baseUrl, "--json",
        "upgrade", "desktop-apply",
        "--version", "0.2.6", "--from", pkgV2, "--install-dir", installDir,
        "--idempotency-key", "cli-apply-5c",
        "--gavel-ticket", cliErrPayload.ticket.id,
      ]);
      expect(cliApplied.status, cliApplied.stderr).toBe(0);
      expect(JSON.parse(cliApplied.stdout)).toMatchObject({
        ok: true,
        version: "0.2.6",
        receipt: { target: "desktop", afterVersion: "0.2.6" },
      });

      const cliRbReq = await runSynCli([
        "--data-dir", dataDir, "--url", kernel.baseUrl, "--json",
        "upgrade", "desktop-rollback",
        "--install-dir", installDir,
        "--idempotency-key", "cli-rollback-5c",
      ]);
      expect(cliRbReq.status).toBe(1);
      const cliRbErr = JSON.parse(cliRbReq.stderr.trim());
      expect(cliRbErr).toMatchObject({ status: 428, code: "GAVEL_REQUIRED" });
      await client.confirmGavelTicket(cliRbErr.ticket.id, { autoExecute: false });

      const cliRolled = await runSynCli([
        "--data-dir", dataDir, "--url", kernel.baseUrl, "--json",
        "upgrade", "desktop-rollback",
        "--install-dir", installDir,
        "--idempotency-key", "cli-rollback-5c",
        "--gavel-ticket", cliRbErr.ticket.id,
      ]);
      expect(cliRolled.status, cliRolled.stderr).toBe(0);
      expect(JSON.parse(cliRolled.stdout)).toMatchObject({
        ok: true,
        receipt: { target: "desktop", beforeVersion: "0.2.6" },
      });

      // Status capability endpoint works without gavel
      const statusBefore = await client.invokeCapability("desktop_upgrade_status", { installDir });
      expect(statusBefore.result).toMatchObject({
        lockReport: { locked: false, strategy: "ready" },
      });

      // Apply requires gavel (architecture_or_service_switch)
      const applyInput = { version: "0.2.6", packageDir: pkgV2, installDir };
      await expect(client.invokeCapability("desktop_upgrade_apply", applyInput)).rejects.toMatchObject({
        code: "GAVEL_REQUIRED",
      });
      const tickets = await client.listGavelTickets();
      const applyTicket = tickets.find(
        (t) => t.capabilityId === "desktop_upgrade_apply" && t.status === "pending",
      );
      expect(applyTicket?.category).toBe("architecture_or_service_switch");
      await client.confirmGavelTicket(applyTicket!.id, { autoExecute: false });

      const applied = await client.invokeCapability("desktop_upgrade_apply", applyInput, {
        gavelTicketId: applyTicket!.id,
      });
      expect(applied.result).toMatchObject({
        ok: true,
        version: "0.2.6",
        receipt: { target: "desktop", afterVersion: "0.2.6" },
      });

      // Rollback also requires gavel and restores pre-upgrade version
      await expect(client.invokeCapability("desktop_upgrade_rollback", { installDir })).rejects.toMatchObject({
        code: "GAVEL_REQUIRED",
      });
      const tickets2 = await client.listGavelTickets();
      const rollbackTicket = tickets2.find(
        (t) => t.capabilityId === "desktop_upgrade_rollback" && t.status === "pending",
      );
      expect(rollbackTicket?.category).toBe("architecture_or_service_switch");
      await client.confirmGavelTicket(rollbackTicket!.id, { autoExecute: false });

      const rolled = await client.invokeCapability(
        "desktop_upgrade_rollback",
        { installDir },
        { gavelTicketId: rollbackTicket!.id },
      );
      expect(rolled.result).toMatchObject({
        ok: true,
        receipt: { target: "desktop", beforeVersion: "0.2.6" },
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("MF-1 / MF-4 / MF-5 / SF-1 / SF-4: Electron raw-fs, intermediate symlink traversal, POSIX self-binary ETXTBSY, lock race & unpacked D2 probe", () => {
    // MF-1: Simulate Electron asar-fs intercepting node:fs on .asar while raw original-fs accesses raw bytes
    let rawFsCalls = 0;
    const rawProxy = new Proxy(fs, {
      get(target, prop, receiver) {
        if (prop === "lstatSync" || prop === "openSync") rawFsCalls += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    setDesktopUpgradeRawFsForTest(rawProxy);
    const asarOk = verifyAsarIntegrity(path.join(installDir, "resources", "app.asar"));
    expect(asarOk.ok).toBe(true);
    expect(rawFsCalls).toBeGreaterThan(0);
    setDesktopUpgradeRawFsForTest(null);

    // MF-4: Intermediate symlink installDir/resources -> outsideDir MUST be blocked (zero outside mutation!)
    const outsideDir = path.join(root, "outside-secret");
    fs.mkdirSync(outsideDir, { recursive: true });
    const sentinel = path.join(outsideDir, "app.asar");
    fs.writeFileSync(sentinel, Buffer.from("DO_NOT_OVERWRITE_OUTSIDE"));
    const symlinkInstall = path.join(root, "symlink-install");
    fs.mkdirSync(symlinkInstall, { recursive: true });
    fs.writeFileSync(path.join(symlinkInstall, "syn-v2.exe"), Buffer.from("EXE"));
    fs.symlinkSync(outsideDir, path.join(symlinkInstall, "resources"));

    expect(() =>
      applyDesktopPair({ dataDir, installDir: symlinkInstall, packageDir: pkgV2, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "DESKTOP_FILES_LOCKED" }));
    expect(fs.readFileSync(sentinel, "utf8")).toBe("DO_NOT_OVERWRITE_OUTSIDE");

    // Also block intermediate symlink in candidate packageDir
    const symlinkPkg = path.join(root, "symlink-pkg");
    fs.mkdirSync(symlinkPkg, { recursive: true });
    fs.writeFileSync(path.join(symlinkPkg, "syn-v2.exe"), Buffer.from("EXE-V2"));
    fs.symlinkSync(path.join(pkgV2, "resources"), path.join(symlinkPkg, "resources"));
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: symlinkPkg, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ code: "SYMLINK_FORBIDDEN" }));

    // SF-4: D2 lock detection traverses resources/app.asar.unpacked upfront
    const unpackedLock = detectDesktopFileLocks(installDir, {
      dataDir,
      probeFileLock: (p) =>
        p.includes("app.asar.unpacked") ? { busy: true, detail: "EBUSY: native addon locked" } : false,
    });
    expect(unpackedLock.locked).toBe(true);
    expect(unpackedLock.blockers.some((b) => b.target.includes("app.asar.unpacked"))).toBe(true);

    // SF-1: Fresh 0-byte upgrade lock (<5s old) is NEVER stolen by concurrent caller
    // [旧预期: <dataDir>/upgrade/desktop-upgrade.lock → 新预期: <installDir>/.syn-recovery/desktop-upgrade.lock → 依据: V-B06 统一全部非 macOS bundle 升级与恢复入口至同一安装目录互斥锁]
    const lockPath = path.join(installDir, ".syn-recovery", "desktop-upgrade.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "");
    expect(() =>
      applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6" }),
    ).toThrowError(expect.objectContaining({ statusCode: 409, code: "UPGRADE_LOCK_BUSY" }));
    fs.unlinkSync(lockPath);

    // MF-5: On POSIX Safe Mode self-rollback, selfExecPath matching liveExe skips open(O_RDWR) (preventing ETXTBSY)
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV1, version: "0.2.5" });
    applyDesktopPair({ dataDir, installDir, packageDir: pkgV2, version: "0.2.6" });
    const liveExe = path.join(installDir, "syn-v2.exe");
    const etxtbsyProxy = new Proxy(fs, {
      get(target, prop, receiver) {
        if (prop === "openSync") {
          return (filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
            if (path.resolve(String(filePath)) === path.resolve(liveExe) && Number(flags) & fs.constants.O_RDWR) {
              const e = new Error("ETXTBSY") as NodeJS.ErrnoException;
              e.code = "ETXTBSY";
              throw e;
            }
            return target.openSync(filePath, flags, mode);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    setDesktopUpgradeRawFsForTest(etxtbsyProxy);
    const selfRb = executeSafeModeRollback({ dataDir, installDir, selfExecPath: liveExe });
    setDesktopUpgradeRawFsForTest(null);
    expect(selfRb.ok).toBe(true);
    if (selfRb.ok) expect(selfRb.restoredVersion).toBe("0.2.5");

    // MF-5 Windows detached handoff classification & command builder
    expect(
      canUseDetachedSelfRecovery({
        ok: false,
        code: "DESKTOP_FILES_LOCKED",
        message: "locked",
        blockers: [{ kind: "file_busy", target: liveExe, detail: "EPERM" }],
        recoveryCommand: "node x",
      }),
    ).toBe(true);
    expect(
      canUseDetachedSelfRecovery({
        ok: false,
        code: "DESKTOP_FILES_LOCKED",
        message: "locked",
        blockers: [{ kind: "instance_lock", target: "lock", pid: 1234, detail: "other pid" }],
        recoveryCommand: "node x",
      }),
    ).toBe(false);
    const plan = prepareDetachedSafeModeRecovery({ dataDir, installDir, waitPid: 4321, relaunch: true, platform: "win32" });
    expect(plan.executable).toBe("powershell.exe");
    expect(plan.launcherPath.endsWith("desktop-recovery.ps1")).toBe(true);
    expect(plan.args).toContain("-WaitPid");
    expect(plan.args).toContain("4321");
    expect(plan.args).toContain("-Relaunch");
    expect(plan.args).toContain("-BootGuardPath");
  });

  it("B1 / B2 / B3 / N6: external boot.cjs handles 0-byte/header-corrupt app.asar, Windows PowerShell recovery script & cross-OS WSL->Windows .syn-recovery mirror", async () => {
    // N6: adoptDesktopBaseline snapshots a fresh manual installation with empty dataDir
    const manualInstall = path.join(root, "manual-install");
    const wslDataDir = path.join(root, "wsl-data");
    const winDataDir = path.join(root, "win-data");
    fs.mkdirSync(wslDataDir, { recursive: true });
    fs.mkdirSync(winDataDir, { recursive: true });
    writeDesktopBundle(manualInstall, "0.2.5", { includeUnpacked: true });
    const v1ExeSha = sha256File(path.join(manualInstall, "syn-v2.exe"));
    const v1AsarSha = sha256File(path.join(manualInstall, "resources", "app.asar"));

    const adopted = adoptDesktopBaseline({ dataDir: wslDataDir, installDir: manualInstall, version: "0.2.5" });
    expect(adopted.adopted).toBe(true);
    expect(adopted.backupId).toBeTruthy();
    expect(fs.existsSync(desktopRecoveryPs1Path(wslDataDir))).toBe(true);
    expect(fs.existsSync(path.join(desktopInstallRecoveryDir(manualInstall), "desktop-state.json"))).toBe(true);
    // Idempotent second call
    expect(adoptDesktopBaseline({ dataDir: wslDataDir, installDir: manualInstall, version: "0.2.5" }).adopted).toBe(false);

    // B3: Upgrade from WSL dataDir -> mirrored into <manualInstall>/.syn-recovery/ with portable relative paths
    applyDesktopPair({ dataDir: wslDataDir, installDir: manualInstall, packageDir: pkgV2, version: "0.2.6" });
    const portableState = JSON.parse(
      fs.readFileSync(path.join(desktopInstallRecoveryDir(manualInstall), "desktop-state.json"), "utf8"),
    );
    expect(portableState.installDir).toBe("..");
    expect(portableState.backups[0].backupDir.startsWith("backups/")).toBe(true);

    // B2: Windows recovery PowerShell script is generated, verified, and zero host-kill primitives
    const ps1Path = path.join(desktopInstallRecoveryDir(manualInstall), "desktop-recovery.ps1");
    const ps1Text = fs.readFileSync(ps1Path, "utf8");
    expect(ps1Text).toContain("Get-FileHash");
    expect(ps1Text).toContain("Test-AsarHeader");
    expect(ps1Text).toContain("ReparsePoint");
    expect(ps1Text).toContain("Wait-Process");
    expect(ps1Text).toContain(".Replace('\\', '/')");
    expect(ps1Text).not.toContain("-replace '\\',");
    expect(ps1Text).toContain("$HeaderPickle -gt ($HeaderSize - 4)");
    expect(ps1Text).toContain("Select-Object -Last 50");
    expect(ps1Text).not.toMatch(/Stop-Process|taskkill|Poracode|winWslBridge|watchdog/i);
    const winCmd = formatDesktopRecoveryCommand(winDataDir, { platform: "win32", recoveryDir: desktopInstallRecoveryDir(manualInstall) });
    expect(winCmd).toContain("powershell -NoProfile -ExecutionPolicy Bypass -File \"");
    expect(winCmd).toContain("desktop-recovery.ps1\"");

    // B2: Generated desktop-recovery.mjs sets process.noAsar = true & loads original-fs; best-effort .syn-prev cleanup never reverts swap
    const mjsText = fs.readFileSync(path.join(desktopInstallRecoveryDir(manualInstall), "desktop-recovery.mjs"), "utf8");
    expect(mjsText).toContain("process.noAsar = true;");
    expect(mjsText).toContain('["original", "fs"].join("-")');

    // Simulate EPERM on post-swap .syn-prev rmSync — verified rollback MUST still succeed!
    const epermRmProxy = new Proxy(fs, {
      get(target, prop, receiver) {
        if (prop === "rmSync") {
          return (p: fs.PathLike, options?: fs.RmOptions) => {
            if (String(p).includes(".syn-prev-")) {
              const e = new Error("EPERM") as NodeJS.ErrnoException;
              e.code = "EPERM";
              throw e;
            }
            return target.rmSync(p, options);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    setDesktopUpgradeRawFsForTest(epermRmProxy);
    const rbUnderEperm = rollbackDesktopPair({ dataDir: winDataDir, installDir: manualInstall });
    setDesktopUpgradeRawFsForTest(null);
    expect(rbUnderEperm.ok).toBe(true);
    expect(rbUnderEperm.restoredVersion).toBe("0.2.5");

    // Re-apply v0.2.6 from WSL, then truncate live resources/app.asar to 0 bytes (total header destruction!)
    applyDesktopPair({ dataDir: wslDataDir, installDir: manualInstall, packageDir: pkgV2, version: "0.2.6" });
    const brokenAsar = path.join(manualInstall, "resources", "app.asar");
    fs.writeFileSync(brokenAsar, Buffer.alloc(0));

    // B1 + B3: Boot compiled EXTERNAL dist/main/boot.cjs using SEPARATE empty Windows dataDir!
    // Even though app.asar is 0 bytes (Electron could NEVER load main.cjs from app.asar) AND winDataDir is empty,
    // boot.cjs outside app.asar MUST launch Safe Mode, discover the WSL backup in .syn-recovery/, and restore v0.2.5!
    const winFreshDataDir = path.join(root, "win-fresh-data");
    fs.mkdirSync(winFreshDataDir, { recursive: true });
    const handlers = new Map<string, (e: unknown, payload?: unknown) => unknown>();
    const webContents = { mainFrame: {}, on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn() };
    const ipcEv = { sender: webContents, senderFrame: webContents.mainFrame };
    let bootLoadedUrl: string | null = null;
    let bootPreload: string | null = null;
    let resolveBootWin!: () => void;
    const bootWinLoaded = new Promise<void>((r) => { resolveBootWin = r; });

    const bootProcess = Object.assign(new EventEmitter(), {
      platform: "linux",
      pid: process.pid,
      kill: process.kill.bind(process),
      resourcesPath: path.join(manualInstall, "resources"),
      argv: ["syn-v2"],
      env: { SYN_V2_DATA_DIR: winFreshDataDir },
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const bootElectron = {
      app: { on: vi.fn(), whenReady: () => Promise.resolve(), isPackaged: true, relaunch: vi.fn(), exit: vi.fn(), quit: vi.fn() },
      BrowserWindow: class {
        webContents = webContents;
        on = vi.fn();
        isDestroyed = () => false;
        constructor(opts?: { webPreferences?: { preload?: string } }) { bootPreload = opts?.webPreferences?.preload ?? null; }
        loadURL(u: string) { bootLoadedUrl = u; resolveBootWin(); return Promise.resolve(); }
      },
      ipcMain: {
        handle: (ch: string, fn: (e: unknown, payload?: unknown) => unknown) => handlers.set(ch, fn),
        on: vi.fn(),
      },
    };

    const nativeRequire = createRequire(import.meta.url);
    const bootFile = path.resolve("dist/main/boot.cjs");
    const runBoot = compileFunction(
      fs.readFileSync(bootFile, "utf8"),
      ["module", "exports", "require", "__dirname", "__filename", "process"],
      { filename: bootFile },
    );
    const bootMod = { exports: {} };
    runBoot(bootMod, bootMod.exports, (m: string) => (m === "electron" ? bootElectron : nativeRequire(m)), path.dirname(bootFile), bootFile, bootProcess);
    await bootWinLoaded;

    expect(bootPreload).toBe(safeModePreloadPath(winFreshDataDir));
    expect(String(bootLoadedUrl ?? "").startsWith("data:text/html;charset=utf-8,")).toBe(true);
    const bootStatus = handlers.get("syn:safe-mode-status")!(ipcEv) as {
      safeMode: boolean;
      reason: string;
      canOneClickRollback: boolean;
      rollbackTargetVersion: string;
    };
    expect(bootStatus.safeMode).toBe(true);
    expect(bootStatus.reason).toBe("corrupt_asar");
    expect(bootStatus.canOneClickRollback).toBe(true);
    expect(bootStatus.rollbackTargetVersion).toBe("0.2.5");

    const bootRollback = handlers.get("syn:safe-mode-rollback")!(ipcEv, {}) as { ok: boolean; restoredVersion: string };
    expect(bootRollback.ok).toBe(true);
    expect(bootRollback.restoredVersion).toBe("0.2.5");
    expect(sha256File(path.join(manualInstall, "syn-v2.exe"))).toBe(v1ExeSha);
    expect(sha256File(brokenAsar)).toBe(v1AsarSha);
    expect(verifyAsarIntegrity(brokenAsar).ok).toBe(true);

    // B1: Verify boot.cjs passes through to main entry when app.asar IS valid!
    const sentinelMain = path.join(root, "sentinel-main.cjs");
    fs.writeFileSync(sentinelMain, 'globalThis.__synBootShimPassedThrough = true;\n');
    const healthyBootProcess = Object.assign(new EventEmitter(), {
      platform: "linux",
      pid: process.pid,
      resourcesPath: path.join(manualInstall, "resources"),
      argv: ["syn-v2"],
      env: { SYN_V2_DATA_DIR: winFreshDataDir, SYN_V2_MAIN_ENTRY_OVERRIDE: sentinelMain } as Record<string, string | undefined>,
    });
    const passMod = { exports: {} };
    runBoot(passMod, passMod.exports, (m: string) => (m === "electron" ? bootElectron : nativeRequire(m)), path.dirname(bootFile), bootFile, healthyBootProcess);
    expect((globalThis as Record<string, unknown>).__synBootShimPassedThrough).toBe(true);
    expect(healthyBootProcess.env.SYN_V2_BOOT_SHIM_VERIFIED).toBe("1");
    delete (globalThis as Record<string, unknown>).__synBootShimPassedThrough;

    // B1: Verify build/after-pack.cjs installs resources/app/{package.json,boot.cjs}
    const afterPack = nativeRequire(path.resolve("build/after-pack.cjs")) as (ctx: unknown) => void;
    const fakePackOut = path.join(root, "fake-win-unpacked");
    fs.mkdirSync(path.join(fakePackOut, "resources"), { recursive: true });
    afterPack({ electronPlatformName: "win32", appOutDir: fakePackOut, packager: { appInfo: { productFilename: "Syn v2" } } });
    expect(fs.existsSync(path.join(fakePackOut, "resources", "app", "boot.cjs"))).toBe(true);
    const bootPkg = JSON.parse(fs.readFileSync(path.join(fakePackOut, "resources", "app", "package.json"), "utf8"));
    expect(bootPkg.main).toBe("boot.cjs");
  });

  it("MF-3: compiled main.cjs rejects syn:safe-mode-rollback/relaunch outside Safe Mode & reports real self lock in normal D2 status", async () => {
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    const webContents = { mainFrame: {}, on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn(), isLoadingMainFrame: () => false };
    const event = { sender: webContents, senderFrame: webContents.mainFrame };
    let resolveLoaded!: () => void;
    const loadedPromise = new Promise<void>((r) => { resolveLoaded = r; });

    const desktopProcess = Object.assign(new EventEmitter(), {
      platform: "linux",
      pid: process.pid,
      kill: process.kill.bind(process),
      argv: ["electron"],
      env: { SYN_V2_DATA_DIR: dataDir, SYN_V2_INSTALL_DIR: installDir },
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const electronMock = {
      app: { on: vi.fn(), whenReady: () => Promise.resolve(), isPackaged: false, relaunch: vi.fn(), exit: vi.fn() },
      BrowserWindow: class {
        webContents = webContents;
        on = vi.fn();
        once = vi.fn();
        isDestroyed = () => false;
        loadFile() { resolveLoaded(); return Promise.resolve(); }
      },
      ipcMain: {
        handle: (name: string, fn: (e: unknown, payload?: unknown) => unknown) => handlers.set(name, fn),
        on: vi.fn(),
      },
      ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn() },
      contextBridge: { exposeInMainWorld: vi.fn() },
    };
    const nativeRequire = createRequire(import.meta.url);
    const distDir = path.resolve("dist/main");
    const customRequire = (mod: string) => (mod === "electron" ? electronMock : nativeRequire(mod));
    const file = path.join(distDir, "main.cjs");
    const runner = compileFunction(
      fs.readFileSync(file, "utf8"),
      ["module", "exports", "require", "__dirname", "__filename", "process", "fetch"],
      { filename: file },
    );
    const mod = { exports: {} };
    runner(mod, mod.exports, customRequire, distDir, file, desktopProcess, vi.fn(async () => new Response("{}")));
    await loadedPromise;

    // Normal mode MUST block Safe Mode rollback & relaunch IPCs
    expect(() => handlers.get("syn:safe-mode-rollback")!(event, {})).toThrow("仅允许在安全恢复模式下执行此操作");
    expect(() => handlers.get("syn:safe-mode-relaunch")!(event)).toThrow("仅允许在安全恢复模式下触发安全重启");

    // Normal mode D2 status MUST truthfully detect desktop's own running instance lock!
    const status = handlers.get("syn:desktop-upgrade-status")!(event, installDir) as {
      lockReport: { locked: boolean; blockers: { kind: string; pid?: number }[] };
    };
    expect(status.lockReport.locked).toBe(true);
    expect(status.lockReport.blockers.some((b) => b.kind === "instance_lock" && b.pid === process.pid)).toBe(true);

    releaseDesktopInstanceLock(dataDir, process.pid);
  });

  it("Carbon R2 regressions: MF-R2-1 (real PowerShell .ps1), MF-R2-2 (cross-OS backup retention), MF-R2-3 (bootShim->main crash count), SF-R2-2 & SF-R2-4", async () => {
    // 1. MF-R2-3: bootShim (recordBoot: true) -> main.ts (recordBoot: false) must NOT double-count current inFlightBootAt
    const guardDataDir = path.join(root, "guard-r2-data");
    fs.mkdirSync(guardDataDir, { recursive: true });
    const guardAsar = path.join(installDir, "resources", "app.asar");
    const t0 = Date.parse("2026-12-05T13:00:00.000Z");

    // Fresh machine (0 prior crashes): bootShim then main.ts
    const freshShim = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0, recordBoot: true });
    const freshMain = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 100, recordBoot: false });
    expect(freshShim.safeMode).toBe(false);
    expect(freshShim.uncleanBootCount).toBe(0);
    expect(freshMain.safeMode).toBe(false);
    expect(freshMain.uncleanBootCount).toBe(0);

    // 2nd crash (after 1st boot did not call markBootHealthy)
    const boot2Shim = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 5_000, recordBoot: true });
    const boot2Main = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 5_100, recordBoot: false });
    expect(boot2Shim.uncleanBootCount).toBe(1);
    expect(boot2Main.uncleanBootCount).toBe(1);
    expect(boot2Main.safeMode).toBe(false);

    // 3rd boot (after 2 crashes): MUST still pass through to main.ts (2 < threshold 3), NOT prematurely enter crash_loop!
    const boot3Shim = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 10_000, recordBoot: true });
    const boot3Main = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 10_100, recordBoot: false });
    expect(boot3Shim.safeMode).toBe(false);
    expect(boot3Shim.uncleanBootCount).toBe(2);
    expect(boot3Main.safeMode).toBe(false);
    expect(boot3Main.uncleanBootCount).toBe(2);

    // 4th boot (after 3 crashes): NOW enters crash_loop Safe Mode
    const boot4Shim = evaluateDesktopBoot({ dataDir: guardDataDir, asarPath: guardAsar, nowMs: t0 + 15_000, recordBoot: true });
    expect(boot4Shim.safeMode).toBe(true);
    expect(boot4Shim.reason).toBe("crash_loop");
    expect(boot4Shim.uncleanBootCount).toBe(3);

    // 2. SF-R2-4: Packaged asarPath takes priority over stale upgradeState.installDir
    const staleInstall = path.join(root, "stale-old-drive-install");
    const liveAsarPath = path.join(installDir, "resources", "app.asar");
    const resolvedDir = resolveDesktopInstallDir({
      asarPath: liveAsarPath,
      upgradeState: { ...readDesktopUpgradeState(dataDir), installDir: staleInstall },
    });
    expect(resolvedDir).toBe(path.resolve(installDir));

    // 3. MF-R2-2 + SF-R2-2: Windows baseline (pre-5c, no resources/app) + WSL upgrades (0.2.5, 0.2.6 with resources/app)
    //    -> rollback from winDataDir MUST keep WSL backups in .syn-recovery/backups/ AND prune residual resources/app on pre-5c rollback!
    const crossInstall = path.join(root, "cross-r2-install");
    const winData = path.join(root, "cross-win-data");
    const wslData = path.join(root, "cross-wsl-data");
    const pkg025 = path.join(root, "cross-pkg-025");
    const pkg026 = path.join(root, "cross-pkg-026");
    fs.mkdirSync(winData, { recursive: true });
    fs.mkdirSync(wslData, { recursive: true });
    writeDesktopBundle(crossInstall, "0.2.4", { includeBootApp: false });
    writeDesktopBundle(pkg025, "0.2.5", { includeBootApp: true });
    writeDesktopBundle(pkg026, "0.2.6", { includeBootApp: true });
    const v024ExeSha = sha256File(path.join(crossInstall, "syn-v2.exe"));
    const v025ExeSha = sha256File(path.join(pkg025, "syn-v2.exe"));
    const v025AsarSha = sha256File(path.join(pkg025, "resources", "app.asar"));

    const winBase = adoptDesktopBaseline({ dataDir: winData, installDir: crossInstall, version: "0.2.4" });
    expect(winBase.adopted).toBe(true);
    const up025 = applyDesktopPair({ dataDir: wslData, installDir: crossInstall, packageDir: pkg025, version: "0.2.5" });
    const up026 = applyDesktopPair({ dataDir: wslData, installDir: crossInstall, packageDir: pkg026, version: "0.2.6" });
    expect(fs.existsSync(path.join(crossInstall, "resources", "app", "boot.cjs"))).toBe(true);

    // Rollback from winDataDir (which still has old 0.2.4 primaryState.backups!)
    const rbWinTo025 = rollbackDesktopPair({ dataDir: winData, installDir: crossInstall });
    expect(rbWinTo025.ok).toBe(true);
    expect(rbWinTo025.restoredVersion).toBe("0.2.5");
    expect(sha256File(path.join(crossInstall, "syn-v2.exe"))).toBe(v025ExeSha);
    expect(sha256File(path.join(crossInstall, "resources", "app.asar"))).toBe(v025AsarSha);
    // MF-R2-2 critical assertion: WSL's 0.2.5 backup directory in .syn-recovery/backups/ MUST NOT be wiped!
    const mirrorBackup025Dir = path.join(desktopInstallRecoveryDir(crossInstall), "backups", up026.backupId!);
    expect(fs.existsSync(mirrorBackup025Dir)).toBe(true);
    const postRbView = readDesktopUpgradeState(winData, { installDir: crossInstall });
    expect(postRbView.lastGoodBackupId).toBe(up026.backupId);

    // SF-R2-2: Now explicitly roll back all the way to pre-5c 0.2.4 backup (which had NO resources/app/) -> residual resources/app/ MUST be cleaned up!
    const rbPre5c = rollbackDesktopPair({ dataDir: winData, installDir: crossInstall, backupId: up025.backupId! });
    expect(rbPre5c.ok).toBe(true);
    expect(rbPre5c.restoredVersion).toBe("0.2.4");
    expect(sha256File(path.join(crossInstall, "syn-v2.exe"))).toBe(v024ExeSha);
    expect(fs.existsSync(path.join(crossInstall, "resources", "app"))).toBe(false);

    // 4. MF-R2-1: Real Windows PowerShell E2E execution of generated desktop-recovery.ps1 (when powershell.exe + wslpath exist on WSL host)
    const psExe = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    if (fs.existsSync(psExe) && fs.existsSync("/usr/bin/wslpath")) {
      // Re-apply 0.2.5 -> 0.2.6 so .syn-recovery/ has a fresh 0.2.5 backup, then corrupt live 0.2.6 app.asar
      applyDesktopPair({ dataDir: wslData, installDir: crossInstall, packageDir: pkg025, version: "0.2.5" });
      applyDesktopPair({ dataDir: wslData, installDir: crossInstall, packageDir: pkg026, version: "0.2.6" });
      fs.writeFileSync(path.join(crossInstall, "resources", "app.asar"), Buffer.alloc(0));
      const mirrorPs1 = path.join(desktopInstallRecoveryDir(crossInstall), "desktop-recovery.ps1");
      const winPs1Path = execFileSync("wslpath", ["-w", mirrorPs1], { encoding: "utf8" }).trim();
      const winBootGuard = execFileSync("wslpath", ["-w", path.join(winData, "upgrade", "desktop-boot-guard.json")], { encoding: "utf8" }).trim();
      // DryRun MUST succeed with exit 0 and JSON output (proving Assert-SafeInside + Test-AsarHeader + Get-FileHash run cleanly in real PowerShell!)
      const dryRunRes = await execFileAsync(
        psExe,
        ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-File", winPs1Path, "-DryRun"],
        { cwd: "/mnt/c", timeout: 25_000 },
      );
      const dryJson = JSON.parse(dryRunRes.stdout.trim().split(/\r?\n/).pop()!);
      expect(dryJson.ok).toBe(true);
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.version).toBe("0.2.5");

      // Real non-dry-run recovery via real Windows PowerShell!
      const applyRes = await execFileAsync(
        psExe,
        ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-File", winPs1Path, "-BootGuardPath", winBootGuard],
        { cwd: "/mnt/c", timeout: 25_000 },
      );
      const applyJson = JSON.parse(applyRes.stdout.trim().split(/\r?\n/).pop()!);
      expect(applyJson.ok).toBe(true);
      expect(applyJson.restoredVersion).toBe("0.2.5");
      expect(sha256File(path.join(crossInstall, "syn-v2.exe"))).toBe(v025ExeSha);
      expect(sha256File(path.join(crossInstall, "resources", "app.asar"))).toBe(v025AsarSha);
      expect(verifyAsarIntegrity(path.join(crossInstall, "resources", "app.asar")).ok).toBe(true);
    }
  }, 45_000);

  it("5c-3: G4 static redline — all Stage 5c upgrade & Safe Mode modules contain zero host-kill, git push, or process-termination primitives", () => {
    const desktopUpgradeSubdir = path.resolve("src/shared/desktopUpgrade");
    const desktopUpgradeSubfiles = fs.existsSync(desktopUpgradeSubdir)
      ? fs
          .readdirSync(desktopUpgradeSubdir)
          .filter((name) => /\.(?:ts|tsx)$/.test(name) && !/\.test\./.test(name))
          .sort()
          .map((name) => path.join(desktopUpgradeSubdir, name))
      : [];
    const files = [
      path.resolve("src/shared/desktopUpgrade.ts"),
      ...desktopUpgradeSubfiles,
      path.resolve("src/main/safeMode.ts"),
      path.resolve("src/main/bootShim.ts"),
      path.resolve("src/main/main.ts"),
    ];
    const forbidden = [
      /\btaskkill\b/i,
      /\bStop-Process\b/i,
      /\bPoracode\b/i,
      /\bwinWslBridge\b/i,
      /\bwatchdog\b/i,
      /\bSIGKILL\b/,
      /\bSIGTERM\b/,
      /\bkillProcessTree\b/,
      /\bTerminateProcess\b/i,
      /\bwmic\b/i,
      /\bgit\s+push\b/i,
      /\bexecFile\b/,
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        expect(text, `${path.basename(file)} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
