// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { extractEffortLevel } from "../src/renderer/store/agyEffortHint";
import { buildCrossSubscriptionGuidance } from "../src/renderer/store/crossSubscriptionGuidance";
import { clearProbedEntryCacheForTest, probeEntryModels } from "../src/renderer/store/modelProbe";
import { clearResourceStore, PERSIST_CACHE_PREFIX } from "../src/renderer/store/resourceStore";
import { mergeMultiNodeInbox } from "../src/renderer/store/unifiedInbox";
import { evaluateQuotaAlertState } from "../src/shared/alertRules";
import {
  resetSharedInboxCacheForTest,
  useP0BlockerSummary,
  useSiteAttentionSummary,
} from "../src/renderer/store/useSiteAttentionCount";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot, type QuotaSource } from "../src/shared/protocol";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { ensureTestStorage } from "./testStorage";

const initialWorkbench = store.useWorkbench.getState();

describe("v0.2.7 S2-A frontend store & cache contracts", () => {
  beforeEach(() => {
    ensureTestStorage();
    clearResourceStore();
    clearProbedEntryCacheForTest();
    resetSharedInboxCacheForTest();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    store.useWorkbench.setState(initialWorkbench, true);
    clearResourceStore();
    clearProbedEntryCacheForTest();
    resetSharedInboxCacheForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest;
  });

  it("F-088 frontend: top-bar hooks share singleflight getInbox, surface nodeErrors on outage, and isolate quota alerts by nodeId", async () => {
    const nowIso = new Date().toISOString();
    const getInbox = vi.fn().mockResolvedValue({
      revision: "rev-n1",
      generatedAt: nowIso,
      nodeId: "n1",
      sourceErrors: [],
      counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
      items: [
        {
          id: "alert:ops:disk",
          group: "blocked",
          sourceKind: "unified_alert",
          sourceLabel: "运维",
          severity: "critical",
          title: "磁盘告警",
          summary: "已使用 95%",
          nodeId: "n1",
          alertId: "ops:disk",
          timestamp: nowIso,
          payload: {
            kind: "unified_alert",
            alert: {
              id: "ops:disk",
              nodeId: "n1",
              source: "ops",
              severity: "critical",
              title: "磁盘告警",
              summary: "已使用 95%",
              status: "active",
              fingerprint: "fp1",
              firstSeenAt: nowIso,
              lastSeenAt: nowIso,
              reopenCount: 0,
            },
          },
        },
      ],
    });
    vi.spyOn(store, "governanceClient").mockReturnValue({ getInbox } as never);

    const snap = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n1", hostname: "h1", displayName: "N1", osKind: "linux" },
      entries: [],
      projects: [],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    store.useWorkbench.setState({
      ...initialWorkbench,
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "N1", baseUrl: "http://127.0.0.1:1", token: "t", isLocal: true },
          status: "online",
          snapshot: snap,
        },
      },
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      host.remove();
    });

    let siteSummary: ReturnType<typeof useSiteAttentionSummary> | undefined;
    let p0Summary: ReturnType<typeof useP0BlockerSummary> | undefined;
    function TopBarProbe() {
      siteSummary = useSiteAttentionSummary(store.useWorkbench.getState().nodes);
      p0Summary = useP0BlockerSummary(store.useWorkbench.getState().nodes);
      return null;
    }

    await act(async () => {
      root.render(h(TopBarProbe));
    });
    await vi.waitFor(() => expect(siteSummary?.extraBlocked).toBe(1));
    // Singleflight deduplication: mounting both top-bar hooks issues ONLY 1 getInbox request, not 20/40!
    expect(getInbox).toHaveBeenCalledTimes(1);
    expect(p0Summary?.total).toBe(1);

    // Backend outage MUST surface nodeErrors instead of silently pretending 0 alerts
    getInbox.mockRejectedValueOnce(new Error("503 Service Unavailable"));
    await act(async () => {
      window.dispatchEvent(new Event("syn:inbox-sync"));
    });
    await vi.waitFor(() => expect(siteSummary?.hasNodeErrors).toBe(true));
    expect(siteSummary?.nodeErrors?.n1).toContain("503");

    // Cross-node quota alerts with same brand id must NOT mask each other, and `unknown` stays silent (§1.3)
    const macCodex: QuotaSource = { id: "codex", name: "Codex", kind: "agent", health: "attention", remainingPct: 10, accounts: [], pools: [] };
    const macAgy: QuotaSource = { id: "agy", name: "AGY", kind: "agent", health: "unknown", remainingPct: null, accounts: [], pools: [] };
    const wslCodex: QuotaSource = { id: "codex", name: "Codex", kind: "agent", health: "exhausted", remainingPct: 0, accounts: [], pools: [] };
    expect(evaluateQuotaAlertState(macCodex, Date.now()).state).toBe("low");
    expect(evaluateQuotaAlertState(macAgy, Date.now()).state).toBe("ok");
    expect(evaluateQuotaAlertState(wslCodex, Date.now()).state).toBe("exhausted");

    const multi = mergeMultiNodeInbox({
      primaryNodeId: "mac",
      nodes: [
        { config: { nodeId: "mac", label: "Mac" }, status: "online" },
        { config: { nodeId: "wsl", label: "WSL" }, status: "online" },
      ],
      slicesByNode: {
        mac: {
          inbox: {
            revision: "rev-mac",
            generatedAt: new Date().toISOString(),
            nodeId: "mac",
            sourceErrors: [],
            counts: { total: 1, blocked: 0, decisions: 0, reminders: 1, critical: 0, warn: 1, info: 0 },
            items: [{
              id: "quota:mac:codex",
              group: "reminders",
              sourceKind: "quota",
              sourceLabel: "额度",
              severity: "warn",
              title: "「Codex」额度偏低",
              summary: "剩余 10%",
              nodeId: "mac",
              payload: { kind: "quota", quotaSource: macCodex },
            }],
          },
        },
        wsl: {
          inbox: {
            revision: "rev-wsl",
            generatedAt: new Date().toISOString(),
            nodeId: "wsl",
            sourceErrors: [],
            counts: { total: 1, blocked: 1, decisions: 0, reminders: 0, critical: 1, warn: 0, info: 0 },
            items: [{
              id: "quota:wsl:codex",
              group: "blocked",
              sourceKind: "quota",
              sourceLabel: "额度",
              severity: "critical",
              title: "「Codex」额度耗尽",
              summary: "剩余 0%",
              nodeId: "wsl",
              payload: { kind: "quota", quotaSource: wslCodex },
            }],
          },
        },
      },
    });
    expect(multi.items.filter((i) => i.sourceKind === "quota")).toHaveLength(2);
    expect(multi.items.some((i) => i.title.includes("AGY"))).toBe(false);
  });

  it("F-043, F-046, F-077, F-038, F-059: store fixes (Tailscale allowed, bounded cache + error surfacing, probe eviction, effort delegation, no stale switch guidance)", async () => {
    // F-043: Tailscale / Clash / AdGuard hostnames must NOT be rejected locally before probing
    store.useWorkbench.setState({
      ...initialWorkbench,
      nodes: {
        ts: {
          config: { nodeId: "ts", label: "Mac", baseUrl: "https://mac-mini.tailscale.ts.net:18940", token: "tok", isLocal: false },
          status: "offline",
        },
      },
    });
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    const diag = await store.diagnoseNode("ts");
    expect(diag.checks.some((c) => c.id === "address_restricted")).toBe(false);
    expect(fetchMock).toHaveBeenCalled();

    // F-077: probeEntryModels evicts rejected promises immediately so retries succeed
    const refreshSpy = vi
      .spyOn(store, "refreshModels")
      .mockRejectedValueOnce(new Error("transient timeout"))
      .mockResolvedValueOnce([] as never);
    await expect(probeEntryModels("n1", "agy")).rejects.toThrow("transient timeout");
    await expect(probeEntryModels("n1", "agy")).resolves.toEqual([]);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // F-038: extractEffortLevel delegates to L0 modelIdentity (does not strip -ultra/-max tiers)
    expect(extractEffortLevel("gemini-4-neon-high")).toBe("high");
    expect(extractEffortLevel("claude-opus[medium]")).toBe("medium");
    expect(extractEffortLevel("qwen-max")).toBeUndefined();
    expect(extractEffortLevel("gemini-ultra")).toBeUndefined();

    // F-059: buildCrossSubscriptionGuidance rejects stale or errored sources
    const stalePrimary: QuotaSource = {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "exhausted",
      remainingPct: 0,
      accounts: [],
      pools: [],
      stale: true,
    };
    const freshCodex: QuotaSource = {
      id: "codex",
      name: "Codex",
      kind: "agent",
      health: "ok",
      remainingPct: 85,
      accounts: [{ id: "a@x.com", label: "a@x.com", available: true, state: "ready", windows: [] }],
      pools: [],
      readAt: new Date().toISOString(),
    };
    expect(buildCrossSubscriptionGuidance([stalePrimary, freshCodex])).toBeNull();
    expect(
      buildCrossSubscriptionGuidance(
        [{ ...stalePrimary, stale: false, readAt: new Date(Date.now() - 120 * 60_000).toISOString() }, freshCodex],
      ),
    ).toBeNull();
    expect(
      buildCrossSubscriptionGuidance([{ ...stalePrimary, stale: false, readAt: new Date().toISOString() }, freshCodex], [], {
        cacheStale: true,
      }),
    ).toBeNull();

    // F-046: useCachedNodeRead evicts expired localStorage (> maxAgeMs) and surfaces background refresh errors
    (globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest = true;
    localStorage.clear();
    const expiredKey = `${PERSIST_CACHE_PREFIX}usage:n1:0#0`;
    localStorage.setItem(expiredKey, JSON.stringify({ data: { ancient: true }, fetchedAt: Date.now() - 86_400_000 }));
    const staleButValidKey = `${PERSIST_CACHE_PREFIX}routing:n1:0#0`;
    localStorage.setItem(staleButValidKey, JSON.stringify({ data: { prev: true }, fetchedAt: Date.now() - 300_000 }));

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      host.remove();
    });

    let expiredRes: ReturnType<typeof store.useCachedNodeRead> | undefined;
    let failedRefreshRes: ReturnType<typeof store.useCachedNodeRead> | undefined;
    const okLoader = vi.fn().mockResolvedValue({ fresh: true });
    const failingLoader = vi.fn().mockRejectedValue(new RemoteHttpError(503, "gateway down"));

    function CacheProbe() {
      expiredRes = store.useCachedNodeRead("usage", "n1", 0, okLoader, 120_000, 600_000);
      failedRefreshRes = store.useCachedNodeRead("routing", "n1", 0, failingLoader, 120_000, 600_000);
      return null;
    }

    await act(async () => {
      root.render(h(CacheProbe));
    });
    expect(expiredRes?.data).toEqual({ fresh: true });
    expect(failedRefreshRes?.error).toBe("机器暂时没处理成功，请稍后再试");
    expect(failedRefreshRes?.stale).toBe(true);
    expect(failedRefreshRes?.data).toEqual({ prev: true });
  });
});
