import { test, expect } from "vitest";
import { groupTranscriptTurns } from "../src/renderer/store/transcriptView";
import type { TranscriptItem } from "../src/shared/protocol";

test("all turn steps precede the first assistant, pure replies have no process group", () => {
  const base = { threadId:"thread", createdAt:new Date().toISOString() };
  const items: TranscriptItem[] = [
    { ...base,itemId:"u",type:"user",text:"one" },
    { ...base,itemId:"h",type:"thought",text:"thinking" },
    { ...base,itemId:"a",type:"assistant",text:"first" },
    { ...base,itemId:"t",type:"tool_call",toolCallId:"t",title:"tool",status:"completed" },
    { ...base,itemId:"b",type:"assistant",text:"second",durationMs:100 },
    { ...base,itemId:"v",type:"user",text:"two" },
    { ...base,itemId:"c",type:"assistant",text:"reply",durationMs:50 },
  ];
  expect(groupTranscriptTurns(items)).toEqual([
    items[0],{type:"process",steps:[items[1],items[3]],durationMs:100},items[2],items[4],items[5],items[6],
  ]);
});
