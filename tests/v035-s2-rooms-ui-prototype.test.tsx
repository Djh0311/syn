// @vitest-environment happy-dom
import { createElement as h } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import type { DiscussionRoom, DiscussionRoomDetailResponse } from "../src/shared/contracts/rooms";
import { KernelSnapshot } from "../src/shared/protocol";
import { CreateRoomModal } from "../src/renderer/features/bots/rooms/CreateRoomModal";
import { DiscussionRoomView, ROOMS_DOCK_OPEN_KEY } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import {
  ROOMS_LAYOUT_MODE_KEY,
  ROOMS_SELECTED_KEY,
  ROOMS_VIEW_MODE_KEY,
  clearDiscussionRoom,
} from "../src/renderer/store/roomsClient";
import { applyRoomDetail, applyWsEvent, resetRoomsStoreForTests } from "../src/renderer/store/roomsStore";
import * as wb from "../src/renderer/store/workbenchStore";

function ensureTestStorage() {
  if (typeof globalThis.localStorage !== "undefined" && typeof globalThis.localStorage.setItem === "function") return;
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, String(v)),
    removeItem: (k: string) => map.delete(k),
    clear: () => map.clear(),
  });
}

function makeSnapshot(now: string) {
  return KernelSnapshot.parse({
    machine: { machineId: "m-local", displayName: "本机 WSL", hostname: "local-wsl", osKind: "linux" },
    epoch: "e1",
    seq: 1,
    projects: [{ projectId: "p1", machineId: "m-local", name: "测试项目", cwd: "/tmp/proj", createdAt: now, updatedAt: now }],
    entries: [
      {
        id: "agy",
        label: "AGY",
        command: "agy",
        installed: true,
        automationAllowed: true,
        defaultModelId: "gemini-4-neon",
        models: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1_000_000 },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["medium", "high"], defaultEffort: "high", contextWindow: 1_000_000 },
        ],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "opencode",
        label: "OpenCode",
        command: "opencode",
        installed: true,
        automationAllowed: true,
        defaultModelId: "opencode/big-pickle-free",
        models: [
          { modelId: "opencode/big-pickle-free", name: "Big Pickle", efforts: ["default", "low", "high", "max"], defaultEffort: "default" },
          { modelId: "openrouter/anthropic/claude-opus-5.5", name: "Claude Opus 5.5", efforts: ["default", "high", "max"], defaultEffort: "high" },
        ],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "disabled-cli",
        label: "DisabledCLI",
        command: "disabled-cli",
        installed: true,
        automationAllowed: false,
        models: [{ modelId: "m-disabled", name: "Disabled Model" }],
        capabilities: { mcp: false, loadSession: false, cancel: false, nativeCompact: false },
      },
    ],
    threads: [],
    bots: [
      {
        botId: "bot-1",
        name: "总控助理",
        entryId: "agy",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        mode: "persistent",
        recipeFile: "/tmp/recipe-1.md",
        maxNativeCompacts: 1,
        compactTriggerRatio: 0.5,
        postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.55,
        nativeCompactCount: 0,
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
      {
        botId: "bot-2",
        name: "架构审查官",
        entryId: "opencode",
        modelId: "openrouter/anthropic/claude-opus-5.5",
        effort: "max",
        mode: "persistent",
        recipeFile: "/tmp/recipe-2.md",
        maxNativeCompacts: 1,
        compactTriggerRatio: 0.5,
        postCompactRolloverRatio: 0.5,
        fallbackRolloverRatio: 0.55,
        nativeCompactCount: 0,
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
    ],
    schedules: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeRoom(now: string, overrides?: Partial<DiscussionRoom>): DiscussionRoom {
  return {
    roomId: "room-ui-1",
    title: "产品改版会诊群",
    mode: "blind",
    members: [
      { memberId: "m1", label: "总控助理", entryId: "agy", modelId: "gemini-4-neon", effort: "xhigh", enabled: true },
      { memberId: "m2", label: "架构审查官", entryId: "opencode", modelId: "openrouter/anthropic/claude-opus-5.5", effort: "high", enabled: true },
    ],
    archived: false,
    messages: [
      { messageId: "u1", kind: "user", roundId: "r1", mode: "blind", content: "对比两种前端布局方案", status: "ok", createdAt: now },
      {
        messageId: "a1",
        kind: "blind_answer",
        roundId: "r1",
        mode: "blind",
        memberId: "m1",
        memberLabel: "总控助理",
        entryId: "agy",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        content: "群聊气泡流阅读更自然，切换并排对比方便横向审稿。",
        status: "ok",
        latencyMs: 1400,
        createdAt: now,
      },
      {
        messageId: "a2",
        kind: "blind_answer",
        roundId: "r1",
        mode: "blind",
        memberId: "m2",
        memberLabel: "架构审查官",
        entryId: "opencode",
        modelId: "openrouter/anthropic/claude-opus-5.5",
        effort: "high",
        content: "右侧极简控制坞聚焦成员开关与思考档位，能大幅降低操作噪音。",
        status: "ok",
        latencyMs: 2100,
        createdAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("v0.3.5 S2-W3 Magic Patterns Discussion Room UI Prototype", () => {
  afterEach(() => {
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders chat bubbles & side-by-side grid toggle with localStorage persistence, two-level quotes, and judge ThreadBrandIcon", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const now = new Date().toISOString();
    const room = makeRoom(now);
    const snapshot = makeSnapshot(now);
    const backup = wb.useWorkbench.getState();

    const postCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let currentRoom: DiscussionRoomDetailResponse = { ...room };

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (reqPath === "/api/rooms/room-ui-1" && method === "GET") return schema.parse(currentRoom);
        if (reqPath === "/api/rooms/room-ui-1/judge" && method === "POST") {
          postCalls.push({ path: reqPath, body });
          const judgeMsg = {
            messageId: "j1",
            kind: "judge_summary" as const,
            roundId: "r1",
            mode: "blind" as const,
            memberId: "m1",
            memberLabel: "总控助理",
            entryId: "agy",
            modelId: "gemini-4-neon",
            effort: "xhigh",
            content: "综合结论：群聊气泡 + 并排对比双视图与两级引用已完整闭环。",
            status: "ok" as const,
            latencyMs: 920,
            createdAt: now,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, judgeMsg] };
          return schema.parse({ room: currentRoom, roundId: "r1", newMessages: [judgeMsg] });
        }
        if (reqPath === "/api/rooms/room-ui-1/mention" && method === "POST") {
          postCalls.push({ path: reqPath, body });
          const u2 = {
            messageId: "u2",
            kind: "user" as const,
            roundId: "r2",
            mode: "mention" as const,
            content: String(body.prompt ?? ""),
            targetMemberIds: body.targetMemberIds as string[] | undefined,
            quotedMessageIds: body.quotedMessageIds as string[] | undefined,
            quotedRoundId: body.quotedRoundId as string | undefined,
            status: "ok" as const,
            createdAt: now,
          };
          const m2Reply = {
            messageId: "m2-r2",
            kind: "mention_reply" as const,
            roundId: "r2",
            mode: "mention" as const,
            memberId: "m2",
            memberLabel: "架构审查官",
            entryId: "opencode",
            modelId: "openrouter/anthropic/claude-opus-5.5",
            effort: "high",
            content: "收到引用上下文，已按单 AI 深挖完成。",
            status: "ok" as const,
            latencyMs: 850,
            createdAt: now,
          };
          currentRoom = { ...currentRoom, messages: [...currentRoom.messages, u2, m2Reply] };
          return schema.parse({ room: currentRoom, roundId: "r2", newMessages: [u2, m2Reply] });
        }
        throw new Error(`Unexpected request ${method} ${reqPath}`);
      },
    } as unknown as ReturnType<typeof wb.governanceClient>);

    wb.useWorkbench.setState({
      nodes: { "n-wsl": { config: { nodeId: "n-wsl", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    // Seed cache so mount is 0ms with zero loading skeleton flicker
    applyRoomDetail("n-wsl", currentRoom);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-wsl", roomId: "room-ui-1" })));

    // 1. Fixed viewport & independent scrollable containers
    const viewEl = host.querySelector('[data-testid="discussion-room-view"]')!;
    expect(viewEl.className).toContain("overflow-hidden");
    expect(host.querySelector('[data-testid="room-scroll-area"]')?.className).toContain("overflow-y-auto");
    expect(host.querySelector('[data-testid="room-member-dock"] > div:nth-child(2)')?.className).toContain("overflow-y-auto");
    expect(host.textContent).not.toContain("正在加载讨论组");
    expect(host.textContent).toContain("2 人");
    expect(host.textContent).toContain("本机 WSL");

    // 2. Default chat bubbles -> toggle to side-by-side grid & persist in localStorage
    expect(host.querySelector('[data-testid="topic-body-chat-r1"]')).toBeTruthy();
    // Clicking bubble avatar focuses & expands that member in right dock
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="room-reply-m2"] button')?.click();
    });
    expect(host.querySelector('[data-testid="dock-editor-m2"]')).toBeTruthy();

    const gridBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("并排对比"))!;
    await act(async () => gridBtn.click());
    expect(localStorage.getItem(ROOMS_LAYOUT_MODE_KEY)).toBe("grid");
    expect(host.querySelector('[data-testid="topic-body-grid-r1"]')).toBeTruthy();

    // 3. Judge synthesis renders ThreadBrandIcon on judge strip
    const judgeBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("让 总控助理 综合"))!;
    await act(async () => judgeBtn.click());
    expect(postCalls.some((c) => c.path.endsWith("/judge") && c.body.async === true)).toBe(true);
    const judgeCard = host.querySelector('[data-testid="judge-card-r1"]')!;
    expect(judgeCard.textContent).toContain("裁判综合 · 总控助理");
    expect(judgeCard.textContent).toContain("Gemini 4 Neon");
    expect(judgeCard.textContent).not.toContain("gemini-4-neon");
    expect(judgeCard.querySelector('[data-brand-icon="agy"]')).toBeTruthy();

    // 4. Two-level quoting: quote single reply + quote whole topic card to single AI
    const quoteMsgBtn = host.querySelector<HTMLButtonElement>('[data-testid="quote-msg-btn-a1"]')!;
    await act(async () => quoteMsgBtn.click());
    expect(host.querySelector('[data-testid="quoted-msg-chip-a1"]')).toBeTruthy();

    const quoteRoundBtn = host.querySelector<HTMLButtonElement>('[data-testid="quote-round-btn-r1"]')!;
    await act(async () => quoteRoundBtn.click());
    const deepDiveOpt = Array.from(host.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.includes("架构审查官")) as HTMLButtonElement;
    await act(async () => deepDiveOpt.click());

    expect(localStorage.getItem(ROOMS_VIEW_MODE_KEY)).toBe("mention");
    expect(host.querySelector('[data-testid="quoted-round-pill"]')?.textContent).toContain("定向交给 架构审查官 深挖");

    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "@架构审查官 请展开分析");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());

    const mentionCall = postCalls.find((c) => c.path.endsWith("/mention"))!;
    expect(mentionCall.body.async).toBe(true);
    expect(mentionCall.body.quotedRoundId).toBe("r1");
    expect(mentionCall.body.quotedMessageIds).toEqual(["a1"]);
    expect(mentionCall.body.targetMemberIds).toEqual(["m2"]);
    expect(host.querySelector('[data-testid="round-quote-provenance-r2"]')?.textContent).toContain("引用话题 #1");
  });

  it("supports optimistic send + rollback on failure, minimal member dock, and 409-safe draft queue during streaming", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const now = new Date().toISOString();
    const baseRoom = makeRoom(now, { messages: [] });
    const snapshot = makeSnapshot(now);
    const backup = wb.useWorkbench.getState();

    const patchCalls: Array<Record<string, unknown>> = [];
    let rejectNextBlind = false;
    let resolveBlind!: (val: unknown) => void;

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (reqPath === "/api/rooms/room-ui-1" && method === "GET") return schema.parse(baseRoom);
        if (reqPath === "/api/rooms/room-ui-1" && method === "PATCH") {
          patchCalls.push(body);
          return schema.parse({ ...baseRoom, members: (body.members as DiscussionRoom["members"]) ?? baseRoom.members });
        }
        if (reqPath === "/api/rooms/room-ui-1/blind" && method === "POST") {
          if (rejectNextBlind) throw new Error("网络异常");
          return schema.parse(await new Promise((r) => { resolveBlind = r; }));
        }
        throw new Error(`Unexpected ${method} ${reqPath}`);
      },
    } as unknown as ReturnType<typeof wb.governanceClient>);

    wb.useWorkbench.setState({
      nodes: { "n-wsl": { config: { nodeId: "n-wsl", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });
    applyRoomDetail("n-wsl", baseRoom);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-wsl", roomId: "room-ui-1" })));

    // Dock supports adding members up to 6 without rename/announcement clutter
    const dockEl = host.querySelector('[data-testid="room-member-dock"]')!;
    expect(dockEl.textContent).not.toContain("群名");
    expect(dockEl.textContent).not.toContain("公告");
    expect(dockEl.textContent).toContain("添加成员");

    // 1. Error rollback preserves textarea prompt
    rejectNextBlind = true;
    const toastErrSpy = vi.spyOn(toast, "error");
    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "失败回滚测试问题");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    expect(toastErrSpy).toHaveBeenCalled();
    expect(textarea.value).toBe("失败回滚测试问题");

    // 2. Optimistic start renders immediately before POST resolves
    rejectNextBlind = false;
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    expect(host.textContent).toContain("失败回滚测试问题");
    expect(host.textContent).toContain("实时输出中…");

    // 3. While streaming is active, toggling member switch queues draft instead of firing PATCH (prevents 409)
    const patchCountBefore = patchCalls.length;
    const switchBtn = dockEl.querySelector<HTMLButtonElement>('button[aria-label="架构审查官 本轮发言开关"]')!;
    await act(async () => switchBtn.click());
    expect(patchCalls.length).toBe(patchCountBefore);
    expect(dockEl.textContent).toContain("待同步");

    // Expand member inline editor and change effort pill
    const memberToggle = dockEl.querySelector<HTMLButtonElement>('[data-testid="dock-member-m1"] button[aria-expanded]')!;
    await act(async () => memberToggle.click());
    const mediumPill = Array.from(dockEl.querySelectorAll('[data-testid="dock-editor-m1"] button')).find((b) => b.textContent === "中") as HTMLButtonElement;
    await act(async () => mediumPill.click());
    expect(patchCalls.length).toBe(patchCountBefore);

    // Resolve blind round with streaming: false (all settled) -> queued member PATCH auto-flushes!
    const settledRoom: DiscussionRoom = {
      ...baseRoom,
      messages: [
        { messageId: "u-s1", kind: "user", roundId: "r-s1", mode: "blind", content: "失败回滚测试问题", status: "ok", createdAt: now },
        { messageId: "a-s1", kind: "blind_answer", roundId: "r-s1", mode: "blind", memberId: "m1", memberLabel: "总控助理", entryId: "agy", modelId: "gemini-4-neon", effort: "xhigh", content: "已完成", status: "ok", createdAt: now },
      ],
    };
    await act(async () => {
      resolveBlind({ room: settledRoom, roundId: "r-s1", newMessages: settledRoom.messages, streaming: false });
      await Promise.resolve();
    });
    expect(patchCalls.length).toBe(patchCountBefore + 1);

    // Toggle dock persisted
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="toggle-room-dock-btn"]')!.click());
    expect(localStorage.getItem(ROOMS_DOCK_OPEN_KEY)).toBe("false");
  });

  it("CreateRoomModal preserves assistant effort, embeds S1 3-column ModelPicker with Safe Triangle, and auto-generates room title", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();

    const now = new Date().toISOString();
    const snapshot = makeSnapshot(now);
    const backup = wb.useWorkbench.getState();
    let capturedCreateBody: Record<string, unknown> | undefined;

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (reqPath === "/api/rooms") {
          capturedCreateBody = body;
          return schema.parse({
            roomId: "room-new-1",
            title: body.title,
            mode: body.mode,
            members: (body.members as Array<Record<string, unknown>>).map((m, idx) => ({ ...m, memberId: m.memberId ?? `m${idx + 1}` })),
            archived: false,
            messages: [],
            createdAt: now,
            updatedAt: now,
          });
        }
        throw new Error(`Unexpected ${reqPath}`);
      },
    } as unknown as ReturnType<typeof wb.governanceClient>);

    wb.useWorkbench.setState({
      nodes: { "n-wsl": { config: { nodeId: "n-wsl", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onClose = vi.fn();
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    await act(async () => root.render(h(CreateRoomModal, { open: true, onClose, defaultNodeId: "n-wsl" })));

    // A disabled assistant stays identifiable, but cannot be included by default.
    const previousNodes = wb.useWorkbench.getState().nodes;
    const off = { ...snapshot, bots: snapshot.bots.map((b, i) => i === 0 ? { ...b, enabled: false } : b) };
    await act(async () => { wb.useWorkbench.setState({nodes: { "n-wsl": { ...previousNodes["n-wsl"], snapshot: off } }}); });
    const remount = (key: string) => act(async () => root.render(h(CreateRoomModal, { key, open: true, onClose, defaultNodeId: "n-wsl" })));
    await remount("off");
    const unavailable = document.querySelector<HTMLButtonElement>('[data-testid="pick-bot-bot-1"]')!;
    expect(unavailable.getAttribute("aria-pressed")).toBe("false");
    expect(unavailable.disabled).toBe(true);
    expect(unavailable.textContent).toContain("已停用");
    expect(document.querySelector('[data-testid="pick-bot-bot-2"]')?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { wb.useWorkbench.setState({nodes: previousNodes}); });
    await remount("active");
    // 1. Existing bots grid preserves effort ("xhigh" -> "超高", "max" -> "极限")
    const botsGrid = document.querySelector('[data-testid="create-room-bots-grid"]')!;
    expect(botsGrid.textContent).toContain("超高");
    expect(botsGrid.textContent).toContain("极限");

    // 2. Embedded S1 3-column ModelPicker: excludes automationAllowed=false entry, shows OpenCode & OpenRouter clean groups + Safe Triangle effort column
    const picker = document.querySelector('[data-testid="room-inline-model-picker"]')!;
    expect(picker.textContent).not.toContain("DisabledCLI");
    const opencodeTab = Array.from(picker.querySelectorAll("button")).find((b) => b.textContent?.includes("OpenCode"))!;
    await act(async () => opencodeTab.click());
    expect(picker.textContent).toContain("OpenCode");
    expect(picker.textContent).toContain("OpenRouter");
    expect(picker.textContent).not.toContain("· OpenRouter");

    const effortCol = picker.querySelector('[data-testid="model-picker-effort-column"]')!;
    expect(effortCol).toBeTruthy();

    // Test Safe Triangle corridor during diagonal pointer movement toward effort column
    vi.useFakeTimers();
    vi.spyOn(effortCol, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 40, 136, 220));
    const options = Array.from(picker.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      options[0].dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 250, clientY: 80 }));
    });
    expect(options[0].getAttribute("data-highlighted")).toBe("true");
    // Diagonal move toward effort column freezes highlight for 180ms
    await act(async () => {
      options[1].dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: 340, clientY: 115 }));
    });
    expect(options[0].getAttribute("data-highlighted")).toBe("true");
    await act(async () => { vi.advanceTimersByTime(190); });
    expect(options[1].getAttribute("data-highlighted")).toBe("true");
    vi.useRealTimers();

    // Pick an effort variant directly from the right effort column -> adds 3rd member
    const effortAddBtn = Array.from(effortCol.querySelectorAll("button")).find((b) => b.textContent?.includes("高"))!;
    await act(async () => effortAddBtn.click());
    expect(document.querySelector('[data-testid="create-room-selected-strip"]')?.textContent).toContain("已选成员（3/6）");

    // 3. Submit with blank title -> auto-generates "{成员1} × {成员2} 讨论组" and preserves bot effort
    const submitBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("创建讨论组"))!;
    await act(async () => submitBtn.click());

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(capturedCreateBody?.title).toBe("总控助理 × 架构审查官 讨论组");
    const submittedMembers = capturedCreateBody?.members as Array<Record<string, unknown>>;
    expect(submittedMembers).toHaveLength(3);
    expect(submittedMembers[0].effort).toBe("xhigh");
    expect(submittedMembers[1].effort).toBe("max");
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toContain("room-new-1");
  });

  it("blocks blind send when all members are muted, supports @autocomplete, and recovers cleanly on 404 or rapid switch", async () => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    localStorage.setItem(ROOMS_DOCK_OPEN_KEY, "false");
    localStorage.setItem(ROOMS_SELECTED_KEY, JSON.stringify({ nodeId: "n-wsl", roomId: "room-muted" }));

    const now = new Date().toISOString();
    const mutedRoom = makeRoom(now, {
      roomId: "room-muted",
      members: [
        { memberId: "m1", label: "总控助理", entryId: "agy", modelId: "gemini-4-neon", effort: "xhigh", enabled: false },
        { memberId: "m2", label: "架构审查官", entryId: "opencode", modelId: "openrouter/anthropic/claude-opus-5.5", effort: "high", enabled: false },
      ],
      messages: [],
    });
    const snapshot = makeSnapshot(now);
    const backup = wb.useWorkbench.getState();

    vi.spyOn(wb, "governanceClient").mockReturnValue({
      request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }) => {
        if (reqPath === "/api/rooms/room-muted") return schema.parse(mutedRoom);
        throw new Error("404 讨论组不存在");
      },
    } as unknown as ReturnType<typeof wb.governanceClient>);

    wb.useWorkbench.setState({
      nodes: { "n-wsl": { config: { nodeId: "n-wsl", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
    });
    applyRoomDetail("n-wsl", mutedRoom);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    onTestFinished(() => {
      act(() => root.unmount());
      wb.useWorkbench.setState(backup, true);
      host.remove();
    });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-wsl", roomId: "room-muted" })));
    const errSpy = vi.spyOn(toast, "error");
    const ta = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "盲评全关拦截");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    expect(errSpy).toHaveBeenCalledWith("请在右侧至少开启 1 位发言成员");
    expect(localStorage.getItem(ROOMS_DOCK_OPEN_KEY)).toBe("true");

    // Switch to @追问 and verify @autocomplete
    const mentionBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("@追问"))!;
    await act(async () => mentionBtn.click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "@架构");
      ta.selectionStart = 3;
      ta.selectionEnd = 3;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const ac = host.querySelector('[data-testid="room-mention-autocomplete"]');
    expect(ac?.textContent).toContain("架构审查官");
    expect(ac?.textContent).toContain("Claude Opus 5.5");
    expect(ac?.textContent).not.toContain("openrouter/anthropic/claude-opus-5.5");
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(ta.value).toContain("@架构审查官 ");

    // 404 uncached room shows 返回助手 and clears selection
    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-wsl", roomId: "missing-404" })));
    const backBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "返回助手")!;
    expect(backBtn).toBeTruthy();
    await act(async () => backBtn.click());
    expect(localStorage.getItem(ROOMS_SELECTED_KEY)).toBeNull();
  });
});

it("隔离草稿、失败、重试与迟到的上一次回答", async () => {
  const now = new Date().toISOString();
  const failed = makeRoom(now, {roomId: "fail-1"});
  for (const msg of failed.messages.slice(1)) {
    msg.content = "建连失败";
    msg.error = msg.content;
    msg.status = "error";
  }
  const backup = wb.useWorkbench.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    wb.useWorkbench.setState(backup, true);
    resetRoomsStoreForTests();
  });
  applyRoomDetail("A", failed);
  applyRoomDetail("B", failed);
  const select = (nodeId: string) => act(async () => root.render(h(DiscussionRoomView, {nodeId, roomId: failed.roomId})));
  await select("A");
  expect(host.textContent).toContain("0/2 人有效作答");
  expect(host.textContent).not.toContain("全部回复已到位");
  expect(host.textContent).not.toContain("综合");
  expect(host.textContent).toContain("重试失败成员");
  const cancelled = structuredClone(failed);
  for (const m of cancelled.messages.slice(1)) m.error = m.content = "本轮已取消";
  applyRoomDetail("C", cancelled);
  await select("C");
  expect(host.textContent).toContain("0/2 人有效作答 · 2 人已取消");
  expect(host.textContent).not.toContain("失败");
  expect(host.textContent).not.toContain("综合");
  expect(host.textContent).toContain("重新发起");
  const mixed = structuredClone(failed);
  mixed.messages[1] = cancelled.messages[1];
  applyRoomDetail("D", mixed);
  await select("D");
  expect(host.textContent).toContain("1 人失败 · 1 人已取消");
  expect(host.textContent).toContain("重试未完成成员");
  await select("A");
  expect(host.querySelector('[data-testid="quote-msg-btn-a1"]')).toBeNull();
  const ta = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "问题暂存");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await select("B");
  expect(host.querySelector("textarea")!.value).toBe("");
  await select("A");
  expect(host.querySelector("textarea")!.value).toBe("问题暂存");
  const base = {type: "room-stream", roomId: failed.roomId, roundId: "r1", memberId: "m1", attemptId: "a3", kind: "blind_answer"} as const;
  await act(async () => {
    applyWsEvent("A", {...base, phase:"started", seq:0});
    applyWsEvent("A", {...base, phase:"delta", delta:"新回答", seq:1});
    applyWsEvent("A", {...base, phase:"error", attemptId:"a1", seq:15, message: failed.messages[1]});
  });
  expect(host.textContent).toContain("停掉这一席");
  expect(host.textContent).not.toContain("取消本轮");
  expect(host.textContent).toContain("新回答");
  const msg = {...failed.messages[1], messageId: "a3", content:"已成功回复", status:"ok" as const, error:undefined};
  await act(async () => {
    applyWsEvent("A", {...base, phase:"done", seq:2, message:msg});
    applyWsEvent("A", {...base, phase:"done", seq:3, message:msg});
  });
  expect(host.textContent).toContain("1/2 人有效作答");
  expect(host.textContent?.split("已成功回复")).toHaveLength(2);
  expect(host.textContent).toContain("让 总控助理 综合");
  expect(host.querySelector('[data-testid="quote-msg-btn-a3"]')).toBeTruthy();
});

it("切组和切机后保留谁收到这份草稿，点名与盲评不互相替换", async () => {
  ensureTestStorage();
  const backup = wb.useWorkbench.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const at = new Date().toISOString();
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    wb.useWorkbench.setState(backup, true);
    resetRoomsStoreForTests();
    localStorage.clear();
  });
  localStorage.clear();
  localStorage.setItem(ROOMS_VIEW_MODE_KEY, "mention");
  const opened = (nodeId: string, roomId: string) => act(async () => root.render(h(DiscussionRoomView, {nodeId, roomId})));
  const input = () => host.querySelector("textarea")!;
  const mode = () => input().getAttribute("aria-label");
  const choose = (text: string) => act(async () => {
    const buttons = Array.from(host.querySelectorAll("button"));
    buttons.find(b => b.textContent?.trim() === text)!.click();
  });
  const draft = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", {bubbles:true}));
  });
  for (const nodeId of ["A","B"]) applyRoomDetail(nodeId,makeRoom(at,{roomId:"draft",messages:[]}));
  applyRoomDetail("A",makeRoom(at,{roomId:"other",messages:[],mode:"mention"}));
  await opened("A","draft");
  expect.soft(mode()).toBe("输入盲评会诊问题");
  await choose("@追问");
  await draft("@总控助理 仅请你作答");
  await opened("B","draft");
  expect.soft(mode()).toBe("输入盲评会诊问题");
  await choose("并行盲评");
  await draft("两人独立回答");
  await opened("A","draft");
  expect.soft(mode()).toBe("输入 @ 追问内容");
  expect(input().value).toBe("@总控助理 仅请你作答");
  await opened("A","other");
  expect.soft(mode()).toBe("输入 @ 追问内容");
  await choose("并行盲评");
  await opened("A","draft");
  expect.soft(mode()).toBe("输入 @ 追问内容");
  await choose("@追问");
  await opened("B","draft");
  expect(mode()).toBe("输入盲评会诊问题");
  expect(input().value).toBe("两人独立回答");
});

it("历史回复的完整型号自带档位，成员后来的选档不能改写原回答",async()=>{
  ensureTestStorage();
  const now=new Date().toISOString();
  const snapshot=makeSnapshot(now);
  snapshot.entries[0].models.push({
    modelId:"gemini-4-neon-high", name:"Gemini 4 Neon (High)", familyName:"Gemini 4 Neon",
    familyId:"gemini-4-neon",variantEffort:"high",efforts:["high"],
  });
  const room=makeRoom(now,{roomId:"recorded-tier"});
  room.messages[1].modelId="gemini-4-neon-high";
  delete room.messages[1].effort;
  room.members[0].effort="low";
  const backup=wb.useWorkbench.getState();
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  onTestFinished(()=>{
    act(()=>root.unmount());host.remove();
    wb.useWorkbench.setState(backup,true);
    resetRoomsStoreForTests();
  });
  wb.useWorkbench.setState({nodes:{n:{config:{nodeId:"n",label:"本机",baseUrl:"http://127.0.0.1",token:"t",isLocal:true},snapshot,status:"online"}}});
  applyRoomDetail("n",room);
  await act(async()=>root.render(h(DiscussionRoomView,{nodeId:"n",roomId:room.roomId})));
  expect(host.textContent).toContain("Gemini 4 Neon · 高");
});

it.each([true,false])("切换型号保住高档，型号和请求的档位一致，旧值有独立档位 %s", async explicit=>{
  const { RoomMemberDock } = await import("../src/renderer/features/bots/rooms/RoomMemberDock");
  const now = new Date().toISOString();
  const entry = makeSnapshot(now).entries[0];
  entry.models = ["neon","carbon"].flatMap(family => (["low","high"] as const).map(level=>({
    modelId:"gemini-4-"+family+"-"+level, familyId:"gemini-4-"+family, variantEffort:level,
    familyName:family==="neon"?"Gemini 4 Neon":"Gemini 4 Carbon",name:(family==="neon"?"Gemini 4 Neon":"Gemini 4 Carbon")+" ("+level+")",efforts:[level],
  })));
  entry.defaultModelId="gemini-4-neon-high";
  const member = makeRoom(now).members[0];
  member.modelId="gemini-4-neon-high";
  member.effort=explicit?"high":undefined;
  const changed=vi.fn();
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  onTestFinished(()=>{act(()=>root.unmount());host.remove();});
  await act(async()=>root.render(h(RoomMemberDock, {
    open:true,members:[member],entries:[entry],expandedMemberId:member.memberId,
    hasActiveStreams:false,hasPendingDraft:false,archived:false,onClose:vi.fn(),onToggleExpand:vi.fn(),onUpdateMembers:changed,
  })));
  expect(host.querySelector('[aria-pressed=true]')?.textContent).toBe("高");
  const combo = host.querySelector<HTMLButtonElement>('[aria-label="总控助理 模型"]')!;
  // happy-dom otherwise puts the trigger off screen and SelectMenu closes immediately.
  vi.spyOn(combo,"getBoundingClientRect").mockReturnValue(new DOMRect(40,120,126,28));
  await act(async()=>combo.click());
  const carbon=Array.from(document.querySelectorAll<HTMLElement>('[role=option]')).find(e=>e.textContent?.includes("Carbon"));
  expect(carbon).toBeTruthy();
  await act(async()=>carbon!.click());
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls[0][0][0]).toMatchObject({modelId:"gemini-4-carbon-high",effort:"high"});
});

it("header steward switch toggles PATCH stewardEnabled, blind-mode @ offers AI大管家 only, dock config switches stewardMemberId, and round summon button calls /summarize", async () => {
  ensureTestStorage();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 260, 220, 32));

  const now = new Date().toISOString();
  const snapshot = makeSnapshot(now);
  const backup = wb.useWorkbench.getState();
  let currentRoom: DiscussionRoomDetailResponse = { ...makeRoom(now, { roomId: "room-steward-proto", stewardEnabled: false }) };
  const patchCalls: Array<Record<string, unknown>> = [];
  const summarizeCalls: Array<Record<string, unknown>> = [];

  vi.spyOn(wb, "governanceClient").mockReturnValue({
    request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (reqPath === "/api/rooms/room-steward-proto" && method === "GET") return schema.parse(currentRoom);
      if (reqPath === "/api/rooms/room-steward-proto" && method === "PATCH") {
        patchCalls.push(body);
        currentRoom = {
          ...currentRoom,
          ...(body.stewardEnabled !== undefined ? { stewardEnabled: Boolean(body.stewardEnabled) } : {}),
          ...(body.stewardMemberId !== undefined ? { stewardMemberId: body.stewardMemberId as string | null } : {}),
        };
        return schema.parse(currentRoom);
      }
      if (reqPath === "/api/rooms/room-steward-proto/summarize" && method === "POST") {
        summarizeCalls.push(body);
        const streaming = Boolean(currentRoom.stewardEnabled);
        return schema.parse({ room: currentRoom, roundId: String(body.roundId ?? "r1"), newMessages: [], streaming, activeMemberIds: streaming ? ["__steward__"] : [] });
      }
      throw new Error(`Unexpected ${method} ${reqPath}`);
    },
  } as never);

  wb.useWorkbench.setState({
    nodes: { "n-wsl": { config: { nodeId: "n-wsl", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true }, snapshot, status: "online" } },
  });
  applyRoomDetail("n-wsl", currentRoom);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    wb.useWorkbench.setState(backup, true);
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    host.remove();
  });

  await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-wsl", roomId: "room-steward-proto" })));
  expect(host.querySelector('[data-testid="dock-member-steward"]')).toBeNull();
  const roundSummonBtn = host.querySelector<HTMLButtonElement>('[data-testid="summon-steward-btn-r1"]');
  expect(roundSummonBtn).toBeTruthy();
  await act(async () => roundSummonBtn!.click());
  expect(summarizeCalls).toHaveLength(1);
  expect(summarizeCalls[0]).toMatchObject({ roundId: "r1", partial: false });

  // Toggle header switch ON -> PATCH stewardEnabled: true & dock steward appears
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-steward-toggle"]')!.click());
  expect(patchCalls[0]).toEqual({ stewardEnabled: true });
  expect(host.querySelector('[data-testid="dock-member-steward"]')).toBeTruthy();

  // In blind mode, typing "@" suggests only AI大管家
  const textarea = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "@");
    textarea.setSelectionRange(1, 1);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const blindPopover = host.querySelector('[data-testid="room-mention-autocomplete"]')?.textContent ?? "";
  expect(blindPopover).toContain("AI大管家");
  expect(blindPopover).not.toContain("all · 全体成员");

  // Expand dock steward config & bind stewardMemberId to m2
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dock-steward-config-btn"]')!.click());
  const bindSelect = host.querySelector<HTMLButtonElement>('[aria-label="AI 大管家总结模型绑定"]')!;
  await act(async () => bindSelect.click());
  const m2Option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes("架构审查官"))!;
  expect(m2Option).toBeTruthy();
  await act(async () => m2Option.click());
  expect(patchCalls.some((p) => p.stewardMemberId === "m2")).toBe(true);

  // Per-round quick summon button triggers POST /summarize
  const enabledRoundSummonBtn = host.querySelector<HTMLButtonElement>('[data-testid="summon-steward-btn-r1"]')!;
  expect(enabledRoundSummonBtn).toBeTruthy();
  await act(async () => enabledRoundSummonBtn.click());
  expect(summarizeCalls).toHaveLength(2);
  expect(summarizeCalls[1]).toMatchObject({ roundId: "r1", partial: false, stewardMemberId: "m2" });
});
