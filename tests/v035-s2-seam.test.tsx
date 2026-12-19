// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROOM_QUOTE_TOTAL_BUDGET_CHARS,
  type RoomStreamWsEvent,
  type RoomUpdatedWsEvent,
} from "../src/shared/contracts/rooms";
import { KernelSnapshot } from "../src/shared/protocol";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type {
  RoomSubchannelEnsureInput,
  RoomSubchannelExecutor,
  RoomSubchannelTurnInput,
  RoomSubchannelTurnOutcome,
} from "../src/kernel/rooms/roomSubchannelTypes";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { ScheduleSidebarPane } from "../src/renderer/features/schedules/SchedulesView";
import { clearDiscussionRoom } from "../src/renderer/store/roomsClient";
import {
  applyRoomDetail,
  applyWsEvent,
  hydrateRoomDetail,
  resetRoomsStoreForTests,
  useNodeRoomSummaries,
} from "../src/renderer/store/roomsStore";
import * as wb from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-10T12:00:00.000Z";

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeSnapshot(opts?: {
  machineId?: string;
  displayName?: string;
  osKind?: "wsl" | "mac" | "linux";
  schedules?: ReturnType<typeof KernelSnapshot.parse>["schedules"];
}) {
  const machineId = opts?.machineId ?? "m-local";
  return KernelSnapshot.parse({
    machine: {
      machineId,
      displayName: opts?.displayName ?? "本机 WSL",
      hostname: `${machineId}.local`,
      osKind: opts?.osKind ?? "wsl",
    },
    epoch: "e1",
    seq: 1,
    projects: [{ projectId: "p1", machineId, name: "Syn", cwd: "/tmp/syn", createdAt: nowIso, updatedAt: nowIso }],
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
        id: "codex",
        label: "Codex",
        command: "codex",
        installed: true,
        automationAllowed: true,
        defaultModelId: "gpt-6.2-astra",
        models: [{ modelId: "gpt-6.2-astra", name: "GPT-6.2 Astra", efforts: ["default", "high"], defaultEffort: "high" }],
        capabilities: { mcp: true, loadSession: true, cancel: true, nativeCompact: false },
      },
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        installed: true,
        automationAllowed: true,
        defaultModelId: "claude-opus-5.5",
        models: [{ modelId: "claude-opus-5.5", name: "Claude Opus 5.5", efforts: ["high"], defaultEffort: "high" }],
        capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false },
      },
    ],
    threads: [],
    bots: [],
    schedules: opts?.schedules ?? [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });
}

function makeRoomBridgeClient(store: RoomStore, runner: RoomRunner) {
  return {
    request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const url = new URL(reqPath, "http://127.0.0.1");
      const [, , section, roomId, action] = url.pathname.split("/");
      if (section !== "rooms") throw new Error(`Unexpected path: ${reqPath}`);
      let res: unknown;
      if (!roomId && method === "GET") res = { rooms: store.list(url.searchParams.get("includeArchived") === "1") };
      else if (!roomId && method === "POST") res = store.create(body as never);
      else if (roomId && !action && method === "GET") {
        res = { ...store.get(roomId), activeStreams: runner.getActiveStreams(roomId) };
      } else if (roomId && !action && method === "PATCH") {
        res = store.update(roomId, body as never);
      } else if (roomId && action === "blind" && method === "POST") {
        res = await runner.runBlindRound(roomId, body as never);
      } else if (roomId && action === "judge" && method === "POST") {
        res = await runner.runJudgeSynthesis(roomId, body as never);
      } else if (roomId && action === "mention" && method === "POST") {
        res = await runner.runMentionRound(roomId, body as never);
      } else {
        throw new Error(`Unhandled request ${method} ${reqPath}`);
      }
      return schema.parse(res);
    },
  };
}

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeInlineSubchannels(
  onTurn: (memberId: string, input: RoomSubchannelTurnInput) => Promise<Omit<RoomSubchannelTurnOutcome, "threadId">>,
): RoomSubchannelExecutor {
  const membersByThread = new Map<string, string>();
  const accountsByThread = new Map<string, string | null>();
  return {
    async ensureSubchannel(input: RoomSubchannelEnsureInput) {
      const threadId = input.existingThreadId || `sub:${input.roomId}:${input.member.memberId}`;
      membersByThread.set(threadId, input.member.memberId);
      accountsByThread.set(threadId, input.member.accountOverride ?? input.member.lastAccount ?? null);
      return {
        thread: {
          threadId,
          projectId: input.targetProjectId ?? "room-system",
          entryId: input.member.entryId,
          title: `${input.roomTitle} · ${input.member.label}`,
          status: "idle",
          archived: false,
          queuedCount: 0,
          originKind: "room",
          createdAt: nowIso,
          updatedAt: nowIso,
          lastActivityAt: nowIso,
        },
        recreated: !input.existingThreadId,
        previousThreadId: null,
      };
    },
    async executeTurn(input: RoomSubchannelTurnInput) {
      const memberId = membersByThread.get(input.threadId) ?? input.ledger.memberId;
      const out = await onTurn(memberId, input);
      return { ...out, threadId: input.threadId };
    },
    async cancelTurn() {},
    async switchAccount(threadId: string, account: string | null) {
      accountsByThread.set(threadId, account);
      return { account };
    },
  };
}

describe("v0.3.5-S2 cross-station true seam tests (no intermediate mocks)", () => {
  let host: HTMLDivElement;
  let root: Root;
  let tempDirs: string[] = [];
  let wbBackup: ReturnType<typeof wb.useWorkbench.getState>;

  beforeEach(() => {
    ensureTestStorage();
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    wbBackup = wb.useWorkbench.getState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    wb.useWorkbench.setState(wbBackup, true);
    resetRoomsStoreForTests();
    clearDiscussionRoom();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
    tempDirs = [];
  });

  it("Seam 1: real RoomRunner room-stream seq + WS drop + activeStreams GET rehydrate + duplicate/post-settle replay -> exact render with zero dupes", async () => {
    const dir = makeTempDir("syn-s2-seam1-");
    tempDirs.push(dir);
    const store = new RoomStore(dir);
    const room = store.create({
      title: "真接缝流式恢复组",
      mode: "mention",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "主架构师", entryId: "agy", modelId: "gemini-4-neon", effort: "high", enabled: true },
        { memberId: "m2", label: "审计员", entryId: "codex", modelId: "gpt-6.2-astra", effort: "high", enabled: true },
      ],
    });

    let wsConnected = true;
    const emitted: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const m1MidGate = deferred();
    const m1EndGate = deferred();
    const m2MidGate = deferred();
    const m2EndGate = deferred();

    const runner = new RoomRunner({
      store,
      dir,
      getEntry: () => undefined,
      emitEvent: (ev) => {
        emitted.push(ev);
        if (wsConnected) applyWsEvent("n-local", ev);
      },
      subchannels: makeInlineSubchannels(async (memberId, input) => {
        if (memberId === "m1") {
          input.onDelta?.("第一段-");
          await m1MidGate.promise;
          input.onDelta?.("第二段-");
          await m1EndGate.promise;
          input.onDelta?.("第三段");
          return { ok: true, content: "第一段-第二段-第三段", account: null, latencyMs: 35 };
        }
        input.onDelta?.("审计前半-");
        await m2MidGate.promise;
        input.onDelta?.("审计中间-");
        await m2EndGate.promise;
        input.onDelta?.("审计后半");
        return { ok: true, content: "审计前半-审计中间-审计后半", account: null, latencyMs: 40 };
      }),
    });

    const bridge = makeRoomBridgeClient(store, runner);
    vi.spyOn(wb, "governanceClient").mockReturnValue(bridge as unknown as ReturnType<typeof wb.governanceClient>);
    wb.useWorkbench.setState({
      nodes: {
        "n-local": {
          config: { nodeId: "n-local", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true },
          snapshot: makeSnapshot(),
          status: "online",
        },
      },
    });
    applyRoomDetail("n-local", { ...store.get(room.roomId), activeStreams: [] });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId: room.roomId })));

    const ta = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "@all 验证断线重连零重字");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());

    // Wait for first micro-batch flush (seq=1) while WS is connected
    await act(async () => {
      await new Promise((r) => setTimeout(r, 45));
    });
    expect(host.textContent).toContain("第一段-");
    expect(host.textContent).toContain("实时输出中…");

    // Simulate WS drop -> advance mid chunks (seq=2 emitted ONLY into runner activeStreams, missed by WS)
    wsConnected = false;
    m1MidGate.resolve();
    m2MidGate.resolve();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 45));
    });
    expect(runner.getActiveStreams(room.roomId).some((s) => s.memberId === "m1" && s.content === "第一段-第二段-")).toBe(true);

    // Reconnect: hydrate via real GET /api/rooms/:id with activeStreams snapshot
    await act(async () => {
      await hydrateRoomDetail("n-local", room.roomId, { force: true });
    });
    expect(host.textContent).toContain("第一段-第二段-");

    // Deliberately replay stale frames with seq <= lastSeq -> must be idempotently ignored (no duplicate text)
    const oldDeltas = emitted.filter((e): e is RoomStreamWsEvent => e.type === "room-stream" && e.phase === "delta");
    expect(oldDeltas.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      for (const stale of oldDeltas) applyWsEvent("n-local", stale);
    });
    expect(host.textContent?.match(/第一段-/g)?.length ?? 0).toBe(1);
    expect(host.textContent?.match(/第二段-/g)?.length ?? 0).toBe(1);

    // Reconnect WS and finish remaining chunks
    wsConnected = true;
    m1EndGate.resolve();
    m2EndGate.resolve();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });

    // Deliberately replay an old delta frame AFTER settlement -> must NOT resurrect activeStreams or corrupt content
    await act(async () => {
      applyWsEvent("n-local", { ...oldDeltas[0], seq: 99, delta: "僵尸重复片段" });
    });

    expect(runner.getActiveStreams(room.roomId)).toEqual([]);
    const finalStored = store.get(room.roomId);
    const m1Msg = finalStored.messages.find((m) => m.kind === "mention_reply" && m.memberId === "m1")!;
    const m2Msg = finalStored.messages.find((m) => m.kind === "mention_reply" && m.memberId === "m2")!;
    expect(m1Msg.content).toBe("第一段-第二段-第三段");
    expect(m2Msg.content).toBe("审计前半-审计中间-审计后半");

    expect(host.textContent).toContain("第一段-第二段-第三段");
    expect(host.textContent).toContain("审计前半-审计中间-审计后半");
    expect(host.textContent).not.toContain("僵尸重复片段");
    expect(host.textContent).not.toContain("正在思考");
    expect(host.textContent).not.toContain("实时输出中…");
    expect(host.textContent?.match(/第一段-/g)?.length ?? 0).toBe(1);
    expect(host.textContent?.match(/第二段-/g)?.length ?? 0).toBe(1);
  });

  it("Seam 2: two-level quote + enabled:false mute + single-member failure isolation across RoomStore/RoomRunner/DiscussionRoomView", async () => {
    const dir = makeTempDir("syn-s2-seam2-");
    tempDirs.push(dir);
    const store = new RoomStore(dir);
    const created = store.create({
      title: "两级引用与故障隔离组",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "主架构师", entryId: "agy", modelId: "gemini-4-neon", effort: "high", enabled: true },
        { memberId: "m2", label: "故障成员", entryId: "codex", modelId: "gpt-6.2-astra", effort: "high", enabled: true },
        { memberId: "m3", label: "静音成员", entryId: "claude", modelId: "claude-opus-5.5", effort: "high", enabled: true },
      ],
    });

    const round1LongA = "A方案架构分析：" + "核心优势-".repeat(520);
    const round1LongB = "B方案风险评估：" + "潜在瓶颈-".repeat(520);
    const observedCalls: Array<{ memberId: string; prompt: string }> = [];
    let roundIndex = 1;

    const runner = new RoomRunner({
      store,
      dir,
      getEntry: () => undefined,
      emitEvent: (ev) => applyWsEvent("n-local", ev),
      subchannels: makeInlineSubchannels(async (memberId, input) => {
        observedCalls.push({ memberId, prompt: input.prompt });
        if (roundIndex === 2 && memberId === "m2") {
          return { ok: false, content: "", account: null, error: "上游模型调用超时", latencyMs: 12 };
        }
        if (memberId === "m1") {
          return {
            ok: true,
            content: roundIndex === 2 ? "盲评引用结论-M1独立落盘" : round1LongA,
            account: null,
            latencyMs: 18,
          };
        }
        return { ok: true, content: round1LongB, account: null, latencyMs: 20 };
      }),
    });

    // Round 1 via real RoomRunner so Round 1 exists on disk
    const r1 = await runner.runBlindRound(created.roomId, { prompt: "对比方案 A 和方案 B" });
    const r1AnswerM1 = r1.newMessages.find((m) => m.kind === "blind_answer" && m.memberId === "m1")!;
    expect(r1AnswerM1).toBeTruthy();

    // Real RoomStore.update disables member 3
    store.update(created.roomId, {
      members: created.members.map((m) => (m.memberId === "m3" ? { ...m, enabled: false } : m)),
    });
    roundIndex = 2;
    observedCalls.length = 0;

    const bridge = makeRoomBridgeClient(store, runner);
    vi.spyOn(wb, "governanceClient").mockReturnValue(bridge as unknown as ReturnType<typeof wb.governanceClient>);
    wb.useWorkbench.setState({
      nodes: {
        "n-local": {
          config: { nodeId: "n-local", label: "本机 WSL", baseUrl: "http://127.0.0.1", token: "t", isLocal: true },
          snapshot: makeSnapshot(),
          status: "online",
        },
      },
    });
    applyRoomDetail("n-local", { ...store.get(created.roomId), activeStreams: [] });

    await act(async () => root.render(h(DiscussionRoomView, { nodeId: "n-local", roomId: created.roomId })));

    // Two-level quote: quote single message r1AnswerM1 + quote whole round r1.roundId ("交给全组继续讨论")
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-testid="quote-msg-btn-${r1AnswerM1.messageId}"]`)!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-testid="quote-round-btn-${r1.roundId}"]`)!.click();
    });
    const wholeGroupOpt = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("交给全组继续讨论"),
    )!;
    await act(async () => wholeGroupOpt.click());

    const ta = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "基于以上引用给出最终裁定");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });

    // M3 muted -> never invoked; M1 succeeds; M2 isolated error
    expect(observedCalls.map((c) => c.memberId).sort()).toEqual(["m1", "m2"]);
    for (const call of observedCalls) {
      expect(call.prompt).toContain("<quoted_discussion_context>");
      expect(call.prompt).toContain("</quoted_discussion_context>");
      const match = call.prompt.match(/<quoted_discussion_context>[\s\S]*?<\/quoted_discussion_context>/);
      expect(match).toBeTruthy();
      expect(match![0].length).toBeLessThanOrEqual(ROOM_QUOTE_TOTAL_BUDGET_CHARS + 128);
    }

    const latestRoom = store.get(created.roomId);
    const r2Answers = latestRoom.messages.filter((m) => m.roundId !== r1.roundId && m.kind === "blind_answer");
    expect(r2Answers).toHaveLength(2);
    expect(r2Answers.find((m) => m.memberId === "m1")?.status).toBe("ok");
    expect(r2Answers.find((m) => m.memberId === "m1")?.content).toBe("盲评引用结论-M1独立落盘");
    expect(r2Answers.find((m) => m.memberId === "m2")?.status).toBe("error");
    expect(r2Answers.find((m) => m.memberId === "m2")?.error).toContain("上游模型调用超时");
    expect(r2Answers.find((m) => m.memberId === "m3")).toBeUndefined();

    expect(host.textContent).toContain("盲评引用结论-M1独立落盘");
    expect(host.textContent).toContain("上游模型调用超时");
  });

  it("Seam 3: non-blocking cross-node instant BotSidebarPane render (<10ms local vs 300ms remote) & clean 9-item Schedules rail switch", async () => {
    const localDir = makeTempDir("syn-s2-seam3-local-");
    const remoteDir = makeTempDir("syn-s2-seam3-remote-");
    tempDirs.push(localDir, remoteDir);

    const localStore = new RoomStore(localDir);
    const remoteStore = new RoomStore(remoteDir);
    localStore.create({
      title: "本机即时讨论组",
      mode: "blind",
      members: [
        { memberId: "m1", label: "主架构师", entryId: "agy", enabled: true },
        { memberId: "m2", label: "审计员", entryId: "codex", enabled: true },
      ],
    });
    remoteStore.create({
      title: "远端慢节点讨论组",
      mode: "blind",
      members: [
        { memberId: "m3", label: "远端主架构", entryId: "agy", enabled: true },
        { memberId: "m4", label: "远端审计", entryId: "codex", enabled: true },
      ],
    });

    // 非业务回归（宿主机高 CPU 负载下 jsdom 初次挂载偶发超 150ms 墙钟导致与固定 setTimeout(300) 竞态）：
    // 改用确定性 remoteGate 门控，严格证明远端尚未返回（in-flight）前本机讨论组即已渲染，比墙钟阈值更能硬拦截阻塞回归。
    let releaseRemote!: () => void;
    let remoteResolved = false;
    const remoteGate = new Promise<void>((r) => {
      releaseRemote = () => {
        remoteResolved = true;
        r();
      };
    });
    vi.spyOn(wb, "governanceClient").mockImplementation((nodeId: string) => {
      return {
        request: async (reqPath: string, schema: { parse: (v: unknown) => unknown }) => {
          if (reqPath.startsWith("/api/rooms")) {
            if (nodeId === "n-local") return schema.parse({ rooms: localStore.list(true) });
            await remoteGate;
            return schema.parse({ rooms: remoteStore.list(true) });
          }
          throw new Error(`Unexpected path ${reqPath}`);
        },
      } as unknown as ReturnType<typeof wb.governanceClient>;
    });

    const remoteSchedule = {
      scheduleId: "sched-remote-1",
      name: "远端定时巡检",
      projectId: "p1",
      entryId: "codex",
      modelId: "gpt-6.2-astra",
      cron: "0 9 * * *",
      cronText: "每天 09:00",
      prompt: "检查远端构建日志",
      autoArchiveOnSuccess: true,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    wb.useWorkbench.setState({
      nodes: {
        "n-local": {
          config: { nodeId: "n-local", label: "本机 WSL", baseUrl: "http://127.0.0.1:18901", token: "t1", isLocal: true },
          snapshot: makeSnapshot({ machineId: "m-local", displayName: "本机 WSL", osKind: "wsl" }),
          status: "online",
        },
        "n-remote": {
          config: { nodeId: "n-remote", label: "远端 Mac", baseUrl: "http://127.0.0.1:18902", token: "t2", isLocal: false },
          snapshot: makeSnapshot({ machineId: "m-remote", displayName: "远端 Mac", osKind: "mac", schedules: [remoteSchedule] }),
          status: "online",
        },
      },
    });

    let latestSummaries: Record<string, ReturnType<typeof useNodeRoomSummaries>[string]> = {};
    function ShellHarness({ view, onViewChange }: { view: "bots" | "schedules"; onViewChange: (v: "bots" | "schedules") => void }) {
      latestSummaries = useNodeRoomSummaries();
      return h(
        "div",
        { className: "flex" },
        h(Sidebar, {
          view,
          setView: (next) => {
            if (next === "bots" || next === "schedules") onViewChange(next);
          },
          openDialog: vi.fn(),
          onNewChat: vi.fn(),
          // v0.3.7 S2: App injects the feature panes so widgets/AppShell/Sidebar stays free of features/.
          botSidebarPane: h(BotSidebarPane, { onSelectBot: vi.fn() }),
          scheduleSidebarPane: h(ScheduleSidebarPane, { onSelectSchedule: vi.fn() }),
        }),
      );
    }

    const renderView = async (view: "bots" | "schedules") => {
      await act(async () => {
        root.render(
          h(ShellHarness, {
            view,
            onViewChange: (next) => {
              void renderView(next);
            },
          }),
        );
      });
    };

    await renderView("bots");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    // Local room renders immediately while remote is still deterministically in-flight!
    expect(remoteResolved).toBe(false);
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')?.textContent).toContain("本机即时讨论组");
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')?.textContent).not.toContain("远端慢节点讨论组");
    expect(latestSummaries["n-remote"]?.loading).toBe(true);

    // Release slow remote node -> both rooms appear without blocking
    releaseRemote();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')?.textContent).toContain("远端慢节点讨论组");
    expect(latestSummaries["n-local"]?.items).toHaveLength(1);
    expect(latestSummaries["n-remote"]?.items).toHaveLength(1);

    // Verify 9-item rail -> click 定时 -> mounts ScheduleSidebarPane without polluting BotSidebarPane or rooms cache
    const railButtons = [...host.querySelectorAll<HTMLElement>("[data-rail-nav-id]")];
    expect(railButtons.map((b) => b.getAttribute("data-rail-nav-id"))).toEqual([
      "chat",
      "bots",
      "schedules",
      "usage",
      "archived",
      "todo",
      "capabilities",
      "memory",
      "ops",
    ]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-rail-nav-id="schedules"]')!.click();
    });
    expect(host.querySelector('[data-testid="schedule-sidebar-pane"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')).toBeNull();
    expect(host.querySelector('[data-schedule-row="n-remote:sched-remote-1"]')).toBeTruthy();

    // Switching back to 助手 keeps roomsStore cache completely intact
    expect(latestSummaries["n-local"]?.items.map((r) => r.title)).toEqual(["本机即时讨论组"]);
    expect(latestSummaries["n-remote"]?.items.map((r) => r.title)).toEqual(["远端慢节点讨论组"]);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-rail-nav-id="bots"]')!.click();
    });
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')?.textContent).toContain("本机即时讨论组");
    expect(host.querySelector('[data-testid="bot-sidebar-pane"]')?.textContent).toContain("远端慢节点讨论组");
  });
});
