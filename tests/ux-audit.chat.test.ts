// @vitest-environment happy-dom
// UX audit (chat workspace): actions respond, a second press takes them back, and anything that loses work asks first.
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { WorktreeBar } from "../src/renderer/widgets/ChatCore/WorktreeBar";
import { TerminalPane } from "../src/renderer/widgets/AppShell/TerminalPane";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { WorkflowPicker } from "../src/renderer/widgets/ChatCore/WorkflowPicker";
import { reconcileTerminals } from "../src/renderer/store/terminalCache";
import { ensureTestStorage } from "./testStorage";

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {}; cols = 80; rows = 24;
    open = vi.fn(); attachCustomKeyEventHandler = vi.fn(); select = vi.fn(); focus = vi.fn();
    scrollToLine = vi.fn(); clearSelection = vi.fn(); onWriteParsed = () => ({ dispose: vi.fn() });
    buffer = { active: { length: 0, getLine: () => undefined } };
    registerLinkProvider = vi.fn(); loadAddon = vi.fn(); onData = () => ({ dispose: vi.fn() });
    dispose = vi.fn(); write = vi.fn(); refresh = vi.fn(); clear = vi.fn();
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = vi.fn(); } }));

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const entry = { id: "agent", label: "Agent", command: "mock", installed: true, models: [{ modelId: "model", name: "Model" }],
  capabilities: { mcp: true, loadSession: true, cancel: true } };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" },
  settings: { defaultAgent: "agent", defaultModel: "model" }, entries: [entry],
  projects: [{ projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", ...times }],
  threads: [{ threadId: "t", title: "对话", projectId: "p", entryId: "agent", status: "idle", archived: false, ...times }],
  pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true }, status: "online", snapshot };
const withFiles = { ...snapshot, touchedFilesByThread: { t: [{ relPath: "src/a.ts", action: "modified" as const, threadId: "t", updatedAt: at }] } };
const initial = store.useWorkbench.getState();
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({ ...initial, nodes: { n: node }, selected: { nodeId: "n", threadId: "t" } }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  reconcileTerminals("n", new Set());
  document.body.replaceChildren();
  store.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (el: ReturnType<typeof h>) => act(async () => root.render(el));
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);
const click = (el?: Element | null) => act(async () => (el as HTMLElement).click());
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
const chat = (snap = snapshot, thread = snapshot.threads[0]) =>
  render(h(ChatView, { node: { ...node, snapshot: snap }, thread, drawer: false, toggleDrawer: vi.fn() }));

it("puts the caret in the composer when a conversation opens", async () => {
  await chat();
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
});

it("keeps the composer decluttered without the extra touched-files attach button even when files changed", async () => {
  await chat();
  expect(byLabel("引用本轮改动的文件")).toBeNull();
  await chat(withFiles);
  expect(byLabel("引用本轮改动的文件")).toBeNull();
  expect(document.querySelector('[role="menu"][aria-label="本轮改动的文件"]')).toBeNull();
});

it("shows an archived conversation as 已归档 and lets you take the archive back", async () => {
  const update = vi.spyOn(store, "updateThread").mockResolvedValue(undefined as never);
  await chat(snapshot, { ...snapshot.threads[0], archived: true });
  expect(document.body.textContent).toContain("已归档");
  expect(document.body.textContent).not.toContain("已收尾");
  await click(byLabel("取消归档"));
  expect(update).toHaveBeenCalledWith("n", "t", { archived: false });
});

it("keeps the stop button usable on a conversation that was already running when opened", async () => {
  await chat(snapshot, { ...snapshot.threads[0], status: "running" });
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="停止"]')?.disabled).toBe(false);
});

it("asks before discarding a work copy and does nothing when you back out", async () => {
  const meta = { path: "/tmp/w", branch: "syn/wt", baseCommit: "c", baseBranch: "main", createdAt: at, status: "active" as const };
  const api = {
    getThreadWorktree: vi.fn().mockResolvedValue({ ...meta, exists: true, dirtyFiles: ["a", "b"], aheadCount: 0,
      hasUnmergedChanges: true, conflictInProgress: false, conflictFiles: [] }),
    discardThreadWorktree: vi.fn(),
  };
  vi.spyOn(store, "governanceClient").mockReturnValue(api as unknown as ReturnType<typeof store.governanceClient>);
  await render(h(WorktreeBar, { nodeId: "n", threadId: "t", meta, status: "idle", offline: false }));
  expect(button("刷新")).toBeUndefined();
  await click(button("丢弃副本"));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(api.discardThreadWorktree).toHaveBeenCalledWith("t");
  // Coming back to the window re-checks the copy by itself.
  const before = api.getThreadWorktree.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(api.getThreadWorktree.mock.calls.length).toBe(before + 1);
});

it("asks before closing a running terminal, and toggles search with the same button", async () => {
  const terminal = { terminalId: "x", projectId: "p", shell: "bash", cwd: "/tmp/p", title: "shell", cols: 80, rows: 24,
    status: "running" as const, createdAt: at, lastActivityAt: at };
  vi.spyOn(store, "readTerminalOutput").mockResolvedValue({ terminal, output: "", totalBytes: 0, truncated: false });
  const remove = vi.spyOn(store, "deleteTerminal").mockResolvedValue(undefined as never);
  await render(h(TerminalPane, { node: { ...node, snapshot: { ...snapshot, terminals: [terminal] } }, projectId: "p" }));
  await click(byLabel("关闭终端"));
  expect(remove).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("正在运行的命令会被结束");
  await click(button("关闭终端"));
  expect(remove).toHaveBeenCalledWith("n", "x");
  await click(byLabel("在终端输出里搜索"));
  expect(document.querySelector('[aria-label="终端内搜索"]')).not.toBeNull();
  await click(byLabel("关闭搜索"));
  expect(document.querySelector('[aria-label="终端内搜索"]')).toBeNull();
});

it("creates the first terminal for you when the drawer opens empty", async () => {
  const terminal = { terminalId: "new", projectId: "p", shell: "bash", cwd: "/tmp/p", title: "shell", cols: 80, rows: 24,
    status: "running" as const, createdAt: at, lastActivityAt: at };
  const create = vi.spyOn(store, "createTerminal").mockResolvedValue(terminal);
  await render(h(TerminalPane, { node: { ...node, snapshot: { ...snapshot, terminals: [] } }, projectId: "p", threadId: "t" }));
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith("n", { projectId: "p", threadId: "t" });
});

it("defaults to 项目文件 tree and lists changed files only once under 本轮改动", async () => {
  vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ dir: "", entries: [{ name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 42 }] });
  await render(h(FileDrawer, { node: { ...node, snapshot: withFiles }, thread: snapshot.threads[0] }));
  expect(button("项目文件")).toBeTruthy();
  expect(button("本轮改动 1")).toBeTruthy();
  expect(document.body.textContent).toContain("README.md");
  await click(button("本轮改动 1"));
  expect(document.body.textContent?.match(/src\/a\.ts/g)).toHaveLength(1);
  await click(button("项目文件"));
  expect(document.body.textContent).not.toContain("src/a.ts");
});

it("keeps the composer toolbar quiet when there are no workflows yet", async () => {
  await render(h(WorkflowPicker, { items: [], ids: [], change: vi.fn(), manage: vi.fn() }));
  expect(document.querySelector('[aria-label="工作流"]')).toBeNull();
});

it("shows a failed turn's message once — in the card with 重试, not again as a banner", async () => {
  const message = "智能体没有正常运行，可能是没装好或登录已过期。检查后点「重试」即可。";
  store.useWorkbench.setState({ items: [
    { type: "user", threadId: "t", itemId: "u", text: "你好", createdAt: at },
    { type: "system_error", threadId: "t", itemId: "e", message, createdAt: at },
  ] as never });
  await chat(snapshot, { ...snapshot.threads[0], status: "error", errorMessage: message });
  expect(document.body.textContent?.split(message)).toHaveLength(2);
  expect(button("重试")).toBeTruthy();
});

it("旧记录指向已删除的接手人时不跳空页，接手人恢复后仍能进入", async () => {
  const worktree = { path: "/tmp/w", branch: "syn/wt", baseCommit: "c", baseBranch: "main", createdAt: at,
    status: "handed_off" as const, handedOffTo: "child" };
  const first = { ...snapshot.threads[0], worktree };
  const child = { ...snapshot.threads[0], threadId: "child" };
  const select = vi.spyOn(store, "selectThread").mockResolvedValue();
  const api = { getThreadWorktree: vi.fn().mockResolvedValue({ ...worktree, conflictFiles: [] }) };
  vi.spyOn(store, "governanceClient").mockReturnValue(api as unknown as ReturnType<typeof store.governanceClient>);
  await chat({ ...snapshot, threads: [first] }, first);
  expect(button("去子对话继续")).toBeUndefined();
  expect(document.body.textContent).toContain("找不到接手对话");
  await chat({ ...snapshot, threads: [first, child] }, first);
  await click(button("去子对话继续"));
  expect(select).toHaveBeenCalledWith("n", "child");
});
