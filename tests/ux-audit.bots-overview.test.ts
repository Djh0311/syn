// @vitest-environment happy-dom
import { ensureTestStorage } from "./testStorage";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as store from "../src/renderer/store/workbenchStore";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { MorningBriefingView } from "../src/renderer/features/memory/morning/MorningBriefingView";
import { KernelSnapshot, type MorningReport } from "../src/shared/protocol";

const time = new Date().toISOString();
const bot = (botId: string, name: string) => ({botId,name,entryId:"agent",mode:"persistent" as const,recipeFile:"recipe.md",allowedCommands:[],
  maxNativeCompacts:2,nativeCompactCount:0,compactTriggerRatio:0.6,postCompactRolloverRatio:0.58,fallbackRolloverRatio:0.65,
  status:"idle" as const,createdAt:time,updatedAt:time});
function snapshot(bots: KernelSnapshot["bots"] = [bot("b1","总控助理")], schedules: unknown[] = []) {
  return KernelSnapshot.parse({epoch:"epoch",seq:1,machine:{machineId:"m",displayName:"M",hostname:"m",osKind:"linux"},
    entries:[],projects:[{projectId:"p",machineId:"m",name:"项目甲",cwd:"/tmp/p",isSystem:false,createdAt:time,updatedAt:time}],
    pendingApprovals:[],touchedFilesByThread:{},threads:[],bots,schedules});
}
const config = (nodeId: string, label: string) => ({nodeId,label,baseUrl:"http://localhost",isLocal:true,token:"fixture"});
const online = (nodeId: string, label: string, snap = snapshot()) => ({config:config(nodeId,label),snapshot:snap,status:"online" as const});

let root: Root, previous: ReturnType<typeof store.useWorkbench.getState>["nodes"];
beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="test"></div>';
  root = createRoot(document.querySelector("#test")!);
  previous = store.useWorkbench.getState().nodes;
});
afterEach(() => {
  act(() => root.unmount());
  act(() => store.useWorkbench.setState({nodes:previous}));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (element: ReactNode) => act(() => root.render(element));
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent === text);
const click = async (element: Element | undefined) => { expect(element).toBeTruthy(); await act(async () => (element as HTMLElement).click()); };

it("distinguishes a disabled assistant from a still running turn and older active assistants", () => {
  const off = { ...bot("off","队列检查"), enabled:false };
  const set = (status:"running"|"idle"|"error") => store.useWorkbench.setState({ nodes:{ a:online("a","本机",snapshot([{...off,status},bot("old","旧助手")])) } });
  set("idle");
  render(h(BotSidebarPane,{mac:false,onSelectBot:vi.fn(),onSelectSchedule:vi.fn()}));
  const state = (id:string) => document.querySelector('[data-bot-row="' + id + '"] [data-bot-row-meta]')?.textContent;
  const rowText = (id:string) => document.querySelector('[data-bot-row="' + id + '"]')?.textContent ?? "";
  // [旧预期：禁用助手第一行 [data-bot-row-meta] 重复显示紧凑标 "已停" → 新预期：去掉第一行重复的 "已停" 标，仅在第二行清晰显示 "已停用"，运行中仍在 meta 显示 "运行" → 依据：第 1 批纠偏重构（BotSidebarPane.tsx）]
  expect(state("off")).not.toContain("已停");
  expect(rowText("off")).toContain("已停用");
  expect(rowText("old")).not.toContain("已停用");
  act(()=> { set("error"); });
  expect(state("off")).not.toContain("已停");
  expect(rowText("off")).toContain("已停用");
  expect(document.querySelector('[data-bot-row="off"] [data-bot-row-meta] .text-destructive')).toBeNull();
  act(()=> { set("running"); });
  expect(state("off")).toContain("运行");
});

it("deleting a bot moves it directly to trash without a redundant confirm modal", async () => {
  store.useWorkbench.setState({nodes:{a:online("a","本机")}});
  const remove = vi.spyOn(store,"deleteBot").mockResolvedValue(undefined as never);
  render(h(BotSidebarPane,{mac:false,onSelectBot:vi.fn(),onSelectSchedule:vi.fn()}));
  await click(document.querySelector('[aria-label="删除助手 总控助理"]') ?? undefined);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(remove).toHaveBeenCalledWith("a","b1");
  expect(document.querySelector("select,datalist")).toBeNull();
});

it("deleting a schedule moves it directly to trash without a redundant confirm modal", async () => {
  const job = {scheduleId:"s",name:"每日检查",projectId:"p",entryId:"agent",cron:"0 8 * * *",prompt:"x",autoArchiveOnSuccess:true,enabled:true,createdAt:time,updatedAt:time};
  store.useWorkbench.setState({nodes:{a:online("a","本机",snapshot([],[job]))}});
  const remove = vi.spyOn(store,"deleteSchedule").mockResolvedValue(undefined as never);
  render(h(ScheduleSidebarPane,{mac:false,onSelectSchedule:vi.fn()}));
  await click(document.querySelector('[aria-label="删除定时任务 每日检查"]') ?? undefined);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(remove).toHaveBeenCalledWith("a","s");
});

it("hides machine names on a single machine and shows them once there are two", () => {
  store.useWorkbench.setState({nodes:{a:online("a","工作站甲")}});
  render(h(BotSidebarPane,{mac:false,onSelectBot:vi.fn(),onSelectSchedule:vi.fn()}));
  // [旧预期：多机时显示完整节点名 "工作站甲"/"工作站乙" → 新预期：单机隐藏设备标，多机经 formatProjectDeviceShortLabel 输出紧凑短标 "Linux" → 依据：W4-B 老板 14:04 拍板]
  expect(document.body.textContent).not.toContain("工作站甲");
  expect(document.querySelector('[data-bot-row="b1"] [data-bot-row-meta]')?.textContent).not.toContain("Linux");
  act(() => store.useWorkbench.setState({nodes:{a:online("a","工作站甲"),b:online("b","工作站乙",snapshot([bot("b2","助手乙")]))}}));
  expect(document.querySelector('[data-bot-row="b1"] [data-bot-row-meta]')?.textContent).toContain("Linux");
  expect(document.querySelector('[data-bot-row="b2"] [data-bot-row-meta]')?.textContent).toContain("Linux");
});

it("shows empty states instead of empty grids when there are no bots or schedules", () => {
  store.useWorkbench.setState({nodes:{a:online("a","本机",snapshot([]))}});
  render(h(BotSidebarPane,{mac:false,onSelectBot:vi.fn(),onSelectSchedule:vi.fn()}));
  expect(document.body.textContent).toContain("还没有助手");
  expect(document.body.textContent).not.toContain("持续陪伴型 ·");
});

it("the assistant panel skips the switcher for one bot, focuses its input and folds away on Escape", async () => {
  store.useWorkbench.setState({nodes:{a:online("a","本机")}});
  const close = vi.fn();
  render(h(BotShortcut,{open:true,setOpen:vi.fn(),onClose:close,openFull:vi.fn()}));
  expect(document.querySelector('[aria-label="切换机器人"]')).toBeNull();
  const field = document.querySelector<HTMLInputElement>('[aria-label="给机器人发消息"]')!;
  expect(document.activeElement).toBe(field);
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})); });
  expect(close).toHaveBeenCalledOnce();
});

it("does not steal focus from a field the user is typing in when the panel opens", () => {
  store.useWorkbench.setState({nodes:{a:online("a","本机")}});
  const other = document.body.appendChild(document.createElement("textarea"));
  other.focus();
  render(h(BotShortcut,{open:true,setOpen:vi.fn(),openFull:vi.fn()}));
  expect(document.activeElement).toBe(other);
  other.remove();
});

it("the todo inbox shows a calm empty state when there are no exceptions", () => {
  store.useWorkbench.setState({nodes:{a:online("a","本机")}});
  render(h(TodoInboxView,{nodeId:"a",openThread:vi.fn(),openMemory:vi.fn(),openOps:vi.fn(),openRenewals:vi.fn(),openView:vi.fn(),openUsage:vi.fn(),
    inbox:{revision:"rev-0",generatedAt:new Date().toISOString(),nodeId:"a",items:[],counts:{total:0,blocked:0,decisions:0,reminders:0,critical:0,warn:0,info:0},sourceErrors:[]}}));
  expect(document.body.textContent).toContain("当前没有异常或阻塞");
});

it("the morning report hides toggles that would open nothing", () => {
  const report: MorningReport = {date:"2026-11-25",relPath:null,summaryLines:[],changes:[],pendingDecisions:[]};
  render(h(MorningBriefingView,{nodeId:"n",report,reload:vi.fn()}));
  // [旧预期 → 新预期 → 依据：v0.3.25 晨报重构]
  // 旧预期：隐藏 morning-briefing-toggle-details 并显示「今天没有卡住等你拍板的事」
  // 新预期：0 变动与 0 缺口时隐藏报头胶囊（morning-memory-changes-pill / morning-missing-sources-pill），安静日卡片显示「今早一切平稳，无需你亲自拍板」
  expect(document.querySelector('[data-testid="morning-memory-changes-pill"]')).toBeNull();
  expect(document.querySelector('[data-testid="morning-missing-sources-pill"]')).toBeNull();
  expect(document.querySelector('[data-testid="morning-quiet-day-card"]')?.textContent).toContain("今早一切平稳，无需你亲自拍板");
});
