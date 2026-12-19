// @vitest-environment happy-dom
import {beforeEach,afterEach,it,expect,vi} from "vitest";
import {fixture} from "./kernelFixture";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {act,createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {FollowUpQueueBar} from "../src/renderer/widgets/ChatCore/FollowUpQueueBar";
import * as store from "../src/renderer/store/workbenchStore";
import {ConversationMeta} from "../src/kernel/conversationMeta";
beforeEach(()=>{
 for(const [k,v] of Object.entries({SYN_OWN_GATEWAY_URL:"http://127.0.0.1:9",SYN_OWN_MCP_URL:"http://127.0.0.1:9",SYN_GATEWAY_BACKEND:"own",SYN_V2_DISABLE_AUTO_MAGPIE:"1",SYN_V2_DISABLE_AUTO_PROBE:"1",SYN_V2_DISABLE_DEFAULT_MCP:"1"})) vi.stubEnv(k,v);
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy=true;
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
it("real queue edits/reorders/removes with stable IDs, receipts and actual dispatch order",async()=>{
 const f=await fixture(),t=await f.thread(),id=t.threadId;
 await f.message(id,"segments");
 await expect.poll(()=>f.calls().filter(c=>c.method==="session/prompt").length).toBe(1);
 const ids=[randomUUID(),randomUUID(),randomUUID()];
 for(const [i,requestId] of ids.entries())await f.client.queueMessage(id,{requestId,text:"q"+i,workflowIds:[],referencedThreadIds:[]});
 const original=await f.client.getQueuedMessages(id);
 await f.client.mutateQueue(id,{op:"edit",requestId:ids[0],text:"edited"});
 await f.client.mutateQueue(id,{op:"reorder",requestIds:[ids[2],ids[0],ids[1]]});
 await expect(f.client.mutateQueue(id,{op:"reorder",requestIds:[ids[0],ids[0],ids[1]]})).rejects.toMatchObject({status:409});
 await f.client.mutateQueue(id,{op:"remove",requestId:ids[1]});
 const detail=await f.client.getThreadDetail(id);
 expect(detail.queuedMessages).toEqual([{...original[2]},{...original[0],text:"edited"}]);expect(detail.thread.queuedCount).toBe(2);
 const db=new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"),{readOnly:true});
 try{expect(db.prepare("SELECT request_id FROM idempotency_requests WHERE request_id=?").get(ids[1])).toBeUndefined();}finally{db.close();}
 const duplicate=await f.client.queueMessage(id,{requestId:ids[0],text:"stale retry"});expect(duplicate.deduplicated).toBe(true);
 fs.writeFileSync(path.join(f.root,"finish"),"");
 await expect.poll(async()=> (await f.client.getThreadDetail(id)).items.filter(i=>i.type==="user").length).toBe(3);
 await f.done(id);
 expect((await f.client.getThreadDetail(id)).items.filter(i=>i.type==="user").map(i=>i.text)).toEqual(["segments","q2","edited"]);
 expect((await f.client.getThreadDetail(id)).thread.queuedCount).toBe(0);
},30000);
it("queued steer immediately cancels current turn, removes item, and executes same request ID",async()=>{
 const f=await fixture(),t=await f.thread(),id=t.threadId;await f.message(id,"segments");
 await expect.poll(()=>f.calls().some(c=>c.method==="session/prompt")).toBe(true);
 const requestId=randomUUID();await f.client.queueMessage(id,{requestId,text:"steered"});
 await f.client.mutateQueue(id,{op:"steer",requestId});await f.done(id);
 expect(f.calls().some(c=>c.method==="session/cancel")).toBe(true);
 const detail=await f.client.getThreadDetail(id);expect(detail.queuedMessages).toEqual([]);expect(detail.thread.queuedCount).toBe(0);
 expect(detail.items.some(i=>i.type==="user"&&i.itemId===requestId&&i.text==="steered")).toBe(true);
},30000);
it("MCP changes persist per thread, preserve current turn and filter real next load parameters",async()=>{
 const f=await fixture();await f.client.createMcpConnection({name:"alpha",transport:{type:"stdio",command:"fixture-alpha",args:[]}});
 await f.client.createMcpConnection({name:"beta",transport:{type:"stdio",command:"fixture-beta",args:[]}});
 const a=await f.thread(),b=await f.thread();await f.message(a.threadId,"segments");
 await expect.poll(()=>f.calls().some(c=>c.method==="session/prompt")).toBe(true);
 expect(f.calls().find(c=>c.method==="session/new").params.mcpServers.map((s:any)=>s.name)).toEqual(expect.arrayContaining(["alpha","beta"]));
 await f.client.setSessionMcp(a.threadId,{disabledMcpNames:["alpha"]});
 expect(new ConversationMeta(f.dataDir).read().threads[a.threadId].disabledMcpNames).toEqual(["alpha"]);
 expect((await f.client.getThreadDetail(b.threadId)).thread.disabledMcpNames).toEqual([]);
 expect(JSON.parse(fs.readFileSync(path.join(f.dataDir,"modules/conversations/preferences.json"),"utf8")).threads[a.threadId].disabledMcpNames).toEqual(["alpha"]);
 expect(f.calls().filter(c=>c.method==="session/load"||c.method==="session/cancel")).toHaveLength(0);
 expect((await f.client.getThreadDetail(a.threadId)).thread.status).toBe("running");
 fs.writeFileSync(path.join(f.root,"finish"),"");await f.done(a.threadId);await f.message(a.threadId,"next");await f.done(a.threadId);
 const loaded=f.calls().find(c=>c.method==="session/load");expect(loaded).toBeTruthy();expect(loaded.params.mcpServers.map((s:any)=>s.name)).toContain("beta");expect(loaded.params.mcpServers.map((s:any)=>s.name)).not.toContain("alpha");
},30000);
it("empty queue hides; edit, reorder, steer, remove UI carry immutable IDs",async()=>{
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host),change=vi.fn(async()=>{});
 try{await act(async()=>root.render(h(FollowUpQueueBar,{queuedMessages:[],change})));expect(host.textContent).toBe("");
 const rows=["a","b"].map(requestId=>({requestId,runId:requestId,text:requestId,workflowIds:[],referencedThreadIds:[]}));
 await act(async()=>root.render(h(FollowUpQueueBar,{queuedMessages:rows,change})));
 const click=async(text:string)=>act(async()=>{[...host.querySelectorAll("button")].find(b=>b.textContent===text)!.click();});
 await click("下移");expect(change).toHaveBeenLastCalledWith({op:"reorder",requestIds:["b","a"]});
 await click("改字");await click("保存");expect(change).toHaveBeenLastCalledWith({op:"edit",requestId:"a",text:"a"});
 await click("立刻插话");expect(change).toHaveBeenLastCalledWith({op:"steer",requestId:"a"});await click("删除");expect(change).toHaveBeenLastCalledWith({op:"remove",requestId:"a"});
 }finally{await act(async()=>root.unmount());host.remove();}
});
import {Rpc} from "../src/kernel/acpRpc";
it("F-02 excludes disabled alpha from both entry and managed on next load, preserving builtin",async()=>{
 const builtin={name:"builtin",command:"fixture-builtin",args:[],env:[]};
 const f=await fixture({mcpServers:[builtin]});
 fs.writeFileSync(path.join(f.root,"entries.json"),JSON.stringify([{id:"entry-alpha",command:process.execPath,args:[path.join(f.root,"mock.mjs")],
   capabilities:{mcp:true,loadSession:true,cancel:true},mcpServers:[{name:"alpha",command:"entry-alpha",args:[],env:[]}]}]));
 await f.restart();
 await f.client.createMcpConnection({name:"alpha",transport:{type:"stdio",command:"managed-alpha",args:[]}});
 const t=await f.thread("entry-alpha");await f.message(t.threadId,"first");await f.done(t.threadId);
 expect(f.calls().find(c=>c.method==="session/new").params.mcpServers).toEqual(expect.arrayContaining([expect.objectContaining({name:"alpha",command:"entry-alpha"}),builtin]));
 // Even an explicitly disabled builtin name must remain injected.
 await f.client.setSessionMcp(t.threadId,{disabledMcpNames:["alpha","builtin"]});
 await f.message(t.threadId,"next");await f.done(t.threadId);
 const loaded=f.calls().find(c=>c.method==="session/load");expect(loaded).toBeTruthy();
 expect(loaded.params.mcpServers).toEqual([builtin]);
},30000);
it("F-11 mcp=false keeps the live session: next turn neither closes nor loads",async()=>{
 vi.stubEnv("SYN_GATEWAY_BACKEND","magpie");
 const f=await fixture(),t=await f.thread("lenny");
 await f.message(t.threadId,"first");await f.done(t.threadId);
 const sid=(await f.client.getThreadDetail(t.threadId)).thread.acpSessionId;
 const close=vi.spyOn(Rpc.prototype,"close");
 try{
  await f.client.setSessionMcp(t.threadId,{disabledMcpNames:["alpha"]});
  await f.message(t.threadId,"next");await f.done(t.threadId);
  expect(close).not.toHaveBeenCalled();
  expect(f.calls().filter(c=>["session/load","session/resume","session/cancel"].includes(c.method))).toEqual([]);
  expect(f.calls().filter(c=>c.method==="session/new")).toHaveLength(1);
  expect(f.calls().filter(c=>c.method==="session/prompt")).toHaveLength(2);
  expect((await f.client.getThreadDetail(t.threadId)).thread.acpSessionId).toBe(sid);
 }finally{close.mockRestore();}
},30000);
