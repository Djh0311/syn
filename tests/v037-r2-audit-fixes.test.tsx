// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGED_AGENT_METADATA, type AgentUpdatesSnapshot } from "../src/shared/contracts/agentUpdates";
import { RemoteHttpError } from "../src/shared/remoteClient";
import type { ConversationThreadRecord, GatewayQuotasResponse, QuotaSource } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearDraftChat, startNewChat } from "../src/renderer/store/draftModelStore";
import {
  clearComposerDraft,
  draftChatScopeKey,
  getComposerEntry,
  pushComposerFragment,
  useComposerEnhancements,
} from "../src/renderer/store/composerEnhancements";
import { clearProbedEntryCacheForTest, probeEntryModels } from "../src/renderer/store/modelProbe";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { clearQuotaStore } from "../src/renderer/store/quotaStore";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { AgentAutoUpgradeCard } from "../src/renderer/widgets/AgentAutoUpgradeCard";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { UsageAnomaliesCard } from "../src/renderer/features/usage/UnifiedAccountQuickBoard";
import { resolveAccountRoutedThreadsSummary } from "../src/renderer/features/usage/InlineAccountRoutingSvg";
import { addCycleDays } from "../src/renderer/features/capabilities/RenewalParts";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-12T06:00:00.000Z";
const machineA = { machineId: "m-a", hostname: "host-a", displayName: "主机 A", osKind: "wsl" as const };
const machineB = { machineId: "m-b", hostname: "host-b", displayName: "机器 B", osKind: "mac" as const };
const initialState = store.useWorkbench.getState();

function makeSource(id: string, name: string, pct: number, health: QuotaSource["health"] = "ok"): QuotaSource {
  return {
    id,
    name,
    kind: id === "claude" ? "claude" : "gateway",
    health,
    readAt: nowIso,
    stale: false,
    pools: [{ id: "7d", label: "7 天", remainingPct: pct, resetsAt: "2026-12-18T00:00:00.000Z" }],
    accounts: [
      {
        id: `${id}@example.test`,
        label: `${id}@example.test`,
        state: health === "ok" ? "ready" : (health as never),
        windows: [{ id: "7d", label: "7 天", remainingPct: pct, resetsAt: "2026-12-18T00:00:00.000Z" }],
        readAt: nowIso,
      },
    ],
  } as QuotaSource;
}

function makeAgentSnapshot(overrides: Partial<AgentUpdatesSnapshot> = {}): AgentUpdatesSnapshot {
  return {
    checkedAt: nowIso,
    busy: false,
    policy: { autoUpgradeEnabled: false, checkIntervalMinutes: 360, lockedIds: [], updatedAt: nowIso },
    items: MANAGED_AGENT_METADATA.map((m) => ({
      id: m.id,
      family: m.family,
      name: m.name,
      kind: m.kind,
      installed: true,
      currentVersion: "1.0.0",
      latestVersion: m.id === "codex" ? "1.1.0" : "1.0.0",
      updateAvailable: m.id === "codex",
      locked: false,
      checkedAt: nowIso,
    })),
    history: [],
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  clearQuotaStore();
  clearProbedEntryCacheForTest();
  useComposerEnhancements.setState({ entries: {}, failedDraftsByKey: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: {
        "n-a": {
          config: { nodeId: "n-a", label: "主机 A", baseUrl: "http://127.0.0.1:4101", token: "ta", isLocal: true },
          status: "online",
          snapshot: {
            epoch: "e1",
            seq: 1,
            machine: machineA,
            settings: {},
            entries: [
              { id: "codex", label: "Codex", kind: "acp", installed: true, models: [{ modelId: "o3", label: "o3" }] },
              { id: "lenny", label: "账号网关", kind: "acp", installed: true, models: [{ modelId: "gpt-5", label: "GPT-5" }] },
            ],
            projects: [{ projectId: "p1", name: "Proj", path: "/tmp/p1", isSystem: false, archived: false }],
            threads: [],
            pendingApprovals: [],
            pendingGavels: [],
            touchedFilesByThread: {},
            threadRuntimeByThread: {},
          } as never,
        },
        "n-b": {
          config: { nodeId: "n-b", label: "机器 B", baseUrl: "http://127.0.0.1:4102", token: "tb", isLocal: false },
          status: "online",
          snapshot: {
            epoch: "e2",
            seq: 1,
            machine: machineB,
            settings: {},
            entries: [],
            projects: [{ projectId: "p2", name: "ProjB", path: "/tmp/p2", isSystem: false, archived: false }],
            threads: [],
            pendingApprovals: [],
            pendingGavels: [],
            touchedFilesByThread: {},
            threadRuntimeByThread: {},
          } as never,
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
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 Round-2 audit fixes (#01-#14)", () => {
  it("#01 preserves long-paste fragments across draft/thread switches and cold hydration", async () => {
    expect(startNewChat()).toBe(true);
    const draft = store.useWorkbench.getState().draftChat!;
    const key = draftChatScopeKey(draft);
    const longPaste = Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n");
    pushComposerFragment(key, longPaste, "paste");

    // Switching away with preserveUnsent keeps the fragment-only draft and reuses its draftId on return
    clearDraftChat({ preserveUnsent: true });
    expect(store.useWorkbench.getState().savedDraftChat?.draftId).toBe(draft.draftId);
    expect(startNewChat()).toBe(true);
    const restoredDraft = store.useWorkbench.getState().draftChat!;
    expect(restoredDraft.draftId).toBe(draft.draftId);
    expect(getComposerEntry(draftChatScopeKey(restoredDraft)).fragments).toHaveLength(1);

    // Cold hydration with non-empty textarea value must NOT clobber persisted fragments
    const threadKey = "n-a:t-long-paste";
    pushComposerFragment(threadKey, longPaste, "paste");
    useComposerEnhancements.setState({ entries: {}, failedDraftsByKey: {} });
    function Wrapper() {
      const [val, setVal] = useState("已有前缀文字");
      return h(ChatComposer, {
        draftKey: threadKey,
        value: val,
        onChange: setVal,
        onSend: vi.fn(),
        canSend: true,
      });
    }
    await act(async () => root.render(h(Wrapper)));
    await flush();
    expect(getComposerEntry(threadKey).fragments).toHaveLength(1);
    expect(host.querySelector('[data-fragment-kind="paste"]')).toBeTruthy();
    clearComposerDraft(threadKey);
  });

  it("#02 & #10 AgentAutoUpgradeCard stays visible on transient error and refreshes models after upgrade", async () => {
    // Transient network error must NOT hide the card
    const transientSpy = vi.spyOn(store, "invokeCapability").mockRejectedValueOnce(new Error("timeout"));
    await act(async () => root.render(h(AgentAutoUpgradeCard, { nodeId: "n-a" })));
    await flush();
    expect(host.querySelector('[data-testid="agent-auto-upgrade-card"]')).toBeTruthy();
    expect(host.textContent).toContain("重试读取");
    transientSpy.mockRestore();

    // Explicit 404 hides unsupported legacy kernel
    vi.spyOn(store, "invokeCapability").mockRejectedValueOnce(new RemoteHttpError(404, "unknown capability"));
    await act(async () => root.render(h("div")));
    await act(async () => root.render(h(AgentAutoUpgradeCard, { nodeId: "n-a" })));
    await flush();
    expect(host.querySelector('[data-testid="agent-auto-upgrade-card"]')).toBeNull();

    // Successful upgrade invalidates modelProbe cache and calls refreshModels
    const refreshSpy = vi.spyOn(store, "refreshModels").mockResolvedValue({
      id: "codex",
      label: "Codex",
      kind: "acp",
      installed: true,
      models: [{ modelId: "gpt-5.3", label: "GPT-5.3" }],
    } as never);
    await probeEntryModels("n-a", "codex");
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    const snap = makeAgentSnapshot();
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, capId) => {
      if (capId === "agent_updates_status") return { result: snap, idempotentReplay: false };
      if (capId === "agent_updates_upgrade") {
        return {
          result: {
            snapshot: makeAgentSnapshot({
              items: snap.items.map((i) => (i.id === "codex" ? { ...i, currentVersion: "1.1.0", updateAvailable: false } : i)),
            }),
            upgraded: [
              {
                at: nowIso,
                agentId: "codex",
                fromVersion: "1.0.0",
                toVersion: "1.1.0",
                trigger: "manual",
                ok: true,
                rolledBack: false,
                smokeOk: true,
                summary: "ok",
              },
            ],
            skipped: [],
          },
          idempotentReplay: false,
        };
      }
      return { result: snap, idempotentReplay: false };
    });

    await act(async () => root.render(h("div")));
    await act(async () => root.render(h(AgentAutoUpgradeCard, { nodeId: "n-a" })));
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="agent-upgrade-btn-codex"]')!.click());
    await flush();
    expect(refreshSpy).toHaveBeenCalledWith("n-a", "codex");
    expect(refreshSpy).toHaveBeenCalledWith("n-a", "lenny");
  });

  it("#03, #04, #05, #06, #12 UsageView fixes U-01 scroll/collapse, U-02 two-overview, U-03 multi-machine sync, U-05 layout purge & upgrade trigger", async () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    localStorage.setItem(
      "syn-ui:layout-v1:channels",
      JSON.stringify({ version: 1, order: ["agy"], hidden: ["codex"] }),
    );
    vi.spyOn(store, "loadUsageSummary").mockResolvedValue({
      machine: machineA,
      range: "7d",
      generatedAt: nowIso,
      pricingNote: "API 等值估算",
      scanMeta: { generatedAt: nowIso, partial: false, pendingFiles: 0, filesScanned: 1, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 1 },
      overview: {
        totals: {
          estimatedUsd: 1.5,
          totalTokens: 100,
          cachedInputTokens: 20,
          uncachedInputTokens: 30,
          cacheCreationTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
          cacheSavingsUsd: 0.2,
          conversations: 1,
        },
        series: [],
        byDate: [],
        byModel: [],
        providers: [],
      },
      projects: [],
      ledger: { totalTurns: 1, measuredTurns: 1, unknownTurns: 0, estimatedUsd: 1.5, byProvider: {}, byAccount: {}, byModel: {}, recentTurns: [] },
    } as never);
    vi.spyOn(store, "loadGatewayQuotas").mockImplementation(async (nodeId): Promise<GatewayQuotasResponse> => {
      if (nodeId === "n-b") {
        return { machine: machineB, at: nowIso, sources: [makeSource("codex", "Codex", 12)] };
      }
      return {
        machine: machineA,
        at: nowIso,
        sources: [makeSource("agy", "AGY", 80), makeSource("codex", "Codex", 65)],
      };
    });
    vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      revision: 1,
      canChange: true,
      lenny: { affinity: "session" },
      agy: { strategy: "rotate", accounts: [] },
      codex: { strategy: "rotate", accounts: [] },
    } as never);
    vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, capId) => {
      if (capId === "agent_updates_status") return { result: makeAgentSnapshot(), idempotentReplay: false };
      return { result: { providers: [] }, idempotentReplay: false };
    });
    vi.spyOn(store, "governanceClient").mockImplementation((nodeId) => ({
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          {
            agent: "codex",
            email: nodeId === "n-b" ? "b-codex@example.test" : "a-codex@example.test",
            alias: null,
            preferred: false,
            poolRemoved: false,
            canManage: true,
          },
        ],
        error: null,
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", magpie: { running: true } }),
      getRenewals: vi.fn().mockResolvedValue({ items: [] }),
    }) as never);

    await act(async () => root.render(h(UsageView)));
    await flush();

    // U-01: PageShell outer uses overflow-clip (never scrollable by scrollIntoView)
    expect(host.querySelector('[data-testid="usage-view"]')?.className).toContain("overflow-clip");

    // U-05: Legacy hidden codex is purged and visible
    expect(host.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')).toBeTruthy();

    // U-02: Ribbon chip renamed to 全部号池
    const overviewChip = host.querySelector<HTMLButtonElement>('[data-testid="ribbon-chip-overview"]')!;
    expect(overviewChip.textContent).toContain("全部号池");

    // Agent upgrade trigger exists with update dot and updates label on Codex vs Cursor
    const upgradeBtn = host.querySelector<HTMLButtonElement>('[data-testid="usage-agent-upgrade-trigger"]')!;
    expect(upgradeBtn.textContent).toContain("Agent 升级");
    expect(host.querySelector('[data-testid="usage-agent-upgrade-dot"]')).toBeTruthy();

    // U-01 + U-02: Click Codex -> collapse Codex -> click top 总览 -> returns to overview, stays collapsed, never scrollIntoView
    const codexChip = host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="codex"]')!;
    await act(async () => codexChip.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-agent-upgrade-trigger"]')?.textContent).toContain("Codex 升级");

    const toggleCodex = host.querySelector<HTMLButtonElement>('[data-testid="toggle-accounts-codex"]')!;
    await act(async () => toggleCodex.click());
    await flush();
    expect(toggleCodex.getAttribute("aria-expanded")).toBe("false");

    // Cursor is NOT managed -> trigger falls back to generic "Agent 升级"
    const cursorChip = host.querySelector<HTMLButtonElement>('[data-testid="usage-slim-quota-item"][data-source="cursor"]')!;
    await act(async () => cursorChip.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-agent-upgrade-trigger"]')?.textContent).toContain("Agent 升级");

    // Clicking TOP "总览" tab returns from single vendor to full overview
    const topOverviewBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="page-sub-bar"] button')].find(
      (b) => b.textContent === "总览",
    )!;
    await act(async () => topOverviewBtn.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-slim-main"]')).toBeTruthy();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="toggle-accounts-codex"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // U-03: Selecting Machine B at top syncs quota card (12%) AND AccountManagerPanel (b-codex@example.test)
    const machineBBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="page-sub-bar"] button')].find(
      (b) => b.textContent?.includes("机器 B"),
    )!;
    await act(async () => machineBBtn.click());
    await flush();
    expect(host.querySelector('[data-testid="usage-slim-quota-item"][data-source="codex"]')?.textContent).toContain("12%");
    expect(host.textContent).toContain("b-codex@example.test");

    // Clicking Agent upgrade button opens modal with explicit target machine selector (never auto-upgrades)
    const upgradeInvokeCalls = vi.mocked(store.invokeCapability).mock.calls.filter((c) => c[1] === "agent_updates_upgrade");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="usage-agent-upgrade-trigger"]')!.click());
    await flush();
    expect(document.body.querySelector('[data-testid="agent-upgrade-modal-body"]')).toBeTruthy();
    expect(document.body.querySelector('[aria-label="选择升级目标机器"]')).toBeTruthy();
    expect(vi.mocked(store.invokeCapability).mock.calls.filter((c) => c[1] === "agent_updates_upgrade")).toHaveLength(upgradeInvokeCalls.length);
  });

  it("#07 addCycleDays calculates 半年 as 180 days before checking 年 (365)", () => {
    expect(addCycleDays("半年")).toBe(180);
    expect(addCycleDays("半年付")).toBe(180);
    expect(addCycleDays("年付")).toBe(365);
    expect(addCycleDays("季付")).toBe(90);
    expect(addCycleDays("月付")).toBe(30);
  });

  it("#08 resolveAccountRoutedThreadsSummary separates real live count from display cap and historical fallback", () => {
    const mkThread = (id: string, status: ConversationThreadRecord["status"]): ConversationThreadRecord =>
      ({
        threadId: id,
        projectId: "p1",
        entryId: "agy",
        title: `T-${id}`,
        status,
        archived: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastActivityAt: nowIso,
        lastRouteAttribution: { source: "agy", account: "a@example.test" },
      }) as ConversationThreadRecord;

    // 0 active threads with 2 historical 24h fallback turns -> liveTotal MUST be 0
    const fallbackRes = resolveAccountRoutedThreadsSummary({
      agent: "agy",
      email: "a@example.test",
      threads: [],
      fallbackTopThreads: [
        { threadId: "h1", title: "Hist 1", tokens: 100 },
        { threadId: "h2", title: "Hist 2", tokens: 50 },
      ],
    });
    expect(fallbackRes.liveTotal).toBe(0);
    expect(fallbackRes.boundTotal).toBe(0);
    expect(fallbackRes.usingFallback).toBe(true);
    expect(fallbackRes.items).toHaveLength(2);

    // 7 live threads -> liveTotal MUST be 7 while display items cap at 5
    const manyRes = resolveAccountRoutedThreadsSummary({
      agent: "agy",
      email: "a@example.test",
      threads: Array.from({ length: 7 }, (_, i) => mkThread(`live-${i}`, "running")),
    });
    expect(manyRes.liveTotal).toBe(7);
    expect(manyRes.boundTotal).toBe(7);
    expect(manyRes.items).toHaveLength(5);
  });

  it("#09 & #13 UsageAnomaliesCard uses natural title, expands past 5 items, and routes typed actions cleanly", async () => {
    const onRetryQuotas = vi.fn();
    const onReloginChannel = vi.fn();
    const onOpenChannel = vi.fn();
    const onOpenMachineOps = vi.fn();
    const errors = Array.from({ length: 10 }, (_, i) => `err-${i}`);

    await act(async () =>
      root.render(
        h(UsageAnomaliesCard, {
          errors,
          quotaErrors: ["主机 A · 额度读取超时"],
          visibleQuotas: [{ machine: machineB, error: "机器离线" }],
          sources: [makeSource("codex", "Codex", 0, "needsLogin" as never)],
          meteringWarnings: [],
          unmetered: [],
          onOpenChannel,
          onRetryQuotas,
          onReloginChannel,
          onOpenMachineOps,
        }),
      ),
    );

    const card = host.querySelector('[data-testid="usage-slim-anomalies"]')!;
    expect(card.textContent).toContain("异常与告警");
    expect(card.textContent).not.toContain("真异常与告警");
    expect(card.textContent).toContain("5 / 13 条");

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="usage-anomalies-toggle"]')!;
    expect(toggle.textContent).toContain("展开剩余 8 条");
    await act(async () => toggle.click());
    expect(card.textContent).toContain("13 / 13 条");

    const buttons = [...card.querySelectorAll<HTMLButtonElement>("li button")];
    await act(async () => buttons.find((b) => b.textContent === "重试读取")!.click());
    expect(onRetryQuotas).toHaveBeenCalledTimes(1);

    await act(async () => buttons.find((b) => b.textContent === "查看连接")!.click());
    expect(onOpenMachineOps).toHaveBeenCalledWith("m-b");

    await act(async () => buttons.find((b) => b.textContent === "重新登录")!.click());
    expect(onReloginChannel).toHaveBeenCalledWith("codex");
    expect(localStorage.getItem("syn-ui:accounts-show-disabled")).toBeNull();
  });

  it("#11 ModelPicker 管理模型开关 routes to onOpenModels instead of gateway routing drawer", async () => {
    const onOpenModels = vi.fn();
    const onOpenGatewaySettings = vi.fn();
    await act(async () =>
      root.render(
        h(ModelPicker, {
          entries: [
            {
              id: "lenny",
              label: "账号网关",
              kind: "acp",
              installed: true,
              models: [{ modelId: "gpt-5", name: "GPT-5" }],
            } as never,
          ],
          entryId: "lenny",
          modelId: "gpt-5",
          onSelect: vi.fn(),
          onOpenModels,
          onOpenGatewaySettings,
        }),
      ),
    );

    const trigger = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => trigger.click());
    const manageBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("管理模型开关"),
    )!;
    expect(manageBtn).toBeTruthy();
    await act(async () => manageBtn.click());
    expect(onOpenModels).toHaveBeenCalledTimes(1);
    expect(onOpenGatewaySettings).not.toHaveBeenCalled();
  });
});
