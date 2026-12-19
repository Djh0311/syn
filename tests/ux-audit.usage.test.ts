// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { UpgradesPanel } from "../src/renderer/features/ops/UpgradesPanel";
import { UsageLedgerPanels } from "../src/renderer/features/usage/UsageLedgerPanels";
import { entryLabel, runStatusLabel, stateLabel } from "../src/renderer/store/gatewayLabels";

vi.mock("../src/shared/remoteClient", async load => ({ ...await load<typeof import("../src/shared/remoteClient")>(), RemoteSocketCoordinator: class { start() {} } }));
const config = { nodeId: "a", label: "测试", baseUrl: "http://fixture.test", token: "", isLocal: true };
const machine = { machineId: "a", displayName: "测试", hostname: "test", osKind: "linux" as const };
const snapshot = P.KernelSnapshot.parse({ epoch: "fixture", seq: 1, machine, entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {} });
const account = { agent: "codex", email: "fixture@example.test", alias: null, preferred: false, poolRemoved: false, renewalOwner: null, canManage: true };
const sources = [{ id: "codex", name: "Codex" }];
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Reads this suite does not mock resolve as "not found" instead of reaching the network.
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot } }, activeLoginSessions: {} });
  clearResourceStore();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
async function click(label: string) { const b = button(label); expect(b, label).toBeDefined(); expect(b!.disabled).toBe(false); await act(async () => b!.click()); }

it("toggles account pool membership immediately without confirmation modal", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [account], error: null });
  const pool = vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountPool").mockResolvedValue({ ok: true });
  await act(async () => root.render(h(AccountManagerPanel, { nodeId: "a", sources })));
  await click("停用");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(pool).toHaveBeenCalledWith({ agent: "codex", email: account.email, poolRemoved: true });
});

it.each([true, false])("one confirmation for deletion, refresh the original account only after success (confirm=%s)", async (confirm) => {
  const ticket: P.GavelTicket = {
    id: "ux-audit-ticket-" + confirm,
    capabilityId: "gateway_account_delete",
    category: "destructive_delete",
    caller: "desktop",
    argsDigest: "digest",
    summary: "彻底删除账号 fixture@example.test",
    argsPreview: '{"agent":"codex","email":"fixture@example.test"}',
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    status: "pending",
  };
  const deletes: Array<string | null> = [];
  let accountReads = 0;
  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/delete")) {
      const id = new Headers(init?.headers).get("X-Gavel-Ticket");
      deletes.push(id);
      return id ? Response.json({ ok: true }) : Response.json({ code: "GAVEL_REQUIRED", ticket }, { status: 428 });
    }
    if (path.endsWith("/confirm")) return Response.json({ ...ticket, status: "confirmed" });
    if (path.endsWith("/reject")) return Response.json({ ...ticket, status: "rejected" });
    if (path.endsWith("/accounts")) accountReads++;
    return Response.json({ accounts: deletes.length === 2 ? [] : [{ ...account, poolRemoved: false }], error: null });
  });
  await act(async () => root.render(h("div", null, h(AccountManagerPanel, { nodeId: "a", sources }), h(GavelModal))));
  const card = document.querySelector('[data-testid="gateway-account-card"]')!;
  expect(card.textContent).toContain("Codex");
  const actions = card.querySelector('[data-testid="account-card-actions"]')!;
  expect(card.querySelectorAll('[data-testid="account-pool-toggle"]')).toHaveLength(1);
  expect(card.querySelector('[role="switch"]')?.getAttribute("aria-label")).toBe("停用");
  expect(actions.querySelectorAll('[data-testid="account-more-menu"]')).toHaveLength(1);
  expect(actions.textContent).toContain("更多");
  await click("更多");
  await click("删除账号");
  expect(deletes).toEqual([null]);
  const consequences = document.querySelector('[data-testid="gateway-delete-consequences"]')!;
  expect(consequences.textContent).toContain("测试");
  expect(consequences.textContent).toContain("历史对话");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("fixture@example.test");
  if (confirm) {
    const initialReads = accountReads;
    await click("确认执行");
    expect(deletes).toEqual([null, ticket.id]);
    expect(accountReads).toBeGreaterThan(initialReads);
    expect(document.querySelector('[data-testid="gateway-account-card"]')).toBeNull();
    return;
  }
  const rejectBtn = [...document.querySelectorAll("button")].find((b) => /拒绝|取消/.test(b.textContent ?? ""));
  expect(rejectBtn).toBeDefined();
  await act(async () => rejectBtn!.click());
  expect(deletes).toEqual([null]);
  expect(document.querySelector('[data-testid="gateway-account-card"]')?.getAttribute("data-pool-removed")).toBe("false");
});

it("hides the account-source picker when there is only one source to choose", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
  await act(async () => root.render(h(AccountManagerPanel, { nodeId: "a", sources })));
  await click("添加账号");
  expect(document.querySelector('[aria-label="账号来源"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("账号来源：Codex");
});

it("shows the live routing log in plain language and an explanatory empty state instead of an empty table", async () => {
  const feed = vi.spyOn(RemoteKernelClient.prototype, "gatewayLiveFeed").mockResolvedValue({ events: [] });
  await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "a" })));
  expect(document.querySelector("table")).toBeNull();
  expect(document.body.textContent).toContain("还没有分流记录");
  feed.mockResolvedValue({ events: [{ at: new Date().toISOString(), entryId: "lenny", provider: "cursor", model: "M", account: "A", status: "ok", durationMs: 1500, why: null }] });
  await click("立即刷新");
  const row = document.querySelector('[data-testid="routing-log-row"]')!.textContent!;
  expect(row).toContain("聚合渠道");
  expect(row).toContain("成功");
  expect(row).toContain("1.5s");
  expect(row).not.toMatch(/\bok\b|lenny/);
  expect(document.querySelector('[data-testid="routing-log"]')!.textContent).not.toContain("入口");
});

it("embedded live feed has no second refresh button and refreshes when its page refreshes", async () => {
  const feed = vi.spyOn(RemoteKernelClient.prototype, "gatewayLiveFeed").mockResolvedValue({ events: [] });
  await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "a", refreshKey: 0 })));
  expect(button("立即刷新")).toBeUndefined();
  const calls = feed.mock.calls.length;
  await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "a", refreshKey: 1 })));
  expect(feed.mock.calls.length).toBe(calls + 1);
});

it("upgrades page skips the machine picker on a single machine and no longer duplicates the MCP list", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({ machine, updatedAt: new Date().toISOString(),
    magpie: { installed: true, running: true, unobserved: false, ownership: "managed", gatewayPort: 1, webPort: 2 },
    claude: { installed: true, loggedIn: true, mode: "structured" } } as unknown as P.GatewayStatusResponse);
  vi.spyOn(RemoteKernelClient.prototype, "gatewayUpgrades").mockResolvedValue({ machine, at: new Date().toISOString(), components: [], history: [] });
  vi.spyOn(RemoteKernelClient.prototype, "desktopUpgradeStatus").mockRejectedValue(Error("fixture"));
  const routing = vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting");
  await act(async () => root.render(h(UpgradesPanel)));
  expect(document.querySelector('[aria-label="选择机器"]')).toBeNull();
  expect(document.body.textContent).toContain("由 Syn 启动和管理");
  expect(document.body.textContent).not.toContain("MCP OAuth");
  expect(routing).not.toHaveBeenCalled();
});

it("translates ids and statuses instead of leaking raw values", () => {
  expect(entryLabel("antigravity")).toBe("AGY");
  expect(entryLabel("plugin:cursor")).toBe("Cursor");
  expect(runStatusLabel("bound")).toBe("已分配");
  expect(runStatusLabel("429")).toBe("被限流");
  expect(runStatusLabel("weird_internal_enum")).toBe("其他");
  expect(stateLabel("weird_internal_enum")).toBe("状态未知");
});

it("only names the machine above usage details when several machines are shown", () => {
  const data = { machine, ledger: { totalTurns: 0, measuredTurns: 0, unknownTurns: 0, estimatedUsd: 0, recentTurns: [] }, renewalComparison: null, agyMetering: null } as unknown as P.UsageSummaryResponse;
  const single = renderToStaticMarkup(h(UsageLedgerPanels, { data }));
  expect(single).not.toContain(">测试<");
  expect(single).toContain("最近还没有逐轮记录");
  expect(renderToStaticMarkup(h(UsageLedgerPanels, { data, showMachine: true }))).toContain(">测试<");
});

it("keeps account menu identity across order changes, closes stale targets and binds one re-login action", async () => {
  const b={...account,email:"b@example.test",alias:"同名"};
  const a={...account,alias:"同名"};
  const list=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[a,b], error:null});
  const login=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountLogin").mockResolvedValue({
    state:"completed",ok:true,account:b.email,sessionId:"03700000-0000-4000-8000-000000000000"
  });
  const render=async(refreshKey:number)=>act(async()=>root.render(h(AccountManagerPanel, {nodeId:"a",sources,refreshKey})));
  const open=async (i:number)=>act(async()=>document.querySelectorAll<HTMLButtonElement>('[data-testid="account-more-menu"]')[i].click());
  await render(0);
  await open(1);
  list.mockResolvedValue({accounts:[b,a],error:null});
  await render(1);
  await click("重新登录");
  expect(login).toHaveBeenCalledWith({agent:"codex",email:"b@example.test"});
  await open(0);
  list.mockResolvedValue({accounts:[{...b,canManage:false},a],error:null});
  await render(2);
  expect(document.querySelector('[data-testid="account-more-popover"]')).toBeNull();
  list.mockResolvedValue({accounts:[{...b,needsReauth:true}],error:null});
  await render(3);
  await open(0);
  expect([...document.querySelectorAll("button")].filter(x=>x.textContent==="重新登录")).toHaveLength(1);
  expect(document.querySelector('[data-testid="account-delete-btn"]')).toBeTruthy();
});

it("preserves the original account and exposes a rejected deletion receipt",async()=>{
  vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[account],error:null});
  const del=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccountDelete").mockResolvedValue({ok:false,warning:"本机未允许删除"});
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  await click("更多");
  const action=button("删除账号")!;
  await act(async()=>{action.click();action.click();});
  expect(del).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-testid="gateway-account-card"]')?.textContent).toContain("本机未允许删除");
  expect(document.querySelector('[data-testid="gateway-account-card"]')?.textContent).toContain(account.email);
});

it("第一个账号迟到的删除回执不能关掉刚打开的另一个账号菜单", async () => {
  const b = { ...account, email: "next@example.test", alias: "另一个账号" };
  const list=vi.spyOn(RemoteKernelClient.prototype,"gatewayAccounts").mockResolvedValue({accounts:[account,b],error:null});
  let finish!: () => void;
  const del=vi.spyOn(RemoteKernelClient.prototype, "gatewayAccountDelete").mockImplementation(() =>
    new Promise(resolve => { finish=()=>resolve({ok:true}); }));
  await act(async()=>root.render(h(AccountManagerPanel,{nodeId:"a",sources})));
  const open = (i: number) => act(async()=>document.querySelectorAll<HTMLButtonElement>('[data-testid="account-more-menu"]')[i].click());
  await open(0);
  await click("删除账号");
  expect(del).toHaveBeenCalledWith({agent:account.agent,email:account.email});
  await open(1);
  expect(document.querySelector('[data-testid="account-more-popover"]')).toBeTruthy();
  list.mockResolvedValue({accounts:[b],error:null});
  await act(async()=>finish());
  expect(document.querySelector('[data-testid="account-more-popover"]')).toBeTruthy();
  expect(document.querySelector('[data-testid="account-more-menu"][aria-expanded="true"]')?.closest('[data-testid="gateway-account-card"]')?.textContent).toContain("另一个账号");
  expect(del).toHaveBeenCalledOnce();
});
