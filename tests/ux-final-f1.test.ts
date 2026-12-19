// @vitest-environment happy-dom
import { act, createElement as h, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TurnScrubber } from "../src/renderer/widgets/ChatCore/TurnScrubber";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { ChatView } from "../src/renderer/features/chat/ChatView";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { useQuoteSelection } from "../src/renderer/store/quoteSelection";
import { ensureTestStorage } from "./testStorage";
import { fixture } from "./kernelFixture";
import { DatabaseSync } from "node:sqlite";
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
function select(el: Element) {
  const range = document.createRange(); range.selectNodeContents(el);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  el.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}));
}

import {execFile} from "node:child_process";
import {promisify} from "node:util";
it("Stage F1 A/B/C complete isolated suites",async()=>{
 const result=await promisify(execFile)("pnpm",["exec","vitest","run","tests/ux-final-f1a.test.ts","tests/ux-final-f1b.test.ts","tests/ux-final-f1c.test.ts","src/shared/selfUpgrade.test.ts","--maxWorkers=2"],{cwd:process.cwd(),timeout:180000,maxBuffer:4*1024*1024}).catch(error=>{throw new Error(error.stdout+error.stderr);});
 console.info(result.stdout.split("\n").filter(line=>/Test Files|Tests /.test(line)).join("\n"));
 expect(result.stdout).toContain("4 passed");
},200000);
it("real ChatView + ChatComposer: selected AI quote capsule and redacted send",async()=>{
 await import("../src/renderer/widgets/ChatCore/MarkdownBody");
 const secret="sk-test-"+"a".repeat(40);
 vi.spyOn(store,"resolveProjectFiles").mockResolvedValue({results:[{candidate:"a.ts",status:"resolved",matches:[{relPath:"a.ts",absPath:"/p/a.ts"}]}]});
 store.useWorkbench.setState({items:[user("u"),{...assistant,text:assistant.text+" 文件 `a.ts`"}],draftsByThread:{"n:t":secret}});
 const send=vi.spyOn(store,"sendMessageToNode").mockResolvedValue(undefined as never);
 await render(h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()}));
 await expect.poll(async()=>{await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});return !!document.querySelector('[data-chat-role="assistant"] .markdown');},{timeout:5000}).toBe(true);
 const fileButton = button("a.ts");
 expect(fileButton).toBeTruthy();
 await act(async()=>select(document.querySelector('[data-chat-role="assistant"] .markdown')!));
 expect(window.getSelection()?.toString()).toContain("reply bold");
 expect(button("a.ts")).toBe(fileButton);
 await click(button("引用追问"));
 expect(document.querySelector('[data-testid="quote-capsule"]')?.textContent).toContain("reply bold");
 const input=document.querySelector("textarea")!;
 await act(async()=>input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
 const scroller = document.querySelector('[data-chat-role="assistant"]')!.closest(".overflow-y-auto") as HTMLElement;
 Object.defineProperties(scroller, { scrollHeight:{value:900}, clientHeight:{value:300} });
 scroller.scrollTop = 20;
 const wheel = new Event("wheel", { bubbles: true, cancelable: true });
 Object.defineProperty(wheel, "deltaY", { value: -120 });
 await act(async () => scroller.dispatchEvent(wheel));
 expect(button("↓ 回到底部")).toBeTruthy();
 expect(send).toHaveBeenCalledTimes(1);
 expect(scroller.scrollTop).toBe(20);
 expect(send.mock.calls[0][2]).toContain("> reply bold");expect(send.mock.calls[0][2]).toContain(secret);
 expect(document.querySelector('[data-testid="quote-capsule"]')).toBeNull();
});

it("portals the quote button to body and dismisses it on scrolling or resizing", async () => {
  await render(h(ChatTranscript,{items:[user("u"),assistant],pending:[],online:true,onQuote:vi.fn()}));
  const message = document.querySelector('[data-chat-role="assistant"]')!;
  for (const type of ["scroll","resize"]) {
    await act(async()=>select(message.querySelector(".markdown")!));
    expect(button("引用追问")?.parentElement).toBe(document.body);
    expect(message.parentElement?.lastElementChild).toBe(message);
    await act(async()=> (type==="scroll"?message:window).dispatchEvent(new Event(type)));
    expect(button("引用追问")).toBeUndefined();
  }
});

it("follows resize outside the transcript and after pointercancel, but pauses for transcript selections", async () => {
  const observers = new Map<Element,()=>void>();
  vi.stubGlobal("ResizeObserver",class {
    constructor(private callback:()=>void) {}
    observe(el:Element) { observers.set(el,this.callback); }
    disconnect() {}
    unobserve(el:Element) { observers.delete(el); }
  });
  store.useWorkbench.setState({items:[user("u"),assistant]});
  await render(h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()}));
  const message = document.querySelector('[data-chat-role="assistant"]')!;
  const scroller = message.closest(".overflow-y-auto") as HTMLElement;
  const resize = observers.get(scroller.firstElementChild!)!;
  let height = 500, top = 200;
  Object.defineProperties(scroller,{
    scrollHeight:{get:()=>height},clientHeight:{value:300},
    scrollTop:{get:()=>top,set:(value:number)=>{top = Math.max(0,Math.min(value,height-300));}},
  });
  await act(async()=>select(message.querySelector(".markdown")!));
  height = 800;
  await act(async()=>resize());
  expect(scroller.scrollTop).toBe(200);
  expect(button("↓ 回到底部")).toBeTruthy();

  const sidebar = document.body.appendChild(document.createElement("aside"));
  sidebar.textContent = "outside";
  await act(async()=>select(sidebar));
  await act(async()=>resize());
  expect(scroller.scrollTop).toBe(500);
  expect(button("↓ 回到底部")).toBeUndefined();

  await act(async()=>scroller.dispatchEvent(new Event("pointerdown",{bubbles:true})));
  height = 1300;
  await act(async()=>resize());
  expect(scroller.scrollTop).toBe(500);
  await act(async()=>window.dispatchEvent(new Event("pointercancel")));
  height = 1600;
  await act(async()=>resize());
  expect(scroller.scrollTop).toBe(1300);
});
