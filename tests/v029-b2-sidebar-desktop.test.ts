// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Script } from "node:vm";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import {
  formatSidebarRelativeTime,
  orderWorkspaceProjects,
  reorderWorkspaceProjects,
} from "../src/renderer/widgets/AppShell/SidebarSections";
import { reorderById } from "../src/renderer/ui";
import { MacTrafficLights } from "../src/renderer/ui/MacTrafficLights";
import {
  attachMainWindowControls,
  registerWindowControlIpc,
} from "../src/main/windowControls";
import {
  attachRendererGoneGuard,
  installGpuCrashRecovery,
  installWindowsStdinShutdownGuard,
  isMacTccProtectedPath,
  runWithMacTccGuard,
  TCC_SLOW_HINT_MESSAGE,
} from "../src/main/stabilityGuards";
import { ensureTestStorage } from "./testStorage";

const baseNow = Date.now();
const isoAt = (offsetMs: number) => new Date(baseNow - offsetMs).toISOString();

function makeThread(
  threadId: string,
  projectId: string,
  title: string,
  offsetMs: number,
  status: "idle" | "running" | "waiting_approval" | "error" = "idle",
) {
  const ts = isoAt(offsetMs);
  return {
    threadId,
    projectId,
    entryId: "agy",
    title,
    status,
    archived: false,
    createdAt: ts,
    updatedAt: ts,
    lastActivityAt: ts,
  };
}

const initial = store.useWorkbench.getState();
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initial, true);
  delete (window as { synDesktop?: unknown }).synDesktop;
  delete (window as { __SYN_APP_MOUNTED__?: unknown }).__SYN_APP_MOUNTED__;
  delete (window as { __SYN_BOOT_WATCHDOG_TIMER__?: unknown }).__SYN_BOOT_WATCHDOG_TIMER__;
  delete (window as { __SYN_CLEAR_BOOT_WATCHDOG__?: unknown }).__SYN_CLEAR_BOOT_WATCHDOG__;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

describe("v0.2.9 B2.1 Sidebar recent + workspace layout", () => {
  it("renders + 新建对话 & [收起侧栏] top row, 3-item 最近 section with + 还有 N 个 toggle, and 工作区 + + 新建项目", async () => {
    const snap = KernelSnapshot.parse({
      epoch: "e",
      seq: 1,
      machine: { machineId: "m1", displayName: "Mac", hostname: "mac", osKind: "mac" },
      entries: [],
      projects: [
        { projectId: "p1", machineId: "m1", name: "项目 Alpha", cwd: "/tmp/p1", createdAt: isoAt(0), updatedAt: isoAt(0), lastActivityAt: isoAt(0) },
        { projectId: "p2", machineId: "m1", name: "项目 Beta", cwd: "/tmp/p2", createdAt: isoAt(0), updatedAt: isoAt(0), lastActivityAt: isoAt(0) },
      ],
      threads: [
        makeThread("t-1", "p1", "最新对话一", 10_000, "running"),
        makeThread("t-2", "p2", "对话二", 5 * 60_000),
        makeThread("t-3", "p1", "对话三", 2 * 3_600_000),
        makeThread("t-4", "p2", "对话四", 26 * 3_600_000),
        makeThread("t-5", "p1", "对话五", 47 * 3_600_000),
        makeThread("t-expired", "p1", "48 小时以外", 3 * 86_400_000),
      ],
      threadRuntimeByThread: { "t-2": { lastOutcome: "ok" } },
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    store.useWorkbench.setState({
      ...initial,
      nodes: {
        n1: { config: { nodeId: "n1", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap },
      },
    });
    const openDialog = vi.fn();
    const onNewChat = vi.fn();
    const unreadKeys = new Set([JSON.stringify(["n1", "t-2"])]);
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog, onNewChat, unreadKeys }));

    // Top bar: + 新建对话 + [收起侧栏], no blank spacer
    const topBar = document.querySelector('[data-testid="sidebar-top-bar"]')!;
    expect(topBar).toBeTruthy();
    expect(topBar.className).not.toContain("pt-10");
    expect(topBar.className).not.toContain("pl-7");
    expect([...topBar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "新建对话",
      "收起侧栏",
    ]);

    // 最近 section: defaults to 3 items sorted by recency, + 还有 2 个 toggle
    const recentSection = document.querySelector('[data-testid="sidebar-recent-section"]')!;
    expect(recentSection).toBeTruthy();
    const initialRecentIds = [...recentSection.querySelectorAll("[data-recent-thread-id]")].map((el) =>
      el.getAttribute("data-recent-thread-id"),
    );
    expect(initialRecentIds).toEqual(["t-1", "t-2", "t-3"]);
    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-recent-toggle"]')!;
    expect(toggleBtn.textContent).toBe("+ 还有 2 个");

    await act(async () => toggleBtn.click());
    const expandedRecentIds = [...recentSection.querySelectorAll("[data-recent-thread-id]")].map((el) =>
      el.getAttribute("data-recent-thread-id"),
    );
    expect(expandedRecentIds).toEqual(["t-1", "t-2", "t-3", "t-4", "t-5"]);
    expect(toggleBtn.textContent).toBe("收起");

    await act(async () => toggleBtn.click());
    expect(recentSection.querySelectorAll("[data-recent-thread-id]")).toHaveLength(3);

    // 工作区 section: 工作区 header + + 新建项目 button
    const wsSection = document.querySelector('[data-testid="sidebar-workspaces-section"]')!;
    expect(wsSection.textContent).toContain("工作区");
    const newProjBtn = wsSection.querySelector<HTMLButtonElement>('[data-testid="sidebar-action-new-project"]')!;
    expect(newProjBtn.textContent).toContain("+ 新建项目");
    await act(async () => newProjBtn.click());
    expect(openDialog).toHaveBeenCalledWith("project");

    // Running indicator uses a spinning loader (distinct from the completed check)
    const runningIndicator = recentSection.querySelector('[data-recent-thread-id="t-1"] [data-thread-status="running"]');
    expect(runningIndicator).toBeTruthy();
    expect(runningIndicator?.getAttribute("title")).toBe("运行中");
    expect(runningIndicator?.querySelector(".sr-only")?.textContent).toBe("运行中");
    const runningSpinner = runningIndicator?.querySelector("svg.animate-spin");
    expect(runningSpinner).toBeTruthy();
    // 2026-12-16 本人原话（3ce38aed）：把绿色还给“做好了”，运行态统一改用蓝色 text-primary（旧：text-ok）
    expect(runningSpinner?.getAttribute("class")).toContain("text-primary");
    expect(runningIndicator?.querySelector(".animate-pulse")).toBeNull();

    // Completion check shows while unread in both recent and workspace, then disappears once read
    const unreadDot = recentSection.querySelector('[data-recent-thread-id="t-2"] [data-thread-status="completed"]');
    expect(unreadDot).toBeTruthy();
    expect(unreadDot?.querySelector("svg")).toBeTruthy();
    expect(unreadDot?.className).not.toContain("animate-spin");
    expect(unreadDot?.className).not.toContain("animate-pulse");
    expect(wsSection.querySelector('[data-thread-id="t-2"] [data-thread-status="completed"]')).toBeTruthy();

    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog, onNewChat, unreadKeys: new Set<string>() }));
    const expectedTime = formatSidebarRelativeTime(isoAt(5 * 60_000));
    expect(recentSection.querySelector('[data-recent-thread-id="t-2"] [data-thread-status="completed"]')).toBeNull();
    expect(wsSection.querySelector('[data-thread-id="t-2"] [data-thread-status="completed"]')).toBeNull();
    expect(recentSection.querySelector('[data-recent-thread-id="t-2"]')?.textContent).toContain(expectedTime);
    expect(wsSection.querySelector('[data-thread-id="t-2"]')?.textContent).toContain(expectedTime);
  });

  it("formats compact sidebar relative times as 刚刚 / 5m / 2h / 昨天", () => {
    expect(formatSidebarRelativeTime(isoAt(15_000), baseNow)).toBe("刚刚");
    expect(formatSidebarRelativeTime(isoAt(5 * 60_000), baseNow)).toBe("5m");
    expect(formatSidebarRelativeTime(isoAt(2 * 3_600_000), baseNow)).toBe("2h");
    expect(formatSidebarRelativeTime(isoAt(26 * 3_600_000), baseNow)).toBe("昨天");
  });

  it("supports workspace project heading drag-and-drop sorting (head/tail, before/after, indicator, syn-ui:workspace-project-order, independent MIME) & clean Mira thread pill", async () => {
    // Pure ordering & reordering helpers
    expect(reorderWorkspaceProjects(["n1/p1", "n1/p2", "n1/p3"], "n1/p1", "n1/p3", "after")).toEqual(["n1/p2", "n1/p3", "n1/p1"]);
    expect(reorderWorkspaceProjects(["n1/p1", "n1/p2", "n1/p3"], "n1/p3", "n1/p1", "before")).toEqual(["n1/p3", "n1/p1", "n1/p2"]);
    expect(reorderWorkspaceProjects(["n1/p1", "n1/p2", "n1/p3"], "n1/p1", "n1/p2", "after")).toEqual(["n1/p2", "n1/p1", "n1/p3"]);
    expect(orderWorkspaceProjects([{ key: "n1/p1" }, { key: "n1/p2" }, { key: "n1/p3" }], ["n1/p3", "n1/p1"]).map((g) => g.key)).toEqual([
      "n1/p3",
      "n1/p1",
      "n1/p2",
    ]);

    const snap = KernelSnapshot.parse({
      epoch: "e",
      seq: 1,
      machine: { machineId: "m1", displayName: "Mac", hostname: "mac", osKind: "mac" },
      entries: [],
      projects: [
        { projectId: "p1", machineId: "m1", name: "项目 Alpha", cwd: "/tmp/p1", createdAt: isoAt(0), updatedAt: isoAt(0), lastActivityAt: isoAt(0) },
        { projectId: "p2", machineId: "m1", name: "项目 Beta", cwd: "/tmp/p2", createdAt: isoAt(0), updatedAt: isoAt(0), lastActivityAt: isoAt(0) },
        { projectId: "p3", machineId: "m1", name: "项目 Gamma", cwd: "/tmp/p3", createdAt: isoAt(0), updatedAt: isoAt(0), lastActivityAt: isoAt(0) },
      ],
      threads: [makeThread("t-1", "p1", "选中对话", 10_000)],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    store.useWorkbench.setState({
      ...initial,
      nodes: {
        n1: { config: { nodeId: "n1", label: "Mac", baseUrl: "http://127.0.0.1:18940", token: "", isLocal: true }, status: "online", snapshot: snap },
      },
      selected: { nodeId: "n1", threadId: "t-1" },
    });

    const onNewChat = vi.fn();
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat }));

    // Selected thread uses clean Mira rounded pill without border-l-2
    const selectedBtn = document.querySelector('[data-workspace-project-key="n1/p1"] button[data-thread-id="t-1"]')!;
    expect(selectedBtn.getAttribute("aria-current")).toBe("page");
    expect(selectedBtn.className).not.toContain("border-l-2");
    expect(selectedBtn.className).toContain("aria-[current=page]:bg-card");
    expect(selectedBtn.className).toContain("aria-[current=page]:ring-1");

    const projectKeys = () =>
      [...document.querySelectorAll("[data-workspace-project-key]")].map((el) =>
        el.getAttribute("data-workspace-project-key"),
      );
    expect(projectKeys()).toEqual(["n1/p1", "n1/p2", "n1/p3"]);

    // Workspace project sorting now uses @dnd-kit AppleSortable (zero HTML5 draggable on heading rows)
    const getHeadingRow = (projectId: string) =>
      document.querySelector<HTMLElement>(`[data-project-heading-row="${projectId}"]`)!;
    for (const pid of ["p1", "p2", "p3"]) {
      const row = getHeadingRow(pid);
      expect(row.getAttribute("draggable")).toBeNull();
      expect(row.closest(`[data-sortable-id="n1/${pid}"]`)).not.toBeNull();
    }

    // 1) Reorder helpers support moving head -> tail, tail -> head, and middle positions
    const order1 = reorderById(["n1/p1", "n1/p2", "n1/p3"], "n1/p1", "n1/p3");
    expect(order1).toEqual(["n1/p2", "n1/p3", "n1/p1"]);
    const order2 = reorderById(order1, "n1/p1", "n1/p2");
    expect(order2).toEqual(["n1/p1", "n1/p2", "n1/p3"]);
    const order3 = reorderWorkspaceProjects(order2, "n1/p3", "n1/p2", "before");
    expect(order3).toEqual(["n1/p1", "n1/p3", "n1/p2"]);

    // 2) Persisted project order in syn-ui:workspace-project-order is applied on mount
    await renderEl(h("div"));
    localStorage.setItem("syn-ui:workspace-project-order", JSON.stringify(["n1/p2", "n1/p3", "n1/p1"]));
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat }));
    expect(projectKeys()).toEqual(["n1/p2", "n1/p3", "n1/p1"]);

    // 3) Fold click, + new chat button, and settings button still work without interference
    const p1HeadingBtn = document.querySelector<HTMLButtonElement>('[data-project-heading="p1"]')!;
    expect(p1HeadingBtn.getAttribute("aria-expanded")).toBe("true");
    await act(async () => p1HeadingBtn.click());
    expect(p1HeadingBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => p1HeadingBtn.click());
    expect(p1HeadingBtn.getAttribute("aria-expanded")).toBe("true");

    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="在 项目 Alpha 新建对话"]')!.click());
    expect(onNewChat).toHaveBeenCalledWith({ nodeId: "n1", projectId: "p1" });

    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="项目设置 项目 Alpha"]')!.click());
    expect(document.body.textContent).toContain("项目 Alpha");

    // 6) Re-mount Sidebar: persisted order syn-ui:workspace-project-order is restored
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat }));
    expect(projectKeys()).toEqual(["n1/p2", "n1/p3", "n1/p1"]);
  });
});

describe("v0.2.9 B2.2 MacTrafficLights & main windowControls", () => {
  it("renders MacTrafficLights only on darwin non-fullscreen, hides on fullscreen, and invokes windowControl IPC", async () => {
    (window as { synDesktop?: unknown }).synDesktop = { platform: "win32" };
    await renderEl(h(MacTrafficLights));
    expect(document.querySelector('[data-testid="mac-traffic-lights"]')).toBeNull();

    const windowControl = vi.fn().mockResolvedValue(undefined);
    let pushState: ((s: { isFullScreen: boolean; isMaximized: boolean; isFocused: boolean }) => void) | undefined;
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "darwin",
      windowControl,
      getWindowState: vi.fn().mockResolvedValue({ isFullScreen: false, isMaximized: false, isFocused: true }),
      onWindowStateChange: (cb: typeof pushState) => {
        pushState = cb;
        return () => {};
      },
    };
    await renderEl(h(MacTrafficLights));
    const lights = document.querySelector('[data-testid="mac-traffic-lights"]')!;
    expect(lights).toBeTruthy();

    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭窗口"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="最小化窗口"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="全屏或缩放窗口"]')!.click());
    expect(windowControl.mock.calls).toEqual([["close"], ["minimize"], ["maximize"]]);

    // Unfocused state dims dots
    await act(async () => pushState?.({ isFullScreen: false, isMaximized: false, isFocused: false }));
    expect(document.querySelector('[aria-label="关闭窗口"]')!.className).toContain("bg-muted-foreground/30");

    // Fullscreen hides custom lights
    await act(async () => pushState?.({ isFullScreen: true, isMaximized: false, isFocused: true }));
    expect(document.querySelector('[data-testid="mac-traffic-lights"]')).toBeNull();

    // Leave fullscreen restores custom lights
    await act(async () => pushState?.({ isFullScreen: false, isMaximized: false, isFocused: true }));
    expect(document.querySelector('[data-testid="mac-traffic-lights"]')).toBeTruthy();
  });

  it("main windowControls hides native buttons on darwin non-fullscreen, restores on fullscreen, and leaves win32 untouched", () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let fullScreen = false;
    const send = vi.fn();
    const setWindowButtonVisibility = vi.fn();
    const mockWin = {
      isDestroyed: () => false,
      isFullScreen: () => fullScreen,
      isMaximized: () => false,
      isFocused: () => true,
      setFullScreen: (flag: boolean) => { fullScreen = flag; },
      setWindowButtonVisibility,
      close: vi.fn(),
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      on: (evt: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      webContents: { send },
    };

    attachMainWindowControls(mockWin, "darwin");
    expect(setWindowButtonVisibility).toHaveBeenCalledWith(false);

    fullScreen = true;
    for (const fn of listeners.get("enter-full-screen") ?? []) fn();
    expect(setWindowButtonVisibility).toHaveBeenLastCalledWith(true);
    expect(send).toHaveBeenLastCalledWith("syn:window-state", { isFullScreen: true, isMaximized: false, isFocused: true });

    fullScreen = false;
    for (const fn of listeners.get("leave-full-screen") ?? []) fn();
    expect(setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
    expect(send).toHaveBeenLastCalledWith("syn:window-state", { isFullScreen: false, isMaximized: false, isFocused: true });

    // win32 never touches setWindowButtonVisibility
    const winVisibility = vi.fn();
    attachMainWindowControls({ ...mockWin, setWindowButtonVisibility: winVisibility, on: vi.fn() }, "win32");
    expect(winVisibility).not.toHaveBeenCalled();

    // IPC handlers
    const handlers = new Map<string, (e: never, ...args: unknown[]) => unknown>();
    registerWindowControlIpc({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn as never) },
      trusted: vi.fn(),
      getWindow: () => mockWin,
      platform: "darwin",
    });
    expect(handlers.get("syn:window-state-get")!({} as never)).toEqual({
      isFullScreen: false,
      isMaximized: false,
      isFocused: true,
    });
    handlers.get("syn:window-control")!({} as never, "maximize");
    expect(fullScreen).toBe(true);
    handlers.get("syn:window-control")!({} as never, "minimize");
    expect(mockWin.minimize).toHaveBeenCalledTimes(1);
    handlers.get("syn:window-control")!({} as never, "close");
    expect(mockWin.close).toHaveBeenCalledTimes(1);
    expect(() => handlers.get("syn:window-control")!({} as never, "invalid")).toThrow();
  });
});

describe("v0.2.9 B2.3 ES5 boot watchdog & stability guards", () => {
  it("boot-watchdog.js is pure ES5, displays Chinese recovery UI after 10s if unmounted, and cancels cleanly on mount", () => {
    const watchdogPath = join(process.cwd(), "src/renderer/public/boot-watchdog.js");
    const indexHtml = readFileSync(join(process.cwd(), "src/renderer/index.html"), "utf8");
    expect(indexHtml).toContain('./boot-watchdog.js');

    const src = readFileSync(watchdogPath, "utf8");
    // Pure ES5 checks: no const/let, no arrow functions, no template strings
    expect(src).not.toMatch(/\b(const|let|class)\b/);
    expect(src).not.toContain("=>");
    expect(src).not.toContain("`");
    expect(() => new Script(src)).not.toThrow();

    // 1. Unmounted after 10s -> shows Chinese recovery overlay with 刷新重试 & 进入安全模式
    vi.useFakeTimers();
    const enterSafeMode = vi.fn().mockResolvedValue({ ok: true });
    (window as { synDesktop?: unknown }).synDesktop = { platform: "darwin", enterSafeMode };
    eval(src);
    expect(document.getElementById("syn-boot-watchdog-fallback")).toBeNull();
    vi.advanceTimersByTime(10_000);
    const fallback = document.getElementById("syn-boot-watchdog-fallback")!;
    expect(fallback).toBeTruthy();
    expect(fallback.textContent).toContain("Syn 界面启动超时");
    const safeBtn = [...fallback.querySelectorAll("button")].find((b) => b.textContent === "进入安全模式")!;
    expect(safeBtn).toBeTruthy();
    safeBtn.click();
    expect(enterSafeMode).toHaveBeenCalledTimes(1);

    // 2. Mounted before 10s -> cancels timer and removes overlay
    window.__SYN_CLEAR_BOOT_WATCHDOG__?.();
    expect(document.getElementById("syn-boot-watchdog-fallback")).toBeNull();
    window.__SYN_APP_MOUNTED__ = false;
    eval(src);
    window.__SYN_APP_MOUNTED__ = true;
    window.__SYN_CLEAR_BOOT_WATCHDOG__?.();
    vi.advanceTimersByTime(15_000);
    expect(document.getElementById("syn-boot-watchdog-fallback")).toBeNull();
  });

  it("GPU and renderer crash recovery are bounded to max 3 attempts per 60s window", () => {
    let clock = 100_000;
    const appListeners = new Map<string, (...args: unknown[]) => void>();
    const winListeners = new Map<string, (...args: unknown[]) => void>();
    const reload = vi.fn();
    const invalidate = vi.fn();
    const onLimitReached = vi.fn();
    const mockWin = {
      isDestroyed: () => false,
      webContents: {
        invalidate,
        reload,
        on: (evt: string, fn: (...args: unknown[]) => void) => winListeners.set(evt, fn),
        removeListener: vi.fn(),
      },
    };
    const gpuGuard = installGpuCrashRecovery({
      app: { on: (evt, fn) => appListeners.set(evt, fn), removeListener: vi.fn() },
      logger: { write: vi.fn() },
      getWindow: () => mockWin,
      now: () => clock,
      onLimitReached,
    });
    const onGpuGone = appListeners.get("child-process-gone")!;
    onGpuGone({}, { type: "GPU", reason: "crashed", exitCode: 1 });
    onGpuGone({}, { type: "GPU", reason: "crashed", exitCode: 1 });
    onGpuGone({}, { type: "GPU", reason: "crashed", exitCode: 1 });
    onGpuGone({}, { type: "GPU", reason: "crashed", exitCode: 1 }); // 4th in 60s blocked
    expect(reload).toHaveBeenCalledTimes(3);
    expect(onLimitReached).toHaveBeenCalledTimes(1);

    // Non-GPU process ignored
    onGpuGone({}, { type: "Utility", reason: "crashed", exitCode: 1 });
    expect(reload).toHaveBeenCalledTimes(3);

    // After 60s window passes, recovery allowed again
    clock += 61_000;
    onGpuGone({}, { type: "GPU", reason: "crashed", exitCode: 1 });
    expect(reload).toHaveBeenCalledTimes(4);
    gpuGuard.dispose();

    // Renderer guard ignores clean-exit and bounds crashed reloads
    const renderLimit = vi.fn();
    const rendererGuard = attachRendererGoneGuard(mockWin, {
      logger: { write: vi.fn() },
      now: () => clock,
      onLimitReached: renderLimit,
    });
    const onRenderGone = winListeners.get("render-process-gone")!;
    onRenderGone({}, { reason: "clean-exit", exitCode: 0 });
    expect(reload).toHaveBeenCalledTimes(4);
    for (let i = 0; i < 4; i++) onRenderGone({}, { reason: "crashed", exitCode: 139 });
    expect(reload).toHaveBeenCalledTimes(7);
    expect(renderLimit).toHaveBeenCalledTimes(1);
    rendererGuard.dispose();
  });

  it("Windows stdin guard attaches only to win32 pipe and emits graceful quit once", () => {
    const onQuit = vi.fn();
    expect(
      installWindowsStdinShutdownGuard({ platform: "darwin", isPipe: true, logger: { write: vi.fn() }, onRequestQuit: onQuit }).attached,
    ).toBe(false);
    expect(
      installWindowsStdinShutdownGuard({ platform: "win32", isPipe: false, logger: { write: vi.fn() }, onRequestQuit: onQuit }).attached,
    ).toBe(false);

    const listeners = new Map<string, () => void>();
    const guard = installWindowsStdinShutdownGuard({
      platform: "win32",
      isPipe: true,
      stdin: {
        isTTY: false,
        on: (evt, fn) => listeners.set(evt, fn as () => void),
        removeListener: vi.fn(),
        resume: vi.fn(),
      },
      logger: { write: vi.fn() },
      onRequestQuit: onQuit,
    });
    expect(guard.attached).toBe(true);
    listeners.get("end")!();
    listeners.get("close")!();
    expect(onQuit).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("Mac TCC 15s guard detects protected folders and emits syn:tcc-slow-hint after 15s or on EPERM", async () => {
    expect(isMacTccProtectedPath("/Users/alice/Desktop/proj", "/Users/alice", "darwin")).toBe(true);
    expect(isMacTccProtectedPath("/Users/alice/Documents", "/Users/alice", "darwin")).toBe(true);
    expect(isMacTccProtectedPath("/Users/alice/Downloads/a", "/Users/alice", "darwin")).toBe(true);
    expect(isMacTccProtectedPath("/Users/alice/workspace/syn", "/Users/alice", "darwin")).toBe(false);
    expect(isMacTccProtectedPath("/Users/alice/Desktop", "/Users/alice", "win32")).toBe(false);

    vi.useFakeTimers();
    const onSlowHint = vi.fn();
    let resolveDialog!: (v: string) => void;
    const pending = runWithMacTccGuard({
      platform: "darwin",
      alwaysArmOnDarwin: true,
      targetPath: "/Users/alice/Desktop",
      onSlowHint,
      run: () => new Promise<string>((r) => { resolveDialog = r; }),
    });
    vi.advanceTimersByTime(14_999);
    expect(onSlowHint).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onSlowHint).toHaveBeenCalledWith({
      path: "/Users/alice/Desktop",
      message: TCC_SLOW_HINT_MESSAGE,
    });
    resolveDialog("/Users/alice/Desktop");
    await expect(pending).resolves.toBe("/Users/alice/Desktop");

    // EPERM triggers hint immediately
    const onPermHint = vi.fn();
    const err = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    await expect(
      runWithMacTccGuard({
        platform: "darwin",
        targetPath: "/Users/alice/Documents",
        onSlowHint: onPermHint,
        run: async () => { throw err; },
      }),
    ).rejects.toThrow("operation not permitted");
    expect(onPermHint).toHaveBeenCalledWith({
      path: "/Users/alice/Documents",
      message: TCC_SLOW_HINT_MESSAGE,
    });
  });
});
