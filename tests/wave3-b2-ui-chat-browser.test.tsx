// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KernelSnapshot,
  StartupContextPayload,
  type ConversationThreadRecord,
  type ProjectRecord,
  type ThreadRecord,
} from "../src/shared/protocol";
import { DEFAULT_OPENING_DOCS } from "../src/shared/openingDocsDefaults";
import { RECENT_ACTIVITY_WINDOW_MS } from "../src/shared/threadDisplayStatus";
import type { ProjectHarnessPlanResolution } from "../src/shared/contracts/projectHarnessPlan";
import type {
  HarnessTemplate,
  ProjectHarnessTemplateAlignment,
  ProjectHarnessVerifyState,
} from "../src/shared/contracts/projectHarnessVerify";
import { classifyUserTranscriptItem } from "../src/kernel/agent/userOriginPolicy";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import * as wb from "../src/renderer/store/workbenchStore";
import {
  addQuote,
  assistantSelection,
  clearSentQuotes,
  composeQuoteMessage,
  removeQuote,
  useQuoteSelection,
} from "../src/renderer/store/quoteSelection";
import { resolveThreadUnifiedStatus, resolveUnifiedThreadStatus } from "../src/renderer/store/threadActivityState";
import { RightPanelContext } from "../src/renderer/ui";
import { ThreadStatusIndicator } from "../src/renderer/widgets/ChatCore/ThreadStatusIndicator";
import { BackgroundWaitBanner } from "../src/renderer/widgets/ChatCore/BackgroundWaitBanner";
import { OpeningDocsPopover } from "../src/renderer/widgets/ChatCore/OpeningDocsPopover";
import { filterRecentSidebarRows } from "../src/renderer/widgets/AppShell/sidebarThreadOrder";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { SubagentPanel } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { CompactThreadStrip } from "../src/renderer/widgets/AppShell/CompactThreadStrip";
import {
  deriveFloatingContextUsage,
  FloatingContextUsage,
} from "../src/renderer/widgets/AppShell/FloatingContextUsage";
import { deriveProjectPanelItems } from "../src/renderer/widgets/ProjectPanel/ProjectPanel";
import { MachineModal } from "../src/renderer/widgets/MachineModal";
import { HarnessResourceView } from "../src/renderer/features/capabilities/HarnessResourceView";
import { DraftChatView } from "../src/renderer/features/chat/DraftChatView";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import type { PreparedSidebarRow } from "../src/renderer/widgets/AppShell/SidebarSections";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_ISO = "2026-12-17T08:00:00.000Z";

function makeStartupCtx(): StartupContextPayload {
  return StartupContextPayload.parse({
    docPath: "我是谁.md",
    label: "我是谁（精简版）",
    available: true,
    charCount: 24,
    content: "我是谁正文预览内容",
    fullContent: "我是谁正文预览内容",
    verificationHint: "核验提示",
    promptBlock: "我是谁正文预览内容",
    includesProjectCards: false,
    updatedAt: BASE_ISO,
    agentsMd: {
      docPath: "AGENTS.md",
      label: "全局协作约定（AGENTS.md）",
      available: true,
      charCount: 20,
      content: "AGENTS 协作约定内容",
      fullContent: "AGENTS 协作约定内容",
      promptBlock: "[AGENTS.md]\nAGENTS 协作约定内容",
      updatedAt: BASE_ISO,
    },
  });
}

function makeThread(overrides: Partial<ConversationThreadRecord> = {}): ConversationThreadRecord {
  return {
    threadId: "t-1",
    projectId: "p-main",
    title: "测试对话",
    entryId: "claude",
    modelId: "claude-opus-4-6",
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    permissionMode: "ask",
    lastActivityAt: BASE_ISO,
    createdAt: BASE_ISO,
    updatedAt: BASE_ISO,
    ...overrides,
  };
}

function makeNodeView(opts?: {
  nodeId?: string;
  projects?: ProjectRecord[];
  threads?: ConversationThreadRecord[];
}): wb.NodeView {
  const nodeId = opts?.nodeId ?? "n1";
  const projects: ProjectRecord[] = opts?.projects ?? [
    {
      projectId: "p-main",
      machineId: nodeId,
      name: "Syn 主项目",
      cwd: "/tmp/syn-main",
      isSystem: false,
      archived: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
    },
    {
      projectId: "p-second",
      machineId: nodeId,
      name: "第二个项目",
      cwd: "/tmp/syn-second",
      isSystem: false,
      archived: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
    },
  ];
  const snap = KernelSnapshot.parse({
    epoch: "ep-ui-1",
    seq: 1,
    machine: { machineId: nodeId, displayName: "本机", hostname: "local", osKind: "linux" },
    entries: [
      {
        id: "claude",
        label: "Claude",
        command: "claude",
        installed: true,
        capabilities: { loadSession: true, cancel: true, mcp: true, nativeCompact: false },
        models: [{ modelId: "claude-opus-4-6", name: "Opus 4.6", contextWindow: 200_000 }],
        defaultModelId: "claude-opus-4-6",
      },
    ],
    projects,
    threads: opts?.threads ?? [],
    bots: [],
    tools: [],
    schedules: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  return {
    config: { nodeId, label: "本机", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true },
    status: "online",
    snapshot: snap,
  };
}

function makeTemplates(): HarnessTemplate[] {
  return [
    {
      templateId: "sw",
      name: "软件开发",
      description: "工程研发多阶段文档骨架",
      source: "builtin",
      sourceProjectId: null,
      sourceProjectName: null,
      latestVersion: "1.1",
      versions: [
        {
          version: "1.1",
          label: "v1.1 研发骨架",
          isLatest: true,
          notes: "含 VERIFY.md 与 discussions",
          items: [
            { itemKey: "dir-h", relPath: "docs/harness", kind: "dir", label: "根目录", summary: "计划根目录" },
            { itemKey: "f-plan", relPath: "docs/harness/plan.md", kind: "file", label: "主计划", summary: "计划入口" },
            { itemKey: "f-verify", relPath: "docs/harness/VERIFY.md", kind: "file", label: "验收说明", summary: "验收口径" },
          ],
        },
      ],
    },
    {
      templateId: "lite",
      name: "轻量通用",
      description: "极简计划骨架",
      source: "builtin",
      sourceProjectId: null,
      sourceProjectName: null,
      latestVersion: "1.0",
      versions: [
        {
          version: "1.0",
          label: "v1.0 基础骨架",
          isLatest: true,
          notes: "基础",
          items: [{ itemKey: "f-plan", relPath: "docs/harness/plan.md", kind: "file", label: "主计划", summary: "入口" }],
        },
      ],
    },
  ];
}

async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("Wave 3 Batch 2: Chat & Browser UI components and interactive seams", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {
          /* happy-dom stub */
        }
        unobserve() {
          /* happy-dom stub */
        }
        disconnect() {
          /* happy-dom stub */
        }
      } as unknown as typeof ResizeObserver;
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {
        /* happy-dom stub */
      };
    }
    useQuoteSelection.setState({ quotes: {} });
    wb.useWorkbench.setState({
      nodes: {},
      selected: undefined,
      draftChat: undefined,
      savedDraftChat: undefined,
      draftBotChat: undefined,
      items: [],
      userPrompts: [],
      draftsByThread: {},
      botItemsByThread: {},
      loading: false,
      detailError: false,
      rebuildError: false,
      memoryVersion: 0,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    nodeConn.connections.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. 统一状态灯 ThreadStatusIndicator + BackgroundWaitBanner
  // ==========================================================================
  it("1. ThreadStatusIndicator renders concentric dark-gray breathing circles (r=3.25 & r=7), approval '?' has highest priority, and BackgroundWaitBanner displays wait items, count & stop button", async () => {
    // Render background_waiting lamp
    await act(async () => {
      root.render(h(ThreadStatusIndicator, { status: "background_waiting" }));
    });
    const svg = host.querySelector<SVGSVGElement>('svg[data-status-lamp="background_waiting"]');
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("data-background-waiting")).toBe("true");
    expect(svg?.getAttribute("class")).toContain("syn-lamp-pulse");
    expect(svg?.getAttribute("class")).toContain("text-zinc-600");
    expect(svg?.getAttribute("class")).toContain("dark:text-zinc-400");

    const circles = Array.from(svg!.querySelectorAll("circle"));
    expect(circles).toHaveLength(2);
    const outer = circles.find((c) => c.getAttribute("r") === "7");
    const inner = circles.find((c) => c.getAttribute("r") === "3.25");
    expect(outer).toBeTruthy();
    expect(inner).toBeTruthy();
    // Concentric centers at (8, 8)
    expect(outer?.getAttribute("cx")).toBe("8");
    expect(outer?.getAttribute("cy")).toBe("8");
    expect(inner?.getAttribute("cx")).toBe("8");
    expect(inner?.getAttribute("cy")).toBe("8");

    // Verify CSS animation only varies opacity/brightness (no scale/rotate/translate)
    const stylesCss = fs.readFileSync(path.resolve("src/renderer/styles.css"), "utf8");
    const keyframesMatch = /@keyframes\s+syn-lamp-breathe\s*\{([\s\S]*?)\n\}/.exec(stylesCss);
    expect(keyframesMatch).toBeTruthy();
    expect(keyframesMatch![1]).toContain("opacity");
    expect(keyframesMatch![1]).not.toMatch(/transform|scale|rotate|translate/);

    // Approval '?' MUST win over running + background_waiting + subagent + autoResume
    expect(
      resolveUnifiedThreadStatus({
        status: "running",
        hasPendingApproval: true,
        backgroundWaiting: true,
        hasRunningSubagent: true,
        hasPendingAutoResume: true,
      }),
    ).toBe("waiting_approval");
    expect(
      resolveThreadUnifiedStatus({
        thread: makeThread({
          status: "running",
          backgroundWaiting: true,
          backgroundWait: { waiting: true, count: 1, tasks: [] },
        }),
        online: true,
        hasPendingApproval: true,
        childRunning: true,
      }),
    ).toBe("waiting_approval");

    await act(async () => {
      root.render(h(ThreadStatusIndicator, { status: "waiting_approval" }));
    });
    const approvalLamp = host.querySelector('[data-status-lamp="waiting_approval"]');
    expect(approvalLamp?.textContent?.trim()).toBe("?");

    // BackgroundWaitBanner renders task label, count, concentric lamp, and '停止本轮' button
    const onStop = vi.fn();
    await act(async () => {
      root.render(
        h(BackgroundWaitBanner, {
          backgroundWaiting: true,
          backgroundWait: {
            waiting: true,
            count: 2,
            primaryLabel: "pnpm test 等 2 项",
            cancellable: true,
            tasks: [
              { id: "command:c1", kind: "command", label: "pnpm test", cancellable: true },
              { id: "subagent:s1", kind: "subagent", label: "测试子代理", cancellable: true },
            ],
          },
          approvalPending: false,
          canInterrupt: true,
          onStop,
        }),
      );
    });
    const banner = host.querySelector('[data-testid="thread-background-waiting"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain("pnpm test 等 2 项");
    expect(banner?.textContent).toContain("共 2 个后台任务");
    expect(banner?.querySelector('svg[data-status-lamp="background_waiting"]')).toBeTruthy();
    const stopBtn = Array.from(banner!.querySelectorAll("button")).find((b) => b.textContent?.includes("停止本轮"));
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn!.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    // When approvalPending is true, banner yields to approval card (returns null)
    await act(async () => {
      root.render(
        h(BackgroundWaitBanner, {
          backgroundWaiting: true,
          backgroundWait: { waiting: true, count: 1, primaryLabel: "pnpm test", tasks: [] },
          approvalPending: true,
          canInterrupt: true,
          onStop,
        }),
      );
    });
    expect(host.querySelector('[data-testid="thread-background-waiting"]')).toBeNull();
  });

  // ==========================================================================
  // 2. 左侧「最近」48 小时窗口 filterRecentSidebarRows
  // ==========================================================================
  it("2. filterRecentSidebarRows hides idle threads older than 48h while keeping running, background_waiting, waiting_approval, favorited, and pinned threads", () => {
    expect(RECENT_ACTIVITY_WINDOW_MS).toBe(48 * 60 * 60 * 1000);
    const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const hoursAgo = (hCount: number) => new Date(nowMs - hCount * 3600 * 1000).toISOString();

    const rows = [
      { id: "recent-idle", t: makeThread({ threadId: "recent-idle", lastActivityAt: hoursAgo(47) }), nodeOnline: true },
      { id: "stale-idle", t: makeThread({ threadId: "stale-idle", lastActivityAt: hoursAgo(49) }), nodeOnline: true },
      {
        id: "stale-running",
        t: makeThread({ threadId: "stale-running", status: "running", lastActivityAt: hoursAgo(72) }),
        nodeOnline: true,
      },
      {
        id: "stale-bg",
        t: makeThread({
          threadId: "stale-bg",
          status: "idle",
          backgroundWaiting: true,
          backgroundWait: { waiting: true, count: 1, tasks: [] },
          lastActivityAt: hoursAgo(96),
        }),
        nodeOnline: true,
      },
      {
        id: "stale-approval",
        t: makeThread({ threadId: "stale-approval", status: "idle", lastActivityAt: hoursAgo(80) }),
        nodeOnline: true,
        hasPendingApproval: true,
      },
      {
        id: "stale-fav",
        t: makeThread({ threadId: "stale-fav", favorited: true, lastActivityAt: hoursAgo(200) }),
        nodeOnline: true,
      },
      {
        id: "stale-pin",
        t: makeThread({ threadId: "stale-pin", pinned: true, lastActivityAt: hoursAgo(200) }),
        nodeOnline: true,
      },
    ];

    const kept = filterRecentSidebarRows(rows, nowMs);
    expect(kept.map((r) => r.id)).toEqual([
      "recent-idle",
      "stale-running",
      "stale-bg",
      "stale-approval",
      "stale-fav",
      "stale-pin",
    ]);
    expect(kept.some((r) => r.id === "stale-idle")).toBe(false);
  });

  // ==========================================================================
  // 3. 右栏子代理交互 + 按钮样式 (FloatingActionCard + SubagentPanel)
  // ==========================================================================
  it("3. FloatingActionCard subagent tile uses grid-square layout with icon-attached badge; SubagentPanel opens drawer on card click, has no '查看'/zoom buttons, and action buttons do not trigger card open", async () => {
    const openRightMode = vi.fn();
    const panelCtx: NonNullable<ComponentProps<typeof RightPanelContext.Provider>["value"]> = {
      open: false,
      rightMode: "files",
      openRightMode,
      toggle: vi.fn(),
      filesAvailable: true,
      subagentCount: 3,
      subagentRunning: true,
      subagentError: false,
    };

    await act(async () => {
      root.render(
        h(
          RightPanelContext.Provider,
          { value: panelCtx },
          h(FloatingActionCard, {
            panelExpanded: true,
            threadInfo: { nodeId: "n1", threadId: "t-parent", entryId: "claude" },
          }),
        ),
      );
    });

    const moreToggle = host.querySelector<HTMLButtonElement>('[data-testid="floating-more-entries-toggle"]');
    expect(moreToggle).toBeTruthy();
    await act(async () => {
      moreToggle!.click();
    });

    const subagentBtn = host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-subagent"]');
    expect(subagentBtn).toBeTruthy();
    // Grid-square vertical tile style matching the 4 primary mode buttons
    expect(subagentBtn?.className).toContain("flex-col");
    expect(subagentBtn?.className).toContain("items-center");
    expect(subagentBtn?.className).toContain("rounded-xl");
    // Number badge is nested inside the icon wrapper span (attached directly to the icon)
    const iconWrapper = subagentBtn!.querySelector("span.relative.inline-flex");
    expect(iconWrapper).toBeTruthy();
    expect(iconWrapper?.querySelector("svg")).toBeTruthy();
    expect(iconWrapper?.textContent?.trim()).toBe("3");

    await act(async () => {
      subagentBtn!.click();
    });
    expect(openRightMode).toHaveBeenCalledWith("subagent");

    // Now test SubagentPanel card click vs action buttons
    const parentThread = makeThread({ threadId: "t-parent", title: "主管线程" });
    const childRunning = makeThread({
      threadId: "t-child-run",
      parentThreadId: "t-parent",
      title: "在跑子代理",
      status: "running",
      lastActivityAt: "2026-12-17T08:05:00.000Z",
    });
    const childIdle = makeThread({
      threadId: "t-child-idle",
      parentThreadId: "t-parent",
      title: "完成子代理",
      status: "idle",
      lastActivityAt: "2026-12-17T08:04:00.000Z",
    });
    const node = makeNodeView({ threads: [parentThread, childRunning, childIdle] });
    wb.useWorkbench.setState({ nodes: { n1: node } });

    const cancelMock = vi.fn().mockResolvedValue(childRunning);
    const updateMock = vi.fn().mockResolvedValue({ ...childIdle, parentThreadId: null });
    const getDetailMock = vi.fn().mockResolvedValue({
      epoch: "ep-ui-1",
      seq: 2,
      thread: childIdle,
      items: [
        {
          type: "assistant",
          threadId: childIdle.threadId,
          itemId: "asst-1",
          createdAt: BASE_ISO,
          text: "子代理已完成分析",
          status: "completed",
        },
      ],
      hasMoreBefore: false,
      pendingApprovals: [],
      touchedFiles: [],
    });
    const getWorkflowsMock = vi.fn().mockResolvedValue({ items: [] });

    nodeConn.connections.set("n1", {
      client: {
        cancelThread: cancelMock,
        updateThread: updateMock,
        getThreadDetail: getDetailMock,
        getWorkflows: getWorkflowsMock,
      } as never,
      socket: {} as never,
    });

    await act(async () => {
      root.render(
        h(SubagentPanel, {
          active: true,
          node,
          nodes: { n1: node },
          thread: parentThread,
          openThread: vi.fn(),
        }),
      );
    });

    const cardRun = host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-run"]');
    const cardIdle = host.querySelector<HTMLElement>('[data-testid="subagent-card-t-child-idle"]');
    expect(cardRun).toBeTruthy();
    expect(cardIdle).toBeTruthy();

    // No secondary '查看' button or zoom/maximize button inside cards
    const cardButtons = Array.from(host.querySelectorAll('[data-testid^="subagent-card-"] button'));
    expect(cardButtons.some((b) => b.textContent?.trim() === "查看")).toBe(false);
    expect(cardButtons.some((b) => /放大|全屏|在主窗口/.test(b.textContent ?? "") || /放大/.test(b.getAttribute("aria-label") ?? ""))).toBe(false);

    // Clicking 中止 / 引用摘要 / 提拔为主对话 MUST stopPropagation and NOT open drawer
    const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="subagent-cancel-t-child-run"]');
    const quoteBtn = host.querySelector<HTMLButtonElement>('[data-testid="subagent-quote-t-child-idle"]');
    const promoteBtn = host.querySelector<HTMLButtonElement>('[data-testid="subagent-promote-t-child-idle"]');
    expect(cancelBtn).toBeTruthy();
    expect(quoteBtn).toBeTruthy();
    expect(promoteBtn).toBeTruthy();

    await act(async () => {
      cancelBtn!.click();
    });
    await flush();
    expect(cancelMock).toHaveBeenCalledWith("t-child-run");
    expect(host.querySelector('[data-testid="subagent-drawer"]')).toBeNull();

    await act(async () => {
      quoteBtn!.click();
    });
    await flush();
    expect(getDetailMock).toHaveBeenCalled();
    expect(host.querySelector('[data-testid="subagent-drawer"]')).toBeNull();

    await act(async () => {
      promoteBtn!.click();
    });
    await flush();
    expect(updateMock).toHaveBeenCalledWith("t-child-idle", { parentThreadId: null });
    expect(host.querySelector('[data-testid="subagent-drawer"]')).toBeNull();

    // Single click on card itself opens right-hand drawer immediately
    await act(async () => {
      cardIdle!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="subagent-drawer"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="subagent-drawer-back-list"]')).toBeTruthy();
  });

  // ==========================================================================
  // 4. 轻量引用 quoteSelection.ts + userOriginPolicy QUOTE_WRAPPER_START_RE
  // ==========================================================================
  it("4. composeQuoteMessage produces compact 1-line thread+item read_thread hint that never triggers QUOTE_WRAPPER_START_RE, and works without location metadata", () => {
    const policySrc = fs.readFileSync(path.resolve("src/kernel/agent/userOriginPolicy.ts"), "utf8");
    const reMatch = /const\s+QUOTE_WRAPPER_START_RE\s*=\s*\/(.+?)\/([gimsuy]*);/.exec(policySrc);
    expect(reMatch).toBeTruthy();
    const QUOTE_WRAPPER_START_RE = new RegExp(reMatch![1]!, reMatch![2]);

    const withLocation = composeQuoteMessage("请解释这一段", [
      { text: "第一行结论\n第二行细节", threadId: "t-abc", itemId: "item-99" },
    ]);
    const lines = withLocation.split("\n");
    expect(lines[0]).toBe("> 第一行结论");
    expect(lines[1]).toBe("> 第二行细节");
    // Compact single-line location hint with thread=, item=, read_thread & 邻近 2 条
    expect(lines[2]).toContain("thread=t-abc");
    expect(lines[2]).toContain("item=item-99");
    expect(lines[2]).toContain("read_thread");
    expect(lines[2]).toContain("邻近 2 条");
    expect(lines[4]).toBe("请解释这一段");

    // NEVER matches QUOTE_WRAPPER_START_RE (both with follow-up text AND quote-only)
    const quoteOnly = composeQuoteMessage("", [{ text: "摘录", threadId: "t-abc", itemId: "item-99" }]);
    expect(QUOTE_WRAPPER_START_RE.test(withLocation)).toBe(false);
    expect(QUOTE_WRAPPER_START_RE.test(quoteOnly)).toBe(false);

    // Real classifyUserTranscriptItem classifies both as human_direct with live authorization preserved
    const originWithFollowUp = classifyUserTranscriptItem(
      {
        type: "user",
        threadId: "t-abc",
        itemId: "u-q1",
        createdAt: BASE_ISO,
        text: withLocation,
        creationSource: "user",
      },
      { isLiveInboundTurn: true },
    );
    expect(originWithFollowUp).toMatchObject({ kind: "human_direct", canAuthorize: true });

    const originQuoteOnly = classifyUserTranscriptItem(
      {
        type: "user",
        threadId: "t-abc",
        itemId: "u-q2",
        createdAt: BASE_ISO,
        text: quoteOnly,
        creationSource: "user",
      },
      { isLiveInboundTurn: true },
    );
    expect(originQuoteOnly).toMatchObject({ kind: "human_direct", canAuthorize: true });

    // Without location info: plain excerpt works normally for follow-up without read_thread hint
    const plainQuoted = composeQuoteMessage("继续追问", [{ text: "原始摘录" }]);
    expect(plainQuoted).toBe("> 原始摘录\n\n继续追问");
    expect(plainQuoted).not.toContain("read_thread");

    // DOM assistantSelection picks up data-item-id from assistant bubble
    const container = document.createElement("div");
    const bubble = document.createElement("div");
    bubble.setAttribute("data-chat-role", "assistant");
    bubble.setAttribute("data-item-id", "item-dom-42");
    bubble.textContent = "助手输出的原文段落";
    container.appendChild(bubble);
    document.body.appendChild(container);
    try {
      const range = document.createRange();
      range.selectNodeContents(bubble.firstChild!);
      const fakeSel = {
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => range,
        toString: () => "助手输出的原文段落",
      } as unknown as Selection;
      expect(assistantSelection(container, fakeSel)).toEqual({
        text: "助手输出的原文段落",
        itemId: "item-dom-42",
      });
    } finally {
      container.remove();
    }
  });

  // ==========================================================================
  // 5. 开场白默认全关 + 底栏顺序 + 移除工作副本
  // ==========================================================================
  it("5. Opening docs default OFF on fresh draft, OpeningDocsPopover exposes top 全开/全关 buttons, bottom bar puts 开场白 before 项目目录 with zero 工作副本 controls", async () => {
    expect(DEFAULT_OPENING_DOCS).toEqual({ whoamiEnabled: false, agentsMdEnabled: false });

    const node = makeNodeView();
    wb.useWorkbench.setState({ nodes: { n1: node } });
    expect(wb.startNewChat({ fresh: true, nodeId: "n1", projectId: "p-main" })).toBe(true);
    const freshDraft = wb.useWorkbench.getState().draftChat;
    expect(freshDraft?.openingWhoamiEnabled).toBe(false);
    expect(freshDraft?.openingAgentsMdEnabled).toBe(false);
    expect(freshDraft?.contextEnabled).toBe(false);

    // OpeningDocsPopover top 全开 / 全关 buttons
    const onSetAll = vi.fn();
    await act(async () => {
      root.render(
        h(OpeningDocsPopover, {
          ctx: makeStartupCtx(),
          whoami: { enabled: false },
          agentsMd: { enabled: false },
          onToggleWhoami: vi.fn(),
          onToggleAgentsMd: vi.fn(),
          onSetAll,
        }),
      );
    });
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="opening-docs-trigger"]');
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
    });

    const enableAllBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="opening-docs-enable-all"]');
    const disableAllBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="opening-docs-disable-all"]');
    const whoamiSwitch = document.body.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]');
    const agentsSwitch = document.body.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]');
    expect(enableAllBtn?.textContent?.trim()).toBe("全开");
    expect(disableAllBtn?.textContent?.trim()).toBe("全关");
    expect(whoamiSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(agentsSwitch?.getAttribute("aria-checked")).toBe("false");
    // Top 全开/全关 appear BEFORE the individual switches in DOM order
    expect(Boolean(enableAllBtn!.compareDocumentPosition(whoamiSwitch!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    await act(async () => {
      enableAllBtn!.click();
    });
    expect(onSetAll).toHaveBeenCalledWith(true);
    await act(async () => {
      disableAllBtn!.click();
    });
    expect(onSetAll).toHaveBeenCalledWith(false);

    // Mount real DraftChatView: verify bottom auxiliary order (开场白 before 项目目录) & zero 工作副本
    const startupCtx = makeStartupCtx();
    nodeConn.connections.set("n1", {
      client: {
        getMemoryState: vi.fn().mockResolvedValue({ startupContext: startupCtx }),
        getWorkflows: vi.fn().mockResolvedValue({ items: [] }),
        getQueuedMessages: vi.fn().mockResolvedValue([]),
        getThreadContextState: vi.fn().mockResolvedValue({
          enabled: false,
          applied: false,
          firstTurnSent: false,
          whoami: { enabled: false, applied: false, attempted: false, available: true },
          agentsMd: { enabled: false, applied: false, attempted: false, available: true },
        }),
      } as never,
      socket: {} as never,
    });

    await act(async () => {
      root.render(h(DraftChatView, { draft: freshDraft! }));
    });
    await flush(6);

    const draftOpeningBtn = host.querySelector<HTMLElement>('[data-testid="opening-docs-trigger"]');
    const draftProjectSelector = host.querySelector<HTMLElement>('[aria-label="目标项目"]');
    expect(draftOpeningBtn).toBeTruthy();
    expect(draftProjectSelector).toBeTruthy();
    // 开场白 MUST precede 项目目录 in DOM order
    expect(Boolean(draftOpeningBtn!.compareDocumentPosition(draftProjectSelector!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    // Zero 工作副本 text or switch in DraftChatView bottom bar
    expect(host.textContent).not.toContain("工作副本");
    expect(host.querySelector('[aria-label*="工作副本"]')).toBeNull();

    // Also verify ActiveThreadView bottom bar order & zero 工作副本
    const activeThread = makeThread({ threadId: "t-bar", projectId: "p-main", title: "现役对话" });
    const nodeWithThread = makeNodeView({ threads: [activeThread] });
    wb.useWorkbench.setState({ nodes: { n1: nodeWithThread }, selected: { nodeId: "n1", threadId: "t-bar" }, items: [] });

    await act(async () => {
      root.render(
        h(ActiveThreadView, {
          node: nodeWithThread,
          thread: activeThread,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      );
    });
    await flush(6);

    const activeOpeningBtn = host.querySelector<HTMLElement>('[data-testid="opening-docs-trigger"]');
    const activeProjectBadge = host.querySelector<HTMLElement>('[data-testid="composer-aux-project"]');
    expect(activeOpeningBtn).toBeTruthy();
    expect(activeProjectBadge).toBeTruthy();
    expect(Boolean(activeOpeningBtn!.compareDocumentPosition(activeProjectBadge!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(host.textContent).not.toContain("工作副本");
  });

  it("keeps a failed closeout receipt identifiable in botAutoNew without exposing retry buttons that would start another bot session", async () => {
    const threadId = "5f014607-6e91-4f8f-a736-83f329891128";
    const closeoutItemId = `harness-closeout:${threadId}`;
    const closeoutText = "自动收尾同步：核对本轮改动";
    const thread = makeThread({
      threadId,
      projectId: "p-main",
      botId: "b-closeout",
      status: "error",
      errorMessage: "自动收尾失败",
    });
    const bot: KernelSnapshot["bots"][number] = {
      botId: "b-closeout",
      name: "收尾助手",
      mode: "persistent",
      entryId: "claude",
      recipeFile: "closeout.md",
      allowedCommands: [],
      maxNativeCompacts: 0,
      compactTriggerRatio: 0.8,
      postCompactRolloverRatio: 0.7,
      fallbackRolloverRatio: 0.8,
      activeThreadId: "other-thread",
      previousThreadId: null,
      nativeCompactCount: 0,
      lastRatio: null,
      status: "idle",
      lastError: null,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
    };
    const node = makeNodeView({ threads: [thread] });
    node.snapshot!.bots.push(bot);
    const closeout = {
      type: "user" as const,
      threadId,
      itemId: closeoutItemId,
      createdAt: BASE_ISO,
      text: closeoutText,
      creationSource: "bot" as const,
      createdBy: "harness_closeout_auto",
    };
    const failure = {
      type: "system_error" as const,
      threadId,
      itemId: "closeout-failure",
      createdAt: BASE_ISO,
      message: "自动收尾失败",
    };
    wb.useWorkbench.setState({
      nodes: { n1: node },
      selected: { nodeId: "n1", threadId },
      items: [closeout, failure],
    });

    await act(async () => {
      root.render(
        h(ActiveThreadView, {
          node,
          thread: node.snapshot!.threads[0]!,
          drawer: false,
          toggleDrawer: vi.fn(),
        }),
      );
    });
    await flush(6);

    const receipt = host.querySelector<HTMLElement>('[data-auto-closeout="true"]');
    expect(receipt).toBeTruthy();
    expect(receipt?.getAttribute("data-transcript-item-id")).toBe(closeoutItemId);
    expect(receipt?.textContent).toContain("未完成");
    const failedTurnRetryButtons = Array.from(host.querySelectorAll("button")).filter((button) =>
      /^(重试|重试本次自动收尾)$/.test(button.textContent?.trim() ?? ""),
    );
    expect(failedTurnRetryButtons).toHaveLength(0);
    expect(wb.useWorkbench.getState().selected).toEqual({ nodeId: "n1", threadId });
    expect(wb.useWorkbench.getState().draftBotChat).toBeUndefined();
  });

  // ==========================================================================
  // 6. 新建项目放大弹窗 + 模板卡原地展开
  // ==========================================================================
  it("6. MachineModal(kind='project') uses enlarged 4:3 sizing with default-off ProjectHarnessSetupSection; HarnessResourceView splits bound vs candidate counts and expands HarnessTemplateProjectPanel in place", async () => {
    const node = makeNodeView();
    const templates = makeTemplates();
    const alignments: ProjectHarnessTemplateAlignment[] = [
      {
        projectId: "p-bound-ok",
        projectName: "已对齐项目",
        templateId: "sw",
        templateName: "软件开发",
        installedVersion: "1.1",
        latestVersion: "1.1",
        status: "aligned",
        statusLabel: "已对齐",
        existingRelPaths: ["docs/harness", "docs/harness/plan.md", "docs/harness/VERIFY.md"],
        missingRelPaths: [],
        appliedAt: BASE_ISO,
        recognitionState: "bound",
        detectedFiles: ["docs/harness/plan.md"],
        candidateTemplateIds: [],
        hasReadablePlan: true,
      },
      {
        projectId: "p-bound-partial",
        projectName: "缺项项目",
        templateId: "sw",
        templateName: "软件开发",
        installedVersion: "1.1",
        latestVersion: "1.1",
        status: "missing_items",
        statusLabel: "缺少 1 项",
        existingRelPaths: ["docs/harness", "docs/harness/plan.md"],
        missingRelPaths: ["docs/harness/VERIFY.md"],
        appliedAt: BASE_ISO,
        recognitionState: "partial_missing",
        detectedFiles: ["docs/harness/plan.md"],
        candidateTemplateIds: [],
        hasReadablePlan: true,
      },
      {
        projectId: "p-cand-syn",
        projectName: "syn-v2 候选",
        templateId: null,
        templateName: null,
        installedVersion: null,
        latestVersion: null,
        status: "uninstalled",
        statusLabel: "已有文档（未绑定模板）",
        existingRelPaths: ["docs/harness", "docs/harness/plan.md"],
        missingRelPaths: [],
        appliedAt: null,
        recognitionState: "unbound_detected",
        detectedFiles: ["docs/harness/plan.md", "docs/harness/stages/"],
        candidateTemplateIds: ["sw"],
        hasReadablePlan: true,
      },
    ];

    const bindMock = vi.fn().mockResolvedValue(alignments[0]);
    const applyMock = vi.fn();
    const previewMock = vi.fn().mockResolvedValue({
      projectId: "p-cand-syn",
      templateId: "sw",
      templateName: "软件开发",
      version: "1.1",
      alreadyAligned: false,
      add: [{ itemKey: "f-verify", relPath: "docs/harness/VERIFY.md", kind: "file", label: "验收说明", summary: "验收口径" }],
      keep: [{ itemKey: "f-plan", relPath: "docs/harness/plan.md", kind: "file", label: "主计划", summary: "计划入口" }],
      extra: [],
    });

    wb.useWorkbench.setState({ nodes: { n1: node }, selected: { nodeId: "n1", threadId: "t-1" } });
    nodeConn.connections.set("n1", {
      client: {
        listHarnessTemplates: vi.fn().mockResolvedValue(templates),
        listHarnessProjectAlignments: vi.fn().mockResolvedValue(alignments),
        inspectHarnessDir: vi.fn().mockResolvedValue({
          cwd: "/tmp/syn-main",
          recognitionState: "unused",
          detectedFiles: [],
          hasReadablePlan: false,
          candidateTemplateIds: [],
          existingBinding: null,
          preview: null,
        }),
        bindProjectHarnessTemplate: bindMock,
        applyProjectHarnessTemplate: applyMock,
        previewProjectHarnessTemplate: previewMock,
      } as never,
      socket: {} as never,
    });

    // Part A: MachineModal(kind="project") enlarged 4:3 modal + ProjectHarnessSetupSection default none
    await act(async () => {
      root.render(h(MachineModal, { kind: "project", close: vi.fn() }));
    });
    await flush(6);

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.className).toContain("!max-w-[810px]");
    expect(dialog?.className).toContain("min-h-[min(600px,80vh)]");

    const form = document.body.querySelector('[data-testid="new-project-modal"]');
    expect(form).toBeTruthy();
    const setupSection = form!.querySelector('[data-testid="project-harness-setup"]');
    expect(setupSection).toBeTruthy();
    expect(setupSection?.textContent).toContain("默认不安装");
    expect(setupSection?.textContent).toContain("不安装（仅创建项目）");

    // Part B: HarnessResourceView separate bound/candidate counts + in-place HarnessTemplateProjectPanel expansion
    await act(async () => {
      root.render(h(HarnessResourceView, { nodeId: "n1", openMachines: vi.fn() }));
    });
    await flush(6);

    const swCard = host.querySelector<HTMLElement>('[data-testid="harness-template-card-sw"]');
    expect(swCard).toBeTruthy();
    const toggleBtn = swCard!.querySelector<HTMLButtonElement>('[data-testid="harness-toggle-projects-sw"]');
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn?.textContent).toContain("2 个已绑定");
    expect(toggleBtn?.textContent).toContain("1 个未绑定候选");
    // Collapsed before click
    expect(swCard!.querySelector('[aria-label="已绑定项目"]')).toBeNull();

    // Click to expand in place INSIDE swCard
    await act(async () => {
      toggleBtn!.click();
    });
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
    const boundSection = swCard!.querySelector('[aria-label="已绑定项目"]');
    const candidateSection = swCard!.querySelector('[aria-label="已有规范，未绑定（候选）"]');
    expect(boundSection).toBeTruthy();
    expect(candidateSection).toBeTruthy();
    expect(boundSection?.textContent).toContain("已对齐项目");
    expect(boundSection?.textContent).toContain("缺项项目");
    expect(candidateSection?.textContent).toContain("syn-v2 候选");
    expect(candidateSection?.textContent).toContain("已有规范，未绑定（不猜测版本）");

    // Action 1: 仅绑定 -> calls bindProjectHarnessTemplate only, NOT apply
    const bindOnlyBtn = swCard!.querySelector<HTMLButtonElement>('[data-testid="harness-inline-bind-p-cand-syn"]');
    expect(bindOnlyBtn?.textContent?.trim()).toBe("仅绑定");
    await act(async () => {
      bindOnlyBtn!.click();
    });
    await flush(5);
    expect(bindMock).toHaveBeenCalledWith("p-cand-syn", { templateId: "sw", version: "1.1" });
    expect(applyMock).not.toHaveBeenCalled();

    // Action 2: 预览后补齐 -> triggers preview modal
    const previewFillBtn = swCard!.querySelector<HTMLButtonElement>('[data-testid="harness-inline-candidate-fill-p-cand-syn"]');
    expect(previewFillBtn?.textContent?.trim()).toBe("预览后补齐");
    await act(async () => {
      previewFillBtn!.click();
    });
    await flush(5);
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
  });

  // ==========================================================================
  // 7. 浏览器放大紧凑窄条 CompactThreadStrip.tsx
  // ==========================================================================
  it("7. CompactThreadStrip sorts by unified 5-state lamp priority, selects thread + exits expanded mode on click, and exits on Esc", async () => {
    const mkRow = (id: string, title: string, extra: Partial<PreparedSidebarRow> & { tPatch?: Partial<ConversationThreadRecord> } = {}): PreparedSidebarRow => ({
      nodeId: "n1",
      nodeOnline: true,
      threadKey: JSON.stringify(["n1", id]),
      hasPendingApproval: extra.hasPendingApproval ?? false,
      childRunning: extra.childRunning,
      outcome: extra.outcome,
      t: makeThread({ threadId: id, title, lastActivityAt: BASE_ISO, ...(extra.tPatch ?? {}) }),
    });

    // Deliberately unsorted input order
    const rows: PreparedSidebarRow[] = [
      mkRow("t-idle", "普通空闲"),
      mkRow("t-done", "完成未读", { outcome: "ok" }),
      mkRow("t-err", "报错对话", { tPatch: { status: "error" } }),
      mkRow("t-bg", "后台等待", { tPatch: { backgroundWaiting: true, backgroundWait: { waiting: true, count: 1, tasks: [] } } }),
      mkRow("t-run", "正在运行", { tPatch: { status: "running" } }),
      mkRow("t-app", "等待审批", { hasPendingApproval: true }),
    ];

    const onSelectThread = vi.fn();
    const onExitBrowserExpanded = vi.fn();
    const unreadKeys = new Set([JSON.stringify(["n1", "t-done"])]);

    await act(async () => {
      root.render(
        h(CompactThreadStrip, {
          rows,
          uiMeta: {},
          unreadKeys,
          onSelectThread,
          onExitBrowserExpanded,
        }),
      );
    });

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-compact-thread-id]"));
    expect(buttons.map((b) => b.getAttribute("data-compact-thread-id"))).toEqual([
      "t-app",
      "t-run",
      "t-bg",
      "t-err",
      "t-done",
      "t-idle",
    ]);

    // Verify unified 5-state lamps rendered on each row
    expect(buttons[0]?.querySelector('[data-status-lamp="waiting_approval"]')).toBeTruthy();
    expect(buttons[1]?.querySelector('[data-status-lamp="running"]')).toBeTruthy();
    expect(buttons[2]?.querySelector('[data-status-lamp="background_waiting"]')).toBeTruthy();
    expect(buttons[3]?.querySelector('[data-status-lamp="error"]')).toBeTruthy();
    expect(buttons[4]?.querySelector('[data-status-lamp="completed_unread"]')).toBeTruthy();
    expect(buttons[5]?.querySelector("[data-status-lamp]")).toBeNull();

    // Clicking a row switches thread AND exits browser expanded mode
    await act(async () => {
      buttons[1]!.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith("n1", "t-run");
    expect(onExitBrowserExpanded).toHaveBeenCalledTimes(1);

    // Pressing Esc exits browser expanded mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(onExitBrowserExpanded).toHaveBeenCalledTimes(2);

    // If a modal dialog is open, Esc must NOT exit browser expanded mode prematurely
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      expect(onExitBrowserExpanded).toHaveBeenCalledTimes(2);
    } finally {
      modal.remove();
    }
  });

  // ==========================================================================
  // 8. 右侧悬浮卡上下文占用 FloatingContextUsage.tsx
  // ==========================================================================
  it("8. FloatingContextUsage covers all 4 states (measured, estimated, awaiting_update on switch/compact/reconnect, and empty '—' for new blank thread after node reconnect)", async () => {
    const entries = makeNodeView().snapshot!.entries;

    // 1) measured
    const measuredState = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "claude-opus-4-6",
        contextUsage: {
          status: "measured",
          used: 50_000,
          size: 200_000,
          modelId: "claude-opus-4-6",
          updatedAt: "2026-12-17T08:05:00.000Z",
        },
      },
      undefined,
      "online",
      "2026-12-17T08:00:00.000Z",
      entries,
    );
    expect(measuredState.status).toBe("measured");
    await act(async () => {
      root.render(h(FloatingContextUsage, { usage: measuredState }));
    });
    let el = host.querySelector('[data-testid="composer-context-usage"]');
    expect(el?.getAttribute("data-context-source")).toBe("measured");
    expect(el?.textContent).toContain("25%");
    expect(el?.textContent).not.toContain("估算");

    // 2) estimated (explicit estimated OR legacy usageUsed inferred from catalog)
    const estimatedState = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "claude-opus-4-6",
        usageUsed: 40_000,
        updatedAt: "2026-12-17T08:05:00.000Z",
      },
      undefined,
      "online",
      undefined,
      entries,
    );
    expect(estimatedState).toMatchObject({ status: "estimated", used: 40_000, size: 200_000 });
    await act(async () => {
      root.render(h(FloatingContextUsage, { usage: estimatedState }));
    });
    el = host.querySelector('[data-testid="composer-context-usage"]');
    expect(el?.getAttribute("data-context-source")).toBe("estimated");
    expect(el?.textContent).toContain("估算");
    expect(el?.textContent).toContain("~20%");

    // 3a) awaiting_update: model switched (via mismatching modelId OR explicit reason)
    const switchedState = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "gemini-2.5-pro",
        contextUsage: {
          status: "measured",
          used: 90_000,
          size: 200_000,
          modelId: "claude-opus-4-6",
          updatedAt: "2026-12-17T08:05:00.000Z",
        },
      },
      undefined,
      "online",
      undefined,
      entries,
    );
    expect(switchedState.status).toBe("awaiting_update");
    expect(switchedState.tooltip).toContain("切换模型");

    // 3b) awaiting_update: /compact
    const compactedState = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "claude-opus-4-6",
        contextUsage: {
          status: "measured",
          used: 90_000,
          size: 200_000,
          modelId: "claude-opus-4-6",
          updatedAt: "2026-12-17T08:05:00.000Z",
        },
      },
      { compactedAt: "2026-12-17T08:06:00.000Z" },
      "online",
      undefined,
      entries,
    );
    expect(compactedState.status).toBe("awaiting_update");
    expect(compactedState.tooltip).toContain("压缩");

    // 3c) awaiting_update: reconnected (nodeLastReconnectedAt > usage.updatedAt)
    const reconnectedState = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "claude-opus-4-6",
        contextUsage: {
          status: "measured",
          used: 90_000,
          size: 200_000,
          modelId: "claude-opus-4-6",
          updatedAt: "2026-12-17T08:05:00.000Z",
        },
      },
      undefined,
      "online",
      "2026-12-17T08:07:00.000Z",
      entries,
    );
    expect(reconnectedState.status).toBe("awaiting_update");
    await act(async () => {
      root.render(h(FloatingContextUsage, { usage: reconnectedState }));
    });
    el = host.querySelector('[data-testid="composer-context-usage"]');
    expect(el?.getAttribute("data-context-source")).toBe("awaiting_update");
    expect(el?.textContent?.trim()).toBe("等待更新");
    expect(el?.textContent).not.toContain("45%");

    // 4) empty: brand-new empty thread AFTER node reconnected STILL shows 'empty' ('—'), never '等待更新'
    const emptyAfterReconnect = deriveFloatingContextUsage(
      {
        entryId: "claude",
        modelId: "claude-opus-4-6",
        usageUsed: null,
        usageSize: null,
        updatedAt: "2026-12-17T08:01:00.000Z",
      },
      undefined,
      "reconnecting",
      "2026-12-17T08:09:00.000Z",
      entries,
    );
    expect(emptyAfterReconnect.status).toBe("empty");
    await act(async () => {
      root.render(h(FloatingContextUsage, { usage: emptyAfterReconnect }));
    });
    el = host.querySelector('[data-testid="composer-context-usage"]');
    expect(el?.getAttribute("data-context-source")).toBe("empty");
    expect(el?.textContent?.trim()).toBe("—");
  });

  // ==========================================================================
  // 9. 右栏项目面板「在做 / 待验」程序自动联动 deriveProjectPanelItems
  // ==========================================================================
  it("9. deriveProjectPanelItems auto-links active main threads into 做 (deduped, excluding subagents/bots/archived) and merges explicit [待验] + awaitingDecisions(verify) + stale/fail/partial verify summary into 待验", () => {
    const plan: ProjectHarnessPlanResolution = {
      status: "ok",
      entryPlanRelPath: "docs/harness/plan.md",
      currentStage: "Wave 3 Batch 2",
      masterPlan: null,
      activeLeaves: [],
      conflicts: [],
      lastUpdatedAt: BASE_ISO,
      lastUpdatedLabel: "plan.md",
      lastUpdatedRelPath: "docs/harness/plan.md",
      todos: [
        {
          itemId: "todo-explicit-doing",
          status: "in_progress",
          title: "显式在做任务（已绑定对话）",
          waitingKind: null,
          waitingLabel: null,
          authorKind: null,
          source: { label: "对话", href: "thread://t-already-listed" },
          date: null,
          decisionId: null,
          discussionRef: null,
          tags: [],
          rawLine: "",
          lineNumber: 1,
        },
        {
          itemId: "todo-explicit-verify",
          status: "pending_verify",
          title: "显式待验条目",
          waitingKind: "verify",
          waitingLabel: "等你验",
          authorKind: null,
          source: null,
          date: null,
          decisionId: "dec-dup",
          discussionRef: null,
          tags: [],
          rawLine: "",
          lineNumber: 2,
        },
      ],
      ideas: [],
      recentMistakes: [],
      awaitingDecisions: [
        {
          decisionId: "dec-dup",
          title: "显式待验条目",
          waitingKind: "verify",
          waitingLabel: "等你验",
          origin: "plan_md",
          source: null,
          inboxItemId: null,
        },
        {
          decisionId: "dec-verify-new",
          title: "联调验收待签收",
          waitingKind: "verify",
          waitingLabel: "等你验",
          origin: "plan_md",
          source: null,
          inboxItemId: "inbox-99",
        },
        {
          decisionId: "dec-design",
          title: "架构方案二选一",
          waitingKind: "decision",
          waitingLabel: "等你定",
          origin: "plan_md",
          source: null,
          inboxItemId: null,
        },
      ],
    };

    const activeThreads: ThreadRecord[] = [
      makeThread({ threadId: "t-already-listed", projectId: "p-main", status: "running", title: "已列入计划的对话" }),
      makeThread({ threadId: "t-live-main", projectId: "p-main", status: "running", title: "新开主对话" }),
      makeThread({
        threadId: "t-bg-main",
        projectId: "p-main",
        status: "idle",
        backgroundWaiting: true,
        backgroundWait: { waiting: true, count: 1, tasks: [] },
        title: "后台等待主对话",
      }),
      // Excluded candidates:
      makeThread({ threadId: "t-sub", projectId: "p-main", parentThreadId: "t-live-main", status: "running", title: "子代理" }),
      makeThread({ threadId: "t-bot-id", projectId: "p-main", botId: "b-1", status: "running", title: "Bot1" }),
      makeThread({ threadId: "t-bot-origin", projectId: "p-main", originKind: "bot", status: "running", title: "Bot2" }),
      makeThread({ threadId: "t-archived", projectId: "p-main", archived: true, status: "running", title: "已归档" }),
      makeThread({ threadId: "t-other-proj", projectId: "p-second", status: "running", title: "其它项目" }),
      makeThread({ threadId: "t-idle", projectId: "p-main", status: "idle", title: "普通空闲" }),
    ];

    const mkVerify = (overallStatus: ProjectHarnessVerifyState["summary"]["overallStatus"]): ProjectHarnessVerifyState => ({
      projectId: "p-main",
      currentGitHead: "abc123",
      currentWorktreeFingerprint: "fp-1",
      fingerprintAvailable: true,
      commands: [
        {
          commandId: "cmd-1",
          name: "全量单测",
          command: "pnpm test",
          kind: "test",
          scope: "full",
          timeoutMs: 300_000,
          createdAt: BASE_ISO,
          updatedAt: BASE_ISO,
        },
      ],
      latestRunsByCommandId: {},
      recentRuns: [],
      activeRuns: [],
      summary: {
        overallStatus,
        statusLabel: overallStatus,
        totalCommands: 1,
        fullGateCommands: 1,
        passedCommands: overallStatus === "pass" ? 1 : 0,
        failedCommands: overallStatus === "fail" ? 1 : 0,
        staleCommands: overallStatus === "stale" ? 1 : 0,
        missingCommands: overallStatus === "partial_missing" ? 1 : 0,
        latestRanAt: BASE_ISO,
        totalPassedTests: overallStatus === "pass" ? 10 : 0,
        totalFailedTests: overallStatus === "fail" ? 1 : 0,
        totalSkippedTests: 0,
        staleAfterCodeEdit: overallStatus === "stale",
        gaps: [],
      },
    });

    // stale verify summary -> auto-merged into verifyItems
    const resStale = deriveProjectPanelItems(plan, activeThreads, "p-main", mkVerify("stale"));
    expect(resStale.doingItems.map((i) => i.itemId)).toEqual([
      "todo-explicit-doing",
      "active-thread:t-live-main",
      "active-thread:t-bg-main",
    ]);
    expect(resStale.doingItems[1]?.source).toEqual({ label: "打开对话", href: "thread://t-live-main" });
    expect(resStale.doingItems[2]?.source).toEqual({ label: "打开对话", href: "thread://t-bg-main" });

    // verifyItems has explicit [待验] + deduped awaitingDecisions(verify) + stale summary (excludes waitingKind="decision")
    expect(resStale.verifyItems.map((i) => i.itemId)).toEqual([
      "todo-explicit-verify",
      "awaiting-verify:dec-verify-new",
      "verify-summary",
    ]);
    expect(resStale.verifyItems[1]?.source?.href).toBe("syn://inbox?itemId=inbox-99");
    expect(resStale.verifyItems[2]?.title).toContain("代码有新改动");
    expect(resStale.verifyItems[2]?.source?.href).toBe("project-verify://rerun");

    // fail & partial_missing also auto-merge verify-summary with distinct titles
    const resFail = deriveProjectPanelItems(plan, activeThreads, "p-main", mkVerify("fail"));
    expect(resFail.verifyItems.find((i) => i.itemId === "verify-summary")?.title).toContain("未通过");

    const resPartial = deriveProjectPanelItems(plan, activeThreads, "p-main", mkVerify("partial_missing"));
    expect(resPartial.verifyItems.find((i) => i.itemId === "verify-summary")?.title).toContain("尚未完整通过");

    // pass does NOT emit verify-summary
    const resPass = deriveProjectPanelItems(plan, activeThreads, "p-main", mkVerify("pass"));
    expect(resPass.verifyItems.some((i) => i.itemId === "verify-summary")).toBe(false);
  });

  it("R1 regressions: B10 effort-suffixed model matching & NB3 quote identity cleanup", () => {
    // B10: modelId with effort suffix matches base reported modelId without stuck awaiting_update
    const threadWithEffort = makeThread({
      threadId: "t-effort",
      entryId: "codex",
      modelId: "gpt-6.3-astra[xhigh]",
      usageUsed: 42_000,
      usageSize: 258_400,
    });
    const rt = {
      contextUsage: {
        status: "measured" as const,
        used: 42_000,
        size: 258_400,
        modelId: "gpt-6.3-astra",
        updatedAt: BASE_ISO,
      },
    };
    const resolved = deriveFloatingContextUsage(threadWithEffort, rt, "online");
    expect(resolved.status).toBe("measured");
    if (resolved.status === "measured") {
      expect(resolved.used).toBe(42_000);
      expect(resolved.size).toBe(258_400);
    }

    // NB3: clearSentQuotes removes only the sent quote identity, preserving quotes added while sending
    const key = "n1:t-quote-nb3";
    const quoteA = { text: "引用 A", threadId: "t1", itemId: "i1" };
    const quoteB = { text: "引用 B", threadId: "t1", itemId: "i2" };
    addQuote(key, quoteA);
    // Simulate user removing A and adding B while A is in flight
    removeQuote(key, 0);
    addQuote(key, quoteB);
    clearSentQuotes(key, [quoteA]);
    expect(useQuoteSelection.getState().quotes[key]).toEqual([quoteB]);
    clearSentQuotes(key, [quoteB]);
  });
});
