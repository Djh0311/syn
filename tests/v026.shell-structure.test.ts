// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import { App } from "../src/renderer/App";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { BrowserPanel } from "../src/renderer/widgets/BrowserPanel/BrowserPanel";
import { ImageLightbox } from "../src/renderer/widgets/ImageLightbox";
import { PageHeader, RightPanelContext, useLeftTitlebarInset } from "../src/renderer/ui";
import { SHORTCUT_GROUPS, formatShortcutKeys } from "../src/renderer/store/keyboardFlow";
import { sessionHistoryClient } from "../src/renderer/store/sessionHistoryClient";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { ensureTestStorage } from "./testStorage";

const nowMs = Date.now();
const twoWeeksAgoMs = nowMs - 14 * 24 * 60 * 60 * 1000;
const twoHoursAgoIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
const at = new Date(nowMs).toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: twoHoursAgoIso };

const snapshot = KernelSnapshot.parse({
  epoch: "e1",
  seq: 1,
  machine: { machineId: "n1", hostname: "host", displayName: "测试机", osKind: "linux" },
  settings: { defaultAgent: "claude", defaultModel: "claude-opus-4-6", defaultPermissionMode: "ask" },
  entries: [
    {
      id: "claude",
      label: "Claude Code",
      command: "claude",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "claude-opus-4-6", name: "Claude Opus 4.6" }],
    },
  ],
  projects: [{ projectId: "p1", machineId: "n1", name: "核心仓库", cwd: "/tmp/repo", isSystem: false, ...times }],
  threads: [
    {
      threadId: "t1",
      title: "修复侧栏层级",
      projectId: "p1",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      status: "running",
      archived: false,
      ...times,
    },
    {
      threadId: "t2",
      title: "普通空闲会话",
      projectId: "p1",
      entryId: "claude",
      modelId: "claude-sonnet-4-6",
      status: "idle",
      archived: false,
      ...times,
    },
  ],
  bots: [
    {
      botId: "b1",
      name: "值班助理",
      mode: "persistent",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      status: "idle",
      activeThreadId: null,
      previousThreadId: null,
      recipeFile: "recipe.md",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.6,
      fallbackRolloverRatio: 0.85,
      lastRatio: null,
      createdAt: at,
      updatedAt: at,
    },
  ],
  pendingApprovals: [],
  touchedFilesByThread: {
    t1: [
      { relPath: "src/renderer/App.tsx", action: "modified", threadId: "t1", updatedAt: at },
      { relPath: "README.md", action: "modified", threadId: "t1", updatedAt: at },
    ],
  },
});

const baseNode: store.NodeView = {
  config: { nodeId: "n1", label: "测试机", baseUrl: "http://127.0.0.1:4771", token: "tok", isLocal: true },
  status: "online",
  snapshot,
};

let root: Root;
const initial = store.useWorkbench.getState();

const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const click = (el: Element | null | undefined) =>
  act(async () => {
    expect(el).toBeTruthy();
    (el as HTMLElement).click();
  });
async function fill(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState(
    {
      ...initial,
      nodes: { n1: baseNode },
      selected: { nodeId: "n1", threadId: "t1" },
      pageNodeChoice: "n1",
    },
    true,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  store.useWorkbench.setState(initial, true);
  document.body.replaceChildren();
  delete (window as { synDesktop?: unknown }).synDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("v0.2.6 shell structure, right rail, drawers & shortcuts", () => {
  it("1. IconRail keeps machine alerts visible when ThreadListPane is collapsed and exposes thread hierarchy", async () => {
    const openDialog = vi.fn();
    const setView = vi.fn();
    store.useWorkbench.setState({
      nodes: { n1: { ...baseNode, status: "offline" } },
    });
    await act(async () =>
      root.render(
        h(Sidebar, {
          view: "chat",
          setView,
          openDialog,
          openSearch: vi.fn(),
          onNewChat: vi.fn(),
        }),
      ),
    );
    // Disconnection hides stale runtime, reconnect restores the live badge alongside the time.
    const row1 = find('button[data-thread-id="t1"]')!;
    expect(row1.textContent).toContain("修复侧栏层级");
    expect(row1.querySelector("[data-thread-status]")).toBeNull();
    await act(async () => store.useWorkbench.setState({ nodes: { n1: baseNode } }));
    expect(row1.querySelector('[data-thread-status="running"]')).toBeTruthy();
    await act(async () => store.useWorkbench.setState({ nodes: { n1: { ...baseNode, status: "offline" } } }));
    expect(row1.querySelector("[data-thread-status]")).toBeNull();
    const archive = find('[aria-label="归档对话 修复侧栏层级"]')!;
    expect(archive.className).toContain("opacity-0");
    expect(archive.className).toContain("group-hover/row:opacity-100");
    expect(archive.className).toContain("disabled:opacity-40");
    expect(archive.className).not.toContain("disabled:opacity-30");
    // Collapse ThreadListPane -> IconRail keeps machine alert button visible
    await click(find('[aria-label="收起侧栏"]'));
    expect(find("#workbench-sidebar")?.hidden).toBe(true);
    const alertBtn = find('[data-testid="sidebar-machine-alert"]');
    expect(alertBtn).toBeTruthy();
    await click(alertBtn);
    expect(openDialog).toHaveBeenCalledWith("machine");
    // Clicking 对话 in IconRail returns to chat view without creating a draft
    await click(find('nav[aria-label="页面导航"] button[aria-label="对话"]'));
    expect(setView).toHaveBeenCalledWith("chat");
  });

  it("2. macOS left titlebar inset (useLeftTitlebarInset) adjusts PageHeader automatically when ThreadListPane collapses", async () => {
    (window as { synDesktop?: unknown }).synDesktop = { platform: "darwin" };
    vi.spyOn(store, "bootstrap").mockResolvedValue();
    function Probe() {
      const inset = useLeftTitlebarInset();
      return h("output", { "data-testid": "left-inset" }, String(inset));
    }
    await act(async () =>
      root.render(
        h(
          RightPanelContext.Provider,
          { value: { open: false, toggle: vi.fn(), leftInset: true } },
          h("div", null, h(PageHeader, { title: "总览" }), h(Probe)),
        ),
      ),
    );
    expect(find('[data-testid="left-inset"]')?.textContent).toBe("true");
    expect(find(".app-drag")?.className).toContain("pl-7");
  });

  it("3. App top bar replaces old top-right-bot-btn with search/new-chat/right-mode shortcuts & single right-panel header", async () => {
    (window as { synDesktop?: unknown }).synDesktop = { platform: "win32" };
    vi.spyOn(store, "bootstrap").mockResolvedValue();
    const loadFiles = vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ dir: "", entries: [] });
    await act(async () => root.render(h(App)));

    // Legacy top-right-bot-btn and duplicate top-bar search/new-chat buttons are removed from App
    expect(find('[data-testid="top-right-bot-btn"]')).toBeNull();
    expect(find('[data-testid="top-search-btn"]')).toBeNull();
    expect(find('[data-testid="top-new-chat-btn"]')).toBeNull();
    // Sidebar top row holds 新建对话 / 收起侧栏 and 工作区 holds 新建项目 (8-item rail has 待办, no 总览/全局搜索)
    expect(find('[data-testid="icon-rail"] button[aria-label="全局搜索"]')).toBeNull();
    expect(find('[data-testid="icon-rail"] button[aria-label="总览"]')).toBeNull();
    expect(find('[data-testid="icon-rail"] button[aria-label="待办"]')).toBeTruthy();
    expect([...document.querySelectorAll('[data-testid="sidebar-top-bar"] button')].map((b) => b.getAttribute("aria-label"))).toEqual([
      "新建对话",
      "收起侧栏",
    ]);
    expect(find('[data-testid="sidebar-action-new-project"]')?.getAttribute("aria-label")).toBe("新建项目");

    const workPanel = find<HTMLElement>("#work-panel")!;
    expect(workPanel.hidden).toBe(false);
    expect(workPanel.className).toContain("pt-10");
    const floatingCard = workPanel.querySelector<HTMLElement>('[data-testid="floating-action-card"]')!;
    expect(floatingCard.dataset.floatingState).toBe("expanded");
    expect(workPanel.querySelector('[data-testid="floating-quota-rings"]')).toBeTruthy();
    expect(workPanel.querySelector<HTMLElement>('[data-testid="right-panel-body"]')?.hidden).toBe(true);
    expect(loadFiles).not.toHaveBeenCalled();

    const titleRow = find<HTMLElement>('main[data-thread-id="t1"] > header')!;
    expect(titleRow.className).toContain("app-drag");
    expect(titleRow.className).toContain("h-10");
    expect(titleRow.textContent).toContain("修复侧栏层级");

    // Clicking top-right-mode-browser expands right-panel-body directly below FloatingActionCard
    await click(find('[data-testid="top-right-mode-browser"]'));
    expect(workPanel.querySelector<HTMLElement>('[data-testid="right-panel-body"]')?.hidden).toBe(false);
    expect(workPanel.querySelector('[aria-label="收起右侧栏"]')).toBeTruthy();
    expect(find('[data-testid="top-right-mode-browser"]')?.getAttribute("aria-pressed")).toBe("true");

    // Clicking active mode again collapses right-panel-body and restores full quota card underneath FloatingActionCard
    await click(find('[data-testid="top-right-mode-browser"]'));
    expect(workPanel.querySelector<HTMLElement>('[data-testid="right-panel-body"]')?.hidden).toBe(true);
    expect(workPanel.querySelector('[data-testid="floating-quota-rings"]')).toBeTruthy();

    // Clicking top-right-mode-files opens files mode directly below FloatingActionCard and fetches root dir once
    await click(find('[data-testid="top-right-mode-files"]'));
    expect(workPanel.querySelector<HTMLElement>('[data-testid="right-panel-body"]')?.hidden).toBe(false);
    expect(loadFiles).toHaveBeenCalledTimes(1);

    // Switching to experts mode via FloatingActionCard keeps FileDrawer & BrowserPanel mounted (hidden) without losing state
    await click(find('[data-testid="top-right-mode-experts"]'));
    expect(workPanel.querySelector('[data-testid="browser-panel"]')?.closest("[hidden]")).toBeTruthy();
    expect(workPanel.querySelector('[aria-label="项目相对路径"]')?.closest("[hidden]")).toBeTruthy();

    expect(workPanel.style.width).toBe("312px");

    // Switching to a non-chat page (待办) completely hides the chat-only right dock & floating action card
    await click(find('[data-testid="icon-rail"] button[aria-label="待办"]'));
    expect(find<HTMLElement>("#work-panel")?.hidden).toBe(true);
  });

  it("4. BotDraftChatView permits BottomTerminalDrawer in App", async () => {
    vi.spyOn(store, "bootstrap").mockResolvedValue();
    store.useWorkbench.setState({
      selected: undefined,
      draftBotChat: { nodeId: "n1", botId: "b1", text: "" },
    });
    await act(async () => root.render(h(App)));
    // Ctrl+` opens bottom terminal even while draftBotChat is active
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(find('aside[aria-label="底部终端"]')).toBeTruthy();
  });

  it("5. FileDrawer filters recursively across expanded subdirectories, filters changes tab, and uses formatBytes", async () => {
    vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_node, _proj, dir) => {
      if (!dir) {
        return {
          dir: "",
          entries: [
            { name: "src", relPath: "src", isDir: true },
            { name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 2048 },
          ],
        };
      }
      return {
        dir: "src",
        entries: [
          { name: "App.tsx", relPath: "src/App.tsx", isDir: false, sizeBytes: 1536 },
          { name: "utils.ts", relPath: "src/utils.ts", isDir: false, sizeBytes: 512 },
        ],
      };
    });

    await act(async () => root.render(h(FileDrawer, { node: baseNode, thread: snapshot.threads[0] })));
    expect(document.body.textContent).toContain("2 KB");
    await click(find('[data-project-file="src"]'));
    expect(find('[data-project-file="src/App.tsx"]')).toBeTruthy();
    expect(find('[data-project-file="src/utils.ts"]')).toBeTruthy();

    // Filter down to utils -> hides README.md and src/App.tsx, keeps src and src/utils.ts
    const input = find<HTMLInputElement>('input[aria-label="项目相对路径"]')!;
    await fill(input, "utils");
    expect(find('[data-project-file="README.md"]')).toBeNull();
    expect(find('[data-project-file="src"]')).toBeTruthy();
    expect(find('[data-project-file="src/utils.ts"]')).toBeTruthy();
    expect(find('[data-project-file="src/App.tsx"]')).toBeNull();

    // Switch to 本轮改动 tab -> same filter applies to changes list
    await fill(input, "App.tsx");
    await click([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("本轮改动")));
    expect(document.body.textContent).toContain("src/renderer/App.tsx");
    expect(document.body.textContent).not.toContain("README.md");
  });

  it("5b. FileDrawer preview cleanup restores the full list on back or tab switch in both tabs", async () => {
    vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_node, _proj, dir) => {
      if (!dir) {
        return {
          dir: "",
          entries: [
            { name: "src", relPath: "src", isDir: true },
            { name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 2048 },
          ],
        };
      }
      return {
        dir: "src",
        entries: [
          { name: "App.tsx", relPath: "src/App.tsx", isDir: false, sizeBytes: 1536 },
          { name: "utils.ts", relPath: "src/utils.ts", isDir: false, sizeBytes: 512 },
        ],
      };
    });
    vi.spyOn(store, "loadFilePreview").mockImplementation(async (_node, _proj, relPath) => ({
      relPath,
      kind: "text",
      sizeBytes: 32,
      contentText: "preview fixture",
      truncated: false,
      mimeType: "text/plain",
    }));
    const tabButton = (label: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
    const input = () => find<HTMLInputElement>('input[aria-label="项目相对路径"]');

    await act(async () => root.render(h(FileDrawer, { node: baseNode, thread: snapshot.threads[0] })));

    await click(find('[data-project-file="README.md"]'));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "返回"));
    expect(input()?.value).toBe("");
    expect(find('[data-project-file="README.md"]')).toBeTruthy();
    expect(find('[data-project-file="src"]')).toBeTruthy();

    await click(find('[data-project-file="README.md"]'));
    await click(tabButton("本轮改动"));
    expect(input()?.value).toBe("");
    expect(document.body.textContent).toContain("src/renderer/App.tsx");
    expect(document.body.textContent).toContain("README.md");

    await click(document.querySelector('button[title="预览 README.md"]'));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "返回"));
    expect(input()?.value).toBe("");
    expect(document.body.textContent).toContain("src/renderer/App.tsx");
    expect(document.body.textContent).toContain("README.md");

    await click(document.querySelector('button[title="预览 README.md"]'));
    await click(tabButton("项目文件"));
    expect(input()?.value).toBe("");
    expect(find('[data-project-file="README.md"]')).toBeTruthy();
    expect(find('[data-project-file="src"]')).toBeTruthy();
  });

  it("6. BrowserPanel renders non-desktop preview cleanly", async () => {
    await act(async () => root.render(h(BrowserPanel, { active: true })));
    expect(document.body.textContent).toContain("内置多 Space 隔离浏览器");
    expect(document.body.textContent).toContain("非 Electron 预览模式");
  });

  it("7. ImageLightbox defaults to fit centered mode, supports zoom/1:1/backdrop-close and focus return", async () => {
    const trigger = document.body.appendChild(document.createElement("button"));
    trigger.focus();
    const close = vi.fn();
    const imgSrc = "data:image/png;base64,iVBORw0KGgo=";
    await act(async () =>
      root.render(h(ImageLightbox, { images: [{ src: imgSrc, name: "demo.png" }], close })),
    );
    const dialog = find('[role="dialog"][aria-label="图片灯箱"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector("output")?.textContent).toBe("自适应");
    expect(dialog.querySelector("img")?.className).toContain("object-contain");

    const btn = (text: string) => [...dialog.querySelectorAll("button")].find((b) => b.textContent === text);
    await click(btn("放大"));
    expect(dialog.querySelector("output")?.textContent).toBe("125%");
    await click(btn("1:1"));
    expect(dialog.querySelector("output")?.textContent).toBe("100%");

    // Clicking the stage backdrop closes the lightbox
    const stage = dialog.querySelector("img")!.parentElement!;
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(close).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    expect(document.activeElement).toBe(trigger);
  });

  it("7b. ImageLightbox zooms from the rendered fit ratio instead of jumping to 100%", async () => {
    const close = vi.fn();
    const imgSrc = "data:image/png;base64,iVBORw0KGgo=";
    await act(async () =>
      root.render(h(ImageLightbox, { images: [{ src: imgSrc, name: "a.png" }, { src: imgSrc, name: "b.png" }], close })),
    );
    const dialog = find('[role="dialog"][aria-label="图片灯箱"]')!;
    const img = dialog.querySelector("img")!;
    Object.defineProperty(img, "naturalWidth", { value: 1000, configurable: true });
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      toJSON: () => ({}),
    } as DOMRect);
    const btn = (text: string) => [...dialog.querySelectorAll("button")].find((b) => b.textContent === text);
    const output = () => dialog.querySelector("output")?.textContent;

    await click(btn("缩小"));
    expect(output()).toBe("40%");
    await click(btn("下一张"));
    expect(output()).toBe("自适应");
    await click(btn("放大"));
    expect(output()).toBe("63%");
    await click(btn("下一张"));
    expect(output()).toBe("自适应");
    await act(async () => {
      img.parentElement!.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }));
    });
    expect(output()).toBe("55%");
  });

  it("8. SHORTCUT_GROUPS covers all workbench shortcuts and App shortcut modal renders them", async () => {
    const allLabels = SHORTCUT_GROUPS.flatMap((g) => g.items.map((i) => `${i.label}:${formatShortcutKeys(i.keys, true)}`));
    expect(allLabels.join("|")).toContain("⌘K");
    expect(allLabels.join("|")).toContain("⌘\\");
    expect(allLabels.join("|")).toContain("Ctrl+`");
    expect(allLabels.join("|")).toContain("Ctrl+S");
    expect(allLabels.join("|")).toContain("↑ / ↓");
    expect(allLabels.join("|")).toContain("⌘⇧L");

    vi.spyOn(store, "bootstrap").mockResolvedValue();
    (window as { synDesktop?: unknown }).synDesktop = { platform: "darwin" };
    await act(async () => root.render(h(App)));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", metaKey: true, bubbles: true, cancelable: true }));
    });
    const modal = find('[role="dialog"][aria-label="快捷键速查"]')!;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain("全局与导航");
    expect(modal.textContent).toContain("终端选区问 AI");
    expect(modal.textContent).toContain("⌘⇧L");
  });
});
