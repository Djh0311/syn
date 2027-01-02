import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { test, expect, onTestFinished, vi } from "vitest";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { CORE_MCP_TOOL_NAMES } from "../src/mcp/synMcpServer";
import { Rpc } from "../src/kernel/acpRpc";
import { invoke } from "../src/cli/workbench";
import { fixture, type Fixture } from "./kernelFixture";
import { unpackAsarPath, resolveNodeCommand, resolveMainBundleFile } from "../src/kernel/nodeRuntime";

const exec = promisify(execFile);
const env = (f: Fixture) => ({ ...process.env, SYN_V2_DATA_DIR: f.dataDir, SYN_V2_URL: f.url });
async function cli(f: Fixture, ...args: string[]) {
  const result = await exec(process.execPath, [resolveMainBundleFile("syn.cjs"), "--json", ...args], { env: env(f) });
  return JSON.parse(result.stdout);
}
function mcp(f: Fixture) {
  const proc = spawn(process.execPath, [resolveMainBundleFile("syn-mcp.cjs")], { env: env(f), stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exit = once(proc, "close");
  onTestFinished(async () => { proc.stdin.end(); await exit; });
  let sequence = 0;
  async function request(method: string, params: object = {}) {
    const id = ++sequence;
    proc.stdin.write("\n" + JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const frame = JSON.parse((await lines.next()).value!);
    expect(frame).toMatchObject({ jsonrpc: "2.0", id });
    expect(frame.error).toBeUndefined();
    return frame.result;
  }
  return { request, initialized: () => proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'),
    async call(name: string, args: object = {}) {
      const result = await request("tools/call", { name, arguments: args });
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0].text);
    } };
}

test("queue receipts, wait transitions, cancellation and touched run provenance", async () => {
  const f = await fixture();
  const { threadId: id, projectId } = await f.thread();
  await f.message(id, "permission");
  const req = { text: "next", requestId: randomUUID(), creationSource: "mcp" as const, createdBy: "helper" };
  const receipt = await f.client.queueMessage(id, req);
  expect(receipt).toMatchObject({ queued: true, thread: { queuedCount: 1 } });
  expect(await f.client.queueMessage(id, req)).toMatchObject({ runId: receipt.runId, deduplicated: true });
  expect(await f.client.waitThreads({ threadIds: [id], timeoutMs: 100 })).toMatchObject({ timedOut: true });
  expect(await f.client.activeThreadsForProject(projectId)).toMatchObject([{ threadId: id }]);
  const waiting = f.client.waitThreads({ threadIds: [id] });
  const approval = (await f.client.getThreadDetail(id)).pendingApprovals[0];
  await f.client.resolveApproval(id, approval.approvalId, { optionId: "yes" });
  expect(await waiting).toMatchObject({ timedOut: false, threads: [{ status: "idle", queuedCount: 0 }] });
  const detail = await f.client.getThreadDetail(id);
  expect(detail.touchedFiles).toMatchObject([{ runId: receipt.runId }]);
  expect(detail.items.filter(i => i.type === "user").at(-1)).toMatchObject({ text: req.text, createdBy: "helper" });
  expect(await f.client.queueMessage(id, { ...req, requestId: randomUUID(), text: "permission" })).toMatchObject({ queued: false });
  await f.client.queueMessage(id, { ...req, requestId: randomUUID(), text: "discard" });
  await f.client.cancelThread(id);
  const stopped = await f.client.getThreadDetail(id);
  expect(stopped.items).not.toContainEqual(expect.objectContaining({ text: "discard" }));
  expect(stopped.queuedMessages?.map(m => m.text)).toEqual(["discard"]);
  // Stop only the active turn. The unexecuted message remains queued, outside the transcript.
  expect(await f.client.waitThreads({ threadIds: [id] })).toMatchObject({ timedOut: false, threads: [{ status: "idle", queuedCount: 1 }] });
});

test("stdio tools dispatch, project collision data, schedules, toolbox commands and remote node selection", async () => {
  const f = await fixture();
  const remote = await fixture();
  const token = readLocalCallerToken(remote.dataDir,"mcp")!;
  fs.writeFileSync(path.join(f.dataDir, "desktop-nodes.json"), JSON.stringify([{ nodeId: "r", label: "Mac", token, isLocal: false, baseUrl: remote.url }]));
  const m = mcp(f);
  expect(await m.request("initialize", { protocolVersion: "2025-03-26" })).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
  m.initialized();
  const listed = (await m.request("tools/list")).tools;
  expect(listed.map((t: { name: string }) => t.name).sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
  // W3-1: MCP 首查 list_capability_catalog 默认带上在线配对节点（includeRemoteNodes 默认为 true）
  const catalogItems: Array<{ id: string; kind?: string; description: string }> = (await m.call("list_capability_catalog")).items;
  expect(catalogItems.find((t) => t.id === "wait_threads")?.description).toContain("any requested thread");
  const names = catalogItems.filter((t) => t.kind === "capability").map((t) => t.id);
  expect(names.filter(n => n.includes("terminal")).sort()).toEqual(["list_terminals", "read_terminal", "remote:r:list_terminals", "remote:r:read_terminal"]);
  const localOnlyItems: Array<{ id: string; kind?: string }> = (await m.call("list_capability_catalog", { includeRemoteNodes: false })).items;
  const localNames = localOnlyItems.filter((t) => t.kind === "capability").map((t) => t.id);
  expect(localNames.filter(n => n.includes("terminal")).sort()).toEqual(["list_terminals", "read_terminal"]);
  expect(localNames.some(n => n !== "get_project_git_info" && /crossagent|git|pull_request/i.test(n))).toBe(false);
  expect(JSON.stringify(await m.call("list_nodes"))).not.toContain(token);
  expect(names).toContain("ops_device_detail");
  fs.writeFileSync(
    path.join(f.dataDir, "settings.json"),
    JSON.stringify({ ops: { remoteMachines: [{ id: "edge-region-a", name: "Edge Region A" }] } }),
  );
  const device = await f.client.opsDeviceDetail("edge-region-a");
  expect(await cli(f,"ops","device","edge-region-a")).toEqual(device);
  expect(await m.call("ops_device_detail",{id:"edge-region-a"})).toEqual(device);
  // C1 + R1-B01 变更：新建通用工作流先触发 428 identity_or_rules 落槌确认，确认后写入 工作流/发布.md（旧预期：无落槌且写 工作流.md）
  const wfTicket = await f.client.createWorkflow({ title: "发布", body: "运行验收测试" }).then(
    () => {
      throw new Error("expected 428 gavel on createWorkflow");
    },
    (e: { status?: number; ticket?: { id?: string; category?: string } }) => {
      expect(e).toMatchObject({ status: 428, ticket: { category: "identity_or_rules" } });
      return e.ticket!.id!;
    },
  );
  // v0.3.13 explicit two-step mode for withGavelTicket retry
  await f.client.confirmGavelTicket(wfTicket, { autoExecute: false });
  const workflows = await f.client.withGavelTicket(wfTicket).createWorkflow({ title: "发布", body: "运行验收测试" });
  const { kbSync: workflowSync, ...workflowStable } = workflows;
  for (const listed of [await cli(f, "workflows", "list"), await m.call("workflows_list")]) {
    expect(listed).toMatchObject(workflowStable);
    expect(listed.kbSync?.paths).toContain("工作流/发布.md");
  }
  const renewals = await f.client.seedRenewals();
  const { kbSync: renewalSync, ...renewalStable } = renewals;
  for (const listed of [await cli(f, "renewals", "list"), await m.call("renewals_list")]) {
    expect(listed).toMatchObject(renewalStable);
    expect(listed.kbSync?.paths).toContain("续费与成本台账.md");
  }

  const other = await m.call("create_project", { node: "Mac", cwd: remote.root, name: "remote" });
  expect(await cli(f, "--node", "r", "projects", "get", other.projectId)).toMatchObject({ name: "remote" });
  const { projectId } = await m.call("create_project", { cwd: f.root, name: "local" });
  const { threadId } = await m.call("create_thread", { projectId, entryId: "mock" });
  await m.call("send_message", { threadId, text: "hello" });
  await f.done(threadId);
  await m.call("send_message", { threadId, text: "permission" });
  await expect.poll(async () => (await m.call("get_project", { projectId })).activeThreads[0].status).toBe("waiting_approval");
  expect((await m.call("get_project", { projectId })).touchedFiles).toMatchObject([{ relPath: "note.md" }]);
  expect(await m.call("list_projects")).toContainEqual(expect.objectContaining({ projectId, waitingApprovalCount: 1 }));
  await m.call("cancel_thread", { threadId });
  const { scheduleId } = await m.call("create_schedule", { name: "scheduled", projectId, entryId: "mock", cron: "0 0 * * *", enabled: false, prompt: "hello" });
  await m.call("update_schedule", { scheduleId, name: "manual" });
  const run = await m.call("run_schedule", { scheduleId });
  await expect.poll(async () => (await f.client.getThreadDetail(run.threadId)).thread.archived).toBe(true);
  expect((await f.client.getThreadDetail(run.threadId)).items[0]).toMatchObject({ creationSource: "schedule" });
  expect(await cli(f, "schedules", "list")).toMatchObject([{ lastOutcome: "ok" }]);
  await m.call("delete_schedule", { scheduleId });
  const { toolId } = await m.call("create_tool", { name: "echo", kind: "oneshot", cwd: f.root, command: "echo ok" });
  await m.call("update_tool", { toolId, name: "updated" });
  expect(await m.call("list_commands")).toContainEqual(expect.objectContaining({ commandId: "toolbox.run" }));
  await m.call("invoke_command", { commandId: "toolbox.run", input: { toolId } });
  await expect.poll(async () => (await m.call("read_tool_logs", { toolId })).tool.lastExitCode).toBe(0);
  expect(await cli(f, "tools", "list")).toMatchObject([{ name: "updated" }]);
  const daemon = await m.call("create_tool", { name: "daemon", kind: "daemon", cwd: f.root, command: "sleep 60" });
  await m.call("start_tool", { toolId: daemon.toolId });
  await m.call("stop_tool", { toolId: daemon.toolId });
  await m.call("delete_tool", { toolId });
}, 20000);

test("CLI and PATH shim, PTY control plane, notifications, file preview validation and WS delivery", async () => {
  const f = await fixture();
  const { projectId } = await f.project();
  expect(await cli(f, "projects", "list")).toContainEqual(expect.objectContaining({ projectId }));
  const { threadId } = await cli(f, "threads", "create", "--project-id", projectId, "--entry-id", "lenny");
  const script = path.join(f.root, "mock.mjs");
  fs.writeFileSync(script, 'import { execFileSync } from "node:child_process";\n' + fs.readFileSync(script, "utf8").replace(
    'const text=p.prompt[0].text;', 'let text=p.prompt[0].text; if(text==="shim") text=JSON.parse(execFileSync("syn", ["--json","projects","get",process.env.SYN_V2_PROJECT_ID])).projectId;'));
  await cli(f, "threads", "send", threadId, "--text", "shim");
  await cli(f, "threads", "wait", threadId);
  const detail = await cli(f, "threads", "read", threadId);
  expect(detail.items[0]).toMatchObject({ creationSource: "cli", text: "shim" });
  expect(detail.items).toContainEqual(expect.objectContaining({ text: "answer " + projectId }));
  expect(f.calls().find(c => c.method === "session/new").params.mcpServers).toEqual([]);
  const { terminalId } = await f.client.createTerminal({ projectId });
  await f.client.sendTerminalInput(terminalId, { data: "printf 'syn-test-output\\n'\n" });
  expect(await f.client.resizeTerminal(terminalId, { cols: 100, rows: 45 })).toMatchObject({ cols: 100 });
  expect(await cli(f, "terminals", "list")).toMatchObject([{ terminalId }]);
  expect((await cli(f, "terminals", "read", terminalId)).output).toContain("syn-test-output");
  await expect(cli(f, "terminals", "input", terminalId)).rejects.toThrow();
  await f.client.deleteTerminal(terminalId);
  const n = await f.client.createNotification({ title: "first", message: "", dedupKey: "d" });
  expect(await f.client.createNotification({ title: "second", message: "", dedupKey: "d" })).toMatchObject({ notificationId: n.notificationId });
  expect(await f.client.resolveNotification(n.notificationId)).toMatchObject({ resolved: true });
  expect(await f.client.listNotifications()).toHaveLength(1);
  await expect(f.client.openFilePreview({ projectId, relPath: "../outside" })).rejects.toMatchObject({ status: 403 });
  await expect(f.client.openFilePreview({ projectId, relPath: "missing" })).rejects.toMatchObject({ status: 404 });
  const snap = await f.client.snapshot();
  const ws = await f.client.openSocket(snap.epoch, snap.seq, new AbortController().signal);
  await new Promise(resolve => ws.onopen = resolve);
  try {
    const frame = new Promise(resolve => ws.onmessage = e => resolve(JSON.parse(String(e.data)).event));
    await f.client.openFilePreview({ projectId, relPath: "mock.mjs" });
    expect(await frame).toMatchObject({ type: "open-file-preview", relPath: "mock.mjs", projectId });
  } finally { ws.close(); }
}, 20000);

test.each(["high", "unchanged", "error"])("persistent bot compacts without a follow-up prompt (%s)", async outcome => {
  const fail = outcome === "error";
  // v0.3.20 D1 + Opus 5.6 Max R1 B1：88% → 88% 从留窗改为换窗，RPC 失败仍留窗。
  const shouldRoll = outcome === "high" || outcome === "unchanged";
  const f = await fixture();
  const script = path.join(f.root, "mock.mjs");
  const calls = vi.spyOn(Rpc.prototype, "call");
  onTestFinished(() => calls.mockRestore());
  const mock = fs.readFileSync(script, "utf8").replace('if(text==="segments"', `if (text==="/compact" && ${fail}) return send({id,error:{code:-32000}});
    const used = text === "/compact" ? ${outcome === "high" ? 80 : 88} : 88;
    if(text==="segments"`).replace("used:10,size:100", "used,size:100");
  fs.writeFileSync(script, mock);
  fs.writeFileSync(path.join(f.root, "entries.json"), JSON.stringify([{ id: "compact", command: process.execPath, args: [script],
    capabilities: { mcp: true, nativeCompact: true, cancel: true, loadSession: true } }]));
  await f.restart();
  const { botId } = await f.client.createBot({ entryId: "compact", name: "bot", mode: "persistent", recipeContent: "custom recipe" });
  expect(await f.client.saveBotRecipe(botId, "recipe v2")).toMatchObject({ content: "recipe v2" });
  const { thread } = await f.client.sendBotMessage(botId, { requestId: randomUUID(), text: "clean user bubble" });
  const id = thread.threadId;
  const get = async () => (await f.client.listBots()).find(b => b.botId === botId)!;
  await expect.poll(async () => {
    const current = await get();
    return shouldRoll ? current.activeThreadId !== id : current.lastError?.includes("压缩");
  }, { timeout: 5000 }).toBe(true);
  const detail = await f.client.getThreadDetail(id);
  expect(detail.items.filter(i => i.type === "user")).toMatchObject([{ text: "clean user bubble" }]);
  expect(detail.items.filter(i => i.type === "assistant")).toHaveLength(1);
  const prompts = f.calls().filter(c => c.method === "session/prompt").map(c => c.params.prompt[0].text);
  expect(prompts[0]).toContain("recipe v2");
  expect(prompts[1]).toBe("/compact");
  expect(prompts).not.toContain("Reply only OK. No tools.");
  const rpcPrompts = calls.mock.calls.filter(([method]) => method === "session/prompt");
  expect(rpcPrompts.map(call => call[2])).toEqual(shouldRoll ? [21600000, 90000, 60000] : [21600000, 90000]);
  if (!shouldRoll) {
    expect((await get()).lastError).toContain("压缩");
    expect(calls.mock.calls).toContainEqual(["session/cancel", { sessionId: detail.thread.acpSessionId }, 2000]);
    expect((await get()).activeThreadId).toBe(id);
    expect(detail.thread.archived).toBe(false);
  } else {
    expect(detail.thread.archived).toBe(true);
    expect((await f.client.getBotRecipe(botId)).handoffContent).toContain("answer ");
  }
  expect(await f.client.updateBot(botId, { entryId: "mock" })).toMatchObject({ activeThreadId: null });
  expect(f.calls().find(c => c.method === "session/new").params.mcpServers[0]).toMatchObject({
    name: "syn", env: expect.arrayContaining([{ name: "SYN_V2_URL", value: f.url }]) });
});

test("node runtime and asar component boundaries", () => {
  expect(resolveNodeCommand()).toEqual({ command: process.execPath, env: {} });
  expect(unpackAsarPath("/a/app.asar/dist/main")).toBe("/a/app.asar.unpacked/dist/main");
  expect(unpackAsarPath("C:\\a\\app.asar")).toBe("C:\\a\\app.asar.unpacked");
  expect(unpackAsarPath("/a/app.asar.unpacked")).toBe("/a/app.asar.unpacked");
});

test("queued work is discarded on RPC failure and stays discarded after restart", async () => {
  const f = await fixture();
  const { threadId: id } = await f.thread();
  const script = path.join(f.root, "mock.mjs");
  fs.writeFileSync(script, fs.readFileSync(script, "utf8").replace(
    'const text=p.prompt[0].text;', 'const text=p.prompt[0].text; if(text==="reject") { const timer=setInterval(()=>{ if(fs.existsSync(path.join(root,"release"))) { clearInterval(timer); send({id,error:{code:-32000}}); } },10); return; }'));
  await f.message(id, "reject");
  const req = { text: "discard on failure", requestId: randomUUID() };
  const receipt = await f.client.queueMessage(id, req);
  const wait = f.client.waitThreads({ threadIds: [id] });
  fs.writeFileSync(path.join(f.root, "release"), "");
  expect(await wait).toMatchObject({ timedOut: false, threads: [{ queuedCount: 0, status: "error" }] });
  await f.restart();
  expect(await f.client.queueMessage(id, req)).toMatchObject({ runId: receipt.runId, deduplicated: true });
  expect((await f.client.getThreadDetail(id)).items.filter(i => i.type === "user")).toMatchObject([{ text: "reject" }]);
});

test("Electron probes executable Node on PATH, skips itself and falls back to run-as-node", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-node-"));
  const node = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
  const electron = Object.getOwnPropertyDescriptor(process.versions, "electron");
  const access = fs.accessSync;
  try {
    Object.defineProperty(process.versions, "electron", { value: "mock", configurable: true });
    vi.stubEnv("PATH", dir);
    vi.spyOn(fs, "accessSync").mockImplementation((file, mode) => {
      if (file !== node) throw Error("absent");
      access(file, mode);
    });
    fs.symlinkSync(process.execPath, node);
    expect(resolveNodeCommand()).toMatchObject({ command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } });
    fs.unlinkSync(node);
    const old = path.join(dir, "old");
    fs.writeFileSync(old, "#!/bin/sh\necho v20.1.0", { mode: 0o755 });
    fs.symlinkSync(old, node);
    expect(resolveNodeCommand().env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    fs.unlinkSync(node);
    fs.copyFileSync(process.execPath, node);
    expect(resolveNodeCommand()).toEqual({ command: node, env: {} });
    fs.writeFileSync(node, "invalid executable");
    expect(resolveNodeCommand().command).toBe(node);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (electron) Object.defineProperty(process.versions, "electron", electron);
    else Reflect.deleteProperty(process.versions, "electron");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI and MCP bind implicit credentials to loopback and saved origins", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-origins-"));
  const call = (url?: string) => invoke("list_entries", {}, "cli", {dataDir:dir, url});
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({result:[],idempotentReplay:false}));
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("SYN_V2_URL","https://unpaired.invalid");
  vi.stubEnv("SYN_V2_AUTH_TOKEN","");
  try {
    fs.writeFileSync(path.join(dir,"auth.json"), JSON.stringify({activeTokens:["fixture-token"]}));
    fs.writeFileSync(path.join(dir,"desktop-nodes.json"), JSON.stringify(["local","paired"].map((nodeId,i) => ({
      nodeId, label:nodeId, isLocal:!i, token:"fixture-pair", baseUrl:"https://"+nodeId+".invalid:9000" }))));
    await expect(call()).rejects.toThrow("Unpaired node origin");
    await expect(call("http://paired.invalid:9000")).rejects.toThrow("Unpaired node origin");
    expect(fetcher).not.toHaveBeenCalled();
    for (const url of ["http://localhost:9300","http://[::1]","http://127.0.0.1","https://local.invalid:9000",
      "https://paired.invalid:9000"]) {
      await call(url);
      expect(new Headers(fetcher.mock.lastCall?.[1].headers).get("authorization")).toBe(
        url === "https://paired.invalid:9000" ? "Bearer fixture-pair" : "Bearer fixture-token");
    }
    vi.stubEnv("SYN_V2_AUTH_TOKEN","explicit");
    await call();
    expect(new Headers(fetcher.mock.lastCall?.[1].headers).get("authorization")).toBe("Bearer explicit");
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); fs.rmSync(dir,{recursive:true}); }
});

test("受保护业务只读日志对桌面 HTTP、MCP 与 CLI 均放行返回正文并保留仅内存元数据",async()=>{
  const marker="private-ephemeral-line";
  const f=await fixture({opsDeps:{exec:async()=>marker}});
  fs.writeFileSync(
    path.join(f.dataDir, "settings.json"),
    JSON.stringify({ ops: { businessContainerPatterns: ["biz-app-test"] } }),
  );
  const args={source:"docker" as const,target:"biz-app-test"};
  expect((await f.client.opsServiceLogs(args)).lines).toEqual([marker]);
  const m=mcp(f);
  await m.request("initialize",{protocolVersion:"2025-03-26"});m.initialized();
  for(const result of [await m.call("ops_service_logs",args),await cli(f,"ops","logs","--source","docker","--target","biz-app-test")]){
    expect(result).toMatchObject({lines:[marker],ephemeral:true,doNotPersist:true});
    expect((result as Record<string,unknown>).withheld).toBeUndefined();
  }
});
