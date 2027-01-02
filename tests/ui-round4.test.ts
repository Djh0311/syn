// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quotaSources, validResetAt } from "../src/infra/gateway/quotas";
import { agyWindowRank, quotaSummary } from "../src/infra/gateway/ssot";
import { isValidResetAt, resetLabel } from "../src/renderer/store/gatewayLabels";
import { UsageView } from "../src/renderer/features/usage/UsageView";
import { McpPanel, classifyMcpCategory } from "../src/renderer/features/capabilities/McpPanel";
import { FloatingQuotaRings, QuotaProvider } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { computeThreadTokenSpeed, formatTokSpeed } from "../src/renderer/widgets/ChatCore/PlanPanel";
import { PageHeader, RightPanelContext } from "../src/renderer/ui";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import type { QuotaSource, TranscriptItem } from "../src/shared/protocol";

const at = "2026-11-26T14:00:00.000Z";
const machine = { machineId: "m1", displayName: "Mac", hostname: "mac", osKind: "mac" as const };
const snapshot: NonNullable<store.NodeView["snapshot"]> = {
  version: "0.1.9",
  epoch: "e1",
  seq: 1,
  machine,
  entries: [
    {
      id: "agy",
      label: "AGY",
      command: "agy",
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
    },
  ],
  projects: [
    { projectId: "p1", machineId: "m1", name: "syn-v2", cwd: "/tmp/syn-v2", isSystem: false, createdAt: at, updatedAt: at },
  ],
  threads: [
    {
      threadId: "t1",
      projectId: "p1",
      entryId: "agy",
      title: "速率测试对话",
      status: "idle",
      originKind: "user",
      queuedCount: 0,
      archived: false,
      permissionMode: "auto",
      usageUsed: 42_000,
      usageSize: 200_000,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    },
  ],
  terminals: [],
  tools: [],
  bots: [],
  schedules: [],
  notifications: [],
  pendingGavels: [],
  commands: [],
  pendingApprovals: [],
  touchedFilesByThread: {},
  settings: {},
};
const node: store.NodeView = {
  config: { nodeId: "n1", label: "Mac", baseUrl: "http://127.0.0.1:4771", token: "tok", isLocal: true },
  status: "online",
  snapshot,
};

let root: Root;
const click = async (el: Element | null) => {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "";
  localStorage.clear();
  clearResourceStore();
  store.useWorkbench.setState({
    nodes: { n1: node },
    selected: { nodeId: "n1", threadId: "t1" },
    draftChat: undefined,
    draftBotChat: undefined,
    items: [],
    loading: false,
    detailError: false,
    pageNodeChoice: "n1",
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe("Round 4 fixes & UX polish", () => {
  it("1. Filters epoch-0 sentinel reset timestamps, fixes AGY window alignment, and prefers fresh accounts in aggregate pools", async () => {
    // Epoch-0 sentinel from AGY unused 100% pools must be rejected at every layer.
    expect(validResetAt("1970-01-01T00:00:00Z")).toBeNull();
    expect(isValidResetAt("1970-01-01T00:00:00Z")).toBe(false);
    expect(resetLabel("1970-01-01T00:00:00Z")).toBe("未知");
    expect(validResetAt("2026-12-03T07:02:28Z")).toBe("2026-12-03T07:02:28Z");

    const summary = quotaSummary("agy", [
      { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", remainingPct: 84, resetsAt: "2026-12-03T02:53:16Z" },
      { id: "Gemini · 7 days", label: "Gemini · 7 天", remainingPct: 93, resetsAt: "2026-12-03T07:02:28Z" },
      { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", remainingPct: 100, resetsAt: "1970-01-01T00:00:00Z" },
      { id: "Gemini · 5 hours", label: "Gemini · 5 小时", remainingPct: 86, resetsAt: "2026-11-27T01:02:00Z" },
    ]);
    expect(summary.summaryWindows.map((w) => w.id)).toEqual([
      "Gemini · 5 hours",
      "Gemini · 7 days",
      "Claude & GPT · 5 hours",
      "Claude & GPT · 7 days",
    ]);
    // Claude & GPT 5h had epoch-0 reset, which must NOT trigger resetExpired!
    expect(summary.summaryWindows[2].resetsAt).toBeNull();
    expect(summary.summaryWindows[2].resetExpired).toBe(false);
    expect(agyWindowRank("Gemini 5h")).toBe(0);
    expect(agyWindowRank("Gemini 7d")).toBe(1);
    expect(agyWindowRank("Claude/GPT 5h")).toBe(2);
    expect(agyWindowRank("Claude/GPT 7d")).toBe(3);

    // Aggregate pools prefer fresh active accounts over stale snapshots.
    const freshTime = new Date().toISOString();
    const staleTime = "2026-10-01T00:00:00.000Z";
    const srcs = quotaSources(
      [
        {
          agent: "antigravity",
          user: "fresh@example.com",
          on: true,
          readAt: freshTime,
          windows: [
            { pool: "Gemini", name: "5 hours", used: 10, resetsAt: "2026-12-03T07:00:00Z" },
            { pool: "Claude & GPT", name: "5 hours", used: 0, resetsAt: "1970-01-01T00:00:00Z" },
          ],
        },
        {
          agent: "antigravity",
          user: "stale@example.com",
          on: true,
          readAt: staleTime,
          windows: [{ pool: "Gemini", name: "5 hours", used: 90, resetsAt: "2026-10-02T00:00:00Z" }],
        },
      ],
      [],
    );
    const agySrc = srcs.find((s) => s.id === "agy")!;
    expect(agySrc.pools.find((p) => p.id === "Gemini · 5 hours")?.remainingPct).toBe(90);
    expect(agySrc.accounts[0].windows.find((w) => w.id === "Claude & GPT · 5 hours")?.resetsAt).toBeNull();

    // Even when receiving an older backend payload with unsorted windows + epoch-0 reset, UsageView aligns them cleanly.
    const legacyPayloadSource: QuotaSource = {
      id: "agy",
      name: "AGY",
      kind: "agent",
      health: "ok",
      remainingPct: 84,
      bottleneckPct: 84,
      resetExpired: true,
      pools: [
        { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", remainingPct: 84, resetsAt: "2026-12-03T02:53:16Z" },
        { id: "Gemini · 5 hours", label: "Gemini · 5 小时", remainingPct: 86, resetsAt: "2026-11-27T01:02:00Z" },
        { id: "Gemini · 7 days", label: "Gemini · 7 天", remainingPct: 93, resetsAt: "2026-12-03T07:02:28Z" },
        { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", remainingPct: 100, resetsAt: "1970-01-01T00:00:00Z" },
      ],
      accounts: [
        {
          id: "a1@example.com",
          label: "a1@example.com",
          plan: "Google AI Ultra",
          state: "ready",
          available: true,
          nextResetAt: "2026-12-03T02:53:16Z",
          summaryWindows: [
            { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", leftPct: 84, resetsAt: "2026-12-03T02:53:16Z", resetExpired: false },
            { id: "Gemini · 5 hours", label: "Gemini · 5 小时", leftPct: null, resetsAt: null, resetExpired: false },
            { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", leftPct: 100, resetsAt: "1970-01-01T00:00:00Z", resetExpired: true },
            { id: "Gemini · 7 days", label: "Gemini · 7 天", leftPct: 93, resetsAt: "2026-12-03T07:02:28Z", resetExpired: false },
          ],
          windows: [
            { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", remainingPct: 84, resetsAt: "2026-12-03T02:53:16Z" },
          ],
        },
        {
          id: "a2@example.com",
          label: "a2@example.com",
          plan: "Google AI Pro",
          state: "ready",
          available: true,
          summaryWindows: [
            { id: "Gemini · 7 days", label: "Gemini · 7 天", leftPct: 93, resetsAt: "2026-12-03T07:02:28Z", resetExpired: false },
            { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", leftPct: 100, resetsAt: "1970-01-01T00:00:00Z", resetExpired: true },
            { id: "Gemini · 5 hours", label: "Gemini · 5 小时", leftPct: 87, resetsAt: "2026-11-27T01:08:00Z", resetExpired: false },
            { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", leftPct: 100, resetsAt: "1970-01-01T00:00:00Z", resetExpired: true },
          ],
          windows: [{ id: "Gemini · 5 hours", label: "Gemini · 5 小时", remainingPct: 87, resetsAt: "2026-11-27T01:08:00Z" }],
        },
      ],
    };
    // Two cards receive differently ordered measurements. Place like periods in the same columns.

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({ machine, at, sources: [legacyPayloadSource] });
    await act(async () => root.render(h(UsageView, { initialTab: "quota" })));

    const cards = [...document.querySelectorAll('[data-testid="gateway-account-card"]')];
    expect(cards).toHaveLength(2);
    expect(
      [...cards[0].querySelectorAll('[data-testid="quota-meter"]')].map((m) => m.getAttribute("data-label")),
    ).toEqual(["Gemini 5h", "Gemini 7d", "Claude/GPT 5h", "Claude/GPT 7d"]);
    expect(
      [...cards[1].querySelectorAll('[data-testid="quota-meter"]')].map((m) => m.getAttribute("data-label")),
    ).toEqual(["Gemini 5h", "Gemini 7d", "Claude/GPT 5h", "Claude/GPT 7d"]);
    // Must not render 01/01 epoch-0 text, and null Gemini 5h must show 暂无读数 instead of leaking nextResetAt.
    expect(document.body.textContent).not.toContain("01/01");
    expect(cards[0].querySelectorAll('[data-testid="quota-meter"]')[0].textContent).toContain("暂无读数");
    expect(cards[0].querySelectorAll('[data-testid="quota-meter"]')[1].textContent).toContain("剩 93%");
    expect(cards[0].querySelectorAll('[data-testid="quota-meter"]')[2].textContent).toContain("未消耗");
  });

  it("2. McpPanel categorizes by function, places enable switch on the right, distinguishes connection status by color, and filters cleanly", async () => {
    expect(classifyMcpCategory({ id: "notion", name: "Notion" })).toBe("knowledge");
    expect(classifyMcpCategory({ id: "framer", name: "Framer" })).toBe("design");
    expect(classifyMcpCategory({ id: "github", name: "GitHub" })).toBe("dev");
    expect(classifyMcpCategory({ id: "supabase", name: "Supabase" })).toBe("infra");
    expect(classifyMcpCategory({ id: "custom-tool", name: "自定义工具" })).toBe("other");

    vi.spyOn(store, "governanceClient").mockReturnValue({
      listMcpConnectionRecords: vi.fn().mockResolvedValue([
        { id: "notion", name: "notion", transport: "sse", managedBy: "gateway", enabled: true, status: "connected", toolCount: 12 },
        { id: "figma", name: "figma", transport: "http", managedBy: "gateway", enabled: true, status: "needs_login", authType: "oauth" },
        { id: "linear", name: "linear", transport: "sse", managedBy: "gateway", enabled: false, status: "stopped" },
        { id: "supabase", name: "supabase", transport: "http", managedBy: "gateway", enabled: true, status: "connected", toolCount: 5 },
        { id: "github", name: "github", transport: "stdio", managedBy: "gateway", enabled: true, status: "connected", toolCount: 18 },
      ]),
      getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:3450/mcp/hub", running: true }),
    } as never);

    await act(async () => root.render(h(McpPanel, { nodeId: "n1" })));
    expect(document.querySelector('[data-testid="mcp-list"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-group-knowledge"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-group-design"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-group-dev"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-group-infra"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-testid="mcp-row"]')).toHaveLength(6);
    expect(document.body.textContent).not.toContain("免登录");
    expect(document.body.textContent).not.toContain("工具数未知");

    // Enable switches live inside the right-hand actions container on switchable rows.
    const switchRows = [...document.querySelectorAll('[data-testid="mcp-row-actions"]')];
    expect(switchRows).toHaveLength(5);
    const rightActions = document.querySelector('[data-testid="mcp-row"][data-mcp-id="notion"] [data-testid="mcp-row-actions"]')!;
    expect(rightActions).toBeTruthy();
    expect(rightActions.querySelector('button[role="switch"]')).toBeTruthy(); // v0.3.7 S2: unified ui/Switch
    // Main row avoids duplicate probe+reconnect buttons (probe sits inside details).
    const directBtns = [...rightActions.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(directBtns).not.toContain("试连 / 刷新");

    // Category tab narrows to design only.
    await click(document.querySelector('[data-testid="mcp-cat-tab-design"]'));
    expect(document.querySelectorAll('[data-testid="mcp-row"]')).toHaveLength(1);
    expect(document.querySelector('[data-testid="mcp-row"]')?.textContent).toContain("figma");

    // Back to all and filter by search input.
    await click([...document.querySelectorAll('[data-testid="mcp-category-tabs"] button')][0]);
    const filter = document.querySelector<HTMLInputElement>('[aria-label="筛选 MCP 连接"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, "supabase");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelectorAll('[data-testid="mcp-row"]')).toHaveLength(1);
    expect(document.querySelector('[data-testid="mcp-row"]')?.textContent).toContain("supabase");
  });

  it("lets a slow quota read finish across polling and aborts it only on a node change", async () => {
    vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
    try {
      const data = {machine,at,sources:[]};
      let complete!: (value: typeof data) => void;
      const read = vi.spyOn(store,"loadGatewayQuotas").mockImplementation(() => new Promise(resolve => { complete = resolve; }));
      await act(async () => root.render(h(QuotaProvider, {}, h(FloatingQuotaRings, {onOpenUsage:vi.fn()}))));
      const refresh = document.querySelector<HTMLButtonElement>('[aria-label="刷新实时额度"]')!;
      const first = read.mock.calls[0][1]!;
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(read).toHaveBeenCalledTimes(1);
      expect(first.aborted).toBe(false);
      await act(async () => { complete(data); });
      expect(refresh.disabled).toBe(false);
      await click(refresh);
      const second = read.mock.calls[1][1]!;
      await act(async () => { store.useWorkbench.setState({nodes:{}}); });
      expect(second.aborted).toBe(true);
      expect(refresh.disabled).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("3. Sidebar uses icon-only Overview & Memory, shows all 9 nav items without 更多, and expands live quota inline with Claude 5h first", async () => {
    const setView = vi.fn();
    const onOpenQuota = vi.fn();
    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      machine,
      at,
      sources: [
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          remainingPct: 86,
          bottleneckPct: 86,
          pools: [{ id: "Gemini · 5 hours", label: "Gemini · 5 小时", remainingPct: 86, resetsAt: "2026-11-27T01:00:00Z" }],
          accounts: [{ id: "a@example.com", label: "a@example.com", state: "ready", available: true, windows: [] }],
        },
        {
          id: "claude",
          name: "Claude",
          kind: "claude",
          health: "ok",
          remainingPct: 40,
          bottleneckPct: 40,
          // Deliberately pass 7d before 5h to ensure Claude orders 5h first!
          summaryWindows: [
            { id: "seven_day", label: "7 天", leftPct: 40, resetsAt: "2026-12-03T01:00:00Z", resetExpired: false },
            { id: "five_hour", label: "5 小时", leftPct: 90, resetsAt: "2026-11-27T01:00:00Z", resetExpired: false },
          ],
          pools: [
            { id: "seven_day", label: "7 天", remainingPct: 40, resetsAt: "2026-12-03T01:00:00Z" },
            { id: "five_hour", label: "5 小时", remainingPct: 90, resetsAt: "2026-11-27T01:00:00Z" },
          ],
          accounts: [{ id: "claude", label: "claude", state: "ready", available: true, windows: [] }],
        },
      ],
    });

    await act(async () =>
      root.render(
        h(Sidebar, {
          view: "chat",
          setView,
          onNewChat: vi.fn(),
          onOpenQuota,
          openDialog: vi.fn(),
        }),
      ),
    );

    // Conversation list top bar holds 新建对话 / 收起侧栏 and 工作区 holds 新建项目; quota card lives on the right dock.
    const topBar = document.querySelector('[data-testid="sidebar-top-bar"]')!;
    expect([...topBar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "新建对话",
      "收起侧栏",
    ]);
    expect(document.querySelector('[data-testid="sidebar-action-new-project"]')?.getAttribute("aria-label")).toBe(
      "新建项目",
    );
    expect(document.querySelector('[data-testid="sidebar-quota-persistent-card"]')).toBeNull();

    // No 更多 button; streamlined nav entries + bottom 设置 are directly visible in IconRail.
    expect(document.querySelector('[aria-label="更多"]')).toBeNull();
    expect(document.querySelector("#workbench-more-nav")).toBeNull();
    const navButtons = [...document.querySelectorAll('nav[aria-label="页面导航"] button')].map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(navButtons).toEqual(["对话", "助手", "定时", "用量", "归档", "待办", "资源", "知识", "设备与自动化"]);
    expect(document.querySelector('button[aria-label="设置"]')).toBeTruthy();

    const selected = document.querySelector('button[data-thread-id="t1"]')!;
    expect(selected.getAttribute("aria-current")).toBe("page");
    expect(selected.className).toContain("aria-[current=page]:bg-card");
    expect(selected.className).not.toContain("border-l-2");
    expect(selected.querySelector("span.truncate")?.getAttribute("title")).toBe(snapshot.threads[0].title);
    await act(async () => { expect(store.startNewChat()).toBe(true); });
    expect(document.querySelector('button[data-thread-id="t1"]')?.hasAttribute("aria-current")).toBe(false);
    expect(document.querySelector('[aria-label="总控助理"]')).toBeNull();
    await act(async () => root.render(h(QuotaProvider, {}, h(FloatingQuotaRings, { onOpenUsage: onOpenQuota }))));
    const ringsCard = document.querySelector<HTMLElement>('[data-testid="floating-quota-rings"]')!;
    expect(ringsCard).toBeTruthy();
    const claudeRing = ringsCard.querySelector<HTMLButtonElement>('[data-testid="floating-quota-ring"][data-source="claude"]')!;
    expect(claudeRing).toBeTruthy();
    expect(claudeRing.getAttribute("aria-label")).toContain("7d");
    expect(claudeRing.getAttribute("aria-label")).toContain("5h");
    await click(claudeRing);
    expect(onOpenQuota).toHaveBeenCalledTimes(1);
  });

  it("4. FloatingActionCard exposes the Bot mode and opens it through the right panel context", async () => {
    const { FloatingActionCard } = await import("../src/renderer/widgets/AppShell/FloatingActionCard");
    const openRightMode = vi.fn();
    const toggle = vi.fn();
    await act(async () =>
      root.render(
        h(
          RightPanelContext.Provider,
          { value: { open: false, toggle, rightMode: "files", openRightMode, botRunning: true } },
          h(FloatingActionCard),
        ),
      ),
    );
    const expertsBtn = document.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-experts"]')!;
    expect(expertsBtn).toBeTruthy();
    expect(expertsBtn.getAttribute("aria-label")).toBe("专家");
    await click(expertsBtn);
    expect(openRightMode).toHaveBeenCalledWith("experts");
  });

  it("5. Computes and renders average tok/s next to ContextUsage in ChatView", async () => {
    const turnItems: TranscriptItem[] = [
      { itemId: "u1", threadId: "t1", createdAt: at, type: "user", text: "写个脚本" },
      {
        itemId: "a1",
        threadId: "t1",
        createdAt: at,
        type: "assistant",
        text: "好的，这是脚本内容。",
        durationMs: 4000,
        status: "completed",
        turnUsage: {
          id: "r1",
          recordedAt: at,
          threadId: "t1",
          projectId: "p1",
          entryId: "agy",
          provider: "agy",
          model: "gemini-4-neon",
          effort: null,
          account: "a@example.com",
          accountAlias: null,
          accountWhy: null,
          routeSource: null,
          failoverFrom: null,
          usageStatus: "measured",
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1200,
          unitPrice: null,
          estimatedUsd: 0.01,
          durationMs: 4000,
          status: "ok",
          retryCount: 0,
        },
      },
      {
        itemId: "a2",
        threadId: "t1",
        createdAt: at,
        type: "assistant",
        text: "第二轮回复。",
        durationMs: 6000,
        status: "completed",
        turnUsage: {
          id: "r2",
          recordedAt: at,
          threadId: "t1",
          projectId: "p1",
          entryId: "agy",
          provider: "agy",
          model: "gemini-4-neon",
          effort: null,
          account: "a@example.com",
          accountAlias: null,
          accountWhy: null,
          routeSource: null,
          failoverFrom: null,
          usageStatus: "measured",
          inputTokens: 1000,
          outputTokens: 400,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1400,
          unitPrice: null,
          estimatedUsd: 0.02,
          durationMs: 6000,
          status: "ok",
          retryCount: 0,
        },
      },
    ];

    const speed = computeThreadTokenSpeed(turnItems);
    expect(speed).not.toBeNull();
    // (200 + 400) tokens / (4 + 6) s = 60.0 tok/s
    expect(speed!.tokPerSec).toBeCloseTo(60, 1);
    expect(speed!.estimated).toBe(false);
    expect(formatTokSpeed(speed!.tokPerSec, speed!.estimated)).toBe("60.0 tok/s");

    store.useWorkbench.setState({ items: turnItems });
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      startupContext: { content: "我是谁", charCount: 3, verificationHint: "" },
    } as never);
    vi.spyOn(store, "getThreadContextState").mockResolvedValue({ enabled: true, applied: true } as never);

    const { FloatingActionCard } = await import("../src/renderer/widgets/AppShell/FloatingActionCard");
    await act(async () =>
      root.render(
        h(
          RightPanelContext.Provider,
          { value: { open: false, toggle: vi.fn(), openBots: vi.fn() } },
          h(
            "div",
            null,
            h(ChatView, { node, thread: snapshot.threads[0], drawer: false, toggleDrawer: vi.fn() }),
            h(FloatingActionCard, {
              threadInfo: {
                threadId: "t1",
                usageUsed: snapshot.threads[0].usageUsed,
                usageSize: snapshot.threads[0].usageSize,
                items: store.useWorkbench.getState().items,
              },
            }),
          ),
        ),
      ),
    );

    const ctx = document.querySelector('[data-testid="composer-context-usage"]');
    const speedEl = document.querySelector('[data-testid="composer-token-speed"]');
    expect(ctx).toBeTruthy();
    expect(speedEl).toBeTruthy();
    expect(speedEl!.textContent).toBe("60.0 tok/s");
    expect(document.querySelector("[data-chat-composer]")?.querySelector('[data-testid="composer-context-usage"]')).toBeNull();
    expect(document.querySelector('[data-testid="floating-action-card"]')?.contains(ctx)).toBe(true);
    expect(document.querySelector('[data-testid="floating-action-card"]')?.contains(speedEl)).toBe(true);

    // ChatView root and composer dock must enforce flex height containment so long loaded histories never push the composer off-screen.
    const main = document.querySelector<HTMLElement>('main[data-thread-id="t1"]')!;
    const dock = document.querySelector<HTMLElement>('[data-testid="chat-composer-dock"]')!;
    expect(main.className).toContain("min-h-0");
    expect(main.className).toContain("overflow-hidden");
    expect(dock.className).toContain("shrink-0");
  });
});
