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
  it("adapts summaryLines sections, project groups, and ledger data accurately", () => {
    const parsed = parseSummaryLines(baseReport.summaryLines);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0].heading).toBe("今日主线");
    expect(parsed.highlights).toHaveLength(3);

    const adapted = adaptMorningReport(baseReport, new Date("2026-12-09T08:15:00"));
    expect(adapted.greeting).toBe("早安");
    expect(adapted.dateDisplay).toContain("2026 年 12 月 9 日");
    expect(adapted.overviewDecisions).toHaveLength(2);
    expect(adapted.legacyLedgerCount).toBe(1);
    expect(adapted.projects.map((p) => p.name)).toContain("项目乙");
  });

  it("renders 69%/31% overview with Syn-first delivery pill, humanized changes, and no default diff wall", async () => {
    vi.spyOn(wb, "getRenewals").mockRejectedValue(new Error("offline"));
    vi.spyOn(wb, "loadUsageSummary").mockRejectedValue(new Error("offline"));

    await renderView();

    const overview = document.querySelector('[data-testid="morning-view-overview"]');
    expect(overview).toBeTruthy();
    expect(overview?.className).toContain("lg:grid-cols-[minmax(0,69fr)_minmax(280px,31fr)]");
    expect(document.querySelector('[data-testid="morning-delivery-pill"]')?.textContent).toContain(
      "优先推送 Syn · 同步飞书",
    );
    expect(document.body.textContent).toContain("长期记忆变动 2 处");
    expect(document.body.textContent).toContain("待拍板 2 项");
    expect(document.body.textContent).toContain("教训");
    expect(document.body.textContent).toContain("补充了 409 冲突自动刷新规则");
    expect(document.body.textContent).not.toContain("旧台账条目不应展示");

    // Diff lines live inside collapsed <details>, never open as a raw diff wall by default
    const detailEls = [...document.querySelectorAll("details")];
    expect(detailEls.length).toBeGreaterThan(0);
    expect(detailEls.every((d) => !d.open)).toBe(true);
  });

  it("switches the 3 top sub-views (今日总览/项目/情报) without MorningDock and persists selection", async () => {
    vi.spyOn(wb, "getRenewals").mockResolvedValue(mockRenewals);
    vi.spyOn(wb, "loadUsageSummary").mockResolvedValue(mockUsage);

    await renderView();
    expect(document.querySelector('[data-testid="morning-view-overview"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-dock"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-dock-ledger"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-dock-decisions"]')).toBeNull();

    const clickViewTab = async (label: string) => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="morning-briefing-view"] header button')].find(
        (b) => b.textContent?.trim() === label || b.textContent?.trim().startsWith(`${label} (`),
      );
      expect(btn).toBeTruthy();
      await act(async () => btn!.click());
    };

    await clickViewTab("项目");
    expect(document.querySelector('[data-testid="morning-view-projects"]')).toBeTruthy();
    expect(localStorage.getItem("syn-ui:morning-view")).toBe("projects");

    await clickViewTab("情报");
    expect(document.querySelector('[data-testid="morning-view-intel"]')).toBeTruthy();
    expect(document.body.textContent).toContain("建议将晨报推送说明写入工作流文档");
    expect(localStorage.getItem("syn-ui:morning-view")).toBe("intel");

    await clickViewTab("今日总览");
    expect(document.querySelector('[data-testid="morning-view-overview"]')).toBeTruthy();
  });

  it("submits inline decision in 今日总览 with expectedFileHash, updates UI, supports undoAudit & askWithDoc", async () => {
    vi.spyOn(wb, "getRenewals").mockRejectedValue(new Error("offline"));
    vi.spyOn(wb, "loadUsageSummary").mockRejectedValue(new Error("offline"));
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      decisionId: "dec-1",
      changeId: "ch-1",
      auditId: "audit-dec-1",
      writtenTo: "项目卡-项目乙.md",
      receipt: { auditId: "audit-dec-1", summary: "已写入", undoable: true, createdAt: "2026-12-09T02:00:00Z" },
    });
    const undoAuditSpy = vi.spyOn(wb, "undoAudit").mockResolvedValue({} as Awaited<ReturnType<typeof wb.undoAudit>>);
    const askWithDoc = vi.fn().mockResolvedValue(undefined);
    const { reload } = await renderView({ askWithDoc });

    // Send morning briefing to chat
    await clickSelector('[data-testid="morning-ask-ai-btn"]');
    expect(askWithDoc).toHaveBeenCalledWith(
      "node-1",
      expect.objectContaining({ title: "晨报追问 · 2026-12-09" }),
    );

    // Open inline decision form in 今日总览 and submit
    const inlineBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("直接拍板"),
    );
    expect(inlineBtn).toBeTruthy();
    await act(async () => inlineBtn!.click());
    const input = document.querySelector<HTMLInputElement>('input[aria-label="你的决定"]')!;
    expect(input).toBeTruthy();
    await setInput(input, "今晚 22:00 推双机");
    const submitBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("记下决定"),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => submitBtn!.click());

    expect(decideSpy).toHaveBeenCalledWith("node-1", {
      source: "overview_md",
      decisionId: "dec-1",
      decision: "今晚 22:00 推双机",
      expectedFileHash: "hash-overview-1",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="morning-briefing-receipt"]')?.textContent).toContain(
      "已记下你的决定，写入 项目卡-项目乙.md",
    );

    // Undo decision from receipt
    await clickSelector('[data-testid="morning-briefing-receipt"] button');
    expect(undoAuditSpy).toHaveBeenCalledWith("node-1", "audit-dec-1");
  });

  it("undoes a memory change via wb.undoMorningChange and opens KB doc from 项目 view", async () => {
    vi.spyOn(wb, "getRenewals").mockRejectedValue(new Error("offline"));
    vi.spyOn(wb, "loadUsageSummary").mockRejectedValue(new Error("offline"));
    const undoSpy = vi.spyOn(wb, "undoMorningChange").mockResolvedValue({
      entryId: "chg-1",
      changeId: "ch-undo-1",
      auditId: "audit-undo-1",
      receipt: { auditId: "audit-undo-1", summary: "已撤销", undoable: false, createdAt: "2026-12-09T02:05:00Z" },
    });
    const openKbDoc = vi.fn();
    const { reload } = await renderView({ openKbDoc });

    await clickSelector('[data-testid="morning-briefing-change-undo"]', 0);
    expect(undoSpy).toHaveBeenCalledWith("node-1", {
      entryId: "chg-1",
      date: "2026-12-09",
      expectedFileHash: "hash-lesson-1",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-testid="morning-briefing-change-row"]')[0]?.textContent).toContain(
      "已撤销",
    );

    // Navigate to 项目 view and click "在知识库打开"
    const projectsBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="morning-briefing-view"] header button')].find(
      (b) => b.textContent?.trim().startsWith("项目"),
    )!;
    await act(async () => projectsBtn.click());
    const openDocBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("在知识库打开"),
    );
    expect(openDocBtn).toBeTruthy();
    await act(async () => openDocBtn!.click());
    expect(openKbDoc).toHaveBeenCalledWith("项目卡-项目乙.md");
  });

  it("shows honest empty states when MorningReport has zero decisions/changes/summary", async () => {
    vi.spyOn(wb, "getRenewals").mockRejectedValue(new Error("offline"));
    vi.spyOn(wb, "loadUsageSummary").mockRejectedValue(new Error("offline"));
    const emptyReport: MorningReport = {
      date: "2026-12-09",
      relPath: null,
      summaryLines: [],
      changes: [],
      pendingDecisions: [],
    };
    await renderView({ report: emptyReport });
    expect(document.body.textContent).toContain("今天没有卡住等你拍板的事");
    expect(document.body.textContent).toContain("昨晚长期记忆没有变动");

    const projectsBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="morning-briefing-view"] header button')].find(
      (b) => b.textContent?.trim().startsWith("项目"),
    )!;
    await act(async () => projectsBtn.click());
    expect(document.body.textContent).toContain("今天没有项目或知识库文档变动");

    const intelBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="morning-briefing-view"] header button')].find(
      (b) => b.textContent?.trim() === "情报",
    )!;
    await act(async () => intelBtn.click());
    expect(document.body.textContent).toContain("今日晨报没有额外的文字摘要条目");
  });
});
