// @vitest-environment happy-dom
import { createElement as h, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KernelSnapshot,
  StartupContextPayload,
  type BotRecord,
  type ConversationThreadRecord,
  type ProjectRecord,
} from "../src/shared/protocol";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import * as store from "../src/renderer/store/workbenchStore";
import { AlertBanner } from "../src/renderer/ui/AlertBanner";
import { OpeningDocsPopover, ThreadOpeningDocs } from "../src/renderer/widgets/ChatCore/OpeningDocsPopover";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import {
  BotDraftChatView,
  BotErrorRecoveryNotice,
  ThreadErrorRecoverySection,
} from "../src/renderer/features/chat/BotDraftChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import WorkflowsView from "../src/renderer/features/capabilities/WorkflowsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const nowIso = "2026-12-16T08:00:00.000Z";

function makeStartupCtx(): StartupContextPayload {
  return StartupContextPayload.parse({
    docPath: "我是谁.md",
    label: "我是谁（精简版）",
    available: true,
    charCount: 16,
    content: "我是谁正文预览内容-UI",
    fullContent: "我是谁正文预览内容-UI",
    verificationHint: "核验提示",
    promptBlock: "我是谁正文预览内容-UI",
    includesProjectCards: false,
    updatedAt: nowIso,
    agentsMd: {
      docPath: "AGENTS.md",
      label: "全局协作约定（AGENTS.md）",
      available: true,
      charCount: 18,
      content: "AGENTS协作约定预览内容-UI",
      fullContent: "AGENTS协作约定预览内容-UI",
      promptBlock: "[全局协作约定 · AGENTS.md]\n\nAGENTS协作约定预览内容-UI",
      updatedAt: nowIso,
    },
  });
}

function makeBaseNode(opts?: {
  projects?: ProjectRecord[];
  threads?: ConversationThreadRecord[];
  bots?: BotRecord[];
}): store.NodeView {
  const projects: ProjectRecord[] = opts?.projects ?? [
    {
      projectId: "p-sys",
      machineId: "n1",
      name: "系统",
      cwd: "/tmp/sys",
      isSystem: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      projectId: "p-main",
      machineId: "n1",
      name: "主业务项目",
      cwd: "/tmp/main",
      isSystem: false,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  const bots: BotRecord[] = opts?.bots ?? [
    {
      botId: "b-main",
      name: "主业务 · 项目助手",
      projectId: "p-main",
      mode: "persistent",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      status: "idle",
      activeThreadId: null,
      previousThreadId: null,
      recipeFile: "recipe.md",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.6,
      fallbackRolloverRatio: 0.85,
      lastRatio: null,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  const snap = KernelSnapshot.parse({
    epoch: "epoch-1",
    seq: 1,
    machine: { machineId: "n1", displayName: "本机", hostname: "local", osKind: "wsl" },
    entries: [
      {
        id: "claude",
        label: "Claude",
        command: "claude",
        installed: true,
        capabilities: { loadSession: true, cancel: true, mcp: true, nativeCompact: false },
        models: [{ modelId: "claude-opus-4-6", name: "Opus 4.6" }],
        defaultModelId: "claude-opus-4-6",
      },
    ],
    projects,
    threads: opts?.threads ?? [],
    bots,
    tools: [],
    schedules: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
  return {
    config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:1", token: "tok", isLocal: true },
    status: "online",
    snapshot: snap,
  };
}

async function renderEl(el: ReturnType<typeof h>) {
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
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
  store.useWorkbench.setState({
    nodes: {},
    selected: undefined,
    items: [],
    draftChat: undefined,
    draftBotChat: undefined,
    botItemsByThread: {},
    loading: false,
  });
});

describe("Wave 2C UI — 开场白下拉双开关、Bot 三壳、C4 #3 报错卡顶对齐关闭、C4 #4 项目助手侧栏", () => {
  it("开场白下拉无总开关、双独立开关与文档预览、消费后端真实态、已带入禁用不假撤回", async () => {
    const ctx = makeStartupCtx();
    let whoamiEnabled = true;
    let agentsEnabled = true;

    const onToggleWhoami = vi.fn((next: boolean) => {
      whoamiEnabled = next;
    });
    const onToggleAgentsMd = vi.fn((next: boolean) => {
      agentsEnabled = next;
    });

    await renderEl(
      h(OpeningDocsPopover, {
        ctx,
        whoami: { enabled: whoamiEnabled, applied: false, available: true },
        agentsMd: { enabled: agentsEnabled, applied: false, available: true },
        onToggleWhoami,
        onToggleAgentsMd,
      }),
    );

    // 触发按钮只展开/收起，无外露总开关
    expect(document.querySelector('[data-testid="context-badge-toggle"]')).toBeNull();
    const trigger = host.querySelector('[data-testid="opening-docs-trigger"]')!;
    expect(trigger.textContent).toContain("开场白");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const dialog = document.querySelector('[role="dialog"][aria-label="开场白"]')!;
    expect(dialog).toBeTruthy();

    // 双独立开关可独立切换
    const swWhoami = dialog.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    const swAgents = dialog.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]')!;
    expect(swWhoami.disabled).toBe(false);
    expect(swAgents.disabled).toBe(false);
    await click(swWhoami);
    expect(onToggleWhoami).toHaveBeenCalledWith(false);
    expect(onToggleAgentsMd).not.toHaveBeenCalled();
    await click(swAgents);
    expect(onToggleAgentsMd).toHaveBeenCalledWith(false);

    // 点击文档名展开预览
    await click(dialog.querySelector('[data-testid="opening-preview-whoami"]'));
    expect(dialog.textContent).toContain("我是谁正文预览内容-UI");
    await click(dialog.querySelector('[data-testid="opening-preview-agents"]'));
    expect(dialog.textContent).toContain("AGENTS协作约定预览内容-UI");

    // 再次点击触发器收起弹窗
    await click(trigger);
    expect(document.querySelector('[role="dialog"][aria-label="开场白"]')).toBeNull();

    // ThreadOpeningDocs 消费后端真实返回态：已带入不可假撤回（开关禁用且保持 checked）
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      history: [],
      dailyState: null,
      proposals: [],
      startupContext: ctx,
    });
    vi.spyOn(store, "getThreadContextState").mockResolvedValue({
      threadId: "t-applied",
      enabled: true,
      applied: true,
      firstTurnSent: true,
      whoami: { enabled: true, applied: true, attempted: true, available: true },
      agentsMd: { enabled: false, applied: false, attempted: false, available: true },
    });
    const setSpy = vi.spyOn(store, "setThreadContextEnabled");

    await renderEl(h(ThreadOpeningDocs, { nodeId: "n1", threadId: "t-applied", locked: false }));
    await act(async () => {
      await Promise.resolve();
    });

    await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
    const appliedDialog = document.querySelector('[role="dialog"][aria-label="开场白"]')!;
    const appliedWhoami = appliedDialog.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    const appliedAgents = appliedDialog.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]')!;
    expect(appliedDialog.textContent).toContain("已带入");
    expect(appliedDialog.textContent).toContain("未带入");
    expect(appliedWhoami.disabled).toBe(true);
    expect(appliedWhoami.getAttribute("aria-checked")).toBe("true");
    expect(appliedAgents.disabled).toBe(true);
    expect(appliedAgents.getAttribute("aria-checked")).toBe("false");
    await click(appliedWhoami);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("Bot 三壳（BotDraftChatView / BotShortcut / SpotlightApp）解除硬编码锁死 + 空接棒与加载态底栏 0 DOM + 顶部入口未发首句可切/发后只读", async () => {
    const ctx = makeStartupCtx();
    const node = makeBaseNode();
    store.useWorkbench.setState({
      nodes: { n1: node },
      draftBotChat: { nodeId: "n1", botId: "b-main", text: "" },
      botItemsByThread: {},
      items: [],
    });

    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      history: [],
      dailyState: null,
      proposals: [],
      startupContext: ctx,
    });
    vi.spyOn(store, "getThreadContextState").mockResolvedValue({
      threadId: "t-handoff-empty",
      enabled: true,
      applied: false,
      firstTurnSent: false,
      whoami: { enabled: true, applied: false, attempted: false, available: true },
      agentsMd: { enabled: true, applied: false, attempted: false, available: true },
    });
    const setContextSpy = vi.spyOn(store, "setThreadContextEnabled").mockResolvedValue({
      threadId: "t-handoff-empty",
      enabled: false,
      applied: false,
      firstTurnSent: false,
      whoami: { enabled: false, applied: false, attempted: false, available: true },
      agentsMd: { enabled: true, applied: false, attempted: false, available: true },
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: ctx }),
      getThreadContextState: async () => ({
        threadId: "t-handoff-empty",
        enabled: true,
        applied: false,
        firstTurnSent: false,
      }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    // 1. BotDraftChatView：未开聊时双开关解除锁死可真实切换
    await renderEl(h(BotDraftChatView, { draft: { nodeId: "n1", botId: "b-main", text: "" } }));
    await act(async () => {
      await Promise.resolve();
    });
    await click(host.querySelector('[data-testid="composer-auxiliary-bar"] [data-testid="opening-docs-trigger"]'));
    let swWhoami = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    let swAgents = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]')!;
    expect(swWhoami.disabled).toBe(false);
    expect(swAgents.disabled).toBe(false);
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：开场白默认全关（false），点击后从 false 切换为 true
    expect(swWhoami.getAttribute("aria-checked")).toBe("false");
    await click(swWhoami);
    expect(store.useWorkbench.getState().draftBotChat?.openingWhoamiEnabled).toBe(true);

    // 2. BotShortcut：未开聊时双开关解除锁死可切换
    await renderEl(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    await act(async () => {
      await Promise.resolve();
    });
    await click(host.querySelector('[data-testid="composer-auxiliary-bar"] [data-testid="opening-docs-trigger"]'));
    swWhoami = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    swAgents = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]')!;
    expect(swWhoami.disabled).toBe(false);
    expect(swAgents.disabled).toBe(false);
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：开场白默认全关（false），点击后从 false 切换为 true
    expect(swAgents.getAttribute("aria-checked")).toBe("false");
    await click(swAgents);
    expect(swAgents.getAttribute("aria-checked")).toBe("true");

    // 3. SpotlightApp：未开聊时双开关解除锁死可切换
    await renderEl(h(SpotlightApp));
    await act(async () => {
      await Promise.resolve();
    });
    await click(host.querySelector('[data-testid="composer-auxiliary-bar"] [data-testid="opening-docs-trigger"]'));
    swWhoami = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    swAgents = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]')!;
    expect(swWhoami.disabled).toBe(false);
    expect(swAgents.disabled).toBe(false);
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：开场白默认全关（false），点击后从 false 切换为 true
    expect(swWhoami.getAttribute("aria-checked")).toBe("false");
    await click(swWhoami);
    expect(swWhoami.getAttribute("aria-checked")).toBe("true");

    // 4. 空接棒（previousThreadId 已设、0 条 items）与加载态（loading: true）：底栏 0 DOM
    const emptyHandoffThread: ConversationThreadRecord = {
      threadId: "t-handoff-empty",
      projectId: "p-main",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      originKind: "user",
      queuedCount: 0,
      title: "空接棒会话",
      status: "idle",
      archived: false,
      previousThreadId: "t-old",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const activeNode = makeBaseNode({ threads: [emptyHandoffThread] });
    // 4a. 加载态 -> 底栏 0 DOM 且顶部也不提前显示
    store.useWorkbench.setState({
      nodes: { n1: activeNode },
      selected: { nodeId: "n1", threadId: emptyHandoffThread.threadId },
      items: [],
      loading: true,
    });
    await renderEl(h(ActiveThreadView, { node: activeNode, thread: emptyHandoffThread, drawer: false, toggleDrawer: vi.fn() }));
    expect(host.querySelector('[data-testid="composer-auxiliary-bar"]')).toBeNull();
    expect(host.querySelector('header [data-testid="opening-docs-trigger"]')).toBeNull();

    // 4b. 加载完毕的空接棒（未发首句）：底栏仍为 0 DOM，但顶部标题栏提供开场白入口且未发首句可切换
    store.useWorkbench.setState({ loading: false, items: [] });
    await renderEl(h(ActiveThreadView, { node: activeNode, thread: emptyHandoffThread, drawer: false, toggleDrawer: vi.fn() }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="composer-auxiliary-bar"]')).toBeNull();
    const headerTrigger = host.querySelector('header [data-testid="opening-docs-trigger"]');
    expect(headerTrigger).toBeTruthy();
    await click(headerTrigger);
    const headerWhoami = document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')!;
    expect(headerWhoami.disabled).toBe(false);
    await click(headerWhoami);
    expect(setContextSpy).toHaveBeenCalledWith("n1", "t-handoff-empty", { whoamiEnabled: false });

    // 4c. 发首句后：顶部入口仍可查看，但开关只读禁用
    store.useWorkbench.setState({
      items: [{ type: "user", itemId: "u-first", threadId: emptyHandoffThread.threadId, text: "已发首句", createdAt: nowIso }],
    });
    await renderEl(h(ActiveThreadView, { node: activeNode, thread: emptyHandoffThread, drawer: false, toggleDrawer: vi.fn() }));
    await act(async () => {
      await Promise.resolve();
    });
    const startedTrigger = host.querySelector('header [data-testid="opening-docs-trigger"]')!;
    expect(startedTrigger).toBeTruthy();
    if (startedTrigger.getAttribute("aria-expanded") !== "true") await click(startedTrigger);
    expect(document.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]')?.disabled).toBe(true);
  });

  it("C4 #3: AlertBanner bare、ThreadErrorRecoverySection（含“智能体没能接上”卡）与 BotErrorRecoveryNotice 关闭 × 顶对齐且点击彻底移除无空 <section>", async () => {
    // 1. AlertBanner bare 直接使用
    await renderEl(
      h(
        AlertBanner,
        { as: "section", variant: "error", bare: true, className: "rounded-xl border p-4" },
        h("div", null, "报错正文内容"),
      ),
    );
    const bareBanner = host.querySelector("section[role='alert']")!;
    expect(bareBanner.className).toContain("flex");
    expect(bareBanner.className).toContain("items-start");
    await click(bareBanner.querySelector('[data-testid="alert-banner-dismiss"]'));
    expect(host.querySelector("section")).toBeNull();

    // 2. ThreadErrorRecoverySection: “智能体没能接上” load_error 卡
    const baseThread: ConversationThreadRecord = {
      threadId: "t-err",
      projectId: "p-main",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      originKind: "user",
      queuedCount: 0,
      title: "出错会话",
      status: "load_error",
      loadErrorMessage: "会话恢复超时",
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const commonProps = {
      nodeId: "n1",
      project: undefined,
      entry: { id: "claude", label: "Claude", installed: true, models: [] } as never,
      items: [],
      lastUser: { type: "user" as const, itemId: "u1", threadId: "t-err", text: "hi", createdAt: nowIso },
      busy: false,
      isBusy: false,
      running: false,
      online: true,
      botAutoNew: false,
      refreshing: false,
      setRefreshing: vi.fn(),
      act: vi.fn(async (fn) => {
        await fn();
      }),
      submit: vi.fn(),
      editUserItem: vi.fn(),
      setInput: vi.fn(),
      clearDraftAttachmentsForThread: vi.fn(),
      focusComposer: vi.fn(),
      onOpenHandoff: vi.fn(),
    };

    await renderEl(h(ThreadErrorRecoverySection, { ...commonProps, thread: baseThread }));
    const loadErrCard = host.querySelector("section[role='alert']")!;
    expect(loadErrCard.textContent).toContain("智能体没能接上这个对话");
    expect(loadErrCard.className).toContain("flex");
    expect(loadErrCard.className).toContain("items-start");
    expect(loadErrCard.className).not.toContain("block");
    await click(loadErrCard.querySelector('[data-testid="alert-banner-dismiss"]'));
    expect(host.querySelector("section")).toBeNull();

    // 3. ThreadErrorRecoverySection: 普通 error 恢复卡点击 × 彻底移除且无残留空 <section>
    const errThread: ConversationThreadRecord = {
      ...baseThread,
      status: "error",
      errorMessage: "上游网关超时",
      loadErrorMessage: undefined,
    };
    await renderEl(h(ThreadErrorRecoverySection, { ...commonProps, thread: errThread }));
    const errCard = host.querySelector("section[role='alert']")!;
    expect(errCard.textContent).toContain("上游网关超时");
    expect(errCard.className).toContain("flex");
    expect(errCard.className).toContain("items-start");
    await click(errCard.querySelector('[data-testid="alert-banner-dismiss"]'));
    expect(host.querySelector("section")).toBeNull();

    // 4. BotErrorRecoveryNotice（助手报错卡）
    await renderEl(
      h(BotErrorRecoveryNotice, {
        error: "助手启动失败",
        refreshing: false,
        resetting: false,
        onRefresh: vi.fn(),
        onNewSession: vi.fn(),
      }),
    );
    const botErrCard = host.querySelector("[role='alert']")!;
    expect(botErrCard.textContent).toContain("助手启动失败");
    expect(botErrCard.className).toContain("flex");
    expect(botErrCard.className).toContain("items-start");
    await click(botErrCard.querySelector('[data-testid="alert-banner-dismiss"]'));
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  it("C4 #4: 新建项目助手立即在 Sidebar 按项目分组显示 SidebarProjectBotRow，不进最近/不拉回已归档/不抢置顶，点击留在 chat 打开 BotDraftChatView，发首句转真实线程 0 重复", async () => {
    const activeProject: ProjectRecord = {
      projectId: "p-main",
      machineId: "n1",
      name: "主业务项目",
      cwd: "/tmp/main",
      isSystem: false,
      archived: false,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const archivedProject: ProjectRecord = {
      projectId: "p-arch",
      machineId: "n1",
      name: "已归档旧项目",
      cwd: "/tmp/arch",
      isSystem: false,
      archived: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const pinnedThread: ConversationThreadRecord = {
      threadId: "t-pinned",
      projectId: "p-main",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      originKind: "user",
      queuedCount: 0,
      title: "置顶主线程",
      status: "idle",
      archived: false,
      pinned: true,
      pinnedAt: "2026-12-12T00:00:00.000Z",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
      lastActivityAt: "2026-12-12T00:00:00.000Z",
    };
    const archivedProjectBot: BotRecord = {
      botId: "b-arch-proj",
      name: "已归档项目助手",
      projectId: "p-arch",
      mode: "persistent",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      status: "idle",
      activeThreadId: null,
      previousThreadId: null,
      recipeFile: "recipe.md",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.6,
      fallbackRolloverRatio: 0.85,
      lastRatio: null,
      enabled: true,
      createdAt: "2026-12-16T09:00:00.000Z",
      updatedAt: "2026-12-16T09:00:00.000Z",
    };

    const node = makeBaseNode({
      projects: [
        {
          projectId: "p-sys",
          machineId: "n1",
          name: "系统",
          cwd: "/tmp/sys",
          isSystem: true,
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        activeProject,
        archivedProject,
      ],
      threads: [pinnedThread],
      bots: [archivedProjectBot],
    });

    // 置顶 t-pinned（时间戳早于新建助手，用于验证项目助手不抢置顶线程）
    localStorage.setItem(
      "syn-ui-meta-cache:v1",
      JSON.stringify({ "n1:t-pinned": { pinned: true, pinnedAt: "2026-12-12T00:00:00.000Z" } }),
    );
    localStorage.setItem("syn-sidebar-group-mode", "project");

    const newlyCreatedBot: BotRecord = {
      ...archivedProjectBot,
      botId: "b-proj-new",
      name: "主业务 · 新建助手",
      projectId: "p-main",
      createdAt: "2026-12-16T10:00:00.000Z",
      updatedAt: "2026-12-16T10:00:00.000Z",
    };

    vi.spyOn(nodeConn, "client").mockReturnValue({
      createBot: vi.fn().mockResolvedValue(newlyCreatedBot),
      getUiMeta: vi.fn().mockResolvedValue({ "t-pinned": { pinned: true, pinnedAt: "2026-12-12T00:00:00.000Z" } }),
      getMemoryState: vi.fn().mockResolvedValue({ history: [], dailyState: null, proposals: [], startupContext: makeStartupCtx() }),
      getWorkflows: vi.fn().mockResolvedValue({ items: [] }),
      getBotThreadDetail: vi.fn(),
    } as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      history: [],
      dailyState: null,
      proposals: [],
      startupContext: makeStartupCtx(),
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: async () => ({ items: [] }),
      getMemoryState: async () => ({ startupContext: makeStartupCtx() }),
      getQueuedMessages: async () => [],
      getProjectGitInfo: async () => ({ isGitRepo: false, worktreeAllowed: false }),
    } as never);

    store.useWorkbench.setState({
      nodes: { n1: node },
      selected: { nodeId: "n1", threadId: "t-pinned" },
      draftChat: undefined,
      draftBotChat: undefined,
      items: [],
    });

    let currentView: "chat" | "bots" = "chat";
    const setView = vi.fn((next: any) => {
      currentView = next;
    });

    const renderSidebar = () =>
      renderEl(
        h(Sidebar, {
          view: currentView,
          setView,
          openDialog: vi.fn(),
          onNewChat: vi.fn(),
        }),
      );

    await renderSidebar();
    expect(host.querySelector('button[data-bot-id="b-proj-new"]')).toBeNull();

    // 通过真实 store.createBot 创建绑定主业务项目的项目助手 -> 立即触发 bot-updated 并出现在 Sidebar
    await act(async () => {
      await store.createBot("n1", {
        name: newlyCreatedBot.name,
        projectId: activeProject.projectId,
        entryId: "claude",
        modelId: "claude-opus-4-6",
        mode: "persistent",
        enabled: true,
      });
    });

    const botRowBtn = host.querySelector<HTMLButtonElement>('button[data-bot-id="b-proj-new"]');
    expect(botRowBtn).toBeTruthy();
    expect(botRowBtn?.textContent).toContain("主业务 · 新建助手");
    // 不拉回已归档项目
    expect(host.querySelector('button[data-bot-id="b-arch-proj"]')).toBeNull();
    expect(host.textContent).not.toContain("已归档旧项目");
    // 不进「最近」分组
    const recentSection = host.querySelector('[data-testid="sidebar-recent-section"]');
    expect(recentSection?.querySelector('button[data-bot-id="b-proj-new"]')).toBeNull();
    // 不抢置顶线程：t-pinned 排在 b-proj-new 之前
    const orderedRowIds = [...host.querySelectorAll<HTMLElement>("button[data-thread-id], button[data-bot-id]")].map(
      (el) => el.getAttribute("data-thread-id") ?? `bot:${el.getAttribute("data-bot-id")}`,
    );
    expect(orderedRowIds.indexOf("t-pinned")).toBeGreaterThanOrEqual(0);
    expect(orderedRowIds.indexOf("bot:b-proj-new")).toBeGreaterThan(orderedRowIds.indexOf("t-pinned"));

    // 点击项目助手占位行：留在 "chat" 视图并设置 draftBotChat 打开 BotDraftChatView
    await click(botRowBtn);
    expect(currentView).toBe("chat");
    expect(store.useWorkbench.getState().draftBotChat).toMatchObject({ nodeId: "n1", botId: "b-proj-new" });

    // 渲染 BotDraftChatView 并发送首句生成真实线程 -> 自动切换且 Sidebar 0 重复
    const realBotThread: ConversationThreadRecord = {
      threadId: "t-bot-real-1",
      projectId: "p-main",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      botId: "b-proj-new",
      originKind: "bot",
      queuedCount: 0,
      title: "首句启动项目助手",
      status: "idle",
      archived: false,
      createdAt: "2026-12-16T10:05:00.000Z",
      updatedAt: "2026-12-16T10:05:00.000Z",
      lastActivityAt: "2026-12-16T10:05:00.000Z",
    };
    const submitBotSpy = vi.spyOn(store, "submitBotMessage").mockImplementation(async () => {
      const updatedBot = { ...newlyCreatedBot, activeThreadId: realBotThread.threadId };
      store.applyWorkbenchEvent("n1", { type: "thread-updated", thread: realBotThread });
      store.applyWorkbenchEvent("n1", { type: "bot-updated", bot: updatedBot });
      return { bot: updatedBot, thread: realBotThread, runId: "run-1", queued: false, deduplicated: false };
    });

    function ConnectedBotStage() {
      const liveDraft = store.useWorkbench((s) => s.draftBotChat);
      return h(
        "div",
        { className: "flex" },
        h(Sidebar, { view: "chat", setView, openDialog: vi.fn(), onNewChat: vi.fn() }),
        liveDraft ? h(BotDraftChatView, { draft: liveDraft }) : null,
      );
    }
    await renderEl(h(ConnectedBotStage));
    const ta = host.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "首句启动项目助手");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(host.querySelector('button[aria-label="发送"]'));
    // v0.3.14：旧位置参数 → 新唯一总口对象，首句仍启动该项目助手。
    expect(submitBotSpy).toHaveBeenCalledWith("n1", "b-proj-new", expect.objectContaining({ text: "首句启动项目助手" }));

    // 真实线程落盘后：占位行消失、真实线程行出现，0 重复
    expect(host.querySelector('button[data-bot-id="b-proj-new"]')).toBeNull();
    const realThreadRows = host.querySelectorAll('button[data-thread-id="t-bot-real-1"]');
    expect(realThreadRows).toHaveLength(1);
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n1", threadId: "t-bot-real-1" });
    expect(store.useWorkbench.getState().draftBotChat).toBeUndefined();
  });

  it("R1-B02: WorkflowsView 通用与项目工作流统一只读汇聚，无新建/编辑/删除按钮，可预览正文与带入新对话", async () => {
    // 使用独立 nodeId 避免命中其他用例在 useWorkflows 模块级缓存中的空列表
    const wfNodeId = "n-wf-b02";
    const baseNode = makeBaseNode({
      projects: [
        {
          projectId: "p-main",
          machineId: wfNodeId,
          name: "主业务项目",
          cwd: "/workspace/main",
          createdAt: nowIso,
          updatedAt: nowIso,
          archived: false,
          isSystem: false,
        },
      ],
    });
    const node: store.NodeView = {
      ...baseNode,
      config: { ...baseNode.config, nodeId: wfNodeId },
    };
    const fakeClient = {
      getWorkflows: vi.fn(async () => ({
        docPath: "工作流/",
        exists: true,
        items: [
          {
            id: "wf-global-1",
            title: "通用发版检查",
            source: "研发交付",
            summary: "发版前双核验",
            body: "来源：研发交付\n1. 跑全量回归\n2. 核对回滚预案",
            scope: "global" as const,
            filePath: "工作流/通用发版检查.md",
            readonly: false,
          },
          {
            id: "wf-proj-1",
            title: "项目灰度 SOP",
            source: "项目文档",
            summary: "主业务灰度步骤",
            body: "1. 先放 5% 流量\n2. 观察错误率 15 分钟",
            scope: "project" as const,
            projectId: "p-main",
            projectName: "主业务项目",
            filePath: "docs/harness/workflows/gray.md",
            readonly: true,
          },
        ],
        updatedAt: nowIso,
      })),
    };
    vi.spyOn(nodeConn, "client").mockReturnValue(fakeClient as never);
    vi.spyOn(nodeConn, "governanceClient").mockReturnValue(fakeClient as never);
    store.useWorkbench.setState({
      nodes: { [wfNodeId]: node },
      selected: undefined,
      draftChat: undefined,
      draftBotChat: undefined,
    });

    const onNewChat = vi.fn();
    await renderEl(h(WorkflowsView, { onNewChat }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 通用与项目工作流统一汇聚显示
    expect(host.textContent).toContain("通用发版检查");
    expect(host.textContent).toContain("项目灰度 SOP");
    expect(host.textContent).toContain("主业务项目");

    // 统一只读页：0 新建 / 编辑 / 删除按钮
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.some((b) => /新建工作流|编辑步骤|编辑|删除/.test(b.textContent ?? ""))).toBe(false);

    // 点击卡片弹出只读正文预览，且弹窗内也无编辑/删除按钮
    const projCardBtn = buttons.find((b) => b.textContent?.includes("项目灰度 SOP"));
    expect(projCardBtn).toBeTruthy();
    await click(projCardBtn!);
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("先放 5% 流量");
    expect(dialog?.textContent).toContain("观察错误率 15 分钟");
    expect(
      [...(dialog?.querySelectorAll("button") ?? [])].some((b) => /编辑|删除|保存/.test(b.textContent ?? "")),
    ).toBe(false);

    // 弹窗内可带入新对话
    const carryBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("带入新对话"));
    expect(carryBtn).toBeTruthy();
    await click(carryBtn!);
    expect(onNewChat).toHaveBeenCalledWith({
      nodeId: wfNodeId,
      workflowIds: ["wf-proj-1"],
      projectId: "p-main",
    });
  });

  it("R1-B06: OpeningDocsPopover 显示发送中/待确认态并禁改，ThreadOpeningDocs 按 nodeId:threadId 严格隔离缓存", async () => {
    const ctx = makeStartupCtx();

    // 1. attempted: true, applied: false -> 显示「发送中 / 送达待确认（暂不可改）」且开关禁用不可假改
    const onToggleWhoami = vi.fn();
    const onToggleAgentsMd = vi.fn();
    await renderEl(
      h(OpeningDocsPopover, {
        ctx,
        whoami: { enabled: true, applied: false, attempted: true, available: true },
        agentsMd: { enabled: true, applied: false, attempted: true, available: true },
        firstTurnSent: true,
        onToggleWhoami,
        onToggleAgentsMd,
      }),
    );
    await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
    const dialog = document.body.querySelector('[role="dialog"][aria-label="开场白"]');
    expect(dialog?.textContent).toContain("发送中 / 送达待确认（暂不可改）");
    const swWho = dialog?.querySelector<HTMLButtonElement>('[data-testid="opening-switch-whoami"]');
    const swAg = dialog?.querySelector<HTMLButtonElement>('[data-testid="opening-switch-agents"]');
    expect(swWho?.disabled).toBe(true);
    expect(swAg?.disabled).toBe(true);
    await click(swWho);
    await click(swAg);
    expect(onToggleWhoami).not.toHaveBeenCalled();
    expect(onToggleAgentsMd).not.toHaveBeenCalled();

    // 2. ThreadOpeningDocs 按 nodeId:threadId 隔离：在 n1:t-shared 关闭 whoami 后切换到同 threadId 的 n2:t-shared，绝不串状态
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      kbDir: "/tmp/kb",
      shelves: [],
      pending: [],
      startupContext: ctx,
      history: [],
    } as never);
    const stateByScope: Record<string, { whoamiEnabled: boolean; agentsMdEnabled: boolean }> = {
      "n1:t-shared": { whoamiEnabled: true, agentsMdEnabled: true },
      "n2:t-shared": { whoamiEnabled: true, agentsMdEnabled: true },
    };
    vi.spyOn(store, "getThreadContextState").mockImplementation(async (nodeId, threadId) => {
      const s = stateByScope[`${nodeId}:${threadId}`] ?? { whoamiEnabled: true, agentsMdEnabled: true };
      return {
        threadId,
        enabled: s.whoamiEnabled,
        applied: false,
        firstTurnSent: false,
        whoami: { enabled: s.whoamiEnabled, applied: false, attempted: false, available: true },
        agentsMd: { enabled: s.agentsMdEnabled, applied: false, attempted: false, available: true },
      };
    });
    vi.spyOn(store, "setThreadContextEnabled").mockImplementation(async (nodeId, threadId, patch) => {
      const key = `${nodeId}:${threadId}`;
      const cur = stateByScope[key] ?? { whoamiEnabled: true, agentsMdEnabled: true };
      const patchObj = typeof patch === "boolean" ? { whoamiEnabled: patch } : patch;
      const next = {
        whoamiEnabled: patchObj.whoamiEnabled ?? patchObj.enabled ?? cur.whoamiEnabled,
        agentsMdEnabled: patchObj.agentsMdEnabled ?? cur.agentsMdEnabled,
      };
      stateByScope[key] = next;
      return {
        threadId,
        enabled: next.whoamiEnabled,
        applied: false,
        firstTurnSent: false,
        whoami: { enabled: next.whoamiEnabled, applied: false, attempted: false, available: true },
        agentsMd: { enabled: next.agentsMdEnabled, applied: false, attempted: false, available: true },
      };
    });

    await renderEl(h(ThreadOpeningDocs, { nodeId: "n1", threadId: "t-shared", locked: false }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
    await click(document.body.querySelector('[data-testid="opening-switch-whoami"]'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked"),
    ).toBe("false");

    // 切换到不同节点但相同 threadId（n2:t-shared）：override 必须清空并反映 n2:t-shared 真实双开态
    await renderEl(h(ThreadOpeningDocs, { nodeId: "n2", threadId: "t-shared", locked: false }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    if (!document.body.querySelector('[role="dialog"][aria-label="开场白"]')) {
      await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
    }
    expect(
      document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("R1-B07: BotShortcut 与 SpotlightApp 重置会话后恢复默认双开开场白状态", async () => {
    const ctx = makeStartupCtx();
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      kbDir: "/tmp/kb",
      shelves: [],
      pending: [],
      startupContext: ctx,
      history: [],
    } as never);
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    const bot: BotRecord = {
      botId: "b-reset",
      name: "总控助理",
      entryId: "claude",
      modelId: "claude-opus-4-6",
      mode: "persistent",
      status: "idle",
      enabled: true,
      activeThreadId: null,
      previousThreadId: null,
      recipeFile: "recipe.md",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.6,
      fallbackRolloverRatio: 0.85,
      lastRatio: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const resetBotMock = vi.fn(async () => ({ ...bot, activeThreadId: null }));
    const fakeClient = {
      getWorkflows: vi.fn(async () => ({ docPath: "工作流/", exists: true, items: [], updatedAt: nowIso })),
      getThreadDetail: vi.fn(async () => ({ thread: null, items: [], pendingApprovals: [] })),
      resetBot: resetBotMock,
    };
    vi.spyOn(nodeConn, "client").mockReturnValue(fakeClient as never);
    vi.spyOn(nodeConn, "governanceClient").mockReturnValue(fakeClient as never);
    store.useWorkbench.setState({
      nodes: { n1: makeBaseNode({ bots: [bot], threads: [] }) },
    });

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：BotShortcut / SpotlightApp 默认开场白全关（false/false），手动全开后执行 /new 重置恢复默认全关（false/false）
    const toggleBothOnThenResetBySlashNew = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
      expect(
        document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked"),
      ).toBe("false");
      expect(
        document.body.querySelector('[data-testid="opening-switch-agents"]')?.getAttribute("aria-checked"),
      ).toBe("false");
      await click(document.body.querySelector('[data-testid="opening-switch-whoami"]'));
      await click(document.body.querySelector('[data-testid="opening-switch-agents"]'));
      expect(
        document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked"),
      ).toBe("true");
      expect(
        document.body.querySelector('[data-testid="opening-switch-agents"]')?.getAttribute("aria-checked"),
      ).toBe("true");

      // 通过 /new 触发 handleResetSession -> resetOpeningDocs 恢复默认双关
      // 先关闭开场白浮层，避免遮挡或干扰输入框提交
      await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
      const ta = host.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")!;
      expect(ta).toBeTruthy();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "/new");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(host.querySelector('button[aria-label="发送"]'));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      // 确认双开关已恢复默认双关（false / false）
      if (!document.body.querySelector('[role="dialog"][aria-label="开场白"]')) {
        await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
      }
      expect(
        document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked"),
      ).toBe("false");
      expect(
        document.body.querySelector('[data-testid="opening-switch-agents"]')?.getAttribute("aria-checked"),
      ).toBe("false");
    };

    // 1. BotShortcut 重置会话恢复默认双关
    await renderEl(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    await toggleBothOnThenResetBySlashNew();
    expect(resetBotMock).toHaveBeenCalledTimes(1);

    // 2. SpotlightApp 重置会话恢复默认双关
    await renderEl(h(SpotlightApp));
    await toggleBothOnThenResetBySlashNew();
    expect(resetBotMock).toHaveBeenCalledTimes(2);
  });

  it("R2-B07: BotShortcut 与 SpotlightApp 切助手 A(双关) → B → A 保持 A 的双关草稿不被重置", async () => {
    const ctx = makeStartupCtx();
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      kbDir: "/tmp/kb",
      shelves: [],
      pending: [],
      startupContext: ctx,
      history: [],
    } as never);
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);

    const makeBot = (botId: string, name: string): BotRecord => ({
      botId,
      name,
      entryId: "claude",
      modelId: "claude-opus-4-6",
      mode: "persistent",
      status: "idle",
      enabled: true,
      activeThreadId: null,
      previousThreadId: null,
      recipeFile: `${botId}.md`,
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.6,
      fallbackRolloverRatio: 0.85,
      lastRatio: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const botA = makeBot("bot-a", "总控助理");
    const botB = makeBot("bot-b", "专项助理B");
    const fakeClient = {
      getWorkflows: vi.fn(async () => ({ docPath: "工作流/", exists: true, items: [], updatedAt: nowIso })),
      getThreadDetail: vi.fn(async () => ({ thread: null, items: [], pendingApprovals: [] })),
    };
    vi.spyOn(nodeConn, "client").mockReturnValue(fakeClient as never);
    vi.spyOn(nodeConn, "governanceClient").mockReturnValue(fakeClient as never);
    store.useWorkbench.setState({
      nodes: { n1: makeBaseNode({ bots: [botA, botB], threads: [] }) },
    });

    const selectMenuOption = async (ariaLabel: string, optionText: string) => {
      const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
      expect(trigger).toBeTruthy();
      // happy-dom 默认 getBoundingClientRect 为全 0，SelectMenu 会据此认为按钮在视口外并自动关闭
      trigger!.getBoundingClientRect = () =>
        ({ left: 10, top: 10, right: 160, bottom: 36, width: 150, height: 26, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
      await click(trigger!);
      const opt = [...document.body.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"], button')].find(
        (el) => el.textContent?.trim() === optionText && el !== trigger,
      );
      expect(opt).toBeTruthy();
      await click(opt!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };

    const readSwitchPair = async (): Promise<[string | null, string | null]> => {
      if (!document.body.querySelector('[role="dialog"][aria-label="开场白"]')) {
        await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
      }
      const w = document.body.querySelector('[data-testid="opening-switch-whoami"]')?.getAttribute("aria-checked") ?? null;
      const a = document.body.querySelector('[data-testid="opening-switch-agents"]')?.getAttribute("aria-checked") ?? null;
      return [w, a];
    };

    const closeOpeningPopoverIfOpen = async () => {
      if (document.body.querySelector('[role="dialog"][aria-label="开场白"]')) {
        await click(host.querySelector('[data-testid="opening-docs-trigger"]'));
      }
    };

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：默认开场白全关（false/false），验证 A(手动双开) -> B(默认双关) -> A(仍保持双开草稿不被重置)
    await renderEl(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(await readSwitchPair()).toEqual(["false", "false"]);
    await click(document.body.querySelector('[data-testid="opening-switch-whoami"]'));
    await click(document.body.querySelector('[data-testid="opening-switch-agents"]'));
    expect(await readSwitchPair()).toEqual(["true", "true"]);
    await closeOpeningPopoverIfOpen();

    await selectMenuOption("切换机器人", "专项助理B");
    expect(await readSwitchPair()).toEqual(["false", "false"]);
    await closeOpeningPopoverIfOpen();

    await selectMenuOption("切换机器人", "总控助理");
    expect(await readSwitchPair()).toEqual(["true", "true"]);
    await closeOpeningPopoverIfOpen();

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：SpotlightApp 默认双关，验证 A(手动双开) -> B(默认双关) -> A(仍保持双开)
    let currentBoundKey = "n1:bot-a";
    let mascotListener: ((v: { state?: { boundBotKey?: string } }) => void) | undefined;
    (window as unknown as { synDesktop?: unknown }).synDesktop = {
      mascotGetState: vi.fn(async () => ({ state: { boundBotKey: currentBoundKey } })),
      mascotSetBoundBot: vi.fn(async (nextKey: string) => {
        currentBoundKey = nextKey;
        return { state: { boundBotKey: nextKey } };
      }),
      onMascotState: vi.fn((cb: (v: { state?: { boundBotKey?: string } }) => void) => {
        mascotListener = cb;
        return () => {};
      }),
      onSpotlightSeedQuote: vi.fn(() => () => {}),
    };
    try {
      await renderEl(h(SpotlightApp));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(await readSwitchPair()).toEqual(["false", "false"]);
      await click(document.body.querySelector('[data-testid="opening-switch-whoami"]'));
      await click(document.body.querySelector('[data-testid="opening-switch-agents"]'));
      expect(await readSwitchPair()).toEqual(["true", "true"]);
      await closeOpeningPopoverIfOpen();

      // 切换到助手 B（通过 SelectMenu 或 onMascotState 推送）
      await act(async () => {
        mascotListener?.({ state: { boundBotKey: "n1:bot-b" } });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(await readSwitchPair()).toEqual(["false", "false"]);
      await closeOpeningPopoverIfOpen();

      // 切回助手 A -> 必须保留 A 的双开草稿
      await act(async () => {
        mascotListener?.({ state: { boundBotKey: "n1:bot-a" } });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(await readSwitchPair()).toEqual(["true", "true"]);
      await closeOpeningPopoverIfOpen();
    } finally {
      delete (window as unknown as { synDesktop?: unknown }).synDesktop;
    }
  });
});
