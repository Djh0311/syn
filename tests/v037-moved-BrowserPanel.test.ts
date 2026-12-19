// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPanelState } from "../src/shared/contracts/browser";
import { useWorkbench } from "../src/renderer/store/workbenchStore";
import { BrowserPanel } from "../src/renderer/widgets/BrowserPanel/BrowserPanel";
import { parseCookiePasteInput } from "../src/renderer/widgets/BrowserPanel/CookieImportModal";
import type { DesktopBrowserApi } from "../src/renderer/widgets/BrowserPanel/desktopBrowserApi";

function makeState(overrides: Partial<BrowserPanelState> = {}): BrowserPanelState {
  const now = "2026-12-09T00:00:00.000Z";
  return {
    activeSpaceId: "research",
    spaces: [
      { spaceId: "research", name: "日常调研", partition: "persist:syn-space-research", createdAt: now, updatedAt: now, isDefault: true },
      { spaceId: "social", name: "社媒内容", partition: "persist:syn-space-social", createdAt: now, updatedAt: now, isDefault: true },
      { spaceId: "dev", name: "开发调试", partition: "persist:syn-space-dev", createdAt: now, updatedAt: now, isDefault: true },
    ],
    url: "https://example.com",
    title: "Example",
    loading: false,
    canGoBack: true,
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

let hosts: HTMLElement[] = [];
let roots: Root[] = [];

function mount(node: ReturnType<typeof h>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  roots.push(root);
  return { host, root };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  delete (window as { synDesktop?: unknown }).synDesktop;
  useWorkbench.setState({ nodes: {}, selected: undefined });
});

afterEach(async () => {
  for (const r of roots) {
    await act(async () => {
      r.unmount();
    });
  }
  roots = [];
  for (const el of hosts) el.remove();
  hosts = [];
});

describe("BrowserPanel & CookieImportModal", () => {
  it("renders non-Electron preview fallback gracefully and supports local preview space/takeover toggle", async () => {
    const { host, root } = mount(h("div"));
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
    });

    expect(host.querySelector('[data-testid="browser-preview-fallback"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="browser-drawer-header"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="browser-control-bar"]')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="浏览器地址栏"]')?.value).toBe("https://www.google.com");
    expect(host.querySelector('[data-testid="browser-control-status"]')?.textContent).toBe("AI 操控中");

    const takeoverBtn = host.querySelector<HTMLButtonElement>('[data-testid="browser-takeover-toggle"]')!;
    await act(async () => {
      takeoverBtn.click();
    });
    expect(host.querySelector('[data-testid="browser-control-status"]')?.textContent).toBe("人工接管中");
    expect(takeoverBtn.textContent).toBe("交还给 AI");
    expect(host.querySelector('[data-testid="browser-human-required-banner"]')).toBeTruthy();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-space-social"]')?.click();
    });
    expect(host.querySelector('[data-testid="browser-space-social"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("attaches bounds, connects WS relay, and hides native WebContentsView when a global modal opens", async () => {
    let currentState = makeState();
    let listener: ((s: BrowserPanelState) => void) | null = null;
    const setOverlayCalls: boolean[] = [];

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      x: 800,
      y: 120,
      left: 800,
      top: 120,
      right: 1200,
      bottom: 720,
      width: 400,
      height: 600,
      toJSON: () => ({}),
    }));

    const api: DesktopBrowserApi = {
      browserGetState: vi.fn(async () => currentState),
      browserAttach: vi.fn(async () => currentState),
      browserResize: vi.fn(async () => currentState),
      browserSetOverlayHidden: vi.fn(async (hidden: boolean) => {
        setOverlayCalls.push(hidden);
        currentState = makeState({ ...currentState, overlayHidden: hidden });
        return currentState;
      }),
      browserDetach: vi.fn(async () => {}),
      browserNavigate: vi.fn(async (url: string) => {
        currentState = makeState({ ...currentState, url });
        return currentState;
      }),
      browserNavAction: vi.fn(async () => currentState),
      browserSwitchSpace: vi.fn(async (spaceId: string) => {
        currentState = makeState({ ...currentState, activeSpaceId: spaceId });
        return currentState;
      }),
      browserCreateSpace: vi.fn(async (name: string) => {
        currentState = makeState({
          ...currentState,
          activeSpaceId: "custom-1",
          spaces: [
            ...currentState.spaces,
            {
              spaceId: "custom-1",
              name,
              partition: "persist:syn-space-custom-1",
              createdAt: "2026-12-09T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
            },
          ],
        });
        return currentState;
      }),
      browserRenameSpace: vi.fn(async () => currentState),
      browserClearSpace: vi.fn(async () => currentState),
      browserSetControlMode: vi.fn(async (mode) => {
        currentState = makeState({ ...currentState, controlMode: mode });
        return currentState;
      }),
      browserImportCookies: vi.fn(async () => ({
        ok: true,
        spaceId: "research",
        domain: "example.com",
        imported: 2,
        skipped: 0,
      })),
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901/cookies",
        token: "secret-bridge-token-9876",
      })),
      browserConnectRelay: vi.fn(async () => {
        currentState = makeState({ ...currentState, connectedRelay: true });
        listener?.(currentState);
        return { ok: true, clientId: "n1" };
      }),
      onBrowserStateChange: vi.fn((cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
    };
    (window as { synDesktop?: DesktopBrowserApi }).synDesktop = api;
    useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "tok-node", isLocal: true },
          status: "online",
        } as never,
      },
      selected: { nodeId: "n1", threadId: "t1" },
    });

    const { host, root } = mount(h("div"));
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(api.browserAttach).toHaveBeenCalledWith({ x: 800, y: 120, width: 400, height: 600 });
    expect(api.browserConnectRelay).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:18940",
      token: "tok-node",
      clientId: "n1",
    });

    // Simulate opening a global modal (e.g. Ctrl+K CommandPalette or 428 GavelModal)
    const externalModal = document.createElement("div");
    externalModal.setAttribute("role", "dialog");
    externalModal.setAttribute("aria-modal", "true");
    await act(async () => {
      document.body.appendChild(externalModal);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(setOverlayCalls).toContain(true);
    expect(host.querySelector('[data-testid="browser-overlay-placeholder"]')).toBeTruthy();
    expect(host.querySelector<HTMLImageElement>('img[alt="浏览器静态帧占位"]')?.src).toContain(
      "data:image/png;base64,",
    );

    // Close external modal -> automatically restores native view
    await act(async () => {
      externalModal.remove();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(setOverlayCalls[setOverlayCalls.length - 1]).toBe(false);
    expect(host.querySelector('[data-testid="browser-overlay-placeholder"]')).toBeNull();

    // Open CookieImportModal -> masks token, expands collapsed manual paste, imports cookie without echoing secret value
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="browser-cookie-import-btn"]')?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="cookie-bridge-token"]')?.textContent).toBe("secr••••9876");
    expect(document.body.textContent).not.toContain("secret-bridge-token-9876");
    expect(document.body.querySelector('textarea[aria-label="Cookie 内容"]')).toBeNull();

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="cookie-manual-toggle"]')?.click();
    });

    const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Cookie 内容"]')!;
    const submitBtn = document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Cookie: sid=my_secret_cookie_value_xyz; theme=dark");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    const summary = document.body.querySelector('[data-testid="cookie-import-summary"]');
    expect(summary?.textContent).toContain("导入 2 条 Cookie");
    expect(summary?.textContent).not.toContain("my_secret_cookie_value_xyz");
    expect(textarea.value).toBe("");

    rectSpy.mockRestore();
  });

  it("immediately calls browserSetOverlayHidden(true) when active flips from true to false and supports stop when loading", async () => {
    let currentState = makeState({ loading: true });
    const setOverlayCalls: boolean[] = [];
    const navCalls: string[] = [];

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      x: 800,
      y: 120,
      left: 800,
      top: 120,
      right: 1200,
      bottom: 720,
      width: 400,
      height: 600,
      toJSON: () => ({}),
    }));

    const navigatedUrls: string[] = [];
    const api: DesktopBrowserApi = {
      browserGetState: vi.fn(async () => currentState),
      browserAttach: vi.fn(async () => currentState),
      browserResize: vi.fn(async () => currentState),
      browserSetOverlayHidden: vi.fn(async (hidden: boolean) => {
        setOverlayCalls.push(hidden);
        currentState = makeState({ ...currentState, overlayHidden: hidden });
        return currentState;
      }),
      browserDetach: vi.fn(async () => {}),
      browserNavigate: vi.fn(async (url: string) => {
        navigatedUrls.push(url);
        currentState = makeState({ ...currentState, url });
        return currentState;
      }),
      browserNavAction: vi.fn(async (action) => {
        navCalls.push(action);
        return currentState;
      }),
      browserSwitchSpace: vi.fn(async () => currentState),
      browserCreateSpace: vi.fn(async () => currentState),
      browserRenameSpace: vi.fn(async () => currentState),
      browserClearSpace: vi.fn(async () => currentState),
      browserSetControlMode: vi.fn(async () => currentState),
      browserImportCookies: vi.fn(async () => ({
        ok: true,
        spaceId: "research",
        domain: "example.com",
        imported: 0,
        skipped: 0,
      })),
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901/cookies",
        token: "tok",
      })),
      browserConnectRelay: vi.fn(async () => ({ ok: true, clientId: "n1" })),
      onBrowserStateChange: vi.fn(() => () => {}),
    };
    (window as { synDesktop?: DesktopBrowserApi }).synDesktop = api;

    const { host, root } = mount(h("div"));
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(setOverlayCalls).toContain(false);

    // 旧预期：加载态刷新按钮 aria-label 仍为 "刷新"；
    // 新预期（节点 2 N06）：loading===true 时按钮语义与 aria-label 切换为 "停止加载"，点击触发 navAction("stop")。
    const stopLoadBtn = host.querySelector<HTMLButtonElement>('button[aria-label="停止加载"]');
    expect(stopLoadBtn).toBeTruthy();
    await act(async () => {
      stopLoadBtn?.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(navCalls).toContain("stop");

    // N06: localhost:3000 in address bar normalizes to http://localhost:3000 (not https://)
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="浏览器地址栏"]')!;
    const urlForm = urlInput.closest("form")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(urlInput, "localhost:3000");
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      urlForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(navigatedUrls).toContain("http://localhost:3000");

    // Collapsing right dock or switching away from chat sets active=false
    await act(async () => {
      root.render(h(BrowserPanel, { active: false }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(setOverlayCalls[setOverlayCalls.length - 1]).toBe(true);
    expect(host.querySelector('[data-testid="browser-overlay-placeholder"]')).toBeTruthy();

    // Expanding back sets active=true -> restores overlay
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(setOverlayCalls[setOverlayCalls.length - 1]).toBe(false);

    rectSpy.mockRestore();
  });

  it("parses both Cookie header strings and JSON arrays in parseCookiePasteInput", () => {
    const fromHeader = parseCookiePasteInput("Cookie: a=1; b=two=2", "https://sub.example.com/path");
    expect(fromHeader).toEqual([
      { name: "a", value: "1", domain: "sub.example.com", path: "/" },
      { name: "b", value: "two=2", domain: "sub.example.com", path: "/" },
    ]);

    const fromJson = parseCookiePasteInput(
      JSON.stringify([{ name: "tok", value: "abc", domain: ".example.com", httpOnly: true }]),
      "https://example.com",
    );
    expect(fromJson).toEqual([
      { name: "tok", value: "abc", domain: ".example.com", path: "/", httpOnly: true },
    ]);
  });

  it("supports stop-all button, per-space running/takeover dots & progress bar, monotonic stateSeq filtering, local-node relay anchoring, and onBrowserExitFullscreen", async () => {
    let stateListener: ((s: BrowserPanelState) => void) | null = null;
    let exitFsListener: (() => void) | null = null;
    const stopCalls: Array<unknown> = [];
    const connectCalls: Array<unknown> = [];

    const initial = makeState({
      stateSeq: 5,
      runningSpaceCount: 1,
      spaces: [
        {
          spaceId: "research",
          name: "日常调研",
          partition: "persist:syn-space-research",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          controlMode: "ai",
          activity: {
            status: "running",
            summary: "步骤 2/3: click",
            stepIndex: 1,
            totalSteps: 3,
            updatedAt: "2026-12-16T00:00:00.000Z",
          },
        },
        {
          spaceId: "social",
          name: "社媒内容",
          partition: "persist:syn-space-social",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          controlMode: "human",
          humanRequired: { reason: "human_takeover", detail: "人工操作中" },
        },
      ],
      url: "https://fresh.example.com",
    });

    const api: DesktopBrowserApi = {
      browserGetState: vi.fn(async () => initial),
      browserAttach: vi.fn(async () => initial),
      browserResize: vi.fn(async () => initial),
      browserSetOverlayHidden: vi.fn(async () => initial),
      browserDetach: vi.fn(async () => {}),
      browserNavigate: vi.fn(async () => initial),
      browserNavAction: vi.fn(async () => initial),
      browserSwitchSpace: vi.fn(async () => initial),
      browserCreateSpace: vi.fn(async () => initial),
      browserRenameSpace: vi.fn(async () => initial),
      browserClearSpace: vi.fn(async () => initial),
      browserSetControlMode: vi.fn(async () => initial),
      browserStop: vi.fn(async (opts) => {
        stopCalls.push(opts);
        return makeState({
          ...initial,
          stateSeq: 6,
          runningSpaceCount: 0,
          controlMode: "human",
          humanRequired: { reason: "human_takeover", detail: "全部停止" },
          spaces: initial.spaces.map((s) => ({ ...s, controlMode: "human", activity: { status: "paused", updatedAt: "2026-12-16T00:00:01.000Z" } })),
        });
      }),
      browserImportCookies: vi.fn(async () => ({
        ok: true,
        spaceId: "research",
        domain: "example.com",
        imported: 0,
        skipped: 0,
      })),
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901",
        token: "tok",
      })),
      browserConnectRelay: vi.fn(async (opts) => {
        connectCalls.push(opts);
        return { ok: true, clientId: opts.clientId };
      }),
      onBrowserStateChange: vi.fn((cb) => {
        stateListener = cb;
        return () => {
          stateListener = null;
        };
      }),
      onBrowserExitFullscreen: vi.fn((cb) => {
        exitFsListener = cb;
        return () => {
          exitFsListener = null;
        };
      }),
    };
    (window as { synDesktop?: DesktopBrowserApi }).synDesktop = api;

    // Local home node + remote node both online, and selected thread is on remote node
    useWorkbench.setState({
      nodes: {
        local: {
          config: { nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:18940", token: "tok-local", isLocal: true },
          status: "online",
        } as never,
        remote: {
          config: { nodeId: "remote", label: "Remote", baseUrl: "https://remote.example.com", token: "", isLocal: false },
          status: "online",
        } as never,
      },
      selected: { nodeId: "remote", threadId: "th-remote" },
    });

    const { host, root } = mount(h("div"));
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    // 1. Anchored to local node (never drifts to selected remote thread)
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0]).toMatchObject({ baseUrl: "http://127.0.0.1:18940", clientId: "local" });

    // Switching selected thread to another remote node must NOT re-bind relay
    await act(async () => {
      useWorkbench.setState({ selected: { nodeId: "remote", threadId: "th-remote-2" } });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(connectCalls).toHaveLength(1);

    // 2. Per-space running dot, human takeover dot, and activity progress bar render accurately
    expect(host.querySelector('[data-testid="browser-space-running-research"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="browser-space-human-social"]')).toBeTruthy();
    const progressRow = host.querySelector('[data-testid="browser-activity-progress"]');
    expect(progressRow?.textContent).toContain("[2/3]");
    expect(progressRow?.textContent).toContain("步骤 2/3: click");

    // 3. Stale stateSeq (3 < 5) is ignored and does NOT overwrite newer URL
    await act(async () => {
      stateListener?.(makeState({ stateSeq: 3, url: "https://stale.example.com" }));
    });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="浏览器地址栏"]')?.value).toBe("https://fresh.example.com");

    // 4. [全部停止] button calls browserStop({ all: true }) and updates state
    const stopAllBtn = host.querySelector<HTMLButtonElement>('[data-testid="browser-stop-all"]')!;
    expect(stopAllBtn).toBeTruthy();
    expect(stopAllBtn.disabled).toBe(false);
    await act(async () => {
      stopAllBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]).toMatchObject({ all: true });
    expect(host.querySelector('[data-testid="browser-control-status"]')?.textContent).toBe("人工接管中");

    // 5. Fullscreen toggle + onBrowserExitFullscreen callback exits fullscreen cleanly
    const fsBtn = host.querySelector<HTMLButtonElement>('[data-testid="browser-fullscreen-toggle"]')!;
    await act(async () => {
      fsBtn.click();
    });
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      exitFsListener?.();
    });
    expect(fsBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("never drifts relay to paired remote node when local node is offline (B10) and keeps stop-all enabled when another space is still AI (B02)", async () => {
    const connectCalls: Array<unknown> = [];
    const stopCalls: Array<unknown> = [];
    const activeHumanOtherAi = makeState({
      stateSeq: 10,
      activeSpaceId: "research",
      controlMode: "human",
      humanRequired: { reason: "human_takeover", detail: "东区人工接管" },
      runningSpaceCount: 0,
      spaces: [
        {
          spaceId: "research",
          name: "日常调研",
          partition: "persist:syn-space-research",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          controlMode: "human",
          humanRequired: { reason: "human_takeover", detail: "东区人工接管" },
        },
        {
          spaceId: "social",
          name: "社媒内容",
          partition: "persist:syn-space-social",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
          controlMode: "ai",
        },
      ],
    });

    const api: DesktopBrowserApi = {
      browserGetState: vi.fn(async () => activeHumanOtherAi),
      browserAttach: vi.fn(async () => activeHumanOtherAi),
      browserResize: vi.fn(async () => activeHumanOtherAi),
      browserSetOverlayHidden: vi.fn(async () => activeHumanOtherAi),
      browserDetach: vi.fn(async () => {}),
      browserNavigate: vi.fn(async () => activeHumanOtherAi),
      browserNavAction: vi.fn(async () => activeHumanOtherAi),
      browserSwitchSpace: vi.fn(async () => activeHumanOtherAi),
      browserCreateSpace: vi.fn(async () => activeHumanOtherAi),
      browserRenameSpace: vi.fn(async () => activeHumanOtherAi),
      browserClearSpace: vi.fn(async () => activeHumanOtherAi),
      browserSetControlMode: vi.fn(async () => activeHumanOtherAi),
      browserStop: vi.fn(async (opts) => {
        stopCalls.push(opts);
        return makeState({
          ...activeHumanOtherAi,
          stateSeq: 11,
          spaces: activeHumanOtherAi.spaces.map((s) => ({ ...s, controlMode: "human" })),
        });
      }),
      browserImportCookies: vi.fn(async () => ({
        ok: true,
        spaceId: "research",
        domain: "example.com",
        imported: 0,
        skipped: 0,
      })),
      browserGetCookieBridgeInfo: vi.fn(async () => ({
        port: 19901,
        bridgeUrl: "http://127.0.0.1:19901",
        token: "tok",
      })),
      browserConnectRelay: vi.fn(async (opts) => {
        connectCalls.push(opts);
        return { ok: true, clientId: opts.clientId };
      }),
      onBrowserStateChange: vi.fn(() => () => {}),
    };
    (window as { synDesktop?: DesktopBrowserApi }).synDesktop = api;

    // B10: local node is offline, paired remote node is online -> MUST NOT connect relay to remote node!
    useWorkbench.setState({
      nodes: {
        local: {
          config: { nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:18940", token: "tok-local", isLocal: true },
          status: "offline",
        } as never,
        remote: {
          config: { nodeId: "remote", label: "Remote", baseUrl: "https://remote.example.test:18940", token: "tok-remote", isLocal: false },
          status: "online",
        } as never,
      },
      selected: { nodeId: "remote", threadId: "th-remote" },
    });

    const { host, root } = mount(h("div"));
    await act(async () => {
      root.render(h(BrowserPanel, { active: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(connectCalls).toHaveLength(0);

    // B02: active space is human & runningSpaceCount===0, but another space ("social") is still AI -> [全部停止] MUST stay enabled!
    const stopAllBtn = host.querySelector<HTMLButtonElement>('[data-testid="browser-stop-all"]')!;
    expect(stopAllBtn).toBeTruthy();
    expect(stopAllBtn.disabled).toBe(false);
    await act(async () => {
      stopAllBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]).toMatchObject({ all: true });
  });
});
