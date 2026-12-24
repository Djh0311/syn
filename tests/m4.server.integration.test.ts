import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { resolveMainBundleFile } from "../src/kernel/nodeRuntime";
import { DistillationPipeline, LedgerStore, MarkdownStore, type DistillModelRunner } from "../src/kernel/memory";
import { fixture } from "./kernelFixture";

const empty = {
  ideas: [],
  decisions: [],
  unfinished: [],
  deliverables: [],
  lessons: [],
  whoAmISuggestions: [],
  linkedItemOutcome: null,
};
const reply = (data: object) => ({ ok: true, entryId: "fresh", text: JSON.stringify({ ...empty, ...data }) });

async function setup(runPrompt: DistillModelRunner["runPrompt"] = async () => reply({})) {
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m4-kb-"));
  onTestFinished(() => fs.rmSync(kbDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(kbDir, "我是谁.md"), "# 我是谁\n## 一句话\n关注交付\n");
  fs.writeFileSync(path.join(kbDir, "总览.md"), "## 在跑\n### 测试\n- 等他定：检查文档\n");
  fs.writeFileSync(path.join(kbDir, "项目卡-测试.md"), "# 独有项目卡标记\n");
  const token = randomUUID();
  const f = await fixture({ kbDir, distillModelRunner: { runPrompt }, disableAutoMagpie: true, authToken: token });
  return { ...f, kbDir, token };
}

test("only the compact profile and verification hint enter the first successful enabled user prompt", async () => {
  const f = await setup();
  const { startupContext: context } = await f.client.getMemoryState();
  const { threadId } = await f.thread();
  // Opening context is opt-in; this case explicitly enables it before checking the first prompt.
  await f.client.setThreadContextEnabled(threadId, { enabled: true });
  const prompts = () => f.calls().filter((c) => c.method === "session/prompt").map((c) => c.params.prompt[0].text);
  await f.message(threadId, "first");
  expect((await f.done(threadId)).items[0]).toMatchObject({ type: "user", text: "first" });
  expect(prompts()).toEqual([context.content + "\n\n" + context.verificationHint + "\n\n---\n\nfirst"]);
  expect(prompts()[0]).not.toContain("独有项目卡标记");
  expect(await f.client.getThreadContextState(threadId)).toMatchObject({ enabled: true, applied: true });
  await f.message(threadId, "second");
  await f.done(threadId);
  expect(prompts().at(-1)).toBe("second");
  const other = await f.thread();
  await f.client.setThreadContextEnabled(other.threadId, { enabled: false });
  await f.message(other.threadId, "private");
  await f.done(other.threadId);
  expect(prompts().at(-1)).toBe("private");
  expect(await f.client.getThreadContextState(other.threadId)).toMatchObject({ applied: false });
  await f.client.setThreadContextEnabled(other.threadId, { enabled: true });
  await f.message(other.threadId, "继续老对话");
  await f.done(other.threadId);
  expect(prompts().at(-1)).toBe("继续老对话");
  await expect(f.client.getThreadContextState(randomUUID())).rejects.toMatchObject({ status: 404 });
});

test("legacy /api/overview/items/* methods are removed while morning decide updates KB directly and archive writes local distill", async () => {
  const run = vi.fn(async () => reply({ linkedItemOutcome: { summary: "等待人工检查", artifacts: [] } }));
  const f = await setup(run);
  const { itemId } = (await f.client.getOverview()).decisions[0];
  const { threadId } = await f.thread();
  // [旧预期：f.client.decideItem/dispatchItem 存在并返回 410 → 新预期：旧客户端方法已物理删除且旧路由返回 404，统一改走 decideMorningItem → 依据：波次 2 包 2B 物理删旧]
  expect("decideItem" in f.client).toBe(false);
  expect("dispatchItem" in f.client).toBe(false);
  await expect(f.client.request(`/api/overview/items/${itemId}/decide`, { parse: (v: unknown) => v } as never, { method: "POST", body: JSON.stringify({ decisionText: "旧接口", close: false }) })).rejects.toMatchObject({ status: 404 });
  await expect(f.client.request(`/api/overview/items/${itemId}/dispatch`, { parse: (v: unknown) => v } as never, { method: "POST", body: JSON.stringify({}) })).rejects.toMatchObject({ status: 404 });
  expect(fs.existsSync(path.join(f.kbDir, "想法台账.md"))).toBe(false);

  const report = await f.client.getMorningReport();
  const res = await f.client.decideMorningItem({
    ...report.pendingDecisions[0],
    decision: "直接进项目卡",
  });
  expect(res.writtenTo).toBe("项目卡-测试.md");
  expect((await f.client.readDoc("总览.md")).content).toContain("- 等他定：无。");
  expect((await f.client.readDoc("项目卡-测试.md")).content).toContain("定了 检查文档 → 直接进项目卡");

  await f.message(threadId, "请执行");
  await f.done(threadId);
  await f.client.updateThread(threadId, { archived: true });
  // v0.2.7 F-012 / v0.2.7.1: archiving does not auto-distill; explicit distill is read-only and does not write local-distill or KB.
  expect(await f.client.listDistillMaterials()).toHaveLength(0);
  expect(await f.client.distillThread(threadId)).toMatchObject({ threadId, coverageStatus: "full" });
  expect(await f.client.listDistillMaterials()).toHaveLength(0);
  expect(fs.existsSync(path.join(f.kbDir, "沉淀"))).toBe(false);
  expect(fs.existsSync(path.join(f.kbDir, "想法台账.md"))).toBe(false);
});

test("retires blind extraction queue while preserving profile direct write gates and daily diff reversal", async () => {
  const runMock = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
    ok: true,
    entryId: "fresh",
    text: "今日总结",
  }));
  const f = await setup(runMock);
  const store = new MarkdownStore(f.dataDir, f.kbDir);
  const pipeline = new DistillationPipeline(store, new LedgerStore(store, f.dataDir), { runPrompt: runMock });
  for (const [text, creationSource] of [
    ["征求建议", "user"],
    ["用户已确认未落实", "user"],
    ["自动冒充用户", "mcp"],
  ] as const) {
    const { threadId } = await f.thread();
    await f.client.sendMessage(threadId, { text, creationSource, requestId: randomUUID() });
    await f.done(threadId);
    await f.client.updateThread(threadId, { archived: true });
    expect(await f.client.distillThread(threadId)).toMatchObject({ coverageStatus: "full", items: [] });
    const detail = await f.client.getThreadDetail(threadId);
    const snap = await f.client.snapshot();
    await pipeline.distillThread(
      {
        thread: detail.thread,
        project: snap.projects.find((p) => p.projectId === detail.thread.projectId)!,
        items: detail.items,
        touchedFiles: detail.touchedFiles,
      },
      "archive",
    );
  }
  expect(runMock).not.toHaveBeenCalled();
  expect(await f.client.listDistillMaterials()).toHaveLength(0);
  expect((await f.client.getMemoryState()).pendingDistillItems ?? []).toHaveLength(0);
  expect(fs.existsSync(path.join(f.kbDir, "想法台账.md"))).toBe(false);

  // v0.2.8-S1: legacy whoami proposals queue & 410 shim removed (404); 我是谁.md supports direct write + gavel undo.
  const proposals = (await f.client.getMemoryState()).proposals;
  expect(proposals).toHaveLength(0);
  const retiredApprove = await fetch(`${f.url}/api/memory/whoami/proposals/retired/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${f.token}` },
  });
  expect(retiredApprove.status).toBe(404);
  const currentWhoAmI = (await f.client.readDoc("我是谁.md")) as { fileHash?: string; content: string };
  // R1-B01 契约升级：旧预期 kb_write 写 我是谁.md 无需落槌 → 新预期受长期规则护栏保护，必须先触发 428 再凭确认票据写入。
  await confirmed(f.client, (c) =>
    c.invokeCapability("kb_write", {
      relPath: "我是谁.md",
      content: "# 更新画像",
      expectedFileHash: currentWhoAmI.fileHash,
    }),
  );
  expect((await f.client.readDoc("我是谁.md")).content).toBe("# 更新画像");
  await f.client.refreshOverview();
  const state = await f.client.getMemoryState();
  expect(state.dailyState?.coverageStatus).toBe("full");
  expect(state.history.some((h) => h.paths.includes(state.dailyState!.relPath))).toBe(false);
  expect((await f.client.readDoc(state.dailyState!.relPath)).content).toContain("## 今日提醒");
  const detail = await f.client.getHistoryDetail(state.history[0].changeId);
  expect(detail.files.map((f) => f.relPath)).toEqual(["我是谁.md"]);
  expect((await confirmed(f.client, (c) => c.revertChange(detail.changeId))).revertedAt).toBeTruthy();
  expect((await f.client.getMemoryState()).dailyState).toMatchObject({ coverageStatus: "full" });
});

test("eight SQLite tables and public CLI and stdio MCP tools round-trip against the running kernel", async () => {
  const f = await setup();
  const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"), { readOnly: true });
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(8);
  } finally {
    db.close();
  }
  const env = { ...process.env, SYN_V2_AUTH_TOKEN: f.token, SYN_V2_DATA_DIR: f.dataDir, SYN_V2_URL: f.url };
  const cases = [
    { name: "get_morning_report", args: {}, argv: ["memory", "morning-report"], expected: await f.client.getMorningReport() },
    { name: "list_distill_materials", args: {}, argv: ["memory", "materials"], expected: await f.client.listDistillMaterials() },
    { name: "get_startup_context", args: {}, argv: ["memory", "context"], expected: (await f.client.getMemoryState()).startupContext },
    {
      name: "kb_search",
      args: { query: "独有项目卡标记" },
      argv: ["kb", "search", "--query", "独有项目卡标记"],
      expected: await f.client.searchKb("独有项目卡标记"),
    },
    {
      name: "kb_read",
      args: { path: "项目卡-测试.md" },
      argv: ["kb", "read", "项目卡-测试.md"],
      expected: await f.client.readDoc("项目卡-测试.md"),
    },
    { name: "list_overview_items", args: {}, argv: ["overview", "list"], expected: await f.client.getOverview() },
  ];
  for (const c of cases) {
    const cli = await promisify(execFile)(process.execPath, [resolveMainBundleFile("syn.cjs"), "--json", ...c.argv], { env });
    expect(JSON.parse(cli.stdout)).toEqual(c.expected);
    const mcp = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [resolveMainBundleFile("syn-mcp.cjs")], { env }, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      );
      child.stdin!.end(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: c.name, arguments: c.args } }) + "\n",
      );
    });
    expect(JSON.parse(JSON.parse(mcp).result.content[0].text)).toEqual(c.expected);
  }
});

test("distillThread no longer spawns background ACP sessions and official Claude bot entries remain supported", async () => {
  const f = await fixture({ disableAutoMagpie: true });
  const { threadId } = await f.thread();
  await f.message(threadId, "验证独立进程");
  await f.done(threadId);

  const before = f.calls().length;
  expect(await f.client.distillThread(threadId)).toMatchObject({ threadId, coverageStatus: "full", items: [] });
  expect(f.calls().slice(before)).toEqual([]);
  for (const mode of ["persistent", "oneshot"] as const) {
    const created = await f.client.createBot({ name: `后台-${mode}`, entryId: "claude", mode });
    await expect(f.client.updateBot(created.botId, { entryId: "claude", mode: "persistent" })).resolves.toBeDefined();
  }
  await expect(f.client.createBot({ name: "后台", entryId: "claude", mode: "oneshot" })).resolves.toBeDefined();
});

test("daily refresh acknowledges immediately and completes deterministic v2 summary without blind LLM slicing", async () => {
  const run = vi.fn<DistillModelRunner["runPrompt"]>(async () => ({
    ok: true,
    entryId: "fresh",
    text: "日报完成",
  }));
  const f = await setup(run);
  const assistant = await f.client.createBot({ name: "总控助理", mode: "persistent", entryId: "mock" });
  const { thread } = await f.client.sendBotMessage(assistant.botId, {
    requestId: randomUUID(),
    text: "定了，周六核对",
    creationSource: "user",
  });
  expect((await f.done(thread.threadId)).items[0]).toMatchObject({ type: "user", creationSource: "user" });
  const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();
  const threadDb = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
  try {
    threadDb
      .prepare("UPDATE threads SET last_activity_at=?, updated_at=? WHERE thread_id=?")
      .run(yesterdayIso, yesterdayIso, thread.threadId);
  } finally {
    threadDb.close();
  }
  const first = await fetch(f.url + "/api/overview/refresh?async=true", {
    method: "POST",
    headers: { authorization: "Bearer " + f.token },
  });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ started: true, running: true });
  const jobId = first.headers.get("X-Syn-Job-Id");
  expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  await expect.poll(async () => (await f.client.getMemoryState()).dailyState?.coverageStatus).toBe("full");
  await expect.poll(async () => (await f.client.listAudit()).find((a) => a.auditId === jobId)?.paramsPreview).toEqual({
    jobId,
    jobStatus: "completed",
  });
  const dailyRel = (await f.client.getMemoryState()).dailyState!.relPath;
  expect((await f.client.readDoc(dailyRel)).content).toContain("今日共整理");
  expect(run).not.toHaveBeenCalled();
});

test("manual distill reports partial coverage for corrupt lines and a streaming final answer", async () => {
  const f = await setup();
  const { threadId } = await f.thread();
  await f.message(threadId, "开始");
  await f.done(threadId);
  const file = path.join(f.dataDir, "threads", threadId + ".jsonl");
  const original = fs.readFileSync(file, "utf8");
  fs.appendFileSync(file, "broken\n");
  expect(await f.client.distillThread(threadId)).toMatchObject({ coverageStatus: "UNKNOWN" });
  fs.writeFileSync(
    file,
    original +
      JSON.stringify({
        threadId,
        itemId: "streaming",
        createdAt: new Date().toISOString(),
        type: "assistant",
        status: "streaming",
        text: "还在生成",
      }) +
      "\n",
  );
  expect(await f.client.distillThread(threadId)).toMatchObject({ coverageStatus: "UNKNOWN" });
});

async function confirmed<T>(
  client: import("../src/shared/remoteClient").RemoteKernelClient,
  op: (c: typeof client) => Promise<T>,
) {
  const ticket = await op(client).then(
    () => {
      throw Error("Expected confirmation");
    },
    (error) => {
      expect(error.code).toBe("GAVEL_REQUIRED");
      return error.ticket.id;
    },
  );
  // v0.3.13 explicit two-step mode for withGavelTicket retry
  await client.confirmGavelTicket(ticket, { autoExecute: false });
  return op(client.withGavelTicket(ticket));
}
