// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelSnapshot, type BackgroundJob } from "../src/shared/protocol";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { BottomTerminalDrawer } from "../src/renderer/widgets/AppShell/BottomTerminalDrawer";
import { RightPanelContext, SideDrawer } from "../src/renderer/ui";
import { ModulesJobsPanel } from "../src/renderer/features/ops/ModulesJobsPanel";
import { classifyMemoryChange } from "../src/renderer/features/memory/MemoryView";
import { BOT_RECIPE_TEMPLATES } from "../src/renderer/features/bots/BotsView";
import { BotManager, type BotManagerDeps } from "../src/kernel/botManager";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import * as store from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = new Date().toISOString();
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };
const snap = KernelSnapshot.parse({
  epoch: "e", seq: 1, machine: { machineId: "m", displayName: "本机", hostname: "h", osKind: "linux" },
  entries: [], projects: [{ projectId: "p", machineId: "m", name: "项目", cwd: "/tmp", ...times }],
  threads: [
    { threadId: "run", projectId: "p", entryId: "e", title: "运行对话", status: "running", archived: false, ...times },
    { threadId: "wait", projectId: "p", entryId: "e", title: "等待对话", status: "waiting_approval", archived: false, ...times },
    { threadId: "idle", projectId: "p", entryId: "e", title: "空闲对话", status: "idle", archived: false, ...times },
  ], pendingApprovals: [], touchedFilesByThread: {},
});
const node: store.NodeView = { config: { nodeId: "n", label: "本机", baseUrl: "http://x", token: "", isLocal: true }, status: "online", snapshot: snap };
let root: Root, host: HTMLElement; const initial = store.useWorkbench.getState();
beforeEach(() => { ensureTestStorage(); localStorage.clear(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); store.useWorkbench.setState({ ...initial, nodes: { n: node } }, true); host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); localStorage.clear(); store.useWorkbench.setState(initial, true); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (window as any).synDesktop; });
const render = async (x: React.ReactElement) => { await act(async () => root.render(x)); await act(async () => {}); };
const click = async (x: Element | null) => { expect(x).toBeTruthy(); await act(async () => (x as HTMLElement).click()); await act(async () => {}); };

describe("Round 5 UI polish", () => {
  it("sidebar rail, rows, context menu and project settings popover match the redesigned shell", async () => {
    await render(h(Sidebar, { view: "chat", setView: vi.fn(), openDialog: vi.fn(), openSearch: vi.fn(), onNewChat: vi.fn() }));
    expect([...document.querySelectorAll('[data-testid="sidebar-top-bar"] button')].map(b => b.getAttribute("aria-label"))).toEqual(["新建对话", "收起侧栏"]);
    expect(document.querySelector('[data-testid="sidebar-action-new-project"]')?.getAttribute("aria-label")).toBe("新建项目");
    expect(document.querySelector('[data-testid="icon-rail"] button[aria-label="总览"]')).toBeNull();
    expect(document.querySelector('[data-testid="icon-rail"] button[aria-label="待办"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="筛选对话"]')).toBeNull();
    expect(document.querySelector('[aria-label="全局搜索"]')).toBeNull();
    expect(document.querySelector('[data-testid="icon-rail"]')?.textContent).toContain("对话");
    const running = document.querySelector('[data-thread-id="run"]')!;
    expect(running.textContent).toContain("运行中"); expect(running.textContent).not.toContain("2时");
    // 2026-12-16 本人 3ce38aed 侧栏状态重设计：旧预期为实心 .bg-warn 小圆点，新预期为统一 15x15 正圆琥珀色 '?' 徽章
    expect(document.querySelector('[data-thread-id="wait"] [data-thread-status="waiting_approval"].text-warn')).toBeTruthy();
    expect(document.querySelector('[data-thread-id="idle"]')?.textContent).not.toContain("运行中");
    await act(async () => running.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(document.body.textContent).toContain("换智能体");
    expect(document.body.textContent).toContain("重命名");
    const gear = document.querySelector('[aria-label*="项目设置"],[title*="项目设置"]');
    if (gear) { await click(gear); expect(document.querySelector('[data-testid="project-settings-popover"]')).toBeTruthy(); }
  });

  it("SideDrawer clears the 40px Windows titlebar strip", async () => {
    (window as any).synDesktop = { platform: "win32" };
    await render(h(SideDrawer, { open: true, onClose: vi.fn(), title: "抽屉", children: h("div", null, "内容") }));
    const panel = document.querySelector('[role="dialog"][aria-label="抽屉"]')!;
    expect(panel.className).toContain("top-10");
  });

  it("FloatingActionCard exposes 4 primary modes (files/bot/project/browser), subagent in more-entries, rich workspace summary and persists collapse", async () => {
    const openRightMode = vi.fn();
    await render(h(RightPanelContext.Provider, { value: { open: false, toggle: vi.fn(), rightMode: "browser", openRightMode, filesAvailable: true, runningCount: 2 } }, h(FloatingActionCard, { threadInfo: { touchedFiles: 4, modelLabel: "Neon", messageTurns: 6, onlineNodeCount: 2, totalNodeCount: 2 } })));
    const card = document.querySelector('[data-testid="floating-action-card"]')!;
    // 2026-12-16 #wave2-b 需求变更：旧预期顶排 4 钮为 files/bot/subagent/browser → 本人新定顶排改为 files/bot/project/browser，子代理移入向下箭头展开的“更多入口”（出处：syn-evolution-2026-12-13.md#wave2-b）
    for (const id of ["files", "bot", "project", "browser"]) expect(document.querySelector(`[data-testid="top-right-mode-${id}"]`)).toBeTruthy();
    expect(document.querySelector('[data-testid="top-right-mode-subagent"]')).toBeNull();
    await click(document.querySelector('[data-testid="floating-more-entries-toggle"]'));
    expect(document.querySelector('[data-testid="top-right-mode-subagent"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="floating-action-terminal"]')).toBeNull();
    expect(card.querySelector('[data-testid="floating-quota-rings"]')).toBeTruthy();
    expect(card.textContent).toContain("实时额度");
    expect(card.textContent).toContain("上下文占用"); expect(card.textContent).toContain("输出速率");
    await click(document.querySelector('[data-testid="top-right-mode-browser"]')); expect(openRightMode).toHaveBeenCalledWith("browser");
    await click(document.querySelector('[data-testid="floating-card-collapse-btn"]'));
    expect(localStorage.getItem("syn-ui:floating-card-collapsed")).toBe("true");
    expect(document.querySelector('[data-testid="floating-action-card"]')?.textContent).toContain("工具");
  });

  it("BottomTerminalDrawer uses icon-only controls and truly kills terminals on close", async () => {
    const delSpy = vi.spyOn(store, "deleteTerminal").mockResolvedValue({ ok: true } as never);
    const close = vi.fn();
    const termSnap = KernelSnapshot.parse({
      ...snap,
      terminals: [{ terminalId: "term-1", projectId: "p", title: "终端 1", cwd: "/tmp", shell: "/bin/bash", cols: 80, rows: 24, status: "running", createdAt: at, lastActivityAt: at }],
    });
    const termNode: store.NodeView = { ...node, snapshot: termSnap };
    await render(h(BottomTerminalDrawer, { node: termNode, projectId: "p", close }));
    expect(document.querySelector('[aria-label="最大化终端"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="收起终端"]')).toBeTruthy();
    const killBtn = document.querySelector('[data-testid="terminal-drawer-kill"]');
    expect(killBtn).toBeTruthy();
    await click(killBtn);
    expect(delSpy).toHaveBeenCalledWith("n", "term-1");
    expect(close).toHaveBeenCalled();
  });

  it("bot recipe templates exist and deleting a bot archives a non-empty recipe", () => {
    expect(BOT_RECIPE_TEMPLATES.map(t => t.name)).toEqual(["总控助理", "桌宠助理", "每日总结员", "代码审查助手"]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-r5-bot-"));
    const db = new IndexDb(dir);
    const deps: BotManagerDeps = { machineId: "m", pickDefaultEntry: () => ({ entryId: "agent" }), getEntry: (id) => ({ id, label: id, command: id, installed: true, models: [], capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false } }), isThreadBusy: () => false, startThreadTurn: async () => ({ runId: "r" }), enqueueThreadTurn: async () => ({ runId: "r" }), archiveThread: async () => {}, runNativeCompact: async () => ({ ok: true }) };
    const manager = new BotManager(db, new EventBus(() => {}), new TranscriptStore(dir), dir, deps);
    manager.ensureBotSystemProject(false); fs.mkdirSync(path.join(dir, "bots", "recipes"), { recursive: true }); fs.mkdirSync(path.join(dir, "bots", "handoffs"), { recursive: true });
    const bot = manager.create({ name: "临时", entryId: "agent", mode: "oneshot", recipeContent: "重要配方" } as never);
    manager.delete(bot.botId);
    const archived = fs.readdirSync(path.join(dir, "bots", "recipes-archive"));
    expect(archived.some(f => f.startsWith(bot.botId))).toBe(true);
    db.sql.close(); fs.rmSync(dir, { recursive: true, force: true });
  });

  it("persists Round 5 overview and bot machine-filter preferences", async () => {
    const { readPersisted, writePersisted } = await import("../src/renderer/store/persistedState");
    expect(readPersisted("syn-ui:overview-view-mode", "cards")).toBe("cards");
    writePersisted("syn-ui:overview-view-mode", "board");
    expect(readPersisted("syn-ui:overview-view-mode", "cards")).toBe("board");
    writePersisted("syn-ui:bot-machine-filter", "n");
    expect(readPersisted("syn-ui:bot-machine-filter", "all")).toBe("n");
    writePersisted("syn-ui:bots-view-machine-filter", "n");
    expect(readPersisted("syn-ui:bots-view-machine-filter", "all")).toBe("n");
    expect(readPersisted("syn-ui:ops-jobs-filter", "attention")).toBe("attention");
  });

  it("ModulesJobsPanel names memory.distill, defaults to attention and collapses repeated completed jobs", async () => {
    const job = (id: string, kind: string, status: BackgroundJob["status"], finishedAt?: number): BackgroundJob => ({ id, kind, status, attempts: 1, maxAttempts: 3, createdAt: 1, updatedAt: finishedAt ?? 1, finishedAt, nextRunAt: null } as never);
    vi.spyOn(store, "governanceClient").mockReturnValue({ listModules: async () => [], listJobs: async () => [job("a", "memory.distill", "completed", 3), job("b", "memory.distill", "completed", 2), job("c", "memory.distill", "completed", 1), job("d1", "renewals.sync", "dead", 5), job("d2", "renewals.sync", "dead", 4), job("r", "ops.scan", "running")] } as never);
    await render(h(ModulesJobsPanel, { nodeId: "n" }));
    await vi.waitFor(() => expect(document.body.textContent).toContain("需要关注"));
    expect(document.body.textContent).toContain("服务器巡检");
    expect(document.body.textContent).toContain("同步续费台账 · 多次失败（共 2 条已放弃）");
    expect(document.body.textContent).toContain("展开全部 (2)");
    expect(document.body.textContent).not.toContain("知识沉淀"); // completed history is hidden by the default attention filter
    const completed = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("已完成"));
    await click(completed!);
    expect(document.body.textContent).toContain("知识沉淀");
    expect(document.body.textContent).toContain("已折叠重复完成的记录");
    expect(document.body.textContent).toContain("展开明细 (3)");
    await click([...document.querySelectorAll("button")].find(b => b.textContent?.includes("展开明细"))!);
    expect(document.body.textContent).toContain("收起明细");
  });

  it("classifyMemoryChange keeps workflow tweaks out of core conclusions and separates 3 tiers cleanly", () => {
    expect(classifyMemoryChange({ paths: ["工作流.md"], by: "user", summary: "编辑工作流" })).toBe("sync");
    expect(classifyMemoryChange({ paths: ["工作流.md"], by: "user", summary: "删除工作流" })).toBe("sync");
    expect(classifyMemoryChange({ paths: ["我是谁.md"], by: "user", summary: "更新个人画像" })).toBe("core");
    expect(classifyMemoryChange({ paths: ["项目卡-Syn.md"], by: "distill", summary: "沉淀项目决定" })).toBe("core");
    expect(classifyMemoryChange({ paths: ["总览.md"], by: "automation", summary: "git backup", source: "git", revertable: false })).toBe("backup");
  });
});
