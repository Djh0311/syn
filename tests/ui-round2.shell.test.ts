// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { PermissionPicker, permissionLabels } from "../src/renderer/widgets/ChatCore/PermissionPicker";
import { PageHeader, RightPanelContext } from "../src/renderer/ui";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "测试机", osKind: "linux" },
  entries: [], projects: [{ projectId: "p", machineId: "n", name: "项目甲", cwd: "/tmp", ...times }],
  threads: [{ threadId: "t0", title: "进行中", projectId: "p", entryId: "agent", status: "idle", archived: false, ...times }],
  pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true }, status: "online", snapshot };
const initial = store.useWorkbench.getState();
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({ ...initial, nodes: { n: node } }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  store.useWorkbench.setState(initial, true);
  document.body.replaceChildren();
  document.documentElement.classList.remove("light");
  delete (window as { synDesktop?: unknown }).synDesktop;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const button = (label: string) => find(`[aria-label="${label}"]`)!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const desktop = (platform: string, extra: object = {}) => {
  (window as { synDesktop?: unknown }).synDesktop = { platform, ...extra };
};

async function renderSidebar(props: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const calls = { setView: vi.fn(), onNewChat: vi.fn(), openSearch: vi.fn(), toggleTheme: vi.fn(), openDialog: vi.fn() };
  function Host() {
    const [botOpen, setBotOpen] = useState(false);
    return h(Sidebar, { view: "chat", theme: "dark", botOpen, toggleBot: () => setBotOpen(v => !v), ...calls, ...props });
  }
  await act(async () => root.render(h(Host)));
  return calls;
}

it("the sidebar top stack holds New Chat and Collapse while Workspaces holds New Project and IconRail shows 待办", async () => {
  const calls = await renderSidebar();
  const rail = find('[data-testid="icon-rail"]')!;
  expect(rail).toBeTruthy();
  const topBar = find('[data-testid="sidebar-top-bar"]')!;
  expect(topBar).toBeTruthy();
  expect(topBar.textContent).not.toContain("Syn");
  const topBarLabels = [...topBar.querySelectorAll("button")].map(b => b.getAttribute("aria-label"));
  expect(topBarLabels).toEqual(["新建对话", "收起侧栏"]);
  expect(find('[data-testid="sidebar-workspaces-section"] [data-testid="sidebar-action-new-project"]')).toBeTruthy();
  expect(find('[aria-label="全局搜索"]')).toBeNull();
  for (const b of topBar.querySelectorAll("button")) expect(b.closest(".app-no-drag")).toBeTruthy();
  await click(button("新建对话")); expect(calls.onNewChat).toHaveBeenCalled();
  await click(button("新建项目")); expect(calls.openDialog).toHaveBeenCalledWith("project");
  await click(button("待办")); expect(calls.setView).toHaveBeenCalledWith("todo");
  expect(document.querySelectorAll('[aria-label="新建对话"]')).toHaveLength(1);
});

it("renders compact macOS traffic lights in IconRail only on macOS without a blank top spacer", async () => {
  await renderSidebar();
  const topBar = () => find('[data-testid="sidebar-top-bar"]')!;
  expect(find('[data-testid="mac-traffic-lights"]')).toBeNull();
  expect(topBar().className).not.toContain("pt-10");
  expect(topBar().className).not.toContain("pl-7");
  act(() => root.unmount());
  desktop("darwin");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await renderSidebar();
  expect(find('[data-testid="icon-rail"] [data-testid="mac-traffic-lights"]')).toBeTruthy();
  expect(topBar().className).not.toContain("pt-10");
  expect(topBar().className).not.toContain("pl-7");
});

it("all 9 streamlined pages stay permanently visible in IconRail without a 更多 tray", async () => {
  const { setView } = await renderSidebar();
  expect(find("#workbench-more-nav")).toBeNull();
  expect(find('[aria-label="更多"]')).toBeNull();
  const nav = find('nav[aria-label="页面导航"]')!;
  const labels = [...nav.querySelectorAll("button")].map(b => b.getAttribute("aria-label"));
  expect(labels).toEqual(["对话", "助手", "定时", "用量", "归档", "待办", "资源", "知识", "设备与自动化"]);
  expect(button("设置")).toBeTruthy();
  await click(button("资源"));
  expect(setView).toHaveBeenCalledWith("capabilities");
});

it("the permission menu always has exactly 每步都问 / 自动 / 完全访问 and highlights the effective mode", async () => {
  expect(Object.values(permissionLabels)).toEqual(["每步都问", "自动", "完全访问"]);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 180, 28));
  const change = vi.fn();
  await act(async () => root.render(h(PermissionPicker, { value: null, inherited: "auto", change })));
  const picker = button("对话权限模式");
  expect(picker.textContent).toContain("自动");
  expect(picker.textContent).not.toMatch(/跟随默认|继承全局/);
  await click(picker);
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options).toHaveLength(3);
  expect(options.find(o => o.textContent?.includes("自动"))!.getAttribute("aria-selected")).toBe("true");
  await click(options.find(o => o.textContent?.includes("完全访问"))!);
  expect(change).toHaveBeenCalledWith("bypass");
  await act(async () => root.render(h(PermissionPicker, { project: true, value: undefined, change })));
  expect(button("默认权限模式").textContent).toContain("每步都问");
});

it("page headers are drag bars whose buttons stay clickable, and reserve the Windows window buttons only when right-most", async () => {
  const render = (open: boolean) => act(async () => root.render(h(RightPanelContext.Provider, { value: { open, toggle: vi.fn() } },
    h(PageHeader, { title: "总览", right: h("button", { type: "button" }, "刷新") }))));
  await render(false);
  const header = () => find(".app-drag")!;
  expect(header().className).not.toContain("pr-[138px]");
  expect(header().querySelector("button")!.closest(".app-no-drag")).toBeTruthy();
  desktop("win32");
  await render(false);
  expect(header().className).toContain("pr-[138px]");
  await render(true);
  expect(header().className).not.toContain("pr-[138px]");
});

it("tells the desktop shell which theme the title bar should follow", async () => {
  const setTitleBarTheme = vi.fn();
  desktop("win32", { setTitleBarTheme, onNotificationClick: () => () => {} });
  store.useWorkbench.setState({ nodes: {} });
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  vi.spyOn(window, "matchMedia").mockReturnValue(Object.assign(new EventTarget(), { matches: false }) as unknown as MediaQueryList);
  const { App } = await import("../src/renderer/App");
  await act(async () => root.render(h(App)));
  expect(setTitleBarTheme).toHaveBeenLastCalledWith(false);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true })); });
  const themeOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes("切换深色 / 浅色主题"))!;
  expect(themeOpt).toBeTruthy();
  await click(themeOpt);
  expect(setTitleBarTheme).toHaveBeenLastCalledWith(true);
});

it("运维 background modules and job kinds are shown by plain Chinese names, never raw ids", async () => {
  const { moduleNames, jobNames } = await import("../src/renderer/features/ops/ModulesJobsPanel");
  for (const id of ["core", "governance", "machines", "memory", "workflows", "conversations", "terminal", "automation", "toolbox", "gateway", "notifications", "settingsMcp", "jobs"])
    expect(moduleNames[id]).toMatch(/[一-龥]/);
  for (const kind of ["renewals.sync", "ops.alerts", "ops.certs.sync", "schedule.run", "overview.refresh"]) expect(jobNames[kind]).toMatch(/[一-龥]/);
  const { missedJobNames } = await import("../src/renderer/features/ops/FleetScanStatus");
  expect(new Set(Object.values(missedJobNames)).size).toBe(Object.keys(missedJobNames).length);
});

it("macOS places compact traffic lights in IconRail and keeps ThreadListPane top bar clean without a Syn wordmark", async () => {
  desktop("darwin");
  await renderSidebar();
  const rail = find('[data-testid="icon-rail"]')!;
  const topBar = find('[data-testid="sidebar-top-bar"]')!;
  expect(rail.textContent).not.toContain("Syn");
  expect(topBar.textContent).not.toContain("Syn");
  expect(rail.querySelector('[data-testid="mac-traffic-lights"]')).toBeTruthy();
  expect([...topBar.querySelectorAll("button")].map(b => b.getAttribute("aria-label"))).toEqual(["新建对话", "收起侧栏"]);
  expect(find('[data-testid="sidebar-action-new-project"]')?.getAttribute("aria-label")).toBe("新建项目");
});
