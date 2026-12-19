// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayQuotasResponse, QuotaSource, UsageBlockData, UsageSummaryResponse } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { AccountQuotaRows } from "../src/renderer/features/usage/AccountQuotaRows";
import { UsageAccountPoolSection } from "../src/renderer/features/usage/UsageAccountPools";
import { UsageOverviewPanel } from "../src/renderer/features/usage/UsageOverviewPanel";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { buildAccountPools } from "../src/renderer/store/accountDisplay";
import { QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const nowIso = "2026-12-13T12:00:00.000Z";

function makeMachine(machineId: string, displayName: string) {
  return { machineId, displayName, hostname: machineId, osKind: "linux" as const };
}

function makeNode(nodeId: string, label: string, isLocal = true) {
  return {
    status: "online" as const,
    config: { nodeId, label, baseUrl: "http://127.0.0.1:18940", token: "t", isLocal },
    snapshot: {
      epoch: `e-${nodeId}`,
      seq: 1,
      machine: makeMachine(nodeId, label),
      projects: [],
      threads: [],
      entries: [],
      pendingApprovals: [],
      pendingGavels: [],
      touchedFilesByThread: {},
      threadRuntimeByThread: {},
    },
  };
}

function makeBlock(): UsageBlockData {
  return {
    totals: {
      totalTokens: 2_400_000,
      cachedInputTokens: 900_000,
      uncachedInputTokens: 1_000_000,
      cacheCreationTokens: 0,
      outputTokens: 500_000,
      reasoningTokens: 0,
      cacheSavingsUsd: 8.5,
      estimatedUsd: 42.5,
      conversations: 19,
    },
    providers: [
      { provider: "agy", name: "AGY", estimatedUsd: 24.5, totalTokens: 1_400_000, conversations: 11, pct: 57.6 },
      { provider: "codex", name: "Codex", estimatedUsd: 18.0, totalTokens: 1_000_000, conversations: 8, pct: 42.4 },
    ],
    series: [
      {
        key: "2026-12-12",
        label: "12/12",
        codexUsd: 8,
        agyUsd: 12,
        lennyUsd: 0,
        claudeUsd: 0,
        codexTokens: 450_000,
        agyTokens: 700_000,
        lennyTokens: 0,
        claudeTokens: 0,
        totalUsd: 20,
        totalTokens: 1_150_000,
      },
      {
        key: "2026-12-13",
        label: "12/13",
        codexUsd: 10,
        agyUsd: 12.5,
        lennyUsd: 0,
        claudeUsd: 0,
        codexTokens: 550_000,
        agyTokens: 700_000,
        lennyTokens: 0,
        claudeTokens: 0,
        totalUsd: 22.5,
        totalTokens: 1_250_000,
      },
    ],
    byModel: [
      { provider: "agy", model: "gemini-3-pro", estimatedUsd: 24.5, totalTokens: 1_400_000, pct: 57.6 },
      { provider: "codex", model: "gpt-5.4", estimatedUsd: 18.0, totalTokens: 1_000_000, pct: 42.4 },
    ],
    byDate: [
      { label: "12/12", estimatedUsd: 20, totalTokens: 1_150_000, pct: 47.1 },
      { label: "12/13", estimatedUsd: 22.5, totalTokens: 1_250_000, pct: 52.9 },
    ],
  };
}

function makeSummary(): UsageSummaryResponse {
  return {
    machine: makeMachine("n1", "WSL 主力机"),
    range: "7d",
    generatedAt: nowIso,
    pricingNote: "API 等值估算",
    overview: makeBlock(),
    projects: [],
    scanMeta: { partial: false, pendingFiles: 0, filesScanned: 6, cachedFiles: 4, agySkippedConflicts: 0, elapsedMs: 9 },
    ledger: { totalTurns: 19, measuredTurns: 19, unknownTurns: 0, estimatedUsd: 42.5, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
  };
}

function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  const root: Root = createRoot(el);
  onTestFinished(() => {
    act(() => root.unmount());
    el.remove();
  });
  return {
    el,
    async render(view: ReactElement) {
      await act(async () => root.render(view));
      await act(async () => {});
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
});

afterEach(() => {
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("Phase 1 1A Usage & Style Fixes (#3, #4, #7, #8)", () => {
  it("#3: styles.css widens .markdown ol and nested ol padding-left to prevent two-digit list marker clipping while preserving ul", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../src/renderer/styles.css"), "utf8");
    expect(css).toMatch(/\.markdown\s+ul\s*\{[^}]*padding-left:\s*1\.45em/);
    expect(css).toMatch(/\.markdown\s+ol\s*\{[^}]*padding-left:\s*2\.25em/);
    expect(css).toMatch(/\.markdown\s+ul\s+ol,\s*\.markdown\s+ol\s+ol\s*\{[^}]*padding-left:\s*2\.1em/);
    expect(css).toMatch(/\.markdown\s+ul\s+ul,\s*\.markdown\s+ol\s+ul\s*\{[^}]*padding-left:\s*1\.35em/);
    expect(css).toMatch(/\.markdown\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).not.toMatch(/\.markdown\s*\{[^}]*overflow:\s*hidden/);
  });

  it("#4: overview uses narrowed right columns (236-260px quick board, 188-216px ranking) so stacked chart gets wide priority", async () => {
    wb.useWorkbench.setState({
      nodes: { n1: makeNode("n1", "WSL 主力机") as never },
      selected: { nodeId: "n1", threadId: "t1" },
    });
    const sources: QuotaSource[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        bottleneckPct: 80,
        pools: [
          { id: "5h", label: "5 小时", remainingPct: 90, resetsAt: null },
          { id: "7d", label: "7 天", remainingPct: 80, resetsAt: null },
        ],
        accounts: [
          {
            id: "very-long-account-name-for-overflow-check@example.test",
            label: "very-long-account-name-for-overflow-check@example.test",
            state: "ready",
            available: true,
            plan: "Plus",
            windows: [],
          },
        ],
        readAt: nowIso,
      },
    ];
    vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({ machine: makeMachine("n1", "WSL 主力机"), at: nowIso, sources } as GatewayQuotasResponse);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(makeSummary());
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayRouting: vi.fn().mockResolvedValue({ strategy: "priority", accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    const view = mount();
    await view.render(h(QuotaProvider, null, h(UsageView)));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    const mainGrid = view.el.querySelector('[data-testid="usage-slim-main"]');
    expect(mainGrid?.className).toContain("grid-cols-1");
    expect(mainGrid?.className).toContain("xl:grid-cols-[minmax(0,1fr)_minmax(236px,260px)]");
    expect(mainGrid?.className).not.toContain("7fr");

    const panel = view.el.querySelector('[data-testid="usage-overview-panel"]');
    const innerGrid = [...(panel?.querySelectorAll("div") ?? [])].find((d) =>
      d.className.includes("@[660px]:grid-cols-"),
    );
    expect(innerGrid?.className).toContain("@[660px]:grid-cols-[minmax(0,1fr)_minmax(188px,216px)]");
    expect(innerGrid?.className).not.toContain("1.9fr");

    const ranking = view.el.querySelector('[data-testid="usage-linked-ranking"]');
    expect(ranking?.textContent).toContain("$42.50");

    // Standalone UsageOverviewPanel also keeps the updated inner grid and min-w-0 truncation guards
    const standalone = mount();
    await standalone.render(
      h(UsageOverviewPanel, {
        controls: null,
        summary: makeSummary(),
        metric: "usd",
        onSelectProject: () => {},
        onViewAllProjects: () => {},
      }),
    );
    const standaloneGrid = [...standalone.el.querySelectorAll("div")].find((d) =>
      d.className.includes("@[660px]:grid-cols-"),
    );
    expect(standaloneGrid?.className).toContain("@[660px]:grid-cols-[minmax(0,1fr)_minmax(188px,216px)]");
  });

  it("#7: AccountQuotaRows renders full-width Devin Max (weekly only), stacked full-width Devin Pro (每日 above 每周), preserves paired Codex/AGY, and never fabricates 0% for null", async () => {
    // 1. Devin Max: single 7d window must fill full width (account-quota-stack), NOT 35% right col
    const maxView = mount();
    await maxView.render(
      h(AccountQuotaRows, {
        source: "devin",
        windows: [{ id: "7 days", label: "7 天", leftPct: 100, resetsAt: null, resetExpired: false }],
      }),
    );
    expect(maxView.el.querySelector('[data-testid="account-quota-periods"]')).toBeNull();
    const maxStack = maxView.el.querySelector('[data-testid="account-quota-stack"]');
    expect(maxStack?.className).toContain("grid-cols-1");
    const maxMeters = [...maxView.el.querySelectorAll('[data-testid="quota-meter"]')];
    expect(maxMeters).toHaveLength(1);
    expect(maxMeters[0].textContent).toContain("每周");
    expect(maxMeters[0].textContent).toContain("剩 100%");

    // 2. Devin Pro: daily + weekly (passed in reverse order on purpose) must stack daily above weekly at equal 100% width
    const proView = mount();
    await proView.render(
      h(AccountQuotaRows, {
        source: "devin",
        windows: [
          { id: "seven_day", label: "Weekly", leftPct: 100, resetsAt: null, resetExpired: false },
          { id: "daily", label: "Daily", leftPct: 100, resetsAt: null, resetExpired: false },
        ],
      }),
    );
    expect(proView.el.querySelector('[data-testid="account-quota-periods"]')).toBeNull();
    const proStack = proView.el.querySelector('[data-testid="account-quota-stack"]');
    expect(proStack?.className).toContain("grid-cols-1");
    const proMeters = [...proView.el.querySelectorAll('[data-testid="quota-meter"]')];
    expect(proMeters).toHaveLength(2);
    expect(proMeters[0].textContent).toContain("每日");
    expect(proMeters[1].textContent).toContain("每周");

    // 3. Codex Plus: paired 5h + 7d remains in side-by-side 3-col paired grid
    const codexView = mount();
    await codexView.render(
      h(AccountQuotaRows, {
        source: "codex",
        windows: [
          { id: "5h", label: "5 小时", leftPct: 88, resetsAt: null, resetExpired: false },
          { id: "7d", label: "7 天", leftPct: 62, resetsAt: null, resetExpired: false },
        ],
      }),
    );
    expect(codexView.el.querySelectorAll('[data-testid="account-quota-periods"]')).toHaveLength(1);
    expect(codexView.el.querySelector('[data-testid="account-quota-stack"]')).toBeNull();
    expect(
      [...codexView.el.querySelectorAll('[data-testid="quota-meter"]')].map((m) => m.getAttribute("data-label")),
    ).toEqual(["5h", "7d"]);

    // 4. AGY multi-model pools preserve 2 paired family rows
    const agyView = mount();
    await agyView.render(
      h(AccountQuotaRows, {
        source: "agy",
        windows: [
          { id: "Gemini · 5 hours", label: "Gemini · 5 小时", leftPct: 95, resetsAt: null, resetExpired: false },
          { id: "Gemini · 7 days", label: "Gemini · 7 天", leftPct: 80, resetsAt: null, resetExpired: false },
          { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", leftPct: 70, resetsAt: null, resetExpired: false },
          { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", leftPct: 50, resetsAt: null, resetExpired: false },
        ],
      }),
    );
    expect(agyView.el.querySelectorAll('[data-testid="account-quota-periods"]')).toHaveLength(2);

    // 5. Missing reading (leftPct: null) must show 未读到, never 0%
    const missingView = mount();
    await missingView.render(
      h(AccountQuotaRows, {
        source: "devin",
        windows: [{ id: "seven_day", label: "7 天", leftPct: null, resetsAt: null, resetExpired: false }],
      }),
    );
    const missingText = missingView.el.textContent ?? "";
    expect(missingText).toContain("未读到");
    expect(missingText).not.toContain("0%");
  });

  it("#8: Codex reset card row renders above bottom divider without displacing 更多/分流, omits blank row when cardless, and keeps modal callback safe", async () => {
    const codexSource: QuotaSource = {
      id: "codex",
      name: "Codex",
      kind: "agent",
      health: "ok",
      remainingPct: 55,
      bottleneckPct: 55,
      pools: [
        { id: "5h", label: "5 小时", remainingPct: 55, resetsAt: null },
        { id: "7d", label: "7 天", remainingPct: 75, resetsAt: null },
      ],
      accounts: [
        {
          id: "very-long-plus-account-with-reset-card@example.test",
          label: "very-long-plus-account-with-reset-card@example.test",
          plan: "plus",
          available: true,
          state: "ready",
          windows: [
            { id: "5h", label: "5 小时", remainingPct: 55, resetsAt: null },
            { id: "7d", label: "7 天", remainingPct: 75, resetsAt: null },
          ],
          resetCards: {
            count: 1,
            until: "2026-12-26T00:00:00.000Z",
            cards: [{ id: "rc-1", until: "2026-12-26T00:00:00.000Z" }],
          },
        },
        {
          id: "very-long-plus-account-without-card@example.test",
          label: "very-long-plus-account-without-card@example.test",
          plan: "plus",
          available: true,
          state: "ready",
          windows: [
            { id: "5h", label: "5 小时", remainingPct: 82, resetsAt: null },
            { id: "7d", label: "7 天", remainingPct: 91, resetsAt: null },
          ],
        },
      ],
      readAt: nowIso,
    };

    const gatewayAccounts = [
      {
        agent: "codex",
        email: "very-long-plus-account-with-reset-card@example.test",
        alias: null,
        preferred: true,
        poolRemoved: false,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
      {
        agent: "codex",
        email: "very-long-plus-account-without-card@example.test",
        alias: null,
        preferred: false,
        poolRemoved: false,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
    ];

    const { pools } = buildAccountPools({
      shownGatewayAccounts: gatewayAccounts as never,
      quotaSources: [codexSource],
      quotaRows: codexSource.accounts.map((quota) => ({ source: "codex", quota })),
      routingData: undefined,
      showDisabled: false,
      focusBrand: null,
    });
    const codexPool = pools.find((p) => p.id === "codex")!;
    const onOpenResetCard = vi.fn();

    const view = mount();
    await view.render(
      h(UsageAccountPoolSection, {
        nodeId: "n1",
        pool: codexPool,
        isOpen: true,
        isHighlighted: false,
        showDisabled: false,
        routingDisabled: false,
        arrangeDisabled: false,
        online: true,
        busy: false,
        locked: false,
        loginRunning: false,
        refreshingClaude: false,
        pendingOps: new Set<string>(),
        snapshotThreads: [],
        agentFor: (id) => id,
        quotaMessage: () => null,
        resolveItemHealth: () => ({ label: "可用", dot: "bg-ok", issue: false, effectiveState: "ready" }),
        resolveRenewal: () => undefined,
        resolveTopThreads: () => [],
        onTogglePool: () => {},
        onOpenLogin: () => {},
        onRefreshQuota: () => {},
        onRefreshClaude: () => {},
        onOpenClaudeLogin: () => {},
        onSetStrategy: () => {},
        onSetFirst: () => {},
        onMoveOrder: () => {},
        onReorderOrder: () => {},
        onToggleLock: () => {},
        onSetPreferred: () => {},
        onTogglePoolMembership: () => {},
        onRelogin: () => {},
        onOpenResetCard,
        onToggleMoreMenu: () => {},
        onOpenThread: () => {},
      }),
    );

    const cards = [...view.el.querySelectorAll('[data-testid="gateway-account-card"]')];
    expect(cards).toHaveLength(2);

    const cardWithReset = cards[0];
    const resetRow = cardWithReset.querySelector('[data-testid="account-reset-card-row"]');
    const actionsWithReset = cardWithReset.querySelector('[data-testid="account-card-actions"]');
    expect(resetRow).toBeTruthy();
    expect(actionsWithReset).toBeTruthy();
    // Reset card row must be outside and strictly preceding the bottom actions bar
    expect(actionsWithReset!.contains(resetRow)).toBe(false);
    expect(resetRow!.compareDocumentPosition(actionsWithReset!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(resetRow!.textContent).toContain("重置卡 ×1");
    expect(resetRow!.textContent).toContain("12月26日到期");
    expect(resetRow!.textContent).toContain("用重置卡");

    // Bottom bar keeps 更多 and 分流 cleanly as direct children without reset card clutter
    expect(actionsWithReset!.querySelector('[data-testid="use-reset-card-btn"]')).toBeNull();
    expect(actionsWithReset!.querySelector('[data-testid="reset-card-badge"]')).toBeNull();
    const directBtns = [...actionsWithReset!.children].filter((el) => el.tagName === "BUTTON");
    expect(directBtns.map((b) => b.textContent?.trim())).toEqual(["更多", "分流"]);

    // Clicking 用重置卡 only opens confirmation callback, does not consume card directly
    const useResetBtn = resetRow!.querySelector<HTMLButtonElement>('[data-testid="use-reset-card-btn"]')!;
    await act(async () => useResetBtn.click());
    expect(onOpenResetCard).toHaveBeenCalledTimes(1);
    expect(onOpenResetCard).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "codex",
        email: "very-long-plus-account-with-reset-card@example.test",
        resetCards: expect.objectContaining({ count: 1 }),
      }),
    );

    // Card without reset cards must NOT render account-reset-card-row at all
    const cardWithoutReset = cards[1];
    expect(cardWithoutReset.querySelector('[data-testid="account-reset-card-row"]')).toBeNull();
    const actionsWithoutReset = cardWithoutReset.querySelector('[data-testid="account-card-actions"]')!;
    const directBtnsNoReset = [...actionsWithoutReset.children].filter((el) => el.tagName === "BUTTON");
    expect(directBtnsNoReset.map((b) => b.textContent?.trim())).toEqual(["更多", "分流"]);
  });

  it("unifies all UsageView quota bars (ribbon, quick board, pool headers, split windows & servablePct fallback) to remaining-battery mode with zero 已用", async () => {
    wb.useWorkbench.setState({
      nodes: { n1: makeNode("n1", "WSL 主力机") as never },
      selected: { nodeId: "n1", threadId: "t1" },
    });
    const sources: QuotaSource[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        bottleneckPct: 80,
        pools: [
          { id: "5h", label: "5 小时", remainingPct: 90, resetsAt: null },
          { id: "7d", label: "7 天", remainingPct: 80, resetsAt: null },
        ],
        accounts: [
          {
            id: "codex-healthy@example.test",
            label: "codex-healthy@example.test",
            state: "ready",
            available: true,
            plan: "Plus",
            windows: [
              { id: "5h", label: "5 小时", remainingPct: 92, resetsAt: null },
              { id: "7d", label: "7 天", remainingPct: 82, resetsAt: null },
            ],
          },
          {
            id: "codex-low@example.test",
            label: "codex-low@example.test",
            state: "ready",
            available: true,
            plan: "Plus",
            windows: [
              { id: "5h", label: "5 小时", remainingPct: 12, resetsAt: null },
              { id: "7d", label: "7 天", remainingPct: 28, resetsAt: null },
            ],
          },
        ],
        readAt: nowIso,
      },
      {
        id: "devin",
        name: "Devin",
        kind: "agent",
        health: "ok",
        remainingPct: 64,
        bottleneckPct: 64,
        pools: [{ id: "seven_day", label: "7 天", remainingPct: 64, resetsAt: null }],
        accounts: [
          {
            id: "devin-fallback@example.test",
            label: "devin-fallback@example.test",
            state: "ready",
            available: true,
            plan: "Pro",
            remainingPct: 64,
            bottleneckPct: 64,
            servablePct: 64,
            pct: 64,
            windows: [],
          } as QuotaSource["accounts"][number],
        ],
        readAt: nowIso,
      },
    ];
    vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({
      machine: makeMachine("n1", "WSL 主力机"),
      at: nowIso,
      sources,
    } as GatewayQuotasResponse);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(makeSummary());
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "codex", email: "codex-healthy@example.test", alias: null, preferred: true, poolRemoved: false, canManage: true },
          { agent: "codex", email: "codex-low@example.test", alias: null, preferred: false, poolRemoved: false, canManage: true },
          { agent: "devin", email: "devin-fallback@example.test", alias: null, preferred: true, poolRemoved: false, canManage: true },
        ],
        error: null,
      }),
      gatewayRouting: vi.fn().mockResolvedValue({
        strategy: "priority",
        accounts: [],
        codex: { strategy: "priority", accounts: [] },
        agy: { strategy: "priority", accounts: [] },
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    const view = mount();
    await view.render(h(QuotaProvider, null, h(UsageView)));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    // Expand pools if collapsed so account cards (split windows + servablePct fallback) are mounted.
    for (const poolId of ["codex", "devin"]) {
      const toggle = view.el.querySelector<HTMLButtonElement>(`[data-testid="toggle-accounts-${poolId}"]`);
      if (toggle && toggle.getAttribute("aria-expanded") !== "true") {
        await act(async () => toggle.click());
      }
    }

    // 1. Zero legacy "已用 " labels anywhere on the Usage page
    expect(view.el.textContent ?? "").not.toContain("已用 ");

    // 2. UnifiedQuotaRibbon uses "剩 XX%" and remaining bar width
    const ribbonCodex = view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]');
    const ribbonDevin = view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="devin"]');
    expect(ribbonCodex?.textContent).toContain("剩 80%");
    expect(ribbonCodex?.textContent).toContain("剩 90%");
    expect(ribbonCodex?.querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("80%");
    expect(ribbonDevin?.textContent).toContain("剩 64%");
    expect(ribbonDevin?.querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("64%");

    // 3. UnifiedAccountQuickBoard is mounted, uses "剩 XX%", and has zero "已用 "
    const quickBoard = view.el.querySelector('[data-testid="unified-account-quick-board"]');
    expect(quickBoard).toBeTruthy();
    expect(quickBoard?.textContent ?? "").not.toContain("已用 ");
    expect(quickBoard?.textContent ?? "").toMatch(/剩 \d+%/);
    const quickBoardBars = [...(quickBoard?.querySelectorAll<HTMLElement>("div.bg-ok, div.bg-warn, div.bg-destructive") ?? [])];
    expect(quickBoardBars.length).toBeGreaterThan(0);
    for (const bar of quickBoardBars) {
      expect(bar.style.width).toMatch(/^\d+%$/);
    }

    // 4. Pool top summary QuotaMeters & expanded account card QuotaMeters (ok / warn / destructive)
    const codexGroup = view.el.querySelector('[data-testid="account-group"][data-source="codex"]')!;
    const poolSummaryMeters = [...codexGroup.querySelectorAll(":scope > div [data-testid='quota-meter']")].filter(
      (m) => !m.closest('[data-testid="gateway-account-card"]'),
    );
    expect(poolSummaryMeters).toHaveLength(2);
    expect(poolSummaryMeters[0].textContent).toContain("剩 90%");
    expect(poolSummaryMeters[0].querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("90%");
    expect(poolSummaryMeters[1].textContent).toContain("剩 80%");
    expect(poolSummaryMeters[1].querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("80%");

    const codexCards = [...codexGroup.querySelectorAll('[data-testid="gateway-account-card"]')];
    expect(codexCards).toHaveLength(2);
    const healthyMeters = [...codexCards[0].querySelectorAll('[data-testid="quota-meter"]')];
    expect(healthyMeters[0].textContent).toContain("剩 92%");
    expect(healthyMeters[0].querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("92%");
    expect(healthyMeters[1].textContent).toContain("剩 82%");
    expect(healthyMeters[1].querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("82%");

    const lowMeters = [...codexCards[1].querySelectorAll('[data-testid="quota-meter"]')];
    expect(lowMeters[0].textContent).toContain("剩 12%");
    expect(lowMeters[0].querySelector<HTMLElement>("div.bg-destructive")?.style.width).toBe("12%");
    expect(lowMeters[1].textContent).toContain("剩 28%");
    expect(lowMeters[1].querySelector<HTMLElement>("div.bg-warn")?.style.width).toBe("28%");

    // 5. servablePct fallback bar on Devin card (windows: []) uses bg-ok + "剩 64%" + 64% width
    const devinGroup = view.el.querySelector('[data-testid="account-group"][data-source="devin"]')!;
    const devinCard = devinGroup.querySelector('[data-testid="gateway-account-card"]')!;
    expect(devinCard.querySelector('[data-testid="quota-meter"]')).toBeNull();
    expect(devinCard.textContent).toContain("剩 64%");
    expect(devinCard.querySelector<HTMLElement>("div.bg-ok")?.style.width).toBe("64%");

    // 6. Every QuotaMeter on the page conforms to "剩 XX%" or "未读到", never "已用 "
    for (const meter of view.el.querySelectorAll('[data-testid="quota-meter"]')) {
      const txt = meter.textContent ?? "";
      expect(txt).not.toContain("已用 ");
      expect(txt.includes("未读到") || /剩 \d+%/.test(txt)).toBe(true);
    }
  });
});
