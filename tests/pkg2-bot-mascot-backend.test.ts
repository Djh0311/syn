import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AcpEntryDescriptor, BotRecord, PermissionMode } from "../src/shared/protocol";
import { BotManager } from "../src/kernel/botManager";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import {
  PROJECT_ASSISTANT_ENTRY_ID,
  PROJECT_ASSISTANT_MODEL_ID,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantRecipe,
} from "../src/kernel/memory/projectAssistantFleet";
import { exportRoomConclusion } from "../src/kernel/rooms/roomConclusionExporter";
import { computeRoomSummaryHash, executeRoomApproval } from "../src/kernel/rooms/roomSteward";
import { createRoomService } from "../src/kernel/rooms/roomService";
import { RoomStore } from "../src/kernel/rooms/roomStore";
import { handle as handleRoomsDomain } from "../src/kernel/modules/rooms";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const agyEntry: AcpEntryDescriptor = {
  id: PROJECT_ASSISTANT_ENTRY_ID,
  label: "AGY",
  command: "agy",
  installed: true,
  automationAllowed: true,
  models: [{ modelId: PROJECT_ASSISTANT_MODEL_ID, name: "Gemini 4 Neon" }],
  capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false },
};

function makeHarness(opts?: {
  onStartTurn?: (threadId: string, permissionAtStart?: PermissionMode) => void;
}) {
  const dir = makeTempDir("pkg2-bot-backend-");
  const db = new IndexDb(dir);
  const events: Array<{ type: string; bot?: BotRecord }> = [];
  const bus = new EventBus((frame) => {
    if (frame.event.type === "bot-updated") events.push({ type: frame.event.type, bot: frame.event.bot });
  });
  const store = new TranscriptStore(dir);
  const permissionsByThread = new Map<string, PermissionMode>();
  const permissionCalls: Array<{ threadId: string; mode: PermissionMode }> = [];
  const startedTurns: Array<{ threadId: string; text: string; permissionAtStart?: PermissionMode }> = [];

  const bots = new BotManager(db, bus, store, dir, {
    machineId: "m-test",
    getEntry: (id) => (id === agyEntry.id ? agyEntry : undefined),
    pickDefaultEntry: () => ({ entryId: agyEntry.id, modelId: PROJECT_ASSISTANT_MODEL_ID }),
    isThreadBusy: () => false,
    setThreadPermission: (threadId, mode) => {
      permissionsByThread.set(threadId, mode);
      permissionCalls.push({ threadId, mode });
    },
    startThreadTurn: async ({ thread, text }) => {
      const perm = permissionsByThread.get(thread.threadId);
      startedTurns.push({ threadId: thread.threadId, text, permissionAtStart: perm });
      opts?.onStartTurn?.(thread.threadId, perm);
      return { runId: randomUUID() };
    },
    enqueueThreadTurn: async ({ threadId, text }) => {
      startedTurns.push({ threadId, text, permissionAtStart: permissionsByThread.get(threadId) });
      return { runId: randomUUID() };
    },
    archiveThread: async (threadId) => {
      const archived = db.update(threadId, { archived: true });
      bus.emit({ type: "thread-updated", thread: archived });
    },
    runNativeCompact: async () => ({ ok: false }),
  });

  bots.initDefaults(false);
  onTestFinished(() => {
    db.sql.close();
  });

  return { dir, db, bus, store, bots, events, permissionsByThread, permissionCalls, startedTurns };
}

describe("Package 2 backend: BotManager isProjectAssistant hydration, atomic permission, and conclusion export (#10)", () => {
  it("BotManager.hydrate populates isProjectAssistant across create/get/list/saveRecipe and never misclassifies ordinary project bots", () => {
    const { dir, db, bots, events } = makeHarness();
    const projDir = path.join(dir, "proj-a");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = db.createProject("m-test", "核心项目", projDir, false);
    const sysProj = bots.ensureBotSystemProject(false);

    // Ordinary persistent bot bound to the same project (even using same entry/model and misleading name)
    const normalBot = bots.create({
      name: "核心项目 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: "我是普通业务常驻助手，没有专用项目助手标记。",
    });
    expect(normalBot.isProjectAssistant).toBe(false);
    expect(bots.get(normalBot.botId).isProjectAssistant).toBe(false);

    // Dedicated project assistant with marker
    const dedicated = bots.create({
      name: "核心项目 · 专用项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(proj),
    });
    expect(dedicated.isProjectAssistant).toBe(true);
    expect(bots.get(dedicated.botId).isProjectAssistant).toBe(true);

    // System-project bot with marker still MUST NOT be treated as a business project assistant
    const sysMarked = bots.create({
      name: "桌宠助理",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: sysProj.projectId,
      enabled: true,
      recipeContent: `桌宠\n${PROJECT_ASSISTANT_RECIPE_MARKER}`,
    });
    expect(sysMarked.isProjectAssistant).toBe(false);

    const listed = bots.list();
    expect(listed.find((b) => b.botId === normalBot.botId)?.isProjectAssistant).toBe(false);
    expect(listed.find((b) => b.botId === dedicated.botId)?.isProjectAssistant).toBe(true);
    expect(listed.find((b) => b.botId === sysMarked.botId)?.isProjectAssistant).toBe(false);

    // Editing recipe to strip marker flips isProjectAssistant to false and emits bot-updated
    events.length = 0;
    const stripped = bots.saveRecipe(dedicated.botId, "已降级为普通助手");
    expect(stripped.bot.isProjectAssistant).toBe(false);
    expect(bots.get(dedicated.botId).isProjectAssistant).toBe(false);
    expect(events.some((e) => e.bot?.botId === dedicated.botId && e.bot?.isProjectAssistant === false)).toBe(true);
  });

  it("Redline 3: BotManager.sendMessage applies first-turn permissionMode='ask' atomically BEFORE startThreadTurn executes", async () => {
    const { bots, permissionsByThread, startedTurns } = makeHarness();
    const mascotBot = bots.create({
      name: "桌宠助理",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      enabled: true,
    });
    expect(mascotBot.supportsMessagePermission).toBe(true);

    const res = await bots.sendMessage(mascotBot.botId, {
      requestId: randomUUID(),
      text: "帮我检查并修改配置",
      permissionMode: "ask",
    });

    expect(startedTurns).toHaveLength(1);
    expect(startedTurns[0]!.threadId).toBe(res.thread.threadId);
    // Permission was ALREADY set to "ask" before startThreadTurn ran (not patched afterwards)
    expect(startedTurns[0]!.permissionAtStart).toBe("ask");
    expect(permissionsByThread.get(res.thread.threadId)).toBe("ask");
  });

  it("Redline 4 & 5: resetSession clears activeThreadId cleanly and room subchannel turns never hijack primary activeThreadId", async () => {
    const { dir, db, bots } = makeHarness();
    const projDir = path.join(dir, "proj-room");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = db.createProject("m-test", "讨论项目", projDir, false);

    const mascotBot = bots.create({
      name: "桌宠助理",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      enabled: true,
    });

    const first = await bots.sendMessage(mascotBot.botId, {
      requestId: randomUUID(),
      text: "一对一主对话",
    });
    const primaryThreadId = first.thread.threadId;
    expect(bots.get(mascotBot.botId).activeThreadId).toBe(primaryThreadId);

    // Ensure a room subchannel for the same bot
    const roomRes = await bots.roomSubchannels.ensureSubchannel({
      roomId: "room-1",
      roomTitle: "架构评审",
      targetProjectId: proj.projectId,
      member: {
        memberId: "m-1",
        label: "桌宠席位",
        entryId: PROJECT_ASSISTANT_ENTRY_ID,
        modelId: PROJECT_ASSISTANT_MODEL_ID,
        botId: mascotBot.botId,
      },
    });
    expect(roomRes.thread.originKind).toBe("room");
    expect(roomRes.thread.threadId).not.toBe(primaryThreadId);
    // Primary activeThreadId MUST remain untouched
    expect(bots.get(mascotBot.botId).activeThreadId).toBe(primaryThreadId);

    // Settle the primary turn, then /new resets primary session cleanly (archives primaryThread, clears activeThreadId)
    await bots.onThreadSettled(first.thread, "ok");
    const afterReset = await bots.resetSession(mascotBot.botId, { clearPrevious: true });
    expect(afterReset.activeThreadId).toBeNull();
    expect(afterReset.previousThreadId).toBeNull();
    expect(db.thread(primaryThreadId).archived).toBe(true);
    // Room subchannel thread was NOT archived by primary reset
    expect(db.thread(roomRes.thread.threadId).archived).toBe(false);
  });

  it("#10: exportRoomConclusion ignores ordinary persistent bots, prefers project assistantBotId, and modules/rooms NEVER escalates permission to bypass", async () => {
    const { dir, db, bus, bots, permissionsByThread, permissionCalls } = makeHarness();
    const projDir = path.join(dir, "proj-export");
    fs.mkdirSync(path.join(projDir, "docs", "harness"), { recursive: true });
    const proj = db.createProject("m-test", "交易核心", projDir, false);

    // Case 1: Project only has an ordinary persistent bot (permission = "ask", isProjectAssistant = false)
    const ordinaryBot = bots.create({
      name: "普通研发助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: "普通项目开发助手，非专用项目助手。",
    });
    const ordinaryFirst = await bots.sendMessage(ordinaryBot.botId, {
      requestId: randomUUID(),
      text: "先询问权限",
      permissionMode: "ask",
    });
    expect(permissionsByThread.get(ordinaryFirst.thread.threadId)).toBe("ask");

    const service = createRoomService({ dir, bus, store: new RoomStore(dir) });
    const room = service.createRoom({
      title: "方案评审组",
      mode: "blind",
      targetProjectId: proj.projectId,
      members: [
        { memberId: "m1", label: "甲", entryId: PROJECT_ASSISTANT_ENTRY_ID },
        { memberId: "m2", label: "乙", entryId: PROJECT_ASSISTANT_ENTRY_ID },
      ],
    });

    const appendAndApproveRound = async (roundId: string, consensusItem: string) => {
      const now = new Date().toISOString();
      const summaryMessageId = `sum-${roundId}`;
      await service.appendMessages(room.roomId, [
        {
          messageId: `user-${roundId}`,
          roundId,
          kind: "user",
          mode: "blind",
          memberLabel: "老板",
          content: "评审方案 A",
          createdAt: now,
          status: "ok",
        },
        {
          messageId: `ans-${roundId}`,
          roundId,
          kind: "blind_answer",
          mode: "blind",
          memberId: "m1",
          memberLabel: "甲",
          entryId: PROJECT_ASSISTANT_ENTRY_ID,
          content: consensusItem,
          createdAt: now,
          status: "ok",
        },
        {
          messageId: summaryMessageId,
          roundId,
          kind: "steward_summary",
          mode: "blind",
          memberLabel: "圆桌管家",
          content: `## 共识\n- ${consensusItem}`,
          createdAt: now,
          status: "ok",
          steward: {
            consensus: [consensusItem],
            divergences: [],
            pendingDecisions: [],
            suggestions: [],
            suggestedFollowUps: [],
          },
        },
      ]);
      const summaryMsg = service
        .getRoom(room.roomId)
        .messages.findLast((m) => m.roundId === roundId && m.kind === "steward_summary")!;
      await executeRoomApproval({
        roomService: service,
        roomId: room.roomId,
        req: {
          roundId,
          summaryMessageId: summaryMsg.messageId,
          summaryHash: computeRoomSummaryHash(summaryMsg),
          approveAll: true,
        },
      });
    };

    await appendAndApproveRound("round-case-1", "方案 A 落地");

    const sentBotIds: string[] = [];
    const createdThreads: string[] = [];
    const resNoSupervisor = await exportRoomConclusion(
      room.roomId,
      {
        targetProjectId: proj.projectId,
        roundId: "round-case-1",
        mode: "dispatch_supervisor",
        sections: { approved: ["方案 A 落地"], pending: [], suggestions: [] },
      },
      {
        service,
        getProject: () => ({ projectId: proj.projectId, name: proj.name, cwd: proj.cwd, assistantBotId: null }),
        listBots: () => bots.list().map((b) => ({ ...b, enabled: b.enabled !== false })),
        sendBotMessage: async (botId) => {
          sentBotIds.push(botId);
          return { threadId: "unexpected" };
        },
        createThreadAndSend: async () => {
          createdThreads.push("t-fresh-exec");
          return { threadId: "t-fresh-exec" };
        },
      },
    );

    // Ordinary bot MUST NOT be hijacked; falls back to new task thread; permission stays "ask"
    expect(sentBotIds).toEqual([]);
    expect(createdThreads).toEqual(["t-fresh-exec"]);
    expect(resNoSupervisor.exportReceipt.dispatchedBotId).toBeNull();
    expect(resNoSupervisor.exportReceipt.dispatchedThreadId).toBe("t-fresh-exec");
    expect(permissionsByThread.get(ordinaryFirst.thread.threadId)).toBe("ask");

    // Case 2: Project adds a dedicated project assistant (also configured with "ask" permission)
    const projectAssistant = bots.create({
      name: "交易核心 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: buildProjectAssistantRecipe(proj),
    });
    expect(projectAssistant.isProjectAssistant).toBe(true);
    const paFirst = await bots.sendMessage(projectAssistant.botId, {
      requestId: randomUUID(),
      text: "初始化项目助手",
      permissionMode: "ask",
    });
    expect(permissionsByThread.get(paFirst.thread.threadId)).toBe("ask");
    permissionCalls.length = 0;

    // Call real rooms domain handler POST /api/rooms/:id/export-conclusion
    const shutdown = new AbortController();
    const fakeCtx = {
      dir,
      db,
      bus,
      bots,
      trash: undefined,
      config: { machine: { machineId: "m-test" } },
      shutdown,
      descriptors: () => [agyEntry],
      entry: () => agyEntry,
      engine: {
        meta: {
          project: (p: typeof proj) => ({ ...p, assistantBotId: projectAssistant.botId }),
        },
        sendMessage: async () => ({ runId: randomUUID() }),
      },
      switchGuard: {},
    };

    await appendAndApproveRound("round-case-2", "方案 A 落地");

    const exportRes = (await handleRoomsDomain(fakeCtx as never, {
      section: "rooms",
      id: room.roomId,
      action: "export-conclusion",
      sub: "",
      rest: [],
      url: new URL(`http://127.0.0.1/api/rooms/${room.roomId}/export-conclusion`),
      method: "POST",
      data: {
        targetProjectId: proj.projectId,
        roundId: "round-case-2",
        mode: "dispatch_supervisor",
        sections: { approved: ["方案 A 落地"], pending: [], suggestions: [] },
      },
      // 旧预期：auth: { caller: "user" }、无桌面 UI 头也放行 export-conclusion(dispatch_supervisor)
      // 新预期：按 B-P0-3 拍板，export-conclusion(dispatch_supervisor) 必须携带人类桌面授权上下文（caller: "desktop" / x-syn-desktop-ui: 1）
      // 依据：Wave 1 B-P0-3
      headers: { "x-syn-desktop-ui": "1" },
      auth: { caller: "desktop" },
      setUndo: () => {},
    } as never)) as { ok: boolean; exportReceipt: { dispatchedBotId: string | null; dispatchedThreadId: string | null } };

    expect(exportRes.ok).toBe(true);
    // Dispatched ONLY to the authoritative project assistant (NOT ordinaryBot)
    expect(exportRes.exportReceipt.dispatchedBotId).toBe(projectAssistant.botId);
    expect(exportRes.exportReceipt.dispatchedThreadId).toBe(paFirst.thread.threadId);
    // CRITICAL: ZERO permission escalation to "bypass" on EITHER bot!
    expect(permissionCalls).toEqual([]);
    expect(permissionsByThread.get(paFirst.thread.threadId)).toBe("ask");
    expect(permissionsByThread.get(ordinaryFirst.thread.threadId)).toBe("ask");
  });
});
