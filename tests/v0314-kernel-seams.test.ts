import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { fixture, type Fixture } from "./kernelFixture";
import { invoke } from "../src/cli/workbench";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { runDoctorChecks } from "../src/kernel/doctor";
import { buildSanitizedPureLaborWorkflowPrefix } from "../src/kernel/memory/workflows";
import { purgeExpiredLocalArtifacts, purgeExpiredLocalArtifactsAsync } from "../src/kernel/maintenanceCleanup";
import { emptyFleetJobStore } from "../src/kernel/upgrade/fleetJobStore";
import { DEFAULT_PURE_LABOR_MODEL_ORDER } from "../src/shared/contracts/apiKeyProviders";
import { FILE_CHUNK_BYTES, ResolveFilesResponse } from "../src/shared/fileLinkProtocol";
import { buildTraceHeaders } from "../src/shared/contracts/trace";
import type { WorkflowItem } from "../src/shared/protocol";
import { startGateway } from "../src/account-gateway/server";
import { buildLennyTurnGatewayReceipt, readGatewayTurnReceipts, resolveTurnRouteAttribution } from "../src/kernel/agent/routeAttribution";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { ledgerRowsToExtraUsageRecords } from "../src/kernel/usage/readLocalUsage";
import { mergeUsageSources } from "../src/kernel/usage/mergeSources";
import type { UsageRecord } from "../src/kernel/usage/parsers";

// Only the ACP/upstream process boundary is synthetic. All domain routing, storage,
// authorization, HTTP serialization and ledger projections below are production code.
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const day = 86_400_000;
afterEach(() => vi.unstubAllEnvs());
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v0314-seams-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(file: string, bytes: string | Buffer) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file; }
async function kernel(options: Parameters<typeof fixture>[0] = {}) {
  const token = randomUUID();
  const f = await fixture({ ...options, authToken: token });
  const request = (route: string, body?: unknown) => fetch(f.url + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const resolve = (body: Record<string, unknown>) => f.client.request("/api/fs/files/resolve", ResolveFilesResponse, { method: "POST", body: JSON.stringify(body) });
  return { f, token, request, resolve };
}
// Node's HTTP client deliberately retains gzip wire bytes, unlike fetch.
async function wire(url: string, headers: http.OutgoingHttpHeaders = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
    http.get(url, { headers }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.from(chunk)));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, bytes: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

describe("v0.3.14 A1 · node file locator / real HTTP and disk", () => {
  it("resolves another project and an active git worktree, then previews and reads the exact owning bytes", async () => {
    const { f, resolve, request } = await kernel();
    const current = await f.project();
    const cwd = path.join(f.root, "other-project");
    put(path.join(cwd, "report.txt"), "主分支：你好\n");
    execFileSync("git", ["init", "-b", "main", cwd]);
    execFileSync("git", ["-C", cwd, "add", "report.txt"]);
    execFileSync("git", ["-C", cwd, "-c", "user.name=Seam Test", "-c", "user.email=seams@example.invalid", "commit", "-m", "fixture"]);
    const other = await f.client.createProject({ name: "另一项目", cwd });
    const owner = await f.client.createThread({ projectId: other.projectId, entryId: "mock", useWorktree: true });
    const wt = await f.client.getThreadWorktree(owner.threadId);
    expect(wt.status).toBe("active");
    const worktreeFile = put(path.join(wt.path, "report.txt"), "工作副本：独有内容\n");
    const context = await f.client.createThread({ projectId: current.projectId, entryId: "mock" });
    const candidates = [path.join(cwd, "report.txt"), worktreeFile];
    const result = await resolve({ candidates, threadId: context.threadId });
    for (const [i, item] of result.results.entries()) {
      expect(item.status).toBe("resolved");
      expect(item.matches).toHaveLength(1);
      const match = item.matches[0]!;
      expect(match).toMatchObject({ scope: i ? "worktree" : "project", targetProjectId: other.projectId, ...(i ? { targetThreadId: owner.threadId } : {}) });
      // /api/fs preview/raw exposes user_root for project paths too; project scope
      // metadata still records their precise owner for subsequent UI navigation.
      const query = new URLSearchParams({ scope: "user_root", path: match.nodePath! });
      const preview = await request("/api/fs/files/preview?" + query);
      expect(preview.status).toBe(200);
      expect((await preview.json()).contentText).toBe(fs.readFileSync(candidates[i]!, "utf8"));
      const raw = await request("/api/fs/files/raw?" + query);
      expect(raw.status).toBe(200);
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(fs.readFileSync(candidates[i]!));
    }
  });

  it.each(["png", "txt", "pdf"])("resolves non-Markdown knowledge-base .%s files through all three HTTP endpoints", async ext => {
    const kb = temp();
    const bytes = ext === "txt" ? Buffer.from("知识库原始文本\n") : Buffer.from([0x89, 0x50, 0, 255, 0x25, 0x50, 0x44, 0x46]);
    const file = put(path.join(kb, "材料." + ext), bytes);
    const { resolve, request } = await kernel({ kbDir: kb });
    const [result] = (await resolve({ candidates: [file] })).results;
    expect(result).toMatchObject({ status: "resolved", matches: [{ scope: "kb", nodePath: file }] });
    const query = new URLSearchParams({ scope: "kb", path: file });
    const preview = await request("/api/fs/files/preview?" + query);
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body).toMatchObject({ sizeBytes: bytes.length, absPath: file });
    if (ext === "txt") expect(Buffer.from(body.contentText)).toEqual(bytes);
    const raw = await request("/api/fs/files/raw?" + query);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
  });

  it("allows an unregistered file in the node's read-only user root", async () => {
    const file = put(path.join(temp(), "user-document.txt"), "用户允许只读目录的原文");
    const { resolve, request } = await kernel();
    expect((await resolve({ candidates: [file] })).results[0]).toMatchObject({ status: "resolved", matches: [{ scope: "user_root", nodePath: file }] });
    const query = new URLSearchParams({ scope: "user_root", path: file });
    const preview = await request("/api/fs/files/preview?" + query);
    expect(preview.status).toBe(200);
    expect((await preview.json()).contentText).toBe(fs.readFileSync(file, "utf8"));
    const raw = await request("/api/fs/files/raw?" + query);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(fs.readFileSync(file));
  });

  it("makes every credential/dataDir/symlink denial terminal, even with a paired live node", async () => {
    const a = await kernel(), b = await kernel();
    await a.f.client.saveNodes([{ nodeId: "peer", label: "Peer", baseUrl: b.f.url, token: b.token, isLocal: false }]);
    const project = await a.f.project();
    const secret = Buffer.from("synthetic-sensitive-sentinel");
    const userDir = temp();
    const paths = [
      put(path.join(os.homedir(), ".ssh", "v0314-id"), secret),
      put(path.join(os.homedir(), ".gnupg", "v0314-key"), secret),
      ...[".env", ".env.local", "tls.pem", "tls.key"].map(name => put(path.join(userDir, name), secret)),
      put(path.join(a.f.dataDir, "secrets", "private.txt"), secret),
      path.join(a.f.dataDir, "kernel.sqlite"),
    ];
    const outside = put(path.join(temp(), "escape.txt"), secret);
    const link = path.join(a.f.root, "linked.txt");
    fs.symlinkSync(outside, link);
    paths.push(link);
    // A normal same-named peer file must never rescue a sensitive local result.
    await b.f.project();
    const peerMachineId = (await b.f.client.health()).machine.machineId;
    put(path.join(b.f.root, "linked.txt"), "public decoy");
    for (const file of paths) {
      const result = (await a.resolve({ candidates: [file], allowCrossNode: true, sourceMachineId: peerMachineId })).results[0];
      expect(result, file).toMatchObject({ status: "outside", errorCode: "FILE_SENSITIVE_PATH", matches: [] });
      for (const action of ["preview", "raw"]) {
        const route = "/api/fs/files/" + action + "?" + new URLSearchParams({ scope: "user_root", path: file });
        const response = await a.request(route);
        expect(response.status, file + " " + action).toBe(403);
        expect(await response.json()).toMatchObject({ code: "FILE_SENSITIVE_PATH" });
      }
    }
    const response = await a.request(`/api/projects/${project.projectId}/files/raw?path=.ssh/id_rsa`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "FILE_SENSITIVE_PATH" });
  });

  it.each(["sourceMachineId", "foreign-os"])("routes to a second real kernel by %s and reports offline in Chinese", async routing => {
    const a = await kernel(), b = await kernel();
    // A registered peer's root is deliberately not registered with the caller.
    await a.f.restart(() => put(path.join(a.f.dataDir, "machine.json"), JSON.stringify({ machineId: "caller-mac", displayName: "Caller", hostname: "caller", osKind: "mac" })));
    const project = await b.f.project();
    const file = put(path.join(b.f.root, "peer-only-" + randomUUID() + ".txt"), "来自另一台内核");
    // 旧预期：隔离 HOME 仍以 /home 开头 → 新预期：真实 /home 仓库路径触发 foreign-os。
    // Keep this peer-only project outside the caller's isolated /tmp user_root.
    const foreignDir = fs.mkdtempSync(path.join(import.meta.dirname, ".v0314-peer-"));
    onTestFinished(() => fs.rmSync(foreignDir, { recursive: true, force: true }));
    const foreign = path.join(foreignDir, "os-file.txt");
    expect(foreign).toMatch(/^\/home\//);
    put(foreign, "另一操作系统原文");
    const foreignProject = await b.f.client.createProject({ name: "peer-os", cwd: foreignDir });
    expect(["linux", "wsl"]).toContain((await b.f.client.health()).machine.osKind);
    expect((await a.resolve({ candidates: [foreign], allowCrossNode: false })).results[0]!.matches).toEqual([]);
    // Relative names select the peer explicitly; /home selects its Linux OS.
    // 旧预期：sourceMachineId 传节点别名 "peer-linux"（ID 撞车假绿）
    // 新预期：sourceMachineId 传真实对端 UUID machineId（与 nodeId "peer-linux" 不同）
    const peerHealth = await b.f.client.health();
    const peerMachineId = peerHealth.machine.machineId;
    const candidate = routing === "sourceMachineId" ? path.basename(file) : foreign;
    await a.f.client.saveNodes([{ nodeId: "peer-linux", label: "Linux", baseUrl: b.f.url, token: b.token, isLocal: false }]);
    await a.f.client.listNodes();
    const input = { candidates: [candidate], allowCrossNode: true, ...(routing === "sourceMachineId" ? { sourceMachineId: peerMachineId } : {}) };
    const result = (await a.resolve(input)).results[0]!;
    expect(result.status).toBe("resolved");
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ targetNodeId: "peer-linux", targetProjectId: routing === "sourceMachineId" ? project.projectId : foreignProject.projectId });
    const target = result.matches[0]!;
    const raw = await b.request(`/api/projects/${target.targetProjectId}/files/raw?` + new URLSearchParams({ path: target.relPath }));
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(fs.readFileSync(routing === "sourceMachineId" ? file : foreign));
    await b.f.dispose();
    await a.f.client.listNodes();
    const offline = (await a.resolve(input)).results[0]!;
    expect(offline).toMatchObject({ errorKind: "node_offline", matches: [] });
    expect(offline.errorDetail).toMatch(/目标节点.*离线.*重新连接/);
  });

  it.each(["txt", "json", "png", "zip"])("negotiates wire gzip correctly for .%s raw and chunked reads, hashing original bytes", async ext => {
    const { f, token } = await kernel();
    const project = await f.project();
    const bytes = Buffer.from((ext === "json" ? '{"中文":"compressible"}\n' : "repeatable payload 你好\n").repeat(90_000));
    put(path.join(f.root, "payload." + ext), bytes);
    const preview = await f.client.getFilePreview(project.projectId, "payload." + ext);
    for (const chunked of [false, true]) {
      const query = new URLSearchParams({ path: "payload." + ext, ...(chunked ? { offset: String(FILE_CHUNK_BYTES), version: preview.fileVersion! } : {}) });
      const response = await wire(`${f.url}/api/projects/${project.projectId}/files/raw?${query}`, { authorization: "Bearer " + token, "accept-encoding": "gzip" });
      const original = chunked ? bytes.subarray(FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2) : bytes;
      expect(response.status).toBe(200);
      expect(response.headers["x-syn-sha256"]).toBe(sha(original));
      expect(response.headers["x-syn-transfer-cap"]).toBe("parallel-v1");
      expect(Number(response.headers["x-syn-raw-length"])).toBe(original.length);
      if (ext === "txt" || ext === "json") {
        expect(response.headers["content-encoding"]).toBe("gzip");
        expect(response.bytes.length).toBeLessThan(original.length);
        expect(gunzipSync(response.bytes).equals(original)).toBe(true);
      } else {
        expect(response.headers["content-encoding"]).toBeUndefined();
        expect(response.bytes.equals(original)).toBe(true);
      }
    }
  });
});

describe("v0.3.14 B · pure labor dispatch and sanitized workflows", () => {
  it("dispatches via the real capability catalog and HTTP, inheriting caller parent and the default labor route", async () => {
    const { f, token } = await kernel();
    // [旧预期：非 Git 临时目录即可派发纯苦力子代理 → 新预期：W1-C 纯苦力前置预检要求 Git 仓库根目录且有提交，为非敏感临时工作区初始化最小 Git 仓库 → 依据：W1-C 纯苦力三类预检]
    const gitEnv = { PATH: process.env.PATH, HOME: f.root, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
    execFileSync("git", ["init", "-b", "main", f.root], { env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["-C", f.root, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "--allow-empty", "-m", "init"], { env: gitEnv, stdio: "ignore" });
    const parent = await f.thread();
    vi.stubEnv("SYN_V2_AUTH_TOKEN", token);
    vi.stubEnv("SYN_V2_THREAD_ID", parent.threadId);
    vi.stubEnv("SYN_V2_PROJECT_ID", parent.projectId);
    const task = "独立测试任务：只读取项目，输出检查结果；不得更改文件。";
    const result = await invoke("spawn_subagent", { task }, "mcp", { dataDir: f.dataDir, url: f.url });
    const receipt = z.object({ threadId: z.string().min(1), runId: z.string().min(1), parentThreadId: z.string(), entryId: z.string(), modelId: z.string(), pureLabor: z.boolean() }).parse(result);
    expect(receipt).toMatchObject({ parentThreadId: parent.threadId, entryId: "lenny", modelId: "lenny/apikey/pure-labor/auto", pureLabor: true });
    const detail = await f.client.getThreadDetail(receipt.threadId);
    expect(detail.thread).toMatchObject({ parentThreadId: parent.threadId, projectId: parent.projectId });
    expect(detail.items.some(item => item.type === "user" && item.text === task)).toBe(true);
  });

  it.each([false, true])("blocks a sensitive %s parent/project before any child or task is persisted", async viaParent => {
    const { f } = await kernel();
    const sensitiveCwd = path.join(f.root, "production-erp");
    fs.mkdirSync(sensitiveCwd, { recursive: true });
    const sensitive = await f.client.createProject({ name: "payroll ERP", cwd: sensitiveCwd });
    const parent = await f.client.createThread({ projectId: sensitive.projectId, entryId: "mock" });
    const publicProject = await f.project();
    const before = (await f.client.snapshot()).threads.map(t => t.threadId).sort();
    await expect(f.client.invokeCapability("spawn_subagent", { task: "禁止外送的薪资任务", projectId: viaParent ? publicProject.projectId : sensitive.projectId, ...(viaParent ? { parentThreadId: parent.threadId } : {}) })).rejects.toThrow(/敏感|禁用|苦力|sensitive/i);
    expect((await f.client.snapshot()).threads.map(t => t.threadId).sort()).toEqual(before);
  });

  const workflow = (id: string, body: string): WorkflowItem => ({ id, title: id, source: "generic", summary: "通用验收步骤", body, scope: "global" });
  it("passes a clean explicitly selected workflow through the sanitizer intact", () => {
    const prefix = buildSanitizedPureLaborWorkflowPrefix([workflow("通用测试", "运行项目测试，逐条核对结果并汇报。")]);
    expect(prefix).toContain("## 通用测试\n运行项目测试，逐条核对结果并汇报。");
    expect(prefix).toContain("[用户消息]");
  });
  it.each(["读取 ~/.ssh/id_ed25519", "token: sk-abcdefghijklmnopqrstuvwxyz1234567890"])("drops an entire unsafe workflow (%s) while retaining its clean sibling", unsafe => {
    const prefix = buildSanitizedPureLaborWorkflowPrefix([workflow("unsafe-workflow", unsafe), workflow("clean-workflow", "先阅读测试结果，再列出发现。")]);
    expect(prefix).toContain("clean-workflow");
    expect(prefix).not.toContain("unsafe-workflow");
    expect(prefix).not.toContain(unsafe);
    expect(buildSanitizedPureLaborWorkflowPrefix([workflow("unsafe-only", unsafe)])).toBe("");
  });
  it("uses the single shared Sol-first default without Sol 6.2", () => {
    expect(DEFAULT_PURE_LABOR_MODEL_ORDER[0]).toEqual({ modelId: "gpt-6.1-sol", effort: "xhigh" });
    const ids = DEFAULT_PURE_LABOR_MODEL_ORDER.map(m => m.modelId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("gpt-6.2-sol");
  });
  it("includes a real Docker readiness check in runDoctorChecks", async () => {
    const { f } = await kernel();
    const report = await runDoctorChecks({ dataDir: f.dataDir, home: f.root, kernelUrl: f.url, gatewayUrl: "http://127.0.0.1:1", mcpUrl: "http://127.0.0.1:1", entries: [], nodes: [], readOnly: true, force: true });
    const checks = report.checks.filter(check => check.id === "pure_labor_sandbox");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ label: expect.stringMatching(/Docker|沙箱/), status: expect.stringMatching(/^(ok|warn)$/) });
  });
});

async function busyBot(text = "segments") {
  const k = await kernel();
  const bot = await k.f.client.createBot({ name: "真接缝助手", entryId: "mock", mode: "persistent", recipeContent: "按用户任务执行" });
  const first = await k.f.client.sendBotMessage(bot.botId, { requestId: randomUUID(), text });
  await expect.poll(async () => (await k.f.client.getThreadDetail(first.thread.threadId)).thread.status).toBe(text === "permission" ? "waiting_approval" : "running");
  return { ...k, bot, first };
}
describe("v0.3.14 C · the bot messages HTTP entry", () => {
  it("starts an idle bot once and replays the same request id without another turn", async () => {
    const { f, request } = await kernel();
    const bot = await f.client.createBot({ name: "首发", entryId: "mock", mode: "persistent", recipeContent: "回答用户" });
    const body = { requestId: randomUUID(), text: "plain" };
    const response = await request(`/api/bots/${bot.botId}/messages`, body);
    expect(response.status).toBe(200);
    const first = await response.json();
    expect(first).toMatchObject({ queued: false, steered: false, runId: expect.any(String), activeThreadId: first.thread.threadId });
    await f.done(first.thread.threadId);
    const replay = await request(`/api/bots/${bot.botId}/messages`, body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ runId: first.runId, deduplicated: true });
    expect((await f.client.getThreadDetail(first.thread.threadId)).items.filter(i => i.type === "user" && i.text === body.text)).toHaveLength(1);
  });
  it.each([undefined, "queue"] as const)("queues a busy bot with delivery=%s and eventually persists the queued task", async delivery => {
    const { f, request, bot, first } = await busyBot();
    const text = "队列任务-" + (delivery ?? "default");
    const response = await request(`/api/bots/${bot.botId}/messages`, { requestId: randomUUID(), text, ...(delivery ? { delivery } : {}) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ queued: true, steered: false, activeThreadId: first.thread.threadId });
    put(path.join(f.root, "finish"), "");
    await expect.poll(async () => (await f.client.getThreadDetail(first.thread.threadId)).items.some(i => i.type === "user" && i.text === text)).toBe(true);
    await f.done(first.thread.threadId);
  });
  it("steers a busy bot on the existing active thread", async () => {
    const { f, request, bot, first } = await busyBot();
    const response = await request(`/api/bots/${bot.botId}/messages`, { requestId: randomUUID(), text: "立即调整任务", delivery: "steer" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ queued: false, steered: true, activeThreadId: first.thread.threadId, thread: { threadId: first.thread.threadId } });
    put(path.join(f.root, "finish"), "");
    await f.done(first.thread.threadId);
    expect((await f.client.getThreadDetail(first.thread.threadId)).items.some(i => i.type === "user" && i.text === "立即调整任务")).toBe(true);
  });
  it.each([{ delivery: "steer" }, { requireFreshSession: true }])("rejects a waiting-approval request %j without a fake idempotency row or bot error", async extra => {
    const { f, request, bot, first } = await busyBot("permission");
    const requestId = randomUUID();
    const response = await request(`/api/bots/${bot.botId}/messages`, { requestId, text: "待审批时不可接受", ...extra });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/审批/);
    expect((await f.client.listBots()).find(b => b.botId === bot.botId)?.status).toBe("running");
    expect((await f.client.getThreadDetail(first.thread.threadId)).thread.status).toBe("waiting_approval");
    const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"), { readOnly: true });
    try { expect(db.prepare("SELECT * FROM idempotency_requests WHERE request_id = ?").all(requestId)).toEqual([]); } finally { db.close(); }
    expect((await f.client.getThreadDetail(first.thread.threadId)).items.some(i => i.type === "user" && i.text === "待审批时不可接受")).toBe(false);
  });
  it("rejects EXTERNAL_FORBIDDEN_CREATED_BY at the HTTP boundary before creating a thread", async () => {
    const { f, request } = await kernel();
    const bot = await f.client.createBot({ name: "保留来源", entryId: "mock", mode: "persistent", recipeContent: "回答" });
    const before = (await f.client.snapshot()).threads.length;
    const response = await request(`/api/bots/${bot.botId}/messages`, { requestId: randomUUID(), text: "伪造系统关闭", createdBy: "harness_closeout_auto" });
    expect(response.status).toBe(400);
    expect((await f.client.snapshot()).threads).toHaveLength(before);
    expect((await f.client.listBots()).find(b => b.botId === bot.botId)?.status).toBe("idle");
  });
});

function cleanupDisk() {
  const dir = temp(), nowMs = Date.now(), old = new Date(nowMs - 31 * day);
  const files = {
    log: "logs/expired.log", fresh: "logs/recent.log", cache: "runtime/cache/old.tmp",
    orphan: "modules/conversations/worktrees/project/orphan",
    noGitOrphan: "modules/conversations/worktrees/project/no-git-orphan",
    active: "modules/conversations/worktrees/project/active",
    staging: "upgrade/staging/old-version", staged: "upgrade/staged/old-version", job: "upgrade/jobs/old-job.json",
    backup: "upgrade/staging/backup-old-version", labor: "runtime/labor/important.txt",
  };
  for (const [key, rel] of Object.entries(files)) {
    if (key === "orphan") continue;
    if (["noGitOrphan", "active", "staging", "staged", "backup"].includes(key)) put(path.join(dir, rel, "payload.txt"), key);
    else put(path.join(dir, rel), key === "job" ? JSON.stringify({ targetVersion: "0.1.0", status: "completed" }) : key);
  }
  // Create a real registered clean git worktree for `orphan` so async Git safety verification can confirm it is clean.
  const mainRepo = path.join(dir, "fixture-main-repo");
  put(path.join(mainRepo, "README.md"), "fixture\n");
  execFileSync("git", ["init", "-b", "main", mainRepo]);
  execFileSync("git", ["-C", mainRepo, "config", "user.name", "Seam Test"]);
  execFileSync("git", ["-C", mainRepo, "config", "user.email", "seams@example.invalid"]);
  execFileSync("git", ["-C", mainRepo, "add", "README.md"]);
  execFileSync("git", ["-C", mainRepo, "commit", "-m", "init"]);
  const orphanWtPath = path.join(dir, files.orphan);
  fs.mkdirSync(path.dirname(orphanWtPath), { recursive: true });
  execFileSync("git", ["-C", mainRepo, "worktree", "add", "-b", "syn/wt-orphan", orphanWtPath, "main"]);

  const ageTree = (root: string) => {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) ageTree(full);
      fs.utimesSync(full, old, old);
    }
    fs.utimesSync(root, old, old);
  };
  ageTree(dir);
  fs.utimesSync(path.join(dir, files.fresh), new Date(nowMs - 29 * day), new Date(nowMs - 29 * day));
  put(path.join(dir, "upgrade/fleet-job.json"), JSON.stringify(emptyFleetJobStore()));
  put(path.join(dir, "upgrade/state.json"), JSON.stringify({ activeVersion: "0.3.14", previousVersion: "0.3.13", status: "idle" }));
  const meta = new ConversationMeta(dir);
  meta.setWorktree("active", { path: path.join(dir, files.active), branch: "active", baseBranch: "main", baseCommit: "abcdef", status: "active", createdAt: old.toISOString() });
  const db = { sql: { prepare: () => ({ all: () => [{ thread_id: "active" }] }) } };
  return { dir, files, nowMs, meta, db, activeThreadIds: new Set(["active"]) };
}
describe("v0.3.14 D · M5 real 30-day cleanup", () => {
  it("dry-runs, then removes only expired logs/cache/clean-git-orphans/staging/jobs while protecting active, no-.git orphans, and backups", async () => {
    // 旧预期：sync purgeExpiredLocalArtifacts 盲删无 .git 的普通目录 orphan
    // 新预期：缺 .git 判脏必须 fail-closed 保留；真实干净 git worktree 经 purgeExpiredLocalArtifactsAsync 校验后才可 dry-run + 实删
    // 依据：Wave 1 A-P0-7
    const { dir, files, ...options } = cleanupDisk();
    const expected = [files.log, files.cache, files.orphan, files.staging, files.staged, files.job];
    const dry = await purgeExpiredLocalArtifactsAsync({ dataDir: dir, ...options, dryRun: true });
    expect(dry?.deleted).toEqual(expect.arrayContaining(expected));
    expect(dry?.deleted).not.toContain(files.noGitOrphan);
    for (const rel of Object.values(files)) expect(fs.existsSync(path.join(dir, rel)), rel).toBe(true);
    const result = await purgeExpiredLocalArtifactsAsync({ dataDir: dir, ...options });
    expect(result?.counts).toMatchObject({ logs: 1, orphanWorktrees: 1, upgradeStaging: 3 });
    for (const rel of expected) expect(fs.existsSync(path.join(dir, rel)), rel).toBe(false);
    for (const rel of [files.active, files.noGitOrphan, files.backup, files.fresh, files.labor]) expect(fs.existsSync(path.join(dir, rel)), rel).toBe(true);
  });
  it("fails closed without readable conversation metadata, missing db, missing preferences.json, or db-known idle threads", () => {
    const { dir, files, nowMs, meta, db } = cleanupDisk();
    // 旧预期：不传 db 时 fail-OPEN 删除 orphan；新预期：缺 db 必须 fail-closed 跳过 orphan-worktrees
    const missingDb = purgeExpiredLocalArtifacts({ dataDir: dir, nowMs, meta, activeThreadIds: new Set(["active"]) });
    expect(missingDb.skipped).toEqual(expect.arrayContaining([{ category: "orphan-worktrees", reason: expect.stringMatching(/fail-closed/) }]));
    expect(fs.existsSync(path.join(dir, files.orphan))).toBe(true);
    const missing = purgeExpiredLocalArtifacts({ dataDir: dir, nowMs, meta, db });
    expect(missing.skipped).toEqual(expect.arrayContaining([{ category: "orphan-worktrees", reason: expect.stringMatching(/fail-closed/) }]));
    expect(fs.existsSync(path.join(dir, files.orphan))).toBe(true);
    // B-1: missing preferences.json must fail-closed instead of treating empty threads as orphan deletion permission.
    fs.rmSync(path.join(dir, "modules/conversations/preferences.json"), { force: true });
    const absent = purgeExpiredLocalArtifacts({ dataDir: dir, nowMs, meta: new ConversationMeta(dir), db, activeThreadIds: new Set() });
    expect(absent.skipped).toEqual(expect.arrayContaining([{ category: "orphan-worktrees", reason: expect.stringMatching(/fail-closed/) }]));
    expect(fs.existsSync(path.join(dir, files.active))).toBe(true);
    expect(fs.existsSync(path.join(dir, files.orphan))).toBe(true);
    put(path.join(dir, "modules/conversations/preferences.json"), "{corrupt");
    const corrupt = purgeExpiredLocalArtifacts({ dataDir: dir, nowMs, meta: new ConversationMeta(dir), db, activeThreadIds: new Set() });
    expect(corrupt.skipped).toEqual(expect.arrayContaining([{ category: "orphan-worktrees", reason: expect.stringMatching(/fail-closed/) }]));
    // B-1 R2: merged worktree with cleanupStatus pending/failed AND db-known idle thread must never be deleted.
    const { dir: d2, nowMs: n2, meta: m2 } = cleanupDisk();
    const pendingWt = path.join(d2, "modules/conversations/worktrees/project/merged-pending");
    const failedWt = path.join(d2, "modules/conversations/worktrees/project/merged-failed");
    const idleDbWt = path.join(d2, "modules/conversations/worktrees/project/db-idle");
    for (const p of [pendingWt, failedWt, idleDbWt]) {
      const f = put(path.join(p, "att.png"), "keep");
      const oldTime = new Date(n2 - 40 * day);
      fs.utimesSync(f, oldTime, oldTime); fs.utimesSync(p, oldTime, oldTime);
    }
    m2.setWorktree("merged-pending", { path: pendingWt, branch: "b1", baseBranch: "main", baseCommit: "abc", status: "merged", cleanupStatus: "pending", createdAt: new Date(n2 - 40 * day).toISOString() });
    m2.setWorktree("merged-failed", { path: failedWt, branch: "b2", baseBranch: "main", baseCommit: "abc", status: "merged", cleanupStatus: "failed", createdAt: new Date(n2 - 40 * day).toISOString() });
    const fakeDb = { sql: { prepare: () => ({ all: () => [{ thread_id: "db-idle" }] }) } };
    purgeExpiredLocalArtifacts({ dataDir: d2, nowMs: n2, meta: m2, db: fakeDb, activeThreadIds: new Set(["active"]) });
    expect(fs.existsSync(pendingWt)).toBe(true);
    expect(fs.existsSync(failedWt)).toBe(true);
    expect(fs.existsSync(idleDbWt)).toBe(true);
  });
  it("protects in-progress upgrades and refuses directory/file/data-root symlink escapes", () => {
    const { dir, files, ...options } = cleanupDisk();
    put(path.join(dir, "upgrade/state.json"), JSON.stringify({ activeVersion: "0.3.13", previousVersion: null, phase: "applying", inProgress: true }));
    const outside = temp(), sentinel = put(path.join(outside, "old.log"), "outside-sentinel");
    fs.utimesSync(sentinel, new Date(options.nowMs - 40 * day), new Date(options.nowMs - 40 * day));
    fs.symlinkSync(outside, path.join(dir, "logs/escape-dir"));
    fs.symlinkSync(sentinel, path.join(dir, "logs/escape.log"));
    const result = purgeExpiredLocalArtifacts({ dataDir: dir, ...options });
    expect(result.skipped).toEqual(expect.arrayContaining([{ category: "upgrade-staging", reason: expect.stringMatching(/升级尚未结束/) }]));
    for (const rel of [files.staging, files.staged, files.job, files.backup]) expect(fs.existsSync(path.join(dir, rel)), rel).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("outside-sentinel");
    expect(fs.lstatSync(path.join(dir, "logs/escape.log")).isSymbolicLink()).toBe(true);
    const rootLink = path.join(temp(), "linked-data");
    fs.symlinkSync(dir, rootLink);
    expect(purgeExpiredLocalArtifacts({ dataDir: rootLink }).counts.total).toBe(0);
  });
});

describe("v0.3.14 D · F10 shared receipts across gateway / route / turn / request / native merge", () => {
  it("replays real gateway traffic with request/call/upstream IDs, distinct accounts in one session, and retry attempts", async () => {
    const dir = temp(), stateDir = path.join(dir, "account-gateway");
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const id = body.messages[0].content as string;
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "upstream-" + id });
      res.end(JSON.stringify({ id: "completion-" + id, model: "seam-model", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
    upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
    onTestFinished(() => new Promise<void>((resolve, reject) => { upstream.close(error => error ? reject(error) : resolve()); upstream.closeAllConnections(); }));
    const gw = await startGateway({ dataDir: dir, stateDir, configHome: dir, lennyHome: dir, port: 0, mcpPort: 0, refreshMs: 0, onLog() {} });
    onTestFinished(() => gw.close());
    const base = `http://127.0.0.1:${gw.port}`;
    const sessionId = randomUUID();
    for (const providerId of ["seam-a", "seam-b"]) {
      const response = await fetch(base + "/api/api-key-providers", { method: "POST", headers: { "content-type": "application/json", "x-syn-desktop-ui": "1" }, body: JSON.stringify({ providerId, displayName: providerId, baseUrl: `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}/v1`, apiKey: "synthetic-seam-access-value", allowPaid: true, models: [{ id: "seam-model" }] }) });
      expect(response.status).toBe(201);
    }
    const threads: Array<{ threadId: string; projectId: string; entryId: string; acpSessionId: string }> = [];
    const native: UsageRecord[] = [];
    for (const [index, provider] of ["seam-a", "seam-b"].entries()) {
      const threadId = "receipt-thread-" + index, turnId = "receipt-turn-" + index, runId = "receipt-run-" + index, requestId = "receipt-request-" + index;
      threads.push({ threadId, projectId: "receipt-project-" + index, entryId: "lenny", acpSessionId: sessionId });
      const response = await wire(base + "/status"); expect(response.status).toBe(200);
      const call = await fetch(base + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", "X-Syn-Request-Id": requestId, ...buildTraceHeaders({ threadId, turnId, runId, sessionId }) }, body: JSON.stringify({ model: `lenny/apikey/${provider}/seam-model`, messages: [{ role: "user", content: String(index) }] }) });
      expect(call.status).toBe(200); await call.json();
      expect(call.headers.get("x-syn-request-id")).toBe(requestId);
      const callId = call.headers.get("x-syn-call-id"); expect(callId).toBeTruthy();
      const headers = Object.fromEntries(call.headers.entries());
      const inBand = buildLennyTurnGatewayReceipt(turnId, undefined, call.status, headers);
      expect(inBand).toMatchObject({ requestId, synCallId: callId, upstreamReceiptId: "completion-" + index });
      await expect.poll(() => readGatewayTurnReceipts(stateDir, turnId).length).toBe(1);
      const persisted = readGatewayTurnReceipts(stateDir, turnId);
      expect(persisted[0]).toMatchObject({ requestId, synCallId: callId, upstreamReceiptId: "completion-" + index });
      const host = { dir, getRoutePaths: () => ({ stateDir, config: dir }), meta: { getAccountOverride: () => undefined } } as unknown as Parameters<typeof resolveTurnRouteAttribution>[0];
      const route = resolveTurnRouteAttribution(host, threadId, { threadId, acpSessionId: sessionId } as Parameters<typeof resolveTurnRouteAttribution>[2], { id: "lenny", models: [] } as unknown as Parameters<typeof resolveTurnRouteAttribution>[3], { sid: sessionId, rpc: { getTurnGatewayReceipts: () => [inBand] } } as unknown as Parameters<typeof resolveTurnRouteAttribution>[4], { turnId } as Parameters<typeof resolveTurnRouteAttribution>[5], "seam-model", {});
      expect(route.receiptCallIds).toEqual([callId]);
      expect(route.receiptRequestIds).toEqual([requestId]);
      const row = recordTurn(dir, { id: runId, threadId, projectId: threads[index]!.projectId, entryId: "lenny", model: "seam-model", effort: null, status: "ok", durationMs: 25, retryCount: 0, turnId, callIds: route.receiptCallIds, requestIds: route.receiptRequestIds, upstreamReceiptId: inBand.upstreamReceiptId }, route.route, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, sessionId });
      expect(row.requestIds).toEqual([requestId]);
      native.push({ provider: `apikey:${provider}`, model: "seam-model", sessionId, cwd: dir, ts: Date.now(), uncachedInputTokens: 10, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 5, reasoningTokens: 0, reportedCostUsd: 0, reportedTotalTokens: 15, coverage: "complete", key: JSON.stringify(["unused", requestId]) });
    }
    const now = Date.now() + 1000, start = now - day;
    const requests = readRequestLedger(dir, now, 1, threads);
    expect(requests.corruptLines).toBe(0);
    expect(requests.rows).toHaveLength(2);
    for (const [index, thread] of threads.entries()) {
      const row = requests.rows.find(r => r.threadId === thread.threadId)!;
      expect(row).toMatchObject({ projectId: thread.projectId, requestId: "receipt-request-" + index, ownershipConflict: false, requestSource: "gateway" });
      expect(row.reconciliation).toBeUndefined();
    }
    // Simulate native Codex IDs using the actual upstream header receipts carried
    // in the persisted gateway rows, then use the public native merge projection.
    const ledger = ledgerRowsToExtraUsageRecords(requests.rows, threads);
    const nativeWithReceipts = native.map((r, index) => ({ ...r, provider: "codex" as const, key: JSON.stringify([sessionId, "upstream-" + index]) }));
    const merged = mergeUsageSources(nativeWithReceipts, ledger.map(r => ({ ...r, scanProvider: "codex" })), start, now);
    expect(merged.pending).toEqual([]);
    expect(merged.pendingRecords).toEqual([]);
    expect(merged.records).toHaveLength(2);

    // Replay a billed earlier attempt plus a final request with shared IDs.
    const usageFile = path.join(stateDir, "usage.jsonl");
    const usageRows = fs.readFileSync(usageFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const retry = usageRows.find(r => r.requestId === "receipt-request-0");
    expect(retry).toBeTruthy();
    retry.upstreamAttempt = 2;
    retry.upstreamAttempts = [{ t: retry.t, provider: retry.provider, account: retry.account, accountKey: retry.accountKey, upstreamModel: retry.upstreamModel, status: 503, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, upstreamReceiptId: "upstream-retry-attempt" }];
    fs.writeFileSync(usageFile, usageRows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const retried = readRequestLedger(dir, now + 1000, 1, threads);
    expect(retried.rows.filter(r => r.requestSource === "gateway")).toHaveLength(3);
    expect(retried.rows.every(r => !r.reconciliation && !r.ownershipConflict)).toBe(true);
    const retryMerge = mergeUsageSources(nativeWithReceipts, ledgerRowsToExtraUsageRecords(retried.rows, threads).map(r => ({ ...r, scanProvider: "codex" })), start, now + 1000);
    expect(retryMerge.pending).toEqual([]);
    expect(retryMerge.records).toHaveLength(3);

    const noSharedReceipt = mergeUsageSources(nativeWithReceipts.map(r => ({ ...r, key: JSON.stringify([sessionId, "unrelated-receipt"]) })), ledger.map(r => ({ ...r, scanProvider: "codex" })), start, now);
    expect(noSharedReceipt.pendingRecords).toHaveLength(2);
    expect(noSharedReceipt.pendingRecords.every(r => r.reconciliation === "native-overlap")).toBe(true);

    // B-11: preflight-failed requestObserved=false gateway calls must not trigger false turn-coverage pending.
    const preflightCallId = "call-preflight-unobserved";
    fs.appendFileSync(usageFile, JSON.stringify({
      t: new Date(now - 500).toISOString(), callId: preflightCallId, synCallId: preflightCallId,
      requestId: "req-preflight-unobserved", turnId: "receipt-turn-0", threadId: "receipt-thread-0",
      provider: "apikey:seam-a", model: "seam-model", status: 400, complete: false, requestObserved: false,
    }) + "\n");
    const turnLedgerDir = path.join(dir, "modules", "usage");
    const turnLedgerFile = fs.readdirSync(turnLedgerDir).find(f => f.startsWith("turns-") && f.endsWith(".jsonl"))!;
    const turnLedgerPath = path.join(turnLedgerDir, turnLedgerFile);
    const turnLines = fs.readFileSync(turnLedgerPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
    turnLines[0].callIds = [...(turnLines[0].callIds ?? []), preflightCallId];
    fs.writeFileSync(turnLedgerPath, turnLines.map(l => JSON.stringify(l)).join("\n") + "\n");
    const afterPreflight = readRequestLedger(dir, now + 2000, 1, threads);
    expect(afterPreflight.rows.some(r => r.reconciliation === "turn-coverage")).toBe(false);
  });

  it("Astra R1 regressions: B-2 real .syn-v2 worktree access, B-3 nested project relative vs absolute priority, B-7 oneshot isolation, B-8 live idempotent replay", async () => {
    // B-2: Real ~/.syn-v2/modules/conversations/worktrees/... path must NOT be falsely rejected by sensitiveNames(.syn-v2), while secrets inside it are still rejected.
    const fakeHome = temp();
    const dotSyn = path.join(fakeHome, ".syn-v2");
    const wtFile = put(path.join(dotSyn, "modules/conversations/worktrees/proj1/t1/notes.md"), "ok");
    const wtSsh = put(path.join(dotSyn, "modules/conversations/worktrees/proj1/t1/.ssh/id_rsa"), "secret");
    const secretFile = put(path.join(dotSyn, "secrets/vault.json"), "secret");
    const { isSensitivePath } = await import("../src/kernel/nodeFileLocator");
    expect(isSensitivePath({ dir: dotSyn }, wtFile, path.dirname(wtFile), { projectScoped: true })).toBe(false);
    expect(isSensitivePath({ dir: dotSyn }, wtSsh, path.dirname(wtFile), { projectScoped: true })).toBe(true);
    expect(isSensitivePath({ dir: dotSyn }, secretFile)).toBe(true);

    // B-3: Relative path resolves current parent project before nested sub-project; explicit absolute path inside child attributes to child.
    const a = await kernel();
    const parentProj = await a.f.project();
    const childDir = path.join(a.f.root, "packages", "child-app");
    fs.mkdirSync(childDir, { recursive: true });
    const childProj = await a.f.client.createProject({ name: "child-app", cwd: childDir });
    const parentDoc = put(path.join(a.f.root, "docs", "same.md"), "PARENT");
    const childDoc = put(path.join(childDir, "docs", "same.md"), "CHILD");
    const relRes = (await a.f.client.resolveProjectFiles(parentProj.projectId, { candidates: ["docs/same.md"] })).results[0]!;
    expect(relRes.status).toBe("resolved");
    expect(relRes.matches[0]).toMatchObject({ absPath: fs.realpathSync(parentDoc), targetProjectId: parentProj.projectId });
    const absRes = (await a.f.client.resolveProjectFiles(parentProj.projectId, { candidates: [childDoc] })).results[0]!;
    expect(absRes.status).toBe("resolved");
    expect(absRes.matches[0]).toMatchObject({ absPath: fs.realpathSync(childDoc), targetProjectId: childProj.projectId });

    // B-7 & B-8: Busy oneshot creates isolated thread for independent requestId; idempotent replay returns live bot/thread without stale rollback.
    const dir = temp();
    const { IndexDb } = await import("../src/kernel/db");
    const { EventBus } = await import("../src/kernel/eventBus");
    const { TranscriptStore } = await import("../src/kernel/transcriptStore");
    const { BotManager } = await import("../src/kernel/botManager");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const busySet = new Set<string>();
    const manager = new BotManager(db, new EventBus(() => {}), new TranscriptStore(dir), dir, {
      machineId: "m1",
      pickDefaultEntry: () => ({ entryId: "agent", modelId: "m" }),
      getEntry: () => ({ id: "agent", label: "a", installed: true, command: "a", models: [], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } }),
      isThreadBusy: (tid) => busySet.has(tid),
      startThreadTurn: async ({ thread }) => { busySet.add(thread.threadId); db.update(thread.threadId, { status: "running" }); return { runId: randomUUID() }; },
      enqueueThreadTurn: async () => ({ runId: randomUUID() }),
      steerThreadTurn: async () => ({ runId: randomUUID() }),
      archiveThread: async (tid) => { db.update(tid, { archived: true }); },
      runNativeCompact: async () => ({ ok: false }),
    });
    manager.initDefaults();
    const oneshot = manager.create({ name: "独立助手", mode: "oneshot", entryId: "agent", modelId: "m", recipeContent: "r" });
    const req1 = { requestId: randomUUID(), text: "任务一" };
    const r1 = await manager.sendMessage(oneshot.botId, req1);
    const r2 = await manager.sendMessage(oneshot.botId, { requestId: randomUUID(), text: "任务二" });
    expect(r2.thread.threadId).not.toBe(r1.thread.threadId);
    const rSteer = await manager.sendMessage(oneshot.botId, { requestId: randomUUID(), text: "插话", delivery: "steer" });
    expect(rSteer.steered).toBe(true);
    expect(rSteer.thread.threadId).toBe(r2.thread.threadId);
    // B-8: After task1 finishes and archives, replaying req1 returns live archived thread & current activeThreadId;
    // after resetSession() clears activeThreadId to null, replay returns activeThreadId: null (never resurrects archived T1).
    busySet.delete(r1.thread.threadId);
    db.update(r1.thread.threadId, { status: "idle", archived: true });
    const replay = await manager.sendMessage(oneshot.botId, req1);
    expect(replay.deduplicated).toBe(true);
    expect(replay.thread.archived).toBe(true);
    expect(replay.thread.status).toBe("idle");
    expect(replay.activeThreadId).toBe(r2.thread.threadId);
    busySet.delete(r2.thread.threadId);
    db.update(r2.thread.threadId, { status: "idle" });
    db.updateBot(oneshot.botId, { status: "idle" });
    await manager.resetSession(oneshot.botId);
    const replayAfterReset = await manager.sendMessage(oneshot.botId, req1);
    expect(replayAfterReset.deduplicated).toBe(true);
    expect(replayAfterReset.bot.activeThreadId).toBeNull();
    expect(replayAfterReset.activeThreadId).toBeNull();
  });
});
