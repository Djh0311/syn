// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import { startKernel } from "../src/kernel/server";
import { AuditStore } from "../src/kernel/auditStore";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { createSessionsDomain, prepareThreadArchiveScope } from "../src/kernel/domains/sessionsDomain";
import { answerBtw } from "../src/kernel/modules/conversations";
import { OperationFailure } from "../src/kernel/modules/domain";
import { handle as handleGovernance } from "../src/kernel/modules/governance";
import { handleCustomAuditUndo } from "../src/kernel/modules/routerUndo";
import type { DomainRequest, KernelContext } from "../src/kernel/modules/context";
import { cancelSession } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost, Session } from "../src/kernel/agent/types";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { ROOM_INTERRUPTED_SEAT_MESSAGE } from "../src/kernel/rooms/roomRoundHelpers";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import type {
  ApprovedRoomConclusionWriteInput,
  RoomBotMemoryWriter,
  RoomSubchannelExecutor,
} from "../src/kernel/rooms/roomSubchannelTypes";
import {
  ROOM_SEAT_STOPPED_MESSAGE,
  type DiscussionRoom,
  type DiscussionRoomDetailResponse,
  type RoomMessage,
  type RoomStreamWsEvent,
  type RoomUpdatedWsEvent,
} from "../src/shared/contracts/rooms";
import type * as P from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as store from "../src/renderer/store/workbenchStore";
import * as roomsClient from "../src/renderer/store/roomsClient";
import {
  applyRoomDetail,
  applyWsEvent,
  hydrateRoomDetail,
  resetRoomsStoreForTests,
  useRoomDetail,
} from "../src/renderer/store/roomsStore";
import { Sidebar } from "../src/renderer/widgets/AppShell/Sidebar";
import { collectVisibleParentIds, isFoldedSubagent } from "../src/renderer/widgets/AppShell/SubagentPanel";
import { RoomTopicCard } from "../src/renderer/features/bots/rooms/RoomTopicCard";
import { groupMessagesByRound } from "../src/renderer/features/bots/rooms/RoomGroupAvatar";
import { useRoomSessionActions } from "../src/renderer/features/bots/rooms/useRoomSessionActions";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const target = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const req = http.request(target, { method: init?.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") respHeaders.set(k, v);
        resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: res.statusCode ?? 500, headers: respHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init?.body === "string") req.write(init.body);
    req.end();
  });

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const AT = "2026-12-15T08:00:00.000Z";

function makeThreadRecord(
  overrides: Partial<P.ConversationThreadRecord> & { threadId: string; projectId?: string },
): P.ConversationThreadRecord {
  return {
    projectId: "proj-1",
    entryId: "agy",
    originKind: "user",
    title: overrides.threadId,
    status: "idle",
    archived: false,
    queuedCount: 0,
    lastActivityAt: AT,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function makeSnapshot(
  threads: P.ConversationThreadRecord[],
  seq = 1,
  epoch = "epoch-1",
): P.KernelSnapshot {
  return {
    epoch,
    seq,
    machine: { machineId: "win-1", hostname: "win-host", displayName: "Windows", osKind: "win" },
    settings: {},
    entries: [],
    projects: [
      {
        projectId: "proj-1",
        machineId: "win-1",
        name: "Syn Workspace",
        cwd: "/tmp/syn",
        archived: false,
        isSystem: false,
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    threads,
    pendingApprovals: [],
    touchedFilesByThread: {},
    terminals: [],
    schedules: [],
    tools: [],
    bots: [],
    notifications: [],
    commands: [],
  };
}

function computeVisibleTopLevelIds(
  snap: P.KernelSnapshot,
  nodeId: string,
  optimisticArchivedIds: Record<string, true>,
): string[] {
  const visibleParentIds = collectVisibleParentIds(snap.threads, snap.projects);
  return snap.threads
    .filter((t) => {
      if (t.archived || t.originKind === "room") return false;
      if (isFoldedSubagent(t, visibleParentIds)) return false;
      if (optimisticArchivedIds[`${nodeId}:${t.threadId}`]) return false;
      return true;
    })
    .map((t) => t.threadId);
}

function makeFakeSubchannels(
  handler: (input: {
    memberId: string;
    threadId: string;
    prompt: string;
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }) => Promise<{ ok: boolean; content: string; error?: string; account?: string | null }>,
) {
  let seq = 0;
  const calls: Array<{ memberId: string; prompt: string }> = [];
  const executor: RoomSubchannelExecutor = {
    async ensureSubchannel(input) {
      const now = new Date().toISOString();
      const threadId = input.existingThreadId ?? `sub-${input.member.memberId}-${++seq}`;
      return {
        thread: {
          threadId,
          projectId: input.targetProjectId ?? "room-sys",
          entryId: input.member.entryId,
          title: input.member.label,
          status: "idle",
          archived: false,
          queuedCount: 0,
          originKind: "room",
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        } satisfies P.ThreadRecord,
        recreated: !input.existingThreadId,
      };
    },
    async executeTurn(input) {
      calls.push({ memberId: input.ledger.memberId, prompt: input.prompt });
      const res = await handler({
        memberId: input.ledger.memberId,
        threadId: input.threadId,
        prompt: input.prompt,
        signal: input.signal,
        onDelta: input.onDelta,
      });
      return {
        ok: res.ok,
        content: res.content,
        error: res.error,
        account: res.account ?? null,
        threadId: input.threadId,
        latencyMs: 12,
      };
    },
    async cancelTurn() {},
    async switchAccount(_threadId, account) {
      return { account };
    },
  };
  return { executor, calls };
}

function makeRoomDetail(overrides: Partial<DiscussionRoomDetailResponse> = {}): DiscussionRoomDetailResponse {
  return {
    roomId: "room-reveal-1",
    title: "盲评房间",
    mode: "blind",
    stewardEnabled: true,
    members: [
      { memberId: "m1", label: "AGY", entryId: "agy", modelId: "claude-opus-4-6" },
      { memberId: "m2", label: "Codex", entryId: "codex", modelId: "gpt-5.4" },
    ],
    archived: false,
    lastSeq: 1,
    unrevealedRoundIds: ["rnd-1"],
    messages: [
      {
        messageId: "msg-u1",
        seq: 1,
        kind: "user",
        roundId: "rnd-1",
        mode: "blind",
        content: "原始问题",
        targetMemberIds: ["m1", "m2"],
        status: "ok",
        createdAt: AT,
      },
    ],
    activeStreams: [],
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

describe("v0.3.8 Pkg 3: Cross-machine Archive Consistency & Discussion Rooms", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    if (host) {
      host.remove();
      host = null;
    }
    vi.restoreAllMocks();
    resetRoomsStoreForTests();
    store.clearOptimisticArchiveTracking("win-1");
    store.useWorkbench.setState({
      nodes: {},
      optimisticArchivedIds: {},
      selected: undefined,
      items: [],
    });
  });

  // ---------------------------------------------------------------------------
  // 1A. Backend: single transaction + strict child-before-parent broadcast +
  //     reverse unarchive + re-verified scope + idle cancel suppression
  // ---------------------------------------------------------------------------
  it("1A. commits parent + nested descendants in one DB transaction, broadcasts deepest-child-first on archive and parent-first on unarchive, and re-verifies scope after cancel", async () => {
    const dir = makeTempDir("syn-pkg3-archive-domain-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());

    const emitted: P.WsEventPayload[] = [];
    const bus = new EventBus((frame) => {
      emitted.push(frame.event);
    });
    const internalArchived: string[] = [];
    const domain = createSessionsDomain({
      db,
      dir,
      bus,
      host: {
        eventBus: {
          emit: async (name: string, payload: unknown) => {
            if (name === "thread.archived" && payload && typeof payload === "object" && "threadId" in payload) {
              internalArchived.push(String((payload as { threadId: string }).threadId));
            }
          },
        } as unknown as Parameters<typeof createSessionsDomain>[0]["host"]["eventBus"],
      },
      entry: () => ({
        id: "mock",
        label: "Mock",
        installed: true,
        models: [],
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      }),
      notify: () => {},
      kernelEnv: () => ({}),
      healthy: () => true,
      getMemory: () => undefined,
      getWorkflows: () => undefined,
      getBots: () => ({ syncArchivedThread: () => {}, syncActiveModel: () => {} }) as never,
      resolveManagedModel: undefined,
      customMcpServers: [],
      defaultMcp: null,
    });
    onTestFinished(async () => {
      await domain.engine.dispose();
    });

    const project = db.createProject("win-1", "Workspace", dir);
    const parent = db.createThread(project.projectId, "mock", "Parent Task");
    const child = db.createThread(project.projectId, "mock", "Child Subagent");
    const grandchild = db.createThread(project.projectId, "mock", "Grandchild Subagent");
    domain.engine.meta.setParentThreadId(child.threadId, parent.threadId);
    domain.engine.meta.setParentThreadId(grandchild.threadId, child.threadId);

    // Simulate a late child created mid-cancel: prepareThreadArchiveScope must re-verify scope and pick it up!
    let lateChildId = "";
    const origCancel = domain.engine.cancel.bind(domain.engine);
    let injectedLateChild = false;
    vi.spyOn(domain.engine, "cancel").mockImplementation(async (tid: string, preserveQueue?: boolean) => {
      await origCancel(tid, preserveQueue);
      if (tid === parent.threadId && !injectedLateChild) {
        injectedLateChild = true;
        const lateChild = db.createThread(project.projectId, "mock", "Late Spawned Subagent");
        domain.engine.meta.setParentThreadId(lateChild.threadId, parent.threadId);
        lateChildId = lateChild.threadId;
      }
    });

    const verifiedChildren = await prepareThreadArchiveScope(
      { db, engine: domain.engine },
      parent.threadId,
      { throwOnBusy: true, throwOnWorktreeError: true },
    );
    expect(lateChildId).toBeTruthy();
    expect(verifiedChildren).toContain(child.threadId);
    expect(verifiedChildren).toContain(grandchild.threadId);
    expect(verifiedChildren).toContain(lateChildId);

    // Verify SINGLE SQLite transaction wraps parent + all descendants
    const txSpy = vi.spyOn(db, "transaction");
    emitted.length = 0;

    domain.updateThread(parent.threadId, { archived: true });

    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(db.thread(parent.threadId).archived).toBe(true);
    expect(db.thread(child.threadId).archived).toBe(true);
    expect(db.thread(grandchild.threadId).archived).toBe(true);
    expect(db.thread(lateChildId).archived).toBe(true);

    // Broadcast order MUST be deepest descendants -> direct children -> parent LAST
    const archiveEvents = emitted.filter(
      (e): e is Extract<P.WsEventPayload, { type: "thread-updated" }> => e.type === "thread-updated",
    );
    const archiveOrder = archiveEvents.map((e) => e.thread.threadId);
    expect(archiveOrder).toHaveLength(4);
    expect(archiveEvents.every((e) => e.thread.archived === true)).toBe(true);
    expect(archiveOrder.indexOf(grandchild.threadId)).toBeLessThan(archiveOrder.indexOf(child.threadId));
    expect(archiveOrder.indexOf(child.threadId)).toBeLessThan(archiveOrder.indexOf(parent.threadId));
    expect(archiveOrder.indexOf(lateChildId)).toBeLessThan(archiveOrder.indexOf(parent.threadId));
    expect(archiveOrder.at(-1)).toBe(parent.threadId);
    expect(internalArchived).toHaveLength(4);

    // Unarchive order MUST be reverse: parent FIRST, then direct children, then grandchild
    emitted.length = 0;
    txSpy.mockClear();
    domain.unarchiveThreads(parent.threadId, [grandchild.threadId, child.threadId, lateChildId]);

    expect(txSpy).toHaveBeenCalledTimes(1);
    const unarchiveEvents = emitted.filter(
      (e): e is Extract<P.WsEventPayload, { type: "thread-updated" }> => e.type === "thread-updated",
    );
    const unarchiveOrder = unarchiveEvents.map((e) => e.thread.threadId);
    expect(unarchiveOrder).toHaveLength(4);
    expect(unarchiveEvents.every((e) => e.thread.archived === false)).toBe(true);
    expect(unarchiveOrder[0]).toBe(parent.threadId);
    expect(unarchiveOrder.indexOf(parent.threadId)).toBeLessThan(unarchiveOrder.indexOf(child.threadId));
    expect(unarchiveOrder.indexOf(child.threadId)).toBeLessThan(unarchiveOrder.indexOf(grandchild.threadId));

    // Verify cancelSession on an already-idle resident session emits ZERO spurious archived:false thread-updated
    const updateCalls: Array<{ id: string; patch: unknown }> = [];
    const fakeHost = {
      sessions: new Map<string, Session>([
        [
          parent.threadId,
          {
            rpc: { close: async () => {}, send: () => {} },
            closing: false,
            steering: false,
            lastActiveAt: Date.now(),
          } as unknown as Session,
        ],
      ]),
      db: {
        thread: () => makeThreadRecord({ threadId: parent.threadId, status: "idle", archived: false }),
      },
      isDisposed: () => false,
      getAutoResume: () => undefined,
      retryCleanup: new Map(),
      queues: new Map(),
      approvals: new Map(),
      pending: () => [],
      resolve: () => {},
      update: (id: string, patch: unknown) => {
        updateCalls.push({ id, patch });
        return makeThreadRecord({ threadId: id, status: "idle", archived: false });
      },
      bus: { emit: () => {} },
    } as unknown as EngineHost;
    await cancelSession(fakeHost, parent.threadId, false);
    expect(updateCalls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 1B. Frontend chatSessionStore frame-by-frame replay: 0 flicker across
  //     intermediate idle update, cross-machine delayed snapshot resync,
  //     and out-of-order HTTP-before-WS parent confirmation
  // ---------------------------------------------------------------------------
  it("1B. chatSessionStore frame-by-frame replay guarantees 0 flicker through intermediate idle, delayed cross-machine snapshot, and child-first/parent-first confirmations", () => {
    const parent = makeThreadRecord({ threadId: "p-1", title: "Win Parent" });
    const child = makeThreadRecord({ threadId: "c-1", title: "Win Subagent", parentThreadId: "p-1" });
    const sibling = makeThreadRecord({ threadId: "other-1", title: "Other Thread" });
    const initialSnap = makeSnapshot([parent, child, sibling], 10);
    const nodeConfig: P.MachineNodeConfig = {
      nodeId: "win-1",
      label: "Win",
      baseUrl: "http://127.0.0.1:4100",
      token: "tok",
      isLocal: false,
    };
    const fakeRemote = { replayNotificationDeliveries: undefined } as unknown as RemoteKernelClient;

    store.useWorkbench.setState({
      nodes: {
        "win-1": {
          config: nodeConfig,
          status: "online",
          snapshot: initialSnap,
          connectionGeneration: 1,
        },
      },
      optimisticArchivedIds: {},
    });

    const visibleNow = () =>
      computeVisibleTopLevelIds(
        store.useWorkbench.getState().nodes["win-1"].snapshot!,
        "win-1",
        store.useWorkbench.getState().optimisticArchivedIds,
      );

    // Before click: parent + sibling visible, child folded under parent
    expect(visibleNow()).toEqual(["p-1", "other-1"]);

    // Frame 0: user clicks Archive on Mac -> parent + child optimistically hidden & marked in-flight
    store.setOptimisticArchived("win-1", "p-1", true);
    store.setOptimisticArchived("win-1", "c-1", true);
    store.markOptimisticArchiveInFlight("win-1", "p-1", ["c-1"], true);
    expect(visibleNow()).toEqual(["other-1"]);

    // Frame 1: intermediate thread-updated (status: idle, archived: false) from remote cancel
    store.applyWorkbenchEvent("win-1", {
      type: "thread-updated",
      thread: { ...parent, status: "idle", archived: false },
    });
    expect(store.useWorkbench.getState().optimisticArchivedIds["win-1:p-1"]).toBe(true);
    expect(visibleNow()).toEqual(["other-1"]);

    // Frame 2: cross-machine delayed snapshot resync arrives BEFORE archive committed (archived: false)
    store.handleNodeSnapshot("win-1", nodeConfig, makeSnapshot([parent, child, sibling], 14), fakeRemote);
    expect(store.useWorkbench.getState().optimisticArchivedIds["win-1:p-1"]).toBe(true);
    expect(store.useWorkbench.getState().optimisticArchivedIds["win-1:c-1"]).toBe(true);
    expect(visibleNow()).toEqual(["other-1"]);

    // Frame 3: child archived event arrives first (0.3.8 server ordering)
    store.applyWorkbenchEvent("win-1", {
      type: "thread-updated",
      thread: { ...child, archived: true },
    });
    expect(store.useWorkbench.getState().optimisticArchivedIds["win-1:c-1"]).toBeUndefined();
    expect(store.useWorkbench.getState().optimisticArchivedIds["win-1:p-1"]).toBe(true);
    expect(visibleNow()).toEqual(["other-1"]);

    // Frame 4: parent archived event arrives last
    store.applyWorkbenchEvent("win-1", {
      type: "thread-updated",
      thread: { ...parent, archived: true },
    });
    store.markOptimisticArchiveInFlight("win-1", "p-1", ["c-1"], false);
    expect(store.useWorkbench.getState().optimisticArchivedIds).toEqual({});
    expect(visibleNow()).toEqual(["other-1"]);

    // Bonus path: even if HTTP 200 updates parent=archived BEFORE WS child event arrives, child NEVER pops to top level!
    const p2 = makeThreadRecord({ threadId: "p-2", title: "Win Parent 2" });
    const c2 = makeThreadRecord({ threadId: "c-2", title: "Win Child 2", parentThreadId: "p-2" });
    store.handleNodeSnapshot("win-1", nodeConfig, makeSnapshot([p2, c2, sibling], 20), fakeRemote);
    store.setOptimisticArchived("win-1", "p-2", true);
    store.setOptimisticArchived("win-1", "c-2", true);
    store.markOptimisticArchiveInFlight("win-1", "p-2", ["c-2"], true);

    store.applyWorkbenchEvent("win-1", {
      type: "thread-updated",
      thread: { ...p2, archived: true },
    });
    expect(visibleNow()).toEqual(["other-1"]); // c-2 did NOT flash to top level!

    store.applyWorkbenchEvent("win-1", {
      type: "thread-updated",
      thread: { ...c2, archived: true },
    });
    store.markOptimisticArchiveInFlight("win-1", "p-2", ["c-2"], false);
    expect(store.useWorkbench.getState().optimisticArchivedIds).toEqual({});
    expect(visibleNow()).toEqual(["other-1"]);
  });

  // ---------------------------------------------------------------------------
  // 1C. Sidebar Undo reuses cascade thread-unarchive audit mechanism to restore
  //     both parent and archived child subagents end-to-end
  // ---------------------------------------------------------------------------
  it("1C. Sidebar archive undo invokes cascade thread-unarchive audit undo and restores parent + child subagent on real kernel", async () => {
    const dataDir = makeTempDir("syn-pkg3-sidebar-undo-");
    const workDir = makeTempDir("syn-pkg3-sidebar-work-");
    const authToken = "pkg3-test-token";
    const started = await startKernel({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      authToken,
      disableAutoMagpie: true,
      entries: [
        {
          id: "mock",
          label: "Mock",
          installed: true,
          models: [],
          command: process.execPath,
          args: ["-e", "process.stdin.resume()"],
          capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        },
      ],
    });
    onTestFinished(async () => {
      await started.dispose();
    });
    const kernelClient = new RemoteKernelClient(started.baseUrl, { token: authToken, fetch: nodeFetch });
    const project = await kernelClient.createProject({ name: "Undo Test Project", cwd: workDir });
    const parent = await kernelClient.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "Parent With Subagent",
    });
    const child = await kernelClient.createThread({
      projectId: parent.projectId,
      entryId: parent.entryId,
      title: "Cascaded Child Subagent",
      parentThreadId: parent.threadId,
    });

    const nodeId = "win-1";
    const initialSnap = await kernelClient.snapshot();
    store.connections.set(nodeId, { client: kernelClient, socket: {} as never });
    onTestFinished(() => {
      store.connections.delete(nodeId);
    });
    store.useWorkbench.setState({
      nodes: {
        [nodeId]: {
          config: { nodeId, label: "Win", baseUrl: started.baseUrl, token: authToken, isLocal: true },
          status: "online",
          snapshot: initialSnap,
          connectionGeneration: 1,
        },
      },
      optimisticArchivedIds: {},
    });

    let capturedUndoClick: (() => void) | undefined;
    const toastSpy = vi.spyOn(toast, "success").mockImplementation((_msg, opts) => {
      const action = opts?.action as { label?: string; onClick?: () => void } | undefined;
      if (action?.label === "撤销" && typeof action.onClick === "function") {
        capturedUndoClick = action.onClick;
      }
      return "toast-1";
    });
    const undoAuditSpy = vi.spyOn(store, "undoAudit");

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        h(Sidebar, {
          view: "chat",
          setView: vi.fn(),
          onNewChat: vi.fn(),
          openDialog: vi.fn(),
        }),
      );
    });

    const archiveBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="归档对话 ${parent.title}"]`);
    expect(archiveBtn).toBeTruthy();

    await act(async () => {
      archiveBtn!.click();
      await new Promise((r) => setTimeout(r, 120));
    });

    const snapAfterArchive = await kernelClient.snapshot();
    expect(snapAfterArchive.threads.find((t) => t.threadId === parent.threadId)?.archived).toBe(true);
    expect(snapAfterArchive.threads.find((t) => t.threadId === child.threadId)?.archived).toBe(true);
    expect(toastSpy).toHaveBeenCalled();
    expect(capturedUndoClick).toBeTypeOf("function");

    // Click "撤销" in Sidebar toast -> must call cascade undoAudit and restore BOTH parent and child!
    await act(async () => {
      capturedUndoClick!();
      await new Promise((r) => setTimeout(r, 150));
    });

    expect(undoAuditSpy).toHaveBeenCalledTimes(1);
    const snapAfterUndo = await kernelClient.snapshot();
    expect(snapAfterUndo.threads.find((t) => t.threadId === parent.threadId)?.archived).toBe(false);
    expect(snapAfterUndo.threads.find((t) => t.threadId === child.threadId)?.archived).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 2. #09 Quoted Old Round Auto-Approval Precision
  // ---------------------------------------------------------------------------
  it("2. #09 approves the exact old round when quoting a single message from Round A, and refuses auto-approval on cross-round, conflicting, or missing quotes", async () => {
    const dir = makeTempDir("syn-pkg3-room-quote-approve-");
    const roomStore = new RoomStore(dir);
    const events: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const bus = { emit: (ev: RoomUpdatedWsEvent | RoomStreamWsEvent) => events.push(ev) } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: roomStore });

    const room = service.createRoom({
      title: "引用拍板测试房",
      mode: "mention",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "Alice", entryId: "agy", botId: "bot-alice" },
        { memberId: "m2", label: "Bob", entryId: "codex", botId: "bot-bob" },
      ],
    });

    const roundA = "round-A";
    const roundB = "round-B";
    const msgA1 = "msg-A-answer";
    const msgA2 = "msg-A-steward";
    const msgB1 = "msg-B-answer";
    const msgB2 = "msg-B-steward";

    await service.appendMessages(room.roomId, [
      {
        messageId: "msg-A-user", kind: "user", roundId: roundA, mode: "blind",
        content: "旧轮方案 A 问题", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: AT,
      },
      {
        messageId: msgA1, kind: "blind_answer", roundId: roundA, mode: "blind",
        memberId: "m1", memberLabel: "Alice", entryId: "agy",
        content: "建议采用方案 A（Redis 缓存）", status: "ok", createdAt: AT,
      },
      {
        messageId: msgA2, kind: "steward_summary", roundId: roundA, mode: "blind",
        memberId: "__steward__", memberLabel: "AI 管家", entryId: "agy",
        content: "方案 A 总结",
        steward: {
          consensus: ["方案 A：启用 Redis 缓存"],
          divergences: [],
          pendingDecisions: ["确认方案 A 的 TTL"],
          suggestions: [],
          suggestedFollowUps: [],
        },
        status: "ok", createdAt: AT,
      },
      {
        messageId: "msg-B-user", kind: "user", roundId: roundB, mode: "blind",
        content: "最新轮方案 B 问题", targetMemberIds: ["m1", "m2"], status: "ok", createdAt: AT,
      },
      {
        messageId: msgB1, kind: "blind_answer", roundId: roundB, mode: "blind",
        memberId: "m2", memberLabel: "Bob", entryId: "codex",
        content: "建议采用方案 B（全量重构数据库）", status: "ok", createdAt: AT,
      },
      {
        messageId: msgB2, kind: "steward_summary", roundId: roundB, mode: "blind",
        memberId: "__steward__", memberLabel: "AI 管家", entryId: "agy",
        content: "方案 B 总结",
        steward: {
          consensus: ["方案 B：全量重构数据库"],
          divergences: [],
          pendingDecisions: ["确认停机迁移窗口"],
          suggestions: [],
          suggestedFollowUps: [],
        },
        status: "ok", createdAt: AT,
      },
    ]);

    const writtenMemories: Array<{ botId: string; input: ApprovedRoomConclusionWriteInput }> = [];
    const botMemory: RoomBotMemoryWriter = {
      async appendApprovedRoomConclusion(botId, input) {
        writtenMemories.push({ botId, input });
      },
    };
    const { executor } = makeFakeSubchannels(async ({ memberId }) => ({
      ok: true,
      content: `${memberId} acknowledged`,
    }));
    const runner = new RoomRunner({ dir, service, subchannels: executor, botMemory });

    // Case 2a: Cross-round quotedMessageIds [msgA1, msgB1] -> MUST REFUSE auto-approval
    await runner.runMentionRound(room.roomId, {
      prompt: "没问题",
      quotedMessageIds: [msgA1, msgB1],
    });
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);
    expect(writtenMemories).toHaveLength(0);

    // Case 2b: Missing/nonexistent quotedMessageIds -> MUST REFUSE auto-approval (never fall back to latest Round B)
    await runner.runMentionRound(room.roomId, {
      prompt: "没问题，按这个执行",
      quotedMessageIds: ["non-existent-message-id"],
    });
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);
    expect(writtenMemories).toHaveLength(0);

    // Case 2c: Conflicting quotedRoundId (roundA) + quotedMessageIds ([msgB1]) -> MUST REFUSE auto-approval
    await runner.runMentionRound(room.roomId, {
      prompt: "没问题，拍板",
      quotedRoundId: roundA,
      quotedMessageIds: [msgB1],
    });
    expect(service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved")).toHaveLength(0);
    expect(writtenMemories).toHaveLength(0);

    // Case 2d: Single-message quote pointing unambiguously to OLD Round A (without quotedRoundId) -> approves Round A!
    // 旧预期：runMentionRound 不传人类授权也会自动拍板
    // 新预期：按 B-P0-3 拍板，自动拍板必须显式携带 canAuthorize === true
    // 依据：Wave 1 B-P0-3
    const roundASum = service.getRoom(room.roomId).messages.findLast((m) => m.roundId === roundA && m.kind === "steward_summary")!;
    await runner.runMentionRound(
      room.roomId,
      {
        prompt: "没问题",
        quotedMessageIds: [msgA1],
        seenSummaryMessageId: roundASum.messageId,
        seenSummaryHash: roundASum.summaryHash ?? computeRoomSummaryHash(roundASum),
      },
      true,
    );
    const approvals = service.getRoom(room.roomId).messages.filter((m) => m.kind === "conclusion_approved");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.roundId).toBe(roundA);
    expect(approvals[0]!.approvedItems).toContain("方案 A：启用 Redis 缓存");
    expect(approvals[0]!.approvedItems).not.toContain("方案 B：全量重构数据库");
    expect(writtenMemories.length).toBeGreaterThan(0);
    expect(writtenMemories.every((w) => w.input.roundId === roundA)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 3. #15 Blind Round Crash Before First Result Persists -> Restart Recovery
  // ---------------------------------------------------------------------------
  it("3. #15 recovers blind round interrupted before first answer persists: zero auto-rerun, identifies absent seats, no premature reveal on single-seat retry, full recovery supported", async () => {
    const dir = makeTempDir("syn-pkg3-blind-recovery-");
    const roomStore = new RoomStore(dir);
    const events: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const bus = { emit: (ev: RoomUpdatedWsEvent | RoomStreamWsEvent) => events.push(ev) } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: roomStore });

    const room = service.createRoom({
      title: "盲评中断恢复房",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "Alpha", entryId: "agy" },
        { memberId: "m2", label: "Beta", entryId: "codex" },
      ],
    });

    // Simulate crash right after user question + unrevealedRoundId persisted (0 staged answers on disk!)
    const crashedRoundId = randomUUID();
    await service.appendMessages(
      room.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: crashedRoundId,
          mode: "blind",
          content: "核心架构如何拆分？",
          targetMemberIds: ["m1", "m2"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: crashedRoundId },
    );

    // Kernel restarts -> brand new RoomRunner with empty in-memory state
    const { executor, calls } = makeFakeSubchannels(async ({ memberId }) => ({
      ok: true,
      content: `${memberId} 补答结论`,
    }));
    const restartedRunner = new RoomRunner({ dir, service, subchannels: executor });

    // Must NOT automatically re-run seats (zero quota burn!)
    expect(calls).toHaveLength(0);

    // getActiveStreams accurately flags BOTH absent target seats as interrupted (masked error)
    const streamsAfterRestart = restartedRunner.getActiveStreams(room.roomId);
    expect(streamsAfterRestart).toHaveLength(2);
    expect(streamsAfterRestart.map((s) => s.memberId).sort()).toEqual(["m1", "m2"]);
    expect(streamsAfterRestart.every((s) => s.phase === "error" && s.masked === true)).toBe(true);
    expect(streamsAfterRestart.every((s) => s.error === ROOM_INTERRUPTED_SEAT_MESSAGE)).toBe(true);

    // Single-seat manual recovery for m1 only -> succeeds (NO 404) AND MUST NOT prematurely reveal!
    const m1RetryRes = await restartedRunner.retryFailed(room.roomId, {
      roundId: crashedRoundId,
      memberId: "m1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.memberId).toBe("m1");
    expect(m1RetryRes.newMessages).toHaveLength(0); // Still masked/unrevealed!
    expect(service.getRoomMeta(room.roomId).unrevealedRoundIds).toContain(crashedRoundId);
    expect(service.getRoom(room.roomId).messages.some((m) => m.kind === "blind_reveal" && m.roundId === crashedRoundId)).toBe(false);

    // After m1 finishes: m1 is masked "done", m2 is still interrupted "error"
    const streamsMidway = restartedRunner.getActiveStreams(room.roomId);
    expect(streamsMidway.find((s) => s.memberId === "m1")?.phase).toBe("done");
    expect(streamsMidway.find((s) => s.memberId === "m2")?.phase).toBe("error");

    // Manual recovery for m2 -> NOW reveals BOTH m1 and m2 together!
    const m2RetryRes = await restartedRunner.retryFailed(room.roomId, {
      roundId: crashedRoundId,
      memberId: "m2",
    });
    expect(calls).toHaveLength(2);
    expect(m2RetryRes.newMessages.length).toBeGreaterThan(0);
    expect(service.getRoomMeta(room.roomId).unrevealedRoundIds).not.toContain(crashedRoundId);
    const revealedMsgs = service.getRoom(room.roomId).messages.filter((m) => m.roundId === crashedRoundId);
    expect(revealedMsgs.some((m) => m.kind === "blind_reveal")).toBe(true);
    expect(revealedMsgs.filter((m) => m.kind === "blind_answer" && m.status === "ok").map((m) => m.memberId).sort()).toEqual(["m1", "m2"]);

    // Whole-round retry after crash before first answer persisted -> succeeds (NO 409) & reveals both
    const crashedRound2 = randomUUID();
    await service.appendMessages(
      room.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: crashedRound2,
          mode: "blind",
          content: "第二轮全轮中断恢复测试",
          targetMemberIds: ["m1", "m2"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: crashedRound2 },
    );
    await restartedRunner.retryFailed(room.roomId, { roundId: crashedRound2 });
    expect(service.getRoomMeta(room.roomId).unrevealedRoundIds).not.toContain(crashedRound2);
    expect(
      service.getRoom(room.roomId).messages.filter((m) => m.roundId === crashedRound2 && m.kind === "blind_answer"),
    ).toHaveLength(2);

    // 3-seat blind round: m1 completed (ok), m2 explicitly stopped (error/cancelled), m3 crashed before persisting
    const room3 = service.createRoom({
      title: "三席位部分停止+中断恢复房",
      mode: "blind",
      stewardEnabled: false,
      members: [
        { memberId: "m1", label: "Alpha", entryId: "agy" },
        { memberId: "m2", label: "Beta", entryId: "codex" },
        { memberId: "m3", label: "Gamma", entryId: "claude" },
      ],
    });
    const round3 = randomUUID();
    await service.appendMessages(
      room3.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: round3,
          mode: "blind",
          content: "三席位会诊",
          targetMemberIds: ["m1", "m2", "m3"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: round3 },
    );
    await service.stageBlindAnswer(room3.roomId, round3, {
      messageId: randomUUID(), kind: "blind_answer", roundId: round3, mode: "blind",
      memberId: "m1", memberLabel: "Alpha", entryId: "agy", content: "m1 已完成", status: "ok", createdAt: AT,
    });
    await service.stageBlindAnswer(room3.roomId, round3, {
      messageId: randomUUID(), kind: "blind_answer", roundId: round3, mode: "blind",
      memberId: "m2", memberLabel: "Beta", entryId: "codex", content: ROOM_SEAT_STOPPED_MESSAGE,
      status: "error", error: ROOM_SEAT_STOPPED_MESSAGE, errorCategory: "cancelled", createdAt: AT,
    });

    const streams3 = restartedRunner.getActiveStreams(room3.roomId);
    expect(streams3.find((s) => s.memberId === "m1")?.phase).toBe("done");
    expect(streams3.find((s) => s.memberId === "m2")?.errorCategory).toBe("cancelled");
    expect(streams3.find((s) => s.memberId === "m3")?.error).toBe(ROOM_INTERRUPTED_SEAT_MESSAGE);

    // Recovering ONLY absent m3 completes the remaining seat and reveals the round (m2 was explicitly stopped)
    await restartedRunner.retryFailed(room3.roomId, { roundId: round3, memberId: "m3" });
    expect(service.getRoomMeta(room3.roomId).unrevealedRoundIds).not.toContain(round3);
    expect(service.getRoom(room3.roomId).messages.some((m) => m.roundId === round3 && m.kind === "blind_reveal")).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 4. roomsStore: reveal during in-flight stale GET forces new detail request
  //    and fences out stale pre-reveal response regardless of arrival order
  // ---------------------------------------------------------------------------
  it("4. roomsStore forces a fresh detail GET on blind-revealed instead of reusing stale in-flight GET and never lets stale response overwrite revealed state", async () => {
    const stalePreReveal = makeRoomDetail({
      lastSeq: 1,
      unrevealedRoundIds: ["rnd-1"],
      activeStreams: [
        {
          attemptId: "att-1",
          roundId: "rnd-1",
          memberId: "m1",
          memberLabel: "AGY",
          kind: "blind_answer",
          entryId: "agy",
          phase: "done",
          content: "",
          masked: true,
          seq: 1_000_000,
          startedAt: AT,
        },
      ],
    });
    const revealedMsgs: RoomMessage[] = [
      ...stalePreReveal.messages,
      {
        messageId: "att-1", seq: 2, kind: "blind_answer", roundId: "rnd-1", mode: "blind",
        memberId: "m1", memberLabel: "AGY", entryId: "agy", content: "AGY 完整盲评答案", status: "ok", createdAt: AT,
      },
      {
        messageId: "att-2", seq: 3, kind: "blind_answer", roundId: "rnd-1", mode: "blind",
        memberId: "m2", memberLabel: "Codex", entryId: "codex", content: "Codex 完整盲评答案", status: "ok", createdAt: AT,
      },
      {
        messageId: "rev-1", seq: 4, kind: "blind_reveal", roundId: "rnd-1", mode: "blind",
        content: "盲评已开牌", revealedMessageIds: ["att-1", "att-2"], status: "ok", createdAt: AT,
      },
    ];
    const freshPostReveal = makeRoomDetail({
      lastSeq: 4,
      unrevealedRoundIds: [],
      messages: revealedMsgs,
      activeStreams: [],
    });

    // Seed initial pre-reveal cache
    applyRoomDetail("n1", stalePreReveal);

    const deferreds: Array<{
      resolve: (v: DiscussionRoomDetailResponse) => void;
      reject: (e: unknown) => void;
    }> = [];
    const getRoomSpy = vi.spyOn(roomsClient, "getRoom").mockImplementation(
      () =>
        new Promise<DiscussionRoomDetailResponse>((resolve, reject) => {
          deferreds.push({ resolve, reject });
        }),
    );

    let observed: ReturnType<typeof useRoomDetail>;
    function Probe() {
      observed = useRoomDetail("n1", "room-reveal-1");
      return h("div");
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(h(Probe)));

    // --- Sub-case 4A: Req #1 (stale) in flight -> blind-revealed triggers Req #2 -> Req #2 resolves first -> Req #1 resolves late ---
    const req1Promise = hydrateRoomDetail("n1", "room-reveal-1", { force: true });
    expect(getRoomSpy).toHaveBeenCalledTimes(1);

    // Reveal event arrives while Req #1 is still pending -> MUST issue Req #2 (NOT reuse Req #1!)
    await act(async () => {
      applyWsEvent("n1", {
        type: "room-updated",
        roomId: "room-reveal-1",
        action: "blind-revealed",
        roundId: "rnd-1",
        summary: {
          roomId: "room-reveal-1",
          title: freshPostReveal.title,
          mode: "blind",
          members: freshPostReveal.members,
          archived: false,
          messageCount: revealedMsgs.length,
          lastSeq: 4,
          createdAt: AT,
          updatedAt: AT,
        },
      });
    });
    expect(getRoomSpy).toHaveBeenCalledTimes(2);

    // Req #2 resolves FIRST with post-reveal detail
    await act(async () => {
      deferreds[1]!.resolve(freshPostReveal);
      await Promise.resolve();
    });
    expect(observed!.room.unrevealedRoundIds).toEqual([]);
    expect(observed!.room.messages.some((m) => m.kind === "blind_reveal")).toBe(true);
    expect(Object.keys(observed!.activeStreams)).toHaveLength(0);

    // Req #1 resolves LATE with stale pre-reveal detail -> MUST NOT overwrite revealed state!
    await act(async () => {
      deferreds[0]!.resolve(stalePreReveal);
      await req1Promise;
    });
    expect(observed!.room.unrevealedRoundIds).toEqual([]);
    expect(observed!.room.lastSeq).toBe(4);
    expect(observed!.room.messages.some((m) => m.kind === "blind_reveal")).toBe(true);
    expect(Object.keys(observed!.activeStreams)).toHaveLength(0);

    // --- Sub-case 4B: First load (!cur), Req #3 in flight -> blind-revealed triggers Req #4 -> Req #3 resolves BEFORE Req #4 ---
    await act(async () => {
      resetRoomsStoreForTests();
    });
    deferreds.length = 0;
    getRoomSpy.mockClear();

    const firstLoadPromise = hydrateRoomDetail("n1", "room-reveal-1");
    expect(getRoomSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      applyWsEvent("n1", {
        type: "room-updated",
        roomId: "room-reveal-1",
        action: "blind-revealed",
        roundId: "rnd-1",
        summary: {
          roomId: "room-reveal-1",
          title: freshPostReveal.title,
          mode: "blind",
          members: freshPostReveal.members,
          archived: false,
          messageCount: revealedMsgs.length,
          lastSeq: 4,
          createdAt: AT,
          updatedAt: AT,
        },
      });
    });
    expect(getRoomSpy).toHaveBeenCalledTimes(2);

    // Stale Req #3 resolves FIRST -> MUST be discarded (not applied to store!)
    await act(async () => {
      deferreds[0]!.resolve(stalePreReveal);
      await Promise.resolve();
    });
    expect(observed).toBeUndefined();

    // Fresh Req #4 resolves SECOND -> store gets revealed state, and firstLoadPromise receives revealed detail!
    let firstLoadResult: DiscussionRoomDetailResponse | undefined;
    await act(async () => {
      deferreds[1]!.resolve(freshPostReveal);
      firstLoadResult = await firstLoadPromise;
    });
    expect(firstLoadResult?.unrevealedRoundIds).toEqual([]);
    expect(observed!.room.unrevealedRoundIds).toEqual([]);
    expect(observed!.room.messages.some((m) => m.kind === "blind_reveal")).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 5. #10 Both combined { archived: true, pinned: true } undo AND plain
  //    thread-unarchive undo cascade through unarchiveThreads() transactionally
  //    and NEVER swallow child errors
  // ---------------------------------------------------------------------------
  it("5. #10 restores parent + nested descendants atomically via unarchiveThreads() on both combined { archived, pinned } undo and plain archive undo without swallowing child errors", async () => {
    // --- 5A: Real kernel end-to-end combined { archived: true, pinned: true } undo ---
    const dataDir = makeTempDir("syn-pkg3-combo-undo-");
    const workDir = makeTempDir("syn-pkg3-combo-work-");
    const authToken = "pkg3-combo-token";
    const started = await startKernel({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      authToken,
      disableAutoMagpie: true,
      entries: [
        {
          id: "mock",
          label: "Mock",
          installed: true,
          models: [],
          command: process.execPath,
          args: ["-e", "process.stdin.resume()"],
          capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        },
      ],
    });
    onTestFinished(async () => {
      await started.dispose();
    });
    const client = new RemoteKernelClient(started.baseUrl, { token: authToken, fetch: nodeFetch });
    const project = await client.createProject({ name: "Combo Archive Project", cwd: workDir });
    const parent = await client.createThread({ projectId: project.projectId, entryId: "mock", title: "Combo Parent" });
    const child = await client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "Combo Child",
      parentThreadId: parent.threadId,
    });
    const grandchild = await client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "Combo Grandchild",
      parentThreadId: child.threadId,
    });

    await client.updateThread(parent.threadId, { archived: true, pinned: true });
    const snapArchived = await client.snapshot();
    const pArchived = snapArchived.threads.find((t) => t.threadId === parent.threadId);
    expect(pArchived?.archived).toBe(true);
    expect(pArchived?.pinned).toBe(true);
    expect(snapArchived.threads.find((t) => t.threadId === child.threadId)?.archived).toBe(true);
    expect(snapArchived.threads.find((t) => t.threadId === grandchild.threadId)?.archived).toBe(true);

    const audits = await client.listAudit();
    const comboAudit = audits.find(
      (a) =>
        a.undoSpec?.kind === "custom" &&
        a.undoSpec.section === "conversation-thread" &&
        a.undoSpec.id === parent.threadId,
    );
    expect(comboAudit).toBeTruthy();
    const savedChildIds = (comboAudit?.undoSpec as { childThreadIds?: string[] } | undefined)?.childThreadIds ?? [];
    expect(savedChildIds).toContain(child.threadId);
    expect(savedChildIds).toContain(grandchild.threadId);

    await client.undoAudit(comboAudit!.auditId);
    const snapUndone = await client.snapshot();
    const pRestored = snapUndone.threads.find((t) => t.threadId === parent.threadId);
    expect(pRestored?.archived).toBe(false);
    expect(pRestored?.pinned).toBe(false);
    expect(snapUndone.threads.find((t) => t.threadId === child.threadId)?.archived).toBe(false);
    expect(snapUndone.threads.find((t) => t.threadId === grandchild.threadId)?.archived).toBe(false);

    // --- 5B: Direct governance thread-unarchive & routerUndo custom undo both invoke unarchiveThreads() and propagate non-404 child errors ---
    const dir = makeTempDir("syn-pkg3-undo-tx-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const audit = new AuditStore(dir);
    const emitted: P.WsEventPayload[] = [];
    const bus = new EventBus((frame) => emitted.push(frame.event));
    const sessions = createSessionsDomain({
      db,
      dir,
      bus,
      host: { eventBus: { emit: async () => {} } as never },
      entry: () => ({
        id: "mock",
        label: "Mock",
        installed: true,
        models: [],
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      }),
      notify: () => {},
      kernelEnv: () => ({}),
      healthy: () => true,
      getMemory: () => undefined,
      getWorkflows: () => undefined,
      getBots: () => ({ syncArchivedThread: () => {}, syncActiveModel: () => {} }) as never,
      resolveManagedModel: undefined,
      customMcpServers: [],
      defaultMcp: null,
    });
    onTestFinished(async () => {
      await sessions.engine.dispose();
    });

    const proj = db.createProject("win-1", "Tx Workspace", dir);
    const p1 = db.createThread(proj.projectId, "mock", "P1");
    const c1 = db.createThread(proj.projectId, "mock", "C1");
    sessions.engine.meta.setParentThreadId(c1.threadId, p1.threadId);
    sessions.updateThread(p1.threadId, { archived: true });

    const unarchiveSpy = vi.spyOn(sessions, "unarchiveThreads");
    const fakeCtx = {
      db,
      dir,
      bus,
      audit,
      engine: sessions.engine,
      updateThread: sessions.updateThread,
      domains: { sessions },
      entry: () => ({ id: "mock" }),
    } as unknown as KernelContext;

    const plainReceipt = audit.record({
      capabilityId: "update_thread",
      moduleId: "conversations",
      caller: "desktop",
      summary: "归档对话",
      undoSpec: {
        kind: "thread-unarchive",
        threadId: p1.threadId,
        previousArchived: false,
        childThreadIds: [c1.threadId],
      },
    });

    // Inject non-404 DB error on child restore -> governance thread-unarchive MUST NOT swallow it and MUST rollback parent!
    const origUpdate = db.update.bind(db);
    const updateSpy = vi.spyOn(db, "update").mockImplementation((tid, values) => {
      if (tid === c1.threadId && values.archived === false) {
        throw new Error("SQLITE_BUSY: child restore failed");
      }
      return origUpdate(tid, values);
    });

    await expect(
      handleGovernance(fakeCtx, {
        section: "audit",
        id: plainReceipt.auditId,
        action: "undo",
        sub: "",
        rest: [],
        method: "POST",
        url: new URL(`http://localhost/api/audit/${plainReceipt.auditId}/undo`),
        data: {},
        headers: {},
        auth: { caller: "desktop", tokenId: "tok-1" },
      } as unknown as DomainRequest),
    ).rejects.toThrow("SQLITE_BUSY: child restore failed");
    expect(unarchiveSpy).toHaveBeenCalledWith(p1.threadId, [c1.threadId]);
    // Transaction rolled back: parent remains archived and audit record remains ok/undoable!
    expect(db.thread(p1.threadId).archived).toBe(true);
    expect(db.thread(c1.threadId).archived).toBe(true);
    expect(audit.get(plainReceipt.auditId)?.status).toBe("ok");

    // Once transient error clears -> governance thread-unarchive restores both parent-first via unarchiveThreads()
    updateSpy.mockRestore();
    emitted.length = 0;
    await handleGovernance(fakeCtx, {
      section: "audit",
      id: plainReceipt.auditId,
      action: "undo",
      sub: "",
      rest: [],
      method: "POST",
      url: new URL(`http://localhost/api/audit/${plainReceipt.auditId}/undo`),
      data: {},
      headers: {},
      auth: { caller: "desktop", tokenId: "tok-1" },
    } as unknown as DomainRequest);
    expect(db.thread(p1.threadId).archived).toBe(false);
    expect(db.thread(c1.threadId).archived).toBe(false);
    const restoredOrder = emitted
      .filter((e): e is Extract<P.WsEventPayload, { type: "thread-updated" }> => e.type === "thread-updated")
      .map((e) => e.thread.threadId);
    expect(restoredOrder).toEqual([p1.threadId, c1.threadId]);

    // Also verify routerUndo custom conversation-thread undo does NOT swallow child errors and rolls back
    sessions.updateThread(p1.threadId, { archived: true, pinned: true });
    const comboReceipt = audit.record({
      capabilityId: "update_thread",
      moduleId: "conversations",
      caller: "desktop",
      summary: "归档并置顶对话",
      undoSpec: {
        kind: "custom",
        section: "conversation-thread",
        id: p1.threadId,
        previous: { archived: false, pinned: false },
        applied: { archived: true, pinned: true },
        childThreadIds: [c1.threadId],
      },
    });
    const updateSpy2 = vi.spyOn(db, "update").mockImplementation((tid, values) => {
      if (tid === c1.threadId && values.archived === false) {
        throw new Error("SQLITE_IOERR: combo child restore failed");
      }
      return origUpdate(tid, values);
    });
    await expect(handleCustomAuditUndo(fakeCtx, comboReceipt.auditId)).rejects.toThrow(
      "SQLITE_IOERR: combo child restore failed",
    );
    expect(db.thread(p1.threadId).archived).toBe(true);
    expect(sessions.engine.meta.thread(db.thread(p1.threadId)).pinned).toBe(true);
    updateSpy2.mockRestore();
  });

  // ---------------------------------------------------------------------------
  // 6. #02 Btw sensitivity completion: blocks pure_labor pool when thread's
  //    bound Bot owns a sensitive project OR historical transcript referenced
  //    a sensitive project / sensitive Bot thread (even past the 12-msg window)
  // ---------------------------------------------------------------------------
  it("6. #02 answerBtw blocks pure_labor pool for sensitive Bot threads and threads with historical @thread:/referencedThreads to sensitive projects, and sets X-Syn-Sensitive-Project on trusted models", async () => {
    const dir = makeTempDir("syn-pkg3-btw-sens-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());

    // [旧预期 → 新预期 → 依据]
    // 旧预期：夹具将 normalProj/sensitiveProj 建在内核 dataDir（dir）内部
    // 新预期：使用独立工作区目录 wsDir 存放普通项目与敏感项目，确保 6a/6b/6c 真正走 Bot/历史引用链路拦截，且 6e cleanThread 允许走 pure_labor
    // 依据：Astra R1-B05（evaluateProjectSensitivity 传入 dataDir 后，数据目录内未豁免路径按敏感密钥目录拦截）
    const wsDir = makeTempDir("syn-pkg3-btw-ws-");
    const normalProj = db.createProject("win-1", "Normal Playground", path.join(wsDir, "normal-app"));
    const sensitiveProj = db.createProject("win-1", "Prod-ERP-Core", path.join(wsDir, "prod-erp-core"));
    const sensitiveBot = db.createBot({
      name: "ERP 助手",
      entryId: "lenny",
      modelId: "lenny/claude-sonnet-4-6",
      mode: "persistent",
      allowedCommands: [],
      recipeFile: "erp-bot.md",
      status: "idle",
      nativeCompactCount: 0,
      maxNativeCompacts: 2,
      compactTriggerRatio: 0.72,
      postCompactRolloverRatio: 0.85,
      fallbackRolloverRatio: 0.9,
    });

    const botThreadInNormalProj = db.createThread(
      normalProj.projectId,
      "lenny",
      "普通项目中的敏感 Bot 对话",
      "apikey/pure_labor/deepseek-chat",
      { originKind: "bot", botId: sensitiveBot.botId },
    );
    const botThreadTrustedModel = db.createThread(
      normalProj.projectId,
      "lenny",
      "敏感 Bot 受信模型对话",
      "lenny/claude-sonnet-4-6",
      { originKind: "bot", botId: sensitiveBot.botId },
    );
    const sensitiveThread = db.createThread(sensitiveProj.projectId, "lenny", "ERP 订单表设计");
    const historyRefThread = db.createThread(
      normalProj.projectId,
      "lenny",
      "普通线程曾引用 ERP",
      "apikey/pure_labor/deepseek-chat",
    );
    const persistedBotRefThread = db.createThread(
      normalProj.projectId,
      "lenny",
      "普通线程引用敏感 Bot 线程",
      "apikey/pure_labor/deepseek-chat",
    );
    const cleanThread = db.createThread(
      normalProj.projectId,
      "lenny",
      "完全普通对话",
      "apikey/pure_labor/deepseek-chat",
    );

    const itemsByThread = new Map<string, P.TranscriptItem[]>([
      [
        botThreadInNormalProj.threadId,
        [{ itemId: "u-b1", threadId: botThreadInNormalProj.threadId, type: "user", text: "你好", createdAt: AT }],
      ],
      [
        botThreadTrustedModel.threadId,
        [{ itemId: "u-b2", threadId: botThreadTrustedModel.threadId, type: "user", text: "你好", createdAt: AT }],
      ],
      [
        historyRefThread.threadId,
        [
          {
            itemId: "u-h0",
            threadId: historyRefThread.threadId,
            type: "user",
            text: `请结合 @thread:${sensitiveThread.threadId} 总结订单接口`,
            createdAt: AT,
          },
          // Push 14 newer turns so the original @thread reference scrolls past the last-12 excerpt window!
          ...Array.from({ length: 14 }, (_, idx) => ({
            itemId: `m-h-${idx}`,
            threadId: historyRefThread.threadId,
            type: (idx % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
            text: `后续讨论第 ${idx + 1} 轮`,
            createdAt: AT,
          })),
        ],
      ],
      [
        persistedBotRefThread.threadId,
        [
          {
            itemId: "u-p1",
            threadId: persistedBotRefThread.threadId,
            type: "user",
            text: "请基于前面助手的结论继续",
            referencedThreads: [
              {
                threadId: botThreadInNormalProj.threadId,
                title: botThreadInNormalProj.title,
                projectId: normalProj.projectId,
              },
            ],
            createdAt: AT,
          },
        ],
      ],
      [
        cleanThread.threadId,
        [{ itemId: "u-c1", threadId: cleanThread.threadId, type: "user", text: "普通问答", createdAt: AT }],
      ],
    ]);

    const outboundCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "apikey/pure_labor/deepseek-chat", protocol: "openai-completions", apiKeyGroup: "pure_labor" },
              { id: "lenny/claude-sonnet-4-6", protocol: "openai-completions" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      outboundCalls.push({ url, headers: hdrs });
      return new Response(
        JSON.stringify(url.endsWith("/v1/responses")
          ? { output_text: "旁白回复 OK" }
          : { choices: [{ message: { content: "旁白回复 OK" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const btwCtx = {
      dir,
      db,
      bots: {
        get: (bid: string) => ({
          ...db.bot(bid),
          ...(bid === sensitiveBot.botId ? { projectId: sensitiveProj.projectId, enabled: true } : {}),
        }),
      },
      control: { ownGatewayUrl: "http://127.0.0.1:3460" },
      engine: {
        items: (tid: string) => itemsByThread.get(tid) ?? [],
        meta: { read: () => ({ threads: {} }), safeSettings: () => ({}) },
      },
    } as unknown as KernelContext;

    // 6a: Sensitive Bot thread in normal project -> BLOCKED (403) on pure_labor, 0 completion requests
    const resBotBlocked = await answerBtw(btwCtx, botThreadInNormalProj.threadId, { question: "帮我概括一下" });
    expect(resBotBlocked).toBeInstanceOf(OperationFailure);
    expect(((resBotBlocked as OperationFailure).error as { status?: number }).status).toBe(403);
    expect(outboundCalls).toHaveLength(0);

    // 6b: Historical @thread:<sensitiveThreadId> even outside last 12 messages -> BLOCKED (403), 0 completion requests
    const resHistBlocked = await answerBtw(btwCtx, historyRefThread.threadId, { question: "刚才说的方案有什么坑？" });
    expect(resHistBlocked).toBeInstanceOf(OperationFailure);
    expect(((resHistBlocked as OperationFailure).error as { status?: number }).status).toBe(403);
    expect(outboundCalls).toHaveLength(0);

    // 6c: Persisted referencedThreads pointing to a sensitive Bot thread (whose own projectId is normal) -> BLOCKED (403)
    const resRefBotBlocked = await answerBtw(btwCtx, persistedBotRefThread.threadId, { question: "展开讲讲" });
    expect(resRefBotBlocked).toBeInstanceOf(OperationFailure);
    expect(((resRefBotBlocked as OperationFailure).error as { status?: number }).status).toBe(403);
    expect(outboundCalls).toHaveLength(0);

    // 6d: Sensitive Bot thread with trusted model -> ALLOWED AND carries X-Syn-Sensitive-Project: 1
    const resTrusted = await answerBtw(btwCtx, botThreadTrustedModel.threadId, { question: "总结要点" });
    expect(resTrusted).toEqual({ answer: "旁白回复 OK" });
    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0]!.headers["x-syn-sensitive-project"]).toBe("1");

    // 6e: Clean non-sensitive thread with pure_labor model -> ALLOWED WITHOUT X-Syn-Sensitive-Project header
    const resClean = await answerBtw(btwCtx, cleanThread.threadId, { question: "1+1=?" });
    expect(resClean).toEqual({ answer: "旁白回复 OK" });
    expect(outboundCalls).toHaveLength(2);
    expect(outboundCalls[1]!.headers["x-syn-sensitive-project"]).toBeUndefined();
    const cleanTarget = new URL(outboundCalls[1]!.url);
    expect(cleanTarget.pathname).toBe("/v1/responses");
    expect(cleanTarget.origin).not.toBe(btwCtx.control.ownGatewayUrl);
  });

  // ---------------------------------------------------------------------------
  // 7. #11 Blind round interrupted (phase: "error"): rendering useRoomSessionActions
  //    + RoomTopicCard allows clicking the real in-place retry button and sends
  //    retryRoomSeat, while genuinely running ("started"/"delta") seats stay guarded
  // ---------------------------------------------------------------------------
  it("7. #11 unlocks in-place retry button on interrupted blind seat (phase: error) via useRoomSessionActions + RoomTopicCard and dispatches real retryRoomSeat request", async () => {
    const interruptedDetail = makeRoomDetail({
      roomId: "room-retry-ui-1",
      unrevealedRoundIds: ["rnd-1"],
      activeStreams: [
        {
          attemptId: "att-m1",
          roundId: "rnd-1",
          memberId: "m1",
          memberLabel: "AGY",
          kind: "blind_answer",
          entryId: "agy",
          modelId: "claude-opus-4-6",
          phase: "done",
          content: "",
          masked: true,
          seq: 1_000_000,
          startedAt: AT,
        },
        {
          attemptId: "interrupted:rnd-1:m2",
          roundId: "rnd-1",
          memberId: "m2",
          memberLabel: "Codex",
          kind: "blind_answer",
          entryId: "codex",
          modelId: "gpt-5.4",
          phase: "error",
          content: "",
          masked: true,
          seq: 1_000_000,
          startedAt: AT,
          error: ROOM_INTERRUPTED_SEAT_MESSAGE,
          errorCategory: "unknown",
        },
      ],
    });
    applyRoomDetail("n1", interruptedDetail);
    vi.spyOn(roomsClient, "getRoom").mockResolvedValue(interruptedDetail);
    const retrySpy = vi.spyOn(roomsClient, "retryRoomSeat").mockResolvedValue({
      room: interruptedDetail,
      roundId: "rnd-1",
      newMessages: [],
      streaming: true,
      activeMemberIds: ["m2"],
    });

    let latestActions!: ReturnType<typeof useRoomSessionActions>;
    function Harness() {
      const detail = useRoomDetail("n1", "room-retry-ui-1");
      const actions = useRoomSessionActions({
        nodeId: "n1",
        roomId: "room-retry-ui-1",
        detail,
        viewMode: "blind",
        onOpenDock: vi.fn(),
        confirm: vi.fn().mockResolvedValue(true),
      });
      latestActions = actions;
      const room = actions.room;
      if (!room) return null;
      const rounds = groupMessagesByRound(room.messages);
      const round = rounds[0]!;
      return h(RoomTopicCard, {
        round,
        topicIndex: 1,
        layoutMode: "grid",
        members: actions.activeMembers,
        memberById: actions.memberById,
        entriesById: new Map(),
        activeStreamsForRound: actions.activeStreams,
        isUnrevealedBlind: Boolean(room.unrevealedRoundIds?.includes(round.roundId)),
        archived: room.archived,
        submitting: actions.submitting,
        canStartRound: actions.canStartRound,
        judgingRound: actions.judgingRound,
        quotedMessageIds: [],
        quotedRoundId: null,
        allMessagesById: new Map(room.messages.map((m) => [m.messageId, m])),
        allRoundIndexById: new Map([[round.roundId, 1]]),
        onFocusMemberConfig: vi.fn(),
        onToggleQuoteMessage: vi.fn(),
        onQuoteRound: vi.fn(),
        onControlRound: vi.fn(),
        onRunJudge: vi.fn(),
        onRetrySeat: (rid: string, mid: string) => {
          void actions.retrySeat(rid, mid);
        },
      });
    }

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(h(Harness));
      await Promise.resolve();
    });

    // Only "done" and "error" placeholders exist -> NOT running!
    expect(latestActions.hasActiveStreams).toBe(false);
    expect(latestActions.canStartRound).toBe(true);

    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="retry-seat-btn-rnd-1-m2"]');
    expect(retryBtn).toBeTruthy();
    expect(retryBtn!.disabled).toBe(false);

    // Clicking the real "原位补答" button MUST dispatch retryRoomSeat!
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledWith("n1", "room-retry-ui-1", {
      roundId: "rnd-1",
      memberId: "m2",
      async: true,
    });

    // Now seat m2 has an optimistic phase="started" stream -> hasActiveStreams is true & duplicate retrySeat is guarded!
    expect(latestActions.hasActiveStreams).toBe(true);
    await act(async () => {
      await latestActions.retrySeat("rnd-1", "m2");
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // 8. #12 Crash after all blind seats persisted but before reveal -> restart
  //    triggers idempotent recovery reveal with 0 model reruns, while rounds
  //    with still-missing seats remain unrevealed for manual retry
  // ---------------------------------------------------------------------------
  it("8. #12 idempotently reveals an unrevealed blind round on restart when all target seats already settled before crash (0 model reruns), without prematurely revealing incomplete rounds", async () => {
    const dir = makeTempDir("syn-pkg3-pre-reveal-crash-");
    const roomStore = new RoomStore(dir);
    const events: Array<RoomUpdatedWsEvent | RoomStreamWsEvent> = [];
    const bus = { emit: (ev: RoomUpdatedWsEvent | RoomStreamWsEvent) => events.push(ev) } as unknown as EventBus;
    const service = createRoomService({ dir, bus, store: roomStore });

    const room = service.createRoom({
      title: "开牌前崩溃恢复房",
      mode: "blind",
      stewardEnabled: true,
      members: [
        { memberId: "m1", label: "Alpha", entryId: "agy" },
        { memberId: "m2", label: "Beta", entryId: "codex" },
      ],
    });

    // Round 1: BOTH target seats persisted staged blind answers, then process crashed BEFORE revealBlindRound!
    const readyRoundId = randomUUID();
    await service.appendMessages(
      room.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: readyRoundId,
          mode: "blind",
          content: "两席均已答完但在开牌前崩溃",
          targetMemberIds: ["m1", "m2"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: readyRoundId },
    );
    await service.stageBlindAnswer(room.roomId, readyRoundId, {
      messageId: randomUUID(), kind: "blind_answer", roundId: readyRoundId, mode: "blind",
      memberId: "m1", memberLabel: "Alpha", entryId: "agy", content: "Alpha 完整盲评答案", status: "ok", createdAt: AT,
    });
    await service.stageBlindAnswer(room.roomId, readyRoundId, {
      messageId: randomUUID(), kind: "blind_answer", roundId: readyRoundId, mode: "blind",
      memberId: "m2", memberLabel: "Beta", entryId: "codex", content: "Beta 完整盲评答案", status: "ok", createdAt: AT,
    });

    // Round 2: Only m1 settled, m2 missing/interrupted -> MUST stay unrevealed!
    const incompleteRoundId = randomUUID();
    await service.appendMessages(
      room.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: incompleteRoundId,
          mode: "blind",
          content: "仅一席答完另一席缺席",
          targetMemberIds: ["m1", "m2"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: incompleteRoundId },
    );
    await service.stageBlindAnswer(room.roomId, incompleteRoundId, {
      messageId: randomUUID(), kind: "blind_answer", roundId: incompleteRoundId, mode: "blind",
      memberId: "m1", memberLabel: "Alpha", entryId: "agy", content: "Alpha 第二轮答案", status: "ok", createdAt: AT,
    });

    // Restart with fresh RoomRunner (empty in-memory state)
    const { executor, calls } = makeFakeSubchannels(async ({ memberId }) => ({
      ok: true,
      content: `${memberId} 不应被自动重跑`,
    }));
    const restartedRunner = new RoomRunner({ dir, service, subchannels: executor });

    // Concurrent reconcile calls -> idempotent single reveal of readyRoundId, ZERO model reruns!
    const [r1, r2] = await Promise.all([
      restartedRunner.reconcileUnrevealedBlindRounds(room.roomId),
      restartedRunner.reconcileUnrevealedBlindRounds(room.roomId),
    ]);
    expect([...r1, ...r2]).toEqual([readyRoundId]);
    expect(calls).toHaveLength(0);

    // Subsequent reconcile is a strict no-op
    expect(await restartedRunner.reconcileUnrevealedBlindRounds(room.roomId)).toEqual([]);
    expect(calls).toHaveLength(0);

    const afterRoom = service.getRoom(room.roomId);
    const afterMeta = service.getRoomMeta(room.roomId);
    expect(afterMeta.unrevealedRoundIds).toEqual([incompleteRoundId]);
    expect(afterRoom.messages.filter((m) => m.roundId === readyRoundId && m.kind === "blind_reveal")).toHaveLength(1);
    expect(
      afterRoom.messages
        .filter((m) => m.roundId === readyRoundId && m.kind === "blind_answer" && m.status === "ok")
        .map((m) => m.memberId)
        .sort(),
    ).toEqual(["m1", "m2"]);

    // Incomplete round stayed blind with m2 still flagged interrupted
    expect(afterRoom.messages.some((m) => m.roundId === incompleteRoundId && m.kind === "blind_reveal")).toBe(false);
    const remainingStreams = restartedRunner.getActiveStreams(room.roomId);
    expect(remainingStreams.filter((s) => s.roundId === readyRoundId)).toHaveLength(0);
    expect(remainingStreams.find((s) => s.roundId === incompleteRoundId && s.memberId === "m2")?.phase).toBe("error");
    expect(calls).toHaveLength(0);

    // Round 3: 1 ok + 1 explicitly stopped (cancelled) crashed before reveal -> getActiveStreams triggers idempotent auto-reveal with 0 model reruns!
    const stoppedReadyRoundId = randomUUID();
    await service.appendMessages(
      room.roomId,
      [
        {
          messageId: randomUUID(),
          kind: "user",
          roundId: stoppedReadyRoundId,
          mode: "blind",
          content: "一席成功一席明确停掉后开牌前崩溃",
          targetMemberIds: ["m1", "m2"],
          status: "ok",
          createdAt: AT,
        },
      ],
      { unrevealedRoundId: stoppedReadyRoundId },
    );
    await service.stageBlindAnswer(room.roomId, stoppedReadyRoundId, {
      messageId: randomUUID(), kind: "blind_answer", roundId: stoppedReadyRoundId, mode: "blind",
      memberId: "m1", memberLabel: "Alpha", entryId: "agy", content: "Alpha 第三轮答案", status: "ok", createdAt: AT,
    });
    await service.stageBlindAnswer(room.roomId, stoppedReadyRoundId, {
      messageId: randomUUID(), kind: "blind_answer", roundId: stoppedReadyRoundId, mode: "blind",
      memberId: "m2", memberLabel: "Beta", entryId: "codex", content: ROOM_SEAT_STOPPED_MESSAGE,
      status: "error", error: ROOM_SEAT_STOPPED_MESSAGE, errorCategory: "cancelled", createdAt: AT,
    });
    restartedRunner.getActiveStreams(room.roomId);
    await new Promise((r) => setTimeout(r, 30));
    expect(service.getRoomMeta(room.roomId).unrevealedRoundIds).toEqual([incompleteRoundId]);
    expect(service.getRoom(room.roomId).messages.filter((m) => m.roundId === stoppedReadyRoundId && m.kind === "blind_reveal")).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 9. #13 Isolated Astra timing race: stale getRoom in-flight while live WS
  //    room-updated (title rename, same lastSeq) + room-stream (seat started)
  //    arrive -> stale HTTP response MUST preserve both new title and live seat
  // ---------------------------------------------------------------------------
  it("9. #13 preserves live WS room title rename and running seat stream when an older in-flight getRoom HTTP response resolves late", async () => {
    const oldDetail = makeRoomDetail({
      roomId: "room-live-race-1",
      title: "旧标题",
      lastSeq: 1,
      updatedAt: AT,
      activeStreams: [],
    });
    applyRoomDetail("n1", oldDetail);

    const deferreds: Array<{ resolve: (v: DiscussionRoomDetailResponse) => void }> = [];
    vi.spyOn(roomsClient, "getRoom").mockImplementation(
      () =>
        new Promise<DiscussionRoomDetailResponse>((resolve) => {
          deferreds.push({ resolve });
        }),
    );

    let observed: ReturnType<typeof useRoomDetail>;
    function Probe() {
      observed = useRoomDetail("n1", "room-live-race-1");
      return h("div");
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(h(Probe)));

    // Step 1: Start HTTP getRoom (pending)
    const staleReqPromise = hydrateRoomDetail("n1", "room-live-race-1", { force: true });
    expect(deferreds).toHaveLength(1);

    // Step 2: Live WS room-updated renames title to "新标题" (lastSeq unchanged = 1!)
    await act(async () => {
      applyWsEvent("n1", {
        type: "room-updated",
        roomId: "room-live-race-1",
        action: "updated",
        summary: {
          roomId: "room-live-race-1",
          title: "新标题",
          mode: "blind",
          members: oldDetail.members,
          archived: false,
          messageCount: oldDetail.messages.length,
          lastSeq: 1,
          createdAt: AT,
          updatedAt: AT, // Even identical timestamp MUST NOT revert!
        },
      });
    });

    // Step 3: Live WS room-stream starts seat m1
    await act(async () => {
      applyWsEvent("n1", {
        type: "room-stream",
        roomId: "room-live-race-1",
        roundId: "rnd-1",
        memberId: "m1",
        memberLabel: "AGY",
        kind: "blind_answer",
        attemptId: "att-live-1",
        entryId: "agy",
        phase: "started",
        seq: 0,
      });
    });
    expect(observed!.room.title).toBe("新标题");
    expect(Object.keys(observed!.activeStreams)).toEqual(["rnd-1::m1"]);

    // Step 4: Step 1's stale HTTP detail (title="旧标题", activeStreams=[]) resolves!
    await act(async () => {
      deferreds[0]!.resolve(oldDetail);
      await staleReqPromise;
    });

    // Both live title AND running seat MUST be 100% preserved!
    expect(observed!.room.title).toBe("新标题");
    expect(Object.keys(observed!.activeStreams)).toEqual(["rnd-1::m1"]);
    expect(observed!.activeStreams["rnd-1::m1"]?.phase).toBe("started");
    expect(observed!.activeStreams["rnd-1::m1"]?.attemptId).toBe("att-live-1");

    // Variant B: Live WS starts a brand-new round rnd-2 while stale getRoom is in flight
    const staleReq2Promise = hydrateRoomDetail("n1", "room-live-race-1", { force: true });
    await act(async () => {
      applyWsEvent("n1", {
        type: "room-updated",
        roomId: "room-live-race-1",
        action: "updated",
        summary: {
          roomId: "room-live-race-1",
          title: "新标题 V2",
          mode: "blind",
          members: oldDetail.members,
          archived: false,
          messageCount: oldDetail.messages.length,
          lastSeq: 1,
          createdAt: AT,
          updatedAt: "2026-12-15T08:05:00.000Z",
        },
      });
      applyWsEvent("n1", {
        type: "room-stream",
        roomId: "room-live-race-1",
        roundId: "rnd-2",
        memberId: "m2",
        memberLabel: "Codex",
        kind: "blind_answer",
        attemptId: "att-live-rnd2-m2",
        entryId: "codex",
        phase: "started",
        seq: 0,
      });
    });
    await act(async () => {
      deferreds[1]!.resolve(oldDetail);
      await staleReq2Promise;
      await Promise.resolve();
    });
    expect(observed!.room.title).toBe("新标题 V2");
    expect(observed!.activeStreams["rnd-2::m2"]?.phase).toBe("started");
    expect(observed!.activeStreams["rnd-2::m2"]?.attemptId).toBe("att-live-rnd2-m2");
    // Bounded gentle authoritative reconcile was scheduled once for unbacked round rnd-2
    expect(deferreds.length).toBe(3);
  });
});
