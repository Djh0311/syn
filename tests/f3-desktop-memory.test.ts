// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { electronMemory, sustainedAbove, startTrayFallback, trayPresentation, trayThreadsFromSnapshot, trayMenu, trayMemoryLabel } from "../src/main/trayTicker";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot } from "../src/shared/protocol";
import { MemoryBill } from "../src/renderer/features/ops/OpsView";
import { ensureTestStorage } from "./testStorage";
import fs from "node:fs";
const initial = store.useWorkbench.getState();
const now = Date.now(), at = new Date(now).toISOString();
const thread = (id: string, status = "idle", updatedAt = at) => ({ threadId: id, title: id, projectId: "p", entryId: "mock", status, archived: false, createdAt: at, updatedAt, lastActivityAt: at });
const snapshot = KernelSnapshot.parse({ epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" }, settings: {}, entries: [], projects: [], threads: [thread("A"), thread("B")], pendingApprovals: [], touchedFilesByThread: {} });
let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => {
 ensureTestStorage(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
 store.useWorkbench.setState({...initial, selected:{nodeId:"n",threadId:"A"}, nodes:{n:{config:{nodeId:"n",label:"n",baseUrl:"http://127.0.0.1:9",token:"",isLocal:true},status:"online",snapshot}}},true);
});
afterEach(() => { if(root) act(()=>root!.unmount()); root=undefined; document.body.replaceChildren(); store.useWorkbench.setState(initial,true); store.releaseFrontendIdleMemory(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
it("protects visible bot items AND cursors through release and nine insertions, with reference counting", () => {
 const one=store.retainBotView("n:B"), two=store.retainBotView("n:B");
 try {
 store.useWorkbench.setState({botItemsByThread:{"n:B":[]}});
 store.applyWorkbenchEvent("n",{type:"thread-updated",thread:snapshot.threads[1]},{epoch:"e",seq:2});
 store.releaseFrontendIdleMemory();expect(store.useWorkbench.getState().botItemsByThread["n:B"]).toEqual([]);expect(store.frontendMemoryStats().botCursors).toBe(1);
 one();one();
 for(let i=0;i<9;i++) {
  const key="n:other"+i;
  store.useWorkbench.setState(s=>({botItemsByThread:{...s.botItemsByThread,[key]:[]}}));
  store.applyWorkbenchEvent("n",{type:"thread-updated",thread:{...snapshot.threads[1],threadId:"other"+i}},{epoch:"e",seq:3+i});
 }
 expect(store.useWorkbench.getState().botItemsByThread).toHaveProperty("n:B");expect(Object.keys(store.useWorkbench.getState().botItemsByThread).length).toBeLessThanOrEqual(8);
 store.releaseFrontendIdleMemory();expect(store.frontendMemoryStats().botCursors).toBe(1);
 two();store.releaseFrontendIdleMemory();expect(store.frontendMemoryStats().botCursors).toBe(0);expect(store.useWorkbench.getState().botItemsByThread["n:B"]).toBeUndefined();
 }finally{one();two();}
});
it("snapshot mapping preserves running, approvals and unarchived errors",()=>{
 const data={...snapshot,threads:[thread("run","running"),thread("approve","running"),thread("error","error"),thread("old","error",new Date(now-86400001).toISOString()),{...thread("archived-err","error"),archived:true},thread("idle")],pendingApprovals:[{threadId:"approve"}]} as typeof snapshot;
 const rows=trayThreadsFromSnapshot(data,now);expect(rows.map(t=>[t.threadId,t.status])).toEqual([["run","running"],["approve","approval"],["error","error"],["old","error"]]);expect(trayPresentation(rows).title).toBe("Syn · 1 跑中 · 1 待批");
});
it("fallback fetches immediately, clears stale counts on failure, stops and ignores late results",async()=>{
 vi.useFakeTimers();const fetchSnapshot=vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(Error("offline"));const onUpdate=vi.fn(),onUnknown=vi.fn();
 const stop=startTrayFallback({fetchSnapshot,onUpdate,onUnknown,intervalMs:10000});await vi.advanceTimersByTimeAsync(0);expect(onUpdate).toHaveBeenCalledWith(snapshot);
 await vi.advanceTimersByTimeAsync(10000);expect(onUnknown).toHaveBeenCalledOnce();expect(trayPresentation([],true)).toMatchObject({title:"Syn",tooltip:expect.stringContaining("状态未知")});
 stop();await vi.advanceTimersByTimeAsync(30000);expect(fetchSnapshot).toHaveBeenCalledTimes(2);
 let resolve!: (v: typeof snapshot)=>void;const late=startTrayFallback({fetchSnapshot:()=>new Promise(r=>{resolve=r;}),onUpdate,onUnknown});late();resolve(snapshot);await Promise.resolve();expect(onUpdate).toHaveBeenCalledTimes(1);
});
it("metrics use KB to bytes, identify PIDs and preserve unavailable values",()=>{
 const rows=[{pid:1,type:"Browser",memory:{workingSetSize:100}},{pid:2,type:"Tab",memory:{workingSetSize:200}},{pid:3,type:"GPU",memory:{workingSetSize:30}}];
 expect(electronMemory(rows,{mainPid:1,rendererPid:2})).toEqual({mainBytes:102400,rendererBytes:204800,gpuBytes:30720,totalBytes:337920});
 expect(electronMemory(rows,{mainPid:9,rendererPid:8})).toMatchObject({mainBytes:undefined,rendererBytes:undefined});expect(electronMemory([],{mainPid:1})).toEqual({mainBytes:undefined,rendererBytes:undefined,gpuBytes:undefined,totalBytes:undefined});
});
it("requires three consecutive high RSS samples and resets on low or unavailable",()=>{
 expect(sustainedAbove([800,900],800,3)).toBe(false);expect(sustainedAbove([800,900,800],800,3)).toBe(true);expect(sustainedAbove([900,700,900,900],800,3)).toBe(false);expect(sustainedAbove([900,undefined,900],800,3)).toBe(false);
});
it("tray memory bill is second, disabled, and missing service metrics are unknown",()=>{
 const menu=trayMenu([],{open(){},spotlight(){},release(){},quit(){},locate(){}},{desktopBytes:1024*1024});expect(menu[1]).toEqual({label:expect.stringContaining("内存 ≈"),enabled:false});expect(menu[1].label).toContain("主服务 —");expect(menu[1].label).toContain("桌面 1 MB");expect(trayMemoryLabel({desktopBytes:1.5*1024*1024*1024})).toContain("桌面 1.5 GB");
});
it("Ops shows actual RSS, keeps heap separate and warns only on third sample",async()=>{
 vi.useFakeTimers();const high=800*1024*1024;
 const appMemory=vi.fn().mockResolvedValue({mainBytes:100*1024*1024,rendererBytes:high});vi.stubGlobal("synDesktop",{appMemory});vi.spyOn(store,"governanceClient").mockReturnValue({} as never);
 root=createRoot(document.body.appendChild(document.createElement("div")));await act(async()=>root!.render(h(MemoryBill,{id:"n"})));
 expect(document.body.textContent).toContain("Electron 主进程");expect(document.body.textContent).toContain("渲染进程");expect(document.body.textContent).toContain("前端 JS 堆估算");expect(document.body.textContent).not.toContain("持续较高");
 await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});expect(document.body.textContent).not.toContain("持续较高");await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});expect(document.body.textContent).toContain("持续较高");
 appMemory.mockResolvedValueOnce(undefined as never);await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});expect(document.body.textContent).toContain("暂不可用");expect(document.body.textContent).not.toContain("持续较高");expect(document.body.textContent).not.toContain("内核");
});
it("renderer files preserve rendering redlines and sandbox event guards",()=>{
 for(const path of ["src/renderer/features/ops/OpsView.tsx","src/renderer/widgets/AppShell/BotShortcut.tsx","src/renderer/store/workbenchStore.ts","src/renderer/traySync.ts"]) expect(fs.readFileSync(path,"utf8")).not.toMatch(/<select|<datalist|innerHTML|dangerouslySetInnerHTML/);
 const source=fs.readFileSync("src/renderer/store/workbenchStore.ts","utf8");expect(source).toContain('typeof window.addEventListener === "function"');expect(source).toContain('typeof document !== "undefined"');
});
