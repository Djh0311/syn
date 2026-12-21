// @vitest-environment happy-dom
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { Entry } from "../src/kernel/acpEntries";
import { BotManager } from "../src/kernel/botManager";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import {
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantRecipe,
} from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleRoomsModule } from "../src/kernel/modules/rooms";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type { RoomSubchannelExecutor } from "../src/kernel/rooms/roomSubchannelTypes";
import { startKernel } from "../src/kernel/server";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { RoomConclusionExportModal } from "../src/renderer/features/bots/rooms/RoomConclusionExportModal";
import {
  DiscussionRoomSchema,
  ExportRoomConclusionResponseSchema,
  RoomRoundResponseSchema,
  type RoomMessage,
} from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const STAMP = "2026-12-16T08:00:00.000Z";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeFakeSubchannels(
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
      return { ok: res.ok, content: res.content, account: null, latencyMs: 5, threadId: input.threadId };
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

const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") respHeaders.set(k, v);
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

function mountHappyDom() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
  });
  return { win: window, host, root };
}

function createRoomsSeamHarness(opts: { withSupervisorBot: boolean }) {
  const dir = makeTempDir("r2-rooms-seam-");
  const projDir = makeTempDir("r2-rooms-proj-");
  fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
  const db = new IndexDb(dir);
  onTestFinished(() => db.sql.close());
  const bus = new EventBus(() => {});
  const transcriptStore = new TranscriptStore(dir);
  const memoryStore = new BotMemoryStore(dir);
  const project = db.createProject("node-local", "复核目标项目", projDir);

  const botSentLog: Array<{ botId: string; requestId: string; prompt: string }> = [];
  const newThreadSentLog: Array<{ threadId: string; requestId: string; text: string }> = [];
  let supervisorBusy = false;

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
      isThreadBusy: () => supervisorBusy,
      startThreadTurn: async ({ thread, requestId, text }) => {
        botSentLog.push({ botId: thread.botId ?? "unknown", requestId: requestId ?? "", prompt: text });
        return { runId: `run-${requestId}` };
      },
      enqueueThreadTurn: async ({ threadId, requestId, text }) => {
        const botId = db.thread(threadId).botId ?? "unknown";
        botSentLog.push({ botId, requestId: requestId ?? "", prompt: text });
        return { runId: `queued-${requestId}` };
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

  const addSupervisorBot = (name = "项目主管") =>
    bots.create({
      name,
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
      projectId: project.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(project),
    });

  let supervisorBotId: string | undefined;
  if (opts.withSupervisorBot) supervisorBotId = addSupervisorBot().botId;

  const engine = {
    sendMessage: async (threadId: string, payload: { requestId: string; text: string }) => {
      const existing = db.sql
        .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
        .get(threadId, payload.requestId) as { response_json: string } | undefined;
      if (existing) return { ...JSON.parse(existing.response_json), deduplicated: true };
      newThreadSentLog.push({ threadId, requestId: payload.requestId, text: payload.text });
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
    bots,
    ctx,
    project,
    supervisorBotId,
    addSupervisorBot,
    botSentLog,
    newThreadSentLog,
    setSupervisorBusy: (v: boolean) => { supervisorBusy = v; },
  };
}

describe("Astra R1 Follow-up Regressions · Discussion Rooms (3.1–3.7)", () => {
  it("3.1 in-place late summary update (A -> B) blocks approving B with seen A summary across button, quoted reply, and plain text reply (0 bot memory writes)", async () => {
    const dir = makeTempDir("r2-31-inplace-");
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const writtenBots: string[] = [];
    let summaryText = "## 共识\n- 方案A：保持现状\n## 待拍板\n- 暂无";
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async ({ memberId }) => ({
        ok: true,
        content: memberId === "__steward__" ? summaryText : `ack-${memberId}`,
      })),
      botMemory: {
        async appendApprovedRoomConclusion(botId: string) {
          writtenBots.push(botId);
        },
      },
    });

    const room = service.createRoom({
      title: "原地更新防错拍板组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-b" },
      ],
    });

    await service.appendMessages(room.roomId, [
      { messageId: "u1", kind: "user", roundId: "r1", mode: "mention", content: "议题", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: STAMP },
      { messageId: "a1", kind: "mention_reply", roundId: "r1", mode: "mention", memberId: "m1", botId: "bot-a", content: "观点A", status: "ok", createdAt: STAMP },
    ]);

    // Summary A created -> user sees summary A (messageId + hashA)
    const sumA = await runner.summarizeRound(room.roomId, { roundId: "r1" });
    const msgA = sumA.newMessages[0] as RoomMessage;
    const hashA = msgA.summaryHash ?? computeRoomSummaryHash(msgA);

    // Late seat arrives and appends a new steward summary B (append-only, never overwrites A in-place)
    await service.appendMessages(room.roomId, [
      { messageId: "a2", kind: "mention_reply", roundId: "r1", mode: "mention", memberId: "m2", botId: "bot-b", content: "晚到重大反对", lateArrival: true, status: "ok", createdAt: STAMP },
    ]);
    summaryText = "## 共识\n- 方案B：彻底重构数据库\n## 待拍板\n- 是否停机迁移";
    const sumB = await runner.summarizeRound(room.roomId, { roundId: "r1" });
    const msgB = sumB.newMessages[0] as RoomMessage;
    expect(msgB.messageId).not.toBe(msgA.messageId);
    expect(msgB.summaryHash ?? computeRoomSummaryHash(msgB)).not.toBe(hashA);

    // Path 1: Button approve with seen A summaryHash -> 409
    await expect(
      runner.approveConclusion(room.roomId, {
        roundId: "r1",
        summaryMessageId: msgA.messageId,
        summaryHash: hashA,
        approveAll: true,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Path 2: Quoted reply "方案没问题" with seen A summary -> MUST NOT auto-approve B
    await runner.runMentionRound(room.roomId, {
      prompt: "方案没问题",
      targetMemberIds: ["m1"],
      quotedMessageIds: [msgA.messageId],
      seenSummaryMessageId: msgA.messageId,
      seenSummaryHash: hashA,
    });

    // Path 3: Plain text reply "方案没问题" with seen A summary -> MUST NOT auto-approve B
    await runner.runMentionRound(room.roomId, {
      prompt: "方案没问题",
      targetMemberIds: ["m1"],
      seenSummaryMessageId: msgA.messageId,
      seenSummaryHash: hashA,
    });

    expect(writtenBots).toHaveLength(0);
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);
    expect(service.getRoom(room.roomId).approvals ?? []).toHaveLength(0);
  });

  it("3.2 rejects fabricated approvedItems ('换服务器') with 400; RoomConclusionExportModal partial approval writes only '选蓝色' to approval record, BotMemory, and dispatch prompt", async () => {
    const dir = makeTempDir("r2-32-subset-");
    const projDir = makeTempDir("r2-32-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const botMemoryWrites: string[] = [];
    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async () => ({
        ok: true,
        content: "## 共识\n- 选蓝色\n## 待拍板\n- 选红色",
      })),
      botMemory: {
        async appendApprovedRoomConclusion(_botId, input) {
          botMemoryWrites.push(input.conclusionMarkdown);
        },
      },
    });

    const room = service.createRoom({
      title: "弹窗部分拍板组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-a" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service.appendMessages(room.roomId, [
      { messageId: "u1", kind: "user", roundId: "r-color", mode: "mention", content: "配色方案", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a1", kind: "mention_reply", roundId: "r-color", mode: "mention", memberId: "m1", botId: "bot-a", content: "选蓝色或选红色", status: "ok", createdAt: STAMP },
    ]);
    const sumRes = await runner.summarizeRound(room.roomId, { roundId: "r-color" });
    const sumMsg = sumRes.newMessages[0] as RoomMessage;
    const sumHash = sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg);

    // 1) Fabricated item NOT in summary -> MUST reject with HTTP 400
    await expect(
      runner.approveConclusion(room.roomId, {
        roundId: "r-color",
        summaryMessageId: sumMsg.messageId,
        summaryHash: sumHash,
        approvedItems: ["换服务器"],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(botMemoryWrites).toHaveLength(0);

    // 2) Mount real RoomConclusionExportModal: keep "选蓝色" in approved & "选红色" in pending -> approve -> dispatch
    const { win, root } = mountHappyDom();
    const dispatchedPrompts: string[] = [];
    await act(async () => {
      root.render(
        h(RoomConclusionExportModal, {
          open: true,
          roomId: room.roomId,
          roundId: "r-color",
          projects: [{ projectId: "p-color", name: "配色项目", cwd: projDir, archived: false, isSystem: false } as never],
          defaultProjectId: "p-color",
          steward: sumMsg.steward,
          summaryMessageId: sumMsg.messageId,
          summaryHash: sumHash,
          onApproveAll: async (opts) => {
            const approved = await runner.approveConclusion(room.roomId, {
              roundId: opts.roundId,
              summaryMessageId: opts.summaryMessageId ?? sumMsg.messageId,
              summaryHash: opts.summaryHash ?? sumHash,
              approveAll: opts.approveAll,
              approvedItems: opts.approvedItems,
              bossNote: opts.bossNote,
            });
            return { approvedItems: approved.approvedItems, remainingPending: approved.remainingPending };
          },
          onSubmit: async (payload) => {
            await exportRoomConclusion(room.roomId, payload, {
              service,
              getProject: () => ({ projectId: "p-color", name: "配色项目", cwd: projDir }),
              listBots: () => [{ botId: "bot-sup", name: "主管", enabled: true, projectId: "p-color", isProjectAssistant: true }],
              sendBotMessage: async (_botId, prompt) => {
                dispatchedPrompts.push(prompt);
                return { threadId: "t-sup-color" };
              },
              createThreadAndSend: async () => ({ threadId: "t-unused" }),
            });
          },
          onClose: vi.fn(),
        }),
      );
    });

    const approvedArea = win.document.querySelector('[data-testid="export-section-approved"]') as unknown as HTMLTextAreaElement;
    const pendingArea = win.document.querySelector('[data-testid="export-section-pending"]') as unknown as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(approvedArea, "选蓝色");
      approvedArea.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      approvedArea.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      setter.call(pendingArea, "选红色");
      pendingArea.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      pendingArea.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    });
    expect(approvedArea.value).toBe("选蓝色");
    expect(pendingArea.value).toBe("选红色");

    const approveBtn = win.document.querySelector('[data-testid="export-approve-all-btn"]') as unknown as HTMLButtonElement;
    await act(async () => { approveBtn.click(); });

    const dispatchBtn = win.document.querySelector('[data-testid="export-dispatch-btn"]') as unknown as HTMLButtonElement;
    await act(async () => { dispatchBtn.click(); });

    const latestApproval = service.getRoom(room.roomId).approvals?.at(-1);
    expect(latestApproval?.approvedItems).toEqual(["选蓝色"]);
    expect(botMemoryWrites).toHaveLength(1);
    expect(botMemoryWrites[0]).toContain("选蓝色");
    expect(botMemoryWrites[0]).not.toContain("选红色");
    expect(dispatchedPrompts).toHaveLength(1);
    expect(dispatchedPrompts[0]).toContain("选蓝色");
    expect(dispatchedPrompts[0]).not.toContain("选红色");
  });

  it("3.3 RoomConclusionExportModal preserves pending text untouched and shows no approved tag when server returns 409 stale summary", async () => {
    const { win, host, root } = mountHappyDom();
    await act(async () => {
      root.render(
        h(RoomConclusionExportModal, {
          open: true,
          roomId: "room-stale-modal",
          roundId: "r-stale",
          projects: [{ projectId: "p-1", name: "项目1", cwd: "/tmp/p1", archived: false, isSystem: false } as never],
          defaultProjectId: "p-1",
          steward: {
            consensus: ["方案一"],
            divergences: [],
            pendingDecisions: ["方案二"],
            suggestions: [],
            suggestedFollowUps: [],
          },
          summaryMessageId: "sum-old",
          summaryHash: "hash-old",
          onApproveAll: async () => {
            throw Object.assign(new Error("总结已更新，请重新查看最新总结后再拍板"), { status: 409 });
          },
          onSubmit: vi.fn().mockResolvedValue(undefined),
          onClose: vi.fn(),
        }),
      );
    });

    const pendingBefore = (win.document.querySelector('[data-testid="export-section-pending"]') as unknown as HTMLTextAreaElement).value;
    expect(pendingBefore).toBe("方案一\n方案二");

    const approveBtn = win.document.querySelector('[data-testid="export-approve-all-btn"]') as unknown as HTMLButtonElement;
    await act(async () => { approveBtn.click(); });

    expect((win.document.querySelector('[data-testid="export-section-approved"]') as unknown as HTMLTextAreaElement).value).toBe("");
    expect((win.document.querySelector('[data-testid="export-section-pending"]') as unknown as HTMLTextAreaElement).value).toBe(pendingBefore);
    const modalText = win.document.body.textContent ?? "";
    expect(modalText).toContain("总结已更新");
    expect(modalText).not.toContain("已全归入已拍板");
    expect(modalText).not.toContain("已正式拍板");
  });

  it("3.4 snapshots participating botId per round: rebinding seat A from bot-A to bot-C before approval still writes ONLY bot-A (bot-B=0, bot-C=0, retry backfills bot-A only, evalMode skips)", async () => {
    const dir = makeTempDir("r2-34-rebind-");
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(dir) });
    const writtenBots: string[] = [];
    let failBotAOnce = true;

    const runner = new RoomRunner({
      service,
      dir,
      subchannels: makeFakeSubchannels(async () => ({ ok: true, content: "## 共识\n- 绑定快照项" })),
      botMemory: {
        async appendApprovedRoomConclusion(botId: string) {
          if (botId === "bot-A" && failBotAOnce) {
            failBotAOnce = false;
            throw new Error("simulated bot-A temporary write error");
          }
          writtenBots.push(botId);
        },
      },
    });

    const room = service.createRoom({
      title: "成员换绑快照组",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-A" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-B" },
      ],
    });

    // Only m1 (bot-A) actually participates; m2 (bot-B) does not answer
    await service.appendMessages(room.roomId, [
      { messageId: "u-rb", kind: "user", roundId: "r-rb", mode: "mention", content: "讨论", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-rb", kind: "mention_reply", roundId: "r-rb", mode: "mention", memberId: "m1", botId: "bot-A", content: "甲回答", status: "ok", createdAt: STAMP },
    ]);
    const sumRes = await runner.summarizeRound(room.roomId, { roundId: "r-rb" });
    const sumMsg = sumRes.newMessages[0] as RoomMessage;
    const sumHash = sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg);

    // Rebind seat m1 from bot-A to bot-C BEFORE boss approves round r-rb
    service.updateRoom(room.roomId, {
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-C" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-B" },
      ],
    });

    // Attempt 1 fails on bot-A, Attempt 2 retries -> ONLY bot-A gets written (bot-B = 0, bot-C = 0)
    const req = { roundId: "r-rb", summaryMessageId: sumMsg.messageId, summaryHash: sumHash, approveAll: true };
    try { await runner.approveConclusion(room.roomId, req); } catch { /* expected first write failure */ }
    expect(writtenBots).toEqual([]);

    await runner.approveConclusion(room.roomId, req);
    expect(writtenBots).toEqual(["bot-A"]);

    // Eval mode skips writeback completely even after rebind
    const evalRoom = service.createRoom({
      title: "考场换绑组",
      mode: "mention",
      evalMode: true,
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-A" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-B" },
      ],
    });
    await service.appendMessages(evalRoom.roomId, [
      { messageId: "eu", kind: "user", roundId: "r-ev", mode: "mention", content: "考题", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "ea", kind: "mention_reply", roundId: "r-ev", mode: "mention", memberId: "m1", botId: "bot-A", content: "答", status: "ok", createdAt: STAMP },
    ]);
    const evSum = await runner.summarizeRound(evalRoom.roomId, { roundId: "r-ev" });
    const evMsg = evSum.newMessages[0] as RoomMessage;
    const evRes = await runner.approveConclusion(evalRoom.roomId, {
      roundId: "r-ev",
      summaryMessageId: evMsg.messageId,
      summaryHash: evMsg.summaryHash ?? computeRoomSummaryHash(evMsg),
      approveAll: true,
    });
    expect(evRes.skippedEval).toBe(true);
    expect(writtenBots).toEqual(["bot-A"]);
  });

  it("3.5 (1) re-approving version B after unverified A dispatches B with fresh dispatchId; (2) adding supervisor bot before verifyOnly still promotes original no-supervisor thread receipt with 0 sends to new bot", async () => {
    // Part 1: Approval version A unverified -> re-approve version B -> B dispatches cleanly without reusing A's dispatchId
    {
      const h1 = createRoomsSeamHarness({ withSupervisorBot: true });
      const created = (await handleRoomsModule(
        h1.ctx as never,
        makeRoomReq("", "", "POST", {
          title: "多版本拍板派发组",
          mode: "mention",
          stewardEnabled: true,
          members: [{ memberId: "m1", label: "甲", entryId: "codex" }, { memberId: "m2", label: "乙", entryId: "codex" }],
        }),
      )) as { roomId: string };
      const store = new RoomStore(h1.dir);
      const sumA: RoomMessage = {
        messageId: "sum-v1",
        kind: "steward_summary",
        roundId: "r-ver",
        mode: "mention",
        content: "## 共识\n- 方案A",
        steward: { consensus: ["方案A"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
        status: "ok",
        createdAt: STAMP,
      };
      await store.appendMessagesAtomic(created.roomId, [
        { messageId: "u-v", kind: "user", roundId: "r-ver", mode: "mention", content: "方案", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
        { messageId: "a-v", kind: "mention_reply", roundId: "r-ver", mode: "mention", memberId: "m1", content: "方案A", status: "ok", createdAt: STAMP },
        sumA,
      ]);
      await handleRoomsModule(
        h1.ctx as never,
        makeRoomReq(created.roomId, "approve", "POST", {
          roundId: "r-ver",
          summaryMessageId: sumA.messageId,
          summaryHash: computeRoomSummaryHash(sumA),
          approveAll: true,
        }),
      );

      // Dispatch version A -> fail meta write once to leave A unverified
      let failMetaOnce = true;
      const origRename = fs.renameSync;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (failMetaOnce && h1.botSentLog.length >= 1 && String(newP).endsWith(`room-${created.roomId}.meta.json`)) {
          failMetaOnce = false;
          throw new Error("meta write failure on A");
        }
        return origRename(oldP, newP);
      });
      onTestFinished(() => renameSpy.mockRestore());

      const resA = (await handleRoomsModule(
        h1.ctx as never,
        makeRoomReq(created.roomId, "export-conclusion", "POST", {
          targetProjectId: h1.project.projectId,
          roundId: "r-ver",
          mode: "dispatch_supervisor",
          sections: { approved: ["方案A"], pending: [], suggestions: [] },
        }),
      )) as { exportReceipt: { dispatchId?: string; dispatchStatus?: string } };
      renameSpy.mockRestore();
      expect(resA.exportReceipt.dispatchStatus).toBe("unverified");
      expect(h1.botSentLog).toHaveLength(1);

      // Update summary to version B and approve B
      const sumB: RoomMessage = {
        messageId: "sum-v2",
        kind: "steward_summary",
        roundId: "r-ver",
        mode: "mention",
        content: "## 共识\n- 方案B（新版）",
        steward: { consensus: ["方案B（新版）"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
        status: "ok",
        createdAt: STAMP,
      };
      await store.appendMessagesAtomic(created.roomId, [sumB]);
      await handleRoomsModule(
        h1.ctx as never,
        makeRoomReq(created.roomId, "approve", "POST", {
          roundId: "r-ver",
          summaryMessageId: sumB.messageId,
          summaryHash: computeRoomSummaryHash(sumB),
          approveAll: true,
        }),
      );

      // Dispatch B -> MUST get new dispatchId & send B genuinely (total bot sends = 2, second prompt contains 方案B)
      const resB = (await handleRoomsModule(
        h1.ctx as never,
        makeRoomReq(created.roomId, "export-conclusion", "POST", {
          targetProjectId: h1.project.projectId,
          roundId: "r-ver",
          mode: "dispatch_supervisor",
          sections: { approved: ["方案B（新版）"], pending: [], suggestions: [] },
        }),
      )) as { exportReceipt: { dispatchId?: string; dispatchStatus?: string } };
      expect(resB.exportReceipt.dispatchStatus).toBe("accepted");
      expect(resB.exportReceipt.dispatchId).not.toBe(resA.exportReceipt.dispatchId);
      expect(h1.botSentLog).toHaveLength(2);
      expect(h1.botSentLog[1]?.prompt).toContain("方案B（新版）");
    }

    // Part 2: No supervisor initially -> unverified -> add supervisor bot -> verifyOnly promotes original thread receipt with 0 sends to new bot
    {
      const h2 = createRoomsSeamHarness({ withSupervisorBot: false });
      const created = (await handleRoomsModule(
        h2.ctx as never,
        makeRoomReq("", "", "POST", {
          title: "无主管后补主管核实组",
          mode: "mention",
          stewardEnabled: true,
          members: [{ memberId: "m1", label: "甲", entryId: "codex" }, { memberId: "m2", label: "乙", entryId: "codex" }],
        }),
      )) as { roomId: string };
      const store = new RoomStore(h2.dir);
      const sumMsg: RoomMessage = {
        messageId: "sum-ns",
        kind: "steward_summary",
        roundId: "r-ns",
        mode: "mention",
        content: "## 共识\n- 独立线程方案",
        steward: { consensus: ["独立线程方案"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
        status: "ok",
        createdAt: STAMP,
      };
      await store.appendMessagesAtomic(created.roomId, [
        { messageId: "u-ns", kind: "user", roundId: "r-ns", mode: "mention", content: "问题", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
        { messageId: "a-ns", kind: "mention_reply", roundId: "r-ns", mode: "mention", memberId: "m1", content: "答", status: "ok", createdAt: STAMP },
        sumMsg,
      ]);
      await handleRoomsModule(
        h2.ctx as never,
        makeRoomReq(created.roomId, "approve", "POST", {
          roundId: "r-ns",
          summaryMessageId: sumMsg.messageId,
          summaryHash: computeRoomSummaryHash(sumMsg),
          approveAll: true,
        }),
      );

      let failMetaOnce = true;
      const origRename = fs.renameSync;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (failMetaOnce && h2.newThreadSentLog.length >= 1 && String(newP).endsWith(`room-${created.roomId}.meta.json`)) {
          failMetaOnce = false;
          throw new Error("meta write failure on no-sup");
        }
        return origRename(oldP, newP);
      });
      onTestFinished(() => renameSpy.mockRestore());

      const dispatchId = randomUUID();
      const first = (await handleRoomsModule(
        h2.ctx as never,
        makeRoomReq(created.roomId, "export-conclusion", "POST", {
          targetProjectId: h2.project.projectId,
          roundId: "r-ns",
          mode: "dispatch_supervisor",
          dispatchId,
          sections: { approved: ["独立线程方案"], pending: [], suggestions: [] },
        }),
      )) as { exportReceipt: { dispatchStatus?: string } };
      renameSpy.mockRestore();
      expect(first.exportReceipt.dispatchStatus).toBe("unverified");
      expect(h2.newThreadSentLog).toHaveLength(1);

      // Add a new supervisor bot BEFORE verifying
      h2.addSupervisorBot("后补项目主管");

      const verified = (await handleRoomsModule(
        h2.ctx as never,
        makeRoomReq(created.roomId, "export-conclusion", "POST", {
          targetProjectId: h2.project.projectId,
          roundId: "r-ns",
          mode: "dispatch_supervisor",
          dispatchId,
          verifyOnly: true,
          sections: { approved: ["独立线程方案"], pending: [], suggestions: [] },
        }),
      )) as { exportReceipt: { dispatchStatus?: string; dispatchedBotId?: string | null; dispatchedThreadId?: string | null } };
      expect(verified.exportReceipt.dispatchStatus).toBe("accepted");
      expect(verified.exportReceipt.dispatchedThreadId).toBe(h2.newThreadSentLog[0]?.threadId);
      expect(verified.exportReceipt.dispatchedBotId).toBeNull();
      expect(h2.botSentLog).toHaveLength(0);
      expect(h2.newThreadSentLog).toHaveLength(1);
    }
  });

  it("3.6 real AcpEngine/TurnRunner + BotManager queued -> natural dequeue -> verifyOnly promotes to accepted with same dispatchId and 1 execution", async () => {
    const dir = makeTempDir("r2-36-real-queue-");
    const projDir = makeTempDir("r2-36-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const gateFile = path.join(dir, "release-turn1.gate");
    const promptLogFile = path.join(dir, "acp-prompts.log");
    const acpScript = path.join(dir, "queue-seam-acp.mjs");

    fs.writeFileSync(
      acpScript,
      `
import fs from "node:fs";
import { createInterface } from "node:readline";
let seq = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return send({ id, result: { sessionId: "qs-" + (++seq) } });
  if (method === "session/set_model" || method === "session/set_config_option") return send({ id, result: {} });
  if (method === "session/prompt") {
    const text = (params.prompt || []).map((p) => p.text || "").join("\\n");
    fs.appendFileSync(${JSON.stringify(promptLogFile)}, JSON.stringify({ text }) + "\\n");
    if (text.includes("HOLD_TURN_1")) {
      while (!fs.existsSync(${JSON.stringify(gateFile)})) {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    const isSteward = text.includes("## 共识") && text.includes("## 待拍板");
    const out = isSteward ? "## 共识\\n- 真实排队转正方案\\n## 待拍板\\n- 暂无" : "DONE";
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const mockEntry: Entry = {
      id: "queue-acp",
      label: "Queue Seam ACP",
      command: process.execPath,
      args: [acpScript],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: false, cancel: true },
      models: [{ modelId: "queue-v1", name: "Queue v1" }],
      defaultModelId: "queue-v1",
    };

    const gw = new GatewayService({
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      machine: { machineId: "r2-queue", displayName: "Queue", hostname: "localhost", osKind: "linux" },
      execFileImpl: async () => { throw new Error("offline"); },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gw.modelCatalog = async () => null;

    const authToken = "r2-36-tok";
    const kernel = await startKernel({
      dataDir: dir,
      entries: [mockEntry],
      entriesFile: path.join(dir, "entries.json"),
      port: 0,
      disableAutoMagpie: true,
      gatewayService: gw,
      authToken,
    });
    onTestFinished(async () => { await kernel.dispose(); });

    const client = new RemoteKernelClient(kernel.baseUrl, { token: authToken, fetch: nodeFetch });
    const targetProj = await client.createProject({ name: "QueueTarget", cwd: projDir });
    const supBot = await client.createBot({
      name: "排队主管",
      entryId: "queue-acp",
      mode: "persistent",
      projectId: targetProj.projectId,
      recipeContent: `${PROJECT_ASSISTANT_RECIPE_MARKER}\n负责排队验证。`,
    });

    const room = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "真实队列出队组",
        mode: "blind",
        stewardEnabled: true,
        targetProjectId: targetProj.projectId,
        members: [
          { memberId: "m1", label: "甲", entryId: "queue-acp", modelId: "queue-v1" },
          { memberId: "m2", label: "乙", entryId: "queue-acp", modelId: "queue-v1" },
        ],
      }),
    });

    const r1 = await client.request(`/api/rooms/${room.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ prompt: "真实排队讨论" }),
    });
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r1.room.messages.filter((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)).toHaveLength(0);
    const s1 = await client.request(`/api/rooms/${room.roomId}/summarize`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ roundId: r1.roundId }),
    });
    const stewardMsg = s1.room.messages.findLast((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)!;
    await client.request(`/api/rooms/${room.roomId}/approve`, z.object({ ok: z.literal(true) }), {
      method: "POST",
      body: JSON.stringify({
        roundId: r1.roundId,
        summaryMessageId: stewardMsg.messageId,
        summaryHash: stewardMsg.summaryHash ?? computeRoomSummaryHash(stewardMsg),
        approveAll: true,
      }),
    });

    // Start blocking turn 1 on supervisor bot so thread becomes busy
    const firstTurn = await client.request(
      `/api/bots/${supBot.botId}/messages`,
      z.object({ thread: z.object({ threadId: z.string() }) }),
      { method: "POST", body: JSON.stringify({ requestId: randomUUID(), text: "HOLD_TURN_1" }) },
    );
    await expect.poll(async () => (await client.getThreadDetail(firstTurn.thread.threadId)).thread.status).toBe("running");

    // Dispatch room conclusion while supervisor is busy -> real TurnRunner queues it
    const dispatchId = randomUUID();
    const queuedRes = await client.request(
      `/api/rooms/${room.roomId}/export-conclusion`,
      ExportRoomConclusionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          targetProjectId: targetProj.projectId,
          roundId: r1.roundId,
          mode: "dispatch_supervisor",
          dispatchId,
          sections: { approved: ["真实排队转正方案"], pending: [], suggestions: [] },
        }),
      },
    );
    expect(queuedRes.exportReceipt.dispatchStatus).toBe("queued");
    expect(queuedRes.exportReceipt.dispatchId).toBe(dispatchId);

    // Release turn 1 -> TurnRunner naturally dequeues & runs the conclusion dispatch once -> thread returns to idle
    fs.writeFileSync(gateFile, "go", "utf8");
    await expect
      .poll(async () => {
        const detail = await client.getThreadDetail(firstTurn.thread.threadId);
        const logText = fs.existsSync(promptLogFile) ? fs.readFileSync(promptLogFile, "utf8") : "";
        return detail.thread.status === "idle" && logText.includes("真实排队转正方案");
      }, { timeout: 10_000 })
      .toBe(true);

    // Verify-only checks real TurnRunner-updated idempotency receipt -> promotes queued to accepted without re-running
    const verifiedRes = await client.request(
      `/api/rooms/${room.roomId}/export-conclusion`,
      ExportRoomConclusionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          targetProjectId: targetProj.projectId,
          roundId: r1.roundId,
          mode: "dispatch_supervisor",
          dispatchId,
          verifyOnly: true,
          sections: { approved: ["真实排队转正方案"], pending: [], suggestions: [] },
        }),
      },
    );
    expect(verifiedRes.exportReceipt.dispatchStatus).toBe("completed");
    expect(verifiedRes.exportReceipt.dispatchId).toBe(dispatchId);

    const loggedDispatchRuns = fs
      .readFileSync(promptLogFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.includes("真实排队转正方案"));
    expect(loggedDispatchRuns).toHaveLength(1);
  });

  it("3.7 verifyOnly preserves exact conclusion file SHA-256 (all 3 sections + bossNote) and triggers 0 duplicate sends", async () => {
    const h37 = createRoomsSeamHarness({ withSupervisorBot: true });
    h37.setSupervisorBusy(true);
    const created = (await handleRoomsModule(
      h37.ctx as never,
      makeRoomReq("", "", "POST", {
        title: "核实不覆写文件组",
        mode: "mention",
        stewardEnabled: true,
        members: [{ memberId: "m1", label: "甲", entryId: "codex" }, { memberId: "m2", label: "乙", entryId: "codex" }],
      }),
    )) as { roomId: string };
    const store = new RoomStore(h37.dir);
    const sumMsg: RoomMessage = {
      messageId: "sum-37",
      kind: "steward_summary",
      roundId: "r-37",
      mode: "mention",
      content: "## 共识\n- 落地项A\n## 待拍板\n- 待定项B\n## 仅建议\n- 建议项C",
      steward: { consensus: ["落地项A"], divergences: [], pendingDecisions: ["待定项B"], suggestions: ["建议项C"], suggestedFollowUps: [] },
      status: "ok",
      createdAt: STAMP,
    };
    await store.appendMessagesAtomic(created.roomId, [
      { messageId: "u-37", kind: "user", roundId: "r-37", mode: "mention", content: "三段核验", targetMemberIds: ["m1"], status: "ok", createdAt: STAMP },
      { messageId: "a-37", kind: "mention_reply", roundId: "r-37", mode: "mention", memberId: "m1", content: "建议", status: "ok", createdAt: STAMP },
      sumMsg,
    ]);
    await handleRoomsModule(
      h37.ctx as never,
      makeRoomReq(created.roomId, "approve", "POST", {
        roundId: "r-37",
        summaryMessageId: sumMsg.messageId,
        summaryHash: computeRoomSummaryHash(sumMsg),
        approvedItems: ["落地项A"],
      }),
    );

    // Seed busy thread so dispatch lands in queued state with full 3-section file + bossNote
    await h37.bots.sendMessage(h37.supervisorBotId!, { requestId: "seed-37", text: "busy" });
    const dispatchId = randomUUID();
    const first = (await handleRoomsModule(
      h37.ctx as never,
      makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: h37.project.projectId,
        roundId: "r-37",
        mode: "dispatch_supervisor",
        dispatchId,
        bossNote: "优先保稳，待定项严禁提前改动",
        sections: { approved: ["落地项A"], pending: ["待定项B"], suggestions: ["建议项C"] },
      }),
    )) as { exportReceipt: { fileRelPath: string; dispatchStatus?: string } };
    expect(first.exportReceipt.dispatchStatus).toBe("queued");

    const absFile = path.join(h37.projDir, first.exportReceipt.fileRelPath);
    const bodyBefore = fs.readFileSync(absFile, "utf8");
    expect(bodyBefore).toContain("落地项A");
    expect(bodyBefore).toContain("待定项B");
    expect(bodyBefore).toContain("建议项C");
    expect(bodyBefore).toContain("优先保稳，待定项严禁提前改动");
    const hashBefore = sha256File(absFile);
    const sendsBefore = h37.botSentLog.length;

    // Call verifyOnly with empty/minimal client sections -> disk file SHA-256 MUST stay 100% identical & 0 new sends
    await handleRoomsModule(
      h37.ctx as never,
      makeRoomReq(created.roomId, "export-conclusion", "POST", {
        targetProjectId: h37.project.projectId,
        roundId: "r-37",
        mode: "dispatch_supervisor",
        dispatchId,
        verifyOnly: true,
        sections: { approved: ["落地项A"], pending: [], suggestions: [] },
      }),
    );
    expect(sha256File(absFile)).toBe(hashBefore);
    expect(h37.botSentLog).toHaveLength(sendsBefore);
  });
});
