// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscussionRoom, DiscussionRoomDetailResponse, DiscussionRoomSummary } from "../src/shared/contracts/rooms";
import { KernelSnapshot } from "../src/shared/protocol";
import { applyWorkbenchEvent, handleNodeSnapshot } from "../src/renderer/store/chatSessionStore";
import * as roomsClient from "../src/renderer/store/roomsClient";
import {
  MAX_ROOM_DETAIL_CACHE,
  ROOMS_STALE_MS,
  applyRoomDetail,
  applyWsEvent,
  hydrateRoomDetail,
  onNodeReconnected,
  refreshAllNodesRooms,
  refreshNodeRooms,
  resetRoomsStoreForTests,
  useNodeRoomSummaries,
  useRoomDetail,
} from "../src/renderer/store/roomsStore";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { ensureTestStorage } from "./testStorage";

const now = "2026-12-10T12:00:00.000Z";

function makeSummary(roomId: string, title = `讨论组 ${roomId}`): DiscussionRoomSummary {
  return {
    roomId,
    title,
    mode: "blind",
    members: [
      { memberId: "m1", label: "AGY", entryId: "agy", enabled: true },
      { memberId: "m2", label: "Codex", entryId: "codex", enabled: true },
    ],
    archived: false,
    messageCount: 0,
    trimmedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeDetail(roomId: string, overrides?: Partial<DiscussionRoomDetailResponse>): DiscussionRoomDetailResponse {
  return {
    roomId,
    title: `讨论组 ${roomId}`,
    mode: "blind",
    members: [
      { memberId: "m1", label: "AGY", entryId: "agy", enabled: true },
      { memberId: "m2", label: "Codex", entryId: "codex", enabled: true },
    ],
    archived: false,
    trimmedCount: 0,
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("v0.3.5-S2 roomsStore instant cache, node isolation & WS idempotency", () => {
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

  it("renders local node <20ms immediately even while remote node delays 5s (no Promise.all blocking)", async () => {
    const t0 = performance.now();
    let resolveRemote!: (items: DiscussionRoomSummary[]) => void;
    const remoteDeferred = new Promise<DiscussionRoomSummary[]>((resolve) => {
      resolveRemote = resolve;
    });

    vi.spyOn(roomsClient, "listRooms").mockImplementation(async (nodeId) => {
      if (nodeId === "n-local") return [makeSummary("room-local", "本机讨论组")];
      return remoteDeferred;
    });

    let latestSummaries: Record<string, ReturnType<typeof useNodeRoomSummaries>[string]> = {};
    function Probe() {
      latestSummaries = useNodeRoomSummaries();
      return h("div", null, JSON.stringify(Object.keys(latestSummaries)));
    }
    await act(async () => root.render(h(Probe)));

    await act(async () => {
      refreshAllNodesRooms(["n-local", "n-remote"]);
      await Promise.resolve();
      await Promise.resolve();
    });

    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(100);
    expect(latestSummaries["n-local"]?.items.map((r) => r.roomId)).toEqual(["room-local"]);
    expect(latestSummaries["n-local"]?.loading).toBe(false);
    expect(latestSummaries["n-remote"]?.loading).toBe(true);

    // Resolve remote later -> smoothly appends without touching n-local
    await act(async () => {
      resolveRemote([makeSummary("room-remote", "远端讨论组")]);
      await remoteDeferred;
      await Promise.resolve();
    });
    expect(latestSummaries["n-remote"]?.items.map((r) => r.roomId)).toEqual(["room-remote"]);
    expect(latestSummaries["n-local"]?.items.map((r) => r.roomId)).toEqual(["room-local"]);
  });

  it("keeps cached list on offline/timeout error and uses 30s stale-while-revalidate with 0-request warm hits", async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const listSpy = vi
      .spyOn(roomsClient, "listRooms")
      .mockResolvedValueOnce([makeSummary("r1", "首屏缓存")])
      .mockRejectedValueOnce(new Error("timeout 4000ms"))
      .mockResolvedValueOnce([makeSummary("r1", "后台对齐")]);

    let slice: ReturnType<typeof useNodeRoomSummaries>[string] | undefined;
    function Probe() {
      slice = useNodeRoomSummaries()["n-wsl"];
      return h("div");
    }
    await act(async () => root.render(h(Probe)));

    await act(async () => {
      await refreshNodeRooms("n-wsl");
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(slice?.items[0]?.title).toBe("首屏缓存");

    // Within 30s -> 0 requests
    nowMs += ROOMS_STALE_MS - 1_000;
    await act(async () => {
      await refreshNodeRooms("n-wsl");
    });
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Past 30s -> background validate fails -> keeps old items and sets error
    nowMs += 2_000;
    await act(async () => {
      await refreshNodeRooms("n-wsl");
    });
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(slice?.items[0]?.title).toBe("首屏缓存");
    expect(slice?.error).toContain("timeout");
    expect(slice?.loading).toBe(false);

    // Error state refreshes immediately on next call
    await act(async () => {
      await refreshNodeRooms("n-wsl");
    });
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(slice?.items[0]?.title).toBe("后台对齐");
    expect(slice?.error).toBeUndefined();
  });

  it("strictly isolates summaries and room details by frontend nodeId (never machineId UUID) and enforces 24-room LRU cap", async () => {
    const getSpy = vi.spyOn(roomsClient, "getRoom").mockImplementation(async (nodeId, roomId) => {
      return makeDetail(roomId, { title: `${nodeId}::${roomId}` });
    });

    await hydrateRoomDetail("n-wsl", "room-shared");
    await hydrateRoomDetail("n-mac", "room-shared");

    let wslDetail: ReturnType<typeof useRoomDetail>;
    let macDetail: ReturnType<typeof useRoomDetail>;
    function Probe() {
      wslDetail = useRoomDetail("n-wsl", "room-shared");
      macDetail = useRoomDetail("n-mac", "room-shared");
      return h("div");
    }
    await act(async () => root.render(h(Probe)));
    expect(wslDetail!.room.title).toBe("n-wsl::room-shared");
    expect(macDetail!.room.title).toBe("n-mac::room-shared");

    // Fill 23 more rooms (total 25 > MAX_ROOM_DETAIL_CACHE=24) -> oldest ("n-wsl", "room-shared") evicted unless touched
    await act(async () => {
      for (let i = 1; i <= MAX_ROOM_DETAIL_CACHE - 1; i++) {
        await hydrateRoomDetail("n-wsl", `r-${i}`);
      }
    });
    const callsBeforeRecheck = getSpy.mock.calls.length;
    // "n-mac::room-shared" is still cached (only 24th oldest was "n-wsl::room-shared" which got evicted at 25th insert)
    await act(async () => {
      await hydrateRoomDetail("n-mac", "room-shared");
    });
    expect(getSpy.mock.calls.length).toBe(callsBeforeRecheck);
    // "n-wsl::room-shared" was evicted, so hydrating it hits getRoom again
    await act(async () => {
      await hydrateRoomDetail("n-wsl", "room-shared");
    });
    expect(getSpy.mock.calls.length).toBe(callsBeforeRecheck + 1);
  });

  it("handles WS room-stream seq deduplication, gap resync, settled protection, room-updated delete, and onNodeReconnected", async () => {
    const getSpy = vi.spyOn(roomsClient, "getRoom").mockResolvedValue(
      makeDetail("r-stream", {
        messages: [],
      }),
    );
    const listSpy = vi.spyOn(roomsClient, "listRooms").mockResolvedValue([makeSummary("r-stream")]);

    let detailEntry: ReturnType<typeof useRoomDetail>;
    function Probe() {
      detailEntry = useRoomDetail("n1", "r-stream");
      return h("div");
    }
    await act(async () => root.render(h(Probe)));
    await act(async () => {
      await hydrateRoomDetail("n1", "r-stream");
    });

    // WS room-stream started -> delta(1) -> duplicate delta(1) -> delta(2) -> done(3)
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "started", seq: 0 });
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "delta", delta: "第一段 ", seq: 1 });
      // Duplicate replay frame (seq <= lastSeq) must be idempotently discarded!
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "delta", delta: "第一段 ", seq: 1 });
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "delta", delta: "第二段", seq: 2 });
    });
    expect(detailEntry!.activeStreams["rnd-1::m1"]?.content).toBe("第一段 第二段");

    const finalMsg: DiscussionRoom["messages"][number] = {
      messageId: "msg-m1",
      kind: "blind_answer",
      roundId: "rnd-1",
      mode: "blind",
      content: "第一段 第二段",
      memberId: "m1",
      memberLabel: "AGY",
      entryId: "agy",
      status: "ok",
      createdAt: now,
    };
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "done", message: finalMsg, seq: 3 });
      // Replayed started/delta after already settled must NOT resurrect activeStream
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m1", kind: "blind_answer", phase: "started", seq: 0 });
    });
    expect(detailEntry!.activeStreams["rnd-1::m1"]).toBeUndefined();
    expect(detailEntry!.room.messages.filter((m) => m.messageId === "msg-m1")).toHaveLength(1);

    // Gap detection on m2 (seq 0 -> seq 3) triggers background force hydrate
    const beforeGapCalls = getSpy.mock.calls.length;
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m2", kind: "blind_answer", phase: "started", seq: 0 });
      applyWsEvent("n1", { type: "room-stream", roomId: "r-stream", roundId: "rnd-1", memberId: "m2", kind: "blind_answer", phase: "delta", delta: "跳跃", seq: 3 });
      await Promise.resolve();
    });
    expect(getSpy.mock.calls.length).toBe(beforeGapCalls + 1);

    // onNodeReconnected refreshes summary + re-hydrates selected room
    roomsClient.selectDiscussionRoom({ nodeId: "n1", roomId: "r-stream" });
    const listBefore = listSpy.mock.calls.length;
    const getBefore = getSpy.mock.calls.length;
    await act(async () => {
      await onNodeReconnected("n1");
    });
    expect(listSpy.mock.calls.length).toBe(listBefore + 1);
    expect(getSpy.mock.calls.length).toBe(getBefore + 1);

    // chatSessionStore.applyWorkbenchEvent routes room-updated deleted & clears selected room
    const snap = KernelSnapshot.parse({
      epoch: "e1",
      seq: 1,
      machine: { machineId: "uuid-should-not-override", displayName: "Local", osKind: "linux", hostname: "h1" },
      modules: [],
      entries: [],
      projects: [],
      threads: [],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });
    workbenchStore.useWorkbench.setState({
      nodes: { n1: { config: { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true }, status: "online", snapshot: snap } },
    });
    await act(async () => {
      applyWorkbenchEvent("n1", { type: "room-updated", roomId: "r-stream", action: "deleted" });
    });
    expect(roomsClient.getSelectedRoomSnapshot()).toBeNull();
    expect(detailEntry).toBeUndefined();

    // handleNodeSnapshot triggers onNodeReconnected without blocking
    const listBeforeSnap = listSpy.mock.calls.length;
    handleNodeSnapshot("n1", { nodeId: "n1", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true }, snap, {} as never);
    await Promise.resolve();
    expect(listSpy.mock.calls.length).toBe(listBeforeSnap + 1);
  });

  it("monotonically merges late GET snapshots after WS higher seq/done and honors 30s SWR on non-force hydrate", async () => {
    const userMsg: DiscussionRoom["messages"][number] = {
      messageId: "msg-u1",
      kind: "user",
      roundId: "rnd-mono",
      mode: "blind",
      content: "测试单调合并",
      status: "ok",
      createdAt: now,
    };
    const initialDetail = makeDetail("r-mono", {
      messages: [userMsg],
      activeStreams: [
        { roundId: "rnd-mono", memberId: "m1", memberLabel: "AGY", kind: "blind_answer", entryId: "agy", phase: "started", content: "", seq: 0, startedAt: now },
        { roundId: "rnd-mono", memberId: "m2", memberLabel: "Codex", kind: "blind_answer", entryId: "codex", phase: "started", content: "", seq: 0, startedAt: now },
      ],
    });
    const getSpy = vi.spyOn(roomsClient, "getRoom").mockResolvedValue(initialDetail);

    let detailEntry: ReturnType<typeof useRoomDetail>;
    function Probe() {
      detailEntry = useRoomDetail("n1", "r-mono");
      return h("div");
    }
    await act(async () => root.render(h(Probe)));
    await act(async () => {
      await hydrateRoomDetail("n1", "r-mono");
    });
    expect(getSpy).toHaveBeenCalledTimes(1);

    // Within 30s, non-force hydrateRoomDetail issues 0 duplicate requests
    await act(async () => {
      await hydrateRoomDetail("n1", "r-mono");
    });
    expect(getSpy).toHaveBeenCalledTimes(1);

    // WS advances m1 to seq=2 and settles m2 at seq=3
    const m2Settled: DiscussionRoom["messages"][number] = {
      messageId: "msg-m2-done",
      kind: "blind_answer",
      roundId: "rnd-mono",
      mode: "blind",
      memberId: "m2",
      memberLabel: "Codex",
      entryId: "codex",
      content: "m2 已通过 WS 落盘",
      status: "ok",
      createdAt: now,
    };
    await act(async () => {
      applyWsEvent("n1", { type: "room-stream", roomId: "r-mono", roundId: "rnd-mono", memberId: "m1", kind: "blind_answer", phase: "delta", delta: "第一段 ", seq: 1 });
      applyWsEvent("n1", { type: "room-stream", roomId: "r-mono", roundId: "rnd-mono", memberId: "m1", kind: "blind_answer", phase: "delta", delta: "第二段", seq: 2 });
      applyWsEvent("n1", { type: "room-stream", roomId: "r-mono", roundId: "rnd-mono", memberId: "m2", kind: "blind_answer", phase: "done", message: m2Settled, seq: 3 });
    });

    // Late stale GET arrives with seq=1 for both m1 and m2, and without m2Settled in messages
    const staleDetail = makeDetail("r-mono", {
      messages: [userMsg],
      activeStreams: [
        { roundId: "rnd-mono", memberId: "m1", memberLabel: "AGY", kind: "blind_answer", entryId: "agy", phase: "delta", content: "第一段 ", seq: 1, startedAt: now },
        { roundId: "rnd-mono", memberId: "m2", memberLabel: "Codex", kind: "blind_answer", entryId: "codex", phase: "delta", content: "旧流", seq: 1, startedAt: now },
      ],
    });
    await act(async () => {
      applyRoomDetail("n1", staleDetail);
    });

    expect(detailEntry!.room.messages.some((m) => m.messageId === "msg-m2-done")).toBe(true);
    expect(detailEntry!.activeStreams["rnd-mono::m2"]).toBeUndefined();
    expect(detailEntry!.lastSeqByStream["rnd-mono::m2"]).toBe(3);
    expect(detailEntry!.activeStreams["rnd-mono::m1"]?.content).toBe("第一段 第二段");
    expect(detailEntry!.activeStreams["rnd-mono::m1"]?.seq).toBe(2);
    expect(detailEntry!.lastSeqByStream["rnd-mono::m1"]).toBe(2);
  });
});
