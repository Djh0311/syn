// @vitest-environment happy-dom
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserEngineManager, DEFAULT_BROWSER_HOME_URL } from "../src/main/browser/browserManager";
import { BrowserPanel } from "../src/renderer/widgets/BrowserPanel/BrowserPanel";
import type { DesktopBrowserApi } from "../src/renderer/widgets/BrowserPanel/desktopBrowserApi";
import { useWorkbench } from "../src/renderer/store/workbenchStore";
import type { BrowserBounds, BrowserPanelState } from "../src/shared/contracts/browser";

const tempDirs: string[] = [];
let hosts: HTMLElement[] = [];
let roots: Root[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "syn-v031-browser-"));
  tempDirs.push(dir);
  return dir;
}

function makeState(overrides: Partial<BrowserPanelState> = {}): BrowserPanelState {
  const now = "2026-12-09T00:00:00.000Z";
  return {
    activeSpaceId: "research",
    spaces: [
      {
        spaceId: "research",
        name: "日常调研",
        partition: "persist:syn-space-research",
        createdAt: now,
        updatedAt: now,
        currentUrl: DEFAULT_BROWSER_HOME_URL,
        isDefault: true,
      },
      {
        spaceId: "social",
        name: "社媒内容",
        partition: "persist:syn-space-social",
        createdAt: now,
        updatedAt: now,
        currentUrl: DEFAULT_BROWSER_HOME_URL,
        isDefault: true,
      },
    ],
    url: DEFAULT_BROWSER_HOME_URL,
    title: "Google",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    controlMode: "ai",
    humanRequired: null,
    overlayHidden: false,
    snapshotDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    cookieBridgePort: 19901,
    connectedRelay: false,
    ...overrides,
  };
}

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  roots.push(root);
  return { host, root };
}

function makeDesktopApi(
  stateRef: { current: BrowserPanelState },
  extras?: Partial<DesktopBrowserApi> & { openDirectoryPath?: (p: string) => Promise<void> },
): DesktopBrowserApi & { openDirectoryPath?: (p: string) => Promise<void> } {
  return {
    browserGetState: vi.fn(async () => stateRef.current),
    browserAttach: vi.fn(async () => stateRef.current),
    browserResize: vi.fn(async () => stateRef.current),
    browserSetOverlayHidden: vi.fn(async (hidden: boolean) => {
      stateRef.current = makeState({ ...stateRef.current, overlayHidden: hidden });
      return stateRef.current;
    }),
    browserDetach: vi.fn(async () => {}),
    browserNavigate: vi.fn(async (url: string) => {
      stateRef.current = makeState({ ...stateRef.current, url });
      return stateRef.current;
    }),
    browserNavAction: vi.fn(async () => stateRef.current),
    browserSwitchSpace: vi.fn(async (spaceId: string) => {
      stateRef.current = makeState({ ...stateRef.current, activeSpaceId: spaceId });
      return stateRef.current;
    }),
    browserCreateSpace: vi.fn(async () => stateRef.current),
    browserRenameSpace: vi.fn(async () => stateRef.current),
    browserClearSpace: vi.fn(async () => stateRef.current),
    browserSetControlMode: vi.fn(async (mode) => {
      stateRef.current = makeState({ ...stateRef.current, controlMode: mode });
      return stateRef.current;
    }),
    browserImportCookies: vi.fn(async () => ({
      ok: true,
      spaceId: "research",
      domain: "example.com",
      imported: 1,
      skipped: 0,
    })),
    browserGetCookieBridgeInfo: vi.fn(async () => ({
      port: 19901,
      bridgeUrl: "http://127.0.0.1:19901",
      token: "bridge-secret-token-1234",
      extensionDir: "/mock/extras/syn-cookie-bridge-extension",
    })),
    browserConnectRelay: vi.fn(async () => ({ ok: true, clientId: "n1" })),
    onBrowserStateChange: vi.fn(() => () => {}),
    ...extras,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  delete (window as { synDesktop?: unknown }).synDesktop;
  delete process.env.SYN_BROWSER_DEFAULT_HOME_URL;
  useWorkbench.setState({ nodes: {}, selected: undefined });
});

afterEach(async () => {
  delete process.env.SYN_BROWSER_DEFAULT_HOME_URL;
  for (const r of roots) {
    await act(async () => {
      r.unmount();
    });
  }
  roots = [];
  for (const el of hosts) el.remove();
  hosts = [];
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.1 W-1 browser polish", () => {
  it("defaults spaces to https://www.google.com while supporting constructor and env home URL injection + extensionDir resolution", async () => {
    const dataDir1 = await makeTempDir();
    const loadedUrls: string[] = [];
    const manager = new BrowserEngineManager({
      dataDir: dataDir1,
      clearPartitionStorage: async () => {},
      createView: (space) => {
        let currentUrl = "";
        return {
          setBounds: () => {},
          setVisible: () => {},
          webContents: {
            loadURL: async (url: string) => {
              loadedUrls.push(url);
              currentUrl = url;
            },
            getURL: () => currentUrl,
            getTitle: () => space.name,
            canGoBack: () => false,
            canGoForward: () => false,
            goBack: () => {},
            goForward: () => {},
            reload: () => {},
            executeJavaScript: async <T>() => ({ ok: true }) as T,
          },
        };
      },
    });

    await manager.ensureSpacesLoaded();
    expect(DEFAULT_BROWSER_HOME_URL).toBe("https://www.google.com");
    expect(manager.getState().url).toBe("https://www.google.com");
    expect(manager.getState().spaces.every((s) => s.currentUrl === "https://www.google.com")).toBe(true);

    await manager.attach({ x: 0, y: 0, width: 320, height: 600 });
    expect(loadedUrls).toContain("https://www.google.com");

    const created = await manager.createSpace("Google 调研");
    expect(created.url).toBe("https://www.google.com");
    await manager.navigate("https://example.org", created.activeSpaceId);
    const cleared = await manager.clearSpace(created.activeSpaceId);
    expect(cleared.url).toBe("https://www.google.com");

    const bridgeInfo = await manager.getCookieBridgeInfo();
    expect(bridgeInfo.extensionDir).toBe(resolve(process.cwd(), "extras", "syn-cookie-bridge-extension"));
    await manager.dispose();

    // Constructor option & env injection avoid external network dependency in tests
    const dataDir2 = await makeTempDir();
    const customManager = new BrowserEngineManager({
      dataDir: dataDir2,
      defaultHomeUrl: "http://127.0.0.1:4100/local-home",
      extensionDir: "",
    });
    await customManager.ensureSpacesLoaded();
    expect(customManager.getState().url).toBe("http://127.0.0.1:4100/local-home");
    const noExtInfo = await customManager.getCookieBridgeInfo();
    expect(noExtInfo.extensionDir).toBeUndefined();
    await customManager.dispose();

    process.env.SYN_BROWSER_DEFAULT_HOME_URL = "about:blank";
    const dataDir3 = await makeTempDir();
    const envManager = new BrowserEngineManager({ dataDir: dataDir3 });
    await envManager.ensureSpacesLoaded();
    expect(envManager.getState().url).toBe("about:blank");
    await envManager.dispose();
  });

  it("merges control status into BrowserDrawerHeader, toggles fullscreen with ResizeObserver/bounds sync, and handles Esc priority over modals", async () => {
    const stateRef = { current: makeState() };
    const resizeBounds: BrowserBounds[] = [];
    const overlayCalls: boolean[] = [];
    let isFullscreenMock = false;

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() =>
      isFullscreenMock
        ? ({
            x: 0,
            y: 36,
            left: 0,
            top: 36,
            right: 1280,
            bottom: 800,
            width: 1280,
            height: 764,
            toJSON: () => ({}),
          } as DOMRect)
        : ({
            x: 900,
            y: 120,
            left: 900,
            top: 120,
            right: 1212,
            bottom: 720,
            width: 312,
            height: 600,
            toJSON: () => ({}),
          } as DOMRect),
    );

    const api = makeDesktopApi(stateRef, {
      browserResize: vi.fn(async (bounds: BrowserBounds) => {
        resizeBounds.push(bounds);
        return stateRef.current;
      }),
      browserSetOverlayHidden: vi.fn(async (hidden: boolean) => {
        overlayCalls.push(hidden);
        stateRef.current = makeState({ ...stateRef.current, overlayHidden: hidden });
        return stateRef.current;
      }),
    });
    (window as { synDesktop?: unknown }).synDesktop = api;

    const onClose = vi.fn();
    const { host, root } = mount();
    await act(async () => {
      root.render(h(BrowserPanel, { active: true, onClose }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(api.browserAttach).toHaveBeenCalledWith({ x: 900, y: 120, width: 312, height: 600 });

    // Header merges title + status + takeover + fullscreen + collapse on a single row, without old control bar
    const header = host.querySelector('[data-testid="browser-drawer-header"]')!;
    expect(header).toBeTruthy();
    expect(header.textContent).toContain("内置浏览器");
    expect(header.querySelector('[data-testid="browser-control-status"]')?.textContent).toBe("AI 操控中");
    expect(header.querySelector('[data-testid="browser-takeover-toggle"]')?.textContent).toBe("接管");
    expect(header.querySelector('button[aria-label="收起右侧栏"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="browser-control-bar"]')).toBeNull();

    // Toggle fullscreen -> updates bounds immediately
    isFullscreenMock = true;
    await act(async () => {
      header.querySelector<HTMLButtonElement>('[data-testid="browser-fullscreen-toggle"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const panel = host.querySelector('[data-testid="browser-panel"]')!;
    expect(panel.getAttribute("data-fullscreen")).toBe("true");
    expect(resizeBounds).toContainEqual({ x: 0, y: 36, width: 1280, height: 764 });

    // Open CookieImportModal while fullscreen -> hides native view, Esc closes modal FIRST without leaving fullscreen
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(overlayCalls).toContain(true);
    expect(host.querySelector('[data-testid="browser-overlay-placeholder"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="cookie-simplest-card"]')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="cookie-simplest-card"]')).toBeNull();
    expect(panel.getAttribute("data-fullscreen")).toBe("true");

    // External global modal (e.g. Ctrl+K / 428) also blocks Esc from exiting fullscreen
    const externalModal = document.createElement("div");
    externalModal.setAttribute("role", "dialog");
    externalModal.setAttribute("aria-modal", "true");
    await act(async () => {
      document.body.appendChild(externalModal);
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(panel.getAttribute("data-fullscreen")).toBe("true");
    await act(async () => {
      externalModal.remove();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(overlayCalls[overlayCalls.length - 1]).toBe(false);

    // Now with no modal open, Esc exits fullscreen and restores narrow sidebar bounds
    isFullscreenMock = false;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(panel.getAttribute("data-fullscreen")).toBe("false");
    expect(resizeBounds[resizeBounds.length - 1]).toEqual({ x: 900, y: 120, width: 312, height: 600 });

    // Collapse button triggers onClose
    await act(async () => {
      header.querySelector<HTMLButtonElement>('button[aria-label="收起右侧栏"]')?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    rectSpy.mockRestore();
  });

  it("renders redesigned CookieImportModal with simplest-way card, openDirectoryPath integration & fallback hints, and collapsed manual paste", async () => {
    const stateRef = { current: makeState() };
    const openDirCalls: string[] = [];
    let currentExtDir: string | undefined = "/tmp/syn/extras/syn-cookie-bridge-extension";

    const api = makeDesktopApi(stateRef, {
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901",
        token: "bridge-secret-token-1234",
        ...(currentExtDir ? { extensionDir: currentExtDir } : {}),
      })),
      openDirectoryPath: vi.fn(async (p: string) => {
        openDirCalls.push(p);
      }),
    });
    (window as { synDesktop?: unknown }).synDesktop = api;

    const { host, root } = mount();
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    const simplest = document.body.querySelector('[data-testid="cookie-simplest-card"]');
    expect(simplest?.textContent).toContain("直接在这个内置浏览器里登录一次，下次会自动记住，不需要折腾导入");

    // Manual paste is collapsed by default
    expect(document.body.querySelector('textarea[aria-label="Cookie 内容"]')).toBeNull();

    // Open extension directory calls synDesktop.openDirectoryPath(extensionDir)
    const openExtBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-open-extension-dir"]')!;
    await act(async () => {
      openExtBtn.click();
    });
    expect(openDirCalls).toEqual(["/tmp/syn/extras/syn-cookie-bridge-extension"]);
    expect(document.body.querySelector('[data-testid="cookie-extension-dir-feedback"]')?.textContent).toContain(
      "已为你打开扩展目录",
    );

    // When extensionDir is unavailable, shows clear human-friendly guidance
    currentExtDir = undefined;
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="cookie-bridge-url"]')?.textContent).toBe("http://127.0.0.1:19901");
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-open-extension-dir"]')?.click();
    });
    expect(document.body.querySelector('[data-testid="cookie-extension-dir-feedback"]')?.textContent).toContain(
      "未找到浏览器扩展目录",
    );

    // Non-desktop preview mode also shows clear human-friendly guidance
    delete (window as { synDesktop?: unknown }).synDesktop;
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-open-extension-dir"]')?.click();
    });
    expect(document.body.querySelector('[data-testid="cookie-extension-dir-feedback"]')?.textContent).toContain(
      "网页预览环境",
    );

    // Rejected openDirectoryPath shows clear failure guidance
    currentExtDir = "/tmp/missing/ext";
    (window as { synDesktop?: unknown }).synDesktop = makeDesktopApi(stateRef, {
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901",
        token: "bridge-secret-token-1234",
        extensionDir: currentExtDir,
      })),
      openDirectoryPath: vi.fn(async () => {
        throw new Error("目录不存在");
      }),
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="cookie-bridge-url"]')?.textContent).toBe("http://127.0.0.1:19901");
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-open-extension-dir"]')?.click();
    });
    expect(document.body.querySelector('[data-testid="cookie-extension-dir-feedback"]')?.textContent).toContain(
      "打开扩展目录失败",
    );

    // Expanding manual paste keeps full import form & security hint
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-manual-toggle"]')?.click();
    });
    expect(document.body.querySelector('textarea[aria-label="Cookie 内容"]')).toBeTruthy();
    expect(document.body.textContent).toContain("自动拦截网银/支付/密码管理器域名");
  });

  it("displays bridge info fetch and clipboard copy errors even while manual paste is collapsed", async () => {
    const stateRef = { current: makeState() };
    let failBridgeInfo = true;
    const api = makeDesktopApi(stateRef, {
      browserGetCookieBridgeInfo: vi.fn(async () => {
        if (failBridgeInfo) throw new Error("本地 Cookie Bridge 启动失败");
        return {
          port: 19901,
          bridgeUrl: "http://127.0.0.1:19901",
          token: "bridge-secret-token-1234",
        };
      }),
    });
    (window as { synDesktop?: unknown }).synDesktop = api;

    const { host, root } = mount();
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    // Open modal with bridge info failing while manual paste remains collapsed
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const alert = document.body.querySelector('[data-testid="cookie-import-error"]');
    expect(alert?.textContent).toContain("本地 Cookie Bridge 启动失败");
    expect(document.body.querySelector('textarea[aria-label="Cookie 内容"]')).toBeNull();

    // Reopen with working bridge info, then simulate clipboard copy rejection while collapsed
    failBridgeInfo = false;
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="cookie-bridge-url"]')?.textContent).toBe("http://127.0.0.1:19901");

    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => { throw new Error("permission denied"); }) },
    });
    const copyUrlBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("复制地址"),
    )!;
    await act(async () => {
      copyUrlBtn.click();
    });
    expect(document.body.querySelector('[data-testid="cookie-import-error"]')?.textContent).toContain(
      "复制失败，请检查剪贴板权限",
    );
    expect(document.body.querySelector('textarea[aria-label="Cookie 内容"]')).toBeNull();
  });
});
