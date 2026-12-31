import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInitialTurnState,
  isTurnTerminal,
  stepTurnState,
  transitionTurnState,
} from "../src/kernel/agent/turnStateMachine";
import { settleSessionTurnOnce } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost } from "../src/kernel/agent/types";
import {
  createQuestionCardState,
  isQuestionCardTerminal,
  stepQuestionCardState,
  toWireQuestionCardStatus,
  transitionQuestionCardState,
} from "../src/shared/contracts/questionCardStateMachine";
import type { PendingQuestionCard } from "../src/shared/contracts/questionCard";
import {
  createInitialRoomRoundState,
  isRoomRoundTerminal,
  stepRoomRoundState,
  transitionRoomRoundState,
} from "../src/kernel/rooms/roomRoundStateMachine";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { createMockRoomSubchannels } from "./helpers/roomTestSubchannel";
import {
  createDesktopUpgradeTracker,
  createInitialDesktopUpgradeState,
  isDesktopUpgradeTerminal,
  stepDesktopUpgradeState,
  transitionDesktopUpgradeState,
} from "../src/shared/desktopUpgradeStateMachine";
import {
  BotManager,
  DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS,
  DEFAULT_IDLE_TOKEN_THRESHOLD,
  DEFAULT_ROLLOVER_RATIO,
  type BotManagerDeps,
} from "../src/kernel/botManager";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import type { BotMemoryStoreApi } from "../src/shared/contracts/botMemory";
import type { ThreadRecord, TranscriptItem } from "../src/shared/protocol";
import type { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import {
  connections,
  dropNodeThreadCache,
  loadEarlierMessages,
  selectThread,
  setState,
  useWorkbench,
} from "../src/renderer/store/workbenchStore";
import { PREV_THREAD_CURSOR_PREFIX } from "../src/renderer/store/prevThreadPagination";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  connections.clear();
  setState({ selected: undefined, items: [], oldestPageCursor: undefined, loading: false, detailError: false, rebuildError: false });
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe("Syn v0.3.6 W2-B: 4 explicit state machines", () => {
  it("TurnStateMachine enforces valid transitions, rejects illegal ones, and settles terminal state only once", () => {
    let state = createInitialTurnState();
    expect(state.phase).toBe("idle");
    expect(isTurnTerminal(state)).toBe(false);

    // Illegal transitions from idle are rejected
    expect(stepTurnState(state, { type: "REQUEST_APPROVAL", approvalId: "a1" }).transitioned).toBe(false);
    expect(stepTurnState(state, { type: "SETTLE", outcome: "ok" }).transitioned).toBe(false);

    state = transitionTurnState(state, { type: "START", runId: "run-1", turnId: "turn-1" });
    expect(state).toMatchObject({ phase: "running", runId: "run-1", turnId: "turn-1" });

    // Approval suspension & resume
    state = transitionTurnState(state, { type: "REQUEST_APPROVAL", approvalId: "a1" });
    expect(state.phase).toBe("waiting_approval");
    expect(stepTurnState(state, { type: "RESOLVE_APPROVAL", remainingCount: 1 }).transitioned).toBe(false);
    state = transitionTurnState(state, { type: "RESOLVE_APPROVAL", remainingCount: 0 });
    expect(state.phase).toBe("running");

    // Question suspension & resume
    state = transitionTurnState(state, { type: "REQUEST_QUESTION", toolCallId: "q1" });
    expect(state.phase).toBe("waiting_question");
    expect(stepTurnState(state, { type: "REQUEST_APPROVAL" }).transitioned).toBe(false);
    state = transitionTurnState(state, { type: "RESOLVE_QUESTION" });
    expect(state.phase).toBe("running");

    // Cancel & single terminal settlement
    state = transitionTurnState(state, { type: "CANCEL", reason: "user" });
    expect(state.phase).toBe("cancelling");
    expect(stepTurnState(state, { type: "REQUEST_APPROVAL" }).transitioned).toBe(false);

    state = transitionTurnState(state, { type: "SETTLE", outcome: "cancelled", at: 1000 });
    expect(isTurnTerminal(state)).toBe(true);
    expect(state).toMatchObject({ phase: "settled", outcome: "cancelled", settledAt: 1000 });

    // Terminal idempotency: cannot overwrite settled outcome
    const retrySettle = stepTurnState(state, { type: "SETTLE", outcome: "error", at: 2000 });
    expect(retrySettle.transitioned).toBe(false);
    expect(retrySettle.state).toBe(state);
    expect(transitionTurnState(state, { type: "START", runId: "run-2" })).toBe(state);

    // Host helper settleSessionTurnOnce invokes host.settled strictly once
    const settledSpy = vi.fn();
    const mockHost = { settled: settledSpy } as unknown as EngineHost;
    const ref = { current: transitionTurnState(createInitialTurnState(), { type: "START", runId: "r-host" }) };
    const thread = { threadId: "t-1" } as ThreadRecord;
    expect(settleSessionTurnOnce(mockHost, ref, thread, "ok")).toBe(true);
    expect(settleSessionTurnOnce(mockHost, ref, thread, "error")).toBe(false);
    expect(settledSpy).toHaveBeenCalledTimes(1);
    expect(settledSpy).toHaveBeenCalledWith(thread, "ok");
  });

  it("QuestionCardStateMachine enforces pending/submitting/terminal transitions with no rollback from terminal states", () => {
    const card: PendingQuestionCard = {
      toolCallId: "tc-q1",
      title: "确认",
      createdAt: "2026-12-11T00:00:00.000Z",
      status: "pending",
      questions: [{ id: "q1", question: "选哪项？", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }],
    };

    let qState = createQuestionCardState(card);
    expect(qState.status).toBe("pending");
    expect(isQuestionCardTerminal(qState)).toBe(false);

    // Mismatched toolCallId & illegal SUBMIT_FAILED from pending are rejected
    expect(stepQuestionCardState(qState, { type: "BEGIN_SUBMIT", toolCallId: "wrong" }).transitioned).toBe(false);
    expect(stepQuestionCardState(qState, { type: "SUBMIT_FAILED", toolCallId: "tc-q1" }).transitioned).toBe(false);

    // Submit failure rolls back from submitting -> pending cleanly
    qState = transitionQuestionCardState(qState, { type: "BEGIN_SUBMIT", toolCallId: "tc-q1" });
    expect(qState.status).toBe("submitting");
    expect(stepQuestionCardState(qState, { type: "EXPIRE" }).transitioned).toBe(false);
    qState = transitionQuestionCardState(qState, { type: "SUBMIT_FAILED", toolCallId: "tc-q1" });
    expect(qState.status).toBe("pending");

    // Re-submit & settle to answered
    qState = transitionQuestionCardState(qState, { type: "BEGIN_SUBMIT", toolCallId: "tc-q1" });
    qState = transitionQuestionCardState(qState, { type: "SUBMIT_SUCCEEDED", toolCallId: "tc-q1", runId: "run-9" });
    expect(isQuestionCardTerminal(qState)).toBe(true);
    expect(qState.status).toBe("answered");

    // Terminal state cannot revert or be overwritten
    expect(stepQuestionCardState(qState, { type: "SUBMIT_FAILED", toolCallId: "tc-q1" }).transitioned).toBe(false);
    expect(stepQuestionCardState(qState, { type: "EXPIRE", reason: "superseded" }).transitioned).toBe(false);
    expect(stepQuestionCardState(qState, { type: "CANCEL" }).transitioned).toBe(false);

    // Cancel maps to wire status "dismissed" and cannot expire afterwards
    const cancelled = transitionQuestionCardState(createQuestionCardState(card), { type: "CANCEL", reason: "turn_cancelled" });
    expect(cancelled.status).toBe("cancelled");
    expect(toWireQuestionCardStatus(cancelled)).toBe("dismissed");
    expect(stepQuestionCardState(cancelled, { type: "EXPIRE" }).transitioned).toBe(false);
  });

  it("RoomRoundStateMachine and RoomRunner settle rounds once with ok/partial/error outcomes", async () => {
    let rState = createInitialRoomRoundState("room-1");
    expect(rState.phase).toBe("idle");
    expect(stepRoomRoundState(rState, { type: "SETTLE", outcome: "ok" }).transitioned).toBe(false);

    rState = transitionRoomRoundState(rState, {
      type: "START_STREAM",
      roundId: "rnd-1",
      mode: "blind",
      activeMemberIds: ["m1", "m2"],
    });
    expect(rState.phase).toBe("streaming");
    expect(stepRoomRoundState(rState, { type: "START_STREAM", roundId: "rnd-2", mode: "blind", activeMemberIds: [] }).transitioned).toBe(false);
    expect(stepRoomRoundState(rState, { type: "SETTLE", roundId: "wrong-rnd", outcome: "ok" }).transitioned).toBe(false);

    rState = transitionRoomRoundState(rState, { type: "START_JUDGE", roundId: "rnd-1", judgeMemberId: "m1" });
    expect(rState.phase).toBe("judging");
    rState = transitionRoomRoundState(rState, { type: "SETTLE", roundId: "rnd-1", outcome: "partial" });
    expect(isRoomRoundTerminal(rState)).toBe(true);
    expect(rState).toMatchObject({ phase: "settled", outcome: "partial" });
    expect(stepRoomRoundState(rState, { type: "SETTLE", roundId: "rnd-1", outcome: "error" }).transitioned).toBe(false);

    // Integration with RoomRunner: 1 ok + 1 error -> partial settlement emitted once
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w2b-room-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new RoomStore(dir);
    const room = store.create({
      title: "状态机测试组",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "甲", entryId: "agy" },
        { memberId: "m2", label: "乙", entryId: "codex" },
      ],
    });
    const events: string[] = [];
    const runner = new RoomRunner({
      store,
      dir,
      getEntry: (id) => ({ id, label: id, command: id, installed: true, models: [], capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: false } }),
      subchannels: createMockRoomSubchannels(async (req) =>
        req.member.memberId === "m1"
          ? { ok: true, text: "同意", latencyMs: 5 }
          : { ok: false, text: "", error: "超时", latencyMs: 5 },
      { store }),
      emitEvent: (ev) => {
        if (ev.type === "room-updated") events.push(ev.action);
      },
    });
    await runner.runBlindRound(room.roomId, { prompt: "讨论一下" });
    expect(runner.getRoundState(room.roomId)).toMatchObject({ phase: "settled", outcome: "partial" });
    expect(events.filter((a) => a === "round-settled")).toHaveLength(1);
  });

  it("DesktopUpgradeStateMachine enforces apply/rollback stages, rejects skips, and settles once", () => {
    let dState = createInitialDesktopUpgradeState();
    expect(dState.phase).toBe("idle");
    expect(stepDesktopUpgradeState(dState, { type: "COMMIT" }).transitioned).toBe(false);
    expect(stepDesktopUpgradeState(dState, { type: "BEGIN_SWAP" }).transitioned).toBe(false);

    // Apply must backup before swap
    dState = transitionDesktopUpgradeState(dState, { type: "BEGIN_CHECK_LOCKS", operation: "apply", version: "0.3.6" });
    expect(stepDesktopUpgradeState(dState, { type: "BEGIN_SWAP" }).transitioned).toBe(false);
    dState = transitionDesktopUpgradeState(dState, { type: "BEGIN_BACKUP", version: "0.3.6" });
    dState = transitionDesktopUpgradeState(dState, { type: "BEGIN_SWAP", backupId: "bk-1" });
    dState = transitionDesktopUpgradeState(dState, { type: "BEGIN_VERIFY" });
    expect(stepDesktopUpgradeState(dState, { type: "ROLLBACK_COMPLETE" }).transitioned).toBe(false);
    dState = transitionDesktopUpgradeState(dState, { type: "COMMIT", backupId: "bk-1" });
    expect(isDesktopUpgradeTerminal(dState)).toBe(true);
    expect(dState.phase).toBe("committed");
    expect(stepDesktopUpgradeState(dState, { type: "FAIL", message: "late" }).transitioned).toBe(false);

    // Tracker settles terminal state strictly once
    const tracker = createDesktopUpgradeTracker();
    const onSettled = vi.fn();
    tracker.step({ type: "BEGIN_CHECK_LOCKS", operation: "rollback", version: "0.3.5", backupId: "bk-1" });
    tracker.step({ type: "BEGIN_SWAP", backupId: "bk-1" });
    tracker.step({ type: "BEGIN_VERIFY" });
    expect(tracker.settleOnce({ type: "ROLLBACK_COMPLETE" }, onSettled)).toBe(true);
    expect(tracker.settleOnce({ type: "FAIL", message: "dup" }, onSettled)).toBe(false);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(tracker.state().phase).toBe("rolled_back");
  });
});

describe("Syn v0.3.6 W2-B: Bot continuity (70% high water, no idle rollover)", () => {
  function createBotFixture(opts: {
    nowFn?: () => number;
    idleThresholdMs?: number;
    idleTokenThreshold?: number;
    nativeCompact?: boolean;
  } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-w2b-bot-"));
    const db = new IndexDb(dir);
    cleanups.push(() => {
      db.sql.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const store = new TranscriptStore(dir);
    let memContent = "- 偏好：中文结论\n- 约束：保留真实路径";
    const doneEntries: import("../src/shared/contracts/botMemory").BotDoneEntry[] = [];
    const botMemory: BotMemoryStoreApi = {
      readMemory: (botId) => ({
        botId,
        content: memContent,
        bytes: Buffer.byteLength(memContent, "utf8"),
        maxBytes: 8192,
        updatedAt: now(),
      }),
      writeMemory: (botId, content) => {
        memContent = content;
        return botMemory.readMemory(botId);
      },
      readDoneLog: (botId) => ({
        botId,
        content: "",
        entries: doneEntries,
        bytes: 0,
        maxBytes: 128 * 1024,
        updatedAt: now(),
      }),
      appendDoneEntry: (botId, entry) => {
        const full = { ...entry, botId: entry.botId ?? botId };
        doneEntries.push(full);
        return full;
      },
      listBotIds: () => [],
    };
    const deps: BotManagerDeps = {
      machineId: "m1",
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      getEntry: () => ({
        id: "agy",
        label: "AGY",
        installed: true,
        command: "agy",
        models: [],
        capabilities: { nativeCompact: opts.nativeCompact ?? false, mcp: true, loadSession: true, cancel: true },
      }),
      isThreadBusy: () => false,
      startThreadTurn: vi.fn(async () => ({ runId: randomUUID() })),
      enqueueThreadTurn: vi.fn(async () => ({ runId: randomUUID() })),
      archiveThread: vi.fn(async (id) => {
        db.update(id, { archived: true });
      }),
      runNativeCompact: vi.fn(async () => ({ ok: true, afterUsed: 69_000, usageSize: 100_000 })),
      summarizeHandoff: vi.fn(async () => "核心交接摘要：已完成状态机定稿，待验收。"),
      botMemory,
    };
    const manager = new BotManager(db, new EventBus(() => {}), store, dir, deps, {
      ...(opts.nowFn ? { nowFn: opts.nowFn } : {}),
      ...(opts.idleThresholdMs !== undefined ? { idleThresholdMs: opts.idleThresholdMs } : {}),
      ...(opts.idleTokenThreshold !== undefined ? { idleTokenThreshold: opts.idleTokenThreshold } : {}),
    });
    return { dir, db, store, deps, manager, getMemory: () => memContent };
  }

  // 2026-12-31 老板拍板：默认 50% 自动压缩 1 次，第二次到 75% 直接换新窗
  it("defaults compact to 50% (1x) and high water to 75%, preserving custom ratios", async () => {
    const { db, store, manager, deps } = createBotFixture({ nativeCompact: true });
    expect(DEFAULT_ROLLOVER_RATIO).toBe(0.75);

    // Seed legacy 0.5/0.55 and custom 0.72/0.78 bots before initDefaults
    const legacy = db.createBot({
      name: "老默认",
      mode: "persistent",
      recipeFile: "pending",
      entryId: "agy",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.5,
      fallbackRolloverRatio: 0.55,
      status: "idle",
    });
    const custom = db.createBot({
      name: "定制",
      mode: "persistent",
      recipeFile: "pending",
      entryId: "agy",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.66,
      fallbackRolloverRatio: 0.78,
      status: "idle",
    });

    manager.initDefaults();
    expect(manager.get(legacy.botId)).toMatchObject({
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.5,
      fallbackRolloverRatio: 0.55,
    });
    expect(manager.get(custom.botId)).toMatchObject({
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.66,
      fallbackRolloverRatio: 0.78,
    });

    const bot = manager.create({ name: "连续助手", mode: "persistent", entryId: "agy", recipeContent: "持续值守" });
    expect(bot).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
    });

    const { thread: t1 } = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "第一轮" });
    store.append({ itemId: randomUUID(), threadId: t1.threadId, type: "user", text: "请总结进展", createdAt: now() });
    store.append({ itemId: randomUUID(), threadId: t1.threadId, type: "assistant", status: "completed", text: "已梳理 4 个状态机", createdAt: now() });

    // Below 50% (49%) -> does NOT compact or rollover; after 1st compact at 50%, 74% does NOT rollover
    await manager.onThreadSettled(db.update(t1.threadId, { usageUsed: 49_000, usageSize: 100_000 }), "ok");
    expect(db.bot(bot.botId).nativeCompactCount).toBe(0);
    await manager.onThreadSettled(db.update(t1.threadId, { usageUsed: 52_000, usageSize: 100_000 }), "ok");
    expect(db.bot(bot.botId).nativeCompactCount).toBe(1);
    await manager.onThreadSettled(db.update(t1.threadId, { usageUsed: 74_000, usageSize: 100_000 }), "ok");
    expect(db.bot(bot.botId).activeThreadId).toBe(t1.threadId);
    expect(db.thread(t1.threadId).archived).toBe(false);

    // At 75% on second rise -> rolls over directly without a 2nd compact
    await manager.onThreadSettled(db.update(t1.threadId, { usageUsed: 75_000, usageSize: 100_000 }), "ok");
    expect(db.thread(t1.threadId).archived).toBe(true);
    const updatedBot = db.bot(bot.botId);
    expect(updatedBot.previousThreadId).toBe(t1.threadId);
    expect(updatedBot.activeThreadId).not.toBe(t1.threadId);
    const t2 = db.thread(updatedBot.activeThreadId!);
    expect(t2.previousThreadId).toBe(t1.threadId);
    const bootstrap = db.getThreadBootstrapContext(t2.threadId)!;
    expect(bootstrap).toContain("核心交接摘要：已完成状态机定稿，待验收。");
    expect(bootstrap).toContain("机器人薄记忆本");
    expect(bootstrap).toContain("偏好：中文结论");
    expect(bootstrap).toContain("请总结进展");
  });

  it("keeps low usage windows and explicit memory intact across idle sweeps", async () => {
    expect(DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS).toBe(2 * 60 * 60 * 1000);
    expect(DEFAULT_IDLE_TOKEN_THRESHOLD).toBe(0);
    let fakeNow = Date.parse("2026-12-11T10:00:00.000Z");
    const { db, store, manager, getMemory } = createBotFixture({ nowFn: () => fakeNow });
    manager.initDefaults();

    const bot = manager.create({ name: "闲置助手", mode: "persistent", entryId: "agy", recipeContent: "R" });
    const { thread: t1 } = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "低用量长闲置" });
    store.append({ itemId: randomUUID(), threadId: t1.threadId, type: "user", text: "低用量对话", createdAt: now() });
    store.append({ itemId: randomUUID(), threadId: t1.threadId, type: "assistant", status: "completed", text: "完成记录", createdAt: now() });

    // 1h59m & <35% -> NOT eligible
    db.update(t1.threadId, {
      status: "idle",
      lastActivityAt: new Date(fakeNow - (2 * 60 * 60 * 1000 - 60_000)).toISOString(),
      usageUsed: 150,
      usageSize: 100_000,
    });
    db.updateBot(bot.botId, { status: "idle" });
    await manager.sweepIdleBots();
    expect(db.thread(t1.threadId).archived).toBe(false);

    // Exactly 2h -> NOT eligible (> 2h required)
    db.update(t1.threadId, {
      lastActivityAt: new Date(fakeNow - 2 * 60 * 60 * 1000).toISOString(),
    });
    await manager.sweepIdleBots();
    expect(db.thread(t1.threadId).archived).toBe(false);

    const originalMemory = getMemory();
    db.update(t1.threadId, {
      lastActivityAt: new Date(fakeNow - (2 * 60 * 60 * 1000 + 60_000)).toISOString(),
    });
    await manager.sweepIdleBots();
    expect(db.thread(t1.threadId).archived).toBe(false);
    const nextId = db.bot(bot.botId).activeThreadId!;
    expect(nextId).toBe(t1.threadId);
    expect(getMemory()).toBe(originalMemory);
    fakeNow += 3 * 60 * 60 * 1000;
    await manager.sweepIdleBots();
    expect(db.bot(bot.botId).activeThreadId).toBe(nextId);
  });
});

describe("Syn v0.3.6 W2-B: transcriptHistoryStore seamless previousThreadId pagination", () => {
  const mkItem = (threadId: string, itemId: string, text: string): TranscriptItem => ({
    itemId,
    threadId,
    createdAt: "2026-12-11T00:00:00.000Z",
    type: "user",
    text,
  });

  function installMockNode(
    nodeId: string,
    pages: Record<string, { items: TranscriptItem[]; hasMoreBefore?: boolean; oldestItemId?: string; previousThreadId?: string | null }>,
  ) {
    const getThreadDetail = vi.fn(async (threadId: string, _signal?: AbortSignal, page?: { tail: number; beforeItemId?: string }) => {
      const key = page?.beforeItemId ? `${threadId}::${page.beforeItemId}` : threadId;
      const spec = pages[key];
      if (!spec) throw new Error(`Unexpected getThreadDetail(${key})`);
      return {
        epoch: `ep-${threadId}`,
        seq: 10,
        hasMoreBefore: Boolean(spec.hasMoreBefore),
        oldestItemId: spec.oldestItemId ?? spec.items[0]?.itemId,
        thread: {
          threadId,
          projectId: "proj-1",
          entryId: "agy",
          title: `Thread ${threadId}`,
          status: "idle" as const,
          archived: threadId !== "t3",
          originKind: "bot" as const,
          botId: "bot-1",
          previousThreadId: spec.previousThreadId ?? null,
          queuedCount: 0,
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
          lastActivityAt: "2026-12-11T00:00:00.000Z",
        },
        items: spec.items,
        pendingApprovals: [],
        pendingQuestion: null,
        touchedFiles: [],
      };
    });
    const client = { getThreadDetail } as unknown as RemoteKernelClient;
    const socket = { start() {}, dispose() {} } as unknown as RemoteSocketCoordinator;
    connections.set(nodeId, { client, socket });
    setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "node", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "tok" },
          status: "online",
        },
      },
    });
    cleanups.push(() => dropNodeThreadCache(nodeId, false));
    return { getThreadDetail };
  }

  it("loads two-level predecessor chain (T3 -> T2[2 pages] -> T1) seamlessly in chronological order", async () => {
    const { getThreadDetail } = installMockNode("n-chain", {
      t3: {
        items: [mkItem("t3", "t3-1", "第3窗消息1"), mkItem("t3", "t3-2", "第3窗消息2")],
        hasMoreBefore: false,
        previousThreadId: "t2",
      },
      t2: {
        items: [mkItem("t2", "t2-2", "第2窗新页")],
        hasMoreBefore: true,
        oldestItemId: "t2-2",
        previousThreadId: "t1",
      },
      "t2::t2-2": {
        items: [mkItem("t2", "t2-1", "第2窗旧页")],
        hasMoreBefore: false,
        previousThreadId: "t1",
      },
      t1: {
        items: [mkItem("t1", "t1-1", "第1窗最早消息")],
        hasMoreBefore: false,
        previousThreadId: null,
      },
    });

    await selectThread("n-chain", "t3");
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t3-1", "t3-2"]);
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t2`);

    const beforeApply = vi.fn();
    await loadEarlierMessages(beforeApply);
    expect(beforeApply).toHaveBeenCalledTimes(1);
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t2-2", "t3-1", "t3-2"]);
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t2::t2-2`);

    await loadEarlierMessages(beforeApply);
    expect(beforeApply).toHaveBeenCalledTimes(2);
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t2-1", "t2-2", "t3-1", "t3-2"]);
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t1`);

    await loadEarlierMessages(beforeApply);
    expect(beforeApply).toHaveBeenCalledTimes(3);
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t1-1", "t2-1", "t2-2", "t3-1", "t3-2"]);
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();
    expect(getThreadDetail).toHaveBeenCalledTimes(4);
  });

  it("guards against previousThreadId cycles and loads the entire 15-window chain", async () => {
    installMockNode("n-cycle", {
      t3: {
        items: [mkItem("t3", "c-3", "current")],
        hasMoreBefore: false,
        previousThreadId: "t2",
      },
      t2: {
        items: [mkItem("t2", "c-2", "prev")],
        hasMoreBefore: false,
        // Cycle back to t3!
        previousThreadId: "t3",
      },
    });

    await selectThread("n-cycle", "t3");
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t2`);
    await loadEarlierMessages(() => {});
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["c-2", "c-3"]);
    // Cycle detected: stops cleanly instead of revisiting t3
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();

    // No fixed depth cap on 15-node chain
    const deepPages: Record<string, { items: TranscriptItem[]; hasMoreBefore: boolean; previousThreadId: string | null }> = {};
    for (let i = 15; i >= 1; i--) {
      deepPages[`d${i}`] = {
        items: [mkItem(`d${i}`, `item-${i}`, `msg-${i}`)],
        hasMoreBefore: false,
        previousThreadId: i > 1 ? `d${i - 1}` : null,
      };
    }
    installMockNode("n-deep", deepPages);
    await selectThread("n-deep", "d15");
    let hops = 0;
    while (useWorkbench.getState().oldestPageCursor && hops < 20) {
      await loadEarlierMessages(() => {});
      hops++;
    }
    expect(hops).toBe(14);
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();
    expect(useWorkbench.getState().items.map(i => i.itemId)).toEqual(Array.from({ length: 15 }, (_, i) => `item-${i + 1}`));
  });

  it("retains the loaded predecessor when switching away and revisiting the same bot thread", async () => {
    installMockNode("n-revisit", {
      t2: {
        items: [mkItem("t2", "t2-1", "第2窗")],
        hasMoreBefore: false,
        previousThreadId: "t1",
      },
      t1: {
        items: [mkItem("t1", "t1-1", "第1窗")],
        hasMoreBefore: false,
        previousThreadId: null,
      },
      other: {
        items: [mkItem("other", "o-1", "其它对话")],
        hasMoreBefore: false,
        previousThreadId: null,
      },
    });

    await selectThread("n-revisit", "t2");
    await loadEarlierMessages(() => {});
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t1-1", "t2-1"]);
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();

    // The cached prefix includes t1. Revisiting must restore both messages without fetching t1 again.
    await selectThread("n-revisit", "other");
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["o-1"]);

    await selectThread("n-revisit", "t2");
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t1-1", "t2-1"]);
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();
  });

  it("does not swallow predecessor cursor when initial predecessor fetch fails with transient error and user retries", async () => {
    const { getThreadDetail } = installMockNode("n-retry", {
      t2: {
        items: [mkItem("t2", "t2-1", "第2窗")],
        hasMoreBefore: false,
        previousThreadId: "t1",
      },
      t1: {
        items: [mkItem("t1", "t1-1", "第1窗")],
        hasMoreBefore: false,
        previousThreadId: null,
      },
    });

    await selectThread("n-retry", "t2");
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t1`);

    const baseImpl = getThreadDetail.getMockImplementation()!;
    let failOnce = true;
    getThreadDetail.mockImplementation(async (threadId, signal, page) => {
      if (threadId === "t1" && failOnce) {
        failOnce = false;
        throw new Error("transient network failure");
      }
      return baseImpl(threadId, signal, page);
    });

    await expect(loadEarlierMessages(() => {})).rejects.toThrow("transient network failure");
    // Cursor must remain intact and retry must load t1!
    expect(useWorkbench.getState().oldestPageCursor).toBe(`${PREV_THREAD_CURSOR_PREFIX}t1`);
    await loadEarlierMessages(() => {});
    expect(useWorkbench.getState().items.map((i) => i.itemId)).toEqual(["t1-1", "t2-1"]);
    expect(useWorkbench.getState().oldestPageCursor).toBeUndefined();
  });
});
