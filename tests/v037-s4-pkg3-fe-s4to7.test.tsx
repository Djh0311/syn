// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { RemoteHttpError } from "../src/shared/remoteClient";
import * as P from "../src/shared/protocol";
import type { RoomMember } from "../src/shared/contracts/rooms";

vi.mock("../src/shared/remoteClient", async (load) => ({
  ...(await load<typeof import("../src/shared/remoteClient")>()),
  RemoteSocketCoordinator: class {
    start() {}
    dispose() {}
  },
}));

import { App } from "../src/renderer/App";
import { DocumentReader } from "../src/renderer/features/memory/MemoryDocumentReader";
import { useRoomSessionActions } from "../src/renderer/features/bots/rooms/useRoomSessionActions";
import { RoomMemberDock } from "../src/renderer/features/bots/rooms/RoomMemberDock";
import { ActiveThreadView } from "../src/renderer/features/chat/ActiveThreadView";
import { MascotSettingsBlock } from "../src/renderer/features/settings/MascotSettingsBlock";
import * as roomsClient from "../src/renderer/store/roomsClient";
import * as roomsStore from "../src/renderer/store/roomsStore";
import * as wb from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const at = "2026-12-12T08:00:00.000Z";
const times = { createdAt: at, updatedAt: at, lastActivityAt: at };

function makeNode(
  nodeId: string,
  label: string,
  opts?: {
    status?: wb.NodeView["status"];
    isLocal?: boolean;
    schedules?: P.ScheduleRecord[];
    threads?: P.ThreadRecord[];
  },
): wb.NodeView {
  return {
    config: {
      nodeId,
      label,
      baseUrl: `http://127.0.0.1:${nodeId === "node-b" ? 18941 : 18940}`,
      token: "tok",
      isLocal: opts?.isLocal ?? true,
    },
    status: opts?.status ?? "online",
    snapshot: P.KernelSnapshot.parse({
      epoch: `e-${nodeId}`,
      seq: 1,
      machine: {
        machineId: `m-${nodeId}`,
        displayName: label,
        hostname: `${nodeId}.example.test`,
        osKind: "linux",
      },
      entries: [
        {
          id: "agy",
          label: "AGY",
          command: "agy",
          installed: true,
          defaultModelId: "gemini-4-hydrogen",
          models: [{ modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
          capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
        },
      ],
      projects: [{ projectId: "p1", machineId: `m-${nodeId}`, name: "Syn", cwd: "/tmp/syn", ...times }],
      threads: opts?.threads ?? [],
      bots: [],
      schedules: opts?.schedules ?? [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    }),
  };
}

let root: Root;
let host: HTMLDivElement;
const initialWb = wb.useWorkbench.getState();

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wb.useWorkbench.setState(
    { ...initialWb, nodes: { "node-a": makeNode("node-a", "主机 A") }, selected: undefined },
    true,
  );
  roomsStore.resetRoomsStoreForTests();
  roomsClient.clearDiscussionRoom();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  roomsStore.resetRoomsStoreForTests();
  wb.useWorkbench.setState(initialWb, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("v0.3.7 Stage 4 PKG-3: Frontend Stations 4~7 Regression Tests", () => {
  it("1. MemoryDocumentReader (P0-01): keeps draft, editing=true, and baseline fileHash across same-path background refresh (409 conflict intact), resets on relPath switch", async () => {
    const requestMock = vi.fn().mockImplementation(async (url: string, _schema: unknown, init?: RequestInit) => {
      if (url === "/api/kb/doc" && init?.method === "POST") {
        throw new RemoteHttpError(409, "fileHash mismatch");
      }
      return {
        relPath: "总览.md",
        title: "总览",
        shelf: "置顶精华",
        updatedAt: at,
        sizeBytes: 18,
        content: "# 总览\n原始基线内容",
        fileHash: "hash-baseline-1",
      };
    });
    vi.spyOn(wb, "governanceClient").mockReturnValue({ request: requestMock } as never);

    const doc1: P.KbDoc & { fileHash?: string } = {
      relPath: "总览.md",
      title: "总览",
      shelf: "置顶精华",
      updatedAt: at,
      sizeBytes: 18,
      content: "# 总览\n原始基线内容",
      fileHash: "hash-baseline-1",
    };

    await act(async () => {
      root.render(h(DocumentReader, { doc: doc1, nodeId: "node-a", ask: vi.fn().mockResolvedValue(undefined) }));
    });
    await flush();

    // Enter edit mode and edit draft
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="kb-doc-edit-btn"]')?.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="kb-full-editor"]')).toBeTruthy();

    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="kb-doc-editor"]')!;
    await act(async () => {
      setInputValue(textarea, "# 总览\n用户正在编辑的未保存草稿");
    });
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="kb-doc-editor"]')?.value).toBe(
      "# 总览\n用户正在编辑的未保存草稿",
    );

    // Simulate background refresh for the SAME doc.relPath with newer updatedAt/content/fileHash
    const refreshedSameDoc: P.KbDoc & { fileHash?: string } = {
      ...doc1,
      updatedAt: "2026-12-12T08:05:00.000Z",
      content: "# 总览\n后台刷新过来的新正文",
      fileHash: "hash-remote-2",
    };
    await act(async () => {
      root.render(h(DocumentReader, { doc: refreshedSameDoc, nodeId: "node-a", ask: vi.fn().mockResolvedValue(undefined) }));
    });
    await flush();

    // Must stay in edit mode with zero draft loss
    expect(host.querySelector('[data-testid="kb-full-editor"]')).toBeTruthy();
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="kb-doc-editor"]')?.value).toBe(
      "# 总览\n用户正在编辑的未保存草稿",
    );

    // Save must send original baseline fileHash ("hash-baseline-1") and trigger 409 conflict banner
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="kb-doc-save-btn"]')?.click();
    });
    await flush();

    const postCall = requestMock.mock.calls.find((c) => c[0] === "/api/kb/doc" && c[2]?.method === "POST");
    expect(postCall).toBeTruthy();
    expect(JSON.parse(String(postCall![2].body))).toEqual({
      relPath: "总览.md",
      content: "# 总览\n用户正在编辑的未保存草稿",
      expectedFileHash: "hash-baseline-1",
    });
    expect(host.textContent).toContain("文档刚被其他写入更新");

    // Switching to a different doc.relPath resets editor cleanly
    const otherDoc: P.KbDoc & { fileHash?: string } = {
      relPath: "工作流.md",
      title: "工作流",
      shelf: "置顶精华",
      updatedAt: "2026-12-12T08:06:00.000Z",
      sizeBytes: 20,
      content: "# 工作流\n另一篇文档内容",
      fileHash: "hash-other",
    };
    await act(async () => {
      root.render(h(DocumentReader, { doc: otherDoc, nodeId: "node-a", ask: vi.fn().mockResolvedValue(undefined) }));
    });
    await flush();
    expect(host.querySelector('[data-testid="kb-full-editor"]')).toBeNull();
    expect(host.textContent).toContain("另一篇文档内容");
  });

  it("3. SchedulesView + App: selecting a schedule row renders schedule execution thread + BotScheduleRibbon without legacy subtab switcher", async () => {
    vi.spyOn(wb, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      getSettings: async () => ({}),
      getAlerts: async () => ({ alerts: [], sourceErrors: [] }),
      getWorkflows: async () => ({ items: [] }),
      gatewayQuotas: async () => ({ sources: [] }),
      request: async () => ({ items: [], messages: [] }),
      getThread: async () => ({
        thread: schedThread,
        items: [{ itemId: "u1", threadId: "th-sched-1", type: "user", text: "巡检指令", createdAt: at }],
      }),
    } as never);
    vi.spyOn(roomsClient, "listRooms").mockResolvedValue([]);

    const schedThread = P.ThreadRecord.parse({
      threadId: "th-sched-1",
      projectId: "p1",
      entryId: "agy",
      modelId: "gemini-4-hydrogen",
      title: "每日巡检对话",
      status: "idle",
      originKind: "schedule",
      archived: false,
      ...times,
    });
    const schedJob: P.ScheduleRecord = {
      scheduleId: "sched-1",
      projectId: "p1",
      name: "每日巡检",
      cron: "0 9 * * *",
      cronText: "每天 09:00",
      prompt: "检查状态",
      entryId: "agy",
      enabled: true,
      autoArchiveOnSuccess: false,
      lastThreadId: "th-sched-1",
      createdAt: at,
      updatedAt: at,
    };
    const nodeA = makeNode("node-a", "主机 A", {
      schedules: [schedJob],
      threads: [schedThread],
    });
    wb.useWorkbench.setState({
      nodes: { "node-a": nodeA },
      selected: { nodeId: "node-a", threadId: "th-sched-1" },
      items: [{ itemId: "u1", threadId: "th-sched-1", type: "user", text: "巡检指令", createdAt: at }],
    });

    localStorage.setItem("syn-ui:active-view", "schedules");
    await act(async () => root.render(h(App)));
    await flush();

    // Select the schedule row in the left sidebar -> shows schedule execution thread + BotScheduleRibbon
    const schedRowBtn = host.querySelector<HTMLButtonElement>('[data-schedule-row="node-a:sched-1"] button')!;
    expect(schedRowBtn).toBeTruthy();
    await act(async () => schedRowBtn.click());
    await flush();

    expect(host.querySelector('[data-testid="schedule-sidebar-subtab"]')).toBeNull();
    expect(host.querySelector('[data-testid="schedule-sidebar-node-filter"]')).toBeTruthy();
    expect(host.textContent).toContain("编辑任务");
    expect(host.textContent).toContain("立即执行");
  });

  it("4. useRoomSessionActions (P2-08): rolls back draft member rename when updateRoom fails and subsequent speaker toggle does not carry dirty name", async () => {
    const initialMembers: RoomMember[] = [
      { memberId: "m1", label: "原名成员A", entryId: "agy", modelId: "gemini-4-hydrogen", enabled: true },
      { memberId: "m2", label: "原名成员B", entryId: "agy", modelId: "gemini-4-hydrogen", enabled: true },
    ];
    const baseRoom = {
      roomId: "r-1",
      title: "讨论组",
      mode: "blind" as const,
      members: initialMembers,
      messages: [],
      createdAt: at,
      updatedAt: at,
      archived: false,
      trimmedCount: 0,
    };
    roomsStore.applyRoomDetail("node-a", { ...baseRoom, activeStreams: [] });

    vi.spyOn(roomsClient, "getRoom").mockResolvedValue(baseRoom as never);
    const updateRoomSpy = vi
      .spyOn(roomsClient, "updateRoom")
      .mockRejectedValueOnce(new RemoteHttpError(500, "save failed"))
      .mockResolvedValueOnce({
        ...baseRoom,
        members: [initialMembers[0], { ...initialMembers[1], enabled: false }],
      } as never);
    const toastErrorSpy = vi.spyOn(toast, "error");

    function RoomActionsHarness() {
      const detail = roomsStore.useRoomDetail("node-a", "r-1");
      const actions = useRoomSessionActions({
        nodeId: "node-a",
        roomId: "r-1",
        detail,
        viewMode: "blind",
        onOpenDock: vi.fn(),
        confirm: vi.fn().mockResolvedValue(true),
      });
      return h(RoomMemberDock, {
        open: true,
        members: actions.activeMembers,
        entries: makeNode("node-a", "主机 A").snapshot!.entries,
        expandedMemberId: null,
        hasActiveStreams: actions.hasActiveStreams,
        hasPendingDraft: actions.hasPendingDraft,
        archived: false,
        onClose: vi.fn(),
        onToggleExpand: vi.fn(),
        onUpdateMembers: actions.applyMemberUpdate,
      });
    }

    await act(async () => root.render(h(RoomActionsHarness)));
    await flush();
    expect(host.textContent).toContain("原名成员A");

    // Trigger inline rename on m1 -> updateRoom rejects with 500
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="rename-member-btn-m1"]')?.click();
    });
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="rename-member-input-m1"]')!;
    await act(async () => setInputValue(renameInput, "失败脏名字"));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="rename-member-save-m1"]')?.click();
    });
    await flush();

    // Rolled back immediately to original server name
    expect(toastErrorSpy).toHaveBeenCalled();
    expect(host.textContent).toContain("原名成员A");
    expect(host.textContent).not.toContain("失败脏名字");

    // Subsequent speaker toggle on m2 must send original name "原名成员A" (not "失败脏名字")
    const toggleM2 = host.querySelector<HTMLButtonElement>('[aria-label="原名成员B 本轮发言开关"]')!;
    expect(toggleM2).toBeTruthy();
    await act(async () => toggleM2.click());
    await flush();

    expect(updateRoomSpy).toHaveBeenCalledTimes(2);
    expect(updateRoomSpy).toHaveBeenLastCalledWith("node-a", "r-1", {
      members: [
        expect.objectContaining({ memberId: "m1", label: "原名成员A" }),
        expect.objectContaining({ memberId: "m2", label: "原名成员B", enabled: false }),
      ],
    });
  });

  it("5. ActiveThreadView & MascotSettingsBlock (P2-04): stop a real wait via its banner and dismiss mascot errors separately", async () => {
    // 5a. ActiveThreadView thread-background-waiting banner
    const cancel = vi.spyOn(wb, "cancelThread").mockResolvedValue(undefined as never);
    const bgThread = {
      ...P.ThreadRecord.parse({
        threadId: "th-bg-1",
        projectId: "p1",
        entryId: "agy",
        modelId: "gemini-4-hydrogen",
        title: "后台挂起对话",
        status: "running",
        archived: false,
        ...times,
      }),
      streamingOutput: false,
      backgroundWaiting: true,
    } as P.ThreadRecord;
    const nodeA = makeNode("node-a", "主机 A", { threads: [bgThread] });
    wb.useWorkbench.setState({
      nodes: { "node-a": nodeA },
      selected: { nodeId: "node-a", threadId: "th-bg-1" },
      items: [{ itemId: "u1", threadId: "th-bg-1", type: "user", text: "定时等待", createdAt: at }],
    });

    await act(async () => {
      root.render(h(ActiveThreadView, { node: nodeA, thread: bgThread, drawer: false, toggleDrawer: vi.fn() }));
    });
    await flush();

    const bgBanner = host.querySelector('[data-testid="thread-background-waiting"]')!;
    expect(bgBanner).toBeTruthy();
    expect(bgBanner.textContent).toContain("正在等后台任务返回结果");
    const stop = bgBanner.querySelector<HTMLButtonElement>('button[title="停止本轮，保留未执行的排队消息"]')!;
    expect(stop.textContent).toBe("停止本轮");
    await act(async () => stop.click());
    expect(cancel).toHaveBeenCalledWith("th-bg-1", "node-a");
    // Only the kernel's completion clears this banner. Dismissing an error remains a separate action.
    expect(host.contains(bgBanner)).toBe(true);
    const done = { ...bgThread, backgroundWaiting: false, status: "idle" as const };
    const updated = makeNode("node-a", "主机 A", { threads: [done] });
    await act(async () => {
      wb.useWorkbench.setState({ nodes: { "node-a": updated } });
      root.render(h(ActiveThreadView, { node: updated, thread: done, drawer: false, toggleDrawer: vi.fn() }));
    });
    expect(host.querySelector('[data-testid="thread-background-waiting"]')).toBeNull();

    // 5b. MascotSettingsBlock error AlertBanner
    const winWithDesktop = window as unknown as { synDesktop?: unknown };
    const prevSynDesktop = winWithDesktop.synDesktop;
    winWithDesktop.synDesktop = {
      mascotGetState: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    try {
      await act(async () => {
        root.render(h(MascotSettingsBlock));
      });
      await flush();

      const mascotBlock = host.querySelector('[data-testid="mascot-settings-block"]')!;
      expect(mascotBlock).toBeTruthy();
      expect(mascotBlock.textContent).toContain("桌面小桌宠状态暂不可用");
      const mascotDismiss = mascotBlock.querySelector<HTMLButtonElement>('[data-testid="alert-banner-dismiss"]')!;
      expect(mascotDismiss).toBeTruthy();
      await act(async () => mascotDismiss.click());
      expect(mascotBlock.textContent).not.toContain("桌面小桌宠状态暂不可用");
      expect(mascotBlock.querySelector('[data-testid="alert-banner-dismiss"]')).toBeNull();
    } finally {
      winWithDesktop.synDesktop = prevSynDesktop;
    }
  });
});
