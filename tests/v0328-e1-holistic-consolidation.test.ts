import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotManager } from "../src/kernel/botManager";
import { BotCompactTracker } from "../src/kernel/bots/realCompactTracker";
import { performBotCompact, recordBotDoneEntry } from "../src/kernel/bots/botMaintenance";
import { handle as handleAutomationRoute } from "../src/kernel/modules/automation";
import { hashDelegationPayload } from "../src/kernel/bots/botSideChatStore";
import { BotMemoryStore, registerBotMemoryCapabilities } from "../src/kernel/bots/botMemoryStore";
import { deriveTurnCallerRole } from "../src/shared/contracts/synHubAuthz";
import { executeSpawnSubagent } from "../src/kernel/spawnSubagent";
import { writeApprovedConclusionToBotMemory } from "../src/kernel/rooms/roomSteward";
import type { AcpEntryDescriptor, ThreadRecord } from "../src/shared/protocol";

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

describe("v0.3.28 E1 Holistic Architecture Consolidation (Blueprint §2 & §4)", () => {
  it("keeps strictly 8 SQLite tables with idempotent binding_epoch columns on bots & threads, and classifies sidechat as subagent", () => {
    const dir = makeTempDir("syn-e1-schema-");
    const db = new IndexDb(dir);
    const tables = db.sql
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    expect(tables).toHaveLength(8);
    expect(db.sql.prepare("PRAGMA table_info(bots)").all().map((r) => String(r.name))).toContain("binding_epoch");
    expect(db.sql.prepare("PRAGMA table_info(threads)").all().map((r) => String(r.name))).toContain("binding_epoch");
    db.sql.close();

    // Idempotent reopen
    const db2 = new IndexDb(dir);
    expect(db2.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()).toHaveLength(8);
    db2.sql.close();

    // Side-chat MUST NEVER be classified as "main"
    expect(deriveTurnCallerRole({ originKind: "sidechat" })).toBe("subagent");
    expect(deriveTurnCallerRole({ creationSource: "sidechat" })).toBe("subagent");
    expect(deriveTurnCallerRole({ originKind: "bot", parentBotId: "parent-1" })).toBe("subagent");
  });

  it("removes side-chat-state.json, enforces pure read-only getState, refreshes live view per turn (with explicit memory error), and returns HTTP 410 on legacy memory-delta", async () => {
    const dir = makeTempDir("syn-e1-sidechat-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "核心项目", path.join(dir, "repo"), false);
    fs.mkdirSync(project.cwd, { recursive: true });

    const sidePrompts: string[] = [];
    let mainWaiting = false;
    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      hasPendingApprovals: () => mainWaiting,
      startThreadTurn: async () => ({ runId: randomUUID() }),
      enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
      startSideChatTurn: async ({ thread, text }) => {
        sidePrompts.push(text);
        store.append({ itemId: randomUUID(), threadId: thread.threadId, createdAt: new Date().toISOString(), type: "user", text });
        return { runId: randomUUID(), queued: false };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);
    const bot = manager.create({ name: "核心助手", mode: "persistent", entryId: "agy", projectId: project.projectId, recipeContent: "配方" });

    // Pure read-only getState creates 0 threads and 0 side-chat-state.json files
    const st0 = manager.sideChatService.getState(bot.botId);
    expect(st0.threadId).toBeNull();
    expect(st0.projectId).toBe(project.projectId);
    expect(st0.projectName).toBe("核心项目");
    expect(st0.bindingEpoch).toBe(bot.bindingEpoch);
    expect(st0.mainThreadStatus).toBe("idle");
    expect(st0.mainThreadError).toBeNull();
    expect(db.threads().filter((t) => t.originKind === "sidechat")).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, "bots", "side-chat-state.json"))).toBe(false);

    // Turn 1: main running right after sendMessage -> Turn 2: main errored + memory read failure -> live view refreshes EVERY turn!
    const mainTh = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "启动" })).thread;
    await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "第一问" });
    expect(sidePrompts[0]).toContain("mainThreadStatus=running");

    db.update(mainTh.threadId, { status: "error", errorMessage: "编译失败 exit 2" });
    db.updateBot(bot.botId, { status: "error", lastError: "编译失败 exit 2" });
    const stErr = manager.sideChatService.getState(bot.botId);
    expect(stErr.mainThreadStatus).toBe("error");
    expect(stErr.mainThreadError).toBe("编译失败 exit 2");
    // Projected user messages strip the live-view wrapper cleanly
    expect(stErr.messages.map((m) => m.text)).toEqual(["第一问"]);

    // Force memory.md oversize so readMemory throws -> live view explicitly flags read error (never silently empty!)
    const memDir = path.join(dir, "bots", "memory", bot.botId);
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, "memory.md"), "超".repeat(4000), "utf8");
    await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "第二问" });
    expect(sidePrompts[1]).toContain("mainThreadStatus=error");
    expect(sidePrompts[1]).toContain("编译失败 exit 2");
    expect(sidePrompts[1]).toContain("记忆本读取失败");
    expect(fs.existsSync(path.join(dir, "bots", "side-chat-state.json"))).toBe(false);

    // HTTP POST /api/bots/:id/side-chat/memory-delta returns explicit 410 SIDECHAT_MEMORY_WRITE_REMOVED
    await expect(
      handleAutomationRoute(
        { bots: manager, db, deleting: new Set() } as never,
        {
          section: "bots",
          id: bot.botId,
          action: "side-chat",
          sub: "memory-delta",
          rest: [],
          method: "POST",
          data: { fact: "旧端尝试直写", source: "旧客户端" },
          headers: {},
        } as never,
      ),
    ).rejects.toMatchObject({ status: 410, code: "SIDECHAT_MEMORY_WRITE_REMOVED" });

    // Waiting approval status reflected accurately
    mainWaiting = true;
    expect(manager.sideChatService.getState(bot.botId).mainThreadStatus).toBe("waiting_approval");
  });

  it("prevents blank draft main-window concurrent first-dispatch duplicates, rejects payload mismatch with 409, recovers failed cleaned dispatch, and blocks blind duplicate after interruption", async () => {
    const dir = makeTempDir("syn-e1-first-dispatch-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "工坊", path.join(dir, "p"), false);
    fs.mkdirSync(project.cwd, { recursive: true });

    let spawnedCount = 0;
    let failFirstSend = false;
    const parentMap = new Map<string, string>();
    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      getParentThreadId: (tid) => parentMap.get(tid) ?? null,
      startThreadTurn: async () => ({ runId: randomUUID() }),
      enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
      spawnSubagentForMain: async ({ projectId, entryId, modelId, title, parentThreadId, bindingEpoch, onThreadCreated }) => {
        spawnedCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        const sub = db.createThread(projectId, entryId, title, modelId ?? null, { originKind: "user", bindingEpoch: bindingEpoch ?? null });
        if (parentThreadId) parentMap.set(sub.threadId, parentThreadId);
        onThreadCreated?.(sub);
        if (failFirstSend) {
          db.update(sub.threadId, { archived: true });
          throw new Error("首投失败");
        }
        return { thread: sub, runId: `run-${spawnedCount}` };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    // 1. Blank draft bot (activeThreadId === null, previousThreadId === null) receives 2 concurrent identical requests
    const draftBot = manager.create({ name: "空白草稿助手", mode: "persistent", entryId: "agy", projectId: project.projectId, recipeContent: "r" });
    expect(draftBot.activeThreadId).toBeNull();
    const reqId = randomUUID();
    const [r1, r2] = await Promise.all([
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, { title: "查日志", task: "检查线上错误", requestId: reqId }),
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, { title: "查日志", task: "检查线上错误", requestId: reqId }),
    ]);
    expect(spawnedCount).toBe(1);
    expect(r1.subagentThread.threadId).toBe(r2.subagentThread.threadId);
    const mainThreads = db.threads().filter((t) => t.originKind === "bot" && t.botId === draftBot.botId);
    expect(mainThreads).toHaveLength(1);
    const receipts = store.read(mainThreads[0]!.threadId).filter((i) => i.type === "assistant" && i.text.includes("[侧边对话派工回执]"));
    expect(receipts).toHaveLength(1);

    // 2. Same requestId with different task payload -> HTTP 409 DELEGATION_PAYLOAD_MISMATCH
    await expect(
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, { title: "查日志", task: "完全不同的新任务", requestId: reqId }),
    ).rejects.toMatchObject({ status: 409, code: "DELEGATION_PAYLOAD_MISMATCH" });

    // 3. First dispatch fails and archives orphan child -> retry succeeds with a fresh child (NEVER returns archived failed window!)
    const retryReqId = randomUUID();
    failFirstSend = true;
    await expect(
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, { title: "会失败的派工", task: "测试首投失败", requestId: retryReqId }),
    ).rejects.toThrow("首投失败");
    failFirstSend = false;
    const recovered = await manager.sideChatService.dispatchSubagentForMain(draftBot.botId, {
      title: "会失败的派工",
      task: "测试首投失败",
      requestId: retryReqId,
    });
    expect(recovered.subagentThread.archived).toBe(false);
    expect(recovered.deduplicated).toBe(false);

    // 4. Interrupted after child creation (unarchived child with 0 user/assistant items) -> blocks blind duplicate with 409 pending verification
    const interruptedReqId = randomUUID();
    const orphanChild = db.createThread(project.projectId, "agy", "中断子窗", "m-1", { originKind: "user", bindingEpoch: draftBot.bindingEpoch });
    const scope = `bot-delegate:${draftBot.botId}:${draftBot.bindingEpoch ?? ""}`;
    // Compute matching claim row directly via simulating state="thread_created"
    const probeReq = { title: "中断任务", task: "中断内容", requestId: interruptedReqId };
    const payloadHash = hashDelegationPayload({ ...probeReq, projectId: project.projectId });
    db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
      .run(
        scope,
        interruptedReqId,
        orphanChild.threadId,
        JSON.stringify({
          state: "thread_created",
          payloadHash,
          ownerBotId: draftBot.botId,
          bindingEpoch: draftBot.bindingEpoch,
          projectId: project.projectId,
          mainThreadId: mainThreads[0]!.threadId,
          childThreadId: orphanChild.threadId,
          runId: null,
          updatedAt: new Date().toISOString(),
        }),
        new Date().toISOString(),
      );
    await expect(
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, probeReq),
    ).rejects.toMatchObject({ status: 409, code: "DELEGATION_PENDING_VERIFICATION" });

    // 4b. Unrelated greeting in orphan child (different itemId) MUST NOT promote to dispatched!
    store.append({
      itemId: randomUUID(),
      threadId: orphanChild.threadId,
      createdAt: new Date().toISOString(),
      type: "user",
      text: "你好，这是一条无关问候",
    });
    await expect(
      manager.sideChatService.dispatchSubagentForMain(draftBot.botId, probeReq),
    ).rejects.toMatchObject({ status: 409, code: "DELEGATION_PENDING_VERIFICATION" });

    // 4c. Malformed array "[]" or object without non-empty runId MUST NOT promote to dispatched or emit main receipt!
    for (const badJson of ["[]", "{}", JSON.stringify({ runId: "   " }), JSON.stringify({ discardedOnFailure: true, queued: false })]) {
      db.sql
        .prepare("INSERT OR REPLACE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
        .run(orphanChild.threadId, interruptedReqId, "run-bad", badJson, new Date().toISOString());
      await expect(
        manager.sideChatService.dispatchSubagentForMain(draftBot.botId, probeReq),
      ).rejects.toMatchObject({ status: 409, code: "DELEGATION_PENDING_VERIFICATION" });
    }
    expect(
      store.read(mainThreads[0]!.threadId).some((i) => i.itemId === `sidechat-dispatch-receipt:${interruptedReqId}`),
    ).toBe(false);

    // 4d. Real matching first-send user item (itemId === requestId) promotes to dispatched AND backfills main receipt!
    const verifiedReqId = randomUUID();
    const verifiedChild = db.createThread(project.projectId, "agy", "真实首投中断子窗", "m-1", { originKind: "user", bindingEpoch: draftBot.bindingEpoch });
    store.append({
      itemId: verifiedReqId,
      threadId: verifiedChild.threadId,
      createdAt: new Date().toISOString(),
      type: "user",
      text: "真实首投任务内容",
    });
    const verifiedHash = hashDelegationPayload({
      title: "真实首投恢复",
      task: "真实首投任务内容",
      projectId: project.projectId,
    });
    db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
      .run(
        scope,
        verifiedReqId,
        verifiedChild.threadId,
        JSON.stringify({
          state: "thread_created",
          payloadHash: verifiedHash,
          ownerBotId: draftBot.botId,
          bindingEpoch: draftBot.bindingEpoch,
          projectId: project.projectId,
          mainThreadId: mainThreads[0]!.threadId,
          childThreadId: verifiedChild.threadId,
          runId: null,
          updatedAt: new Date().toISOString(),
        }),
        new Date().toISOString(),
      );
    const promotedRes = await manager.sideChatService.dispatchSubagentForMain(draftBot.botId, {
      title: "真实首投恢复",
      task: "真实首投任务内容",
      requestId: verifiedReqId,
    });
    expect(promotedRes.deduplicated).toBe(true);
    expect(promotedRes.subagentThread.threadId).toBe(verifiedChild.threadId);
    expect(
      store.read(mainThreads[0]!.threadId).some((i) => i.itemId === `sidechat-dispatch-receipt:${verifiedReqId}`),
    ).toBe(true);
  });

  it("isolates P -> Q -> P completely across bindingEpoch (memory, done.md, deferred handoffs, late subagent wakeups, experts & proposals) while preserving master cross-project delegation", async () => {
    const dir = makeTempDir("syn-e1-epoch-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const projP = db.createProject("m-1", "项目甲", path.join(dir, "p"), false);
    const projQ = db.createProject("m-1", "项目乙", path.join(dir, "q"), false);
    fs.mkdirSync(projP.cwd, { recursive: true });
    fs.mkdirSync(projQ.cwd, { recursive: true });

    let waitingApproval = true;
    let pMainId = "";
    const parentMap = new Map<string, string>();
    const mainTurnCalls: Array<{ threadId: string; text: string; createdBy?: string }> = [];
    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      hasPendingApprovals: (tid) => waitingApproval && Boolean(pMainId) && tid === pMainId,
      getParentThreadId: (tid) => parentMap.get(tid) ?? null,
      startThreadTurn: async ({ thread, text, createdBy }) => {
        mainTurnCalls.push({ threadId: thread.threadId, text, createdBy });
        return { runId: randomUUID() };
      },
      enqueueThreadTurn: async ({ threadId, text, createdBy }) => {
        mainTurnCalls.push({ threadId, text, createdBy });
        return { runId: randomUUID(), queued: true };
      },
      startSideChatTurn: async ({ thread, text }) => {
        store.append({ itemId: randomUUID(), threadId: thread.threadId, createdAt: new Date().toISOString(), type: "user", text });
        return { runId: randomUUID(), queued: false };
      },
      spawnSubagentForMain: async ({ projectId, entryId, modelId, title, parentThreadId, bindingEpoch, onThreadCreated }) => {
        const sub = db.createThread(projectId, entryId, title, modelId ?? null, { originKind: "user", bindingEpoch: bindingEpoch ?? null });
        if (parentThreadId) parentMap.set(sub.threadId, parentThreadId);
        onThreadCreated?.(sub);
        return { thread: sub, runId: randomUUID() };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    // Setup Project P state: main thread, memory, deferred sidechat handoff, running subagent, expert
    const bot = manager.create({ name: "可改绑助手", mode: "persistent", entryId: "agy", projectId: projP.projectId, recipeContent: "配方" });
    const epochP1 = bot.bindingEpoch!;
    const pMainReqId = randomUUID();
    const pMain = (await manager.sendMessage(bot.botId, { requestId: pMainReqId, text: "只在旧甲仓检查部署配置" })).thread;
    // Same-epoch retry on P deduplicates cleanly (startThreadTurn count stays 1!)
    const pMainRetry = await manager.sendMessage(bot.botId, { requestId: pMainReqId, text: "只在旧甲仓检查部署配置" });
    expect(pMainRetry.deduplicated).toBe(true);
    expect(pMainRetry.thread.threadId).toBe(pMain.threadId);
    expect(mainTurnCalls.filter((c) => c.text === "只在旧甲仓检查部署配置")).toHaveLength(1);
    pMainId = pMain.threadId;
    manager.memoryStore.writeMemory(bot.botId, "- 2027-01-02 甲项目机密事实（来源：测试）");
    const sideP = await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "甲项目先别发" });
    const sidePMsg = store.read(sideP.state.threadId!).find((i) => i.type === "user")!;
    const pHandoff = await manager.sideChatService.handoffChangeToMain(bot.botId, { kind: "stop", sourceMessageId: sidePMsg.itemId });
    expect(pHandoff.status).toBe("deferred_for_approval");
    const pSub = await manager.sideChatService.dispatchSubagentForMain(bot.botId, { title: "甲子任务", task: "跑甲任务" });
    const pProp = manager.expertService.propose({ parentBotId: bot.botId, name: "甲专家", role: "甲", responsibilities: "甲", rationale: "甲" });
    const pExpert = manager.expertService.approveProposal(bot.botId, pProp.proposalId).bot;

    // Queue a Project-P room conclusion write RIGHT BEFORE rebinding P -> Q (Leak 3!)
    const pendingRoomConclusion = manager.memoryStore.appendApprovedRoomConclusion(bot.botId, {
      roomId: "room-p",
      roundId: "round-p1",
      roomTitle: "甲讨论组",
      approvedAt: "2027-01-02T01:00:00.000Z",
      conclusionMarkdown: "甲讨论组拍板内容",
    });

    // Rebind P -> Q
    waitingApproval = false;
    const reboundQ = manager.update(bot.botId, { projectId: projQ.projectId });
    await expect(pendingRoomConclusion).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });
    expect(reboundQ.bindingEpoch).not.toBe(epochP1);
    expect(reboundQ.previousThreadId).toBeNull();
    expect(db.thread(sideP.state.threadId!).archived).toBe(true);
    // Old sidechat thread from P is now 403 rejected!
    await expect(
      manager.sideChatService.dispatchSubagentForMain(bot.botId, { title: "迟到派工", task: "x" }, { callerThreadId: sideP.state.threadId! }),
    ).rejects.toMatchObject({ status: 403 });
    // Leak 1: Stale sidechat send/handoff/stop/reset with old P bindingEpoch MUST be rejected with 409 BOT_BINDING_EPOCH_MISMATCH!
    await expect(
      manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "旧甲迟到私聊", expectedBindingEpoch: epochP1 }),
    ).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });
    await expect(
      manager.sideChatService.handoffChangeToMain(bot.botId, { kind: "stop", originalText: "甲项目先别发", expectedBindingEpoch: epochP1 }),
    ).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });
    await expect(
      manager.sideChatService.stop(bot.botId, { expectedBindingEpoch: epochP1 }),
    ).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });
    await expect(
      manager.sideChatService.reset(bot.botId, { expectedBindingEpoch: epochP1 }),
    ).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });

    // Leak 3b: Room conclusion for Project-P room approved AFTER rebinding to Q MUST NOT pollute Q's memory!
    const lateRoomRes = await writeApprovedConclusionToBotMemory({
      botMemory: manager.memoryStore,
      room: {
        roomId: "room-p2",
        title: "甲讨论组晚拍板",
        mode: "mention",
        targetProjectId: projP.projectId,
        members: [],
        archived: false,
        messages: [],
        createdAt: "2027-01-02T00:00:00.000Z",
        updatedAt: "2027-01-02T00:00:00.000Z",
      },
      roundId: "round-p2",
      approvedItems: ["甲项目拍板严禁写乙"],
      targetBotIds: [bot.botId],
    });
    expect(lateRoomRes.writtenCount).toBe(0);
    expect(lateRoomRes.failedBotIds).toEqual([bot.botId]);

    // Q sees clean memory, 0 P experts, 0 P proposals, 0 P pending handoffs!
    expect(manager.memoryStore.readMemory(bot.botId).content).toBe("");
    expect(manager.expertService.listExperts(bot.botId)).toHaveLength(0);
    expect(manager.expertService.listProposals(bot.botId)).toHaveLength(0);
    expect(manager.sideChatService.listPendingHandoffs(bot.botId)).toHaveLength(0);
    // Original P memory file remains untouched in place!
    expect(fs.readFileSync(path.join(dir, "bots", "memory", bot.botId, "memory.md"), "utf8")).toContain("甲项目机密事实");

    // R2 Blocker 4: Retrying old P main requestId after rebinding P -> Q MUST be rejected with 409 REQUEST_BINDING_EPOCH_EXPIRED (zero re-execution!)
    await expect(
      manager.sendMessage(bot.botId, { requestId: pMainReqId, text: "只在旧甲仓检查部署配置" }),
    ).rejects.toMatchObject({ status: 409, code: "REQUEST_BINDING_EPOCH_EXPIRED" });
    expect(mainTurnCalls.filter((c) => c.text === "只在旧甲仓检查部署配置")).toHaveLength(1);
    expect(manager.get(bot.botId).activeThreadId).toBeNull();

    // Start Q main thread with a fresh requestId -> flushing deferred handoffs MUST NOT deliver "甲项目先别发" into Q!
    const qMain = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "乙项目新任务" })).thread;
    expect(qMain.threadId).not.toBe(pMain.threadId);
    expect(qMain.projectId).toBe(projQ.projectId);
    expect(qMain.bindingEpoch).toBe(reboundQ.bindingEpoch);
    expect(qMain.previousThreadId).toBeNull();
    expect(db.getThreadBootstrapContext(qMain.threadId) ?? "").not.toContain("甲项目机密事实");
    await manager.flushDeferredSideChatHandoffs(qMain.threadId);
    expect(mainTurnCalls.filter((c) => c.text.includes("甲项目先别发"))).toHaveLength(0);

    // Leak 2: Late P MAIN thread settles while bot is on Q -> MUST NOT write Q's done.md!
    await manager.onThreadSettled(pMain, "ok", {
      runId: "late-p-main-run",
      userText: "甲主窗迟到任务",
      summary: "已完成甲主窗迟到交付",
      touchedFiles: ["src/p.ts"],
    });
    expect(manager.memoryStore.readDoneLog(bot.botId).entries).toHaveLength(0);

    // Late P subagent settles while bot is on Q -> MUST NOT write Q's done.md and MUST NOT wake Q!
    mainTurnCalls.length = 0;
    store.append({ itemId: randomUUID(), threadId: pSub.subagentThread.threadId, createdAt: new Date().toISOString(), type: "assistant", status: "completed", text: "甲子任务迟到完工" });
    await manager.onThreadSettled(pSub.subagentThread, "ok", { runId: pSub.runId, summary: "甲子任务迟到完工" });
    expect(mainTurnCalls).toHaveLength(0);
    expect(manager.memoryStore.readDoneLog(bot.botId).entries).toHaveLength(0);

    // Rebind Q -> P again (甲 -> 乙 -> 甲): MUST get a 3rd fresh bindingEpoch, NEVER resurrect old P1 memory/experts, and STILL reject old pMainReqId with 409!
    const reboundP2 = manager.update(bot.botId, { projectId: projP.projectId });
    expect(reboundP2.bindingEpoch).not.toBe(epochP1);
    expect(reboundP2.bindingEpoch).not.toBe(reboundQ.bindingEpoch);
    await expect(
      manager.sendMessage(bot.botId, { requestId: pMainReqId, text: "只在旧甲仓检查部署配置" }),
    ).rejects.toMatchObject({ status: 409, code: "REQUEST_BINDING_EPOCH_EXPIRED" });
    expect(mainTurnCalls.filter((c) => c.text === "只在旧甲仓检查部署配置")).toHaveLength(0);
    expect(manager.memoryStore.readMemory(bot.botId).content).toBe("");
    expect(manager.expertService.listExperts(bot.botId)).toHaveLength(0);
    // Leak 1 & 2 on P2: stale P1 sidechat send & late P1 main settle MUST NOT leak into new P2!
    await expect(
      manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "旧甲私聊串新甲", expectedBindingEpoch: epochP1 }),
    ).rejects.toMatchObject({ status: 409, code: "BOT_BINDING_EPOCH_MISMATCH" });
    await manager.onThreadSettled(pMain, "ok", {
      runId: "late-p-main-run-2",
      userText: "甲主窗再次迟到任务",
      summary: "已完成甲主窗再次迟到交付",
      touchedFiles: ["src/p2.ts"],
    });
    expect(manager.memoryStore.readDoneLog(bot.botId).entries).toHaveLength(0);
    // Old P expert cannot be delegated under new P2 epoch!
    await expect(
      manager.expertService.delegateTask({ parentBotId: bot.botId, expertBotId: pExpert.botId, task: "跨届次" }),
    ).rejects.toThrow(/旧项目绑定届次/);

    // Master assistant (projectId: null) cross-project delegation STILL works!
    const master = manager.create({ name: "总控助手", mode: "persistent", entryId: "agy", recipeContent: "总控" });
    const masterMain = (await manager.sendMessage(master.botId, { requestId: randomUUID(), text: "总控就位" })).thread;
    mainTurnCalls.length = 0;
    const crossSub = db.createThread(projQ.projectId, "lenny", "跨项目子任务", "m-1", { originKind: "user", bindingEpoch: master.bindingEpoch });
    parentMap.set(crossSub.threadId, masterMain.threadId);
    await manager.onThreadSettled(crossSub, "ok", { runId: "master-cross-run-1", summary: "总控跨项目子任务已完成" });
    expect(mainTurnCalls).toHaveLength(1);
    expect(mainTurnCalls[0]!.threadId).toBe(masterMain.threadId);
  });

  it("pre-registers expert delegations before send, updates receipt by (expertBotId, requestId), propagates discardedOnFailure, and routes sidechat expert delegation through main bot", async () => {
    const dir = makeTempDir("syn-e1-expert-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "视频工坊", path.join(dir, "v"), false);
    fs.mkdirSync(project.cwd, { recursive: true });

    let discardNextExpertSend = false;
    let verifiedPreRegisteredInsideSend = false;
    let manager!: BotManager;
    const wakeCalls: Array<{ threadId: string; text: string; createdBy?: string }> = [];

    manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      startThreadTurn: async ({ thread, text, createdBy, requestId }) => {
        const runId = `run-${randomUUID().slice(0, 8)}`;
        wakeCalls.push({ threadId: thread.threadId, text, createdBy });
        if (discardNextExpertSend && createdBy?.startsWith("expert_delegate:")) {
          return { runId, discardedOnFailure: true };
        }
        if (createdBy?.startsWith("expert_delegate:") && requestId) {
          // Verify delegation is ALREADY persisted on disk BEFORE sendBotMessage resolves!
          const disk = JSON.parse(fs.readFileSync(path.join(dir, "bots", "expert-subagents.json"), "utf8")) as {
            delegations: Array<{ requestId: string; expertBotId: string }>;
          };
          if (disk.delegations.some((d) => d.requestId === requestId && d.expertBotId === thread.botId)) {
            verifiedPreRegisteredInsideSend = true;
          }
        }
        return { runId };
      },
      enqueueThreadTurn: async ({ threadId, text, createdBy }) => {
        wakeCalls.push({ threadId, text, createdBy });
        return { runId: randomUUID(), queued: true };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    const mainBot = manager.create({ name: "工坊主助手", mode: "persistent", entryId: "agy", projectId: project.projectId, recipeContent: "r" });
    const mainTh = (await manager.sendMessage(mainBot.botId, { requestId: randomUUID(), text: "开工" })).thread;
    const exp1 = manager.expertService.approveProposal(
      mainBot.botId,
      manager.expertService.propose({ parentBotId: mainBot.botId, name: "专家甲", role: "甲", responsibilities: "甲", rationale: "甲" }).proposalId,
    ).bot;
    const exp2 = manager.expertService.approveProposal(
      mainBot.botId,
      manager.expertService.propose({ parentBotId: mainBot.botId, name: "专家乙", role: "乙", responsibilities: "乙", rationale: "乙" }).proposalId,
    ).bot;

    // 1. Pre-registration persists delegation BEFORE sendBotMessage resolves, and sidechat routes expert delegation via main bot!
    wakeCalls.length = 0;
    const expReqId = randomUUID();
    const dispatched = await manager.sideChatService.dispatchSubagentForMain(mainBot.botId, {
      title: "请专家甲处理",
      task: "立即审片",
      expertBotId: exp1.botId,
      requestId: expReqId,
    });
    expect(verifiedPreRegisteredInsideSend).toBe(true);
    await manager.onThreadSettled(dispatched.subagentThread, "ok", {
      runId: dispatched.runId,
      requestId: expReqId,
      summary: "专家甲审片通过",
    });
    expect(wakeCalls.some((c) => c.threadId === mainTh.threadId && c.createdBy === "subagent_wakeup" && c.text.includes("专家甲审片通过"))).toBe(true);

    // 2. discardedOnFailure is propagated cleanly from sendBotMessage through botAuxServices -> expertService!
    discardNextExpertSend = true;
    const discarded = await manager.expertService.delegateTask({ parentBotId: mainBot.botId, expertBotId: exp2.botId, task: "会被丢弃" });
    expect(discarded.discardedOnFailure).toBe(true);
    discardNextExpertSend = false;

    // 3. Same expert: duplicate same-requestId+same-task produces ONLY 1 delegation record; different task -> 409 EXPERT_DELEGATION_PAYLOAD_MISMATCH!
    const dedupReq = randomUUID();
    const firstExp = await manager.expertService.delegateTask({
      parentBotId: mainBot.botId,
      expertBotId: exp1.botId,
      task: "检查镜头3构图",
      requestId: dedupReq,
    });
    const secondExp = await manager.expertService.delegateTask({
      parentBotId: mainBot.botId,
      expertBotId: exp1.botId,
      task: "检查镜头3构图",
      requestId: dedupReq,
    });
    expect(secondExp.deduplicated).toBe(true);
    expect(secondExp.delegationId).toBe(firstExp.delegationId);
    expect(secondExp.runId).toBe(firstExp.runId);
    await expect(
      manager.expertService.delegateTask({
        parentBotId: mainBot.botId,
        expertBotId: exp1.botId,
        task: "改为重写分镜脚本",
        requestId: dedupReq,
      }),
    ).rejects.toMatchObject({ status: 409, code: "EXPERT_DELEGATION_PAYLOAD_MISMATCH" });
    const diskAfterDedup = JSON.parse(fs.readFileSync(path.join(dir, "bots", "expert-subagents.json"), "utf8")) as {
      delegations: Array<{ requestId: string; expertBotId: string }>;
    };
    expect(diskAfterDedup.delegations.filter((d) => d.requestId === dedupReq && d.expertBotId === exp1.botId)).toHaveLength(1);
    // Clean up consumed delegation
    manager.expertService.consumeDelegationTarget(firstExp.thread, firstExp.runId, dedupReq);

    // 3b. Crash/restart after pre-registration before first send: retrying same requestId reuses placeholder (strictly 1 record on disk); different task -> 409!
    const crashReq = randomUUID();
    const crashDelegationId = randomUUID();
    const crashHash = hashDelegationPayload({
      title: "",
      task: "重启前已登记的任务",
      projectId: project.projectId,
      expertBotId: exp1.botId,
    });
    const diskPath = path.join(dir, "bots", "expert-subagents.json");
    const diskBeforeCrash = JSON.parse(fs.readFileSync(diskPath, "utf8")) as {
      version: 1;
      proposals: unknown[];
      delegations: Array<Record<string, unknown>>;
    };
    diskBeforeCrash.delegations.push({
      delegationId: crashDelegationId,
      requestId: crashReq,
      payloadHash: crashHash,
      projectId: project.projectId,
      parentBindingEpoch: mainBot.bindingEpoch ?? null,
      expertBotId: exp1.botId,
      expertThreadId: exp1.activeThreadId ?? null,
      runId: null,
      parentBotId: mainBot.botId,
      parentThreadId: mainTh.threadId,
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(diskPath, JSON.stringify(diskBeforeCrash, null, 2), "utf8");
    // Construct a fresh BotManager to simulate full process restart loading expert-subagents.json from disk!
    const restartedManager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => false,
      startThreadTurn: async () => ({ runId: `restarted-run-${randomUUID().slice(0, 8)}` }),
      enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    await expect(
      restartedManager.expertService.delegateTask({
        parentBotId: mainBot.botId,
        expertBotId: exp1.botId,
        task: "重启后偷换的不同任务",
        requestId: crashReq,
      }),
    ).rejects.toMatchObject({ status: 409, code: "EXPERT_DELEGATION_PAYLOAD_MISMATCH" });
    const recoveredExp = await restartedManager.expertService.delegateTask({
      parentBotId: mainBot.botId,
      expertBotId: exp1.botId,
      task: "重启前已登记的任务",
      requestId: crashReq,
    });
    expect(recoveredExp.delegationId).toBe(crashDelegationId);
    expect(recoveredExp.runId).toContain("restarted-run-");
    const diskAfterRestart = JSON.parse(fs.readFileSync(diskPath, "utf8")) as {
      delegations: Array<{ requestId: string; expertBotId: string; runId: string | null }>;
    };
    const matchingRestartRows = diskAfterRestart.delegations.filter(
      (d) => d.requestId === crashReq && d.expertBotId === exp1.botId,
    );
    expect(matchingRestartRows).toHaveLength(1);
    expect(matchingRestartRows[0]!.runId).toBe(recoveredExp.runId);
    restartedManager.expertService.consumeDelegationTarget(recoveredExp.thread, recoveredExp.runId, crashReq);

    // 4. updateDelegationReceipt matches strictly by (expertBotId, requestId) so shared requestId across DIFFERENT experts never collides!
    const sharedReq = randomUUID();
    const d1 = await manager.expertService.delegateTask({ parentBotId: mainBot.botId, expertBotId: exp1.botId, task: "甲活", requestId: sharedReq });
    const d2 = await manager.expertService.delegateTask({ parentBotId: mainBot.botId, expertBotId: exp2.botId, task: "乙活", requestId: sharedReq });
    manager.expertService.updateDelegationReceipt(exp1.botId, sharedReq, "rolled-exp1-thread", "rolled-exp1-run");
    const target2 = manager.expertService.consumeDelegationTarget(d2.thread, d2.runId, sharedReq);
    expect(target2?.parentBotId).toBe(mainBot.botId);
    const target1 = manager.expertService.consumeDelegationTarget({ ...d1.thread, threadId: "rolled-exp1-thread" }, "rolled-exp1-run", sharedReq);
    expect(target1?.parentBotId).toBe(mainBot.botId);
  });

  it("consumes full TurnSettledMeta envelope in recordBotDoneEntry (zero A/B cross-turn contamination) and treats 0 as missing in performBotCompact while passing turnRunId", async () => {
    const dir = makeTempDir("syn-e1-done-compact-");
    const db = new IndexDb(dir);
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "账本仓", dir, false);
    const bot = db.createBot({
      name: "账本助手",
      mode: "persistent",
      entryId: "codex",
      allowedCommands: [],
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.4,
      postCompactRolloverRatio: 0.45,
      fallbackRolloverRatio: 0.45,
      nativeCompactCount: 0,
      status: "idle",
      recipeFile: path.join(dir, "r.md"),
    });
    const th = db.createThread(project.projectId, "codex", "主窗", "m-1", { originKind: "bot", botId: bot.botId });
    const { BotMemoryStore } = await import("../src/kernel/bots/botMemoryStore");
    const memStore = new BotMemoryStore(dir);

    // Put Turn A -> Turn A finished -> Turn B already appended!
    store.append({ itemId: "u1", threadId: th.threadId, createdAt: "2027-01-02T01:00:00.000Z", type: "user", text: "任务甲" });
    store.append({ itemId: "a1", threadId: th.threadId, createdAt: "2027-01-02T01:00:05.000Z", type: "assistant", status: "completed", text: "已完成任务甲交付" });
    store.append({ itemId: "u2", threadId: th.threadId, createdAt: "2027-01-02T01:00:10.000Z", type: "user", text: "任务乙" });

    // Case 1: Without userText -> MUST NEVER attribute trailing "任务乙" to Turn A!
    recordBotDoneEntry({
      db,
      store,
      botMemory: memStore,
      botId: bot.botId,
      thread: th,
      outcome: "ok",
      source: "bot",
      summary: "已完成任务甲交付",
    });
    const entries1 = memStore.readDoneLog(bot.botId).entries;
    expect(entries1).toHaveLength(1);
    expect(entries1[0]!.task).not.toBe("任务乙");
    expect(entries1[0]!.conclusion).toBe("已完成任务甲交付");

    // Case 2: With full TurnSettledMeta envelope -> consumes exact userText & touchedFiles!
    recordBotDoneEntry({
      db,
      store,
      botMemory: memStore,
      botId: bot.botId,
      thread: th,
      outcome: "ok",
      source: "bot",
      runId: "run-a",
      userText: "任务甲",
      createdBy: undefined,
      startedAt: "2027-01-02T01:00:00.000Z",
      finishedAt: "2027-01-02T01:00:06.000Z",
      touchedFiles: ["src/a.ts"],
      summary: "已完成任务甲交付",
    });
    const entries2 = memStore.readDoneLog(bot.botId).entries;
    expect(entries2).toHaveLength(2);
    expect(entries2[1]!.task).toBe("任务甲");
    expect(entries2[1]!.touchedFilesCount).toBe(1);

    // Case 3: performBotCompact treats afterUsed === 0 as missing (does NOT count as compact success!) and passes turnRunId on valid compact
    const tracker = new BotCompactTracker(path.join(dir, "bots"));
    const recordSpy = vi.spyOn(tracker, "recordExplicitCompact");
    const patches: Array<Record<string, unknown>> = [];
    const zeroRollover = await performBotCompact({
      dir,
      bot,
      thread: th,
      getEntry: makeEntry,
      runNativeCompact: async () => ({ ok: true, afterUsed: 0, usageSize: 100 }),
      patchBot: (_id, vals) => patches.push(vals as Record<string, unknown>),
      compactTracker: tracker,
      turnRunId: "turn-zero",
    });
    expect(zeroRollover).toBe(false);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(patches[0]!.nativeCompactCount).toBe(0);
    expect(String(patches[0]!.lastError)).toContain("0");

    // Valid compact explicitly forwards turnRunId!
    await performBotCompact({
      dir,
      bot,
      thread: th,
      getEntry: makeEntry,
      runNativeCompact: async () => ({ ok: true, afterUsed: 10, usageSize: 100 }),
      patchBot: (_id, vals) => patches.push(vals as Record<string, unknown>),
      compactTracker: tracker,
      turnRunId: "turn-real-compact",
    });
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ turnRunId: "turn-real-compact", afterUsed: 10, usageSize: 100 }));
  });

  it("rebinds generic spawn_subagent called from a sidechat thread to the owning main bot's active main thread", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeClient = {
      getThreadDetail: async (tid: string) => ({
        thread: {
          threadId: tid,
          projectId: "proj-1",
          originKind: "sidechat",
          originId: "bot-main-1",
          archived: false,
          rolloverRetired: false,
        } as ThreadRecord,
      }),
      request: async (url: string, _schema: unknown, init?: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        requests.push({ url, body });
        if (url.includes("/side-chat/resolve-parent")) {
          return { parentThreadId: "main-thread-1", projectId: "proj-1", bindingEpoch: "init-1" };
        }
        return {
          thread: {
            threadId: "child-thread-1",
            projectId: "proj-1",
            parentThreadId: body.parentThreadId,
            entryId: body.entryId,
            modelId: body.modelId,
            status: "running",
          },
          runId: "run-spawn-1",
          pureLabor: true,
        };
      },
    };

    const res = await executeSpawnSubagent(
      { client: fakeClient as never, source: "mcp" },
      {
        title: "侧边通用派工",
        task: "帮我检查日志",
        entryId: "lenny",
        parentThreadId: "side-thread-1",
      },
    );
    expect(requests[0]!.url).toBe("/api/bots/bot-main-1/side-chat/resolve-parent");
    expect(requests[1]!.url).toBe("/api/threads");
    expect(requests[1]!.body.parentThreadId).toBe("main-thread-1");
    expect(res.parentThreadId).toBe("main-thread-1");
    expect(res.pureLabor).toBe(true);
  });

  it("matches exact originalText when sourceMessageId is omitted (never picks unrelated trailing message), exposes handoffReceipts in getState, and syncs live recipe updates", async () => {
    const dir = makeTempDir("syn-e1-handoff-recipe-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const project = db.createProject("m-1", "工坊", path.join(dir, "w"), false);
    fs.mkdirSync(project.cwd, { recursive: true });

    const sidePrompts: string[] = [];
    const mainTexts: string[] = [];
    let mainBusy = false;
    const activeQueuedReqs = new Map<string, Set<string>>();
    const manager = new BotManager(db, bus, store, dir, {
      machineId: "m-1",
      getEntry: makeEntry,
      pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
      isThreadBusy: () => mainBusy,
      isRequestInQueue: (tid, reqId) => Boolean(activeQueuedReqs.get(tid)?.has(reqId)),
      startThreadTurn: async ({ text }) => {
        mainTexts.push(text);
        return { runId: randomUUID() };
      },
      enqueueThreadTurn: async ({ threadId, text, requestId }) => {
        mainTexts.push(text);
        let set = activeQueuedReqs.get(threadId);
        if (!set) {
          set = new Set();
          activeQueuedReqs.set(threadId, set);
        }
        set.add(requestId);
        return { runId: randomUUID(), queued: true };
      },
      startSideChatTurn: async ({ thread, text }) => {
        sidePrompts.push(text);
        store.append({ itemId: randomUUID(), threadId: thread.threadId, createdAt: new Date().toISOString(), type: "user", text });
        return { runId: randomUUID(), queued: false };
      },
      archiveThread: async () => {},
      runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
    });
    manager.initDefaults(false);

    const bot = manager.create({
      name: "配方同步助手",
      mode: "persistent",
      entryId: "agy",
      projectId: project.projectId,
      recipeContent: "初始配方规则-V1",
    });
    const mainTh = (await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "主窗启动" })).thread;

    // Send 2 distinct sidechat messages: "甲单先别发", then "今天先查余额"
    await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "甲单先别发" });
    expect(sidePrompts[0]).not.toContain("主助手固定配方已更新");
    // Update recipe while sidechat is open -> Turn 2 MUST include updated recipe!
    manager.saveRecipe(bot.botId, "更新后配方规则-V2-严禁直发");
    await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "今天先查余额" });
    expect(sidePrompts[1]).toContain("主助手固定配方已更新");
    expect(sidePrompts[1]).toContain("更新后配方规则-V2-严禁直发");

    // 1. Omitting BOTH sourceMessageId and originalText when 2 messages exist -> 400 (refuses to guess!)
    await expect(
      manager.sideChatService.handoffChangeToMain(bot.botId, { kind: "stop" }),
    ).rejects.toMatchObject({ status: 400 });

    // 2. Omitting sourceMessageId with non-matching originalText -> 400!
    await expect(
      manager.sideChatService.handoffChangeToMain(bot.botId, { kind: "stop", originalText: "不存在的原话" }),
    ).rejects.toMatchObject({ status: 400 });

    // 2b. R2 Blocker 3: partial substring match MUST be rejected with 400! ("我没说过乙单先别发" MUST NOT match "乙单先别发")
    await manager.sideChatService.sendMessage(bot.botId, { requestId: randomUUID(), text: "我没说过乙单先别发" });
    await expect(
      manager.sideChatService.handoffChangeToMain(bot.botId, { kind: "stop", originalText: "乙单先别发" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(manager.sideChatService.listPendingHandoffs(bot.botId)).toHaveLength(0);

    // 3. Omitting sourceMessageId with exact full-sentence originalText="甲单先别发" -> matches "甲单先别发", NEVER "今天先查余额"!
    mainBusy = true;
    mainTexts.length = 0;
    const hRes = await manager.sideChatService.handoffChangeToMain(bot.botId, {
      kind: "stop",
      originalText: "甲单先别发",
    });
    expect(hRes.status).toBe("queued");
    expect(mainTexts[0]).toContain("甲单先别发");
    expect(mainTexts[0]).not.toContain("今天先查余额");

    // 4. While still in active queue -> getState keeps "queued"; once manually removed from queue / lost on restart -> getState auto-downgrades to "undelivered" (and persists) so retry works!
    const stateWhileQueued = manager.sideChatService.getState(bot.botId);
    const firstMsgId = stateWhileQueued.messages.find((m) => m.text === "甲单先别发")!.itemId;
    expect(stateWhileQueued.handoffReceipts?.[firstMsgId]?.status).toBe("queued");

    // Simulate manual queue removal / kernel restart clearing the pending queue without starting turn
    activeQueuedReqs.clear();
    const stateAfterDrop = manager.sideChatService.getState(bot.botId);
    expect(stateAfterDrop.handoffReceipts?.[firstMsgId]?.status).toBe("undelivered");
    expect(
      manager.sideChatService.listPendingHandoffs(bot.botId).find((h) => h.sourceMessageId === firstMsgId)?.status,
    ).toBe("undelivered");

    // Retry now succeeds cleanly when main thread is idle!
    mainBusy = false;
    const retriedHandoff = await manager.sideChatService.handoffChangeToMain(bot.botId, {
      kind: "stop",
      sourceMessageId: firstMsgId,
    });
    expect(retriedHandoff).toMatchObject({ status: "delivered", delivered: true });
  });

  it("registers setBindingScopeResolver strictly once across startup sequence (registerBotMemoryCapabilities x2 -> BotManager)", () => {
    const dir = makeTempDir("syn-e1-single-resolver-");
    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const projA = db.createProject("m-1", "甲项目", path.join(dir, "a"), false);
    const projB = db.createProject("m-1", "乙项目", path.join(dir, "b"), false);
    fs.mkdirSync(projA.cwd, { recursive: true });
    fs.mkdirSync(projB.cwd, { recursive: true });

    const memStore = new BotMemoryStore(dir);
    const spy = vi.spyOn(memStore, "setBindingScopeResolver");
    const definitions: import("../src/kernel/capabilityRegistry").CapabilityDefinition[] = [];

    // Real startup sequence: systemDomain registers capabilities, maybe re-registered, then BotManager attaches
    registerBotMemoryCapabilities({ definitions, store: memStore, db });
    expect(spy).toHaveBeenCalledTimes(1);
    registerBotMemoryCapabilities({ definitions, store: memStore, db });
    expect(spy).toHaveBeenCalledTimes(1);

    const manager = new BotManager(
      db,
      bus,
      store,
      dir,
      {
        machineId: "m-1",
        getEntry: makeEntry,
        pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
        isThreadBusy: () => false,
        startThreadTurn: async () => ({ runId: randomUUID() }),
        enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
        archiveThread: async () => {},
        runNativeCompact: async () => ({ ok: true, afterUsed: 1000, usageSize: 100_000 }),
      },
      { botMemoryStore: memStore },
    );
    expect(spy).toHaveBeenCalledTimes(1);

    // Verify the single resolver still resolves hydrated projectId & live bindingEpoch accurately before and after rebind!
    const bot = manager.create({ name: "单次登记测试助手", mode: "persistent", entryId: "agy", projectId: projA.projectId, recipeContent: "r" });
    expect(memStore.getBindingScope(bot.botId)).toEqual({ bindingEpoch: bot.bindingEpoch, projectId: projA.projectId });
    const rebound = manager.update(bot.botId, { projectId: projB.projectId });
    expect(memStore.getBindingScope(bot.botId)).toEqual({ bindingEpoch: rebound.bindingEpoch, projectId: projB.projectId });
  });
});
