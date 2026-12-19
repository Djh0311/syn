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

// F1-A owns the above/onSend contract, F1-B owns the composer implementation.
vi.mock("../src/renderer/widgets/ChatCore/ChatComposer", () => ({
  ChatComposer: (props: { above: import("react").ReactNode; inputRef: import("react").Ref<HTMLTextAreaElement>; value: string; onChange: (s:string)=>void; onSend:(opts:{queued:boolean;textOverride?:string})=>void }) =>
    h("div", {}, props.above, h("textarea", {ref:props.inputRef,value:props.value,onChange:(e:import("react").ChangeEvent<HTMLTextAreaElement>)=>props.onChange(e.target.value),onKeyDown:(e:import("react").KeyboardEvent)=>{if(e.key==="Enter")props.onSend({queued:false});}})),
}));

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
function actionButton(label: string) {
  const action = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  expect(action.title).toBe(label);
  expect(action.classList.contains("min-w-[24px]")).toBe(true);
  expect(action.classList.contains("min-h-[24px]")).toBe(true);
  expect(action.querySelector("svg")?.getAttribute("width")).toBe("14");
  return action;
}
function select(el: Element) {
  const range = document.createRange(); range.selectNodeContents(el);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  el.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}));
}
it("scrubber shows for >=1 prompts, counts exactly 30, jumps and tracks sticky current prompt with observer fallback", async () => {
  const scroll = createRef<HTMLDivElement>();
  const items = Array.from({length:30},(_,i)=>user("q"+i));
  const view = (count:number,compact=false) => h("div",{},h("div",{ref:scroll},h(ChatTranscript,{items:items.slice(0,count)})),h(TurnScrubber,{items:items.slice(0,count),scroll,compact}));
  await render(view(0)); expect(document.querySelector("nav")).toBeNull();
  await render(view(2)); expect(document.querySelectorAll("nav button")).toHaveLength(2);
  await render(view(30)); expect(document.querySelectorAll("nav button")).toHaveLength(30);
  const target = document.querySelector<HTMLElement>('[data-item-id="q12"]')!;
  target.scrollIntoView = vi.fn();
  await click(document.querySelectorAll("nav button")[12]);
  expect(target.scrollIntoView).toHaveBeenCalledWith({behavior:"smooth",block:"start"});
  const nodes = [...document.querySelectorAll<HTMLElement>('[data-chat-role="user"]')];
  nodes.forEach((el,i)=>vi.spyOn(el,"getBoundingClientRect").mockReturnValue({top:i<=12?-100:100,bottom:i<=12?-20:150} as DOMRect));
  await act(async()=>scroll.current!.dispatchEvent(new Event("scroll")));
  expect(document.querySelector('[data-testid="sticky-prompt"]')?.textContent).toBe("q12");
  expect(document.querySelector('[data-testid="sticky-prompt"]')?.getAttribute("title")).toBe("q12");
  await click(document.querySelector('[data-testid="sticky-prompt"]'));
  expect(target.scrollIntoView).toHaveBeenCalledTimes(2);
  await render(view(30,true)); expect(document.querySelector("nav")).toBeNull();
});
it("observer observes each user and disconnects",async()=>{
  const observe=vi.fn(),disconnect=vi.fn();
  vi.stubGlobal("IntersectionObserver",class { observe=observe; disconnect=disconnect; });
  const scroll=createRef<HTMLDivElement>();
  await render(h("div",{},h("div",{ref:scroll},h(ChatTranscript,{items:[user("u"),assistant,user("v")]})),h(TurnScrubber,{items:[user("u"),assistant,user("v")],scroll})));
  expect(observe).toHaveBeenCalledTimes(2);
  await render(h("div")); expect(disconnect).toHaveBeenCalledOnce();
});
it("assistant-only selection enters composer above; sends blockquote and clears only on successful send; edit restores metadata and fork passes item ID", async () => {
  const source = {...user("u","original"),workflows:[{id:"w",title:"workflow"}],referencedThreads:[{threadId:"r",title:"ref"}]} as TranscriptItem;
  store.useWorkbench.setState({items:[source,assistant],draftsByThread:{"n:t":"question"}});
  const send = vi.spyOn(store,"sendMessageToNode").mockResolvedValue(undefined as never);
  const fork = vi.spyOn(store,"forkThread").mockResolvedValue();
  await render(h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()}));
  await act(async()=>select(document.querySelector('[data-chat-role="user"]')!));
  expect(button("引用追问")).toBeUndefined();
  await act(async()=>select(document.querySelector('[data-chat-role="assistant"] .markdown')!));
  await click(button("引用追问"));
  const capsule = document.querySelector('[data-testid="quote-capsule"]');
  expect(capsule?.textContent).toContain("reply bold");
  expect(document.querySelector('[data-testid="chat-composer-dock"]')?.contains(capsule)).toBe(true);
  const input = document.querySelector("textarea")!;
  await act(async()=>input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
  expect(send).toHaveBeenCalledWith("n","t","> reply bold\n> （来源定位：thread=t item=a；如上下文不清且有权限，可按需用 read_thread 回看该消息及邻近 2 条）\n\nquestion","agent",undefined);
  expect(document.querySelector('[data-testid="quote-capsule"]')).toBeNull();
  await click(actionButton("编辑后重发"));
  expect(store.useWorkbench.getState().draftsByThread["n:t"]).toBe("original");
  expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n:t"]).toEqual(["w"]);
  expect(store.useWorkbench.getState().referencedIdsByKey["n:t"]).toEqual(["r"]);
  expect(document.activeElement).toBe(input);
  await click(actionButton("从此处分叉"));
  expect(fork).toHaveBeenCalledWith("t",expect.any(String),"u");
});
it("A-26 restarts the copy acknowledgement on repeated clicks and copies clean Markdown and code",async()=>{
  const write = vi.spyOn(navigator.clipboard,"writeText").mockResolvedValue();
  await render(h(ChatTranscript,{items:[{...assistant,text:"<think>private</think>**public**"}]}));
  vi.useFakeTimers();
  const copy = actionButton("复制全文");
  expect(copy.querySelector(".lucide-copy")).toBeTruthy();
  await click(copy);
  await act(async () => vi.advanceTimersByTime(1000));
  await click(copy);
  await act(async () => vi.advanceTimersByTime(1799));
  expect(copy.querySelector(".lucide-check")).toBeTruthy();
  await act(async () => vi.advanceTimersByTime(1));
  expect(copy.querySelector(".lucide-copy")).toBeTruthy();
  vi.useRealTimers();
  expect(write).toHaveBeenLastCalledWith("**public**");
  await render(h(MarkdownBody,{text:"\x60\x60\x60ts\nconst n = 1;\n\x60\x60\x60"}));
  await click(document.querySelector('[aria-label="复制代码"]'));
  expect(write).toHaveBeenLastCalledWith("const n = 1;\n"); expect(button("✓ 已复制")).toBeTruthy();
});
it("does not export or render LiveProgress ticker above the composer", async () => {
  const mod = await import("../src/renderer/widgets/ChatCore/TurnScrubber");
  expect("LiveProgress" in mod).toBe(false);
  await render(h(ChatView, { node, thread: { ...snapshot.threads[0], status: "running" }, drawer: false, toggleDrawer: vi.fn() }));
  expect(document.querySelector('[data-testid="live-progress"]')).toBeNull();
});
it("real isolated kernel fork includes cutoff, excludes every later message and rejects unknown cutoff",async()=>{
  (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;
  const f=await fixture(), t=await f.thread();
  await f.message(t.threadId,"FIRST_MARKER"); await f.done(t.threadId);
  await f.message(t.threadId,"CUTOFF_MARKER"); const middle=await f.done(t.threadId);
  const cutoff=middle.items.findLast(i=>i.type==="assistant")!;
  await f.message(t.threadId,"FORBIDDEN_FUTURE_MARKER"); await f.done(t.threadId);
  const child=await f.client.forkThread(t.threadId,undefined,"f1a-cutoff",{untilItemId:cutoff.itemId});
  const db=new DatabaseSync(path.join(f.dataDir,"kernel.sqlite"),{readOnly:true});
  try {
    const row=db.prepare("SELECT * FROM threads WHERE thread_id=?").get(child.threadId)!;
    const serialized=JSON.stringify(row);
    expect(serialized).toContain("FIRST_MARKER"); expect(serialized).toContain("CUTOFF_MARKER"); expect(serialized).not.toContain("FORBIDDEN_FUTURE_MARKER");
  } finally { db.close(); }
  await expect(f.client.forkThread(t.threadId,undefined,"bad",{untilItemId:"missing"})).rejects.toMatchObject({status:400});
},30000);
