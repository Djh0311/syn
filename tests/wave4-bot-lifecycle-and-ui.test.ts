// @vitest-environment happy-dom
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CURRENT_DB_SCHEMA_VERSION, IndexDb, inspectDatabaseSchemaVersion } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotManager } from "../src/kernel/botManager";
import { performBotRollover } from "../src/kernel/bots/botMaintenance";
import {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  BOT_THREAD_DELETE_FORBIDDEN_MESSAGE,
  PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE,
  reconcileLegacyBotThreads,
  reconcileOrphanedProjectAssistant,
  retireBotRolloverThread,
} from "../src/kernel/bots/botLifecycleGuard";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/bots/projectAssistantRecipe";
import { MASTER_ASSISTANT_BOT_ID } from "../src/shared/contracts/mascot";
import { KernelSnapshot, type BotRecord, type ThreadRecord } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import * as roomsClient from "../src/renderer/store/roomsClient";
import * as roomsStore from "../src/renderer/store/roomsStore";
import { ArchivedView } from "../src/renderer/features/archived/ArchivedView";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { BotsDirectoryView } from "../src/renderer/features/bots/BotsDirectoryView";
import { dedupeActiveBotThreads } from "../src/renderer/widgets/AppShell/SidebarProjectBotRow";
import { SidebarThreadRow, type ChatActiveStore, type SidebarThreadRecord } from "../src/renderer/widgets/AppShell/SidebarSections";
import { SidebarThreadContextMenu } from "../src/renderer/widgets/AppShell/SidebarThreadMenu";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

const tempDirs: string[] = [];

function makeTempDir(prefix = "syn-w4-bot-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Real loopback TCP HTTP helper (avoids happy-dom fetch/CORS quirks while exercising real Kernel HTTP routes). */
function kernelHttpJson(
  baseUrl: string,
  pathname: string,
  opts: { method?: string; token: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, baseUrl);
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      target,
      {
        method: opts.method ?? "GET",
        headers: {
          authorization: `Bearer ${opts.token}`,
          accept: "application/json",
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          if (raw.trim()) {
            try {
              const parsed = JSON.parse(raw) as unknown;
              json = parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : { data: parsed };
            } catch {
              json = { raw };
            }
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function createIsolatedBotHarness(prefix = "syn-w4-unit-") {
  const dir = makeTempDir(prefix);
  const db = new IndexDb(dir);
  onTestFinished(() => db.sql.close());
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const bus = new EventBus((ev) => events.push(ev as { type: string; [key: string]: unknown }));
  const transcriptStore = new TranscriptStore(dir);
  const manager = new BotManager(db, bus, transcriptStore, dir, {
    machineId: "mach-w4-test",
    getEntry: (id: string) => ({
      id,
      label: id,
      command: id,
      installed: true,
      automationAllowed: true,
      models: [{ modelId: "mock-model", name: "Mock Model", contextWindow: 100_000 }],
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
    }),
    pickDefaultEntry: () => ({ entryId: "mock", modelId: "mock-model" }),
    isThreadBusy: () => false,
    startThreadTurn: async () => ({ runId: randomUUID() }),
    enqueueThreadTurn: async () => ({ runId: randomUUID() }),
    archiveThread: async (tid: string) => {
      await retireBotRolloverThread({ db, bus }, tid);
    },
    runNativeCompact: async () => ({ ok: false }),
    summarizeHandoff: async () => "自动交接摘要：延续当前任务",
  } as never);
  return { dir, db, bus, events, store: transcriptStore, manager };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Wave 4A + 4B: Bot Lifecycle Guard, Reconciliation, HTTP Protection & Renderer UI", () => {
  it("1. enforces SQLite 8-table redline, rollover_retired column, and direct retirement on retire/rollover/oneshot with .jsonl preserved", async () => {
    const { dir, db, bus, store: transcriptStore, manager } = createIsolatedBotHarness("syn-w4-db-");

    // Schema version === 1 and strictly 8 tables
    expect(CURRENT_DB_SCHEMA_VERSION).toBe(1);
    expect(inspectDatabaseSchemaVersion(dir).version).toBe(1);
    const tables = (
      db.sql
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toEqual([
      "bots",
      "idempotency_requests",
      "notifications",
      "projects",
      "schedules",
      "threads",
      "toolbox_items",
      "touched_files",
    ]);
    expect(tables).toHaveLength(8);

    const threadCols = (db.sql.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    expect(threadCols).toContain("rollover_retired");

    const sysProj = db.createProject("mach-w4-test", "系统项目", dir, true);
    const persistBot = manager.create({
      name: "持续助手",
      mode: "persistent",
      entryId: "mock",
      modelId: "mock-model",
      recipeContent: "recipe",
    });

    // (a) Direct retireBotRolloverThread
    const tDirect = db.createThread(sysProj.projectId, "mock", "直接退休窗口", "mock-model", {
      originKind: "bot",
      originId: persistBot.botId,
      botId: persistBot.botId,
    });
    transcriptStore.append({
      itemId: "u-direct-1",
      threadId: tDirect.threadId,
      createdAt: new Date().toISOString(),
      type: "user",
      text: "保留的直接退休原文",
    });
    const retiredDirect = await retireBotRolloverThread({ db, bus }, tDirect.threadId);
    expect(retiredDirect?.archived).toBe(true);
    expect(retiredDirect?.rolloverRetired).toBe(true);
    expect(retiredDirect?.archiveBatchId ?? null).toBeNull();
    expect(transcriptStore.read(tDirect.threadId).map((i) => (i.type === "user" ? i.text : ""))).toContain(
      "保留的直接退休原文",
    );

    // (b) performBotRollover retires old window directly (archived=true, rolloverRetired=true, archiveBatchId=null)
    const tRoll = db.createThread(sysProj.projectId, "mock", "换窗前会话", "mock-model", {
      originKind: "bot",
      originId: persistBot.botId,
      botId: persistBot.botId,
    });
    transcriptStore.append({
      itemId: "u-roll-1",
      threadId: tRoll.threadId,
      createdAt: new Date().toISOString(),
      type: "user",
      text: "换窗前保留原文",
    });
    let nextCreatedFrom: string | null = null;
    const handoffFile = path.join(dir, "handoffs", `${persistBot.botId}-test.md`);
    await performBotRollover({
      bot: db.bot(persistBot.botId),
      thread: db.thread(tRoll.threadId),
      store: transcriptStore,
      handoffFile,
      getEntry: () => ({
        id: "mock",
        label: "Mock",
        command: "mock",
        installed: true,
        automationAllowed: true,
        models: [],
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      }),
      summarizeHandoff: async () => "交接重点：继续推进",
      retireThread: async (tid) => {
        await retireBotRolloverThread({ db, bus }, tid);
      },
      patchBot: (bid, vals) => {
        db.updateBot(bid, vals);
      },
      ensureIdleDoneEntry: () => {},
      createNextThread: async (oldId) => {
        nextCreatedFrom = oldId;
      },
      canWrite: () => true,
    });
    expect(nextCreatedFrom).toBe(tRoll.threadId);
    expect(fs.existsSync(handoffFile)).toBe(true);
    const retiredRoll = db.thread(tRoll.threadId);
    expect(retiredRoll.archived).toBe(true);
    expect(retiredRoll.rolloverRetired).toBe(true);
    expect(retiredRoll.archiveBatchId ?? null).toBeNull();
    expect(transcriptStore.read(tRoll.threadId).map((i) => (i.type === "user" ? i.text : ""))).toContain(
      "换窗前保留原文",
    );

    // (c) oneshot settlement retires old thread directly & preserves .jsonl
    const oneshotBot = manager.create({
      name: "单次执行助手",
      mode: "oneshot",
      entryId: "mock",
      modelId: "mock-model",
      recipeContent: "oneshot recipe",
    });
    const tOne = db.createThread(sysProj.projectId, "mock", "单次任务窗口", "mock-model", {
      originKind: "bot",
      originId: oneshotBot.botId,
      botId: oneshotBot.botId,
    });
    db.updateBot(oneshotBot.botId, { activeThreadId: tOne.threadId, status: "running" });
    transcriptStore.append({
      itemId: "u-one-1",
      threadId: tOne.threadId,
      createdAt: new Date().toISOString(),
      type: "user",
      text: "单次任务保留原文",
    });
    transcriptStore.append({
      itemId: "a-one-1",
      threadId: tOne.threadId,
      createdAt: new Date().toISOString(),
      type: "assistant",
      status: "completed",
      text: "单次任务已完成",
    });
    await manager.onThreadSettled(db.thread(tOne.threadId), "ok");
    const retiredOne = db.thread(tOne.threadId);
    expect(retiredOne.archived).toBe(true);
    expect(retiredOne.rolloverRetired).toBe(true);
    expect(retiredOne.archiveBatchId ?? null).toBeNull();
    expect(transcriptStore.read(tOne.threadId).map((i) => (i.type === "user" ? i.text : ""))).toContain(
      "单次任务保留原文",
    );
  });

  it("2. reconcileLegacyBotThreads idempotently retires historical rollovers & duplicate active threads without touching project batches or rooms", () => {
    const { dir, db, bus, manager } = createIsolatedBotHarness("syn-w4-reconcile-");
    const sysProj = db.createProject("mach-w4-test", "系统项目", dir, true);
    const userProj = db.createProject("mach-w4-test", "业务项目", path.join(os.tmpdir(), "biz-proj"), false);

    const activeBot = manager.create({
      name: "日常巡检",
      mode: "persistent",
      entryId: "mock",
      modelId: "mock-model",
      recipeContent: "recipe",
    });

    // Historical archived rollover threads (origin_kind='bot', archived=1, rollover_retired=0, archive_batch_id=NULL)
    const hist1 = db.createThread(sysProj.projectId, "mock", "历史换窗1", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    const hist2 = db.createThread(sysProj.projectId, "mock", "历史换窗2", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    db.sql
      .prepare("UPDATE threads SET archived=1, rollover_retired=0, archive_batch_id=NULL WHERE thread_id IN (?, ?)")
      .run(hist1.threadId, hist2.threadId);

    // Project cascade archived thread (archive_batch_id='batch-1') must remain untouched
    const cascadeArchived = db.createThread(userProj.projectId, "mock", "项目级联归档线程", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    db.sql
      .prepare("UPDATE threads SET archived=1, rollover_retired=0, archive_batch_id='batch-1' WHERE thread_id=?")
      .run(cascadeArchived.threadId);

    // 3 non-archived active threads for the same botId (1 is active_thread_id, 2 duplicates)
    const tKeep = db.createThread(sysProj.projectId, "mock", "当前活跃窗口", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    const tDup1 = db.createThread(sysProj.projectId, "mock", "重复活跃1", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    const tDup2 = db.createThread(sysProj.projectId, "mock", "重复活跃2", "mock-model", {
      originKind: "bot",
      originId: activeBot.botId,
      botId: activeBot.botId,
    });
    db.updateBot(activeBot.botId, { activeThreadId: tKeep.threadId });

    // Discussion room thread (origin_kind='room') must remain untouched
    const roomThread = db.createThread(sysProj.projectId, "mock", "讨论组子频道", "mock-model", {
      originKind: "room",
      originId: "room-1",
      botId: activeBot.botId,
    });

    const first = reconcileLegacyBotThreads(db, manager, bus);
    expect(first).toEqual({
      retiredHistoricalArchivedCount: 2,
      retiredDuplicateActiveCount: 2,
    });

    expect(db.thread(hist1.threadId)).toMatchObject({ archived: true, rolloverRetired: true });
    expect(db.thread(hist2.threadId)).toMatchObject({ archived: true, rolloverRetired: true });

    expect(db.thread(tKeep.threadId)).toMatchObject({ archived: false, rolloverRetired: false });
    expect(db.thread(tDup1.threadId)).toMatchObject({ archived: true, rolloverRetired: true });
    expect(db.thread(tDup2.threadId)).toMatchObject({ archived: true, rolloverRetired: true });
    expect(db.thread(tDup1.threadId).archiveBatchId ?? null).toBeNull();
    expect(db.thread(tDup2.threadId).archiveBatchId ?? null).toBeNull();

    // Project cascade & room thread preserved intact
    expect(db.thread(cascadeArchived.threadId)).toMatchObject({
      archived: true,
      rolloverRetired: false,
      archiveBatchId: "batch-1",
    });
    expect(db.thread(roomThread.threadId)).toMatchObject({
      archived: false,
      rolloverRetired: false,
      originKind: "room",
    });

    // Second run is strictly idempotent
    const second = reconcileLegacyBotThreads(db, manager, bus);
    expect(second).toEqual({
      retiredHistoricalArchivedCount: 0,
      retiredDuplicateActiveCount: 0,
    });
  });

  it("3. reconcileOrphanedProjectAssistant recovers exact AI电商带货 orphan 10-thread chain idempotently with all .jsonl preserved", () => {
    const { dir, db, bus, store: transcriptStore, manager } = createIsolatedBotHarness("syn-w4-ecom-clone-");
    const projectId = "1cf7c55c-eb45-44e4-908f-090848888f08";
    const orphanOriginId = "5fbafce0-6e60-48b6-80fa-8428a5284d2b";
    const projectCwd = path.join(dir, "ai-ecommerce-repo");
    fs.mkdirSync(projectCwd, { recursive: true });
    const createdIso = "2026-12-20T08:00:00.000Z";

    // Insert exact project row with no project assistant bot
    db.sql
      .prepare(
        "INSERT INTO projects(project_id, machine_id, name, cwd, is_system, archive_state, created_at, updated_at) VALUES (?,?,?,?,0,'active',?,?)",
      )
      .run(projectId, "mach-w4-test", "AI电商带货", projectCwd, createdIso, createdIso);

    // Build 10 chained orphan threads (origin_kind='bot', origin_id=orphanOriginId, bot_id=NULL) + real .jsonl files
    const threadIds: string[] = [];
    let prevId: string | null = null;
    for (let i = 1; i <= 10; i++) {
      const tid = `ecom-orphan-thread-${String(i).padStart(2, "0")}`;
      const ts = new Date(Date.parse("2026-12-21T00:00:00.000Z") + i * 3600_000).toISOString();
      const archivedFlag = i < 10 ? 1 : 0;
      db.sql
        .prepare(
          `INSERT INTO threads(
            thread_id, project_id, title, entry_id, model_id, status, archived, rollover_retired,
            origin_kind, origin_id, bot_id, previous_thread_id, last_activity_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,'idle',?,0,'bot',?,NULL,?,?,?,?)`,
        )
        .run(tid, projectId, `AI电商带货 窗口 #${i}`, "mock", "mock-model", archivedFlag, orphanOriginId, prevId, ts, ts, ts);

      transcriptStore.append({
        itemId: `u-ecom-${i}`,
        threadId: tid,
        createdAt: ts,
        type: "user",
        text: `AI电商带货历史记录第 ${i} 窗`,
      });
      transcriptStore.append({
        itemId: `a-ecom-${i}`,
        threadId: tid,
        createdAt: ts,
        type: "assistant",
        status: "completed",
        text: `AI电商带货回复第 ${i} 窗`,
      });

      threadIds.push(tid);
      prevId = tid;
    }

    const latestId = threadIds[9]!;
    const earlierIds = threadIds.slice(0, 9);

    const res = reconcileOrphanedProjectAssistant(db, manager, projectId, { bus });
    expect(res.reconciled).toBe(true);
    expect(res.bot).toBeTruthy();
    expect(res.botId).toBeTruthy();
    expect(res.bot?.projectId).toBe(projectId);
    expect(res.activeThreadId).toBe(latestId);
    expect(res.bot?.activeThreadId).toBe(latestId);
    expect(res.retiredThreadIds).toHaveLength(9);
    expect(new Set(res.retiredThreadIds)).toEqual(new Set(earlierIds));

    // Restored assistant recipe carries PROJECT_ASSISTANT_RECIPE_MARKER
    const recipeText = fs.readFileSync(res.bot!.recipeFile, "utf8");
    expect(recipeText).toContain(PROJECT_ASSISTANT_RECIPE_MARKER);

    // Latest chain head is active & attached; earlier 9 are archived + rolloverRetired
    const head = db.thread(latestId);
    expect(head.archived).toBe(false);
    expect(head.rolloverRetired).toBe(false);
    expect(head.botId).toBe(res.botId);

    for (const oldTid of earlierIds) {
      const old = db.thread(oldTid);
      expect(old.archived).toBe(true);
      expect(old.rolloverRetired).toBe(true);
      expect(old.archiveBatchId ?? null).toBeNull();
    }

    // All 10 .jsonl transcripts stay intact & readable
    for (let i = 0; i < 10; i++) {
      const items = transcriptStore.read(threadIds[i]!);
      expect(items.map((x) => (x.type === "user" ? x.text : ""))).toContain(`AI电商带货历史记录第 ${i + 1} 窗`);
      expect(items.map((x) => (x.type === "assistant" ? x.text : ""))).toContain(`AI电商带货回复第 ${i + 1} 窗`);
    }

    // Second invocation is idempotent and does not duplicate the project assistant
    const res2 = reconcileOrphanedProjectAssistant(db, manager, projectId, { bus });
    expect(res2.reconciled).toBe(false);
    expect(res2.botId).toBe(res.botId);
    expect(res2.activeThreadId).toBe(latestId);
    expect(res2.retiredThreadIds).toEqual([]);
    expect(manager.list().filter((b) => b.projectId === projectId && !b.archived)).toHaveLength(1);
  });

  it("4. enforces real Kernel HTTP 409 guards on bot threads/bots and prevents unarchiveProjectCascade from reviving rollover_retired threads", async () => {
    const authToken = "w4-bot-http-guard-token";
    const fx = await fixture({ authToken });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    // Create a non-system project via HTTP (auto-creates its project assistant)
    const projCwd = path.join(fx.root, "proj-http-guard");
    fs.mkdirSync(projCwd, { recursive: true });
    const createProjRes = await req("/api/projects", "POST", {
      name: "HTTP守护测试项目",
      cwd: projCwd,
    });
    expect(createProjRes.status).toBe(200);
    const projectId = String(createProjRes.json.projectId);

    // Create a project assistant bound to the non-system project via HTTP (fixture uses mock entry)
    const projectBotRes = await req("/api/bots", "POST", {
      name: "HTTP守护测试项目 · 项目助手",
      mode: "persistent",
      projectId,
      entryId: "mock",
      recipeContent: `- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n项目助手配方`,
    });
    expect(projectBotRes.status).toBe(200);
    const projectBot = projectBotRes.json as unknown as BotRecord;
    expect(projectBot.botId).toBeTruthy();

    // Create a standalone user custom bot via HTTP
    const customBotRes = await req("/api/bots", "POST", {
      name: "自定义临时助手",
      mode: "persistent",
      entryId: "mock",
      recipeContent: "custom recipe",
    });
    expect(customBotRes.status).toBe(200);
    const customBotId = String(customBotRes.json.botId);

    // Seed normal thread, active bot thread, degraded bot thread (origin_kind='bot', bot_id=NULL),
    // retired rollover thread, and custom bot's active thread directly via isolated IndexDb
    const inspectDb = new IndexDb(fx.dataDir);
    onTestFinished(() => inspectDb.sql.close());

    const normalThread = inspectDb.createThread(projectId, "mock", "普通对话", "dynamic");
    const activeBotThread = inspectDb.createThread(projectId, "mock", "项目助手活跃窗", "dynamic", {
      originKind: "bot",
      originId: projectBot.botId,
      botId: projectBot.botId,
    });
    inspectDb.updateBot(projectBot.botId, { activeThreadId: activeBotThread.threadId });

    const degradedBotThread = inspectDb.createThread(projectId, "mock", "退化历史助手窗", "dynamic", {
      originKind: "bot",
      originId: "deleted-bot-id",
    });

    const retiredBotThread = inspectDb.createThread(projectId, "mock", "已退休换窗", "dynamic", {
      originKind: "bot",
      originId: projectBot.botId,
      botId: projectBot.botId,
    });
    inspectDb.update(retiredBotThread.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });

    const sysProj = inspectDb.projects().find((p) => p.isSystem)!;
    const customBotThread = inspectDb.createThread(sysProj.projectId, "mock", "自定义助手窗口", "dynamic", {
      originKind: "bot",
      originId: customBotId,
      botId: customBotId,
    });
    inspectDb.updateBot(customBotId, { activeThreadId: customBotThread.threadId });

    // (a) DELETE /api/threads/:id -> 409 for active bot thread AND degraded historical bot thread
    const delActiveBotThread = await req(`/api/threads/${encodeURIComponent(activeBotThread.threadId)}`, "DELETE");
    expect(delActiveBotThread.status).toBe(409);
    expect(String(delActiveBotThread.json.error ?? "")).toContain(BOT_THREAD_DELETE_FORBIDDEN_MESSAGE);

    const delDegraded = await req(`/api/threads/${encodeURIComponent(degradedBotThread.threadId)}`, "DELETE");
    expect(delDegraded.status).toBe(409);
    expect(String(delDegraded.json.error ?? "")).toContain(BOT_THREAD_DELETE_FORBIDDEN_MESSAGE);

    // (b) PATCH /api/threads/:id { archived: true/false } -> 409 for bot threads AND rollover_retired=1 threads
    const archiveBotThread = await req(`/api/threads/${encodeURIComponent(activeBotThread.threadId)}`, "PATCH", {
      archived: true,
    });
    expect(archiveBotThread.status).toBe(409);
    expect(String(archiveBotThread.json.error ?? "")).toContain(BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);

    const archiveDegraded = await req(`/api/threads/${encodeURIComponent(degradedBotThread.threadId)}`, "PATCH", {
      archived: true,
    });
    expect(archiveDegraded.status).toBe(409);
    expect(String(archiveDegraded.json.error ?? "")).toContain(BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);

    const unarchiveRetired = await req(`/api/threads/${encodeURIComponent(retiredBotThread.threadId)}`, "PATCH", {
      archived: false,
    });
    expect(unarchiveRetired.status).toBe(409);
    expect(String(unarchiveRetired.json.error ?? "")).toContain(BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);

    // Seed built-in master-assistant row so DELETE /api/bots/master-assistant hits the 409 guard rather than 404
    const masterTs = new Date().toISOString();
    const masterRecipeFile = path.join(fx.dataDir, "bots", "recipes", `${MASTER_ASSISTANT_BOT_ID}.md`);
    fs.mkdirSync(path.dirname(masterRecipeFile), { recursive: true });
    fs.writeFileSync(masterRecipeFile, "# 总控助理\n", "utf8");
    inspectDb.sql
      .prepare(
        `INSERT OR REPLACE INTO bots(
          bot_id, name, entry_id, model_id, mode, recipe_file, allowed_commands_json,
          max_native_compacts, native_compact_count, compact_trigger_ratio,
          post_compact_rollover_ratio, fallback_rollover_ratio, status, archived,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,'[]',2,0,0.35,0.35,0.35,'idle',0,?,?)`,
      )
      .run(MASTER_ASSISTANT_BOT_ID, "总控助理", "mock", "dynamic", "persistent", masterRecipeFile, masterTs, masterTs);

    // (c) DELETE /api/bots/:id -> 409 for master-assistant & project assistant; 200 for custom standalone bot
    const delMaster = await req(`/api/bots/${encodeURIComponent(MASTER_ASSISTANT_BOT_ID)}`, "DELETE");
    expect(delMaster.status).toBe(409);
    expect(String(delMaster.json.error ?? "")).toContain(PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE);

    const delProjectBot = await req(`/api/bots/${encodeURIComponent(projectBot!.botId)}`, "DELETE");
    expect(delProjectBot.status).toBe(409);
    expect(String(delProjectBot.json.error ?? "")).toContain(PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE);

    const delCustomBot = await req(`/api/bots/${encodeURIComponent(customBotId)}`, "DELETE");
    expect(delCustomBot.status).toBe(200);
    const customThreadAfterDelete = inspectDb.thread(customBotThread.threadId);
    expect(customThreadAfterDelete.botId).toBeNull();
    expect(customThreadAfterDelete.archived).toBe(true);
    expect(customThreadAfterDelete.rolloverRetired).toBe(true);
    expect(customThreadAfterDelete.archiveBatchId ?? null).toBeNull();

    // (d) archiveProjectCascade + unarchiveProjectCascade via HTTP PATCH /api/projects/:id
    // Active threads archive/unarchive cleanly, while rollover_retired=1 thread NEVER revives (even if stamped with batchId)
    const archProj = await req(`/api/projects/${encodeURIComponent(projectId)}`, "PATCH", { archived: true });
    expect(archProj.status).toBe(200);
    const projRowAfterArch = inspectDb.project(projectId);
    expect(projRowAfterArch.archiveState).toBe("archived");
    const batchId = projRowAfterArch.archiveBatchId;
    expect(batchId).toBeTruthy();
    expect(inspectDb.thread(normalThread.threadId).archived).toBe(true);
    expect(inspectDb.thread(activeBotThread.threadId).archived).toBe(true);
    expect(inspectDb.bot(projectBot!.botId).archived).toBe(true);

    // Even if a rollover_retired=1 row somehow shares the project's archive_batch_id, unarchive MUST NOT revive it
    inspectDb.sql
      .prepare("UPDATE threads SET archive_batch_id=? WHERE thread_id=?")
      .run(batchId ?? null, retiredBotThread.threadId);

    const unarchProj = await req(`/api/projects/${encodeURIComponent(projectId)}`, "PATCH", { archived: false });
    expect(unarchProj.status).toBe(200);
    expect(inspectDb.project(projectId).archiveState).toBe("active");
    expect(inspectDb.thread(normalThread.threadId).archived).toBe(false);
    expect(inspectDb.thread(activeBotThread.threadId).archived).toBe(false);
    expect(inspectDb.bot(projectBot!.botId).archived).toBe(false);

    const retiredAfterUnarchive = inspectDb.thread(retiredBotThread.threadId);
    expect(retiredAfterUnarchive.archived).toBe(true);
    expect(retiredAfterUnarchive.rolloverRetired).toBe(true);
  }, 25000);

  describe("5. Frontend W4-A + W4-B components (ArchivedView, SidebarProjectBotRow, SidebarSections, SidebarThreadMenu, BotSidebarPane, BotsDirectoryView)", () => {
    let host: HTMLDivElement;
    let root: Root;
    let prevNodes: ReturnType<typeof store.useWorkbench.getState>["nodes"];

    const nowIso = new Date().toISOString();
    const olderIso = new Date(Date.now() - 3600_000).toISOString();

    const makeBot = (overrides: Partial<BotRecord> & { botId: string; name: string }): BotRecord => ({
      entryId: "agy",
      modelId: "gemini-4-hydrogen-high",
      mode: "persistent",
      recipeFile: "recipe.md",
      allowedCommands: [],
      maxNativeCompacts: 2,
      nativeCompactCount: 0,
      compactTriggerRatio: 0.35,
      postCompactRolloverRatio: 0.35,
      fallbackRolloverRatio: 0.35,
      status: "idle",
      createdAt: olderIso,
      updatedAt: nowIso,
      ...overrides,
    });

    const makeThread = (overrides: Partial<ThreadRecord> & { threadId: string; title: string }): ThreadRecord => ({
      projectId: "p-active",
      entryId: "agy",
      modelId: "gemini-4-hydrogen-high",
      originKind: "user",
      status: "idle",
      archived: false,
      rolloverRetired: false,
      queuedCount: 0,
      createdAt: olderIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      ...overrides,
    });

    const makeNode = (
      nodeId: string,
      label: string,
      osKind: "wsl" | "mac" | "linux",
      extra: Partial<ReturnType<typeof KernelSnapshot.parse>>,
    ): store.NodeView => ({
      config: { nodeId, label, baseUrl: "http://127.0.0.1:9", isLocal: nodeId === "n-wsl", token: "tok" },
      status: "online",
      snapshot: KernelSnapshot.parse({
        epoch: "e-w4",
        seq: 1,
        machine: { machineId: nodeId, displayName: label, hostname: nodeId, osKind },
        entries: [
          {
            id: "agy",
            label: "AGY",
            command: "agy",
            installed: true,
            automationAllowed: true,
            capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
            models: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen" }],
          },
        ],
        projects: [
          {
            projectId: "p-sys",
            machineId: nodeId,
            name: "系统项目",
            cwd: "/tmp/sys",
            isSystem: true,
            archived: false,
            createdAt: olderIso,
            updatedAt: nowIso,
          },
          {
            projectId: "p-active",
            machineId: nodeId,
            name: "核心项目",
            cwd: "/tmp/core-repo",
            isSystem: false,
            archived: false,
            createdAt: olderIso,
            updatedAt: nowIso,
          },
          {
            projectId: "p-archived",
            machineId: nodeId,
            name: "已归档项目",
            cwd: "/tmp/archived-repo",
            isSystem: false,
            archived: true,
            createdAt: olderIso,
            updatedAt: nowIso,
          },
        ],
        pendingApprovals: [],
        touchedFilesByThread: {},
        threads: [],
        bots: [],
        schedules: [],
        ...extra,
      }),
    });

    const renderEl = async (el: ReactNode) => {
      await act(async () => {
        root.render(el);
      });
    };

    beforeEach(() => {
      ensureTestStorage();
      localStorage.clear();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.spyOn(roomsClient, "listRooms").mockResolvedValue([]);
      vi.spyOn(roomsStore, "refreshAllNodesRooms").mockImplementation(() => {});
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      prevNodes = store.useWorkbench.getState().nodes;
    });

    afterEach(async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      await act(async () => {
        store.useWorkbench.setState({ nodes: prevNodes, selected: undefined, draftBotChat: undefined });
      });
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it("5a. ArchivedView strictly hides rolloverRetired and bot-owned threads (including degraded botId=null)", async () => {
      const node = makeNode("n-wsl", "台式机 · WSL", "wsl", {
        threads: [
          makeThread({ threadId: "t-normal-arch", title: "正常归档普通对话", archived: true }),
          makeThread({ threadId: "t-retired", title: "已退休换窗记录", archived: true, rolloverRetired: true }),
          makeThread({ threadId: "t-bot-bound", title: "带botId的助手归档窗", archived: true, originKind: "bot", botId: "b-1" }),
          makeThread({ threadId: "t-bot-degraded", title: "退化botId为空的助手窗", archived: true, originKind: "bot", botId: null }),
        ],
      });
      store.useWorkbench.setState({ nodes: { "n-wsl": node } });

      await renderEl(h(ArchivedView, { openThread: vi.fn() }));
      expect(host.textContent).toContain("正常归档普通对话");
      expect(host.textContent).not.toContain("已退休换窗记录");
      expect(host.textContent).not.toContain("带botId的助手归档窗");
      expect(host.textContent).not.toContain("退化botId为空的助手窗");
    });

    it("5b. dedupeActiveBotThreads filters retired/archived-bot threads and keeps only activeThreadId per botId", () => {
      const bActive = makeBot({ botId: "b-live", name: "活跃助手", activeThreadId: "t-winner" });
      const bArchived = makeBot({ botId: "b-arch", name: "归档助手", archived: true, activeThreadId: "t-arch-bot" });
      const threads = [
        makeThread({ threadId: "t-user", title: "普通对话", lastActivityAt: nowIso }),
        makeThread({ threadId: "t-retired", title: "已退休", botId: "b-live", originKind: "bot", rolloverRetired: true, lastActivityAt: nowIso }),
        makeThread({ threadId: "t-dup-newer", title: "重复但非active", botId: "b-live", originKind: "bot", lastActivityAt: "2026-12-26T12:00:00.000Z" }),
        makeThread({ threadId: "t-winner", title: "唯一现役窗", botId: "b-live", originKind: "bot", lastActivityAt: "2026-12-26T10:00:00.000Z" }),
        makeThread({ threadId: "t-arch-bot", title: "归档助手线程", botId: "b-arch", originKind: "bot", lastActivityAt: nowIso }),
      ];

      const deduped = dedupeActiveBotThreads(threads, [bActive, bArchived]);
      expect(deduped.map((t) => t.threadId)).toEqual(["t-user", "t-winner"]);
    });

    it("5c. SidebarThreadRow & SidebarThreadContextMenu hide archive/delete actions for degraded bot thread (originKind='bot', botId=null)", async () => {
      const chatActiveStore: ChatActiveStore = {
        get: () => true,
        set: () => {},
        subscribe: () => () => {},
      };
      const degradedThread: SidebarThreadRecord = {
        ...makeThread({
          threadId: "t-degraded",
          title: "历史退化助手对话",
          originKind: "bot",
          botId: null,
        }),
      };
      const normalThread: SidebarThreadRecord = {
        ...makeThread({
          threadId: "t-normal",
          title: "普通用户对话",
          originKind: "user",
          botId: null,
        }),
      };

      // Hovering degraded bot row must not show archive button
      await renderEl(
        h(SidebarThreadRow, {
          nodeId: "n-wsl",
          nodeOnline: true,
          t: degradedThread,
          chatActiveStore,
          isUnread: false,
          isRenaming: false,
          renameValue: "",
          hasPendingApproval: false,
          minuteNow: Date.now(),
          renameInputRef: { current: null },
          submittingRenameRef: { current: false },
          onOpen: vi.fn(),
          onArchive: vi.fn(),
          onBeginRename: vi.fn(),
          onRenameChange: vi.fn(),
          onCommitRename: vi.fn(),
          onCancelRename: vi.fn(),
        }),
      );
      const rowWrapper = host.querySelector(".group\\/row")!;
      await act(async () => {
        rowWrapper.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expect(host.querySelector('button[aria-label="归档对话"]')).toBeNull();

      // Context menu for degraded bot thread (canDeleteThread = !isBotOwnedThread(t) -> false) renders neither 归档 nor 删除
      await renderEl(
        h(SidebarThreadContextMenu, {
          contextMenu: { nodeId: "n-wsl", thread: degradedThread, x: 20, y: 20 },
          menuOnline: true,
          menuUnread: false,
          canDeleteThread: false,
          onClose: vi.fn(),
          onBeginRename: vi.fn(),
          onToggleFavorite: vi.fn(),
          onTogglePin: vi.fn(),
          onToggleUnread: vi.fn(),
          onCopyThreadId: vi.fn(async () => {}),
          onArchive: vi.fn(),
          onDelete: vi.fn(),
        }),
      );
      const degradedMenuTexts = [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
      expect(degradedMenuTexts.some((t) => t === "归档")).toBe(false);
      expect(degradedMenuTexts.some((t) => t?.startsWith("删除"))).toBe(false);

      // Contrast: normal user thread context menu DOES render 归档 & 删除
      await renderEl(
        h(SidebarThreadContextMenu, {
          contextMenu: { nodeId: "n-wsl", thread: normalThread, x: 20, y: 20 },
          menuOnline: true,
          menuUnread: false,
          canDeleteThread: true,
          onClose: vi.fn(),
          onBeginRename: vi.fn(),
          onToggleFavorite: vi.fn(),
          onTogglePin: vi.fn(),
          onToggleUnread: vi.fn(),
          onCopyThreadId: vi.fn(async () => {}),
          onArchive: vi.fn(),
          onDelete: vi.fn(),
        }),
      );
      const normalMenuTexts = [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
      expect(normalMenuTexts).toContain("归档");
      expect(normalMenuTexts.some((t) => t?.startsWith("删除"))).toBe(true);
    });

    it("5d. BotSidebarPane & BotsDirectoryView enforce W4-B grouping, device-badge gating, noise removal, hidden archived bots, and protected delete rules", async () => {
      const wslNode = makeNode("n-wsl", "台式机 · WSL", "wsl", {
        bots: [
          makeBot({ botId: MASTER_ASSISTANT_BOT_ID, name: "总控助理", mode: "persistent", activeThreadId: "t-master" }),
          makeBot({ botId: "b-custom", name: "自建日报助手", mode: "oneshot", activeThreadId: "t-custom" }),
          makeBot({
            botId: "b-proj-wsl",
            name: "核心项目 · 项目助手",
            projectId: "p-active",
            isProjectAssistant: true,
            activeThreadId: "t-proj-wsl",
          }),
          makeBot({ botId: "b-archived-self", name: "已归档隐藏助手", archived: true }),
          makeBot({
            botId: "b-archived-proj",
            name: "已归档项目的助手",
            projectId: "p-archived",
            isProjectAssistant: true,
          }),
        ],
        threads: [
          makeThread({ threadId: "t-master", projectId: "p-sys", title: "晨报跟踪记录", originKind: "bot", botId: MASTER_ASSISTANT_BOT_ID }),
          makeThread({ threadId: "t-custom", projectId: "p-sys", title: "新对话", originKind: "bot", botId: "b-custom" }),
          makeThread({ threadId: "t-proj-wsl", projectId: "p-active", title: "核心项目 · 项目助手", originKind: "bot", botId: "b-proj-wsl" }),
        ],
      });

      const macNode = makeNode("n-mac", "笔记本 · Mac", "mac", {
        bots: [
          makeBot({ botId: "b-mac-custom", name: "Mac 灵感助手", mode: "persistent" }),
        ],
      });

      store.useWorkbench.setState({ nodes: { "n-wsl": wslNode, "n-mac": macNode } });

      // 1) BotSidebarPane under "全部" with multi-machine data
      await renderEl(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }));

      const coreGroup = host.querySelector('[data-testid="bot-sidebar-group-core"]')!;
      const projectGroup = host.querySelector('[data-testid="bot-sidebar-group-project"]')!;
      expect(coreGroup).toBeTruthy();
      expect(projectGroup).toBeTruthy();
      expect(coreGroup.textContent).toContain("核心与自定义助手");
      expect(coreGroup.textContent).toContain("总控助理");
      expect(coreGroup.textContent).toContain("自建日报助手");
      expect(coreGroup.textContent).toContain("Mac 灵感助手");
      expect(projectGroup.textContent).toContain("项目助手");
      expect(projectGroup.textContent).toContain("核心项目 · 项目助手");

      // Hidden archived bots & bots under archived projects
      expect(host.textContent).not.toContain("已归档隐藏助手");
      expect(host.textContent).not.toContain("已归档项目的助手");

      // Multi-machine under "全部" shows compact short labels (WSL / Mac)
      expect(host.querySelector(`[data-bot-row="${MASTER_ASSISTANT_BOT_ID}"] [data-bot-row-meta]`)?.textContent).toContain("WSL");
      expect(host.querySelector('[data-bot-row="b-mac-custom"] [data-bot-row-meta]')?.textContent).toContain("Mac");

      // Zero noise tags ("持续" / "单次") and zero legacy copy ("最近对话：" / "持续记忆上下文")
      expect(host.textContent).not.toContain("最近对话：");
      expect(host.textContent).not.toContain("持续记忆上下文");
      expect(host.querySelector('[data-bot-row="b-custom"] [data-bot-row-meta]')?.textContent).not.toContain("单次");
      expect(host.querySelector(`[data-bot-row="${MASTER_ASSISTANT_BOT_ID}"] [data-bot-row-meta]`)?.textContent).not.toContain("持续");

      // Protected bots have ZERO delete button; user-created custom bot retains delete button
      expect(host.querySelector('[aria-label="删除助手 总控助理"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 核心项目 · 项目助手"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 自建日报助手"]')).toBeTruthy();

      // Switch filter to single machine ("WSL") -> ZERO device badges!
      const wslBtn = [...host.querySelectorAll('[data-testid="bot-sidebar-node-filter"] button')].find(
        (b) => b.textContent === "WSL",
      ) as HTMLButtonElement;
      await act(async () => {
        wslBtn.click();
      });
      expect(host.querySelector(`[data-bot-row="${MASTER_ASSISTANT_BOT_ID}"] [data-bot-row-meta]`)?.textContent).not.toContain("WSL");
      expect(host.querySelector('[data-bot-row="b-mac-custom"]')).toBeNull();

      // 2) BotsDirectoryView mirrors identical W4-B rules
      await renderEl(h(BotsDirectoryView, { onSelectBot: vi.fn() }));
      const dirCore = host.querySelector('[data-testid="bots-view-group-core"]')!;
      const dirProj = host.querySelector('[data-testid="bots-view-group-project"]')!;
      expect(dirCore.textContent).toContain("核心与自定义助手");
      expect(dirCore.textContent).toContain("总控助理");
      expect(dirCore.textContent).toContain("自建日报助手");
      expect(dirProj.textContent).toContain("项目助手");
      expect(dirProj.textContent).toContain("核心项目 · 项目助手");
      expect(host.textContent).not.toContain("已归档隐藏助手");
      expect(host.textContent).not.toContain("已归档项目的助手");
      expect(host.textContent).not.toContain("最近对话：");
      expect(host.textContent).not.toContain("持续记忆上下文");

      // Multi-machine compact badges under "全部"
      const rows = [...host.querySelectorAll('[data-testid="bots-view-row"]')];
      const masterDirRow = rows.find((r) => r.textContent?.includes("总控助理"))!;
      const macDirRow = rows.find((r) => r.textContent?.includes("Mac 灵感助手"))!;
      expect(masterDirRow.textContent).toContain("WSL");
      expect(macDirRow.textContent).toContain("Mac");

      // Protected bots have ZERO delete button in BotsDirectoryView; custom bot keeps delete button
      expect(host.querySelector('[aria-label="删除助手 总控助理"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 核心项目 · 项目助手"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 自建日报助手"]')).toBeTruthy();

      // Single-machine filter in BotsDirectoryView hides device badge
      const dirWslBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "WSL") as HTMLButtonElement;
      await act(async () => {
        dirWslBtn.click();
      });
      const masterAfterFilter = [...host.querySelectorAll('[data-testid="bots-view-row"]')].find((r) =>
        r.textContent?.includes("总控助理"),
      )!;
      expect(masterAfterFilter.textContent).not.toContain("WSL");
    });

    it("5e. P2-01 UI: recipe-marker-only protected bot (isProtected=true without projectId) hides delete button in both BotSidebarPane and BotsDirectoryView", async () => {
      const wslNode = makeNode("n-wsl", "台式机 · WSL", "wsl", {
        bots: [
          makeBot({
            botId: "b-recipe-protected",
            name: "配方受保护助手",
            isProjectAssistant: false,
            isProtected: true,
          }),
          makeBot({
            botId: "b-normal-custom",
            name: "普通可删助手",
            isProjectAssistant: false,
            isProtected: false,
          }),
        ],
      });
      store.useWorkbench.setState({ nodes: { "n-wsl": wslNode } });

      // BotSidebarPane hides delete button for recipe-protected bot while keeping it for normal custom bot
      await renderEl(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }));
      expect(host.querySelector('[data-bot-row="b-recipe-protected"]')).toBeTruthy();
      expect(host.querySelector('[aria-label="删除助手 配方受保护助手"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 普通可删助手"]')).toBeTruthy();

      // BotsDirectoryView also hides delete button for recipe-protected bot
      await renderEl(h(BotsDirectoryView, { onSelectBot: vi.fn() }));
      expect(host.textContent).toContain("配方受保护助手");
      expect(host.querySelector('[aria-label="删除助手 配方受保护助手"]')).toBeNull();
      expect(host.querySelector('[aria-label="删除助手 普通可删助手"]')).toBeTruthy();
    });
  });

  it("6. P1-08: manual project-assistant handoff retires old window immediately, audit undo blocks deleting managed child (409), and title-rename undo after /reset never revives retired window", async () => {
    const authToken = "w4-p108-handoff-token";
    const fx = await fixture({ authToken });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    const projCwd = path.join(fx.root, "proj-p108");
    fs.mkdirSync(projCwd, { recursive: true });
    const projRes = await req("/api/projects", "POST", { name: "交接护栏项目", cwd: projCwd });
    expect(projRes.status).toBe(200);
    const projectId = String(projRes.json.projectId);

    const botRes = await req("/api/bots", "POST", {
      name: "交接护栏项目 · 项目助手",
      mode: "persistent",
      projectId,
      entryId: "mock",
      recipeContent: `- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n项目助手配方`,
    });
    expect(botRes.status).toBe(200);
    const botId = String(botRes.json.botId);

    const inspectDb = new IndexDb(fx.dataDir);
    onTestFinished(() => inspectDb.sql.close());

    const t1 = inspectDb.createThread(projectId, "mock", "项目助手首窗", "dynamic", {
      originKind: "bot",
      originId: botId,
      botId,
    });
    inspectDb.updateBot(botId, { activeThreadId: t1.threadId });

    // 1) Manual handoff with autoSendFirstMessage: false -> old window t1 retired immediately (archived=true, rolloverRetired=true)
    const handoffRes = await req(`/api/threads/${encodeURIComponent(t1.threadId)}/handoff`, "POST", {
      agentId: "mock",
      autoSendFirstMessage: false,
    });
    expect(handoffRes.status).toBe(200);
    const t2Id = String(handoffRes.json.threadId);
    expect(t2Id).toBeTruthy();
    expect(t2Id).not.toBe(t1.threadId);

    const t1AfterHandoff = inspectDb.thread(t1.threadId);
    expect(t1AfterHandoff.archived).toBe(true);
    expect(t1AfterHandoff.rolloverRetired).toBe(true);
    expect(t1AfterHandoff.archiveBatchId ?? null).toBeNull();
    expect(inspectDb.bot(botId).activeThreadId).toBe(t2Id);

    // 2) Audit undo of conversation-child MUST NOT delete managed bot thread t2 (returns 409)
    const handoffAuditId = (handoffRes.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(handoffAuditId).toBeTruthy();
    const undoHandoff = await req(`/api/audit/${encodeURIComponent(handoffAuditId!)}/undo`, "POST", {});
    expect(undoHandoff.status).toBe(409);
    expect(String(undoHandoff.json.error ?? "")).toContain(BOT_THREAD_DELETE_FORBIDDEN_MESSAGE);
    expect(inspectDb.thread(t2Id).threadId).toBe(t2Id);

    // 3) Rename bot thread t2 -> /reset retires t2 -> audit undo restores title ONLY, NEVER revives retired t2
    const originalTitle = inspectDb.thread(t2Id).title;
    const renameRes = await req(`/api/threads/${encodeURIComponent(t2Id)}`, "PATCH", {
      title: "临时改名标题",
    });
    expect(renameRes.status).toBe(200);
    const renameAuditId = (renameRes.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(renameAuditId).toBeTruthy();
    expect(inspectDb.thread(t2Id).title).toBe("临时改名标题");

    const resetRes = await req(`/api/bots/${encodeURIComponent(botId)}/reset`, "POST", {
      clearPrevious: false,
    });
    expect(resetRes.status).toBe(200);
    expect(inspectDb.thread(t2Id)).toMatchObject({ archived: true, rolloverRetired: true });

    const undoRename = await req(`/api/audit/${encodeURIComponent(renameAuditId!)}/undo`, "POST", {});
    expect(undoRename.status).toBe(200);
    const t2AfterUndo = inspectDb.thread(t2Id);
    expect(t2AfterUndo.title).toBe(originalTitle);
    expect(t2AfterUndo.archived).toBe(true);
    expect(t2AfterUndo.rolloverRetired).toBe(true);
  }, 25000);

  it("7. P1-09: deleting custom bot preserves room seat thread intact, retires active primary thread, and trash restore re-attaches ONLY former active primary thread", async () => {
    const authToken = "w4-p109-trash-token";
    const fx = await fixture({ authToken });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    const botRes = await req("/api/bots", "POST", {
      name: "可恢复普通助手",
      mode: "persistent",
      entryId: "mock",
      recipeContent: "custom standalone recipe",
    });
    expect(botRes.status).toBe(200);
    const botId = String(botRes.json.botId);

    const inspectDb = new IndexDb(fx.dataDir);
    onTestFinished(() => inspectDb.sql.close());
    const sysProj = inspectDb.projects().find((p) => p.isSystem)!;

    // Seed: earlier retired primary thread + active primary thread + discussion room seat thread
    const tEarlier = inspectDb.createThread(sysProj.projectId, "mock", "更早退休主会话", "dynamic", {
      originKind: "bot",
      originId: botId,
      botId,
    });
    inspectDb.update(tEarlier.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });

    const tActive = inspectDb.createThread(sysProj.projectId, "mock", "现役主会话", "dynamic", {
      originKind: "bot",
      originId: botId,
      botId,
    });
    inspectDb.updateBot(botId, { activeThreadId: tActive.threadId, previousThreadId: tEarlier.threadId });

    const tRoom = inspectDb.createThread(sysProj.projectId, "mock", "讨论组席位会话", "dynamic", {
      originKind: "room",
      originId: "room-seat-p109",
      botId,
    });

    // Delete custom bot -> room seat stays untouched, active primary thread retires, earlier stays retired
    const delRes = await req(`/api/bots/${encodeURIComponent(botId)}`, "DELETE");
    expect(delRes.status).toBe(200);

    expect(inspectDb.thread(tRoom.threadId)).toMatchObject({
      originKind: "room",
      archived: false,
      rolloverRetired: false,
      botId,
    });
    expect(inspectDb.thread(tActive.threadId)).toMatchObject({
      botId: null,
      archived: true,
      rolloverRetired: true,
    });
    expect(inspectDb.thread(tEarlier.threadId)).toMatchObject({
      botId: null,
      archived: true,
      rolloverRetired: true,
    });

    // Restore deleted bot from trash -> ONLY former active primary thread is re-attached & unretired; earlier retired chain stays retired
    const trashRes = await req("/api/trash");
    expect(trashRes.status).toBe(200);
    const trashItems = (trashRes.json.data ?? []) as Array<{ trashId: string; kind: string; resourceId: string }>;
    const botTrash = trashItems.find((item) => item.kind === "bot" && item.resourceId === botId);
    expect(botTrash).toBeTruthy();

    const restoreRes = await req(`/api/trash/${encodeURIComponent(botTrash!.trashId)}/restore`, "POST", {});
    expect(restoreRes.status).toBe(200);

    expect(inspectDb.bot(botId).activeThreadId).toBe(tActive.threadId);
    expect(inspectDb.thread(tActive.threadId)).toMatchObject({
      botId,
      archived: false,
      rolloverRetired: false,
    });
    expect(inspectDb.thread(tEarlier.threadId)).toMatchObject({
      botId: null,
      archived: true,
      rolloverRetired: true,
    });
    expect(inspectDb.thread(tRoom.threadId)).toMatchObject({
      originKind: "room",
      archived: false,
      rolloverRetired: false,
    });
  }, 25000);

  it("8. P1-10 & P2-01 backend: multi-chain competition never cross-chains or revives a newer retired custom-bot chain, and recipe-marker-only bot has isProtected=true & DELETE 409", async () => {
    // --- P1-10: AI电商带货 10-thread orphan chain + competing newer already-retired custom-bot chain in the same project ---
    const { dir, db, bus, manager } = createIsolatedBotHarness("syn-w4-p110-");
    const projectId = "1cf7c55c-eb45-44e4-908f-090848888f08";
    const assistantOriginId = "5fbafce0-6e60-48b6-80fa-8428a5284d2b";
    const otherRetiredOriginId = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const projectCwd = path.join(dir, "ai-ecommerce-p110");
    fs.mkdirSync(projectCwd, { recursive: true });
    const createdIso = "2026-12-20T08:00:00.000Z";

    db.sql
      .prepare(
        "INSERT INTO projects(project_id, machine_id, name, cwd, is_system, archive_state, created_at, updated_at) VALUES (?,?,?,?,0,'active',?,?)",
      )
      .run(projectId, "mach-w4-test", "AI电商带货", projectCwd, createdIso, createdIso);

    // Chain A: 10-thread AI电商带货 orphan chain (unretired latest head at 2026-12-21T10:00Z)
    let prevA: string | null = null;
    for (let i = 1; i <= 10; i++) {
      const tid = `p110-ecom-${String(i).padStart(2, "0")}`;
      const ts = new Date(Date.parse("2026-12-21T00:00:00.000Z") + i * 3600_000).toISOString();
      db.sql
        .prepare(
          `INSERT INTO threads(
            thread_id, project_id, title, entry_id, model_id, status, archived, rollover_retired,
            origin_kind, origin_id, bot_id, previous_thread_id, last_activity_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,'idle',?,0,'bot',?,NULL,?,?,?,?)`,
        )
        .run(tid, projectId, `AI电商带货 · 项目助手 #${i}`, "mock", "mock-model", i < 10 ? 1 : 0, assistantOriginId, prevA, ts, ts, ts);
      prevA = tid;
    }

    // Chain B: NEWER timestamp (2026-12-25) already-retired custom bot chain under a DIFFERENT originId
    let prevB: string | null = null;
    const otherIds: string[] = [];
    for (let j = 1; j <= 3; j++) {
      const tid = `p110-other-retired-${j}`;
      const ts = new Date(Date.parse("2026-12-25T00:00:00.000Z") + j * 3600_000).toISOString();
      db.sql
        .prepare(
          `INSERT INTO threads(
            thread_id, project_id, title, entry_id, model_id, status, archived, rollover_retired,
            origin_kind, origin_id, bot_id, previous_thread_id, last_activity_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,'idle',1,1,'bot',?,NULL,?,?,?,?)`,
        )
        .run(tid, projectId, `外部普通助手历史 #${j}`, "mock", "mock-model", otherRetiredOriginId, prevB, ts, ts, ts);
      prevB = tid;
      otherIds.push(tid);
    }

    const res = reconcileOrphanedProjectAssistant(db, manager, projectId, { bus });
    expect(res.reconciled).toBe(true);
    expect(res.activeThreadId).toBe("p110-ecom-10");
    expect(res.retiredThreadIds).toHaveLength(9);
    for (const otherTid of otherIds) {
      expect(res.retiredThreadIds).not.toContain(otherTid);
      const otherRow = db.thread(otherTid);
      expect(otherRow.originId).toBe(otherRetiredOriginId);
      expect(otherRow.botId).toBeNull();
      expect(otherRow.archived).toBe(true);
      expect(otherRow.rolloverRetired).toBe(true);
    }

    // --- P2-01 backend: recipe-marker-only bot (NO projectId) projects isProtected=true & blocks DELETE with 409 ---
    const authToken = "w4-p201-token";
    const fx = await fixture({ authToken });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    const recipeProtectedRes = await req("/api/bots", "POST", {
      name: "无项目绑定的配方受保护助手",
      mode: "persistent",
      entryId: "mock",
      recipeContent: `- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n独立受保护配方`,
    });
    expect(recipeProtectedRes.status).toBe(200);
    const protectedBot = recipeProtectedRes.json as unknown as BotRecord;
    expect(protectedBot.projectId ?? null).toBeNull();
    expect(protectedBot.isProtected).toBe(true);

    const delProtected = await req(`/api/bots/${encodeURIComponent(protectedBot.botId)}`, "DELETE");
    expect(delProtected.status).toBe(409);
    expect(String(delProtected.json.error ?? "")).toContain(PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE);
  }, 25000);

  it("9. R2 P1-04: undoing a bot row rename after handoff restores name ONLY without clobbering active_thread_id or previous_thread_id", async () => {
    const authToken = "w4-r2-p104-bot-undo-token";
    const fx = await fixture({ authToken });
    const req = (pathname: string, method = "GET", body?: unknown) =>
      kernelHttpJson(fx.url, pathname, { method, token: authToken, body });

    const projCwd = path.join(fx.root, "proj-r2-p104");
    fs.mkdirSync(projCwd, { recursive: true });
    const projRes = await req("/api/projects", "POST", { name: "Bot行撤销护栏项目", cwd: projCwd });
    expect(projRes.status).toBe(200);
    const projectId = String(projRes.json.projectId);

    const originalName = "Bot行撤销护栏项目 · 项目助手";
    const botRes = await req("/api/bots", "POST", {
      name: originalName,
      mode: "persistent",
      projectId,
      entryId: "mock",
      recipeContent: `- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n项目助手配方`,
    });
    expect(botRes.status).toBe(200);
    const botId = String(botRes.json.botId);

    const inspectDb = new IndexDb(fx.dataDir);
    onTestFinished(() => inspectDb.sql.close());

    const t1 = inspectDb.createThread(projectId, "mock", "旧活跃窗口", "dynamic", {
      originKind: "bot",
      originId: botId,
      botId,
    });
    inspectDb.updateBot(botId, { activeThreadId: t1.threadId, previousThreadId: null });

    // 1) Rename bot via PATCH /api/bots/:id (captures row-restore audit snapshot with active_thread_id=t1)
    const renameRes = await req(`/api/bots/${encodeURIComponent(botId)}`, "PATCH", {
      name: "临时改名项目助手",
    });
    expect(renameRes.status).toBe(200);
    const renameAuditId = (renameRes.json.receipt as { auditId?: string } | undefined)?.auditId;
    expect(renameAuditId).toBeTruthy();
    expect(inspectDb.bot(botId).name).toBe("临时改名项目助手");

    // 2) Trigger manual handoff -> rotates active_thread_id to new window t2, previous_thread_id to t1, retires t1
    const handoffRes = await req(`/api/threads/${encodeURIComponent(t1.threadId)}/handoff`, "POST", {
      agentId: "mock",
      autoSendFirstMessage: false,
    });
    expect(handoffRes.status).toBe(200);
    const t2Id = String(handoffRes.json.threadId);
    expect(t2Id).not.toBe(t1.threadId);
    expect(inspectDb.bot(botId)).toMatchObject({
      activeThreadId: t2Id,
      previousThreadId: t1.threadId,
    });

    // 3) Undo the bot rename audit record -> name reverts to originalName, active_thread_id & previous_thread_id stay at latest window!
    const undoRename = await req(`/api/audit/${encodeURIComponent(renameAuditId!)}/undo`, "POST", {});
    expect(undoRename.status).toBe(200);

    const botAfterUndo = inspectDb.bot(botId);
    expect(botAfterUndo.name).toBe(originalName);
    expect(botAfterUndo.activeThreadId).toBe(t2Id);
    expect(botAfterUndo.previousThreadId).toBe(t1.threadId);
    expect(inspectDb.thread(t1.threadId)).toMatchObject({ archived: true, rolloverRetired: true });
    expect(inspectDb.thread(t2Id)).toMatchObject({ archived: false, rolloverRetired: false, botId });
  }, 25000);
});
