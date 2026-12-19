import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { syncFeishuEnabledConfig } from "../src/kernel/feishuEvents";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import {
  MorningBriefingOrchestrator,
  morningReportRelPath,
  type MorningOrchestratorContext,
} from "../src/kernel/memory/morningOrchestrator";
import {
  DAY_MS,
  PROJECT_ASSISTANT_ENTRY_ID,
  PROJECT_ASSISTANT_MODEL_ID,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  ensureActiveProjectAssistants,
  isDedicatedProjectAssistantBot,
  type FleetClientLike,
} from "../src/kernel/memory/projectAssistantFleet";
import type { KernelContext } from "../src/kernel/modules/context";
import { writeUnifiedFeishuSecret } from "../src/kernel/ops/feishuAlert";
import {
  MorningCompanion,
  MorningDecisionsLedgerDoc,
} from "../src/shared/contracts/morningCompanion";
import type { DiscussionRoom } from "../src/shared/contracts/rooms";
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeTmpDir(prefix = "syn-batch2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getKernelCtx(f: Awaited<ReturnType<typeof fixture>>): KernelContext {
  return (f.kernel.moduleHost as unknown as { lastCtx: KernelContext }).lastCtx;
}

function buildOrchestratorCtxFromFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  osKindOverride: "wsl" | "mac" | "linux" | "win" = "mac",
): MorningOrchestratorContext {
  const ctx = getKernelCtx(f);
  return {
    dir: ctx.dir,
    machine: { ...ctx.machine, osKind: osKindOverride },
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

function makeMockEditorOutput(params: {
  day: string;
  markdown: string;
  featuredDecisions?: MorningCompanion["featuredDecisions"];
  missingSources?: MorningCompanion["missingSources"];
  projectBriefCount?: number;
}): string {
  const companion: MorningCompanion = {
    schemaVersion: 1,
    date: params.day,
    finalizedAt: `${params.day}T07:52:00.000Z`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: params.featuredDecisions ?? [],
    highlights: [],
    missingSources: params.missingSources ?? [],
    projectBriefCount: params.projectBriefCount ?? 0,
  };
  return [
    "<<<MORNING_MARKDOWN>>>",
    params.markdown,
    "<<<END_MORNING_MARKDOWN>>>",
    "",
    "<<<MORNING_COMPANION_JSON>>>",
    JSON.stringify(companion, null, 2),
    "<<<END_MORNING_COMPANION_JSON>>>",
  ].join("\n");
}

function makeOnlineNodeStatus(nodeId: string, label: string, isLocal: boolean, nowMs: number): KernelNodeStatus {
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

describe("Phase 1 · Astra Adjudicated Batch 2 & KB Mount Fixes", () => {
  it("P1-04: tickAutoSchedule skips 07:49, runs project assistants then Astra editor once at 07:50, auto-sends Feishu digest, and resends with 0 LLM calls", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const bizDir = makeTmpDir("p1-04-biz-");
    const proj = ctx.db.createProject(ctx.machine.machineId, "定时晨报项目", bizDir, false);
    const thread = ctx.db.createThread(proj.projectId, "mock", "近期工作");
    const t0749 = Date.parse("2026-12-14T07:49:00+08:00");
    const t0750 = Date.parse("2026-12-14T07:50:00+08:00");
    const t0755 = Date.parse("2026-12-14T07:55:00+08:00");
    ctx.db.update(thread.threadId, { lastActivityAt: new Date(t0749 - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(),
      threadId: thread.threadId,
      type: "user",
      text: "请在明早晨报汇总定时调度验证的进展。",
      creationSource: "user",
      createdAt: new Date(t0750 - DAY_MS).toISOString(),
    });

    syncFeishuEnabledConfig(ctx.dir, true);
    writeUnifiedFeishuSecret(ctx.dir, { webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-p1-04" });

    const callOrder: string[] = [];
    let assistantCalls = 0;
    let editorCalls = 0;
    const sentDigests: string[] = [];

    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f), {
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async ({ assistant }) => {
        assistantCalls++;
        callOrder.push(`assistant:${assistant.project.projectId}`);
        return { threadId: "brief-p1-04", text: "- 完成定时调度验证。" };
      },
      runMorningEditor: async ({ day, briefs }) => {
        editorCalls++;
        callOrder.push("editor");
        expect(briefs).toHaveLength(1);
        return {
          threadId: "editor-p1-04",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n- 定时晨报项目：已完成今日梳理。`,
            projectBriefCount: briefs.length,
          }),
        };
      },
      sendFeishuDigest: async ({ digestText }) => {
        sentDigests.push(digestText);
      },
    });

    // Secondary non-Mac node skips automatic 07:50 trigger so dual-machine deployment never double-fires
    const linuxOrchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f, "linux"), {
      allowedBusinessRoots: [bizDir],
    });
    expect(await linuxOrchestrator.tickAutoSchedule(t0750)).toEqual({
      triggered: false,
      day: "2026-12-14",
      reason: "not_orchestrator_owner",
    });

    // 07:49 Asia/Shanghai on Mac owner -> no-op
    const early = await orchestrator.tickAutoSchedule(t0749);
    expect(early).toEqual({ triggered: false, day: "2026-12-14", reason: "before_0750" });
    expect(assistantCalls).toBe(0);
    expect(editorCalls).toBe(0);
    expect(sentDigests).toHaveLength(0);

    // 07:50 Asia/Shanghai -> triggers assistants then Astra editor once + sends Feishu digest
    const fired = await orchestrator.tickAutoSchedule(t0750);
    expect(fired).toEqual({ triggered: true, day: "2026-12-14", reason: "scheduled_0750" });
    expect(callOrder).toEqual([`assistant:${proj.projectId}`, "editor"]);
    expect(assistantCalls).toBe(1);
    expect(editorCalls).toBe(1);
    expect(sentDigests).toHaveLength(1);
    expect(sentDigests[0]).toContain("【Syn 每日晨报 · 2026-12-14】");
    expect(ctx.memory.readOptional(morningReportRelPath("2026-12-14"))).toContain("已完成今日梳理");

    // 07:55 same day -> already finalized, 0 reruns
    const secondTick = await orchestrator.tickAutoSchedule(t0755);
    expect(secondTick).toEqual({ triggered: false, day: "2026-12-14", reason: "already_finalized" });
    expect(assistantCalls).toBe(1);
    expect(editorCalls).toBe(1);

    // Manual Feishu resend uses finalized KB manuscript with 0 extra LLM calls
    const resend = await orchestrator.sendFeishuDigestForDay("2026-12-14");
    expect(resend.sent).toBe(true);
    expect(sentDigests).toHaveLength(2);
    expect(assistantCalls).toBe(1);
    expect(editorCalls).toBe(1);

    // Disabled Feishu skips sending cleanly
    syncFeishuEnabledConfig(ctx.dir, false);
    const disabledResend = await orchestrator.sendFeishuDigestForDay("2026-12-14");
    expect(disabledResend.sent).toBe(false);
    expect(disabledResend.reason).toBe("feishu_disabled");
    expect(sentDigests).toHaveLength(2);

    // Failure at 07:50 enters 15-minute retry backoff instead of tight-looping on 07:55 tick
    const day15_0750 = Date.parse("2026-12-15T07:50:00+08:00");
    const day15_0755 = Date.parse("2026-12-15T07:55:00+08:00");
    ctx.store.append({
      itemId: randomUUID(),
      threadId: thread.threadId,
      type: "user",
      text: "请在明早晨报继续汇总调度验证进展。",
      creationSource: "user",
      createdAt: new Date(day15_0750 - DAY_MS).toISOString(),
    });
    const failingOrchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f), {
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async () => ({ threadId: "brief-day15", text: "- ok" }),
      runMorningEditor: async () => {
        throw new Error("Simulated editor outage");
      },
    });
    await expect(failingOrchestrator.tickAutoSchedule(day15_0750)).rejects.toThrow("Simulated editor outage");
    const noLoop = await failingOrchestrator.tickAutoSchedule(day15_0755);
    expect(noLoop).toEqual({ triggered: false, day: "2026-12-15", reason: "retry_backoff" });
  });

  it("P1-05: excludes projects with assistantDisabled: true even when they have fresh threads, creating 0 bots", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const disabledDir = makeTmpDir("p1-05-disabled-");
    const enabledDir = makeTmpDir("p1-05-enabled-");

    const pDisabled = ctx.db.createProject(ctx.machine.machineId, "禁用助手项目", disabledDir, false);
    const pEnabled = ctx.db.createProject(ctx.machine.machineId, "启用助手项目", enabledDir, false);
    const tDisabled = ctx.db.createThread(pDisabled.projectId, "mock", "禁用项目内普通对话");
    const tEnabled = ctx.db.createThread(pEnabled.projectId, "mock", "启用项目内普通对话");
    const recentIso = new Date(nowMs - 3600_000).toISOString();
    ctx.db.update(tDisabled.threadId, { lastActivityAt: recentIso });
    ctx.db.update(tEnabled.threadId, { lastActivityAt: recentIso });

    const baseMetaProject = ctx.engine.meta.project.bind(ctx.engine.meta);
    ctx.engine.meta.project = (p, state, global) => {
      const projected = baseMetaProject(p, state, global);
      return p.projectId === pDisabled.projectId ? { ...projected, assistantDisabled: true } : projected;
    };

    const botsBefore = ctx.bots.list().length;
    const fleet = await ensureActiveProjectAssistants(buildOrchestratorCtxFromFixture(f), {
      nowMs,
      allowedBusinessRoots: [disabledDir, enabledDir],
    });

    expect(fleet.excludedProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: pDisabled.projectId, reason: "assistant_disabled" }),
      ]),
    );
    expect(fleet.activeProjects.some((p) => p.project.projectId === pDisabled.projectId)).toBe(false);
    expect(fleet.assistants.some((a) => a.project.projectId === pDisabled.projectId)).toBe(false);
    expect(fleet.activeProjects.some((p) => p.project.projectId === pEnabled.projectId)).toBe(true);
    expect(ctx.bots.list().filter((b) => b.projectId === pDisabled.projectId)).toHaveLength(0);
    expect(ctx.bots.list().length).toBe(botsBefore + 1);
  });

  it("P1-06: never hijacks a user's custom persistent Codex or unmarked AGY bot on the project, and provisions a dedicated AGY assistant", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const bizDir = makeTmpDir("p1-06-biz-");
    const proj = ctx.db.createProject(ctx.machine.machineId, "自定义助手共存项目", bizDir, false);
    const thread = ctx.db.createThread(proj.projectId, "mock", "日常开发对话");
    ctx.db.update(thread.threadId, { lastActivityAt: new Date(nowMs - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(),
      threadId: thread.threadId,
      type: "user",
      text: "请核查自定义机器人与专用项目助手的隔离情况。",
      creationSource: "user",
      createdAt: new Date(nowMs - DAY_MS).toISOString(),
    });

    const customCodexBot = ctx.bots.create({
      name: "项目专属 Codex 开发工",
      mode: "persistent",
      entryId: "codex",
      modelId: "gpt-6.3-astra",
      projectId: proj.projectId,
      enabled: true,
      recipeContent: "我是用户手动配置的 Codex 持久化机器人。",
    });
    const customGenericAgyBot = ctx.bots.create({
      name: "自定义 AGY 评审员",
      mode: "persistent",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      projectId: proj.projectId,
      enabled: true,
      recipeContent: "我是普通业务 AGY 持久助手，不是晨报项目助手。",
    });

    expect(isDedicatedProjectAssistantBot(customCodexBot, proj)).toBe(false);
    expect(isDedicatedProjectAssistantBot(customGenericAgyBot, proj)).toBe(false);

    const briefedBotIds: string[] = [];
    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));
    const res = await orchestrator.orchestrate({
      day: "2026-12-14",
      nowMs,
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async ({ assistant }) => {
        briefedBotIds.push(assistant.bot.botId);
        return { threadId: "t-p1-06", text: "- 仅由专用项目助手完成取材。" };
      },
      runMorningEditor: async ({ day, briefs }) => ({
        threadId: "ed-p1-06",
        text: makeMockEditorOutput({ day, markdown: `# 每日晨报 ${day}\n\n- 专用助手隔离正常。`, projectBriefCount: briefs.length }),
      }),
    });

    expect(res.status).toBe("finalized");
    expect(briefedBotIds).toHaveLength(1);
    expect(briefedBotIds[0]).not.toBe(customCodexBot.botId);
    expect(briefedBotIds[0]).not.toBe(customGenericAgyBot.botId);

    const dedicated = ctx.bots.list().find((b) => b.botId === briefedBotIds[0])!;
    expect(dedicated.entryId).toBe(PROJECT_ASSISTANT_ENTRY_ID);
    expect(dedicated.modelId).toBe(PROJECT_ASSISTANT_MODEL_ID);
    expect(dedicated.name).toMatch(/·\s*项目助手$/);
    expect(ctx.bots.getRecipe(dedicated.botId).content).toContain(PROJECT_ASSISTANT_RECIPE_MARKER);
    expect(isDedicatedProjectAssistantBot(dedicated, proj)).toBe(true);
  });

  it("P1-07: excludes morning assistant's own scheduled briefing runs from 14-day activity so a stalled project exits on day 15", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-15T07:50:00+08:00");
    const staleDir = makeTmpDir("p1-07-stalled-");
    const oldMs = nowMs - 15 * DAY_MS - 3600_000;
    const oldIso = new Date(oldMs).toISOString();
    const recentIso = new Date(nowMs - 3600_000).toISOString();

    const proj = ctx.db.createProject(ctx.machine.machineId, "停滞15天项目", staleDir, false);
    const oldUserThread = ctx.db.createThread(proj.projectId, "mock", "15天前旧业务对话");
    ctx.db.sql
      .prepare("UPDATE threads SET created_at = ?, updated_at = ?, last_activity_at = ? WHERE thread_id = ?")
      .run(oldIso, oldIso, oldIso, oldUserThread.threadId);

    const dedicatedBot = ctx.bots.create({
      name: "停滞15天项目 · 项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: proj.projectId,
      enabled: true,
      recipeContent: `专用\n${PROJECT_ASSISTANT_RECIPE_MARKER}`,
    });

    // Dedicated assistant's own scheduled briefing thread refreshed yesterday & today
    const briefingThread = ctx.db.createThread(proj.projectId, PROJECT_ASSISTANT_ENTRY_ID, "停滞15天项目 · 项目助手", PROJECT_ASSISTANT_MODEL_ID, {
      originKind: "bot",
      originId: dedicatedBot.botId,
      botId: dedicatedBot.botId,
    });
    ctx.db.update(briefingThread.threadId, { lastActivityAt: recentIso });
    ctx.store.append({
      itemId: randomUUID(),
      threadId: briefingThread.threadId,
      type: "user",
      text: "你是「停滞15天项目」的持久化项目助手（晨报取材模式 · 2026-12-15）。",
      creationSource: "schedule",
      createdAt: recentIso,
    });

    // Also a schedule-origin thread without botId
    const schedThread = ctx.db.createThread(proj.projectId, PROJECT_ASSISTANT_ENTRY_ID, "定时任务", PROJECT_ASSISTANT_MODEL_ID, {
      originKind: "schedule",
      originId: "sched-1",
    });
    ctx.db.update(schedThread.threadId, { lastActivityAt: recentIso });

    // Backdate directory & files older than 14 days
    fs.utimesSync(staleDir, new Date(oldMs), new Date(oldMs));

    const day15Fleet = await ensureActiveProjectAssistants(buildOrchestratorCtxFromFixture(f), {
      nowMs,
      allowedBusinessRoots: [staleDir],
    });
    expect(day15Fleet.activeProjects.some((p) => p.project.projectId === proj.projectId)).toBe(false);
    expect(day15Fleet.excludedProjects).toEqual(
      expect.arrayContaining([expect.objectContaining({ projectId: proj.projectId, reason: "inactive_over_14d" })]),
    );

    // A genuine user message inside the 14-day window brings the project back into activeProjects
    ctx.store.append({
      itemId: randomUUID(),
      threadId: briefingThread.threadId,
      type: "user",
      text: "请帮我核查一下最近接口状态。",
      creationSource: "user",
      createdAt: recentIso,
    });
    const reactivatedFleet = await ensureActiveProjectAssistants(buildOrchestratorCtxFromFixture(f), {
      nowMs,
      allowedBusinessRoots: [staleDir],
    });
    expect(reactivatedFleet.activeProjects.some((p) => p.project.projectId === proj.projectId)).toBe(true);
  });

  it("P1-08: captures remote committed file via mtimeMs in src/, remote room, remote >600-char user prompt, and cross-node standalone room/orphan thread", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const yesterdayMs = nowMs - DAY_MS;
    const recentIso = new Date(yesterdayMs - 1800_000).toISOString();
    const staleIso = new Date(nowMs - 20 * DAY_MS).toISOString();

    const remoteNodeCfg: MachineNodeConfig = {
      nodeId: "node-win-wsl",
      label: "Windows WSL",
      baseUrl: "http://127.0.0.1:41999",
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

    const projRemoteFile: ProjectRecord = {
      projectId: "proj-remote-src",
      machineId: "node-win-wsl",
      name: "远端提交项目",
      cwd: "/srv/remote/proj-src",
      isSystem: false,
      createdAt: staleIso,
      updatedAt: staleIso,
    };
    const projRemoteRoom: ProjectRecord = {
      projectId: "proj-remote-room",
      machineId: "node-win-wsl",
      name: "远端讨论项目",
      cwd: "/srv/remote/proj-room",
      isSystem: false,
      createdAt: staleIso,
      updatedAt: staleIso,
    };
    const projRemoteLongPrompt: ProjectRecord = {
      projectId: "proj-remote-long",
      machineId: "node-win-wsl",
      name: "远端长原话项目",
      cwd: "/srv/remote/proj-long",
      isSystem: false,
      createdAt: staleIso,
      updatedAt: recentIso,
    };
    const projRemoteOrphan: ProjectRecord = {
      projectId: "proj-remote-orphan-inactive",
      machineId: "node-win-wsl",
      name: "远端系统杂项",
      cwd: "/srv/remote/sys",
      isSystem: true,
      createdAt: staleIso,
      updatedAt: recentIso,
    };

    const remoteThreads: ThreadRecord[] = [
      {
        threadId: "t-remote-long",
        projectId: projRemoteLongPrompt.projectId,
        entryId: "codex",
        modelId: "gpt-6.3-astra",
        title: "远端需求长对话",
        status: "idle",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        createdAt: recentIso,
        updatedAt: recentIso,
        lastActivityAt: recentIso,
      },
      {
        threadId: "t-remote-orphan",
        projectId: projRemoteOrphan.projectId,
        entryId: "codex",
        modelId: "gpt-6.3-astra",
        title: "远端无归属零散对话",
        status: "idle",
        archived: false,
        originKind: "user",
        queuedCount: 0,
        createdAt: recentIso,
        updatedAt: recentIso,
        lastActivityAt: recentIso,
      },
    ];
    const longQuoteText = "远端用户完整诉求：".repeat(80); // > 600 chars
    expect(longQuoteText.length).toBeGreaterThan(600);

    const remoteRooms: DiscussionRoom[] = [
      {
        roomId: "room-remote-proj",
        title: "远端讨论项目架构评审",
        mode: "blind",
        members: [
          { memberId: "m1", label: "Astra", entryId: "codex" },
          { memberId: "m2", label: "Neon", entryId: "agy" },
        ],
        archived: false,
        trimmedCount: 0,
        messages: [
          {
            messageId: "msg-r1",
            kind: "user",
            roundId: "round-1",
            mode: "blind",
            content: "请核对 远端讨论项目 的迁移边界",
            status: "ok",
            createdAt: recentIso,
          },
        ],
        createdAt: recentIso,
        updatedAt: recentIso,
      },
      {
        roomId: "room-remote-standalone",
        title: "跨端独立讨论组",
        mode: "blind",
        members: [
          { memberId: "m1", label: "Astra", entryId: "codex" },
          { memberId: "m2", label: "Neon", entryId: "agy" },
        ],
        archived: false,
        trimmedCount: 0,
        messages: [
          {
            messageId: "msg-r2",
            kind: "judge_summary",
            roundId: "round-2",
            mode: "blind",
            content: "独立讨论组结论：下周二统一演练恢复流程。",
            status: "ok",
            createdAt: recentIso,
          },
        ],
        createdAt: recentIso,
        updatedAt: recentIso,
      },
    ];
    const remoteBots: BotRecord[] = [];
    const detailCalls: Array<{ threadId: string; userOnly?: boolean }> = [];

    const remoteClient: FleetClientLike = {
      snapshot: async () => ({
        machine: { machineId: "node-win-wsl", hostname: "win", displayName: "Windows WSL", osKind: "wsl" },
        projects: [projRemoteFile, projRemoteRoom, projRemoteLongPrompt, projRemoteOrphan],
        threads: remoteThreads,
        bots: remoteBots,
      }),
      listBots: async () => remoteBots,
      createBot: async (body) => {
        const created: BotRecord = {
          botId: `bot-${randomUUID().slice(0, 8)}`,
          name: body.name,
          mode: body.mode,
          entryId: body.entryId,
          modelId: body.modelId ?? null,
          projectId: body.projectId ?? null,
          enabled: body.enabled ?? true,
          recipeFile: "/tmp/remote-recipe.md",
          nativeCompactCount: 0,
          maxNativeCompacts: 1,
          compactTriggerRatio: 0.7,
          postCompactRolloverRatio: 0.7,
          fallbackRolloverRatio: 0.85,
          allowedCommands: [],
          status: "idle",
          createdAt: recentIso,
          updatedAt: recentIso,
        };
        remoteBots.push(created);
        return created;
      },
      getProjectGitStatus: async () => ({ files: [] }),
      listProjectFiles: async (projectId, dir = "") => {
        if (projectId === projRemoteFile.projectId && dir === "") {
          return { entries: [{ name: "src", relPath: "src", isDir: true }] };
        }
        if (projectId === projRemoteFile.projectId && dir === "src") {
          return {
            entries: [{ name: "committed.ts", relPath: "src/committed.ts", isDir: false, mtimeMs: yesterdayMs - 1200_000 }],
          };
        }
        return { entries: [] };
      },
      listRooms: async () =>
        remoteRooms.map((r) => ({
          roomId: r.roomId,
          title: r.title,
          mode: r.mode,
          members: r.members,
          archived: r.archived,
          messageCount: r.messages.length,
          trimmedCount: r.trimmedCount,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        })),
      getRoom: async (roomId) => remoteRooms.find((r) => r.roomId === roomId)!,
      getThreadDetail: async (threadId, _signal, page) => {
        detailCalls.push({ threadId, userOnly: page?.userOnly });
        const items: TranscriptItem[] =
          threadId === "t-remote-long"
            ? [{ itemId: "item-long-1", threadId, type: "user", text: longQuoteText, creationSource: "user", createdAt: recentIso }]
            : [{ itemId: "item-orph-1", threadId, type: "user", text: "远端独立临时排查记录", creationSource: "user", createdAt: recentIso }];
        return { thread: remoteThreads.find((t) => t.threadId === threadId)!, items };
      },
    };

    const capturedBriefInputs: Array<{ projectId: string; longChars: number[]; prompt: string }> = [];
    let capturedEditorPrompt = "";

    const orchestrator = new MorningBriefingOrchestrator({
      ...buildOrchestratorCtxFromFixture(f),
      nodeConfigs: () => [localNodeCfg, remoteNodeCfg],
      nodeStatus: async () => ({
        localNodeId: localNodeCfg.nodeId,
        nodes: [
          makeOnlineNodeStatus(localNodeCfg.nodeId, localNodeCfg.label, true, nowMs),
          makeOnlineNodeStatus(remoteNodeCfg.nodeId, remoteNodeCfg.label, false, nowMs),
        ],
      }),
    });

    const res = await orchestrator.orchestrate({
      day: "2026-12-14",
      nowMs,
      allowedBusinessRoots: [projRemoteFile.cwd, projRemoteRoom.cwd, projRemoteLongPrompt.cwd],
      createRemoteClient: () => remoteClient,
      runProjectAssistantBrief: async ({ assistant, prompt, longUserMessages }) => {
        capturedBriefInputs.push({
          projectId: assistant.project.projectId,
          longChars: longUserMessages.map((m) => m.chars),
          prompt,
        });
        return { threadId: `brief-${assistant.project.projectId}`, text: `- ${assistant.project.name} 已覆盖。` };
      },
      runMorningEditor: async ({ day, prompt, briefs }) => {
        capturedEditorPrompt = prompt;
        return {
          threadId: "ed-p1-08",
          text: makeMockEditorOutput({ day, markdown: `# 每日晨报 ${day}\n\n- 已收集远端三路线索与跨端讨论。`, projectBriefCount: briefs.length }),
        };
      },
    });

    expect(res.status).toBe("finalized");
    expect(capturedBriefInputs.map((b) => b.projectId).sort()).toEqual(
      [projRemoteFile.projectId, projRemoteRoom.projectId, projRemoteLongPrompt.projectId].sort(),
    );
    expect(capturedBriefInputs.find((b) => b.projectId === projRemoteFile.projectId)?.prompt).toContain("src/committed.ts");
    const longProjBrief = capturedBriefInputs.find((b) => b.projectId === projRemoteLongPrompt.projectId)!;
    expect(longProjBrief.longChars).toEqual([longQuoteText.length]);
    expect(longProjBrief.prompt).toContain("t-remote-long");
    expect(detailCalls.some((c) => c.threadId === "t-remote-long" && c.userOnly === true)).toBe(true);
    expect(capturedEditorPrompt).toContain("跨端独立讨论组");
    expect(capturedEditorPrompt).toContain("下周二统一演练恢复流程");
    expect(capturedEditorPrompt).toContain("远端无归属零散对话");
    expect(capturedEditorPrompt).toContain("远端独立临时排查记录");
  });

  it("P1-09: reads 晨报/decisions.companion.json to exclude cross-device answered decisions (project-scoped) and re-includes them after revoked", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day1 = "2026-12-14";
    const day2 = "2026-12-15";

    const ledgerDoc: MorningDecisionsLedgerDoc = {
      schemaVersion: 1,
      updatedAt: "2026-12-14T01:00:00.000Z",
      receipts: {
        "dec-win-1": {
          decisionId: "dec-win-1",
          status: "decided",
          decisionText: "Windows 端已拍板执行方案 A",
          projectName: "WinProj",
          coveredSubQuestionIds: ["push"],
          decidedAt: "2026-12-14T01:00:00.000Z",
        },
      },
    };
    ctx.memory.writeDoc("晨报/decisions.companion.json", JSON.stringify(ledgerDoc, null, 2), {
      by: "user",
      summary: "Windows 端决定落盘",
    });
    // Also record in legacy morningState to prove revoked in companion ledger overrides legacy state
    ctx.memory.saveMorningAction("dec-win-1", "chg-win", "aud-win");

    let day1AnsweredIds: string[] = [];
    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));
    const resDay1 = await orchestrator.orchestrate({
      day: day1,
      nowMs: Date.parse(`${day1}T07:50:00+08:00`),
      runMorningEditor: async ({ day, answeredDecisionIds }) => {
        day1AnsweredIds = answeredDecisionIds;
        return {
          threadId: "ed-p1-09-d1",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n- 跨端去重测试。`,
            featuredDecisions: [
              {
                decisionId: "dec-win-1",
                category: "direction",
                title: "Windows 已回答项（应过滤）",
                summary: "不应再出现",
                options: [{ optionId: "o1", label: "选A", decisionText: "选A", kind: "decide" }],
                locator: { projectName: "WinProj" },
              },
              {
                decisionId: "dec-other-push",
                subQuestionId: "push",
                category: "authorize_once",
                title: "另一个项目的独立 push 授权（同子问题名不得串项目过滤）",
                summary: "OtherProj 尚未回答",
                options: [{ optionId: "o2", label: "允许", decisionText: "允许", kind: "authorize_once" }],
                locator: { projectName: "OtherProj" },
              },
            ],
          }),
        };
      },
    });

    expect(day1AnsweredIds).toContain("dec-win-1");
    expect(day1AnsweredIds).toContain("WinProj::push");
    expect(resDay1.companion?.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-other-push"]);

    // Now revoke dec-win-1 on Windows and sync 晨报/decisions.companion.json
    const revokedLedger: MorningDecisionsLedgerDoc = {
      schemaVersion: 1,
      updatedAt: "2026-12-15T01:00:00.000Z",
      receipts: {
        "dec-win-1": {
          ...ledgerDoc.receipts["dec-win-1"]!,
          status: "revoked",
          revokedAt: "2026-12-15T01:00:00.000Z",
        },
      },
    };
    ctx.memory.writeDoc("晨报/decisions.companion.json", JSON.stringify(revokedLedger, null, 2), {
      by: "user",
      summary: "Windows 端撤回决定",
    });

    let day2AnsweredIds: string[] = [];
    const resDay2 = await orchestrator.orchestrate({
      day: day2,
      nowMs: Date.parse(`${day2}T07:50:00+08:00`),
      runMorningEditor: async ({ day, answeredDecisionIds }) => {
        day2AnsweredIds = answeredDecisionIds;
        return {
          threadId: "ed-p1-09-d2",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n- 撤回恢复测试。`,
            featuredDecisions: [
              {
                decisionId: "dec-win-1",
                category: "direction",
                title: "已撤回的决定重新进入待定",
                summary: "请重新拍板",
                options: [{ optionId: "o1", label: "选A", decisionText: "选A", kind: "decide" }],
                locator: { projectName: "WinProj" },
              },
            ],
          }),
        };
      },
    });

    expect(day2AnsweredIds).not.toContain("dec-win-1");
    expect(resDay2.companion?.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-win-1"]);
  });

  it("P2-01: surfaces disappeared read-only radar mount in MemoryState.missingMounts and morning missingSources while local KB search keeps working", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const root = makeTmpDir("p2-01-kb-");
    const kbDir = path.join(root, "kb");
    const radarDir = path.join(root, "radar");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.mkdirSync(radarDir, { recursive: true });
    fs.writeFileSync(path.join(kbDir, "本地知识.md"), "# 本地知识\n核心本地索引关键字");
    fs.writeFileSync(path.join(radarDir, "2026-12-14.md"), "# 今日雷达\n外部雷达内容");

    const store = new MarkdownStore(root, kbDir, {
      extraReadOnlyShelves: [{ shelf: "情报雷达", mountPrefix: "情报雷达收件箱", dir: radarDir }],
    });
    expect(store.getMemoryState().missingMounts).toBeUndefined();

    // Remove the external read-only radar directory
    fs.rmSync(radarDir, { recursive: true, force: true });

    const shelves = store.listShelves();
    expect(shelves.flatMap((s) => s.docs).some((d) => d.relPath === "本地知识.md")).toBe(true);
    expect(store.searchKb("核心本地索引关键字").some((h) => h.relPath === "本地知识.md")).toBe(true);
    expect(store.getMissingReadOnlyMounts()).toEqual([
      { shelf: "情报雷达", mountPrefix: "情报雷达收件箱", reason: "只读资料源目录不存在或未挂载" },
    ]);
    expect(store.getMemoryState().missingMounts).toEqual([
      { shelf: "情报雷达", mountPrefix: "情报雷达收件箱", reason: "只读资料源目录不存在或未挂载" },
    ]);
    expect((await store.getMemoryStateAsync()).missingMounts).toEqual([
      { shelf: "情报雷达", mountPrefix: "情报雷达收件箱", reason: "只读资料源目录不存在或未挂载" },
    ]);

    // Morning orchestrator surfaces missingSources for the disappeared radar mount
    const orchestrator = new MorningBriefingOrchestrator({
      ...buildOrchestratorCtxFromFixture(f),
      memory: store,
    });
    const res = await orchestrator.orchestrate({
      day: "2026-12-14",
      nowMs: Date.parse("2026-12-14T07:50:00+08:00"),
      runMorningEditor: async ({ day, missingSources }) => {
        expect(missingSources).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sourceKind: "radar",
              label: "情报雷达",
              reason: "只读资料源目录不存在或未挂载",
            }),
          ]),
        );
        return {
          threadId: "ed-p2-01",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n- 缺源提示：情报雷达目录未挂载。`,
          }),
        };
      },
    });
    expect(res.missingSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceKind: "radar",
          label: "情报雷达",
          reason: "只读资料源目录不存在或未挂载",
        }),
      ]),
    );

    // Also verify startup detection when SYN_V2_RADAR_DIR points to a nonexistent path
    const missingStartupRadar = path.join(root, "startup-missing-radar");
    vi.stubEnv("SYN_V2_RADAR_DIR", missingStartupRadar);
    const startupStore = new MarkdownStore(root, kbDir);
    expect(startupStore.getMissingReadOnlyMounts()).toEqual([
      { shelf: "情报雷达", mountPrefix: "情报雷达收件箱", reason: "只读资料源目录不存在或未挂载" },
    ]);
  });
});
