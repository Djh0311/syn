// @vitest-environment happy-dom
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vitest";
import { toast } from "sonner";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import * as P from "../src/shared/protocol";
import { projectEvent } from "../src/renderer/store/projection";
import * as store from "../src/renderer/store/workbenchStore";
import { MachineModal } from "../src/renderer/widgets/MachineModal";
import { EntryFields } from "../src/renderer/widgets/NodeForm";
import { ensureTestStorage } from "./testStorage";
import { GavelModal } from "../src/renderer/widgets/GavelModal";
import AuditView from "../src/renderer/features/audit/AuditView";

vi.mock("../src/shared/remoteClient", async original => ({
  ...await original<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class { start() {} },
}));

const snapshot = P.KernelSnapshot.parse({epoch:"fixture", seq:1, machine:{machineId:"a",displayName:"A",hostname:"a",osKind:"linux"},
  entries:[], projects:[], threads:[], pendingApprovals:[], touchedFilesByThread:{}});
const config = {nodeId:"a", label:"测试机", baseUrl:"http://fixture.test", token:"fixture", isLocal:false};
const ticket: P.GavelTicket = {id:"ticket", capabilityId:"update_thread", category:"archive_item", caller:"desktop",
  argsDigest:"fixture", summary:"update_thread", argsPreview:'{"archived":true}', createdAt:Date.now(), expiresAt:Date.now()+600000, status:"pending"};
const record: P.AuditRecord = {auditId:crypto.randomUUID(),caller:"desktop",capabilityId:"update_thread",moduleId:"workbench",
  createdAt:new Date().toISOString(),summary:"归档对话",status:"ok",undoable:true};

test("renderer contains no native selection or raw HTML injection", () => {
  const root = "src/renderer";
  for (const file of readdirSync(root,{recursive:true, withFileTypes:true}).filter(f => f.isFile())) {
    const path = join(file.parentPath,file.name);
    expect(readFileSync(path,"utf8"),path).not.toMatch(/<\s*(?:select|datalist)\b|\b(?:innerHTML|dangerouslySetInnerHTML)\b/i);
  }
});

test("ticket events upsert by id, resolve one ticket, and invalidate their respective views", () => {
  const requested = projectEvent(snapshot,{type:"gavel-requested",ticket});
  const replaced = projectEvent(requested,{type:"gavel-requested",ticket:{...ticket,summary:"changed"}});
  expect(replaced.pendingGavels?.map(t=>t.summary)).toEqual(["changed"]);
  const second = {...ticket,id:"two"};
  expect(projectEvent(projectEvent(replaced,{type:"gavel-requested",ticket:second}),{type:"gavel-resolved",ticket}).pendingGavels).toEqual([second]);
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}},auditVersion:0,trashVersion:0});
  store.applyWorkbenchEvent("a",{type:"audit-recorded",record});
  expect(store.useWorkbench.getState()).toMatchObject({auditVersion:1,trashVersion:0});
  store.applyWorkbenchEvent("a",{type:"trash-updated"});
  expect(store.useWorkbench.getState()).toMatchObject({auditVersion:1,trashVersion:1});
});

function mount(component: () => React.ReactElement | null) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  onTestFinished(() => {act(() => root.unmount()); element.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();});
  act(() => root.render(createElement(component)));
  return {element,click: async (label:string) => {
    const button = Array.from(document.body.querySelectorAll("button")).find(b => b.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }};
}

async function connectFixture() {
  window.synDesktop = {getBootstrap:async () => ({nodes:[config]})} as unknown as typeof window.synDesktop;
  await store.bootstrap();
  delete window.synDesktop;
}

test("archive waits for the modal decision, replays the bound request once and skips rejected requests", async () => {
  let current = ticket;
  const calls: {method:string;url:string;body:unknown;id:string|null}[] = [];
  const at = new Date().toISOString();
  const thread = {threadId:"t",projectId:"p",entryId:"e",title:"T",status:"idle",archived:true,createdAt:at,updatedAt:at,lastActivityAt:at};
  vi.stubGlobal("fetch",async (url:URL, init:RequestInit) => {
    const id = new Headers(init.headers).get("X-Gavel-Ticket");
    calls.push({method:init.method!,url:String(url),body:init.body,id});
    if (init.method === "PATCH") return id ? Response.json(thread) : Response.json({code:"GAVEL_REQUIRED",ticket:current},{status:428});
    return Response.json({...current,status:String(url).endsWith("/confirm") ? "confirmed" : "rejected"});
  });
  await connectFixture();
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const {element,click} = mount(GavelModal);
  let request!: Promise<P.ThreadRecord>;
  await act(async () => {request = store.updateThread("a","t",{archived:true}); await vi.waitFor(() => expect(store.useWorkbench.getState().focusedGavel?.ticketId).toBe(ticket.id));});
  expect(document.body.textContent).toContain("将对话归档");
  expect(calls).toHaveLength(1);
  await click("确认执行");
  expect(await request).toMatchObject({archived:true});
  expect(calls[2]).toEqual({...calls[0],id:ticket.id});
  current = {...ticket,id:"reject"};
  await act(async () => {request = store.updateThread("a","t",{archived:true}); await vi.waitFor(() => expect(store.useWorkbench.getState().focusedGavel?.ticketId).toBe("reject"));});
  const rejected = expect(request).rejects.toThrow("已拒绝");
  await click("拒绝");
  await rejected;
  expect(calls.filter(c => c.method==="PATCH")).toHaveLength(3);
});

test("audit undo refreshes the row and disables repeat undo",async () => {
  let undone = false;
  vi.spyOn(store,"listAudit").mockImplementation(async () => [{...record,status:undone?"undone":"ok"}]);
  const undo = vi.spyOn(store,"undoAudit").mockImplementation(async () => {undone=true;return {...record,status:"undone"};});
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const {element,click} = mount(AuditView);
  await act(async () => {});
  await click("一键撤销");
  expect(undo).toHaveBeenCalledWith("a",record.auditId);
  expect(element.textContent).toContain("已撤销");
  expect(element.textContent).not.toContain("一键撤销");
});

test("trash restore refreshes the list and the redlines tab shows kernel rules",async () => {
  let restored = false;
  const item: P.TrashItem = {trashId:crypto.randomUUID(),kind:"bot",resourceId:"b",title:"复核机器人",deletedBy:"desktop",
    deletedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+86400000).toISOString(),payload:{}};
  vi.spyOn(store,"listAudit").mockResolvedValue([]);
  vi.spyOn(store,"listTrash").mockImplementation(async () => restored ? [] : [item]);
  const restore = vi.spyOn(store,"restoreTrashItem").mockImplementation(async () => {restored=true;return item;});
  vi.spyOn(store,"listRedlines").mockResolvedValue([{ruleId:"wsl",reason:"禁止关停或破坏 WSL"}]);
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const {element,click} = mount(AuditView);
  await click("回收站");
  expect(element.textContent).toContain("复核机器人");
  await click("一键恢复");
  expect(restore).toHaveBeenCalledWith("a",item.trashId);
  expect(element.textContent).toContain("回收站是空的");
  await click("待你确认");
  expect(element.textContent).toContain("禁止关停或破坏 WSL");
});

test("caller management reveals only a newly issued value and revokes the selected record",async () => {
  ensureTestStorage();
  const record: P.PublicTokenRecord = {id:"specific",label:"远程工作台",caller:"remote",prefix:"展示前缀",createdAt:new Date().toISOString()};
  const issued = {record,token:"一次性示例值"};
  const list: P.PublicTokenRecord[] = [];
  vi.spyOn(store,"listTokens").mockImplementation(async () => [...list]);
  const issue = vi.spyOn(store,"issueToken").mockImplementation(async () => {list.push(record);return issued;});
  const revoke = vi.spyOn(store,"revokeToken").mockResolvedValue({ok:true, revoked:true});
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const {element,click} = mount(() => createElement(MachineModal,{kind:"machine",close:vi.fn()}));
  await click("访问口令");
  const form = document.body.querySelector<HTMLFormElement>('[aria-label="测试机 · 访问口令"] form')!;
  const input = form.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,record.label);
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await act(async () => form.requestSubmit());
  expect(issue).toHaveBeenCalledWith("a",{caller:"remote",label:record.label});
  expect(document.body.textContent).toContain(issued.token);
  await click("完成");
  expect(document.body.textContent).not.toContain(issued.token);
  expect(document.body.textContent).toContain(record.prefix);
  await click("吊销");
  expect(revoke).not.toHaveBeenCalled();
  await click("吊销口令");
  expect(revoke).toHaveBeenCalledWith("a",record.id);
});

test("official Claude CLI is a valid automation entry when allowed by the kernel", () => {
  const entry = P.AcpEntryDescriptor.parse({id:"claude",label:"Claude",command:"claude",installed:true,automationAllowed:true,
    models:[],capabilities:{mcp:true,loadSession:true,cancel:true,nativeCompact:false}});
  const node: store.NodeView = {config,status:"online",snapshot:{...snapshot,entries:[entry]}};
  const {element} = mount(() => createElement(EntryFields,{node,automationOnly:true}));
  expect(element.querySelector<HTMLInputElement>('[name="entryId"]')?.value).toBe("claude");
  expect(element.querySelector("[data-entry-error]")).toBeNull();
});

async function editName(form: HTMLFormElement, name: string) {
  const input = form.querySelector<HTMLInputElement>('input[name="name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,name);
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
}

test("renaming a tool patches only its name and an unchanged form sends no update", async () => {
  const at = new Date().toISOString();
  const tool = P.ToolRecord.parse({toolId:"tool",name:"旧名称",kind:"oneshot",status:"stopped",
    command:"  run --token [REDACTED]  ",cwd:"/tools/[REDACTED]",createdAt:at,updatedAt:at});
  await connectFixture();
  const request = vi.fn(async (url: URL, _init: RequestInit) => {
    if (url.pathname === "/api/capabilities/catalog") {
      return Response.json({ generatedAt: at, localNodeId: "a", localMachine: "win-wsl", items: [], summary: { total: 0, availableCount: 0, mutatingCount: 0, byKind: {}, byMachine: {} } });
    }
    if (url.pathname === "/api/gateway/realtime-state") {
      return Response.json({ generatedAt: at, backendMode: "own", gatewayRunning: false, mcpRunning: false, sources: [], entries: [], modelPermissions: [], notes: [] });
    }
    return Response.json(tool);
  });
  vi.stubGlobal("fetch",request);
  store.useWorkbench.setState({nodes:{a:{config,snapshot:{...snapshot,tools:[tool]},status:"online"}}});
  const {element,click} = mount(() => createElement(ToolboxView,{openChat:vi.fn()}));
  const toolWrites = () => request.mock.calls.filter(([url]) => url.pathname.startsWith("/api/tools"));
  await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="更多工具操作"]')!.click());
  await click("编辑配置");
  await click("保存");
  expect(toolWrites()).toHaveLength(0);
  await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="更多工具操作"]')!.click());
  await click("编辑配置");
  await editName(document.body.querySelector("form")!,"新名称");
  await click("保存");
  expect(toolWrites()).toHaveLength(1);
  const [url, init] = toolWrites()[0];
  expect(url.pathname).toBe("/api/tools/tool");
  expect(init.method).toBe("PATCH");
  expect(JSON.parse(String(init.body))).toEqual({name:"新名称"});
});

test("renaming a schedule preserves its masked prompt and original cron alias", async () => {
  const at = new Date().toISOString();
  const job = P.ScheduleRecord.parse({scheduleId:"job",name:"每日检查",projectId:"p",entryId:"e",
    cron:"@daily",prompt:"检查 [REDACTED]\r\n",autoArchiveOnSuccess:true,enabled:true,createdAt:at,updatedAt:at});
  const update = vi.spyOn(store,"updateSchedule").mockResolvedValue(job);
  store.useWorkbench.setState({nodes:{a:{config,snapshot:{...snapshot,schedules:[job]},status:"online"}}});
  const {element,click} = mount(() => createElement(ScheduleSidebarPane,{mac:false,onSelectSchedule:vi.fn()}));
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="编辑定时任务 每日检查"]')!.click());
  await editName(document.body.querySelector("form")!,"新日程");
  await click("保存");
  expect(update.mock.calls).toEqual([["a","job",{name:"新日程"}]]);
});

test("resolving the focused ticket closes the dialog even when another machine has the same ticket ID", async () => {
  const second = {...ticket,summary:"另一台机器的操作"};
  store.useWorkbench.setState({focusedGavel:{nodeId:"a",ticketId:ticket.id},nodes:{
    a:{config,snapshot:{...snapshot,pendingGavels:[ticket]},status:"online"},
    b:{config:{...config,nodeId:"b"},snapshot:{...snapshot,pendingGavels:[second]},status:"online"},
  }});
  const {click} = mount(GavelModal);
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("将对话归档");
  act(() => store.applyWorkbenchEvent("a",{type:"gavel-resolved",ticket:{...ticket,status:"confirmed"}}));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(store.useWorkbench.getState().focusedGavel).toBeUndefined();
  expect(store.useWorkbench.getState().nodes.b.snapshot?.pendingGavels).toEqual([second]);
  await click("1 项待你确认");
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(second.summary);
});

test.each([
  {revoked:false, rotated:false, message:"该口令已吊销或不存在"},
  {revoked:true, rotated:true, message:"旧口令已吊销，并已为本机重新生成新口令"},
])("reports the actual revocation outcome (revoked=$revoked, rotated=$rotated)", async ({revoked, rotated, message}) => {
  ensureTestStorage();
  const row: P.PublicTokenRecord = {id:"one",label:"测试口令",caller:"cli",prefix:"前缀",createdAt:new Date().toISOString()};
  vi.spyOn(store,"listTokens").mockResolvedValue([row]);
  vi.spyOn(store,"revokeToken").mockResolvedValue({ok:true, revoked, rotated});
  const info = vi.spyOn(toast,"info");
  const success = vi.spyOn(toast,"success");
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const {click} = mount(() => createElement(MachineModal,{kind:"machine",close:vi.fn()}));
  await click("访问口令");
  await click("吊销");
  await click("吊销口令");
  if (revoked) expect(success).toHaveBeenCalledWith(message);
  else {
    expect(info).toHaveBeenCalledWith(message);
    expect(success).not.toHaveBeenCalled();
  }
});
