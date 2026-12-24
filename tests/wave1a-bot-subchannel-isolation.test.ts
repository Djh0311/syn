import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  BOT_MEMORY_MAX_BYTES,
} from "../src/shared/contracts/botMemory";
import { ROOM_BOT_MEMORY_BLOCK_MAX_BYTES } from "../src/shared/contracts/rooms";
import { BotManager, DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS, type BotManagerDeps } from "../src/kernel/botManager";
import { BotMemoryStore } from "../src/kernel/bots/botMemoryStore";
import { classifyRoomError } from "../src/kernel/bots/botSubchannel";
import { enqueuePendingCallback, readPendingCallbacks } from "../src/kernel/bots/pendingCallbacksStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { buildInboxReadModel } from "../src/kernel/alerts/inboxReadModel";
import { openingContext } from "../src/kernel/agent/openingContext";
import { createMcpDomain } from "../src/kernel/domains/mcpDomain";
import { createSessionsDomain } from "../src/kernel/domains/sessionsDomain";
import { createSystemDomain } from "../src/kernel/domains/systemDomain";
import { createAutomationDomain } from "../src/kernel/domains/automationDomain";
import { filterOrphanThreads } from "../src/kernel/memory/morningOrchestratorHelpers";
import { selectActiveBusinessProjects } from "../src/kernel/memory/projectAssistantFleet";
import { buildDistillDigest } from "../src/kernel/memory/distillApplyReceipts";
import { DailySummaryService } from "../src/kernel/memory/dailySummary";
import { DistillationPipeline } from "../src/kernel/memory/distiller";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { ModuleHost } from "../src/kernel/moduleHost";
import { kernelSnapshot } from "../src/kernel/modules/core";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import notificationsDomain from "../src/kernel/modules/notifications";
import { dispatchTurn } from "../src/kernel/agent/turnRunner";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import type { AcpEntryDescriptor, ThreadRecord } from "../src/shared/protocol";
import type { EngineHost } from "../src/kernel/agent/types";

const tempDirs: string[] = [];
function makeTmpDir(prefix = "syn-w1a-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeEntry(id = "codex"): AcpEntryDescriptor {
  return {
    id,
    label: id,
    command: id,
    installed: true,
    models: [{ modelId: "gpt-5", name: "gpt-5", contextWindow: 100_000 }],
    capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
  };
}

function createSubchannelHarness(opts?: {
  idleThresholdMs?: number;
  nowFn?: () => number;
  startThreadTurn?: BotManagerDeps["startThreadTurn"];
  sendRoomTurn?: BotManagerDeps["sendRoomTurn"];
  cancelThread?: BotManagerDeps["cancelThread"];
  runNativeCompact?: BotManagerDeps["runNativeCompact"];
}) {
  const dir = makeTmpDir();
  const db = new IndexDb(dir);
  const bus = new EventBus(() => {});
  const store = new TranscriptStore(dir);
  const deltaListeners = new Set<(ev: { threadId: string; itemId: string; delta: string }) => void>();
  const settledListeners = new Set<(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => void>();
  const permissions = new Map<string, string>();
  const disabledMcp = new Map<string, string[]>();
  const efforts = new Map<string, string | null | undefined>();
  const accountOverrides = new Map<string, { account?: string | null }>();
  const busyThreads = new Set<string>();
  const memoryStore = new BotMemoryStore(dir);

  const manager = new BotManager(
    db,
    bus,
    store,
    dir,
    {
      machineId: "node-local",
      getEntry: (id) => makeEntry(id),
      pickDefaultEntry: () => ({ entryId: "codex", modelId: "gpt-5" }),
      isThreadBusy: (tid) => busyThreads.has(tid),
      startThreadTurn: opts?.startThreadTurn ?? (async () => ({ runId: randomUUID() })),
      enqueueThreadTurn: async () => ({ runId: randomUUID() }),
      archiveThread: async (tid) => {
        db.update(tid, { archived: true });
      },
      setThreadPermission: (tid, mode) => {
        permissions.set(tid, mode);
      },
      setDisabledMcpNames: (tid, names) => {
        disabledMcp.set(tid, names);
      },
      setThreadEffort: (tid, effort) => {
        efforts.set(tid, effort);
      },
      getAccountOverride: (tid) => accountOverrides.get(tid),
      setAccountOverride: (tid, account) => {
        if (!account) accountOverrides.delete(tid);
        else accountOverrides.set(tid, { account });
      },
      switchThreadAccount: async (tid, account) => {
        accountOverrides.set(tid, { account });
        return { account };
      },
      runNativeCompact: opts?.runNativeCompact ?? (async () => ({ ok: false })),
      summarizeHandoff: async () => "交接摘要：继续推进。",
      botMemory: memoryStore,
      sendRoomTurn: opts?.sendRoomTurn,
      cancelThread: opts?.cancelThread,
      subscribeAssistantDelta: (fn) => {
        deltaListeners.add(fn);
        return () => deltaListeners.delete(fn);
      },
      subscribeThreadSettled: (fn) => {
        settledListeners.add(fn);
        return () => settledListeners.delete(fn);
      },
    },
    {
      idleThresholdMs: opts?.idleThresholdMs,
      nowFn: opts?.nowFn,
      botMemoryStore: memoryStore,
    },
  );

  return {
    dir,
    db,
    bus,
    store,
    manager,
    memoryStore,
    permissions,
    disabledMcp,
    efforts,
    accountOverrides,
    busyThreads,
    emitDelta(threadId: string, delta: string) {
      for (const fn of deltaListeners) fn({ threadId, itemId: "item-1", delta });
    },
    emitSettled(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") {
      for (const fn of settledListeners) fn(thread, outcome);
    },
  };
}

describe("Wave 1A: Bot subchannel base, per-thread locking, ledger tags & zero-leakage", () => {
  it("1. Per-thread lock concurrency: primary Bot chat and multiple room subchannels for the same botId run concurrently", async () => {
    let releasePrimary!: () => void;
    const primaryStarted = new Promise<void>((resolve) => {
      // resolved inside startThreadTurn
      void resolve;
    });
    let markPrimaryStarted!: () => void;
    const primaryWait = new Promise<void>((resolve) => {
      markPrimaryStarted = resolve;
    });
    void primaryStarted;

    const events: string[] = [];
    const h = createSubchannelHarness({
      startThreadTurn: async ({ thread }) => {
        events.push(`primary-start:${thread.threadId}`);
        markPrimaryStarted();
        await new Promise<void>((resolve) => {
          releasePrimary = resolve;
        });
        events.push(`primary-end:${thread.threadId}`);
        return { runId: randomUUID() };
      },
      sendRoomTurn: async ({ thread, text }) => {
        events.push(`room-start:${thread.threadId}`);
        if (text.includes("room-a")) {
          setTimeout(() => {
            h.emitDelta(thread.threadId, "片段A-");
            h.store.append({
              itemId: randomUUID(),
              threadId: thread.threadId,
              createdAt: new Date().toISOString(),
              type: "assistant",
              status: "completed",
              text: "片段A-完整结论",
            });
            const updated = h.db.update(thread.threadId, { status: "idle" });
            events.push(`room-settle:${thread.threadId}`);
            h.emitSettled(updated, "ok");
          }, 15);
        } else {
          setTimeout(() => {
            h.emitDelta(thread.threadId, "片段B");
            const updated = h.db.update(thread.threadId, { status: "idle" });
            events.push(`room-settle:${thread.threadId}`);
            h.emitSettled(updated, "ok");
          }, 10);
        }
        return { thread, runId: randomUUID() };
      },
    });

    const bot = h.manager.create({
      name: "架构师Bot",
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
      recipeContent: "我是架构师配方",
    });

    // Ensure two room subchannels for the SAME botId
    const subA = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-a",
      roomTitle: "讨论组 A",
      member: { memberId: "m1", label: "席位A", entryId: "codex", botId: bot.botId, modelId: "gpt-5" },
    });
    const subB = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-b",
      roomTitle: "讨论组 B",
      member: { memberId: "m2", label: "席位B", entryId: "codex", botId: bot.botId, modelId: "gpt-5" },
    });

    // Launch primary 1:1 Bot turn and keep it blocked mid-flight
    const primaryPromise = h.manager.sendMessage(bot.botId, {
      requestId: randomUUID(),
      text: "主对话任务",
    });
    await primaryWait;

    // While primary 1:1 turn is blocked, run BOTH room sub-channels concurrently!
    const deltasA: string[] = [];
    const [resA, resB] = await Promise.all([
      h.manager.roomSubchannels.executeTurn({
        threadId: subA.thread.threadId,
        prompt: "room-a 请回答",
        ledger: { roundId: "r1", memberId: "m1", account: "acc-a", machine: "node-local", retryRelation: "initial" },
        onDelta: (d) => deltasA.push(d),
      }),
      h.manager.roomSubchannels.executeTurn({
        threadId: subB.thread.threadId,
        prompt: "room-b 请回答",
        ledger: { roundId: "r1", memberId: "m2", account: "acc-b", machine: "node-local", retryRelation: "initial" },
      }),
    ]);

    expect(resA.ok).toBe(true);
    expect(resA.content).toBe("片段A-完整结论");
    expect(deltasA).toEqual(["片段A-"]);
    expect(resB.ok).toBe(true);
    expect(resB.content).toBe("片段B");
    expect(events.some((e) => e.startsWith("primary-end:"))).toBe(false);

    // Now unblock primary turn
    releasePrimary();
    const primaryRes = await primaryPromise;
    expect(primaryRes.thread.threadId).not.toBe(subA.thread.threadId);
    expect(primaryRes.thread.threadId).not.toBe(subB.thread.threadId);
    h.db.sql.close();
  });

  it("2. ensureSubchannel isolation, pendingCallbacks non-drain, error classification, cancelTurn, switchAccount, idle-sweep & heal exclusion", async () => {
    let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const cancelledThreads: string[] = [];
    const h = createSubchannelHarness({
      idleThresholdMs: DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS,
      nowFn: () => nowMs,
      cancelThread: async (tid) => {
        cancelledThreads.push(tid);
        const t = h.db.update(tid, { status: "idle" });
        h.emitSettled(t, "cancelled");
      },
      sendRoomTurn: async ({ thread }) => {
        h.db.update(thread.threadId, { status: "running" });
        return { thread, runId: randomUUID() };
      },
    });

    const bot = h.manager.create({
      name: "全能Bot",
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
      recipeContent: "固定配方正文",
    });
    h.memoryStore.writeMemory(bot.botId, "Bot 薄记忆要点");
    enqueuePendingCallback(path.join(h.dir, "bots"), bot.botId, {
      subagentThreadId: "sub-1",
      title: "子代理任务",
      statusLabel: "完成",
      conclusion: "待主对话消费",
      settledAt: new Date(nowMs).toISOString(),
    });

    const ensured = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-1",
      roomTitle: "架构会诊",
      roomTopic: "讨论隔离",
      roomMemory: "讨论组历史拍板",
      member: {
        memberId: "seat-1",
        label: "主审",
        entryId: "codex",
        botId: bot.botId,
        modelId: "gpt-5",
        effort: "high",
        roleHint: "严格审查边界",
        accountOverride: "acct-override",
      },
    });

    expect(ensured.recreated).toBe(true);
    expect(ensured.thread.originKind).toBe("room");
    expect(ensured.thread.originId).toBe("room-1:seat-1");
    // 旧预期：讨论组子通道硬写 permissionMode = "bypass" 并清空 disabledMcpNames 为 []
    // 新预期：按 B-P0-5 拍板，讨论组子通道不再强写 bypass（默认 ask，不清空禁用 MCP 列表）
    // 依据：Wave 1 B-P0-5
    expect(h.permissions.get(ensured.thread.threadId)).toBe("ask");
    expect(h.disabledMcp.get(ensured.thread.threadId)).toBeUndefined();
    expect(h.efforts.get(ensured.thread.threadId)).toBe("high");
    expect(h.accountOverrides.get(ensured.thread.threadId)?.account).toBe("acct-override");
    expect(h.manager.get(bot.botId).activeThreadId ?? null).toBeNull();

    const bootstrap = h.db.getThreadBootstrapContext(ensured.thread.threadId) ?? "";
    expect(bootstrap).toContain("固定配方正文");
    expect(bootstrap).toContain("Bot 薄记忆要点");
    expect(bootstrap).toContain("讨论组历史拍板");
    expect(bootstrap).toContain("严格审查边界");
    expect(bootstrap).not.toContain("待主对话消费");
    expect(readPendingCallbacks(path.join(h.dir, "bots"), bot.botId).items).toHaveLength(1);

    // Re-ensuring returns existing thread without recreation
    const reused = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-1",
      roomTitle: "架构会诊",
      member: { memberId: "seat-1", label: "主审", entryId: "codex", botId: bot.botId, accountOverride: "acct-override" },
      existingThreadId: ensured.thread.threadId,
    });
    expect(reused.recreated).toBe(false);
    expect(reused.thread.threadId).toBe(ensured.thread.threadId);

    // P1-04: Changing botId (e.g. Steward host Bot A -> Bot B) or targetProjectId MUST NOT reuse existing thread
    const botB = h.manager.create({
      name: "替补Bot",
      entryId: "codex",
      modelId: "gpt-5",
      mode: "persistent",
    });
    const hostThreadA = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-p104",
      roomTitle: "所有权校验组",
      member: { memberId: "__steward__", label: "AI 管家", entryId: "codex", botId: bot.botId },
    });
    const replacedHost = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-p104",
      roomTitle: "所有权校验组",
      member: { memberId: "__steward__", label: "AI 管家", entryId: "codex", botId: botB.botId },
      existingThreadId: hostThreadA.thread.threadId,
    });
    expect(replacedHost.recreated).toBe(true);
    expect(replacedHost.thread.threadId).not.toBe(hostThreadA.thread.threadId);
    expect(replacedHost.previousThreadId).toBe(hostThreadA.thread.threadId);
    expect(h.db.thread(hostThreadA.thread.threadId).archived).toBe(true);

    const bizProjDir = path.join(h.dir, "biz-proj-p104");
    fs.mkdirSync(bizProjDir, { recursive: true });
    const bizProj = h.db.createProject("node-local", "BizProj", bizProjDir);
    const movedProject = await h.manager.roomSubchannels.ensureSubchannel({
      roomId: "room-p104",
      roomTitle: "所有权校验组",
      targetProjectId: bizProj.projectId,
      member: { memberId: "__steward__", label: "AI 管家", entryId: "codex", botId: botB.botId },
      existingThreadId: replacedHost.thread.threadId,
    });
    expect(movedProject.recreated).toBe(true);
    expect(movedProject.thread.projectId).toBe(bizProj.projectId);
    expect(h.db.thread(replacedHost.thread.threadId).archived).toBe(true);

    // switchAccount(null) clears override
    expect(await h.manager.roomSubchannels.switchAccount(ensured.thread.threadId, null)).toEqual({ account: null });
    expect(h.accountOverrides.has(ensured.thread.threadId)).toBe(false);

    // Abort signal cancels running room turn cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const cancelledOutcome = await h.manager.roomSubchannels.executeTurn({
      threadId: ensured.thread.threadId,
      prompt: "阻塞问题",
      ledger: { roundId: "r2", memberId: "seat-1", account: null, machine: "node-local", retryRelation: "initial" },
      signal: ac.signal,
    });
    expect(cancelledThreads).toContain(ensured.thread.threadId);
    expect(cancelledOutcome.ok).toBe(false);
    expect(cancelledOutcome.errorCategory).toBe("cancelled");

    // Error classification coverage
    expect(classifyRoomError(new Error("HTTP 401 invalid_grant"))).toBe("auth_expired");
    expect(classifyRoomError(new Error("429 quota exhausted"))).toBe("quota_rate_limit");
    expect(classifyRoomError(new Error("ECONNRESET socket hang up"))).toBe("network");
    expect(classifyRoomError(new Error("400 unsupported model"))).toBe("invalid_params");
    expect(classifyRoomError(new Error("mcp tool execution failed"))).toBe("tool_error");

    // Idle rollover: room subchannel with 1 token NEVER rolls over, while primary Bot chat DOES roll over after 2h idle
    const sysProj = h.manager.ensureBotSystemProject(false);
    const primaryOld = h.db.createThread(sysProj.projectId, "codex", "主对话", "gpt-5", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    h.db.updateBot(bot.botId, { activeThreadId: primaryOld.threadId, status: "idle" });
    h.db.update(primaryOld.threadId, { usageUsed: 1, usageSize: 100_000, status: "idle", lastActivityAt: new Date(nowMs).toISOString() });
    h.db.update(ensured.thread.threadId, { usageUsed: 1, usageSize: 100_000, status: "idle", lastActivityAt: new Date(nowMs).toISOString() });

    // Create an errored room subchannel AND a superseded errored bot thread
    const erroredRoomThread = h.db.createThread(sysProj.projectId, "codex", "报错子通道", "gpt-5", {
      originKind: "room",
      originId: "room-err:seat-1",
      botId: bot.botId,
    });
    h.db.update(erroredRoomThread.threadId, { status: "error", errorMessage: "room err" });
    const supersededBotThread = h.db.createThread(sysProj.projectId, "codex", "旧主对话报错", "gpt-5", {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    h.db.update(supersededBotThread.threadId, { status: "error", errorMessage: "old bot err" });

    h.manager.initDefaults(false);
    expect(h.db.thread(erroredRoomThread.threadId).archived).toBe(false);
    expect(h.db.thread(supersededBotThread.threadId).archived).toBe(true);

    // Advance 2h+ and run idle sweep
    nowMs += DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS + 60_000;
    await h.manager.sweepIdleBots(() => true);
    expect(h.db.thread(primaryOld.threadId).archived).toBe(true);
    expect(h.db.thread(ensured.thread.threadId).archived).toBe(false);
    h.db.sql.close();
  });

  it("3. BotMemoryStore.appendApprovedRoomConclusion serializes concurrent writes, enforces 1536B block & 8192B eviction", async () => {
    const dir = makeTmpDir();
    const store = new BotMemoryStore(dir);
    const botId = "bot-mem-1";

    // Seed manual notes
    const manualNotes = "# 人工笔记\n- 严禁自动改动核心路由。\n- 保留此行手工备注。";
    store.writeMemory(botId, manualNotes);

    // 5 concurrent appends for the same botId
    await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        store.appendApprovedRoomConclusion(botId, {
          roomId: `room-${i}`,
          roundId: `round-${i}`,
          roomTitle: `会诊-${i}`,
          approvedAt: "2026-12-15T01:00:00Z",
          conclusionMarkdown: `第 ${i} 条拍板结论：` + "细节".repeat(120),
        }),
      ),
    );

    const docAfter5 = store.readMemory(botId);
    for (let i = 1; i <= 5; i++) {
      expect(docAfter5.content).toContain(`<!-- auto:room-conclusion:room-${i}:round-${i} -->`);
    }
    expect(docAfter5.content).toContain("保留此行手工备注");

    // Idempotent replace for existing (room-3, round-3)
    await store.appendApprovedRoomConclusion(botId, {
      roomId: "room-3",
      roundId: "round-3",
      roomTitle: "会诊-3",
      approvedAt: "2026-12-15T02:00:00Z",
      conclusionMarkdown: "更新后的第 3 条拍板",
    });
    const docAfterReplace = store.readMemory(botId);
    expect(docAfterReplace.content.match(/<!-- auto:room-conclusion:room-3:round-3 -->/g)).toHaveLength(1);
    expect(docAfterReplace.content).toContain("更新后的第 3 条拍板");

    // Oversized single block must be <= 1,536 UTF-8 bytes
    await store.appendApprovedRoomConclusion(botId, {
      roomId: "room-big",
      roundId: "round-big",
      roomTitle: "超长拍板",
      approvedAt: "2026-12-15T03:00:00Z",
      conclusionMarkdown: "长文".repeat(1500),
    });
    const afterBig = store.readMemory(botId);
    const bigMatch = /<!-- auto:room-conclusion:room-big:round-big -->[\s\S]*?<!-- \/auto:room-conclusion:room-big:round-big -->/.exec(
      afterBig.content,
    );
    expect(bigMatch).toBeTruthy();
    expect(Buffer.byteLength(bigMatch![0], "utf8")).toBeLessThanOrEqual(ROOM_BOT_MEMORY_BLOCK_MAX_BYTES);

    // Push past 8,192 bytes and confirm oldest auto:room-conclusion blocks are evicted while manual notes remain
    for (let k = 1; k <= 8; k++) {
      await store.appendApprovedRoomConclusion(botId, {
        roomId: `overflow-${k}`,
        roundId: `r-${k}`,
        roomTitle: `扩容-${k}`,
        approvedAt: "2026-12-15T04:00:00Z",
        conclusionMarkdown: `第${k}轮:` + "核心结论".repeat(150),
      });
    }
    const finalDoc = store.readMemory(botId);
    expect(finalDoc.bytes).toBeLessThanOrEqual(BOT_MEMORY_MAX_BYTES);
    expect(finalDoc.content).toContain("严禁自动改动核心路由");
    expect(finalDoc.content).toContain("保留此行手工备注");
    expect(finalDoc.content).not.toContain("<!-- auto:room-conclusion:room-1:r-1 -->");
    expect(finalDoc.content).toContain("<!-- auto:room-conclusion:overflow-8:r-8 -->");
  });

  it("4. Ledger tags (roomId, roundId, memberId, account, machineId, retryRelation) persist into TurnUsageRecord", () => {
    const dir = makeTmpDir();
    const record = recordTurn(
      dir,
      {
        id: "run-room-1",
        threadId: "thread-room-1",
        projectId: "proj-1",
        entryId: "codex",
        model: "gpt-5",
        effort: "high",
        status: "ok",
        durationMs: 420,
        retryCount: 1,
        roomId: "room-arch",
        roundId: "round-7",
        memberId: "seat-codex",
        machineId: "win-host",
        retryRelation: "retry_seat",
        roomAccount: "fallback@example.test",
      },
      { source: "gateway", account: "acct@example.test", alias: "A1", why: null },
      { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    );

    expect(record.roomId).toBe("room-arch");
    expect(record.roundId).toBe("round-7");
    expect(record.memberId).toBe("seat-codex");
    expect(record.machineId).toBe("win-host");
    expect(record.retryRelation).toBe("retry_seat");
    expect(record.account).toBe("acct@example.test");

    // Fallback to roomAccount when route.account is absent
    const fallbackRecord = recordTurn(
      dir,
      {
        id: "run-room-2",
        threadId: "thread-room-1",
        projectId: "proj-1",
        entryId: "codex",
        model: "gpt-5",
        effort: null,
        status: "ok",
        durationMs: 300,
        retryCount: 0,
        roundId: "round-8",
        memberId: "seat-codex",
        machineId: "win-host",
        retryRelation: "initial",
        roomAccount: "room-acct@example.test",
      },
      undefined,
      { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    );
    expect(fallbackRecord.account).toBe("room-acct@example.test");

    // [旧预期：ledgerRows(dir) → 新预期：readRequestLedger(dir).rows → 依据：波次 2 包 2B 物理删旧]
    const loaded = readRequestLedger(dir).rows;
    expect(loaded).toHaveLength(2);
    expect(loaded.find((r) => r.id === "run-room-1")?.roundId).toBe("round-7");
    expect(loaded.find((r) => r.id === "run-room-2")?.account).toBe("room-acct@example.test");
  });

  it("5. Zero-leakage assertions across snapshot, conversations, WS, eligible, orphans, fleet, inbox, distill, notifications, MCP & openingContext", async () => {
    const dir = makeTmpDir();
    const projectDir = path.join(dir, "workspace-biz");
    fs.mkdirSync(projectDir, { recursive: true });
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const host = new ModuleHost();
    const proj = db.createProject("node-local", "BizProj", projectDir);
    const userThread = db.createThread(proj.projectId, "codex", "用户普通会话", "gpt-5", { originKind: "user" });
    const roomThread = db.createThread(proj.projectId, "codex", "讨论组 · 席位1", "gpt-5", {
      originKind: "room",
      originId: "room-1:seat-1",
      bootstrapContext: "room bootstrap",
    });
    db.update(roomThread.threadId, { status: "error", errorMessage: "room seat failure" });

    // SessionsDomain: WS broadcast suppression + eligible()
    const sessions = createSessionsDomain({
      db,
      dir,
      bus,
      host,
      entry: (id) => makeEntry(id),
      notify: () => {},
      kernelEnv: () => ({}),
      healthy: () => true,
      getMemory: () => undefined,
      getWorkflows: () => undefined,
      getBots: () => {
        throw new Error("unused");
      },
      resolveManagedModel: async () => ({}),
      defaultMcp: { name: "syn", command: "node", args: [], env: [] },
    });

    expect(sessions.eligible(userThread)).toBe(true);
    expect(sessions.eligible(roomThread)).toBe(false);

    const sentFrames: string[] = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (payload: string) => sentFrames.push(payload),
      terminate: vi.fn(),
    } as unknown as WebSocket;

    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 1,
      event: { type: "thread-updated", thread: sessions.engine.meta.thread(roomThread) },
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 2,
      event: { type: "assistant-delta", threadId: roomThread.threadId, itemId: "i1", delta: "secret-delta" },
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 3,
      event: { type: "thought-delta", threadId: roomThread.threadId, itemId: "i1", delta: "thought" },
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 4,
      event: {
        type: "transcript-item",
        item: { itemId: "i2", threadId: roomThread.threadId, createdAt: new Date().toISOString(), type: "assistant", status: "completed", text: "hidden" },
      },
    });
    // P0-01: usage-update, approval-resolved, and post-delete thread-deleted for room threads are also suppressed
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 41,
      event: { type: "usage-update", threadId: roomThread.threadId, usageUsed: 10, usageSize: 100 },
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 42,
      event: { type: "approval-resolved", threadId: roomThread.threadId, approvalId: "appr-room-1", optionId: null },
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 5,
      event: { type: "thread-updated", thread: sessions.engine.meta.thread(userThread) },
    });
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toContain(userThread.threadId);

    // P0-01: thread-deleted stays suppressed even after SQLite deletion removes thread row
    const ephemeralRoomThread = db.createThread(proj.projectId, "codex", "临时子通道", "gpt-5", {
      originKind: "room",
      originId: "room-1:seat-temp",
    });
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 51,
      event: { type: "thread-updated", thread: sessions.engine.meta.thread(ephemeralRoomThread) },
    });
    db.sql.prepare("DELETE FROM threads WHERE thread_id=?").run(ephemeralRoomThread.threadId);
    sessions.send(fakeWs, {
      type: "event",
      epoch: "e1",
      seq: 52,
      event: { type: "thread-deleted", threadId: ephemeralRoomThread.threadId },
    });
    expect(sentFrames).toHaveLength(1);

    // McpDomain: originKind === "room" gets defaultMcp when SYN_V2_DISABLE_DEFAULT_MCP=1
    const prevDisableMcp = process.env.SYN_V2_DISABLE_DEFAULT_MCP;
    process.env.SYN_V2_DISABLE_DEFAULT_MCP = "1";
    try {
      const mcpDomain = createMcpDomain({
        dir,
        bus,
        getGateway: () => ({ getRouting: async () => ({ mcpConnections: [] } as never) }),
      });
      let capturedProvider: ((t?: ThreadRecord) => unknown[]) | undefined;
      mcpDomain.attachEngine({
        setMcpServersProvider: (fn: (t?: ThreadRecord) => unknown[]) => {
          capturedProvider = fn;
        },
      } as never);
      const roomMcp = capturedProvider!(roomThread) as Array<{ name?: string }>;
      expect(roomMcp.some((s) => s.name === "syn")).toBe(true);
    } finally {
      if (prevDisableMcp === undefined) delete process.env.SYN_V2_DISABLE_DEFAULT_MCP;
      else process.env.SYN_V2_DISABLE_DEFAULT_MCP = prevDisableMcp;
    }

    // openingContext: originKind === "room" is startupEligible even with bootstrapContext
    const opening = await openingContext(
      {
        db,
        store: sessions.store,
        meta: sessions.engine.meta,
        servers: [],
        getMcpProvider: () => undefined,
        getStartupContextProvider: () => ({
          getPromptBlock: () => "## Startup Memory",
          markApplied: () => {},
        }),
      } as unknown as EngineHost,
      roomThread,
      makeEntry("codex"),
      false,
    );
    expect(opening.startup).toBe("## Startup Memory");
    expect(opening.prefixParts.some((p) => p.includes("Startup Memory"))).toBe(true);

    // kernelSnapshot + conversations GET /api/threads & active-threads + inboxReadModel + filterOrphanThreads + fleet + distill + notifications
    const fakeRoomApproval = {
      approvalId: "appr-room-1",
      threadId: roomThread.threadId,
      title: "Room approval",
      kind: "edit",
      rawInput: {},
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      createdAt: new Date().toISOString(),
    };
    const fakeUserApproval = {
      approvalId: "appr-user-1",
      threadId: userThread.threadId,
      title: "User approval",
      kind: "edit",
      rawInput: {},
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      createdAt: new Date().toISOString(),
    };
    const systemDomain = createSystemDomain({
      db,
      dir,
      machine: { machineId: "node-local", displayName: "Local", platform: "linux", arch: "x64", isLocal: true } as never,
      bus,
      host,
      capabilities: { revision: 1, listCapabilities: () => [] } as never,
      getBaseUrl: () => "http://127.0.0.1:0",
      getEngine: () => sessions.engine,
      getBots: () => automation.bots,
      getMcp: () => ({} as never),
    });
    const automation = createAutomationDomain({
      db,
      dir,
      bus,
      machine: { machineId: "node-local", displayName: "Local", platform: "linux", arch: "x64", isLocal: true } as never,
      host,
      audit: systemDomain.audit,
      settings: systemDomain.settings,
      commands: systemDomain.commands,
      definitions: systemDomain.definitions,
      catalog: () => new Map([["codex", makeEntry("codex")]]),
      entry: (id) => makeEntry(id),
      notify: systemDomain.notify,
      getEngine: () => sessions.engine,
      getStore: () => sessions.store,
      getDeleting: () => sessions.deleting,
      archiveThread: sessions.archiveThread,
      tryReconcileMemoryJobs: () => {},
      botMemoryStore: systemDomain.botMemoryStore,
    });
    expect(automation.bots.memoryStore).toBe(systemDomain.botMemoryStore);

    const mockEngine = Object.assign(Object.create(sessions.engine), {
      pending: (tid?: string) =>
        [fakeRoomApproval, fakeUserApproval].filter((a) => !tid || a.threadId === tid),
      pendingQuestions: () => [
        {
          threadId: roomThread.threadId,
          card: { toolCallId: "q-room", createdAt: new Date().toISOString(), status: "pending", questions: [{ question: "Room Q?" }] },
        },
      ],
    });
    const mockCtx = {
      dir,
      db,
      bus,
      store: sessions.store,
      machine: { machineId: "node-local", displayName: "Local", platform: "linux", arch: "x64", isLocal: true },
      modules: () => [{ id: "core", name: "core", status: "healthy", faultCount: 0 }],
      descriptors: () => [makeEntry("codex")],
      terminals: { list: () => [] },
      registry: { listCommands: () => [] },
      engine: mockEngine,
      bots: automation.bots,
      gavel: { listTickets: () => [] },
      healthy: () => false,
      deleting: sessions.deleting,
      outbox: systemDomain.outbox,
      deliver: systemDomain.deliver,
      events: host.eventBus,
    } as never;

    const snap = kernelSnapshot(mockCtx);
    expect(snap.threads.map((t) => t.threadId)).toEqual([userThread.threadId]);
    expect(snap.pendingApprovals.map((a) => a.approvalId)).toEqual(["appr-user-1"]);

    const convThreads = await handleConversations(mockCtx, {
      section: "threads",
      id: "",
      action: "",
      sub: "",
      rest: [],
      url: new URL("http://localhost/api/threads"),
      method: "GET",
      data: {},
      headers: {},
    } as never);
    expect((convThreads as ThreadRecord[]).map((t) => t.threadId)).toEqual([userThread.threadId]);

    // P0-01: /api/threads/:roomThreadId returns 404 for GET/PATCH/POST/DELETE, and @thread: ignores room threads
    for (const method of ["GET", "PATCH", "DELETE"] as const) {
      await expect(
        handleConversations(mockCtx, {
          section: "threads",
          id: roomThread.threadId,
          action: "",
          sub: "",
          rest: [],
          url: new URL(`http://localhost/api/threads/${roomThread.threadId}`),
          method,
          data: method === "PATCH" ? { title: "hijack" } : {},
          headers: {},
        } as never),
      ).rejects.toMatchObject({ status: 404 });
    }
    const launchedPrompts: string[] = [];
    const dispatchHost = {
      dir,
      db,
      meta: sessions.engine.meta,
      store: sessions.store,
      bus,
      queues: new Map(),
      sessions: new Map(),
      questions: new Map(),
      startCallbacks: [],
      preflightCwd: () => {},
      busy: () => false,
      getAutoResume: () => undefined,
      lookup: (eid: string) => makeEntry(eid),
      summary: (t: ThreadRecord) => `SUMMARY:${t.threadId}:${t.title}`,
      launch: async (_t: ThreadRecord, _e: unknown, prompt: string) => {
        launchedPrompts.push(prompt);
      },
      isDisposed: () => false,
    } as unknown as EngineHost;
    dispatchTurn(
      dispatchHost,
      userThread.threadId,
      {
        requestId: randomUUID(),
        text: `检查 @thread:${roomThread.threadId}`,
        referencedThreadIds: [roomThread.threadId],
      },
      randomUUID(),
    );
    expect(launchedPrompts[0]).not.toContain(`SUMMARY:${roomThread.threadId}`);
    const lastStored = sessions.store.read(userThread.threadId).at(-1);
    expect(lastStored?.type === "user" ? lastStored.referencedThreads : undefined).toBeUndefined();
    db.update(userThread.threadId, { status: "idle" });

    db.update(roomThread.threadId, { status: "running" });
    const activeThreads = await handleConversations(mockCtx, {
      section: "projects",
      id: proj.projectId,
      action: "active-threads",
      sub: "",
      rest: [],
      url: new URL(`http://localhost/api/projects/${proj.projectId}/active-threads`),
      method: "GET",
      data: {},
      headers: {},
    } as never);
    expect(activeThreads).toEqual([]);
    db.update(roomThread.threadId, { status: "error", errorMessage: "room seat failure" });

    // Morning orphan threads & Project Assistant Fleet & Distill & DailySummary
    expect(filterOrphanThreads([userThread, roomThread], [proj], new Set(), 0).map((t) => t.threadId)).toEqual([
      userThread.threadId,
    ]);
    const fleetSel = await selectActiveBusinessProjects(
      {
        nodeId: "node-local",
        machineLabel: "Local",
        isLocal: true,
        projects: [proj],
        threads: [roomThread],
        bots: [],
        rooms: [],
      },
      { inspectLocalFiles: async () => ({ changed: false, latestMtimeMs: null, recentPaths: [], latestGitCommitMs: null }) },
    );
    expect(fleetSel.activeProjects).toEqual([]);

    const mdStore = new MarkdownStore(dir, path.join(dir, "kb"));
    const digest = buildDistillDigest({ store: mdStore, threads: [userThread, roomThread], projects: [proj] });
    expect(digest.backtrackThreads.map((b) => b.threadId)).not.toContain(roomThread.threadId);

    const readTranscriptSpy = vi.fn(async () => []);
    const dailySvc = new DailySummaryService(
      new DistillationPipeline(mdStore, {} as never, {
        resolveEntry: () => ({ entryId: "codex", automationAllowed: true }),
        runPrompt: async () => ({ ok: true, text: "ok", entryId: "codex" }),
      }),
    );
    await dailySvc.runDailySummary({
      threads: [roomThread],
      projects: [proj],
      readTranscript: readTranscriptSpy,
      readTouchedFiles: async () => [],
      day: new Date().toISOString().slice(0, 10),
    });
    expect(readTranscriptSpy).not.toHaveBeenCalled();

    // InboxReadModel: excludes room approval, room question, and room thread_error
    const inbox = await buildInboxReadModel(mockCtx);
    const roomInboxItems = inbox.items.filter(
      (i) => i.id.includes(roomThread.threadId) || i.id.includes("appr-room-1"),
    );
    expect(roomInboxItems).toEqual([]);

    // Notifications module: ignores room thread.settled & turn_error & approval.requested
    notificationsDomain.init!(mockCtx);
    const beforeDeliveries = systemDomain.outbox.replay({ limit: 50 }).entries.length;
    await host.eventBus.emit("thread.settled", { thread: roomThread, outcome: "error" });
    await host.eventBus.emit("turn_error", { threadId: roomThread.threadId, message: "boom" });
    await host.eventBus.emit("approval.requested", fakeRoomApproval);
    expect(systemDomain.outbox.replay({ limit: 50 }).entries.length).toBe(beforeDeliveries);
    await notificationsDomain.dispose();

    await sessions.engine.dispose();
    await automation.bots.dispose();
    db.sql.close();
  });
});
