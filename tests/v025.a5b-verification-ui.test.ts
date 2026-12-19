// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toast } from "sonner";
import { KernelSnapshot, type KbSyncPublishResult } from "../src/shared/protocol";
import { WorkflowStore } from "../src/kernel/memory/workflows";
import { RenewalStore } from "../src/kernel/memory/renewals";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import WorkflowsView from "../src/renderer/features/capabilities/WorkflowsView";
import { RenewalsView } from "../src/renderer/features/capabilities/RenewalsView";
import * as wb from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { ensureTestStorage } from "./testStorage";

const failed: KbSyncPublishResult = { status:"failed", at:new Date().toISOString(), commitSha:null, paths:["工作流.md"], detail:"fixture kb failure", usedTailscale:false };
const click = async (el: Element) => act(async () => (el as HTMLElement).click());
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
const fill = async (input: Element, value: string) => act(async () => {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
function node(dir: string) {
  const at = new Date().toISOString();
  const snapshot = KernelSnapshot.parse({ machine:{machineId:"m",displayName:"本机",hostname:"local",osKind:"linux"},epoch:"e",seq:1,projects:[],entries:[],threads:[],pendingApprovals:[],touchedFilesByThread:{} });
  return { config:{nodeId:"n",label:"本机",baseUrl:"http://localhost",token:"fixture",isLocal:true}, snapshot, status:"online" as const };
}

test("V-6: WorkflowsView/RenewalsView 六个写删动作 kbSync failed 均错误提示且无成功 toast", async () => {
  ensureTestStorage(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const dir = mkdtempSync(join(tmpdir(), "syn-v6-ui-")); const el=document.createElement("div"); document.body.append(el); const root=createRoot(el);
  onTestFinished(()=>{act(()=>root.unmount());el.remove();clearResourceStore();vi.restoreAllMocks();vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true});});
  wb.useWorkbench.setState({ nodes:{n:node(dir)}, selected:{nodeId:"n",threadId:null} } as never);
  const errors=vi.spyOn(toast,"error").mockImplementation(()=>"e" as never); const success=vi.spyOn(toast,"success").mockImplementation(()=>"s" as never);

  const wfStore=new WorkflowStore(new MarkdownStore(join(dir,"wdata"),join(dir,"wkb")));
  const base=wfStore.createWorkflow({title:"原工作流",body:"原步骤"});
  const withFail=<T extends object>(v:T)=>Object.assign(v,{kbSync:failed});
  vi.spyOn(wb,"getWorkflows").mockImplementation(async()=>wfStore.listWorkflows());
  vi.spyOn(wb,"createWorkflow").mockImplementation(async(_,x)=>withFail(wfStore.createWorkflow(x)));
  vi.spyOn(wb,"updateWorkflow").mockImplementation(async(_,id,x)=>withFail(wfStore.updateWorkflow(id,x)));
  vi.spyOn(wb,"deleteWorkflow").mockImplementation(async(_,id)=>withFail(wfStore.deleteWorkflow(id)));
  await act(async()=>root.render(h(WorkflowsView,{onNewChat:vi.fn()})));
  // R1-B02 变更：工作流页改为统一只读汇聚，已移除页面内新建/编辑/删除按钮（写删失败 toast 校验保留在 RenewalsView）
  expect(button("新建工作流")).toBeUndefined();
  expect(button("编辑")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
  expect(document.body.textContent).toContain("原工作流");

  errors.mockClear(); success.mockClear();
  const rnStore=new RenewalStore(new MarkdownStore(join(dir,"rdata"),join(dir,"rkb"))); rnStore.seed();
  vi.spyOn(wb,"usePageNode").mockReturnValue({nodeId:"n",online:[],nodes:[],choose:vi.fn()} as never);
  vi.spyOn(wb,"getRenewals").mockImplementation(async()=>rnStore.list());
  vi.spyOn(wb,"createRenewal").mockImplementation(async(_,x)=>withFail(rnStore.create(x)));
  vi.spyOn(wb,"updateRenewal").mockImplementation(async(_,id,x)=>withFail(rnStore.update(id,x)));
  vi.spyOn(wb,"deleteRenewal").mockImplementation(async(_,id)=>withFail(rnStore.delete(id)));
  await act(async()=>root.render(h(RenewalsView)));
  await click(button("添加条目")); await fill(document.querySelector("form input")!,"测试资产"); await click(button("保存（本地毫秒生效）"));
  await click(button("编辑")); await fill(document.querySelector("form input")!,"测试资产改"); await click(button("保存（本地毫秒生效）"));
  await click(button("删除"));
  expect(errors).toHaveBeenCalledTimes(3); expect(success).not.toHaveBeenCalled();
  for (const [msg] of errors.mock.calls) {
    expect(String(msg)).toContain("未写入远端知识主本（本机没有改动）");
    expect(String(msg)).toContain("fixture kb failure");
    expect(String(msg)).not.toContain("本地已保存，但同步中心仓失败");
  }
  expect(base.items.length).toBe(1);
});
