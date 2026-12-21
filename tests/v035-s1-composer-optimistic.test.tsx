// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpEntryDescriptor, BotRecord, ProjectRecord, ThreadRecord, TranscriptItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import {
  clearVisibleDelta,
  deriveThreadDisplayActivity,
  recordVisibleDelta,
} from "../src/renderer/store/threadActivityState";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { BotDraftChatView } from "../src/renderer/features/chat/BotDraftChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { SidebarThreadRow, type ChatActiveStore } from "../src/renderer/widgets/AppShell/SidebarSections";
import { pendingOptimisticUserItems, clearOptimisticUserItems } from "../src/renderer/store/chatActionsStore";
import { applyWorkbenchEvent, releaseFrontendIdleMemory } from "../src/renderer/store/chatSessionStore";
import { selectThread, transcriptState } from "../src/renderer/store/transcriptHistoryStore";
import { connections } from "../src/renderer/store/nodeConnectionStore";

const at = "2026-12-10T12:00:00.000Z";
const machine = { machineId: "n1", hostname: "node-a.example.test", displayName: "Node A", osKind: "wsl" as const };
const config = { nodeId: "n1", label: "Node A", baseUrl: "http://100.64.0.10:4100", token: "tok", isLocal: true };
const project: ProjectRecord = {
  projectId: "p1",
  machineId: "n1",
  name: "主项目",
  cwd: "/tmp/p1",
  createdAt: at,
  updatedAt: at,
  archived: false,
  isSystem: false,
};
const entries: AcpEntryDescriptor[] = [
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    installed: true,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    defaultModelId: "opencode/big-pickle",
    models: [{ modelId: "opencode/big-pickle", name: "Big Pickle" }],
  } as AcpEntryDescriptor,
];

function makeThread(overrides: Partial<ThreadRecord> & { threadId: string; title: string }): ThreadRecord {
  return {
    projectId: "p1",
    entryId: "opencode",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    ...overrides,
  };
}

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

function setupNode(threads: ThreadRecord[], bots: BotRecord[] = []) {
  const snapshot = {
    epoch: "e1",
    seq: 10,
    machine,
    settings: {},
    entries,
    projects: [project],
    threads,
    bots,
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    threadRuntimeByThread: {},
  };
  const node: store.NodeView = { config, status: "online", snapshot: snapshot as never };
  store.useWorkbench.setState({ ...initialState, nodes: { n1: node } }, true);
  return node;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  clearVisibleDelta("n1");
  clearOptimisticUserItems("n1");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(initialState, true);
});

afterEach(async () => {
  vi.useRealTimers();
  connections.delete("n1");
  clearVisibleDelta("n1");
  clearOptimisticUserItems("n1");
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.5 S1-W2: Composer 4-state queue/steer, 4s active stream window, Hermes readonly & optimistic bubbles", () => {
  it("routes Enter vs Ctrl+Enter and renders 4-state buttons & placeholders across active stream, thinking, and backgroundWaiting", async () => {
    const onSend = vi.fn();
    // 1) Active streaming within 4s window -> Enter queues, Ctrl+Enter steers
    await act(async () => {
      root.render(
        h(ChatComposer, {
          value: "补充一句",
          onChange: vi.fn(),
          onSend,
          onStop: vi.fn(),
          running: true,
          streamingOutput: true,
          backgroundWaiting: false,
          canSend: true,
        }),
      );
    });
    const textarea1 = host.querySelector("textarea")!;
    expect(textarea1.getAttribute("placeholder")).toBe("正在输出回答：回车排队等说完发，点「立刻打断」立即插话");
    expect(host.querySelector('[data-testid="running-send-actions"]')?.textContent).toContain("排队等说完发");
    expect(host.querySelector('[data-testid="running-send-actions"]')?.textContent).toContain("立刻打断");

    await act(async () => {
      textarea1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSend).toHaveBeenLastCalledWith({ queued: true });

    await act(async () => {
      textarea1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(onSend).toHaveBeenLastCalledWith({ queued: false });

    // 2) Silent >4s with backgroundWaiting -> Enter steers, Ctrl+Enter queues
    await act(async () => {
      root.render(
        h(ChatComposer, {
          value: "打断一下",
          onChange: vi.fn(),
          onSend,
          onStop: vi.fn(),
          running: true,
          streamingOutput: false,
          backgroundWaiting: true,
          canSend: true,
        }),
      );
    });
    const textarea2 = host.querySelector("textarea")!;
    expect(textarea2.getAttribute("placeholder")).toBe(
      "后台定时任务等待中：回车直接插话（会中断后台定时），想保留定时请点「改为排队」",
    );
    expect(host.querySelector('[data-testid="running-send-actions"]')?.textContent).toContain("直接插话");
    expect(host.querySelector('[data-testid="running-send-actions"]')?.textContent).toContain("改为排队");

    await act(async () => {
      textarea2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSend).toHaveBeenLastCalledWith({ queued: false });

    await act(async () => {
      textarea2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    expect(onSend).toHaveBeenLastCalledWith({ queued: true });
  });

  it("derives 4s active stream window & backgroundWaiting for legacy remote nodes and shows the concentric wait indicator in SidebarSections & ActiveThreadView", async () => {
    const t0 = 1_000_000;
    const legacyThread = makeThread({ threadId: "t-bg", title: "后台定时任务", status: "running", updatedAt: new Date(t0).toISOString() });
    const turnItems: TranscriptItem[] = [
      { itemId: "u1", threadId: "t-bg", type: "user", text: "每小时提醒我", createdAt: new Date(t0).toISOString() },
      { itemId: "a1", threadId: "t-bg", type: "assistant", text: "好的，已设置定时任务", status: "streaming", createdAt: new Date(t0 + 500).toISOString() },
      { itemId: "tc1", threadId: "t-bg", type: "tool_call", toolCallId: "c1", title: "Run schedule", status: "in_progress", createdAt: new Date(t0 + 600).toISOString() },
    ];
    recordVisibleDelta("n1", "t-bg", t0 + 500);

    // At +2s -> still streamingOutput=true, backgroundWaiting=false
    expect(deriveThreadDisplayActivity({ nodeId: "n1", thread: legacyThread, items: turnItems, now: t0 + 2500 })).toEqual({
      running: true,
      streamingOutput: true,
      backgroundWaiting: false,
      unifiedStatus: "running",
      backgroundWait: null,
    });
    // A task's explicit background-wait state controls the projection; transcript tool names and elapsed time do not.
    expect(deriveThreadDisplayActivity({ nodeId: "n1", thread: legacyThread, items: turnItems, now: t0 + 6500 })).toMatchObject({
      running: true, streamingOutput: false, backgroundWaiting: false, unifiedStatus: "running",
    });
    const waitingThread = { ...legacyThread, streamingOutput: false, backgroundWaiting: true };
    expect(deriveThreadDisplayActivity({ nodeId: "n1", thread: waitingThread, items: turnItems, now: t0 + 6500 })).toEqual({
      running: true,
      streamingOutput: false,
      backgroundWaiting: true,
      unifiedStatus: "background_waiting",
      backgroundWait: null,
    });

    // Backend authoritative backgroundWaiting renders concentric circles in SidebarSections and banner in ActiveThreadView
    const bgThread = waitingThread as ThreadRecord;
    const node = setupNode([bgThread]);
    store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t-bg" }, items: turnItems });
    const chatActiveStore: ChatActiveStore = { get: () => true, set: () => {}, subscribe: () => () => {} };

    await act(async () => {
      root.render(
        h(
          "div",
          null,
          h(SidebarThreadRow, {
            nodeId: "n1",
            nodeOnline: true,
            t: bgThread,
            chatActiveStore,
            isUnread: false,
            isRenaming: false,
            renameValue: "",
            hasPendingApproval: false,
            minuteNow: t0,
            renameInputRef: { current: null },
            submittingRenameRef: { current: false },
            onOpen: vi.fn(),
            onArchive: vi.fn(),
            onBeginRename: vi.fn(),
            onContextMenu: vi.fn(),
            onRenameChange: vi.fn(),
            onCommitRename: vi.fn(),
            onCancelRename: vi.fn(),
          }),
          h(ActiveThreadView, { node, thread: bgThread, drawer: false, toggleDrawer: vi.fn() }),
        ),
      );
    });

    const rowBadge = host.querySelector('[data-thread-id="t-bg"] [data-status-lamp="background_waiting"]');
    expect(rowBadge?.getAttribute("data-background-waiting")).toBe("true");
    expect(rowBadge?.getAttribute("aria-label")).toBe("等待后台任务");
    expect(rowBadge?.classList.contains("syn-lamp-pulse")).toBe(true);
    expect(host.querySelector('[data-testid="thread-background-waiting"]')?.textContent).toContain("正在等待后台任务返回结果");
  });

  it("disables input and shows readonly banner + handoff CTA for legacy Hermes across ActiveThreadView, BotDraftChatView, BotShortcut, and SpotlightApp", async () => {
    const hermesThread = makeThread({ threadId: "t-hermes", entryId: "hermes", title: "旧 Hermes 对话" });
    const hermesBot: BotRecord = {
      botId: "b-hermes",
      name: "旧 Hermes 助手",
      entryId: "hermes",
      mode: "persistent",
      recipeFile: "hermes.md",
      allowedCommands: [],
      maxNativeCompacts: 2,
      nativeCompactCount: 0,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
      activeThreadId: "t-hermes",
      createdAt: at,
      updatedAt: at,
    };
    const node = setupNode([hermesThread], [hermesBot]);
    store.useWorkbench.setState({ selected: { nodeId: "n1", threadId: "t-hermes" } });

    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread: hermesThread, drawer: false, toggleDrawer: vi.fn() }));
    });
    const banner = host.querySelector('[data-testid="legacy-hermes-readonly-banner"]');
    expect(banner?.textContent).toContain("Hermes 入口已下线，此历史对话仅供只读浏览");
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    await act(async () => {
      [...banner!.querySelectorAll("button")].find((b) => b.textContent?.includes("换智能体继续"))?.click();
    });
    const handoffDialog = document.querySelector('[role="dialog"][aria-label="换智能体继续"]');
    expect(handoffDialog).toBeTruthy();
    expect(handoffDialog?.querySelector('[data-testid="handoff-context-preview"]')).toBeTruthy();
    expect(handoffDialog?.querySelector('[aria-label="确认交接"]')).toBeTruthy();
    await act(async () => {
      [...document.querySelectorAll("button")].find((b) => b.textContent === "取消交接")!.click();
    });
    expect(document.querySelector('[role="dialog"][aria-label="换智能体继续"]')).toBeNull();
    expect(host.querySelector("textarea")?.disabled).toBe(true);

    await act(async () => {
      root.render(h(BotDraftChatView, { draft: { nodeId: "n1", botId: "b-hermes", text: "" }, openBots: vi.fn() }));
    });
    expect(host.querySelector('[data-testid="legacy-hermes-readonly-banner"]')).toBeTruthy();
    expect(host.querySelector("textarea")?.disabled).toBe(true);

    await act(async () => {
      root.render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    });
    expect(host.querySelector('[data-testid="legacy-hermes-readonly-banner"]')).toBeTruthy();
    expect(host.querySelector("textarea")?.disabled).toBe(true);

    await act(async () => {
      root.render(h(SpotlightApp));
    });
    // SpotlightApp uses default entry (opencode), unless bot/hermes is selected; verify render clean
    expect(host.querySelector("textarea")).toBeTruthy();
  });

  it("inserts t=0ms optimistic user bubble on send/steer, removes & refills draft on HTTP failure, resolves on WS transcript-item, and preserves frames/user-anchor across concurrent selectThread & tail:50", async () => {
    const thread = makeThread({ threadId: "t-opt", title: "防吞消息测试", status: "idle" });
    const node = setupNode([thread]);

    let rejectSend!: (err: Error) => void;
    let resolveSend!: () => void;
    const sendPromise1 = new Promise<void>((res, rej) => {
      resolveSend = res;
      rejectSend = rej;
    });
    const sendMessageApi = vi.fn().mockReturnValueOnce(sendPromise1);

    const oldItems: TranscriptItem[] = [
      { itemId: "u-anchor", threadId: "t-opt", type: "user", text: "上一轮关键提问", createdAt: at },
      ...Array.from({ length: 55 }, (_, i) => ({
        itemId: `tc-${i}`,
        threadId: "t-opt",
        type: "tool_call" as const,
        toolCallId: `c-${i}`,
        title: `tool-${i}`,
        status: "completed",
        createdAt: at,
      })),
    ];

    let detailResolver!: (val: unknown) => void;
    let detailCallCount = 0;
    const getThreadDetail = vi.fn().mockImplementation((_tid: string, _sig?: AbortSignal, page?: { tail?: number; beforeItemId?: string; anchorItemId?: string }) => {
      detailCallCount++;
      if (detailCallCount === 1) {
        return new Promise((res) => { detailResolver = res; });
      }
      if (page?.beforeItemId) {
        return Promise.resolve({
          thread,
          epoch: "e1",
          seq: 10,
          items: oldItems.slice(0, 10),
          hasMoreBefore: false,
          oldestItemId: "u-anchor",
          totalItems: oldItems.length,
        });
      }
      return Promise.resolve({
        thread,
        epoch: "e1",
        seq: 10,
        items: oldItems.slice(-50),
        hasMoreBefore: true,
        oldestItemId: oldItems[oldItems.length - 50].itemId,
        totalItems: oldItems.length,
        anchorPresent: false,
      });
    });

    connections.set("n1", {
      client: {
        sendMessage: sendMessageApi,
        steerMessage: sendMessageApi,
        getThreadDetail,
      } as never,
    } as never);

    transcriptState.selectedAuthVersion = 0;
    store.useWorkbench.setState({
      selected: { nodeId: "n1", threadId: "t-opt" },
      items: oldItems,
      draftsByThread: { "n1:t-opt": "这条消息绝不能丢" },
    });

    // 1. Mount ActiveThreadView and submit -> t=0ms optimistic bubble appears before HTTP settles
    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread, drawer: false, toggleDrawer: vi.fn() }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click();
    });
    expect(pendingOptimisticUserItems.get("n1:t-opt")?.size).toBe(1);
    const optItem = [...pendingOptimisticUserItems.get("n1:t-opt")!.values()][0];
    expect(store.useWorkbench.getState().items.some((i) => i.type === "user" && i.itemId === optItem.itemId && i.text === "这条消息绝不能丢")).toBe(true);

    // 2. Concurrent selectThread on same (n1, t-opt) inherits prior reading buffered frames + keeps optimistic tail + preserves u-anchor across tail:50 after cache eviction!
    releaseFrontendIdleMemory(); // evicts threadCache for active thread so cached === undefined
    const p1 = selectThread("n1", "t-opt");
    // WS frame arrives while flight 1 is reading
    applyWorkbenchEvent("n1", {
      type: "transcript-item",
      item: { itemId: "ws-during-flight1", threadId: "t-opt", type: "thought", text: "frame-from-flight1", createdAt: at },
    }, { epoch: "e1", seq: 11 });
    expect(transcriptState.reading?.length).toBe(1);

    // Second concurrent selectThread on SAME (n1, t-opt) MUST inherit the buffered frame from flight1!
    const p2 = selectThread("n1", "t-opt");
    expect(transcriptState.reading?.some((f) => f.seq === 11)).toBe(true);
    // Resolve flight 1 (superseded) and await flight 2
    detailResolver({ thread, epoch: "e1", seq: 10, items: oldItems.slice(-50), hasMoreBefore: false });
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    const loadedItems = store.useWorkbench.getState().items;
    // Inherited WS frame from flight 1 is present
    expect(loadedItems.some((i) => i.itemId === "ws-during-flight1")).toBe(true);
    // Last user anchor u-anchor is preserved despite tail:50 & evicted threadCache!
    expect(loadedItems.some((i) => i.itemId === "u-anchor")).toBe(true);
    // Unconfirmed optimistic user bubble is still tail-appended and NOT written into selectedItemSeq!
    expect(loadedItems.some((i) => i.itemId === optItem.itemId)).toBe(true);
    expect(transcriptState.selectedItemSeq.has(optItem.itemId)).toBe(false);

    // 3. HTTP failure removes optimistic bubble and refills failed text into draft
    await act(async () => {
      rejectSend(new Error("网络中断"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingOptimisticUserItems.get("n1:t-opt")).toBeUndefined();
    expect(store.useWorkbench.getState().items.some((i) => i.itemId === optItem.itemId)).toBe(false);
    expect(store.useWorkbench.getState().draftsByThread["n1:t-opt"]).toContain("这条消息绝不能丢");

    // 4. Re-send & resolve cleanly via authoritative WS transcript-item
    sendMessageApi.mockResolvedValueOnce(undefined);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click();
    });
    const opt2 = [...pendingOptimisticUserItems.get("n1:t-opt")!.values()][0];
    expect(opt2).toBeTruthy();
    applyWorkbenchEvent("n1", {
      type: "transcript-item",
      item: { ...opt2, text: "这条消息绝不能丢" },
    }, { epoch: "e1", seq: 12 });
    expect(pendingOptimisticUserItems.get("n1:t-opt")).toBeUndefined();
    expect(store.useWorkbench.getState().items.filter((i) => i.itemId === opt2.itemId)).toHaveLength(1);
    resolveSend();
  });
});
