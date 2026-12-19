// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi, onTestFinished } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KernelSnapshot } from "../src/shared/protocol";
import { WorkflowStore } from "../src/kernel/memory/workflows";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import WorkflowsView from "../src/renderer/features/capabilities/WorkflowsView";
import { ChatView, DraftChatView } from "../src/renderer/features/chat/ChatView";
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { refreshWorkflows } from "../src/renderer/store/useWorkflows";
import { ensureTestStorage } from "./testStorage";

test("manage a workflow, carry it into a draft and multi-select for either composer", async () => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockReturnValue(new DOMRect(40,500,180,28));
  const dir = mkdtempSync(join(tmpdir(),"syn-workflows-ui-"));
  const store = new WorkflowStore(new MarkdownStore(dir,join(dir,"kb")));
  const backup = wb.useWorkbench.getState();
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  onTestFinished(() => {
    act(() => root.unmount());
    wb.useWorkbench.setState(backup,true);
    clearResourceStore();
    el.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(dir,{recursive:true});
  });
  const at = new Date().toISOString();
  const snapshot = KernelSnapshot.parse({
    machine:{machineId:"m",displayName:"本机",hostname:"local",osKind:"linux"},epoch:"e",seq:1,
    projects:[{projectId:"p",machineId:"m",name:"验收",cwd:dir,createdAt:at,updatedAt:at}],
    entries:[{id:"mock",label:"测试",command:"mock",installed:true,models:[],capabilities:{mcp:false,loadSession:true,cancel:true,nativeCompact:false}}],
    threads:[{threadId:"t",projectId:"p",entryId:"mock",title:"已有对话",status:"idle",archived:false,createdAt:at,updatedAt:at,lastActivityAt:at}],
    pendingApprovals:[],touchedFilesByThread:{},
  });
  const node: wb.NodeView = {config:{nodeId:"n",label:"本机",baseUrl:"http://localhost",token:"fixture",isLocal:true},snapshot,status:"online"};
  wb.useWorkbench.setState({nodes:{n:node},selected:{nodeId:"n",threadId:"t"}});
  vi.spyOn(wb,"getWorkflows").mockImplementation(async () => store.listWorkflows());
  vi.spyOn(wb,"createWorkflow").mockImplementation(async (_,input) => store.createWorkflow(input));
  vi.spyOn(wb,"updateWorkflow").mockImplementation(async (_,id,input) => store.updateWorkflow(id,input));
  vi.spyOn(wb,"deleteWorkflow").mockImplementation(async (_,id) => store.deleteWorkflow(id));
  vi.spyOn(wb,"createThread").mockResolvedValue(snapshot.threads[0]);
  vi.spyOn(wb,"selectThread").mockResolvedValue();
  const first = vi.spyOn(wb,"sendMessageToNode").mockResolvedValue();
  const [{id:other}] = store.createWorkflow({title:"复核",body:"检查结果"}).items;
  // R1-B02 变更：旧预期在 WorkflowsView 页面内新建/编辑/删除工作流 →
  // 新预期工作流页改为统一只读汇聚（无新建/编辑/删除按钮），可搜索/预览并带入新对话，底部输入框仍支持多选工作流。
  const wf = store.createWorkflow({title:"编码迭代",body:"实现步骤"}).items.find(i=>i.title==="编码迭代")!;
  const click = async (element: Element) => act(async () => (element as HTMLElement).click());
  const button = (text: string) => Array.from(document.querySelectorAll("button")).find(b=>b.textContent===text)!;
  const fill = async (selector: string, value: string) => act(async () => {
    const input = (el.querySelector(selector) ?? document.querySelector(selector))!;
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,"value")!.set!.call(input,value);
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await act(async () => root.render(h(WorkflowsView,{onNewChat:wb.startNewChat})));
  expect(button("新建工作流")).toBeUndefined();
  expect(button("编辑")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
  await fill('input[aria-label="搜索工作流"]',"编码");
  await click(button("带入新对话"));
  expect(wb.useWorkbench.getState().draftChat?.workflowIds).toEqual([wf.id]);
  const recreated = wf;
  refreshWorkflows();
  wb.useWorkbench.setState({ draftChat: { nodeId: "n", projectId: "p", entryId: "mock", modelId: "mock", text: "", workflowIds: [recreated.id] } });
  function Draft() {return h(DraftChatView,{draft:wb.useWorkbench(s=>s.draftChat)!});}
  await act(async () => root.render(h(Draft)));
  const toggle = () => click(el.querySelector('[role="combobox"][aria-label="工作流"]')!);
  const option = (title: string) => [...document.querySelectorAll('[role="option"]')].find(o=>o.textContent?.startsWith(title))!;
  await toggle();
  expect(option(recreated.title).getAttribute("aria-selected")).toBe("true");
  await click(option("复核"));
  await toggle();
  await fill("textarea","开始");
  // Switch out the draft when sending creates the thread, as App does.
  function Conversation() {
    const draft = wb.useWorkbench(s=>s.draftChat);
    return draft ? h(DraftChatView,{draft}) : h(ChatView,{node,thread:snapshot.threads[0],drawer:false,toggleDrawer:vi.fn()});
  }
  await act(async () => root.render(h(Conversation)));
  await click(el.querySelector('[aria-label="发送"]')!);
  expect(first).toHaveBeenCalledWith("n","t","开始","mock",undefined,[recreated.id,other],undefined,undefined,undefined,undefined);
  expect(el.querySelector('[aria-label^="移除工作流"]')).toBeNull();
  await toggle();
  // A new turn starts with 「本轮带入工作流」 off: options stay locked until it is switched on.
  expect(option("复核").getAttribute("aria-disabled")).toBe("true");
  await click(document.querySelector('[role="switch"][aria-label="开启本轮带入工作流"]')!);
  await click(option("复核"));
  await click(option(recreated.title));
  await toggle();
  await fill("textarea","下一轮");
  await click(el.querySelector('[aria-label="发送"]')!);
  expect(first).toHaveBeenLastCalledWith("n","t","下一轮","mock",undefined,[other,recreated.id]);
  expect(el.querySelector('[aria-label^="移除工作流"]')).toBeNull();
  await act(async () => root.render(h(WorkflowsView,{onNewChat:wb.startNewChat})));
  expect(button("删除")).toBeUndefined();
  expect(store.listWorkflows().items).toHaveLength(2);
});

test("renderer keeps native dropdowns and raw HTML writes out of the workbench", () => {
  for (const file of readdirSync("src/renderer",{recursive:true}).map(String).filter(f=>/\.[tj]sx?$/.test(f))) {
    expect(readFileSync(join("src/renderer",file),"utf8"),file).not.toMatch(/<(?:select|datalist)\b|\binnerHTML\b/);
  }
});
