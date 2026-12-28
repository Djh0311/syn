// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { AccountManagerPanel, accountHealth } from "../src/renderer/features/usage/AccountManagerPanel";
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { UsageLedgerPanels, paybackBadge, paybackSummary } from "../src/renderer/features/usage/UsageLedgerPanels";
import { USAGE_TABS, UsageView, normalizeUsageTab } from "../src/renderer/features/usage/UsageView";
import { visibleQuotaSources } from "../src/renderer/store/quotaDisplay";

vi.mock("../src/shared/remoteClient", async load => ({ ...await load<typeof import("../src/shared/remoteClient")>(), RemoteSocketCoordinator: class { start() {} } }));
const config = { nodeId: "a", label: "测试", baseUrl: "http://fixture.test", token: "", isLocal: true };
const machine = { machineId: "a", displayName: "测试", hostname: "test", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({ epoch: "fixture", seq: 1, machine, entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {} });
const base = { alias: null, preferred: false, poolRemoved: false, renewalOwner: null, canManage: true };
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot } }, activeLoginSessions: {} });
  clearResourceStore();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const button = (label: string, scope: ParentNode = document) => buttons(scope).find(b => b.textContent === label || b.getAttribute("aria-label") === label);
async function press(b: Element | undefined) { expect(b).toBeDefined(); await act(async () => (b as HTMLElement).click()); }
const cards = () => [...document.querySelectorAll('[data-testid="gateway-account-card"]')];

// Windows arrive tightest-first (7d before 5h) on purpose: the UI must still put Codex 5h first.
const codexWindows = [
  { id: "7 days", label: "7 天", remainingPct: 20, resetsAt: null },
  { id: "5 hours", label: "5 小时", remainingPct: 90, resetsAt: null },
];
const codexSummary = [
  { id: "7 days", label: "7 天", leftPct: 20, resetsAt: null },
  { id: "5 hours", label: "5 小时", leftPct: 90, resetsAt: null },
];
const quotas = {
  at: new Date().toISOString(), machine, sources: [
    { id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 20, bottleneckPct: 20, pools: codexWindows, summaryWindows: codexSummary, accounts: [
      { id: "c1@example.test", label: "c1@example.test", state: "ready", available: true, plan: "pro", windows: codexWindows, summaryWindows: codexSummary, bottleneckPct: 20 },
      { id: "off@example.test", label: "off@example.test", state: "off", available: false, windows: [] },
    ] },
    { id: "warp", name: "Warp", kind: "lenny", health: "paused", remainingPct: null, pools: [], accounts: [] },
  ],
} as unknown as P.GatewayQuotasResponse;

// [旧预期: 2 Tab (总览, 全部模型) → 新预期: 3 Tab (总览, 全部模型, 分组) → 依据: v0.3.19 Q2=A/L3-01 分组迁入用量顶栏]
it("has three sub-tabs (总览, 全部模型, 分组) and maps legacy tabs cleanly", async () => {
  expect(USAGE_TABS.map(t => t.l)).toEqual(["总览", "全部模型", "分组"]);
  expect(normalizeUsageTab("quotas")).toBe("overview");
  expect(normalizeUsageTab("quota")).toBe("overview");
  expect(normalizeUsageTab("accounts")).toBe("overview");
  expect(normalizeUsageTab("routing")).toBe("overview");
  expect(normalizeUsageTab("route")).toBe("overview");
  expect(normalizeUsageTab("models")).toBe("models");
  expect(normalizeUsageTab("services")).toBe("overview");
  expect(normalizeUsageTab("up")).toBe("overview");
  expect(normalizeUsageTab("overview")).toBe("overview");
  expect(normalizeUsageTab("slim")).toBe("overview");
  expect(normalizeUsageTab("bogus")).toBe("overview");
  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue(quotas);
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayLiveFeed").mockResolvedValue({ events: [] });
  await act(async () => root.render(h(UsageView, { initialTab: "up" })));
  for (const label of ["总览", "全部模型"]) expect(button(label), label).toBeDefined();
  expect(button("服务与连接")).toBeUndefined();
  expect(document.querySelector('[data-testid="quota-summary-board"]')).toBeNull();
  expect(document.querySelector('[data-testid="mcp-connections"]')).toBeNull();
  expect(document.querySelector('[data-testid="usage-accounts-stage"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="account-manager"]')).not.toBeNull();
  // Clicking 「跨渠道全局规则」 opens GlobalRoutingDrawer (PluginStatusCard relocated to OpsView).
  await press(document.querySelector('[data-testid="usage-global-rules-btn"]')!);
  expect(document.querySelector('[data-testid="usage-global-rules-drawer"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="plugin-status"]')).toBeNull();
  // Switching to dedicated 「全部模型」 tab mounts ModelSwitchboardView.
  await press(button("全部模型"));
  expect(document.querySelector('[data-testid="model-switchboard-view"]')).not.toBeNull();
});

it("no longer shows the AGY cost estimate block", () => {
  const data = { machine, ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] },
    renewalComparison: { monthlyFixedUsd: 20, monthlyFixedCny: 0, monthlyEquivalentUsd: 20, estimatedUsd: 48, items: [] },
    agyMetering: { rolling7d: { method: "direct-meter", estimate: 3, events: 1 }, previousWeek: { method: "direct-meter", estimate: 1, events: 1 }, byAccount: {}, devices: [], note: "AGY 覆盖说明" } } as unknown as P.UsageSummaryResponse;
  const html = renderToStaticMarkup(h(UsageLedgerPanels, { data }));
  expect(html).not.toContain("AGY 费用估算");
  expect(html).not.toContain("AGY 覆盖说明");
  expect(html).not.toContain("<details class=\"space-y-3 rounded-lg hairline bg-card p-3\"><summary class=\"cursor-pointer text-xs font-medium\">订阅月费");
});

it("computes payback KPIs, dual-column cards and multiplier badges", async () => {
  const item = (name: string, paid: number | null, api: number | null) => ({ name, costRaw: "$" + paid, periodStart: "2026-11-01T00:00:00Z", periodEnd: "2026-11-26T00:00:00Z",
    monthlyEquivalentUsd: paid, periodFixedUsd: paid, valueRatio: paid && api !== null ? api / paid : null, monthlyCostCny: null, monthlyCostUsd: paid, estimatedUsd: api, unknownTurns: 0, note: "fixture" });
  const r = { monthlyFixedUsd: 30, monthlyFixedCny: 0, monthlyEquivalentUsd: 30, estimatedUsd: 99,
    items: [item("Pro", 10, 24), item("Plus", 20, 8), item("Team", null, 5)] } as unknown as NonNullable<P.UsageSummaryResponse["renewalComparison"]>;
  const s = paybackSummary(r);
  expect(s.monthlyUsd).toBe(30);
  expect(s.apiUsd).toBe(37);
  expect(s.ratio).toBeCloseTo(32 / 30);
  expect(s.net).toBeCloseTo(2);
  expect(paybackBadge(2.4).text).toBe("2.4x 已回本");
  expect(paybackBadge(0.4)).toEqual({ text: "0.4x 未回本", tone: "warn" });
  expect(paybackBadge(null).text).toBe("无法计算");

  await act(async () => root.render(h(UsageLedgerPanels, { data: { machine, renewalComparison: r } as unknown as P.UsageSummaryResponse })));
  expect(document.querySelector('[data-testid="payback-panel"]')?.closest("details")).toBeNull();
  expect(document.querySelector('[data-testid="payback-kpi-fixed"]')?.textContent).toContain("$30.00");
  expect(document.querySelector('[data-testid="payback-kpi-api"]')?.textContent).toContain("$37.00");
  const ratio = document.querySelector('[data-testid="payback-kpi-ratio"]')!.textContent!;
  expect(ratio).toContain("1.1x");
  expect(ratio).toContain("已回本");
  expect(ratio).toContain("净省 $2.00");
  const items = [...document.querySelectorAll('[data-testid="payback-item"]')];
  expect(items).toHaveLength(3);
  expect(items.map(i => i.querySelector('[data-testid="payback-badge"]')!.textContent)).toEqual(["2.4x 已回本", "0.4x 未回本", "无法计算"]);
  // Shared scale per card: the larger column is full height, the other is proportional.
  expect(items[0].querySelector('[data-testid="payback-bar-api"]')!.getAttribute("data-pct")).toBe("100");
  expect(items[0].querySelector('[data-testid="payback-bar-paid"]')!.getAttribute("data-pct")).toBe("42");
  expect(items[0].querySelector('[data-testid="payback-bar-api"]')!.className).toContain("bg-ok");
  expect(items[1].querySelector('[data-testid="payback-bar-api"]')!.className).toContain("bg-warn");
  expect(items[2].querySelector('[data-testid="payback-bar-paid"]')).toBeNull();
});

// v0.3.7 S2: client-side quota window re-ranking (codexWindowRank / orderQuotaWindows) was removed with
// components/quotaHelpers; store/quotaDisplay renders the backend-normalized window order verbatim.

it("hides stopped accounts and empty channels by default, keeps Codex 5h first, and reveals stopped accounts on toggle", async () => {
  const v = visibleQuotaSources(quotas.sources);
  expect(v.sources.map(s => s.id)).toEqual(["codex"]);
  expect(v.sources[0].accounts.map(a => a.id)).toEqual(["c1@example.test"]);
  expect(v.hiddenAccounts).toBe(1);
  expect(v.hiddenSources).toEqual(["Warp"]);

  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue(quotas);
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [
    { ...base, agent: "codex", email: "c1@example.test" },
    { ...base, agent: "codex", email: "off@example.test", poolRemoved: true },
  ], error: null });
  await act(async () => root.render(h(UsageView, { initialTab: "quota" })));
  expect(document.querySelector('[data-testid="quota-summary-board"]')).toBeNull();
  expect(document.querySelector('[data-testid="account-group"][data-source="warp"]')).toBeNull();
  const codexPool = document.querySelector('[data-testid="account-group"][data-source="codex"]')!;
  expect(codexPool).not.toBeNull();
  const accountCards = [...codexPool.querySelectorAll('[data-testid="gateway-account-card"]')];
  expect(accountCards).toHaveLength(1);
  expect(
    [...accountCards[0].querySelectorAll('[data-testid="quota-meter"]')].map(m => m.getAttribute("data-label")),
  ).toEqual(["5h", "7d"]);

  expect(document.querySelector('[data-testid="usage-accounts-stage"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="account-manager"]')).not.toBeNull();
  await press(document.querySelector('[data-testid="toggle-disabled-accounts"]')!);
  expect(cards().map(c => c.textContent)).toEqual([
    expect.stringContaining("c1@example.test"),
    expect.stringContaining("off@example.test"),
  ]);
});

it("unified account cards: disabled toggle, one-click preferred star, instant pool toggle and confirmed deletion", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [
    { ...base, agent: "codex", email: "main@example.test", preferred: true },
    { ...base, agent: "codex", email: "spare@example.test", poolRemoved: true },
    { ...base, agent: "cursor", email: "cur@example.test", alias: "主力 Cursor" },
  ], error: null });
  const del = vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountDelete").mockResolvedValue({ ok: true });
  const preferred = vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountPreferred").mockResolvedValue({ ok: true });
  const pool = vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountPool").mockResolvedValue({ ok: true });
  const quotaSources = [{ id: "cursor", name: "Cursor", kind: "lenny", health: "attention", remainingPct: null, pools: [],
    accounts: [{ id: "cur@example.test", label: "cur@example.test", state: "needsLogin", available: false, windows: [] }] }] as unknown as P.QuotaSource[];
  await act(async () => root.render(h(AccountManagerPanel, { nodeId: "a", sources: [{ id: "codex", name: "Codex" }, { id: "cursor", name: "Cursor" }], quotaSources })));
  expect(cards()).toHaveLength(2);
  expect([...document.querySelectorAll('[data-testid="account-group"]')].map(g => g.getAttribute("data-source"))).toEqual(["codex", "cursor"]);
  expect(cards()[1].textContent).toContain("需重新连接");
  expect(cards()[1].textContent).toContain("主力 Cursor");

  // Already preferred: the star is lit and cannot be pressed again.
  const star = buttons(cards()[0]).find(b => b.textContent === "首选")!;
  expect(star.disabled).toBe(true);
  expect(preferred).not.toHaveBeenCalled();

  // Reveal disabled account via toggle and test 1-click re-enable + preferred + delete
  await press(document.querySelector('[data-testid="toggle-disabled-accounts"]')!);
  expect(cards()).toHaveLength(3);
  const spare = cards().find(c => c.textContent?.includes("spare@example.test"))!;
  await press(button("设首选", spare));
  expect(preferred).toHaveBeenCalledWith({ agent: "codex", email: "spare@example.test" });
  await press(button("重新启用", spare));
  expect(pool).toHaveBeenCalledWith({ agent: "codex", email: "spare@example.test", poolRemoved: false });
  const spareMore = spare.querySelector('[data-testid="account-more-menu"]');
  expect(spareMore).not.toBeNull();
  await press(spareMore!);
  await press(button("删除账号"));
  expect(del).toHaveBeenCalledWith({ agent: "codex", email: "spare@example.test" });
});

it("cancelling or pressing Escape on the single delete GavelModal keeps the account untouched (1a-B2)", async () => {
  const ticket: P.GavelTicket = {
    id: "round2-cancel-ticket",
    capabilityId: "gateway_account_delete",
    category: "destructive_delete",
    caller: "desktop",
    argsDigest: "digest",
    summary: "彻底删除账号 spare@example.test",
    argsPreview: '{"agent":"codex","email":"spare@example.test"}',
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    status: "pending",
  };
  const deletes: Array<{ ticket: string | null }> = [];
  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/delete")) {
      const id = new Headers(init?.headers).get("X-Gavel-Ticket");
      deletes.push({ ticket: id });
      return id ? Response.json({ ok: true }) : Response.json({ code: "GAVEL_REQUIRED", ticket }, { status: 428 });
    }
    if (path.endsWith("/reject")) return Response.json({ ...ticket, status: "rejected" });
    return Response.json({ accounts: [{ agent: "codex", email: "spare@example.test", alias: null, preferred: false, poolRemoved: false, renewalOwner: null, canManage: true }], error: null });
  });
  await act(async () => root.render(h("div", null, h(AccountManagerPanel, { nodeId: "a", sources: [{ id: "codex", name: "Codex" }] }), h(GavelModal))));
  const moreBtn = document.querySelector('[data-testid="account-more-menu"]');
  expect(moreBtn).not.toBeNull();
  await press(moreBtn!);
  await press(button("删除账号"));
  expect(deletes).toEqual([{ ticket: null }]);
  expect(document.querySelector('[data-testid="gateway-delete-consequences"]')).not.toBeNull();
  // Cancel / reject must NOT execute a confirmed delete and must leave the account intact.
  const rejectBtn = [...document.querySelectorAll("button")].find((b) => /拒绝|取消/.test(b.textContent ?? ""));
  expect(rejectBtn).toBeDefined();
  await press(rejectBtn);
  expect(deletes).toHaveLength(1);
  expect(document.querySelector('[data-testid="gateway-account-card"]')?.getAttribute("data-pool-removed")).toBe("false");
});

it("derives one plain-language status per account", () => {
  expect(accountHealth({ poolRemoved: true }, { state: "ready" })).toMatchObject({ label: "已停用", issue: true });
  expect(accountHealth({ poolRemoved: false }, { state: "needsLogin" })).toMatchObject({ label: "需重新连接", issue: true });
  expect(accountHealth({ poolRemoved: false }, { state: "off" }).issue).toBe(true);
  expect(accountHealth({ poolRemoved: false }, { state: "ready" })).toMatchObject({ label: "可用", issue: false });
  expect(accountHealth({ poolRemoved: false }).issue).toBe(false);
});
