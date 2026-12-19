// @vitest-environment happy-dom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";
import type {
  GatewayAccount,
  GatewayRoutingResponse,
  QuotaSource,
  SetRoutingStrategyRequest,
} from "../src/shared/protocol";

type Account = z.infer<typeof GatewayAccount>;
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { ThreadAccountSwitchRow } from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const nowIso = "2026-12-13T12:00:00.000Z";
const initialWbState = wb.useWorkbench.getState();

function makeMachine(machineId = "n1", displayName = "WSL 主力机") {
  return { machineId, displayName, hostname: machineId, osKind: "linux" as const };
}

function makeNode(nodeId = "n1", label = "WSL 主力机") {
  return {
    status: "online" as const,
    config: { nodeId, label, baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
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

function makeRoutingBase(overrides?: Partial<GatewayRoutingResponse>): GatewayRoutingResponse {
  return {
    at: nowIso,
    machine: makeMachine(),
    canChange: true,
    canArrangeAccounts: true,
    claudeNote: "",
    revision: "rev-1",
    agy: {
      strategy: "rotate",
      accounts: [
        {
          user: "agy-one@example.test",
          name: "AGY One",
          first: true,
          pos: 0,
          state: "ready",
          left: 88,
          bound: 0,
          today: 1,
          week: 4,
        },
      ],
      nextPools: [],
      nextSummary: null,
    },
    codex: {
      strategy: "drain",
      accounts: [
        {
          user: "codex-one@example.test",
          name: "Codex One",
          first: true,
          pos: 0,
          state: "ready",
          left: 72,
          bound: 1,
          today: 3,
          week: 9,
        },
        {
          user: "codex-two@example.test",
          name: "Codex Two",
          first: false,
          pos: 1,
          state: "ready",
          left: 91,
          bound: 0,
          today: 0,
          week: 2,
        },
      ],
      nextPools: [],
      nextSummary: null,
    },
    lenny: {
      routing: "rotate",
      affinity: "session",
      groups: 1,
      multi: 1,
      mixed: false,
      sources: [
        { id: "cursor", name: "Cursor", revision: "1", enabled: true, remainingPct: 80, health: "ok", modelCount: 2 },
      ],
    },
    models: [],
    mcpConnections: [],
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  wb.useWorkbench.setState({
    ...initialWbState,
    nodes: { n1: makeNode("n1") as never },
    selected: { nodeId: "n1", threadId: "t1" },
  });
});

afterEach(() => {
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  wb.useWorkbench.setState(initialWbState, true);
  vi.restoreAllMocks();
});

describe("Phase 1 1D: Two-Level Auto-Switch Controls & Manual Switch Highest Authority", () => {
  it("1. Vendor workbench renders ui/Switch 自动换号 master toggle (zero native checkboxes), honors antigravity/agy compatibility, and submits vendorAutoSwitch", async () => {
    const accounts: Account[] = [
      {
        agent: "codex",
        email: "codex-one@example.test",
        alias: "Codex One",
        preferred: true,
        poolRemoved: false,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
      {
        agent: "antigravity",
        email: "agy-one@example.test",
        alias: "AGY One",
        preferred: true,
        poolRemoved: false,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
      {
        agent: "cursor",
        email: "cursor-one@example.test",
        alias: "Cursor One",
        preferred: false,
        poolRemoved: false,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
      {
        agent: "claude",
        email: "Claude Team",
        alias: null,
        preferred: false,
        poolRemoved: false,
        renewalOwner: "claude-cli",
        canManage: false,
      },
    ];

    const quotaSources: QuotaSource[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "agent",
        health: "ok",
        remainingPct: 72,
        pools: [],
        accounts: [
          {
            id: "codex-one@example.test",
            label: "codex-one@example.test",
            plan: "plus",
            available: true,
            state: "ready",
            windows: [{ id: "5h", label: "5 小时", remainingPct: 72, resetsAt: null }],
          },
        ],
        readAt: nowIso,
      },
      {
        id: "agy",
        name: "AGY",
        kind: "agent",
        health: "ok",
        remainingPct: 88,
        pools: [],
        accounts: [
          {
            id: "agy-one@example.test",
            label: "agy-one@example.test",
            available: true,
            state: "ready",
            windows: [],
          },
        ],
        readAt: nowIso,
      },
      {
        id: "cursor",
        name: "Cursor",
        kind: "lenny",
        health: "ok",
        remainingPct: 80,
        pools: [],
        accounts: [
          {
            id: "cursor-one@example.test",
            label: "cursor-one@example.test",
            available: true,
            state: "ready",
            windows: [],
          },
        ],
        readAt: nowIso,
      },
      {
        id: "claude",
        name: "Claude Team",
        kind: "claude",
        health: "ok",
        remainingPct: 95,
        pools: [{ id: "5h", label: "5 小时", remainingPct: 95, resetsAt: null }],
        accounts: [],
        readAt: nowIso,
      },
    ];

    let currentRouting = makeRoutingBase({
      vendorAutoSwitch: { antigravity: false },
    });

    vi.spyOn(wb, "loadGatewayRouting").mockImplementation(async () => currentRouting);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue({
      machine: makeMachine(),
      range: "24h",
      generatedAt: nowIso,
      pricingNote: "",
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
      scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
    });
    vi.spyOn(wb, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn(async () => ({ accounts, error: null })),
      gatewayStatus: vi.fn(async () => ({
        machine: makeMachine(),
        backendMode: "own",
        magpie: { installed: true, running: true, gatewayPort: 0, webPort: 0, ownership: "managed" },
        claude: { installed: true, loggedIn: true, mode: "structured" },
        updatedAt: nowIso,
      })),
    } as never);

    const strategyCalls: SetRoutingStrategyRequest[] = [];
    vi.spyOn(wb, "setRoutingStrategy").mockImplementation(async (_nodeId, req) => {
      strategyCalls.push(req);
      currentRouting = {
        ...currentRouting,
        revision: `rev-${strategyCalls.length + 1}`,
        vendorAutoSwitch: {
          ...(currentRouting.vendorAutoSwitch ?? {}),
          ...(req.vendorAutoSwitch ?? {}),
        },
      };
      return currentRouting;
    });

    const view = mount();
    await view.render(
      h(AccountManagerPanel, {
        nodeId: "n1",
        sources: [
          { id: "antigravity", name: "AGY" },
          { id: "codex", name: "Codex" },
          { id: "cursor", name: "Cursor" },
        ],
        quotaSources,
      }),
    );

    await vi.waitFor(() => {
      expect(view.el.querySelector('[data-testid="vendor-auto-switch-codex"]')).not.toBeNull();
    });

    // Zero native <input type="checkbox"> anywhere
    expect(view.el.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    // Claude Team must NOT render vendor auto-switch toggle
    expect(view.el.querySelector('[data-testid="vendor-auto-switch-claude"]')).toBeNull();

    const codexSwitch = view.el.querySelector<HTMLButtonElement>('[data-testid="vendor-auto-switch-codex"]')!;
    const agySwitch = view.el.querySelector<HTMLButtonElement>('[data-testid="vendor-auto-switch-agy"]')!;
    const cursorSwitch = view.el.querySelector<HTMLButtonElement>('[data-testid="vendor-auto-switch-cursor"]')!;

    expect(codexSwitch.getAttribute("role")).toBe("switch");
    expect(codexSwitch.getAttribute("aria-label")).toBe("Codex 自动换号");
    expect(codexSwitch.getAttribute("aria-checked")).toBe("true");

    // Reads antigravity: false cleanly for AGY
    expect(agySwitch.getAttribute("aria-label")).toBe("AGY 自动换号");
    expect(agySwitch.getAttribute("aria-checked")).toBe("false");

    expect(cursorSwitch.getAttribute("aria-label")).toBe("Cursor 自动换号");
    expect(cursorSwitch.getAttribute("aria-checked")).toBe("true");

    // Toggle Codex off
    await act(async () => codexSwitch.click());
    await vi.waitFor(() => expect(strategyCalls).toHaveLength(1));
    expect(strategyCalls[0]).toEqual({
      engine: "codex",
      vendorAutoSwitch: { codex: false },
      revision: "rev-1",
    });
    expect(codexSwitch.getAttribute("aria-checked")).toBe("false");

    // Toggle AGY on -> submits canonical key "antigravity"
    await act(async () => agySwitch.click());
    await vi.waitFor(() => expect(strategyCalls).toHaveLength(2));
    expect(strategyCalls[1]).toEqual({
      engine: "agy",
      vendorAutoSwitch: { antigravity: true },
      revision: "rev-2",
    });
    expect(agySwitch.getAttribute("aria-checked")).toBe("true");

    // Toggle Cursor off -> submits engine "lenny"
    await act(async () => cursorSwitch.click());
    await vi.waitFor(() => expect(strategyCalls).toHaveLength(3));
    expect(strategyCalls[2]).toEqual({
      engine: "lenny",
      vendorAutoSwitch: { cursor: false },
      revision: "rev-3",
    });
    expect(cursorSwitch.getAttribute("aria-checked")).toBe("false");
  });

  it("2. Account cards render independent 参与自动换号 switch (distinct from 移出号池), pre-configurable when vendor switch is off, without crowding reset row or 更多/分流", async () => {
    let accountsState: Account[] = [
      {
        agent: "codex",
        email: "codex-one@example.test",
        alias: "Codex One",
        preferred: true,
        poolRemoved: false,
        autoSwitchEnabled: true,
        renewalOwner: "syn-gateway",
        canManage: true,
      },
      {
        agent: "codex",
        email: "codex-two@example.test",
        alias: "Codex Two",
        preferred: false,
        poolRemoved: false,
        // Omit autoSwitchEnabled to verify autoSwitchExcluded fallback
        renewalOwner: "syn-gateway",
        canManage: true,
      },
    ];

    const quotaSources: QuotaSource[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "agent",
        health: "ok",
        remainingPct: 80,
        pools: [],
        accounts: [
          {
            id: "codex-one@example.test",
            label: "codex-one@example.test",
            plan: "plus",
            available: true,
            state: "ready",
            windows: [{ id: "5h", label: "5 小时", remainingPct: 75, resetsAt: null }],
            resetCards: {
              count: 1,
              until: "2026-12-26T00:00:00.000Z",
              cards: [{ id: "rc-1", until: "2026-12-26T00:00:00.000Z" }],
            },
          },
          {
            id: "codex-two@example.test",
            label: "codex-two@example.test",
            plan: "plus",
            available: true,
            state: "ready",
            windows: [{ id: "5h", label: "5 小时", remainingPct: 90, resetsAt: null }],
          },
        ],
        readAt: nowIso,
      },
    ];

    let currentRouting = makeRoutingBase({
      vendorAutoSwitch: { codex: false },
      autoSwitchExcluded: [{ provider: "codex", account: "codex-two@example.test" }],
    });

    const gatewayAccountsSpy = vi.fn(async () => ({ accounts: accountsState, error: null }));
    const loadRoutingSpy = vi.spyOn(wb, "loadGatewayRouting").mockImplementation(async () => currentRouting);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue({
      machine: makeMachine(),
      range: "24h",
      generatedAt: nowIso,
      pricingNote: "",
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
      scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
    });
    vi.spyOn(wb, "getRenewals").mockResolvedValue({ items: [] } as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: gatewayAccountsSpy,
      gatewayStatus: vi.fn(async () => ({
        machine: makeMachine(),
        backendMode: "own",
        magpie: { installed: true, running: true, gatewayPort: 0, webPort: 0, ownership: "managed" },
        claude: { installed: false, loggedIn: false, mode: "structured" },
        updatedAt: nowIso,
      })),
    } as never);

    const strategyCalls: SetRoutingStrategyRequest[] = [];
    vi.spyOn(wb, "setRoutingStrategy").mockImplementation(async (_nodeId, req) => {
      strategyCalls.push(req);
      if (req.accountAutoSwitch) {
        const { account, enabled } = req.accountAutoSwitch;
        accountsState = accountsState.map((a) =>
          a.email === account ? { ...a, autoSwitchEnabled: enabled } : a,
        );
        const filtered = (currentRouting.autoSwitchExcluded ?? []).filter(
          (e) => e.account.toLowerCase() !== account.toLowerCase(),
        );
        if (!enabled) filtered.push({ provider: req.accountAutoSwitch.provider, account });
        currentRouting = {
          ...currentRouting,
          revision: `rev-${strategyCalls.length + 1}`,
          autoSwitchExcluded: filtered,
        };
      }
      return currentRouting;
    });

    const view = mount();
    await view.render(
      h(AccountManagerPanel, {
        nodeId: "n1",
        sources: [{ id: "codex", name: "Codex" }],
        quotaSources,
      }),
    );

    await vi.waitFor(() => {
      expect(
        view.el.querySelectorAll('[data-source="codex"] [data-testid="gateway-account-card"]'),
      ).toHaveLength(2);
    });

    const cards = [
      ...view.el.querySelectorAll<HTMLElement>('[data-source="codex"] [data-testid="gateway-account-card"]'),
    ];
    const cardOne = cards[0];
    const cardTwo = cards[1];

    // Check layout: auto-switch row stays outside reset row and actions bar, and 更多/分流 remain clean
    const autoRowOne = cardOne.querySelector('[data-testid="account-auto-switch-row"]')!;
    const resetRowOne = cardOne.querySelector('[data-testid="account-reset-card-row"]')!;
    const actionsOne = cardOne.querySelector('[data-testid="account-card-actions"]')!;
    expect(autoRowOne).toBeTruthy();
    expect(resetRowOne).toBeTruthy();
    expect(actionsOne.contains(autoRowOne)).toBe(false);
    expect(autoRowOne.compareDocumentPosition(resetRowOne) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(resetRowOne.compareDocumentPosition(actionsOne) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const directBtns = [...actionsOne.children].filter((el) => el.tagName === "BUTTON");
    expect(directBtns.map((b) => b.textContent?.trim())).toEqual(["更多", "分流"]);

    // Vendor master switch is OFF -> cards still retain independent values, stay enabled, and show hint
    expect(autoRowOne.textContent).toContain("厂商总开关已关");
    const toggleOne = cardOne.querySelector<HTMLButtonElement>('[data-testid="account-auto-switch-toggle"]')!;
    const toggleTwo = cardTwo.querySelector<HTMLButtonElement>('[data-testid="account-auto-switch-toggle"]')!;
    expect(toggleOne.disabled).toBe(false);
    expect(toggleOne.getAttribute("aria-checked")).toBe("true");
    expect(toggleOne.getAttribute("aria-label")).toBe("Codex One 参与自动换号");

    expect(toggleTwo.disabled).toBe(false);
    expect(toggleTwo.getAttribute("aria-checked")).toBe("false");
    expect(toggleTwo.getAttribute("aria-label")).toBe("Codex Two 参与自动换号");

    const accountsReadsBefore = gatewayAccountsSpy.mock.calls.length;
    expect(loadRoutingSpy).toHaveBeenCalled();

    // Disable auto-switch on Codex One -> poolRemoved remains false!
    await act(async () => toggleOne.click());
    await vi.waitFor(() => expect(strategyCalls).toHaveLength(1));
    expect(strategyCalls[0]).toEqual({
      engine: "codex",
      accountAutoSwitch: { provider: "codex", account: "codex-one@example.test", enabled: false },
      revision: "rev-1",
    });
    await vi.waitFor(() => {
      expect(gatewayAccountsSpy.mock.calls.length).toBeGreaterThan(accountsReadsBefore);
      expect(toggleOne.getAttribute("aria-checked")).toBe("false");
    });

    // Pool membership toggle remains strictly independent and enabled ("poolRemoved" stays false)
    expect(cardOne.getAttribute("data-pool-removed")).toBe("false");
    const poolToggleOne = cardOne.querySelector<HTMLButtonElement>('[data-testid="account-pool-toggle"]')!;
    expect(poolToggleOne.getAttribute("aria-checked")).toBe("true");
  });

  it("3. ThreadAccountSwitchRow unlocks manual switch for removed/off/autoSwitchExcluded/paused/cooldown/exhausted accounts, blocks invalid auth & apikey, and switches Devin CLI accounts cleanly", async () => {
    const futureIso = new Date(Date.now() + 120_000).toISOString();
    vi.spyOn(wb, "loadGatewayRouting").mockResolvedValue(
      makeRoutingBase({
        vendorAutoSwitch: { codex: false },
        poolExcluded: [{ provider: "factory", account: "removed@example.test" }],
        autoSwitchExcluded: [{ provider: "factory", account: "noauto@example.test" }],
        lennyPausedSources: ["warp"],
        lennyCooldowns: [
          {
            key: "k-cd",
            source: "factory",
            accountId: "cool@example.test",
            tier: "quota_exhausted",
            reason: "429",
            untilAt: futureIso,
          },
        ],
      }),
    );

    const quotasSpy = vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({
      at: nowIso,
      machine: makeMachine(),
      sources: [
        {
          id: "factory",
          name: "Factory",
          kind: "lenny",
          health: "ok",
          remainingPct: 60,
          pools: [],
          accounts: [
            { id: "current@example.test", label: "current@example.test", available: true, state: "ready", servablePct: 80, windows: [] },
            { id: "removed@example.test", label: "removed@example.test", available: false, state: "off", servablePct: 70, windows: [] },
            { id: "noauto@example.test", label: "noauto@example.test", available: true, state: "ready", servablePct: 65, windows: [] },
            { id: "cool@example.test", label: "cool@example.test", available: false, state: "cooldown", servablePct: 40, windows: [] },
            { id: "exhausted@example.test", label: "exhausted@example.test", available: false, state: "exhausted", servablePct: 0, windows: [] },
            { id: "reauth@example.test", label: "reauth@example.test", available: false, state: "needsLogin", needsReauth: true, authState: "expired", windows: [] },
          ],
        },
        {
          id: "warp",
          name: "Warp",
          kind: "lenny",
          health: "paused",
          remainingPct: 50,
          pools: [],
          accounts: [
            { id: "paused@example.test", label: "paused@example.test", available: false, state: "ready", servablePct: 55, windows: [] },
          ],
        },
        {
          id: "apikey:openai",
          name: "API Key",
          kind: "lenny",
          health: "ok",
          remainingPct: null,
          pools: [],
          accounts: [
            { id: "key-1", label: "key-1", available: true, state: "ready", windows: [] },
          ],
        },
        {
          id: "devin",
          name: "Devin",
          kind: "lenny",
          health: "ok",
          remainingPct: 75,
          pools: [],
          accounts: [
            { id: "devin-user@example.test", label: "devin-user@example.test", available: true, state: "ready", servablePct: 80, windows: [] },
            { id: "devin-alt@example.test", label: "devin-alt@example.test", available: false, state: "off", servablePct: 70, windows: [] },
          ],
        },
      ],
    });

    const switchSpy = vi.spyOn(wb, "switchThreadAccount").mockResolvedValue({
      thread: {
        threadId: "t-lenny",
        projectId: "p1",
        entryId: "lenny",
        title: "Lenny Thread",
        status: "idle",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
      },
      previousAccount: "current@example.test",
      account: "removed@example.test",
      mode: "lenny_thread_override",
    });

    const lennyView = mount();
    await lennyView.render(
      h(
        QuotaProvider,
        null,
        h(ThreadAccountSwitchRow, {
          nodeId: "n1",
          threadId: "t-lenny",
          entryId: "lenny",
          threadStatus: "idle",
          currentAccount: "factory:current@example.test",
        }),
      ),
    );

    await act(async () => {
      lennyView.el.querySelector<HTMLButtonElement>('[data-testid="thread-account-switch-btn"]')!.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);
    });

    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const findItem = (prefix: string) => items.find((b) => b.textContent?.includes(prefix))!;

    const currentBtn = findItem("cu***t@example.test");
    const removedBtn = findItem("re***d@example.test");
    const noAutoBtn = findItem("no***o@example.test");
    const coolBtn = findItem("co***l@example.test");
    const exhaustedBtn = findItem("ex***d@example.test");
    const pausedBtn = findItem("pa***d@example.test");
    const reauthBtn = findItem("re***h@example.test");
    const apiKeyBtn = findItem("key-1");

    expect(currentBtn.disabled).toBe(true);

    // Highest manual switch authority: removed, no-auto-switch, cooldown, exhausted, paused are ALL clickable!
    expect(removedBtn.disabled).toBe(false);
    expect(removedBtn.textContent).toContain("已移出");

    expect(noAutoBtn.disabled).toBe(false);
    expect(noAutoBtn.textContent).toContain("不自动换");

    expect(coolBtn.disabled).toBe(false);
    expect(coolBtn.textContent).toContain("冷却中");

    expect(exhaustedBtn.disabled).toBe(false);
    expect(exhaustedBtn.textContent).toContain("0%");

    expect(pausedBtn.disabled).toBe(false);
    expect(pausedBtn.textContent).toContain("已暂停");

    // Invalid auth & API key pools remain disabled
    expect(reauthBtn.disabled).toBe(true);
    expect(reauthBtn.textContent).toContain("需重登");
    expect(apiKeyBtn.disabled).toBe(true);

    // Clicking removed account triggers manual switch successfully
    await act(async () => removedBtn.click());
    expect(switchSpy).toHaveBeenCalledWith("n1", "t-lenny", "factory:removed@example.test");

    // Verify Devin official CLI ("devin" and "devin-cli") lists Devin pool accounts and switches via clean_session_bootstrap
    for (const devinEntry of ["devin", "devin-cli"] as const) {
      quotasSpy.mockClear();
      switchSpy.mockClear();
      switchSpy.mockResolvedValueOnce({
        thread: {
          threadId: `t-${devinEntry}`,
          projectId: "p1",
          entryId: devinEntry,
          title: "Devin Thread",
          status: "idle",
          archived: false,
          originKind: "user",
          queuedCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastActivityAt: nowIso,
        },
        previousAccount: "devin-user@example.test",
        account: "devin-alt@example.test",
        mode: "clean_session_bootstrap",
      });

      const devinView = mount();
      await devinView.render(
        h(
          QuotaProvider,
          null,
          h(ThreadAccountSwitchRow, {
            nodeId: "n1",
            threadId: `t-${devinEntry}`,
            entryId: devinEntry,
            threadStatus: "idle",
            currentAccount: "devin-user@example.test",
          }),
        ),
      );

      expect(devinView.el.querySelector('[data-testid="devin-official-cli-notice"]')).toBeNull();

      await act(async () => {
        devinView.el.querySelector<HTMLButtonElement>('[data-testid="thread-account-switch-btn"]')!.click();
      });
      await vi.waitFor(() => {
        expect(document.querySelectorAll('[role="menuitem"]').length).toBe(2);
      });

      expect(quotasSpy).toHaveBeenCalledWith("n1");
      expect(document.querySelector('[data-testid="devin-official-cli-popover"]')).toBeNull();
      const devinItems = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const currentDevin = devinItems.find((b) => b.textContent?.includes("de***r@example.test"))!;
      const altDevin = devinItems.find((b) => b.textContent?.includes("de***t@example.test"))!;
      expect(currentDevin.disabled).toBe(true);
      expect(altDevin.disabled).toBe(false);

      await act(async () => altDevin.click());
      expect(switchSpy).toHaveBeenCalledWith("n1", `t-${devinEntry}`, "devin-alt@example.test");
    }
  });
});
