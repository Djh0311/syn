import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const listeners = new Map<string, (...args: unknown[]) => unknown>();
const createdWindows: MockBrowserWindow[] = [];
let mockClipboardText = "";

class MockWebContents extends EventEmitter {
  readonly mainFrame = { id: 1 };
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  private destroyed = false;
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
  setWindowOpenHandler() {}
  destroy() {
    this.destroyed = true;
  }
}

class MockBrowserWindow extends EventEmitter {
  readonly webContents = new MockWebContents();
  bounds = { x: 1300, y: 600, width: 104, height: 104 };
  visible = false;
  minimized = false;
  destroyed = false;
  ignoreMouseCalls: Array<{ ignore: boolean; forward?: boolean }> = [];
  constructor(opts: Record<string, unknown>) {
    super();
    if (typeof opts.x === "number") this.bounds.x = opts.x;
    if (typeof opts.y === "number") this.bounds.y = opts.y;
    if (typeof opts.width === "number") this.bounds.width = opts.width;
    if (typeof opts.height === "number") this.bounds.height = opts.height;
    createdWindows.push(this);
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  isMinimized() {
    return this.minimized;
  }
  getBounds() {
    return { ...this.bounds };
  }
  setBounds(next: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...next };
  }
  setPosition(x: number, y: number) {
    this.bounds.x = x;
    this.bounds.y = y;
  }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents(ignore: boolean, opts?: { forward?: boolean }) {
    this.ignoreMouseCalls.push({ ignore, forward: opts?.forward });
  }
  show() {
    this.visible = true;
  }
  showInactive() {
    this.visible = true;
  }
  hide() {
    this.visible = false;
  }
  focus() {}
  destroy() {
    this.destroyed = true;
    this.visible = false;
    this.webContents.destroy();
    this.emit("closed");
  }
}

const screenOnMock = vi.fn();
const screenRemoveMock = vi.fn();
let mockDisplays = [
  { workArea: { x: 0, y: 25, width: 1440, height: 875 } },
  { workArea: { x: 1440, y: 0, width: 1440, height: 900 } },
];
let mockCursor = { x: 1350, y: 640 };

function pickDisplay(pt: { x: number; y: number }) {
  return (
    mockDisplays.find(
      (d) =>
        pt.x >= d.workArea.x &&
        pt.x <= d.workArea.x + d.workArea.width &&
        pt.y >= d.workArea.y &&
        pt.y <= d.workArea.y + d.workArea.height,
    ) ?? mockDisplays[0]!
  );
}

vi.mock("electron", () => ({
  BrowserWindow: MockBrowserWindow,
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
    on: (channel: string, fn: (...args: unknown[]) => unknown) => {
      listeners.set(channel, fn);
    },
  },
  screen: {
    getPrimaryDisplay: () => mockDisplays[0]!,
    getDisplayMatching: (b: { x: number; y: number; width: number; height: number }) =>
      pickDisplay({ x: b.x + b.width / 2, y: b.y + b.height / 2 }),
    getDisplayNearestPoint: (pt: { x: number; y: number }) => pickDisplay(pt),
    getCursorScreenPoint: () => mockCursor,
    on: screenOnMock,
    removeListener: screenRemoveMock,
  },
  clipboard: {
    readText: () => mockClipboardText,
  },
  shell: {
    openExternal: vi.fn(),
  },
}));

describe("registerMascot main-process lifecycle & IPC", () => {
  beforeEach(() => {
    handlers.clear();
    listeners.clear();
    createdWindows.length = 0;
    mockClipboardText = "";
    mockCursor = { x: 1350, y: 640 };
    screenOnMock.mockClear();
    screenRemoveMock.mockClear();
  });

  it("wires click-through hit toggling, double-click clipboard read, drop handling, quote-to-AI, and real GLB loading", async () => {
    const { registerMascot } = await import("../src/main/mascotWindow");
    const { TrustedWindows } = await import("../src/main/spotlightWindow");

    const dataDir = mkdtempSync(join(tmpdir(), "syn-mascot-win-"));
    const openSpotlight = vi.fn().mockResolvedValue(undefined);
    const openMainWindow = vi.fn();
    const registry = new TrustedWindows();

    try {
      const controller = registerMascot({
        dataDir,
        preload: "/tmp/preload.cjs",
        rendererDir: resolve("dist/renderer"),
        registry,
        trusted: () => {},
        loadWindow: async () => {},
        origin: "http://127.0.0.1:18940",
        fetchFn: vi.fn() as unknown as typeof fetch,
        getToken: async () => undefined,
        openMainWindow,
        openSpotlight,
        logger: { write: () => {} },
        platform: "linux",
      });

      await controller.start();
      expect(createdWindows.length).toBe(1);
      const petWin = createdWindows[0]!;
      expect(petWin.visible).toBe(true);
      // Initial state must be click-through with forward: true
      expect(petWin.ignoreMouseCalls[0]).toEqual({ ignore: true, forward: true });

      // Raycast hit toggles click-through off; leaving mesh restores click-through
      const hitListener = listeners.get("syn:mascot-hit")!;
      hitListener({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame }, true);
      expect(petWin.ignoreMouseCalls.at(-1)).toEqual({ ignore: false, forward: undefined });
      hitListener({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame }, false);
      expect(petWin.ignoreMouseCalls.at(-1)).toEqual({ ignore: true, forward: true });

      // Double-click reads clipboard and opens drop-preview menu with captured text
      mockClipboardText = "测试一段要问 AI 的重要文字";
      const readClipHandler = handlers.get("syn:mascot-read-clipboard-action")!;
      const clipRes = (await readClipHandler({})) as { ok: boolean; clip?: { text: string } };
      expect(clipRes.ok).toBe(true);
      expect(clipRes.clip?.text).toBe("测试一段要问 AI 的重要文字");
      expect(createdWindows.length).toBe(2); // compact popover menu window opened
      const menuWin = createdWindows[1]!;
      expect(menuWin.visible).toBe(true);

      // Quote-to-AI hides menu and opens Spotlight with the seeded quote
      const quoteToAi = handlers.get("syn:mascot-quote-to-ai")!;
      const aiRes = (await quoteToAi({}, clipRes.clip)) as { ok: boolean };
      expect(aiRes.ok).toBe(true);
      expect(menuWin.visible).toBe(false);
      expect(openSpotlight).toHaveBeenCalledWith(
        expect.objectContaining({ text: "测试一段要问 AI 的重要文字" }),
      );

      // Left-click open-menu toggles open and closed cleanly
      const openMenuHandler = handlers.get("syn:mascot-open-menu")!;
      await openMenuHandler({}, "actions");
      expect(menuWin.visible).toBe(true);
      await openMenuHandler({}, "actions");
      expect(menuWin.visible).toBe(false);

      // Drag-and-drop URL opens drop-preview with URL payload
      const handleDrop = handlers.get("syn:mascot-handle-drop")!;
      const dropRes = (await handleDrop(
        {},
        { uriList: "https://example.com/article", text: "https://example.com/article", title: "好文章" },
      )) as { ok: boolean; clip?: { kind: string; url?: string; title?: string } };
      expect(dropRes.ok).toBe(true);
      expect(dropRes.clip?.kind).toBe("url");
      expect(dropRes.clip?.url).toBe("https://example.com/article");
      expect(dropRes.clip?.title).toBe("好文章");

      // Live slider update resizes mascot window proportionally
      const updateState = handlers.get("syn:mascot-update-state")!;
      const resized = (await updateState({}, { sizeScale: 1.5, form: "bat" })) as {
        windowSize: number;
        state: { form: string; sizeScale: number };
      };
      expect(resized.state.form).toBe("bat");
      expect(resized.state.sizeScale).toBe(1.5);
      expect(resized.windowSize).toBeGreaterThan(104);

      // Real bundled syn-mascot-v1.glb loads cleanly with valid glTF magic header
      const loadGlb = handlers.get("syn:mascot-load-glb")!;
      const bytes = (await loadGlb({})) as Uint8Array;
      expect(bytes.byteLength).toBeGreaterThan(400_000);
      expect(String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)).toBe("glTF");

      // Multi-monitor regression: dragging pet to Monitor B keeps it on Monitor B even when Syn main window is on Monitor A
      const fakeMainWin = new MockBrowserWindow({ x: 120, y: 100, width: 1100, height: 700 });
      fakeMainWin.visible = true;
      controller.attachMainWindow(fakeMainWin as unknown as import("electron").BrowserWindow);
      petWin.setPosition(2760, 420);
      mockCursor = { x: 2800, y: 460 };
      listeners.get("syn:mascot-drag-start")!({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame });
      listeners.get("syn:mascot-drag-end")!({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame });
      expect(petWin.getBounds().x).toBeGreaterThan(2600);

      // Free desktop placement: dropping in open center of Monitor B keeps it right there (anchorZone === "free")
      petWin.setPosition(2100, 400);
      mockCursor = { x: 2150, y: 450 };
      listeners.get("syn:mascot-drag-start")!({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame });
      listeners.get("syn:mascot-drag-end")!({ sender: petWin.webContents, senderFrame: petWin.webContents.mainFrame });
      const freeView = (await handlers.get("syn:mascot-get-state")!({})) as { state: { anchorZone: string }; attachAngleDeg: number };
      expect(freeView.state.anchorZone).toBe("free");
      expect(freeView.attachAngleDeg).toBe(0);

      controller.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["win32", "darwin"])("%s 菜单随内容伸缩，四角和小屏不越界，不重复改窗口或抢焦点", async platform => {
    const { registerMascot } = await import("../src/main/mascotWindow");
    const { TrustedWindows } = await import("../src/main/spotlightWindow");
    const dataDir = mkdtempSync(join(tmpdir(), "syn-mascot-measure-"));
    const controller = registerMascot({
      dataDir, preload: "/tmp/preload.cjs", rendererDir: resolve("dist/renderer"),
      registry: new TrustedWindows(), trusted: vi.fn(), loadWindow: async () => {},
      origin: "http://127.0.0.1:18940", fetchFn: vi.fn() as unknown as typeof fetch,
      getToken: async () => undefined, openMainWindow: vi.fn(), openSpotlight: vi.fn(),
      logger: { write: vi.fn() }, platform,
    });
    const original = mockDisplays;
    const capture = vi.spyOn(await import("../src/main/mascotCapture"), "captureActiveBrowserUrl").mockResolvedValue(null);
    const focus = vi.spyOn(MockBrowserWindow.prototype, "focus");
    try {
      await controller.start();
      await handlers.get("syn:mascot-read-clipboard-action")!({});
      const [pet, menu] = createdWindows;
      expect(menu.visible).toBe(true);
      const resize = listeners.get("syn:mascot-menu-size")!;
      expect(resize).toBeTypeOf("function");
      const report = (height: number, mode = "actions") => resize({sender: menu.webContents}, mode, height);
      const writes = vi.spyOn(menu, "setBounds");
      for (const area of [original[0].workArea, original[1].workArea, { x: -610, y: -300, width: 610, height: 300 }]) {
        mockDisplays = [{ workArea: area }];
        for (const x of [area.x, area.x + area.width - pet.bounds.width]) {
          for (const y of [area.y, area.y + area.height - pet.bounds.height]) {
            pet.setPosition(x, y);
            report(156.1);
            expect(menu.bounds.height).toBe(157);
            const prevY = menu.bounds.y;
            report(577);
            expect(menu.bounds.height).toBe(Math.min(577, area.height - 16));
            if (y > area.y) expect(menu.bounds.y).toBeLessThan(prevY);
            expect(menu.bounds.x).toBeGreaterThanOrEqual(area.x + 8);
            expect(menu.bounds.y).toBeGreaterThanOrEqual(area.y + 8);
            expect(menu.bounds.x + menu.bounds.width).toBeLessThanOrEqual(area.x + area.width - 8);
            expect(menu.bounds.y + menu.bounds.height).toBeLessThanOrEqual(area.y + area.height - 8);
            report(129);
            expect(menu.bounds.height).toBe(129);
            writes.mockClear();
            report(129);
            report(Infinity);
            report(0);
            report(250, "settings");
            resize({sender: pet.webContents}, "actions", 222);
            expect(writes).not.toHaveBeenCalled();
          }
        }
      }
      await handlers.get("syn:mascot-set-menu-mode")!({}, "settings");
      expect(menu.bounds.height).toBe(250);
      await handlers.get("syn:mascot-open-menu")!({}, "actions");
      expect(menu.visible).toBe(false);
      expect(focus).not.toHaveBeenCalled();
      expect(createdWindows).toHaveLength(2);
    } finally {
      capture.mockRestore();
      focus.mockRestore();
      controller.dispose();
      mockDisplays = original;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("registers display listeners when enabled later via settings update", async () => {
    const { registerMascot } = await import("../src/main/mascotWindow");
    const { saveMascotState } = await import("../src/main/mascotCapture");
    const { DEFAULT_MASCOT_STATE } = await import("../src/shared/contracts/mascot");
    const { TrustedWindows } = await import("../src/main/spotlightWindow");

    const dataDir = mkdtempSync(join(tmpdir(), "syn-mascot-enable-"));
    saveMascotState(dataDir, { ...DEFAULT_MASCOT_STATE, enabled: false });
    try {
      const controller = registerMascot({
        dataDir,
        preload: "/tmp/preload.cjs",
        rendererDir: resolve("dist/renderer"),
        registry: new TrustedWindows(),
        trusted: () => {},
        loadWindow: async () => {},
        origin: "http://127.0.0.1:18940",
        fetchFn: vi.fn() as unknown as typeof fetch,
        getToken: async () => undefined,
        openMainWindow: vi.fn(),
        openSpotlight: vi.fn().mockResolvedValue(undefined),
        logger: { write: () => {} },
        platform: "linux",
      });

      await controller.start();
      expect(screenOnMock).not.toHaveBeenCalled();

      const updateState = handlers.get("syn:mascot-update-state")!;
      updateState({}, { enabled: true });
      expect(screenOnMock).toHaveBeenCalledWith("display-metrics-changed", expect.any(Function));
      controller.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
