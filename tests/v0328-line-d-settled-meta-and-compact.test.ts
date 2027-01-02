import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { AcpEngine } from "../src/kernel/acpEngine";
import { handleIncomingRpcMessage, runInternalCompact } from "../src/kernel/agent/turnRunner";
import type { EngineHost, Session, TurnSettledMeta } from "../src/kernel/agent/types";
import type { Entry } from "../src/kernel/acpEntries";
import {
  BotCompactTracker,
  TRANSCRIPT_READ_CHUNK_BYTES,
  readAgyCheckpointEvents,
} from "../src/kernel/bots/realCompactTracker";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Minimal mock ACP peer script that:
 * - Responds to initialize & session/new
 * - On prompt containing "TURN_A": touches `a.ts` via structured tool_call, delays 120ms so Turn B can queue, emits "甲完成"
 * - On prompt containing "TURN_B": touches `b.ts` via structured tool_call, emits "乙完成"
 * - On prompt containing "NO_FILE": emits "无改文件完成"
 * - On prompt containing "FAIL_NOW": returns JSON-RPC error
 * - On prompt containing "HANG_CANCEL": waits until session/cancel
 */
function writeMockAcpPeer(dir: string): string {
  const scriptPath = path.join(dir, "mock-acp-peer.mjs");
  const script = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingCancel = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "mock", version: "1.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-mock-1" } });
    return;
  }
  if (msg.method === "session/cancel") {
    if (pendingCancel) {
      const fn = pendingCancel;
      pendingCancel = null;
      fn();
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.map((p) => p.text || "").join("\\n") || "";
    const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: u } });

    if (text.includes("FAIL_NOW")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "simulated upstream failure" } });
      return;
    }
    if (text.includes("HANG_CANCEL")) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在执行中" } });
      pendingCancel = () => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      };
      return;
    }
    if (text.includes("TURN_A")) {
      update({ sessionUpdate: "tool_call", toolCallId: "tc-a", title: "write_file", kind: "write", status: "completed", rawInput: { path: "a.ts" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "甲完成" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 120);
      return;
    }
    if (text.includes("TURN_B")) {
      update({ sessionUpdate: "tool_call", toolCallId: "tc-b", title: "write_file", kind: "write", status: "completed", rawInput: { path: "b.ts" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "乙完成" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "无改文件完成" } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

describe("v0.3.28 Line D: TurnSettledMeta immutable snapshot, zero-value compact & realCompactTracker", () => {
  it("1a. locks full immutable TurnSettledMeta for Turn A before queued Turn B starts (no task/createdBy/touchedFiles leakage)", async () => {
    const dir = makeTempDir("syn-line-d-meta-queue-");
    const workDir = path.join(dir, "repo");
    fs.mkdirSync(workDir, { recursive: true });
    const peerScript = writeMockAcpPeer(dir);
    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    const bus = new EventBus(() => {});
    const entry: Entry = {
      id: "mock",
      label: "mock",
      command: process.execPath,
      args: [peerScript],
      installed: true,
      models: [],
      capabilities: { mcp: false, cancel: true, loadSession: true, nativeCompact: true },
    } as unknown as Entry;
    const engine = new AcpEngine(db, store, bus, dir, [], () => entry, () => {});
    try {
      const project = db.createProject("m-1", "测试项目", workDir, false);
      const thread = db.createThread(project.projectId, "mock", "连续任务线程");

      const settledRecords: Array<{ outcome: string; meta?: TurnSettledMeta }> = [];
      engine.onTurnSettled((_t, outcome, meta) => {
        settledRecords.push({ outcome, meta });
      });

      const reqA = randomUUID();
      const reqB = randomUUID();
      const resA = engine.sendMessage(
        thread.threadId,
        { requestId: reqA, text: "TURN_A 任务甲", creationSource: "user", createdBy: "owner_direct" },
        true,
        undefined,
        { runId: "run-A" },
      );
      expect(resA.queued).toBe(false);

      // Immediately enqueue Turn B while Turn A is still running!
      const resB = engine.sendMessage(
        thread.threadId,
        { requestId: reqB, text: "TURN_B 任务乙", creationSource: "schedule", createdBy: "schedule:daily" },
        true,
        undefined,
        { runId: "run-B" },
      );
      expect(resB.queued).toBe(true);

      await vi.waitFor(() => expect(settledRecords).toHaveLength(2), { timeout: 10_000 });

      const recA = settledRecords.find((r) => r.meta?.runId === "run-A");
      const recB = settledRecords.find((r) => r.meta?.runId === "run-B");
      expect(recA).toBeDefined();
      expect(recB).toBeDefined();

      // Turn A MUST NOT inherit Turn B's userText, createdBy, summary, or b.ts!
      expect(recA!.outcome).toBe("ok");
      expect(recA!.meta).toMatchObject({
        runId: "run-A",
        requestId: reqA,
        userText: "TURN_A 任务甲",
        createdBy: "owner_direct",
        summary: "甲完成",
        touchedFiles: ["a.ts"],
        outcome: "ok",
      });
      expect(Date.parse(recA!.meta!.startedAt!)).toBeGreaterThan(0);
      expect(Date.parse(recA!.meta!.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(recA!.meta!.startedAt!));

      // Turn B MUST ONLY have Turn B's userText, createdBy, summary, and b.ts!
      expect(recB!.outcome).toBe("ok");
      expect(recB!.meta).toMatchObject({
        runId: "run-B",
        requestId: reqB,
        userText: "TURN_B 任务乙",
        createdBy: "schedule:daily",
        summary: "乙完成",
        touchedFiles: ["b.ts"],
        outcome: "ok",
      });

      // Follow-up Turn C touches NO files -> touchedFiles MUST be [] (NOT a.ts or b.ts)!
      const reqC = randomUUID();
      engine.sendMessage(
        thread.threadId,
        { requestId: reqC, text: "NO_FILE 任务丙", creationSource: "user", createdBy: "owner_followup" },
        true,
        undefined,
        { runId: "run-C" },
      );
      await vi.waitFor(() => expect(settledRecords).toHaveLength(3), { timeout: 10_000 });
      const recC = settledRecords.find((r) => r.meta?.runId === "run-C");
      expect(recC?.meta).toMatchObject({
        runId: "run-C",
        requestId: reqC,
        userText: "NO_FILE 任务丙",
        createdBy: "owner_followup",
        summary: "无改文件完成",
        touchedFiles: [],
        outcome: "ok",
      });
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });

  it("1b. preserves complete TurnSettledMeta on error and cancelled turns (including sync launch failure)", async () => {
    const dir = makeTempDir("syn-line-d-meta-err-cancel-");
    const workDir = path.join(dir, "repo");
    fs.mkdirSync(workDir, { recursive: true });
    const peerScript = writeMockAcpPeer(dir);
    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    const bus = new EventBus(() => {});
    const entry: Entry = {
      id: "mock",
      label: "mock",
      command: process.execPath,
      args: [peerScript],
      installed: true,
      models: [],
      capabilities: { mcp: false, cancel: true, loadSession: true, nativeCompact: true },
    } as unknown as Entry;
    const engine = new AcpEngine(db, store, bus, dir, [], () => entry, () => {});
    try {
      const project = db.createProject("m-1", "测试项目", workDir, false);
      const tErr = db.createThread(project.projectId, "mock", "失败线程");
      const tCancel = db.createThread(project.projectId, "mock", "取消线程");
      const settledRecords: Array<{ threadId: string; outcome: string; meta?: TurnSettledMeta }> = [];
      engine.onTurnSettled((t, outcome, meta) => {
        settledRecords.push({ threadId: t.threadId, outcome, meta });
      });

      // Error turn
      const reqErr = randomUUID();
      engine.sendMessage(
        tErr.threadId,
        { requestId: reqErr, text: "FAIL_NOW 触发错误", creationSource: "user", createdBy: "owner_err" },
        false,
        undefined,
        { runId: "run-err" },
      );
      await vi.waitFor(() => expect(settledRecords.some((r) => r.threadId === tErr.threadId)).toBe(true), { timeout: 10_000 });
      const errRec = settledRecords.find((r) => r.threadId === tErr.threadId)!;
      expect(errRec.outcome).toBe("error");
      expect(errRec.meta).toMatchObject({
        runId: "run-err",
        requestId: reqErr,
        userText: "FAIL_NOW 触发错误",
        createdBy: "owner_err",
        touchedFiles: [],
        outcome: "error",
      });
      expect(errRec.meta?.summary).toContain("simulated upstream failure");
      expect(errRec.meta?.startedAt).toBeTruthy();
      expect(errRec.meta?.finishedAt).toBeTruthy();

      // Cancelled turn
      const reqCancel = randomUUID();
      engine.sendMessage(
        tCancel.threadId,
        { requestId: reqCancel, text: "HANG_CANCEL 手动取消", creationSource: "user", createdBy: "owner_cancel" },
        false,
        undefined,
        { runId: "run-cancel" },
      );
      await vi.waitFor(() => expect(engine.items(tCancel.threadId).some((i) => i.type === "assistant" && i.text.includes("正在执行中"))).toBe(true), {
        timeout: 10_000,
      });
      await engine.cancel(tCancel.threadId);
      await vi.waitFor(() => expect(settledRecords.some((r) => r.threadId === tCancel.threadId)).toBe(true), { timeout: 10_000 });
      const cancelRec = settledRecords.find((r) => r.threadId === tCancel.threadId)!;
      expect(cancelRec.outcome).toBe("cancelled");
      expect(cancelRec.meta).toMatchObject({
        runId: "run-cancel",
        requestId: reqCancel,
        userText: "HANG_CANCEL 手动取消",
        createdBy: "owner_cancel",
        touchedFiles: [],
        outcome: "cancelled",
      });
      expect(cancelRec.meta?.startedAt).toBeTruthy();
      expect(cancelRec.meta?.finishedAt).toBeTruthy();
    } finally {
      await engine.dispose();
      db.sql.close();
    }
  });

  it("2a. runInternalCompact treats used=0 and null as missing measurement (never ok=true without explicit compacted flag)", async () => {
    const updates: Array<{ usageUsed?: number | null; usageSize?: number | null }> = [];
    const makeMockHost = (
      beforeUsed: number,
      onLaunch: (internal: { used?: number | null; size?: number | null; stopReason?: string; compacted?: boolean }) => void,
    ) =>
      ({
        db: {
          thread: () => ({ threadId: "t-compact", entryId: "codex", modelId: "m-1", usageUsed: beforeUsed, usageSize: 100 }),
        },
        store: { read: () => [] },
        lookup: () => ({ id: "codex", models: [] }),
        update: (_id: string, patch: { usageUsed?: number | null; usageSize?: number | null }) => {
          updates.push(patch);
          return { threadId: "t-compact", ...patch };
        },
        bus: { emit: () => {} },
        meta: { runtime: () => ({}) },
        sessions: new Map(),
        launch: async (_t: unknown, _e: unknown, _text: unknown, _f: unknown, _o: unknown, internal: Record<string, unknown>) => {
          onLaunch(internal as { used?: number | null; size?: number | null; stopReason?: string; compacted?: boolean });
        },
      }) as unknown as EngineHost;

    // 1. afterUsed === 0 with end_turn and NO compacted=true -> MUST NOT fake success!
    updates.length = 0;
    const zeroRes = await runInternalCompact(
      makeMockHost(46, (internal) => {
        internal.stopReason = "end_turn";
        internal.used = 0;
        internal.size = 100;
      }),
      "t-compact",
    );
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.turnCompleted).toBe(true);
    expect(zeroRes.afterUsed).toBeUndefined();
    expect(zeroRes.suggestion).toBe("handoff");
    // Must not overwrite invalidated null usage with bogus 0
    expect(updates.some((u) => u.usageUsed === 0)).toBe(false);

    // 2. used === null with end_turn and NO compacted=true -> ok=false
    const nullRes = await runInternalCompact(
      makeMockHost(46, (internal) => {
        internal.stopReason = "end_turn";
        internal.used = null;
        internal.size = 100;
      }),
      "t-compact",
    );
    expect(nullRes.ok).toBe(false);
    expect(nullRes.afterUsed).toBeUndefined();

    // 3. Explicit compacted=true with used=0 -> ok=true (explicit confirmation), afterUsed still undefined (missing)
    const explicitZeroRes = await runInternalCompact(
      makeMockHost(46, (internal) => {
        internal.stopReason = "end_turn";
        internal.compacted = true;
        internal.used = 0;
        internal.size = 100;
      }),
      "t-compact",
    );
    expect(explicitZeroRes.ok).toBe(true);
    expect(explicitZeroRes.afterUsed).toBeUndefined();

    // 4. Genuine positive drop 46 -> 6 -> ok=true, afterUsed=6
    const realDropRes = await runInternalCompact(
      makeMockHost(46, (internal) => {
        internal.stopReason = "end_turn";
        internal.used = 6;
        internal.size = 100;
      }),
      "t-compact",
    );
    expect(realDropRes.ok).toBe(true);
    expect(realDropRes.afterUsed).toBe(6);

    // 5. handleIncomingRpcMessage maps usage_update(used=0) to null on internal turn and does not record 0
    updates.length = 0;
    const host = makeMockHost(46, () => {});
    const internalState: { timeoutMs: number; text: string; used?: number | null; size?: number | null } = { timeoutMs: 1000, text: "" };
    const session = {
      sid: "sid-1",
      closing: false,
      lastActiveAt: Date.now(),
      model: "m-1",
      turn: { internal: internalState, callIds: new Set<string>() },
    } as unknown as Session;
    handleIncomingRpcMessage(host, "t-compact", session, {
      method: "session/update",
      params: { sessionId: "sid-1", update: { sessionUpdate: "usage_update", used: 0, size: 100 } },
    });
    expect(internalState.used).toBeNull();
    expect(updates).toHaveLength(0);
  });

  it("2b. BotCompactTracker removes cross-turn deduction (beta->gamma->delta counts 1->2->3) while preserving same-turn dedup and zero/cross-turn exclusions", () => {
    const dir = makeTempDir("syn-line-d-tracker-no-deduct-");
    const tracker = new BotCompactTracker(dir);
    const bot = { botId: "b-codex", compactTriggerRatio: 0.4 };
    const threadWithRunId = { threadId: "t-1", botId: "b-codex", entryId: "codex", acpSessionId: "s-1", modelId: "m-1" };

    // Scenario A (with turnRunId): beta explicit compact without afterUsed -> 1; gamma 46%->6% -> 2; delta 46%->6% -> 3!
    expect(tracker.observeUsageSample({ thread: threadWithRunId, bot, used: 46_000, size: 100_000, turnRunId: "turn-beta" })).toBe(0);
    expect(
      tracker.recordExplicitCompact({ thread: threadWithRunId, bot, afterUsed: null, usageSize: null, turnRunId: "turn-beta" }),
    ).toBe(1);
    expect(tracker.observeUsageSample({ thread: threadWithRunId, bot, used: 46_000, size: 100_000, turnRunId: "turn-gamma" })).toBe(1);
    expect(tracker.observeUsageSample({ thread: threadWithRunId, bot, used: 6_000, size: 100_000, turnRunId: "turn-gamma" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadWithRunId, bot, used: 46_000, size: 100_000, turnRunId: "turn-delta" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadWithRunId, bot, used: 6_000, size: 100_000, turnRunId: "turn-delta" })).toBe(3);

    // Scenario B (without turnRunId on recordExplicitCompact, like legacy caller): STILL 1 -> 2 -> 3!
    const threadNoRunId = { threadId: "t-2", botId: "b-codex", entryId: "codex", acpSessionId: "s-2", modelId: "m-1" };
    expect(tracker.recordExplicitCompact({ thread: threadNoRunId, bot, afterUsed: 0, usageSize: 100_000 })).toBe(1);
    expect(tracker.observeUsageSample({ thread: threadNoRunId, bot, used: 46_000, size: 100_000, turnRunId: "turn-gamma" })).toBe(1);
    expect(tracker.observeUsageSample({ thread: threadNoRunId, bot, used: 6_000, size: 100_000, turnRunId: "turn-gamma" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadNoRunId, bot, used: 46_000, size: 100_000, turnRunId: "turn-delta" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadNoRunId, bot, used: 6_000, size: 100_000, turnRunId: "turn-delta" })).toBe(3);

    // Scenario C: Same-turn dedup in BOTH orders when turnRunId matches
    const threadSameTurn = { threadId: "t-3", botId: "b-codex", entryId: "codex", acpSessionId: "s-3", modelId: "m-1" };
    expect(tracker.observeUsageSample({ thread: threadSameTurn, bot, used: 50_000, size: 100_000, turnRunId: "r-order1" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: threadSameTurn, bot, used: 8_000, size: 100_000, turnRunId: "r-order1" })).toBe(1);
    expect(tracker.recordExplicitCompact({ thread: threadSameTurn, bot, afterUsed: 8_000, usageSize: 100_000, turnRunId: "r-order1" })).toBe(1);

    expect(tracker.recordExplicitCompact({ thread: threadSameTurn, bot, afterUsed: null, usageSize: null, turnRunId: "r-order2" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadSameTurn, bot, used: 46_000, size: 100_000, turnRunId: "r-order2" })).toBe(2);
    expect(tracker.observeUsageSample({ thread: threadSameTurn, bot, used: 6_000, size: 100_000, turnRunId: "r-order2" })).toBe(2);

    // Scenario D: Zero reading & cross-turn exclusions still hold (46%->0->6% and 46% turnA -> 6% turnB)
    const threadExcl = { threadId: "t-4", botId: "b-codex", entryId: "codex", acpSessionId: "s-4", modelId: "m-1" };
    expect(tracker.observeUsageSample({ thread: threadExcl, bot, used: 46_000, size: 100_000, turnRunId: "r-zero" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: threadExcl, bot, used: 0, size: 100_000, turnRunId: "r-zero" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: threadExcl, bot, used: 6_000, size: 100_000, turnRunId: "r-zero" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: threadExcl, bot, used: 46_000, size: 100_000, turnRunId: "r-cross-a" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: threadExcl, bot, used: 6_000, size: 100_000, turnRunId: "r-cross-b" })).toBe(0);

    // Scenario E: Legacy persisted file with stale pendingExplicitToReconcile on non-AGY is cleared on load/update
    const legacyDir = makeTempDir("syn-line-d-legacy-state-");
    fs.writeFileSync(
      path.join(legacyDir, "compact-tracking.json"),
      JSON.stringify({
        version: 1,
        threads: {
          "t-legacy": {
            threadId: "t-legacy",
            botId: "b-codex",
            entryId: "codex",
            acpSessionId: "s-legacy",
            seenCheckpointKeys: [],
            explicitCompactCount: 1,
            pendingExplicitToReconcile: 2,
            inferredDropCount: 0,
            lastPeakRatio: 0,
            lastMeasuredRatio: null,
            lastMeasuredUsed: null,
            lastMeasuredSize: null,
            lastModelId: "m-1",
            lastAccountKey: null,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
      "utf8",
    );
    const legacyTracker = new BotCompactTracker(legacyDir);
    const legacyThread = { threadId: "t-legacy", botId: "b-codex", entryId: "codex", acpSessionId: "s-legacy", modelId: "m-1" };
    expect(legacyTracker.observeUsageSample({ thread: legacyThread, bot, used: 46_000, size: 100_000, turnRunId: "r-next" })).toBe(1);
    expect(legacyTracker.observeUsageSample({ thread: legacyThread, bot, used: 6_000, size: 100_000, turnRunId: "r-next" })).toBe(2);
    tracker.flush();
    legacyTracker.flush();
  });

  it("3a. reads large AGY transcripts in 64 KiB fixed chunks with UTF-8 boundary safety and preserves incomplete trailing lines", () => {
    const dir = makeTempDir("syn-line-d-chunked-log-");
    const brainRoot = path.join(dir, "brain");
    const sid = "sess-chunked-utf8";
    const logDir = path.join(brainRoot, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, "transcript_full.jsonl");

    // Pad with filler lines so that the first CHECKPOINT line (with multi-byte UTF-8) crosses the 64 KiB boundary!
    const fillerLine = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "x".repeat(900) }) + "\n";
    let prefix = "";
    while (Buffer.byteLength(prefix, "utf8") < TRANSCRIPT_READ_CHUNK_BYTES - 40) {
      prefix += fillerLine;
    }
    // Adjust exact byte offset so multi-byte Chinese characters straddle byte 65536
    const targetLead = TRANSCRIPT_READ_CHUNK_BYTES - 25;
    if (Buffer.byteLength(prefix, "utf8") > targetLead) {
      const padLen = Math.max(1, targetLead - Buffer.byteLength(prefix, "utf8") + fillerLine.length);
      prefix = prefix.slice(0, -fillerLine.length) + JSON.stringify({ type: "NOTE", pad: "a".repeat(padLen) }) + "\n";
    }
    const boundaryCheckpoint =
      JSON.stringify({
        step_index: 42,
        type: "CHECKPOINT",
        status: "DONE",
        note: "中文跨块边界验证压缩检查点",
        created_at: "2027-01-02T01:00:00Z",
      }) + "\n";
    const secondChunkFiller = fillerLine.repeat(80); // push total well past 128 KiB
    const partialTrailingLine = '{"step_index":99,"type":"CHECKPOINT","status":';

    fs.writeFileSync(logFile, prefix + boundaryCheckpoint + secondChunkFiller + partialTrailingLine, "utf8");
    const fullSizeStep1 = fs.statSync(logFile).size;
    expect(fullSizeStep1).toBeGreaterThan(TRANSCRIPT_READ_CHUNK_BYTES * 2);

    const cursors: Record<string, { offset: number; size: number }> = {};
    const events1 = readAgyCheckpointEvents(sid, { agyBrainRoots: [brainRoot], cursors });
    expect(events1).toHaveLength(1);
    expect(events1[0]).toMatchObject({ acpSessionId: sid, stepIndex: 42, key: `${sid}:42` });

    // Cursor MUST stop right before the incomplete trailing half-line!
    const realLogFile = fs.realpathSync(logFile);
    expect(cursors[realLogFile]?.offset).toBe(fullSizeStep1 - Buffer.byteLength(partialTrailingLine, "utf8"));

    // Now complete the trailing half-line with newline
    fs.appendFileSync(logFile, '"DONE","created_at":"2027-01-02T02:00:00Z"}\n', "utf8");
    const events2 = readAgyCheckpointEvents(sid, { agyBrainRoots: [brainRoot], cursors });
    expect(events2).toHaveLength(1);
    expect(events2[0]).toMatchObject({ acpSessionId: sid, stepIndex: 99, key: `${sid}:99` });
    expect(cursors[realLogFile]?.offset).toBe(fs.statSync(logFile).size);

    // No new bytes -> returns empty without error
    expect(readAgyCheckpointEvents(sid, { agyBrainRoots: [brainRoot], cursors })).toEqual([]);
  });

  it("3b. coalesces rapid BotCompactTracker disk writes and flushes immediately on flush() and clearThread()", async () => {
    const dir = makeTempDir("syn-line-d-coalesce-");
    const renameSpy = vi.spyOn(fs, "renameSync");
    const tracker = new BotCompactTracker(dir, { saveDebounceMs: 60 });
    const bot = { botId: "b-coalesce", compactTriggerRatio: 0.4 };
    const thread = { threadId: "t-c1", botId: "b-coalesce", entryId: "codex", acpSessionId: "s-c1", modelId: "m-1" };

    // 10 rapid samples -> zero immediate disk renames
    for (let i = 1; i <= 10; i++) {
      tracker.observeUsageSample({ thread, bot, used: 10_000 + i * 1_000, size: 100_000, turnRunId: "r-burst" });
    }
    expect(renameSpy).toHaveBeenCalledTimes(0);

    // Explicit flush() persists immediately in ONE atomic write
    tracker.flush();
    expect(renameSpy).toHaveBeenCalledTimes(1);

    // Fresh tracker reads persisted state accurately
    const reloaded = new BotCompactTracker(dir, { saveDebounceMs: 60 });
    expect(reloaded.getThreadState("t-c1")?.lastMeasuredUsed).toBe(20_000);

    // Second burst coalesces into a single delayed write after debounce
    for (let i = 1; i <= 5; i++) {
      tracker.observeUsageSample({ thread, bot, used: 25_000 + i * 1_000, size: 100_000, turnRunId: "r-burst" });
    }
    expect(renameSpy).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 110));
    expect(renameSpy).toHaveBeenCalledTimes(2);
    expect(new BotCompactTracker(dir).getThreadState("t-c1")?.lastMeasuredUsed).toBe(30_000);

    // clearThread() immediately flushes removal to disk (rollover safety)
    tracker.clearThread("t-c1");
    expect(renameSpy).toHaveBeenCalledTimes(3);
    expect(new BotCompactTracker(dir).getThreadState("t-c1")).toBeUndefined();
  });
});
