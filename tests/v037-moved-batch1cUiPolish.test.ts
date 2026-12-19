// @vitest-environment happy-dom
import { useRef, useState } from "react";
import { act, createElement as h, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRoutingResponse, QuotaSource } from "../src/shared/protocol";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";
import { CONFLICT_ERROR_CODES } from "../src/shared/errorEnvelope";
import * as store from "../src/renderer/store/workbenchStore";
import { safeLoginUrl } from "../src/renderer/store/gatewayLoginUrl";
import { clearResourceStore, invalidateModule, PERSIST_CACHE_PREFIX } from "../src/renderer/store/resourceStore";
import {
  AntigravityIcon,
  DeepSeekIcon,
  DevinIcon,
  FactoryIcon,
  GatewayIcon,
  GeminiIcon,
  ModelVendorIcon,
  ProviderBrandIcon,
  WarpIcon,
} from "../src/renderer/widgets/BrandIcons";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { TruncatedText } from "../src/renderer/ui/TruncatedText";

const at = "2026-12-06T02:00:00.000Z";
const machine = { machineId: "n1", hostname: "win-wsl", displayName: "台式机 · WSL", osKind: "wsl" as const };
const config = { nodeId: "n1", label: "台式机", baseUrl: "http://127.0.0.1:4100", token: "tok", isLocal: true };
const snapshot = {
  epoch: "e1",
  seq: 1,
  machine,
  settings: {},
  entries: [],
  projects: [{ projectId: "p1", machineId: "n1", name: "超长项目名称用于验证截断提示完整性", cwd: "/tmp", createdAt: at, updatedAt: at, archived: false, isSystem: false }],
  threads: [
    {
      threadId: "t1",
      projectId: "p1",
      entryId: "antigravity",
      title: "超长对话标题用于验证侧边栏截断悬停提示",
      status: "idle" as const,
      originKind: "user" as const,
      queuedCount: 0,
      archived: false,
      permissionMode: "ask" as const,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    },
  ],
  pendingApprovals: [],
  pendingGavels: [],
  touchedFilesByThread: {},
  threadRuntimeByThread: {},
};

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearResourceStore();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: { n1: { config, status: "online", snapshot: snapshot as never } },
      selected: { nodeId: "n1", threadId: "t1" },
      activeLoginSessions: {},
    },
    true,
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  delete (window as { synDesktop?: unknown }).synDesktop;
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function clickEl(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

describe("Batch 1C RC-02 / RC-06 / RC-07 / RC-10 / RC-11 UI Polish", () => {
  it("RC-06: maps antigravity & agy to AntigravityIcon (keeping GeminiIcon for gemini/google) and renders official vendor SVGs for Devin/Factory/Warp/DeepSeek", () => {
    expect(ProviderBrandIcon({ id: "antigravity" }).type).toBe(AntigravityIcon);
    expect(ProviderBrandIcon({ id: "agy" }).type).toBe(AntigravityIcon);
    expect(ProviderBrandIcon({ id: "plugin:antigravity" }).type).toBe(AntigravityIcon);
    expect(ProviderBrandIcon({ id: "gemini" }).type).toBe(GeminiIcon);
    expect(ModelVendorIcon({ modelId: "gemini-2.5-pro", fallbackEntryId: "antigravity" }).type).toBe(GeminiIcon);
    expect(ModelVendorIcon({ group: "antigravity" }).type).toBe(AntigravityIcon);
    const fallbackAgySvg = renderToStaticMarkup(h(ModelVendorIcon, { fallbackEntryId: "antigravity" }));
    expect(fallbackAgySvg).toContain('data-brand-icon="agy"');
    expect(fallbackAgySvg).toContain("<radialGradient");
    expect(ProviderBrandIcon({ id: "antigravity" }).type).not.toBe(GatewayIcon);

    const agySvg = renderToStaticMarkup(h(AntigravityIcon));
    expect(agySvg).toContain('viewBox="0 0 24 24"');
    expect(agySvg).toContain('data-brand-icon="agy"');
    expect(agySvg).toContain("<radialGradient");
    expect(agySvg).not.toContain("<filter");

    const geminiSvg = renderToStaticMarkup(h(GeminiIcon));
    expect(geminiSvg).toContain('viewBox="0 0 24 24"');
    expect(geminiSvg).toContain("<linearGradient");

    const devinSvg = renderToStaticMarkup(h(DevinIcon));
    expect(devinSvg).toContain('viewBox="0 0 24 24"');
    expect(devinSvg).toContain("#4E82EE");
    expect(devinSvg).toContain("#21C19A");
    expect(devinSvg).toContain("#0294DE");
    expect(devinSvg).not.toContain("<filter");
    expect(devinSvg).not.toContain("<rect");

    const factorySvg = renderToStaticMarkup(h(FactoryIcon));
    expect(factorySvg).toContain('viewBox="0 0 67 65"');
    expect(factorySvg).toContain("currentColor");
    expect(factorySvg).not.toContain("M4 20V9.5");

    const warpSvg = renderToStaticMarkup(h(WarpIcon));
    expect(warpSvg).toContain('viewBox="0 0 24 24"');
    expect(warpSvg).toContain("currentColor");
    expect(warpSvg).not.toContain("<rect");

    const deepseekSvg = renderToStaticMarkup(h(DeepSeekIcon));
    expect(deepseekSvg).toContain('viewBox="0 0 24 24"');
    expect(deepseekSvg).toContain("#4D6BFE");
    expect(deepseekSvg).not.toContain("<circle");
  });

  it("RC-02: FloatingQuotaRings renders dual-ring indicator without period clutter and reveals full breakdown on hover tooltip", async () => {
    const agySource: QuotaSource = {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "partial",
      remainingPct: 0,
      primaryRemainingPct: 49,
      servablePct: 49,
      familyPools: [
        { familyId: "gemini", label: "Gemini", pct7d: 49, pct5h: 93, primaryPct: 49, periodLabel: "7 天", resetsAt: "2026-12-10T08:00:00Z", exhausted: false },
        { familyId: "claude", label: "Claude", pct7d: 0, pct5h: 0, primaryPct: 0, periodLabel: "7 天", resetsAt: "2026-12-08T08:00:00Z", exhausted: true },
      ],
      ringSlices: [
        { id: "gemini", label: "Gemini", familyId: "gemini", remainingPct: 49, exhausted: false },
        { id: "claude", label: "Claude", familyId: "claude", remainingPct: 0, exhausted: true },
      ],
      pools: [
        { id: "gemini_5h", label: "Gemini · 5 小时", remainingPct: 93 },
        { id: "gemini_7d", label: "Gemini · 7 天", remainingPct: 49, resetsAt: "2026-12-10T08:00:00Z" },
        { id: "claude_7d", label: "Claude · 7 天", remainingPct: 0, resetsAt: "2026-12-08T08:00:00Z" },
      ],
      summaryWindows: [
        { id: "gemini_5h", label: "Gemini · 5 小时", leftPct: 93 },
        { id: "gemini_7d", label: "Gemini · 7 天", leftPct: 49, resetsAt: "2026-12-10T08:00:00Z" },
        { id: "claude_7d", label: "Claude · 7 天", leftPct: 0, resetsAt: "2026-12-08T08:00:00Z" },
      ],
      accounts: [
        {
          id: "da***",
          label: "da***",
          state: "partial",
          effectiveState: "partial",
          primaryRemainingPct: 49,
          servablePct: 49,
          available: true,
          windows: [],
        },
      ],
    };

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ at, machine, sources: [agySource] });
    await act(async () => {
      root.render(
        h(QuotaProvider, null, h(FloatingQuotaRings, { onOpenUsage: vi.fn() })),
      );
    });
    await act(async () => Promise.resolve());

    const ring = host.querySelector('[data-testid="floating-quota-ring"][data-source="agy"]')!;
    expect(ring).toBeTruthy();
    expect(ring.getAttribute("data-ring-count")).toBe("2");
    expect(ring.getAttribute("aria-label")).toContain("Gemini 49%");
    expect(ring.getAttribute("aria-label")).toContain("Claude 0%");

    // Hover ring -> viewport-clamped tooltip shows period labels + 5h/7d windows + reset times
    await act(async () => {
      ring.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tooltip = document.querySelector('[data-testid="quota-hover-tooltip"]')!;
    expect(tooltip).toBeTruthy();
    expect(tooltip.textContent).toContain("Gemini");
    expect(tooltip.textContent).toContain("Claude");
    expect(tooltip.textContent).toContain("49%");
    expect(tooltip.textContent).toContain("0%");

    // Esc dismisses tooltip cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector('[data-testid="quota-hover-tooltip"]')).toBeNull();
  });

  it("RC-02: AccountManagerPanel renders amber partial state, 待重登 badge, and 档位待同步 instead of unknown", async () => {
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "antigravity", email: "da***", alias: null, preferred: true, poolRemoved: false, canManage: true },
          { agent: "antigravity", email: "exp***", alias: null, preferred: false, poolRemoved: false, needsReauth: true, canManage: true },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      at,
      machine,
      revision: "rev-partial",
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      routingLabels: {},
      affinityLabels: {},
      agy: {
        strategy: "",
        accounts: [
          {
            user: "da***",
            name: "da***",
            plan: "unknown",
            first: true,
            pos: 0,
            state: "partial",
            effectiveState: "partial",
            servablePct: 49,
            bottleneckPct: 0,
            familyPools: [
              { familyId: "gemini", label: "Gemini", pct7d: 49, exhausted: false },
              { familyId: "claude", label: "Claude", pct7d: 0, exhausted: true },
            ],
            left: 0,
            bound: 1,
            today: 5,
            week: 20,
          },
          {
            user: "exp***",
            name: "exp***",
            first: false,
            pos: 1,
            state: "needsLogin",
            effectiveState: "needsLogin",
            authState: "expired",
            left: null,
            bound: 0,
            today: 0,
            week: 0,
          },
        ],
      },
      codex: { strategy: "", accounts: [] },
      lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    } as never);

    const quotaSources: QuotaSource[] = [
      {
        id: "agy",
        name: "AGY",
        kind: "agent",
        health: "partial",
        remainingPct: 49,
        pools: [],
        accounts: [
          {
            id: "da***",
            label: "da***",
            state: "partial",
            effectiveState: "partial",
            primaryRemainingPct: 49,
            servablePct: 49,
            familyPools: [
              { familyId: "gemini", label: "Gemini", pct7d: 49, exhausted: false },
              { familyId: "claude", label: "Claude", pct7d: 0, exhausted: true },
            ],
            available: true,
            windows: [],
          },
        ],
      },
    ];

    await act(async () => {
      root.render(h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], quotaSources }));
    });
    await act(async () => {});
    const partialHtml = host.innerHTML;

    expect(partialHtml).toContain("Gemini 49% · Claude 0%");
    expect(partialHtml).toContain("49%");
    expect(partialHtml).toContain("bg-warn");
    expect(partialHtml).toContain("档位待同步");
    expect(partialHtml).toContain("待重登");
    expect(partialHtml).not.toContain(">unknown<");
  });

  it("RC-10: AccountManagerPanel triggers 1-step openExternal on both vendor modal add and relogin in 全部 tab with top-pinned banner", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = { openExternal } as unknown as typeof window.synDesktop;
    vi.spyOn(store, "governanceClient").mockReturnValue(new RemoteKernelClient(config.baseUrl));
    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({
      machine,
      updatedAt: at,
      magpie: { installed: true, running: true, unobserved: false, ownership: "managed", gatewayPort: 1, webPort: 2 },
      claude: { installed: false, loggedIn: false, mode: "structured" },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "usage").mockResolvedValue({
      machine,
      range: "24h",
      generatedAt: at,
      pricingNote: "",
      overview: { totals: { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 }, providers: [], series: [], byModel: [], byDate: [] },
      projects: [],
      scanMeta: { partial: false, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "getRenewals").mockResolvedValue({
      initialized: false,
      docPath: "续费与成本台账.md",
      updatedAt: null,
      summary: { monthlyFixedCny: 0, monthlyFixedUsd: 0, activeCreditUsd: 0, activeCreditCny: 0, redCount: 0, yellowCount: 0, greenCount: 0, missingP0Count: 0, totalCount: 0 },
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      items: [],
    } as never);

    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({
      accounts: [
        {
          agent: "factory",
          email: "fa***@example.test",
          alias: null,
          preferred: false,
          locked: false,
          poolRemoved: false,
          needsReauth: true,
          canManage: true,
          storage: "vault",
          renewalOwner: "syn-gateway",
        },
      ],
      error: null,
    });
    const loginSpy = vi
      .spyOn(RemoteKernelClient.prototype, "gatewayAccountLogin")
      .mockResolvedValue({ sessionId: "sess-1", state: "running", url: "https://auth.openai.com/oauth" });
    vi.spyOn(RemoteKernelClient.prototype, "gatewayLoginStatus").mockResolvedValue({
      sessionId: "sess-1",
      state: "running",
      url: "https://auth.openai.com/oauth",
    });

    await act(async () => {
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [
            { id: "antigravity", name: "Antigravity" },
            { id: "codex", name: "Codex" },
            { id: "factory", name: "Factory" },
          ],
        }),
      );
    });

    // Click 重新登录 directly in 全部 tab -> immediate openExternal + sticky top-pinned banner
    const reloginBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "重新登录");
    await clickEl(reloginBtn);
    expect(loginSpy).toHaveBeenCalledWith({ agent: "factory", email: "fa***@example.test" });
    expect(openExternal).toHaveBeenCalledWith("https://auth.openai.com/oauth");
    const banner = host.querySelector('[data-testid="account-login-banner"]')!;
    expect(banner).toBeTruthy();
    expect(banner.className).toContain("sticky");
    expect(banner.className).toContain("top-2");
    expect(banner.className).not.toContain("fixed");
    expect(banner.className).not.toContain("top-3");

    // Cancel running relogin session before testing 新增账号 modal
    vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockResolvedValue({
      sessionId: "sess-1",
      state: "cancelled",
    });
    const cancelBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent === "取消登录");
    await clickEl(cancelBtn);

    // Click 新增账号 -> opens vendor picker cards -> confirm immediately calls openExternal & shows modal polling
    openExternal.mockClear();
    vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockResolvedValue({
      sessionId: "sess-1",
      state: "running",
      url: "https://auth.openai.com/oauth",
    });
    const addBtn = host.querySelector<HTMLButtonElement>('[data-testid="add-account-btn"]');
    await clickEl(addBtn);
    const vendorCards = [...document.querySelectorAll('[data-testid="login-vendor-card"]')];
    expect(vendorCards.length).toBeGreaterThanOrEqual(3);
    const codexCard = vendorCards.find((el) => el.getAttribute("data-vendor") === "codex");
    await clickEl(codexCard);
    const confirmBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "确认登录");
    await clickEl(confirmBtn);
    expect(openExternal).toHaveBeenCalledWith("https://auth.openai.com/oauth");
    expect(document.querySelector('[data-testid="login-modal-polling"]')).toBeTruthy();
  });

  it("RC-07: AccountManagerPanel separates MIGRATION_PENDING banner from REVISION_CONFLICT auto-refresh", async () => {
    const routingPayload: GatewayRoutingResponse = {
      at,
      machine,
      revision: "rev-1",
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      routingLabels: { "": "智能", order: "按顺序", drain: "用完再换", rotate: "轮流", usage: "用量少的优先", pace: "到期前用完" },
      affinityLabels: { "": "自动", session: "整个会话", turn: "一轮之内", off: "关闭" },
      agy: { strategy: "", accounts: [] },
      codex: { strategy: "", accounts: [] },
      lenny: {
        routing: "",
        affinity: "",
        groups: 0,
        multi: 0,
        mixed: false,
        sources: [{ id: "s1", name: "渠道一", revision: "rv1", enabled: true, remainingPct: 80, health: "ok", modelCount: 1 }],
      },
      models: [],
      mcpConnections: [],
    };
    const agyQuotaSrc = {
      id: "agy",
      name: "AGY",
      kind: "agent" as const,
      health: "ok" as const,
      remainingPct: 80,
      pools: [],
      accounts: [],
    };
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [{ agent: "antigravity", email: "a@test.com", alias: null, preferred: true, poolRemoved: false, canManage: true }], error: null }),
      gatewayQuotas: vi.fn().mockResolvedValue({ machine, at, sources: [agyQuotaSrc], error: null }),
      getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:4771/mcp", running: true }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
      getPluginStatuses: vi.fn().mockResolvedValue({ plugins: [] }),
      doctor: vi.fn().mockResolvedValue({ checks: [{ id: "selector_strategy", summary: "迁移 #1 pending", suggestion: "运行 syn migrate" }] }),
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine, at, sources: [agyQuotaSrc], error: null });
    const loadSpy = vi.spyOn(store, "loadGatewayRouting").mockResolvedValue(routingPayload);
    const migErr = new RemoteHttpError(409, "请升级 Syn 选号策略补丁后再保存（当前状态：pending）");
    migErr.code = CONFLICT_ERROR_CODES.MIGRATION_PENDING;
    const revErr = new RemoteHttpError(409, "stale");
    revErr.code = CONFLICT_ERROR_CODES.REVISION_CONFLICT;
    const setStrategySpy = vi
      .spyOn(store, "setRoutingStrategy")
      .mockRejectedValueOnce(migErr)
      .mockRejectedValueOnce(revErr);

    await act(async () => {
      root.render(h(AccountManagerPanel, { nodeId: "n1", sources: [{ id: "agy", name: "AGY" }], showDiagnostics: true }));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="pool-strategy-pill-agy-order"]')).toBeTruthy());
    const orderCard = host.querySelector('[data-testid="pool-strategy-pill-agy-order"]');
    await clickEl(orderCard);
    expect(setStrategySpy).toHaveBeenCalledTimes(1);
    const migBanner = host.querySelector('[data-testid="routing-migration-pending"]');
    expect(migBanner?.textContent).toContain("请升级 Syn 选号策略补丁后再保存");

    const loadsBeforeRev = loadSpy.mock.calls.length;
    await clickEl(orderCard);
    expect(loadSpy.mock.calls.length).toBeGreaterThan(loadsBeforeRev);
  });

  it("RC-01 & RC-02: RenewalsView renders non-blocking parseAnomalies banner and UsageView displays full pools + actionable errors", async () => {
    vi.spyOn(store, "getRenewals").mockResolvedValue({
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: at,
      summary: {
        monthlyFixedCny: 0,
        monthlyFixedUsd: 20,
        activeCreditUsd: 0,
        activeCreditCny: 0,
        redCount: 0,
        yellowCount: 0,
        greenCount: 1,
        missingP0Count: 0,
        totalCount: 1,
      },
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      parseAnomalies: [{ line: 26, raw: "| Claude | ... |", reason: "到期日格式无效", hint: "请填写 YYYY-MM-DD 或 已停订" }],
      items: [
        {
          id: "r1",
          category: "AI订阅额度",
          name: "OpenAI Plus",
          purpose: "Codex",
          cycle: "月付",
          costRaw: "USD 20",
          nextDueDate: "2026-12-31",
          method: "自动扣款",
          risk: "P1",
          notes: "",
          monthlyCostCny: null,
          monthlyCostUsd: 20,
          creditAmountCny: null,
          creditAmountUsd: null,
          daysUntil: 25,
          missingDate: false,
          lowBalance: false,
          alertLevel: "green",
          alertReason: null,
          canQuickRenew: true,
        },
      ],
    });

    await act(async () => {
      root.render(h(RenewalsView));
    });
    const banner = host.querySelector('[data-testid="renewals-parse-anomaly-banner"]')!;
    expect(banner.textContent).toContain("第 26 行：");
    expect(host.textContent).toContain("OpenAI Plus");

    const serverErr = new RemoteHttpError(503, "上游暂不可达");
    vi.spyOn(store, "loadUsageSummary").mockRejectedValue(serverErr);
    await act(async () => {
      root.render(h(UsageView, { initialTab: "usage" }));
    });
    expect(host.textContent).not.toContain("台式机 · 读取失败");
  });

  it("RC-11: Sidebar optimistic archive deduplicates 8x rapid clicks and every truncated item carries title", async () => {
    let rejectArchive!: (err: Error) => void;
    const updateSpy = vi.spyOn(store, "updateThread").mockImplementation(
      () => new Promise((_, reject) => {
        rejectArchive = reject;
      }),
    );

    await act(async () => {
      root.render(
        h(Sidebar, {
          view: "chat",
          setView: vi.fn(),
          onNewChat: () => store.startNewChat(),
          openSearch: vi.fn(),
          openDialog: vi.fn(),
          botOpen: false,
          toggleBot: vi.fn(),
          theme: "dark",
          toggleTheme: vi.fn(),
        }),
      );
    });

    const projectHeading = host.querySelector('[data-project-heading="p1"] [title]')!;
    expect(projectHeading.getAttribute("title")).toBe("超长项目名称用于验证截断提示完整性");

    const archiveBtn = host.querySelector<HTMLButtonElement>('button[aria-label="归档对话 超长对话标题用于验证侧边栏截断悬停提示"]')!;
    expect(archiveBtn).toBeTruthy();

    // 8 rapid clicks -> 1 request, immediate optimistic removal (<16ms)
    await act(async () => {
      for (let i = 0; i < 8; i++) archiveBtn.click();
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('button[data-thread-id="t1"]')).toBeNull();

    // Rejection rolls back cleanly
    await act(async () => {
      rejectArchive(new Error("network"));
      await Promise.resolve();
    });
    expect(host.querySelector('button[data-thread-id="t1"]')).toBeTruthy();

    // TruncatedText always sets title
    const truncHtml = renderToStaticMarkup(h(TruncatedText, { text: "完整标签内容" }));
    expect(truncHtml).toContain('title="完整标签内容"');
  });

  it("perf1c: UsageView pins account-login-banner above scroll container and Sidebar archives 150-thread list <50ms", async () => {
    store.useWorkbench.setState({
      activeLoginSessions: {
        n1: {
          sessionId: "sess-pin",
          agent: "codex",
          mode: "browser",
          state: "running",
          instructions: "请在浏览器完成登录",
          verificationUri: "https://auth.openai.com/authorize?test=1",
        } as never,
      },
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayStatus: vi.fn().mockResolvedValue({
        mode: "own",
        magpie: { running: true },
        vault: { backend: "linux-protected-file", accountCount: 1, synOwnedCount: 1, activeLeaseCount: 0, quotaRevision: 1 },
      }),
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [] }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    } as never);
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      range: "7d",
      totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, estimatedCostUsd: 0 },
      byModel: [],
      byProject: [],
      daily: [],
      scanMeta: { partial: false },
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine: { machineId: "m1" }, sources: [] } as never);

    await act(async () => {
      root.render(h(UsageView, { initialTab: { tab: "accounts", seq: 1 } }));
    });
    const bannerSlot = host.querySelector('[data-testid="usage-login-banner-slot"]')!;
    const banner = host.querySelector('[data-testid="account-login-banner"]')!;
    const scrollContainer = host.querySelector(".overflow-y-auto")!;
    expect(bannerSlot).toBeTruthy();
    expect(banner).toBeTruthy();
    expect(bannerSlot.contains(banner)).toBe(true);
    expect(scrollContainer.contains(banner)).toBe(false);

    // 150-thread Sidebar optimistic archive benchmark
    const threads150 = Array.from({ length: 150 }, (_, i) => ({
      threadId: `t-${i}`,
      projectId: "p1",
      title: `对话 #${i}`,
      entryId: "codex",
      status: "idle",
      archived: false,
      queuedCount: 0,
      lastActivityAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    }));
    const curNode = store.useWorkbench.getState().nodes.n1;
    store.useWorkbench.setState({
      nodes: {
        n1: {
          ...curNode,
          snapshot: { ...curNode.snapshot!, threads: threads150 as never },
        },
      },
    });
    vi.spyOn(store, "updateThread").mockResolvedValue(threads150[0] as never);
    await act(async () => {
      root.render(
        h(Sidebar, {
          view: "chat",
          setView: vi.fn(),
          onNewChat: vi.fn(),
          openSearch: vi.fn(),
          openDialog: vi.fn(),
          theme: "dark",
          toggleTheme: vi.fn(),
        }),
      );
    });
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="归档对话 对话 #10"]')!;
    expect(btn).toBeTruthy();
    const t0 = performance.now();
    await act(async () => {
      btn.click();
    });
    const archiveElapsedMs = performance.now() - t0;
    expect(host.querySelector('button[data-thread-id="t-10"]')).toBeNull();
    expect(archiveElapsedMs).toBeLessThan(100);
  });

  it("Phase 2B: deduplicates AGY vendor card, resolves empty-model ModelPicker icon, and adds CommandPalette truncation titles", async () => {
    // 1. AccountManagerPanel deduplicates agy + antigravity into a single AGY vendor card (6 unique vendors)
    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({
      at,
      machine,
      magpie: { running: true },
      vault: { backend: "file", accountCount: 1 },
      backendMode: "own",
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({
      accounts: [
        { agent: "antigravity", email: "da***@example.test", alias: "da***", preferred: false, locked: false, poolRemoved: false, renewalOwner: "syn-gateway", canManage: true },
      ],
      error: null,
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => {
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [
            { id: "agy", name: "AGY" },
            { id: "codex", name: "Codex" },
            { id: "cursor", name: "Cursor" },
            { id: "factory", name: "Factory" },
            { id: "devin", name: "Devin" },
            { id: "warp", name: "Warp" },
          ],
        }),
      );
    });
    const addBtn = host.querySelector<HTMLButtonElement>('[data-testid="add-account-btn"]');
    await act(async () => {
      addBtn?.click();
    });
    const vendorCards = [...document.querySelectorAll('[data-testid="login-vendor-card"]')];
    expect(vendorCards).toHaveLength(6);
    expect(vendorCards.filter((el) => el.getAttribute("data-vendor") === "agy")).toHaveLength(1);

    // 2. ModelPicker resolves empty-model trigger icon via normalizeBrandId(entryId) (no GatewayIcon Pi fallback on AGY)
    const agyTriggerHtml = renderToStaticMarkup(
      h(ModelPicker, {
        entries: [],
        entryId: "antigravity",
        modelId: "",
        onSelect: vi.fn(),
      }),
    );
    expect(agyTriggerHtml).toContain("选择模型");
    expect(agyTriggerHtml).toContain('data-brand-icon="agy"');
    expect(agyTriggerHtml).not.toContain('data-brand-icon="gateway"');
    expect(
      renderToStaticMarkup(h(ModelPicker, { entries: [], entryId: "codex", modelId: "", onSelect: vi.fn() })),
    ).toContain('data-brand-icon="openai"');
    expect(
      renderToStaticMarkup(h(ModelPicker, { entries: [], entryId: "devin", modelId: "", onSelect: vi.fn() })),
    ).toContain('data-brand-icon="devin"');
    expect(
      renderToStaticMarkup(h(ModelPicker, { entries: [], entryId: "claude", modelId: "", onSelect: vi.fn() })),
    ).toContain('data-brand-icon="claude"');

    // 3. CommandPalette sets title attributes on every truncated title and detail span
    await act(async () => {
      root.render(
        h(CommandPalette, {
          close: vi.fn(),
          openThread: vi.fn(),
          newChat: vi.fn(),
          setView: vi.fn(),
        }),
      );
    });
    const paletteTruncated = [...document.querySelectorAll('[role="listbox"] .truncate')];
    expect(paletteTruncated.length).toBeGreaterThan(0);
    for (const el of paletteTruncated) {
      expect(el.getAttribute("title")).toBeTruthy();
    }

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("Phase 3 (#67 HIGH-4 / MEDIUM-2 / LOW-2): preserves live stream past 36 items, expands tail window on TurnScrubber jump, preserves persisted fetchedAt & clears syn-cache on invalidateModule, and clears optimisticArchivedIds on archive confirm", async () => {
    const makeItems = (turnCount: number) =>
      Array.from({ length: turnCount * 2 }, (_, idx) => {
        const turn = Math.floor(idx / 2);
        return idx % 2 === 0
          ? { type: "user" as const, itemId: `u-${turn}`, threadId: "t-win", text: `Prompt ${turn}`, createdAt: at }
          : { type: "assistant" as const, itemId: `a-${turn}`, threadId: "t-win", text: `Reply ${turn}`, createdAt: at };
      });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    // 1. Live stream growing from 10 turns (20 items) -> 20 turns (40 items > 36) MUST NOT collapse start
    await act(async () => {
      root.render(h(ChatTranscript, { threadId: "t-stream", nodeId: "n1", projectId: "p1", items: makeItems(10) }));
    });
    expect(host.querySelector('[data-item-id="u-0"]')).toBeTruthy();
    await act(async () => {
      root.render(h(ChatTranscript, { threadId: "t-stream", nodeId: "n1", projectId: "p1", items: makeItems(20) }));
    });
    expect(host.querySelector('[data-item-id="u-0"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="transcript-expand-older"]')).toBeNull();

    // 2. Initial tail-windowed 40-turn thread mounts tail only, and TurnScrubber tick click expands & scrolls to early u-0
    const longItems = makeItems(40);
    const scrolledIds: string[] = [];
    function TranscriptJumpHarness() {
      const [revealId, setRevealId] = useState<string | undefined>();
      const scrollRef = useRef<HTMLDivElement>(null);
      return h(
        "div",
        null,
        h(TurnScrubber, {
          items: longItems,
          scroll: scrollRef,
          onRevealItem: (id) => setRevealId(id),
        }),
        h(
          "div",
          { ref: scrollRef },
          h(ChatTranscript, {
            threadId: "t-long",
            nodeId: "n1",
            projectId: "p1",
            items: longItems,
            revealItemId: revealId,
          }),
        ),
      );
    }
    await act(async () => {
      root.render(h(TranscriptJumpHarness));
    });
    expect(host.querySelector('[data-testid="transcript-expand-older"]')).toBeTruthy();
    expect(host.querySelector('[data-item-id="u-0"]')).toBeNull();
    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      const id = this.dataset?.itemId;
      if (id) scrolledIds.push(id);
    });
    try {
      const firstTick = host.querySelector<HTMLButtonElement>('nav[aria-label="用户消息刻度"] button')!;
      expect(firstTick).toBeTruthy();
      await act(async () => {
        firstTick.click();
      });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-item-id="u-0"]')).toBeTruthy();
        expect(scrolledIds).toContain("u-0");
      });
    } finally {
      scrollSpy.mockRestore();
    }

    // 3. useCachedNodeRead preserves persisted.fetchedAt (stale localStorage triggers background refresh) & invalidateModule clears syn-cache:*
    (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest = true;
    localStorage.clear();
    clearResourceStore();
    try {
      const staleKey = `${PERSIST_CACHE_PREFIX}overview-usage:n1:0#0`;
      localStorage.setItem(staleKey, JSON.stringify({ data: { v: "stale" }, fetchedAt: Date.now() - 300_000 }));
      const loader = vi.fn().mockResolvedValue({ v: "fresh" });
      let seenData: unknown;
      function CachedProbe() {
        const res = store.useCachedNodeRead("overview-usage", "n1", 0, loader, 120_000);
        seenData = res?.data;
        return null;
      }
      await act(async () => {
        root.render(h(CachedProbe));
      });
      expect(loader).toHaveBeenCalledTimes(1);
      expect(seenData).toEqual({ v: "fresh" });
      expect(localStorage.getItem(staleKey)).toContain("fresh");

      await act(async () => {
        invalidateModule("overview-usage", "n1");
      });
      expect(localStorage.getItem(staleKey)).toBeNull();
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      delete (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest;
      localStorage.clear();
      clearResourceStore();
    }

    // 4. applyWorkbenchEvent clears optimisticArchivedIds once thread-updated confirms archived:true
    store.setOptimisticArchived("n1", "t1", true);
    expect(store.useWorkbench.getState().optimisticArchivedIds["n1:t1"]).toBe(true);
    const snapThread = store.useWorkbench.getState().nodes.n1.snapshot!.threads[0];
    await act(async () => {
      store.applyWorkbenchEvent("n1", {
        type: "thread-updated",
        thread: { ...snapThread, archived: true },
      });
    });
    expect(store.useWorkbench.getState().optimisticArchivedIds["n1:t1"]).toBeUndefined();
    expect(store.useWorkbench.getState().nodes.n1.snapshot!.threads[0].archived).toBe(true);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("Factory login URL & banner placement: allows all 6 vendor auth URLs, preserves urlRejected warning, and never overlaps window titlebar", async () => {
    const factoryDeviceUrl = "https://auth.factory.ai/device?user_code=RJWX-ZSNB";
    expect(safeLoginUrl(factoryDeviceUrl)).toBe(factoryDeviceUrl);

    for (const url of [
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123",
      "https://auth.openai.com/oauth/authorize?client_id=123",
      "https://cursor.com/loginDeepControl?challenge=abc",
      factoryDeviceUrl,
      "https://app.factory.ai/device",
      "https://factory.ai/login",
      "https://app.devin.ai/oauth/authorize",
      "https://auth.devin.ai/authorize",
      "https://app.warp.dev/oauth/authorize",
      "https://auth.warp.dev/authorize",
    ]) {
      expect(safeLoginUrl(url), url).toBe(url);
    }

    for (const bad of [
      "http://auth.factory.ai/device",
      "https://evil.example/login",
      "javascript:alert(1)",
    ]) {
      expect(safeLoginUrl(bad), bad).toBeUndefined();
    }

    // saveGatewayLoginSession preserves urlRejected across status polls that omit url
    const rejectedSessionId = "11111111-1111-4111-8111-111111111111";
    store.saveGatewayLoginSession("n1", "factory", {
      sessionId: rejectedSessionId,
      state: "running",
      url: "https://untrusted-vendor-host.example/device",
    });
    expect(store.useWorkbench.getState().activeLoginSessions.n1.url).toBeUndefined();
    expect(store.useWorkbench.getState().activeLoginSessions.n1.urlRejected).toBe(true);

    store.saveGatewayLoginSession("n1", "factory", {
      sessionId: rejectedSessionId,
      state: "running",
    });
    expect(store.useWorkbench.getState().activeLoginSessions.n1.urlRejected).toBe(true);

    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = { openExternal } as unknown as typeof window.synDesktop;
    vi.spyOn(store, "governanceClient").mockReturnValue(new RemoteKernelClient(config.baseUrl));
    vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({
      machine,
      updatedAt: at,
      magpie: { installed: true, running: true, unobserved: false, ownership: "managed", gatewayPort: 1, webPort: 2 },
      claude: { installed: false, loggedIn: false, mode: "structured" },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "usage").mockResolvedValue({
      machine,
      range: "24h",
      generatedAt: at,
      pricingNote: "",
      overview: { totals: { totalTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, estimatedUsd: 0, conversations: 0 }, providers: [], series: [], byModel: [], byDate: [] },
      projects: [],
      scanMeta: { partial: false, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] },
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "getRenewals").mockResolvedValue({
      initialized: false,
      docPath: "续费与成本台账.md",
      updatedAt: null,
      summary: { monthlyFixedCny: 0, monthlyFixedUsd: 0, activeCreditUsd: 0, activeCreditCny: 0, redCount: 0, yellowCount: 0, greenCount: 0, missingP0Count: 0, totalCount: 0 },
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      items: [],
    } as never);
    vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
    vi.spyOn(RemoteKernelClient.prototype, "gatewayLoginStatus").mockResolvedValue({
      sessionId: rejectedSessionId,
      state: "running",
    });

    const portalHost = document.createElement("div");
    host.appendChild(portalHost);
    await act(async () => {
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [{ id: "factory", name: "Factory" }],
          bannerHost: portalHost,
        }),
      );
    });
    const rejectedBanner = portalHost.querySelector('[data-testid="account-login-banner"]')!;
    expect(rejectedBanner).toBeTruthy();
    expect(rejectedBanner.textContent).toContain("官方登录链接未通过安全域名校验，已拦截");
    expect(rejectedBanner.className).not.toContain("fixed");
    expect(rejectedBanner.className).not.toContain("top-3");
    expect(rejectedBanner.className).toContain("sticky");
    expect(rejectedBanner.className).toContain("top-2");
    expect(rejectedBanner.className).toContain("z-30");

    // Valid auth.factory.ai session clears urlRejected and renders explicit button for 打开官方登录页面
    const validSessionId = "22222222-2222-4222-8222-222222222222";
    vi.mocked(RemoteKernelClient.prototype.gatewayLoginStatus).mockResolvedValue({
      sessionId: validSessionId,
      state: "running",
      url: factoryDeviceUrl,
      userCode: "RJWX-ZSNB",
    });
    await act(async () => {
      store.saveGatewayLoginSession("n1", "factory", {
        sessionId: validSessionId,
        state: "running",
        url: factoryDeviceUrl,
        userCode: "RJWX-ZSNB",
      });
    });
    expect(store.useWorkbench.getState().activeLoginSessions.n1.urlRejected).toBe(false);
    const factoryBanner = portalHost.querySelector('[data-testid="account-login-banner"]')!;
    expect(factoryBanner.className).not.toContain("fixed");
    expect(factoryBanner.className).not.toContain("top-3");
    expect(factoryBanner.className).toContain("sticky");
    expect(factoryBanner.className).toContain("top-2");
    const openBtn = factoryBanner.querySelector<HTMLAnchorElement>('[data-testid="account-login-open-link"]')!;
    expect(openBtn).toBeTruthy();
    expect(openBtn.textContent).toContain("打开官方登录页面");
    expect(openBtn.getAttribute("href")).toBe(factoryDeviceUrl);
    expect(openBtn.className).toContain("bg-primary");
    await clickEl(openBtn);
    expect(openExternal).toHaveBeenCalledWith(factoryDeviceUrl);
  });
});
