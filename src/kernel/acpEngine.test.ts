import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "../../tests/kernelFixture";
import { AcpEngine } from "./acpEngine";
import { IndexDb } from "./db";
import { EventBus } from "./eventBus";
import { TranscriptStore } from "./transcriptStore";
import { Rpc, type RpcData, rpcFailure, controlTimeoutMs } from "./acpRpc";
import { normalizeModelId } from "./claudeAdapter";
import { readRequestLedger } from "./usage/requestLedger";

it("puts a new turn UUID on every prompt of a reused session and retains call IDs across updates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-acp-turn-test-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, "agent.cjs");
  fs.writeFileSync(script, `
    const fs = require("node:fs");
    const emit = value => console.log(JSON.stringify({jsonrpc: "2.0", ...value}));
    require("node:readline").createInterface({input: process.stdin}).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") return emit({id, result:{protocolVersion:1}});
      if (method === "session/new") return emit({id, result:{sessionId:"reused-session"}});
      if (method !== "session/prompt") return emit({id, result:{}});
      const { sessionId, _meta: { turnId } } = params;
      fs.appendFileSync(__dirname + "/prompt-ids", JSON.stringify({ sessionId, turnId }) + "\\n");
      for (const suffix of ["first", "second"]) emit({method:"session/update", params:{sessionId,
        update:{sessionUpdate:"usage_update", used:10, size:100, usage:{callIds:[turnId + "." + suffix]}}}});
      emit({id, result:{stopReason:"end_turn", usage:{inputTokens:30, outputTokens:5, callIds:[turnId + ".last"]}}});
    });
  `, { mode: 0o600 });
  const f = await fixture({ entries: [{ id: "mock", label: "Mock", installed: true, command: process.execPath,
    args: [script], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true }, models: [] }] });
  const { threadId } = await f.thread();
  for (const prompt of ["one", "two"]) {
    await f.message(threadId, prompt);
    await f.done(threadId);
  }
  const prompts: { sessionId: string; turnId: string }[] = fs.readFileSync(path.join(root, "prompt-ids"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  expect(prompts).toHaveLength(2);
  expect(new Set(prompts.map(p => p.sessionId)).size).toBe(1);
  expect(new Set(prompts.map(p => p.turnId)).size).toBe(2);
  // [旧预期：ledgerRows(f.dataDir) → 新预期：readRequestLedger(f.dataDir).rows → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(f.dataDir).rows;
  expect(rows).toHaveLength(2);
  for (const { turnId } of prompts) {
    expect(turnId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(rows.find(row => row.turnId === turnId)).toMatchObject({
      turnId, callIds: [turnId + ".first", turnId + ".second", turnId + ".last"], inputTokens: 30, outputTokens: 5,
    });
  }
});

it("keeps exact model names and normalizes only an advertised effort alias", () => {
  const legacy = "gpt-6.2-astra-high", canonical = "gpt-6.2-astra[high]";
  expect(normalizeModelId(legacy, [canonical])).toBe(canonical);
  expect(normalizeModelId(legacy, [legacy, canonical])).toBe(legacy);
  expect(normalizeModelId(legacy, [])).toBe(legacy);
});

it("allows 90 seconds for cold handshakes and 45 for short controls", () => {
  for (const method of ["initialize", "session/new", "session/load", "session/resume"]) expect(controlTimeoutMs(method)).toBe(90000);
  expect(controlTimeoutMs("session/set_model")).toBe(45000);
});

it("validates Codex session options and retries a rejected first model with session/new", async () => {
  const canonical = "gpt-6.2-astra[high]";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-codex-options-"));
  onTestFinished(() => fs.rmSync(dir, {recursive:true,force:true}));
  const script = path.join(dir, "agent.mjs");
  const f = await fixture({mockModelIds:[canonical], entries:[{id:"codex",label:"Codex",command:process.execPath,
    args:[script], installed:true, models:[], capabilities:{nativeCompact:false, mcp:false, loadSession:true, cancel:true}}]});
  const agent = fs.readFileSync(path.join(f.root,"mock.mjs"), "utf8");
  fs.writeFileSync(script, agent.replace('if(method==="initialize")', `
    if(method==="session/prompt" && fs.existsSync(path.join(root,"exit"))) process.exit(23);
    if(method==="session/set_model" && p.modelId==="missing") return send({id,error:{code:-32602,message:"Invalid params"}});
    if(method==="session/set_model" && fs.existsSync(path.join(root,"auth"))) return send({id,error:{code:-32000,message:"Authentication required"}});
    if(method==="session/set_model" && fs.existsSync(path.join(root,"reject"))) {
      return send({id,error:{code:-32603,message:"Internal error",data:{details:"Unsupported format of modelId: sk-" + "A".repeat(40)}}});
    }
    if(method==="initialize")`));
  const id = (await f.thread("codex")).threadId;
  const runFailure = async (modelId: string, reason: string) => {
    await f.client.updateThread(id,{modelId});
    await f.message(id, "plain");
    await expect.poll(async () => (await f.client.getThreadDetail(id)).thread.errorMessage).toContain(reason);
    const {thread, items} = await f.client.getThreadDetail(id);
    expect(thread.errorMessage).not.toContain("sk-" + "A".repeat(40));
    expect(thread.acpSessionId).toBeFalsy();
    expect(items).toContainEqual(expect.objectContaining({type:"system_error",message:thread.errorMessage}));
    expect(fs.readFileSync(path.join(f.dataDir,"logs/kernel.log"),"utf8")).toContain(reason);
  };
  await runFailure("missing","Invalid params");
  const calls = () => fs.readFileSync(path.join(dir,"calls"),"utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls().filter(c => c.method === "session/set_model")).toHaveLength(1);
  fs.writeFileSync(path.join(dir,"auth"), "");
  await runFailure("gpt-6.2-astra-high","智能体登录已失效，请重新登录");
  fs.unlinkSync(path.join(dir,"auth"));
  fs.writeFileSync(path.join(dir,"reject"), "");
  await runFailure("gpt-6.2-astra-high","不支持所选模型格式");
  fs.unlinkSync(path.join(dir,"reject"));
  fs.writeFileSync(path.join(dir,"exit"), "");
  await runFailure("gpt-6.2-astra-high","退出码 23");
  fs.unlinkSync(path.join(dir,"exit"));
  await f.message(id,"plain");
  expect((await f.done(id)).thread.acpSessionId).toBeTruthy();
  expect(calls().filter(c => c.method === "session/set_model").map(c => c.params.modelId)).toEqual(["missing",canonical,canonical,canonical,canonical]);
  expect(calls().some(c => c.method === "session/load")).toBe(false);
});

function negotiation(reply: (method: string, params: RpcData, rpc: Rpc) => RpcData) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-negotiation-"));
  const db = new IndexDb(dir);
  const entry = { id:"mock", label:"Mock", installed:true, models:[], command:process.execPath,
    args:["-e","process.stdin.resume()"], capabilities:{nativeCompact:false,mcp:false,loadSession:true,cancel:true} };
  const engine = new AcpEngine(db, new TranscriptStore(dir), new EventBus(() => {}), dir, [], () => entry, () => {});
  const project = db.createProject("machine", "project", dir);
  const call = vi.spyOn(Rpc.prototype, "call").mockImplementation(async function (this: Rpc, method, params) {
    return reply(method, params, this);
  });
  onTestFinished(async () => {
    await engine.dispose();
    call.mockRestore();
    db.sql.close();
    fs.rmSync(dir, {recursive:true, force:true});
  });
  return {engine, db, entry, project, call};
}

it("preserves an existing session without writing its ID when interrupted load and fallback new both fail", async () => {
  const {engine,db,entry,project,call} = negotiation(method => {
    if (method === "session/load" || method === "session/new") throw Error("fixture failure");
    return {};
  });
  const id = db.createThread(project.projectId, entry.id, "replace").threadId;
  const old = db.update(id, {acpSessionId:"previous"});
  const writes = vi.spyOn(db, "update");
  await engine.launch(old, entry, "continue", false, {interruptedTask:"previous task"});
  expect(call.mock.calls.map(([method]) => method)).toEqual(["initialize","session/load","initialize","session/new"]);
  expect(db.thread(id).acpSessionId).toBe("previous");
  expect(writes.mock.calls.filter(([,patch]) => "acpSessionId" in patch)).toHaveLength(0);
});

it("uses set_model for an advertised compound ID when config only lists its base", async () => {
  const {engine,db,entry,project,call} = negotiation(method => method === "session/new" ? {
    sessionId:"new", models:{availableModels:[{modelId:"x[high]"}]},
    configOptions:[{id:"model",currentValue:"x",options:[{value:"x"}]}],
  } : {});
  const t = db.createThread(project.projectId,entry.id,"compound","x[high]");
  await engine.launch(t, entry, "hello");
  expect(call).toHaveBeenCalledWith("session/set_model", {sessionId:"new",modelId:"x[high]"});
  expect(call.mock.calls.at(-1)?.[0]).toBe("session/prompt");
  expect(db.thread(t.threadId).status).toBe("idle");
});

it.each([["high","low",false],["low","high",true]] as const)(
  "validates high against the destination effort options after switching from %s to %s and skips unsupported effort without failing", async (before, after, supported) => {
    const options = (base:string, effort:string) => [
      {id:"model", currentValue:base, options:[{value:"A"},{value:"B"}]},
      {id:"reasoning_effort",currentValue:effort,options:[{value:effort}]},
    ];
    const {engine,db,entry,project,call} = negotiation((method, params) => {
      if (method === "session/new") return {sessionId:"new", configOptions:options("A",before)};
      if (method === "session/set_config_option" && params.configId === "reasoning_effort")
        return {configOptions:options("B",after)};
      if (method === "session/set_config_option") return {configOptions:options("B",after)};
      return {};
    });
    const t = db.createThread(project.projectId,entry.id,"switch","B[high]");
    await engine.launch(t, entry, "hello");
    const thread = db.thread(t.threadId);
    expect(call).toHaveBeenCalledWith("session/set_config_option", {sessionId:"new",configId:"model",value:"B"});
    expect(call.mock.calls.some(([method]) => method === "session/prompt")).toBe(true);
    expect(thread.status).toBe("idle");
    if (supported) {
      expect(call).toHaveBeenCalledWith("session/set_config_option", {sessionId:"new", configId:"reasoning_effort", value:"high"});
    } else {
      expect(call).not.toHaveBeenCalledWith("session/set_config_option", {sessionId:"new", configId:"reasoning_effort", value:"high"});
    }
  });

it("rolls back a newly written ID when the first prompt is cancelled without activity", async () => {
  const {engine,db,entry,project} = negotiation(method => {
    if (method === "session/new") return {sessionId:"unused"};
    if (method === "session/prompt") return {stopReason:"cancelled"};
    return {};
  });
  const t = db.createThread(project.projectId,entry.id,"cancel");
  await engine.launch(t, entry, "hello");
  expect(db.thread(t.threadId).acpSessionId).toBeFalsy();
});

it.each([["codex", "new-high"], ["agy", "new-high"], ["lenny", "new-high"]])(
  "%s sends the native ID directly on a degraded list", async (id, expected) => {
    const {engine,db,entry,project,call} = negotiation((method, _params, rpc) => {
      if (method === "session/new") {
        return {sessionId:"sid",
          configOptions:[{id:"model",currentValue:"old",options:[{value:"old"}]},
            {id:"reasoning_effort",currentValue:"low",options:[{value:"low"}]}]};
      }
      if (method === "session/prompt") {
        rpc.child.stdout?.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sid",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
              },
            }) + "\n",
          ),
        );
      }
      return {};
    });
    entry.id = id;
    const thread = db.createThread(project.projectId,id,"test","new-high");
    await engine.launch(thread,entry,"hello");
    expect(call.mock.calls.filter(([m]) => m.startsWith("session/set"))).toEqual([["session/set_model",{sessionId:"sid",modelId:expected}]]);
    expect(db.thread(thread.threadId).status).toBe("idle");
  });

it.each([-32601,-32602,-32000,-32603,"timeout","process-exit"])("limits config fallback for %s", async code => {
  const {engine,db,entry,project,call} = negotiation(method => {
    if (method === "session/new") return {sessionId:"sid",configOptions:[
      {id:"model",currentValue:"old",options:[{value:"new"}]},
      {id:"reasoning_effort",currentValue:"low",options:[{value:"high"}]}]};
    if (method.startsWith("session/set")) throw Object.assign(Error("fixture"),{code});
    return {};
  });
  const thread = db.createThread(project.projectId,entry.id,"test","new[high]");
  await engine.launch(thread,entry,"hello");
  expect(call.mock.calls.filter(([m]) => m === "session/set_model")).toHaveLength(code === -32601 || code === -32602 ? 1 : 0);
  expect(db.thread(thread.threadId).status).toBe("error");
});

it("strips persisted ACP output before any delta, tool write or usage update and reports unmatched replay once", async () => {
  const f = await fixture();
  const script = path.join(f.root,"mock.mjs");
  fs.writeFileSync(script, fs.readFileSync(script,"utf8").replace('if(method==="session/prompt"){', `
    if(method==="session/prompt"){
      const text = p.prompt[0].text;
      const sendChunk = (sessionUpdate,text) => update(p.sessionId,{sessionUpdate,content:{type:"text",text}});
      const replay = text.endsWith("second") || text.endsWith("third");
      sendChunk("user_message_chunk", replay ? "a historical prompt" : text.slice(0,3));
      if (!replay) sendChunk("user_message_chunk",text.slice(3));
      sendChunk("agent_thought_chunk","old reasoning");
      update(p.sessionId,{sessionUpdate:"tool_call",toolCallId:"same",kind:"edit",rawInput:{path:replay?"duplicate.md":"first.md"}});
      sendChunk("agent_message_chunk","old answer");
      if (replay) {
        update(p.sessionId,{sessionUpdate:"usage_update",used:135,size:999});
        sendChunk("agent_message_chunk","new answer");
      }
      return reply(id,{stopReason:"end_turn"});
    }
    if(false){`));
  const {threadId:id} = await f.thread();
  for (const prompt of ["first","second","third"]) {
    const emitted = vi.spyOn(EventBus.prototype,"emit");
    try {
      await f.message(id,prompt);
      const detail = await f.done(id);
      if (prompt !== "first") {
        const events = emitted.mock.calls.map(([event]) => event.type);
        expect(events).not.toContain("assistant-delta");
        expect(events).not.toContain("thought-delta");
        expect(events).not.toContain("usage-update");
        expect(events).not.toContain("touched-files-updated");
      }
      expect(detail.items.filter(item => item.type === "tool_call")).toHaveLength(1);
      const latest = detail.items.filter(i => i.type === "assistant").at(-1);
      expect(latest?.text).toBe(prompt === "first" ? "old answer" : prompt === "second" ? "new answer" : "检测到 ACP 历史重放，已拦截重复内容");
    } finally { emitted.mockRestore(); }
  }
  expect(fs.readFileSync(path.join(f.dataDir,"logs/ux-friction.jsonl"),"utf8")).toContain("acp_history_replay");
});

it("shares one pending probe, sends a prompt before probe completion and preserves the last catalog on failure", async () => {
  let started!: () => void, reject!: (reason: Error) => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<never>((_, r) => { reject = r; });
  const {engine,db,entry,project,call} = negotiation(method => {
    if (method === "session/new") { started(); return blocked; }
    if (method === "session/load") return {models:{currentModelId:"active"}};
    return {};
  });
  const known = {...entry, models:[{modelId:"known",name:"known"}],defaultModelId:"known"};
  const first = engine.probe(known,project.cwd);
  await pending;
  const second = engine.probe(known,project.cwd);
  const thread = db.createThread(project.projectId,entry.id,"probe","active");
  await engine.launch(db.update(thread.threadId,{acpSessionId:"sid"}), entry, "hello");
  expect(call.mock.calls.filter(([m]) => m === "session/new")).toHaveLength(1);
  expect(call.mock.calls.at(-1)?.[0]).toBe("session/prompt");
  expect(call).toHaveBeenCalledWith("session/prompt", expect.objectContaining({sessionId:"sid"}), 21600000);
  reject(Error("fixture probe failure"));
  await Promise.all([first,second]);
  expect(known).toMatchObject({models:[{modelId:"known"}],defaultModelId:"known"});
});

it("does not retry a rejected model control after stop", async () => {
  let started!: () => void;
  let reject!: (error: Error) => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<never>((_, r) => { reject = r; });
  const {engine, db, entry, project, call} = negotiation(method => {
    if (method === "session/new") return {sessionId:"sid", configOptions:[{id:"model",currentValue:"old",options:[{value:"new"}]}]};
    if (method === "session/set_config_option") { started(); return response; }
    return {};
  });
  const thread = db.createThread(project.projectId, entry.id, "stop", "new");
  const running = engine.launch(thread, entry, "hello");
  await waiting;
  const stopping = engine.cancel(thread.threadId);
  reject(Object.assign(Error("Invalid params"), { code:-32602 }));
  await Promise.all([running, stopping]);
  expect(call.mock.calls.map(([method]) => method)).not.toContain("session/set_model");
  expect(call.mock.calls.map(([method]) => method)).not.toContain("session/prompt");
});

it("keeps the cached catalog and default after a soft-empty probe", async () => {
  const {engine,entry,project} = negotiation(() => ({sessionId:"sid"}));
  const cached = {...entry, models:[{modelId:"cached",name:"Cached"}], defaultModelId:"cached"};
  await engine.probe(cached, project.cwd);
  expect(cached.models).toEqual([{modelId:"cached",name:"Cached"}]);
  expect(cached.defaultModelId).toBe("cached");
});

it.each([200, Infinity])("bounds restored default negotiation with a %s ms probe", async latency => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  const {engine,db,entry,project,call} = negotiation(method => {
    if (method === "session/load") return {models:{currentModelId:"override"}};
    if (method === "session/new") return new Promise(resolve => {
      if (Number.isFinite(latency)) setTimeout(() => resolve({models:{currentModelId:"default-x",availableModels:[]}}), latency);
    });
    return {};
  });
  const thread = db.createThread(project.projectId,entry.id,"restored");
  try {
    const running = engine.launch(db.update(thread.threadId,{acpSessionId:"sid"}), entry, "hello");
    await vi.advanceTimersByTimeAsync(Math.min(5000, latency) - 1);
    expect(call.mock.calls.some(([m]) => m === "session/prompt")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    if (latency === Infinity) expect(call.mock.calls.at(-1)?.[0]).toBe("session/prompt");
    // probeOnce closes its short-lived fixture process before publishing the result.
    vi.useRealTimers();
    await running;
    const methods = call.mock.calls.map(([m]) => m);
    expect(methods.at(-1)).toBe("session/prompt");
    if (latency === Infinity) {
      expect(fs.readFileSync(path.join(project.cwd,"logs/kernel.log"),"utf8").match(/入口默认模型未及时确认，本轮沿用会话当前模型/g)).toHaveLength(1);
    } else {
      expect(call).toHaveBeenCalledWith("session/set_model",{sessionId:"sid",modelId:"default-x"});
      expect(methods.indexOf("session/set_model")).toBeLessThan(methods.indexOf("session/prompt"));
    }
  } finally { vi.useRealTimers(); }
});

type ReplayFrame = [kind: "user" | "assistant" | "tool", text: string];
async function replayFixture(turns: ReplayFrame[][]) {
  const f = await fixture();
  const script = path.join(f.root, "mock.mjs");
  const dispatch = `
    if(method==="session/prompt"){
      const frames = ${JSON.stringify(turns)}[globalThis.turnIndex ?? 0];
      globalThis.turnIndex = (globalThis.turnIndex ?? 0) + 1;
      for (const [kind,text] of frames) {
        if (kind==="tool") update(p.sessionId,{sessionUpdate:"tool_call",toolCallId:text,kind:"edit",locations:[{path:"replayed.md"}]});
        else update(p.sessionId,{sessionUpdate:kind==="user"?"user_message_chunk":"agent_message_chunk",content:{type:"text",text}});
      }
      return reply(id,{stopReason:"end_turn"});
    }
    if(false){`;
  fs.writeFileSync(script,fs.readFileSync(script,"utf8").replace('if(method==="session/prompt"){',dispatch));
  const {threadId} = await f.thread();
  return {f,threadId,async send(text:string) { await f.message(threadId,text); return f.done(threadId); }};
}
const replayWarning = "检测到 ACP 历史重放，已拦截重复内容";
it.each([
  ["shared English prefix","OK earlier","OK",false,false],
  ["shared Chinese prefix","好的，A","好的",false,false],
  ["current prompt echo","earlier","prior",true,false],
  ["unmatched final segment","earlier","prior",false,true],
] as const)("isolates replay segments for %s", async (_, first, second, echo, mismatch) => {
  const tail: ReplayFrame[] = [["user","u1"],["assistant",first],["user","u2"],["assistant",mismatch?"unmatched":second]];
  if (echo) tail.push(["user","current"]);
  tail.push(["assistant","NEW"]);
  const {f,send} = await replayFixture([[["assistant",first]],[["assistant",second]],tail]);
  await send("u1"); await send("u2");
  const events = vi.spyOn(EventBus.prototype,"emit");
  try {
    const detail = await send("current");
    expect(detail.items.filter(i => i.type === "assistant").map(i => i.text)).toEqual([first,second,mismatch?replayWarning:"NEW"]);
    expect(events.mock.calls.filter(([e]) => e.type === "assistant-delta")).toHaveLength(0);
    if (mismatch) {
      expect(fs.readFileSync(path.join(f.dataDir,"logs/kernel.log"),"utf8").split("\n").filter(l=>l.includes(replayWarning))).toHaveLength(1);
      expect(fs.readFileSync(path.join(f.dataDir,"logs/ux-friction.jsonl"),"utf8").trim().split("\n")).toHaveLength(1);
    }
  } finally { events.mockRestore(); }
});

it.each(["read error","bad JSON"])("freezes replay on %s and permits the next ordinary turn", async mode => {
  const {f,threadId,send} = await replayFixture([[["assistant","OLD"]],[["user","old"],["tool","unknown"],["assistant","OLD"],["assistant","leak"]],[["assistant","ordinary"]]]);
  await send("old");
  const file = path.join(f.dataDir,"threads",threadId+".jsonl");
  const read = TranscriptStore.prototype.readWithMeta;
  let injected = false;
  if (mode === "bad JSON") fs.appendFileSync(file,"bad json\n");
  const spy = vi.spyOn(TranscriptStore.prototype,"readWithMeta").mockImplementation(function(this:TranscriptStore,id) {
    if (mode === "read error" && !injected && new Error().stack?.includes("AcpEngine.receive")) {
      injected = true;
      throw Error("fixture read failure");
    }
    return read.call(this,id);
  });
  const events = vi.spyOn(EventBus.prototype,"emit");
  try {
    const detail = await send("different");
    expect(injected).toBe(mode === "read error");
    expect(detail.items.filter(i=>i.type==="assistant").map(i=>i.text)).toEqual(["OLD",replayWarning]);
    expect(detail.items.filter(i=>i.type==="tool_call")).toHaveLength(0);
    expect(events.mock.calls.filter(([e]) => e.type==="assistant-delta" || e.type==="touched-files-updated")).toHaveLength(0);
    expect((await send("next")).items.filter(i=>i.type==="assistant").at(-1)?.text).toBe("ordinary");
  } finally { spy.mockRestore(); events.mockRestore(); }
});

it("drops internal replay after an empty assistant chunk", async () => {
  const {entry,db,project,engine} = negotiation(() => ({}));
  const script = path.join(project.cwd,"internal.cjs");
  fs.writeFileSync(script,`require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line);
    if(method==="session/prompt") for(const [kind,text] of [["agent_message_chunk",""],["user_message_chunk","old prompt"],["agent_message_chunk","OLD"]])
      console.log(JSON.stringify({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:kind,content:{text}}}}));
    console.log(JSON.stringify({id,result:method==="session/new"?{sessionId:"sid"}:{stopReason:"end_turn"}}));
  });`);
  vi.mocked(Rpc.prototype.call).mockRestore();
  entry.args = [script];
  const t = db.createThread(project.projectId,entry.id,"internal");
  const result = {timeoutMs:3000,text:""};
  await engine.launch(t,entry,"handoff",false,{},result);
  expect(result).toMatchObject({text:"",stopReason:"end_turn"});
  expect(await engine.runInternalFlush(t.threadId,"handoff")).toBeNull();
});
