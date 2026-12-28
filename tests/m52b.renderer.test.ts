// @vitest-environment happy-dom
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {SettingsPanel} from "../src/renderer/features/settings/SettingsPanel";
import {McpPanel} from "../src/renderer/features/capabilities/McpPanel";
import AuditView from "../src/renderer/features/audit/AuditView";
import { OpsView } from "../src/renderer/features/ops/OpsView";
import { NodeProbeDetails } from "../src/renderer/widgets/NodeProbeDetails";
import { formatTime } from "../src/renderer/ui";
import { UpgradesPanel } from "../src/renderer/features/ops/UpgradesPanel";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { SelectorDiagnostic } from "../src/renderer/widgets/AccountCard/SelectorDiagnostic";
import * as wb from "../src/renderer/store/workbenchStore";
import * as P from "../src/shared/protocol";
import { RemoteKernelClient, type RemoteSocketCoordinator } from "../src/shared/remoteClient";
import {version} from "../package.json";

type Handlers = ConstructorParameters<typeof RemoteSocketCoordinator>[1];
const sockets = vi.hoisted(() => [] as Handlers[]);
vi.mock("../src/shared/remoteClient", async load => ({
  ...await load<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class {
    constructor(_: unknown, handlers: Handlers) { sockets.push(handlers); }
    start() {}
  },
}));
const config = {nodeId:"a",label:"测试机",baseUrl:"http://localhost:12345",token:"",isLocal:true};
const machine = {machineId:"a",displayName:"测试",hostname:"test",osKind:"linux" as const};
const snapshot = P.KernelSnapshot.parse({epoch:"fixture",seq:1,machine,entries:[],projects:[],threads:[],pendingApprovals:[],touchedFilesByThread:{}});
const remote = RemoteKernelClient.prototype;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  window.synDesktop = {getBootstrap: async () => ({nodes:[config]})} as unknown as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({nodes:{a:{config,status:"online",snapshot}},gavelOutcomes:{},focusedGavel:undefined});
  vi.spyOn(remote,"listAudit").mockResolvedValue([]);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const content = () => document.body.textContent;
async function click(label:string) {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
  expect(button?.disabled, label).toBe(false);
  await act(async () => button!.click());
}
async function input(label:string,value:string) {
  const field = [...document.querySelectorAll("label")].find(el => el.textContent === label)!.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field,value);
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
}
async function audit() { await act(async () => root.render(createElement(AuditView))); }

it("renders module faults and sends job actions for the selected rows", async () => {
  const healthy = {id:"m",name:"调度",status:"healthy" as const,faultCount:0};
  vi.spyOn(remote,"listModules").mockResolvedValueOnce([{...healthy,status:"degraded",degradedReason:"初始化失败",faultCount:3}]).mockResolvedValue([healthy]);
  const recover = vi.spyOn(remote,"recoverModule").mockResolvedValue(healthy);
  const job = {id:"dead",kind:"sync",dedupeKey:"k",payload:null,status:"dead" as const,attempts:2,maxAttempts:2,createdAt:1,updatedAt:2,nextRunAt:3,lastError:"任务中断"};
  vi.spyOn(remote,"listJobs").mockResolvedValue([job,{...job,id:"queued",status:"queued"}]);
  const retry = vi.spyOn(remote,"retryJob").mockResolvedValue(job);
  const cancel = vi.spyOn(remote,"cancelJob").mockResolvedValue(job);
  vi.spyOn(remote,"opsSchedules").mockResolvedValue([]);
  await act(async () => root.render(createElement(OpsView)));
  await click("备份与维护");
  await click("模块与跨机定时清单");
  expect(content()).toContain("出错已暂停"); expect(content()).toContain("初始化失败 · 错误 3 次");
  expect(content()).toContain("任务中断");
  await click("重新启用");
  expect(recover).toHaveBeenCalledWith("m");
  expect(content()).toContain("正常"); expect(content()).not.toContain("重新启用");
  await click("重试"); await click("取消排队");
  expect(retry).toHaveBeenCalledWith("dead"); expect(cancel).toHaveBeenCalledWith("queued");
});

it("sends only changed whitelisted settings and undoes the returned receipt", async () => {
  const get = vi.spyOn(remote,"getSettings").mockResolvedValue({locale:"zh",unknown:"不可显示"});
  const save = vi.spyOn(remote,"updateSettings").mockResolvedValue({locale:"en",receipt:{auditId:"own",undoable:true}});
  const undo = vi.spyOn(remote,"undoAudit").mockResolvedValue({} as P.AuditRecord);
  await act(async()=>root.render(createElement(SettingsPanel,{nodeId:"a"})));
  expect(content()).not.toContain("不可显示");
  await input("语言地区","en"); await click("保存修改");
  expect(save).toHaveBeenCalledWith({locale:"en"});
  expect(content()).toContain("设置已保存");
  await click("一键撤销");
  expect(undo).toHaveBeenCalledWith("own"); expect(get).toHaveBeenCalledTimes(3);
});

it("probes without saving, preserves masked fields on edit, creates and deletes a managed connection", async () => {
  const row:P.ManagedMcpConnection = {id:"m",name:"已有",createdAt:1,updatedAt:1,description:"原描述",enabled:false,timeoutMs:2500,transport:{type:"http",url:"http://localhost",headers:{Test:"fixture-private"}}};
  vi.spyOn(remote,"listMcpConnectionRecords").mockResolvedValue([{id:"locked",name:"旧连接",locked:true,enabled:false},row,{id:"g",name:"网关",transport:"bridge",managedBy:"gateway",enabled:true,status:"connected"}]);
  const probe = vi.spyOn(remote,"probeMcpConnection").mockResolvedValue({ok:true,reachable:true,latencyMs:7,serverInfo:{name:"测试服务",version:"1"},config:row,tools:[{name:"inspect"}]});
  const update = vi.spyOn(remote,"updateMcpConnection").mockResolvedValue(row);
  const create = vi.spyOn(remote,"createMcpConnection").mockResolvedValue(row);
  const remove = vi.spyOn(remote,"deleteMcpConnection").mockResolvedValue({ok:true});
  await act(async()=>root.render(createElement(McpPanel,{nodeId:"a"})));
  expect(content()).toContain("网关内置"); expect(content()).toContain("Syn托管");
  expect(content()).toContain("凭据已锁定 · 点击重新填写凭据");
  expect(content()).not.toContain("fixture-private");
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="m"]')!.click());
  await click("编辑配置与凭据"); await input("连接名称","改名"); await click("试连（不保存）");
  expect(probe).toHaveBeenCalledWith({id:"m",name:"改名",description:"原描述",enabled:false,timeoutMs:2500,transport:{...row.transport,headers:{Test:"[REDACTED]"}}});
  expect(content()).toContain("7 ms"); expect(content()).toContain("测试服务"); expect(content()).toContain("工具（1）：inspect");
  expect(update).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
  await click("保存连接"); expect(update.mock.calls).toEqual([["m",{name:"改名"}]]);
  await click("关闭");
  await click("添加 MCP"); await input("连接名称","新连接"); await input("启动命令","fixture");
  await click("保存连接"); expect(create).toHaveBeenCalledWith(expect.objectContaining({transport:expect.objectContaining({type:"stdio",command:"fixture"})}));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="m"]')!.click());
  await click("删除"); expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(remove).toHaveBeenCalledWith("m");
});

it("compares stdio arguments by value and sends only edited metadata or transport", async () => {
  const row = {id:"stdio", name:"处理器", createdAt:1, updatedAt:1,
    transport:{type:"stdio" as const, command:"fixture", args:["[REDACTED]"], env:{Flag:"[REDACTED]"}}};
  vi.spyOn(remote,"listMcpConnectionRecords").mockResolvedValue([row]);
  const update = vi.spyOn(remote,"updateMcpConnection").mockResolvedValue(row);
  await act(async()=>root.render(createElement(McpPanel,{nodeId:"a"})));
  await act(async () => document.querySelector<HTMLElement>('[data-mcp-id="stdio"]')!.click());
  await click("编辑配置与凭据");
  await input("命令参数（JSON 数组）",'[  "[REDACTED]" ]');
  await click("保存连接");
  expect(update).not.toHaveBeenCalled();

  await click("编辑配置与凭据"); await input("一句话用途说明","新描述"); await input("超时（毫秒）","3000");
  const toggleBtn = document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="启用连接"]')!;
  await act(async () => toggleBtn.click());
  await click("保存连接");
  expect(update.mock.calls[0]).toEqual(["stdio",{description:"新描述",enabled:false,timeoutMs:3000}]);

  await click("编辑配置与凭据"); await input("工作目录（可选）","/tmp/test"); await click("保存连接");
  expect(update).toHaveBeenCalledTimes(1); expect(content()).toContain("修改目标地址或命令时需重新填写凭据");
});

it("opens a same-name Manus MCP connection and the built-in configuration independently", async () => {
  const description = "Fixture ordinary Manus connection";
  const row: P.ManagedMcpConnection = {
    id: "manus", name: "manus", createdAt: 1, updatedAt: 1, description,
    transport: { type: "stdio", command: "fixture-manus-tool" },
  };
  vi.spyOn(remote, "listMcpConnectionRecords").mockResolvedValue([row]);
  vi.spyOn(remote, "getMcpHubUrl").mockResolvedValue({ url: null });
  const invoke = vi.spyOn(remote, "invokeCapability").mockImplementation(async (id) => ({
    idempotentReplay: false,
    result: id === "manus_config_get"
      ? { configured: false, baseUrl: "http://127.0.0.1:1/v1" }
      : { ok: true, tasks: [], total: 0, truncatedCount: 0 },
  }));
  await act(async () => root.render(createElement(McpPanel, { nodeId: "a" })));
  const cards = [...document.querySelectorAll<HTMLElement>("[data-mcp-id]")];
  // [旧预期: 未配置 Manus 也展示 "4 工具" → 新预期: 未配置时如实展示 "Syn 托管"/"未配置" → 依据: v0.3.19 L3-06]
  const ordinary = cards.find(card => card.textContent?.includes(description));
  const builtIn = cards.find(card => card !== ordinary && (card.textContent?.includes("Syn 托管") || card.textContent?.includes("未配置")));
  expect(ordinary).toBeDefined();
  expect(builtIn).toBeDefined();
  expect(ordinary).not.toBe(builtIn);
  // [旧预期: 挂起时不查 manus 状态 → 新预期: 挂载即查真实状态避免假就绪，点击普通连接不新增调用 → 依据: v0.3.19 L3-06]
  invoke.mockClear();
  await act(async () => ordinary!.click());
  expect(content()).toContain("编辑配置与凭据");
  expect(invoke).not.toHaveBeenCalled();
  await click("关闭");
  await act(async () => builtIn!.click());
  expect(invoke.mock.calls.map(([id]) => id)).toEqual(["manus_config_get", "manus_tasks_list"]);
});

it.each([true,false])("reflects Magpie observation before offering startup (unobserved=%s)", async unobserved => {
  clearResourceStore("upgrades:");
  vi.spyOn(remote,"gatewayStatus").mockResolvedValue({machine, updatedAt:new Date().toISOString(),
    magpie:{installed:true,running:false,unobserved,ownership:"none",gatewayPort:0,webPort:0},
    claude:{installed:false,loggedIn:false,mode:"structured"}});
  vi.spyOn(remote,"gatewayUpgrades").mockResolvedValue({machine,at:new Date().toISOString(),components:[],history:[]});
  vi.spyOn(remote,"desktopUpgradeStatus").mockRejectedValue(Error("fixture"));
  vi.spyOn(remote,"gatewayRouting").mockRejectedValue(Error("fixture"));
  await act(async () => root.render(createElement(UpgradesPanel)));
  expect(content().includes("尚未检测")).toBe(unobserved);
  expect(content().includes("未运行")).toBe(!unobserved);
  expect([...document.querySelectorAll("button")].some(b => b.textContent === "启动账号网关")).toBe(false);
});

it("shows audit targets and the recorded versions", async () => {
  vi.mocked(remote.listAudit).mockResolvedValue([{auditId:crypto.randomUUID(),moduleId:"governance",caller:"desktop",
    capabilityId:"upgrade_apply",status:"ok",undoable:false,summary:"升级",createdAt:new Date().toISOString(),
    target:"kernel",beforeVersion:"0.1.1",afterVersion:"0.1.2"}]);
  await audit();
  expect(content()).toContain("对象：kernel");
  expect(content()).toContain("版本：0.1.1 → 0.1.2");
  expect(content()).not.toContain("upgrade_apply");
});

it("advances only the emitting node's confirmed ticket to consumed and ignores late confirmation", () => {
  const ticket:P.GavelTicket = {id:"same",category:"archive_item",capabilityId:"x",caller:"x",summary:"x",
    argsPreview:"{}",argsDigest:"x",createdAt:1,expiresAt:2,status:"confirmed"};
  wb.useWorkbench.setState({gavelOutcomes:{"a:same":"confirmed","b:same":"confirmed"}});
  sockets[0].onEvent({type:"gavel-resolved",ticket:{...ticket,status:"consumed"}},{epoch:"fixture",seq:2});
  expect(wb.useWorkbench.getState().gavelOutcomes).toEqual({"a:same":"consumed","b:same":"confirmed"});
  sockets[0].onEvent({type:"gavel-resolved",ticket},{epoch:"fixture",seq:3});
  expect(wb.useWorkbench.getState().gavelOutcomes["a:same"]).toBe("consumed");
});

it("preserves MCP trash type and restores that item", async () => {
  const item:P.KernelTrashItem = {trashId:"x",resourceId:"m",kind:"mcp",title:"测试服务",deletedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),deletedBy:"test",payload:{}};
  vi.spyOn(remote,"listTrashItems").mockResolvedValueOnce([item]).mockResolvedValue([]);
  const restore = vi.spyOn(remote,"restoreTrashItem").mockResolvedValue(item);
  await audit(); await click("回收站 (1)");
  expect(content()).toContain("外部工具连接"); await click("一键恢复");
  expect(restore).toHaveBeenCalledWith("x"); expect(content()).toContain("回收站是空的");
});

it.each(["confirmed","rejected"] as const)("verifies the focused ticket on snapshot loss and reconnect (%s)",async status => {
  const ticket:P.GavelTicket = {id:"same",category:"archive_item",capabilityId:"x",caller:"x",summary:"x",argsPreview:"{}",argsDigest:"x",createdAt:1,expiresAt:2,status};
  const get = vi.spyOn(remote,"getGavelTicket").mockResolvedValue(ticket);
  vi.spyOn(remote,"health").mockRejectedValue(Error());
  vi.spyOn(remote,"listNodes").mockRejectedValue(Error());
  wb.applyWorkbenchEvent("b",{type:"gavel-resolved",ticket:{...ticket,status:"consumed"}});
  wb.focusGavel("a","same");
  if (status === "rejected") sockets[0].onStatusChange?.("online");
  else sockets[0].onSnapshot(snapshot);
  await vi.waitFor(() => expect(wb.useWorkbench.getState().gavelOutcomes).toEqual({"a:same":status,"b:same":"consumed"}));
  expect(get).toHaveBeenCalledWith("same");
});

it("shows independent cache and probe times and each specific diagnosis", async () => {
  const cachedAt = "2026-01-01T00:00:00Z", lastProbedAt = "2025-12-31T00:00:00Z";
  for (const [kind,text] of Object.entries({address_restricted:"信任的内网地址",unreachable:"连不上这台机器",auth_failed:"重新填写口令",protocol_error:"运行的不是 Syn"})) {
    const probe = {...config,online:false,version:null,cachedAt,lastProbedAt:kind === "unreachable" ? undefined : lastProbedAt,failureKind:kind as P.KernelNodeStatus["failureKind"]};
    await act(async () => root.render(createElement(NodeProbeDetails,{probe})));
    expect(content()).toContain(text);
    expect(content()).toContain("状态记录于 "+formatTime(cachedAt));
    expect(content()).toContain("最近连通检测："+(probe.lastProbedAt ? formatTime(lastProbedAt) : "尚未检测"));
  }
});

it("runs selector diagnostic doctor call cleanly", async () => {
  vi.spyOn(remote,"doctor").mockResolvedValue({overall:"ok",checks:[{id:"selector_strategy",summary:"策略正常",suggestion:"无需调整"}]} as unknown as P.DoctorReport);
  await act(async () => root.render(createElement(SelectorDiagnostic,{nodeId:"a"})));
  await click("检查目标节点选号策略");
  await vi.waitFor(() => expect(content()).toContain("策略正常"));
});

it("scans every renderer file for native selectors and raw HTML sinks", () => {
  for (const file of readdirSync("src/renderer",{recursive:true,withFileTypes:true}).filter(f=>f.isFile())) {
    const path = join(file.parentPath,file.name);
    expect(readFileSync(path,"utf8"),path).not.toMatch(/<\s*(?:select|datalist)\b|(?:dangerouslySetInnerHTML|innerHTML)/i);
  }
});
