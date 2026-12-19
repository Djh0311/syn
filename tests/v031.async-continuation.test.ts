import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";
import { setAsyncContinuationTimingForTest } from "../src/kernel/agent/asyncContinuation";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import type { TranscriptItem, WsServerMessage } from "../src/shared/protocol";
import { candidateAgyPatchedFile, patchNativePython } from "../scripts/switch-lenny-native-patches.mjs";
import { sanitizedAgyUpstreamFiles } from "./fixtures/v025/agyLauncherFixtures";

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockAgentScript(dir: string, filename = "agy-acp", body?: string) {
  const scriptPath = path.join(dir, filename);
  const code =
    body ??
    String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const outDir = path.dirname(process.argv[1]);
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, upd) => send({ method: "session/update", params: { sessionId, update: upd } });
const sid = "sid-async-test";

fs.writeFileSync(
  path.join(outDir, "spawn-env.json"),
  JSON.stringify({
    SYN_ACP_NO_HOLD_END_TURN: process.env.SYN_ACP_NO_HOLD_END_TURN ?? null,
    argv0: path.basename(process.argv[1]),
  }),
);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (method === "session/new") {
    return send({ id, result: { sessionId: sid } });
  }
  if (method === "session/prompt") {
    const promptText = params?.prompt?.[0]?.text ?? "";
    fs.appendFileSync(path.join(outDir, "prompts.log"), promptText + "\n");
    if (promptText.includes("bg-daemon-turn")) {
      // Simulate a background command that stays open (never emits completed) while final reply + end_turn arrive.
      update(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "bg-daemon-1",
        kind: "execute",
        title: "Start background daemon",
        status: "in_progress",
      });
      update(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Background daemon started." },
      });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (promptText.includes("second-user-prompt")) {
      setTimeout(() => {
        update(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Handled second prompt cleanly." },
        });
        send({ id, result: { stopReason: "end_turn" } });
      }, 90);
      return;
    }
    update(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Initial reply complete." },
    });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (id !== undefined) send({ id, result: {} });
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

function createHarness(entries: Entry[]) {
  const root = makeTempDir("syn-v031-async-");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const db = new IndexDb(dataDir);
  const store = new TranscriptStore(dataDir);
  const events: WsServerMessage[] = [];
  const bus = new EventBus((ev) => events.push(ev));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const engine = new AcpEngine(
    db,
    store,
    bus,
    dataDir,
    [],
    (id) => {
      const e = byId.get(id);
      if (!e) throw new Error(`Unknown entry: ${id}`);
      return e;
    },
    () => {},
  );
  onTestFinished(async () => {
    await engine.dispose();
    db.sql.close();
  });
  const project = db.createProject("m1", "proj", cwd);
  return { root, dataDir, cwd, db, store, bus, events, engine, project };
}

afterEach(() => {
  setAsyncContinuationTimingForTest(undefined);
  vi.unstubAllEnvs();
});

describe("v0.3.1 W-5 idle async continuation and SYN_ACP_NO_HOLD_END_TURN", () => {
  it("Scenario A: injects SYN_ACP_NO_HOLD_END_TURN=1 for agy/agy-acp and settles immediately on end_turn despite unclosed background tool_call", async () => {
    const prevNoHold = process.env.SYN_ACP_NO_HOLD_END_TURN;
    delete process.env.SYN_ACP_NO_HOLD_END_TURN;
    try {
    const binDir = makeTempDir("syn-v031-bin-");
    const agyScript = createMockAgentScript(binDir, "agy-acp");
    const nonAgyDir = makeTempDir("syn-v031-mock-");
    const mockScript = createMockAgentScript(nonAgyDir, "mock-agent.cjs");

    const agyEntry: Entry = {
      id: "agy",
      label: "AGY",
      installed: true,
      command: agyScript,
      args: [],
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
    const mockEntry: Entry = {
      id: "mock",
      label: "Mock",
      installed: true,
      command: process.execPath,
      args: [mockScript],
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };

    const h = createHarness([agyEntry, mockEntry]);
    const agyThread = h.db.createThread(h.project.projectId, "agy", "AGY bg test");
    const mockThread = h.db.createThread(h.project.projectId, "mock", "Mock env test");

    h.engine.sendMessage(agyThread.threadId, {
      requestId: randomUUID(),
      text: "bg-daemon-turn",
      creationSource: "user",
    });

    await expect.poll(() => h.db.thread(agyThread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");

    const agyEnv = JSON.parse(fs.readFileSync(path.join(binDir, "spawn-env.json"), "utf8"));
    expect(agyEnv.SYN_ACP_NO_HOLD_END_TURN).toBe("1");

    // Verify JSONL persisted both the open background tool_call and completed assistant reply immediately.
    const rawItems = h.store.read(agyThread.threadId);
    expect(rawItems).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        toolCallId: "bg-daemon-1",
        status: "in_progress",
      }),
    );
    expect(rawItems).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        text: "Background daemon started.",
        status: "completed",
      }),
    );
    expect(h.db.thread(agyThread.threadId).status).toBe("idle");

    // Non-AGY entry must NOT receive SYN_ACP_NO_HOLD_END_TURN.
    h.engine.sendMessage(mockThread.threadId, {
      requestId: randomUUID(),
      text: "hello",
      creationSource: "user",
    });
    await expect.poll(() => h.db.thread(mockThread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");
    const mockEnv = JSON.parse(fs.readFileSync(path.join(nonAgyDir, "spawn-env.json"), "utf8"));
    expect(mockEnv.SYN_ACP_NO_HOLD_END_TURN).toBeNull();
    } finally {
      if (prevNoHold === undefined) delete process.env.SYN_ACP_NO_HOLD_END_TURN;
      else process.env.SYN_ACP_NO_HOLD_END_TURN = prevNoHold;
    }
  });

  it("Scenario B: opens async continuation on idle ACP updates, streams events, flushes JSONL, settles to idle, and caps unclosed background tools", async () => {
    setAsyncContinuationTimingForTest({ settleMs: 40, maxIdleMs: 140 });
    const binDir = makeTempDir("syn-v031-b-");
    const script = createMockAgentScript(binDir, "agy-acp");
    const entry: Entry = {
      id: "agy-acp",
      label: "AGY ACP",
      installed: true,
      command: script,
      args: [],
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
    const h = createHarness([entry]);
    const thread = h.db.createThread(h.project.projectId, "agy-acp", "Idle wakeup");

    // First complete a normal turn so session is established and idle.
    h.engine.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "initial",
      creationSource: "user",
    });
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");

    const session = (h.engine as unknown as { sessions: Map<string, any> }).sessions.get(thread.threadId);
    expect(session).toBeTruthy();
    expect(session.sid).toBe("sid-async-test");
    const eventStart = h.events.length;

    const pushUpdate = (update: Record<string, unknown>) => {
      (h.engine as unknown as { receive: (id: string, s: unknown, m: unknown) => void }).receive(thread.threadId, session, {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sid-async-test", update },
      });
    };

    // Simulate background subagent / swarm completion wakeup while thread is idle.
    pushUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Subagent finished; " } });
    expect(h.db.thread(thread.threadId).status).toBe("running");

    pushUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "async-edit-1",
      kind: "edit",
      title: "Update summary",
      status: "in_progress",
      locations: [{ path: "notes.md" }],
    });
    pushUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "async-edit-1",
      status: "completed",
      content: [{ type: "text", text: "ok" }],
    });
    pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Async wakeup " } });
    pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "summary ready." } });

    // Streaming items must be visible before settle.
    const streamedEvents = h.events
      .slice(eventStart)
      .map((ev) => (ev.type === "event" ? ev.event : ev));
    expect(streamedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "thread-updated", thread: expect.objectContaining({ status: "running" }) }),
        expect.objectContaining({ type: "thought-delta", threadId: thread.threadId, delta: "Subagent finished; " }),
        expect.objectContaining({ type: "tool-call-update", item: expect.objectContaining({ toolCallId: "async-edit-1", status: "completed" }) }),
        expect.objectContaining({ type: "assistant-delta", threadId: thread.threadId, delta: "Async wakeup " }),
        expect.objectContaining({ type: "assistant-delta", threadId: thread.threadId, delta: "summary ready." }),
        expect.objectContaining({ type: "touched-files-updated", threadId: thread.threadId }),
      ]),
    );

    // Wait for silence debounce to flush JSONL and return to idle.
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 2000, interval: 10 }).toBe("idle");

    const items = h.store.read(thread.threadId);
    expect(items).toContainEqual(expect.objectContaining({ type: "thought", text: "Subagent finished; " }));
    expect(items).toContainEqual(
      expect.objectContaining({ type: "tool_call", toolCallId: "async-edit-1", status: "completed" }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({ type: "assistant", text: "Async wakeup summary ready.", status: "completed" }),
    );

    // Fallback max-idle cap: an unclosed background tool pushed during idle must NOT keep thread running forever.
    pushUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "never-closes-1",
      kind: "execute",
      title: "Long background script",
      status: "in_progress",
    });
    pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still running in bg." } });
    expect(h.db.thread(thread.threadId).status).toBe("running");

    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 2000, interval: 10 }).toBe("idle");
    expect(h.store.read(thread.threadId)).toContainEqual(
      expect.objectContaining({ type: "assistant", text: "Still running in bg.", status: "completed" }),
    );
  });

  it("Scenario B2 (race): flushes active async continuation cleanly before user prompt without overwriting or cancelling the new turn", async () => {
    setAsyncContinuationTimingForTest({ settleMs: 45, maxIdleMs: 200 });
    const binDir = makeTempDir("syn-v031-b2-");
    const script = createMockAgentScript(binDir, "agy-acp");
    const entry: Entry = {
      id: "agy",
      label: "AGY",
      installed: true,
      command: script,
      args: [],
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
    const h = createHarness([entry]);
    const thread = h.db.createThread(h.project.projectId, "agy", "Race test");

    h.engine.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "first-turn",
      creationSource: "user",
    });
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");

    const session = (h.engine as unknown as { sessions: Map<string, any> }).sessions.get(thread.threadId);
    (h.engine as unknown as { receive: (id: string, s: unknown, m: unknown) => void }).receive(thread.threadId, session, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-async-test",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Async partial before user prompt." } },
      },
    });
    expect(h.db.thread(thread.threadId).status).toBe("running");

    // Immediately send a new user prompt BEFORE the 45ms settle timer fires.
    // The mock waits 90ms before replying to "second-user-prompt", overlapping the 45ms window!
    h.engine.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "second-user-prompt",
      creationSource: "user",
    });

    // At 60ms (past the 45ms async settle window), the new turn must STILL be running (not falsely flipped to idle!).
    await new Promise((r) => setTimeout(r, 60));
    expect(h.db.thread(thread.threadId).status).toBe("running");

    // Wait for the second turn to finish naturally.
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");

    const items = h.store.read(thread.threadId);
    const summarize = (item: TranscriptItem) =>
      item.type === "user" || item.type === "assistant" ? `${item.type}:${item.text}` : item.type;
    expect(items.map(summarize)).toEqual([
      "user:first-turn",
      "assistant:Initial reply complete.",
      "assistant:Async partial before user prompt.",
      "user:second-user-prompt",
      "assistant:Handled second prompt cleanly.",
    ]);

    // Preempting an async continuation with a pending approval must also clear pending approvals.
    const receive = (msg: unknown) =>
      (h.engine as unknown as { receive: (id: string, s: unknown, m: unknown) => void }).receive(
        thread.threadId,
        session,
        msg,
      );
    receive({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-async-test",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Async needing approval." } },
      },
    });
    receive({
      jsonrpc: "2.0",
      id: "async-perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "sid-async-test",
        toolCall: { kind: "execute", title: "Run async command" },
        options: [{ kind: "allow_once", optionId: "yes", name: "Allow" }],
      },
    });
    expect(h.engine.pending(thread.threadId)).toHaveLength(1);
    expect(h.db.thread(thread.threadId).status).toBe("waiting_approval");

    h.engine.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "second-user-prompt",
      creationSource: "user",
    });
    expect(h.engine.pending(thread.threadId)).toHaveLength(0);
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");
    expect(h.store.read(thread.threadId)).toContainEqual(
      expect.objectContaining({ type: "approval", cancelled: true, decidedBy: "system" }),
    );
  });

  it("Scenario B3 (cancel race): flushes buffered async continuation items and clears timers cleanly on engine.cancel", async () => {
    setAsyncContinuationTimingForTest({ settleMs: 2000, maxIdleMs: 5000 });
    const binDir = makeTempDir("syn-v031-b3-");
    const script = createMockAgentScript(binDir, "agy-acp");
    const entry: Entry = {
      id: "agy",
      label: "AGY",
      installed: true,
      command: script,
      args: [],
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    };
    const h = createHarness([entry]);
    const thread = h.db.createThread(h.project.projectId, "agy", "Cancel race test");

    h.engine.sendMessage(thread.threadId, {
      requestId: randomUUID(),
      text: "first-turn",
      creationSource: "user",
    });
    await expect.poll(() => h.db.thread(thread.threadId).status, { timeout: 5000, interval: 10 }).toBe("idle");

    const session = (h.engine as unknown as { sessions: Map<string, any> }).sessions.get(thread.threadId);
    (h.engine as unknown as { receive: (id: string, s: unknown, m: unknown) => void }).receive(thread.threadId, session, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sid-async-test",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial before cancel." } },
      },
    });
    expect(h.db.thread(thread.threadId).status).toBe("running");

    await h.engine.cancel(thread.threadId);
    expect(h.db.thread(thread.threadId).status).toBe("idle");
    expect(h.store.read(thread.threadId)).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        text: "Partial before cancel.",
        status: "cancelled",
      }),
    );
  });

  it("Scenario C: Python bridge patch skips _hold_end_turn when SYN_ACP_NO_HOLD_END_TURN=1 and avoids _bg_hold_loop deadlock when unset", () => {
    const sandbox = makeTempDir("syn-v031-py-");

    // 1. Verify start_agy.py patch forwards SYN_ACP_NO_HOLD_END_TURN and is idempotent.
    const patchedStart = patchNativePython("scripts/start_agy.py", sanitizedAgyUpstreamFiles["scripts/start_agy.py"]);
    expect(patchedStart).toContain("SYN_ACP_NO_HOLD_END_TURN");
    expect(patchNativePython("scripts/start_agy.py", patchedStart)).toBe(patchedStart);

    // 2. Construct an isolated runnable acp_bridge.py matching real lines 1249-1400 structure.
    const upstreamBridge = `import os, threading, time

class Bridge:
    def __init__(self):
        self.state_lock = threading.RLock()
        self.router_lock = threading.RLock()
        self.in_turn = True
        self.turn_seq = 1
        self.turn_id = 42
        self.session_id = "sid-1"
        self.held_end_turn = None
        self.bg_waiting = False
        self.bg_wakeup_seen = False
        self.bg_last_kind = None
        self.bg_last_ts = time.monotonic()
        self.bg_open_tools = set()
        self.pending_server_ids = set()
        self.waiters = {}
        self.saw_official_quota = False
        self.held_quota = None
        self.backend_stderr = None
        self.turn_had_tool = True
        self.turn_did_work = False
        self.is_probe = False
        self._migration_email = None
        self.forwarded = []
        self.recorded = []
        self.hold_calls = 0

    def _popen(self, home, block_browser, passthrough=False):
        env = os.environ.copy()
        env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"
        return env

    def ensure_backend(self, model: str, session_id, purpose: str, req_id, prompt_sid=None) -> bool:
        with self.router_lock:
            acc = {"email": "a@b.test", "token": {"access_token": "tok"}}
            home = "/tmp/h"
            if True:
                self._adopt_identity(acc.get("email"), home)
        return True

    def _adopt_identity(self, email, home):
        self.active_email = email

    def _session_account(self, sid, purpose, state):
        return self.active_email

    def _switch_to(self, email, home):
        self.active_email = email

    def begin_turn(self, req_id, raw_line, allow_failover=False):
        pass

    def _record_terminal_usage(self, msg):
        self.recorded.append(msg)

    def _forward_msg(self, msg):
        self.forwarded.append(msg)

    def _invalidate_quota(self):
        pass

    def _finish_quota_turn(self, msg):
        self.forwarded.append({"quota": msg})

    def _hold_end_turn(self, msg: dict) -> None:
        self.hold_calls += 1
        with self.state_lock:
            watching = self.held_end_turn is not None
            self.held_end_turn = msg
            self.bg_waiting = False
            self.bg_wakeup_seen = False
            self.bg_last_kind = None
            self.bg_last_ts = time.monotonic()
            turn_seq = self.turn_seq
        if not watching:
            threading.Thread(target=self._bg_hold_loop, args=(turn_seq,), daemon=True).start()

    def _bg_hold_loop(self, turn_seq: int) -> None:
        settle = max(0.02, float(os.environ.get("AGY_BG_SETTLE_SEC", "1.5")))
        step_idle = max(settle, float(os.environ.get("AGY_BG_STEP_IDLE_SEC", "25.0")))
        wait_max = max(step_idle, float(os.environ.get("AGY_BG_WAIT_TIMEOUT", "300.0")))
        poll = min(0.1, max(0.01, settle / 4.0))
        while True:
            time.sleep(poll)
            release = None
            with self.state_lock:
                if not self.in_turn or self.turn_seq != turn_seq or self.held_end_turn is None:
                    return
                idle = time.monotonic() - self.bg_last_ts
                busy = bool(self.pending_server_ids or self.bg_open_tools)
                if self.bg_waiting or not self.bg_wakeup_seen:
                    if not busy and idle >= wait_max:
                        release = self.held_end_turn
                elif not busy:
                    limit = settle if self.bg_last_kind == "agent_message_chunk" else step_idle
                    if idle >= limit:
                        release = self.held_end_turn
                if release is not None:
                    self.held_end_turn = None
                    self.bg_waiting = False
                    self.bg_wakeup_seen = False
                    self.bg_last_kind = None
                    self.bg_open_tools.clear()
                    self.in_turn = False
            if release is not None:
                self._record_terminal_usage(release)
                self._forward_msg(release)
                return

    def _on_turn_message(self, msg: dict) -> None:
        terminal = (not msg.get("method") and msg.get("id") == self.turn_id
                    and ("result" in msg or "error" in msg))
        confirmed_end = terminal and "error" not in msg and (msg.get("result") or {}).get("stopReason") == "end_turn"
        if self._migration_email:
            return
        if terminal:
            if confirmed_end and not (self.saw_official_quota and self.held_quota is not None):
                if not self.bg_waiting and self.backend_stderr is not None and self.turn_had_tool:
                    time.sleep(0.02)
                if self.bg_waiting:
                    self._hold_end_turn(msg)
                    return
            with self.state_lock:
                self.held_end_turn = None
                self.bg_waiting = False
                self.bg_wakeup_seen = False
                self.bg_last_kind = None
                self.bg_open_tools.clear()
                self.in_turn = False
            self._record_terminal_usage(msg)
            self._forward_msg(msg)
            return

def tick(bridge, raw_line, req_id=1, prompt_sid="sid-1"):
    try:
        if True:
            if True:
                bridge.begin_turn(req_id, raw_line, allow_failover=False)
    except Exception:
        pass
`;

    const patchedBridge = patchNativePython("adapters/agy/acp_bridge.py", upstreamBridge);
    expect(patchedBridge).toContain('os.environ.get("SYN_ACP_NO_HOLD_END_TURN") == "1"');
    expect(patchedBridge).toContain("if release is None and not self.pending_server_ids and idle >= wait_max:");
    // Patching again must be strictly idempotent.
    expect(patchNativePython("adapters/agy/acp_bridge.py", patchedBridge)).toBe(patchedBridge);

    const bridgeCopy = path.join(sandbox, "acp_bridge.py");
    fs.writeFileSync(bridgeCopy, patchedBridge, "utf8");

    const runPyCheck = (env: NodeJS.ProcessEnv, code: string) =>
      execFileSync("python3", ["-I", "-B", "-c", code], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1", ...env },
        encoding: "utf8",
        timeout: 5000,
      });

    // Case 1: SYN_ACP_NO_HOLD_END_TURN=1 -> forwards end_turn immediately without calling _hold_end_turn.
    const out1 = runPyCheck(
      { SYN_ACP_NO_HOLD_END_TURN: "1" },
      `import json, sys
sys.path.insert(0, ${JSON.stringify(sandbox)})
import acp_bridge
b = acp_bridge.Bridge()
b.bg_waiting = True
b.bg_open_tools.add("bg-1")
end_msg = {"id": 42, "result": {"stopReason": "end_turn"}}
b._on_turn_message(end_msg)
assert b.hold_calls == 0, f"expected 0 hold_calls, got {b.hold_calls}"
assert b.forwarded == [end_msg], f"unexpected forwarded: {b.forwarded}"
assert b.in_turn is False
assert b.bg_waiting is False
assert len(b.bg_open_tools) == 0
print(json.dumps({"ok": True}))
`,
    );
    expect(JSON.parse(out1.trim())).toEqual({ ok: true });

    // Case 2: SYN_ACP_NO_HOLD_END_TURN unset -> still calls _hold_end_turn (Poracode preserved),
    // and _bg_hold_loop releases on wait_max even with leftover bg_open_tools when pending_server_ids is empty.
    const out2 = runPyCheck(
      { AGY_BG_SETTLE_SEC: "0.02", AGY_BG_STEP_IDLE_SEC: "0.02", AGY_BG_WAIT_TIMEOUT: "0.05" },
      `import json, sys, time
sys.path.insert(0, ${JSON.stringify(sandbox)})
import acp_bridge
b = acp_bridge.Bridge()
b.bg_waiting = True
b.bg_open_tools.add("stuck-daemon-tool")
end_msg = {"id": 42, "result": {"stopReason": "end_turn"}}
b._on_turn_message(end_msg)
assert b.hold_calls == 1, f"expected 1 hold_call, got {b.hold_calls}"
assert b.forwarded == [], "should hold initially"
deadline = time.monotonic() + 2.0
while time.monotonic() < deadline and not b.forwarded:
    time.sleep(0.01)
assert b.forwarded == [end_msg], f"deadlock! forwarded={b.forwarded}"
assert b.in_turn is False
assert len(b.bg_open_tools) == 0
print(json.dumps({"ok": True}))
`,
    );
    expect(JSON.parse(out2.trim())).toEqual({ ok: true });

    // 3. If host ~/.local/share/lenny/adapters/agy/acp_bridge.py exists, verify candidateAgyPatchedFile on a read-only temp copy.
    const realBridge = path.join(os.homedir(), ".local/share/lenny/adapters/agy/acp_bridge.py");
    if (fs.existsSync(realBridge)) {
      const realRaw = fs.readFileSync(realBridge, "utf8");
      const plan = candidateAgyPatchedFile("adapters/agy/acp_bridge.py", realRaw);
      expect(plan.text).toContain('os.environ.get("SYN_ACP_NO_HOLD_END_TURN") == "1"');
      expect(plan.text).toContain("if release is None and not self.pending_server_ids and idle >= wait_max:");
      expect(candidateAgyPatchedFile("adapters/agy/acp_bridge.py", plan.text).version).toBe("v0.2.5-native-refresh");
      const realCopy = path.join(sandbox, "real_copy_acp_bridge.py");
      fs.writeFileSync(realCopy, plan.text, "utf8");
      execFileSync(
        "python3",
        ["-I", "-B", "-c", "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read())", realCopy],
        { encoding: "utf8", timeout: 5000 },
      );
    }
  });
});

it.each(["压缩", "交接"])("第 18 项 异步输出仍在收尾时插入内部%s，原文入账且会话最终空闲", async action => {
  setAsyncContinuationTimingForTest({ settleMs: 1500, maxIdleMs: 3000 });
  const entry: Entry = {
    id: "agy-acp", label: "AGY ACP", installed: true,
    command: createMockAgentScript(makeTempDir("syn-v037-wake-"), "agy-acp"), args: [], models: [],
    capabilities: { nativeCompact: true, mcp: false, loadSession: true, cancel: true },
  };
  const h = createHarness([entry]);
  const { threadId: id } = h.db.createThread(h.project.projectId, entry.id, action);
  h.engine.sendMessage(id, { requestId: randomUUID(), text: "initial", creationSource: "user" });
  await expect.poll(() => h.db.thread(id).status, { interval: 10 }).toBe("idle");
  const engine = h.engine as unknown as { sessions: Map<string, unknown>; receive: (id: string, s: unknown, msg: unknown) => void };
  engine.receive(id, engine.sessions.get(id), {
    jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "sid-async-test", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "后台已补回" } } },
  });
  expect(h.db.thread(id).status).toBe("running");
  if (action === "压缩") await h.engine.runInternalCompact(id);
  else await h.engine.runInternalFlush(id, "写交接");
  expect(h.store.read(id).filter(t => t.type === "assistant" && t.text === "后台已补回")).toHaveLength(1);
  expect(h.engine.busy(id)).toBe(false);
  expect(h.db.thread(id).status).toBe("idle");
  const runtime = h.engine.meta.read().threads[id]?.runtime;
  expect(runtime?.runStartedAt).toBeUndefined();
  const { sidebarActivity } = await import("../src/renderer/store/threadActivityState");
  expect(sidebarActivity(h.db.thread(id), true, false, false, runtime?.lastOutcome)).toBe("completed");
  expect(h.store.read(id).filter(t => t.type === "user")).toHaveLength(1);
  h.engine.sendMessage(id, { requestId: randomUUID(), text: "second-user-prompt", creationSource: "user" });
  expect(h.db.thread(id).status).toBe("running");
  await expect.poll(() => h.db.thread(id).status, { interval: 10 }).toBe("idle");
});
