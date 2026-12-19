// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KernelSnapshot, type GavelTicket } from "../src/shared/protocol";
import { Sidebar, viewNames } from "../src/renderer/widgets/AppShell/Sidebar";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { GavelCard } from "../src/renderer/widgets/GavelModal";
import { useConfirm, Btn } from "../src/renderer/ui";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "测试机", osKind: "linux" },
  entries: [], projects: [{ projectId: "p", machineId: "n", name: "项目甲", cwd: "/tmp", ...times }],
  threads: [
    { threadId: "t0", title: "进行中", projectId: "p", entryId: "agent", status: "idle", archived: false, ...times },
    { threadId: "t1", title: "旧对话", projectId: "p", entryId: "agent", status: "idle", archived: true, ...times },
  ],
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
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const button = (label: string) => find(`[aria-label="${label}"]`)!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());

async function renderSidebar(props: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const setView = vi.fn();
  function Host() {
    const [botOpen, setBotOpen] = useState(false);
    return h(Sidebar, { view: "chat", setView, theme: "dark", toggleTheme: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn(),
      botOpen, toggleBot: () => setBotOpen(v => !v), ...props });
  }
  await act(async () => root.render(h(Host)));
  return { setView };
}

it("all secondary pages are directly reachable in the sidebar nav without a 更多 tray", async () => {
  const { setView } = await renderSidebar();
  expect(find("#workbench-more-nav")).toBeNull();
  expect(find('[aria-label="更多"]')).toBeNull();
  await click(button(viewNames.ops));
  expect(setView).toHaveBeenCalledWith("ops");
  await act(async () => root.render(h(Sidebar, { view: "ops", setView, theme: "dark", toggleTheme: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn(), botOpen: false, toggleBot: vi.fn() })));
  expect(button(viewNames.ops).getAttribute("aria-current")).toBe("page");
});

it("uses one name per page and no legacy split names", async () => {
  await renderSidebar();
  const text = document.body.innerText ?? document.body.textContent ?? "";
  for (const legacy of ["工作总览", "模型与用量", "治理中心", "安全记录", "机器与服务", "已收尾", "配对", "总览", "能力中心", "安全中心"]) expect(text).not.toContain(legacy);
  for (const name of ["对话", "助手", "用量", "归档", "待办", "资源", "知识", "设备与自动化", "设置"]) expect(button(name)).toBeTruthy();
});

it("the left rail opens the usage page directly while live quota card lives in the right column", async () => {
  const { setView } = await renderSidebar();
  expect(document.querySelector('[data-testid="sidebar-quota-persistent-card"]')).toBeNull();
  const usageBtn = button("用量");
  expect(usageBtn).toBeTruthy();
  await click(usageBtn);
  expect(setView).toHaveBeenCalledWith("usage");
});

it("remembers the collapsed thread list pane while keeping IconRail and alerts visible", async () => {
  await renderSidebar();
  await click(button("收起侧栏"));
  expect(localStorage.getItem("syn-sidebar-collapsed")).toBe("true");
  act(() => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await renderSidebar();
  expect(button("展开侧栏")).toBeTruthy();
  expect(find("#workbench-sidebar")?.hidden).toBe(true);
  expect(find('[data-testid="icon-rail"]')).toBeTruthy();
});

it("archived conversations can be moved back from 已归档 page, and a single machine never shows its name per project", async () => {
  const update = vi.spyOn(store, "updateThread").mockResolvedValue(undefined as never);
  await renderSidebar();
  expect(document.body.textContent).not.toContain("本机");
  const { ArchivedView } = await import("../src/renderer/features/archived/ArchivedView");
  await act(async () => root.render(h(ArchivedView, { openThread: vi.fn() })));
  expect(document.body.textContent).toContain("旧对话");
  const restoreBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("恢复"))!;
  expect(restoreBtn).toBeTruthy();
  await click(restoreBtn);
  expect(update).toHaveBeenCalledWith("n", "t1", { archived: false });
});

it("only shows the machine banner when a machine needs attention", async () => {
  await renderSidebar();
  expect(document.body.textContent).not.toContain("重连中");
  act(() => store.useWorkbench.setState({ nodes: { n: { ...node, status: "reconnecting" } } }));
  expect(document.body.textContent).toContain("本机 重连中");
});

it("the command palette jumps to pages and runs common actions without typing", async () => {
  const setView = vi.fn(), close = vi.fn(), toggleTheme = vi.fn();
  await act(async () => root.render(h(CommandPalette, { close, openThread: vi.fn(), newChat: vi.fn(), setView, toggleTheme })));
  const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options().some(o => o.textContent?.includes("新建对话"))).toBe(true);
  await click(options().find(o => o.textContent?.startsWith("用量"))!);
  expect(setView).toHaveBeenCalledWith("usage");
  expect(close).toHaveBeenCalled();
});

it("confirmation cards speak plain language and hide internal identifiers", async () => {
  const ticket: GavelTicket = { id: "x", capabilityId: "delete_trash_item", category: "destructive_delete", caller: "desktop",
    argsDigest: "d", summary: "delete_trash_item", argsPreview: "{}", createdAt: Date.now(), expiresAt: Date.now() + 60000, status: "pending" };
  await act(async () => root.render(h(GavelCard, { nodeId: "n", label: "本机", ticket, now: Date.now() })));
  const text = document.body.textContent ?? "";
  expect(text).toContain("永久删除回收站里的内容");
  expect(text).toContain("无法从回收站找回");
  expect(text).toContain("由你（桌面端）发起");
  expect(text).not.toContain("delete_trash_item");
  expect(text).not.toContain("调用方");
  expect(find('[data-testid="gavel-plain-consequence"]')?.textContent).toContain("无法从回收站找回");
  expect(find("details")).toBeNull();
});

it("useConfirm resolves false on cancel and true on confirm", async () => {
  const results: boolean[] = [];
  function Host() {
    const [ui, confirm] = useConfirm();
    return h("div", null, ui, h(Btn, { children: "开始", onClick: () => { void confirm({ title: "删除工具", consequence: "删除后不能恢复", confirmLabel: "删除" }).then(r => { results.push(r); }); } }));
  }
  await act(async () => root.render(h(Host)));
  const start = () => [...document.querySelectorAll("button")].find(b => b.textContent === "开始")!;
  const byText = (t: string) => [...document.querySelectorAll("button")].find(b => b.textContent === t)!;
  await click(start());
  expect(document.body.textContent).toContain("删除后不能恢复");
  await click(byText("取消"));
  await click(start());
  await click(byText("删除"));
  await act(async () => {});
  expect(results).toEqual([false, true]);
  expect(find('[role="dialog"]')).toBeNull();
});
