import type { IpcMain, IpcMainInvokeEvent } from "electron";
import type { DesktopWindowState, WindowControlAction } from "../shared/contracts/desktopBridge";

export interface ControllableWindow {
  isDestroyed?: () => boolean;
  isFullScreen?: () => boolean;
  isMaximized?: () => boolean;
  isFocused?: () => boolean;
  setFullScreen?: (flag: boolean) => void;
  setWindowButtonVisibility?: (visible: boolean) => void;
  close?: () => void;
  minimize?: () => void;
  maximize?: () => void;
  unmaximize?: () => void;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  webContents?: {
    send?: (channel: string, ...args: unknown[]) => void;
  };
}

export function readWindowState(win: ControllableWindow | null | undefined): DesktopWindowState {
  if (!win || win.isDestroyed?.()) {
    return { isFullScreen: false, isMaximized: false, isFocused: false };
  }
  return {
    isFullScreen: Boolean(win.isFullScreen?.()),
    isMaximized: Boolean(win.isMaximized?.()),
    isFocused: win.isFocused ? Boolean(win.isFocused()) : true,
  };
}

export function applyMacWindowButtonVisibility(
  win: ControllableWindow | null | undefined,
  platform: NodeJS.Platform,
  visible: boolean,
): void {
  if (platform !== "darwin" || !win || win.isDestroyed?.()) return;
  try {
    win.setWindowButtonVisibility?.(visible);
  } catch {
    // Ignore when running on Electron builds or mocks without traffic light API.
  }
}

export function performWindowControl(
  win: ControllableWindow | null | undefined,
  action: WindowControlAction,
  platform: NodeJS.Platform,
): void {
  if (!win || win.isDestroyed?.()) return;
  if (action === "close") {
    win.close?.();
    return;
  }
  if (action === "minimize") {
    win.minimize?.();
    return;
  }
  if (platform === "darwin" && typeof win.setFullScreen === "function" && typeof win.isFullScreen === "function") {
    win.setFullScreen(!win.isFullScreen());
    return;
  }
  if (win.isMaximized?.()) {
    win.unmaximize?.();
  } else {
    win.maximize?.();
  }
}

export function attachMainWindowControls(
  win: ControllableWindow,
  platform: NodeJS.Platform,
): DesktopWindowState {
  const isMac = platform === "darwin";
  const emitState = () => {
    const state = readWindowState(win);
    if (!win.isDestroyed?.()) {
      win.webContents?.send?.("syn:window-state", state);
    }
    return state;
  };

  if (isMac) {
    applyMacWindowButtonVisibility(win, platform, Boolean(win.isFullScreen?.()));
  }

  win.on?.("enter-full-screen", () => {
    if (isMac) applyMacWindowButtonVisibility(win, platform, true);
    emitState();
  });
  win.on?.("leave-full-screen", () => {
    if (isMac) applyMacWindowButtonVisibility(win, platform, false);
    emitState();
  });
  win.on?.("focus", () => {
    emitState();
  });
  win.on?.("blur", () => {
    emitState();
  });
  win.on?.("maximize", () => {
    emitState();
  });
  win.on?.("unmaximize", () => {
    emitState();
  });

  return emitState();
}

export function registerWindowControlIpc(opts: {
  ipcMain: Pick<IpcMain, "handle">;
  trusted: (event: IpcMainInvokeEvent) => void;
  getWindow: () => ControllableWindow | null | undefined;
  fromWebContents?: (sender: IpcMainInvokeEvent["sender"]) => ControllableWindow | null | undefined;
  platform?: NodeJS.Platform;
}): void {
  const platform = opts.platform ?? process.platform;
  const resolveTarget = (event: IpcMainInvokeEvent) =>
    opts.fromWebContents?.(event.sender) ?? opts.getWindow();

  opts.ipcMain.handle("syn:window-control", (event, action: unknown) => {
    opts.trusted(event);
    if (action !== "close" && action !== "minimize" && action !== "maximize") {
      throw new Error("无效的窗口控制指令");
    }
    performWindowControl(resolveTarget(event), action, platform);
  });

  opts.ipcMain.handle("syn:window-state-get", (event) => {
    opts.trusted(event);
    return readWindowState(resolveTarget(event));
  });
}
