// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InboxItem,
  InboxResponse,
  MorningCompanion,
  MorningDecisionReceipt,
  MorningReport,
} from "../src/shared/protocol";
import * as wb from "../src/renderer/store/workbenchStore";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { MorningReturnBar } from "../src/renderer/widgets/AppShell/MorningReturnBar";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { ensureTestStorage } from "./testStorage";

const NODE_MAC = "mac-main";
const NODE_WIN = "win-wsl";
const TODAY = localTodayDate();

function seedOnlineNodes() {
  const makeNode = (nodeId: string, label: string, projects: { projectId: string; name: string }[], threads: { threadId: string; projectId: string; title: string }[]) => ({
    config: { nodeId, label, baseUrl: `http://127.0.0.1:9000/${nodeId}`, token: "tok" },
    status: "online" as const,
    snapshot: {
      nodeId,
      projects: [
        { projectId: "sys-0", name: "系统目录", path: "/tmp/sys", isSystem: true, archived: false },
        ...projects.map((p) => ({ ...p, path: `/work/${p.projectId}`, isSystem: false, archived: false })),
      ],
      threads: threads.map((t) => ({
        ...t,
        entryId: "claude",
        modelId: "claude-sonnet",
        status: "idle" as const,
        archived: false,
        updatedAt: "2026-12-14T08:00:00.000Z",
        createdAt: "2026-12-14T07:00:00.000Z",
      })),
      entries: [{ id: "claude", label: "Claude", installed: true, models: [{ id: "claude-sonnet", label: "Sonnet" }], defaultModelId: "claude-sonnet" }],
      pendingApprovals: [],
      pendingGavels: [],
      terminals: [],
      bots: [],
      schedules: [],
      touchedFilesByThread: {},
    },
  });

  wb.useWorkbench.setState({
    nodes: {
      [NODE_MAC]: makeNode(
        NODE_MAC,
        "Mac 工作站",
        [
          { projectId: "proj-other", name: "无关第一项项目" },
          { projectId: "proj-chess", name: "社交棋" },
          { projectId: "proj-video", name: "视频工坊" },
        ],
        [
          { threadId: "thread-wrong-first", projectId: "proj-other", title: "无关对话" },
          { threadId: "4101237d", projectId: "proj-chess", title: "社交棋产品方向讨论" },
          { threadId: "th-video-9", projectId: "proj-video", title: "视频工坊剪辑" },
        ],
      ) as never,
      [NODE_WIN]: makeNode(
        NODE_WIN,
        "WSL 开发机",
        [
          { projectId: "proj-clipper", name: "剪藏工具" },
        ],
        [
          { threadId: "th-clipper-1", projectId: "proj-clipper", title: "长网页解析超时" },
        ],
      ) as never,
    },
    selected: undefined,
    draftChat: undefined,
    savedDraftChat: undefined,
    pendingTranscriptJump: undefined,
    pendingFilePreview: undefined,
    mainOpenSeq: 0,
    mainOpenTarget: undefined,
  });
}

function makeRichReport(overrides?: Partial<MorningReport>, companionOverrides?: Partial<MorningCompanion>): MorningReport {
  const companion: MorningCompanion = {
    schemaVersion: 1,
    date: TODAY,
    finalizedAt: `${TODAY}T08:05:00.000Z`,
    editorModel: "GPT-6.3 Astra",
    projectBriefCount: 4,
    coverageNote: "已汇总全部活跃项目简报。",
    featuredDecisions: [
      {
        decisionId: "dec-chess-dir",
        overviewDecisionId: "ov-chess-1",
        subQuestionId: "sub-dir",
        subQuestionClause: "先定核心玩法方向",
        category: "direction",
        title: "社交棋：先讨论产品方向还是直接定内测日期",
        summary: "玩家测试反馈决策链路偏长，需要先明确方向取舍。",
        recommendation: "先讨论产品方向，暂不锁定内测日期。",
        options: [
          {
            optionId: "opt-dir",
            label: "先讨论产品方向",
            decisionText: "先讨论产品方向",
            kind: "decide",
            scopeNote: "仅定方向，不触发代码推送",
            coveredSubQuestionIds: ["sub-dir"],
            remainingOverviewClause: "内测日期另行确认",
          },
          {
            optionId: "opt-beta",
            label: "直接排内测",
            decisionText: "按原计划安排内测",
            kind: "decide",
          },
        ],
        locator: {
          nodeId: NODE_MAC,
          machineLabel: "Mac 工作站",
          projectId: "proj-chess",
          projectName: "社交棋",
          projectCardPath: "项目卡-社交棋.md",
          threadId: "4101237d",
          itemId: "item-q-88",
          quoteExcerpt: "先别急着定内测日期，把行动菜单和事件边界先聊透。",
          subsequentChangesSummary: "提问后已补充 132 回合对照表，新增事件边界草案。",
          disagreementSummary: "主程倾向先压回合耗时，策划倾向先扩事件卡池。",
        },
      },
      {
        decisionId: "dec-auth-low",
        category: "authorize_once",
        title: "剪藏工具：仅允许本次切换备用抓取解析器",
        summary: "只读补抓昨日漏项，不改默认配置。",
        options: [
          {
            optionId: "opt-allow-low",
            label: "仅允许本次切换备用解析器",
            decisionText: "仅允许本次切换备用解析器",
            kind: "authorize_once",
            resolution: "confirmed",
            requiresHighRiskConfirm: false,
            scopeNote: "仅本次补抓 2 条超时链接",
          },
        ],
        locator: {
          nodeId: NODE_WIN,
          machineLabel: "WSL 开发机",
          projectId: "proj-clipper",
          projectName: "剪藏工具",
          projectCardPath: "项目卡-剪藏工具.md",
          approvalId: "app-auth-low",
        },
      },
      {
        decisionId: "dec-video-art",
        category: "accept_artifact",
        title: "视频工坊：验收新版分镜自动出片成品",
        summary: "已完成 12 组自动分镜脚本与素材绑定。",
        options: [],
        locator: {
          nodeId: NODE_MAC,
          machineLabel: "Mac 工作站",
          projectId: "proj-video",
          projectName: "视频工坊",
          projectCardPath: "项目卡-视频工坊.md",
          threadId: "th-video-9",
          artifactRelPath: "outputs/storyboard-v2.mp4",
          artifactVersion: "v2.4.0",
          artifactComparisonNote: "对比 v2.3：转场衔接修复，字幕不再裁切。",
        },
      },
    ],
    highlights: [],
    missingSources: [],
    ...companionOverrides,
  };

  return {
    date: TODAY,
    relPath: `晨报/${TODAY}.md`,
    companionRelPath: `晨报/${TODAY}.companion.json`,
    markdownContent: "## 公司重要变化\n- 社交棋：玩家测试反馈核心决策链路偏长\n## 值得看的成果\n- 视频工坊：完成 12 组自动分镜脚本",
    companion,
    decisionReceipts: {},
    summaryLines: ["## 公司重要变化", "- 社交棋：玩家测试反馈核心决策链路偏长", "## 值得看的成果", "- 视频工坊：完成 12 组自动分镜脚本"],
    changes: [],
    pendingDecisions: [],
    ...overrides,
  };
}

async function setTextarea(input: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("phase1 Batches 3 & 4 frontend jumps, low-cost decisions, provenance guards & todo sync", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    resetSharedInboxCacheForTest();
    useMorningSessionStore.setState({
      sessionsByReportKey: {},
      receiptOverridesByReportKey: {},
      activeMemoryTab: "morning",
      returnContext: null,
      returnToMorningSeq: 0,
    });
    seedOnlineNodes();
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

  it("1) supports inline predict decision (zero secondary confirm), 1-line receipt, amend/revoke, and stale-window readback", async () => {
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：点击旧版 ABCD 选项胶囊（morning-companion-option-pill）走 decideMorningItem 展示 morning-decision-receipt
    // 新预期：点击「批一句」用行内预测输入框直接确认发送走 instructMorningItem，塌缩为 1 行回执（支持修改/撤回与服务端回执覆盖），零二次确认弹窗
    const firstReceipt: MorningDecisionReceipt = {
      decisionId: "dec-chess-dir",
      status: "decided",
      optionId: "opt-dir",
      decisionText: "先讨论产品方向",
      ownerVerbatim: "先讨论产品方向",
      routedSummary: "已转给「社交棋」助手继续推进并同步更新《总览》",
      projectName: "社交棋",
      decidedAt: `${TODAY}T08:10:00.000Z`,
      sourceThreadId: "4101237d",
      writtenTo: "项目卡-社交棋.md",
      threadDelivery: {
        attempted: true,
        delivered: true,
        deliveryKind: "question_answer",
        nodeId: NODE_MAC,
        threadId: "4101237d",
      },
    };
    const amendedReceipt: MorningDecisionReceipt = {
      ...firstReceipt,
      optionId: "opt-beta",
      decisionText: "按原计划安排内测",
      ownerVerbatim: "按原计划安排内测",
      routedSummary: "已更新批示并转给「社交棋」助手",
      amendedAt: `${TODAY}T08:11:00.000Z`,
    };
    const revokedReceipt: MorningDecisionReceipt = {
      ...amendedReceipt,
      status: "revoked",
      decisionText: "撤回决定",
      revokedAt: `${TODAY}T08:12:00.000Z`,
    };

    const instructSpy = vi
      .spyOn(wb, "instructMorningItem")
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-1",
        auditId: "aud-1",
        routedAction: "proceed",
        routedSummary: firstReceipt.routedSummary!,
        ownerVerbatim: "先讨论产品方向",
        receipt: { auditId: "aud-1", ok: true } as never,
        decisionReceipt: firstReceipt,
      })
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-2",
        auditId: "aud-2",
        routedAction: "proceed",
        routedSummary: amendedReceipt.routedSummary!,
        ownerVerbatim: "按原计划安排内测",
        receipt: { auditId: "aud-2", ok: true } as never,
        decisionReceipt: amendedReceipt,
      })
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-3",
        auditId: "aud-3",
        routedAction: "revoke",
        routedSummary: "已撤回批示并恢复待定",
        ownerVerbatim: "",
        receipt: { auditId: "aud-3", ok: true } as never,
        decisionReceipt: revokedReceipt,
      });

    const inboxSyncSpy = vi.fn();
    window.addEventListener("syn:inbox-sync", inboxSyncSpy);

    const report = makeRichReport();
    await act(async () => {
      root.render(h(MorningBriefingView, { nodeId: NODE_MAC, report, reload: vi.fn() }));
    });

    const chessCard = document.querySelector<HTMLElement>('[data-testid="morning-stage-item"][data-decision-id="dec-chess-dir"]')!;
    expect(chessCard).toBeTruthy();

    // Open inline predict annotator -> predicted text prefilled -> submit immediately without any confirm modal
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    const textarea = chessCard.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    expect(textarea.value).toContain("先讨论产品方向");
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click());

    expect(instructSpy).toHaveBeenCalledTimes(1);
    expect(instructSpy).toHaveBeenCalledWith(
      NODE_MAC,
      expect.objectContaining({
        source: "companion",
        reportDate: TODAY,
        decisionId: "dec-chess-dir",
        mode: "instruct",
        instructionText: "先讨论产品方向",
      }),
    );
    expect(inboxSyncSpy).toHaveBeenCalled();

    // Collapsed 1-line receipt bar shown in place with amend/revoke controls
    const receiptBar = document.querySelector<HTMLElement>('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-chess-dir"]')!;
    expect(receiptBar.textContent).toContain("「先讨论产品方向」");
    expect(receiptBar.textContent).toContain("社交棋");

    // Amend
    await act(async () => receiptBar.querySelector<HTMLButtonElement>('[data-testid="morning-item-amend-btn"]')!.click());
    const amendArea = document.querySelector<HTMLTextAreaElement>('[data-decision-id="dec-chess-dir"] [data-testid="morning-predict-textarea"]')!;
    await setTextarea(amendArea, "按原计划安排内测");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-decision-id="dec-chess-dir"] [data-testid="morning-predict-submit-btn"]')!.click());
    expect(instructSpy).toHaveBeenNthCalledWith(
      2,
      NODE_MAC,
      expect.objectContaining({ decisionId: "dec-chess-dir", mode: "amend", instructionText: "按原计划安排内测" }),
    );
    expect(document.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-chess-dir"]')?.textContent).toContain("「按原计划安排内测」");

    // Revoke -> clears resolved receipt bar and returns active stage item
    await act(async () => document.querySelector<HTMLButtonElement>('[data-decision-id="dec-chess-dir"] [data-testid="morning-item-revoke-btn"]')!.click());
    expect(instructSpy).toHaveBeenNthCalledWith(
      3,
      NODE_MAC,
      expect.objectContaining({ decisionId: "dec-chess-dir", mode: "revoke" }),
    );
    expect(document.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-chess-dir"]')).toBeNull();
    expect(document.querySelector('[data-testid="morning-stage-item"][data-decision-id="dec-chess-dir"]')).toBeTruthy();

    // Stale-window readback: server already-decided receipt renders cleanly in 1-line bar
    const staleReceipt: MorningDecisionReceipt = {
      ...firstReceipt,
      decisionText: "在待办已先行拍板",
      ownerVerbatim: "在待办已先行拍板",
      routedSummary: "已在待办处理并同步结果",
      changeId: "chg-stale",
      sourceThreadId: "4101237d",
      threadDelivery: { attempted: false, delivered: false, skippedReason: "not_waiting" },
    };
    instructSpy.mockResolvedValueOnce({
      writtenTo: "项目卡-社交棋.md",
      decisionId: "dec-chess-dir",
      changeId: "chg-stale",
      auditId: "aud-stale",
      alreadyDecided: true,
      routedAction: "proceed",
      routedSummary: staleReceipt.routedSummary!,
      ownerVerbatim: "在待办已先行拍板",
      receipt: { auditId: "aud-stale", ok: true } as never,
      decisionReceipt: staleReceipt,
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-decision-id="dec-chess-dir"] [data-testid="morning-annotate-btn"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-decision-id="dec-chess-dir"] [data-testid="morning-predict-submit-btn"]')!.click());
    expect(document.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-chess-dir"]')?.textContent).toContain("「在待办已先行拍板」");

    window.removeEventListener("syn:inbox-sync", inboxSyncSpy);
  });

  it("2) handles 1-click low-risk authorize_once and high-risk inline confirm on 428 before highRiskConfirmed=true", async () => {
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构 & P0-01 428 落槌门禁]
    // 旧预期：点选项胶囊触发 409 后展示确认条
    // 新预期：行内批示低危授权直通 instructMorningItem；高危授权遇 428 HIGH_RISK_CONFIRM_REQUIRED 展示 morning-high-risk-confirm 二次确认条，确认后带 highRiskConfirmed=true 重提
    const instructSpy = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      writtenTo: "最近动态",
      decisionId: "dec-auth-low",
      changeId: "chg-auth",
      auditId: "aud-auth",
      routedAction: "authorize_once",
      routedSummary: "已批准本次授权",
      ownerVerbatim: "仅允许本次切换备用解析器",
      receipt: { auditId: "aud-auth", ok: true } as never,
    });

    const highRiskReport = makeRichReport({}, {
      featuredDecisions: [
        makeRichReport().companion!.featuredDecisions[1],
        {
          decisionId: "dec-auth-high",
          category: "authorize_once",
          title: "付费语音合成：是否允许本次调用扣费生成",
          summary: "本次预计消耗 $1.20 额度。",
          options: [
            {
              optionId: "opt-pay-once",
              label: "允许执行扣费合成",
              decisionText: "仅允许本次调用语音合成并扣费",
              kind: "authorize_once",
              resolution: "confirmed",
              requiresHighRiskConfirm: true,
              scopeNote: "单次上限 $1.20",
            },
          ],
          locator: {
            nodeId: NODE_MAC,
            projectId: "proj-video",
            projectName: "视频工坊",
            approvalId: "app-auth-high",
          },
        },
      ],
    });

    await act(async () => {
      root.render(h(MorningBriefingView, { nodeId: NODE_MAC, report: highRiskReport, reload: vi.fn() }));
    });

    // Low-risk authorize_once submits cleanly in 1 confirm without high-risk warning bar
    const lowCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-low"]')!;
    await act(async () => lowCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    await act(async () => lowCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click());
    expect(instructSpy).toHaveBeenCalledTimes(1);
    expect(instructSpy).toHaveBeenLastCalledWith(
      NODE_MAC,
      expect.objectContaining({ decisionId: "dec-auth-low", mode: "instruct", instructionText: "仅允许本次切换备用解析器" }),
    );

    // High-risk first submit hits backend 428 HIGH_RISK_CONFIRM_REQUIRED -> opens inline confirm -> confirm click retries with highRiskConfirmed=true
    instructSpy.mockRejectedValueOnce(
      Object.assign(new Error("该条目涉及费用、权限或高风险操作，需明确确认风险后再提交"), {
        status: 428,
        code: "HIGH_RISK_CONFIRM_REQUIRED",
      }),
    );
    const highCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-high"]')!;
    await act(async () => highCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    await act(async () => highCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click());
    expect(instructSpy).toHaveBeenCalledTimes(2);
    expect(highCard.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeTruthy();

    await act(async () => highCard.querySelector<HTMLButtonElement>('[data-testid="morning-high-risk-confirm-btn"]')!.click());
    expect(instructSpy).toHaveBeenCalledTimes(3);
    expect(instructSpy).toHaveBeenLastCalledWith(
      NODE_MAC,
      expect.objectContaining({
        decisionId: "dec-auth-high",
        mode: "instruct",
        instructionText: "仅允许本次调用语音合成并扣费",
        highRiskConfirmed: true,
      }),
    );
  });

  it("3) performs 1-click jumps for 去原对话, 在项目另聊 (0 auto-sends!), and 查看成品原件 with MorningReturnBar verdict", async () => {
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：通过旧 testid morning-jump-original-question / morning-jump-project-draft / morning-jump-inspect-artifact 跳转
    // 新预期：「去原对话」直达原线程、「··· → 在项目另聊」零自动发送开草稿、「查看成品原件」触发预览并联动 MorningReturnBar 验收
    const openThreadSpy = vi.fn();
    const createThreadSpy = vi.spyOn(wb, "createThread");
    const sendMessageSpy = vi.spyOn(wb, "sendMessage");
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      writtenTo: "项目卡-视频工坊.md",
      decisionId: "dec-video-art",
      changeId: "chg-art",
      auditId: "aud-art",
      receipt: { auditId: "aud-art", ok: true } as never,
    });

    const report = makeRichReport();
    await act(async () => {
      root.render(
        h("div", null,
          h(MorningReturnBar, { view: "chat", onReturnToMorning: vi.fn() }),
          h(MorningBriefingView, { nodeId: NODE_MAC, report, reload: vi.fn(), openThread: openThreadSpy }),
        ),
      );
    });

    // A) 去原对话 -> opens exact (nodeId, threadId) + pendingTranscriptJump + MorningReturnBar with subsequentChangesSummary
    const chessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    const jumpOriginalBtn = [...chessCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "去原对话",
    )!;
    expect(jumpOriginalBtn).toBeTruthy();
    await act(async () => jumpOriginalBtn.click());
    expect(openThreadSpy).toHaveBeenCalledWith(NODE_MAC, "4101237d");
    expect(wb.useWorkbench.getState().pendingTranscriptJump).toEqual(
      expect.objectContaining({ nodeId: NODE_MAC, threadId: "4101237d", itemId: "item-q-88" }),
    );
    expect(document.querySelector('[data-testid="morning-return-bar"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-subsequent-changes-note"]')?.textContent).toContain("132 回合对照表");

    // B) ··· -> 在项目另聊 -> opens fresh draftChat in exact projectId with prefilled context, ZERO auto-send
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-item-more-btn"]')!.click());
    const discussBtn = [...chessCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-item-more-menu"] button')].find(
      (b) => b.textContent?.includes("在项目另聊"),
    )!;
    expect(discussBtn).toBeTruthy();
    await act(async () => discussBtn.click());
    const draft = wb.useWorkbench.getState().draftChat;
    expect(draft?.nodeId).toBe(NODE_MAC);
    expect(draft?.projectId).toBe("proj-chess");
    expect(draft?.text).toContain("社交棋");
    expect(draft?.text).toContain("先别急着定内测日期");
    expect(draft?.text).toContain("主程倾向先压回合耗时");
    expect(draft?.text).toContain("threadId=4101237d (itemId=item-q-88)");
    expect(wb.useWorkbench.getState().mainOpenTarget).toBe("draft");
    expect(createThreadSpy).not.toHaveBeenCalled();
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // C) 查看成品原件 -> triggers pendingFilePreview + renders artifact metadata in evidence & MorningReturnBar accept verdict works
    const videoCard = document.querySelector<HTMLElement>('[data-decision-id="dec-video-art"]')!;
    await act(async () => videoCard.querySelector<HTMLButtonElement>('[data-testid="morning-item-evidence-btn"]')!.click());
    expect(videoCard.querySelector('[data-testid="morning-item-evidence-box"]')?.textContent).toContain("v2.4.0");
    const inspectBtn = [...videoCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("查看成品原件"),
    )!;
    expect(inspectBtn).toBeTruthy();
    await act(async () => inspectBtn.click());
    expect(wb.useWorkbench.getState().pendingFilePreview).toEqual(
      expect.objectContaining({
        nodeId: NODE_MAC,
        projectId: "proj-video",
        relPath: "outputs/storyboard-v2.mp4",
        threadId: "th-video-9",
      }),
    );
    expect(document.querySelector('[data-testid="morning-return-artifact-version"]')?.textContent).toContain("v2.4.0");
    expect(document.querySelector('[data-testid="morning-return-artifact-comparison"]')?.textContent).toContain("对比 v2.3");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="morning-return-accept-btn"]')!.click());
    expect(decideSpy).toHaveBeenCalledWith(
      NODE_MAC,
      expect.objectContaining({
        decisionId: "dec-video-art",
        kind: "accept_artifact",
        artifactRelPath: "outputs/storyboard-v2.mp4",
        artifactVersion: "v2.4.0",
      }),
    );
  });

  it("4) enforces Uncertain Provenance Guard (never guesses projects[0] or threads[0])", async () => {
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：点击缺失 threadId 的跳转按钮后展示 morning-uncertain-evidence-box
    // 新预期：缺失 threadId 时直接隐藏「去原对话」入口（绝不猜 threads[0]）；点击「··· → 在项目另聊」时对未知项目拒绝猜 projects[0]，不创建草稿且不切换会话
    const openThreadSpy = vi.fn();
    const startNewChatSpy = vi.spyOn(wb, "startNewChat");
    const selectThreadSpy = vi.spyOn(wb, "selectThread");

    const uncertainReport = makeRichReport({}, {
      featuredDecisions: [
        {
          decisionId: "dec-uncertain-1",
          category: "answer_question",
          title: "未知项目：需确认具体出处后再答复",
          summary: "日志仅有模糊片段，未匹配到确切项目与会话。",
          options: [],
          locator: {
            nodeId: NODE_MAC,
            projectName: "不存在的项目",
            projectCardPath: "项目卡-待核对.md",
            quoteExcerpt: "先别推上线，等明天确认。",
            uncertainEvidence: ["仅有凌晨 02:10 的剪贴板片段，缺少 threadId", "项目名与当前在线项目列表不匹配"],
          },
        },
      ],
    });

    await act(async () => {
      root.render(h(MorningBriefingView, { nodeId: NODE_MAC, report: uncertainReport, reload: vi.fn(), openThread: openThreadSpy }));
    });

    const card = document.querySelector<HTMLElement>('[data-decision-id="dec-uncertain-1"]')!;
    const jumpOriginalBtn = [...card.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "去原对话",
    );
    expect(jumpOriginalBtn).toBeUndefined();
    expect(openThreadSpy).not.toHaveBeenCalled();
    expect(selectThreadSpy).not.toHaveBeenCalled();

    await act(async () => card.querySelector<HTMLButtonElement>('[data-testid="morning-item-more-btn"]')!.click());
    const discussBtn = [...card.querySelectorAll<HTMLButtonElement>('[data-testid="morning-item-more-menu"] button')].find(
      (b) => b.textContent?.includes("在项目另聊"),
    )!;
    await act(async () => discussBtn.click());
    expect(startNewChatSpy).not.toHaveBeenCalled();
    expect(wb.useWorkbench.getState().draftChat).toBeUndefined();
  });

  it("5) preserves scrollTop=420 and unsent draft across jump to Chat and return via MorningReturnBar", async () => {
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：保存 morning-overview-left 滚动位、卡片 ring-2 选中态及 morning-decision-custom-input 草稿
    // 新预期：保存一页纸主滚动区 scrollTop=420 及行内预测输入框（morning-predict-textarea）未发送草稿，从 Chat 返回晨报后完整恢复
    const report = makeRichReport();
    function TestShell() {
      const [activeView, setActiveView] = useState<"memory" | "chat">("memory");
      return h(
        "div",
        null,
        h(MorningReturnBar, { view: activeView, onReturnToMorning: () => setActiveView("memory") }),
        activeView === "memory"
          ? h(MorningBriefingView, {
              nodeId: NODE_MAC,
              report,
              reload: vi.fn(),
              openThread: () => setActiveView("chat"),
            })
          : h("div", { "data-testid": "mock-chat-view" }, "Chat View"),
      );
    }

    await act(async () => {
      root.render(h(TestShell));
    });

    const scroller = document.querySelector<HTMLDivElement>('[data-testid="morning-briefing-view"] > div.overflow-y-auto')!;
    await act(async () => {
      scroller.scrollTop = 420;
      scroller.dispatchEvent(new Event("scroll"));
    });

    const authCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-low"]')!;
    await act(async () => authCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    const predictInput = authCard.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    await setTextarea(predictInput, "暂缓发版等晚间核对");
    expect(predictInput.value).toBe("暂缓发版等晚间核对");

    // Jump to original thread -> switches to Chat (unmounting MorningBriefingView!)
    const chessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    const jumpOriginalBtn = [...chessCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "去原对话",
    )!;
    await act(async () => jumpOriginalBtn.click());
    expect(document.querySelector('[data-testid="mock-chat-view"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-briefing-view"]')).toBeNull();

    // Click ← 返回晨报 -> remounts MorningBriefingView and restores scrollTop=420 and unsent draft
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="morning-return-btn"]')!.click());
    expect(document.querySelector('[data-testid="morning-briefing-view"]')).toBeTruthy();

    const restoredScroller = document.querySelector<HTMLDivElement>('[data-testid="morning-briefing-view"] > div.overflow-y-auto')!;
    expect(restoredScroller.scrollTop).toBe(420);

    const restoredAuthCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-low"]')!;
    await act(async () => restoredAuthCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    const restoredAuthInput = restoredAuthCard.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    expect(restoredAuthInput.value).toBe("暂缓发版等晚间核对");
  });

  it("6) Station 3 Todo 查看知识库 jumps to openKbDoc(nodeId, '总览.md') instead of looping on todo", async () => {
    const openKbDoc = vi.fn();
    const openView = vi.fn();
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      writtenTo: "总览.md",
      decisionId: "ov-item-1",
      changeId: "chg-ov-1",
      auditId: "aud-ov-1",
      alreadyDecided: true,
      receipt: { auditId: "aud-ov-1", ok: true } as never,
    });

    const overviewItem: InboxItem = {
      id: "overview-decision:ov-item-1",
      group: "decisions",
      sourceKind: "overview_decision",
      sourceLabel: "总览待定",
      severity: "warn",
      title: "社交棋：确认产品方向",
      summary: "待确认方向",
      nodeId: NODE_MAC,
      timestamp: "2026-12-14T08:00:00.000Z",
      payload: {
        kind: "overview_decision",
        ledgerItem: {
          itemId: "ov-item-1",
          number: 1,
          title: "社交棋：确认产品方向",
          detail: "先讨论产品方向还是直接定内测日期",
          projectName: "社交棋",
          projectId: "proj-chess",
          nodeId: NODE_MAC,
          category: "awaiting_user",
          decisionStatus: "discussing",
          deliveryStatus: "not_started",
          overviewStatus: "unhandled",
          originAuthor: "user",
          authorEvidence: { verified: true, note: "verified" },
          sources: [{ threadId: "4101237d", role: "overview_md", author: "user", quote: "test", coverageStatus: "full" }],
          deliveryEvidence: { artifacts: [], rejectionNotes: [] },
          createdAt: "2026-12-14T07:00:00.000Z",
          updatedAt: "2026-12-14T08:00:00.000Z",
        },
      },
    } as InboxItem;

    const inbox: InboxResponse = {
      revision: "rev-1",
      generatedAt: "2026-12-14T08:00:00.000Z",
      nodeId: NODE_MAC,
      items: [overviewItem],
      counts: { total: 1, blocked: 0, decisions: 1, reminders: 0, critical: 0, warn: 1, info: 0 },
      sourceErrors: [],
    };

    await act(async () => {
      root.render(
        h(TodoInboxView, {
          nodeId: NODE_MAC,
          inbox,
          openKbDoc,
          openView,
        }),
      );
    });

    const kbBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("查看知识库"),
    )!;
    expect(kbBtn).toBeTruthy();
    await act(async () => kbBtn.click());
    expect(openKbDoc).toHaveBeenCalledWith(NODE_MAC, "总览.md");
    expect(openView).not.toHaveBeenCalledWith("todo");

    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "先讨论产品方向");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="todo-decision-submit-btn"]')!.click());
    expect(decideSpy).toHaveBeenCalledWith(
      NODE_MAC,
      expect.objectContaining({ source: "overview_md", decisionId: "ov-item-1", projectName: "社交棋", decision: "先讨论产品方向" }),
    );
    expect(document.querySelector('[data-testid="todo-undo-toast"]')?.textContent).toContain("该事项已在晨报处理，已同步结果");
  });
});
