import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { startLennySessionProxy } from "../src/kernel/agent/lennySessionProxy";
import { hasReasoningFingerprint, reasoningSessionKey, rememberUpstreamReasoning } from "../src/account-gateway/reasoningFingerprintCache";
import { hasDeliverablePayload, isRetryableStreamError } from "../src/account-gateway/welfareLaborStreamState";
import {
  classifyApiKeyUpstreamFailure,
  clearWelfarePoolRuntimeStateForTests,
  getApiKeyCooldownUntilMs,
  isWelfareModelUnsupported,
  welfareConsecutiveFailures,
} from "../src/account-gateway/welfareLaborPool";
import { isNativeAuthFailure, NativeAdapters } from "../src/account-gateway/nativeAdapters";
import type { AccountVault } from "../src/account-gateway/accountVault";
import { handleMorningInstruct, parseMorningInstructionIntent } from "../src/kernel/memory/morningInstructionRouter";
import {
  classifyAuthorizeOnceFreeText,
  hasAuthorizeNegation,
  isUnambiguousAuthorizeOnceApproval,
  isUnambiguousAuthorizeOnceRejection,
  resolveArtifactKindDecision,
} from "../src/kernel/memory/decisionHelpers";
import { localDay, readMorningDecisionsLedgerDoc, updateReceiptFollowUp } from "../src/kernel/memory/decisionCoordinator";
import {
  dispatchIdToRequestUuid,
  handleMorningDecisionFollowUp,
  reconcileQueuedMorningFollowUps,
  writeBackMorningFollowUpState,
} from "../src/kernel/memory/decisionFollowUp";
import { enrichMorningMissingSources } from "../src/kernel/memory/morningMissingSources";
import { IndexDb } from "../src/kernel/db";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MorningService } from "../src/kernel/memory/morningReport";
import { MorningCompanion, MorningCompanionDecision, type MorningMissingSource } from "../src/shared/contracts/morningCompanion";
import * as P from "../src/shared/protocol";
import type { KernelContext } from "../src/kernel/modules/context";
import { markUndelivered } from "../src/kernel/agent/queueJournal";
import {
  collectMondayEvolutionPromptLines,
  listReworkEvolution,
  markMondayEvolutionProposalsDelivered,
  recordReworkOccurrence,
  resolveEvolutionDecision,
} from "../src/kernel/evolution/reworkEvolution";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { readPureLaborTurnSummary } from "../src/kernel/usage/requestLedger";
import { readBoundedBotMemoryBlock } from "../src/kernel/bots/botContextBuilder";

const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.3.28 W1 R2 counterexample regressions", () => {
  it("R2-B9 + Holistic G1 + Astra R1: full-sentence authorize_once keeps all 8 counterexamples pending confirm without approve/reject/defer, preserves positive review & reject & accept-hold-publish", async () => {
    const eightCounterexamples = [
      "我没说过这件事可以放行",
      "我撤销之前的批准",
      "我收回刚才的同意",
      "等财务核完账我才同意",
      "同意须经财务签字后生效",
      "同意书还在审核中",
      "同意的话会怎样",
      "如果财务不同意怎么办",
    ];
    for (const phrase of [...eightCounterexamples, "我没同意", "我没有批准", "我没允许你这么做"]) {
      expect(isUnambiguousAuthorizeOnceApproval(phrase), phrase).toBe(false);
      expect(isUnambiguousAuthorizeOnceRejection(phrase), phrase).toBe(false);
      const act = parseMorningInstructionIntent(phrase, "instruct", { category: "authorize_once" });
      expect(act, phrase).toBe("proceed");
    }
    expect(hasAuthorizeNegation("我没同意")).toBe(true);
    for (const rejPhrase of ["不同意", "不要放行", "禁止放行"]) {
      expect(isUnambiguousAuthorizeOnceRejection(rejPhrase), rejPhrase).toBe(true);
      expect(parseMorningInstructionIntent(rejPhrase, "instruct", { category: "authorize_once" }), rejPhrase).toBe("rework");
      expect(classifyAuthorizeOnceFreeText(rejPhrase), rejPhrase).toBe("rejected");
    }
    for (const okPhrase of ["同意本次临时扩容放行", "同意", "批准", "放行", "允许", "允许一次", "同意放行", "仅允许本次写入预览说明文件 note.md"]) {
      expect(isUnambiguousAuthorizeOnceApproval(okPhrase), okPhrase).toBe(true);
      expect(parseMorningInstructionIntent(okPhrase, "instruct", { category: "authorize_once" }), okPhrase).toBe("authorize_once");
    }
    for (const badColloquial of ["不能发", "别执行", "不发"]) {
      expect(classifyAuthorizeOnceFreeText(badColloquial), badColloquial).toBe("deferred");
    }
    const r2FourCounterexamples = [
      "同意本次扩容有何影响",
      "同意本次扩容取决于预算",
      "同意本次只查看日志",
      "不同意本次扩容有何影响",
    ];
    for (const phrase of r2FourCounterexamples) {
      expect(isUnambiguousAuthorizeOnceApproval(phrase), phrase).toBe(false);
      expect(isUnambiguousAuthorizeOnceRejection(phrase), phrase).toBe(false);
      expect(parseMorningInstructionIntent(phrase, "instruct", { category: "authorize_once" }), phrase).toBe("proceed");
    }
    for (const pos of ["全都可以发", "没问题，全都可以发", "特别好，全都可以发", "这四条都不错", "不错", "特别好"]) {
      expect(isUnambiguousAuthorizeOnceApproval(pos), pos).toBe(false);
      const r = resolveArtifactKindDecision({ kind: "accept_artifact", decision: pos, userVerbatim: pos }, false);
      expect(r.recordReviewOpinion).toBe(true);
      expect(r.deferFreeText).toBeUndefined();
    }
    expect(resolveArtifactKindDecision({ kind: "accept_artifact", decision: "先放放", userVerbatim: "先放放" }, false).deferFreeText).toBe(true);

    // End-to-end handleMorningInstruct verification on real authorize_once & accept_artifact cards
    const root = mkTmp("syn-g1-auth-");
    const dataDir = path.join(root, "data");
    const kbDir = path.join(root, "kb");
    const today = localDay(new Date());
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 订单调度\n\n## 结束\n");
    fs.writeFileSync(path.join(kbDir, "项目卡-订单调度.md"), "# 订单调度\n\n## 关键决定\n");
    fs.writeFileSync(path.join(kbDir, `晨报/${today}.md`), `# ${today} 晨报\n`);
    const makeAuthCard = (decisionId: string, withRejectOption = true, highRisk = false) =>
      MorningCompanionDecision.parse({
        decisionId,
        category: "authorize_once",
        priorityTier: "p1",
        title: "临时扩容放行审批",
        summary: "待本人确认",
        options: [
          { optionId: "opt-allow", label: "同意本次临时扩容放行", decisionText: "同意本次临时扩容放行", kind: "authorize_once", resolution: "confirmed", ...(highRisk ? { requiresHighRiskConfirm: true } : {}) },
          ...(withRejectOption ? [{ optionId: "opt-deny", label: "拒绝", decisionText: "拒绝", kind: "authorize_once", resolution: "rejected" }] : []),
        ],
        locator: { projectName: "订单调度", projectCardPath: "项目卡-订单调度.md", approvalId: `appr-${decisionId}` },
      });
    const dualAuthCard = MorningCompanionDecision.parse({
      decisionId: "auth-dual-opt",
      category: "authorize_once",
      priorityTier: "p1",
      title: "双选项单次授权",
      summary: "待本人指定具体动作",
      options: [
        { optionId: "opt-push", label: "仅允许本次推送至远端仓库", decisionText: "仅允许本次推送至远端仓库", kind: "authorize_once", resolution: "confirmed" },
        { optionId: "opt-report", label: "仅允许本次生成测试报告", decisionText: "仅允许本次生成测试报告", kind: "authorize_once", resolution: "confirmed" },
        { optionId: "opt-deny", label: "拒绝", decisionText: "拒绝", kind: "authorize_once", resolution: "rejected" },
      ],
      locator: { projectName: "订单调度", projectCardPath: "项目卡-订单调度.md", approvalId: "appr-auth-dual-opt" },
    });
    const artCard = MorningCompanionDecision.parse({
      decisionId: "art-accept-hold",
      category: "accept_artifact",
      priorityTier: "p1",
      title: "样片验收",
      summary: "请验收",
      options: [],
      locator: { projectName: "订单调度", projectCardPath: "项目卡-订单调度.md" },
    });
    fs.writeFileSync(
      path.join(kbDir, `晨报/${today}.companion.json`),
      JSON.stringify(MorningCompanion.parse({
        schemaVersion: 1, date: today, finalizedAt: `${today}T08:00:00+08:00`, editorModel: "test",
        featuredDecisions: [
          makeAuthCard("auth-counter", true),
          makeAuthCard("auth-ok", true),
          makeAuthCard("auth-hr", true, true),
          makeAuthCard("auth-rej-with", true),
          makeAuthCard("auth-rej-no-opt", false),
          makeAuthCard("auth-hold-pub", true),
          dualAuthCard,
          artCard,
        ],
        highlights: [], missingSources: [], projectBriefCount: 1,
      }), null, 2),
    );
    const db = new IndexDb(dataDir);
    const memory = new MarkdownStore(dataDir, kbDir);
    const ledger = new LedgerStore(memory);
    const morning = new MorningService(memory, ledger);
    const resolveApproval = vi.fn();
    const sendBot = vi.fn();
    const ctx = {
      dir: dataDir, db, memory, ledger, publishMemory: vi.fn(),
      machine: { machineId: "local", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      nodeConfigs: () => [], nodeStatus: async () => ({ nodes: [] }),
      bots: { list: () => [], sendMessage: sendBot },
      engine: { pending: () => [], pendingQuestion: () => null, resolve: resolveApproval, answerQuestion: vi.fn() },
    } as unknown as KernelContext;
    try {
      for (const phrase of [...eightCounterexamples, ...r2FourCounterexamples]) {
        const res = await handleMorningInstruct(
          ctx,
          { decisionId: "auth-counter", instructionText: phrase, reportDate: today, mode: "instruct", source: "companion" },
          { morning, callerCanAuthorize: true, gavelApproved: false },
        );
        expect(res.routedAction, phrase).toBe("proceed");
        expect(res.decisionReceipt, phrase).toBeUndefined();
        expect(res.followUp?.phase, phrase).toBe("awaiting_confirmation");
        expect(res.routedSummary, phrase).toContain("保留原授权卡");
      }
      expect(readMorningDecisionsLedgerDoc(memory).receipts["auth-counter"]).toBeUndefined();
      expect(readMorningDecisionsLedgerDoc(memory).deferredNotes?.["auth-counter"]).toBeUndefined();
      expect(resolveApproval).not.toHaveBeenCalled();

      // Astra R2 dual-confirmed-option guard: generic "同意" keeps card pending confirm; explicit option hits exact option (never defaults to first)
      for (const ambigDual of ["同意", "同意放行", "同意本次扩容"]) {
        const resDualAmbig = await handleMorningInstruct(
          ctx,
          { decisionId: "auth-dual-opt", instructionText: ambigDual, reportDate: today, mode: "instruct", source: "companion" },
          { morning, callerCanAuthorize: true, gavelApproved: false },
        );
        expect(resDualAmbig.routedAction, ambigDual).toBe("proceed");
        expect(resDualAmbig.decisionReceipt, ambigDual).toBeUndefined();
        expect(resDualAmbig.followUp?.phase, ambigDual).toBe("awaiting_confirmation");
        expect(resDualAmbig.routedSummary, ambigDual).toContain("保留原授权卡");
      }
      expect(readMorningDecisionsLedgerDoc(memory).receipts["auth-dual-opt"]).toBeUndefined();
      const resDualExact = await handleMorningInstruct(
        ctx,
        { decisionId: "auth-dual-opt", instructionText: "仅允许本次生成测试报告", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(resDualExact.routedAction).toBe("authorize_once");
      expect(resDualExact.decisionReceipt?.status).toBe("authorized_once");
      expect(resDualExact.decisionReceipt?.optionId).toBe("opt-report");
      expect(resDualExact.decisionReceipt?.decisionText).toBe("仅允许本次生成测试报告");

      // Coordinator-level guard: confirmed/rejected optionId + non-matching verbatim MUST NOT confirm or reject
      for (const badApprove of ["我撤销之前的批准", "同意须经财务签字后生效", "同意书还在审核中", "同意的话会怎样"]) {
        const coordGuard = morning.decide(P.MorningDecideRequest.parse({
          decisionId: "auth-counter", reportDate: today, source: "companion",
          optionId: "opt-allow", kind: "authorize_once", decision: "同意本次临时扩容放行",
          userVerbatim: badApprove,
        }), undefined, { callerCanAuthorize: true, gavelApproved: true });
        expect(coordGuard.decisionReceipt?.status, badApprove).not.toBe("authorized_once");
      }
      const coordDenyGuard = morning.decide(P.MorningDecideRequest.parse({
        decisionId: "auth-counter", reportDate: today, source: "companion",
        optionId: "opt-deny", kind: "authorize_once", decision: "拒绝",
        userVerbatim: "如果财务不同意怎么办",
      }), undefined, { callerCanAuthorize: true, gavelApproved: true });
      expect(coordDenyGuard.decisionReceipt?.resolution).not.toBe("rejected");

      // High-risk 428 and callerCanAuthorize 403 preserved
      await expect(handleMorningInstruct(
        ctx,
        { decisionId: "auth-hr", instructionText: "同意本次临时扩容放行", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: false, gavelApproved: true },
      )).rejects.toThrow(/仅本人/);
      await expect(handleMorningInstruct(
        ctx,
        { decisionId: "auth-hr", instructionText: "同意本次临时扩容放行", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      )).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });

      // Clean positive approval succeeds
      const okRes = await handleMorningInstruct(
        ctx,
        { decisionId: "auth-ok", instructionText: "同意本次临时扩容放行", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(okRes.routedAction).toBe("authorize_once");
      expect(okRes.decisionReceipt?.status).toBe("authorized_once");

      // Explicit rejection with & without reject option
      const rejWith = await handleMorningInstruct(
        ctx,
        { decisionId: "auth-rej-with", instructionText: "不同意", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(rejWith.routedAction).toBe("rework");
      expect(rejWith.decisionReceipt?.resolution).toBe("rejected");
      expect(rejWith.decisionReceipt?.status).not.toBe("authorized_once");

      const rejNoOpt = await handleMorningInstruct(
        ctx,
        { decisionId: "auth-rej-no-opt", instructionText: "不同意", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(rejNoOpt.routedAction).toBe("rework");
      expect(rejNoOpt.decisionReceipt?.resolution).toBe("rejected");
      expect(rejNoOpt.decisionReceipt?.status).not.toBe("authorized_once");

      // "验收通过，但是先别发": accepts artifact record-only (zero publish dispatch), and NEVER authorizes publish card
      const artHold = await handleMorningInstruct(
        ctx,
        { decisionId: "art-accept-hold", instructionText: "验收通过，但是先别发", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(artHold.decisionReceipt?.status).toBe("artifact_accepted");
      expect(artHold.followUp?.phase).toBe("recorded");
      expect(artHold.decisionReceipt?.scopeNote).toContain("对外发布");
      expect(sendBot).not.toHaveBeenCalled();

      const authHold = await handleMorningInstruct(
        ctx,
        { decisionId: "auth-hold-pub", instructionText: "验收通过，但是先别发", reportDate: today, mode: "instruct", source: "companion" },
        { morning, callerCanAuthorize: true, gavelApproved: false },
      );
      expect(authHold.routedAction).not.toBe("authorize_once");
      expect(authHold.decisionReceipt).toBeUndefined();
      expect(authHold.followUp?.phase).toBe("awaiting_confirmation");
    } finally {
      db.sql.close();
    }
  });

  it("R2-B10: NativeAdapters.renew treats bare empty-body HTTP 401 as transient across Codex, Cursor, and Factory", async () => {
    const dir = mkTmp("syn-r2-b10-");
    const store = new Map<string, Record<string, unknown>>([
      ["codex:codex-a", { access: "tok-c", refresh: "ref-c", expires: Date.now() - 60_000 }],
      ["cursor:cursor-a", { apiKey: "cur_key_1234567890", access: "tok-cur", expires: Date.now() - 60_000 }],
      ["factory:factory-a", { access: "tok-f", refresh: "ref-f", expires: Date.now() - 60_000 }],
    ]);
    const accounts = [
      { provider: "codex", accountId: "codex-a", on: true, held: false },
      { provider: "cursor", accountId: "cursor-a", on: true, held: false },
      { provider: "factory", accountId: "factory-a", on: true, held: false },
    ];
    const vault = {
      paths: { dataDir: dir, stateDir: dir, lennyHome: dir, configHome: dir },
      getAuth: (provider: string, accountId: string) => store.get(`${provider}:${accountId}`),
      getAccountAuthWithEpoch: (provider: string, accountId: string) => {
        const auth = store.get(`${provider}:${accountId}`);
        return auth ? { auth, authEpoch: 1, updatedAt: new Date().toISOString() } : undefined;
      },
      setAuth: (provider: string, accountId: string, next: Record<string, unknown>) => store.set(`${provider}:${accountId}`, next),
      beginAuthOp: () => ({ opId: "op1", authEpoch: 1 }),
      commitAuthOp: () => undefined,
      cancelAuthOp: () => undefined,
      owner: () => "syn-gateway",
      list: () => accounts,
    } as unknown as AccountVault;

    let bareCalls = 0;
    const bare401Fetch: typeof fetch = async () => {
      bareCalls++;
      return new Response("", { status: 401 });
    };
    const adapters = new NativeAdapters(vault, { lennyHome: dir, fetch: bare401Fetch, timeoutMs: 2_000 });

    for (const [provider, accountId] of [["codex", "codex-a"], ["cursor", "cursor-a"], ["factory", "factory-a"]] as const) {
      let caught: unknown;
      try {
        await adapters.renew(provider, accountId);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect(isNativeAuthFailure(caught)).toBe(false);
    }
    expect(bareCalls).toBe(3);

    let permCalls = 0;
    const invalidGrantFetch: typeof fetch = async () => {
      permCalls++;
      return new Response(JSON.stringify({ error: "invalid_grant", code: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    };
    const adaptersPerm = new NativeAdapters(vault, { lennyHome: dir, fetch: invalidGrantFetch, timeoutMs: 2_000 });
    for (const [provider, accountId] of [["codex", "codex-a"], ["cursor", "cursor-a"], ["factory", "factory-a"]] as const) {
      let caught: unknown;
      try {
        await adaptersPerm.renew(provider, accountId);
      } catch (err) {
        caught = err;
      }
      expect(isNativeAuthFailure(caught)).toBe(true);
    }
    expect(permCalls).toBe(3);
  });

  it("R2-B2 & R2-B4: empty assistant message does not lock candidate; 400 invalid parameter never fails over", () => {
    const emptyMsgAdded = {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_1", type: "message", status: "in_progress", role: "assistant", content: [] },
    };
    expect(hasDeliverablePayload(emptyMsgAdded, "response.output_item.added", "openai-responses")).toBe(false);

    const nonEmptyMsgDone = {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    };
    expect(hasDeliverablePayload(nonEmptyMsgDone, "response.output_item.done", "openai-responses")).toBe(true);

    // Astra R1: whitespace-only text deltas/parts/completed payloads are NOT substantive output
    expect(hasDeliverablePayload({ type: "response.output_text.delta", delta: "   \n\t  " }, "response.output_text.delta", "openai-responses")).toBe(false);
    expect(hasDeliverablePayload({ type: "response.output_text.done", text: "   \n  " }, "response.output_text.done", "openai-responses")).toBe(false);
    expect(hasDeliverablePayload({
      type: "response.completed",
      response: { id: "r_ws", status: "completed", output: [{ id: "m_ws", type: "message", content: [{ type: "output_text", text: "  \n " }] }] },
    }, "response.completed", "openai-responses")).toBe(false);
    expect(hasDeliverablePayload({ choices: [{ delta: { content: "   \n" } }] }, "", "openai-completions")).toBe(false);
    expect(hasDeliverablePayload({ type: "content_block_delta", delta: { type: "text_delta", text: "   " } }, "content_block_delta", "anthropic-messages")).toBe(false);

    const toolAdded = {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "fc_1", type: "function_call", name: "shell", arguments: "" },
    };
    expect(hasDeliverablePayload(toolAdded, "response.output_item.added", "openai-responses")).toBe(true);

    const paramErr = { status: 400, code: "invalid_request_error", type: "invalid_request_error", message: "This model has an invalid parameter" };
    expect(isRetryableStreamError(paramErr)).toBe(false);
    const classified = classifyApiKeyUpstreamFailure({
      status: 400,
      upstreamCode: "invalid_request_error",
      errorType: "invalid_request_error",
      errorText: "This model has an invalid parameter",
      rawBody: "This model has an invalid parameter",
      protocol: "openai-responses",
    });
    expect(classified.retryable).toBe(false);
    expect(classified.penalize).toBe(false);
    expect(classified.modelNotFound).toBe(false);
    expect(classified.clientBadRequest).toBe(true);

    // Holistic G4: omitting HTTP numeric status MUST yield the exact same clientBadRequest verdict (no 404/modelNotFound penalty)
    const paramErrNoStatus = { code: "invalid_request_error", type: "invalid_request_error", message: "This model has an invalid parameter" };
    expect(isRetryableStreamError(paramErrNoStatus)).toBe(false);
    const classifiedNoStatus = classifyApiKeyUpstreamFailure({
      upstreamCode: "invalid_request_error",
      errorType: "invalid_request_error",
      errorText: "This model has an invalid parameter",
      rawBody: "This model has an invalid parameter",
      protocol: "openai-responses",
    });
    expect(classifiedNoStatus).toMatchObject({
      effectiveStatus: 400,
      clientBadRequest: true,
      modelNotFound: false,
      retryable: false,
      penalize: false,
    });
    // Explicit structured model_not_found code still wins over type="invalid_request_error"
    const modelNotFoundNoStatus = classifyApiKeyUpstreamFailure({
      upstreamCode: "model_not_found",
      errorType: "invalid_request_error",
      errorText: "The model gpt-6-astra does not exist",
      protocol: "openai-responses",
    });
    expect(modelNotFoundNoStatus).toMatchObject({
      effectiveStatus: 404,
      modelNotFound: true,
      retryable: true,
      penalize: true,
    });
  });

  it("R2-B8: cross-project proposal freezes gather-time members even if Project C is added during editing", () => {
    const dir = mkTmp("syn-r2-b8-");
    const monday = "2027-01-04";
    const nowMs = Date.parse("2027-01-04T08:00:00Z");

    recordReworkOccurrence(dir, {
      issueKey: "proj-a:freeze-key",
      projectId: "proj-a",
      projectName: "项目甲",
      title: "跨项目规则",
      summary: "禁止越权",
      sourceKind: "owner_quote",
      threadId: "t-a",
      itemId: "i-a",
      ownerQuote: "以后都不许跳过验收",
      at: "2027-01-03T10:00:00Z",
    });
    recordReworkOccurrence(dir, {
      issueKey: "proj-b:freeze-key",
      projectId: "proj-b",
      projectName: "项目乙",
      title: "跨项目规则",
      summary: "禁止越权",
      sourceKind: "owner_quote",
      threadId: "t-b",
      itemId: "i-b",
      ownerQuote: "千万别跳过验收直接发",
      at: "2027-01-03T11:00:00Z",
    });

    const gathered = collectMondayEvolutionPromptLines(dir, { day: monday, nowMs, isMonday: true });
    expect(gathered.crossProjectSnapshots).toHaveLength(1);
    const snap = gathered.crossProjectSnapshots[0]!;
    expect(snap.memberIssueKeys).toEqual(["proj-a:freeze-key", "proj-b:freeze-key"]);

    // Project C arrives during morning editor execution BEFORE delivery registration
    recordReworkOccurrence(dir, {
      issueKey: "proj-c:freeze-key",
      projectId: "proj-c",
      projectName: "项目丙",
      title: "跨项目规则",
      summary: "禁止越权",
      sourceKind: "owner_quote",
      threadId: "t-c",
      itemId: "i-c",
      ownerQuote: "不要跳过验收步骤",
      at: "2027-01-04T07:55:00Z",
    });

    markMondayEvolutionProposalsDelivered(dir, gathered.deliveredIssueKeys, monday, nowMs, gathered.crossProjectSnapshots);
    resolveEvolutionDecision(dir, { issueKey: snap.issueKey, action: "reject", nowMs: nowMs + 60_000 });

    const ledger = listReworkEvolution(dir, nowMs + 60_000, true);
    expect(ledger.entries.find((e) => e.issueKey === "proj-a:freeze-key")?.status).toBe("archived");
    expect(ledger.entries.find((e) => e.issueKey === "proj-b:freeze-key")?.status).toBe("archived");
    expect(ledger.entries.find((e) => e.issueKey === "proj-c:freeze-key")?.status).toBe("active");
  });

  it("R2-B5 + Holistic G6: legacy cancel attribution verifies turn time-window/identity and keeps unrelated later timeouts as unknown", () => {
    const dir = mkTmp("syn-r2-b5-");
    const route = { source: "apikey:st1", account: "st1", alias: null, why: "apikey-pure-labor-pool", accessMode: "lenny-pool" as const };
    const nowMs = Date.now();
    recordTurn(dir, {
      id: "run-user-stop", turnId: "t-1", threadId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", projectId: "p1",
      entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", durationMs: 1200,
      status: "cancelled", retryCount: 0, cancelReason: "user_stopped",
    }, route, {});
    recordTurn(dir, {
      id: "run-timeout", turnId: "t-2", threadId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", projectId: "p1",
      entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", durationMs: 60000,
      status: "cancelled", retryCount: 0, cancelReason: "caller_timeout", error: "idle timeout waiting for SSE",
    }, route, {});
    // Legacy turn without cancelReason, with thread JSONL idle timeout timestamped inside this turn's window -> callerTimeout
    const legacyTid = "4091359d-626c-47be-ba5a-3f0ae9e6af81";
    fs.mkdirSync(path.join(dir, "threads"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "threads", `${legacyTid}.jsonl`),
      JSON.stringify({
        type: "assistant",
        status: "error",
        createdAt: new Date(nowMs).toISOString(),
        text: "stream disconnected before completion: idle timeout waiting for SSE",
      }) + "\n",
    );
    recordTurn(dir, {
      id: "run-legacy-timeout", turnId: "t-3", threadId: legacyTid, projectId: "p1",
      entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", durationMs: 356000,
      status: "cancelled", retryCount: 0,
    }, route, {});

    // Holistic G6 counterexample 1: earlier manual cancel (no cancelReason) + later unrelated turn timeout at tail -> MUST stay unknown!
    const crossTurnTid = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const earlierAt = new Date(nowMs - 15 * 60_000).toISOString();
    const laterUserAt = new Date(nowMs - 2 * 60_000).toISOString();
    const laterTimeoutAt = new Date(nowMs - 60_000).toISOString();
    fs.writeFileSync(
      path.join(dir, "threads", `${crossTurnTid}.jsonl`),
      [
        JSON.stringify({ type: "user", itemId: "u-1", threadId: crossTurnTid, createdAt: new Date(nowMs - 16 * 60_000).toISOString(), text: "早先任务" }),
        JSON.stringify({ type: "user", itemId: "u-2", threadId: crossTurnTid, createdAt: laterUserAt, text: "后续任务" }),
        JSON.stringify({ type: "assistant", itemId: "a-2", threadId: crossTurnTid, status: "error", createdAt: laterTimeoutAt, text: "idle timeout waiting for SSE" }),
      ].join("\n") + "\n",
    );
    const usageDir = path.join(dir, "modules", "usage");
    const month = earlierAt.slice(0, 7);
    const turnFile = path.join(usageDir, `turns-${month}.jsonl`);
    const sampleRow = JSON.parse(fs.readFileSync(turnFile, "utf8").trim().split("\n")[0]!) as Record<string, unknown>;
    const { cancelReason: _c, errorCode: _ec, error: _e, ...baseRow } = sampleRow;
    fs.appendFileSync(
      turnFile,
      JSON.stringify({
        ...baseRow,
        id: "run-earlier-manual",
        turnId: "t-earlier",
        threadId: crossTurnTid,
        recordedAt: earlierAt,
        durationMs: 5000,
        status: "cancelled",
      }) + "\n",
    );

    // Holistic G6 counterexample 2: tail line missing createdAt & turnId (insufficient evidence) -> MUST stay unknown!
    const noEvidenceTid = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    fs.writeFileSync(
      path.join(dir, "threads", `${noEvidenceTid}.jsonl`),
      JSON.stringify({ type: "assistant", status: "error", text: "idle timeout waiting for SSE" }) + "\n",
    );
    recordTurn(dir, {
      id: "run-no-evidence", turnId: "t-no-ev", threadId: noEvidenceTid, projectId: "p1",
      entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", durationMs: 3000,
      status: "cancelled", retryCount: 0,
    }, route, {});

    // Holistic G6 counterexample 3: tail timeout line explicitly tagged with a different turnId -> MUST stay unknown!
    const diffIdTid = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    fs.writeFileSync(
      path.join(dir, "threads", `${diffIdTid}.jsonl`),
      JSON.stringify({ type: "assistant", status: "error", turnId: "t-other-turn", createdAt: new Date(nowMs).toISOString(), text: "idle timeout waiting for SSE" }) + "\n",
    );
    recordTurn(dir, {
      id: "run-diff-id", turnId: "t-mine", threadId: diffIdTid, projectId: "p1",
      entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", durationMs: 3000,
      status: "cancelled", retryCount: 0,
    }, route, {});

    const summary = readPureLaborTurnSummary(dir, nowMs + 60_000, 7);
    expect(summary.terminalBreakdown.clientCancelled.total).toBe(6);
    expect(summary.terminalBreakdown.clientCancelled.userStopped).toBe(1);
    expect(summary.terminalBreakdown.clientCancelled.callerTimeout).toBe(2);
    expect(summary.terminalBreakdown.clientCancelled.unknown).toBe(3);
  });

  it("Holistic G2: morningMissingSources early-exits with 0 disk scans when empty, and stops scanning older dates once targets are found", () => {
    const dir = mkTmp("syn-g2-missing-");
    const briefsRoot = path.join(dir, "modules", "morning", "briefs");
    for (const day of ["2026-12-20", "2026-12-25", "2027-01-01"]) {
      const d = path.join(briefsRoot, day);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(
        path.join(d, "mac-1__proj-a.json"),
        JSON.stringify({ status: "ok", nodeId: "mac-1", projectId: "proj-a", machineLabel: "Mac", generatedAt: `${day}T08:00:00+08:00` }),
      );
    }
    const readdirSpy = vi.spyOn(fs, "readdirSync");
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    try {
      // 1) Empty missingSources -> zero disk access
      enrichMorningMissingSources([], dir, [], Date.parse("2027-01-02T08:00:00+08:00"));
      enrichMorningMissingSources([{ sourceKind: "radar", label: "情报雷达", reason: "缺失" }], dir, [], Date.parse("2027-01-02T08:00:00+08:00"));
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(readFileSpy).not.toHaveBeenCalled();

      // 2) Non-empty remote_node -> scans newest day (2027-01-01) and stops before 2026-12-25 / 2026-12-20
      const missing: MorningMissingSource[] = [{ sourceKind: "remote_node", label: "Mac", nodeId: "mac-1", reason: "离线" }];
      enrichMorningMissingSources(missing, dir, [], Date.parse("2027-01-02T08:00:00+08:00"));
      expect(missing[0]?.lastSuccessAt).toBe("2027-01-01T08:00:00+08:00");
      const readPaths = readFileSpy.mock.calls.map((c) => String(c[0]));
      expect(readPaths.some((p) => p.includes("2027-01-01"))).toBe(true);
      expect(readPaths.some((p) => p.includes("2026-12-25"))).toBe(false);
      expect(readPaths.some((p) => p.includes("2026-12-20"))).toBe(false);
    } finally {
      readdirSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  it("Holistic G3: queued assistant handoff stays 'ready' until real start or queue-discard writeback clears cache; offline never falls back locally", async () => {
    const root = mkTmp("syn-g3-handoff-");
    const dataDir = path.join(root, "data");
    const kbDir = path.join(root, "kb");
    const today = localDay(new Date());
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 配音工坊\n\n## 结束\n");
    fs.writeFileSync(path.join(kbDir, "项目卡-配音工坊.md"), "# 配音工坊\n\n## 关键决定\n");
    fs.writeFileSync(path.join(kbDir, `晨报/${today}.md`), `# ${today} 晨报\n`);
    fs.writeFileSync(path.join(kbDir, `晨报/${today}.companion.json`), JSON.stringify(MorningCompanion.parse({
      schemaVersion: 1, date: today, finalizedAt: `${today}T08:00:00+08:00`, editorModel: "test",
      featuredDecisions: [
        MorningCompanionDecision.parse({ decisionId: "dec-q-start", category: "direction", priorityTier: "p1", title: "排队后开工", summary: "s", options: [], locator: { projectName: "配音工坊", projectCardPath: "项目卡-配音工坊.md" } }),
        MorningCompanionDecision.parse({ decisionId: "dec-q-drop", category: "direction", priorityTier: "p1", title: "排队后丢弃", summary: "s", options: [], locator: { projectName: "配音工坊", projectCardPath: "项目卡-配音工坊.md" } }),
      ],
      highlights: [], missingSources: [], projectBriefCount: 1,
    }), null, 2));
    const db = new IndexDb(dataDir);
    const memory = new MarkdownStore(dataDir, kbDir);
    const ledger = new LedgerStore(memory);
    const morning = new MorningService(memory, ledger);
    const proj = db.createProject("local", "配音工坊", root);
    const botThread = db.createThread(proj.projectId, "mock", "助手对话");
    const sendBot = vi.fn().mockImplementation(async (_botId: string, req: P.SendBotMessageRequest) => {
      db.sql.prepare("INSERT OR REPLACE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
        .run(botThread.threadId, req.requestId, "run-q", JSON.stringify({ threadId: botThread.threadId, queued: true }), new Date().toISOString());
      db.sql.prepare("INSERT OR REPLACE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
        .run("bot:bot-dub", req.requestId, "run-q", JSON.stringify({ threadId: botThread.threadId, queued: true }), new Date().toISOString());
      return { runId: "run-q", queued: true, deduplicated: false, thread: botThread, bot: { botId: "bot-dub" } };
    });
    const fuCtx = {
      machine: { machineId: "local" }, db, memory, store: { read: () => [] },
      engine: { pendingQuestion: () => null, answerQuestion: vi.fn(), pending: () => [], resolve: vi.fn() },
      nodeConfigs: (): P.MachineNodeConfig[] => [
        { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:4100", token: "t1", isLocal: true },
        { nodeId: "mac-off", label: "Mac", baseUrl: "http://100.64.0.9:4100", token: "t2", isLocal: false },
      ],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "local", online: true, authorized: true }, { nodeId: "mac-off", online: false, authorized: true }] }),
      bots: {
        list: (): P.BotRecord[] => [{
          botId: "bot-dub", name: "配音工坊助手", projectId: proj.projectId, entryId: "mock", mode: "persistent",
          isProjectAssistant: true, archived: false, enabled: true, maxNativeCompacts: 1, compactTriggerRatio: 0.4,
          postCompactRolloverRatio: 0.45, fallbackRolloverRatio: 0.45, nativeCompactCount: 0, status: "idle",
          createdAt: `${today}T00:00:00+08:00`, updatedAt: `${today}T00:00:00+08:00`,
        } as P.BotRecord],
        sendMessage: sendBot,
      },
    };
    try {
      // 1) Queued -> phase "ready", NOT "dispatched"
      const dec1 = morning.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: today, decisionId: "dec-q-start", decision: "继续推进", intent: "continue", projectName: "配音工坊" }));
      const fu1 = await handleMorningDecisionFollowUp(fuCtx, { request: P.MorningDecideRequest.parse({ source: "companion", reportDate: today, decisionId: "dec-q-start", decision: "继续推进", intent: "continue", projectName: "配音工坊" }), receipt: { ...dec1.decisionReceipt!, sourceProjectId: proj.projectId }, hints: { decisionKind: "decide" } });
      expect(fu1.followUp.phase).toBe("ready");
      expect(fu1.followUp.dispatchedAt).toBeUndefined();
      updateReceiptFollowUp(memory, "dec-q-start", fu1.followUp, dec1.changeId, dec1.decisionReceipt!.decidedAt, undefined, dec1.decisionReceipt!.decisionRev);
      // Explicit real start writeback promotes ledger to "dispatched"
      const startedReceipt = writeBackMorningFollowUpState({ memory, db, decisionId: "dec-q-start", outcome: "started", runId: "run-started-1", threadId: botThread.threadId });
      expect(startedReceipt?.followUp?.phase).toBe("dispatched");
      expect(readMorningDecisionsLedgerDoc(memory).receipts["dec-q-start"]?.followUp?.phase).toBe("dispatched");

      // 2) Queued -> later discarded by queueJournal.markUndelivered -> reconcile writes back "blocked" & clears cache so retry works
      const dec2 = morning.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: today, decisionId: "dec-q-drop", decision: "继续推进2", intent: "continue", projectName: "配音工坊" }));
      const req2 = P.MorningDecideRequest.parse({ source: "companion", reportDate: today, decisionId: "dec-q-drop", decision: "继续推进2", intent: "continue", projectName: "配音工坊" });
      const fu2 = await handleMorningDecisionFollowUp(fuCtx, { request: req2, receipt: { ...dec2.decisionReceipt!, sourceProjectId: proj.projectId }, hints: { decisionKind: "decide" } });
      expect(fu2.followUp.phase).toBe("ready");
      updateReceiptFollowUp(memory, "dec-q-drop", fu2.followUp, dec2.changeId, dec2.decisionReceipt!.decidedAt, undefined, dec2.decisionReceipt!.decisionRev);
      const reqUuid2 = dispatchIdToRequestUuid(fu2.followUp.dispatchId!);
      markUndelivered(db, botThread.threadId, reqUuid2);
      markUndelivered(db, "bot:bot-dub", reqUuid2);

      expect(reconcileQueuedMorningFollowUps(fuCtx)).toBe(1);
      const afterDiscard = readMorningDecisionsLedgerDoc(memory).receipts["dec-q-drop"];
      expect(afterDiscard?.followUp?.phase).toBe("blocked");
      expect(afterDiscard?.followUp?.blockedReason).toContain("丢弃");
      // Optimistic cache cleared -> retry is unblocked and sends again
      const callsBeforeRetry = sendBot.mock.calls.length;
      const retryOut = await handleMorningDecisionFollowUp(fuCtx, { request: req2, receipt: { ...afterDiscard!, sourceProjectId: proj.projectId }, hints: { decisionKind: "decide" } });
      expect(sendBot.mock.calls.length).toBe(callsBeforeRetry + 1);
      expect(retryOut.idempotentReplay).toBeUndefined();

      // 3) Offline remote machine still blocked without local fallback
      const callsBeforeOffline = sendBot.mock.calls.length;
      const offOut = await handleMorningDecisionFollowUp(fuCtx, {
        request: P.MorningDecideRequest.parse({ source: "companion", reportDate: today, decisionId: "dec-off", decision: "推进Mac" }),
        receipt: { decisionId: "dec-off", decisionRev: 1, status: "decided", decisionText: "推进Mac", decidedAt: `${today}T08:00:00+08:00`, sourceNodeId: "mac-off", sourceProjectId: proj.projectId },
        hints: { decisionKind: "decide" },
      });
      expect(offOut.followUp.phase).toBe("blocked");
      expect(offOut.followUp.blockedReason).toContain("离线");
      expect(sendBot.mock.calls.length).toBe(callsBeforeOffline);

      // 4) Astra R1 NON-BLOCKER 1: 100 historical dispatched receipts MUST NOT read transcript 100 times
      const readSpy = vi.fn(() => []);
      const histRoot = mkTmp("syn-r1-reconcile-100-");
      const histDataDir = path.join(histRoot, "data");
      const histKbDir = path.join(histRoot, "kb");
      fs.mkdirSync(histDataDir, { recursive: true });
      fs.mkdirSync(path.join(histKbDir, "晨报"), { recursive: true });
      const histReceipts: Record<string, unknown> = {};
      for (let i = 0; i < 100; i++) {
        histReceipts[`hist-${i}`] = {
          decisionId: `hist-${i}`,
          decisionRev: 1,
          status: "decided",
          decisionText: `历史决定 ${i}`,
          decidedAt: `${today}T08:00:00+08:00`,
          followUp: {
            intent: "continue",
            phase: "dispatched",
            dispatchId: `morning-dispatch:hist-${i}:rev1`,
            dispatchedAt: `${today}T08:01:00+08:00`,
            target: { mode: "assistant_handoff", nodeId: "local", projectId: proj.projectId, botId: "bot-dub", threadId: botThread.threadId },
            questions: [],
          },
        };
      }
      const readyDispatchId = "morning-dispatch:ready-active:rev1";
      const readyReqUuid = dispatchIdToRequestUuid(readyDispatchId);
      histReceipts["ready-active"] = {
        decisionId: "ready-active",
        decisionRev: 1,
        status: "decided",
        decisionText: "本轮待核对",
        decidedAt: `${today}T08:05:00+08:00`,
        followUp: {
          intent: "continue",
          phase: "ready",
          dispatchId: readyDispatchId,
          target: { mode: "assistant_handoff", nodeId: "local", projectId: proj.projectId, botId: "bot-dub", threadId: botThread.threadId },
          questions: [],
        },
      };
      fs.writeFileSync(
        path.join(histKbDir, "晨报/decisions.companion.json"),
        JSON.stringify({ schemaVersion: 1, updatedAt: `${today}T08:05:00+08:00`, receipts: histReceipts }, null, 2),
      );
      const histMemory = new MarkdownStore(histDataDir, histKbDir);
      const histCtx = { memory: histMemory, db, store: { read: readSpy }, machine: { machineId: "local" } };

      // Scoped to unrelated requestId -> 0 transcript reads
      expect(reconcileQueuedMorningFollowUps(histCtx, { threadId: botThread.threadId, requestId: "00000000-0000-4000-8000-000000000000", onlyPendingReady: true })).toBe(0);
      expect(readSpy).toHaveBeenCalledTimes(0);

      // Scoped to threadId + onlyPendingReady -> reads transcript at most once (only for the 1 ready receipt, not 100 dispatched)
      expect(reconcileQueuedMorningFollowUps(histCtx, { threadId: botThread.threadId, onlyPendingReady: true })).toBe(0);
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Full reconciliation without filter -> still skips transcript reads for all 100 dispatched receipts (only 1 read for the ready one)
      readSpy.mockClear();
      expect(reconcileQueuedMorningFollowUps(histCtx)).toBe(0);
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Exact matching requestId promotes the ready receipt on start
      readSpy.mockClear();
      readSpy.mockReturnValueOnce([{ itemId: readyReqUuid, type: "user" }] as never);
      expect(reconcileQueuedMorningFollowUps(histCtx, { threadId: botThread.threadId, requestId: readyReqUuid, onlyPendingReady: true })).toBe(1);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(readMorningDecisionsLedgerDoc(histMemory).receipts["ready-active"]?.followUp?.phase).toBe("dispatched");

      // After promotion, 101 dispatched receipts -> 0 transcript reads even on full reconcile
      readSpy.mockClear();
      expect(reconcileQueuedMorningFollowUps(histCtx)).toBe(0);
      expect(readSpy).toHaveBeenCalledTimes(0);
    } finally {
      db.sql.close();
    }
  });

  it("Holistic G4 & G5: SSE terminal-only synthesizes delta once, empty-success fails explicitly (never complete:true), and status-less invalid_request_error never fails over or penalizes", async () => {
    clearWelfarePoolRuntimeStateForTests();
    process.env.SYN_SECRET_STORE = "file";
    const sse = (ev: string, data: unknown) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
    let s1Mode:
      | "terminal_only_completed"
      | "completed_only_no_item_done"
      | "normal_delta"
      | "empty_success"
      | "whitespace_only"
      | "empty_done_then_completed_answer"
      | "multi_part_delta_a_then_ab"
      | "multi_message_delta_a_then_b"
      | "tool_call_then_drop"
      | "statusless_invalid_param" = "terminal_only_completed";
    let s1Reqs = 0;
    let s2Reqs = 0;
    let s2EmptySuccess = false;

    const startStub = async (fn: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
      const srv = http.createServer(fn);
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
      const port = (srv.address() as { port: number }).port;
      return {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }),
      };
    };

    const s1 = await startStub((_req, res) => {
      s1Reqs++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (s1Mode === "terminal_only_completed") {
        res.write(sse("response.created", { type: "response.created", response: { id: "r1", status: "in_progress", output: [] } }));
        res.write(sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "TERMINAL_ONLY_OK", annotations: [] }] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r1", status: "completed", output: [{ id: "m1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "TERMINAL_ONLY_OK", annotations: [] }] }] } }));
      } else if (s1Mode === "completed_only_no_item_done") {
        res.write(sse("response.created", { type: "response.created", response: { id: "r2", status: "in_progress", output: [] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r2", status: "completed", output: [{ id: "m2", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "COMPLETED_ONLY_OK", annotations: [] }] }] } }));
      } else if (s1Mode === "normal_delta") {
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m3", type: "message", status: "in_progress", role: "assistant", content: [] } }));
        res.write(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "m3", output_index: 0, content_index: 0, delta: "NORMAL_ONCE" }));
        res.write(sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m3", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "NORMAL_ONCE", annotations: [] }] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r3", status: "completed", output: [{ id: "m3", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "NORMAL_ONCE", annotations: [] }] }] } }));
      } else if (s1Mode === "empty_success") {
        res.write(sse("response.created", { type: "response.created", response: { id: "r_emp", status: "in_progress", output: [] } }));
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_emp", type: "message", status: "in_progress", role: "assistant", content: [] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_emp", status: "completed", output: [{ id: "m_emp", type: "message", status: "completed", role: "assistant", content: [] }] } }));
      } else if (s1Mode === "whitespace_only") {
        res.write(sse("response.created", { type: "response.created", response: { id: "r_ws", status: "in_progress", output: [] } }));
        res.write(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_ws", output_index: 0, content_index: 0, delta: "   \n  " }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_ws", status: "completed", output: [{ id: "m_ws", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "   \n  ", annotations: [] }] }] } }));
      } else if (s1Mode === "empty_done_then_completed_answer") {
        res.write(sse("response.created", { type: "response.created", response: { id: "r_late", status: "in_progress", output: [] } }));
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_late", type: "message", status: "in_progress", role: "assistant", content: [] } }));
        res.write(sse("response.output_text.done", { type: "response.output_text.done", item_id: "m_late", output_index: 0, content_index: 0, text: "" }));
        res.write(sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_late", type: "message", status: "completed", role: "assistant", content: [] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_late", status: "completed", output: [{ id: "m_late", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "LATE_COMPLETED_ANSWER", annotations: [] }] }] } }));
      } else if (s1Mode === "multi_part_delta_a_then_ab") {
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_mp", type: "message", status: "in_progress", role: "assistant", content: [] } }));
        res.write(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_mp", output_index: 0, content_index: 0, delta: "PART_A" }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_mp", status: "completed", output: [{ id: "m_mp", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "PART_A", annotations: [] }, { type: "output_text", text: "PART_B", annotations: [] }] }] } }));
      } else if (s1Mode === "multi_message_delta_a_then_b") {
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_a", type: "message", status: "in_progress", role: "assistant", content: [] } }));
        res.write(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_a", output_index: 0, content_index: 0, delta: "MSG_A" }));
        res.write(sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_a", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "MSG_A", annotations: [] }] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_mm", status: "completed", output: [{ id: "m_a", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "MSG_A", annotations: [] }] }, { id: "m_b", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "MSG_B", annotations: [] }] }] } }));
      } else if (s1Mode === "tool_call_then_drop") {
        res.write(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", name: "shell", arguments: "{\"cmd\":\"echo 1\"}" } }));
        res.end();
      } else {
        // statusless invalid_request_error + "This model has an invalid parameter"
        res.end(sse("error", { type: "error", error: { type: "invalid_request_error", code: "invalid_request_error", message: "This model has an invalid parameter" } }));
      }
    });
    const s2 = await startStub((_req, res) => {
      s2Reqs++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (s2EmptySuccess) {
        res.write(sse("response.created", { type: "response.created", response: { id: "r_emp2", status: "in_progress", output: [] } }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_emp2", status: "completed", output: [] } }));
      } else {
        res.write(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "m_s2", output_index: 0, content_index: 0, delta: "FALLBACK_S2_OK" }));
        res.end(sse("response.completed", { type: "response.completed", response: { id: "r_s2", status: "completed", output: [{ id: "m_s2", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "FALLBACK_S2_OK", annotations: [] }] }] } }));
      }
    });

    const dir = mkTmp("syn-g4-g5-");
    const stateDir = path.join(dir, "account-gateway");
    fs.mkdirSync(stateDir, { recursive: true });
    upsertApiKeyProvider(dir, { providerId: "st-1", displayName: "S1", baseUrl: s1.baseUrl, group: "pure_labor", autoRotate: true, urgencyTier: "24h_trial", models: [{ id: "gpt-6-astra", enabled: true }] });
    upsertApiKeyProvider(dir, { providerId: "st-2", displayName: "S2", baseUrl: s2.baseUrl, group: "pure_labor", autoRotate: true, urgencyTier: "long_term", models: [{ id: "gpt-6-astra", enabled: true }] });
    const gw = await startGateway({ dataDir: dir, stateDir, configHome: dir, lennyHome: dir, port: 0, mcpPort: 0, refreshMs: 0, onLog() {} });
    try {
      const post = () => fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: "hi", stream: true }),
      });

      // 1) terminal_only_completed synthesizes exactly 1 output_text.delta
      s1Mode = "terminal_only_completed"; s1Reqs = 0; s2Reqs = 0;
      const t1 = await (await post()).text();
      expect(t1.match(/"type":"response\.output_text\.delta"/g)?.length).toBe(1);
      expect(t1).toContain('"delta":"TERMINAL_ONLY_OK"');
      expect(s2Reqs).toBe(0);

      // 2) completed_only_no_item_done synthesizes output_text.delta + output_item.done
      s1Mode = "completed_only_no_item_done"; s1Reqs = 0; s2Reqs = 0;
      const t2 = await (await post()).text();
      expect(t2.match(/"type":"response\.output_text\.delta"/g)?.length).toBe(1);
      expect(t2).toContain('"delta":"COMPLETED_ONLY_OK"');
      expect(t2).toContain('"type":"response.output_item.done"');

      // 3) normal_delta does NOT duplicate output_text.delta
      s1Mode = "normal_delta"; s1Reqs = 0; s2Reqs = 0;
      const t3 = await (await post()).text();
      expect(t3.match(/"type":"response\.output_text\.delta"/g)?.length).toBe(1);

      // 4) empty_success fails over when candidate 2 works, and errors explicitly (503) when ALL candidates return empty success
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "empty_success"; s2EmptySuccess = false; s1Reqs = 0; s2Reqs = 0;
      const rEmpFailover = await post();
      expect(rEmpFailover.status).toBe(200);
      expect(await rEmpFailover.text()).toContain("FALLBACK_S2_OK");
      expect(s1Reqs).toBe(1);
      expect(s2Reqs).toBe(1);

      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "empty_success"; s2EmptySuccess = true; s1Reqs = 0; s2Reqs = 0;
      const rEmpAll = await post();
      expect(rEmpAll.status).toBe(503);
      const rEmpAllBody = await rEmpAll.text();
      expect(rEmpAllBody).toContain("Upstream completed without any substantive output");
      expect(rEmpAllBody).toContain("S1(502)");
      expect(rEmpAllBody).toContain("S2(502)");

      // Direct non-failover mode on empty_success emits explicit response.failed SSE error (never empty normal completion)
      upsertApiKeyProvider(dir, { providerId: "st-direct", displayName: "Direct", baseUrl: s1.baseUrl, group: "standard", autoRotate: false, models: [{ id: "gpt-6-astra", enabled: true }] });
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "empty_success"; s1Reqs = 0; s2Reqs = 0;
      const rEmpDirect = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "apikey/st-direct/gpt-6-astra", input: "hi", stream: true }),
      });
      const rEmpDirectText = await rEmpDirect.text();
      expect(rEmpDirectText).toContain("response.failed");
      expect(rEmpDirectText).toContain("empty_upstream_response");
      expect(rEmpDirectText).not.toContain('"type":"response.completed"');
      expect(s1Reqs).toBe(1);
      expect(s2Reqs).toBe(0);

      // 5) Astra R1: whitespace-only is NOT substantive -> fails over when S2 works, errors explicitly when all candidates are empty/whitespace
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "whitespace_only"; s2EmptySuccess = false; s1Reqs = 0; s2Reqs = 0;
      const rWsFailover = await post();
      expect(rWsFailover.status).toBe(200);
      expect(await rWsFailover.text()).toContain("FALLBACK_S2_OK");
      expect(s1Reqs).toBe(1);
      expect(s2Reqs).toBe(1);

      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "whitespace_only"; s2EmptySuccess = true; s1Reqs = 0; s2Reqs = 0;
      const rWsAll = await post();
      expect(rWsAll.status).toBe(503);
      expect(await rWsAll.text()).toContain("Upstream completed without any substantive output");

      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "whitespace_only"; s1Reqs = 0; s2Reqs = 0;
      const rWsDirect = await fetch(`http://127.0.0.1:${gw.port}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "apikey/st-direct/gpt-6-astra", input: "hi", stream: true }),
      });
      const rWsDirectText = await rWsDirect.text();
      expect(rWsDirectText).toContain("response.failed");
      expect(rWsDirectText).toContain("empty_upstream_response");
      expect(rWsDirectText).not.toContain('"type":"response.completed"');

      // 6) Astra R1: empty output_text.done / output_item.done followed by real answer in response.completed MUST synthesize delta
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "empty_done_then_completed_answer"; s1Reqs = 0; s2Reqs = 0;
      const tLate = await (await post()).text();
      expect(tLate.match(/"type":"response\.output_text\.delta"/g)?.length).toBe(1);
      expect(tLate).toContain('"delta":"LATE_COMPLETED_ANSWER"');
      expect(s2Reqs).toBe(0);

      // 7) Astra R1: segment-level backfill when A was delivered and completed has [A, B] (both multi-part and multi-message), never duplicating A
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "multi_part_delta_a_then_ab"; s1Reqs = 0; s2Reqs = 0;
      const tMultiPart = await (await post()).text();
      const mpDeltas = [...tMultiPart.matchAll(/"type":"response\.output_text\.delta"[^}]*"delta":"([^"]+)"/g)].map((m) => m[1]);
      expect(mpDeltas).toEqual(["PART_A", "PART_B"]);
      expect(s2Reqs).toBe(0);

      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "multi_message_delta_a_then_b"; s1Reqs = 0; s2Reqs = 0;
      const tMultiMsg = await (await post()).text();
      const mmDeltas = [...tMultiMsg.matchAll(/"type":"response\.output_text\.delta"[^}]*"delta":"([^"]+)"/g)].map((m) => m[1]);
      expect(mmDeltas).toEqual(["MSG_A", "MSG_B"]);
      expect(s2Reqs).toBe(0);

      // 8) Tool call emitted then stream drops -> committed, MUST NOT replay on S2
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "tool_call_then_drop"; s1Reqs = 0; s2Reqs = 0;
      const rToolDrop = await post();
      expect(await rToolDrop.text()).toContain('"type":"function_call"');
      expect(s1Reqs).toBe(1);
      expect(s2Reqs).toBe(0);

      // 9) status-less invalid_request_error + "This model has an invalid parameter": NO failover, NO cooldown, NO model-unsupported
      clearWelfarePoolRuntimeStateForTests();
      s1Mode = "statusless_invalid_param"; s1Reqs = 0; s2Reqs = 0;
      const rBad = await post();
      expect(await rBad.text()).toContain("This model has an invalid parameter");
      expect(s1Reqs).toBe(1);
      expect(s2Reqs).toBe(0);
      expect(getApiKeyCooldownUntilMs(dir, "st-1", "keyless")).toBeNull();
      expect(welfareConsecutiveFailures(dir, "st-1", "keyless")).toBe(0);
      expect(isWelfareModelUnsupported(dir, "st-1", "openai-responses", "gpt-6-astra", Date.now())).toBe(false);
    } finally {
      await gw.close();
      await s1.close();
      await s2.close();
    }
  });

  it("R2-B1 & R2-B11: closing LennySessionProxy purges reasoning fingerprints immediately; natural rollover keeps permanent review rule", async () => {
    const dir = mkTmp("syn-r2-b1-");
    const stateDir = path.join(dir, "account-gateway");
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.SYN_SECRET_STORE = "file";
    const gw = await startGateway({
      dataDir: dir, stateDir, configHome: dir, lennyHome: dir, port: 0, mcpPort: 0, refreshMs: 0, onLog() {},
    });
    const relay = await startLennySessionProxy(`http://127.0.0.1:${gw.port}`, {
      threadId: "thread-b1",
      sessionId: "pl-test-purge-session",
      getActiveTrace: () => undefined,
    });
    try {
      // Touch real gateway through relay so sawGatewaySession is armed just like a real Responses call
      await fetch(`${relay.origin}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "apikey/missing/none", input: [] }),
      });
      const key = reasoningSessionKey(dir, {}, relay.sessionId);
      rememberUpstreamReasoning(key, { type: "response.output_item.done", item: { type: "reasoning", encrypted_content: "enc_secret_blob_12345" } });
      expect(hasReasoningFingerprint(key, "enc_secret_blob_12345")).toBe(true);
      await relay.close();
      expect(hasReasoningFingerprint(key, "enc_secret_blob_12345")).toBe(false);
    } finally {
      await relay.close();
      await gw.close();
    }

    const permanentRule = "## 独立审片硬规矩（2027-01-02 ｜ 来源：老板拍板）\n- 涉及音频的成片必须实听原声；未听音不得报音画通过。";
    const mem = `<!-- auto:idle-rollover -->\n## 最近换窗交接要点\n临时换窗摘要\n<!-- /auto:idle-rollover -->\n\n${permanentRule}`;
    const injected = readBoundedBotMemoryBlock({ readMemory: () => ({ botId: "b1", content: mem, bytes: mem.length, maxBytes: 8192, updatedAt: new Date().toISOString() }) } as any, "b1");
    expect(injected).toContain("独立审片硬规矩");
    expect(injected).toContain("实听原声");
    expect(injected).not.toContain("临时换窗摘要");
  });
});
