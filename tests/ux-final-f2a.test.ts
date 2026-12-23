// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Window extends EventEmitter {
    static instances: Window[] = [];
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler: vi.fn(), send: vi.fn() });
    destroyed = false; visible = false;
    constructor(public options: unknown) { super(); Window.instances.push(this); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return true; }
    restore = vi.fn(); focus = vi.fn();
    show() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    getBounds() { return { x: 70, y: 90, width: 650, height: 550 }; }
  }
  return { BrowserWindow: Window, globalShortcut: {} };
});
const fx = vi.hoisted(() => ({ request: vi.fn(), update: vi.fn(), bootstrap: vi.fn(), create: vi.fn(), send: vi.fn(), sendBot: vi.fn(), createBot: vi.fn(), resetBot: vi.fn(), clear: vi.fn(), fragments: vi.fn(), disable: vi.fn(), toast: vi.fn(),
  cancel: vi.fn(), saveModel: vi.fn(), refreshModels: vi.fn(), updateThread: vi.fn(), refreshNode: vi.fn(), loadBotThreadDetail: vi.fn(async () => undefined),
  state: { nodes: { local: { config: {nodeId:"local",isLocal:true}, status:"online", snapshot:{entries:[{id:"agent",label:"Agent",installed:true,models:[{modelId:"m-1",name:"M1"}]}],projects:[{projectId:"p"}],bots:[{botId:"bot-1",name:"桌宠助理",mode:"persistent",enabled:true,entryId:"agent",activeThreadId:null as string | null}],threads:[] as {threadId:string;status:string}[],pendingApprovals:[] as {threadId:string}[]} } }, selected:{nodeId:"local",threadId:"t"}, items:[], botItemsByThread:{} as Record<string, unknown[]>, selectedWorkflowIdsByKey:{} as Record<string, string[]> } }));
vi.mock("../src/renderer/store/workbenchStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/store/workbenchStore")>();
  return {
    ...actual,
    governanceClient: () => ({ request: fx.request, updateSettings: fx.update, sendBotMessage: fx.sendBot, resetBot: fx.resetBot }),
    useWorkbench: (select: (s: unknown) => unknown) => select(fx.state),
    // R2 同步：SpotlightApp 现接入「开场白」双开关（OpeningDocsPopover / ThreadOpeningDocs），
    // 旧 mock 仅返回 { items: [] } 会导致 ThreadOpeningDocs 读取 state.whoami 报错；
    // 补充合法 startupContext / ctx / state 契约，兼容工作流与开场白两路 useNodeRead。
    useNodeRead: () => ({
      data: {
        items: [],
        startupContext: {
          docPath: "我是谁.md",
          label: "我是谁（精简版）",
          available: true,
          charCount: 4,
          content: "测试画像",
          fullContent: "测试画像",
          promptBlock: "测试画像",
          includesProjectCards: false,
          updatedAt: "2026-12-16T00:00:00Z",
          agentsMd: {
            docPath: "AGENTS.md",
            label: "全局协作约定（AGENTS.md）",
            available: true,
            charCount: 4,
            content: "协作约定",
            fullContent: "协作约定",
            promptBlock: "协作约定",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        },
        ctx: {
          docPath: "我是谁.md",
          label: "我是谁（精简版）",
          available: true,
          charCount: 4,
          content: "测试画像",
          fullContent: "测试画像",
          promptBlock: "测试画像",
          includesProjectCards: false,
          updatedAt: "2026-12-16T00:00:00Z",
          agentsMd: {
            docPath: "AGENTS.md",
            label: "全局协作约定（AGENTS.md）",
            available: true,
            charCount: 4,
            content: "协作约定",
            fullContent: "协作约定",
            promptBlock: "协作约定",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        },
        state: {
          threadId: "t",
          enabled: true,
          applied: false,
          firstTurnSent: false,
          whoami: { enabled: true, applied: false, attempted: false, available: true },
          agentsMd: { enabled: true, applied: false, attempted: false, available: true },
        },
        fetchSeq: 1,
      },
    }),
    errorLabel: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    bootstrap: fx.bootstrap,
    disableDesktopNotifications: fx.disable,
    createThread: fx.create,
    createBot: fx.createBot,
    resetBot: fx.resetBot,
    submitBotMessage: fx.sendBot,
    refreshNode: fx.refreshNode,
    loadBotThreadDetail: fx.loadBotThreadDetail,
    retainBotView: () => () => {},
    threadReadingPosition: () => undefined,
    saveThreadReadingPosition: () => {},
    subscribeVisibleTranscriptItems: () => () => {},
    draftDefaults: () => ({ entryId: "agent" }),
    sendMessageToNode: fx.send,
    queueMessageToNode: fx.send,
    steerMessageToNode: fx.send,
    cancelThread: fx.cancel,
    saveLastModelChoice: fx.saveModel,
    refreshModels: fx.refreshModels,
    updateThread: fx.updateThread,
  };
});
vi.mock("../src/renderer/store/composerEnhancements", () => ({
  clearComposerDraft: fx.clear,
  setComposerFragments: fx.fragments,
  getComposerEntry: () => ({}),
  setComposerBotPermission: vi.fn(),
  useComposerEnhancements: (sel: (s: { entries: Record<string, unknown> }) => unknown) => sel({ entries: {} }),
}));
vi.mock("../src/renderer/features/chat/ChatView", () => ({
  deriveThreadTitle: (text: string) => text.trim().split(/\r?\n/).find((l: string) => l.trim())?.trim().slice(0, 26) || "新对话",
  useImageDraft: () => ({
    entries: [],
    notice: "",
    add: vi.fn(),
    removeEntry: vi.fn(),
    setEntries: vi.fn(),
    setUploaded: vi.fn(),
    clearSubmitted: vi.fn(),
    clear: vi.fn(),
  }),
  DraftAttachmentChip: () => null,
  uploadAttachments: vi.fn(async () => []),
}));
vi.mock("../src/renderer/widgets/ChatCore/ChatComposer", () => ({ChatComposer: (p: any) => React.createElement("div", {}, p.above, p.workflowSlot, p.modelSlot ?? p.tools, p.permissionSlot, p.auxiliary,
  React.createElement("textarea", { value:p.value, onChange:()=>{}, onInput:(e:any)=>p.onChange(e.target.value) }),
  React.createElement("button", {disabled:p.locked || (p.running && p.stopReady === false),onClick:()=>p.running?p.onStop?.():p.onSend({queued:false})}, p.running ? "停止" : "发送")) }));
vi.mock("../src/renderer/widgets/ChatCore/ChatTranscript", () => ({ChatTranscript: () => null}));
vi.mock("../src/renderer/features/settings/SettingsPanel", () => ({SettingsPanel:()=>null}));
vi.mock("../src/renderer/features/capabilities/McpPanel", () => ({McpPanel:()=>null}));
vi.mock("sonner", () => ({toast:{info:fx.toast,warning:fx.toast,error:fx.toast}}));
import { BrowserWindow } from "electron";
import { TrustedWindows, shortcutController, defaultSpotlightShortcut, createSpotlight, transferToMain, readSpotlightBounds, saveSpotlightBounds } from "../src/main/spotlightWindow";
import { SpotlightApp, spotlightEscape } from "../src/renderer/SpotlightApp";
import { SpotlightSettings } from "../src/renderer/features/settings/SettingsView";
import { SafeSettingsSchema } from "../src/kernel/settingsManager";

const cleanups: (()=>void)[] = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(fn=>fn()); vi.clearAllMocks(); });
function dir() { const d = mkdtempSync(join(tmpdir(), "syn-f2a-")); cleanups.push(()=>rmSync(d,{recursive:true,force:true})); return d; }
function fakeWindow() { return new BrowserWindow({}); }
async function render(element: React.ReactElement) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div"); document.body.append(host); const root=createRoot(host);
  await act(async()=>root.render(element)); cleanups.push(()=>{act(()=>root.unmount());host.remove();}); return host;
}
async function click(host: HTMLElement, label:string) { const button=[...host.querySelectorAll("button")].find(b=>b.textContent===label)!; expect(button).toBeTruthy(); await act(async()=>button.click()); }

it("registered main/Spotlight main frames pass; strangers, subframes and destroyed windows fail; both have navigation guards",()=>{
  const registry = new TrustedWindows();
  for (const w of [fakeWindow(),fakeWindow()]) {
    registry.add(w);
    const event = {sender:w.webContents,senderFrame:w.webContents.mainFrame};
    expect(()=>registry.assert(event)).not.toThrow();
    expect(()=>registry.assert({...event,senderFrame:{} as never})).toThrow("无效的窗口");
    const preventDefault=vi.fn(); w.webContents.emit("will-navigate",{preventDefault});expect(preventDefault).toHaveBeenCalledOnce();
    expect(vi.mocked(w.webContents.setWindowOpenHandler).mock.calls[0][0]({} as never)).toEqual({action:"deny"});
    w.destroy(); expect(registry.windows.has(w)).toBe(false);expect(()=>registry.assert(event)).toThrow();
  }
  const stranger=fakeWindow();expect(()=>registry.assert({sender:stranger.webContents,senderFrame:stranger.webContents.mainFrame})).toThrow();
});
it("cross-platform defaults; false and thrown registration are nonfatal conflicts; disable/quit release only owned shortcuts",()=>{
  expect(defaultSpotlightShortcut("win32")).toBe("Ctrl+Alt+Space"); expect(defaultSpotlightShortcut("linux")).toBe("Ctrl+Alt+Space");expect(defaultSpotlightShortcut("darwin")).toBe("Alt+Space");
  const api={register:vi.fn().mockReturnValue(false),unregister:vi.fn()}; const c=shortcutController(api,"win32",()=>{});
  expect(c.configure(true)).toMatchObject({registered:false,conflict:true});
  api.register.mockImplementationOnce(()=>{throw Error("occupied");});expect(c.configure(true).conflict).toBe(true);
  api.register.mockReturnValue(true);expect(c.configure(true).registered).toBe(true);c.configure(false);expect(api.unregister).toHaveBeenCalledWith("Ctrl+Alt+Space");
  c.configure(true);c.release();expect(c.status().registered).toBe(false);expect(api.unregister).toHaveBeenCalledTimes(2);
  expect(readFileSync("src/main/main.ts","utf8")).toContain('app.on("will-quit", () => spotlightShortcut.release())');
});
it("bounds atomically saved as 0600, restored by new window, movement persists and toggle hides",async()=>{
  const d=dir(), bounds={x:10,y:20,width:640,height:540};saveSpotlightBounds(d,bounds);
  expect(readSpotlightBounds(d)).toEqual(bounds);expect(statSync(join(d,"spotlight-bounds.json")).mode&0o777).toBe(0o600);
  const load=vi.fn(async(w:BrowserWindow)=>{expect((w as any).options).toMatchObject(bounds);});const registry=new TrustedWindows();
  const controller=createSpotlight({dataDir:d,preload:"fixture",registry,load});await controller.toggle();
  const w=[...registry.windows][0];w.emit("move");expect(readSpotlightBounds(d)).toEqual(w.getBounds());expect(readdirSync(d)).toEqual(["spotlight-bounds.json"]);
  expect(w.isVisible()).toBe(true);await controller.toggle();expect(w.isVisible()).toBe(false);await controller.toggle();controller.hide();expect(w.isVisible()).toBe(false);
});
it("Esc hides except during IME composition",()=>{
  const hide=vi.fn();spotlightEscape(new KeyboardEvent("keydown",{key:"Escape",isComposing:true}),hide);expect(hide).not.toHaveBeenCalled();
  spotlightEscape(new KeyboardEvent("keydown",{key:"Escape"}),hide);expect(hide).toHaveBeenCalledOnce();
});
it.each([false,true])("transfer recreates missing/destroyed Mac main window (%s), focuses and opens exact conversation",async(destroyed)=>{
  let main: BrowserWindow|null=destroyed?fakeWindow():null;main?.destroy();const open=vi.fn(async()=>{main=fakeWindow();});
  await transferToMain(()=>main,open,{nodeId:"local",threadId:"t"});expect(open).toHaveBeenCalledOnce();expect(main!.isVisible()).toBe(true);
  expect(main!.webContents.send).toHaveBeenCalledWith("syn:notification-click",{nodeId:"local",threadId:"t"});expect(main!.focus).toHaveBeenCalled();
});
it("Settings renders registration conflict, and settings schema accepts persisted fields",async()=>{
  window.synDesktop={spotlightStatus:async()=>({enabled:true,registered:false,conflict:true,accelerator:"Alt+Space"})} as never;
  const host=await render(React.createElement(SpotlightSettings,{nodeId:"local"}));expect(host.textContent).toContain("快捷键冲突");expect(host.textContent).toContain("请换一个组合键");
  expect(SafeSettingsSchema.parse({spotlightEnabled:false,spotlightShortcut:"Ctrl+Alt+Space"})).toEqual({spotlightEnabled:false,spotlightShortcut:"Ctrl+Alt+Space"});
});
it("renderer removes Readwise capsule without console errors; clipboard is click-only; transfer clears draft and capsules",async()=>{
  fx.request.mockRejectedValue(Error("offline"));fx.bootstrap.mockResolvedValue(undefined);fx.sendBot.mockResolvedValue({threadId:"t",runId:"r-1"});fx.send.mockResolvedValue(undefined);
  fx.state.nodes.local.snapshot.bots[0].activeThreadId = null;
  const error=vi.spyOn(console,"error").mockImplementation(()=>{});cleanups.push(()=>error.mockRestore());
  const clipboard=vi.fn().mockResolvedValue({text:"clipboard quote"}), transfer=vi.fn().mockResolvedValue(undefined), hide=vi.fn().mockResolvedValue(undefined);
  window.synDesktop={readSpotlightClipboard:clipboard,transferSpotlight:transfer,hideSpotlight:hide} as never;
  const host=await render(React.createElement(SpotlightApp));
  expect(host.querySelector('[data-testid="unified-model-picker-trigger"]')).toBeTruthy();
  expect([...host.querySelectorAll("button")].find(b=>b.textContent==="Readwise 最近高亮")).toBeUndefined();
  expect(host.textContent).not.toContain("Readwise 暂不可用");expect(clipboard).not.toHaveBeenCalled();
  await click(host,"引用剪贴板");expect(host.textContent).toContain("clipboard quote");await click(host,"发送");expect(fx.sendBot).toHaveBeenCalledWith("local","bot-1",expect.objectContaining({text:expect.stringContaining("clipboard quote")}));
  expect(fx.create).not.toHaveBeenCalled();
  fx.state.nodes.local.snapshot.bots[0].activeThreadId = "t";
  fx.state.nodes.local.snapshot.threads = [{ threadId: "t", status: "idle" }];
  cleanups.push(() => { fx.state.nodes.local.snapshot.bots[0].activeThreadId = null; fx.state.nodes.local.snapshot.threads = []; });
  await click(host,"引用剪贴板");
  await act(async()=>{const input=host.querySelector("textarea")!;input.value="unsent draft";input.dispatchEvent(new Event("input",{bubbles:true}));});
  expect(host.querySelector("textarea")!.value).toBe("unsent draft");
  await click(host,"转入主窗口");expect(transfer).toHaveBeenCalledWith({nodeId:"local",threadId:"t"});expect(host.textContent).not.toContain("clipboard quote");expect(host.querySelector("textarea")!.value).toBe("");expect(fx.clear).toHaveBeenCalled();expect(fx.fragments).toHaveBeenCalledWith(expect.any(String),[]);
  await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})));expect(hide).toHaveBeenCalledOnce();expect(error).not.toHaveBeenCalled();
});
it("renderer has no direct Hub port or forbidden browser/permission access; single Vite entry dispatches",()=>{
  function scan(d:string):string[] {return readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?scan(join(d,e.name)):/\.(tsx?|html)$/.test(e.name)?[join(d,e.name)]:[]);}
  expect(scan("src/renderer").filter(p=>readFileSync(p,"utf8").includes("3450"))).toEqual([]);
  const source=readFileSync("src/renderer/SpotlightApp.tsx","utf8");expect(source).not.toMatch(/AppleScript|osascript|accessibility|activeTab/);
  expect(readFileSync("src/renderer/main.tsx","utf8")).toContain('get("window") === "spotlight"');
});

it("clipboard content is inserted only after an explicit click and never sent automatically",async()=>{
  fx.request.mockRejectedValue(Error("offline"));fx.bootstrap.mockResolvedValue(undefined);
  const secret="sk-"+"fixture".repeat(5);
  window.synDesktop={readSpotlightClipboard:async()=>({text:secret})} as never;
  const host=await render(React.createElement(SpotlightApp));await click(host,"引用剪贴板");
  expect(host.textContent).toContain(secret.slice(0,35));expect(fx.send).not.toHaveBeenCalled();
});
it("disabling while Spotlight loads keeps it hidden",async()=>{
  let finish!:()=>void;const load=()=>new Promise<void>(resolve=>{finish=resolve;});const registry=new TrustedWindows();
  const controller=createSpotlight({dataDir:dir(),preload:"fixture",registry,load});const opening=controller.toggle();controller.hide();finish();await opening;
  expect([...registry.windows][0].isVisible()).toBe(false);
});


it.each(["running", "waiting_approval", "pending"])("Spotlight locks %s and transfers approvals to main", async status => {
  fx.request.mockRejectedValue(Error("offline")); fx.bootstrap.mockResolvedValue(undefined);
  fx.sendBot.mockResolvedValue({threadId:"t",runId:"r-1"});fx.send.mockResolvedValue(undefined);
  const transfer=vi.fn().mockResolvedValue(undefined);
  window.synDesktop={readSpotlightClipboard:async()=>({text:"hello"}),transferSpotlight:transfer} as never;
  const snap=fx.state.nodes.local.snapshot;
  snap.bots[0].activeThreadId=null;
  snap.threads=[];snap.pendingApprovals=[];
  cleanups.push(()=>{snap.bots[0].activeThreadId=null;snap.threads=[];snap.pendingApprovals=[];});
  const host=await render(React.createElement(SpotlightApp));
  expect(fx.disable).toHaveBeenCalledOnce();
  await click(host,"引用剪贴板");await click(host,"发送");
  snap.bots[0].activeThreadId="t";
  snap.threads=[{threadId:"t",status:status==="pending"?"idle":status}];
  if(status==="pending") snap.pendingApprovals=[{threadId:"t"}];
  await click(host,"引用剪贴板"); // State update projects the latest snapshot.
  if(status==="running") {
    const stop=[...host.querySelectorAll("button")].find(b=>b.textContent==="停止")!;
    expect(stop.disabled).toBe(false);await act(async()=>stop.click());expect(fx.cancel).toHaveBeenCalledWith("t","local");
    expect(host.textContent).toContain("运行中…");
  } else {
    const send=[...host.querySelectorAll("button")].find(b=>b.textContent==="发送")!;
    expect(send.disabled).toBe(true);await act(async()=>send.click());expect(fx.sendBot).toHaveBeenCalledOnce();
    await click(host,"需要审批 · 转入主窗口处理");expect(transfer).toHaveBeenCalledWith({nodeId:"local",threadId:"t"});
  }
});
it.each([false,true])("real store notification switch suppresses both delivery and legacy events (focused=%s)",async focused=>{
  const store=await vi.importActual<typeof import("../src/renderer/store/workbenchStore")>("../src/renderer/store/workbenchStore");
  const {KernelSnapshot}=await import("../src/shared/protocol");
  const snap=KernelSnapshot.parse({epoch:"test",seq:1,machine:{machineId:"test",displayName:"test",hostname:"test",osKind:"linux"},entries:[],projects:[],threads:[],pendingApprovals:[],touchedFilesByThread:{},settings:{notifications:{desktop:true,onComplete:true,onApproval:true,onError:true}}});
  const focus=vi.spyOn(document,"hasFocus").mockReturnValue(focused);cleanups.push(()=>{focus.mockRestore();store.enableDesktopNotifications();});
  const notify=vi.fn().mockResolvedValue(undefined);window.synDesktop={notifyUser:notify} as never;
  localStorage.removeItem("syn-muted");
  store.useWorkbench.setState({nodes:{n:{config:{nodeId:"n",label:"n",baseUrl:"http://127.0.0.1:9",token:"fixture",isLocal:false},status:"online",snapshot:snap}},selected:undefined});
  const events = [
    {type:"notification-delivery",delivery:{cursor:focused?201:101,createdAt:1,eventType:"turn.completed",source:"test",level:"info",title:"done",body:"done",payload:{kind:"turn_completed",threadId:"t"}}},
    {type:"notification-created",notification:{notificationId:"n",threadId:"t",title:"legacy",message:"legacy",level:"info",resolved:false,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z"}},
  ] as const;
  store.disableDesktopNotifications();
  for(const event of events) store.applyWorkbenchEvent("n",event);
  expect(notify).not.toHaveBeenCalled();expect(fx.toast).not.toHaveBeenCalled();
  store.enableDesktopNotifications();
  for(const event of events) {
    notify.mockClear();fx.toast.mockClear();store.applyWorkbenchEvent("n",event);
    expect(focused?fx.toast:notify).toHaveBeenCalledOnce();expect(focused?notify:fx.toast).not.toHaveBeenCalled();
  }
});
