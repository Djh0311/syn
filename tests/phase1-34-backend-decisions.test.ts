import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import {
  MORNING_DECISIONS_LEDGER_REL,
  deliverDecisionToWaitingThread,
  readMorningDecisionReceipts,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore, localDay } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import { MorningService, PROJECT_CARD_MAX_CHARS, countMarkdownChars } from "../src/kernel/memory/morningReport";
import { readAnsweredAndSnoozedSets, sanitizeAndBuildCompanion } from "../src/kernel/memory/morningOrchestratorHelpers";
import { PROJECT_CARD_DECISIONS_HEADING_RE } from "../src/kernel/memory/overviewDecisions";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import * as P from "../src/shared/protocol";
import { checkSecrets } from "../src/shared/redaction";
import { fixture } from "./kernelFixture";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function isolatedKb(prefix = "p1-34-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(root, { force: true, recursive: true }));
  const kbDir = path.join(root, "vault", "01-精华层");
  fs.mkdirSync(kbDir, { recursive: true });
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  const service = new MorningService(store, ledger);
  return { root, kbDir, store, ledger, service };
}

function buildSocialChessFixtures(kbDir: string, reportDate: string) {
  const overview = [
    "# 总览",
    "",
    "> 更新：2026-12-13",
    "",
    "## 在跑",
    "### 社交棋",
    "- 现在：核心对局流程跑通。",
    "- 下一步：确认内测启动顺序与代码推送授权。",
    "- 等他定：内测启动顺序与代码推送时间。",
    "",
    "## 结束",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(kbDir, "总览.md"), overview, "utf8");

  const card = [
    "# 项目卡-社交棋",
    "",
    "> 更新：2026-12-13",
    "",
    "## 关键决定",
    "- 12-10：核心玩法保留三段式抉择",
    "",
    "## 现状",
    "- 待确认内测安排",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), card, "utf8");

  const overviewDecisionId = hashContent(JSON.stringify(["社交棋", "内测启动顺序与代码推送时间"]));
  const reportMd = [
    `# ${reportDate} 每日晨报`,
    "",
    "## 公司重要变化",
    "- 社交棋：核心玩法内测就绪，需分清内测启动顺序与代码推送授权。",
    "",
    "## 需要你出面的事 / 风险",
    "- 社交棋：内测启动顺序待拍板；代码推送仍需单次确认。",
    "",
  ].join("\n");
  const reportRel = `晨报/${reportDate}.md`;
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  fs.writeFileSync(path.join(kbDir, reportRel), reportMd, "utf8");

  const companion = MorningCompanion.parse({
    schemaVersion: 1,
    date: reportDate,
    finalizedAt: `${reportDate}T08:00:00+08:00`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: [
      {
        decisionId: "dec-social-order",
        overviewDecisionId,
        subQuestionId: "sq-order",
        subQuestionClause: "内测启动顺序",
        category: "direction",
        title: "内测启动顺序",
        summary: "决定先完成核心规则内测还是同步放量。",
        options: [
          {
            optionId: "opt-core-first",
            label: "先核心规则内测",
            decisionText: "先完成核心规则内测，暂不对外放量",
            kind: "decide",
            scopeNote: "仅限首批内部测试阶段",
          },
        ],
        locator: {
          projectName: "社交棋",
          projectCardPath: "项目卡-社交棋.md",
        },
      },
      {
        decisionId: "dec-social-push",
        overviewDecisionId,
        subQuestionId: "sq-push",
        subQuestionClause: "代码推送时间",
        category: "authorize_once",
        title: "代码推送远端授权",
        summary: "是否允许本次向远端仓库推送代码。",
        options: [
          {
            optionId: "opt-push-once",
            label: "仅允许本次推送",
            decisionText: "仅允许本次推送至测试分支",
            kind: "authorize_once",
            resolution: "confirmed",
            requiresHighRiskConfirm: true,
            scopeNote: "仅限本次请求，不写入长期规则",
          },
          {
            optionId: "opt-push-reject",
            label: "拒绝",
            decisionText: "拒绝本次远端代码推送",
            kind: "authorize_once",
            resolution: "rejected",
            scopeNote: "仅限本次请求，不写入长期规则",
          },
        ],
        locator: {
          projectName: "社交棋",
          projectCardPath: "项目卡-社交棋.md",
          approvalId: "app-social-push",
        },
      },
      {
        decisionId: "dec-social-midgame",
        subQuestionId: "sq-midgame",
        category: "answer_question",
        title: "玩家中途介入对局",
        summary: "AI 询问玩家中途加入时应如何接管回合。",
        options: [
          {
            optionId: "opt-next-turn",
            label: "下回合生效",
            decisionText: "下回合开始时接管对局",
            kind: "decide",
          },
        ],
        locator: {
          projectName: "社交棋",
          projectCardPath: "项目卡-社交棋.md",
        },
      },
    ],
    highlights: [],
    missingSources: [],
    projectBriefCount: 1,
  });
  const companionRel = `晨报/${reportDate}.companion.json`;
  fs.writeFileSync(path.join(kbDir, companionRel), JSON.stringify(companion, null, 2), "utf8");
  return { overview, card, overviewDecisionId, reportMd, reportRel, companion, companionRel };
}

function buildArtifactDecision(
  decisionId: string,
  locator: Partial<MorningCompanion["featuredDecisions"][number]["locator"]> = {},
): MorningCompanion["featuredDecisions"][number] {
  return {
    decisionId,
    category: "accept_artifact",
    title: "验收棋盘切图",
    summary: "核对棋盘切图成品是否达到验收标准。",
    options: [
      {
        optionId: "accept-board-v1",
        label: "验收通过",
        decisionText: "验收通过棋盘切图 v1",
        kind: "accept_artifact",
      },
    ],
    locator: {
      projectName: "社交棋",
      projectCardPath: "项目卡-社交棋.md",
      nodeId: "artifact-node",
      projectId: "artifact-project",
      artifactRelPath: "out/board-v1.png",
      artifactVersion: "v1",
      ...locator,
    },
  };
}

describe("phase1 batch 3 & 4 backend decision coordinator", () => {
  it("1. isolates Social Chess 3-way sub-questions, keeps finalized report immutable, and syncs Todo & Morning Report", async () => {
    const { kbDir } = isolatedKb("p1-34-social-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const f = await fixture({ kbDir });

    const decided = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      optionId: "opt-core-first",
      decision: "先完成核心规则内测，暂不对外放量",
      userVerbatim: "先完成核心规则内测，暂不对外放量",
      scopeNote: "仅限首批内部测试阶段",
    });

    expect(decided.writtenTo).toBe("项目卡-社交棋.md");
    expect(decided.alreadyDecided).toBeUndefined();
    expect(decided.decisionReceipt?.status).toBe("decided");

    // Finalized morning markdown and companion JSON must remain byte-for-byte unchanged.
    expect(fs.readFileSync(path.join(kbDir, seeded.reportRel), "utf8")).toBe(seeded.reportMd);
    expect(fs.readFileSync(path.join(kbDir, seeded.companionRel), "utf8")).toBe(
      JSON.stringify(seeded.companion, null, 2),
    );

    // Project card gets verbatim decision & scope under ## 关键决定.
    const cardAfter = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardAfter).toContain("定了 内测启动顺序 → 先完成核心规则内测，暂不对外放量（范围：仅限首批内部测试阶段）");

    // 总览.md must still retain the unanswered sub-question `代码推送时间`.
    const overviewAfter = fs.readFileSync(path.join(kbDir, "总览.md"), "utf8");
    expect(overviewAfter).toContain("- 等他定：代码推送时间。");
    const awaitingLine = overviewAfter.split("\n").find((l) => l.includes("- 等他定："));
    expect(awaitingLine).toBe("- 等他定：代码推送时间。");

    // Station 3 Todo removes the decided item while keeping 代码推送时间 open.
    const inbox = await f.client.getInbox();
    const overviewTitles = inbox.items
      .filter((item) => item.sourceKind === "overview_decision")
      .map((item) => item.title);
    expect(overviewTitles).toEqual(["代码推送时间"]);

    // Morning Report receipts mark only (a) decided, leaving (b) and (c) undecided.
    const report = await f.client.getMorningReport({ date: reportDate });
    expect(report.decisionReceipts?.["dec-social-order"]?.status).toBe("decided");
    expect(report.decisionReceipts?.["dec-social-push"]).toBeUndefined();
    expect(report.decisionReceipts?.["dec-social-midgame"]).toBeUndefined();

    // Reverse sync: deciding `代码推送时间` via Station 3 Todo mirrors onto matching companion item (b) without touching (c).
    const todoPushItem = inbox.items.find((item) => item.sourceKind === "overview_decision")!;
    const todoLedgerItem = (todoPushItem.payload as { ledgerItem?: P.LedgerItem } | undefined)?.ledgerItem;
    const todoDecision = await f.client.decideMorningItem({
      source: "overview_md",
      decisionId: todoLedgerItem!.itemId,
      decision: "今晚 22:00 再推送",
    });
    expect(todoDecision.decisionReceipt?.status).toBe("decided");

    const reportAfterTodo = await f.client.getMorningReport({ date: reportDate });
    expect(reportAfterTodo.decisionReceipts?.["dec-social-push"]?.decisionText).toBe("今晚 22:00 再推送");
    expect(reportAfterTodo.decisionReceipts?.["dec-social-midgame"]).toBeUndefined();
    expect(checkSecrets(fs.readFileSync(path.join(kbDir, MORNING_DECISIONS_LEDGER_REL), "utf8")).ok).toBe(true);
  });

  it("2. supports idempotent stale-window readback, amend (改口), and revoke (撤回) restoring overview & Todo", async () => {
    const { kbDir, store } = isolatedKb("p1-34-idem-");
    const reportDate = "2026-12-14";
    buildSocialChessFixtures(kbDir, reportDate);
    const f = await fixture({ kbDir });

    const first = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      decision: "先完成核心规则内测，暂不对外放量",
      scopeNote: "第一阶段",
    });
    const cardAfterFirst = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");

    // Stale window repeats same decision -> idempotent readback, zero KB duplicate lines.
    const repeat = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      decision: "先完成核心规则内测，暂不对外放量",
      scopeNote: "第一阶段",
    });
    expect(repeat.alreadyDecided).toBe(true);
    expect(repeat.decisionReceipt?.changeId).toBe(first.changeId);
    expect(fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8")).toBe(cardAfterFirst);

    // Amend (改口) replaces the line cleanly without leaving conflicting rules.
    const amended = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      kind: "amend",
      decision: "改口：先做 4 人小局压测，再排内测",
      reason: "压测优先",
      scopeNote: "修订后内测前置",
    });
    expect(amended.alreadyDecided).toBeUndefined();
    expect(amended.decisionReceipt?.amendedAt).toBeTruthy();
    const cardAfterAmend = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardAfterAmend).toContain("改口：先做 4 人小局压测，再排内测");
    expect(cardAfterAmend).not.toContain("先完成核心规则内测，暂不对外放量");

    // Revoke (撤回) marks receipt revoked, cleans card bullet, and restores `内测启动顺序` to 总览.md & Todo.
    const revoked = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      kind: "revoke",
      decision: "撤回此项决定",
      reason: "等待新版设计稿",
    });
    expect(revoked.decisionReceipt?.status).toBe("revoked");
    expect(revoked.decisionReceipt?.revokedAt).toBeTruthy();
    const cardAfterRevoke = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardAfterRevoke).not.toContain("改口：先做 4 人小局压测，再排内测");
    const overviewAfterRevoke = fs.readFileSync(path.join(kbDir, "总览.md"), "utf8");
    expect(overviewAfterRevoke).toContain("内测启动顺序");
    expect(overviewAfterRevoke).toContain("代码推送时间");

    const inboxAfterRevoke = await f.client.getInbox();
    const titles = inboxAfterRevoke.items.filter((i) => i.sourceKind === "overview_decision").map((i) => i.title);
    expect(titles).toContain("内测启动顺序");
    expect(readMorningDecisionReceipts(store)["dec-social-order"]?.status).toBe("revoked");
  });

  it("3. enforces high-risk guard on authorize_once without polluting project cards, and writes over-3500-char cards directly under soft limit", async () => {
    const { kbDir } = isolatedKb("p1-34-auth-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const desktopToken = "p1-34-auth-desktop-tok";
    const f = await fixture({ kbDir, authToken: desktopToken });

    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：缺 highRiskConfirmed 抛 409，客户端补传 highRiskConfirmed:true 直接放行
    // 新预期：未携带已确认落槌票据时（含伪造 highRiskConfirmed:true）一律返回 428 并签发 gavel ticket，经 /api/gavel/:id/confirm 确认后带 X-Gavel-Ticket 重提放行
    const authPayload = {
      source: "companion" as const,
      reportDate,
      decisionId: "dec-social-push",
      optionId: "opt-push-once",
      kind: "authorize_once" as const,
      decision: "仅允许本次推送至测试分支",
      requiresHighRiskConfirm: true,
    };
    await expect(f.client.decideMorningItem(authPayload)).rejects.toMatchObject({ status: 428 });

    // Client-forged highRiskConfirmed: true without real gavel ticket must still be blocked with 428 and return a ticket.
    let ticketId = "";
    try {
      await f.client.decideMorningItem({ ...authPayload, highRiskConfirmed: true });
      expect.unreachable("expected 428 gavel gate");
    } catch (err) {
      expect(err).toMatchObject({ status: 428 });
      ticketId = (err as { ticket?: { id?: string } }).ticket?.id ?? "";
      expect(ticketId).toBeTruthy();
    }

    // Confirm real gavel ticket as desktop owner, then replay with X-Gavel-Ticket header.
    await f.client.confirmGavelTicket(ticketId, { autoExecute: false }, { desktopUiAuthorized: true });
    const authReplay = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
        "x-gavel-ticket": ticketId,
      },
      body: JSON.stringify({ ...authPayload, highRiskConfirmed: true }),
    });
    expect(authReplay.status).toBe(200);
    const authOk = P.MorningDecideResult.parse(await authReplay.json());
    expect(authOk.decisionReceipt?.status).toBe("authorized_once");
    expect(authOk.decisionReceipt?.scopeNote).toContain("仅限本次请求");
    expect(fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8")).toBe(seeded.card);

    // Companion item not present in 总览.md still succeeds cleanly without 409.
    const extraRes = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      decision: "下回合开始时接管对局",
      scopeNote: "不中断当前回合",
    });
    expect(extraRes.writtenTo).toBe("项目卡-社交棋.md");

    // 需求变更记录（docs/harness/next/syn-evolution-2026-12-13.md §05 #wave2-a / #wave2-c）：
    // - 旧预期：项目卡写入后超过 3,500 字硬门禁拒写并回落 "最近动态.md"（附 fallbackReason 含 "3500"）。
    // - 新预期：3,200/3,500 字硬门禁改为软规定（五段式 1,500 字软目标），拆除硬拒写，直接写入目标项目卡，
    //          不回落 "最近动态.md"，且不长出重复决定段落。
    const longCardPrefix = "# 项目卡-大卡\n\n## 关键决定\n- 12-01：基线\n\n## 背景\n";
    const padLen = PROJECT_CARD_MAX_CHARS - countMarkdownChars(longCardPrefix) - 10;
    const nearLimitCard = longCardPrefix + "测".repeat(padLen) + "\n";
    fs.writeFileSync(path.join(kbDir, "项目卡-大卡.md"), nearLimitCard, "utf8");
    const overviewWithBig = fs
      .readFileSync(path.join(kbDir, "总览.md"), "utf8")
      .replace("## 结束", "### 大卡\n- 等他定：是否拆分模块？\n\n## 结束");
    fs.writeFileSync(path.join(kbDir, "总览.md"), overviewWithBig, "utf8");
    const bigOverviewId = hashContent(JSON.stringify(["大卡", "是否拆分模块？"]));

    const directWriteRes = await f.client.decideMorningItem({
      source: "overview_md",
      decisionId: bigOverviewId,
      projectName: "大卡",
      decision: "先拆核心模块再迁移",
      scopeNote: "首批拆分范围",
    });
    expect(directWriteRes.writtenTo).toBe("项目卡-大卡.md");
    expect(directWriteRes.fallbackReason).toBeUndefined();
    const updatedBigCard = fs.readFileSync(path.join(kbDir, "项目卡-大卡.md"), "utf8");
    expect(countMarkdownChars(updatedBigCard)).toBeGreaterThan(PROJECT_CARD_MAX_CHARS);
    expect(updatedBigCard).toContain("先拆核心模块再迁移");
    const decisionHeadings = updatedBigCard
      .split(/\r?\n/)
      .filter((line) => PROJECT_CARD_DECISIONS_HEADING_RE.test(line.trim()));
    expect(decisionHeadings).toHaveLength(1);
    const recentMd = fs.existsSync(path.join(kbDir, "最近动态.md"))
      ? fs.readFileSync(path.join(kbDir, "最近动态.md"), "utf8")
      : "";
    expect(recentMd).not.toContain("先拆核心模块再迁移");
  });

  it("4. safely delivers only to unarchived waiting threads and never wakes archived, idle, or offline threads", async () => {
    const { kbDir, store, ledger } = isolatedKb("p1-34-delivery-");
    const reportDate = "2026-12-14";
    buildSocialChessFixtures(kbDir, reportDate);
    const nowIso = new Date().toISOString();

    // 4a. Direct engine QuestionCard delivery (and idempotency does not re-deliver).
    const answerQuestion = vi.fn(async () => ({
      ok: true,
      threadId: "t-question",
      toolCallId: "tc-1",
      answeredAt: nowIso,
      status: "answered" as const,
    })).mockRejectedValueOnce(new Error("simulated answer callback failure"));
    const resolve = vi.fn();
    const pendingCard: P.PendingQuestionCard = {
      toolCallId: "tc-1",
      createdAt: nowIso,
      status: "pending",
      questions: [
        {
          id: "q1",
          question: "玩家中途如何介入？",
          multiSelect: false,
          options: [{ label: "下回合生效" }, { label: "立即插队" }],
        },
      ],
    };
    const localThreads: Record<string, P.ThreadRecord> = {
      "t-question": P.ThreadRecord.parse({
        threadId: "t-question", projectId: "p1", title: "对局讨论", archived: false,
        entryId: "mock", status: "waiting_approval", createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      }),
      "t-archived": P.ThreadRecord.parse({
        threadId: "t-archived", projectId: "p1", title: "已归档", archived: true,
        entryId: "mock", status: "waiting_approval", createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      }),
      "t-idle": P.ThreadRecord.parse({
        threadId: "t-idle", projectId: "p1", title: "历史讨论", archived: false,
        entryId: "mock", status: "idle", createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      }),
    };
    const fakeCtx = {
      machine: { machineId: "local-node", displayName: "Local", hostname: "local", osKind: "linux" as const },
      store: { read: () => [] },
      db: { thread: (id: string) => { if (!localThreads[id]) throw new Error("404"); return localThreads[id]; } },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: (id: string) => (id === "t-question" || id === "t-archived" ? pendingCard : null),
        answerQuestion,
        pending: () => [],
        resolve,
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local-node", nodes: [] }),
    };

    const callDecideRoute = async (body: Record<string, unknown>) =>
      handleMemoryModule(fakeCtx as never, {
        section: "overview",
        id: "morning-report",
        action: "decide",
        sub: "",
        rest: [],
        url: new URL("http://localhost/api/overview/morning-report/decide"),
        method: "POST",
        data: body,
        headers: {},
        auth: { caller: "desktop", tokenId: "tok" },
        setUndo: () => {},
        versions: () => {},
        recoverModule: async () => { throw new Error("unused"); },
        recordConfigHash: () => {},
        createdProject: () => {},
        cursor: { epoch: "e", seq: 1 },
        dispatch: async () => { throw new Error("unused"); },
        current: () => ({ options: {} }),
      } as never);

    const deliveredRes = await callDecideRoute({
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      decision: "下回合生效",
      targetNodeId: "local-node",
      targetThreadId: "t-question",
      targetToolCallId: "tc-1",
    });
    expect(deliveredRes.decisionReceipt?.threadDelivery).toEqual({
      attempted: true,
      delivered: false,
      nodeId: "local-node",
      threadId: "t-question",
      skippedReason: "not_waiting",
    });
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    // 需求变更记录（docs/harness/next/syn-evolution-2026-12-13.md §05 #wave2-a A2 全入口可信来源贯通契约）：
    // - 旧预期：answerQuestion 仅携带 { toolCallId, answers }。
    // - 新预期：晨报决定投递回答问答卡显式携带 creationSource: "user", createdBy: "decision_delivery"。
    expect(answerQuestion).toHaveBeenCalledWith("t-question", {
      toolCallId: "tc-1",
      answers: [{ questionId: "q1", selectedOptions: ["下回合生效"] }],
      creationSource: "user",
      createdBy: "decision_delivery",
    });

    // A plain idempotent repeat leaves a failed delivery untouched.
    const repeatRes = await callDecideRoute({
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      decision: "下回合生效",
      targetNodeId: "local-node",
      targetThreadId: "t-question",
    });
    expect(repeatRes.alreadyDecided).toBe(true);
    expect(repeatRes.decisionReceipt?.threadDelivery?.delivered).toBe(false);
    expect(answerQuestion).toHaveBeenCalledTimes(1);

    // A failed callback can be retried through the original route using the persisted receipt identity.
    const firstDeliveryReceipt = deliveredRes.decisionReceipt!;
    expect(firstDeliveryReceipt.sourceToolCallId).toBe("tc-1");
    const retryRequest = {
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      decision: "下回合生效",
      targetNodeId: "local-node",
      targetThreadId: "t-question",
      retryDeliveryOf: firstDeliveryReceipt.changeId ?? firstDeliveryReceipt.decidedAt,
    } as const;
    await expect(callDecideRoute({ ...retryRequest, targetToolCallId: "tc-other" })).rejects.toMatchObject({status: 409});
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    const retryRes = await callDecideRoute(retryRequest);
    expect(retryRes.alreadyDecided).toBe(true);
    expect(retryRes.decisionReceipt?.decisionText).toBe(firstDeliveryReceipt.decisionText);
    expect(retryRes.decisionReceipt?.threadDelivery?.delivered).toBe(true);
    expect(retryRes.decisionReceipt?.threadDelivery?.deliveryKind).toBe("question_answer");
    await callDecideRoute(retryRequest);
    expect(answerQuestion).toHaveBeenCalledTimes(2);
    expect(readMorningDecisionReceipts(store)["dec-social-midgame"]?.threadDelivery?.delivered).toBe(true);

    const amendedRes = await callDecideRoute({
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      kind: "amend",
      decision: "从下回合开始接管对局",
      targetNodeId: "local-node",
      targetThreadId: "t-question",
      targetToolCallId: "tc-1",
    });
    expect(amendedRes.decisionReceipt?.decisionText).toBe("从下回合开始接管对局");
    expect(amendedRes.changeId).not.toBe(firstDeliveryReceipt.changeId);
    await expect(callDecideRoute({
      source: "companion",
      reportDate,
      decisionId: "dec-social-midgame",
      decision: firstDeliveryReceipt.decisionText,
      targetNodeId: "local-node",
      targetThreadId: "t-question",
      retryDeliveryOf: firstDeliveryReceipt.changeId ?? firstDeliveryReceipt.decidedAt,
    })).rejects.toMatchObject({ status: 409 });
    expect(readMorningDecisionReceipts(store)["dec-social-midgame"]?.decisionText).toBe("从下回合开始接管对局");

    // 4b. Archived thread is NEVER woken.
    const archivedDelivery = await deliverDecisionToWaitingThread(
      fakeCtx,
      P.MorningDecideRequest.parse({ source: "companion", decisionId: "x-arch", decision: "下回合生效", targetThreadId: "t-archived" }),
      { decisionId: "x-arch", status: "decided", decisionText: "下回合生效", decidedAt: nowIso },
    );
    expect(archivedDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "archived" });
    expect(answerQuestion).toHaveBeenCalledTimes(3);

    // 4c. Offline remote node returns skippedReason: "offline", while KB receipt persists.
    const offlineRes = await callDecideRoute({
      source: "companion",
      reportDate,
      decisionId: "dec-social-order",
      decision: "先完成核心规则内测，暂不对外放量",
      targetNodeId: "mac-studio-offline",
      targetThreadId: "remote-thread-1",
    });
    expect(offlineRes.decisionReceipt?.threadDelivery).toEqual({
      attempted: false,
      delivered: false,
      nodeId: "mac-studio-offline",
      threadId: "remote-thread-1",
      skippedReason: "offline",
    });
    expect(readMorningDecisionReceipts(store)["dec-social-order"]?.threadDelivery?.skippedReason).toBe("offline");

    // 4d. End-to-end kernel fixture: idle thread is NEVER woken (zero new transcript user messages),
    //     and waiting approval thread resolves ONLY with `allow_once` (never `allow_always`).
    const localDesktopToken = "p1-34-delivery-desktop-tok";
    const f = await fixture({ kbDir, authToken: localDesktopToken });
    const idleThread = await f.thread();
    await f.message(idleThread.threadId, "plain");
    const idleBefore = await f.done(idleThread.threadId);
    const userCountBefore = idleBefore.items.filter((i) => i.type === "user").length;

    const idleDecide = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: "dec-idle-history",
      projectName: "社交棋",
      decision: "保持讨论结论",
      targetThreadId: idleThread.threadId,
    });
    expect(idleDecide.decisionReceipt?.threadDelivery).toMatchObject({
      attempted: false,
      delivered: false,
      skippedReason: "not_waiting",
    });
    const idleAfter = await f.client.getThreadDetail(idleThread.threadId);
    expect(idleAfter.items.filter((i) => i.type === "user")).toHaveLength(userCountBefore);

    const approvalThread = await f.thread();
    await f.message(approvalThread.threadId, "permission");
    await expect.poll(async () => (await f.client.getThreadDetail(approvalThread.threadId)).pendingApprovals.length).toBe(1);
    const localApprovalId = (await f.client.getThreadDetail(approvalThread.threadId)).pendingApprovals[0]!.approvalId;
    const localReportDate = "2026-12-15";
    const localCompanion = MorningCompanion.parse({
      schemaVersion: 1,
      date: localReportDate,
      finalizedAt: `${localReportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-social-push-local",
          category: "authorize_once",
          title: "本地线程代码推送单次授权",
          summary: "仅允许本次向测试分支推送代码。",
          options: [
            {
              optionId: "opt-push-once",
              label: "仅允许本次推送",
              decisionText: "仅允许本次推送至测试分支",
              kind: "authorize_once",
              resolution: "confirmed",
              requiresHighRiskConfirm: true,
              scopeNote: "仅限本次请求，不写入长期规则",
            },
          ],
          locator: {
            projectName: "社交棋",
            projectCardPath: "项目卡-社交棋.md",
            threadId: approvalThread.threadId,
            approvalId: localApprovalId,
          },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${localReportDate}.md`), `# ${localReportDate} 每日晨报\n\n- ok\n`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${localReportDate}.companion.json`), JSON.stringify(localCompanion, null, 2), "utf8");
    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：客户端传 highRiskConfirmed:true 直接 200 投递审批
    // 新预期：先返回 428 签发 gavel ticket，经 /api/gavel/:id/confirm 确认后带 X-Gavel-Ticket 重提放行
    const localPushPayload = {
      source: "companion" as const,
      reportDate: localReportDate,
      decisionId: "dec-social-push-local",
      optionId: "opt-push-once",
      kind: "authorize_once" as const,
      decision: "仅允许本次推送至测试分支",
      requiresHighRiskConfirm: true,
      highRiskConfirmed: true,
      targetThreadId: approvalThread.threadId,
      targetApprovalId: localApprovalId,
    };
    let localTicketId = "";
    try {
      await f.client.decideMorningItem(localPushPayload);
      expect.unreachable("expected 428 gavel gate");
    } catch (err) {
      expect(err).toMatchObject({ status: 428 });
      localTicketId = (err as { ticket?: { id?: string } }).ticket?.id ?? "";
      expect(localTicketId).toBeTruthy();
    }
    await f.client.confirmGavelTicket(localTicketId, { autoExecute: false }, { desktopUiAuthorized: true });
    const pushApprovalRes = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${localDesktopToken}`,
        "content-type": "application/json",
        "x-syn-desktop-ui": "1",
        "x-gavel-ticket": localTicketId,
      },
      body: JSON.stringify(localPushPayload),
    });
    expect(pushApprovalRes.status).toBe(200);
    const pushApproval = P.MorningDecideResult.parse(await pushApprovalRes.json());
    expect(pushApproval.decisionReceipt?.threadDelivery).toMatchObject({
      attempted: true,
      delivered: true,
      deliveryKind: "approval_resolution",
      threadId: approvalThread.threadId,
    });
    await expect.poll(async () => (await f.client.getThreadDetail(approvalThread.threadId)).thread.status).toBe("idle");

    // 4e. Online remote node approval delivery via real RemoteKernelClient HTTP call.
    const remotePeer = await fixture({ authToken: "remote-tok" });
    const remoteThread = await remotePeer.thread();
    await remotePeer.message(remoteThread.threadId, "permission");
    await expect
      .poll(async () => (await remotePeer.client.getThreadDetail(remoteThread.threadId)).pendingApprovals.length)
      .toBe(1);
    const remoteCtx = {
      ...fakeCtx,
      nodeConfigs: () => [
        {
          nodeId: "remote-mac",
          label: "Remote Mac",
          baseUrl: remotePeer.url,
          token: "remote-tok",
          isLocal: false,
        },
      ],
      nodeStatus: async () => ({
        localNodeId: "local-node",
        nodes: [{ nodeId: "remote-mac", online: true }],
      }),
    };
    const remoteApprovalId = (await remotePeer.client.getThreadDetail(remoteThread.threadId)).pendingApprovals[0]!.approvalId;
    const remoteDelivery = await deliverDecisionToWaitingThread(
      remoteCtx,
      P.MorningDecideRequest.parse({
        source: "companion",
        decisionId: "dec-remote-push",
        kind: "authorize_once",
        // [旧预期：自由文本 "仅允许本次推送" 猜 confirmed → 新预期：单次授权显式传 resolution: "confirmed" → 依据：波次 2 口径 3A 取消中文自由文本猜授权]
        resolution: "confirmed",
        decision: "仅允许本次推送",
        targetNodeId: "remote-mac",
        targetThreadId: remoteThread.threadId,
        targetApprovalId: remoteApprovalId,
      }),
      { decisionId: "dec-remote-push", status: "authorized_once", decisionText: "仅允许本次推送", decidedAt: nowIso },
    );
    expect(remoteDelivery).toEqual({
      attempted: true,
      delivered: true,
      deliveryKind: "approval_resolution",
      nodeId: "remote-mac",
      threadId: remoteThread.threadId,
    });
    await expect
      .poll(async () => (await remotePeer.client.getThreadDetail(remoteThread.threadId)).thread.status)
      .toBe("idle");
  });

  it("5. keeps Todo ack/snooze separate from real decisions and suppresses old rejected deliverable until new version arrives", async () => {
    const { root, kbDir, store } = isolatedKb("p1-34-todo-");
    const reportDate = "2026-12-14";
    buildSocialChessFixtures(kbDir, reportDate);
    const f = await fixture({ kbDir });

    // Ack & snooze only touch AlertStateStore and NEVER create a MorningDecisionReceipt.
    const alertStore = new AlertStateStore(root);
    const now = Date.now();
    const item: P.InboxItem = {
      id: "unified:m:test-alert",
      group: "reminders",
      sourceKind: "unified_alert",
      sourceLabel: "通知",
      severity: "warn",
      title: "测试提醒",
      summary: "仅提醒",
      nodeId: "m",
      timestamp: new Date(now).toISOString(),
      alertId: "test-alert",
      attention: { target: "todo" },
    };
    alertStore.seedInboxItem(item, undefined, now);
    alertStore.ack("test-alert", now + 1);
    alertStore.snooze("test-alert", { duration: "1d" }, now + 2);
    expect(Object.keys(readMorningDecisionReceipts(store))).toHaveLength(0);

    // Reject deliverable v1 -> suppresses overview_acceptance for v1, re-surfaces on v2 / newer updatedAt.
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const acceptanceItemId = "acc-social-ui-v1";
    let currentLedgerItem = P.LedgerItem.parse({
      itemId: acceptanceItemId,
      number: 1,
      title: "验收棋盘切图 v1",
      detail: "成品路径 out/board-v1.png",
      projectName: "社交棋",
      category: "awaiting_user",
      decisionStatus: "user_confirmed",
      deliveryStatus: "ai_claimed_done",
      overviewStatus: "awaiting_acceptance",
      originAuthor: "ai",
      authorEvidence: { verified: true, note: "任务完成回执" },
      sources: [{ threadId: "t-art", role: "assistant", author: "ai", createdAt: t0, quote: "已产出 v1", coverageStatus: "full" }],
      deliveryEvidence: { artifacts: ["out/board-v1.png"], rejectionNotes: [] },
      createdAt: t0,
      updatedAt: t0,
    });

    let acceptedLedgerItem: P.LedgerItem | undefined;
    const mockOverview = () => ({
      decisions: [currentLedgerItem, ...(acceptedLedgerItem ? [acceptedLedgerItem] : [])],
      pendingIdeas: [],
      closedItems: [],
      projects: [],
      recentActivity: [],
      health: [],
    });

    const inboxBefore = await buildInboxReadModel(
      { dir: root, machine: { machineId: "m" }, healthy: () => true, db: { notifications: () => [], threads: () => [] }, memory: store, getOverview: mockOverview } as never,
      Date.parse(t0) + 1000,
    );
    expect(
      inboxBefore.items.some(
        (i) =>
          i.sourceKind === "overview_acceptance" &&
          (i.payload as { ledgerItem?: P.LedgerItem } | undefined)?.ledgerItem?.itemId === acceptanceItemId,
      ),
    ).toBe(true);

    const rejectRes = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: acceptanceItemId,
      kind: "reject_artifact",
      decision: "棋格对比度不够，退回重绘",
      reason: "对比度不足",
      artifactRelPath: "out/board-v1.png",
      artifactVersion: "v1",
      projectName: "社交棋",
    });
    expect(rejectRes.decisionReceipt?.status).toBe("artifact_rejected");

    // While v1 is still current (updatedAt <= decidedAt), Todo must suppress repeated reminder.
    const inboxSuppressed = await buildInboxReadModel(
      { dir: root, machine: { machineId: "m" }, healthy: () => true, db: { notifications: () => [], threads: () => [] }, memory: store, getOverview: mockOverview } as never,
      Date.parse(rejectRes.decisionReceipt!.decidedAt) + 1000,
    );
    expect(inboxSuppressed.items.some((i) => i.sourceKind === "overview_acceptance")).toBe(false);

    // When v2 arrives (newer updatedAt & v2 artifact), Todo re-surfaces the acceptance item.
    const t2 = new Date(Date.parse(rejectRes.decisionReceipt!.decidedAt) + 5000).toISOString();
    currentLedgerItem = {
      ...currentLedgerItem,
      title: "验收棋盘切图 v2",
      deliveryEvidence: { artifacts: ["out/board-v2.png"], rejectionNotes: [{ at: rejectRes.decisionReceipt!.decidedAt, note: "对比度不足" }] },
      updatedAt: t2,
    };
    const inboxReSurfaced = await buildInboxReadModel(
      { dir: root, machine: { machineId: "m" }, healthy: () => true, db: { notifications: () => [], threads: () => [] }, memory: store, getOverview: mockOverview } as never,
      Date.parse(t2) + 1000,
    );
    expect(inboxReSurfaced.items.some((i) => i.sourceKind === "overview_acceptance" && i.title.includes("v2"))).toBe(true);

    // Accepting v1 suppresses that receipt's version while a later v2 still surfaces for acceptance.
    // [旧预期：未落盘成品文件即通过 HTTP accept_artifact → 新预期：成品核验 unknown 硬门拦截 409，须先在真实项目工作区落盘成品文件 → 依据：W1-D 成品核验硬门禁]
    const socialProjDir = path.join(root, "ws-social-chess");
    fs.mkdirSync(path.join(socialProjDir, "out"), { recursive: true });
    fs.writeFileSync(path.join(socialProjDir, "out/accepted-board-v1.png"), "png-accepted-v1", "utf8");
    await f.client.createProject({ name: "社交棋", cwd: socialProjDir });

    // Negative check: missing artifact file (unknown) is blocked with 409.
    await expect(
      f.client.decideMorningItem({
        source: "companion",
        reportDate,
        decisionId: "acc-social-missing-v1",
        kind: "accept_artifact",
        decision: "验收通过缺失文件 v1",
        artifactRelPath: "out/does-not-exist-v1.png",
        artifactVersion: "v1",
        projectName: "社交棋",
      }),
    ).rejects.toMatchObject({ status: 409 });

    const acceptedItemId = "acc-social-accepted-v1";
    acceptedLedgerItem = P.LedgerItem.parse({
      ...currentLedgerItem,
      itemId: acceptedItemId,
      title: "验收棋盘动画 v1",
      deliveryEvidence: { artifacts: ["out/accepted-board-v1.png"], rejectionNotes: [] },
      updatedAt: new Date().toISOString(),
    });
    const acceptedV1 = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: acceptedItemId,
      kind: "accept_artifact",
      decision: "验收通过棋盘动画 v1",
      artifactRelPath: "out/accepted-board-v1.png",
      artifactVersion: "v1",
      projectName: "社交棋",
    });
    expect(acceptedV1.decisionReceipt?.status).toBe("artifact_accepted");
    const acceptedV1Suppressed = await buildInboxReadModel(
      { dir: root, machine: { machineId: "m" }, healthy: () => true, db: { notifications: () => [], threads: () => [] }, memory: store, getOverview: mockOverview } as never,
      Date.parse(acceptedV1.decisionReceipt!.decidedAt) + 1000,
    );
    expect(acceptedV1Suppressed.items.some((i) => i.sourceKind === "overview_acceptance" && (i.payload as { ledgerItem?: P.LedgerItem } | undefined)?.ledgerItem?.itemId === acceptedItemId)).toBe(false);

    const acceptedV2At = new Date(Date.parse(acceptedV1.decisionReceipt!.decidedAt) + 5000).toISOString();
    acceptedLedgerItem = {
      ...acceptedLedgerItem,
      title: "验收棋盘动画 v2",
      deliveryEvidence: { artifacts: ["out/accepted-board-v2.png"], rejectionNotes: [] },
      updatedAt: acceptedV2At,
    };
    const acceptedV2Visible = await buildInboxReadModel(
      { dir: root, machine: { machineId: "m" }, healthy: () => true, db: { notifications: () => [], threads: () => [] }, memory: store, getOverview: mockOverview } as never,
      Date.parse(acceptedV2At) + 1000,
    );
    expect(acceptedV2Visible.items.some((i) => i.sourceKind === "overview_acceptance" && i.title.includes("v2") && (i.payload as { ledgerItem?: P.LedgerItem } | undefined)?.ledgerItem?.itemId === acceptedItemId)).toBe(true);
  });

  it.each([
    { label: "independent B", decisionId: "B", subQuestionClause: undefined, subsequentChangesSummary: undefined },
    { label: "reopen-A", decisionId: "reopen-A", subQuestionClause: undefined, subsequentChangesSummary: "新版入口证据" },
    { label: "sub-question clause", decisionId: "B-sub-question", subQuestionClause: "同步新版入口", subsequentChangesSummary: undefined },
  ])("MorningService.decide keeps explicit overview A when $label has no overviewDecisionId", ({ decisionId, subQuestionClause, subsequentChangesSummary }) => {
    const { kbDir, store, service } = isolatedKb("p1-34-overview-boundary-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const overviewLine = "- 等他定：同步新版入口 [decisionId:A]。";
    fs.writeFileSync(path.join(kbDir, "总览.md"), ["# 总览", "", "## 在跑", "### p", overviewLine, ""].join("\n"), "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-p.md"), "# 项目卡-p\n\n## 关键决定\n\n", "utf8");
    const card: MorningCompanion["featuredDecisions"][number] = {
      decisionId,
      category: "direction",
      title: "同步新版入口",
      summary: "确定新版入口方案。",
      ...(subQuestionClause ? { subQuestionClause } : {}),
      options: [{ optionId: `${decisionId}-option`, label: "采用", decisionText: "采用新版入口方案", kind: "decide" }],
      locator: {
        projectName: "p",
        projectCardPath: "项目卡-p.md",
        ...(subsequentChangesSummary ? { subsequentChangesSummary } : {}),
      },
    };
    const companion = { ...seeded.companion, featuredDecisions: [card] };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(companion, null, 2), "utf8");

    service.decide(P.MorningDecideRequest.parse({
      source: "companion", reportDate, decisionId, decision: "采用新版入口方案",
    }));

    expect(store.readOptional("总览.md")).toContain(overviewLine);
  });

  it("MorningService.decide treats artifact source-item renumbering as the same receipt and does not redeliver from a stale card", () => {
    const { kbDir, store, service } = isolatedKb("p1-34-artifact-item-renumber-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const shaA = "a".repeat(64);
    const cardA = buildArtifactDecision("artifact-source-A", { artifactSha256: shaA, itemId: "artifact-item-A" });
    const cardB = buildArtifactDecision("artifact-source-B", { artifactSha256: shaA, itemId: "artifact-item-B" });
    const companion = { ...seeded.companion, featuredDecisions: [cardA, cardB] };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(companion, null, 2), "utf8");

    const first = service.decide(P.MorningDecideRequest.parse({
      source: "companion", reportDate, decisionId: cardA.decisionId, kind: "accept_artifact",
      decision: "验收通过棋盘切图",
    }), { attempted: true, delivered: true, deliveryKind: "question_answer", nodeId: "m", threadId: "thread-A" });
    const staleB = service.decide(P.MorningDecideRequest.parse({
      source: "companion", reportDate, decisionId: cardB.decisionId, kind: "accept_artifact",
      decision: "验收通过棋盘切图",
    }), { attempted: true, delivered: true, deliveryKind: "question_answer", nodeId: "m", threadId: "thread-B" });

    expect(first.decisionReceipt?.sourceItemId).toBe("artifact-item-A");
    expect(staleB.alreadyDecided).toBe(true);
    expect(staleB.decisionReceipt).toMatchObject({
      decisionId: cardA.decisionId,
      sourceItemId: "artifact-item-A",
      threadDelivery: { threadId: "thread-A" },
    });
    expect(readMorningDecisionReceipts(store)).toMatchObject({ [cardA.decisionId]: { status: "artifact_accepted" } });
    expect(readMorningDecisionReceipts(store)[cardB.decisionId]).toBeUndefined();
  });

  it("MorningService.decide refreshes decidedAt for a same-path v2 artifact so its intervening Todo clears", async () => {
    const { root, kbDir, store, service } = isolatedKb("p1-34-artifact-same-path-version-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const decisionId = "artifact-same-path-version";
    const cardV1 = buildArtifactDecision(decisionId, { artifactRelPath: "out/board.png", artifactVersion: "v1" });
    const companionV1 = { ...seeded.companion, featuredDecisions: [cardV1] };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(companionV1, null, 2), "utf8");

    vi.useFakeTimers();
    try {
      const firstAt = new Date("2026-12-18T01:00:00.000Z");
      const deliveredAt = new Date("2026-12-18T01:00:05.000Z");
      const secondAt = new Date("2026-12-18T01:00:10.000Z");
      vi.setSystemTime(firstAt);
      const first = service.decide(P.MorningDecideRequest.parse({
        source: "companion", reportDate, decisionId, kind: "accept_artifact", decision: "验收通过棋盘 v1",
      }));

      const cardV2 = { ...cardV1, locator: { ...cardV1.locator, artifactVersion: "v2" } };
      const companionV2 = { ...companionV1, featuredDecisions: [cardV2] };
      fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(companionV2, null, 2), "utf8");
      vi.setSystemTime(secondAt);
      const second = service.decide(P.MorningDecideRequest.parse({
        source: "companion", reportDate, decisionId, kind: "accept_artifact", decision: "验收通过棋盘 v2",
      }));

      expect(first.decisionReceipt?.decidedAt).toBe(firstAt.toISOString());
      expect(second.decisionReceipt?.decidedAt).toBe(secondAt.toISOString());
      expect(second.decisionReceipt?.artifactVersion).toBe("v2");
      expect(readMorningDecisionReceipts(store)[decisionId]?.decidedAt).toBe(secondAt.toISOString());

      vi.useRealTimers();
      const ledgerItem = P.LedgerItem.parse({
        itemId: decisionId,
        number: 1,
        title: "验收棋盘 v2",
        detail: "成品路径 out/board.png",
        projectName: "社交棋",
        category: "awaiting_user",
        decisionStatus: "user_confirmed",
        deliveryStatus: "ai_claimed_done",
        overviewStatus: "awaiting_acceptance",
        originAuthor: "ai",
        authorEvidence: { verified: true, note: "任务完成回执" },
        sources: [{ threadId: "t-artifact-v2", role: "assistant", author: "ai", createdAt: deliveredAt.toISOString(), quote: "已产出 v2", coverageStatus: "full" }],
        deliveryEvidence: { artifacts: ["out/board.png"], rejectionNotes: [], claimedDoneAt: deliveredAt.toISOString() },
        createdAt: deliveredAt.toISOString(),
        updatedAt: deliveredAt.toISOString(),
      });
      const inbox = await buildInboxReadModel(
        {
          dir: root,
          machine: { machineId: "m" },
          healthy: () => true,
          db: { notifications: () => [], threads: () => [] },
          memory: store,
          getOverview: () => ({ decisions: [ledgerItem], pendingIdeas: [], closedItems: [], projects: [], recentActivity: [], health: [] }),
        } as never,
        secondAt.getTime() + 1000,
      );
      expect(inbox.items.some((item) =>
        item.sourceKind === "overview_acceptance" &&
        (item.payload as { ledgerItem?: P.LedgerItem } | undefined)?.ledgerItem?.itemId === decisionId,
      )).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("6. reattaches renamed artifact cards by project/node/path/version and leaves changed identities claimable", async () => {
    const { root, kbDir, store } = isolatedKb("p1-34-artifact-identity-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    // [旧预期：虚拟 nodeId/projectId/sha256 未落盘成品文件直接通过验收 → 新预期：在真实工作区写入成品文件并匹配本机 nodeId/projectId/sha256 → 依据：W1-D 成品核验 unknown 409 硬门]
    const f = await fixture({ kbDir });
    const localMachineId = (await f.client.health()).machine.machineId;
    const wsDir = path.join(root, "ws-artifact-6");
    fs.mkdirSync(path.join(wsDir, "out"), { recursive: true });
    const bytesA = Buffer.from("board-v1-bytes-a");
    fs.writeFileSync(path.join(wsDir, "out/board-v1.png"), bytesA);
    const shaA = createHash("sha256").update(bytesA).digest("hex");
    const proj = await f.client.createProject({ name: "社交棋", cwd: wsDir });

    const baseArtifact = buildArtifactDecision("artifact-v1-original", {
      nodeId: localMachineId,
      projectId: proj.projectId,
      artifactSha256: shaA,
    });
    const originalCard = {
      ...baseArtifact,
      subQuestionId: "sq-artifact-primary",
      options: baseArtifact.options.map((option) => ({
        ...option,
        coveredSubQuestionIds: ["sq-artifact-sibling"],
      })),
    };
    const coveredChildCard: MorningCompanion["featuredDecisions"][number] = {
      decisionId: "artifact-covered-sibling",
      overviewDecisionId: "artifact-overview-parent",
      subQuestionId: "sq-artifact-sibling",
      subQuestionClause: "同步棋盘配色",
      category: "direction",
      title: "同步棋盘配色",
      summary: "该联合子项已由验收决定覆盖。",
      options: [{ optionId: "artifact-covered-sibling-option", label: "同步", decisionText: "同步棋盘配色", kind: "decide" }],
      locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
    };
    const companionWithArtifact = {
      ...seeded.companion,
      featuredDecisions: [...seeded.companion.featuredDecisions, originalCard, coveredChildCard],
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(companionWithArtifact, null, 2), "utf8");

    const accepted = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId: originalCard.decisionId,
      kind: "accept_artifact",
      optionId: "accept-board-v1",
      decision: "验收通过棋盘切图 v1",
      projectName: "社交棋",
      projectCardPath: "项目卡-社交棋.md",
      artifactRelPath: "out/board-v1.png",
      artifactVersion: "v1",
      targetNodeId: localMachineId,
    });
    expect(accepted.decisionReceipt).toMatchObject({
      decisionId: originalCard.decisionId,
      status: "artifact_accepted",
      projectName: "社交棋",
      sourceNodeId: localMachineId,
      artifactRelPath: "out/board-v1.png",
      artifactVersion: "v1",
    });

    const renamedBase = buildArtifactDecision("artifact-v1-renamed", {
      nodeId: localMachineId,
      projectId: proj.projectId,
      artifactSha256: shaA,
    });
    const renamedCard = { ...renamedBase, subQuestionId: originalCard.subQuestionId };
    const renamedCompanion = {
      ...companionWithArtifact,
      featuredDecisions: companionWithArtifact.featuredDecisions.map((decision) =>
        decision.decisionId === originalCard.decisionId ? renamedCard : decision,
      ),
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(renamedCompanion, null, 2), "utf8");

    const report = await f.client.getMorningReport({ date: reportDate });
    expect(report.decisionReceipts?.[renamedCard.decisionId]).toMatchObject({
      decisionId: originalCard.decisionId,
      status: "artifact_accepted",
      projectName: "社交棋",
      sourceNodeId: localMachineId,
      artifactRelPath: "out/board-v1.png",
      artifactVersion: "v1",
    });

    const answerState = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    expect(answerState.answeredIds.has("artifact-v1-original")).toBe(true);
    expect(answerState.answeredIds.has("社交棋::sq-artifact-primary")).toBe(true);
    expect(answerState.answeredIds.has("社交棋::sq-artifact-sibling")).toBe(true);
    const sanitize = (decision: MorningCompanion["featuredDecisions"][number]) =>
      sanitizeAndBuildCompanion({
        rawCompanion: { ...renamedCompanion, featuredDecisions: [decision] },
        day: reportDate,
        nowIso: renamedCompanion.finalizedAt,
        missingSources: [],
        briefCount: 0,
        answeredIds: answerState.answeredIds,
        snoozedIds: answerState.snoozedIds,
        answeredArtifactVersions: answerState.answeredArtifactVersions,
        decisionReceipts: answerState.decisionReceipts,
      });
    const sameQuestionArtifact = (locator: Partial<MorningCompanion["featuredDecisions"][number]["locator"]>) => ({
      ...buildArtifactDecision(originalCard.decisionId, {
        nodeId: localMachineId,
        projectId: proj.projectId,
        artifactSha256: shaA,
        ...locator,
      }),
      subQuestionId: originalCard.subQuestionId,
      options: originalCard.options,
    });

    expect(sanitize(originalCard).featuredDecisions).toHaveLength(0);
    expect(sanitize(renamedCard).featuredDecisions).toHaveLength(0);
    expect(sanitize(coveredChildCard).featuredDecisions).toHaveLength(0);
    expect(sanitize(sameQuestionArtifact({ artifactRelPath: "out/other-board-v1.png" })).featuredDecisions).toHaveLength(1);
    expect(sanitize(sameQuestionArtifact({ projectId: "other-project" })).featuredDecisions).toHaveLength(1);
    expect(sanitize(sameQuestionArtifact({ artifactSha256: "b".repeat(64) })).featuredDecisions).toHaveLength(1);
    expect(sanitize(buildArtifactDecision("artifact-other-project", { nodeId: localMachineId, projectId: proj.projectId, projectName: "另一项目" })).featuredDecisions).toHaveLength(1);
    expect(sanitize(buildArtifactDecision("same-name-other-project", { nodeId: localMachineId, projectId: "other-project" })).featuredDecisions).toHaveLength(1);
    expect(sanitize(buildArtifactDecision("other-node", { nodeId: "other-node", projectId: proj.projectId })).featuredDecisions).toHaveLength(1);
    expect(sanitize(buildArtifactDecision("artifact-other-path", { nodeId: localMachineId, projectId: proj.projectId, artifactRelPath: "out/other-board-v1.png" })).featuredDecisions).toHaveLength(1);
    expect(sanitize(buildArtifactDecision("artifact-other-version", { nodeId: localMachineId, projectId: proj.projectId, artifactVersion: "v2" })).featuredDecisions).toHaveLength(1);
  });

  it.each([
    { label: "path" as const },
    { label: "valid SHA" as const },
    { label: "project ID" as const },
  ])("7. same decisionId and v1 with changed $label stays actionable and writes a new receipt", async ({ label }) => {
    const { root, kbDir, store } = isolatedKb("p1-34-artifact-replacement-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    // [旧预期：未落盘成品文件直接通过验收 → 新预期：写入真实匹配成品文件并按变更类型同步更新磁盘成品 → 依据：W1-D 成品核验硬门禁]
    const f = await fixture({ kbDir });
    const localMachineId = (await f.client.health()).machine.machineId;
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(path.join(wsA, "out"), { recursive: true });
    fs.mkdirSync(path.join(wsB, "out"), { recursive: true });
    const bytesA = Buffer.from("board-v1-content-a");
    const bytesB = Buffer.from("board-v1-content-b");
    const shaA = createHash("sha256").update(bytesA).digest("hex");
    const shaB = createHash("sha256").update(bytesB).digest("hex");
    fs.writeFileSync(path.join(wsA, "out/board-v1.png"), bytesA);
    const projA = await f.client.createProject({ name: "社交棋", cwd: wsA });
    const projB = await f.client.createProject({ name: "社交棋-替换项目", cwd: wsB });

    const originalCard = buildArtifactDecision("artifact-v1-stable-id", {
      nodeId: localMachineId,
      projectId: projA.projectId,
      artifactSha256: shaA,
    });
    const originalCompanion = {
      ...seeded.companion,
      featuredDecisions: [...seeded.companion.featuredDecisions, originalCard],
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(originalCompanion, null, 2), "utf8");

    const first = await f.client.decideMorningItem({
      source: "companion", reportDate, decisionId: originalCard.decisionId, kind: "accept_artifact",
      optionId: "accept-board-v1", decision: "验收通过棋盘切图 v1",
    });
    expect(first.alreadyDecided).toBeUndefined();
    expect(readMorningDecisionReceipts(store)[originalCard.decisionId]).toMatchObject({
      artifactRelPath: "out/board-v1.png", artifactSha256: shaA, sourceProjectId: projA.projectId,
    });

    let changedIdentity: Partial<MorningCompanion["featuredDecisions"][number]["locator"]>;
    if (label === "path") {
      fs.writeFileSync(path.join(wsA, "out/board-v1-replaced.png"), bytesA);
      changedIdentity = { artifactRelPath: "out/board-v1-replaced.png" };
    } else if (label === "valid SHA") {
      fs.writeFileSync(path.join(wsA, "out/board-v1.png"), bytesB);
      changedIdentity = { artifactSha256: shaB };
    } else {
      fs.writeFileSync(path.join(wsB, "out/board-v1.png"), bytesA);
      changedIdentity = { projectId: projB.projectId };
    }

    const changedCard = buildArtifactDecision(originalCard.decisionId, {
      nodeId: localMachineId,
      projectId: projA.projectId,
      artifactSha256: shaA,
      ...changedIdentity,
    });
    const changedCompanion = {
      ...originalCompanion,
      featuredDecisions: originalCompanion.featuredDecisions.map((decision) =>
        decision.decisionId === originalCard.decisionId ? changedCard : decision,
      ),
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(changedCompanion, null, 2), "utf8");

    const answerState = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    expect(answerState.answeredIds.has(originalCard.decisionId)).toBe(true);
    const sanitize = (decision: MorningCompanion["featuredDecisions"][number]) =>
      sanitizeAndBuildCompanion({
        rawCompanion: { ...changedCompanion, featuredDecisions: [decision] },
        day: reportDate, nowIso: changedCompanion.finalizedAt, missingSources: [], briefCount: 0,
        answeredIds: answerState.answeredIds, snoozedIds: answerState.snoozedIds,
        answeredArtifactVersions: answerState.answeredArtifactVersions, decisionReceipts: answerState.decisionReceipts,
      });
    expect(sanitize(originalCard).featuredDecisions).toHaveLength(0);
    expect(sanitize(changedCard).featuredDecisions).toHaveLength(1);

    const replacement = await f.client.decideMorningItem({
      source: "companion", reportDate, decisionId: changedCard.decisionId, kind: "accept_artifact",
      optionId: "accept-board-v1", decision: "验收通过替换后的棋盘切图 v1",
    });
    expect(replacement.alreadyDecided).toBeUndefined();
    expect(replacement.writtenTo).toBe("项目卡-社交棋.md");
    expect(readMorningDecisionReceipts(store)[changedCard.decisionId]).toMatchObject({
      status: "artifact_accepted",
      artifactRelPath: changedCard.locator.artifactRelPath,
      artifactSha256: changedCard.locator.artifactSha256,
      sourceProjectId: changedCard.locator.projectId,
    });
    expect(fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8")).toContain("验收通过替换后的棋盘切图 v1");
  });

  it.each([
    { label: "path" as const },
    { label: "valid SHA" as const },
    { label: "project ID" as const },
  ])("8. next-day v1 card with changed $label is actionable under a shared overviewDecisionId, while a renamed same artifact stays suppressed", async ({ label }) => {
    const { root, kbDir, store } = isolatedKb("p1-34-artifact-overview-replacement-");
    const v1Date = "2026-12-14";
    const v2Date = "2026-12-15";
    const seeded = buildSocialChessFixtures(kbDir, v1Date);
    const overviewDecisionId = "artifact-overview-shared";
    // [旧预期：未落盘成品文件直接通过验收 → 新预期：写入真实匹配成品文件并按变更类型同步更新磁盘成品 → 依据：W1-D 成品核验硬门禁]
    const f = await fixture({ kbDir });
    const localMachineId = (await f.client.health()).machine.machineId;
    const wsA = path.join(root, "ws-ov-a");
    const wsB = path.join(root, "ws-ov-b");
    fs.mkdirSync(path.join(wsA, "out"), { recursive: true });
    fs.mkdirSync(path.join(wsB, "out"), { recursive: true });
    const bytesA = Buffer.from("board-ov-v1-a");
    const bytesB = Buffer.from("board-ov-v1-b");
    const shaA = createHash("sha256").update(bytesA).digest("hex");
    const shaB = createHash("sha256").update(bytesB).digest("hex");
    fs.writeFileSync(path.join(wsA, "out/board-v1.png"), bytesA);
    const projA = await f.client.createProject({ name: "社交棋", cwd: wsA });
    const projB = await f.client.createProject({ name: "社交棋-替换项目", cwd: wsB });

    const originalCard = {
      ...buildArtifactDecision("artifact-v1-A", {
        nodeId: localMachineId,
        projectId: projA.projectId,
        artifactSha256: shaA,
      }),
      overviewDecisionId,
    };
    const dayOneCompanion = {
      ...seeded.companion,
      featuredDecisions: [...seeded.companion.featuredDecisions, originalCard],
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(dayOneCompanion, null, 2), "utf8");

    const acceptedA = await f.client.decideMorningItem({
      source: "companion", reportDate: v1Date, decisionId: originalCard.decisionId, kind: "accept_artifact",
      optionId: "accept-board-v1", decision: "验收通过棋盘切图 A v1",
    });
    expect(acceptedA.decisionReceipt).toMatchObject({
      status: "artifact_accepted",
      decisionId: originalCard.decisionId,
      overviewDecisionId,
      artifactVersion: "v1",
      artifactSha256: shaA,
    });

    let changedIdentity: Partial<MorningCompanion["featuredDecisions"][number]["locator"]>;
    if (label === "path") {
      fs.writeFileSync(path.join(wsA, "out/board-v1-replaced.png"), bytesA);
      changedIdentity = { artifactRelPath: "out/board-v1-replaced.png" };
    } else if (label === "valid SHA") {
      fs.writeFileSync(path.join(wsA, "out/board-v1.png"), bytesB);
      changedIdentity = { artifactSha256: shaB };
    } else {
      fs.writeFileSync(path.join(wsB, "out/board-v1.png"), bytesA);
      changedIdentity = { projectId: projB.projectId };
    }

    const changedCard = {
      ...buildArtifactDecision("artifact-v1-B", {
        nodeId: localMachineId,
        projectId: projA.projectId,
        artifactSha256: shaA,
        ...changedIdentity,
      }),
      overviewDecisionId,
    };
    const renamedSameArtifact = {
      ...buildArtifactDecision("artifact-v1-same-instance-renamed", originalCard.locator),
      overviewDecisionId,
    };
    const nextDayCompanion = {
      ...seeded.companion,
      date: v2Date,
      finalizedAt: `${v2Date}T08:00:00+08:00`,
      featuredDecisions: [...seeded.companion.featuredDecisions, changedCard, renamedSameArtifact],
    };
    fs.writeFileSync(path.join(kbDir, `晨报/${v2Date}.md`), `# ${v2Date} 每日晨报\n`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${v2Date}.companion.json`), JSON.stringify(nextDayCompanion, null, 2), "utf8");

    const answerState = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    expect(answerState.decisionReceipts[originalCard.decisionId]).toMatchObject({
      status: "artifact_accepted", overviewDecisionId, artifactVersion: "v1",
    });
    expect(answerState.decisionReceipts[changedCard.decisionId]).toBeUndefined();
    const sanitize = (decision: MorningCompanion["featuredDecisions"][number]) =>
      sanitizeAndBuildCompanion({
        rawCompanion: { ...nextDayCompanion, featuredDecisions: [decision] },
        day: v2Date, nowIso: nextDayCompanion.finalizedAt, missingSources: [], briefCount: 0,
        answeredIds: answerState.answeredIds, snoozedIds: answerState.snoozedIds,
        answeredArtifactVersions: answerState.answeredArtifactVersions, decisionReceipts: answerState.decisionReceipts,
      });
    expect(sanitize(changedCard).featuredDecisions.map((decision) => decision.decisionId)).toEqual([changedCard.decisionId]);
    expect(sanitize(renamedSameArtifact).featuredDecisions).toHaveLength(0);

    const acceptedB = await f.client.decideMorningItem({
      source: "companion", reportDate: v2Date, decisionId: changedCard.decisionId, kind: "accept_artifact",
      optionId: "accept-board-v1", decision: "验收通过替换后的棋盘切图 B v1",
    });
    expect(acceptedB.alreadyDecided).toBeUndefined();
    expect(acceptedB.decisionReceipt).toMatchObject({
      status: "artifact_accepted",
      decisionId: changedCard.decisionId,
      overviewDecisionId,
      artifactRelPath: changedCard.locator.artifactRelPath,
      artifactVersion: "v1",
      artifactSha256: changedCard.locator.artifactSha256,
      sourceProjectId: changedCard.locator.projectId,
    });
  });

  it("9. keeps same-text decisions independent from a legacy overview hash and lets reopen-new write beside it", async () => {
    const { root, kbDir, store } = isolatedKb("p1-34-overview-reproposal-");
    const reportDate = "2026-12-14";
    const seeded = buildSocialChessFixtures(kbDir, reportDate);
    const sourceText = "统一上线文案";
    const oldTodoId = hashContent(JSON.stringify(["社交棋", sourceText]));
    const makeDecision = (decisionId: string, locatorExtra: Record<string, string> = {}): MorningCompanion["featuredDecisions"][number] => ({
      decisionId,
      category: "direction",
      title: sourceText,
      summary: "确定统一上线文案",
      options: [{ optionId: `${decisionId}-option`, label: "采用", decisionText: "采用统一上线文案", kind: "decide" }],
      locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md", ...locatorExtra },
    });
    const oldCard = makeDecision(oldTodoId);
    const initialCompanion = { ...seeded.companion, featuredDecisions: [...seeded.companion.featuredDecisions, oldCard] };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(initialCompanion, null, 2), "utf8");
    const f = await fixture({ kbDir });

    const oldDecision = await f.client.decideMorningItem({
      source: "companion", reportDate, decisionId: oldTodoId, decision: "旧方案确认",
    });
    expect(oldDecision.alreadyDecided).toBeUndefined();
    expect(readMorningDecisionReceipts(store)[oldTodoId]?.status).toBe("decided");

    const decisionB = makeDecision("independent-decision-b");
    const decisionC = makeDecision("independent-decision-c");
    const reopenNew = {
      ...makeDecision("reopen-new-independent", { subsequentChangesSummary: "新增了上线反馈证据" }),
      overviewDecisionId: oldTodoId,
    };
    const nextCompanion = {
      ...initialCompanion,
      featuredDecisions: [decisionB, decisionC, reopenNew],
    };
    fs.writeFileSync(path.join(kbDir, seeded.companionRel), JSON.stringify(nextCompanion, null, 2), "utf8");

    const answerState = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    const visible = sanitizeAndBuildCompanion({
      rawCompanion: nextCompanion, day: reportDate, nowIso: nextCompanion.finalizedAt,
      missingSources: [], briefCount: 0, answeredIds: answerState.answeredIds,
      snoozedIds: answerState.snoozedIds, answeredArtifactVersions: answerState.answeredArtifactVersions,
      decisionReceipts: answerState.decisionReceipts,
    }).featuredDecisions.map((decision) => decision.decisionId);
    expect(visible).toEqual(["independent-decision-b", "independent-decision-c", "reopen-new-independent"]);

    for (const decisionId of visible) {
      const result = await f.client.decideMorningItem({
        source: "companion", reportDate, decisionId, decision: `独立确认 ${decisionId}`,
      });
      expect(result.alreadyDecided).toBeUndefined();
      expect(result.decisionReceipt?.decisionId).toBe(decisionId);
      expect(result.writtenTo).toBe("项目卡-社交棋.md");
    }
    const persisted = readMorningDecisionReceipts(store);
    expect(persisted[oldTodoId]?.decisionText).toBe("旧方案确认");
    expect(persisted["independent-decision-b"]?.decisionText).toBe("独立确认 independent-decision-b");
    expect(persisted["independent-decision-c"]?.decisionText).toBe("独立确认 independent-decision-c");
    expect(persisted["reopen-new-independent"]?.decisionText).toBe("独立确认 reopen-new-independent");
  });
});
