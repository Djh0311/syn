// @vitest-environment happy-dom
import { probeFixture } from "./helpers/nodeProbe";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UiMetaStore } from "../src/kernel/uiMetaStore";

const mocks = vi.hoisted(() => ({request: vi.fn(), archiveThread: vi.fn(), updateThread: vi.fn(), distill: vi.fn(), toast: vi.fn(), replay:vi.fn(), ack:vi.fn(), snapshot:vi.fn(), handlers:[] as import("../src/shared/remoteClient").RemoteSocketHandlers[]}));
vi.mock("../src/renderer/store/workbenchStore", async original => ({
  ...await original<typeof import("../src/renderer/store/workbenchStore")>(),
  governanceClient: () => ({request: mocks.request, archiveThread: mocks.archiveThread, distillThread: mocks.distill}),
  archiveThread: mocks.archiveThread, updateThread: mocks.updateThread,
}));
vi.mock("sonner", () => ({toast: Object.assign(mocks.toast, {info: mocks.toast, success: mocks.toast, warning: mocks.toast, error: vi.fn()})}));
vi.mock("../src/shared/remoteClient", async original => ({
  ...await original<typeof import("../src/shared/remoteClient")>(),
  RemoteKernelClient: class {
    health=async()=>({ok:true}); snapshot=mocks.snapshot;
    probeConnectionWithSnapshot=probeFixture;
    replayNotificationDeliveries=mocks.replay;ackNotificationDeliveries=mocks.ack;
  },
  RemoteSocketCoordinator: class {
    constructor(_client:unknown, handlers:import("../src/shared/remoteClient").RemoteSocketHandlers) {mocks.handlers.push(handlers);}
    start() {} dispose() {}
  },
}));
import { writeThreadDrag } from "../src/renderer/widgets/AppShell/threadDrag";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { useWorkbench, type NodeView } from "../src/renderer/store/workbenchStore";
import { refreshUiMeta } from "../src/renderer/store/uiMetaClient";
import { Sidebar, collapsedProjectColor, sortSidebarRows, snoozeTime } from "../src/renderer/widgets/AppShell/Sidebar";
import { handle } from "../src/kernel/modules/core";
import type { KernelContext, DomainRequest } from "../src/kernel/modules/context";

const dirs: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-f2b-")); dirs.push(dir);
  return {dir, store: new UiMetaStore(dir), file: path.join(dir, "modules/conversations/ui-meta.json")};
}
afterEach(() => {vi.useRealTimers(); vi.clearAllMocks(); dirs.splice(0).forEach(d => fs.rmSync(d, {recursive: true, force: true}));});

describe("ui-meta safe persistence", () => {
  it("persists all fields at the exact path with private file and directory modes", () => {
    const {dir, store, file} = fixture();
    store.patch({threadId:"a", patch:{pinned:true, unread:true, snoozeUntil:999999, kanbanColumn:"done"}});
    expect(new UiMetaStore(dir).read().a).toEqual({pinned:true, unread:true, snoozeUntil:999999, snoozeFiredAt:null, kanbanColumn:"done"});
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(file)).filter(n => n.endsWith(".tmp"))).toEqual([]);
  });
  it.each(["{broken", "[]", '{"a":{"pinned":"yes"}}'])("backs up invalid JSON/structure %s without throwing", content => {
    const {store, file} = fixture(); store.patch({threadId:"a", patch:{pinned:true}});
    fs.writeFileSync(file, content);
    expect(store.read()).toEqual({});
    const backup = fs.readdirSync(path.dirname(file)).find(n => n.startsWith("ui-meta.corrupt-"))!;
    expect(fs.readFileSync(path.join(path.dirname(file), backup), "utf8")).toBe(content);
    store.patch({threadId:"b", patch:{unread:true}});
    expect(store.read()).toEqual({b:{unread:true}});
  });
  it("concurrent endpoint PATCH merges fields and independent thread records", async () => {
    const {dir, store} = fixture();
    const ctx = {dir} as KernelContext;
    const patches = [{pinned:true}, {unread:true}, {kanbanColumn:"review"}, {snoozeUntil:999999}];
    await Promise.all(patches.map(patch => handle(ctx, {section:"ui-meta", id:"", method:"PATCH", data:{threadId:"same", patch}} as DomainRequest)));
    await Promise.all(Array.from({length:30}, (_, i) => handle(ctx, {section:"ui-meta", id:"", method:"PATCH", data:{threadId:"t"+i, patch:{pinned:true}}} as DomainRequest)));
    expect(Object.keys(store.read())).toHaveLength(31);
    expect(store.read().same).toMatchObject({pinned:true, unread:true, kanbanColumn:"review", snoozeUntil:999999});
    expect(await handle(ctx, {section:"ui-meta", id:"", method:"GET"} as DomainRequest)).toEqual(store.read());
  });
  it("rejects arbitrary fields and prototype keys", () => {
    const {store} = fixture();
    expect(() => store.patch({threadId:"a", patch:{archived:true}})).toThrow();
    expect(() => store.patch({threadId:"__proto__", patch:{pinned:true}})).toThrow();
    expect(() => store.patch({threadId:"a", patch:{snoozeFiredAt:1}})).toThrow();
  });
  it("uses atomic rename and file-lock transaction for mutations", () => {
    const {store, file} = fixture();
    const realRename = fs.renameSync;
    let lockHeldDuringRename = false;
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) lockHeldDuringRename = fs.existsSync(file + ".lock");
      return realRename(from, to);
    });
    store.patch({threadId:"a", patch:{pinned:true}});
    expect(rename).toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), file);
    expect(lockHeldDuringRename).toBe(true);
    // F-023: Bounded lock is cleanly unlinked after the write transaction completes.
    expect(fs.existsSync(file + ".lock")).toBe(false);
    rename.mockRestore();
  });
});

describe("reminder scheduler", () => {
  it("fires short reminders once, clears snooze and marks unread", () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const {store} = fixture(); const deliver = vi.fn();
    store.patch({threadId:"a", patch:{snoozeUntil:1050}});
    const stop = store.start(deliver, e => {throw e;}, 10);
    vi.advanceTimersByTime(49); expect(deliver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200); stop();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(store.read().a).toEqual({snoozeUntil:null, snoozeFiredAt:1050, unread:true});
  });
  it("restart catches missed reminders once, including a second restart", () => {
    const {dir, store} = fixture(); const deliver = vi.fn();
    store.patch({threadId:"a", patch:{snoozeUntil:10}});
    new UiMetaStore(dir).tick(deliver, 100);
    new UiMetaStore(dir).tick(deliver, 200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(new UiMetaStore(dir).read().a.unread).toBe(true);
    store.patch({threadId:"a", patch:{snoozeUntil:210}});
    store.tick(deliver, 220); expect(deliver).toHaveBeenCalledTimes(2);
  });
  it("failed delivery remains retryable", () => {
    const {store} = fixture(); store.patch({threadId:"a", patch:{snoozeUntil:1}});
    expect(() => store.tick(() => {throw Error("offline");}, 2)).toThrow("offline");
    expect(store.read().a.snoozeUntil).toBe(1);
    const deliver = vi.fn(); store.tick(deliver, 3); store.tick(deliver, 4);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe("sidebar and thread drag", () => {
  it("collapsed status priority excludes archived errors", () => {
    // 2026-12-16 本人原话（3ce38aed）：运行态统一改用蓝色 primary，绿色仅留给已完成（旧：bg-ok animate-pulse）
    expect(collapsedProjectColor([{status:"error",archived:true}, {status:"running",archived:false}])).toBe("bg-primary animate-pulse");
    expect(collapsedProjectColor([{status:"waiting_approval",archived:false}, {status:"running",archived:false}])).toBe("bg-warn");
    expect(collapsedProjectColor([{status:"error",archived:false}, {status:"waiting_approval",archived:false}])).toBe("bg-destructive");
    expect(collapsedProjectColor([])).toBe("bg-muted-foreground/35");
  });
  it("U2 已按用户要求移除置顶排序、标记和菜单，归档按钮仍可用", async () => {
    const threads = ["old", "new"].map((threadId, i) => ({
      threadId, title:threadId, projectId:"p", status:"idle", lastActivityAt:["2020","2022"][i],
    }));
    const rows = threads.map(t => ({node:{config:{nodeId:"n"}}, t}));
    expect(sortSidebarRows(rows).map(r => r.t.threadId)).toEqual(["new","old"]);
    expect(rows[0].t.threadId).toBe("old");
    const {store} = fixture();
    store.patch({threadId:"old", patch:{pinned:true, unread:true, snoozeUntil:999999}});
    mocks.request.mockResolvedValue(store.read());
    await refreshUiMeta("n");
    const initial = useWorkbench.getState();
    const node = { config:{nodeId:"n"}, status:"online", snapshot:{threads, projects:[{projectId:"p",name:"project"}]} } as NodeView;
    useWorkbench.setState({nodes:{n:node}});
    const host = document.createElement("div");
    const root = createRoot(host);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.updateThread.mockResolvedValue(undefined);
    try {
      await act(async () => root.render(h(Sidebar,{view:"chat",setView:vi.fn(),openDialog:vi.fn(),onNewChat:vi.fn()})));
      expect(host.querySelectorAll('[aria-label="对话操作"]')).toHaveLength(0);
      expect([...host.querySelectorAll("[data-thread-id]")].map(el => el.getAttribute("data-thread-id"))).toEqual(["new","old"]);
      expect(host.textContent).not.toMatch(/📌|●|提醒：/);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="归档对话 old"]')!.click());
      expect(mocks.updateThread).toHaveBeenCalledWith("n","old",{archived:true});
    } finally {
      act(() => root.unmount());
      useWorkbench.setState(initial,true);
      vi.unstubAllGlobals();
    }
  });
  it("emits the shared thread drag MIME payload", () => {
    const setData = vi.fn(); writeThreadDrag({setData}, "machine", {threadId:"t",title:"标题"});
    expect(setData).toHaveBeenCalledWith("application/x-syn-thread", JSON.stringify({threadId:"t",nodeId:"machine",title:"标题"}));
  });
  it("supports hours, next morning and positive custom minutes", () => {
    const now = new Date(2026,10,27,23).getTime();
    expect(snoozeTime("hours",0,now)).toBe(now+7200000);
    expect(snoozeTime("minutes",2,now)).toBe(now+120000);
    expect(new Date(snoozeTime("morning",0,now)).getHours()).toBe(9);
    expect(new Date(snoozeTime("morning",0,now)).getDate()).toBe(28);
    expect(()=>snoozeTime("minutes",0,now)).toThrow();
  });
});

describe("durable reminder delivery and UI guardrails", () => {
  it("deduplicates durable delivery after a crash between outbox and ui-meta commit", async () => {
    const {NotificationOutbox} = await import("../src/kernel/notificationOutbox");
    const {dir, store} = fixture();
    store.patch({threadId:"t", patch:{snoozeUntil:10}});
    const deliver = (_id: string, key: string) => new NotificationOutbox(dir).append({
      eventType:"ui-meta.snooze", title:"提醒", body:"回来看看", source:"ui-meta", level:"info", threadId:"t", dedupeKey:key,
    });
    expect(() => store.tick((id,key) => {deliver(id,key); throw Error("interrupted");}, 20)).toThrow();
    new UiMetaStore(dir).tick(deliver,30);
    new UiMetaStore(dir).tick(deliver,40);
    expect(new NotificationOutbox(dir).replay().entries).toHaveLength(1);
    expect(store.read().t).toMatchObject({snoozeUntil:null, unread:true, snoozeFiredAt:30});
  });
  it("component wiring uses shared drag helper and project grouping", () => {
    const sidebar = fs.readFileSync("src/renderer/widgets/AppShell/Sidebar.tsx","utf8");
    const sidebarSections = fs.readFileSync("src/renderer/widgets/AppShell/SidebarSections.tsx","utf8");
    expect(sidebar).not.toContain("按项目分组");
    expect(sidebarSections).toContain("!isFolded &&");
    expect(sidebarSections).toMatch(/draggable\s+onDragStart=\{\(?e\)?\s*=>\s*writeThreadDrag/);
    for (const file of ["widgets/AppShell/Sidebar.tsx","widgets/AppShell/SidebarSections.tsx","features/archived/ArchivedView.tsx"]) {
      expect(fs.readFileSync("src/renderer/"+file,"utf8")).not.toMatch(/<select\b|<datalist\b|dangerouslySetInnerHTML|innerHTML/);
    }
  });
});

it("core initialization catches overdue reminders and emits one notification delivery", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const {default: core} = await import("../src/kernel/modules/core");
  const {NotificationOutbox} = await import("../src/kernel/notificationOutbox");
  const {dir, store} = fixture();
  store.patch({threadId:"t", patch:{snoozeUntil:10}});
  const emit = vi.fn();
  const ctx = {dir, closing:false, outbox:new NotificationOutbox(dir), bus:{emit}} as unknown as KernelContext;
  await core.init!(ctx);
  vi.advanceTimersByTime(3000);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledWith({type:"notification-delivery",delivery:expect.objectContaining({threadId:"t",eventType:"ui-meta.snooze"})});
  await core.init!(ctx);
  vi.advanceTimersByTime(3000);
  expect(emit).toHaveBeenCalledTimes(1);
  Object.defineProperty(ctx, "closing", {value:true});
  vi.advanceTimersByTime(1000);
  expect(vi.getTimerCount()).toBe(0);
});


describe("real renderer snooze consumer",()=>{
  async function setup() {
    const store=await vi.importActual<typeof import("../src/renderer/store/workbenchStore")>("../src/renderer/store/workbenchStore");
    const {KernelSnapshot}=await import("../src/shared/protocol");
    const snapshot=KernelSnapshot.parse({epoch:"snooze",seq:1,machine:{machineId:"m",displayName:"m",hostname:"m",osKind:"linux"},entries:[],projects:[],threads:[],pendingApprovals:[],touchedFilesByThread:{},settings:{notifications:{desktop:false,onComplete:false,onApproval:false,onError:false}}});
    const {NotificationOutbox}=await import("../src/kernel/notificationOutbox");
    const {dir}=fixture(), outbox=new NotificationOutbox(dir);
    const delivery=outbox.append({eventType:"ui-meta.snooze",title:"稍后提醒",body:"回来看看",source:"ui-meta",level:"info",threadId:"t",dedupeKey:"snooze-"+dir,payload:{kind:"snooze",threadId:"t"}});
    const config={nodeId:dir,label:"fixture",baseUrl:"http://127.0.0.1:9/"+encodeURIComponent(dir),token:"fixture",isLocal:false};
    const notify=vi.fn().mockResolvedValue(undefined);
    window.synDesktop={saveNodes:async()=>{},notifyUser:notify} as never;
    localStorage.removeItem("syn-muted");
    vi.spyOn(document,"hasFocus").mockReturnValue(false);
    mocks.snapshot.mockResolvedValue(snapshot);
    mocks.replay.mockImplementation(async input=>outbox.replay(input));
    mocks.ack.mockImplementation(async (consumer,cursor)=>outbox.ack(consumer,cursor));
    store.enableDesktopNotifications();
    await store.addNode(config);
    return {store,snapshot,outbox,delivery,config,notify};
  }
  afterEach(()=>vi.restoreAllMocks());
  it("real applyWorkbenchEvent shows the exact core payload once across duplicate live and replay deliveries",async()=>{
    const {store,delivery,config,notify}=await setup();
    store.applyWorkbenchEvent(config.nodeId,{type:"notification-delivery",delivery});
    store.applyWorkbenchEvent(config.nodeId,{type:"notification-delivery",delivery:{...delivery,cursor:delivery.cursor+1}});
    expect(notify).toHaveBeenCalledOnce();expect(mocks.ack).toHaveBeenCalledWith("desktop-snooze",delivery.cursor);
  });
  it("outbox written before desktop connection replays once, acks nextCursor, and reconnect shows zero",async()=>{
    const {store,snapshot,outbox,delivery,config,notify}=await setup();
    mocks.handlers.at(-1)!.onSnapshot(snapshot);
    await vi.waitFor(()=>expect(outbox.getConsumerCursor("desktop-snooze")).toBe(delivery.cursor));
    expect(mocks.replay).toHaveBeenCalledWith({consumerId:"desktop-snooze",eventTypes:["ui-meta.snooze"]});
    expect(notify).toHaveBeenCalledOnce();expect(mocks.ack).toHaveBeenCalledWith("desktop-snooze",delivery.cursor);
    store.applyWorkbenchEvent(config.nodeId,{type:"notification-delivery",delivery});expect(notify).toHaveBeenCalledOnce();
    notify.mockClear();await store.addNode(config);mocks.handlers.at(-1)!.onSnapshot({...snapshot,epoch:"restart"});
    await vi.waitFor(()=>expect(mocks.replay).toHaveBeenCalledTimes(2));
    expect(notify).not.toHaveBeenCalled();expect(outbox.replay({consumerId:"desktop-snooze"}).entries).toEqual([]);
  });
  it("Spotlight neither replays nor acknowledges snoozes",async()=>{
    const {store,snapshot,delivery,config,notify}=await setup();
    store.disableDesktopNotifications();
    try {mocks.handlers.at(-1)!.onSnapshot(snapshot);store.applyWorkbenchEvent(config.nodeId,{type:"notification-delivery",delivery});await Promise.resolve();
      expect(mocks.replay).not.toHaveBeenCalled();expect(mocks.ack).not.toHaveBeenCalled();expect(notify).not.toHaveBeenCalled();
    } finally {store.enableDesktopNotifications();}
  });
});
