import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { answerQuestionCommand, processQuestionToolUpdate } from "../src/kernel/agent/agyQuestionExtractor";
import {
  deliverDecisionToWaitingThread,
  readMorningDecisionReceipts,
  readMorningDecisionsLedgerDoc,
  resolveReportDecisionReceipts,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import {
  readAnsweredAndSnoozedSets,
  sanitizeAndBuildCompanion,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { MorningService } from "../src/kernel/memory/morningReport";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function makeTmpKb(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>, opts?: { consumedGavel?: boolean }) {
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
    consumedGavel: opts?.consumedGavel ?? false,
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

describe("Phase 1 · Astra Round-3 Final Re-Verification Fixes (All 5 Remaining PARTIAL Findings)", () => {
  it("P0-01: rejects '好像有问题', '好像还得等一下', '可以等测试通过后推送', '可以先讨论', '同意等我确认', '行吗' with HTTP 400 and 0 approval calls", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-r3-p001-");
    const day = "2026-12-14";
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-auth-strict",
          category: "authorize_once",
          title: "推送代码",
          summary: "仅本次推送代码",
          options: [
            { optionId: "deny", label: "拒绝", decisionText: "拒绝", kind: "authorize_once", resolution: "rejected" },
            { optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" },
          ],
          locator: { projectName: "示例", threadId: "t-1", approvalId: "APP-1" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const calls: unknown[] = [];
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
            approvalId: "APP-1",
            threadId: "t-1",
            createdAt: new Date().toISOString(),
            title: "Push",
            kind: "exec",
            rawInput: {},
            options: [
              { optionId: "1", name: "Allow", kind: "allow_once" },
              { optionId: "2", name: "Deny", kind: "reject_once" },
            ],
          }),
        ],
        resolve: (_tid: string, appId: string, ans: unknown) => {
          calls.push([appId, ans]);
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    for (const nonApproval of [
      "好像有问题",
      "好像还得等一下",
      "可以等测试通过后推送",
      "可以先讨论",
      "同意等我确认",
      "行吗",
      "可以吗？",
      "稍后再说",
    ]) {
      const deferRes = await handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-strict", kind: "authorize_once", decision: nonApproval }),
      );
      expect(deferRes.decisionReceipt?.status).toBe("deferred");
      expect(deferRes.decisionReceipt?.userVerbatim).toBe(nonApproval);
    }
    expect(calls).toHaveLength(0);
    expect(readMorningDecisionReceipts(store)["dec-auth-strict"]).toBeUndefined();
    expect(readMorningDecisionsLedgerDoc(store).deferredNotes["dec-auth-strict"]?.userVerbatim).toBe("稍后再说");

    // [旧预期：自由文本 "仅允许本次推送" 猜 authorized_once 并调 resolve → 新预期：自由文本一律保守 deferred 且 0 次调用；显式点击带 resolution: "confirmed" 的 yes 按钮才 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const okRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-strict", kind: "authorize_once", decision: "仅允许本次推送" }),
    );
    expect(okRes.decisionReceipt?.status).toBe("deferred");
    expect(calls).toHaveLength(0);

    const btnOkRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-strict", optionId: "yes", kind: "authorize_once", resolution: "confirmed", decision: "允许" }),
    );
    expect(btnOkRes.decisionReceipt?.status).toBe("authorized_once");
    expect(calls).toEqual([["APP-1", { optionId: "1" }]]);
  });

  it("P0-02: never delivers Q1's answer to subsequent Q2 when Q1 itemId anchor is present without toolCallId, and verifies remote paginated missing anchor", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-r3-p002-");
    const day = "2026-12-14";
    const stamp = new Date().toISOString();
    const q1 = P.TranscriptItem.parse({
      type: "tool_call",
      threadId: "t-q",
      itemId: "iQ1",
      toolCallId: "Q1",
      title: "ask_question",
      status: "pending",
      createdAt: stamp,
      rawInput: { question: "先做什么？", options: ["先内测", "先公测"] },
    });
    const q2 = P.TranscriptItem.parse({
      type: "tool_call",
      threadId: "t-q",
      itemId: "iQ2",
      toolCallId: "Q2",
      title: "ask_question",
      status: "pending",
      createdAt: stamp,
      rawInput: { question: "选择海报颜色", options: ["红色", "蓝色"] },
    });

    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-q1-anchor",
          category: "answer_question",
          title: "先做什么？",
          summary: "测试顺序",
          options: [{ optionId: "alpha", label: "先内测", decisionText: "先内测", kind: "decide" }],
          locator: { projectName: "示例", threadId: "t-q", itemId: "iQ1" },
        },
        {
          decisionId: "dec-q2-anchor",
          category: "answer_question",
          title: "选择海报颜色",
          summary: "颜色",
          options: [{ optionId: "red", label: "红色", decisionText: "红色", kind: "decide" }],
          locator: { projectName: "示例", threadId: "t-q", itemId: "iQ2" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const host = {
      bus: { emit: () => {} },
      sessions: new Map(),
      questions: new Map<string, P.PendingQuestionCard>(),
      setQuestion: (id: string, q: P.PendingQuestionCard) => host.questions.set(id, q),
      closedQuestions: new Map(),
      questionStates: new Map(),
      isDisposed: () => false,
      db: { thread: () => ({ archived: false }) },
    };
    const turn = { turnId: "t1" };
    processQuestionToolUpdate(host as never, "t-q", turn as never, q1);
    processQuestionToolUpdate(host as never, "t-q", turn as never, q2);

    const answeredCalls: Array<[string, string]> = [];
    const fakeCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }) },
      store: { read: () => [q1, q2] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pending: () => [],
        pendingQuestion: (tid: string) => host.questions.get(tid) ?? null,
        answerQuestion: (tid: string, p: P.AnswerQuestionRequest) =>
          answerQuestionCommand(host as never, tid, p, (_h, _id, m) => {
            answeredCalls.push([p.toolCallId, m.text]);
            return { thread: { threadId: tid } as never, runId: "r", queued: false, deduplicated: false };
          }),
        resolve: vi.fn(),
      },
      nodeConfigs: () => [{ nodeId: "rem-1", label: "Rem", baseUrl: "http://127.0.0.1:9", token: "t", isLocal: false }],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "rem-1", online: true }] }),
    };

    // Q1 anchor MUST NOT deliver "先内测" to Q2!
    const oldRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-q1-anchor", optionId: "alpha", kind: "decide", decision: "先内测" }),
    );
    expect(oldRes.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
    expect(answeredCalls).toHaveLength(0);

    // Explicit remote paginated check (`targetNodeId: "rem-1"`, `hasMoreBefore: true`, `iQ1` scrolled out of tail `[q2]`) -> `not_waiting`!
    const detailSpy = vi.spyOn(RemoteKernelClient.prototype, "getThreadDetail").mockResolvedValue({
      epoch: "e",
      seq: 1,
      touchedFiles: [],
      thread: { archived: false } as never,
      items: [q2],
      pendingApprovals: [],
      pendingQuestion: host.questions.get("t-q") ?? null,
      hasMoreBefore: true,
    });
    const remoteAnswerSpy = vi.spyOn(RemoteKernelClient.prototype, "answerQuestion").mockImplementation(fakeCtx.engine.answerQuestion as never);
    onTestFinished(() => {
      detailSpy.mockRestore();
      remoteAnswerSpy.mockRestore();
    });

    const remotePaginated = await deliverDecisionToWaitingThread(
      fakeCtx as never,
      P.MorningDecideRequest.parse({
        source: "companion",
        decisionId: "dec-rem-page",
        decision: "红色",
        targetNodeId: "rem-1",
        targetThreadId: "t-q",
        targetItemId: "iQ1",
      }),
      { decisionId: "dec-rem-page", status: "decided", decisionText: "红色", sourceNodeId: "rem-1", decidedAt: stamp },
    );
    expect(detailSpy).toHaveBeenCalledTimes(2);
    expect(detailSpy).toHaveBeenNthCalledWith(2, "t-q", undefined, { itemId: "iQ1", around: 5 });
    expect(remotePaginated).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
    expect(answeredCalls).toHaveLength(0);

    // Meanwhile exact `iQ2` anchor DOES deliver to active Q2!
    const q2Res = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-q2-anchor", optionId: "red", kind: "decide", decision: "红色" }),
    );
    expect(q2Res.decisionReceipt?.threadDelivery?.delivered).toBe(true);
    expect(answeredCalls).toHaveLength(1);
    expect(answeredCalls[0]?.[0]).toBe("Q2");

    // P2-09 positive case: when { itemId: "iQ3", around: 5 } locates the anchor with no user/approval progression, delivers!
    const q3 = P.TranscriptItem.parse({
      type: "tool_call",
      threadId: "t-q-rem",
      itemId: "iQ3",
      toolCallId: "Q3",
      title: "ask_question",
      status: "pending",
      createdAt: stamp,
      rawInput: { question: "选择字体", options: ["黑体", "宋体"] },
    });
    processQuestionToolUpdate(host as never, "t-q-rem", { turnId: "t3" } as never, q3);
    answeredCalls.length = 0;
    detailSpy
      .mockResolvedValueOnce({
        epoch: "e",
        seq: 1,
        touchedFiles: [],
        thread: { archived: false } as never,
        items: [],
        pendingApprovals: [],
        pendingQuestion: host.questions.get("t-q-rem") ?? null,
        hasMoreBefore: true,
      })
      .mockResolvedValueOnce({
        epoch: "e",
        seq: 1,
        touchedFiles: [],
        thread: { archived: false } as never,
        items: [q3],
        pendingApprovals: [],
        pendingQuestion: host.questions.get("t-q-rem") ?? null,
        hasMoreBefore: false,
        anchorPresent: true,
      });
    const remoteAnchored = await deliverDecisionToWaitingThread(
      fakeCtx as never,
      P.MorningDecideRequest.parse({
        source: "companion",
        decisionId: "dec-rem-anchor-ok",
        decision: "黑体",
        targetNodeId: "rem-1",
        targetThreadId: "t-q-rem",
        targetItemId: "iQ3",
      }),
      { decisionId: "dec-rem-anchor-ok", status: "decided", decisionText: "黑体", sourceNodeId: "rem-1", decidedAt: stamp },
    );
    expect(remoteAnchored).toMatchObject({ attempted: true, delivered: true, deliveryKind: "question_answer" });
    expect(answeredCalls).toHaveLength(1);
    expect(answeredCalls[0]?.[0]).toBe("Q3");
  });

  it("P1-11, P1-12, P1-15: preserves suffix-deferred '推送暂不决定'/'暂不授权'/'先不定' & shared-prefix clauses, preserves sibling entry in 7-item `- 合并记录：` & cross-doc amend->revoke, and preserves v3 joint `coveredSubQuestionIds`", () => {
    // 1) P1-11: All suffix deferral & shared-prefix cases
    const cases: Array<[string, string, string]> = [
      ["内测启动顺序与代码推送时间", "先内测，推送暂不决定", "- 等他定：代码推送时间。"],
      ["内测启动顺序与代码推送时间", "先内测，推送暂不授权", "- 等他定：代码推送时间。"],
      ["内测启动顺序与代码推送时间", "先内测，推送先不定", "- 等他定：代码推送时间。"],
      ["内测启动顺序与代码推送时间", "先内测，推送等我确认", "- 等他定：代码推送时间。"],
      ["内测时间与内测范围", "内测时间定在周三", "- 等他定：内测范围。"],
    ];
    for (const [raw, reply, expected] of cases) {
      const { kbDir, store, ledger } = makeTmpKb("p1-r3-p111-");
      fs.writeFileSync(path.join(kbDir, "总览.md"), `# 总览\n\n## 在跑\n### 社交棋\n- 等他定：${raw}。\n\n## 结束\n`, "utf8");
      const id = hashContent(JSON.stringify(["社交棋", raw]));
      new MorningService(store, ledger).decide(
        P.MorningDecideRequest.parse({ source: "overview_md", decisionId: id, projectName: "社交棋", decision: reply }),
      );
      expect(store.readOptional("总览.md")).toContain(expected);
    }

    // 2) P1-12a: Write 7 decisions without project cards into 最近动态.md so items A and B are compacted into `- 合并记录：...`, then revoke A -> B MUST stay in `最近动态.md`!
    const { kbDir: kb7, store: store7, ledger: ledger7 } = makeTmpKb("p1-r3-merged-");
    const projLines = Array.from({ length: 7 }, (_, i) => `### 项目${i + 1}\n- 等他定：发布顺序。`).join("\n");
    fs.writeFileSync(path.join(kb7, "总览.md"), `# 总览\n\n## 在跑\n${projLines}\n\n## 结束\n`, "utf8");
    const svc7 = new MorningService(store7, ledger7);
    const ids7: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const pid = hashContent(JSON.stringify([`项目${i}`, "发布顺序"]));
      ids7.push(pid);
      svc7.decide(
        P.MorningDecideRequest.parse({ source: "overview_md", decisionId: pid, projectName: `项目${i}`, decision: `优先项目${i}` }),
      );
    }
    const beforeMerged = store7.readOptional("最近动态.md") ?? "";
    expect(beforeMerged).toContain("- 合并记录：");
    expect(beforeMerged).toContain(`[decisionId:${ids7[0]}]`);
    expect(beforeMerged).toContain(`[decisionId:${ids7[1]}]`);

    // Revoke 项目1 (`ids7[0]`) -> 项目1 removed, 项目2 (`ids7[1]`) preserved inside `- 合并记录：`!
    svc7.decide(
      P.MorningDecideRequest.parse({ source: "overview_md", decisionId: ids7[0], kind: "revoke", decision: "撤回项目1" }),
    );
    const afterMerged = store7.readOptional("最近动态.md") ?? "";
    expect(afterMerged).not.toContain(`[decisionId:${ids7[0]}]`);
    expect(afterMerged).toContain(`[decisionId:${ids7[1]}]`);
    expect(afterMerged).toContain("优先项目2");

    // 3) P1-12b: Fallback to 最近动态.md first, then project card appears, user amends (migrating to project card), then revokes -> BOTH docs clean!
    const { kbDir: kbMig, store: storeMig, ledger: ledgerMig } = makeTmpKb("p1-r3-mig-");
    const day = "2026-12-14";
    fs.writeFileSync(path.join(kbMig, "总览.md"), "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：无。\n\n## 结束\n", "utf8");
    const compMig = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-mig-1",
          category: "direction",
          title: "迁移测试",
          summary: "先无卡后有卡",
          options: [],
          locator: { projectName: "社交棋" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbMig, `晨报/${day}.md`), `# ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbMig, `晨报/${day}.companion.json`), JSON.stringify(compMig, null, 2), "utf8");
    const svcMig = new MorningService(storeMig, ledgerMig);
    svcMig.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-mig-1", decision: "初版结论" }));
    expect(storeMig.readOptional("最近动态.md")).toContain("[decisionId:dec-mig-1]");

    // Now create unique project card, amend, then revoke -> 0 residual lines in EITHER doc!
    fs.writeFileSync(path.join(kbMig, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n", "utf8");
    svcMig.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-mig-1", kind: "amend", decision: "改口结论" }));
    expect(storeMig.readOptional("项目卡-社交棋.md")).toContain("[decisionId:dec-mig-1]");
    expect(storeMig.readOptional("最近动态.md") ?? "").not.toContain("[decisionId:dec-mig-1]");

    svcMig.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-mig-1", kind: "revoke", decision: "撤回" }));
    expect(storeMig.readOptional("项目卡-社交棋.md") ?? "").not.toContain("[decisionId:dec-mig-1]");
    expect(storeMig.readOptional("最近动态.md") ?? "").not.toContain("[decisionId:dec-mig-1]");

    // 4) P1-15: Joint artifact acceptance ("opening" + "ending") on v2 -> v3 preserves `coveredSubQuestionIds: ["opening", "ending"]` -> clicking v3 joint option accepts BOTH at v3 so neither re-appears!
    const { root: rootArt, kbDir: kbArt, store: storeArt, ledger: ledgerArt } = makeTmpKb("p1-r3-art-");
    const d1 = "2026-12-13";
    const d2 = "2026-12-14";
    const makeVideoCards = (ver: string) => [
      {
        decisionId: "dec-vid-open",
        overviewDecisionId: "ov-vid",
        subQuestionId: "opening",
        subQuestionClause: "片头",
        category: "accept_artifact" as const,
        title: `成片片头 ${ver}`,
        summary: "片头验收",
        options: [
          {
            optionId: "opt-both",
            label: "片头和片尾均通过",
            decisionText: "片头和片尾均通过",
            coveredSubQuestionIds: ["opening", "ending"],
          },
        ],
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: ver },
      },
      {
        decisionId: "dec-vid-end",
        overviewDecisionId: "ov-vid",
        subQuestionId: "ending",
        subQuestionClause: "片尾",
        category: "accept_artifact" as const,
        title: `成片片尾 ${ver}`,
        summary: "片尾验收",
        options: [],
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: ver },
      },
    ];

    const compV2 = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: d1,
      finalizedAt: `${d1}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: makeVideoCards("v2"),
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbArt, `晨报/${d1}.md`), "# d1\n\n- ok", "utf8");
    fs.writeFileSync(path.join(kbArt, `晨报/${d1}.companion.json`), JSON.stringify(compV2, null, 2), "utf8");

    const svcArt = new MorningService(storeArt, ledgerArt);
    // [旧预期：未指定 kind="accept_artifact" 的选项靠中文文案猜通过 → 新预期：抛 HTTP 400 要求选择明确验收按钮；显式带 kind="accept_artifact" 才完成联合验收 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    expect(() =>
      svcArt.decide(
        P.MorningDecideRequest.parse({
          source: "companion",
          reportDate: d1,
          decisionId: "dec-vid-open",
          optionId: "opt-both",
          decision: "片头和片尾均通过",
        }),
      ),
    ).toThrow(/语义不明确/);

    // Accept v2 jointly with explicit kind: "accept_artifact"
    svcArt.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: d1,
        decisionId: "dec-vid-open",
        optionId: "opt-both",
        kind: "accept_artifact",
        decision: "片头和片尾均通过",
      }),
    );
    expect(resolveReportDecisionReceipts(storeArt, compV2)["dec-vid-end"]?.status).toBe("artifact_accepted");

    // Next day: v3 arrives -> BOTH cards pass filter AND `opt-both.coveredSubQuestionIds` stays `["opening", "ending"]`!
    const setsAfterV2 = readAnsweredAndSnoozedSets({ dir: rootArt, memory: storeArt }, Date.now());
    const compV3 = sanitizeAndBuildCompanion({
      rawCompanion: { featuredDecisions: makeVideoCards("v3"), highlights: [], missingSources: [], projectBriefCount: 1 },
      day: d2,
      nowIso: `${d2}T08:00:00Z`,
      missingSources: [],
      briefCount: 1,
      ...setsAfterV2,
    });
    expect(compV3.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-vid-open", "dec-vid-end"]);
    expect(compV3.featuredDecisions[0]?.options[0]?.coveredSubQuestionIds).toEqual(["opening", "ending"]);

    fs.writeFileSync(path.join(kbArt, `晨报/${d2}.md`), "# d2\n\n- ok", "utf8");
    fs.writeFileSync(path.join(kbArt, `晨报/${d2}.companion.json`), JSON.stringify(compV3, null, 2), "utf8");

    // Click "片头和片尾均通过" on v3 with explicit kind: "accept_artifact" -> BOTH opening & ending get v3 receipt and next run filters BOTH out at v3!
    svcArt.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: d2,
        decisionId: "dec-vid-open",
        optionId: "opt-both",
        kind: "accept_artifact",
        decision: "片头和片尾均通过",
      }),
    );
    expect(resolveReportDecisionReceipts(storeArt, compV3)["dec-vid-open"]?.artifactVersion).toBe("v3");
    expect(resolveReportDecisionReceipts(storeArt, compV3)["dec-vid-end"]?.artifactVersion).toBe("v3");

    const setsAfterV3 = readAnsweredAndSnoozedSets({ dir: rootArt, memory: storeArt }, Date.now());
    const compV3Repeat = sanitizeAndBuildCompanion({
      rawCompanion: { featuredDecisions: makeVideoCards("v3"), highlights: [], missingSources: [], projectBriefCount: 1 },
      day: "2026-12-15",
      nowIso: "2026-12-15T08:00:00Z",
      missingSources: [],
      briefCount: 1,
      ...setsAfterV3,
    });
    expect(compV3Repeat.featuredDecisions).toEqual([]);
  });

  it("Round-4 final 5 closures: blocks parenthesized conditions on authorize_once, blocks ordinary message anchor shared-'稍后再说' Q2 misdelivery, preserves '先别定推送时间'/3-clause range, removes merged entry containing '；', and records joint v3 '退回修改' as artifact_rejected", async () => {
    // 1) P0-01: Parenthesized conditions containing "仅限本次" MUST NOT be stripped to allow approval!
    const { root, kbDir, store, ledger } = makeTmpKb("p1-r4-p001-");
    const day = "2026-12-14";
    const compAuth = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-auth-paren",
          category: "authorize_once",
          title: "推送代码",
          summary: "单次推送",
          options: [{ optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "示例", threadId: "t-p", approvalId: "APP-P" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(compAuth, null, 2), "utf8");
    const appCalls: unknown[] = [];
    const authCtx = {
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
            approvalId: "APP-P",
            threadId: "t-p",
            createdAt: new Date().toISOString(),
            title: "Push",
            kind: "exec",
            rawInput: {},
            options: [{ optionId: "1", name: "Allow", kind: "allow_once" }],
          }),
        ],
        resolve: (_t: string, a: string, p: unknown) => {
          appCalls.push([a, p]);
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    for (const conditionalParen of [
      "确认（仅限本次，等测试通过后再推送）",
      "同意（仅限本次，等测试通过后再推送）",
      "同意（仅限本次，不要现在推送）",
    ]) {
      const deferRes = await handleMemoryModule(
        authCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-paren", kind: "authorize_once", decision: conditionalParen }),
      );
      expect(deferRes.decisionReceipt?.status).toBe("deferred");
      expect(deferRes.decisionReceipt?.userVerbatim).toBe(conditionalParen);
    }
    expect(appCalls).toHaveLength(0);
    expect(readMorningDecisionReceipts(store)["dec-auth-paren"]).toBeUndefined();
    expect(readMorningDecisionsLedgerDoc(store).deferredNotes["dec-auth-paren"]).toBeDefined();

    // 2) P0-02: Ordinary assistant message M1 ("先做内测还是公测？", options ["先内测", "稍后再说"]) followed by Q2 ("选择海报颜色", options ["红色", "蓝色", "稍后再说"]) -> clicking "先内测" MUST NOT answer Q2!
    const { root: rQ, kbDir: kbQ, store: storeQ, ledger: ledgerQ } = makeTmpKb("p1-r4-p002-");
    const stamp = new Date().toISOString();
    const m1 = P.TranscriptItem.parse({
      type: "assistant",
      threadId: "t-ord",
      itemId: "msg-q1",
      text: "先做内测还是公测？",
      createdAt: stamp,
    });
    const q2 = P.TranscriptItem.parse({
      type: "tool_call",
      threadId: "t-ord",
      itemId: "iQ2",
      toolCallId: "Q2",
      title: "ask_question",
      status: "pending",
      createdAt: stamp,
      rawInput: { question: "选择海报颜色", options: ["红色", "蓝色", "稍后再说"] },
    });
    const compQ = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-ord-m1",
          category: "answer_question",
          title: "先做内测还是公测？",
          summary: "普通消息锚点",
          options: [
            { optionId: "beta", label: "先内测", decisionText: "先内测", kind: "decide" },
            { optionId: "later", label: "稍后再说", decisionText: "稍后再说", kind: "decide" },
          ],
          locator: { projectName: "示例", threadId: "t-ord", itemId: "msg-q1" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbQ, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbQ, `晨报/${day}.companion.json`), JSON.stringify(compQ, null, 2), "utf8");
    const hostQ = {
      bus: { emit: () => {} },
      sessions: new Map(),
      questions: new Map<string, P.PendingQuestionCard>(),
      setQuestion: (id: string, q: P.PendingQuestionCard) => hostQ.questions.set(id, q),
      closedQuestions: new Map(),
      questionStates: new Map(),
      isDisposed: () => false,
      db: { thread: () => ({ archived: false }) },
    };
    processQuestionToolUpdate(hostQ as never, "t-ord", { turnId: "t1" } as never, q2);
    const qCalls: unknown[] = [];
    const qCtx = {
      dir: rQ,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }) },
      store: { read: () => [m1, q2] },
      memory: storeQ,
      ledger: ledgerQ,
      publishMemory: vi.fn(),
      engine: {
        pending: () => [],
        pendingQuestion: (tid: string) => hostQ.questions.get(tid) ?? null,
        answerQuestion: (tid: string, p: P.AnswerQuestionRequest) =>
          answerQuestionCommand(hostQ as never, tid, p, (_h, _id, m) => {
            qCalls.push([p.toolCallId, m.text]);
            return { thread: { threadId: tid } as never, runId: "r", queued: false, deduplicated: false };
          }),
        resolve: vi.fn(),
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };
    const ordRes = await handleMemoryModule(
      qCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-ord-m1", optionId: "beta", kind: "decide", decision: "先内测" }),
    );
    expect(ordRes.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
    expect(qCalls).toHaveLength(0);

    // 3) P1-11: Prefix "先别定/先别决定", time disambiguation "先内测，内测时间定在周三", and 3-clause "内测时间、内测范围与代码推送时间"
    const p111Cases: Array<[string, string, string]> = [
      ["内测启动顺序与代码推送时间", "先内测，先别定推送时间", "- 等他定：代码推送时间。"],
      ["内测启动顺序与代码推送时间", "先内测，先别决定推送时间", "- 等他定：代码推送时间。"],
      ["内测启动顺序与代码推送时间", "先内测，内测时间定在周三", "- 等他定：代码推送时间。"],
      ["内测时间、内测范围与代码推送时间", "内测时间定在周三，推送暂不决定", "- 等他定：内测范围与代码推送时间。"],
    ];
    for (const [raw, reply, expected] of p111Cases) {
      const { kbDir: kbC, store: stC, ledger: lgC } = makeTmpKb("p1-r4-p111-");
      fs.writeFileSync(path.join(kbC, "总览.md"), `# 总览\n\n## 在跑\n### 社交棋\n- 等他定：${raw}。\n\n## 结束\n`, "utf8");
      const cid = hashContent(JSON.stringify(["社交棋", raw]));
      new MorningService(stC, lgC).decide(
        P.MorningDecideRequest.parse({ source: "overview_md", decisionId: cid, projectName: "社交棋", decision: reply }),
      );
      expect(stC.readOptional("总览.md")).toContain(expected);
    }

    // 4) P1-12: 7 items in 最近动态.md where 项目1 verbatim contains Chinese semicolon "优先发布内测版；公测版下周发" -> revoke removes 100% of 项目1 and restores 总览.md!
    const { kbDir: kbSemi, store: stSemi, ledger: lgSemi } = makeTmpKb("p1-r4-semi-");
    const semiProjects = Array.from({ length: 7 }, (_, i) => `### 项目${i + 1}\n- 等他定：发布顺序。`).join("\n");
    fs.writeFileSync(path.join(kbSemi, "总览.md"), `# 总览\n\n## 在跑\n${semiProjects}\n\n## 结束\n`, "utf8");
    const svcSemi = new MorningService(stSemi, lgSemi);
    const semiIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const pid = hashContent(JSON.stringify([`项目${i}`, "发布顺序"]));
      semiIds.push(pid);
      const verbatim = i === 1 ? "优先发布内测版；公测版下周发" : `优先项目${i}`;
      svcSemi.decide(P.MorningDecideRequest.parse({ source: "overview_md", decisionId: pid, projectName: `项目${i}`, decision: verbatim }));
    }
    svcSemi.decide(P.MorningDecideRequest.parse({ source: "overview_md", decisionId: semiIds[0], kind: "revoke", decision: "撤回项目1" }));
    const recentAfterSemi = stSemi.readOptional("最近动态.md") ?? "";
    expect(recentAfterSemi).not.toContain("优先发布内测版");
    expect(recentAfterSemi).not.toContain("公测版下周发");
    expect(recentAfterSemi).toContain("优先项目2");
    expect(stSemi.readOptional("总览.md")).toContain("### 项目1\n- 等他定：发布顺序。");

    // 5) P1-15: Joint return option "片头和片尾均退回修改" (default `kind: "decide"`) AND custom "退回修改，片头字幕有误" MUST record `artifact_rejected @ v3` + `验收退回` (NEVER `artifact_accepted`)!
    const { kbDir: kbRej, store: stRej, ledger: lgRej } = makeTmpKb("p1-r4-rej-");
    const d1 = "2026-12-13";
    const d2 = "2026-12-14";
    const cardsV2 = [
      {
        decisionId: "dec-vid-open",
        overviewDecisionId: "ov-vid",
        subQuestionId: "opening",
        subQuestionClause: "片头",
        category: "accept_artifact" as const,
        title: "成片片头 v2",
        summary: "v2",
        options: [{ optionId: "opt-both", label: "片头和片尾均通过", decisionText: "片头和片尾均通过", coveredSubQuestionIds: ["opening", "ending"] }],
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v2" },
      },
      {
        decisionId: "dec-vid-end",
        overviewDecisionId: "ov-vid",
        subQuestionId: "ending",
        subQuestionClause: "片尾",
        category: "accept_artifact" as const,
        title: "成片片尾 v2",
        summary: "v2",
        options: [],
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v2" },
      },
    ];
    const cardsV3 = [
      {
        ...cardsV2[0]!,
        title: "成片片头 v3",
        options: [{ optionId: "return-both", label: "片头和片尾均退回修改", decisionText: "片头和片尾均退回修改", coveredSubQuestionIds: ["opening", "ending"] }],
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v3" },
      },
      {
        ...cardsV2[1]!,
        title: "成片片尾 v3",
        locator: { projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v3" },
      },
      {
        decisionId: "dec-vid-sub",
        category: "accept_artifact" as const,
        title: "成片字幕 v3",
        summary: "v3",
        options: [],
        locator: { projectName: "视频工坊", artifactRelPath: "out/subs.srt", artifactVersion: "v3" },
      },
    ];
    fs.writeFileSync(path.join(kbRej, `晨报/${d1}.md`), "# d1", "utf8");
    fs.writeFileSync(path.join(kbRej, `晨报/${d1}.companion.json`), JSON.stringify(P.MorningCompanion.parse({ schemaVersion: 1, date: d1, finalizedAt: `${d1}T08:00:00Z`, editorModel: "e", featuredDecisions: cardsV2, highlights: [], missingSources: [], projectBriefCount: 1 })), "utf8");
    const compRejV3 = P.MorningCompanion.parse({ schemaVersion: 1, date: d2, finalizedAt: `${d2}T08:00:00Z`, editorModel: "e", featuredDecisions: cardsV3, highlights: [], missingSources: [], projectBriefCount: 1 });
    fs.writeFileSync(path.join(kbRej, `晨报/${d2}.md`), "# d2", "utf8");
    fs.writeFileSync(path.join(kbRej, `晨报/${d2}.companion.json`), JSON.stringify(compRejV3), "utf8");

    const svcRej = new MorningService(stRej, lgRej);
    // [旧预期：未带 kind="accept_artifact" 的选项及自由文本 "退回修改，片尾字幕有误" 靠中文文案猜通过/退回 → 新预期：无显式 kind 均抛 HTTP 400；显式带 kind="accept_artifact" / kind="reject_artifact" 才记录对应状态 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    expect(() =>
      svcRej.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d1, decisionId: "dec-vid-open", optionId: "opt-both", decision: "片头和片尾均通过" })),
    ).toThrow(/语义不明确/);
    svcRej.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d1, decisionId: "dec-vid-open", optionId: "opt-both", kind: "accept_artifact", decision: "片头和片尾均通过" }));
    const rejV3 = svcRej.decide(
      P.MorningDecideRequest.parse({ source: "companion", reportDate: d2, decisionId: "dec-vid-open", optionId: "return-both", kind: "reject_artifact", decision: "片头和片尾均退回修改" }),
    );
    expect(rejV3.decisionReceipt?.status).toBe("artifact_rejected");
    const mirroredV3 = resolveReportDecisionReceipts(stRej, compRejV3);
    expect(mirroredV3["dec-vid-open"]?.status).toBe("artifact_rejected");
    expect(mirroredV3["dec-vid-end"]?.status).toBe("artifact_rejected");
    expect(stRej.readOptional("最近动态.md")).toContain("验收退回 片头和片尾均退回修改");
    expect(stRej.readOptional("最近动态.md")).not.toContain("验收通过 片头和片尾均退回修改");

    // Free-text rejection without explicit kind throws 400; explicit kind="reject_artifact" records `artifact_rejected` + `验收退回`!
    expect(() =>
      svcRej.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d2, decisionId: "dec-vid-sub", decision: "退回修改，片尾字幕有误" })),
    ).toThrow(/未明确通过或退回结论/);
    const rejCustomV3 = svcRej.decide(
      P.MorningDecideRequest.parse({ source: "companion", reportDate: d2, decisionId: "dec-vid-sub", kind: "reject_artifact", decision: "退回修改，片尾字幕有误" }),
    );
    expect(rejCustomV3.decisionReceipt?.status).toBe("artifact_rejected");
    expect(stRej.readOptional("最近动态.md")).toContain("验收退回 退回修改，片尾字幕有误");
  });

  it("Wave-C clean invariants: P0-01 non-auth card blocks approvalId, P1-01 colloquial & structured options, P1-02 artifact ambiguity blocks, P1-03 unknown compound preserves sibling, P1-04 workspace mutation blocks accept, P1-10 cross-entry revoke", async () => {
    const day = "2026-12-14";
    const stamp = `${day}T08:00:00.000Z`;

    // 1) P0-01 & P1-01: Direction card rejecting approvalId/authorize_once + clean structured/colloquial authorize_once
    const { root: r1, kbDir: kb1, store: st1, ledger: lg1 } = makeTmpKb("p1-wc-p001-");
    const resolved1: Array<[string, P.ResolveApprovalRequest]> = [];
    const comp1 = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-dir-plain",
          category: "direction",
          title: "普通方向选择",
          summary: "普通方向卡",
          options: [{ optionId: "opt-a", label: "先做内测", decisionText: "先做内测", kind: "decide" }],
          locator: { projectName: "社交棋", threadId: "t-p01" },
        },
        {
          decisionId: "dec-auth-biz",
          category: "authorize_once",
          title: "测试分支推送与付费接口单次授权",
          summary: "单次授权",
          options: [
            { optionId: "push-remote", label: "仅允许本次推送至远端仓库", decisionText: "仅允许本次推送至远端仓库", kind: "authorize_once", resolution: "confirmed" },
            { optionId: "gen-report", label: "仅允许本次生成测试报告", decisionText: "仅允许本次生成测试报告", kind: "authorize_once", resolution: "confirmed" },
            { optionId: "bad-conflict", label: "拒绝本次推送", decisionText: "拒绝本次推送", kind: "authorize_once", resolution: "confirmed" },
          ],
          locator: { projectName: "社交棋", threadId: "t-p01", approvalId: "APP-P" },
        },
        {
          decisionId: "dec-auth-high-sample",
          category: "authorize_once",
          title: "付费接口生成样片",
          summary: "预计消耗 $1.20",
          options: [
            { optionId: "opt-pay-sample", label: "仅允许本次调用付费接口生成样片", decisionText: "仅允许本次调用付费接口生成样片", kind: "authorize_once", resolution: "confirmed", requiresHighRiskConfirm: true },
          ],
          locator: { projectName: "视频工坊", threadId: "t-p01", approvalId: "APP-P" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kb1, `晨报/${day}.md`), `# ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kb1, `晨报/${day}.companion.json`), JSON.stringify(comp1), "utf8");

    const ctx1 = {
      dir: r1,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }), projects: () => [] },
      store: { read: () => [] },
      memory: st1,
      ledger: lg1,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "APP-P",
            threadId: "t-p01",
            createdAt: stamp,
            title: "git push",
            kind: "exec",
            rawInput: {},
            options: [
              { optionId: "1", name: "Allow once", kind: "allow_once" },
              { optionId: "2", name: "Reject", kind: "reject_once" },
            ],
          }),
        ],
        resolve: (_tid: string, appId: string, ans: P.ResolveApprovalRequest) => {
          resolved1.push([appId, ans]);
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // P0-01: direction card passing approvalId or kind="authorize_once" throws 400 and NEVER calls resolve()
    await expect(
      handleMemoryModule(
        ctx1 as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-dir-plain", targetApprovalId: "APP-P", decision: "允许" }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      handleMemoryModule(
        ctx1 as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-dir-plain", kind: "authorize_once", decision: "允许" }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    // [旧预期：bad-conflict 靠中文文案 "拒绝本次推送" 与 resolution="confirmed" 冲突抛 400 → 新预期：非字面精确拒绝词且 optionId 不含 reject/deny/cancel/refuse/no 时仅认结构化 resolution="confirmed" 返回 authorized_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    {
      const { root: rBc, kbDir: kbBc, store: stBc, ledger: lgBc } = makeTmpKb("p1-wc-badconflict-");
      fs.writeFileSync(path.join(kbBc, `晨报/${day}.md`), "# ok", "utf8");
      fs.writeFileSync(path.join(kbBc, `晨报/${day}.companion.json`), JSON.stringify(comp1), "utf8");
      const bcCalls: unknown[] = [];
      const badConflictRes = await handleMemoryModule(
        {
          ...ctx1,
          dir: rBc,
          memory: stBc,
          ledger: lgBc,
          engine: { ...ctx1.engine, resolve: (_t: string, a: string, p: unknown) => { bcCalls.push([a, p]); return {}; } },
        } as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-biz", optionId: "bad-conflict", kind: "authorize_once", decision: "拒绝本次推送" }),
      );
      expect(badConflictRes.decisionReceipt?.status).toBe("authorized_once");
      expect(bcCalls).toEqual([["APP-P", { optionId: "1" }]]);
    }

    // [旧预期：自由文本 "不能发" / "别执行" / "不发" 猜 reject_once 且 status="decided" → 新预期：非字面精确拒绝词一律保守 deferred 且 0 次调用；字面精确拒绝 "拒绝" 才调 reject_once → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    for (const badFree of ["不能发", "别执行", "不发"]) {
      const { root: rN, kbDir: kbN, store: stN, ledger: lgN } = makeTmpKb("p1-wc-neg-");
      fs.writeFileSync(path.join(kbN, `晨报/${day}.md`), "# ok", "utf8");
      fs.writeFileSync(path.join(kbN, `晨报/${day}.companion.json`), JSON.stringify(comp1), "utf8");
      const negCalls: unknown[] = [];
      const resN = await handleMemoryModule(
        {
          ...ctx1,
          dir: rN,
          memory: stN,
          ledger: lgN,
          engine: { ...ctx1.engine, resolve: (_t: string, a: string, p: unknown) => { negCalls.push([a, p]); return {}; } },
        } as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-biz", kind: "authorize_once", decision: badFree }),
      );
      expect(resN.decisionReceipt?.status).toBe("deferred");
      expect(negCalls).toHaveLength(0);
    }

    // [旧预期：口语自由文本 "好的，发吧" / "可以，就按这个办" / "行，发吧" / "准了" / "没问题，执行吧" 猜 authorized_once → 新预期：自由文本一律保守 deferred 且 0 次调用 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    for (const okFree of ["好的，发吧", "可以，就按这个办", "行，发吧", "准了", "没问题，执行吧"]) {
      const { root: rOk, kbDir: kbOk, store: stOk, ledger: lgOk } = makeTmpKb("p1-wc-ok-");
      fs.writeFileSync(path.join(kbOk, `晨报/${day}.md`), "# ok", "utf8");
      fs.writeFileSync(path.join(kbOk, `晨报/${day}.companion.json`), JSON.stringify(comp1), "utf8");
      const okCalls: unknown[] = [];
      const resOk = await handleMemoryModule(
        {
          ...ctx1,
          dir: rOk,
          memory: stOk,
          ledger: lgOk,
          engine: { ...ctx1.engine, resolve: (_t: string, a: string, p: unknown) => { okCalls.push([a, p]); return {}; } },
        } as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-biz", kind: "authorize_once", decision: okFree }),
      );
      expect(resOk.decisionReceipt?.status).toBe("deferred");
      expect(okCalls).toHaveLength(0);
    }

    const okOpt1 = await handleMemoryModule(
      ctx1 as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-biz", optionId: "push-remote", kind: "authorize_once", decision: "仅允许本次推送至远端仓库" }),
    );
    expect(okOpt1.decisionReceipt?.status).toBe("authorized_once");
    expect(resolved1).toEqual([["APP-P", { optionId: "1" }]]);

    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：客户端仅传 highRiskConfirmed:true 直接放行高危付费授权
    // 新预期：无服务端已验证落槌（consumedGavel）时即使传 highRiskConfirmed:true 仍抛 428，经落槌（consumedGavel:true）后放行 authorized_once
    const highSamplePayload = {
      source: "companion",
      reportDate: day,
      decisionId: "dec-auth-high-sample",
      optionId: "opt-pay-sample",
      kind: "authorize_once",
      requiresHighRiskConfirm: true,
      highRiskConfirmed: true,
      decision: "仅允许本次调用付费接口生成样片",
    };
    await expect(
      handleMemoryModule(ctx1 as never, makeMemoryReq(highSamplePayload)),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });

    const okSample = await handleMemoryModule(
      ctx1 as never,
      makeMemoryReq(highSamplePayload, { consumedGavel: true }),
    );
    expect(okSample.decisionReceipt?.status).toBe("authorized_once");

    // 2) P1-02: Artifact free-text "先不验收" -> 400; "再改一下" / "字幕太小，调大一点" -> artifact_rejected; "验收通过，无需修改" -> artifact_accepted
    const { kbDir: kbArt, store: stArt, ledger: lgArt } = makeTmpKb("p1-wc-art-");
    const compArt = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00Z`,
      editorModel: "e",
      featuredDecisions: [
        { decisionId: "dec-art-1", category: "accept_artifact", title: "成品1", summary: "s", options: [], locator: { projectName: "视频工坊", artifactRelPath: "out/a.mp4", artifactVersion: "v1" } },
        { decisionId: "dec-art-2", category: "accept_artifact", title: "成品2", summary: "s", options: [], locator: { projectName: "视频工坊", artifactRelPath: "out/b.mp4", artifactVersion: "v1" } },
        { decisionId: "dec-art-3", category: "accept_artifact", title: "成品3", summary: "s", options: [], locator: { projectName: "视频工坊", artifactRelPath: "out/c.mp4", artifactVersion: "v1" } },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbArt, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbArt, `晨报/${day}.companion.json`), JSON.stringify(compArt), "utf8");
    const svcArt = new MorningService(stArt, lgArt);
    for (const ambig of ["先不验收", "暂不验收", "晚点看", "已收到"]) {
      expect(() =>
        svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-1", decision: ambig })),
      ).toThrow();
    }
    // [旧预期：自由文本 "再改一下" / "字幕太小，调大一点" / "验收通过，无需修改" 靠中文文案猜退回/通过 → 新预期：无显式 kind 抛 HTTP 400；显式传入 kind="reject_artifact" / kind="accept_artifact" 才记录对应状态 → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    expect(() =>
      svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-1", decision: "再改一下" })),
    ).toThrow(/未明确通过或退回结论/);
    expect(() =>
      svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-2", decision: "字幕太小，调大一点" })),
    ).toThrow(/未明确通过或退回结论/);
    expect(() =>
      svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-3", decision: "验收通过，无需修改" })),
    ).toThrow(/未明确通过或退回结论/);
    expect(svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-1", kind: "reject_artifact", decision: "再改一下" })).decisionReceipt?.status).toBe("artifact_rejected");
    expect(svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-2", kind: "reject_artifact", decision: "字幕太小，调大一点" })).decisionReceipt?.status).toBe("artifact_rejected");
    expect(svcArt.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: day, decisionId: "dec-art-3", kind: "accept_artifact", decision: "验收通过，无需修改" })).decisionReceipt?.status).toBe("artifact_accepted");

    // 3) P1-03: Unknown scope on compound "- 等他定：内测顺序与代码推送。" ("先给员工试用" / "按方案A") NEVER deletes "代码推送"
    for (const vague of ["先给员工试用", "按方案A"]) {
      const { kbDir: kbU, store: stU, ledger: lgU } = makeTmpKb("p1-wc-unk-");
      fs.writeFileSync(path.join(kbU, "总览.md"), "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：内测顺序与代码推送。\n\n## 结束\n", "utf8");
      const cid = hashContent(JSON.stringify(["社交棋", "内测顺序与代码推送"]));
      new MorningService(stU, lgU).decide(P.MorningDecideRequest.parse({ source: "overview_md", decisionId: cid, projectName: "社交棋", decision: vague }));
      expect(stU.readOptional("总览.md")).toContain("- 等他定：内测顺序与代码推送。");
      expect(lgU.getOverviewPayload().decisions).toHaveLength(1);
    }

    // 4) P1-04 & P1-10: Overwritten workspace artifact blocks v2 accept (409); cross-entry revoke from dec-vid-end revokes dec-vid-open
    const { root: rMut, kbDir: kbMut, store: stMut, ledger: lgMut } = makeTmpKb("p1-wc-mut-");
    const wsDir = path.join(rMut, "workspace-video");
    fs.mkdirSync(path.join(wsDir, "out"), { recursive: true });
    const videoFile = path.join(wsDir, "out/video.mp4");
    fs.writeFileSync(videoFile, "v2-bytes", "utf8");
    const v2Sha = (await import("node:crypto")).createHash("sha256").update("v2-bytes").digest("hex");
    const compMut = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00Z`,
      editorModel: "e",
      featuredDecisions: [
        {
          decisionId: "dec-vid-open",
          overviewDecisionId: "ov-vid",
          subQuestionId: "opening",
          subQuestionClause: "片头",
          category: "accept_artifact",
          title: "片头 v2",
          summary: "v2",
          options: [{ optionId: "both", label: "片头片尾均通过", decisionText: "片头片尾均通过", kind: "accept_artifact", coveredSubQuestionIds: ["opening", "ending"] }],
          locator: { projectId: "p-vid", projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v2", artifactSha256: v2Sha },
        },
        {
          decisionId: "dec-vid-end",
          overviewDecisionId: "ov-vid",
          subQuestionId: "ending",
          subQuestionClause: "片尾",
          category: "accept_artifact",
          title: "片尾 v2",
          summary: "v2",
          options: [],
          locator: { projectId: "p-vid", projectName: "视频工坊", artifactRelPath: "out/video.mp4", artifactVersion: "v2", artifactSha256: v2Sha },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbMut, `晨报/${day}.md`), "# ok", "utf8");
    fs.writeFileSync(path.join(kbMut, `晨报/${day}.companion.json`), JSON.stringify(compMut), "utf8");
    const mutCtx = {
      dir: rMut,
      machine: { machineId: "local" },
      db: {
        thread: () => ({ archived: false }),
        projects: () => [{ projectId: "p-vid", machineId: "local", name: "视频工坊", cwd: wsDir, isSystem: false }],
        project: () => ({ projectId: "p-vid", machineId: "local", name: "视频工坊", cwd: wsDir, isSystem: false }),
      },
      store: { read: () => [] },
      memory: stMut,
      ledger: lgMut,
      publishMemory: vi.fn(),
      engine: { pendingQuestion: () => null, answerQuestion: vi.fn(), pending: () => [], resolve: vi.fn() },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // Accept while v2 matches -> succeeds, then revoke from sibling dec-vid-end (P1-10) -> succeeds!
    const accOk = await handleMemoryModule(
      mutCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-vid-open", optionId: "both", kind: "accept_artifact", decision: "片头片尾均通过" }),
    );
    expect(accOk.decisionReceipt?.status).toBe("artifact_accepted");
    const revEnd = await handleMemoryModule(
      mutCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-vid-end", kind: "revoke", decision: "撤回决定" }),
    );
    expect(revEnd.decisionReceipt?.status).toBe("revoked");
    expect(readMorningDecisionReceipts(stMut)["dec-vid-open"]?.status).toBe("revoked");

    // Overwrite workspace file with v3 -> GET report flags mutated, accept_artifact returns 409, reject_artifact still allowed!
    fs.writeFileSync(videoFile, "v3-bytes-new", "utf8");
    const reportMut = await handleMemoryModule(
      mutCtx as never,
      { ...(makeMemoryReq({}) as Record<string, unknown>), action: "", method: "GET", url: new URL(`http://localhost/api/overview/morning-report?date=${day}`) } as never,
    );
    expect(reportMut.artifactMutations?.["dec-vid-open"]?.mutated).toBe(true);
    await expect(
      handleMemoryModule(
        mutCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-vid-open", kind: "accept_artifact", decision: "验收通过" }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    const rejMut = await handleMemoryModule(
      mutCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-vid-open", kind: "reject_artifact", decision: "旧版退回" }),
    );
    expect(rejMut.decisionReceipt?.status).toBe("artifact_rejected");
  });
});
