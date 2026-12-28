import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createContextFreeAcpRunner } from "../src/kernel/server";
import { entries, type Entry } from "../src/kernel/acpEntries";
import { fixture } from "./kernelFixture";

function fakeClaude(frames: object[]) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"syn-m52a-streams-"));
  onTestFinished(()=>fs.rmSync(root,{recursive:true,force:true}));
  const command=path.join(root,"fake-cli");
  fs.writeFileSync(command,`#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(path.join(root,"calls"))},JSON.stringify(process.argv.slice(2))+"\\n");\nfor(const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));`,{mode:0o700});
  const entry:Entry={id:"claude",label:"Claude fixture",command,installed:true,transport:"claude-cli",
    models:[],capabilities:{nativeCompact:false,mcp:true,loadSession:true,cancel:true}};
  return {root,entry};
}

test.each([
  ["delta",[{type:"stream_event",event:{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"delta"}}},{type:"result"}]],
  ["assistant",[{type:"assistant",message:{content:[{type:"thinking",thinking:"reason"},{type:"text",text:"assistant"}]}},{type:"result"}]],
  ["result",[{type:"result",result:"result"}]],
] as const)("Claude %s reaches both background extraction and the main transcript",async(text,frames)=>{
  const {root,entry}=fakeClaude([...frames]);
  const runner=createContextFreeAcpRunner(root,()=>({entry}),new AbortController().signal);
  expect(await runner.runPrompt({prompt:"fixture"})).toEqual({ok:true,text,entryId:"claude"});
  const f=await fixture({entries:[entry]});
  const {threadId}=await f.thread("claude");
  await f.message(threadId,"fixture");
  const {items}=await f.done(threadId);
  expect(items.filter(i=>i.type==="assistant").map(i=>i.text)).toEqual([text]);
});

test("background bot resolves claude-cli to the installed Claude entry and keeps its preferred model",async()=>{
  const {entry,root}=fakeClaude([{type:"result",result:"fixture"}]);
  expect(entries(root,[{...entry,automationAllowed:false}]).get("claude")?.automationAllowed).toBe(false);
  const other=fakeClaude([{type:"result",result:"other"}]);
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m52a-kb-"));
  onTestFinished(() => fs.rmSync(kbDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(kbDir, "沉淀"), { recursive: true });
  const f=await fixture({kbDir,entries:[{...other.entry,id:"other"},entry]});
  const bot = await f.client.createBot({ name: "后台提取", mode: "oneshot", entryId: "claude-cli", modelId: "fixture-model" });
  await f.restart();
  const { thread } = await f.client.sendBotMessage(bot.botId, { requestId: crypto.randomUUID(), text: "fixture" });
  await f.done(thread.threadId);
  expect(fs.readFileSync(path.join(root,"calls"),"utf8")).toContain('"--model","fixture-model"');
  expect(fs.existsSync(path.join(other.root,"calls"))).toBe(false);
});
