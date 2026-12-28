// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type GavelTicket, type WorkflowItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { App } from "../src/renderer/App";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { USAGE_TABS, UsageView, normalizeUsageTab } from "../src/renderer/features/usage/UsageView";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { BotDraftChatView, ChatView, DraftChatView } from "../src/renderer/features/chat/ChatView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { BotEditorForm } from "../src/renderer/features/bots/BotsView";
import { ModelPicker, groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { TodoInboxView, UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import { QuotaMeter } from "../src/renderer/widgets/AccountCard/QuotaMeter";
import { freshnessAt, scanAge } from "../src/renderer/features/ops/FleetScanStatus";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const at = "2026-12-06T10:00:00.000Z";
const initialState = store.useWorkbench.getState();

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return KernelSnapshot.parse({
    epoch: "e-s2b",
    seq: 1,
    machine: { machineId: "m-local", displayName: "本机", hostname: "local", osKind: "linux" },
    entries: [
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
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        models: [
          { modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator Neon" },
          { modelId: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high"] },
        ],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      { projectId: "p1", machineId: "m-local", name: "核心项目", cwd: "/tmp/p1", isSystem: false, createdAt: at, updatedAt: at },
    ],
    threads: [
      {
        threadId: "t1",
        projectId: "p1",
        entryId: "agy",
        modelId: "gemini-pro-orchestrator-neon",
        title: "主对话",
        status: "idle",
        archived: false,
        createdAt: at,
        updatedAt: at,
        lastActivityAt: at,
      },
    ],
    bots: [
      {
        botId: "b1",
        name: "总控助理",
        entryId: "claude",
        mode: "persistent",
        recipeFile: "recipe.md",
        allowedCommands: [],
        maxNativeCompacts: 2,
        nativeCompactCount: 0,
        compactTriggerRatio: 0.6,
        postCompactRolloverRatio: 0.58,
        fallbackRolloverRatio: 0.65,
        status: "idle",
        createdAt: at,
        updatedAt: at,
      },
    ],
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    workflows: [
      { id: "wf-ship", title: "发版核验流", source: "团队规范", summary: "构建、单测、核验", body: "1. typecheck\n2. vitest", updatedAt: at },
    ],
    ...overrides,
  });
}

function makeNode(nodeId = "n-local", isLocal = true, snap = makeSnapshot()): store.NodeView {
  return {
    config: { nodeId, label: isLocal ? "本机" : "远端机", baseUrl: `http://${nodeId}.test`, token: "tok", isLocal },
    status: "online",
    snapshot: snap,
  };
}

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 180, 28));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initialState, true);
  clearResourceStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

describe("v0.2.7 S2-B UI deliverables & bug fixes", () => {
  it("1. left rail has strict 9 items + settings footer, falls back overview->chat, and puts global entries outside icon-rail", async () => {
    const setView = vi.fn();
    store.useWorkbench.setState({ nodes: { "n-local": makeNode() } });
    await renderEl(
      h(Sidebar, {
        view: "chat",
        setView,
        openDialog: vi.fn(),
        openSearch: vi.fn(),
        onNewChat: vi.fn(),
      }),
    );

    const railNav = [...document.querySelectorAll('[data-testid="icon-rail"] nav[aria-label="页面导航"] button')];
    expect(railNav.map((b) => b.getAttribute("aria-label"))).toEqual([
      "对话",
      "助手",
      "定时",
      "用量",
      "归档",
      "待办",
      "资源",
      "知识",
      "设备与自动化",
    ]);
    expect(document.querySelector('[data-testid="icon-rail"] button[aria-label="总览"]')).toBeNull();
    expect(document.querySelector('[data-testid="icon-rail"] button[aria-label="设置"]')).toBeTruthy();

    // Persisted "overview" falls back cleanly to "chat" in App
    localStorage.setItem("syn-ui:active-view", "overview");
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    await renderEl(h(App));
    expect(document.querySelector('[data-testid="icon-rail"] button[aria-label="对话"]')?.getAttribute("aria-current")).toBe("page");
    // Global history/undo button sits outside icon-rail on PageHeader views
    const historyBtn = document.querySelector('[data-testid="global-history-undo-btn"]');
    expect(historyBtn).toBeTruthy();
    expect(historyBtn?.closest('[data-testid="icon-rail"]')).toBeNull();
  });

  it("2. slim UsageView has 2 tabs, 3-section main + collapsed details, bounded partial backoff (F-059), honest SidebarQuotaStrip & LiveRoutingFeed", async () => {
    vi.useFakeTimers();
    const node = makeNode();
    store.useWorkbench.setState({ nodes: { "n-local": node } });

    const partialSummary = {
      machine: node.config,
      overview: {
        totals: { tokens: 1200, costUsd: 1.5, estimatedUsd: 1.5, conversations: 2 },
        series: [],
        byDate: [],
        byAgent: [],
        byProject: [],
        byModel: [],
        topConversations: [],
      },
      ledger: { totalTurns: 2, measuredTurns: 2, unknownTurns: 0, estimatedUsd: 1.5, providers: [], recentTurns: [] },
      renewalComparison: null,
      scanMeta: { partial: true, pendingFiles: 1, filesScanned: 2, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 12, generatedAt: at },
    };
    const loadUsage = vi.spyOn(store, "loadUsageSummary").mockResolvedValue(partialSummary as never);
    vi.spyOn(store, "loadGatewayQuotas").mockRejectedValue(new Error("gateway down"));
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false, loggedIn: false, mode: "structured" } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    await renderEl(h(UsageView, { openRenewals: vi.fn() }));

    // Strictly 2 clean Lovable IA tabs: 总览, 全部模型 (跨渠道全局规则 moves to slide-over drawer)
    expect(document.body.textContent).toContain("总览");
    expect(document.body.textContent).toContain("全部模型");
    expect(document.body.textContent).toContain("跨渠道全局规则");
    expect(document.body.textContent).not.toContain("稍后自动重试");
    expect(document.querySelector('[data-testid="usage-slim-quota-top"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="usage-slim-chart"]')).toBeTruthy();
    const details = document.querySelector<HTMLDetailsElement>('[data-testid="usage-details-section"]')!;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);

    // Bounded partial backoff: initial + MAX_PARTIAL_RETRIES (3) = 4 total calls, stops instead of infinite 1Hz loop
    const initialCalls = loadUsage.mock.calls.length;
    for (const ms of [1500, 3000, 6000, 10000, 10000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }
    expect(loadUsage.mock.calls.length - initialCalls).toBeLessThanOrEqual(3);

    // Account pools render inline directly on 总览 without duplicate quota-summary-board / mcp-connections
    vi.useRealTimers();
    expect(document.querySelector('[data-testid="usage-accounts-stage"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="quota-summary-board"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-connections"]')).toBeNull();

    // Clicking 「跨渠道全局规则」 opens GlobalRoutingDrawer containing LiveRoutingFeed
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="usage-global-rules-btn"]')!.click());
    expect(document.querySelector('[data-testid="usage-global-rules-drawer"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="live-routing-feed"]')).toBeTruthy();

    // FloatingQuotaRings inside QuotaProvider shows error instead of claiming "实时额度" when quota fetch fails
    await renderEl(h(QuotaProvider, null, h(FloatingQuotaRings, { onOpenUsage: vi.fn() })));
    await act(async () => {
      await vi.waitFor(() => expect(document.body.textContent).toContain("额度读取失败"));
    });
    expect(document.body.textContent).not.toContain("实时额度");

    // LiveRoutingFeed does not guess accounts when account metadata is missing
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayLiveFeed: vi.fn().mockResolvedValue({
        events: [{ ts: at, entryId: "agy", account: "acc-1", model: "gemini-pro", status: "ok", summary: "首条" }],
      }),
    } as never);
    await renderEl(h(LiveRoutingFeed, { nodeId: "n-local" }));
    expect(document.body.textContent).toContain("未记录账号");
  });

  it("3. ArchivedView folds archived subagent children under archived parent thread until toggled", async () => {
    const snap = makeSnapshot({
      threads: [
        {
          threadId: "parent-1",
          projectId: "p1",
          entryId: "agy",
          title: "已归档主对话",
          status: "idle",
          archived: true,
          createdAt: at,
          updatedAt: at,
          lastActivityAt: at,
        },
        {
          threadId: "sub-1",
          parentThreadId: "parent-1",
          projectId: "p1",
          entryId: "agy",
          title: "子代理调研任务",
          status: "idle",
          archived: true,
          createdAt: at,
          updatedAt: at,
          lastActivityAt: at,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", true, snap) } });
    await renderEl(h(ArchivedView, { openThread: vi.fn() }));

    expect(document.body.textContent).toContain("已归档主对话");
    expect(document.body.textContent).not.toContain("子代理调研任务");
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="archived-subagent-toggle"]')!;
    expect(toggle).toBeTruthy();
    await act(async () => toggle.click());
    expect(document.body.textContent).toContain("子代理调研任务");
  });

  it("4. all 5 surfaces unify onto ComposerLayout (§1.4), claude hides connect button, Spotlight allows remote nodes & omits Readwise", async () => {
    const remoteSnap = makeSnapshot();
    const remoteNode = makeNode("n-remote", false, remoteSnap);
    store.useWorkbench.setState({
      nodes: { "n-remote": remoteNode },
      draftChat: { draftId: "d1", nodeId: "n-remote", projectId: "p1", entryId: "claude", modelId: "claude-sonnet-4-6", text: "草稿" },
      selected: { nodeId: "n-remote", threadId: "t1" },
      items: [],
    });
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);

    const assertComposerLayout = (requireAttach = true, expectAuxiliary = true) => {
      const layout = document.querySelector('[data-testid="composer-layout"]');
      expect(layout).toBeTruthy();
      expect(layout?.querySelector('[data-testid="composer-bottom-left"]')).toBeTruthy();
      expect(layout?.querySelector('[data-testid="composer-bottom-right"]')).toBeTruthy();
      if (expectAuxiliary) {
        expect(layout?.querySelector('[data-testid="composer-auxiliary-bar"]')).toBeTruthy();
      } else {
        expect(layout?.querySelector('[data-testid="composer-auxiliary-bar"]')).toBeNull();
      }
      if (requireAttach) expect(layout?.querySelector('[data-testid="composer-file-input"]')).toBeTruthy();
      expect(layout?.querySelector('[data-testid="unified-model-picker-trigger"]')).toBeTruthy();
    };

    // (1) DraftChatView
    await renderEl(h(DraftChatView, { draft: store.useWorkbench.getState().draftChat! }));
    assertComposerLayout();

    // (2) Active ChatView (including running state -> in-place queue / steer / stop)
    // 2026-12-16 本人原话变更（对话 3ce38aed）：旧预期开聊/运行中底栏仍保留 composer-auxiliary-bar → 本人新定对话开始后输入框下方整块彻底清空（0 残留）
    await renderEl(
      h(ChatView, {
        node: remoteNode,
        thread: { ...remoteSnap.threads[0], status: "running" },
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    assertComposerLayout(true, false);
    const runActions = document.querySelector('[data-testid="running-send-actions"]');
    expect(runActions).toBeTruthy();
    expect(runActions?.textContent).toContain("排队");
    expect(runActions?.textContent).toContain("插话");
    expect(runActions?.querySelector('[aria-label="停止"]')).toBeTruthy();

    // (3) BotDraftChatView
    await renderEl(
      h(BotDraftChatView, {
        draft: { nodeId: "n-remote", botId: "b1", text: "" },
        openBots: vi.fn(),
      }),
    );
    assertComposerLayout();

    // (4) BotShortcut (Sidebar Assistant Pane)
    await renderEl(h(BotShortcut, { open: true, setOpen: vi.fn(), openFull: vi.fn() }));
    assertComposerLayout();

    // (5) SpotlightApp works with pure-remote online node and omits Readwise capsule
    await renderEl(h(SpotlightApp));
    assertComposerLayout(true);
    expect(document.body.textContent).not.toContain("Readwise");
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);

    // ModelPicker hides refresh/connect button on claude-cli
    await renderEl(
      h(ModelPicker, {
        entries: remoteSnap.entries,
        entryId: "claude",
        modelId: "claude-sonnet-4-6",
        onSelect: vi.fn(),
        onRefreshEntry: vi.fn(),
      }),
    );
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')?.click();
    });
    expect(document.body.textContent).not.toContain("读取可用模型");
    expect(document.body.textContent).not.toContain("刷新列表");

    // BotEditorForm exposes BotProjectFields (projectId & useWorktree) (F-092)
    vi.spyOn(store, "getBotRecipe").mockResolvedValue({ bot: remoteSnap.bots![0], content: "配方" } as never);
    await renderEl(
      h(BotEditorForm, {
        editor: { kind: "bot", nodeId: "n-remote", bot: remoteSnap.bots![0] },
        close: vi.fn(),
      }),
    );
    // [旧预期: 原生 input[name="useWorktree"] checkbox → 新预期: Switch 组件（开启后附隐藏域） → 依据: v0.3.19 L3-07]
    expect(document.querySelector('[aria-label="绑定项目"]')).toBeTruthy();
    const wtSwitch = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="默认在独立工作副本运行"]');
    expect(wtSwitch).toBeTruthy();
    await act(async () => wtSwitch!.click());
    expect(document.querySelector('input[name="useWorktree"]')).toBeTruthy();
  });

  it("5. F-038 never smears liveEffortOption onto non-effort candidate models and never synthesizes model[effort]", async () => {
    const snap = makeSnapshot();
    const node = makeNode("n-local", true, snap);
    store.useWorkbench.setState({
      nodes: { "n-local": node },
      selected: { nodeId: "n-local", threadId: "t1" },
      items: [],
    });
    const families = groupEntryModelFamilies(snap.entries[1]);
    expect(families.flatMap((f) => f.variants.map((v) => v.modelId)).some((id) => /\[.+\]/.test(id))).toBe(false);

    const snapWithRuntime = {
      ...snap,
      threadRuntimeByThread: {
        t1: {
          threadId: "t1",
          configOptions: [
            {
              id: "thought_level",
              name: "思考程度",
              category: "thought_level",
              type: "select",
              interactive: true,
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          commands: [],
        },
      },
    };
    const rtNode = makeNode("n-local", true, snapWithRuntime as never);
    await renderEl(
      h(ChatView, {
        node: rtNode,
        thread: snap.threads[0],
        drawer: false,
        toggleDrawer: vi.fn(),
      }),
    );
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="unified-model-picker-trigger"]')?.click();
    });
    expect(document.body.textContent).toContain("Gemini Pro Orchestrator Neon");
    expect(document.body.textContent).not.toContain("gemini-pro-orchestrator-neon[high]");
  });

  it("6. v0.2.9 removes LiveProgress bar from ChatView while QuotaMeter & FleetScanStatus honor observedAt cleanly", async () => {
    const snap = makeSnapshot();
    const node = makeNode("n-local", true, snap);
    const runStartIso = new Date(Date.now() - 45_000).toISOString();
    store.useWorkbench.setState({
      nodes: { "n-local": node },
      selected: { nodeId: "n-local", threadId: "t1" },
      items: [{ type: "user", threadId: "t1", itemId: "u1", text: "跑一个长任务", createdAt: runStartIso }],
    });
    const runningThread = { ...snap.threads[0], status: "running" as const, runStartedAt: runStartIso };
    await renderEl(h(ChatView, { node, thread: runningThread as never, drawer: false, toggleDrawer: vi.fn() }));
    expect(document.querySelector('[data-testid="live-progress"]')).toBeNull();

    // QuotaMeter & FleetScanStatus honor explicit observedAt without guessing thresholds when omitted
    expect(freshnessAt(at)).toBe("最新");
    expect(scanAge(at)).toBe(at);
    await renderEl(h(QuotaMeter, { label: "7d", pct: 50, reset: "2026-12-06T09:00:00.000Z", observedAt: at, compact: true }));
    expect(document.querySelector('[data-testid="quota-meter"]')?.getAttribute("title")).toContain("观测于");
  });

  it("7. F-021 GavelModal shows 1-sentence plain consequence without raw JSON and hides expired tickets on live clock", async () => {
    vi.useFakeTimers();
    const baseNow = Date.parse("2026-12-06T12:00:00.000Z");
    vi.setSystemTime(baseNow);

    const ticket: GavelTicket = {
      id: "g-exp",
      capabilityId: "delete_project",
      caller: "desktop",
      category: "destructive_delete",
      summary: "彻底删除测试目录",
      argsDigest: "digest",
      argsPreview: '{"secretRawJsonKey":"should_never_render"}',
      createdAt: baseNow,
      expiresAt: baseNow + 1500,
      status: "pending",
    };
    const snap = makeSnapshot({ pendingGavels: [ticket] });
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode("n-local", true, snap) },
      focusedGavel: { nodeId: "n-local", ticketId: ticket.id },
    });

    await renderEl(h(GavelModal));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('[data-testid="gavel-plain-consequence"]')?.textContent).toContain("无法从回收站找回");
    expect(dialog.textContent).not.toContain("secretRawJsonKey");

    // Advance live clock past ticket.expiresAt -> expired ticket disappears
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("8. F-098 CommandPalette (Ctrl+K) searches real workflows from snapshot and governanceClient", async () => {
    const snap = makeSnapshot();
    (snap as Record<string, unknown>).workflows = [
      { id: "wf-snap", title: "快照发版核验", source: "团队规范", summary: "执行全套检查", body: "steps", updatedAt: at },
    ];
    store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", true, snap) } });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getWorkflows: vi.fn().mockResolvedValue({
        items: [{ id: "wf-api", title: "接口巡检流程", source: "个人", summary: "巡检远端接口", body: "steps" } satisfies WorkflowItem],
      }),
    } as never);

    const setView = vi.fn();
    await renderEl(
      h(CommandPalette, {
        openKnowledge: vi.fn(),
        jumpAttention: vi.fn(),
        showShortcuts: vi.fn(),
        close: vi.fn(),
        openThread: vi.fn(),
        newChat: vi.fn(),
        setView,
        toggleTheme: vi.fn(),
        toggleBot: vi.fn(),
        openDialog: vi.fn(),
      }),
    );

    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "发版核验");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("快照发版核验");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "接口巡检");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("接口巡检流程");
  });

  it("9. F-088 TodoInboxView strips proposals, surfaces readErrors instead of fake empty state, and wires ack/snooze actions", async () => {
    const node = makeNode();
    store.useWorkbench.setState({ nodes: { "n-local": node } });
    const ackAlert = vi.fn().mockResolvedValue({ ok: true });
    const snoozeAlert = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "loadOverview").mockRejectedValue(new Error("overview offline"));
    vi.spyOn(store, "getMorningReport").mockRejectedValue(new Error("morning offline"));
    vi.spyOn(store, "loadMemoryState").mockRejectedValue(new Error("memory offline"));
    vi.spyOn(store, "loadGatewayQuotas").mockRejectedValue(new Error("quota offline"));
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listNotifications: vi.fn().mockResolvedValue([]),
      opsAlerts: vi.fn().mockResolvedValue({ alerts: [], missedJobs: [] }),
      opsSchedules: vi.fn().mockResolvedValue([]),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
      listEvolutionBriefs: vi.fn().mockResolvedValue({ briefs: [] }),
      getInbox: vi.fn().mockRejectedValue(new Error("inbox offline")),
      ackAlert,
      snoozeAlert,
    } as never);

    await renderEl(h(TodoInboxView, { openView: vi.fn() }));
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[data-testid="inbox-read-error-banner"]')).toBeTruthy());
    });
    expect(document.body.textContent).not.toContain("当前没有需要处理的异常");

    // Controlled/fresh TodoInboxView excludes proposals and wires ack & snooze (1d/7d) on unified alerts
    await renderEl(h("div"));
    clearResourceStore();
    store.useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
    vi.spyOn(store, "loadOverview").mockResolvedValue({ decisions: [], pendingIdeas: [], closedItems: [], projects: [], health: [], recentActivity: [] });
    vi.spyOn(store, "getMorningReport").mockResolvedValue({ date: "2026-12-06", relPath: null, summaryLines: [], changes: [], pendingDecisions: [] });
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      startupContext: { docPath: "我是谁.md", label: "我是谁", charCount: 1, content: "a", fullContent: "a", verificationHint: "", promptBlock: "a", includesProjectCards: false, updatedAt: at },
      history: [],
      proposals: [
        {
          proposalId: "prop-1",
          by: "ai",
          reason: "建议改写",
          baseContent: "a",
          proposedContent: "b",
          status: "pending",
          createdAt: at,
        },
      ],
      dailyState: null,
      pendingDistillItems: [
        {
          itemId: "distill-1",
          threadId: "t1",
          projectName: "核心项目",
          title: "不应该出现提案",
          kind: "kb",
          confidence: "high",
          reason: "r",
          detail: "d",
          proposedContent: "c",
          suggestedTarget: { kind: "kb", relPath: "总览.md", mode: "append_bullet" },
          evidence: { anchors: [] },
          resolution: { status: "pending_confirmation", updatedAt: at },
          createdAt: at,
        },
      ],
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ at, machine: node.snapshot!.machine, sources: [] } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listNotifications: vi.fn().mockResolvedValue([]),
      opsAlerts: vi.fn().mockResolvedValue({ alerts: [], missedJobs: [] }),
      opsSchedules: vi.fn().mockResolvedValue([]),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
      listEvolutionBriefs: vi.fn().mockResolvedValue({ briefs: [] }),
      getInbox: vi.fn().mockResolvedValue({
        revision: "rev-n-local",
        generatedAt: at,
        nodeId: "n-local",
        sourceErrors: [],
        counts: { total: 3, blocked: 0, decisions: 3, reminders: 0, critical: 0, warn: 3, info: 0 },
        items: [
          {
            id: "alert:alert-1",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "磁盘预警",
            summary: "根分区 92%",
            nodeId: "n-local",
            alertId: "alert-1",
            timestamp: at,
            payload: {
              kind: "unified_alert",
              alert: { id: "alert-1", source: "ops", title: "磁盘预警", summary: "根分区 92%", severity: "warn", status: "active", createdAt: at },
            },
          },
          {
            id: "alert:alert-2",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "内存预警",
            summary: "内存 89%",
            nodeId: "n-local",
            alertId: "alert-2",
            timestamp: at,
            payload: {
              kind: "unified_alert",
              alert: { id: "alert-2", source: "ops", title: "内存预警", summary: "内存 89%", severity: "warn", status: "active", createdAt: at },
            },
          },
          {
            id: "alert:alert-3",
            group: "decisions",
            sourceKind: "unified_alert",
            sourceLabel: "运维",
            severity: "warn",
            title: "证书提醒",
            summary: "即将到期",
            nodeId: "n-local",
            alertId: "alert-3",
            timestamp: at,
            payload: {
              kind: "unified_alert",
              alert: { id: "alert-3", source: "ops", title: "证书提醒", summary: "即将到期", severity: "warn", status: "active", createdAt: at },
            },
          },
        ],
      }),
      ackAlert,
      snoozeAlert,
    } as never);

    await renderEl(h(TodoInboxView, { nodeId: "n-local", openView: vi.fn() }));
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[data-testid="alert-ack-btn"]')).toBeTruthy());
    });

    expect(document.body.textContent).not.toContain("建议改写");
    expect(document.body.textContent).not.toContain("不应该出现提案");
    expect(document.body.textContent).toContain("磁盘预警");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1d-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("alert-1", { duration: "1d" });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-7d-btn"]')!.click());
    expect(snoozeAlert).toHaveBeenCalledWith("alert-2", { duration: "7d" });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]')!.click());
    expect(ackAlert).toHaveBeenCalledWith("alert-3");

    // CapabilitiesView renders unified 资源 4 tabs without duplicate cross-machine shortcut cards
    await renderEl(h(CapabilitiesView, { onNewChat: vi.fn(), openChat: vi.fn(), openMachines: vi.fn(), openTrash: vi.fn() }));
    expect(document.body.textContent).toContain("MCP");
    expect(document.body.textContent).toContain("工作流");
    expect(document.body.textContent).toContain("续费");
    expect(document.body.textContent).toContain("工具箱");
  });

  it("10. MF-1: UnifiedInboxPane stops redundant legacy reads when getAlerts is supported, renders Chinese sourceLabel, deduplicates notifications, and clears acked/snoozed items", async () => {
    const snap = makeSnapshot({
      notifications: [
        {
          notificationId: "n-dup",
          level: "warn",
          title: "磁盘警告",
          message: "磁盘剩余不足 10%",
          createdAt: at,
          updatedAt: at,
          resolved: false,
        },
      ],
    });
    const node = makeNode("n-local", true, snap);
    store.useWorkbench.setState({ nodes: { "n-local": node } });

    const opsAlertsSpy = vi.fn().mockResolvedValue({ alerts: [{ alertKey: "disk", message: "旧副本磁盘告警", severity: "crit" }], missedJobs: [] });
    const opsSchedulesSpy = vi.fn().mockResolvedValue([]);
    const listNotificationsSpy = vi.fn().mockResolvedValue(snap.notifications);
    const getRenewalsSpy = vi.fn().mockResolvedValue({ items: [] });
    const loadQuotasSpy = vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ at, machine: snap.machine, sources: [] } as never);
    vi.spyOn(store, "loadOverview").mockResolvedValue({ decisions: [], pendingIdeas: [], closedItems: [], projects: [], health: [], recentActivity: [] } as never);
    vi.spyOn(store, "getMorningReport").mockResolvedValue({ date: "2026-12-06", relPath: null, summaryLines: [], changes: [], pendingDecisions: [] } as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({ proposals: [], pendingDistillItems: [] } as never);

    let currentAlerts = [
      {
        id: "account:codex:u@example.com",
        nodeId: "n-local",
        source: "account",
        title: "codex 账号需要重新登录",
        summary: "请重新登录",
        severity: "critical",
        status: "active",
        createdAt: at,
        lastSeenAt: at,
      },
      {
        id: "notification:n-dup",
        nodeId: "n-local",
        source: "notification",
        title: "磁盘警告",
        summary: "磁盘剩余不足 10%",
        severity: "warn",
        status: "active",
        createdAt: at,
        lastSeenAt: at,
      },
    ];
    const ackAlert = vi.fn(async (id: string) => {
      currentAlerts = currentAlerts.map((a) => (a.id === id ? { ...a, status: "acked" } : a));
      return { ok: true, alert: currentAlerts.find((a) => a.id === id) };
    });
    const snoozeAlert = vi.fn(async (id: string) => {
      currentAlerts = currentAlerts.map((a) => (a.id === id ? { ...a, status: "snoozed" } : a));
      return { ok: true, alert: currentAlerts.find((a) => a.id === id) };
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listNotifications: listNotificationsSpy,
      opsAlerts: opsAlertsSpy,
      opsSchedules: opsSchedulesSpy,
      getRenewals: getRenewalsSpy,
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
      listEvolutionBriefs: vi.fn().mockResolvedValue({ briefs: [] }),
      getInbox: vi.fn(async () => {
        const active = currentAlerts.filter((a) => a.status === "active");
        return {
          revision: `rev-${active.length}`,
          generatedAt: at,
          nodeId: "n-local",
          sourceErrors: [],
          counts: {
            total: active.length,
            blocked: active.filter((a) => a.severity === "critical").length,
            decisions: active.filter((a) => a.severity !== "critical").length,
            reminders: 0,
            critical: active.filter((a) => a.severity === "critical").length,
            warn: active.filter((a) => a.severity === "warn").length,
            info: 0,
          },
          items: active.map((a) => ({
            id: `alert:${a.id}`,
            group: a.severity === "critical" ? "blocked" : "decisions",
            sourceKind: "unified_alert",
            sourceLabel: a.source === "account" ? "账号" : "通知",
            severity: a.severity,
            title: a.title,
            summary: a.summary,
            nodeId: "n-local",
            alertId: a.id,
            timestamp: a.lastSeenAt,
            payload: { kind: "unified_alert", alert: a },
          })),
        };
      }),
      ackAlert,
      snoozeAlert,
    } as never);

    await renderEl(h(TodoInboxView, { openView: vi.fn() }));
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[data-testid="alert-ack-btn"]')).toBeTruthy());
    });

    // Legacy endpoints covered by /api/alerts MUST NOT be fetched
    expect(opsAlertsSpy).not.toHaveBeenCalled();
    expect(opsSchedulesSpy).not.toHaveBeenCalled();
    expect(listNotificationsSpy).not.toHaveBeenCalled();
    expect(getRenewalsSpy).not.toHaveBeenCalled();
    expect(loadQuotasSpy).not.toHaveBeenCalled();

    // Zero duplicate notification rows + Chinese source labels (no raw English "account"/"notification")
    const rows = [...document.querySelectorAll("[data-inbox-row]")];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.textContent).join(" ")).toContain("账号");
    expect(rows.map((r) => r.textContent).join(" ")).toContain("通知");
    expect(rows.some((r) => /\b(account|notification|ops)\b/.test(r.textContent ?? ""))).toBe(false);

    // Ack first item & snooze second -> both completely disappear with zero stale copy
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]')!.click());
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelectorAll("[data-inbox-row]")).toHaveLength(1));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="alert-snooze-1d-btn"]')!.click());
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelectorAll("[data-inbox-row]")).toHaveLength(0));
    });
  });

  it("11. MF-4: zero-modal deleteThread in Sidebar & ArchivedView, and App top-bar filters expired pending gavels", async () => {
    const nowMs = Date.now();
    const expiredGavel: GavelTicket = {
      id: "g-expired",
      capabilityId: "delete_trash_item",
      category: "destructive_delete",
      summary: "已过期票据",
      argsDigest: "digest-exp",
      argsPreview: "{}",
      caller: "desktop",
      status: "pending",
      createdAt: nowMs - 10_000,
      expiresAt: nowMs - 5_000,
    };
    const activeGavel: GavelTicket = {
      ...expiredGavel,
      id: "g-active",
      summary: "有效票据",
      expiresAt: nowMs + 60_000,
    };
    const snap = makeSnapshot({
      projects: [
        { projectId: "p1", machineId: "m-local", name: "核心项目", cwd: "/tmp/p1", isSystem: false, createdAt: at, updatedAt: at },
        { projectId: "p-sys", machineId: "m-local", name: "默认工作区", cwd: "/tmp/sys", isSystem: true, createdAt: at, updatedAt: at },
      ],
      threads: [
        { threadId: "t-idle", projectId: "p1", entryId: "agy", title: "废对话", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-run", projectId: "p1", entryId: "agy", title: "运行中对话", status: "running", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-sys", projectId: "p-sys", entryId: "agy", title: "系统对话", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
        { threadId: "t-arch", projectId: "p1", entryId: "agy", title: "归档废对话", status: "idle", archived: true, createdAt: at, updatedAt: at, lastActivityAt: at },
      ],
      pendingGavels: [expiredGavel, activeGavel],
    });
    store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", true, snap) } });

    const delSpy = vi.spyOn(store, "deleteThread").mockResolvedValue({ ok: true } as never);
    // 1. Sidebar context menu: zero-modal deleteThread on normal thread
    await renderEl(
      h(Sidebar, {
        view: "chat",
        setView: vi.fn(),
        openDialog: vi.fn(),
        openSearch: vi.fn(),
        onNewChat: vi.fn(),
        onOpenTrash: vi.fn(),
      }),
    );
    const idleBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("废对话"))!;
    await act(async () => {
      idleBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
    });
    const delMenuItem = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("删除")) as HTMLButtonElement;
    expect(delMenuItem).toBeTruthy();
    expect(delMenuItem.disabled).toBe(false);
    await act(async () => delMenuItem.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(delSpy).toHaveBeenCalledWith("n-local", "t-idle");

    // 2. ArchivedView: zero-modal deleteThread
    delSpy.mockClear();
    await renderEl(h(ArchivedView, { openThread: vi.fn(), onOpenTrash: vi.fn() }));
    const archRow = document.querySelector('[data-archived-thread="t-arch"]')!;
    const archDelBtn = [...archRow.querySelectorAll("button")].find((b) => b.textContent?.includes("删除"))!;
    await act(async () => archDelBtn.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(delSpy).toHaveBeenCalledWith("n-local", "t-arch");

    // 3. App top-bar / attention queue excludes expired gavel ticket
    localStorage.setItem("syn-ui:active-view", "chat");
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      getAlerts: vi.fn().mockResolvedValue({ alerts: [] }),
      getInbox: vi.fn(async () => {
        const tickets = store.useWorkbench.getState().nodes["n-local"].snapshot?.pendingGavels ?? [];
        return { items: tickets.map(gavel => ({
          id: "gavel:" + gavel.id, sourceKind: "gavel", group: "decisions", severity: "critical",
          timestamp: at, title: gavel.summary, payload: { kind:"gavel", gavel },
        })) };
      }),
    } as never);
    // Start with ONLY expiredGavel -> attentionQueue is empty so Ctrl+Shift+U does NOT open "todo"
    const onlyExpiredSnap = makeSnapshot({ ...snap, pendingGavels: [expiredGavel] });
    store.useWorkbench.setState({
      nodes: { "n-local": makeNode("n-local", true, onlyExpiredSnap) },
      selected: { nodeId: "n-local", threadId: "t-idle" },
    });
    await renderEl(h(App));
    const todoNav = () => document.querySelector('[data-testid="icon-rail"] button[aria-label="待办"]');
    expect(todoNav()?.textContent).not.toContain("1");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(todoNav()?.getAttribute("aria-current")).toBeNull();

    // Now include both expiredGavel + activeGavel -> count is strictly 1 (not 2), and Ctrl+Shift+U jumps to "todo"
    await act(async () => {
      store.useWorkbench.setState({
        nodes: { "n-local": makeNode("n-local", true, snap) },
      });
    });
    expect(todoNav()?.textContent).toContain("1");
    expect(todoNav()?.textContent).not.toContain("2");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(todoNav()?.getAttribute("aria-current")).toBe("page");
  });

  it("12. MF-5, SF-1 & CommandPalette placeholder: BotDraftChatView uses bot.projectId for attachments, BotEditorForm remounts on editor switch, UsageView suppresses stale/errored guidance", async () => {
    const baseBot = makeSnapshot().bots![0];
    const snap = makeSnapshot({
      projects: [
        { projectId: "p-sys", machineId: "m-local", name: "系统工作区", cwd: "/tmp/sys", isSystem: true, createdAt: at, updatedAt: at },
        { projectId: "p-bound", machineId: "m-local", name: "绑定项目", cwd: "/tmp/bound", isSystem: false, createdAt: at, updatedAt: at },
      ],
      bots: [
        {
          ...baseBot,
          botId: "b-bound",
          name: "绑定助手",
          entryId: "claude",
          mode: "persistent",
          projectId: "p-bound",
          recipeFile: "r-bound.md",
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { "n-local": makeNode("n-local", true, snap) } });

    // MF-5 part 1: BotDraftChatView uploads attachment to bot.projectId ("p-bound"), NOT "p-sys"
    const uploadSpy = vi.spyOn(store, "uploadAttachment").mockResolvedValue({
      relPath: ".syn/attachments/pic.png",
      sizeBytes: 12,
      mimeType: "image/png",
    } as never);
    const sendBotMock = vi.fn().mockResolvedValue({ thread: { threadId: "tb-new" } });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      sendBotMessage: sendBotMock,
      getWorkflows: vi.fn().mockResolvedValue({ items: [] }),
      getBotRecipe: vi.fn().mockResolvedValue({ bot: snap.bots![0], content: "已有配方内容" }),
    } as never);
    vi.spyOn(store, "submitBotMessage").mockResolvedValue({ thread: { threadId: "tb-new" } } as never);
    vi.spyOn(store, "selectThread").mockResolvedValue(undefined);

    await renderEl(h(BotDraftChatView, { draft: { nodeId: "n-local", botId: "b-bound", text: "带图消息" }, openBots: vi.fn() }));
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    const file = new File(["png"], "pic.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
    const sendBtn = document.querySelector<HTMLButtonElement>('[data-chat-composer] button[type="submit"], [data-testid="composer-send-btn"]')
      ?? [...document.querySelectorAll<HTMLButtonElement>("[data-chat-composer] button")].find((b) => b.getAttribute("aria-label")?.includes("发送"));
    expect(sendBtn).toBeTruthy();
    await act(async () => sendBtn!.click());
    await act(async () => {
      await vi.waitFor(() => expect(uploadSpy).toHaveBeenCalled());
    });
    expect(uploadSpy).toHaveBeenCalledWith("n-local", "p-bound", expect.objectContaining({ fileName: "pic.png" }), "");

    // MF-5 part 2: BotSidebarPane switches BotEditorForm from create -> edit without keeping stale empty name/recipe
    vi.spyOn(store, "getBotRecipe").mockResolvedValue({ bot: snap.bots![0], content: "已有配方内容" } as never);
    await renderEl(
      h(BotSidebarPane, {
        mac: false,
        onSelectBot: vi.fn(),
        onSelectSchedule: vi.fn(),
        onEditExternal: { seq: 1, editor: { kind: "bot" } },
      }),
    );
    const nameInputCreate = document.querySelector<HTMLInputElement>('form input[name="name"]')!;
    expect(nameInputCreate.value).toBe("");
    await renderEl(
      h(BotSidebarPane, {
        mac: false,
        onSelectBot: vi.fn(),
        onSelectSchedule: vi.fn(),
        onEditExternal: { seq: 2, editor: { kind: "bot", nodeId: "n-local", bot: snap.bots![0] } },
      }),
    );
    await act(async () => {
      await vi.waitFor(() => {
        const inp = document.querySelector<HTMLInputElement>('form input[name="name"]');
        expect(inp?.value).toBe("绑定助手");
      });
    });

    // SF-1: UsageView suppresses cross-subscription guidance when stale=true
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine: snap.machine,
      overview: { totals: { tokens: 0, costUsd: 0, estimatedUsd: 0, conversations: 0 }, series: [], byDate: [], byAgent: [], byProject: [], byModel: [], topConversations: [] },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, providers: [], recentTurns: [] },
      renewalComparison: null,
      scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1, generatedAt: at },
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      at,
      stale: true,
      machine: snap.machine,
      sources: [
        { id: "agy", name: "AGY", kind: "agent", health: "exhausted", remainingPct: 0, pools: [], accounts: [], readAt: new Date().toISOString() },
        { id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 90, pools: [], accounts: [], readAt: new Date().toISOString() },
      ],
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      listGatewayAccounts: vi.fn().mockResolvedValue({ accounts: [] }),
      getGatewayRoutingOverview: vi.fn().mockResolvedValue({ recent: [] }),
    } as never);
    await renderEl(h(UsageView, { initialTab: { tab: "accounts", seq: 1 }, openRenewals: vi.fn() }));
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[data-testid="usage-accounts-stage"]')).toBeTruthy());
    });
    expect(document.querySelector('[data-testid="cross-subscription-guidance"]')).toBeNull();

    // CommandPalette placeholder includes 工作流
    await renderEl(h(CommandPalette, { close: vi.fn(), openThread: vi.fn(), newChat: vi.fn() }));
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.placeholder).toContain("工作流");
  });

  it("13. Lovable 总览 + 内联微策略胶囊: channel chip focuses pool, order/toggle/strategy are zero-modal, delete uses 428 GavelModal", async () => {
    // [旧预期: ["总览", "全部模型"] → 新预期: ["总览", "全部模型", "分组"] → 依据: v0.3.19 Q2=A/L3-01]
    expect(USAGE_TABS.map((t) => t.l)).toEqual(["总览", "全部模型", "分组"]);
    expect(normalizeUsageTab("quotas")).toBe("overview");
    expect(normalizeUsageTab("routing")).toBe("overview");
    expect(normalizeUsageTab("models")).toBe("models");
    expect(normalizeUsageTab("services")).toBe("overview");
    expect(normalizeUsageTab("overview")).toBe("overview");
    expect(normalizeUsageTab("slim")).toBe("overview");

    const node = makeNode();
    store.useWorkbench.setState({ nodes: { "n-local": node } });
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine: node.config,
      overview: {
        totals: { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, providers: [], recentTurns: [] },
      scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1, generatedAt: at },
    } as never);
    const quotasResp = {
      at,
      machine: node.config,
      sources: [
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [{ id: "Gemini · 7 days", label: "Gemini · 7 天", remainingPct: 80, resetsAt: null }],
          accounts: [
            { id: "a1@test.dev", label: "a1@test.dev", state: "ready", available: true, plan: "AI Ultra", windows: [{ id: "Gemini · 7 days", label: "Gemini · 7 天", remainingPct: 80, resetsAt: null }] },
            { id: "a2@test.dev", label: "a2@test.dev", state: "ready", available: true, plan: "AI Pro", windows: [{ id: "Gemini · 7 days", label: "Gemini · 7 天", remainingPct: 50, resetsAt: null }] },
          ],
        },
      ],
    };
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(quotasResp as never);
    const routingPayload = {
      at,
      machine: node.config,
      revision: "r1",
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      agy: {
        strategy: "",
        accounts: [
          { user: "a1@test.dev", name: "主力", pos: 0, first: true, state: "ready", left: 80, today: 2, week: 10, bound: 0 },
          { user: "a2@test.dev", name: "备号", pos: 1, first: false, state: "ready", left: 50, today: 1, week: 5, bound: 0 },
        ],
      },
      codex: { strategy: "order", accounts: [] },
      lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    };
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingPayload as never);
    const setStrat = vi.spyOn(store, "setRoutingStrategy").mockResolvedValue({ ...routingPayload, agy: { ...routingPayload.agy, strategy: "order" } } as never);
    const setOrder = vi.spyOn(store, "setRoutingOrder").mockResolvedValue(routingPayload as never);
    const poolMock = vi.fn().mockResolvedValue({ ok: true });
    const delMock = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "antigravity", email: "a1@test.dev", alias: "主力", preferred: true, locked: false, poolRemoved: false, renewalOwner: "syn-gateway", canManage: true },
          { agent: "antigravity", email: "a2@test.dev", alias: "备号", preferred: false, locked: false, poolRemoved: false, renewalOwner: "syn-gateway", canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false, loggedIn: false, mode: "structured" } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayAccountPool: poolMock,
      gatewayAccountDelete: delMock,
    } as never);

    await renderEl(h("div", null, h(UsageView, { openRenewals: vi.fn() }), h(GavelModal)));
    // Tab 1 has no anomalies -> usage-slim-anomalies does not occupy space
    expect(document.querySelector('[data-testid="usage-slim-anomalies"]')).toBeNull();
    // Clicking AGY quota item on Tab 1 switches to Tab 2 and focuses AGY pool
    const agyItem = document.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="agy"]')!;
    expect(agyItem).toBeTruthy();
    await act(async () => agyItem.click());
    await act(async () => {
      await vi.waitFor(() => expect(document.querySelector('[data-testid="account-group"][data-source="agy"]')).toBeTruthy());
    });
    expect(document.querySelector('[data-testid="account-group"][data-source="agy"]')?.getAttribute("data-focused")).toBe("true");

    // Single unified card set carries quota + strategy + order + instant toggle
    const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain("80%");

    // Zero-modal move down on first account
    const moveDownBtn = cards[0].querySelector<HTMLButtonElement>('button[title="下移一位"]')!;
    await act(async () => moveDownBtn.click());
    expect(setOrder).toHaveBeenCalledWith("n-local", { engine: "agy", users: ["a2@test.dev", "a1@test.dev"], revision: "r1" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Zero-modal pool disable toggle
    const stopBtn = cards[1].querySelector<HTMLButtonElement>('[data-testid="account-pool-toggle"]')!;
    await act(async () => stopBtn.click());
    expect(poolMock).toHaveBeenCalledWith({ agent: "antigravity", email: "a2@test.dev", poolRemoved: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Delete inside Portal 「更多」 menu invokes gatewayAccountDelete directly (single-step 428 GavelModal)
    const moreBtn = cards[0].querySelector<HTMLButtonElement>('[data-testid="account-more-menu"]')!;
    await act(async () => moreBtn.click());
    const delBtn = document.querySelector<HTMLButtonElement>('[data-testid="account-delete-btn"]')!;
    await act(async () => delBtn.click());
    expect(delMock).toHaveBeenCalledWith({ agent: "antigravity", email: "a1@test.dev" });

    // Multi-column responsive card grid (including routed AGY pool), compact tooltip renewal-owner, and overflow-clip shell
    const agyGroup = document.querySelector('[data-testid="account-group"][data-source="agy"]')!;
    const cardGrid = cards[0].closest('[data-testid="account-pool-grid"]')!;
    expect(cardGrid.className).toContain("grid-cols-1");
    expect(cardGrid.className).toContain("@[680px]:grid-cols-2");
    expect(cardGrid.className).toContain("@[1050px]:grid-cols-3");
    expect(agyGroup.textContent).not.toContain("Syn 加密保存");
    expect(cards[0].querySelector('[data-testid="renewal-owner"]')?.getAttribute("title")).toContain("续期：Syn 托管");

    const usageShell = document.querySelector('[data-testid="usage-view"]')!;
    expect(usageShell).toBeTruthy();
    expect(usageShell.querySelector('[data-page-shell-body].overflow-y-auto')).toBeTruthy();

    // Zero-modal micro-strategy switch lives inline on the pool card
    const orderStratBtn = agyGroup.querySelector<HTMLButtonElement>('[data-testid="pool-strategy-pill-agy-order"]')!;
    expect(orderStratBtn).toBeTruthy();
    await act(async () => orderStratBtn.click());
    expect(setStrat).toHaveBeenCalledWith("n-local", { engine: "agy", routing: "order", revision: "r1" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
