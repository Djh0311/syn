// @vitest-environment happy-dom
import { probeFixture } from "./helpers/nodeProbe";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { KernelSnapshot, type ErrorEnvelope, type TranscriptItem, type TurnUsageRecord } from "../src/shared/protocol";
import { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import { clearComposerDraft, draftStorageKey, getComposerEntry } from "../src/renderer/store/composerEnhancements";
import { BotDraftChatView, ChatView, DraftChatView, clearDraftAttachments } from "../src/renderer/features/chat/ChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { RouteMetadata } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { ContextUsage } from "../src/renderer/widgets/ChatCore/PlanPanel";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { FollowUpQueueBar } from "../src/renderer/widgets/ChatCore/FollowUpQueueBar";
import { BtwAsideCard } from "../src/renderer/widgets/ChatCore/BtwAsideCard";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { RightPanelContext } from "../src/renderer/ui";
import { ensureTestStorage } from "./testStorage";

const nowIso = new Date().toISOString();
const times = { createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso };
const baseEntries = [
  {
    id: "claude",
    label: "Claude",
    command: "claude",
    installed: true,
    automationAllowed: true,
    models: [
      { modelId: "claude-sonnet", name: "Claude Sonnet", contextWindow: 200_000 },
      { modelId: "claude-opus", name: "Claude Opus", contextWindow: 1_000_000 },
    ],
    capabilities: { mcp: true, loadSession: true, cancel: true },
  },
  {
    id: "devin",
    label: "Devin",
    command: "devin",
    installed: true,
    automationAllowed: false,
    models: [{ modelId: "devin-fusion", name: "Devin Fusion" }],
    capabilities: { mcp: false, loadSession: true, cancel: true },
  },
  {
    id: "agy",
    label: "AGY",
    command: "agy",
    installed: true,
    automationAllowed: true,
    models: [{ modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" }],
    capabilities: { mcp: true, loadSession: true, cancel: true },
  },
];

const makeBot = (overrides: Record<string, unknown> = {}) => ({
  botId: "b1",
  name: "总控助理",
  mode: "persistent" as const,
  entryId: "claude",
  modelId: "claude-sonnet",
  recipeFile: "recipes/b1.md",
  allowedCommands: [],
  maxNativeCompacts: 2,
  nativeCompactCount: 0,
  compactTriggerRatio: 0.85,
  postCompactRolloverRatio: 0.8,
  fallbackRolloverRatio: 0.85,
  activeThreadId: "bt",
  previousThreadId: "bt-prev",
  status: "idle" as const,
  createdAt: nowIso,
  updatedAt: nowIso,
  ...overrides,
});

const snapshot = KernelSnapshot.parse({
  epoch: "e1",
  seq: 1,
  machine: { machineId: "n", hostname: "n", displayName: "本机", osKind: "linux" },
  settings: { defaultAgent: "claude", defaultModel: "claude-sonnet" },
  entries: baseEntries,
  projects: [
    { projectId: "sys", machineId: "n", name: "Syn 机器人内部会话", cwd: "/tmp/sys", isSystem: true, ...times },
    { projectId: "p", machineId: "n", name: "业务项目", cwd: "/tmp/p", ...times },
  ],
  threads: [
    { threadId: "t", title: "主对话", projectId: "p", entryId: "claude", modelId: "claude-sonnet", status: "idle", archived: false, ...times },
    {
      threadId: "bt",
      title: "总控助理",
      projectId: "sys",
      entryId: "claude",
      modelId: "claude-sonnet",
      originKind: "bot",
      originId: "b1",
      botId: "b1",
      previousThreadId: "bt-prev",
      status: "idle",
      archived: false,
      ...times,
    },
    {
      threadId: "bt-prev",
      title: "上一段对话",
      projectId: "sys",
      entryId: "claude",
      originKind: "bot",
      originId: "b1",
      botId: "b1",
      status: "idle",
      archived: true,
      ...times,
    },
    {
      threadId: "bt-oneshot",
      title: "单次巡检",
      projectId: "sys",
      entryId: "claude",
      originKind: "bot",
      originId: "b2",
      botId: "b2",
      status: "idle",
      archived: false,
      ...times,
    },
  ],
  bots: [
    makeBot(),
    makeBot({ botId: "b2", name: "巡检机器人", mode: "oneshot", activeThreadId: null, previousThreadId: null }),
  ],
  schedules: [],
  pendingApprovals: [],
  touchedFilesByThread: {
    bt: [{ threadId: "bt", relPath: "src/index.ts", action: "modified", updatedAt: nowIso }],
  },
});

const node: store.NodeView = {
  config: { nodeId: "n", label: "本机", baseUrl: "http://127.0.0.1:1", token: "", isLocal: true },
  status: "online",
  snapshot,
};

const initial = store.useWorkbench.getState();
let root: Root;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearDraftAttachments();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 320, 400));
  vi.spyOn(store, "getWorkflows").mockResolvedValue({
    items: [{ id: "wf1", title: "代码审查", summary: "检查改动", body: "review", source: "user" }],
  } as never);
  vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
  vi.spyOn(store, "governanceClient").mockReturnValue({
    listMcpConnectionRecords: async () => [{ name: "alpha", enabled: true }],
    getQueuedMessages: async () => [],
    request: async () => ({ answer: "**加粗答案** `code`" }),
    sendBotMessage: vi.fn(),
  } as never);
  store.useWorkbench.setState({ ...initial, nodes: { n: node }, selected: { nodeId: "n", threadId: "bt" } }, true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  store.useWorkbench.setState(initial, true);
  document.body.replaceChildren();
  clearDraftAttachments();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (el: ReactNode) => act(async () => root.render(el));
const click = (el?: Element | null) => {
  expect(el).toBeTruthy();
  return act(async () => (el as HTMLElement).click());
};
const type = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (el: Element, init: KeyboardEventInit = {}) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });

describe("v0.2.6 P4: bot reuse, micro-UX & error recovery", () => {
  it("opens full ChatView capabilities to persistent Bot threads (header, toolbar, @/slash, steer, queue, rollover redirect, same-entry model sync)", async () => {
    const steer = vi.spyOn(store, "steerMessageToNode").mockResolvedValue();
    const queue = vi.spyOn(store, "queueMessageToNode").mockResolvedValue();
    const fork = vi.spyOn(store, "forkThread").mockResolvedValue();
    const updateThread = vi.spyOn(store, "updateThread").mockResolvedValue(snapshot.threads[1]);
    const select = vi.spyOn(store, "selectThread").mockResolvedValue();
    const send = vi.spyOn(store, "sendMessageToNode").mockImplementation(async () => {
      // Simulate backend rollover moving bot.activeThreadId to bt-next
      const cur = store.useWorkbench.getState();
      const curSnap = cur.nodes.n.snapshot!;
      store.useWorkbench.setState({
        nodes: {
          n: {
            ...cur.nodes.n,
            snapshot: {
              ...curSnap,
              bots: curSnap.bots.map((b) => (b.botId === "b1" ? { ...b, activeThreadId: "bt-next" } : b)),
            },
          },
        },
      });
    });

    const runningBotThread = { ...snapshot.threads[1], status: "running" as const };
    await render(
      h(
        RightPanelContext.Provider,
        {
          value: {
            open: false,
            toggle: vi.fn(),
            openBots: vi.fn(),
            leftInset: true,
          },
        },
        h(ChatView, { node, thread: runningBotThread, drawer: false, toggleDrawer: vi.fn(), toggleTerminal: vi.fn() }),
      ),
    );

    // Header has leftInset pl-7, bot identity, AND full main chat controls
    const header = document.querySelector("header")!;
    expect(header.className).toContain("pl-7");
    expect(header.textContent).toContain("助手");
    expect(header.textContent).not.toContain("换智能体");
    expect(header.textContent).toContain("终端继续");
    expect(header.querySelector('[title*="终端"]')).toBeTruthy();
    expect(header.querySelector('button[title="打开文件面板：浏览和预览项目文件"]')).toBeNull();
    expect(document.querySelector('button[title="本轮结束后才能归档"]')).toBeNull();
    expect(document.querySelector('[data-testid="copy-clean-markdown-btn"]')).toBeNull();

    // Single-row composer toolbar (permissions, workflows icon, ModelPicker without devin), NO MCP, NO touched-files clutter & NO ThreadContext ("我是谁")
    const composer = document.querySelector("[data-chat-composer]")!;
    expect(composer.querySelector('[aria-label="本对话 MCP"]')).toBeNull();
    expect(composer.querySelector('[aria-label="对话权限模式"]')).toBeTruthy();
    expect(composer.querySelector('[role="combobox"][aria-label="工作流"]')).toBeTruthy();
    expect(composer.querySelector('[title="引用本轮改动的文件"]')).toBeNull();
    expect(composer.textContent).not.toContain("我是谁");

    // Bot threads align with main chat and expose full entry/model selection (F-092)
    await click(composer.querySelector('[data-testid="unified-model-picker-trigger"]'));
    expect(document.querySelector('[role="dialog"], [data-testid="unified-model-picker-popover"]')?.textContent).toContain("Devin");
    await click([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("Claude Opus")));
    // Running thread won't updateThread until idle; verify on idle below

    // Mentions @ and / commands enabled
    const textarea = composer.querySelector("textarea")!;
    await type(textarea, "@");
    expect([...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes("src/index.ts"))).toBe(true);
    await type(textarea, "/");
    expect([...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes("/fork"))).toBe(true);

    // Enter while running = direct steerMessage; Ctrl+Enter = queueMessage
    await type(textarea, "立即插话内容");
    await press(textarea, {});
    expect(steer).toHaveBeenCalledWith("n", "bt", "立即插话内容", "claude", "claude-opus");
    await type(textarea, "排队消息");
    await press(textarea, { ctrlKey: true });
    expect(queue).toHaveBeenCalledWith("n", "bt", "排队消息", "claude", "claude-opus");

    // Idle persistent bot: same-entry model select syncs thread + bot via updateThread; send follows rollover redirect
    const idleBotThread = { ...snapshot.threads[1], status: "idle" as const };
    await render(h(ChatView, { node, thread: idleBotThread, drawer: false, toggleDrawer: vi.fn() }));
    await click(document.querySelector('[data-testid="unified-model-picker-trigger"]'));
    await click([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes("Claude Opus")));
    expect(updateThread).toHaveBeenCalledWith("n", "bt", { modelId: "claude-opus" });

    // /fork works on bot thread
    const taIdle = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await type(taIdle, "/fork");
    await press(taIdle, {});
    expect(fork).toHaveBeenCalledWith("bt", expect.any(String));

    // Send on idle persistent bot follows rollover redirect to bt-next
    await type(taIdle, "触发换窗");
    await press(taIdle, {});
    expect(send).toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith("n", "bt-next");
  });

  it("shows waiting_approval placeholder, routes oneshot/archived bots to submitBotMessage with workflows, and equips BotDraftChatView", async () => {
    const waitingThread = { ...snapshot.threads[1], status: "waiting_approval" as const };
    await render(h(ChatView, { node, thread: waitingThread, drawer: false, toggleDrawer: vi.fn() }));
    expect(document.querySelector("textarea")?.getAttribute("placeholder")).toBe("当前正在等待上方确认卡批准；回车可补充插话");

    const clientSendBot = vi.fn().mockResolvedValue({ bot: snapshot.bots[1], thread: { ...snapshot.threads[3], threadId: "bt-new" }, runId: "r", queued: false, deduplicated: false });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
      sendBotMessage: clientSendBot,
    } as never);
    const select = vi.spyOn(store, "selectThread").mockResolvedValue();

    // Oneshot bot with workflow selected forwards workflowIds
    store.setThreadWorkflows("n:bt-oneshot", ["wf1"]);
    await render(h(ChatView, { node, thread: snapshot.threads[3], drawer: false, toggleDrawer: vi.fn() }));
    const ta = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await type(ta, "执行单次任务");
    await press(ta, {});
    expect(clientSendBot).toHaveBeenCalledWith(
      "b2",
      expect.objectContaining({ text: "执行单次任务", workflowIds: ["wf1"] }),
    );
    expect(select).toHaveBeenCalledWith("n", "bt-new");

    // BotDraftChatView has WorkflowPicker, PermissionPicker, mentions, TerminalToggle, leftInset, and DraftChatView has leftInset
    store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b1", text: "" } });
    function BotDraftHost() {
      const draft = store.useWorkbench((s) => s.draftBotChat)!;
      return h(
        RightPanelContext.Provider,
        { value: { open: false, toggle: vi.fn(), openBots: vi.fn(), leftInset: true } },
        h(BotDraftChatView, { draft, openBots: vi.fn() }),
      );
    }
    await render(h(BotDraftHost));
    expect(document.querySelector('[data-testid="bot-draft-chat-view"] header')!.className).toContain("pl-7");
    expect(document.querySelector('[aria-label="对话权限模式"]')).toBeTruthy();
    expect(document.querySelector('[role="combobox"][aria-label="工作流"]')).toBeTruthy();
    expect(document.body.textContent).toContain("查看上一段对话记录");
    expect(document.querySelector('[title*="终端"]')).toBeTruthy();
    await type(document.querySelector("textarea")!, "@");
    expect([...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes("主对话"))).toBe(true);

    await render(
      h(
        RightPanelContext.Provider,
        { value: { open: false, toggle: vi.fn(), openBots: vi.fn(), leftInset: true } },
        h(DraftChatView, { draft: { draftId: "d1", nodeId: "n", projectId: "p", entryId: "claude", modelId: "claude-sonnet", text: "" } }),
      ),
    );
    expect(document.querySelector('[data-testid="draft-chat-view"] header')!.className).toContain("pl-7");
  });

  it("upgrades BotShortcut with WorkflowPicker, file/image attachment support, and transcript scroll without forced scrollTo", async () => {
    const scrollToSpy = vi.spyOn(HTMLElement.prototype, "scrollTo");
    const items: TranscriptItem[] = [
      { type: "user", threadId: "bt", itemId: "u1", text: "旧问题", createdAt: nowIso },
      { type: "assistant", threadId: "bt", itemId: "a1", text: "旧回答", status: "completed", createdAt: nowIso },
    ];
    store.useWorkbench.setState({ botItemsByThread: { "n:bt": items } });
    await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    const panel = document.querySelector('[aria-label="机器人常驻面板"]')!;
    expect(panel.querySelector('[role="combobox"][aria-label="工作流"]')).toBeTruthy();
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Dropping a PDF attachment adds a capsule instead of showing unsupported-attachment error
    const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    const dropEvt = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvt, "dataTransfer", { value: { getData: () => "", files: [pdf] } });
    await act(async () => {
      panel.querySelector("textarea")!.dispatchEvent(dropEvt);
    });
    expect(panel.querySelector('[data-attachment-capsule="report.pdf"]')).toBeTruthy();
    expect(panel.textContent).not.toContain("当前输入框不支持添加文件附件");
  });

  it("removes obsolete allowedCommands field from BotSidebarPane editor", async () => {
    await render(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("新建助手")));
    expect(document.body.textContent).not.toContain("允许运行的命令");
    expect(document.querySelector('textarea[name="allowedCommands"]')).toBeNull();
  });

  it("renders assistant reply time/duration even without route/usage, compact K/M/B tokens with breakdown tooltip, user hover time, and formatted process duration", async () => {
    const pastIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const procStartIso = new Date(Date.now() - 150_000).toISOString();
    const items: TranscriptItem[] = [
      { type: "user", threadId: "t", itemId: "u1", text: "问个问题", createdAt: pastIso },
      { type: "thought", threadId: "t", itemId: "th1", text: "思考", createdAt: procStartIso },
      { type: "tool_call", threadId: "t", itemId: "tc1", toolCallId: "tc1", title: "读文件", status: "completed", createdAt: nowIso } as never,
      { type: "assistant", threadId: "t", itemId: "a1", text: "纯文本回复", status: "completed", durationMs: 150_000, createdAt: nowIso },
      { type: "user", threadId: "t", itemId: "u2", text: "第二个问题", createdAt: nowIso },
      { type: "assistant", threadId: "t", itemId: "a2", text: "流式输出中", status: "streaming", createdAt: nowIso },
    ];
    await render(h(ChatTranscript, { items, nodeId: "n", projectId: "p", threadId: "t" }));

    // Process group omits intermediate timestamps/duration; only final reply footer shows clean time · duration · token
    const processEl = document.querySelector("[data-chat-process]")!;
    expect(processEl.textContent).toContain("已处理 · 1 步");
    expect(processEl.textContent).not.toContain("150s");

    // User bubble shows light message time in hover bar
    const userEl = document.querySelector('[data-chat-role="user"]')!;
    expect(userEl.textContent).toMatch(/\d{2}\/\d{2} \d{2}:\d{2}/);

    // Pure-text completed assistant reply shows concise time · duration; streaming does not
    const a1 = document.querySelector('[data-item-id="a1"]')!;
    expect(a1.textContent).toContain("2m 30s");
    expect(a1.textContent).not.toContain("用时");
    expect(a1.textContent).toMatch(/\d{2}\/\d{2} \d{2}:\d{2}/);
    const a2 = document.querySelector('[data-item-id="a2"]')!;
    expect(a2.textContent).not.toContain("2m 30s");

    // Compact K / M / B tokens with detailed breakdown tooltip
    const baseUsage = {
      id: "u1",
      recordedAt: nowIso,
      threadId: "t",
      projectId: "p",
      entryId: "claude",
      provider: "anthropic",
      model: "claude",
      effort: null,
      account: null,
      accountAlias: null,
      accountWhy: null,
      routeSource: null,
      failoverFrom: null,
      usageStatus: "measured" as const,
      inputTokens: 1_200_000,
      outputTokens: 300_000,
      cacheReadTokens: 900_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1_500_000,
      estimatedUsd: 1.25,
      unitPrice: null,
      status: "ok" as const,
      durationMs: 65_000,
      retryCount: 0,
    } satisfies TurnUsageRecord;

    await render(h(RouteMetadata, { usage: { ...baseUsage, totalTokens: 12_400 }, createdAt: nowIso, status: "completed" }));
    expect(document.body.textContent).toContain("12.4K Token");

    await render(h(RouteMetadata, { usage: baseUsage, createdAt: nowIso, status: "completed" }));
    const metaEl = document.querySelector("p")!;
    expect(metaEl.textContent).toContain("1.5M Token");
    expect(metaEl.textContent).toContain("1m 5s");
    expect(metaEl.textContent).not.toContain("用时");
    expect(metaEl.title).toContain("1,500,000 Token");
    expect(metaEl.title).toContain("缓存命中 900,000");

    await render(h(RouteMetadata, { usage: { ...baseUsage, totalTokens: 1_500_000_000 }, createdAt: nowIso, status: "completed" }));
    expect(document.body.textContent).toContain("1.5B Token");
  });

  it("shows ContextUsage percentage + >=80% quick menu, folds TurnScrubber attachments, and avoids LiveProgress timer jump on retry", async () => {
    const onCompact = vi.fn();
    const onHandoff = vi.fn();
    await render(h(ContextUsage, { used: 85_000, size: 100_000, onCompact, onHandoff }));
    expect(document.body.textContent).toContain("85%");
    await click(document.querySelector("button[aria-haspopup='menu']"));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("压缩上下文 (/compact)");
    await click([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("交接新开")));
    expect(onHandoff).toHaveBeenCalledOnce();

    // v0.2.9: LiveProgress bar above composer was removed to keep chat clean
    store.useWorkbench.setState({
      items: [{ type: "user", threadId: "t", itemId: "u-old", text: "运行中问题", createdAt: new Date(Date.now() - 45_000).toISOString() }],
    });
    await render(
      h(ChatView, {
        node,
        thread: { ...snapshot.threads[0], status: "running" } as never,
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    expect(document.querySelector('[data-testid="live-progress"]')).toBeNull();

    // TurnScrubber folds pure-image message to [图片 ×1] and shifts ChatView history bar when sticky
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 300, 400);
    const uEl = document.createElement("div");
    uEl.setAttribute("data-chat-role", "user");
    uEl.dataset.itemId = "img-only";
    uEl.getBoundingClientRect = () => new DOMRect(0, 20, 300, 40); // bottom 60 < top 100 => sticky
    scroller.appendChild(uEl);
    const scrubberItems: TranscriptItem[] = [
      {
        type: "user",
        threadId: "t",
        itemId: "img-only",
        text: "@.syn/attachments/image.png\n请看图片",
        createdBy: "syn-legacy-attachment-compat",
        attachments: [{ relPath: ".syn/attachments/image.png", mimeType: "image/png", sizeBytes: 10 }],
        createdAt: nowIso,
      },
      { type: "user", threadId: "t", itemId: "u2", text: "二", createdAt: nowIso },
      { type: "user", threadId: "t", itemId: "u3", text: "三", createdAt: nowIso },
    ];
    await render(
      h(
        "div",
        { className: "relative h-96" },
        h(TurnScrubber, { items: scrubberItems, scroll: { current: scroller } }),
      ),
    );
    const sticky = document.querySelector('[data-testid="sticky-prompt"]')!;
    expect(sticky.textContent).toBe("请看图片");
    // Pure image without text falls back to [图片 ×1]
    await render(
      h(
        "div",
        { className: "relative h-96" },
        h(TurnScrubber, {
          items: [
            {
              type: "user",
              threadId: "t",
              itemId: "img-only",
              text: "",
              attachments: [{ relPath: "photo.png", mimeType: "image/png", sizeBytes: 10 }],
              createdAt: nowIso,
            },
            scrubberItems[1],
            scrubberItems[2],
          ],
          scroll: { current: scroller },
        }),
      ),
    );
    expect(document.querySelector('[data-testid="sticky-prompt"]')!.textContent).toBe("[图片 ×1]");
    const tick = document.querySelector<HTMLButtonElement>('nav[aria-label="用户消息刻度"] button')!;
    await act(async () => {
      tick.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip.className).toContain("fixed");
    expect(tooltip.className).toContain("w-72");
    expect(tooltip.className).toContain("h-28");
    expect(tooltip.className).toContain("max-w-[calc(100vw-16px)]");
  });

  it("renders ErrorEnvelope one-click recovery actions and hides fresh-session resume for AGY load_error", async () => {
    const startNew = vi.spyOn(store, "startNewChat").mockReturnValue(true);
    const agyLoadErrThread = { ...snapshot.threads[0], entryId: "agy", status: "load_error" as const, loadErrorMessage: "AGY 会话绑定账号不可用" };
    await render(h(ChatView, { node, thread: agyLoadErrThread, drawer: false, toggleDrawer: vi.fn() }));
    expect(document.body.textContent).not.toContain("新开会话续聊");
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "新建对话"));
    expect(startNew).toHaveBeenCalledWith({ nodeId: "n", projectId: "p", fresh: true });

    const refresh = vi.spyOn(store, "refreshModels").mockResolvedValue(baseEntries[0] as never);
    const openLogin = vi.spyOn(store, "openClaudeLoginTerminal").mockResolvedValue({} as never);
    const openGateway = vi.fn();

    const makeErrorItems = (action: ErrorEnvelope["action"], source: ErrorEnvelope["source"] = "upstream"): TranscriptItem[] => [
      {
        type: "user",
        threadId: "t",
        itemId: "u1",
        text: "请帮我分析",
        attachments: [{ relPath: "pic.png", mimeType: "image/png", sizeBytes: 10 }],
        createdAt: nowIso,
      },
      {
        type: "system_error",
        threadId: "t",
        itemId: "e1",
        message: "本轮失败",
        errorEnvelope: {
          category: "unknown",
          source,
          redactedText: "本轮失败",
          action,
          callId: "call-1",
        },
        createdAt: nowIso,
      },
    ];
    const errThread = { ...snapshot.threads[0], status: "error" as const, errorMessage: "本轮失败" };

    // 1. choose_model
    store.useWorkbench.setState({ items: makeErrorItems("choose_model") });
    await render(h(ChatView, { node, thread: errThread, drawer: false, toggleDrawer: vi.fn(), onOpenGatewaySettings: openGateway }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "刷新并重选模型"));
    expect(refresh).toHaveBeenCalledWith("n", "claude");

    // 2. reauthenticate (Claude -> terminal login; gateway -> onOpenGatewaySettings)
    store.useWorkbench.setState({ items: makeErrorItems("reauthenticate") });
    await render(h(ChatView, { node, thread: errThread, drawer: false, toggleDrawer: vi.fn(), onOpenGatewaySettings: openGateway }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "去终端登录"));
    expect(openLogin).toHaveBeenCalledWith("n", { projectId: "p" });

    store.useWorkbench.setState({ items: makeErrorItems("reauthenticate", "gateway") });
    await render(h(ChatView, { node, thread: { ...errThread, entryId: "lenny" }, drawer: false, toggleDrawer: vi.fn(), onOpenGatewaySettings: openGateway }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "去账号管理重新登录"));
    expect(openGateway).toHaveBeenCalledTimes(1);

    // 3. switch_account
    store.useWorkbench.setState({ items: makeErrorItems("switch_account", "gateway") });
    await render(h(ChatView, { node, thread: errThread, drawer: false, toggleDrawer: vi.fn(), onOpenGatewaySettings: openGateway }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "查看分流与换号"));
    expect(openGateway).toHaveBeenCalledTimes(2);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "换智能体交接"));
    const switchHandoffDialog = document.querySelector('[role="dialog"][aria-label="换智能体继续"]');
    expect(switchHandoffDialog).toBeTruthy();
    expect(switchHandoffDialog?.querySelector('[data-testid="handoff-context-preview"]')).toBeTruthy();
    expect(switchHandoffDialog?.querySelector('[aria-label="确认交接"]')).toBeTruthy();
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "取消交接"));
    expect(document.querySelector('[role="dialog"][aria-label="换智能体继续"]')).toBeNull();
    expect(document.querySelector('[data-testid="handoff-context-preview"]')).toBeNull();

    // 4. remove_image
    store.useWorkbench.setState({ items: makeErrorItems("remove_image") });
    await render(h(ChatView, { node, thread: errThread, drawer: false, toggleDrawer: vi.fn() }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "退回输入框移除图片"));
    expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("请帮我分析");
    expect(document.querySelector('button[aria-label^="移除 "]')).toBeNull();

    // 5. revise_request
    store.useWorkbench.setState({ draftsByThread: { "n:t": "" }, items: makeErrorItems("revise_request") });
    await render(h(ChatView, { node, thread: errThread, drawer: false, toggleDrawer: vi.fn() }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "填入输入框修改"));
    expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("请帮我分析");
    expect(document.querySelector('button[aria-label="移除 pic.png"]')).toBeTruthy();
  });

  it("styles FollowUpQueueBar with Btn, renders Markdown & copy in BtwAsideCard, and formats ModelPicker context badges via formatCompactTokens", async () => {
    await render(
      h(FollowUpQueueBar, {
        queuedMessages: [{ requestId: "r1", runId: "r1", text: "追问一", workflowIds: [], referencedThreadIds: [] }],
        change: vi.fn(async () => {}),
      }),
    );
    const buttons = [...document.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    expect(buttons.every((b) => b.className.includes("inline-flex"))).toBe(true);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render(h(BtwAsideCard, { nodeId: "n", threadId: "t", question: "端口", close: vi.fn() }));
    const aside = document.querySelector('[aria-label="旁白快问"]')!;
    expect(aside.querySelector("strong")?.textContent).toContain("旁白 · 端口");
    expect(aside.querySelector(".markdown strong")?.textContent).toBe("加粗答案");
    await click(aside.querySelector('[aria-label="复制旁白"]'));
    expect(writeText).toHaveBeenCalledWith("**加粗答案** `code`");

    await render(
      h(ModelPicker, {
        entries: [baseEntries[0] as never],
        entryId: "claude",
        modelId: "claude-sonnet",
        onSelect: vi.fn(),
      }),
    );
    await click(document.querySelector('[data-testid="unified-model-picker-trigger"]'));
    const popoverText = document.querySelector('[data-testid="unified-model-picker-popover"]')!.textContent!;
    expect(popoverText).toContain("200K");
    expect(popoverText).toContain("1M");
  });

  it("BotShortcut steers/queues running bot thread through real store/HTTP even when main window selects another thread", async () => {
    vi.spyOn(RemoteSocketCoordinator.prototype, "start").mockImplementation(() => {});
    const toastError = vi.spyOn(toast, "error");
    const realNodeId = "real-bot-shortcut-node";
    const realConfig = {
      nodeId: realNodeId,
      label: "实测节点",
      baseUrl: "http://127.0.0.1:39999",
      token: "tok",
      isLocal: false,
    };
    const runningBotThread = { ...snapshot.threads[1], status: "running" as const };
    let currentThreads = snapshot.threads.map((t) => (t.threadId === "bt" ? runningBotThread : t));
    const currentSnapshot = () =>
      KernelSnapshot.parse({
        ...snapshot,
        threads: currentThreads,
      });

    const requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ method, path: url.pathname, body });

      if (url.pathname === "/api/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            machine: snapshot.machine,
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/snapshot") {
        return new Response(JSON.stringify(currentSnapshot()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/workflows") {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/threads/bt" && method === "GET") {
        return new Response(
          JSON.stringify({
            thread: currentThreads.find((t) => t.threadId === "bt"),
            items: [],
            pendingApprovals: [],
            touchedFiles: [],
            epoch: "e1",
            seq: 1,
            hasMoreBefore: false,
            totalItems: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/threads/bt/steer" && method === "POST") {
        return new Response(JSON.stringify({ thread: runningBotThread, runId: "r-steer", deduplicated: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/threads/bt/queue" && method === "POST") {
        return new Response(
          JSON.stringify({ thread: runningBotThread, runId: "r-queue", deduplicated: false, queued: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/bots/b1/messages" && method === "POST") {
        return new Response(
          JSON.stringify({
            bot: snapshot.bots[0],
            thread: snapshot.threads[1],
            runId: "r-bot",
            queued: false,
            deduplicated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    window.synDesktop = {
      getBootstrap: async () => ({ nodes: [realConfig] }),
      saveNodes: vi.fn().mockResolvedValue(undefined),
      deleteNode: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.synDesktop;
    vi.spyOn(RemoteKernelClient.prototype, "probeConnectionWithSnapshot").mockImplementation(probeFixture);

    try {
      await store.addNode(realConfig);
      store.useWorkbench.setState((s) => ({
        nodes: {
          [realNodeId]: { ...s.nodes[realNodeId], status: "online", snapshot: currentSnapshot() },
        },
        // Main window selects ordinary thread "t", NOT bot thread "bt".
        selected: { nodeId: realNodeId, threadId: "t" },
      }));

      await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
      const textarea = document.querySelector<HTMLTextAreaElement>(
        '[aria-label="机器人常驻面板"] textarea[aria-label="给机器人发消息"]',
      )!;

      // Enter while running => real steerMessageToNode HTTP POST to thread "bt"
      await type(textarea, "右栏插话内容");
      await press(textarea, {});
      expect(requests.some((r) => r.method === "POST" && r.path === "/api/threads/bt/steer" && r.body?.text === "右栏插话内容")).toBe(true);

      // Ctrl+Enter while running => real queueMessageToNode HTTP POST to thread "bt"
      await type(textarea, "右栏排队内容");
      await press(textarea, { ctrlKey: true });
      expect(requests.some((r) => r.method === "POST" && r.path === "/api/threads/bt/queue" && r.body?.text === "右栏排队内容")).toBe(true);

      // When bot thread is idle => normal Enter routes via sendBotMessage
      currentThreads = snapshot.threads;
      store.useWorkbench.setState((s) => ({
        nodes: {
          [realNodeId]: { ...s.nodes[realNodeId], status: "online", snapshot: currentSnapshot() },
        },
      }));
      await render(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
      await type(textarea, "右栏空闲发送");
      await press(textarea, {});
      expect(requests.some((r) => r.method === "POST" && r.path === "/api/bots/b1/messages" && r.body?.text === "右栏空闲发送")).toBe(true);
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      await store.removeNode(realNodeId).catch(() => {});
      delete window.synDesktop;
    }
  });

  it("routes stale non-archived persistent bot thread messages via sendBotMessage, preserves draft on ContextUsage menu, and clears BotDraftChatView composer cache on send", async () => {
    // 1. Stale unarchived persistent bot thread (bot.activeThreadId !== threadId) routes via submitBotMessage/sendBotMessage
    const send = vi.spyOn(store, "sendMessageToNode").mockResolvedValue();
    const select = vi.spyOn(store, "selectThread").mockResolvedValue();
    const submitBot = vi.spyOn(store, "submitBotMessage").mockResolvedValue({
      bot: snapshot.bots[0],
      thread: snapshot.threads[1],
      runId: "r-active",
      queued: false,
      deduplicated: false,
    });
    const staleBotThread = {
      ...snapshot.threads[1],
      threadId: "bt-stale",
      archived: false,
      status: "idle" as const,
    };
    store.useWorkbench.setState({ selected: { nodeId: "n", threadId: "bt-stale" } });
    await render(h(ChatView, { node, thread: staleBotThread, drawer: false, toggleDrawer: vi.fn() }));
    const staleTextarea = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await type(staleTextarea, "在旧线程继续问");
    await press(staleTextarea, {});
    expect(send).not.toHaveBeenCalled();
    expect(submitBot).toHaveBeenCalledWith("n", "b1", "在旧线程继续问");
    expect(select).toHaveBeenCalledWith("n", "bt");

    // 2. ContextUsage quick menu (compact / handoff) preserves existing unsent composer draft, while typed /compact still clears it
    const compact = vi.spyOn(store, "compactThread").mockResolvedValue({ ok: true, supported: true });
    const highUsageThread = { ...snapshot.threads[0], usageUsed: 85_000, usageSize: 100_000 };
    clearComposerDraft("n:t");
    store.useWorkbench.setState({
      selected: { nodeId: "n", threadId: "t" },
      draftsByThread: { "n:t": "" },
    });
    const { FloatingActionCard } = await import("../src/renderer/widgets/AppShell/FloatingActionCard");
    await render(
      h(
        "div",
        null,
        h(ChatView, { node, thread: highUsageThread, drawer: false, toggleDrawer: vi.fn() }),
        h(FloatingActionCard, {
          threadInfo: {
            threadId: "t",
            usageUsed: highUsageThread.usageUsed,
            usageSize: highUsageThread.usageSize,
            canActOnContext: true,
          },
        }),
      ),
    );
    const chatTa = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await type(chatTa, "保留这段未发送草稿");
    await click(document.querySelector('[data-testid="composer-context-usage"] button[aria-haspopup="menu"]'));
    await click([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("压缩上下文")));
    expect(compact).toHaveBeenCalledWith("t");
    expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("保留这段未发送草稿");

    await click(document.querySelector('[data-testid="composer-context-usage"] button[aria-haspopup="menu"]'));
    await click([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("交接新开")));
    const usageHandoffDialog = document.querySelector('[role="dialog"][aria-label="换智能体继续"]');
    expect(usageHandoffDialog).toBeTruthy();
    expect(usageHandoffDialog?.querySelector('[data-testid="handoff-context-preview"]')).toBeTruthy();
    expect(usageHandoffDialog?.querySelector('[aria-label="确认交接"]')).toBeTruthy();
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "取消交接"));
    expect(document.querySelector('[role="dialog"][aria-label="换智能体继续"]')).toBeNull();
    expect(document.querySelector('[data-testid="handoff-context-preview"]')).toBeNull();
    expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("保留这段未发送草稿");

    const restored = document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    expect(restored.value).toBe("保留这段未发送草稿");
    await type(restored, "/compact");
    await press(restored, {});
    expect(compact).toHaveBeenCalledTimes(2);
    expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("");
    clearComposerDraft("n:t");

    // 3. BotDraftChatView clears composerEnhancements draft (text, workflows, refs) after successful send
    const botDraftKey = "bot-draft:n:b1";
    clearComposerDraft(botDraftKey);
    const clientSendBot = vi.fn().mockResolvedValue({
      bot: snapshot.bots[0],
      thread: snapshot.threads[1],
      runId: "r-draft",
      queued: false,
      deduplicated: false,
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: async () => [],
      getQueuedMessages: async () => [],
      sendBotMessage: clientSendBot,
    } as never);

    function BotDraftHost() {
      const draft = store.useWorkbench((s) => s.draftBotChat);
      return draft ? h(BotDraftChatView, { draft, openBots: vi.fn() }) : null;
    }

    store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b1", text: "" } });
    await render(h(BotDraftHost));
    const draftTa = document.querySelector<HTMLTextAreaElement>('[data-testid="bot-draft-chat-view"] textarea')!;
    store.setThreadWorkflows(botDraftKey, ["wf1"]);
    store.setThreadReferences(botDraftKey, ["t"]);
    await type(draftTa, "草稿首句");
    await press(draftTa, {});
    expect(clientSendBot).toHaveBeenCalledWith(
      "b1",
      expect.objectContaining({ text: "草稿首句", workflowIds: ["wf1"], referencedThreadIds: ["t"] }),
    );
    expect(getComposerEntry(botDraftKey).draft).toBeUndefined();
    expect(localStorage.getItem(draftStorageKey(botDraftKey))).toBeNull();

    // Reopening BotDraftChatView must start fresh without refilling the sent draft
    store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b1", text: "" } });
    await render(h(BotDraftHost));
    const reopenedTa = document.querySelector<HTMLTextAreaElement>('[data-testid="bot-draft-chat-view"] textarea')!;
    expect(reopenedTa.value).toBe("");
    expect(store.useWorkbench.getState().selectedWorkflowIdsByKey[botDraftKey] ?? []).toEqual([]);
    expect(store.useWorkbench.getState().referencedIdsByKey[botDraftKey] ?? []).toEqual([]);
    clearComposerDraft(botDraftKey);
  });
});

describe("助手权限跟着收到下一句的会话", () => {
  function setupBot(canSelect = true) {
    const snap = KernelSnapshot.parse({
      ...snapshot,
      projects: snapshot.projects.map(p => ({ ...p, defaultPermissionMode: p.isSystem ? "ask" : "auto" })),
      bots: snapshot.bots.map(b => ({ ...b, projectId: "p", supportsMessagePermission: canSelect ? true : undefined })),
      threads: snapshot.threads.map(t => t.threadId === "bt" ? { ...t, permissionMode: "bypass", effectivePermissionMode: "bypass" } : t),
    });
    const view = { ...node, snapshot: snap };
    store.useWorkbench.setState({ nodes: { n: view }, selected: { nodeId: "n", threadId: "bt-oneshot" } });
    const update = vi.spyOn(store, "updateThreadPermissionMode").mockResolvedValue(undefined as never);
    const select = vi.spyOn(store, "selectThread").mockResolvedValue();
    const receipt = { bot: snap.bots[1], thread: { ...snap.threads[3], threadId: "bt-new" }, runId: "r", queued: false, deduplicated: false };
    const plain = vi.spyOn(store, "submitBotMessage").mockResolvedValue(receipt);
    const extras = vi.mocked(store.governanceClient("n").sendBotMessage).mockResolvedValue(receipt);
    return { view, update, select, plain, extras };
  }
  function BotHost() {
    const draft = store.useWorkbench(s => s.draftBotChat);
    return draft ? h(BotDraftChatView, { draft, openBots: vi.fn() }) : null;
  }
  const picker = () => document.querySelector('[aria-label="对话权限模式"]');
  const input = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
  async function choose(label: string) {
    await click(picker());
    await click([...document.querySelectorAll('[role="option"]')].find(e => e.textContent?.includes(label)));
  }
  it("在单次助手点权限，旧会话不被改写，工作流和权限一起提交", async () => {
    const { view, update, extras } = setupBot();
    store.setThreadWorkflows("n:bt-oneshot", ["wf1"]);
    await render(h(ChatView, { node: view, thread: view.snapshot.threads[3], drawer: false, toggleDrawer: vi.fn() }));
    await choose("完全访问");
    expect(update).not.toHaveBeenCalled();
    await type(input(), "巡检");
    await press(input());
    expect(extras).toHaveBeenCalledWith("b2", expect.objectContaining({ text: "巡检", workflowIds: ["wf1"], permissionMode: "bypass" }));
  });
  it("助手新草稿用业务项目的默认档，首句提交失败保留原文和选择，重试无需先启动后补权限", async () => {
    const { update, plain, select } = setupBot();
    store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b2", text: "" } });
    await render(h(BotHost));
    expect(picker()?.textContent).toContain("自动");
    await choose("每步都问");
    await type(input(), "只核对");
    plain.mockRejectedValueOnce(new Error("助手权限保存失败"));
    await press(input());
    expect(plain).toHaveBeenCalledWith("n", "b2", "只核对", undefined, undefined, "ask");
    expect(input().value).toBe("只核对");
    expect(picker()?.textContent).toContain("每步都问");
    expect(select).not.toHaveBeenCalled();
    await press(input());
    expect(plain).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith("n", "bt-new");
  });
  it("从归档段切到仍活跃的常驻助手，显示真实继任会话权限且允许调整", async () => {
    const { view, update, plain } = setupBot();
    store.useWorkbench.setState({ selected: { nodeId: "n", threadId: "bt-prev" } });
    await render(h(ChatView, { node: view, thread: view.snapshot.threads[2], drawer: false, toggleDrawer: vi.fn() }));
    expect(picker()?.textContent).toContain("完全访问");
    await choose("每步都问");
    await type(input(), "查历史");
    await press(input());
    expect(plain).toHaveBeenCalledWith("n", "b1", "查历史", undefined, undefined, "ask");
    expect(update).not.toHaveBeenCalled();
  });
  it("旧节点照常接收默认消息，显式指定首轮权限则留住草稿", async () => {
    const { plain, update } = setupBot(false);
    store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b2", text: "" } });
    await render(h(BotHost));
    await choose("完全访问");
    await type(input(), "不要先发");
    await press(input());
    expect(plain).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(input().value).toBe("不要先发");
    await act(async () => store.useWorkbench.setState({ draftBotChat: { nodeId: "n", botId: "b1", text: "照常" } }));
    await press(input());
    expect(plain).toHaveBeenCalledTimes(1);
    expect(plain.mock.calls[0].slice(0, 3)).toEqual(["n", "b1", "照常"]);
  });
});
