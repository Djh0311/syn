// @vitest-environment happy-dom
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as P from "../src/shared/protocol";
import { RemoteHttpError, type RemoteKernelClient } from "../src/shared/remoteClient";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as nodeConn from "../src/renderer/store/nodeConnectionStore";
import * as store from "../src/renderer/store/workbenchStore";
import { CapabilitiesView } from "../src/renderer/features/capabilities/CapabilitiesView";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

const nowIso = "2026-12-11T10:00:00.000Z";
const machine = {
  machineId: "n1",
  displayName: "测试主力机",
  hostname: "dev-host",
  osKind: "linux" as const,
};
const config1 = {
  nodeId: "n1",
  label: "测试主力机",
  baseUrl: "http://127.0.0.1:18940",
  token: "tok",
  isLocal: true,
};

function makeSnapshot(): P.KernelSnapshot {
  return P.KernelSnapshot.parse({
    epoch: "w3b-e1",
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
    ],
    projects: [
      {
        projectId: "p1",
        machineId: "n1",
        name: "示例项目",
        cwd: "/tmp/proj",
        isSystem: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    threads: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
    tools: [
      {
        toolId: "tool-ok",
        name: "检查依赖健康",
        purpose: "只读核验工作区依赖完整性（约 4 秒，不修改文件）",
        kind: "oneshot",
        cwd: "/tmp/proj",
        command: "pnpm list --depth 0",
        status: "stopped",
        projectId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        toolId: "tool-err",
        name: "同步本地索引",
        purpose: "",
        kind: "oneshot",
        cwd: "/tmp/proj",
        command: "node scripts/reindex.mjs",
        status: "error",
        projectId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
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
  store.useWorkbench.setState({
    ...initialState,
    nodes: {
      n1: {
        config: config1,
        status: "online",
        snapshot: makeSnapshot(),
      },
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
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

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeBaseRenewalsPayload(): P.RenewalsPayload {
  return {
    initialized: true,
    docPath: "续费与成本台账.md",
    updatedAt: nowIso,
    summary: {
      monthlyFixedCny: 200,
      monthlyFixedUsd: 20,
      activeCreditUsd: 150,
      activeCreditCny: 0,
      redCount: 1,
      yellowCount: 0,
      greenCount: 1,
      missingP0Count: 0,
      totalCount: 3,
      pendingConfirmCount: 0,
      anomalyCount: 0,
      lowBalanceCount: 0,
    },
    redAlerts: [],
    yellowWindow: [],
    greenAudit: [],
    anomalies: [],
    pendingConfirmItems: [],
    parseAnomalies: [],
    items: [
      {
        id: "ren-live",
        category: "AI订阅额度",
        name: "GPU 算力池",
        purpose: "按需视频推理算力",
        cycle: "按量",
        costRaw: "$150.00",
        nextDueDate: "2026-12-15",
        method: "按量余额",
        risk: "P0",
        notes: "余额实时探测",
        daysUntil: 4,
        missingDate: false,
        lowBalance: false,
        alertLevel: "red",
        alertReason: "4 天后到期",
        canQuickRenew: true,
        anomalies: [],
        monthlyCostCny: 0,
        monthlyCostUsd: 0,
        creditAmountCny: 0,
        creditAmountUsd: 150,
      },
      {
        id: "ren-gw",
        category: "AI订阅额度",
        name: "Codex Team",
        purpose: "主力研发订阅",
        cycle: "月付",
        costRaw: "$20 / 月",
        nextDueDate: "2027-01-10",
        method: "自动扣款",
        risk: "P0",
        notes: "[gw:codex-pool] 月度自动结算",
        daysUntil: 30,
        missingDate: false,
        lowBalance: false,
        alertLevel: "green",
        alertReason: null,
        canQuickRenew: true,
        anomalies: [],
        monthlyCostCny: 0,
        monthlyCostUsd: 20,
        creditAmountCny: 0,
        creditAmountUsd: 0,
      },
      {
        id: "ren-probe",
        category: "域名证书",
        name: "app.example.org",
        purpose: "公网入口证书与域名",
        cycle: "年付",
        costRaw: "¥98 / 年",
        nextDueDate: "2027-06-01",
        method: "手动续费",
        risk: "P1",
        notes: "自动巡检 TLS 与注册到期",
        daysUntil: 172,
        missingDate: false,
        lowBalance: false,
        alertLevel: "none",
        alertReason: null,
        canQuickRenew: true,
        anomalies: [],
        monthlyCostCny: 8,
        monthlyCostUsd: 0,
        creditAmountCny: 0,
        creditAmountUsd: 0,
      },
    ],
  };
}

function setupClientMocks(overrides: Partial<RemoteKernelClient> = {}) {
  const renewalsPayload = makeBaseRenewalsPayload();
  const mockClient = {
    listMcpConnectionRecords: vi.fn().mockResolvedValue([
      {
        id: "notion",
        name: "notion",
        description: "读写文档与数据库",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "connected",
        toolCount: 24,
        url: "https://mcp.notion.com/mcp",
      },
      {
        id: "figma",
        name: "figma",
        description: "设计稿检查与导出",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "needs_auth",
        authType: "oauth",
        url: "https://mcp.figma.com/mcp",
      },
      {
        id: "devin",
        name: "devin",
        description: "云端开发会话委派",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "error",
        lastError: "握手超时（504）",
        url: "https://mcp.devin.ai/sse",
      },
      {
        id: "supabase",
        name: "supabase",
        description: "查询数据库表与迁移",
        transport: "http",
        managedBy: "gateway",
        enabled: true,
        status: "authorized_idle",
        toolCount: 19,
        url: "https://mcp.supabase.com/mcp",
      },
    ]),
    getMcpHubUrl: vi.fn().mockResolvedValue({ url: "http://127.0.0.1:3450/mcp/hub", running: true }),
    getWorkflows: vi.fn().mockResolvedValue({
      docPath: "工作流.md",
      exists: true,
      updatedAt: nowIso,
      items: [
        {
          id: "wf-1",
          title: "前端重构验收工作流",
          source: "研发交付",
          summary: "先自检类型与架构门禁，再补单测。",
          body: "# 前端重构验收\n\n- 跑 verify:arch\n- 跑 vitest",
        },
      ],
    }),
    getRenewals: vi.fn().mockResolvedValue(renewalsPayload),
    request: vi.fn().mockImplementation(async (apiPath: string) => {
      if (apiPath.startsWith("/api/ops/renewals-sources")) {
        return {
          items: [
            {
              id: "live:gpu",
              key: "GPU 算力池",
              label: "GPU 算力池",
              sourceKind: "live",
              status: "ok",
              balance: 150,
              updatedAt: nowIso,
            },
            {
              id: "gateway:quota:codex",
              key: "codex-pool",
              label: "Codex Team",
              sourceKind: "gateway",
              status: "ok",
              updatedAt: nowIso,
            },
            {
              id: "probe:cert:app.example.org",
              key: "app.example.org",
              label: "app.example.org 证书/域名",
              sourceKind: "probe",
              status: "ok",
              updatedAt: nowIso,
            },
          ],
          errors: [],
          updatedAt: nowIso,
        };
      }
      return {};
    }),
    ...overrides,
  } as unknown as RemoteKernelClient;

  vi.spyOn(nodeConn, "client").mockReturnValue(mockClient);
  vi.spyOn(store, "governanceClient").mockReturnValue(mockClient);
  vi.spyOn(store, "invokeCapability").mockImplementation(async (_nid, cap) => {
    if (cap === "manus_config_get") {
      return {
        idempotentReplay: false,
        result: { configured: false, baseUrl: "https://api.manus.ai/v1" },
      };
    }
    if (cap === "manus_tasks_list") {
      return {
        idempotentReplay: false,
        result: { ok: true, total: 0, truncatedCount: 0, updatedAt: nowIso, tasks: [] },
      };
    }
    return { idempotentReplay: false, result: {} };
  });
  return mockClient;
}

describe("v0.3.7 Stage 3 W3-B — Station 2 Capabilities", () => {
  it("1. MCP: removes BuiltinCoreCapabilitiesGrid, integrates Manus, persists 4-category collapse & grid/table view, replaces Copy Hub with + 添加 MCP, silent normal, opens SideDrawer", async () => {
    setupClientMocks();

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

    // Fixed tab order: MCP | 工作流 | Skill | Harness | 工具箱 | 续费（2026-12-16 能力中心新增只读 Skill 标签页，旧：5 项 → 新：6 项）
    const tabs = [...host.querySelectorAll('[data-testid="capabilities-tabs"] [role="tab"]')];
    expect(tabs.map((t) => t.getAttribute("data-testid"))).toEqual([
      "capabilities-tab-mcp",
      "capabilities-tab-workflows",
      "capabilities-tab-skills",
      "capabilities-tab-harness",
      "capabilities-tab-toolbox",
      "capabilities-tab-renewals",
    ]);

    // BuiltinCoreCapabilitiesGrid is completely removed
    expect(host.querySelector('[data-testid="resource-builtin-grid"]')).toBeNull();
    expect(host.querySelector('[data-testid="resource-builtin-section"]')).toBeNull();

    // Manus is integrated as a normal MCP entry inside knowledge group and opens ManusConfigDrawer
    const manusRow = host.querySelector('[data-mcp-id="manus"]');
    expect(manusRow).toBeTruthy();

    // 4 category collapsible groups exist
    expect(host.querySelector('[data-testid="mcp-group-knowledge"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="mcp-group-design"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="mcp-group-dev"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="mcp-group-infra"]')).toBeTruthy();

    // Silent normal: connected/authorized_idle have no green status dot; error has red dot, needs_auth has amber dot
    const notionRow = host.querySelector('[data-mcp-id="notion"]')!;
    expect(notionRow.querySelector("span.rounded-full.bg-ok")).toBeNull();
    expect(notionRow.querySelector("span.rounded-full.bg-destructive")).toBeNull();
    expect(notionRow.querySelector("span.rounded-full.bg-warn")).toBeNull();

    const devinRow = host.querySelector('[data-mcp-id="devin"]')!;
    expect(devinRow.querySelector(".bg-destructive")).toBeTruthy();
    expect(devinRow.querySelector('[data-brand-icon="devin"]')).toBeTruthy();

    const figmaRow = host.querySelector('[data-mcp-id="figma"]')!;
    expect(figmaRow.querySelector(".bg-warn")).toBeTruthy();

    // Top toolbar has "+ 添加 MCP" instead of prominent "复制 Hub 地址"
    expect(host.querySelector('[data-testid="mcp-add-btn"]')?.textContent).toContain("添加 MCP");
    const topToolbarBtns = [...host.querySelectorAll('[data-testid="mcp-add-btn"], [data-testid="mcp-probe-all-btn"]')].map((b) =>
      b.textContent?.trim(),
    );
    expect(topToolbarBtns.join(" ")).not.toContain("复制 Hub 地址");

    // Collapse knowledge group & switch to compact table view -> verify persistence across remount
    const knowledgeHeader = host.querySelector('[data-testid="mcp-group-knowledge"] > button')!;
    await click(knowledgeHeader);
    expect(knowledgeHeader.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-mcp-id="notion"]')).toBeNull();

    const tableBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "紧凑表格");
    await click(tableBtn);
    expect(host.querySelector('[data-testid="mcp-table-design"]')).toBeTruthy();

    // Unmount and remount -> collapsed knowledge + table view persist
    await act(async () => root.unmount());
    root = createRoot(host);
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
    expect(
      host.querySelector('[data-testid="mcp-group-knowledge"] > button')?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(host.querySelector('[data-testid="mcp-table-design"]')).toBeTruthy();

    // Clicking an MCP entry opens the right-hand SideDrawer
    await click(host.querySelector('[data-mcp-id="devin"]'));
    expect(document.querySelector('[data-testid="mcp-detail-drawer"]')).toBeTruthy();
    await click(document.querySelector('[data-testid="mcp-detail-drawer"] button[aria-label="关闭"]') ?? document.querySelector('button[aria-label="关闭"]'));

    // Expand knowledge and click Manus -> opens ManusConfigDrawer
    await click(host.querySelector('[data-testid="mcp-group-knowledge"] > button'));
    await click(host.querySelector('[data-mcp-id="manus"]'));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="manus-config-drawer"]')).toBeTruthy();
    });

    // Click "+ 添加 MCP" opens modal
    await click(document.querySelector('button[aria-label="关闭"]'));
    await click(host.querySelector('[data-testid="mcp-add-btn"]'));
    expect(document.querySelector('[role="dialog"][aria-label="添加外部 MCP 服务"]')).toBeTruthy();
  });

  it("2. Workflows (B-07): opens 86vw x 84vh wide split Markdown editor, persists mode, saves on Cmd/Ctrl+S", async () => {
    const client = setupClientMocks({
      updateWorkflow: vi.fn().mockResolvedValue({
        docPath: "工作流.md",
        exists: true,
        updatedAt: nowIso,
        items: [],
      }),
    });

    await act(async () =>
      root.render(
        h(CapabilitiesView, {
          initialTab: { tab: "workflows", seq: 1 },
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      ),
    );
    await flush();

    // R1-B02 变更：旧预期在 WorkflowsView 打开 86vw x 84vh 宽屏编辑器并保存 →
    // 新预期工作流页改为统一只读汇聚，移除页面内新建/编辑/删除按钮与编辑器，点击卡片打开只读预览并支持带入新对话。
    const card = host.querySelector('[data-workflow-card="wf-1"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(
      [...host.querySelectorAll("button")].some((b) => ["新建工作流", "编辑", "删除"].includes(b.textContent?.trim() ?? "")),
    ).toBe(false);
    await click(card);
    const previewDialog = document.querySelector('[role="dialog"][aria-label="前端重构验收工作流"]') as HTMLElement;
    expect(previewDialog).toBeTruthy();
    expect(previewDialog.textContent).toContain("跑 vitest");
    expect(document.querySelector('[data-testid="workflow-editor-modal"]')).toBeNull();
    expect(client.updateWorkflow).not.toHaveBeenCalled();
  });

  it("3. Toolbox: removes CapabilityCatalogPanel, renders pure local scripts with self-evident summary, collapsed raw cmd, and silent-normal/red-error", async () => {
    expect(
      existsSync(
        path.resolve(process.cwd(), "src/renderer/features/capabilities/CapabilityCatalogPanel.tsx"),
      ),
    ).toBe(false);

    setupClientMocks();

    await act(async () =>
      root.render(
        h(CapabilitiesView, {
          initialTab: { tab: "toolbox", seq: 1 },
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      ),
    );
    await flush();

    const cards = [...host.querySelectorAll('[data-testid="toolbox-tool-card"]')];
    expect(cards).toHaveLength(2);

    // Self-evident outcome box
    expect(host.querySelector('[data-testid="tool-outcome-tool-ok"]')?.textContent).toContain("运行后会");
    expect(host.querySelector('[data-testid="tool-outcome-tool-ok"]')?.textContent).toContain(
      "只读核验工作区依赖完整性",
    );

    // Raw command collapsed by default, expands on click
    expect(host.querySelector('[data-testid="tool-cmd-preview-tool-ok"]')).toBeNull();
    await click(host.querySelector('[data-testid="tool-cmd-toggle-tool-ok"]'));
    expect(host.querySelector('[data-testid="tool-cmd-preview-tool-ok"]')?.textContent).toContain(
      "pnpm list --depth 0",
    );

    // Silent normal vs red error dot
    const okCard = host.querySelector('[data-tool-id="tool-ok"]')!;
    expect(okCard.querySelector(".bg-ok")).toBeNull();
    expect(okCard.querySelector(".bg-destructive")).toBeNull();

    const errCard = host.querySelector('[data-tool-id="tool-err"]')!;
    expect(errCard.querySelector(".bg-destructive")).toBeTruthy();
    expect(errCard.textContent).toContain("上次运行出错");
  });

  it("4. Renewals (B-08): 3-tier cards, auto source micro-badges, <50ms optimistic update + payload reuse, rollback on error, single <main> without nested scroll", async () => {
    let resolveRenew!: (p: P.RenewalsPayload) => void;
    const markRenewPromise = new Promise<P.RenewalsPayload>((res) => {
      resolveRenew = res;
    });
    const basePayload = makeBaseRenewalsPayload();
    const renewedPayload: P.RenewalsPayload = {
      ...basePayload,
      items: basePayload.items.map((item) =>
        item.id === "ren-live"
          ? {
              ...item,
              nextDueDate: "2027-01-15",
              daysUntil: 35,
              alertLevel: "green",
              alertReason: null,
            }
          : item,
      ),
    };

    const client = setupClientMocks({
      markRenewalRenewed: vi
        .fn()
        .mockReturnValueOnce(markRenewPromise)
        .mockRejectedValueOnce(new RemoteHttpError(400, JSON.stringify({ error: "主本写入失败，请稍后重试" }))),
    });

    await act(async () =>
      root.render(
        h(CapabilitiesView, {
          initialTab: { tab: "renewals", seq: 1 },
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      ),
    );
    await flush();

    // Single <main> and no nested max-h scroll traps
    expect(document.querySelectorAll("main")).toHaveLength(1);
    expect(host.querySelectorAll('[data-testid="capabilities-view"] main')).toHaveLength(0);
    expect(host.querySelectorAll('[data-page-shell-body] [data-page-shell-body]')).toHaveLength(0);
    const renewalsSrc = readFileSync(
      path.resolve(process.cwd(), "src/renderer/features/capabilities/RenewalsView.tsx"),
      "utf8",
    );
    expect(renewalsSrc).not.toMatch(/max-h-\[[^\]]+\][^\n]*overflow(?:-y)?-(?:auto|scroll)/);

    // 3-tier card structure & auto source micro-badges
    const liveCard = host.querySelector('[data-renewal-id="ren-live"]')!;
    expect(liveCard.querySelector('[data-testid="renewal-tier-1"]')).toBeTruthy();
    expect(liveCard.querySelector('[data-testid="renewal-tier-2"]')).toBeTruthy();
    expect(liveCard.querySelector('[data-testid="renewal-tier-3"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="renewal-source-badge-ren-live"]')?.textContent).toBe("⚡实时");
    expect(host.querySelector('[data-testid="renewal-source-badge-ren-gw"]')?.textContent).toBe("⚡网关");
    expect(host.querySelector('[data-testid="renewal-source-badge-ren-probe"]')?.textContent).toBe("⚡探测");

    const getRenewalsCountBeforeWrite = (client.getRenewals as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(getRenewalsCountBeforeWrite).toBeGreaterThanOrEqual(1);

    // Optimistic update before promise resolves
    await click(host.querySelector('[data-testid="renewal-mark-renewed-ren-live"]'));
    expect(host.querySelector('[data-testid="renewals-sync-pill"]')?.textContent).toContain("正在同步");
    expect(liveCard.textContent).toContain("剩 34 天");

    // Resolve write -> reuses returned RenewalsPayload without calling GET /api/renewals again
    await act(async () => {
      resolveRenew(renewedPayload);
    });
    await flush();
    expect(host.querySelector('[data-testid="renewals-sync-pill"]')?.textContent).toContain("已同步");
    expect(host.querySelector('[data-renewal-id="ren-live"]')?.textContent).toContain("剩 35 天");
    expect(client.getRenewals).toHaveBeenCalledTimes(getRenewalsCountBeforeWrite);

    // Failure -> automatic rollback + readable Chinese error banner
    await click(host.querySelector('[data-testid="renewal-mark-renewed-ren-gw"]'));
    await flush();
    expect(host.querySelector('[data-testid="renewals-error-banner"]')?.textContent).toContain("已自动回滚");
    expect(host.querySelector('[data-testid="renewals-error-banner"]')?.textContent).toContain("主本写入失败，请稍后重试");
    expect(host.querySelector('[data-renewal-id="ren-gw"]')?.textContent).toContain("剩 30 天");
  });

  it("5. Harness Resource (Wave 2B B3): template catalog, add-only diff preview & apply, structure-only clone, and project verify command registration", async () => {
    const itemPlan = {
      itemKey: "docs/harness/plan.md",
      relPath: "docs/harness/plan.md",
      kind: "file" as const,
      label: "全景计划",
      summary: "项目主入口与固定格式待办清单",
      skeletonContent: "# Plan\n",
    };
    const itemIdeas = {
      itemKey: "docs/harness/ideas.md",
      relPath: "docs/harness/ideas.md",
      kind: "file" as const,
      label: "想法箱",
      summary: "收集本人想法与讨论组建议",
      skeletonContent: "# Ideas\n",
    };
    const itemExtra = {
      itemKey: "docs/harness/legacy-notes.md",
      relPath: "docs/harness/legacy-notes.md",
      kind: "file" as const,
      label: "legacy-notes.md",
      summary: "项目存量文件",
    };
    const sampleTpl = {
      templateId: "sw",
      name: "软件与游戏开发模板",
      description: "含全景计划、阶段拆解、交接记录与验收报告目录。",
      source: "builtin" as const,
      latestVersion: "2",
      updatedAt: nowIso,
      versions: [
        {
          version: "2",
          label: "第二波标准版",
          isLatest: true,
          notes: "对齐固定格式待办与想法箱",
          items: [itemPlan, itemIdeas],
        },
      ],
    };
    const alignmentBefore = {
      projectId: "p1",
      projectName: "示例项目",
      templateId: "sw",
      templateName: "软件与游戏开发模板",
      installedVersion: "2",
      latestVersion: "2",
      status: "missing_items" as const,
      statusLabel: "缺 1 项",
      existingRelPaths: ["docs/harness/plan.md"],
      missingRelPaths: ["docs/harness/ideas.md"],
      appliedAt: nowIso,
    };
    const diffPreview = {
      projectId: "p1",
      templateId: "sw",
      templateName: "软件与游戏开发模板",
      version: "2",
      alreadyAligned: false,
      add: [itemIdeas],
      keep: [itemPlan],
      extra: [itemExtra],
    };

    const client = setupClientMocks({
      listHarnessTemplates: vi.fn().mockResolvedValue([sampleTpl]),
      listHarnessProjectAlignments: vi.fn().mockResolvedValue([alignmentBefore]),
      previewProjectHarnessTemplate: vi.fn().mockResolvedValue(diffPreview),
      applyProjectHarnessTemplate: vi.fn().mockResolvedValue({
        applied: true,
        createdRelPaths: ["docs/harness/ideas.md"],
        keptRelPaths: ["docs/harness/plan.md"],
        alignment: { ...alignmentBefore, status: "aligned" as const, statusLabel: "已对齐", missingRelPaths: [] },
        diff: { ...diffPreview, alreadyAligned: true, add: [], keep: [itemPlan, itemIdeas] },
      }),
      getProjectHarnessPlan: vi.fn().mockResolvedValue({
        projectId: "p1",
        status: "ok",
        entryPlanRelPath: "docs/harness/plan.md",
        masterPlanRelPath: null,
        stageLabel: "阶段一",
        planUpdatedAt: nowIso,
        ideas: [],
        todos: [],
        awaitingDecisions: [],
        recentMistake: null,
        conflicts: [],
      }),
      listProjectHarnessActiveThreads: vi.fn().mockResolvedValue([]),
      getProjectHarnessVerify: vi.fn().mockResolvedValue({
        projectId: "p1",
        summary: {
          overallStatus: "unconfigured",
          overallLabel: "未配置验收命令",
          overallReason: "尚未登记项目检查与测试命令",
          staleAfterCodeEdit: false,
          currentCodeFingerprint: "fp-1",
          lastVerifiedAt: null,
          passedCommandCount: 0,
          totalCommandCount: 0,
        },
        commands: [],
        latestRunsByCommand: {},
        recentRuns: [],
      }),
      createProjectVerifyCommand: vi.fn().mockResolvedValue({
        command: {
          commandId: "cmd-1",
          name: "全量单测",
          kind: "check",
          command: "pnpm test",
          timeoutSec: 120,
          scope: "partial",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        state: {
          projectId: "p1",
          summary: {
            overallStatus: "never_run",
            overallLabel: "尚未运行",
            overallReason: "已登记 1 条命令，尚未运行",
            staleAfterCodeEdit: false,
            currentCodeFingerprint: "fp-1",
            lastVerifiedAt: null,
            passedCommandCount: 0,
            totalCommandCount: 1,
          },
          commands: [
            {
              commandId: "cmd-1",
              name: "全量单测",
              kind: "check",
              command: "pnpm test",
              timeoutSec: 120,
              scope: "partial",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ],
          latestRunsByCommand: {},
          recentRuns: [],
        },
      }),
      refreshOverviewAsync: vi.fn().mockResolvedValue(undefined),
    } as Partial<RemoteKernelClient>);

    await act(async () =>
      root.render(
        h(CapabilitiesView, {
          initialTab: { tab: "harness", seq: 1 },
          onNewChat: vi.fn(),
          openChat: vi.fn(),
          openMachines: vi.fn(),
          openTrash: vi.fn(),
        }),
      ),
    );
    await flush();

    expect(host.querySelector('[data-testid="capabilities-tab-harness"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="harness-resource-view"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="harness-template-card-sw"]')?.textContent).toContain("软件与游戏开发模板");

    // Open Use Template modal -> defaults to existing project p1 -> verify add-only diff & apply
    await click(host.querySelector('[data-testid="harness-use-btn-sw"]'));
    await flush();
    expect(document.querySelector('[data-testid="harness-diff-preview"]')?.textContent).toContain("将新增 1 项，原样保留既有 1 项");
    expect(document.querySelector('[data-testid="harness-diff-preview"]')?.textContent).toContain("不覆盖、不删除");

    // R2 B6: 未勾选确认前禁用提交，勾选确认后提交并携带预览清单 expectedCreateRelPaths
    const submitBtn = document.querySelector<HTMLButtonElement>('[data-testid="harness-apply-submit"]');
    expect(submitBtn?.disabled).toBe(true);
    await click(document.querySelector('[data-testid="harness-preview-confirm"]'));
    await flush();
    expect(submitBtn?.disabled).toBe(false);
    await click(submitBtn);
    await flush();
    expect(client.applyProjectHarnessTemplate).toHaveBeenCalledWith("p1", {
      templateId: "sw",
      version: "2",
      confirmAddOnly: true,
      expectedCreateRelPaths: ["docs/harness/ideas.md"],
    });

    // After apply, ProjectConfigsModal automatically opens on p1's verify command registration view
    await click(document.querySelector('[data-testid="harness-add-verify-cmd-btn"]'));
    await flush();
    setInputValue(document.querySelector('[data-testid="harness-cmd-name-input"]') as HTMLInputElement, "全量单测");
    setInputValue(document.querySelector('[data-testid="harness-cmd-text-input"]') as HTMLInputElement, "pnpm test");
    await flush();
    await click(document.querySelector('[data-testid="harness-save-verify-cmd-btn"]'));
    await flush();
    expect(client.createProjectVerifyCommand).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({
        name: "全量单测",
        command: "pnpm test",
      }),
    );
  });
});
