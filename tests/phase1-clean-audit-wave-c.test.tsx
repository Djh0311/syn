// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import {
  deliverDecisionToWaitingThread,
  readMorningDecisionReceipts,
  syncThreadBusEventToMorning,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { localTodayDate } from "../src/renderer/features/memory/morning/morningAdapter";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { useMorningSessionStore } from "../src/renderer/store/morningSessionStore";
import { resetSharedInboxCacheForTest } from "../src/renderer/store/useSiteAttentionCount";
import * as wb from "../src/renderer/store/workbenchStore";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { ensureTestStorage } from "./testStorage";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function makeTmpKb(prefix = "wave-c-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>, method = "POST", action = "decide") {
  return {
    section: "overview",
    id: "morning-report",
    action,
    sub: "",
    rest: [],
    url: new URL(`http://localhost/api/overview/morning-report/${action}`),
    method,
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

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("Phase 1 Wave-C clean audit regressions (P0-01, P1-01..04, P1-10, P2-09..12)", () => {
  let rootEl: HTMLDivElement | null = null;
  let reactRoot: Root | null = null;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    resetSharedInboxCacheForTest();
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
    if (reactRoot) {
      const r = reactRoot;
      reactRoot = null;
      await act(async () => r.unmount());
    }
    rootEl?.remove();
    rootEl = null;
    document.body.replaceChildren();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("P0-01: direction card NEVER upgrades to allow_once even with direct deliverDecisionToWaitingThread or thread.approval_resolved bus event", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("wc-p001-");
    const day = "2026-12-14";
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-dir-only",
          category: "direction",
          title: "内测方向选择",
          summary: "普通方向卡",
          options: [{ optionId: "opt-1", label: "先内部试用", decisionText: "先内部试用", kind: "decide" }],
          locator: { projectName: "社交棋", threadId: "t-mixed" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion), "utf8");

    const resolveSpy = vi.fn();
    const fakeCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }) },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "APP-X",
            threadId: "t-mixed",
            createdAt: new Date().toISOString(),
            title: "Push",
            kind: "exec",
            rawInput: {},
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          }),
        ],
        resolve: resolveSpy,
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // Even if someone calls deliverDecisionToWaitingThread directly with targetApprovalId on a direction receipt, 0 approvals fire!
    const directRes = await deliverDecisionToWaitingThread(
      fakeCtx as never,
      P.MorningDecideRequest.parse({
        source: "companion",
        decisionId: "dec-dir-only",
        kind: "decide",
        decision: "同意",
        targetThreadId: "t-mixed",
        targetApprovalId: "APP-X",
      }),
      { decisionId: "dec-dir-only", status: "decided", decisionText: "同意", decidedAt: new Date().toISOString() },
    );
    expect(directRes).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
    expect(resolveSpy).not.toHaveBeenCalled();

    // thread.approval_resolved bus event MUST NOT reverse-sync into a `direction` card!
    await syncThreadBusEventToMorning(fakeCtx as never, "approval", {
      threadId: "t-mixed",
      approvalId: "APP-X",
      optionKind: "allow_once",
      answerText: "允许",
    });
    expect(readMorningDecisionReceipts(store)["dec-dir-only"]).toBeUndefined();
  });

  it("P2-10 & P2-11: recovers missing threadDelivery on alreadyDecided replay without re-delivering twice, and reads companion once per inbox snapshot", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("wc-p210-");
    const day = "2026-12-14";
    const nowIso = new Date().toISOString();
    const ovId = hashContent(JSON.stringify(["社交棋", "内测顺序与代码推送"]));
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：内测顺序与代码推送。\n### 项目B\n- 等他定：发布节奏。\n### 项目C\n- 等他定：预算上限。\n\n## 结束\n",
      "utf8",
    );
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra",
      featuredDecisions: [
        {
          decisionId: "dec-sub-a",
          overviewDecisionId: ovId,
          subQuestionId: "sq-a",
          subQuestionClause: "内测顺序",
          category: "direction",
          title: "内测顺序",
          summary: "顺序",
          options: [],
          locator: { projectName: "社交棋" },
        },
        {
          decisionId: "dec-sub-b",
          overviewDecisionId: ovId,
          subQuestionId: "sq-b",
          subQuestionClause: "代码推送",
          category: "authorize_once",
          title: "代码推送",
          summary: "推送",
          options: [{ optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-rec", approvalId: "APP-REC" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion), "utf8");

    // P2-10: Seed receipt WITHOUT threadDelivery (simulating crash before delivery receipt write)
    new MorningService(store, ledger).decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: day,
        decisionId: "dec-sub-b",
        optionId: "yes",
        kind: "authorize_once",
        decision: "允许",
      }),
    );
    expect(readMorningDecisionReceipts(store)["dec-sub-b"]?.threadDelivery).toBeUndefined();

    const resolveSpy = vi.fn(() => ({}));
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
            approvalId: "APP-REC",
            threadId: "t-rec",
            createdAt: nowIso,
            title: "Push",
            kind: "exec",
            rawInput: {},
            options: [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }],
          }),
        ],
        resolve: resolveSpy,
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    const recovered = await handleMemoryModule(
      ctx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-sub-b", optionId: "yes", kind: "authorize_once", decision: "允许" }),
    );
    expect(recovered.alreadyDecided).toBe(true);
    expect(recovered.decisionReceipt?.threadDelivery).toMatchObject({ attempted: true, delivered: true, deliveryKind: "approval_resolution" });
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Second replay now sees threadDelivery present -> NEVER calls resolveSpy again!
    const replay2 = await handleMemoryModule(
      ctx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-sub-b", optionId: "yes", kind: "authorize_once", decision: "允许" }),
    );
    expect(replay2.alreadyDecided).toBe(true);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // P2-11: buildInboxReadModel reads companion file only ONCE across N=3 overview ledger items
    const readSpy = vi.spyOn(store, "readOptional");
    await buildInboxReadModel({
      dir: root,
      machine: { machineId: "local" },
      healthy: () => true,
      db: { notifications: () => [], threads: () => [] },
      memory: store,
      // [旧预期：仅传 getOverview → 新预期：同时传真实 ledger，伴生文件只读一次 → 依据：波次 2 R2-B09 收件箱优先消费 ledger 单次裁决]
      ledger,
      getOverview: () => ledger.getOverviewPayload(),
    } as never);
    const companionReads = readSpy.mock.calls.filter(([rel]) => String(rel) === `晨报/${day}.companion.json`);
    expect(companionReads).toHaveLength(1);
  });

  it("P1-02, P1-04, P1-10 & P2-12 UI: renders unambiguous artifact buttons, mutated warning banner, cross-entry revoke, and InboxHighRiskConfirmBar on 409", async () => {
    const fileBytes = "v2-content";
    const v2Sha = createHash("sha256").update(fileBytes).digest("hex");
    const today = localTodayDate();
    // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
    // 旧预期：MorningBriefingView 通过 decideMorningItem 执行撤回与成品退回
    // 新预期：MorningBriefingView 统一通过 instructMorningItem 执行行内批示/撤回；TodoInboxView 仍走 decideMorningItem 409/落槌确认
    const instructSpy = vi.spyOn(wb, "instructMorningItem")
      // 1) Revoke mirrored receipt on dec-vid-end
      .mockResolvedValueOnce({
        decisionId: "dec-vid-end",
        changeId: "chg-rev",
        auditId: "aud-rev",
        routedAction: "revoke",
        routedSummary: "已撤回批示并恢复待定",
        ownerVerbatim: "",
        receipt: { auditId: "aud-rev", ok: true } as never,
        decisionReceipt: {
          decisionId: "dec-vid-open",
          status: "revoked",
          decisionText: "撤回决定",
          decidedAt: `${today}T08:05:00.000Z`,
          revokedAt: `${today}T08:15:00.000Z`,
        },
      })
      // 2) Artifact rework via inline predict annotator
      .mockResolvedValueOnce({
        decisionId: "dec-art-clean",
        changeId: "chg-art-rej",
        auditId: "aud-art-rej",
        routedAction: "rework",
        routedSummary: "已记入返工进化账本",
        ownerVerbatim: "字幕太小，调大一点",
        receipt: { auditId: "aud-art-rej", ok: true } as never,
        decisionReceipt: {
          decisionId: "dec-art-clean",
          status: "artifact_rejected",
          decisionText: "字幕太小，调大一点",
          ownerVerbatim: "字幕太小，调大一点",
          decidedAt: `${today}T08:16:00.000Z`,
        },
      });
    const decideSpy = vi.spyOn(wb, "decideMorningItem")
      // Todo 409 -> InboxHighRiskConfirmBar -> confirmed retry with highRiskConfirmed: true
      .mockRejectedValueOnce(Object.assign(new Error("该单次授权涉及费用或高风险操作，需先明确确认风险后再提交"), { status: 409 }))
      .mockResolvedValueOnce({
        decisionId: "ov-high-risk",
        changeId: "chg-hr",
        auditId: "aud-hr",
        writtenTo: "最近动态.md",
        receipt: { auditId: "aud-hr", ok: true } as never,
        decisionReceipt: {
          decisionId: "ov-high-risk",
          status: "authorized_once",
          decisionText: "同意执行",
          decidedAt: `${today}T08:17:00.000Z`,
        },
      });

    const report: P.MorningReport = {
      date: today,
      relPath: `晨报/${today}.md`,
      companionRelPath: `晨报/${today}.companion.json`,
      markdownContent: "# 晨报\n- ok",
      companion: {
        schemaVersion: 1,
        date: today,
        finalizedAt: `${today}T08:00:00.000Z`,
        editorModel: "gpt-6.3-astra",
        projectBriefCount: 1,
        featuredDecisions: [
          {
            decisionId: "dec-vid-end",
            overviewDecisionId: "ov-vid",
            subQuestionId: "ending",
            subQuestionClause: "片尾",
            category: "accept_artifact",
            title: "成片片尾 v2",
            summary: "片尾验收",
            options: [],
            locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v2", artifactSha256: v2Sha },
          },
          {
            decisionId: "dec-art-clean",
            category: "accept_artifact",
            title: "成片字幕 v2",
            summary: "字幕验收",
            options: [],
            locator: { projectName: "视频工坊", artifactRelPath: "out/subs.srt", artifactVersion: "v2" },
          },
          {
            decisionId: "dec-art-mutated",
            category: "accept_artifact",
            title: "旧版封面 v2",
            summary: "已被 v3 覆盖",
            options: [],
            locator: { projectName: "视频工坊", artifactRelPath: "out/cover.png", artifactVersion: "v2" },
          },
        ],
        highlights: [],
        missingSources: [],
      },
      decisionReceipts: {
        "dec-vid-end": {
          decisionId: "dec-vid-open",
          overviewDecisionId: "ov-vid",
          status: "artifact_accepted",
          decisionText: "片头片尾均通过",
          coveredSubQuestionIds: ["opening", "ending"],
          decidedAt: `${today}T08:05:00.000Z`,
        },
      },
      artifactMutations: {
        "dec-art-mutated": {
          mutated: true,
          reason: "检测到当前工作区文件已在本次晨报定稿后更新，预览打开的是最新文件，旧版无法直接记为验收通过",
        },
      },
      summaryLines: ["- ok"],
      changes: [],
      pendingDecisions: [],
    };

    rootEl = document.body.appendChild(document.createElement("div"));
    reactRoot = createRoot(rootEl);
    await act(async () => {
      reactRoot!.render(h(MorningBriefingView, { nodeId: "local", report, reload: vi.fn() }));
    });

    // P1-04: Mutated artifact card displays prominent warning badge with exact mutation reason tooltip
    const mutatedCard = rootEl.querySelector<HTMLElement>('[data-decision-id="dec-art-mutated"]')!;
    const mutatedBadge = mutatedCard.querySelector<HTMLElement>('[data-testid="morning-artifact-mutated-badge"]')!;
    expect(mutatedBadge?.textContent).toContain("原件已变动，建议复看");
    expect(mutatedBadge?.getAttribute("title")).toContain("检测到当前工作区文件已在本次晨报定稿后更新");

    // P1-10: Revoke mirrored receipt on dec-vid-end restores active stage item
    const endCard = rootEl.querySelector<HTMLElement>('[data-testid="morning-stage-item-resolved"][data-decision-id="dec-vid-end"]')!;
    await act(async () => endCard.querySelector<HTMLButtonElement>('[data-testid="morning-item-revoke-btn"]')!.click());
    expect(instructSpy).toHaveBeenNthCalledWith(
      1,
      "local",
      expect.objectContaining({ decisionId: "dec-vid-end", mode: "revoke" }),
    );
    expect(rootEl.querySelector('[data-testid="morning-stage-item"][data-decision-id="dec-vid-end"]')).toBeTruthy();

    // P1-02: Inline predict annotator submits rework instruction for dec-art-clean
    const cleanCard = rootEl.querySelector<HTMLElement>('[data-decision-id="dec-art-clean"]')!;
    await act(async () => cleanCard.querySelector<HTMLButtonElement>('[data-testid="morning-annotate-btn"]')!.click());
    const predictInput = cleanCard.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    await setInputValue(predictInput, "字幕太小，调大一点");
    await act(async () => cleanCard.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click());
    expect(instructSpy).toHaveBeenNthCalledWith(
      2,
      "local",
      expect.objectContaining({ decisionId: "dec-art-clean", mode: "instruct", instructionText: "字幕太小，调大一点" }),
    );

    // P2-12: Todo Inbox 409 shows InboxHighRiskConfirmBar and retries with highRiskConfirmed: true
    const inboxItem: P.InboxItem = {
      id: "overview-decision:ov-high-risk",
      group: "decisions",
      sourceKind: "overview_decision",
      sourceLabel: "总览",
      severity: "warn",
      title: "高风险授权确认",
      summary: "待确认",
      nodeId: "local",
      timestamp: "2026-12-14T08:00:00.000Z",
      payload: {
        kind: "overview_decision",
        ledgerItem: {
          itemId: "ov-high-risk",
          number: 1,
          title: "高风险授权确认",
          detail: "允许调用付费接口",
          projectName: "视频工坊",
          category: "awaiting_user",
          decisionStatus: "discussing",
          deliveryStatus: "not_started",
          overviewStatus: "unhandled",
          originAuthor: "user",
          authorEvidence: { verified: true, note: "ok" },
          sources: [{ threadId: "t1", role: "overview_md", author: "user", quote: "ok", coverageStatus: "full" }],
          deliveryEvidence: { artifacts: [], rejectionNotes: [] },
          createdAt: "2026-12-14T08:00:00.000Z",
          updatedAt: "2026-12-14T08:00:00.000Z",
        },
      },
    };
    const inbox: P.InboxResponse = {
      revision: "rev-hr",
      generatedAt: "2026-12-14T08:00:00.000Z",
      nodeId: "local",
      items: [inboxItem],
      counts: { total: 1, blocked: 0, decisions: 1, reminders: 0, critical: 0, warn: 1, info: 0 },
      sourceErrors: [],
    };
    await act(async () => {
      reactRoot!.render(h(TodoInboxView, { nodeId: "local", inbox }));
    });
    const todoInput = rootEl.querySelector<HTMLTextAreaElement>('[data-testid="todo-decision-input"]')!;
    await setInputValue(todoInput, "同意执行");
    await act(async () => rootEl!.querySelector<HTMLButtonElement>('[data-testid="todo-decision-submit-btn"]')!.click());
    expect(rootEl.querySelector('[data-testid="inbox-high-risk-confirm"]')).toBeTruthy();

    await act(async () => rootEl!.querySelector<HTMLButtonElement>('[data-testid="inbox-high-risk-confirm-btn"]')!.click());
    expect(decideSpy).toHaveBeenNthCalledWith(
      2,
      "local",
      expect.objectContaining({ decisionId: "ov-high-risk", decision: "同意执行", highRiskConfirmed: true }),
    );
  });
});
