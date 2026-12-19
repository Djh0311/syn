// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AcpEngine } from "../src/kernel/acpEngine";
import { capabilityTools } from "../src/kernel/capabilityCatalog";
import { IndexDb } from "../src/kernel/db";
import { createMcpDomain } from "../src/kernel/domains/mcpDomain";
import { EventBus } from "../src/kernel/eventBus";
import { EMPTY_HANDOFF_AUTO_TEXT } from "../src/kernel/modules/conversationHandoff";
import { buildHandoffContext } from "../src/kernel/modules/handoffContextBuilder";
import { threadPage } from "../src/kernel/modules/conversations";
import {
  BOT_HANDOFF_PROMPT,
  isInternalMaintenancePrompt,
  sanitizeMaintenanceTranscriptItems,
} from "../src/kernel/agent/replayMaintenanceFilter";
import {
  captureLoadingHistoryUpdate,
  projectRetryLineage,
  reconcileLoadedHistory,
} from "../src/kernel/agent/replayProjector";
import { matchReplayedUserMessage } from "../src/kernel/agent/replayUserMatch";
import { ensureSessionConnected } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost, LoadingHistoryState, Session } from "../src/kernel/agent/types";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import * as store from "../src/renderer/store/workbenchStore";
import { HandoffComposer } from "../src/renderer/widgets/HandoffComposer";
import type { AcpEntryDescriptor, ThreadRecord, TranscriptItem } from "../src/shared/protocol";
import { KernelSnapshot } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

function makeTempDir(prefix = "wave0-lane-e-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Wave 0 Lane E: maintenance filter, handoff context, read_thread & defaultMcp", () => {
  it("1. Three-layer maintenance defense blocks empty-turn concatenation, skips internal reconcile, and sanitizes dirty recovery logs without harming normal discussions", async () => {
    const dir = makeTempDir();
    const tStore = new TranscriptStore(dir);
    const threadId = "t-maint";
    const ts = "2026-12-14T12:00:00.000Z";

    // Layer 1a: captureLoadingHistoryUpdate must NOT glue /compact, Reply only OK. No tools., or BOT_HANDOFF_PROMPT onto an open user turn.
    const history: LoadingHistoryState = {
      targetSid: "sid-1",
      turns: [],
      stagedImages: new Set(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 8 },
      textBytes: 0,
      overflowed: false,
    };
    const session = { cwd: dir, loadingHistory: history } as Session;
    const p = { sessionId: "sid-1" };
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "帮我修一下 /compact 怎么修" },
    });
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "/compact" },
    });
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Reply only OK. No tools." },
    });
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    });
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: BOT_HANDOFF_PROMPT },
    });
    captureLoadingHistoryUpdate(threadId, session, p, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "交接单内容" },
    });

    expect(history.turns[0]?.userText).toBe("帮我修一下 /compact 怎么修");
    expect(history.turns.map((t) => t.userText)).toEqual([
      "帮我修一下 /compact 怎么修",
      "/compact",
      "Reply only OK. No tools.",
      BOT_HANDOFF_PROMPT,
    ]);

    // Layer 1b: reconcileLoadedHistory drops maintenance turns and only persists authentic user turn.
    const emitted: unknown[] = [];
    const host = {
      store: tStore,
      bus: { emit: (ev: unknown) => emitted.push(ev) },
      questions: new Map(),
      closedQuestions: new Map(),
      db: { thread: () => ({ status: "idle" }) },
    } as unknown as EngineHost;
    reconcileLoadedHistory(host, threadId, session, history);

    const afterReconcile = tStore.read(threadId);
    expect(afterReconcile).toHaveLength(1);
    expect(afterReconcile[0]).toMatchObject({
      type: "user",
      text: "帮我修一下 /compact 怎么修",
    });

    // Layer 2: ensureSessionConnected skips reconcileLoadedHistory when `internal` is set.
    const dirtyThread = "t-internal-skip";
    tStore.append({
      itemId: "u-orig",
      threadId: dirtyThread,
      createdAt: ts,
      type: "user",
      text: "老板正常问题",
      creationSource: "user",
    });
    const fakeSession = {
      cwd: dir,
      closing: false,
      rpc: {
        init: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
        call: async (method: string) => {
          if (method === "session/load" && fakeSession.loadingHistory) {
            captureLoadingHistoryUpdate(
              dirtyThread,
              fakeSession,
              { sessionId: "sid-int" },
              { sessionUpdate: "user_message_chunk", content: { type: "text", text: "应该被跳过的回放气泡" } },
            );
          }
          return { sessionId: "sid-int" };
        },
        close: async () => {},
      },
    } as unknown as Session;
    const lifecycleHost = {
      ...host,
      servers: [],
      meta: { read: () => ({ threads: {} }) },
      getMcpProvider: () => () => [],
      update: () => ({}),
    } as unknown as EngineHost;
    await ensureSessionConnected(
      lifecycleHost,
      new Map(),
      dirtyThread,
      {
        threadId: dirtyThread,
        projectId: "p1",
        title: "test",
        entryId: "mock",
        status: "idle",
        archived: false,
        acpSessionId: "sid-int",
        originKind: "user",
        queuedCount: 0,
        createdAt: ts,
        updatedAt: ts,
        lastActivityAt: ts,
      },
      {
        id: "mock",
        label: "Mock",
        command: "mock",
        installed: true,
        models: [],
        capabilities: { mcp: false, nativeCompact: false, loadSession: true, cancel: true },
      },
      fakeSession,
      "/compact",
      false,
      {},
      { timeoutMs: 5000, text: "" },
      true,
    );
    expect(tStore.read(dirtyThread).map((i) => (i.type === "user" ? i.text : ""))).toEqual(["老板正常问题"]);

    // Layer 3: Read-only sanitization cleans dirty .recovery.jsonl / historical records without touching disk or normal user messages.
    const recoveryThread = "t-dirty-recovery";
    tStore.append({
      itemId: "u-clean-1",
      threadId: recoveryThread,
      createdAt: ts,
      type: "user",
      text: "为什么出现 Reply only OK. No tools. 报错，以及 /compact 怎么修",
      creationSource: "user",
    });
    tStore.insertRecoveryBatch(recoveryThread, undefined, [
      {
        itemId: "u-glued",
        threadId: recoveryThread,
        createdAt: ts,
        type: "user",
        text: "老板的真实追问/compactReply only OK. No tools.",
        userTextAuthoritative: false,
        createdBy: "acp_replay_recovery",
      },
      {
        itemId: "u-maint-only",
        threadId: recoveryThread,
        createdAt: ts,
        type: "user",
        text: "/compact",
        userTextAuthoritative: false,
        createdBy: "acp_replay_recovery",
      },
      {
        itemId: "a-maint-ok",
        threadId: recoveryThread,
        createdAt: ts,
        type: "assistant",
        text: "OK",
        status: "completed",
      },
      {
        itemId: "u-bot-handoff",
        threadId: recoveryThread,
        createdAt: ts,
        type: "user",
        text: BOT_HANDOFF_PROMPT,
        userTextAuthoritative: false,
        createdBy: "acp_replay_recovery",
      },
      {
        itemId: "a-bot-handoff",
        threadId: recoveryThread,
        createdAt: ts,
        type: "assistant",
        text: "旧交接单",
        status: "completed",
      },
    ]);

    const rawBefore = fs.readFileSync(path.join(dir, "threads", `${recoveryThread}.recovery.jsonl`), "utf8");
    const projected = projectRetryLineage(tStore.read(recoveryThread));
    expect(projected).toEqual([
      expect.objectContaining({
        itemId: "u-clean-1",
        text: "为什么出现 Reply only OK. No tools. 报错，以及 /compact 怎么修",
      }),
      expect.objectContaining({
        itemId: "u-glued",
        text: "老板的真实追问",
      }),
    ]);
    // Disk remains untouched (read-only sanitization).
    expect(fs.readFileSync(path.join(dir, "threads", `${recoveryThread}.recovery.jsonl`), "utf8")).toBe(rawBefore);
    expect(isInternalMaintenancePrompt("今天讨论 /compact 怎么修")).toBe(false);
    expect(isInternalMaintenancePrompt("Reply only OK. No tools.")).toBe(true);
    expect(sanitizeMaintenanceTranscriptItems(tStore.read(recoveryThread))).toHaveLength(2);
  });

  it("2. buildHandoffContext includes 3 minimal materials, filters non-boss items, sorts touchedFiles DESC, matches handoff-preview, and keeps @thread: summary lightweight", async () => {
    const f = await fixture();
    const c = f.client;
    const src = await f.thread();
    const id = src.threadId;

    // Seed authentic user prompts + automation + hidden + error assistant + valid assistant + touched files
    const store = new TranscriptStore(f.dataDir);
    const sqlDb = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
    onTestFinished(() => sqlDb.close());
    const t0 = "2026-12-14T10:00:00.000Z";
    const t1 = "2026-12-14T10:01:00.000Z";
    const t2 = "2026-12-14T10:02:00.000Z";
    const t3 = "2026-12-14T10:03:00.000Z";

    store.append({ itemId: "u1", threadId: id, createdAt: t0, type: "user", text: "第一句：请重构登录态", creationSource: "user" });
    store.append({ itemId: "u-hidden", threadId: id, createdAt: t0, type: "user", text: "隐藏系统续接", hidden: true, creationSource: "user" });
    store.append({ itemId: "u-bot", threadId: id, createdAt: t0, type: "user", text: "机器人自动触发文本", creationSource: "bot" });
    store.append({ itemId: "u-sched", threadId: id, createdAt: t0, type: "user", text: "定时任务自动文本", creationSource: "schedule" });
    store.append({ itemId: "u-maint", threadId: id, createdAt: t0, type: "user", text: "/compact" });
    store.append({ itemId: "a1", threadId: id, createdAt: t1, type: "assistant", text: "旧回复（将被覆盖）", status: "completed" });
    store.append({ itemId: "u2", threadId: id, createdAt: t2, type: "user", text: "第二句：补齐单测并验过", creationSource: "user" });
    store.append({ itemId: "a2", threadId: id, createdAt: t2, type: "assistant", text: "这是最后一段真实有效回复", status: "completed" });
    store.append({ itemId: "a-notice", threadId: id, createdAt: t3, type: "assistant", text: "[子代理完工回传] 子任务完成", status: "completed" });
    store.append({ itemId: "a-err", threadId: id, createdAt: t3, type: "assistant", text: "上游 502 错误", status: "error" });

    // Insert touched files out-of-order to verify updatedAt DESC sorting
    sqlDb
      .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
      .run(id, "src/older.ts", "modified", "2026-12-14T09:00:00.000Z");
    sqlDb
      .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
      .run(id, "src/newest.ts", "modified", "2026-12-14T11:30:00.000Z");
    sqlDb
      .prepare("INSERT INTO touched_files(thread_id, rel_path, action, updated_at) VALUES(?,?,?,?)")
      .run(id, "src/middle.ts", "created", "2026-12-14T10:30:00.000Z");

    const preview = await c.getHandoffPreview(id);
    expect(preview.userPromptCount).toBe(2);
    expect(preview.hasLastAssistantReply).toBe(true);
    expect(preview.touchedFileCount).toBe(3);
    expect(preview.contextText).toContain("1. 第一句：请重构登录态");
    expect(preview.contextText).toContain("2. 第二句：补齐单测并验过");
    expect(preview.contextText).not.toContain("隐藏系统续接");
    expect(preview.contextText).not.toContain("机器人自动触发文本");
    expect(preview.contextText).not.toContain("定时任务自动文本");
    expect(preview.contextText).not.toContain("/compact");
    expect(preview.contextText).toContain("这是最后一段真实有效回复");
    expect(preview.contextText).not.toContain("上游 502 错误");
    expect(preview.contextText).not.toContain("子代理完工回传");

    const idxNewest = preview.contextText.indexOf("src/newest.ts");
    const idxMiddle = preview.contextText.indexOf("src/middle.ts");
    const idxOlder = preview.contextText.indexOf("src/older.ts");
    expect(idxNewest).toBeGreaterThan(-1);
    expect(idxNewest).toBeLessThan(idxMiddle);
    expect(idxMiddle).toBeLessThan(idxOlder);

    // Handoff uses exact same buildHandoffContext as handoff-preview.
    const child = await c.handoffThread(id, { agentId: "mock" });
    const row = sqlDb.prepare("SELECT bootstrap_context FROM threads WHERE thread_id=?").get(child.threadId) as {
      bootstrap_context: string;
    };
    expect(row.bootstrap_context).toBe(preview.contextText);

    // @thread: reference summary stays compact and distinct from buildHandoffContext.
    const fork = await c.forkThread(id);
    await c.sendMessage(fork.threadId, { requestId: randomUUID(), text: "@thread:" + id, workflowIds: [] });
    await f.done(fork.threadId);
    const refPrompt = String(f.calls().filter((m) => m.method === "session/prompt").at(-1)?.params?.prompt?.[0]?.text ?? "");
    expect(refPrompt).toContain("引用对话 " + id);
    expect(refPrompt).not.toContain("【老板全部原话");

    // Truncation test for huge pasted prompt
    const huge = buildHandoffContext({
      thread: src,
      projectName: "mock",
      sourceLabel: "Mock",
      allItems: [
        { itemId: "big-u", threadId: id, createdAt: t0, type: "user", text: "PREFIX-" + "x".repeat(2000), creationSource: "user" },
      ],
      touchedFiles: [],
    });
    expect(huge.truncated).toBe(true);
    expect(huge.contextText).toContain("read_thread");
    expect(huge.contextText.length).toBeLessThan(2000);
  });

  it("3. Empty-input handoff auto-sends hidden first user message, is idempotent, hides from userOnly/userPrompts, and matches on ACP reconnect", async () => {
    const f = await fixture();
    const c = f.client;
    const src = await f.thread();
    await f.message(src.threadId, "老板的原始需求");
    await f.done(src.threadId);

    // Empty input + autoSendFirstMessage: true (idempotent with same idempotencyKey)
    const idem = "empty-handoff-key-1";
    const child1 = await c.handoffThread(src.threadId, { agentId: "mock", autoSendFirstMessage: true }, undefined, idem);
    const child2 = await c.handoffThread(src.threadId, { agentId: "mock", autoSendFirstMessage: true }, undefined, idem);
    expect(child2.threadId).toBe(child1.threadId);
    expect(child1.handoffMeta?.firstMessageAutoSent).toBe(true);

    const detail = await f.done(child1.threadId);
    const hiddenUsers = detail.items.filter((i) => i.type === "user" && i.hidden === true);
    expect(hiddenUsers).toHaveLength(1);
    expect(hiddenUsers[0]!.type === "user" && hiddenUsers[0]!.text).toBe(EMPTY_HANDOFF_AUTO_TEXT);

    // Must NOT leak into userPrompts or userOnly=1
    expect(detail.userPrompts).toEqual([]);
    const userOnlyDetail = await c.getThreadDetail(child1.threadId, undefined, { userOnly: true });
    expect(userOnlyDetail.items).toEqual([]);

    // Reconnect replay must match the hidden item and NOT resurrect a visible user bubble.
    const hiddenItem = hiddenUsers[0] as Extract<TranscriptItem, { type: "user" }>;
    const db = new IndexDb(f.dataDir);
    onTestFinished(() => db.sql.close());
    const replayedPrompt = db.getThreadBootstrapContext(child1.threadId) + "\n\n---\n\n" + EMPTY_HANDOFF_AUTO_TEXT;
    expect(matchReplayedUserMessage(replayedPrompt, hiddenItem, f.root)).toBe(true);

    // Direct reconcileLoadedHistory keeps hidden: true intact and does not insert a visible duplicate.
    const history: LoadingHistoryState = {
      targetSid: detail.thread.acpSessionId ?? "sid-reconnect",
      turns: [{ userText: replayedPrompt, parts: [], tools: [] }],
      stagedImages: new Set(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 8 },
      textBytes: replayedPrompt.length,
      overflowed: false,
    };
    const reconnectHost = {
      store: new TranscriptStore(f.dataDir),
      bus: { emit: () => {} },
      questions: new Map(),
      closedQuestions: new Map(),
      db,
    } as unknown as EngineHost;
    reconcileLoadedHistory(reconnectHost, child1.threadId, { cwd: f.root } as Session, history);

    const afterReconnect = await c.getThreadDetail(child1.threadId);
    expect(afterReconnect.items.filter((i) => i.type === "user")).toHaveLength(1);
    expect(afterReconnect.items.find((i) => i.type === "user")).toMatchObject({ hidden: true });
    expect((await c.getThreadDetail(child1.threadId, undefined, { userOnly: true })).items).toEqual([]);
  });

  it("4. read_thread + threadPage support tail/beforeItemId/maxChars, and mcpDomain injects defaultMcp for normal user threads respecting disabledMcpNames", async () => {
    const items: TranscriptItem[] = [
      { itemId: "i1", threadId: "t1", createdAt: "2026-12-14T10:00:00Z", type: "user", text: "第一问", creationSource: "user" },
      { itemId: "i2", threadId: "t1", createdAt: "2026-12-14T10:00:01Z", type: "assistant", text: "A".repeat(300), status: "completed" },
      {
        itemId: "i3",
        threadId: "t1",
        createdAt: "2026-12-14T10:00:02Z",
        type: "tool_call",
        toolCallId: "tc-1",
        title: "Read",
        status: "completed",
        rawOutput: { result: "B".repeat(300) },
      },
      { itemId: "i4", threadId: "t1", createdAt: "2026-12-14T10:00:03Z", type: "user", text: "隐藏", hidden: true, creationSource: "user" },
    ];

    const paged = threadPage(items, new URLSearchParams("tail=2&beforeItemId=i4&maxChars=100")) as {
      items: TranscriptItem[];
      hasMoreBefore?: boolean;
    };
    expect(paged.items.map((i) => i.itemId)).toEqual(["i2", "i3"]);
    expect(paged.hasMoreBefore).toBe(true);
    expect((paged.items[0] as Extract<TranscriptItem, { type: "assistant" }>).text.length).toBeLessThanOrEqual(100);
    expect((paged.items[0] as Extract<TranscriptItem, { type: "assistant" }>).text).toContain("已截断");
    expect((paged.items[1] as Extract<TranscriptItem, { type: "tool_call" }>).rawOutput).toMatchObject({
      truncated: true,
    });
    expect(threadPage(items, new URLSearchParams("userOnly=1")).items.map((i) => i.itemId)).toEqual(["i1"]);

    // Verify capabilityCatalog read_thread passes tail, beforeItemId, maxChars
    const getThreadDetail = vi.fn(async () => ({ items: [] }));
    const readTool = capabilityTools.get("read_thread")!;
    await readTool.run(
      { client: { getThreadDetail } as never, source: "mcp", listNodes: async () => [] },
      { threadId: "t1", beforeItemId: "i4", maxChars: 120 },
    );
    expect(getThreadDetail).toHaveBeenCalledWith("t1", undefined, {
      itemId: undefined,
      around: undefined,
      userOnly: undefined,
      tail: 50,
      beforeItemId: "i4",
      maxChars: 120,
    });

    // Verify mcpDomain injects defaultMcp for normal user threads when SYN_V2_DISABLE_DEFAULT_MCP is unset,
    // and keeps default syn MCP disabled when SYN_V2_DISABLE_DEFAULT_MCP=1.
    const sampleUserThread: ThreadRecord = {
      threadId: "u-thread",
      projectId: "p1",
      title: "普通会话",
      entryId: "mock",
      status: "idle",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      createdAt: "2026-12-14T10:00:00Z",
      updatedAt: "2026-12-14T10:00:00Z",
      lastActivityAt: "2026-12-14T10:00:00Z",
    };

    const prevDisableEnv = process.env.SYN_V2_DISABLE_DEFAULT_MCP;
    delete process.env.SYN_V2_DISABLE_DEFAULT_MCP;
    try {
      const mcpDirEnabled = makeTempDir("wave0-mcp-enabled-");
      const mcpDomainEnabled = createMcpDomain({
        dir: mcpDirEnabled,
        bus: new EventBus(() => {}),
        getGateway: () => ({ getRouting: async () => ({ revision: "1", mcpConnections: [] }) as never }),
      });
      let enabledProvider: ((thread?: ThreadRecord) => unknown[]) | undefined;
      mcpDomainEnabled.attachEngine({
        setMcpServersProvider(fn: (thread?: ThreadRecord) => unknown[]) {
          enabledProvider = fn;
        },
      } as never);
      const enabledServers = enabledProvider?.(sampleUserThread) as Array<{ name?: string }>;
      expect(enabledServers.some((s) => s.name === "syn")).toBe(true);
    } finally {
      if (prevDisableEnv !== undefined) process.env.SYN_V2_DISABLE_DEFAULT_MCP = prevDisableEnv;
    }

    vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "1");
    const mcpDirDisabled = makeTempDir("wave0-mcp-disabled-");
    const mcpDomainDisabled = createMcpDomain({
      dir: mcpDirDisabled,
      bus: new EventBus(() => {}),
      getGateway: () => ({ getRouting: async () => ({ revision: "1", mcpConnections: [] }) as never }),
    });
    let disabledProvider: ((thread?: ThreadRecord) => unknown[]) | undefined;
    mcpDomainDisabled.attachEngine({
      setMcpServersProvider(fn: (thread?: ThreadRecord) => unknown[]) {
        disabledProvider = fn;
      },
    } as never);
    const disabledServers = disabledProvider?.(sampleUserThread) as Array<{ name?: string }>;
    expect(disabledServers.some((s) => s.name === "syn")).toBe(false);

    // End-to-end respect for disabledMcpNames=["syn"] and synCli read_thread --tail / --before-item-id / --max-chars
    const f = await fixture();
    const t = await f.thread();
    await f.client.setSessionMcp(t.threadId, { disabledMcpNames: ["syn"] });
    await f.message(t.threadId, "plain");
    await f.done(t.threadId);
    const newCall = f.calls().find((c) => c.method === "session/new");
    expect(newCall.params.mcpServers.some((s: { name?: string }) => s.name === "syn")).toBe(false);

    const tCli = await f.thread();
    const cliStore = new TranscriptStore(f.dataDir);
    cliStore.append({ itemId: "c1", threadId: tCli.threadId, createdAt: "2026-12-14T10:00:00Z", type: "user", text: "一问", creationSource: "user" });
    cliStore.append({ itemId: "c2", threadId: tCli.threadId, createdAt: "2026-12-14T10:00:01Z", type: "assistant", text: "Z".repeat(250), status: "completed" });
    cliStore.append({ itemId: "c3", threadId: tCli.threadId, createdAt: "2026-12-14T10:00:02Z", type: "user", text: "二问", creationSource: "user" });

    const prevArgv = process.argv;
    const prevUrl = process.env.SYN_V2_URL;
    const prevDataDir = process.env.SYN_V2_DATA_DIR;
    const prevWorker = (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__;
    const cliLogs: string[] = [];
    const cliErrs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => cliLogs.push(String(msg ?? "")));
    const errSpy = vi.spyOn(console, "error").mockImplementation((msg?: unknown) => cliErrs.push(String(msg ?? "")));
    try {
      process.env.SYN_V2_URL = f.url;
      process.env.SYN_V2_DATA_DIR = f.dataDir;
      process.argv = [
        "node",
        "syn",
        "threads",
        "read",
        tCli.threadId,
        "--tail",
        "1",
        "--before-item-id",
        "c3",
        "--max-chars",
        "90",
        "--json",
      ];
      vi.resetModules();
      (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ = undefined;
      try {
        await import("../src/cli/synCli");
      } finally {
        (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ = prevWorker;
      }
      await expect.poll(() => cliLogs.length + cliErrs.length, { timeout: 5000 }).toBeGreaterThan(0);
      expect(cliErrs).toEqual([]);
      const cliJson = JSON.parse(cliLogs[0]!) as { items: TranscriptItem[]; hasMoreBefore?: boolean };
      expect(cliJson.hasMoreBefore).toBe(true);
      expect(cliJson.items.map((i) => i.itemId)).toEqual(["c2"]);
      expect((cliJson.items[0] as Extract<TranscriptItem, { type: "assistant" }>).text.length).toBeLessThanOrEqual(90);
      expect((cliJson.items[0] as Extract<TranscriptItem, { type: "assistant" }>).text).toContain("已截断");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      process.argv = prevArgv;
      if (prevUrl === undefined) delete process.env.SYN_V2_URL;
      else process.env.SYN_V2_URL = prevUrl;
      if (prevDataDir === undefined) delete process.env.SYN_V2_DATA_DIR;
      else process.env.SYN_V2_DATA_DIR = prevDataDir;
    }
  });

  it("5. fromSubagentDrawer appends subagent_notice to parent without interrupting or triggering parent turn, and supports pinned undo", async () => {
    const f = await fixture();
    const c = f.client;
    const project = await f.project();
    const parent = await c.createThread({ projectId: project.projectId, entryId: "mock", title: "主对话" });
    const child = await c.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "调研子代理",
      parentThreadId: parent.threadId,
    });

    const reqId = randomUUID();
    await c.sendMessage(child.threadId, {
      requestId: reqId,
      text: "请补充核对一下端口占用情况",
      workflowIds: [],
      fromSubagentDrawer: true,
    });
    await f.done(child.threadId);

    // Deduplicated retry with same requestId must NOT duplicate subagent_notice.
    await c.sendMessage(child.threadId, {
      requestId: reqId,
      text: "请补充核对一下端口占用情况",
      workflowIds: [],
      fromSubagentDrawer: true,
    });

    const parentDetail = await c.getThreadDetail(parent.threadId);
    const notices = parentDetail.items.filter((i) => i.type === "subagent_notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      type: "subagent_notice",
      threadId: parent.threadId,
      subagentThreadId: child.threadId,
      subagentTitle: "调研子代理",
      previewText: "请补充核对一下端口占用情况",
    });
    // Parent thread stays idle and never fired a turn.
    expect(parentDetail.thread.status).toBe("idle");
    expect(parentDetail.items.filter((i) => i.type === "user")).toHaveLength(0);

    // Pinned PATCH records undo and reverts via undoAudit
    const pinnedThread = await c.updateThread(parent.threadId, { pinned: true });
    expect(pinnedThread.pinned).toBe(true);
    const auditId = c.lastReceipt?.auditId;
    expect(auditId).toBeTruthy();
    await c.undoAudit(auditId!);
    expect((await c.getThreadDetail(parent.threadId)).thread.pinned).toBeFalsy();
  });

  it("6. HandoffComposer fetches full server handoff-preview and sends autoSendFirstMessage=true even on empty submit", async () => {
    const at = new Date().toISOString();
    const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
    const entry: AcpEntryDescriptor = {
      id: "mock",
      label: "Mock",
      command: "mock",
      installed: true,
      models: [{ modelId: "m1", name: "M1" }],
      capabilities: { mcp: true, nativeCompact: false, loadSession: true, cancel: true },
    };
    const thread: ThreadRecord = {
      threadId: "t-hc",
      projectId: "p1",
      title: "长对话",
      entryId: "mock",
      status: "idle",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      ...times,
    };
    const snapshot = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "n1", hostname: "h1", displayName: "本机", osKind: "linux" },
      settings: { defaultAgent: "mock", defaultModel: "m1", defaultPermissionMode: "ask" },
      entries: [entry],
      projects: [{ projectId: "p1", machineId: "n1", name: "项目", cwd: "/tmp", ...times }],
      threads: [thread],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    const getHandoffPreview = vi.fn(async () => ({
      contextText: "完整服务端交接预览\n1. 前半程老板原话",
      userPromptCount: 8,
      hasLastAssistantReply: true,
      touchedFileCount: 2,
    }));
    vi.spyOn(store, "client").mockReturnValue({ getHandoffPreview } as never);
    const handoffSpy = vi.spyOn(store, "handoffThread").mockResolvedValue();

    store.useWorkbench.setState({
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "本机", baseUrl: "http://127.0.0.1:1", token: "", isLocal: true },
          status: "online",
          snapshot,
        },
      },
      selected: { nodeId: "n1", threadId: "t-hc" },
      items: [],
    });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          h(HandoffComposer, {
            nodeId: "n1",
            thread,
            entries: [entry],
            initialNote: "",
            disabled: false,
            close: vi.fn(),
          }),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(getHandoffPreview).toHaveBeenCalledWith("t-hc", undefined, expect.any(AbortSignal));
      const previewEl = container.querySelector('[data-testid="handoff-context-preview"]');
      expect(previewEl?.textContent).toContain("8 条老板原话");
      expect(previewEl?.textContent).toContain("前半程老板原话");

      const confirmBtn = container.querySelector<HTMLButtonElement>('button[aria-label="确认交接"]');
      expect(confirmBtn).toBeTruthy();
      await act(async () => {
        confirmBtn!.click();
      });
      expect(handoffSpy).toHaveBeenCalledWith(
        "t-hc",
        expect.objectContaining({ agentId: "mock", autoSendFirstMessage: true }),
        expect.any(String),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("7. Round 1 P1-11: preserves authoritative '请解释 /compact' and 'Reply only OK. No tools.' on ACP reconnect with 1 bubble while filtering unauthoritative internal turns", () => {
    const dir = makeTempDir("wave0-p1-11-");
    const tStore = new TranscriptStore(dir);
    const threadId = "t-p1-11";
    const ts = "2026-12-14T15:00:00.000Z";

    tStore.append({
      itemId: "u-explain-compact",
      threadId,
      createdAt: ts,
      type: "user",
      text: "请解释 /compact",
      creationSource: "user",
      userTextAuthoritative: true,
    });
    tStore.append({
      itemId: "a-explain-compact",
      threadId,
      createdAt: ts,
      type: "assistant",
      text: "/compact 用于压缩会话上下文。",
      status: "completed",
    });
    tStore.append({
      itemId: "u-literal-probe",
      threadId,
      createdAt: ts,
      type: "user",
      text: "Reply only OK. No tools.",
      creationSource: "user",
      userTextAuthoritative: true,
    });
    tStore.append({
      itemId: "a-literal-probe",
      threadId,
      createdAt: ts,
      type: "assistant",
      text: "OK",
      status: "completed",
    });

    // Read-time projection must preserve both authoritative human turns and their replies.
    const projectedBefore = projectRetryLineage(tStore.read(threadId));
    expect(projectedBefore.map((i) => i.itemId)).toEqual([
      "u-explain-compact",
      "a-explain-compact",
      "u-literal-probe",
      "a-literal-probe",
    ]);

    // Simulate ACP reconnect replay containing both real user turns AND an unauthoritative internal /compact turn.
    const history: LoadingHistoryState = {
      targetSid: "sid-p1-11",
      turns: [
        {
          userText: "请解释 /compact",
          parts: [{ type: "assistant", text: "/compact 用于压缩会话上下文。", blocks: [{ type: "text", text: "/compact 用于压缩会话上下文。" }] }],
          tools: [],
        },
        {
          userText: "/compact",
          parts: [{ type: "assistant", text: "Compacted", blocks: [{ type: "text", text: "Compacted" }] }],
          tools: [],
        },
        {
          userText: "Reply only OK. No tools.",
          parts: [{ type: "assistant", text: "OK", blocks: [{ type: "text", text: "OK" }] }],
          tools: [],
        },
        {
          userText: "Reply only OK. No tools.",
          parts: [{ type: "assistant", text: "OK", blocks: [{ type: "text", text: "OK" }] }],
          tools: [],
        },
        {
          userText: "未本地落盘的恢复提问",
          parts: [{ type: "assistant", text: "恢复回复", blocks: [{ type: "text", text: "恢复回复" }] }],
          tools: [],
        },
      ],
      stagedImages: new Set(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 8 },
      textBytes: 0,
      overflowed: false,
    };

    const emitted: unknown[] = [];
    const host = {
      store: tStore,
      bus: { emit: (ev: unknown) => emitted.push(ev) },
      questions: new Map(),
      closedQuestions: new Map(),
      db: { thread: () => ({ status: "idle" }) },
    } as unknown as EngineHost;

    reconcileLoadedHistory(host, threadId, { cwd: dir } as Session, history);

    const after = projectRetryLineage(tStore.read(threadId));
    const userTexts = after.filter((i) => i.type === "user").map((i) => (i.type === "user" ? i.text : ""));
    expect(userTexts).toEqual(["请解释 /compact", "Reply only OK. No tools.", "未本地落盘的恢复提问"]);
    const recoveredUser = after.find((i) => i.type === "user" && i.text === "未本地落盘的恢复提问");
    expect(recoveredUser).toMatchObject({
      type: "user",
      createdBy: "acp_replay_recovery",
      userTextAuthoritative: false,
    });
  });

  it("8. Round 1 P1-12: buildHandoffContext & userOnly exclude schedule/bot/recovery/wrapper items, preserve clean legacy human items, and empty-handoff sends hidden+bot", async () => {
    const f = await fixture();
    const c = f.client;
    const src = await f.thread();
    const id = src.threadId;
    const tStore = new TranscriptStore(f.dataDir);
    const ts = "2026-12-14T16:00:00.000Z";

    // Clean legacy human item without creationSource -> must be preserved!
    tStore.append({ itemId: "u-legacy-human", threadId: id, createdAt: ts, type: "user", text: "老会话里没有 creationSource 的老板原话" });
    // Confirmed human turn
    tStore.append({ itemId: "u-new-human", threadId: id, createdAt: ts, type: "user", text: "新会话里的老板原话", creationSource: "user" });
    // Non-human / unverified sources -> must all be excluded!
    tStore.append({ itemId: "u-sched", threadId: id, createdAt: ts, type: "user", text: "定时任务触发", creationSource: "schedule" });
    tStore.append({ itemId: "u-bot", threadId: id, createdAt: ts, type: "user", text: "Bot 自动触发", creationSource: "bot" });
    tStore.append({ itemId: "u-recovery", threadId: id, createdAt: ts, type: "user", text: "ACP 回放恢复气泡", createdBy: "acp_replay_recovery" });
    tStore.append({ itemId: "u-handoff-auto", threadId: id, createdAt: ts, type: "user", text: EMPTY_HANDOFF_AUTO_TEXT, createdBy: "handoff_auto" });
    tStore.append({
      itemId: "u-ref-wrapper",
      threadId: id,
      createdAt: ts,
      type: "user",
      text: "引用对话 t-other · 标题\n请调用 read_thread 读取",
    });
    tStore.append({
      itemId: "u-handoff-wrapper",
      threadId: id,
      createdAt: ts,
      type: "user",
      text: "从 Mock / 原对话 接手。项目 P (p1)\n【老板全部原话（按时间正序，共 1 条）】\n1. abc",
    });

    const preview = await c.getHandoffPreview(id);
    expect(preview.userPromptCount).toBe(2);
    expect(preview.contextText).toContain("老会话里没有 creationSource 的老板原话");
    expect(preview.contextText).toContain("新会话里的老板原话");
    expect(preview.contextText).not.toContain("定时任务触发");
    expect(preview.contextText).not.toContain("Bot 自动触发");
    expect(preview.contextText).not.toContain("ACP 回放恢复气泡");
    expect(preview.contextText).not.toContain(EMPTY_HANDOFF_AUTO_TEXT);
    expect(preview.contextText).not.toContain("引用对话 t-other");
    expect(preview.contextText).not.toContain("从 Mock / 原对话 接手。");

    const userOnly = await c.getThreadDetail(id, undefined, { userOnly: true });
    expect(userOnly.items.map((i) => i.itemId)).toEqual(["u-legacy-human", "u-new-human"]);

    // Empty-input handoff passes hidden: true, creationSource: "bot", createdBy: "handoff_auto" to engine.sendMessage directly.
    const sendSpy = vi.spyOn(AcpEngine.prototype, "sendMessage");
    const child = await c.handoffThread(id, { agentId: "mock", autoSendFirstMessage: true }, undefined, "p1-12-empty-handoff");
    await f.done(child.threadId);
    expect(sendSpy).toHaveBeenCalledWith(
      child.threadId,
      expect.objectContaining({
        text: EMPTY_HANDOFF_AUTO_TEXT,
        hidden: true,
        creationSource: "bot",
        createdBy: "handoff_auto",
      }),
      false,
      undefined,
      expect.anything(),
    );
    const childDetail = await c.getThreadDetail(child.threadId);
    expect(childDetail.items.find((i) => i.type === "user")).toMatchObject({
      hidden: true,
      creationSource: "bot",
      createdBy: "handoff_auto",
    });
    expect(childDetail.userPrompts).toEqual([]);
  });

  it("9. Round 1 P2-2: grandchild A -> B -> C drawer follow-up writes subagent_notice into topRoot A (or drawerRootThreadId B when specified)", async () => {
    const f = await fixture();
    const c = f.client;
    const project = await f.project();
    const rootA = await c.createThread({ projectId: project.projectId, entryId: "mock", title: "主对话 A" });
    const childB = await c.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "子代理 B",
      parentThreadId: rootA.threadId,
    });
    const grandC = await c.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "孙子代理 C",
      parentThreadId: childB.threadId,
    });

    // Without drawerRootThreadId: walks up A -> B -> C and writes subagent_notice to top ancestor A
    await c.sendMessage(grandC.threadId, {
      requestId: randomUUID(),
      text: "从 A 抽屉追问孙子代理 C",
      workflowIds: [],
      creationSource: "user",
      fromSubagentDrawer: true,
    });
    await f.done(grandC.threadId);

    const detailA1 = await c.getThreadDetail(rootA.threadId);
    const detailB1 = await c.getThreadDetail(childB.threadId);
    expect(detailA1.items.filter((i) => i.type === "subagent_notice")).toHaveLength(1);
    expect(detailA1.items.find((i) => i.type === "subagent_notice")).toMatchObject({
      threadId: rootA.threadId,
      subagentThreadId: grandC.threadId,
      subagentTitle: "孙子代理 C",
      previewText: "从 A 抽屉追问孙子代理 C",
    });
    expect(detailB1.items.filter((i) => i.type === "subagent_notice")).toHaveLength(0);

    // With explicit verified drawerRootThreadId=B: writes subagent_notice to B
    await c.sendMessage(grandC.threadId, {
      requestId: randomUUID(),
      text: "在 B 主窗口抽屉里追问 C",
      workflowIds: [],
      creationSource: "user",
      fromSubagentDrawer: true,
      drawerRootThreadId: childB.threadId,
    });
    await f.done(grandC.threadId);

    const detailA2 = await c.getThreadDetail(rootA.threadId);
    const detailB2 = await c.getThreadDetail(childB.threadId);
    expect(detailA2.items.filter((i) => i.type === "subagent_notice")).toHaveLength(1);
    expect(detailB2.items.filter((i) => i.type === "subagent_notice")).toHaveLength(1);
    expect(detailB2.items.find((i) => i.type === "subagent_notice")).toMatchObject({
      threadId: childB.threadId,
      subagentThreadId: grandC.threadId,
      previewText: "在 B 主窗口抽屉里追问 C",
    });
  });

  it("10. Astra R2 P1-11 & P1-12: chunked ['请解释 ', '/compact'] merges cleanly without duplicate bubble or truncation, and legacy glued '原话/compactReply only OK. No tools.' never enters userOnly or handoff", async () => {
    const { appendLoadingUserChunk } = await import("../src/kernel/agent/replayMaintenanceFilter");
    const dir = makeTempDir();
    const tStore = new TranscriptStore(dir);
    const threadId = "t-r2-chunked";
    const ts = "2026-12-15T01:00:00.000Z";

    tStore.append({
      itemId: "u-chunked-local",
      threadId,
      createdAt: ts,
      type: "user",
      text: "请解释 /compact",
      creationSource: "user",
      userTextAuthoritative: true,
    });
    tStore.append({
      itemId: "a-chunked-local",
      threadId,
      createdAt: ts,
      type: "assistant",
      text: "解释内容",
      status: "completed",
    });

    const history: LoadingHistoryState = {
      targetSid: "sid-r2",
      turns: [],
      stagedImages: new Set(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 8 },
      textBytes: 0,
      overflowed: false,
    };
    appendLoadingUserChunk(history, "请解释 ", () => true);
    appendLoadingUserChunk(history, "/compact", () => true);
    expect(history.turns).toHaveLength(1);
    expect(history.turns[0]?.userText).toBe("请解释 /compact");
    history.turns[0]!.parts.push({ type: "assistant", text: "解释内容", blocks: [{ type: "text", text: "解释内容" }] });

    // Also include a brand-new unrecorded "请解释 /compact" turn -> must recover intact without trimming "/compact"
    const historyNoLocal: LoadingHistoryState = {
      targetSid: "sid-r2-nolocal",
      turns: [
        {
          userText: "请解释 /compact",
          parts: [{ type: "assistant", text: "无本地记录解释", blocks: [{ type: "text", text: "无本地记录解释" }] }],
          tools: [],
        },
      ],
      stagedImages: new Set(),
      imageBudget: { remainingBytes: 1024 * 1024, remainingCount: 8 },
      textBytes: 0,
      overflowed: false,
    };

    const host = {
      store: tStore,
      bus: { emit: () => {} },
      questions: new Map(),
      closedQuestions: new Map(),
      db: { thread: () => ({ status: "idle" }) },
    } as unknown as EngineHost;

    reconcileLoadedHistory(host, threadId, { cwd: dir } as Session, history);
    const afterChunked = projectRetryLineage(tStore.read(threadId));
    expect(afterChunked.filter((i) => i.type === "user").map((i) => (i.type === "user" ? i.text : ""))).toEqual([
      "请解释 /compact",
    ]);

    const tNoLocal = "t-r2-nolocal";
    reconcileLoadedHistory(host, tNoLocal, { cwd: dir } as Session, historyNoLocal);
    const afterNoLocal = projectRetryLineage(tStore.read(tNoLocal));
    expect(afterNoLocal.filter((i) => i.type === "user").map((i) => (i.type === "user" ? i.text : ""))).toEqual([
      "请解释 /compact",
    ]);

    // Legacy baseline ffdb749 contaminated recovery item (`userTextAuthoritative: true`, `creationSource: undefined`)
    const legacyDirty: TranscriptItem = {
      type: "user",
      itemId: "u-legacy-dirty",
      threadId,
      createdAt: ts,
      text: "原话/compactReply only OK. No tools.",
      userTextAuthoritative: true,
    };
    const rawItems: TranscriptItem[] = [
      { type: "user", itemId: "u-clean", threadId, createdAt: ts, text: "干净原话", creationSource: "user" },
      legacyDirty,
    ];
    expect(threadPage(rawItems, new URLSearchParams("userOnly=1")).items.map((i) => i.itemId)).toEqual(["u-clean"]);
    const sanitizedItems = projectRetryLineage(rawItems);
    expect(threadPage(sanitizedItems, new URLSearchParams("userOnly=1")).items.map((i) => i.itemId)).toEqual(["u-clean"]);
    const hc = buildHandoffContext({
      thread: {
        threadId,
        projectId: "p1",
        entryId: "mock",
        title: "T",
        status: "idle",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        createdAt: ts,
        updatedAt: ts,
        lastActivityAt: ts,
      },
      projectName: "P",
      sourceLabel: "Mock",
      allItems: rawItems,
      touchedFiles: [],
    });
    expect(hc.userPromptCount).toBe(1);
    expect(hc.contextText).toContain("干净原话");
    expect(hc.contextText).not.toContain("原话/compact");
  });
});
