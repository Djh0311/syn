import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { createPureLaborWorkspace } from "../src/kernel/agent/pureLaborWorkspace";
import { buildCapabilityCatalog } from "../src/kernel/capabilityCatalog";
import { fetchRemoteNodeCatalog } from "../src/kernel/capabilityCatalogRemote";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { createWorktree } from "../src/kernel/gitWorktree";
import { filterOrphanThreads } from "../src/kernel/memory/morningOrchestratorHelpers";
import { parseCatalogQuery } from "../src/kernel/modules/routerCapabilities";
import { archiveProjectCascade, unarchiveProjectCascade } from "../src/kernel/projectLifecycle";
import { Scheduler } from "../src/kernel/scheduler";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import * as P from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Wave 1 Test Repo\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.txt"), "initial\n", "utf8");
  const env = {
    PATH: process.env.PATH,
    HOME: path.dirname(repoDir),
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  execFileSync("git", ["init", "-b", "main", repoDir], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Wave1 QA"], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "qa@example.invalid"], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "add", "."], { env, stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { env, stdio: "ignore" });
}

async function startPeerHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void,
) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handler(req, res, url);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  );
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("Wave 1-A · REQ-17 项目级联归档与精准解档（真接缝）", () => {
  it("cascades archive across threads/bots/schedules, freezes worktree & pure-labor copies, blocks runtime & room preflight, and unarchives with batch precision", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const repoA = path.join(f.root, "repo-a");
    const repoB = path.join(f.root, "repo-b");
    initGitRepo(repoA);
    initGitRepo(repoB);

    const projA = await f.client.createProject({ name: "项目A-活跃", cwd: repoA });
    const projB = await f.client.createProject({ name: "项目B-待归档", cwd: repoB });

    // Enable project assistant on projB, switch its entryId to fixture "mock", and give it an activeThreadId.
    const projBWithPa = await f.client.updateProject(projB.projectId, { enableProjectAssistant: true });
    const botPaId = projBWithPa.assistantBotId;
    expect(botPaId).toBeTruthy();
    const patchPaRes = await fetch(`${f.url}/api/bots/${encodeURIComponent(botPaId!)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ entryId: "mock", modelId: null }),
    });
    expect(patchPaRes.status).toBe(200);
    const paSend = await f.client.sendBotMessage(botPaId!, { text: "plain", requestId: randomUUID() });
    await f.done(paSend.thread.threadId);
    const botPaActiveBefore = paSend.thread.threadId;

    // T_old: independently archived BEFORE project cascade archive.
    const tOld = await f.client.createThread({ projectId: projB.projectId, entryId: "mock", title: "T_old" });
    await f.client.updateThread(tOld.threadId, { archived: true });

    // T_active: normal active thread.
    const tActive = await f.client.createThread({ projectId: projB.projectId, entryId: "mock", title: "T_active" });
    await f.message(tActive.threadId, "plain");
    await f.done(tActive.threadId);

    // T_wt: thread with unmerged Git worktree + dirty file on disk.
    const tWt = await f.client.createThread({ projectId: projB.projectId, entryId: "mock", title: "T_wt" });
    const wtMeta = await createWorktree(f.dataDir, repoB, projB.projectId, tWt.threadId);
    const wtDirtyFile = path.join(wtMeta.path, "unmerged-work.txt");
    fs.writeFileSync(wtDirtyFile, "keep-me-frozen-on-archive\n", "utf8");
    // Persist worktree link into real modules/conversations/preferences.json so kernel knows about T_wt's worktree.
    const metaPath = path.join(f.dataDir, "modules", "conversations", "preferences.json");
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    const metaDoc = fs.existsSync(metaPath)
      ? (JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>)
      : { projects: {}, threads: {} };
    const metaThreads = (metaDoc.threads as Record<string, Record<string, unknown>> | undefined) ?? {};
    metaThreads[tWt.threadId] = { ...(metaThreads[tWt.threadId] ?? {}), worktree: wtMeta };
    fs.writeFileSync(metaPath, JSON.stringify({ ...metaDoc, threads: metaThreads }, null, 2), "utf8");

    // T_pl: thread with a non-empty pure-labor pending review workspace on disk.
    const tPl = await f.client.createThread({ projectId: projB.projectId, entryId: "mock", title: "T_pl" });
    const plRuntimeDir = path.join(f.dataDir, "pure-labor", tPl.threadId);
    const plWorkspace = await createPureLaborWorkspace(repoB, plRuntimeDir);
    onTestFinished(() => plWorkspace.close());
    const plPendingFile = path.join(plWorkspace.dir, "app.txt");
    fs.writeFileSync(plPendingFile, "worker-pending-review-edit\n", "utf8");

    // Bot_enabled & Bot_disabled bound to projB.
    const botEnabled = await f.client.createBot({
      name: "Bot_enabled",
      mode: "persistent",
      entryId: "mock",
      projectId: projB.projectId,
    });
    const botEnMsg = await f.client.sendBotMessage(botEnabled.botId, { text: "plain", requestId: randomUUID() });
    await f.done(botEnMsg.thread.threadId);
    const botEnabledActiveBefore = botEnMsg.thread.threadId;

    const botDisabled = await f.client.createBot({
      name: "Bot_disabled",
      mode: "persistent",
      entryId: "mock",
      projectId: projB.projectId,
    });
    const disableRes = await fetch(`${f.url}/api/bots/${encodeURIComponent(botDisabled.botId)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    // S_on (enabled) & S_off (disabled) schedules under projB.
    const sOn = await f.client.createSchedule({
      name: "S_on",
      projectId: projB.projectId,
      entryId: "mock",
      cron: "* * * * *",
      prompt: "hourly check",
      enabled: true,
    });
    const sOff = await f.client.createSchedule({
      name: "S_off",
      projectId: projB.projectId,
      entryId: "mock",
      cron: "* * * * *",
      prompt: "manual disabled check",
      enabled: false,
    });

    // Create a Discussion Room whose targetProjectId is active projA,
    // with 2 members (required by ROOM_MIN_MEMBERS): one on active projA and one bound to projB (about to be archived).
    const botActiveA = await f.client.createBot({
      name: "Bot_active_A",
      mode: "persistent",
      entryId: "mock",
      projectId: projA.projectId,
    });
    const roomCreateRes = await fetch(`${f.url}/api/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "跨项目归档预检讨论组",
        targetProjectId: projA.projectId,
        members: [
          {
            memberId: "m-bot-a",
            label: "项目A成员",
            entryId: "mock",
            botId: botActiveA.botId,
            role: "member",
          },
          {
            memberId: "m-bot-b",
            label: "项目B成员",
            entryId: "mock",
            botId: botEnabled.botId,
            role: "member",
          },
        ],
      }),
    });
    expect(roomCreateRes.status).toBe(200);
    const roomCreated = (await roomCreateRes.json()) as { roomId: string };

    // === Execute Project Cascade Archive ===
    const archivedProj = await f.client.updateProject(projB.projectId, { archived: true });
    expect(archivedProj.archived).toBe(true);
    expect(archivedProj.archiveState).toBe("archived");
    const batchId = archivedProj.archiveBatchId;
    expect(batchId).toBeTruthy();
    expect(archivedProj.archiveEpoch).toBeGreaterThanOrEqual(1);

    // Verify cascade archive state via snapshot & API.
    const snapAfterArchive = await f.client.snapshot();
    const byTid = new Map(snapAfterArchive.threads.map((t) => [t.threadId, t]));
    expect(byTid.get(tActive.threadId)?.archived).toBe(true);
    expect(byTid.get(tActive.threadId)?.archiveBatchId).toBe(batchId);
    expect(byTid.get(tWt.threadId)?.archived).toBe(true);
    expect(byTid.get(tWt.threadId)?.archiveBatchId).toBe(batchId);
    expect(byTid.get(tPl.threadId)?.archived).toBe(true);
    expect(byTid.get(tPl.threadId)?.archiveBatchId).toBe(batchId);
    // T_old was independently archived before, so its archiveBatchId MUST remain null/unset.
    expect(byTid.get(tOld.threadId)?.archived).toBe(true);
    expect(byTid.get(tOld.threadId)?.archiveBatchId ?? null).toBeNull();

    const botsAfterArchive = (await f.client.listBots()).reduce(
      (m, b) => m.set(b.botId, b),
      new Map<string, P.BotRecord>(),
    );
    for (const bid of [botPaId!, botEnabled.botId, botDisabled.botId]) {
      const b = botsAfterArchive.get(bid)!;
      expect(b.archived, `bot ${bid} archived`).toBe(true);
      expect(b.archiveBatchId, `bot ${bid} batchId`).toBe(batchId);
      expect(b.activeThreadId ?? null, `bot ${bid} activeThreadId cleared`).toBeNull();
    }
    expect(botsAfterArchive.get(botPaId!)?.suspendedThreadId).toBe(botPaActiveBefore);
    expect(botsAfterArchive.get(botEnabled.botId)?.suspendedThreadId).toBe(botEnabledActiveBefore);

    const schedAfterArchive = (await f.client.listSchedules()).reduce(
      (m, s) => m.set(s.scheduleId, s),
      new Map<string, P.ScheduleRecord>(),
    );
    expect(schedAfterArchive.get(sOn.scheduleId)?.enabled).toBe(false);
    expect(schedAfterArchive.get(sOn.scheduleId)?.pausedByBatch).toBe(batchId);
    expect(schedAfterArchive.get(sOff.scheduleId)?.enabled).toBe(false);
    expect(schedAfterArchive.get(sOff.scheduleId)?.pausedByBatch ?? null).toBeNull();

    // Freeze-in-place: unmerged Git worktree & pure-labor pending workspace MUST stay intact on disk!
    expect(fs.existsSync(wtDirtyFile)).toBe(true);
    expect(fs.readFileSync(wtDirtyFile, "utf8")).toBe("keep-me-frozen-on-archive\n");
    expect(fs.existsSync(plPendingFile)).toBe(true);
    expect(fs.readFileSync(plPendingFile, "utf8")).toBe("worker-pending-review-edit\n");

    // === Verify all runtime entrypoints are blocked while archived ===
    await expect(
      f.client.createThread({ projectId: projB.projectId, entryId: "mock", title: "blocked-new" }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(f.message(tActive.threadId, "plain")).rejects.toMatchObject({ status: 409 });

    await expect(f.client.updateThread(tActive.threadId, { archived: false })).rejects.toMatchObject({
      status: 409,
    });

    await expect(
      f.client.sendBotMessage(botEnabled.botId, { text: "plain", requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });

    // [旧预期：讨论组含任一归档成员即整轮 409 ROOM_MEMBER_ARCHIVED 且不落盘 → 新预期：目标项目活跃且仍有活跃成员时，过滤跳过已归档成员并附轻提示 notice/skippedArchivedMembers，活跃成员正常发言（HTTP 200）；全员归档仍返 409 → 依据：第 1 批纠偏重构（roomArchiveGuard.ts / roomRunner.ts）]
    const blindRes = await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomCreated.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "跳过归档成员后的讨论消息" }),
    });
    expect(blindRes.status).toBe(200);
    const blindOk = (await blindRes.json()) as {
      notice?: string;
      skippedArchivedMembers?: Array<{ memberId: string; label: string; reason: string }>;
      newMessages?: Array<{ kind: string; memberId?: string }>;
    };
    expect(blindOk.notice).toContain("已跳过 1 位已归档成员");
    expect(blindOk.skippedArchivedMembers).toEqual([
      expect.objectContaining({ memberId: "m-bot-b", label: "项目B成员" }),
    ]);
    expect(blindOk.newMessages?.some((m) => m.kind === "blind_answer" && m.memberId === "m-bot-a")).toBe(true);
    expect(blindOk.newMessages?.some((m) => m.memberId === "m-bot-b")).toBe(false);

    // Selecting ONLY the archived member (all participants archived) -> still 409 ROOM_MEMBER_ARCHIVED!
    const roomDetailBeforeAllArchived = (await (
      await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomCreated.roomId)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { messages: unknown[] };
    const allArchivedRes = await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomCreated.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "全员归档不应落盘", memberIds: ["m-bot-b"] }),
    });
    expect(allArchivedRes.status).toBe(409);
    const allArchivedErr = (await allArchivedRes.json()) as { code?: string };
    expect(allArchivedErr.code).toBe("ROOM_MEMBER_ARCHIVED");
    const roomDetailAfterAllArchived = (await (
      await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomCreated.roomId)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { messages: unknown[] };
    expect(roomDetailAfterAllArchived.messages).toHaveLength(roomDetailBeforeAllArchived.messages.length);

    // Morning briefing filterOrphanThreads must exclude archived project B's threads while keeping active projA.
    const tAOrphan = await f.client.createThread({ projectId: projA.projectId, entryId: "mock", title: "A-orphan" });
    const nowIso = new Date().toISOString();
    const syntheticUnarchivedUnderB: P.ThreadRecord = {
      ...byTid.get(tActive.threadId)!,
      archived: false,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
    const orphans = filterOrphanThreads(
      [syntheticUnarchivedUnderB, tAOrphan],
      [projA, archivedProj],
      new Set<string>(),
      Date.now() - 60_000,
    );
    expect(orphans.map((t) => t.threadId)).toEqual([tAOrphan.threadId]);

    // === Execute Project Precision Unarchive ===
    const restoredProj = await f.client.updateProject(projB.projectId, { archived: false });
    expect(restoredProj.archived).toBe(false);
    expect(restoredProj.archiveState).toBe("active");
    expect(restoredProj.archiveBatchId ?? null).toBeNull();
    expect(restoredProj.archiveEpoch).toBeGreaterThan(archivedProj.archiveEpoch!);

    const snapAfterUnarchive = await f.client.snapshot();
    const byTidAfter = new Map(snapAfterUnarchive.threads.map((t) => [t.threadId, t]));
    expect(byTidAfter.get(tActive.threadId)?.archived).toBe(false);
    expect(byTidAfter.get(tWt.threadId)?.archived).toBe(false);
    expect(byTidAfter.get(tPl.threadId)?.archived).toBe(false);
    // CRITICAL: T_old (independently archived BEFORE project archive) MUST NEVER resurrect!
    expect(byTidAfter.get(tOld.threadId)?.archived).toBe(true);

    const botsAfterUnarchive = (await f.client.listBots()).reduce(
      (m, b) => m.set(b.botId, b),
      new Map<string, P.BotRecord>(),
    );
    expect(botsAfterUnarchive.get(botPaId!)?.archived).toBe(false);
    expect(botsAfterUnarchive.get(botPaId!)?.enabled).toBe(true);
    expect(botsAfterUnarchive.get(botPaId!)?.activeThreadId).toBe(botPaActiveBefore);

    expect(botsAfterUnarchive.get(botEnabled.botId)?.archived).toBe(false);
    expect(botsAfterUnarchive.get(botEnabled.botId)?.enabled).toBe(true);
    expect(botsAfterUnarchive.get(botEnabled.botId)?.activeThreadId).toBe(botEnabledActiveBefore);

    // CRITICAL: Bot_disabled preserves enabled: false!
    expect(botsAfterUnarchive.get(botDisabled.botId)?.archived).toBe(false);
    expect(botsAfterUnarchive.get(botDisabled.botId)?.enabled).toBe(false);

    // CRITICAL: S_on restored with lastRunSlot advanced to current minute (no backfill), S_off stays disabled!
    const schedAfterUnarchive = (await f.client.listSchedules()).reduce(
      (m, s) => m.set(s.scheduleId, s),
      new Map<string, P.ScheduleRecord>(),
    );
    const restoredSOn = schedAfterUnarchive.get(sOn.scheduleId)!;
    expect(restoredSOn.enabled).toBe(true);
    expect(restoredSOn.pausedByBatch ?? null).toBeNull();
    expect(restoredSOn.lastRunSlot).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(schedAfterUnarchive.get(sOff.scheduleId)?.enabled).toBe(false);
  });

  it("migrates legacy conversationMeta.archivedProjects into SQLite on kernel startup and closes residual threads/bots/schedules", async () => {
    const f = await fixture();
    const projDir = path.join(f.root, "legacy-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = await f.client.createProject({ name: "历史遗留归档项目", cwd: projDir });
    const thread = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "残留活跃窗" });
    const bot = await f.client.createBot({ name: "残留助手", mode: "persistent", entryId: "mock", projectId: proj.projectId });
    const sched = await f.client.createSchedule({
      name: "残留定时任务",
      projectId: proj.projectId,
      entryId: "mock",
      cron: "0 9 * * *",
      prompt: "ping",
      enabled: true,
    });

    // Restart kernel while injecting legacy archivedProjects in modules/conversations/preferences.json (SQLite remains active).
    await f.restart(() => {
      const metaPath = path.join(f.dataDir, "modules", "conversations", "preferences.json");
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      const meta = fs.existsSync(metaPath)
        ? (JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>)
        : { projects: {}, threads: {} };
      const archivedProjects = {
        ...((meta.archivedProjects as Record<string, unknown> | undefined) ?? {}),
        [proj.projectId]: { archivedAt: "2026-12-20T00:00:00.000Z" },
      };
      fs.writeFileSync(metaPath, JSON.stringify({ ...meta, archivedProjects }, null, 2), "utf8");
    });

    const snap = await f.client.snapshot();
    const migratedProj = snap.projects.find((p) => p.projectId === proj.projectId)!;
    expect(migratedProj.archiveState).toBe("archived");
    expect(migratedProj.archived).toBe(true);
    expect(migratedProj.archiveBatchId).toMatch(/^legacy-meta:/);

    const migratedThread = snap.threads.find((t) => t.threadId === thread.threadId)!;
    expect(migratedThread.archived).toBe(true);
    expect(migratedThread.archiveBatchId).toBe(migratedProj.archiveBatchId);

    const migratedBot = (await f.client.listBots()).find((b) => b.botId === bot.botId)!;
    expect(migratedBot.archived).toBe(true);
    expect(migratedBot.archiveBatchId).toBe(migratedProj.archiveBatchId);

    const migratedSched = (await f.client.listSchedules()).find((s) => s.scheduleId === sched.scheduleId)!;
    expect(migratedSched.enabled).toBe(false);
    expect(migratedSched.pausedByBatch).toBe(migratedProj.archiveBatchId);

    // P1-01: After unarchive (archiveEpoch > 0), stale archivedProjects[pid] in preferences.json
    // MUST NOT re-archive on restart and MUST be auto-cleaned.
    const unarchived = await f.client.updateProject(proj.projectId, { archived: false });
    expect(unarchived.archiveState).toBe("active");
    expect(unarchived.archiveEpoch).toBeGreaterThan(0);
    await f.restart(() => {
      const metaPath = path.join(f.dataDir, "modules", "conversations", "preferences.json");
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      meta.archivedProjects = {
        ...((meta.archivedProjects as Record<string, unknown> | undefined) ?? {}),
        [proj.projectId]: { archivedAt: "2026-12-20T00:00:00.000Z" },
      };
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    });
    const snapAfterReopen = await f.client.snapshot();
    const stillActive = snapAfterReopen.projects.find((p) => p.projectId === proj.projectId)!;
    expect(stillActive.archiveState).toBe("active");
    expect(stillActive.archived).toBe(false);
    const cleanedMeta = JSON.parse(
      fs.readFileSync(path.join(f.dataDir, "modules", "conversations", "preferences.json"), "utf8"),
    ) as { archivedProjects?: Record<string, unknown> };
    expect(cleanedMeta.archivedProjects?.[proj.projectId]).toBeUndefined();
  });

  it("P1-02/03/04: cancels cross-project room seat on archive without archiving target A, blocks archived room target/member before persisting userMsg, and prevents archive-window schedule backfill", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const dirA = path.join(f.root, "p102-a");
    const dirB = path.join(f.root, "p102-b");
    const dirArchTarget = path.join(f.root, "p103-arch-target");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirArchTarget, { recursive: true });
    const projA = await f.client.createProject({ name: "活跃目标项目A", cwd: dirA });
    const projB = await f.client.createProject({ name: "归档成员项目B", cwd: dirB });
    const projArchTarget = await f.client.createProject({ name: "已归档目标项目C", cwd: dirArchTarget });
    const threadA = await f.client.createThread({ projectId: projA.projectId, entryId: "mock", title: "A正常对话" });
    const botA = await f.client.createBot({ name: "BotA", mode: "persistent", entryId: "mock", projectId: projA.projectId });
    const botB = await f.client.createBot({ name: "BotB", mode: "persistent", entryId: "mock", projectId: projB.projectId });
    const botC = await f.client.createBot({ name: "BotC", mode: "persistent", entryId: "mock", projectId: projArchTarget.projectId });

    // [旧预期：手动停用/已删 Bot 也整轮 409 → 新预期：既定契约 v034-w3-discussion-rooms 保留手动停用单席降级，roomArchiveGuard 专注在落盘 userMsg 前整轮 409 拦截已归档目标项目与已归档成员/项目]
    const roomArchTargetRes = await fetch(`${f.url}/api/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "归档目标项目预检组",
        targetProjectId: projArchTarget.projectId,
        members: [
          { memberId: "m-a", label: "成员A", entryId: "mock", botId: botA.botId, role: "member" },
          { memberId: "m-c", label: "成员C", entryId: "mock", botId: botC.botId, role: "member" },
        ],
      }),
    });
    expect(roomArchTargetRes.status).toBe(200);
    const roomArchTarget = (await roomArchTargetRes.json()) as { roomId: string };
    await f.client.updateProject(projArchTarget.projectId, { archived: true });

    const archTargetBlind = await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchTarget.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "归档目标项目不应落盘" }),
    });
    expect(archTargetBlind.status).toBe(409);
    const archTargetAfter = (await (await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchTarget.roomId)}`, {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { messages: unknown[] };
    expect(archTargetAfter.messages).toHaveLength(0);

    // [旧预期：含归档成员 botC 且另有活跃成员 botA 时整轮 409 且不落盘 → 新预期：过滤跳过已归档成员 m-c2 并返回 HTTP 200 + notice/skippedArchivedMembers，活跃成员 m-a2 正常发言；仅指定归档成员（全员归档）仍返 409 → 依据：第 1 批纠偏重构（roomArchiveGuard.ts / roomRunner.ts）]
    const roomArchMemberRes = await fetch(`${f.url}/api/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "归档成员预检组",
        targetProjectId: projA.projectId,
        members: [
          { memberId: "m-a2", label: "成员A2", entryId: "mock", botId: botA.botId, role: "member" },
          { memberId: "m-c2", label: "归档成员C", entryId: "mock", botId: botC.botId, role: "member" },
        ],
      }),
    });
    expect(roomArchMemberRes.status).toBe(200);
    const roomArchMember = (await roomArchMemberRes.json()) as { roomId: string };
    const archMemberBlind = await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchMember.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "归档成员应被过滤跳过" }),
    });
    expect(archMemberBlind.status).toBe(200);
    const archMemberBody = (await archMemberBlind.json()) as {
      notice?: string;
      skippedArchivedMembers?: Array<{ memberId: string; label: string }>;
      newMessages?: Array<{ kind: string; memberId?: string }>;
    };
    expect(archMemberBody.notice).toContain("已跳过 1 位已归档成员");
    expect(archMemberBody.skippedArchivedMembers).toEqual([
      expect.objectContaining({ memberId: "m-c2", label: "归档成员C" }),
    ]);
    expect(archMemberBody.newMessages?.some((m) => m.kind === "blind_answer" && m.memberId === "m-a2")).toBe(true);
    expect(archMemberBody.newMessages?.some((m) => m.memberId === "m-c2")).toBe(false);

    const msgsBeforeAllArch = (await (
      await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchMember.roomId)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { messages: unknown[] };
    const allArchOnlyBlind = await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchMember.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "全员归档不应落盘", memberIds: ["m-c2"] }),
    });
    expect(allArchOnlyBlind.status).toBe(409);
    expect(((await allArchOnlyBlind.json()) as { code?: string }).code).toBe("ROOM_MEMBER_ARCHIVED");
    const archMemberAfter = (await (await fetch(`${f.url}/api/rooms/${encodeURIComponent(roomArchMember.roomId)}`, {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { messages: unknown[] };
    expect(archMemberAfter.messages).toHaveLength(msgsBeforeAllArch.messages.length);

    // P1-02: Real in-flight room seat for botB (bound to projB) inside a room targeting active projA
    // is cancelled when projB archives, while projA's own threads stay unarchived!
    const liveRoomRes = await fetch(`${f.url}/api/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "在途跨项目讨论组",
        targetProjectId: projA.projectId,
        members: [
          { memberId: "m-live-a", label: "成员A", entryId: "mock", botId: botA.botId, role: "member" },
          { memberId: "m-live-b", label: "成员B", entryId: "mock", botId: botB.botId, role: "member" },
        ],
      }),
    });
    expect(liveRoomRes.status).toBe(200);
    const liveRoom = (await liveRoomRes.json()) as { roomId: string };
    // Start a real "segments" blind round that blocks in-flight until f.root/finish appears.
    const blindInFlight = fetch(`${f.url}/api/rooms/${encodeURIComponent(liveRoom.roomId)}/blind`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "segments" }),
    });
    const probeDb = new IndexDb(f.dataDir);
    onTestFinished(() => probeDb.sql.close());
    await expect
      .poll(() => {
        const row = probeDb.sql
          .prepare("SELECT status FROM threads WHERE origin_kind='room' AND bot_id=?")
          .get(botB.botId) as { status: string } | undefined;
        return row?.status;
      }, { timeout: 10_000 })
      .toBe("running");

    await f.client.updateProject(projB.projectId, { archived: true });
    const botBSeatAfter = probeDb.sql
      .prepare("SELECT project_id, status, archived FROM threads WHERE origin_kind='room' AND bot_id=?")
      .get(botB.botId) as { project_id: string; status: string; archived: number };
    expect(botBSeatAfter.project_id).toBe(projA.projectId);
    expect(["running", "waiting_approval"]).not.toContain(botBSeatAfter.status);
    // Let Bot A finish cleanly so kernel dispose does not wait on lingering mock process.
    fs.writeFileSync(path.join(f.root, "finish"), "done", "utf8");
    await blindInFlight;
    const snapA = await f.client.snapshot();
    expect(snapA.threads.find((t) => t.threadId === threadA.threadId)?.archived).toBe(false);

    // P1-04: After multi-minute archive window & unarchive, next Scheduler.tick does NOT backfill archived minutes.
    const schedDir = tempDir("syn-w1a-p104-");
    const db = new IndexDb(schedDir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const p = db.createProject("mach-p104", "定时归档测试项目", schedDir);
    const enqueuedSlots: string[] = [];
    const scheduler = new Scheduler(db, bus, {
      dataDir: schedDir,
      machineId: "mach-p104",
      timezone: "UTC",
      lookupEntry: () => ({ automationAllowed: true }),
      enqueueSlot: (_s, slot) => enqueuedSlots.push(slot),
      startScheduledThread: async () => { throw new Error("unused"); },
      isThreadActive: () => false,
      archiveThread: () => {},
      notify: () => {},
    });
    onTestFinished(() => scheduler.dispose());
    scheduler.create({ name: "每分任务", projectId: p.projectId, entryId: "mock", cron: "* * * * *", prompt: "tick", enabled: true });

    const nowMs = Date.now();
    const beforeArchive = new Date(nowMs - 8 * 60_000);
    await scheduler.tick(beforeArchive);
    expect(enqueuedSlots).toHaveLength(1);

    const fakeLifecycleCtx = {
      db, bus,
      engine: {
        cancel: async () => {},
        meta: {
          read: () => ({ archivedProjects: {}, threads: {} }),
          project: (rec: P.ProjectRecord) => rec,
          thread: (rec: P.ThreadRecord) => rec as P.ConversationThreadRecord,
          setProject: () => {},
        },
      },
      bots: { list: () => [], get: () => { throw new Error("none"); } },
    };
    await archiveProjectCascade(fakeLifecycleCtx, p.projectId);
    await unarchiveProjectCascade(fakeLifecycleCtx, p.projectId);

    // Run Scheduler.tick at current minute right after unarchive -> MUST NOT backfill the 8 archived minutes!
    await scheduler.tick(new Date(nowMs));
    expect(enqueuedSlots).toHaveLength(1);
  });
});

describe("Wave 1-B · 跨机工具目录与工具箱 ID（真实 HTTP 双端接缝）", () => {
  it("fetches remote catalog with includeRemoteNodes=false once, preserves tool/capability metadata, blocks self-loop, and degrades cleanly on legacy 404 peers", async () => {
    const localMachineId = "mach-local-w1b";
    const peerModernMachineId = "mach-peer-modern";
    const peerLegacyMachineId = "mach-peer-legacy";
    const modernCatalogCalls: string[] = [];

    // 1. Modern peer exposing /api/health + /api/capabilities/catalog
    const modernPeer = await startPeerHttpServer((req, res, url) => {
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            machine: { machineId: peerModernMachineId, displayName: "Peer Modern", hostname: "peer-modern", osKind: "linux" },
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/api/capabilities/catalog") {
        modernCatalogCalls.push(url.search);
        const body: P.CapabilityCatalogResponse = {
          generatedAt: new Date().toISOString(),
          localNodeId: "peer-local",
          localMachine: "peer-modern",
          summary: {
            total: 5,
            availableCount: 5,
            mutatingCount: 4,
            byKind: { tool: 4, capability: 1 },
            byMachine: { "peer-modern": 5 },
          },
          items: [
            { id: "tool:peer-oneshot", invokeCapabilityId: "run_tool", presetArgs: { toolId: "peer-oneshot" }, node: "peer-local", machine: "peer-modern", machineId: peerModernMachineId, projectId: "proj-peer-1", toolKey: "peer-oneshot", kind: "tool", moduleId: "toolbox", title: "Peer Oneshot", description: "一次性远端工具", mutating: true, permission: "normal", available: true, callable: true, source: "toolbox", tags: ["tool", "oneshot"] },
            { id: "tool:peer-daemon", invokeCapabilityId: "start_tool", presetArgs: { toolId: "peer-daemon" }, node: "peer-local", machine: "peer-modern", machineId: peerModernMachineId, toolKey: "peer-daemon", kind: "tool", moduleId: "toolbox", title: "Peer Daemon", description: "常驻远端工具", mutating: true, permission: "normal", available: true, callable: true, source: "toolbox", tags: ["tool", "daemon"] },
            { id: "tool:peer-old-run", invokeCapabilityId: "toolbox.run", presetArgs: { toolId: "peer-old-run" }, node: "peer-local", machine: "peer-modern", machineId: peerModernMachineId, toolKey: "peer-old-run", kind: "tool", moduleId: "toolbox", title: "Old Peer Run", description: "旧端 toolbox.run", mutating: true, permission: "normal", available: true, callable: true, source: "toolbox", tags: ["tool", "oneshot"] },
            { id: "tool:peer-old-start", invokeCapabilityId: "toolbox.start", presetArgs: { toolId: "peer-old-start" }, node: "peer-local", machine: "peer-modern", machineId: peerModernMachineId, toolKey: "peer-old-start", kind: "tool", moduleId: "toolbox", title: "Old Peer Start", description: "旧端 toolbox.start", mutating: true, permission: "normal", available: true, callable: true, source: "toolbox", tags: ["tool", "daemon"] },
            { id: "list_terminals", invokeCapabilityId: "list_terminals", node: "peer-local", machine: "peer-modern", machineId: peerModernMachineId, kind: "capability", moduleId: "terminals", title: "List Terminals", description: "列出远端终端", mutating: false, permission: "normal", available: true, callable: true, source: "capability-registry", tags: ["terminals"] },
          ],
          remoteNodesQueried: [],
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404).end();
    });

    // 2. Self-loop peer returning SAME machineId as local
    let selfLoopCatalogHits = 0;
    const selfLoopPeer = await startPeerHttpServer((_req, res, url) => {
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            machine: { machineId: localMachineId, displayName: "Loopback Self", hostname: "self-loop", osKind: "linux" },
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/api/capabilities/catalog") {
        selfLoopCatalogHits++;
      }
      res.writeHead(404).end();
    });

    // 3. Legacy peer returning 404 on /api/capabilities/catalog, supporting /api/tools & /api/capabilities
    const nowIso = new Date().toISOString();
    const legacyPeer = await startPeerHttpServer((_req, res, url) => {
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            machine: { machineId: peerLegacyMachineId, displayName: "Peer Legacy", hostname: "peer-legacy", osKind: "mac" },
            epoch: "e1",
            seq: 1,
            uptimeMs: 100,
            protocolVersion: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/api/capabilities/catalog") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (url.pathname === "/api/tools") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              toolId: "legacy-oneshot",
              name: "Legacy Oneshot",
              purpose: "老端一次性工具",
              command: "echo hi",
              cwd: "/tmp",
              kind: "oneshot",
              status: "stopped",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              toolId: "legacy-daemon",
              name: "Legacy Daemon",
              purpose: "老端常驻工具",
              command: "sleep 1",
              cwd: "/tmp",
              kind: "daemon",
              status: "stopped",
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ]),
        );
        return;
      }
      if (url.pathname === "/api/capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "issue_token",
              moduleId: "governance",
              title: "Issue Token",
              description: "不应暴露的签发口令能力",
              inputSchema: {},
              permission: "normal",
              mutating: true,
            },
            {
              id: "list_projects",
              moduleId: "conversations",
              title: "List Projects",
              description: "列出老端项目",
              inputSchema: {},
              permission: "normal",
              mutating: false,
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const peers = new Map<string, { url: string; label: string; hostname: string }>([
      ["node-modern", { url: modernPeer.baseUrl, label: "ModernNode", hostname: "peer-modern" }],
      ["node-self", { url: selfLoopPeer.baseUrl, label: "SelfNode", hostname: "self-loop" }],
      ["node-legacy", { url: legacyPeer.baseUrl, label: "LegacyNode", hostname: "peer-legacy" }],
    ]);

    const catalog = await buildCapabilityCatalog(
      {
        localNodeId: "local-node",
        localMachine: "local-host",
        localMachineId,
        listCapabilities: () => [],
        nodes: [
          { nodeId: "local-node", label: "Local", isLocal: true, online: true, machineId: localMachineId },
          { nodeId: "node-modern", label: "ModernNode", isLocal: false, online: true, hostname: "peer-modern" },
          { nodeId: "node-self", label: "SelfNode", isLocal: false, online: true, hostname: "self-loop" },
          { nodeId: "node-legacy", label: "LegacyNode", isLocal: false, online: true, hostname: "peer-legacy" },
        ],
        fetchRemoteCatalog: (nodeId, signal) => {
          const p = peers.get(nodeId)!;
          return fetchRemoteNodeCatalog({
            nodeId,
            nodeLabel: p.label,
            fallbackMachine: p.hostname,
            localMachineId,
            client: new RemoteKernelClient(p.url, { token: "peer-tok" }),
            signal,
          });
        },
      },
      { includeRemoteNodes: true },
    );

    // Modern peer: called ONCE with includeRemoteNodes=false, preserving real kind/source/machineId/invokeCapabilityId.
    expect(modernCatalogCalls).toHaveLength(1);
    expect(new URLSearchParams(modernCatalogCalls[0]).get("includeRemoteNodes")).toBe("false");
    expect(catalog.items.find((i) => i.id === "remote:node-modern:tool:peer-oneshot")).toMatchObject({
      kind: "tool",
      invokeCapabilityId: "run_tool",
      source: "toolbox",
      machineId: peerModernMachineId,
      projectId: "proj-peer-1",
    });
    expect(catalog.items.find((i) => i.id === "remote:node-modern:tool:peer-daemon")).toMatchObject({
      kind: "tool",
      invokeCapabilityId: "start_tool",
      source: "toolbox",
      machineId: peerModernMachineId,
    });
    // P1-05: Legacy HTTP 200 catalog entries carrying toolbox.run / toolbox.start are normalized to run_tool / start_tool!
    expect(catalog.items.find((i) => i.id === "remote:node-modern:tool:peer-old-run")?.invokeCapabilityId).toBe("run_tool");
    expect(catalog.items.find((i) => i.id === "remote:node-modern:tool:peer-old-start")?.invokeCapabilityId).toBe("start_tool");
    expect(catalog.items.find((i) => i.id === "remote:node-modern:list_terminals")).toMatchObject({
      kind: "capability",
      source: "capability-registry",
      machineId: peerModernMachineId,
    });

    // Self-loop peer: rejected BEFORE calling remote /api/capabilities/catalog!
    expect(selfLoopCatalogHits).toBe(0);
    expect(catalog.remoteNodeStatuses?.find((s) => s.nodeId === "node-self")).toMatchObject({
      complete: false,
      degraded: "self_loop",
      machineId: localMachineId,
    });

    // Legacy peer: 404 degraded to listTools + listCapabilities, incomplete=true, issue_token filtered out!
    expect(catalog.incomplete).toBe(true);
    expect(catalog.remoteNodeStatuses?.find((s) => s.nodeId === "node-legacy")).toMatchObject({
      complete: false,
      degraded: "legacy_list_tools",
      machineId: peerLegacyMachineId,
    });
    expect(catalog.warnings?.some((w) => w.includes("LegacyNode"))).toBe(true);
    expect(catalog.items.find((i) => i.id === "remote:node-legacy:tool:legacy-oneshot")).toMatchObject({
      kind: "tool",
      invokeCapabilityId: "run_tool",
      source: "toolbox",
      machineId: peerLegacyMachineId,
    });
    expect(catalog.items.find((i) => i.id === "remote:node-legacy:tool:legacy-daemon")).toMatchObject({
      kind: "tool",
      invokeCapabilityId: "start_tool",
      source: "toolbox",
      machineId: peerLegacyMachineId,
    });
    expect(catalog.items.find((i) => i.id === "remote:node-legacy:list_projects")).toMatchObject({
      kind: "capability",
      machineId: peerLegacyMachineId,
    });
    expect(catalog.items.some((i) => i.invokeCapabilityId === "issue_token")).toBe(false);
  });

  it("parses new catalog query params and filters/paginates real HTTP /api/capabilities/catalog", async () => {
    const parsed = parseCatalogQuery(
      new URL(
        "http://localhost/api/capabilities/catalog?includeRemoteNodes=0&machineId=m-1&projectId=p-1&callable=true&source=toolbox&limit=5&offset=2",
      ),
    );
    expect(parsed).toEqual({
      includeRemoteNodes: false,
      machineId: "m-1",
      projectId: "p-1",
      callable: true,
      source: "toolbox",
      limit: 5,
      offset: 2,
    });

    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const proj = await f.client.createProject({ name: "ToolProj", cwd: f.root });
    const health = await f.client.health();

    for (const [name, kind] of [
      ["QA Tool One", "oneshot"],
      ["QA Tool Two", "daemon"],
    ] as const) {
      const createRes = await fetch(`${f.url}/api/tools`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          name,
          purpose: "catalog pagination test",
          command: "echo ok",
          cwd: f.root,
          kind,
          projectId: proj.projectId,
        }),
      });
      expect(createRes.status).toBe(200);
    }

    const q = new URLSearchParams({
      kind: "tool",
      machineId: health.machine.machineId,
      projectId: proj.projectId,
      callable: "true",
      source: "toolbox",
      limit: "1",
      offset: "1",
    });
    const res = await fetch(`${f.url}/api/capabilities/catalog?${q.toString()}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const page = P.CapabilityCatalogResponse.parse(await res.json());
    expect(page.summary.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(["run_tool", "start_tool"]).toContain(page.items[0]!.invokeCapabilityId);
    expect(page.items[0]!.projectId).toBe(proj.projectId);
    expect(page.items[0]!.machineId).toBe(health.machine.machineId);
  });
});
