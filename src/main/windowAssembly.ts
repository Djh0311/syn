import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, Menu, nativeImage } from "electron";
import type { MachineNodeConfig } from "../shared/protocol";
import { RemoteKernelClient } from "../shared/remoteClient";
import { adoptDesktopBaseline, readDesktopUpgradeState } from "../shared/desktopUpgrade";
import {
  buildRendererLoadFailureReport,
  buildSafeModeDataUrl,
  ensureSafeModePreloadScript,
  evaluateDesktopBoot,
  markBootHealthy,
  resolveDesktopInstallDir,
  resolvePackagedAsarPath,
  type SafeModeBootReport,
} from "./safeMode";
import type { MascotController } from "./mascotWindow";
import type { TrustedWindows } from "./spotlightWindow";
import type { GuardLogger } from "./stabilityGuards";
import type { TrayMemory } from "./trayTicker";
import { attachMainWindowControls } from "./windowControls";

export interface BootContext {
  currentAsarPath: string | null;
  currentInstallDir: string | null;
  bootReport: SafeModeBootReport;
}

/** Resolve packaged ASAR, install dir, and initial Safe Mode boot evaluation. */
export function resolveBootContext(params: {
  dataDir: string;
  isPackaged: boolean;
  resourcesPath?: string;
  execPath?: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  existingReport: SafeModeBootReport | null;
}): BootContext {
  const currentAsarPath = resolvePackagedAsarPath({
    isPackaged: params.isPackaged,
    resourcesPath: params.resourcesPath,
    env: params.env,
  });
  const currentInstallDir = resolveDesktopInstallDir({
    asarPath: currentAsarPath,
    execPath: params.execPath,
    env: params.env,
    upgradeState: readDesktopUpgradeState(params.dataDir),
  });
  const bootReport =
    params.existingReport ??
    evaluateDesktopBoot({
      dataDir: params.dataDir,
      asarPath: currentAsarPath,
      installDir: currentInstallDir,
      argv: params.argv,
      env: params.env,
      recordBoot: params.env.SYN_V2_BOOT_SHIM_VERIFIED !== "1",
    });
  return { currentAsarPath, currentInstallDir, bootReport };
}

/** Construct the main BrowserWindow with platform chrome, context menu, and window controls. */
export function createMainBrowserWindow(params: {
  dataDir: string;
  defaultPreloadScript: string;
  safeMode: boolean;
  platform: NodeJS.Platform;
  trustedWindows: TrustedWindows;
  mascot: MascotController;
}): BrowserWindow {
  const isMac = params.platform === "darwin";
  const isWin = params.platform === "win32";
  let preloadScript = params.defaultPreloadScript;
  if (params.safeMode) {
    try {
      preloadScript = ensureSafeModePreloadScript(params.dataDir);
    } catch {
      preloadScript = params.defaultPreloadScript;
    }
  }
  const window = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 960,
    minHeight: 620,
    title: "Syn",
    backgroundColor: "#111111",
    ...(isMac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 15 } } : {}),
    ...(isWin
      ? { titleBarStyle: "hidden" as const, titleBarOverlay: { color: "#00000000", symbolColor: "#a1a1aa", height: 40 } }
      : {}),
    webPreferences: { preload: preloadScript, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  if (isWin) {
    window.webContents.on("context-menu", (_, menuParams) => {
      if (!menuParams.isEditable && !menuParams.selectionText) return;
      const flags = menuParams.editFlags;
      Menu.buildFromTemplate([
        { role: "copy", label: "复制", enabled: flags.canCopy },
        { role: "cut", label: "剪切", enabled: flags.canCut },
        { role: "paste", label: "粘贴", enabled: flags.canPaste },
        { role: "selectAll", label: "全选", enabled: flags.canSelectAll },
      ]).popup({ window });
    });
  }
  params.trustedWindows.add(window);
  params.mascot.attachMainWindow(window);
  attachMainWindowControls(window, params.platform);
  return window;
}

/** Wire load lifecycle, safe-mode recovery, and initial renderer URL/file loading for the main window. */
export async function loadMainWindowContent(params: {
  window: BrowserWindow;
  dataDir: string;
  currentAsarPath?: string | null;
  currentInstallDir?: string | null;
  isPackaged: boolean;
  devServerUrl?: string;
  rendererHtmlPath: string;
  appVersion?: string;
  isQuitting: () => boolean;
  getBootReport: () => SafeModeBootReport | null;
  setBootReport: (report: SafeModeBootReport) => void;
  logger: GuardLogger;
  onDidFinishLoad: () => void;
}): Promise<(errorDetail: string) => Promise<{ ok: boolean }>> {
  const enterSafeModeInWindow = async (report: SafeModeBootReport) => {
    params.setBootReport(report);
    params.logger.write("warn", `Safe Mode active (${report.reason ?? "unknown"}): ${report.detail}`);
    if (!params.window.isDestroyed() && typeof params.window.loadURL === "function" && !params.isQuitting()) {
      await params.window.loadURL(buildSafeModeDataUrl(report));
    }
  };
  const triggerSafeModeRecovery = async (errorDetail: string) => {
    const report = buildRendererLoadFailureReport({
      dataDir: params.dataDir,
      asarPath: params.currentAsarPath,
      installDir: params.currentInstallDir,
      errorDetail,
    });
    await enterSafeModeInWindow(report);
    return { ok: true };
  };
  params.window.webContents?.on?.("did-finish-load", () => {
    if (!params.getBootReport()?.safeMode) markBootHealthy(params.dataDir);
    params.onDidFinishLoad();
  });
  params.window.webContents?.on?.("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || params.getBootReport()?.safeMode) return;
    if (typeof validatedURL === "string" && validatedURL.startsWith("data:")) return;
    const failureReport = buildRendererLoadFailureReport({
      dataDir: params.dataDir,
      asarPath: params.currentAsarPath,
      installDir: params.currentInstallDir,
      errorDetail: `${errorDescription || "load failed"} (code ${errorCode})`,
    });
    void enterSafeModeInWindow(failureReport).catch(() => {});
  });
  const initialReport = params.getBootReport();
  if (initialReport?.safeMode) {
    await enterSafeModeInWindow(initialReport);
    return triggerSafeModeRecovery;
  }
  try {
    if (!params.isPackaged && params.devServerUrl) await params.window.loadURL(params.devServerUrl);
    else await params.window.loadFile(params.rendererHtmlPath);
    if (!params.getBootReport()?.safeMode) {
      markBootHealthy(params.dataDir);
      if (params.isPackaged && params.currentAsarPath && params.currentInstallDir) {
        try {
          adoptDesktopBaseline({
            dataDir: params.dataDir,
            installDir: params.currentInstallDir,
            version: params.appVersion,
          });
        } catch {}
      }
    }
  } catch (err) {
    const failureReport = buildRendererLoadFailureReport({
      dataDir: params.dataDir,
      asarPath: params.currentAsarPath,
      installDir: params.currentInstallDir,
      errorDetail: err instanceof Error ? err.message : String(err),
    });
    await enterSafeModeInWindow(failureReport);
  }
  return triggerSafeModeRecovery;
}

/** Resolve the platform tray icon from the packaged build directory. */
export function resolveDesktopTrayIcon(platform: NodeJS.Platform, buildDir: string) {
  const trayCandidates =
    platform === "darwin"
      ? [join(buildDir, "trayTemplate.png"), join(buildDir, "icon.png")]
      : [join(buildDir, "tray.ico"), join(buildDir, "icon.ico"), join(buildDir, "icon.png")];
  let icon = nativeImage.createEmpty();
  for (const candidate of trayCandidates) {
    if (!existsSync(candidate)) continue;
    const loaded = nativeImage.createFromPath(candidate);
    if (!loaded.isEmpty()) {
      icon = loaded;
      break;
    }
  }
  if (platform === "darwin" && !icon.isEmpty()) {
    icon.setTemplateImage?.(true);
  }
  return icon.isEmpty()
    ? nativeImage.createEmpty()
    : platform === "darwin"
      ? icon
      : icon.resize({ width: 16, height: 16 });
}

/** Resolve configured local and remote nodes for tray fallback polling. */
export async function resolveConfiguredTrayNodes(params: {
  origin: string;
  kernelPort: string;
  cachedNodes: () => Promise<MachineNodeConfig[]>;
  localCredential: (nodes: MachineNodeConfig[]) => Promise<string | null | undefined>;
  fetchFn: typeof fetch;
  defaultLocalLabel: () => string;
  onLocalLabel: (label: string) => void;
}): Promise<MachineNodeConfig[]> {
  const cached = await params.cachedNodes().catch(() => []);
  const token = await params.localCredential(cached);
  const localClient = new RemoteKernelClient(params.origin, { token: token ?? undefined, fetch: params.fetchFn });
  try {
    const configs = await localClient.listNodeConfigs(AbortSignal.timeout(3000));
    const localNode = configs.find((n) => n.isLocal);
    if (localNode?.label) params.onLocalLabel(localNode.label);
    return configs.map((n) => (n.isLocal ? { ...n, baseUrl: params.origin, token: token ?? "" } : n));
  } catch {
    const local = cached.find((n) => n.isLocal || new URL(n.baseUrl).origin === params.origin);
    if (local?.label) params.onLocalLabel(local.label);
    return [
      {
        nodeId: local?.nodeId ?? "local-" + params.kernelPort,
        label: local?.label ?? params.defaultLocalLabel(),
        baseUrl: params.origin,
        isLocal: true,
        token: token ?? "",
      },
      ...cached.filter((n) => n !== local && !n.isLocal && Boolean(n.token)),
    ];
  }
}

/** Fetch local kernel/agent memory metrics for the tray menu footer. */
export async function fetchTrayMemoryMetrics(params: {
  origin: string;
  machineLabel: string;
  prevMemory: TrayMemory;
  token?: string;
  fetchFn: typeof fetch;
}): Promise<TrayMemory> {
  const observedAt = new Date().toISOString();
  try {
    const response = await params.fetchFn(params.origin + "/api/ops/memory", {
      headers: params.token ? { authorization: "Bearer " + params.token } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const data = await response.json();
    const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
    return {
      machineLabel: params.machineLabel,
      observedAt: typeof data.observedAt === "string" ? data.observedAt : observedAt,
      kernelBytes: number(data.kernel?.rssBytes),
      agentBytes: data.processMetricsAvailable ? number(data.agents?.rssBytes) : undefined,
      agentCount: number(data.agents?.processCount),
    };
  } catch (err) {
    const msg = err instanceof Error && err.message ? err.message : "memory unavailable";
    return {
      ...params.prevMemory,
      machineLabel: params.machineLabel,
      observedAt: params.prevMemory.observedAt ?? observedAt,
      error: msg,
    };
  }
}
