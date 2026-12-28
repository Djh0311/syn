// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_BRAND_IDS } from "../src/shared/brandCatalog";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import * as P from "../src/shared/protocol";
import { QUOTA_SOURCE_PRIORITY } from "../src/renderer/store/quotaStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import * as store from "../src/renderer/store/workbenchStore";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { ACCOUNT_SOURCE_ORDER } from "../src/renderer/store/accountDisplay";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { GlobalRoutingDrawer } from "../src/renderer/features/usage/GlobalRoutingDrawer";
import { UnifiedAccountQuickBoard } from "../src/renderer/features/usage/UnifiedAccountQuickBoard";
import { UnifiedQuotaRibbon } from "../src/renderer/features/usage/UnifiedQuotaRibbon";
import { UsageOverviewPanel } from "../src/renderer/features/usage/UsageOverviewPanel";
import { USAGE_TABS, UsageView, normalizeUsageTab } from "../src/renderer/features/usage/UsageView";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-10T02:00:00.000Z";
const machine = { machineId: "m1", displayName: "Node Alpha", hostname: "node-alpha.example.test", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({
  epoch: "v033",
  seq: 1,
  machine,
  entries: [],
  projects: [{ projectId: "p1", machineId: "m1", name: "Sample Project", cwd: "/tmp/sample-proj", createdAt: nowIso, updatedAt: nowIso }],
  threads: [
    {
      threadId: "t-agy-1",
      projectId: "p1",
      entryId: "agy",
      modelId: "gemini-3-pro",
      title: "Routing diagram check",
      status: "running",
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      lastRouteAttribution: { source: "agy", account: "agy1@example.test", alias: "AGY Primary", why: "剩余最多" },
    },
  ],
  pendingApprovals: [],
  touchedFilesByThread: {},
});

function makeSource(id: string, name: string, pct: number): P.QuotaSource {
  return {
    id,
    name,
    kind: id === "claude" ? "claude" : "agent",
    health: "ok",
    remainingPct: pct,
    bottleneckPct: pct,
    pools: [{ id: "7 days", label: "7 天", remainingPct: pct, resetsAt: null }],
    summaryWindows: [{ id: "7 days", label: "7 天", leftPct: pct, resetExpired: false }],
    accounts: [{ id: `${id}-user@example.test`, label: `${id}-user@example.test`, available: true, state: "ready", windows: [] }],
    readAt: nowIso,
  };
}

function makeSummaryWithCarbon(): P.UsageSummaryResponse {
  return {
    machine,
    range: "7d",
    generatedAt: nowIso,
    pricingNote: "API 等值估算",
    overview: {
      totals: {
        totalTokens: 200_000,
        cachedInputTokens: 100_000,
        uncachedInputTokens: 50_000,
        cacheCreationTokens: 0,
        outputTokens: 50_000,
        reasoningTokens: 0,
        cacheSavingsUsd: 2.5,
        estimatedUsd: 12.0,
        conversations: 6,
      },
      providers: [],
      series: [],
      byModel: Array.from({ length: 10 }, (_, idx) => ({
        provider: "agy" as const,
        model: `model-${idx + 1}`,
        estimatedUsd: 1.2,
        totalTokens: 20_000,
        pct: 10,
      })),
      byDate: [{ label: "12/10", estimatedUsd: 12, totalTokens: 200_000, pct: 100 }],
    },
    projects: [],
    scanMeta: { partial: false, pendingFiles: 0, filesScanned: 2, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 3 },
    ledger: { totalTurns: 6, measuredTurns: 6, unknownTurns: 0, estimatedUsd: 12, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
    agyMetering: {
      rolling7d: { method: "direct-meter", estimate: 4.0, events: 2 },
      previousWeek: { method: "direct-meter", estimate: 2.0, events: 1 },
      byModel: { carbon: { method: "direct-meter", estimate: 3.2, events: 2, unknown: 0 } },
      byAccount: {},
      devices: [],
      warnings: [],
      unmeteredModels: [],
      note: "",
    },
  } as unknown as P.UsageSummaryResponse;
}

const routingFixture: P.GatewayRoutingResponse = {
  at: nowIso,
  machine,
  revision: "rev-33",
  canChange: true,
  canArrangeAccounts: true,
  claudeNote: "",
  routingLabels: { "": "智能", order: "按顺序", drain: "用完再换", rotate: "轮流" },
  affinityLabels: { "": "自动", session: "整个会话", turn: "一轮之内", off: "关闭" },
  agy: {
    strategy: "",
    accounts: [{ user: "agy1@example.test", name: "AGY Primary", pos: 0, first: true, state: "ready", left: 88, today: 3, week: 12, bound: 1, planLabel: "Ultra" }],
  },
  codex: {
    strategy: "order",
    accounts: [{ user: "codex1@example.test", name: "Codex Primary", pos: 0, first: true, state: "ready", left: 65, today: 1, week: 9, bound: 0, planLabel: "Pro" }],
  },
  lenny: {
    routing: "",
    affinity: "session",
    groups: 1,
    multi: 1,
    mixed: false,
    sources: [{ id: "devin", name: "Devin", revision: "rd1", enabled: true, remainingPct: 90, health: "ok", modelCount: 2 }],
  },
  models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6", vendor: "Anthropic", offers: [{ source: "devin", enabled: true }] }],
  mcpConnections: [],
};

const providersFixture: ApiKeyProviderPublic[] = [
  {
    providerId: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.example.test/v1",
    enabled: true,
    hasApiKey: true,
    keyHint: "sk-or-***",
    models: [
      { id: "anthropic/claude-opus-4-6", displayName: "Claude Opus 4.6", enabled: true, vendor: "Anthropic" },
      { id: "openai/gpt-5.4", displayName: "GPT-5.4", enabled: false, vendor: "OpenAI" },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  },
];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 180, 28));
  store.useWorkbench.setState({
    nodes: {
      n1: { config: { nodeId: "n1", label: "Node Alpha", baseUrl: "http://100.64.0.1:18940", token: "tok", isLocal: true }, status: "online", snapshot },
      n2: { config: { nodeId: "n2", label: "Node Beta", baseUrl: "http://100.64.0.2:18940", token: "tok", isLocal: false }, status: "online", snapshot },
    },
    activeLoginSessions: {},
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("v0.3.3 W-3 Usage / Pool / Routing / Switchboard refinement & persistence", () => {
  it("1. removes Carbon 4x KPI card and restores clean 4-column grid", async () => {
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue(makeSummaryWithCarbon());
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine, at: nowIso, sources: [makeSource("agy", "AGY", 85)] });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    await act(async () => root.render(h(UsageView)));
    await flush();

    const kpis = host.querySelector('[data-testid="usage-hero-kpis"]')!;
    expect(kpis).toBeTruthy();
    expect(kpis.className).toContain("lg:grid-cols-4");
    expect(kpis.className).not.toContain("lg:grid-cols-5");
    expect(host.querySelector('[data-testid="carbon-metering-panel"]')).toBeNull();
    expect(host.textContent).not.toContain("Carbon 4×");
  });

  it("2. unifies default vendor order on ribbon & compact quick-board and supports custom order/hidden/density/toolbarExtra", async () => {
    const expectedBrandOrder = ["agy", "devin", "codex", "cursor", "factory", "warp", "claude"];
    const expectedQuickBoardOrder = [...expectedBrandOrder, "opencode", "omp", "apikey", "pure-labor"];
    expect([...CANONICAL_BRAND_IDS]).toEqual(expectedBrandOrder);
    expect([...QUOTA_SOURCE_PRIORITY]).toEqual(expectedBrandOrder);
    expect([...ACCOUNT_SOURCE_ORDER]).toEqual(expectedBrandOrder);

    const unorderedSources = ["claude", "warp", "factory", "cursor", "codex", "devin", "agy"].map((id) =>
      makeSource(id, id.toUpperCase(), 70),
    );

    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(UnifiedQuotaRibbon, {
            sources: unorderedSources,
            activeChannel: "overview",
            stale: false,
            quotaErrors: [],
            busy: false,
            hasQuotaPayload: true,
            toolbarExtra: h("span", { "data-testid": "mock-customize-btn" }, "自定义排版"),
            onSelectChannel: vi.fn(),
          }),
          h(UnifiedAccountQuickBoard, {
            sources: unorderedSources,
            onSelectChannel: vi.fn(),
          }),
        ),
      ),
    );

    const ribbonIds = [...host.querySelectorAll('[data-testid="usage-slim-quota-item"]')].map((e) => e.getAttribute("data-source"));
    expect(ribbonIds).toEqual(expectedBrandOrder);
    const allRibbonVendorIds = [...host.querySelectorAll('[data-testid="unified-quota-ribbon"] [data-source]')].map((e) =>
      e.getAttribute("data-source"),
    );
    expect(allRibbonVendorIds).toHaveLength(11);
    expect(allRibbonVendorIds).toEqual(expectedQuickBoardOrder);
    expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')?.getAttribute("data-source")).toBe("pure-labor");
    expect(host.querySelector('[data-testid="ribbon-all-accounts"]')).toBeNull();
    expect(host.querySelector('[data-testid="mock-customize-btn"]')).toBeTruthy();
    expect(host.textContent).not.toContain("全部号池管理");

    const boardIds = [...host.querySelectorAll('[data-testid="quick-board-channel-row"]')].map((e) => e.getAttribute("data-channel"));
    expect(boardIds).toHaveLength(11);
    expect(boardIds).toEqual(expectedQuickBoardOrder);

    // Custom channelOrder + hiddenChannels + compact density + toolbarExtra on AccountManagerPanel
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "agy", email: "agy-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "devin", email: "devin-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "codex", email: "codex-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    await act(async () =>
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [{ id: "agy", name: "AGY" }],
          channelOrder: ["codex", "agy"],
          hiddenChannels: new Set(["devin"]),
          density: "compact",
          toolbarExtra: h("button", { type: "button", "data-testid": "pool-customize-slot" }, "排版"),
        }),
      ),
    );
    await flush();

    const poolOrder = [...host.querySelectorAll('[data-testid="account-group"]')].map((el) => el.getAttribute("data-source"));
    expect(poolOrder).toEqual(["codex", "agy"]);
    expect(host.querySelector('[data-testid="pool-customize-slot"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="account-pool-grid"]')?.className).toContain("grid-cols-3");
  });

  it("3. locks viewport scroll for models & global routing drawer while keeping overview scroll container", async () => {
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue(makeSummaryWithCarbon());
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine, at: nowIso, sources: [makeSource("agy", "AGY", 85)] });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: providersFixture }, idempotentReplay: false });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [{ agent: "agy", email: "a@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true }], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    // [旧预期: ["overview", "models"] → 新预期: ["overview", "models", "groups"] → 依据: v0.3.19 Q2=A/L3-01]
    expect(USAGE_TABS.map((t) => t.v)).toEqual(["overview", "models", "groups"]);
    expect(normalizeUsageTab("accounts")).toBe("overview");
    expect(normalizeUsageTab("quota")).toBe("overview");
    expect(normalizeUsageTab("quotas")).toBe("overview");
    expect(normalizeUsageTab("services")).toBe("overview");
    expect(normalizeUsageTab("up")).toBe("overview");
    expect(normalizeUsageTab("routing")).toBe("overview");
    expect(normalizeUsageTab("models")).toBe("models");

    await act(async () => root.render(h(UsageView)));
    await flush();

    // Overview uses PageShell inner scroll container and embeds AccountManagerPanel directly below
    expect(host.querySelector('[data-page-shell-body].overflow-y-auto')).toBeTruthy();
    expect(host.querySelector('[data-testid="account-manager"]')).toBeTruthy();

    // Global rules slide-over drawer opens on demand with its own internal scroll
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="usage-global-rules-btn"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-global-rules-drawer"].overflow-y-auto')).toBeTruthy();

    // Switch to 全部模型 -> locked PageShell body + pinned sidebar footer + independent scrollable lists
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "全部模型")!.click());
    await flush();
    expect(host.querySelector('[data-page-shell-body].overflow-clip')).toBeTruthy();
    const sidebar = host.querySelector('[data-testid="switchboard-vendor-sidebar"]')!;
    expect(sidebar.querySelector(".overflow-y-auto")).toBeTruthy();
    expect(sidebar.lastElementChild?.className).toContain("shrink-0");
    expect(host.querySelector('[data-testid="model-switchboard-view"] section .overflow-y-auto')).toBeTruthy();
  });

  it("4. persists UI operation states across remounts using syn-ui:* keys", async () => {
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue(makeSummaryWithCarbon());
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine, at: nowIso, sources: [makeSource("agy", "AGY", 85)] });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: providersFixture }, idempotentReplay: false });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "agy", email: "a@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "agy", email: "off@example.test", alias: null, preferred: false, poolRemoved: true, canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    // A) UsageOverviewPanel showAllRows & rankMode + GlobalRoutingDrawer LiveRoutingFeed entry filter
    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(UsageOverviewPanel, { summary: makeSummaryWithCarbon(), metric: "usd", onSelectProject: vi.fn(), onViewAllProjects: vi.fn() }),
          h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "n1" }),
        ),
      ),
    );
    await flush();

    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "按模型")!.click());
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("展开全部"))!.click());

    expect(localStorage.getItem("syn-ui:usage-overview-rank")).toBe("model");
    expect(localStorage.getItem("syn-ui:usage-overview-show-all")).toBe("true");

    // B) AccountManagerPanel collapsedPools & showDisabled persist across remount
    await act(async () => root.render(h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], hideEmbeddedRouting: true })));
    await flush();

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="toggle-accounts-agy"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="toggle-disabled-accounts"]')!.click());

    expect(JSON.parse(localStorage.getItem("syn-ui:accounts-collapsed-pools")!)).toEqual({ "n1:agy": true });
    expect(localStorage.getItem("syn-ui:accounts-show-disabled")).toBe("true");

    // Remount AccountManagerPanel and verify collapsed pool + showDisabled restore automatically
    await act(async () => root.render(h("div")));
    await act(async () => root.render(h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], hideEmbeddedRouting: true })));
    await flush();
    expect(host.querySelector('[data-testid="toggle-accounts-agy"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="toggle-disabled-accounts"]')?.getAttribute("aria-pressed")).toBe("true");

    // C) ModelSwitchboardView sourceFilter, statusFilter, activeVendor survive async mount without getting overwritten
    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-source-apikey:openrouter"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-vendor-Anthropic"]')!.click());
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "已开启")!.click());

    expect(localStorage.getItem("syn-ui:models-source-filter")).toBe("apikey:openrouter");
    expect(localStorage.getItem("syn-ui:models-active-vendor")).toBe("Anthropic");
    expect(localStorage.getItem("syn-ui:models-status-filter")).toBe("enabled");

    // Remount ModelSwitchboardView and ensure persisted filters stay intact after async load
    await act(async () => root.render(h("div")));
    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();
    expect(host.querySelector('[data-testid="switchboard-source-apikey:openrouter"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="switchboard-vendor-Anthropic"]')?.getAttribute("aria-current")).toBe("true");
    expect(host.querySelector('[data-testid="switchboard-panel-title"]')?.textContent).toBe("OpenRouter · Anthropic");
  });

  it("5. removes legacy LayoutCustomizePopover, purges hidden-channel config, and mounts Agent Upgrade trigger", async () => {
    localStorage.setItem(
      "syn-ui:layout-v1:channels",
      JSON.stringify({ version: 1, order: ["devin", "agy"], hidden: ["codex"] }),
    );
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue(makeSummaryWithCarbon());
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      machine,
      at: nowIso,
      sources: [makeSource("agy", "AGY", 85), makeSource("devin", "Devin", 72), makeSource("codex", "Codex", 64)],
    });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({
      result: {
        checkedAt: nowIso,
        busy: false,
        policy: { autoUpgradeEnabled: false, checkIntervalMinutes: 360, lockedIds: [], updatedAt: nowIso },
        items: [],
        history: [],
      },
      idempotentReplay: false,
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "agy", email: "agy-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "devin", email: "devin-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "codex", email: "codex-user@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);

    await act(async () => root.render(h(UsageView)));
    await flush();

    // Legacy layout customize button is gone and stale hidden-channel config no longer hides Codex
    expect(host.querySelector('[data-testid="usage-layout-customize"]')).toBeNull();
    expect(localStorage.getItem("syn-ui:layout-v1:channels")).toBeNull();
    expect(host.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')).toBeTruthy();
    expect([...host.querySelectorAll('[data-testid="account-group"]')].map((e) => e.getAttribute("data-source"))).toContain("codex");
    expect(host.querySelector('[data-testid="usage-overview-stage"]')?.getAttribute("data-density")).toBe("comfortable");

    // Agent Upgrade button replaces the old layout trigger
    const upgradeBtn = host.querySelector<HTMLButtonElement>('[data-testid="usage-agent-upgrade-trigger"]');
    expect(upgradeBtn).toBeTruthy();
    expect(upgradeBtn?.textContent).toContain("Agent 升级");
  });

  it("6. P2-1: ModelSwitchboardView persists search query across remounts and adds title to truncated vendor/model texts", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: providersFixture }, idempotentReplay: false });

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="switchboard-search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "Claude");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(localStorage.getItem("syn-ui:models-query")).toBe("Claude");
    expect(host.querySelector('[data-testid="switchboard-vendor-Anthropic"] .truncate')?.getAttribute("title")).toBe("Anthropic");

    await act(async () => root.render(h("div")));
    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();
    expect(host.querySelector<HTMLInputElement>('[data-testid="switchboard-search"]')?.value).toBe("Claude");
  });
});
