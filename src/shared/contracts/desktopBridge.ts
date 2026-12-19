import type {
  AsarIntegrityResult,
  DesktopLockBlocker,
  DesktopLockReport,
  DesktopUpgradeStateView,
} from "../desktopUpgrade";
import type { HttpProxyRequest, HttpProxyResponse, MachineNodeConfig } from "../protocol";
import type { TelemetryConfig } from "../uxSensorSchema";
import type { AppMemory, TrayThread } from "./tray";
import type {
  MascotActionResult,
  MascotClipPayload,
  MascotMenuMode,
  MascotMenuPayload,
  MascotRuntimeView,
  MascotState,
  SpotlightQuoteSeed,
} from "./mascot";

export type NotificationTarget = { nodeId?: string; threadId?: string };

export type SafeModeReason =
  | "manual_flag"
  | "corrupt_asar"
  | "crash_loop"
  | "renderer_load_failed";

export interface SpotlightStatus {
  registered: boolean;
  accelerator: string;
  conflict: boolean;
  enabled: boolean;
}

export interface SpotlightConfigureReceipt extends SpotlightStatus {
  ok?: boolean;
  persisted?: boolean;
  rolledBack?: boolean;
  error?: string;
}

export interface SafeModeBootReport {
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
}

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

export interface DesktopUpgradeStatusSnapshot {
  failedDeltaBackupId?: string;
  state: DesktopUpgradeStateView;
  lockReport: DesktopLockReport | null;
  safeMode: SafeModeBootReport | null;
}

export interface SaveImageResult {
  saved: boolean;
  filePath?: string;
}

export type WindowControlAction = "close" | "minimize" | "maximize";

export interface DesktopWindowState {
  isFullScreen: boolean;
  isMaximized: boolean;
  isFocused: boolean;
}

export interface TccSlowHint {
  path?: string;
  message: string;
}

export interface WinUpdaterPrecheckRequest {
  packageDir: string;
  installDir?: string;
  targetVersion?: string;
}

export interface WinUpdaterPrecheckResult {
  ok: boolean;
  mode: "win-delta" | "win-full";
  targetVersion: string;
  expectedElectronVersion: string;
  currentElectronVersion: string;
  fileCount: number;
  installDir: string;
  errors: string[];
  warnings: string[];
}

export interface WinUpdaterHandoffRequest {
  fleetJobId?: string;
  packageDir: string;
  installDir?: string;
  targetVersion?: string;
  relaunchAfter?: boolean;
}

export interface WinUpdaterHandoffResult {
  ok: boolean;
  scriptPath?: string;
  backupId?: string;
  installDir?: string;
  willQuit?: boolean;
  error?: string;
}

export interface FileSaveApi {
  begin: (name: string, size: number, sourcePath?: string) => Promise<string | null>;
  write: (id: string, offset: number, chunk: Uint8Array, sha256?: string) => Promise<void>;
  finish: (id: string) => Promise<string>;
  cancel: (id: string) => Promise<void>;
}

export interface StageTempFileCopyOptions {
  suggestedName: string;
  bytes: Uint8Array;
  sourceLabel?: string;
  copyToClipboard?: boolean;
  openWithSystem?: boolean;
}

export interface SynDesktopApi {
  fileSave?: FileSaveApi;
  copyFile?: (localPath: string) => Promise<void>;
  readClipboardFiles?: () => Promise<string[]>;
  stageTempFileCopy?: (opts: StageTempFileCopyOptions) => Promise<{ tempPath: string }>;
  trashLocalItem?: (localPath: string) => Promise<{ ok: boolean; error?: string }>;
  flushUxSensor: (events: unknown[]) => Promise<{ written: number; rejected: number }>;
  reportRendererCrash: (payload: unknown) => Promise<void>;
  getTelemetryConfig: () => Promise<TelemetryConfig>;
  setTelemetryConfig: (patch: unknown) => Promise<{ config: TelemetryConfig; persisted: boolean }>;
  appMemory: () => Promise<AppMemory>;
  syncTray: (threads: TrayThread[]) => Promise<void>;
  onReleaseIdle: (callback: () => void) => () => void;
  copyImage: (dataUrl: string) => Promise<void>;
  saveImage: (dataUrl: string, suggestedName?: string) => Promise<SaveImageResult>;
  spotlightStatus: () => Promise<SpotlightStatus>;
  configureSpotlight: (enabled: boolean, accelerator: string) => Promise<SpotlightConfigureReceipt>;
  hideSpotlight: () => Promise<void>;
  readSpotlightClipboard: () => Promise<{ text: string }>;
  transferSpotlight: (target: { nodeId: string; threadId: string }) => Promise<void>;
  setSleepBlocker: (running: number, enabled: boolean) => Promise<void>;
  notifyUser: (title: string, body: string, target?: NotificationTarget) => Promise<void>;
  onNotificationClick: (callback: (target: NotificationTarget) => void) => () => void;
  onDeepLink: (callback: (url: string) => void) => () => void;
  openExternal: (url: string) => Promise<void>;
  oauthRelayStart?: (opts: {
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
  }) => Promise<{ relayId: string; callbackUrl: string; fallbackPasteOnly?: boolean; reason?: string }>;
  oauthRelayBind?: (opts: {
    relayId: string;
    completePath?: string;
    expectedState?: string;
    relayToken?: string;
    machineId?: string;
  }) => Promise<{ ok: true; callbackUrl: string }>;
  oauthRelayWait?: (relayId: string) => Promise<{ ok: boolean; status: number; body?: unknown; error?: string }>;
  oauthRelayCancel?: (relayId: string) => Promise<{ ok: true }>;
  showItemInFolder: (p: string) => Promise<void>;
  openFilePath: (p: string) => Promise<void>;
  openDirectoryPath: (p: string) => Promise<void>;
  platform: NodeJS.Platform;
  httpRequest: (req: HttpProxyRequest) => Promise<HttpProxyResponse>;
  httpAbort: (requestId: string) => void;
  getBootstrap: () => Promise<{ nodes: MachineNodeConfig[]; defaultDataDir: string }>;
  deleteNode: (nodeId: string) => Promise<void>;
  saveNodes: (nodes: MachineNodeConfig[]) => Promise<void>;
  selectDirectory: (defaultPath?: string) => Promise<string | null>;
  setTitleBarTheme: (light: boolean) => void;
  safeModeStatus: () => Promise<SafeModeBootReport | null>;
  safeModeRollback: (opts?: { backupId?: string }) => Promise<SafeModeRollbackOutcome>;
  safeModeRelaunch: () => Promise<{ ok: boolean }>;
  enterSafeMode?: () => Promise<{ ok: boolean }>;
  desktopUpgradeStatus: (installDir?: string) => Promise<DesktopUpgradeStatusSnapshot>;
  winUpdaterPrecheck?: (opts: WinUpdaterPrecheckRequest) => Promise<WinUpdaterPrecheckResult>;
  winUpdaterHandoff?: (opts: WinUpdaterHandoffRequest) => Promise<WinUpdaterHandoffResult>;
  windowControl?: (action: WindowControlAction) => Promise<void>;
  getWindowState?: () => Promise<DesktopWindowState>;
  onWindowStateChange?: (callback: (state: DesktopWindowState) => void) => () => void;
  onTccSlowHint?: (callback: (hint: TccSlowHint) => void) => () => void;
  onSpotlightSeedQuote?: (callback: (quote: SpotlightQuoteSeed) => void) => () => void;
  mascotGetState?: () => Promise<MascotRuntimeView>;
  mascotUpdateState?: (patch: Partial<MascotState>) => Promise<MascotRuntimeView>;
  mascotLoadGlb?: () => Promise<Uint8Array>;
  mascotSetHit?: (hit: boolean) => void;
  mascotDragStart?: () => void;
  mascotDragEnd?: () => void;
  mascotOpenMenu?: (mode?: MascotMenuMode) => Promise<void>;
  mascotMenuSize?: (mode: MascotMenuMode, height: number) => void;
  mascotSetMenuMode?: (mode: MascotMenuMode) => Promise<void>;
  mascotCloseMenu?: () => Promise<void>;
  mascotGetMenuPayload?: () => Promise<MascotMenuPayload>;
  mascotOpenSpotlight?: (quote?: SpotlightQuoteSeed) => Promise<void>;
  mascotFocusMain?: () => Promise<void>;
  mascotReadClipboardAction?: () => Promise<MascotActionResult>;
  mascotHandleDrop?: (raw: { text?: string; uriList?: string; title?: string }) => Promise<MascotActionResult>;
  mascotSaveUrl?: (override?: MascotClipPayload | null) => Promise<MascotActionResult>;
  mascotQuoteToAi?: (override?: MascotClipPayload | null) => Promise<MascotActionResult>;
  mascotSaveQuoteKb?: (override?: MascotClipPayload | null) => Promise<MascotActionResult>;
  onMascotState?: (callback: (view: MascotRuntimeView) => void) => () => void;
  onMascotMenuPayload?: (callback: (payload: MascotMenuPayload) => void) => () => void;
}

export type DesktopAPI = SynDesktopApi;
