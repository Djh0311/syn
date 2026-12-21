// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import type { DiscussionRoom, DiscussionRoomDetailResponse } from "../src/shared/contracts/rooms";
import { GatewayQuotasResponse, KernelSnapshot } from "../src/shared/protocol";
import { CreateRoomModal } from "../src/renderer/features/bots/rooms/CreateRoomModal";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { RoomConclusionExportModal } from "../src/renderer/features/bots/rooms/RoomConclusionExportModal";
import { RoomGroupAvatar } from "../src/renderer/features/bots/rooms/RoomGroupAvatar";
import { RoomMemberDock } from "../src/renderer/features/bots/rooms/RoomMemberDock";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { collectCollapsedTrayThreads } from "../src/renderer/widgets/AppShell/CollapsedThreadTray";
import { collectMentionThreads } from "../src/renderer/widgets/ChatCore/ComposerPopover";
import { clearQuotaStore, publishNodeQuota } from "../src/renderer/store/quotaStore";
import { ROOM_DRAFTS_STORAGE_KEY, ROOM_DRAFT_WATERMARKS_STORAGE_KEY, hydrateRoomDraftFromRemote, useRoomDraft } from "../src/renderer/store/roomDraft";
import { clearDiscussionRoom, parseRoomDeepLink } from "../src/renderer/store/roomsClient";
import { applyRoomDetail, applyWsEvent, resetRoomsStoreForTests, useRoomDetail } from "../src/renderer/store/roomsStore";
import { collectBotThreads, collectUserThreads, isBotThread, isNormalChatThread } from "../src/renderer/store/viewThreadMemory";
import * as wb from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const NOW = "2026-12-15T01:00:00.000Z";

function makeSnapshot(extraThreads: Array<Record<string, unknown>> = []) {
  return KernelSnapshot.parse({
    machine: { machineId: "m-local", displayName: "本机节点", hostname: "local-host", osKind: "linux" },
    epoch: "e1",
    seq: 1,
    projects: [
      { projectId: "sys-1", machineId: "m-local", name: "系统", cwd: "/tmp/sys", isSystem: true, createdAt: NOW, updatedAt: NOW },
      { projectId: "proj-1", machineId: "m-local", name: "核心业务项目", cwd: "/tmp/proj1", createdAt: NOW, updatedAt: NOW },
    ],
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        automationAllowed: true,
        defaultModelId: "gemini-4-neon",
        models: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "high"], defaultEffort: "high" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "opencode",
        label: "OpenCode",
        command: "opencode",
        installed: true,
        automationAllowed: true,
        defaultModelId: "opencode/big-pickle",
        models: [{ modelId: "opencode/big-pickle", name: "Big Pickle", efforts: ["default", "high"], defaultEffort: "default" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "claude",
        label: "Claude",
        command: "claude",
        installed: true,
        automationAllowed: true,
        defaultModelId: "claude-sonnet",
        models: [{ modelId: "claude-sonnet", name: "Claude Sonnet", efforts: ["default", "high"], defaultEffort: "default" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    threads: extraThreads,
    bots: [
      {
        botId: "b1", name: "总控助理", entryId: "agy", modelId: "gemini-4-neon", effort: "high", mode: "persistent",
        recipeFile: "/tmp/r1.md", maxNativeCompacts: 1, compactTriggerRatio: 0.5, postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.55, nativeCompactCount: 0, status: "idle", createdAt: NOW, updatedAt: NOW,
      },
      {
        botId: "b2", name: "架构师", entryId: "opencode", modelId: "opencode/big-pickle", effort: "high", mode: "persistent",
        recipeFile: "/tmp/r2.md", maxNativeCompacts: 1, compactTriggerRatio: 0.5, postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.55, nativeCompactCount: 0, status: "idle", createdAt: NOW, updatedAt: NOW,
      },
      {
        botId: "b3", name: "安全审计", entryId: "claude", modelId: "claude-sonnet", effort: "high", mode: "persistent",
        recipeFile: "/tmp/r3.md", maxNativeCompacts: 1, compactTriggerRatio: 0.5, postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.55, nativeCompactCount: 0, status: "idle", createdAt: NOW, updatedAt: NOW,
      },
    ],
    schedules: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeRoom(overrides?: Partial<DiscussionRoom>): DiscussionRoom {
  return {
    roomId: "room-w1a",
    title: "Wave1A 会诊群",
    mode: "blind",
    evalMode: false,
    targetProjectId: "proj-1",
    members: [
      { memberId: "m1", label: "总控助理", entryId: "agy", modelId: "gemini-4-neon", effort: "high", enabled: true },
      { memberId: "m2", label: "架构师", entryId: "opencode", modelId: "opencode/big-pickle", effort: "high", enabled: true },
      { memberId: "m3", label: "安全审计", entryId: "claude", modelId: "claude-sonnet", effort: "high", enabled: true },
    ],
    archived: false,
    messages: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function mountBox() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const backup = wb.useWorkbench.getState();
  onTestFinished(() => {
    act(() => root.unmount());
    wb.useWorkbench.setState(backup, true);
    host.remove();
  });
  return { host, root };
}

describe("Wave 1A Rooms Frontend UI", () => {
  afterEach(() => {
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    clearQuotaStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("supports 6-member create with evalMode, 3x2 avatar grid, and existing-room add-member preserving signatures", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const snapshot = makeSnapshot();
    const { host, root } = mountBox();
    wb.useWorkbench.setState({
      nodes: { "n1": { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    let createBody: Record<string, unknown> | undefined;
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        if (reqPath === "/api/rooms") {
          createBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return schema.parse(makeRoom({
            roomId: "room-6",
            evalMode: Boolean(createBody.evalMode),
            members: (createBody.members as DiscussionRoom["members"]).map((m, i) => ({ ...m, memberId: m.memberId ?? `m${i + 1}` })),
          }));
        }
        throw new Error(`Unexpected ${reqPath}`);
      },
    } as never);

    // 1. CreateRoomModal: 6-member cap + evalMode switch
    const onClose = vi.fn();
    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose, defaultNodeId: "n1" })));

    const evalRow = document.querySelector('[data-testid="create-room-eval-mode-row"]')!;
    const selectedStrip = document.querySelector('[data-testid="create-room-selected-strip"]')!;
    expect(Boolean(evalRow.compareDocumentPosition(selectedStrip) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const evalSwitch = document.querySelector<HTMLButtonElement>('[data-testid="create-room-eval-mode-switch"]')!;
    await act(async () => evalSwitch.click());

    // Pick 3rd bot (b3) -> 3/6
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="pick-bot-b3"]')?.click());
    // Add 3 more via inline model picker -> 4/6, 5/6, 6/6
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="room-inline-model-picker"] [role="option"]'));
    await act(async () => options[0].click());
    await act(async () => options[0].click());
    await act(async () => options[0].click());
    expect(document.querySelector('[data-testid="create-room-selected-strip"]')?.textContent).toContain("已选成员（6/6）");

    // 7th member triggers warning
    const warnSpy = vi.spyOn(toast, "warning");
    await act(async () => options[0].click());
    expect(warnSpy).toHaveBeenCalledWith("讨论组最多 6 位成员");

    const submitBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => submitBtn.click());
    expect(createBody?.evalMode).toBe(true);
    expect(createBody?.members as unknown[]).toHaveLength(6);

    // 2. RoomGroupAvatar renders 3x2 grid for 5-6 members
    await act(async () => root.render(h(RoomGroupAvatar, { members: (createBody!.members as DiscussionRoom["members"]) })));
    expect(host.firstElementChild?.className).toContain("grid-cols-3");

    // 3. RoomMemberDock add-member preserves existing memberIds & stops at 6
    const onUpdateMembers = vi.fn();
    const onToggleEvalMode = vi.fn();
    const baseMembers = makeRoom().members;
    await act(async () => root.render(h(RoomMemberDock, {
      nodeId: "n1",
      open: true,
      members: baseMembers,
      entries: snapshot.entries,
      bots: snapshot.bots,
      evalMode: false,
      expandedMemberId: null,
      hasActiveStreams: false,
      hasPendingDraft: false,
      archived: false,
      onClose: vi.fn(),
      onToggleExpand: vi.fn(),
      onUpdateMembers,
      onToggleEvalMode,
    })));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dock-eval-mode-switch"]')!.click());
    expect(onToggleEvalMode).toHaveBeenCalledWith(true);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dock-add-member-btn"]')!.click());
    const labelInput = host.querySelector<HTMLInputElement>('[data-testid="dock-add-member-label"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(labelInput, "风控专家");
      labelInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dock-add-member-confirm-btn"]')!.click());
    expect(onUpdateMembers).toHaveBeenCalledTimes(1);
    const updatedMembers = onUpdateMembers.mock.calls[0][0] as DiscussionRoom["members"];
    expect(updatedMembers).toHaveLength(4);
    expect(updatedMembers.slice(0, 3)).toEqual(baseMembers);
    expect(updatedMembers[3].memberId).toBe("m4");
    expect(updatedMembers[3].label).toBe("风控专家");

    // When 6 members present, shows 已满 6 席
    const sixMembers = Array.from({ length: 6 }, (_, i) => ({ memberId: `m${i + 1}`, label: `席位${i + 1}`, entryId: "agy", enabled: true }));
    await act(async () => root.render(h(RoomMemberDock, {
      nodeId: "n1", open: true, members: sixMembers, entries: snapshot.entries, expandedMemberId: null,
      hasActiveStreams: false, hasPendingDraft: false, archived: false, onClose: vi.fn(), onToggleExpand: vi.fn(), onUpdateMembers: vi.fn(),
    })));
    expect(host.querySelector('[data-testid="dock-members-full"]')?.textContent).toContain("已满 6 席");
  });

  it("renders per-seat account SelectMenu for agy, machine hint for opencode, and omits for claude", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const snapshot = makeSnapshot();
    const { host, root } = mountBox();
    publishNodeQuota("n1", 1, GatewayQuotasResponse.parse({
      at: NOW,
      machine: snapshot.machine,
      sources: [
        {
          id: "agy",
          name: "AGY",
          canonicalBrandId: "agy",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "alpha@example.com", label: "alpha@example.com", available: true, state: "ready", windows: [], primaryRemainingPct: 90 },
            { id: "beta@example.com", label: "beta@example.com", available: true, state: "ready", windows: [], primaryRemainingPct: 50 },
          ],
        },
      ],
    }));

    const members = makeRoom().members;
    const onSwitchMemberAccount = vi.fn();

    // 1. agy seat -> SelectMenu + switch account
    await act(async () => root.render(h(RoomMemberDock, {
      nodeId: "n1", open: true, members, entries: snapshot.entries, expandedMemberId: "m1",
      hasActiveStreams: false, hasPendingDraft: false, archived: false,
      onClose: vi.fn(), onToggleExpand: vi.fn(), onUpdateMembers: vi.fn(), onSwitchMemberAccount,
    })));
    const accountTrigger = host.querySelector<HTMLButtonElement>('[aria-label="总控助理 独立账号"]')!;
    expect(accountTrigger).toBeTruthy();
    vi.spyOn(accountTrigger, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 120, 160, 28));
    await act(async () => accountTrigger.click());
    const opt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes("al***a@example.com"))!;
    expect(opt).toBeTruthy();
    await act(async () => opt.click());
    expect(onSwitchMemberAccount).toHaveBeenCalledWith("m1", "alpha@example.com");

    // 2. opencode seat -> clear hint
    await act(async () => root.render(h(RoomMemberDock, {
      nodeId: "n1", open: true, members, entries: snapshot.entries, expandedMemberId: "m2",
      hasActiveStreams: false, hasPendingDraft: false, archived: false,
      onClose: vi.fn(), onToggleExpand: vi.fn(), onUpdateMembers: vi.fn(), onSwitchMemberAccount,
    })));
    expect(host.querySelector('[data-testid="seat-account-hint-m2"]')?.textContent).toContain("OpenCode 仅支持整机切号");

    // 3. claude seat -> omitted
    await act(async () => root.render(h(RoomMemberDock, {
      nodeId: "n1", open: true, members, entries: snapshot.entries, expandedMemberId: "m3",
      hasActiveStreams: false, hasPendingDraft: false, archived: false,
      onClose: vi.fn(), onToggleExpand: vi.fn(), onUpdateMembers: vi.fn(), onSwitchMemberAccount,
    })));
    expect(host.querySelector('[data-testid="seat-account-control-m3"]')).toBeNull();
    expect(host.querySelector('[data-testid="seat-account-hint-m3"]')).toBeNull();
  });

  it("persists room drafts across reload, hydrates remote room.draft, and debounces PUT /draft", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    vi.useFakeTimers();

    const putCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        if (reqPath.endsWith("/draft") && init?.method === "PUT") {
          const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          putCalls.push(body);
          return schema.parse({ ok: true, draft: body });
        }
        throw new Error(`Unexpected ${reqPath}`);
      },
    } as never);

    const { root } = mountBox();
    let api!: ReturnType<typeof useRoomDraft>;
    function Probe({ roomId }: { roomId: string }) {
      api = useRoomDraft("n1", roomId);
      return h("div", null, api.draft.prompt);
    }
    await act(async () => root.render(h(Probe, { roomId: "r-persist" })));

    await act(async () => {
      api.field("prompt")("未发出的长草稿");
      api.field("quotedRoundId")("r-0");
    });
    expect(localStorage.getItem(ROOM_DRAFTS_STORAGE_KEY)).toContain("未发出的长草稿");

    await act(async () => { vi.advanceTimersByTime(650); });
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toMatchObject({ text: "未发出的长草稿", quotedRoundId: "r-0" });

    // Unmount & remount -> draft survives via persisted storage
    await act(async () => root.render(h(Probe, { roomId: "r-other" })));
    expect(api.draft.prompt).toBe("");
    await act(async () => root.render(h(Probe, { roomId: "r-persist" })));
    expect(api.draft.prompt).toBe("未发出的长草稿");
    expect(api.draft.quotedRoundId).toBe("r-0");

    // Remote draft hydrates empty room
    hydrateRoomDraftFromRemote("n1", "r-remote", {
      text: "远端恢复草稿", quotedRoundId: null, quotedRoundTargetMemberId: null, quotedMessageIds: ["msg-1"],
    });
    await act(async () => root.render(h(Probe, { roomId: "r-remote" })));
    expect(api.draft.prompt).toBe("远端恢复草稿");
    expect(api.draft.quotedMessageIds).toEqual(["msg-1"]);
  });

  it("handles blind isolation masking, stop-seat, partial summarize, error classification + retry-seat, steward card, and 3-section export modal", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const snapshot = makeSnapshot();
    const { host, root } = mountBox();
    wb.useWorkbench.setState({
      nodes: { "n1": { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    const postCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let currentRoom: DiscussionRoomDetailResponse = {
      ...makeRoom({
        // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
        stewardEnabled: true,
        unrevealedRoundIds: ["r1"],
        messages: [
          { messageId: "u1", kind: "user", roundId: "r1", mode: "blind", content: "评审登录方案", status: "ok", createdAt: NOW },
          {
            messageId: "a1", kind: "blind_answer", roundId: "r1", mode: "blind", memberId: "m1", memberLabel: "总控助理",
            entryId: "agy", content: "SECRET_PEER_ANSWER_1", status: "ok", createdAt: NOW,
          },
          {
            messageId: "a3", kind: "blind_answer", roundId: "r1", mode: "blind", memberId: "m3", memberLabel: "安全审计",
            entryId: "claude", account: "sec@example.com", content: "", status: "error",
            error: "达到每分钟请求上限", errorCategory: "quota_rate_limit", createdAt: NOW,
          },
        ],
      }),
      activeStreams: [
        {
          roundId: "r1", memberId: "m2", memberLabel: "架构师", entryId: "opencode",
          kind: "blind_answer", phase: "delta", content: "SECRET_STREAM_2", masked: true, seq: 1, startedAt: NOW,
        },
      ],
    };

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (reqPath === "/api/rooms/room-w1a" && method === "GET") return schema.parse(currentRoom);
        postCalls.push({ path: reqPath, body });
        if (reqPath.endsWith("/stop-seat")) {
          currentRoom = { ...currentRoom, activeStreams: [] };
          return schema.parse({ ok: true, roomId: "room-w1a", roundId: "r1", memberId: "m2", stopped: true, room: currentRoom });
        }
        if (reqPath.endsWith("/summarize")) {
          const stewardMsg = {
            messageId: "st-1", kind: "steward_summary" as const, roundId: "r1", mode: "blind" as const,
            memberId: "m1", memberLabel: "总控助理", entryId: "agy", content: "汇总完成", status: "ok" as const,
            steward: {
              consensus: ["采用短效 Token + 刷新令牌 [#1 总控助理]"],
              divergences: ["是否强制设备绑定 [#2 架构师]"],
              pendingDecisions: ["确认 Token 有效期 7 天还是 14 天"],
              suggestions: ["增加风控限频日志"],
              suggestedFollowUps: [{ label: "追问 #2 架构师", targetMemberIds: ["m2"], prompt: "细化设备绑定成本" }],
              isPartial: true,
              lateUpdatedFromSeats: ["m2"],
            },
            createdAt: NOW,
          };
          currentRoom = { ...currentRoom, unrevealedRoundIds: [], messages: [...currentRoom.messages, stewardMsg], activeStreams: [] };
          return schema.parse({ room: currentRoom, roundId: "r1", newMessages: [stewardMsg] });
        }
        if (reqPath.endsWith("/retry")) {
          const retried = {
            messageId: "a3-retry", kind: "blind_answer" as const, roundId: "r1", mode: "blind" as const,
            memberId: "m3", memberLabel: "安全审计", entryId: "claude", content: "补答完成：已校准限流策略", status: "ok" as const, createdAt: NOW,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, retried] };
          return schema.parse({ room: currentRoom, roundId: "r1", newMessages: [retried] });
        }
        if (reqPath.endsWith("/approve")) {
          const approved = {
            messageId: "app-1", kind: "conclusion_approved" as const, roundId: "r1", mode: "blind" as const,
            content: "采用短效 Token + 刷新令牌", approvedItems: ["采用短效 Token + 刷新令牌"], status: "ok" as const, createdAt: NOW,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, approved] };
          return schema.parse({ ok: true, room: currentRoom, approvedItems: approved.approvedItems, memoryWritebackCount: 2, memoryWritebackSkippedEval: false });
        }
        if (reqPath.endsWith("/export-conclusion")) {
          const receipt = {
            exportId: "exp-1", roomId: "room-w1a", roundId: "r1", targetProjectId: "proj-1", targetProjectName: "核心业务项目",
            fileRelPath: ".syn/conclusions/room-w1a-r1.md", backlink: "syn://rooms/room-w1a?round=r1",
            mode: body.mode as "dispatch_supervisor" | "save_followup", dispatchedThreadId: body.mode === "dispatch_supervisor" ? "th-sup-1" : null,
            memoryWritebackCount: 1, exportedAt: NOW,
          };
          currentRoom = { ...currentRoom, exports: [...(currentRoom.exports ?? []), receipt] };
          return schema.parse({ ok: true, exportReceipt: receipt, room: currentRoom });
        }
        throw new Error(`Unexpected ${method} ${reqPath}`);
      },
    } as never);

    applyRoomDetail("n1", currentRoom);
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n1", roomId: "room-w1a" })));

    // 1. Blind isolation: neither peer answer nor masked stream text leaks
    expect(host.textContent).not.toContain("SECRET_PEER_ANSWER_1");
    expect(host.textContent).not.toContain("SECRET_STREAM_2");
    expect(host.textContent).toContain("已交卷 · 待全员揭晓");
    expect(host.textContent).toContain("独立作答中");

    // 2. Error classification + masked account badge + 原位补答
    expect(host.querySelector('[data-testid="seat-error-cat-r1-m3"]')?.textContent).toBe("额度限流");
    expect(host.querySelector('[data-testid="seat-account-tag-r1-m3"]')?.textContent).toBe("se***c@example.com");
    expect(host.querySelector('[data-testid="retry-seat-btn-r1-m3"]')).toBeTruthy();

    // 3. Partial summarize button visible while m2 running & m1 answered
    const partialBtn = host.querySelector<HTMLButtonElement>('[data-testid="summarize-ready-btn-r1"]')!;
    expect(partialBtn).toBeTruthy();

    // 4. Stop single seat
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="stop-seat-btn-r1-m2"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/stop-seat") && c.body.memberId === "m2")).toBe(true);

    // 5. Re-seed running m2 briefly & trigger 先按已答完的总结 -> reveals & shows steward card + lateUpdatedFromSeats
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "room-w1a", roundId: "r1", memberId: "m2", kind: "blind_answer", phase: "started", masked: true, seq: 0 });
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="summarize-ready-btn-r1"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/summarize") && c.body.partial === true)).toBe(true);

    // After reveal, peer answer & steward structured card + late arrival badge appear
    expect(host.textContent).toContain("SECRET_PEER_ANSWER_1");
    const stewardCard = host.querySelector('[data-testid="steward-card-r1"]')!;
    expect(stewardCard.textContent).toContain("采用短效 Token + 刷新令牌");
    expect(stewardCard.textContent).toContain("是否强制设备绑定");
    expect(stewardCard.textContent).toContain("确认 Token 有效期 7 天还是 14 天");
    expect(stewardCard.textContent).toContain("慢席已补齐并更新总结");

    // 6. Passive follow-up chip populates textarea WITHOUT auto-sending
    const sendCallsBefore = postCalls.filter((c) => c.path.endsWith("/mention")).length;
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="steward-followup-chip-r1-0"]')!.click());
    expect(postCalls.filter((c) => c.path.endsWith("/mention")).length).toBe(sendCallsBefore);
    expect(host.querySelector("textarea")!.value).toContain("@架构师 细化设备绑定成本");

    // 7. Single-seat retry
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="retry-seat-btn-r1-m3"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/retry") && c.body.memberId === "m3")).toBe(true);
    expect(host.textContent).toContain("补答完成：已校准限流策略");

    // 8. Approve conclusion button
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="approve-conclusion-btn-r1"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/approve") && c.body.approveAll === true)).toBe(true);
    expect(host.querySelector('[data-testid="round-approved-banner-r1"]')).toBeTruthy();

    // 9. Export modal: both buttons (`交给项目主管开干` & `先存进项目后续`)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="export-conclusion-btn-r1"]')!.click());
    const modal = document.querySelector('[data-testid="room-conclusion-export-modal"]')!;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain("syn://rooms/room-w1a?round=r1");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="export-approve-all-btn"]')!.click());
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-pending"]')!.value).toBe("");
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-approved"]')!.value).toContain("确认 Token 有效期 7 天还是 14 天");

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="export-dispatch-btn"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/export-conclusion") && c.body.mode === "dispatch_supervisor")).toBe(true);
    expect(host.querySelector('[data-testid="export-receipt-chip-exp-1"]')?.textContent).toContain(".syn/conclusions/room-w1a-r1.md");
    expect(host.querySelector('[data-testid="open-dispatched-thread-exp-1"]')).toBeTruthy();

    // Also test standalone modal save_followup mode
    const submitExport = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(h(RoomConclusionExportModal, {
      open: true, roomId: "room-w1a", roundId: "r1", projects: snapshot.projects,
      defaultProjectId: "proj-1", steward: { consensus: ["已定方案"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
      onClose: vi.fn(), onSubmit: submitExport,
    })));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="export-save-followup-btn"]')!.click());
    expect(submitExport).toHaveBeenCalledWith(expect.objectContaining({ mode: "save_followup", targetProjectId: "proj-1" }));
  });

  it("enforces zero-leakage for originKind === 'room' threads across Sidebar, Tray, ArchivedView, ComposerPopover, and viewThreadMemory", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const roomThread = {
      threadId: "th-room-secret",
      projectId: "proj-1",
      title: "LEAK_GUARD_ROOM_SUBCHANNEL",
      entryId: "agy",
      botId: "b1",
      originKind: "room" as const,
      status: "running" as const,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      lastActivityAt: NOW,
    };
    const archivedRoomThread = {
      ...roomThread,
      threadId: "th-room-arch",
      title: "LEAK_GUARD_ARCHIVED_ROOM",
      status: "idle" as const,
      archived: true,
    };
    const normalThread = {
      threadId: "th-normal",
      projectId: "proj-1",
      title: "VISIBLE_NORMAL_THREAD",
      entryId: "agy",
      originKind: "user" as const,
      status: "idle" as const,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      lastActivityAt: NOW,
    };

    const snapshot = makeSnapshot([roomThread, archivedRoomThread, normalThread]);
    const nodes = {
      n1: { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" as const },
    };

    // 1. viewThreadMemory helpers
    expect(isBotThread(roomThread as never)).toBe(false);
    expect(isNormalChatThread(roomThread as never, snapshot.projects[1])).toBe(false);
    expect(collectUserThreads(nodes).map((x) => x.threadId)).toEqual(["th-normal"]);
    expect(collectBotThreads(nodes)).toEqual([]);

    // 2. CollapsedThreadTray collector
    expect(collectCollapsedTrayThreads([nodes.n1], {} as never).map((x) => x.thread.threadId)).not.toContain("th-room-secret");

    // 3. ComposerPopover @thread candidates
    const mentionCands = collectMentionThreads({
      query: "",
      currentNodeId: "n1",
      snapshot,
      allNodes: nodes,
      refs: [],
      includeArchived: true,
      includeCrossNode: true,
    });
    expect(mentionCands.map((c) => c.thread.threadId)).toEqual(["th-normal"]);

    // 4. Sidebar rendered DOM & ArchivedView rendered DOM
    const { host, root } = mountBox();
    wb.useWorkbench.setState({ nodes, selected: { nodeId: "n1", threadId: "th-normal" } });
    await act(async () => root.render(h(Sidebar, {
      view: "chat", setView: vi.fn(), theme: "dark", toggleTheme: vi.fn(),
      openDialog: vi.fn(), openSearch: vi.fn(), onNewChat: vi.fn(),
      quotaOpen: false, onOpenQuota: vi.fn(), botOpen: false, toggleBot: vi.fn(),
      collapsed: false, onSelectBot: vi.fn(),
    })));
    expect(host.textContent).toContain("VISIBLE_NORMAL_THREAD");
    expect(host.textContent).not.toContain("LEAK_GUARD_ROOM_SUBCHANNEL");

    await act(async () => root.render(h(ArchivedView, { openThread: vi.fn() })));
    expect(host.textContent).not.toContain("LEAK_GUARD_ARCHIVED_ROOM");

    // 5. Deep link parser
    expect(parseRoomDeepLink("syn://rooms/room-w1a?round=r2")).toEqual({ roomId: "room-w1a", roundId: "r2" });
  });

  it("P0-02: RoomConclusionExportModal submits authoritative edited sections and approveAllWithoutObjection=false after demoting an item back to pending", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const snapshot = makeSnapshot();
    const { root } = mountBox();
    const submitExport = vi.fn().mockResolvedValue(undefined);

    await act(async () => root.render(h(RoomConclusionExportModal, {
      open: true,
      roomId: "room-w1a",
      roundId: "r1",
      projects: snapshot.projects,
      defaultProjectId: "proj-1",
      steward: {
        consensus: ["已定项 A"],
        divergences: [],
        pendingDecisions: ["待拍板项 B", "待拍板项 C"],
        suggestions: ["建议 D"],
        suggestedFollowUps: [],
      },
      onClose: vi.fn(),
      onSubmit: submitExport,
    })));

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="export-approve-all-btn"]')!.click());
    const approvedArea = document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-approved"]')!;
    const pendingArea = document.querySelector<HTMLTextAreaElement>('[data-testid="export-section-pending"]')!;
    expect(approvedArea.value).toContain("待拍板项 C");
    expect(pendingArea.value).toBe("");

    // User demotes "待拍板项 C" back into 待拍板
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(approvedArea, "已定项 A\n待拍板项 B");
      approvedArea.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(pendingArea, "待拍板项 C");
      pendingArea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="export-dispatch-btn"]')!.click());
    expect(submitExport).toHaveBeenCalledTimes(1);
    expect(submitExport).toHaveBeenCalledWith(expect.objectContaining({
      mode: "dispatch_supervisor",
      approveAllWithoutObjection: false,
      sections: {
        approved: ["已定项 A", "待拍板项 B"],
        pending: ["待拍板项 C"],
        suggestions: ["建议 D"],
      },
    }));
  });

  it("P1-12 + visual polish: partial summarize uses __steward__ stream key without overwriting m1/m2 and masks seat email consistently", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const snapshot = makeSnapshot();
    const { host, root } = mountBox();
    wb.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    let resolveSummarize!: (v: unknown) => void;
    let currentRoom: DiscussionRoomDetailResponse = {
      ...makeRoom({
        // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
        stewardEnabled: true,
        messages: [
          { messageId: "u1", kind: "user", roundId: "r1", mode: "blind", content: "并发流式测试", status: "ok", createdAt: NOW },
          {
            messageId: "a3", kind: "blind_answer", roundId: "r1", mode: "blind", memberId: "m3", memberLabel: "安全审计",
            entryId: "claude", account: "acct-alpha@demo.test", content: "M3已答完", status: "ok", createdAt: NOW,
          },
        ],
      }),
      activeStreams: [
        {
          roundId: "r1", memberId: "m1", memberLabel: "总控助理", entryId: "agy",
          kind: "blind_answer", phase: "delta", content: "M1流式输出中", seq: 1, startedAt: NOW,
        },
        {
          roundId: "r1", memberId: "m2", memberLabel: "架构师", entryId: "opencode",
          kind: "blind_answer", phase: "delta", content: "M2流式输出中", seq: 1, startedAt: NOW,
        },
      ],
    };

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (reqPath === "/api/rooms/room-w1a" && method === "GET") return schema.parse(currentRoom);
        if (reqPath.endsWith("/summarize") && method === "POST") {
          return schema.parse(await new Promise((r) => { resolveSummarize = r; }));
        }
        throw new Error(`Unexpected ${method} ${reqPath}`);
      },
    } as never);

    let latestDetail: ReturnType<typeof useRoomDetail>;
    function Harness() {
      latestDetail = useRoomDetail("n1", "room-w1a");
      return h(DiscussionRoomView, { nodeId: "n1", roomId: "room-w1a" });
    }

    applyRoomDetail("n1", currentRoom);
    await act(async () => root.render(h(Harness)));

    // Visual polish #1: email local-part masked consistently (`acct-alpha@demo.test` -> `ac***a@demo.test`) & no `取消本轮`
    expect(host.querySelector('[data-testid="seat-account-tag-r1-m3"]')?.textContent).toBe("ac***a@demo.test");
    expect(host.textContent).not.toContain("取消本轮");

    // Click 先按已答完的总结 while m1 and m2 are streaming
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="summarize-ready-btn-r1"]')!.click());

    // Optimistic steward stream uses __steward__ and NEVER overwrites m1 or m2
    expect(latestDetail?.activeStreams["r1::m1"]?.content).toBe("M1流式输出中");
    expect(latestDetail?.activeStreams["r1::m2"]?.content).toBe("M2流式输出中");
    // 旧预期（AI 管家）→ 新预期（AI 大管家）
    expect(latestDetail?.activeStreams["r1::__steward__"]).toMatchObject({
      memberId: "__steward__",
      memberLabel: "AI 大管家",
      kind: "steward_summary",
    });
    const streamingStewardHeader = host.querySelector('[data-testid="judge-card-streaming-r1"]')?.textContent ?? "";
    expect(streamingStewardHeader).toContain("AI 大管家");
    expect(streamingStewardHeader).not.toContain("大管家总结 · ");
    expect(host.querySelector('[data-testid="stop-seat-btn-r1-m1"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="stop-seat-btn-r1-m2"]')).toBeTruthy();

    // Backend confirms async streaming for __steward__, followed by WS deltas and done
    await act(async () => {
      resolveSummarize({
        room: currentRoom,
        roundId: "r1",
        newMessages: [],
        streaming: true,
        activeMemberIds: ["__steward__"],
      });
      await Promise.resolve();
    });

    const stewardMsg = {
      messageId: "st-stream-1", kind: "steward_summary" as const, roundId: "r1", mode: "blind" as const,
      memberId: "__steward__", memberLabel: "AI 管家", entryId: "agy", content: "管家部分汇总完成", status: "ok" as const,
      steward: { consensus: ["先采纳 M3 方案"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [], isPartial: true },
      createdAt: NOW,
    };
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "room-w1a", roundId: "r1", attemptId: "st-stream-1", memberId: "__steward__", kind: "steward_summary", phase: "started", seq: 0 });
      applyWsEvent("n1", { type: "room-stream", roomId: "room-w1a", roundId: "r1", attemptId: "st-stream-1", memberId: "__steward__", kind: "steward_summary", phase: "delta", delta: "汇总中", seq: 1 });
      applyWsEvent("n1", { type: "room-stream", roomId: "room-w1a", roundId: "r1", attemptId: "st-stream-1", memberId: "__steward__", kind: "steward_summary", phase: "done", seq: 2, message: stewardMsg });
    });

    expect(latestDetail?.activeStreams["r1::m1"]?.content).toBe("M1流式输出中");
    expect(latestDetail?.activeStreams["r1::m2"]?.content).toBe("M2流式输出中");
    expect(latestDetail?.activeStreams["r1::__steward__"]).toBeUndefined();
    expect(host.querySelector('[data-testid="steward-card-r1"]')?.textContent).toContain("先采纳 M3 方案");
  });

  it("P2-01: clearSent cancels pending debounce, serializes PUT /draft, persists watermark, and blocks stale remote draft resurrection", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T04:00:00.000Z"));

    const putCalls: Array<{ body: Record<string, unknown> }> = [];
    let releaseSlowPut!: () => void;
    let slowNextPut = false;
    let rejectNextPut = false;

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        if (reqPath.endsWith("/draft") && init?.method === "PUT") {
          const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          putCalls.push({ body });
          if (slowNextPut) {
            slowNextPut = false;
            await new Promise<void>((r) => { releaseSlowPut = r; });
          }
          if (rejectNextPut) {
            rejectNextPut = false;
            throw new Error("remote PUT failed");
          }
          return schema.parse({ ok: true, draft: body });
        }
        throw new Error(`Unexpected ${reqPath}`);
      },
    } as never);

    const { root } = mountBox();
    let api!: ReturnType<typeof useRoomDraft>;
    function Probe({ roomId }: { roomId: string }) {
      api = useRoomDraft("n1", roomId);
      return h("div", null, api.draft.prompt);
    }

    await act(async () => root.render(h(Probe, { roomId: "r-clear-guard" })));

    // 1. Slow initial debounced PUT is in-flight when user edits and then clearSent() runs
    slowNextPut = true;
    await act(async () => { api.field("prompt")("草稿v1"); });
    await act(async () => { vi.advanceTimersByTime(650); });
    expect(putCalls).toHaveLength(1);
    expect(typeof putCalls[0].body.updatedAt).toBe("string");

    // Queue another edit debounce, then clearSent() while slowPut is still in flight and clear PUT will fail
    vi.setSystemTime(new Date("2026-12-15T04:01:00.000Z"));
    await act(async () => { api.field("prompt")("草稿v2未发"); });
    rejectNextPut = true;
    vi.setSystemTime(new Date("2026-12-15T04:02:00.000Z"));
    await act(async () => { api.clearSent(); });

    expect(api.draft.prompt).toBe("");
    expect(localStorage.getItem(ROOM_DRAFT_WATERMARKS_STORAGE_KEY)).toBeTruthy();

    // Second PUT (clear) must wait for first slow PUT to settle (serialized)
    expect(putCalls).toHaveLength(1);

    // Even while clear PUT is in flight, remote draft hydration must be rejected
    hydrateRoomDraftFromRemote("n1", "r-clear-guard", {
      text: "远端飞行中复活",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
      updatedAt: "2026-12-15T04:05:00.000Z",
    });
    expect(api.draft.prompt).toBe("");

    await act(async () => {
      releaseSlowPut();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(putCalls).toHaveLength(2);
    expect(putCalls[1].body).toMatchObject({ text: "", updatedAt: "2026-12-15T04:02:00.000Z" });

    // Pending debounce timer for "草稿v2未发" was cancelled and never fires
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(putCalls).toHaveLength(2);

    // After failed remote clear + stale GET response (both older updatedAt & missing updatedAt), draft stays cleared!
    hydrateRoomDraftFromRemote("n1", "r-clear-guard", {
      text: "旧远端草稿复活",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
      updatedAt: "2026-12-15T04:00:00.000Z",
    });
    hydrateRoomDraftFromRemote("n1", "r-clear-guard", {
      text: "无时间戳旧草稿",
      quotedRoundId: null,
      quotedRoundTargetMemberId: null,
      quotedMessageIds: [],
    });
    await act(async () => root.render(h(Probe, { roomId: "r-other" })));
    await act(async () => root.render(h(Probe, { roomId: "r-clear-guard" })));
    expect(api.draft.prompt).toBe("");
  });

  it("wires AI Steward frontend seam: default-off create, off-state hides dock/@ but keeps explicit summon, on-state supports dock @insert and quick summon", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 360, 240, 32));

    const snapshot = makeSnapshot();
    const { host, root } = mountBox();
    wb.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    const createBodies: Array<Record<string, unknown>> = [];
    const postCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const historicalStewardMsg = {
      messageId: "st-hist-1",
      kind: "steward_summary" as const,
      roundId: "r1",
      mode: "blind" as const,
      memberId: "__steward__",
      memberLabel: "AI 大管家",
      entryId: "agy",
      content: "## 共识\n- 历史共识保留展示\n## 待拍板\n- 历史待拍板项",
      status: "ok" as const,
      steward: {
        consensus: ["历史共识保留展示"],
        divergences: [],
        pendingDecisions: ["历史待拍板项"],
        suggestions: [],
        suggestedFollowUps: [],
      },
      createdAt: NOW,
    };

    let currentRoom: DiscussionRoomDetailResponse = {
      ...makeRoom({
        roomId: "room-steward-ui",
        stewardEnabled: false,
        messages: [
          { messageId: "u1", kind: "user", roundId: "r1", mode: "blind", content: "第一轮议题", status: "ok", createdAt: NOW },
          {
            messageId: "a1", kind: "blind_answer", roundId: "r1", mode: "blind", memberId: "m1", memberLabel: "总控助理",
            entryId: "agy", content: "总控观点", status: "ok", createdAt: NOW,
          },
          historicalStewardMsg,
        ],
      }),
    };

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (reqPath === "/api/rooms" && method === "POST") {
          createBodies.push(body);
          return schema.parse(makeRoom({ roomId: `room-created-${createBodies.length}`, stewardEnabled: Boolean(body.stewardEnabled) }));
        }
        if (reqPath === "/api/rooms/room-steward-ui" && method === "GET") return schema.parse(currentRoom);
        postCalls.push({ path: reqPath, body });
        if (reqPath.endsWith("/approve")) {
          const approved = {
            messageId: "app-hist", kind: "conclusion_approved" as const, roundId: "r1", mode: "blind" as const,
            content: "历史共识保留展示", approvedItems: ["历史共识保留展示"], status: "ok" as const, createdAt: NOW,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, approved] };
          return schema.parse({ ok: true, room: currentRoom, approvedItems: approved.approvedItems, memoryWritebackCount: 0, memoryWritebackSkippedEval: false });
        }
        if (reqPath.endsWith("/summarize")) {
          const sumMsg = {
            ...historicalStewardMsg,
            messageId: `st-new-${postCalls.length}`,
            content: `## 共识\n- 收到指令：${String(body.prompt ?? "默认总结")}`,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, sumMsg] };
          return schema.parse({ room: currentRoom, roundId: String(body.roundId ?? "r1"), newMessages: [sumMsg], streaming: false });
        }
        if (reqPath.endsWith("/mention")) {
          return schema.parse({ room: currentRoom, roundId: `r-mention-${postCalls.length}`, newMessages: [], streaming: false, activeMemberIds: [] });
        }
        throw new Error(`Unexpected ${method} ${reqPath}`);
      },
    } as never);

    // 1. CreateRoomModal defaults stewardEnabled: false; toggling switch submits true
    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose: vi.fn(), defaultNodeId: "n1" })));
    const createStewardSwitch = document.querySelector<HTMLButtonElement>('[data-testid="create-room-steward-switch"]')!;
    expect(createStewardSwitch.getAttribute("aria-checked")).toBe("false");
    const submitBtn1 = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => submitBtn1.click());
    expect(createBodies[0]?.stewardEnabled).toBe(false);

    await act(async () => root.render(h(CreateRoomModal, { open: false, onClose: vi.fn(), defaultNodeId: "n1" })));
    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose: vi.fn(), defaultNodeId: "n1" })));
    const createStewardSwitch2 = document.querySelector<HTMLButtonElement>('[data-testid="create-room-steward-switch"]')!;
    await act(async () => createStewardSwitch2.click());
    expect(createStewardSwitch2.getAttribute("aria-checked")).toBe("true");
    const submitBtn2 = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => submitBtn2.click());
    expect(createBodies[1]?.stewardEnabled).toBe(true);

    // 2. Steward OFF: no dock-member-steward; v0.3.13 still shows explicit @AI大管家 mention candidate ("手动 @ 才上场"), one-shot summon and historical approval
    applyRoomDetail("n1", currentRoom);
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n1", roomId: "room-steward-ui" })));
    expect(host.querySelector('[data-testid="dock-member-steward"]')).toBeNull();
    expect(host.querySelector('[data-testid="room-summon-steward-btn"]')).toBeTruthy();

    // Switch to mention mode and type "@" -> v0.3.13 intentionally shows explicit @AI大管家 candidate ("手动 @ 才上场") even when auto-steward is off
    const mentionTab = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("@追问"))!;
    await act(async () => mentionTab.click());
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "@");
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const offMentionText = host.querySelector('[data-testid="room-mention-autocomplete"]')?.textContent ?? "";
    expect(offMentionText).toContain("总控助理");
    expect(offMentionText).toContain("AI大管家");
    expect(offMentionText).toContain("手动 @ 才上场");

    // Historical steward_summary card & approve button still work when steward is off
    expect(host.querySelector('[data-testid="steward-card-r1"]')?.textContent).toContain("历史共识保留展示");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="approve-conclusion-btn-r1"]')!.click());
    expect(postCalls.some((c) => c.path.endsWith("/approve") && c.body.roundId === "r1")).toBe(true);

    // 3. Steward ON: dock-member-steward renders, click inserts "@AI大管家 ", steward-only -> /summarize (auto round + prompt), combo -> /mention (includeSteward: true), quick summon works
    currentRoom = { ...currentRoom, stewardEnabled: true };
    applyRoomDetail("n1", currentRoom);
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n1", roomId: "room-steward-ui" })));

    expect(host.querySelector('[data-testid="dock-member-steward"]')).toBeTruthy();
    const textareaOn = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaOn, "");
      textareaOn.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dock-member-steward-mention"]')!.click());
    expect(textareaOn.value).toBe("@AI大管家 ");

    // 3a) v0.3.13: Steward-only "@AI大管家 请收口" routes through POST /mention targeting "__steward__" with includeSteward: true (so user turn persists in chat)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaOn, "@AI大管家 请收口");
      textareaOn.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    const stewardOnlyCall = postCalls.filter((c) => c.path.endsWith("/mention")).at(-1)!;
    expect(stewardOnlyCall).toBeTruthy();
    expect(stewardOnlyCall.body.prompt).toBe("@AI大管家 请收口");
    expect(stewardOnlyCall.body.targetMemberIds).toEqual(["__steward__"]);
    expect(stewardOnlyCall.body.includeSteward).toBe(true);
    expect(postCalls.some((c) => c.path.endsWith("/summarize"))).toBe(false);

    // 3b) Quick summon button at composer footer triggers POST /summarize with latest summarizable roundId
    const summonCallsBefore = postCalls.filter((c) => c.path.endsWith("/summarize")).length;
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-summon-steward-btn"]')!.click());
    const summonCallsAfter = postCalls.filter((c) => c.path.endsWith("/summarize"));
    expect(summonCallsAfter).toHaveLength(summonCallsBefore + 1);
    expect(summonCallsAfter.at(-1)?.body).toMatchObject({ roundId: "r1", partial: false });

    // 3c) Combo "@总控助理 @AI大管家 核对分歧" -> POST /mention with includeSteward: true & targetMemberIds: ["m1"]
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaOn, "@总控助理 @AI大管家 核对分歧");
      textareaOn.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    const comboCall = postCalls.filter((c) => c.path.endsWith("/mention")).at(-1)!;
    expect(comboCall).toBeTruthy();
    expect(comboCall.body.includeSteward).toBe(true);
    expect(comboCall.body.targetMemberIds).toEqual(["m1"]);

    // 3d) B2 (v0.3.13): fullwidth punctuation & multiline "@AI大管家！请收口\n第二行" hits steward-only POST /mention preserving newline (no fallback to normal broadcast)
    const mentionCountBeforeB2 = postCalls.filter((c) => c.path.endsWith("/mention")).length;
    const sumCountBeforeB2 = postCalls.filter((c) => c.path.endsWith("/summarize")).length;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaOn, "@AI大管家！请收口\n第二行");
      textareaOn.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    const mentionCallsAfterB2 = postCalls.filter((c) => c.path.endsWith("/mention"));
    expect(mentionCallsAfterB2).toHaveLength(mentionCountBeforeB2 + 1);
    expect(mentionCallsAfterB2.at(-1)?.body.prompt).toBe("@AI大管家！请收口\n第二行");
    expect(mentionCallsAfterB2.at(-1)?.body.targetMemberIds).toEqual(["__steward__"]);
    expect(mentionCallsAfterB2.at(-1)?.body.includeSteward).toBe(true);
    expect(postCalls.filter((c) => c.path.endsWith("/summarize"))).toHaveLength(sumCountBeforeB2);

    // 3e) P3: when a real normal member is literally named "大管家", "@大管家 方案" routes to that normal member instead of virtual steward
    currentRoom = {
      ...currentRoom,
      members: [
        ...currentRoom.members,
        { memberId: "m4", label: "大管家", entryId: "claude", modelId: "claude-sonnet", effort: "high", enabled: true },
      ],
    };
    applyRoomDetail("n1", currentRoom);
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n1", roomId: "room-steward-ui" })));
    const sumCountBeforeP3 = postCalls.filter((c) => c.path.endsWith("/summarize")).length;
    const textareaP3 = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaP3, "@大管家 方案");
      textareaP3.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    expect(postCalls.filter((c) => c.path.endsWith("/summarize"))).toHaveLength(sumCountBeforeP3);
    const p3MentionCall = postCalls.filter((c) => c.path.endsWith("/mention")).at(-1)!;
    expect(p3MentionCall.body.targetMemberIds).toEqual(["m4"]);
    expect(p3MentionCall.body.includeSteward).toBeUndefined();

    // 3f) Fullwidth punctuation on normal member "@AI大管家 @总控助理！帮忙" -> POST /mention with includeSteward: true & targetMemberIds: ["m1"] (never drops normal member)
    const sumCountBeforeFullwidthCombo = postCalls.filter((c) => c.path.endsWith("/summarize")).length;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textareaP3, "@AI大管家 @总控助理！帮忙");
      textareaP3.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    expect(postCalls.filter((c) => c.path.endsWith("/summarize"))).toHaveLength(sumCountBeforeFullwidthCombo);
    const fullwidthComboCall = postCalls.filter((c) => c.path.endsWith("/mention")).at(-1)!;
    expect(fullwidthComboCall.body.includeSteward).toBe(true);
    expect(fullwidthComboCall.body.targetMemberIds).toEqual(["m1"]);

    // 3g) Async re-summarize failure without replacement message surfaces toast.error noting prior summary is preserved
    const errToastSpy = vi.spyOn(toast, "error");
    await act(async () => {
      applyWsEvent("n1", {
        type: "room-stream",
        roomId: "room-steward-ui",
        roundId: "r1",
        attemptId: "att-resum-fail-1",
        memberId: "__steward__",
        kind: "steward_summary",
        phase: "error",
        error: "上游超时",
        seq: 1,
      });
    });
    expect(errToastSpy).toHaveBeenCalledWith(expect.stringContaining("已保留原总结"));
  });
});
