import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import { expect, it, onTestFinished, vi } from "vitest";
import { fixture, type Fixture } from "./kernelFixture";
import { GavelGate } from "../src/infra/gateway/gavelGate";
import { BotManager } from "../src/kernel/botManager";
import { IndexDb, now } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { recordBotDoneEntry } from "../src/kernel/bots/botMaintenance";
import { runInternalCompact } from "../src/kernel/agent/turnRunner";
import * as history from "../src/renderer/store/prevThreadPagination";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { createProjectVerifyCommand, updateProjectVerifyCommand, getProjectHarnessVerifyState } from "../src/kernel/harness/projectVerifyStore";
import { assessMissedJobs } from "../src/kernel/ops/freshness";
import { registerMorningReaders } from "../src/kernel/memory/morningWindowHelpers";
import { buildMorningEditorPrompt, sanitizeAndBuildCompanion, sanitizeAndVerifyMorningArtifacts } from "../src/kernel/memory/morningOrchestratorHelpers";
import { applyProjectFacts, listProjectFacts } from "../src/kernel/memory/projectFactStore";

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v0320-b1-tb-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function database(dir: string) {
  const db = new IndexDb(dir);
  onTestFinished(() => db.sql.close());
  return db;
}
function configure(dir: string) {
  const key = "runtime-and-automation";
  const machineId = fs.existsSync(path.join(dir, "machine.json"))
    ? JSON.parse(fs.readFileSync(path.join(dir, "machine.json"), "utf8")).machineId : "local";
  commitUnifiedConfig(dir, { machineId, primaryWriterMachineId: machineId, primaryWriterOnline: true,
    input: { baseRev: 0, domains: { [key]: { ...createDefaultUnifiedConfigDomains()[key],
      botMaintenance: { highWaterRolloverRatio: .7 }, notifications: { infoTtlDays: 2 } } } } });
}
async function bot() {
  const dir = temp(), db = database(dir), store = new TranscriptStore(dir);
  const compact = vi.fn(async () => ({ ok: true, beforeUsed: 90, afterUsed: 70, usageSize: 100 }));
  const archive = vi.fn(async (id: string) => { db.update(id, { archived: true }); });
  const turns: string[][] = [];
  const start = async ({ thread, text }: { thread: {threadId: string}; text: string }) => {
    turns.push([thread.threadId, text]);
    return { runId: randomUUID() };
  };
  const manager = new BotManager(db, new EventBus(() => {}), store, dir, {
    machineId: "local", pickDefaultEntry: () => ({ entryId: "mock", modelId: "m" }),
    getEntry: () => ({ id: "mock", label: "mock", installed: true, command: "mock", models: [],
      capabilities: { nativeCompact: true, mcp: false, cancel: true, loadSession: true } }),
    startThreadTurn: start, enqueueThreadTurn: ({ threadId, text }) => start({ thread: { threadId }, text }),
    isThreadBusy: id => turns.slice(1).some(([target]) => target === id),
    archiveThread: archive, runNativeCompact: compact, summarizeHandoff: async () => "交接",
  });
  manager.initDefaults();
  const { botId } = manager.create({ name: "assistant", entryId: "mock", modelId: "m", mode: "persistent", recipeContent: "职责" });
  const send = (text: string, expectedThreadId?: string) => manager.sendMessage(botId, { text, requestId: randomUUID(), expectedThreadId });
  const { thread } = await send("start");
  return { manager, botId, thread, send, turns, compact, archive, dir, db, store };
}

it("V1 闲置三小时与启动恢复均保留人工记忆和自选阈值", async () => {
  const { manager, botId, db, thread, compact, archive, store } = await bot();
  const file = path.join(manager.memoryStore.rootDir, botId, "memory.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "本人记录");
  const stamp = fs.statSync(file).mtimeMs;
  db.updateBot(botId, { compactTriggerRatio: .53, status: "idle" });
  const lastActivityAt = new Date(Date.now() - 10800000).toISOString();
  store.append({ type:"user", threadId:thread.threadId, itemId:"old", text:"旧任务", createdAt:lastActivityAt });
  store.append({ type:"assistant", threadId:thread.threadId, itemId:"done", text:"已交付", createdAt:lastActivityAt, status:"completed" });
  db.update(thread.threadId, { status:"idle", lastActivityAt, usageUsed: 88, usageSize: 100 });
  expect(db.thread(thread.threadId).lastActivityAt).toBe(lastActivityAt);
  manager.initDefaults();
  await manager.sweepIdleBots(() => true);
  expect(db.bot(botId)).toMatchObject({ activeThreadId: thread.threadId, compactTriggerRatio: .53 });
  expect(compact).not.toHaveBeenCalled();
  expect(archive).not.toHaveBeenCalled();
  expect([fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs]).toEqual(["本人记录", stamp]);
});

it.each([false, true])("V1 压缩后恰好 70%，换窗期间连发三条，归档故障=%s", async fail => {
  const { manager, botId, db, thread, send, turns, compact, archive, dir } = await bot();
  configure(dir);
  const old = thread.threadId;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  compact.mockImplementationOnce(async () => {
    await barrier;
    return { ok: true, beforeUsed: 90, afterUsed: 70, usageSize: 100 };
  });
  if (fail) archive.mockRejectedValueOnce(Error("磁盘故障"));
  const settled = Promise.allSettled([manager.onThreadSettled(db.update(old, { usageUsed: 90, usageSize: 100 }), "ok")]);
  await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
  const texts = ["一", "二", "三"];
  const pending = Promise.allSettled(texts.map(t => send(t, old)));
  release();
  const replies = await pending;
  await settled;
  if (fail) {
    expect(replies).toEqual(texts.map(() => expect.objectContaining({ status: "rejected",
      reason: expect.objectContaining({ status: 503, message: expect.stringMatching(/换窗失败/) }) })));
    expect(turns).toHaveLength(1);
  } else {
    const target = db.bot(botId).activeThreadId;
    expect(target).not.toBe(old);
    expect(replies.map(r => r.status)).toEqual(texts.map(() => "fulfilled"));
    expect(turns.slice(1)).toEqual(texts.map(t => [target, t]));
  }
});

it("V1 25 轮逐条核账，跨 14 月溢出后逐月读回", async () => {
  const { manager, db, store, botId, thread, dir } = await bot();
  const botMemory = manager.memoryStore, expected: string[] = [];
  for (let i = 0; i < 25; i++) {
    const t = db.createThread(thread.projectId, "mock", "轮次" + i);
    const kind = i % 4;
    store.append({ type: "user", threadId: t.threadId, itemId: randomUUID(), text: "你好", createdAt: now() });
    store.append({ type: "assistant", threadId: t.threadId, itemId: randomUUID(), text: "收到", createdAt: now(), status: "completed" });
    if (kind === 1 || kind === 3) {
      const name = "deliverable-" + i + ".md";
      fs.writeFileSync(path.join(dir,name), "交付物 " + i);
      db.sql.prepare("INSERT INTO touched_files(thread_id,rel_path,action,updated_at) VALUES(?,?,?,?)")
        .run(t.threadId,name,"create",now());
    }
    recordBotDoneEntry({ db, store, botId, botMemory, thread: t, source: kind === 2 ? "subagent" : "bot",
      outcome: kind === 1 ? "cancelled" : "ok" });
    if (kind >= 2) expected.push(t.threadId);
  }
  const entries = botMemory.readDoneLog(botId).entries;
  expect(entries.map(e => e.threadId).sort()).toEqual(expected.sort());
  expect(entries.filter(e => e.touchedFilesCount === 1)).toHaveLength(6);
  const months = Array.from({ length: 15 }, (_, i) => new Date(Date.UTC(2024, i, 15)).toISOString());
  for (const timestamp of months) botMemory.appendDoneEntry(botId, { ...entries[0], timestamp, threadId: timestamp, conclusion: "验".repeat(16000) });
  const files = fs.readdirSync(path.join(botMemory.rootDir, botId));
  for (const stamp of months.slice(0, 13)) {
    expect(files).toContain("done-archive-" + stamp.slice(0, 7) + ".md");
    expect(botMemory.readDoneLog(botId, { day: stamp.slice(0, 10) }).entries.map(e => e.threadId)).toContain(stamp);
  }
});

it("V1 第 16 窗回指第 4 窗时停止，不截断也不重复", async () => {
  const key = JSON.stringify(["n","0"]);
  history.resetPrevThreadChain(key, "0");
  onTestFinished(() => history.clearPrevThreadChain(key));
  const seen: string[] = [];
  const remote = { getThreadDetail: async (id: string) => ({
    thread: { botId: "b", previousThreadId: id === "16" ? "4" : String(+id + 1) }, items: [{ itemId: id }] }) };
  let cursor: string | undefined = history.encodePrevThreadCursor("1");
  while (cursor && seen.length <= 16) {
    const page = await history.fetchPredecessorThreadPage(remote as never, key, "0", cursor, () => true);
    seen.push(...page.items.map(i => i.itemId));
    cursor = page.nextCursor;
  }
  expect(seen).toEqual(Array.from({ length: 16 }, (_, i) => String(i + 1)));
  expect(history.historyEndLabel("n","0")).toContain("循环");
});

it("V1 无下降实测时只发 /compact", async () => {
  const launch = vi.fn(async () => {});
  const result = await runInternalCompact({ db: { thread: () => ({ usageUsed: 88, usageSize: 100 }) },
    lookup: vi.fn(), update: vi.fn(), launch } as never, "t");
  expect(result.suggestion).toBe("handoff");
  expect(launch.mock.calls.map(args => (args as unknown[])[2])).toEqual(["/compact"]);
});

const post = (f: Fixture, route: string, data: unknown, headers = {}) =>
  f.client.request(route, z.any(), { method: "POST", body: JSON.stringify(data), headers });
async function frozen(f: Fixture, exit = 0, delay = 0, targetOnly = false) {
  const { threadId, projectId } = await f.thread();
  // The classifier sees a service command as inert quoted data. Only the local marker and sleep execute.
  const command = 'echo "systemctl restart clash" >> runs; sleep ' + delay + '; exit ' + exit;
  createProjectVerifyCommand(f.dataDir, projectId, f.root, { command, commandId: "slow", name: "冻结检查", kind: "check", scope: "full" });
  const error = await post(f, "/api/projects/" + projectId + "/harness-verify/run",
    { commandId: "slow", ...(targetOnly ? { threadId } : {}) },
    targetOnly ? {} : { "x-syn-thread-id": threadId }).catch(e => e);
  expect(error).toMatchObject({ status: 428, ticket: { id: expect.any(String) } });
  expect(error.ticket.originThreadId).toBe(targetOnly ? undefined : threadId);
  return { id: error.ticket.id, threadId, projectId };
}

function receiptSource(db: IndexDb, store: TranscriptStore, projectId: string) {
  const { threadId } = db.createThread(projectId, "mock", "验收记录");
  return (status: string) => {
    const itemId = randomUUID();
    store.append({ type: "assistant", threadId, itemId, createdAt: now(), status: "completed", text: "sku 核验结果 " + status });
    return { sourceKind: "verified_receipt", sourceThreadId: threadId, sourceItemId: itemId };
  };
}

it("V2 record_project_fact 五态持久化，按项目和事项联动，保留 428", async () => {
  const f = await fixture();
  const { id, projectId } = await frozen(f);
  const db = database(f.dataDir);
  const receipt = receiptSource(db, new TranscriptStore(f.dataDir), projectId);
  const keys = ["todo:sku", "morning-decision:d1", "todo:sku2", "gavel:" + id, "todo:sku"];
  const ids = keys.map((dedupKey, i) => db.createNotification({ title: "核验", message: "pending", dedupKey,
    projectId: i === 4 ? "elsewhere" : projectId, level: "info", resolved: false }).notificationId);
  for (const status of ["awaiting_owner", "in_progress", "rework", "paused", "done"]) {
    const result = await post(f, "/api/memory/project-facts", { projectId, topicKey: "sku", status, summary: status,
      ...receipt(status), decisionIds: ["d1",id] });
    expect(result.fact.sourceKind).toBe("verified_receipt");
    expect(result.fact.status).toBe(status);
    expect(listProjectFacts(f.dataDir, projectId).map(r => r.status)).toEqual([status]);
    const pending = status === "awaiting_owner";
    expect(ids.map(key => db.notification(key).resolved)).toEqual([!pending,!pending,false,false,false]);
    const cards = ["d1","other",id].map(decisionId => ({ decisionId, locator: { projectId },
      category: decisionId === id ? "authorize_once" : "direction" }));
    expect(applyProjectFacts(f.dataDir, { featuredDecisions: cards, finalizedAt: "2026-01-01" } as never)
      .featuredDecisions.map(c => c.decisionId)).toEqual(pending ? ["d1","other",id] : ["other",id]);
  }
  expect((await f.client.request("/api/gavel/" + id, z.any())).status).toBe("pending");
});

it("V2 核销过程中发生 SQLite 错误，通知和事实共同回滚", async () => {
  const f = await fixture(), { projectId } = await f.project();
  const db = database(f.dataDir);
  const receipt = receiptSource(db, new TranscriptStore(f.dataDir), projectId);
  const ids = ["todo:sku","morning:sku"].map(dedupKey => db.createNotification({
    projectId, dedupKey, title: "验收", message: "旧", resolved: false, level: "info",
  }).notificationId);
  db.sql.exec(`CREATE TRIGGER fault BEFORE UPDATE ON notifications
    WHEN NEW.resolved=1 AND EXISTS (SELECT 1 FROM notifications WHERE resolved=1 AND project_id=NEW.project_id)
    BEGIN SELECT RAISE(ABORT,'injected fault'); END`);
  await expect(post(f,"/api/memory/project-facts",{ projectId, topicKey: "sku", status: "done", summary: "已完成",
    ...receipt("done") })).rejects.toMatchObject({ status: 503 });
  expect(ids.map(key => db.notification(key).resolved)).toEqual([false,false]);
  expect(listProjectFacts(f.dataDir, projectId)).toEqual([]);
});

it("V2 发卡前读最新原话，忽略自动指令，按锚点稳定编号，缺采集撤卡", () => {
  const dir = temp(), db = database(dir), store = new TranscriptStore(dir);
  const answeredIds = new Set<string>(), snoozedIds = new Set<string>();
  registerMorningReaders(answeredIds, { dir, db, store });
  const day = "2026-12-28", basis = day + "T00:00:00Z", later = day + "T02:00:00Z";
  const quotes = ["元旦已上架", "带货4片打回"];
  const briefs = quotes.map((text, i) => {
    const cwd = path.join(dir, String(i)), projectName = "项目" + i;
    fs.mkdirSync(cwd);
    const { projectId } = db.createProject("local", projectName, cwd);
    const { threadId } = db.createThread(projectId, "mock", "原话");
    for (const [itemId, createdAt, body] of [["old",basis,"待验收"],["new",later,text],["auto",day+"T03:00:00Z","自动通过"]]) {
      store.append({ type: "user", itemId, createdAt, text: body, threadId, creationSource: itemId === "auto" ? "schedule" : "user" });
    }
    return { cwd, projectName, projectId, threadId, isLocal: true, nodeId: "local", coveredUntil: basis, briefMarkdown: "旧验收" };
  });
  for (let i = 0; i < 16; i++) {
    const folder = path.join(briefs[0].cwd, ".agents/skills/skill-" + i);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: skill-" + i + "\ndescription: 项目技能\n---\n用法");
  }
  fs.writeFileSync(path.join(briefs[0].cwd, "TOOLS.md"), "四渠道生图策略：A、B、C、D");
  const prompt = buildMorningEditorPrompt({ answeredIds, snoozedIds, day, briefs, missingSources: [], roomsSummary: [],
    orphanThreads: [], opsAnomalies: { renewalAlerts: [], activeAlerts: [], unresolvedNotifications: [] } } as never);
  expect(prompt).toContain("同一事项整合为 1 张母卡");
  expect(prompt).toContain("四渠道生图策略");
  for (let i = 0; i < 16; i++) expect(prompt).toContain("skill-" + i + "/SKILL.md");
  const issue = (title: string, fail = false) => sanitizeAndBuildCompanion({ answeredIds, snoozedIds, day, nowIso: now(), briefCount: 2,
    missingSources: fail ? [{ sourceKind: "project_assistant", label: briefs[0].projectName, projectId: briefs[0].projectId, reason: "超时" }] : [],
    rawCompanion: { featuredDecisions: briefs.map(({ projectId, threadId, projectName }, i) => ({
      decisionId: title + i, title, category: "accept_artifact", summary: "待验收", updatedAt: basis, options: [],
      locator: { projectId, threadId, projectName, itemId: "old" } })) } });
  const cards = issue("旧版").featuredDecisions;
  expect(cards).toHaveLength(2);
  quotes.forEach((q,i) => {
    expect(cards[i].summary).toContain("需重核");
    expect(cards[i].summary).toContain(q);
    expect(cards[i].locator.subsequentChangesSummary).toContain(later);
  });
  expect(issue("改措辞").featuredDecisions.map(c => c.decisionId)).toEqual(cards.map(c => c.decisionId));
  const failed = issue("重试", true);
  expect(failed.featuredDecisions.map(c => c.locator.projectId)).toEqual([briefs[1].projectId]);
  expect(sanitizeAndVerifyMorningArtifacts("晨报", failed).markdown).toContain("今天没核到（超时）");
});

it("V2 07:35 后台回执足够，过期信息与恢复故障自消，30 天待决仍在", async () => {
  const f = await fixture(), dir = f.dataDir, db = database(dir);
  fs.writeFileSync(path.join(dir, "20261228.md"), "后台完成");
  const alerts = assessMissedJobs({ now: new Date("2026-12-28T10:00:00"), kbDir: dir, dailyDir: dir,
    backup: { backedUpAt: now() } as never });
  expect(alerts.map(a => a.job)).not.toContain("daily_refresh_0800");
  configure(dir);
  const ids = ["info:old","owner_decision:old","schedule-err:s","info:fresh"].map((dedupKey,i) => {
    const n = db.createNotification({ title: "消息", message: "通知", dedupKey, resolved: false, level: i === 2 ? "error" : "info" });
    db.sql.prepare("UPDATE notifications SET created_at=? WHERE notification_id=?")
      .run(new Date(Date.now() - [3,30,3,1][i]*86400000).toISOString(), n.notificationId);
    return n.notificationId;
  });
  const schedules = vi.spyOn(IndexDb.prototype, "schedules").mockReturnValue([{ scheduleId: "s", lastOutcome: "ok", lastRunAt: now() }] as never);
  try { await f.client.request("/api/alerts", z.any()); } finally { schedules.mockRestore(); }
  expect(ids.map(id => db.notification(id).resolved)).toEqual([true,false,true,false]);
});

it.each([
  { exit:0, sync:false, changed:false }, { exit:1, sync:false, changed:false },
  { exit:0, sync:true, changed:false }, { exit:0, sync:false, changed:true },
])("V3 exit=$exit sync=$sync 确认前命令变更=$changed，WS 和原窗均收到终态", async ({ exit,sync,changed }) => {
  const f = await fixture(), { id, threadId, projectId } = await frozen(f, exit, sync ? .2 : 1.6);
  if (changed) updateProjectVerifyCommand(f.dataDir,projectId,f.root,"slow",
    { name:"变更", command:"echo changed >> runs", kind:"check", scope:"full" });
  const { ticket } = await post(f, "/api/ws-ticket", {});
  const ws = new WebSocket(f.url.replace(/^http/, "ws") + "/ws?ticket=" + encodeURIComponent(ticket));
  onTestFinished(() => { ws.terminate(); });
  const events: string[] = [];
  ws.on("message", buf => {
    const { event } = JSON.parse(buf.toString());
    if (event?.type === "gavel-resolved" && event.ticket.id === id) events.push(event.ticket.execution?.status);
  });
  await once(ws, "open");
  const confirm = () => post(f, "/api/gavel/" + id + "/confirm", sync ? { sync } : {});
  const start = performance.now(), ack = await confirm(), ms = performance.now() - start;
  const status = exit || changed ? "failed" : "succeeded";
  console.info("V3 confirm", { ms, exit, sync });
  if (!sync) {
    expect(ms).toBeLessThan(100);
    expect(ack).toMatchObject({ status: "consumed", execution: { status: "running" }, asyncAccepted: true });
    expect(await Promise.all([confirm(),confirm()].map(p => p.catch(e => e.status)))).toEqual([409,409]);
  } else {
    expect(ms).toBeGreaterThanOrEqual(200);
    expect(ack.execution.status).toBe(status);
  }
  await expect.poll(() => events.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
  const runs = getProjectHarnessVerifyState(f.dataDir, projectId, f.root).recentRuns;
  console.info("V3 execution", { exitCode: runs[0]?.exitCode, status: runs[0]?.status, events });
  expect(runs.map(r => r.exitCode)).toEqual(changed ? [] : [exit]);
  expect.soft(events).toEqual(["running",status]);
  if (changed) expect(fs.existsSync(path.join(f.root,"runs"))).toBe(false);
  else expect(fs.readFileSync(path.join(f.root, "runs"), "utf8").trim().split("\n")).toHaveLength(1);
  const { items } = await f.client.getThreadDetail(threadId);
  const receipts = items.filter(i => i.itemId === "gavel-" + id);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ text: expect.stringContaining(exit || changed ? "执行失败" : "执行成功") });
}, 15000);

it("V2 record_project_fact 仅可追溯的本人直发原话核销待决", async () => {
  const f = await fixture(), { projectId, threadId } = await f.thread();
  const db = database(f.dataDir), store = new TranscriptStore(f.dataDir);
  const { notificationId } = db.createNotification({ projectId, dedupKey: "morning-decision:sku",
    title: "待决", message: "待核实", resolved: false, level: "info" });
  const base = { threadId, createdAt: now(), text: "确认上架" };
  store.append({ ...base, type: "assistant", itemId: "ai" });
  store.append({ ...base, type: "user", itemId: "auto", creationSource: "schedule" });
  store.append({ ...base, type: "user", itemId: "human", creationSource: "user" });
  const record = (source: object) => post(f, "/api/memory/project-facts", {
    projectId, topicKey: "listing", status: "done", summary: base.text, decisionIds: ["sku"], ...source,
  });
  const quote = { sourceKind: "owner_quote", sourceThreadId: threadId };
  for (const source of [{}, { sourceKind: "owner_quote", sourceItemId: "human" }, quote,
    { ...quote, sourceItemId: "ai" }, { ...quote, sourceItemId: "auto" }]) {
    expect(await record(source)).toMatchObject({ fact: { sourceKind: "ai_inference" },
      clearedNotificationIds: [], clearedDecisionIds: [] });
    expect(listProjectFacts(f.dataDir, projectId)[0].sourceKind).toBe("ai_inference");
    expect(db.notification(notificationId).resolved).toBe(false);
  }
  expect(await record({ ...quote, sourceItemId: "human" })).toMatchObject({
    fact: { ...quote, sourceItemId: "human" }, clearedNotificationIds: [notificationId], clearedDecisionIds: ["sku"],
  });
  expect(db.notification(notificationId).resolved).toBe(true);
});

it("V3 内核重启对账 running 票据，连续重启只向原窗写一次失败回执", async () => {
  const f = await fixture(), { id, threadId } = await frozen(f);
  await f.restart(() => {
    const claim = new GavelGate(f.dataDir).claimPendingForExecution(id);
    expect(claim).toMatchObject({ mode: "execute", ticket: { execution: { status: "running" } } });
  });
  for (let i = 0; i < 2; i++) {
    if (i) await f.restart();
    expect(await f.client.request("/api/gavel/" + id, z.any())).toMatchObject({
      originThreadId: threadId, execution: { status: "failed", errorCode: "KERNEL_RESTART_INTERRUPTED" },
    });
    const { items } = await f.client.getThreadDetail(threadId);
    expect(items.filter(item => item.itemId === "gavel-" + id)).toMatchObject([
      { type: "assistant", text: expect.stringMatching(/执行失败.*内核重启/) },
    ]);
    expect(fs.existsSync(path.join(f.root, "runs"))).toBe(false);
  }
});

it("V3 无来源头的 428 不把请求体 threadId 当作回执来源", async () => {
  const f = await fixture(), { id, threadId } = await frozen(f, 0, 0, true);
  const ack = await post(f, "/api/gavel/" + id + "/confirm", { sync: true });
  expect(ack.execution.status).toBe("succeeded");
  expect(ack.originThreadId).toBeUndefined();
  expect((await f.client.getThreadDetail(threadId)).items.some(i => i.itemId === "gavel-" + id)).toBe(false);
});
