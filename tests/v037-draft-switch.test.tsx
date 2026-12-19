// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { draftChatScopeKey, getComposerEntry, pushComposerFragment, useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { clearDraftAttachments, getDraftAttachments, writeDraftEntries } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { BotDraftChatView, ChatView } from "../src/renderer/features/chat/ChatView";
import { ensureTestStorage } from "./testStorage";

const initial = store.useWorkbench.getState();
const now = new Date().toISOString();
const times = { createdAt: now, updatedAt: now, lastActivityAt: now };
const agent = { entryId: "claude", modelId: "claude-sonnet" };
const snap = KernelSnapshot.parse({
  epoch: "drafts", seq: 1,
  machine: { machineId: "n", hostname: "n", displayName: "本机", osKind: "linux" },
  settings: { defaultAgent: agent.entryId, defaultModel: agent.modelId },
  entries: [{ id: "claude", label: "Claude", command: "claude", installed: true, automationAllowed: true,
    models: [{ modelId: agent.modelId, name: "Sonnet" }], capabilities: { mcp: false, loadSession: true, cancel: true } }],
  projects: [{ projectId: "p", machineId: "n", name: "业务项目", cwd: "/tmp/p", ...times }],
  threads: [{ threadId: "t", title: "主对话", projectId: "p", ...agent, status: "idle", archived: false, ...times },
    { threadId: "a", title: "常驻助手", projectId: "p", ...agent, originKind: "bot", botId: "a", status: "idle", archived: false, ...times }],
  bots: ["a", "b", "c"].map(botId => ({
    botId, name: "助手" + botId, ...agent, mode: botId === "a" ? "persistent" : "oneshot", activeThreadId: botId === "a" ? "a" : null,
    recipeFile: `recipes/${botId}.md`, allowedCommands: [], projectId: "p", supportsMessagePermission: true,
    maxNativeCompacts: 2, nativeCompactCount: 0, compactTriggerRatio: 0.85, postCompactRolloverRatio: 0.8,
    fallbackRolloverRatio: 0.85, status: "idle", ...times,
  })),
  schedules: [], pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = {
  config: { nodeId: "n", label: "本机", baseUrl: "http://127.0.0.1:1", token: "", isLocal: false },
  status: "online", snapshot: snap,
};
const selected = { nodeId: "n", threadId: "t" };
const draftFile = () => ({ kind: "file" as const, file: new File(["保留这段"], "回单.txt", { type: "text/plain" }) });
const state = store.useWorkbench.getState;
const input = () => document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
let root: Root;
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  useComposerEnhancements.setState({ entries: {} });
  clearDraftAttachments();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 320, 400));
  vi.spyOn(store, "bootstrap").mockResolvedValue();
  vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
  vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
  vi.spyOn(store, "governanceClient").mockReturnValue({ listMcpConnectionRecords: async () => [], getQueuedMessages: async () => [] } as never);
  store.useWorkbench.setState({ ...initial, nodes: { n: node }, selected }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  clearDraftAttachments();
  store.useWorkbench.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (el: ReactNode) => act(async () => root.render(el));
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
function start(text = "") {
  expect(store.startNewChat({ nodeId: "n", projectId: "p", fresh: true })).toBe(true);
  store.updateDraftChat({ text });
  const draft = state().draftChat!;
  const key = draftChatScopeKey(draft);
  const file = draftFile();
  writeDraftEntries(key, [file]);
  return { draft, file };
}
function restored({ draft, file }: ReturnType<typeof start>) {
  expect(store.startNewChat()).toBe(true);
  const next = state().draftChat!;
  expect(next).toEqual(draft);
  expect(getDraftAttachments(draftChatScopeKey(next))[0]).toBe(file);
}

it("主窗口跳转不清空已暂存的普通草稿", async () => {
  const saved = start("主窗口之前没发");
  store.clearDraftChat({ preserveUnsent: true });
  const { App } = await import("../src/renderer/App");
  await render(<App />);
  await act(async () => store.useWorkbench.setState({ mainOpenSeq: 1, mainOpenTarget: "chat" }));
  await act(async () => restored(saved));
});

it.each(["a", "b"])("从普通草稿点开助手 %s 再回新对话，正文与文件都在", async botId => {
  const saved = start("还没写完");
  await store.openBotChat("n", botId);
  expect(state().draftChat).toBeUndefined();
  restored(saved);
});

it("只有附件的普通草稿也能回到原位，准备好的新需求不能覆盖它", async () => {
  const saved = start();
  expect(store.openPreparedDraft("n", "新任务")).toBe("occupied");
  await store.selectThread("n", "t");
  restored(saved);
});

function BotHost() {
  const draft = store.useWorkbench(s => s.draftBotChat);
  return draft && <BotDraftChatView draft={draft} openBots={vi.fn()} />;
}
it("机器重同步不抢走助手草稿，文字、附件、流程、引用仍属于原助手", async () => {
  await store.openBotChat("n", "b");
  const key = "bot-draft:n:b";
  const file = draftFile();
  writeDraftEntries(key, [file]);
  store.setThreadWorkflows(key, ["wf"]);
  store.setThreadReferences(key, ["t"]);
  await render(<BotHost />);
  await type("留在助手乙");
  await act(async () => store.handleNodeSnapshot("n", node.config, { ...snap, seq: 2 }, {} as never));
  expect(state().draftBotChat).toMatchObject({ nodeId: "n", botId: "b", text: "留在助手乙" });
  expect(input().value).toBe("留在助手乙");
  expect(getDraftAttachments(key)[0]).toBe(file);
  expect(state().selectedWorkflowIdsByKey[key]).toEqual(["wf"]);
  expect(state().referencedIdsByKey[key]).toEqual(["t"]);
});

it("助手乙发送回执迟到时，不能把正在写的助手丙抢回或清空", async () => {
  let finish!: () => void;
  const pending = new Promise<never>(resolve => { finish = () => resolve({ thread: { threadId: "done" } } as never); });
  vi.spyOn(store, "submitBotMessage").mockReturnValue(pending);
  const select = vi.spyOn(store, "selectThread").mockResolvedValue();
  await store.openBotChat("n", "b");
  await render(<BotHost />);
  await type("提交给乙");
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await act(async () => store.openBotChat("n", "c"));
  await type("留给丙");
  await act(async () => finish());
  expect(state().draftBotChat).toMatchObject({ botId: "c", text: "留给丙" });
  expect(select).not.toHaveBeenCalled();
  expect(getComposerEntry("bot-draft:n:b").draft).toBeUndefined();
});

it.each(["", "未发的下一段"])("编辑旧消息后能切回原稿，文件和长粘贴不串进旧消息 %s", async text => {
  const key = "n:t";
  const file = draftFile();
  writeDraftEntries(key, [file]);
  store.useWorkbench.setState({ items: [{ type: "user", threadId: "t", itemId: "u", text: "要重发的旧消息", createdAt: now,
    attachments: [{ relPath: ".syn/attachments/old.txt", name: "old.txt", sizeBytes: 7 }] }] });
  await render(<ChatView node={node} thread={snap.threads[0]} drawer={false} toggleDrawer={vi.fn()} />);
  if (text) {
    await type(text);
    await act(async () => {
      pushComposerFragment(key, "很长的粘贴".repeat(500), "paste");
      store.setThreadWorkflows(key, ["wf"]);
      store.setThreadReferences(key, ["a"]);
    });
  }
  const edit = document.querySelector<HTMLButtonElement>('[aria-label="编辑后重发"]');
  expect(edit).toBeTruthy();
  await act(async () => edit!.click());
  expect(input().value).toBe("要重发的旧消息");
  expect(getDraftAttachments(key)).toMatchObject([{ kind: "uploaded", attachment: { name: "old.txt" } }]);
  expect(getComposerEntry(key).fragments).toEqual([]);
  const restore = [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("草稿 1"));
  expect(restore).toBeTruthy();
  await act(async () => restore!.click());
  expect(input().value).toBe(text);
  expect(getDraftAttachments(key)[0]).toBe(file);
  expect(getComposerEntry(key).fragments.length).toBe(text ? 1 : 0);
  if (text) {
    expect(state().selectedWorkflowIdsByKey[key]).toEqual(["wf"]);
    expect(state().referencedIdsByKey[key]).toEqual(["a"]);
  }
});

it("未发送的助手草稿切走再回来，权限和正文仍成对，别的助手不沿用选择", async () => {
  const picker = () => document.querySelector<HTMLButtonElement>('[aria-label="对话权限模式"]')!;
  await store.openBotChat("n", "b");
  await render(<BotHost />);
  await type("仅限乙的任务");
  await act(async () => picker().click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes("完全访问"))!.click());
  await act(async () => store.openBotChat("n", "c"));
  expect(input().value).toBe("");
  expect(picker().textContent).not.toContain("完全访问");
  await type("给丙");
  await act(async () => picker().click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.startsWith("自动"))!.click());
  await render(null);
  await act(async () => store.openBotChat("n", "b"));
  await render(<BotHost />);
  expect(input().value).toBe("仅限乙的任务");
  expect(picker().textContent).toContain("完全访问");
});

it("回到刚发送的同一助手写下新草稿，前一轮成功也不能抢走它", async () => {
  let finish!: () => void;
  const pending = new Promise<never>(resolve => { finish = () => resolve({ thread: { threadId: "done" } } as never); });
  vi.spyOn(store, "submitBotMessage").mockReturnValue(pending);
  const select = vi.spyOn(store, "selectThread").mockResolvedValue();
  await store.openBotChat("n", "b");
  await render(<BotHost />);
  await type("第一句");
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await render(null);
  await store.openBotChat("n", "c");
  await store.openBotChat("n", "b");
  await render(<BotHost />);
  await type("后来又写的");
  await act(async () => finish());
  expect(input().value).toBe("后来又写的");
  expect(getComposerEntry("bot-draft:n:b").draft?.text).toBe("后来又写的");
  expect(select).not.toHaveBeenCalled();
});

it.each([false, true])("退回编辑后发出的请求只带旧消息自己的工作流和对话引用，有旧引用=%s", async withOld => {
  const send = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
  store.useWorkbench.setState({ items: [{
    type: "user", threadId: "t", itemId: "u-old", text: "重发", createdAt: now,
    ...(withOld ? { workflows: [{ id: "old-wf", title: "旧流程", body: "" }], referencedThreads: [{ threadId: "old-ref", title: "原引用" }] } : {}),
  } as never] });
  await render(<ChatView node={node} thread={snap.threads[0]} drawer={false} toggleDrawer={vi.fn()} />);
  await type("未发新草稿");
  await act(async () => {
    store.setThreadWorkflows("n:t", ["new-wf"]);
    store.setThreadReferences("n:t", ["a"]);
  });
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="编辑后重发"]')!.click());
  expect(input().value).toBe("重发");
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(send).toHaveBeenCalledTimes(1);
  const [, , body, , , workflows, refs] = send.mock.calls[0];
  expect(body).toBe("重发");
  expect(workflows ?? []).toEqual(withOld ? ["old-wf"] : []);
  expect(refs ?? []).toEqual(withOld ? ["old-ref"] : []);
  expect(getComposerEntry("n:t").stashes[0]).toMatchObject({ text: "未发新草稿", workflows: ["new-wf"], refs: ["a"] });
});
