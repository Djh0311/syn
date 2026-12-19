import * as electronNs from "electron";
import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachAngleToSnapEdge,
  computeMascotAttachAngle,
  computeMascotPosition,
  computeMascotWindowSize,
  computeMenuBounds,
  isPointInMascotCoreHitBox,
  isSynZone,
  nextMascotForm,
  parseClipTextOrUrl,
  sanitizeMascotState,
  snapMascotToNearestEdge,
  type MascotActionResult,
  type MascotAttachAngle,
  type MascotClipPayload,
  type MascotMenuMode,
  type MascotMenuPayload,
  type MascotRect,
  type MascotRuntimeView,
  type MascotSnapEdge,
  type MascotState,
  type SpotlightQuoteSeed,
} from "../shared/contracts/mascot";
import {
  captureActiveBrowserUrl,
  readClipboardClip,
  readMascotState,
  saveClipToLocalKb,
  saveMascotState,
} from "./mascotCapture";
import { attachWebContentsCrashRecovery, createBoundedRecoveryLimiter, type GuardLogger } from "./stabilityGuards";
import type { TrustedWindows } from "./spotlightWindow";

export { readMascotState, saveMascotState };

export interface MascotRegisterOptions {
  dataDir: string;
  preload: string;
  rendererDir: string;
  registry: TrustedWindows;
  trusted: (event: IpcMainEvent | IpcMainInvokeEvent) => void;
  loadWindow: (window: BrowserWindow, mode: "mascot" | "mascot-menu") => Promise<unknown>;
  origin: string;
  fetchFn: typeof fetch;
  getToken: () => Promise<string | undefined>;
  openMainWindow: () => void;
  openSpotlight: (quote?: SpotlightQuoteSeed) => Promise<void>;
  onTrayUpdate?: () => void;
  logger: GuardLogger;
  platform?: string;
}

export interface MascotController {
  start(): Promise<void>;
  toggle(): Promise<void>;
  isEnabled(): boolean;
  attachMainWindow(mainWin: BrowserWindow | null): void;
  dispose(): void;
}

const MENU_WIDTH = 184;
const MENU_HEIGHT_ACTIONS = 142;
const MENU_HEIGHT_SETTINGS = 208;
const MENU_HEIGHT_DROP = 148;

export function registerMascot(options: MascotRegisterOptions): MascotController {
  const platform = options.platform ?? process.platform;
  let state = readMascotState(options.dataDir);
  let petWin: BrowserWindow | null = null;
  let menuWin: BrowserWindow | null = null;
  let mainWin: BrowserWindow | null = null;
  let openingPet: Promise<void> | undefined;
  let openingMenu: Promise<void> | undefined;
  let disposed = false;

  let rendererHit = false;
  let coreFallbackHit = false;
  let dragging = false;
  let dragOffset = { x: 0, y: 0 };
  let dragTimer: ReturnType<typeof setInterval> | undefined;
  let corePollTimer: ReturnType<typeof setInterval> | undefined;
  let patrolTimer: ReturnType<typeof setInterval> | undefined;
  let patrolDir = 1;
  let patrolActiveUntil = 0;
  let patrolNextStartAt = Date.now() + 14_000;
  let morphTimer: ReturnType<typeof setInterval> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let tucked = false;
  let hovered = false;
  let attachAngleDeg: MascotAttachAngle = 90;
  let upsideDown = false;
  let dragSnapEdge: MascotSnapEdge = null;
  let currentWinSize = 104;
  let cachedBrowserClip: MascotClipPayload | null = null;
  let lastMenuPayload: MascotMenuPayload = { mode: "actions", clip: null };
  let lastMenuBlurAt = 0;
  // Initial sizes are only a fallback until the menu has measured its content.
  const menuHeights = { actions: MENU_HEIGHT_ACTIONS, settings: MENU_HEIGHT_SETTINGS, "drop-preview": MENU_HEIGHT_DROP };
  let kbWriteQueue: Promise<unknown> = Promise.resolve();
  let mainCleanup: (() => void) | undefined;
  let petCrashGuard: { dispose: () => void } | undefined;
  const recoveryLimiter = createBoundedRecoveryLimiter({ maxAttempts: 3, windowMs: 120_000 });

  function getWorkArea(point?: { x: number; y: number }): MascotRect {
    try {
      const display = point
        ? screen.getDisplayNearestPoint(point)
        : petWin && !petWin.isDestroyed()
          ? screen.getDisplayMatching(petWin.getBounds())
          : screen.getPrimaryDisplay();
      return display.workArea;
    } catch {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
  }

  function getVisibleSynBounds(): MascotRect | null {
    if (!mainWin || mainWin.isDestroyed()) return null;
    if (!mainWin.isVisible() || mainWin.isMinimized()) return null;
    try {
      const b = mainWin.getBounds();
      return b.width > 120 && b.height > 120 ? b : null;
    } catch {
      return null;
    }
  }

  function runtimeView(): MascotRuntimeView {
    return {
      state: { ...state },
      windowSize: currentWinSize,
      attachAngleDeg,
      upsideDown,
      tucked,
      patrolling: state.behaviorMode === "patrol" && state.anchorZone !== "free" && Date.now() < patrolActiveUntil && !dragging && !hovered,
      menuOpen: Boolean(menuWin && !menuWin.isDestroyed() && menuWin.isVisible()),
      dragSnapEdge: dragging ? dragSnapEdge : null,
      platform,
    };
  }

  function broadcastState() {
    const view = runtimeView();
    const targets = new Set<BrowserWindow>(options.registry.windows);
    if (mainWin) targets.add(mainWin);
    for (const w of targets) {
      if (!w.isDestroyed() && !w.webContents.isDestroyed()) {
        w.webContents.send("syn:mascot-state", view);
      }
    }
  }

  function persistState() {
    try {
      saveMascotState(options.dataDir, state);
    } catch (err) {
      options.logger.write("warn", `Mascot state persist failed: ${String(err)}`);
    }
  }

  function applyIgnoreMouse() {
    if (!petWin || petWin.isDestroyed()) return;
    const interactive = dragging || rendererHit || coreFallbackHit;
    try {
      if (interactive) {
        petWin.setIgnoreMouseEvents(false);
      } else {
        petWin.setIgnoreMouseEvents(true, { forward: true });
      }
    } catch {
      /* Ignore platform mock or closing window errors. */
    }
  }

  function repositionPet(animate = false, preferredPoint?: { x: number; y: number }) {
    if (!petWin || petWin.isDestroyed() || dragging) return;
    const synBounds = getVisibleSynBounds();
    const displayPoint =
      preferredPoint ??
      (isSynZone(state.anchorZone) && synBounds
        ? { x: synBounds.x + synBounds.width / 2, y: synBounds.y + synBounds.height / 2 }
        : undefined);
    const workArea = getWorkArea(displayPoint);
    const nextSize = computeMascotWindowSize(workArea, synBounds, state.sizeScale, state.anchorZone);
    currentWinSize = nextSize;
    const pos = computeMascotPosition(
      workArea,
      synBounds,
      nextSize,
      state.anchorZone,
      state.anchorRatio,
      state.form,
      tucked,
      state.freeX,
      state.freeY,
    );
    attachAngleDeg = pos.attachAngleDeg;
    upsideDown = pos.upsideDown;
    try {
      petWin.setBounds({ x: pos.x, y: pos.y, width: nextSize, height: nextSize }, animate && platform === "darwin");
    } catch {
      /* Ignore transient display bounds errors. */
    }
    if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
      positionMenuWindow(lastMenuPayload.mode);
    }
  }

  function resetQuietTimer() {
    if (quietTimer) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
    }
    const shouldTuck =
      state.enabled &&
      state.hideWhenQuiet &&
      state.behaviorMode === "quiet" &&
      !hovered &&
      !dragging &&
      !(menuWin && !menuWin.isDestroyed() && menuWin.isVisible());
    if (!shouldTuck) {
      if (tucked) {
        tucked = false;
        repositionPet(true);
        broadcastState();
      }
      return;
    }
    quietTimer = setTimeout(() => {
      if (disposed || hovered || dragging) return;
      if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) return;
      tucked = true;
      repositionPet(true);
      broadcastState();
    }, 5500);
  }

  function restartMorphTimer() {
    if (morphTimer) {
      clearInterval(morphTimer);
      morphTimer = undefined;
    }
    if (!state.enabled || state.autoMorphMinutes <= 0) return;
    morphTimer = setInterval(() => {
      if (disposed || !state.enabled) return;
      state = { ...state, form: nextMascotForm(state.form) };
      persistState();
      repositionPet(false);
      broadcastState();
    }, state.autoMorphMinutes * 60_000);
  }

  function ensurePatrolLoop() {
    if (patrolTimer) return;
    patrolTimer = setInterval(() => {
      if (disposed || !state.enabled || !petWin || petWin.isDestroyed()) return;
      if (state.behaviorMode !== "patrol" || state.anchorZone === "free" || dragging || hovered || tucked) return;
      if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) return;
      const now = Date.now();
      if (now >= patrolNextStartAt && now >= patrolActiveUntil) {
        patrolActiveUntil = now + 4500;
        patrolNextStartAt = now + 18_000;
        broadcastState();
      }
      if (now < patrolActiveUntil) {
        let nextRatio = state.anchorRatio + patrolDir * 0.0045;
        if (nextRatio >= 0.9) {
          nextRatio = 0.9;
          patrolDir = -1;
        } else if (nextRatio <= 0.1) {
          nextRatio = 0.1;
          patrolDir = 1;
        }
        state = { ...state, anchorRatio: Number(nextRatio.toFixed(4)) };
        repositionPet(false);
      } else if (now - patrolActiveUntil < 250) {
        persistState();
        broadcastState();
      }
    }, 85);
  }

  function ensureCorePollLoop() {
    if (corePollTimer || platform !== "win32") return;
    // Windows OLE drag-and-drop suppresses mousemove on click-through windows;
    // ONLY disable click-through inside the 100%-opaque ceramic head core so
    // transparent corners remain genuinely click-through at all times.
    corePollTimer = setInterval(() => {
      if (disposed || !petWin || petWin.isDestroyed() || !petWin.isVisible() || dragging) return;
      try {
        const cursor = screen.getCursorScreenPoint();
        const inCore = isPointInMascotCoreHitBox(cursor.x, cursor.y, petWin.getBounds(), state.form, attachAngleDeg);
        if (inCore !== coreFallbackHit) {
          coreFallbackHit = inCore;
          if (inCore && tucked) {
            tucked = false;
            repositionPet(true);
            broadcastState();
          }
          applyIgnoreMouse();
        }
      } catch {
        /* Ignore cursor read failure during lock screen. */
      }
    }, 65);
  }

  function stopDragLoop(commitSnap: boolean) {
    if (dragTimer) {
      clearInterval(dragTimer);
      dragTimer = undefined;
    }
    if (!dragging) return;
    dragging = false;
    dragSnapEdge = null;
    if (commitSnap && petWin && !petWin.isDestroyed()) {
      const b = petWin.getBounds();
      const centerX = b.x + b.width / 2;
      const centerY = b.y + b.height / 2;
      const workArea = getWorkArea({ x: centerX, y: centerY });
      const synBounds = getVisibleSynBounds();
      const snapped = snapMascotToNearestEdge(centerX, centerY, workArea, synBounds, currentWinSize);
      state = {
        ...state,
        anchorZone: snapped.anchorZone,
        anchorRatio: snapped.anchorRatio,
        ...(snapped.freeX !== undefined ? { freeX: snapped.freeX, freeY: snapped.freeY } : { freeX: undefined, freeY: undefined }),
      };
      persistState();
      repositionPet(true, { x: centerX, y: centerY });
    }
    applyIgnoreMouse();
    resetQuietTimer();
    broadcastState();
  }

  function startDragLoop() {
    if (!petWin || petWin.isDestroyed() || dragging) return;
    hideMenu();
    tucked = false;
    dragging = true;
    const cursor = screen.getCursorScreenPoint();
    const b = petWin.getBounds();
    dragOffset = { x: cursor.x - b.x, y: cursor.y - b.y };
    applyIgnoreMouse();
    broadcastState();
    dragTimer = setInterval(() => {
      if (!dragging || !petWin || petWin.isDestroyed()) {
        stopDragLoop(false);
        return;
      }
      try {
        const pt = screen.getCursorScreenPoint();
        const nextX = Math.round(pt.x - dragOffset.x);
        const nextY = Math.round(pt.y - dragOffset.y);
        petWin.setPosition(nextX, nextY);
        const centerX = nextX + currentWinSize / 2;
        const centerY = nextY + currentWinSize / 2;
        const workArea = getWorkArea({ x: centerX, y: centerY });
        const synBounds = getVisibleSynBounds();
        const preview = snapMascotToNearestEdge(centerX, centerY, workArea, synBounds, currentWinSize);
        const nextAngle = computeMascotAttachAngle(preview.anchorZone);
        const nextSnapEdge = attachAngleToSnapEdge(preview.anchorZone);
        if (nextAngle !== attachAngleDeg || nextSnapEdge !== dragSnapEdge) {
          attachAngleDeg = nextAngle;
          upsideDown = nextAngle === 180;
          dragSnapEdge = nextSnapEdge;
          broadcastState();
        }
      } catch {
        stopDragLoop(true);
      }
    }, 16);
  }

  function positionMenuWindow(mode: MascotMenuMode) {
    if (!menuWin || menuWin.isDestroyed() || !petWin || petWin.isDestroyed()) return;
    const petBounds = petWin.getBounds();
    const workArea = getWorkArea({ x: petBounds.x + petBounds.width / 2, y: petBounds.y + petBounds.height / 2 });
    const zoom = menuWin.webContents.getZoomFactor?.() || 1;
    const bounds = computeMenuBounds(petBounds, workArea,
      Math.min(MENU_WIDTH, Math.max(1, workArea.width - 16)),
      Math.min(Math.ceil(menuHeights[mode] * zoom), Math.max(1, workArea.height - 16)),
    );
    const old = menuWin.getBounds();
    if (bounds.x !== old.x || bounds.y !== old.y || bounds.width !== old.width || bounds.height !== old.height) {
      menuWin.setBounds(bounds);
    }
  }

  function hideMenu() {
    if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
      menuWin.hide();
      resetQuietTimer();
      broadcastState();
    }
  }

  async function ensureMenuWindow(): Promise<BrowserWindow> {
    if (menuWin && !menuWin.isDestroyed()) return menuWin;
    if (openingMenu) {
      await openingMenu;
      if (menuWin && !menuWin.isDestroyed()) return menuWin;
    }
    const created = new BrowserWindow({
      width: MENU_WIDTH,
      height: MENU_HEIGHT_ACTIONS,
      frame: false,
      transparent: true,
      resizable: false,
      hasShadow: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      backgroundColor: "#00000000",
      title: "Syn Mascot Menu",
      ...(platform === "darwin" ? { type: "panel" as const, acceptFirstMouse: true } : {}),
      webPreferences: {
        preload: options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    if (platform === "darwin") {
      created.setAlwaysOnTop(true, "pop-up-menu");
      created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else if (platform === "win32") {
      created.setAlwaysOnTop(true, "screen-saver");
    }
    menuWin = created;
    options.registry.add(created);
    created.on("blur", () => {
      if (!created.isDestroyed() && created.isVisible()) {
        lastMenuBlurAt = Date.now();
        hideMenu();
      }
    });
    created.on("closed", () => {
      if (menuWin === created) menuWin = null;
    });
    openingMenu = options
      .loadWindow(created, "mascot-menu")
      .then(() => undefined)
      .catch((err) => {
        options.logger.write("warn", `Mascot menu load failed: ${String(err)}`);
        if (!created.isDestroyed()) created.destroy();
      })
      .finally(() => {
        openingMenu = undefined;
      });
    await openingMenu;
    return created;
  }

  async function openMenu(payload: MascotMenuPayload): Promise<void> {
    if (!petWin || petWin.isDestroyed()) return;
    tucked = false;
    repositionPet(false);
    // Snapshot the frontmost browser tab before showing the menu on macOS.
    if (platform === "darwin" && payload.mode === "actions") {
      cachedBrowserClip = await captureActiveBrowserUrl(platform);
    }
    lastMenuPayload = payload;
    const win = await ensureMenuWindow();
    if (win.isDestroyed()) return;
    positionMenuWindow(payload.mode);
    lastMenuBlurAt = 0;
    win.webContents.send("syn:mascot-menu-payload", payload);
    win.webContents.send("syn:mascot-state", runtimeView());
    if (typeof win.showInactive === "function") win.showInactive();
    else win.show();
    broadcastState();
  }

  async function openPetWindow(): Promise<void> {
    if (disposed || !state.enabled) return;
    if (petWin && !petWin.isDestroyed()) {
      repositionPet(false);
      petWin.showInactive?.();
      if (!petWin.isVisible()) petWin.show();
      broadcastState();
      return;
    }
    if (openingPet) return openingPet;

    const synBounds = getVisibleSynBounds();
    const workArea = getWorkArea();
    currentWinSize = computeMascotWindowSize(workArea, synBounds, state.sizeScale, state.anchorZone);
    const initialPos = computeMascotPosition(
      workArea,
      synBounds,
      currentWinSize,
      state.anchorZone,
      state.anchorRatio,
      state.form,
      false,
      state.freeX,
      state.freeY,
    );
    attachAngleDeg = initialPos.attachAngleDeg;
    upsideDown = initialPos.upsideDown;

    const created = new BrowserWindow({
      x: initialPos.x,
      y: initialPos.y,
      width: currentWinSize,
      height: currentWinSize,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // On macOS, type:"panel" + focusable:true + acceptFirstMouse:true + showInactive()
      // delivers CSS pointer cursors and reliable pointerup without activating Main Window.
      focusable: platform === "darwin",
      show: false,
      backgroundColor: "#00000000",
      title: "Syn Mascot",
      ...(platform === "darwin" ? { type: "panel" as const, acceptFirstMouse: true } : {}),
      webPreferences: {
        preload: options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    if (platform === "darwin") {
      created.setAlwaysOnTop(true, "floating");
      created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else if (platform === "win32") {
      created.setAlwaysOnTop(true, "screen-saver");
    }
    petCrashGuard?.dispose();
    rendererHit = false;
    coreFallbackHit = false;
    hovered = false;
    dragging = false;
    petWin = created;
    options.registry.add(created);
    created.setIgnoreMouseEvents(true, { forward: true });

    created.on("blur", () => {
      if (dragging) stopDragLoop(true);
      if (platform === "darwin" && menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
        setTimeout(() => {
          if (
            disposed ||
            !menuWin ||
            menuWin.isDestroyed() ||
            !menuWin.isVisible() ||
            (petWin && !petWin.isDestroyed() && petWin.isFocused?.()) ||
            menuWin.isFocused?.()
          ) {
            return;
          }
          lastMenuBlurAt = Date.now();
          hideMenu();
        }, 80);
      }
    });
    created.on("closed", () => {
      if (petWin === created) {
        petCrashGuard?.dispose();
        petCrashGuard = undefined;
        rendererHit = false;
        coreFallbackHit = false;
        hovered = false;
        petWin = null;
      }
    });
    petCrashGuard = attachWebContentsCrashRecovery(created.webContents, {
      label: "Mascot",
      logger: options.logger,
      limiter: recoveryLimiter,
      onRecover: async () => {
        if (disposed || petWin !== created) return;
        petCrashGuard?.dispose();
        petCrashGuard = undefined;
        petWin = null;
        if (!created.isDestroyed()) created.destroy();
        if (state.enabled) await openPetWindow();
      },
      onLimitReached: () => {
        if (petWin !== created) return;
        petCrashGuard?.dispose();
        petCrashGuard = undefined;
        petWin = null;
        if (!created.isDestroyed()) created.destroy();
      },
    });

    openingPet = options
      .loadWindow(created, "mascot")
      .then(() => {
        if (!disposed && !created.isDestroyed() && state.enabled) {
          repositionPet(false);
          created.showInactive?.();
          if (!created.isVisible()) created.show();
          broadcastState();
          resetQuietTimer();
        }
      })
      .catch((err) => {
        options.logger.write("warn", `Mascot window load failed: ${String(err)}`);
        if (!created.isDestroyed()) created.destroy();
      })
      .finally(() => {
        openingPet = undefined;
      });
    await openingPet;
  }

  function closePetWindows() {
    stopDragLoop(false);
    hideMenu();
    if (menuWin && !menuWin.isDestroyed()) {
      menuWin.destroy();
      menuWin = null;
    }
    if (petWin && !petWin.isDestroyed()) {
      petWin.destroy();
      petWin = null;
    }
  }

  function updateState(patch: Partial<MascotState>): MascotRuntimeView {
    const prevEnabled = state.enabled;
    const prevMorph = state.autoMorphMinutes;
    const visualChanged = Object.keys(patch).some((key) => key !== "boundBotKey");
    state = sanitizeMascotState({ ...state, ...patch });
    persistState();
    if (state.enabled !== prevEnabled) {
      if (state.enabled) {
        if (!displayCleanup) displayCleanup = attachDisplayListeners();
        void openPetWindow();
        ensurePatrolLoop();
        ensureCorePollLoop();
      } else {
        closePetWindows();
      }
      options.onTrayUpdate?.();
    } else if (state.enabled && visualChanged) {
      if (state.behaviorMode === "patrol") tucked = false;
      repositionPet(false);
      resetQuietTimer();
    }
    if (state.autoMorphMinutes !== prevMorph || state.enabled !== prevEnabled) {
      restartMorphTimer();
    }
    broadcastState();
    return runtimeView();
  }

  function readClipboard(): MascotClipPayload | null {
    return readClipboardClip(() => ("clipboard" in electronNs ? electronNs.clipboard.readText() : ""));
  }

  async function resolveCurrentUrlClip(override?: MascotClipPayload | null): Promise<MascotClipPayload | null> {
    if (override?.url) return override;
    if (cachedBrowserClip?.url) return cachedBrowserClip;
    const liveBrowser = await captureActiveBrowserUrl(platform);
    if (liveBrowser?.url) {
      cachedBrowserClip = liveBrowser;
      return liveBrowser;
    }
    const clip = readClipboard();
    if (clip?.url) return clip;
    return null;
  }

  function loadMascotGlb(): Uint8Array {
    const candidates = [
      join(options.rendererDir, "assets/mascot/syn-mascot-v1.glb"),
      join(options.rendererDir, "../../src/renderer/public/assets/mascot/syn-mascot-v1.glb"),
    ];
    for (const file of candidates) {
      if (existsSync(file)) return new Uint8Array(readFileSync(file));
    }
    throw Error("找不到桌宠 3D 模型文件 syn-mascot-v1.glb");
  }

  // Register all Mascot IPC channels inside this module (keeping main.ts strictly thin).
  ipcMain.handle("syn:mascot-get-state", (event) => {
    options.trusted(event);
    return runtimeView();
  });
  ipcMain.handle("syn:mascot-update-state", (event, patch: unknown) => {
    options.trusted(event);
    if (!patch || typeof patch !== "object") throw Error("无效的桌宠设置");
    return updateState(patch as Partial<MascotState>);
  });
  ipcMain.handle("syn:mascot-load-glb", (event) => {
    options.trusted(event);
    return loadMascotGlb();
  });
  ipcMain.on("syn:mascot-hit", (event, hit: unknown) => {
    try {
      options.trusted(event);
    } catch {
      return;
    }
    const nextHit = Boolean(hit);
    hovered = nextHit;
    if (nextHit !== rendererHit) {
      rendererHit = nextHit;
      applyIgnoreMouse();
    }
    if (nextHit && tucked) {
      tucked = false;
      repositionPet(true);
      broadcastState();
    }
    resetQuietTimer();
  });
  ipcMain.on("syn:mascot-drag-start", (event) => {
    try {
      options.trusted(event);
      startDragLoop();
    } catch {
      /* Untrusted sender ignored. */
    }
  });
  ipcMain.on("syn:mascot-drag-end", (event) => {
    try {
      options.trusted(event);
      stopDragLoop(true);
    } catch {
      /* Untrusted sender ignored. */
    }
  });
  ipcMain.handle("syn:mascot-open-menu", async (event, mode: unknown) => {
    options.trusted(event);
    if (dragging) stopDragLoop(true);
    const validMode: MascotMenuMode =
      mode === "settings" || mode === "drop-preview" ? mode : "actions";
    if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
      hideMenu();
      return;
    }
    if (Date.now() - lastMenuBlurAt < 400) {
      lastMenuBlurAt = 0;
      return;
    }
    await openMenu({ mode: validMode, clip: null });
  });
  ipcMain.on("syn:mascot-menu-size", (event, mode: unknown, height: unknown) => {
    options.trusted(event);
    if (!menuWin || menuWin.isDestroyed() || event.sender !== menuWin.webContents) return;
    if (mode !== "actions" && mode !== "settings" && mode !== "drop-preview") return;
    if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return;
    // The first measurement can arrive before the corresponding mode change.
    menuHeights[mode] = height;
    if (mode === lastMenuPayload.mode) positionMenuWindow(mode);
  });
  ipcMain.handle("syn:mascot-set-menu-mode", (event, mode: unknown) => {
    options.trusted(event);
    const validMode: MascotMenuMode =
      mode === "settings" || mode === "drop-preview" ? mode : "actions";
    lastMenuPayload = { ...lastMenuPayload, mode: validMode };
    positionMenuWindow(validMode);
  });
  ipcMain.handle("syn:mascot-close-menu", (event) => {
    options.trusted(event);
    hideMenu();
  });
  ipcMain.handle("syn:mascot-get-menu-payload", (event) => {
    options.trusted(event);
    return lastMenuPayload;
  });
  ipcMain.handle("syn:mascot-open-spotlight", async (event, quote?: unknown) => {
    options.trusted(event);
    hideMenu();
    const seed =
      quote && typeof quote === "object" && typeof (quote as SpotlightQuoteSeed).text === "string"
        ? (quote as SpotlightQuoteSeed)
        : undefined;
    await options.openSpotlight(seed);
  });
  ipcMain.handle("syn:mascot-focus-main", (event) => {
    options.trusted(event);
    hideMenu();
    options.openMainWindow();
  });
  ipcMain.handle("syn:mascot-read-clipboard-action", async (event) => {
    options.trusted(event);
    const clip = readClipboard();
    if (!clip) {
      await openMenu({ mode: "actions", clip: null, notice: "剪贴板里还没有文字或网址" });
      return { ok: false, message: "剪贴板里还没有文字或网址", clip: null } satisfies MascotActionResult;
    }
    await openMenu({ mode: "drop-preview", clip });
    return { ok: true, message: "已读取剪贴板", clip } satisfies MascotActionResult;
  });
  ipcMain.handle("syn:mascot-handle-drop", async (event, raw: unknown) => {
    options.trusted(event);
    if (!raw || typeof raw !== "object") return { ok: false, message: "未识别到拖入内容" };
    const obj = raw as { text?: unknown; uriList?: unknown; title?: unknown };
    const clip = parseClipTextOrUrl(
      typeof obj.text === "string" ? obj.text : "",
      typeof obj.uriList === "string" ? obj.uriList : "",
      typeof obj.title === "string" ? obj.title : "",
      "drop",
    );
    if (!clip) return { ok: false, message: "未识别到有效的文字或网址" };
    await openMenu({ mode: "drop-preview", clip });
    return { ok: true, message: "已接住内容", clip } satisfies MascotActionResult;
  });
  function enqueueKbSave(payload: MascotClipPayload): Promise<MascotActionResult> {
    const task = kbWriteQueue.then(() =>
      saveClipToLocalKb({
        origin: options.origin,
        fetchFn: options.fetchFn,
        getToken: options.getToken,
        payload,
      }),
    );
    kbWriteQueue = task.catch(() => {});
    return task;
  }

  ipcMain.handle("syn:mascot-save-url", async (event, override?: unknown): Promise<MascotActionResult> => {
    options.trusted(event);
    const custom =
      override && typeof override === "object" && typeof (override as MascotClipPayload).text === "string"
        ? (override as MascotClipPayload)
        : null;
    const clip = await resolveCurrentUrlClip(custom);
    if (!clip || !clip.url) {
      return {
        ok: false,
        message:
          platform === "darwin"
            ? "未抓到当前网页链接，请把网址拖到小桌宠身上或先复制链接"
            : "请把浏览器网址拖到小桌宠身上，或先复制链接再点保存",
      };
    }
    return enqueueKbSave({ ...clip, kind: "url" });
  });
  ipcMain.handle("syn:mascot-quote-to-ai", async (event, override?: unknown): Promise<MascotActionResult> => {
    options.trusted(event);
    const custom =
      override && typeof override === "object" && typeof (override as MascotClipPayload).text === "string"
        ? (override as MascotClipPayload)
        : null;
    const clip = custom ?? readClipboard();
    if (!clip) {
      return { ok: false, message: "请先复制一段文字，或直接把文字拖到小桌宠身上" };
    }
    const title =
      clip.title ||
      (clip.kind === "url" ? "网页链接" : clip.source === "drop" ? "拖入引用" : "剪贴板引用");
    const text = clip.url && clip.text !== clip.url ? `${clip.text}\n${clip.url}` : clip.text;
    hideMenu();
    await options.openSpotlight({ title, text, ...(clip.url ? { url: clip.url } : {}) });
    return { ok: true, message: "已带入随手聊", clip };
  });
  ipcMain.handle("syn:mascot-save-quote-kb", async (event, override?: unknown): Promise<MascotActionResult> => {
    options.trusted(event);
    const custom =
      override && typeof override === "object" && typeof (override as MascotClipPayload).text === "string"
        ? (override as MascotClipPayload)
        : null;
    const clip = custom ?? readClipboard();
    if (!clip) {
      return { ok: false, message: "请先复制一段文字，或直接把文字拖到小桌宠身上" };
    }
    return enqueueKbSave(clip);
  });

  function attachMainWindow(target: BrowserWindow | null) {
    mainCleanup?.();
    mainCleanup = undefined;
    mainWin = target;
    if (!target || target.isDestroyed()) {
      repositionPet(false);
      return;
    }
    const sync = () => {
      if (!disposed && state.enabled) repositionPet(false);
    };
    const events = ["move", "resize", "minimize", "restore", "hide", "show", "closed"] as const;
    for (const ev of events) target.on(ev as "move", sync);
    mainCleanup = () => {
      if (!target.isDestroyed()) {
        for (const ev of events) target.removeListener(ev as "move", sync);
      }
    };
    sync();
  }

  function attachDisplayListeners() {
    const sync = () => {
      if (!disposed && state.enabled) repositionPet(false);
    };
    try {
      screen.on("display-metrics-changed", sync);
      screen.on("display-removed", sync);
      return () => {
        screen.removeListener("display-metrics-changed", sync);
        screen.removeListener("display-removed", sync);
      };
    } catch {
      return () => {};
    }
  }
  let displayCleanup: (() => void) | undefined;

  async function start() {
    if (disposed || !state.enabled) return;
    if (!displayCleanup) displayCleanup = attachDisplayListeners();
    await openPetWindow();
    ensurePatrolLoop();
    ensureCorePollLoop();
    restartMorphTimer();
  }

  async function toggle() {
    updateState({ enabled: !state.enabled });
    if (state.enabled) {
      if (!displayCleanup) displayCleanup = attachDisplayListeners();
      await openPetWindow();
    }
  }

  function dispose() {
    disposed = true;
    mainCleanup?.();
    mainCleanup = undefined;
    displayCleanup?.();
    displayCleanup = undefined;
    if (patrolTimer) clearInterval(patrolTimer);
    if (corePollTimer) clearInterval(corePollTimer);
    if (morphTimer) clearInterval(morphTimer);
    if (quietTimer) clearTimeout(quietTimer);
    patrolTimer = corePollTimer = morphTimer = quietTimer = undefined;
    closePetWindows();
  }

  return {
    start,
    toggle,
    isEnabled: () => state.enabled,
    attachMainWindow,
    dispose,
  };
}
