// @vitest-environment happy-dom
import {act,createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {ChatView,DraftChatView,clearDraftAttachments} from "../src/renderer/features/chat/ChatView";
import {Sidebar} from "../src/renderer/widgets/AppShell/Sidebar";
import * as wb from "../src/renderer/store/workbenchStore";
import {KernelSnapshot} from "../src/shared/protocol";
import {RemoteKernelClient} from "../src/shared/remoteClient";
import {ensureTestStorage} from "./testStorage";

vi.mock("../src/shared/remoteClient",async load=>({...await load<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator:class {start() {} dispose() {}}}));
const config = {nodeId:"node",label:"fixture",baseUrl:"http://fixture.test",token:"",isLocal:false};
const stamp = new Date().toISOString();
const snapshot = KernelSnapshot.parse({epoch:"epoch",seq:1,machine:{machineId:"node",hostname:"fixture",displayName:"fixture",osKind:"linux"},
  projects:[{projectId:"p",machineId:"node",name:"项目",cwd:"/fixture",createdAt:stamp,updatedAt:stamp}],
  entries:[{id:"agent",label:"agent",installed:true,command:"fixture",models:[{modelId:"mock",name:"Mock"}],capabilities:{mcp:false,loadSession:true,cancel:true}}],
  threads:[{threadId:"thread",projectId:"p",entryId:"agent",title:"测试对话",status:"idle",archived:false,createdAt:stamp,updatedAt:stamp,lastActivityAt:stamp}],
  pendingApprovals:[],touchedFilesByThread:{}});
const thread = snapshot.threads[0];
const node:wb.NodeView = {config,status:"online",snapshot};
let root:ReturnType<typeof createRoot>;
function Conversation() {
  const draft = wb.useWorkbench(s=>s.draftChat);
  return draft ? h(DraftChatView,{draft}) : h(ChatView,{node,thread,drawer:false,toggleDrawer:()=>{}});
}
beforeEach(async()=>{
  ensureTestStorage();
  clearDraftAttachments();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("fetch",async()=>Response.json({}));
  vi.spyOn(URL,"createObjectURL").mockReturnValue("blob:fixture");
  vi.spyOn(URL,"revokeObjectURL").mockImplementation(()=>{});
  window.synDesktop={getBootstrap:async()=>({nodes:[config]})} as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({nodes:{node},selected:{nodeId:"node",threadId:thread.threadId},draftChat:undefined,savedDraftChat:undefined});
  vi.spyOn(wb,"createThread").mockResolvedValue(thread);
  root=createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(()=>{
  act(()=>root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function pickImages() {
  const input=document.querySelector<HTMLInputElement>('input[type=file][data-testid="composer-file-input"]')!;
  Object.defineProperty(input,"files",{configurable:true,value:["first.png","second.png"].map(name=>new File(["fixture"],name,{type:"image/png"}))});
  await act(async()=>input.dispatchEvent(new Event("change",{bubbles:true})));
}
const submit=()=>act(async()=>document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click());
async function eventually(check:()=>void) {
  await act(async()=>{await vi.waitFor(check);});
}
const uploadResult=(name:string)=>({relPath:".syn/attachments/"+name,mimeType:"image/png",sizeBytes:7});

it.each([[undefined,undefined],[undefined,"0.2.3"],["0.2.3",undefined]] as const)(
  "D5a reuses each uploaded File and the requestId after a lost send receipt (%s → %s)",async(before,after)=>{
  const setVersion=(version:string|undefined)=>wb.useWorkbench.setState({nodes:{node:{...node,health:version ? {
    version,ok:true,epoch:snapshot.epoch,seq:snapshot.seq,machine:snapshot.machine,uptimeMs:1,protocolVersion:1,
  } : undefined}}});
  setVersion(before);
  const upload=vi.spyOn(wb,"uploadAttachment").mockImplementation(async(_n,_p,file)=>uploadResult(crypto.randomUUID()+file.fileName));
  const send=vi.spyOn(RemoteKernelClient.prototype,"sendMessage")
    .mockRejectedValueOnce(Error("receipt lost")).mockResolvedValue({thread,runId:"same",deduplicated:true});
  await act(async()=>root.render(h(Conversation)));
  await pickImages();
  await submit();
  await eventually(()=>expect(send).toHaveBeenCalledTimes(1));
  const first = send.mock.calls[0][1];
  expect(first.attachments).toHaveLength(2);
  expect(first.text).toBe(before ? first.attachments!.map(file=>"@"+file.relPath).join("\n") : "");
  await act(async()=>{setVersion(after);});
  await submit();
  await eventually(()=>expect(send).toHaveBeenCalledTimes(2));
  expect(upload.mock.calls.map(call=>call[2].fileName)).toEqual(["first.png","second.png"]);
  expect(send.mock.calls[0][1].requestId).toBeTruthy();
  expect(send.mock.calls[1][1]).toEqual(send.mock.calls[0][1]);
});
it("D5a preserves the first image requestId across the draft-to-thread transition",async()=>{
  wb.startNewChat({fresh:true});
  const upload=vi.spyOn(wb,"uploadAttachment").mockImplementation(async(_n,_p,file)=>uploadResult(file.fileName));
  vi.spyOn(wb,"selectThread").mockResolvedValue();
  const send=vi.spyOn(RemoteKernelClient.prototype,"sendMessage")
    .mockRejectedValueOnce(Error("receipt lost")).mockResolvedValue({thread,runId:"same",deduplicated:true});
  await act(async()=>root.render(h(Conversation)));
  await pickImages(); await submit();
  await eventually(()=>expect(wb.useWorkbench.getState().draftChat).toBeUndefined());
  await submit();
  await eventually(()=>expect(send).toHaveBeenCalledTimes(2));
  expect(upload).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1]).toEqual(send.mock.calls[0][1]);
});
it("D5b carries both thumbnails into the created thread when the second upload fails",async()=>{
  wb.startNewChat({fresh:true});
  const upload=vi.spyOn(wb,"uploadAttachment").mockResolvedValueOnce(uploadResult("first.png"))
    .mockRejectedValueOnce(Error("second upload failed")).mockResolvedValue(uploadResult("second.png"));
  vi.spyOn(wb,"selectThread").mockResolvedValue();
  const send=vi.spyOn(RemoteKernelClient.prototype,"sendMessage").mockResolvedValue({thread,runId:"sent",deduplicated:false});
  await act(async()=>root.render(h(Conversation)));
  await pickImages();
  await submit();
  await eventually(()=>expect(wb.useWorkbench.getState().draftChat).toBeUndefined());
  expect([...document.querySelectorAll("img")].map(image=>image.alt)).toEqual(expect.arrayContaining(["first.png","second.png"]));
  await submit();
  await eventually(()=>expect(send).toHaveBeenCalledTimes(1));
  expect(upload.mock.calls.map(call=>call[2].fileName)).toEqual(["first.png","second.png","second.png"]);
});
it.each([true,false])("D5c preserves the newer draft while a prior upload settles (success=%s)",async success=>{
  wb.startNewChat({fresh:true});
  let release!:()=>void;
  const pause=new Promise<void>(resolve=>{release=resolve;});
  const upload=vi.spyOn(wb,"uploadAttachment").mockImplementation(async(_n,_p,file)=>{
    await pause;
    if (!success) throw Error("upload failed");
    return uploadResult(file.fileName);
  });
  vi.spyOn(wb,"sendMessageToNode").mockResolvedValue();
  vi.spyOn(wb,"createThread").mockResolvedValue({...thread,threadId:"other-thread"});
  const select=vi.spyOn(wb,"selectThread").mockResolvedValue();
  await act(async()=>root.render(h(Conversation)));
  await pickImages(); await submit();
  await eventually(()=>expect(upload).toHaveBeenCalled());
  await act(async()=>{wb.startNewChat({fresh:true});wb.updateDraftChat({text:"newer draft"});});
  const id=wb.useWorkbench.getState().draftChat?.draftId;
  await act(async()=>{release();});
  if (success) await eventually(()=>expect(wb.sendMessageToNode).toHaveBeenCalled());
  expect(select).not.toHaveBeenCalled();
  expect(wb.useWorkbench.getState().draftChat).toMatchObject({draftId:id,text:"newer draft"});
});
it("D5d E2 excludes the archived default and keeps active rows and settings in its sidebar group",async()=>{
  const archived={...snapshot,projects:[{...snapshot.projects[0],archived:true}],
    threads:[{...thread,status:"running" as const},{...thread,threadId:"approval",status:"waiting_approval" as const}]};
  wb.startNewChat({fresh:true});
  wb.useWorkbench.setState({nodes:{node:{...node,snapshot:archived}}});
  expect(wb.startNewChat()).toBe(false);
  expect(wb.startNewChat({fresh:true})).toBe(false);
  await act(async()=>root.render(h(Sidebar,{view:"chat",setView:vi.fn(),openDialog:vi.fn(),onNewChat:vi.fn()})));
  // 2026-12-16 Wave 2B B2 侧栏项目标题右贴设备短名并把悬停操作按钮收入右侧绝对定位容器，定位项目分组改用稳定语义属性 data-workspace-project-key
  const group=document.querySelector('[title="项目设置"]')!.closest('[data-workspace-project-key]')!;
  expect(group.querySelector('[title="新建对话"]')).toBeNull();
  expect([...group.querySelectorAll("[data-thread-id]")].map(el=>el.getAttribute("data-thread-id")).sort()).toEqual(["approval","thread"]);
});
