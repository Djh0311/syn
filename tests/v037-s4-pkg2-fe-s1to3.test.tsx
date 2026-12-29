// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

import * as store from "../src/renderer/store/workbenchStore";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import { clearResourceStore, readResource } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import {
  matchRenewalSource,
  normalizeRenewalGatewayKey,
  resolveRenewalCardPrimaryDisplay,
} from "../src/renderer/features/capabilities/RenewalParts";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { resolveNodeRecentTurns } from "../src/renderer/features/usage/usageHelpers";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { openHtmlPreviewInBrowser } from "../src/renderer/widgets/htmlPreviewLink";
import { ensureTestStorage } from "./testStorage";

const NOW_ISO = "2026-12-12T08:00:00.000Z";

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

function makeMachine(id: string, displayName: string): P.KernelSnapshot["machine"] {
  return {
    machineId: id,
    hostname: `${id}.example.test`,
    displayName,
    osKind: "linux",
  };
}

function makeSnapshot(nodeId: string, label: string, extra: Partial<P.KernelSnapshot> = {}): P.KernelSnapshot {
  return P.KernelSnapshot.parse({
    epoch: `ep-${nodeId}`,
    seq: 1,
    machine: makeMachine(nodeId, label),
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        defaultModelId: "gemini-4-hydrogen",
        models: [{ modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", enabled: true }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      {
        projectId: "p1",
        machineId: nodeId,
        name: "Demo",
        cwd: "/tmp/demo",
        isSystem: false,
        archived: false,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ],
    threads: [],
    bots: [],
    schedules: [],
    pendingApprovals: [],
    pendingGavels: [],
    touchedFilesByThread: {},
    ...extra,
  });
}

function makeRenewalsPayload(overrides?: Partial<P.RenewalsPayload>): P.RenewalsPayload {
  return {
    initialized: true,
    docPath: "续费与成本台账.md",
    updatedAt: NOW_ISO,
    summary: {
      monthlyFixedCny: 0,
      monthlyFixedUsd: 40,
      activeCreditUsd: 88.5,
      activeCreditCny: 0,
      redCount: 2,
      yellowCount: 0,
      greenCount: 0,
      missingP0Count: 0,
      totalCount: 2,
      pendingConfirmCount: 0,
      anomalyCount: 0,
      lowBalanceCount: 0,
    },
    redAlerts: [],
    yellowWindow: [],
    greenAudit: [],
    anomalies: [],
    pendingConfirmItems: [],
    parseAnomalies: [],
    items: [
      {
        id: "ren-a",
        category: "AI订阅额度",
        name: "订阅 A",
        purpose: "主力研发",
        cycle: "月付",
        costRaw: "$20 / 月",
        nextDueDate: "2026-12-15",
        method: "自动扣款",
        risk: "P0",
        notes: "",
        daysUntil: 3,
        missingDate: false,
        lowBalance: false,
        alertLevel: "red",
        alertReason: "3 天后到期",
        canQuickRenew: true,
        anomalies: [],
        monthlyCostCny: 0,
        monthlyCostUsd: 20,
        creditAmountCny: 0,
        creditAmountUsd: 0,
      },
      {
        id: "ren-b",
        category: "AI订阅额度",
        name: "订阅 B",
        purpose: "备用通道",
        cycle: "月付",
        costRaw: "$20 / 月",
        nextDueDate: "2026-12-16",
        method: "自动扣款",
        risk: "P0",
        notes: "",
        daysUntil: 4,
        missingDate: false,
        lowBalance: false,
        alertLevel: "red",
        alertReason: "4 天后到期",
        canQuickRenew: true,
        anomalies: [],
        monthlyCostCny: 0,
        monthlyCostUsd: 20,
        creditAmountCny: 0,
        creditAmountUsd: 0,
      },
    ],
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("v0.3.7 Stage 4 PKG-2 — Frontend Store & Stations 1~3", () => {
  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    clearResourceStore();
    clearQuotaStore();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    store.useWorkbench.setState(
      {
        ...initialState,
        nodes: {
          "n-1": {
            config: {
              nodeId: "n-1",
              label: "主机 A",
              baseUrl: "http://127.0.0.1:18940",
              token: "tok-1",
              isLocal: true,
            },
            status: "online",
            snapshot: makeSnapshot("n-1", "主机 A"),
          },
        },
      },
      true,
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.replaceChildren();
    localStorage.clear();
    clearResourceStore();
    clearQuotaStore();
    resetSharedInboxCacheForTest();
    store.connections.clear();
    store.useWorkbench.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("P1-02: RenewalsView concurrent optimistic writes (B resolves first, A rejects later) preserve B in UI and resourceStore", async () => {
    const initial = makeRenewalsPayload();
    const afterB: P.RenewalsPayload = {
      ...initial,
      items: initial.items.map((it) =>
        it.id === "ren-b"
          ? { ...it, nextDueDate: "2027-01-16", daysUntil: 35, alertLevel: "green", alertReason: null }
          : it,
      ),
    };

    let serverState = initial;
    let rejectA!: (err: unknown) => void;
    let resolveB!: (p: P.RenewalsPayload) => void;
    const promiseA = new Promise<P.RenewalsPayload>((_res, rej) => {
      rejectA = rej;
    });
    const promiseB = new Promise<P.RenewalsPayload>((res) => {
      resolveB = res;
    });

    vi.spyOn(store, "usePageNode").mockReturnValue({
      nodeId: "n-1",
      online: [{ config: { nodeId: "n-1", label: "主机 A", baseUrl: "http://127.0.0.1:18940", token: "tok-1", isLocal: true }, status: "online" } as never],
      nodes: [],
      choose: vi.fn(),
    });
    vi.spyOn(store, "getRenewals").mockImplementation(async () => serverState);
    vi.spyOn(nodeConn, "client").mockReturnValue({
      request: vi.fn().mockResolvedValue({ items: [], errors: [], updatedAt: NOW_ISO }),
    } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      request: vi.fn().mockResolvedValue({ items: [], errors: [], updatedAt: NOW_ISO }),
    } as never);

    vi.spyOn(store, "markRenewalRenewed").mockImplementation(async (_nid, id) => {
      if (id === "ren-a") return promiseA;
      return promiseB;
    });

    await act(async () => root.render(h(RenewalsView)));
    await flush();

    // Trigger A first, then B concurrently while A is still in-flight
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="renewal-mark-renewed-ren-a"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="renewal-mark-renewed-ren-b"]')?.click();
    });

    // B resolves first with server-authoritative payload
    serverState = afterB;
    await act(async () => {
      resolveB(afterB);
    });
    await flush();
    expect(host.querySelector('[data-renewal-id="ren-b"]')?.textContent).toContain("剩 35 天");

    // A rejects second -> must NOT overwrite B with stale S0 snapshot!
    await act(async () => {
      rejectA(new RemoteHttpError(500, "模拟写入失败"));
    });
    await flush();

    // UI preserves B's committed result and restores A to unrenewed state
    expect(host.querySelector('[data-renewal-id="ren-b"]')?.textContent).toContain("剩 35 天");
    expect(host.querySelector('[data-renewal-id="ren-a"]')?.textContent).toContain("剩 3 天");

    // resourceStore at current overviewVersion holds B's committed data (never stale S0)
    const ver = store.useWorkbench.getState().overviewVersion;
    const cached = readResource<P.RenewalsPayload>("n-1", "renewals", ver, "http://127.0.0.1:18940");
    expect(cached?.data.items.find((x) => x.id === "ren-b")?.nextDueDate).toBe("2027-01-16");
    expect(cached?.data.items.find((x) => x.id === "ren-a")?.nextDueDate).toBe("2026-12-15");
  });

  it("P1-07: RenewalParts normalizes [gw:antigravity/...] anchors strictly and RenewalsView renders live G4 balance & probe expiry", async () => {
    expect(normalizeRenewalGatewayKey("antigravity/user@example.com")).toBe("agy/user@example.com");
    expect(normalizeRenewalGatewayKey("agy:user@example.com")).toBe("agy/user@example.com");

    const sources: P.OpsRenewalSourceItem[] = [
      {
        id: "gateway:quota:agy:user@example.com",
        key: "agy/user@example.com",
        label: "AGY (user@example.com)",
        sourceKind: "gateway",
        status: "ok",
        resetAt: "2026-12-20T00:00:00.000Z",
        updatedAt: NOW_ISO,
      },
      {
        id: "gateway:quota:codex:acct-1",
        key: "codex:acct-1",
        label: "Codex (acct-1)",
        sourceKind: "gateway",
        status: "ok",
        updatedAt: NOW_ISO,
      },
      {
        id: "live:g4",
        key: "g4",
        label: "G4 算力账户",
        sourceKind: "live",
        status: "ok",
        balance: 88.5,
        currency: "USD",
        updatedAt: NOW_ISO,
      },
      {
        id: "probe:cert:edge.example.test",
        key: "edge.example.test",
        label: "edge.example.test 证书/域名",
        sourceKind: "probe",
        status: "ok",
        expiresAt: "2027-01-20T00:00:00.000Z",
        updatedAt: NOW_ISO,
      },
    ];

    const baseItem: P.RenewalItem = {
      id: "r1",
      category: "AI订阅额度",
      name: "完全改名后的账号",
      purpose: "",
      cycle: "月付",
      costRaw: "$20 / 月",
      nextDueDate: "待补",
      method: "自动扣款",
      risk: "P0",
      notes: "[gw:antigravity/user@example.com] 主力号",
      daysUntil: null,
      missingDate: true,
      lowBalance: false,
      alertLevel: "none",
      alertReason: null,
      canQuickRenew: false,
      anomalies: [],
      monthlyCostCny: 0,
      monthlyCostUsd: 20,
      creditAmountCny: 0,
      creditAmountUsd: 0,
    };

    // Renamed item with [gw:antigravity/...] still matches agy/user@example.com (and colon variant)
    expect(matchRenewalSource(baseItem, sources)?.id).toBe("gateway:quota:agy:user@example.com");
    expect(
      matchRenewalSource(
        baseItem,
        sources.map((s) => (s.key === "agy/user@example.com" ? { ...s, key: "agy:user@example.com" } : s)),
      )?.id,
    ).toBe("gateway:quota:agy:user@example.com");

    // Unmatched [gw:...] anchor NEVER falls back to substring guessing even when name contains "g4"
    expect(
      matchRenewalSource(
        { ...baseItem, name: "g4 edge.example.test", notes: "[gw:antigravity/deleted@example.com]" },
        sources,
      ),
    ).toBeUndefined();

    // Non-anchored "g400" does not false-match live g4
    expect(
      matchRenewalSource({ ...baseItem, name: "g400 算力", notes: "" }, sources),
    ).toBeUndefined();

    // Live G4 card primary display shows live balance; resetAt fills missing due date
    const g4Item: P.RenewalItem = { ...baseItem, id: "r-g4", name: "G4 算力池", notes: "", costRaw: "待补" };
    const matchedG4 = matchRenewalSource(g4Item, sources);
    expect(matchedG4?.id).toBe("live:g4");
    expect(resolveRenewalCardPrimaryDisplay(g4Item, matchedG4, Date.parse(NOW_ISO)).primary).toBe("余额 USD 88.50");
    expect(resolveRenewalCardPrimaryDisplay(baseItem, sources[0], Date.parse(NOW_ISO)).countdownText).toContain("2026-12-20");

    // Render RenewalsView and verify Tier 2 directly displays live G4 balance
    const payload = makeRenewalsPayload({ items: [g4Item, baseItem] });
    vi.spyOn(store, "usePageNode").mockReturnValue({
      nodeId: "n-1",
      online: [{ config: { nodeId: "n-1", label: "主机 A", baseUrl: "http://127.0.0.1:18940", token: "tok-1", isLocal: true }, status: "online" } as never],
      nodes: [],
      choose: vi.fn(),
    });
    vi.spyOn(store, "getRenewals").mockResolvedValue(payload);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      request: vi.fn().mockResolvedValue({ items: sources, errors: [], updatedAt: NOW_ISO }),
    } as never);

    await act(async () => root.render(h(RenewalsView)));
    await flush();
    const g4Tier2 = host.querySelector('[data-renewal-id="r-g4"] [data-testid="renewal-tier-2"]');
    expect(g4Tier2?.textContent).toContain("余额 USD 88.50");
  });

  it("P1-03: UnifiedInboxPane uncontrolled ack -> /api/inbox refetch -> Cmd+Z awaits /unack & refetch before showing toast, and never lies on error", async () => {
    const alertItem: P.InboxItem = {
      id: "ua-real-1",
      nodeId: "n-1",
      group: "reminders",
      sourceKind: "unified_alert",
      sourceLabel: "运维",
      severity: "warn",
      title: "测试真实告警撤销",
      summary: "待确认告警",
      timestamp: Date.parse(NOW_ISO),
      alertId: "ua-real-1",
      payload: {
        kind: "unified_alert",
        alert: {
          id: "ua-real-1",
          source: "ops",
          severity: "warn",
          title: "测试真实告警撤销",
          summary: "待确认告警",
          status: "active",
        },
      },
    };
    // [已废止简报 → 共享晨报决定 → V4 保留共享作用域和不可撤销操作]
    const morningItem: P.InboxItem = {
      id: "morning:br-1", nodeId: "n-1", sharedScope: true, group: "decisions",
      sourceKind: "morning_decision", sourceLabel: "晨报", severity: "info",
      title: "晨报决定", summary: "不可撤销操作", timestamp: NOW_ISO,
      payload: { kind: "morning_decision", morningItem: { decisionId: "br-1", text: "确认", projectName: "Syn" } },
    };

    let activeItems: P.InboxItem[] = [alertItem, morningItem];
    let resolveUnack!: () => void;
    let rejectUnack!: (err: unknown) => void;
    let resolveInboxRefetch!: (r: P.InboxResponse) => void;
    let holdInboxRefetch = false;
    let unackAttempt = 0;

    const getInbox = vi.fn().mockImplementation(async () => {
      const makeResp = (items: P.InboxItem[]): P.InboxResponse =>
        ({
          revision: `rev-${items.length}`,
          generatedAt: NOW_ISO,
          nodeId: "n-1",
          items,
          counts: { total: items.length, blocked: 0, decisions: 0, reminders: items.length, critical: 0, warn: items.length, info: 0 },
          sourceErrors: [],
        }) as unknown as P.InboxResponse;
      if (holdInboxRefetch) {
        return new Promise<P.InboxResponse>((res) => {
          resolveInboxRefetch = res;
        });
      }
      return makeResp(activeItems);
    });
    const ackAlert = vi.fn().mockImplementation(async (id: string) => {
      activeItems = activeItems.filter((it) => it.id !== id);
      return { ok: true };
    });
    const decideMorningItem = vi.spyOn(store, "decideMorningItem").mockImplementation(async () => {
      activeItems = activeItems.filter((it) => it.id !== morningItem.id);
      return { alreadyDecided: true } as never;
    });
    const request = vi.fn().mockImplementation(async (apiPath: string) => {
      if (apiPath === "/api/alerts/ua-real-1/unack") {
        unackAttempt += 1;
        if (unackAttempt === 1) {
          return new Promise((_res, rej) => {
            rejectUnack = rej;
          });
        }
        return new Promise<Record<string, unknown>>((res) => {
          resolveUnack = () => {
            activeItems = [alertItem, ...activeItems];
            res({ ok: true });
          };
        });
      }
      return {};
    });

    vi.spyOn(store, "governanceClient").mockReturnValue({
      getInbox,
      ackAlert,
      request,
    } as unknown as ReturnType<typeof store.governanceClient>);

    await act(async () => root.render(h(UnifiedInboxPane, { nodeId: "n-1" })));
    await flush();

    // [简报归档 → 同步已处理决定不允许撤销 → MorningDecisionDetail 的 alreadyDecided]
    await act(async () => {
      host.querySelector<HTMLElement>('[data-inbox-row="morning:br-1"]')?.click();
    });
    await flush();
    await act(async () => {
      const input = host.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "确认");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="todo-decision-submit-btn"]')!.click(); });
    await flush();
    expect(decideMorningItem).toHaveBeenCalledWith("n-1", expect.objectContaining({ decisionId: "br-1", decision: "确认" }));
    expect(host.querySelector('[data-testid="todo-undo-btn"]')).toBeNull();

    // Click "知道了" on alertItem -> removes from server & refetches /api/inbox
    await act(async () => {
      host.querySelector<HTMLElement>('[data-inbox-row="ua-real-1"]')?.click();
    });
    await flush();
    const inboxCallsBeforeAck = getInbox.mock.calls.length;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="alert-ack-btn"]')?.click();
    });
    await flush();
    expect(ackAlert).toHaveBeenCalledWith("ua-real-1");
    expect(getInbox.mock.calls.length).toBeGreaterThan(inboxCallsBeforeAck);
    expect(host.querySelector('[data-inbox-row="ua-real-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="todo-undo-btn"]')).toBeTruthy();

    // First Cmd+Z attempt: /unack rejects -> MUST NOT show "已撤销" and item remains absent
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    await flush();
    expect(request).toHaveBeenCalledWith("/api/alerts/ua-real-1/unack", expect.anything(), expect.objectContaining({ method: "POST" }));
    await act(async () => {
      rejectUnack(new RemoteHttpError(500, "撤销接口异常"));
    });
    await flush();
    expect(host.querySelector('[data-testid="todo-undo-toast"]')?.textContent).not.toContain("已撤销");
    expect(host.querySelector('[data-inbox-row="ua-real-1"]')).toBeNull();

    // Second Cmd+Z attempt: hold /api/inbox refetch to prove "已撤销" waits until refetch restores item
    holdInboxRefetch = true;
    const inboxCallsBeforeUndo = getInbox.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    await flush();
    await act(async () => {
      resolveUnack();
    });
    await flush();
    expect(getInbox.mock.calls.length).toBeGreaterThan(inboxCallsBeforeUndo);
    expect(host.querySelector('[data-testid="todo-undo-toast"]')?.textContent).not.toContain("已撤销");

    // Now /api/inbox refetch completes with ua-real-1 restored -> "已撤销" toast appears and item returns
    holdInboxRefetch = false;
    await act(async () => {
      resolveInboxRefetch({
        revision: "rev-restored",
        generatedAt: NOW_ISO,
        nodeId: "n-1",
        items: [alertItem],
        counts: { total: 1, blocked: 0, decisions: 0, reminders: 1, critical: 0, warn: 1, info: 0 },
        sourceErrors: [],
      } as unknown as P.InboxResponse);
    });
    await flush();
    expect(host.querySelector('[data-inbox-row="ua-real-1"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-testid="todo-undo-toast"]')?.textContent).toContain("已撤销");
  });

  it("P1-05 + P2-09 + P2-02: UsageView isolates recentTurns by node, keeps models refresh working 3x, and dedupes concurrent gatewayQuotas", async () => {
    const quotaA: P.GatewayQuotasResponse = P.GatewayQuotasResponse.parse({
      at: NOW_ISO,
      machine: makeMachine("n-1", "主机 A"),
      sources: [
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          stale: false,
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "acct-shared@example.com", label: "账号 A", state: "ready", available: true, stale: false, windows: [] },
          ],
        },
      ],
    });
    const quotaB: P.GatewayQuotasResponse = P.GatewayQuotasResponse.parse({
      at: NOW_ISO,
      machine: makeMachine("n-2", "主机 B"),
      sources: [
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          stale: false,
          remainingPct: 60,
          pools: [],
          accounts: [
            { id: "acct-shared@example.com", label: "账号 B", state: "ready", available: true, stale: false, windows: [] },
          ],
        },
      ],
    });

    const summaryFor = (nodeId: string, threadId: string): P.UsageSummaryResponse =>
      P.UsageSummaryResponse.parse({
        range: "7d",
        generatedAt: NOW_ISO,
        machine: makeMachine(nodeId, nodeId),
        pricingNote: "",
        overview: {
          totals: {
            totalTokens: 1000,
            cachedInputTokens: 0,
            uncachedInputTokens: 500,
            cacheCreationTokens: 0,
            outputTokens: 500,
            reasoningTokens: 0,
            cacheSavingsUsd: 0,
            estimatedUsd: 1,
            conversations: 1,
          },
          providers: [],
          series: [],
          byModel: [],
          byDate: [],
        },
        projects: [],
        scanMeta: { filesScanned: 1, cachedFiles: 1, agySkippedConflicts: 0, elapsedMs: 1, partial: false, pendingFiles: 0 },
        ledger: {
          totalTurns: 1,
          measuredTurns: 1,
          unknownTurns: 0,
          estimatedUsd: 1,
          byProvider: {},
          byAccount: {},
          byModel: {},
          recentTurns: [
            {
              id: `turn-${nodeId}`,
              recordedAt: NOW_ISO,
              threadId,
              projectId: "p1",
              entryId: "agy",
              provider: "agy",
              model: "gemini-4-hydrogen",
              effort: null,
              account: "acct-shared@example.com",
              accountAlias: null,
              accountWhy: null,
              routeSource: "agy",
              failoverFrom: null,
              usageStatus: "measured",
              inputTokens: 500,
              outputTokens: 500,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 1000,
              unitPrice: null,
              estimatedUsd: 1,
              durationMs: 120,
              status: "ok",
              retryCount: 0,
            },
          ],
        },
      });

    store.useWorkbench.setState(
      {
        ...initialState,
        nodes: {
          "n-1": {
            config: { nodeId: "n-1", label: "主机 A", baseUrl: "http://127.0.0.1:18940", token: "tok-1", isLocal: true },
            status: "online",
            snapshot: makeSnapshot("n-1", "主机 A", {
              threads: [
                P.ConversationThreadRecord.parse({
                  threadId: "th-node-a",
                  projectId: "p1",
                  entryId: "agy",
                  modelId: "gemini-4-hydrogen",
                  title: "A 机器线程",
                  status: "running",
                  archived: false,
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                  lastActivityAt: NOW_ISO,
                  lastRouteAttribution: { source: "agy", account: "acct-shared@example.com", alias: "账号 A", why: "路由" },
                }),
              ],
            }),
          },
          "n-2": {
            config: { nodeId: "n-2", label: "主机 B", baseUrl: "http://100.64.0.2:18940", token: "tok-2", isLocal: false },
            status: "online",
            snapshot: makeSnapshot("n-2", "主机 B", {
              threads: [
                P.ConversationThreadRecord.parse({
                  threadId: "th-node-b",
                  projectId: "p1",
                  entryId: "agy",
                  modelId: "gemini-4-hydrogen",
                  title: "B 机器线程",
                  status: "running",
                  archived: false,
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                  lastActivityAt: NOW_ISO,
                  lastRouteAttribution: { source: "agy", account: "acct-shared@example.com", alias: "账号 B", why: "路由" },
                }),
              ],
            }),
          },
        },
      },
      true,
    );

    const quotaCallsByNode: Record<string, number> = { "n-1": 0, "n-2": 0 };
    const routingCalls: string[] = [];
    const clientFor = (nid: string): RemoteKernelClient =>
      ({
        gatewayQuotas: vi.fn().mockImplementation(async () => {
          quotaCallsByNode[nid] = (quotaCallsByNode[nid] ?? 0) + 1;
          return nid === "n-1" ? quotaA : quotaB;
        }),
        gatewayRouting: vi.fn().mockImplementation(async () => {
          routingCalls.push(nid);
          return {
            at: NOW_ISO,
            revision: `r-${routingCalls.length}`,
            machine: makeMachine(nid, nid),
            canChange: true,
            canArrangeAccounts: true,
            claudeNote: "",
            agy: {
              strategy: "rotate",
              accounts: [{ user: "acct-shared@example.com", name: "acct-shared", first: true, pos: 1, state: "ok", left: 80, bound: 1, today: 1, week: 2 }],
            },
            codex: { strategy: "rotate", accounts: [] },
            lenny: { routing: "rotate", affinity: "sticky", groups: 0, multi: 0, mixed: false, sources: [] },
            models: [],
            mcpConnections: [],
          };
        }),
        gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
        getRenewals: vi.fn().mockResolvedValue(makeRenewalsPayload({ items: [] })),
        usage: vi.fn().mockImplementation(async (range: string) =>
          summaryFor(nid, nid === "n-1" ? "th-node-a" : "th-node-b"),
        ),
        invokeCapability: vi.fn().mockResolvedValue({ idempotentReplay: false, result: { providers: [] } }),
      }) as unknown as RemoteKernelClient;

    store.connections.set("n-1", { client: clientFor("n-1"), socket: { start() {}, dispose() {} } as never });
    store.connections.set("n-2", { client: clientFor("n-2"), socket: { start() {}, dispose() {} } as never });

    // P2-02: Mount QuotaProvider + FloatingQuotaRings + UsageView concurrently -> each node's underlying gatewayQuotas runs only ONCE
    await act(async () =>
      root.render(
        h(QuotaProvider, null, h(FloatingQuotaRings, { onOpenUsage: vi.fn() }), h(UsageView)),
      ),
    );
    await flush();
    expect(quotaCallsByNode["n-1"]).toBe(1);
    expect(quotaCallsByNode["n-2"]).toBe(1);

    // P1-05: resolveNodeRecentTurns never falls back to summaries[0] when target machine is absent
    const sA = summaryFor("n-1", "th-node-a");
    const sB = summaryFor("n-2", "th-node-b");
    expect(resolveNodeRecentTurns([sA], "n-2")).toBeUndefined();
    expect(resolveNodeRecentTurns([sA], undefined)).toBeUndefined();
    expect(resolveNodeRecentTurns([sA, sB], "n-2")?.map((t) => t.threadId)).toEqual(["th-node-b"]);

    // Filter main usage to n-1, switch account node corner switcher to n-2
    localStorage.setItem("syn-ui:usage-machine", JSON.stringify("n-1"));
    localStorage.setItem("syn-ui:usage-account-node", JSON.stringify("n-2"));
    await act(async () => root.render(h(UsageView)));
    await flush();
    const accountPanelText = host.querySelector('[data-testid="usage-accounts-stage"]')?.textContent ?? "";
    expect(accountPanelText).not.toContain("A 机器线程");
    expect(accountPanelText).not.toContain("对话 n-1");

    // P2-09: Switch to「全部模型」and click refresh 3 times -> ModelSwitchboardView reloads every time
    const modelsTabBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "全部模型")!;
    await act(async () => modelsTabBtn.click());
    await flush();
    const routingCallsBefore = routingCalls.length;
    const refreshBtn = host.querySelector<HTMLButtonElement>('button[title="重新读取最新数据"]')!;
    for (let i = 0; i < 3; i++) {
      await act(async () => refreshBtn.click());
      await flush();
    }
    expect(routingCalls.length - routingCallsBefore).toBe(3);
  });

  it("P2-01 & P2-03: htmlPreviewLink forbids bare 401 request without paired local node, and unifiedInbox trusts backend projection", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const reqSpy = vi.spyOn(RemoteKernelClient.prototype, "request").mockRejectedValue(
      Object.assign(new RemoteHttpError(403, "Forbidden"), { status: 403 }),
    );
    const origDesktop = window.synDesktop;
    window.synDesktop = { platform: "darwin", openExternal: vi.fn() } as unknown as typeof origDesktop;

    store.useWorkbench.setState({
      nodes: {
        "remote-only": {
          config: { nodeId: "remote-only", label: "Linux", baseUrl: "http://100.64.0.9:18940", token: "tok-r", isLocal: false },
          status: "online",
        },
      },
    });

    const { toast } = await import("sonner");
    const toastErrSpy = vi.spyOn(toast, "error");
    const ok = await openHtmlPreviewInBrowser({ nodeId: "remote-only", absPath: "/Users/demo/report.html" });
    expect(ok).toBe(false);
    // Remote 403 triggered 1 call to remote-only, and ZERO bare HTTP calls to 127.0.0.1:18940
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(toastErrSpy).toHaveBeenCalledWith(expect.stringContaining("来源设备未允许预览"));

    window.synDesktop = origDesktop;

    // P2-03: summarizeP0BlockersMultiNode no longer filters using stale snapshot.bots
    const summary = summarizeP0BlockersMultiNode({
      primaryNodeId: "n-1",
      nodes: [
        {
          config: { nodeId: "n-1", label: "主机 A" },
          status: "online",
          snapshot: {
            bots: [{ botId: "b1", mode: "persistent", activeThreadId: "t-other" }],
            threads: [],
            pendingApprovals: [],
            pendingGavels: [],
          },
        },
      ],
      slicesByNode: {
        "n-1": {
          inbox: {
            revision: "r1",
            generatedAt: NOW_ISO,
            nodeId: "n-1",
            items: [
              {
                id: "thread-error:n-1:t-bot-live",
                group: "blocked",
                sourceKind: "thread_error",
                sourceLabel: "报错",
                severity: "critical",
                title: "助手真实报错",
                summary: "失败",
                nodeId: "n-1",
                timestamp: NOW_ISO,
                payload: {
                  kind: "thread_error",
                  thread: { threadId: "t-bot-live", botId: "b1" } as never,
                },
              },
            ],
            counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
            sourceErrors: [],
          },
        },
      },
    });
    expect(summary.threadErrors).toBe(1);
    expect(summary.items.map((x) => x.threadId)).toEqual(["t-bot-live"]);
  });
});
