// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { GlobalRoutingDrawer } from "../src/renderer/features/usage/GlobalRoutingDrawer";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { ModelSwitchboardView } from "../src/renderer/features/usage/ModelSwitchboardView";

vi.mock("../src/shared/remoteClient", async load => ({ ...await load<typeof import("../src/shared/remoteClient")>(), RemoteSocketCoordinator: class { start() {} } }));
const config = { nodeId: "a", label: "测试", baseUrl: "http://fixture.test", token: "", isLocal: true };
const machine = { machineId: "a", displayName: "测试", hostname: "test", osKind: "linux" as const };
const at = new Date().toISOString();
const snapshot = P.KernelSnapshot.parse({
  epoch: "fixture", seq: 1, machine, entries: [], pendingApprovals: [], touchedFilesByThread: {},
  projects: [{ projectId: "p", machineId: "a", name: "官网改版", cwd: "/fixture", createdAt: at, updatedAt: at }],
  threads: [
    { threadId: "t-agy", projectId: "p", entryId: "agy", modelId: "Gemini 3 Pro", title: "修复登录页", status: "running", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at,
      lastRouteAttribution: { source: "agy", account: null, alias: "主力号", why: "额度最多" } },
    { threadId: "t-codex", projectId: "p", entryId: "codex", title: "写周报", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at },
  ],
});
const row = (user: string, pos: number, extra: Partial<P.RoutingAccountRow> = {}): P.RoutingAccountRow =>
  ({ user, name: user.toUpperCase(), pos, first: pos === 0, state: "ready", left: 80 - pos * 30, today: pos + 1, week: (pos + 1) * 10, bound: 0, planLabel: "Pro", ...extra });
const routing = (): P.GatewayRoutingResponse => ({
  at, machine, canChange: true, canArrangeAccounts: true, claudeNote: "", revision: "r1",
  agy: { strategy: "", accounts: [row("a", 0), row("b", 1), row("c", 2)] },
  codex: { strategy: "order", accounts: [] },
  lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [
    { id: "s1", name: "渠道一", revision: "rv1", enabled: true, remainingPct: 60, health: "ok", modelCount: 2 },
    { id: "s2", name: "渠道二", revision: "rv2", enabled: true, remainingPct: 20, health: "partial", modelCount: 1 },
  ] },
  models: [
    { id: "m-alpha", name: "Alpha 模型", offers: [{ source: "s1", enabled: true }, { source: "s2", enabled: false }] },
    { id: "m-beta", name: "Beta 模型", offers: [{ source: "s1", enabled: true }, { source: "s2", enabled: true }] },
  ],
  mcpConnections: [],
});
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  // SelectMenu closes itself when its trigger is off-screen; give elements a real on-screen box.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 300, 180, 28));
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { a: { config, status: "online", snapshot } }, activeLoginSessions: {} });
  clearResourceStore();
  vi.spyOn(RemoteKernelClient.prototype, "gatewayLiveFeed").mockResolvedValue({ events: [
    { at, entryId: "agy", provider: "agy", model: "Gemini 3 Pro", account: "主力号", status: "ok", durationMs: 1200, why: "额度最多" },
  ] });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const buttons = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].filter(b => b.textContent === label);
async function press(b: Element | undefined) { expect(b).toBeDefined(); expect((b as HTMLButtonElement).disabled).toBe(false); await act(async () => (b as HTMLButtonElement).click()); }
const panelSources = [{ id: "agy", name: "AGY" }, { id: "codex", name: "Codex" }];
async function renderPanel(data = routing()) {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({ machine, at, sources: [], error: null });
  const read = vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockResolvedValue(data);
  await act(async () => root.render(h(AccountManagerPanel, { nodeId: "a", sources: panelSources, showDiagnostics: true })));
  return read;
}

it("draws one flow card per conversation (conversation → model → account) and opens the conversation on click", async () => {
  await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "a" })));
  const cards = [...document.querySelectorAll('[data-testid="flow-card"]')];
  expect(cards).toHaveLength(2);
  const agy = cards.find(c => c.textContent!.includes("修复登录页"))!;
  for (const part of ["官网改版", "Gemini 3 Pro", "主力号", "额度最多", "AGY"]) expect(agy.textContent).toContain(part);
  // An unconfirmed route is labelled truthfully without guessing from unrelated events.
  expect(cards.find(c => c.textContent!.includes("写周报"))!.textContent).toContain("未记录账号");
  const seq = wb.useWorkbench.getState().mainOpenSeq;
  await press(agy);
  expect(wb.useWorkbench.getState().mainOpenSeq).toBe(seq + 1);
  expect(wb.useWorkbench.getState().selected).toEqual({ nodeId: "a", threadId: "t-agy" });
});

it("filters flow cards by agent with capsules", async () => {
  await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "a" })));
  await press(buttons("Codex")[0]);
  const cards = [...document.querySelectorAll('[data-testid="flow-card"]')];
  expect(cards).toHaveLength(1);
  expect(cards[0].textContent).toContain("写周报");
  expect(buttons("Codex")[0].getAttribute("aria-pressed")).toBe("true");
});

it("renders GlobalRoutingDrawer with LiveRoutingFeed and omits duplicate MCP list and tables", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({ backendMode: "own", magpie: { running: true } } as never);
  vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockResolvedValue(routing());
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
  await act(async () => root.render(h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "a" })));
  expect(document.querySelector('[data-testid="usage-global-rules-drawer"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="live-routing-feed"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="mcp-connections"]')).toBeNull();
  expect(document.querySelector("table,select,datalist")).toBeNull();
});

it("shows per-pool micro-strategy pills on AccountManagerPanel and global routing controls in GlobalRoutingDrawer", async () => {
  await renderPanel();
  const set = vi.spyOn(RemoteKernelClient.prototype, "setRoutingStrategy").mockResolvedValue(routing());
  const pills = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="pool-micro-strategy-agy"] button')];
  expect(pills.map(c => c.textContent)).toEqual(["均衡消耗", "优先用满", "固定主力"]);
  await press(pills[2]);
  expect(set).toHaveBeenCalledWith({ engine: "agy", routing: "order", revision: "r1" });

  vi.spyOn(RemoteKernelClient.prototype, "gatewayStatus").mockResolvedValue({ backendMode: "own", magpie: { running: true } } as never);
  await act(async () => root.render(h(GlobalRoutingDrawer, { open: true, onClose: vi.fn(), nodeId: "a" })));
  const lennyCard = document.querySelector('[data-testid="lenny-routing-card"]')!;
  expect(lennyCard).toBeTruthy();
  await press(buttons("按顺位", lennyCard)[0]);
  expect(set).toHaveBeenLastCalledWith({ engine: "lenny", routing: "order", revision: "r1" });
});

it("lists accounts as #1/#2/#3 with plan, mini quota and calls, and moves them with top / up / down", async () => {
  await renderPanel();
  const first = vi.spyOn(RemoteKernelClient.prototype, "setAccountFirst").mockResolvedValue(routing());
  const order = vi.spyOn(RemoteKernelClient.prototype, "setAccountOrder").mockResolvedValue(routing());
  const rows = () => [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
  expect(rows()).toHaveLength(3);
  expect(rows()[0].textContent).toContain("#1");
  expect(rows()[1].textContent).toContain("#2");
  expect(rows()[2].textContent).toContain("#3");
  expect(rows()[1].textContent).toContain("Pro");
  expect(rows()[1].textContent).toContain("今日 2 · 7天 20");
  expect(buttons("置顶", rows()[0])[0].disabled).toBe(true);
  expect(buttons("上移", rows()[0])[0].disabled).toBe(true);
  expect(buttons("下移", rows()[2])[0].disabled).toBe(true);

  await press(buttons("置顶", rows()[2])[0]);
  expect(first).toHaveBeenCalledWith({ engine: "agy", user: "c", revision: "r1" });
  await press(buttons("上移", rows()[1])[0]);
  expect(order).toHaveBeenLastCalledWith({ engine: "agy", users: ["b", "a", "c"], revision: "r1" });
  await press(buttons("下移", rows()[1])[0]);
  expect(order).toHaveBeenLastCalledWith({ engine: "agy", users: ["a", "c", "b"], revision: "r1" });
});

it("toggles gateway models via unified switch, filters by search, and disables a filtered group without modal", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockResolvedValue(routing());
  vi.spyOn(wb, "invokeCapability").mockResolvedValue({ result: { providers: [] }, idempotentReplay: false });
  const models = vi.spyOn(RemoteKernelClient.prototype, "updateModels").mockResolvedValue(routing());
  await act(async () => root.render(h(ModelSwitchboardView, { nodeId: "a" })));
  const rows = () => [...document.querySelectorAll('[data-testid="switchboard-model-row"]')];
  expect(rows()).toHaveLength(2);
  const alphaToggle = document.querySelector<HTMLButtonElement>('[data-testid="switchboard-toggle-gateway::m-alpha"]')!;
  expect(alphaToggle.getAttribute("aria-checked")).toBe("mixed");
  await press(alphaToggle);
  expect(models).toHaveBeenCalledWith({
    sources: [
      { source: "s1", revision: "rv1", changes: [{ id: "m-alpha", enabled: false }] },
      { source: "s2", revision: "rv2", changes: [{ id: "m-alpha", enabled: false }] },
    ],
  });

  const search = document.querySelector<HTMLInputElement>('[data-testid="switchboard-search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "beta");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rows().map(c => c.textContent)).toEqual([expect.stringContaining("Beta")]);

  models.mockClear();
  await press(document.querySelector('[data-testid="switchboard-disable-group"]')!);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(models).toHaveBeenCalledWith({
    sources: [
      { source: "s1", revision: "rv1", changes: [{ id: "m-beta", enabled: false }] },
      { source: "s2", revision: "rv2", changes: [{ id: "m-beta", enabled: false }] },
    ],
  });
});

it("shows a concise error instead of staying silent when routing fails to load", async () => {
  vi.spyOn(RemoteKernelClient.prototype, "gatewayAccounts").mockResolvedValue({ accounts: [], error: null });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayQuotas").mockResolvedValue({ machine, at, sources: [], error: null });
  vi.spyOn(RemoteKernelClient.prototype, "gatewayRouting").mockRejectedValue(new RemoteHttpError(503, "unavailable"));
  vi.mocked(RemoteKernelClient.prototype.gatewayLiveFeed).mockRejectedValue(new RemoteHttpError(503, "unavailable"));
  await act(async () => root.render(h(AccountManagerPanel, { nodeId: "a", sources: panelSources, showDiagnostics: true })));
  expect(document.querySelector('[data-testid="routing-load-error"]')?.textContent).toContain("分流与模型路由读取失败");
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
});
