import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { buildQuotedDiscussionPrompt } from "../src/kernel/rooms/roomQuoteBuilder";
import { RoomRunner, buildLightweightHistoryContext } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { classifyRoomError, computeRoomSummaryHash, detectBossApprovalIntent, executeRoomApproval } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type {
  ApprovedRoomConclusionWriteInput,
  RoomBotMemoryWriter,
  RoomSubchannelExecutor,
} from "../src/kernel/rooms/roomSubchannelTypes";
import { startKernel } from "../src/kernel/server";
import {
  DiscussionRoomSchema,
  ROOM_BOT_MEMORY_BLOCK_MAX_BYTES,
  ROOM_IDLE_DISTILL_MS,
  ROOM_SEAT_STOPPED_MESSAGE,
  RoomDraftPayloadSchema,
  type RoomStreamWsEvent,
  type RoomUpdatedWsEvent,
} from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function makeFakeSubchannels(
  handler: (input: {
    memberId: string;
    threadId: string;
    prompt: string;
    signal?: AbortSignal;
    onDelta?: (d: string) => void;
  }) => Promise<{ ok: boolean; content: string; error?: string; account?: string | null }>,
) {
  const switchCalls: Array<{ threadId: string; account: string | null }> = [];
  const cancelledThreads: string[] = [];
  const abortByThread = new Map<string, AbortController>();
  let seq = 0;

  const executor: RoomSubchannelExecutor = {
    async ensureSubchannel(input) {
      const now = new Date().toISOString();
      const threadId = input.existingThreadId ?? `sub-${input.member.memberId}-${++seq}`;
      return {
        thread: {
          threadId,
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
      const local = new AbortController();
      abortByThread.set(input.threadId, local);
      const sig = input.signal ? AbortSignal.any([input.signal, local.signal]) : local.signal;
      try {
        const res = await handler({
          memberId: input.ledger.memberId,
          threadId: input.threadId,
          prompt: input.prompt,
          signal: sig,
          onDelta: input.onDelta,
        });
        return {
          ok: res.ok,
          content: res.content,
          account: res.account ?? input.accountOverride ?? null,
          latencyMs: 5,
          ...(res.error ? { error: res.error } : {}),
          threadId: input.threadId,
        };
      } finally {
        abortByThread.delete(input.threadId);
      }
    },
    async cancelTurn(threadId) {
      cancelledThreads.push(threadId);
      abortByThread.get(threadId)?.abort();
    },
    async switchAccount(threadId, account) {
      switchCalls.push({ threadId, account });
      return { account };
    },
  };
  return { executor, switchCalls, cancelledThreads };
}

describe("Wave 1A Rooms Kernel Clean Rewrite", () => {
  it("supports legacy room-<id>.json read-only view and migrates seamlessly to JSONL on first write", async () => {
    const dir = makeTempDir("w1a-legacy-");
    const store = new RoomStore(dir);
    fs.mkdirSync(store.roomsDir, { recursive: true, mode: 0o700 });
    const legacyId = "legacy-room-1";
    const legacyFile = path.join(store.roomsDir, `room-${legacyId}.json`);
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        roomId: legacyId,
        title: "历史讨论组",
        mode: "mention",
        stewardEnabled: false,
        members: [
          { memberId: "m1", label: "甲", entryId: "claude" },
          { memberId: "m2", label: "乙", entryId: "codex" },
        ],
        archived: false,
        messages: [
          { messageId: "old-u1", kind: "user", roundId: "r0", mode: "mention", content: "老问题", status: "ok", createdAt: "2025-01-01T00:00:00.000Z" },
          { messageId: "old-a1", kind: "mention_reply", roundId: "r0", mode: "mention", memberId: "m1", memberLabel: "甲", content: "老回答", status: "ok", createdAt: "2025-01-01T00:00:01.000Z" },
        ],
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:01.000Z",
      }),
      "utf8",
    );

    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store });
    expect(service.listRooms(true).map((r) => r.roomId)).toEqual([legacyId]);
    const readOnly = service.getRoom(legacyId);
    expect(readOnly.messages).toHaveLength(2);
    expect(fs.existsSync(path.join(store.roomsDir, `room-${legacyId}.meta.json`))).toBe(false);
    expect(fs.existsSync(legacyFile)).toBe(true);

    const { executor } = makeFakeSubchannels(async ({ memberId }) => ({ ok: true, content: `新回复-${memberId}` }));
    const runner = new RoomRunner({ service, dir, subchannels: executor });
    await runner.runMentionRound(legacyId, { prompt: "@甲 继续讨论" });

    expect(fs.existsSync(legacyFile)).toBe(true);
    expect(fs.existsSync(path.join(store.roomsDir, `room-${legacyId}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(store.roomsDir, `room-${legacyId}.jsonl`))).toBe(true);
    const migrated = service.getRoom(legacyId);
    expect(migrated.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it("supports 6-member creation and adding 5th/6th member without shifting historical signatures", async () => {
    const dir = makeTempDir("w1a-6members-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });

    const sixRoom = service.createRoom({
      title: "六席会诊组",
      mode: "blind",
      members: Array.from({ length: 6 }, (_, i) => ({ label: `席位${i + 1}`, entryId: "claude" })),
    });
    expect(sixRoom.members.map((m) => m.memberId)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);

    const fourRoom = service.createRoom({
      title: "扩容测试组",
      mode: "mention",
      stewardEnabled: false,
      members: Array.from({ length: 4 }, (_, i) => ({ label: `原席${i + 1}`, entryId: "claude" })),
    });
    const { executor } = makeFakeSubchannels(async ({ memberId }) => ({ ok: true, content: `ok-${memberId}` }));
    const runner = new RoomRunner({ service, dir, subchannels: executor });
    await runner.runMentionRound(fourRoom.roomId, { prompt: "@原席2 发言" });

    // Remove m2, keep m1/m3/m4, add 2 new members -> must get monotonic m5, m6 (never reusing m2!)
    const updated = service.updateRoom(fourRoom.roomId, {
      members: [
        { memberId: "m1", label: "原席1", entryId: "claude" },
        { memberId: "m3", label: "原席3", entryId: "claude" },
        { memberId: "m4", label: "原席4", entryId: "claude" },
        { label: "新席A", entryId: "codex" },
        { label: "新席B", entryId: "lenny" },
      ],
    });
    expect(updated.members.map((m) => m.memberId)).toEqual(["m1", "m3", "m4", "m5", "m6"]);
    const histMsg = updated.messages.find((m) => m.kind === "mention_reply")!;
    expect(histMsg.memberId).toBe("m2");
    expect(histMsg.memberLabel).toBe("原席2");
  });

  it("enforces blind isolation, blocks quoting unrevealed answers, and assigns fresh seq on reveal so cursors never skip", async () => {
    const dir = makeTempDir("w1a-blind-seq-");
    const events: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const bus = { emit: (ev: RoomUpdatedWsEvent | RoomStreamWsEvent) => events.push(ev) } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "盲评防偷窥组",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "快席", entryId: "claude" },
        { memberId: "m2", label: "慢席", entryId: "codex" },
      ],
    });

    let releaseM2!: () => void;
    const m2Gate = new Promise<void>((resolve) => { releaseM2 = resolve; });
    const m1Prompts: string[] = [];

    const { executor } = makeFakeSubchannels(async ({ memberId, prompt, onDelta }) => {
      if (memberId === "m1") {
        m1Prompts.push(prompt);
        onDelta?.("M1_SECRET_ALPHA");
        return { ok: true, content: "M1_SECRET_ALPHA" };
      }
      onDelta?.("M2_SECRET_BETA");
      await m2Gate;
      return { ok: true, content: "M2_SECRET_BETA" };
    });

    const runner = new RoomRunner({ service, dir, subchannels: executor, emitEvent: (ev) => events.push(ev) });
    const blindRes = await runner.runBlindRound(room.roomId, { prompt: "盲评议题", async: true });
    await vi.waitFor(() => {
      const meta = service.getRoomMeta(room.roomId);
      expect(meta.stagedBlindAnswers[blindRes.roundId]?.length).toBe(1);
    });

    // While m2 is still running: m1 is staged, hidden from getRoom, activeStreams masked, and quotes rejected
    const midRoom = service.getRoom(room.roomId);
    expect(midRoom.unrevealedRoundIds).toContain(blindRes.roundId);
    expect(midRoom.messages.some((m) => m.content.includes("M1_SECRET_ALPHA"))).toBe(false);
    const active = runner.getActiveStreams(room.roomId);
    expect(active.find((s) => s.memberId === "m2")).toMatchObject({ masked: true, content: "" });
    const streamDeltas = events.filter((e): e is RoomStreamWsEvent => e.type === "room-stream" && e.phase === "delta");
    expect(streamDeltas.every((d) => d.masked === true && d.delta === "")).toBe(true);

    const stagedId = service.getRoomMeta(room.roomId).stagedBlindAnswers[blindRes.roundId][0].messageId;
    expect(() =>
      buildQuotedDiscussionPrompt({ room: midRoom, userPrompt: "偷窥", quotedRoundId: blindRes.roundId }),
    ).toThrow(/尚未开牌/);
    await expect(
      runner.runMentionRound(room.roomId, { prompt: "@m1 引用偷窥", quotedMessageIds: [stagedId] }),
    ).rejects.toMatchObject({ status: 403 });

    // Interim mention round updates m1's lastSeenSeq before R1 reveals
    const interim = await runner.runMentionRound(room.roomId, { prompt: "@m1 中途追问", targetMemberIds: ["m1"] });
    const interimLastSeq = interim.room.lastSeq!;

    // Now release m2 -> R1 reveals with fresh seq > interimLastSeq!
    releaseM2();
    await vi.waitFor(() => {
      expect(service.getRoom(room.roomId).unrevealedRoundIds ?? []).toHaveLength(0);
    });
    const afterReveal = service.getRoom(room.roomId);
    const revealedM2 = afterReveal.messages.find((m) => m.roundId === blindRes.roundId && m.memberId === "m2")!;
    expect(revealedM2.seq!).toBeGreaterThan(interimLastSeq);
    expect(afterReveal.messages.some((m) => m.kind === "blind_reveal" && m.roundId === blindRes.roundId)).toBe(true);

    // Next turn on m1 MUST see M2_SECRET_BETA via incremental delta
    await runner.runMentionRound(room.roomId, { prompt: "@m1 开牌后再问", targetMemberIds: ["m1"] });
    expect(m1Prompts.at(-1)).toContain("M2_SECRET_BETA");
  });

  it("classifies errors explicitly and supports stopSeat, partial summarize, and late-seat steward update", async () => {
    expect(classifyRoomError("ECONNRESET socket hang up")).toBe("network");
    expect(classifyRoomError("429 Too Many Requests quota exceeded")).toBe("quota_rate_limit");
    expect(classifyRoomError("401 Unauthorized token expired")).toBe("auth_expired");
    expect(classifyRoomError("400 unsupported model")).toBe("invalid_params");
    expect(classifyRoomError("tool error exit code 1")).toBe("tool_error");
    expect(classifyRoomError("any", true)).toBe("cancelled");

    const dir = makeTempDir("w1a-stop-partial-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "停席与部分汇总组",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "架构", entryId: "claude" },
        { memberId: "m2", label: "安全", entryId: "codex" },
        { memberId: "m3", label: "性能", entryId: "lenny" },
      ],
    });

    let releaseM3!: () => void;
    const m3Gate = new Promise<void>((resolve) => { releaseM3 = resolve; });
    const { executor } = makeFakeSubchannels(async ({ memberId, signal }) => {
      if (memberId === "__steward__") {
        return {
          ok: true,
          content: "## 共识\n- [#1 架构] 方案可行\n## 分歧（保留少数派）\n- 暂无\n## 待拍板\n- 是否启用方案A\n## 仅建议\n- 补充压测",
        };
      }
      if (memberId === "m1") return { ok: true, content: "m1 已完成" };
      if (memberId === "m2") {
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { ok: false, content: "", error: "aborted" };
      }
      await m3Gate;
      return { ok: true, content: "m3 晚到完成" };
    });

    const runner = new RoomRunner({ service, dir, subchannels: executor });
    const started = await runner.runBlindRound(room.roomId, { prompt: "评估方案", async: true });
    await vi.waitFor(() => {
      expect(service.getRoomMeta(room.roomId).stagedBlindAnswers[started.roundId]?.length).toBe(1);
    });

    // Stop only m2 ("停掉这一席") -> m3 stays running
    await runner.stopSeat(room.roomId, { roundId: started.roundId, memberId: "m2" });
    await vi.waitFor(() => {
      expect(service.getRoomMeta(room.roomId).stagedBlindAnswers[started.roundId]?.length).toBe(2);
    });
    const m2Staged = service.getRoomMeta(room.roomId).stagedBlindAnswers[started.roundId].find((m) => m.memberId === "m2")!;
    expect(m2Staged).toMatchObject({ status: "error", errorCategory: "cancelled", error: ROOM_SEAT_STOPPED_MESSAGE });

    // Partial summarize ("先按已答完的总结") -> reveals m1 & m2 without cancelling m3
    const partialRes = await runner.summarizeRound(room.roomId, { roundId: started.roundId, partial: true });
    expect(partialRes.newMessages[0].steward?.isPartial).toBe(true);
    expect(runner.hasActiveWork()).toBe(true);

    // Release m3 -> lateArrival=true + automatic steward update
    releaseM3();
    await vi.waitFor(() => {
      const msgs = service.getRoom(room.roomId).messages;
      return expect(msgs.some((m) => m.memberId === "m3" && m.lateArrival === true)).toBe(true);
    });
    await vi.waitFor(() => {
      const stewardMsg = service.getRoom(room.roomId).messages.findLast((m) => m.kind === "steward_summary");
      expect(stewardMsg?.steward?.lateUpdatedFromSeats).toContain("m3");
    });
  });

  it("enforces ZERO auto-@ turns, ZERO steward self-loop, single-seat in-place retry, account switch & 0-404 mention judge", async () => {
    const dir = makeTempDir("w1a-redline-retry-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "红线与补答测试组",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    const turns: string[] = [];
    let failM2 = true;
    const { executor, switchCalls } = makeFakeSubchannels(async ({ memberId }) => {
      turns.push(memberId);
      if (memberId === "__steward__") {
        return {
          ok: true,
          content: "## 共识\n- 共识1\n## 分歧（保留少数派）\n- 暂无\n## 待拍板\n- 请 @甲 @乙 @all 确认\n## 仅建议\n- 建议1",
        };
      }
      if (memberId === "m2" && failM2) return { ok: false, content: "", error: "429 quota exceeded" };
      return { ok: true, content: `请 @乙 @甲 @all 复核 (${memberId})`, account: "acct-live" };
    });

    const runner = new RoomRunner({ service, dir, subchannels: executor });
    const blindRes = await runner.runBlindRound(room.roomId, { prompt: "检查红线" });
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(turns).toEqual(["m1", "m2"]);
    await runner.summarizeRound(room.roomId, { roundId: blindRes.roundId });
    // Exact 3 turns: m1, m2, __steward__ (ZERO auto-@ turns, ZERO steward self-loop!)
    expect(turns).toEqual(["m1", "m2", "__steward__"]);

    const failedM2 = blindRes.room.messages.find((m) => m.roundId === blindRes.roundId && m.memberId === "m2")!;
    expect(failedM2.errorCategory).toBe("quota_rate_limit");

    // Single-seat in-place retry ("原位补答") keeps exact messageId and updates Steward
    failM2 = false;
    const retried = await runner.retryFailed(room.roomId, { roundId: blindRes.roundId, memberId: "m2" });
    expect(retried.newMessages[0].messageId).toBe(failedM2.messageId);
    expect(retried.newMessages[0].status).toBe("ok");
    const m2Updated = retried.room.messages.find((m) => m.messageId === failedM2.messageId)!;
    expect(m2Updated.content).toContain("复核 (m2)");

    // Switch single member account
    const sw = await runner.switchMemberAccount(room.roomId, { memberId: "m1", account: "acct-pro-2" });
    expect(sw.account).toBe("acct-pro-2");
    expect(switchCalls.at(-1)?.account).toBe("acct-pro-2");
    expect(service.getRoom(room.roomId).members.find((m) => m.memberId === "m1")?.accountOverride).toBe("acct-pro-2");

    // Mention round + judge synthesis (0-404!)
    const mention = await runner.runMentionRound(room.roomId, { prompt: "@甲 继续细化" });
    const judge = await runner.runJudgeSynthesis(room.roomId, { roundId: mention.roundId, judgeMemberId: "m2" });
    expect(judge.newMessages[0].kind).toBe("judge_summary");
  });

  it("writes <=1.5KB bot memory ONLY on boss approval when evalMode=false, skips evalMode=true, and distills idle >=2h rooms", async () => {
    const dir = makeTempDir("w1a-memory-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const written: Array<{ botId: string; input: ApprovedRoomConclusionWriteInput }> = [];
    const botMemory: RoomBotMemoryWriter = {
      async appendApprovedRoomConclusion(botId, input) {
        written.push({ botId, input });
      },
    };

    const room = service.createRoom({
      title: "拍板写回测试组",
      mode: "blind",
      evalMode: false,
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-1" },
        { memberId: "m2", label: "乙", entryId: "codex", botId: "bot-2" },
      ],
    });
    const { executor } = makeFakeSubchannels(async ({ memberId }) => ({
      ok: true,
      content:
        memberId === "__steward__"
          ? "## 共识\n- 采用方案A\n## 分歧（保留少数派）\n- 暂无\n## 待拍板\n- 方案B是否上线\n## 仅建议\n- 记录日志"
          : `reply-${memberId}`,
    }));

    const runner = new RoomRunner({ service, dir, subchannels: executor, botMemory });
    const r1 = await runner.runBlindRound(room.roomId, { prompt: "讨论方案A与B" });
    // Unapproved brainstorming writes 0 bytes!
    expect(written).toHaveLength(0);
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r1.room.messages.filter((m) => m.roundId === r1.roundId && m.kind === "steward_summary")).toHaveLength(0);
    const r1Sum = await runner.summarizeRound(room.roomId, { roundId: r1.roundId });

    // Partial objection: "方案B" stays pending, "采用方案A" approved
    const r1Steward = r1Sum.room.messages.findLast((m) => m.roundId === r1.roundId && m.kind === "steward_summary")!;
    const partialApprove = await runner.approveConclusion(room.roomId, {
      roundId: r1.roundId,
      summaryMessageId: r1Steward.messageId,
      summaryHash: r1Steward.summaryHash ?? computeRoomSummaryHash(r1Steward),
      approveAll: true,
      objections: ["方案B"],
    });
    expect(partialApprove.approvedItems).toEqual(["采用方案A"]);
    expect(partialApprove.remainingPending).toEqual(["方案B是否上线"]);
    expect(written).toHaveLength(2);
    for (const w of written) {
      expect(Buffer.byteLength(w.input.conclusionMarkdown, "utf8")).toBeLessThanOrEqual(ROOM_BOT_MEMORY_BLOCK_MAX_BYTES);
    }

    // 旧预期：runMentionRound 不传人类授权也会自动拍板写 bot 记忆
    // 新预期：按 B-P0-3 拍板，讨论组自动拍板必须显式具备 canAuthorize === true；无授权时绝不自动拍板
    // 依据：Wave 1 B-P0-3 审批与讨论组拍板人类身份校验
    written.length = 0;
    const r2 = await runner.runBlindRound(room.roomId, { prompt: "第二轮讨论" });
    const r2Sum = await runner.summarizeRound(room.roomId, { roundId: r2.roundId });
    const r2Steward = r2Sum.room.messages.findLast((m) => m.roundId === r2.roundId && m.kind === "steward_summary")!;
    await runner.runMentionRound(room.roomId, {
      prompt: "方案没问题",
      targetMemberIds: ["m1"],
      seenSummaryMessageId: r2Steward.messageId,
      seenSummaryHash: r2Steward.summaryHash ?? computeRoomSummaryHash(r2Steward),
    });
    expect(written).toHaveLength(0);
    expect(service.getRoom(room.roomId).messages.some((m) => m.kind === "conclusion_approved" && m.roundId === r2.roundId)).toBe(false);

    await runner.runMentionRound(
      room.roomId,
      {
        prompt: "方案没问题",
        targetMemberIds: ["m1"],
        seenSummaryMessageId: r2Steward.messageId,
        seenSummaryHash: r2Steward.summaryHash ?? computeRoomSummaryHash(r2Steward),
      },
      true,
    );
    expect(written.length).toBeGreaterThanOrEqual(2);
    expect(service.getRoom(room.roomId).messages.some((m) => m.kind === "conclusion_approved" && m.roundId === r2.roundId)).toBe(true);

    // Eval mode: 0 writes to BotMemoryStore
    written.length = 0;
    const evalRoom = service.createRoom({
      title: "评测模式组",
      mode: "blind",
      evalMode: true,
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-1" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    const evalRound = await runner.runBlindRound(evalRoom.roomId, { prompt: "评测问题" });
    const evalSum = await runner.summarizeRound(evalRoom.roomId, { roundId: evalRound.roundId });
    const evalSteward = evalSum.room.messages.findLast((m) => m.roundId === evalRound.roundId && m.kind === "steward_summary")!;
    const evalApprove = await runner.approveConclusion(evalRoom.roomId, {
      roundId: evalRound.roundId,
      summaryMessageId: evalSteward.messageId,
      summaryHash: evalSteward.summaryHash ?? computeRoomSummaryHash(evalSteward),
      approveAll: true,
    });
    expect(evalApprove.skippedEval).toBe(true);
    expect(written).toHaveLength(0);

    // Idle >= 2h distillation
    const distilled = await runner.sweepIdleRoomMemories(Date.now() + ROOM_IDLE_DISTILL_MS + 1000);
    expect(distilled).toContain(room.roomId);
    expect(service.getRoomMemory(room.roomId)).toContain("讨论组记忆");
  });

  it("exports 3-section canonical conclusion file for save_followup & dispatch_supervisor and persists draft via HTTP", async () => {
    const dir = makeTempDir("w1a-export-");
    const projDir = makeTempDir("w1a-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });

    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "架构拍板导出组",
      mode: "blind",
      targetProjectId: "p-main",
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "bot-member" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    const botMemoryCalls: string[] = [];
    const dispatchedPrompts: Array<{ botId?: string; threadId?: string; prompt: string }> = [];
    const exporterDeps = {
      service,
      botMemory: {
        async appendApprovedRoomConclusion(botId: string) {
          botMemoryCalls.push(botId);
        },
      },
      getProject: (id: string) => (id === "p-main" ? { projectId: "p-main", name: "主项目", cwd: projDir } : undefined),
      listBots: () => [{ botId: "bot-sup", name: "项目主管", enabled: true, projectId: "p-main", isProjectAssistant: true }],
      sendBotMessage: async (botId: string, prompt: string) => {
        dispatchedPrompts.push({ botId, prompt });
        return { threadId: "t-sup-1" };
      },
      createThreadAndSend: async (input: { prompt: string }) => {
        dispatchedPrompts.push({ threadId: "t-new-1", prompt: input.prompt });
        return { threadId: "t-new-1" };
      },
    };

    await service.appendMessages(room.roomId, [
      {
        messageId: "r1-u",
        kind: "user",
        roundId: "r-1",
        mode: "blind",
        content: "讨论存储与索引",
        status: "ok",
        createdAt: new Date().toISOString(),
      },
      {
        messageId: "r1-a",
        kind: "blind_answer",
        roundId: "r-1",
        mode: "blind",
        memberId: "m1",
        memberLabel: "甲",
        content: "采用 JSONL 存储",
        status: "ok",
        createdAt: new Date().toISOString(),
      },
    ]);

    const saved = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-main",
        roundId: "r-1",
        mode: "save_followup",
        sections: { approved: ["采用 JSONL 存储"], pending: ["是否保留旧索引"], suggestions: ["增加压测"] },
      },
      exporterDeps,
    );
    expect(dispatchedPrompts).toHaveLength(0);
    expect(saved.exportReceipt.fileRelPath).toMatch(/^docs\/harness\/discussions\/.*\.md$/);
    expect(fs.existsSync(path.join(projDir, "docs", "harness", "discussions", "INDEX.md"))).toBe(true);
    expect(botMemoryCalls).toEqual([]);
    const unapprovedSavedBody = fs.readFileSync(path.join(projDir, saved.exportReceipt.fileRelPath), "utf8");
    expect(unapprovedSavedBody).toContain("## 待拍板\n- 采用 JSONL 存储");

    // Explicit server-side approval writes participating BotMemory once, then dispatch_supervisor uses approved snapshot
    const r1StewardMsg = {
      messageId: "r1-steward",
      kind: "steward_summary" as const,
      roundId: "r-1",
      mode: "blind" as const,
      content: "## 共识\n- 采用 JSONL 存储\n## 待拍板\n- 是否保留旧索引\n## 仅建议\n- 增加压测",
      steward: {
        consensus: ["采用 JSONL 存储"],
        divergences: [],
        pendingDecisions: ["是否保留旧索引"],
        suggestions: ["增加压测"],
        suggestedFollowUps: [],
      },
      status: "ok" as const,
      createdAt: new Date().toISOString(),
    };
    await service.appendMessages(room.roomId, [r1StewardMsg]);
    await executeRoomApproval({
      roomService: service,
      botMemory: exporterDeps.botMemory,
      roomId: room.roomId,
      req: {
        roundId: "r-1",
        summaryMessageId: r1StewardMsg.messageId,
        summaryHash: computeRoomSummaryHash(r1StewardMsg),
        approvedItems: ["采用 JSONL 存储"],
      },
    });
    expect(botMemoryCalls).toEqual(["bot-member"]);

    const dispatched = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: "p-main",
        roundId: "r-1",
        mode: "dispatch_supervisor",
        sections: { approved: ["采用 JSONL 存储"], pending: ["是否保留旧索引"], suggestions: ["增加压测"] },
      },
      exporterDeps,
    );
    // Exact same canonical file!
    expect(dispatched.exportReceipt.fileRelPath).toBe(saved.exportReceipt.fileRelPath);
    expect(dispatched.exportReceipt.dispatchedBotId).toBe("bot-sup");
    expect(dispatchedPrompts).toHaveLength(1);
    expect(dispatchedPrompts[0].prompt).toContain("仅被授权执行");
    expect(dispatchedPrompts[0].prompt).toContain("## 已拍板");

    const fileBody = fs.readFileSync(path.join(projDir, dispatched.exportReceipt.fileRelPath), "utf8");
    expect(fileBody).toContain(`syn://rooms/${room.roomId}?round=r-1`);
    expect(fileBody).toContain("## 已拍板");
    expect(fileBody).toContain("## 待拍板");
    expect(fileBody).toContain("## 仅建议");

    // Draft GET/PUT & trash restore HTTP smoke
    const kDir = makeTempDir("w1a-http-draft-");
    const gw = new GatewayService({
      dataDir: kDir, magpieConfigDir: kDir, lennyDir: kDir,
      machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
      execFileImpl: async () => { throw Error("No gateway"); },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gw.modelCatalog = async () => null;
    const kernel = await startKernel({
      dataDir: kDir, entries: [], entriesFile: path.join(kDir, "entries.json"),
      port: 0, disableAutoMagpie: true, gatewayService: gw, authToken: "w1a-draft-tok",
    });
    onTestFinished(async () => { await kernel.dispose(); });
    const client = new RemoteKernelClient(kernel.baseUrl, { token: "w1a-draft-tok", fetch: nodeFetch });
    const httpRoom = await client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({ title: "草稿组", mode: "blind", members: [{ label: "甲", entryId: "claude" }, { label: "乙", entryId: "codex" }] }),
    });
    await client.request(`/api/rooms/${httpRoom.roomId}/draft`, z.object({ ok: z.literal(true), draft: RoomDraftPayloadSchema }), {
      method: "PUT",
      body: JSON.stringify({ text: "未发出的草稿", quotedRoundId: "r-x", quotedMessageIds: ["m-1"] }),
    });
    const gotDraft = await client.request(`/api/rooms/${httpRoom.roomId}/draft`, z.object({ draft: RoomDraftPayloadSchema }));
    expect(gotDraft.draft.text).toBe("未发出的草稿");
    expect(gotDraft.draft.quotedMessageIds).toEqual(["m-1"]);
  });

  it("enforces Round 1 review fixes: P0-02/P1-09 export authority & hash, P1-01 reveal order & retry hygiene, P1-02/P1-03 approval guards, P1-05 steward coalescing, P1-06 per-round state, P1-07 atomic account switch, P1-08 digest & P1-10 torn JSONL", async () => {
    // P1-02: strict detectBossApprovalIntent
    expect(detectBossApprovalIntent("方案没问题")).toBe(true);
    expect(detectBossApprovalIntent("没问题，按这个拍板！")).toBe(true);
    expect(detectBossApprovalIntent("方案没问题，但先别拍板")).toBe(false);
    expect(detectBossApprovalIntent("方案没问题？")).toBe(false);
    expect(detectBossApprovalIntent("全部拍板，除了安全方案")).toBe(false);

    // P1-08: buildLightweightHistoryContext emits digest header when budget exceeded
    const longMsgs = Array.from({ length: 14 }, (_, i) => ({
      messageId: `m-${i}`,
      kind: "blind_answer" as const,
      roundId: "r-hist",
      mode: "blind" as const,
      memberId: "m1",
      memberLabel: "甲",
      content: `历史观点-${i}-` + "内容".repeat(950),
      status: "ok" as const,
      seq: i + 1,
      createdAt: new Date().toISOString(),
    }));
    const boundedHistory = buildLightweightHistoryContext(longMsgs, 6000);
    expect(boundedHistory.length).toBeLessThanOrEqual(6000);
    expect(boundedHistory).toMatch(/^\[增量上下文折叠 (?:seq \d+\.\.\d+ 共 )?\d+ 条较早公开消息/);

    // P1-10: torn trailing JSONL line read-only recovery + clean repair on next write
    const tornDir = makeTempDir("w1a-torn-jsonl-");
    const tornStore = new RoomStore(tornDir);
    const tornRoom = tornStore.create({
      title: "JSONL断尾恢复组",
      mode: "mention",
      stewardEnabled: false,
      members: [{ memberId: "m1", label: "甲", entryId: "claude" }, { memberId: "m2", label: "乙", entryId: "codex" }],
    });
    await tornStore.appendMessagesAtomic(tornRoom.roomId, [
      { messageId: "ok-1", kind: "user", roundId: "r1", mode: "mention", content: "有效消息1", status: "ok", createdAt: new Date().toISOString() },
    ]);
    const jsonlPath = path.join(tornStore.roomsDir, `room-${tornRoom.roomId}.jsonl`);
    const tornSuffix = '{"seq":2,"op":"append","broken';
    fs.appendFileSync(jsonlPath, tornSuffix, "utf8");
    const beforeReadRaw = fs.readFileSync(jsonlPath, "utf8");
    const recoveredGet = tornStore.get(tornRoom.roomId);
    expect(recoveredGet.messages.map((m) => m.messageId)).toEqual(["ok-1"]);
    expect(tornStore.list(true).some((r) => r.roomId === tornRoom.roomId)).toBe(true);
    // Read-only GET/list did 0 disk writes
    expect(fs.readFileSync(jsonlPath, "utf8")).toBe(beforeReadRaw);
    // Next write repairs torn tail cleanly before appending
    await tornStore.appendMessagesAtomic(tornRoom.roomId, [
      { messageId: "ok-2", kind: "mention_reply", roundId: "r1", mode: "mention", memberId: "m1", content: "有效消息2", status: "ok", createdAt: new Date().toISOString() },
    ]);
    const repairedGet = tornStore.get(tornRoom.roomId);
    expect(repairedGet.messages.map((m) => m.messageId)).toEqual(["ok-1", "ok-2"]);
    expect(fs.readFileSync(jsonlPath, "utf8")).not.toContain('"broken');

    // P0-02 & P1-09: authoritative pending demotion + missing roundId 404 + 6-char prefix collision safety
    const expDir = makeTempDir("w1a-p002-p109-");
    const expProjDir = makeTempDir("w1a-exp-proj-");
    fs.mkdirSync(path.join(expProjDir, "docs", "harness"), { recursive: true });
    const expService = createRoomService({ dir: expDir, bus: { emit: () => {} } as unknown as EventBus, store: new RoomStore(expDir) });
    const expRoom = expService.createRoom({
      title: "导出校验组",
      mode: "blind",
      members: [{ memberId: "m1", label: "甲", entryId: "claude", botId: "b1" }, { memberId: "m2", label: "乙", entryId: "codex" }],
    });
    await expService.appendMessages(expRoom.roomId, [
      { messageId: "ra-u", kind: "user", roundId: "012345-a", mode: "blind", content: "A", status: "ok", createdAt: new Date().toISOString() },
      { messageId: "ra-m1", kind: "blind_answer", roundId: "012345-a", mode: "blind", memberId: "m1", memberLabel: "甲", content: "OK", status: "ok", createdAt: new Date().toISOString() },
      {
        messageId: "ra-sum",
        kind: "steward_summary",
        roundId: "012345-a",
        mode: "blind",
        content: "## 共识\n- OK\n## 待拍板\n- WAIT",
        steward: { consensus: ["OK"], divergences: [], pendingDecisions: ["WAIT"], suggestions: [], suggestedFollowUps: [] },
        status: "ok",
        createdAt: new Date().toISOString(),
      },
      { messageId: "rb-u", kind: "user", roundId: "012345-b", mode: "blind", content: "B", status: "ok", createdAt: new Date().toISOString() },
      { messageId: "rb-m1", kind: "blind_answer", roundId: "012345-b", mode: "blind", memberId: "m1", memberLabel: "甲", content: "B_OK", status: "ok", createdAt: new Date().toISOString() },
      {
        messageId: "rb-sum",
        kind: "steward_summary",
        roundId: "012345-b",
        mode: "blind",
        content: "## 共识\n- B_OK",
        steward: { consensus: ["B_OK"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
        status: "ok",
        createdAt: new Date().toISOString(),
      },
    ]);
    const botWrites: string[] = [];
    const expDeps = {
      service: expService,
      botMemory: {
        async appendApprovedRoomConclusion(_botId: string, input: ApprovedRoomConclusionWriteInput) {
          botWrites.push(input.conclusionMarkdown);
        },
      },
      getProject: (id: string) => (id === "p1" ? { projectId: "p1", name: "P1", cwd: expProjDir } : undefined),
      listBots: () => [],
      sendBotMessage: async () => ({ threadId: null }),
      createThreadAndSend: async () => ({ threadId: "t1" }),
    };
    await expect(
      exportRoomConclusion(
        expRoom.roomId,
        { targetProjectId: "p1", roundId: "missing-rnd", mode: "save_followup", sections: { approved: ["OK"], pending: [], suggestions: [] } },
        expDeps,
      ),
    ).rejects.toMatchObject({ status: 404 });

    const raSumMsg = expService.getRoom(expRoom.roomId).messages.find((m) => m.messageId === "ra-sum")!;
    await executeRoomApproval({
      roomService: expService,
      botMemory: expDeps.botMemory,
      roomId: expRoom.roomId,
      req: {
        roundId: "012345-a",
        summaryMessageId: raSumMsg.messageId,
        summaryHash: computeRoomSummaryHash(raSumMsg),
        approvedItems: ["OK"],
      },
    });
    const resA = await exportRoomConclusion(
      expRoom.roomId,
      {
        targetProjectId: "p1",
        roundId: "012345-a",
        mode: "save_followup",
        approveAllWithoutObjection: true,
        sections: { approved: ["OK"], pending: ["WAIT"], suggestions: [] },
      },
      expDeps,
    );
    const mdA = fs.readFileSync(path.join(expProjDir, resA.exportReceipt.fileRelPath), "utf8");
    // Wave 2 A P1-4：讨论组三段结论每条事项行尾新增全文哈希 <a id="item-8hex"></a> 正文锚点
    expect(mdA).toMatch(
      /## 已拍板\n- OK <a id="item-[0-9a-f]{8}"><\/a>\n\n## 待拍板\n- WAIT <a id="item-[0-9a-f]{8}"><\/a>/,
    );
    expect(botWrites).toHaveLength(1);
    expect(botWrites[0]).not.toContain("WAIT");

    const rbSumMsg = expService.getRoom(expRoom.roomId).messages.find((m) => m.messageId === "rb-sum")!;
    await executeRoomApproval({
      roomService: expService,
      botMemory: expDeps.botMemory,
      roomId: expRoom.roomId,
      req: {
        roundId: "012345-b",
        summaryMessageId: rbSumMsg.messageId,
        summaryHash: computeRoomSummaryHash(rbSumMsg),
        approvedItems: ["B_OK"],
      },
    });
    const resB = await exportRoomConclusion(
      expRoom.roomId,
      { targetProjectId: "p1", roundId: "012345-b", mode: "save_followup", sections: { approved: ["B_OK"], pending: [], suggestions: [] } },
      expDeps,
    );
    expect(resB.exportReceipt.fileRelPath).not.toBe(resA.exportReceipt.fileRelPath);
    expect(fs.readFileSync(path.join(expProjDir, resA.exportReceipt.fileRelPath), "utf8")).toContain("- OK");
    expect(fs.readFileSync(path.join(expProjDir, resB.exportReceipt.fileRelPath), "utf8")).toContain("- B_OK");

    // P1-01, P1-02 post-validation, P1-03 no cross-round fallback, P1-05, P1-06, P1-07
    const rDir = makeTempDir("w1a-runner-fixes-");
    const events: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const rService = createRoomService({ dir: rDir, bus: { emit: (ev: RoomUpdatedWsEvent | RoomStreamWsEvent) => events.push(ev) } as unknown as EventBus, store: new RoomStore(rDir) });
    const fixRoom = rService.createRoom({
      title: "Runner修复回归组",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude", botId: "b1" },
        { memberId: "m2", label: "乙", entryId: "codex" },
        { memberId: "m3", label: "丙", entryId: "lenny" },
      ],
    });
    let failM1Once = true;
    let releaseM2!: () => void;
    const m2Gate = new Promise<void>((r) => { releaseM2 = r; });
    let releaseM3!: () => void;
    const m3Gate = new Promise<void>((r) => { releaseM3 = r; });
    let stewardStartedResolve!: () => void;
    const stewardStarted = new Promise<void>((r) => { stewardStartedResolve = r; });
    let releaseSteward!: () => void;
    const stewardGate = new Promise<void>((r) => { releaseSteward = r; });
    let stewardCount = 0;
    let rejectAccountSwitch = false;
    const memWrites: string[] = [];

    const { executor: baseExec } = makeFakeSubchannels(async ({ memberId }) => {
      if (memberId === "__steward__") {
        stewardCount += 1;
        if (stewardCount === 1) {
          stewardStartedResolve();
          await stewardGate;
        }
        return { ok: true, content: "## 共识\n- 同意推进\n## 分歧（保留少数派）\n- 暂无\n## 待拍板\n- 暂无\n## 仅建议\n- 暂无" };
      }
      if (memberId === "m1") {
        if (failM1Once) {
          failM1Once = false;
          return { ok: false, content: "", error: "429 limit" };
        }
        return { ok: true, content: "M1_RETRY_SECRET" };
      }
      if (memberId === "m2") {
        await m2Gate;
        return { ok: true, content: "M2_DONE" };
      }
      await m3Gate;
      return { ok: true, content: "M3_LATE" };
    });
    const guardedExec: RoomSubchannelExecutor = {
      ...baseExec,
      async switchAccount(threadId, account) {
        if (rejectAccountSwitch) throw new Error("account switch rejected");
        return baseExec.switchAccount(threadId, account);
      },
    };
    const runner = new RoomRunner({
      service: rService,
      dir: rDir,
      subchannels: guardedExec,
      botMemory: {
        async appendApprovedRoomConclusion(botId) {
          memWrites.push(botId);
        },
      },
      emitEvent: (ev) => events.push(ev),
    });

    // P1-01 + P1-05: launch blind round, retry m1 while m2/m3 running -> newMessages must be []
    const rBlind = await runner.runBlindRound(fixRoom.roomId, { prompt: "会诊1", async: true });
    await vi.waitFor(() => {
      expect(rService.getRoomMeta(fixRoom.roomId).stagedBlindAnswers[rBlind.roundId]?.length).toBe(1);
    });
    const retryMid = await runner.retryFailed(fixRoom.roomId, { roundId: rBlind.roundId, memberId: "m1" });
    expect(retryMid.newMessages).toEqual([]);
    expect(rService.getRoom(fixRoom.roomId).messages.some((m) => m.content.includes("M1_RETRY_SECRET"))).toBe(false);

    // Release m2 so 2 seats are done, start partial steward & keep it in-flight while m3 completes
    releaseM2();
    await vi.waitFor(() => {
      expect(rService.getRoomMeta(fixRoom.roomId).stagedBlindAnswers[rBlind.roundId]?.filter((m) => m.status === "ok")).toHaveLength(2);
    });
    const partialPromise = runner.summarizeRound(fixRoom.roomId, { roundId: rBlind.roundId, partial: true, async: true });
    await partialPromise;
    await stewardStarted;
    releaseM3();
    // Wait briefly so m3 completion queues its late Steward update behind the in-flight partial Steward
    await new Promise((r) => setTimeout(r, 30));
    releaseSteward();
    await vi.waitFor(() => {
      expect(runner.getRoundState(fixRoom.roomId, rBlind.roundId).phase).toBe("settled");
    });
    const afterRound1 = rService.getRoom(fixRoom.roomId);
    // v0.3.13: calling AI steward a second time appends a new steward_summary instead of overwriting in place
    const round1Summaries = afterRound1.messages.filter((m) => m.roundId === rBlind.roundId && m.kind === "steward_summary");
    expect(round1Summaries).toHaveLength(2);
    expect(round1Summaries.at(-1)?.steward?.lateUpdatedFromSeats).toContain("m3");
    expect(round1Summaries.at(-1)?.content).toContain("同意推进");
    expect(stewardCount).toBe(2);

    // P1-01: when last seat in a blind round reveals, its done event already carries committed public seq
    let releaseLast!: () => void;
    const lastGate = new Promise<void>((r) => { releaseLast = r; });
    const { executor: seqExec } = makeFakeSubchannels(async ({ memberId }) => {
      if (memberId === "__steward__") return { ok: true, content: "## 共识\n- OK" };
      if (memberId === "m2") await lastGate;
      return { ok: true, content: `ans-${memberId}` };
    });
    const seqEvents: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const seqRoom = rService.createRoom({
      title: "开牌seq组",
      mode: "blind",
      stewardEnabled: false,
      members: [{ memberId: "m1", label: "甲", entryId: "claude" }, { memberId: "m2", label: "乙", entryId: "codex" }],
    });
    const seqRunner = new RoomRunner({ service: rService, dir: rDir, subchannels: seqExec, emitEvent: (ev) => seqEvents.push(ev) });
    const seqBlind = await seqRunner.runBlindRound(seqRoom.roomId, { prompt: "seq", async: true });
    await vi.waitFor(() => {
      expect(rService.getRoomMeta(seqRoom.roomId).stagedBlindAnswers[seqBlind.roundId]?.length).toBe(1);
    });
    releaseLast();
    await vi.waitFor(() => expect(seqRunner.getRoundState(seqRoom.roomId, seqBlind.roundId).phase).toBe("settled"));
    const m2DoneEvent = seqEvents.find(
      (e): e is RoomStreamWsEvent => e.type === "room-stream" && e.roundId === seqBlind.roundId && e.memberId === "m2" && e.phase === "done",
    );
    expect(typeof m2DoneEvent?.message?.seq).toBe("number");
    expect(m2DoneEvent!.message!.seq!).toBeGreaterThan(0);

    // P1-02: post-validation auto-approval (invalid participant must NOT write memory)
    await expect(
      runner.runMentionRound(fixRoom.roomId, { prompt: "方案没问题", targetMemberIds: ["non-existent-seat"] }),
    ).rejects.toMatchObject({ status: 400 });
    expect(memWrites).toHaveLength(0);

    // P1-03: approveConclusion on round without steward summary rejects 404 (no fallback to Round 1)
    rService.updateRoom(fixRoom.roomId, { stewardEnabled: false });
    const rMentionNoSteward = await runner.runMentionRound(fixRoom.roomId, { prompt: "@m1 单独追问", targetMemberIds: ["m1"] });
    await expect(
      runner.approveConclusion(fixRoom.roomId, {
        roundId: rMentionNoSteward.roundId,
        summaryMessageId: "no-summary",
        summaryHash: "no-summary-hash",
        approveAll: true,
      }),
    ).rejects.toMatchObject({ status: 404 });
    rService.updateRoom(fixRoom.roomId, { stewardEnabled: true });

    // P1-06: overlapping mention rounds each settle independently and emit round-settled
    events.length = 0;
    let releaseSlowM1!: () => void;
    const slowM1Gate = new Promise<void>((r) => { releaseSlowM1 = r; });
    const { executor: overlapExec } = makeFakeSubchannels(async ({ memberId }) => {
      if (memberId === "__steward__") return { ok: true, content: "## 共识\n- 汇总" };
      if (memberId === "m1") {
        await slowM1Gate;
        return { ok: true, content: "m1-slow" };
      }
      return { ok: true, content: "m2-fast" };
    });
    const overlapRunner = new RoomRunner({ service: rService, dir: rDir, subchannels: overlapExec, emitEvent: (ev) => events.push(ev) });
    const o1 = await overlapRunner.runMentionRound(fixRoom.roomId, { prompt: "@m1 重叠1", targetMemberIds: ["m1"], async: true });
    const o2 = await overlapRunner.runMentionRound(fixRoom.roomId, { prompt: "@m2 重叠2", targetMemberIds: ["m2"], async: true });
    await vi.waitFor(() => expect(overlapRunner.getRoundState(fixRoom.roomId, o2.roundId).phase).toBe("settled"));
    releaseSlowM1();
    await vi.waitFor(() => expect(overlapRunner.getRoundState(fixRoom.roomId, o1.roundId).phase).toBe("settled"));
    const settledRoundIds = events
      .filter((e): e is RoomUpdatedWsEvent => e.type === "room-updated" && e.action === "round-settled")
      .map((e) => e.roundId);
    expect(settledRoundIds).toEqual(expect.arrayContaining([o1.roundId, o2.roundId]));

    // P1-07: rejected account switch leaves persisted accountOverride untouched
    const prevOverride = rService.getRoom(fixRoom.roomId).members.find((m) => m.memberId === "m1")?.accountOverride ?? null;
    rejectAccountSwitch = true;
    await expect(runner.switchMemberAccount(fixRoom.roomId, { memberId: "m1", account: "bad-acct" })).rejects.toThrow("account switch rejected");
    expect(rService.getRoom(fixRoom.roomId).members.find((m) => m.memberId === "m1")?.accountOverride ?? null).toBe(prevOverride);
    expect(rService.getRoomMeta(fixRoom.roomId).subchannels.m1?.accountOverride ?? null).toBe(prevOverride);
  });
});
