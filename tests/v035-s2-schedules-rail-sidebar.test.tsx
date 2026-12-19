// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscussionRoomSummary } from "../src/shared/contracts/rooms";
import { KernelSnapshot, type BotRecord, type ScheduleRecord, type ThreadRecord } from "../src/shared/protocol";
import { App } from "../src/renderer/App";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { CommandPalette } from "../src/renderer/widgets/AppShell/CommandPalette";
import { Sidebar, normalizeRailOrder, reorderRailIds, viewNames } from "../src/renderer/widgets/AppShell/Sidebar";
import * as roomsClient from "../src/renderer/store/roomsClient";
import { resetRoomsStoreForTests } from "../src/renderer/store/roomsStore";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-10T12:00:00.000Z";

function makeBot(botId: string, name: string, entryId = "agy"): BotRecord {
  return {
    botId,
    name,
    entryId,
    modelId: "gemini-4-carbon-high",
    mode: "persistent",
    recipeFile: `${botId}.md`,
    allowedCommands: [],
    maxNativeCompacts: 2,
    nativeCompactCount: 0,
    compactTriggerRatio: 0.6,
    postCompactRolloverRatio: 0.58,
    fallbackRolloverRatio: 0.65,
    status: "idle",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function makeSchedule(scheduleId: string, name: string, lastThreadId?: string): ScheduleRecord {
  return {
    scheduleId,
    name,
    projectId: "p1",
    entryId: "codex",
    modelId: "gpt-6.2-astra",
    cron: "0 9 * * *",
    cronText: "每天 09:00",
    prompt: "检查每日构建状态",
    autoArchiveOnSuccess: true,
    enabled: true,
    lastThreadId,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function makeNode(
  nodeId: string,
  label: string,
  osKind: "wsl" | "mac",
  opts?: { bots?: BotRecord[]; schedules?: ScheduleRecord[]; threads?: ThreadRecord[] },
): workbenchStore.NodeView {
  return {
    config: { nodeId, label, baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: osKind === "wsl" },
    status: "online",
    snapshot: KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: `m-${nodeId}`, displayName: label, osKind, hostname: `${nodeId}.example.test` },
      modules: [],
      entries: [
        { id: "agy", label: "AGY", command: "agy", installed: true, models: [{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon" }], capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } },
        { id: "codex", label: "Codex", command: "codex", installed: true, models: [{ modelId: "gpt-6.2-astra", name: "GPT-6.2 Astra" }], capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false } },
      ],
      projects: [{ projectId: "p1", machineId: `m-${nodeId}`, name: "Syn", cwd: "/tmp/syn", createdAt: nowIso, updatedAt: nowIso }],
      threads: opts?.threads ?? [],
      bots: opts?.bots ?? [],
      schedules: opts?.schedules ?? [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    }),
  };
}

describe("v0.3.5-S2 9-item rail with independent schedules & aligned BotSidebarPane", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetRoomsStoreForTests();
    roomsClient.clearDiscussionRoom();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetRoomsStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders 9-item left rail with fixed 定时 under 助手, switches to ScheduleSidebarPane & CommandPalette entry", async () => {
    const order = normalizeRailOrder(null);
    expect(order).toHaveLength(9);
    expect(order.slice(0, 5)).toEqual(["chat", "bots", "schedules", "usage", "archived"]);
    expect(order.slice(5)).toEqual(["todo", "capabilities", "memory", "ops"]);
    expect(reorderRailIds(order, "schedules", "bots")).toEqual(order);
    expect(viewNames.schedules).toBe("定时");

    const wslNode = makeNode("n-wsl", "WSL", "wsl", {
      schedules: [makeSchedule("s1", "晨间巡检")],
    });
    workbenchStore.useWorkbench.setState({ nodes: { "n-wsl": wslNode } });

    let curView: "chat" | "bots" | "schedules" = "chat";
    await act(async () => {
      root.render(
        h(Sidebar, {
          view: curView,
          setView: (v) => {
            curView = v as typeof curView;
          },
          openDialog: vi.fn(),
          onNewChat: vi.fn(),
        }),
      );
    });

    const railIds = [...host.querySelectorAll<HTMLElement>("[data-rail-nav-id]")].map((el) => el.getAttribute("data-rail-nav-id"));
    expect(railIds).toEqual(["chat", "bots", "schedules", "usage", "archived", "todo", "capabilities", "memory", "ops"]);
    const schedBtn = host.querySelector<HTMLButtonElement>('[data-rail-nav-id="schedules"]')!;
    expect(schedBtn.textContent).toContain("定时");
    await act(async () => schedBtn.click());
    expect(curView).toBe("schedules");

    // Re-render Sidebar with view="schedules" -> mounts ScheduleSidebarPane
    await act(async () => {
      root.render(
        h(Sidebar, {
          view: "schedules",
          setView: vi.fn(),
          openDialog: vi.fn(),
          onNewChat: vi.fn(),
          collapsed: false,
          // v0.3.7 S2: App injects the feature panes so widgets/AppShell/Sidebar stays free of features/.
          scheduleSidebarPane: h(ScheduleSidebarPane, { collapsed: false, onSelectSchedule: vi.fn() }),
        }),
      );
    });
    expect(host.querySelector('[data-testid="schedule-sidebar-pane"]')).toBeTruthy();
    expect(host.querySelector('[data-schedule-row="n-wsl:s1"]')).toBeTruthy();

    // CommandPalette exposes 定时 page jump
    const setViewSpy = vi.fn();
    await act(async () => {
      root.render(
        h(CommandPalette, {
          close: vi.fn(),
          openThread: vi.fn(),
          newChat: vi.fn(),
          setView: setViewSpy,
        }),
      );
    });
    const schedOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) => b.textContent?.includes("定时"));
    expect(schedOption).toBeTruthy();
    await act(async () => schedOption!.click());
    expect(setViewSpy).toHaveBeenCalledWith("schedules");
  });

  it("aligns BotSidebarPane to chat sidebar (+ 新建助手, 全部/WSL/Mac, 讨论组+新建讨论组, 2x2 micro avatars, no schedules)", async () => {
    const rooms: DiscussionRoomSummary[] = [
      {
        roomId: "rm-1",
        title: "方案评审群",
        mode: "blind",
        members: [
          { memberId: "m1", label: "AGY", entryId: "agy", enabled: true },
          { memberId: "m2", label: "Codex", entryId: "codex", enabled: true },
          { memberId: "m3", label: "Claude", entryId: "claude", enabled: true },
          { memberId: "m4", label: "OpenCode", entryId: "opencode", enabled: true },
        ],
        archived: false,
        messageCount: 2,
        trimmedCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];
    vi.spyOn(roomsClient, "listRooms").mockImplementation(async (nodeId) => (nodeId === "n-wsl" ? rooms : []));

    const wslNode = makeNode("n-wsl", "WSL", "wsl", {
      bots: [makeBot("b-wsl", "WSL 助手")],
      schedules: [makeSchedule("s-wsl", "不该出现在助手侧栏的定时")],
    });
    const macNode = makeNode("n-mac", "Mac", "mac", {
      bots: [makeBot("b-mac", "Mac 助手", "codex")],
    });
    workbenchStore.useWorkbench.setState({ nodes: { "n-wsl": wslNode, "n-mac": macNode } });

    await act(async () => {
      root.render(h(BotSidebarPane, { mac: false, collapsed: false, onCollapse: vi.fn(), onSelectBot: vi.fn() }));
      await Promise.resolve();
    });

    // Top bar single row: + 新建助手 + collapse button, no 新建定时任务
    const topBar = host.querySelector('[data-testid="sidebar-top-bar"]')!;
    expect(topBar.querySelector('button[aria-label="新建助手"]')).toBeTruthy();
    expect(topBar.querySelector('[data-testid="sidebar-collapse-btn"]')).toBeTruthy();
    expect(topBar.querySelector('button[aria-label="新建定时任务"]')).toBeNull();
    expect(host.querySelector('[data-schedule-row]')).toBeNull();
    expect(host.textContent).not.toContain("不该出现在助手侧栏的定时");

    // Node filter strictly 全部 | WSL | Mac
    const filterButtons = [...host.querySelectorAll('[data-testid="bot-sidebar-node-filter"] button')].map((b) => b.textContent);
    expect(filterButtons).toEqual(["全部", "WSL", "Mac"]);

    // 讨论组 header has + 新建讨论组 right button & 2x2 micro avatar grid
    const roomsSection = host.querySelector('[data-testid="sidebar-rooms-section"]')!;
    expect(roomsSection.querySelector('[data-testid="sidebar-action-new-room"]')?.textContent).toContain("+ 新建讨论组");
    const gridAvatar = roomsSection.querySelector('[data-testid="room-grid-avatar"]')!;
    expect(gridAvatar.querySelectorAll("svg")).toHaveLength(4);
    expect(gridAvatar.querySelector('[data-brand-icon="agy"]')).toBeTruthy();
    expect(gridAvatar.querySelector('[data-brand-icon="opencode"]')).toBeTruthy();

    // Filter to Mac -> hides WSL bot & room; filter to WSL -> restores cached room with 0 flash
    const macBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="bot-sidebar-node-filter"] button')].find((b) => b.textContent === "Mac")!;
    await act(async () => macBtn.click());
    expect(host.querySelector('[data-bot-row="b-mac"]')).toBeTruthy();
    expect(host.querySelector('[data-bot-row="b-wsl"]')).toBeNull();
    expect(host.querySelector('[data-room-row="rm-1"]')).toBeNull();

    const wslBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="bot-sidebar-node-filter"] button')].find((b) => b.textContent === "WSL")!;
    await act(async () => wslBtn.click());
    expect(host.querySelector('[data-room-row="rm-1"]')).toBeTruthy();
  });

  it("App renders schedules view independently and bots view does not hijack focus to firstSchedule", async () => {
    vi.spyOn(workbenchStore, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(workbenchStore, "governanceClient").mockReturnValue({
      getSettings: async () => ({}),
      getAlerts: async () => ({ alerts: [], sourceErrors: [] }),
      getWorkflows: async () => ({ items: [] }),
      gatewayQuotas: async () => ({ sources: [] }),
    } as never);
    vi.spyOn(roomsClient, "listRooms").mockResolvedValue([]);

    const wslNode = makeNode("n-wsl", "WSL", "wsl", {
      bots: [],
      schedules: [makeSchedule("s1", "独立定时任务")],
    });
    workbenchStore.useWorkbench.setState({ nodes: { "n-wsl": wslNode } });

    localStorage.setItem("syn-ui:active-view", "bots");
    await act(async () => root.render(h(App)));
    // Bots view with 0 bots must NOT fall back to selecting s1!
    expect(host.textContent).not.toContain("到点执行指令");
    expect(host.querySelector('[data-testid="bots-view"]')).toBeTruthy();

    // Click 定时 rail item -> switches to schedules view and renders BotScheduleStage
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-rail-nav-id="schedules"]')?.click();
    });
    expect(localStorage.getItem("syn-ui:active-view")).toBe("schedules");
    expect(host.querySelector('[data-testid="schedule-sidebar-pane"]')).toBeTruthy();
    expect(host.textContent).toContain("到点执行指令");

    // Verify ScheduleSidebarPane switch & runNow actions
    const runSpy = vi.spyOn(workbenchStore, "runSchedule").mockResolvedValue(undefined as never);
    const updSpy = vi.spyOn(workbenchStore, "updateSchedule").mockResolvedValue(undefined as never);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="立即执行 独立定时任务"]')?.click();
    });
    expect(runSpy).toHaveBeenCalledWith("n-wsl", "s1");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="暂停 独立定时任务"]')?.click();
    });
    expect(updSpy).toHaveBeenCalledWith("n-wsl", "s1", { enabled: false });
  });

  it("restores workspace projects and recent conversations when switching bots -> schedules -> chat", async () => {
    const wslNode = makeNode("n-wsl", "WSL", "wsl", {
      threads: [
        {
          threadId: "t-chat-1",
          projectId: "p1",
          entryId: "codex",
          title: "最近一条对话",
          status: "idle",
          originKind: "user",
          queuedCount: 0,
          archived: false,
          permissionMode: "auto",
          lastActivityAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        } as ThreadRecord,
      ],
    });
    workbenchStore.useWorkbench.setState({ nodes: { "n-wsl": wslNode } });

    const renderSidebar = (view: "chat" | "bots" | "schedules") =>
      root.render(
        h(Sidebar, {
          view,
          setView: vi.fn(),
          openDialog: vi.fn(),
          onNewChat: vi.fn(),
          collapsed: false,
          // v0.3.7 S2: App injects the feature panes so widgets/AppShell/Sidebar stays free of features/.
          botSidebarPane: h(BotSidebarPane, { collapsed: false, onSelectBot: vi.fn() }),
          scheduleSidebarPane: h(ScheduleSidebarPane, { collapsed: false, onSelectSchedule: vi.fn() }),
        }),
      );

    await act(async () => renderSidebar("bots"));
    expect(host.querySelector('[data-testid="bot-sidebar-node-filter"]')).toBeTruthy();

    await act(async () => renderSidebar("schedules"));
    expect(host.querySelector('[data-testid="schedule-sidebar-pane"]')).toBeTruthy();

    await act(async () => renderSidebar("chat"));
    expect(host.textContent).toContain("最近");
    expect(host.textContent).toContain("工作区");
    expect(host.textContent).toContain("Syn");
    expect(host.textContent).toContain("最近一条对话");
  });
});
