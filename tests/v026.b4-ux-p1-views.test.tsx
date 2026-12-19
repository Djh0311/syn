// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { LiveRoutingFeed } from "../src/renderer/features/usage/LiveRoutingFeed";
import { AccountManagerPanel } from "../src/renderer/features/usage/AccountManagerPanel";
import { QuotaMeter } from "../src/renderer/widgets/AccountCard/QuotaMeter";
import { StackedUsageChart, providers } from "../src/renderer/features/usage/UsageCharts";
import { estimateNextCronRun } from "../src/renderer/features/bots/BotsView";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { BotScheduleStage, ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { matchesCron } from "../src/kernel/cron";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { MemoryView } from "../src/renderer/features/memory/MemoryView";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import { OpsView, opsTabs } from "../src/renderer/features/ops/OpsView";
import AuditView from "../src/renderer/features/audit/AuditView";
import { App } from "../src/renderer/App";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const at = "2026-12-02T04:00:00.000Z";
const machine = { machineId: "n1", displayName: "测试机甲", hostname: "host-1", osKind: "linux" as const };
const config1 = { nodeId: "n1", label: "主机甲", baseUrl: "http://127.0.0.1:18940", token: "tok", isLocal: true };
const config2 = { nodeId: "n2", label: "远端乙", baseUrl: "http://127.0.0.2:18940", token: "tok", isLocal: false };

function makeThread(
  threadId: string,
  title: string,
  extra: Partial<P.ThreadRecord> = {},
): P.ThreadRecord {
  return {
    threadId,
    projectId: "p1",
    entryId: "codex",
    modelId: "gpt-5.4",
    title,
    status: "idle",
    originKind: "user",
    queuedCount: 0,
    archived: false,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    ...extra,
  };
}

function makeSnapshot(overrides: Partial<P.KernelSnapshot> = {}): P.KernelSnapshot {
  return P.KernelSnapshot.parse({
    epoch: "b4-p1",
    seq: 1,
    machine,
    entries: [
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        installed: true,
        automationAllowed: false,
        models: [{ modelId: "claude-sonnet-4", name: "Claude Sonnet 4" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        automationAllowed: true,
        models: [{ modelId: "gpt-5.4", name: "GPT-5.4" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "devin",
        label: "Devin",
        command: "devin",
        installed: true,
        automationAllowed: true,
        models: [{ modelId: "swe-1.5", name: "SWE 1.5" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      { projectId: "p1", machineId: "n1", name: "核心项目", cwd: "/tmp/p1", isSystem: false, createdAt: at, updatedAt: at },
    ],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    ...overrides,
  });
}

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function btnByText(text: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text,
  );
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

describe("Syn v0.2.6 Block 4 Wave 2 Track C — UX P1 Views", () => {
  it("UX-22: LiveRoutingFeed filters Claude/Devin and AccountManagerPanel shows top 3 24h threads & renewal due date", async () => {
    const now = new Date();
    const recentIso = new Date(now.getTime() - 2 * 3600_000).toISOString();
    const oldIso = new Date(now.getTime() - 30 * 3600_000).toISOString();
    const snap = makeSnapshot({
      threads: [
        makeThread("th-1", "最耗 Token 对话", { lastActivityAt: recentIso }),
        makeThread("th-2", "第二耗 Token 对话", { lastActivityAt: recentIso }),
        makeThread("th-3", "第三耗 Token 对话", { lastActivityAt: recentIso }),
        makeThread("th-4", "第四对话不该进前三", { lastActivityAt: recentIso }),
        makeThread("th-old", "超过24小时的旧对话", { lastActivityAt: oldIso }),
        makeThread("th-claude", "Claude 直连对话", { entryId: "claude", modelId: "claude-sonnet-4", lastActivityAt: recentIso }),
        makeThread("th-devin", "Devin 修复对话", { entryId: "devin", modelId: "swe-1.5", lastActivityAt: recentIso }),
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: snap } } });

    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayLiveFeed: vi.fn().mockResolvedValue({
        events: [
          { at: recentIso, entryId: "claude", provider: "claude", model: "Claude Sonnet 4", account: "official", status: "ok", durationMs: 120, why: "直连" },
          { at: recentIso, entryId: "devin", provider: "devin", model: "SWE 1.5", account: "devin@test", status: "ok", durationMs: 240, why: "首选" },
          { at: recentIso, entryId: "codex", provider: "codex", model: "GPT-5.4", account: "c@test", status: "ok", durationMs: 180, why: "首选" },
        ],
      }),
      gatewayStatus: vi.fn().mockResolvedValue({ backendMode: "own", machine, vault: { backend: "file", accountCount: 1, synOwnedCount: 1, activeLeaseCount: 0, quotaRevision: 0 } }),
      gatewayAccounts: vi.fn().mockResolvedValue({
        accounts: [
          { agent: "codex", email: "c@test", alias: null, preferred: true, poolRemoved: false, renewalOwner: "syn-gateway", canManage: true },
          { agent: "claude", email: "team@test", alias: null, preferred: false, poolRemoved: false, renewalOwner: null, canManage: false },
        ],
        error: null,
      }),
    } as unknown as RemoteKernelClient);

    await act(async () => root.render(h(LiveRoutingFeed, { nodeId: "n1" })));
    expect(btnByText("Claude")).toBeTruthy();
    expect(btnByText("Devin")).toBeTruthy();
    expect(btnByText("立即刷新")).toBeTruthy();

    await click(btnByText("Claude"));
    expect(document.querySelector('[data-testid="routing-log"] ol')?.textContent).toContain("Claude Sonnet 4");
    expect(document.querySelector('[data-testid="routing-log"] ol')?.textContent).not.toContain("SWE 1.5");

    await click(btnByText("Devin"));
    expect(document.querySelector('[data-testid="routing-log"] ol')?.textContent).toContain("SWE 1.5");
    expect(document.querySelector('[data-testid="routing-log"] ol')?.textContent).not.toContain("Claude Sonnet 4");

    const openSpy = vi.spyOn(store, "openBotThreadInMain").mockResolvedValue(undefined as never);
    const makeTurn = (id: string, threadId: string, recordedAt: string, totalTokens: number): P.TurnUsageRecord => ({
      id,
      recordedAt,
      threadId,
      projectId: "p1",
      entryId: "codex",
      provider: "codex",
      model: "gpt-5.4",
      effort: null,
      account: "c@test",
      accountAlias: null,
      accountWhy: null,
      routeSource: null,
      failoverFrom: null,
      usageStatus: "measured",
      inputTokens: totalTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens,
      unitPrice: null,
      estimatedUsd: 0.1,
      durationMs: 100,
      status: "ok",
      retryCount: 0,
    });
    const recentTurns: P.TurnUsageRecord[] = [
      makeTurn("u1", "th-1", recentIso, 15000),
      makeTurn("u2", "th-1", recentIso, 10000),
      makeTurn("u3", "th-2", recentIso, 12000),
      makeTurn("u4", "th-3", recentIso, 4000),
      makeTurn("u5", "th-4", recentIso, 1000),
      makeTurn("u6", "th-old", oldIso, 99999),
    ];
    const renewals: P.RenewalItem[] = [
      {
        id: "r1",
        category: "AI订阅额度",
        name: "Codex Pro",
        purpose: "主力代码",
        cycle: "月付",
        costRaw: "$200",
        nextDueDate: "2026-12-20",
        method: "自动扣款",
        risk: "P0",
        notes: "[gw:codex/c@test]",
        daysUntil: 18,
        alertLevel: "green",
        alertReason: null,
        missingDate: false,
        lowBalance: false,
        canQuickRenew: true,
        monthlyCostCny: null,
        monthlyCostUsd: 200,
        creditAmountCny: null,
        creditAmountUsd: null,
        gatewayAnchor: "codex/c@test",
      },
    ];

    await act(async () =>
      root.render(
        h(AccountManagerPanel, {
          nodeId: "n1",
          sources: [{ id: "claude", name: "Claude Team" }, { id: "codex", name: "Codex" }],
          recentTurns,
          renewals,
        }),
      ),
    );

    expect(document.body.textContent).not.toContain("Claude Team");
    const card = document.querySelector('[data-testid="gateway-account-card"]')!;
    expect(card.textContent).toContain("到期 2026-12-20");
    await click(card.querySelector('[data-testid="account-routing-btn"]'));
    const topBox = card.querySelector('[data-testid="account-routing-svg-panel"]')!;
    expect(topBox.textContent).toContain("实时分流连线");
    expect(topBox.textContent).toContain("最耗 Token 对话");
    expect(topBox.textContent).toContain("近 24h 消耗命中");
    expect(topBox.textContent).toContain("第二耗 Token 对话");
    expect(topBox.textContent).toContain("第三耗 Token 对话");
    expect(topBox.textContent).not.toContain("第四对话不该进前三");
    expect(topBox.textContent).not.toContain("超过24小时的旧对话");

    const jumpBtn = [...topBox.querySelectorAll("button")].find((b) => b.textContent?.includes("最耗 Token 对话"))!;
    await click(jumpBtn);
    expect(openSpy).toHaveBeenCalledWith("n1", "th-1");
  });

  it("UX-23: QuotaMeter renders future countdown with absolute title and preserves past/null/full labels; StackedUsageChart tooltip drops zero providers and sorts desc", async () => {
    expect(providers).toEqual(["codex", "agy", "lenny", "claude"]);

    const futureIso = new Date(Date.now() + (3 * 60 + 20) * 60_000 + 20_000).toISOString();
    const pastIso = new Date(Date.now() - 3600_000).toISOString();

    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(QuotaMeter, { label: "5h", pct: 60, reset: futureIso, compact: true, reserveResetSlot: true }),
          h(QuotaMeter, { label: "7d", pct: 40, reset: pastIso, compact: true, reserveResetSlot: true }),
          h(QuotaMeter, { label: "读数", pct: null, compact: true, reserveResetSlot: true }),
          h(QuotaMeter, { label: "满额", pct: 100, compact: true, reserveResetSlot: true }),
        ),
      ),
    );

    const meters = [...document.querySelectorAll('[data-testid="quota-meter"]')];
    expect(meters[0].textContent).toContain("3h 20m 后重置");
    expect(meters[0].getAttribute("title")).toContain("5h ·");
    expect(meters[0].getAttribute("title")).toContain(futureIso);
    expect(meters[1].textContent).toMatch(/上次重置 .* · 待刷新/);
    expect(meters[2].textContent).toContain("暂无读数");
    expect(meters[3].textContent).toContain("未消耗");

    const bucket = P.UsageBucket.parse({
      key: "2026-12-02",
      label: "12/02",
      codexUsd: 2,
      agyUsd: 10,
      lennyUsd: 0,
      claudeUsd: 5,
      codexTokens: 200,
      agyTokens: 1000,
      lennyTokens: 0,
      claudeTokens: 500,
      totalUsd: 17,
      totalTokens: 1700,
    });
    await act(async () => root.render(h(StackedUsageChart, { data: [bucket], metric: "usd" })));
    const barHitRect = document.querySelector('svg g rect[fill="transparent"]')!;
    await act(async () => {
      barHitRect.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip).toBeTruthy();
    const lines = [...tooltip.querySelectorAll("div")].map((d) => d.textContent);
    expect(lines).toEqual(["12/02 · $17.00", "AGY · $10.00", "Claude · $5.00", "Codex · $2.00"]);
    expect(tooltip.textContent).not.toContain("账号网关");
  });

  it("UX-25: BotsView isolates concurrent runSchedule busy states with Set and renders vendor icon, lastRunAt relative time, and next cron run", async () => {
    const pastRun = new Date(Date.now() - 5 * 60_000).toISOString();
    const snap = makeSnapshot({
      schedules: [
        {
          scheduleId: "s1",
          name: "晨报",
          projectId: "p1",
          entryId: "codex",
          modelId: "gpt-5.4",
          cron: "0 8 * * *",
          cronText: "每天 08:00",
          prompt: "summary",
          autoArchiveOnSuccess: true,
          enabled: true,
          lastRunAt: pastRun,
          createdAt: at,
          updatedAt: at,
        },
        {
          scheduleId: "s2",
          name: "夜检",
          projectId: "p1",
          entryId: "claude",
          modelId: "claude-sonnet-4",
          cron: "30 22 * * *",
          cronText: "每天 22:30",
          prompt: "check",
          autoArchiveOnSuccess: true,
          enabled: false,
          createdAt: at,
          updatedAt: at,
        },
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: snap } } });

    let resolve1!: () => void;
    let resolve2!: () => void;
    vi.spyOn(store, "runSchedule").mockImplementation((_nodeId, scheduleId) => {
      return new Promise<never>((resolve) => {
        if (scheduleId === "s1") resolve1 = () => resolve(undefined as never);
        else resolve2 = () => resolve(undefined as never);
      });
    });

    await act(async () =>
      root.render(
        h(
          "div",
          null,
          h(ScheduleSidebarPane, { mac: false, onSelectSchedule: vi.fn() }),
          h(BotScheduleStage, { node: { config: config1, status: "online", snapshot: snap }, job: snap.schedules[0], onEdit: vi.fn() }),
        ),
      ),
    );

    const row1 = document.querySelector('[data-schedule-row="n1:s1"]')!;
    const row2 = document.querySelector('[data-schedule-row="n1:s2"]')!;
    expect(row1.querySelector("svg")).toBeTruthy();
    expect(document.body.textContent).toContain("5 分钟前");
    expect(document.body.textContent).toContain("下次");
    expect(row2.textContent).not.toContain("下次 ");

    const estimated = estimateNextCronRun("0 8 * * *", Date.parse("2026-12-02T01:00:00Z"))!;
    expect(estimated).toBeInstanceOf(Date);
    expect(matchesCron("0 8 * * *", estimated)).toBe(true);

    const runBtn1 = document.querySelector<HTMLButtonElement>('[aria-label="立即执行 晨报"]')!;
    const runBtn2 = document.querySelector<HTMLButtonElement>('[aria-label="立即执行 夜检"]')!;
    await act(async () => runBtn1.click());
    await act(async () => runBtn2.click());
    expect(runBtn1.disabled).toBe(true);
    expect(runBtn2.disabled).toBe(true);

    await act(async () => {
      resolve1();
      await Promise.resolve();
    });
    expect(runBtn1.disabled).toBe(false);
    expect(runBtn2.disabled).toBe(true);

    await act(async () => {
      resolve2();
      await Promise.resolve();
    });
    expect(runBtn2.disabled).toBe(false);
  });

  it("UX-31: ArchivedView disables only the restoring row and shows vendor icon, model display name, and relative activity time", async () => {
    const oldTime = new Date(Date.now() - 3 * 3600_000).toISOString();
    const snap = makeSnapshot({
      threads: [
        makeThread("a1", "归档一", { archived: true, lastActivityAt: oldTime }),
        makeThread("a2", "归档二", { entryId: "claude", modelId: "claude-sonnet-4", archived: true, lastActivityAt: oldTime }),
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: snap } } });

    let resolveRestore!: () => void;
    vi.spyOn(store, "updateThread").mockImplementation(
      () => new Promise<never>((resolve) => { resolveRestore = () => resolve(undefined as never); }),
    );

    await act(async () => root.render(h(ArchivedView, { openThread: vi.fn() })));
    expect(document.querySelector('[aria-label="搜索已归档对话或项目…"]')).toBeTruthy();

    const row1 = document.querySelector('[data-archived-thread="a1"]')!;
    const row2 = document.querySelector('[data-archived-thread="a2"]')!;
    expect(row1.textContent).toContain("GPT-5.4");
    expect(row1.textContent).toContain("3 小时前");
    expect(row1.querySelector("svg")).toBeTruthy();
    expect(btnByText("查看", row1)).toBeTruthy();

    const restore1 = btnByText("恢复", row1)!;
    const restore2 = btnByText("恢复", row2)!;
    await act(async () => restore1.click());
    expect(restore1.disabled).toBe(true);
    expect(restore2.disabled).toBe(false);

    await act(async () => {
      resolveRestore();
      await Promise.resolve();
    });
    expect(restore1.disabled).toBe(false);
  });

  it("UX-32: CommandPalette passes hit line/query to openKnowledge, MemoryView highlights via TreeWalker without innerHTML, and App preserves workflowIds on project creation", async () => {
    const memorySrc = readFileSync("src/renderer/features/memory/MemoryView.tsx", "utf8");
    expect(memorySrc).not.toMatch(/innerHTML|dangerouslySetInnerHTML/);

    const snap = makeSnapshot();
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: snap } } });

    vi.spyOn(store, "governanceClient").mockReturnValue({
      searchKb: vi.fn().mockResolvedValue([
        { relPath: "精华层/架构笔记.md", title: "架构笔记", line: 4, snippet: "包含关键锚点词的句子" },
      ]),
    } as unknown as RemoteKernelClient);

    const openKnowledge = vi.fn();
    vi.useFakeTimers();
    await act(async () =>
      root.render(
        h(CommandPalette, {
          close: vi.fn(),
          openThread: vi.fn(),
          newChat: vi.fn(),
          openKnowledge,
        }),
      ),
    );
    const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="搜索对话、项目或页面"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "关键锚点词");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    vi.useRealTimers();

    const kbOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
      o.textContent?.includes("架构笔记"),
    )!;
    await click(kbOption);
    expect(openKnowledge).toHaveBeenCalledWith("n1", "精华层/架构笔记.md", {
      line: 4,
      query: "关键锚点词",
      snippet: "包含关键锚点词的句子",
    });

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      startupContext: {
        docPath: "我是谁.md",
        label: "我是谁（精简版）",
        charCount: 2,
        content: "我",
        fullContent: "我",
        verificationHint: "",
        promptBlock: "我",
        includesProjectCards: false,
        updatedAt: at,
      },
      dailyState: null,
      proposals: [],
      history: [],
    });
    vi.spyOn(store, "listKbShelves").mockResolvedValue([
      {
        name: "精华层",
        docs: [
          { relPath: "精华层/架构笔记.md", title: "架构笔记", shelf: "精华层", sizeBytes: 42, updatedAt: at, readOnly: false },
        ],
      },
    ]);
    vi.spyOn(store, "readKbDoc").mockResolvedValue({
      relPath: "精华层/架构笔记.md",
      title: "架构笔记",
      shelf: "精华层",
      sizeBytes: 42,
      updatedAt: at,
      readOnly: false,
      content: "# 标题\n\n第2行\n\n这里包含关键锚点词和更多内容。",
    });

    await act(async () =>
      root.render(
        h(MemoryView, {
          askWithDoc: vi.fn(),
          kbJumpTarget: { nodeId: "n1", relPath: "精华层/架构笔记.md", line: 4, query: "关键锚点词", snippet: "包含关键锚点词的句子", seq: 1 },
        }),
      ),
    );

    const banner = document.querySelector('[data-testid="kb-hit-banner"]')!;
    expect(banner.textContent).toContain("命中第 4 行 · 关键锚点词");
    const mark = document.querySelector("mark[data-kb-highlight]")!;
    expect(mark).toBeTruthy();
    expect(mark.textContent).toBe("关键锚点词");
    expect(scrollSpy).toHaveBeenCalledWith({ block: "center" });

    // App.tsx: openKnowledge does not create a thread, and pendingNewChatInit preserves workflowIds across project creation.
    const emptyProjSnap = makeSnapshot({ projects: [] });
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: emptyProjSnap } } });
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
    vi.spyOn(store, "getWorkflows").mockResolvedValue({
      items: [{ id: "wf-1", title: "流程一", body: "1. 步骤一", source: "user", updatedAt: at }],
    } as never);
    const createThreadSpy = vi.spyOn(store, "createThread");
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：createProject 返回 ProjectRecord 供新建项目弹窗衔接 Harness 绑定/补齐
    const createProjectSpy = vi.spyOn(store, "createProject").mockImplementation(async (id, req) => {
      store.applyWorkbenchEvent(id, {
        type: "project-updated",
        project: { projectId: "p-created", machineId: id, name: req.name, cwd: req.cwd, isSystem: false, archived: false, createdAt: at, updatedAt: at },
      });
      return { projectId: "p-created", machineId: id, name: req.name, cwd: req.cwd, isSystem: false, archived: false, createdAt: at, updatedAt: at } as P.ProjectRecord;
    });

    await act(async () => root.render(h(App)));
    await click(btnByText("资源"));
    const wfTab = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("工作流"));
    await vi.waitFor(() => expect(wfTab()).toBeTruthy());
    await click(wfTab());
    await vi.waitFor(() => expect(btnByText("带入新对话")).toBeTruthy());
    await click(btnByText("带入新对话"));
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("添加项目");
    const inputs = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])');
    await act(async () => {
      for (const [i, val] of ["新项目", "/tmp/new-proj"].entries()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs[i], val);
        inputs[i].dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await click(document.querySelector('[role="dialog"] button[type="submit"]'));
    expect(createProjectSpy).toHaveBeenCalled();
    expect(store.useWorkbench.getState().draftChat?.workflowIds).toEqual(["wf-1"]);
    expect(createThreadSpy).not.toHaveBeenCalled();
  });

  it("UX-33: ToolboxView pauses log auto-scroll on scroll up and hides/restores discovery candidates; OpsView shows graded dispatch toasts", async () => {
    const snap = makeSnapshot({
      tools: [
        { toolId: "t1", name: "日志工具", purpose: "测试", kind: "daemon", command: "echo hi", cwd: "/tmp", status: "running", createdAt: at, updatedAt: at },
      ],
    });
    store.useWorkbench.setState({ nodes: { n1: { config: config1, status: "online", snapshot: snap } } });
    vi.spyOn(store, "readToolLogs").mockResolvedValue({
      lines: ["line 1", "line 2"],
      truncated: false,
      tool: snap.tools[0],
    });
    vi.spyOn(store, "subscribeToolLogs").mockImplementation(() => () => {});
    vi.spyOn(store, "discoverTools").mockResolvedValue([
      { candidateId: "cand-1", name: "旧脚本", purpose: "老旧", kind: "oneshot", command: "old.sh", cwd: "/tmp", source: "kb", sourceDetail: "d", alreadyRegistered: true },
      { candidateId: "cand-2", name: "新脚本", purpose: "实用", kind: "oneshot", command: "new.sh", cwd: "/tmp", source: "kb", sourceDetail: "d", alreadyRegistered: false },
    ]);
    vi.spyOn(store, "governanceClient").mockReturnValue({
      gatewayRealtimeState: vi.fn().mockRejectedValue(new Error("skip")),
      listCapabilityCatalog: vi.fn().mockRejectedValue(new Error("skip")),
    } as unknown as RemoteKernelClient);

    const logScrollSpy = vi.fn();
    Element.prototype.scrollIntoView = logScrollSpy;

    await act(async () => root.render(h(ToolboxView, { openChat: vi.fn() })));
    await click(btnByText("日志"));
    const scrollBox = document.querySelector<HTMLDivElement>('[data-testid="toolbox-logs-scroll"]')!;
    Object.defineProperty(scrollBox, "scrollHeight", { value: 500, configurable: true });
    Object.defineProperty(scrollBox, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(scrollBox, "scrollTop", { value: 100, writable: true, configurable: true });
    await act(async () => {
      scrollBox.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const backBtn = document.querySelector('[data-testid="logs-scroll-bottom"]')!;
    expect(backBtn.textContent).toContain("↓ 回到底部");
    await click(backBtn);
    expect(document.querySelector('[data-testid="logs-scroll-bottom"]')).toBeNull();

    await click(btnByText("自动发现本机脚本"));
    expect(document.body.textContent).toContain("旧脚本");
    await click(btnByText("隐藏过时候选"));
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("旧脚本");
    expect(btnByText("显示已隐藏 (1)")).toBeTruthy();
    await click(btnByText("显示已隐藏 (1)"));
    expect(document.querySelector('[data-testid="discovery-hidden-list"]')?.textContent).toContain("旧脚本");
    await click(btnByText("恢复显示"));
    expect(document.querySelector('[data-testid="discovery-hidden-list"]')).toBeNull();

    // OpsView graded dispatch toasts and 3-tab contract.
    expect([...opsTabs]).toEqual(["机器与算力", "监控与告警", "备份与维护"]);
    const dispatchMock = vi
      .fn()
      .mockResolvedValueOnce({ configured: true, sent: ["a"], recovered: [], failed: [], skipped: 0 })
      .mockResolvedValueOnce({ configured: true, sent: [], recovered: [], failed: [], skipped: 2 })
      .mockResolvedValueOnce({ configured: true, sent: [], recovered: [], failed: ["webhook error"], skipped: 0 })
      .mockResolvedValueOnce({ configured: true, sent: [], recovered: [], failed: [], skipped: 0 });
    vi.spyOn(store, "governanceClient").mockReturnValue({
      opsDevices: async () => ({ devices: [], missedJobs: [] }),
      opsMonitors: async () => ({
        komari: { configured: false, nodes: [] },
        uptimeKuma: { status: "not_configured", monitors: [] },
        sentry: { configured: false, issues: [] },
        warnings: [],
      }),
      opsAlerts: async () => ({ alerts: [], missedJobs: [], feishu: { configured: true, enabled: true, signingConfigured: false } }),
      replayNotificationDeliveries: async () => ({ entries: [] }),
      opsConfigGet: async () => ({ feishu: { configured: true, enabled: true, signingConfigured: false }, sentry: { configured: false } }),
      opsAlertsDispatch: dispatchMock,
    } as unknown as RemoteKernelClient);

    const toastSuccess = vi.spyOn(toast, "success");
    const toastInfo = vi.spyOn(toast, "info");
    const toastError = vi.spyOn(toast, "error");

    await act(async () => root.render(h(OpsView)));
    await click(btnByText("监控与告警"));
    await click(btnByText("立即检查并推送"));
    expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining("发送 1 条告警"));

    await click(btnByText("立即检查并推送"));
    expect(toastInfo).toHaveBeenCalledWith("本次检查未新发告警（跳过/静默 2 项）");

    await click(btnByText("立即检查并推送"));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("推送失败"));

    await click(btnByText("立即检查并推送"));
    expect(toastInfo).toHaveBeenCalledWith("当前无告警，未触发推送");
  });

  it("UX-34: AuditView labels multi-machine StatTile scopes, jumps to original targets, and contains zero forbidden words", async () => {
    const auditSrc = readFileSync("src/renderer/features/audit/AuditView.tsx", "utf8");
    expect(auditSrc).not.toMatch(/治理中心|拍板|落槌|内核/);

    const snap = makeSnapshot({
      threads: [
        makeThread("t-target", "目标对话", { modelId: undefined }),
      ],
    });
    store.useWorkbench.setState({
      nodes: {
        n1: { config: config1, status: "online", snapshot: snap },
        n2: { config: config2, status: "online", snapshot: snap },
      },
      pageNodeChoice: "n1",
    });

    vi.spyOn(store, "listAudit").mockResolvedValue([
      {
        auditId: crypto.randomUUID(),
        moduleId: "memory",
        caller: "desktop",
        capabilityId: "write_kb_doc",
        status: "ok",
        undoable: false,
        summary: "修改了知识库笔记",
        target: "kb:精华层/架构.md",
        createdAt: at,
      },
      {
        auditId: crypto.randomUUID(),
        moduleId: "threads",
        caller: "desktop",
        capabilityId: "archive_thread",
        status: "ok",
        undoable: true,
        summary: "归档对话",
        target: "thread:t-target",
        createdAt: at,
      },
    ]);
    vi.spyOn(store, "listTrash").mockResolvedValue([]);
    vi.spyOn(store, "listRedlines").mockResolvedValue([]);

    const onNavigate = vi.fn();
    await act(async () => root.render(<AuditView onNavigate={onNavigate} />));

    expect(document.body.textContent).not.toMatch(/治理中心|拍板|落槌|内核/);
    expect(document.querySelectorAll("[data-audit-summary] [data-stat]")).toHaveLength(0);
    expect(document.querySelector('[aria-label="搜索操作记录"]')).toBeTruthy();
    expect(document.body.textContent).toContain("知识库文件：精华层/架构.md");
    expect(document.body.textContent).toContain("对象：thread:t-target");

    const jumpButtons = [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "查看原对象 ↗");
    expect(jumpButtons).toHaveLength(2);
    await click(jumpButtons[0]);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "kb", nodeId: "n1", relPath: "精华层/架构.md" });
    await click(jumpButtons[1]);
    expect(onNavigate).toHaveBeenCalledWith({ kind: "thread", nodeId: "n1", threadId: "t-target" });
  });
});
