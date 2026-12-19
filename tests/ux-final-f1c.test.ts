// @vitest-environment happy-dom
import { describe,it,expect,vi } from "vitest";
import { attentionQueue,workbenchAttention,nextAttention,ConversationHistory,shortcutBlocked,composerPermissionKey,nextPermission,focusNext,projectSubmitKey } from "../src/renderer/store/keyboardFlow";
import { createChimeGate,playChime } from "../src/renderer/store/audioChimes";
import { readFileSync,mkdtempSync,rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { inboxBadgeTotals } from "../src/shared/inboxAttention";
import { SettingsManager } from "../src/kernel/settingsManager";

describe("F1-C keyboard",()=>{
 it("approval > errors > unread completion; empty queue hides capsule",()=>{
  const row=(key:string,status:string,extra={})=>({key,nodeId:"n",threadId:key,status,...extra});
  const items=[row("done","idle",{unread:true}),row("error","error"),row("load","load_error"),row("approval","waiting_approval"),row("pending","running",{approval:true}),row("read","idle")];
  expect(attentionQueue(items).map(t=>t.key)).toEqual(["approval","pending","error","load","done"]);
  expect(nextAttention(items,"approval")?.key).toBe("pending");
  expect(nextAttention(items,"pending")?.key).toBe("approval");
  expect(attentionQueue([row("read","idle")])).toHaveLength(0);
  expect(nextAttention([])).toBeUndefined();
  expect(inboxBadgeTotals({extraBlocked:0,extraDecisions:0},{threadErrors:0,approvals:0,gavels:0}).topAttentionCount).toBe(0);
  expect(readFileSync("src/renderer/App.tsx","utf8")).toContain("attentionCount: topAttentionCount");
 });
 it.each([".xterm","[data-terminal-pane]",".monaco-editor",".cm-editor","[data-code-editor]"])("blocks every shortcut in %s",selector=>{
  const root=document.createElement("div"),child=document.createElement("textarea");
  if(selector.startsWith(".")) root.className=selector.slice(1); else root.setAttribute(selector.slice(1,-1),"");
  root.append(child);
  for(const key of ["n","U","[","]","1","F6","/","Tab"]) expect(shortcutBlocked({},document.createElement("div"),child)).toBeTruthy();
 });
 it("IME and composer-only permission cycling",()=>{
  const div=document.createElement("div"), textarea=document.createElement("textarea");
  div.setAttribute("data-chat-composer","");div.append(textarea);
  expect(shortcutBlocked({isComposing:true},textarea)).toBe(true);
  expect(shortcutBlocked({keyCode:229},textarea)).toBe(true);
  expect(composerPermissionKey({key:"Tab",shiftKey:true},textarea)).toBe(true);
  expect(composerPermissionKey({key:"Tab",shiftKey:true},document.createElement("textarea"))).toBe(false);
  expect(["ask","auto","bypass"].map(nextPermission)).toEqual(["auto","bypass","ask"]);
 });
 it("20-entry history boundaries, forward and branching",()=>{
  const h=new ConversationHistory();expect(h.move(-1)).toBeUndefined();
  for(let i=0;i<25;i++)h.visit(String(i));
  expect(h.entries).toHaveLength(20);
  for(let i=0;i<30;i++)h.move(-1);
  expect(h.move(-1)).toBe("5");
  expect(h.move(1)).toBe("6");h.visit("new");
  expect(h.entries).toEqual(["5","6","new"]);expect(h.move(1)).toBe("new");
 });
 it("focus rotation handles nested composer",()=>{
  const main=document.createElement("main"),composer=document.createElement("textarea"),side=document.createElement("button");
  main.append(composer);document.body.append(side,main);
  focusNext([side,main,composer],composer);expect(document.activeElement).toBe(side);
  focusNext([side,main,composer],side);expect(document.activeElement).toBe(main);
  main.remove();side.remove();
 });
 it.each([true,false])("project submit modifier meta=%s",meta=>{
  const e={key:"Enter",metaKey:meta,ctrlKey:!meta,altKey:false,shiftKey:false};
  expect(projectSubmitKey(e)).toBe(true);expect(projectSubmitKey({...e,isComposing:true})).toBe(false);
 });
});
describe("audio",()=>{
 it("15 second per-thread cooldown, foreground suppression, disabled switch",()=>{
  let now=0;const play=vi.fn(),gate=createChimeGate(play,()=>now);
  expect(gate("a","complete",true,true,true,true)).toBe(false);
  expect(gate("a","complete",false,false,false,false)).toBe(false);
  expect(gate("a","complete",true,false,true,true)).toBe(true);
  now=14999;expect(gate("a","attention",true,false,false,false)).toBe(false);
  expect(gate("b","attention",true,false,false,false)).toBe(true);
  now=15000;expect(gate("a","attention",true,false,false,false)).toBe(true);
  expect(play.mock.calls).toEqual([["complete"],["attention"],["attention"]]);
 });
 it("missing AudioContext silently degrades",()=>{expect(()=>playChime("attention")).not.toThrow();});
});
it("executes production sleep controller: one lock, zero/disabled/quit release",()=>{
 const source=readFileSync("src/main/main.ts","utf8");
 const body=source.slice(source.indexOf("export function createSleepBlockerController"),source.indexOf("const sleepBlocker ="));
 const exports:Record<string,Function>={};
 new Function("exports",stripTypeScriptTypes(body.replace("export function", "function"))+";exports.createSleepBlockerController=createSleepBlockerController;")(exports);
 const api={start:vi.fn(()=>7),stop:vi.fn()};
 const c=exports.createSleepBlockerController(api);
 c.update(2,true);c.update(4,true);expect(api.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
 c.update(0,true);expect(api.stop).toHaveBeenLastCalledWith(7);
 c.update(1,true);c.update(1,false);expect(api.stop).toHaveBeenCalledTimes(2);
 c.update(1,true);c.release();c.release();expect(api.stop).toHaveBeenCalledTimes(3);
 expect(source).toContain('app.on("before-quit", () => sleepBlocker.release())');
 expect(source).toContain('app.on("will-quit", () => sleepBlocker.release())');
 expect(source).toMatch(/ipcMain.handle\("syn:set-sleep-blocker",[\s\S]*?trusted\(event\)/);
});
it("settings persist disabled flags and project defaults through a fresh manager",async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),"syn-f1c-"));
 try{const manager=new SettingsManager(dir);await manager.update({audioChimes:false,preventSleepWhileWorking:false,projectDefaultAgents:{p:"agent"}});
 expect(new SettingsManager(dir).read()).toMatchObject({audioChimes:false,preventSleepWhileWorking:false,projectDefaultAgents:{p:"agent"}});
 }finally{rmSync(dir,{recursive:true,force:true});}
});

// Mount the production project form: validate actual submit/close/reset wiring.
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
const fixture=vi.hoisted(()=>({nodes:{} as Record<string,any>,createProject:vi.fn(async()=>{}),close:vi.fn(),legacyClient:false,request:vi.fn(async()=>({})),setSessionMcp:vi.fn(async()=>({}))}));
vi.mock("../src/renderer/store/workbenchStore",()=>({
 useWorkbench:Object.assign((select:Function)=>select({nodes:fixture.nodes}),{getState:()=>({nodes:fixture.nodes})}),
 client:()=>({listHarnessTemplates:async()=>[]}),
 createProject:fixture.createProject,governanceClient:()=>({getSettings:async()=>({}),updateSettings:async()=>({}),
 request:fixture.legacyClient?undefined:fixture.request,
 listMcpConnectionRecords:async()=>[{name:"alpha",enabled:true},{name:"beta",enabled:true}],setSessionMcp:fixture.setSessionMcp}),
 useNodeRead:()=>undefined, usePageNode:()=>({}),statusLabel:{online:"在线"},statusColor:{online:""},
 errorLabel:()=> "错误", addNode:vi.fn(),createThread:vi.fn(),issueToken:vi.fn(),listTokens:vi.fn(),revokeToken:vi.fn(),listNodeDirs:vi.fn(),removeNode:vi.fn(),
}));
vi.mock("../src/renderer/ui",()=>({
 Modal:({children}:any)=>createElement("div",null,children),
 Btn:({children,loading,variant,size,...props}:any)=>createElement("button",{type:"button",...props},children),
 SelectMenu:({ariaLabel,value,options,onChange}:any)=>createElement("button",{type:"button","aria-label":ariaLabel,onClick:()=>onChange(options[0].value)},value),
 useDismiss:()=>{},Dot:()=>null,useConfirm:()=>[null,vi.fn()],formatTime:()=>"",
}));
vi.mock("../src/renderer/widgets/ChatCore/PermissionPicker",()=>({PermissionPicker:()=>null}));
import { MachineModal } from "../src/renderer/widgets/MachineModal";
it.each([true,false])("project form submits via modifier, keeps open/reset for continuous=%s",async more=>{
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
 fixture.nodes={n:{config:{nodeId:"n",label:"local",isLocal:true},status:"online",snapshot:{projects:[],entries:[],machine:{osKind:"linux"}}}};
 fixture.createProject.mockClear();fixture.close.mockClear();
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 try{
 await act(async()=>root.render(createElement(MachineModal,{kind:"project",close:fixture.close})));
 expect(host.querySelector('[aria-label="机器"]')).toBeNull();
 const inputs=host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
 // React's controlled inputs need the native value setter to simulate typing.
 await act(async()=>{
   for(const [i,value] of ["/tmp/example","Example"].entries()){
     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(inputs[i],value);
     inputs[i].dispatchEvent(new Event("input",{bubbles:true}));
     inputs[i].dispatchEvent(new Event("change",{bubbles:true}));
   }
   if(more) host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
 });
 await act(async()=>{inputs[0].dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",metaKey:more,ctrlKey:!more,bubbles:true}));});
 expect(fixture.createProject).toHaveBeenCalledTimes(1);
 expect(fixture.close).toHaveBeenCalledTimes(more?0:1);
 if(more) expect(Array.from(host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')).map(e=>e.value)).toEqual(["",""]);
 fixture.nodes={...fixture.nodes,m:{...fixture.nodes.n,config:{nodeId:"m",label:"remote"}}};
 await act(async()=>root.render(createElement(MachineModal,{kind:"project",close:fixture.close})));
 expect(host.querySelector('[aria-label="机器"]')).not.toBeNull();
 }finally{await act(async()=>root.unmount());host.remove();}
});
it("Web Audio completion is one soft oscillator; attention is two",async()=>{
 const starts=vi.fn(),stops=vi.fn(),ramps=vi.fn(),disconnect=vi.fn();
 class FakeAudio {
  currentTime=5;destination={};resume(){return Promise.resolve();}
  createOscillator(){return {frequency:{value:0},connect:vi.fn(),start:starts,stop:stops,disconnect,onended:null};}
  createGain(){return {gain:{setValueAtTime:vi.fn(),linearRampToValueAtTime:ramps,exponentialRampToValueAtTime:vi.fn()},connect:vi.fn(),disconnect};}
 }
 vi.stubGlobal("AudioContext",FakeAudio);
 try{
  playChime("complete");await Promise.resolve();expect(starts).toHaveBeenCalledTimes(1);
  playChime("attention");await Promise.resolve();expect(starts).toHaveBeenCalledTimes(3);
  expect(starts.mock.calls.map(c=>c[0])).toEqual([5,5,5.16]);
  expect(stops).toHaveBeenCalledTimes(3);expect(ramps.mock.calls.every(c=>c[0]<=0.035)).toBe(true);
 }finally{vi.unstubAllGlobals();}
});

import { useUiMeta } from "../src/renderer/store/uiMetaClient";

it("App attention queue includes persisted unread with an empty memory Set and preserves priority", async () => {
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
 const source=readFileSync("src/renderer/App.tsx","utf8");
 expect(source).toContain('useUiMeta(Object.values(nodes).filter(n => n.status === "online").map(n => n.config.nodeId))');
 expect(source).toContain("workbenchAttention(nodes, unread, meta, p0Summary.items)");
 const nodeId="persisted-unread-regression";
 const threads=[{threadId:"done",status:"idle"},{threadId:"read",status:"idle"},{threadId:"error",status:"error"},{threadId:"approval",status:"waiting_approval"},{threadId:"running",status:"running"},{threadId:"archived",status:"idle",archived:true}];
 const nodes={[nodeId]:{config:{nodeId},status:"online",snapshot:{threads,pendingApprovals:[],pendingGavels:[]}}} as never;
 const blockers=[
  {nodeId,id:"err",threadId:"error",kind:"thread_error"},
  {nodeId,id:"req",threadId:"approval",kind:"approval"},
 ] as const;
 fixture.request.mockResolvedValue({done:{unread:true},running:{unread:true},archived:{unread:true}});
 fixture.legacyClient=false;
 function QueueProbe(){const meta=useUiMeta([nodeId]);return createElement("output",null,JSON.stringify(workbenchAttention(nodes,new Set(),meta,blockers).map((t:any)=>t.threadId)));}
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 try{
  await act(async()=>root.render(createElement(QueueProbe)));
  expect(fixture.request).toHaveBeenCalledWith("/api/ui-meta",expect.anything());
  expect(JSON.parse(host.textContent!)).toEqual(["approval","error","done"]);
  expect(workbenchAttention(nodes,new Set([JSON.stringify([nodeId,"read"])]),{},blockers).map((t:any)=>t.threadId)).toEqual(["approval","error","read"]);
 }finally{await act(async()=>root.unmount());host.remove();fixture.request.mockResolvedValue({});}
});
it.each(["missing", "rejected"])("ui-meta %s endpoint silently falls back for older clients", async mode => {
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
 fixture.legacyClient=mode==="missing";
 if(mode==="rejected") fixture.request.mockRejectedValueOnce(new Error("unsupported endpoint"));
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 function Probe(){const meta=useUiMeta(["legacy-"+mode]);return createElement("output",null,meta["legacy-"+mode]?.done?.unread?"unread":"empty");}
 try{await act(async()=>root.render(createElement(Probe)));expect(host.textContent).toBe("empty");}
 finally{await act(async()=>root.unmount());host.remove();fixture.legacyClient=false;}
});
