import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AuditStore } from "../src/kernel/auditStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { parseProjectTodoList } from "../src/kernel/harness/projectPlanReader";
import { purgeExpiredLocalArtifacts } from "../src/kernel/maintenanceCleanup";
import {
  MORNING_DECISIONS_LEDGER_REL,
  findReceiptForOverviewLedgerItem,
  isDecisionReceiptActiveForTodo,
  readLatestFinalizedCompanion,
  readMorningDecisionReceipts,
  resolveReportDecisionReceipts,
} from "../src/kernel/memory/decisionCoordinator";
import { encodeReceiptForLegacyRoundTrip } from "../src/kernel/memory/decisionHelpers";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import {
  PROJECT_CARD_DECISIONS_HEADING_RE,
  computeStableLedgerId,
  normalizeConservativeDecisionKey,
} from "../src/kernel/memory/overviewDecisions";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { TrashStore } from "../src/kernel/trashStore";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import type * as P from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

const cleanups: Array<() => void> = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setMtimeDaysAgo(targetPath: string, daysAgo: number): void {
  const sec = Math.floor((Date.now() - daysAgo * 86400 * 1000) / 1000);
  fs.utimesSync(targetPath, sec, sec);
}

function createFakeToySqliteFile(filePath: string, daysAgo: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec("PRAGMA user_version = 1; CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES (1, 'ok');");
  } finally {
    db.close();
  }
  setMtimeDaysAgo(filePath, daysAgo);
}

function createRealSynKernelSnapshot(filePath: string, daysAgo: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const scratchDir = createTempDir("wave2a-real-snap-src-");
  const realDb = new IndexDb(scratchDir);
  try {
    // 切换回非 WAL 日志模式并关闭，确保单文件快照完整自包含
    realDb.sql.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
  } finally {
    realDb.sql.close();
  }
  fs.copyFileSync(path.join(scratchDir, "kernel.sqlite"), filePath);
  setMtimeDaysAgo(filePath, daysAgo);
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("Wave 2A · A3 ledger.ts 与 overviewDecisions.ts 稳定编号及防串回执", () => {
  it("《我的想法.md》二级标题不再写入 projectName（统一为未归属），AI 提议 verified=false，且不从项目卡读想法", () => {
    const root = createTempDir("wave2a-ledger-ideas-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);

    fs.writeFileSync(
      path.join(kb, "我的想法.md"),
      [
        "# 我的想法",
        "",
        "## 未归属想法",
        "- 主管分工改过，需要补齐交接验证",
        "",
        "## 灵感与未立项点子",
        "- **轻量快捷键**：支持单键唤起命令面板",
        "- [AI 提] 自动汇总每日错误趋势图",
        "",
        "## AI 提议",
        "- **夜间自动归档**：空闲超过一周的草稿对话自动归档",
        "",
      ].join("\n"),
      "utf8",
    );

    fs.writeFileSync(
      path.join(kb, "项目卡-ProjectAlpha.md"),
      [
        "# ProjectAlpha",
        "",
        "## 想法箱",
        "- 项目卡旧想法哨兵：绝不可被 ledger.ts 读入 pendingIdeas",
        "",
        "## 关键决定与长期约束",
        "- 12-15：定了 保持单一真相源",
        "",
      ].join("\n"),
      "utf8",
    );

    const ledger = new LedgerStore(store);
    const payload = ledger.getOverviewPayload();

    expect(payload.pendingIdeas).toHaveLength(4);
    for (const idea of payload.pendingIdeas) {
      expect(idea.projectName).toBe("未归属");
      expect(idea.projectName).not.toBe("未归属想法");
      expect(idea.projectName).not.toBe("灵感与未立项点子");
      expect(idea.projectName).not.toBe("AI 提议");
    }

    // 确认项目卡中的想法箱哨兵未被读入
    expect(payload.pendingIdeas.some((i) => i.detail.includes("项目卡旧想法哨兵"))).toBe(false);

    // 确认 ## AI 提议 与 [AI 提] 标记的 authorEvidence.verified === false
    const aiIdeas = payload.pendingIdeas.filter((i) => i.originAuthor === "ai");
    expect(aiIdeas).toHaveLength(2);
    for (const aiIdea of aiIdeas) {
      expect(aiIdea.authorEvidence.verified).toBe(false);
    }
  });

  it("标点微调 itemId 不漂移且带 sourceText 回执保守续接；数值/时间/日期反例绝不相等、绝不串回执", () => {
    // 1. 保守归一化：标点微调键一致
    expect(normalizeConservativeDecisionKey("project-alpha", "主管分工改过")).toBe(
      normalizeConservativeDecisionKey("project-alpha", "主管分工，改过"),
    );
    expect(computeStableLedgerId("idea", "未归属", "主管分工改过").id).toBe(
      computeStableLedgerId("idea", "未归属", "主管分工，改过").id,
    );

    // 2. 硬反例：小数点、冒号、日期短横线绝不可抹平导致撞键
    expect(normalizeConservativeDecisionKey("project-alpha", "额度1.5元")).not.toBe(
      normalizeConservativeDecisionKey("project-alpha", "额度15元"),
    );
    expect(normalizeConservativeDecisionKey("project-alpha", "10:30")).not.toBe(
      normalizeConservativeDecisionKey("project-alpha", "1030"),
    );
    expect(normalizeConservativeDecisionKey("project-alpha", "2026-12-15")).not.toBe(
      normalizeConservativeDecisionKey("project-alpha", "2026-12-16"),
    );
    expect(computeStableLedgerId("overview", "project-alpha", "额度1.5元").id).not.toBe(
      computeStableLedgerId("overview", "project-alpha", "额度15元").id,
    );
    expect(computeStableLedgerId("overview", "project-alpha", "10:30").id).not.toBe(
      computeStableLedgerId("overview", "project-alpha", "1030").id,
    );
    expect(computeStableLedgerId("overview", "project-alpha", "2026-12-15").id).not.toBe(
      computeStableLedgerId("overview", "project-alpha", "2026-12-16").id,
    );

    // 3. 在真实 MarkdownStore + LedgerStore 中验证标点微调 itemId 不漂移
    const root = createTempDir("wave2a-ledger-stable-id-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);

    fs.writeFileSync(path.join(kb, "我的想法.md"), "# 我的想法\n\n## 未归属想法\n- 主管分工改过\n", "utf8");
    const idBefore = ledger.getOverviewPayload().pendingIdeas[0]?.itemId;
    expect(idBefore).toBeTruthy();

    fs.writeFileSync(path.join(kb, "我的想法.md"), "# 我的想法\n\n## 未归属想法\n- 主管分工，改过\n", "utf8");
    const idAfter = ledger.getOverviewPayload().pendingIdeas[0]?.itemId;
    expect(idAfter).toBe(idBefore);

    // 4. 带 sourceText 的决定回执在标点微调后可保守续接，但额度 1.5 元 vs 15 元绝不串回执
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "## 在跑",
        "### ProjectAlpha",
        "- 现在：测试中",
        "- 等他定：主管分工改过；额度1.5元",
        "",
      ].join("\n"),
      "utf8",
    );

    const morning = new MorningService(store, ledger);
    const initialDecisions = ledger.getOverviewPayload().decisions;
    const divisionItem = initialDecisions.find((d) => d.title.includes("主管分工"))!;
    const quotaItem = initialDecisions.find((d) => d.title.includes("额度1.5元"))!;
    expect(divisionItem).toBeDefined();
    expect(quotaItem).toBeDefined();

    // 写入两条回执（带 sourceText）
    fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
    const receiptsDoc: P.MorningDecisionsLedgerDoc = {
      schemaVersion: 1,
      updatedAt: "2026-12-16T08:00:00.000+08:00",
      receipts: {
        [divisionItem.itemId]: {
          decisionId: divisionItem.itemId,
          status: "decided",
          decisionText: "按分工方案执行",
          projectName: "ProjectAlpha",
          sourceText: "主管分工改过",
          decidedAt: "2026-12-16T08:00:00.000+08:00",
          writtenTo: "最近动态.md",
        },
        [quotaItem.itemId]: {
          decisionId: quotaItem.itemId,
          status: "decided",
          decisionText: "批准 1.5 元预算",
          projectName: "ProjectAlpha",
          sourceText: "额度1.5元",
          decidedAt: "2026-12-16T08:00:00.000+08:00",
          writtenTo: "最近动态.md",
        },
      },
    };
    fs.writeFileSync(path.join(kb, MORNING_DECISIONS_LEDGER_REL), JSON.stringify(receiptsDoc, null, 2), "utf8");

    // 微调标点（主管分工改过 → 主管分工，改过），同时把额度从 1.5 元改成 15 元
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "## 在跑",
        "### ProjectAlpha",
        "- 现在：测试中",
        "- 等他定：主管分工，改过；额度15元",
        "",
      ].join("\n"),
      "utf8",
    );

    const afterOverview = ledger.getOverviewPayload();
    // 主管分工，改过 应保守续接旧回执，不再留在待定列表
    expect(afterOverview.decisions.some((d) => d.title.includes("主管分工"))).toBe(false);
    // 额度15元 绝不可串用 额度1.5元 的回执，必须留在待定列表
    expect(afterOverview.decisions.some((d) => d.title.includes("额度15元"))).toBe(true);

    // 顺带验证 morning.report() 也保持一致
    const rep = morning.report();
    expect(rep.pendingDecisions.some((d) => (d.text ?? "").includes("额度15元"))).toBe(true);
  });

  it("无 sourceText 旧正式回执在原文未改时按原 decisionId 100% 命中，文字大改时绝不拿 decisionText 瞎猜继承授权", () => {
    const root = createTempDir("wave2a-legacy-receipt-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);

    const originalClause = "启用双端增量同步";
    const legacyDecisionId = hashContent(JSON.stringify(["ProjectAlpha", originalClause]));

    fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
    const legacyReceipts: Record<string, P.MorningDecisionReceipt> = {
      [legacyDecisionId]: {
        decisionId: legacyDecisionId,
        status: "authorized_once",
        decisionText: "按方案 A 立即发布上线",
        projectName: "ProjectAlpha",
        // 刻意不写 sourceText，还原历史旧回执
        decidedAt: "2026-12-15T09:00:00.000+08:00",
        writtenTo: "最近动态.md",
      },
    };
    fs.writeFileSync(
      path.join(kb, MORNING_DECISIONS_LEDGER_REL),
      JSON.stringify(
        { schemaVersion: 1, updatedAt: "2026-12-15T09:00:00.000+08:00", receipts: legacyReceipts },
        null,
        2,
      ),
      "utf8",
    );

    // 1. 原文未改时：100% 命中原 decisionId
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      `## 在跑\n### ProjectAlpha\n- 现在：进行中\n- 等他定：${originalClause}\n`,
      "utf8",
    );
    expect(ledger.getOverviewPayload().decisions).toHaveLength(0);

    // 2. 文字大改（即使新标题故意撞上旧回执的 decisionText），绝不拿 decisionText 瞎猜继承授权
    const rewrittenClause = "按方案 A 立即发布上线";
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      `## 在跑\n### ProjectAlpha\n- 现在：进行中\n- 等他定：${rewrittenClause}\n`,
      "utf8",
    );
    const rewrittenOverview = ledger.getOverviewPayload();
    expect(rewrittenOverview.decisions).toHaveLength(1);
    expect(rewrittenOverview.decisions[0]?.title).toBe(rewrittenClause);

    const matched = findReceiptForOverviewLedgerItem(rewrittenOverview.decisions[0]!, legacyReceipts);
    expect(matched).toBeUndefined();
  });

  it("R1 P0-4：带 subQuestionClause 的旧回执「额度1.5元」绝不在待办或晨报核销「额度15元」；同名不同 decisionId 与 authorize_once 卡片不串回执", () => {
    const root = createTempDir("wave2a-p0-4-subq-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);
    const morning = new MorningService(store, ledger);

    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "## 在跑",
        "### ProjectAlpha",
        "- 现在：开发中",
        "- 等他定：额度15元",
        "",
      ].join("\n"),
      "utf8",
    );

    fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
    const oldSubqReceiptId = hashContent(JSON.stringify(["ProjectAlpha", "额度1.5元"]));
    const oldDirectionId = "dec-direction-release-01";
    const receiptsDoc: P.MorningDecisionsLedgerDoc = {
      schemaVersion: 1,
      updatedAt: "2026-12-16T08:00:00.000+08:00",
      receipts: {
        [oldSubqReceiptId]: {
          decisionId: oldSubqReceiptId,
          subQuestionClause: "额度1.5元",
          sourceText: "额度1.5元",
          status: "decided",
          decisionText: "批准 1.5 元",
          projectName: "ProjectAlpha",
          decidedAt: "2026-12-15T09:00:00.000+08:00",
          writtenTo: "最近动态.md",
        },
        [oldDirectionId]: {
          decisionId: oldDirectionId,
          status: "decided",
          decisionText: "按既定方向推进",
          projectName: "ProjectAlpha",
          sourceText: "发版确认",
          decidedAt: "2026-12-15T09:30:00.000+08:00",
          writtenTo: "最近动态.md",
        },
      },
    };
    fs.writeFileSync(
      path.join(kb, MORNING_DECISIONS_LEDGER_REL),
      JSON.stringify(receiptsDoc, null, 2),
      "utf8",
    );

    // 1. 待办与晨报两端一致：均不得被「额度1.5元」的 subQuestionClause 回执核销
    const todoDecisions = ledger.getOverviewPayload().decisions;
    const morningPending = morning.report().pendingDecisions;
    expect(todoDecisions.some((d) => d.title.includes("额度15元"))).toBe(true);
    expect(morningPending.some((d) => (d.text ?? "").includes("额度15元"))).toBe(true);

    const quota15Item = todoDecisions.find((d) => d.title.includes("额度15元"))!;
    expect(findReceiptForOverviewLedgerItem(quota15Item, receiptsDoc.receipts)).toBeUndefined();

    // 2. 同名不同 decisionId 伴生卡不串回执，authorize_once 绝不按标题继承旧普通 direction 回执
    const companion: P.MorningCompanion = {
      schemaVersion: 1,
      date: "2026-12-16",
      finalizedAt: "2026-12-16T08:00:00.000+08:00",
      editorModel: "gpt-6.3-astra",
      highlights: [],
      projectBriefCount: 0,
      featuredDecisions: [
        {
          decisionId: oldDirectionId,
          title: "发版确认",
          category: "direction",
          summary: "旧方向确认",
          options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
          locator: { projectName: "ProjectAlpha" },
        },
        {
          decisionId: "dec-direction-release-02",
          title: "发版确认",
          category: "direction",
          summary: "新一轮同名但不同 decisionId 的确认",
          options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
          locator: { projectName: "ProjectAlpha" },
        },
        {
          decisionId: "dec-auth-once-release-03",
          title: "发版确认",
          category: "authorize_once",
          summary: "高风险单次发版授权",
          options: [
            {
              optionId: "o1",
              label: "仅本次允许发版",
              decisionText: "仅本次允许发版",
              kind: "authorize_once",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: { projectName: "ProjectAlpha" },
        },
      ],
      missingSources: [],
    };
    const resolvedReceipts = resolveReportDecisionReceipts(store, companion);
    expect(resolvedReceipts[oldDirectionId]?.status).toBe("decided");
    expect(resolvedReceipts["dec-direction-release-02"]).toBeUndefined();
    expect(resolvedReceipts["dec-auth-once-release-03"]).toBeUndefined();
  });

  it("R1 P1-1：「甲 [decisionId:a]；乙 [decisionId:b]。」拍板甲保留乙标签，再撤回甲后两个稳定编号均完整保留", () => {
    const root = createTempDir("wave2a-p1-1-decision-tags-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);
    const morning = new MorningService(store, ledger);

    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "# 工作总览",
        "",
        "> 更新：2026-12-15",
        "",
        "## 在跑",
        "### ProjectAlpha",
        "- 现在：开发中",
        "- 下一步：收口",
        "- 等他定：甲 [decisionId:a]；乙 [decisionId:b]。",
        "",
      ].join("\n"),
      "utf8",
    );

    const pendingBefore = morning.report().pendingDecisions;
    const itemA = pendingBefore.find((d) => d.decisionId === "a" || (d.text ?? "").includes("甲"));
    expect(itemA).toBeDefined();
    expect(itemA?.decisionId).toBe("a");

    // 1. 拍板甲
    morning.decide({
      source: "overview_md",
      decisionId: "a",
      projectName: "ProjectAlpha",
      decision: "采用甲方案",
    });

    const overviewAfterDecide = store.readDoc("总览.md").content;
    expect(overviewAfterDecide).not.toContain("[decisionId:a]");
    expect(overviewAfterDecide).toContain("乙 [decisionId:b]");

    // 2. 撤回甲
    morning.decide({
      source: "overview_md",
      kind: "revoke",
      decisionId: "a",
      projectName: "ProjectAlpha",
      decision: "撤回甲方案决定",
    });

    const overviewAfterRevoke = store.readDoc("总览.md").content;
    expect(overviewAfterRevoke).toContain("[decisionId:a]");
    expect(overviewAfterRevoke).toContain("[decisionId:b]");
    expect(overviewAfterRevoke).toContain("甲");
    expect(overviewAfterRevoke).toContain("乙");
  });

  it("Astra R2 P0-A：总览/伴生卡/plan.md 三方共享 decisionId（项目名与文案不同字），原型通过精准消子句且撤回完整恢复", () => {
    const root = createTempDir("wave2a-p0-a-threeway-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);
    const morning = new MorningService(store, ledger);

    const sharedDecisionId = "20261216-alpha-proto-1234";
    const reportDate = "2026-12-16";

    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "# 工作总览",
        "",
        "> 更新：2026-12-15",
        "",
        "## 在跑",
        "### Alpha 个人工作台",
        "- 现在：第二波开发中",
        "- 下一步：原型确认后施工",
        `- 等他定：审阅独立页面原型确认是否施工 [decisionId:${sharedDecisionId}]；旧仓是否封存；宣传片终稿确认。`,
        "",
      ].join("\n"),
      "utf8",
    );

    fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
    fs.writeFileSync(
      path.join(kb, "晨报", `${reportDate}.md`),
      "# 晨报\n\n## 待拍板\n- Alpha 页面是否按当前原型施工？\n",
      "utf8",
    );
    const companion: P.MorningCompanion = {
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: "2026-12-16T08:00:00.000+08:00",
      editorModel: "gpt-6.3-astra",
      highlights: [],
      projectBriefCount: 0,
      featuredDecisions: [
        {
          decisionId: sharedDecisionId,
          title: "Alpha 页面是否按当前原型施工？",
          category: "accept_artifact",
          summary: "原型交互稿已备妥，请确认是否按当前原型施工",
          options: [
            {
              optionId: "opt-accept",
              label: "验收通过，按当前原型施工",
              decisionText: "验收通过，按当前原型施工",
              kind: "accept_artifact",
            },
          ],
          locator: {
            projectName: "alpha-v2",
            artifactRelPath: "docs/harness/prototypes/index.html",
          },
        },
      ],
      missingSources: [],
    };
    fs.writeFileSync(
      path.join(kb, "晨报", `${reportDate}.companion.json`),
      JSON.stringify(companion, null, 2),
      "utf8",
    );

    const planTodos = parseProjectTodoList(
      [
        "## 待办清单",
        "",
        `- [待验] [等你验] 审阅独立页面原型确认施工版 [decisionId:${sharedDecisionId}] ｜ 出处：[原型](prototypes/index.html) ｜ 2026-12-16`,
        "",
      ].join("\n"),
      "docs/harness/plan.md",
    );
    expect(planTodos).toHaveLength(1);
    expect(planTodos[0]?.decisionId).toBe(sharedDecisionId);

    const initialDecisions = ledger.getOverviewPayload().decisions;
    expect(initialDecisions).toHaveLength(3);

    // 1. 晨报点击原型验收通过（artifact_accepted）
    const acceptRes = morning.decide({
      source: "companion",
      reportDate,
      decisionId: sharedDecisionId,
      optionId: "opt-accept",
      kind: "accept_artifact",
      decision: "验收通过，按当前原型施工",
    });
    expect(acceptRes.decisionReceipt?.status).toBe("artifact_accepted");

    // 《总览.md》该子句精准移除，两兄弟子句完好保留
    const overviewAfterAccept = store.readDoc("总览.md").content;
    expect(overviewAfterAccept).not.toContain("审阅独立页面原型确认是否施工");
    expect(overviewAfterAccept).not.toContain(`[decisionId:${sharedDecisionId}]`);
    expect(overviewAfterAccept).toContain("旧仓是否封存");
    expect(overviewAfterAccept).toContain("宣传片终稿确认");

    // LedgerStore.getOverviewPayload().decisions 数量立减 1
    const decisionsAfterAccept = ledger.getOverviewPayload().decisions;
    expect(decisionsAfterAccept).toHaveLength(2);
    expect(decisionsAfterAccept.some((d) => d.itemId === sharedDecisionId)).toBe(false);

    // isDecisionReceiptActiveForTodo 对 plan.md 该待办返回 true
    const receiptsAfterAccept = readMorningDecisionReceipts(store);
    const todoAsLedgerItem: P.LedgerItem = {
      itemId: planTodos[0]!.decisionId!,
      number: 1,
      title: planTodos[0]!.title,
      detail: planTodos[0]!.title,
      projectName: "Alpha 个人工作台",
      category: "awaiting_user",
      decisionStatus: "discussing",
      deliveryStatus: "not_started",
      overviewStatus: "unhandled",
      originAuthor: "user",
      authorEvidence: { verified: true, note: "docs/harness/plan.md" },
      sources: [],
      deliveryEvidence: { artifacts: [], rejectionNotes: [] },
      createdAt: "2026-12-16T08:00:00.000+08:00",
      updatedAt: "2026-12-16T08:00:00.000+08:00",
    };
    expect(
      isDecisionReceiptActiveForTodo(todoAsLedgerItem, receiptsAfterAccept[sharedDecisionId], true),
    ).toBe(true);

    // 2. 撤回（revoke）后，《总览.md》完整恢复原句与 [decisionId:...]，decisions 数量恢复为 3
    morning.decide({
      source: "companion",
      reportDate,
      decisionId: sharedDecisionId,
      kind: "revoke",
      decision: "撤回原型验收通过",
    });

    const overviewAfterRevoke = store.readDoc("总览.md").content;
    expect(overviewAfterRevoke).toContain("审阅独立页面原型确认是否施工");
    expect(overviewAfterRevoke).toContain(`[decisionId:${sharedDecisionId}]`);
    expect(overviewAfterRevoke).toContain("旧仓是否封存");
    expect(overviewAfterRevoke).toContain("宣传片终稿确认");
    expect(ledger.getOverviewPayload().decisions).toHaveLength(3);
  });

  it("同一路径的新验收卡 v2 依据显式版本和最新证据让 v1 已签收的真实 Inbox 待办重现", async () => {
    const root = createTempDir("wave2a-artifact-todo-version-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const v1Date = "2026-12-16";
    const v2Date = "2026-12-17";
    const overviewDecisionId = "ov-final-cut";
    const v1Sha = hashContent("final-cut-v1");
    const v2Sha = hashContent("final-cut-v2");
    const v1Mtime = Date.parse(`${v1Date}T07:30:00.000Z`);
    const v2Mtime = Date.parse(`${v2Date}T07:30:00.000Z`);
    const makeCompanion = (input: { date: string; decisionId: string; version: string; sha: string; mtime: number }) =>
      MorningCompanion.parse({
        schemaVersion: 1,
        date: input.date,
        finalizedAt: `${input.date}T08:00:00.000Z`,
        editorModel: "gpt-6.3-astra",
        featuredDecisions: [
          {
            decisionId: input.decisionId,
            overviewDecisionId,
            category: "accept_artifact",
            title: `成片终稿 ${input.version}`,
            summary: `请验收 ${input.version} 成片`,
            options: [
              {
                optionId: "accept-final-cut",
                label: "验收通过",
                decisionText: `验收通过成片终稿 ${input.version}`,
                kind: "accept_artifact",
              },
            ],
            locator: {
              projectName: "视频工坊",
              projectCardPath: "项目卡-视频工坊.md",
              artifactRelPath: "out/final.mp4",
              artifactVersion: input.version,
              artifactSha256: input.sha,
              artifactMtimeMs: input.mtime,
            },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      });
    const writeCompanion = (companion: P.MorningCompanion) => {
      fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
      fs.writeFileSync(path.join(kb, `晨报/${companion.date}.md`), "# 验收待办回归", "utf8");
      fs.writeFileSync(path.join(kb, `晨报/${companion.date}.companion.json`), JSON.stringify(companion), "utf8");
    };
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "# 总览",
        "",
        "## 在跑",
        "### 视频工坊",
        `- 等他定：成片终稿待验收 [decisionId:${overviewDecisionId}]`,
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(kb, "项目卡-视频工坊.md"), "# 项目卡-视频工坊\n\n## 关键决定\n", "utf8");
    const f = await fixture({ kbDir: kb });
    // [旧预期：未在工作区落盘成品文件即通过 HTTP accept_artifact → 新预期：W1-D 成品核验 unknown 硬门要求落盘真实匹配文件 → 依据：W1-D 成品核验硬门禁]
    const videoWsDir = path.join(root, "ws-video-final");
    fs.mkdirSync(path.join(videoWsDir, "out"), { recursive: true });
    fs.writeFileSync(path.join(videoWsDir, "out/final.mp4"), "final-cut-v1", "utf8");
    await f.client.createProject({ name: "视频工坊", cwd: videoWsDir });

    const v1Companion = makeCompanion({ date: v1Date, decisionId: "dec-final-cut-v1", version: "v1", sha: v1Sha, mtime: v1Mtime });
    writeCompanion(v1Companion);
    const readInbox = () => f.client.getInbox();
    const todoInboxId = `overview-acceptance:${overviewDecisionId}`;

    const firstTodo = (await readInbox()).items.find(item => item.id === todoInboxId);
    expect(firstTodo).toBeDefined();
    expect(firstTodo?.payload).toMatchObject({
      morningAcceptance: { decisionId: "dec-final-cut-v1", reportDate: v1Date, artifactVersion: "v1" },
    });
    const acceptedV1 = await f.client.decideMorningItem({
      source: "companion",
      reportDate: v1Date,
      decisionId: "dec-final-cut-v1",
      kind: "accept_artifact",
      optionId: "accept-final-cut",
      decision: "v1 验收通过",
      artifactVersion: "v1",
    });
    expect(acceptedV1.decisionReceipt).toMatchObject({
      status: "artifact_accepted",
      overviewDecisionId,
      artifactRelPath: "out/final.mp4",
      artifactVersion: "v1",
      artifactSha256: v1Sha,
      artifactMtimeMs: v1Mtime,
    });
    const oldReceipt = readMorningDecisionReceipts(store)["dec-final-cut-v1"];
    expect(oldReceipt).toMatchObject({
      status: "artifact_accepted",
      overviewDecisionId,
      artifactRelPath: "out/final.mp4",
      artifactVersion: "v1",
      artifactSha256: v1Sha,
      artifactMtimeMs: v1Mtime,
    });
    expect((await readInbox()).items.some((item) => item.id === todoInboxId)).toBe(false);

    // 同步磁盘成品为 v2 内容，与 v2Companion 的 artifactSha256 (v2Sha) 一致
    fs.writeFileSync(path.join(videoWsDir, "out/final.mp4"), "final-cut-v2", "utf8");
    const v2Companion = makeCompanion({ date: v2Date, decisionId: "dec-final-cut-v2", version: "v2", sha: v2Sha, mtime: v2Mtime });
    writeCompanion(v2Companion);
    expect(readLatestFinalizedCompanion(store)?.featuredDecisions[0]).toMatchObject({
      decisionId: "dec-final-cut-v2",
      overviewDecisionId,
      locator: {
        artifactRelPath: "out/final.mp4",
        artifactVersion: "v2",
        artifactSha256: v2Sha,
        artifactMtimeMs: v2Mtime,
      },
    });
    expect(readMorningDecisionReceipts(store)["dec-final-cut-v1"]).toMatchObject({
      artifactVersion: "v1",
      artifactSha256: v1Sha,
      artifactMtimeMs: v1Mtime,
    });
    expect(readMorningDecisionReceipts(store)["dec-final-cut-v2"]).toBeUndefined();
    const v2InboxResponse = await readInbox();
    expect(v2InboxResponse.items.some((item) => item.id === todoInboxId)).toBe(true);
    const v2InboxItem = v2InboxResponse.items.find((item) => item.id === todoInboxId);
    const v2MorningAcceptance = (v2InboxItem?.payload as {
      morningAcceptance?: { decisionId: string; reportDate: string; artifactVersion: string };
    } | undefined)?.morningAcceptance;
    expect(v2MorningAcceptance).toEqual({
      decisionId: "dec-final-cut-v2",
      reportDate: v2Date,
      artifactVersion: "v2",
    });

    const acceptedV2 = await f.client.decideMorningItem({
      source: "companion",
      ...v2MorningAcceptance!,
      kind: "accept_artifact",
      optionId: "accept-final-cut",
      decision: "v2 验收通过",
    });
    expect(acceptedV2.decisionReceipt).toMatchObject({
      status: "artifact_accepted",
      decisionId: "dec-final-cut-v2",
      overviewDecisionId,
      artifactRelPath: "out/final.mp4",
      artifactVersion: "v2",
      artifactSha256: v2Sha,
      artifactMtimeMs: v2Mtime,
    });
    expect(readMorningDecisionReceipts(store)["dec-final-cut-v1"]?.artifactVersion).toBe("v1");
    expect(readMorningDecisionReceipts(store)["dec-final-cut-v2"]?.artifactVersion).toBe("v2");
    expect((await readInbox()).items.some((item) => item.id === todoInboxId)).toBe(false);
  });

  it("Astra R2 P0-B：authorize_once 单次授权卡绝不继承旧普通 decided 回执，同时保留精确 decisionId 的 authorized_once 0.3.8 往返", () => {
    const root = createTempDir("wave2a-p0-b-auth-once-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);

    const clauseText = "推送生产分支并发布新版本";
    const legacyOverviewHashId = hashContent(JSON.stringify(["ProjectAlpha", clauseText]));
    const newAuthCardId = "dec-auth-once-fresh-01";
    const roundTripAuthCardId = "dec-auth-once-roundtrip-02";

    // 模拟 0.3.8 往返保存：sourceApprovalId 被编码进 sourceItemId 且顶层无 sourceApprovalId
    const encodedRoundTripReceipt = encodeReceiptForLegacyRoundTrip({
      decisionId: roundTripAuthCardId,
      status: "authorized_once",
      resolution: "confirmed",
      decisionText: "仅允许本次执行",
      projectName: "ProjectAlpha",
      sourceApprovalId: "appr-roundtrip-888",
      decidedAt: "2026-12-16T08:15:00.000+08:00",
      writtenTo: MORNING_DECISIONS_LEDGER_REL,
    });
    const { sourceApprovalId: _strippedFor038, ...legacy038WireReceipt } = encodedRoundTripReceipt;

    fs.mkdirSync(path.join(kb, "晨报"), { recursive: true });
    fs.writeFileSync(
      path.join(kb, MORNING_DECISIONS_LEDGER_REL),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: "2026-12-16T08:15:00.000+08:00",
          receipts: {
            [legacyOverviewHashId]: {
              decisionId: legacyOverviewHashId,
              status: "decided",
              decisionText: "方向上同意上线计划",
              projectName: "ProjectAlpha",
              sourceText: clauseText,
              subQuestionClause: clauseText,
              // 旧普通回执无 sourceApprovalId
              decidedAt: "2026-12-15T09:00:00.000+08:00",
              writtenTo: "最近动态.md",
            },
            [roundTripAuthCardId]: legacy038WireReceipt,
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const companion: P.MorningCompanion = {
      schemaVersion: 1,
      date: "2026-12-16",
      finalizedAt: "2026-12-16T08:30:00.000+08:00",
      editorModel: "gpt-6.3-astra",
      highlights: [],
      projectBriefCount: 0,
      featuredDecisions: [
        {
          decisionId: newAuthCardId,
          overviewDecisionId: legacyOverviewHashId,
          subQuestionClause: clauseText,
          title: clauseText,
          category: "authorize_once",
          summary: "高风险单次生产发布授权请求",
          options: [
            {
              optionId: "opt-allow-once",
              label: "仅本次允许推送",
              decisionText: "仅本次允许推送",
              kind: "authorize_once",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: {
            projectName: "ProjectAlpha",
            approvalId: "appr-new-999",
          },
        },
        {
          decisionId: roundTripAuthCardId,
          title: "单次数据库迁移执行授权",
          category: "authorize_once",
          summary: "已通过 0.3.8 往返落盘的精确单次授权",
          options: [
            {
              optionId: "opt-allow-rt",
              label: "仅允许本次执行",
              decisionText: "仅允许本次执行",
              kind: "authorize_once",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: {
            projectName: "ProjectAlpha",
            approvalId: "appr-roundtrip-888",
          },
        },
      ],
      missingSources: [],
    };

    const resolved = resolveReportDecisionReceipts(store, companion);
    // 1. 新单次授权卡绝不可继承旧普通 decided 回执
    expect(resolved[newAuthCardId]).toBeUndefined();
    // 2. 本卡精确 decisionId 的 authorized_once 0.3.8 往返保持 100% 可用
    expect(resolved[roundTripAuthCardId]).toBeDefined();
    expect(resolved[roundTripAuthCardId]?.status).toBe("authorized_once");
    expect(resolved[roundTripAuthCardId]?.sourceApprovalId).toBe("appr-roundtrip-888");
  });
});

describe("Wave 2A · A3 五段式项目卡读写、长期约束不误标成品与撤回搜索即时清理", () => {
  it("超 3,800 字五段式项目卡直接写入「## 关键决定与长期约束」，不新增第 6 段，不回落最近动态，且无拍板日期约束不标成已验收成品", () => {
    const root = createTempDir("wave2a-five-section-card-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);

    const filler = "这是项目背景与演进摘要段落，用于真实测试超过三千八百字时的软上限写回行为。".repeat(115);
    const cardContent = [
      "# ProjectAlpha",
      "",
      "> 更新：2026-12-15",
      "",
      "## 是什么",
      filler,
      "",
      "## 当前阶段",
      "- 第二波主线 A：收口计划定位与原话留存，详见项目计划。",
      "",
      "## 重要变化",
      "- 2026-12-15：完成基线协议锁定。",
      "",
      "## 关键决定与长期约束",
      "- 长期约束：严禁绕过公共存储入口直接修改配置目录",
      "- 12-15：定了 保持单一真相源，不做双轨兼容",
      "",
      "## 资料入口",
      "- 项目计划：docs/harness/plan.md",
      "",
    ].join("\n");
    expect(Array.from(cardContent).length).toBeGreaterThan(3800);

    fs.writeFileSync(path.join(kb, "项目卡-ProjectAlpha.md"), cardContent, "utf8");
    fs.writeFileSync(
      path.join(kb, "总览.md"),
      [
        "## 在跑",
        "### ProjectAlpha",
        "- 现在：第二波开发中",
        "- 下一步：完成验收",
        "- 等他定：确认第二波收尾验收口径",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. 长期约束（无拍板日期）不得被标成已验收成品（verified_done）
    const beforePayload = ledger.getOverviewPayload();
    const constraintAsVerifiedDone = beforePayload.closedItems.find(
      (item) =>
        item.detail.includes("严禁绕过公共存储入口直接修改配置目录") &&
        item.deliveryStatus === "verified_done",
    );
    expect(constraintAsVerifiedDone).toBeUndefined();

    // 2. 执行晨报拍板写回：必须直接写进「## 关键决定与长期约束」，不新增第 6 段，不回落最近动态.md
    const morning = new MorningService(store, ledger);
    const pending = morning.report().pendingDecisions.find((d) => (d.text ?? "").includes("确认第二波收尾验收口径"));
    expect(pending).toBeDefined();

    const decided = morning.decide({
      ...pending!,
      decision: "以真机实测与全量门禁全绿为准",
    });

    expect(decided.writtenTo).toBe("项目卡-ProjectAlpha.md");
    expect(decided.fallbackReason).toBeUndefined();

    const updatedCard = store.readDoc("项目卡-ProjectAlpha.md").content;
    expect(updatedCard).toContain("以真机实测与全量门禁全绿为准");

    const decisionHeadings = updatedCard
      .split(/\r?\n/)
      .filter((line) => PROJECT_CARD_DECISIONS_HEADING_RE.test(line.trim()));
    expect(decisionHeadings).toHaveLength(1);
    expect(decisionHeadings[0]?.trim()).toBe("## 关键决定与长期约束");

    // 确认未回落写入最近动态.md
    expect(store.readOptional("最近动态.md") ?? "").not.toContain("以真机实测与全量门禁全绿为准");

    // 3. 验证晨报变更取材也能识别「## 关键决定与长期约束」中的自动化变更
    const cardWithAutoChange = updatedCard.replace(
      "## 关键决定与长期约束\n",
      "## 关键决定与长期约束\n- 12-16：定了 自动化同步记录的新增关键决定\n",
    );
    store.writeDailyDoc("项目卡-ProjectAlpha.md", cardWithAutoChange, {
      by: "automation",
      summary: "每日取材补充关键决定",
    });
    const reportAfterAuto = morning.report();
    expect(
      reportAfterAuto.changes.some(
        (c) =>
          c.relPath === "项目卡-ProjectAlpha.md" &&
          c.category === "key_decision" &&
          c.afterLines.some((l) => l.includes("自动化同步记录的新增关键决定")),
      ),
    ).toBe(true);
  });

  it("kb_write 撤回/删除「授权内可以分工」后，MarkdownStore 搜索立刻返回 0 条旧残留命中", () => {
    const root = createTempDir("wave2a-kb-revoke-search-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const info = { by: "user", summary: "测试写入与撤回" };

    store.writeDailyDoc(
      "协作约定.md",
      "# 协作约定\n\n- 规则一：授权内可以分工并行推进。\n- 规则二：保留真实证据。\n",
      info,
    );
    // 先触发搜索建立 FTS5 索引并确认命中
    const beforeHits = store.searchKb("授权内可以分工");
    expect(beforeHits.length).toBeGreaterThanOrEqual(1);
    expect(beforeHits.some((h) => h.relPath === "协作约定.md")).toBe(true);

    // 撤回并删除该句（走 kb_write 同底层写入口）
    store.writeDailyDoc(
      "协作约定.md",
      "# 协作约定\n\n- 规则二：保留真实证据。\n",
      { by: "user", summary: "撤回旧口径" },
    );

    const afterHits = store.searchKb("授权内可以分工");
    expect(afterHits).toHaveLength(0);
  });

  it("R1 P1-2：项目卡「## 关键决定与长期约束」中带日期的长期约束与授权开工记录不误标为已验收成品，且不伪造 verifiedByUserAt 为文件修改时间", () => {
    const root = createTempDir("wave2a-p1-2-card-constraints-");
    const kb = path.join(root, "kb");
    const store = new MarkdownStore(root, kb);
    const ledger = new LedgerStore(store);

    fs.writeFileSync(
      path.join(kb, "项目卡-ProjectAlpha.md"),
      [
        "# ProjectAlpha",
        "",
        "## 关键决定与长期约束",
        "- 2026-12-15：长期约束：严禁绕过单总口直接改盘",
        "- 12-16：授权开工，进入第二波主线 A 实施",
        "- 12-15：验收通过 第一波核心功能真机验收",
        "",
      ].join("\n"),
      "utf8",
    );

    const cardDoc = store.readDoc("项目卡-ProjectAlpha.md");
    const closedItems = ledger.getOverviewPayload().closedItems;

    const datedConstraint = closedItems.find((i) => i.detail.includes("严禁绕过单总口直接改盘"));
    if (datedConstraint) {
      expect(datedConstraint.deliveryStatus).not.toBe("verified_done");
      expect(datedConstraint.deliveryEvidence.verifiedByUserAt).not.toBe(cardDoc.updatedAt);
    }

    const authKickoff = closedItems.find((i) => i.detail.includes("授权开工，进入第二波主线 A 实施"));
    if (authKickoff) {
      expect(authKickoff.deliveryStatus).not.toBe("verified_done");
      expect(authKickoff.deliveryEvidence.verifiedByUserAt).not.toBe(cardDoc.updatedAt);
    }
  });
});

describe("Wave 2A · A3 讨论组单事项稳定引用（#item-<8hex>）", () => {
  it("同轮 2 件待拍板事项中第 1 件批准移入已拍板后，两条事项的 #item-<8hex> 恒定不串项", async () => {
    const dataDir = createTempDir("wave2a-room-data-");
    const projDir = createTempDir("wave2a-room-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });

    const service = createRoomService({ dir: dataDir, bus: new EventBus(() => {}) });
    const room = service.createRoom({
      title: "ProjectAlpha 方案讨论",
      topic: "对齐单席换号与按条目回链",
      targetProjectId: "project-alpha",
      members: [
        {
          memberId: "m-carbon",
          label: "主管",
          entryId: "agy",
          modelId: "gemini-4-carbon",
          role: "host",
        },
        {
          memberId: "m-astra",
          label: "复核",
          entryId: "codex",
          modelId: "gpt-6.3-astra",
          role: "reviewer",
        },
      ],
    });

    const roundId = "round-stable-anchor-01";
    const summaryMsgId = "msg-summary-01";
    await service.appendMessages(room.roomId, [
      {
        messageId: summaryMsgId,
        roundId,
        mode: "blind",
        kind: "steward_summary",
        memberId: "steward",
        memberLabel: "纪要整理",
        content: "本轮归纳两项待拍板：1. 接入单席换号机制；2. 导出结论支持按条目回链。",
        status: "ok",
        createdAt: "2026-12-16T09:00:00.000+08:00",
      },
    ]);

    const item1 = "接入单席换号机制";
    const item2 = "导出结论支持按条目回链";

    const deps = {
      service,
      getProject: (pid: string) =>
        pid === "project-alpha"
          ? { projectId: "project-alpha", name: "ProjectAlpha", cwd: projDir }
          : undefined,
      listBots: () => [],
      sendBotMessage: async () => ({ threadId: null }),
      createThreadAndSend: async () => ({ threadId: "t-unused" }),
    };

    // 第 1 次导出：两项都在「待拍板」
    const export1 = await exportRoomConclusion(
      room.roomId,
      {
        roundId,
        targetProjectId: "project-alpha",
        mode: "save_followup",
        summaryMessageId: summaryMsgId,
        sections: {
          approved: [],
          pending: [item1, item2],
          suggestions: [],
        },
      },
      deps,
    );
    const filePath = path.join(projDir, export1.exportReceipt.fileRelPath);
    const md1 = fs.readFileSync(filePath, "utf8");

    const extractAnchor = (md: string, itemText: string): string | null => {
      const lines = md.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]!.includes(itemText)) continue;
        const inline = /item-[0-9a-f]{8}/.exec(lines[i]!);
        if (inline) return inline[0];
        if (i > 0) {
          const prev = /item-[0-9a-f]{8}/.exec(lines[i - 1]!);
          if (prev) return prev[0];
        }
      }
      return null;
    };

    const anchor1Before = extractAnchor(md1, item1);
    const anchor2Before = extractAnchor(md1, item2);
    expect(anchor1Before).toMatch(/^item-[0-9a-f]{8}$/);
    expect(anchor2Before).toMatch(/^item-[0-9a-f]{8}$/);
    expect(anchor1Before).not.toBe(anchor2Before);

    // 老板拍板批准第 1 件（移入 approved），第 2 件留在 pending
    const freshRoom = service.getRoom(room.roomId);
    const summaryMsg = freshRoom.messages.find((m) => m.messageId === summaryMsgId)!;
    await service.withRoomWriteTx(room.roomId, (tx) => {
      tx.upsertApproval({
        approvalId: `appr-${randomUUID().slice(0, 8)}`,
        roundId,
        summaryMessageId: summaryMsgId,
        summaryHash: computeRoomSummaryHash(summaryMsg),
        approvedItems: [item1],
        objectedItems: [],
        bossNote: "先批准第一项",
        approvedAt: "2026-12-16T09:05:00.000+08:00",
        participantBotIds: [],
        memoryWrittenBotIds: [],
        memoryWritebackCount: 0,
      });
    });

    const export2 = await exportRoomConclusion(
      room.roomId,
      {
        roundId,
        targetProjectId: "project-alpha",
        mode: "save_followup",
        summaryMessageId: summaryMsgId,
        sections: {
          approved: [item1],
          pending: [item2],
          suggestions: [],
        },
      },
      deps,
    );
    expect(export2.exportReceipt.fileRelPath).toBe(export1.exportReceipt.fileRelPath);
    const md2 = fs.readFileSync(filePath, "utf8");

    const anchor1After = extractAnchor(md2, item1);
    const anchor2After = extractAnchor(md2, item2);
    expect(anchor1After).toBe(anchor1Before);
    expect(anchor2After).toBe(anchor2Before);

    // 核实位置变化：item1 在「## 已拍板」，item2 仍在「## 待拍板」
    const approvedSection = md2.split("## 已拍板")[1]?.split("## 待拍板")[0] ?? "";
    const pendingSection = md2.split("## 待拍板")[1]?.split("## 仅建议")[0] ?? "";
    expect(approvedSection).toContain(item1);
    expect(approvedSection).not.toContain(item2);
    expect(pendingSection).toContain(item2);
    expect(pendingSection).not.toContain(item1);
  });

  it("R1 P1-4：前 90 字完全相同、仅末尾不同的两条结论拥有不同 #item-<8hex>，且导出正文内直接包含 <a id=\"item-...\"></a>", async () => {
    const dataDir = createTempDir("wave2a-p1-4-room-data-");
    const projDir = createTempDir("wave2a-p1-4-room-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });

    const service = createRoomService({ dir: dataDir, bus: new EventBus(() => {}) });
    const room = service.createRoom({
      title: "ProjectAlpha 长前缀消歧讨论",
      topic: "验证长结论条目哈希区分度与 HTML 锚点",
      targetProjectId: "project-alpha",
      members: [
        { memberId: "m-1", label: "主管", entryId: "agy", modelId: "gemini-4-carbon", role: "host" },
        { memberId: "m-2", label: "复核", entryId: "codex", modelId: "gpt-6.3-astra", role: "reviewer" },
      ],
    });

    const roundId = "round-long-prefix-01";
    const summaryMsgId = "msg-long-prefix-01";
    await service.appendMessages(room.roomId, [
      {
        messageId: summaryMsgId,
        roundId,
        mode: "blind",
        kind: "steward_summary",
        memberId: "steward",
        memberLabel: "纪要整理",
        content: "两条长前缀待拍板事项对比。",
        status: "ok",
        createdAt: "2026-12-16T09:10:00.000+08:00",
      },
    ]);

    const sharedPrefix95 =
      "针对跨设备同步与本地缓存清理流程在长时间运行后可能出现的状态漂移、重复写入以及快照损坏等潜在一致性问题，我们统一要求先经过隔离沙箱完整验证并通过全量架构门禁校验后再执行正式切换，具体执行口径为：";
    expect(sharedPrefix95.length).toBeGreaterThan(90);
    const longItemA = `${sharedPrefix95}采用方案甲`;
    const longItemB = `${sharedPrefix95}采用方案乙`;

    const res = await exportRoomConclusion(
      room.roomId,
      {
        roundId,
        targetProjectId: "project-alpha",
        mode: "save_followup",
        summaryMessageId: summaryMsgId,
        sections: {
          approved: [],
          pending: [longItemA, longItemB],
          suggestions: [],
        },
      },
      {
        service,
        getProject: (pid) =>
          pid === "project-alpha"
            ? { projectId: "project-alpha", name: "ProjectAlpha", cwd: projDir }
            : undefined,
        listBots: () => [],
        sendBotMessage: async () => ({ threadId: null }),
        createThreadAndSend: async () => ({ threadId: "t-unused" }),
      },
    );

    const md = fs.readFileSync(path.join(projDir, res.exportReceipt.fileRelPath), "utf8");
    const lines = md.split(/\r?\n/);
    const findAnchorFor = (suffix: string): string | null => {
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]!.includes(suffix)) continue;
        const inline = /item-[0-9a-f]{8}/.exec(lines[i]!);
        if (inline) return inline[0];
        if (i > 0) {
          const prev = /item-[0-9a-f]{8}/.exec(lines[i - 1]!);
          if (prev) return prev[0];
        }
      }
      return null;
    };

    const anchorA = findAnchorFor("采用方案甲");
    const anchorB = findAnchorFor("采用方案乙");
    expect(anchorA).toMatch(/^item-[0-9a-f]{8}$/);
    expect(anchorB).toMatch(/^item-[0-9a-f]{8}$/);
    expect(anchorA).not.toBe(anchorB);

    // 导出正文必须直接包含可跳转的 <a id="item-..."></a> 锚点
    expect(md).toContain(`<a id="${anchorA}"></a>`);
    expect(md).toContain(`<a id="${anchorB}"></a>`);
  });
});

describe("Wave 2A · A3 30 天安全清理隔离沙箱测试（purgeExpiredLocalArtifacts）", () => {
  it("①-⑤ 完整沙箱验证：playground-reports、toolbox-logs、db-snapshots、治理/设置快照与符号链接/关键目录零误删", () => {
    const dataDir = createTempDir("wave2a-cleanup-data-");
    const outsideDir = createTempDir("wave2a-cleanup-outside-");
    const outsideVictim = path.join(outsideDir, "must-survive.txt");
    fs.writeFileSync(outsideVictim, "protected outside file", "utf8");
    setMtimeDaysAgo(outsideVictim, 40);
    setMtimeDaysAgo(outsideDir, 40);

    // 初始化真实 DB、TrashStore 与 AuditStore
    const db = new IndexDb(dataDir);
    cleanups.push(() => db.sql.close());
    const trash = new TrashStore(dataDir);
    const audit = new AuditStore(dataDir);

    // ① playground-reports: old-run(全旧→删) vs mixed-run(含 5 天内新文件→保留) + 符号链接逃逸(保护外部)
    const oldRunDir = path.join(dataDir, "playground-reports", "old-run");
    fs.mkdirSync(oldRunDir, { recursive: true });
    const oldRunFile = path.join(oldRunDir, "report.json");
    fs.writeFileSync(oldRunFile, "{\"old\":true}", "utf8");
    setMtimeDaysAgo(oldRunFile, 35);
    setMtimeDaysAgo(oldRunDir, 35);

    const mixedRunDir = path.join(dataDir, "playground-reports", "mixed-run");
    fs.mkdirSync(mixedRunDir, { recursive: true });
    const mixedOldFile = path.join(mixedRunDir, "old.json");
    const mixedFreshFile = path.join(mixedRunDir, "fresh.json");
    fs.writeFileSync(mixedOldFile, "{}", "utf8");
    fs.writeFileSync(mixedFreshFile, "{}", "utf8");
    setMtimeDaysAgo(mixedOldFile, 35);
    setMtimeDaysAgo(mixedFreshFile, 5);
    setMtimeDaysAgo(mixedRunDir, 35);

    const symlinkEscapePath = path.join(dataDir, "playground-reports", "symlink-escape");
    fs.symlinkSync(outsideDir, symlinkEscapePath, "dir");

    // ② toolbox-logs: orphan(删) vs 活跃工具(保留) vs 未过期 TrashStore 引用(保留)
    const toolboxLogsDir = path.join(dataDir, "toolbox-logs");
    fs.mkdirSync(toolboxLogsDir, { recursive: true });
    const activeTool = db.createTool({
      name: "tool-active-alpha",
      purpose: "active tool for cleanup test",
      kind: "oneshot",
      command: "echo ok",
      cwd: dataDir,
      status: "stopped",
    });
    const trashedToolId = randomUUID();
    trash.put({
      kind: "tool",
      resourceId: trashedToolId,
      title: "已删除待恢复工具",
      deletedBy: "user",
      payload: { toolId: trashedToolId },
      attachments: { log: "old log ref" },
    });

    const orphanLog = path.join(toolboxLogsDir, `${randomUUID()}.log`);
    const activeToolLog = path.join(toolboxLogsDir, `${activeTool.toolId}.log`);
    const trashedToolLog = path.join(toolboxLogsDir, `${trashedToolId}.log`);
    for (const f of [orphanLog, activeToolLog, trashedToolLog]) {
      fs.writeFileSync(f, "log line\n", "utf8");
      setMtimeDaysAgo(f, 35);
    }

    // ③ db-snapshots (R1 P0-5 强化)：
    //    先放 1 份带完整 8 张核心表的 35 天真实旧 Syn 快照 + 2 份仅含 CREATE TABLE t 的年轻假 SQLite 文件，
    //    35 天真实旧快照必须保留不删！
    const dbSnapsDir = path.join(dataDir, "db-snapshots");
    const fakeYoungSnap1 = path.join(dbSnapsDir, "kernel-2026-12-11-fake-1.sqlite");
    const fakeYoungSnap2 = path.join(dbSnapsDir, "kernel-2026-12-12-fake-2.sqlite");
    const oldSnap = path.join(dbSnapsDir, "kernel-2026-11-10-old.sqlite");
    createFakeToySqliteFile(fakeYoungSnap1, 5);
    createFakeToySqliteFile(fakeYoungSnap2, 4);
    createRealSynKernelSnapshot(oldSnap, 35);

    // ④ modules/governance/snapshots & modules/settings: 被 undoable=true 引用保留，UUID 孤儿可删
    const govSnapDir = path.join(dataDir, "modules", "governance", "snapshots");
    const settingsDir = path.join(dataDir, "modules", "settings");
    fs.mkdirSync(govSnapDir, { recursive: true });
    fs.mkdirSync(settingsDir, { recursive: true });

    const protectedSnapId = randomUUID();
    const orphanGovSnapId = randomUUID();
    const orphanSettingsSnapId = randomUUID();
    const protectedGovSnap = path.join(govSnapDir, `${protectedSnapId}.json`);
    const orphanGovSnap = path.join(govSnapDir, `${orphanGovSnapId}.json`);
    const orphanSettingsSnap = path.join(settingsDir, `${orphanSettingsSnapId}.json`);

    audit.record({
      capabilityId: "settings.patch",
      moduleId: "settings",
      caller: "desktop",
      summary: "测试受保护配置快照",
      undoable: true,
      snapshotId: protectedSnapId,
      undoSpec: { kind: "config-restore", snapshotId: protectedSnapId },
    });

    for (const f of [protectedGovSnap, orphanGovSnap, orphanSettingsSnap]) {
      fs.writeFileSync(f, JSON.stringify({ snapshot: true }), "utf8");
      setMtimeDaysAgo(f, 35);
    }

    // ⑤ 关键保护目录（全部 35 天前，必须 100% 零误删）
    const protectedFiles = [
      path.join(dataDir, "backup", "latest", "manifest.json"),
      path.join(dataDir, "backup", "pre-restore", "manifest.json"),
      path.join(dataDir, "modules", "memory", "results", "result-old.json"),
      path.join(dataDir, "modules", "migrations", "backups", "mig-old.sqlite"),
    ];
    for (const pf of protectedFiles) {
      fs.mkdirSync(path.dirname(pf), { recursive: true });
      fs.writeFileSync(pf, "protected", "utf8");
      setMtimeDaysAgo(pf, 35);
    }

    // 运行第 1 轮清理（db-snapshots 仅 1 份年轻快照）
    const res1 = purgeExpiredLocalArtifacts({
      dataDir,
      nowMs: Date.now(),
      maxAgeMs: 30 * 86_400_000,
      db,
      trash,
      audit,
    });
    expect(res1.counts.playgroundReports).toBe(1);
    expect(res1.counts.toolboxLogs).toBe(1);
    expect(res1.counts.dbSnapshots).toBe(0);
    expect(res1.counts.governanceSnapshots).toBe(1);
    expect(res1.counts.settingsSnapshots).toBe(1);

    // 断言 ①
    expect(fs.existsSync(oldRunDir)).toBe(false);
    expect(fs.existsSync(mixedRunDir)).toBe(true);
    expect(fs.existsSync(mixedFreshFile)).toBe(true);
    expect(fs.existsSync(outsideVictim)).toBe(true);

    // 断言 ②
    expect(fs.existsSync(orphanLog)).toBe(false);
    expect(fs.existsSync(activeToolLog)).toBe(true);
    expect(fs.existsSync(trashedToolLog)).toBe(true);

    // 断言 ③A（R1 P0-5：仅有 2 份假 SQLite 文件时，35 天真实 8 表旧 Syn 快照绝不可被删）
    expect(fs.existsSync(fakeYoungSnap1)).toBe(true);
    expect(fs.existsSync(fakeYoungSnap2)).toBe(true);
    expect(fs.existsSync(oldSnap)).toBe(true);

    // 断言 ④（正常审计日志下：被引用快照保留，孤儿快照删除）
    expect(fs.existsSync(protectedGovSnap)).toBe(true);
    expect(fs.existsSync(orphanGovSnap)).toBe(false);
    expect(fs.existsSync(orphanSettingsSnap)).toBe(false);

    // 断言 ⑤（关键目录 100% 零误删）
    for (const pf of protectedFiles) {
      expect(fs.existsSync(pf), `关键保护文件不应被删: ${pf}`).toBe(true);
    }

    // 补测 ③B：只补 1 份完整 8 表健康年轻快照仍不足 2 份 → 35 天旧快照仍必须保留
    const realYoungSnap1 = path.join(dbSnapsDir, "kernel-2026-12-13-real-1.sqlite");
    createRealSynKernelSnapshot(realYoungSnap1, 3);
    const resMid = purgeExpiredLocalArtifacts({
      dataDir,
      nowMs: Date.now(),
      maxAgeMs: 30 * 86_400_000,
      db,
      trash,
      audit,
    });
    expect(resMid.counts.dbSnapshots).toBe(0);
    expect(fs.existsSync(oldSnap)).toBe(true);

    // 补测 ③C：补齐第 2 份完整 8 表健康年轻快照后重跑清理 → 35 天真实旧快照才允许被清理
    const realYoungSnap2 = path.join(dbSnapsDir, "kernel-2026-12-14-real-2.sqlite");
    createRealSynKernelSnapshot(realYoungSnap2, 2);

    const res2 = purgeExpiredLocalArtifacts({
      dataDir,
      nowMs: Date.now(),
      maxAgeMs: 30 * 86_400_000,
      db,
      trash,
      audit,
    });
    expect(res2.counts.dbSnapshots).toBe(1);
    expect(fs.existsSync(realYoungSnap1)).toBe(true);
    expect(fs.existsSync(realYoungSnap2)).toBe(true);
    expect(fs.existsSync(oldSnap)).toBe(false);
  });

  it("④ fail-closed：当治理审计日志缺失或损坏时，35 天前的治理与设置 UUID 快照必须全部保留不删", () => {
    for (const mode of ["missing", "corrupt"] as const) {
      const dataDir = createTempDir(`wave2a-cleanup-failclosed-${mode}-`);
      const govDir = path.join(dataDir, "modules", "governance");
      const govSnapDir = path.join(govDir, "snapshots");
      const settingsSnapDir = path.join(dataDir, "modules", "settings");
      fs.mkdirSync(govSnapDir, { recursive: true });
      fs.mkdirSync(settingsSnapDir, { recursive: true });

      const snapA = path.join(govSnapDir, `${randomUUID()}.json`);
      const snapB = path.join(settingsSnapDir, `${randomUUID()}.json`);
      fs.writeFileSync(snapA, "{\"v\":1}", "utf8");
      fs.writeFileSync(snapB, "{\"v\":2}", "utf8");
      setMtimeDaysAgo(snapA, 45);
      setMtimeDaysAgo(snapB, 45);

      const audit = new AuditStore(dataDir);
      if (mode === "corrupt") {
        fs.writeFileSync(path.join(govDir, "audit.json"), "{broken json!!!", "utf8");
      }

      const res = purgeExpiredLocalArtifacts({
        dataDir,
        nowMs: Date.now(),
        maxAgeMs: 30 * 86_400_000,
        audit,
      });

      expect(res.counts.governanceSnapshots).toBe(0);
      expect(res.counts.settingsSnapshots).toBe(0);
      expect(res.skipped.some((s) => s.category === "audit-snapshots")).toBe(true);
      expect(fs.existsSync(snapA), `fail-closed(${mode}) 必须保留 governance 快照`).toBe(true);
      expect(fs.existsSync(snapB), `fail-closed(${mode}) 必须保留 settings 快照`).toBe(true);
    }
  });
});
