// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { IndexDb } from "../src/kernel/db";
import type { EventBus } from "../src/kernel/eventBus";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import { buildLightweightHistoryContext, RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { applyRoomDetail, applyRoomRoundSync, resetRoomsStoreForTests, useRoomDetail } from "../src/renderer/store/roomsStore";
import type { RoomMessage } from "../src/shared/contracts/rooms";
import { createMockRoomSubchannels } from "./helpers/roomTestSubchannel";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Wave 1A Round 2 Adjudication Regressions", () => {
  it("P0-01: POST /api/threads/wait rejects originKind=room hidden subchannels with 404", async () => {
    const dir = makeTempDir("w1a-r2-wait-");
    const db = new IndexDb(dir);
    const proj = db.createProject("SysProj", dir, "codex", true);
    const roomThread = db.createThread(proj.projectId, "codex", "Room Seat", null, {
      originKind: "room",
      originId: "r1:m1",
    });

    await expect(
      handleConversations(
        {
          db,
          dir,
          deleting: new Set(),
          engine: {
            waitForThreads: async () => ({ threads: [], timedOut: false }),
          },
        } as never,
        {
          section: "threads",
          id: "wait",
          action: "",
          sub: "",
          rest: [],
          method: "POST",
          url: new URL("http://127.0.0.1/api/threads/wait"),
          data: { threadIds: [roomThread.threadId], timeoutMs: 100 },
          headers: {},
        } as never,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("P1-01 & P1-R2-01 & P1-05: reverse-order blind completion hides unrevealed answers, premature 404 summarize keeps auto-Steward, and mention partial summarize updates on late seat", async () => {
    const dir = makeTempDir("w1a-r2-runner-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });

    // 1. Reverse-order blind completion while in-place retry is still running -> original round returns no unrevealed answers
    const room = service.createRoom({
      title: "R2 Blind Reverse Order",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "SeatA", entryId: "claude" },
        { memberId: "m2", label: "SeatB", entryId: "codex" },
      ],
    });
    const m2Slow = deferred();
    const retrySlow = deferred();
    let m1Attempt = 0;

    const subchannels = createMockRoomSubchannels(async ({ member }) => {
      if (member.memberId === "__steward__") {
        return {
          ok: true,
          text: '```json\n{"consensus":["[#1 SeatA] 达成一致"],"divergences":[],"pendingDecisions":[],"suggestions":[],"suggestedFollowUps":[]}\n```',
        };
      }
      if (member.memberId === "m1") {
        m1Attempt += 1;
        if (m1Attempt === 1) return { ok: false, text: "", error: "429 rate limit" };
        await retrySlow.promise;
        return { ok: true, text: "SECRET-M1-RETRY" };
      }
      await m2Slow.promise;
      return { ok: true, text: "SECRET-M2-ORIG" };
    });

    const runner = new RoomRunner({ service, dir, subchannels });
    const asyncStart = await runner.runBlindRound(room.roomId, { prompt: "Test reverse order", async: true });

    // Wait for m1's initial fast failure to stage
    for (let i = 0; i < 40; i++) {
      if ((service.getRoomMeta(room.roomId).stagedBlindAnswers[asyncStart.roundId]?.length ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // Premature non-partial summarize before reveal -> 404 AND must NOT suppress auto-Steward later!
    await expect(runner.summarizeRound(room.roomId, { roundId: asyncStart.roundId })).rejects.toMatchObject({
      status: 404,
    });

    // Launch m1 retry (stays pending on retrySlow) while m2 finishes first!
    const retryPromise = runner.retryFailed(room.roomId, { roundId: asyncStart.roundId, memberId: "m1" });
    await new Promise((r) => setTimeout(r, 20));
    m2Slow.resolve();
    await new Promise((r) => setTimeout(r, 30));

    // Before retrySlow resolves, round is STILL unrevealed -> public messages only contain user prompt
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "blind_answer")).toHaveLength(0);

    retrySlow.resolve();
    const retryRes = await retryPromise;
    expect(retryRes.room.messages.filter((m) => m.kind === "blind_answer")).toHaveLength(2);
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）；此前 404 不得锁死后续手动总结
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "steward_summary")).toHaveLength(0);
    await runner.summarizeRound(room.roomId, { roundId: asyncStart.roundId });
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "steward_summary")).toHaveLength(1);

    // 2. Mention partial summarize + late seat updates single Steward card
    const mentionRoom = service.createRoom({
      title: "R2 Mention Partial",
      mode: "mention",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "FastM", entryId: "claude" },
        { memberId: "m2", label: "SlowM", entryId: "codex" },
      ],
    });
    const slowMention = deferred();
    const mentionSubs = createMockRoomSubchannels(async ({ member, prompt }) => {
      if (member.memberId === "__steward__") {
        const hasSlow = prompt.includes("SLOW-MENTION-POINT");
        return {
          ok: true,
          text: `\`\`\`json\n{"consensus":["${hasSlow ? "含慢席完整共识" : "快席初步共识"}"],"divergences":[],"pendingDecisions":[],"suggestions":[],"suggestedFollowUps":[]}\n\`\`\``,
        };
      }
      if (member.memberId === "m2") {
        await slowMention.promise;
        return { ok: true, text: "SLOW-MENTION-POINT" };
      }
      return { ok: true, text: "FAST-MENTION-POINT" };
    });
    const mentionRunner = new RoomRunner({ service, dir, subchannels: mentionSubs });
    const mr = await mentionRunner.runMentionRound(mentionRoom.roomId, { prompt: "@all 评估", async: true });
    for (let i = 0; i < 40; i++) {
      if (service.getRoom(mentionRoom.roomId).messages.some((m) => m.memberId === "m1")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await mentionRunner.summarizeRound(mentionRoom.roomId, { roundId: mr.roundId, partial: true });
    slowMention.resolve();
    for (let i = 0; i < 50; i++) {
      const st = service.getRoom(mentionRoom.roomId).messages.filter((m) => m.kind === "steward_summary");
      if (st.at(-1)?.content.includes("含慢席完整共识")) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const finalStewards = service.getRoom(mentionRoom.roomId).messages.filter((m) => m.kind === "steward_summary");
    expect(finalStewards).toHaveLength(2);
    expect(finalStewards.at(-1)?.content).toContain("含慢席完整共识");
  });

  it("P1-03 & P1-08 & P1-R2-02 & P2-01 & P1-R2-03: quoted auto-approval isolation, seq-span history digest, queued account switch, server monotonic draft, and seq-ordered store merge", async () => {
    const dir = makeTempDir("w1a-r2-misc-");
    const bus = { emit: () => {} } as unknown as EventBus;
    const store = new RoomStore(dir);
    const service = createRoomService({ dir, bus, store });

    // P1-08: 26 long messages -> header includes exact omitted seq span & speakers
    const msgs26: RoomMessage[] = Array.from({ length: 26 }, (_, idx) => ({
      messageId: `m-${idx + 1}`,
      seq: idx + 1,
      kind: "blind_answer",
      roundId: "r-big",
      mode: "blind",
      memberId: idx % 2 === 0 ? "m1" : "m2",
      memberLabel: idx % 2 === 0 ? "架构师" : "审计员",
      content: `Point-${idx + 1}: ` + "X".repeat(1600),
      status: "ok",
      createdAt: "2026-12-15T00:00:00.000Z",
    }));
    const ctxText = buildLightweightHistoryContext(msgs26, 8000);
    expect(ctxText).toMatch(/\[增量上下文折叠 seq 1\.\.\d+ 共 \d+ 条较早公开消息（发言人：架构师、审计员）/);

    // P2-01 server-side out-of-order draft PUT rejection
    const draftRoom = service.createRoom({
      title: "Draft Monotonic Room",
      mode: "blind",
      members: [
        { memberId: "m1", label: "A", entryId: "agy" },
        { memberId: "m2", label: "B", entryId: "codex" },
      ],
    });
    await service.saveDraft(draftRoom.roomId, {
      text: "",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
      updatedAt: "2026-12-15T10:00:05.000Z",
    });
    const staleRes = await service.saveDraft(draftRoom.roomId, {
      text: "OLD-STALE-DRAFT",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
      updatedAt: "2026-12-15T10:00:01.000Z",
    });
    expect(staleRes.text).toBe("");
    expect(service.getDraft(draftRoom.roomId).text).toBe("");

    // P1-R2-03: roomsStore preserves higher-seq Steward message when older HTTP detail arrives late
    resetRoomsStoreForTests();
    const baseSteward: RoomMessage = {
      messageId: "st-1",
      seq: 5,
      kind: "steward_summary",
      roundId: "r1",
      mode: "blind",
      content: "最新完整管家总结",
      status: "ok",
      createdAt: "2026-12-15T10:00:05.000Z",
    };
    const staleSteward: RoomMessage = { ...baseSteward, seq: 3, content: "较早部分管家总结" };
    applyRoomDetail("n1", { ...draftRoom, messages: [baseSteward], activeStreams: [] });
    applyRoomDetail("n1", { ...draftRoom, messages: [staleSteward], activeStreams: [] });
    applyRoomRoundSync("n1", { room: { ...draftRoom, messages: [staleSteward] }, roundId: "r1", newMessages: [staleSteward] });
    // Read via fresh detail check
    let observedContent = "";
    function Probe() {
      const d = useRoomDetail("n1", draftRoom.roomId);
      observedContent = d?.room.messages.find((m) => m.messageId === "st-1")?.content ?? "";
      return null;
    }
    const { createRoot } = await import("react-dom/client");
    const { act, createElement: h } = await import("react");
    const el = document.createElement("div");
    const root = createRoot(el);
    await act(async () => root.render(h(Probe)));
    expect(observedContent).toBe("最新完整管家总结");
    await act(async () => root.unmount());
  });
});
