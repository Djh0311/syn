// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { BotDraftChatView } from "../src/renderer/features/chat/BotDraftChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { ComposerPopover, collectMentionThreads, detectTriggerToken } from "../src/renderer/widgets/ChatCore/ComposerPopover";
import { DraftChatView } from "../src/renderer/features/chat/DraftChatView";
import { THINKING_PREVIEW_STORAGE_KEY, ThinkingPreview } from "../src/renderer/widgets/ChatCore/ThinkingPreview";
import { RightPanelContext } from "../src/renderer/ui";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-08T12:00:00.000Z";
const t1Min = "2026-12-08T11:59:00.000Z";
const t10Min = "2026-12-08T11:50:00.000Z";
const t1Hour = "2026-12-08T11:00:00.000Z";

function makeSnapshot(overrides: Partial<KernelSnapshot> = {}): KernelSnapshot {
  return KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: { machineId: "n-mac", hostname: "mac", displayName: "Mac", osKind: "mac" },
    settings: { defaultAgent: "agy", defaultModel: "claude-opus-4-6" },
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        models: [{ modelId: "claude-opus-4-6", name: "Claude Opus 4.6" }],
        capabilities: { mcp: true, loadSession: true, cancel: true },
      },
    ],
    projects: [
      { projectId: "p-cur", machineId: "n-mac", name: "Syn 核心架构", cwd: "/tmp/syn", createdAt: t1Hour, updatedAt: t1Hour },
      { projectId: "p-other", machineId: "n-mac", name: "文档整理", cwd: "/tmp/docs", createdAt: t1Hour, updatedAt: t1Hour },
      { projectId: "p-sys", machineId: "n-mac", name: "默认工作区", cwd: "/tmp/sys", isSystem: true, createdAt: t1Hour, updatedAt: t1Hour },
    ],
    bots: [
      {
        botId: "b-master",
        name: "总控助理",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        mode: "persistent",
        activeThreadId: "t-bot",
        recipeFile: "b-master.md",
        maxNativeCompacts: 1,
        compactTriggerRatio: 0.75,
        postCompactRolloverRatio: 0.85,
        fallbackRolloverRatio: 0.9,
        nativeCompactCount: 0,
        status: "idle",
        createdAt: t1Hour,
        updatedAt: t1Hour,
      },
    ],
    threads: [
      {
        threadId: "t-cur-active",
        projectId: "p-cur",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        title: "当前活跃对话",
        status: "idle",
        archived: false,
        createdAt: t1Hour,
        updatedAt: t1Hour,
        lastActivityAt: t1Hour,
      },
      {
        threadId: "t-cur-older",
        projectId: "p-cur",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        title: "v0.2.9 架构重构清单",
        status: "idle",
        archived: false,
        createdAt: t1Hour,
        updatedAt: t10Min,
        lastActivityAt: t10Min,
      },
      {
        threadId: "t-other-newer",
        projectId: "p-other",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        title: "其他项目最新对话",
        status: "idle",
        archived: false,
        createdAt: t1Hour,
        updatedAt: t1Min,
        lastActivityAt: t1Min,
      },
      {
        threadId: "t-bot",
        projectId: "p-sys",
        originKind: "bot",
        originId: "b-master",
        botId: "b-master",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        title: "总控助理日常汇报",
        status: "idle",
        archived: false,
        createdAt: t1Hour,
        updatedAt: t10Min,
        lastActivityAt: t10Min,
      },
      {
        threadId: "t-sys-internal",
        projectId: "p-sys",
        originKind: "user",
        entryId: "agy",
        title: "不应出现的系统内部对话",
        status: "idle",
        archived: false,
        createdAt: t1Hour,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
      },
      {
        threadId: "t-archived",
        projectId: "p-cur",
        entryId: "agy",
        title: "已归档旧方案",
        status: "idle",
        archived: true,
        createdAt: t1Hour,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
      },
    ],
    pendingApprovals: [],
    touchedFilesByThread: {},
    ...overrides,
  });
}

let root: ReturnType<typeof createRoot>;
const initial = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  localStorage.clear();
  vi.spyOn(store, "governanceClient").mockReturnValue({
    getWorkflows: async () => ({ items: [] }),
    getMemoryState: async () => ({
      startupContext: { content: "我是谁", charCount: 3, verificationHint: "hint" },
    }),
    getThreadContextState: async () => ({ enabled: true, applied: false }),
    getQueuedMessages: async () => [],
    getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    sendBotMessage: vi.fn().mockResolvedValue({ thread: { threadId: "t-bot" } }),
  } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  store.useWorkbench.setState(initial, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function typeInto(el: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("v0.2.9 B2.3 chat UX & @ mention rewrite", () => {
  it("1. removes all 4 top-right header buttons & LiveProgress while preserving unarchive flow", async () => {
    const snap = makeSnapshot();
    const node: store.NodeView = {
      config: { nodeId: "n-mac", label: "Mac", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true },
      status: "online",
      snapshot: snap,
    };
    const runningThread = { ...snap.threads[0], status: "running" as const };
    store.useWorkbench.setState({
      nodes: { "n-mac": node },
      selected: { nodeId: "n-mac", threadId: runningThread.threadId },
      items: [{ type: "user", itemId: "u1", threadId: runningThread.threadId, text: "hello", createdAt: nowIso }],
    });

    await renderEl(
      h(
        RightPanelContext.Provider,
        { value: { open: false, toggle: vi.fn(), openSearch: vi.fn(), openHistoryUndo: vi.fn() } },
        h(ActiveThreadView, {
          node,
          thread: runningThread,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      ),
    );

    expect(document.querySelector('[data-testid="copy-clean-markdown-btn"]')).toBeNull();
    expect(document.querySelector('button[title*="归档：移到"]')).toBeNull();
    expect(document.querySelector('button[title="本轮结束后才能归档"]')).toBeNull();
    expect(document.querySelector('[data-testid="global-search-btn"]')).toBeNull();
    expect(document.querySelector('[data-testid="global-history-undo-btn"]')).toBeNull();
    expect(document.querySelector('[data-testid="live-progress"]')).toBeNull();

    // Archived thread still exposes back-to-archived & 取消归档
    const updateSpy = vi.spyOn(store, "updateThread").mockResolvedValue(undefined as never);
    const onBackArchived = vi.fn();
    await renderEl(
      h(ActiveThreadView, {
        node,
        thread: { ...snap.threads[0], archived: true },
        drawer: false,
        toggleDrawer: vi.fn(),
        onBackArchived,
      }),
    );
    await click(document.querySelector('button[title="返回已归档列表"]'));
    expect(onBackArchived).toHaveBeenCalledOnce();
    await click(document.querySelector('button[title*="取消归档"]'));
    expect(updateSpy).toHaveBeenCalledWith("n-mac", runningThread.threadId, { archived: false });
  });

  it("2. forbids CSS content-visibility: auto (Blink AX crash guard) on turn cards & sidebar rows, and verifies single-line ThinkingPreview (scroll, expand/collapse, persist hide/restore)", async () => {
    // Regression guard: prevent re-introducing content-visibility: auto, which triggers Chromium/Electron Blink
    // AXBlockFlowData::ComputeNeighborOnLine SIGTRAP (code=5) crash on macOS when Accessibility/TextInputUI is active.
    const css = fs.readFileSync(path.resolve("src/renderer/styles.css"), "utf8");
    expect(css).toContain(".syn-turn-card");
    expect(css).not.toContain("content-visibility: auto");
    expect(css).not.toMatch(/content-visibility\s*:\s*auto/i);

    const sidebarSectionsSrc = fs.readFileSync(
      path.resolve("src/renderer/widgets/AppShell/SidebarSections.tsx"),
      "utf8",
    );
    expect(sidebarSectionsSrc).not.toContain("contentVisibility");
    expect(sidebarSectionsSrc).not.toContain("content-visibility: auto");

    const items: TranscriptItem[] = [
      { type: "user", itemId: "u1", threadId: "t1", text: "分析一下架构", createdAt: t10Min },
      { type: "thought", itemId: "th1", threadId: "t1", text: "第一步梳理模块边界\n第二步核对单测", createdAt: t10Min },
      {
        type: "assistant",
        itemId: "a1",
        threadId: "t1",
        text: "<think>内部校对细节</think>最终结论在这里。",
        status: "completed",
        createdAt: t1Min,
      },
    ];
    await renderEl(h(ChatTranscript, { items, nodeId: "n-mac", projectId: "p-cur", threadId: "t1" }));

    expect(document.querySelector('[data-chat-role="user"]')?.className).toContain("syn-turn-card");
    expect(document.querySelector('[data-chat-role="assistant"]')?.className).toContain("syn-turn-card");

    // Compact mode hides thinking and omits syn-turn-card
    await renderEl(h(ChatTranscript, { items, compact: true }));
    expect(document.querySelector('[data-testid="thinking-preview"]')).toBeNull();
    expect(document.querySelector('[data-chat-role="user"]')?.className).not.toContain("syn-turn-card");

    // Standalone ThinkingPreview: streaming auto-scroll -> click expand -> click collapse -> hide & persist -> restore
    await renderEl(
      h(ThinkingPreview, {
        thoughts: [{ itemId: "th-live", text: "第一段思考\n正在推演最新结论片段_STREAM_TAIL", createdAt: t10Min }],
        isStreaming: true,
      }),
    );
    const lineEl = document.querySelector<HTMLDivElement>('[data-testid="thinking-preview-line"]')!;
    expect(lineEl).toBeTruthy();
    expect(lineEl.textContent).toContain("正在推演最新结论片段_STREAM_TAIL");
    Object.defineProperty(lineEl, "scrollWidth", { value: 480, configurable: true });
    await renderEl(
      h(ThinkingPreview, {
        thoughts: [{ itemId: "th-live", text: "第一段思考\n正在推演最新结论片段_STREAM_TAIL_2", createdAt: t10Min }],
        isStreaming: true,
      }),
    );
    expect(lineEl.scrollLeft).toBe(480);

    // Expand then collapse
    expect(document.querySelector('[data-testid="thinking-preview-content"]')).toBeNull();
    await click(document.querySelector('[data-testid="thinking-preview-toggle"]'));
    expect(document.querySelector('[data-testid="thinking-preview-content"]')?.textContent).toContain(
      "正在推演最新结论片段_STREAM_TAIL_2",
    );
    await click(document.querySelector('[data-testid="thinking-preview-toggle"]'));
    expect(document.querySelector('[data-testid="thinking-preview-content"]')).toBeNull();

    // Hide & persist in localStorage, then restore
    await click(document.querySelector('[data-testid="thinking-preview-hide"]'));
    expect(localStorage.getItem(THINKING_PREVIEW_STORAGE_KEY)).toBe("false");
    expect(document.querySelector('[data-testid="thinking-preview"]')).toBeNull();
    const restoreBtn = document.querySelector('[data-testid="thinking-preview-hidden"]');
    expect(restoreBtn).toBeTruthy();

    await click(restoreBtn);
    expect(localStorage.getItem(THINKING_PREVIEW_STORAGE_KEY)).toBe("true");
    expect(document.querySelector('[data-testid="thinking-preview"]')).toBeTruthy();
  });

  it("3. ComposerPopover sorts current project first by lastActivityAt desc, keeps Bot threads, supports space+Chinese fuzzy search, and toggles 含归档/跨机", async () => {
    expect(detectTriggerToken("alice@example.com")).toBeNull();
    expect(detectTriggerToken("@ hello")).toBeNull();
    expect(detectTriggerToken("请看@syn 架构")).toEqual({
      kind: "@",
      index: 2,
      rawQuery: "syn 架构",
      query: "syn 架构",
    });

    const macSnap = makeSnapshot();
    const wslSnap = makeSnapshot({
      machine: { machineId: "n-wsl", hostname: "wsl", displayName: "WSL", osKind: "linux" },
      projects: [{ projectId: "p-wsl", machineId: "n-wsl", name: "Syn 远端脚本", cwd: "/srv/syn", isSystem: false, createdAt: t1Hour, updatedAt: t1Hour }],
      bots: [],
      threads: [
        {
          threadId: "t-wsl-1",
          projectId: "p-wsl",
          entryId: "agy",
          title: "WSL 跨机巡检",
          originKind: "user",
          queuedCount: 0,
          status: "idle",
          archived: false,
          createdAt: t1Hour,
          updatedAt: nowIso,
          lastActivityAt: nowIso,
        },
      ],
    });
    const allNodes: Record<string, store.NodeView> = {
      "n-mac": { config: { nodeId: "n-mac", label: "Mac", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true }, status: "online", snapshot: macSnap },
      "n-wsl": { config: { nodeId: "n-wsl", label: "WSL", baseUrl: "http://127.0.0.1:19000", token: "", isLocal: false }, status: "online", snapshot: wslSnap },
    };
    store.useWorkbench.setState({ nodes: allNodes });

    // Pure sorting/filtering verification
    const defaultCandidates = collectMentionThreads({
      snapshot: macSnap,
      allNodes,
      currentNodeId: "n-mac",
      currentProjectId: "p-cur",
      threadId: "t-cur-active",
      refs: [],
      includeArchived: false,
      includeCrossNode: false,
      query: "",
    });
    expect(defaultCandidates.map((c) => c.thread.threadId)).toEqual([
      "t-cur-older", // current project comes first even if another project is newer!
      "t-other-newer",
      "t-bot", // bot thread included; t-sys-internal & t-archived excluded
    ]);

    function PopoverHarness() {
      const [val, setVal] = useState("");
      const [refs, setRefs] = useState<string[]>([]);
      return h(ComposerPopover, {
        value: val,
        changeText: setVal,
        snapshot: macSnap,
        nodeId: "n-mac",
        projectId: "p-cur",
        threadId: "t-cur-active",
        refs,
        changeRefs: setRefs,
        command: vi.fn(),
        onKeyDown: (e) => {
          if (e.key === "Enter") (e.currentTarget as HTMLTextAreaElement).dataset.enterReached = "true";
        },
      });
    }

    await renderEl(h(PopoverHarness));
    const textarea = document.querySelector("textarea")!;

    // Email does not open popover
    await typeInto(textarea, "contact alice@example.com");
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    // Multi-word space + Chinese fuzzy query: "@syn 架构"
    await typeInto(textarea, "@syn 架构");
    const listbox = document.querySelector('[role="listbox"]')!;
    expect(listbox.className).toContain("w-[420px]");
    const options = [...listbox.querySelectorAll('[role="option"]')];
    expect(options.map((o) => o.getAttribute("data-thread-id"))).toEqual(["t-cur-older"]);
    expect(options[0].textContent).toContain("v0.2.9 架构重构清单");
    expect(options[0].textContent).toContain("Syn 核心架构");

    // Unmatched query does not hijack Enter
    await typeInto(textarea, "@完全不存在的词");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(textarea.dataset.enterReached).toBe("true");

    // Toggle 含归档 -> shows archived thread
    await typeInto(textarea, "@");
    expect(document.body.textContent).not.toContain("已归档旧方案");
    await click(document.querySelector('[data-testid="mention-toggle-archived"]'));
    expect(document.body.textContent).toContain("已归档旧方案");

    // Toggle 跨机 -> aggregates WSL node thread with node label and inserts structured cross-node ref on pick
    await click(document.querySelector('[data-testid="mention-toggle-cross-node"]'));
    const crossOpt = [...document.querySelectorAll('[role="option"]')].find(
      (o) => o.getAttribute("data-thread-id") === "t-wsl-1",
    );
    expect(crossOpt).toBeTruthy();
    expect(crossOpt?.textContent).toContain("WSL");
    await click(crossOpt);
    expect(textarea.value).toContain("跨机引用：WSL");
    expect(textarea.value).toContain("t-wsl-1");
  });

  it("4. wires new @ mention popover across all 3 surfaces: main chat (Draft/BotDraft), right BotShortcut, and SpotlightApp", async () => {
    const snap = makeSnapshot();
    const node: store.NodeView = {
      config: { nodeId: "n-mac", label: "Mac", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true },
      status: "online",
      snapshot: snap,
    };
    const draftChat = {
      draftId: "d1",
      nodeId: "n-mac",
      projectId: "p-cur",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      text: "",
      modelPicked: false,
    };
    const draftBotChat = {
      nodeId: "n-mac",
      botId: "b-master",
      text: "",
    };
    store.useWorkbench.setState({
      nodes: { "n-mac": node },
      draftChat,
      draftBotChat,
      botItemsByThread: { "n-mac:t-bot": [] },
    });

    // 1a. DraftChatView (connected to useWorkbench.draftChat like App.tsx)
    function DraftHost() {
      const liveDraft = store.useWorkbench((s) => s.draftChat!);
      return h(DraftChatView, { draft: liveDraft });
    }
    await renderEl(h(DraftHost));
    await typeInto(document.querySelector("textarea")!, "@");
    expect(document.querySelector('[data-testid="mention-popover-toolbar"]')).toBeTruthy();
    expect(
      [...document.querySelectorAll('[role="option"]')].some((o) => o.getAttribute("data-thread-id") === "t-bot"),
    ).toBe(true);

    // 1b. BotDraftChatView (connected to useWorkbench.draftBotChat like App.tsx)
    function BotDraftHost() {
      const liveDraft = store.useWorkbench((s) => s.draftBotChat!);
      return h(BotDraftChatView, { draft: liveDraft });
    }
    await renderEl(h(BotDraftHost));
    await typeInto(document.querySelector("textarea")!, "@总控助理");
    expect(
      [...document.querySelectorAll('[role="option"]')].some((o) => o.getAttribute("data-thread-id") === "t-bot"),
    ).toBe(true);

    // 2. Right assistant panel: BotShortcut
    await renderEl(h(BotShortcut, { openFull: vi.fn(), open: true, setOpen: vi.fn() }));
    const botTextarea = document.querySelector("textarea")!;
    await typeInto(botTextarea, "@当前活跃");
    const botChoice = [...document.querySelectorAll('[role="option"]')].find(
      (o) => o.getAttribute("data-thread-id") === "t-cur-active",
    );
    expect(botChoice).toBeTruthy();
    await click(botChoice);
    expect(document.body.textContent).toContain("@当前活跃对话 ×");

    // 3. SpotlightApp
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "disableDesktopNotifications").mockImplementation(() => {});
    await renderEl(h(SpotlightApp));
    const spotTextarea = document.querySelector("textarea")!;
    await typeInto(spotTextarea, "@");
    expect(document.querySelector('[data-testid="mention-popover-toolbar"]')).toBeTruthy();
    const spotChoice = [...document.querySelectorAll('[role="option"]')].find(
      (o) => o.getAttribute("data-thread-id") === "t-cur-older",
    );
    expect(spotChoice).toBeTruthy();
    await click(spotChoice);
    expect(document.body.textContent).toContain("@v0.2.9 架构重构清单 ×");
  });
});
