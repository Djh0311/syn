// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import {
  clearComposerDraft,
  draftChatScopeKey,
  draftStorageKey,
  getComposerEntry,
  restoreFailedDraftChat,
  useComposerEnhancements,
} from "../src/renderer/store/composerEnhancements";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { DraftChatView } from "../src/renderer/features/chat/DraftChatView";
import {
  clearDraftAttachments,
  getDraftAttachments,
  mergeDraftAttachmentEntries,
  restoreMergedDraftAttachments,
  submitChatMessage,
} from "../src/renderer/widgets/ChatCore/ContextBadge";
import { attachRendererGoneGuard } from "../src/main/stabilityGuards";
import { BrowserEngineManager } from "../src/main/browser/browserManager";
import { ensureTestStorage } from "./testStorage";

const at = "2026-12-10T00:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

function makeSnapshot(nodeId: string, threadIds: string[]): KernelSnapshot {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: nodeId, hostname: `${nodeId}.example.test`, displayName: nodeId, osKind: "linux" },
    settings: { defaultAgent: "agy", defaultModel: "claude-opus-4-6" },
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        models: [{ modelId: "claude-opus-4-6", name: "Opus 4.6" }],
        capabilities: { mcp: true, loadSession: true, cancel: true },
      },
    ],
    projects: [{ projectId: "p1", machineId: nodeId, name: "演示项目", cwd: "/tmp/demo-project", ...times }],
    threads: threadIds.map((id, i) => ({
      threadId: id,
      projectId: "p1",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      title: `对话 ${i + 1}`,
      status: "idle" as const,
      archived: false,
      originKind: "user" as const,
      queuedCount: 0,
      ...times,
    })),
    bots: [
      {
        botId: "bot-oneshot",
        name: "单次助手",
        recipeFile: "bot.md",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        mode: "oneshot",
        allowedCommands: [],
        maxNativeCompacts: 1,
        nativeCompactCount: 0,
        compactTriggerRatio: 0.6,
        postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.65,
        status: "idle",
        ...times,
      },
    ],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeNode(nodeId: string, threadIds: string[], baseUrl: string): store.NodeView {
  return {
    config: { nodeId, label: nodeId, baseUrl, isLocal: nodeId === "n1", token: "tok-fixture" },
    status: "online",
    snapshot: makeSnapshot(nodeId, threadIds),
  };
}

let root: Root;
const initialState = store.useWorkbench.getState();

function typeText(el: HTMLTextAreaElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pressEnter(el: HTMLElement, init: KeyboardEventInit = {}) {
  return act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
}

describe("v0.3.3 W-1: cross-machine draft retention, force-refill & destroyed guards", () => {
  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    useComposerEnhancements.setState({ entries: {} });
    clearDraftAttachments();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const n1 = makeNode("n1", ["t1", "t2"], "http://127.0.0.1:18940");
    const n2 = makeNode("n2", ["t-remote"], "http://100.64.0.12:18940");
    store.useWorkbench.setState(
      {
        ...initialState,
        nodes: { n1, n2 },
        selected: { nodeId: "n1", threadId: "t1" },
        draftsByThread: {},
        items: [],
      },
      true,
    );
    vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      history: [],
      dailyState: null,
      proposals: [],
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
      request: vi.fn().mockResolvedValue({ answer: "ok" }),
      sendBotMessage: vi.fn().mockResolvedValue({
        bot: n1.snapshot!.bots[0],
        thread: { ...n1.snapshot!.threads[0], threadId: "t-bot-new" },
        runId: "r1",
        queued: false,
        deduplicated: false,
      }),
    } as never);
    root = createRoot(document.body.appendChild(document.createElement("div")));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    store.useWorkbench.setState(initialState, true);
    clearDraftAttachments();
    useComposerEnhancements.setState({ entries: {} });
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (el: ReturnType<typeof h>) => act(async () => root.render(el));

  it("1. optimistically clears drafts on normal send, botAutoNew, and all slash commands (/new, /fork, /compact, /handoff, /btw)", async () => {
    let releaseSend!: () => void;
    const pendingSend = new Promise<void>((resolve) => { releaseSend = resolve; });
    vi.spyOn(store, "sendMessageToNode").mockReturnValue(pendingSend);
    vi.spyOn(store, "selectThread").mockResolvedValue();
    vi.spyOn(store, "forkThread").mockResolvedValue();
    vi.spyOn(store, "compactThread").mockResolvedValue({ ok: true, supported: true });

    const n1 = store.useWorkbench.getState().nodes.n1!;
    const n2 = store.useWorkbench.getState().nodes.n2!;

    // Pass explicit draftKey even while selected lags on n1:t1 (cross-machine safety)
    await render(
      h(ActiveThreadView, {
        key: "n2:t-remote",
        node: n2,
        thread: n2.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta, "跨机首条消息");
    expect(getComposerEntry("n2:t-remote").draft?.text).toBe("跨机首条消息");

    // Synchronously cleared BEFORE pendingSend settles
    await pressEnter(ta);
    expect(store.useWorkbench.getState().draftsByThread["n2:t-remote"]).toBe("");
    expect(getComposerEntry("n2:t-remote").draft).toBeUndefined();
    expect(localStorage.getItem(draftStorageKey("n2:t-remote"))).toBeNull();
    await act(async () => releaseSend());

    // Slash commands on n1:t1: /btw, /compact, /fork, /handoff, /new
    store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t1" } });
    await render(
      h(ActiveThreadView, {
        key: "n1:t1",
        node: n1,
        thread: n1.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    for (const cmd of ["/btw 端口多少", "/compact", "/fork", "/handoff 备注", "/new"]) {
      const box = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
      await typeText(box, cmd);
      await pressEnter(box);
      expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");
      expect(getComposerEntry("n1:t1").draft).toBeUndefined();
      expect(localStorage.getItem(draftStorageKey("n1:t1"))).toBeNull();
      if (cmd === "/handoff 备注") {
        expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] [data-chat-composer] textarea')!.value).toBe("备注");
        await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "取消交接")!.click());
        expect(document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!.value).toBe(cmd);
        expect(getComposerEntry("n1:t1").draft?.text).toBe(cmd);
      }
    }

    // botAutoNew optimistic double-clear
    let releaseBot!: () => void;
    const pendingBot = new Promise<never>((resolve) => { releaseBot = () => resolve({} as never); });
    vi.spyOn(store, "submitBotMessage").mockReturnValue(pendingBot);
    const oneshotThread = { ...n1.snapshot!.threads[0], threadId: "t-bot", botId: "bot-oneshot" };
    await render(
      h(ActiveThreadView, {
        key: "n1:t-bot",
        node: n1,
        thread: oneshotThread,
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    const botBox = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(botBox, "助手新任务");
    await pressEnter(botBox);
    expect(store.useWorkbench.getState().draftsByThread["n1:t-bot"]).toBe("");
    expect(getComposerEntry("n1:t-bot").draft).toBeUndefined();
    expect(localStorage.getItem(draftStorageKey("n1:t-bot"))).toBeNull();
    await act(async () => releaseBot());
  });

  it("1b. DraftChatView RTT switch-away never resurrects submitted draft in savedDraftChat or localStorage", async () => {
    let resolveCreate!: (thread: KernelSnapshot["threads"][number]) => void;
    const createPromise = new Promise<KernelSnapshot["threads"][number]>((r) => { resolveCreate = r; });
    vi.spyOn(store, "createThread").mockReturnValue(createPromise as never);
    vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
    vi.spyOn(store, "selectThread").mockResolvedValue();

    store.startNewChat({ nodeId: "n1", projectId: "p1", fresh: true });
    const draft = store.useWorkbench.getState().draftChat!;
    const draftKey = draft.draftId!;
    function DraftHost() {
      const cur = store.useWorkbench((s) => s.draftChat);
      return cur ? h(DraftChatView, { draft: cur }) : null;
    }
    await render(h(DraftHost));
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(ta, "绝不复活的新对话草稿");
    await pressEnter(ta);

    // During createThread RTT, switch away via clearDraftChat({ preserveUnsent: true })
    act(() => store.clearDraftChat({ preserveUnsent: true }));
    expect(store.useWorkbench.getState().savedDraftChat).toBeUndefined();
    expect(localStorage.getItem(draftStorageKey(draftKey))).toBeNull();

    // Even after createThread resolves, newDraftKey & draftKey remain clean in localStorage
    await act(async () => {
      resolveCreate(store.useWorkbench.getState().nodes.n1!.snapshot!.threads[0]);
    });
    expect(getComposerEntry(draftKey).draft).toBeUndefined();
    expect(getComposerEntry("n1:t1").draft).toBeUndefined();
    expect(localStorage.getItem(draftStorageKey("n1:t1"))).toBeNull();
  });

  it("2. force-refills failed draft into empty box or prepends before newer text (store + localStorage)", async () => {
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "err");
    let rejectFirst!: (err: Error) => void;
    let rejectSecond!: (err: Error) => void;
    vi.spyOn(store, "sendMessageToNode")
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectFirst = rej; }))
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectSecond = rej; }));

    const n1 = store.useWorkbench.getState().nodes.n1!;
    await render(
      h(ActiveThreadView, {
        node: n1,
        thread: n1.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );

    // Case A: empty box at failure time -> refills exact failed text + attachment
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const att = new File(["hello"], "report.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [att] });
    await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
    vi.spyOn(store, "uploadAttachment").mockResolvedValue({
      relPath: ".syn/attachments/report.txt",
      sizeBytes: 5,
      mimeType: "text/plain",
    } as never);

    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta, "发送失败的第一条");
    await pressEnter(ta);
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");

    await vi.waitFor(() => expect(rejectFirst).toBeTypeOf("function"));
    await act(async () => rejectFirst(new Error("网络断开")));
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("发送失败的第一条");
    expect(getComposerEntry("n1:t1").draft?.text).toBe("发送失败的第一条");
    expect(getDraftAttachments("n1:t1")).toHaveLength(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("已自动填回输入框"));

    // Case B: user already typed newer text during RTT -> prepends failed text and keeps newer text
    await typeText(ta, "将会失败的消息");
    await pressEnter(ta);
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");

    // User immediately types new text while RPC is in flight
    await typeText(ta, "用户新打的内容");
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("用户新打的内容");

    await act(async () => rejectSecond(new Error("超时")));
    const expectedMerged = "将会失败的消息\n\n用户新打的内容";
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe(expectedMerged);
    expect(getComposerEntry("n1:t1").draft?.text).toBe(expectedMerged);
    expect(JSON.parse(localStorage.getItem(draftStorageKey("n1:t1"))!).draft.text).toBe(expectedMerged);
  });

  it("2b. DraftChatView send failure force-refills failed text in front of newly typed text", async () => {
    vi.spyOn(toast, "error").mockImplementation(() => "err");
    const n1 = store.useWorkbench.getState().nodes.n1!;
    vi.spyOn(store, "createThread").mockResolvedValue(n1.snapshot!.threads[0]);
    let rejectSend!: (err: Error) => void;
    vi.spyOn(store, "sendMessageToNode").mockImplementation(
      () => new Promise((_, rej) => { rejectSend = rej; }),
    );
    vi.spyOn(store, "selectThread").mockResolvedValue();

    store.startNewChat({ nodeId: "n1", projectId: "p1", fresh: true });
    function DraftHost() {
      const cur = store.useWorkbench((s) => s.draftChat);
      return cur ? h(DraftChatView, { draft: cur }) : null;
    }
    await render(h(DraftHost));
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(ta, "首条草稿消息");
    await pressEnter(ta);

    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"));
    // Simulate user typing new text in the opened thread before first send fails
    act(() => store.setThreadDraft("n1:t1", "新对话里补打的字"));
    await act(async () => rejectSend(new Error("首轮失败")));

    const merged = "首条草稿消息\n\n新对话里补打的字";
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe(merged);
    expect(getComposerEntry("n1:t1").draft?.text).toBe(merged);
    expect(JSON.parse(localStorage.getItem(draftStorageKey("n1:t1"))!).draft.text).toBe(merged);
  });

  it("2c. ActiveThreadView switch-away during RTT still refills failed draft for original thread on switch-back", async () => {
    vi.spyOn(toast, "error").mockImplementation(() => "err");
    let rejectSend!: (err: Error) => void;
    vi.spyOn(store, "sendMessageToNode").mockImplementation(
      () => new Promise((_, rej) => { rejectSend = rej; }),
    );
    const n1 = store.useWorkbench.getState().nodes.n1!;
    function ChatHost() {
      const sel = store.useWorkbench((s) => s.selected);
      const thread = n1.snapshot!.threads.find((t) => t.threadId === sel?.threadId);
      return thread ? h(ActiveThreadView, { key: `${sel!.nodeId}:${sel!.threadId}`, node: n1, thread, drawer: false, toggleDrawer: vi.fn() }) : null;
    }
    await render(h(ChatHost));
    const ta1 = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta1, "切走前发出的内容");
    await pressEnter(ta1);
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");

    // Switch to t2 while t1 send is in flight
    act(() => store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t2" } }));
    const ta2 = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta2, "t2 自己的草稿");

    await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"));
    await act(async () => rejectSend(new Error("断线")));
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("切走前发出的内容");
    expect(store.useWorkbench.getState().draftsByThread["n1:t2"]).toBe("t2 自己的草稿");

    // Switch back to t1 -> refilled draft appears in textarea
    act(() => store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t1" } }));
    expect(document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")?.value).toBe("切走前发出的内容");
  });

  it("2d. DraftChatView createThread failure after switch-away still toasts error and restores text + attachment on startNewChat", async () => {
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "err");
    let rejectCreate!: (err: Error) => void;
    vi.spyOn(store, "createThread").mockImplementation(
      () => new Promise((_, rej) => { rejectCreate = rej; }) as never,
    );

    store.startNewChat({ nodeId: "n1", projectId: "p1", fresh: true });
    const draftObj = store.useWorkbench.getState().draftChat!;
    const draftId = draftChatScopeKey(draftObj);
    function DraftHost() {
      const cur = store.useWorkbench((s) => s.draftChat);
      return cur ? h(DraftChatView, { draft: cur }) : null;
    }
    await render(h(DraftHost));

    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const att = new File(["draft-doc"], "plan.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [att] });
    await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(ta, "跨机建会话前切走的内容");
    await pressEnter(ta);

    // Switch away during createThread RTT
    act(() => store.clearDraftChat({ preserveUnsent: true }));
    expect(store.useWorkbench.getState().draftChat).toBeUndefined();
    expect(store.useWorkbench.getState().savedDraftChat).toBeUndefined();

    await vi.waitFor(() => expect(rejectCreate).toBeTypeOf("function"));
    await act(async () => rejectCreate(new Error("建会话超时")));

    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("已自动填回输入框"));
    expect(getComposerEntry(draftId).draft?.text).toBe("跨机建会话前切走的内容");
    expect(getDraftAttachments(draftId)).toHaveLength(1);

    // Clicking "+ 新对话" (startNewChat) restores the failed draft + attachment
    act(() => { expect(store.startNewChat()).toBe(true); });
    expect(store.useWorkbench.getState().draftChat?.text).toBe("跨机建会话前切走的内容");
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')?.value).toBe("跨机建会话前切走的内容");
  });

  it("2f. P0-1: DraftChatView failure on node A never pollutes active draft B or syn-composer-v1:draft-B", async () => {
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "err");
    let rejectA!: (err: Error) => void;
    vi.spyOn(store, "createThread").mockImplementationOnce(
      () => new Promise((_, rej) => { rejectA = rej; }) as never,
    );

    store.startNewChat({ nodeId: "n1", projectId: "p1", fresh: true });
    const draftA = store.useWorkbench.getState().draftChat!;
    const draftAKey = draftChatScopeKey(draftA);
    function DraftHost() {
      const cur = store.useWorkbench((s) => s.draftChat);
      return cur ? h(DraftChatView, { draft: cur }) : null;
    }
    await render(h(DraftHost));

    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const attA = new File(["a-body"], "a-report.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [attA] });
    await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

    const taA = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(taA, "A-failed-text");
    await pressEnter(taA);

    // User opens a brand-new draft B on node n2 while A's createThread is still in flight
    act(() => {
      store.startNewChat({ nodeId: "n2", projectId: "p1", fresh: true });
    });
    const draftB = store.useWorkbench.getState().draftChat!;
    const draftBKey = draftChatScopeKey(draftB);
    expect(draftBKey).not.toBe(draftAKey);
    const taB = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(taB, "B-new");
    expect(store.useWorkbench.getState().draftChat?.text).toBe("B-new");

    // Now A's createThread rejects
    await vi.waitFor(() => expect(rejectA).toBeTypeOf("function"));
    await act(async () => rejectA(new Error("A节点超时")));

    // Hard assertions: B is completely untouched; A is preserved independently under draftAKey
    expect(draftChatScopeKey(store.useWorkbench.getState().draftChat!)).toBe(draftBKey);
    expect(store.useWorkbench.getState().draftChat?.text).toBe("B-new");
    expect(getComposerEntry(draftBKey).draft?.text).toBe("B-new");
    expect(JSON.parse(localStorage.getItem(draftStorageKey(draftBKey))!).draft.text).toBe("B-new");
    expect(getDraftAttachments(draftBKey)).toHaveLength(0);

    expect(getComposerEntry(draftAKey).draft?.text).toBe("A-failed-text");
    expect(JSON.parse(localStorage.getItem(draftStorageKey(draftAKey))!).draft.text).toBe("A-failed-text");
    expect(getDraftAttachments(draftAKey)).toHaveLength(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("原新建对话发送失败，草稿已保留"));
  });

  it("2f-bis. R2 P0-1: target-selector switch & identical-draftId store recovery never write A into B's key (even after remount)", async () => {
    vi.spyOn(toast, "error").mockImplementation(() => "err");
    // 1. Direct store invariant even when two nodes happen to share the exact same draftId
    const sharedDraftId = "shared-uuid-1";
    const snapshotA: store.DraftChat = {
      draftId: sharedDraftId, nodeId: "n1", projectId: "p1", entryId: "claude", modelId: "m1", text: "",
    };
    const activeB: store.DraftChat = {
      draftId: sharedDraftId, nodeId: "n2", projectId: "p1", entryId: "claude", modelId: "m1", text: "",
    };
    store.useWorkbench.setState({ draftChat: activeB, savedDraftChat: undefined });
    const receivedKeys: string[] = [];
    restoreFailedDraftChat({
      draftKey: draftChatScopeKey(snapshotA),
      failedText: "original-A",
      workflows: [],
      refs: [],
      submittedDraftSnapshot: snapshotA,
      submittedDraft: { nodeId: "n1", projectId: "p1", draftId: sharedDraftId },
      restoreAttachments: (k) => receivedKeys.push(k),
    });
    const keyA = draftChatScopeKey(snapshotA);
    const keyB = draftChatScopeKey(activeB);
    expect(keyA).not.toBe(keyB);
    expect(receivedKeys).toEqual([keyA]);
    expect(localStorage.getItem(draftStorageKey(keyB))).toBeNull();
    expect(getComposerEntry(keyB).draft).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(draftStorageKey(keyA))!).draft.text).toBe("original-A");

    // 2. Real DraftChatView target project selector path: switch n1/p1 -> n2/p1 while n1 createThread is in flight, then remount B
    let rejectA!: (err: Error) => void;
    vi.spyOn(store, "createThread").mockImplementationOnce(
      () => new Promise((_, rej) => { rejectA = rej; }) as never,
    );
    store.startNewChat({ nodeId: "n1", projectId: "p1", fresh: true });
    const initialA = store.useWorkbench.getState().draftChat!;
    function DraftHost() {
      const cur = store.useWorkbench((s) => s.draftChat);
      return cur ? h(DraftChatView, { draft: cur }) : null;
    }
    await render(h(DraftHost));
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    await typeText(ta, "A-via-selector");
    await pressEnter(ta);

    // Switch target via the actual Target Project selector to node n2
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 100, 180, 28));
    const targetTrigger = document.querySelector<HTMLButtonElement>('button[aria-label="目标项目"]')!;
    expect(targetTrigger).toBeTruthy();
    await act(async () => targetTrigger.click());
    const optB = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("n2"));
    expect(optB).toBeTruthy();
    await act(async () => optB!.click());

    const switchedB = store.useWorkbench.getState().draftChat!;
    expect(switchedB.nodeId).toBe("n2");
    expect(switchedB.draftId).not.toBe(initialA.draftId);
    const switchedBKey = draftChatScopeKey(switchedB);

    await vi.waitFor(() => expect(rejectA).toBeTypeOf("function"));
    await act(async () => rejectA(new Error("n1 失败")));

    expect(localStorage.getItem(draftStorageKey(switchedBKey))).toBeNull();
    expect(getDraftAttachments(switchedBKey)).toHaveLength(0);

    // Remount DraftChatView on B -> must STILL read zero trace of A
    await act(async () => root.unmount());
    document.body.replaceChildren();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await render(h(DraftHost));
    const remountedTa = document.querySelector<HTMLTextAreaElement>('[data-testid="draft-chat-view"] textarea')!;
    expect(remountedTa.value).toBe("");
  });

  it("2g-bis. R2 P1-9: /btw restores input if user navigates away during RTT, but does NOT restore on explicit close", async () => {
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
      request: vi.fn().mockImplementation(() => new Promise(() => {})),
    } as never);

    const n1 = store.useWorkbench.getState().nodes.n1!;
    await render(
      h(ActiveThreadView, {
        key: "n1:t1-btw-unmount",
        node: n1,
        thread: n1.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta, "/btw 离开页面别丢");
    await pressEnter(ta);
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");

    // Navigate away (unmount) while /btw request is still in flight -> must restore to submitted draftKey
    await act(async () => root.unmount());
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/btw 离开页面别丢");
    expect(getComposerEntry("n1:t1").draft?.text).toBe("/btw 离开页面别丢");

    // Remount and test explicit user close (× button) -> must NOT restore
    store.setThreadDraft("n1:t1", "");
    clearComposerDraft("n1:t1");
    document.body.replaceChildren();
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await render(
      h(ActiveThreadView, {
        key: "n1:t1-btw-close",
        node: n1,
        thread: n1.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    const ta2 = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta2, "/btw 主动关闭不回填");
    await pressEnter(ta2);
    const closeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="关闭旁白"]')!;
    expect(closeBtn).toBeTruthy();
    await act(async () => closeBtn.click());
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("");
  });

  it("2g. P1-9: /compact unsupported/ok:false restores input, /btw failure offers refill button & auto-restores, and >20 attachments warn without silent drop", async () => {
    const toastInfo = vi.spyOn(toast, "info").mockImplementation(() => "info");
    const toastWarn = vi.spyOn(toast, "warning").mockImplementation(() => "warn");
    vi.spyOn(store, "compactThread").mockResolvedValue({ ok: false, supported: false });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
      request: vi.fn().mockRejectedValue(new Error("btw 不可用")),
    } as never);

    const n1 = store.useWorkbench.getState().nodes.n1!;
    await render(
      h(ActiveThreadView, {
        key: "n1:t1-p1-9",
        node: n1,
        thread: n1.snapshot!.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );

    // 1. /compact returning { ok: false, supported: false } restores rawCommandDraft
    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta, "/compact");
    await pressEnter(ta);
    await vi.waitFor(() => expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining("不支持压缩")));
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/compact");
    expect(getComposerEntry("n1:t1").draft?.text).toBe("/compact");

    // 2. /btw failure auto-refills & renders "填回输入框" button
    await typeText(ta, "/btw 为什么报错");
    await pressEnter(ta);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="btw-restore-btn"]')).toBeTruthy());
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/btw 为什么报错");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="btw-restore-btn"]')!.click();
    });
    expect(document.querySelector('[aria-label="旁白快问"]')).toBeNull();
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/btw 为什么报错");

    // 3. Restoring attachments when prior + current > 20 keeps new attachments and warns instead of silently dropping
    const currentFiles = Array.from({ length: 5 }, (_, i) => ({
      kind: "file" as const,
      file: new File([`cur-${i}`], `cur-${i}.txt`, { type: "text/plain" }),
    }));
    const priorFiles = Array.from({ length: 18 }, (_, i) => ({
      kind: "file" as const,
      file: new File([`old-${i}`], `old-${i}.txt`, { type: "text/plain" }),
    }));
    expect(mergeDraftAttachmentEntries(priorFiles, currentFiles)).toHaveLength(20);
    act(() => {
      clearDraftAttachments("n1:t1");
      restoreMergedDraftAttachments("n1:t1", currentFiles);
      restoreMergedDraftAttachments("n1:t1", priorFiles);
    });
    const finalEntries = getDraftAttachments("n1:t1");
    expect(finalEntries).toHaveLength(20);
    for (const cur of currentFiles) {
      expect(finalEntries.some((e) => e.kind === "file" && e.file === cur.file)).toBe(true);
    }
    expect(toastWarn).toHaveBeenCalledWith(expect.stringContaining("超出单条 20 个上限"));
  });

  it("2e. ActiveThreadView preflight-guarded slash command keeps draft while async command failure refills store + localStorage", async () => {
    const toastInfo = vi.spyOn(toast, "info").mockImplementation(() => "info");
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "err");
    vi.spyOn(store, "compactThread").mockRejectedValue(new Error("压缩 RPC 失败"));

    const n1 = store.useWorkbench.getState().nodes.n1!;
    const runningThread = { ...n1.snapshot!.threads[0], status: "running" as const };
    await render(
      h(ActiveThreadView, {
        key: "n1:t1-running",
        node: n1,
        thread: runningThread,
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );

    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await typeText(ta, "/handoff 请接手完成剩余迁移");
    await pressEnter(ta);
    expect(toastInfo).toHaveBeenCalledWith("请等本轮结束后交接");
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/handoff 请接手完成剩余迁移");
    expect(getComposerEntry("n1:t1").draft?.text).toBe("/handoff 请接手完成剩余迁移");

    // Now test async command failure (/compact) refills store + localStorage without double toast
    await typeText(ta, "/compact");
    await pressEnter(ta);
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("已自动填回输入框"));
    expect(store.useWorkbench.getState().draftsByThread["n1:t1"]).toBe("/compact");
    expect(getComposerEntry("n1:t1").draft?.text).toBe("/compact");
    expect(JSON.parse(localStorage.getItem(draftStorageKey("n1:t1"))!).draft.text).toBe("/compact");
  });

  it("3. submitChatMessage with explicit nodeId calls *ToNode directly without throwing when active thread switched", async () => {
    const sendToNode = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
    const queueToNode = vi.spyOn(store, "queueMessageToNode").mockResolvedValue();
    const steerToNode = vi.spyOn(store, "steerMessageToNode").mockResolvedValue();

    // Active selected thread is n1:t1, but message targets n2:t-remote!
    store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t1" } });

    await expect(
      submitChatMessage(false, "t-remote", "跨节点直发", "agy", undefined, undefined, undefined, false, undefined, undefined, undefined, "n2"),
    ).resolves.toBeUndefined();
    expect(sendToNode).toHaveBeenCalledWith("n2", "t-remote", "跨节点直发", "agy", undefined);

    await submitChatMessage(true, "t-remote", "跨节点插话", "agy", undefined, undefined, undefined, false, undefined, undefined, undefined, "n2");
    expect(steerToNode).toHaveBeenCalledWith("n2", "t-remote", "跨节点插话", "agy", undefined);

    await submitChatMessage(true, "t-remote", "跨节点排队", "agy", undefined, undefined, undefined, true, undefined, undefined, undefined, "n2");
    expect(queueToNode).toHaveBeenCalledWith("n2", "t-remote", "跨节点排队", "agy", undefined);
  });

  it("4. destroyed BrowserWindow / WebContentsView mocks never throw on rendererGoneGuard.dispose, detach, setOverlayHidden, or switchSpace", async () => {
    let destroyed = false;
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeWebContents = {
      isDestroyed: () => destroyed,
      on: vi.fn((ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn)),
      removeListener: vi.fn((ev: string) => listeners.delete(ev)),
      getURL: () => "https://example.test",
      getTitle: () => "Example",
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
      reload: vi.fn(),
      loadURL: vi.fn().mockResolvedValue(undefined),
      executeJavaScript: vi.fn().mockResolvedValue({}),
      capturePage: vi.fn().mockResolvedValue({ toDataURL: () => "data:image/png;base64," }),
    };
    const fakeWin = {
      isDestroyed: () => destroyed,
      on: vi.fn(),
      get webContents() {
        if (destroyed) throw new TypeError("Object has been destroyed");
        return fakeWebContents;
      },
      get contentView() {
        if (destroyed) throw new TypeError("Object has been destroyed");
        return { addChildView: vi.fn(), removeChildView: vi.fn() };
      },
    };

    const guard = attachRendererGoneGuard(fakeWin, { logger: { write: vi.fn() } });
    const dir = mkdtempSync(join(tmpdir(), "syn-w1-browser-"));
    try {
      const fakeView = {
        get webContents() {
          if (destroyed) throw new TypeError("Object has been destroyed");
          return fakeWebContents;
        },
        setBounds: vi.fn(),
        setVisible: vi.fn(() => {
          if (destroyed) throw new TypeError("Object has been destroyed");
        }),
      };
      const manager = new BrowserEngineManager({
        dataDir: dir,
        getMainWindow: () => fakeWin,
        createView: () => fakeView,
      });
      await manager.attach({ x: 0, y: 0, width: 800, height: 600 });

      // Simulate Windows shutdown destroying Electron native objects before cleanup runs
      destroyed = true;
      expect(() => guard.dispose()).not.toThrow();
      await expect(manager.setOverlayHidden(true)).resolves.toBeDefined();
      await expect(manager.detach()).resolves.toBeDefined();
      await expect(manager.switchSpace(manager.getActiveSpace().spaceId)).resolves.toBeDefined();
      await expect(manager.dispose()).resolves.toBeUndefined();

      // Also verify spotlightWindow.hide() & transferToMain() guard destroyed BrowserWindow
      let spotDestroyed = false;
      vi.resetModules();
      vi.doMock("electron", async () => {
        const { EventEmitter } = await import("node:events");
        class MockBrowserWindow extends EventEmitter {
          webContents = Object.assign(new EventEmitter(), {
            mainFrame: {},
            setWindowOpenHandler: vi.fn(),
            send: vi.fn(),
            isDestroyed: () => spotDestroyed,
          });
          isDestroyed() { return spotDestroyed; }
          isVisible() { return !spotDestroyed; }
          isMinimized() { return false; }
          show() {}
          hide() { if (spotDestroyed) throw new TypeError("Object has been destroyed"); }
          destroy() { spotDestroyed = true; }
        }
        return { BrowserWindow: MockBrowserWindow, shell: { openExternal: vi.fn() } };
      });
      const spotMod = await import("../src/main/spotlightWindow");
      const controller = spotMod.createSpotlight({
        dataDir: dir,
        preload: "preload.cjs",
        registry: new spotMod.TrustedWindows(),
        load: async () => {},
      });
      await controller.toggle();
      spotDestroyed = true;
      expect(() => controller.hide()).not.toThrow();

      // P2-2: navigate() checks isViewAlive / window destruction after await loadURL()
      let navDestroyed = false;
      let finishNav!: () => void;
      let rejectNav!: (err: Error) => void;
      const navWebContents = {
        isDestroyed: () => navDestroyed,
        on: vi.fn(),
        getURL: () => "https://example.test/after",
        getTitle: () => "After",
        canGoBack: () => false,
        canGoForward: () => false,
        goBack: vi.fn(),
        goForward: vi.fn(),
        reload: vi.fn(),
        loadURL: vi.fn()
          .mockImplementationOnce(() => new Promise<void>((r) => { finishNav = r; }))
          .mockImplementationOnce(() => new Promise<void>((_, rej) => { rejectNav = rej; })),
        executeJavaScript: vi.fn().mockResolvedValue({}),
      };
      const navView = {
        get webContents() {
          if (navDestroyed) throw new TypeError("Object has been destroyed");
          return navWebContents;
        },
        setBounds: vi.fn(),
        setVisible: vi.fn(),
      };
      const navMgr = new BrowserEngineManager({
        dataDir: dir,
        getMainWindow: () => ({ isDestroyed: () => navDestroyed }),
        createView: () => navView,
      });
      const pResolve = navMgr.navigate("https://example.test/one");
      await vi.waitFor(() => expect(finishNav).toBeTypeOf("function"));
      navDestroyed = true;
      finishNav();
      await expect(pResolve).resolves.toBeDefined();

      navDestroyed = false;
      const pReject = navMgr.navigate("https://example.test/two");
      await vi.waitFor(() => expect(rejectNav).toBeTypeOf("function"));
      navDestroyed = true;
      rejectNav(new TypeError("Object has been destroyed"));
      await expect(pReject).resolves.toBeDefined();
    } finally {
      vi.doUnmock("electron");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
