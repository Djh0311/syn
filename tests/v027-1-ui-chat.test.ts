// @vitest-environment happy-dom
import { existsSync } from "node:fs";
import { createRef } from "react";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type GavelTicket, type WorkflowItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { App } from "../src/renderer/App";
import { SpotlightApp, spotlightEscape } from "../src/renderer/SpotlightApp";
import { AnchoredPopover, computeAnchoredPopoverPosition } from "../src/renderer/ui/AnchoredPopover";
import { BotDraftChatView, ChatView, ContextBadge, DraftChatView } from "../src/renderer/features/chat/ChatView";
import { BotModelPicker } from "../src/renderer/features/bots/BotsView";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { ContextUsage } from "../src/renderer/widgets/ChatCore/PlanPanel";
import { ProjectSettingsModal } from "../src/renderer/widgets/ProjectSettingsModal";
import { ProjectSettingsPopover } from "../src/renderer/widgets/ProjectSettingsPopover";
import { Sidebar, viewHints } from "../src/renderer/widgets/AppShell/Sidebar";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { WorktreeBar } from "../src/renderer/widgets/ChatCore/WorktreeBar";
import * as uiModule from "../src/renderer/ui";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const at = "2026-12-07T08:00:00.000Z";
const initialState = store.useWorkbench.getState();

function makeBot(overrides: Record<string, unknown> = {}) {
  return {
    botId: "b1",
    name: "总控助理",
    mode: "persistent" as const,
    entryId: "agy",
    modelId: "claude-opus-4-6",
    recipeFile: "b1.md",
    status: "idle" as const,
    maxNativeCompacts: 1,
    compactTriggerRatio: 0.75,
    postCompactRolloverRatio: 0.85,
    fallbackRolloverRatio: 0.9,
    nativeCompactCount: 0,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return KernelSnapshot.parse({
    epoch: "e-v027-1",
    seq: 1,
    machine: { machineId: "m-local", displayName: "本机", hostname: "local", osKind: "linux" },
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        defaultModelId: "claude-opus-4-6",
        models: [
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high"] },
          { modelId: "gemini-3-pro", name: "Gemini 3 Pro", efforts: ["low", "high"] },
        ],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "claude",
        label: "Claude CLI",
        command: "claude",
        installed: true,
        models: [
          { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", efforts: ["low", "medium", "high"] },
        ],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      { projectId: "p-sys", machineId: "m-local", name: "系统会话", cwd: "/tmp/sys", isSystem: true, createdAt: at, updatedAt: at },
      { projectId: "p-work", machineId: "m-local", name: "主项目", cwd: "/tmp/work", createdAt: at, updatedAt: at },
    ],
    threads: [],
    bots: [],
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    ...overrides,
  });
}

function makeStartupContext() {
  return {
    docPath: "我是谁.md" as const,
    label: "我是谁（精简版）" as const,
    charCount: 12,
    content: "我是测试用户，简洁回答。",
    fullContent: "我是测试用户，简洁回答。",
    verificationHint: "仅首轮带入",
    promptBlock: "我是测试用户",
    includesProjectCards: false as const,
    updatedAt: at,
  };
}

let host: HTMLDivElement;
let root: Root;

async function renderEl(el: React.ReactElement) {
  await act(async () => {
    root.render(el);
  });
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

beforeEach(() => {
  ensureTestStorage();
  clearResourceStore();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  store.useWorkbench.setState(initialState, true);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.synDesktop;
});

describe("v0.2.7.1 UI Chat, Popovers, Effort & Boundaries", () => {
  it("1. P0: switching from Bots view (draftBotChat or bot thread) to Chat view always succeeds and never gets hijacked back", async () => {
    const botThread = {
      threadId: "t-bot",
      projectId: "p-sys",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      title: "总控助理对话",
      status: "idle" as const,
      archived: false,
      originKind: "bot" as const,
      originId: "b1",
      botId: "b1",
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };
    const userThread = {
      threadId: "t-user",
      projectId: "p-work",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      title: "正常主对话",
      status: "idle" as const,
      archived: false,
      originKind: "user" as const,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };
    const snap = makeSnapshot({
      bots: [
        makeBot({ botId: "b1", name: "总控助理", mode: "persistent", activeThreadId: "t-bot" }),
        makeBot({ botId: "b2", name: "单次助手", mode: "oneshot" }),
      ],
      schedules: [
        {
          scheduleId: "s1",
          name: "晨间巡检",
          projectId: "p-work",
          entryId: "agy",
          cron: "0 8 * * *",
          prompt: "检查状态",
          autoArchiveOnSuccess: true,
          enabled: true,
          createdAt: at,
          updatedAt: at,
        },
      ],
      threads: [botThread, userThread],
    });
    const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true };
    window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
    vi.spyOn(store, "bootstrap").mockImplementation(async () => {
      store.useWorkbench.setState({
        nodes: { n1: { config, status: "online", snapshot: snap } },
        selected: { nodeId: "n1", threadId: "t-user" },
      });
    });
    vi.spyOn(store, "selectThread").mockImplementation(async (nodeId, threadId) => {
      store.useWorkbench.setState({ selected: { nodeId, threadId }, draftChat: undefined, draftBotChat: undefined });
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getSettings: async () => ({}),
      getAlerts: async () => ({ alerts: [], sourceErrors: [] }),
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: makeStartupContext() }),
      getThreadContextState: async () => ({ enabled: true, applied: false }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
      gatewayQuotas: async () => ({ sources: [] }),
    } as never);

    localStorage.setItem("syn-ui:active-view", "bots");
    await renderEl(h(App));

    // Click oneshot bot -> renders BotDraftChatView inside bots view
    await click(document.querySelector('[data-bot-row="b2"] button'));
    expect(store.useWorkbench.getState().draftBotChat?.botId).toBe("b2");
    expect(document.querySelector('[data-testid="bot-draft-chat-view"]')).toBeTruthy();

    // Now click left-rail 「对话」 -> MUST switch cleanly to chat view and never snap back to BotDraftChatView!
    await click(document.querySelector('[data-rail-nav-id="chat"]'));
    expect(store.useWorkbench.getState().draftBotChat).toBeUndefined();
    expect(document.querySelector('[data-testid="bot-draft-chat-view"]')).toBeNull();
    expect(localStorage.getItem("syn-ui:active-view")).toBe("chat");
    expect(store.useWorkbench.getState().selected?.threadId).toBe("t-user");

    // Go back to bots, open persistent bot thread, then click 「对话」 when no user threads exist -> enters DraftChatView (not stuck on bot thread)
    await click(document.querySelector('[data-rail-nav-id="bots"]'));
    await click(document.querySelector('[data-bot-row="b1"] button'));
    expect(store.useWorkbench.getState().selected?.threadId).toBe("t-bot");

    const snapNoUserThreads = makeSnapshot({ ...snap, threads: [botThread] });
    await act(async () => {
      store.useWorkbench.setState((s) => ({
        nodes: { n1: { ...s.nodes.n1, snapshot: snapNoUserThreads } },
      }));
    });
    await click(document.querySelector('[data-rail-nav-id="chat"]'));
    expect(store.useWorkbench.getState().selected).toBeUndefined();
    expect(store.useWorkbench.getState().draftChat).toBeTruthy();
    expect(document.querySelector('[data-testid="draft-chat-view"]')).toBeTruthy();

    // Clicking schedule in Schedules view switches cleanly to BotScheduleStage
    await click(document.querySelector('[data-rail-nav-id="schedules"]'));
    await click(document.querySelector('[data-schedule-row="n1:s1"] button'));
    expect(document.body.textContent).toContain("到点执行指令");
  });

  it("2. AnchoredPopover portals to body, clamps within 40px topbar & viewport, and prevents Escape bleed", async () => {
    const pos = computeAnchoredPopoverPosition({
      anchor: { top: 10, bottom: 28, left: 2, right: 40, width: 38, height: 18 },
      panelWidth: 280,
      panelHeight: 200,
      viewportWidth: 640,
      viewportHeight: 400,
      placement: "top",
      align: "start",
      topSafeInset: 40,
      minLeftBound: 260,
    });
    expect(pos.resolvedPlacement).toBe("bottom");
    expect(pos.top).toBeGreaterThanOrEqual(40);
    expect(pos.left).toBeGreaterThanOrEqual(260);
    expect(pos.maxHeight).toBeGreaterThan(0);

    const anchorRef = createRef<HTMLButtonElement>();
    const onClose = vi.fn();
    await renderEl(
      h(
        "div",
        null,
        h("button", { ref: anchorRef, type: "button" }, "Anchor"),
        h(
          AnchoredPopover,
          { open: true, onClose, anchorRef, dataTestId: "test-anchored-popover", children: h("div", null, "Popover Body") },
        ),
      ),
    );
    expect(host.querySelector('[data-testid="test-anchored-popover"]')).toBeNull();
    const portalEl = document.body.querySelector('[data-testid="test-anchored-popover"]');
    expect(portalEl).toBeTruthy();

    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("3. ContextBadge, PlanPanel ContextUsage, ModelPicker aliases & Spotlight Escape + Toaster", async () => {
    // 需求变更（开场白下拉双开关）：旧预期 ContextBadge 按钮显示「我是谁」且弹窗 aria-label="我是谁.md · 精简版" →
    // 新预期统一为「开场白」按钮（data-testid="opening-docs-trigger"）并弹出 aria-label="开场白" 的双开关面板（含「我是谁」与「AGENTS.md」）。
    await renderEl(
      h(ContextBadge, {
        ctx: makeStartupContext(),
        enabled: true,
        busy: false,
        toggle: async () => {},
      }),
    );
    const badgeBtn = host.querySelector('[data-testid="opening-docs-trigger"]')!;
    expect(badgeBtn.textContent).toContain("开场白");
    expect(badgeBtn.innerHTML).not.toContain("@[600px]:inline");
    await click(badgeBtn);
    const openingDialog = document.body.querySelector('[role="dialog"][aria-label="开场白"]');
    expect(openingDialog).toBeTruthy();
    expect(openingDialog?.textContent).toContain("我是谁");
    expect(openingDialog?.textContent).toContain("AGENTS.md");

    // ContextUsage menu portals to body
    await renderEl(h(ContextUsage, { used: 90, size: 100, onCompact: vi.fn(), onHandoff: vi.fn() }));
    await click(host.querySelector("button"));
    expect(document.body.querySelector('[role="menu"][aria-label="上下文快捷操作"]')).toBeTruthy();

    // ModelPicker resolves legacy alias antigravity -> agy without 「未选择」
    await renderEl(
      h(ModelPicker, {
        entries: makeSnapshot().entries,
        entryId: "antigravity",
        modelId: "claude-opus-4-6",
        lockedEntryId: "antigravity",
        onSelect: vi.fn(),
      }),
    );
    await click(document.querySelector('[data-testid="unified-model-picker-trigger"]'));
    const popover = document.querySelector('[data-testid="unified-model-picker-popover"]')!;
    expect(popover.textContent).toContain("已绑定 AGY");
    expect(popover.textContent).not.toContain("未选择");
    const rail = popover.querySelector('[aria-label="智能体"]')!;
    expect(rail.className).toContain("overflow-y-auto");
    expect(popover.innerHTML).not.toContain("height: 332px");

    // Pressing Escape on ModelPicker sets defaultPrevented so spotlightEscape does NOT hide Spotlight
    const hideSpotlight = vi.fn();
    const escHandler = (e: KeyboardEvent) => spotlightEscape(e, hideSpotlight);
    window.addEventListener("keydown", escHandler);
    try {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(hideSpotlight).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", escHandler);
    }
  });

  it("4. U1: DraftChatView no longer renders prepare-first-run-config or 首轮配置 button", async () => {
    const snap = makeSnapshot();
    const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true };
    store.useWorkbench.setState({
      nodes: { n1: { config, status: "online", snapshot: snap } },
      draftChat: {
        draftId: "d1",
        nodeId: "n1",
        projectId: "p-work",
        entryId: "agy",
        modelId: "claude-opus-4-6",
        effort: "high",
        text: "普通草稿消息",
      },
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: makeStartupContext() }),
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    await renderEl(h(DraftChatView, { draft: store.useWorkbench.getState().draftChat! }));
    expect(document.querySelector('[data-testid="prepare-first-run-config"]')).toBeNull();
    const prepButtons = [...document.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes("首轮配置"),
    );
    expect(prepButtons).toHaveLength(0);
    expect(document.body.textContent).not.toContain("首轮配置");
  });

  it("5. ChatHeaderShell removes global Search & History-Undo buttons from chat header, and all 5 surfaces wire effort", async () => {
    const snap = makeSnapshot({
      bots: [makeBot({ botId: "b1", name: "总控助理", mode: "persistent", effort: "high" })],
    });
    const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true };
    const nodeView: store.NodeView = { config, status: "online", snapshot: snap };
    store.useWorkbench.setState({ nodes: { n1: nodeView } });

    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: makeStartupContext() }),
      getThreadContextState: async () => ({ enabled: true, applied: false }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    const openSearch = vi.fn();
    const openHistoryUndo = vi.fn();
    const thread = {
      threadId: "t1",
      projectId: "p-work",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      effort: "high",
      title: "普通对话",
      originKind: "user" as const,
      queuedCount: 0,
      status: "idle" as const,
      archived: false,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };

    await renderEl(
      h(
        uiModule.RightPanelContext.Provider,
        { value: { open: false, toggle: vi.fn(), openSearch, openHistoryUndo } },
        h(ChatView, { node: nodeView, thread, drawer: false, toggleDrawer: vi.fn() }),
      ),
    );
    expect(document.querySelector('[data-testid="global-search-btn"]')).toBeNull();
    expect(document.querySelector('[data-testid="global-history-undo-btn"]')).toBeNull();
    expect(document.querySelector('[data-testid="unified-model-picker-trigger"]')?.textContent).toContain("高");

    // BotModelPicker persists effort to updateBot and displays saved bot.effort
    const updateBotSpy = vi.spyOn(store, "updateBot").mockResolvedValue(snap.bots[0] as never);
    await renderEl(h(BotModelPicker, { node: nodeView, bot: snap.bots[0] }));
    expect(document.querySelector('[data-testid="unified-model-picker-trigger"]')?.textContent).toContain("高");
    await click(document.querySelector('[data-testid="unified-model-picker-trigger"]'));
    const lowBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("低"),
    )!;
    await click(lowBtn);
    expect(updateBotSpy).toHaveBeenCalledWith("n1", "b1", {
      entryId: "agy",
      modelId: "claude-opus-4-6",
      effort: "low",
    });

    // DraftChatView passes effort on createThread + sendMessageToNode
    const createSpy = vi.spyOn(store, "createThread").mockResolvedValue(thread as never);
    const sendSpy = vi.spyOn(store, "sendMessageToNode").mockResolvedValue(undefined);
    vi.spyOn(store, "selectThread").mockResolvedValue(undefined);
    const draft = {
      draftId: "d-eff",
      nodeId: "n1",
      projectId: "p-work",
      entryId: "agy",
      modelId: "claude-opus-4-6",
      effort: "medium",
      text: "带着思考档位发消息",
    };
    store.useWorkbench.setState({ draftChat: draft });
    await renderEl(h(DraftChatView, { draft }));
    await click(document.querySelector('button[aria-label="发送"]'));
    expect(createSpy).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ effort: "medium" }),
      { select: false },
    );
    expect(sendSpy).toHaveBeenCalledWith(
      "n1",
      "t1",
      "带着思考档位发消息",
      "agy",
      "claude-opus-4-6",
      undefined,
      undefined,
      undefined,
      undefined,
      "medium",
    );

    // BotShortcut uses inline ContextBadge & passes effort + draftPerm + navigates workflows
    const sendBotMsg = vi.fn().mockResolvedValue({ thread });
    const updatePerm = vi.spyOn(store, "updateThreadPermissionMode").mockResolvedValue(undefined);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: makeStartupContext() }),
      sendBotMessage: sendBotMsg,
    } as never);
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockResolvedValue({ thread } as never);
    const onManageWf = vi.fn();
    await renderEl(
      h(BotShortcut, {
        open: true,
        setOpen: vi.fn(),
        openFull: vi.fn(),
        onManageWorkflows: onManageWf,
      }),
    );
    const ta = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="给机器人发消息"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(ta, "助手消息");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(document.querySelector('button[aria-label="发送"]'));
    expect(submitBotSpy).toHaveBeenCalledWith("n1", "b1", expect.objectContaining({ text: "助手消息", effort: "high" }));

    // SpotlightApp placeholder + header shrink-0 + ContextBadge + effort
    await renderEl(h(SpotlightApp));
    expect(document.querySelector("textarea")?.getAttribute("placeholder")).toContain("随时输入问题");
    const transferBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("转入主窗口"))!;
    expect(transferBtn.className).toContain("shrink-0");
    expect(updatePerm).not.toThrow;
  });

  it("6. Inbox badge, non-draggable fixed rail items, 0-confirm boundaries, L0 modelIdentity, FloatingQuotaRings 3x2, and deleted orphans", async () => {
    // Deleted orphan components & RightPanelButton
    expect(existsSync("src/renderer/components/FrictionMarkPopover.tsx")).toBe(false);
    expect(existsSync("src/renderer/components/SessionMcpToggle.tsx")).toBe(false);
    expect((uiModule as Record<string, unknown>).RightPanelButton).toBeUndefined();

    // L0 modelIdentity preserves -max / -ultra
    expect(store.sanitizePoisonedModelId("qwen-max")).toBe("qwen-max");
    expect(store.sanitizePoisonedModelId("gemini-3-ultra")).toBe("gemini-3-ultra");
    expect(store.isPoisonedDoubleEffortModelId("gemini-3-pro-high[high]")).toBe(true);

    // Sidebar fixed top 4 items are not draggable, usage hint updated, todoAlertCount rendered
    expect(viewHints.usage).toBe("算力与账号、独立分流、模型开关");
    await renderEl(
      h(Sidebar, {
        view: "chat",
        setView: vi.fn(),
        openDialog: vi.fn(),
        onNewChat: vi.fn(),
        todoAlertCount: 7,
      }),
    );
    const chatBtn = document.querySelector<HTMLButtonElement>('[data-rail-nav-id="chat"]')!;
    expect(chatBtn.getAttribute("draggable")).toBe("false");
    expect(chatBtn.closest("[data-sortable-id]")).toBeNull();
    expect(chatBtn.title).not.toContain("可拖动调整顺序");
    const todoBtn = document.querySelector<HTMLButtonElement>('[data-rail-nav-id="todo"]')!;
    expect(todoBtn.getAttribute("draggable")).toBe("false");
    expect(todoBtn.closest('[data-sortable-id="todo"]')).not.toBeNull();
    expect(todoBtn.closest('[data-sortable-id="todo"]')?.getAttribute("data-sortable-locked")).toBeNull();
    expect(todoBtn.textContent).toContain("7");

    // ProjectSettingsPopover: 0 confirm modal on archive & delete + max-h overflow-y-auto
    const snap = makeSnapshot();
    const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true };
    store.useWorkbench.setState({ nodes: { n1: { config, status: "online", snapshot: snap } } });
    const updateProj = vi.spyOn(store, "updateProject").mockResolvedValue(undefined);
    const delProj = vi.spyOn(store, "deleteProject").mockResolvedValue({ ok: true } as never);
    const closeMock = vi.fn();
    await renderEl(
      h(ProjectSettingsPopover, {
        nodeId: "n1",
        project: snap.projects[1],
        anchorRect: { top: 60, left: 40, bottom: 80, right: 200 },
        close: closeMock,
      }),
    );
    const projPopover = document.querySelector('[data-testid="project-settings-popover"]')!;
    expect(projPopover.className).toContain("overflow-y-auto");
    await click([...projPopover.querySelectorAll("button")].find((b) => b.textContent === "归档项目"));
    expect(updateProj).toHaveBeenCalledWith("n1", "p-work", { archived: true });
    await click([...projPopover.querySelectorAll("button")].find((b) => b.textContent === "移入回收站"));
    expect(delProj).toHaveBeenCalledWith("n1", "p-work");

    // ProjectSettingsModal: 0 confirm modal on delete
    await renderEl(h(ProjectSettingsModal, { nodeId: "n1", project: snap.projects[1], close: vi.fn() }));
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "移入回收站"));
    expect(delProj).toHaveBeenCalledTimes(2);

    // WorktreeBar: 0 confirm modal on discard
    const discardSpy = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getThreadWorktree: async () => ({
        branch: "feat/x",
        baseBranch: "main",
        status: "active",
        dirtyFiles: [],
        aheadCount: 0,
        hasUnmergedChanges: false,
        conflictInProgress: false,
        conflictFiles: [],
      }),
      discardThreadWorktree: discardSpy,
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      at,
      stale: true,
      generatedAt: new Date(Date.now() - 120_000).toISOString(),
      sources: ["agy", "codex", "claude", "cursor", "factory", "warp"].map((id) => ({
        id,
        kind: "lenny" as const,
        name: id,
        health: "ok" as const,
        remainingPct: 80,
        pools: [],
        accounts: [{ id: `${id}-acc`, label: `${id}@example.com`, state: "ready" as const }],
        summaryWindows: [{ id: "w", label: "7d", leftPct: 80, resetExpired: false }],
      })),
    } as never);
    await renderEl(
      h(WorktreeBar, {
        nodeId: "n1",
        threadId: "t1",
        meta: { branch: "feat/x", baseBranch: "main", status: "active" } as never,
        status: "idle",
        offline: false,
      }),
    );
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "丢弃副本"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(discardSpy).toHaveBeenCalledWith("t1");

    // FloatingQuotaRings: 4-per-row grid for 6 items, reads stale/generatedAt, no native title fighting hover
    await renderEl(h(QuotaProvider, null, h(FloatingQuotaRings, { onOpenUsage: vi.fn() })));
    const ringsCard = document.querySelector('[data-testid="floating-quota-rings"]')!;
    expect(ringsCard.textContent).toContain("额度待更新");
    expect(ringsCard.querySelector(".grid-cols-4")).toBeTruthy();
    const ringBtns = ringsCard.querySelectorAll('[data-testid="floating-quota-ring"]');
    expect(ringBtns).toHaveLength(6);
    expect(ringBtns[0].getAttribute("title")).toBeNull();

    // CommandPalette switches page node when picking remote toolbox/workflow
    const snap2 = makeSnapshot({
      tools: [{ toolId: "tool1", name: "远程脚本", purpose: "测试", kind: "oneshot", command: "echo 1", cwd: "/tmp/p", status: "stopped", createdAt: at, updatedAt: at }],
    });
    store.useWorkbench.setState({
      nodes: {
        n1: { config, status: "online", snapshot: snap },
        n2: { config: { ...config, nodeId: "n2", label: "Mac", isLocal: false }, status: "online", snapshot: snap2 },
      },
      pageNodeChoice: "n1",
    });
    const setViewSpy = vi.fn();
    await renderEl(
      h(CommandPalette, {
        close: vi.fn(),
        openThread: vi.fn(),
        newChat: vi.fn(),
        setView: setViewSpy,
      }),
    );
    const search = document.querySelector<HTMLInputElement>('input[type="text"], input:not([type])')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "远程脚本");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const toolOption = [...document.querySelectorAll('[role="option"], [data-index]')].find((el) =>
      el.textContent?.includes("远程脚本"),
    );
    await click(toolOption);
    expect(store.useWorkbench.getState().pageNodeChoice).toBe("n2");
    expect(setViewSpy).toHaveBeenCalledWith("toolbox");
  });

  it("BotShortcut ComposerLayout preserves model trigger min-width in compact 312px dock", async () => {
    const snap = makeSnapshot({
      bots: [makeBot({ botId: "b1", name: "总控助理", mode: "persistent", effort: "high" })],
    });
    const config = { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true };
    store.useWorkbench.setState({ nodes: { n1: { config, status: "online", snapshot: snap } } });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [{ id: "wf1", title: "工作流", source: "", body: "" }] }),
      getMemoryState: async () => ({ startupContext: makeStartupContext() }),
    } as never);

    await renderEl(h("div", { style: { width: "312px" } }, h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() })));
    const leftBar = document.querySelector('[data-testid="composer-bottom-left"]');
    const rightBar = document.querySelector('[data-testid="composer-bottom-right"]');
    expect(leftBar?.className).toContain("min-w-[168px]");
    expect(rightBar?.className).toContain("ml-auto");
    expect(document.querySelector('[data-testid="unified-model-picker-trigger"]')?.textContent).toContain("Claude Opus 4.6");
  });
});
