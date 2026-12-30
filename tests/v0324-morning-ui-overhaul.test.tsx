// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import * as wb from "../src/renderer/store/workbenchStore";
import type { MorningReport } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const date = "2026-12-30";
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
    get("rework-feedback-input").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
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
  it("桌面 69/31 布局收起右栏后左栏占满，再次展开恢复变动记录", async () => {
    const grid = get("view-overview");
    const split = "lg:grid-cols-[minmax(0,69fr)_minmax(280px,31fr)]";
    function checkOpen() {
      expect(grid.classList.contains(split)).toBe(true);
      expect(get("overview-right").textContent).toContain("字幕避让价格");
      expect(get("right-pane-toggle").getAttribute("aria-expanded")).toBe("true");
    }
    checkOpen();
    await click("right-pane-toggle");
    expect(grid.classList.contains("lg:grid-cols-1")).toBe(true);
    expect(grid.classList.contains(split)).toBe(false);
    expect(find("overview-right")).toBeNull();
    expect(get("right-pane-toggle", get("overview-left")).getAttribute("aria-expanded")).toBe("false");
    await click("right-pane-toggle");
    checkOpen();
  });

  it("导语跳过原稿元数据和标题，优先取首段总结，第一条重点动态留在卡片里", () => {
    const intro = get("overview-left").querySelector("p");
    expect(intro?.textContent).toBe(lead);
    expect(intro?.textContent).not.toContain(highlight);
    expect(get("companion-highlights").textContent).toContain(highlight);
  });

  it.each([["companion-decision-card", "样片"], ["companion-highlights", "库存"]])(
    "%s 默认折叠，展开显示全部明细和两条证据，可再次收起", async (id, item) => {
      const card = get(id);
      const toggle = get("card-details-toggle", card);
      expect(toggle.textContent).toContain("查看详情与证据");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(find("card-details-body", card)).toBeNull();
      await click("card-details-toggle", card);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const body = get("card-details-body", card);
      for (const text of Object.values(details(item)).flat()) expect(body.textContent).toContain(text);
      expect(host.querySelectorAll('[data-testid="morning-card-details-body"]')).toHaveLength(1);
      await click("card-details-toggle", card);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(find("card-details-body", card)).toBeNull();
    });
});

async function openFeedback(note: string) {
  const decide = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
    decisionId: "clip", changeId: "change", auditId: "audit", writtenTo: "项目卡-电商视频产线.md",
    receipt: { auditId: "audit", summary: "已写入", undoable: true, createdAt: at },
  });
  expect(find("rework-feedback-bar")).toBeNull();
  expect(get("companion-option-pill").textContent).toContain("还要改");
  await click("companion-option-pill");
  expect(get("rework-feedback-bar").textContent).toContain("确认退回返工");
  if (note) {
    const input = get("rework-feedback-input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, note);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(decide).not.toHaveBeenCalled();
  return decide;
}

describe("V6 还要改", () => {
  it.each(["确认退回返工", "Enter"])("%s 仅提交一次，真实意见覆盖错误的记档意图", async action => {
    const decide = await openFeedback(feedback);
    if (action === "Enter") await press("Enter");
    else await click("rework-feedback-confirm");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(nodeId, expect.objectContaining({
      decisionId: "clip", optionId: "redo", kind: "reject_artifact", intent: "rework",
      resolution: "rejected", reason: feedback, userVerbatim: feedback,
    }));
    expect(find("rework-feedback-bar")).toBeNull();
  });

  it("留空确认仍派返工，不附带 reason", async () => {
    const decide = await openFeedback("");
    await click("rework-feedback-confirm");
    expect(decide).toHaveBeenCalledTimes(1);
    const payload = decide.mock.calls[0][1];
    expect(payload).toMatchObject({ optionId: "redo", kind: "reject_artifact", intent: "rework",
      resolution: "rejected", decision: template, userVerbatim: template });
    expect(payload).not.toHaveProperty("reason");
  });

  it.each(["Escape", "取消"])("%s 放弃已输入的意见，不提交", async action => {
    const decide = await openFeedback(feedback);
    if (action === "Escape") await press("Escape");
    else await click("rework-feedback-cancel");
    expect(find("rework-feedback-bar")).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
});
