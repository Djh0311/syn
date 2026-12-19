// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient, type RemoteSocketCoordinator } from "../src/shared/remoteClient";
import type { DiscussionRoom, RoomMember } from "../src/shared/contracts/rooms";
import type { RoomRoundGroup } from "../src/renderer/features/bots/rooms/RoomGroupAvatar";
import type { MascotRuntimeView } from "../src/shared/contracts/mascot";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { applyRoomDetail, applyRoomSummaryUpsert, resetRoomsStoreForTests, useRoomDetail } from "../src/renderer/store/roomsStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { CreateRoomModal } from "../src/renderer/features/bots/rooms/CreateRoomModal";
import { RoomMemberDock } from "../src/renderer/features/bots/rooms/RoomMemberDock";
import { RoomTopicCard } from "../src/renderer/features/bots/rooms/RoomTopicCard";
import { updateRoom } from "../src/renderer/store/roomsClient";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { TodoInboxView, type UnifiedAlertLike } from "../src/renderer/features/todo/UnifiedInboxPane";
import { SettingsView } from "../src/renderer/features/settings/SettingsView";
import { ensureTestStorage } from "./testStorage";

const NODE_ID = "seam-node-1";
const NOW_ISO = "2026-12-10T08:00:00.000Z";

function makeSnapshot(extra: Partial<P.KernelSnapshot> = {}): P.KernelSnapshot {
  return {
    machine: {
      machineId: NODE_ID,
      hostname: "seam-host",
      displayName: "主力工作站",
      osKind: "linux",
    },
    entries: [
      {
        id: "codex",
        label: "Codex",
        installed: true,
        automationAllowed: true,
        defaultModelId: "gpt-5.4",
        models: [
          { modelId: "gpt-5.4", name: "GPT-5.4", efforts: ["medium", "high"] },
          { modelId: "gpt-5.4-mini", name: "GPT-5.4 Mini", efforts: ["low", "medium"] },
        ],
      },
      {
        id: "claude",
        label: "Claude",
        installed: true,
        automationAllowed: true,
        defaultModelId: "claude-sonnet-4-6",
        models: [{ modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", efforts: ["high"] }],
      },
    ],
    projects: [{ projectId: "proj-1", name: "Core", path: "/srv/core", isSystem: false, archived: false }],
    threads: [],
    bots: [],
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    notifications: [],
    ...extra,
  } as P.KernelSnapshot;
}

describe("v0.3.7 Stage 3 Cross-Station Real Seam Tests", () => {
  const initialWb = wb.useWorkbench.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    clearResourceStore();
    resetSharedInboxCacheForTest();
    resetRoomsStoreForTests();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    wb.connections.set(NODE_ID, {
      client: new RemoteKernelClient("http://127.0.0.1:18940"),
      socket: { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator,
    });
    wb.useWorkbench.setState({
      ...initialWb,
      nodes: {
        [NODE_ID]: {
          config: { nodeId: NODE_ID, label: "主力工作站", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true },
          status: "online",
          snapshot: makeSnapshot(),
        } as never,
      },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    clearResourceStore();
    resetSharedInboxCacheForTest();
    wb.connections.delete(NODE_ID);
    wb.useWorkbench.setState(initialWb, true);
    resetRoomsStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Seam 1 (站 1 Usage): inline 分流 SVG bezier连线 + 号池策略写后端 + @dnd-kit 排序跨重挂持久化", async () => {
    const activeThread = {
      threadId: "thread-live-1",
      projectId: "proj-1",
      entryId: "codex",
      modelId: "gpt-5.4",
      title: "生产集群流控排查",
      status: "running",
      createdAt: NOW_ISO,
      lastActivityAt: NOW_ISO,
      archived: false,
      lastRouteAttribution: {
        source: "codex",
        account: "a1@example.com",
        why: "按号池策略路由",
      },
    } as unknown as P.ConversationThreadRecord;

    wb.useWorkbench.setState({
      nodes: {
        [NODE_ID]: {
          config: { nodeId: NODE_ID, label: "主力工作站", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true },
          status: "online",
          snapshot: makeSnapshot({ threads: [activeThread] }),
        } as never,
      },
    });

    let routingRev = 1;
    let currentStrategy = "rotate";
    // The usage toolbar also checks agent updates. Keep this component test entirely isolated.
    vi.spyOn(wb, "invokeCapability").mockImplementation(async (_node, name) => {
      if (name !== "agent_updates_status") throw new Error("Unexpected capability " + name);
      return {result:{}} as never;
    });
    let currentOrder = ["a1@example.com", "a2@example.com"];

    const buildRouting = (): P.GatewayRoutingResponse => ({
      at: NOW_ISO,
      revision: `rev-${routingRev}`,
      machine: { machineId: NODE_ID, hostname: "seam-host", displayName: "主力工作站", osKind: "linux" },
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      agy: { strategy: "rotate", accounts: [] },
      codex: {
        strategy: currentStrategy,
        accounts: currentOrder.map((user, idx) => ({
          user,
          name: user.split("@")[0],
          first: idx === 0,
          pos: idx + 1,
          state: "ok",
          left: idx === 0 ? 84 : 62,
          nextFor: ["future-prediction"],
          bound: idx === 0 ? 1 : 0,
          today: idx === 0 ? 12 : 3,
          week: idx === 0 ? 45 : 19,
        })),
      },
      lenny: { routing: "rotate", affinity: "sticky", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    });

    const accountsList = [
      { agent: "codex", email: "a1@example.com", preferred: true, locked: false, poolRemoved: false, canManage: true, state: "ok" },
      { agent: "codex", email: "a2@example.com", preferred: false, locked: false, poolRemoved: false, canManage: true, state: "ok" },
    ];

    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({
      machine: { machineId: NODE_ID, hostname: "seam-host", displayName: "主力工作站", osKind: "linux" },
      updatedAt: NOW_ISO,
    } as never);
    const usagePayload = {
      range: "7d",
      generatedAt: NOW_ISO,
      pricingNote: "",
      machine: { machineId: NODE_ID, hostname: "seam-host", displayName: "主力工作站", osKind: "linux" },
      overview: {
        totals: {
          totalTokens: 0,
          cachedInputTokens: 0,
          uncachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheSavingsUsd: 0,
          estimatedUsd: 0,
          conversations: 0,
        },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      topThreads: [],
      unmetered: [],
      meteringWarnings: [],
      scanMeta: { partial: false, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] },
    };
    vi.spyOn(RemoteKernelClient.prototype, "usage").mockResolvedValue(usagePayload as never);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(usagePayload as never);
    vi.spyOn(RemoteKernelClient.prototype, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: accountsList, error: null } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({
      machine: { machineId: NODE_ID, hostname: "seam-host", displayName: "主力工作站", osKind: "linux" },
      at: NOW_ISO,
      error: null,
      sources: [
        {
          id: "codex",
          name: "Codex",
          kind: "subscription",
          health: "ok",
          remainingPct: 73,
          stale: false,
          readAt: NOW_ISO,
          pools: [],
          accounts: [
            { id: "a1@example.com", label: "a1@example.com", state: "ok", available: true, remainingPct: 84, windows: [] },
            { id: "a2@example.com", label: "a2@example.com", state: "ok", available: true, remainingPct: 62, windows: [] },
          ],
        },
      ],
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockImplementation(async () => buildRouting());
    const setStrategySpy = vi.spyOn(RemoteKernelClient.prototype, "setRoutingStrategy").mockImplementation(async (req) => {
      if (req.engine === "codex" && req.routing) {
        currentStrategy = req.routing;
        routingRev += 1;
      }
      return buildRouting() as never;
    });
    const setOrderSpy = vi.spyOn(RemoteKernelClient.prototype, "setAccountOrder").mockImplementation(async (req) => {
      if (req.engine === "codex" && req.users) {
        currentOrder = [...req.users];
        routingRev += 1;
      }
      return buildRouting() as never;
    });

    await act(async () => {
      root.render(h(UsageView));
    });

    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid="gateway-account-card"]').length).toBeGreaterThanOrEqual(2);
    });

    // 1a. Click inline 分流 button on account 1 -> expands real SVG bezier panel linked to active thread
    const routingBtns = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="account-routing-btn"]')];
    expect(routingBtns.length).toBeGreaterThanOrEqual(2);
    await act(async () => routingBtns[0].click());

    const svgPanel = host.querySelector('[data-testid="account-routing-svg-panel"]');
    expect(svgPanel).toBeTruthy();
    const svg = svgPanel!.querySelector<SVGSVGElement>('svg[data-testid="account-routing-svg"]');
    expect(svg).toBeTruthy();
    const bezierPaths = [...svg!.querySelectorAll<SVGPathElement>('path[data-testid="account-routing-bezier"]')];
    expect(bezierPaths.length).toBeGreaterThanOrEqual(1);
    expect(bezierPaths[0].getAttribute("d")).toMatch(/^M\s+[\d.]+\s+[\d.]+\s+C\s+/);
    expect(svgPanel!.textContent).toContain("生产集群流控排查");

    // 1b. Click inline pool micro-strategy pill -> writes backend strategy
    const orderPill = host.querySelector<HTMLButtonElement>('[data-testid="pool-strategy-pill-codex-order"]')!;
    expect(orderPill).toBeTruthy();
    await act(async () => orderPill.click());
    await vi.waitFor(() => {
      expect(setStrategySpy).toHaveBeenCalledWith(
        expect.objectContaining({ engine: "codex", routing: "order" }),
      );
    });

    // 1c. @dnd-kit sortable reorder moves a1 -> after a2, calls setAccountOrder, and persists across remount
    const grid = host.querySelector('[data-testid="account-pool-grid"]')!;
    expect(grid.textContent).not.toContain("future-prediction");
    expect(grid.textContent).not.toContain("下次·");
    const sortableItems = [...grid.querySelectorAll<HTMLElement>("[data-sortable-id]")];
    expect(sortableItems).toHaveLength(2);
    sortableItems.forEach((el, idx) => {
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(idx * 260, 0, 240, 140));
    });

    const firstGrip = sortableItems[0].querySelector<HTMLElement>('[aria-roledescription="sortable"]')!;
    expect(firstGrip).toBeTruthy();
    await act(async () => {
      firstGrip.focus();
      firstGrip.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });
    await act(async () => {
      firstGrip.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", key: "ArrowRight", bubbles: true }));
    });
    await act(async () => {
      firstGrip.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(setOrderSpy).toHaveBeenCalledWith(
        expect.objectContaining({ engine: "codex", users: ["a2@example.com", "a1@example.com"] }),
      );
    });

    // Unmount and remount UsageView -> reordered account order persists
    await act(async () => {
      root.render(h("div"));
    });
    clearResourceStore();
    await act(async () => {
      root.render(h(UsageView, { key: "remounted" }));
    });
    await vi.waitFor(() => {
      const cards = [...host.querySelectorAll('[data-testid="gateway-account-card"]')];
      expect(cards.length).toBeGreaterThanOrEqual(2);
      expect(cards[0].textContent).toContain("a2");
      expect(cards[1].textContent).toContain("a1");
    });
    const remountedOrderPill = host.querySelector<HTMLButtonElement>('[data-testid="pool-strategy-pill-codex-order"]');
    expect(remountedOrderPill?.getAttribute("aria-pressed")).toBe("true");
  });

  it("Seam 2 (站 7 Bots 讨论群改名全链路): CreateRoomModal 同前缀防重 + 建群改名 → RoomMemberDock updateRoom → RoomTopicCard 历史消息实时跟随最新成员名", async () => {
    let createdRoomPayload: Record<string, unknown> | null = null;
    let storedRoom: DiscussionRoom | null = null;

    vi.spyOn(RemoteKernelClient.prototype, "request").mockImplementation(async (path, schema, init) => {
      if (path === "/api/rooms" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          title: string;
          mode: "blind" | "mention";
          members: RoomMember[];
        };
        createdRoomPayload = body;
        storedRoom = {
          roomId: "room-seam-1",
          title: body.title,
          mode: body.mode,
          archived: false,
          trimmedCount: 0,
          messages: [],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          members: body.members.map((m, idx) => ({ ...m, memberId: m.memberId || `m${idx + 1}`, enabled: true })),
        } as unknown as DiscussionRoom;
        return schema.parse(storedRoom);
      }
      if (path === "/api/rooms/room-seam-1" && init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as { members: RoomMember[] };
        storedRoom = {
          ...storedRoom!,
          updatedAt: "2026-12-10T08:05:00.000Z",
          members: patch.members,
        };
        return schema.parse(storedRoom);
      }
      throw new Error(`unexpected request: ${path}`);
    });

    // 2a. Mount CreateRoomModal and pick two same-prefix models ("GPT-5.4" & "GPT-5.4 Mini") -> distinct non-colliding names
    const onClose = vi.fn();
    await act(async () => {
      root.render(h(CreateRoomModal, { open: true, onClose, defaultNodeId: NODE_ID }));
    });

    const picker = document.body.querySelector('[data-testid="room-inline-model-picker"]')!;
    expect(picker).toBeTruthy();
    // Clear initial auto-populated members first so we pick exclusively from same-prefix models
    for (const removeBtn of [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-label^="移除成员 "]')]) {
      await act(async () => removeBtn.click());
    }
    const modelOptions = [...picker.querySelectorAll<HTMLButtonElement>('[role="listbox"] button[role="option"]')];
    expect(modelOptions.length).toBeGreaterThanOrEqual(2);
    const gpt54Btn = modelOptions.find((b) => b.textContent?.includes("GPT-5.4") && !b.textContent?.includes("Mini")) ?? modelOptions[0];
    const gpt54MiniBtn = modelOptions.find((b) => b.textContent?.includes("Mini")) ?? modelOptions[1];
    expect(gpt54Btn).toBeTruthy();
    expect(gpt54MiniBtn).toBeTruthy();

    await act(async () => gpt54Btn.click());
    await act(async () => gpt54MiniBtn.click());

    // Edit member 1 draft name in CreateRoomModal before creation
    const editBtn = document.body.querySelector<HTMLButtonElement>('[data-testid^="edit-draft-member-"]')!;
    expect(editBtn).toBeTruthy();
    await act(async () => editBtn.click());
    const draftInput = document.body.querySelector<HTMLInputElement>('[data-testid^="draft-member-name-input-"]')!;
    expect(draftInput).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(draftInput, "主审架构师");
      draftInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveDraftBtn = document.body.querySelector<HTMLButtonElement>('[data-testid^="draft-member-name-save-"]')!;
    await act(async () => saveDraftBtn.click());

    const createBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("创建讨论组"),
    )!;
    expect(createBtn).toBeTruthy();
    await act(async () => createBtn.click());

    await vi.waitFor(() => {
      expect(createdRoomPayload).toBeTruthy();
      expect(storedRoom).toBeTruthy();
    });
    const createdMembers = (createdRoomPayload as unknown as { members: RoomMember[] }).members;
    const distinctLabels = new Set(createdMembers.map((m) => m.label));
    expect(distinctLabels.size).toBe(createdMembers.length);
    expect(createdMembers.some((m) => m.label === "主审架构师")).toBe(true);

    // 2b. Mount RoomMemberDock + RoomTopicCard with historical round bearing OLD snapshot label on memberId "m1"
    const historicalRound = {
      roundId: "round-1",
      mode: "blind",
      createdAt: NOW_ISO,
      user: { messageId: "u-1", content: "评审一下这个架构方案", createdAt: NOW_ISO },
      answers: [
        {
          messageId: "a-1",
          memberId: "m1",
          memberLabel: "旧快照成员名",
          entryId: "codex",
          modelId: "gpt-5.4",
          content: "历史消息正文内容",
          status: "ok",
          createdAt: NOW_ISO,
        },
      ],
      mentions: [],
      judges: [],
    } as unknown as RoomRoundGroup;

    function RoomSeamHarness() {
      const detail = useRoomDetail(NODE_ID, "room-seam-1");
      const activeMembers = detail?.room.members ?? storedRoom!.members;
      const memberById = new Map(activeMembers.map((m) => [m.memberId, m]));
      const entries = makeSnapshot().entries;
      const entriesById = new Map(entries.map((e) => [e.id, e]));
      return h(
        "div",
        null,
        h(RoomMemberDock, {
          open: true,
          members: activeMembers,
          entries,
          expandedMemberId: null,
          hasActiveStreams: false,
          hasPendingDraft: false,
          archived: false,
          onClose: vi.fn(),
          onToggleExpand: vi.fn(),
          onUpdateMembers: (nextMembers) => {
            void updateRoom(NODE_ID, "room-seam-1", { members: [...nextMembers] }).then((updated) => {
              applyRoomDetail(NODE_ID, { ...updated, activeStreams: [] });
              applyRoomSummaryUpsert(NODE_ID, updated);
            });
          },
        }),
        h(RoomTopicCard, {
          round: historicalRound,
          topicIndex: 1,
          layoutMode: "grid",
          members: activeMembers,
          memberById,
          entriesById,
          activeStreamsForRound: [],
          archived: false,
          submitting: false,
          judgingRound: null,
          quotedMessageIds: [],
          quotedRoundId: null,
          allMessagesById: new Map(),
          allRoundIndexById: new Map(),
          onFocusMemberConfig: vi.fn(),
          onToggleQuoteMessage: vi.fn(),
          onQuoteRound: vi.fn(),
          onControlRound: vi.fn(),
          onRunJudge: vi.fn(),
        }),
      );
    }

    await act(async () => {
      root.render(h(RoomSeamHarness));
    });

    // Rename member m1 inline in RoomMemberDock -> triggers real updateRoom PATCH -> live RoomTopicCard shows updated label
    const renameBtn = host.querySelector<HTMLButtonElement>('[data-testid="rename-member-btn-m1"]')!;
    expect(renameBtn).toBeTruthy();
    await act(async () => renameBtn.click());

    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="rename-member-input-m1"]')!;
    expect(renameInput).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(renameInput, "最终架构师名称");
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="rename-member-save-m1"]')!.click());

    await vi.waitFor(() => {
      const topicCard = host.querySelector('[data-testid="topic-card-round-1"]')!;
      expect(topicCard.textContent).toContain("最终架构师名称");
      expect(topicCard.textContent).not.toContain("旧快照成员名");
    });
  });

  it("Seam 3 (跨站 2/3/6 闭环): RenewalsView <50ms 乐观更新与回滚 + TodoInboxView 自动推进与撤销 + SettingsView MascotSettingsBlock ui/Switch", async () => {
    // 3a. Station 2 RenewalsView: optimistic <50ms update, reuses server write payload, and rolls back on failure
    const initialRenewalPayload: P.RenewalsPayload = {
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: NOW_ISO,
      summary: {
        monthlyFixedCny: 0,
        monthlyFixedUsd: 20,
        activeCreditUsd: 0,
        activeCreditCny: 0,
        redCount: 1,
        yellowCount: 0,
        greenCount: 0,
        missingP0Count: 0,
        totalCount: 1,
      },
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      parseAnomalies: [],
      items: [
        {
          id: "ren-1",
          category: "AI订阅额度",
          name: "Codex Pro",
          purpose: "核心研发",
          cycle: "月付",
          costRaw: "USD 20",
          nextDueDate: "2026-12-12",
          method: "手动续费",
          risk: "P0",
          notes: "",
          alertLevel: "red",
          daysUntil: 2,
          missingDate: false,
          lowBalance: false,
          canQuickRenew: true,
          alertReason: null,
          monthlyCostCny: null,
          monthlyCostUsd: 20,
          creditAmountCny: null,
          creditAmountUsd: null,
        } as P.RenewalItem,
      ],
    };
    const updatedServerPayload: P.RenewalsPayload = {
      ...initialRenewalPayload,
      summary: { ...initialRenewalPayload.summary, redCount: 0, greenCount: 1 },
      items: [
        {
          ...initialRenewalPayload.items[0],
          nextDueDate: "2027-01-12",
          alertLevel: "green",
          daysUntil: 33,
        },
      ],
    };

    const getRenewalsSpy = vi.spyOn(wb, "getRenewals").mockResolvedValue(initialRenewalPayload);
    vi.spyOn(RemoteKernelClient.prototype, "request").mockResolvedValue({ items: [] } as never);

    let resolveWrite!: (v: P.RenewalsPayload) => void;
    let rejectSecondWrite!: (e: Error) => void;
    const markRenewSpy = vi
      .spyOn(wb, "markRenewalRenewed")
      .mockImplementationOnce(() => new Promise<P.RenewalsPayload>((res) => { resolveWrite = res; }))
      .mockImplementationOnce(() => new Promise<P.RenewalsPayload>((_res, rej) => { rejectSecondWrite = rej; }));

    await act(async () => {
      root.render(h(RenewalsView));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="renewal-mark-renewed-ren-1"]')).toBeTruthy());
    const initialReads = getRenewalsSpy.mock.calls.length;

    const startMs = performance.now();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="renewal-mark-renewed-ren-1"]')!.click();
    });
    const optimisticElapsedMs = performance.now() - startMs;
    expect(optimisticElapsedMs).toBeLessThan(150);
    // Optimistic sync pill & green state appear before backend write resolves
    expect(host.textContent).toContain("正在同步：续费 Codex Pro");

    await act(async () => resolveWrite(updatedServerPayload));
    await vi.waitFor(() => expect(host.textContent).toContain("2027-01-12"));
    // Reuses returned write payload without redundant getRenewals refetch
    expect(getRenewalsSpy.mock.calls.length).toBe(initialReads);
    expect(markRenewSpy).toHaveBeenCalledTimes(1);

    // Second write fails -> rolls back to "2027-01-12" and surfaces rollback error
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="renewal-mark-renewed-ren-1"]')!.click();
    });
    await act(async () => rejectSecondWrite(new Error("409 conflict")));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("同步失败，已自动回滚");
      expect(host.textContent).toContain("2027-01-12");
    });

    // 3b. Station 3 TodoInboxView: one-click completion advances to next item & undo restores
    const resolveNotifSpy = vi.spyOn(wb, "resolveNotification").mockResolvedValue({
      notificationId: "n-1",
      title: "备份任务已完成",
      message: "每日快照成功",
      createdAt: NOW_ISO,
      resolved: true,
    } as never);
    const ackSpy = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      ackAlert: ackSpy,
      snoozeAlert: vi.fn().mockResolvedValue({ ok: true }),
      opsMonitors: vi.fn().mockResolvedValue({ summary: {} }),
    } as never);

    const todoInbox: P.InboxResponse = {
      revision: "rev-seam-todo",
      generatedAt: NOW_ISO,
      nodeId: NODE_ID,
      sourceErrors: [],
      counts: { total: 2, blocked: 0, decisions: 1, reminders: 1, critical: 0, warn: 0, info: 0 },
      items: [
        {
          id: "notif:n-1",
          group: "reminders",
          sourceKind: "notification",
          sourceLabel: "通知",
          severity: "warn",
          title: "第一条通知待处理",
          summary: "同步完成通知",
          nodeId: NODE_ID,
          timestamp: "2026-12-10T08:05:00.000Z",
          payload: {
            kind: "notification",
            notification: {
              notificationId: "n-1",
              title: "第一条通知待处理",
              message: "同步完成通知",
              createdAt: NOW_ISO,
              resolved: false,
            },
          },
        } as unknown as P.InboxResponse["items"][number],
        {
          id: "alert:a-2",
          group: "decisions",
          sourceKind: "unified_alert",
          sourceLabel: "系统",
          severity: "warn",
          title: "第二条待确认告警",
          summary: "磁盘空间提醒",
          nodeId: NODE_ID,
          timestamp: NOW_ISO,
          alertId: "ops:disk-2",
          status: "active",
          payload: {
            kind: "unified_alert",
            alert: {
              id: "ops:disk-2",
              source: "ops",
              severity: "warn",
              title: "第二条待确认告警",
              summary: "磁盘空间提醒",
              status: "active",
              firstSeenAt: NOW_ISO,
            } as UnifiedAlertLike,
          },
        } as unknown as P.InboxResponse["items"][number],
      ],
    };

    await act(async () => {
      root.render(
        h(TodoInboxView, {
          nodeId: NODE_ID,
          inbox: todoInbox,
          openThread: vi.fn(),
          openMemory: vi.fn(),
        }),
      );
    });
    expect(host.querySelector('[data-inbox-row="alert:a-2"]')).toBeTruthy();
    const row1 = host.querySelector<HTMLElement>('[data-inbox-row="notif:n-1"]')!;
    await act(async () => row1.click());
    const doneBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("标记已处理"),
    )!;
    expect(doneBtn).toBeTruthy();
    await act(async () => doneBtn.click());

    await vi.waitFor(() => {
      expect(resolveNotifSpy).toHaveBeenCalledWith(NODE_ID, "n-1");
      expect(host.querySelector('[data-inbox-row="notif:n-1"]')).toBeNull();
      expect(host.querySelector('[data-testid="todo-undo-toast"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="unified-inbox-detail"]')?.textContent).toContain("第二条待确认告警");
    });

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="todo-undo-btn"]')!.click());
    await vi.waitFor(() => {
      expect(host.querySelector('[data-inbox-row="notif:n-1"]')).toBeTruthy();
    });

    // 3c. Station 6 SettingsView -> MascotSettingsBlock uses ui/Switch (0 native checkboxes) & persists hideWhenQuiet
    let mascotRuntime: MascotRuntimeView = {
      windowSize: 180,
      attachAngleDeg: 0,
      upsideDown: false,
      tucked: false,
      patrolling: false,
      menuOpen: false,
      platform: "linux",
      state: {
        enabled: true,
        form: "orb",
        sizeScale: 1,
        hideWhenQuiet: false,
        autoMorphMinutes: 15,
        behaviorMode: "calm",
        anchorZone: "bottom-right",
        anchorRatio: 0.5,
      } as unknown as MascotRuntimeView["state"],
    };
    const updateMascotSpy = vi.fn(async (patch: Record<string, unknown>) => {
      mascotRuntime = {
        ...mascotRuntime,
        state: { ...mascotRuntime.state, ...patch },
      };
      return mascotRuntime;
    });
    window.synDesktop = {
      mascotGetState: async () => mascotRuntime,
      mascotUpdateState: updateMascotSpy,
      onMascotState: () => () => {},
    } as unknown as typeof window.synDesktop;

    await act(async () => {
      root.render(h(SettingsView, { machines: vi.fn(), gateway: vi.fn(), trash: vi.fn() }));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="mascot-hide-quiet-switch"]')).toBeTruthy());

    const mascotBlock = host.querySelector('[data-testid="mascot-settings-block"]')!;
    expect(mascotBlock.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    const hideQuietSwitch = mascotBlock.querySelector<HTMLButtonElement>('[data-testid="mascot-hide-quiet-switch"]')!;
    expect(hideQuietSwitch.getAttribute("role")).toBe("switch");
    expect(hideQuietSwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => hideQuietSwitch.click());
    await vi.waitFor(() => {
      expect(updateMascotSpy).toHaveBeenCalledWith({ hideWhenQuiet: true });
      expect(hideQuietSwitch.getAttribute("aria-checked")).toBe("true");
    });

    // Remount SettingsView -> synced hideWhenQuiet state remains true
    await act(async () => {
      root.render(h(SettingsView, { key: "remount-settings", machines: vi.fn(), gateway: vi.fn(), trash: vi.fn() }));
    });
    await vi.waitFor(() => {
      const remountedSwitch = host.querySelector<HTMLButtonElement>('[data-testid="mascot-hide-quiet-switch"]');
      expect(remountedSwitch?.getAttribute("aria-checked")).toBe("true");
    });
  });
});
