import { BrowserWindow, shell, type GlobalShortcut } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  attachWebContentsCrashRecovery,
  createBoundedRecoveryLimiter,
  type GuardLogger,
} from "./stabilityGuards";

export class TrustedWindows {
  readonly windows = new Set<BrowserWindow>();
  add(window: BrowserWindow) {
    this.windows.add(window);
    window.once("closed", () => this.windows.delete(window));
    window.webContents.on("will-navigate", event => event.preventDefault());
    window.webContents.on("will-attach-webview", event => event.preventDefault());
    window.webContents.setWindowOpenHandler((details) => {
      try {
        const url = new URL(details.url);
        if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password)
          void shell.openExternal(url.toString());
      } catch { /* Invalid popup URLs stay denied. */ }
      return { action: "deny" };
    });
  }
  assert(event: Pick<IpcMainEvent | IpcMainInvokeEvent, "sender" | "senderFrame">) {
    for (const window of this.windows) {
      if (!window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame) return;
    }
    throw Error("无效的窗口");
  }
}
export const defaultSpotlightShortcut = (platform: string) => platform === "darwin" ? "Alt+Space" : "Ctrl+Alt+Space";
export type SpotlightStatus = { registered: boolean; accelerator: string; conflict: boolean; enabled: boolean };
export type SpotlightConfigureReceipt = SpotlightStatus & {
  ok: boolean;
  persisted: boolean;
  rolledBack: boolean;
  error?: string;
};
export function shortcutController(api: Pick<GlobalShortcut, "register" | "unregister">, platform: string, toggle: () => void) {
  let state: SpotlightStatus = { registered: false, accelerator: defaultSpotlightShortcut(platform), conflict: false, enabled: true };
  const release = () => { if (state.registered) api.unregister(state.accelerator); state = { ...state, registered: false }; };
  return { status: () => ({ ...state }), release, configure(enabled: boolean, accelerator = defaultSpotlightShortcut(platform)) {
    release();
    let registered = false;
    if (enabled) { try { registered = api.register(accelerator, toggle); } catch { /* Invalid or occupied accelerator. */ } }
    state = { enabled, accelerator, registered, conflict: enabled && !registered };
    return { ...state };
  } };
}
export { createSpotlightSettingsPersister, configureSpotlightWithPersistence } from "./spotlightPersistence";
type Bounds = { x: number; y: number; width: number; height: number };
export function readSpotlightBounds(dir: string): Partial<Bounds> {
  try {
    const b = JSON.parse(readFileSync(join(dir, "spotlight-bounds.json"), "utf8"));
    if ([b.x,b.y,b.width,b.height].every(Number.isSafeInteger) && b.width >= 400 && b.height >= 300 && b.width <= 4000 && b.height <= 4000) return { x: b.x, y: b.y, width: b.width, height: b.height };
  } catch { /* First run or damaged position. */ }
  return { width: 640, height: 540 };
}
export function saveSpotlightBounds(dir: string, bounds: Bounds) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "spotlight-bounds.json"), temp = file + "." + randomUUID();
  try { writeFileSync(temp, JSON.stringify(bounds), { mode: 0o600, flag: "wx" }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}
export type SpotlightOpenFileTarget = {
  nodeScope?: "kb" | "user_root";
  nodePath?: string;
  nodeId: string;
  projectId: string;
  relPath: string;
  threadId?: string | null;
  line?: number;
  kbRelPath?: string;
};
export async function transferToMain(getMain: () => BrowserWindow | null, open: () => Promise<void>, target: { nodeId: string; threadId: string }) {
  const existing = getMain();
  if (!existing || existing.isDestroyed()) await open();
  const main = getMain();
  if (!main || main.isDestroyed()) throw Error("主窗口暂不可用");
  if (main.isMinimized()) main.restore();
  main.show(); main.focus();
  if (!main.webContents?.isDestroyed?.()) main.webContents.send("syn:notification-click", target);
}
export async function openFileInMain(getMain: () => BrowserWindow | null, open: () => Promise<void>, target: SpotlightOpenFileTarget) {
  const existing = getMain();
  if (!existing || existing.isDestroyed()) await open();
  const main = getMain();
  if (!main || main.isDestroyed()) throw Error("主窗口暂不可用");
  if (main.isMinimized()) main.restore();
  main.show(); main.focus();
  if (!main.webContents?.isDestroyed?.()) main.webContents.send("syn:spotlight-open-file", target);
}
const defaultSpotlightLogger: GuardLogger = {
  write: (level, message) => {
    if (level === "error") console.error(message);
    else if (level === "warn") console.warn(message);
    else console.info(message);
  },
};

export function createSpotlight(options: {
  dataDir: string;
  preload: string;
  registry: TrustedWindows;
  load: (window: BrowserWindow) => Promise<unknown>;
  logger?: GuardLogger;
  createWindow?: (windowOpts: ConstructorParameters<typeof BrowserWindow>[0]) => BrowserWindow;
  maxRecoveryAttempts?: number;
  recoveryWindowMs?: number;
  now?: () => number;
}) {
  let window: BrowserWindow | null = null;
  let opening: Promise<void> | undefined;
  let hiddenWhileOpening = false;
  let crashGuard: { dispose: () => void } | undefined;
  const logger = options.logger ?? defaultSpotlightLogger;
  const makeWindow = options.createWindow ?? ((windowOpts) => new BrowserWindow(windowOpts));
  const limiter = createBoundedRecoveryLimiter({
    maxAttempts: options.maxRecoveryAttempts,
    windowMs: options.recoveryWindowMs,
    now: options.now,
  });

  const disposeCrashGuard = () => {
    crashGuard?.dispose();
    crashGuard = undefined;
  };

  const presentWindow = (target: BrowserWindow) => {
    // On macOS, calling show()/focus() activates NSApplication and pulls Syn's Main Window forward;
    // type:"panel" + showInactive() floats Spotlight above other apps without raising Main Window.
    if (process.platform === "darwin" && typeof target.showInactive === "function") {
      target.showInactive();
      return;
    }
    target.show();
    target.focus();
  };

  const openWindow = async (showAfterLoad: boolean): Promise<void> => {
    hiddenWhileOpening = !showAfterLoad;
    let recoveredThisWindow = false;
    const current = makeWindow({
      ...readSpotlightBounds(options.dataDir),
      minWidth: 400,
      minHeight: 300,
      frame: false,
      alwaysOnTop: true,
      show: false,
      title: "Syn Spotlight",
      backgroundColor: "#111111",
      ...(process.platform === "darwin" ? { type: "panel" as const, acceptFirstMouse: true } : {}),
      webPreferences: { preload: options.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    if (process.platform === "darwin") {
      current.setAlwaysOnTop?.(true, "floating");
      current.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    disposeCrashGuard();
    window = current;
    options.registry.add(current);
    const save = () => {
      if (current.isDestroyed()) return;
      try {
        saveSpotlightBounds(options.dataDir, current.getBounds());
      } catch {
        /* Position failure must not crash chat. */
      }
    };
    current.on("move", save);
    current.on("resize", save);
    current.on("closed", () => {
      if (window === current) {
        disposeCrashGuard();
        window = null;
      }
    });
    crashGuard = attachWebContentsCrashRecovery(current.webContents, {
      label: "Spotlight",
      logger,
      limiter,
      onRecover: async () => {
        if (recoveredThisWindow || window !== current) return;
        recoveredThisWindow = true;
        const wasVisible = !hiddenWhileOpening && !current.isDestroyed() && current.isVisible();
        disposeCrashGuard();
        window = null;
        if (!current.isDestroyed()) current.destroy();
        await openWindow(wasVisible);
      },
      onLimitReached: () => {
        if (window !== current) return;
        disposeCrashGuard();
        window = null;
        if (!current.isDestroyed()) current.destroy();
      },
    });
    opening = options
      .load(current)
      .then(() => {
        if (!current.isDestroyed() && !hiddenWhileOpening) {
          presentWindow(current);
        }
      })
      .catch(() => {
        if (!current.isDestroyed()) current.destroy();
      })
      .finally(() => {
        opening = undefined;
      });
    await opening;
  };

  const hide = () => {
    hiddenWhileOpening = true;
    if (window && !window.isDestroyed()) window.hide();
  };

  const toggle = async () => {
    if (opening) return opening;
    if (window && !window.isDestroyed()) {
      if (window.isVisible()) hide();
      else {
        hiddenWhileOpening = false;
        presentWindow(window);
      }
      return;
    }
    await openWindow(true);
  };

  const show = async (quote?: { title: string; text: string; url?: string }) => {
    if (opening) await opening;
    if (!window || window.isDestroyed()) {
      await openWindow(true);
    } else {
      hiddenWhileOpening = false;
      presentWindow(window);
    }
    if (quote && window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("syn:spotlight-seed-quote", quote);
    }
  };

  return { toggle, hide, show };
}
