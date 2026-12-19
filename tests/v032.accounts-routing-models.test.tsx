// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { USAGE_TABS, UsageView, normalizeUsageTab } from "../src/renderer/features/usage/UsageView";
import { summarizeApiKeyProvidersByGroup } from "../src/renderer/features/usage/usageHelpers";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { GlobalRoutingDrawer } from "../src/renderer/features/usage/GlobalRoutingDrawer";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { viewHints } from "../src/renderer/widgets/AppShell/Sidebar";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-09T10:00:00.000Z";
const machine = { machineId: "m1", displayName: "主机 A", hostname: "host-a", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({
  epoch: "v032",
  seq: 1,
  machine,
  entries: [],
  projects: [{ projectId: "p1", machineId: "m1", name: "Syn 核心", cwd: "/tmp/syn", createdAt: nowIso, updatedAt: nowIso }],
  threads: [
    {
      threadId: "t1",
      projectId: "p1",
      entryId: "agy",
      modelId: "gemini-3-pro",
      title: "方案 C 落地",
      status: "running",
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      lastRouteAttribution: { source: "agy", account: "a@test.com", alias: "主力 Ultra", why: "剩余最多" },
    },
  ],
  pendingApprovals: [],
  touchedFilesByThread: {},
});

const routingFixture: P.GatewayRoutingResponse = {
  at: nowIso,
  machine,
  revision: "rev-10",
  canChange: true,
  canArrangeAccounts: true,
  claudeNote: "",
  routingLabels: { "": "智能", order: "按顺序", drain: "用完再换", rotate: "轮流" },
  affinityLabels: { "": "自动", session: "整个会话", turn: "一轮之内", off: "关闭" },
  agy: {
    strategy: "",
    accounts: [{ user: "a@test.com", name: "主力 Ultra", pos: 0, first: true, state: "ready", left: 82, today: 5, week: 22, bound: 1, planLabel: "Ultra" }],
  },
  codex: {
    strategy: "order",
    accounts: [{ user: "c@test.com", name: "Codex 主号", pos: 0, first: true, state: "ready", left: 68, today: 2, week: 14, bound: 0, planLabel: "Pro" }],
  },
  lenny: {
    routing: "",
    affinity: "session",
    groups: 1,
    multi: 1,
    mixed: false,
    sources: [
      { id: "cursor", name: "Cursor", revision: "rc1", enabled: true, remainingPct: 60, health: "ok", modelCount: 2 },
      { id: "factory", name: "Factory", revision: "rf1", enabled: true, remainingPct: 90, health: "ok", modelCount: 1 },
    ],
  },
  models: [
    { id: "claude-opus-4-6", name: "Claude Opus 4.6", vendor: "Anthropic", offers: [{ source: "cursor", enabled: true }, { source: "factory", enabled: false }] },
    { id: "gpt-5.4", name: "GPT-5.4", vendor: "OpenAI", offers: [{ source: "cursor", enabled: true }] },
  ],
  mcpConnections: [],
};

const quotaFixture: P.GatewayQuotasResponse = {
  at: nowIso,
  machine,
  sources: [
    {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "ok",
      remainingPct: 82,
      bottleneckPct: 82,
      pools: [{ id: "5h", label: "5 小时", remainingPct: 82, resetsAt: null }],
      accounts: [{ id: "a@test.com", label: "主力 Ultra", state: "ready", available: true, plan: "ultra", windows: [{ id: "5h", label: "5 小时", remainingPct: 82, resetsAt: null }] }],
    },
    {
      id: "codex",
      name: "Codex",
      kind: "agent",
      health: "ok",
      remainingPct: 68,
      bottleneckPct: 68,
      pools: [{ id: "5h", label: "5 小时", remainingPct: 68, resetsAt: null }],
      accounts: [{ id: "c@test.com", label: "Codex 主号", state: "ready", available: true, plan: "pro", windows: [{ id: "5h", label: "5 小时", remainingPct: 68, resetsAt: null }] }],
    },
  ],
} as unknown as P.GatewayQuotasResponse;

function makeProviders(): ApiKeyProviderPublic[] {
  return [
    {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      enabled: true,
      hasApiKey: true,
      keyHint: "sk-or...99",
      models: [
        { id: "anthropic/claude-opus-4-6", displayName: "Claude Opus 4.6", enabled: true, contextWindow: 200000 },
        { id: "openai/gpt-5.4", displayName: "GPT-5.4", enabled: true, contextWindow: 256000 },
        { id: "nousresearch/muse-ember-1.1:free", displayName: "Muse Ember 1.1 (Free)", enabled: true },
        { id: "deepseek/deepseek-r1", displayName: "DeepSeek R1", enabled: false },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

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
      n1: {
        config: { nodeId: "n1", label: "主机 A", baseUrl: "http://n1.test", token: "tok", isLocal: true },
        status: "online",
        snapshot,
      },
    },
    activeLoginSessions: {},
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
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

describe("v0.3.2 Option C Workbench + Standalone Routing & Model Switchboard", () => {
  it("1. exposes 2-tab Lovable IA (总览 / 全部模型), preserves legacy tab normalization, and switches vendor stages cleanly", async () => {
    expect(USAGE_TABS.map((t) => [t.v, t.l])).toEqual([
      ["overview", "总览"],
      ["models", "全部模型"],
    ]);
    expect(normalizeUsageTab("routing")).toBe("overview");
    expect(normalizeUsageTab("route")).toBe("overview");
    expect(normalizeUsageTab("models")).toBe("models");
    expect(normalizeUsageTab("accounts")).toBe("overview");
    expect(viewHints.usage).toBe("算力与账号、独立分流、模型开关");

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(quotaFixture);
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine,
      range: "7d",
      generatedAt: nowIso,
      pricingNote: "",
      overview: {
        totals: { totalTokens: 500_000, cachedInputTokens: 200_000, uncachedInputTokens: 200_000, cacheCreationTokens: 0, outputTokens: 100_000, reasoningTokens: 0, cacheSavingsUsd: 4.5, estimatedUsd: 18.2, conversations: 10 },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      scanMeta: { partial: false, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 5 },
      ledger: { totalTurns: 10, measuredTurns: 10, unknownTurns: 0, estimatedUsd: 18.2, recentTurns: [] },
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "antigravity", email: "a@test.com", alias: "主力 Ultra", preferred: true, poolRemoved: false, canManage: true },
          { agent: "codex", email: "c@test.com", alias: "Codex 主号", preferred: false, poolRemoved: false, canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);
    vi.spyOn(store, "invokeCapability").mockResolvedValue({ result: { providers: makeProviders() }, idempotentReplay: false });

    await act(async () => root.render(h(UsageView)));
    await flush();

    // Default Option C overview stage renders UnifiedQuotaRibbon + UnifiedAccountQuickBoard + UsageOverviewPanel
    expect(host.querySelector('[data-testid="unified-quota-ribbon"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="unified-account-quick-board"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="usage-slim-main"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="usage-slim-chart"]')).toBeTruthy();

    // Click AGY channel chip -> switches stage to focused AGY AccountManagerPanel + lightweight model grid
    const agyChip = host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="agy"]')!;
    await act(async () => agyChip.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-accounts-stage"]')).toBeTruthy();
    const groups = [...host.querySelectorAll('[data-testid="account-group"]')];
    expect(groups.map((g) => g.getAttribute("data-source"))).toEqual(["agy"]);
    expect(host.querySelector('[data-testid="upgrades-panel"]')).toBeNull();

    // Click OpenCode chip -> switches stage to OpenCode
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-opencode"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-opencode-stage"]')).toBeTruthy();

    // Click 纯 API Key chip -> switches stage to ApiKeyProvidersSection
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-apikey"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-apikey-stage"]')).toBeTruthy();

    // Click 总览 chip -> restores overview stage
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-overview"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-slim-main"]')).toBeTruthy();
  });

  it("2. GlobalRoutingDrawer + AccountManagerPanel render global rules, inline SVG bezier routing, micro-strategy pills, and lock controls", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    const setStrategy = vi.spyOn(store, "setRoutingStrategy").mockImplementation(async (_nid, req) => {
      if (req.engine === "agy" && req.routing !== undefined) {
        return { ...routingFixture, agy: { ...routingFixture.agy, strategy: req.routing } };
      }
      if (req.engine === "lenny" && req.affinity !== undefined) {
        return { ...routingFixture, lenny: { ...routingFixture.lenny, affinity: req.affinity } };
      }
      return routingFixture;
    });
    const lockAccount = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [{ agent: "antigravity", email: "a@test.com", alias: "主力 Ultra", preferred: true, poolRemoved: false, canManage: true }],
        error: null,
      }),
      gatewayAccountLock: lockAccount,
    } as never);

    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(AccountManagerPanel, {
            nodeId: "n1",
            sources: [{ id: "agy", name: "AGY" }],
            focusSource: "agy",
            hideEmbeddedRouting: true,
          }),
          h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "n1" }),
        ),
      ),
    );
    await flush();

    // GlobalRoutingDrawer renders global preferences + LiveRoutingFeed without PluginStatusCard or UpgradesPanel
    expect(host.querySelector('[data-testid="usage-global-rules-drawer"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="lenny-routing-card"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="live-routing-feed"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="plugin-status"]')).toBeNull();
    expect(host.querySelector('[data-testid="upgrades-panel"]')).toBeNull();

    // Account pool renders Lovable micro-strategy pills [均衡消耗 / 优先用满 / 固定主力]
    const pills = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="pool-micro-strategy-agy"] button')];
    expect(pills.map((c) => c.textContent)).toEqual(["均衡消耗", "优先用满", "固定主力"]);
    await act(async () => pills[2].click());
    await flush();
    expect(setStrategy).toHaveBeenCalledWith("n1", {
      engine: "agy",
      routing: "order",
      revision: "rev-10",
    });

    // Clicking per-card 分流 button opens inline SVG Bezier routing panel
    const routingBtn = host.querySelector<HTMLButtonElement>('[data-testid="account-routing-btn"]')!;
    expect(routingBtn).toBeTruthy();
    await act(async () => routingBtn.click());
    await flush();
    expect(host.querySelector('[data-testid="account-routing-svg"]')).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="account-routing-bezier"]').length).toBeGreaterThanOrEqual(1);
    expect(host.querySelector('[data-testid="account-routing-target-thread"]')?.textContent).toContain("方案 C 落地");

    // Clicking account lock button calls gatewayAccountLock
    const lockBtn = host.querySelector<HTMLButtonElement>('[data-testid="account-lock-btn"]')!;
    await act(async () => lockBtn.click());
    await flush();
    expect(lockAccount).toHaveBeenCalledWith({
      agent: "antigravity",
      email: "a@test.com",
      locked: true,
    });

    // Toggle global session stickiness switch in GlobalRoutingDrawer
    const stickyBtn = host.querySelector<HTMLButtonElement>('[data-testid="routing-session-sticky-toggle"]')!;
    expect(stickyBtn.getAttribute("aria-checked")).toBe("true");
    await act(async () => stickyBtn.click());
    await flush();
    expect(setStrategy).toHaveBeenCalledWith("n1", {
      engine: "lenny",
      affinity: "off",
      revision: "rev-10",
    });
  });

  it("3. ModelSwitchboardView Option A refined unifies Syn Gateway single master toggle and Pure API Key vendor catalog", async () => {
    let providers = makeProviders();
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    const updateGw = vi.spyOn(store, "updateGatewayModels").mockResolvedValue(routingFixture);
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap, input = {}) => {
      if (cap === "gateway_apikey_providers_list") {
        return { result: { providers }, idempotentReplay: false };
      }
      if (cap === "gateway_apikey_provider_upsert") {
        const p = input as { providerId: string; models?: ApiKeyProviderPublic["models"] };
        providers = providers.map((row) => (row.providerId === p.providerId ? { ...row, models: p.models ?? row.models } : row));
        return { result: { provider: providers.find((r) => r.providerId === p.providerId) }, idempotentReplay: false };
      }
      throw new Error(`Unexpected capability: ${cap}`);
    });

    await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "n1" })));
    await flush();

    // Option A Refined: zero per-channel Factory/Cursor/Devin pills, single master switch per model
    expect(host.querySelector('[data-testid="model-switchboard-view"]')).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="channel-pill"]').length).toBe(0);

    // Unified Syn Gateway master switch disables all offers at once
    const gwSwitch = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-gateway::claude-opus-4-6"]')!;
    expect(gwSwitch.getAttribute("aria-checked")).toBe("mixed");
    await act(async () => gwSwitch.click());
    await flush();
    expect(updateGw).toHaveBeenCalledWith("n1", {
      sources: [
        { source: "cursor", revision: "rc1", changes: [{ id: "claude-opus-4-6", enabled: false }] },
        { source: "factory", revision: "rf1", changes: [{ id: "claude-opus-4-6", enabled: false }] },
      ],
    });

    // Left upstream vendor sidebar includes Anthropic / OpenAI / DeepSeek and 限免推荐
    expect(host.querySelector('[data-testid="switchboard-vendor-Anthropic"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="switchboard-vendor-OpenAI"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="switchboard-vendor-DeepSeek"]')).toBeTruthy();

    // Filter to 限免推荐 -> shows Muse Ember 1.1 and hides GPT-5.4
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-vendor-promo"]')!.click());
    expect(host.textContent).toContain("Muse Ember 1.1");
    expect(host.textContent).not.toContain("GPT-5.4");

    // Select OpenAI vendor and toggle GPT-5.4 off
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="switchboard-vendor-OpenAI"]')!.click());
    const gptSwitch = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-apikey:openrouter::openai/gpt-5.4"]')!;
    await act(async () => gptSwitch.click());
    await flush();
    expect(invokeSpy).toHaveBeenCalledWith(
      "n1",
      "gateway_apikey_provider_upsert",
      expect.objectContaining({
        providerId: "openrouter",
        models: expect.arrayContaining([expect.objectContaining({ id: "openai/gpt-5.4", enabled: false })]),
      }),
    );
  });

  it("4. GlobalRoutingDrawer & AccountManagerPanel omit duplicate UpgradesPanel", async () => {
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], hideEmbeddedRouting: true }),
          h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "n1" }),
        ),
      ),
    );
    await flush();
    expect(host.querySelector('[data-testid="usage-global-rules-drawer"]')).toBeTruthy();
    expect(host.textContent).not.toContain("版本升级");
    expect(host.querySelector('[data-testid="upgrades-panel"]')).toBeNull();
  });

  it("5. CommandPalette provides direct jumps to 用量总览, 跨渠道全局规则, 全部模型, 设备 → 版本升级, and 知识 → 晨报", async () => {
    const close = vi.fn();
    const openUsageTab = vi.fn();
    const openOpsUpgrades = vi.fn();
    const openMorningReport = vi.fn();

    await act(async () =>
      root.render(
        h(CommandPalette, {
          close,
          openThread: vi.fn(),
          newChat: vi.fn(),
          setView: vi.fn(),
          openUsageTab,
          openOpsUpgrades,
          openMorningReport,
        }),
      ),
    );

    const findOpt = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) =>
        b.textContent?.includes(label),
      );

    expect(findOpt("用量总览")).toBeTruthy();
    expect(findOpt("跨渠道全局规则")).toBeTruthy();
    expect(findOpt("全部模型")).toBeTruthy();
    expect(findOpt("设备 → 版本升级")).toBeTruthy();
    expect(findOpt("知识 → 晨报")).toBeTruthy();

    await act(async () => findOpt("跨渠道全局规则")!.click());
    expect(openUsageTab).toHaveBeenCalledWith("routing");

    await act(async () => findOpt("全部模型")!.click());
    expect(openUsageTab).toHaveBeenCalledWith("models");

    await act(async () => findOpt("设备 → 版本升级")!.click());
    expect(openOpsUpgrades).toHaveBeenCalledTimes(1);

    await act(async () => findOpt("知识 → 晨报")!.click());
    expect(openMorningReport).toHaveBeenCalledTimes(1);
  });

  it("6. separates standard API Key vs pure-labor stages in UsageView/UsageVendorStage, tracks per-group ribbon counts without 0/0 on error, and wires switchboard-open-pure-labor", async () => {
    const mixedProviders: ApiKeyProviderPublic[] = [
      {
        providerId: "openrouter",
        displayName: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        enabled: true,
        hasApiKey: true,
        keyHint: "sk-or...99",
        keyCount: 1,
        activeKeyCount: 1,
        models: [{ id: "openai/gpt-5.4", displayName: "GPT-5.4", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        providerId: "deepseek-off",
        displayName: "DeepSeek Off",
        baseUrl: "https://api.deepseek.com/v1",
        enabled: false,
        hasApiKey: false,
        group: "standard",
        models: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        providerId: "jarvis",
        displayName: "Jarvis 公益站",
        baseUrl: "https://jarvis.example.test/v1",
        enabled: true,
        hasApiKey: true,
        group: "pure_labor",
        autoRotate: true,
        urgencyTier: "24h_trial",
        keyHint: "sk-jv...11",
        keyCount: 2,
        activeKeyCount: 2,
        models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        providerId: "openminds",
        displayName: "OpenMinds",
        baseUrl: "https://openminds.example.test/v1",
        enabled: true,
        hasApiKey: true,
        group: "pure_labor",
        autoRotate: true,
        keyHint: "sk-om...22",
        keyCount: 1,
        activeKeyCount: 1,
        models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        providerId: "flushapi",
        displayName: "FlushAPI (Disabled)",
        baseUrl: "https://flush.example.test/v1",
        enabled: false,
        hasApiKey: false,
        group: "pure_labor",
        models: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(quotaFixture);
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine,
      range: "7d",
      generatedAt: nowIso,
      pricingNote: "",
      overview: {
        totals: { totalTokens: 100_000, cachedInputTokens: 0, uncachedInputTokens: 80_000, cacheCreationTokens: 0, outputTokens: 20_000, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 3.1, conversations: 2 },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      scanMeta: { partial: false, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 3 },
      ledger: { totalTurns: 2, measuredTurns: 2, unknownTurns: 0, estimatedUsd: 3.1, recentTurns: [] },
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [{ agent: "antigravity", email: "a@test.com", alias: "主力 Ultra", preferred: true, poolRemoved: false, canManage: true }],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);
    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap) => {
      if (cap === "gateway_apikey_providers_list") {
        return { result: { providers: mixedProviders }, idempotentReplay: false };
      }
      return { result: {}, idempotentReplay: false };
    });

    await act(async () => root.render(h(UsageView)));
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')?.textContent).toContain("2/3 可用");
    });

    const apiKeyChip = host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-apikey"]')!;
    const pureLaborChip = host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-pure-labor"]')!;
    expect(pureLaborChip.getAttribute("data-source")).toBe("pure-labor");
    expect(pureLaborChip.textContent).toContain("2/3 可用");
    expect(pureLaborChip.innerHTML).toMatch(/warn|amber|orange/i);

    // ribbon-chip-apikey counts ONLY standard providers (1 usable / 2 total), never mixing pure_labor (3/5)
    expect(apiKeyChip.textContent).toMatch(/1\s*(?:\/\s*2\s*)?可用/);
    expect(apiKeyChip.textContent).not.toContain("3/5");
    expect(apiKeyChip.textContent).not.toContain("3 可用");

    // Quick board has 11 channel rows including data-channel="pure-labor"
    const quickBoardRows = [...host.querySelectorAll('[data-testid="quick-board-channel-row"]')];
    expect(quickBoardRows).toHaveLength(11);
    expect(quickBoardRows.find((r) => r.getAttribute("data-channel") === "pure-labor")).toBeTruthy();

    // Clicking ribbon-chip-apikey -> usage-apikey-stage (standard only, NO VendorLightweightModelGrid)
    await act(async () => apiKeyChip.click());
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-apikey-stage"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeTruthy();
    });
    expect(host.querySelector('[data-testid="usage-pure-labor-stage"]')).toBeNull();
    expect(host.querySelector('[data-testid="apikey-provider-card-jarvis"]')).toBeNull();
    expect(host.querySelector('[data-testid="vendor-lightweight-model-grid"]')).toBeNull();

    // Clicking ribbon-chip-pure-labor -> usage-pure-labor-stage (pure_labor only, NO VendorLightweightModelGrid)
    await act(async () => pureLaborChip.click());
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-pure-labor-stage"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="apikey-provider-card-jarvis"]')).toBeTruthy();
    });
    expect(host.querySelector('[data-testid="usage-apikey-stage"]')).toBeNull();
    expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeNull();
    expect(host.querySelector('[data-testid="vendor-lightweight-model-grid"]')).toBeNull();

    // Switch to 全部模型 tab -> switchboard-open-pure-labor jumps straight back to usage-pure-labor-stage
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "全部模型")!.click());
    await flush();
    const openPureLaborBtn = host.querySelector<HTMLButtonElement>('[data-testid="switchboard-open-pure-labor"]')!;
    expect(openPureLaborBtn).toBeTruthy();
    await act(async () => openPureLaborBtn.click());
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-pure-labor-stage"]')).toBeTruthy();
    });

    // When provider list fetch fails, ribbon-chip-pure-labor & ribbon-chip-apikey MUST NOT lie "0/0"
    invokeSpy.mockImplementation(async (_nid, cap) => {
      if (cap === "gateway_apikey_providers_list") {
        throw new Error("gateway provider list offline");
      }
      return { result: {}, idempotentReplay: false };
    });
    await act(async () => root.render(h("div")));
    localStorage.clear();
    clearResourceStore();
    await act(async () => root.render(h(UsageView)));
    await flush();

    const failedPureLaborChip = host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-pure-labor"]')!;
    const failedApiKeyChip = host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-apikey"]')!;
    expect(failedPureLaborChip).toBeTruthy();
    expect(failedPureLaborChip.textContent).not.toContain("0/0");
    expect(failedApiKeyChip.textContent).not.toContain("0/0");
  });

  it("7. summarizes API Key usability accurately (all-disabled models, 0 active keys, requiresApiKey:false) and syncs ribbon counts on manual refresh & gateway offline", async () => {
    // 1. Unit assertions on summarizeApiKeyProvidersByGroup
    type ProviderWithReqKey = ApiKeyProviderPublic & { requiresApiKey?: boolean };
    const summary = summarizeApiKeyProvidersByGroup([
      // ① All models disabled -> NOT usable
      {
        providerId: "std-all-models-off",
        displayName: "All Models Off (Std)",
        baseUrl: "https://std-off.example.test/v1",
        enabled: true,
        hasApiKey: true,
        activeKeyCount: 1,
        keyCount: 1,
        group: "standard",
        models: [
          { id: "m1", enabled: false },
          { id: "m2", enabled: false },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        providerId: "pl-all-models-off",
        displayName: "All Models Off (Pure Labor)",
        baseUrl: "https://pl-off.example.test/v1",
        enabled: true,
        hasApiKey: true,
        activeKeyCount: 1,
        keyCount: 1,
        group: "pure_labor",
        models: [{ id: "m1", enabled: false }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      // ② activeKeyCount: 0 (all keys disabled) on standard -> NOT usable
      {
        providerId: "std-zero-keys",
        displayName: "Zero Active Keys",
        baseUrl: "https://zero-key.example.test/v1",
        enabled: true,
        hasApiKey: true,
        keyCount: 2,
        activeKeyCount: 0,
        group: "standard",
        models: [{ id: "openai/gpt-5.4", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      // ③ requiresApiKey: false enabled without API key -> IS usable
      {
        providerId: "local-ollama",
        displayName: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        enabled: true,
        hasApiKey: false,
        requiresApiKey: false,
        group: "standard",
        models: [{ id: "llama3", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      } as ProviderWithReqKey,
      // Control: valid pure_labor provider -> IS usable
      {
        providerId: "pl-valid",
        displayName: "Valid Pure Labor",
        baseUrl: "https://pl-ok.example.test/v1",
        enabled: true,
        hasApiKey: true,
        keyCount: 1,
        activeKeyCount: 1,
        group: "pure_labor",
        models: [{ id: "gpt-6.1-sol", enabled: true }],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    expect(summary.standard).toEqual({ usable: 1, total: 3 });
    expect(summary.pure_labor).toEqual({ usable: 1, total: 2 });

    // 2. End-to-end UsageView: 1/1 -> manual refresh returns 2/2 -> manual refresh returns unavailable:true clears stale count & shows offline notice
    const providerOne: ApiKeyProviderPublic = {
      providerId: "jarvis",
      displayName: "Jarvis 公益站",
      baseUrl: "https://jarvis.example.test/v1",
      enabled: true,
      hasApiKey: true,
      keyCount: 1,
      activeKeyCount: 1,
      group: "pure_labor",
      autoRotate: true,
      models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", enabled: true }],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const providerTwo: ApiKeyProviderPublic = {
      providerId: "openminds",
      displayName: "OpenMinds",
      baseUrl: "https://openminds.example.test/v1",
      enabled: true,
      hasApiKey: true,
      keyCount: 1,
      activeKeyCount: 1,
      group: "pure_labor",
      autoRotate: true,
      models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", enabled: true }],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    let listResponse: { providers: ApiKeyProviderPublic[]; unavailable?: boolean } = {
      providers: [providerOne],
    };

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue(quotaFixture);
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingFixture);
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine,
      range: "7d",
      generatedAt: nowIso,
      pricingNote: "",
      overview: {
        totals: { totalTokens: 10_000, cachedInputTokens: 0, uncachedInputTokens: 8_000, cacheCreationTokens: 0, outputTokens: 2_000, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0.4, conversations: 1 },
        providers: [],
        series: [],
        byModel: [],
        byDate: [],
      },
      projects: [],
      scanMeta: { partial: false, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 2 },
      ledger: { totalTurns: 1, measuredTurns: 1, unknownTurns: 0, estimatedUsd: 0.4, recentTurns: [] },
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap) => {
      if (cap === "gateway_apikey_providers_list") {
        return { result: listResponse, idempotentReplay: false };
      }
      return { result: {}, idempotentReplay: false };
    });

    await act(async () => root.render(h(UsageView)));
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')?.textContent).toContain("1/1 可用");
    });

    // Open pure-labor detail panel
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-pure-labor"]')!.click());
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="usage-pure-labor-stage"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="apikey-provider-card-jarvis"]')).toBeTruthy();
    });

    // Manual refresh returning 2 providers -> top ribbon chip immediately syncs to "2/2 可用"
    listResponse = { providers: [providerOne, providerTwo] };
    const refreshBtn = () =>
      host.querySelector<HTMLButtonElement>('[data-testid="apikey-providers-section"] button[title="刷新渠道列表"]')!;
    await act(async () => refreshBtn().click());
    await flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="apikey-provider-card-openminds"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="ribbon-chip-pure-labor"]')?.textContent).toContain("2/2 可用");
    });

    // Manual refresh returning { unavailable: true, providers: [] } (gateway offline):
    // top chip clears stale "2/2" and does NOT lie "0/0"; detail panel shows offline notice instead of "暂未配置"
    listResponse = { unavailable: true, providers: [] };
    await act(async () => refreshBtn().click());
    await flush();
    await vi.waitFor(() => {
      const chipText = host.querySelector('[data-testid="ribbon-chip-pure-labor"]')?.textContent ?? "";
      expect(chipText).not.toContain("2/2");
      expect(chipText).not.toContain("0/0");
      expect(host.querySelector('[data-testid="apikey-load-error"]')).toBeTruthy();
    });
    const detailSectionText = host.querySelector('[data-testid="apikey-providers-section"]')?.textContent ?? "";
    expect(detailSectionText).not.toContain("暂未配置");
  });
});
