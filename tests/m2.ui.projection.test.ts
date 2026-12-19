import { probeFixture } from "./helpers/nodeProbe";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { toast } from "sonner";
vi.mock("sonner", () => ({ toast: {info:vi.fn(),warning:vi.fn(),error:vi.fn()} }));
import * as P from "../src/shared/protocol";
import type { RemoteSocketHandlers } from "../src/shared/remoteClient";
import { addNode, selectThread, loadBotThreadDetail, setThreadDraft, useWorkbench, subscribeTerminalOutput,
  subscribeToolLogs } from "../src/renderer/store/workbenchStore";
import { liveTail } from "../src/renderer/store/liveTail";

const mock = vi.hoisted(() => ({ handlers:new Map<string,RemoteSocketHandlers>(), detail:vi.fn<(tid:string)=>Promise<P.ThreadDetail>>() }));
vi.mock("../src/shared/remoteClient",async original => ({
  ...await original<typeof import("../src/shared/remoteClient")>(),
  RemoteKernelClient:class {
    constructor(readonly url:string) {}
    health = async () => ({ok:true});
    snapshot = async () => snapshot;
    probeConnectionWithSnapshot = probeFixture;
    getThreadDetail = mock.detail;
  },
  RemoteSocketCoordinator:class {
    constructor(remote:{url:string},h:RemoteSocketHandlers) { mock.handlers.set(new URL(remote.url).hostname,h); }
    start() {}
  },
}));
const at = "2026-01-01T00:00:00Z";
const times = {createdAt:at,updatedAt:at,lastActivityAt:at};
const thread = (threadId:string,projectId:string) => P.ThreadRecord.parse({threadId,projectId,entryId:"e",title:threadId,
  originKind:projectId === "internal" ? "bot":"user",status:"idle",archived:false,...times});
const snapshot = P.KernelSnapshot.parse({
  epoch:"epoch",seq:2,machine:{machineId:"m",displayName:"M",hostname:"m",osKind:"linux"},entries:[],
  projects:["internal","project"].map(projectId => ({projectId,isSystem:projectId === "internal",machineId:"m",name:projectId,cwd:"/",...times})),
  threads:[thread("bot","internal"),thread("main","project"),thread("another","project")],pendingApprovals:[],touchedFilesByThread:{},
});
const event = (e:P.WsEventPayload,seq:number,node="a") => mock.handlers.get(node)!.onEvent(e,{epoch:"epoch",seq});
const state = useWorkbench.getState;
beforeAll(async () => {
  vi.stubGlobal("window",{});
  for (const nodeId of ["a","b"]) await addNode({nodeId,label:nodeId,baseUrl:"http://"+nodeId,token:"test",isLocal:false});
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  useWorkbench.setState({selected:undefined,items:[],botItemsByThread:{},draftsByThread:{}});
  mock.detail.mockImplementation(async tid => ({epoch:"epoch",seq:2,thread:thread(tid,"project"),pendingApprovals:[],touchedFiles:[],
    items:[{itemId:"msg",threadId:tid,type:"assistant",text:tid,createdAt:at}]}));
  mock.handlers.get("a")!.onSnapshot(snapshot);
});
test("O-12 defaults to a public project and preserves another node's selected thread and detail",async () => {
  expect(state().selected).toEqual({nodeId:"a",threadId:"main"});
  await selectThread("b","another");
  const items = state().items;
  mock.handlers.get("a")!.onSnapshot({...snapshot,threads:[]});
  expect(state().selected).toEqual({nodeId:"b",threadId:"another"});
  expect(state().items).toBe(items);
});
test("the selected node falls back only after its thread disappears",async () => {
  await selectThread("a","another");
  mock.handlers.get("a")!.onSnapshot(snapshot);
  expect(state().selected?.threadId).toBe("another");
  mock.handlers.get("a")!.onSnapshot({...snapshot,threads:snapshot.threads.slice(0,2)});
  expect(state().selected?.threadId).toBe("main");
});
test("unsent drafts survive selection changes and identical thread IDs on different nodes",async () => {
  setThreadDraft("a:main","草稿");
  await selectThread("b","main");setThreadDraft("b:main","别的草稿");await selectThread("a","main");
  expect(state().draftsByThread).toEqual({"a:main":"草稿","b:main":"别的草稿"});
});
test("bot detail merges concurrent deltas once without replacing the main transcript",async () => {
  await selectThread("a","main");
  const items = state().items;
  const reading = loadBotThreadDetail("a","bot");
  const delta = {type:"assistant-delta",threadId:"bot",itemId:"msg",delta:"!"} as const;
  event(delta,3);
  await reading;
  event(delta,3);
  event({type:"thought-delta",threadId:"bot",itemId:"thought",delta:"step"},4);
  event({type:"tool-call-update",item:{threadId:"bot",itemId:"tool",createdAt:at,type:"tool_call",toolCallId:"t",title:"read",status:"completed"}},5);
  expect(state().botItemsByThread["a:bot"]).toMatchObject([{text:"step"},{text:"bot!"},{title:"read"}]);
  const approval = {approvalId:"approve",threadId:"bot",title:"确认",kind:"edit",rawInput:{},options:[],createdAt:at};
  event({type:"transcript-item",item:{type:"approval",threadId:"bot",itemId:"approval",createdAt:at,approval}},6);
  event({type:"approval-resolved",threadId:"bot",approvalId:"approve",optionId:"allow"},7);
  expect(state().botItemsByThread["a:bot"].at(-1)).toMatchObject({type:"approval",optionId:"allow"});
  expect(state().items).toBe(items);
});
test("M2 terminal projection and preview events retain the source node",() => {
  const terminal = P.TerminalDescriptor.parse({terminalId:"t",projectId:"p",cwd:"/",shell:"sh",title:"shell",cols:80,rows:24,status:"running",...times});
  event({type:"terminal-updated",terminal},3);
  expect(state().nodes.a.snapshot?.terminals).toEqual([terminal]);
  event({type:"terminal-deleted",terminalId:"t"},4);
  expect(state().nodes.a.snapshot?.terminals).toEqual([]);
  event({type:"open-file-preview",projectId:"p",relPath:"readme.md"},5,"b");
  expect(state().pendingFilePreview).toMatchObject({nodeId:"b",projectId:"p",relPath:"readme.md"});
  expect(JSON.parse(JSON.stringify(state().pendingFilePreview))).toHaveProperty("threadId", null);
});
test("terminal history and live output meet at the read cursor across nodes and unsubscribe",async () => {
  const output:string[] = [];
  const off = liveTail("a",cb => subscribeTerminalOutput("t",cb),async () => ({epoch:"epoch",seq:4,output:"history"}),
    r => output.push(r.output),line => output.push(line),e => {throw e;});
  const write = (data:string,seq:number,node="a") => event({type:"terminal-output",terminalId:"t",data},seq,node);
  write("already included",4);write("next",5);write("foreign",6,"b");
  await Promise.resolve();write("tail",7);off();write("late",8);
  expect(output).toEqual(["history","next","tail"]);
});
test("tool log subscriptions receive only their tool until closed",() => {
  const log = vi.fn();
  const off = subscribeToolLogs("one",log);
  event({type:"tool-log",toolId:"two",line:"foreign"},3);event({type:"tool-log",toolId:"one",line:"ok"},4);
  off();event({type:"tool-log",toolId:"one",line:"late"},5);
  expect(log.mock.calls).toEqual([["ok",{epoch:"epoch",seq:4},"a"]]);
});

test("warning toasts project notification state and respect focus and desktop mute",() => {
  const notifyUser = vi.fn().mockResolvedValue(undefined);
  const focus = vi.fn().mockReturnValue(false), mute = vi.fn().mockReturnValue("false");
  vi.stubGlobal("window",{synDesktop:{notifyUser}});
  vi.stubGlobal("document",{hasFocus:focus});
  vi.stubGlobal("localStorage",{getItem:mute});
  const notification = P.NotificationRecord.parse({notificationId:"n",title:"待处理",message:"请检查",level:"warn",resolved:false,...times});
  event({type:"settings-updated",settings:{notifications:{desktop:true}}},2);
  const notify = () => event({type:"notification-created",notification},3);
  notify();
  focus.mockReturnValue(true);notify();
  focus.mockReturnValue(false);mute.mockReturnValue("true");notify();
  expect(toast.warning).toHaveBeenCalledTimes(3);
  expect(notifyUser.mock.calls).toEqual([["待处理","请检查"]]);
  event({type:"notification-resolved",notification:{...notification,resolved:true}},4);
  expect(state().nodes.a.snapshot?.notifications).toMatchObject([{notificationId:"n",resolved:true}]);
});
