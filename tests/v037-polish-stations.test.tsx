// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import * as P from "../src/shared/protocol";

type McpRecord = z.infer<typeof P.McpConnectionListItem>;
import type { RemoteKernelClient } from "../src/shared/remoteClient";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import * as store from "../src/renderer/store/workbenchStore";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import WorkflowsView, { deriveWorkflowCategory } from "../src/renderer/features/capabilities/WorkflowsView";
import { getItemStatusInfo } from "../src/renderer/features/capabilities/McpPanel";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import {
  formatRenewalPrimaryCost,
  normalizeRenewal,
  recomputeRenewalSummary,
} from "../src/renderer/features/capabilities/RenewalParts";
import {
  BotScheduleStage,
  ScheduleSidebarPane,
  SchedulesEmptyStage,
} from "../src/renderer/features/schedules/SchedulesView";
import { UnifiedInboxPane } from "../src/renderer/features/todo/UnifiedInboxPane";
import { stripInlineMarkdown } from "../src/renderer/features/todo/inbox/InboxQueueStrip";
import {
  MorningBriefingView,
  resolveChangeDisplayText,
  stripBriefMarkdown,
} from "../src/renderer/features/memory/morning/MorningBriefingView";
import { MemoryPanel, MemoryView } from "../src/renderer/features/memory/MemoryView";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const NOW_ISO = "2026-12-12T09:00:00.000Z";
const machine = {
  machineId: "n1",
  displayName: "测试工作站",
  hostname: "polish-host",
  osKind: "linux" as const,
};
const nodeConfig = {
  nodeId: "n1",
  label: "测试工作站",
  baseUrl: "http://127.0.0.1:18940",
  token: "tok",
  isLocal: true,
};

function makeSnapshot(tools: P.ToolRecord[] = [], schedules: P.ScheduleRecord[] = []): P.KernelSnapshot {
  return P.KernelSnapshot.parse({
    epoch: "polish-e1",
    seq: 1,
    machine,
    entries: [
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        installed: true,
        models: [{ modelId: "claude-sonnet-4", name: "Claude Sonnet 4" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    projects: [
      {
        projectId: "p1",
        machineId: "n1",
        name: "示例项目",
        cwd: "/tmp/proj",
        isSystem: false,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ],
    threads: [],
    schedules,
    tools,
    pendingApprovals: [],
    touchedFilesByThread: {},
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
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  store.useWorkbench.setState(
    {
      ...initialState,
      nodes: {
        n1: {
          config: nodeConfig,
          status: "online",
          snapshot: makeSnapshot(),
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
  localStorage.clear();
  clearResourceStore();
  store.useWorkbench.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

describe("v0.3.7 Station Polish — Real-Data Visual & Architectural Fixes", () => {
  it("1. Workflows: derives clean short categories from 100-char provenance strings, renders single-row pills, preserves raw source on hover & modal", async () => {
    const longPromptSrc =
      "示例博主 @CreatorHandle (2026-11-24, 3,834 收藏, 912 转发, 原文链接 https://example.com/posts/1234567890)";
    const longQaSrc =
      "项目实战沉淀（2026-12-11，汇总自动化巡检与回归验证标准，含多端截图与清零复验记录）";
    const longVideoSrc =
      "团队创作手册（2026-12-09，涵盖选题、脚本、分镜、配音与成片质检完整链路）";
    const longCustomSrc = "社区实践合集（2026-11-30 归档整理，含详细背景说明）";

    expect(
      deriveWorkflowCategory({ title: "【提示词】反对者论证法", source: longPromptSrc, body: "先找反例" }),
    ).toBe("思维提示词");
    expect(
      deriveWorkflowCategory({ title: "重度产品验收两段式接力", source: longQaSrc, body: "封板测试" }),
    ).toBe("产品验收");
    expect(
      deriveWorkflowCategory({ title: "跨 AI 视频出片 SOP", source: longVideoSrc, body: "分镜出片" }),
    ).toBe("内容与情报");
    expect(
      deriveWorkflowCategory({ title: "前端重构工程闭环", source: "研发交付", body: "步骤" }),
    ).toBe("研发交付");
    expect(
      deriveWorkflowCategory({ title: "日常备忘整理", source: longCustomSrc, body: "记录清单" }),
    ).toBe("社区实践合集");

    const mockClient = {
      getWorkflows: vi.fn().mockResolvedValue({
        docPath: "工作流.md",
        exists: true,
        updatedAt: NOW_ISO,
        items: [
          { id: "wf-1", title: "【提示词】论证审查法", source: longPromptSrc, body: "1. 列出核心假设\n2. 寻找反证" },
          { id: "wf-2", title: "重度产品验收流程", source: longQaSrc, body: "1. 跑自动化测试\n2. 真机核验" },
          { id: "wf-3", title: "软件架构重构交付", source: "研发交付", body: "1. 分层设计\n2. 代码审查" },
        ],
      }),
    } as unknown as RemoteKernelClient;
    vi.spyOn(nodeConn, "client").mockReturnValue(mockClient);
    vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);

    await act(async () => root.render(h(WorkflowsView, { embedded: true, onNewChat: vi.fn() })));
    await flush();

    const pills = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="workflow-category-pills"] button')];
    expect(pills.length).toBe(4); // 全部 + 3 deduplicated short categories
    for (const pill of pills) {
      expect((pill.textContent ?? "").trim().length).toBeLessThanOrEqual(16);
      expect(pill.textContent).not.toContain("3,834 收藏");
      expect(pill.textContent).not.toContain("https://example.com");
    }

    // Card shows short category pill, full raw source on hover title, and overflow-hidden protection
    const card1 = host.querySelector<HTMLElement>('[data-workflow-card="wf-1"]')!;
    expect(card1.className).toContain("min-w-0");
    expect(card1.className).toContain("overflow-hidden");
    const catTag = host.querySelector('[data-testid="workflow-card-category-wf-1"]')!;
    expect(catTag.textContent?.trim()).toBe("思维提示词");
    expect(catTag.getAttribute("title")).toBe(longPromptSrc);

    // Clicking category filter pill filters cards cleanly
    const promptPill = host.querySelector<HTMLButtonElement>('[data-workflow-category="思维提示词"]')!;
    await click(promptPill);
    expect(host.querySelectorAll("[data-workflow-card]").length).toBe(1);

    // View modal still displays full raw provenance source
    await click(host.querySelector('[data-workflow-card="wf-1"]'));
    expect(document.body.textContent).toContain(longPromptSrc);
  });

  it("2. MCP: CapabilitiesView tab badge matches McpPanel deduplicated count, and card 2nd line prioritizes toolCount + concise description over bare idle status", async () => {
    const records: McpRecord[] = [
      {
        id: "notion",
        name: "notion",
        description: "读写 Notion 页面与数据库",
        detail: "已授权 · 用时自动连接",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "authorized_idle",
        toolCount: 24,
        url: "https://mcp.notion.com/mcp",
      },
      // Duplicate ID should be deduplicated across both tab badge and filter pill
      {
        id: "notion",
        name: "notion",
        description: "duplicate",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "authorized_idle",
        toolCount: 24,
        url: "https://mcp.notion.com/mcp",
      },
      {
        id: "github",
        name: "github",
        description: "",
        detail: "尚未连接",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "stopped",
        toolCount: 0,
        url: "https://api.githubcopilot.com/mcp/",
      },
      {
        id: "custom-mcp",
        name: "custom-mcp",
        description: "",
        detail: "已授权 · 用时自动连接",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "authorized_idle",
        toolCount: 12,
        url: "https://custom.example.com/mcp",
      },
      {
        id: "figma",
        name: "figma",
        description: "设计稿检查",
        detail: "需要网页授权",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "needs_auth",
        authType: "oauth",
        url: "https://mcp.figma.com/mcp",
      },
    ] as unknown as McpRecord[];

    const mockClient = {
      listMcpConnectionRecords: vi.fn().mockResolvedValue(records),
      getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:3450/mcp/hub", running: true }),
      getWorkflows: vi.fn().mockResolvedValue({ docPath: "工作流.md", exists: true, updatedAt: NOW_ISO, items: [] }),
      getRenewals: vi.fn().mockResolvedValue({ initialized: false, items: [], summary: {} }),
    } as unknown as RemoteKernelClient;
    vi.spyOn(nodeConn, "client").mockReturnValue(mockClient);
    vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);

    await act(async () =>
      root.render(
        h(CapabilitiesView, {
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      ),
    );
    await flush();

    // 4 unique backend records + 1 integrated Manus = 5 total; 2 ready (notion, custom-mcp), unconfigured Manus is not ready -> "2/5" and "全部 (5)"
    const mcpTab = host.querySelector('[data-testid="capabilities-tab-mcp"]')!;
    const allCatPill = host.querySelector('[data-testid="mcp-cat-tab-all"]')!;
    expect(mcpTab.textContent).toContain("2/5");
    expect(allCatPill.textContent).toContain("(5)");

    // Card 2nd line enrichment
    expect(host.querySelector('[data-mcp-id="notion"]')?.textContent).toContain("24 工具 · 读写 Notion 页面与数据库");
    expect(host.querySelector('[data-mcp-id="notion"]')?.textContent).not.toContain("已授权 · 用时自动连接");

    expect(host.querySelector('[data-mcp-id="github"]')?.textContent).toContain("尚未验证连接 · 点击一键检测");
    expect(host.querySelector('[data-mcp-id="github"]')?.textContent).not.toContain("尚未连接");

    expect(host.querySelector('[data-mcp-id="custom-mcp"]')?.textContent).toContain("12 工具");
    expect(host.querySelector('[data-mcp-id="custom-mcp"]')?.textContent).not.toContain("已授权 · 用时自动连接");

    expect(host.querySelector('[data-mcp-id="figma"]')?.textContent).toContain("需要网页授权");

    // Unknown service with 0 tools and no description (or http unverified) falls back to expected status detail
    const bareFallback = getItemStatusInfo({
      kind: "record",
      record: {
        id: "unknown-svc",
        name: "unknown-svc",
        description: "",
        detail: "尚未连接",
        transport: "stdio",
        managedBy: "gateway",
        enabled: true,
        status: "stopped",
      } as unknown as McpRecord,
    });
    expect(bareFallback.subText).toBe("尚未连接");
  });

  it("3. Toolbox: hides raw filesystem cwd on closed card face, shows self-evident chips + optional 去设备页看 button, keeps cwd inside collapsible disclosure", async () => {
    const rawSecretCwd = "/opt/local/workspace/personal-scripts";
    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: nodeConfig,
          status: "online",
          snapshot: makeSnapshot([
            {
              toolId: "t-check",
              name: "本地环境自检",
              purpose: "只读核验依赖与配置完整性，不修改任何文件",
              kind: "oneshot",
              cwd: rawSecretCwd,
              command: "node check-env.mjs",
              status: "stopped",
              lastDurationMs: 3200,
              projectId: null,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ]),
        },
      },
    });

    const onOpenOps = vi.fn();
    await act(async () => root.render(h(ToolboxView, { embedded: true, openChat: vi.fn(), onOpenOps })));
    await flush();

    // Banner has "去设备页看 →" button when onOpenOps is passed
    const goOpsBtn = host.querySelector<HTMLButtonElement>('[data-testid="toolbox-go-ops-btn"]')!;
    expect(goOpsBtn).toBeTruthy();
    expect(goOpsBtn.textContent).toContain("去设备页看");
    await click(goOpsBtn);
    expect(onOpenOps).toHaveBeenCalledTimes(1);

    // Closed card face MUST NOT leak raw filesystem cwd path
    const card = host.querySelector('[data-tool-id="t-check"]')!;
    expect(card.textContent).not.toContain(rawSecretCwd);

    // Self-evident chips shown instead
    const chips = host.querySelector('[data-testid="tool-chips-t-check"]')!;
    expect(chips.textContent).toContain("上次耗时 3.2s");
    expect(chips.textContent).toContain("只读");
    expect(chips.textContent).toContain("一键脚本");

    // Expanding "查看底层命令" reveals both command and cwd
    await click(host.querySelector('[data-testid="tool-cmd-toggle-t-check"]'));
    const preview = host.querySelector('[data-testid="tool-cmd-preview-t-check"]')!;
    expect(preview.textContent).toContain("node check-env.mjs");
    expect(preview.textContent).toContain(rawSecretCwd);
  });

  it("4. Renewals: single spinner on loading, merged compact warning banner, accurate monthly & pay-as-you-go credit KPIs, silent healthy 按量 cards, clean cost formatting", async () => {
    expect(formatRenewalPrimaryCost("¥15/月 (+按量流量费)")).toEqual({
      primary: "¥15/月",
      extra: "+按量流量费",
    });

    const paygHealthy: P.RenewalItem = {
      id: "r-payg",
      category: "AI订阅额度",
      name: "GPU 算力余额",
      purpose: "视频推理",
      cycle: "按量",
      costRaw: "$1,513.75",
      nextDueDate: "待补",
      method: "按量余额",
      risk: "P0",
      notes: "按需扣费",
      daysUntil: null,
      missingDate: true,
      lowBalance: false,
      alertLevel: "red",
      alertReason: "P0 缺失到期日，请补填",
      canQuickRenew: false,
      anomalies: [],
      monthlyCostCny: null,
      monthlyCostUsd: null,
      creditAmountCny: null,
      creditAmountUsd: null,
    };

    const normalizedPayg = normalizeRenewal(paygHealthy);
    expect(normalizedPayg.missingDate).toBe(false);
    expect(normalizedPayg.alertLevel).toBe("none");
    expect(normalizedPayg.alertReason).toBeNull();

    const creditItem: P.RenewalItem = {
      ...paygHealthy,
      id: "r-credit",
      name: "模型赠金",
      cycle: "一次性",
      costRaw: "USD 100",
      method: "限时赠金(到期停)",
      missingDate: false,
      alertLevel: "none",
      alertReason: null,
      creditAmountUsd: 100,
    };

    const cnyMonthlyItem: P.RenewalItem = {
      ...paygHealthy,
      id: "r-cny-sub",
      category: "SaaS与保号",
      name: "云端同步服务",
      cycle: "月付",
      costRaw: "¥15/月 (+按量流量费)",
      nextDueDate: "2027-01-12",
      method: "自动扣款",
      daysUntil: 31,
      missingDate: false,
      alertLevel: "none",
      alertReason: null,
      canQuickRenew: true,
      monthlyCostCny: null, // Simulate backend failing to parse complex costRaw
      monthlyCostUsd: null,
    };

    const usdMonthlyItem: P.RenewalItem = {
      ...cnyMonthlyItem,
      id: "r-usd-sub",
      category: "AI订阅额度",
      name: "代码助手 Pro",
      costRaw: "$20 / 月",
      monthlyCostCny: null,
      monthlyCostUsd: null,
    };

    const baseSummary: P.RenewalsPayload["summary"] = {
      monthlyFixedCny: 0,
      monthlyFixedUsd: 1.83,
      activeCreditUsd: 100,
      activeCreditCny: 0,
      redCount: 1,
      yellowCount: 0,
      greenCount: 0,
      missingP0Count: 1,
      totalCount: 4,
      pendingConfirmCount: 1,
      anomalyCount: 1,
      lowBalanceCount: 0,
    };

    const computedSummary = recomputeRenewalSummary(
      [paygHealthy, creditItem, cnyMonthlyItem, usdMonthlyItem],
      baseSummary,
    );
    expect(computedSummary.activeCreditUsd).toBe(1613.75);
    expect(computedSummary.monthlyFixedCny).toBe(15);
    expect(computedSummary.monthlyFixedUsd).toBe(20);
    expect(computedSummary.redCount).toBe(0);

    // Render RenewalsView with pending sources promise to verify single spinner icon
    let resolveSources!: (v: unknown) => void;
    const sourcesPromise = new Promise((res) => {
      resolveSources = res;
    });
    const payload: P.RenewalsPayload = {
      initialized: true,
      docPath: "续费与成本台账.md",
      updatedAt: NOW_ISO,
      summary: baseSummary,
      redAlerts: [],
      yellowWindow: [],
      greenAudit: [],
      anomalies: [],
      pendingConfirmItems: [],
      parseAnomalies: [{ line: 12, raw: "| bad |", reason: "invalid input", hint: "" }],
      items: [
        { ...paygHealthy, pendingConfirm: false },
        { ...creditItem, pendingConfirm: true },
        cnyMonthlyItem,
        usdMonthlyItem,
      ],
    };

    const mockClient = {
      getRenewals: vi.fn().mockResolvedValue(payload),
      request: vi.fn().mockImplementation((apiPath: string) => {
        if (apiPath.startsWith("/api/ops/renewals-sources")) return sourcesPromise;
        return Promise.resolve({});
      }),
    } as unknown as RemoteKernelClient;
    vi.spyOn(nodeConn, "client").mockReturnValue(mockClient);
    vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);

    await act(async () => root.render(<RenewalsView embedded openChat={vi.fn()} />));
    await flush();

    // While loading sources, "刷新实况" MUST render only ONE svg icon (Loader2), never duplicate RefreshCw
    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-testid="renewals-refresh-sources-btn"]')!;
    expect(refreshBtn.querySelectorAll("svg").length).toBe(1);

    // Resolve sources -> single static RefreshCw icon remains
    await act(async () => {
      resolveSources({ items: [], errors: [], updatedAt: NOW_ISO });
    });
    await flush();
    expect(refreshBtn.querySelectorAll("svg").length).toBe(1);

    // Top banners are merged into ONE compact warning banner (not 3 stacked banners)
    expect(host.querySelectorAll('[role="status"][data-testid^="renewals-"]').length).toBe(1);
    expect(host.querySelector('[data-testid="renewals-parse-anomaly-banner"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="renewals-anomaly-banner"]')).toBeTruthy();

    // KPI cards show accurate totals
    expect(host.querySelector('[data-testid="renewals-kpi-credit"]')?.textContent).toContain("USD 1,613.75");
    expect(host.querySelector('[data-testid="renewals-kpi-monthly"]')?.textContent).toContain("CNY 15");
    expect(host.querySelector('[data-testid="renewals-kpi-monthly"]')?.textContent).toContain("USD 20");

    // Healthy 按量 card: NO warning border, NO 缺到期日, NO 补填到期日, shows 按量计费
    const paygCard = host.querySelector<HTMLElement>('[data-renewal-id="r-payg"]')!;
    expect(paygCard.className).not.toContain("border-l-destructive");
    expect(paygCard.className).not.toContain("border-l-warn");
    expect(paygCard.textContent).toContain("按量计费");
    expect(paygCard.textContent).not.toContain("缺到期日");
    expect(paygCard.textContent).not.toContain("请补填到期日");
    expect(paygCard.textContent).not.toContain("补填到期日");

    // Multi-part cost formatted cleanly without mid-paren clipping
    const cnyTier2 = host.querySelector('[data-renewal-id="r-cny-sub"] [data-testid="renewal-tier-2"]')!;
    expect(cnyTier2.textContent).toContain("¥15/月");
    expect(cnyTier2.textContent).not.toContain("(+按量流量费)");
    expect(host.querySelector('[data-renewal-id="r-cny-sub"] [data-testid="renewal-tier-3"]')?.textContent).toContain(
      "+按量流量费",
    );
  });

  it("5. Schedules: eliminates duplicate switchers and reduces duplicate 新建定时任务 buttons", async () => {
    const mockClient = {
      request: vi.fn().mockImplementation(async () => ({})),
    } as unknown as RemoteKernelClient;
    vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);

    await act(async () =>
      root.render(
        h(
          "div",
          { className: "flex h-full" },
          h(ScheduleSidebarPane, { onSelectSchedule: vi.fn() }),
          h(SchedulesEmptyStage, { onCreateSchedule: vi.fn() }),
        ),
      ),
    );
    await flush();

    // No legacy subtab switcher; only ONE node-filter Seg exists in the left sidebar
    expect(host.querySelectorAll('[data-testid="schedule-sidebar-subtab"]').length).toBe(0);
    expect(host.querySelectorAll('[data-testid="schedule-sidebar-node-filter"]').length).toBe(1);
    expect(host.querySelector('[data-testid="schedules-view"] [data-testid="page-sub-bar"]')).toBeNull();

    // At most 2 "新建定时任务" buttons total (1 in sidebar top-left + 1 in empty stage, NEVER 4!)
    const createButtons = [...host.querySelectorAll("button")].filter((b) =>
      (b.textContent ?? "").includes("新建定时任务"),
    );
    expect(createButtons.length).toBe(2);

    // BotScheduleStage also has zero duplicate Seg switchers in its PageSubBar
    const sampleJob: P.ScheduleRecord = {
      scheduleId: "s-1",
      projectId: "p1",
      name: "每晚汇总",
      cron: "0 22 * * *",
      cronText: "每天 22:00",
      prompt: "汇总今日状态",
      entryId: "claude",
      enabled: true,
      autoArchiveOnSuccess: false,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    await act(async () =>
      root.render(
        h(BotScheduleStage, {
          node: { config: nodeConfig, status: "online", snapshot: makeSnapshot([], [sampleJob]) },
          job: sampleJob,
          onEdit: vi.fn(),
        }),
      ),
    );
    await flush();
    expect(host.querySelectorAll('[data-testid="schedules-stage"] [role="group"] button').length).toBe(0);
    expect(host.querySelector('[data-testid="schedules-stage"]')?.textContent).not.toContain("当前任务");
  });

  it("6. Todo: strips raw inline Markdown from queue titles & snippets and replaces legacy 前往设备与自动化 with 前往设备", async () => {
    expect(stripInlineMarkdown("## ** 【P0】 ** 清理 `239 MB` 临时缓存")).toBe("【P0】 清理 239 MB 临时缓存");

    const nowMs = Date.parse(NOW_ISO);
    const inbox = {
      nodeId: "n1",
      generatedAt: NOW_ISO,
      counts: { total: 1, blocked: 0, decisions: 0, reminders: 1 },
      items: [
        {
          id: "ops-md-1",
          nodeId: "n1",
          group: "reminders",
          sourceKind: "ops_alert",
          sourceLabel: "运维",
          severity: "warn",
          title: "** 【P0】 ** 日志占用 `239 MB` 超出阈值",
          summary: "# 建议执行 `logrotate` 并释放 **旧归档**",
          timestamp: nowMs - 60_000,
          payload: {
            kind: "ops_alert",
            opsAlert: { alertKey: "disk:logs", message: "日志目录增长偏快" },
          },
        },
      ],
    } as unknown as P.InboxResponse;

    await act(async () =>
      root.render(
        h(UnifiedInboxPane, {
          nodeId: "n1",
          nodes: [{ config: nodeConfig, status: "online", snapshot: makeSnapshot() } as unknown as never],
          inbox,
          now: nowMs,
        }),
      ),
    );
    await flush();

    const row = host.querySelector('[data-inbox-row="ops-md-1"]')!;
    expect(row.textContent).toContain("【P0】 日志占用 239 MB 超出阈值");
    expect(row.textContent).not.toContain("**");
    expect(row.textContent).not.toContain("`");
    expect(row.textContent).not.toContain("# ");

    const originBtn = host.querySelector('[data-testid="inbox-origin-link-btn"]')!;
    expect(originBtn.textContent?.trim()).toBe("前往设备");
    expect(host.textContent).not.toContain("前往设备与自动化");
  });

  it("7. Knowledge (Morning / Long-term Memory / KB): strips Markdown & recovers truncated diff text, removes duplicate 长期记忆 button, scrollable 我是谁 card, bordered history cards, and KB FileText icons + shelf counts", async () => {
    expect(stripBriefMarkdown("**【P0】** 更新 `config.json` 配置")).toBe("【P0】 更新 config.json 配置");

    const fullDiffLine =
      "- **新增策略**：在 `pipeline` 阶段增加验证检查，包含说明（11-24 已实测通过，确保不会截断括号内容）";
    const truncatedSummary = fullDiffLine.replace(/^- /, "").slice(0, 38); // cuts mid-bracket "（11-2"
    const recovered = resolveChangeDisplayText({
      entryId: "e-trunc",
      category: "whoami",
      categoryLabel: "我是谁",
      relPath: "我是谁.md",
      section: "规则",
      kind: "added",
      summary: truncatedSummary,
      beforeLines: [],
      afterLines: [fullDiffLine],
      contextBefore: [],
      contextAfter: [],
      sourceType: "syn",
      sourceRef: "c1",
      timestamp: NOW_ISO,
      currentFileHash: "h1",
      requiresGavel: false,
      reverted: false,
      canUndo: true,
    });
    expect(recovered).toContain("（11-24 已实测通过，确保不会截断括号内容）");
    expect(recovered).not.toContain("**");
    expect(recovered).not.toContain("`");

    // 7a. MorningBriefingView
    const report: P.MorningReport = {
      date: "2026-12-12",
      relPath: "总览.md",
      summaryLines: ["## 重点", "- 检查 `gateway` 与 **节点健康**"],
      pendingDecisions: [
        {
          source: "overview_md",
          decisionId: "d1",
          projectName: "核心平台",
          text: "**【P0】** 是否启用 `fast-mode` 策略",
          relPath: "总览.md",
          projectCardPath: "总览.md",
          currentFileHash: "h1",
        },
      ],
      changes: [
        {
          entryId: "e-trunc",
          category: "whoami",
          categoryLabel: "我是谁",
          relPath: "我是谁.md",
          section: "规则",
          kind: "added",
          summary: truncatedSummary,
          beforeLines: [],
          afterLines: [fullDiffLine],
          contextBefore: [],
          contextAfter: [],
          sourceType: "syn",
          sourceRef: "c1",
          timestamp: NOW_ISO,
          currentFileHash: "h1",
          requiresGavel: false,
          reverted: false,
          canUndo: true,
        },
      ],
      pendingProposals: [],
    };

    await act(async () =>
      root.render(
        h(MorningBriefingView, {
          nodeId: "n1",
          report,
          reload: vi.fn(),
          openMemory: vi.fn(),
        }),
      ),
    );
    await flush();

    // Duplicate standalone "长期记忆" button removed from morning sub-header
    const morningHeaderBtns = [...host.querySelectorAll('[data-testid="morning-briefing-view"] header button')].map(
      (b) => b.textContent?.trim(),
    );
    expect(morningHeaderBtns).not.toContain("长期记忆");

    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：直接渲染 morning-overview-decision-card 与常驻 morning-briefing-change-row（line-clamp-3）
    // 新预期：主舞台渲染去 Markdown 的 morning-stage-item，记忆变动由报头「记忆变动 (1)」胶囊打开 MorningMemoryDrawer 展示完整无截断内容
    const decisionCard = host.querySelector('[data-testid="morning-stage-item"]')!;
    expect(decisionCard.textContent).toContain("【P0】 是否启用 fast-mode 策略");
    expect(decisionCard.textContent).not.toContain("**");
    expect(decisionCard.textContent).not.toContain("`");

    const memPill = host.querySelector<HTMLButtonElement>('[data-testid="morning-memory-changes-pill"]')!;
    expect(memPill?.textContent).toContain("记忆变动 (1)");
    await act(async () => memPill.click());
    await flush();
    const changeCard = document.querySelector('[data-testid="morning-memory-diff-card"]')!;
    expect(changeCard.textContent).toContain("（11-24 已实测通过，确保不会截断括号内容）");
    expect(changeCard.textContent).not.toContain("**");
    expect(changeCard.textContent).not.toContain("`");

    // 7b. MemoryPanel: scrollable 我是谁 card without bottom 展开全文 button + bordered history cards
    const memState = {
      startupContext: {
        content: "# 我是谁\n精简版内容",
        fullContent: "# 我是谁\n全文完整内容\n第二段",
        charCount: 10,
      },
      history: [
        {
          changeId: "ch-1",
          createdAt: NOW_ISO,
          by: "user",
          summary: "更新了核心协作准则",
          paths: ["我是谁.md"],
          revertable: true,
        },
      ],
    } as unknown as P.MemoryState;

    await act(async () => root.render(h(MemoryPanel, { nodeId: "n1", state: memState, reload: vi.fn() })));
    await flush();

    const whoamiScroll = host.querySelector('[data-testid="memory-whoami-scroll"]')!;
    expect(whoamiScroll.className).toContain("min-h-0");
    expect(whoamiScroll.className).toContain("flex-1");
    expect(whoamiScroll.className).toContain("overflow-y-auto");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "展开全文")).toBeUndefined();

    const histCard = host.querySelector('[data-testid="memory-history-card"]')!;
    expect(histCard).toBeTruthy();
    expect(histCard.className).toContain("rounded-xl");
    expect(histCard.className).toContain("border");
    expect(histCard.textContent).toContain("查看差异");
    expect(histCard.textContent).toContain("一键退回");

    // 7c. Knowledge Base directory tree: FileText icons + shelf counts
    vi.spyOn(store, "loadMemoryState").mockResolvedValue(memState);
    vi.spyOn(store, "getMorningReport").mockResolvedValue(report);
    vi.spyOn(store, "listKbShelves").mockResolvedValue([
      {
        name: "置顶精华",
        docs: [
          { relPath: "总览.md", title: "总览", shelf: "置顶精华", updatedAt: NOW_ISO, sizeBytes: 20 },
          { relPath: "我的想法.md", title: "我的想法", shelf: "置顶精华", updatedAt: NOW_ISO, sizeBytes: 18 },
        ],
      },
    ]);
    vi.spyOn(store, "readKbDoc").mockResolvedValue({
      relPath: "总览.md",
      title: "总览",
      shelf: "置顶精华",
      updatedAt: NOW_ISO,
      sizeBytes: 20,
      content: "# 总览\n测试文档",
    });

    localStorage.setItem("syn-ui:memory-tab", "kb");
    await act(async () => root.render(h(MemoryView, { askWithDoc: vi.fn() })));
    await flush();

    expect(host.querySelector('[data-testid="kb-shelf-count-置顶精华"]')?.textContent?.trim()).toBe("2");
    const docBtn = host.querySelector('[data-kb-doc-item="总览.md"]')!;
    expect(docBtn.querySelector("svg")).toBeTruthy();
  });
});
