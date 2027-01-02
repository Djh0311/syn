// @vitest-environment happy-dom
// Round 2 UX: bots switch models with the shared dropdown, the 总控助理 panel reuses the main chat UI,
// workflows only ride along when 「本轮带入工作流」 is on, and the bot pages drop their wordy explanations.
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { KernelSnapshot, type TranscriptItem, type WorkflowItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { App } from "../src/renderer/App";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { BotDraftChatView, ChatView } from "../src/renderer/features/chat/ChatView";
import { WorkflowPicker } from "../src/renderer/widgets/ChatCore/WorkflowPicker";
import { ensureTestStorage } from "./testStorage";

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const entry = { id: "agent", label: "Agent", command: "mock", installed: true,
  models: [{ modelId: "m1", name: "Model One" }, { modelId: "m2", name: "Model Two" }],
  capabilities: { mcp: true, loadSession: true, cancel: true } };
const bot = (botId: string, name: string, mode: "persistent" | "oneshot" = "persistent") => ({
  botId, name, entryId: "agent", modelId: "m1", mode, recipeFile: "recipes/" + botId + ".md", allowedCommands: [],
  maxNativeCompacts: 2, nativeCompactCount: 1, compactTriggerRatio: 0.6, postCompactRolloverRatio: 0.58, fallbackRolloverRatio: 0.65,
  activeThreadId: "bt", status: "idle" as const, createdAt: at, updatedAt: at });
const job = { scheduleId: "s", name: "每日检查", projectId: "p", entryId: "agent", cron: "0 8 * * *", prompt: "x",
  autoArchiveOnSuccess: true, enabled: true, createdAt: at, updatedAt: at };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" },
  settings: { defaultAgent: "agent", defaultModel: "m1" }, entries: [entry],
  projects: [{ projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", ...times }],
  threads: [
    { threadId: "t", title: "对话", projectId: "p", entryId: "agent", status: "idle", archived: false, ...times },
    { threadId: "bt", title: "总控助理", projectId: "p", entryId: "agent", botId: "b1", status: "idle", archived: false, ...times },
  ],
  bots: [bot("b1", "总控助理"), bot("b2", "巡检", "oneshot")], schedules: [job],
  pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true }, status: "online", snapshot };
const initial = store.useWorkbench.getState();
let root: Root;
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 500, 180, 28));
  vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
  vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
  store.useWorkbench.setState({ ...initial, nodes: { n: node }, selected: { nodeId: "n", threadId: "t" } }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  store.useWorkbench.setState(initial, true);
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (el: ReactNode) => act(async () => root.render(el));
const click = (el?: Element | null) => { expect(el).toBeTruthy(); return act(async () => (el as HTMLElement).click()); };
const type = (el: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const press = (el: Element, init: KeyboardEventInit) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })); });

it("bot draft view switches models with the shared dropdown instead of a row of chips, saving at once", async () => {
  const update = vi.spyOn(store, "updateBot").mockResolvedValue(undefined as never);
  const success = vi.spyOn(toast, "success");
  await render(h(BotDraftChatView, { draft: { nodeId: "n", botId: "b1", text: "" }, openBots: vi.fn() }));
  const trigger = document.querySelector('[data-testid="unified-model-picker-trigger"]')!;
  expect(trigger.textContent).toContain("Model One");
  await click(trigger);
  await click([...document.querySelectorAll('[role="option"]')].find(o => o.textContent?.includes("Model Two")));
  expect(update).toHaveBeenCalledWith("n", "b1", { entryId: "agent", modelId: "m2" });
  expect(success).toHaveBeenCalledWith(expect.stringContaining("Model Two"), expect.anything());
  expect(document.querySelector('[data-testid="unified-model-picker-trigger"]')!.textContent).toContain("Model Two");
});

it("the bot and schedule sidebars drop their long explanations", async () => {
  await render(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }));
  const text = document.body.textContent!;
  for (const wordy of ["每次从零开始", "不记得上一次", "不用你管", "快满时会先自动整理", "自动开一条对话执行", "定时任务与自动回复的机器人"])
    expect(text).not.toContain(wordy);
  expect(text).toContain("助手");
  expect(text).toContain("讨论组");
  expect(text).toContain("总控助理");

  await render(h(ScheduleSidebarPane, { mac: false, onSelectSchedule: vi.fn() }));
  const schedText = document.body.textContent!;
  for (const wordy of ["每次从零开始", "不记得上一次", "不用你管", "快满时会先自动整理", "自动开一条对话执行", "定时任务与自动回复的机器人"])
    expect(schedText).not.toContain(wordy);
  expect(schedText).toContain("新建定时任务");
  expect(schedText).toContain("每日检查");
});

it("the assistant panel uses the main chat's transcript and composer, hides thinking, and sends only on a plain Enter", async () => {
  const submit = vi.spyOn(store, "submitBotMessage").mockResolvedValue({} as never);
  const items: TranscriptItem[] = [
    { type: "user", threadId: "bt", itemId: "u", text: "今天进度？", createdAt: at },
    { type: "thought", threadId: "bt", itemId: "th", text: "冗长的内部思考", createdAt: at },
    { type: "assistant", threadId: "bt", itemId: "a", text: "<think>草稿推理</think>一切正常", status: "completed", createdAt: at },
  ] as never;
  store.useWorkbench.setState({ botItemsByThread: { "n:bt": items } });
  await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
  const panel = document.querySelector('[aria-label="机器人常驻面板"]')!;
  expect(panel.querySelector('[data-chat-role="user"]')?.textContent).toContain("今天进度？");
  expect(panel.querySelector('[data-chat-role="assistant"]')?.textContent).toContain("一切正常");
  expect(panel.textContent).not.toContain("冗长的内部思考");
  expect(panel.textContent).not.toContain("草稿推理");
  expect(panel.querySelector('[data-chat-composer] [data-testid="unified-model-picker-trigger"]')).toBeTruthy();
  const field = panel.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea[aria-label="给机器人发消息"]')!;
  await type(field, "第一行");
  await press(field, { shiftKey: true });
  await press(field, { isComposing: true });
  expect(submit).not.toHaveBeenCalled();
  await press(field, {});
  expect(submit).toHaveBeenCalledWith("n", "b1", expect.objectContaining({ text: "第一行" }));
});

it("the main chat renders through the same composer with the same keys", async () => {
  const send = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
  await render(h(ChatView, { node, thread: snapshot.threads[0], drawer: false, toggleDrawer: vi.fn() }));
  const composer = document.querySelector("[data-chat-composer]")!;
  expect(composer.querySelector('[data-testid="composer-toolbar"]')).toBeTruthy();
  const field = composer.querySelector("textarea")!;
  await type(field, "你好");
  await press(field, { shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  await press(field, {});
  expect(send).toHaveBeenCalledWith("n", "t", "你好", "agent", undefined);
});

it("the assistant panel uses a compact toolbar while the outer right panel owns the single Windows drag header", async () => {
  vi.stubGlobal("synDesktop", { platform: "win32" });
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  localStorage.setItem("syn-right-panel", "true");
  await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
  const toolbar = document.querySelector('[aria-label="机器人常驻面板"] [data-testid="bot-shortcut-toolbar"]')!;
  expect(toolbar).toBeTruthy();
  expect(toolbar.className).toContain("h-9");
  expect(toolbar.className).not.toContain("app-drag");
  expect(toolbar.className).not.toContain("pr-[138px]");
  await render(h(App));
  const workPanel = document.querySelector("#work-panel")!;
  expect(workPanel).toBeTruthy();
  expect(workPanel.className).toContain("app-drag");
  expect(workPanel.className).toContain("pt-10");
  const floatingCard = workPanel.querySelector('[data-testid="floating-action-card"]')!;
  expect(floatingCard).toBeTruthy();
  for (const b of floatingCard.querySelectorAll("button")) expect(b.closest(".app-no-drag")).toBeTruthy();
  expect(workPanel.querySelector('[data-testid="right-panel-body"]')).toBeTruthy();
});

it("workflows ride along only once 「本轮带入工作流」 is on; switching it off clears this turn's picks", async () => {
  const items: WorkflowItem[] = [{ id: "w1", title: "编码", summary: "写代码", source: "user" } as never, { id: "w2", title: "复核", summary: "检查", source: "user" } as never];
  const change = vi.fn();
  function Picker({ ids }: { ids: string[] }) { return h(WorkflowPicker, { items, ids, change, manage: vi.fn() }); }
  await render(h(Picker, { ids: [] }));
  await click(document.querySelector('[role="combobox"][aria-label="工作流"]'));
  const carry = () => document.querySelector<HTMLButtonElement>('[data-testid="workflow-carry-switch"] [role="switch"]')!;
  expect(carry().getAttribute("aria-checked")).toBe("false");
  const option = (title: string) => [...document.querySelectorAll('[role="option"]')].find(o => o.textContent?.startsWith(title))!;
  expect(option("编码").getAttribute("aria-disabled")).toBe("true");
  await click(option("编码"));
  expect(change).not.toHaveBeenCalled();
  await click(carry());
  expect(carry().getAttribute("aria-checked")).toBe("true");
  await click(option("编码"));
  expect(change).toHaveBeenLastCalledWith(["w1"]);
  await render(h(Picker, { ids: ["w1", "w2"] }));
  await click(carry());
  expect(change).toHaveBeenLastCalledWith([]);
  await render(h(Picker, { ids: [] }));
  expect(carry().getAttribute("aria-checked")).toBe("false");
});

it("只开卡片、切换面板和折叠重开共用唯一把手，窄窗不改宽窗偏好", async () => {
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem("syn-work-panel-width", "456");
  localStorage.setItem("syn-sidebar-width", "400");
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function(this: HTMLElement) {
    if (this.id === "work-panel" || this.id === "workbench-sidebar") {
      return new DOMRect(0, 0, Number.parseFloat(this.style.width), 720);
    }
    return new DOMRect(0, 0, 0, 0);
  });
  await render(h(App));
  const panel = document.querySelector<HTMLElement>("#work-panel")!;
  const sidebar = document.querySelector<HTMLElement>("#workbench-sidebar")!;
  const handles = () => panel.querySelectorAll('[role="separator"]');
  const width = (e: HTMLElement) => Number.parseFloat(e.style.width);
  expect(handles()).toHaveLength(1);
  expect(width(panel)).toBe(456);
  const resize = async (vw: number) => {
    vi.stubGlobal("innerWidth", vw);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
  };
  await resize(960);
  expect(960 - 56 - width(panel) - width(sidebar)).toBeGreaterThanOrEqual(320);
  expect(width(sidebar)).toBeGreaterThanOrEqual(232);
  expect(width(panel)).toBeGreaterThanOrEqual(280);
  expect(handles()[0].getAttribute("aria-valuenow")).toBe(String(width(panel)));
  await resize(1440);
  expect(width(panel)).toBe(456);
  expect(width(sidebar)).toBe(400);
  const handle = handles()[0];
  const drag = (type: string, x: number) => act(async () => {
    handle.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 11, clientX: x }));
  });
  await drag("pointerdown", 984);
  await drag("pointermove", 1034);
  await drag("pointerup", 1044);
  expect(width(panel)).toBe(396);
  expect(localStorage.getItem("syn-work-panel-width")).toBe("396");
  await drag("pointerdown", 1044);
  await drag("pointermove", 1054);
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  await drag("pointermove", 1100);
  expect(width(panel)).toBe(386);
  await drag("pointerdown", 1054);
  await drag("pointercancel", 1054);
  await drag("pointermove", 1190);
  expect(width(panel)).toBe(386);
  await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowLeft",bubbles:true})); });
  expect(localStorage.getItem("syn-work-panel-width")).toBe("394");
  await click(panel.querySelector('[data-testid="top-right-mode-experts"]'));
  expect(handles()).toHaveLength(1);
  expect(width(panel)).toBe(394);
  await click(panel.querySelector('[aria-label="收起右侧栏"]'));
  expect(handles()).toHaveLength(1);
  await click(panel.querySelector('[data-testid="floating-card-collapse-btn"]'));
  expect(handles()).toHaveLength(0);
  expect(panel.hidden).toBe(true);
  await click(document.querySelector('[data-floating-state="collapsed"]'));
  expect(width(panel)).toBe(394);
  expect(handles()).toHaveLength(1);
  await resize(960);
  const left = width(sidebar);
  const before = width(panel);
  await act(async () => { handles()[0].dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight",bubbles:true})); });
  expect(width(panel)).toBe(before - 8);
  expect(width(sidebar)).toBe(left);
});

it("旧浮标位置只在可用消息区域内恢复，不遮挡吸顶消息、刻度和输入框", async () => {
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 820);
  localStorage.setItem("syn-ui:floating-card-collapsed", "true");
  localStorage.setItem("syn-ui:floating-pill-pos", '{"x":1900,"y":7}');
  let contentRight = 1280;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function(this: HTMLElement) {
    if (this.matches('[data-floating-state="collapsed"]')) return new DOMRect(+parseFloat(this.style.left) || 0, +parseFloat(this.style.top) || 0, 84, 32);
    if (this.matches('[data-testid="chat-transcript-content"]')) return new DOMRect(420, -1500, contentRight - 420, 2180);
    if (this.matches('[data-chat-scroll]')) return new DOMRect(312, 55, 1128, 625);
    if (this.matches('[data-testid="chat-shell"]')) return new DOMRect(312, 0, 1128, 820);
    if (this.matches('[data-testid="sticky-prompt"]')) return new DOMRect(312, 55, 1128, 38);
    if (this.matches('[data-testid="chat-composer-dock"]')) return new DOMRect(312, 680, 1128, 140);
    return new DOMRect(0, 0, 0, 0);
  });
  await render(h(App));
  const pill = document.querySelector<HTMLButtonElement>('[data-floating-state="collapsed"]')!;
  const scroll = document.querySelector('[data-chat-scroll]')!;
  await act(async () => {
    const sticky = document.createElement("button");
    sticky.dataset.testid = "sticky-prompt";
    scroll.parentElement!.appendChild(sticky);
    window.dispatchEvent(new Event("resize"));
  });
  const top = () => Number.parseFloat(pill.style.top);
  const right = () => Number.parseFloat(pill.style.left) + 84;
  expect(top()).toBeGreaterThan(93);
  expect(right()).toBeLessThanOrEqual(contentRight);
  expect(right()).toBeGreaterThan(contentRight - 56);
  contentRight = 1000;
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(right()).toBeLessThanOrEqual(contentRight);
  const pointer = (type: string, clientX: number, clientY: number) => act(async () => {
    pill.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true, button: 0, clientX, clientY }));
  });
  await pointer("pointerdown", 950, 115);
  await pointer("pointermove", 5, 1200);
  await pointer("pointerup", 5, 1200);
  await click(pill);
  expect(pill.isConnected).toBe(true);
  expect(top() + 32).toBeLessThan(680);
  expect(top()).toBeGreaterThan(590);
  expect(right() - 84).toBeGreaterThanOrEqual(420);
  await pointer("pointerdown", 445, 645);
  await pointer("pointerup", 445, 645);
  await click(pill);
  expect(document.querySelector("#work-panel")!.hasAttribute("hidden")).toBe(false);
});

it("极窄小屏左右两栏默认折叠优先保留中间对话区，可手动展开且不改宽屏偏好", async () => {
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  vi.stubGlobal("innerWidth", 1440);
  localStorage.setItem("syn-sidebar-collapsed", "false");
  localStorage.setItem("syn-ui:floating-card-collapsed", "false");
  localStorage.setItem("syn-right-panel", "true");
  await render(h(App));
  const sidebar = () => document.querySelector<HTMLElement>("#workbench-sidebar")!;
  const panel = () => document.querySelector<HTMLElement>("#work-panel")!;
  const pill = () => document.querySelector<HTMLButtonElement>('[data-floating-state="collapsed"]');
  const expandSidebarBtn = () => document.querySelector<HTMLButtonElement>('[aria-label="展开侧栏"]');
  const resize = async (vw: number) => {
    vi.stubGlobal("innerWidth", vw);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
  };

  // Wide & standard narrow (960px) keep both panes expanded
  expect(sidebar().hidden).toBe(false);
  expect(panel().hidden).toBe(false);
  await resize(960);
  expect(sidebar().hidden).toBe(false);
  expect(panel().hidden).toBe(false);

  // Ultra-narrow (640px, e.g. 960px at 150% zoom) auto-collapses both panes
  await resize(640);
  expect(sidebar().hidden).toBe(true);
  expect(panel().hidden).toBe(true);
  expect(pill()).not.toBeNull();
  // Wide-screen preferences are not overwritten
  expect(localStorage.getItem("syn-sidebar-collapsed")).toBe("false");
  expect(localStorage.getItem("syn-ui:floating-card-collapsed")).toBe("false");
  expect(localStorage.getItem("syn-right-panel")).toBe("true");

  // Manual expand still works in ultra-narrow mode (both left sidebar and right dock)
  await click(expandSidebarBtn());
  expect(sidebar().hidden).toBe(false);
  expect(localStorage.getItem("syn-sidebar-collapsed")).toBe("false");
  await click(pill());
  expect(panel().hidden).toBe(false);
  expect(localStorage.getItem("syn-ui:floating-card-collapsed")).toBe("false");

  // Manual collapse back in ultra-narrow mode
  await click(panel().querySelector('[data-testid="floating-card-collapse-btn"]'));
  expect(panel().hidden).toBe(true);
  expect(localStorage.getItem("syn-ui:floating-card-collapsed")).toBe("false");
  expect(localStorage.getItem("syn-right-panel")).toBe("true");

  // Widening back restores original wide-screen layout
  await resize(1440);
  expect(sidebar().hidden).toBe(false);
  expect(panel().hidden).toBe(false);
  expect(pill()).toBeNull();

  // Re-entering ultra-narrow defaults both panes collapsed again
  await resize(768);
  expect(sidebar().hidden).toBe(true);
  expect(panel().hidden).toBe(true);
  expect(pill()).not.toBeNull();
});
