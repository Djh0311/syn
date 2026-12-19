import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { capabilityTools as cliCapabilityTools } from "../src/cli/cliCatalog";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";
import { isAsyncContinuationTurn, maybeStartAsyncContinuation } from "../src/kernel/agent/asyncContinuation";
import { appendAssistantText } from "../src/kernel/agent/replayProjector";
import { mutateQueue, steerMessage } from "../src/kernel/agent/turnRunner";
import { ACTIVE_STREAM_WINDOW_MS, type EngineHost, type Session, type Turn } from "../src/kernel/agent/types";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { BotManager } from "../src/kernel/botManager";
import { capabilityTools } from "../src/kernel/capabilityCatalog";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";

function makeTempDir(prefix = "syn-v035-race-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("v0.3.5-S1: 4s streamingOutput window, steer race fixes, BotManager healing & MCP delivery", () => {
  it("tracks 4s ACTIVE_STREAM_WINDOW_MS, ignores unclosed <think>, resets on tool_call/4s idle, and projects backgroundWaiting", async () => {
    vi.useFakeTimers();
    const root = makeTempDir();
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(root);
    const emitted: Array<{ type: string; thread?: { streamingOutput?: boolean; backgroundWaiting?: boolean } }> = [];
    const bus = new EventBus((f) => emitted.push(f.event as never));
    const entry: Entry = {
      id: "agy",
      label: "AGY",
      command: "agy",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const engine = new AcpEngine(db, store, bus, root, [], () => entry, () => {});
    onTestFinished(() => engine.dispose());

    const project = db.createProject("m1", "P1", root);
    const thread = db.createThread(project.projectId, "agy", "T1", "gemini-4-carbon");
    db.update(thread.threadId, { status: "running" });

    const turn: Turn = {
      runId: "r1",
      turnId: "t1",
      callIds: new Set(),
      prompt: "hi",
      entryId: "agy",
      start: Date.now(),
      assistant: { type: "assistant", threadId: thread.threadId, itemId: "a1", createdAt: new Date().toISOString(), text: "" },
      assistantBlocks: [],
      hasAssistantImage: false,
      imageBudget: { remainingBytes: 1024, remainingCount: 1 },
      thought: { type: "thought", threadId: thread.threadId, itemId: "th1", createdAt: new Date().toISOString(), text: "" },
      tools: new Map(),
    };
    const session: Session = {
      rpc: { send() {}, call: async () => ({}), init: async () => ({}), close: async () => {} },
      cwd: root,
      closing: false,
      lastActiveAt: Date.now(),
      restorable: false,
      turn,
    };
    (engine as unknown as { sessions: Map<string, Session> }).sessions.set(thread.threadId, session);
    const host = (engine as unknown as { host: EngineHost }).host;

    // 1. Unclosed <think> keeps streamingOutput false
    appendAssistantText(host, turn, "<think>internal reasoning", true);
    expect(engine.meta.thread(db.thread(thread.threadId)).streamingOutput).toBe(false);

    // 2. Visible output outside </think> flips streamingOutput -> true and emits 1 thread-updated
    emitted.length = 0;
    appendAssistantText(host, turn, "</think>Hello user!", true);
    expect(engine.meta.thread(db.thread(thread.threadId)).streamingOutput).toBe(true);
    expect(emitted.some((e) => e.type === "thread-updated" && e.thread?.streamingOutput === true)).toBe(true);

    // 3. Subsequent chunk inside 4s window emits 0 extra thread-updated
    emitted.length = 0;
    vi.advanceTimersByTime(2000);
    appendAssistantText(host, turn, " more text", true);
    expect(emitted.filter((e) => e.type === "thread-updated")).toHaveLength(0);
    expect(engine.meta.thread(db.thread(thread.threadId)).streamingOutput).toBe(true);

    // 4. Add an in_progress Run schedule tool and advance past 4s idle window -> auto resets streamingOutput=false, backgroundWaiting=true
    turn.tools.set("sched-1", {
      type: "tool_call",
      threadId: thread.threadId,
      itemId: "tool-1",
      toolCallId: "sched-1",
      title: "Run schedule",
      status: "in_progress",
      createdAt: new Date().toISOString(),
    });
    vi.advanceTimersByTime(ACTIVE_STREAM_WINDOW_MS + 50);
    const afterIdle = engine.meta.thread(db.thread(thread.threadId));
    expect(afterIdle.streamingOutput).toBe(false);
    expect(afterIdle.backgroundWaiting).toBe(true);
    expect(emitted.some((e) => e.type === "thread-updated" && e.thread?.streamingOutput === false)).toBe(true);
  });

  it("prevents steerMessage from wiping queue or locking s.closing when session/cancel rejects, and protects mutateQueue transactions", async () => {
    const root = makeTempDir();
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(root);
    const bus = new EventBus(() => {});
    const entry: Entry = {
      id: "mock",
      label: "Mock",
      command: "mock",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const engine = new AcpEngine(db, store, bus, root, [], () => entry, () => {});
    onTestFinished(() => engine.dispose());
    const host = (engine as unknown as { host: EngineHost }).host;

    const project = db.createProject("m1", "P1", root);
    const thread = db.createThread(project.projectId, "mock", "T-race");
    db.update(thread.threadId, { status: "running" });

    // Queue a message first
    const req1Id = randomUUID();
    host.queues.set(thread.threadId, [
      {
        runId: "r-q1",
        req: { requestId: req1Id, text: "queued msg", workflowIds: [], attachments: [] },
      },
    ]);
    db.sql.prepare("INSERT INTO idempotency_requests VALUES(?,?,?,?,?)").run(
      thread.threadId,
      req1Id,
      "r-q1",
      JSON.stringify({ thread: db.thread(thread.threadId), runId: "r-q1", queued: true }),
      new Date().toISOString(),
    );

    // Mock active session where cancel throws / fails mid-steer
    const session: Session = {
      rpc: {
        send() {
          throw new Error("rpc write failed");
        },
        call: async () => ({}),
        init: async () => ({}),
        close: async () => {},
      },
      cwd: root,
      sid: "sid-1",
      closing: false,
      userTask: true,
      lastActiveAt: Date.now(),
      restorable: false,
      task: Promise.resolve(),
      turn: {
        runId: "r-cur",
        turnId: "t-cur",
        callIds: new Set(),
        prompt: "p",
        entryId: "mock",
        start: Date.now(),
        assistant: { type: "assistant", threadId: thread.threadId, itemId: "a1", createdAt: new Date().toISOString(), text: "" },
        assistantBlocks: [],
        hasAssistantImage: false,
        imageBudget: { remainingBytes: 1024, remainingCount: 1 },
        thought: { type: "thought", threadId: thread.threadId, itemId: "th1", createdAt: new Date().toISOString(), text: "" },
        tools: new Map(),
      },
    };
    (engine as unknown as { sessions: Map<string, Session> }).sessions.set(thread.threadId, session);

    // mutateQueue({ op: "steer" }) fails -> queued item & idempotency receipt MUST remain intact!
    await expect(mutateQueue(host, thread.threadId, { op: "steer", requestId: req1Id })).rejects.toThrow("rpc write failed");
    expect(host.queues.get(thread.threadId)).toHaveLength(1);
    expect(
      db.sql.prepare("SELECT 1 FROM idempotency_requests WHERE thread_id=? AND request_id=?").get(thread.threadId, req1Id),
    ).toBeTruthy();
    expect(session.steering).toBe(false);
    expect(session.closing).toBe(false);

    // Async continuation: does not block sendMessage via engine.busy(id), while steerMessage cancels continuation cleanly
    session.task = undefined;
    session.userTask = false;
    session.turn = undefined;
    const sentFrames: unknown[] = [];
    session.rpc.send = (frame) => sentFrames.push(frame);
    const asyncTurn = maybeStartAsyncContinuation(host, thread.threadId, session, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "async tail" },
    });
    expect(asyncTurn).toBeDefined();
    expect(isAsyncContinuationTurn(session.turn)).toBe(true);
    expect(engine.busy(thread.threadId)).toBe(false);

    // Stub launch so steerMessage completes cleanly without spawning a real process
    host.launch = async () => {};
    const steered = await steerMessage(host, thread.threadId, {
      requestId: randomUUID(),
      text: "follow up",
      workflowIds: [],
      attachments: [],
    });
    expect(steered.queued).toBe(false);
    expect(sentFrames.some((f) => (f as { method?: string }).method === "session/cancel")).toBe(true);
  });

  it("BotManager auto-archives superseded error threads on init/resetSession/deliver, filters inboxReadModel, and aborts rollover on new user activity", async () => {
    const root = makeTempDir();
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(root);
    const bus = new EventBus(() => {});

    const botProject = db.createProject("m1", "Bots", root, true);
    const bot = db.createBot({
      name: "Companion",
      mode: "persistent",
      entryId: "mock",
      modelId: "dynamic",
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.5,
      fallbackRolloverRatio: 0.55,
      recipeFile: "companion.md",
      nativeCompactCount: 0,
      status: "idle",
      allowedCommands: [],
    });

    // Old orphan error thread & active thread
    const orphanErr = db.createThread(botProject.projectId, "mock", "Orphan Err", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.update(orphanErr.threadId, { status: "error", errorMessage: "old crash" });

    const currentThread = db.createThread(botProject.projectId, "mock", "Current", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.updateBot(bot.botId, { activeThreadId: currentThread.threadId });

    let busySet = new Set<string>();
    const manager = new BotManager(db, bus, store, root, {
      machineId: "m1",
      getEntry: () => ({
        id: "mock",
        label: "Mock",
        command: "mock",
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [],
      }),
      pickDefaultEntry: () => ({ entryId: "mock", modelId: "dynamic" }),
      isThreadBusy: (id) => busySet.has(id),
      startThreadTurn: async () => ({ runId: "r1" }),
      enqueueThreadTurn: async () => ({ runId: "r2" }),
      archiveThread: async (id) => {
        db.update(id, { archived: true });
      },
      runNativeCompact: async () => ({ ok: false }),
      summarizeHandoff: async (id) => {
        // Simulate user sending a new message while LLM summarizes for 10s
        store.append({
          type: "user",
          threadId: id,
          itemId: randomUUID(),
          createdAt: new Date().toISOString(),
          text: "new user message mid-rollover",
        });
        return "summary";
      },
    });

    // Startup self-heal archives orphan error thread
    manager.initDefaults(false);
    expect(db.thread(orphanErr.threadId).archived).toBe(true);
    expect(db.thread(currentThread.threadId).archived).toBe(false);

    // inboxReadModel double-checks and hides superseded bot error threads even if unarchived
    const secondOrphan = db.createThread(botProject.projectId, "mock", "Second Orphan", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.update(secondOrphan.threadId, { status: "load_error", loadErrorMessage: "stale error" });
    const inbox = await buildInboxReadModel({
      dir: root,
      machine: { machineId: "m1", displayName: "M1", hostname: "h1", osKind: "linux" },
      db,
      bots: manager,
      engine: { pending: () => [] },
    } as never);
    expect(inbox.items.some((i) => i.id.includes(secondOrphan.threadId))).toBe(false);

    // resetSession archives old activeThreadId
    await manager.resetSession(bot.botId);
    expect(db.thread(currentThread.threadId).archived).toBe(true);

    // Rollover race guard: user activity during summarizeHandoff aborts rollover without archiving thread!
    const active = db.createThread(botProject.projectId, "mock", "Active", "dynamic", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    db.update(active.threadId, { usageUsed: 150_000, usageSize: 200_000 });
    db.updateBot(bot.botId, { activeThreadId: active.threadId });
    await manager.onThreadSettled(db.thread(active.threadId), "ok");
    expect(db.thread(active.threadId).archived).toBe(false);
    expect(manager.get(bot.botId).activeThreadId).toBe(active.threadId);
  });

  it("Syn MCP send_message supports delivery (auto/queue/steer) and stays aligned with cliCatalog", async () => {
    const cap = capabilityTools.get("send_message");
    const cli = cliCapabilityTools.get("send_message");
    expect(cap).toBeDefined();
    expect(cli).toBeDefined();
    expect(cap!.description).toContain("插话");
    expect(cap!.schema.safeParse({ threadId: "t1", text: "hi", delivery: "steer" }).success).toBe(true);
    expect(cli!.schema.safeParse({ threadId: "t1", text: "hi", delivery: "queue" }).success).toBe(true);

    const calls: string[] = [];
    let streamingOutput = false;
    const mockClient = {
      snapshot: async () => ({
        threads: [{ threadId: "t1", status: "running", streamingOutput }],
      }),
      sendMessage: async () => {
        calls.push("send");
        return { ok: true };
      },
      queueMessage: async () => {
        calls.push("queue");
        return { ok: true };
      },
      steerMessage: async () => {
        calls.push("steer");
        return { ok: true };
      },
    };
    await cap!.run({ client: mockClient as never, listNodes: async () => [], source: "mcp" }, { threadId: "t1", text: "a", delivery: "auto" });
    streamingOutput = true;
    await cap!.run({ client: mockClient as never, listNodes: async () => [], source: "mcp" }, { threadId: "t1", text: "b", delivery: "auto" });
    await cap!.run({ client: mockClient as never, listNodes: async () => [], source: "mcp" }, { threadId: "t1", text: "c", delivery: "steer" });
    expect(calls).toEqual(["steer", "queue", "steer"]);
  });

  it("runTurnPrompt preserves completed status when end_turn arrives before steering cancels RPC", async () => {
    const root = makeTempDir();
    const acpScript = path.join(root, "race-acp.mjs");
    fs.writeFileSync(
      acpScript,
      `
import fs from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({ id, result: { sessionId: "sid-race" } });
  if (method === "session/prompt") {
    const text = params.prompt?.[0]?.text ?? "";
    send({ method: "session/update", params: { sessionId: "sid-race", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text } } } });
    if (text === "first") {
      fs.writeFileSync(${JSON.stringify(path.join(root, "prompt-started"))}, "1");
      setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 60);
      return;
    }
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (method === "session/cancel") {
    // Delay cancel error/ack so end_turn wins the race while session.steering is true
    if (id !== undefined) setTimeout(() => send({ id, error: { code: -32000, message: "late cancel" } }), 80);
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
`,
    );
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(root);
    const bus = new EventBus(() => {});
    const entry: Entry = {
      id: "mock",
      label: "Mock",
      command: process.execPath,
      args: [acpScript],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const engine = new AcpEngine(db, store, bus, root, [], () => entry, () => {});
    onTestFinished(() => engine.dispose());
    const project = db.createProject("m1", "P", root);
    const thread = db.createThread(project.projectId, "mock", "Race EndTurn", "dynamic");

    engine.sendMessage(thread.threadId, { requestId: randomUUID(), text: "first", workflowIds: [], attachments: [] });
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(root, "prompt-started"))).toBe(true);
    });
    const steerPromise = engine.steerMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "follow-up",
      workflowIds: [],
      attachments: [],
    });
    await expect(steerPromise).resolves.toMatchObject({ queued: false });
    await vi.waitFor(() => {
      expect(engine.busy(thread.threadId)).toBe(false);
    });
    const assistants = store.read(thread.threadId).filter((i) => i.type === "assistant");
    expect(assistants.length).toBeGreaterThanOrEqual(2);
    expect(assistants[0].text).toContain("reply:first");
    expect(assistants[0].status).toBe("completed");
    expect(db.thread(thread.threadId).status).toBe("idle");
  });
});
