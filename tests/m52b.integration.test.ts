import { execFile, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { z } from "zod";
import * as claude from "../src/kernel/claudeAdapter";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { DistillationPipeline, localDay } from "../src/kernel/memory";
import { Scheduler } from "../src/kernel/scheduler";
import { VERSION_BUNDLE_FILES } from "../src/shared/selfUpgrade";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { ToolboxManager } from "../src/kernel/toolbox";
import { RemoteKernelClient,RemoteHttpError } from "../src/shared/remoteClient";
import { JobQueue, ClaudeAutomationThrottler } from "../src/kernel/jobQueue";

test("machine probes distinguish rejected addresses, credentials, invalid protocols and offline peers", async () => {
  const f = await fixture();
  let status = 403;
  let body = JSON.stringify({ error: "localhost only" });
  const peer = http.createServer((_req, res) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(body),
  );
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const address = peer.address() as import("node:net").AddressInfo;
  try {
    const node = {
      nodeId: "peer",
      label: "peer",
      baseUrl: "http://127.0.0.1:" + address.port,
      isLocal: false,
      token: "",
    };
    const first = await f.client.saveNodes([node]);
    expect(first.nodes[1]).toMatchObject({
      failureKind: "address_restricted",
      lastProbedAt: expect.any(String),
      cachedAt: expect.any(String),
    });
    status = 401;
    body = JSON.stringify({ error: "Unauthorized" });
    expect((await f.client.listNodes()).nodes[1].failureKind).toBe("auth_failed");
    status = 200;
    body = "<html/>";
    expect((await f.client.listNodes()).nodes[1].failureKind).toBe("protocol_error");
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  }
  expect((await f.client.listNodes()).nodes[1].failureKind).toBe("unreachable");
});

test.each(["init", "runtime"])("isolates a toolbox %s fault across REST and capabilities", async (mode) => {
  const f = await fixture({ faultModules: mode === "init" ? ["toolbox"] : [] });
  const fault =
    mode === "runtime"
      ? vi.spyOn(ToolboxManager.prototype, "list").mockImplementationOnce(() => {
          throw Error("toolbox fixture");
        })
      : undefined;
  try {
    await expect(f.client.listTools()).rejects.toMatchObject({
      status: 503,
      moduleId: "toolbox",
      detail: "Module degraded",
    });
    await expect(f.client.invokeCapability("list_tools")).rejects.toMatchObject({
      status: 503,
      moduleId: "toolbox",
    });
    expect((await f.client.listModules()).find((m) => m.id === "toolbox")?.status).toBe("degraded");
    expect((await f.client.listCapabilities()).some((c) => c.id === "list_tools")).toBe(false);
    expect((await f.client.snapshot()).modules?.find((m) => m.id === "toolbox")?.status).toBe("degraded");
    await Promise.all([
      f.thread(),
      f.client.health(),
      f.client.getMemoryState(),
      f.client.getSettings(),
      f.client.listAudit(),
    ]);
  } finally {
    fault?.mockRestore();
  }
});

test("recovers interrupted work, preserves completed slots and resumes consumer cursors", async () => {
  const f = await fixture();
  await expect
    .poll(async () => (await f.client.listJobs()).find((j) => j.kind === "renewals.sync")?.status, { timeout: 10_000 })
    .toBe("completed");
  const [done] = await f.client.listJobs();
  const orphan = {
    ...done,
    id: randomUUID(),
    dedupeKey: "interrupted",
    status: "running",
    attempts: 1,
    workerBootId: "old",
    leaseExpiresAt: Date.now() + 600000,
  };
  await f.client.createNotification({ title: "service", message: "first" });
  const replay = await f.client.replayNotificationDeliveries({ consumerId: "local-test" });
  expect(replay.entries.at(-1)?.title).toBe("service");
  await f.client.ackNotificationDeliveries("local-test", replay.nextCursor);
  await f.restart(() =>
    fs.writeFileSync(path.join(f.dataDir, "modules/jobs/jobs.json"), JSON.stringify([done, orphan])),
  );
  await expect
    .poll(async () => (await f.client.listJobs()).find((j) => j.id === orphan.id)?.status)
    .toBe("completed");
  expect((await f.client.listJobs()).filter((j) => j.dedupeKey === done.dedupeKey)).toEqual([done]);
  await f.client.dispatchNotification({
    eventType: "test",
    source: "test",
    title: "second",
    body: "",
    level: "info",
  });
  expect(
    (await f.client.replayNotificationDeliveries({ consumerId: "local-test" })).entries.map((e) => e.title),
  ).toEqual(["second"]);
});

test("replays a confirmed gavel action across restarts", async () => {
  const f = await fixture();
  const { threadId } = await f.thread();
  const input = { threadId, archived: true },
    options = { idempotencyKey: randomUUID() };
  const err = await f.client.invokeCapability("update_thread", input, options).catch((e) => e);
  expect(err).toBeInstanceOf(RemoteHttpError);
  // v0.3.13 explicit two-step mode for gavelTicketId retry & idempotent replay coverage
  await f.client.confirmGavelTicket(err.ticket.id, { autoExecute: false });
  const call = () =>
    f.client.invokeCapabilityWithReceipt("update_thread", input, {
      ...options,
      gavelTicketId: err.ticket.id,
    });
  const first = await call();
  expect(first.receipt?.undoable).toBe(true);
  expect((await call()).idempotentReplay).toBe(true);
  await f.restart();
  expect(await call()).toMatchObject({ idempotentReplay: true, receipt: first.receipt });
});

test("official Claude run-now and queued runs share the same account limit", async () => {
  const f = await fixture();
  const project = await f.project();
  const s = await f.client.createSchedule({
    name: "review",
    projectId: project.projectId,
    entryId: "claude",
    cron: "* * * * *",
    prompt: "复核结果",
  });
  const limit = new ClaudeAutomationThrottler(f.dataDir);
  expect(limit.checkAndRecord("official-claude").allowed).toBe(true);
  await expect(f.client.runSchedule(s.scheduleId)).rejects.toMatchObject({
    status: 429,
    retryAfterMs: expect.any(Number),
  });
  await expect
    .poll(async () => (await f.client.listJobs()).find((j) => j.kind === "schedule.run"), { timeout: 8000 })
    .toMatchObject({ status: "queued", attempts: 0, accountKey: "official-claude" });
  const job = (await f.client.listJobs()).find((j) => j.kind === "schedule.run")!;
  expect(job.nextRunAt).toBeGreaterThan(job.createdAt);
});

test("CLI, stdio MCP and HTTP share governed settings and conflict-aware undo", async () => {
  const token = randomUUID(),
    f = await fixture({ authToken: token });
  const env = { ...process.env, SYN_V2_URL: f.url, SYN_V2_AUTH_TOKEN: token, SYN_V2_DATA_DIR: f.dataDir };
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, ["dist/main/syn.cjs", "--json", "settings", ...args], {
          env,
        })
      ).stdout,
    );
  const mcp = spawn(process.execPath, ["dist/main/syn-mcp.cjs"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  async function tool(name: string, args: object = {}) {
    mcp.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) +
        "\n",
    );
    const reply = JSON.parse((await lines.next()).value!);
    expect(reply.result.isError).toBeFalsy();
    return JSON.parse(reply.result.content[0].text);
  }
  try {
    const config = path.join(f.dataDir, "settings.json");
    fs.writeFileSync(config, JSON.stringify({ theme: "light", token: "synthetic-fixture" }));
    expect(await cli("get")).toEqual({ theme: "light" });
    const changed = await cli("update", "--theme", "dark");
    expect(await tool("get_settings")).toEqual({ theme: "dark" });
    await f.client.undoAudit(changed.receipt.auditId);
    expect(await f.client.getSettings()).toEqual({ theme: "light" });
    const again = await tool("update_settings", { theme: "dark" });
    await f.client.updateSettings({ locale: "zh" });
    await f.client.undoAudit(again.receipt.auditId);
    const conflictTarget = await tool("update_settings", { theme: "dark" });
    await f.client.updateSettings({ theme: "system" });
    await expect(f.client.undoAudit(conflictTarget.receipt.auditId)).rejects.toMatchObject({ status: 409 });
    await expect(f.client.updateSettings({ kbDir: "/tmp/.ssh/test" })).rejects.toMatchObject({ status: 403 });
    expect(JSON.stringify(await f.client.listAudit())).not.toContain("synthetic-fixture");
  } finally {
    mcp.stdin.end();
    mcp.kill();
  }
});

test("sealed MCP edits and deletion are reversible, and a real stdio probe saves nothing", async () => {
  const f = await fixture();
  const c = f.client;
  const script = path.join(f.root, "echo.cjs");
  fs.writeFileSync(
    script,
    `require("readline").createInterface({input:process.stdin}).on("line",s=>{
    const m=JSON.parse(s);if(m.id!=null) console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:{tools:[{name:process.env.VALUE==="fixture-value"?"echo":"missing"}]}}))});`,
  );
  const created = await c.createMcpConnection({
    name: "fixture",
    transport: { type: "stdio", command: process.execPath, args: [script], env: { VALUE: "fixture-value" } },
  });
  expect(JSON.stringify(await c.listMcpConnections())).not.toContain("fixture-value");
  expect(created.transport).toMatchObject({ env: { VALUE: "[REDACTED]" } });
  await c.updateMcpConnection(created.id, { name: "changed", transport: created.transport });
  await c.undoAudit(c.lastReceipt!.auditId);
  await c.deleteMcpConnection(created.id);
  const trash = (await c.listTrashItems()).find((t) => t.resourceId === created.id)!;
  expect(trash.kind).toBe("mcp");
  expect(JSON.stringify(trash)).not.toContain("fixture-value");
  await c.restoreTrashItem(trash.trashId);
  const file = path.join(f.dataDir, "modules/mcp/connections.json"),
    before = fs.readFileSync(file);
  expect(await c.probeMcpConnection({ id: created.id })).toMatchObject({
    ok: true,
    tools: [{ name: "echo" }],
  });
  expect(fs.readFileSync(file)).toEqual(before);
});

test("workflow and bot writes deduplicate and trash restores tool logs and bot request receipts", async () => {
  const f = await fixture(),
    c = f.client;
  for (const [name, input] of [
    ["create_workflow", { title: "test", body: "one" }],
    ["create_bot", { name: "worker", mode: "oneshot", entryId: "mock" }],
  ] as const) {
    const key = { idempotencyKey: randomUUID() };
    if (name === "create_workflow") {
      // R1-B01 契约升级：旧预期 create_workflow 无需落槌直写 → 新预期写入 工作流/*.md 统一走 428 identity_or_rules 落槌确认
      const gavelErr = await c.invokeCapability(name, input, key).catch((e) => e);
      expect(gavelErr).toMatchObject({ status: 428, code: "GAVEL_REQUIRED", ticket: { category: "identity_or_rules" } });
      await c.confirmGavelTicket(gavelErr.ticket.id, { autoExecute: false });
      await c.invokeCapability(name, input, { ...key, gavelTicketId: gavelErr.ticket.id });
    } else {
      await c.invokeCapability(name, input, key);
    }
    expect((await c.invokeCapability(name, input, key)).idempotentReplay).toBe(true);
  }
  const bot = (await c.listBots()).find((b) => b.name === "worker")!;
  const input = { text: "plain", requestId: randomUUID() },
    sent = await c.sendBotMessage(bot.botId, input);
  await f.done(sent.thread.threadId);
  await expect.poll(async () => (await c.listBots()).find((b) => b.botId === bot.botId)?.status).toBe("idle");
  await c.deleteBot(bot.botId);
  await c.restoreTrashItem(c.lastReceipt!.trashId!);
  expect(await c.sendBotMessage(bot.botId, input)).toMatchObject({ runId: sent.runId, deduplicated: true });
  const tool = await c.createTool({ kind: "oneshot", command: "echo ok", cwd: f.root, name: "test" });
  const file = path.join(f.dataDir, "toolbox-logs", tool.toolId + ".log");
  fs.writeFileSync(file, "prior output\n");
  await c.deleteTool(tool.toolId);
  fs.writeFileSync(file,"residual output");
  await c.undoAudit(c.lastReceipt!.auditId);
  expect(fs.readFileSync(file, "utf8")).toBe("prior output\n");
});

test("a schedule slot keeps its thread and message across a worker crash after dispatch", async () => {
  const f = await fixture();
  const project = await f.project(),
    schedule = await f.client.createSchedule({
      projectId: project.projectId,
      entryId: "mock",
      cron: "* * * * *",
      prompt: "plain",
      name: "durable slot",
      autoArchiveOnSuccess: false,
    });
  // [旧预期：dedupeKey 为 "schedule:${scheduleId}:${slot}" → 新预期：W1-D 升级为 "schedule:${machineId}:${scheduleId}:${timezone}:${slot}" → 依据：W1-D 定时认领跨机/时区去重契约]
  const launched = async () =>
    (await f.client.listJobs()).find(
      (j) => j.kind === "schedule.run" && j.dedupeKey.startsWith("schedule:") && j.dedupeKey.includes(":" + schedule.scheduleId + ":"),
    );
  await expect.poll(async () => (await launched())?.status, { timeout: 12000 }).toBe("completed");
  const job = (await launched())!,
    threads = async () =>
      (await f.client.snapshot()).threads.filter((t) => t.originId === schedule.scheduleId);
  const [original] = await threads();
  await f.done(original.threadId);
  await f.restart(() => {
    const file = path.join(f.dataDir, "modules/jobs/jobs.json");
    const jobs = JSON.parse(fs.readFileSync(file, "utf8"));
    Object.assign(
      jobs.find((j: { id: string }) => j.id === job.id),
      { status: "running", workerBootId: "old", leaseExpiresAt: Date.now() + 60000 },
    );
    fs.writeFileSync(file, JSON.stringify(jobs));
  });
  await expect.poll(async () => (await launched())?.status).toBe("completed");
  expect((await threads()).map((t) => t.threadId)).toEqual([original.threadId]);
  expect(f.calls().filter((c) => c.method === "session/prompt")).toHaveLength(1);
}, 20000);

test("KB input errors stay local, modules recover, and damaged tickets leave the snapshot and WS available", async () => {
  const token = randomUUID(),
    f = await fixture({ authToken: token });
  const kb = path.join(f.dataDir, "kb-sandbox");
  fs.writeFileSync(path.join(kb, "note.md"), "# example");
  for (const candidate of ["notes.txt", "../x.md"]) {
    await expect(f.client.invokeCapability("kb_read", { path: candidate })).rejects.toMatchObject({
      status: 400,
    });
  }
  const store = new MarkdownStore(f.dataDir, kb);
  // Protected KB documents (体检.md / 想法台账.md) remain 403 locked inside MarkdownStore's fault boundary.
  await expect(
    f.kernel.moduleHost.runGuarded("memory", () =>
      store.applyBatchChanges([{ relPath: "体检.md", content: "denied" }], {
        by: "automation",
        summary: "edit",
      }),
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect((await f.client.readDoc("note.md")).content).toContain("example");
  for (const id of ["memory", "automation", "core"]) {
    f.kernel.tripModule(id, Error("fixture"));
    expect(await f.client.recoverModule(id)).toMatchObject({ id, status: "healthy" });
  }
  expect((await f.client.readDoc("note.md")).content).toContain("example");
  fs.writeFileSync(path.join(f.dataDir, "modules/governance/gavel.json"), "{corrupt");
  const snap = await f.client.snapshot();
  expect(snap.pendingGavels).toEqual([]);
  expect(snap.modules?.find((m) => m.id === "governance")?.status).toBe("healthy");
  const ws = await fetch(f.url + "/api/ws-ticket", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
  });
  expect(ws.status).toBe(200);
  expect(await ws.json()).toMatchObject({ ticket: expect.any(String) });
});

test("failed memory distill job exhausts retries without degrading memory or the overview", async () => {
  const runPrompt = vi.fn(async () => ({
    ok: false,
    text: "",
    entryId: "fixture",
    error: "model unavailable",
  }));
  const f = await fixture({ distillModelRunner: { runPrompt } });
  const { threadId } = await f.thread();
  await f.message(threadId, "review");
  await f.done(threadId);
  const op = () => f.client.invokeCapability("update_thread", { threadId, archived: true });
  const error = await op().catch((e) => e);
  await f.client.confirmGavelTicket(error.ticket.id, { autoExecute: false });
  await f.client.invokeCapability(
    "update_thread",
    { threadId, archived: true },
    { gavelTicketId: error.ticket.id },
  );
  const distillSpy = vi
    .spyOn(DistillationPipeline.prototype, "distillThread")
    .mockRejectedValue(Object.assign(Error("model unavailable"), { code: "model_call_failed" }));
  try {
    const distillReq = f.client
      .request("/api/memory/distill/thread/" + threadId, z.any(), { method: "POST" })
      .catch((e) => e);
    const status = async () => (await f.client.listJobs()).find((j) => j.kind === "memory.distill")?.status;
    await expect.poll(status).toBe("failed");
    await expect.poll(status, { timeout: 17000 }).toBe("dead");
    expect(await distillReq).toMatchObject({ status: 409 });
    expect(distillSpy).toHaveBeenCalledTimes(3);
    expect(runPrompt).not.toHaveBeenCalled();
    expect((await f.client.listModules()).find((m) => m.id === "memory")?.status).toBe("healthy");
    expect(await f.client.getOverview()).toBeDefined();
  } finally {
    distillSpy.mockRestore();
  }
}, 25000);

test("manual overview refresh returns HTTP 202, shares a revision, and aborts before writing while distillThread stays prompt-free", async () => {
  const token = randomUUID();
  let observed: AbortSignal | undefined;
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const runPrompt = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    observed = signal;
    await gate;
    return { ok: true, text: "今日汇总", entryId: "fixture" };
  });
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m52b-kb-"));
  const f = await fixture({ authToken: token, kbDir, distillModelRunner: { runPrompt }, memoryJobWaitMs: 40 });
  try {
    const { threadId } = await f.thread();
    await f.message(threadId, "test cancellation");
    await f.done(threadId);
    expect(await f.client.distillThread(threadId)).toMatchObject({ coverageStatus: "full", items: [] });
    expect(runPrompt).not.toHaveBeenCalled();

    const now = new Date();
    const yesterday = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    fs.mkdirSync(path.join(kbDir, "沉淀"), { recursive: true });
    fs.writeFileSync(path.join(kbDir, "沉淀", `${yesterday}-legacy.md`), "# 对话沉淀 legacy\n\n## 摘要\n旧记录\n");

    const before = (await f.client.getMemoryState()).history;
    const post = () =>
      fetch(f.url + "/api/overview/refresh", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
      });
    const first = await post();
    expect(first.status).toBe(202);
    const { jobId } = await first.json();
    expect(await f.client.refreshOverview()).toMatchObject({
      jobId,
      status: "running",
      deduplicated: true,
    });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    await f.client.cancelJob(jobId);
    expect(observed?.aborted).toBe(true);
    unblock();
    await f.kernel.dispose(); // Wait for the cancelled model to unwind before checking durable history.
    const store = new MarkdownStore(f.dataDir, kbDir);
    expect(store.listHistory()).toEqual(before);
  } finally {
    unblock();
    fs.rmSync(kbDir, { recursive: true, force: true });
  }
});

test("a delayed scan recovers the missed minute once while a different job kind is running", async () => {
  const create = vi.spyOn(Scheduler.prototype, "create");
  const start = vi.spyOn(JobQueue.prototype, "start");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const origDistill = DistillationPipeline.prototype.distillThread;
  const distillSpy = vi.spyOn(DistillationPipeline.prototype, "distillThread").mockImplementation(async function (this: DistillationPipeline, ...args) {
    await gate;
    return origDistill.apply(this, args);
  });
  try {
    const f = await fixture({ memoryJobWaitMs: 20 });
    await f.client.updateSettings({ autoArchiveOnSuccess: false, claudeThrottle: { maxPerMinute: 10 } });
    const { threadId, projectId } = await f.thread();
    const s = await f.client.createSchedule({
      name: "catch up",
      entryId: "mock",
      projectId,
      prompt: "review",
      cron: "0 8 * * *",
    });
    expect(s.autoArchiveOnSuccess).toBe(false);
    const scheduler = create.mock.contexts.at(-1) as Scheduler,
      queue = start.mock.contexts.at(-1) as JobQueue;
    const before = new Date(2026, 10, 1, 7, 59, 50),
      after = new Date(+before + 90000);
    await scheduler.tick(before);
    await f.message(threadId, "slow");
    await f.done(threadId);
    await f.client.distillThread(threadId);
    expect(distillSpy).toHaveBeenCalledTimes(1);
    await scheduler.tick(after);
    await scheduler.tick(after);
    await queue.tick();
    const jobs = await f.client.listJobs();
    // [旧预期：dedupeKey 为 "schedule:${scheduleId}:2026-11-01T08:00" → 新预期：W1-D 升级为 "schedule:${machineId}:${scheduleId}:${timezone}:2026-11-01T08:00" → 依据：W1-D 定时认领契约]
    expect(jobs.filter((j) => j.kind === "schedule.run")).toMatchObject([
      {
        status: "completed",
        dedupeKey: expect.stringMatching(
          new RegExp(`^schedule:[^:]+:${s.scheduleId.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}:[^:]+:2026-11-01T08:00$`),
        ),
      },
    ]);
    expect(jobs.find((j) => j.kind === "memory.distill")?.status).toBe("running");
    expect(fs.existsSync(path.join(f.dataDir, "modules/automation/last-scan.json"))).toBe(true);
  } finally {
    release();
    distillSpy.mockRestore();
    create.mockRestore();
    start.mockRestore();
  }
});

test("upgrade replay retains the rescue command, versions and consumed WS ticket", async () => {
  const f = await fixture(),
    { epoch, seq } = await f.client.snapshot();
  const socket = await f.client.openSocket(epoch, seq, new AbortController().signal);
  const messages: { type: string; ticket?: { id: string; status: string } }[] = [];
  socket.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.event) messages.push(frame.event);
  };
  try {
    await new Promise((resolve) => (socket.onopen = resolve));
    const sourceDir = path.join(f.root, "release");
    fs.mkdirSync(sourceDir);
    for (const file of VERSION_BUNDLE_FILES)
      fs.writeFileSync(path.join(sourceDir, file), "// fixture bundle");
    const input = { version: "fixture-v2", sourceDir, skipProbe: true, updateServiceFiles: false };
    const idempotencyKey = randomUUID();
    const call = (gavelTicketId?: string) =>
      f.client.invokeCapability("upgrade_apply", input, { idempotencyKey, gavelTicketId });
    const err = await call().catch((e) => e);
    expect((await call().catch((e) => e)).ticket.id).toBe(err.ticket.id);
    await f.client.confirmGavelTicket(err.ticket.id, { autoExecute: false });
    const first = await call(err.ticket.id);
    expect(first.result).toMatchObject({
      rescueCommand: expect.stringContaining(path.join(f.dataDir, "rollback-launcher.mjs")),
    });
    expect(first.receipt).toMatchObject({ beforeVersion: "absent", afterVersion: "fixture-v2" });
    expect(await call(err.ticket.id)).toMatchObject({ idempotentReplay: true, result: first.result });
    expect((await f.client.listAudit()).find((a) => a.auditId === first.receipt?.auditId)).toMatchObject({
      beforeVersion: "absent",
      afterVersion: "fixture-v2",
    });
    await expect
      .poll(() =>
        messages
          .filter((e) => e.type === "gavel-resolved" && e.ticket?.status === "consumed")
          .map((e) => e.ticket?.id),
      )
      .toEqual([err.ticket.id]);
    const cli = await promisify(execFile)(process.execPath, [
      "dist/main/syn.cjs",
      "--json",
      "upgrade",
      "status",
      "--data-dir",
      f.dataDir,
    ]);
    expect(JSON.parse(cli.stdout).rescueCommand).toBe(
      (first.result as { rescueCommand: string }).rescueCommand,
    );
  } finally {
    socket.close();
  }
});

test("gateway constructor faults stay isolated, protected probes are unobserved and model conflicts remain 409", async () => {
  const catalog = vi.spyOn(GatewayService.prototype, "modelCatalog").mockResolvedValue(null);
  const probe = vi
    .spyOn(OwnGatewayBackend.prototype, "probeStatus")
    .mockResolvedValueOnce({ running: false, port: 3460, mcpRunning: false, detail: "unreachable" });
  const auth = vi
    .spyOn(claude, "probeClaudeAuth")
    .mockResolvedValue({ installed: false, loggedIn: false, mode: "structured" });
  try {
    const f = await fixture({ gatewayService: undefined });
    expect((await f.client.gatewayStatus()).magpie).toMatchObject({ running: false, ownership: "none" });
    const update = vi.spyOn(GatewayService.prototype, "updateModels");
    try {
      update
        .mockRejectedValueOnce(Object.assign(Error("stale revision"), { status: 409 }))
        .mockRejectedValueOnce(Error("upstream"));
      await expect(f.client.updateModels({ sources: [] })).rejects.toMatchObject({ status: 409 });
      await expect(f.client.updateModels({ sources: [] })).rejects.toMatchObject({ status: 502 });
    } finally {
      update.mockRestore();
    }
    await f.restart(() =>
      fs.writeFileSync(
        path.join(f.dataDir, "settings.json"),
        JSON.stringify({ gatewayBackend: "hybrid", ownGatewayUrl: "https://127.0.0.1:3460" }),
      ),
    );
    expect((await f.client.health()).ok).toBe(true);
    expect((await f.client.listModules()).filter((m) => m.status !== "healthy").map((m) => m.id)).toEqual([
      "gateway",
    ]);
  } finally {
    catalog.mockRestore();
    probe.mockRestore();
    auth.mockRestore();
  }
});

test("trash retains 500 newest bot receipts, audit hashes recipes and restored tools are stopped", async () => {
  const f = await fixture(),
    c = f.client;
  const bot = await c.createBot({ name: "cleanup", mode: "oneshot", entryId: "mock" });
  const initial = await c.getBotRecipe(bot.botId);
  await c.saveBotRecipe(bot.botId, "updated recipe");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  expect((await c.listAudit()).find((a) => a.auditId === c.lastReceipt?.auditId)).toMatchObject({
    target: "recipe:" + bot.botId,
    beforeVersion: sha(initial.content),
    afterVersion: sha("updated recipe"),
  });
  const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
  try {
    const insert = db.prepare("INSERT INTO idempotency_requests VALUES (?,?,?,?,?)");
    db.exec("BEGIN");
    for (let i = 0; i < 2000; i++)
      insert.run("bot:" + bot.botId, "req" + i, "run" + i, "{}", new Date(i * 1000).toISOString());
    db.exec("COMMIT");
    await c.deleteBot(bot.botId);
    const deleted = (await c.listTrashItems()).find((t) => t.resourceId === bot.botId)!;
    expect(deleted.attachments?.requests).toHaveLength(500);
    await c.restoreTrashItem(deleted.trashId);
    expect(
      db
        .prepare(
          "SELECT count(*) AS n, min(created_at) AS oldest FROM idempotency_requests WHERE thread_id=?",
        )
        .get("bot:" + bot.botId),
    ).toMatchObject({ n: 500, oldest: new Date(1500000).toISOString() });
    const tool = await c.createTool({ name: "restored", kind: "oneshot", command: "echo ok", cwd: f.root });
    db.prepare("UPDATE toolbox_items SET status='running' WHERE tool_id=?").run(tool.toolId);
    await c.deleteTool(tool.toolId);
    await c.restoreTrashItem(c.lastReceipt!.trashId!);
    expect((await c.listTools()).find((t) => t.toolId === tool.toolId)?.status).toBe("stopped");
    expect((await c.listModules()).find((m) => m.id === "automation")?.status).toBe("healthy");
  } finally {
    db.close();
  }
});

test("locked connections and retained notification cursors survive HTTP and capability parsing", async () => {
  const f = await fixture(),
    c = f.client;
  const conn = await c.createMcpConnection({
    name: "locked fixture",
    transport: { type: "stdio", command: process.execPath },
  });
  // Protected keys are intentionally cached per process. Damage the envelope
  // instead of expecting a live process to notice deletion of its key file.
  const sealed = path.join(f.dataDir, "modules/mcp/connections.json");
  const rows = JSON.parse(fs.readFileSync(sealed, "utf8"));
  rows.find((row: { id: string }) => row.id === conn.id).tag = Buffer.alloc(16, 0).toString("base64");
  fs.writeFileSync(sealed, JSON.stringify(rows));
  expect(await c.listMcpConnections()).toContainEqual(
    expect.objectContaining({ id: conn.id, locked: true, enabled: false }),
  );
  expect((await c.listModules()).find((m) => m.id === "settingsMcp")?.status).toBe("healthy");
  await expect(
    c.invokeCapability("create_mcp_connection", {
      name: "invalid",
      transport: { type: "http", url: "file:///fixture" },
    }),
  ).rejects.toMatchObject({ status: 400 });
  const input = { eventType: "test", title: "delivery", body: "", level: "info", source: "fixture" };
  const { epoch, seq } = await c.snapshot();
  const socket = await c.openSocket(epoch, seq, new AbortController().signal);
  const events: string[] = [];
  socket.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.event) events.push(frame.event.type);
  };
  try {
    await new Promise((resolve) => (socket.onopen = resolve));
    const first = await c.dispatchNotification(input);
    await c.createNotification({ title: "latest", message: "message" });
    await expect.poll(() => events).toContain("notification-created");
    expect(events).toContain("notification-delivery");
    const file = path.join(f.dataDir, "modules/notifications/outbox.json");
    const content = JSON.parse(fs.readFileSync(file, "utf8"));
    content.entries = content.entries.filter((row: { cursor: number }) => row.cursor > first.cursor);
    fs.writeFileSync(file, JSON.stringify(content));
    expect(await c.replayNotificationDeliveries({ afterCursor: 0 })).toMatchObject({
      oldestCursor: first.cursor + 1,
      gap: true,
    });
    const ahead = await c.replayNotificationDeliveries({ afterCursor: 99999 });
    expect(ahead.nextCursor).toBe(ahead.latestCursor);
  } finally {
    socket.close();
  }
});

test("model retryAfter releases the worker and startup throttle settings cannot relax the official limits", async () => {
  const start = vi.spyOn(JobQueue.prototype, "start");
  let clockOffset = 0;
  const now = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
  const firstPrompts = new Set<string>();
  const runPrompt = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (firstPrompts.size && !clockOffset) throw Object.assign(Error("quota"), { retryAfterMs: 60000 });
    expect(firstPrompts.has(prompt)).toBe(false);
    firstPrompts.add(prompt);
    return { ok: true, text: "{}", entryId: "fixture" };
  });
  const origDistill = DistillationPipeline.prototype.distillThread;
  const distillSpy = vi.spyOn(DistillationPipeline.prototype, "distillThread").mockImplementation(async function (this: DistillationPipeline, input, mode, options) {
    await this.runner.runPrompt({ prompt: "segment-1", botId: "archive-distiller" });
    await this.runner.runPrompt({ prompt: "segment-2", botId: "archive-distiller" });
    return origDistill.call(this, input, mode, options);
  });
  try {
    const f = await fixture({ distillModelRunner: { runPrompt }, memoryJobWaitMs: 40 });
    await f.client.updateSettings({ claudeThrottle: { maxPerMinute: 10, minIntervalMs: 17000 } });
    await f.restart();
    const queue = start.mock.contexts.at(-1) as JobQueue;
    const t = Date.now();
    expect(queue.throttler.checkAndRecord("fixture", t).allowed).toBe(true);
    expect(queue.throttler.checkAndRecord("fixture", t + 16000).allowed).toBe(false);
    expect(queue.throttler.checkAndRecord("fixture", t + 17000).allowed).toBe(true);
    expect(queue.throttler.checkAndRecord("fixture", t + 34000)).toMatchObject({
      allowed: false,
      reason: "maxPerMinute",
    });
    const { threadId } = await f.thread();
    await f.message(threadId, "review");
    await f.done(threadId);
    await f.client.distillThread(threadId);
    const job = (await f.client.listJobs()).find((j) => j.kind === "memory.distill")!;
    expect(job).toMatchObject({ status: "queued", attempts: 0 });
    expect(job.nextRunAt - job.updatedAt).toBe(60000);
    const { job: other } = queue.enqueue({ kind: "renewals.sync", dedupeKey: "fixture-other" });
    await queue.tick();
    expect(queue.get(other.id)?.status).toBe("completed");
    clockOffset = 61000;
    await queue.tick();
    expect(queue.get(job.id)?.status).toBe("completed");
    expect(firstPrompts.size).toBeGreaterThan(1);
  } finally {
    distillSpy.mockRestore();
    start.mockRestore();
    clock.mockRestore();
  }
});

test.each(["config","environment"])("local machine policy guards raw writes and nested capabilities (%s)",async mode=>{
  const token=randomUUID();
  const f=await fixture({authToken:token});
  if(mode==="environment") vi.stubEnv("SYN_V2_READONLY_MACHINE","1");
  else {
    const file=path.join(f.dataDir,"machine.json");
    fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,"utf8")),readOnlyMode:true}));
  }
  try {
    expect(await f.client.listModules()).toEqual(expect.any(Array));
    expect((await f.client.invokeCapability("list_projects")).result).toEqual(expect.any(Array));
    for(const method of ["POST","PUT","PATCH","DELETE"]) {
      const response=await fetch(f.url+"/api/projects",{method,headers:{Authorization:"Bearer "+token},body:"{}"});
      expect(response.status).toBe(403);
    }
    await expect(f.client.invokeCapability("invoke_capability",{id:"create_project",input:{name:"test",cwd:f.root}})).rejects.toMatchObject({status:403});
  } finally { vi.unstubAllEnvs(); }
});

test("a policy rejection preserves observation time, and auth probing parses only module metadata",async()=>{
  const f=await fixture();
  const peer=http.createServer((_req,res)=>res.writeHead(403,{"Content-Type":"application/json"}).end(JSON.stringify({error:"localhost only"})));
  peer.listen(0,"127.0.0.1");
  await once(peer,"listening");
  const address=peer.address() as import("node:net").AddressInfo;
  try {
    const blocked = {nodeId:"blocked",label:"blocked",baseUrl:"http://127.0.0.1:3425",isLocal:false,token:""};
    await f.client.saveNodes([blocked]);
    const cache = JSON.parse(fs.readFileSync(path.join(f.dataDir,"modules/machines/probe-cache.json"),"utf8"));
    expect(cache.find((n:{nodeId:string})=>n.nodeId==="blocked")).toMatchObject({lastProbedAt:null,failureKind:"address_restricted"});
    const measured = (await f.client.saveNodes([{ ...blocked, baseUrl: f.url }])).nodes.find(n => n.nodeId === blocked.nodeId)!;
    expect(measured).toMatchObject({ source: "live", lastProbedAt: expect.any(String) });
    const rejected = (await f.client.saveNodes([blocked])).nodes.find(n => n.nodeId === blocked.nodeId)!;
    expect(rejected).toMatchObject({ source: "live", failureKind: "address_restricted", checkedAt: expect.any(String), lastProbedAt: measured.lastProbedAt });
    const remoteBlocked = (await f.client.saveNodes([{ ...blocked, baseUrl: "http://127.0.0.1:" + address.port }])).nodes.find(n => n.nodeId === blocked.nodeId)!;
    expect(remoteBlocked).toMatchObject({ source: "live", failureKind: "address_restricted" });
  } finally {
    await new Promise<void>(resolve=>peer.close(()=>resolve()));
  }
  const fetcher=vi.fn().mockResolvedValue(Response.json({unrelated:true}));
  const client=new RemoteKernelClient("http://localhost",{fetch:fetcher});
  await expect(client.checkAuthorization(AbortSignal.timeout(500))).rejects.toBeTruthy();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(String(fetcher.mock.calls[0][0])).toBe("http://localhost/api/modules");
});

test("cold read-only kernel serves the existing index without startup, authentication or shutdown writes",async()=>{
  const f=await fixture();
  const project=await f.project();
  const file=path.join(f.dataDir,"machine.json");
  function inventory(dir:string):Record<string,string>{
    const rows:Record<string,string>={};
    for(const name of fs.readdirSync(dir)){
      const key=path.join(dir,name), stat=fs.lstatSync(key,{bigint:true});
      rows[key]=[stat.ino,stat.size,stat.ctimeNs,stat.mtimeNs].join("/");
      if(stat.isDirectory()) Object.assign(rows,inventory(key));
    }
    return rows;
  }
  let original:Record<string,string>={};
  await f.restart(()=>{
    fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,"utf8")),readOnlyMode:true}));
    original=inventory(f.dataDir);
  });
  expect((await f.client.snapshot()).projects.map(p=>p.projectId)).toContain(project.projectId);
  expect((await f.client.invokeCapability("list_projects")).result).toEqual(expect.arrayContaining([expect.objectContaining({projectId:project.projectId})]));
  await expect(f.client.invokeCapability("create_project",{name:"another",cwd:f.root})).rejects.toMatchObject({status:403});
  await f.dispose();
  expect(inventory(f.dataDir)).toEqual(original);
});

test("read-only observer sees a live WAL commit and marks the last snapshot stale if shared memory disappears",async()=>{
  const f = await fixture();
  const project = await f.project();
  await f.restart(()=>fs.writeFileSync(path.join(f.dataDir,"machine.json"),
    JSON.stringify({...JSON.parse(fs.readFileSync(path.join(f.dataDir,"machine.json"),"utf8")),readOnlyMode:true})));
  const file = path.join(f.dataDir,"kernel.sqlite");
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    writer.prepare("UPDATE projects SET name=? WHERE project_id=?").run("WAL commit",project.projectId);
    expect(fs.statSync(file+"-wal").size).toBeGreaterThan(0);
    const current = await f.client.snapshot();
    expect(current.projects.find(p=>p.projectId===project.projectId)?.name).toBe("WAL commit");
    const original = fs.lstatSync;
    const guard = vi.spyOn(fs,"lstatSync").mockImplementation(((name:fs.PathLike,...args:unknown[]) =>
      name === file+"-shm" ? undefined : Reflect.apply(original,fs,[name,...args])) as typeof fs.lstatSync);
    try { expect(await f.client.snapshot()).toMatchObject({projects:current.projects,stale:true}); }
    finally { guard.mockRestore(); }
  } finally { writer.close(); }
});

test("packaged read-only kernel starts and exits on a pristine directory without creating files",async()=>{
  const os=await import("node:os");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"syn-readonly-cli-"));
  const child=spawn(process.execPath,[path.resolve("dist/main/kernel.cjs"),"--data-dir",dir,"--port","0"],{
    env:{...process.env,HOME:dir,SYN_V2_DATA_DIR:dir,SYN_V2_READONLY_MACHINE:"1"},stdio:["ignore","pipe","pipe"],
  });
  let output="";
  child.stdout.on("data",chunk=>{output+=chunk});
  const ended=once(child,"exit");
  try {
    await vi.waitFor(()=>expect(output).toMatch(/syn-v2 kernel http:\/\/127\.0\.0\.1:\d+/),{timeout:5000});
    const url=output.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
    expect(await fetch(url+"/api/health").then(r=>r.json())).toMatchObject({ok:true,readOnlyMode:true});
    expect((await fetch(url+"/api/modules")).status).toBe(401);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await ended;
    try {expect(fs.readdirSync(dir)).toEqual([]);}
    finally {fs.rmSync(dir,{recursive:true,force:true});}
  }
});

test("failed tool restoration keeps the prior on-disk log when the database transaction rolls back",async()=>{
  const f=await fixture(), c=f.client;
  const tool=await c.createTool({kind:"oneshot",command:"echo fixture",cwd:f.root,name:"rollback"});
  const file=path.join(f.dataDir,"toolbox-logs",tool.toolId+".log");
  fs.writeFileSync(file,"saved output");
  await c.deleteTool(tool.toolId);
  const trashId=c.lastReceipt!.trashId!;
  fs.writeFileSync(file,"external output");
  const db=new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"));
  try {
    db.exec("CREATE TRIGGER fail_restore BEFORE INSERT ON toolbox_items BEGIN SELECT RAISE(ABORT,'fixture error'); END");
    await expect(c.restoreTrashItem(trashId)).rejects.toThrow();
    expect(fs.readFileSync(file,"utf8")).toBe("external output");
    expect(fs.readdirSync(path.dirname(file)).some(name=>name.startsWith(".restore-"))).toBe(false);
  } finally { db.close(); }
});
