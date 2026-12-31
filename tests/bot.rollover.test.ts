import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { BotManager, type BotManagerDeps } from "../src/kernel/botManager";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const request = (text: string) => ({ requestId: randomUUID(), text });
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
function fixture(nativeCompact = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-bot-"));
  const db = new IndexDb(dir);
  cleanup.push(() => { db.sql.close(); fs.rmSync(dir, { recursive: true }); });
  const store = new TranscriptStore(dir);
  const deps = {
    machineId: "machine", pickDefaultEntry: () => ({ entryId: "agent", modelId: "model" }),
    getEntry: () => ({ id: "agent", label: "入口", installed: true, command: "agent", models: [],
      capabilities: { nativeCompact, mcp: true, loadSession: true, cancel: true } }),
    isThreadBusy: vi.fn(() => false),
    startThreadTurn: vi.fn<BotManagerDeps["startThreadTurn"]>(async () => ({ runId: randomUUID() })),
    enqueueThreadTurn: vi.fn<BotManagerDeps["enqueueThreadTurn"]>(async () => ({ runId: randomUUID() })),
    archiveThread: vi.fn(async (id: string) => { db.update(id, { archived: true }); }),
    runNativeCompact: vi.fn<BotManagerDeps["runNativeCompact"]>(async () =>
      ({ ok: true, beforeUsed: 88, afterUsed: 40, usageSize: 100 })),
    summarizeHandoff: vi.fn<NonNullable<BotManagerDeps["summarizeHandoff"]>>(async () => "已定稿，仍需复审。"),
  };
  const manager = new BotManager(db, new EventBus(() => {}), store, dir, deps);
  manager.initDefaults();
  const persistent = manager.create({ name: "总控助理", mode: "persistent", entryId: "agent", modelId: "model", recipeContent: "测试配方" }).botId;
  const oneshot = manager.create({ name: "每日总结员", mode: "oneshot", entryId: "agent", modelId: "model", recipeContent: "测试总结配方" }).botId;
  const send = (text: string) => manager.sendMessage(persistent, request(text));
  const append = (id: string, type: "user" | "assistant", text: string) =>
    store.append({ threadId: id, type, text, createdAt: now(), itemId: randomUUID() });
  return { manager, deps, db, dir, persistent, oneshot, send, append };
}

it("retains the session after effective compaction and drains held messages", async () => {
  const { manager, deps, db, persistent, send } = fixture();
  const { thread } = await send("开始");
  const entered = gate(), finish = gate();
  deps.runNativeCompact.mockImplementationOnce(async () => {
    entered.release(); await finish.wait;
    return { ok: true, beforeUsed: 88, afterUsed: 30 };
  });
  const settled = manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 88, usageSize: 100 }), "ok");
  await entered.wait;
  const delivery = send("接着做");
  finish.release();
  await settled;
  expect(await delivery).toMatchObject({ queued: false, thread: { threadId: thread.threadId } });
  expect(db.bot(persistent)).toMatchObject({ activeThreadId: thread.threadId, nativeCompactCount: 1, lastRatio: 0.3 });
  expect(deps.startThreadTurn.mock.lastCall?.[0].thread.threadId).toBe(thread.threadId);
  expect(deps.archiveThread).not.toHaveBeenCalled();
});

// 2026-12-31 老板拍板：默认 50% 自动压缩 1 次、第二次到 75% 直接换窗（maxNativeCompacts=1, highWaterRolloverRatio=0.75）
it.each(["heavy", "unchanged", "throw", "exhausted"])("gates rollover on measured post-compact usage (%s)", async kind => {
  const { manager, deps, db, dir, persistent, send, append } = fixture();
  const { thread } = await send("开始");
  const id = thread.threadId;
  db.updateBot(persistent, { nativeCompactCount: kind === "exhausted" ? 1 : 0 });
  for (let i = 1; i <= 6; i++) {
    append(id, "user", `问题【${i}】`); append(id, "assistant", `回复【${i}】`);
  }
  fs.writeFileSync(db.bot(persistent).recipeFile, "最新磁盘配方");
  manager.initDefaults();
  if (kind === "throw") deps.runNativeCompact.mockRejectedValueOnce(Error("压缩失败"));
  else deps.runNativeCompact.mockResolvedValueOnce({ ok: true, beforeUsed: 88, afterUsed: kind === "heavy" ? 80 : 88 });
  await manager.onThreadSettled(db.update(id, { usageUsed: 88, usageSize: 100 }), "ok");
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(kind === "exhausted" ? 0 : 1);
  if (kind === "throw") {
    expect(db.bot(persistent).activeThreadId).toBe(id);
    expect(db.thread(id).archived).toBe(false);
    expect(deps.summarizeHandoff).not.toHaveBeenCalled();
    return;
  }
  expect(db.thread(id).archived).toBe(true);
  const bot = db.bot(persistent);
  expect(bot).toMatchObject({ previousThreadId: id, nativeCompactCount: 0, status: "idle", lastUsed: 0, lastRatio: 0 });
  const next = db.thread(bot.activeThreadId!);
  expect(next).toMatchObject({ previousThreadId: id, entryId: "agent", modelId: "model", originId: persistent });
  const context = db.getThreadBootstrapContext(next.threadId)!;
  for (const part of ["最新磁盘配方", "已定稿，仍需复审。", "问题【3】", "回复【6】", "syn threads read " + id])
    expect(context).toContain(part);
  expect(context).not.toContain("回复【2】");
  expect(fs.readFileSync(path.join(dir, "bots", "handoffs", persistent + "-" + id + ".md"), "utf8")).toBe("已定稿，仍需复审。");
});

it("estimates missing usage and writes a transcript fallback", async () => {
  const { deps, manager, db, persistent, send, append } = fixture();
  deps.runNativeCompact.mockResolvedValueOnce({ ok: true, afterUsed: 75, usageSize: 100 });
  const { thread } = await send("开始");
  append(thread.threadId, "user", "首" + "中".repeat(510000) + "尾");
  deps.summarizeHandoff.mockRejectedValueOnce(Error("不可用"));
  await manager.onThreadSettled(thread, "ok");
  const context = db.getThreadBootstrapContext(db.bot(persistent).activeThreadId!)!;
  expect(manager.getRecipe(persistent).handoffContent).toContain("近期对话摘录");
  expect(context).toContain("# 最近四轮原话");
  expect(context).not.toContain("# 极简交接单");
  expect(context).toContain("首"); expect(context).toContain("尾");
  expect(context.length).toBeLessThan(4000);
  expect(deps.archiveThread).toHaveBeenCalledWith(thread.threadId);
});

it("dispatches queued requests to the replacement in order and deduplicates retries", async () => {
  const { manager, deps, db, persistent, send } = fixture();
  deps.runNativeCompact.mockResolvedValueOnce({ ok: true, afterUsed: 75, usageSize: 100 });
  const { thread } = await send("开始");
  const entered = gate(), finish = gate();
  deps.summarizeHandoff.mockImplementationOnce(async () => { entered.release(); await finish.wait; return null; });
  const settled = manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 88, usageSize: 100 }), "ok");
  await entered.wait;
  const req = request("第一条");
  const held = manager.sendMessage(persistent, req);
  const retry = manager.sendMessage(persistent, req);
  const second = send("第二条");
  deps.isThreadBusy.mockReturnValueOnce(false).mockReturnValueOnce(true);
  finish.release(); await settled;
  const next = db.bot(persistent).activeThreadId;
  expect(next).not.toBe(thread.threadId);
  expect(await held).toMatchObject({ queued: false, deduplicated: false, thread: { threadId: next } });
  expect(await retry).toMatchObject({ deduplicated: true, thread: { threadId: next } });
  expect(await second).toMatchObject({ queued: true, thread: { threadId: next } });
  expect(deps.startThreadTurn.mock.lastCall?.[0]).toMatchObject({ thread: { threadId: next }, text: "第一条" });
  expect(deps.enqueueThreadTurn.mock.lastCall?.[0]).toMatchObject({ threadId: next, text: "第二条" });
  expect(await manager.sendMessage(persistent, req)).toMatchObject({ deduplicated: true, thread: { threadId: next } });
  expect(deps.startThreadTurn).toHaveBeenCalledTimes(2);
});

it("creates separate recipe-only oneshots and archives each successful turn", async () => {
  const { manager, db, oneshot: id } = fixture();
  const req = request("总结");
  const [first, retry] = await Promise.all([manager.sendMessage(id, req), manager.sendMessage(id, req)]);
  expect(retry).toMatchObject({ deduplicated: true, runId: first.runId });
  const second = await manager.sendMessage(id, request("重新总结"));
  expect(second.thread.threadId).not.toBe(first.thread.threadId);
  for (const { thread } of [first, second]) {
    expect(thread).toMatchObject({ previousThreadId: null, originKind: "bot", botId: id });
    expect(db.getThreadBootstrapContext(thread.threadId)).toBe("# 固定配方\n\n" + fs.readFileSync(db.bot(id).recipeFile, "utf8"));
    await manager.onThreadSettled(thread, "ok");
    expect(db.thread(thread.threadId).archived).toBe(true);
  }
  expect(db.bot(id).status).toBe("idle");
  expect(db.projects().filter(p => p.isSystem)).toHaveLength(1);
  expect(db.bots()).toHaveLength(2);
});

// 2026-12-31 老板拍板：默认 50% 自动压缩 1 次，压缩后第二次涨到 75% 直接换新窗（不再二次压缩）；显式配置 2 次压缩仍兼容。
it("compacts once at 50% by default and rolls directly at 75% on the second rise", async () => {
  const { db, deps, manager, persistent, send } = fixture();
  const { thread } = await send("开始");
  const settleAt = (usageUsed: number) =>
    manager.onThreadSettled(db.update(thread.threadId, { usageUsed, usageSize: 100 }), "ok");
  await settleAt(49);
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(0);
  expect(db.bot(persistent)).toMatchObject({ activeThreadId: thread.threadId, nativeCompactCount: 0 });
  await settleAt(50);
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(1);
  expect(db.bot(persistent)).toMatchObject({ activeThreadId: thread.threadId, nativeCompactCount: 1 });
  await settleAt(74);
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(1);
  expect(db.bot(persistent).activeThreadId).toBe(thread.threadId);
  expect(db.thread(thread.threadId).archived).toBe(false);
  await settleAt(75);
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(1);
  expect(db.thread(thread.threadId).archived).toBe(true);
  expect(db.bot(persistent).previousThreadId).toBe(thread.threadId);
});

it("uses the high water mark after exhausting both native compacts when explicitly configured to 2", async () => {
  const { db, deps, manager, persistent, send } = fixture();
  manager.update(persistent, { maxNativeCompacts: 2, compactTriggerRatio: 0.85, postCompactRolloverRatio: 0.8, fallbackRolloverRatio: 0.85 });
  const { thread } = await send("开始");
  const settleAt = (usageUsed: number) =>
    manager.onThreadSettled(db.update(thread.threadId, { usageUsed, usageSize: 100 }), "ok");
  await settleAt(88);
  await settleAt(82);
  expect(db.bot(persistent)).toMatchObject({ activeThreadId: thread.threadId, nativeCompactCount: 1 });
  await settleAt(88);
  expect(db.bot(persistent)).toMatchObject({ activeThreadId: thread.threadId, nativeCompactCount: 2 });
  await settleAt(74);
  expect(db.bot(persistent).activeThreadId).toBe(thread.threadId);
  expect(db.thread(thread.threadId).archived).toBe(false);
  await settleAt(75);
  expect(deps.runNativeCompact).toHaveBeenCalledTimes(2);
  expect(db.thread(thread.threadId).archived).toBe(true);
  expect(db.bot(persistent).previousThreadId).toBe(thread.threadId);
});

it("rolls directly at 75% when native compaction is unsupported", async () => {
  const { db, deps, manager, persistent, send } = fixture(false);
  const { thread } = await send("开始");
  await manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 74, usageSize: 100 }), "ok");
  expect(db.thread(thread.threadId).archived).toBe(false);
  await manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 75, usageSize: 100 }), "ok");
  expect(deps.runNativeCompact).not.toHaveBeenCalled();
  expect(db.thread(thread.threadId).archived).toBe(true);
  expect(db.thread(db.bot(persistent).activeThreadId!).previousThreadId).toBe(thread.threadId);
});

it("bounds rollover context, retains the current thread model and skips an undelivered predecessor", async () => {
  const { manager, db, deps, persistent, send, append } = fixture();
  deps.runNativeCompact.mockResolvedValueOnce({ ok: true, afterUsed: 75, usageSize: 100 });
  manager.update(persistent, { allowedCommands: ["read_thread"] });
  const {thread} = await send("start");
  deps.isThreadBusy.mockReturnValue(true);
  expect(() => manager.update(persistent, {modelId: "different"})).toThrow("Bot busy");
  deps.isThreadBusy.mockReturnValue(false);
  const id = thread.threadId;
  manager.saveRecipe(persistent, "recipe".repeat(2000));
  deps.summarizeHandoff.mockResolvedValue("s".repeat(16000));
  for (let i = 0; i < 4; i++) {
    append(id, "user", "u" + i);
    for (let j = 0; j < 10; j++) append(id, "assistant", String(i).repeat(2000));
  }
  await manager.onThreadSettled(db.update(id, {modelId:"thread-model", usageUsed:88, usageSize:100}), "ok");
  const next = db.thread(db.bot(persistent).activeThreadId!);
  expect(next.modelId).toBe("thread-model");
  const context = db.getThreadBootstrapContext(next.threadId)!;
  expect(context.length).toBeLessThanOrEqual(40000);
  expect(context).toContain("完整配方：" + manager.get(persistent).recipeFile);
  expect(manager.getRecipe(persistent).content).toBe("recipe".repeat(2000));
  expect(context).not.toContain("# 命令白名单约束");
  expect(context.split("# 极简交接单\n\n")[1].split("\n\n# 最近四轮原话")[0].length).toBe(3000);
  expect(context).toContain("u3");
  expect(context).not.toContain("u0");
  expect(context).toContain("# 上一条会话");
  db.update(next.threadId, {status:"load_error"});
  expect((await send("retry")).thread.previousThreadId).toBe(id);
});

it("keeps the complete recipe accessible when it exceeds the entire bootstrap budget", async () => {
  const {manager, db, persistent, send} = fixture();
  const recipe = "start" + "x".repeat(41000) + "end";
  manager.saveRecipe(persistent, recipe);
  const {thread} = await send("start");
  const context = db.getThreadBootstrapContext(thread.threadId)!;
  expect(context.length).toBeLessThanOrEqual(40000);
  expect(context).toContain(manager.get(persistent).recipeFile);
  expect(context).toContain("start");
  expect(context.endsWith("end")).toBe(true);
  expect(manager.getRecipe(persistent).content).toBe(recipe);
});

it("persists disabled state through rename and restart, preserves history and blocks only new work", async()=>{
  const {manager,db,dir,deps,persistent,oneshot,send}=fixture();
  const first=await send("first");
  const count=db.threads().length;
  expect(manager.update(persistent,{enabled:false}).enabled).toBe(false);
  manager.update(persistent,{name:"新名字"});
  const reopened=new BotManager(db,new EventBus(()=>{}),new TranscriptStore(dir),dir,deps);
  expect(reopened.get(persistent)).toMatchObject({name:"新名字",enabled:false});
  await expect(reopened.sendMessage(persistent,request("blocked"))).rejects.toThrow("停用");
  expect(db.threads()).toHaveLength(count);
  expect(db.thread(first.thread.threadId).botId).toBe(persistent);
  expect(deps.startThreadTurn).toHaveBeenCalledTimes(1);
  await reopened.sendMessage(oneshot,request("unrelated"));
  reopened.update(persistent,{enabled:true});
  await reopened.sendMessage(persistent,request("again"));
  expect(deps.startThreadTurn).toHaveBeenCalledTimes(3);
  fs.writeFileSync(path.join(dir,"bots","bindings.json"),"{");
  await expect(reopened.sendMessage(persistent,request("bad metadata"))).rejects.toThrow("助手配置");
  expect(deps.startThreadTurn).toHaveBeenCalledTimes(3);
});

it("第 18 项 助手压缩被新消息打断，维护结束后恢复正确状态并能接下一条", async () => {
  const { manager, deps, db, send, persistent, append } = fixture();
  const { thread } = await send("先整理");
  const id = thread.threadId;
  const ready = gate(), finish = gate();
  deps.runNativeCompact.mockImplementationOnce(async () => {
    ready.release();
    await finish.wait;
    return { ok: false, beforeUsed: 88, afterUsed: 88, usageSize: 100 };
  });
  const settled = manager.onThreadSettled(db.update(id, { usageUsed: 88, usageSize: 100 }), "ok");
  await ready.wait;
  expect(manager.get(persistent).status).toBe("maintaining");
  append(id, "user", "补充一项");
  deps.isThreadBusy.mockReturnValue(true);
  manager.markRunning(persistent, id);
  finish.release();
  await settled;
  expect(manager.isMaintaining(persistent)).toBe(false);
  expect(manager.get(persistent)).toMatchObject({ status: "running", activeThreadId: id });
  expect(deps.summarizeHandoff).not.toHaveBeenCalled();
  deps.isThreadBusy.mockReturnValue(false);
  await manager.onThreadSettled(db.update(id, { usageUsed: 30 }), "ok");
  expect(manager.get(persistent).status).toBe("idle");
  expect((await send("接着做")).thread.threadId).toBe(id);
});

it("第 18 项 交接摘要期间发现用户追加的内容，保留原会话，空闲后仍能发送", async () => {
  const { manager, deps, db, send, persistent, append } = fixture();
  deps.runNativeCompact.mockResolvedValueOnce({ ok: true, afterUsed: 75, usageSize: 100 });
  const { thread } = await send("准备交接");
  const id = thread.threadId;
  deps.summarizeHandoff.mockImplementationOnce(async () => {
    append(id, "user", "补上原话");
    return "旧摘要";
  });
  await manager.onThreadSettled(db.update(id, { usageUsed: 88, usageSize: 100 }), "ok");
  expect(deps.summarizeHandoff).toHaveBeenCalledTimes(1);
  expect(deps.archiveThread).not.toHaveBeenCalled();
  expect(manager.get(persistent)).toMatchObject({ status: "idle", activeThreadId: id });
  expect((await send("继续原对话")).thread.threadId).toBe(id);
});

it("acknowledges three queued messages before a 30s rollover and delivers them FIFO", async () => {
  const { db, deps, manager, persistent, send, dir } = fixture(false);
  const { thread } = await send("开始");
  const entered = gate(), finish = gate();
  deps.summarizeHandoff.mockImplementationOnce(async () => { entered.release(); await finish.wait; return "交接"; });
  const settled = manager.onThreadSettled(db.update(thread.threadId, { usageUsed: 88, usageSize: 100 }), "ok");
  await entered.wait;
  const messages = ["第一条", "第二条", "第三条"].map(request);
  const journal = path.join(dir, "modules/conversations/queues");
  vi.useFakeTimers();
  try {
    const receipts = vi.fn();
    const pending = Promise.all(messages.map(req => manager.sendMessage(persistent, req))).then(receipts);
    await vi.advanceTimersByTimeAsync(2100);
    expect(receipts).toHaveBeenCalledWith(messages.map(() => expect.objectContaining({ queued: true })));
    await pending;
    await vi.advanceTimersByTimeAsync(27900);
    const stored = fs.readdirSync(journal).flatMap(file =>
      JSON.parse(fs.readFileSync(path.join(journal, file), "utf8")).entries.map((e: { req: { requestId: string } }) => e.req.requestId));
    expect(stored.sort()).toEqual(messages.map(m => m.requestId).sort());
    expect(deps.startThreadTurn).toHaveBeenCalledTimes(1);
    expect(deps.enqueueThreadTurn).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    deps.isThreadBusy.mockReturnValueOnce(false).mockReturnValue(true);
    finish.release();
    await settled;
  }
  const next = db.bot(persistent).activeThreadId!;
  expect(db.thread(next).previousThreadId).toBe(thread.threadId);
  expect(deps.startThreadTurn.mock.calls.slice(1).map(([a]) => [a.thread.threadId, a.text])).toEqual([[next, "第一条"]]);
  expect(deps.enqueueThreadTurn.mock.calls.map(([a]) => [a.threadId, a.text])).toEqual([[next, "第二条"], [next, "第三条"]]);
  expect(fs.readdirSync(journal)).toEqual([]);
});
