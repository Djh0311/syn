import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import * as tree from "../src/kernel/processTree";
import fs from "node:fs";
import path from "node:path";
import { test, expect, vi } from "vitest";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { fixture } from "./kernelFixture";

test("dynamic models, MCP isolation, streamed transcript, usage and touched files", async () => {
  const catalogSpy = vi.spyOn(GatewayService.prototype, "modelCatalog").mockResolvedValue(null);
  try {
  const mcpServers = [{ name: "mock", command: "test", args: [], env: [] }],
    f = await fixture({ mcpServers });
  for (const id of ["mock", "lenny"]) {
    const e = await f.client.probeEntry(id);
    expect(e.defaultModelId).toBe("dynamic");
    expect(e.models).toEqual([{ modelId: "dynamic", name: "Mock", familyId: "dynamic", familyName: "Mock", vendor: "其他", capabilitySource: "session_verified" }]);
    const t = await f.thread(id);
    await f.message(t.threadId, "hello");
    const d = await f.done(t.threadId),
      call = f
        .calls()
        .filter((m) => m.method === "session/new")
        .at(-1);
    expect(call.params.mcpServers).toEqual(id === "mock" ? mcpServers : []);
    if (id === "lenny") expect(call.pi).toBe(path.join(f.dataDir, "pi-sessions"));
    expect(d.thread).toMatchObject({ usageUsed: 10, usageSize: 100 });
    expect(d.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "assistant",
          text: "answer hello",
          status: "completed",
        }),
        expect.objectContaining({ type: "thought", text: "thinking" }),
      ]),
    );
    expect(d.items.filter((i) => i.type === "tool_call")).toHaveLength(1);
    expect(d.touchedFiles).toMatchObject([{ relPath: "note.md", action: "edit" }]);
  }
  } finally {
    catalogSpy.mockRestore();
  }
});
test.each(["retry", "fresh"] as const)("recover -32603 using %s; preserve transcript", async (mode) => {
  const f = await fixture(),
    { threadId: id } = await f.thread();
  await f.message(id, "first");
  const old = (await f.done(id)).thread.acpSessionId;
  await f.restart();
  fs.writeFileSync(path.join(f.root, "fail"), "");
  await f.message(id, "pending");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).thread.status).toBe("load_error");
  const failed = await f.client.getThreadDetail(id);
  expect(failed.thread).toMatchObject({
    acpSessionId: old,
    loadErrorCode: "-32603",
    loadErrorMessage: expect.stringContaining("重试"),
  });
  expect(failed.items.at(-1)?.type).toBe("system_error");
  const recovered = await f.client.retryLoad(id, { mode });
  expect(recovered.status).toBe("idle");
  if (mode === "fresh") expect(recovered.acpSessionId).not.toBe(old);
  else expect(recovered.acpSessionId).toBe(old);
  await f.message(id, "continued");
  const d = await f.done(id);
  expect(d.items.filter((i) => i.type === "assistant").map((i) => i.text)).toEqual([
    "answer first",
    "answer continued",
  ]);
  expect(f.calls().filter((m) => m.method === "session/load")).toHaveLength(mode === "retry" ? 2 : 1);
});
test("permission survives WS disconnect, response resolves the original RPC", async () => {
  const f = await fixture(),
    { threadId: id } = await f.thread();
  const socket = async () => {
    const snap = await f.client.snapshot();
    const ws = await f.client.openSocket(snap.epoch, snap.seq, new AbortController().signal);
    await new Promise<void>((r) => (ws.onopen = () => r()));
    return ws;
  };
  const ws = await socket();
  const closed = new Promise((r) => (ws.onclose = r));
  ws.close();
  await closed;
  await f.message(id, "permission");
  await expect
    .poll(async () => (await f.client.getThreadDetail(id)).thread.status)
    .toBe("waiting_approval");
  const reconnected = await socket();
  try {
    const d = await f.client.getThreadDetail(id),
      snap = await f.client.snapshot();
    expect(snap.pendingApprovals).toEqual(d.pendingApprovals);
    expect(d.pendingApprovals).toHaveLength(1);
    const approval = d.pendingApprovals[0];
    expect(approval).toMatchObject({
      threadId: id,
      title: "Write file",
      kind: "edit",
      rawInput: { path: "note.md" },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
    });
    await f.client.resolveApproval(id, approval.approvalId, { optionId: "yes" });
    const final = await f.done(id);
    expect(final.pendingApprovals).toEqual([]);
    expect(final.items.filter((i) => i.type === "approval")).toMatchObject([{ optionId: "yes" }]);
    expect(JSON.parse(fs.readFileSync(path.join(f.root, "outcomes"), "utf8"))).toEqual({
      outcome: { outcome: "selected", optionId: "yes" },
    });
  } finally {
    reconnected.close();
  }
});
test("cancel terminates ACP, child and detached grandchild", async () => {
  const f = await fixture(),
    { threadId: id } = await f.thread();
  await f.message(id, "tree");
  const file = path.join(f.root, "pids");
  await expect.poll(() => fs.existsSync(file)).toBe(true);
  const pids: number[] = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(new Set(pids).size).toBe(3);
  for (const pid of pids) process.kill(pid, 0);
  expect((await f.client.cancelThread(id)).status).toBe("idle");
  for (const pid of pids)
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  expect(f.calls().filter((m) => m.method === "session/cancel")).toHaveLength(1);
}, 10000);

test("live segments preserve their positions through completion, corrupt lines and restart", async () => {
  const f = await fixture(), { threadId: id } = await f.thread();
  const history = () => f.client.getThreadDetail(id);
  const shape = (items: Awaited<ReturnType<typeof history>>["items"]) =>
    items.map(i => [i.type, "text" in i ? i.text : i.type === "tool_call" ? i.title : null]);
  const expected = [["user", "segments"], ["assistant", "说明"], ["tool_call", "工具调用"], ["assistant", "最终回复"]];
  await f.message(id, "segments");
  await expect.poll(async () => shape((await history()).items)).toEqual(expected);
  expect((await f.client.snapshot()).threads[0].usageUsed).toBeNull();
  fs.writeFileSync(path.join(f.root, "finish"), "");
  const final = await f.done(id);
  expect(final.items[1]).not.toHaveProperty("durationMs");
  expect(final.items.at(-1)).toMatchObject({ durationMs: expect.any(Number) });
  fs.appendFileSync(path.join(f.dataDir, "threads", id + ".jsonl"), '{broken}\n{}\n');
  await f.restart();
  expect((await history()).items).toEqual(final.items);
  expect(shape(final.items)).toEqual(expected);
  await f.message(id, "plain");
  expect(shape((await f.done(id)).items.slice(4))).toEqual([["user","plain"],["assistant","最终回复"]]);
});

test("interrupted request remains deduplicated after kernel restart", async () => {
  const f = await fixture(), { threadId: id } = await f.thread(), request = randomUUID();
  await f.message(id, "plain", request);
  await f.done(id);
  await f.restart(() => {
    const db = new DatabaseSync(path.join(f.dataDir, "kernel.sqlite"));
    try { db.prepare("UPDATE threads SET status='running' WHERE thread_id=?").run(id); }
    finally { db.close(); }
  });
  const detail = await f.client.getThreadDetail(id);
  expect(detail.thread.status).toBe("error");
  expect(detail.items.at(-1)).toMatchObject({type:"system_error", message:expect.stringContaining("已中断")});
  expect((await f.message(id, "plain", request)).deduplicated).toBe(true);
  expect(f.calls().filter(c => c.method === "session/prompt")).toHaveLength(1);
});

test("failed cancellation releases the thread and shutdown retries cleanup", async () => {
  const f = await fixture(), {threadId:id} = await f.thread();
  await f.message(id, "permission");
  await expect.poll(async () => (await f.client.getThreadDetail(id)).thread.status).toBe("waiting_approval");
  const closeDb = vi.spyOn(DatabaseSync.prototype, "close");
  const kill = vi.spyOn(tree,"killProcessTree").mockRejectedValueOnce(Error("temporary failure"));
  try {
    await expect(f.client.cancelThread(id)).rejects.toMatchObject({status:500});
    const detail = await f.client.getThreadDetail(id);
    expect(detail.thread.status).toBe("error");
    expect(detail.items.some(i => i.type === "assistant")).toBe(false);
    expect(detail.items.at(-1)).toMatchObject({type:"system_error",message:expect.stringContaining("没能完全停下来")});
    await f.message(id,"plain");
    await f.done(id);
    await f.dispose();
    expect(kill.mock.calls.filter(([child]) => child === kill.mock.calls[0][0])).toHaveLength(2);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(closeDb.mock.contexts[0]).toHaveProperty("isOpen", false); // The native SQLite handle is closed.
    expect(fs.existsSync(path.join(f.dataDir,"kernel.lock"))).toBe(false);
  } finally { kill.mockRestore(); closeDb.mockRestore(); }
});

test("tool payload is clipped on disk and on the wire, approval uses the clipped input", async () => {
  const f = await fixture(), {threadId:id} = await f.thread();
  const {epoch,seq} = await f.client.snapshot();
  const ws = await f.client.openSocket(epoch,seq,new AbortController().signal);
  let broadcast: unknown;
  ws.onmessage = ({data}) => {
    const {event} = JSON.parse(String(data));
    if (event?.type === "tool-call-update") broadcast = event.item;
  };
  try {
    await new Promise<void>((resolve,reject) => { ws.onopen=()=>resolve(); ws.onerror=reject; });
    await f.message(id,"large");
    await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
    const detail = await f.client.getThreadDetail(id);
    expect(detail.pendingApprovals[0].rawInput).toMatchObject({truncated:true,bytes:1024*1024+2});
    const tool = detail.items.find(i => i.type === "tool_call");
    expect(tool?.rawOutput).toMatchObject({truncated:true, bytes:1024*1024+2});
    expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(20*1024);
    await expect.poll(() => broadcast).toEqual(tool);
    await f.client.cancelThread(id);
    const items = (await f.client.getThreadDetail(id)).items;
    expect(items.filter(i => i.type === "assistant")).toEqual([]);
    expect(items.at(-1)).toMatchObject({type:"system_error",message:"本轮已取消"});
  } finally { ws.close(); }
});

test.skipIf(process.platform !== "linux")("cancel reaps a new process group after its parent exits", async () => {
  const f = await fixture(), {threadId:id} = await f.thread();
  await f.message(id,"orphan-group");
  const file = path.join(f.root,"orphan");
  await expect.poll(() => fs.existsSync(file)).toBe(true);
  const pid = Number(fs.readFileSync(file,"utf8"));
  await f.client.cancelThread(id);
  await expect.poll(() => {
    try { process.kill(pid,0); return "alive"; }
    catch(error) { return (error as NodeJS.ErrnoException).code; }
  }).toBe("ESRCH");
},10000);

test.each(["load","resume"])("persistent bot retries its bootstrap on a fresh session, then uses %s after a completed turn", async method => {
  const f = await fixture();
  if (method === "resume") fs.writeFileSync(path.join(f.root,"resume-only"),"");
  const {botId} = await f.client.createBot({entryId:"mock", mode:"persistent", name:"test", recipeContent:"recipe marker"});
  const send = (text: string) => f.client.sendBotMessage(botId, {text, requestId:randomUUID()});
  const {thread} = await send("reject-bootstrap");
  const id = thread.threadId;
  await expect.poll(async () => (await f.client.getThreadDetail(id)).thread.status).toBe("error");
  await f.restart();
  expect((await send("retry")).thread.threadId).toBe(id);
  await f.done(id);
  expect(f.calls().filter(c => c.method === "session/new")).toHaveLength(2);
  expect(f.calls().some(c => c.method === "session/"+method)).toBe(false);
  await f.restart();
  await send("third");
  await f.done(id);
  const prompts = f.calls().filter(c => c.method === "session/prompt").map(c => c.params.prompt[0].text);
  expect(prompts).toEqual([expect.stringContaining("recipe marker"),expect.stringContaining("recipe marker"),"third"]);
  expect(f.calls().filter(c => c.method === "session/"+method)).toHaveLength(1);
});

test.each(["schedule", "oneshot"])("a refusal leaves an incomplete %s open with the stop reason", async kind => {
  const f = await fixture();
  const thread = kind === "schedule"
    ? await f.client.runSchedule((await f.client.createSchedule({projectId:(await f.project()).projectId, entryId:"mock",
      cron:"@daily", enabled:false, name:"test", prompt:"stop-refusal"})).scheduleId)
    : (await f.client.sendBotMessage((await f.client.createBot({entryId:"mock", mode:"oneshot", name:"test"})).botId,
      {text:"stop-refusal", requestId:randomUUID()})).thread;
  await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread).toMatchObject({
    status:"error", errorMessage:expect.stringContaining("refusal"), archived:false });
  if (kind === "schedule") expect((await f.client.listSchedules())[0].lastOutcome).toBe("error");
});

test("explicit default queued after reload restores the entry default and reuses the probe", async () => {
  const f = await fixture();
  const {threadId:id} = await f.thread();
  await f.message(id,"first");
  await f.done(id);
  expect((await f.client.entries()).find(e => e.id === "mock")?.defaultModelId).toBe("dynamic");
  await f.client.updateThread(id, {modelId:"custom"});
  await f.restart();
  await f.message(id,"permission");
  await f.client.queueMessage(id,{modelId:null, text:"reset", requestId:randomUUID()});
  await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
  const [a] = (await f.client.getThreadDetail(id)).pendingApprovals;
  await f.client.resolveApproval(id,a.approvalId,{optionId:"yes"});
  await f.done(id);
  expect(f.calls().filter(c => c.method === "session/new")).toHaveLength(2);
  expect(f.calls().filter(c => c.method === "session/set_model").at(-1)?.params.modelId).toBe("dynamic");
  await f.client.updateThread(id,{archived:true});
  await expect(f.message(id,"late")).rejects.toMatchObject({status:409});
});

test("repeated bot approvals generate one linked warning", async () => {
  const f = await fixture();
  const {botId} = await f.client.createBot({entryId:"mock", mode:"persistent", name:"approval"});
  for (let i=0; i<2; i++) {
    const {thread} = await f.client.sendBotMessage(botId,{text:"permission", requestId:randomUUID()});
    const id = thread.threadId;
    await expect.poll(async () => (await f.client.getThreadDetail(id)).pendingApprovals.length).toBe(1);
    expect((await f.client.snapshot()).notifications).toMatchObject([{threadId:id, projectId:thread.projectId,
      level:"warn", title:"机器人等待审批", dedupKey:"bot-approval:"+id}]);
    const [a] = (await f.client.getThreadDetail(id)).pendingApprovals;
    await f.client.resolveApproval(id,a.approvalId,{optionId:"yes"});
    await f.done(id);
  }
});

async function confirmed<T>(client:import("../src/shared/remoteClient").RemoteKernelClient, op:(c:typeof client)=>Promise<T>) {
  const ticket=await op(client).then(()=>{throw Error("Expected confirmation")}, error=>{
    expect(error.code).toBe("GAVEL_REQUIRED");
    return error.ticket.id;
  });
  // v0.3.13 explicit two-step mode for withGavelTicket retry
  await client.confirmGavelTicket(ticket, { autoExecute: false });
  return op(client.withGavelTicket(ticket));
}
