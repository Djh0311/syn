// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { KernelEventBus } from "../src/kernel/moduleHost";
import {
  MORNING_DECISIONS_LEDGER_REL,
  readMorningDecisionReceipts,
  resolveReportDecisionReceipts,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import memoryModule, { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import * as wb from "../src/renderer/store/workbenchStore";
import { MorningReturnBar } from "../src/renderer/widgets/AppShell/MorningReturnBar";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import * as P from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function isolatedKb(prefix = "p1-astra34-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(root, { force: true, recursive: true }));
  const kbDir = path.join(root, "vault", "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  const service = new MorningService(store, ledger);
  return { root, kbDir, store, ledger, service };
}

function makeFakeReq(body: unknown, overrides?: Partial<{ action: string; method: string; consumedGavel: boolean }>) {
  return {
    section: "overview",
    id: "morning-report",
    action: overrides?.action ?? "decide",
    sub: "",
    rest: [],
    url: new URL(`http://localhost/api/overview/morning-report/${overrides?.action ?? "decide"}`),
    method: overrides?.method ?? "POST",
    data: body,
    headers: {},
    auth: { caller: "desktop", tokenId: "tok" },
    consumedGavel: overrides?.consumedGavel ?? false,
    setUndo: () => {},
    versions: () => {},
    recoverModule: async () => {
      throw new Error("unused");
    },
    recordConfigHash: () => {},
    createdProject: () => {},
    cursor: { epoch: "e", seq: 1 },
    dispatch: async () => {
      throw new Error("unused");
    },
    current: () => ({ options: {} }),
  } as never;
}

function writeCompanion(kbDir: string, reportDate: string, companion: P.MorningCompanion) {
  fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.md`), `# ${reportDate} 每日晨报\n\n## 今日摘要\n- 正常\n`, "utf8");
  fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.companion.json`), JSON.stringify(companion, null, 2), "utf8");
}

describe("Phase 1 Astra Batch 3 & 4 adjudication fixes", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    useMorningSessionStore.setState({
      sessionsByReportKey: {},
      receiptOverridesByReportKey: {},
      activeMemoryTab: "morning",
      returnContext: null,
      nextReturnSeq: 1,
      returnToMorningSeq: 0,
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host?.remove();
    host = null;
    document.body.replaceChildren();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("P0-01: rejects high-risk authorize_once on Todo '拒绝' (never allow_once) and blocks unconfirmed Todo '同意' with 409", async () => {
    const { kbDir, store, ledger } = isolatedKb("p0-01-");
    const reportDate = "2026-12-14";
    const nowIso = new Date().toISOString();
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：高风险代码推送授权。\n\n## 结束\n", "utf8");
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-auth-reject",
          category: "authorize_once",
          title: "高风险代码推送授权",
          summary: "需要确认是否允许推送。",
          options: [
            {
              optionId: "opt-allow",
              label: "允许推送",
              decisionText: "允许本次推送",
              kind: "authorize_once",
              resolution: "confirmed",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: { projectName: "社交棋", threadId: "t-auth", approvalId: "app-1" },
        },
        {
          decisionId: "dec-auth-agree",
          category: "authorize_once",
          title: "高风险扣费授权",
          summary: "涉及费用。",
          options: [
            {
              optionId: "opt-pay",
              label: "允许扣费",
              decisionText: "允许本次扣费",
              kind: "authorize_once",
              resolution: "confirmed",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: { projectName: "社交棋", threadId: "t-auth", approvalId: "app-2" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    const resolvedCalls: Array<{ threadId: string; approvalId: string; answer: unknown }> = [];
    const fakeCtx = {
      machine: { machineId: "local" },
      db: {
        thread: (id: string) =>
          P.ThreadRecord.parse({
            threadId: id,
            projectId: "p1",
            title: "t",
            archived: false,
            entryId: "mock",
            status: "waiting_approval",
            createdAt: nowIso,
            updatedAt: nowIso,
            lastActivityAt: nowIso,
          }),
      },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "app-1",
            threadId: "t-auth",
            title: "Push code",
            kind: "exec",
            rawInput: {},
            options: [
              { optionId: "allow-new", name: "Allow", kind: "allow_once" },
              { optionId: "reject-new", name: "Reject", kind: "reject_once" },
            ],
            createdAt: nowIso,
          }),
        ],
        resolve: (threadId: string, approvalId: string, answer: unknown) => {
          resolvedCalls.push({ threadId, approvalId, answer });
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    const rejectOut = await handleMemoryModule(
      fakeCtx as never,
      makeFakeReq({ source: "overview_md", decisionId: "dec-auth-reject", projectName: "社交棋", decision: "拒绝" }),
    );
    expect(rejectOut.decisionReceipt?.status).toBe("decided");
    expect(rejectOut.decisionReceipt?.status).not.toBe("authorized_once");
    expect(resolvedCalls).toEqual([{ threadId: "t-auth", approvalId: "app-1", answer: { optionId: "reject-new" } }]);

    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：未确认高危 Todo「同意」抛 409
    // 新预期：未携带服务端已验证落槌（consumedGavel）一律抛 428（含伪造 highRiskConfirmed:true），不调用审批且不写回执
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeFakeReq({ source: "overview_md", decisionId: "dec-auth-agree", projectName: "社交棋", decision: "同意" }),
      ),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeFakeReq({
          source: "overview_md",
          decisionId: "dec-auth-agree",
          projectName: "社交棋",
          decision: "同意",
          highRiskConfirmed: true,
        }),
      ),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });
    expect(resolvedCalls).toHaveLength(1);
    expect(readMorningDecisionReceipts(store)["dec-auth-agree"]).toBeUndefined();
  });

  it("P0-02: never delivers old Morning card A to a different new approval/question B or after turn progression", async () => {
    const { kbDir, store, ledger } = isolatedKb("p0-02-");
    const reportDate = "2026-12-14";
    const nowIso = new Date().toISOString();
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-old-approval",
          category: "authorize_once",
          title: "旧请求审批 A",
          summary: "绑定旧 itemId/approvalId。",
          options: [{ optionId: "opt-a", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-switch", itemId: "old", approvalId: "app-old" },
        },
        {
          decisionId: "dec-old-question",
          category: "answer_question",
          title: "旧问答 A",
          summary: "绑定旧 toolCallId。",
          options: [{ optionId: "opt-q", label: "方案A", decisionText: "方案A", kind: "decide" }],
          locator: { projectName: "社交棋", threadId: "t-switch-q", itemId: "item-q-old", toolCallId: "tc-old" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    const resolveSpy = vi.fn();
    const answerSpy = vi.fn();
    const fakeCtx = {
      machine: { machineId: "local" },
      db: {
        thread: (id: string) =>
          P.ThreadRecord.parse({
            threadId: id,
            projectId: "p1",
            title: "t",
            archived: false,
            entryId: "mock",
            status: "waiting_approval",
            createdAt: nowIso,
            updatedAt: nowIso,
            lastActivityAt: nowIso,
          }),
      },
      store: {
        read: (id: string): P.TranscriptItem[] =>
          id === "t-switch-q"
            ? [
                { itemId: "item-q-old", threadId: id, createdAt: nowIso, type: "assistant", text: "old" },
                { itemId: "item-user-new", threadId: id, createdAt: nowIso, type: "user", text: "new turn" },
              ]
            : [],
      },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: (id: string): P.PendingQuestionCard | null =>
          id === "t-switch-q"
            ? {
                toolCallId: "new-question",
                createdAt: nowIso,
                status: "pending",
                questions: [{ id: "q-new", question: "全新的问题", multiSelect: false, options: [{ label: "B1" }] }],
              }
            : null,
        answerQuestion: answerSpy,
        pending: (id?: string) =>
          id === "t-switch"
            ? [
                P.PendingApproval.parse({
                  approvalId: "different-new-id",
                  threadId: "t-switch",
                  title: "New request B",
                  kind: "exec",
                  rawInput: {},
                  options: [{ optionId: "allow-b", name: "Allow", kind: "allow_once" }],
                  createdAt: nowIso,
                }),
              ]
            : [],
        resolve: resolveSpy,
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // [旧预期：自由文本 "允许" 进入投递流程并返回 threadDelivery.skippedReason="not_waiting" → 新预期：自由文本 "允许" 保守 deferred 不触发投递（threadDelivery 为 undefined）；显式点击带 resolution: "confirmed" 的 opt-a 仍被拦截为 not_waiting 且 resolveSpy 0 次调用 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const resAFree = await handleMemoryModule(
      fakeCtx as never,
      makeFakeReq({ source: "companion", reportDate, decisionId: "dec-old-approval", kind: "authorize_once", decision: "允许" }),
    );
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(resAFree.decisionReceipt?.status).toBe("deferred");
    expect(resAFree.decisionReceipt?.threadDelivery).toBeUndefined();

    const resA = await handleMemoryModule(
      fakeCtx as never,
      makeFakeReq({ source: "companion", reportDate, decisionId: "dec-old-approval", optionId: "opt-a", kind: "authorize_once", resolution: "confirmed", decision: "允许" }),
    );
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(resA.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });

    const resQ = await handleMemoryModule(
      fakeCtx as never,
      makeFakeReq({ source: "companion", reportDate, decisionId: "dec-old-question", decision: "方案A" }),
    );
    expect(answerSpy).not.toHaveBeenCalled();
    expect(resQ.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
  });

  it("P1-10: commits and flushes KB BEFORE delivering to waiting thread (0 thread calls on 409 or KB flush failure)", async () => {
    const { kbDir, store, ledger } = isolatedKb("p1-10-");
    const reportDate = "2026-12-14";
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(kbDir, "项目卡-社交棋.md"),
      "# 项目卡-社交棋\n\n## 关键决定\n- 基线\n\n## 关键决定\n- 重复\n",
      "utf8",
    );
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-dup-card",
          category: "answer_question",
          title: "重复标题卡测试",
          summary: "项目卡存在两处关键决定。",
          options: [{ optionId: "opt-1", label: "选A", decisionText: "选A", kind: "decide" }],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md", threadId: "t-wait", toolCallId: "tc-wait" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    const answerSpy = vi.fn();
    const fakeCtx = {
      machine: { machineId: "local" },
      db: {
        thread: (id: string) =>
          P.ThreadRecord.parse({
            threadId: id,
            projectId: "p1",
            title: "t",
            archived: false,
            entryId: "mock",
            status: "waiting_approval",
            createdAt: nowIso,
            updatedAt: nowIso,
            lastActivityAt: nowIso,
          }),
      },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: (): P.PendingQuestionCard => ({
          toolCallId: "tc-wait",
          createdAt: nowIso,
          status: "pending",
          questions: [{ id: "q1", question: "Q", multiSelect: false, options: [{ label: "选A" }] }],
        }),
        answerQuestion: answerSpy,
        pending: () => [],
        resolve: vi.fn(),
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeFakeReq({ source: "companion", reportDate, decisionId: "dec-dup-card", decision: "选A" }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(answerSpy).not.toHaveBeenCalled();

    // Fix project card, then simulate primary KB flushPending failure -> still 0 thread calls!
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n- 基线\n", "utf8");
    const flushSpy = vi.spyOn(store, "flushPending").mockResolvedValue({
      status: "failed",
      mode: "primary",
      detail: "主本网络中断",
      rolledBack: true,
    } as never);
    const failedRes = await handleMemoryModule(
      fakeCtx as never,
      makeFakeReq({ source: "companion", reportDate, decisionId: "dec-dup-card", decision: "选A" }),
    );
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(failedRes.kbSync?.status).toBe("failed");
    expect(answerSpy).not.toHaveBeenCalled();
  });

  it("P1-11: preserves unanswered sub-questions in Todo and on partial compound reply ('先内测，推送另议')", async () => {
    const { root: dir, kbDir, store, ledger, service } = isolatedKb("p1-11-");
    const reportDate = "2026-12-14";
    const overviewPath = path.join(kbDir, "总览.md");
    fs.writeFileSync(
      overviewPath,
      "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：内测启动顺序与代码推送时间。\n\n## 结束\n",
      "utf8",
    );
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n- 基线\n", "utf8");
    const ovId = hashContent(JSON.stringify(["社交棋", "内测启动顺序与代码推送时间"]));
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-sub-order",
          overviewDecisionId: ovId,
          subQuestionId: "sq-order",
          subQuestionClause: "内测启动顺序",
          category: "direction",
          title: "内测启动顺序",
          summary: "确认顺序",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
        },
        {
          decisionId: "dec-sub-push",
          overviewDecisionId: ovId,
          subQuestionId: "sq-push",
          subQuestionClause: "代码推送时间",
          category: "direction",
          title: "代码推送时间",
          summary: "确认推送时间",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    const inbox = await buildInboxReadModel({
      dir,
      machine: { machineId: "m" },
      healthy: () => true,
      db: { notifications: () => [], threads: () => [] },
      memory: store,
      getOverview: () => ledger.getOverviewPayload(),
    } as never);
    const ovTitles = inbox.items.filter((i) => i.sourceKind === "overview_decision").map((i) => i.title);
    expect(ovTitles).toEqual(["内测启动顺序", "代码推送时间"]);

    // Even when a caller submits directly against the parent overviewDecisionId with a partial reply,
    // only `内测启动顺序` is stripped and `代码推送时间` stays open in 总览.md and Todo!
    service.decide({
      source: "overview_md",
      decisionId: ovId,
      projectName: "社交棋",
      decision: "先内测，推送另议",
    });
    const ovAfter = fs.readFileSync(overviewPath, "utf8");
    expect(ovAfter).toContain("- 等他定：代码推送时间。");

    const inboxAfter = await buildInboxReadModel({
      dir,
      machine: { machineId: "m" },
      healthy: () => true,
      db: { notifications: () => [], threads: () => [] },
      memory: store,
      getOverview: () => ledger.getOverviewPayload(),
    } as never);
    expect(inboxAfter.items.filter((i) => i.sourceKind === "overview_decision").map((i) => i.title)).toEqual(["代码推送时间"]);
  });

  it("P1-12: uses full [decisionId:${id}] so revoking 'dec-social-order' never deletes 'dec-social-midgame'", async () => {
    const { kbDir, service } = isolatedKb("p1-12-");
    const reportDate = "2026-12-14";
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：无。\n\n## 结束\n", "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n- 基线\n", "utf8");
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-social-order",
          category: "direction",
          title: "内测顺序",
          summary: "顺序",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
        },
        {
          decisionId: "dec-social-midgame",
          category: "answer_question",
          title: "中途介入",
          summary: "介入",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    service.decide({ source: "companion", reportDate, decisionId: "dec-social-midgame", decision: "下回合生效" });
    service.decide({ source: "companion", reportDate, decisionId: "dec-social-order", decision: "先核心内测" });
    const cardBefore = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardBefore).toContain("[decisionId:dec-social-midgame]");
    expect(cardBefore).toContain("[decisionId:dec-social-order]");

    service.decide({ source: "companion", reportDate, decisionId: "dec-social-order", kind: "revoke", decision: "撤回" });
    const cardAfter = fs.readFileSync(path.join(kbDir, "项目卡-社交棋.md"), "utf8");
    expect(cardAfter).not.toContain("[decisionId:dec-social-order]");
    expect(cardAfter).toContain("[decisionId:dec-social-midgame]");
    expect(cardAfter).toContain("下回合生效");
  });

  it("P1-13: scopes coveredSubQuestionIds by project/overviewDecisionId so project A never closes project B", async () => {
    const { kbDir, store, service } = isolatedKb("p1-13-");
    const reportDate = "2026-12-14";
    fs.writeFileSync(path.join(kbDir, "项目卡-项目A.md"), "# 项目卡-项目A\n\n## 关键决定\n", "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-项目B.md"), "# 项目卡-项目B\n\n## 关键决定\n", "utf8");
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-proj-a-push",
          subQuestionId: "push",
          category: "direction",
          title: "项目A推送节奏",
          summary: "A",
          options: [{ optionId: "opt-a", label: "今晚推送", decisionText: "今晚推送", kind: "decide", coveredSubQuestionIds: ["push"] }],
          locator: { projectName: "项目A", projectCardPath: "项目卡-项目A.md" },
        },
        {
          decisionId: "dec-proj-b-push",
          subQuestionId: "push",
          category: "direction",
          title: "项目B推送节奏",
          summary: "B",
          options: [],
          locator: { projectName: "项目B", projectCardPath: "项目卡-项目B.md" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 2,
    });
    writeCompanion(kbDir, reportDate, companion);

    service.decide({
      source: "companion",
      reportDate,
      decisionId: "dec-proj-a-push",
      optionId: "opt-a",
      decision: "今晚推送",
    });

    const receipts = resolveReportDecisionReceipts(store, companion);
    expect(receipts["dec-proj-a-push"]?.status).toBe("decided");
    expect(receipts["dec-proj-b-push"]).toBeUndefined();
  });

  it("P1-14 & P1-04: reverse-syncs thread.question_answered into Morning Report & Todo, registers morning.briefing.cron, and wires send-feishu", async () => {
    const { root: dir, kbDir, store, ledger, service } = isolatedKb("p1-14-");
    const reportDate = "2026-12-14";
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：中途加入方式。\n\n## 结束\n",
      "utf8",
    );
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n", "utf8");
    const ovId = hashContent(JSON.stringify(["社交棋", "中途加入方式"]));
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-thread-sync",
          overviewDecisionId: ovId,
          subQuestionClause: "中途加入方式",
          category: "answer_question",
          title: "中途加入方式",
          summary: "AI 提问",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md", threadId: "t-origin", toolCallId: "tc-origin" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    writeCompanion(kbDir, reportDate, companion);

    const bus = new KernelEventBus();
    const periodicJobs: Array<{ id: string; intervalMs: number }> = [];
    const publishMemory = vi.fn();
    const initCtx = {
      dir,
      machine: { machineId: "mac-main" },
      initializeMemory: vi.fn(),
      memory: store,
      ledger,
      publishMemory,
      distill: vi.fn(),
      refreshOverview: vi.fn(),
      runMemoryJob: vi.fn(),
      healthy: () => true,
      events: bus,
      jobs: {
        registerHandler: vi.fn(),
        registerPeriodic: (spec: { id: string; intervalMs: number }) => {
          periodicJobs.push(spec);
        },
      },
    };

    memoryModule.init?.(initCtx as never);
    expect(periodicJobs.some((j) => j.id === "morning.briefing.cron")).toBe(true);

    await bus.emit("thread.question_answered", {
      threadId: "t-origin",
      toolCallId: "tc-origin",
      answers: [{ questionId: "q1", selectedOptions: ["下回合生效"] }],
    });

    expect(publishMemory).toHaveBeenCalledWith("decide_morning_item", true);
    const report = service.report(reportDate);
    expect(report.decisionReceipts?.["dec-thread-sync"]).toMatchObject({
      status: "decided",
      decisionText: "下回合生效",
      threadDelivery: { attempted: true, delivered: true, deliveryKind: "question_answer", threadId: "t-origin" },
    });
    const inbox = await buildInboxReadModel({
      dir,
      machine: { machineId: "mac-main" },
      healthy: () => true,
      db: { notifications: () => [], threads: () => [] },
      memory: store,
      getOverview: () => ledger.getOverviewPayload(),
    } as never);
    expect(inbox.items.filter((i) => i.sourceKind === "overview_decision")).toHaveLength(0);

    const feishuOut = await handleMemoryModule(
      initCtx as never,
      makeFakeReq({ date: reportDate }, { action: "send-feishu", method: "POST" }),
    );
    expect(feishuOut).toMatchObject({ day: reportDate });
  });

  it("P1-15: prevents v2 card from reusing v1 receipt and blocks stale v1 window from overwriting v2 receipt", async () => {
    const { kbDir, store, service } = isolatedKb("p1-15-");
    const reportDate = "2026-12-14";
    fs.writeFileSync(path.join(kbDir, "项目卡-视频工坊.md"), "# 项目卡-视频工坊\n\n## 关键决定\n", "utf8");
    const makeCompanion = (ver: string) =>
      MorningCompanion.parse({
        schemaVersion: 1,
        date: reportDate,
        finalizedAt: `${reportDate}T08:00:00+08:00`,
        editorModel: "gpt-6.3-astra",
        featuredDecisions: [
          {
            decisionId: "dec-art-ver",
            category: "accept_artifact",
            title: "成品验收",
            summary: "验收",
            options: [],
            locator: {
              projectName: "视频工坊",
              projectCardPath: "项目卡-视频工坊.md",
              artifactRelPath: "out/board.png",
              artifactVersion: ver,
            },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      });

    writeCompanion(kbDir, reportDate, makeCompanion("v1"));
    service.decide({
      source: "companion",
      reportDate,
      decisionId: "dec-art-ver",
      kind: "accept_artifact",
      decision: "验收通过（v1）",
      artifactVersion: "v1",
    });

    // Upgrade companion to v2 -> v2 card MUST NOT show v1's receipt
    const compV2 = makeCompanion("v2");
    writeCompanion(kbDir, reportDate, compV2);
    expect(resolveReportDecisionReceipts(store, compV2)["dec-art-ver"]).toBeUndefined();

    // Accept v2
    const v2Res = service.decide({
      source: "companion",
      reportDate,
      decisionId: "dec-art-ver",
      kind: "accept_artifact",
      decision: "验收通过（v2）",
      artifactVersion: "v2",
    });
    expect(v2Res.decisionReceipt?.artifactVersion).toBe("v2");

    // Stale v1 window tries to submit v1 reject -> idempotent readback returning v2 without overwriting!
    const staleV1Res = service.decide({
      source: "companion",
      reportDate,
      decisionId: "dec-art-ver",
      kind: "reject_artifact",
      decision: "退回 v1",
      artifactVersion: "v1",
    });
    expect(staleV1Res.alreadyDecided).toBe(true);
    expect(staleV1Res.decisionReceipt?.artifactVersion).toBe("v2");
    expect(readMorningDecisionReceipts(store)["dec-art-ver"]?.status).toBe("artifact_accepted");
  });

  it("P2-03 & P2-04: newer server amend/revoke overrides stale local optimistic receipt, and MorningReturnBar seq stays monotonic across A -> return -> B", async () => {
    const today = localTodayDate();
    const decisionA: P.MorningCompanionDecision = {
      decisionId: "dec-art-a",
      category: "accept_artifact",
      title: "成品 A",
      summary: "A",
      options: [],
      locator: { projectName: "视频工坊", artifactRelPath: "a.md", artifactVersion: "v1" },
    };
    const decisionB: P.MorningCompanionDecision = {
      decisionId: "dec-art-b",
      category: "accept_artifact",
      title: "成品 B",
      summary: "B",
      options: [],
      locator: { projectName: "视频工坊", artifactRelPath: "b.md", artifactVersion: "v2" },
    };
    const makeReport = (receipts: Record<string, P.MorningDecisionReceipt>): P.MorningReport => ({
      date: today,
      relPath: `晨报/${today}.md`,
      companionRelPath: `晨报/${today}.companion.json`,
      markdownContent: "## 摘要\n- ok",
      companion: {
        schemaVersion: 1,
        date: today,
        finalizedAt: `${today}T08:00:00.000Z`,
        editorModel: "gpt-6.3-astra",
        featuredDecisions: [decisionA, decisionB],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      },
      decisionReceipts: receipts,
      summaryLines: ["- ok"],
      changes: [],
      pendingDecisions: [],
    });

    // Seed older local optimistic override on dec-art-a
    useMorningSessionStore.getState().setReceiptOverride(`mac:${today}`, "dec-art-a", {
      decisionId: "dec-art-a",
      status: "artifact_accepted",
      decisionText: "本机旧乐观决定",
      decidedAt: `${today}T08:10:00.000Z`,
    });

    // Server sends newer remote revoke -> overrides local optimistic receipt and prunes override
    const serverRevokedReport = makeReport({
      "dec-art-a": {
        decisionId: "dec-art-a",
        status: "revoked",
        decisionText: "远端撤回",
        decidedAt: `${today}T08:10:00.000Z`,
        revokedAt: `${today}T08:15:00.000Z`,
      },
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        h("div", null,
          h(MorningReturnBar, { view: "chat", onReturnToMorning: vi.fn() }),
          h(MorningBriefingView, { nodeId: "mac", report: serverRevokedReport, reload: vi.fn() }),
        ),
      );
    });

    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：旧版卡片显示 morning-decision-revoked-tag 与 morning-artifact-version-badge
    // 新预期：远端撤回覆盖并清理旧乐观回执后，卡片回到可批示态 morning-stage-item（非 resolved 塌缩态），且在「看依据」中展示交付路径与版本 a.md (v1)
    const cardA = host.querySelector<HTMLElement>('[data-testid="morning-stage-item"][data-decision-id="dec-art-a"]')!;
    expect(cardA).toBeTruthy();
    expect(host.querySelector('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-art-a"]')).toBeNull();
    expect(cardA.textContent).not.toContain("本机旧乐观决定");
    expect(useMorningSessionStore.getState().receiptOverridesByReportKey[`mac:${today}`]?.["dec-art-a"]).toBeUndefined();
    await act(async () => {
      cardA.querySelector<HTMLButtonElement>('[data-testid="morning-item-evidence-btn"]')!.click();
    });
    expect(cardA.querySelector('[data-testid="morning-item-evidence-box"]')?.textContent).toContain("交付路径：a.md (v1)");

    // P2-04: inspect A -> accept A -> return -> inspect B -> B must show fresh accept/reject buttons!
    vi.spyOn(wb, "decideMorningItem").mockResolvedValue({
      decisionId: "dec-art-a",
      changeId: "c1",
      auditId: "a1",
      receipt: { auditId: "a1", ok: true } as never,
      decisionReceipt: {
        decisionId: "dec-art-a",
        status: "artifact_accepted",
        decisionText: "验收通过（v1）",
        decidedAt: `${today}T08:20:00.000Z`,
      },
    });

    await act(async () => {
      useMorningSessionStore.getState().setReturnContext({
        reportNodeId: "mac",
        reportDate: today,
        targetKind: "inspect_artifact",
        decisionId: "dec-art-a",
        title: "成品 A",
        projectName: "视频工坊",
        artifactRelPath: "a.md",
        artifactVersion: "v1",
      });
    });
    expect(host.querySelector('[data-testid="morning-return-artifact-version"]')?.textContent).toContain(
      "核对版本：v1（预览打开当前工作区文件）",
    );
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="morning-return-accept-btn"]')!.click();
    });
    expect(host.querySelector('[data-testid="morning-return-bar"]')?.textContent).toContain("已处理：验收通过（v1）");

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="morning-return-btn"]')!.click();
    });
    await act(async () => {
      useMorningSessionStore.getState().setReturnContext({
        reportNodeId: "mac",
        reportDate: today,
        targetKind: "inspect_artifact",
        decisionId: "dec-art-b",
        title: "成品 B",
        projectName: "视频工坊",
        artifactRelPath: "b.md",
        artifactVersion: "v2",
      });
    });
    expect(useMorningSessionStore.getState().returnContext?.seq).toBe(2);
    expect(host.querySelector('[data-testid="morning-return-accept-btn"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="morning-return-reject-btn"]')).toBeTruthy();
  });
});
