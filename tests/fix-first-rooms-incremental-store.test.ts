import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { handle as handleRoomsModule } from "../src/kernel/modules/rooms";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type { RoomSubchannelExecutor } from "../src/kernel/rooms/roomSubchannelTypes";
import type { DiscussionRoom, RoomMessage } from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";

const LEGACY_BASELINE_100_BYTES = 3_775_834; // 3.78 MB from syn-code-audit-2026-12-15-evidence.md
const LEGACY_BASELINE_500_BYTES = 94_834_652; // 94.83 MB from syn-code-audit-2026-12-15-evidence.md
const STAMP = "2026-12-16T08:00:00.000Z";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createJsonlReadMeter(targetJsonlPath: string) {
  const resolvedTarget = path.resolve(targetJsonlPath);
  const trackedFds = new Set<number>();
  let readFileSyncBytes = 0;
  let readSyncBytes = 0;
  let readFileSyncCalls = 0;
  let readSyncCalls = 0;

  const origOpenSync = fs.openSync;
  const origCloseSync = fs.closeSync;
  const origReadFileSync = fs.readFileSync;
  const origReadSync = fs.readSync;

  const matchesTargetPath = (p: unknown): boolean => {
    if (typeof p === "string") return path.resolve(p) === resolvedTarget;
    if (Buffer.isBuffer(p)) return path.resolve(p.toString("utf8")) === resolvedTarget;
    if (p instanceof URL && p.protocol === "file:") return path.resolve(p.pathname) === resolvedTarget;
    return false;
  };

  const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
    const fd = origOpenSync(...args);
    if (matchesTargetPath(args[0])) trackedFds.add(fd);
    return fd;
  });

  const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    trackedFds.delete(fd);
    return origCloseSync(fd);
  });

  const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
    const out = (origReadFileSync as (...a: unknown[]) => unknown)(...args);
    const first = args[0];
    const matched = typeof first === "number" ? trackedFds.has(first) : matchesTargetPath(first);
    if (matched) {
      readFileSyncCalls += 1;
      readFileSyncBytes += Buffer.isBuffer(out) ? out.byteLength : Buffer.byteLength(String(out), "utf8");
    }
    return out;
  }) as typeof fs.readFileSync);

  const readSyncSpy = vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    const bytesRead = (origReadSync as (...a: unknown[]) => number)(...args);
    const fd = args[0];
    if (typeof fd === "number" && trackedFds.has(fd)) {
      readSyncCalls += 1;
      readSyncBytes += Math.max(0, bytesRead);
    }
    return bytesRead;
  }) as typeof fs.readSync);

  const meter = {
    get readFileSyncBytes() {
      return readFileSyncBytes;
    },
    get readSyncBytes() {
      return readSyncBytes;
    },
    get totalBytes() {
      return readFileSyncBytes + readSyncBytes;
    },
    get totalCalls() {
      return readFileSyncCalls + readSyncCalls;
    },
    reset() {
      readFileSyncBytes = 0;
      readSyncBytes = 0;
      readFileSyncCalls = 0;
      readSyncCalls = 0;
    },
    restore() {
      openSpy.mockRestore();
      closeSpy.mockRestore();
      readFileSpy.mockRestore();
      readSyncSpy.mockRestore();
    },
  };
  onTestFinished(() => meter.restore());
  return meter;
}

function makeRoomMessage(idx: number, content?: string): RoomMessage {
  return {
    messageId: `msg-${idx}`,
    kind: idx % 2 === 0 ? "user" : "mention_reply",
    roundId: `r-${Math.floor(idx / 2) + 1}`,
    mode: "mention",
    ...(idx % 2 === 1 ? { memberId: "m1", memberLabel: "甲" } : {}),
    content: content ?? `第 ${idx} 条真实讨论记录：围绕讨论组增量落盘、尾部断行修复与元数据同步展开讨论与核验。`,
    status: "ok",
    createdAt: STAMP,
  };
}

describe("Fix-First Item 4 · Long Discussion Room Incremental I/O & Crash Recovery", () => {
  it("4.1 measures combined fs.readFileSync + fs.readSync bytes across 100 and 500 sequential appends (>99% reduction vs 3.78MB/94.83MB & O(N) tail reads) and asserts 0 JSONL reads on saveDraft/stageBlindAnswer", async () => {
    const dir = makeTempDir("ff4-perf-");
    const store = new RoomStore(dir);
    const service = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store });
    const room = service.createRoom({
      title: "500条长讨论增量读写测试",
      mode: "mention",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    const jsonlPath = path.join(store.roomsDir, `room-${room.roomId}.jsonl`);
    const meter = createJsonlReadMeter(jsonlPath);

    let bytesAt100 = 0;
    let callsAt100 = 0;
    for (let i = 1; i <= 500; i++) {
      await service.appendMessages(room.roomId, [makeRoomMessage(i)]);
      if (i === 100) {
        bytesAt100 = meter.totalBytes;
        callsAt100 = meter.totalCalls;
      }
    }
    const bytesAt500 = meter.totalBytes;
    const callsAt500 = meter.totalCalls;
    const fileSizeAt500 = fs.statSync(jsonlPath).size;

    console.log(
      `[Fix-First Item 4 IO] n=100: ${bytesAt100}B (${callsAt100} calls, baseline ${LEGACY_BASELINE_100_BYTES}B) | ` +
        `n=500: ${bytesAt500}B (${callsAt500} calls, baseline ${LEGACY_BASELINE_500_BYTES}B, fileSize=${fileSizeAt500}B)`,
    );

    // >99% reduction compared to legacy 3.78MB / 94.83MB baselines
    expect(bytesAt100).toBeLessThan(LEGACY_BASELINE_100_BYTES * 0.01);
    expect(bytesAt500).toBeLessThan(LEGACY_BASELINE_500_BYTES * 0.01);
    // O(N) linearity guard (5x messages should scale at most linearly, nowhere near 25x O(N^2))
    if (bytesAt100 > 0) {
      expect(bytesAt500 / bytesAt100).toBeLessThanOrEqual(8);
    }

    // 500-message room: saveDraft & stageBlindAnswer MUST trigger strictly 0 bytes of .jsonl reads
    meter.reset();
    await service.saveDraft(room.roomId, {
      text: "500条历史上的实时草稿",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
    });
    expect(meter.totalBytes).toBe(0);
    expect(meter.totalCalls).toBe(0);

    await service.stageBlindAnswer(room.roomId, "r-blind-500", {
      messageId: "staged-blind-500",
      kind: "blind_answer",
      roundId: "r-blind-500",
      mode: "blind",
      memberId: "m1",
      memberLabel: "甲",
      content: "500条历史上的独立盲答暂存",
      status: "ok",
      createdAt: STAMP,
    });
    expect(meter.totalBytes).toBe(0);
    expect(meter.totalCalls).toBe(0);

    // Sanity check: all 500 appended messages persisted intact
    meter.restore();
    const loaded = new RoomStore(dir).get(room.roomId);
    expect(loaded.messages).toHaveLength(500);
    expect(loaded.messages[0]?.messageId).toBe("msg-1");
    expect(loaded.messages[499]?.messageId).toBe("msg-500");
  });

  it("4.2 preserves single >64KB (~100KB Chinese) large message across fresh RoomStore restart and subsequent append without truncation or deletion", async () => {
    const dir = makeTempDir("ff4-large-64kb-");
    const store1 = new RoomStore(dir);
    const room = store1.create({
      title: "超64KB大消息跨重启组",
      mode: "mention",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    // ~108KB UTF-8 Chinese payload (4,500 * 8 chars * 3 bytes = 108,000 bytes > 100KB > 64KB)
    const bigChineseContent = `大消息头-${"增量读写校验样本".repeat(4_500)}-大消息尾`;
    expect(Buffer.byteLength(bigChineseContent, "utf8")).toBeGreaterThan(100 * 1024);

    await store1.appendMessagesAtomic(room.roomId, [makeRoomMessage(1, bigChineseContent)]);

    // Cold restart with a brand new RoomStore instance -> append next message
    const store2 = new RoomStore(dir);
    await store2.appendMessagesAtomic(room.roomId, [makeRoomMessage(2, "重启后追加的新消息")]);

    const reloaded = new RoomStore(dir).get(room.roomId);
    expect(reloaded.messages).toHaveLength(2);
    expect(reloaded.messages[0]?.messageId).toBe("msg-1");
    expect(reloaded.messages[0]?.content).toBe(bigChineseContent);
    expect(reloaded.messages[1]?.messageId).toBe("msg-2");
    expect(reloaded.messages[1]?.content).toBe("重启后追加的新消息");
  });

  it("4.3 safely recovers torn trailing JSONL lines (short tail, >64KB 80KB+ torn tail, valid last line missing trailing newline) across fresh RoomStore instances", async () => {
    // Case A: Short torn tail
    {
      const dir = makeTempDir("ff4-torn-short-");
      const store1 = new RoomStore(dir);
      const room = store1.create({
        title: "短断尾恢复",
        mode: "mention",
        stewardEnabled: false,
        members: [{ memberId: "m1", label: "甲", entryId: "claude" }, { memberId: "m2", label: "乙", entryId: "codex" }],
      });
      await store1.appendMessagesAtomic(room.roomId, [makeRoomMessage(1, "有效首条")]);
      const jsonlPath = path.join(store1.roomsDir, `room-${room.roomId}.jsonl`);
      fs.appendFileSync(jsonlPath, '{"seq":2,"op":"append","messages":[{"messageId":"torn', "utf8");

      const store2 = new RoomStore(dir);
      expect(store2.get(room.roomId).messages.map((m) => m.messageId)).toEqual(["msg-1"]);
      await store2.appendMessagesAtomic(room.roomId, [makeRoomMessage(2, "修复后新消息")]);

      const store3 = new RoomStore(dir);
      expect(store3.get(room.roomId).messages.map((m) => m.messageId)).toEqual(["msg-1", "msg-2"]);
      const lines = fs.readFileSync(jsonlPath, "utf8").trim().split("\n");
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    }

    // Case B: >64KB (90KB+) long torn tail
    {
      const dir = makeTempDir("ff4-torn-80kb-");
      const store1 = new RoomStore(dir);
      const room = store1.create({
        title: "超64KB长断尾恢复",
        mode: "mention",
        stewardEnabled: false,
        members: [{ memberId: "m1", label: "甲", entryId: "claude" }, { memberId: "m2", label: "乙", entryId: "codex" }],
      });
      await store1.appendMessagesAtomic(room.roomId, [makeRoomMessage(1, "有效首条保留")]);
      const jsonlPath = path.join(store1.roomsDir, `room-${room.roomId}.jsonl`);
      const longTornLine = `{"seq":2,"op":"append","messages":[{"messageId":"torn-long","content":"${"断".repeat(30_000)}`;
      expect(Buffer.byteLength(longTornLine, "utf8")).toBeGreaterThan(80 * 1024);
      fs.appendFileSync(jsonlPath, longTornLine, "utf8");

      const store2 = new RoomStore(dir);
      expect(store2.get(room.roomId).messages.map((m) => m.messageId)).toEqual(["msg-1"]);
      await store2.appendMessagesAtomic(room.roomId, [makeRoomMessage(2, "长断尾修复后新消息")]);

      const store3 = new RoomStore(dir);
      const after = store3.get(room.roomId);
      expect(after.messages.map((m) => m.messageId)).toEqual(["msg-1", "msg-2"]);
      const rawAfter = fs.readFileSync(jsonlPath, "utf8");
      expect(rawAfter).not.toContain("torn-long");
      for (const line of rawAfter.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    }

    // Case C: Valid last line (including >64KB valid line) missing trailing '\n'
    {
      const dir = makeTempDir("ff4-missing-lf-");
      const store1 = new RoomStore(dir);
      const room = store1.create({
        title: "缺换行合法末行恢复",
        mode: "mention",
        stewardEnabled: false,
        members: [{ memberId: "m1", label: "甲", entryId: "claude" }, { memberId: "m2", label: "乙", entryId: "codex" }],
      });
      const bigValidContent = `合法大消息-${"内容校验".repeat(6_000)}-尾`;
      expect(Buffer.byteLength(bigValidContent, "utf8")).toBeGreaterThan(64 * 1024);
      await store1.appendMessagesAtomic(room.roomId, [makeRoomMessage(1, bigValidContent)]);
      const jsonlPath = path.join(store1.roomsDir, `room-${room.roomId}.jsonl`);
      const rawWithoutLf = fs.readFileSync(jsonlPath, "utf8").replace(/\r?\n$/, "");
      fs.writeFileSync(jsonlPath, rawWithoutLf, "utf8");

      const store2 = new RoomStore(dir);
      expect(store2.get(room.roomId).messages.map((m) => m.messageId)).toEqual(["msg-1"]);
      await store2.appendMessagesAtomic(room.roomId, [makeRoomMessage(2, "补换行后追加消息")]);

      const store3 = new RoomStore(dir);
      const after = store3.get(room.roomId);
      expect(after.messages.map((m) => m.messageId)).toEqual(["msg-1", "msg-2"]);
      expect(after.messages[0]?.content).toBe(bigValidContent);
      const rawAfter = fs.readFileSync(jsonlPath, "utf8");
      expect(rawAfter.endsWith("\n")).toBe(true);
      for (const line of rawAfter.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("4.4 safely self-heals when revealBlindRound wrote JSONL op='reveal' but crashed before updating .meta.json (never double-reveals)", async () => {
    const dir = makeTempDir("ff4-reveal-crash-");
    const store1 = new RoomStore(dir);
    const service1 = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: store1 });
    const room = service1.createRoom({
      title: "开牌中断自愈组",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });

    await service1.appendMessages(
      room.roomId,
      [{ messageId: "u-blind", kind: "user", roundId: "r-crash", mode: "blind", content: "盲评问题", status: "ok", createdAt: STAMP }],
      { unrevealedRoundId: "r-crash" },
    );
    await service1.stageBlindAnswer(room.roomId, "r-crash", {
      messageId: "ba-1", kind: "blind_answer", roundId: "r-crash", mode: "blind", memberId: "m1", memberLabel: "甲", content: "甲独立观点", status: "ok", createdAt: STAMP,
    });
    await service1.stageBlindAnswer(room.roomId, "r-crash", {
      messageId: "ba-2", kind: "blind_answer", roundId: "r-crash", mode: "blind", memberId: "m2", memberLabel: "乙", content: "乙独立观点", status: "ok", createdAt: STAMP,
    });

    // Crash right after JSONL reveal append, before .meta.json atomic rename completes
    const origRenameSync = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (String(newPath).endsWith(`room-${room.roomId}.meta.json`)) {
        throw new Error("simulated crash before meta.json update after reveal");
      }
      return origRenameSync(oldPath, newPath);
    });

    await expect(service1.revealBlindRound(room.roomId, "r-crash")).rejects.toThrow("simulated crash");
    renameSpy.mockRestore();

    // Verify crash state on disk: JSONL has reveal event, while .meta.json still thinks r-crash is unrevealed/staged
    const jsonlRaw = fs.readFileSync(path.join(store1.roomsDir, `room-${room.roomId}.jsonl`), "utf8");
    expect(jsonlRaw).toContain('"op":"reveal"');
    const staleMeta = JSON.parse(fs.readFileSync(path.join(store1.roomsDir, `room-${room.roomId}.meta.json`), "utf8")) as {
      unrevealedRoundIds: string[];
      stagedBlindAnswers: Record<string, unknown[]>;
    };
    expect(staleMeta.unrevealedRoundIds).toContain("r-crash");
    expect(staleMeta.stagedBlindAnswers["r-crash"]).toHaveLength(2);

    // Cold restart with fresh RoomStore + RoomService -> retrying revealBlindRound MUST self-heal and NOT duplicate reveal or blind answers!
    const store2 = new RoomStore(dir);
    const service2 = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: store2 });
    const recovered = await service2.revealBlindRound(room.roomId, "r-crash");

    const revealMsgs = recovered.room.messages.filter((m) => m.kind === "blind_reveal" && m.roundId === "r-crash");
    const blindAnswers = recovered.room.messages.filter((m) => m.kind === "blind_answer" && m.roundId === "r-crash");
    expect(revealMsgs).toHaveLength(1);
    expect(blindAnswers.map((m) => m.messageId).sort()).toEqual(["ba-1", "ba-2"]);
    expect(recovered.room.unrevealedRoundIds ?? []).not.toContain("r-crash");

    // Verify JSONL still has strictly 1 reveal op (no duplicate reveal event written) and meta.json is healed
    const jsonlAfterLines = fs
      .readFileSync(path.join(store2.roomsDir, `room-${room.roomId}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { op: string; roundId?: string });
    expect(jsonlAfterLines.filter((ev) => ev.op === "reveal" && ev.roundId === "r-crash")).toHaveLength(1);
    const healedMeta = JSON.parse(fs.readFileSync(path.join(store2.roomsDir, `room-${room.roomId}.meta.json`), "utf8")) as {
      unrevealedRoundIds: string[];
      stagedBlindAnswers: Record<string, unknown[]>;
    };
    expect(healedMeta.unrevealedRoundIds).not.toContain("r-crash");
    expect(healedMeta.stagedBlindAnswers["r-crash"]).toBeUndefined();
  });

  it("4.5 Astra R1-4.1: cold restart healed strictly via normal HTTP GET /api/rooms/:id (no direct revealBlindRound call) clears .meta.json stale state and immediately supports quoting, POST /approve, and export", async () => {
    const dir = makeTempDir("ff4-r1-41-http-");
    const projDir = makeTempDir("ff4-r1-41-proj-");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });

    const store1 = new RoomStore(dir);
    const service1 = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: store1 });
    const room = service1.createRoom({
      title: "GET接口自愈与后续引用拍板导出组",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service1.appendMessages(
      room.roomId,
      [{ messageId: "u-r41", kind: "user", roundId: "r-crash-http", mode: "blind", content: "盲评议题", status: "ok", createdAt: STAMP }],
      { unrevealedRoundId: "r-crash-http" },
    );
    await service1.stageBlindAnswer(room.roomId, "r-crash-http", {
      messageId: "ba-41-1", kind: "blind_answer", roundId: "r-crash-http", mode: "blind", memberId: "m1", memberLabel: "甲", content: "甲方案", status: "ok", createdAt: STAMP,
    });
    await service1.stageBlindAnswer(room.roomId, "r-crash-http", {
      messageId: "ba-41-2", kind: "blind_answer", roundId: "r-crash-http", mode: "blind", memberId: "m2", memberLabel: "乙", content: "乙方案", status: "ok", createdAt: STAMP,
    });

    // Crash after JSONL reveal append, before .meta.json rename
    const origRenameSync = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (String(newPath).endsWith(`room-${room.roomId}.meta.json`)) {
        throw new Error("simulated crash before meta update");
      }
      return origRenameSync(oldPath, newPath);
    });
    await expect(service1.revealBlindRound(room.roomId, "r-crash-http")).rejects.toThrow("simulated crash");
    renameSpy.mockRestore();

    // Confirm .meta.json on disk is stale before GET
    const metaPath = path.join(store1.roomsDir, `room-${room.roomId}.meta.json`);
    const staleMeta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      unrevealedRoundIds: string[];
      stagedBlindAnswers: Record<string, unknown[]>;
    };
    expect(staleMeta.unrevealedRoundIds).toContain("r-crash-http");
    expect(staleMeta.stagedBlindAnswers["r-crash-http"]).toHaveLength(2);

    // Cold restart with fresh kernel context & call ONLY normal HTTP GET /api/rooms/:id
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const project = db.createProject("node-local", "自愈验证项目", projDir);
    const bus = new EventBus(() => {});
    const fakeSubchannels: RoomSubchannelExecutor = {
      async ensureSubchannel(input) {
        return {
          thread: {
            threadId: input.existingThreadId ?? `sub-${input.member.memberId}`,
            projectId: project.projectId,
            entryId: input.member.entryId,
            title: input.member.label,
            status: "idle",
            archived: false,
            queuedCount: 0,
            originKind: "room",
            createdAt: STAMP,
            updatedAt: STAMP,
            lastActivityAt: STAMP,
          } satisfies P.ThreadRecord,
          recreated: !input.existingThreadId,
          previousThreadId: null,
        };
      },
      async executeTurn(input) {
        const isSteward = input.ledger.memberId === "__steward__";
        return {
          ok: true,
          content: isSteward ? "## 共识\n- 采纳甲乙融合方案\n## 待拍板\n- 暂无" : "引用追问已确认",
          account: null,
          latencyMs: 5,
          threadId: input.threadId,
        };
      },
      async cancelTurn() {},
      async switchAccount(_tid, account) { return { account }; },
    };

    const ctx = {
      dir,
      db,
      bus,
      bots: {
        roomSubchannels: fakeSubchannels,
        memoryStore: undefined,
        assertEnabled: () => {},
        list: () => [],
        lookupDispatchReceipt: () => null,
        sendMessage: async () => ({ threadId: null }),
      },
      engine: {
        sendMessage: async () => ({ thread: null, runId: "r", queued: false, deduplicated: false }),
      },
      config: { machine: { machineId: "node-local" } },
      shutdown: new AbortController(),
      descriptors: () => [{ id: "claude", label: "Claude", command: process.execPath, installed: true, capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] }],
      entry: (id: string) => ({ id, label: id, command: process.execPath, installed: true, capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true }, models: [] }),
    };
    const mkReq = (action: string, method: string, data?: Record<string, unknown>) =>
      ({
        section: "rooms",
        id: room.roomId,
        action,
        sub: "",
        rest: [],
        url: new URL(`http://localhost/api/rooms/${room.roomId}${action ? `/${action}` : ""}`),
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
      }) as never;

    // 1) Normal HTTP GET /api/rooms/:id heals disk .meta.json cleanly with strictly 1 blind_reveal
    const gotRoom = (await handleRoomsModule(ctx as never, mkReq("", "GET"))) as DiscussionRoom;
    expect(gotRoom.messages.filter((m) => m.kind === "blind_reveal" && m.roundId === "r-crash-http")).toHaveLength(1);
    expect(gotRoom.unrevealedRoundIds ?? []).not.toContain("r-crash-http");

    const healedDiskMeta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      unrevealedRoundIds: string[];
      stagedBlindAnswers: Record<string, unknown[]>;
    };
    expect(healedDiskMeta.unrevealedRoundIds).not.toContain("r-crash-http");
    expect(healedDiskMeta.stagedBlindAnswers["r-crash-http"]).toBeUndefined();

    // 2) Immediately quoting a message from the healed round succeeds
    const quotedMention = (await handleRoomsModule(
      ctx as never,
      mkReq("mention", "POST", { prompt: "@甲 继续细化甲方案", targetMemberIds: ["m1"], quotedMessageIds: ["ba-41-1"] }),
    )) as { room: DiscussionRoom; roundId: string };
    expect(quotedMention.room.messages.some((m) => m.kind === "mention_reply" && m.roundId === quotedMention.roundId)).toBe(true);

    // 3) Summarize + POST /approve + POST /export-conclusion on the healed round all succeed cleanly
    const sumRes = (await handleRoomsModule(ctx as never, mkReq("summarize", "POST", { roundId: "r-crash-http" }))) as {
      newMessages: RoomMessage[];
    };
    const sumMsg = sumRes.newMessages[0]!;
    const approved = (await handleRoomsModule(
      ctx as never,
      mkReq("approve", "POST", {
        roundId: "r-crash-http",
        summaryMessageId: sumMsg.messageId,
        summaryHash: sumMsg.summaryHash ?? computeRoomSummaryHash(sumMsg),
        approveAll: true,
      }),
    )) as { ok: boolean; approvedItems: string[] };
    expect(approved.ok).toBe(true);
    expect(approved.approvedItems).toContain("采纳甲乙融合方案");

    const exported = (await handleRoomsModule(
      ctx as never,
      mkReq("export-conclusion", "POST", {
        targetProjectId: project.projectId,
        roundId: "r-crash-http",
        mode: "save_followup",
        sections: { approved: ["采纳甲乙融合方案"], pending: [], suggestions: [] },
      }),
    )) as { ok: boolean; exportReceipt: { fileRelPath: string } };
    expect(exported.ok).toBe(true);
    expect(fs.existsSync(path.join(projDir, exported.exportReceipt.fileRelPath))).toBe(true);
  });

  it("4.6 Astra R2-#10: cold-start read-only GET /api/rooms/:id on stale .meta.json + reveal + torn trailing JSONL returns revealed room with 0 disk writes to .jsonl, .meta.json, and index.json", async () => {
    const dir = makeTempDir("ff4-r2-10-ro-");
    const store1 = new RoomStore(dir);
    const service1 = createRoomService({ dir, bus: { emit: () => {} } as unknown as EventBus, store: store1 });
    const room = service1.createRoom({
      title: "只读GET断尾零写盘组",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "甲", entryId: "claude" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    await service1.appendMessages(
      room.roomId,
      [{ messageId: "u-ro", kind: "user", roundId: "r-ro", mode: "blind", content: "盲评题", status: "ok", createdAt: STAMP }],
      { unrevealedRoundId: "r-ro" },
    );
    await service1.stageBlindAnswer(room.roomId, "r-ro", {
      messageId: "ba-ro-1", kind: "blind_answer", roundId: "r-ro", mode: "blind", memberId: "m1", memberLabel: "甲", content: "答1", status: "ok", createdAt: STAMP,
    });
    await service1.stageBlindAnswer(room.roomId, "r-ro", {
      messageId: "ba-ro-2", kind: "blind_answer", roundId: "r-ro", mode: "blind", memberId: "m2", memberLabel: "乙", content: "答2", status: "ok", createdAt: STAMP,
    });

    // Crash after reveal append before .meta.json rename, then append half a torn JSON line to .jsonl
    const origRenameSync = fs.renameSync;
    const renameCrashSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (String(newP).endsWith(`room-${room.roomId}.meta.json`)) {
        throw new Error("simulated crash before meta update");
      }
      return origRenameSync(oldP, newP);
    });
    await expect(service1.revealBlindRound(room.roomId, "r-ro")).rejects.toThrow("simulated crash");
    renameCrashSpy.mockRestore();

    const jsonlPath = path.join(store1.roomsDir, `room-${room.roomId}.jsonl`);
    const metaPath = path.join(store1.roomsDir, `room-${room.roomId}.meta.json`);
    const indexPath = store1.indexFile;
    fs.appendFileSync(jsonlPath, '{"seq":99,"op":"append","broken_half', "utf8");

    const beforeJsonl = fs.readFileSync(jsonlPath);
    const beforeMeta = fs.readFileSync(metaPath);
    const beforeIndex = fs.readFileSync(indexPath);
    const watched = new Set([path.resolve(jsonlPath), path.resolve(metaPath), path.resolve(indexPath)]);
    const diskWrites: string[] = [];

    const origWriteFileSync = fs.writeFileSync;
    const origRename2 = fs.renameSync;
    const origOpenSync = fs.openSync;
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation(((...args: unknown[]) => {
      const p = args[0];
      if (typeof p === "string" && watched.has(path.resolve(p))) diskWrites.push(`writeFileSync:${path.basename(p)}`);
      return (origWriteFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.writeFileSync);
    const renameWatchSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (watched.has(path.resolve(String(newP)))) diskWrites.push(`renameSync:${path.basename(String(newP))}`);
      return origRename2(oldP, newP);
    });
    const openWatchSpy = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = args[0];
      const flags = String(args[1] ?? "r");
      if (typeof p === "string" && watched.has(path.resolve(p)) && /[wa+]/.test(flags)) {
        diskWrites.push(`openSync(${flags}):${path.basename(p)}`);
      }
      return origOpenSync(...args);
    });
    onTestFinished(() => {
      writeSpy.mockRestore();
      renameWatchSpy.mockRestore();
      openWatchSpy.mockRestore();
    });

    // Cold-start fresh kernel context -> normal read-only GET /api/rooms/:id
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const ctx = {
      dir,
      db,
      bus,
      bots: { roomSubchannels: undefined, memoryStore: undefined, assertEnabled: () => {}, list: () => [] },
      engine: {},
      config: { machine: { machineId: "node-local" } },
      shutdown: new AbortController(),
      descriptors: () => [],
      entry: () => undefined,
    };

    const got = (await handleRoomsModule(ctx as never, {
      section: "rooms",
      id: room.roomId,
      action: "",
      sub: "",
      rest: [],
      url: new URL(`http://localhost/api/rooms/${room.roomId}`),
      method: "GET",
      data: undefined,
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
    } as never)) as DiscussionRoom;

    expect(got.messages.filter((m) => m.kind === "blind_reveal" && m.roundId === "r-ro")).toHaveLength(1);
    expect(got.messages.filter((m) => m.kind === "blind_answer" && m.roundId === "r-ro")).toHaveLength(2);
    expect(got.unrevealedRoundIds ?? []).not.toContain("r-ro");

    // Strictly ZERO disk writes to .jsonl, .meta.json, and index.json
    expect(diskWrites).toEqual([]);
    expect(fs.readFileSync(jsonlPath).equals(beforeJsonl)).toBe(true);
    expect(fs.readFileSync(metaPath).equals(beforeMeta)).toBe(true);
    expect(fs.readFileSync(indexPath).equals(beforeIndex)).toBe(true);
  });
});
