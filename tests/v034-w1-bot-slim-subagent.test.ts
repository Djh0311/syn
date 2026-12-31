import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BotDoneEntry, BotMemoryDoc, BotMemoryStoreApi } from "../src/shared/contracts/botMemory";
import { entries as loadAcpEntries, type Entry } from "../src/kernel/acpEntries";
import { BotManager, type BotManagerDeps, type BotManagerOptions } from "../src/kernel/botManager";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { fixture } from "./kernelFixture";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

function createBotMemorySpy(): BotMemoryStoreApi {
  const mem = new Map<string, BotMemoryDoc>();
  const done = new Map<string, BotDoneEntry[]>();
  return {
    readMemory(botId) {
      return (
        mem.get(botId) ?? {
          botId,
          content: "",
          bytes: 0,
          maxBytes: 8192,
          updatedAt: null,
        }
      );
    },
    writeMemory(botId, content) {
      const doc: BotMemoryDoc = {
        botId,
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        maxBytes: 8192,
        updatedAt: now(),
      };
      mem.set(botId, doc);
      return doc;
    },
    readDoneLog(botId, opts) {
      let entries = [...(done.get(botId) ?? [])];
      if (opts?.day) entries = entries.filter((e) => e.timestamp.startsWith(opts.day!));
      if (opts?.limit) entries = entries.slice(-opts.limit);
      return {
        botId,
        content: entries.map((e) => `${e.timestamp} [${e.source}] ${e.title}: ${e.conclusion}`).join("\n"),
        entries,
        bytes: 0,
        maxBytes: 131072,
        updatedAt: entries.at(-1)?.timestamp ?? null,
      };
    },
    appendDoneEntry(botId, entry) {
      const full: BotDoneEntry = {
        ...entry,
        botId,
        touchedFilesCount: entry.touchedFilesCount ?? 0,
        source: entry.source ?? "bot",
      };
      const list = done.get(botId) ?? [];
      list.push(full);
      done.set(botId, list);
      return full;
    },
    listBotIds() {
      return [...new Set([...mem.keys(), ...done.keys()])];
    },
  };
}

function createUnitFixture(
  overrides: {
    nativeCompact?: boolean;
    hasRuntimeCompactCommand?: (threadId: string) => boolean;
    botMemory?: BotMemoryStoreApi;
    options?: BotManagerOptions;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v034-w1-"));
  const db = new IndexDb(dir);
  const events: unknown[] = [];
  const bus = new EventBus((e) => events.push(e));
  const store = new TranscriptStore(dir);
  cleanup.push(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const deps: BotManagerDeps = {
    machineId: "machine-example",
    pickDefaultEntry: () => ({ entryId: "agy", modelId: "gemini-4-hydrogen-high" }),
    getEntry: (id) => ({
      id,
      label: id,
      installed: true,
      command: id,
      models: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini", contextWindow: 100_000 }],
      capabilities: {
        nativeCompact: overrides.nativeCompact ?? false,
        mcp: true,
        loadSession: true,
        cancel: true,
      },
    }),
    isThreadBusy: vi.fn(() => false),
    startThreadTurn: vi.fn<BotManagerDeps["startThreadTurn"]>(async () => ({ runId: randomUUID() })),
    enqueueThreadTurn: vi.fn<BotManagerDeps["enqueueThreadTurn"]>(async () => ({ runId: randomUUID() })),
    archiveThread: vi.fn(async (id: string) => {
      db.update(id, { archived: true });
    }),
    runNativeCompact: vi.fn<BotManagerDeps["runNativeCompact"]>(async () => ({
      ok: true,
      beforeUsed: 55_000,
      afterUsed: 30_000,
      usageSize: 100_000,
    })),
    summarizeHandoff: vi.fn<NonNullable<BotManagerDeps["summarizeHandoff"]>>(async () => "交接摘要：继续跟进测试。"),
    hasRuntimeCompactCommand: overrides.hasRuntimeCompactCommand,
    botMemory: overrides.botMemory,
  };
  const manager = new BotManager(db, bus, store, dir, deps, overrides.options);
  return { dir, db, bus, store, deps, manager, events };
}

function makeSubagentAwareAgentScript(opts: {
  compactDelayMs?: number;
  withAvailableCommands?: boolean;
  compactAfterUsed?: number;
} = {}) {
  return `
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params: p } = JSON.parse(line);
  if (method === "initialize") return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new") {
    const sid = "sid-" + Math.random().toString(36).slice(2, 8);
    if (${Boolean(opts.withAvailableCommands)}) {
      setTimeout(() => {
        update(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });
      }, 0);
    }
    return reply(id, { sessionId: sid });
  }
  if (method === "session/load") return reply(id, {});
  if (method === "session/cancel") return;
  if (method === "session/prompt") {
    const rawText = p.prompt[0].text;
    const text = rawText.split("\\n\\n---\\n\\n").at(-1);
    if (text === "/compact") {
      if (${opts.compactDelayMs ?? 0} > 0) {
        setTimeout(() => reply(id, { stopReason: "end_turn" }), ${opts.compactDelayMs ?? 0});
        return;
      }
      update(p.sessionId, { sessionUpdate: "usage_update", used: ${opts.compactAfterUsed ?? 37645}, size: 100000 });
      return reply(id, { stopReason: "end_turn" });
    }
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "结论：" + text } });
    update(p.sessionId, { sessionUpdate: "usage_update", used: 52000, size: 100000 });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id);
});
`;
}

describe("v0.3.4 W-1 bot slimming, AGY compact, /new reset, and subagent decoupling", () => {
  it("1. defaults new bots to 35% compact and 70% rollover, preserving saved ratios", async () => {
    const { db, manager } = createUnitFixture();
    const legacyV1 = db.createBot({
      name: "旧版默认1",
      mode: "persistent",
      recipeFile: "pending",
      entryId: "agy",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
    });
    const legacyV2 = db.createBot({
      name: "旧版默认2",
      mode: "persistent",
      recipeFile: "pending",
      entryId: "agy",
      allowedCommands: [],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.8,
      fallbackRolloverRatio: 0.85,
      status: "idle",
    });
    const custom = db.createBot({
      name: "手工阈值",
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

    expect(manager.get(legacyV1.botId)).toMatchObject({
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
    });
    expect(manager.get(legacyV2.botId)).toMatchObject({
      compactTriggerRatio: 0.85,
      postCompactRolloverRatio: 0.8,
      fallbackRolloverRatio: 0.85,
    });
    expect(manager.get(custom.botId)).toMatchObject({
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.66,
      fallbackRolloverRatio: 0.78,
    });

    const created = manager.create({
      name: "新助手",
      mode: "persistent",
      entryId: "agy",
      recipeContent: "只聊规划",
    });
    // 2026-12-31 老板拍板：新助手默认 50% 自动压缩 1 次，第二次到 75% 直接换窗
    expect(created).toMatchObject({
      compactTriggerRatio: 0.5,
      maxNativeCompacts: 1,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
    });
  });

  it("2. enables AGY nativeCompact, detects runtime availableCommands /compact, and falls back to rollover if still >= 0.7", async () => {
    const catalog = loadAcpEntries(os.tmpdir(), []);
    expect(catalog.get("agy")?.capabilities.nativeCompact).toBe(true);
    expect(catalog.get("codex")?.capabilities.nativeCompact).toBe(true);

    const { dir, db, deps, manager } = createUnitFixture({
      nativeCompact: false,
      hasRuntimeCompactCommand: () => true,
    });
    manager.initDefaults();
    const bot = manager.create({ name: "AGY助手", mode: "persistent", entryId: "agy", recipeContent: "配方" });
    const { thread } = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "你好" });

    // 52% triggers native compact via runtime command probe even when static nativeCompact is false
    await manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 52_000, usageSize: 100_000 }), "ok");
    expect(deps.runNativeCompact).toHaveBeenCalledWith(thread.threadId);
    expect(db.bot(bot.botId)).toMatchObject({
      activeThreadId: thread.threadId,
      nativeCompactCount: 1,
      lastUsed: 30_000,
    });

    // If compact leaves usage >= 0.70 (postCompactRolloverRatio), immediately rolls over cleanly
    vi.mocked(deps.runNativeCompact).mockResolvedValueOnce({
      ok: true,
      beforeUsed: 82_000,
      afterUsed: 70_000,
      usageSize: 100_000,
    });
    await manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 82_000, usageSize: 100_000 }), "ok");
    expect(db.thread(thread.threadId).archived).toBe(true);
    expect(db.bot(bot.botId).activeThreadId).not.toBe(thread.threadId);
    expect(db.bot(bot.botId).previousThreadId).toBe(thread.threadId);
  });

  it("3. legacy idle thresholds alone cannot enable automatic idle maintenance", async () => {
    let fakeNow = Date.parse("2026-12-09T12:00:00.000Z");
    const { dir, db, deps, manager } = createUnitFixture({
      options: {
        idleCheckIntervalMs: 50,
        idleThresholdMs: 30 * 60 * 1000,
        idleTokenThreshold: 60_000,
        nowFn: () => fakeNow,
      },
    });
    manager.initDefaults();

    const eligibleBot = manager.create({ name: "空闲达标", mode: "persistent", entryId: "agy", recipeContent: "R1" });
    const recentBot = manager.create({ name: "刚活跃", mode: "persistent", entryId: "agy", recipeContent: "R2" });
    const lowTokenBot = manager.create({ name: "低用量", mode: "persistent", entryId: "agy", recipeContent: "R3" });
    const approvalBot = manager.create({ name: "待审批", mode: "persistent", entryId: "agy", recipeContent: "R4" });
    const runningBot = manager.create({ name: "运行中", mode: "persistent", entryId: "agy", recipeContent: "R5" });

    const tEligible = (await manager.sendMessage(eligibleBot.botId, { requestId: randomUUID(), text: "a" })).thread;
    const tRecent = (await manager.sendMessage(recentBot.botId, { requestId: randomUUID(), text: "b" })).thread;
    const tLow = (await manager.sendMessage(lowTokenBot.botId, { requestId: randomUUID(), text: "c" })).thread;
    const tApproval = (await manager.sendMessage(approvalBot.botId, { requestId: randomUUID(), text: "d" })).thread;
    const tRunning = (await manager.sendMessage(runningBot.botId, { requestId: randomUUID(), text: "e" })).thread;

    const staleAt = new Date(fakeNow - 31 * 60 * 1000).toISOString();
    const freshAt = new Date(fakeNow - 5 * 60 * 1000).toISOString();

    db.update(tEligible.threadId, { status: "idle", lastActivityAt: staleAt, usageUsed: 82_000, usageSize: 100_000 });
    db.updateBot(eligibleBot.botId, { status: "idle" });

    db.update(tRecent.threadId, { status: "idle", lastActivityAt: freshAt, usageUsed: 75_000, usageSize: 100_000 });
    db.updateBot(recentBot.botId, { status: "idle" });

    db.update(tLow.threadId, { status: "idle", lastActivityAt: staleAt, usageUsed: 40_000, usageSize: 100_000 });
    db.updateBot(lowTokenBot.botId, { status: "idle" });

    db.update(tApproval.threadId, {
      status: "waiting_approval",
      lastActivityAt: staleAt,
      usageUsed: 80_000,
      usageSize: 100_000,
    });
    db.updateBot(approvalBot.botId, { status: "idle" });

    db.update(tRunning.threadId, { status: "idle", lastActivityAt: staleAt, usageUsed: 80_000, usageSize: 100_000 });
    db.updateBot(runningBot.botId, { status: "idle" });
    vi.mocked(deps.isThreadBusy).mockImplementation((tid) => tid === tRunning.threadId);

    await manager.sweepIdleBots();

    expect(db.thread(tEligible.threadId).archived).toBe(false);
    expect(db.bot(eligibleBot.botId).activeThreadId).toBe(tEligible.threadId);
    expect(deps.runNativeCompact).not.toHaveBeenCalled();

    expect(db.thread(tRecent.threadId).archived).toBe(false);
    expect(db.thread(tLow.threadId).archived).toBe(false);
    expect(db.thread(tApproval.threadId).archived).toBe(false);
    expect(db.thread(tRunning.threadId).archived).toBe(false);

    // Timer starts and disposes cleanly
    manager.startIdleSweep();
    manager.stopIdleSweep();
    await manager.dispose();
  });

  it("4. resetSession (/new) zeroes previousThreadId with 0 history leak and injects thin memory.md after recipe", async () => {
    const botMemory = createBotMemorySpy();
    const { db, deps, store, manager } = createUnitFixture({ botMemory });
    manager.initDefaults();
    const bot = manager.create({ name: "记忆助手", mode: "persistent", entryId: "agy", recipeContent: "固定规则A" });
    botMemory.writeMemory(bot.botId, "- 偏好：中文结论优先\n- 项目代号：example.test");

    const first = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "旧问题：隐私秘闻勿带入" });
    store.append({
      itemId: randomUUID(),
      threadId: first.thread.threadId,
      createdAt: now(),
      type: "assistant",
      status: "completed",
      text: "旧回答：绝不能泄露到/new新窗口",
    });

    // Busy bot rejects reset with 409 (status is "running" right after sendMessage)
    await expect(manager.resetSession(bot.botId)).rejects.toMatchObject({
      status: 409,
      message: "请等本轮结束后再新开对话",
    });

    // Settle turn so bot is idle, then reset archives old thread and clears previousThreadId
    await manager.onThreadSettled(first.thread, "ok");
    const resetBot = await manager.resetSession(bot.botId, { clearPrevious: true });
    expect(db.thread(first.thread.threadId).archived).toBe(true);
    expect(resetBot).toMatchObject({
      activeThreadId: null,
      previousThreadId: null,
      nativeCompactCount: 0,
      lastRatio: 0,
      lastUsed: 0,
      lastSize: null,
      status: "idle",
    });

    const fresh = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "全新开始" });
    expect(fresh.thread.previousThreadId).toBeNull();
    const freshCtx = db.getThreadBootstrapContext(fresh.thread.threadId)!;
    expect(freshCtx).toContain("# 固定配方\n\n固定规则A");
    expect(freshCtx).toContain("# 机器人薄记忆本\n\n- 偏好：中文结论优先");
    expect(freshCtx.indexOf("# 固定配方")).toBeLessThan(freshCtx.indexOf("# 机器人薄记忆本"));
    expect(freshCtx).not.toContain("旧问题");
    expect(freshCtx).not.toContain("旧回答");
    expect(freshCtx).not.toContain("# 极简交接单");
    expect(freshCtx).not.toContain("# 最近四轮原话");
    expect(freshCtx).not.toContain("# 上一条会话");
  });

  it("5. kernel integration: runtime availableCommands compact + timeout fallback, cross-project subagent spawn, un-cascaded archive/rollover, and subagent callback + done.md", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v034-w1-e2e-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const agentPath = path.join(dir, "agy-subagent-mock.mjs");
    fs.writeFileSync(agentPath, makeSubagentAwareAgentScript({ withAvailableCommands: true, compactAfterUsed: 24000 }));

    const entries: Entry[] = [
      {
        id: "agy-dyn",
        label: "AGY Dynamic",
        command: process.execPath,
        args: [agentPath],
        installed: true,
        models: [],
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      },
    ];
    const f = await fixture({ entries });
    const c = f.client;
    const targetProject = await c.createProject({ name: "业务代码仓", cwd: f.root });

    const bot = await c.createBot({
      name: "研发总控",
      mode: "persistent",
      entryId: "agy-dyn",
      recipeContent: "你是总控，具体执行交给子代理。",
    });

    // Bot starts in system project and receives runtime availableCommands -> compact directly updates usageUsed to 24000
    const t1Res = await c.sendBotMessage(bot.botId, { requestId: randomUUID(), text: "调研方案" });
    const t1 = t1Res.thread.threadId;
    await f.done(t1);
    await expect
      .poll(async () => (await c.listBots()).find((b) => b.botId === bot.botId)?.lastUsed, { timeout: 8000 })
      .toBe(24000);
    expect((await c.getThreadDetail(t1)).thread.usageUsed).toBe(24000);

    // Cross-project subagent spawned from system-project bot thread into targetProject
    const subagent = await c.createThread({
      projectId: targetProject.projectId,
      entryId: "agy-dyn",
      title: "跨项目工作子代理",
      parentThreadId: t1,
    });
    expect(subagent.parentThreadId).toBe(t1);
    expect(subagent.projectId).toBe(targetProject.projectId);

    // Subagent cannot disguise as bot or live in system project
    const sysProject = (await c.snapshot()).projects.find((p) => p.isSystem)!;
    await expect(
      c.createThread({
        projectId: sysProject.projectId,
        entryId: "agy-dyn",
        title: "非法系统子代理",
        parentThreadId: t1,
      }),
    ).rejects.toThrow(/机器人会话与子代理相互隔离/);
    await expect(
      c.createThread({
        projectId: targetProject.projectId,
        entryId: "agy-dyn",
        title: "非法Bot子代理",
        originKind: "bot",
        botId: bot.botId,
        parentThreadId: t1,
      }),
    ).rejects.toThrow(/机器人会话与子代理相互隔离/);

    // [旧预期：PATCH /api/threads/:id { archived: true } 直接归档 bot 线程且不级联子代理 → 新预期：外部手工归档 bot 线程返 409，随后 POST /api/bots/:id/reset 内部退休 t1 (archived=true, rolloverRetired=true) 且不级联归档子代理 → 依据：W4-A 老板拍板]
    await expect(c.updateThread(t1, { archived: true })).rejects.toMatchObject({
      status: 409,
    });
    expect((await c.getThreadDetail(t1)).thread.archived).toBe(false);
    expect((await c.getThreadDetail(subagent.threadId)).thread.archived).toBe(false);

    // POST /api/bots/:id/reset clears previousThreadId, retires t1 without cascading to subagent, and starts clean t2
    const resetBot = await c.request(`/api/bots/${encodeURIComponent(bot.botId)}/reset`, (await import("../src/shared/protocol")).BotRecord, {
      method: "POST",
      body: JSON.stringify({ clearPrevious: true }),
    });
    expect(resetBot.previousThreadId).toBeNull();
    expect(resetBot.activeThreadId).toBeNull();
    const retiredT1 = (await c.getThreadDetail(t1)).thread;
    expect(retiredT1.archived).toBe(true);
    expect(retiredT1.rolloverRetired).toBe(true);
    expect((await c.getThreadDetail(subagent.threadId)).thread.archived).toBe(false);

    const t2Res = await c.sendBotMessage(bot.botId, { requestId: randomUUID(), text: "新开话题" });
    const t2 = t2Res.thread.threadId;
    await f.done(t2);

    // Run subagent; when it settles, bot's NEW active thread t2 receives [子代理完工回传]
    await c.sendMessage(subagent.threadId, { requestId: randomUUID(), text: "完成接口迁移" });
    await f.done(subagent.threadId);
    await expect
      .poll(
        async () =>
          (await c.getThreadDetail(t2)).items.some(
            (i) => i.type === "assistant" && i.text.includes("[子代理完工回传]") && i.text.includes("跨项目工作子代理"),
          ),
        { timeout: 8000 },
      )
      .toBe(true);
  }, 25000);

  it("6. subagent settlement writes 0-token done.md (source=subagent) and appends callback to rolled-over bot activeThread", async () => {
    const botMemory = createBotMemorySpy();
    const { db, store, manager, deps } = createUnitFixture({ botMemory, nativeCompact: true });
    vi.mocked(deps.runNativeCompact).mockResolvedValueOnce({ ok: true, afterUsed: 76_000, usageSize: 100_000 });
    manager.initDefaults();
    const userProject = db.createProject("machine-example", "工作仓", path.join(os.tmpdir(), "work-repo-example"), false);
    const bot = manager.create({ name: "调度员", mode: "persistent", entryId: "agy", recipeContent: "调度" });

    const { thread: t1 } = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "派活" });
    const child = {
      ...db.createThread(userProject.projectId, "agy", "重构子代理", "gemini-4-hydrogen-high"),
      parentThreadId: t1.threadId,
    };
    // Dispatch alone is not a deliverable. The completed child must still reach the next window.
    store.append({
      itemId: randomUUID(),
      threadId: t1.threadId,
      createdAt: now(),
      type: "assistant",
      status: "completed",
      text: "已派出子代理执行重构。稍后汇总。",
    });
    await manager.onThreadSettled(db.update(t1.threadId, { usageUsed: 82_000, usageSize: 100_000 }), "ok");
    const t2Id = db.bot(bot.botId).activeThreadId!;
    expect(t2Id).not.toBe(t1.threadId);

    // Subagent finishes after rollover -> writes source="subagent" done.md AND notifies t2
    store.append({
      itemId: randomUUID(),
      threadId: child.threadId,
      createdAt: now(),
      type: "user",
      attachments: [],
      text: "重构 auth 模块",
    });
    store.append({
      itemId: randomUUID(),
      threadId: child.threadId,
      createdAt: now(),
      type: "assistant",
      status: "completed",
      text: "已完成 auth 模块拆分并跑通单测。后续建议补充集成测试。",
    });
    await manager.onThreadSettled(child, "ok");

    const entries = botMemory.readDoneLog(bot.botId).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "subagent",
      threadId: child.threadId,
      parentThreadId: t1.threadId,
      title: "重构子代理",
      task: "重构 auth 模块",
      status: "ok",
      conclusion: "已完成 auth 模块拆分并跑通单测。",
    });

    const t2Items = store.read(t2Id);
    expect(t2Items).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        text: "[子代理完工回传] 「重构子代理」(完成)：已完成 auth 模块拆分并跑通单测。",
      }),
    );
  });

  it("7. runInternalCompact handles timeout safely via cancel without hanging 180s and estimates missing beforeUsed", async () => {
    const { runInternalCompact } = await import("../src/kernel/agent/turnRunner");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v034-w1-compact-"));
    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    cleanup.push(() => {
      db.sql.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const project = db.createProject("m1", "P", dir, false);
    const thread = db.createThread(project.projectId, "agy", "T", null);
    store.append({
      itemId: randomUUID(),
      threadId: thread.threadId,
      createdAt: now(),
      type: "user",
      attachments: [],
      text: "x".repeat(3000),
    });

    const cancelSpy = vi.fn(async () => {});
    const host = {
      db,
      store,
      lookup: () => ({ id: "agy", label: "AGY", command: "agy", installed: true, models: [], capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true } }),
      launch: vi.fn(() => new Promise<void>(() => {})),
      cancel: cancelSpy,
      update: vi.fn((id, patch) => db.update(id, patch)),
    } as unknown as Parameters<typeof runInternalCompact>[0];

    const start = Date.now();
    const res = await runInternalCompact(host, thread.threadId, { timeoutMs: 80 });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(cancelSpy).toHaveBeenCalledWith(thread.threadId, true);
    expect(res).toMatchObject({
      ok: false,
      supported: true,
      suggestion: "handoff",
      beforeUsed: 1000,
      errorCode: "timeout",
    });
  });

  it("8. opt-in idle compact rechecks canWrite and never overwrites manual memory", async () => {
    let fakeNow = Date.parse("2026-12-09T12:00:00.000Z");
    let writable = false;
    const botMemory = createBotMemorySpy();
    const { dir, db, store, deps, manager } = createUnitFixture({
      botMemory, nativeCompact: true,
      options: {
        idleCheckIntervalMs: 50,
        idleThresholdMs: 30 * 60 * 1000,
        idleTokenThreshold: 60_000,
        nowFn: () => fakeNow,
      },
    });
    const { createDefaultUnifiedConfigDomains } = await import("../src/shared/contracts/unifiedConfig");
    const { commitUnifiedConfig } = await import("../src/infra/config/unifiedConfigStore");
    const key = "runtime-and-automation";
    commitUnifiedConfig(dir, {
      machineId: "local", primaryWriterMachineId: "local", primaryWriterOnline: true,
      input: { baseRev: 0, domains: { [key]: { ...createDefaultUnifiedConfigDomains()[key],
        botMaintenance: { idleRolloverEnabled: true, highWaterRolloverRatio: 0.7 },
      } } },
    });
    vi.mocked(deps.runNativeCompact).mockResolvedValue({ ok: true, afterUsed: 72_000, usageSize: 100_000 });
    manager.initDefaults();
    const bot = manager.create({ name: "值守助手", mode: "persistent", entryId: "agy", recipeContent: "R", maxNativeCompacts: 2 });
    const manualPrefix = "# 手写长期记忆\n- 核心规范\n\n";
    botMemory.writeMemory(bot.botId, manualPrefix + "A".repeat(7900));
    const t1 = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "task" })).thread;
    const staleAt = new Date(fakeNow - 31 * 60 * 1000).toISOString();
    store.append({ threadId: t1.threadId, type: "user", itemId: randomUUID(), createdAt: now(), text: "task" });
    db.update(t1.threadId, { status: "idle", lastActivityAt: staleAt, usageUsed: 85_000, usageSize: 100_000 });
    db.updateBot(bot.botId, { status: "idle" });

    // Read-only runtime blocks idle sweep immediately
    manager.startIdleSweep(() => writable);
    await manager.sweepIdleBots();
    expect(db.thread(t1.threadId).archived).toBe(false);
    manager.stopIdleSweep();

    // Mid-flight read-only flip during async summarizeHandoff MUST abort before writing handoff/memory/done/archiving
    writable = true;
    let resolveSummary!: (val: string) => void;
    vi.mocked(deps.summarizeHandoff!).mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveSummary = resolve; }),
    );
    botMemory.writeMemory(bot.botId, manualPrefix + "手写内容");
    const midFlightSweep = manager.sweepIdleBots();
    await vi.waitFor(() => expect(resolveSummary).toBeTypeOf("function"));
    writable = false;
    resolveSummary("中途切换只读后的交接摘要");
    await midFlightSweep;
    expect(db.thread(t1.threadId).archived).toBe(false);
    expect(db.bot(bot.botId).activeThreadId).toBe(t1.threadId);
    expect(botMemory.readMemory(bot.botId).content).toBe(manualPrefix + "手写内容");
    expect(botMemory.readDoneLog(bot.botId).entries.some((e) => e.threadId === t1.threadId)).toBe(false);
    expect(fs.existsSync(path.join(dir, "bots", "handoffs", `${bot.botId}-${t1.threadId}.md`))).toBe(false);

    // An explicitly enabled sweep may roll over only after a successful high-water compact.
    writable = true;
    vi.mocked(deps.summarizeHandoff!).mockResolvedValueOnce("需要继续跟进接口契约与测试。");
    await manager.sweepIdleBots();
    expect(db.thread(t1.threadId).archived).toBe(true);
    const updatedMem = botMemory.readMemory(bot.botId).content;
    expect(updatedMem).toBe(manualPrefix + "手写内容");
    expect(manager.getRecipe(bot.botId).handoffContent).toContain("需要继续跟进接口契约与测试");
    expect(Buffer.byteLength(updatedMem, "utf8")).toBeLessThanOrEqual(8192);
    expect(botMemory.readDoneLog(bot.botId).entries).toEqual([]);
  });

  it("9. P1-4: persists subagent callbacks while bot is reset (activeThreadId === null), delivers idempotently on next newThread, and caps >8KB memory.md", async () => {
    const botMemory = createBotMemorySpy();
    const { dir, db, store, manager } = createUnitFixture({ botMemory });
    manager.initDefaults();
    const userProj = db.createProject("machine-example", "工作仓", path.join(os.tmpdir(), "work-repo-p14"), false);
    const bot = manager.create({ name: "重置回传助手", mode: "persistent", entryId: "agy", recipeContent: "R" });

    // Simulate oversized >8KB memory.md on disk (bypassing writeMemory validation)
    const bigMem = "中文记忆内容。".repeat(2000);
    vi.spyOn(botMemory, "readMemory").mockReturnValue({
      botId: bot.botId,
      content: bigMem,
      bytes: Buffer.byteLength(bigMem, "utf8"),
      maxBytes: 8192,
      updatedAt: now(),
    });

    const first = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "派子代理" });
    const subagent = {
      ...db.createThread(userProj.projectId, "agy", "离线完工子代理", "gemini-4-hydrogen-high"),
      parentThreadId: first.thread.threadId,
    };
    await manager.onThreadSettled(first.thread, "ok");
    await manager.resetSession(bot.botId, { clearPrevious: true });
    expect(db.bot(bot.botId).activeThreadId).toBeNull();

    // Subagent finishes while bot has activeThreadId === null -> persisted to pending-callbacks.json (bounded <= 20)
    store.append({
      itemId: randomUUID(),
      threadId: subagent.threadId,
      createdAt: now(),
      type: "assistant",
      status: "completed",
      text: "已完成数据库索引优化。",
    });
    await manager.onThreadSettled(subagent, "ok");

    const pendingFile = path.join(dir, "bots", "memory", bot.botId, "pending-callbacks.json");
    expect(fs.existsSync(pendingFile)).toBe(true);
    const pendingJson = JSON.parse(fs.readFileSync(pendingFile, "utf8")) as { items: unknown[]; overflowCount: number };
    expect(pendingJson.items).toHaveLength(1);
    expect(pendingJson.overflowCount).toBe(0);

    // Trigger 21 more offline callbacks -> caps items at 20 and records overflowCount = 2 without silent loss
    for (let idx = 0; idx < 21; idx++) {
      const extraSub = {
        ...db.createThread(userProj.projectId, "agy", `批量子代理-${idx}`, "gemini-4-hydrogen-high"),
        parentThreadId: first.thread.threadId,
      };
      store.append({
        itemId: randomUUID(),
        threadId: extraSub.threadId,
        createdAt: now(),
        type: "assistant",
        status: "completed",
        text: `子任务 ${idx} 完成`,
      });
      await manager.onThreadSettled(extraSub, "ok");
    }
    const overflowJson = JSON.parse(fs.readFileSync(pendingFile, "utf8")) as { items: unknown[]; overflowCount: number };
    expect(overflowJson.items).toHaveLength(20);
    expect(overflowJson.overflowCount).toBe(2);

    // Next message creates a new thread -> delivers pending callbacks + explicit overflow pointer, clears pending file, and caps memory.md <= 8KB
    const nextRes = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "继续" });
    expect(fs.existsSync(pendingFile)).toBe(false);
    const nextCtx = db.getThreadBootstrapContext(nextRes.thread.threadId)!;
    expect(nextCtx).toContain("已按 8KB 上限裁剪");
    expect(nextCtx).toContain("批量子代理-20");
    expect(nextCtx).toContain("另有 2 条更早的子代理完工回传已归档至完工单 done.md");
    const memSection = nextCtx.split("# 机器人薄记忆本\n\n")[1]!.split("\n\n# ")[0]!;
    expect(Buffer.byteLength(memSection, "utf8")).toBeLessThanOrEqual(8192);
    expect(store.read(nextRes.thread.threadId)).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        text: "[子代理完工回传] 「批量子代理-20」(完成)：子任务 20 完成",
      }),
    );
    expect(store.read(nextRes.thread.threadId)).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        text: expect.stringContaining("另有 2 条更早的子代理完工记录已归档至完工单 done.md"),
      }),
    );
  });
});
