// @vitest-environment happy-dom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayQuotasResponse, QuotaSource } from "../src/shared/protocol";
import { CANONICAL_BRAND_IDS } from "../src/shared/brandCatalog";
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore, PERSIST_CACHE_PREFIX } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { AlertBanner } from "../src/renderer/ui/AlertBanner";
import { ResetCardModal } from "../src/renderer/widgets/AccountCard/ResetCardModal";
import { UpgradesPanel } from "../src/renderer/features/ops/UpgradesPanel";
import { ensureTestStorage } from "./testStorage";

ensureTestStorage();
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const nowIso = "2026-12-07T08:00:00.000Z";

function makeMachine(machineId: string, displayName: string) {
  return {
    machineId,
    displayName,
    hostname: machineId,
    osKind: "linux" as const,
  };
}

function makeNode(nodeId: string, label: string, isLocal = false) {
  return {
    status: "online" as const,
    config: { nodeId, label, baseUrl: `http://127.0.0.1:${nodeId === "n1" ? 18940 : 18941}`, token: "t", isLocal },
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

function makeSource(id: string, name: string, pct: number, extra: Partial<QuotaSource> = {}): QuotaSource {
  return {
    id,
    name,
    kind: id === "claude" ? "claude" : "agent",
    health: "ok",
    remainingPct: pct,
    bottleneckPct: pct,
    pools: [{ id: "main", label: "主池", remainingPct: pct, resetsAt: "2026-12-14T08:00:00.000Z" }],
    accounts: [{ id: `${id}@example.com`, label: `${id}@example.com`, available: true, state: "ready", nextResetAt: null, windows: [] }],
    summaryWindows: [{ id: "seven_day", label: "7 天", leftPct: pct, resetExpired: false }],
    readAt: nowIso,
    ...extra,
  };
}

function mockUsageSummary(machineId: string, displayName: string) {
  return {
    machine: makeMachine(machineId, displayName),
    range: "7d",
    overview: {
      providers: [],
      series: [],
      byDate: [],
      byAgent: [],
      byProject: [],
      byModel: [],
      topConversations: [],
      totals: { costUsd: 0, estimatedUsd: 0, tokens: 0, conversations: 0 },
    },
    projects: [],
    ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, providers: [], recentTurns: [] },
    renewalComparison: null,
    scanMeta: { partial: false, pendingFiles: 0, filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1, generatedAt: nowIso },
  } as never;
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

describe("v0.2.8 S3 U10 Quota Single-Source Sync, Warp & Multi-Machine", () => {
  it("renders all 7 canonical providers including warp without slicing in FloatingQuotaRings", async () => {
    const sevenSources: QuotaSource[] = [
      makeSource("agy", "AGY", 80),
      makeSource("codex", "Codex", 70),
      makeSource("claude", "Claude", 60),
      makeSource("cursor", "Cursor", 50),
      makeSource("factory", "Factory", 40),
      makeSource("devin", "Devin", 30),
      makeSource("warp", "Warp", 92),
    ];
    expect(CANONICAL_BRAND_IDS).toContain("warp");

    wb.useWorkbench.setState({ nodes: { n1: makeNode("n1", "主力机", true) as never } });
    vi.spyOn(wb, "loadGatewayQuotas").mockResolvedValue({
      machine: makeMachine("n1", "主力机"),
      at: nowIso,
      sources: sevenSources,
    });

    const view = mount();
    await view.render(
      h(
        QuotaProvider,
        null,
        h(FloatingQuotaRings, { onOpenUsage: vi.fn() }),
      ),
    );

    const ringBrands = Array.from(view.el.querySelectorAll('[data-testid="floating-quota-ring"]')).map((el) => el.getAttribute("data-source"));
    expect(ringBrands).toContain("warp");
    expect(ringBrands).toHaveLength(7);

    const warpRing = view.el.querySelector('[data-testid="floating-quota-ring"][data-source="warp"]');
    expect(warpRing?.getAttribute("aria-label")).toContain("92%");
  });

  it("merges Warp logged in only on secondary online machine consistently across FloatingQuotaRings and UsageView", async () => {
    wb.useWorkbench.setState({
      nodes: {
        n1: makeNode("n1", "本机", true) as never,
        n2: makeNode("n2", "备用机", false) as never,
      },
      selected: { nodeId: "n1", threadId: "t-1" },
    });

    vi.spyOn(wb, "loadGatewayQuotas").mockImplementation(async (nodeId) => {
      if (nodeId === "n1") {
        return {
          machine: makeMachine("n1", "本机"),
          at: nowIso,
          sources: [makeSource("codex", "Codex", 65), makeSource("claude", "Claude", 55)],
        };
      }
      return {
        machine: makeMachine("n2", "备用机"),
        at: nowIso,
        sources: [makeSource("warp", "Warp", 88)],
      };
    });
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(mockUsageSummary("n1", "本机"));
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayRouting: vi.fn().mockResolvedValue({ strategy: "priority", accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false, loggedIn: false, mode: "structured" } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    const view = mount();
    await view.render(
      h(
        QuotaProvider,
        null,
        h(FloatingQuotaRings, { onOpenUsage: vi.fn() }),
        h(UsageView),
      ),
    );

    const warpRing = view.el.querySelector('[data-testid="floating-quota-ring"][data-source="warp"]');
    expect(warpRing?.getAttribute("aria-label")).toContain("88%");
    const usageWarp = view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="warp"]');
    expect(usageWarp?.textContent).toContain("88%");
  });

  it("syncs manual refresh and gateway-updated / plugins/collect events instantaneously across FloatingQuotaRings and UsageView", async () => {
    wb.useWorkbench.setState({
      nodes: { n1: makeNode("n1", "主力机", true) as never },
      gatewayRevision: 1,
    });
    let warpPct = 40;
    vi.spyOn(wb, "loadGatewayQuotas").mockImplementation(async () => ({
      machine: makeMachine("n1", "主力机"),
      at: nowIso,
      sources: [makeSource("warp", "Warp", warpPct)],
    }));
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(mockUsageSummary("n1", "主力机"));
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      gatewayAccounts: vi.fn().mockResolvedValue({ accounts: [], error: null }),
      gatewayRouting: vi.fn().mockResolvedValue({ strategy: "priority", accounts: [], error: null }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true }, claude: { installed: false, loggedIn: false, mode: "structured" } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
      gatewayLiveFeed: vi.fn().mockResolvedValue({ events: [] }),
    } as never);

    const view = mount();
    await view.render(
      h(QuotaProvider, null, h(FloatingQuotaRings, { onOpenUsage: vi.fn() }), h(UsageView)),
    );

    expect(view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="warp"]')?.textContent).toContain("40%");

    // 1. Refresh on FloatingQuotaRings immediately updates UsageView without waiting 45s
    warpPct = 95;
    const refreshBtn = view.el.querySelector<HTMLButtonElement>('[aria-label="刷新实时额度"]')!;
    await act(async () => {
      refreshBtn.click();
    });
    await act(async () => {});
    expect(view.el.querySelector('[data-testid="floating-quota-ring"][data-source="warp"]')?.getAttribute("aria-label")).toContain("95%");
    expect(view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="warp"]')?.textContent).toContain("95%");

    // 2. gateway-updated WS event (emitted when plugins/collect completes) invalidates & updates both views immediately
    warpPct = 17;
    await act(async () => {
      wb.applyWorkbenchEvent("n1", { type: "gateway-updated", at: nowIso });
    });
    await act(async () => {});
    expect(view.el.querySelector('[data-testid="floating-quota-ring"][data-source="warp"]')?.getAttribute("aria-label")).toContain("17%");
    expect(view.el.querySelector('[data-testid="usage-slim-quota-item"][data-source="warp"]')?.textContent).toContain("17%");
  });
});

describe("v0.2.8 S3 F-091 AlertBanner, ResetCardModal & U5 SWR Hook", () => {
  it("AlertBanner uses role=alert for error, role=status for warning/info, and supports dismiss/action", async () => {
    const dismiss = vi.fn();
    const view = mount();
    await view.render(
      h(
        "div",
        null,
        h(AlertBanner, { variant: "error", title: "保存失败" }, "网络不可用"),
        h(AlertBanner, { variant: "warning", onDismiss: dismiss }, "即将到期"),
        h(AlertBanner, { variant: "info" }, "同步提示"),
      ),
    );
    const alerts = view.el.querySelectorAll('[role="alert"]');
    const statuses = view.el.querySelectorAll('[role="status"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain("保存失败");
    expect(statuses).toHaveLength(2);

    // v0.3.7 S2: ui/AlertBanner is dismissible by default, so every banner renders a close button;
    // the second one belongs to the warning banner that owns `onDismiss`.
    const closeBtns = view.el.querySelectorAll<HTMLButtonElement>('button[aria-label="关闭提示"]');
    expect(closeBtns).toHaveLength(3);
    await act(async () => closeBtns[1].click());
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("ResetCardModal confirmation warning does NOT misuse role=alert (F-091)", async () => {
    const view = mount();
    await view.render(
      h(ResetCardModal, {
        open: true,
        accountLabel: "dev@example.com",
        plan: "Pro",
        resetCards: {
          count: 1,
          until: "2026-12-20T00:00:00.000Z",
          cards: [{ id: "card-1", until: "2026-12-20T00:00:00.000Z" }],
        },
        busy: false,
        onClose: vi.fn(),
        onConfirm: vi.fn(),
      }),
    );
    expect(document.body.textContent).toContain("消耗 1 张重置卡后不可撤销");
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.querySelector('[role="note"]')?.textContent).toContain("消耗 1 张重置卡后不可撤销");
  });

  it("UpgradesPanel does not render removed legacy ensureMagpie button", async () => {
    wb.useWorkbench.setState({ nodes: { n1: makeNode("n1", "主力机", true) as never } });
    vi.spyOn(wb, "loadGatewayStatus").mockResolvedValue({
      backendMode: "own",
      magpie: { running: true, ownership: "managed", version: "1.0.0", gatewayPort: 3000, webPort: 3001 },
      claude: { installed: false, loggedIn: false, mode: "structured" },
    } as never);
    vi.spyOn(wb, "loadGatewayUpgrades").mockResolvedValue({ components: [], history: [] } as never);
    const view = mount();
    await view.render(h(UpgradesPanel));
    expect(view.el.textContent).not.toContain("一键启动");
    expect((wb as Record<string, unknown>).ensureMagpie).toBeUndefined();
    expect((wb as Record<string, unknown>).approveWhoAmIProposal).toBeUndefined();
    expect((wb as Record<string, unknown>).rejectWhoAmIProposal).toBeUndefined();
  });

  it("U5 useCachedNodeRead binds strictly to ReadModelIndex revision and keeps stale data on error", async () => {
    (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest = true;
    localStorage.clear();
    try {
      let rev = 1;
      let shouldFail = false;
      const loader = vi.fn(async () => {
        if (shouldFail) throw new Error("upstream 503");
        return { revision: rev };
      });
      let seen: wb.CachedNodeReadResult<{ revision: number }> | undefined;
      function Probe({ serverRev }: { serverRev: number }) {
        seen = wb.useCachedNodeRead("overview", "n1", serverRev, loader, 120_000);
        return null;
      }

      const view = mount();
      await view.render(h(Probe, { serverRev: 1 }));
      expect(seen?.data).toEqual({ revision: 1 });
      expect(localStorage.getItem(`${PERSIST_CACHE_PREFIX}overview:n1:1#0`)).toContain('"revision":1');

      // Bump ReadModelIndex revision with failing fetch -> preserves previous data while recording error
      rev = 2;
      shouldFail = true;
      await view.render(h(Probe, { serverRev: 2 }));
      expect(loader).toHaveBeenCalledTimes(2);
      expect(seen?.data).toEqual({ revision: 1 });
      expect(seen?.stale).toBe(true);
      expect(seen?.error).toBe("操作失败，请检查机器连接后重试");
    } finally {
      delete (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest;
    }
  });
});
