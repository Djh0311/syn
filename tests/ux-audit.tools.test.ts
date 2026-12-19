// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, onTestFinished, test, vi } from "vitest";
import * as P from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { ToolboxView } from "../src/renderer/features/capabilities/ToolboxView";
import WorkflowsView from "../src/renderer/features/capabilities/WorkflowsView";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import { MemoryView } from "../src/renderer/features/memory/MemoryView";

vi.mock("../src/shared/remoteClient", async original => ({
  ...await original<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class { start() {} },
}));

const at = new Date().toISOString();
const tool = P.ToolRecord.parse({toolId:"tool",name:"备份脚本",kind:"daemon",status:"running",command:"run",cwd:"/tools",createdAt:at,updatedAt:at});
const snapshot = P.KernelSnapshot.parse({epoch:"fixture", seq:1, machine:{machineId:"a",displayName:"A",hostname:"a",osKind:"linux"},
  entries:[], projects:[], threads:[], pendingApprovals:[], touchedFilesByThread:{}, tools:[tool]});
const config = {nodeId:"a", label:"唯一的机器", baseUrl:"http://fixture.test", token:"fixture", isLocal:false};

function mount(component: () => React.ReactElement | null) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const previous = store.useWorkbench.getState().nodes;
  onTestFinished(() => {
    act(() => root.unmount()); element.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    store.useWorkbench.setState({nodes: previous});
  });
  act(() => root.render(createElement(component)));
  const button = (label: string) => Array.from(element.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
  return {element, button, click: async (label: string) => {
    const target = button(label);
    expect(target, label).toBeDefined();
    await act(async () => target!.click());
  }};
}

test("toolbox: deleting removes registration directly without extra confirm modal", async () => {
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const del = vi.spyOn(store, "deleteTool").mockResolvedValue(undefined as never);
  const {element, click} = mount(() => createElement(ToolboxView, {openChat: vi.fn()}));
  // Single machine: the machine name is not repeated on every row.
  expect(element.textContent).not.toContain("唯一的机器");
  await act(async () => element.querySelector<HTMLButtonElement>('button[aria-label="更多工具操作"]')!.click());
  await click("删除工具");
  expect(element.querySelector('[role="dialog"]')).toBeNull();
  expect(del).toHaveBeenCalledWith("a", "tool");
});

test("toolbox: stopping a running service runs directly without confirm, and the log drawer toggles and closes with Escape", async () => {
  store.useWorkbench.setState({nodes:{a:{config,snapshot,status:"online"}}});
  const stop = vi.spyOn(store, "stopTool").mockResolvedValue(undefined as never);
  vi.spyOn(store, "readToolLogs").mockResolvedValue({lines:[], cursor:0} as never);
  vi.spyOn(store, "subscribeToolLogs").mockReturnValue(() => {});
  const {click} = mount(() => createElement(ToolboxView, {openChat: vi.fn()}));
  await click("停止");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(stop).toHaveBeenCalledWith("a", "tool");
  await click("日志");
  expect(document.querySelector('[role="dialog"][aria-label^="日志"]')).toBeTruthy();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"})); });
  expect(document.querySelector('[role="dialog"][aria-label^="日志"]')).toBeNull();
});

test("toolbox: empty state offers each action once instead of duplicating it in the header", () => {
  store.useWorkbench.setState({nodes:{a:{config,snapshot:{...snapshot,tools:[]},status:"online"}}});
  const {element} = mount(() => createElement(ToolboxView, {openChat: vi.fn()}));
  const labels = Array.from(element.querySelectorAll("button")).map(b => b.textContent?.trim());
  expect(labels.filter(l => l === "自动发现本机脚本")).toHaveLength(1);
  expect(element.textContent).toContain("暂无已登记的本机个人脚本");
});

test("workflows: no manual refresh, search only appears once there is something to search", async () => {
  vi.spyOn(store, "usePageNode").mockReturnValue({nodeId:"a", online:[], nodes:[], choose:vi.fn()});
  vi.spyOn(store, "getWorkflows").mockResolvedValue({items:[]} as never);
  const {element, button} = mount(() => createElement(WorkflowsView, {onNewChat: vi.fn()}));
  await act(async () => {});
  expect(button("刷新")).toBeUndefined();
  expect(element.querySelector('[aria-label="搜索工作流"]')).toBeNull();
  expect(element.textContent).toContain("还没有工作流");
  // Wave 2C C1/B02 契约升级：旧预期 WorkflowsView 提供页面内「新建工作流」按钮 →
  // 新预期工作流页改为统一只读汇聚，无新建/编辑/删除按钮（正本在知识库 工作流/ 或项目 docs/harness/workflows/ 维护）。
  expect(button("新建工作流")).toBeUndefined();
  expect(button("编辑")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
});

test("renewals and memory use the unified page names and hide the machine picker for one machine", async () => {
  vi.spyOn(store, "usePageNode").mockReturnValue({nodeId:"", online:[], nodes:[], choose:vi.fn()});
  const renewals = mount(RenewalsView);
  expect(renewals.element.textContent).toContain("续费");
  expect(renewals.element.textContent).not.toContain("资产与续费");
  expect(renewals.button("刷新")).toBeUndefined();
  expect(renewals.element.textContent).toContain("没有在线的机器");
  const memory = mount(() => createElement(MemoryView, {askWithDoc: vi.fn()}));
  expect(memory.element.textContent).toContain("知识");
  expect(memory.element.textContent).not.toContain("记忆与知识库");
  expect(memory.element.querySelector('[aria-label="切换机器"]')).toBeNull();
});
