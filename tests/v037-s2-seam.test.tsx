// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { AlertBanner, AppleSortableList, useUiPersistedState } from "../src/renderer/ui";
import { Sidebar, normalizeRailOrder, reorderRailIds } from "../src/renderer/widgets/AppShell/Sidebar";
import { UsageAccountPoolSection } from "../src/renderer/features/usage/UsageAccountPools";
import { StackedUsageChart, resolveUsageProviders, sortedUsageRows } from "../src/renderer/features/usage/UsageCharts";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { GlobalRoutingDrawer } from "../src/renderer/features/usage/GlobalRoutingDrawer";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { ensureTestStorage } from "./testStorage";

const at = "2026-12-12T06:00:00.000Z";
const machine: P.KernelSnapshot["machine"] = {
  machineId: "n-seam",
  hostname: "seam-host",
  displayName: "测试工作站",
  osKind: "linux",
};
const nodeConfig = {
  nodeId: "n-seam",
  label: "测试工作站",
  baseUrl: "http://127.0.0.1:18940",
  token: "tok",
  isLocal: true,
};
const snapshot = P.KernelSnapshot.parse({
  epoch: "e-seam",
  seq: 1,
  machine,
  entries: [
    {
      id: "opencode",
      label: "OpenCode",
      command: "opencode",
      installed: true,
      models: [],
      capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
    },
  ],
  projects: [{ projectId: "p1", machineId: "n-seam", name: "Syn", cwd: "/tmp", createdAt: at, updatedAt: at, archived: false, isSystem: false }],
  threads: [],
  pendingApprovals: [],
  touchedFilesByThread: {},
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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.useWorkbench.setState({
    ...initialWorkbench,
    nodes: { "n-seam": { config: nodeConfig, status: "online", snapshot } },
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
  localStorage.clear();
  store.useWorkbench.setState(initialWorkbench, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 Stage 2 Cross-Lane Seam Tests", () => {
  it("Seam 1: Sidebar AppleSortable keeps top 5 fixed, reorders bottom 4 to very last slot, and persists across remount", async () => {
    // 1. Mount real Sidebar and inspect AppleSortable + fixed top 5 boundaries
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn() }));

    const fixedIds = ["chat", "bots", "schedules", "usage", "archived"] as const;
    const bottomIds = ["todo", "capabilities", "memory", "ops"] as const;
    for (const id of fixedIds) {
      const btn = host.querySelector<HTMLButtonElement>(`[data-rail-nav-id="${id}"]`)!;
      expect(btn).toBeTruthy();
      expect(btn.getAttribute("draggable")).toBe("false");
      expect(btn.closest("[data-sortable-id]")).toBeNull();
    }
    const sortableList = host.querySelector('[data-sortable-layout="list"]')!;
    expect(sortableList).toBeTruthy();
    for (const id of bottomIds) {
      const btn = sortableList.querySelector<HTMLButtonElement>(`[data-rail-nav-id="${id}"]`)!;
      expect(btn).toBeTruthy();
      expect(btn.closest(`[data-sortable-id="${id}"]`)).not.toBeNull();
    }

    // 2. Fixed top items are locked in reorderRailIds; dragging todo -> ops lands at very last slot
    const defaultOrder = normalizeRailOrder([]);
    expect(reorderRailIds(defaultOrder, "chat", "ops")).toEqual(defaultOrder);
    expect(reorderRailIds(defaultOrder, "todo", "chat")).toEqual(defaultOrder);

    const movedToLast = reorderRailIds(defaultOrder, "todo", "ops");
    expect(movedToLast.slice(5)).toEqual(["capabilities", "memory", "ops", "todo"]);

    // 3. Drive AppleSortable + useUiPersistedState seam and verify persistence across unmount/remount of real Sidebar
    function RailPersistedHarness() {
      const [order, setOrder] = useUiPersistedState("syn-ui:rail-nav-order", defaultOrder);
      const bottom = order.filter((id) => !fixedIds.includes(id as (typeof fixedIds)[number]));
      return (
        <AppleSortableList
          items={bottom}
          getId={(id) => id}
          onReorder={(_next, activeId, overId) =>
            setOrder(reorderRailIds(order, activeId as (typeof bottomIds)[number], overId as (typeof bottomIds)[number]))
          }
          renderItem={(id, ctx) => (
            <button type="button" ref={ctx.setActivatorNodeRef} {...ctx.handleProps} data-testid={`rail-probe-${id}`}>
              {id}
            </button>
          )}
        />
      );
    }

    await renderEl(h(RailPersistedHarness));
    const todoProbe = host.querySelector<HTMLElement>('[data-testid="rail-probe-todo"]')!;
    const rows = [...host.querySelectorAll<HTMLElement>("[data-sortable-id]")];
    rows.forEach((el, idx) => {
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, idx * 40, 48, 36));
    });
    await act(async () => {
      todoProbe.focus();
      todoProbe.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        todoProbe.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowDown", key: "ArrowDown", bubbles: true }));
      });
    }
    await act(async () => {
      todoProbe.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });

    const persisted = JSON.parse(localStorage.getItem("syn-ui:rail-nav-order")!);
    expect(persisted.slice(5)).toEqual(["capabilities", "memory", "ops", "todo"]);

    // Remount real Sidebar and verify DOM nav order keeps todo at the very last slot
    await renderEl(h("div"));
    await renderEl(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), onNewChat: vi.fn() }));
    const renderedRailOrder = [...host.querySelectorAll<HTMLButtonElement>("button[data-rail-nav-id]")].map((b) =>
      b.getAttribute("data-rail-nav-id"),
    );
    expect(renderedRailOrder).toEqual([...fixedIds, "capabilities", "memory", "ops", "todo"]);
  });

  it("Seam 2: Real feature AlertBanner defaults to dismissible without onDismiss, resets on content change, and respects dismissible={false}", async () => {
    const liveFeedMock = vi
      .fn()
      .mockRejectedValueOnce(new store.WorkbenchInputError("第一次通道超时"))
      .mockRejectedValueOnce(new store.WorkbenchInputError("第二次凭证失效"));
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayLiveFeed: liveFeedMock,
    } as never);

    await renderEl(h(LiveRoutingFeed, { nodeId: "n-seam" }));
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')).not.toBeNull());
    expect(host.textContent).toContain("第一次通道超时");

    const dismissBtn = host.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn!.click();
    });
    expect(host.querySelector('[role="status"]')).toBeNull();

    // Refresh triggers a new error message -> AlertBanner automatically resets and reappears
    const refreshBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("立即刷新"))!;
    await act(async () => {
      refreshBtn.click();
    });
    await vi.waitFor(() => expect(host.textContent).toContain("第二次凭证失效"));
    expect(host.querySelector('[data-testid="alert-banner-dismiss"]')).not.toBeNull();

    // Critical safety-lock AlertBanner with dismissible={false} hides dismiss button
    await renderEl(
      h(AlertBanner, { variant: "error", dismissible: false, "data-testid": "critical-lock" }, "高危阻断锁"),
    );
    expect(host.querySelector('[data-testid="critical-lock"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="alert-banner-dismiss"]')).toBeNull();
  });

  it("Seam 3: UsageCharts dynamically preserves opencode / devin / warp without 4-channel truncation", async () => {
    const data = {
      total: {
        totalTokens: 1000,
        cachedInputTokens: 0,
        uncachedInputTokens: 600,
        cacheCreationTokens: 0,
        outputTokens: 400,
        reasoningTokens: 0,
        cacheSavingsUsd: 0,
        estimatedUsd: 10,
        conversations: 5,
      },
      providers: [
        { provider: "codex", name: "Codex", estimatedUsd: 3, totalTokens: 300, conversations: 1, pct: 30 },
        { provider: "opencode", name: "OpenCode", estimatedUsd: 2.5, totalTokens: 250, conversations: 1, pct: 25 },
        { provider: "devin", name: "Devin", estimatedUsd: 2.5, totalTokens: 250, conversations: 1, pct: 25 },
        { provider: "warp", name: "Warp", estimatedUsd: 2, totalTokens: 200, conversations: 2, pct: 20 },
      ],
      series: [
        {
          key: "2026-12-12",
          label: "今天",
          totalUsd: 10,
          totalTokens: 1000,
          codexUsd: 3,
          codexTokens: 300,
          agyUsd: 0,
          agyTokens: 0,
          lennyUsd: 0,
          lennyTokens: 0,
          claudeUsd: 0,
          claudeTokens: 0,
          opencodeUsd: 2.5,
          opencodeTokens: 250,
          devinUsd: 2.5,
          devinTokens: 250,
          warpUsd: 2,
          warpTokens: 200,
        },
      ],
      byModel: [],
      byDate: [],
    } as unknown as P.UsageBlockData;

    const resolved = resolveUsageProviders(data.providers.map((p) => p.provider));
    expect(resolved).toEqual(expect.arrayContaining(["codex", "agy", "lenny", "claude", "opencode", "devin", "warp"]));
    const rows = sortedUsageRows(data, "usd");
    expect(rows.providers.map((p) => p.provider)).toEqual(expect.arrayContaining(["opencode", "devin", "warp"]));

    await renderEl(h(StackedUsageChart, { data: data.series, metric: "usd" }));
    const barRect = host.querySelector("svg rect")!;
    expect(barRect).not.toBeNull();
    await act(async () => {
      barRect.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tooltip = host.querySelector('[role="tooltip"]')!;
    expect(tooltip).not.toBeNull();
    expect(tooltip.textContent).toContain("OpenCode");
    expect(tooltip.textContent).toContain("Devin");
    expect(tooltip.textContent).toContain("Warp");
  });

  it("Seam 4: ModelSwitchboardView groups muse under Meta with zero Muse vendor split", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      revision: "rev-m1",
      models: [
        {
          id: "muse-v1",
          name: "Muse V1",
          vendor: "Muse",
          contextTokens: 128000,
          offers: [{ channel: "lenny", enabled: true }],
        },
        {
          id: "meta-llama/llama-3.3-70b",
          name: "Llama 3.3 70B",
          vendor: "Meta",
          contextTokens: 128000,
          offers: [{ channel: "lenny", enabled: true }],
        },
      ],
      agy: { strategy: "", accounts: [], nextPools: [], nextSummary: "" },
      codex: { strategy: "", accounts: [], nextPools: [], nextSummary: "" },
    } as unknown as P.GatewayRoutingResponse);
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, capId) => {
      if (capId === "gateway_apikey_providers_list") {
        return { ok: true, result: { providers: [], catalogUpdatedAt: at } } as never;
      }
      return { ok: true, result: { entries: {} } } as never;
    });

    await renderEl(h(ModelSwitchboardView, { nodeId: "n-seam" }));
    await vi.waitFor(() => expect(host.textContent).toContain("Muse V1"));

    const sidebar = host.querySelector('[data-testid="switchboard-vendor-sidebar"]')!;
    expect(sidebar.textContent).toContain("Meta");
    expect(sidebar.textContent).not.toContain("Muse");
  });

  it("Seam 5: GlobalRoutingDrawer displays backend nextPools verbatim without client re-ranking", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      revision: "rev-r1",
      agy: {
        strategy: "order",
        accounts: [
          {
            user: "low-first@example.com",
            name: "低余量首号",
            state: "ready",
            left: 12,
            today: 5,
            week: 20,
            bound: 1,
            first: true,
          },
          {
            user: "high-second@example.com",
            name: "高余量备号",
            state: "ready",
            left: 96,
            today: 0,
            week: 2,
            bound: 0,
          },
        ],
        nextPools: [
          {
            pool: "Gemini",
            user: "low-first@example.com",
            name: "低余量首号",
            why: "后端按顺位固定命中",
          },
        ],
        nextSummary: "低余量首号",
      },
      codex: { strategy: "", accounts: [], nextPools: [], nextSummary: "" },
      lenny: { sources: [] },
      models: [],
    } as unknown as P.GatewayRoutingResponse);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayStatus: vi.fn().mockResolvedValue({ magpie: { running: true }, channels: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
    } as never);

    await renderEl(h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "n-seam" }));
    await vi.waitFor(() => expect(host.textContent).toContain("低余量首号"));

    expect(host.textContent).toContain("后端按顺位固定命中");
    const agyNext = host.querySelector('[data-testid="global-next-pool-agy"]');
    expect(agyNext).toBeTruthy();
    expect(agyNext?.textContent).toContain("低余量首号");
    expect(agyNext?.textContent).toContain("后端按顺位固定命中");
    expect(agyNext?.textContent).not.toContain("高余量备号");
  });

  it("Seam 6: UsageAccountPoolSection wires AppleSortable grid and invokes onReorderOrder with reordered routing users", async () => {
    const onReorderOrder = vi.fn();
    const acc1 = {
      agent: "agy",
      email: "a1@example.com",
      alias: "一号",
      preferred: true,
      poolRemoved: false,
      canManage: true,
    } as never;
    const acc2 = {
      agent: "agy",
      email: "a2@example.com",
      alias: "二号",
      preferred: false,
      poolRemoved: false,
      canManage: true,
    } as never;
    const pool = {
      id: "agy",
      displayName: "AGY",
      isClaude: false,
      routingEngine: {
        strategy: "order",
        accounts: [
          { user: "a1@example.com", name: "一号", state: "ready", left: 80, today: 1, week: 2, bound: 0 },
          { user: "a2@example.com", name: "二号", state: "ready", left: 60, today: 1, week: 3, bound: 0 },
        ],
      },
      items: [
        {
          key: "agy:a1@example.com",
          agent: "agy",
          email: "a1@example.com",
          displayName: "一号",
          isDisabled: false,
          canManage: true,
          gatewayAccount: acc1,
          routingRow: { user: "a1@example.com", name: "一号", state: "ready", left: 80, today: 1, week: 2, bound: 0 },
        },
        {
          key: "agy:a2@example.com",
          agent: "agy",
          email: "a2@example.com",
          displayName: "二号",
          isDisabled: false,
          canManage: true,
          gatewayAccount: acc2,
          routingRow: { user: "a2@example.com", name: "二号", state: "ready", left: 60, today: 1, week: 3, bound: 0 },
        },
      ],
    } as never;

    await renderEl(
      h(UsageAccountPoolSection, {
        nodeId: "n-seam",
        pool,
        isOpen: true,
        isHighlighted: false,
        showDisabled: false,
        snapshotThreads: [],
        routingDisabled: false,
        arrangeDisabled: false,
        online: true,
        busy: false,
        locked: false,
        loginRunning: false,
        refreshingClaude: false,
        pendingOps: new Set<string>(),
        agentFor: () => "antigravity",
        quotaMessage: () => null,
        resolveItemHealth: () => ({ label: "就绪", dot: "bg-ok", issue: false, effectiveState: "ready" }),
        resolveRenewal: () => undefined,
        resolveTopThreads: () => [],
        onTogglePool: vi.fn(),
        onOpenLogin: vi.fn(),
        onRefreshQuota: vi.fn(),
        onRefreshClaude: vi.fn(),
        onOpenClaudeLogin: vi.fn(),
        onSetStrategy: vi.fn(),
        onSetFirst: vi.fn(),
        onMoveOrder: vi.fn(),
        onReorderOrder,
        onToggleLock: vi.fn(),
        onSetPreferred: vi.fn(),
        onTogglePoolMembership: vi.fn(),
        onRelogin: vi.fn(),
        onOpenResetCard: vi.fn(),
        onToggleMoreMenu: vi.fn(),
        onOpenThread: vi.fn(),
      }),
    );

    const grid = host.querySelector('[data-testid="account-pool-grid"]')!;
    expect(grid.className).toContain("grid-cols-1");
    const sortableItems = [...grid.querySelectorAll<HTMLElement>("[data-sortable-id]")];
    expect(sortableItems).toHaveLength(2);
    sortableItems.forEach((el, idx) => {
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(idx * 260, 0, 240, 140));
    });

    const grip1 = sortableItems[0].querySelector<HTMLElement>('[aria-roledescription="sortable"]')!;
    expect(grip1).toBeTruthy();
    await act(async () => {
      grip1.focus();
      grip1.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });
    await act(async () => {
      grip1.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", key: "ArrowRight", bubbles: true }));
    });
    await act(async () => {
      grip1.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }));
    });

    expect(onReorderOrder).toHaveBeenCalledWith("agy", ["a2@example.com", "a1@example.com"]);
  });
});
