import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { ClaudeCliRunner } from "../src/kernel/claudeAdapter";

const event = (e: object) => ({ type:"stream_event", event:e, parent_tool_use_id:null });
const start = (id: string) => event({ type:"message_start", message:{id} });
const text = (text: string) => ({type:"text",text});
const delta = (index: number, value: string) => event({type:"content_block_delta", index, delta:{type:"text_delta",text:value}});
const snapshot = (id: string, ...content: object[]) => ({type:"assistant",message:{id,content}});
const tool = {type:"tool_use",id:"tool-fixture",name:"Read",input:{}};
const done = {type:"result",result:"fallback"};

// Claude Code 2.1.326 --include-partial-messages against an isolated loopback SSE fixture.
// Session IDs, event UUIDs and unrelated system initialization fields were removed.
const message = {id:"msg_fixture",type:"message",role:"assistant",model:"claude-sonnet-4-6",content:[],
  stop_reason:null,stop_sequence:null,usage:{input_tokens:8,output_tokens:0}};
const recorded = [
  event({type:"message_start",message}),
  event({type:"content_block_start",index:0,content_block:{type:"thinking",thinking:""}}),
  event({type:"content_block_delta",index:0,delta:{type:"thinking_delta",thinking:"Check."}}),
  event({type:"content_block_delta",index:0,delta:{type:"signature_delta",signature:"fixture"}}),
  {type:"assistant",message:{...message,content:[{type:"thinking",thinking:"Check.",signature:"fixture"}],context_management:null},parent_tool_use_id:null},
  event({type:"content_block_stop",index:0}),
  event({type:"content_block_start",index:1,content_block:text("")}),
  delta(1,"OK"),
  {type:"assistant",message:{...message,content:[text("OK")],context_management:null},parent_tool_use_id:null},
  event({type:"content_block_stop",index:1}),
  event({type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:4}}),
  event({type:"message_stop"}),
];

const cases: [string, object[], string, string, string[]][] = [
  ["recorded per-block thinking and text", [...recorded,done],"OK","Check.",[]],
  ["per-block snapshots across a tool loop", [...recorded.slice(0,-2),
    event({type:"content_block_start",index:2,content_block:tool}), snapshot(message.id,tool),
    event({type:"content_block_stop",index:2}),
    event({type:"message_delta",delta:{stop_reason:"tool_use",stop_sequence:null},usage:{output_tokens:8}}),
    event({type:"message_stop"}),
    {type:"user",message:{content:[{type:"tool_result",tool_use_id:tool.id,content:"bytes"}]}},
    start("next"), delta(0,"完成"), snapshot("next",text("完成")),done], "OK完成","Check.",[tool.id]],
  ["cumulative and truncated deltas", [start("a"),delta(0,"O"),snapshot("a",text("OK")),
    delta(1,"O"),snapshot("a",text("OK"),text("OK")),snapshot("a",text("OK"),text("OK"),text("!")),
    snapshot("a",text("OK"),text("OK"),text("!")),done],"OKOK!","",[]],
  ["identical singleton blocks", [start("a"),delta(0,"OK"),snapshot("a",text("OK")),delta(1,"OK"),
    snapshot("a",text("OK")),snapshot("a",text("OK"),text("OK")),done],"OKOK","",[]],
  ["snapshot only and distinct message IDs", [snapshot("a",text("OK"),text("OK"),tool),
    snapshot("a",text("OK"),text("OK"),tool),snapshot("b",text("OK")),done],"OKOKOK","",[tool.id]],
  ["subagent and fallback", [{...snapshot("child",text("private"),tool),parent_tool_use_id:"parent"},
    {...delta(0,"private"),parent_tool_use_id:"parent"},done],"fallback","",[]],
  ["split API key and snapshot tail", [start("a"),delta(0,"token is s"),delta(0,"k-12345678"),
    snapshot("a",text("token is sk-1234567890abcdefgh.")),done],"token is sk-1234567890abcdefgh.","",[]],
  // F-004: Claude stream passes text verbatim without managedMcpSecrets tampering.
  ["split managed secret and recovered suffix", [start("a"),delta(0,"left fixture-"),delta(0,"password"),
    snapshot("a",text("left fixture-password right")),done],"left fixture-password right","",[]],
];
async function replay(frames: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"syn-offline-stream-"));
  const command = path.join(dir,"replay");
  fs.writeFileSync(command, "#!" + process.execPath + "\nprocess.stdout.write(" +
    JSON.stringify(frames.map(frame => JSON.stringify(frame)).join("\n")+"\n") + ");", {mode:0o700});
  const updates: Record<string, any>[] = [];
  const runner = new ClaudeCliRunner({ id:"claude", label:"Replay",command,installed:true,models:[],
    capabilities:{nativeCompact:false,mcp:false,loadSession:false,cancel:true}},dir,dir,
    m => updates.push(m.params.update), () => {});
  try {
    runner.setManagedMcpServers([{env:{KEY:"fixture-password"}}]);
    await runner.call("session/prompt",{prompt:[{text:"fixture"}]});
    return updates;
  } finally { await runner.close(); fs.rmSync(dir,{recursive:true,force:true}); }
}
type Updates = Awaited<ReturnType<typeof replay>>;
function chunks(updates: Updates, type: string): string[] {
  return updates.filter(u => u.sessionUpdate === type).map(u => u.content.text);
}
function expectTurn(updates: Updates, answer: string, thought: string, ids: string[]) {
  for (const [kind, expected] of [["agent_message_chunk",answer],["agent_thought_chunk",thought]]) {
    expect(Buffer.from(chunks(updates,kind).join(""))).toEqual(Buffer.from(expected));
  }
  expect(updates.filter(u => u.sessionUpdate === "tool_call").map(u => u.toolCallId)).toEqual(ids);
}
test.each(cases)("%s", async (_, frames, answer, thought, ids) => {
  expectTurn(await replay(frames), answer, thought, ids);
});

const anonymousOK = {type:"assistant",message:{content:[text("OK")]}};
const anonymousStart = event({type:"message_start",message:{}});
const toolStart = event({type:"content_block_start",index:1,content_block:tool});
const toolStop = event({type:"content_block_stop",index:1});
const resultBlock = {type:"tool_result",tool_use_id:tool.id,content:"fixture bytes"};

test.each<[string, object[], string]>([
  ["A-03 missing snapshot ID", [start("a"),delta(0,"OK"),anonymousOK], "OK"],
  ["A-03 adjacent anonymous messages", [anonymousStart,delta(0,"OK"),anonymousOK,
    anonymousStart,delta(0,"OK"),anonymousOK], "OKOK"],
  ["A-04 equal singleton snapshots", [snapshot("a",text("OK")),snapshot("a",text("OK"))], "OKOK"],
  ["A-04 prefix singleton snapshots", [snapshot("a",text("A")),snapshot("a",text("AB"))], "AAB"],
  ["A-22 user echo leaves result fallback intact", [{type:"user",message:{content:[text("echo")]}}], "fallback"],
])("%s", async (_,frames,answer) => {
  expectTurn(await replay([...frames,done]),answer,"",[]);
});

test.each([["truncated JSON",true],["absent JSON",false]] as const)("A-06 snapshot repairs %s", async (_, truncated) => {
  const input = {file_path:"note.txt"};
  const frames = [start("a"), toolStart, ...(truncated ? [
    event({type:"content_block_delta",index:1,delta:{type:"input_json_delta",partial_json:'{"file_path":'}})
  ] : []), toolStop, snapshot("a",{...tool,input}), done];
  const updates = await replay(frames);
  expectTurn(updates,"fallback","",[tool.id]);
  expect(updates.filter(u => u.sessionUpdate === "tool_call_update").map(u => u.rawInput)).toEqual([input]);
});

test("A-22 user tool_result updates its card", async () => {
  const updates = await replay([snapshot("a",tool),{type:"user",message:{content:[resultBlock]}},done]);
  expectTurn(updates,"fallback","",[tool.id]);
  expect(updates.filter(u => u.sessionUpdate === "tool_call_update")).toEqual([
    {sessionUpdate:"tool_call_update",toolCallId:tool.id,rawOutput:"fixture bytes",status:"completed",
      content:[{type:"content",content:{type:"text",text:"fixture bytes"}}]}
  ]);
});

test("A-05 late cumulative suffix preserves character counts", async () => {
  const updates = await replay([start("a"),delta(0,"A"),delta(1,"B"),snapshot("a",text("A1"),text("B")),done]);
  // §2.3 A-05: an append-only projection cannot insert the missing '1' before an emitted 'B'.
  expect([...chunks(updates,"agent_message_chunk").join("")].sort()).toEqual([..."A1B"].sort());
  expect(chunks(updates,"agent_thought_chunk")).toEqual([]);
  expect(updates.filter(u => u.sessionUpdate === "tool_call")).toEqual([]);
});

const jwtParts = ["eyJ"+"a".repeat(22)+".","b".repeat(24)];
const credentials = [
  {name:"JWT",parts:jwtParts,value:jwtParts.join("")},
  {name:"Bearer",parts:["Bearer ","fixtureBearerValue0123456789"],value:"fixtureBearerValue0123456789"},
  {name:"password",parts:["password: ","fixture-pass-value"],value:"fixture-pass-value"},
  {name:"JSON api_key",parts:['"api_key": "','fixture-json-value"'],value:"fixture-json-value"},
];
for (const {name,parts,value} of credentials) {
  for (const interrupt of [false,true]) {
    test("A-01 "+name+(interrupt ? " across tool_use" : " across deltas"), async () => {
      const frames: object[] = [start("a")];
      // Exercise independent state for both channels, including a tool between their halves.
      for (const [i,part] of parts.entries()) {
        if (i && interrupt) frames.push(event({type:"content_block_start",index:2,content_block:tool}));
        frames.push(delta(0,part),event({type:"content_block_delta",index:1,delta:{type:"thinking_delta",thinking:part}}));
      }
      const updates = await replay([...frames,done]);
      for (const kind of ["agent_message_chunk","agent_thought_chunk"]) {
        const emitted = chunks(updates,kind);
        expect(emitted.join("")).toContain(value);
        expect(emitted.join("")).not.toContain("[REDACTED]");
      }
      expect(updates.filter(u => u.sessionUpdate === "tool_call").map(u => u.toolCallId)).toEqual(interrupt ? [tool.id] : []);
    });
  }
}

test("A-01 capped JWT keeps public text and masks its continuation", async () => {
  const updates = await replay([start("a"),delta(0,"public eyJ"+"x".repeat(4100)),
    toolStart,delta(0,".hidden-segment0123456789 end"),done]);
  expectTurn(updates,"public eyJ" + "x".repeat(4100) + ".hidden-segment0123456789 end","",[tool.id]);
});

// Captured from Claude CLI 2.1.326 with a temporary HOME and a loopback Anthropic SSE fixture.
// Session IDs, UUIDs, unrelated init metadata and environment-specific tool annotations were removed.
const recordedToolLoop = [
  {"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_fixture_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan."}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"fixture"}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"thinking","thinking":"Plan.","signature":"fixture"}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":0},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Read."}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"Read."}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":1},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tool_read","name":"Read","input":{}}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"file_path\": \"note.txt\"}"}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"tool_use","id":"tool_read","name":"Read","input":{"file_path":"note.txt"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":2},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_stop"},"parent_tool_use_id":null},
  {"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool_read","content":"1\tfixture note","is_error":false}]},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_fixture_2","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Run."}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_2","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"Run."}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":0},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_bash","name":"Bash","input":{}}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\": \"printf fixture\", \"description\": \"Print fixture\"}"}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_2","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"tool_use","id":"tool_bash","name":"Bash","input":{"command":"printf fixture","description":"Print fixture"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":1},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_stop"},"parent_tool_use_id":null},
  {"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool_bash","content":"fixture","is_error":false}]},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_fixture_3","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0}}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}},"parent_tool_use_id":null},
  {"type":"assistant","message":{"id":"msg_fixture_3","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"Done."}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":0},"context_management":null},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"content_block_stop","index":0},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}},"parent_tool_use_id":null},
  {"type":"stream_event","event":{"type":"message_stop"},"parent_tool_use_id":null},
  {"type":"result","is_error":false,"result":"Done."},
];
test("A-07 recorded Read and Bash loop preserves text and final inputs", async () => {
  const updates = await replay(recordedToolLoop);
  expectTurn(updates,"Read.Run.Done.","Plan.",["tool_read","tool_bash"]);
  for (const [id,input] of Object.entries({tool_read:{file_path:"note.txt"},
    tool_bash:{command:"printf fixture",description:"Print fixture"}})) {
    expect(updates.filter(u => u.toolCallId === id && u.rawInput !== undefined).at(-1)?.rawInput).toEqual(input);
    expect(updates.filter(u => u.toolCallId === id && u.sessionUpdate === "tool_call_update" && u.rawInput !== undefined)).toHaveLength(1);
    expect(updates.find(u => u.toolCallId === id && u.rawOutput !== undefined)?.status).toBe("completed");
  }
});
