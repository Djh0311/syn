import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  MorningBriefingOrchestrator,
  morningCompanionRelPath,
  morningReportRelPath,
  readFinalizedMorningBriefing,
  type MorningOrchestratorContext,
} from "../src/kernel/memory/morningOrchestrator";
import {
  buildMorningEditorPrompt,
  extractLatestAssistantReply,
  morningBriefCheckpointPath,
  sanitizeAndBuildCompanion,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import {
  DAY_MS,
  PROJECT_ASSISTANT_ENTRY_ID,
  PROJECT_ASSISTANT_MODEL_ID,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  ensureActiveProjectAssistants,
  findCachedProjectAssistantBot,
  invalidateProjectAssistantCache,
  type FleetClientLike,
} from "../src/kernel/memory/projectAssistantFleet";
import type { KernelContext } from "../src/kernel/modules/context";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import type {
  BotRecord,
  KernelNodeStatus,
  MachineNodeConfig,
  ProjectRecord,
  ThreadRecord,
  TranscriptItem,
} from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

afterEach(() => {
  invalidateProjectAssistantCache();
  vi.restoreAllMocks();
});

function makeTmpDir(prefix = "syn-waveb-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getKernelCtx(f: Awaited<ReturnType<typeof fixture>>): KernelContext {
  return (f.kernel.moduleHost as unknown as { lastCtx: KernelContext }).lastCtx;
}

function buildOrchCtx(
  f: Awaited<ReturnType<typeof fixture>>,
  osKind: "wsl" | "mac" | "linux" | "win" = "mac",
): MorningOrchestratorContext {
  const ctx = getKernelCtx(f);
  return {
    dir: ctx.dir,
    machine: { ...ctx.machine, osKind },
    db: ctx.db,
    store: ctx.store,
    bus: ctx.bus,
    bots: ctx.bots,
    engine: ctx.engine,
    memory: ctx.memory,
    renewals: ctx.renewals,
    shutdown: ctx.shutdown,
    publishMemory: ctx.publishMemory,
    nodeConfigs: ctx.nodeConfigs,
    nodeStatus: ctx.nodeStatus,
  };
}

function makeOnlineStatus(nodeId: string, label: string, isLocal: boolean, nowMs: number): KernelNodeStatus {
  return {
    nodeId,
    label,
    baseUrl: "http://127.0.0.1:41999",
    isLocal,
    online: true,
    reachable: true,
    authorized: true,
    version: "0.3.7",
    failureKind: null,
    failureDetail: null,
    lastProbedAt: new Date(nowMs).toISOString(),
    checkedAt: new Date(nowMs).toISOString(),
    source: "live",
  };
}

function makeEditorOutput(day: string, markdown: string, companionExtras: Record<string, unknown> = {}): string {
  return [
    "<<<MORNING_MARKDOWN>>>",
    markdown,
    "<<<END_MORNING_MARKDOWN>>>",
    "<<<MORNING_COMPANION_JSON>>>",
    JSON.stringify(
      {
        schemaVersion: 1,
        date: day,
        finalizedAt: `${day}T07:52:00.000Z`,
        editorModel: "gpt-6.3-astra[high]",
        featuredDecisions: [],
        highlights: [],
        missingSources: [],
        projectBriefCount: 0,
        ...companionExtras,
      },
      null,
      2,
    ),
    "<<<END_MORNING_COMPANION_JSON>>>",
  ].join("\n");
}

describe("Phase 1 · Clean Audit Wave B Fixes", () => {
  it("P1-07: never fabricates nowMs for stale remote dirty git files, while still catching genuinely recent dirty subdirs", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const staleIso = new Date(nowMs - 30 * DAY_MS).toISOString();
    const oldMs = nowMs - 30 * DAY_MS;
    const recentMs = nowMs - 3600_000;

    const remoteNodeCfg: MachineNodeConfig = {
      nodeId: "node-rem-p107",
      label: "Remote Linux",
      baseUrl: "http://127.0.0.1:41998",
      isLocal: false,
      token: "",
    };
    const localNodeCfg: MachineNodeConfig = {
      nodeId: ctx.machine.machineId,
      label: ctx.machine.displayName,
      baseUrl: f.url,
      isLocal: true,
      token: "",
    };

    const staleProj: ProjectRecord = {
      projectId: "proj-stale-dirty",
      machineId: remoteNodeCfg.nodeId,
      name: "陈旧未提交项目",
      cwd: "/srv/rem/stale-dirty",
      isSystem: false,
      createdAt: staleIso,
      updatedAt: staleIso,
    };
    const recentDirtyProj: ProjectRecord = {
      projectId: "proj-recent-deep-dirty",
      machineId: remoteNodeCfg.nodeId,
      name: "深层近期改动项目",
      cwd: "/srv/rem/recent-deep",
      isSystem: false,
      createdAt: staleIso,
      updatedAt: staleIso,
    };

    const remoteBots: BotRecord[] = [];
    const remoteClient: FleetClientLike = {
      snapshot: async () => ({
        machine: { machineId: remoteNodeCfg.nodeId, hostname: "rem", displayName: "Remote Linux", osKind: "linux" },
        projects: [staleProj, recentDirtyProj],
        threads: [],
        bots: remoteBots,
      }),
      listBots: async () => remoteBots,
      createBot: async (body) => {
        const b: BotRecord = {
          botId: `bot-${randomUUID().slice(0, 8)}`,
          name: body.name,
          mode: body.mode,
          entryId: body.entryId,
          modelId: body.modelId ?? null,
          projectId: body.projectId ?? null,
          enabled: body.enabled ?? true,
          recipeFile: "/tmp/r.md",
          nativeCompactCount: 0,
          maxNativeCompacts: 1,
          compactTriggerRatio: 0.7,
          postCompactRolloverRatio: 0.7,
          fallbackRolloverRatio: 0.85,
          allowedCommands: [],
          status: "idle",
          createdAt: staleIso,
          updatedAt: staleIso,
        };
        remoteBots.push(b);
        return b;
      },
      getProjectGitStatus: async (projectId) => {
        if (projectId === staleProj.projectId) {
          return {
            headCommittedAt: staleIso,
            files: [{ relPath: "legacy-untracked.txt" }, { relPath: "missing-no-stat.ts" }],
          };
        }
        return {
          headCommittedAt: staleIso,
          files: [{ relPath: "a/b/c/d/e/fresh-dirty.ts" }],
        };
      },
      listProjectFiles: async (projectId, dir = "") => {
        if (projectId === staleProj.projectId && dir === "") {
          return {
            entries: [{ name: "legacy-untracked.txt", relPath: "legacy-untracked.txt", isDir: false, mtimeMs: oldMs }],
          };
        }
        if (projectId === recentDirtyProj.projectId && dir === "a/b/c/d/e") {
          return {
            entries: [{ name: "fresh-dirty.ts", relPath: "a/b/c/d/e/fresh-dirty.ts", isDir: false, mtimeMs: recentMs }],
          };
        }
        return { entries: [] };
      },
      listRooms: async () => [],
    };

    const fleet = await ensureActiveProjectAssistants(
      {
        ...buildOrchCtx(f),
        nodeConfigs: () => [localNodeCfg, remoteNodeCfg],
      },
      {
        nowMs,
        allowedBusinessRoots: [staleProj.cwd, recentDirtyProj.cwd],
        probeNodes: async () => ({
          localNodeId: localNodeCfg.nodeId,
          nodes: [
            makeOnlineStatus(localNodeCfg.nodeId, localNodeCfg.label, true, nowMs),
            makeOnlineStatus(remoteNodeCfg.nodeId, remoteNodeCfg.label, false, nowMs),
          ],
        }),
        createRemoteClient: () => remoteClient,
      },
    );

    expect(fleet.activeProjects.some((p) => p.project.projectId === staleProj.projectId)).toBe(false);
    expect(fleet.excludedProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: staleProj.projectId, reason: "inactive_over_14d" }),
      ]),
    );
    expect(fleet.activeProjects.some((p) => p.project.projectId === recentDirtyProj.projectId)).toBe(true);
    expect(
      fleet.activeProjects.find((p) => p.project.projectId === recentDirtyProj.projectId)?.recentFilePaths,
    ).toContain("a/b/c/d/e/fresh-dirty.ts");
  });

  it("P1-08: extractLatestAssistantReply and MorningBriefingOrchestrator never fall back to yesterday's reply when current turn produces empty reply", async () => {
    const yesterdayItems: TranscriptItem[] = [
      { itemId: "u-yest", threadId: "t1", type: "user", text: "昨日取材指令", createdAt: "2026-12-13T07:50:00Z" },
      { itemId: "a-yest", threadId: "t1", type: "assistant", text: "昨日简报：全部完成", createdAt: "2026-12-13T07:51:00Z" },
      { itemId: "u-today", threadId: "t1", type: "user", text: "今日取材指令", createdAt: "2026-12-14T07:50:00Z" },
      { itemId: "a-empty", threadId: "t1", type: "assistant", text: "   ", createdAt: "2026-12-14T07:50:10Z" },
      { itemId: "a-cb", threadId: "t1", type: "assistant", text: "[子代理完工回传] 已完成", createdAt: "2026-12-14T07:50:20Z" },
    ];
    expect(
      extractLatestAssistantReply(yesterdayItems, {
        afterItemId: "a-yest",
        priorItemIds: new Set(["u-yest", "a-yest"]),
        promptText: "今日取材指令",
      }),
    ).toBe("");
    expect(extractLatestAssistantReply(yesterdayItems, { promptText: "不存在的指令" })).toBe("");

    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day = "2026-12-14";
    const nowMs = Date.parse(`${day}T07:50:00+08:00`);
    const bizDir = makeTmpDir("p1-08-biz-");
    const proj = ctx.db.createProject(ctx.machine.machineId, "锚定测试项目", bizDir, false);
    const userThread = ctx.db.createThread(proj.projectId, "mock", "近期工作");
    ctx.db.update(userThread.threadId, { lastActivityAt: new Date(nowMs - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: userThread.threadId, type: "user", text: "请汇总项目进展与待办。",
      creationSource: "user", createdAt: new Date(nowMs - DAY_MS).toISOString(),
    });

    const bot = ctx.bots.create({
      name: "锚定测试项目 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: PROJECT_ASSISTANT_RECIPE_MARKER,
    });
    const botThread = ctx.db.createThread(proj.projectId, PROJECT_ASSISTANT_ENTRY_ID, bot.name, PROJECT_ASSISTANT_MODEL_ID, {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
    });
    ctx.db.updateBot(bot.botId, { activeThreadId: botThread.threadId });
    ctx.store.append({
      itemId: "u-prev-day",
      threadId: botThread.threadId,
      type: "user",
      text: "昨日晨报取材",
      creationSource: "schedule",
      createdAt: "2026-12-13T07:50:00Z",
    });
    ctx.store.append({
      itemId: "a-prev-day",
      threadId: botThread.threadId,
      type: "assistant",
      text: "昨日旧简报内容（绝不能当成今日简报）",
      createdAt: "2026-12-13T07:51:00Z",
    });

    vi.spyOn(ctx.bots, "sendMessage").mockImplementation(async (_botId, req) => {
      ctx.store.append({
        itemId: "u-today-turn",
        threadId: botThread.threadId,
        type: "user",
        text: req.text,
        creationSource: "schedule",
        createdAt: new Date(nowMs).toISOString(),
      });
      // Model settles idle without writing any new assistant reply!
      return {
        bot: ctx.bots.get(bot.botId),
        thread: ctx.db.thread(botThread.threadId),
        runId: randomUUID(),
        queued: false,
        deduplicated: false,
      };
    });

    const orchestrator = new MorningBriefingOrchestrator(buildOrchCtx(f));
    const res = await orchestrator.orchestrate({
      day,
      nowMs,
      allowedBusinessRoots: [bizDir],
      runMorningEditor: async ({ day: d, briefs }) => {
        expect(briefs).toHaveLength(0);
        return { threadId: "ed-p108", text: makeEditorOutput(d, `# 每日晨报 ${d}\n\n- 缺稿透传。`) };
      },
    });

    const cpPath = morningBriefCheckpointPath(ctx.dir, day, ctx.machine.machineId, proj.projectId);
    expect(fs.existsSync(cpPath)).toBe(false);
    expect(res.missingSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceKind: "project_assistant",
          projectId: proj.projectId,
          reason: expect.stringContaining("未返回有效简报正文"),
        }),
      ]),
    );
  });

  it("P1-09: splits partial vs complete finalization lock, supports 15m backoff + max 3 auto retries, and aborts overwrite if concurrently finalized", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const bizDir = makeTmpDir("p1-09-biz-");
    const proj = ctx.db.createProject(ctx.machine.machineId, "恢复调度项目", bizDir, false);
    const t = ctx.db.createThread(proj.projectId, "mock", "活跃工作");
    const day14 = "2026-12-14";
    const t0750 = Date.parse(`${day14}T07:50:00+08:00`);
    ctx.db.update(t.threadId, { lastActivityAt: new Date(t0750 - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: t.threadId, type: "user", text: "请整理恢复调度的进展。",
      creationSource: "user", createdAt: new Date(t0750 - DAY_MS).toISOString(),
    });

    // 1. Partial state (markdown only, missing companion JSON) -> NOT treated as complete finalization lock
    ctx.memory.writeDoc(morningReportRelPath(day14), "# 残缺晨报（无 companion）", { by: "test", summary: "partial" });
    const partialRead = readFinalizedMorningBriefing(ctx.memory, day14);
    expect(partialRead.exists).toBe(true);
    expect(partialRead.complete).toBe(false);

    // 2. tickAutoSchedule failure -> 15m backoff -> auto retry up to 3 times -> manual orchestrate still works & reuses checkpoint
    let briefCalls = 0;
    let shouldFailEditor = true;
    const orch = new MorningBriefingOrchestrator(buildOrchCtx(f), {
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async () => {
        briefCalls++;
        return { threadId: "b-p109", text: "- 简报已落盘。" };
      },
      runMorningEditor: async ({ day: d, briefs }) => {
        if (shouldFailEditor) throw new Error("Temporary editor failure");
        return {
          threadId: "ed-p109",
          text: makeEditorOutput(d, `# 每日晨报 ${d}\n\n- 恢复定稿成功。`, { projectBriefCount: briefs.length }),
        };
      },
    });

    await expect(orch.tickAutoSchedule(t0750)).rejects.toThrow("Temporary editor failure");
    expect(briefCalls).toBe(1);
    expect(await orch.tickAutoSchedule(t0750 + 5 * 60_000)).toEqual({
      triggered: false,
      day: day14,
      reason: "retry_backoff",
    });

    // Retry #1 (+16m) fails again, Retry #2 (+32m) succeeds and reuses checkpoint (0 extra assistant calls!)
    await expect(orch.tickAutoSchedule(t0750 + 16 * 60_000)).rejects.toThrow("Temporary editor failure");
    expect(briefCalls).toBe(1);
    shouldFailEditor = false;
    const retryOk = await orch.tickAutoSchedule(t0750 + 32 * 60_000);
    expect(retryOk).toEqual({ triggered: true, day: day14, reason: "scheduled_retry" });
    expect(briefCalls).toBe(1);
    expect(readFinalizedMorningBriefing(ctx.memory, day14).complete).toBe(true);
    expect(await orch.tickAutoSchedule(t0750 + 40 * 60_000)).toEqual({
      triggered: false,
      day: day14,
      reason: "already_finalized",
    });

    // 3. Max 3 automatic retries cap on day15
    const day15 = "2026-12-15";
    const d15_0750 = Date.parse(`${day15}T07:50:00+08:00`);
    ctx.db.update(t.threadId, { lastActivityAt: new Date(d15_0750 - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: t.threadId, type: "user", text: "请继续检查自动重试的恢复情况。",
      creationSource: "user", createdAt: new Date(d15_0750 - DAY_MS).toISOString(),
    });
    shouldFailEditor = true;
    await expect(orch.tickAutoSchedule(d15_0750)).rejects.toThrow("Temporary editor failure");
    await expect(orch.tickAutoSchedule(d15_0750 + 20 * 60_000)).rejects.toThrow("Temporary editor failure");
    await expect(orch.tickAutoSchedule(d15_0750 + 40 * 60_000)).rejects.toThrow("Temporary editor failure");
    await expect(orch.tickAutoSchedule(d15_0750 + 60 * 60_000)).rejects.toThrow("Temporary editor failure");
    expect(await orch.tickAutoSchedule(d15_0750 + 80 * 60_000)).toEqual({
      triggered: false,
      day: day15,
      reason: "retry_limit_reached",
    });

    // Manual trigger still succeeds after auto retry cap
    shouldFailEditor = false;
    const manualRes = await orch.orchestrate({ day: day15, nowMs: d15_0750 + 90 * 60_000 });
    expect(manualRes.status).toBe("finalized");

    // 4. Pre-commit race check: concurrent writer finalizes day16 before applyBatchChanges
    const day16 = "2026-12-16";
    const d16_0750 = Date.parse(`${day16}T07:50:00+08:00`);
    ctx.store.append({
      itemId: randomUUID(), threadId: t.threadId, type: "user", text: "请核对并发定稿的处理结果。",
      creationSource: "user", createdAt: new Date(d16_0750 - DAY_MS).toISOString(),
    });
    const raceWinnerMd = `# 每日晨报 ${day16}\n\n- 并发先行定稿（严禁覆盖）。`;
    const raceWinnerComp = MorningCompanion.parse({
      schemaVersion: 1,
      date: day16,
      finalizedAt: `${day16}T07:51:00.000Z`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    const raceRes = await orch.orchestrate({
      day: day16,
      nowMs: d16_0750,
      runMorningEditor: async ({ day: d }) => {
        ctx.memory.applyBatchChanges(
          [
            { relPath: morningReportRelPath(d), content: raceWinnerMd },
            { relPath: morningCompanionRelPath(d), content: JSON.stringify(raceWinnerComp, null, 2) },
          ],
          { by: "concurrent-node", summary: "winner" },
        );
        return { threadId: "ed-loser", text: makeEditorOutput(d, `# 每日晨报 ${d}\n\n- 后发覆写稿`) };
      },
    });
    expect(raceRes.status).toBe("already_finalized");
    expect(raceRes.reusedFinalized).toBe(true);
    expect(ctx.memory.readDoc(morningReportRelPath(day16)).content).toBe(raceWinnerMd);
  });

  it("P2-06: exits local and remote polling immediately on waiting_approval or pendingQuestion without auto-approving", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day = "2026-12-14";
    const nowMs = Date.parse(`${day}T07:50:00+08:00`);
    const localDir = makeTmpDir("p2-06-local-");
    const projLocal = ctx.db.createProject(ctx.machine.machineId, "本地审批项目", localDir, false);
    const tLocal = ctx.db.createThread(projLocal.projectId, "mock", "本地任务");
    ctx.db.update(tLocal.threadId, { lastActivityAt: new Date(nowMs - 1000_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: tLocal.threadId, type: "user", text: "请汇总本地任务的审批进展。",
      creationSource: "user", createdAt: new Date(nowMs - DAY_MS).toISOString(),
    });

    const localBot = ctx.bots.create({
      name: "本地审批项目 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: projLocal.projectId,
      enabled: true,
      recipeContent: PROJECT_ASSISTANT_RECIPE_MARKER,
    });
    const localBriefThread = ctx.db.createThread(
      projLocal.projectId,
      PROJECT_ASSISTANT_ENTRY_ID,
      localBot.name,
      PROJECT_ASSISTANT_MODEL_ID,
      { originKind: "bot", originId: localBot.botId, botId: localBot.botId },
    );
    ctx.db.updateBot(localBot.botId, { activeThreadId: localBriefThread.threadId });

    vi.spyOn(ctx.bots, "sendMessage").mockImplementation(async () => {
      // Simulate mid-turn transition to waiting_approval (while engine might even still report busy)
      ctx.db.update(localBriefThread.threadId, { status: "waiting_approval" });
      return {
        bot: ctx.bots.get(localBot.botId),
        thread: ctx.db.thread(localBriefThread.threadId),
        runId: randomUUID(),
        queued: false,
        deduplicated: false,
      };
    });
    const resolveSpy = vi.spyOn(ctx.engine, "resolve");
    const answerSpy = vi.spyOn(ctx.engine, "answerQuestion");

    const remoteNodeCfg: MachineNodeConfig = {
      nodeId: "node-rem-p206",
      label: "Remote Mac",
      baseUrl: "http://127.0.0.1:41997",
      isLocal: false,
      token: "",
    };
    const localNodeCfg: MachineNodeConfig = {
      nodeId: ctx.machine.machineId,
      label: ctx.machine.displayName,
      baseUrl: f.url,
      isLocal: true,
      token: "",
    };
    const remProj: ProjectRecord = {
      projectId: "proj-rem-question",
      machineId: remoteNodeCfg.nodeId,
      name: "远端提问项目",
      cwd: "/srv/rem/q-proj",
      isSystem: false,
      createdAt: new Date(nowMs - 3600_000).toISOString(),
      updatedAt: new Date(nowMs - 3600_000).toISOString(),
    };
    const remBot: BotRecord = {
      botId: "bot-rem-p206",
      name: "远端提问项目 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: remProj.projectId,
      enabled: true,
      isProjectAssistant: true,
      recipeFile: "/tmp/rem.md",
      nativeCompactCount: 0,
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.7,
      postCompactRolloverRatio: 0.7,
      fallbackRolloverRatio: 0.85,
      status: "idle",
      allowedCommands: [],
      createdAt: new Date(nowMs - 3600_000).toISOString(),
      updatedAt: new Date(nowMs - 3600_000).toISOString(),
    };
    const remThread: ThreadRecord = {
      threadId: "t-rem-q-1",
      projectId: remProj.projectId,
      entryId: "mock",
      title: "远端讨论",
      status: "idle",
      archived: false,
      originKind: "user",
      queuedCount: 0,
      createdAt: new Date(nowMs - DAY_MS).toISOString(),
      updatedAt: new Date(nowMs - 1800_000).toISOString(),
      lastActivityAt: new Date(nowMs - 1800_000).toISOString(),
    };
    const remUserItems: TranscriptItem[] = [{
      itemId: "u-rem-p206-yesterday", threadId: remThread.threadId, type: "user", text: "请汇总远端任务的提问进展。",
      creationSource: "user", createdAt: new Date(nowMs - DAY_MS).toISOString(),
    }];
    let remotePollCount = 0;

    const orchestrator = new MorningBriefingOrchestrator({
      ...buildOrchCtx(f),
      nodeConfigs: () => [localNodeCfg, remoteNodeCfg],
      nodeStatus: async () => ({
        localNodeId: localNodeCfg.nodeId,
        nodes: [
          makeOnlineStatus(localNodeCfg.nodeId, localNodeCfg.label, true, nowMs),
          makeOnlineStatus(remoteNodeCfg.nodeId, remoteNodeCfg.label, false, nowMs),
        ],
      }),
    });

    const res = await orchestrator.orchestrate({
      day,
      nowMs,
      allowedBusinessRoots: [localDir, remProj.cwd],
      createRemoteBriefClient: () => ({
        snapshot: async () => ({
          machine: { machineId: remoteNodeCfg.nodeId, hostname: "rm", displayName: "Remote Mac", osKind: "mac" },
          projects: [remProj],
          threads: [remThread],
          bots: [remBot],
        }),
        listBots: async () => [remBot],
        createBot: async () => remBot,
        getThreadDetail: async (tid, _sig, page) => {
          if (tid === remThread.threadId) return { thread: remThread, items: remUserItems };
          if (page?.userOnly) return { thread: remThread, items: [] };
          remotePollCount++;
          return {
            thread: { ...remThread, threadId: tid, status: "running", waitingQuestion: true },
            items: [],
            pendingQuestion: { toolCallId: "q-1", status: "pending", createdAt: new Date(nowMs).toISOString(), questions: [] },
          };
        },
        sendBotMessage: async () => ({
          bot: remBot,
          thread: { ...remThread, threadId: "t-rem-brief", status: "running" },
          runId: "r-1",
          queued: false,
          deduplicated: false,
        }),
      }),
      runMorningEditor: async ({ day: d, briefs, missingSources }) => {
        expect(briefs).toHaveLength(2);
        expect(briefs.every((b) => b.status === "busy_user_fallback")).toBe(true);
        expect(missingSources.filter((m) => m.sourceKind === "project_assistant")).toHaveLength(2);
        return { threadId: "ed-p206", text: makeEditorOutput(d, `# 每日晨报 ${d}\n\n- 人工等待已降级。`) };
      },
    });

    expect(res.status).toBe("finalized");
    expect(remotePollCount).toBe(1);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(answerSpy).not.toHaveBeenCalled();
    expect(res.missingSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: projLocal.projectId, reason: expect.stringContaining("等待人工确认/回答") }),
        expect.objectContaining({ projectId: remProj.projectId, reason: expect.stringContaining("等待人工确认/回答") }),
      ]),
    );
  });

  it("P2-07: caches projectId->assistantBotId in memory with O(1) snapshot lookup and refreshes on create/update/delete", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const bizDir = makeTmpDir("p2-07-cache-");
    const projects: ProjectRecord[] = [];
    for (let i = 0; i < 6; i++) {
      const dir = path.join(bizDir, `p-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      projects.push(ctx.db.createProject(ctx.machine.machineId, `CacheProj-${i}`, dir, false));
    }
    const bot = ctx.bots.create({
      name: "CacheProj-0 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: projects[0]!.projectId,
      enabled: true,
      recipeContent: PROJECT_ASSISTANT_RECIPE_MARKER,
    });

    // Warm the index once, then spy on readFileSync while serializing snapshot across all projects
    expect(findCachedProjectAssistantBot(ctx.bots.list(), projects[0]!.projectId)?.botId).toBe(bot.botId);
    const readSpy = vi.spyOn(fs, "readFileSync");
    const snap = await f.client.snapshot();
    expect(snap.projects.find((p) => p.projectId === projects[0]!.projectId)?.assistantBotId).toBe(bot.botId);
    const recipeReadsDuringSnapshot = readSpy.mock.calls.filter(([filePath]) =>
      String(filePath).includes(`${path.sep}recipes${path.sep}`),
    );
    expect(recipeReadsDuringSnapshot).toHaveLength(0);

    // [旧预期：对绑定非系统项目的项目助手调 deleteBot 成功后缓存失效 → 新预期：绑定非系统项目的项目助手不可删除（返 409），停用及归档所属项目（PATCH /api/projects/:id { archived: true }）立即失效 assistantBotId 缓存 → 依据：W4-A 老板 13:52 拍板]
    await f.client.updateBot(bot.botId, { enabled: false });
    expect((await f.client.snapshot()).projects.find((p) => p.projectId === projects[0]!.projectId)?.assistantBotId).toBeNull();
    await f.client.updateBot(bot.botId, { enabled: true });
    expect((await f.client.snapshot()).projects.find((p) => p.projectId === projects[0]!.projectId)?.assistantBotId).toBe(bot.botId);
    await expect(f.client.deleteBot(bot.botId)).rejects.toMatchObject({ status: 409 });
    expect((await f.client.snapshot()).projects.find((p) => p.projectId === projects[0]!.projectId)?.assistantBotId).toBe(bot.botId);
    await f.client.updateProject(projects[0]!.projectId, { archived: true });
    expect((await f.client.snapshot()).projects.find((p) => p.projectId === projects[0]!.projectId)?.assistantBotId).toBeNull();
  });

  it("P2-08 & P1-04: enforces 4-category contract in prompt & sanitizer and records artifactSha256/artifactMtimeMs on finalized accept_artifact cards", async () => {
    // 1. Prompt contract + 6000-char overview preservation
    const tailMarker = "OVERVIEW_TAIL_MARKER_4200";
    const longOverview = "待定背景。".repeat(700) + tailMarker;
    expect(longOverview.length).toBeGreaterThan(3000);
    const prompt = buildMorningEditorPrompt({
      day: "2026-12-14",
      briefs: [],
      missingSources: [],
      roomsSummary: [],
      orphanThreads: [],
      radarSummary: "",
      clipsSummary: "",
      opsAnomalies: { renewalAlerts: [], activeAlerts: [], unresolvedNotifications: [] },
      answeredIds: new Set(),
      snoozedIds: new Set(),
      overviewPendingText: longOverview,
    });
    expect(prompt).toContain("direction");
    expect(prompt).toContain("authorize_once");
    expect(prompt).toContain("answer_question");
    expect(prompt).toContain("accept_artifact");
    expect(prompt).toContain(tailMarker);

    // 2. Defensive sanitization cleans blank approvalId and strips/downgrades mismatched authorize_once fields
    const built = sanitizeAndBuildCompanion({
      rawCompanion: {
        featuredDecisions: [
          {
            decisionId: "dec-dir-dirty",
            category: "direction",
            title: "方向选择",
            summary: "主编误填了 approvalId 和 authorize_once",
            options: [
              { optionId: "o1", label: "选A", decisionText: "选A", kind: "authorize_once", resolution: "confirmed" },
            ],
            locator: { projectName: "Core", approvalId: "APP-MISTAKEN" },
          },
          {
            decisionId: "dec-blank-app",
            category: "answer_question",
            title: "空白 approvalId",
            summary: "空字符串应清洗为 undefined",
            options: [{ optionId: "o2", label: "回答", decisionText: "回答", kind: "decide" }],
            locator: { projectName: "Core", approvalId: "   " },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      },
      day: "2026-12-14",
      nowIso: "2026-12-14T08:00:00Z",
      missingSources: [],
      briefCount: 1,
      answeredIds: new Set(),
      snoozedIds: new Set(),
    });
    expect(built.featuredDecisions).toHaveLength(2);
    expect(built.featuredDecisions[0]?.locator.approvalId).toBeUndefined();
    expect(built.featuredDecisions[0]?.options[0]?.kind).toBe("decide");
    expect(built.featuredDecisions[0]?.options[0]?.resolution).toBeUndefined();
    expect(built.featuredDecisions[1]?.locator.approvalId).toBeUndefined();

    // 3. P1-04: Orchestrator records real artifactSha256 & artifactMtimeMs for local accept_artifact files
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const bizDir = makeTmpDir("p2-08-artifact-");
    const outDir = path.join(bizDir, "output");
    fs.mkdirSync(outDir, { recursive: true });
    const artifactFile = path.join(outDir, "final-v2.txt");
    const artifactContent = "verified-deliverable-v2\n";
    fs.writeFileSync(artifactFile, artifactContent, "utf8");
    const expectedSha = createHash("sha256").update(artifactContent).digest("hex");
    const expectedMtime = Math.trunc(fs.statSync(artifactFile).mtimeMs);

    const proj = ctx.db.createProject(ctx.machine.machineId, "成品验收项目", bizDir, false);
    const day = "2026-12-14";
    const orchestrator = new MorningBriefingOrchestrator(buildOrchCtx(f));
    const res = await orchestrator.orchestrate({
      day,
      nowMs: Date.parse(`${day}T07:50:00+08:00`),
      runMorningEditor: async ({ day: d }) => ({
        threadId: "ed-artifact",
        text: makeEditorOutput(d, `# 每日晨报 ${d}\n\n- 成品验收。`, {
          featuredDecisions: [
            {
              decisionId: "dec-art-v2",
              category: "accept_artifact",
              title: "验收 final-v2.txt",
              summary: "请验收 v2 成品",
              options: [
                { optionId: "acc", label: "验收通过", decisionText: "验收通过", kind: "accept_artifact" },
              ],
              locator: {
                projectId: proj.projectId,
                projectName: proj.name,
                artifactRelPath: "output/final-v2.txt",
                artifactVersion: "v2",
              },
            },
            {
              decisionId: "dec-art-escape",
              category: "accept_artifact",
              title: "越界路径不应计算散列",
              summary: "安全测试",
              options: [],
              locator: {
                projectId: proj.projectId,
                projectName: proj.name,
                artifactRelPath: "../../etc/passwd",
                artifactVersion: "v1",
              },
            },
          ],
        }),
      }),
    });

    const artCard = res.companion?.featuredDecisions.find((d) => d.decisionId === "dec-art-v2");
    expect(artCard?.locator.artifactSha256).toBe(expectedSha);
    expect(artCard?.locator.artifactMtimeMs).toBe(expectedMtime);

    const escapeCard = res.companion?.featuredDecisions.find((d) => d.decisionId === "dec-art-escape");
    expect(escapeCard?.locator.artifactSha256).toBeUndefined();
    expect(escapeCard?.locator.artifactMtimeMs).toBeUndefined();
  });
});
