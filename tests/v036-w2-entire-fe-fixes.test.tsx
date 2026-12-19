// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcpEntryDescriptor,
  AcpModelDescriptor,
  InboxResponse,
  PendingQuestionCard,
  ThreadRecord,
  TranscriptItem,
} from "../src/shared/protocol";
import type { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { PURE_LABOR_TAB_ID } from "../src/renderer/widgets/ChatCore/ModelPickerLennyToggles";
import { summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import {
  resetSharedInboxCacheForTest,
  useP0BlockerSummary,
  useSiteAttentionCount,
} from "../src/renderer/store/useSiteAttentionCount";
import { PREV_THREAD_CURSOR_PREFIX } from "../src/renderer/store/prevThreadPagination";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();

const at = "2026-12-10T12:00:00.000Z";
const initialState = store.useWorkbench.getState();

let root: Root;
let host: HTMLDivElement;

function makeNode(nodeId: string, overrides: Partial<store.NodeView> = {}): store.NodeView {
  return {
    config: { nodeId, label: `Node ${nodeId}`, baseUrl: `http://127.0.0.1:4100`, token: "tok", isLocal: true },
    status: "online",
    snapshot: {
      epoch: "ep-1",
      seq: 1,
      machine: { machineId: nodeId, hostname: `${nodeId}.test`, displayName: `Node ${nodeId}`, osKind: "linux" },
      entries: [],
      projects: [{ projectId: "proj-1", name: "Proj", path: "/tmp/proj", isSystem: false, createdAt: at, updatedAt: at }],
      threads: [],
      bots: [],
      pendingApprovals: [],
      pendingGavels: [],
      notifications: [],
      workflows: [],
      schedules: [],
      settings: {} as never,
      stats: {} as never,
    } as never,
    ...overrides,
  };
}

function makeThread(threadId: string, overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    threadId,
    projectId: "proj-1",
    entryId: "lenny",
    title: `Thread ${threadId}`,
    status: "idle",
    originKind: "user",
    archived: false,
    queuedCount: 0,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    ...overrides,
  };
}

function makeUserItem(threadId: string, itemId: string, text: string): Extract<TranscriptItem, { type: "user" }> {
  return {
    itemId,
    threadId,
    createdAt: at,
    type: "user",
    text,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetSharedInboxCacheForTest();
  store.connections.clear();
  store.useWorkbench.setState(initialState, true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  resetSharedInboxCacheForTest();
  localStorage.clear();
  store.connections.clear();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Syn v0.3.6 W2 Entire FE accepted fixes (E-36 ~ E-47)", () => {
  it("E-36: preserves last successful inbox across transient /api/inbox failure and falls back to snapshot on cold-start failure", async () => {
    const node = makeNode("n-e36", {
      snapshot: {
        ...makeNode("n-e36").snapshot!,
        pendingApprovals: [
          {
            approvalId: "ap-1",
            threadId: "t1",
            title: "待审批命令",
            kind: "command",
            rawInput: { command: "ls" },
            options: [],
            status: "pending",
            createdAt: at,
          } as never,
        ],
      } as never,
    });

    // Cold-start failure with only sourceErrors surfaces nodeErrors without fabricating blockers from snapshot.
    const coldSummary = summarizeP0BlockersMultiNode({
      primaryNodeId: "n-e36",
      nodes: [node as never],
      slicesByNode: { "n-e36": { sourceErrors: { inbox: "503" } } },
    });
    expect(coldSummary.approvals).toBe(0);
    expect(coldSummary.total).toBe(0);
    expect(coldSummary.hasNodeErrors).toBe(true);
    expect(coldSummary.nodeErrors?.["n-e36"]).toContain("503");

    // Online transient failure after a successful /api/inbox fetch must retain previous inbox + counts.
    const initialInbox: InboxResponse = {
      revision: "rev-1",
      generatedAt: at,
      nodeId: "n-e36",
      items: [
        {
          id: "approval:n-e36:ap-1",
          group: "blocked",
          sourceKind: "approval",
          sourceLabel: "审批",
          severity: "critical",
          title: "待审批命令",
          summary: "ls",
          nodeId: "n-e36",
          timestamp: at,
        },
        {
          id: "notif:n-e36:n1",
          group: "reminders",
          sourceKind: "notification",
          sourceLabel: "通知",
          severity: "info",
          title: "提醒",
          summary: "note",
          nodeId: "n-e36",
          timestamp: at,
        },
      ],
      counts: { total: 2, blocked: 1, decisions: 0, reminders: 1, critical: 1, warn: 0, info: 1 },
      sourceErrors: [],
    };
    const getInbox = vi
      .fn()
      .mockResolvedValueOnce(initialInbox)
      .mockRejectedValueOnce(new Error("network timeout"));
    vi.spyOn(store, "governanceClient").mockReturnValue({ getInbox } as never);

    let p0Total = -1;
    let hasErrors = false;
    let attentionCount = -1;
    function Probe() {
      const nodes = store.useWorkbench((s) => s.nodes);
      const p0 = useP0BlockerSummary(nodes, "n-e36");
      p0Total = p0.total;
      hasErrors = Boolean(p0.hasNodeErrors);
      attentionCount = useSiteAttentionCount(nodes, "n-e36");
      return null;
    }

    store.useWorkbench.setState({ nodes: { "n-e36": node } });
    await act(async () => root.render(h(Probe)));
    await vi.waitFor(() => {
      expect(p0Total).toBe(1);
      expect(attentionCount).toBe(1);
      expect(hasErrors).toBe(false);
    });

    await act(async () => {
      window.dispatchEvent(new Event("syn:inbox-sync"));
    });
    await vi.waitFor(() => {
      expect(getInbox).toHaveBeenCalledTimes(2);
      expect(hasErrors).toBe(true);
    });
    expect(p0Total).toBe(1);
    expect(attentionCount).toBe(1);
  });

  it("E-37: answerQuestion HTTP completion clears card only if toolCallId still matches active card", async () => {
    let resolveAnswer!: (v: { ok: true; threadId: string; toolCallId: string; answeredAt: string; status: "answered" }) => void;
    const answerSpy = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAnswer = resolve;
        }),
    );
    store.connections.set("n-e37", {
      client: { answerQuestion: answerSpy } as unknown as RemoteKernelClient,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({ nodes: { "n-e37": makeNode("n-e37") } });

    const cardA: PendingQuestionCard = {
      toolCallId: "tc-A",
      title: "Question A",
      createdAt: at,
      status: "pending",
      questions: [{ id: "q1", question: "Pick A?", multiSelect: false, options: [{ label: "Yes" }] }],
    };
    const cardB: PendingQuestionCard = {
      toolCallId: "tc-B",
      title: "Question B",
      createdAt: at,
      status: "pending",
      questions: [{ id: "q2", question: "Pick B?", multiSelect: false, options: [{ label: "Ok" }] }],
    };

    store.applyWorkbenchEvent("n-e37", { type: "question-card-updated", threadId: "t1", card: cardA });
    expect(store.useQuestionCards.getState().cards["n-e37:t1"]?.toolCallId).toBe("tc-A");

    const pendingHttp = store.answerQuestion("n-e37", "t1", {
      toolCallId: "tc-A",
      answers: [{ questionId: "q1", selectedOptions: ["Yes"] }],
    });

    // While HTTP for tc-A is in flight, WS delivers tc-B.
    store.applyWorkbenchEvent("n-e37", { type: "question-card-updated", threadId: "t1", card: cardB });
    expect(store.useQuestionCards.getState().cards["n-e37:t1"]?.toolCallId).toBe("tc-B");

    resolveAnswer({ ok: true, threadId: "t1", toolCallId: "tc-A", answeredAt: at, status: "answered" });
    await pendingHttp;

    // Must NOT wipe tc-B!
    expect(store.useQuestionCards.getState().cards["n-e37:t1"]?.toolCallId).toBe("tc-B");

    // Answering tc-B with no newer card arriving clears tc-B normally.
    const pendingB = store.answerQuestion("n-e37", "t1", {
      toolCallId: "tc-B",
      answers: [{ questionId: "q2", selectedOptions: ["Ok"] }],
    });
    resolveAnswer({ ok: true, threadId: "t1", toolCallId: "tc-B", answeredAt: at, status: "answered" });
    await pendingB;
    expect(store.useQuestionCards.getState().cards["n-e37:t1"]).toBeNull();
  });

  it("E-38: loadEarlierMessages prioritizes forceHotRebuild over predecessor cursor after failed tail rebuild", async () => {
    let failT2 = false;
    let phase: "initial" | "recovered" = "initial";
    const getThreadDetail = vi.fn(async (threadId: string) => {
      if (threadId === "t2" && failT2) {
        throw new Error("tail read offline");
      }
      if (threadId === "t2") {
        return {
          epoch: phase === "initial" ? "ep-1" : "ep-2",
          seq: phase === "initial" ? 10 : 20,
          hasMoreBefore: false,
          oldestItemId: phase === "initial" ? "t2-1" : "t2-2",
          thread: makeThread("t2", { originKind: "bot", botId: "bot-1", previousThreadId: "t1" }),
          items: [makeUserItem("t2", phase === "initial" ? "t2-1" : "t2-2", phase === "initial" ? "old" : "fresh")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      if (threadId === "other") {
        return {
          epoch: "ep-o",
          seq: 1,
          hasMoreBefore: false,
          oldestItemId: "o-1",
          thread: makeThread("other"),
          items: [makeUserItem("other", "o-1", "other")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      throw new Error(`Unexpected predecessor fetch for ${threadId}`);
    });

    store.connections.set("n-e38", {
      client: { getThreadDetail } as unknown as RemoteKernelClient,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({ nodes: { "n-e38": makeNode("n-e38") } });

    await store.selectThread("n-e38", "t2");
    expect(store.useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t1`);

    await store.selectThread("n-e38", "other");
    failT2 = true;
    await store.selectThread("n-e38", "t2");
    expect(store.useWorkbench.getState().rebuildError).toBe(true);
    expect(store.useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t1`);

    failT2 = false;
    phase = "recovered";
    await store.loadEarlierMessages(() => {});

    expect(store.useWorkbench.getState().rebuildError).toBe(false);
    expect(store.useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t2-2"]);
    expect(getThreadDetail.mock.calls.some(([id]) => id === "t1")).toBe(false);
    store.dropNodeThreadCache("n-e38", false);
  });

  it("E-39: never generates __prev_thread__ cursor for non-bot forked threads", async () => {
    const getThreadDetail = vi.fn(async (threadId: string) => {
      if (threadId === "fork-child") {
        return {
          epoch: "ep-1",
          seq: 5,
          hasMoreBefore: false,
          oldestItemId: "c-1",
          thread: makeThread("fork-child", { originKind: "user", previousThreadId: "fork-parent" }),
          items: [makeUserItem("fork-child", "c-1", "child msg")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      if (threadId === "bot-child") {
        return {
          epoch: "ep-1",
          seq: 5,
          hasMoreBefore: false,
          oldestItemId: "b-1",
          thread: makeThread("bot-child", { originKind: "bot", botId: "bot-1", previousThreadId: "bot-parent" }),
          items: [makeUserItem("bot-child", "b-1", "bot msg")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      throw new Error(`Unexpected getThreadDetail(${threadId})`);
    });

    store.connections.set("n-e39", {
      client: { getThreadDetail } as unknown as RemoteKernelClient,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({ nodes: { "n-e39": makeNode("n-e39") } });

    await store.selectThread("n-e39", "fork-child");
    expect(store.useWorkbench.getState().oldestPageCursor).toBeUndefined();
    await store.loadEarlierMessages(() => {});
    expect(getThreadDetail).toHaveBeenCalledTimes(1);

    await store.selectThread("n-e39", "bot-child");
    expect(store.useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}bot-parent`);
    store.dropNodeThreadCache("n-e39", false);
  });

  it("E-40: forks predecessor items using item.threadId and disables in-place edit-resend on predecessor items", async () => {
    const t2 = makeThread("t2", { originKind: "bot", botId: "bot-1", previousThreadId: "t1" });
    const t1User = makeUserItem("t1", "u1", "predecessor user text");
    const t2User = makeUserItem("t2", "u2", "current user text");
    const node = makeNode("n-e40", {
      snapshot: {
        ...makeNode("n-e40").snapshot!,
        threads: [t2],
        entries: [{ id: "lenny", label: "Lenny", command: "lenny", installed: true, models: [] } as never],
      } as never,
    });

    const remoteFork = vi.fn().mockResolvedValue(makeThread("t-forked"));
    const getThreadDetail = vi.fn().mockResolvedValue({
      epoch: "ep-f",
      seq: 1,
      hasMoreBefore: false,
      thread: makeThread("t-forked"),
      items: [],
      pendingApprovals: [],
      pendingQuestion: null,
      touchedFiles: [],
    });
    store.connections.set("n-e40", {
      client: { forkThread: remoteFork, getThreadDetail } as unknown as RemoteKernelClient,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({
      nodes: { "n-e40": node },
      selected: { nodeId: "n-e40", threadId: "t2" },
      items: [t1User, t2User],
    });

    await act(async () => {
      root.render(h(ActiveThreadView, { node, thread: t2, drawer: false, toggleDrawer: vi.fn() }));
    });

    const predRow = host.querySelector('[data-item-id="u1"]')!;
    const currRow = host.querySelector('[data-item-id="u2"]')!;
    expect(predRow).toBeTruthy();
    expect(currRow).toBeTruthy();

    // Predecessor message must NOT expose in-place edit-resend, current message DOES.
    expect(predRow.querySelector('button[aria-label="编辑后重发"]')).toBeNull();
    expect(currRow.querySelector('button[aria-label="编辑后重发"]')).toBeTruthy();

    // Forking on predecessor item u1 must target t1 (not t2) and succeed via resolveForkNode.
    const predForkBtn = predRow.querySelector<HTMLButtonElement>('button[aria-label="从此处分叉"]')!;
    await act(async () => {
      predForkBtn.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(remoteFork).toHaveBeenCalledWith("t1", undefined, expect.any(String), { untilItemId: "u1" });
    });

    // Re-select t2 and fork on current item u2 -> targets t2.
    await act(async () => {
      store.useWorkbench.setState({ selected: { nodeId: "n-e40", threadId: "t2" }, items: [t1User, t2User] });
    });
    const currForkBtn = host.querySelector('[data-item-id="u2"]')!.querySelector<HTMLButtonElement>('button[aria-label="从此处分叉"]')!;
    await act(async () => {
      currForkBtn.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(remoteFork).toHaveBeenCalledWith("t2", undefined, expect.any(String), { untilItemId: "u2" });
    });
    store.dropNodeThreadCache("n-e40", false);
  });

  it("E-42: does not poison chain.visited on skipped empty predecessor when next hop fails, so retry reaches T1", async () => {
    let failT1Once = true;
    const getThreadDetail = vi.fn(async (threadId: string) => {
      if (threadId === "t3") {
        return {
          epoch: "ep-1",
          seq: 1,
          hasMoreBefore: false,
          thread: makeThread("t3", { originKind: "bot", botId: "bot-1", previousThreadId: "t2" }),
          items: [makeUserItem("t3", "t3-1", "窗3")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      if (threadId === "t2") {
        return {
          epoch: "ep-1",
          seq: 1,
          hasMoreBefore: false,
          thread: makeThread("t2", { originKind: "bot", botId: "bot-1", previousThreadId: "t1" }),
          items: [],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      if (threadId === "t1") {
        if (failT1Once) {
          failT1Once = false;
          throw new Error("hop 1 network error");
        }
        return {
          epoch: "ep-1",
          seq: 1,
          hasMoreBefore: false,
          thread: makeThread("t1", { originKind: "bot", botId: "bot-1", previousThreadId: null }),
          items: [makeUserItem("t1", "t1-1", "窗1")],
          pendingApprovals: [],
          pendingQuestion: null,
          touchedFiles: [],
        };
      }
      throw new Error(`Unexpected ${threadId}`);
    });

    store.connections.set("n-e42", {
      client: { getThreadDetail } as unknown as RemoteKernelClient,
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    store.useWorkbench.setState({ nodes: { "n-e42": makeNode("n-e42") } });

    await store.selectThread("n-e42", "t3");
    expect(store.useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t2`);

    await expect(store.loadEarlierMessages(() => {})).rejects.toThrow("hop 1 network error");
    expect(store.useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t2`);

    await store.loadEarlierMessages(() => {});
    expect(store.useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t1-1", "t3-1"]);
    expect(store.useWorkbench.getState().oldestPageCursor).toBeUndefined();
    store.dropNodeThreadCache("n-e42", false);
  });

  it("E-46 & E-47: opens API Key tab for locked lenny API Key session and searches API Key models when lenny is selectable", async () => {
    const entries: AcpEntryDescriptor[] = [
      {
        id: "claude",
        label: "Claude CLI",
        command: "claude",
        installed: true,
        defaultModelId: "claude-sonnet-4-6",
        models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true } as AcpModelDescriptor],
      } as AcpEntryDescriptor,
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny",
        installed: true,
        managedCatalog: true,
        defaultModelId: "claude-opus-4-6",
        models: [
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", enabled: true } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/openrouter/openai/gpt-6",
            name: "GPT-6",
            vendor: "OpenRouter",
            group: "OpenRouter",
            familyName: "OpenAI: GPT-6 · OpenRouter",
            isApiKeyModel: true,
            enabled: true,
          } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/deepseek/deepseek-chat",
            name: "DeepSeek Chat",
            vendor: "DeepSeek",
            group: "DeepSeek",
            familyName: "DeepSeek Chat",
            isApiKeyModel: true,
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
    ];

    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "lenny",
          lockedEntryId: "lenny",
          modelId: "lenny/apikey/openrouter/openai/gpt-6",
          onSelect,
        }),
      );
    });

    // E-47: Opening locked lenny session with an API Key model highlights the API Key tab, not subscription tab.
    const trigger = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => trigger.click());
    const apiKeyTab = document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-apikey-tab"]')!;
    expect(apiKeyTab).toBeTruthy();
    expect(apiKeyTab.getAttribute("aria-pressed")).toBe("true");

    // E-46: Searching for an API Key model finds it under clear API Key label and commits entryId="lenny".
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchInput, "deepseek");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const listbox = document.body.querySelector('[role="listbox"]')!;
    expect(listbox.textContent).toContain("聚合渠道 · API Key");
    const deepseekOption = listbox.querySelector<HTMLElement>('[role="option"][data-family-key*="__apikey__"]')!;
    expect(deepseekOption).toBeTruthy();
    expect(deepseekOption.textContent).toContain("DeepSeek Chat");

    await act(async () => deepseekOption.click());
    expect(onSelect).toHaveBeenCalledWith("lenny", "lenny/apikey/deepseek/deepseek-chat", undefined);

    // Locked to another entry (claude) must NOT surface lenny's API Key models in search.
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "claude",
          lockedEntryId: "claude",
          modelId: "claude-sonnet-4-6",
          onSelect: vi.fn(),
        }),
      );
    });
    const triggerLocked = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => triggerLocked.click());
    const searchLocked = document.body.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchLocked, "deepseek");
      searchLocked.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="option"][data-family-key*="__apikey__"]')).toBeNull();
  });

  it("ModelPicker dual-entry: separates standard API Key vs pure-labor tabs, defaults to pure-labor when selected, distinguishes search labels, and preserves legacy __apikey__:: favorites", async () => {
    expect(PURE_LABOR_TAB_ID).toBe("__pure_labor__");

    const entries: AcpEntryDescriptor[] = [
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny",
        installed: true,
        managedCatalog: true,
        defaultModelId: "claude-opus-4-6",
        models: [
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", enabled: true } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/openrouter/openai/gpt-6",
            name: "GPT-6 Standard",
            vendor: "OpenRouter",
            group: "OpenRouter",
            familyName: "GPT-6 Standard",
            isApiKeyModel: true,
            apiKeyGroup: "standard",
            enabled: true,
          } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/pure-labor/gpt-6-1-sol",
            name: "GPT-6.1 Sol Pool",
            vendor: "OpenAI",
            group: "纯苦力池",
            familyName: "GPT-6.1 Sol Pool",
            isApiKeyModel: true,
            enabled: true,
          } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/jarvis/gpt-6-2-site",
            name: "GPT-6.2 Site",
            vendor: "Jarvis",
            group: "Jarvis",
            familyName: "GPT-6.2 Site",
            isApiKeyModel: true,
            apiKeyGroup: "pure_labor",
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
    ];

    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "lenny",
          modelId: "lenny/apikey/openrouter/openai/gpt-6",
          onSelect,
        }),
      );
    });

    // 1. Rail order: pure-labor tab immediately follows apikey tab with aria-label="纯苦力"
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
    const apiKeyTab = document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-apikey-tab"]')!;
    const pureLaborTab = document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-pure-labor-tab"]')!;
    expect(apiKeyTab).toBeTruthy();
    expect(pureLaborTab).toBeTruthy();
    expect(pureLaborTab.getAttribute("aria-label")).toBe("纯苦力");
    expect(apiKeyTab.nextElementSibling).toBe(pureLaborTab);

    // 2. API Key tab lists ONLY standard models; pure-labor models are excluded
    expect(apiKeyTab.getAttribute("aria-pressed")).toBe("true");
    const apiKeyListbox = document.body.querySelector('[role="listbox"]')!;
    expect(apiKeyListbox.textContent).toContain("GPT-6 Standard");
    expect(apiKeyListbox.textContent).not.toContain("GPT-6.1 Sol Pool");
    expect(apiKeyListbox.textContent).not.toContain("GPT-6.2 Site");

    // 3. Pure Labor tab lists BOTH virtual-pool and single-site pure_labor models, excluding standard API Key
    await act(async () => pureLaborTab.click());
    expect(pureLaborTab.getAttribute("aria-pressed")).toBe("true");
    const pureLaborListbox = document.body.querySelector('[role="listbox"]')!;
    expect(pureLaborListbox.textContent).toContain("GPT-6.1 Sol Pool");
    expect(pureLaborListbox.textContent).toContain("GPT-6.2 Site");
    expect(pureLaborListbox.textContent).not.toContain("GPT-6 Standard");

    // 4. Search distinguishes API Key vs 纯苦力 labels
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    const typeSearch = async (val: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, val);
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await typeSearch("gpt-6-2-site");
    const pureSearchBox = document.body.querySelector('[role="listbox"]')!;
    expect(pureSearchBox.textContent).toContain("GPT-6.2 Site");
    expect(pureSearchBox.textContent).toContain("纯苦力");
    expect(pureSearchBox.textContent).not.toContain("· API Key");

    await typeSearch("openrouter");
    const stdSearchBox = document.body.querySelector('[role="listbox"]')!;
    expect(stdSearchBox.textContent).toContain("GPT-6 Standard");
    expect(stdSearchBox.textContent).toContain("API Key");
    expect(stdSearchBox.textContent).not.toContain("纯苦力");

    // 5. Opening menu when virtual-pool OR single-site pure-labor model is selected defaults to 纯苦力 tab
    for (const selectedModelId of [
      "lenny/apikey/pure-labor/gpt-6-1-sol",
      "lenny/apikey/jarvis/gpt-6-2-site",
    ]) {
      await act(async () => root.render(h("div")));
      await act(async () => {
        root.render(
          h(ModelPicker, {
            entries,
            entryId: "lenny",
            modelId: selectedModelId,
            onSelect,
          }),
        );
      });
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
      expect(
        document.body.querySelector('[data-testid="model-picker-pure-labor-tab"]')?.getAttribute("aria-pressed"),
      ).toBe("true");
      expect(
        document.body.querySelector('[data-testid="model-picker-apikey-tab"]')?.getAttribute("aria-pressed"),
      ).toBe("false");
    }

    // 6. Legacy __apikey__:: favorite keys remain compatible for pure-labor models in 常用收藏
    localStorage.setItem(
      "syn-model-favorites-v1",
      JSON.stringify([
        "__apikey__::lenny::lenny/apikey/pure-labor/gpt-6-1-sol",
        "__apikey__::lenny::lenny/apikey/jarvis/gpt-6-2-site",
      ]),
    );
    await act(async () => root.render(h("div")));
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "lenny",
          modelId: "claude-opus-4-6",
          onSelect,
        }),
      );
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
    await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="常用收藏"]')!.click());
    const favListbox = document.body.querySelector('[role="listbox"]')!;
    expect(favListbox.textContent).toContain("GPT-6.1 Sol Pool");
    expect(favListbox.textContent).toContain("GPT-6.2 Site");
    expect(favListbox.querySelector('[data-testid="model-picker-unavailable-favorite"]')).toBeNull();
  });

  it("ModelPicker sensitive project hard-blocks both virtual-pool and single-site pure-labor models across tab, search, and favorites (click/Enter/effort) with onSelect=0 and banner, while standard API Key stays selectable", async () => {
    const entries: AcpEntryDescriptor[] = [
      {
        id: "lenny",
        label: "账号网关",
        command: "lenny",
        installed: true,
        managedCatalog: true,
        defaultModelId: "claude-opus-4-6",
        models: [
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", enabled: true } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/openrouter/openai/gpt-6",
            name: "GPT-6 Standard",
            vendor: "OpenRouter",
            group: "OpenRouter",
            familyName: "GPT-6 Standard",
            isApiKeyModel: true,
            apiKeyGroup: "standard",
            enabled: true,
          } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/pure-labor/gpt-6-1-sol",
            name: "GPT-6.1 Sol Pool",
            vendor: "OpenAI",
            group: "纯苦力池",
            familyName: "GPT-6.1 Sol Pool",
            efforts: ["medium", "high"],
            defaultEffort: "medium",
            isApiKeyModel: true,
            enabled: true,
          } as AcpModelDescriptor,
          {
            modelId: "lenny/apikey/jarvis/gpt-6-2-site",
            name: "GPT-6.2 Site",
            vendor: "Jarvis",
            group: "Jarvis",
            familyName: "GPT-6.2 Site",
            efforts: ["low", "high"],
            defaultEffort: "low",
            isApiKeyModel: true,
            apiKeyGroup: "pure_labor",
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
      {
        id: "omp",
        label: "OMP",
        command: "omp",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [
          {
            modelId: "google-ai-ultra/gemini-4-neon",
            name: "Gemini 4 Neon",
            vendor: "Google",
            group: "Google",
            familyName: "Gemini 4 Neon",
            enabled: true,
          } as AcpModelDescriptor,
        ],
      } as AcpEntryDescriptor,
    ];

    localStorage.setItem(
      "syn-model-favorites-v1",
      JSON.stringify([
        `${PURE_LABOR_TAB_ID}::lenny::lenny/apikey/pure-labor/gpt-6-1-sol`,
        "__apikey__::lenny::lenny/apikey/jarvis/gpt-6-2-site",
      ]),
    );

    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        h(ModelPicker, {
          entries,
          entryId: "lenny",
          modelId: "claude-opus-4-6",
          sensitiveProjectReason: "生产敏感项目禁止外部高危纯苦力模型",
          onSelect,
        }),
      );
    });

    const tryBlockedOption = async (labelNeedle: string) => {
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
      const opt = options.find((o) => o.textContent?.includes(labelNeedle));
      expect(opt, `option containing ${labelNeedle}`).toBeTruthy();
      expect(opt!.getAttribute("aria-disabled")).toBe("true");
      // 1) Click option
      await act(async () => opt!.click());
      // 2) ArrowDown & Enter on popover must skip blocked items and never commit selection
      const popover = document.body.querySelector<HTMLElement>('[data-testid="unified-model-picker-popover"]')!;
      await act(async () => {
        popover.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        popover.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      // 3) [12-17 需求改版对齐] 被敏感项目禁用的纯苦力模型不再成为 highlightedFamily，
      //    因此右侧思考程度列不会为其暴露任何可点 radio（若出现非纯苦力 radio 则不会触发当前 blocked 项）。
      const effortRadios = [
        ...document.body.querySelectorAll<HTMLButtonElement>('[data-testid="model-picker-effort-column"] [role="radio"]'),
      ];
      expect(effortRadios).toHaveLength(0);
    };

    // Open menu -> verify PureLaborRailButton is directly grayed/strikethrough & disabled on sensitive project
    // [12-17 需求改版对齐]
    // 旧预期: 敏感项目下仍可点击「纯苦力」Tab 进入内页看提示 banner，并在 Tab 内点击各选项验拦截。
    // 新预期: 12-17 改为侧栏 PureLaborRailButton 直接置灰 + 删除线 + disabled 不可点入（无法切到纯苦力 Tab）；
    //         搜索与常用收藏页仍严禁选中纯苦力，同时验证 OMP 与标准 API Key 在敏感项目下均正常可选。
    // 依据: commit 2d69895 (src/renderer/widgets/ChatCore/ModelPickerLennyToggles.tsx + ModelPicker.tsx)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
    const pureLaborTab = document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-pure-labor-tab"]')!;
    expect(pureLaborTab).toBeTruthy();
    expect(pureLaborTab.disabled).toBe(true);
    expect(pureLaborTab.getAttribute("aria-disabled")).toBe("true");
    expect(pureLaborTab.getAttribute("data-sensitive-disabled")).toBe("true");
    expect(pureLaborTab.className).toContain("line-through");
    await act(async () => pureLaborTab.click());
    expect(pureLaborTab.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.querySelector('[data-testid="model-picker-pure-labor-sensitive-banner"]')).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(0);

    // B) Search: both virtual-pool and single-site blocked on click/Enter/effort
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "gpt-6.");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tryBlockedOption("GPT-6.1 Sol Pool");
    await tryBlockedOption("GPT-6.2 Site");
    expect(onSelect).toHaveBeenCalledTimes(0);

    // Clear search -> C) Favorites: both virtual-pool and single-site blocked on click/Enter/effort
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="常用收藏"]')!.click());
    await tryBlockedOption("GPT-6.1 Sol Pool");
    await tryBlockedOption("GPT-6.2 Site");
    expect(onSelect).toHaveBeenCalledTimes(0);

    // D) OMP remains normally selectable under sensitive project
    const ompTab = document.body.querySelector<HTMLButtonElement>('button[aria-label="OMP"]')!;
    expect(ompTab).toBeTruthy();
    expect(ompTab.disabled).toBe(false);
    await act(async () => ompTab.click());
    const ompOpt = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
      o.textContent?.includes("Gemini 4 Neon"),
    )!;
    expect(ompOpt).toBeTruthy();
    expect(ompOpt.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => ompOpt.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("omp", "google-ai-ultra/gemini-4-neon", undefined);

    // E) Standard API Key model remains normally selectable under sensitive project
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')!.click());
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-testid="model-picker-apikey-tab"]')!.click(),
    );
    const stdOpt = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
      o.textContent?.includes("GPT-6 Standard"),
    )!;
    expect(stdOpt).toBeTruthy();
    await act(async () => stdOpt.click());
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("lenny", "lenny/apikey/openrouter/openai/gpt-6", undefined);
  });
});
