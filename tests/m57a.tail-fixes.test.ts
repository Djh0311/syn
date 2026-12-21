import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {redactSecrets} from "../src/shared/redaction";
import {randomUUID} from "node:crypto";
import {afterEach, expect, it, onTestFinished, vi} from "vitest";
import {z} from "zod";
import type {Entry} from "../src/kernel/acpEntries";
import {AuditStore} from "../src/kernel/auditStore";
import {EventBus} from "../src/kernel/eventBus";
import {ClaudeCliRunner} from "../src/kernel/claudeAdapter";
import {GatewayService} from "../src/kernel/gateway/gatewayService";
import {JobQueue} from "../src/kernel/jobQueue";
import {DailySummaryService} from "../src/kernel/memory";
import {kbVersions, MarkdownStore} from "../src/kernel/memory/markdownStore";
import type {BackgroundJob, GavelTicket} from "../src/shared/protocol";
import {fixture} from "./kernelFixture";

const machine = {machineId:"m57",displayName:"M57 fixture",hostname:"fixture",osKind:"linux" as const};
const info = {by:"test",summary:"fixture write"};
const opaque = "星!fixture.[opaque]+值";
const stdio = (name: string, command: string) => ({name,command,args:[],env:[]});
const jobAudits = (dataDir: string, jobId: string) => new AuditStore(dataDir).list().filter(a =>
  (a.paramsPreview as {jobId?: string} | undefined)?.jobId === jobId);
const emptyExtraction = {ok:true,text:"{}",entryId:"mock"};
const deferred = () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait,release};
};
function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m57-tail-"));
  onTestFinished(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
afterEach(() => {vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers();});

it("F-004: Claude does not pre-redact ordinary non-secret MCP header text into [REDACTED]", async () => {
  const root = tmp();
  const command = path.join(root,"fake-claude");
  const text = (value: string) => ({type:"stream_event",event:{type:"content_block_delta",index:0,delta:{type:"text_delta",text:value}}});
  const frames = [text("正常开头 " + opaque.slice(0,10)),text(opaque.slice(10) + " 正常结尾 星!"),
    {type:"assistant",message:{content:[{type:"text",text:"正常开头 " + opaque + " 正常结尾 星!"}]}},{type:"result",result:opaque}];
  fs.writeFileSync(command,"#!"+process.execPath+"\nfor (const frame of "+JSON.stringify(frames)+") console.log(JSON.stringify(frame));",{mode:0o700});
  const entry: Entry = {id:"claude",label:"fixture",command,installed:true,transport:"claude-cli",models:[],
    capabilities:{nativeCompact:false,mcp:true,loadSession:true,cancel:true}};
  const published: string[] = [];
  const runner = new ClaudeCliRunner(entry,root,root,m => {
    const update = m.params?.update;
    if (update?.sessionUpdate === "agent_message_chunk") published.push(update.content.text);
  }, () => {});
  const servers = [{name:"fixture",type:"http",url:"http://fixture.invalid/mcp",headers:[{name:"Authorization",value:"Bearer " + opaque}]}];
  runner.setManagedMcpServers(servers);
  const session = await runner.call("session/new", {cwd:root,mcpServers:servers});
  await runner.call("session/prompt",{sessionId:session.sessionId,prompt:[{text:"fixture"}]},2000);
  expect(published.join("")).toBe("正常开头 " + opaque + " 正常结尾 星!");
  expect(published.join("")).not.toContain("[REDACTED]");
});

it("F-004/F18: ACP keeps ordinary text unredacted while entry > managed > builtin and duplicate warnings stay safe", async () => {
  const root = tmp(), script = path.join(root,"agent.cjs");
  const callsFile = path.join(root,"servers.json");
  function mockAgent(outputFile: string, value: string) {
    const fs = require("node:fs") as typeof import("node:fs");
    const send = (m: object) => console.log(JSON.stringify(m));
    require("node:readline").createInterface({input:process.stdin}).on("line", (line: string) => {
      const {id,method,params} = JSON.parse(line);
      const reply = (result: object) => send({id,result});
      if (method === "initialize") return reply({protocolVersion:1,agentCapabilities:{}});
      if (method === "session/new") {
        fs.writeFileSync(outputFile, JSON.stringify(params.mcpServers.map(({name,command}: {name:string;command:string}) => ({name,command}))));
        return reply({sessionId:"synthetic"});
      }
      if (method === "session/prompt") {
        const update = (u: object) => send({method:"session/update",params:{sessionId:params.sessionId,update:u}});
        update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"before " + value.slice(0,10)}});
        update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:value.slice(10) + " after"}});
        update({sessionUpdate:"tool_call",toolCallId:"tool",title:"safe",rawOutput:{result:value}});
        return reply({stopReason:"end_turn"});
      }
      return reply({});
    });
  }
  fs.writeFileSync(script,"("+mockAgent.toString()+")("+JSON.stringify(callsFile)+","+JSON.stringify(opaque)+");");
  const entries: Entry[] = [{id:"mock",label:"fixture",command:process.execPath,args:[script],installed:true,models:[],
    mcpServers:[stdio("triple","entry-wins")],capabilities:{nativeCompact:false,mcp:true,loadSession:true,cancel:true}}];
  const warn = vi.spyOn(console,"warn").mockImplementation(() => {});
  const f = await fixture({entries,mcpServers:[stdio("triple","builtin-loses"),stdio("double","builtin-loses"),stdio("builtin","builtin-kept")]});
  await f.client.createMcpConnection({name:"triple",enabled:true,transport:{type:"stdio",command:"managed-loses",env:{SYN_FIXTURE:opaque}}});
  await f.client.createMcpConnection({name:"double",enabled:true,transport:{type:"stdio",command:"managed-wins",env:{SYN_FIXTURE:opaque}}});
  const events = vi.spyOn(EventBus.prototype,"emit");
  const {threadId} = await f.thread();
  await f.message(threadId,"fixture");
  const detail = await f.done(threadId);
  expect(JSON.parse(fs.readFileSync(callsFile,"utf8"))).toEqual([
    {name:"triple",command:"entry-wins"},{name:"double",command:"managed-wins"},{name:"builtin",command:"builtin-kept"},
  ]);
  expect(warn.mock.calls.flat().filter(s => String(s).startsWith("MCP duplicate"))).toEqual([
    'MCP duplicate "triple": kept entry, ignored managed',
    'MCP duplicate "triple": kept entry, ignored builtin',
    'MCP duplicate "double": kept managed, ignored builtin',
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(opaque);
  expect(detail.items).toEqual(expect.arrayContaining([
    expect.objectContaining({type:"assistant",text:"before " + opaque + " after"}),
    expect.objectContaining({type:"tool_call",rawOutput:{result:opaque}}),
  ]));
  const journal = fs.readFileSync(path.join(f.dataDir,"threads",threadId+".jsonl"),"utf8");
  expect(journal).toContain("before " + opaque + " after");
  const deltas = events.mock.calls.flatMap(([event]) => event.type === "assistant-delta" && event.threadId === threadId ? [event.delta] : []);
  expect(deltas.join("")).toBe("before " + opaque + " after");
});

it.each([
  ["own", "http://nonlocal.invalid:3460"],
  ["own", "http://127.0.0.1:17460"],
] as const)("F22: %s rejects local admin for upstream %s", async (mode, url) => {
  const root = tmp();
  vi.stubEnv("SYN_OWN_GATEWAY_URL", url);
  const control = new GatewayService({dataDir:root,magpieConfigDir:root,machine,backend:mode,claudeStatusProvider:()=>({loggedIn:false})});
  const f = await fixture({gatewayService:control});
  const fetcher = globalThis.fetch;
  const quotas = vi.fn(() => Response.json({at:"fixture upstream",machine,sources:[]}));
  vi.spyOn(globalThis,"fetch").mockImplementation(async (input, init) =>
    String(input) === url+"/api/quotas" ? quotas() : fetcher(input, init));
  expect((await control.getQuotas(true)).at).toBe("fixture upstream");
  expect(quotas).toHaveBeenCalledTimes(1);
  await expect(f.client.gatewayAccountDelete({agent:"codex",email:"fixture@example.test"})).rejects.toMatchObject({status:409,message:expect.stringContaining(url)});
  await expect(f.client.gatewayAccountPool({agent:"codex",email:"fixture@example.test",poolRemoved:true})).rejects.toMatchObject({status:409});
  expect(control.accountAdminTarget).toBe(url);
});

it("F22: native deletion binds the authenticated gavel to storage identity", async () => {
  const root = tmp(), url = "http://127.0.0.1:17460", storageId = randomUUID();
  vi.stubEnv("SYN_OWN_GATEWAY_URL", url);
  fs.mkdirSync(path.join(root,"account-gateway"));
  fs.writeFileSync(path.join(root,"account-gateway/storage-id.json"),JSON.stringify({storageId}),{mode:0o600});
  const control = new GatewayService({dataDir:root,magpieConfigDir:root,machine,backend:"own",claudeStatusProvider:()=>({loggedIn:false})});
  const f = await fixture({gatewayService:control});
  const fetcher = globalThis.fetch;
  const input = {agent:"codex",email:"fixture@example.test"};
  let identity = storageId, deleted = 0;
  vi.spyOn(globalThis,"fetch").mockImplementation(async (address, init) => {
    if (!String(address).startsWith(url + "/")) return fetcher(address,init);
    if (String(address).endsWith("/status")) return Response.json({ok:true,port:17460,storageId:identity});
    if (String(address).endsWith("/api/accounts")) return Response.json({accounts:[{provider:input.agent,accountId:input.email,storage:"vault",renewalOwner:"syn-gateway",on:false}]});
    if (init?.method === "DELETE") { expect(new Headers(init.headers).get("x-syn-storage-id")).toBe(identity); deleted++; return Response.json({ok:true}); }
    return new Response(null,{status:404});
  });
  const ask = () => f.client.gatewayAccountDelete(input).then(() => {throw Error("missing ticket");}, e => e.ticket as GavelTicket);
  const ticket = await ask();
  expect(control.accountGateway?.usesLocalAccountStore).toBe(true);
  expect(ticket.summary).toContain(control.accountAdminTarget);
  expect(JSON.parse(ticket.argsPreview).bind).toEqual({poolRemoved:true,target:control.accountAdminTarget});
  // v0.3.13 explicit two-step mode so identity drift before withGavelTicket retry is tested
  await f.client.confirmGavelTicket(ticket.id, { autoExecute: false });
  identity = randomUUID();
  await expect(f.client.withGavelTicket(ticket.id).gatewayAccountDelete(input)).rejects.toMatchObject({code:"GAVEL_INVALID"});
  expect(deleted).toBe(0);
  expect(control.accountGateway?.usesLocalAccountStore).toBe(false);
  const retry = await ask();
  await f.client.confirmGavelTicket(retry.id, { autoExecute: false });
  await expect(f.client.withGavelTicket(retry.id).gatewayAccountDelete(input)).resolves.toMatchObject({ok:true});
  expect(deleted).toBe(1);
});

it("F13: a timed-out refresh and its deduplicated caller share one complete durable audit", async () => {
  const gate = deferred();
  const writes: ReturnType<MarkdownStore["writeDoc"]>[] = [];
  vi.spyOn(DailySummaryService.prototype,"runDailySummary").mockImplementation(async function(this: DailySummaryService) {
    await gate.wait;
    const store = this.pipeline.store;
    writes.push(store.writeDoc("a.md","alpha",info));
    writes.push(store.applyBatchChanges([{relPath:"a.md",content:"alpha 2"},{relPath:"b.md",content:"beta"}],info));
    return {date:"2026-01-01",updatedAt:new Date().toISOString(),coverageStatus:"full",relPath:"b.md"};
  });
  const token = randomUUID();
  const f = await fixture({authToken:token,memoryJobWaitMs:10});
  try {
    const response = await fetch(f.url+"/api/overview/refresh",{method:"POST",headers:{authorization:"Bearer " + token}});
    expect(response.status).toBe(202);
    const {jobId, receipt} = await response.json();
    expect(receipt).toMatchObject({jobId,status:"accepted"});
    await expect(f.client.refreshOverview()).resolves.toMatchObject({jobId,status:"running",deduplicated:true});
    await expect(f.client.invokeCapability("refresh_overview")).resolves.toMatchObject({result:{jobId,receipt:{jobId,status:"accepted"}}});
    expect(jobAudits(f.dataDir,jobId)).toEqual([]);
    gate.release();
    await expect.poll(() => jobAudits(f.dataDir,jobId)).toMatchObject([{auditId:jobId,target:"kb:a.md,b.md",undoable:true}]);
    const [record] = jobAudits(f.dataDir,jobId);
    expect(record).toMatchObject({...kbVersions(writes),undoSpec:{changeIds:writes.map(w=>w.changeId)}});
    await f.restart();
    expect(jobAudits(f.dataDir,jobId)).toEqual([record]);
  } finally {gate.release();}
});

it("F13: archive does not auto-distill and explicit distill records the write without an HTTP waiter", async () => {
  const f = await fixture({distillModelRunner:{runPrompt:async () => emptyExtraction}});
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(new Date(2026,10,29,12));
  const generated = await f.thread();
  const threadId = "12345674-aaaa-4000-8000-aaaaaaaaaaaa";
  const db = new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"));
  try { db.prepare("UPDATE threads SET thread_id=? WHERE thread_id=?").run(threadId, generated.threadId); }
  finally { db.close(); }
  const oldName = "沉淀/2026-11-29-12345674.md";
  expect(redactSecrets(oldName)).toBe(oldName);
  await f.message(threadId,"archive fixture");
  await f.done(threadId);
  await f.client.updateThread(threadId,{archived:true});
  expect((await f.client.listJobs()).filter(j=>j.kind==="memory.distill")).toHaveLength(0);
  await f.client.distillThread(threadId);
  await expect.poll(async () => {
    const job = (await f.client.listJobs()).find(j=>j.kind==="memory.distill");
    return {status:job?.status, lastError:job?.lastError};
  }).toEqual({status:"completed",lastError:undefined});
  const job = (await f.client.listJobs()).find(j=>j.kind==="memory.distill")!;
  const memory = new MarkdownStore(f.dataDir,path.join(f.dataDir,"kb-sandbox"));
  // v0.2.7.1: memory.distill converges to read-only (no background auto-write to local-distill or KB)
  expect(memory.readOptional("本机沉淀/2026-11-29-t12345674.md")).toBeNull();
  expect(fs.existsSync(path.join(f.dataDir,"kb-sandbox","沉淀"))).toBe(false);
  expect(fs.existsSync(path.join(f.dataDir,"modules/memory/distill/2026-11-29-t12345674.md"))).toBe(false);
  expect(jobAudits(f.dataDir,job.id)).toMatchObject([{caller:"legacy",capabilityId:"distill_thread",status:"ok"}]);
});

it("F13: a restarted worker audits earlier commits plus resumed writes even if it fails partway", async () => {
  const start = vi.spyOn(JobQueue.prototype,"start");
  const firstBatch = deferred(), finishFirst = deferred();
  let runs = 0;
  const writes: ReturnType<MarkdownStore["writeDoc"]>[] = [];
  vi.spyOn(DailySummaryService.prototype,"runDailySummary").mockImplementation(async function(this: DailySummaryService) {
    if (++runs === 1) {
      writes.push(this.pipeline.store.writeDoc("first.md","first batch",info));
      firstBatch.release();
      await finishFirst.wait;
    } else writes.push(this.pipeline.store.writeDoc("second.md","second batch",info));
    throw Error("fixture stopped after commit");
  });
  const f = await fixture({memoryJobWaitMs:10});
  let jobId: string;
  try {
    ({jobId} = await f.client.refreshOverview() as {jobId:string});
    await firstBatch.wait;
    expect(jobAudits(f.dataDir,jobId)).toEqual([]);
  } finally {finishFirst.release();}
  await f.restart(() => {
    // Model a process lost after the first transaction, before job status persisted.
    const file = path.join(f.dataDir,"modules/jobs/jobs.json");
    const rows: BackgroundJob[] = JSON.parse(fs.readFileSync(file,"utf8"));
    Object.assign(rows.find(row=>row.id===jobId)!,{status:"running",attempts:1,maxAttempts:2,workerBootId:"old-boot",nextRunAt:0});
    fs.writeFileSync(file,JSON.stringify(rows));
  });
  await expect.poll(async () => (await f.client.listJobs()).find(j=>j.id===jobId)?.status).toBe("dead");
  expect(writes).toHaveLength(2);
  await expect.poll(() => jobAudits(f.dataDir,jobId)).toMatchObject([{
    ...kbVersions(writes),auditId:jobId,target:"kb:first.md,second.md",undoable:true,
    paramsPreview:{jobId,jobStatus:"dead"},undoSpec:{changeIds:writes.map(w=>w.changeId)},
  }]);
  const queue = start.mock.contexts.at(-1) as JobQueue;
  await queue.tick(); await queue.tick();
  expect(jobAudits(f.dataDir,jobId)).toHaveLength(1);
  await f.client.undoAudit(jobId);
  const memory = new MarkdownStore(f.dataDir,path.join(f.dataDir,"kb-sandbox"));
  expect(memory.readOptional("first.md")).toBeNull();
  expect(memory.readOptional("second.md")).toBeNull();
});

it("F23: a damaged job write manifest does not block other jobs or a later audit", async () => {
  const start = vi.spyOn(JobQueue.prototype,"start");
  const warn = vi.spyOn(console,"warn").mockImplementation(() => {});
  const f = await fixture();
  const queue = start.mock.contexts.at(-1) as JobQueue;
  const broken = queue.enqueue({kind:"memory.distill",dedupeKey:"broken-memory"}).job;
  const healthy = queue.enqueue({kind:"overview.refresh",dedupeKey:"healthy-memory",payload:{auditCompletion:true}}).job;
  const other = queue.enqueue({kind:"fixture.other",dedupeKey:"unrelated"}).job;
  const file = path.join(f.dataDir,"modules/jobs/jobs.json");
  const rows: BackgroundJob[] = JSON.parse(fs.readFileSync(file,"utf8"));
  for (const row of rows) if (row.id !== other.id) row.status = "completed";
  fs.writeFileSync(file,JSON.stringify(rows));
  const manifests = path.join(f.dataDir,"kb-sandbox/.syn-memory/jobs");
  fs.mkdirSync(manifests,{recursive:true});
  fs.writeFileSync(path.join(manifests,broken.id+".json"),"{broken manifest");
  const run = vi.fn();
  queue.registerHandler(other.kind,run);
  await queue.tick();
  expect(run).toHaveBeenCalledTimes(1);
  expect(queue.get(other.id)?.status).toBe("completed");
  expect(jobAudits(f.dataDir,broken.id)).toEqual([]);
  expect(jobAudits(f.dataDir,healthy.id)).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken.id));
});

it("F23: even when the audit job-list read fails, tick still calls the queue", async () => {
  const start = vi.spyOn(JobQueue.prototype,"start");
  const warn = vi.spyOn(console,"warn").mockImplementation(() => {});
  const f = await fixture();
  const queue = start.mock.contexts.at(-1) as JobQueue;
  const {job} = queue.enqueue({kind:"fixture.other",dedupeKey:"unrelated"});
  const run = vi.fn();
  queue.registerHandler(job.kind,run);
  vi.spyOn(queue,"list").mockImplementationOnce(() => {throw Error("damaged job list read");});
  await queue.tick();
  expect(run).toHaveBeenCalledTimes(1);
  expect(queue.get(job.id)?.status).toBe("completed");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("无法读取任务列表"));
});

it("F40: governance undo emits one inverse receipt; repeats and no-op rollback don't log mutations", async () => {
  const f = await fixture();
  const memory = new MarkdownStore(f.dataDir,path.join(f.dataDir,"kb-sandbox"));
  const first = memory.writeDoc("a.md","old",info);
  const second = memory.applyBatchChanges([{relPath:"a.md",content:"new"},{relPath:"b.md",content:"new file"}],info);
  const audit = new AuditStore(f.dataDir);
  const record = (changeId: string) => audit.record({moduleId:"memory",capabilityId:"test",caller:"test",summary:"change",
    undoSpec:{kind:"kb-revert",changeId}});
  const {auditId} = record(second.changeId);
  const undo = (id: string) => f.client.request("/api/governance/audit/"+id+"/undo",z.object({written:z.boolean(),receipt:z.object({auditId:z.string()}).optional()}),{method:"POST"});
  const done = await undo(auditId);
  expect(done.written).toBe(true);
  const versions = kbVersions([second]);
  expect(audit.list().filter(a=>a.capabilityId==="governance.undo" || a.capabilityId==="undo_action")).toMatchObject([{
    auditId:done.receipt!.auditId,paramsPreview:{auditId},target:"kb:a.md,b.md",
    beforeVersion:versions.afterVersion,afterVersion:versions.beforeVersion,
  }]);
  const count = audit.list().length;
  expect(await undo(auditId)).toEqual({...done,written:false});
  expect(audit.list()).toHaveLength(count);
  expect(memory.readOptional("a.md")).toBe("old");
  expect(memory.readOptional("b.md")).toBeNull();
  memory.revertChange(first.changeId);
  const old = record(first.changeId);
  expect(await undo(old.auditId)).toEqual({written:false});
  const history = await f.client.request("/api/memory/history/"+first.changeId+"/revert",z.object({written:z.boolean()}),{method:"POST"});
  expect(history.written).toBe(false);
  expect(audit.list()).toHaveLength(count+1);
});

const sockets = vi.hoisted(() => ({status: undefined as ((status: "online" | "offline" | "reconnecting")=>void) | undefined}));
vi.mock("../src/shared/remoteClient", async load => ({
  ...await load<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class {
    constructor(_client: unknown, handlers: {onStatusChange: typeof sockets.status}) { sockets.status = handlers.onStatusChange; }
    start() {}
  },
}));
const config = {nodeId:"frontend",label:"Fixture",baseUrl:"http://frontend.invalid",token:"",isLocal:false};
async function frontend() {
  vi.stubGlobal("window", {synDesktop:{getBootstrap:async()=>({nodes:[config]})}});
  const wb = await import("../src/renderer/store/workbenchStore");
  await wb.bootstrap();
  wb.useWorkbench.setState({nodes:{[config.nodeId]:{config,status:"online"}},gavelOutcomes:{}});
  delete window.synDesktop;
  return wb;
}
it.each(["confirmed", "rejected", "expired", "network", "hung", "disconnect", "abort-one"] as const)(
  "F19: concurrent waits settle on %s and never retry a ticket twice", async outcome => {
    const wb = await frontend();
    const ticket: GavelTicket = {id: randomUUID(), capabilityId:"fixture", caller:"desktop", category:"destructive_delete",
      argsDigest:"fixture", summary:"test",argsPreview:"{}",status:"pending",createdAt:Date.now(),expiresAt:Date.now()+60000};
    let retries = 0, lookups = 0;
    const signal = new AbortController();
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      if (url.pathname.startsWith("/api/gavel/")) {
        lookups++;
        if (outcome === "expired") return Response.json({...ticket,status:"expired"});
        if (outcome === "hung") return new Promise<Response>(() => {});
        throw Error("offline fixture");
      }
      if (new Headers(init.headers).has("X-Gavel-Ticket")) {retries++; return Response.json({ok:true});}
      return Response.json({code:"GAVEL_REQUIRED",ticket},{status:428});
    });
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
    const remote = wb.governanceClient(config.nodeId);
    const first = remote.request("/api/fixture",z.object({ok:z.boolean()}),{method:"POST",signal:signal.signal});
    const second = remote.request("/api/fixture",z.object({ok:z.boolean()}),{method:"POST"});
    const all = Promise.allSettled([first,second]);
    await vi.advanceTimersByTimeAsync(0);
    expect(wb.awaitingGavel(config.nodeId,ticket.id)).toBe(true);
    if (outcome === "network" || outcome === "hung" || outcome === "expired") await vi.advanceTimersByTimeAsync(65001);
    else if (outcome === "disconnect") sockets.status?.("reconnecting");
    else {
      if (outcome === "abort-one") {
        signal.abort();
        expect(wb.awaitingGavel(config.nodeId,ticket.id)).toBe(true);
      }
      wb.applyWorkbenchEvent(config.nodeId,{type:"gavel-resolved",ticket:{...ticket,status:outcome === "rejected" ? "rejected" : "confirmed"}});
    }
    const result = await all;
    expect(wb.awaitingGavel(config.nodeId,ticket.id)).toBe(false);
    if (outcome === "confirmed" || outcome === "abort-one") {
      expect(retries).toBe(1);
      expect(result.filter(r=>r.status==="fulfilled")).toEqual([{status:"fulfilled",value:{ok:true}}]);
      expect(result.filter(r=>r.status==="rejected")).toMatchObject([{reason:{message:outcome === "confirmed" ? expect.stringContaining("未再次提交") : "操作已中断"}}]);
      // A late waiter observing the same cached confirmation must not claim the ticket again.
      await expect(remote.request("/api/fixture",z.object({ok:z.boolean()}),{method:"POST"})).rejects.toThrow("未再次提交");
      expect(retries).toBe(1);
    } else {
      expect(retries).toBe(0);
      const message = {network:"暂时无法核对确认状态",hung:"暂时无法核对确认状态",expired:"确认已超时",disconnect:"操作已中断",rejected:"已拒绝"}[outcome];
      expect(result).toEqual(Array.from({length:2},()=>({status:"rejected",reason:expect.objectContaining({message:expect.stringContaining(message)})})));
      if (outcome === "network" || outcome === "hung" || outcome === "expired") expect(lookups).toBe(1);
    }
  },
);

it("F25: the focus is cleared only after the last waiter aborts", async () => {
  const wb = await frontend();
  const ticket: GavelTicket = {id:randomUUID(), capabilityId:"fixture", caller:"desktop", category:"destructive_delete",
    argsDigest:"fixture", summary:"test", argsPreview:"{}", status:"pending", createdAt:Date.now(), expiresAt:Date.now()+60000};
  vi.stubGlobal("fetch", async () => Response.json({code:"GAVEL_REQUIRED",ticket},{status:428}));
  const remote = wb.governanceClient(config.nodeId);
  const controllers = [new AbortController(),new AbortController()];
  const result = controllers.map(c => remote.request("/api/fixture",z.unknown(),{method:"POST",signal:c.signal})
    .then(() => "unexpected success", (e: Error) => e.message));
  const focus = {nodeId:config.nodeId,ticketId:ticket.id};
  await vi.waitFor(() => expect(wb.useWorkbench.getState().focusedGavel).toEqual(focus));
  controllers[0].abort();
  expect(await result[0]).toBe("操作已中断");
  expect(wb.awaitingGavel(config.nodeId,ticket.id)).toBe(true);
  expect(wb.useWorkbench.getState().focusedGavel).toEqual(focus);
  controllers[1].abort();
  expect(await result[1]).toBe("操作已中断");
  expect(wb.awaitingGavel(config.nodeId,ticket.id)).toBe(false);
  expect(wb.useWorkbench.getState().focusedGavel).toBeUndefined();
});

it("F45: trace cursor excludes old 428s and survives ring wrap", async () => {
  // Import after installing a window, retaining the getters if another UI case
  // has already bootstrapped this module in the same test file.
  const win = {synDesktop:{httpRequest:vi.fn().mockResolvedValueOnce({status:428,bodyText:"{}"}).mockResolvedValue({status:200,bodyText:"{}"})}};
  vi.stubGlobal("window",win);
  vi.resetModules();
  const {desktopFetch} = await import("../src/renderer/store/workbenchStore");
  expect(window.__synHttpTraceMeta?.nextSeq).toBe(1);
  await desktopFetch("http://frontend.invalid/api/old");
  const cursor = window.__synHttpTraceMeta!.nextSeq;
  for (let i=0;i<499;i++) await desktopFetch("http://frontend.invalid/api/new");
  expect(window.__synHttpTrace).toHaveLength(500);
  expect(window.__synHttpTrace?.filter(row=>row.seq>=cursor && row.status===428)).toEqual([]);
  for (let i=0;i<3;i++) await desktopFetch("http://frontend.invalid/api/new");
  const trace = window.__synHttpTrace!;
  expect(trace).toHaveLength(500);
  expect(trace.map(row=>row.seq)).toEqual(Array.from({length:500},(_,i)=>i+4));
  expect(window.__synHttpTraceMeta).toEqual({nextSeq:504,nextRequestSeq:504});
});

it("redeems enabled account deletion once for a matching consumed ticket and storage", async () => {
  const {GavelGate, digestArgs} = await import("../src/kernel/gavelGate");
  const gate = new GavelGate(tmp());
  const input = {agent:"codex",email:"fixture@example.test"};
  const target = "http://127.0.0.1:17460 · storageId=" + randomUUID();
  const args = {input, bind:{poolRemoved:true,target}};
  const ticket = gate.requestTicket({capabilityId:"gateway_account_delete", caller:"desktop",
    category:"destructive_delete", summary:"将同时移出号池", args});
  const redeem = (address=target) => gate.redeemConsumedAccountDelete(ticket.id,input,address);
  expect(()=>redeem()).toThrow();
  gate.confirmTicket(ticket.id);
  expect(()=>redeem()).toThrow();
  gate.consumeConfirmedTicket(ticket.id, {capabilityId:ticket.capabilityId, argsDigest:digestArgs(args)});
  expect(()=>redeem(target+"other")).toThrow();
  redeem();
  expect(()=>redeem()).toThrow();
});
