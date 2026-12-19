import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BotManager } from "../src/kernel/botManager";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { buildProjectAssistantRecipe } from "../src/kernel/memory/projectAssistantFleet";
import { OperationFailure } from "../src/kernel/modules/domain";
import { handle as handleRoomsModule } from "../src/kernel/modules/rooms";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type { RoomSubchannelExecutor } from "../src/kernel/rooms/roomSubchannelTypes";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { RoomConclusionExportModal } from "../src/renderer/features/bots/rooms/RoomConclusionExportModal";
import type { RoomMessage } from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";

const STAMP = "2026-12-16T08:00:00.000Z";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeRoomSubchannels(
  handler: (input: { memberId: string; prompt: string }) => Promise<{ ok: boolean; content: string }>,
): RoomSubchannelExecutor {
  let seq = 0;
  return {
    async ensureSubchannel(input) {
      const now = new Date().toISOString();
      return {
        thread: {
          threadId: input.existingThreadId ?? `sub-${input.member.memberId}-${++seq}`,
          projectId: input.targetProjectId ?? "room-sys",
          entryId: input.member.entryId,
          title: input.member.label,
          status: "idle",
          archived: false,
          queuedCount: 0,
          originKind: "room",
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        } satisfies P.ThreadRecord,
        recreated: !input.existingThreadId,
        previousThreadId: null,
      };
    },
    async executeTurn(input) {
      const res = await handler({ memberId: input.ledger.memberId, prompt: input.prompt });
      return {
        ok: res.ok,
        content: res.content,
        account: null,
        latencyMs: 5,
        threadId: input.threadId,
      };
    },
    async cancelTurn() {},
    async switchAccount(_tid, account) {
      return { account };
    },
  };
}

function makeRoomReq(id: string, action: string, method: string, data?: Record<string, unknown>) {
  return {
    section: "rooms",
    id,
    action,
    sub: "",
    rest: [],
    url: new URL(`http://localhost/api/rooms/${id}${action ? `/${action}` : ""}`),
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

function createRealRoomsKernelHarness(opts: {
  withSupervisorBot: boolean;
  supervisorBusy?: () => boolean;
  failSendOnce?: boolean;
}) {
  const dir = makeTempDir(opts.withSupervisorBot ? "ff3-seam-sup-" : "ff3-seam-nosup-");
  const projDir = makeTempDir("ff3-seam-proj-");
  fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });

  const db = new IndexDb(dir);
  onTestFinished(() => db.sql.close());
  const bus = new EventBus(() => {});
  const transcriptStore = new TranscriptStore(dir);
  const memoryStore = new BotMemoryStore(dir);
  const project = db.createProject("node-local", "测试目标项目", projDir);

  let sendCount = 0;
  let remainingSendFailures = opts.failSendOnce ? 1 : 0;
  const entryStub = (id: string) => ({
    id,
    label: id,
    command: process.execPath,
    installed: true,
    capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true },
    models: [],
  });

  const bots = new BotManager(
    db,
    bus,
    transcriptStore,
    dir,
    {
      machineId: "node-local",
      getEntry: (id) => entryStub(id) as never,
      pickDefaultEntry: () => ({ entryId: "codex", modelId: "gpt-5" }),
      isThreadBusy: () => Boolean(opts.supervisorBusy?.()),
      startThreadTurn: async ({ thread, requestId }) => {
        if (remainingSendFailures > 0) {
          remainingSendFailures -= 1;
          throw new Error("simulated supervisor send failure");
        }
        sendCount += 1;
        return { runId: `run-${requestId}-${thread.threadId}` };
      },
      enqueueThreadTurn: async ({ threadId, requestId }) => {
        if (remainingSendFailures > 0) {
          remainingSendFailures -= 1;
          throw new Error("simulated supervisor enqueue failure");
        }
        sendCount += 1;
        return { runId: `queued-${requestId}-${threadId}` };
      },
      archiveThread: async (tid) => { db.update(tid, { archived: true }); },
      setThreadPermission: () => {},
      setDisabledMcpNames: () => {},
      setThreadEffort: () => {},
      getAccountOverride: () => undefined,
      setAccountOverride: () => {},
      switchThreadAccount: async (_tid, account) => ({ account }),
      runNativeCompact: async () => ({ ok: false }),
      summarizeHandoff: async () => "handoff",
      botMemory: memoryStore,
      subscribeAssistantDelta: () => () => {},
      subscribeThreadSettled: () => () => {},
    },
    { botMemoryStore: memoryStore },
  );

  let supervisorBotId: string | undefined;
  if (opts.withSupervisorBot) {
    const sup = bots.create({
      name: "项目主管",
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
      projectId: project.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(project),
    });
    expect(sup.isProjectAssistant).toBe(true);
    supervisorBotId = sup.botId;
  }

  const engine = {
    sendMessage: async (threadId: string, payload: { requestId: string; text: string }) => {
      const existing = db.sql
        .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
        .get(threadId, payload.requestId) as { response_json: string } | undefined;
      if (existing) {
        return { ...JSON.parse(existing.response_json), deduplicated: true };
      }
      if (remainingSendFailures > 0) {
        remainingSendFailures -= 1;
        throw new Error("simulated new-thread engine send failure");
      }
      sendCount += 1;
      const response = { thread: db.thread(threadId), runId: `run-${payload.requestId}`, queued: false, deduplicated: false };
      db.sql
        .prepare("INSERT INTO idempotency_requests VALUES(?,?,?,?,?)")
        .run(threadId, payload.requestId, response.runId, JSON.stringify(response), new Date().toISOString());
      return response;
    },
  };

  const ctx = {
    dir,
    db,
    bus,
    bots,
    engine,
    config: { machine: { machineId: "node-local" } },
    shutdown: new AbortController(),
    descriptors: () => [entryStub("codex")],
    entry: (id: string) => entryStub(id),
  };

  return {
    dir,
    projDir,
    db,
    bus,
    bots,
    ctx,
    project,
    supervisorBotId,
    getSendCount: () => sendCount,
    getProjectThreads: () => db.threads().filter((t) => t.projectId === project.projectId),
  };
}

describe("Fix-First Item 3 · Discussion Rooms: Unapproved Save, Approval Rules, Cross-Month Snapshot & 3-Path Dispatch Seam", () => {
  it("3.1 unapproved RoomConclusionExportModal prefills approved=[] (consensus in pending); save_followup writes 0 bot memories and INDEX.md is not marked dispatched", async () => {
    const win = new Window({ url: "http://localhost/" });
    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
      Node: globalThis.Node,
      Event: globalThis.Event,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      HTMLTextAreaElement: win.HTMLTextAreaElement,
      Node: win.Node,
      Event: win.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const host = win.document.createElement("div");
    win.document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    onTestFinished(async () => {
      await act(async () => { root.unmount(); });
      win.close();
      Object.assign(globalThis, prevGlobals);
    });

    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        h(RoomConclusionExportModal, {
          open: true,
          roomId: "room-unapproved",
          roundId: "r-1",
          projects: [{ projectId: "p-1", name: "测试项目", cwd: "/tmp/p1", archived: false, isSystem: false } as never],
          defaultProjectId: "p-1",
          steward: {
            consensus: ["采用增量 JSONL 存储"],
            divergences: ["是否保留旧缓存"],
            pendingDecisions: ["是否保留旧索引"],
            suggestions: ["补压测脚本"],
            suggestedFollowUps: [],
          },
          onClose: vi.fn(),
          onSubmit,
        }),
      );
    });

    const approvedInput = win.document.querySelector('[data-testid="export-section-approved"]') as unknown as HTMLTextAreaElement;
    const pendingInput = win.document.querySelector('[data-testid="export-section-pending"]') as unknown as HTMLTextAreaElement;
    expect(approvedInput.value.trim()).toBe("");
    expect(pendingInput.value).toContain("采用增量 JSONL 存储");
    expect(pendingInput.value).toContain("是否保留旧索引");

    // Backend save_followup writes 0 bot memories and never marks INDEX.md as dispatched
    const dir = makeTempDir("ff3-save-followup-");
    const projDir = makeTempDir("ff3-save-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "仅保存不写记忆组",
      mode: "blind",
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-1" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-2" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u1", kind: "user", roundId: "r-1", mode: "blind", content: "存储方案", status: "ok", createdAt: STAMP },
      { messageId: "a1", kind: "blind_answer", roundId: "r-1", mode: "blind", memberId: "m1", content: "采用 JSONL", status: "ok", createdAt: STAMP },
    ]);

    const botMemoryCalls: string[] = [];
    const saved = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-1",
        roundId: "r-1",
        mode: "save_followup",
        sections: {
          approved: ["采用增量 JSONL 存储"],
          pending: ["是否保留旧索引"],
          suggestions: ["补压测脚本"],
        },
      },
      {
        service,
        botMemory: {
          async appendApprovedRoomConclusion(botId: string) {
            botMemoryCalls.push(botId);
          },
        },
        getProject: () => ({ projectId: "p-1", name: "测试项目", cwd: projDir }),
        listBots: () => [],
        sendBotMessage: async () => ({ threadId: null }),
        createThreadAndSend: async () => ({ threadId: "t-unused" }),
      },
    );
    expect(botMemoryCalls).toHaveLength(0);
    expect(saved.exportReceipt.memoryWritebackCount).toBe(0);
    const indexMd = fs.readFileSync(path.join(projDir, "docs", "harness", "discussions", "INDEX.md"), "utf8");
    expect(indexMd).not.toContain("已派发");
  });

  it("3.2 approval rules: blocks missing summary/unrevealed/no-replies, 0-hit objection -> 400, stale summaryHash -> 409, participating bots only (2 of 3), evalMode=0, idempotent re-approve, and partial failure retry backfills only missing bot", async () => {
    const dir = makeTempDir("ff3-approve-rules-");
    const store = new RoomStore(dir);
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store });

    const writtenBots: string[] = [];
    let failBotBOnce = false;
    const botMemory = {
      async appendApprovedRoomConclusion(botId: string) {
        if (botId === "bot-b" && failBotBOnce) {
          failBotBOnce = false;
          throw new Error("simulated bot-b memory write failure");
        }
        writtenBots.push(botId);
      },
    };
    let stewardReplyText = "## 共识\n- 方案一：采用增量存储\n## 待拍板\n- 方案二：保留兼容索引\n## 仅建议\n- 补充压测";
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeRoomSubchannels(async () => ({ ok: true, content: stewardReplyText })),
      botMemory,
    });

    const room = service.createRoom({
      title: "三人讨论组",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-b" },
        { memberId: "m3", label: "丙", entryId: "gemini", botId: "bot-c" },
      ],
    });

    // 1) No replies -> cannot approve
    await service.appendMessages(room.roomId, [
      { messageId: "u-norep", kind: "user", roundId: "r-norep", mode: "mention", content: "无人回复轮", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: STAMP },
    ]);
    await expect(
      runner.approveConclusion(room.roomId, { roundId: "r-norep", summaryMessageId: "missing-s", summaryHash: "missing-h", approveAll: true }),
    ).rejects.toMatchObject({ status: expect.any(Number) });

    // 2) Unrevealed blind round -> cannot approve
    await service.appendMessages(
      room.roomId,
      [{ messageId: "u-unrev", kind: "user", roundId: "r-unrev", mode: "blind", content: "未揭晓轮", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: STAMP }],
      { unrevealedRoundId: "r-unrev" },
    );
    await service.stageBlindAnswer(room.roomId, "r-unrev", {
      messageId: "ba-1", kind: "blind_answer", roundId: "r-unrev", mode: "blind", memberId: "m1", content: "盲答1", status: "ok", createdAt: STAMP,
    });
    await expect(
      runner.approveConclusion(room.roomId, { roundId: "r-unrev", summaryMessageId: "unrev-s", summaryHash: "unrev-h", approveAll: true }),
    ).rejects.toMatchObject({ status: expect.any(Number) });

    // 3) Replies exist but no summary -> cannot approve
    await service.appendMessages(room.roomId, [
      { messageId: "u-nosum", kind: "user", roundId: "r-nosum", mode: "mention", content: "无总结轮", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: STAMP },
      { messageId: "rep-1", kind: "mention_reply", roundId: "r-nosum", mode: "mention", memberId: "m1", content: "回答1", status: "ok", createdAt: STAMP },
      { messageId: "rep-2", kind: "mention_reply", roundId: "r-nosum", mode: "mention", memberId: "m2", content: "回答2", status: "ok", createdAt: STAMP },
    ]);
    await expect(
      runner.approveConclusion(room.roomId, { roundId: "r-nosum", summaryMessageId: "nosum-s", summaryHash: "nosum-h", approveAll: true }),
    ).rejects.toMatchObject({ status: expect.any(Number) });

    // Summarize r-nosum (only m1 & m2 participated; m3 is bystander!)
    const sum1 = await runner.summarizeRound(room.roomId, { roundId: "r-nosum" });
    const summaryMsg1 = sum1.newMessages[0] as RoomMessage;
    const staleSummaryHash = summaryMsg1.summaryHash ?? computeRoomSummaryHash(summaryMsg1);

    // 4) Partial objection matching 0 items -> MUST return 400 and NEVER approve whole set
    await expect(
      runner.approveConclusion(room.roomId, {
        roundId: "r-nosum",
        summaryMessageId: summaryMsg1.messageId,
        summaryHash: staleSummaryHash,
        objections: ["第三项不行"],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(writtenBots).toHaveLength(0);
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);

    // 5) Late seat updates steward summary -> approving with old summaryHash returns 409
    stewardReplyText = "## 共识\n- 方案一：采用增量存储\n- 方案三：晚到席位补充安全检查\n## 待拍板\n- 方案二：保留兼容索引";
    const sum2 = await runner.summarizeRound(room.roomId, { roundId: "r-nosum" });
    const summaryMsg2 = sum2.newMessages[0] as RoomMessage;
    const freshSummaryHash = summaryMsg2.summaryHash ?? computeRoomSummaryHash(summaryMsg2);

    await expect(
      runner.approveConclusion(room.roomId, {
        roundId: "r-nosum",
        summaryMessageId: summaryMsg1.messageId,
        approveAll: true,
        summaryHash: staleSummaryHash,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(writtenBots).toHaveLength(0);

    // 6) Partial bot memory write failure on attempt 1 (bot-a ok, bot-b fails), retry backfills ONLY bot-b (bot-a NOT rewritten, bystander bot-c 0 writes!)
    failBotBOnce = true;
    const approvePayload = {
      roundId: "r-nosum",
      summaryMessageId: summaryMsg2.messageId,
      summaryHash: freshSummaryHash,
      approveAll: true,
    };
    try {
      await runner.approveConclusion(room.roomId, approvePayload);
    } catch {
      // Partial memory write failure may throw or report incomplete writeback
    }
    expect(writtenBots).toEqual(["bot-a"]);

    // Retry approve -> backfills ONLY missing bot-b, does NOT rewrite bot-a, bystander bot-c remains 0
    await runner.approveConclusion(room.roomId, approvePayload);
    expect(writtenBots.filter((b) => b === "bot-a")).toHaveLength(1);
    expect(writtenBots.filter((b) => b === "bot-b")).toHaveLength(1);
    expect(writtenBots.filter((b) => b === "bot-c")).toHaveLength(0);

    // 7) Duplicate approve on already-completed round -> 0 additional writes
    await runner.approveConclusion(room.roomId, approvePayload);
    expect(writtenBots).toHaveLength(2);

    // 8) evalMode: true exam room -> 0 bot memory writes
    const evalRoom = service.createRoom({
      title: "考场评估群",
      mode: "mention",
      evalMode: true,
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-b" },
      ],
    });
    await service.appendMessages(evalRoom.roomId, [
      { messageId: "eu1", kind: "user", roundId: "r-eval", mode: "mention", content: "考题", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: STAMP },
      { messageId: "ea1", kind: "mention_reply", roundId: "r-eval", mode: "mention", memberId: "m1", content: "答1", status: "ok", createdAt: STAMP },
    ]);
    const evalSum = await runner.summarizeRound(evalRoom.roomId, { roundId: "r-eval" });
    const evalSumMsg = evalSum.newMessages[0] as RoomMessage;
    const beforeEvalCount = writtenBots.length;
    const evalApprove = await runner.approveConclusion(evalRoom.roomId, {
      roundId: "r-eval",
      summaryMessageId: evalSumMsg.messageId,
      summaryHash: evalSumMsg.summaryHash ?? computeRoomSummaryHash(evalSumMsg),
      approveAll: true,
    });
    expect(evalApprove.skippedEval).toBe(true);
    expect(writtenBots).toHaveLength(beforeEvalCount);
  });

  it("3.3 cross-month dispatch uses server-side approved snapshot (tampered client approved ignored; save_followup while queued does not mutate dispatch snapshot)", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-12-16T10:00:00.000Z"));

    const dir = makeTempDir("ff3-crossmonth-");
    const projDir = makeTempDir("ff3-crossmonth-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeRoomSubchannels(async () => ({
        ok: true,
        content: "## 共识\n- 服务端真实拍板项A\n## 待拍板\n- 未拍板项B\n## 仅建议\n- 仅建议项C",
      })),
    });

    const room = service.createRoom({
      title: "跨月交办组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u-cm", kind: "user", roundId: "r-cm", mode: "mention", content: "拍板项", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: new Date().toISOString() },
      { messageId: "a-cm", kind: "mention_reply", roundId: "r-cm", mode: "mention", memberId: "m1", content: "建议A", status: "ok", createdAt: new Date().toISOString() },
    ]);
    const cmSum = await runner.summarizeRound(room.roomId, { roundId: "r-cm" });
    const cmSumMsg = cmSum.newMessages[0] as RoomMessage;
    await runner.approveConclusion(room.roomId, {
      roundId: "r-cm",
      summaryMessageId: cmSumMsg.messageId,
      summaryHash: cmSumMsg.summaryHash ?? computeRoomSummaryHash(cmSumMsg),
      approvedItems: ["服务端真实拍板项A"],
    });

    const dispatchedPrompts: string[] = [];
    const deps = {
      service,
      getProject: () => ({ projectId: "p-cm", name: "跨月项目", cwd: projDir }),
      listBots: () => [{ botId: "bot-sup", name: "主管", enabled: true, projectId: "p-cm", isProjectAssistant: true }],
      sendBotMessage: async (_botId: string, prompt: string) => {
        dispatchedPrompts.push(prompt);
        return { threadId: "t-sup-cm", queued: true };
      },
      createThreadAndSend: async () => ({ threadId: "t-unused" }),
    };

    // Save in Dec 2026
    await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-cm",
        roundId: "r-cm",
        mode: "save_followup",
        sections: { approved: ["服务端真实拍板项A"], pending: ["未拍板项B"], suggestions: ["仅建议项C"] },
      },
      deps,
    );

    // Jump to next month (Jan 2027) and attempt dispatch with TAMPERED client approved list
    vi.setSystemTime(new Date("2027-01-20T09:00:00.000Z"));
    const dispatched = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-cm",
        roundId: "r-cm",
        mode: "dispatch_supervisor",
        sections: { approved: ["客户端伪造越权项X"], pending: [], suggestions: [] },
      },
      deps,
    );

    expect(dispatchedPrompts).toHaveLength(1);
    expect(dispatchedPrompts[0]).toContain("服务端真实拍板项A");
    expect(dispatchedPrompts[0]).not.toContain("客户端伪造越权项X");
    const fileBodyBefore = fs.readFileSync(path.join(projDir, dispatched.exportReceipt.fileRelPath), "utf8");
    expect(fileBodyBefore).toContain("服务端真实拍板项A");
    expect(fileBodyBefore).not.toContain("客户端伪造越权项X");

    // While queued, another save_followup MUST NOT overwrite the dispatched approved snapshot
    await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-cm",
        roundId: "r-cm",
        mode: "save_followup",
        sections: { approved: ["排队期间篡改项Y"], pending: ["新待拍板Z"], suggestions: [] },
      },
      deps,
    );
    const fileBodyAfter = fs.readFileSync(path.join(projDir, dispatched.exportReceipt.fileRelPath), "utf8");
    expect(fileBodyAfter).toContain("服务端真实拍板项A");
    expect(fileBodyAfter).not.toContain("排队期间篡改项Y");
  });

  it.each([
    { label: "with supervisor bot", withSupervisorBot: true },
    { label: "without supervisor (new thread)", withSupervisorBot: false },
  ])(
    "3.4 dispatch 3-path + real seam ($label): (1) accepted, (2) failed + retry with same dispatchId executes once, (3) meta.json receipt write failure -> unverified + retry promotes to accepted with 1 thread & 1 run",
    async ({ withSupervisorBot }) => {
      const setupApprovedRoom = async (ctx: ReturnType<typeof createRealRoomsKernelHarness>["ctx"]) => {
        const created = (await handleRoomsModule(
          ctx as never,
          makeRoomReq("", "", "POST", {
            title: "派发三路径实测组",
            mode: "mention",
            stewardEnabled: true,
            members: [
              { memberId: "m1", label: "甲", entryId: "codex" },
              { memberId: "m2", label: "乙", entryId: "codex" },
            ],
          }),
        )) as { roomId: string };
        const store = new RoomStore(ctx.dir);
        const sumMsg: RoomMessage = {
          messageId: "s-d",
          kind: "steward_summary",
          roundId: "r-d",
          mode: "mention",
          content: "## 共识\n- 执行方案A",
          steward: { consensus: ["执行方案A"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
          status: "ok",
          createdAt: STAMP,
        };
        await store.appendMessagesAtomic(created.roomId, [
          { messageId: "u-d", kind: "user", roundId: "r-d", mode: "mention", content: "方案确认", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
          { messageId: "a-d", kind: "mention_reply", roundId: "r-d", mode: "mention", memberId: "m1", content: "确定方案A", status: "ok", createdAt: STAMP },
          sumMsg,
        ]);
        await handleRoomsModule(
          ctx as never,
          makeRoomReq(created.roomId, "approve", "POST", {
            roundId: "r-d",
            summaryMessageId: sumMsg.messageId,
            summaryHash: computeRoomSummaryHash(sumMsg),
            approveAll: true,
          }),
        );
        return created.roomId;
      };

      // Path 1: Normal dispatch -> accepted, 1 execution, 1 thread
      {
        const h1 = createRealRoomsKernelHarness({ withSupervisorBot });
        const roomId = await setupApprovedRoom(h1.ctx);
        const dispatchId = randomUUID();
        const res = (await handleRoomsModule(
          h1.ctx as never,
          makeRoomReq(roomId, "export-conclusion", "POST", {
            targetProjectId: h1.project.projectId,
            roundId: "r-d",
            mode: "dispatch_supervisor",
            dispatchId,
            sections: { approved: ["执行方案A"], pending: [], suggestions: [] },
          }),
        )) as { exportReceipt: { dispatchStatus?: string; dispatchedThreadId?: string | null } };
        expect(res.exportReceipt.dispatchStatus).toBe("accepted");
        expect(res.exportReceipt.dispatchedThreadId).toBeTruthy();
        expect(h1.getSendCount()).toBe(1);
        expect(h1.getProjectThreads()).toHaveLength(1);
        const indexMd = fs.readFileSync(path.join(h1.projDir, "docs", "harness", "discussions", "INDEX.md"), "utf8");
        expect(indexMd).toContain("已派发");
      }

      // Path 2: Send fails -> failed, INDEX.md NOT marked dispatched, retry with same dispatchId succeeds with 1 total execution
      {
        const h2 = createRealRoomsKernelHarness({ withSupervisorBot, failSendOnce: true });
        const roomId = await setupApprovedRoom(h2.ctx);
        const dispatchId = randomUUID();
        let failResult: unknown;
        try {
          failResult = await handleRoomsModule(
            h2.ctx as never,
            makeRoomReq(roomId, "export-conclusion", "POST", {
              targetProjectId: h2.project.projectId,
              roundId: "r-d",
              mode: "dispatch_supervisor",
              dispatchId,
              sections: { approved: ["执行方案A"], pending: [], suggestions: [] },
            }),
          );
        } catch (err) {
          failResult = err;
        }
        if (failResult && typeof failResult === "object" && "exportReceipt" in failResult) {
          expect((failResult as { exportReceipt: { dispatchStatus?: string } }).exportReceipt.dispatchStatus).toBe("failed");
        }
        expect(h2.getSendCount()).toBe(0);
        const indexPath = path.join(h2.projDir, "docs", "harness", "discussions", "INDEX.md");
        if (fs.existsSync(indexPath)) {
          expect(fs.readFileSync(indexPath, "utf8")).not.toContain("已派发");
        }

        // Retry with SAME dispatchId -> succeeds with exactly 1 execution & 1 thread
        const retryRes = (await handleRoomsModule(
          h2.ctx as never,
          makeRoomReq(roomId, "export-conclusion", "POST", {
            targetProjectId: h2.project.projectId,
            roundId: "r-d",
            mode: "dispatch_supervisor",
            dispatchId,
            sections: { approved: ["执行方案A"], pending: [], suggestions: [] },
          }),
        )) as { exportReceipt: { dispatchStatus?: string } };
        expect(retryRes.exportReceipt.dispatchStatus).toBe("accepted");
        expect(h2.getSendCount()).toBe(1);
        expect(h2.getProjectThreads()).toHaveLength(1);
      }

      // Path 3: Send accepted, then meta.json receipt write fails -> unverified; retry with same dispatchId checks receipt & promotes to accepted (1 thread, 1 execution!)
      {
        const h3 = createRealRoomsKernelHarness({ withSupervisorBot });
        const roomId = await setupApprovedRoom(h3.ctx);
        const dispatchId = randomUUID();

        let failMetaOnce = true;
        const origRenameSync = fs.renameSync;
        const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
          if (failMetaOnce && h3.getSendCount() >= 1 && String(newPath).endsWith(`room-${roomId}.meta.json`)) {
            failMetaOnce = false;
            throw new Error("simulated meta.json receipt write failure");
          }
          return origRenameSync(oldPath, newPath);
        });
        onTestFinished(() => renameSpy.mockRestore());

        let firstAttempt: unknown;
        try {
          firstAttempt = await handleRoomsModule(
            h3.ctx as never,
            makeRoomReq(roomId, "export-conclusion", "POST", {
              targetProjectId: h3.project.projectId,
              roundId: "r-d",
              mode: "dispatch_supervisor",
              dispatchId,
              sections: { approved: ["执行方案A"], pending: [], suggestions: [] },
            }),
          );
        } catch (err) {
          firstAttempt = err;
        }
        expect(h3.getSendCount()).toBe(1);
        expect(h3.getProjectThreads()).toHaveLength(1);
        if (firstAttempt && typeof firstAttempt === "object" && "exportReceipt" in firstAttempt && !(firstAttempt instanceof OperationFailure)) {
          expect((firstAttempt as { exportReceipt: { dispatchStatus?: string } }).exportReceipt.dispatchStatus).toBe("unverified");
        }
        renameSpy.mockRestore();

        // Retry with SAME dispatchId -> checks receipt, promotes to accepted, does NOT re-execute or create a 2nd thread!
        const retryRes = (await handleRoomsModule(
          h3.ctx as never,
          makeRoomReq(roomId, "export-conclusion", "POST", {
            targetProjectId: h3.project.projectId,
            roundId: "r-d",
            mode: "dispatch_supervisor",
            dispatchId,
            sections: { approved: ["执行方案A"], pending: [], suggestions: [] },
          }),
        )) as { exportReceipt: { dispatchStatus?: string } };
        expect(retryRes.exportReceipt.dispatchStatus).toBe("accepted");
        expect(h3.getSendCount()).toBe(1);
        expect(h3.getProjectThreads()).toHaveLength(1);
      }
    },
  );

  it("3.5 supervisor busy returning queued records dispatchStatus='queued' truthfully instead of falsely marking accepted", async () => {
    const hBusy = createRealRoomsKernelHarness({ withSupervisorBot: true, supervisorBusy: () => true });
    const created = (await handleRoomsModule(
      hBusy.ctx as never,
      makeRoomReq("", "", "POST", {
        title: "主管忙碌排队组",
        mode: "mention",
        stewardEnabled: true,
        members: [
          { memberId: "m1", label: "甲", entryId: "codex" },
          { memberId: "m2", label: "乙", entryId: "codex" },
        ],
      }),
    )) as { roomId: string };
    const store = new RoomStore(hBusy.ctx.dir);
    const sumMsgQ: RoomMessage = {
      messageId: "s-q",
      kind: "steward_summary",
      roundId: "r-q",
      mode: "mention",
      content: "## 共识\n- 执行方案Q",
      steward: { consensus: ["执行方案Q"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
      status: "ok",
      createdAt: STAMP,
    };
    await store.appendMessagesAtomic(created.roomId, [
      { messageId: "u-q", kind: "user", roundId: "r-q", mode: "mention", content: "排队测试", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-q", kind: "mention_reply", roundId: "r-q", mode: "mention", memberId: "m1", content: "方案Q", status: "ok", createdAt: STAMP },
      sumMsgQ,
    ]);
    await handleRoomsModule(
      hBusy.ctx as never,
      makeRoomReq(created.roomId, "approve", "POST", {
        roundId: "r-q",
        summaryMessageId: sumMsgQ.messageId,
        summaryHash: computeRoomSummaryHash(sumMsgQ),
        approveAll: true,
      }),
    );

    // First send creates the supervisor primary thread so it exists and is marked busy
    await hBusy.bots.sendMessage(hBusy.supervisorBotId!, { requestId: "seed-busy-turn", text: "正在执行的旧任务" });

    const res = (await handleRoomsModule(
      hBusy.ctx as never,
      makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: hBusy.project.projectId,
        roundId: "r-q",
        mode: "dispatch_supervisor",
        dispatchId: randomUUID(),
        sections: { approved: ["执行方案Q"], pending: [], suggestions: [] },
      }),
    )) as { exportReceipt: { dispatchStatus?: string } };

    expect(res.exportReceipt.dispatchStatus).toBe("queued");
    expect(res.exportReceipt.dispatchStatus).not.toBe("accepted");
  });
});
