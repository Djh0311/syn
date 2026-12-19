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
import { MorningReturnBar } from "../src/renderer/widgets/AppShell/MorningReturnBar";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import { ensureTestStorage } from "./testStorage";

const NODE_MAC = "mac-main";
const NODE_WIN = "win-wsl";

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
    date: "2026-12-14",
    finalizedAt: "2026-12-14T08:05:00.000Z",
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
    date: "2026-12-14",
    relPath: "晨报/2026-12-14.md",
    companionRelPath: "晨报/2026-12-14.companion.json",
    markdownContent: "## 公司重要变化\n- 社交棋：玩家测试反馈核心决策链路偏长\n## 值得看的成果\n- 视频工坊：完成 12 组自动分镜脚本",
    companion,
    decisionReceipts: {},
    summaryLines: ["## 公司重要变化", "- 社交棋：玩家测试反馈核心决策链路偏长", "## 值得看的成果", "- 视频工坊：完成 12 组自动分镜脚本"],
    changes: [],
    pendingDecisions: [],
    ...overrides,
  };
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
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

  it("1) supports 1-click direct decision (zero secondary confirm), processed receipt, amend/revoke, and stale-window readback", async () => {
    const firstReceipt: MorningDecisionReceipt = {
      decisionId: "dec-chess-dir",
      status: "decided",
      optionId: "opt-dir",
      decisionText: "先讨论产品方向",
      projectName: "社交棋",
      decidedAt: "2026-12-14T08:10:00.000Z",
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
      amendedAt: "2026-12-14T08:11:00.000Z",
    };
    const revokedReceipt: MorningDecisionReceipt = {
      ...amendedReceipt,
      status: "revoked",
      decisionText: "撤回决定",
      revokedAt: "2026-12-14T08:12:00.000Z",
    };

    const decideSpy = vi
      .spyOn(wb, "decideMorningItem")
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-1",
        auditId: "aud-1",
        receipt: { auditId: "aud-1", ok: true } as never,
        decisionReceipt: firstReceipt,
      })
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-2",
        auditId: "aud-2",
        receipt: { auditId: "aud-2", ok: true } as never,
        decisionReceipt: amendedReceipt,
      })
      .mockResolvedValueOnce({
        writtenTo: "项目卡-社交棋.md",
        decisionId: "dec-chess-dir",
        changeId: "chg-3",
        auditId: "aud-3",
        receipt: { auditId: "aud-3", ok: true } as never,
        decisionReceipt: revokedReceipt,
      });

    const inboxSyncSpy = vi.fn();
    window.addEventListener("syn:inbox-sync", inboxSyncSpy);

    const report = makeRichReport();
    await act(async () => {
      root.render(h(MorningBriefingView, { nodeId: NODE_MAC, report, reload: vi.fn() }));
    });

    const chessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    expect(chessCard).toBeTruthy();

    // 1-click concrete option pill -> submits immediately without any confirm modal
    const pill = [...chessCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-companion-option-pill"]')].find(
      (b) => b.textContent?.includes("先讨论产品方向"),
    )!;
    await act(async () => pill.click());

    expect(decideSpy).toHaveBeenCalledTimes(1);
    expect(decideSpy).toHaveBeenCalledWith(
      NODE_MAC,
      expect.objectContaining({
        source: "companion",
        reportDate: "2026-12-14",
        decisionId: "dec-chess-dir",
        overviewDecisionId: "ov-chess-1",
        subQuestionId: "sub-dir",
        optionId: "opt-dir",
        kind: "decide",
        decision: "先讨论产品方向",
        userVerbatim: "先讨论产品方向",
        targetNodeId: NODE_MAC,
        targetThreadId: "4101237d",
        targetItemId: "item-q-88",
      }),
    );
    expect(inboxSyncSpy).toHaveBeenCalled();

    // Receipt shown in place, Markdown sections untouched, amend/revoke exposed
    const receiptBox = chessCard.querySelector('[data-testid="morning-decision-receipt"]')!;
    expect(receiptBox.textContent).toContain("已处理：先讨论产品方向");
    expect(receiptBox.textContent).toContain("项目卡-社交棋.md");
    expect(receiptBox.textContent).toContain("已送达原等待会话继续执行");
    const markdownSections = document.querySelector<HTMLElement>('[data-testid="morning-markdown-sections"]')!;
    const markdownToggle = markdownSections.querySelector<HTMLButtonElement>('[data-testid="morning-markdown-toggle"]')!;
    expect(markdownToggle.getAttribute("aria-expanded")).toBe("false");
    expect(markdownSections.querySelector('[data-testid="morning-markdown-section-card"]')).toBeNull();
    await act(async () => markdownToggle.click());
    expect(markdownSections.querySelector('[data-testid="morning-markdown-toggle"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(markdownSections.textContent).toContain("公司重要变化");

    // Amend
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-decision-amend-btn"]')!.click());
    const betaPill = [...chessCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-companion-option-pill"]')].find(
      (b) => b.textContent?.includes("直接排内测"),
    )!;
    await act(async () => betaPill.click());
    expect(decideSpy).toHaveBeenNthCalledWith(2, NODE_MAC, expect.objectContaining({ kind: "amend", optionId: "opt-beta" }));
    expect(chessCard.querySelector('[data-testid="morning-decision-receipt"]')?.textContent).toContain("已处理：按原计划安排内测");

    // Revoke -> clears active receipt and brings options back with revoked tag
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-decision-revoke-btn"]')!.click());
    expect(decideSpy).toHaveBeenNthCalledWith(3, NODE_MAC, expect.objectContaining({ kind: "revoke", decision: "撤回决定" }));
    expect(chessCard.querySelector('[data-testid="morning-decision-receipt"]')).toBeNull();
    expect(chessCard.querySelector('[data-testid="morning-decision-revoked-tag"]')?.textContent).toContain("已撤回");

    // Stale-window readback: alreadyDecided=true renders returned decisionReceipt cleanly
    const staleReceipt: MorningDecisionReceipt = {
      ...firstReceipt,
      decisionText: "在待办已先行拍板",
      changeId: "chg-stale",
      sourceThreadId: "4101237d",
      threadDelivery: { attempted: false, delivered: false, skippedReason: "not_waiting" },
    };
    decideSpy.mockResolvedValueOnce({
      writtenTo: "项目卡-社交棋.md",
      decisionId: "dec-chess-dir",
      changeId: "chg-stale",
      auditId: "aud-stale",
      alreadyDecided: true,
      receipt: { auditId: "aud-stale", ok: true } as never,
      decisionReceipt: staleReceipt,
    });
    const retryPill = [...chessCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-companion-option-pill"]')].find(
      (b) => b.textContent?.includes("先讨论产品方向"),
    )!;
    await act(async () => retryPill.click());
    expect(chessCard.querySelector('[data-testid="morning-decision-receipt"]')?.textContent).toContain("已处理：在待办已先行拍板");
    expect(chessCard.querySelector('[data-testid="morning-decision-delivery-note"]')?.textContent).toContain("原对话未在等待回答");
    expect(staleReceipt.sourceThreadId).toBe("4101237d");
    const deliveryRetry = chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-decision-delivery-retry-btn"]')!;
    expect(deliveryRetry).toBeTruthy();
    decideSpy.mockResolvedValueOnce({
      writtenTo: "项目卡-社交棋.md",
      decisionId: "dec-chess-dir",
      changeId: "chg-stale",
      auditId: "aud-delivery-retry",
      receipt: { auditId: "aud-delivery-retry", ok: true } as never,
      decisionReceipt: {
        ...staleReceipt,
        threadDelivery: { attempted: true, delivered: true, deliveryKind: "question_answer", nodeId: NODE_MAC, threadId: "4101237d" },
      },
    });
    await act(async () => deliveryRetry.click());
    expect(decideSpy).toHaveBeenNthCalledWith(5, NODE_MAC, expect.objectContaining({
      kind: "decide",
      retryDeliveryOf: "chg-stale",
      decision: "在待办已先行拍板",
    }));
    expect(chessCard.querySelector('[data-testid="morning-decision-delivery-retry-btn"]')).toBeNull();

    window.removeEventListener("syn:inbox-sync", inboxSyncSpy);
  });

  it("2) handles 1-click low-risk authorize_once and high-risk inline confirm before highRiskConfirmed=true", async () => {
    const decideSpy = vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      writtenTo: "最近动态",
      decisionId: "dec-auth",
      changeId: "chg-auth",
      auditId: "aud-auth",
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

    // Low-risk explicit authorize_once submits in 1 click + fallback 拒绝 button exists
    const lowCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-low"]')!;
    const lowPills = lowCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-companion-option-pill"]');
    expect([...lowPills].some((b) => b.textContent?.trim() === "拒绝")).toBe(true);
    await act(async () => lowPills[0].click());
    expect(decideSpy).toHaveBeenCalledTimes(1);
    expect(decideSpy).toHaveBeenLastCalledWith(NODE_MAC, expect.objectContaining({ decisionId: "dec-auth-low", kind: "authorize_once" }));

    // High-risk first click hits backend 409 HIGH_RISK_CONFIRM_REQUIRED -> opens inline confirm -> confirm click submits highRiskConfirmed=true
    decideSpy.mockRejectedValueOnce(
      Object.assign(new Error("该单次授权涉及费用或高风险操作，需先明确确认风险后再提交"), {
        status: 409,
        code: "HIGH_RISK_CONFIRM_REQUIRED",
      }),
    );
    const highCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-high"]')!;
    const highAllowBtn = [...highCard.querySelectorAll<HTMLButtonElement>('[data-testid="morning-companion-option-pill"]')].find(
      (b) => b.textContent?.includes("仅允许本次"),
    )!;
    expect(highAllowBtn).toBeTruthy();
    await act(async () => highAllowBtn.click());
    expect(decideSpy).toHaveBeenCalledTimes(2);
    expect(decideSpy).toHaveBeenLastCalledWith(
      NODE_MAC,
      expect.objectContaining({ decisionId: "dec-auth-high", kind: "authorize_once", requiresHighRiskConfirm: true }),
    );
    expect(highCard.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeTruthy();

    await act(async () => highCard.querySelector<HTMLButtonElement>('[data-testid="morning-high-risk-confirm-btn"]')!.click());
    expect(decideSpy).toHaveBeenCalledTimes(3);
    expect(decideSpy).toHaveBeenLastCalledWith(
      NODE_MAC,
      expect.objectContaining({
        decisionId: "dec-auth-high",
        kind: "authorize_once",
        requiresHighRiskConfirm: true,
        highRiskConfirmed: true,
      }),
    );
  });

  it("3) performs 1-click jumps for 回答原问题, 在本项目另聊 (0 auto-sends!), and 验收成品 with MorningReturnBar verdict", async () => {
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

    // A) 回答原问题 -> opens exact (nodeId, threadId) + pendingTranscriptJump + MorningReturnBar with subsequentChangesSummary
    const chessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-jump-original-question"]')!.click());
    expect(openThreadSpy).toHaveBeenCalledWith(NODE_MAC, "4101237d");
    expect(wb.useWorkbench.getState().pendingTranscriptJump).toEqual(
      expect.objectContaining({ nodeId: NODE_MAC, threadId: "4101237d", itemId: "item-q-88" }),
    );
    expect(document.querySelector('[data-testid="morning-return-bar"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-subsequent-changes-note"]')?.textContent).toContain("132 回合对照表");

    // B) 在本项目另聊 -> opens fresh draftChat in exact projectId with prefilled context, ZERO auto-send
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-jump-project-draft"]')!.click());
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

    // C) 验收成品 -> triggers pendingFilePreview + renders artifact metadata + MorningReturnBar accept verdict works
    const videoCard = document.querySelector<HTMLElement>('[data-decision-id="dec-video-art"]')!;
    expect(videoCard.querySelector('[data-testid="morning-artifact-version-badge"]')?.textContent).toContain("v2.4.0");
    expect(videoCard.textContent).toContain("对比 v2.3");
    await act(async () => videoCard.querySelector<HTMLButtonElement>('[data-testid="morning-jump-inspect-artifact"]')!.click());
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
    await act(async () => card.querySelector<HTMLButtonElement>('[data-testid="morning-jump-original-question"]')!.click());
    expect(openThreadSpy).not.toHaveBeenCalled();
    expect(selectThreadSpy).not.toHaveBeenCalled();
    expect(card.querySelector('[data-testid="morning-uncertain-evidence-box"]')?.textContent).toContain("仅有凌晨 02:10 的剪贴板片段");

    await act(async () => card.querySelector<HTMLButtonElement>('[data-testid="morning-jump-project-draft"]')!.click());
    expect(startNewChatSpy).not.toHaveBeenCalled();
    expect(wb.useWorkbench.getState().draftChat).toBeUndefined();
    expect(card.querySelector('[data-testid="morning-uncertain-evidence-box"]')).toBeTruthy();
  });

  it("5) preserves scrollTop=420, selected context, and unsent draft across jump to Chat and return via MorningReturnBar", async () => {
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

    // Simulate user scrolling left pane to 420, selecting dec-chess-dir card, and typing unsent draft on dec-auth-low
    const leftPane = document.querySelector<HTMLDivElement>('[data-testid="morning-overview-left"]')!;
    await act(async () => {
      leftPane.scrollTop = 420;
      leftPane.dispatchEvent(new Event("scroll"));
    });

    const chessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    await act(async () => chessCard.click());
    expect(chessCard.className).toContain("ring-2");

    const authCard = document.querySelector<HTMLElement>('[data-decision-id="dec-auth-low"]')!;
    const customInput = authCard.querySelector<HTMLInputElement>('[data-testid="morning-decision-custom-input"]')!;
    await setInput(customInput, "暂缓发版等晚间核对");
    expect(customInput.value).toBe("暂缓发版等晚间核对");

    // Jump to original question -> switches to Chat (unmounting MorningBriefingView!)
    await act(async () => chessCard.querySelector<HTMLButtonElement>('[data-testid="morning-jump-original-question"]')!.click());
    expect(document.querySelector('[data-testid="mock-chat-view"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="morning-briefing-view"]')).toBeNull();

    // Click ← 返回晨报 -> remounts MorningBriefingView and restores scrollTop=420, selection, and unsent draft
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="morning-return-btn"]')!.click());
    expect(document.querySelector('[data-testid="morning-briefing-view"]')).toBeTruthy();

    const restoredLeftPane = document.querySelector<HTMLDivElement>('[data-testid="morning-overview-left"]')!;
    expect(restoredLeftPane.scrollTop).toBe(420);

    const restoredChessCard = document.querySelector<HTMLElement>('[data-decision-id="dec-chess-dir"]')!;
    expect(restoredChessCard.className).toContain("ring-2");

    const restoredAuthInput = document.querySelector<HTMLInputElement>(
      '[data-decision-id="dec-auth-low"] [data-testid="morning-decision-custom-input"]',
    )!;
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
