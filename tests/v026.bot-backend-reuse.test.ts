import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BotManager, type BotManagerDeps } from "../src/kernel/botManager";
import { AcpEngine } from "../src/kernel/acpEngine";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { fixture } from "./kernelFixture";
import type { Entry } from "../src/kernel/acpEntries";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

function createBotManagerFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v026-bot-"));
  const db = new IndexDb(dir);
  cleanup.push(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const store = new TranscriptStore(dir);
  const deps: BotManagerDeps = {
    machineId: "machine",
    pickDefaultEntry: () => ({ entryId: "agent", modelId: "model" }),
    getEntry: (id) => ({
      id,
      label: id,
      installed: true,
      command: id,
      models: [],
      automationAllowed: id !== "devin",
      capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
    }),
    isThreadBusy: vi.fn(() => false),
    startThreadTurn: vi.fn<BotManagerDeps["startThreadTurn"]>(async () => ({ runId: randomUUID() })),
    enqueueThreadTurn: vi.fn<BotManagerDeps["enqueueThreadTurn"]>(async () => ({ runId: randomUUID() })),
    archiveThread: vi.fn(async (id: string) => {
      db.update(id, { archived: true });
    }),
    runNativeCompact: vi.fn<BotManagerDeps["runNativeCompact"]>(async () => ({
      ok: true,
      beforeUsed: 88,
      afterUsed: 50,
      usageSize: 100,
    })),
    summarizeHandoff: vi.fn<NonNullable<BotManagerDeps["summarizeHandoff"]>>(async () => "交接摘要"),
  };
  const manager = new BotManager(db, new EventBus(() => {}), store, dir, deps);
  return { dir, db, store, deps, manager };
}

describe("v0.2.6 P2 bot backend reuse", () => {
  it("preserves stored thresholds, defaults new bots to 70% high water and omits allowedCommands", async () => {
    const { db, manager, deps } = createBotManagerFixture();
    // Seed legacy default bot + custom threshold bot before initDefaults()
    const legacy = db.createBot({
      name: "旧默认",
      mode: "persistent",
      recipeFile: path.join(os.tmpdir(), "ignored-legacy.md"),
      entryId: "agent",
      modelId: "model",
      allowedCommands: ["ls", "cat"],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
      status: "idle",
    });

    const custom = db.createBot({
      name: "自定义阈值",
      mode: "persistent",
      recipeFile: "pending",
      entryId: "agent",
      modelId: "model",
      allowedCommands: ["grep"],
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.66,
      fallbackRolloverRatio: 0.78,
      status: "idle",
    });

    manager.initDefaults();

    // F-092: initDefaults no longer auto-seeds the 4 hard-locked built-in presets
    expect(manager.list().some((b) => b.botId === "master-assistant" || b.botId === "review-tracker")).toBe(false);

    const created = manager.create({
      name: "新建",
      mode: "persistent",
      entryId: "agent",
      recipeContent: "严格配方",
      allowedCommands: ["rm -rf /"],
    });
    // 2026-12-31 老板拍板：新助手默认 50% 自动压缩 1 次，第二次到 75% 直接换窗
    expect(created).toMatchObject({
      compactTriggerRatio: 0.5,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
      maxNativeCompacts: 1,
    });

    // Startup preserves persisted values even if they matched earlier defaults.
    expect(manager.get(legacy.botId)).toMatchObject({
      compactTriggerRatio: 0.6,
      postCompactRolloverRatio: 0.58,
      fallbackRolloverRatio: 0.65,
    });
    // Custom thresholds remain untouched
    expect(manager.get(custom.botId)).toMatchObject({
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.66,
      fallbackRolloverRatio: 0.78,
    });

    // Even when DB row carries non-empty allowedCommands, bootstrapContext never injects whitelist constraints
    const { thread } = await manager.sendMessage(created.botId, { requestId: randomUUID(), text: "启动" });
    const ctxText = db.getThreadBootstrapContext(thread.threadId)!;
    expect(ctxText).toContain("严格配方");
    expect(ctxText).not.toContain("# 命令白名单约束");
    expect(ctxText).not.toContain("允许命令");
    expect(deps.startThreadTurn).toHaveBeenCalledTimes(1);
  });

  it("forwards SendBotMessageRequest optional workflowIds, referencedThreadIds, and docRef", async () => {
    const { manager, deps } = createBotManagerFixture();
    manager.initDefaults();
    const bot = manager.create({ name: "调度助手", mode: "persistent", entryId: "agent", recipeContent: "测试" });
    const res = await manager.sendMessage(bot.botId, {
      requestId: randomUUID(),
      text: "梳理本周事项",
      workflowIds: ["wf-1", "wf-2"],
      referencedThreadIds: ["t-ref-1"],
      docRef: { relPath: "notes/plan.md", title: "计划" },
    });
    expect(res.thread.botId).toBe(bot.botId);
    expect(deps.startThreadTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowIds: ["wf-1", "wf-2"],
        referencedThreadIds: ["t-ref-1"],
        text: expect.stringContaining("【引用知识库：notes/plan.md】"),
      }),
    );
  });

  it("syncs active bot running state on main-chat send, blocks busy delete, waits on maintaining, and redirects to replacement T2", async () => {
    const f = await fixture();
    const script = path.join(f.root, "mock.mjs");
    const mockSrc = fs.readFileSync(script, "utf8");
    // Slow down "segments" and allow flush/handoff completion
    fs.writeFileSync(
      script,
      mockSrc.replace(
        "update(p.sessionId,{sessionUpdate:\"usage_update\",used:10,size:100});",
        'update(p.sessionId,{sessionUpdate:"usage_update",used:text==="rollover-now"?90:text==="/compact"?80:10,size:100});',
      ),
    );
    fs.writeFileSync(path.join(f.root, "entries.json"), JSON.stringify([{
      id: "compact", command: process.execPath, args: [script],
      capabilities: { nativeCompact: true, mcp: true, cancel: true, loadSession: true },
    }]));
    await f.restart();

    const bot = await f.client.createBot({
      entryId: "compact",
      name: "持续助手",
      mode: "persistent",
      recipeContent: "我是持续助手配方",
    });

    // First turn via sendBotMessage creates T1
    const first = await f.client.sendBotMessage(bot.botId, {
      requestId: randomUUID(),
      text: "segments",
    });
    const t1 = first.thread.threadId;

    // While T1 is busy via main chat, bot status must be running and deleteBot must fail 409
    await expect.poll(async () => (await f.client.listBots()).find((b) => b.botId === bot.botId)?.status).toBe("running");
    await expect(f.client.deleteBot(bot.botId)).rejects.toMatchObject({ status: 409 });

    // Finish turn 1
    fs.writeFileSync(path.join(f.root, "finish"), "");
    await f.done(t1);
    await expect.poll(async () => (await f.client.listBots()).find((b) => b.botId === bot.botId)?.status).toBe("idle");

    // Direct main-chat sendMessage on active bot thread T1 flips bot.status to running immediately
    fs.rmSync(path.join(f.root, "finish"), { force: true });
    const mainTurn = await f.client.sendMessage(t1, {
      requestId: randomUUID(),
      text: "segments",
    });
    expect(mainTurn.thread.threadId).toBe(t1);
    expect((await f.client.listBots()).find((b) => b.botId === bot.botId)?.status).toBe("running");
    await expect(f.client.deleteBot(bot.botId)).rejects.toMatchObject({ status: 409 });
    fs.writeFileSync(path.join(f.root, "finish"), "");
    await f.done(t1);

    // Trigger rollover (90/100 -> 80/100 after compact) while gating summarizeHandoff to hold bot in "maintaining"
    let releaseFlush!: () => void;
    const origFlush = AcpEngine.prototype.runInternalFlush;
    const enteredFlush = new Promise<void>((resolve) => {
      vi.spyOn(AcpEngine.prototype, "runInternalFlush").mockImplementation(async function (this: AcpEngine, id, prompt) {
        resolve();
        await new Promise<void>((r) => {
          releaseFlush = r;
        });
        return origFlush.call(this, id, prompt);
      });
    });

    await f.client.sendMessage(t1, { requestId: randomUUID(), text: "rollover-now" });
    await enteredFlush;
    await expect.poll(async () => (await f.client.listBots()).find((b) => b.botId === bot.botId)?.status).toBe("maintaining");

    // Send a main-chat message & steer to T1 WHILE bot is maintaining: must wait and transparently redirect to T2
    const redirectedPromise = f.client.sendMessage(t1, {
      requestId: randomUUID(),
      text: "plain",
    });
    // Also test a steer sent while maintaining / after rollover
    const steeredPromise = f.client.steerMessage(t1, {
      requestId: randomUUID(),
      text: "steer-after-rollover",
    });

    releaseFlush();
    const redirected = await redirectedPromise;
    const steered = await steeredPromise;
    const updatedBot = (await f.client.listBots()).find((b) => b.botId === bot.botId)!;
    const t2 = updatedBot.activeThreadId!;
    expect(t2).toBeTruthy();
    expect(t2).not.toBe(t1);
    expect(redirected.thread.threadId).toBe(t2);
    expect(steered.thread.threadId).toBe(t2);

    // Wait for T2 to settle, then verify post-rollover direct queue on archived T1 also redirects to T2
    await f.done(t2);
    const postRolloverQueue = await f.client.queueMessage(t1, {
      requestId: randomUUID(),
      text: "plain",
    });
    expect(postRolloverQueue.thread.threadId).toBe(t2);
    await f.done(t2);
  }, 20000);

  it("allows @thread referencing bot history, syncs manual archive & model change, and prevents fork/handoff isSystem black holes", async () => {
    const f = await fixture({ mockModelIds: ["model-a", "model-b"] });
    const entries: Entry[] = [
      {
        id: "mock",
        label: "Mock",
        command: process.execPath,
        args: [path.join(f.root, "mock.mjs")],
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [
          { modelId: "dynamic", name: "Dynamic", familyId: "dynamic", familyName: "Dynamic", vendor: "其他" },
          { modelId: "model-a", name: "Model A", familyId: "a", familyName: "A", vendor: "其他" },
          { modelId: "model-b", name: "Model B", familyId: "b", familyName: "B", vendor: "其他" },
        ],
        defaultModelId: "dynamic",
      },
      {
        id: "second",
        label: "Second",
        command: process.execPath,
        args: [path.join(f.root, "mock.mjs")],
        installed: true,
        capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "dynamic", name: "Dynamic", familyId: "dynamic", familyName: "Dynamic", vendor: "其他" }],
        defaultModelId: "dynamic",
      },
      {
        id: "devin",
        label: "Devin",
        command: process.execPath,
        args: [path.join(f.root, "mock.mjs")],
        installed: true,
        automationAllowed: false,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [],
      },
    ];
    const f2 = await fixture({ entries });
    const userProject = await f2.project();
    const bot = await f2.client.createBot({
      entryId: "mock",
      modelId: "model-a",
      name: "Bot sk-test-title-12345",
      mode: "persistent",
      recipeContent: "保留这个固定配方",
    });

    const first = await f2.client.sendBotMessage(bot.botId, {
      requestId: randomUUID(),
      text: "第一段对话内容",
    });
    const t1 = first.thread.threadId;
    await f2.done(t1);

    // Override entryId to devin on bot thread must be rejected (400)
    await expect(
      f2.client.sendMessage(t1, { requestId: randomUUID(), text: "hi", entryId: "devin" }),
    ).rejects.toMatchObject({ status: 400 });

    // Same-entry model change via updateBot AND updateThread keeps activeThreadId alive and stays in sync
    const afterBotModel = await f2.client.updateBot(bot.botId, { modelId: "model-b" });
    expect(afterBotModel.activeThreadId).toBe(t1);
    expect((await f2.client.getThreadDetail(t1)).thread.modelId).toBe("model-b");

    await f2.client.updateThread(t1, { modelId: "model-a" });
    expect((await f2.client.listBots()).find((b) => b.botId === bot.botId)).toMatchObject({
      activeThreadId: t1,
      modelId: "model-a",
    });

    // Fork from bot thread lands in non-system user project (never hidden in isSystem!)
    const forked = await f2.client.forkThread(t1);
    expect(forked.projectId).toBe(userProject.projectId);
    expect(forked.originKind).toBe("user");
    expect(forked.botId ?? null).toBeNull();
    // S-01: title secret-looking substring is NOT redacted
    expect(forked.title).toContain("sk-test-title-12345");

    // Handoff to devin on persistent bot active thread is blocked (400)
    await expect(f2.client.handoffThread(t1, { agentId: "devin" })).rejects.toMatchObject({ status: 400 });

    // Handoff on persistent bot active thread to "second" preserves bot identity and updates bot pointers
    const handed = await f2.client.handoffThread(t1, { agentId: "second", note: "带着 token=abc-xyz 继续" });
    expect(handed).toMatchObject({
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
      entryId: "second",
      previousThreadId: t1,
    });
    expect((await f2.client.listBots()).find((b) => b.botId === bot.botId)).toMatchObject({
      entryId: "second",
      activeThreadId: handed.threadId,
      previousThreadId: t1,
      status: "idle",
    });

    // @thread:<t1> on the bot thread references the historical system-project bot thread
    await f2.client.sendMessage(handed.threadId, {
      requestId: randomUUID(),
      text: `参考 @thread:${t1} 继续`,
    });
    const handedDetail = await f2.done(handed.threadId);
    const userItem = handedDetail.items.find((i) => i.type === "user");
    expect(userItem?.type === "user" && userItem.referencedThreads?.map((r) => r.threadId)).toEqual([t1]);

    // [旧预期：手工 updateThread(handed.threadId, { archived: true }) 归档 bot 活跃窗并重置 bot → 新预期：外部手工归档 bot 线程返 409，改由 POST /api/bots/:id/reset 内部退休旧窗并将 bot 重置为 activeThreadId: null, previousThreadId: handed.threadId, status: "idle" → 依据：W4-A 老板拍板]
    await expect(f2.client.updateThread(handed.threadId, { archived: true })).rejects.toMatchObject({ status: 409 });
    const { BotRecord } = await import("../src/shared/protocol");
    const resetBot = await f2.client.request(`/api/bots/${encodeURIComponent(bot.botId)}/reset`, BotRecord, {
      method: "POST",
      body: JSON.stringify({ clearPrevious: false }),
    });
    expect(resetBot).toMatchObject({
      activeThreadId: null,
      previousThreadId: handed.threadId,
      status: "idle",
    });
    expect((await f2.client.listBots()).find((b) => b.botId === bot.botId)).toMatchObject({
      activeThreadId: null,
      previousThreadId: handed.threadId,
      status: "idle",
    });
  }, 20000);

  it("S-02: /btw side question sends and returns unredacted text to local own gateway", async () => {
    const receivedPrompts: string[] = [];
    const secretQ = "sk-test-" + "q".repeat(40);
    const secretA = "sk-test-" + "a".repeat(40);
    const gatewayServer = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-test" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        let raw = "";
        for await (const c of req) raw += c;
        const body = JSON.parse(raw);
        receivedPrompts.push(body.messages[1].content);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "建议检查环境变量 " + secretA } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    gatewayServer.listen(0, "127.0.0.1");
    await once(gatewayServer, "listening");
    onTestFinished(() => new Promise<void>((resolve) => gatewayServer.close(() => resolve())));
    const gwUrl = `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}`;
    vi.stubEnv("SYN_OWN_GATEWAY_URL", gwUrl);
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");

    const authToken = randomUUID();
    const f = await fixture({ authToken });
    const t = await f.thread();
    const res = await fetch(`${f.url}/api/threads/${encodeURIComponent(t.threadId)}/btw`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ question: `为什么 ${secretQ} 失败了` }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(receivedPrompts[0]).toContain(secretQ);
    expect(body.answer).toContain(secretA);
  });
});
