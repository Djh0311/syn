// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { MorningGlobalBatchBar } from "../src/renderer/features/memory/morning/MorningGlobalBatchBar";
import { adaptMorningReport, getPreviousIsoDate, localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { WorkbenchInputError } from "../src/renderer/store/nodeConnectionStore";
import * as wb from "../src/renderer/store/workbenchStore";
import type { MorningMemoryChange, MorningReport } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const DAY = localTodayDate();
const PREV_DAY = getPreviousIsoDate(DAY) ?? "2026-12-29";
const AT = `${DAY}T08:00:00+08:00`;

function makeMemoryChange(id = "ch-1"): MorningMemoryChange {
  return {
    entryId: id,
    relPath: "教训.md",
    category: "lesson",
    categoryLabel: "教训",
    section: "字幕规范",
    kind: "modified",
    summary: "字幕避让价格标签",
    beforeLines: ["字幕默认居中放置"],
    afterLines: ["字幕上移两行避让底部价格标签"],
    contextBefore: [],
    contextAfter: [],
    timestamp: AT,
    sourceType: "syn",
    sourceRef: "clip-1",
    currentFileHash: "hash-ch-1",
    requiresGavel: false,
    reverted: false,
    canUndo: true,
  };
}

function makeRichReport(overrides?: Partial<MorningReport>): MorningReport {
  return {
    date: DAY,
    relPath: `晨报/${DAY}.md`,
    companionRelPath: `晨报/${DAY}.companion.json`,
    pendingDecisions: [],
    markdownContent: `# ${DAY} 每日晨报\n\n## 今日真需出面\n昨晚交办与新急事已整理完毕。\n`,
    summaryLines: ["## 今日真需出面", "昨晚交办与新急事已整理完毕。"],
    changes: [],
    companion: {
      schemaVersion: 1,
      date: DAY,
      finalizedAt: AT,
      editorModel: "mock-editor",
      leadSummary: "今早共有 2 项真需你拍板：1 项昨晚交办成品待看、1 项 24h 突发告警。",
      projectBriefCount: 3,
      missingSources: [
        {
          sourceKind: "remote_node",
          label: "备用测试机",
          reason: "昨夜离线未回传日志",
        },
      ],
      opsAlerts: [
        {
          id: "ops-1",
          label: "近期到期",
          detail: "语音合成包月将在 3 天后自动续费",
          severity: "warn",
        },
      ],
      featuredDecisions: [
        {
          decisionId: "p2-urgent",
          priorityTier: "p2",
          category: "direction",
          title: "订单调度接口限流突降告警",
          summary: "过去 24 小时接口触发限流，需确认是否临时切换备用路由。",
          advice: "建议先切到备用路由观察两小时，确认稳定后再决定扩容。",
          predictedInstruction: "先切换备用路由观察两小时，稳定后再汇报。",
          evidence: ["昨夜 02:14 连续触发 3 次限流告警"],
          options: [
            {
              optionId: "legacy-a",
              label: "旧方案A",
              decisionText: "旧方案A",
              kind: "decide",
              intent: "continue",
            },
          ],
          locator: {
            projectName: "订单调度台",
            projectId: "proj-orders",
            projectCardPath: "项目卡-订单调度台.md",
          },
        },
        {
          decisionId: "p1-night",
          priorityTier: "p1",
          category: "accept_artifact",
          title: "昨晚交办的样片已出炉待亲审",
          summary: "夜间批量渲染已完成 3 条样片，字幕已上移避让价格栏。",
          advice: "建议先抽看前 10 秒字幕位置，没问题就直接推进下一批。",
          predictedInstruction: "字幕位置没问题，按当前模板继续推进下一批。",
          extraLink: { label: "打开样片目录", path: "成品/样片-v2.mp4" },
          evidence: ["样片渲染日志已校验通过，时长 15.2 秒"],
          options: [],
          locator: {
            projectName: "视频工坊",
            projectId: "proj-video",
            projectCardPath: "项目卡-视频工坊.md",
            artifactRelPath: "成品/样片-v2.mp4",
            artifactVersion: "v2",
          },
        },
      ],
      highlights: [
        {
          id: "hl-mine",
          section: "content_topic",
          sourceKind: "mine",
          title: "把分镜参数校验做成复用模板",
          summary: "个人随手记想法，可显著降低样片返工率。",
          targetProjects: ["视频工坊"],
          sourceRelPath: "我的想法.md",
        },
        {
          id: "hl-radar",
          section: "opportunity",
          sourceKind: "radar",
          title: "轻量本地字幕对齐开源工具",
          summary: "情报雷达发现新工具，支持命令行一键对齐时间轴。",
          targetProjects: ["视频工坊", "内容选题库"],
          sourceUrl: "https://github.com/example/align-cli",
        },
        {
          id: "hl-proj",
          section: "achievement",
          sourceKind: "project",
          title: "库存核对回归全绿",
          summary: "全部 40 条校验规则夜间自动通过。",
          locator: {
            projectName: "库存助手",
            projectCardPath: "项目卡-库存助手.md",
          },
        },
      ],
      shelvedItems: [
        {
          id: "shelved-1",
          decisionId: "shelved-1",
          projectName: "旧版工具箱",
          projectCardPath: "项目卡-旧版工具箱.md",
          title: "是否归档旧版导出脚本",
          summary: "多日未打开，系统已自动沉底。",
          inactiveDays: 5,
          advice: "近期不着急，可先搁置或直接收口。",
          predictedInstruction: "最近先不管旧版导出脚本，两周内别提醒我。",
        },
      ],
    },
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;
let nodeId: string;

function q(testId: string, parent: ParentNode = host): HTMLElement | null {
  return parent.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function qAll(testId: string, parent: ParentNode = host): HTMLElement[] {
  return Array.from(parent.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
}

async function renderView(
  report: MorningReport,
  extraProps?: Partial<React.ComponentProps<typeof MorningBriefingView>>,
  opts?: { reuseNodeId?: boolean },
) {
  if (!opts?.reuseNodeId || !nodeId) {
    nodeId = `node-${crypto.randomUUID()}`;
  }
  await act(async () => {
    root.render(
      <MorningBriefingView
        nodeId={nodeId}
        report={report}
        reload={vi.fn()}
        openKbDoc={vi.fn()}
        openThread={vi.fn()}
        askWithDoc={vi.fn().mockResolvedValue(undefined)}
        {...extraProps}
      />,
    );
  });
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  useMorningSessionStore.setState({
    sessionsByReportKey: {},
    receiptOverridesByReportKey: {},
    returnContext: null,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("V2/V3 1:1 宽屏早报前端与交互", () => {
  it("报头 1 行极简：0 记忆变动时不渲染胶囊；>0 变动时渲染胶囊并可打开 MorningMemoryDrawer 展示 diff 与撤销", async () => {
    await renderView(makeRichReport({ changes: [] }));
    expect(q("morning-masthead")).toBeTruthy();
    expect(q("morning-memory-changes-pill")).toBeNull();

    const change = makeMemoryChange("ch-undo-1");
    const undoSpy = vi.spyOn(wb, "undoMorningChange").mockResolvedValue({
      entryId: change.entryId,
      changeId: "chg-undo",
      auditId: "audit-undo",
      receipt: { auditId: "audit-undo", summary: "已撤销", undoable: false, createdAt: AT },
    });
    const reloadSpy = vi.fn();
    await renderView(makeRichReport({ changes: [change] }), { reload: reloadSpy });

    const pill = q("morning-memory-changes-pill");
    expect(pill).toBeTruthy();
    expect(pill?.textContent).toContain("记忆变动 (1)");

    await act(async () => {
      pill!.click();
    });

    const drawer = q("morning-memory-drawer", document.body);
    expect(drawer).toBeTruthy();
    expect(drawer?.textContent).toContain("字幕避让价格标签");

    const diffBtn = Array.from(drawer!.querySelectorAll("button")).find((b) => b.textContent?.includes("展开前后对比"));
    expect(diffBtn).toBeTruthy();
    await act(async () => {
      diffBtn!.click();
    });
    expect(drawer?.textContent).toContain("- 字幕默认居中放置");
    expect(drawer?.textContent).toContain("+ 字幕上移两行避让底部价格标签");

    const undoBtn = q("morning-memory-undo-btn", drawer!);
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    expect(undoSpy).toHaveBeenCalledTimes(1);
    expect(undoSpy).toHaveBeenCalledWith(
      nodeId,
      expect.objectContaining({ entryId: "ch-undo-1", date: DAY, expectedFileHash: "hash-ch-1" }),
    );
    expect(reloadSpy).toHaveBeenCalled();
  });

  it("默认视图零旧 ABCD 选择题/常驻输入框/意图开关；左主舞台 P1 在 P2 前，右轻读流 P3 在 P4 前在 P5 前", async () => {
    await renderView(makeRichReport());

    expect(q("morning-companion-option-pill")).toBeNull();
    expect(q("morning-predict-annotator")).toBeNull();
    expect(host.textContent).not.toContain("旧方案A");
    expect(host.textContent).not.toContain("仅记档");
    expect(host.textContent).not.toContain("继续做");
    expect(host.textContent).not.toContain("退回修改");

    const mainStage = q("morning-main-stage")!;
    const p1 = q("morning-section-p1", mainStage)!;
    const p2 = q("morning-section-p2", mainStage)!;
    expect(p1).toBeTruthy();
    expect(p2).toBeTruthy();
    expect(p1.compareDocumentPosition(p2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(p1.textContent).toContain("昨晚交办的样片已出炉待亲审");
    expect(p2.textContent).toContain("订单调度接口限流突降告警");

    const stream = q("morning-reading-stream")!;
    const p3 = q("morning-section-p3", stream)!;
    const p4 = q("morning-section-p4", stream)!;
    const p5 = q("morning-section-p5", stream)!;
    expect(p3.compareDocumentPosition(p4) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(p4.compareDocumentPosition(p5) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(p3.textContent).toContain("个人想法");
    expect(p3.textContent).toContain("雷达机会");
    expect(p3.textContent).toContain("可反哺：视频工坊");
    expect(p4.textContent).toContain("库存助手");
  });

  it("P5 多日未理自动沉底默认折叠，点开支持行内「批一句」，且 P1-05 收口态撤回报错可见", async () => {
    const instructSpy = vi.spyOn(wb, "instructMorningItem").mockResolvedValueOnce({
      decisionId: "shelved-1",
      changeId: "chg-s1",
      auditId: "aud-s1",
      writtenTo: "项目卡-旧版工具箱.md",
      ownerVerbatim: "先归档脚本仓库",
      routedAction: "proceed",
      routedSummary: "已记录批示并同步《总览》",
      receipt: { auditId: "aud-s1", summary: "ok", undoable: true, createdAt: AT },
    });

    await renderView(makeRichReport());

    const toggle = q("morning-shelved-toggle")!;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(q("morning-shelved-list")).toBeNull();

    await act(async () => {
      toggle.click();
    });

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = q("morning-shelved-list")!;
    expect(list).toBeTruthy();
    expect(list.textContent).toContain("连续 5 天未理");
    expect(list.textContent).toContain("是否归档旧版导出脚本");

    const annotateBtn = q("morning-shelved-annotate-btn", list)!;
    await act(async () => {
      annotateBtn.click();
    });
    const textarea = q("morning-predict-textarea", list) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.dataset.predicted).toBe("1");

    await act(async () => {
      setTextareaValue(textarea, "先归档脚本仓库");
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(instructSpy).toHaveBeenCalledWith(
      nodeId,
      expect.objectContaining({
        decisionId: "shelved-1",
        instructionText: "先归档脚本仓库",
        mode: "instruct",
        source: "shelved",
      }),
    );
    const resolvedShelved = q("morning-shelved-item-resolved", list)!;
    expect(resolvedShelved).toBeTruthy();
    expect(resolvedShelved.textContent).toContain("先归档脚本仓库");

    // P1-05：收口态点击撤回若服务端报错，错误提示必须原地可见（绝不吞错）
    instructSpy.mockRejectedValueOnce(new WorkbenchInputError("撤回失败：请稍后重试"));
    await act(async () => {
      q("morning-shelved-revoke-btn", resolvedShelved)!.click();
    });
    const shelvedError = q("morning-shelved-error", list);
    expect(shelvedError).toBeTruthy();
    expect(shelvedError?.textContent).toContain("撤回失败：请稍后重试");
  });

  it("行内预测输入 + P2-1（Tab 采纳后再次 Tab 与 Shift+Tab 不被拦截）+ Enter 塌缩回执 + 428 高危确认 + defer", async () => {
    const instructSpy = vi.spyOn(wb, "instructMorningItem");
    await renderView(makeRichReport());

    const items = qAll("morning-stage-item");
    expect(items).toHaveLength(2);
    const p1Card = items[0]!;
    const p2Card = items[1]!;

    await act(async () => {
      q("morning-annotate-btn", p1Card)!.click();
    });
    const textarea = q("morning-predict-textarea", p1Card) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe("字幕位置没问题，按当前模板继续推进下一批。");
    expect(textarea.dataset.predicted).toBe("1");

    // 1. 中文 IME 组字态绝不误发送
    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    expect(instructSpy).not.toHaveBeenCalled();

    // 2. P2-1：预测态 Shift+Tab 不被拦截（仍保持预测态，defaultPrevented 为 false）
    const shiftTabInPredicted = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      textarea.dispatchEvent(shiftTabInPredicted);
    });
    expect(shiftTabInPredicted.defaultPrevented).toBe(false);
    expect(textarea.dataset.predicted).toBe("1");

    // 3. P2-1：预测态正向 Tab 被拦截并采纳转为编辑态
    const firstTab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      textarea.dispatchEvent(firstTab);
    });
    expect(firstTab.defaultPrevented).toBe(true);
    expect(textarea.dataset.predicted).toBe("0");

    // 4. P2-1：采纳后再次正向 Tab 与 Shift+Tab 均不被拦截，允许键盘用户移出输入框
    const secondTab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    const secondShiftTab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      textarea.dispatchEvent(secondTab);
      textarea.dispatchEvent(secondShiftTab);
    });
    expect(secondTab.defaultPrevented).toBe(false);
    expect(secondShiftTab.defaultPrevented).toBe(false);

    // 5. 清空自己写
    await act(async () => {
      q("morning-predict-clear-btn", p1Card)!.click();
    });
    expect(textarea.value).toBe("");

    // 关闭重开，测试「在此基础上改」
    await act(async () => {
      q("morning-annotate-btn", p1Card)!.click();
    });
    await act(async () => {
      q("morning-annotate-btn", p1Card)!.click();
    });
    const textarea2 = q("morning-predict-textarea", p1Card) as HTMLTextAreaElement;
    expect(textarea2.dataset.predicted).toBe("1");
    await act(async () => {
      q("morning-predict-edit-btn", p1Card)!.click();
    });
    expect(textarea2.dataset.predicted).toBe("0");

    // 6. Enter 发送并塌缩成 1 行安静回执（带修改/撤回）
    instructSpy.mockResolvedValueOnce({
      decisionId: "p1-night",
      changeId: "chg-1",
      auditId: "aud-1",
      writtenTo: "项目卡-视频工坊.md",
      ownerVerbatim: "字幕位置没问题，按当前模板继续推进下一批。",
      routedAction: "proceed",
      routedSummary: "已转给「视频工坊」助手继续推进",
      receipt: { auditId: "aud-1", summary: "ok", undoable: true, createdAt: AT },
    });
    await act(async () => {
      textarea2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(instructSpy).toHaveBeenCalledTimes(1);

    const resolvedCard = q("morning-stage-item-resolved")!;
    expect(resolvedCard).toBeTruthy();
    expect(resolvedCard.textContent).toContain("字幕位置没问题，按当前模板继续推进下一批。");
    expect(q("morning-item-amend-btn", resolvedCard)).toBeTruthy();
    expect(q("morning-item-revoke-btn", resolvedCard)).toBeTruthy();

    // 7. 撤回
    instructSpy.mockResolvedValueOnce({
      decisionId: "p1-night",
      changeId: "chg-rev",
      auditId: "aud-rev",
      writtenTo: "项目卡-视频工坊.md",
      routedAction: "revoke",
      routedSummary: "已撤回批示并恢复待定",
      receipt: { auditId: "aud-rev", summary: "revoked", undoable: true, createdAt: AT },
    });
    await act(async () => {
      q("morning-item-revoke-btn", resolvedCard)!.click();
    });
    expect(instructSpy).toHaveBeenLastCalledWith(
      nodeId,
      expect.objectContaining({ decisionId: "p1-night", mode: "revoke" }),
    );

    // 8. 428 高危拦截 -> 原地确认条 -> 确认重提
    await act(async () => {
      q("morning-annotate-btn", p2Card)!.click();
    });
    const p2Textarea = q("morning-predict-textarea", p2Card) as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(p2Textarea, "同意直接正式发版上线");
    });

    instructSpy.mockRejectedValueOnce(
      Object.assign(new Error("批示包含高危或不可逆操作词「发版」"), {
        status: 428,
        code: "HIGH_RISK_CONFIRM_REQUIRED",
      }),
    );
    await act(async () => {
      q("morning-predict-submit-btn", p2Card)!.click();
    });

    const highRiskBanner = q("morning-high-risk-confirm", p2Card);
    expect(highRiskBanner).toBeTruthy();
    expect(highRiskBanner?.textContent).toContain("高危操作需二次落槌确认");

    instructSpy.mockResolvedValueOnce({
      decisionId: "p2-urgent",
      changeId: "chg-hr",
      auditId: "aud-hr",
      writtenTo: "项目卡-订单调度台.md",
      ownerVerbatim: "同意直接正式发版上线",
      routedAction: "proceed",
      routedSummary: "已放行高危批示",
      receipt: { auditId: "aud-hr", summary: "ok", undoable: true, createdAt: AT },
    });
    await act(async () => {
      q("morning-high-risk-confirm-btn", p2Card)!.click();
    });
    expect(instructSpy).toHaveBeenLastCalledWith(
      nodeId,
      expect.objectContaining({
        decisionId: "p2-urgent",
        instructionText: "同意直接正式发版上线",
        highRiskConfirmed: true,
      }),
    );

    // 9. 「先放放，过几天再说」(mode: "defer")
    const restoredP1 = host.querySelector<HTMLElement>('[data-decision-id="p1-night"]')!;
    await act(async () => {
      q("morning-annotate-btn", restoredP1)!.click();
    });
    instructSpy.mockResolvedValueOnce({
      decisionId: "p1-night",
      changeId: "chg-defer",
      auditId: "aud-defer",
      writtenTo: "runtime",
      ownerVerbatim: "先放放，过几天再说",
      routedAction: "defer",
      routedSummary: "已静默暂缓，近期不再重复提醒",
      receipt: { auditId: "aud-defer", summary: "deferred", undoable: true, createdAt: AT },
    });
    await act(async () => {
      q("morning-predict-defer-btn", restoredP1)!.click();
    });
    expect(instructSpy).toHaveBeenLastCalledWith(
      nodeId,
      expect.objectContaining({
        decisionId: "p1-night",
        mode: "defer",
      }),
    );
  });

  it("P1-02/P1-07 底部批量栏：全批示后「填入预测」禁用不重填 + 部分失败展示逐项错误并保留失败草稿 + 刷新序号漂移锁死防护", async () => {
    // 1. 全批示后「填入预测」按钮禁用且不会重填草稿
    const allResolvedReport = makeRichReport({
      decisionReceipts: {
        "p1-night": {
          decisionId: "p1-night",
          status: "decided",
          decisionText: "继续推进",
          ownerVerbatim: "继续推进",
          decidedAt: AT,
        },
        "p2-urgent": {
          decisionId: "p2-urgent",
          status: "decided",
          decisionText: "切换备用路由",
          ownerVerbatim: "切换备用路由",
          decidedAt: AT,
        },
      },
    });
    await renderView(allResolvedReport);
    const fillBtnDone = q("morning-batch-fill-btn") as HTMLButtonElement;
    const inputDone = q("morning-batch-input") as HTMLTextAreaElement;
    expect(fillBtnDone.disabled).toBe(true);
    await act(async () => {
      fillBtnDone.click();
    });
    expect(inputDone.value).toBe("");

    // 2. 批量部分失败：成功项塌缩回执，失败项展示逐项错误并保留在输入框，高危项与未匹配段同样保留
    const batchSpy = vi.spyOn(wb, "instructMorningBatch").mockResolvedValueOnce({
      reportDate: DAY,
      dispatched: [
        {
          num: 1,
          decisionId: "p1-night",
          projectName: "视频工坊",
          title: "昨晚交办的样片已出炉待亲审",
          ownerVerbatim: "按当前模板继续推进",
          ok: true,
          routedAction: "proceed",
          routedSummary: "已转给「视频工坊」助手继续推进",
        },
        {
          num: 2,
          decisionId: "p2-urgent",
          projectName: "订单调度台",
          title: "订单调度接口限流突降告警",
          ownerVerbatim: "切换备用路由",
          ok: false,
          error: "该事项已批示，如需修改请在该条点「修改」",
        },
      ],
      unmatchedSegments: ["#9 不存在"],
      highRiskPending: [
        {
          num: 2,
          decisionId: "p2-urgent",
          projectName: "订单调度台",
          title: "订单调度接口限流突降告警",
          ownerVerbatim: "不经审批上线",
          ok: false,
          highRiskRequired: true,
          highRiskReason: "批示包含高危或不可逆操作词「上线」",
        },
      ],
      summary: "已派发 1 条，1 条失败，1 条高危待确认，1 段未匹配到当日编号",
    });

    await renderView(makeRichReport());
    const batchBar = q("morning-global-batch-bar")!;
    const batchInput = q("morning-batch-input", batchBar) as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(batchInput, "#1 按当前模板继续推进；#2 切换备用路由；#9 不存在");
    });
    await act(async () => {
      q("morning-batch-submit-btn", batchBar)!.click();
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(qAll("morning-stage-item-resolved")).toHaveLength(1);
    // P2-4 R2：MorningBatchNoticePanel 错误/高危列表滚动容器具备明确 maxHeight + overflowY:"auto" 限高滚动样式
    const noticeScroll = q("morning-batch-notice-scroll", batchBar);
    expect(noticeScroll).toBeTruthy();
    expect(noticeScroll?.style.maxHeight).toBeTruthy();
    expect(noticeScroll?.style.overflowY).toBe("auto");
    const failedPanel = q("morning-batch-failed", batchBar);
    expect(failedPanel).toBeTruthy();
    expect(failedPanel?.textContent).toContain("该事项已批示");
    expect(failedPanel?.textContent).toContain("切换备用路由");
    const highRiskPanel = q("morning-batch-high-risk", batchBar);
    expect(highRiskPanel).toBeTruthy();
    expect(highRiskPanel?.textContent).toContain("不经审批上线");
    expect(q("morning-batch-unmatched", batchBar)?.textContent).toContain("#9 不存在");
    // 失败草稿、高危项与未匹配片段必须保留在输入框，成功项不重复保留
    expect(batchInput.value).toContain("#2 切换备用路由");
    expect(batchInput.value).toContain("#2 不经审批上线");
    expect(batchInput.value).toContain("#9 不存在");
    expect(batchInput.value).not.toContain("#1 按当前模板继续推进");

    // 2b. P1-02 R2：验证 MorningGlobalBatchBar 提交时透传 reportVersion
    const adaptedForBar = adaptMorningReport(makeRichReport());
    batchSpy.mockResolvedValueOnce({
      reportDate: DAY,
      dispatched: [
        {
          num: 1,
          decisionId: "p1-night",
          projectName: "视频工坊",
          title: "昨晚交办的样片已出炉待亲审",
          ownerVerbatim: "继续推进",
          ok: true,
          routedAction: "proceed",
          routedSummary: "已派发",
        },
      ],
      unmatchedSegments: [],
      highRiskPending: [],
      summary: "已派发 1 条",
    });
    await act(async () => {
      root.render(
        <MorningGlobalBatchBar
          reportNodeId={nodeId}
          reportDate={DAY}
          reportVersion={AT}
          entries={adaptedForBar.stageEntries}
          receipts={{}}
          readOnly={false}
          onBatchSettled={vi.fn()}
        />,
      );
    });
    const directBar = q("morning-global-batch-bar")!;
    const directInput = q("morning-batch-input", directBar) as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(directInput, "#1 继续推进");
    });
    await act(async () => {
      q("morning-batch-submit-btn", directBar)!.click();
    });
    expect(batchSpy).toHaveBeenLastCalledWith(
      nodeId,
      expect.objectContaining({
        reportDate: DAY,
        reportVersion: AT,
      }),
    );

    // 3. 刷新序号漂移防护：草稿冻结后列表重排/变化 → 弹出 drift 警告并锁定发送按钮，同步后解锁
    const initialReport = makeRichReport();
    await renderView(initialReport);
    const bar2 = q("morning-global-batch-bar")!;
    const input2 = q("morning-batch-input", bar2) as HTMLTextAreaElement;
    const submit2 = q("morning-batch-submit-btn", bar2) as HTMLButtonElement;
    await act(async () => {
      q("morning-batch-fill-btn", bar2)!.click();
    });
    expect(input2.value).toContain("#1 ");
    expect(submit2.disabled).toBe(false);

    // 模拟刷新后主舞台条目变化（去掉原 p1-night，只剩 p2-urgent 变成 #1）
    const refreshedReport = makeRichReport({
      companion: {
        ...initialReport.companion!,
        featuredDecisions: [initialReport.companion!.featuredDecisions[0]!],
      },
    });
    await renderView(refreshedReport, undefined, { reuseNodeId: true });

    expect(q("morning-batch-drift-warning", bar2)).toBeTruthy();
    expect((q("morning-batch-submit-btn", bar2) as HTMLButtonElement).disabled).toBe(true);
    // 点击「同步最新序号」后解除漂移锁定
    await act(async () => {
      q("morning-batch-sync-snapshot-btn", bar2)!.click();
    });
    expect(q("morning-batch-drift-warning", bar2)).toBeNull();
    expect((q("morning-batch-submit-btn", bar2) as HTMLButtonElement).disabled).toBe(false);
  });

  it("P2-2 长回执默认单行截断且可展开/收起；P2-3 P3「转给项目」与主舞台内联「看依据」；P2-7 成品原件变动微标", async () => {
    const longQuote = "这是老板写的一段非常详细的长批示意见，包含字幕位置、配音情绪以及封面配色等多项调整说明。";
    const report = makeRichReport({
      decisionReceipts: {
        "p1-night": {
          decisionId: "p1-night",
          status: "decided",
          decisionText: longQuote,
          ownerVerbatim: longQuote,
          routedAction: "proceed",
          routedSummary: "已转给「视频工坊」助手继续推进并同步更新《总览》",
          decidedAt: AT,
        },
      },
      artifactMutations: {
        "p2-urgent": {
          mutated: true,
          status: "changed",
          reason: "原件文件在生成晨报后已更新",
        },
      },
    });

    const askWithDoc = vi.fn().mockResolvedValue(undefined);
    await renderView(report, { askWithDoc });

    // P2-2：长回执默认单行截断（truncate），点「展开」切换全文（break-words）
    const resolvedBar = q("morning-stage-item-resolved")!;
    expect(resolvedBar).toBeTruthy();
    const expandBtn = q("morning-item-receipt-expand-btn", resolvedBar)!;
    expect(expandBtn).toBeTruthy();
    expect(expandBtn.textContent).toBe("展开");
    const summaryDiv = resolvedBar.querySelector(".truncate");
    expect(summaryDiv).toBeTruthy();

    await act(async () => {
      expandBtn.click();
    });
    expect(expandBtn.textContent).toBe("收起");
    expect(resolvedBar.querySelector(".truncate")).toBeNull();
    expect(resolvedBar.querySelector(".break-words")).toBeTruthy();

    // P2-7：未决条目存在 artifactMutations.mutated 时显示「原件已变动，建议复看」微标
    const stageItem = q("morning-stage-item")!;
    const mutatedBadge = q("morning-artifact-mutated-badge", stageItem);
    expect(mutatedBadge).toBeTruthy();
    expect(mutatedBadge?.textContent).toContain("原件已变动，建议复看");

    // P2-3：主舞台内联「看依据」按钮（无需打开更多菜单）直接原地展开依据框
    const evidenceBtn = q("morning-item-evidence-btn", stageItem)!;
    expect(evidenceBtn).toBeTruthy();
    expect(evidenceBtn.textContent).toContain("看依据");
    expect(q("morning-item-evidence-box", stageItem)).toBeNull();
    await act(async () => {
      evidenceBtn.click();
    });
    const evidenceBox = q("morning-item-evidence-box", stageItem);
    expect(evidenceBox).toBeTruthy();
    expect(evidenceBox?.textContent).toContain("昨夜 02:14 连续触发 3 次限流告警");

    // P2-3：P3 轻读流提供「转给项目」入口，点击可转给在线目标项目或回退 askWithDoc
    const p3TransferBtns = qAll("morning-p3-transfer-btn");
    expect(p3TransferBtns.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      p3TransferBtns[0]!.click();
    });
    expect(askWithDoc).toHaveBeenCalledTimes(1);
    expect(askWithDoc.mock.calls[0]?.[1]?.content).toContain("把分镜参数校验做成复用模板");
  });

  it("低调「···」菜单保留 OwnerCorrectionControl、在项目另聊、打开项目卡", async () => {
    const openKbDoc = vi.fn();
    await renderView(makeRichReport(), { openKbDoc });

    const p1Card = qAll("morning-stage-item")[0]!;
    expect(q("morning-item-more-menu", p1Card)).toBeNull();

    await act(async () => {
      q("morning-item-more-btn", p1Card)!.click();
    });
    const menu = q("morning-item-more-menu", p1Card)!;
    expect(menu).toBeTruthy();
    expect(menu.textContent).toContain("在项目另聊");
    expect(menu.textContent).toContain("打开项目卡");
    expect(menu.querySelector('[data-testid="owner-correction-control"], button')).toBeTruthy();
    expect(menu.textContent).toMatch(/纠偏|待重核|记错了|说错了/);

    const openCardBtn = Array.from(menu.querySelectorAll("button")).find((b) => b.textContent?.includes("打开项目卡"));
    expect(openCardBtn).toBeTruthy();
    await act(async () => {
      openCardBtn!.click();
    });
    expect(openKbDoc).toHaveBeenCalledWith("项目卡-视频工坊.md");
  });

  it("P1-08 按报告日期直接判断只读（含记忆抽屉禁止撤销）+ 缺伴生但有总览待办时不误报平稳日 + 平稳日正常渲染", async () => {
    // 1. 缺伴生（companion: null）但存在总览待办（pendingDecisions）→ 不误报平稳日，展示缺源提示与总览待办
    const fallbackOverviewReport: MorningReport = {
      date: DAY,
      relPath: `晨报/${DAY}.md`,
      companionRelPath: null,
      companion: null,
      markdownContent: `# ${DAY} 每日晨报\n\n伴生文件缺失时的正文。\n`,
      summaryLines: ["伴生文件缺失时的正文。"],
      changes: [],
      pendingDecisions: [
        {
          source: "overview_md",
          decisionId: "ov-pending-1",
          projectName: "视频工坊",
          text: "确认本周样片发布排期",
          relPath: "总览.md",
          projectCardPath: "项目卡-视频工坊.md",
          currentFileHash: "hash-ov-1",
        },
      ],
    };
    await renderView(fallbackOverviewReport);
    expect(q("morning-quiet-day-card")).toBeNull();
    expect(q("morning-companion-missing-notice")).toBeTruthy();
    expect(q("morning-companion-missing-notice")?.textContent).toContain("伴生数据缺失");
    expect(qAll("morning-stage-item")).toHaveLength(1);
    expect(q("morning-stage-item")?.textContent).toContain("确认本周样片发布排期");

    // 2. 平稳日模式（无伴生待办且无总览待办）
    const quietReport = makeRichReport({
      companion: {
        schemaVersion: 1,
        date: DAY,
        finalizedAt: AT,
        editorModel: "mock-editor",
        leadSummary: "今天没有需要立刻出面的事项，各项目平稳推进。",
        projectBriefCount: 2,
        missingSources: [],
        featuredDecisions: [],
        highlights: [
          {
            id: "q-hl-1",
            section: "achievement",
            sourceKind: "project",
            title: "夜间回归全通过",
            summary: "全部用例通过。",
            locator: { projectName: "视频工坊" },
          },
        ],
      },
    });
    await renderView(quietReport);
    expect(q("morning-quiet-day-card")).toBeTruthy();
    expect(q("morning-quiet-day-card")?.textContent).toContain("今早一切平稳");
    expect(q("morning-global-batch-bar")).toBeNull();
    expect(q("morning-reading-stream")).toBeTruthy();

    // 3. P1-08：直接加载昨日晨报（未点切换按钮！）即按报告日期进入只读模式，覆盖批示与记忆抽屉禁止撤销
    const undoSpy = vi.spyOn(wb, "undoMorningChange");
    const yesterdayReport = makeRichReport({
      date: PREV_DAY,
      relPath: `晨报/${PREV_DAY}.md`,
      companionRelPath: `晨报/${PREV_DAY}.companion.json`,
      changes: [makeMemoryChange("ch-yesterday-1")],
    });
    await renderView(yesterdayReport);
    expect(host.textContent).toContain("只读原稿");
    expect(q("morning-annotate-btn")).toBeNull();
    expect((q("morning-batch-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect((q("morning-batch-submit-btn") as HTMLButtonElement).disabled).toBe(true);

    // 打开历史晨报的记忆变动抽屉：提示只读且撤销按钮禁用，点击不调用 undoMorningChange
    await act(async () => {
      q("morning-memory-changes-pill")!.click();
    });
    const drawer = q("morning-memory-drawer", document.body)!;
    expect(drawer).toBeTruthy();
    expect(q("morning-memory-readonly-notice", drawer)).toBeTruthy();
    const undoBtn = q("morning-memory-undo-btn", drawer) as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
    expect(undoBtn.textContent).toContain("只读不可撤销");
    await act(async () => {
      undoBtn.click();
    });
    expect(undoSpy).not.toHaveBeenCalled();

    // 4. 从今日切到昨日也能显示返回最新按钮
    const getReportSpy = vi.spyOn(wb, "getMorningReport").mockResolvedValue(yesterdayReport);
    await renderView(makeRichReport());
    await act(async () => {
      q("morning-prev-day-btn")!.click();
    });
    expect(getReportSpy).toHaveBeenCalledWith(nodeId, { date: PREV_DAY });
    expect(q("morning-return-latest-date")).toBeTruthy();
  });
});
