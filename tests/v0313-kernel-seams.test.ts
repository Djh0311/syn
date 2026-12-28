import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inferKnownModelContextWindow, recordMeasuredContextUsage } from "../src/kernel/agent/contextUsageState";
import type { EngineHost } from "../src/kernel/agent/types";
import { RoomRunner } from "../src/kernel/rooms/roomRunner";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { computeRoomSummaryHash, executeRoomApproval, parseStewardMention as stewardParseStewardMention } from "../src/kernel/rooms/roomSteward";
import { parseStewardMention as sharedParseStewardMention } from "../src/shared/contracts/rooms";
import roomsDomain, { handle as handleRooms } from "../src/kernel/modules/rooms";
import { EventBus } from "../src/kernel/eventBus";
import { GavelGate, digestArgs } from "../src/kernel/gavelGate";
import { handle as handleGovernance } from "../src/kernel/modules/governance";
import { createMcpRouteHandler } from "../src/account-gateway/mcpRoutes";
import { isMorningDeliveryFilePath, scanLocalMorningDeliveryFiles } from "../src/kernel/memory/morningActivity";
import { assertPublishable, assertSafeTarget, maskKnownSecrets, redactSecrets } from "../src/kernel/ops/opsSanitizeGuard";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { createMockRoomSubchannels } from "./helpers/roomTestSubchannel";
import { fixture } from "./kernelFixture";

const tempDirs = new Set<string>();
function tempDir(prefix = "syn-v0313-kernel-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
  vi.useRealTimers();
});

describe("v0.3.13 Package A kernel context usage seams", () => {
  it.each([
    ["gemini-4-neon-high", "gemini-4-neon-xhigh"],
    ["gemini-4-neon-xhigh", "gemini-4-neon-high"],
  ])("lazy session restore preserves persisted usage across effort-only model identity %s -> %s", async (savedModel, restoredModel) => {
    const id = "thread-context";
    const thread: any = { threadId: id, entryId: "mock", projectId: "p", title: "t", status: "idle", archived: false, queuedCount: 0, createdAt: "2026-12-22T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z", lastActivityAt: "2026-12-22T00:00:00.000Z", acpSessionId: "saved-session", modelId: savedModel, usageUsed: 42_000, usageSize: 1_000_000 };
    const runtime: Record<string, unknown> = {};
    const rpc = { init: async () => ({ agentCapabilities: { loadSession: true } }), call: async (method: string) => method === "session/load" ? { sessionId: "saved-session", models: { currentModelId: restoredModel } } : {}, close: async () => {} };
    const session: any = { cwd: tempDir(), rpc, closing: false, sid: undefined };
    const host: any = {
      db: { thread: () => thread }, sessions: new Map([[id, session]]), servers: [],
      meta: { read: () => ({ threads: { [id]: { disabledMcpNames: [] } } }), runtime: (_id: string, patch: any) => Object.assign(runtime, patch), setEffort: vi.fn() },
      getMcpProvider: () => undefined, getEnvProvider: () => undefined, lookup: () => undefined, update: (_id: string, patch: any) => Object.assign(thread, patch),
      bus: { emit: vi.fn() },
    } as unknown as EngineHost;
    await (await import("../src/kernel/agent/sessionLifecycle")).ensureSessionConnected(host, new Map(), id, thread, { id: "mock", label: "Mock", command: process.execPath, defaultModelId: savedModel, installed: true, models: [], capabilities: { mcp: false, nativeCompact: false, loadSession: true, cancel: true } } as any, session, undefined, false, {}, undefined, true);
    expect(thread).toMatchObject({ usageUsed: 42_000, usageSize: 1_000_000 });
    expect(runtime.contextUsage).toBeUndefined();
  });

  it("invalidates on a genuine restored base-model change and resolves catalog windows through modelId/familyId effort suffixes", () => {
    const thread: any = { threadId: "t", entryId: "agy", modelId: "gemini-4-neon-high", usageUsed: 10, usageSize: 100 };
    const host: any = {
      lookup: () => ({ models: [{ modelId: "catalog-variant-high", familyId: "gemini-4-neon", contextWindow: 900_000 }] }),
      db: { thread: () => thread }, sessions: new Map(), meta: { runtime: () => ({}) },
      update: (_id: string, patch: any) => Object.assign(thread, patch), bus: { emit: vi.fn() },
    };
    expect(inferKnownModelContextWindow(host, thread, "gemini-4-neon-xhigh")).toBe(900_000);
    recordMeasuredContextUsage(host, "t", { used: 10, size: 100 });
    const restored: any = { cwd: tempDir(), closing: false, rpc: { init: async () => ({ agentCapabilities: { loadSession: true } }), call: async (method: string) => method === "session/load" ? { sessionId: "sid", models: { currentModelId: "gemini-4-pro" } } : {}, close: async () => {} } };
    const entry: any = { id: "mock", label: "Mock", command: "mock", defaultModelId: "gemini-4-neon-high", installed: true, models: [], capabilities: { mcp: false, nativeCompact: false, loadSession: true, cancel: true } };
    const fullHost: any = { ...host, servers: [], getMcpProvider: () => undefined, getEnvProvider: () => undefined, meta: { read: () => ({ threads: { t: { disabledMcpNames: [] } } }), runtime: () => ({}) } };
    return (async () => {
      await (await import("../src/kernel/agent/sessionLifecycle")).ensureSessionConnected(fullHost, new Map(), "t", { ...thread, acpSessionId: "sid" }, entry, restored, undefined, false, {}, undefined, true);
      expect(thread.usageUsed).toBeNull();
      expect(thread.usageSize).toBeNull();
    })() as never;
  });

  it("does not invalidate on config effort-only changes, but invalidates on a real model switch", async () => {
    const { setConfigOption } = await import("../src/kernel/agent/configOptions");
    const id = "t-config";
    const thread: any = { threadId: id, entryId: "mock", archived: false, modelId: "gemini-4-neon-high", usageUsed: 5, usageSize: 100 };
    const modelOption = { id: "model", type: "select", category: "model", name: "Model", interactive: true, currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }, { value: "gemini-4-pro", name: "Pro" }] };
    const effortOption = { id: "effort", type: "select", category: "thought_level", name: "Effort", interactive: true, currentValue: "high", options: [{ value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] };
    const session: any = { sid: "s", model: "gemini-4-neon-high", effort: "high", configOptions: [modelOption, effortOption], closing: false, rpc: { call: vi.fn(async (_method: string, input: any) => ({ configOptions: [modelOption, { ...effortOption, currentValue: input.value }] })) } };
    const runtime: any = {};
    const entry: any = { id: "mock", label: "Mock", command: "mock", installed: true, defaultModelId: "gemini-4-neon-high", models: [{ modelId: "gemini-4-neon-high", familyId: "gemini-4-neon", variantEffort: "high" }, { modelId: "gemini-4-neon-xhigh", familyId: "gemini-4-neon", variantEffort: "xhigh" }, { modelId: "gemini-4-pro" }], capabilities: { mcp: false } };
    const host: any = { isDisposed: () => false, db: { thread: () => thread }, sessions: new Map([[id, session]]), busy: () => false, lookup: () => entry, dir: tempDir(), meta: { read: () => ({ threads: { [id]: { runtime } } }), runtime: (_id: string, patch: any) => Object.assign(runtime, patch), setEffort: vi.fn(), thread: (t: any) => t }, update: (_id: string, patch: any) => Object.assign(thread, patch), bus: { emit: vi.fn() } };
    await setConfigOption(host, id, "effort", "xhigh", () => ({} as any));
    expect(thread.modelId).toBe("gemini-4-neon-xhigh");
    expect(runtime.contextUsage).toBeUndefined();
    session.rpc.call.mockImplementationOnce(async () => ({ configOptions: [{ ...modelOption, currentValue: "gemini-4-pro" }, effortOption] }));
    await setConfigOption(host, id, "model", "gemini-4-pro", () => ({} as any));
    expect(runtime.contextUsage).toMatchObject({ status: "awaiting_update", reason: "model_switched" });
  });

  it("A1: clears stale usage when ensureSessionConnected falls back to session/new with unchanged base model, while preserving usage on restored === true", async () => {
    const { ensureSessionConnected } = await import("../src/kernel/agent/sessionLifecycle");
    const makeEnv = (loadSupported: boolean) => {
      const id = loadSupported ? "t-restored" : "t-fallback";
      const thread: any = {
        threadId: id, entryId: "mock", projectId: "p", title: "t", status: "idle", archived: false, queuedCount: 0,
        createdAt: "2026-12-22T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z", lastActivityAt: "2026-12-22T00:00:00.000Z",
        acpSessionId: "saved-sid", modelId: "gemini-4-neon-high", usageUsed: 42_000, usageSize: 1_000_000,
      };
      const runtime: Record<string, unknown> = {};
      const rpc = {
        init: async () => ({ agentCapabilities: { loadSession: loadSupported } }),
        call: async (method: string) => {
          if (method === "session/load") return { sessionId: "saved-sid", models: { currentModelId: "gemini-4-neon-high" } };
          if (method === "session/new") return { sessionId: "fresh-sid", models: { currentModelId: "gemini-4-neon-high" } };
          return {};
        },
        close: async () => {},
      };
      const session: any = { cwd: tempDir(), rpc, closing: false, sid: undefined };
      const entry: any = { id: "mock", label: "Mock", command: process.execPath, defaultModelId: "gemini-4-neon-high", installed: true, models: [], capabilities: { mcp: false, nativeCompact: false, loadSession: loadSupported, cancel: true } };
      const host: any = {
        db: { thread: () => thread }, sessions: new Map([[id, session]]), servers: [],
        meta: { read: () => ({ threads: { [id]: { disabledMcpNames: [] } } }), runtime: (_id: string, patch: any) => Object.assign(runtime, patch), setEffort: vi.fn() },
        getMcpProvider: () => undefined, getEnvProvider: () => undefined, lookup: () => entry, update: (_id: string, patch: any) => Object.assign(thread, patch),
        bus: { emit: vi.fn() },
      } as unknown as EngineHost;
      return { id, thread, runtime, session, entry, host };
    };

    const restoredEnv = makeEnv(true);
    await ensureSessionConnected(restoredEnv.host, new Map(), restoredEnv.id, restoredEnv.thread, restoredEnv.entry, restoredEnv.session, undefined, false, {}, undefined, true);
    expect(restoredEnv.session.restored).toBe(true);
    expect(restoredEnv.thread).toMatchObject({ usageUsed: 42_000, usageSize: 1_000_000 });
    expect(restoredEnv.runtime.contextUsage).toBeUndefined();

    const fallbackEnv = makeEnv(false);
    await ensureSessionConnected(fallbackEnv.host, new Map(), fallbackEnv.id, fallbackEnv.thread, fallbackEnv.entry, fallbackEnv.session, "continue", false, { interruptedTask: "prev task" }, undefined, true);
    expect(fallbackEnv.session.restored).toBe(false);
    expect(fallbackEnv.session.sid).toBe("fresh-sid");
    expect(fallbackEnv.thread.usageUsed).toBeNull();
    expect(fallbackEnv.thread.usageSize).toBeNull();
    expect(fallbackEnv.runtime.contextUsage).toMatchObject({ status: "awaiting_update", reason: "reconnected" });
  });
});

describe("v0.3.13 Package B discussion room kernel seams", () => {
  it.each(["@AI大管家", "@AI 大管家"])("persists a steward-only mention %s even when no seats reply and steward is disabled", async (mention) => {
    const dir = tempDir();
    const bus = new EventBus(() => {});
    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({ title: "空席测试", mode: "mention", stewardEnabled: false, members: [{ memberId: "m1", label: "席位一", entryId: "mock", enabled: false }, { memberId: "m2", label: "席位二", entryId: "mock", enabled: false }] });
    const calls: string[] = [];
    const runner = new RoomRunner({ dir, service, subchannels: createMockRoomSubchannels(async ({ member }) => { calls.push(member.memberId); return { ok: true, text: "## 共识\n- 已完成" }; }, { service }) });
    const prompt = `${mention} 请汇总`;
    const result = await runner.runMentionRound(room.roomId, { prompt, targetMemberIds: ["__steward__"] });
    expect(calls).toEqual(["__steward__"]);
    expect(result.room.messages.some((m) => m.kind === "user" && m.content === prompt && m.targetMemberIds?.includes("__steward__"))).toBe(true);
    expect(result.room.messages.filter((m) => m.kind === "steward_summary")).toHaveLength(1);
  });

  it("appends distinct steward summaries and runs explicit mixed member-plus-steward mentions", async () => {
    const dir = tempDir();
    const service = createRoomService({ dir, bus: new EventBus(() => {}), store: new RoomStore(dir) });
    const room = service.createRoom({ title: "多次管家", mode: "mention", stewardEnabled: false, members: [{ memberId: "m1", label: "甲", entryId: "mock" }, { memberId: "m2", label: "乙", entryId: "mock", enabled: false }] });
    const calls: string[] = [];
    const runner = new RoomRunner({ dir, service, subchannels: createMockRoomSubchannels(async ({ member }) => { calls.push(member.memberId); return { ok: true, text: member.memberId === "__steward__" ? "## 共识\n- 管家" : "成员答复" }; }, { service }) });
    const a = await runner.runMentionRound(room.roomId, { prompt: "@AI大管家 第一次", targetMemberIds: ["__steward__"] });
    const b = await runner.runMentionRound(room.roomId, { prompt: "@AI 大管家 第二次", targetMemberIds: ["__steward__"] });
    const summaries = service.getRoom(room.roomId).messages.filter((m) => m.kind === "steward_summary");
    expect(summaries).toHaveLength(2);
    expect(new Set(summaries.map((m) => m.messageId)).size).toBe(2);
    expect(summaries.every((m) => typeof m.summaryHash === "string" && m.summaryHash.length > 0)).toBe(true);
    const mixed = await runner.runMentionRound(room.roomId, { prompt: "@甲 @AI大管家 综合处理", targetMemberIds: ["m1", "__steward__"] });
    expect(mixed.newMessages.map((m) => m.memberId).filter(Boolean)).toEqual(expect.arrayContaining(["m1", "__steward__"]));
    expect(calls.filter((id) => id === "m1")).toHaveLength(1);
    expect(calls.filter((id) => id === "__steward__")).toHaveLength(3);
    expect(a.room.messages.length).toBeGreaterThan(0);
    expect(b.room.messages.length).toBeGreaterThan(0);
  });

  it("B1: two dispatches sharing a bot thread only settle the matching dispatch and ignore ordinary chat turns", async () => {
    const dir = tempDir();
    const projectDir = tempDir("syn-v0313-proj-");
    const bus = new EventBus(() => {});
    const sharedThreadId = "shared-bot-thread";
    const transcript: any[] = [];
    let settledHandler: ((payload: any) => void) | undefined;
    const sendQueue = [
      { threadId: sharedThreadId, queued: false },
      { threadId: sharedThreadId, queued: true },
    ];
    let sendIdx = 0;
    const ctx: any = {
      dir,
      bus,
      trash: undefined,
      config: { machine: { machineId: "test-machine" } },
      shutdown: new AbortController(),
      switchGuard: {},
      db: {
        project: (pid: string) => ({ projectId: pid, name: "DemoProj", cwd: projectDir, assistantBotId: "bot-sup" }),
        sql: { prepare: () => ({ get: () => undefined, run: () => {} }) },
      },
      bots: {
        roomSubchannels: createMockRoomSubchannels(async () => ({ ok: true, text: "## 共识\n- 推进方案" })),
        memoryStore: undefined,
        assertEnabled: () => {},
        list: () => [{ botId: "bot-sup", name: "主管助手", enabled: true, projectId: "proj-1", isProjectAssistant: true }],
        lookupDispatchReceipt: () => null,
        sendMessage: async () => sendQueue[sendIdx++] ?? { threadId: sharedThreadId, queued: true },
      },
      engine: {
        meta: { project: (p: any) => p },
        busy: () => false,
        items: () => [...transcript],
        onTurnStarted: () => () => {},
      },
      events: {
        on: (event: string, _owner: string, fn: (payload: any) => void) => {
          if (event === "thread.settled") settledHandler = fn;
        },
      },
    };
    roomsDomain.init?.(ctx);
    expect(settledHandler).toBeTypeOf("function");

    const callRooms = (method: string, id?: string, action?: string, data?: any) =>
      handleRooms(ctx, {
        section: "rooms", id, action, method, url: new URL("http://localhost/api/rooms"), data,
        auth: { caller: "desktop", tokenId: "desktop-token" },
      } as any);

    const makeApprovedRoom = async (title: string, item: string) => {
      const created: any = await callRooms("POST", undefined, undefined, {
        title, mode: "mention", targetProjectId: "proj-1",
        members: [
          { memberId: "m1", label: "甲", entryId: "mock" },
          { memberId: "m2", label: "乙", entryId: "mock" },
        ],
      });
      const store = new RoomStore(dir);
      const service = createRoomService({ dir, bus, store });
      const roundId = `round-${title}`;
      const summaryMsg: any = {
        messageId: `sum-${title}`, kind: "steward_summary", roundId, mode: "mention",
        content: `## 共识\n- ${item}`,
        steward: { consensus: [item], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
        status: "ok", createdAt: new Date().toISOString(),
      };
      summaryMsg.summaryHash = computeRoomSummaryHash(summaryMsg);
      await service.appendMessages(created.roomId, [
        { messageId: `u-${title}`, kind: "user", roundId, mode: "mention", content: title, status: "ok", createdAt: new Date().toISOString() },
        summaryMsg,
      ]);
      await executeRoomApproval({
        roomService: service, roomId: created.roomId,
        req: { roundId, summaryMessageId: summaryMsg.messageId, summaryHash: summaryMsg.summaryHash, approveAll: true },
      });
      return { roomId: created.roomId, roundId, summaryMessageId: summaryMsg.messageId };
    };

    const dispatchIdA = "11111111-1111-4111-8111-111111111111";
    const dispatchIdB = "22222222-2222-4222-8222-222222222222";
    const roomA = await makeApprovedRoom("A", "交付任务A");
    const roomB = await makeApprovedRoom("B", "交付任务B");
    const expA: any = await callRooms("POST", roomA.roomId, "export-conclusion", {
      targetProjectId: "proj-1", roundId: roomA.roundId, dispatchId: dispatchIdA,
      summaryMessageId: roomA.summaryMessageId, mode: "dispatch_supervisor",
      sections: { approved: ["交付任务A"], pending: [], suggestions: [] },
    });
    const expB: any = await callRooms("POST", roomB.roomId, "export-conclusion", {
      targetProjectId: "proj-1", roundId: roomB.roundId, dispatchId: dispatchIdB,
      summaryMessageId: roomB.summaryMessageId, mode: "dispatch_supervisor",
      sections: { approved: ["交付任务B"], pending: [], suggestions: [] },
    });
    expect(expA.exportReceipt.dispatchStatus).toBe("accepted");
    expect(expB.exportReceipt.dispatchStatus).toBe("queued");

    // Ordinary user chat turn on the same bot thread mentioning dispatch B's UUID must settle NEITHER A nor B.
    transcript.push(
      { type: "user", itemId: "chat-ordinary-1", threadId: sharedThreadId, createdAt: new Date().toISOString(), text: `顺便聊两句普通问题 ${dispatchIdB} 派发单号：${dispatchIdB}` },
      { type: "assistant", itemId: "chat-ordinary-reply", threadId: sharedThreadId, createdAt: new Date().toISOString(), text: "普通回复完成", status: "completed" },
    );
    settledHandler!({ thread: { threadId: sharedThreadId }, outcome: "ok" });
    await new Promise((r) => setTimeout(r, 20));
    const afterOrdinaryA: any = await callRooms("GET", roomA.roomId);
    const afterOrdinaryB: any = await callRooms("GET", roomB.roomId);
    expect(afterOrdinaryA.exports.find((e: any) => e.dispatchId === dispatchIdA)?.dispatchStatus).toBe("accepted");
    expect(afterOrdinaryB.exports.find((e: any) => e.dispatchId === dispatchIdB)?.dispatchStatus).toBe("queued");

    // Completing dispatch B's turn whose text ALSO mentions dispatch A's UUID settles ONLY B, NEVER A!
    transcript.push(
      {
        type: "user",
        itemId: dispatchIdB,
        requestId: dispatchIdB,
        creationSource: "room",
        createdBy: "room_dispatch",
        threadId: sharedThreadId,
        createdAt: new Date().toISOString(),
        text: `开工单 dispatchId=\`${dispatchIdB}\`（参考前序单号 ${dispatchIdA} 派发单号：${dispatchIdA}）`,
      },
      { type: "assistant", itemId: "reply-disp-B", threadId: sharedThreadId, createdAt: new Date().toISOString(), text: "任务B已落地", status: "completed" },
    );
    settledHandler!({ thread: { threadId: sharedThreadId }, outcome: "ok" });
    await vi.waitFor(async () => {
      const latestB: any = await callRooms("GET", roomB.roomId);
      expect(latestB.exports.find((e: any) => e.dispatchId === dispatchIdB)?.dispatchStatus).toBe("completed");
    });
    const afterBA: any = await callRooms("GET", roomA.roomId);
    const afterBB: any = await callRooms("GET", roomB.roomId);
    expect(afterBA.exports.find((e: any) => e.dispatchId === dispatchIdA)?.dispatchStatus).toBe("accepted");
    expect(afterBB.exports.find((e: any) => e.dispatchId === dispatchIdB)).toMatchObject({
      dispatchStatus: "completed",
      dispatchSummary: "任务B已落地",
    });

    // Completing dispatch A's turn settles ONLY A.
    transcript.push(
      {
        type: "user",
        itemId: dispatchIdA,
        requestId: dispatchIdA,
        creationSource: "room",
        createdBy: "room_dispatch",
        threadId: sharedThreadId,
        createdAt: new Date().toISOString(),
        text: `开工单 dispatchId=\`${dispatchIdA}\``,
      },
      { type: "assistant", itemId: "reply-disp-A", threadId: sharedThreadId, createdAt: new Date().toISOString(), text: "任务A已全部落地", status: "completed" },
    );
    settledHandler!({ thread: { threadId: sharedThreadId }, outcome: "ok" });
    await vi.waitFor(async () => {
      const latestA: any = await callRooms("GET", roomA.roomId);
      expect(latestA.exports.find((e: any) => e.dispatchId === dispatchIdA)?.dispatchStatus).toBe("completed");
    });
    const finalA: any = await callRooms("GET", roomA.roomId);
    expect(finalA.exports.find((e: any) => e.dispatchId === dispatchIdA)).toMatchObject({
      dispatchStatus: "completed",
      dispatchSummary: "任务A已全部落地",
    });
  });

  it("B2: retrying a failed dispatch executes a fresh dispatch attempt instead of short-circuiting to accepted", async () => {
    const dir = tempDir();
    const projectDir = tempDir("syn-v0313-b2-proj-");
    const service = createRoomService({ dir, bus: new EventBus(() => {}), store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "重试派发测试", mode: "mention", targetProjectId: "proj-b2",
      members: [
        { memberId: "m1", label: "甲", entryId: "mock" },
        { memberId: "m2", label: "乙", entryId: "mock" },
      ],
    });
    const roundId = "round-b2";
    const summaryMsg: any = {
      messageId: "sum-b2", kind: "steward_summary", roundId, mode: "mention",
      content: "## 共识\n- 修复失败重试",
      steward: { consensus: ["修复失败重试"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
      status: "ok", createdAt: new Date().toISOString(),
    };
    summaryMsg.summaryHash = computeRoomSummaryHash(summaryMsg);
    await service.appendMessages(room.roomId, [
      { messageId: "u-b2", kind: "user", roundId, mode: "mention", content: "派发测试", status: "ok", createdAt: new Date().toISOString() },
      summaryMsg,
    ]);
    await executeRoomApproval({
      roomService: service, roomId: room.roomId,
      req: { roundId, summaryMessageId: summaryMsg.messageId, summaryHash: summaryMsg.summaryHash, approveAll: true },
    });

    const sentDispatchIds: string[] = [];
    const deps: Parameters<typeof exportRoomConclusion>[2] = {
      service,
      getProject: () => ({ projectId: "proj-b2", name: "ProjB2", cwd: projectDir, assistantBotId: "bot-b2" }),
      listBots: () => [{ botId: "bot-b2", name: "主管B2", enabled: true, projectId: "proj-b2", isProjectAssistant: true }],
      // Old failed attempt still exists in bot idempotency table!
      lookupBotDispatchReceipt: (_botId, dispatchId) =>
        dispatchId === sentDispatchIds[0] ? { found: true, threadId: "bot-thread-b2", queued: false } : null,
      sendBotMessage: async (_botId, _prompt, dispatchId) => {
        sentDispatchIds.push(dispatchId);
        return { threadId: "bot-thread-b2", queued: false, active: true };
      },
      createThreadAndSend: async () => { throw new Error("should use supervisor bot"); },
    };

    const first = await exportRoomConclusion(room.roomId, {
      targetProjectId: "proj-b2", roundId, summaryMessageId: summaryMsg.messageId,
      mode: "dispatch_supervisor",
      sections: { approved: ["修复失败重试"], pending: [], suggestions: [] },
    }, deps);
    expect(sentDispatchIds).toHaveLength(1);
    const firstDispatchId = first.exportReceipt.dispatchId!;
    // Simulate downstream execution failing after acceptance.
    await service.recordConclusionExport(room.roomId, {
      ...first.exportReceipt,
      dispatchStatus: "failed",
      dispatchOutcome: "error",
      dispatchError: "下游执行异常",
    });

    // Retry passing the old dispatchId: must NOT short-circuit to accepted via lookupBotDispatchReceipt.
    const retried = await exportRoomConclusion(room.roomId, {
      targetProjectId: "proj-b2", roundId, dispatchId: firstDispatchId,
      summaryMessageId: summaryMsg.messageId,
      mode: "dispatch_supervisor",
      sections: { approved: ["修复失败重试"], pending: [], suggestions: [] },
    }, deps);
    expect(sentDispatchIds).toHaveLength(2);
    expect(sentDispatchIds[1]).not.toBe(firstDispatchId);
    expect(retried.exportReceipt.dispatchId).toBe(sentDispatchIds[1]);
    expect(retried.exportReceipt.dispatchStatus).toBe("running");
  });

  it("B2 R2: concurrent and stale retries with different UUIDs on the same approval do NOT queue 2 bot turns, and panel sync retry triggers 0 supervisor sends", async () => {
    const dir = tempDir();
    const projectDir = tempDir("syn-v0313-b2-r2-proj-");
    fs.mkdirSync(path.join(projectDir, "docs", "harness"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "docs", "harness", "plan.md"), "# Plan\n\n## 待办\n\n## 想法\n", "utf8");
    const service = createRoomService({ dir, bus: new EventBus(() => {}), store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "B2并发与面板重试", mode: "mention", targetProjectId: "proj-b2-r2",
      members: [
        { memberId: "m1", label: "甲", entryId: "mock" },
        { memberId: "m2", label: "乙", entryId: "mock" },
      ],
    });
    const roundId = "round-b2-r2";
    const summaryMsg: any = {
      messageId: "sum-b2-r2", kind: "steward_summary", roundId, mode: "mention",
      content: "## 共识\n- 避免重复派发",
      steward: { consensus: ["避免重复派发"], divergences: [], pendingDecisions: [], suggestions: [], suggestedFollowUps: [] },
      status: "ok", createdAt: new Date().toISOString(),
    };
    summaryMsg.summaryHash = computeRoomSummaryHash(summaryMsg);
    await service.appendMessages(room.roomId, [
      { messageId: "u-b2-r2", kind: "user", roundId, mode: "mention", content: "派发并发测试", status: "ok", createdAt: new Date().toISOString() },
      summaryMsg,
    ]);
    await executeRoomApproval({
      roomService: service, roomId: room.roomId,
      req: { roundId, summaryMessageId: summaryMsg.messageId, summaryHash: summaryMsg.summaryHash, approveAll: true },
    });

    const sentDispatchIds: string[] = [];
    let failFirstSend = true;
    const deps: Parameters<typeof exportRoomConclusion>[2] = {
      service,
      getProject: () => ({ projectId: "proj-b2-r2", name: "ProjB2R2", cwd: projectDir, assistantBotId: "bot-b2-r2" }),
      listBots: () => [{ botId: "bot-b2-r2", name: "主管B2R2", enabled: true, projectId: "proj-b2-r2", isProjectAssistant: true }],
      lookupBotDispatchReceipt: () => null,
      sendBotMessage: async (_botId, _prompt, dispatchId) => {
        sentDispatchIds.push(dispatchId);
        if (failFirstSend) {
          failFirstSend = false;
          throw new Error("transient send failure");
        }
        await new Promise((r) => setTimeout(r, 15));
        return { threadId: "bot-thread-b2-r2", queued: true, active: false };
      },
      createThreadAndSend: async () => { throw new Error("should use supervisor bot"); },
    };

    // Initial attempt fails -> receipt is `failed` with failed harnessSync simulation
    const initial = await exportRoomConclusion(room.roomId, {
      targetProjectId: "proj-b2-r2", roundId, summaryMessageId: summaryMsg.messageId,
      mode: "dispatch_supervisor",
      dispatchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      sections: { approved: ["避免重复派发"], pending: [], suggestions: [] },
    }, deps);
    expect(initial.exportReceipt.dispatchStatus).toBe("failed");
    expect(sentDispatchIds).toHaveLength(1);
    await service.recordConclusionExport(room.roomId, {
      ...initial.exportReceipt,
      harnessSync: { synced: false, addedTodos: 0, addedIdeas: 0, upgradedToTodos: 0, skippedDuplicates: 0, skippedReason: "transient error" },
    });

    // Panel sync retry (`syncHarnessOnly: true`) on a FAILED dispatch triggers 0 supervisor sends!
    const syncOnlyRes = await exportRoomConclusion(room.roomId, {
      targetProjectId: "proj-b2-r2", roundId, summaryMessageId: summaryMsg.messageId,
      mode: "dispatch_supervisor",
      dispatchId: initial.exportReceipt.dispatchId,
      syncHarnessOnly: true,
      sections: { approved: ["避免重复派发"], pending: [], suggestions: [] },
    }, deps);
    expect(sentDispatchIds).toHaveLength(1);
    expect(syncOnlyRes.exportReceipt.dispatchStatus).toBe("failed");
    expect(syncOnlyRes.exportReceipt.harnessSync?.synced).toBe(true);

    // Two concurrent retries with DIFFERENT UUIDs on the failed approval must collapse to 1 bot send!
    const [r1, r2] = await Promise.all([
      exportRoomConclusion(room.roomId, {
        targetProjectId: "proj-b2-r2", roundId, summaryMessageId: summaryMsg.messageId,
        mode: "dispatch_supervisor",
        dispatchId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sections: { approved: ["避免重复派发"], pending: [], suggestions: [] },
      }, deps),
      exportRoomConclusion(room.roomId, {
        targetProjectId: "proj-b2-r2", roundId, summaryMessageId: summaryMsg.messageId,
        mode: "dispatch_supervisor",
        dispatchId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        sections: { approved: ["避免重复派发"], pending: [], suggestions: [] },
      }, deps),
    ]);
    expect(sentDispatchIds).toHaveLength(2);
    expect(r1.exportReceipt.dispatchStatus).toBe("queued");
    expect(r2.exportReceipt.dispatchId).toBe(r1.exportReceipt.dispatchId);

    // Subsequent stale retry with YET ANOTHER UUID while active (`queued`) must return existing receipt & trigger 0 new sends!
    const staleRetry = await exportRoomConclusion(room.roomId, {
      targetProjectId: "proj-b2-r2", roundId, summaryMessageId: summaryMsg.messageId,
      mode: "dispatch_supervisor",
      dispatchId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      sections: { approved: ["避免重复派发"], pending: [], suggestions: [] },
    }, deps);
    expect(sentDispatchIds).toHaveLength(2);
    expect(staleRetry.exportReceipt.dispatchId).toBe(r1.exportReceipt.dispatchId);
    expect(staleRetry.exportReceipt.dispatchStatus).toBe("queued");
  });

  it("Arch-SSOT: shared parseStewardMention handles @AI大管家/@AI 大管家/@steward and resolves real member-label collision without silently adding steward", async () => {
    expect(stewardParseStewardMention).toBe(sharedParseStewardMention);
    expect(sharedParseStewardMention("@AI  大管家 请汇总", [{ memberId: "m1", label: "甲" }])).toMatchObject({
      mentionsSteward: true,
      promptWithoutSteward: "请汇总",
    });
    expect(sharedParseStewardMention("@steward summarize", [{ memberId: "m1", label: "甲" }])).toMatchObject({
      mentionsSteward: true,
      promptWithoutSteward: "summarize",
    });

    // Collision: a real room member is literally named "AI大管家"
    const dir = tempDir();
    const service = createRoomService({ dir, bus: new EventBus(() => {}), store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "重名成员碰撞测试", mode: "mention", stewardEnabled: false,
      members: [
        { memberId: "m-real", label: "AI大管家", entryId: "mock" },
        { memberId: "m-other", label: "乙", entryId: "mock" },
      ],
    });
    expect(sharedParseStewardMention("@AI大管家 请分析", room.members)).toMatchObject({
      mentionsSteward: false,
      promptWithoutSteward: "@AI大管家 请分析",
    });
    const calls: string[] = [];
    const runner = new RoomRunner({
      dir, service,
      subchannels: createMockRoomSubchannels(async ({ member }) => {
        calls.push(member.memberId);
        return { ok: true, text: "成员回复" };
      }, { service }),
    });
    await runner.runMentionRound(room.roomId, { prompt: "@AI大管家 请分析" });
    expect(calls).toEqual(["m-real"]);
  });

  it("B5: solo @AI大管家 with a quoted earlier answer injects the quoted fact while excluding unrevealed blind answers", async () => {
    const dir = tempDir();
    const service = createRoomService({ dir, bus: new EventBus(() => {}), store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "引用隔离测试", mode: "mention", stewardEnabled: true,
      members: [{ memberId: "m1", label: "甲", entryId: "mock" }, { memberId: "m2", label: "乙", entryId: "mock" }],
    });
    const revealedAnswer: any = {
      messageId: "msg-revealed-1", kind: "blind_answer", roundId: "round-revealed", mode: "blind",
      memberId: "m1", memberLabel: "甲", content: "QUOTED_FACT_ALPHA_42", status: "ok", createdAt: new Date().toISOString(),
    };
    await service.appendMessages(room.roomId, [
      { messageId: "u-r1", kind: "user", roundId: "round-revealed", mode: "blind", content: "第一轮问题", status: "ok", createdAt: new Date().toISOString() },
      revealedAnswer,
    ]);
    // Stage an unrevealed blind round with a secret answer that must NEVER leak to steward.
    await service.appendMessages(room.roomId, [
      { messageId: "u-r2", kind: "user", roundId: "round-unrevealed", mode: "blind", content: "第二轮盲评", status: "ok", createdAt: new Date().toISOString() },
    ], { unrevealedRoundId: "round-unrevealed" });
    await service.stageBlindAnswer(room.roomId, "round-unrevealed", {
      messageId: "msg-secret-unrevealed", kind: "blind_answer", roundId: "round-unrevealed", mode: "blind",
      memberId: "m2", memberLabel: "乙", content: "SECRET_UNREVEALED_BETA_99", status: "ok", createdAt: new Date().toISOString(),
    });

    const stewardPrompts: string[] = [];
    const runner = new RoomRunner({
      dir,
      service,
      subchannels: createMockRoomSubchannels(async ({ member, prompt }) => {
        if (member.memberId === "__steward__") stewardPrompts.push(prompt);
        return { ok: true, text: "## 共识\n- 已按引用总结" };
      }, { service }),
    });
    await runner.runMentionRound(room.roomId, {
      prompt: "@AI大管家 请基于这条引用给我汇总",
      targetMemberIds: ["__steward__"],
      quotedMessageIds: [revealedAnswer.messageId],
    });
    expect(stewardPrompts).toHaveLength(1);
    expect(stewardPrompts[0]).toContain("QUOTED_FACT_ALPHA_42");
    expect(stewardPrompts[0]).toContain("用户显式引用的过往讨论内容");
    expect(stewardPrompts[0]).not.toContain("SECRET_UNREVEALED_BETA_99");
  });
});

describe("v0.3.13 Package C frozen gavel confirmation kernel seam", () => {
  function makeGavelContext(dir: string, gavel: GavelGate, executeFrozenGavel: (frozen: any) => Promise<unknown>, events: any[]) {
    return { dir, gavel, executeFrozenGavel, bus: { emit: (event: any) => events.push(event) } } as any;
  }
  function confirmRequest(id: string, caller: string) {
    return { section: "gavel", id, action: "confirm", method: "POST", data: { sync: true }, auth: { caller, tokenId: caller + "-token" }, current: () => ({}) } as any;
  }
  function frozen(
    args: { path?: string; data?: Record<string, unknown> } = { path: "/api/test", data: { value: 1 } },
    method = "POST",
    urlPath = args.path ?? "/api/test",
    capabilityId = "test_capability",
  ) {
    const argsDigest = digestArgs(args);
    return {
      kind: "http" as const, capabilityId, args, argsDigest,
      originalCaller: "desktop", originalTokenId: "desktop-token",
      method, urlPath, body: structuredClone(args.data ?? {}),
    };
  }

  it("keeps frozen payload private in public tickets and executes once under the frozen caller with a receipt", async () => {
    const dir = tempDir();
    const gate = new GavelGate(dir);
    const invocation = frozen();
    const ticket = gate.requestTicket({ capabilityId: invocation.capabilityId, category: "destructive_delete", caller: invocation.originalTokenId, summary: "删除测试对象", args: invocation.args, frozenInvocation: invocation });
    const publicText = JSON.stringify([gate.listTickets(), gate.getTicket(ticket.id)]);
    expect(publicText).not.toContain("frozenInvocation");
    expect(publicText).toContain("hasFrozenCommand");
    const executed: any[] = [];
    const events: any[] = [];
    const result = await handleGovernance(makeGavelContext(dir, gate, async (f) => { executed.push(f); return { summary: "已执行", receipt: { auditId: "audit-1" } }; }, events), confirmRequest(ticket.id, "desktop"));
    expect(executed).toHaveLength(1);
    expect(executed[0].originalTokenId).toBe("desktop-token");
    expect(result.execution).toMatchObject({ status: "succeeded", summary: "已执行", auditId: "audit-1" });
    expect(result.execution.durationMs).toEqual(expect.any(Number));
    expect(events.some((e) => e.type === "gavel-resolved" && e.ticket.execution.status === "succeeded")).toBe(true);
    await expect(handleGovernance(makeGavelContext(dir, gate, async () => { executed.push("duplicate"); return {}; }, events), confirmRequest(ticket.id, "desktop"))).rejects.toMatchObject({ code: "GAVEL_INVALID" });
    expect(executed).toHaveLength(1);
  });

  it("rejects non-desktop confirmation, tampered frozen args/method/path, expired tickets, and confirms legacy rows safely", async () => {
    const dir = tempDir();
    const gate = new GavelGate(dir);
    const executions: unknown[] = [];
    const events: any[] = [];
    const run = (f: any) => handleGovernance(makeGavelContext(dir, gate, async (cmd) => { executions.push(cmd); return { summary: "ok" }; }, events), confirmRequest(f.id, "desktop"));
    const denied = gate.requestTicket({ capabilityId: "test_capability", category: "destructive_delete", caller: "mcp-token", summary: "MCP confirm deny", args: { path: "/api/test", data: { value: 1 } }, frozenInvocation: { ...frozen(), originalCaller: "mcp", originalTokenId: "mcp-token" } });
    await expect(handleGovernance(makeGavelContext(dir, gate, async () => { executions.push("denied"); return {}; }, events), confirmRequest(denied.id, "mcp"))).rejects.toMatchObject({ code: "GAVEL_DESKTOP_ONLY" });
    expect(executions).toHaveLength(0);

    const tamperIds: string[] = [];
    for (const [idx, mutate] of ([
      (row: any) => { row.frozenInvocation.args.data.value = 999; },
      (row: any) => { row.frozenInvocation.method = "DELETE"; },
      (row: any) => { row.frozenInvocation.urlPath = "/api/other"; },
    ] as const).entries()) {
      const uniqueArgs = { path: "/api/test", data: { value: idx + 10 } };
      const next = gate.requestTicket({
        capabilityId: "test_capability", category: "destructive_delete", caller: "desktop-token",
        summary: `tamper-${idx}`, args: uniqueArgs, frozenInvocation: frozen(uniqueArgs),
      });
      tamperIds.push(next.id);
      const file = path.join(dir, "modules", "governance", "gavel.json");
      const rows = JSON.parse(fs.readFileSync(file, "utf8"));
      mutate(rows.find((row: any) => row.id === next.id));
      fs.writeFileSync(file, JSON.stringify(rows));
      await expect(run(next)).rejects.toMatchObject({ code: "GAVEL_PAYLOAD_TAMPERED" });
    }
    expect(new Set(tamperIds).size).toBe(3);
    expect(executions).toHaveLength(0);

    const expiredArgs = { path: "/api/test", data: { value: 99 } };
    const expired = gate.requestTicket({ capabilityId: "test_capability", category: "destructive_delete", caller: "desktop-token", summary: "expired", args: expiredArgs, frozenInvocation: frozen(expiredArgs) });
    const file = path.join(dir, "modules", "governance", "gavel.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows.find((row: any) => row.id === expired.id).expiresAt = Date.now() - 1;
    fs.writeFileSync(file, JSON.stringify(rows));
    await expect(run(expired)).rejects.toMatchObject({ code: "GAVEL_INVALID" });

    const legacy = gate.requestTicket({ capabilityId: "test_capability", category: "archive_item", caller: "desktop-token", summary: "legacy", args: { id: 1 } });
    const legacyFileRows = JSON.parse(fs.readFileSync(file, "utf8"));
    await expect(run(legacy)).resolves.toMatchObject({ status: "confirmed", execution: { status: "skipped_legacy" } });
    expect(legacyFileRows.some((row: any) => row.id === legacy.id)).toBe(true);
    expect(executions).toHaveLength(0);
  });

  it("C1/C2: real fixture() kernel auto-executes a 428 capability once on POST /api/gavel/:id/confirm and hides private payloads on GET", async () => {
    const f = await fixture();
    let gavelError: unknown;
    try {
      await f.client.createWorkflow({ title: "v0313-real-gavel-wf", body: "1. 执行检查" });
    } catch (err) {
      gavelError = err;
    }
    expect(gavelError).toBeInstanceOf(RemoteHttpError);
    const err = gavelError as RemoteHttpError;
    expect(err.status).toBe(428);
    expect(err.code).toBe("GAVEL_REQUIRED");
    expect(err.ticket?.hasFrozenCommand).toBe(true);
    const ticketId = err.ticket!.id;

    // Confirm with default autoExecute (true): real router executes frozen create_workflow once.
    const confirmed = await f.client.confirmGavelTicket(ticketId, { sync: true });
    expect(confirmed.status).toBe("consumed");
    expect(confirmed.execution?.status).toBe("succeeded");
    expect(confirmed.executionData).toBeTruthy();

    const workflows = await f.client.getWorkflows();
    expect(workflows.items.filter((w) => w.title === "v0313-real-gavel-wf")).toHaveLength(1);

    const audits = await f.client.listAudit();
    expect(audits.some((a) => a.gavelTicketId === ticketId)).toBe(true);

    // Public GET /api/gavel/:id must NOT leak frozenInvocation or executionData.
    const fetched = await f.client.getGavelTicket(ticketId);
    expect(fetched.status).toBe("consumed");
    expect(fetched.execution?.status).toBe("succeeded");
    expect("frozenInvocation" in fetched).toBe(false);
    expect("executionData" in fetched).toBe(false);

    // Second confirm is rejected and does NOT re-execute.
    await expect(f.client.confirmGavelTicket(ticketId)).rejects.toMatchObject({ code: "GAVEL_INVALID" });
    expect((await f.client.getWorkflows()).items.filter((w) => w.title === "v0313-real-gavel-wf")).toHaveLength(1);
  });

  it("C3: maps { ok: false } capability return payloads (top-level and nested) to execution.status === 'failed'", async () => {
    const dir = tempDir();
    const gate = new GavelGate(dir);
    const events: any[] = [];

    const args1 = { path: "/api/ops/service-action", data: { action: "restart", target: "nginx" } };
    const t1 = gate.requestTicket({
      capabilityId: "ops_service_action", category: "architecture_or_service_switch", caller: "desktop-token",
      summary: "重启 nginx", args: args1, frozenInvocation: frozen(args1, "POST", "/api/ops/service-action", "ops_service_action"),
    });
    const res1 = await handleGovernance(
      makeGavelContext(dir, gate, async () => ({ ok: false, error: "systemd unit failed", errorCode: "UNIT_FAIL" }), events),
      confirmRequest(t1.id, "desktop"),
    );
    expect(res1.status).toBe("consumed");
    expect(res1.execution).toMatchObject({ status: "failed", error: "systemd unit failed", errorCode: "UNIT_FAIL" });
    expect(res1.executionData).toBeUndefined();

    const args2 = { path: "/api/ops/service-action", data: { action: "stop", target: "redis" } };
    const t2 = gate.requestTicket({
      capabilityId: "ops_service_action", category: "architecture_or_service_switch", caller: "desktop-token",
      summary: "停止 redis", args: args2, frozenInvocation: frozen(args2, "POST", "/api/ops/service-action", "ops_service_action"),
    });
    const res2 = await handleGovernance(
      makeGavelContext(dir, gate, async () => ({ result: { ok: false, error: "nested command failed" } }), events),
      confirmRequest(t2.id, "desktop"),
    );
    expect(res2.status).toBe("consumed");
    expect(res2.execution).toMatchObject({ status: "failed", error: "nested command failed" });
    expect(res2.executionData).toBeUndefined();
  });

  it("C4: gateway_mcp_service_delete issues a frozen gavel ticket (hasFrozenCommand: true, not skipped_legacy)", async () => {
    const dir = tempDir();
    const gate = new GavelGate(dir);
    const handler = createMcpRouteHandler({
      stateDir: dir,
      host: "127.0.0.1",
      hub: {} as any,
      getMcpPort: () => 0,
      gavelGate: gate,
    });
    let statusCode = 0;
    let bodyText = "";
    const req = {
      method: "DELETE",
      headers: {},
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage;
    const res = {
      writeHead(code: number) { statusCode = code; return this; },
      end(chunk?: string) { bodyText = chunk ?? ""; return this; },
      setHeader() {},
    } as unknown as http.ServerResponse;

    const handled = await handler.handle(req, res, "/api/mcp/services/test-svc", new URL("http://127.0.0.1/api/mcp/services/test-svc"));
    expect(handled).toBe(true);
    expect(statusCode).toBe(428);
    const payload = JSON.parse(bodyText);
    expect(payload.code).toBe("GAVEL_REQUIRED");
    expect(payload.ticket).toMatchObject({
      capabilityId: "gateway_mcp_service_delete",
      category: "destructive_delete",
      hasFrozenCommand: true,
    });
    expect("frozenInvocation" in payload.ticket).toBe(false);

    const claim = gate.claimPendingForExecution(payload.ticket.id, "desktop-token");
    expect(claim.mode).toBe("execute");
    if (claim.mode === "execute") {
      expect(claim.frozen).toMatchObject({
        kind: "http",
        capabilityId: "gateway_mcp_service_delete",
        method: "DELETE",
        urlPath: "/api/mcp/test-svc",
        args: { serviceId: "test-svc" },
        argsDigest: digestArgs({ serviceId: "test-svc" }),
      });
    }
  });
});

describe("v0.3.13 Package E morning activity and ops sanitize guards", () => {
  it("E1: ignores pure config/metadata/lockfile edits (including tsconfig.json, .vscode/settings.json, pnpm-lock.yaml) and detects code/media delivery files", async () => {
    const dir = tempDir();
    const ignoredPaths = [
      "AGENTS.md", "CLAUDE.md", "docs/TECH_SPEC.md", "docs/harness/plan.md",
      ".agents/hooks.json", "foo.example.md",
      "tsconfig.json", ".vscode/settings.json", "pnpm-lock.yaml",
    ];
    const deliveryPaths = ["src/app.ts", "render.mp4"];
    for (const rel of [...ignoredPaths, ...deliveryPaths]) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "x");
    }
    const win = { startMs: 0, endMs: Date.now() + 60_000, startIso: "1970-01-01T00:00:00.000Z", endIso: new Date(Date.now() + 60_000).toISOString() } as any;
    const result = await scanLocalMorningDeliveryFiles(dir, win, () => true);
    expect(result.paths).toEqual(expect.arrayContaining(deliveryPaths));
    for (const ignored of ignoredPaths) {
      expect(isMorningDeliveryFilePath(ignored)).toBe(false);
      expect(result.paths).not.toContain(ignored);
    }
    expect(isMorningDeliveryFilePath("src/app.ts")).toBe(true);
    expect(isMorningDeliveryFilePath("render.mp4")).toBe(true);
  });

  it("exports redaction, target and publishability guards with safe behavior", () => {
    expect(redactSecrets("token=secret-value")).not.toContain("secret-value");
    expect(maskKnownSecrets("Authorization: Bearer abcdefghijklmnop", ["abcdefghijklmnop"])).not.toContain("abcdefghijklmnop");
    expect(() => assertSafeTarget("safe-file.txt")).not.toThrow();
    expect(() => assertSafeTarget(".env")).toThrow();
    expect(() => assertPublishable("A clean operational summary with no credentials.")).not.toThrow();
    expect(() => assertPublishable("ghp_1234567890abcdefghijklmnopqrstuvwx12")).toThrow();
  });
});
