// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  MORNING_DECISIONS_LEDGER_REL,
  readMorningDecisionReceipts,
  updateReceiptThreadDelivery,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import type { MorningStageEntry } from "../src/renderer/features/memory/morning/morningAdapter";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { MorningThreadDeliveryReceipt } from "../src/shared/contracts/morningCompanion";
import * as P from "../src/shared/protocol";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

const DAY = "2026-12-16";
const STAMP = `${DAY}T08:00:00.000Z`;

// Exact 28-field MorningDecisionReceipt schema from baseline commit 9882001 (no sourceApprovalId / no deferred)
const Legacy9882001ReceiptSchema = z.object({
  decisionId: z.string(),
  overviewDecisionId: z.string().optional(),
  subQuestionId: z.string().optional(),
  subQuestionClause: z.string().optional(),
  status: z.enum(["decided", "authorized_once", "artifact_accepted", "artifact_rejected", "revoked"]),
  resolution: z.enum(["confirmed", "rejected"]).optional(),
  optionId: z.string().optional(),
  decisionText: z.string(),
  userVerbatim: z.string().optional(),
  reason: z.string().optional(),
  scopeNote: z.string().optional(),
  coveredSubQuestionIds: z.array(z.string()).optional(),
  artifactRelPath: z.string().optional(),
  artifactVersion: z.string().optional(),
  artifactSha256: z.string().optional(),
  artifactMtimeMs: z.number().optional(),
  projectName: z.string().optional(),
  projectCardPath: z.string().nullable().optional(),
  sourceNodeId: z.string().optional(),
  sourceThreadId: z.string().optional(),
  sourceItemId: z.string().optional(),
  decidedAt: z.string(),
  amendedAt: z.string().optional(),
  revokedAt: z.string().optional(),
  writtenTo: z.string().optional(),
  fallbackReason: z.string().optional(),
  changeId: z.string().optional(),
  threadDelivery: MorningThreadDeliveryReceipt.optional(),
});

const Legacy9882001LedgerDocSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string(),
  receipts: z.record(z.string(), Legacy9882001ReceiptSchema).default({}),
});

function makeTmpKb(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>) {
  return {
    section: "overview",
    id: "morning-report",
    action: "decide",
    sub: "",
    rest: [],
    url: new URL("http://localhost/api/overview/morning-report/decide"),
    method: "POST",
    data,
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
  } as never;
}

function makeAuthEnv(prefix: string, extraOptions: Array<Record<string, unknown>> = []) {
  const { root, kbDir, store, ledger } = makeTmpKb(prefix);
  const companion = P.MorningCompanion.parse({
    schemaVersion: 1,
    date: DAY,
    finalizedAt: `${DAY}T08:00:00+08:00`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: [
      {
        decisionId: "dec-auth-final",
        category: "authorize_once",
        title: "发送需求文档与代码推送授权",
        summary: "单次授权",
        options: [
          { optionId: "opt-send-doc", label: "允许发送需求文档", decisionText: "允许发送需求文档", kind: "authorize_once" },
          ...extraOptions,
        ],
        locator: { projectName: "社交棋", threadId: "t-1", approvalId: "APP-1" },
      },
    ],
    highlights: [],
    missingSources: [],
    projectBriefCount: 1,
  });
  fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
  fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

  const resolvedCalls: Array<{ threadId: string; approvalId: string; answer: P.ResolveApprovalRequest }> = [];
  const ctx = {
    dir: root,
    machine: { machineId: "local" },
    db: { thread: () => ({ archived: false }), projects: () => [] },
    store: { read: () => [] },
    memory: store,
    ledger,
    publishMemory: vi.fn(),
    engine: {
      pendingQuestion: () => null,
      answerQuestion: vi.fn(),
      pending: (tid?: string) =>
        !tid || tid === "t-1"
          ? [
              P.PendingApproval.parse({
                approvalId: "APP-1",
                threadId: "t-1",
                createdAt: STAMP,
                title: "Exec",
                kind: "exec",
                rawInput: {},
                options: [
                  { optionId: "1", name: "Allow once", kind: "allow_once" },
                  { optionId: "2", name: "Reject once", kind: "reject_once" },
                ],
              }),
            ]
          : [],
      resolve: (threadId: string, approvalId: string, answer: P.ResolveApprovalRequest) => {
        resolvedCalls.push({ threadId, approvalId, answer });
        return {};
      },
    },
    nodeConfigs: () => [],
    nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
  };

  return { root, kbDir, store, ledger, ctx, resolvedCalls };
}

describe("Astra R2 Final Regressions · Item 2 Reply Judgment, Legacy 28-Field Compat, Reuse & High-Risk UX", () => {
  it("#1: defers conditional/negative-contradiction typing & buttons ('同意拿到签字后推送', '同意下班后推送', '同意不执行', '同意暂停执行') with 0 calls, while clean '允许发送需求文档' authorizes once", async () => {
    const cases = [
      { id: "c-sign", text: "同意拿到签字后推送" },
      { id: "c-offwork", text: "同意下班后推送" },
      { id: "c-noexec", text: "同意不执行" },
      { id: "c-pause", text: "同意暂停执行" },
    ] as const;

    for (const c of cases) {
      // Typing path
      const typeEnv = makeAuthEnv("r3-1-type-");
      const typeRes = await handleMemoryModule(
        typeEnv.ctx as never,
        makeMemoryReq({ source: "companion", reportDate: DAY, decisionId: "dec-auth-final", kind: "authorize_once", decision: c.text }),
      );
      expect(typeRes.decisionReceipt?.status).toBe("deferred");
      expect(typeRes.decisionReceipt?.userVerbatim).toBe(c.text);
      expect(typeEnv.resolvedCalls).toHaveLength(0);

      // Same-text button path
      const btnEnv = makeAuthEnv("r3-1-btn-", [{ optionId: c.id, label: c.text, decisionText: c.text, kind: "authorize_once" }]);
      const btnRes = await handleMemoryModule(
        btnEnv.ctx as never,
        makeMemoryReq({ source: "companion", reportDate: DAY, decisionId: "dec-auth-final", optionId: c.id, kind: "authorize_once", decision: c.text }),
      );
      expect(btnRes.decisionReceipt?.status).toBe("deferred");
      expect(btnRes.decisionReceipt?.userVerbatim).toBe(c.text);
      expect(btnEnv.resolvedCalls).toHaveLength(0);
    }

    // [旧预期：无 resolution 字段的按钮 "允许发送需求文档" 直接 authorized_once 并调 resolve → 新预期：无显式 resolution 的按钮保守 deferred 且 0 次调用；显式带 resolution: "confirmed" 的按钮才 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const okEnv = makeAuthEnv("r3-1-ok-");
    const okRes = await handleMemoryModule(
      okEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-auth-final",
        optionId: "opt-send-doc",
        kind: "authorize_once",
        decision: "允许发送需求文档",
      }),
    );
    expect(okRes.decisionReceipt?.status).toBe("deferred");
    expect(okEnv.resolvedCalls).toHaveLength(0);

    // Explicit structured resolution: "confirmed" button authorizes once
    const confirmedEnv = makeAuthEnv("r3-1-ok-confirmed-", [
      { optionId: "opt-send-doc-confirmed", label: "允许发送需求文档", decisionText: "允许发送需求文档", kind: "authorize_once", resolution: "confirmed" },
    ]);
    const confirmedRes = await handleMemoryModule(
      confirmedEnv.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-auth-final",
        optionId: "opt-send-doc-confirmed",
        kind: "authorize_once",
        resolution: "confirmed",
        decision: "允许发送需求文档",
      }),
    );
    expect(confirmedRes.decisionReceipt?.status).toBe("authorized_once");
    expect(confirmedEnv.resolvedCalls).toEqual([{ threadId: "t-1", approvalId: "APP-1", answer: { optionId: "1" } }]);
  });

  it("#2: same decisionId + SAME threadId with changed approvalId (APP-A -> APP-B) and legacy 28-field undelivered receipt executes 0 allow calls on APP-B when rejecting; 0.3.8 writeback preserves real sourceItemId + sourceApprovalId", async () => {
    // Part A: Same decisionId + SAME threadId ("t-same"), old 9882001 28-field undelivered authorized_once receipt (no sourceApprovalId), new card binds APP-B -> user clicks/types "拒绝"
    {
      const { root, kbDir, store, ledger } = makeTmpKb("r3-2a-");
      const legacyLedger = Legacy9882001LedgerDocSchema.parse({
        schemaVersion: 1,
        updatedAt: "2026-12-15T08:00:00.000Z",
        receipts: {
          "dec-same-thread": {
            decisionId: "dec-same-thread",
            status: "authorized_once",
            resolution: "confirmed",
            decisionText: "仅允许本次推送",
            sourceThreadId: "t-same",
            decidedAt: "2026-12-15T08:05:00.000Z",
          },
        },
      });
      fs.writeFileSync(path.join(kbDir, MORNING_DECISIONS_LEDGER_REL), JSON.stringify(legacyLedger, null, 2), "utf8");

      const newComp = P.MorningCompanion.parse({
        schemaVersion: 1,
        date: DAY,
        finalizedAt: `${DAY}T08:00:00+08:00`,
        editorModel: "gpt-6.3-astra[high]",
        featuredDecisions: [
          {
            decisionId: "dec-same-thread",
            category: "authorize_once",
            title: "同线程新审批 APP-B",
            summary: "仅限本次",
            options: [
              { optionId: "allow-b", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" },
              { optionId: "deny-b", label: "拒绝", decisionText: "拒绝", kind: "authorize_once", resolution: "rejected" },
            ],
            locator: { projectName: "社交棋", threadId: "t-same", approvalId: "APP-B" },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      });
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(newComp, null, 2), "utf8");

      const calls: Array<{ threadId: string; approvalId: string; answer: P.ResolveApprovalRequest }> = [];
      const ctx = {
        dir: root,
        machine: { machineId: "local" },
        db: { thread: () => ({ archived: false }), projects: () => [] },
        store: { read: () => [] },
        memory: store,
        ledger,
        publishMemory: vi.fn(),
        engine: {
          pendingQuestion: () => null,
          answerQuestion: vi.fn(),
          pending: () => [
            P.PendingApproval.parse({
              approvalId: "APP-B",
              threadId: "t-same",
              createdAt: STAMP,
              title: "Push B",
              kind: "exec",
              rawInput: {},
              options: [
                { optionId: "1", name: "Allow once", kind: "allow_once" },
                { optionId: "2", name: "Reject once", kind: "reject_once" },
              ],
            }),
          ],
          resolve: (threadId: string, approvalId: string, answer: P.ResolveApprovalRequest) => {
            calls.push({ threadId, approvalId, answer });
            return {};
          },
        },
        nodeConfigs: () => [],
        nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
      };

      const res = await handleMemoryModule(
        ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-same-thread",
          kind: "authorize_once",
          decision: "拒绝",
        }),
      );
      expect(res.decisionReceipt?.resolution).toBe("rejected");
      expect(calls.filter((c) => c.approvalId === "APP-B" && c.answer.optionId === "1")).toHaveLength(0);
      expect(calls).toEqual([{ threadId: "t-same", approvalId: "APP-B", answer: { optionId: "2" } }]);
    }

    // Part B: New receipt with real sourceItemId + sourceApprovalId survives 9882001 28-field 0.3.8 writeback roundtrip
    {
      const { kbDir, store, ledger } = makeTmpKb("r3-2b-");
      const comp = P.MorningCompanion.parse({
        schemaVersion: 1,
        date: DAY,
        finalizedAt: `${DAY}T08:00:00+08:00`,
        editorModel: "gpt-6.3-astra[high]",
        featuredDecisions: [
          {
            decisionId: "dec-real-item",
            category: "authorize_once",
            title: "带真实 itemId 审批",
            summary: "s",
            options: [{ optionId: "allow-x", label: "仅允许本次推送", decisionText: "仅允许本次推送", kind: "authorize_once", resolution: "confirmed" }],
            locator: { projectName: "社交棋", threadId: "t-x", itemId: "item-real-99", approvalId: "APP-X" },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      });
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n- ok`, "utf8");
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(comp, null, 2), "utf8");

      const svc = new MorningService(store, ledger);
      const out = svc.decide(
        P.MorningDecideRequest.parse({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-real-item",
          optionId: "allow-x",
          kind: "authorize_once",
          decision: "仅允许本次推送",
        }),
      );
      expect(out.decisionReceipt?.sourceItemId).toBe("item-real-99");
      expect(out.decisionReceipt?.sourceApprovalId).toBe("APP-X");

      // Parse & write back using strict 9882001 28-field schema (strips sourceApprovalId)
      const rawBefore = store.readOptional(MORNING_DECISIONS_LEDGER_REL)!;
      const rewrittenBy038 = Legacy9882001LedgerDocSchema.parse(JSON.parse(rawBefore));
      fs.writeFileSync(path.join(kbDir, MORNING_DECISIONS_LEDGER_REL), JSON.stringify(rewrittenBy038, null, 2) + "\n", "utf8");

      const reloaded = readMorningDecisionReceipts(store)["dec-real-item"];
      expect(reloaded?.sourceItemId).toBe("item-real-99");
      expect(reloaded?.sourceApprovalId).toBe("APP-X");
    }
  });

  it("#3: (1) reusing decisionId for newer deferred item B surfaces status='deferred' + B verbatim on getMorningReport; (2) late updateReceiptThreadDelivery from older decision A does not overwrite B", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-12-15T08:00:00.000Z"));

    const { kbDir, store, ledger } = makeTmpKb("r3-3-");
    const dayA = "2026-12-15";
    const dayB = "2026-12-16";

    const compA = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: dayA,
      finalizedAt: `${dayA}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-shared-slot",
          category: "direction",
          title: "旧事项 A",
          summary: "A",
          options: [{ optionId: "opt-a", label: "选A", decisionText: "选A", kind: "decide" }],
          locator: { projectName: "项目甲", threadId: "t-old-a" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    const compB = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: dayB,
      finalizedAt: `${dayB}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-shared-slot",
          category: "direction",
          title: "新事项 B",
          summary: "B",
          options: [{ optionId: "opt-b", label: "选B", decisionText: "选B", kind: "decide" }],
          locator: { projectName: "项目乙", threadId: "t-new-b" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${dayA}.md`), `# ${dayA}\n\n- A`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${dayA}.companion.json`), JSON.stringify(compA, null, 2), "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${dayB}.md`), `# ${dayB}\n\n- B`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${dayB}.companion.json`), JSON.stringify(compB, null, 2), "utf8");

    const svc = new MorningService(store, ledger);
    const outA = svc.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: dayA,
        decisionId: "dec-shared-slot",
        optionId: "opt-a",
        decision: "选A",
      }),
    );
    expect(outA.decisionReceipt?.status).toBe("decided");
    const oldChangeId = outA.changeId;
    const oldDecidedAt = outA.decisionReceipt!.decidedAt;

    // Next day: item B reuses dec-shared-slot and submits deferred
    vi.setSystemTime(new Date("2026-12-16T09:00:00.000Z"));
    const verbatimB = "新事项B先等运营给出商品表再说。";
    const outB = svc.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: dayB,
        decisionId: "dec-shared-slot",
        resolution: "deferred",
        decision: verbatimB,
      }),
    );
    expect(outB.decisionReceipt?.status).toBe("deferred");

    // 1) Reload report for dayB -> decisionReceipts['dec-shared-slot'] MUST be B's deferred state (not undefined, not old A)
    const reportB = svc.report(dayB);
    expect(reportB.decisionReceipts?.["dec-shared-slot"]?.status).toBe("deferred");
    expect(reportB.decisionReceipts?.["dec-shared-slot"]?.userVerbatim).toBe(verbatimB);

    // 2) Late threadDelivery callback from old A returns undefined and does NOT overwrite B
    const lateUpdate = updateReceiptThreadDelivery(
      store,
      "dec-shared-slot",
      { attempted: true, delivered: true, deliveryKind: "question_answer", threadId: "t-old-a" },
      oldChangeId,
      oldDecidedAt,
    );
    expect(lateUpdate).toBeUndefined();
    const reportAfterLate = svc.report(dayB);
    expect(reportAfterLate.decisionReceipts?.["dec-shared-slot"]?.status).toBe("deferred");
    expect(reportAfterLate.decisionReceipts?.["dec-shared-slot"]?.userVerbatim).toBe(verbatimB);
    expect(reportAfterLate.decisionReceipts?.["dec-shared-slot"]?.threadDelivery).toBeUndefined();
  });

  it("polish: high-risk MorningStageItem sends conditional instruction directly without pre-opening confirm dialog, and opens confirm dialog once only on 428/409 HIGH_RISK_CONFIRM_REQUIRED", async () => {
    // [旧预期：MorningDecisionCard 点击条件高危选项不预弹确认框、仅在后端返回 409 HIGH_RISK_CONFIRM_REQUIRED 时弹确认框并带 highRiskConfirmed=true 重提 → 新预期：v0.3.25 升级为 MorningStageItem + 行内预测批注走 instructMorningItem，同样不预弹高危确认框，仅在后端返回 428/409 HIGH_RISK_CONFIRM_REQUIRED 时原地弹出一次确认条并带 highRiskConfirmed=true 重提 → 依据：v0.3.25 晨报重构]
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => { root.unmount(); });
      host.remove();
      vi.unstubAllGlobals();
    });

    const instructSpy = vi
      .spyOn(workbenchStore, "instructMorningItem")
      .mockResolvedValueOnce({
        decisionId: "dec-hr-polish",
        changeId: "c1",
        auditId: "a1",
        routedAction: "defer",
        routedSummary: "已暂缓",
        receipt: { auditId: "a1", action: "instruct_morning_item", summary: "ok", undoable: false },
        decisionReceipt: {
          decisionId: "dec-hr-polish",
          status: "deferred",
          resolution: "deferred",
          decisionText: "同意推送听主管命令",
          ownerVerbatim: "同意推送听主管命令",
          decidedAt: STAMP,
        },
      } as never)
      .mockRejectedValueOnce(
        Object.assign(new Error("该单次授权涉及费用或高风险操作，需先明确确认风险后再提交"), {
          status: 428,
          code: "HIGH_RISK_CONFIRM_REQUIRED",
        }),
      )
      .mockResolvedValueOnce({
        decisionId: "dec-hr-polish",
        changeId: "c2",
        auditId: "a2",
        routedAction: "authorize_once",
        routedSummary: "已批准本次授权",
        receipt: { auditId: "a2", action: "instruct_morning_item", summary: "ok", undoable: false },
        decisionReceipt: {
          decisionId: "dec-hr-polish",
          status: "authorized_once",
          resolution: "confirmed",
          decisionText: "仅允许本次推送",
          ownerVerbatim: "仅允许本次推送",
          decidedAt: STAMP,
        },
      } as never);
    onTestFinished(() => instructSpy.mockRestore());

    const decision = P.MorningCompanionDecision.parse({
      decisionId: "dec-hr-polish",
      category: "authorize_once",
      title: "高风险推送",
      summary: "测试行内批注直通与 428 二次确认",
      options: [],
      locator: { projectName: "社交棋", threadId: "t-hr", approvalId: "APP-HR" },
    });
    const entry: MorningStageEntry = {
      num: 1,
      decisionId: decision.decisionId,
      tier: "p2",
      source: "companion",
      projectName: "社交棋",
      projectCardPath: null,
      tagText: "社交棋 · 单次授权",
      title: decision.title,
      body: decision.summary,
      advice: "建议确认影响范围后放行",
      predictedInstruction: "同意推送听主管命令",
      extraLink: null,
      evidence: [],
      decision,
    };

    const renderItem = (predicted = "同意推送听主管命令") =>
      h(MorningStageItem, {
        reportNodeId: "local",
        reportDate: DAY,
        entry: { ...entry, predictedInstruction: predicted },
        isAnnotating: true,
        onToggleAnnotator: vi.fn(),
        onCloseAnnotator: vi.fn(),
        onSettled: vi.fn(),
      });

    await act(async () => {
      root.render(renderItem("同意推送听主管命令"));
    });

    // 1) Conditional text hits backend directly, returns deferred, NEVER shows confirm box
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
    });
    expect(instructSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeNull();

    // 2) Clean high-risk allow hits 428 HIGH_RISK_CONFIRM_REQUIRED -> opens confirm box once -> confirm submits highRiskConfirmed=true
    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "仅允许本次推送");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click();
    });
    expect(instructSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="morning-high-risk-confirm"]')).toBeTruthy();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="morning-high-risk-confirm-btn"]')!.click();
    });
    expect(instructSpy).toHaveBeenCalledTimes(3);
    expect(instructSpy).toHaveBeenLastCalledWith(
      "local",
      expect.objectContaining({ instructionText: "仅允许本次推送", highRiskConfirmed: true }),
    );
  });
});
