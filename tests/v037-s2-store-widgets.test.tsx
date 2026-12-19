// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../src/renderer/store/workbenchStore", async (original) => ({
  ...(await original<typeof import("../src/renderer/store/workbenchStore")>()),
  governanceClient: (nodeId: string) => {
    if (nodeId === "gone") throw new Error("机器已移除");
    return { request: fx.request, nodeId };
  },
}));

import type { RenewalItem } from "../src/shared/protocol";
import type { GatewayQuotasResponse, InboxResponse, QuotaSource, QuotaWindow } from "../src/shared/protocol";
import { matchAccountRenewal, LAYOUT_CHANNEL_DEFS, USAGE_OVERVIEW_SECTIONS } from "../src/renderer/store/accountDisplay";
import { apiRead, getNodeApiClient, humanizeApiError, resetApiClientForTest } from "../src/renderer/store/apiClient";
import {
  groupApiKeyProviderModelsByVendor,
  inferApiKeyModelGroup,
  inferUnifiedModelVendor,
} from "../src/renderer/store/apiKeyModelGrouping";
import { buildCrossSubscriptionGuidance } from "../src/renderer/store/crossSubscriptionGuidance";
import { entryLabel } from "../src/renderer/store/gatewayLabels";
import {
  displayQuotaWindows,
  extract7dRingSlices,
  formatResetCountdown,
  quotaSummary,
  resolveEffectiveAccountState,
  resolveFamilyPools,
  resolvePrimaryRemainingPct,
  resolveServablePct,
  sortQuotaAccounts,
  windowRemainingPct,
} from "../src/renderer/store/quotaDisplay";
import { mergeOnlineQuotaSources, selectVisibleQuotas } from "../src/renderer/store/quotaStore";
import { clearResourceStore, readResource } from "../src/renderer/store/resourceStore";
import { mergeMultiNodeInbox, summarizeP0BlockersMultiNode } from "../src/renderer/store/unifiedInbox";
import { formatUsage, tokensLabel, usdLabel } from "../src/renderer/store/usageFormat";
import { ensureTestStorage } from "./testStorage";

const ROOT = join(__dirname, "..");
const RENDERER = join(ROOT, "src/renderer");

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? listFiles(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}
const src = (rel: string) => readFileSync(join(RENDERER, rel), "utf8");
const importSpecs = (text: string) =>
  [...text.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gs)].map((m) => m[1] ?? m[2]);

const renewal = (over: Partial<RenewalItem>): RenewalItem =>
  ({ id: "r", name: "", notes: "", purpose: "", gatewayAnchor: null, ...over }) as unknown as RenewalItem;

describe("v0.3.7 S2 store: renewal matching only trusts backend anchors", () => {
  it("matches the structured gatewayAnchor and the [gw:provider/id] tag", () => {
    const anchored = renewal({ id: "a", name: "Codex Plus", gatewayAnchor: "codex/user@example.test" });
    const tagged = renewal({ id: "b", name: "AGY Ultra", notes: "billing [gw:antigravity/agy@example.test]" });
    expect(matchAccountRenewal({ agent: "codex", email: "user@example.test", renewals: [anchored, tagged] })?.id).toBe("a");
    expect(matchAccountRenewal({ agent: "agy", email: "agy@example.test", renewals: [anchored, tagged] })?.id).toBe("b");
  });

  it("never guesses by e-mail substring or alias name", () => {
    const byEmail = renewal({ id: "mail", name: "user@example.test 续费", notes: "user@example.test" });
    const byAlias = renewal({ id: "alias", name: "work codex" });
    expect(matchAccountRenewal({ agent: "codex", email: "user@example.test", alias: "work", renewals: [byEmail, byAlias] })).toBeUndefined();
    expect(matchAccountRenewal({ agent: "codex", email: "user@example.test", alias: "work codex", renewals: [byAlias] })).toBeUndefined();
  });

  it("keeps the layout defs exports for accounts / usage pages", () => {
    expect(LAYOUT_CHANNEL_DEFS.map((d) => d.id)).toContain("apikey");
    expect(USAGE_OVERVIEW_SECTIONS.find((d) => d.id === "ribbon")?.locked).toBe(true);
  });
});

const quotaSource = (over: Partial<QuotaSource>): QuotaSource =>
  ({ id: "agy", name: "AGY", kind: "agent", health: "ok", remainingPct: null, accounts: [], pools: [], ...over }) as QuotaSource;

describe("v0.3.7 S2 store: cross-subscription guidance has no frontend thresholds", () => {
  it("does not invent guidance for an exhausted / 5% primary when the backend sent none", () => {
    const exhausted = quotaSource({ id: "agy", health: "exhausted", remainingPct: 0, bottleneckPct: 0 });
    const low = quotaSource({ id: "agy", remainingPct: 5, bottleneckPct: 5 });
    const healthy = quotaSource({ id: "codex", name: "Codex", remainingPct: 90, bottleneckPct: 90 });
    expect(buildCrossSubscriptionGuidance([exhausted, healthy])).toBeNull();
    expect(buildCrossSubscriptionGuidance([low, healthy], [{ agent: "agy", email: "a@example.test", locked: true }])).toBeNull();
  });

  it("relays backend guidance verbatim, and drops it on stale / errored cache", () => {
    const backendGuidance = {
      triggerSourceId: "agy", triggerSourceName: "AGY", severity: "low", headline: "AGY 余量偏低", detail: "后端建议",
      recommendations: [{ sourceId: "codex", name: "Codex", remainingPct: 80, healthyAccounts: 2, reason: "后端理由" }],
    };
    const g = buildCrossSubscriptionGuidance([], [], { backendGuidance });
    expect(g?.headline).toBe("AGY 余量偏低");
    expect(g?.recommendations[0]).toMatchObject({ sourceId: "codex", reason: "后端理由" });
    const onSource = quotaSource({ crossSubscriptionGuidance: backendGuidance } as Partial<QuotaSource>);
    expect(buildCrossSubscriptionGuidance([onSource])?.triggerSourceId).toBe("agy");
    expect(buildCrossSubscriptionGuidance([onSource], [], { cacheStale: true })).toBeNull();
    expect(buildCrossSubscriptionGuidance([{ ...onSource, stale: true }])).toBeNull();
  });

  it("source carries no 15% / 25% switch constants", () => {
    const text = src("store/crossSubscriptionGuidance.ts");
    expect(text).not.toMatch(/LOW_QUOTA_THRESHOLD_PCT|HEALTHY_MIN_PCT|\b(15|25)\b/);
  });
});

const win = (id: string, remainingPct: number | null, resetsAt: string | null = null): QuotaWindow =>
  ({ id, label: id, remainingPct, resetsAt }) as QuotaWindow;

describe("v0.3.7 S2 store: quotaDisplay passes backend windows through", () => {
  it("never fabricates AGY 7-day windows", () => {
    const fiveHourOnly = [{ id: "Gemini · 5 hours", label: "Gemini · 5 小时", leftPct: 40 }];
    const shown = displayQuotaWindows("agy", fiveHourOnly);
    expect(shown).toHaveLength(1);
    expect(shown.some((w) => /7/.test(w.id))).toBe(false);
    expect(displayQuotaWindows("agy", fiveHourOnly, [win("Gemini · 5 hours", null)])[0].leftPct).toBeNull();
  });

  it("legacy quotaSummary maps raw windows 1:1 without dropping or re-ordering", () => {
    const raw = [win("7 days", 50), win("5 hours", 20), win("cloud", 10), win("30 seconds", 5)];
    const s = quotaSummary("codex", raw);
    expect(s.summaryWindows.map((w) => w.id)).toEqual(["7 days", "5 hours", "cloud", "30 seconds"]);
    expect(s.bottleneckPct).toBe(5);
  });

  it("family pools / headline % / state come straight from SSOT fields", () => {
    expect(resolveFamilyPools("agy", undefined, [{ id: "Gemini 7d", label: "Gemini 7 天", leftPct: 30 }])).toEqual([]);
    const pools = [
      { familyId: "claude", label: "Claude", pct7d: 0, exhausted: true },
      { familyId: "gemini", label: "Gemini", pct7d: 60, exhausted: false },
    ];
    expect(resolveFamilyPools("agy", pools).map((p) => p.familyId)).toEqual(["gemini", "claude"]);
    expect(resolvePrimaryRemainingPct({ primaryRemainingPct: 42.4, servablePct: 90 })).toBe(42);
    expect(resolvePrimaryRemainingPct({ remainingPct: null })).toBeNull();
    expect(resolveServablePct({ familyPools: pools, left: 12 })).toBe(12);
    expect(resolveEffectiveAccountState({ effectiveState: "partial", state: "ready" })).toBe("partial");
    expect(resolveEffectiveAccountState({ state: "ready", familyPools: pools })).toBe("ready");
    const ring = extract7dRingSlices(quotaSource({ id: "agy", familyPools: pools }));
    expect(ring.map((r) => r.familyId)).toEqual(["gemini", "claude"]);
    const ranked = [{ id: "b", state: "ready", tierRank: 1, plan: "Free" }, { id: "a", state: "ready", tierRank: 5, plan: "Ultra" }];
    expect(sortQuotaAccounts(ranked).map((x) => x.id)).toEqual(["b", "a"]);
    expect(windowRemainingPct({ remainingPct: 7 })).toBe(7);
  });

  it("formats reset countdowns and ignores epoch sentinels", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    expect(formatResetCountdown("2026-12-13T03:00:00Z", now)).toBe("2天3小时");
    expect(formatResetCountdown("2026-12-11T00:12:00Z", now)).toBe("12分");
    expect(formatResetCountdown("1970-01-01T00:00:00Z", now)).toBeNull();
  });

  it("quotaDisplay stays a slim adapter (≤ 220 lines, no window-rank re-washing)", () => {
    const text = src("store/quotaDisplay.ts");
    expect(text.split("\n").length).toBeLessThanOrEqual(220);
    expect(text).not.toMatch(/agyWindowRank|codexWindowRank|· 7 天"/);
  });

  it("mergeOnlineQuotaSources groups by brand without splicing accounts across machines", () => {
    const a = { id: "u1@example.test", state: "ready" } as QuotaSource["accounts"][number];
    const b = { id: "u2@example.test", state: "ready" } as QuotaSource["accounts"][number];
    const q = (machineId: string, sources: QuotaSource[]) => ({ machine: { machineId }, at: "2026-12-11T00:00:00Z", sources }) as unknown as GatewayQuotasResponse;
    const merged = mergeOnlineQuotaSources([
      q("m1", [quotaSource({ id: "codex", accounts: [a] }), quotaSource({ id: "agy", accounts: [a] })]),
      q("m2", [quotaSource({ id: "codex", accounts: [b] }), quotaSource({ id: "warp", name: "Warp", accounts: [b] })]),
    ]);
    expect(merged.sources.map((s) => s.id)).toEqual(["agy", "codex", "warp"]);
    expect(merged.sources.find((s) => s.id === "codex")?.accounts.map((x) => x.id)).toEqual(["u1@example.test"]);
    expect(merged.ownerByBrand.get("codex")).toBe("m1");
    const legacy = mergeOnlineQuotaSources([
      q("m1", [quotaSource({ id: "codex", accounts: [], pools: [], summaryWindows: [] })]),
      { sources: [quotaSource({ id: "codex", accounts: [b] })] } as GatewayQuotasResponse,
    ]);
    expect(legacy.sources[0]?.accounts[0]?.id).toBe("u2@example.test");
    expect(legacy.ownerByBrand.has("codex")).toBe(false);
    const unnamed = { sources: legacy.sources } as GatewayQuotasResponse;
    const second = { sources: [] } as unknown as GatewayQuotasResponse;
    const primary = q("m1", []);
    expect(selectVisibleQuotas([{ config: { nodeId: "n" }}], {
      n: { quota: unnamed, rev: "r", fetchedAt: 5 },
    }, 3, [unnamed, second, primary], "m1")).toEqual([primary, unnamed, second]);
  });
});

const inboxItem = (id: string, over: Record<string, unknown> = {}) => ({
  id, group: "reminders", sourceKind: "unified_alert", sourceLabel: "运维", severity: "warn", title: id, summary: "",
  nodeId: "11111111-2222-3333-4444-555555555555", timestamp: "2026-12-11T00:00:00Z", alertId: id, payload: { kind: "unified_alert" }, ...over,
});
const inbox = (nodeId: string, items: unknown[]) => ({ revision: "1", generatedAt: "", nodeId, items, counts: {}, sourceErrors: [] }) as unknown as InboxResponse;

describe("v0.3.7 S2 store: unifiedInbox only consumes backend projections", () => {
  const nodes = [
    { config: { nodeId: "local-18940", label: "本机" }, status: "online" },
    { config: { nodeId: "remote-1", label: "远端" }, status: "online" },
  ];

  it("keeps the bound frontend nodeId even when the backend item carries a machineId", () => {
    const merged = mergeMultiNodeInbox({ nodes, slicesByNode: { "local-18940": { inbox: inbox("machine-uuid", [inboxItem("ops:backup:x", { nodeId: "remote-1" })]) } } });
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0].nodeId).toBe("local-18940");
    expect(merged.items[0].nodeLabel).toBe("本机");
  });

  it("does not regex-guess cross-node sharing; only backend sharedScope dedupes", () => {
    const unlabelled = mergeMultiNodeInbox({
      nodes,
      slicesByNode: { "local-18940": { inbox: inbox("a", [inboxItem("ops:backup:nightly")]) }, "remote-1": { inbox: inbox("b", [inboxItem("ops:backup:nightly")]) } },
    });
    expect(unlabelled.items).toHaveLength(2);
    expect(unlabelled.items.every((i) => i.sharedScope === false)).toBe(true);
    const labelled = mergeMultiNodeInbox({
      nodes,
      slicesByNode: {
        "local-18940": { inbox: inbox("a", [inboxItem("renewal:1", { sourceKind: "renewal", sharedScope: true })]) },
        "remote-1": { inbox: inbox("b", [inboxItem("renewal:1", { sourceKind: "renewal", sharedScope: true })]) },
      },
    });
    expect(labelled.items).toHaveLength(1);
    expect(src("store/unifiedInbox.ts")).not.toMatch(/SHARED_SOURCE_KINDS|backup:\|restic/);
    expect(src("store/unifiedInbox.ts").split("\n").length).toBeLessThanOrEqual(200);
  });

  it("P0 blockers do not re-assemble snapshot threads / approvals / gavels when the inbox slice is missing", () => {
    const withSnapshot = [{
      config: { nodeId: "local-18940", label: "本机" }, status: "online",
      snapshot: {
        threads: [{ threadId: "t1", title: "x", status: "error", archived: false }],
        pendingApprovals: [{ approvalId: "a1", title: "审批", threadId: "t1" }],
        pendingGavels: [{ id: "g1", status: "pending", expiresAt: Date.now() + 60_000, summary: "g" }],
      },
    }] as unknown as Parameters<typeof summarizeP0BlockersMultiNode>[0]["nodes"];
    expect(summarizeP0BlockersMultiNode({ nodes: withSnapshot, slicesByNode: {} }).total).toBe(0);
    expect(src("store/useSiteAttentionCount.ts")).not.toMatch(/alertsToInboxResponse|getAlerts/);
  });
});

describe("v0.3.7 S2 store: model vendor grouping follows the shared catalog", () => {
  it("classifies muse-* under Meta (same as the backend), never a separate Muse bucket", () => {
    expect(inferUnifiedModelVendor({ id: "muse-ember-1.1" })).toBe("Meta");
    expect(inferUnifiedModelVendor({ id: "x", vendor: "Muse" })).toBe("Meta");
    const groups = groupApiKeyProviderModelsByVendor(
      [{ id: "muse-ember-1.1" }, { id: "meta-llama/llama-4" }, { id: "anthropic/claude-sonnet-4" }, { id: "weird-model" }],
      "OpenRouter",
    );
    expect(groups.map((g) => g.vendor)).toEqual(["Anthropic", "Meta", "OpenRouter"]);
    expect(groups.find((g) => g.vendor === "Meta")?.models.map((m) => m.id)).toEqual(["muse-ember-1.1", "meta-llama/llama-4"]);
    const group = inferApiKeyModelGroup({ modelId: "apikey/openrouter/muse-ember-1.1", name: "Muse Ember" } as Parameters<typeof inferApiKeyModelGroup>[0]);
    expect(group?.vendor).toBe("Meta");
    expect(src("store/apiKeyModelGrouping.ts")).not.toMatch(/"Muse",/);
  });

  it("entry labels resolve brands through brandCatalog", () => {
    expect(entryLabel("antigravity")).toBe("AGY");
    expect(entryLabel("droid")).toBe("Factory");
    expect(entryLabel("claude-code")).toBe("Claude Team");
    expect(entryLabel("lenny")).toBe("聚合渠道");
  });

  it("usage formatters live in store/usageFormat", () => {
    expect(usdLabel(0.005)).toBe("$0.0050");
    expect(formatUsage(12.345, "usd")).toBe("$12.35");
    expect(tokensLabel({ inputTokens: 300, outputTokens: 200 } as Parameters<typeof tokensLabel>[0])).toContain("输入 + 输出");
  });
});

describe("v0.3.7 S2 store: apiClient is the single SWR read exit", () => {
  beforeEach(() => {
    ensureTestStorage();
    clearResourceStore();
    resetApiClientForTest();
    fx.request.mockReset();
  });
  afterEach(() => clearResourceStore());

  it("dedupes concurrent reads, serves fresh cache, and refetches on force", async () => {
    let calls = 0;
    const fetcher = vi.fn(async () => ({ n: ++calls }));
    const [a, b] = await Promise.all([
      apiRead("local-18940", "workflows", fetcher, { revision: 3 }),
      apiRead("local-18940", "workflows", fetcher, { revision: 3 }),
    ]);
    expect(a).toEqual({ n: 1 });
    expect(b).toBe(a);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(readResource("local-18940", "workflows", 3)?.data).toEqual({ n: 1 });
    expect(await apiRead("local-18940", "workflows", fetcher, { revision: 3 })).toEqual({ n: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await apiRead("local-18940", "workflows", fetcher, { revision: 3, force: true })).toEqual({ n: 2 });
    expect(await apiRead("local-18940", "workflows", fetcher, { revision: 4 })).toEqual({ n: 3 });
  });

  it("hands fetchers the per-node client and humanizes failures", async () => {
    fx.request.mockResolvedValue({ ok: true });
    const res = await apiRead("remote-1", "ui-meta", (client) => (client as unknown as { request: () => Promise<unknown> }).request());
    expect(res).toEqual({ ok: true });
    expect((getNodeApiClient("remote-1") as unknown as { nodeId: string }).nodeId).toBe("remote-1");
    await expect(apiRead("gone", "x", async () => 1)).rejects.toThrow("机器已移除");
    expect(humanizeApiError(new Error("boom"))).toBe("操作失败，请检查机器连接后重试");
  });

  it("feature clients all route through apiClient (no scattered governanceClient calls)", () => {
    for (const f of ["botMemoryClient.ts", "mcpClient.ts", "roomsClient.ts", "sessionHistoryClient.ts", "uiMetaClient.ts"]) {
      const text = src("store/" + f);
      expect(text, f).toMatch(/from ["']\.\/apiClient["']/);
      expect(text, f).not.toMatch(/governanceClient/);
    }
  });
});

describe("v0.3.7 S2 layering red lines for store/ and widgets/", () => {
  const storeFiles = listFiles(join(RENDERER, "store"));
  const widgetFiles = listFiles(join(RENDERER, "widgets"));

  it("store/ never imports ui/, widgets/, features/, mascot/ or components/", () => {
    const bad = storeFiles.flatMap((f) =>
      importSpecs(readFileSync(f, "utf8"))
        .filter((s) => /^(\.\.\/)+(ui|widgets|features|mascot|components)(\/|$)/.test(s))
        .map((s) => `${relative(RENDERER, f)} -> ${s}`),
    );
    expect(bad).toEqual([]);
  });

  it("widgets/ never imports features/, mascot/ or components/", () => {
    expect(widgetFiles.length).toBeGreaterThan(80);
    const bad = widgetFiles.flatMap((f) =>
      importSpecs(readFileSync(f, "utf8"))
        .filter((s) => /^(\.\.\/)+(features|mascot|components)(\/|$)/.test(s) || /\/(BotsView|ChatView|SchedulesView|BotSidebarPane|UsageLedgerPanels)$/.test(s))
        .map((s) => `${relative(RENDERER, f)} -> ${s}`),
    );
    expect(bad).toEqual([]);
  });

  it("every store/widgets file is ≤ 1,200 lines (workbenchStore ≤ 600, ContextBadge ≤ 800)", () => {
    const over = [...storeFiles, ...widgetFiles]
      .map((f) => ({ f: relative(RENDERER, f), n: readFileSync(f, "utf8").split("\n").length }))
      .filter(({ f, n }) => n > (f === "store/workbenchStore.ts" ? 600 : f === "widgets/ChatCore/ContextBadge.tsx" ? 800 : 1200));
    expect(over).toEqual([]);
  });

  it("no native HTML5 draggable sorting in widgets (only the annotated thread-reference drag)", () => {
    const hits = widgetFiles.flatMap((f) =>
      readFileSync(f, "utf8").split("\n").flatMap((line, i, lines) =>
        /\bdraggable(?!=\{false\}|="false"|-)\b/.test(line.replace(/data-draggable/g, "")) && !/writeThreadDrag/.test(lines[i - 1] ?? "") && !/writeThreadDrag/.test(lines[i + 1] ?? "")
          ? [`${relative(RENDERER, f)}:${i + 1}`]
          : [],
      ),
    );
    expect(hits).toEqual([]);
    for (const f of ["widgets/AppShell/Sidebar.tsx", "widgets/AppShell/SidebarSections.tsx", "features/usage/UsageAccountPools.tsx"]) {
      expect(src(f), f).toMatch(/AppleSortable/);
      expect(src(f), f).not.toMatch(/onDragOver=|onDrop=\{/);
    }
  });

  it("Sidebar takes injected bot / schedule panes instead of importing features", () => {
    const text = src("widgets/AppShell/Sidebar.tsx");
    expect(text).toMatch(/botSidebarPane\?: ReactNode/);
    expect(text).toMatch(/scheduleSidebarPane\?: ReactNode/);
    expect(text).toMatch(/export type SelectedSchedule/);
  });
});
