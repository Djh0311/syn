// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import * as wb from "../src/renderer/store/workbenchStore";
import type { MorningReport } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const date = localTodayDate();
const at = date + "T08:00:00+08:00";
const lead = "零售订单已恢复，今天先确认样片字幕。";
const highlight = "三家分店完成库存核对。";
const template = "退回样片重新制作";
const feedback = "第二秒字幕挡住售价，请上移两行";
const projectName = "电商视频产线";
const details = (item: string) => ({
  before: item + "待处理", after: item + "已提交", blocker: item + "待复核",
  recommendation: item + "建议抽查", cost: item + "需十分钟", evidence: [item + "截图", item + "记录"],
});
const report: MorningReport = {
  date, relPath: `晨报/${date}.md`, pendingDecisions: [],
  markdownContent: ["---", "date: " + date, "---", "# 每日晨报", "", lead, "", "## 昨日实质推进", highlight].join("\n"),
  summaryLines: ["## 昨日实质推进", "摘要中的其他内容"],
  changes: [{
    entryId: "check", relPath: "教训.md", category: "lesson", categoryLabel: "教训", section: "字幕",
    kind: "modified", summary: "字幕避让价格", beforeLines: ["居中"], afterLines: ["上移"],
    contextBefore: [], contextAfter: [], timestamp: at, sourceType: "syn", sourceRef: "clip",
    currentFileHash: "fixture", requiresGavel: false, reverted: false, canUndo: true,
  }],
  companion: {
    schemaVersion: 1, date, finalizedAt: at, editorModel: "mock", projectBriefCount: 1, missingSources: [],
    featuredDecisions: [{
      decisionId: "clip", category: "accept_artifact", title: "验收样片", summary: "请核对字幕位置",
      locator: { projectName, artifactRelPath: "成品/样片.mp4", artifactVersion: "v2" },
      ...details("样片"),
      options: [{ optionId: "redo", label: "还要改", kind: "reject_artifact", intent: "record", decisionText: template }],
    }],
    highlights: [{ id: "stock", section: "achievement", title: "库存核对", summary: highlight,
      locator: { projectName }, ...details("库存") }],
  },
};

let host: HTMLDivElement;
let nodeId: string;
function find(id: string, parent: HTMLElement = host) {
  return parent.querySelector<HTMLElement>(`[data-testid="morning-${id}"]`);
}
function get(id: string, parent?: HTMLElement) {
  const el = find(id, parent);
  expect(el, id).toBeTruthy();
  return el!;
}
async function click(id: string, parent?: HTMLElement) {
  await act(async () => get(id, parent).click());
}
async function press(key: string) {
  await act(async () => {
    get("predict-textarea").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(async () => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(wb, "getRenewals").mockRejectedValue(Error("offline"));
  vi.spyOn(wb, "loadUsageSummary").mockRejectedValue(Error("offline"));
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  // 同一天不同节点的卡片回执互相隔离。
  nodeId = crypto.randomUUID();
  await act(async () => {
    root.render(<MorningBriefingView nodeId={nodeId} report={report} reload={vi.fn()} askWithDoc={vi.fn()} />);
  });
  return async () => {
    await act(async () => root.unmount());
    host.remove();
  };
});
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("V6 晨报总览", () => {
  it("报头记忆变动胶囊按需打开抽屉展示变动记录，支持关闭", async () => {
    // [旧预期：69/31 桌面布局通过 right-pane-toggle 收起/展开右侧记忆变动栏 → 新预期：v0.3.25 取消右栏常驻变动列表，改由报头胶囊 morning-memory-changes-pill 按需拉出 MorningMemoryDrawer 展示变动记录并可关闭 → 依据：v0.3.25 晨报重构]
    expect(get("memory-changes-pill").textContent).toContain("记忆变动 (1)");
    expect(document.body.querySelector('[data-testid="morning-memory-drawer"]')).toBeNull();
    await click("memory-changes-pill");
    const drawer = document.body.querySelector<HTMLElement>('[data-testid="morning-memory-drawer"]')!;
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain("字幕避让价格");
    const closeBtn = drawer.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>('button[aria-label="关闭"], button[aria-label="Close"]');
    if (closeBtn) {
      await act(async () => closeBtn.click());
      expect(document.body.querySelector('[data-testid="morning-memory-drawer"]')).toBeNull();
    }
  });

  it("导语跳过原稿元数据和标题，优先取首段总结，第一条重点动态留在右侧轻读流里", () => {
    // [旧预期：overview-left 首段展示导语、companion-highlights 展示动态 → 新预期：v0.3.25 在顶部全宽 morning-lead-band 展示导语、右侧 morning-reading-stream（P4）展示项目动态 → 依据：v0.3.25 晨报重构]
    const intro = get("lead-band").querySelector("p");
    expect(intro?.textContent).toBe(lead);
    expect(intro?.textContent).not.toContain(highlight);
    expect(get("reading-stream").textContent).toContain(highlight);
  });

  it("stage-item 背景证据默认折叠，经「···」菜单展开显示全部明细和两条证据，可再次收起", async () => {
    // [旧预期：companion-decision-card 与 companion-highlights 各自带 card-details-toggle 展开明细 → 新预期：v0.3.25 主舞台 MorningStageItem 默认不堆明细，通过低调「···」菜单的「查看背景证据」按需展开/收起全部明细与证据 → 依据：v0.3.25 晨报重构]
    const card = get("stage-item");
    expect(card.textContent).not.toContain("样片截图");
    await click("item-more-btn", card);
    const toggle = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.includes("查看背景证据"))!;
    expect(toggle).toBeTruthy();
    await act(async () => toggle.click());
    for (const text of ["样片待处理", "样片已提交", "样片待复核", "样片需十分钟", "样片截图", "样片记录"]) {
      expect(card.textContent).toContain(text);
    }
    await act(async () => toggle.click());
    expect(card.textContent).not.toContain("样片截图");
  });
});

async function openFeedback(note: string) {
  // [旧预期：点旧 ABCD 选项胶囊「还要改」弹 rework-feedback-bar 调 decideMorningItem → 新预期：v0.3.25 取消 ABCD 胶囊，点「批一句」展开 MorningPredictAnnotator 行内预测框，提交时调用 instructMorningItem 保留老板原话 → 依据：v0.3.25 晨报重构]
  const instruct = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
    decisionId: "clip", changeId: "change", auditId: "audit", writtenTo: "项目卡-电商视频产线.md",
    ownerVerbatim: note || template, routedAction: "rework", routedSummary: "已记入返工进化账本",
    receipt: { auditId: "audit", summary: "已写入", undoable: true, createdAt: at },
  });
  expect(find("predict-annotator")).toBeNull();
  await click("annotate-btn");
  const input = get("predict-textarea") as HTMLTextAreaElement;
  expect(input).toBeTruthy();
  if (note) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, note);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(instruct).not.toHaveBeenCalled();
  return instruct;
}

describe("V6 行内返工批示", () => {
  it.each(["确认发送", "Enter"])("%s 仅提交一次，忠实携带老板返工原话并收起批注框", async action => {
    const instruct = await openFeedback(feedback);
    if (action === "Enter") await press("Enter");
    else await click("predict-submit-btn");
    expect(instruct).toHaveBeenCalledTimes(1);
    expect(instruct).toHaveBeenCalledWith(nodeId, expect.objectContaining({
      decisionId: "clip", mode: "instruct", instructionText: feedback,
    }));
    expect(find("predict-annotator")).toBeNull();
  });

  it("直接发送预测文本仍派发一次且保留原话", async () => {
    const instruct = await openFeedback("");
    await click("predict-submit-btn");
    expect(instruct).toHaveBeenCalledTimes(1);
    expect(instruct).toHaveBeenCalledWith(nodeId, expect.objectContaining({
      decisionId: "clip", mode: "instruct", instructionText: template,
    }));
  });

  it.each(["Escape", "取消"])("%s 放弃已输入的意见，不提交", async action => {
    const instruct = await openFeedback(feedback);
    if (action === "Escape") await press("Escape");
    else {
      const cancelBtn = Array.from(get("predict-annotator").querySelectorAll("button")).find((b) => b.textContent?.trim() === "取消")!;
      await act(async () => cancelBtn.click());
    }
    expect(find("predict-annotator")).toBeNull();
    expect(instruct).not.toHaveBeenCalled();
  });
});
