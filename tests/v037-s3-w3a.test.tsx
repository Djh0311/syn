// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import type { RoomMember } from "../src/shared/contracts/rooms";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import * as roomsClient from "../src/renderer/store/roomsClient";
import { UsageView, normalizeUsageTab, USAGE_TABS } from "../src/renderer/features/usage/UsageView";
import { providerName } from "../src/renderer/features/usage/UsageCharts";
import { AcpConfigOptionsBar } from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { DraftChatView } from "../src/renderer/features/chat/DraftChatView";
import { CreateRoomModal, buildDistinctMemberBaseName } from "../src/renderer/features/bots/rooms/CreateRoomModal";
import { RoomMemberDock } from "../src/renderer/features/bots/rooms/RoomMemberDock";
import { RoomTopicCard } from "../src/renderer/features/bots/rooms/RoomTopicCard";
import { BotsDirectoryView } from "../src/renderer/features/bots/BotsDirectoryView";
import type { RoomRoundGroup } from "../src/renderer/features/bots/rooms/RoomGroupAvatar";
import { ensureTestStorage } from "./testStorage";

const at = "2026-12-12T06:00:00.000Z";
const machine: P.KernelSnapshot["machine"] = {
  machineId: "n-w3a",
  hostname: "w3a-host",
  displayName: "测试工作站",
  osKind: "linux",
};
const nodeConfig = {
  nodeId: "n-w3a",
  label: "测试工作站",
  baseUrl: "http://127.0.0.1:18940",
  token: "tok",
  isLocal: true,
};

const sampleEntries: P.AcpEntryDescriptor[] = [
  {
    id: "agy",
    label: "AGY",
    command: "agy",
    installed: true,
    defaultModelId: "gemini-4-hydrogen",
    models: [
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", familyName: "Gemini 4 Hydrogen", enabled: true },
      { modelId: "gemini-4-argon", name: "Gemini 4 Argon", familyName: "Gemini 4 Argon", enabled: true },
    ],
    capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
  },
  {
    id: "devin",
    label: "Devin",
    command: "devin",
    installed: true,
    defaultModelId: "swe-1.5",
    models: [{ modelId: "swe-1.5", name: "SWE 1.5", familyName: "SWE 1.5", enabled: true }],
    capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false },
  },
];

const sampleThreads: P.ConversationThreadRecord[] = [
  P.ConversationThreadRecord.parse({
    threadId: "th-live-1",
    projectId: "p1",
    entryId: "agy",
    modelId: "gemini-4-hydrogen",
    title: "重构前端视图联调",
    status: "running",
    archived: false,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    lastRouteAttribution: {
      source: "agy",
      account: "alpha@example.com",
      alias: "主力号 A",
      why: "会话保持",
    },
  }),
];

const snapshot = P.KernelSnapshot.parse({
  epoch: "e-w3a",
  seq: 1,
  machine,
  entries: sampleEntries,
  projects: [
    {
      projectId: "p1",
      machineId: "n-w3a",
      name: "Syn",
      cwd: "/tmp/syn",
      createdAt: at,
      updatedAt: at,
      archived: false,
      isSystem: false,
    },
  ],
  bots: [
    {
      botId: "b1",
      name: "架构审查官",
      entryId: "agy",
      modelId: "gemini-4-hydrogen",
      mode: "persistent",
      prompt: "review",
      status: "idle",
      recipeFile: "b1.json",
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.75,
      postCompactRolloverRatio: 0.85,
      fallbackRolloverRatio: 0.9,
      createdAt: at,
      updatedAt: at,
    },
  ],
  schedules: [
    {
      scheduleId: "s1",
      projectId: "p1",
      name: "每日晨报",
      cron: "0 9 * * *",
      prompt: "summarize",
      entryId: "agy",
      enabled: true,
      autoArchiveOnSuccess: false,
      createdAt: at,
      updatedAt: at,
    },
  ],
  threads: sampleThreads,
  pendingApprovals: [],
  touchedFilesByThread: {},
});

const sampleUsageSummary: P.UsageSummaryResponse = P.UsageSummaryResponse.parse({
  range: "7d",
  generatedAt: at,
  machine: { machineId: "n-w3a", displayName: "测试工作站", hostname: "w3a-host", osKind: "linux" },
  pricingNote: "API 等值估算",
  overview: {
    totals: {
      totalTokens: 120000,
      cachedInputTokens: 40000,
      uncachedInputTokens: 60000,
      cacheCreationTokens: 0,
      outputTokens: 20000,
      reasoningTokens: 0,
      cacheSavingsUsd: 1.5,
      estimatedUsd: 4.2,
      conversations: 8,
    },
    providers: [
      { provider: "agy", name: "AGY", estimatedUsd: 3.2, totalTokens: 90000, conversations: 6, pct: 76 },
      { provider: "claude", name: "Claude", estimatedUsd: 1.0, totalTokens: 30000, conversations: 2, pct: 24 },
    ],
    series: [
      {
        key: "2026-12-12",
        label: "12-12",
        totalUsd: 4.2,
        totalTokens: 120000,
        agyUsd: 3.2,
        agyTokens: 90000,
        codexUsd: 0,
        codexTokens: 0,
        lennyUsd: 0,
        lennyTokens: 0,
        claudeUsd: 1.0,
        claudeTokens: 30000,
      },
    ],
    byModel: [
      { provider: "agy", model: "gemini-4-hydrogen", estimatedUsd: 3.2, totalTokens: 90000, pct: 76 },
      { provider: "claude", model: "claude-sonnet-4-6", estimatedUsd: 1.0, totalTokens: 30000, pct: 24 },
    ],
    byDate: [{ label: "12-12", estimatedUsd: 4.2, totalTokens: 120000, pct: 100 }],
  },
  projects: [
    {
      projectId: "p1",
      machineId: "n-w3a",
      machineLabel: "测试工作站",
      name: "Syn",
      sparkline: [],
      detail: {
        totals: {
          totalTokens: 120000,
          cachedInputTokens: 40000,
          uncachedInputTokens: 60000,
          cacheCreationTokens: 0,
          outputTokens: 20000,
          reasoningTokens: 0,
          cacheSavingsUsd: 1.5,
          estimatedUsd: 4.2,
          conversations: 8,
        },
        providers: [{ provider: "agy", name: "AGY", estimatedUsd: 3.2, totalTokens: 90000, conversations: 6, pct: 76 }],
        series: [],
        byModel: [],
        byDate: [],
      },
    },
  ],
  scanMeta: { filesScanned: 1, cachedFiles: 1, agySkippedConflicts: 0, elapsedMs: 5, partial: false, pendingFiles: 0 },
});

const sampleQuotas: P.GatewayQuotasResponse = P.GatewayQuotasResponse.parse({
  at,
  machine: { machineId: "n-w3a", displayName: "测试工作站", hostname: "w3a-host", osKind: "linux" },
  sources: [
    {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "ok",
      stale: false,
      remainingPct: 78,
      pools: [{ id: "gemini-7d", label: "Gemini 7 天", remainingPct: 78 }],
      accounts: [
        {
          id: "alpha@example.com",
          label: "主力号 A",
          state: "ready",
          available: true,
          stale: false,
          windows: [{ id: "gemini-7d", label: "Gemini 7 天", remainingPct: 78 }],
        },
        {
          id: "beta@example.com",
          label: "备用号 B",
          state: "ready",
          available: true,
          stale: false,
          windows: [{ id: "gemini-7d", label: "Gemini 7 天", remainingPct: 62 }],
        },
      ],
    },
  ],
});

const sampleRouting: P.GatewayRoutingResponse = P.GatewayRoutingResponse.parse({
  at,
  machine: { machineId: "n-w3a", displayName: "测试工作站", hostname: "w3a-host", osKind: "linux" },
  revision: "rev-1",
  canChange: true,
  canArrangeAccounts: true,
  claudeNote: "",
  agy: {
    strategy: "order",
    accounts: [
      { user: "alpha@example.com", name: "主力号 A", pos: 0, first: true, state: "ready", stale: false, left: 78, today: 5, week: 24, bound: 1, pools: [] },
      { user: "beta@example.com", name: "备用号 B", pos: 1, first: false, state: "ready", stale: false, left: 62, today: 2, week: 8, bound: 0, pools: [] },
    ],
  },
  codex: { strategy: "order", accounts: [] },
  lenny: { routing: "order", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
  models: [],
  mcpConnections: [],
});

const initialWorkbench = store.useWorkbench.getState();
let host: HTMLDivElement;
let root: Root;

async function renderEl(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
  await act(async () => {});
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({
    ...initialWorkbench,
    nodes: { "n-w3a": { config: nodeConfig, status: "online", snapshot } },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.replaceChildren();
  clearResourceStore();
  clearQuotaStore();
  localStorage.clear();
  store.useWorkbench.setState(initialWorkbench, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 Stage 3 W3-A Deliverables", () => {
  it("1. UsageView: 2-tab header, 11-vendor bar, OpenCode casing, backendGuidance passthrough, inline SVG routing, micro-strategy pills", async () => {
    expect(USAGE_TABS.map((t) => t.l)).toEqual(["总览", "全部模型"]);
    expect(normalizeUsageTab("accounts")).toBe("overview");
    expect(normalizeUsageTab("routing")).toBe("overview");
    expect(normalizeUsageTab("route")).toBe("overview");
    expect(normalizeUsageTab("models")).toBe("models");
    expect(providerName("opencode")).toBe("OpenCode");
    expect(providerName("Opencode")).toBe("OpenCode");

    const setStrategySpy = vi.spyOn(store, "setRoutingStrategy").mockResolvedValue({
      ...sampleRouting,
      agy: { ...sampleRouting.agy, strategy: "rotate" },
    });
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue(sampleUsageSummary);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(sampleQuotas);
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(sampleRouting);
    vi.spyOn(store, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: {} } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "antigravity", email: "alpha@example.com", alias: "主力号 A", locked: false, poolRemoved: false },
          { agent: "antigravity", email: "beta@example.com", alias: "备用号 B", locked: false, poolRemoved: false },
        ],
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ magpie: { running: true }, vault: { backend: "keychain", accountCount: 2 } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      selectorDiagnostic: vi.fn().mockResolvedValue({ checks: [] }),
    } as never);

    const backendGuidance = {
      triggerSourceId: "agy",
      triggerSourceName: "AGY",
      severity: "low",
      headline: "建议切换至 Codex 号池",
      detail: "后端路由建议分流至 Codex",
      recommendations: [{ sourceId: "codex", name: "Codex", remainingPct: 92, healthyAccounts: 1, reason: "余量充足" }],
    };

    await renderEl(h(UsageView, { initialTab: "routing", backendGuidance }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-hero-kpis"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="account-routing-btn"]')).toBeTruthy();
    });

    // initialTab="routing" opens overview + auto-opens cross-channel global rules SideDrawer
    expect(document.querySelector('[data-testid="usage-global-rules-drawer"]')).toBeTruthy();
    // backendGuidance passthrough rendered
    expect(host.textContent).toContain("建议切换至 Codex 号池");
    // No duplicate Token breakdown in overview
    expect(host.textContent).not.toContain("Token 构成明细");
    // 3-way ranking toggle present
    expect(host.textContent).toContain("按渠道");
    expect(host.textContent).toContain("按项目");
    expect(host.textContent).toContain("按模型");
    // Right 11-row channel quick board
    const quickRows = [...host.querySelectorAll('[data-testid="quick-board-channel-row"]')];
    expect(quickRows).toHaveLength(11);
    expect(quickRows.map((r) => r.getAttribute("data-channel"))).toEqual([
      "agy",
      "devin",
      "codex",
      "cursor",
      "factory",
      "warp",
      "claude",
      "opencode",
      "omp",
      "apikey",
      "pure-labor",
    ]);
    expect(host.querySelector('[data-testid="ribbon-chip-omp"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')).toBeTruthy();

    // Click per-card "分流" button -> expands inline SVG Bezier routing view connected to live thread
    const routingBtn = host.querySelector<HTMLButtonElement>('[data-testid="account-routing-btn"]')!;
    await act(async () => {
      routingBtn.click();
    });
    expect(host.querySelector('[data-testid="account-routing-svg"]')).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="account-routing-bezier"]').length).toBeGreaterThan(0);
    expect(host.textContent).toContain("重构前端视图联调");

    // Click inline micro-strategy pill "均衡消耗" -> saves "rotate" to backend
    const rotatePill = host.querySelector<HTMLButtonElement>('[data-testid="pool-strategy-pill-agy-rotate"]')!;
    expect(rotatePill).toBeTruthy();
    await act(async () => {
      rotatePill.click();
    });
    expect(setStrategySpy).toHaveBeenCalledWith(
      "n-w3a",
      expect.objectContaining({ engine: "agy", routing: "rotate" }),
    );

    // Click single vendor "AGY" in horizontal vendor bar -> Lovable single-vendor layout + lightweight model switch grid
    const agyVendorChip = host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="agy"]')!;
    expect(agyVendorChip).toBeTruthy();
    await act(async () => {
      agyVendorChip.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-vendor-stage-agy"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="vendor-lightweight-model-grid"]')).toBeTruthy();
    });
    expect(host.textContent).toContain("Gemini 4 Hydrogen");
  });

  it("2. B-09 & DraftChatView: localizes Devin speed enum cleanly and uses inner container scroll", async () => {
    const speedOpt: P.AcpConfigOption = {
      id: "speed",
      type: "select",
      name: "Speed",
      category: "model_config",
      interactive: true,
      currentValue: "standard",
      options: [
        { value: "standard", name: "Standard" },
        { value: "fast", name: "Fast" },
        { value: "ultrafast", name: "Ultrafast" },
      ],
    };
    await renderEl(
      h(AcpConfigOptionsBar, {
        nodeId: "n-w3a",
        threadId: "th-devin-1",
        entryId: "devin",
        configOptions: [speedOpt],
      }),
    );

    expect(host.textContent).toContain("标准");
    expect(host.textContent).not.toContain("Standard");
    expect(host.querySelector('button[aria-label="响应速度"]')).toBeTruthy();

    const draft: store.DraftChat = {
      draftId: "draft-1",
      nodeId: "n-w3a",
      projectId: "p1",
      entryId: "agy",
      modelId: "gemini-4-hydrogen",
      modelPicked: false,
      text: "",
      useWorktree: false,
      referencedThreadIds: [],
      workflowIds: [],
      contextEnabled: true,
    };
    store.useWorkbench.setState((s) => ({ ...s, draftChat: draft }));
    await renderEl(h(DraftChatView, { draft }));
    const draftMain = host.querySelector<HTMLElement>('[data-testid="draft-chat-view"]')!;
    const draftScroll = host.querySelector<HTMLElement>('[data-testid="draft-chat-scroll"]')!;
    expect(draftMain.className).toContain("overflow-hidden");
    expect(draftScroll.className).toContain("overflow-y-auto");
  });

  it("3. Discussion Room member rename full chain (CreateRoomModal anti-collision + inline edit, RoomMemberDock rename -> updateRoom, RoomTopicCard live label by memberId) & BotsDirectoryView cleanup", async () => {
    // Same-prefix models no longer collide on split(" ")[0]
    const n1 = buildDistinctMemberBaseName("AGY", sampleEntries[0], "gemini-4-hydrogen", "Gemini 4 Hydrogen");
    const n2 = buildDistinctMemberBaseName("AGY", sampleEntries[0], "gemini-4-argon", "Gemini 4 Argon");
    expect(n1).toBe("AGY · Gemini 4 Hydrogen");
    expect(n2).toBe("AGY · Gemini 4 Argon");
    expect(n1).not.toBe(n2);

    // CreateRoomModal allows editing draft member display name inline before creation
    await renderEl(h(CreateRoomModal, { open: true, onClose: vi.fn(), defaultNodeId: "n-w3a" }));
    const editBtn = document.querySelector<HTMLButtonElement>('[data-testid="edit-draft-member-init-bot-0"]')!;
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn.click();
    });
    const draftInput = document.querySelector<HTMLInputElement>('[data-testid="draft-member-name-input-init-bot-0"]')!;
    expect(draftInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(draftInput, "前端主审");
      draftInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveDraftBtn = document.querySelector<HTMLButtonElement>('[data-testid="draft-member-name-save-init-bot-0"]')!;
    await act(async () => {
      saveDraftBtn.click();
    });
    expect(document.body.textContent).toContain("前端主审");

    // RoomMemberDock inline rename triggers onUpdateMembers -> updateRoom
    const members: RoomMember[] = [
      { memberId: "m1", label: "原名成员A", entryId: "agy", modelId: "gemini-4-hydrogen", enabled: true },
      { memberId: "m2", label: "原名成员B", entryId: "devin", modelId: "swe-1.5", enabled: true },
    ];
    const updateRoomSpy = vi.spyOn(roomsClient, "updateRoom").mockResolvedValue({
      roomId: "r1",
      title: "讨论组",
      mode: "blind",
      members: [{ ...members[0], label: "新名成员A" }, members[1]],
      messages: [],
      createdAt: at,
      updatedAt: at,
      archived: false,
    } as unknown as Awaited<ReturnType<typeof roomsClient.updateRoom>>);

    const onUpdateMembers = vi.fn((next: RoomMember[]) => {
      void roomsClient.updateRoom("n-w3a", "r1", { members: next });
    });

    await renderEl(
      h(RoomMemberDock, {
        open: true,
        members,
        entries: sampleEntries,
        expandedMemberId: null,
        hasActiveStreams: false,
        hasPendingDraft: false,
        archived: false,
        onClose: vi.fn(),
        onToggleExpand: vi.fn(),
        onUpdateMembers,
      }),
    );

    const renameBtn = host.querySelector<HTMLButtonElement>('[data-testid="rename-member-btn-m1"]')!;
    await act(async () => {
      renameBtn.click();
    });
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="rename-member-input-m1"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(renameInput, "新名成员A");
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const renameSaveBtn = host.querySelector<HTMLButtonElement>('[data-testid="rename-member-save-m1"]')!;
    await act(async () => {
      renameSaveBtn.click();
    });
    expect(onUpdateMembers).toHaveBeenCalledWith([
      expect.objectContaining({ memberId: "m1", label: "新名成员A" }),
      members[1],
    ]);
    expect(updateRoomSpy).toHaveBeenCalledWith("n-w3a", "r1", {
      members: expect.arrayContaining([expect.objectContaining({ memberId: "m1", label: "新名成员A" })]),
    });

    // RoomTopicCard maps historical message speaker by memberId from current room.members,
    // and falls back to historical snapshot name only when member was removed
    const liveMembers: RoomMember[] = [
      { memberId: "m1", label: "新名成员A", entryId: "agy", modelId: "gemini-4-hydrogen", enabled: true },
    ];
    const round: RoomRoundGroup = {
      roundId: "rnd-1",
      mode: "blind",
      createdAt: at,
      user: {
        messageId: "u-1",
        roundId: "rnd-1",
        kind: "user",
        mode: "blind",
        content: "请给出方案",
        status: "ok",
        createdAt: at,
      },
      answers: [
        {
          messageId: "a-1",
          roundId: "rnd-1",
          kind: "blind_answer",
          mode: "blind",
          memberId: "m1",
          memberLabel: "旧快照名字",
          entryId: "agy",
          modelId: "gemini-4-hydrogen",
          content: "方案内容1",
          status: "ok",
          createdAt: at,
        },
        {
          messageId: "a-removed",
          roundId: "rnd-1",
          kind: "blind_answer",
          mode: "blind",
          memberId: "m-deleted",
          memberLabel: "已移除历史名",
          entryId: "devin",
          modelId: "swe-1.5",
          content: "方案内容2",
          status: "ok",
          createdAt: at,
        },
      ],
      judges: [],
      mentions: [],
    };
    await renderEl(
      h(RoomTopicCard, {
        round,
        topicIndex: 1,
        layoutMode: "chat",
        members: liveMembers,
        memberById: new Map(liveMembers.map((m) => [m.memberId, m])),
        entriesById: new Map(sampleEntries.map((e) => [e.id, e])),
        activeStreamsForRound: [],
        archived: false,
        submitting: false,
        judgingRound: null,
        quotedMessageIds: [],
        quotedRoundId: null,
        allMessagesById: new Map(),
        allRoundIndexById: new Map([["rnd-1", 1]]),
        onFocusMemberConfig: vi.fn(),
        onToggleQuoteMessage: vi.fn(),
        onQuoteRound: vi.fn(),
        onControlRound: vi.fn(),
        onRunJudge: vi.fn(),
      }),
    );
    expect(host.textContent).toContain("新名成员A");
    expect(host.textContent).not.toContain("旧快照名字");
    expect(host.textContent).toContain("已移除历史名");

    // BotsDirectoryView no longer renders duplicate schedule section
    await renderEl(h(BotsDirectoryView));
    expect(host.querySelector('[data-testid="bots-view-row"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="bots-view-schedule-row"]')).toBeNull();
  });
});
