// @vitest-environment happy-dom
import { ensureTestStorage } from "./testStorage";
import { act, createElement as h, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SelectMenu, Modal } from "../src/renderer/ui";
import {
  buildCronExpression,
  parseCronToScheduleUi,
  describeScheduleUi,
  ScheduleFrequencyPicker,
} from "../src/renderer/features/bots/BotsView";
import { sortedUsageRows, sortedProjects, mergeUsageSummaries } from "../src/renderer/features/usage/UsageCharts";
import { ContextBadge } from "../src/renderer/features/chat/ChatView";
import { TodoInboxView } from "../src/renderer/features/todo/UnifiedInboxPane";
import { ErrorBoundary } from "../src/renderer/ui/ErrorBoundary";
import { StartupContextPayload, LedgerItem } from "../src/shared/protocol";

let root: Root;
beforeEach(() => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="test"></div>';
  vi.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockReturnValue(new DOMRect(16,16,120,24));
  root = createRoot(document.querySelector("#test")!);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const render = (element: ReactNode) => act(() => root.render(element));
const click = (element: Element) => act(() => (element as HTMLElement).click());
const key = (element: Element, value: string) =>
  act(() => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
  });
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(text))!;
function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("portals a searchable grouped list, skips disabled choices, commits form data and closes one layer at a time", () => {
  const change = vi.fn(),
    close = vi.fn();
  function Form() {
    const [v, set] = useState("a");
    return h(Modal, {
      open: true,
      title: "表单",
      onClose: close,
      children: h(
        "form",
        {},
        h(SelectMenu, {
          name: "model",
          ariaLabel: "模型",
          value: v,
          onChange: (s) => {
            change(s);
            set(s);
          },
          searchable: true,
          options: [
            { value: "a", label: "甲", group: "内置" },
            { value: "b", label: "乙", group: "内置", disabled: true },
            { value: "c", label: "丙", description: "轻量", searchText: "small", group: "其他" },
          ],
        }),
      ),
    });
  }
  render(h(Form));
  const trigger = document.querySelector('[role="combobox"]')!;
  click(trigger);
  const list = document.querySelector('[role="listbox"]')!;
  expect(list.closest("form")).toBeNull();
  expect(list.textContent).toContain("内置");
  click(list.querySelector('[aria-disabled="true"]')!);
  expect(change).not.toHaveBeenCalled();
  key(document.activeElement!, "ArrowDown");
  key(document.activeElement!, "Enter");
  expect(change).toHaveBeenCalledWith("c");
  expect(new FormData(document.querySelector("form")!).get("model")).toBe("c");
  click(trigger);
  input(document.activeElement as HTMLInputElement, "SMALL");
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  expect(document.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("true");
  key(document.activeElement!, "Escape");
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  key(trigger, "Escape");
  expect(close).toHaveBeenCalledOnce();
});
it.each([
  ["0 8 * * *", "每天 08:00"],
  ["15 9 * * 1,4,0", "每周一、四、日 09:15"],
  ["7 */3 * * *", "每隔 3 小时的第 7 分钟"],
  ["*/20 * * * *", "每隔 20 分钟"],
  ["0 0 1 * *", "按自定义规则"],
])("preserves schedule %s", (cron, description) => {
  const ui = parseCronToScheduleUi(cron);
  expect(buildCronExpression(ui)).toBe(cron);
  expect(describeScheduleUi(ui)).toBe(description);
  render(h(ScheduleFrequencyPicker, { initial: cron }));
  // [旧预期: 折叠 <details> 原始 cron 输入框 → 新预期: 隐藏 [name="cron"] 输入框保值且移除冗余 <details> → 依据: v0.3.19 L3-07]
  expect(document.querySelector<HTMLInputElement>('[name="cron"]')?.value).toBe(cron);
  expect(document.querySelector("details")).toBeNull();
});
it("orders providers, models and projects by the selected unit and keeps newest dates first", () => {
  const data = mergeUsageSummaries([], "7d").overview;
  Object.assign(data.providers[0], { estimatedUsd: 5, totalTokens: 1 });
  Object.assign(data.providers[1], { estimatedUsd: 1, totalTokens: 8 });
  data.byModel = data.providers.map((p) => ({ ...p, model: p.provider }));
  data.byDate = ["01", "03", "02"].map((label) => ({ label, estimatedUsd: 0, totalTokens: 0, pct: 0 }));
  const projects = [...data.providers].reverse().map((p) => ({
    machineId: "a",
    machineLabel: "a",
    projectId: p.provider,
    name: p.name,
    unassigned: p.provider === "claude",
    detail: { ...data, totals: { ...data.totals, ...p } },
    sparkline: [],
  }));
  for (const m of ["usd", "tokens"] as const) {
    const order = m === "usd" ? ["codex", "agy"] : ["agy", "codex"];
    const rows = sortedUsageRows(data, m);
    expect(rows.providers.slice(0, 2).map((r) => r.provider)).toEqual(order);
    expect(rows.byModel.slice(0, 2).map((r) => r.model)).toEqual(order);
    expect(rows.byDate.map((r) => r.label)).toEqual(["03", "02", "01"]);
    expect(sortedProjects(projects, m).map((p) => p.projectId)).toEqual([...order, "lenny", "claude"]);
  }
});
it("opens the profile from either capsule and toggles independently", () => {
  const ctx = StartupContextPayload.parse({
    docPath: "我是谁.md",
    label: "我是谁（精简版）",
    charCount: 2,
    content: "原文",
    fullContent: "完整",
    verificationHint: "提示",
    promptBlock: "原文",
    includesProjectCards: false,
    updatedAt: new Date().toISOString(),
  });
  // 需求变更（开场白下拉双开关）：旧预期为独立胶囊文案「将带入/未带入记忆」+ 外露 context-badge-toggle 总开关 →
  // 新预期统一为「开场白」下拉触发器（无外露总开关），点击展开面板后可独立预览「我是谁」并切换 opening-switch-whoami。
  function Badge() {
    const [enabled, set] = useState(true);
    return h(ContextBadge, { ctx, enabled, busy: false, toggle: async () => set((v) => !v) });
  }
  render(h(Badge));
  const trigger = document.querySelector('[data-testid="opening-docs-trigger"]')!;
  expect(trigger.textContent).toContain("开场白");
  expect(document.querySelector('[data-testid="context-badge-toggle"]')).toBeNull();
  for (const enabled of [true, false]) {
    click(trigger);
    const dialog = document.querySelector('[role="dialog"][aria-label="开场白"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain(enabled ? "将带入" : "已关闭");
    const previewBtn = dialog.querySelector('[data-testid="opening-preview-whoami"]')!;
    if (previewBtn.getAttribute("aria-expanded") !== "true") click(previewBtn);
    expect(dialog.textContent).toContain("原文");
    const toggle = dialog.querySelector('[data-testid="opening-switch-whoami"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
    expect(toggle.getAttribute("aria-label")).toBe(enabled ? "关闭「我是谁」开场白" : "开启「我是谁」开场白");
    click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe(String(!enabled));
    key(document.body, "Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  }
});
it("filters TodoInboxView groups without duplicate items", () => {
  const at = new Date().toISOString();
  const items = Array.from({ length: 4 }, (_, i) =>
    LedgerItem.parse({
      itemId: "i" + i,
      number: i + 1,
      title: "事项" + i,
      detail: "",
      projectName: i % 2 ? "甲" : "乙",
      category: "awaiting_user",
      decisionStatus: "user_confirmed",
      deliveryStatus: "not_started",
      overviewStatus: "unhandled",
      originAuthor: "ai",
      authorEvidence: { verified: false, note: "记录" },
      sources: [{ threadId: "总览.md", role: "overview_md", author: "user", quote: "事项" + i, coverageStatus: "full" }],
      deliveryEvidence: { artifacts: [], rejectionNotes: [] },
      createdAt: at,
      updatedAt: at,
    }),
  );
  render(
    h(TodoInboxView, {
      nodeId: "home",
      nodes: [{ config: { nodeId: "home", label: "本机", baseUrl: "http://localhost", token: "", isLocal: true }, status: "online" } as never],
      openThread: vi.fn(),
      openMemory: vi.fn(),
      openOps: vi.fn(),
      openRenewals: vi.fn(),
      openView: vi.fn(),
      openUsage: vi.fn(),
      inbox: {
        revision: "rev-1",
        generatedAt: at,
        nodeId: "home",
        sourceErrors: [],
        counts: { total: items.length, blocked: 0, decisions: items.length, reminders: 0, critical: 0, warn: items.length, info: 0 },
        items: items.map((ledgerItem) => ({
          id: `overview-decision:${ledgerItem.itemId}`,
          group: "decisions" as const,
          sourceKind: "overview_decision" as const,
          sourceLabel: "总览",
          severity: "warn" as const,
          title: ledgerItem.title,
          summary: ledgerItem.projectName,
          nodeId: "home",
          timestamp: ledgerItem.updatedAt ?? at,
          payload: { kind: "overview_decision", ledgerItem },
        })),
      },
    }),
  );
  expect(document.body.textContent).toContain("全部 (4)");
  click(button("等你定 (4)"));
  expect(document.body.textContent).toContain("事项0");
  click(button("卡住了 (0)"));
  expect(document.body.textContent).toContain("当前筛选下没有待办项");
});
it("logs render failures and retries the subtree", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = false;
  function Child() {
    if (fail) throw new Error("fixture");
    return "工作台";
  }
  const draw = () => render(h(ErrorBoundary, { children: h(Child) }));
  draw();
  expect(document.body.textContent).toContain("工作台");
  fail = true;
  draw();
  expect(document.querySelector('[role="alert"]')).toBeTruthy();
  expect(log).toHaveBeenCalledWith("[Syn ErrorBoundary]", expect.any(Error), expect.anything());
  fail = false;
  click(button("重新尝试渲染"));
  expect(document.body.textContent).toContain("工作台");
});
it("has no native select or datalist anywhere in the renderer", () => {
  const dir = "src/renderer";
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  expect(
    files.filter((f) => /<select|<datalist/.test(readFileSync(join(f.parentPath, f.name), "utf8"))).map((f) => f.name),
  ).toEqual([]);
});

it("keeps successful tool registrations disabled when retrying a partial batch", async () => {
  const store = await import("../src/renderer/store/workbenchStore");
  const { ToolboxView } = await import("../src/renderer/features/capabilities/ToolboxView");
  const id = "discovery-test",
    previous = store.useWorkbench.getState().nodes;
  store.useWorkbench.setState({
    nodes: {
      [id]: {
        config: { nodeId: id, label: "本机", baseUrl: "http://localhost", token: "fixture", isLocal: true },
        status: "online",
      },
    },
  });
  const scan = vi.spyOn(store, "discoverTools").mockResolvedValue(
    ["one", "two", "existing"].map((name) => ({
      candidateId: name,
      name,
      purpose: "报表",
      kind: "oneshot",
      command: name,
      cwd: "/tmp",
      source: "kb",
      sourceDetail: "说明",
      alreadyRegistered: name === "existing",
    })),
  );
  const register = vi.spyOn(store, "createTool").mockImplementation(async () => {
    throw Error("fixture");
  });
  // The UI only needs the acknowledgement to mark a candidate as registered.
  register.mockResolvedValueOnce({ toolId: "one" } as Awaited<ReturnType<typeof store.createTool>>);
  try {
    render(h(ToolboxView, { openChat: vi.fn() }));
    await act(async () => button("自动发现").click());
    expect(scan).toHaveBeenCalledWith(id, expect.anything());
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes().map((c) => c.disabled)).toEqual([false, false, true]);
    click(boxes()[0]);
    click(boxes()[1]);
    await act(async () => button("添加所选 (2)").click());
    expect(boxes().map((c) => c.disabled)).toEqual([true, false, true]);
    expect(button("添加所选 (1)")).toBeTruthy();
    register.mockResolvedValueOnce({ toolId: "two" } as Awaited<ReturnType<typeof store.createTool>>);
    await act(async () => button("添加所选 (1)").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(register.mock.calls.map(([node, body]) => [node, body.name])).toEqual([
      [id, "one"],
      [id, "two"],
      [id, "two"],
    ]);
  } finally {
    act(() => store.useWorkbench.setState({ nodes: previous }));
  }
});

it("probes each online empty entry once and drops a draft model removed by a gateway broadcast", async () => {
  const store = await import("../src/renderer/store/workbenchStore");
  const { ChatView } = await import("../src/renderer/features/chat/ChatView");
  const { KernelSnapshot } = await import("../src/shared/protocol");
  const id = "catalog-test",
    previous = store.useWorkbench.getState().nodes,
    at = new Date().toISOString();
  const entry = {
    id: "lenny",
    label: "Lenny",
    managedCatalog: true,
    command: "lenny",
    installed: true,
    capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
    models: [],
  };
  const snapshot = KernelSnapshot.parse({
    machine: { machineId: id, displayName: id, hostname: id, osKind: "linux" },
    epoch: "test",
    seq: 1,
    projects: [],
    entries: [entry],
    pendingApprovals: [],
    touchedFilesByThread: {},
    threads: [
      {
        threadId: "t",
        entryId: entry.id,
        projectId: "p",
        originKind: "schedule",
        title: "聊天",
        status: "idle",
        archived: false,
        createdAt: at,
        updatedAt: at,
        lastActivityAt: at,
      },
    ],
  });
  const probe = vi.spyOn(store, "refreshModels").mockResolvedValue(undefined);
  store.useWorkbench.setState({
    nodes: {
      [id]: {
        config: { nodeId: id, label: "本机", baseUrl: "http://localhost", token: "fixture", isLocal: true },
        status: "online",
        snapshot,
      },
    },
  });
  function Connected() {
    const node = store.useWorkbench((s) => s.nodes[id]);
    return node ? h(ChatView, { node, thread: snapshot.threads[0], drawer: true, toggleDrawer: vi.fn() }) : null;
  }
  try {
    render(h(Connected));
    expect(probe).toHaveBeenCalledWith(id, "lenny");
    const broadcast = (models: { modelId: string; name: string; group?: string }[]) =>
      act(() => store.applyWorkbenchEvent(id, { type: "entries-updated", entries: [{ ...entry, models, defaultModelId: models[0]?.modelId }] }));
    broadcast([{ modelId: "a", name: "模型 A", group:"OpenAI" }]);
    const trigger = document.querySelector('[role="combobox"][aria-label="模型"]')!;
    click(trigger);
    click([...document.querySelectorAll('[role="option"]')].find((el) => el.textContent.includes("模型 A"))!);
    expect(trigger.textContent).toBe("模型 A");
    broadcast([]);
    expect(trigger.textContent).toBe("暂无可用模型");
    click(trigger);
    expect(document.querySelector('[role="listbox"]')?.textContent).not.toContain("模型 A");
    broadcast([{ modelId: "a", name: "模型 A", group:"OpenAI" }]);
    const menu=document.querySelector('[role="listbox"]')!;
    expect(menu.textContent).toContain("OpenAI");
    expect([...menu.querySelectorAll('[role="option"]')].find(o=>o.textContent.includes("模型 A"))?.textContent).toContain("默认");
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {
    act(() => store.useWorkbench.setState({ nodes: previous }));
  }
});

it("restores and toggles the shared right panel across pages and shortcuts", async () => {
  const { App } = await import("../src/renderer/App");
  const store = await import("../src/renderer/store/workbenchStore");
  vi.spyOn(store, "bootstrap").mockResolvedValue(undefined);
  const node=await workbenchNode(), old=store.useWorkbench.getState().nodes;
  store.useWorkbench.setState({nodes:{fixture:node}});
  localStorage.setItem("syn-right-panel", "false");
  localStorage.setItem("syn-ui:right-mode", JSON.stringify("bot"));
  render(h(App));
  const rightBody = () => document.querySelector<HTMLElement>('[data-testid="right-panel-body"]');
  const shortcut = (modifier: "ctrlKey" | "metaKey") =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", [modifier]: true, cancelable: true }));
    });
  expect(rightBody()?.hidden).toBe(true);
  expect(document.querySelector('[data-testid="floating-action-card"]')).toBeTruthy();
  expect(document.querySelector('[data-testid="floating-quota-rings"]')).toBeTruthy();
  shortcut("ctrlKey");
  expect(rightBody()?.hidden).toBe(false);
  expect(localStorage.getItem("syn-right-panel")).toBe("true");
  expect(rightBody()?.querySelector('[aria-label="机器人常驻面板"]')).toBeTruthy();
  click(document.querySelector('[aria-label="切换机器人"]')!);
  click([...document.querySelectorAll('[role="option"]')].find(e=>e.textContent.includes("乙"))!);
  input(document.querySelector<HTMLTextAreaElement>('[aria-label="给机器人发消息"]')!,"未发送草稿");
  shortcut("metaKey");
  expect(rightBody()?.hidden).toBe(true);
  shortcut("ctrlKey");
  expect(rightBody()?.hidden).toBe(false);
  expect(document.querySelector<HTMLInputElement>('[aria-label="给机器人发消息"]')!.value).toBe("未发送草稿");
  expect(document.querySelector('[aria-label="切换机器人"]')?.textContent).toContain("乙");
  // Switching to a non-chat page hides the chat-only right dock cleanly
  click(document.querySelector('button[aria-label="资源"]')!);
  expect(document.querySelector<HTMLElement>('#work-panel')?.hidden).toBe(true);
  act(()=>store.useWorkbench.setState({nodes:old}));
  localStorage.clear();
});

it("anchors above a low trigger, repositions on scroll and closes on outside clicks", () => {
  render(
    h(SelectMenu, {
      ariaLabel: "方向",
      side: "auto",
      align: "end",
      value: "one",
      onChange: vi.fn(),
      options: [{ value: "one", label: "一" }],
    }),
  );
  const trigger = document.querySelector<HTMLElement>('[aria-label="方向"]')!;
  let y = innerHeight - 12;
  vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => new DOMRect(32, y, 180, 24));
  click(trigger);
  const panel = document.querySelector<HTMLElement>('[role="listbox"]')!.parentElement!;
  expect(panel.style.minWidth).toBe("180px");
  expect(panel.style.bottom).toBe("17px");
  y = 48;
  act(() => {
    window.dispatchEvent(new Event("scroll"));
  });
  expect(panel.style.top).toBe("77px");
  y = -30;
  act(() => window.dispatchEvent(new Event("scroll")));
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

it.each([
  ["0 8 * * 1-5",{kind:"weekly",hour:8,minute:0,days:[1,2,3,4,5]}],
  ["@weekly",{kind:"weekly",hour:0,minute:0,days:[0]}],
  ["@daily",{kind:"daily",hour:0,minute:0}],["@hourly",{kind:"hours",interval:1,minute:0}],
] as const)("edits %s with a visual preset", (expression, expected)=>{
  expect(parseCronToScheduleUi(expression)).toEqual(expected);
  render(h(ScheduleFrequencyPicker,{initial:expression}));
  // [旧预期: <details> input 无 required → 新预期: 已移除冗余 <details> 仅保留隐藏 [name="cron"] → 依据: v0.3.19 L3-07]
  expect(document.querySelector("details")).toBeNull();
  expect(document.querySelector<HTMLInputElement>('[name="cron"]')?.value).toBeTruthy();
});

it("keeps the same hour of distinct dates separate in the merged detail", async ()=>{
  const {buildUsageBlock}=await import("../src/kernel/usage/aggregate");
  const summary=(day:string,cost:number)=>{
    const row=mergeUsageSummaries([],"24h");
    const bucket=buildUsageBlock([],"24h",Date.parse(day)).series[0];
    row.overview.series=[{...bucket,totalUsd:cost}];
    return row;
  };
  const merged=mergeUsageSummaries([summary("2026-11-21T10:00Z",1),summary("2026-11-22T10:00Z",2)],"24h");
  expect(merged.overview.byDate.map(b=>b.estimatedUsd)).toEqual([2,1]);
  expect(new Set(merged.overview.byDate.map(b=>b.label)).size).toBe(1);
});

it("exposes only the latest 500 non-secret IPC summaries and request/response sequence numbers",async()=>{
  const {desktopFetch}=await import("../src/renderer/store/workbenchStore");
  vi.stubGlobal("synDesktop",{httpRequest:async()=>({status:409,headers:{},bodyText:"response-marker"})});
  for(let i=0;i<501;i++) await desktopFetch("http://localhost/test/"+i+"?q=fixture",{method:"POST",body:"body-marker",headers:{"x-fixture":"marker"}});
  const trace=window.__synHttpTrace!;
  expect(trace).toHaveLength(500);
  expect(trace[0]).toEqual({seq:expect.any(Number),requestSeq:expect.any(Number),nextRequestSeq:expect.any(Number),at:expect.any(Number),origin:"http://localhost",path:"/test/1",method:"POST",status:409,quotaCollection:undefined});
  expect(trace.at(-1)?.path).toBe("/test/500");
  for (const marker of ["q=fixture", "body-marker", "response-marker", "x-fixture"]) expect(JSON.stringify(trace)).not.toContain(marker);
});

async function workbenchNode() {
  const {KernelSnapshot}=await import("../src/shared/protocol");
  const at=new Date().toISOString();
  return {status:"online" as const,config:{nodeId:"fixture",label:"测试机",baseUrl:"http://localhost",isLocal:true,token:"fixture"},
    snapshot:KernelSnapshot.parse({machine:{machineId:"fixture",displayName:"测试机",hostname:"local",osKind:"linux"},
      epoch:"test",seq:1,projects:[],touchedFilesByThread:{},pendingApprovals:[],
      threads:[{threadId:"t",projectId:"p",entryId:"codex",modelId:"fixed",title:"对话",status:"idle",archived:false,
        originKind:"schedule",createdAt:at,updatedAt:at,lastActivityAt:at}],
      entries:["codex","claude","lenny"].map(id=>({id,label:id==="claude"?"Claude Team":id,command:id,installed:true,
        automationAllowed:id!=="claude",managedCatalog:id==="lenny",models:[],capabilities:{mcp:true,loadSession:true,cancel:true,nativeCompact:false}})),
      bots:["甲","乙"].map(name=>({name,botId:name,recipeFile:name,entryId:"codex",mode:"persistent",allowedCommands:[],
        maxNativeCompacts:0,compactTriggerRatio:.5,postCompactRolloverRatio:.5,fallbackRolloverRatio:.5,nativeCompactCount:0,status:"idle",createdAt:at,updatedAt:at}))})};
}

it("preserves an unenumerated Codex model on send and blocks a managed empty entry",async()=>{
  const {ChatView}=await import("../src/renderer/features/chat/ChatView");
  const store=await import("../src/renderer/store/workbenchStore");
  const node=await workbenchNode(),thread=node.snapshot.threads[0];
  vi.spyOn(store,"refreshModels").mockRejectedValue(Error("fixture probe failure"));
  const send=vi.spyOn(store,"sendMessageToNode").mockResolvedValue(undefined as never);
  const draw=()=>render(h(ChatView,{node,thread,drawer:false,toggleDrawer:vi.fn()}));
  act(()=>store.setThreadDraft("fixture:t","继续"));
  draw();
  expect(document.querySelector('[aria-label="模型"]')?.textContent).toBe("fixed");
  await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
  expect(send).toHaveBeenCalledWith("fixture","t","继续","codex",undefined);
  thread.entryId="lenny";
  draw();
  act(()=>store.setThreadDraft("fixture:t","继续"));
  click(document.querySelector('[aria-label="发送"]')!);
  expect(send).toHaveBeenCalledTimes(1);
  act(()=>store.setThreadDraft("fixture:t",""));
});

it("filters automation entries for schedules and prevents saving a disabled legacy choice or model",async()=>{
  const {NodeForm,EntryFields}=await import("../src/renderer/widgets/NodeForm");
  const {ScheduleSidebarPane}=await import("../src/renderer/features/schedules/SchedulesView");
  const {useWorkbench}=await import("../src/renderer/store/workbenchStore");
  const node=await workbenchNode(),old=useWorkbench.getState().nodes,save=vi.fn();
  useWorkbench.setState({nodes:{fixture:node}});
  try {
    render(h(ScheduleSidebarPane,{mac:false,onSelectSchedule:vi.fn()}));
    click(document.querySelector('[aria-label="新建定时任务"]')!);
    click(document.querySelector('[aria-label="模型"]')!);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Claude");
    key(document.activeElement!,"Escape");
    for(const [entryId,modelId,alertText] of [["claude","","禁止自动化"],["lenny","removed","已关闭"]]) {
      render(h(NodeForm,{key:entryId,title:"编辑",nodeId:"fixture",save,close:vi.fn(),
        children:n=>h(EntryFields,{node:n,entryId,modelId,automationOnly:true})}));
      expect(document.querySelector('[data-entry-error]')?.textContent).toContain(alertText);
      act(()=>document.querySelector("form")!.requestSubmit());
      expect(save).not.toHaveBeenCalled();
    }
  } finally { act(()=>useWorkbench.setState({nodes:old})); }
});

it("renders empty TodoInboxView cleanly and handles decision selection when morning items exist", async()=>{
  const store=await import("../src/renderer/store/workbenchStore");
  const node=await workbenchNode();
  node.snapshot.threads[0].status="running";
  store.useWorkbench.setState({nodes:{fixture:node}});
  render(h(TodoInboxView,{nodeId:"fixture",openThread:vi.fn(),openMemory:vi.fn(),openOps:vi.fn(),openRenewals:vi.fn(),openView:vi.fn(),openUsage:vi.fn(),
    inbox:{
      revision:"rev-m41",
      generatedAt:new Date().toISOString(),
      nodeId:"fixture",
      sourceErrors:[],
      counts:{total:1,blocked:0,decisions:1,reminders:0,critical:0,warn:1,info:0},
      items:[{
        id:"morning-decision:new",
        group:"decisions",
        sourceKind:"morning_decision",
        sourceLabel:"晨报",
        severity:"warn",
        title:"任务",
        summary:"模拟",
        nodeId:"fixture",
        payload:{kind:"morning_decision",morningItem:{source:"overview_md",decisionId:"new",projectName:"模拟",text:"任务",relPath:"总览.md",projectCardPath:null,currentFileHash:"h"}},
      }],
    }}));
  expect(document.body.textContent).toContain("任务");
});

it("keeps navigation usable after a view throws",async()=>{
  const store=await import("../src/renderer/store/workbenchStore");
  const capabilities=await import("../src/renderer/features/capabilities/CapabilitiesView");
  const {App}=await import("../src/renderer/App");
  vi.spyOn(store,"bootstrap").mockResolvedValue(undefined);
  vi.spyOn(console,"error").mockImplementation(()=>{});
  vi.spyOn(capabilities,"CapabilitiesView").mockImplementation(()=>{throw Error("view fixture");});
  render(h(App));
  click(document.querySelector('button[aria-label="资源"]')!);
  expect(document.querySelector('main[role="alert"]')).toBeTruthy();
  click(document.querySelector('button[aria-label="新建对话"]')!);
  expect(document.querySelector('main[role="alert"]')).toBeNull();
});

it("deduplicates global errors across both events for five seconds while logging each genuine exception",async()=>{
  const {toast}=await import("sonner");
  vi.doMock("react-dom/client",()=>({createRoot:()=>({render:vi.fn()})}));
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  const notify=vi.spyOn(toast,"error").mockReturnValue("fixture");
  const clock=vi.spyOn(Date,"now").mockReturnValue(10000);
  await import("../src/renderer/main");
  vi.doUnmock("react-dom/client");
  window.dispatchEvent(new ErrorEvent("error",{message:"ResizeObserver loop limit exceeded"}));
  expect(log).not.toHaveBeenCalled();
  window.dispatchEvent(new ErrorEvent("error",{message:"fixture"}));
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"),{reason:Error("fixture")}));
  expect(notify).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(15000);
  window.dispatchEvent(new ErrorEvent("error",{message:"fixture"}));
  expect(notify).toHaveBeenCalledTimes(2);
});

it("hides the profile badge and project tag after the first user message while keeping profile readable beforehand",async()=>{
  const {ChatView}=await import("../src/renderer/features/chat/ChatView");
  const store=await import("../src/renderer/store/workbenchStore");
  const node=await workbenchNode(),thread=node.snapshot.threads[0],previous=store.useWorkbench.getState().items;
  thread.originKind="user";
  vi.spyOn(store,"refreshModels").mockResolvedValue(undefined);
  vi.spyOn(store,"getThreadContextState").mockResolvedValue({threadId:"t",enabled:true,applied:false});
  vi.spyOn(store,"loadMemoryState").mockResolvedValue({history:[],dailyState:null,proposals:[],
    startupContext:StartupContextPayload.parse({docPath:"我是谁.md",label:"我是谁（精简版）",charCount:2,content:"原文",fullContent:"原文",
      verificationHint:"提示",promptBlock:"原文",includesProjectCards:false,updatedAt:thread.createdAt})});
  store.useWorkbench.setState({items:[]});
  try {
    await act(async()=>root.render(h(ChatView,{node,thread,drawer:false,toggleDrawer:vi.fn()})));
    // 需求变更（开场白下拉双开关）：旧预期底栏直接外露 [role="switch"] 与「我是谁」按钮 →
    // 新预期发首句前底栏显示「开场白」下拉按钮，展开可预览原文与切换双开关；发首句后底栏整块清空，顶部保留只读查看入口。
    const auxBar = document.querySelector('[data-testid="composer-auxiliary-bar"]')!;
    expect(auxBar).toBeTruthy();
    const trigger = auxBar.querySelector('[data-testid="opening-docs-trigger"]')!;
    expect(trigger.textContent).toContain("开场白");
    click(trigger);
    expect(document.querySelector('[data-testid="opening-switch-whoami"]')).toBeTruthy();
    click(document.querySelector('[data-testid="opening-preview-whoami"]')!);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("原文");
    key(document.body, "Escape");
    act(()=>store.useWorkbench.setState({items:[{type:"user",itemId:"u",threadId:"t",createdAt:thread.createdAt,text:"开始"}]}));
    expect(document.querySelector('[data-testid="composer-auxiliary-bar"]')).toBeNull();
    expect(document.querySelector('[data-testid="composer-aux-project"]')).toBeNull();
  } finally { act(()=>store.useWorkbench.setState({items:previous})); }
});
