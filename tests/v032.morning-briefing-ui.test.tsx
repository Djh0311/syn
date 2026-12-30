// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MorningReport, RenewalsPayload, UsageSummaryResponse } from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { ensureTestStorage } from "./testStorage";
import {
  adaptMorningReport,
  localTodayDate,
  parseSummaryLines,
} from "../src/renderer/features/memory/morning/morningAdapter";

const baseReport: MorningReport = {
  date: "2026-12-09",
  relPath: "晨报/2026-12-09.md",
  summaryLines: [
    "## 今日主线",
    "- Syn v0.3.2 晨报页切换至五视图工作台",
    "- 知识库主本与双机镜像对齐正常",
    "## 待跟进",
    "- 确认项目乙的发布窗口",
  ],
  changes: [
    {
      entryId: "chg-1",
      relPath: "教训.md",
      category: "lesson",
      categoryLabel: "教训",
      section: "排障规范",
      kind: "modified",
      summary: "补充了 409 冲突自动刷新规则",
      beforeLines: ["旧规则：手工刷新"],
      afterLines: ["新规则：收到 409 后自动重新拉取"],
      contextBefore: [],
      contextAfter: [],
      sourceType: "syn",
      sourceRef: "syn-1",
      timestamp: "2026-12-09T01:10:00.000Z",
      currentFileHash: "hash-lesson-1",
      requiresGavel: false,
      reverted: false,
      canUndo: true,
    },
    {
      entryId: "chg-2",
      relPath: "项目卡-项目乙.md",
      category: "key_decision",
      categoryLabel: "项目卡关键决定",
      section: "关键决定",
      kind: "added",
      summary: "记录了本周发布候选分支",
      beforeLines: [],
      afterLines: ["候选分支：lane/v032"],
      contextBefore: [],
      contextAfter: [],
      sourceType: "syn",
      sourceRef: "syn-2",
      timestamp: "2026-12-09T01:20:00.000Z",
      currentFileHash: "hash-proj-b-1",
      requiresGavel: false,
      reverted: false,
      canUndo: true,
    },
  ],
  pendingDecisions: [
    {
      source: "overview_md",
      decisionId: "dec-1",
      projectName: "项目乙",
      text: "是否今晚合并 v0.3.2 并推双机？",
      relPath: "总览.md",
      projectCardPath: "项目卡-项目乙.md",
      currentFileHash: "hash-overview-1",
    },
    {
      source: "overview_md",
      decisionId: "dec-2",
      projectName: "项目丙",
      text: "是否开启自动归档？",
      relPath: "总览.md",
      projectCardPath: null,
      currentFileHash: "hash-overview-1",
    },
    {
      source: "ledger",
      decisionId: "legacy-1",
      itemId: "legacy-item-1",
      number: 9,
      projectName: "旧台账项目",
      title: "旧台账条目不应展示",
      detail: "legacy",
      suggestedAction: "ignore",
    },
  ],
  pendingProposals: [
    {
      proposalId: "prop-1",
      reason: "建议将晨报推送说明写入工作流文档",
      createdAt: "2026-12-09T01:30:00.000Z",
    },
  ],
};

const mockRenewals: RenewalsPayload = {
  docPath: "续费与成本台账.md",
  updatedAt: "2026-12-09T01:00:00.000Z",
  initialized: true,
  summary: {
    totalCount: 2,
    redCount: 1,
    yellowCount: 1,
    greenCount: 0,
    missingP0Count: 0,
    monthlyFixedCny: 0,
    monthlyFixedUsd: 22,
    activeCreditCny: 0,
    activeCreditUsd: 100,
  },
  redAlerts: [
    {
      id: "ren-1",
      category: "AI订阅额度",
      name: "ElevenLabs Starter",
      purpose: "配音服务",
      cycle: "月付",
      costRaw: "$22/月",
      nextDueDate: "2026-12-12",
      method: "自动扣款",
      risk: "P1",
      notes: "",
      daysUntil: 3,
      alertLevel: "red",
      alertReason: "3 天后扣费",
      missingDate: false,
      lowBalance: false,
      canQuickRenew: true,
      monthlyCostCny: null,
      monthlyCostUsd: 22,
      creditAmountCny: null,
      creditAmountUsd: null,
    },
  ],
  yellowWindow: [],
  greenAudit: [],
  items: [],
};

const mockUsage: UsageSummaryResponse = {
  range: "7d",
  generatedAt: "2026-12-09T01:00:00.000Z",
  machine: { machineId: "node-1", displayName: "本机", hostname: "host", osKind: "linux" },
  pricingNote: "按公开费率估算",
  overview: {
    totals: {
      totalTokens: 2_450_000,
      cachedInputTokens: 1_200_000,
      uncachedInputTokens: 900_000,
      cacheCreationTokens: 0,
      outputTokens: 350_000,
      reasoningTokens: 0,
      cacheSavingsUsd: 4.5,
      estimatedUsd: 18.4,
      conversations: 42,
    },
    providers: [
      { provider: "claude", name: "Claude", conversations: 25, estimatedUsd: 12.1, totalTokens: 1_500_000, pct: 66 },
      { provider: "codex", name: "Codex", conversations: 17, estimatedUsd: 6.3, totalTokens: 950_000, pct: 34 },
    ],
    series: [],
    byModel: [],
    byDate: [],
  },
  projects: [],
  scanMeta: { partial: false, filesScanned: 10, cachedFiles: 10, agySkippedConflicts: 0, elapsedMs: 12 },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderView(props: Partial<React.ComponentProps<typeof MorningBriefingView>> = {}) {
  const reload = props.reload ?? vi.fn();
  await act(async () => {
    root.render(
      h(MorningBriefingView, {
        nodeId: "node-1",
        report: baseReport,
        reload,
        openMemory: vi.fn(),
        openKbDoc: vi.fn(),
        askWithDoc: vi.fn().mockResolvedValue(undefined),
        ...props,
      }),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { reload };
}

async function clickSelector(selector: string, index = 0) {
  const el = document.querySelectorAll<HTMLElement>(selector)[index];
  expect(el, `selector ${selector}[${index}]`).toBeTruthy();
  await act(async () => {
    el.click();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("v0.3.2 MorningBriefingView & morningAdapter", () => {
  it("adapts summaryLines sections, stage entries, and ledger data accurately", () => {
    const parsed = parseSummaryLines(baseReport.summaryLines);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0].heading).toBe("今日主线");
    expect(parsed.highlights).toHaveLength(3);

    const adapted = adaptMorningReport(baseReport, new Date("2026-12-09T08:15:00"));
    expect(adapted.greeting).toBe("早安");
    expect(adapted.dateDisplay).toContain("2026 年 12 月 9 日");
    expect(adapted.overviewDecisions).toHaveLength(2);
    expect(adapted.legacyLedgerCount).toBe(1);
    // [旧预期：adapted.projects 包含项目乙 → 新预期：v0.3.25 删除顶部子 Tab 与 projects 聚合，改由 adapted.stageEntries 承载主舞台项目条目 → 依据：v0.3.25 晨报重构]
    expect(adapted.stageEntries.map((p) => p.projectName)).toContain("项目乙");
  });

  it("renders 1:1 widescreen editorial layout with memory-changes pill, humanized changes in drawer, and no default diff wall", async () => {
    // [旧预期：69%/31% morning-view-overview + delivery-pill + 折叠 details 展示变动 → 新预期：v0.3.25 改为一页纸 1:1 宽屏早报（左主舞台 morning-main-stage + 右轻读流 morning-reading-stream），记忆变动收敛进报头胶囊 morning-memory-changes-pill 与抽屉 MorningMemoryDrawer，默认不铺 diff 墙且不展示旧台账 → 依据：v0.3.25 晨报重构]
    await renderView();

    expect(document.querySelector('[data-testid="morning-main-stage"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-reading-stream"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-memory-changes-pill"]')?.textContent).toContain("记忆变动 (2)");
    expect(document.body.textContent).toContain("项目乙");
    expect(document.body.textContent).not.toContain("旧台账条目不应展示");
    // 默认视图绝不铺展 raw diff 墙
    expect(document.body.textContent).not.toContain("- 旧规则：手工刷新");

    // 点击记忆变动胶囊打开抽屉，查看人话变动摘要
    await clickSelector('[data-testid="morning-memory-changes-pill"]');
    const drawer = document.querySelector('[data-testid="morning-memory-drawer"]')!;
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain("教训");
    expect(drawer.textContent).toContain("补充了 409 冲突自动刷新规则");
  });

  it("renders unified single-page briefing without legacy MorningDock or 3-tab switcher", async () => {
    // [旧预期：顶部切换「今日总览/项目/情报」三视图并写入 localStorage → 新预期：v0.3.25 取消顶部三视图切页与 MorningDock，将主舞台、轻读流与报头抽屉统一于单页宽屏早报 → 依据：v0.3.25 晨报重构]
    await renderView();
    expect(document.querySelector('[data-testid="morning-briefing-view"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-dock"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-dock-ledger"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-dock-decisions"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-main-stage"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-reading-stream"]')).toBeTruthy();
  });

  it("submits inline instruction with expectedFileHash, collapses to receipt, supports revoke & askWithDoc", async () => {
    // [旧预期：硬编码 2026-12-09 过去日期仍可交互批示 → 新预期：v0.3.25 P1-08 按报告日期实施历史只读硬保护，当日晨报才允许行内批示/撤回 → 依据：v0.3.25 R2 P1-08]
    const today = localTodayDate();
    const todayReport: MorningReport = { ...baseReport, date: today, relPath: `晨报/${today}.md` };
    const instructSpy = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      decisionId: "dec-1",
      changeId: "ch-1",
      auditId: "audit-dec-1",
      writtenTo: "项目卡-项目乙.md",
      ownerVerbatim: "今晚 22:00 推双机",
      routedAction: "proceed",
      routedSummary: "已写入 项目卡-项目乙.md",
      receipt: { auditId: "audit-dec-1", summary: "已写入", undoable: true, createdAt: `${today}T02:00:00Z` },
    });
    const askWithDoc = vi.fn().mockResolvedValue(undefined);
    const { reload } = await renderView({ report: todayReport, askWithDoc });

    // Send morning briefing to chat
    await clickSelector('[data-testid="morning-ask-ai-btn"]');
    expect(askWithDoc).toHaveBeenCalledWith(
      "node-1",
      expect.objectContaining({ title: `晨报追问 · ${today}` }),
    );

    // Open inline annotator and submit
    await clickSelector('[data-testid="morning-annotate-btn"]', 0);
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    expect(textarea).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "今晚 22:00 推双机");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickSelector('[data-testid="morning-predict-submit-btn"]');

    expect(instructSpy).toHaveBeenCalledWith(
      "node-1",
      expect.objectContaining({
        source: "overview_md",
        decisionId: "dec-1",
        instructionText: "今晚 22:00 推双机",
        expectedFileHash: "hash-overview-1",
        mode: "instruct",
      }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="morning-stage-item-resolved"]')?.textContent).toContain(
      "已写入 项目卡-项目乙.md",
    );

    // Revoke instruction from 1-line receipt
    await clickSelector('[data-testid="morning-item-revoke-btn"]');
    expect(instructSpy).toHaveBeenLastCalledWith(
      "node-1",
      expect.objectContaining({ decisionId: "dec-1", mode: "revoke" }),
    );
  });

  it("undoes a memory change via wb.undoMorningChange from MorningMemoryDrawer and opens KB doc from stage item", async () => {
    // [旧预期：硬编码 2026-12-09 历史日期仍允许在记忆抽屉点击撤销 → 新预期：v0.3.25 P1-08 历史晨报记忆抽屉严格只读禁止撤销，当日晨报可从 MorningMemoryDrawer 点击 morning-memory-undo-btn 撤销 → 依据：v0.3.25 R2 P1-08]
    const today = localTodayDate();
    const todayReport: MorningReport = { ...baseReport, date: today, relPath: `晨报/${today}.md` };
    const undoSpy = vi.spyOn(wb, "undoMorningChange").mockResolvedValue({
      entryId: "chg-1",
      changeId: "ch-undo-1",
      auditId: "audit-undo-1",
      receipt: { auditId: "audit-undo-1", summary: "已撤销", undoable: false, createdAt: `${today}T02:05:00Z` },
    });
    const openKbDoc = vi.fn();
    const { reload } = await renderView({ report: todayReport, openKbDoc });

    await clickSelector('[data-testid="morning-memory-changes-pill"]');
    await clickSelector('[data-testid="morning-memory-undo-btn"]', 0);
    expect(undoSpy).toHaveBeenCalledWith("node-1", {
      entryId: "chg-1",
      date: today,
      expectedFileHash: "hash-lesson-1",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-testid="morning-memory-diff-card"]')[0]?.textContent).toContain(
      "已撤销",
    );

    // Click "项目卡" button on stage item to open KB doc
    const openDocBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "项目卡");
    expect(openDocBtn).toBeTruthy();
    await act(async () => openDocBtn!.click());
    expect(openKbDoc).toHaveBeenCalledWith("项目卡-项目乙.md");
  });

  it("shows honest quiet-day state and hides memory-changes pill when MorningReport has zero decisions/changes/summary", async () => {
    // [旧预期：空状态在三视图里各自显示占位文案 → 新预期：v0.3.25 无待拍板时渲染平稳日卡片 morning-quiet-day-card，0 记忆变动时不渲染 morning-memory-changes-pill → 依据：v0.3.25 晨报重构]
    const emptyReport: MorningReport = {
      date: "2026-12-09",
      relPath: null,
      summaryLines: [],
      changes: [],
      pendingDecisions: [],
    };
    await renderView({ report: emptyReport });
    expect(document.querySelector('[data-testid="morning-quiet-day-card"]')?.textContent).toContain(
      "今早一切平稳，无需你亲自拍板",
    );
    expect(document.querySelector('[data-testid="morning-memory-changes-pill"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-global-batch-bar"]')).toBeNull();
  });
});
