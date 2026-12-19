import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DesktopUpgradeError,
  desktopInstallRecoveryDir,
  desktopRecoveryPs1Path,
  formatDesktopRecoveryCommand,
  getDesktopRawFs,
  readDesktopUpgradeState,
  rollbackDesktopPair,
  verifyAsarIntegrity,
  writeDesktopRecoveryLauncher,
  type AsarIntegrityResult,
  type DesktopFileLockProbe,
  type DesktopLockBlocker,
  type DesktopUpgradeStateView,
} from "../shared/desktopUpgrade";

export const DEFAULT_CRASH_LOOP_THRESHOLD = 3;
export const DEFAULT_CRASH_LOOP_WINDOW_MS = 120_000;

export type SafeModeReason = "manual_flag" | "corrupt_asar" | "crash_loop" | "renderer_load_failed";

const BootGuardStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  inFlightBootAt: z.string().nullable(),
  uncleanBootTimestamps: z.array(z.number().int().nonnegative()),
  lastHealthyAt: z.string().nullable(),
  lastSafeModeAt: z.string().nullable(),
  lastSafeModeReason: z.string().nullable(),
});
export type BootGuardState = z.infer<typeof BootGuardStateSchema>;

export type SafeModeBootReport = {
  safeMode: boolean;
  reason: SafeModeReason | null;
  detail: string;
  detectedAt: string;
  uncleanBootCount: number;
  asarPath: string | null;
  asarCheck: AsarIntegrityResult | null;
  installDir: string | null;
  upgradeState: DesktopUpgradeStateView;
  canOneClickRollback: boolean;
  rollbackTargetVersion: string | null;
  rollbackBackupId: string | null;
  recoveryCommand: string;
};

export type SafeModeRollbackOutcome =
  | {
      ok: true;
      mode?: "in_place" | "detached_handoff";
      restoredVersion: string;
      backupId: string;
      installDir: string;
      exeSha256: string;
      asarSha256: string;
      message: string;
    }
  | {
      ok: false;
      code: string;
      message: string;
      blockers?: DesktopLockBlocker[];
      recoveryCommand: string;
    };

export function bootGuardPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "upgrade", "desktop-boot-guard.json");
}

export function safeModePreloadPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "upgrade", "safe-mode-preload.cjs");
}

/**
 * SF-5: Writes a minimal standalone preload script under `<dataDir>/upgrade/safe-mode-preload.cjs`
 * completely decoupled from `resources/app.asar`, exposing ONLY Safe Mode recovery IPC calls.
 */
export function ensureSafeModePreloadScript(dataDir: string): string {
  const fs = getDesktopRawFs();
  const target = safeModePreloadPath(dataDir);
  const content = `"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("synDesktop", {
  platform: process.platform,
  setTitleBarTheme: (light) => ipcRenderer.send("syn:titlebar-theme", Boolean(light)),
  safeModeStatus: () => ipcRenderer.invoke("syn:safe-mode-status"),
  safeModeRollback: (opts) => ipcRenderer.invoke("syn:safe-mode-rollback", opts),
  safeModeRelaunch: () => ipcRenderer.invoke("syn:safe-mode-relaunch"),
});
`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
  return target;
}

function emptyBootGuard(): BootGuardState {
  return {
    schemaVersion: 1,
    inFlightBootAt: null,
    uncleanBootTimestamps: [],
    lastHealthyAt: null,
    lastSafeModeAt: null,
    lastSafeModeReason: null,
  };
}

export function readBootGuardState(dataDir: string): BootGuardState {
  const file = bootGuardPath(dataDir);
  try {
    const raw = getDesktopRawFs().readFileSync(file, "utf8");
    return BootGuardStateSchema.parse(JSON.parse(raw));
  } catch {
    return emptyBootGuard();
  }
}

function writeBootGuardState(dataDir: string, state: BootGuardState): void {
  const fs = getDesktopRawFs();
  const file = bootGuardPath(dataDir);
  const validated = BootGuardStateSchema.parse(state);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(validated, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } catch {
    // Never crash Electron startup or test teardown if dataDir is transient/read-only.
  }
}

function findRollbackCandidate(upgradeState: DesktopUpgradeStateView) {
  return (
    upgradeState.backups.find((b) => b.backupId === upgradeState.lastGoodBackupId && b.rollbackEligible) ??
    [...upgradeState.backups].reverse().find((b) => b.rollbackEligible) ??
    null
  );
}

export function resolvePackagedAsarPath(opts: {
  isPackaged?: boolean;
  resourcesPath?: string;
  env?: Record<string, string | undefined>;
}): string | null {
  const explicit = opts.env?.SYN_V2_ASAR_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  if (opts.isPackaged && typeof opts.resourcesPath === "string" && opts.resourcesPath.trim()) {
    return path.join(path.resolve(opts.resourcesPath), "app.asar");
  }
  return null;
}

export function resolveDesktopInstallDir(opts: {
  asarPath?: string | null;
  execPath?: string;
  env?: Record<string, string | undefined>;
  upgradeState?: DesktopUpgradeStateView;
}): string | null {
  const explicit = opts.env?.SYN_V2_INSTALL_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (opts.asarPath) {
    const parent = path.dirname(path.resolve(opts.asarPath));
    const base = path.basename(parent).toLowerCase();
    if (base === "resources") {
      const grandParent = path.dirname(parent);
      return path.basename(grandParent).toLowerCase() === "contents" ? path.dirname(grandParent) : grandParent;
    }
    return parent;
  }
  if (opts.upgradeState?.installDir) return path.resolve(opts.upgradeState.installDir);
  if (opts.execPath) return path.dirname(path.resolve(opts.execPath));
  return null;
}

export function evaluateDesktopBoot(opts: {
  dataDir: string;
  asarPath?: string | null;
  installDir?: string | null;
  argv?: string[];
  env?: Record<string, string | undefined>;
  nowMs?: number;
  crashThreshold?: number;
  crashWindowMs?: number;
  requiredAsarEntries?: string[];
  recordBoot?: boolean;
}): SafeModeBootReport {
  const nowMs = opts.nowMs ?? Date.now();
  const detectedAt = new Date(nowMs).toISOString();
  const crashThreshold = opts.crashThreshold ?? DEFAULT_CRASH_LOOP_THRESHOLD;
  const crashWindowMs = opts.crashWindowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS;
  const argv = opts.argv ?? [];
  const env = opts.env ?? {};
  const recordBoot = opts.recordBoot !== false;

  const prev = readBootGuardState(opts.dataDir);
  const unclean = prev.uncleanBootTimestamps.filter((ts) => ts >= nowMs - crashWindowMs && ts <= nowMs + 60_000);
  if (recordBoot && prev.inFlightBootAt) {
    const prevMs = Date.parse(prev.inFlightBootAt);
    if (Number.isFinite(prevMs) && prevMs >= nowMs - crashWindowMs && prevMs <= nowMs + 60_000) {
      unclean.push(Math.floor(prevMs));
    }
  }

  const asarPath = opts.asarPath ? path.resolve(opts.asarPath) : null;
  const preliminaryInstallDir =
    resolveDesktopInstallDir({ asarPath, env }) ?? (opts.installDir ? path.resolve(opts.installDir) : null);
  const upgradeState = readDesktopUpgradeState(opts.dataDir, { installDir: preliminaryInstallDir });
  const rollbackCandidate = findRollbackCandidate(upgradeState);
  const installDir =
    resolveDesktopInstallDir({
      asarPath,
      env,
      upgradeState,
    }) ?? preliminaryInstallDir;

  let safeMode = false;
  let reason: SafeModeReason | null = null;
  let detail = "正常启动校验通过";
  let asarCheck: AsarIntegrityResult | null = null;

  if (argv.includes("--safe-mode") || env.SYN_V2_SAFE_MODE === "1") {
    safeMode = true;
    reason = "manual_flag";
    detail = "通过启动参数或环境变量显式进入安全恢复模式";
  }

  if (asarPath) {
    asarCheck = verifyAsarIntegrity(asarPath, { requiredEntries: opts.requiredAsarEntries });
    if (!safeMode && !asarCheck.ok) {
      safeMode = true;
      reason = "corrupt_asar";
      detail = `检测到桌面资源包 app.asar 损坏或校验未通过：${asarCheck.reason}`;
    }
  }

  if (!safeMode && unclean.length >= crashThreshold) {
    safeMode = true;
    reason = "crash_loop";
    detail = `检测到 ${Math.round(crashWindowMs / 1000)} 秒内连续 ${unclean.length} 次异常退出，已自动进入安全恢复模式`;
  }

  if (recordBoot) {
    writeBootGuardState(opts.dataDir, {
      schemaVersion: 1,
      inFlightBootAt: safeMode ? null : detectedAt,
      uncleanBootTimestamps: unclean.slice(-10),
      lastHealthyAt: prev.lastHealthyAt,
      lastSafeModeAt: safeMode ? detectedAt : prev.lastSafeModeAt,
      lastSafeModeReason: safeMode ? reason : prev.lastSafeModeReason,
    });
  }

  return {
    safeMode,
    reason,
    detail,
    detectedAt,
    uncleanBootCount: unclean.length,
    asarPath,
    asarCheck,
    installDir,
    upgradeState,
    canOneClickRollback: Boolean(rollbackCandidate),
    rollbackTargetVersion: rollbackCandidate?.version ?? null,
    rollbackBackupId: rollbackCandidate?.backupId ?? null,
    recoveryCommand: upgradeState.recoveryCommand,
  };
}

export function buildRendererLoadFailureReport(opts: {
  dataDir: string;
  asarPath?: string | null;
  installDir?: string | null;
  errorDetail: string;
}): SafeModeBootReport {
  const nowIso = new Date().toISOString();
  const asarPath = opts.asarPath ? path.resolve(opts.asarPath) : null;
  const resolvedInstall = opts.installDir ? path.resolve(opts.installDir) : resolveDesktopInstallDir({ asarPath });
  const upgradeState = readDesktopUpgradeState(opts.dataDir, { installDir: resolvedInstall });
  const rollbackCandidate = findRollbackCandidate(upgradeState);
  const asarCheck = asarPath ? verifyAsarIntegrity(asarPath) : null;
  const prev = readBootGuardState(opts.dataDir);

  writeBootGuardState(opts.dataDir, {
    ...prev,
    inFlightBootAt: null,
    lastSafeModeAt: nowIso,
    lastSafeModeReason: asarCheck && !asarCheck.ok ? "corrupt_asar" : "renderer_load_failed",
  });

  const reason: SafeModeReason = asarCheck && !asarCheck.ok ? "corrupt_asar" : "renderer_load_failed";
  return {
    safeMode: true,
    reason,
    detail:
      reason === "corrupt_asar" && asarCheck && !asarCheck.ok
        ? `界面加载失败且检测到 app.asar 损坏：${asarCheck.reason}`
        : `主界面加载失败，已切换至安全恢复模式：${opts.errorDetail}`,
    detectedAt: nowIso,
    uncleanBootCount: prev.uncleanBootTimestamps.length,
    asarPath,
    asarCheck,
    installDir: resolvedInstall ?? upgradeState.installDir,
    upgradeState,
    canOneClickRollback: Boolean(rollbackCandidate),
    rollbackTargetVersion: rollbackCandidate?.version ?? null,
    rollbackBackupId: rollbackCandidate?.backupId ?? null,
    recoveryCommand: upgradeState.recoveryCommand,
  };
}

export function markBootHealthy(dataDir: string, nowMs = Date.now()): void {
  const prev = readBootGuardState(dataDir);
  writeBootGuardState(dataDir, {
    schemaVersion: 1,
    inFlightBootAt: null,
    uncleanBootTimestamps: [],
    lastHealthyAt: new Date(nowMs).toISOString(),
    lastSafeModeAt: prev.lastSafeModeAt,
    lastSafeModeReason: prev.lastSafeModeReason,
  });
}

export function resetBootGuard(dataDir: string, nowMs = Date.now()): void {
  writeBootGuardState(dataDir, {
    schemaVersion: 1,
    inFlightBootAt: null,
    uncleanBootTimestamps: [],
    lastHealthyAt: new Date(nowMs).toISOString(),
    lastSafeModeAt: null,
    lastSafeModeReason: null,
  });
}

/**
 * Determines whether a D2 lock failure during Safe Mode rollback is caused exclusively by
 * the currently running Safe Mode process holding its own Windows image/handle, making it
 * safe to hand off to a detached `desktop-recovery.mjs --wait-pid <selfPid> --relaunch`.
 */
export function canUseDetachedSelfRecovery(outcome: SafeModeRollbackOutcome): boolean {
  if (outcome.ok || outcome.code !== "DESKTOP_FILES_LOCKED") return false;
  const blockers = outcome.blockers ?? [];
  if (!blockers.length) return false;
  return blockers.every((b) => b.kind === "file_busy" || b.kind === "not_writable");
}

export function prepareDetachedSafeModeRecovery(opts: {
  dataDir: string;
  installDir?: string | null;
  waitPid: number;
  relaunch?: boolean;
  platform?: NodeJS.Platform;
}): { executable: string; launcherPath: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  const state = readDesktopUpgradeState(opts.dataDir, { installDir: opts.installDir, platform });
  const useMirror = state.source === "install_mirror" && Boolean(opts.installDir);
  const recoveryDir = useMirror && opts.installDir ? desktopInstallRecoveryDir(opts.installDir) : undefined;
  const mjsPath = writeDesktopRecoveryLauncher(opts.dataDir, { recoveryDir, portable: useMirror });
  const ps1Path = desktopRecoveryPs1Path(opts.dataDir, recoveryDir);
  const guardFile = bootGuardPath(opts.dataDir);

  if (platform === "win32") {
    // B2: Use Windows built-in powershell.exe (completely outside installDir, zero syn-v2.exe self-lock, zero Node prerequisite).
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-File",
      ps1Path,
      "-WaitPid",
      String(opts.waitPid),
      "-BootGuardPath",
      guardFile,
    ];
    if (opts.installDir) args.push("-InstallDir", path.resolve(opts.installDir));
    if (opts.relaunch !== false) args.push("-Relaunch");
    return { executable: "powershell.exe", launcherPath: ps1Path, args };
  }

  const args = [mjsPath, "--wait-pid", String(opts.waitPid), "--boot-guard", guardFile];
  if (opts.installDir) args.push("--install-dir", path.resolve(opts.installDir));
  if (opts.relaunch !== false) args.push("--relaunch");
  return { executable: process.execPath, launcherPath: mjsPath, args };
}

export function executeSafeModeRollback(opts: {
  dataDir: string;
  installDir?: string | null;
  backupId?: string;
  currentPid?: number;
  selfExecPath?: string;
  probeFileLock?: DesktopFileLockProbe;
}): SafeModeRollbackOutcome {
  const stateView = readDesktopUpgradeState(opts.dataDir, { installDir: opts.installDir });
  const recoveryCommand = stateView.recoveryCommand || formatDesktopRecoveryCommand(opts.dataDir);
  try {
    const result = rollbackDesktopPair({
      dataDir: opts.dataDir,
      installDir: opts.installDir ?? undefined,
      backupId: opts.backupId,
      currentPid: opts.currentPid ?? process.pid,
      allowSelfBinaryRename: true,
      selfExecPath: opts.selfExecPath ?? process.execPath,
      probeFileLock: opts.probeFileLock,
    });
    resetBootGuard(opts.dataDir);
    return {
      ok: true,
      mode: "in_place",
      restoredVersion: result.restoredVersion,
      backupId: result.backupId,
      installDir: result.installDir,
      exeSha256: result.exeSha256,
      asarSha256: result.asarSha256,
      message: `已成对回退到上一正常版本 ${result.restoredVersion}（exe 与 app.asar 校验均通过），点击重启即可恢复。`,
    };
  } catch (err) {
    if (err instanceof DesktopUpgradeError) {
      return {
        ok: false,
        code: err.code,
        message: err.message,
        blockers: Array.isArray(err.details?.blockers) ? (err.details.blockers as DesktopLockBlocker[]) : undefined,
        recoveryCommand,
      };
    }
    return {
      ok: false,
      code: "ROLLBACK_FAILED",
      message: err instanceof Error ? err.message : String(err),
      recoveryCommand,
    };
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const REASON_TITLES: Record<SafeModeReason, string> = {
  corrupt_asar: "检测到应用包 app.asar 损坏",
  crash_loop: "检测到连续异常退出",
  renderer_load_failed: "主界面资源加载失败",
  manual_flag: "已手动进入安全恢复模式",
};

/**
 * Generates a completely self-contained HTML recovery window with zero external dependencies
 * so it remains renderable even when resources/app.asar is corrupted.
 * Includes a 40px frameless window drag region, light/dark titlebar theme sync, and command copy button (SF-3).
 */
export function buildSafeModeHtml(report: SafeModeBootReport): string {
  const reasonLabel = report.reason ? REASON_TITLES[report.reason] : "安全恢复模式";
  const currentVer = report.upgradeState.activeVersion ?? "未知";
  const targetVer = report.rollbackTargetVersion ?? "暂无可回退备份";
  const backupId = report.rollbackBackupId ?? "无";
  const asarErrorCode = report.asarCheck && !report.asarCheck.ok ? report.asarCheck.code : null;
  const rollbackDisabledAttr = report.canOneClickRollback ? "" : " disabled";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>Syn 安全恢复模式 (Safe Mode)</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #111215;
    --card: #1a1c22;
    --border: #2c303a;
    --text: #f3f4f6;
    --muted: #a1a1aa;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --warn-fg: #fbbf24;
    --ok-bg: rgba(16, 185, 129, 0.14);
    --ok-fg: #34d399;
    --err-bg: rgba(239, 68, 68, 0.14);
    --err-fg: #f87171;
    --primary: #2563eb;
    --primary-hover: #1d4ed8;
    --code-bg: #0c0d10;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9;
      --card: #ffffff;
      --border: #e4e7ec;
      --text: #111827;
      --muted: #52525b;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --ok-bg: #d1fae5;
      --ok-fg: #065f46;
      --err-bg: #fee2e2;
      --err-fg: #991b1b;
      --primary: #1d4ed8;
      --primary-hover: #1e40af;
      --code-bg: #f1f5f9;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex;
    flex-direction: column;
  }
  .dragbar {
    height: 40px;
    width: 100%;
    flex-shrink: 0;
    -webkit-app-region: drag;
    display: flex;
    align-items: center;
    padding: 0 16px;
    font-size: 12px;
    color: var(--muted);
    user-select: none;
  }
  .stage {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px 24px 28px;
  }
  main {
    width: 100%;
    max-width: 640px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 28px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.22);
    -webkit-app-region: no-drag;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--warn-bg);
    color: var(--warn-fg);
  }
  h1 { margin: 14px 0 8px; font-size: 20px; line-height: 1.3; }
  p { margin: 0 0 12px; color: var(--muted); }
  .panel {
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
    margin: 14px 0;
    font-size: 13px;
  }
  .row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; border-bottom: 1px dashed var(--border); }
  .row:last-child { border-bottom: 0; }
  .k { color: var(--muted); flex-shrink: 0; }
  .v { color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; text-align: right; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
  button {
    -webkit-app-region: no-drag;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 16px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    background: transparent;
    color: var(--text);
  }
  button.primary {
    background: var(--primary);
    border-color: var(--primary);
    color: #ffffff;
  }
  button.primary:hover:not(:disabled) { background: var(--primary-hover); }
  button.small { padding: 4px 10px; font-size: 12px; font-weight: 500; white-space: nowrap; flex-shrink: 0; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .status {
    margin-top: 14px;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 13px;
    display: none;
  }
  .status.ok { display: block; background: var(--ok-bg); color: var(--ok-fg); }
  .status.err { display: block; background: var(--err-bg); color: var(--err-fg); }
  .cmd-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
  code {
    display: block;
    margin-top: 6px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--code-bg);
    border: 1px solid var(--border);
    font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: var(--text);
    word-break: break-all;
  }
</style>
</head>
<body>
  <header class="dragbar" data-testid="safe-mode-dragbar">Syn · Safe Mode</header>
  <div class="stage">
  <main data-testid="safe-mode-window" data-reason="${escapeHtml(report.reason ?? "unknown")}">
    <span class="badge">Syn 安全恢复模式 · Safe Mode</span>
    <h1>${escapeHtml(reasonLabel)}</h1>
    <p data-testid="safe-mode-detail">${escapeHtml(report.detail)}</p>

    <div class="panel" aria-label="恢复诊断信息">
      <div class="row"><span class="k">触发原因</span><span class="v">${escapeHtml(report.reason ?? "unknown")}${asarErrorCode ? ` (${escapeHtml(asarErrorCode)})` : ""}</span></div>
      <div class="row"><span class="k">当前记录版本</span><span class="v">${escapeHtml(currentVer)}</span></div>
      <div class="row"><span class="k">可回退上一版</span><span class="v" data-testid="safe-mode-rollback-target">${escapeHtml(targetVer)}</span></div>
      <div class="row"><span class="k">备份编号</span><span class="v">${escapeHtml(backupId)}</span></div>
      ${report.asarPath ? `<div class="row"><span class="k">检测路径</span><span class="v">${escapeHtml(report.asarPath)}</span></div>` : ""}
    </div>

    <div class="actions">
      <button id="rollback-btn" class="primary" data-testid="safe-mode-rollback-btn"${rollbackDisabledAttr}>一键回退到上一正常版本</button>
      <button id="relaunch-btn" data-testid="safe-mode-relaunch-btn">重新启动 Syn</button>
    </div>

    <div id="status-box" class="status" role="status" aria-live="polite" data-testid="safe-mode-status"></div>

    <div style="margin-top: 18px;">
      <div class="cmd-head">
        <p style="margin: 0; font-size: 12px;">如因 Windows 文件占用无法原地回退，可关闭 Syn 后运行独立恢复命令（不触碰源码与外部宿主）：</p>
        <button id="copy-cmd-btn" class="small" data-testid="safe-mode-copy-cmd-btn">复制命令</button>
      </div>
      <code id="recovery-cmd" data-testid="safe-mode-recovery-cmd">${escapeHtml(report.recoveryCommand)}</code>
    </div>
  </main>
  </div>
<script>
  (function () {
    const rollbackBtn = document.getElementById("rollback-btn");
    const relaunchBtn = document.getElementById("relaunch-btn");
    const copyCmdBtn = document.getElementById("copy-cmd-btn");
    const recoveryCmd = document.getElementById("recovery-cmd");
    const statusBox = document.getElementById("status-box");
    const mql = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)");
    function syncTitleBarTheme() {
      if (window.synDesktop && typeof window.synDesktop.setTitleBarTheme === "function" && mql) {
        try { window.synDesktop.setTitleBarTheme(Boolean(mql.matches)); } catch {}
      }
    }
    syncTitleBarTheme();
    if (mql && typeof mql.addEventListener === "function") mql.addEventListener("change", syncTitleBarTheme);

    function setStatus(kind, text) {
      statusBox.className = "status " + kind;
      statusBox.textContent = text;
    }
    if (copyCmdBtn && recoveryCmd) {
      copyCmdBtn.addEventListener("click", async function () {
        const text = recoveryCmd.textContent || "";
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
          }
          copyCmdBtn.textContent = "已复制";
          setTimeout(function () { copyCmdBtn.textContent = "复制命令"; }, 1800);
        } catch {
          setStatus("err", "剪贴板不可用，请手动选中下方命令复制。");
        }
      });
    }
    if (rollbackBtn) {
      rollbackBtn.addEventListener("click", async function () {
        if (!window.synDesktop || typeof window.synDesktop.safeModeRollback !== "function") {
          setStatus("err", "当前恢复页未连接到桌面回退桥接，请使用下方独立恢复命令。");
          return;
        }
        rollbackBtn.disabled = true;
        setStatus("ok", "正在执行成对校验与回退，请稍候…");
        try {
          const res = await window.synDesktop.safeModeRollback();
          if (res && res.ok) {
            setStatus("ok", res.message || ("已成功回退到版本 " + res.restoredVersion + "，请点击「重新启动 Syn」。"));
            if (relaunchBtn) relaunchBtn.classList.add("primary");
          } else {
            rollbackBtn.disabled = false;
            setStatus("err", (res && res.message) || "回退未完成，请先关闭占用后重试。");
          }
        } catch (err) {
          rollbackBtn.disabled = false;
          setStatus("err", "回退失败：" + (err && err.message ? err.message : String(err)));
        }
      });
    }
    if (relaunchBtn) {
      relaunchBtn.addEventListener("click", async function () {
        if (!window.synDesktop || typeof window.synDesktop.safeModeRelaunch !== "function") {
          setStatus("err", "请手动关闭本窗口后重新打开 Syn。");
          return;
        }
        relaunchBtn.disabled = true;
        try {
          await window.synDesktop.safeModeRelaunch();
        } catch (err) {
          relaunchBtn.disabled = false;
          setStatus("err", "重启请求失败：" + (err && err.message ? err.message : String(err)));
        }
      });
    }
  })();
</script>
</body>
</html>`;
}

export function buildSafeModeDataUrl(report: SafeModeBootReport): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildSafeModeHtml(report))}`;
}
