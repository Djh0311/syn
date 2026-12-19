// @vitest-environment happy-dom
import { ensureTestStorage } from "./testStorage";
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { visibleQuotaSources } from "../src/renderer/store/quotaDisplay";
import WorkflowsView, { workflowBlurb } from "../src/renderer/features/capabilities/WorkflowsView";
import { MemoryView } from "../src/renderer/features/memory/MemoryView";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import { KernelSnapshot, LedgerItem, type InboxItem, type InboxResponse, type MorningReport, type OverviewPayload } from "../src/shared/protocol";

vi.mock("../src/shared/remoteClient", async original => ({
  ...await original<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class { start() {} },
}));

const at = new Date().toISOString();
const bot = { botId: "b1", name: "总控助理", entryId: "agent", mode: "persistent" as const, recipeFile: "recipe.md", allowedCommands: [],
  maxNativeCompacts: 2, nativeCompactCount: 0, compactTriggerRatio: 0.6, postCompactRolloverRatio: 0.58, fallbackRolloverRatio: 0.65,
  status: "error" as const, createdAt: at, updatedAt: at };
const schedule = { scheduleId: "s1", projectId: "p", name: "晨间刷新", cron: "0 8 * * *", prompt: "刷新", entryId: "agent",
  enabled: true, autoArchiveOnSuccess: true, lastRunAt: at, lastOutcome: "ok", createdAt: at, updatedAt: at };
const snapshot = KernelSnapshot.parse({ epoch: "e", seq: 1, machine: { machineId: "m", displayName: "M", hostname: "m", osKind: "linux" },
  entries: [{ id: "agent", label: "测试", command: "mock", installed: true, models: [], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }],
  projects: [{ projectId: "p", machineId: "m", name: "项目甲", cwd: "/tmp/p", createdAt: at, updatedAt: at }],
  threads: [{ threadId: "t", projectId: "p", entryId: "agent", title: "在跑", status: "running", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at }],
  pendingApprovals: [], touchedFilesByThread: {}, bots: [bot], schedules: [schedule],
  pendingGavels: [{ id: "g1", capabilityId: "x", caller: "desktop", category: "destructive_delete", argsDigest: "d", summary: "删除", argsPreview: "{}",
    createdAt: Date.now(), expiresAt: Date.now() + 60000, status: "pending" }] });
const config = { nodeId: "a", label: "本机", baseUrl: "http://fixture.invalid", token: "fixture", isLocal: true };

const ledger = (itemId: string, number: number, overviewStatus: "unhandled" | "awaiting_acceptance" | "dispatched", title: string) =>
  LedgerItem.parse({ itemId, number, title, detail: title, projectName: "项目甲", category: "decision", decisionStatus: "user_confirmed",
    deliveryStatus: overviewStatus === "unhandled" ? "not_started" : "in_progress", overviewStatus, originAuthor: "ai",
    authorEvidence: { verified: true, note: "测试" }, sources: [], deliveryEvidence: { artifacts: [], rejectionNotes: [] }, createdAt: at, updatedAt: at });
const renewal = (id: string, name: string, alertLevel: "red" | "yellow", daysUntil: number) => ({ id, name, alertLevel, daysUntil,
  category: "域名证书", purpose: "", cycle: "年付", costRaw: "USD 10", nextDueDate: "2026-12-01", method: "手动续费", risk: "P0", notes: "",
  alertReason: "快到期", missingDate: false, lowBalance: false, canQuickRenew: true, monthlyCostCny: null, monthlyCostUsd: null, creditAmountCny: null, creditAmountUsd: null });
const overview = {
  decisions: [ledger("d1", 1, "unhandled", "要不要换数据库"), ledger("d2", 2, "awaiting_acceptance", "首页改版"), ledger("d3", 3, "dispatched", "接口迁移"), ledger("d4", 4, "unhandled", "第四件事")],
  pendingIdeas: [], closedItems: [], projects: [], health: [], recentActivity: [],
  fleetDevices: [
    { name: "东京节点", id: "tokyo", scannedAt: at, scanDate: null, runningCount: 3, issues: ["磁盘 92%"], status: "warn" },
    { name: "家里台式机", id: "home", scannedAt: at, scanDate: null, runningCount: 5, issues: [], status: "ok" },
  ],
  renewals: { initialized: true, redAlerts: [renewal("r1", "example.com", "red", 2)], yellowWindow: [renewal("r2", "VPS", "yellow", 9)], greenAudit: [],
    summary: { totalCount: 5, redCount: 1, yellowCount: 1, greenCount: 3, missingP0Count: 0, monthlyFixedCny: 0, monthlyFixedUsd: 0, activeCreditCny: 0, activeCreditUsd: 0 } },
} as unknown as OverviewPayload;
const morning: MorningReport = { date: "2026-11-26", relPath: null, summaryLines: ["- 今天要续费 example.com", "## 记忆整理完成", "第三条", "第四条不显示"], changes: [], pendingDecisions: [] };
const quotas = { at, machine: snapshot.machine, sources: [
  { id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 80, bottleneckPct: 12, accounts: [{ id: "c", label: "c", available: true, state: "ready", windows: [] }], pools: [] },
  { id: "warp", name: "Warp", kind: "agent", health: "paused", remainingPct: null, accounts: [], pools: [] },
  { id: "agy", name: "AGY", kind: "agent", health: "ok", remainingPct: 64, accounts: [{ id: "x", label: "x", available: false, state: "off", windows: [] }, { id: "y", label: "y", available: true, state: "ready", windows: [] }], pools: [] },
  { id: "factory", name: "Factory", kind: "agent", health: "ok", remainingPct: 50, accounts: [{ id: "z", label: "z", available: false, state: "off", windows: [] }], pools: [] },
] };

let root: Root, el: HTMLElement, previous: ReturnType<typeof store.useWorkbench.getState>;
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  previous = store.useWorkbench.getState();
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(previous, true);
  clearResourceStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = async (view: ReactElement) => { await act(async () => root.render(view)); await act(async () => {}); };
const click = async (target: Element | null | undefined) => {
  expect(target).toBeTruthy();
  await act(async () => (target as HTMLElement).click());
};
const button = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(b => b.textContent?.trim() === text);

it("TodoInboxView surfaces pending decisions, renewal alerts, and ops alerts cleanly", async () => {
  store.useWorkbench.setState({ nodes: { a: { config, snapshot, status: "online" } } });
  const inboxItems: InboxItem[] = [
    {
      id: "gavel:a:g1",
      group: "decisions",
      sourceKind: "gavel",
      sourceLabel: "落槌",
      severity: "warn",
      title: "删除",
      summary: "待安全确认",
      nodeId: "a",
      timestamp: at,
      payload: { kind: "gavel", gavel: snapshot.pendingGavels![0] },
    },
    {
      id: "renewal:r1",
      group: "decisions",
      sourceKind: "renewal",
      sourceLabel: "续费",
      severity: "critical",
      title: "example.com",
      summary: "快到期",
      nodeId: "a",
      timestamp: at,
      payload: { kind: "renewal", renewal: renewal("r1", "example.com", "red", 2) },
    },
    {
      id: "overview-decision:d1",
      group: "decisions",
      sourceKind: "overview_decision",
      sourceLabel: "总览",
      severity: "warn",
      title: "要不要换数据库",
      summary: "项目甲 · 总览.md 待定",
      nodeId: "a",
      timestamp: at,
      payload: { kind: "overview_decision", ledgerItem: ledger("d1", 1, "unhandled", "要不要换数据库") },
    },
  ];
  const inbox: InboxResponse = {
    revision: "rev-1",
    generatedAt: at,
    nodeId: "a",
    items: inboxItems,
    counts: {
      total: inboxItems.length,
      blocked: 0,
      decisions: inboxItems.length,
      reminders: 0,
      critical: 1,
      warn: 2,
      info: 0,
    },
    sourceErrors: [],
  };
  const props = { nodeId: "a", inbox, openThread: vi.fn(), openRenewals: vi.fn(), openOps: vi.fn(), openMemory: vi.fn(), openView: vi.fn(), openUsage: vi.fn() };
  await render(h(TodoInboxView, props));
  expect(el.querySelector('[data-testid="unified-inbox-pane"]')).toBeTruthy();
  expect(el.textContent).toContain("example.com");
  expect(el.textContent).toContain("要不要换数据库");
  expect(el.textContent).toContain("删除");
});

it("visibleQuotaSources filters paused sources and sources whose accounts are all switched off", () => {
  expect(visibleQuotaSources(quotas.sources as never).sources.map(r => r.id)).toEqual(["codex", "agy"]);
});

const workflows = [
  { id: "w1", title: "改完代码先测试", source: "团队规范", body: "来源：团队规范\n1. **先**跑单元测试\n2. 再跑类型检查\n3. 最后提交", relPath: "工作流.md" },
  { id: "w2", title: "发布前检查", source: "", body: "- 看看变更日志", relPath: "工作流.md" },
];
it("workflows are a card grid: title, short blurb and source; the card opens a dialog and delete runs in one step", async () => {
  vi.spyOn(store, "usePageNode").mockReturnValue({ nodeId: "a", online: [], nodes: [], choose: vi.fn() });
  vi.spyOn(store, "getWorkflows").mockResolvedValue({ items: workflows } as never);
  const del = vi.spyOn(store, "deleteWorkflow").mockResolvedValue({ items: [workflows[1]] } as never);
  const onNewChat = vi.fn();
  await render(h(WorkflowsView, { onNewChat }));
  const grid = el.querySelector('[data-testid="workflow-grid"]')!;
  expect(grid.className).toMatch(/grid-cols-2/);
  const cards = grid.querySelectorAll("[data-workflow-card]");
  expect(cards).toHaveLength(2);
  expect(cards[0].textContent).toContain("先跑单元测试 · 再跑类型检查");
  expect(cards[0].textContent).not.toContain("最后提交");
  expect(cards[0].querySelector(".line-clamp-2")).toBeTruthy();
  expect(cards[0].textContent).toContain("团队规范");
  expect(el.textContent).not.toContain("常用做事步骤");

  await click(button("带入新对话", cards[1]));
  expect(onNewChat).toHaveBeenCalledWith({ nodeId: "a", workflowIds: ["w2"] });
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await click(cards[0]);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.getAttribute("aria-label")).toBe("改完代码先测试");
  expect(dialog.textContent).toContain("最后提交");
  expect(dialog.textContent).toContain("来源 · 团队规范");
  // R1-B02 变更：工作流页改为统一只读汇聚，移除页面内编辑/删除按钮与宽屏编辑器，仅保留只读预览与带入新对话
  expect(button("编辑步骤", dialog)).toBeUndefined();
  expect(button("删除", dialog)).toBeUndefined();
  expect(button("删除", cards[0])).toBeUndefined();
  expect(button("带入新对话", dialog)).toBeTruthy();
  expect(del).not.toHaveBeenCalled();
});

it("workflow blurbs strip list and emphasis markers", () => {
  expect(workflowBlurb("来源：x\n\n- **一**\n2) 二\n三")).toBe("一 · 二");
});

it("cut pages drop their explanatory sub-titles", async () => {
  vi.spyOn(store, "usePageNode").mockReturnValue({ nodeId: "", online: [], nodes: [], choose: vi.fn() });
  await render(h(MemoryView, { askWithDoc: vi.fn() }));
  expect(el.textContent).toContain("知识");
  expect(el.textContent).not.toContain("知识库与长期记忆");
  await render(h(RenewalsView));
  expect(el.textContent).not.toContain("域名、订阅等资产的到期与续费");
  await render(h(WorkflowsView, { onNewChat: vi.fn() }));
  expect(el.textContent).not.toContain("常用做事步骤");
  store.useWorkbench.setState({ nodes: {} });
  await render(h(ToolboxView, { openChat: vi.fn() }));
  expect(el.textContent).toContain("暂无已登记的本机个人脚本");
  expect(el.textContent).not.toContain("你自己的脚本和小工具");
});
