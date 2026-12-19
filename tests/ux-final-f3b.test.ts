// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi, onTestFinished } from "vitest";
import { startTraySync } from "../src/renderer/traySync";
import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import { trayMenu, trayPresentation, type TrayThread } from "../src/main/trayTicker";
import { ImageLightbox } from "../src/renderer/widgets/ImageLightbox";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { useQuoteSelection } from "../src/renderer/store/quoteSelection";
import { ensureTestStorage } from "./testStorage";
import { fixture } from "./kernelFixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const user = (id: string, text = id): Extract<TranscriptItem, {type:"user"}> => ({ type: "user", itemId: id, threadId: "t", createdAt: at, text });
const assistant: Extract<TranscriptItem, {type:"assistant"}> = { ...user("a"), type: "assistant", text: "reply **bold**" };
const snapshot = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" },
  settings: { defaultAgent: "agent", defaultModel: "model" },
  entries: [{id:"agent",label:"Agent",command:"mock",installed:true,models:[{modelId:"model",name:"Model"}],capabilities:{mcp:true,loadSession:true,cancel:true}}],
  projects: [{ projectId: "p", machineId: "n", name: "项目", cwd: "/tmp/p", ...times }],
  threads: [{ threadId: "t", title: "对话", projectId: "p", entryId: "agent", status: "idle", archived: false, ...times }],
  pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://127.0.0.1:9", token: "", isLocal: true }, status: "online", snapshot };
const initial = store.useWorkbench.getState();
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const [key, value] of Object.entries({
    SYN_OWN_GATEWAY_URL:"http://127.0.0.1:9", SYN_OWN_MCP_URL:"http://127.0.0.1:9", SYN_GATEWAY_BACKEND:"own",
    SYN_V2_DISABLE_AUTO_MAGPIE:"1", SYN_V2_DISABLE_AUTO_PROBE:"1", SYN_V2_DISABLE_DEFAULT_MCP:"1",
  })) vi.stubEnv(key,value);
  store.useWorkbench.setState({...initial,nodes:{n:node},selected:{nodeId:"n",threadId:"t"}, items:[]},true);
  useQuoteSelection.setState({quotes:{}});
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  store.useWorkbench.setState(initial,true);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers();
});
const render = (el: ReturnType<typeof h>) => act(async () => root.render(el));
const click = (el: Element | null | undefined) => act(async () => { expect(el).toBeTruthy(); (el as HTMLElement).click(); });
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent === text);

it.each([[0,0],[2,0],[1,2]])("tray counts %i running %i approvals and actions", (running, approval) => {
 const threads: TrayThread[] = Array.from({length:running+approval}, (_,i) => ({nodeId:"n",threadId:String(i),title:"任务"+i,status:i<running?"running":"approval"}));
 const view=trayPresentation(threads);
 expect(view.title).toBe(running+approval ? `Syn · ${running} 跑中 · ${approval} 待批` : "Syn");
 expect(view.tooltip).toBe(`Syn · ${running} 跑中 · ${approval} 待批`);
 const actions={open:vi.fn(),spotlight:vi.fn(),release:vi.fn(),quit:vi.fn(),locate:vi.fn()};
 const menu=trayMenu(threads,actions); expect(menu[0].label).toBe(view.tooltip);
 menu.find(m=>m.label==="释放空闲内存")!.click!(); expect(actions.release).toHaveBeenCalledOnce();
 if(threads.length){menu[2].click!();expect(actions.locate).toHaveBeenCalledWith(threads[0]);}
});
it("tray rows keep the old label format without a machine and bracket the machine label when present",()=>{
 const actions={open:vi.fn(),spotlight:vi.fn(),release:vi.fn(),quit:vi.fn(),locate:vi.fn()};
 const base: TrayThread={nodeId:"n",threadId:"t",title:"对话",status:"running"};
 expect(trayMenu([base],actions)[2].label).toBe("跑中 · 对话");
 expect(trayMenu([{...base,machineLabel:"本机"}],actions)[2].label).toBe("跑中 · [本机] 对话");
});
it("real isolated kernel btw reads two rounds without transcript or tool mutation", async()=>{
 (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy=true;
 const requests: any[]=[]; const secret="sk-test-"+"a".repeat(40);
 const server=createServer(async(req,res)=>{
  if(req.url==="/v1/models"){res.setHeader("content-type","application/json");res.end(JSON.stringify({data:[{id:"mock"}]}));return;}
  if(req.url!=="/v1/chat/completions"){res.writeHead(404);res.end();return;}
  let body="";for await(const chunk of req)body+=chunk;
  requests.push(JSON.parse(body));res.setHeader("content-type","application/json");res.end(JSON.stringify({choices:[{message:{content:"端口 18940 "+secret}}]}));
 });
 server.listen(0,"127.0.0.1");await once(server,"listening");
 onTestFinished(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 vi.stubEnv("SYN_OWN_GATEWAY_URL",`http://127.0.0.1:${(server.address() as any).port}`);
 const f=await fixture();const t=await f.thread();
 await f.message(t.threadId,"plain");await f.done(t.threadId);await f.message(t.threadId,"plain");
 const before=await f.done(t.threadId);const calls=f.calls();
 expect(before.items.filter(i=>i.type==="user")).toHaveLength(2);
 const answer=await f.client.request(`/api/threads/${t.threadId}/btw`,z.object({answer:z.string()}),{method:"POST",body:JSON.stringify({question:"端口是什么 "+secret})});
 expect(answer.answer).toContain(secret);
 expect((await f.client.getThreadDetail(t.threadId)).items).toEqual(before.items);
 expect(f.calls()).toEqual(calls);expect(requests).toHaveLength(1);expect(requests[0]).not.toHaveProperty("tools");
 expect(JSON.stringify(requests[0])).toContain(secret);expect(requests[0].messages[1].content).toContain("最终回复");
});
it("ChatView intercepts /btw before send/queue/steer and Escape burns the card",async()=>{
 const send=vi.spyOn(store,"sendMessage");const queue=vi.spyOn(store,"queueMessage");const steer=vi.spyOn(store,"steerMessage");
 const request=vi.fn().mockResolvedValue({answer:"18940"});vi.spyOn(store,"governanceClient").mockReturnValue({request} as any);
 store.useWorkbench.setState({draftsByThread:{"n:t":"/btw 端口是什么"}});
 await render(h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()}));
 await act(async()=>document.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
 expect(document.querySelector('[aria-label="旁白快问"]')?.textContent).toContain("18940");
 expect(request.mock.calls[0][0]).toBe("/api/threads/t/btw");expect(send).not.toHaveBeenCalled();expect(queue).not.toHaveBeenCalled();expect(steer).not.toHaveBeenCalled();
 await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})));
 expect(document.querySelector('[aria-label="旁白快问"]')).toBeNull();expect(request.mock.calls[0][2].signal.aborted).toBe(true);
});
const png="data:image/png;base64,iVBORw0KGgo=";
it("markdown image opens a gallery, zooms, switches, copies and closes",async()=>{
 const copyImage=vi.fn().mockResolvedValue(undefined);vi.stubGlobal("synDesktop",{copyImage});
 await render(h(MarkdownBody,{text:`![one](${png}) ![two](${png}AAAA)`}));
 await click(document.querySelector('[aria-label="放大图片 one"]'));
 const dialog=document.querySelector('[role="dialog"]');expect(dialog).toBeTruthy();
 const stage=[...dialog!.children].find(el=>el.className.includes("items-center")&&el.className.includes("justify-center"));
 expect(stage).toBeTruthy();expect(dialog!.querySelector("img")?.className).toContain("object-contain");
 await click(button("放大"));expect(document.querySelector("output")?.textContent).toBe("125%");
 await click(button("1:1"));expect(document.querySelector("output")?.textContent).toBe("100%");
 await click(button("下一张"));expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(png+"AAAA");
 await click(button("复制图片"));expect(copyImage).toHaveBeenCalledWith(png+"AAAA");
 await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})));expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("trusted image IPC calls writeImage exactly once and rejects untrusted or invalid data",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"syn-f3b-ipc-"));onTestFinished(()=>fs.rmSync(dir,{recursive:true,force:true}));
 vi.stubEnv("SYN_V2_DATA_DIR",dir);
 const contents={mainFrame:{},getOSProcessId:()=>222,setWindowOpenHandler:vi.fn(),on:vi.fn()};const handle=vi.fn();const loaded=vi.fn();const writeImage=vi.fn();
 const decoded={isEmpty:()=>false,getSize:()=>({width:1,height:1}),toPNG:()=>Buffer.from("png")};
 vi.doMock("electron",()=>({app:{whenReady:()=>Promise.resolve(),on:vi.fn(),getAppMetrics:()=>[{pid:process.pid,type:"Browser",memory:{workingSetSize:100}},{pid:222,type:"Tab",memory:{workingSetSize:200}}]},ipcMain:{on:vi.fn(),handle},
 BrowserWindow:class{webContents=contents;on(){}once(){}isDestroyed(){return false;}loadFile(){loaded();}},
 clipboard:{writeImage},nativeImage:{createFromBuffer:vi.fn(()=>decoded)},dialog:{showSaveDialog:vi.fn(async()=>({canceled:true}))}}));
 vi.doMock("../src/main/services",()=>({createServices:()=>({ensureServices:async()=>{}})}));
 vi.doMock("../src/shared/blackbox",()=>({createBlackboxLogger:()=>({write(){}}),installCrashHandlers(){},mirrorProcessOutput(){}}));
 vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("{}")));
 try{await import("../src/main/main");await vi.waitFor(()=>expect(loaded).toHaveBeenCalled());
 const copy=handle.mock.calls.find(c=>c[0]==="syn:copy-image")![1];const event={sender:contents,senderFrame:contents.mainFrame};
 const memory=handle.mock.calls.find(c=>c[0]==="syn:app-memory")![1];
 expect(memory(event)).toEqual({mainBytes:102400,rendererBytes:204800,gpuBytes:undefined,totalBytes:307200});
 expect(()=>memory({sender:{},senderFrame:{}})).toThrow();
 copy(event,png);expect(writeImage).toHaveBeenCalledExactlyOnceWith(decoded);
 expect(()=>copy({sender:{},senderFrame:{}},png)).toThrow();expect(()=>copy(event,"file:///etc/passwd")).toThrow();expect(writeImage).toHaveBeenCalledTimes(1);
 }finally{vi.doUnmock("electron");vi.doUnmock("../src/main/services");vi.doUnmock("../src/shared/blackbox");}
});

it("tray subscription updates on store changes and releases online nodes plus caches", async()=>{
 const syncTray=vi.fn().mockResolvedValue(undefined);let release=()=>{};const off=vi.fn();
 vi.stubGlobal("synDesktop",{syncTray,onReleaseIdle:(cb:()=>void)=>{release=cb;return off;}});
 const request=vi.fn().mockResolvedValue({});vi.spyOn(store,"governanceClient").mockReturnValue({request} as any);
 const event=vi.fn();window.addEventListener("syn:release-idle-memory",event);
 const stop=startTraySync();
 try {
 expect(syncTray).toHaveBeenLastCalledWith([]);
 store.useWorkbench.setState({nodes:{n:{...node,snapshot:{...snapshot,threads:[{...snapshot.threads[0],status:"running"}]}}}});
 expect(syncTray).toHaveBeenLastCalledWith([{nodeId:"n",threadId:"t",title:"对话",status:"running",machineLabel:"本机"}]);
 release();await Promise.resolve();expect(event).toHaveBeenCalledOnce();expect(request.mock.calls[0][0]).toBe("/api/ops/memory/release-idle");
 }finally{stop();window.removeEventListener("syn:release-idle-memory",event);}expect(off).toHaveBeenCalledOnce();
});
it("package source adds no audio input or unsafe renderer constructs",()=>{
 const files=["src/main/main.ts","src/main/preload.ts","src/main/trayTicker.ts","src/renderer/traySync.ts","src/renderer/widgets/ChatCore/BtwAsideCard.tsx","src/renderer/widgets/ImageLightbox.tsx","src/renderer/features/chat/ChatView.tsx","src/renderer/widgets/ChatCore/MarkdownBody.tsx"];
 for(const file of files)expect(fs.readFileSync(file,"utf8")).not.toMatch(/getUserMedia|MediaRecorder|NSMicrophoneUsageDescription|SenseVoice/);
});
