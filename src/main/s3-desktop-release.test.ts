import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SaveImageResult, SynDesktopApi } from "../shared/contracts/desktopBridge";
import { decodeImageData, decodeImagePayload, sanitizeImageFileName } from "./imageSave";
import { clearDesktopCachesOnUpgrade, DESKTOP_LAST_VERSION_FILE } from "./upgradeCache";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.2.8 S3 U7 image decoding, filename sanitization, and save-image IPC", () => {
  it("decodes png, jpeg, jpg, webp, and gif preserving exact raw bytes", () => {
    const samples = [
      { mime: "png", ext: "png", filterName: "PNG", filterExts: ["png"], bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { mime: "jpeg", ext: "jpg", filterName: "JPEG", filterExts: ["jpg", "jpeg"], bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]) },
      { mime: "jpg", ext: "jpg", filterName: "JPEG", filterExts: ["jpg", "jpeg"], bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02]) },
      { mime: "webp", ext: "webp", filterName: "WebP", filterExts: ["webp"], bytes: Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "latin1") },
      { mime: "gif", ext: "gif", filterName: "GIF", filterExts: ["gif"], bytes: Buffer.from("GIF89a\x01\x00\x01\x00", "latin1") },
    ] as const;

    for (const sample of samples) {
      const dataUrl = `data:image/${sample.mime};base64,${sample.bytes.toString("base64")}`;
      const decoded = decodeImagePayload(dataUrl);
      expect(decoded.format).toBe(sample.mime);
      expect(decoded.ext).toBe(sample.ext);
      expect(decoded.filter).toEqual({ name: sample.filterName, extensions: [...sample.filterExts] });
      expect(decoded.bytes.equals(sample.bytes)).toBe(true);
      expect(decodeImageData(dataUrl).equals(sample.bytes)).toBe(true);
    }
  });

  it("rejects non-strings, unsupported formats, empty payloads, and oversized payloads", () => {
    const oversized = `data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}`;
    for (const invalid of [
      null,
      undefined,
      123,
      {},
      "",
      "https://example.com/a.png",
      "file:///etc/passwd",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/bmp;base64,Qk0=",
      "data:text/plain;base64,SGVsbG8=",
      "data:image/png;base64,",
      "data:image/png;base64,===",
      "data:image/png;base64,A",
      "data:image/png;base64,not*valid*base64!",
      oversized,
    ]) {
      expect(() => decodeImagePayload(invalid)).toThrow();
      expect(() => decodeImageData(invalid)).toThrow();
    }
  });

  it("sanitizes suggested filenames, strips paths, and reconciles extensions", () => {
    expect(sanitizeImageFileName(undefined, "png", ["png"])).toBe("syn-image.png");
    expect(sanitizeImageFileName("   ", "webp", ["webp"])).toBe("syn-image.webp");
    expect(sanitizeImageFileName("../../etc/passwd", "gif", ["gif"])).toBe("passwd.gif");
    expect(sanitizeImageFileName("../../", "png", ["png"])).toBe("syn-image.png");
    expect(sanitizeImageFileName("C:\\Users\\alice\\photo.jpeg", "jpg", ["jpg", "jpeg"])).toBe("photo.jpeg");
    expect(sanitizeImageFileName("chart", "webp", ["webp"])).toBe("chart.webp");
    expect(sanitizeImageFileName("animated.png", "gif", ["gif"])).toBe("animated.gif");
    expect(sanitizeImageFileName("my:bad*file?.png", "png", ["png"])).toBe("my_bad_file_.png");
    expect(sanitizeImageFileName("CON.png", "png", ["png"])).toBe("syn-image.png");
    expect(sanitizeImageFileName("...", "jpg", ["jpg", "jpeg"])).toBe("syn-image.jpg");
  });

  it("syn:save-image binds parent window, preserves original bytes, and returns { saved, filePath }", async () => {
    const dir = makeTempDir("syn-s3-save-ipc-");
    const dataDir = path.join(dir, "data");
    const outFile = path.join(dir, "saved-anim.gif");
    vi.stubEnv("SYN_V2_DATA_DIR", dataDir);

    const contents = { mainFrame: {}, getOSProcessId: () => 101, setWindowOpenHandler: vi.fn(), on: vi.fn() };
    const handle = vi.fn();
    const loaded = vi.fn();
    const showSaveDialog = vi.fn();
    const fakeParentWindow = { id: "parent-win" };
    const fromWebContents = vi.fn(() => fakeParentWindow);

    class MockBrowserWindow {
      static fromWebContents = fromWebContents;
      webContents = contents;
      on() {}
      once() {}
      isDestroyed() { return false; }
      loadFile() { loaded(); return Promise.resolve(); }
      loadURL() { loaded(); return Promise.resolve(); }
    }

    vi.doMock("electron", () => ({
      app: {
        whenReady: () => Promise.resolve(),
        on: vi.fn(),
      },
      ipcMain: { on: vi.fn(), handle },
      BrowserWindow: MockBrowserWindow,
      dialog: { showSaveDialog },
      nativeImage: { createFromBuffer: vi.fn(), createFromPath: () => ({ isEmpty: () => true }), createEmpty: vi.fn() },
      Tray: class { setContextMenu() {} on() {} },
      Menu: { buildFromTemplate: vi.fn() },
    }));
    vi.doMock("./services", () => ({ createServices: () => ({ ensureServices: async () => {} }) }));
    vi.doMock("../shared/blackbox", () => ({
      createBlackboxLogger: () => ({ write() {} }),
      installCrashHandlers() {},
      mirrorProcessOutput() {},
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));

    try {
      await import("./main");
      await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
      const saveHandler = handle.mock.calls.find(([ch]) => ch === "syn:save-image")?.[1];
      expect(typeof saveHandler).toBe("function");

      const rawGifBytes = Buffer.from("GIF89a\x02\x00\x02\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!", "latin1");
      const gifDataUrl = `data:image/gif;base64,${rawGifBytes.toString("base64")}`;
      const trustedEvent = { sender: contents, senderFrame: contents.mainFrame };

      // 1. User cancels -> returns { saved: false } and writes nothing
      showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: "" });
      const canceledRes: SaveImageResult = await saveHandler!(trustedEvent, gifDataUrl, "../../anim.png");
      expect(canceledRes).toEqual({ saved: false });
      expect(fromWebContents).toHaveBeenCalledWith(contents);
      expect(showSaveDialog).toHaveBeenLastCalledWith(fakeParentWindow, {
        defaultPath: "anim.gif",
        filters: [{ name: "GIF", extensions: ["gif"] }],
      });
      expect(fs.existsSync(outFile)).toBe(false);

      // 2. User confirms -> writes exact original GIF bytes and returns { saved: true, filePath }
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: outFile });
      const savedRes: SaveImageResult = await saveHandler!(trustedEvent, gifDataUrl, "saved-anim");
      expect(savedRes).toEqual({ saved: true, filePath: outFile });
      expect(showSaveDialog).toHaveBeenLastCalledWith(fakeParentWindow, {
        defaultPath: "saved-anim.gif",
        filters: [{ name: "GIF", extensions: ["gif"] }],
      });
      expect(fs.readFileSync(outFile).equals(rawGifBytes)).toBe(true);

      // 3. Rejects untrusted caller and invalid payloads without opening dialog
      const prevDialogCalls = showSaveDialog.mock.calls.length;
      await expect(saveHandler!({ sender: {}, senderFrame: {} }, gifDataUrl)).rejects.toThrow();
      await expect(saveHandler!(trustedEvent, "data:image/svg+xml;base64,PHN2Zz4=")).rejects.toThrow();
      expect(showSaveDialog).toHaveBeenCalledTimes(prevDialogCalls);
    } finally {
      vi.doUnmock("electron");
      vi.doUnmock("./services");
      vi.doUnmock("../shared/blackbox");
    }
  });

  it("preload exposes saveImage forwarding suggestedName to syn:save-image", async () => {
    const exposeInMainWorld = vi.fn();
    const invoke = vi.fn().mockResolvedValue({ saved: true, filePath: "/tmp/out.webp" });
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { on: vi.fn(), send: vi.fn(), removeListener: vi.fn(), invoke },
    }));

    try {
      await import("./preload");
      expect(exposeInMainWorld).toHaveBeenCalledWith("synDesktop", expect.any(Object));
      const api = exposeInMainWorld.mock.calls[0][1] as SynDesktopApi;
      const result = await api.saveImage("data:image/webp;base64,UklGRg==", "preview.webp");
      expect(invoke).toHaveBeenCalledWith("syn:save-image", "data:image/webp;base64,UklGRg==", "preview.webp");
      expect(result).toEqual({ saved: true, filePath: "/tmp/out.webp" });
    } finally {
      vi.doUnmock("electron");
    }
  });
});

describe("v0.2.8 S3 U5 Electron upgrade cache cleanup", () => {
  it("clears session cache and Code Cache / GPUCache on first boot, skips same version, and clears again on upgrade", async () => {
    const dir = makeTempDir("syn-s3-cache-");
    const dataDir = path.join(dir, "data");
    const userDataDir = path.join(dir, "userData");
    const codeCacheDir = path.join(userDataDir, "Code Cache");
    const gpuCacheDir = path.join(userDataDir, "GPUCache");
    const prefsFile = path.join(userDataDir, "Preferences");

    fs.mkdirSync(codeCacheDir, { recursive: true });
    fs.mkdirSync(gpuCacheDir, { recursive: true });
    fs.writeFileSync(path.join(codeCacheDir, "stale.bin"), "old-js-cache");
    fs.writeFileSync(path.join(gpuCacheDir, "shader.bin"), "old-gpu-cache");
    fs.writeFileSync(prefsFile, '{"keep":true}');

    const clearSessionCache = vi.fn().mockResolvedValue(undefined);

    // 1. First boot (desktop-last-version.txt missing)
    const first = await clearDesktopCachesOnUpgrade({
      dataDir,
      currentVersion: "0.2.8",
      userDataDir,
      clearSessionCache,
    });
    expect(first).toMatchObject({
      cleared: true,
      reason: "first_boot",
      previousVersion: null,
      currentVersion: "0.2.8",
      sessionCacheCleared: true,
      errors: [],
    });
    expect(clearSessionCache).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(codeCacheDir)).toBe(false);
    expect(fs.existsSync(gpuCacheDir)).toBe(false);
    expect(fs.existsSync(prefsFile)).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, DESKTOP_LAST_VERSION_FILE), "utf8").trim()).toBe("0.2.8");

    // 2. Same version boot -> skips clearing
    fs.mkdirSync(codeCacheDir, { recursive: true });
    fs.writeFileSync(path.join(codeCacheDir, "fresh.bin"), "keep-me");
    const same = await clearDesktopCachesOnUpgrade({
      dataDir,
      currentVersion: "0.2.8",
      userDataDir,
      clearSessionCache,
    });
    expect(same).toMatchObject({
      cleared: false,
      reason: "same_version",
      previousVersion: "0.2.8",
      currentVersion: "0.2.8",
      sessionCacheCleared: false,
      removedCacheDirs: [],
      errors: [],
    });
    expect(clearSessionCache).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(codeCacheDir, "fresh.bin"))).toBe(true);

    // 3. Upgrade boot (0.2.8 -> 0.2.9) -> clears caches and writes new version
    fs.mkdirSync(gpuCacheDir, { recursive: true });
    fs.writeFileSync(path.join(gpuCacheDir, "new-shader.bin"), "stale");
    const upgrade = await clearDesktopCachesOnUpgrade({
      dataDir,
      currentVersion: "0.2.9",
      userDataDir,
      clearSessionCache,
    });
    expect(upgrade).toMatchObject({
      cleared: true,
      reason: "version_changed",
      previousVersion: "0.2.8",
      currentVersion: "0.2.9",
      sessionCacheCleared: true,
      errors: [],
    });
    expect(clearSessionCache).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(codeCacheDir)).toBe(false);
    expect(fs.existsSync(gpuCacheDir)).toBe(false);
    expect(fs.existsSync(prefsFile)).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, DESKTOP_LAST_VERSION_FILE), "utf8").trim()).toBe("0.2.9");
  });

  it("tolerates missing directories or locked-file errors without blocking startup and still writes version", async () => {
    const dir = makeTempDir("syn-s3-cache-err-");
    const dataDir = path.join(dir, "data");
    const userDataDir = path.join(dir, "userData");
    const warn = vi.fn();

    const res = await clearDesktopCachesOnUpgrade({
      dataDir,
      currentVersion: "0.2.8",
      userDataDir,
      clearSessionCache: async () => {
        throw new Error("session unavailable");
      },
      removeDir: async (target) => {
        if (target.endsWith("Code Cache")) {
          const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
      },
      logger: { write: warn },
    });

    expect(res.cleared).toBe(true);
    expect(res.sessionCacheCleared).toBe(false);
    expect(res.removedCacheDirs).toEqual([path.join(userDataDir, "GPUCache")]);
    expect(res.errors).toHaveLength(2);
    expect(warn).toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dataDir, DESKTOP_LAST_VERSION_FILE), "utf8").trim()).toBe("0.2.8");
  });

  it("main.ts invokes upgrade cache cleanup on app.whenReady when version changes", async () => {
    const dir = makeTempDir("syn-s3-main-ready-");
    const dataDir = path.join(dir, "data");
    const userDataDir = path.join(dir, "userData");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(userDataDir, "Code Cache"), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, "GPUCache"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, DESKTOP_LAST_VERSION_FILE), "0.2.7\n");

    vi.stubEnv("SYN_V2_DATA_DIR", dataDir);
    const clearCache = vi.fn().mockResolvedValue(undefined);
    const loaded = vi.fn();
    const contents = { mainFrame: {}, getOSProcessId: () => 333, setWindowOpenHandler: vi.fn(), on: vi.fn() };

    vi.doMock("electron", () => ({
      app: {
        whenReady: () => Promise.resolve(),
        on: vi.fn(),
        getVersion: () => "0.2.8",
        getPath: (name: string) => (name === "userData" ? userDataDir : dir),
        getAppMetrics: () => [],
      },
      session: { defaultSession: { clearCache } },
      ipcMain: { on: vi.fn(), handle: vi.fn() },
      BrowserWindow: class {
        webContents = contents;
        on() {}
        once() {}
        isDestroyed() { return false; }
        loadFile() { loaded(); return Promise.resolve(); }
        loadURL() { loaded(); return Promise.resolve(); }
      },
      nativeImage: { createFromBuffer: vi.fn(), createFromPath: () => ({ isEmpty: () => true }), createEmpty: vi.fn() },
      Tray: class { setContextMenu() {} on() {} },
      Menu: { buildFromTemplate: vi.fn() },
    }));
    vi.doMock("./services", () => ({ createServices: () => ({ ensureServices: async () => {} }) }));
    vi.doMock("../shared/blackbox", () => ({
      createBlackboxLogger: () => ({ write() {} }),
      installCrashHandlers() {},
      mirrorProcessOutput() {},
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));

    try {
      await import("./main");
      await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
      expect(clearCache).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(userDataDir, "Code Cache"))).toBe(false);
      expect(fs.existsSync(path.join(userDataDir, "GPUCache"))).toBe(false);
      expect(fs.readFileSync(path.join(dataDir, DESKTOP_LAST_VERSION_FILE), "utf8").trim()).toBe("0.2.8");
    } finally {
      vi.doUnmock("electron");
      vi.doUnmock("./services");
      vi.doUnmock("../shared/blackbox");
    }
  });
});
