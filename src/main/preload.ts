import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { HttpProxyRequest, HttpProxyResponse, MachineNodeConfig } from "../shared/protocol";

import type { TelemetryConfig } from "../shared/uxSensorSchema";

type NotificationTarget = { nodeId?: string; threadId?: string };
type ClickListener = (target: NotificationTarget) => void;
const clickListeners = new Set<ClickListener>();
let pendingClick: NotificationTarget | undefined;
ipcRenderer.on("syn:notification-click", (_event, target: NotificationTarget) => {
  if (!clickListeners.size) pendingClick = target;
  for (const listener of clickListeners) listener(target);
});
type DeepLinkListener = (url: string) => void;
const deepLinkListeners = new Set<DeepLinkListener>();
let pendingDeepLink: string | undefined;
ipcRenderer.on("syn:deep-link", (_event, url: unknown) => {
  if (typeof url !== "string" || !url.trim()) return;
  if (!deepLinkListeners.size) pendingDeepLink = url;
  for (const listener of deepLinkListeners) listener(url);
});
type SpotlightQuoteListener = (quote: import("../shared/contracts/mascot").SpotlightQuoteSeed) => void;
const quoteListeners = new Set<SpotlightQuoteListener>();
let pendingQuote: import("../shared/contracts/mascot").SpotlightQuoteSeed | undefined;
ipcRenderer.on("syn:spotlight-seed-quote", (_event, quote: unknown) => {
  if (!quote || typeof quote !== "object" || typeof (quote as { text?: unknown }).text !== "string") return;
  const parsed = quote as import("../shared/contracts/mascot").SpotlightQuoteSeed;
  if (!quoteListeners.size) pendingQuote = parsed;
  for (const listener of quoteListeners) listener(parsed);
});
type SpotlightOpenFileTarget = import("./spotlightWindow").SpotlightOpenFileTarget;
type SpotlightOpenFileListener = (target: SpotlightOpenFileTarget) => void;
const spotlightFileListeners = new Set<SpotlightOpenFileListener>();
let pendingSpotlightFile: SpotlightOpenFileTarget | undefined;
ipcRenderer.on("syn:spotlight-open-file", (_event, target: unknown) => {
  if (!target || typeof target !== "object" || typeof (target as { relPath?: unknown }).relPath !== "string") return;
  const parsed = target as SpotlightOpenFileTarget;
  if (!spotlightFileListeners.size) pendingSpotlightFile = parsed;
  for (const listener of spotlightFileListeners) listener(parsed);
});
const api = {
  flushUxSensor: (events: unknown[]): Promise<{ written: number; rejected: number }> => ipcRenderer.invoke("syn:ux-sensor-flush", events),
  reportRendererCrash: (payload: unknown): Promise<void> => ipcRenderer.invoke("syn:report-renderer-crash", payload),
  getTelemetryConfig: (): Promise<TelemetryConfig> => ipcRenderer.invoke("syn:telemetry-get-config"),
  setTelemetryConfig: (patch: unknown): Promise<{ config: TelemetryConfig; persisted: boolean }> => ipcRenderer.invoke("syn:telemetry-set-config", patch),
  appMemory: (): Promise<import("./trayTicker").AppMemory> => ipcRenderer.invoke("syn:app-memory"),
  syncTray: (threads: import("./trayTicker").TrayThread[]): Promise<void> => ipcRenderer.invoke("syn:tray-sync", threads),
  onReleaseIdle: (callback: () => void) => {
    const listener = () => callback(); ipcRenderer.on("syn:release-idle-memory", listener);
    return () => { ipcRenderer.removeListener("syn:release-idle-memory", listener); };
  },
  fileSave: {
    begin: (name: string, size: number, sourcePath?: string) => ipcRenderer.invoke("syn:file-save", name, size, sourcePath),
    write: (id: string, offset: number, chunk: Uint8Array, sha256?: string) => ipcRenderer.invoke("syn:file-write", id, offset, chunk, sha256),
    finish: (id: string) => ipcRenderer.invoke("syn:file-finish", id),
    cancel: (id: string) => ipcRenderer.invoke("syn:file-cancel", id),
  },
  copyFile: (path: string) => ipcRenderer.invoke("syn:copy-file", path),
  readClipboardFiles: (): Promise<string[]> => ipcRenderer.invoke("syn:read-clipboard-files"),
  stageTempFileCopy: (opts: import("../shared/contracts/desktopBridge").StageTempFileCopyOptions): Promise<{ tempPath: string }> =>
    ipcRenderer.invoke("syn:stage-temp-file-copy", opts),
  trashLocalItem: (localPath: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("syn:trash-local-item", localPath),
  copyImage: (dataUrl: string): Promise<void> => ipcRenderer.invoke("syn:copy-image", dataUrl),
  saveImage: (dataUrl: string, suggestedName?: string): Promise<import("../shared/contracts/desktopBridge").SaveImageResult> =>
    ipcRenderer.invoke("syn:save-image", dataUrl, suggestedName),
  spotlightStatus: (): Promise<import("./spotlightWindow").SpotlightStatus> => ipcRenderer.invoke("syn:spotlight-status"),
  configureSpotlight: (enabled: boolean, accelerator: string): Promise<import("./spotlightWindow").SpotlightConfigureReceipt> => ipcRenderer.invoke("syn:spotlight-configure", enabled, accelerator),
  hideSpotlight: (): Promise<void> => ipcRenderer.invoke("syn:spotlight-hide"),
  readSpotlightClipboard: (): Promise<{ text: string }> => ipcRenderer.invoke("syn:spotlight-clipboard"),
  transferSpotlight: (target: { nodeId: string; threadId: string }): Promise<void> => ipcRenderer.invoke("syn:spotlight-transfer", target),
  spotlightOpenFile: (target: SpotlightOpenFileTarget): Promise<void> => ipcRenderer.invoke("syn:spotlight-open-file", target),
  onSpotlightOpenFile: (callback: SpotlightOpenFileListener) => {
    spotlightFileListeners.add(callback);
    if (pendingSpotlightFile) {
      callback(pendingSpotlightFile);
      pendingSpotlightFile = undefined;
    }
    return () => { spotlightFileListeners.delete(callback); };
  },
  setSleepBlocker: (running:number, enabled:boolean): Promise<void> => ipcRenderer.invoke("syn:set-sleep-blocker", running, enabled),
  notifyUser: (title: string, body: string, target?: NotificationTarget): Promise<void> =>
    ipcRenderer.invoke("syn:notify", title, body, target),
  onNotificationClick: (callback: ClickListener) => {
    clickListeners.add(callback);
    if (pendingClick) {
      callback(pendingClick);
      pendingClick = undefined;
    }
    return () => { clickListeners.delete(callback); };
  },
  onDeepLink: (callback: DeepLinkListener) => {
    deepLinkListeners.add(callback);
    if (pendingDeepLink) {
      callback(pendingDeepLink);
      pendingDeepLink = undefined;
    }
    return () => { deepLinkListeners.delete(callback); };
  },
  openExternal: (url:string):Promise<void> => ipcRenderer.invoke("syn:open-external",url),
  oauthRelayStart: (opts: {
    kind: "account" | "mcp" | "terminal";
    provider?: string;
    callbackPath?: string;
    hostLabel?: "127.0.0.1" | "localhost";
    preferredPort?: number;
    listenPort?: number;
    machineId?: string;
    nodeBaseUrl?: string;
    completePath?: string;
    authToken?: string;
    expectedState?: string;
    relayToken?: string;
  }): Promise<{ relayId: string; callbackUrl: string; fallbackPasteOnly?: boolean; reason?: string }> =>
    ipcRenderer.invoke("syn:oauth-relay-start", opts),
  oauthRelayBind: (opts: {
    relayId: string;
    nodeBaseUrl?: string;
    completePath?: string;
    expectedState?: string;
    relayToken?: string;
    machineId?: string;
  }): Promise<{ ok: true; callbackUrl: string }> => ipcRenderer.invoke("syn:oauth-relay-bind", opts),
  oauthRelayWait: (relayId: string): Promise<{ ok: boolean; status: number; body?: unknown; error?: string }> =>
    ipcRenderer.invoke("syn:oauth-relay-wait", relayId),
  oauthRelayCancel: (relayId: string): Promise<{ ok: true }> => ipcRenderer.invoke("syn:oauth-relay-cancel", relayId),
  showItemInFolder: (p: string): Promise<void> => ipcRenderer.invoke("syn:show-item-in-folder", p),
  openFilePath: (p: string): Promise<void> => ipcRenderer.invoke("syn:open-file", p),
  openDirectoryPath: (p: string): Promise<void> => ipcRenderer.invoke("syn:open-path", p),
  getPathForFile: (file: File): string => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  },
  platform: process.platform,
  httpRequest: (req: HttpProxyRequest): Promise<HttpProxyResponse> => ipcRenderer.invoke("syn:http", req),
  probeNode: (target: { url: string; method?: "GET" | "POST"; authorization?: string }): Promise<HttpProxyResponse> =>
    ipcRenderer.invoke("syn:probe-node", target),
  probeWsTicket: (target: { url: string; authorization?: string }): Promise<HttpProxyResponse> =>
    ipcRenderer.invoke("syn:probe-ws-ticket", target),
  httpAbort: (requestId: string): void => ipcRenderer.send("syn:http-abort", requestId),
  getBootstrap: (): Promise<{ nodes: MachineNodeConfig[]; defaultDataDir: string }> => ipcRenderer.invoke("syn:bootstrap"),
  deleteNode: (nodeId: string): Promise<void> => ipcRenderer.invoke("syn:delete-node", nodeId),
  saveNodes: (nodes: MachineNodeConfig[]): Promise<void> => ipcRenderer.invoke("syn:save", nodes),
  selectDirectory: (defaultPath?: string): Promise<string | null> => ipcRenderer.invoke("syn:directory", defaultPath),
  setTitleBarTheme: (light: boolean): void => ipcRenderer.send("syn:titlebar-theme", light),
  safeModeStatus: (): Promise<import("./safeMode").SafeModeBootReport | null> => ipcRenderer.invoke("syn:safe-mode-status"),
  safeModeRollback: (opts?: { backupId?: string }): Promise<import("./safeMode").SafeModeRollbackOutcome> =>
    ipcRenderer.invoke("syn:safe-mode-rollback", opts),
  safeModeRelaunch: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("syn:safe-mode-relaunch"),
  enterSafeMode: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("syn:enter-safe-mode"),
  desktopUpgradeStatus: (installDir?: string): Promise<{
    failedDeltaBackupId?: string;
    state: import("../shared/desktopUpgrade").DesktopUpgradeStateView;
    lockReport: import("../shared/desktopUpgrade").DesktopLockReport | null;
    safeMode: import("./safeMode").SafeModeBootReport | null;
  }> => ipcRenderer.invoke("syn:desktop-upgrade-status", installDir),
  winUpdaterPrecheck: (opts: import("./winUpdaterHandoff").WinUpdaterPrecheckRequest): Promise<import("./winUpdaterHandoff").WinUpdaterPrecheckResult> =>
    ipcRenderer.invoke("syn:win-updater-precheck", opts),
  winUpdaterHandoff: (opts: import("./winUpdaterHandoff").WinUpdaterHandoffRequest): Promise<import("./winUpdaterHandoff").WinUpdaterHandoffResult> =>
    ipcRenderer.invoke("syn:win-updater-handoff", opts),
  windowControl: (action: import("../shared/contracts/desktopBridge").WindowControlAction): Promise<void> =>
    ipcRenderer.invoke("syn:window-control", action),
  getWindowState: (): Promise<import("../shared/contracts/desktopBridge").DesktopWindowState> =>
    ipcRenderer.invoke("syn:window-state-get"),
  onWindowStateChange: (callback: (state: import("../shared/contracts/desktopBridge").DesktopWindowState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import("../shared/contracts/desktopBridge").DesktopWindowState) => callback(state);
    ipcRenderer.on("syn:window-state", listener);
    return () => { ipcRenderer.removeListener("syn:window-state", listener); };
  },
  onTccSlowHint: (callback: (hint: import("../shared/contracts/desktopBridge").TccSlowHint) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, hint: import("../shared/contracts/desktopBridge").TccSlowHint) => callback(hint);
    ipcRenderer.on("syn:tcc-slow-hint", listener);
    return () => { ipcRenderer.removeListener("syn:tcc-slow-hint", listener); };
  },
  browserGetState: (): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-get-state"),
  browserAttach: (bounds: import("../shared/contracts/browser").BrowserBounds): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-attach", bounds),
  browserResize: (bounds: import("../shared/contracts/browser").BrowserBounds): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-resize", bounds),
  browserSetOverlayHidden: (hidden: boolean): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-set-overlay-hidden", hidden),
  browserDetach: (): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-detach"),
  browserNavigate: (url: string, spaceId?: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-navigate", url, spaceId),
  browserNavAction: (action: "back" | "forward" | "reload" | "stop", spaceId?: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-nav-action", action, spaceId),
  browserSwitchSpace: (spaceId: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-switch-space", spaceId),
  browserCreateSpace: (name: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-create-space", name),
  browserRenameSpace: (spaceId: string, name: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-rename-space", spaceId, name),
  browserClearSpace: (spaceId: string): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-clear-space", spaceId),
  browserSetControlMode: (
    mode: import("../shared/contracts/browser").BrowserControlMode,
    reason?: string,
    spaceId?: string,
  ): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-set-control-mode", mode, reason, spaceId),
  browserStop: (opts?: { spaceId?: string; all?: boolean; reason?: string }): Promise<import("../shared/contracts/browser").BrowserPanelState> =>
    ipcRenderer.invoke("syn:browser-stop", opts),
  browserImportCookies: (req: import("../shared/contracts/browser").BrowserCookieImportRequest): Promise<import("../shared/contracts/browser").BrowserCookieImportResult> =>
    ipcRenderer.invoke("syn:browser-import-cookies", req),
  browserGetCookieBridgeInfo: (): Promise<{ port: number; url: string; token: string; extensionDir?: string }> =>
    ipcRenderer.invoke("syn:browser-cookie-bridge-info"),
  browserConnectRelay: (opts?: { origin?: string; baseUrl?: string; token?: string; nodeId?: string; clientId?: string }): Promise<{ ok: boolean; connected: boolean; clientId?: string; error?: string }> =>
    ipcRenderer.invoke("syn:browser-connect-relay", opts),
  onBrowserStateChange: (callback: (state: import("../shared/contracts/browser").BrowserPanelState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import("../shared/contracts/browser").BrowserPanelState) => callback(state);
    ipcRenderer.on("syn:browser-state", listener);
    return () => { ipcRenderer.removeListener("syn:browser-state", listener); };
  },
  onBrowserExitFullscreen: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("syn:browser-exit-fullscreen", listener);
    return () => { ipcRenderer.removeListener("syn:browser-exit-fullscreen", listener); };
  },
  onSpotlightSeedQuote: (callback: SpotlightQuoteListener) => {
    quoteListeners.add(callback);
    if (pendingQuote) {
      callback(pendingQuote);
      pendingQuote = undefined;
    }
    return () => { quoteListeners.delete(callback); };
  },
  mascotGetState: (): Promise<import("../shared/contracts/mascot").MascotRuntimeView> => ipcRenderer.invoke("syn:mascot-get-state"),
  mascotUpdateState: (patch: Partial<import("../shared/contracts/mascot").MascotState>): Promise<import("../shared/contracts/mascot").MascotRuntimeView> =>
    ipcRenderer.invoke("syn:mascot-update-state", patch),
  mascotLoadGlb: (): Promise<Uint8Array> => ipcRenderer.invoke("syn:mascot-load-glb"),
  mascotSetHit: (hit: boolean): void => ipcRenderer.send("syn:mascot-hit", hit),
  mascotDragStart: (): void => ipcRenderer.send("syn:mascot-drag-start"),
  mascotDragEnd: (): void => ipcRenderer.send("syn:mascot-drag-end"),
  mascotOpenMenu: (mode?: import("../shared/contracts/mascot").MascotMenuMode): Promise<void> =>
    ipcRenderer.invoke("syn:mascot-open-menu", mode),
  mascotMenuSize: (mode: import("../shared/contracts/mascot").MascotMenuMode, height: number) =>
    ipcRenderer.send("syn:mascot-menu-size", mode, height),
  mascotSetMenuMode: (mode: import("../shared/contracts/mascot").MascotMenuMode): Promise<void> =>
    ipcRenderer.invoke("syn:mascot-set-menu-mode", mode),
  mascotCloseMenu: (): Promise<void> => ipcRenderer.invoke("syn:mascot-close-menu"),
  mascotGetMenuPayload: (): Promise<import("../shared/contracts/mascot").MascotMenuPayload> =>
    ipcRenderer.invoke("syn:mascot-get-menu-payload"),
  mascotOpenSpotlight: (quote?: import("../shared/contracts/mascot").SpotlightQuoteSeed): Promise<void> =>
    ipcRenderer.invoke("syn:mascot-open-spotlight", quote),
  mascotFocusMain: (): Promise<void> => ipcRenderer.invoke("syn:mascot-focus-main"),
  mascotReadClipboardAction: (): Promise<import("../shared/contracts/mascot").MascotActionResult> =>
    ipcRenderer.invoke("syn:mascot-read-clipboard-action"),
  mascotHandleDrop: (raw: { text?: string; uriList?: string; title?: string }): Promise<import("../shared/contracts/mascot").MascotActionResult> =>
    ipcRenderer.invoke("syn:mascot-handle-drop", raw),
  mascotSaveUrl: (override?: import("../shared/contracts/mascot").MascotClipPayload | null): Promise<import("../shared/contracts/mascot").MascotActionResult> =>
    ipcRenderer.invoke("syn:mascot-save-url", override),
  mascotQuoteToAi: (override?: import("../shared/contracts/mascot").MascotClipPayload | null): Promise<import("../shared/contracts/mascot").MascotActionResult> =>
    ipcRenderer.invoke("syn:mascot-quote-to-ai", override),
  mascotSaveQuoteKb: (override?: import("../shared/contracts/mascot").MascotClipPayload | null): Promise<import("../shared/contracts/mascot").MascotActionResult> =>
    ipcRenderer.invoke("syn:mascot-save-quote-kb", override),
  onMascotState: (callback: (view: import("../shared/contracts/mascot").MascotRuntimeView) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, view: import("../shared/contracts/mascot").MascotRuntimeView) => callback(view);
    ipcRenderer.on("syn:mascot-state", listener);
    return () => { ipcRenderer.removeListener("syn:mascot-state", listener); };
  },
  onMascotMenuPayload: (callback: (payload: import("../shared/contracts/mascot").MascotMenuPayload) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: import("../shared/contracts/mascot").MascotMenuPayload) => callback(payload);
    ipcRenderer.on("syn:mascot-menu-payload", listener);
    return () => { ipcRenderer.removeListener("syn:mascot-menu-payload", listener); };
  },
};
contextBridge.exposeInMainWorld("synDesktop", api);
export type DesktopAPI = typeof api;
