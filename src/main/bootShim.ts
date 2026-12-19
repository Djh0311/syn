/**
 * B1 External Boot Shim (`resources/app/boot.cjs`, located OUTSIDE `resources/app.asar`).
 *
 * Electron loads `resources/app/package.json` before `resources/app.asar`.
 * Because this shim resides outside `app.asar`, it STILL EXECUTES even when `resources/app.asar`
 * has a completely corrupted header, is truncated to 0 bytes, or fails to parse.
 *
 * Flow:
 *   1. Inspect `resources/app.asar` via `original-fs` + `BootGuard` crash-loop detector.
 *   2. If healthy -> set `SYN_V2_BOOT_SHIM_VERIFIED=1` and `require(app.asar/dist/main/main.cjs)`.
 *      If requiring `main.cjs` throws -> fall through to Safe Mode Recovery Window!
 *   3. If corrupted / crash-loop / `--safe-mode` -> open standalone Safe Mode Recovery Window
 *      with zero dependency on `app.asar`, supporting one-click paired rollback (POSIX in-place
 *      or Windows detached PowerShell handoff with zero forced process termination).
 */
import { spawn as spawnDetached } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { app, BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { readDesktopUpgradeState } from "../shared/desktopUpgrade";
import {
  buildRendererLoadFailureReport,
  buildSafeModeDataUrl,
  canUseDetachedSelfRecovery,
  ensureSafeModePreloadScript,
  evaluateDesktopBoot,
  executeSafeModeRollback,
  prepareDetachedSafeModeRecovery,
  resetBootGuard,
  resolveDesktopInstallDir,
  resolvePackagedAsarPath,
  type SafeModeBootReport,
} from "./safeMode";

const dataDir = process.env.SYN_V2_DATA_DIR || path.join(homedir(), ".syn-v2");
const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
const asarPath = resolvePackagedAsarPath({
  isPackaged: app.isPackaged !== false,
  resourcesPath: resourcesPath ?? path.resolve(__dirname, ".."),
  env: process.env,
});
const installDir = resolveDesktopInstallDir({
  asarPath,
  execPath: typeof process.execPath === "string" ? process.execPath : undefined,
  env: process.env,
  upgradeState: readDesktopUpgradeState(dataDir),
});

let activeSafeModeReport: SafeModeBootReport | null = null;
let safeWin: BrowserWindow | null = null;

function assertTrustedSafeWindow(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (
    !safeWin ||
    safeWin.isDestroyed?.() ||
    event.sender !== safeWin.webContents ||
    event.senderFrame !== safeWin.webContents.mainFrame
  ) {
    throw new Error("无效的安全恢复窗口");
  }
}

function launchSafeModeShell(report: SafeModeBootReport): void {
  activeSafeModeReport = report;
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";

  ipcMain.on("syn:titlebar-theme", (event, light: unknown) => {
    try {
      assertTrustedSafeWindow(event);
    } catch {
      return;
    }
    if (isWin && safeWin && typeof safeWin.setTitleBarOverlay === "function") {
      try {
        safeWin.setTitleBarOverlay({ color: "#00000000", symbolColor: light ? "#52525b" : "#a1a1aa", height: 40 });
      } catch {}
    }
  });

  ipcMain.removeHandler?.("syn:safe-mode-status");
  ipcMain.handle("syn:safe-mode-status", (event) => {
    assertTrustedSafeWindow(event);
    return activeSafeModeReport;
  });

  ipcMain.removeHandler?.("syn:safe-mode-rollback");
  ipcMain.handle("syn:safe-mode-rollback", (event, rawOpts?: unknown) => {
    assertTrustedSafeWindow(event);
    if (!activeSafeModeReport?.safeMode) throw new Error("仅允许在安全恢复模式下执行回退");
    const opts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? (rawOpts as Record<string, unknown>) : {};
    const backupId = typeof opts.backupId === "string" && opts.backupId.trim() ? opts.backupId.trim() : undefined;
    const targetInstallDir =
      activeSafeModeReport.installDir ??
      installDir ??
      readDesktopUpgradeState(dataDir, { installDir }).installDir ??
      undefined;

    const outcome = executeSafeModeRollback({
      dataDir,
      installDir: targetInstallDir,
      backupId,
      currentPid: process.pid,
      selfExecPath: typeof process.execPath === "string" ? process.execPath : undefined,
    });
    if (outcome.ok) {
      activeSafeModeReport = {
        ...activeSafeModeReport,
        upgradeState: readDesktopUpgradeState(dataDir, { installDir: targetInstallDir }),
      };
      return outcome;
    }

    // B2: On Windows, when Safe Mode itself holds OS file locks on syn-v2.exe / app.asar,
    // hand off to built-in powershell.exe running desktop-recovery.ps1 (completely outside installDir, zero force kill).
    if (process.platform === "win32" && canUseDetachedSelfRecovery(outcome)) {
      try {
        const plan = prepareDetachedSafeModeRecovery({
          dataDir,
          installDir: targetInstallDir,
          waitPid: process.pid,
          relaunch: true,
          platform: "win32",
        });
        const child = spawnDetached(plan.executable, plan.args, {
          cwd: tmpdir(),
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
        setTimeout(() => {
          if (typeof app.quit === "function") app.quit();
        }, 300);
        return {
          ok: true as const,
          mode: "detached_handoff" as const,
          restoredVersion: activeSafeModeReport.rollbackTargetVersion ?? "previous",
          backupId: activeSafeModeReport.rollbackBackupId ?? "",
          installDir: targetInstallDir ?? "",
          exeSha256: "",
          asarSha256: "",
          message: "已交由 Windows 独立恢复脚本接管：当前恢复窗即将正常退出，待文件占用释放后自动成对回退并重启 Syn。",
        };
      } catch {
        // Return original structured D2 outcome with copyable PowerShell command below.
      }
    }
    return outcome;
  });

  ipcMain.removeHandler?.("syn:safe-mode-relaunch");
  ipcMain.handle("syn:safe-mode-relaunch", (event) => {
    assertTrustedSafeWindow(event);
    resetBootGuard(dataDir);
    if (typeof app.relaunch === "function") app.relaunch();
    if (typeof app.exit === "function") app.exit(0);
    return { ok: true };
  });

  const openSafeWindow = async () => {
    if (safeWin && !safeWin.isDestroyed?.()) {
      safeWin.show?.();
      safeWin.focus?.();
      return;
    }
    const preloadScript = ensureSafeModePreloadScript(dataDir);
    safeWin = new BrowserWindow({
      width: 960,
      height: 760,
      minWidth: 720,
      minHeight: 560,
      title: "Syn 安全恢复模式 (Safe Mode)",
      backgroundColor: "#111215",
      ...(isMac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 15 } } : {}),
      ...(isWin ? { titleBarStyle: "hidden" as const, titleBarOverlay: { color: "#00000000", symbolColor: "#a1a1aa", height: 40 } } : {}),
      webPreferences: {
        preload: preloadScript,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    safeWin.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    safeWin.on("closed", () => {
      safeWin = null;
    });
    await safeWin.loadURL(buildSafeModeDataUrl(report));
  };

  app.whenReady().then(async () => {
    await openSafeWindow();
    app.on?.("activate", () => {
      void openSafeWindow();
    });
  });
  app.on?.("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit?.();
  });
}

const bootReport = evaluateDesktopBoot({
  dataDir,
  asarPath,
  installDir,
  argv: Array.isArray(process.argv) ? process.argv : [],
  env: process.env,
  requiredAsarEntries: ["package.json", "dist/main/main.cjs"],
});

if (bootReport.safeMode) {
  launchSafeModeShell(bootReport);
} else {
  const mainEntry =
    process.env.SYN_V2_MAIN_ENTRY_OVERRIDE ||
    (asarPath ? path.join(asarPath, "dist", "main", "main.cjs") : path.join(__dirname, "main.cjs"));
  try {
    process.env.SYN_V2_BOOT_SHIM_VERIFIED = "1";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(mainEntry);
  } catch (err) {
    delete process.env.SYN_V2_BOOT_SHIM_VERIFIED;
    const failureReport = buildRendererLoadFailureReport({
      dataDir,
      asarPath,
      installDir,
      errorDetail: `外部引导层加载主程序失败：${err instanceof Error ? err.message : String(err)}`,
    });
    launchSafeModeShell(failureReport);
  }
}
