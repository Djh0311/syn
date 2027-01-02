// @vitest-environment happy-dom
import {act,createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {beforeEach,afterEach,it,expect,vi} from "vitest";
import {toast} from "sonner";
import {KernelSnapshot, type CompactResult} from "../src/shared/protocol";
import {RemoteKernelClient, RemoteSocketCoordinator} from "../src/shared/remoteClient";
import {proxyTimeoutMs} from "../src/main/proxyTimeout";
import {App} from "../src/renderer/App";
import {ChatView, DraftChatView} from "../src/renderer/features/chat/ChatView";
import {ProjectSettingsModal} from "../src/renderer/widgets/ProjectSettingsModal";
import {ContextUsage} from "../src/renderer/widgets/ChatCore/PlanPanel";
import * as store from "../src/renderer/store/workbenchStore";
import { useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import {clearResourceStore, readResource, writeResource} from "../src/renderer/store/resourceStore";
import {ensureTestStorage} from "./testStorage";

const at=new Date().toISOString();
const times={createdAt:at,updatedAt:at,lastActivityAt:at};
const entry={id:"agent",label:"Agent",command:"mock",installed:true,models:[{modelId:"model",name:"Model"}],capabilities:{mcp:false,loadSession:true,cancel:true}};
const snapshot=KernelSnapshot.parse({epoch:"epoch",seq:1,machine:{machineId:"n",hostname:"n",displayName:"测试机",osKind:"linux"},
  settings:{defaultAgent:"agent",defaultModel:"model",defaultPermissionMode:"ask"},
  entries:[{...entry,id:"first"},entry],projects:[{projectId:"p",machineId:"n",name:"项目甲",cwd:"/tmp",...times}],
  threads:["当前","参考"].map((title,i)=>({threadId:"t"+i,title,projectId:"p",entryId:"agent",status:"running",archived:false,...times})),
  threadRuntimeByThread:{t0:{plan:[{content:"检查",status:"completed"},{content:"处理",status:"in_progress"}],
    mode:{currentModeName:"编辑模式"},availableCommands:[{name:"///review",description:"复核",inputHint:"路径"}]}},
  pendingApprovals:[],touchedFilesByThread:{t0:[{relPath:"example.ts",action:"modified",threadId:"t0",updatedAt:at}]}});
const node:store.NodeView={config:{nodeId:"n",label:"本机",baseUrl:"http://localhost",token:"",isLocal:true},status:"online",snapshot};
let root:ReturnType<typeof createRoot>;
const initial=store.useWorkbench.getState();
beforeEach(()=>{
  ensureTestStorage();
  localStorage.clear();
  useComposerEnhancements.setState({ entries: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockReturnValue(new DOMRect(40,300,180,28));
  store.useWorkbench.setState({...initial,nodes:{n:node},selected:{nodeId:"n",threadId:"t0"}},true);
  root=createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(()=>{
  act(()=>root.unmount());
  store.useWorkbench.setState(initial,true);
  document.body.replaceChildren();
  delete window.synDesktop;
  vi.restoreAllMocks();vi.unstubAllGlobals();
});
const renderChat=()=>act(async()=>root.render(h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()})));
const find=(selector:string)=>document.querySelector<HTMLElement>(selector)!;
const click=(el:HTMLElement)=>act(async()=>el.click());
const option=(text:string)=>[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(e=>e.textContent?.includes(text))!;
async function fill(value:string,selector="textarea",caret=value.length){
  await act(async()=>{
    const el=find(selector) as HTMLTextAreaElement;
    const proto=el.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,"value")!.set!.call(el,value);
    el.setSelectionRange(caret,caret);
    el.dispatchEvent(new Event("input",{bubbles:true}));
  });
}
const key=(name:string,el:EventTarget=find("textarea"),ctrl=false)=>act(async()=>{
  el.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:name,ctrlKey:ctrl,cancelable:true}));
});

it("changes inherited thread permissions and saves the project default",async()=>{
  const update=vi.spyOn(store,"updateThreadPermissionMode").mockResolvedValue();
  const save=vi.spyOn(store,"updateProject").mockResolvedValue();
  await renderChat();
  const picker=find('[aria-label="对话权限模式"]');
  expect(picker.textContent).toContain("每步都问");
  await click(picker);
  const options=[...document.querySelectorAll('[role="option"]')];
  expect(options).toHaveLength(3);
  ["每步都问","自动","完全访问"].forEach((label,i)=>expect(options[i].textContent).toContain(label));
  expect(document.body.textContent).not.toMatch(/跟随默认|继承全局/);
  await click(option("完全访问"));
  expect(update).toHaveBeenCalledWith("n","t0","bypass");
  await act(async()=>root.render(h(ProjectSettingsModal,{nodeId:"n",project:snapshot.projects[0],close:vi.fn()})));
  await click(find('[aria-label="默认权限模式"]'));await click(option("自动"));
  await click([...document.querySelectorAll("button")].find(b=>b.textContent==="保存项目设置")!);
  expect(save).toHaveBeenCalledWith("n","p",{defaultPermissionMode:"auto"});
});

it("filters mentions, removes and sends references, steers on Enter and queues separately",async()=>{
  const steer=vi.spyOn(store,"steerMessageToNode").mockResolvedValue();
  const queue=vi.spyOn(store,"queueMessageToNode").mockResolvedValue();
  const select=vi.spyOn(store,"selectThread").mockResolvedValue();
  store.useWorkbench.setState({items:[{type:"user",threadId:"t0",itemId:"i",text:"此前",createdAt:at,referencedThreads:[{threadId:"t1",title:"历史引用"}]}]});
  await renderChat();
  await click([...document.querySelectorAll("button")].find(b=>b.textContent==="@历史引用")!);
  expect(select).toHaveBeenCalledWith("n","t1");
  await fill("@");expect(option("example.ts")).toBeTruthy();
  await fill("@项目");expect(option("当前")).toBeUndefined();await click(option("参考"));
  await click(find('[title="移除对话引用"]'));
  await fill("@参考");await key("Enter");
  await fill("继续");await key("Enter");
  expect(steer).toHaveBeenCalledWith("n","t0","继续","agent",undefined,undefined,["t1"]);
  await fill("随后");await click(find('[title^="排队"]'));
  expect(queue.mock.calls[0]?.[2]).toBe("随后");
});

it("runs Syn commands, fills agent commands, and displays the plan and mode",async()=>{
  const fork=vi.spyOn(store,"forkThread").mockResolvedValue();
  const handoff=vi.spyOn(store,"handoffThread").mockResolvedValue();
  vi.spyOn(store,"compactThread").mockResolvedValue({ok:false,supported:false,suggestion:"handoff"});
  const info=vi.spyOn(toast,"info");
  await act(async()=>root.render(h(ChatView,{node,thread:{...snapshot.threads[0],status:"idle"},drawer:false,toggleDrawer:vi.fn()})));
  expect(find("summary").textContent).toContain("已完成 1/2");
  expect(document.body.textContent).toContain("编辑模式");
  await click(find("summary"));expect(find("details").hasAttribute("open")).toBe(false);
  await fill("/");
  for(const cmd of ["new","fork","compact","handoff","review"])expect(option("/"+cmd)).toBeTruthy();
  await click(option("review"));expect((find("textarea") as HTMLTextAreaElement).value).toBe("/review ");
  await fill("/fork");await key("Enter");expect(fork).toHaveBeenCalledWith("t0",expect.any(String));
  await fill("/compact");await key("Enter");expect(info).toHaveBeenCalledWith(expect.stringContaining("/handoff"));
  await fill("/handoff 下轮备注");await key("Enter");
  expect(handoff).not.toHaveBeenCalled();
  expect(find('[role="dialog"]')).toBeTruthy();
  expect(document.querySelectorAll("[data-chat-composer] textarea")).toHaveLength(2);
  expect((find('[role="dialog"] [data-chat-composer] textarea') as HTMLTextAreaElement).value).toBe("下轮备注");
  expect((find('[data-thread-id="t0"] [data-chat-composer] textarea') as HTMLTextAreaElement).value).toBe("");
  expect(find('[role="dialog"] [data-testid="handoff-context-preview"]')).toBeTruthy();
  await click([...document.querySelectorAll("button")].find(b=>b.textContent==="取消交接")!);
  expect(find('[role="dialog"]')).toBeNull();
  expect(find('[data-testid="handoff-context-preview"]')).toBeNull();
  expect(document.querySelectorAll("[data-chat-composer] textarea")).toHaveLength(1);
  expect((find("[data-chat-composer] textarea") as HTMLTextAreaElement).value).toBe("/handoff 下轮备注");
  expect(find('[aria-label="对话权限模式"]')).toBeTruthy();
});
it("formats context usage including unknown capacity",async()=>{
  for (const [used,size,label,tone] of [[190000,1048576,"18.12%","text-primary"],[80,100,"80%","text-warn"],[95,100,"95%","text-destructive"],[100,null,"容量未知","text-muted-foreground"]] as const) {
    await act(async()=>root.render(h(ContextUsage,{used,size})));
    const ring = find('[role="img"]');
    expect(ring.title).toContain(label);
    if (size === null) expect(ring.textContent).toContain(String(used));
    expect(ring.getAttribute("aria-label")).toBe(ring.title);
    expect(ring.classList.contains(tone)).toBe(true);
    expect(ring.querySelectorAll("circle")).toHaveLength(size ? 2 : 1);
    expect(ring.title.includes("/compact")).toBe(size === 100);
  }
  await act(async()=>root.render(h(ContextUsage,{used:null})));
  expect(find("svg")).toBeNull();
});
it.each(["win32","darwin"])("shows live quota in the right companion column and reserves Windows controls on %s", async platform => {
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  window.synDesktop = {platform} as typeof window.synDesktop;
  await act(async()=>root.render(h(App)));
  const panel = find("#work-panel");
  expect(panel.hidden).toBe(false);
  expect(panel.classList.contains("pt-10")).toBe(platform === "win32");
  expect(panel.querySelector('[data-testid="floating-action-card"]')).toBeTruthy();
  const quotaCard = panel.querySelector('[data-testid="floating-quota-rings"]');
  expect(quotaCard).toBeTruthy();
  expect(find("#workbench-sidebar").querySelector('[data-testid="floating-quota-rings"]')).toBeFalsy();
  expect(panel.querySelector<HTMLElement>('[data-testid="right-panel-body"]')?.hidden).toBe(true);
});
it("refreshes live quota in the right column and repeatedly opens the full quota tab", async () => {
  clearResourceStore();
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  let pct = 71;
  vi.spyOn(store,"loadGatewayQuotas").mockImplementation(async () => ({
    machine:snapshot.machine, at, sources:[{id:"claude",kind:"claude",name:"Claude",health:"ok",
      remainingPct:pct,pools:[],accounts:[],summaryWindows:[{id:"five_hour",label:"5 小时",leftPct:pct,resetExpired:false}]}],
  }));
  await act(async()=>root.render(h(App)));
  const quotaRing = () => find('[data-testid="floating-quota-ring"][data-source="claude"]');
  expect(quotaRing().getAttribute("aria-label")).toContain("71%");
  writeResource("n", "quotas", 0, {});
  pct = 34;
  await click(find('[aria-label="刷新实时额度"]'));
  expect(quotaRing().getAttribute("aria-label")).toContain("34%");
  expect(readResource("n", "quotas", 0)).toBeUndefined();

  const tab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="usage-view"] button')].find(b => b.textContent === label)!;
  await click(quotaRing());
  expect(tab("总览").getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector('[data-testid="account-manager"]')).toBeTruthy();
  await click(find('[data-testid="usage-global-rules-btn"]'));
  expect(document.querySelector('[data-testid="usage-global-rules-drawer"]')).toBeTruthy();
  await click(find('[data-testid="usage-global-rules-drawer"]')?.closest('[role="dialog"]')?.querySelector('button[aria-label="关闭"]') as HTMLElement);
  await click(tab("全部模型"));
  expect(tab("全部模型").getAttribute("aria-pressed")).toBe("true");
  await click(find('[data-testid="icon-rail"] button[aria-label="对话"]'));
  await click(quotaRing());
  expect(tab("总览").getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector('[data-testid="account-manager"]')).toBeTruthy();
  clearResourceStore();
});

it("moves the pressed file tab to the assistant when a conversation becomes a draft", async () => {
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  await act(async()=>root.render(h(App)));
  const files = find('[data-testid="top-right-mode-files"]') as HTMLButtonElement;
  const expertsBtn = find('[data-testid="top-right-mode-experts"]') as HTMLButtonElement;
  await click(files);
  expect(files.getAttribute("aria-pressed")).toBe("true");
  await act(async()=>{ expect(store.startNewChat()).toBe(true); });
  expect(files.disabled).toBe(true);
  expect(expertsBtn.getAttribute("aria-pressed")).toBe("true");
});

it("shows the source when the selected node is offline and disables refresh without a target", async () => {
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  vi.spyOn(store,"loadGatewayQuotas").mockResolvedValue({machine:snapshot.machine,at,sources:[]});
  store.useWorkbench.setState({nodes:{n:{...node,status:"offline"},b:{...node,config:{...node.config,nodeId:"b",label:"备用机"}}}});
  await act(async()=>root.render(h(App)));
  expect(find('[data-testid="floating-quota-rings"]').textContent).toContain("备用机（当前机器离线）");
  await act(async()=>{store.useWorkbench.setState({nodes:{}});});
  expect((find('[aria-label="刷新实时额度"]') as HTMLButtonElement).disabled).toBe(true);
  const files = find('[data-testid="top-right-mode-files"]') as HTMLButtonElement;
  expect(files.disabled).toBe(true);
  expect(files.title).toContain("打开对话后可用");
  await click(find('[data-testid="top-right-mode-browser"]'));
  expect(find("#work-panel").textContent).toContain("内置多 Space 隔离浏览器");
});

it("stops a cancelled POST before sending IPC after reading its body", async () => {
  const controller = new AbortController();
  const httpRequest = vi.fn(), httpAbort = vi.fn();
  window.synDesktop = {httpRequest,httpAbort} as unknown as typeof window.synDesktop;
  const pending = store.desktopFetch("http://localhost/api/threads", {method:"POST",body:"draft",signal:controller.signal});
  controller.abort();
  await expect(pending).rejects.toMatchObject({name:"AbortError"});
  expect(httpRequest).not.toHaveBeenCalled();
  expect(httpAbort).not.toHaveBeenCalled();
});

it("searches across online nodes via the global shortcut and opens the keyboard selection",async()=>{
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  const select=vi.spyOn(store,"selectThread").mockResolvedValue();
  let notificationClick: ((target:{nodeId:string;threadId:string})=>void) | undefined;
  window.synDesktop={onNotificationClick:(cb:NonNullable<typeof notificationClick>)=>{
    notificationClick=cb;return ()=>{notificationClick=undefined;};
  }} as unknown as typeof window.synDesktop;
  const other={...node,config:{...node.config,nodeId:"b"},snapshot:{...snapshot,threads:[{...snapshot.threads[0],title:"远端报告"}]}};
  store.useWorkbench.setState({nodes:{n:node,b:other}});
  await act(async()=>root.render(h(App)));
  await key("k",window,true);
  const field='[aria-label="搜索对话、项目或页面"]';
  await fill("远端",field);await key("Enter",find(field));
  expect(select).toHaveBeenCalledWith("b","t0");
  await key("k",window,true);await fill("项目甲",field);
  expect(option("项目甲")).toBeTruthy();await key("Escape",find(field));
  expect(find(field)).toBeNull();
  await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true})));
  await fill("项目甲",field);
  await key("ArrowDown",find(field));await key("ArrowUp",find(field));await key("Enter",find(field));
  expect(store.useWorkbench.getState().draftChat).toMatchObject({nodeId:"n",projectId:"p"});
  await act(async()=>notificationClick?.({nodeId:"b",threadId:"t0"}));
  expect(select).toHaveBeenLastCalledWith("b","t0");
});
it("opens the original online conversation and scoped file from search, without reusing it in a sibling",async()=>{
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  const select=vi.spyOn(store,"selectThread").mockImplementation(async(nodeId,threadId)=>{
    store.useWorkbench.setState({selected:{nodeId,threadId}});
  });
  const preview=vi.spyOn(store,"loadFilePreview").mockResolvedValue({
    relPath:"源文件/ExAmple.ts",mimeType:"text/plain",kind:"text",contentText:"first\nsecond",sizeBytes:12,truncated:false,
  });
  const other={...node,config:{...node.config,nodeId:"b",label:"另一台"},snapshot:{
    ...snapshot, touchedFilesByThread:{t1:[{...snapshot.touchedFilesByThread.t0[0],threadId:"t1",relPath:"源文件/ExAmple.ts"}]},
  }};
  const offline={...other,config:{...other.config,nodeId:"c",label:"离线机"},status:"offline" as const};
  store.useWorkbench.setState({nodes:{n:node,b:other,c:offline}});
  await act(async()=>root.render(h(App)));
  await key("k",window,true);
  const field='[aria-label="搜索对话、项目或页面"]';
  expect(document.activeElement).toBe(find(field));
  await fill("ExAmp",field);
  expect(option("源文件/ExAmple.ts")).toBeTruthy();
  await fill("example.ts:2",field);
  expect(option("example.ts")?.textContent).toContain("本机");
  const remote=option("源文件/ExAmple.ts");
  expect(remote?.textContent).toContain("另一台");
  expect(remote.textContent).toContain("参考");
  expect(option("离线机")).toBeUndefined();
  await fill("源文件\\ExAmple.ts#L2",field);
  await key("Enter",find(field));
  expect(select.mock.calls).toEqual([["b","t1"]]);
  expect(preview).toHaveBeenCalledWith("b","p","源文件/ExAmple.ts",expect.anything(),"t1");
  expect(document.body.textContent).toContain("second");
  preview.mockClear();
  await act(async()=>store.useWorkbench.setState({selected:{nodeId:"b",threadId:"t0"}}));
  expect(preview).not.toHaveBeenCalledWith("b","p","源文件/ExAmple.ts",expect.anything(),"t1");
});
it("projects settings and runtime, honors notification flags and deduplicates deliveries",()=>{
  const notifyUser=vi.fn().mockResolvedValue(undefined);
  window.synDesktop={notifyUser} as unknown as typeof window.synDesktop;
  vi.spyOn(document,"hasFocus").mockReturnValue(false);
  const event=(cursor:number,kind:string)=>store.applyWorkbenchEvent("n",{type:"notification-delivery",delivery:{
    cursor,eventType:kind,createdAt:1,title:"提醒",body:"消息",source:"desktop",level:"info",payload:{threadId:"t0",projectId:"p",kind}}});
  store.applyWorkbenchEvent("n",{type:"settings-updated",settings:{...snapshot.settings,notifications:{desktop:true,onComplete:true,onError:false,onApproval:true}}});
  event(1,"turn_completed");event(1,"turn_completed");event(2,"turn_error");
  expect(notifyUser.mock.calls).toEqual([["提醒","消息",{nodeId:"n",threadId:"t0"}]]);
  localStorage.setItem("syn-muted","true");event(3,"approval_required");expect(notifyUser).toHaveBeenCalledTimes(1);
  store.applyWorkbenchEvent("n",{type:"thread-runtime-updated",threadId:"t0",runtime:{mode:{currentModeId:"plan"}}});
  expect(store.useWorkbench.getState().nodes.n.snapshot?.threadRuntimeByThread?.t0.mode?.currentModeId).toBe("plan");
  store.startNewChat();expect(store.useWorkbench.getState().draftChat).toMatchObject({entryId:"agent",modelId:"model",permissionMode:null});
  store.saveLastModelChoice("first","");store.startNewChat({fresh:true});
  expect(store.useWorkbench.getState().draftChat).toMatchObject({entryId:"agent",modelId:"model"});
});


it("creates a draft thread with its permission and keeps references for a failed first send", async () => {
  store.startNewChat();
  function Draft() {
    const draft = store.useWorkbench(s => s.draftChat);
    return draft ? h(DraftChatView,{draft}) : null;
  }
  const create = vi.spyOn(store,"createThread").mockResolvedValue(snapshot.threads[0]);
  const send = vi.spyOn(store,"sendMessageToNode").mockRejectedValue(new Error("执行机离线"));
  vi.spyOn(store,"selectThread").mockResolvedValue();
  await act(async()=>root.render(h(Draft)));
  await fill("/new");await key("Enter");
  expect(store.useWorkbench.getState().draftChat?.text).toBe("");
  await click(find('[aria-label="对话权限模式"]'));await click(option("自动"));
  await fill("@参考");await key("Tab");
  await fill("继续");await key("Enter");
  expect(create).toHaveBeenCalledWith("n",expect.objectContaining({permissionMode:"auto",modelId:"model"}),{select:false});
  expect(send).toHaveBeenCalledWith("n","t0","继续","agent","model",undefined,["t1"],undefined,undefined,undefined);
  expect(store.useWorkbench.getState().referencedIdsByKey["n:t0"]).toEqual(["t1"]);
});

it("suppresses foreground and disabled desktop deliveries and displays one legacy bot approval", () => {
  const notifyUser = vi.fn().mockResolvedValue(undefined);
  window.synDesktop = {notifyUser} as unknown as typeof window.synDesktop;
  const focus = vi.spyOn(document,"hasFocus").mockReturnValue(true);
  const light = vi.spyOn(toast,"info");
  const notify = (cursor:number) => store.applyWorkbenchEvent("n",{type:"notification-delivery",delivery:{
    cursor,createdAt:1,source:"desktop",level:"info",eventType:"turn_completed",title:"提醒",body:"消息",
    payload:{threadId:"t0",projectId:"p",kind:"turn_completed"}
  }});
  store.applyWorkbenchEvent("n",{type:"settings-updated",settings:{notifications:{desktop:true,onComplete:true}}});
  notify(10);expect(light).not.toHaveBeenCalled();
  store.useWorkbench.setState({selected:{nodeId:"n",threadId:"t1"}});
  notify(11);expect(light).toHaveBeenCalledOnce();
  focus.mockReturnValue(false);
  store.applyWorkbenchEvent("n",{type:"settings-updated",settings:{notifications:{desktop:false}}});
  notify(12);expect(notifyUser).not.toHaveBeenCalled();
  store.applyWorkbenchEvent("n",{type:"settings-updated",settings:{notifications:{desktop:true,onApproval:true}}});
  store.applyWorkbenchEvent("n",{type:"notification-created",notification:{notificationId:"bot",title:"审批",message:"请确认",level:"warn",threadId:"t0",resolved:false,dedupKey:"bot-approval:t0",...times}});
  store.applyWorkbenchEvent("n",{type:"notification-delivery",delivery:{cursor:13,createdAt:1,eventType:"notification.created",source:"kernel",level:"warn",threadId:"t0",title:"审批",body:"请确认"}});
  expect(notifyUser).toHaveBeenCalledOnce();
});

it("reports the actual approval decision maker, including old manual decisions", async () => {
  const approval = {approvalId:"approval", threadId:"t0", title:"操作", kind:"tool", rawInput:{}, createdAt:at,
    options:[{optionId:"allow", name:"允许", kind:"allow_once"}]};
  const base = {type:"approval" as const, threadId:"t0", optionId:"allow", createdAt:at};
  store.useWorkbench.setState({items:[
    {...base, itemId:"a", approval, decidedBy:"mode", decidedPermissionMode:"auto"},
    {...base, itemId:"b", approval:{...approval, approvalId:"b"}, decidedBy:"mode", decidedPermissionMode:"bypass"},
    {...base, itemId:"c", approval:{...approval, approvalId:"c"}, decidedBy:"system", cancelled:true},
    {...base, itemId:"d", approval:{...approval, approvalId:"d"}},
  ]});
  await renderChat();
  const process = find("details[data-chat-process]") as HTMLDetailsElement;
  expect(process.open).toBe(false);
  expect(process.querySelector("summary")!.textContent).toContain("自动批准 · 2 次");
  await click(process.querySelector("summary")!);
  expect(process.open).toBe(true);
  for (const [id,text] of [["approval","自动批准 · 操作（自动）"],["b","自动批准 · 操作（完全访问）"],["c","已由系统取消"],["d","你已允许"]]) {
    expect(find(`[data-approval-id="${id}"]`).textContent).toContain(text);
  }
});

it("explains when a running Claude permission change takes effect", async () => {
  vi.spyOn(store,"updateThreadPermissionMode").mockResolvedValue();
  const info = vi.spyOn(toast,"info");
  await act(async()=>root.render(h(ChatView,{node,thread:{...snapshot.threads[0],entryId:"claude"},drawer:false,toggleDrawer:vi.fn()})));
  await click(find('[aria-label="对话权限模式"]')); await click(option("自动"));
  expect(info).toHaveBeenCalledWith("本轮按原模式，下一轮生效");
});

it("renames a project without overwriting a concurrent permission change", async () => {
  const save = vi.spyOn(store,"updateProject").mockResolvedValue();
  const project = {...snapshot.projects[0],defaultPermissionMode:"ask" as const};
  const close = vi.fn();
  await act(async()=>root.render(h(ProjectSettingsModal,{nodeId:"n",project,close})));
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === "保存项目设置")!;
  expect(button.disabled).toBe(true);
  await fill("改名","label input");
  await act(async()=>root.render(h(ProjectSettingsModal,{nodeId:"n",project:{...project,defaultPermissionMode:"auto"},close})));
  await click(button);
  expect(save).toHaveBeenCalledWith("n","p",{name:"改名"});
});

it("retains a request ID after a lost steer response and allocates another after success", async () => {
  vi.spyOn(RemoteSocketCoordinator.prototype,"start").mockImplementation(()=>{});
  const config = {...node.config, nodeId:"submission-test", isLocal:false};
  window.synDesktop = {getBootstrap:async()=>({nodes:[config]}), deleteNode:vi.fn()} as unknown as typeof window.synDesktop;
  await store.bootstrap();
  try {
    store.useWorkbench.setState({selected:{nodeId:config.nodeId,threadId:"t0"}});
    const steer = vi.spyOn(RemoteKernelClient.prototype,"steerMessage").mockRejectedValue(new Error("响应丢失"));
    const send = vi.spyOn(RemoteKernelClient.prototype,"sendMessage").mockResolvedValue({thread:snapshot.threads[0],runId:"r",deduplicated:true});
    await expect(store.steerMessage("t0","继续","agent")).rejects.toThrow("响应丢失");
    await store.sendMessage("t0","继续","agent");
    await store.sendMessage("t0","继续","agent");
    const requestId = steer.mock.calls[0][1].requestId;
    expect(requestId).toBeTruthy();
    expect(send.mock.calls[0][1].requestId).toBe(requestId);
    expect(send.mock.calls[1][1].requestId).not.toBe(requestId);
  } finally {
    await store.removeNode(config.nodeId);
  }
});

it("preserves later edits during an unconfirmed compact and gives a handoff suggestion", async () => {
  let finish!: (result: CompactResult) => void;
  const pending = new Promise<CompactResult>(resolve => { finish = resolve; });
  vi.spyOn(store,"compactThread").mockReturnValue(pending);
  const info = vi.spyOn(toast,"info");
  await renderChat();
  await fill("/compact"); await key("Enter");
  await fill("接着做");
  await act(async()=>finish({ok:false,supported:true,suggestion:"handoff"}));
  expect(info).toHaveBeenCalledWith("未能确认已压缩，可用 /handoff 换新对话继续");
  expect(store.useWorkbench.getState().draftsByThread["n:t0"]).toBe("接着做");
  expect(proxyTimeoutMs("POST","/api/threads/t0/retry-load")).toBe(200_000);
  expect(proxyTimeoutMs("POST","/api/entries/codex/probe")).toBe(200_000);
  expect(proxyTimeoutMs("POST","/api/threads/t0/compact")).toBeGreaterThan(300_000);
  expect(proxyTimeoutMs("POST","/api/threads/t0/messages")).toBe(120_000);
});

it("limits Syn commands to the start and preserves text following a command or Chinese mention", async () => {
  await renderChat();
  const text = () => (find("textarea") as HTMLTextAreaElement).value;
  await fill("/com，后文","textarea",4);
  await key("Tab");
  expect(text()).toBe("/compact，后文");
  await fill("正文 /");
  expect(option("/new")).toBeUndefined();
  expect(option("/compact")).toBeUndefined();
  expect(option("/review").textContent).not.toContain("//");
  await fill("正文 /rev，后文","textarea","正文 /rev".length);
  await key("Tab");
  expect(text()).toBe("正文 /review ，后文");
  await fill("请看@参考接下来的文字","textarea","请看@参考".length);
  await key("Enter");
  expect(text()).toBe("请看接下来的文字");
  expect(find('[title="移除对话引用"]').textContent).toContain("参考");
});

it("disables desktop notifications by default including partial settings and legacy approvals", () => {
  const notifyUser = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(document,"hasFocus").mockReturnValue(false);
  window.synDesktop = {notifyUser} as unknown as typeof window.synDesktop;
  for (const [i,notifications] of [undefined,{desktop:true},{onApproval:true}].entries()) {
    store.applyWorkbenchEvent("n",{type:"settings-updated",settings:{notifications}});
    store.applyWorkbenchEvent("n",{type:"notification-delivery",delivery:{cursor:100+i,createdAt:1,eventType:"approval_required",
      source:"desktop",level:"warning",title:"确认",body:"消息",payload:{threadId:"t0",kind:"approval_required"}}});
    store.applyWorkbenchEvent("n",{type:"notification-created",notification:{notificationId:"bot",title:"确认",message:"消息",
      level:"warn",threadId:"t0",resolved:false,dedupKey:"bot-approval:t0",...times}});
  }
  expect(notifyUser).not.toHaveBeenCalled();
});

it("respects local shortcuts and composition, and restores focus when the palette closes", async () => {
  vi.spyOn(store,"bootstrap").mockResolvedValue();
  await act(async()=>root.render(h(App)));
  const trigger = find('[aria-label="新建对话"]');
  const dialog = () => find('[role="dialog"][aria-label="搜索与跳转"]');
  async function shortcut(init:KeyboardEventInit, target:HTMLElement, prevented=false) {
    const event = new KeyboardEvent("keydown",{key:"k",ctrlKey:true,bubbles:true,cancelable:true,...init});
    if (prevented) event.preventDefault();
    await act(async()=>target.dispatchEvent(event));
  }
  trigger.focus();
  await shortcut({},trigger,true);
  expect(dialog()).toBeNull();
  for (const init of [{altKey:true},{shiftKey:true},{isComposing:true}]) {
    await shortcut(init,trigger); expect(dialog()).toBeNull();
  }
  const editor=document.body.appendChild(document.createElement("div"));
  const input=editor.appendChild(document.createElement("input"));
  input.focus();
  for (const name of ["xterm","monaco-editor","cm-editor"]) {
    editor.className=name;
    await shortcut({},input); expect(dialog()).toBeNull();
  }
  trigger.focus();
  await shortcut({},trigger);
  expect(dialog()).toBeTruthy();
  const field=find('[aria-label="搜索对话、项目或页面"]');
  await act(async()=>field.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true})));
  expect(dialog()).toBeTruthy();
  await key("Escape",field);
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
