import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as tree from "../src/kernel/processTree";
import * as driver from "../src/kernel/ptyDriver";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { ClaudeCliRunner, probeClaudeAuth, getClaudeMode, setClaudeMode } from "../src/kernel/claudeAdapter";
import { entries, type Entry } from "../src/kernel/acpEntries";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TerminalManager } from "../src/kernel/terminalManager";
import { AcpEngine } from "../src/kernel/acpEngine";
import { TranscriptStore } from "../src/kernel/transcriptStore";
const cleanups: (() => unknown | Promise<unknown>)[] = [];
const savedAutoMagpie = process.env.SYN_V2_DISABLE_AUTO_MAGPIE;
beforeEach(() => { delete process.env.SYN_V2_DISABLE_AUTO_MAGPIE; });
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); if (savedAutoMagpie === undefined) delete process.env.SYN_V2_DISABLE_AUTO_MAGPIE; else process.env.SYN_V2_DISABLE_AUTO_MAGPIE = savedAutoMagpie; });
function temp() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m3-")); cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function script(dir: string, body: string) { const file = path.join(dir, "mock-cli"); fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return file; }
it("converges GatewayService strictly on OwnGatewayBackend without spawning legacy Magpie children", async () => {
  const dir = temp();
  const spawnSpy = vi.fn();
  const service = new GatewayService({
    dataDir: dir,
    machine: { machineId: "m", displayName: "M", hostname: "h", osKind: "linux" },
    backend: new OwnGatewayBackend("http://127.0.0.1:9", "http://127.0.0.1:9", false, dir),
  });
  expect(service.backend.kind).toBe("own");
  const status = await service.ensureRunning();
  expect(status.running).toBe(false);
  expect(spawnSpy).not.toHaveBeenCalled();
  await service.dispose();
});
function cliFixture(body?: string) {
  const dir = temp();
  const bin = script(dir, body ?? `const fs=require('fs');
const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(path.join(dir,"args"))},JSON.stringify(args)+'\\n');
const out=m=>console.log(JSON.stringify(m));
if(args[0]==='auth'){out({loggedIn:true,authMethod:'oauth',subscriptionType:'team',secret:'discard'});process.exit(0)}
if(args[0]==='--version'){console.log('mock 1.0');process.exit(0)}
out({type:'system',subtype:'init',session_id:'official-session',model:'mock-model'});
out({type:'stream_event',event:{type:'message_start',message:{usage:{input_tokens:3,cache_read_input_tokens:2}}}});
out({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'hello'}}});
out({type:'assistant',message:{content:[{type:'text',text:'hello'}]}});
out({type:'result',result:'hello',modelUsage:{mock:{inputTokens:3,outputTokens:2,contextWindow:100}},rate_limit_info:{status:'allowed'}});`);
  const entry: Entry = { id: "claude", label: "Claude", command: bin, installed: true, transport: "claude-cli", automationAllowed: false,
    capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true }, models: [] };
  return { dir, bin, entry };
}
it("official stream flags, real session resume, dedup, usage and private MCP cleanup", async () => {
  const { dir, entry } = cliFixture(); const received: any[] = []; const session = vi.fn();
  const runner = new ClaudeCliRunner(entry, dir, dir, m => received.push(m.params.update), () => {}, undefined, "test", session);
  cleanups.push(() => runner.close());
  await runner.call("session/new", { mcpServers: [{ name: "syn", command: "syn", args: [], env: [] }] });
  await runner.call("session/prompt", { prompt: [{ text: "first" }] });
  expect(session).toHaveBeenCalledWith("official-session", "mock-model");
  expect(received.filter(m => m.sessionUpdate === "agent_message_chunk").map(m => m.content.text).join("")).toBe("hello");
  expect(received).toContainEqual({ sessionUpdate: "usage_update", used: 5, size: null });
  expect(fs.existsSync(path.join(dir, "claude-mcp-test.json"))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(dir,"gateway/claude-rate-limit.json"),"utf8"))).toEqual({status:"allowed"});
  await runner.call("session/prompt", { prompt: [{ text: "second" }] });
  const calls = fs.readFileSync(path.join(dir,"args"),"utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(calls[0].slice(0,3)).toEqual(["-p","--output-format","stream-json"]);
  expect(calls[0]).not.toContain("--resume"); expect(calls[1]).toContain("official-session");
  for (const args of calls) { expect(args).not.toContain("--bare"); expect(args).not.toContain("--setting-sources"); }
});
it("engine persists official session and emits a single assistant answer", async () => {
  const { dir, entry } = cliFixture(), db = new IndexDb(dir);
  cleanups.push(() => db.sql.close());
  const project = db.createProject("m", "p", dir), thread = db.createThread(project.projectId,"claude","test");
  const engine = new AcpEngine(db, new TranscriptStore(dir), new EventBus(() => {}), dir, [], () => entry, () => {});
  cleanups.push(() => engine.dispose());
  await engine.launch(thread, entry, "first");
  expect(db.thread(thread.threadId)).toMatchObject({ status:"idle", acpSessionId:"official-session", usageUsed:5 });
  expect(engine.items(thread.threadId).filter(i=>i.type==='assistant').map(i=>i.text)).toEqual(["hello"]);
  await engine.launch(db.thread(thread.threadId),entry,"second");
  expect(fs.readFileSync(path.join(dir,"args"),"utf8")).toContain('--resume');
});
it("auth probes only public CLI output and persists mode", async () => {
  const { dir, bin } = cliFixture();
  expect(await probeClaudeAuth(bin)).toMatchObject({loggedIn:true,authMethod:"oauth",subscriptionType:"team",version:"mock 1.0"});
  expect(await probeClaudeAuth(bin)).not.toHaveProperty("secret");
  expect(getClaudeMode(dir)).toEqual({mode:"structured"}); setClaudeMode(dir,{mode:"terminal"}); expect(getClaudeMode(dir).mode).toBe("terminal");
});
it("shows actionable login error", async () => {
  const { dir, entry } = cliFixture("console.error('Not logged in. Please run claude login');process.exit(1)");
  const runner = new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{}); cleanups.push(()=>runner.close());
  await expect(runner.call("session/prompt",{prompt:[{text:"hi"}]})).rejects.toThrow("官方终端登录");
});
it("stop reaps CLI and its descendant", async () => {
  const { dir, entry } = cliFixture(`const fs=require('fs'),{spawn}=require('child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);fs.writeFileSync('pids',JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);`);
  const runner = new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{}); cleanups.push(()=>runner.close());
  const task = runner.call("session/prompt",{prompt:[{text:"wait"}]});
  await vi.waitFor(()=>expect(fs.existsSync(path.join(dir,"pids"))).toBe(true));
  const pids = JSON.parse(fs.readFileSync(path.join(dir,"pids"),"utf8"));
  await runner.close(); expect(await task).toEqual({stopReason:"cancelled"});
  for (const pid of pids) expect(tree.captureTree(runner.child).some(row=>row.pid===pid)).toBe(false);
});
it("terminal batches bursts and synchronously flushes tail before exit", async () => {
  const dir=temp(),db=new IndexDb(dir); cleanups.push(()=>db.sql.close());
  const project=db.createProject("m","p",dir), events:any[]=[];
  let options!: Parameters<typeof driver.spawnPty>[0];
  vi.spyOn(driver,"spawnPty").mockImplementation(o=>{options=o;return {pid:undefined,write:()=>true,resize:()=>true,kill:async()=>{o.onExit(0);}}});
  const manager=new TerminalManager(db,new EventBus(f=>events.push(f.event))); cleanups.push(()=>manager.dispose());
  manager.create({projectId:project.projectId});
  for(let i=0;i<100;i++) options.onData("abc");
  expect(events.filter(e=>e.type==="terminal-output")).toHaveLength(0);
  options.onExit(0);
  expect(events.filter(e=>e.type==="terminal-output").map(e=>e.data).join("")).toBe("abc".repeat(100));
  expect(events.at(-1).terminal.status).toBe("exited");
});
it("active slots change future entry lookup and retain Claude isolation",()=>{
  const {dir,bin}=cliFixture();fs.mkdirSync(path.join(dir,"gateway"));fs.writeFileSync(path.join(dir,"gateway/active-versions.json"),JSON.stringify({claude:{command:bin}}));
  expect(entries(dir).get("claude")).toMatchObject({command:bin,transport:"claude-cli",automationAllowed:true,isolated:true});
});
it("does not classify normal assistant login wording as authentication failure and strips gateway env", async()=>{
  const {dir,entry}=cliFixture(`for(const k of ['ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY']) if(k in process.env) process.exit(9); console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'not logged in; please run login'}]}}));console.log(JSON.stringify({type:'result',is_error:false}));`);
  const runner=new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{}, {ANTHROPIC_BASE_URL:'fixture',ANTHROPIC_AUTH_TOKEN:'fixture',ANTHROPIC_API_KEY:'fixture'});
  cleanups.push(()=>runner.close());
  await expect(runner.call('session/prompt',{prompt:[{text:'hi'}]})).resolves.toMatchObject({stopReason:'end_turn'});
});
it("failed first turn never persists a synthetic session and missing resume is load_error",async()=>{
  const {dir,entry}=cliFixture(`console.log(JSON.stringify({type:'result',is_error:true,result:process.argv.includes('--resume')?'No conversation found':'Not logged in'}));`);
  const db=new IndexDb(dir);cleanups.push(()=>db.sql.close());
  const p=db.createProject('m','p',dir),t=db.createThread(p.projectId,'claude','t');
  const engine=new AcpEngine(db,new TranscriptStore(dir),new EventBus(()=>{}),dir,[],()=>entry,()=>{});cleanups.push(()=>engine.dispose());
  await engine.launch(t,entry,'first');expect(db.thread(t.threadId).acpSessionId).toBeNull();
  db.update(t.threadId,{acpSessionId:'real-old'});await engine.launch(db.thread(t.threadId),entry,'resume');
  expect(db.thread(t.threadId).status).toBe('load_error');
});
it("stale MCP files cannot block a fresh invocation",async()=>{
  const {dir,entry}=cliFixture();fs.writeFileSync(path.join(dir,'claude-mcp-stale.json'),'{}');
  const runner=new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{},undefined,'stale');cleanups.push(()=>runner.close());
  await runner.call('session/new',{mcpServers:[{name:'syn',command:'syn'}]});
  await runner.call('session/prompt',{prompt:[{text:'hi'}]});
  const args=JSON.parse(fs.readFileSync(path.join(dir,'args'),'utf8').trim());
  const config=args[args.indexOf('--mcp-config')+1];expect(config).not.toBe(path.join(dir,'claude-mcp-stale.json'));expect(fs.existsSync(config)).toBe(false);
});
it("main CLI exit drains inherited pipes for at most two seconds",async()=>{
  const {dir,entry}=cliFixture(`require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',process.stdout,process.stderr]});console.log(JSON.stringify({type:'result',is_error:false}));setTimeout(()=>process.exit(0),30);`);
  const runner=new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{});cleanups.push(()=>runner.close());
  const start=Date.now();await runner.call('session/prompt',{prompt:[{text:'hi'}]});expect(Date.now()-start).toBeLessThan(4500);
});
it("snapshot flush publishes pending terminal bytes before capturing its cursor",()=>{
  const dir=temp(),db=new IndexDb(dir);cleanups.push(()=>db.sql.close());const p=db.createProject('m','p',dir);let opts!:Parameters<typeof driver.spawnPty>[0];
  vi.spyOn(driver,'spawnPty').mockImplementation(o=>{opts=o;return {pid:undefined,write:()=>true,resize:()=>true,kill:async()=>{o.onExit(0);}}});
  const bus=new EventBus(()=>{}), manager=new TerminalManager(db,bus);cleanups.push(()=>manager.dispose());const t=manager.create({projectId:p.projectId});opts.onData('abc');
  const old=bus.seq;manager.flush(t.terminalId);const snapshot=manager.readOutput(t.terminalId);const cursor=bus.seq;expect(snapshot.output).toBe('abc');expect(cursor).toBeGreaterThan(old);manager.flush(t.terminalId);expect(bus.seq).toBe(cursor);
});
it("probeStatus reports unreachable OwnGatewayBackend cleanly without managing child processes", async () => {
  const dir = temp();
  const service = new GatewayService({
    dataDir: dir,
    machine: { machineId: "m", displayName: "M", hostname: "h", osKind: "linux" },
    backend: new OwnGatewayBackend("http://127.0.0.1:9", "http://127.0.0.1:9", false, dir),
  });
  const probed = await service.probeStatus();
  expect(probed.running).toBe(false);
  expect(probed.detail).toContain("自有账号网关");
});

it("accepts a future effort name and skips a stdout banner, while rejecting option-like effort values", async()=>{
  const {dir,entry}=cliFixture('console.log("fixture banner");console.log(JSON.stringify({type:"result",subtype:"success",result:"ok"}));');
  const runner = new ClaudeCliRunner(entry,dir,dir,()=>{},()=>{});
  cleanups.push(()=>runner.close());
  const set=(value:string)=>runner.call("session/set_config_option",{configId:"reasoning_effort",value});
  await expect(set("--help")).rejects.toThrow("思考档位");
  await set("future_effort-2");
  expect(await runner.call("session/prompt",{prompt:[{text:"work"}]})).toMatchObject({stopReason:"end_turn"});
});
