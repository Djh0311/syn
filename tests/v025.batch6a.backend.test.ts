import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import { writeVerifiedAttachmentFile, stageAssistantImageAttachment, promoteStagedAssistantImage } from "../src/kernel/filePreview";
import { redactSecrets, createPublicStreamSanitizer } from "../src/shared/redaction";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { TranscriptItem } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";

function tmpdir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-b6a-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("F-04 darwin attachments upload, reject symlinked attachment root, and promote native image blocks", () => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  onTestFinished(() => platform.mockRestore());
  const cwd = tmpdir();
  const uploaded = writeVerifiedAttachmentFile(cwd, "upload.png", png);
  expect(fs.readFileSync(uploaded.absPath)).toEqual(png);
  const pdf = Buffer.from("%PDF-1.4 fixture");
  const pdfOut = writeVerifiedAttachmentFile(cwd, "upload.pdf", pdf);
  expect(fs.readFileSync(pdfOut.absPath)).toEqual(pdf);

  const staged = stageAssistantImageAttachment(cwd, "image/png", png.toString("base64"));
  expect(staged.ok).toBe(true);
  if (!staged.ok) throw Error("stage failed");
  const promoted = promoteStagedAssistantImage(cwd, staged.staged);
  expect(promoted).toMatchObject({ mimeType: "image/png", sizeBytes: png.length });
  expect(fs.readFileSync(path.join(cwd, promoted!.relPath))).toEqual(png);

  const evilCwd = tmpdir(), outside = tmpdir();
  fs.mkdirSync(path.join(evilCwd, ".syn"), { recursive: true });
  fs.symlinkSync(outside, path.join(evilCwd, ".syn", "attachments"), "dir");
  expect(() => writeVerifiedAttachmentFile(evilCwd, "blocked.png", png)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(fs.readdirSync(outside)).toEqual([]);
});

test("F-11 masks quoted header values without leaking or eating suffixes, consistently across stream cuts", () => {
  const cases: [string, string, string[]][] = [
    ['Cookie: sessionToken="q8ZkP2mLx7NvR4tYw9Hc"; theme=dark', "Cookie: [REDACTED]", ["q8ZkP2mLx7NvR4tYw9Hc"]],
    ['curl -H "Cookie: prefs=1; auth=\\"Zx81kLmN0pQrS7tUv\\"" https://x', 'curl -H "Cookie: [REDACTED]" https://x', ["Zx81kLmN0pQrS7tUv"]],
    ['Set-Cookie: sid2="AbCdEf123456GhIjKl"; Path=/', "Set-Cookie: [REDACTED]", ["AbCdEf123456GhIjKl"]],
    ['Authorization: Bearer "secret-token-value"', "Authorization: [REDACTED]", ["secret-token-value"]],
  ];
  for (const [input, expected, secrets] of cases) {
    expect(redactSecrets(input)).toBe(expected);
    for (let cut = 1; cut < input.length; cut++) {
      const sanitizer = createPublicStreamSanitizer();
      const streamed = sanitizer.push(input.slice(0, cut)) + sanitizer.push(input.slice(cut)) + sanitizer.flush();
      expect(streamed).toBe(expected);
      for (const secret of secrets) expect(streamed).not.toContain(secret);
    }
  }
  expect(redactSecrets('{"Cookie":"id=marker123","Set-Cookie":"s=marker123"}')).toBe('{"Cookie":[REDACTED],"Set-Cookie":[REDACTED]}');
  const multiline = createPublicStreamSanitizer();
  expect(multiline.push('Cookie: sid=abc123456789\nnext output')).toBe('Cookie: [REDACTED]\nnext output');
  expect(multiline.flush()).toBe('');
});

test("F-15 recovery replay keeps newest main-log content at the recovery anchor and folds linearly", () => {
  const dir = tmpdir(), store = new TranscriptStore(dir), threadId = "thread";
  const item = (itemId: string, text: string, createdAt = "2026-01-01T00:00:00.000Z") =>
    TranscriptItem.parse({ itemId, threadId, type: "assistant", text, status: "streaming", createdAt, updatedAt: createdAt });
  store.append(item("before", "before"));
  store.append(item("tool", "stale"));
  store.append(item("after", "after"));
  store.insertRecoveryBatch(threadId, "after", [item("tool", "recovered")]);
  store.append({ ...item("tool", "completed"), status: "completed" } as never);
  const rows = store.read(threadId);
  expect(rows.map((row) => row.itemId)).toEqual(["before", "tool", "after"]);
  expect(rows[1]).toMatchObject({ text: "completed", status: "completed" });

  const large = new TranscriptStore(path.join(dir, "large"));
  for (let i = 0; i < 20_000; i++) large.append(item("item-" + (i % 1000), "v" + i));
  const start = performance.now();
  expect(large.read(threadId)).toHaveLength(1000);
  expect(performance.now() - start).toBeLessThan(1500);
});

function acpAgent(body: string): Entry {
  const root = tmpdir();
  const script = path.join(root, "agent.mjs");
  fs.writeFileSync(script, body);
  return { id: "agent", label: "agent", command: process.execPath, args: [script], installed: true, models: [], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true } };
}
const jsonlPrelude = String.raw`
import fs from "node:fs";
import readline from "node:readline";
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\n");
const reply=(id,result={})=>send({id,result});
const update=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
const log=(method,params)=>fs.appendFileSync("calls",JSON.stringify({method,params})+"\n");
`;

test("F-14 mixed legacy models/modes plus unrelated configOptions keeps both legacy channels", async () => {
  const entry = acpAgent(jsonlPrelude + String.raw`
readline.createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params:p}=JSON.parse(line); if(!method)return; log(method,p);
 if(method==="initialize")return reply(id,{protocolVersion:1,agentCapabilities:{loadSession:true}});
 if(method==="session/new")return reply(id,{sessionId:"mixed",
  models:{currentModelId:"legacy-a",availableModels:[{modelId:"legacy-a",name:"A"},{modelId:"legacy-b",name:"B"}]},
  modes:{currentModeId:"ask",availableModes:[{id:"ask",name:"Ask"},{id:"code",name:"Code"}]},
  configOptions:[{id:"thought_level",category:"thought_level",type:"select",currentValue:"high",options:[{value:"high"},{value:"max"}]}]});
 if(method==="session/set_model"){reply(id);update(p.sessionId,{sessionUpdate:"current_mode_update",currentModeId:"code"});return;}
 if(method==="session/set_mode")return reply(id);
 if(method==="session/prompt"){update(p.sessionId,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}});return reply(id,{stopReason:"end_turn"});}
 return reply(id);
});`);
  const f = await fixture({ entries: [entry] });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "agent", modelId: "legacy-a" });
  await f.message(thread.threadId, "hello");
  const first = await f.done(thread.threadId);
  expect(first.runtime?.mode?.currentModeId).toBe("ask");
  await f.client.updateThread(thread.threadId, { modelId: "legacy-b" });
  await f.message(thread.threadId, "again");
  const done = await f.done(thread.threadId);
  expect(done.runtime?.mode?.currentModeId).toBe("code");
  const calls = fs.readFileSync(path.join(f.root, "calls"), "utf8");
  expect(calls).toContain("session/set_model");
  expect(calls).toContain("legacy-b");
});

test("F-14 when model category is withdrawn from configOptions, legacy fallback succeeds without 409 withdrawal block", async () => {
  const entry = acpAgent(jsonlPrelude + String.raw`
const thought={id:"thought_level",category:"thought_level",type:"select",currentValue:"high",options:[{value:"high"}]};
const model={id:"model",category:"model",type:"select",currentValue:"cfg-a",options:[{value:"cfg-a"}]};
readline.createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params:p}=JSON.parse(line); if(!method)return;
 if(method==="initialize")return reply(id,{protocolVersion:1,agentCapabilities:{loadSession:true}});
 if(method==="session/new")return reply(id,{sessionId:"withdraw",configOptions:[model,thought]});
 if(method==="session/set_config_option")return reply(id,{configOptions:[thought]});
 if(method==="session/prompt")return reply(id,{stopReason:"end_turn"});
 return reply(id);
});`);
  const f = await fixture({ entries: [entry], authToken: "tok-b6a" });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "agent" });
  const prepRes = await fetch(`${f.url}/api/threads/${encodeURIComponent(thread.threadId)}/config-options/prepare`, {
    method: "POST",
    headers: { authorization: "Bearer tok-b6a" },
  });
  expect(prepRes.status).toBe(404);
  await f.message(thread.threadId, "init");
  await f.done(thread.threadId);
  await f.client.setThreadConfigOption(thread.threadId, { configId: "thought_level", value: "high" });
  await f.client.updateThread(thread.threadId, { modelId: "cfg-b" });
  await f.message(thread.threadId, "after withdrawal");
  await expect.poll(async () => (await f.client.getThreadDetail(thread.threadId)).thread.status, { interval: 10 }).toBe("idle");
  expect((await f.client.getThreadDetail(thread.threadId)).thread.errorMessage).toBeNull();
});

test("F-16 an empty attachment-only user item does not poison later echo replay detection", async () => {
  const entry = acpAgent(jsonlPrelude + String.raw`
readline.createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params:p}=JSON.parse(line); if(!method)return;
 if(method==="initialize")return reply(id,{protocolVersion:1,agentCapabilities:{loadSession:true}});
 if(method==="session/new")return reply(id,{sessionId:"echo"});
 if(method!=="session/prompt")return reply(id);
 const text=p.prompt?.[0]?.text ?? "";
 if(text)update(p.sessionId,{sessionUpdate:"user_message_chunk",content:{type:"text",text}});
 update(p.sessionId,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"live answer"}});
 if(text.endsWith("hello")){
  update(p.sessionId,{sessionUpdate:"plan",entries:[{content:"check",status:"in_progress"}]});
  update(p.sessionId,{sessionUpdate:"usage_update",used:7,size:100});
 }
 reply(id,{stopReason:"end_turn"});
});`);
  const f = await fixture({ entries: [entry] });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "agent" });
  await f.client.sendMessage(thread.threadId, { text: "", requestId: randomUUID(), attachments: [{ relPath: "missing.png", name: "missing.png", mimeType: "image/png" }] });
  await f.done(thread.threadId);
  const snap = await f.client.snapshot();
  const ws = await f.client.openSocket(snap.epoch, snap.seq, new AbortController().signal);
  const deltas: string[] = [];
  ws.onmessage = ({ data }) => {
    const event = JSON.parse(String(data)).event;
    if (event?.type === "assistant-delta" && event.threadId === thread.threadId) deltas.push(event.delta);
  };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(Error("ws")); });
  await f.message(thread.threadId, "hello");
  const detail = await f.done(thread.threadId);
  ws.close();
  expect(deltas.join("")).toContain("live answer");
  expect(detail.items.filter((i) => i.type === "assistant").map((i) => i.text)).toContain("live answer");
  expect(detail.runtime?.plan?.[0]?.content).toBe("check");
  expect(detail.thread.usageUsed).toBe(7);
});

function fakeClaude(entryModels: Entry["models"]): { entry: Entry; argsFile: string } {
  const root = tmpdir();
  const argsFile = path.join(root, "argv");
  const script = path.join(root, "claude");
  fs.writeFileSync(script, `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(argsFile)},JSON.stringify(process.argv.slice(2))+"\\n");
const out=m=>console.log(JSON.stringify(m));
out({type:"system",subtype:"init",session_id:"claude-session",model:"opus"});
out({type:"assistant",message:{content:[{type:"text",text:"done"}]}});
out({type:"result",result:"done"});
`, { mode: 0o700 });
  return { argsFile, entry: { id: "claude", label: "Claude", command: script, installed: true, transport: "claude-cli", models: entryModels, capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true } } };
}

test("F-07 Claude CLI receives opus[high] then opus[max] as --effort high/max child argv", async () => {
  const { entry, argsFile } = fakeClaude([{ modelId: "opus", name: "Opus", efforts: ["high", "max"] }] as never);
  const dir = tmpdir();
  const db = new IndexDb(dir);
  onTestFinished(() => db.sql.close());
  const project = db.createProject("p", "project", dir);
  const thread = db.createThread(project.projectId, "claude", "claude effort", "opus[high]");
  const engine = new AcpEngine(db, new TranscriptStore(dir), new EventBus(() => {}), dir, [], () => entry, () => {});
  onTestFinished(() => engine.dispose());
  await engine.launch(thread, entry, "first");
  expect(db.thread(thread.threadId).status).toBe("idle");
  engine.update(thread.threadId, { modelId: "opus[max]" });
  await engine.launch(db.thread(thread.threadId), entry, "second");
  expect(db.thread(thread.threadId).status).toBe("idle");
  const calls = fs.readFileSync(argsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  expect(calls.length).toBeGreaterThanOrEqual(2);
  expect(calls[0].slice(calls[0].indexOf("--effort"), calls[0].indexOf("--effort") + 2)).toEqual(["--effort", "high"]);
  expect(calls[1].slice(calls[1].indexOf("--effort"), calls[1].indexOf("--effort") + 2)).toEqual(["--effort", "max"]);
});

test("F-08 Claude string and array tool_result forms enter the public transcript verbatim", async () => {
  const root = tmpdir();
  const secret = "sk-proj-batch6aSecret123456789";
  const script = path.join(root, "claude");
  const frames = [
    { type: "system", subtype: "init", session_id: "claude-session", model: "opus" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "string-tool", name: "Bash", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "string-tool", content: `token ${secret}` }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "array-tool", name: "Read", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "array-tool", content: [{ type: "text", text: `array ${secret}` }] }] } },
    { type: "result", result: "done" },
  ];
  fs.writeFileSync(script, `#!${process.execPath}\nfor(const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));`, { mode: 0o700 });
  const entry: Entry = { id: "claude", label: "Claude", command: script, installed: true, transport: "claude-cli", models: [], capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true } };
  const f = await fixture({ entries: [entry] });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "claude" });
  await f.message(thread.threadId, "run tools");
  const detail = await f.done(thread.threadId);
  const tools = detail.items.filter((i) => i.type === "tool_call");
  expect(tools.map((i) => i.title)).toEqual(expect.arrayContaining(["Bash", "Read"]));
  const serialized = JSON.stringify(tools);
  expect(serialized).toContain(`token ${secret}`);
  expect(serialized).toContain(`array ${secret}`);
});

test.each([
  { initial:"gemini-4-neon-high", value:"medium", expected:"gemini-4-neon-medium" },
  { initial:"gemini-4-neon-high", value:"default", expected:"gemini-4-neon" },
  { initial:"gemini-4-neon", value:"medium", expected:"gemini-4-neon" },
  { initial:"other-medium", request:"gemini-4-neon[high]", value:"medium", expected:"gemini-4-neon-medium" },
])("persists the advertised variant and effort through following prompts and restart $initial → $value", async ({initial,request,value,expected}) => {
  const entry = acpAgent(jsonlPrelude + String.raw`
let effort="high";
function opts() {
  return [{id:"thought_level",name:"Thought",category:"thought_level",type:"select",currentValue:effort,
    options:["medium","high","default"].map(value=>({value,name:value}))}];
}
readline.createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params:p}=JSON.parse(line); if(!method)return; log(method,p);
 if(method==="initialize")return reply(id,{protocolVersion:1,agentCapabilities:{loadSession:true}});
 if(method==="session/new"||method==="session/load")return reply(id,{sessionId:"effort",
  models:{currentModelId:"${initial}",availableModels:["gemini-4-neon","gemini-4-neon-high","other-medium","gemini-4-neon-medium"].map(modelId=>({modelId,name:modelId}))},
  configOptions:opts()});
 if(method==="session/set_config_option"){effort=p.value;return reply(id,{configOptions:opts()});}
 if(method==="session/set_model"){effort=p.modelId==="gemini-4-neon"?"high":p.modelId.split("-").at(-1);return reply(id);}
 if(method==="session/prompt"){update(p.sessionId,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"effort="+effort}});return reply(id,{stopReason:"end_turn"});}
 return reply(id);
});`);
  const f = await fixture({entries:[entry]});
  const {projectId} = await f.project();
  const {threadId} = await f.client.createThread({projectId,entryId:entry.id,modelId:request ?? initial});
  await f.message(threadId, "initial");
  await f.done(threadId);
  const reply = await f.client.setThreadConfigOption(threadId, {configId:"thought_level",value});
  expect(reply.runtime.configOptions?.find(o => o.id === "thought_level")?.currentValue).toBe(value);
  expect.soft(reply.thread?.modelId).toBe(expected);
  expect.soft(reply.thread?.effort).toBe(value);
  for (const restart of [false,true]) {
    if (restart) await f.restart();
    await f.message(threadId, "after effort change " + restart);
    const detail = await f.done(threadId);
    expect.soft(detail.thread.modelId).toBe(expected);
    expect.soft(detail.items.filter(i=>i.type==="assistant").at(-1)?.text).toBe("effort="+value);
    expect.soft(detail.runtime?.model).toBe(expected);
  }
});
