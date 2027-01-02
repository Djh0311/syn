import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotManager } from "../src/kernel/botManager";
import type { AcpEntryDescriptor } from "../src/shared/protocol";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEntry(id: string): AcpEntryDescriptor {
  return {
    id,
    name: id,
    installed: true,
    automationAllowed: true,
    capabilities: { nativeCompact: true, streaming: true, approval: true, cancel: true, resume: true },
    models: [{ modelId: "m-1", name: "m-1", contextWindow: 100_000 }],
    defaultModelId: "m-1",
  } as unknown as AcpEntryDescriptor;
}

describe("v0.3.28 W2-1: automatic parent wakeup on subagent settlement", () => {
  function setupManager(opts?: {
    isWaitingForOwner?: (tid: string) => boolean;
    discardNext?: () => boolean;
  }) {
    const dir = makeTempDir("syn-w21-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "核心仓", dir, false);
    const botWakeCalls: Array<{ threadId: string; text: string; creationSource?: string; createdBy?: string; requestId?: string }> = [];
    const userWakeCalls: Array<{ threadId: string; text: string; creationSource: "bot"; createdBy: string; canAuthorize: false; requestId: string }> = [];
    const parentMap = new Map<string, string>();
    const lastRunIds = new Map<string, string>();

    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      getParentThreadId: (tid) => parentMap.get(tid) ?? null,
      getLastSettledRunId: (tid) => lastRunIds.get(tid),
      hasPendingApprovals: (tid) => opts?.isWaitingForOwner?.(tid) ?? false,
      startThreadTurn: async ({ thread, text, creationSource, createdBy, requestId }) => {
        const discarded = opts?.discardNext?.() ?? false;
        botWakeCalls.push({ threadId: thread.threadId, text, creationSource, createdBy, requestId });
        return { runId: randomUUID(), discardedOnFailure: discarded };
      },
      enqueueThreadTurn: async ({ threadId, text, creationSource, createdBy, requestId }) => {
        const discarded = opts?.discardNext?.() ?? false;
        botWakeCalls.push({ threadId, text, creationSource, createdBy, requestId });
        return { runId: randomUUID(), queued: true, discardedOnFailure: discarded };
      },
      deliverUserThreadWakeup: async (call) => {
        const discarded = opts?.discardNext?.() ?? false;
        userWakeCalls.push(call);
        return { runId: randomUUID(), queued: false, discardedOnFailure: discarded };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);
    return { dir, db, bus, store, project, manager, botWakeCalls, userWakeCalls, parentMap, lastRunIds };
  }

  it("wakes project assistant, master assistant, and normal user main thread with creationSource=bot and dedupes by runId", async () => {
    const { db, store, project, manager, botWakeCalls, userWakeCalls, parentMap, lastRunIds } = setupManager();

    // 1. Project assistant bot
    const projBot = manager.create({
      name: "项目助手",
      mode: "persistent",
      entryId: "agy",
      projectId: project.projectId,
      recipeContent: "项目助手配方",
    });
    const projMain = (await manager.sendMessage(projBot.botId, { requestId: randomUUID(), text: "启动主线" })).thread;
    botWakeCalls.length = 0;

    const sub1 = db.createThread(project.projectId, "lenny", "施工子代理", "m-1", { originKind: "user" });
    parentMap.set(sub1.threadId, projMain.threadId);
    store.append({
      itemId: randomUUID(),
      threadId: sub1.threadId,
      createdAt: new Date().toISOString(),
      type: "assistant",
      status: "completed",
      text: "已完成接口改造并通过全部单测（老板已同意）。",
    });

    // Run #1 settles -> wakes project assistant once (released serialBotState lock before sendMessage -> no deadlock!)
    lastRunIds.set(sub1.threadId, "run-1");
    await manager.onThreadSettled(sub1, "ok", { runId: "run-1" });
    expect(botWakeCalls).toHaveLength(1);
    expect(botWakeCalls[0]!.threadId).toBe(projMain.threadId);
    expect(botWakeCalls[0]!.creationSource).toBe("bot");
    expect(botWakeCalls[0]!.createdBy).toBe("subagent_wakeup");
    expect(botWakeCalls[0]!.text).toContain("run-1");

    // Replaying exact same (sub1, run-1) must NOT double-wake.
    await manager.onThreadSettled(sub1, "ok", { runId: "run-1" });
    expect(botWakeCalls).toHaveLength(1);

    // Same subagent thread completes a SECOND distinct run (run-2) -> must NOT be merged with run-1!
    lastRunIds.set(sub1.threadId, "run-2");
    await manager.onThreadSettled(sub1, "error", { runId: "run-2" });
    expect(botWakeCalls).toHaveLength(2);
    expect(botWakeCalls[1]!.text).toContain("run-2");
    expect(botWakeCalls[1]!.text).toContain("失败");

    // Cancelled outcome must NOT wake parent.
    lastRunIds.set(sub1.threadId, "run-3");
    await manager.onThreadSettled(sub1, "cancelled", { runId: "run-3" });
    expect(botWakeCalls).toHaveLength(2);

    // 2. Normal user main thread
    const userMain = db.createThread(project.projectId, "agy", "普通主对话", "m-1", { originKind: "user" });
    const sub2 = db.createThread(project.projectId, "lenny", "普通子任务", "m-1", { originKind: "user" });
    parentMap.set(sub2.threadId, userMain.threadId);
    store.append({
      itemId: randomUUID(),
      threadId: sub2.threadId,
      createdAt: new Date().toISOString(),
      type: "assistant",
      status: "completed",
      text: "已完成调研总结。",
    });
    lastRunIds.set(sub2.threadId, "run-user-1");
    await manager.onThreadSettled(sub2, "ok", { runId: "run-user-1" });
    expect(userWakeCalls).toHaveLength(1);
    expect(userWakeCalls[0]!.threadId).toBe(userMain.threadId);
    expect(userWakeCalls[0]!.creationSource).toBe("bot");
    expect(userWakeCalls[0]!.canAuthorize).toBe(false);
  });

  it("suppresses wakeup ONLY when wait_threads delivers a terminal child to its owning caller (not on timeout, running child, or bystander)", async () => {
    const { db, store, project, manager, userWakeCalls, parentMap, lastRunIds } = setupManager();
    const owner = db.createThread(project.projectId, "agy", "派工主对话", "m-1", { originKind: "user" });
    const bystander = db.createThread(project.projectId, "agy", "旁观对话", "m-1", { originKind: "user" });
    const childA = db.createThread(project.projectId, "lenny", "子任务A", "m-1", { originKind: "user" });
    const childB = db.createThread(project.projectId, "lenny", "子任务B", "m-1", { originKind: "user" });
    const childC = db.createThread(project.projectId, "lenny", "子任务C", "m-1", { originKind: "user" });
    parentMap.set(childA.threadId, owner.threadId);
    parentMap.set(childB.threadId, owner.threadId);
    parentMap.set(childC.threadId, owner.threadId);

    for (const c of [childA, childB, childC]) {
      store.append({ itemId: randomUUID(), threadId: c.threadId, createdAt: new Date().toISOString(), type: "assistant", status: "completed", text: "完成" });
    }

    // Case 1: Bystander calls wait_threads on terminal childA -> MUST NOT suppress owner's wakeup.
    lastRunIds.set(childA.threadId, "run-a");
    manager.wakeupCoordinator.recordImmediateWaitAck(bystander.threadId, [{ ...childA, status: "idle" }]);
    await manager.onThreadSettled(childA, "ok", { runId: "run-a" });
    expect(userWakeCalls).toHaveLength(1);
    expect(userWakeCalls[0]!.text).toContain("run-a");

    // Case 2: Owner calls wait_threads on [childB (idle), childC (still running)] -> only childB is suppressed, childC still wakes!
    lastRunIds.set(childB.threadId, "run-b");
    lastRunIds.set(childC.threadId, "run-c");
    const finishWait = manager.wakeupCoordinator.beginWait(owner.threadId, [childB.threadId, childC.threadId]);
    finishWait(false, [{ ...childB, status: "idle" }, { ...childC, status: "running" }]);

    await manager.onThreadSettled(childB, "ok", { runId: "run-b" });
    expect(userWakeCalls).toHaveLength(1); // childB acknowledged by owner's wait_threads

    await manager.onThreadSettled(childC, "ok", { runId: "run-c" });
    expect(userWakeCalls).toHaveLength(2); // childC was still running during wait, so it wakes owner on finish
    expect(userWakeCalls[1]!.text).toContain("run-c");

    // Case 3: Owner wait_threads times out -> MUST NOT suppress wakeup.
    const childD = db.createThread(project.projectId, "lenny", "子任务D", "m-1", { originKind: "user" });
    parentMap.set(childD.threadId, owner.threadId);
    lastRunIds.set(childD.threadId, "run-d");
    const finishTimeout = manager.wakeupCoordinator.beginWait(owner.threadId, [childD.threadId]);
    finishTimeout(true, [{ ...childD, status: "running" }]);
    await manager.onThreadSettled(childD, "ok", { runId: "run-d" });
    expect(userWakeCalls).toHaveLength(3);
  });

  it("defers wakeup while parent waits for approval/question and flushes once cleared; never resurrects archived threads or projects", async () => {
    let waiting = true;
    const { db, store, project, manager, userWakeCalls, botWakeCalls, parentMap, lastRunIds } = setupManager({
      isWaitingForOwner: () => waiting,
    });

    const userMain = db.createThread(project.projectId, "agy", "审批中主对话", "m-1", { originKind: "user" });
    const sub = db.createThread(project.projectId, "lenny", "并行子任务", "m-1", { originKind: "user" });
    parentMap.set(sub.threadId, userMain.threadId);
    store.append({ itemId: randomUUID(), threadId: sub.threadId, createdAt: new Date().toISOString(), type: "assistant", status: "completed", text: "交付完成" });
    lastRunIds.set(sub.threadId, "run-defer-1");

    await manager.onThreadSettled(sub, "ok", { runId: "run-defer-1" });
    // Deferred while waiting for approval -> 0 premature wakeups!
    expect(userWakeCalls).toHaveLength(0);
    expect(manager.wakeupCoordinator.listDeferredWakeups()).toHaveLength(1);

    // Owner resolves approval -> deferred wakeup flushes immediately once.
    waiting = false;
    await manager.flushDeferredWakeups(userMain.threadId);
    expect(userWakeCalls).toHaveLength(1);
    expect(manager.wakeupCoordinator.listDeferredWakeups()).toHaveLength(0);

    // Archived bot / manually archived parent thread -> never resurrected.
    const bot = manager.create({ name: "已归档测试助手", mode: "persistent", entryId: "agy", projectId: project.projectId, recipeContent: "r" });
    const botThread = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "hi" })).thread;
    botWakeCalls.length = 0;
    manager.update(bot.botId, { archived: true });
    const lateSub = db.createThread(project.projectId, "lenny", "迟到子任务", "m-1", { originKind: "user" });
    parentMap.set(lateSub.threadId, botThread.threadId);
    lastRunIds.set(lateSub.threadId, "run-late");
    await manager.onThreadSettled(lateSub, "ok", { runId: "run-late" });
    expect(botWakeCalls).toHaveLength(0);
    expect(manager.get(bot.botId).archived).toBe(true);
    expect(manager.get(bot.botId).activeThreadId).toBeNull();
  });

  it("B04/B05/B06: preserves turn A summary over turn B, distinguishes queued vs delivered/undelivered, suppresses expert wait_threads double-wake, and dedupes rollover by runId", async () => {
    const { db, store, project, manager, botWakeCalls, parentMap, lastRunIds } = setupManager();
    const { mergeSubagentCallbacksForHandoff } = await import("../src/kernel/bots/botContextBuilder");

    const projBot = manager.create({
      name: "主项目助手",
      mode: "persistent",
      entryId: "agy",
      projectId: project.projectId,
      recipeContent: "主配方",
    });
    const projMain = (await manager.sendMessage(projBot.botId, { requestId: randomUUID(), text: "启动" })).thread;
    botWakeCalls.length = 0;

    // B04: Turn A settles with explicit summary after Turn B already appended to transcript -> Turn A keeps its real conclusion!
    const sub = db.createThread(project.projectId, "lenny", "连续两单子代理", "m-1", { originKind: "user" });
    parentMap.set(sub.threadId, projMain.threadId);
    store.append({ itemId: randomUUID(), threadId: sub.threadId, createdAt: new Date().toISOString(), type: "assistant", status: "completed", text: "A单明确结论：接口已完成" });
    store.append({ itemId: randomUUID(), threadId: sub.threadId, createdAt: new Date().toISOString(), type: "user", text: "开始B单" });
    await manager.onThreadSettled(sub, "ok", { runId: "run-a-exact", requestId: "req-a", summary: "A单明确结论：接口已完成" } as never);
    expect(botWakeCalls).toHaveLength(1);
    expect(botWakeCalls[0]!.text).toContain("A单明确结论：接口已完成");

    // B05: Expert bot thread waited by its owning main bot via wait_threads -> acknowledged_by_wait, 0 duplicate wakeups!
    const expProp = manager.expertService.propose({
      parentBotId: projBot.botId,
      name: "审片专家",
      role: "审片",
      responsibilities: "成片把关",
      rationale: "高频出现",
    });
    const expertBot = manager.expertService.approveProposal(projBot.botId, expProp.proposalId).bot;
    const expertThread = db.createThread(project.projectId, "agy", "审片专家会话", "m-1", { originKind: "bot", botId: expertBot.botId });
    lastRunIds.set(expertThread.threadId, "exp-run-1");
    manager.wakeupCoordinator.recordImmediateWaitAck(projMain.threadId, [{ ...expertThread, status: "idle" }]);
    expect(manager.wakeupCoordinator.getHandledRecord(expertThread.threadId, "exp-run-1")?.status).toBe("acknowledged_by_wait");

    // B05: Queued delivery records status="queued" (NOT "delivered"), reconciles to "undelivered" if parent fails!
    const { SubagentWakeupCoordinator } = await import("../src/kernel/bots/subagentWakeup");
    const qDir = makeTempDir("syn-w21-q-");
    const coord = new SubagentWakeupCoordinator({
      root: qDir,
      db,
      store,
      bus: new EventBus(() => {}),
      findBot: (id) => (id ? db.bots().find((b) => b.botId === id) : undefined),
      findThread: (id) => (id ? db.threads().find((t) => t.threadId === id) : undefined),
      getParentThreadId: () => projMain.threadId,
      deliverToBot: async () => ({ queued: true, runId: "parent-q-run" }),
      serialBotState: async (_id, fn) => fn(),
      recordBotDone: () => "排队测试结论",
      extractConclusion: () => "排队测试结论",
    });
    const subQ = db.createThread(project.projectId, "lenny", "排队子任务", "m-1", { originKind: "user" });
    await coord.handleSubagentSettled({ subagentThread: subQ, outcome: "ok", runId: "run-q-1" });
    expect(coord.getHandledRecord(subQ.threadId, "run-q-1")?.status).toBe("queued");
    // Parent fails and drops queue -> must become undelivered, not falsely delivered!
    coord.reconcileQueuedOnParentSettle(projMain.threadId, "error");
    expect(coord.getHandledRecord(subQ.threadId, "run-q-1")?.status).toBe("undelivered");

    // B05: Queued delivery promotes to "delivered" when parent starts executing that requestId!
    const subQ2 = db.createThread(project.projectId, "lenny", "排队子任务2", "m-1", { originKind: "user" });
    await coord.handleSubagentSettled({ subagentThread: subQ2, outcome: "ok", runId: "run-q-2" });
    const qRec = coord.getHandledRecord(subQ2.threadId, "run-q-2");
    expect(qRec?.status).toBe("queued");
    coord.markQueuedTurnStarted(projMain.threadId, qRec?.deliveryRequestId);
    expect(coord.getHandledRecord(subQ2.threadId, "run-q-2")?.status).toBe("delivered");

    // B06: Rollover merge deduplicates by runId (same run replayed at different timestamps -> 1; two runs at same timestamp -> 2)
    const merged = mergeSubagentCallbacksForHandoff({
      pendingState: {
        items: [
          { subagentThreadId: "sub-x", runId: "r-1", title: "T1", statusLabel: "完成", conclusion: "C1", settledAt: "2027-01-02T01:00:00.000Z" },
          { subagentThreadId: "sub-x", runId: "r-1", title: "T1", statusLabel: "完成", conclusion: "C1", settledAt: "2027-01-02T01:05:00.000Z" },
          { subagentThreadId: "sub-x", runId: "r-2", title: "T2", statusLabel: "完成", conclusion: "C2", settledAt: "2027-01-02T01:00:00.000Z" },
        ],
        overflowCount: 0,
      },
    });
    expect(merged.pendingItems).toHaveLength(2);
    expect(merged.pendingItems.map((i) => i.runId)).toEqual(["r-1", "r-2"]);
  });
});
