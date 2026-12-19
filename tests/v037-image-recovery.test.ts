import {it,expect,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import {reconcileLoadedHistory} from "../src/kernel/agent/replayProjector";
import type { TranscriptItem } from "../src/shared/protocol";

it.each([["",1],["正文",1],["正文",2]] as const)("matches only proven image replay copies (%s, %i)",async(text,count)=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"syn-image-"));
  try {
    fs.mkdirSync(path.join(cwd,".syn/attachments"),{recursive:true});
    const data=fs.readFileSync("build/trayTemplate.png");
    const attachments=Array.from({length:count},()=>{
      const relPath=".syn/attachments/"+randomUUID()+"-shot.png";
      fs.writeFileSync(path.join(cwd,relPath),data);
      return {relPath,name:"shot.png",sizeBytes:data.length,mimeType:"image/png"};
    });
    const store=new TranscriptStore(cwd);
    const base={threadId:"test",createdAt:new Date().toISOString()};
    const original:TranscriptItem={...base,type:"user",itemId:"u",text,attachments,userTextAuthoritative:true};
    const answer:TranscriptItem={...base,type:"assistant",itemId:"a",text:"answer",status:"completed"};
    store.append(original); store.append(answer);
    const wrapped=attachments.map(a=>a.relPath).join("\n")+"\n\n---\n\n"+text+("[@image](data:image/png;base64,"+data.toString("base64")+")").repeat(count);
    const emit=vi.fn();
    for(let i=0;i<2;i++) reconcileLoadedHistory(
      {store,bus:{emit},questions:new Map([["test",true]])} as unknown as Parameters<typeof reconcileLoadedHistory>[0],
      "test",{cwd} as Parameters<typeof reconcileLoadedHistory>[2],
      {turns:[{userText:wrapped,parts:[],tools:[]}],stagedImages:new Set()} as unknown as Parameters<typeof reconcileLoadedHistory>[3]);
    expect(emit).not.toHaveBeenCalled();
    const copy={...original,itemId:"replay",text:wrapped,attachments:undefined};
    store.insertRecoveryBatch("test","u",[copy,{...answer,itemId:"ra"}]);
    store.append({...original,itemId:"again"});
    store.append({...copy,itemId:"typed"});
    const read=new TranscriptStore(cwd,{readOnly:true,resolveCwd:()=>cwd});
    const before=fs.readFileSync(path.join(cwd,"threads/test.recovery.jsonl"));
    expect((await read.readWithMetaAsync("test")).items.map(x=>x.itemId)).toEqual(["u","a","again","typed"]);
    expect(read.read("test").map(x=>x.itemId)).toEqual(["u","a","again","typed"]);
    expect(fs.readFileSync(path.join(cwd,"threads/test.recovery.jsonl")).equals(before)).toBe(true);
    fs.writeFileSync(path.join(cwd,attachments[0].relPath),Buffer.alloc(data.length));
    expect(new TranscriptStore(cwd,{resolveCwd:()=>cwd}).read("test").length).toBe(6);
  } finally {fs.rmSync(cwd,{recursive:true,force:true});}
});

it("Item #6: preserves legacy messages without sourceOrigin and round-trips explicit sourceOrigin across transcript reloads", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "syn-item6-origin-"));
  try {
    const store = new TranscriptStore(cwd);
    const createdAt = new Date().toISOString();

    // 1. Legacy user + assistant items without sourceOrigin
    const legacyUser: TranscriptItem = {
      type: "user",
      itemId: "legacy-u1",
      threadId: "t-origin",
      createdAt,
      text: "请看旧附件",
      attachments: [{ relPath: ".syn/attachments/00000000-0000-4000-8000-000000000001-old.png", name: "old.png", mimeType: "image/png", sizeBytes: 42 }],
      userTextAuthoritative: true,
    };
    const legacyAssistant: TranscriptItem = {
      type: "assistant",
      itemId: "legacy-a1",
      threadId: "t-origin",
      createdAt,
      text: "旧回复 `docs/方案.md`",
      status: "completed",
    };

    // 2. New message carrying cross-device stable sourceOrigin (machineId + projectId + threadId)
    const originMeta = {
      machineId: "machine-wsl-stable-01",
      projectId: "proj-sample-app",
      threadId: "t-origin",
    };
    const originUser: TranscriptItem = {
      type: "user",
      itemId: "origin-u2",
      threadId: "t-origin",
      createdAt,
      text: "新消息带来源身份",
      attachments: [{
        relPath: ".syn/attachments/00000000-0000-4000-8000-000000000002-new.png",
        name: "new.png",
        mimeType: "image/png",
        sizeBytes: 64,
        sourceOrigin: originMeta,
      }],
      sourceOrigin: originMeta,
      userTextAuthoritative: true,
    };

    store.append(legacyUser);
    store.append(legacyAssistant);
    store.append(originUser);

    // Reload from disk via a fresh TranscriptStore instance
    const reloaded = new TranscriptStore(cwd).read("t-origin");
    expect(reloaded.map((i) => i.itemId)).toEqual(["legacy-u1", "legacy-a1", "origin-u2"]);

    // Legacy records remain intact without sourceOrigin
    const rLegacy = reloaded[0];
    expect(rLegacy.type === "user" && rLegacy.attachments?.[0]?.relPath).toBe(legacyUser.attachments![0].relPath);
    expect((rLegacy as Record<string, unknown>).sourceOrigin).toBeUndefined();

    // New record preserves sourceOrigin losslessly across reload (not stripped by Zod schema!)
    const rOrigin = reloaded[2];
    expect(rOrigin.type === "user" && rOrigin.sourceOrigin).toMatchObject(originMeta);
    expect(rOrigin.type === "user" && rOrigin.attachments?.[0]?.sourceOrigin).toMatchObject(originMeta);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
