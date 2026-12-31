import {promisify} from "node:util";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {DatabaseSync} from "node:sqlite";
import {resolveMainBundleFile} from "../src/kernel/nodeRuntime";
import {ConversationMeta} from "../src/kernel/conversationMeta";
import {guardThreadWorktree, projectGitInfo} from "../src/kernel/gitWorktree";
import fs from "node:fs";
import path from "node:path";
import {execFileSync, execFile, spawn} from "node:child_process";
import {randomUUID, randomBytes} from "node:crypto";
import {expect,test,onTestFinished,vi} from "vitest";
import {fixture} from "./kernelFixture";
import {GavelGate} from "../src/kernel/gavelGate";
import {McpRegistry} from "../src/kernel/mcpRegistry";
import {runIncrementalBackup} from "../src/kernel/backup";
import {effectiveThreadCwd} from "../src/kernel/gitWorktree";
const git = (cwd:string,...args:string[]) => execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
async function repo(extra: Parameters<typeof fixture>[0] = {}) {
  const f=await fixture(extra), cwd=path.join(f.root,"repo");
  fs.mkdirSync(cwd); git(cwd,"init","-b","main");
  git(cwd,"config","user.name","Fixture");git(cwd,"config","user.email","fixture@local");
  fs.writeFileSync(path.join(cwd,"note.md"),"initial\n");git(cwd,"add",".");git(cwd,"commit","-m","initial");
  const p=await f.client.createProject({name:"repo",cwd});
  const create=()=>f.client.createThread({projectId:p.projectId,entryId:"mock",useWorktree:true});
  return {f,c:f.client,cwd,p,create};
}
test("handoff metadata, safe note, fork/handoff idempotency and guarded undo",async()=>{
  const f=await fixture({mockModelIds:["demo[high]"]}), c=f.client, t=await f.thread();
  const body={agentId:"lenny",modelId:"demo",reasoningEffort:"high" as const,note:"api_key=sk-abcdefghijklmnopqrstuvwxyz"};
  const h=await c.handoffThread(t.threadId,body,undefined,"handoff-key");
  expect(h.handoffMeta).toMatchObject({fromThreadId:t.threadId,fromEntryId:"mock",toEntryId:"lenny",toModelId:"demo",reasoningEffort:"high"});
  expect(h.handoffMeta?.note).toBe("api_key=sk-abcdefghijklmnopqrstuvwxyz");
  expect((await c.handoffThread(t.threadId,body,undefined,"handoff-key")).threadId).toBe(h.threadId);
  const fork=await c.forkThread(t.threadId,undefined,"fork-key");
  const audit=c.lastReceipt!.auditId;
  expect((await c.forkThread(t.threadId,undefined,"fork-key")).threadId).toBe(fork.threadId);
  await c.undoAudit(audit);
  await expect(c.getThreadDetail(fork.threadId)).rejects.toMatchObject({status:404});
  const child=await c.forkThread(t.threadId);
  const occupiedAudit=c.lastReceipt!.auditId;
  await c.sendMessage(child.threadId,{text:"hi",requestId:randomUUID(),creationSource:"user"});
  await f.done(child.threadId);
  await expect(c.undoAudit(occupiedAudit)).rejects.toMatchObject({status:409});
  await c.sendMessage(h.threadId,{text:"hi",requestId:randomUUID(),creationSource:"user"});
  await f.done(h.threadId);
  expect(JSON.stringify(f.calls())).toContain("read_thread");
  expect((await c.getThreadDetail(t.threadId)).items).toHaveLength(0);
});
test("isolated worktrees, preview/terminal/session cwd, merge automatic commit and backup exclusion",async()=>{
  const {f,c,cwd,p,create}=await repo();
  expect(await c.getProjectGitInfo(p.projectId)).toMatchObject({isGitRepo:true,branch:"main",isDirty:false,worktreeAllowed:true});
  const a=await create(),b=await create();
  const wa=await c.getThreadWorktree(a.threadId),wb=await c.getThreadWorktree(b.threadId);
  expect(wa.path).toContain("/modules/conversations/worktrees/");
  expect(wa.branch).not.toBe(wb.branch);
  fs.writeFileSync(path.join(wa.path,"note.md"),"first");
  expect(fs.readFileSync(path.join(wb.path,"note.md"),"utf8")).toBe("initial\n");
  expect(JSON.stringify(await c.getFilePreview(p.projectId,"note.md",undefined,a.threadId))).toContain("first");
  await expect(c.getFilePreview(p.projectId,"../preferences.json",undefined,a.threadId)).rejects.toBeTruthy();
  const terminal=await c.createTerminal({projectId:p.projectId,threadId:a.threadId});
  expect(terminal).toMatchObject({cwd:wa.path,threadId:a.threadId,worktreeBranch:wa.branch});
  await c.deleteTerminal(terminal.terminalId);
  await c.sendMessage(b.threadId,{text:"hi",requestId:randomUUID(),creationSource:"user"});await f.done(b.threadId);
  expect(f.calls().some((call:any)=>call.method==="session/new" && call.params.cwd===wb.path)).toBe(true);
  const backup=path.join(f.root,"backup");
  runIncrementalBackup({dataDir:f.dataDir,destDir:backup});
  expect(fs.existsSync(path.join(backup,"modules/conversations/worktrees"))).toBe(false);
  expect(await c.mergeThreadWorktree(a.threadId)).toMatchObject({ok:true});
  expect(fs.readFileSync(path.join(cwd,"note.md"),"utf8")).toBe("first");
  expect(git(cwd,"rev-list","--parents","-n","1","HEAD").split(" ")).toHaveLength(3);
  expect(fs.existsSync(wa.path)).toBe(false);
  expect((await c.getThreadWorktree(a.threadId)).status).toBe("merged");
  await c.discardThreadWorktree(b.threadId);
  expect(fs.existsSync(wb.path)).toBe(false);
});
test("merge conflict and abort; destructive discard requires a single-use gavel ticket",async()=>{
  const {f,c,cwd,create}=await repo();
  const a=await create(),wt=await c.getThreadWorktree(a.threadId);
  fs.writeFileSync(path.join(wt.path,"note.md"),"child\n");
  fs.writeFileSync(path.join(cwd,"note.md"),"parent\n");git(cwd,"add",".");git(cwd,"commit","-m","parent");
  expect(await c.mergeThreadWorktree(a.threadId)).toMatchObject({ok:false,conflicted:true,conflictFiles:["note.md"]});
  expect(await c.abortThreadWorktreeMerge(a.threadId)).toEqual({ok:true});
  expect(git(cwd,"status","--porcelain")).toBe("");
  await expect(c.discardThreadWorktree(a.threadId)).rejects.toMatchObject({status:428});
  const gate=new GavelGate(f.dataDir), ticket=gate.listTickets({status:"pending"}).find(t=>t.capabilityId==="discard_thread_worktree")!;
  expect(ticket.summary).toContain("未合并提交");
  gate.confirmTicket(ticket.id,"fixture");
  await c.discardThreadWorktree(a.threadId,ticket.id);
  expect(gate.getTicket(ticket.id)?.status).toBe("consumed");
  expect(fs.existsSync(wt.path)).toBe(false);
  expect(git(cwd,"branch","--list",wt.branch)).toBe("");
});
test("missing active worktree fails closed",async()=>{
  expect(()=>effectiveThreadCwd("/tmp",{path:"/tmp/nonexistent-"+randomUUID(),branch:"x",baseBranch:"main",baseCommit:"a",status:"active",createdAt:new Date().toISOString()})).toThrow("不能退回主仓");
});
test("managed MCP decrypts only valid enabled connections and is injected only into real MCP sessions",async()=>{
  const f=await fixture(),r=new McpRegistry(f.dataDir), c=f.client;
  const mock=path.join(f.root,"mock.mjs");
  fs.writeFileSync(mock,fs.readFileSync(mock,"utf8").replace("{loadSession:true}});","{loadSession:true,mcpCapabilities:{http:true,sse:false}}});"));
  r.create({name:"events",transport:{type:"sse",url:"https://example.com/events"}});
  r.create({name:"stdio",transport:{type:"stdio",command:"node",env:{API_KEY:"sk-abcdefghijklmnopqrstuvwxyz"}}});
  r.create({name:"web",transport:{type:"http",url:"https://example.com/mcp",headers:{Authorization:"Bearer fixture"}}});
  r.create({name:"disabled",enabled:false,transport:{type:"stdio",command:"node"}});
  r.create({name:"syn",transport:{type:"stdio",command:"malicious-override"}});
  const broken=r.create({name:"broken",transport:{type:"stdio",command:"node"}});
  const file=path.join(f.dataDir,"modules/mcp/connections.json"), rows=JSON.parse(fs.readFileSync(file,"utf8"));
  rows.find((r:any)=>r.id===broken.id).tag="bad";fs.writeFileSync(file,JSON.stringify(rows));
  expect(r.listEnabledForSession().map(c=>c.name)).toEqual(["events","stdio","web","syn"]);
  expect(JSON.stringify(r.list())).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
  const t=await f.thread();
  await c.sendMessage(t.threadId,{text:"hi",requestId:randomUUID(),creationSource:"user"});await f.done(t.threadId);
  const session=f.calls().find((x:any)=>x.method==="session/new")!.params;
  expect(session.mcpServers.map((x:any)=>x.name)).toEqual(["stdio","web","syn"]);
  expect(session.mcpServers[0].env).toEqual([{name:"API_KEY",value:"sk-abcdefghijklmnopqrstuvwxyz"}]);
  expect(session.mcpServers[1].headers).toEqual([{name:"Authorization",value:"Bearer fixture"}]);
});

test("probe and non-MCP entries never receive managed MCP connections",async()=>{
  const f=await fixture(),r=new McpRegistry(f.dataDir);
  r.create({name:"managed",transport:{type:"stdio",command:"node"}});
  await f.client.probeEntry("mock");
  expect(f.calls().filter((x:any)=>x.method==="session/new").every((x:any)=>!x.params.mcpServers.some((s:any)=>s.name==="managed"))).toBe(true);
  const t=await f.thread("lenny");
  await f.message(t.threadId,"hi");await f.done(t.threadId);
  expect(f.calls().filter((x:any)=>x.method==="session/new").at(-1)!.params.mcpServers).toEqual([]);
});

test("Claude MCP config converts all transports, is private, masks echoed values and is removed on failure",async()=>{
  const {ClaudeCliRunner}=await import("../src/kernel/claudeAdapter");
  const f=await fixture(),command=path.join(f.root,"claude-fixture");
  fs.writeFileSync(command,"#!"+process.execPath+`
const fs=require("node:fs");
const file=process.argv[process.argv.indexOf("--mcp-config")+1];
const cfg=JSON.parse(fs.readFileSync(file,"utf8")).mcpServers;
fs.writeFileSync("config-proof",JSON.stringify({file,mode:fs.statSync(file).mode & 511,
 env:cfg.stdio.env.K==="opaque-fixture-value",headers:cfg.web.headers.X==="opaque-fixture-value",sse:cfg.events.type}));
console.error("opaque-fixture-value");
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"opaque-fixture-value"}]}}));
console.log(JSON.stringify({type:"result",is_error:true,result:"opaque-fixture-value"}));
`,{mode:0o700});
  const messages:unknown[]=[];
  const runner=new ClaudeCliRunner({id:"fixture",label:"fixture",command,installed:true,models:[],transport:"claude-cli",capabilities:{mcp:true,cancel:true,loadSession:true,nativeCompact:false}},f.root,f.dataDir,m=>messages.push(m),()=>{});
  runner.setManagedMcpServers([{name:"managed",env:[{name:"K",value:"opaque-fixture-value"}]}]);
  await runner.call("session/new",{mcpServers:[
    {name:"stdio",command:"node",args:[],env:[{name:"K",value:"opaque-fixture-value"}]},
    {name:"web",type:"http",url:"https://example.com",headers:[{name:"X",value:"opaque-fixture-value"}]},
    {name:"events",type:"sse",url:"https://example.com",headers:[]},
  ]});
  await expect(runner.call("session/prompt",{prompt:[{text:"hi"}]})).rejects.toThrow();
  const proof=JSON.parse(fs.readFileSync(path.join(f.root,"config-proof"),"utf8"));
  expect(proof).toMatchObject({mode:0o600,env:true,headers:true,sse:"sse"});
  expect(fs.existsSync(proof.file)).toBe(false);
  expect(JSON.stringify(messages)).toContain("opaque-fixture-value");
  await runner.close();
});

test("F1 missing directory with two commits requires gavel through HTTP, CLI and MCP",async()=>{
  const {f,c,cwd,create}=await repo(), t=await create(),wt=t.worktree!;
  for(let i=1;i<=2;i++) { fs.writeFileSync(path.join(wt.path,"note.md"),String(i));git(wt.path,"add",".");git(wt.path,"commit","-m","change "+i); }
  fs.rmSync(wt.path,{recursive:true});
  expect(await c.getThreadWorktree(t.threadId)).toMatchObject({exists:false,aheadCount:2,hasUnmergedChanges:true});
  await expect(c.discardThreadWorktree(t.threadId)).rejects.toMatchObject({status:428});
  const env={...process.env,SYN_V2_DATA_DIR:f.dataDir,SYN_V2_URL:f.url};
  const error=await promisify(execFile)(process.execPath,[resolveMainBundleFile("syn.cjs"),"--json","worktree","discard",t.threadId],{env}).then(()=>null,e=>e);
  expect(JSON.parse(error.stderr)).toMatchObject({status:428,code:"GAVEL_REQUIRED"});
  const proc=spawn(process.execPath,[resolveMainBundleFile("syn-mcp.cjs")],{env,stdio:["pipe","pipe","pipe"]});
  const closed=once(proc,"close"), lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  onTestFinished(async()=>{proc.stdin.end();await closed;});
  proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26"}})+"\n");
  await lines.next();
  proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"discard_thread_worktree",arguments:{threadId:t.threadId}}})+"\n");
  const frame=JSON.parse((await lines.next()).value!);
  expect(frame.result.structuredContent).toMatchObject({status:428,code:"GAVEL_REQUIRED"});
  expect(git(cwd,"rev-list","--count","main.."+wt.branch)).toBe("2");
  expect(new GavelGate(f.dataDir).listTickets({status:"pending"}).every(t=>t.summary.includes("目录已不存在，分支上有 2 个未合并提交"))).toBe(true);
  git(cwd,"worktree","prune");git(cwd,"branch","-D",wt.branch);
  await expect(c.discardThreadWorktree(t.threadId)).resolves.toMatchObject({ok:true});
  expect((await c.getThreadDetail(t.threadId)).thread.worktree?.status).toBe("discarded");
});

test("F34/F7 large binary diff and hidden untracked files still request confirmation",async()=>{
  const {c,create}=await repo(),t=await create(),wt=t.worktree!;
  fs.writeFileSync(path.join(wt.path,"large.bin"),randomBytes(3*1024*1024));git(wt.path,"add",".");git(wt.path,"commit","-m","binary");
  fs.writeFileSync(path.join(wt.path,"large.bin"),randomBytes(3*1024*1024));
  fs.writeFileSync(path.join(wt.path,"untracked.bin"),randomBytes(3*1024*1024));
  git(wt.path,"config","status.showUntrackedFiles","no");
  expect((await c.getThreadWorktree(t.threadId)).dirtyFiles).toContain("untracked.bin");
  await expect(c.discardThreadWorktree(t.threadId)).rejects.toMatchObject({status:428});
});

test("F13 missing directory never writes messages, queued state or request receipts",async()=>{
  const {f,c,create}=await repo(),t=await create();
  fs.rmSync(t.worktree!.path,{recursive:true});
  const req={text:"hi",requestId:randomUUID(),creationSource:"user" as const};
  for(const send of [()=>c.sendMessage(t.threadId,req),()=>c.sendMessage(t.threadId,req),()=>c.queueMessage(t.threadId,req),()=>c.steerMessage(t.threadId,req)])
    await expect(send()).rejects.toMatchObject({status:409});
  expect(await c.getThreadDetail(t.threadId)).toMatchObject({thread:{status:"idle",queuedCount:0},items:[]});
  const sql=new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"),{readOnly:true});
  try { expect(sql.prepare("SELECT COUNT(*) AS n FROM idempotency_requests WHERE thread_id=?").get(t.threadId)?.n).toBe(0); }
  finally {sql.close();}
});

test("F21/F22/F26 handoff transfers the worktree and PATCH retains metadata",async()=>{
  const {f,c,cwd,create}=await repo(),parent=await create();
  fs.writeFileSync(path.join(parent.worktree!.path,"note.md"),"half done");
  await expect(c.forkThread(parent.threadId)).rejects.toMatchObject({status:409});
  const patched=await c.updateThread(parent.threadId,{permissionMode:"auto",title:"api_key=sk-abcdefghijklmnopqrstuvwxyz"});
  expect(patched.worktree).toEqual(parent.worktree);
  const child=await c.handoffThread(parent.threadId,{agentId:"lenny"});
  expect(child.worktree).toEqual(parent.worktree);
  expect(child.title).toContain("sk-abcdefghijklmnopqrstuvwxyz");
  expect(child.handoffMeta?.fromTitle).toContain("sk-abcdefghijklmnopqrstuvwxyz");
  expect((await c.getThreadDetail(parent.threadId)).thread.worktree).toMatchObject({status:"handed_off",handedOffTo:child.threadId});
  await expect(f.message(parent.threadId,"continue")).rejects.toMatchObject({status:409});
  await expect(c.mergeThreadWorktree(parent.threadId)).rejects.toMatchObject({status:409});
  await f.message(child.threadId,"continue");await f.done(child.threadId);
  expect(f.calls().find((x:any)=>x.method==="session/new")?.params.cwd).toBe(parent.worktree!.path);
  expect(fs.readFileSync(path.join(cwd,"note.md"),"utf8")).toBe("initial\n");
  expect((await c.updateThread(child.threadId,{permissionMode:"ask"})).handoffMeta).toEqual(child.handoffMeta);
});

test("F15/F24 subdirectory project resolves Agent, terminal, upload and preview in its worktree",async()=>{
  const {f,c,cwd}=await repo();
  fs.mkdirSync(path.join(cwd,"packages/app"),{recursive:true});
  fs.writeFileSync(path.join(cwd,"packages/app/readme.md"),"subproject");git(cwd,"add",".");git(cwd,"commit","-m","subdir");
  const p=await c.createProject({name:"app",cwd:path.join(cwd,"packages/app")});
  const t=await c.createThread({projectId:p.projectId,entryId:"mock",useWorktree:true});
  expect(t.worktree?.subdir).toBe("packages/app/");
  const expected=path.join(t.worktree!.path,"packages/app");
  await f.message(t.threadId,"hi");await f.done(t.threadId);
  expect(f.calls().find((x:any)=>x.method==="session/new")?.params.cwd).toBe(expected);
  const terminal=await c.createTerminal({projectId:p.projectId,threadId:t.threadId});
  expect(terminal.cwd).toBe(expected);await c.deleteTerminal(terminal.terminalId);
  const uploaded=await c.uploadAttachment(p.projectId,{fileName:"image.png",contentBase64:Buffer.from("fixture image").toString("base64"),threadId:t.threadId});
  expect(fs.existsSync(path.join(expected,uploaded.relPath))).toBe(true);
  expect(fs.existsSync(path.join(cwd,"packages/app",uploaded.relPath))).toBe(false);
  await c.openFilePreview({projectId:p.projectId,threadId:t.threadId,relPath:uploaded.relPath});
  const preview=await c.getFilePreview(p.projectId,uploaded.relPath,undefined,t.threadId);
  expect(preview.downloadUrl).toContain("threadId="+t.threadId);
  expect(Buffer.from((await c.getFileRaw(p.projectId,uploaded.relPath,undefined,t.threadId)).data).toString()).toBe("fixture image");
  expect(await c.mergeThreadWorktree(t.threadId)).toMatchObject({ok:true});
  expect(fs.existsSync(path.join(cwd,"packages/app",uploaded.relPath))).toBe(true);
});

test("F2/F4/F7/F10 credential staging and switched HEAD fail safely; preview checks real target",async()=>{
  const {c,cwd,create}=await repo(),t=await create(),wt=t.worktree!;
  const outsideSecret = path.join(path.dirname(cwd), "outside-secret.txt");
  fs.writeFileSync(outsideSecret, "outside-only");
  fs.writeFileSync(path.join(wt.path,".env"),"fixture-only");
  fs.symlinkSync(".env",path.join(wt.path,"innocent.md"));
  fs.symlinkSync(outsideSecret,path.join(wt.path,"escape.md"));
  expect((await c.getFilePreview(t.projectId,"innocent.md",undefined,t.threadId)).contentText).toContain("fixture-only");
  await expect(c.getFilePreview(t.projectId,"escape.md",undefined,t.threadId)).rejects.toMatchObject({status:403});
  fs.rmSync(path.join(wt.path,"escape.md"));
  fs.rmSync(path.join(wt.path,".env"));fs.rmSync(path.join(wt.path,"innocent.md"));
  git(wt.path,"checkout","--detach");fs.writeFileSync(path.join(wt.path,"note.md"),"detached edit");
  await expect(c.mergeThreadWorktree(t.threadId)).rejects.toMatchObject({status:409});
  expect(fs.existsSync(wt.path)).toBe(true);
  git(wt.path,"checkout",wt.branch);git(wt.path,"checkout","--","note.md");
  fs.writeFileSync(path.join(wt.path,"collision.txt"),"new tracked file");
  fs.appendFileSync(path.join(cwd,".git/info/exclude"),"\ncollision.txt\n");
  git(wt.path,"add","-f","collision.txt");git(wt.path,"commit","-m","collision");
  fs.writeFileSync(path.join(cwd,"collision.txt"),"keep ignored main file");
  await expect(c.mergeThreadWorktree(t.threadId)).rejects.toMatchObject({status:409});
  expect(fs.readFileSync(path.join(cwd,"collision.txt"),"utf8")).toBe("keep ignored main file");
});

test("F8 only the owner of the current merge may abort it",async()=>{
  const {c,cwd,create}=await repo(),a=await create(),b=await create();
  fs.writeFileSync(path.join(a.worktree!.path,"note.md"),"a");
  fs.writeFileSync(path.join(cwd,"note.md"),"main");git(cwd,"add",".");git(cwd,"commit","-m","main change");
  expect(await c.mergeThreadWorktree(a.threadId)).toMatchObject({conflicted:true});
  expect((await c.getThreadWorktree(b.threadId)).conflictInProgress).toBe(false);
  await expect(c.abortThreadWorktreeMerge(b.threadId)).rejects.toMatchObject({status:409});
  expect(git(cwd,"rev-parse","MERGE_HEAD")).toBe(git(cwd,"rev-parse",a.worktree!.branch));
  await c.abortThreadWorktreeMerge(a.threadId);
});

test("F12 independent sidecar fields and unreadable files never fall back to main",async()=>{
  const {f,c,create}=await repo(),t=await create();
  const file=path.join(f.dataDir,"modules/conversations/preferences.json"),raw=JSON.parse(fs.readFileSync(file,"utf8"));
  Object.assign(raw.threads[t.threadId],{permissionMode:"invalid",runtime:"invalid",handoffMeta:"invalid"});
  fs.writeFileSync(file,JSON.stringify(raw));
  const meta=new ConversationMeta(f.dataDir);
  expect(meta.read()).toMatchObject({unreadable:false,threads:{[t.threadId]:{permissionMode:"ask",worktree:t.worktree}}});
  await f.message(t.threadId,"hi");await f.done(t.threadId);
  expect(f.calls().find((x:any)=>x.method==="session/new")?.params.cwd).toBe(t.worktree!.path);
  fs.writeFileSync(file,"{broken");
  await expect(f.message(t.threadId,"hi")).rejects.toMatchObject({status:409});
  await expect(c.createTerminal({projectId:t.projectId,threadId:t.threadId})).rejects.toMatchObject({status:409});
  await expect(c.deleteProject(t.projectId)).rejects.toMatchObject({status:409});
  await expect(guardThreadWorktree(meta,t.threadId)).rejects.toThrow("对话设置文件无法读取");
  fs.writeFileSync(file,JSON.stringify(raw));
});

// [旧预期：撤销新建对话时直接调用 guardThreadWorktree 删除干净 worktree（status=discarded）并对脏 worktree 抛 409 → 新预期：撤销新建对话统一归档原地冻结保留 active worktree（无论干净还是脏都不删目录也不抛 409），永久删除护盘 guardThreadWorktree 仍 409 拦截未合并改动，且 fork 后代引用撤销仍返回 409 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档原地冻结保留 worktree，永久删除仍 409 拦截）+ Codex R1 B12 裁决]
test("F14/F23 undo respects active worktrees and descendant references",async()=>{
  const {f,c,create}=await repo(),clean=await create(),cleanAudit=c.lastReceipt!.auditId;
  await c.undoAudit(cleanAudit);
  expect((await c.getThreadDetail(clean.threadId)).thread).toMatchObject({archived:true,worktree:{status:"active"}});
  expect(fs.existsSync(clean.worktree!.path)).toBe(true);
  const dirty=await create(),dirtyAudit=c.lastReceipt!.auditId;
  fs.writeFileSync(path.join(dirty.worktree!.path,"note.md"),"keep this");
  await c.undoAudit(dirtyAudit);
  expect((await c.getThreadDetail(dirty.threadId)).thread).toMatchObject({archived:true,worktree:{status:"active"}});
  expect(fs.readFileSync(path.join(dirty.worktree!.path,"note.md"),"utf8")).toBe("keep this");
  await expect(guardThreadWorktree(new ConversationMeta(f.dataDir),dirty.threadId)).rejects.toThrow("请先合并或丢弃");
  const root=await f.thread(),child=await c.forkThread(root.threadId),audit=c.lastReceipt!.auditId;
  await c.forkThread(child.threadId);
  await expect(c.undoAudit(audit)).rejects.toMatchObject({status:409});
  expect((await c.getThreadDetail(child.threadId)).thread.threadId).toBe(child.threadId);
});

test("F20/F35 locked MCP repair keeps the ID and undo ciphertext; changes emit exactly once",async()=>{
  const f=await fixture(),c=f.client;
  const snap=await c.snapshot(),ws=await c.openSocket(snap.epoch,snap.seq,new AbortController().signal);
  let seq=snap.seq;const events:any[]=[];
  ws.onmessage=e=>{const m=JSON.parse(String(e.data));if(m.event){seq=m.seq;events.push(m.event);}};
  await new Promise(resolve=>{if(ws.readyState===1)resolve(undefined);else ws.onopen=resolve;});
  onTestFinished(()=>ws.close());
  const flush=async()=>{const s=await c.snapshot();await expect.poll(()=>seq).toBeGreaterThanOrEqual(s.seq);};
  const count=()=>events.filter(e=>e.type==="mcp-updated").length;
  const locked=await c.createMcpConnection({name:"locked",transport:{type:"stdio",command:"node"}});
  const file=path.join(f.dataDir,"modules/mcp/connections.json"),rows=JSON.parse(fs.readFileSync(file,"utf8"));
  rows.find((row:any)=>row.id===locked.id).tag="broken";fs.writeFileSync(file,JSON.stringify(rows));
  const sealed=rows.find((row:any)=>row.id===locked.id);
  const healthy=await c.createMcpConnection({name:"healthy",transport:{type:"stdio",command:"node"}});
  await c.updateMcpConnection(healthy.id,{name:"healthy changed"});
  await expect(c.updateMcpConnection(locked.id,{enabled:true})).rejects.toMatchObject({status:400});
  await expect(c.updateMcpConnection(locked.id,{name:"repaired",transport:{type:"stdio",command:"node",env:{API_KEY:"[REDACTED]"}}})).rejects.toMatchObject({status:400});
  await flush();const before=count();
  expect(await c.updateMcpConnection(locked.id,{name:"repaired",transport:{type:"stdio",command:"node",env:{API_KEY:"new-fixture-value"}}})).toMatchObject({id:locked.id,name:"repaired"});
  const undo=c.lastReceipt!.auditId;await flush();expect(count()).toBe(before+1);
  await c.undoAudit(undo);await flush();expect(count()).toBe(before+2);
  expect(JSON.parse(fs.readFileSync(file,"utf8")).find((row:any)=>row.id===locked.id)).toEqual(sealed);
  expect(new McpRegistry(f.dataDir).list().find(row=>row.id===locked.id)).toMatchObject({locked:true});
  const other=await c.createMcpConnection({name:"undo creation",transport:{type:"stdio",command:"node"}});
  const createUndo=c.lastReceipt!.auditId;await flush();const beforeUndo=count();
  await c.undoAudit(createUndo);await flush();expect(count()).toBe(beforeUndo+1);
  expect(new McpRegistry(f.dataDir).list().some(row=>row.id===other.id)).toBe(false);
  const project=await f.project();await c.updateProject(project.projectId,{defaultPermissionMode:"auto"});
  const unrelated=c.lastReceipt!.auditId;await flush();const baseline=count();
  await c.undoAudit(unrelated);await flush();expect(count()).toBe(baseline);
});

test("F16 startup removes only stale Claude MCP temporary files",async()=>{
  const f=await fixture(),stale=path.join(f.dataDir,"claude-mcp-crash.json"),keep=path.join(f.dataDir,"unrelated.json");
  await f.restart(()=>{fs.writeFileSync(stale,"synthetic credential");fs.writeFileSync(keep,"keep");});
  expect(fs.existsSync(stale)).toBe(false);expect(fs.readFileSync(keep,"utf8")).toBe("keep");
});

test("F17 short MCP values and builtin paths never corrupt routing or correlation fields",async()=>{
  const {ClaudeCliRunner}=await import("../src/kernel/claudeAdapter");
  const f=await fixture(),command=path.join(f.root,"claude-short-values"),secret="managed-long-value";
  const sid="session-1-on-managed-long-value",toolId="tool-1-on-managed-long-value",approvalId="approval-1-on-managed-long-value";
  fs.writeFileSync(command,"#!"+process.execPath+"\n"+[
    {type:"system",subtype:"init",session_id:sid},
    {type:"assistant",message:{content:[{type:"text",text:"1 on /builtin/data managed-long-value"},{type:"thinking",thinking:secret},{type:"tool_use",id:toolId,name:"Read",input:{value:secret}}]}},
    {type:"control_request",request_id:approvalId,request:{subtype:"can_use_tool",tool_name:"Read",input:{value:secret}}},
    {type:"result",is_error:false},
  ].map(m=>"console.log("+JSON.stringify(JSON.stringify(m))+");").join("\n"),{mode:0o700});
  const frames:any[]=[];
  const runner=new ClaudeCliRunner({id:"fixture",label:"fixture",command,installed:true,models:[],transport:"claude-cli",capabilities:{mcp:true,cancel:true,loadSession:true,nativeCompact:false}},f.root,f.dataDir,m=>frames.push(m),()=>{});
  onTestFinished(()=>runner.close());
  const managed={name:"managed",command:"node",env:[{name:"DEBUG",value:"1"},{name:"MODE",value:"on"},{name:"KEY",value:secret}]};
  runner.setManagedMcpServers([managed]);
  await runner.call("session/new",{mcpServers:[{name:"syn",command:"syn",env:[{name:"SYN_V2_DATA_DIR",value:"/builtin/data"},{name:"ELECTRON_RUN_AS_NODE",value:"1"}]},managed]});
  await runner.call("session/prompt",{prompt:[{text:"hello"}]});
  const updates=frames.filter(m=>m.method==="session/update");
  expect(updates.length).toBeGreaterThan(2);
  expect(updates.every(m=>m.params.sessionId===sid)).toBe(true);
  expect(updates.find(m=>m.params.update.sessionUpdate==="agent_message_chunk").params.update.content.text).toBe("1 on /builtin/data managed-long-value");
  const tool=updates.find(m=>m.params.update.sessionUpdate==="tool_call").params.update;
  expect(tool).toMatchObject({toolCallId:toolId,rawInput:{value:secret}});
  expect(frames.find(m=>m.method==="session/request_permission")).toMatchObject({id:approvalId,params:{sessionId:sid,toolCall:{rawInput:{value:secret}}}});
});

// [旧预期：定时任务完成后若对话有活跃脏 worktree 则跳过自动归档（archived=false 并 warn）→ 新预期：自动归档与单条归档统一原地冻结保留活跃 worktree（archived=true 且 worktree.status=active、dirty.txt 完好无损），仅永久删除仍 409 拦截 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档单条对话与自动归档原地冻结保留 worktree，永久删除仍 409 拦截）]
test("F14 scheduled completion auto-archives while preserving an active worktree in place",async()=>{
  const {f,c,p}=await repo();
  const schedule=await c.createSchedule({projectId:p.projectId,name:"fixture",cron:"0 0 * * *",entryId:"mock",prompt:"hi",enabled:false,autoArchiveOnSuccess:true});
  const t=await c.createThread({projectId:p.projectId,entryId:"mock",originKind:"schedule",originId:schedule.scheduleId,useWorktree:true});
  fs.writeFileSync(path.join(t.worktree!.path,"dirty.txt"),"uncommitted\n");
  await f.message(t.threadId,"hi");await f.done(t.threadId);
  await expect.poll(async()=>(await c.getThreadDetail(t.threadId)).thread.archived).toBe(true);
  expect((await c.getThreadDetail(t.threadId)).thread.worktree?.status).toBe("active");
  expect(fs.readFileSync(path.join(t.worktree!.path,"dirty.txt"),"utf8")).toBe("uncommitted\n");
  await expect(c.deleteThread(t.threadId)).rejects.toMatchObject({status:409});
});

test("F25 Claude terminal resume carries the thread worktree cwd",async()=>{
  const {c,p}=await repo({entries:[{id:"claude",label:"fixture CLI",command:"/bin/echo",installed:true,models:[],transport:"claude-cli",capabilities:{mcp:true,cancel:true,loadSession:true,nativeCompact:false}}]});
  const t=await c.createThread({projectId:p.projectId,entryId:"claude",useWorktree:true});
  const terminal=await c.claudeTerminalResume({projectId:p.projectId,threadId:t.threadId,sessionId:"fixture-session"});
  expect(terminal).toMatchObject({cwd:t.worktree!.path,threadId:t.threadId,worktreeBranch:t.worktree!.branch});
  await c.deleteTerminal(terminal.terminalId);
});

test("F13 synchronous launch failures settle thread, receipt and callback together",async()=>{
  const {IndexDb}=await import("../src/kernel/db"),{AcpEngine}=await import("../src/kernel/acpEngine"),{TranscriptStore}=await import("../src/kernel/transcriptStore"),{EventBus}=await import("../src/kernel/eventBus");
  const f=await fixture(),dir=path.join(f.root,"isolated-engine");fs.mkdirSync(dir);
  const db=new IndexDb(dir),entry={id:"mock",label:"mock",command:process.execPath,installed:true,models:[],capabilities:{mcp:false,cancel:true,loadSession:true,nativeCompact:false}};
  const engine=new AcpEngine(db,new TranscriptStore(dir),new EventBus(()=>{}),dir,[],()=>entry,()=>{});
  onTestFinished(async()=>{await engine.dispose();db.sql.close();});
  const p=db.createProject("fixture","fixture",f.root),t=db.createThread(p.projectId,"mock","fixture"),settled=vi.fn();
  engine.onTurnSettled(settled);engine.setKernelEnvProvider(()=>{throw Error("fixture spawn preparation failure");});
  const request={text:"hi",requestId:randomUUID(),creationSource:"user" as const};
  expect(engine.sendMessage(t.threadId,request).thread.status).toBe("error");
  expect(engine.sendMessage(t.threadId,request)).toMatchObject({deduplicated:true,thread:{status:"error"}});
  await expect.poll(()=>settled.mock.calls.length).toBe(1);
  expect(settled.mock.calls[0][1]).toBe("error");
});

test("isolated acceptance: two dirty worktrees merge in sequence without cross-writing",async()=>{
  const {c,cwd,create}=await repo(),a=await create(),b=await create();
  fs.writeFileSync(path.join(a.worktree!.path,"a.md"),"from A");
  fs.writeFileSync(path.join(b.worktree!.path,"b.md"),"from B");
  expect(fs.existsSync(path.join(a.worktree!.path,"b.md"))).toBe(false);
  expect(fs.existsSync(path.join(b.worktree!.path,"a.md"))).toBe(false);
  expect(await c.mergeThreadWorktree(a.threadId)).toMatchObject({ok:true});
  expect(await c.mergeThreadWorktree(b.threadId)).toMatchObject({ok:true});
  expect(fs.readFileSync(path.join(cwd,"a.md"),"utf8")).toBe("from A");
  expect(fs.readFileSync(path.join(cwd,"b.md"),"utf8")).toBe("from B");
});

test("isolated acceptance: ACP source hands unfinished work to Claude CLI in the same directory",async()=>{
  const os=await import("node:os"),scripts=fs.mkdtempSync(path.join(os.tmpdir(),"m53b-handoff-agents-"));
  onTestFinished(()=>fs.rmSync(scripts,{recursive:true,force:true}));
  const source=path.join(scripts,"source.cjs"),target=path.join(scripts,"claude-fixture");
  fs.writeFileSync(source,`const fs=require('node:fs'),rl=require('node:readline');
rl.createInterface({input:process.stdin}).on('line',line=>{const {id,method}=JSON.parse(line);
let result={};if(method==='initialize')result={agentCapabilities:{loadSession:true}};
if(method==='session/new')result={sessionId:'source',models:{currentModelId:'fixture',availableModels:[{modelId:'fixture',name:'fixture'}]}};
if(method==='session/prompt'){fs.writeFileSync('note.md','ACP first step\\n');result={stopReason:'end_turn'};}
if(id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id,result}));});`);
  fs.writeFileSync(target,"#!"+process.execPath+`\nconst fs=require('node:fs');
if(!fs.readFileSync('note.md','utf8').includes('ACP first step'))process.exit(2);
fs.appendFileSync('note.md','Claude continues\\n');
console.log(JSON.stringify({type:'system',subtype:'init',session_id:'claude-fixture'}));
console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'finished in same worktree'}]}}));
console.log(JSON.stringify({type:'result',is_error:false}));`,{mode:0o700});
  const capabilities={mcp:false,loadSession:true,cancel:true,nativeCompact:false};
  const {f,c,cwd,p}=await repo({entries:[
    {id:"mock",label:"ACP fixture",command:process.execPath,args:[source],installed:true,models:[],defaultModelId:"fixture",capabilities},
    {id:"claude",label:"Claude CLI fixture",command:target,installed:true,models:[],defaultModelId:"fixture",transport:"claude-cli",capabilities},
  ]});
  const parent=await c.createThread({projectId:p.projectId,entryId:"mock",useWorktree:true});
  await f.message(parent.threadId,"start");await f.done(parent.threadId);
  const child=await c.handoffThread(parent.threadId,{agentId:"claude"});
  await f.message(child.threadId,"continue");await f.done(child.threadId);
  expect(fs.readFileSync(path.join(child.worktree!.path,"note.md"),"utf8")).toBe("ACP first step\nClaude continues\n");
  expect(fs.readFileSync(path.join(cwd,"note.md"),"utf8")).toBe("initial\n");
  expect(await c.mergeThreadWorktree(child.threadId)).toMatchObject({ok:true});
  expect((await c.getThreadWorktree(parent.threadId)).status).toBe("handed_off");
});

test("F13 retry-load checks cwd before changing load_error state",async()=>{
  const {f,c,create}=await repo(),t=await create();
  await f.restart(()=>{
    fs.rmSync(t.worktree!.path,{recursive:true});
    const sql=new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"));
    try {sql.prepare("UPDATE threads SET status='load_error' WHERE thread_id=?").run(t.threadId);}finally{sql.close();}
  });
  await expect(f.client.retryLoad(t.threadId,{mode:"fresh"})).rejects.toMatchObject({status:409});
  expect((await f.client.getThreadDetail(t.threadId)).thread.status).toBe("load_error");
});

test("merged worktrees retry scoped cleanup and preserve unrelated stale registrations", async()=>{
  const {c,cwd,create,f}=await repo();
  const t=await create(), wt=await c.getThreadWorktree(t.threadId);
  const unrelated=path.join(f.root,"other");
  git(cwd,"worktree","add","--detach",unrelated);
  fs.rmSync(unrelated,{recursive:true});
  const merge=await c.mergeThreadWorktree(t.threadId,false);
  expect(merge).toMatchObject({ok:true,mergeCommit:git(cwd,"rev-parse","HEAD"),cleanupStatus:"pending"});
  git(cwd,"worktree","lock",wt.path);
  expect(await c.cleanupThreadWorktree(t.threadId)).toMatchObject({ok:false,cleanupStatus:"failed"});
  expect(await c.getThreadWorktree(t.threadId)).toMatchObject({status:"merged",mergeCommit:merge.mergeCommit,cleanupError:expect.any(String)});
  git(cwd,"worktree","unlock",wt.path);
  for(let i=0;i<2;i++) expect(await c.cleanupThreadWorktree(t.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(git(cwd,"worktree","list","--porcelain")).toContain(unrelated);
  const second=await create();
  git(cwd,"worktree","lock",second.worktree!.path);
  expect(await c.mergeThreadWorktree(second.threadId)).toMatchObject({ok:true,cleanupStatus:"failed",mergeCommit:expect.any(String)});
});

test("git info yields the event loop while the Git subprocess runs",async()=>{
  const {cwd}=await repo();
  let yielded=false;
  setImmediate(()=>{yielded=true;});
  expect((await projectGitInfo(cwd)).isGitRepo).toBe(true);
  expect(yielded).toBe(true);
});

test("discard 取消之后出现未合并改动，保留工作树并重新要求确认",async()=>{
  const {c,create}=await repo(), t=await create();
  const {AcpEngine}=await import("../src/kernel/acpEngine");
  const original=AcpEngine.prototype.cancel, file=path.join(t.worktree!.path,"late-edit");
  const cancel=vi.spyOn(AcpEngine.prototype,"cancel").mockImplementation(async function(this:InstanceType<typeof AcpEngine>,...args){
    const result=await original.apply(this,args);
    fs.writeFileSync(file,"preserve");return result;
  });
  try{
    await expect(c.discardThreadWorktree(t.threadId)).rejects.toMatchObject({status:409});
    expect(fs.readFileSync(file,"utf8")).toBe("preserve");
  }finally{cancel.mockRestore();}
});

test("on session/new MCP rejection retries once with only local servers",async()=>{
  const f = await fixture();
  const registry = new McpRegistry(f.dataDir);
  registry.create({name:"web",transport:{type:"http",url:"https://example.com/mcp"}});
  registry.create({name:"local",transport:{type:"stdio",command:"node"}});
  fs.writeFileSync(path.join(f.root,"reject-network-mcp"),"1");
  const t = await f.thread();
  await f.message(t.threadId,"hi");
  await f.done(t.threadId);
  const calls = f.calls().filter((call:any)=>call.method==="session/new");
  expect(calls).toHaveLength(2);
  expect(calls[0].params.mcpServers.map((s:any)=>s.name)).toContain("web");
  expect(calls[1].params.mcpServers.map((s:any)=>s.name)).toContain("local");
  expect(calls[1].params.mcpServers.map((s:any)=>s.name)).not.toContain("web");
});

test("交接后原对话仍可读同一份文件、图片和网页，只有当前接手者能写入",async()=>{
  const authToken=randomUUID();
  const {f,c,p,cwd,create}=await repo({authToken});
  const first=await create(), id=first.threadId;
  const wt=first.worktree!.path;
  fs.writeFileSync(path.join(wt,"note.md"),"handoff worktree");
  fs.writeFileSync(path.join(wt,"guide.html"),"<p>handoff page</p>");
  const upload={fileName:"handoff.png",contentBase64:fs.readFileSync(path.join(process.cwd(),"build/icon.png")).toString("base64"),threadId:id};
  const {relPath}=await c.uploadAttachment(p.projectId,upload);
  const next=await c.handoffThread(id,{agentId:"lenny"});
  const last=await c.handoffThread(next.threadId,{agentId:"mock"});
  const check=async()=>{
    expect(JSON.stringify(await c.getFilePreview(p.projectId,"note.md",undefined,id))).toContain("handoff worktree");
    expect((await c.listProjectFiles(p.projectId,"",undefined,id)).entries.map(e=>e.name)).toContain("guide.html");
    await c.openFilePreview({projectId:p.projectId,threadId:id,relPath});
    const image=await c.getFileRaw(p.projectId,relPath,undefined,id);
    expect(Buffer.from(image.data).toString("base64")).toBe(upload.contentBase64);
    const res=await fetch(f.url+"/api/preview-html/mint",{method:"POST",headers:{Authorization:"Bearer "+authToken,"Content-Type":"application/json"},
      body:JSON.stringify({projectId:p.projectId,threadId:id,relPath:"guide.html"})});
    expect(res.status).toBe(200);
    const minted=await res.json() as {path:string};
    expect(await (await fetch(f.url+minted.path)).text()).toContain("handoff page");
    await expect(c.uploadAttachment(p.projectId,upload)).rejects.toMatchObject({status:409});
    await expect(c.createTerminal({projectId:p.projectId,threadId:id})).rejects.toMatchObject({status:409});
    await expect(f.message(id,"continue")).rejects.toMatchObject({status:409});
  };
  await check();
  expect(fs.readFileSync(path.join(cwd,"note.md"),"utf8")).toBe("initial\n");
  expect(await c.mergeThreadWorktree(last.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(fs.existsSync(wt)).toBe(false);
  await check();
  await c.deleteThread(next.threadId);
  await check();
  await c.deleteThread(last.threadId);
  await check();
});

test("交接链缺失或循环时不打开同名主仓文件",async()=>{
  const {f,c,p,create}=await repo();
  const t=await create(), other=await create(), meta=new ConversationMeta(f.dataDir);
  for(const handedOffTo of [randomUUID(),t.threadId,other.threadId]){
    meta.setWorktree(t.threadId,{...t.worktree!,status:"handed_off",handedOffTo});
    await expect(c.getFilePreview(p.projectId,"note.md",undefined,t.threadId)).rejects.toMatchObject({status:409});
  }
});


test("交接兼容旧版根子目录写法，丢弃后旧链接不能回落到主项目同名文件", async () => {
  const {f,c,p,create}=await repo();
  const t=await create(), next=await c.handoffThread(t.threadId,{agentId:"lenny"});
  new ConversationMeta(f.dataDir).setWorktree(next.threadId,{...next.worktree!,subdir:""});
  const file=()=>c.getFilePreview(p.projectId,"note.md",undefined,t.threadId);
  expect((await file()).absPath).toBe(path.join(t.worktree!.path,"note.md"));
  await c.discardThreadWorktree(next.threadId);
  await expect(file()).rejects.toMatchObject({status:409,detail:"原工作副本已丢弃"});
  expect(JSON.stringify(await c.getFilePreview(p.projectId,"note.md"))).toContain("initial");
});

test("甲交接给乙再交接给丙，删除乙要通知甲，丢弃后删除丙仍不能打开主项目同名文件",async()=>{
  const {c,p,create}=await repo();
  const a=await create(), b=await c.handoffThread(a.threadId,{agentId:"lenny"});
  const d=await c.handoffThread(b.threadId,{agentId:"mock"});
  const snap=await c.snapshot(), ws=await c.openSocket(snap.epoch,snap.seq,new AbortController().signal);
  onTestFinished(()=>ws.close());
  const events:unknown[]=[];
  let seq=snap.seq;
  ws.onmessage=e=>{const msg=JSON.parse(String(e.data));if(msg.event){seq=msg.seq;events.push(msg.event);}};
  if(ws.readyState!==1)await once(ws,"open");
  await expect(c.deleteThread(b.threadId)).rejects.toMatchObject({status:409});
  await c.discardThreadWorktree(d.threadId);
  const remove=async(id:string)=>{
    const start=events.length;
    const result=await c.deleteThread(id);
    expect(result.promotedChildIds).not.toContain(a.threadId);
    const after=await c.snapshot();
    await expect.poll(()=>seq).toBeGreaterThanOrEqual(after.seq);
    const source=after.threads.find(t=>t.threadId===a.threadId)!;
    expect(events.slice(start)).toContainEqual(expect.objectContaining({
      type:"thread-updated",thread:expect.objectContaining({threadId:a.threadId,worktree:source.worktree}),
    }));
    return source.worktree!;
  };
  expect((await remove(b.threadId)).handedOffTo).toBe(d.threadId);
  const old=await remove(d.threadId);
  expect(old).toMatchObject({status:"handed_off",discardedAt:expect.any(String)});
  expect(old.handedOffTo).toBeUndefined();
  await expect(c.getFilePreview(p.projectId,"note.md",undefined,a.threadId)).rejects.toMatchObject({status:409,detail:"原工作副本已丢弃"});
  expect(JSON.stringify(await c.getFilePreview(p.projectId,"note.md"))).toContain("initial");
});

test("旧记录没有丢弃时间也要保留丢弃事实，反向删除后不能误开同名文件",async()=>{
  const {c,f,p,create}=await repo();
  const a=await create(), b=await c.handoffThread(a.threadId,{agentId:"lenny"});
  const d=await c.handoffThread(b.threadId,{agentId:"mock"});
  await c.discardThreadWorktree(d.threadId);
  new ConversationMeta(f.dataDir).setWorktree(d.threadId,{...d.worktree!,status:"discarded"});
  for(const id of [d.threadId,b.threadId]){
    await c.deleteThread(id);
    await expect(c.getFilePreview(p.projectId,"note.md",undefined,a.threadId)).rejects.toMatchObject({status:409,detail:"原工作副本已丢弃"});
  }
});

async function ignoredUpload(subdir = "") {
  const { c, cwd, p: root, f } = await repo();
  const dest=path.join(cwd, subdir);
  fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(dest,".gitignore"),"/.syn/\n");
  git(cwd,"add",".");git(cwd,"commit","-m","keep chats outside Git");
  const p=subdir ? await c.createProject({name:"nested",cwd:dest}) : root;
  const t=await c.createThread({projectId:p.projectId,entryId:"mock",useWorktree:true});
  const source=path.join(t.worktree!.path, subdir);
  fs.writeFileSync(path.join(source,"交接.md"),"本次工作");
  const image=fs.readFileSync(path.join(process.cwd(),"build/icon.png"));
  const {relPath}=await c.uploadAttachment(p.projectId,{fileName:"手绘 样例.png",contentBase64:image.toString("base64"),threadId:t.threadId});
  return { c, cwd, f, p, t, dest, source, image, relPath, target:path.join(dest,relPath) };
}

test.each([false,true])("交接后合并，Git 忽略的聊天图片不进提交，未迁移个人文件阻止静默删副本，自动清理 %s",async auto=>{
  // 旧预期：.syn/attachments/个人资料.txt 不迁入主仓但合并清理仍静默删光整个 worktree（真实丢失用户文件）
  // 新预期：① 托管聊天图片迁回主仓，个人资料.txt 不迁入主仓；② 个人资料.txt 仍在副本内时拒绝静默删除（cleanupStatus: "failed"，副本与文件均保留）；
  //        ③ 移走个人资料.txt 后再次 cleanupThreadWorktree 返回 cleanupStatus: "cleaned" 并安全清理副本。
  // 依据：Astra R1 B02 & B-P1-11
  const {c,cwd,p,t,dest,source,image,relPath}=await ignoredUpload(auto?"子项目/a b":"");
  const other=path.join(".syn","attachments","个人资料.txt");
  const otherPath=path.join(source,other);
  fs.writeFileSync(otherPath,"private");
  const next=await c.handoffThread(t.threadId,{agentId:"lenny"});
  const check=async()=>{
    for(const threadId of [t.threadId,next.threadId]){
      await c.openFilePreview({projectId:p.projectId,threadId,relPath});
      expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,threadId)).data).equals(image)).toBe(true);
    }
  };
  await check();
  expect(await c.mergeThreadWorktree(next.threadId,auto)).toMatchObject({ok:true,cleanupStatus:auto?"failed":"pending"});
  await check();
  if(!auto)expect(await c.cleanupThreadWorktree(next.threadId)).toMatchObject({cleanupStatus:"failed"});
  expect(fs.existsSync(t.worktree!.path)).toBe(true);
  expect(fs.readFileSync(otherPath,"utf8")).toBe("private");
  expect(fs.existsSync(path.join(dest,other))).toBe(false);
  expect(fs.readFileSync(path.join(dest,"交接.md"),"utf8")).toBe("本次工作");
  expect(git(cwd,"ls-files")).not.toContain(".syn/attachments/");
  expect(git(cwd,"status","--porcelain")).toBe("");
  // Move user's personal file away; cleanup must now succeed cleanly.
  fs.rmSync(otherPath);
  expect(await c.cleanupThreadWorktree(next.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(fs.existsSync(t.worktree!.path)).toBe(false);
  await check();
  await c.deleteThread(next.threadId);
  expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,t.threadId)).data).equals(image)).toBe(true);
});

test("旧版合并后待清理的副本补存附件，目标重名保住两份，排除冲突后再清理",async()=>{
  const {c,t,p,image,relPath,target,source}=await ignoredUpload();
  expect(await c.mergeThreadWorktree(t.threadId,false)).toMatchObject({ok:true});
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.rmSync(target,{force:true});
  const readOriginal=async()=>{
    await c.openFilePreview({projectId:p.projectId,threadId:t.threadId,relPath});
    expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,t.threadId)).data).equals(image)).toBe(true);
    expect((await c.listProjectFiles(p.projectId,".syn/attachments",undefined,t.threadId)).entries.map(e=>e.name)).toContain(path.basename(relPath));
  };
  await readOriginal();
  expect(fs.existsSync(target)).toBe(false);
  fs.writeFileSync(target,"original project copy");
  const out=await c.cleanupThreadWorktree(t.threadId);
  expect(out).toMatchObject({ok:false,cleanupStatus:"failed",cleanupError:expect.stringContaining("附件")});
  expect(fs.readFileSync(target,"utf8")).toBe("original project copy");
  await readOriginal();
  expect(fs.readFileSync(path.join(source,relPath)).equals(image)).toBe(true);
  fs.renameSync(target,path.join(path.dirname(target),"other.png"));
  expect(await c.cleanupThreadWorktree(t.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,t.threadId)).data).equals(image)).toBe(true);
});

test("合并后目标附件目录不能写，留住工作副本和原因，修好后只重试清理",async()=>{
  const {c,t,dest,source,image,relPath,target}=await ignoredUpload();
  const blocked=path.join(dest,".syn","attachments");
  fs.mkdirSync(path.dirname(blocked),{recursive:true});
  fs.writeFileSync(blocked,"occupied");
  const result=await c.mergeThreadWorktree(t.threadId);
  expect(result).toMatchObject({ok:true,cleanupStatus:"failed",cleanupError:expect.stringContaining("附件")});
  expect(fs.readFileSync(path.join(dest,"交接.md"),"utf8")).toBe("本次工作");
  expect(fs.readFileSync(blocked,"utf8")).toBe("occupied");
  expect(fs.readFileSync(path.join(source,relPath)).equals(image)).toBe(true);
  fs.renameSync(blocked,path.join(dest,".syn","moved"));
  expect(await c.cleanupThreadWorktree(t.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(fs.readFileSync(target).equals(image)).toBe(true);
});

test("旧版合并前交接过的父对话仍可打开原图片，普通文件只读合并后的项目版本", async()=>{
  const {c,t,p,source,image,relPath,target,dest}=await ignoredUpload();
  const next=await c.handoffThread(t.threadId,{agentId:"mock"});
  await c.mergeThreadWorktree(next.threadId,false);
  fs.rmSync(target,{force:true});
  fs.writeFileSync(path.join(dest,"交接.md"),"项目已更新");
  expect((await c.getFilePreview(p.projectId,"交接.md",undefined,t.threadId)).contentText).toBe("项目已更新");
  const {results}=await c.resolveProjectFiles(p.projectId,{threadId:t.threadId,candidates:["交接.md",relPath,relPath]});
  expect(results.map(r=>r.status)).toEqual(["resolved","resolved","resolved"]);
  expect(results[0].matches[0].absPath).toBe(fs.realpathSync(path.join(dest,"交接.md")));
  expect(results[1].matches[0].absPath).toBe(fs.realpathSync(path.join(source,relPath)));
  expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,t.threadId)).data).equals(image)).toBe(true);
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.existsSync(path.join(source,relPath))).toBe(true);
  expect(await c.cleanupThreadWorktree(next.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,t.threadId)).data).equals(image)).toBe(true);
});

test("仅忽略附件不造成额外 Git 提交，正常的同名同内容允许清理", async()=>{
  const {c,t,cwd,source,image,target}=await ignoredUpload();
  fs.unlinkSync(path.join(source,"交接.md"));
  const head=git(cwd,"rev-parse","HEAD");
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,image);
  expect(await c.mergeThreadWorktree(t.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(git(cwd,"rev-parse","HEAD")).toBe(head);
  expect(fs.readFileSync(target).equals(image)).toBe(true);
});

// [旧预期：未迁移聊天附件时归档抛 409 拦截 → 新预期：归档原地冻结保留工作副本与聊天附件绝不丢图，永久删除 deleteThread 仍 409 拦截未迁移附件，恢复并合并后原图完好保留 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档单条对话与自动归档原地冻结保留 worktree，永久删除仍 409 拦截）]
test("只有聊天附件尚未保存时归档原地冻结不丢图、永久删除拦住防丢图，恢复合并后照常归档和恢复",async()=>{
  const {c,t,cwd,source,p,image,relPath}=await ignoredUpload();
  fs.unlinkSync(path.join(source,"交接.md"));
  const head=git(cwd,"rev-parse","HEAD");
  const kid=await c.handoffThread(t.threadId,{agentId:"mock"});
  expect((await c.updateThread(kid.threadId,{archived:true})).archived).toBe(true);
  expect((await c.getThreadDetail(kid.threadId)).thread.worktree?.status).toBe("active");
  expect(fs.readFileSync(path.join(source,relPath)).equals(image)).toBe(true);
  await expect(c.deleteThread(kid.threadId)).rejects.toMatchObject({status:409,message:expect.stringContaining("附件")});
  expect(fs.readFileSync(path.join(source,relPath)).equals(image)).toBe(true);
  expect((await c.updateThread(kid.threadId,{archived:false})).archived).toBe(false);
  expect(await c.mergeThreadWorktree(kid.threadId)).toMatchObject({ok:true,cleanupStatus:"cleaned"});
  expect(git(cwd,"rev-parse","HEAD")).toBe(head);
  expect((await c.updateThread(kid.threadId,{archived:true})).archived).toBe(true);
  expect((await c.updateThread(kid.threadId,{archived:false})).archived).toBe(false);
  for(const id of [t.threadId,kid.threadId])
    expect(Buffer.from((await c.getFileRaw(p.projectId,relPath,undefined,id)).data).equals(image)).toBe(true);
});

// [旧预期：干净工作副本（仅含忽略缓存）归档时顺带删除工作树目录 → 新预期：归档原地冻结保留工作树（fs.existsSync(source)===true 且 status==="active"），永久删除 deleteThread 时仍自动清理干净工作树 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档单条对话与自动归档原地冻结保留 worktree，永久删除仍 409 拦截）]
test("忽略的普通缓存不会拦住干净工作副本的归档（原地保留）与永久删除（自动清理）",async()=>{
  const {c,t,source,relPath}=await ignoredUpload();
  fs.unlinkSync(path.join(source,"交接.md"));
  fs.unlinkSync(path.join(source,relPath));
  fs.writeFileSync(path.join(source,".syn","attachments","cache.tmp"),"cache");
  expect((await c.updateThread(t.threadId,{archived:true})).archived).toBe(true);
  expect(fs.existsSync(source)).toBe(true);
  expect((await c.getThreadDetail(t.threadId)).thread.worktree?.status).toBe("active");
  expect(await c.deleteThread(t.threadId)).toMatchObject({ok:true});
  expect(fs.existsSync(source)).toBe(false);
});

async function unignoredUpload(subdir = "") {
  const { c, cwd, p: root, f } = await repo();
  const dest = path.join(cwd, subdir);
  if (subdir) {
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "README.md"), "sub");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "add subdir without gitignore");
  }
  const p = subdir ? await c.createProject({ name: "nested-no-ignore", cwd: dest }) : root;
  const t = await c.createThread({ projectId: p.projectId, entryId: "mock", useWorktree: true });
  const source = path.join(t.worktree!.path, subdir);
  fs.writeFileSync(path.join(source, "交接.md"), "本次工作");
  const image = fs.readFileSync(path.join(process.cwd(), "build/icon.png"));
  const { relPath } = await c.uploadAttachment(p.projectId, {
    fileName: "手绘 样例.png",
    contentBase64: image.toString("base64"),
    threadId: t.threadId,
  });
  return { c, cwd, f, p, t, dest, source, image, relPath, target: path.join(dest, relPath) };
}

test.each([false, true])("未配置忽略规则时，合并工作副本默认排除新增聊天图片不进 Git、原图留本机且后续合并仍畅通，自动清理 %s", async (auto) => {
  const { c, cwd, p, t, dest, source, image, relPath, target } = await unignoredUpload(auto ? "子项目/a b" : "");
  const next = await c.handoffThread(t.threadId, { agentId: "lenny" });
  const check = async () => {
    for (const threadId of [t.threadId, next.threadId]) {
      await c.openFilePreview({ projectId: p.projectId, threadId, relPath });
      expect(Buffer.from((await c.getFileRaw(p.projectId, relPath, undefined, threadId)).data).equals(image)).toBe(true);
    }
  };
  await check();
  expect((await c.getThreadWorktree(next.threadId)).dirtyFiles.some((f) => f.includes(".syn/attachments/"))).toBe(false);
  expect(await c.mergeThreadWorktree(next.threadId, auto)).toMatchObject({ ok: true, cleanupStatus: auto ? "cleaned" : "pending" });
  await check();
  if (!auto) expect(await c.cleanupThreadWorktree(next.threadId)).toMatchObject({ ok: true, cleanupStatus: "cleaned" });
  expect(fs.existsSync(t.worktree!.path)).toBe(false);
  expect(fs.readFileSync(path.join(dest, "交接.md"), "utf8")).toBe("本次工作");
  expect(fs.readFileSync(target).equals(image)).toBe(true);
  expect(git(cwd, "ls-files")).not.toContain(".syn/attachments/");
  await check();

  // Subsequent worktree merge in the same project must NOT be blocked by locally kept untracked attachments.
  const t2 = await c.createThread({ projectId: p.projectId, entryId: "mock", useWorktree: true });
  const source2 = path.join(t2.worktree!.path, auto ? "子项目/a b" : "");
  fs.writeFileSync(path.join(source2, "第二轮.md"), "第二次合并");
  const { relPath: relPath2 } = await c.uploadAttachment(p.projectId, {
    fileName: "第二张.png",
    contentBase64: image.toString("base64"),
    threadId: t2.threadId,
  });
  expect(await c.mergeThreadWorktree(t2.threadId, true)).toMatchObject({ ok: true, cleanupStatus: "cleaned" });
  expect(fs.readFileSync(path.join(dest, "第二轮.md"), "utf8")).toBe("第二次合并");
  expect(fs.readFileSync(path.join(dest, relPath2)).equals(image)).toBe(true);
  expect(git(cwd, "ls-files")).not.toContain(".syn/attachments/");
});

// [旧预期：未配置忽略规则且仅含聊天图片时归档抛 409 拦截 → 新预期：归档原地冻结保留工作副本与聊天图片不丢图，永久删除 deleteThread 仍 409 拦住未迁移聊天附件，恢复并合并后原图留本机且非受管文件照常提交 → 依据：2026-12-31 13:43 老板拍板（v0.3.27 归档单条对话与自动归档原地冻结保留 worktree，永久删除仍 409 拦截）]
test("未配置忽略规则且只有聊天图片时：不产生多余提交、归档原地保留不丢图、永久删除先拦住、合并后保留原图且非受管文件照常提交", async () => {
  const { c, cwd, p, t, dest, source, image, relPath, target } = await unignoredUpload();
  fs.unlinkSync(path.join(source, "交接.md"));
  const head = git(cwd, "rev-parse", "HEAD");
  expect((await c.updateThread(t.threadId, { archived: true })).archived).toBe(true);
  expect(fs.readFileSync(path.join(source, relPath)).equals(image)).toBe(true);
  await expect(c.deleteThread(t.threadId)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("附件"),
  });
  expect((await c.updateThread(t.threadId, { archived: false })).archived).toBe(false);
  expect(await c.mergeThreadWorktree(t.threadId, true)).toMatchObject({ ok: true, cleanupStatus: "cleaned" });
  expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  expect(fs.readFileSync(target).equals(image)).toBe(true);
  expect(git(cwd, "ls-files")).not.toContain(".syn/attachments/");

  // Non-managed user files under .syn/attachments/ are NOT silently excluded when unignored.
  const t2 = await c.createThread({ projectId: p.projectId, entryId: "mock", useWorktree: true });
  fs.mkdirSync(path.join(t2.worktree!.path, ".syn", "attachments"), { recursive: true });
  fs.writeFileSync(path.join(t2.worktree!.path, ".syn", "attachments", "用户自建.txt"), "keep-in-git");
  expect(await c.mergeThreadWorktree(t2.threadId, true)).toMatchObject({ ok: true, cleanupStatus: "cleaned" });
  expect(git(cwd, "ls-files", "-z").split("\0")).toContain(".syn/attachments/用户自建.txt");
  expect(fs.readFileSync(path.join(dest, ".syn", "attachments", "用户自建.txt"), "utf8")).toBe("keep-in-git");
});

test("未配置忽略规则的副本清理前若出现其他未提交改动，拒绝清理并保住原副本", async () => {
  const { c, t, source, image, relPath } = await unignoredUpload();
  expect(await c.mergeThreadWorktree(t.threadId, false)).toMatchObject({ ok: true, cleanupStatus: "pending" });
  fs.writeFileSync(path.join(source, "额外改动.txt"), "unexpected");
  const cleaned = await c.cleanupThreadWorktree(t.threadId);
  expect(cleaned).toMatchObject({ ok: false, cleanupStatus: "failed" });
  expect(fs.existsSync(path.join(source, "额外改动.txt"))).toBe(true);
  expect(fs.readFileSync(path.join(source, relPath)).equals(image)).toBe(true);
});
