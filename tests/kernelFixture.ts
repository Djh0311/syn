import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { onTestFinished, expect } from "vitest";
import { startKernel, type KernelOptions } from "../src/kernel/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import type { Entry } from "../src/kernel/acpEntries";
import { RemoteKernelClient } from "../src/shared/remoteClient";

const mock = (extraModels: string[]) => String.raw`
import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
const root = path.dirname(process.argv[1]);
const send = m=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\n");
const reply = (id,result={})=>send({id,result});
const update = (sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
let pending;
createInterface({input:process.stdin}).on("line",line=>{
  const {method,id,params:p,result}=JSON.parse(line);
  if(!method){
    fs.appendFileSync(path.join(root,"outcomes"),JSON.stringify(result)+"\n");
    if(pending){reply(pending.id,{stopReason:"end_turn"});pending=null;}
    return;
  }
  fs.appendFileSync(path.join(root,"calls"),JSON.stringify({method,params:p,pi:process.env.PI_CODING_AGENT_SESSION_DIR})+"\n");
  if(method==="initialize")return reply(id,{protocolVersion:1,agentCapabilities:fs.existsSync(path.join(root,"resume-only"))
    ? {loadSession:false,sessionCapabilities:{resume:true}} : fs.existsSync(path.join(root,"image-capable")) ? {loadSession:true,promptCapabilities:{image:true}} : {loadSession:true}});
  if(method==="session/new" && fs.existsSync(path.join(root,"reject-network-mcp")) && p.mcpServers.some(s=>s.type==="http" || s.type==="sse"))
    return send({id,error:{code:-32602,message:"MCP transport unsupported"}});
  if(method==="session/new")return reply(id,{sessionId:crypto.randomUUID(),models:{currentModelId:"dynamic",availableModels:${JSON.stringify([{modelId:"dynamic",name:"Mock"}, ...extraModels.map(modelId => ({modelId, name:modelId}))])}}});
  if(method==="session/load" && fs.existsSync(path.join(root,"fail"))){
    fs.unlinkSync(path.join(root,"fail"));return send({id,error:{code:-32603,message:"failed"}});
  }
  if(method==="session/load") return reply(id,{models:{currentModelId:"custom"}});
  if(method==="session/prompt"){
    // "calls" above retains the complete wire request. Match fixture commands against the user body.
    const fullPrompt = p.prompt[0].text;
    p.prompt[0].text = p.prompt[0].text.split("\n\n---\n\n").at(-1);
    const text=p.prompt[0].text;
    if (text === "vision-refusal" || text.includes("vision-refusal") && !p.prompt.some(block=>block.type==="image"))
      update(p.sessionId,{sessionUpdate:"user_message_chunk",content:{type:"text",text:fullPrompt}});
    if(p.prompt.some(block=>block.type==="image") && text==="vision-refusal")
      return send({id,error:{code:-32600,message:"Invalid request",data:{details:"model does not support vision"}}});
    if(text.endsWith("reject-bootstrap")) return send({id,error:{code:-32000}});
    if(text.endsWith("stop-refusal")) return reply(id,{stopReason:"refusal"});
    if(text==="segments" || text==="plain"){
      const chunk=text=>update(p.sessionId,{sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
      if(text==="segments"){
        chunk("说明");
        update(p.sessionId,{sessionUpdate:"tool_call",toolCallId:"segment-tool",title:""});
        update(p.sessionId,{sessionUpdate:"usage_update",used:"bad"});
      }
      chunk("最终回复");
      if(text==="segments"){
        const timer=setInterval(()=>{
          if(fs.existsSync(path.join(root,"finish"))){clearInterval(timer);reply(id,{stopReason:"end_turn"});}
        },10);
        return;
      }
      return reply(id,{stopReason:"end_turn"});
    }
    if(text==="orphan-group"){
      const script="import os,signal,sys,time\nif os.fork(): os._exit(0)\nos.setpgrp()\nwith open(sys.argv[1],'w') as f: f.write(str(os.getpid()))\nsignal.pause()";
      spawn("python3",["-c",script,path.join(root,"orphan")],{stdio:"ignore"});
      return;
    }
    if(text.endsWith("permission") || text==="large"){
      const rawInput=text==="large" ? "x".repeat(1024*1024) : {path:"note.md"};
      if(text==="large")update(p.sessionId,{sessionUpdate:"tool_call",toolCallId:"large",title:"Large",content:[{type:"content",content:{type:"text",text:rawInput}}],rawOutput:rawInput});
      pending={id};return send({id:"approval-rpc",method:"session/request_permission",params:{sessionId:p.sessionId,toolCall:{title:"Write file",kind:"edit",rawInput},options:[{kind:"allow_once",name:"Allow",optionId:"yes"}]}});
    }
    if(text==="tree"){
      const script="const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{detached:true,stdio:'ignore'});fs.writeFileSync(process.argv[1],JSON.stringify([process.ppid,process.pid,c.pid]));process.on('SIGTERM',()=>{});c.on('exit',()=>process.exit(0));";
      spawn(process.execPath,["-e",script,path.join(root,"pids")],{stdio:"ignore"});
      process.on("SIGTERM",()=>{});
      return;
    }
    update(p.sessionId,{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"thinking"}});
    for(const delta of ["answer ",text])update(p.sessionId,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:delta}});
    update(p.sessionId,{sessionUpdate:"tool_call",toolCallId:"a",kind:"edit",title:"Edit",locations:[{path:"note.md"}]});
    update(p.sessionId,{sessionUpdate:"tool_call_update",toolCallId:"a",status:"completed"});
    update(p.sessionId,{sessionUpdate:"usage_update",used:10,size:100});
    return reply(id,{stopReason:"end_turn"});
  }
  if(id!==undefined)reply(id);
});
`;
export async function fixture({ mockModelIds = [], ...extra }: KernelOptions & { mockModelIds?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v2-test-"));
  const script = path.join(root, "mock.mjs"),
    token = extra.authToken ?? randomUUID();
  fs.writeFileSync(script, mock(mockModelIds));
  const dataDir = extra.dataDir ?? path.join(root, "data");
  const entries: Entry[] = ["mock", "lenny"].map((id) => ({
    id,
    label: id,
    command: process.execPath,
    args: [script],
    installed: true,
    capabilities: { nativeCompact: false, mcp: id === "mock", loadSession: true, cancel: true },
    models: [],
  }));
  const resolveFixtureUrl = (raw: string | undefined, livePort: string) =>
    !raw?.trim() || new RegExp(`:(?:${livePort})(?:/|$)`).test(raw.trim())
      ? "http://127.0.0.1:1"
      : raw.trim();
  const fixtureOwnGatewayUrl = resolveFixtureUrl(process.env.SYN_OWN_GATEWAY_URL, "3460");
  const fixtureOwnMcpUrl = resolveFixtureUrl(process.env.SYN_OWN_MCP_URL, "3450");
  const fixtureId = randomUUID().slice(0, 8);
  const defaultFixtureMachine: {
    machineId: string;
    displayName: string;
    hostname: string;
    osKind: "wsl" | "mac" | "linux" | "win";
  } = {
    machineId: `mach-fixture-${fixtureId}`,
    displayName: `Fixture ${fixtureId}`,
    hostname: `host-fixture-${fixtureId}`,
    // [旧预期：固定 Linux → 新预期：按宿主识别系统且保持机器、节点和主机名各异 → 依据：波次 2 运维任务按真实系统注册]
    osKind: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : /microsoft/i.test(os.release()) ? "wsl" : "linux",
  };
  const machineFile = path.join(dataDir, "machine.json");
  let fixtureMachine = defaultFixtureMachine;
  if (fs.existsSync(machineFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(machineFile, "utf8")) as Record<string, unknown>;
      if (
        typeof existing.machineId === "string" &&
        typeof existing.displayName === "string" &&
        typeof existing.hostname === "string" &&
        (existing.osKind === "wsl" || existing.osKind === "mac" || existing.osKind === "linux" || existing.osKind === "win")
      ) {
        fixtureMachine = {
          machineId: existing.machineId,
          displayName: existing.displayName,
          hostname: existing.hostname,
          osKind: existing.osKind,
        };
      }
    } catch {
      // Preserve malformed machine.json fixtures as-is so error-handling tests keep working.
    }
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(machineFile, JSON.stringify(fixtureMachine, null, 2) + "\n", "utf8");
  }
  const defaultGatewayService = new GatewayService({
    dataDir, magpieConfigDir: root, lennyDir: root,
    ownGatewayUrl: fixtureOwnGatewayUrl,
    ownMcpUrl: fixtureOwnMcpUrl,
    machine: fixtureMachine,
    execFileImpl: async () => { throw Error("No gateway process in ACP fixture"); },
    claudeStatusProvider: () => ({loggedIn:false}),
  });
  defaultGatewayService.modelCatalog = async () => null;
  const options = {
    dataDir,
    ...("kbDir" in extra ? {} : { kbDir: path.join(dataDir, "kb-sandbox") }),
    authToken: token,
    entries,
    entriesFile: path.join(root, "entries.json"),
    port: 0,
    disableAutoMagpie: true,
    gatewayService: defaultGatewayService,
    ...extra,
  };
  let kernel = await startKernel(options);
  const f = {
    root,
    dataDir,
    client: new RemoteKernelClient(kernel.baseUrl, { token }),
    get kernel() { return kernel; },
    get url() {
      return kernel.baseUrl;
    },
    dispose: () => kernel.dispose(),
    async restart(whileStopped?: () => void) {
      await kernel.dispose();
      whileStopped?.();
      kernel = await startKernel(options);
      f.client = new RemoteKernelClient(kernel.baseUrl, { token });
    },
    calls: () =>
      (fs.existsSync(path.join(root, "calls"))
        ? fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n")
        : []
      ).map((s) => JSON.parse(s)),
    project: () => f.client.createProject({ name: "mock", cwd: root }),
    async thread(entryId = "mock") {
      return f.client.createThread({ projectId: (await f.project()).projectId, entryId });
    },
    async done(id: string) {
      await expect
        .poll(async () => (await f.client.getThreadDetail(id)).thread.status, { interval: 10 })
        .toBe("idle");
      return f.client.getThreadDetail(id);
    },
    message: (id: string, text: string, requestId: string = randomUUID()) =>
      f.client.sendMessage(id, { text, requestId }),
  };
  onTestFinished(async () => {
    await kernel.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return f;
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
