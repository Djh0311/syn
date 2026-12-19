import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test } from "vitest";
import { IndexDb } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { projectEvent } from "../src/renderer/store/projection";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";

const at = "2026-01-01T00:00:00Z";
const times = { createdAt: at, updatedAt: at };
const machine = { machineId: "m", displayName: "Machine", osKind: "linux", hostname: "host" };
const terminal = P.TerminalDescriptor.parse({ terminalId: "term", projectId: "p", cwd: "/", shell: "sh",
  title: "Terminal", cols: 80, rows: 24, status: "running", createdAt: at, lastActivityAt: at });
const schedule = P.ScheduleRecord.parse({ scheduleId: "s", projectId: "p", name: "hourly", cron: "0 * * * *",
  cronText: "hourly", prompt: "report", entryId: "e", enabled: true, autoArchiveOnSuccess: false, ...times });
const tool = P.ToolRecord.parse({ toolId: "tool", name: "tool", purpose: "build", kind: "daemon", command: "build",
  cwd: "/", status: "running", ...times });
const bot = P.BotRecord.parse({ botId: "b", name: "bot", mode: "persistent", recipeFile: "recipe.md", entryId: "e",
  allowedCommands: ["first", "带空格 \""], nativeCompactCount: 0, maxNativeCompacts: 2, compactTriggerRatio: 0.8,
  postCompactRolloverRatio: 0.75, fallbackRolloverRatio: 0.85, status: "maintaining", ...times });
const notification = P.NotificationRecord.parse({ notificationId: "n", title: "done", message: "", level: "info",
  resolved: false, ...times });
const thread = P.ThreadRecord.parse({ threadId: "t", projectId: "p", entryId: "e", title: "thread", status: "idle",
  archived: false, lastActivityAt: at, ...times });
const snapshot = P.KernelSnapshot.parse({ machine, epoch: "epoch", seq: 1, entries: [], projects: [], threads: [],
  pendingApprovals: [], touchedFilesByThread: {} });

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m2-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("opening a populated M1 database twice preserves rows and migrates defaults exactly once", () => {
  const dir = tempDir();
  const old = new DatabaseSync(path.join(dir, "kernel.sqlite"));
  old.exec(`
    CREATE TABLE projects(project_id TEXT PRIMARY KEY,machine_id TEXT,name TEXT,cwd TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE threads(thread_id TEXT PRIMARY KEY,project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
      title TEXT,entry_id TEXT,model_id TEXT,acp_session_id TEXT,status TEXT,archived INTEGER,load_error_code TEXT,
      load_error_message TEXT,error_message TEXT,usage_used INTEGER,usage_size INTEGER,last_activity_at TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE touched_files(thread_id TEXT REFERENCES threads(thread_id) ON DELETE CASCADE,rel_path TEXT,action TEXT,
      updated_at TEXT,PRIMARY KEY(thread_id,rel_path));
    CREATE TABLE idempotency_requests(thread_id TEXT,request_id TEXT,run_id TEXT,response_json TEXT,created_at TEXT,
      PRIMARY KEY(thread_id,request_id));
  `);
  old.prepare("INSERT INTO projects VALUES('p','m','legacy','/',?,?)").run(at, at);
  old.prepare("INSERT INTO threads(thread_id,project_id,title,entry_id,status,archived,last_activity_at,created_at,updated_at) VALUES('t','p','legacy','e','idle',1,?,?,?)").run(at, at, at);
  old.prepare("INSERT INTO touched_files VALUES('t','a','edit',?)").run(at);
  old.prepare("INSERT INTO idempotency_requests VALUES('t','uuid','run','{}',?)").run(at);
  old.close();

  for (const first of [true, false]) {
    const db = new IndexDb(dir);
    try {
      expect(db.project("p")).toMatchObject({ name: "legacy", isSystem: false });
      expect(db.thread("t")).toMatchObject({ archived: true, originKind: "user", queuedCount: first ? 0 : 2 });
      expect(db.sql.prepare("SELECT run_id FROM idempotency_requests").get()?.run_id).toBe("run");
      expect(db.touched("t")[0]).toMatchObject({ relPath: "a", runId: first ? undefined : "run" });
      if (first) {
        db.update("t", { queuedCount: 2 });
        db.sql.prepare("UPDATE touched_files SET run_id='run' WHERE thread_id='t'").run();
      }
    } finally {
      db.sql.close();
    }
  }
});

test("M2 index CRUD preserves nulls, booleans, JSON and unrelated fields across recovery", () => {
  const dir = tempDir(), db = new IndexDb(dir);
  try {
    const p = db.createProject("m", "system", dir, true);
    expect(p.isSystem).toBe(true);
    const t = db.createThread(p.projectId, "e", "new", "custom", {
      originKind: "bot", originId: "o", botId: "b", previousThreadId: "prev", bootstrapContext: "private",
    });
    expect(t).toMatchObject({ originKind: "bot", originId: "o", botId: "b", previousThreadId: "prev" });
    expect(t).not.toHaveProperty("bootstrapContext");
    expect(db.getThreadBootstrapContext(t.threadId)).toBe("private");
    db.clearThreadBootstrapContext(t.threadId);
    expect(db.getThreadBootstrapContext(t.threadId)).toBeNull();
    db.update(t.threadId, { modelId: null, queuedCount: 2 });
    expect(db.sql.prepare("SELECT model_id FROM threads WHERE thread_id=?").get(t.threadId)?.model_id).toBeNull();

    const s = db.createSchedule({ ...schedule, projectId: p.projectId, modelId: "custom" });
    const u = db.createTool(tool), b = db.createBot(bot), n = db.createNotification(notification);
    expect(db.updateSchedule(s.scheduleId, { enabled: false, autoArchiveOnSuccess: true, modelId: null }))
      .toMatchObject({ enabled: false, autoArchiveOnSuccess: true, modelId: null, cronText: "hourly" });
    expect(db.updateTool(u.toolId, { lastExitCode: -1 })).toMatchObject({ lastExitCode: -1, purpose: "build" });
    expect(b.allowedCommands).toEqual(bot.allowedCommands);
    expect(db.updateBot(b.botId, { allowedCommands: [] }).allowedCommands).toEqual([]);
    expect(db.updateNotification(n.notificationId, { resolved: true }).resolved).toBe(true);
    const runningBot = db.createBot({ ...bot, status: "running" });
    db.recoverInterruptedThreads(new TranscriptStore(dir));
    expect(db.thread(t.threadId)).toMatchObject({ status: "idle", queuedCount: 0 });
    expect(db.bots().map(row => row.status)).toEqual(["idle", "idle"]);
    expect(db.tools()[0].status).toBe("stopped");
    db.deleteBot(b.botId);
    db.deleteBot(runningBot.botId);
    db.deleteTool(u.toolId);
    db.deleteNotification(n.notificationId);
    db.deleteSchedule(s.scheduleId);
    db.createSchedule({ ...schedule, projectId: p.projectId });
    db.sql.prepare("DELETE FROM projects WHERE project_id=?").run(p.projectId);
    expect([db.schedules(), db.tools(), db.notifications(), db.bots()]).toEqual([[], [], [], []]);
  } finally {
    db.sql.close();
  }
});

test("HTTP thread metadata stays compact, a busy model reset is rejected and an idle reset takes effect", async () => {
  const f = await fixture({ mockModelIds: ["custom"] }), p = await f.project();
  const t = await f.client.createThread({ projectId: p.projectId, entryId: "mock", modelId: "custom",
    originKind: "schedule", originId: "sched", bootstrapContext: "private" });
  await f.client.sendMessage(t.threadId, { requestId: randomUUID(), text: "segments", creationSource: "schedule", createdBy: "sched" });
  await expect(f.client.updateThread(t.threadId, { modelId: null })).rejects.toMatchObject({ status: 409 });
  fs.writeFileSync(path.join(f.root, "finish"), "");
  const detail = await f.done(t.threadId);
  expect(detail.items[0]).toMatchObject({ creationSource: "schedule", createdBy: "sched" });
  expect((await f.client.updateThread(t.threadId, { modelId: null })).modelId).toBeUndefined();
  await f.message(t.threadId, "plain");
  await f.done(t.threadId);
  expect(f.calls().filter(x => x.method === "session/set_model").map(x => x.params.modelId)).toEqual(["custom", "dynamic"]);
  const raw = await f.client.request("/api/snapshot", P.KernelSnapshot.extend({ threads: P.ThreadRecord.passthrough().array() }));
  expect(raw.threads[0]).toMatchObject({ originKind: "schedule", originId: "sched" });
  expect(raw.threads[0]).not.toHaveProperty("bootstrapContext");
  expect((await f.client.entries()).find(e => e.id === "codex")?.capabilities.nativeCompact).toBe(true);
});

test("records project into a legacy snapshot by identity and transient events leave it untouched", () => {
  for (const [key, created, changed, deleted] of [
    ["terminals", { type: "terminal-updated", terminal }, { type: "terminal-updated", terminal: { ...terminal, title: "new" } }, { type: "terminal-deleted", terminalId: terminal.terminalId }],
    ["schedules", { type: "schedule-updated", schedule }, { type: "schedule-updated", schedule: { ...schedule, enabled: false } }, { type: "schedule-deleted", scheduleId: schedule.scheduleId }],
    ["tools", { type: "tool-updated", tool }, { type: "tool-updated", tool: { ...tool, name: "new" } }, { type: "tool-deleted", toolId: tool.toolId }],
    ["bots", { type: "bot-updated", bot }, { type: "bot-updated", bot: { ...bot, name: "new" } }, { type: "bot-deleted", botId: bot.botId }],
    ["notifications", { type: "notification-created", notification }, { type: "notification-resolved", notification: { ...notification, resolved: true } }, null],
  ] as const) {
    const next = projectEvent(snapshot, P.WsEventPayload.parse(created));
    const updated = projectEvent(next, P.WsEventPayload.parse(changed));
    expect(snapshot[key]).toEqual([]);
    expect(next[key]).toEqual([Object.values(created)[1]]);
    expect(updated[key]).toEqual([Object.values(changed)[1]]);
    if (deleted) expect(projectEvent(updated, deleted)[key]).toEqual([]);
  }
  for (const event of [
    { type: "tool-log", toolId: "tool", line: "log" }, { type: "terminal-output", terminalId: "term", data: "output" },
    { type: "open-file-preview", projectId: "p", relPath: "a" },
  ]) expect(projectEvent(snapshot, P.WsEventPayload.parse(event))).toBe(snapshot);
});

test("remote M2 methods encode identifiers, validate both wire boundaries and send the expected HTTP bodies", async () => {
  let pathSeen = "", methodSeen = "", bodySeen: unknown, response: unknown;
  let requests = 0;
  const client = new RemoteKernelClient("http://kernel", {
    fetch: async (url, init) => {
      requests++;
      pathSeen = String(url).slice("http://kernel/api/".length);
      methodSeen = init?.method ?? "GET";
      bodySeen = init?.body ? JSON.parse(String(init.body)) : undefined;
      return Response.json(response);
    },
  });
  const id = "a/b?中", encoded = "a%2Fb%3F%E4%B8%AD";
  const message = { requestId: randomUUID(), text: "hi" };
  const queued = { thread, runId: "r", queued: true, deduplicated: false };
  const wait = { threadIds: [id], timeoutMs: 100 };
  const output = { terminal, output: "", totalBytes: 0, truncated: false };
  const termInput = { data: "hello" }, resize = { cols: 40, rows: 10 };
  const ok = { ok: true }, recipe = { bot, content: "recipe" };
  const project = { projectId: "p" };
  const scheduleInput = P.CreateScheduleRequest.parse(schedule);
  const toolInput = P.CreateToolRequest.parse(tool);
  const botInput = P.CreateBotRequest.parse(bot);
  const note = { title: "n", message: "" }, cmd = { commandId: "cmd", input: { value: true } };
  const file = { ...project, relPath: "a.md" };
  async function check(method: string, path: string, data: unknown, call: () => Promise<unknown>, body?: unknown) {
    response = data;
    expect(await call()).toEqual(data);
    expect([methodSeen, pathSeen, bodySeen]).toEqual([method, path, body]);
  }
  await check("GET", `projects/${encoded}/active-threads`, [thread], () => client.activeThreadsForProject(id));
  await check("POST", `threads/${encoded}/queue`, queued, () => client.queueMessage(id, message), message);
  await check("POST", "threads/wait", { timedOut: false, threads: [] }, () => client.waitThreads(wait), wait);
  await check("GET", "terminals", [terminal], () => client.listTerminals());
  await check("POST", "terminals", terminal, () => client.createTerminal(project), project);
  await check("GET", `terminals/${encoded}/output?maxChars=0&stripAnsi=false`, output, () => client.readTerminalOutput(id, 0, false));
  await check("POST", `terminals/${encoded}/input`, ok, () => client.sendTerminalInput(id, termInput), termInput);
  await check("POST", `terminals/${encoded}/resize`, terminal, () => client.resizeTerminal(id, resize), resize);
  await check("DELETE", `terminals/${encoded}`, ok, () => client.deleteTerminal(id));
  await check("GET", "schedules", [schedule], () => client.listSchedules());
  await check("POST", "schedules", schedule, () => client.createSchedule(scheduleInput), scheduleInput);
  await check("PATCH", `schedules/${encoded}`, schedule, () => client.updateSchedule(id, { modelId: null }), { modelId: null });
  await check("POST", `schedules/${encoded}/run`, thread, () => client.runSchedule(id));
  await check("DELETE", `schedules/${encoded}`, ok, () => client.deleteSchedule(id));
  await check("GET", "tools", [tool], () => client.listTools());
  await check("POST", "tools", tool, () => client.createTool(toolInput), toolInput);
  await check("PATCH", `tools/${encoded}`, tool, () => client.updateTool(id, { projectId: null }), { projectId: null });
  await check("POST", `tools/${encoded}/start`, tool, () => client.startTool(id));
  await check("POST", `tools/${encoded}/stop`, tool, () => client.stopTool(id));
  await check("POST", `tools/${encoded}/run`, tool, () => client.runTool(id));
  await check("GET", `tools/${encoded}/logs`, { tool, lines: [], truncated: false }, () => client.readToolLogs(id));
  await check("DELETE", `tools/${encoded}`, ok, () => client.deleteTool(id));
  await check("GET", "bots", [bot], () => client.listBots());
  await check("POST", "bots", bot, () => client.createBot(botInput), botInput);
  await check("PATCH", `bots/${encoded}`, bot, () => client.updateBot(id, { allowedCommands: [] }), { allowedCommands: [] });
  await check("GET", `bots/${encoded}/recipe`, recipe, () => client.getBotRecipe(id));
  await check("PUT", `bots/${encoded}/recipe`, recipe, () => client.saveBotRecipe(id, "recipe"), { content: "recipe" });
  await check("POST", `bots/${encoded}/messages`, { ...queued, bot }, () => client.sendBotMessage(id, message), message);
  await check("GET", "notifications", [notification], () => client.listNotifications());
  await check("POST", "notifications", notification, () => client.createNotification(note), note);
  await check("POST", `notifications/${encoded}/resolve`, notification, () => client.resolveNotification(id));
  await check("GET", "commands", [], () => client.listCommands());
  await check("POST", "commands/invoke", ok, () => client.invokeCommand(cmd), cmd);
  await check("POST", "ui/open-file-preview", ok, () => client.openFilePreview(file), file);
  const before = requests;
  expect(() => client.waitThreads({ threadIds: [] })).toThrow();
  expect(() => client.sendTerminalInput(id, { data: "" })).toThrow();
  expect(requests).toBe(before);
  response = [{ toolId: "incomplete" }];
  await expect(client.listTools()).rejects.toThrow();
});

test("limits native compaction to two and reads bots created with a larger legacy limit", () => {
  for (const limit of [-1, 0, 1, 1.5, 2, 3])
    expect(P.UpdateBotRequest.safeParse({maxNativeCompacts:limit}).success).toBe([0,1,2].includes(limit));
  const db = new IndexDb(tempDir());
  try {
    const created = db.createBot(bot);
    db.sql.prepare("UPDATE bots SET max_native_compacts=5 WHERE bot_id=?").run(created.botId);
    expect(db.bot(created.botId).maxNativeCompacts).toBe(2);
  } finally { db.sql.close(); }
});
