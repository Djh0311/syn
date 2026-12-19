import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { onTestFinished, describe, expect, it, vi } from "vitest";
import { resolveProjectHarnessPlan } from "../src/kernel/harness/projectPlanReader";
import { MorningBriefingOrchestrator, morningBriefCheckpointPath, type MorningOrchestratorContext } from "../src/kernel/memory/morningOrchestrator";
import { morningActivityWindow, screenMorningProject } from "../src/kernel/memory/morningActivity";
import { collectMorningScheduleRisks } from "../src/kernel/memory/morningScheduleRisks";
import { readMorningDecisionsLedgerDoc } from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { MorningService } from "../src/kernel/memory/morningReport";
import type { FleetClientLike } from "../src/kernel/memory/projectAssistantFleet";
import { MorningCompanion, type MorningMissingSource } from "../src/shared/contracts/morningCompanion";
import { MorningDecideRequest, type BotRecord, type MachineNodeConfig, type ProjectRecord, type ScheduleRecord, type ThreadRecord, type TranscriptItem } from "../src/shared/protocol";

const DAY = "2026-12-15";
const NOW_MS = Date.parse(`${DAY}T07:50:00+08:00`);
const YESTERDAY = {
  start: Date.parse(`${DAY}T00:00:00+08:00`) - 86_400_000,
  end: Date.parse(`${DAY}T00:00:00+08:00`),
};

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-wave3-b3-morning-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  return root;
}

function runTempGit(repo: string, args: string[], date?: string): void {
  execFileSync("git", ["-C", repo, ...args], {
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    },
  });
}

function makeMorningScreen(remote?: FleetClientLike, decisions: { receipts: Record<string, unknown>; deferredNotes: Record<string, unknown> } = { receipts: {}, deferredNotes: {} }, day = DAY) {
  return {
    window: morningActivityWindow(day),
    missingSources: [] as MorningMissingSource[],
    decisions: decisions as never,
    readLocal: () => [],
    ...(remote ? { remote } : {}),
  };
}

async function screenRemoteActivity(params: {
  gitStatus: { files?: Array<{ relPath?: string; path?: string }>; headCommittedAt?: string };
  entriesByDir?: Record<string, Array<{ name?: string; relPath?: string; isDir?: boolean; mtimeMs?: number }>>;
}) {
  const remote = {
    getProjectGitStatus: async () => params.gitStatus,
    listProjectFiles: async (_projectId: string, dir = "") => ({ entries: params.entriesByDir?.[dir] ?? [] }),
  } as unknown as FleetClientLike;
  const screen = makeMorningScreen(remote);
  const result = await screenMorningProject(screen, "remote-node", {
    projectId: "remote-project", name: "远端合成项目", cwd: "/synthetic/remote-project",
  }, []);
  return { result, missingSources: screen.missingSources };
}

function makeEditorOutput(day: string, params: {
  decisions?: MorningCompanion["featuredDecisions"];
  missingSources?: MorningMissingSource[];
} = {}): string {
  const companion: MorningCompanion = {
    schemaVersion: 1,
    date: day,
    finalizedAt: `${day}T00:10:00.000Z`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: params.decisions ?? [],
    highlights: [],
    missingSources: params.missingSources ?? [],
    projectBriefCount: 0,
  };
  return [
    "<<<MORNING_MARKDOWN>>>",
    `# 每日晨报 ${day}`,
    "昨日活动筛查集成夹具",
    "<<<END_MORNING_MARKDOWN>>>",
    "<<<MORNING_COMPANION_JSON>>>",
    JSON.stringify(companion),
    "<<<END_MORNING_COMPANION_JSON>>>",
  ].join("\n");
}

function makeProject(root: string, projectId = "project-synthetic"): ProjectRecord {
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  return {
    projectId, machineId: "local-node", name: "合成晨报项目", cwd, isSystem: false, archived: false,
    createdAt: new Date(YESTERDAY.start - 10 * 86_400_000).toISOString(),
    updatedAt: new Date(YESTERDAY.start - 10 * 86_400_000).toISOString(),
  } as ProjectRecord;
}

function makeThread(projectId: string, threadId = "thread-synthetic"): ThreadRecord {
  const at = new Date(YESTERDAY.start + 60_000).toISOString();
  return {
    threadId, projectId, entryId: "codex", title: "合成项目对话", status: "idle", archived: false,
    originKind: "user", createdAt: at, updatedAt: at, lastActivityAt: at,
  } as ThreadRecord;
}

function makeSchedule(scheduleId: string, name: string, lastRunAt: string, lastOutcome: "ok" | "error"): ScheduleRecord {
  return {
    scheduleId, projectId: `project-${scheduleId}`, name, cron: "0 6 * * *", prompt: "合成签到", entryId: "agy",
    modelId: null, enabled: true, autoArchiveOnSuccess: false, cronText: "每天 06:00", lastRunAt,
    lastRunSlot: null, lastThreadId: null, lastOutcome, createdAt: lastRunAt, updatedAt: lastRunAt,
  };
}

function userItem(threadId: string, itemId: string, createdAt: number, extra: Partial<Extract<TranscriptItem, { type: "user" }>> = {}): TranscriptItem {
  return {
    itemId, threadId, type: "user", text: "合成用户工作消息", creationSource: "user",
    createdAt: new Date(createdAt).toISOString(), ...extra,
  } as TranscriptItem;
}

function makeHarness(params: {
  projects?: ProjectRecord[];
  threads?: ThreadRecord[];
  schedules?: ScheduleRecord[];
  transcripts?: Record<string, TranscriptItem[]>;
  nodeConfigs?: MachineNodeConfig[];
  onlineNodeIds?: string[];
}) {
  const dir = makeRoot();
  const projects = params.projects ?? [];
  const threads = params.threads ?? [];
  const schedules = params.schedules ?? [];
  const transcripts = new Map(Object.entries(params.transcripts ?? {}));
  const docs = new Map<string, string>();
  const bots: BotRecord[] = [];
  const createdBots: BotRecord[] = [];
  const defaultConfigs: MachineNodeConfig[] = [
    { nodeId: "local-node", label: "本地合成节点", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" },
  ];
  const nodeConfigs = params.nodeConfigs ?? defaultConfigs;
  const onlineNodeIds = new Set(params.onlineNodeIds ?? ["local-node"]);
  const memory = {
    kbDir: path.join(dir, "kb"),
    readOptional: (relPath: string) => docs.get(relPath) ?? null,
    listShelves: () => [],
    getMissingReadOnlyMounts: () => [],
    morningState: () => ({}),
    getWriteMode: () => "read-write",
    runWriteTransaction: async <T>(work: () => Promise<T> | T) => work(),
    prepareForWrite: async () => {},
    applyBatchChanges: (edits: Array<{ relPath: string; content: string }>) => {
      for (const edit of edits) docs.set(edit.relPath, edit.content);
    },
    flushPending: async () => {},
  };
  const ctx = {
    dir,
    machine: { machineId: "local-node", displayName: "本地合成节点", hostname: "synthetic", osKind: "linux" },
    db: {
      projects: () => projects,
      threads: () => threads,
      schedules: () => schedules,
      project: (projectId: string) => projects.find((project) => project.projectId === projectId),
      thread: (threadId: string) => threads.find((thread) => thread.threadId === threadId),
      notifications: () => [],
    },
    store: { read: (threadId: string) => transcripts.get(threadId) ?? [] },
    bus: { emit: () => {}, on: () => () => {} },
    bots: {
      list: () => bots,
      create: (input: Record<string, unknown>) => {
        const created = {
          botId: `synthetic-bot-${createdBots.length + 1}`,
          status: "idle", activeThreadId: null, previousThreadId: null, recipeFile: "synthetic-recipe.md",
          createdAt: new Date(NOW_MS).toISOString(), updatedAt: new Date(NOW_MS).toISOString(),
          ...input,
        } as BotRecord;
        createdBots.push(created);
        bots.push(created);
        return created;
      },
    },
    engine: {
      busy: () => false,
      pendingQuestion: () => null,
      meta: { project: (project: ProjectRecord) => project, thread: (thread: ThreadRecord) => thread },
    },
    memory,
    nodeConfigs: () => nodeConfigs,
    nodeStatus: async () => ({
      localNodeId: "local-node",
      nodes: nodeConfigs.map((node) => ({
        nodeId: node.nodeId, label: node.label, online: onlineNodeIds.has(node.nodeId),
        authorized: onlineNodeIds.has(node.nodeId), failureDetail: onlineNodeIds.has(node.nodeId) ? null : "synthetic offline",
      })),
    }),
  } as unknown as MorningOrchestratorContext;
  return { ctx, dir, docs, createdBots };
}

describe("wave 3 batch 3 morning activity screening", () => {
  it("scopes real local Git activity to each project cwd and keeps project-relative paths", async () => {
    const root = makeRoot();
    const repo = path.join(root, "shared-repo");
    const projectA = path.join(repo, "project-a");
    const projectB = path.join(repo, "project-b");
    const fileA = path.join(projectA, "src", "yesterday-delivery.ts");
    const fileB = path.join(projectB, "src", "old-work.ts");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    runTempGit(repo, ["init", "--quiet"]);
    fs.writeFileSync(fileA, "baseline A");
    fs.writeFileSync(fileB, "baseline B");
    runTempGit(repo, ["add", "--", "project-a/src/yesterday-delivery.ts", "project-b/src/old-work.ts"]);
    runTempGit(repo, [
      "-c", "user.name=Syn Test", "-c", "user.email=syn-test@example.invalid",
      "commit", "--quiet", "-m", "old baseline",
    ], new Date(YESTERDAY.start - 2 * 86_400_000).toISOString());

    fs.writeFileSync(fileA, "A changed yesterday");
    runTempGit(repo, ["add", "--", "project-a/src/yesterday-delivery.ts"]);
    runTempGit(repo, [
      "-c", "user.name=Syn Test", "-c", "user.email=syn-test@example.invalid",
      "commit", "--quiet", "-m", "A yesterday delivery",
    ], new Date(YESTERDAY.start + 45 * 60_000).toISOString());
    const oldMtime = new Date(YESTERDAY.start - 60_000);
    fs.utimesSync(fileA, oldMtime, oldMtime);
    fs.utimesSync(fileB, oldMtime, oldMtime);

    const window = morningActivityWindow(DAY);
    const screenedA = await screenMorningProject(makeMorningScreen(), "local-node", {
      projectId: "project-a", name: "项目 A", cwd: projectA,
    }, []);
    const screenedB = await screenMorningProject(makeMorningScreen(), "local-node", {
      projectId: "project-b", name: "项目 B", cwd: projectB,
    }, []);

    expect(window.startMs).toBe(YESTERDAY.start);
    expect(screenedA.files.changed).toBe(true);
    expect(screenedA.files.latestGitCommitMs).toBe(YESTERDAY.start + 45 * 60_000);
    expect(screenedA.files.recentPaths).toContain("src/yesterday-delivery.ts");
    expect(screenedB.files.changed).toBe(false);
    expect(screenedB.files.latestGitCommitMs).toBeNull();
    expect(screenedB.files.recentPaths).toEqual([]);
  });

  it.each([
    {
      label: "a recent Git head without files",
      files: [],
      entriesByDir: { "": [] },
    },
    {
      label: "a recent Git head with only a noise file",
      files: [{ relPath: "noise.bin" }],
      entriesByDir: { "": [{ name: "noise.bin", relPath: "noise.bin", mtimeMs: YESTERDAY.start + 60_000 }] },
    },
  ])("does not count remote $label as activity and reports the scan as unchecked", async ({ files, entriesByDir }) => {
    const { result, missingSources } = await screenRemoteActivity({
      gitStatus: { headCommittedAt: new Date(YESTERDAY.start + 60_000).toISOString(), files },
      entriesByDir,
    });

    expect(result.files.changed).toBe(false);
    expect(result.files.latestGitCommitMs).toBeNull();
    expect(result.files.recentPaths).toEqual([]);
    expect(missingSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "project_assistant", reason: expect.stringMatching(/未检查/) }),
    ]));
  });

  it("counts a verifiable remote delivery file even when Git only supplies the head timestamp", async () => {
    const verifiedMtime = YESTERDAY.start + 90 * 60_000;
    const { result, missingSources } = await screenRemoteActivity({
      gitStatus: {
        headCommittedAt: new Date(YESTERDAY.start + 60_000).toISOString(),
        files: [{ relPath: "src/verified-delivery.ts" }],
      },
      entriesByDir: {
        "": [{ name: "src", relPath: "src", isDir: true }],
        src: [{ name: "verified-delivery.ts", relPath: "src/verified-delivery.ts", mtimeMs: verifiedMtime }],
      },
    });

    expect(result.files.changed).toBe(true);
    expect(result.files.latestMtimeMs).toBe(verifiedMtime);
    expect(result.files.recentPaths).toContain("src/verified-delivery.ts");
    expect(missingSources).toEqual([]);
  });

  it("skips an auto-closeout-only yesterday, including its cached brief and harness file", async () => {
    const root = makeRoot();
    const project = makeProject(root);
    const thread = makeThread(project.projectId);
    const oldHumanMessage = userItem(thread.threadId, "older-human", YESTERDAY.start - 60_000, { text: "更早的合成用户消息" });
    const autoCloseoutAt = YESTERDAY.start + 10 * 60_000;
    const autoCloseout = userItem(thread.threadId, "auto-closeout", autoCloseoutAt, {
      text: "合成自动收尾记录", createdBy: "harness_closeout_auto",
    });
    const harnessDoc = path.join(project.cwd, "docs", "harness", "plan.md");
    const missingMaster = "next/missing-master.md";
    const pendingTodo = "核对合成项目待交付清单";
    fs.mkdirSync(path.dirname(harnessDoc), { recursive: true });
    fs.writeFileSync(harnessDoc, [
      "# 合成项目计划入口",
      "",
      `**接手只看 [总纲](${missingMaster}#wave3)**。`,
      "",
      "## 待办清单",
      `- [待办] ${pendingTodo}`,
      "",
    ].join("\n"));
    fs.utimesSync(harnessDoc, new Date(autoCloseoutAt), new Date(autoCloseoutAt));
    const plan = resolveProjectHarnessPlan(project.cwd);
    expect(plan.status).toBe("needs_check");
    expect(plan.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "missing_target", sources: expect.arrayContaining([`${missingMaster}#wave3`]) }),
    ]));
    expect(plan.todos).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "todo", title: pendingTodo }),
    ]));
    const { ctx, dir, createdBots } = makeHarness({
      projects: [project], threads: [thread],
      transcripts: { [thread.threadId]: [oldHumanMessage, autoCloseout] },
    });

    const checkpoint = {
      version: 1, day: DAY, nodeId: "local-node", machineLabel: "本地合成节点", isLocal: true,
      projectId: project.projectId, projectName: project.name, cwd: project.cwd, botId: "cached-assistant",
      threadId: "cached-thread", status: "ok", briefMarkdown: "不得复用的合成旧简报",
      coveredUntil: new Date(NOW_MS).toISOString(), generatedAt: new Date(NOW_MS).toISOString(),
      activityReasons: ["user_message"], longUserMessages: [], recentFilePaths: [],
    };
    const checkpointPath = morningBriefCheckpointPath(dir, DAY, "local-node", project.projectId);
    fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
    fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint));

    let assistantCalls = 0;
    let editorPrompt = "";
    let editorMissingSources: MorningMissingSource[] = [];
    const orchestrator = new MorningBriefingOrchestrator(ctx, {
      runProjectAssistantBrief: async () => {
        assistantCalls++;
        return { threadId: "unexpected-brief", text: "unexpected synthetic brief" };
      },
      runMorningEditor: async ({ day, prompt, missingSources }) => {
        editorPrompt = prompt;
        editorMissingSources = missingSources;
        return { threadId: "synthetic-editor", text: makeEditorOutput(day) };
      },
    });

    const result = await orchestrator.orchestrate({
      day: DAY, nowMs: NOW_MS, allowedBusinessRoots: [project.cwd],
    });

    expect(result.status).toBe("finalized");
    expect(assistantCalls).toBe(0);
    expect(createdBots).toEqual([]);
    expect(result.projectBriefsReused).toBe(0);
    expect(result.companion?.projectBriefCount).toBe(0);
    expect(result.projectBriefsGenerated).toBe(0);
    expect(result.projectAssistantCalls).toBe(0);
    expect(editorPrompt).toContain(`[静默待办] ${project.name}`);
    expect(editorPrompt).toContain(pendingTodo);
    expect(editorPrompt).toContain(`[project_assistant] ${project.name}（plan.md）`);
    expect(editorPrompt).toContain(missingMaster);
    const missingPlanSource = expect.objectContaining({
      sourceKind: "project_assistant", nodeId: project.machineId, projectId: project.projectId,
      label: `${project.name}（plan.md）`, reason: expect.stringContaining(missingMaster),
    });
    expect(editorMissingSources).toEqual(expect.arrayContaining([missingPlanSource]));
    expect(result.missingSources).toEqual(expect.arrayContaining([missingPlanSource]));
    expect(result.companion?.missingSources).toEqual(expect.arrayContaining([missingPlanSource]));
  });

  it("does not wake an assistant for one auto-closeout round whose reply spans the plan mtime", async () => {
    const root = makeRoot();
    const project = makeProject(root);
    const thread = makeThread(project.projectId);
    const t = YESTERDAY.start + 20 * 60_000;
    const autoCloseout = userItem(thread.threadId, "single-auto-closeout", t, {
      text: "单轮自动收尾", createdBy: "harness_closeout_auto",
    });
    const assistant = {
      itemId: "single-auto-closeout-assistant", threadId: thread.threadId, type: "assistant",
      text: "单轮自动收尾回复", status: "completed", createdAt: new Date(t + 1_000).toISOString(), durationMs: 29_000,
    } as TranscriptItem;
    const planPath = path.join(project.cwd, "docs", "harness", "plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# 合成计划\n");
    fs.utimesSync(planPath, new Date(t + 5_000), new Date(t + 5_000));
    const { ctx, createdBots } = makeHarness({
      projects: [project], threads: [thread], transcripts: { [thread.threadId]: [autoCloseout, assistant] },
    });
    let assistantCalls = 0;
    const orchestrator = new MorningBriefingOrchestrator(ctx, {
      runProjectAssistantBrief: async () => {
        assistantCalls++;
        return { threadId: "unexpected-brief", text: "unexpected synthetic brief" };
      },
      runMorningEditor: async ({ day }) => ({ threadId: "synthetic-editor", text: makeEditorOutput(day) }),
    });

    const result = await orchestrator.orchestrate({ day: DAY, nowMs: NOW_MS, allowedBusinessRoots: [project.cwd] });

    expect(result.status).toBe("finalized");
    expect(assistantCalls).toBe(0);
    expect(createdBots).toEqual([]);
    expect(result.projectAssistantCalls).toBe(0);
  });

  it("reads a deferred decision back from disk and screens it only for its same-name project next day", async () => {
    const root = makeRoot();
    const kbDir = path.join(root, "kb");
    const morningDir = path.join(kbDir, "晨报");
    fs.mkdirSync(morningDir, { recursive: true });
    const store = new MarkdownStore(root, kbDir);
    const service = new MorningService(store, new LedgerStore(store, root));
    const decisionId = "same-name-project-defer";
    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: DAY,
      finalizedAt: `${DAY}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [{
        decisionId,
        category: "direction",
        title: "发布顺序",
        summary: "选择发布安排",
        options: [{ optionId: "defer", label: "稍后", decisionText: "明天再定", resolution: "deferred" }],
        locator: { nodeId: "same-node", projectId: "p1", projectName: "同名项目" },
      }],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(morningDir, `${DAY}.md`), `# ${DAY} 每日晨报\n`, "utf8");
    fs.writeFileSync(path.join(morningDir, `${DAY}.companion.json`), JSON.stringify(companion), "utf8");

    const p1Cwd = path.join(root, "p1");
    const p2Cwd = path.join(root, "p2");
    fs.mkdirSync(p1Cwd, { recursive: true });
    fs.mkdirSync(p2Cwd, { recursive: true });
    const p1 = { ...makeProject(root, "p1"), machineId: "same-node", name: "同名项目", cwd: p1Cwd };
    const p2 = { ...makeProject(root, "p2"), machineId: "same-node", name: "同名项目", cwd: p2Cwd };

    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${DAY}T10:00:00+08:00`));
    try {
      const result = service.decide(MorningDecideRequest.parse({
        source: "companion", reportDate: DAY, decisionId, resolution: "deferred", decision: "明天再定",
      }));
      expect(result.decisionReceipt?.status).toBe("deferred");
    } finally {
      vi.useRealTimers();
    }

    const persisted = readMorningDecisionsLedgerDoc(new MarkdownStore(root, kbDir));
    expect((persisted.deferredNotes[decisionId] as unknown as { sourceProjectId?: string }).sourceProjectId).toBe("p1");
    const screen = makeMorningScreen(undefined, persisted, "2026-12-16");
    const p1Screen = await screenMorningProject(screen, "same-node", p1, []);
    const p2Screen = await screenMorningProject(screen, "same-node", p2, []);

    expect(p1Screen.decisionIds).toEqual([decisionId]);
    expect(p2Screen.decisionIds).toEqual([]);
  });

  it("does not wake a same-name project from a receipt bound to its sibling project", async () => {
    const root = makeRoot();
    const projectA = makeProject(root, "project-a");
    const projectB = makeProject(root, "project-b");
    const receipt = {
      decisionId: "decision-sibling-project", status: "decided", decisionText: "保留项目入口",
      projectName: projectA.name, sourceProjectId: projectB.projectId, decidedAt: new Date(YESTERDAY.start + 60_000).toISOString(),
    };
    const decisions = { receipts: { [receipt.decisionId]: receipt }, deferredNotes: {} };
    const screenedA = await screenMorningProject(makeMorningScreen(undefined, decisions), "local-node", projectA, []);
    const screenedB = await screenMorningProject(makeMorningScreen(undefined, decisions), "local-node", projectB, []);

    expect(screenedA.decisionIds).toEqual([]);
    expect(screenedB.decisionIds).toEqual([receipt.decisionId]);
  });

  it("does not report a three-day-old failure when yesterday only resolved its notification", () => {
    const failedAt = new Date(NOW_MS - 3 * 86_400_000).toISOString();
    const resolvedYesterdayAt = new Date(YESTERDAY.start + 6 * 60 * 60_000).toISOString();
    const schedule = makeSchedule("stale-failure", "过期失败任务", failedAt, "error");
    const risks = collectMorningScheduleRisks({
      schedules: [schedule], threads: [], notifications: [{
        notificationId: "stale-failure-notice", title: "定时任务：过期失败任务", message: "old failure", level: "error",
        dedupKey: "schedule-err:stale-failure", resolved: true, createdAt: failedAt, updatedAt: resolvedYesterdayAt,
      }],
    }, "local-node", "本地合成节点", DAY, NOW_MS);

    expect(risks).toEqual([]);
  });

  it("runs a project assistant for a real yesterday user message and reports an offline node as unchecked", async () => {
    const root = makeRoot();
    const project = makeProject(root);
    const thread = makeThread(project.projectId);
    const humanMessage = userItem(thread.threadId, "real-yesterday-user", YESTERDAY.start + 30 * 60_000);
    const deliveryFile = path.join(project.cwd, "src", "yesterday-output.ts");
    fs.mkdirSync(path.dirname(deliveryFile), { recursive: true });
    fs.writeFileSync(deliveryFile, "synthetic delivery activity");
    fs.utimesSync(deliveryFile, new Date(YESTERDAY.start + 45 * 60_000), new Date(YESTERDAY.start + 45 * 60_000));
    const remote: MachineNodeConfig = {
      nodeId: "offline-node", label: "离线合成节点", baseUrl: "http://127.0.0.1:2", isLocal: false, token: "",
    };
    const { ctx } = makeHarness({
      projects: [project], threads: [thread], transcripts: { [thread.threadId]: [humanMessage] },
      nodeConfigs: [
        { nodeId: "local-node", label: "本地合成节点", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" },
        remote,
      ],
      onlineNodeIds: ["local-node"],
    });
    let assistantCalls = 0;
    let capturedActivityReasons: string[] = [];
    let editorMissingSources: MorningMissingSource[] = [];
    const orchestrator = new MorningBriefingOrchestrator(ctx, {
      runProjectAssistantBrief: async ({ assistant }) => {
        assistantCalls++;
        expect(assistant.project.projectId).toBe(project.projectId);
        capturedActivityReasons = assistant.activity.reasons;
        return { threadId: "synthetic-project-brief", text: "昨日真实活动的合成简报" };
      },
      runMorningEditor: async ({ day, briefs, missingSources }) => {
        expect(briefs).toHaveLength(1);
        editorMissingSources = missingSources;
        return { threadId: "synthetic-editor", text: makeEditorOutput(day, { missingSources }) };
      },
    });

    const result = await orchestrator.orchestrate({
      day: DAY, nowMs: NOW_MS, allowedBusinessRoots: [project.cwd],
    });

    expect(result.status).toBe("finalized");
    expect(assistantCalls).toBe(1);
    expect(capturedActivityReasons).toEqual(expect.arrayContaining(["active_thread", "project_file_change"]));
    expect(editorMissingSources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceKind: "remote_node", nodeId: "offline-node",
        reason: expect.stringMatching(/未检查/),
      }),
    ]));
    expect(result.missingSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "remote_node", nodeId: "offline-node", reason: expect.stringMatching(/未检查/) }),
    ]));
  });

  it("merges failed local and synchronized Mac schedule risks when the editor omits them", async () => {
    const localFailureAt = `${DAY}T06:15:00+08:00`;
    const remoteFailureAt = `${DAY}T06:30:00+08:00`;
    const successfulRunAt = `${DAY}T06:45:00+08:00`;
    const mac: MachineNodeConfig = {
      nodeId: "mac-node", label: "签到 Mac", baseUrl: "http://127.0.0.1:3", isLocal: false, token: "",
    };
    const macSnapshot = {
      machine: { machineId: mac.nodeId, displayName: mac.label, hostname: "synthetic-mac", osKind: "mac" },
      projects: [], threads: [], bots: [],
      schedules: [makeSchedule("mac-checkin", "Mac签到", remoteFailureAt, "error")],
    };
    const localFailure = makeSchedule("local-failure", "本地失败任务", localFailureAt, "error");
    const localFailureThread = {
      ...makeThread("project-local-failure", "local-failure-thread"),
      originKind: "schedule", originId: "local-failure", status: "error",
      lastActivityAt: localFailureAt, updatedAt: localFailureAt, errorMessage: "synthetic local failure",
    } as ThreadRecord;
    localFailure.lastThreadId = localFailureThread.threadId;
    const localSchedules = [localFailure, makeSchedule("local-success", "成功任务", successfulRunAt, "ok")];
    const localThreads = [localFailureThread];
    const { ctx, docs } = makeHarness({
      schedules: localSchedules,
      threads: localThreads,
      nodeConfigs: [
        { nodeId: "local-node", label: "本地合成节点", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" },
        mac,
      ],
      onlineNodeIds: ["local-node", mac.nodeId],
    });
    let projectAssistantCalls = 0;
    let editorCalls = 0;
    let remoteSnapshotCalls = 0;
    const orchestrator = new MorningBriefingOrchestrator(ctx, {
      runProjectAssistantBrief: async () => {
        projectAssistantCalls++;
        return { threadId: "unexpected-brief", text: "unexpected synthetic brief" };
      },
      createRemoteClient: () => ({
        snapshot: async () => {
          remoteSnapshotCalls++;
          return macSnapshot;
        },
        listBots: async () => [],
        listRooms: async () => [],
      }) as never,
      runMorningEditor: async ({ day }) => {
        editorCalls++;
        return { threadId: "synthetic-editor", text: makeEditorOutput(day) };
      },
    });

    const result = await orchestrator.orchestrate({ day: DAY, nowMs: NOW_MS });

    expect(result.status).toBe("finalized");
    expect(editorCalls).toBe(1);
    expect(projectAssistantCalls).toBe(0);
    expect(result.projectAssistantCalls).toBe(0);
    expect(remoteSnapshotCalls).toBe(1);
    expect(result.markdown).toContain("定时任务失败 · 本地失败任务");
    expect(result.markdown).toContain("定时任务失败 · Mac签到");
    expect(result.markdown).not.toContain("成功任务");
    expect(result.companion?.highlights).toEqual(expect.arrayContaining([
      expect.objectContaining({
        section: "risk", title: "定时任务失败 · 本地失败任务",
        evidence: expect.arrayContaining(["threadId=local-failure-thread"]),
      }),
      expect.objectContaining({ section: "risk", title: "定时任务失败 · Mac签到" }),
    ]));
    expect(result.companion?.highlights).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ title: expect.stringContaining("成功任务") }),
    ]));
    expect(docs.get(`晨报/${DAY}.md`)).toContain("定时任务失败 · Mac签到");

    const deliveredRiskIds = result.companion?.highlights
      .filter((highlight) => highlight.section === "risk")
      .map((highlight) => highlight.id) ?? [];
    expect(deliveredRiskIds).toHaveLength(2);

    const nextDay = "2026-12-16";
    const nextDayFailureAt = `${nextDay}T06:15:00+08:00`;
    const nextDayThread = {
      ...makeThread("project-local-failure", "local-failure-next-day-thread"),
      originKind: "schedule", originId: "local-failure", status: "error",
      lastActivityAt: nextDayFailureAt, updatedAt: nextDayFailureAt, errorMessage: "synthetic next-day local failure",
    } as ThreadRecord;
    localFailure.lastRunAt = nextDayFailureAt;
    localFailure.updatedAt = nextDayFailureAt;
    localFailure.lastThreadId = nextDayThread.threadId;
    localThreads.push(nextDayThread);

    const nextDayResult = await orchestrator.orchestrate({
      day: nextDay, nowMs: Date.parse(`${nextDay}T07:50:00+08:00`),
    });
    const nextDayRisks = nextDayResult.companion?.highlights.filter((highlight) => highlight.section === "risk") ?? [];
    const nextDayRiskIds = nextDayRisks.map((highlight) => highlight.id);
    expect(nextDayRiskIds.filter((id) => deliveredRiskIds.includes(id))).toEqual([]);
    expect(nextDayRisks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: "定时任务失败 · 本地失败任务",
        evidence: expect.arrayContaining(["threadId=local-failure-next-day-thread"]),
      }),
    ]));

    // Remove yesterday's delivery and today's cached output to force a fresh next-day run.
    docs.delete(`晨报/${DAY}.md`);
    docs.delete(`晨报/${DAY}.companion.json`);
    docs.delete(`晨报/${nextDay}.md`);
    docs.delete(`晨报/${nextDay}.companion.json`);
    const nextDayAfterPreviousDeliveryRemoved = await orchestrator.orchestrate({
      day: nextDay, nowMs: Date.parse(`${nextDay}T07:50:00+08:00`),
    });
    expect(nextDayAfterPreviousDeliveryRemoved.companion?.highlights.map(h => h.id))
      .toEqual(expect.arrayContaining(deliveredRiskIds));
    expect(nextDayAfterPreviousDeliveryRemoved.companion?.highlights).toEqual(expect.arrayContaining([
      expect.objectContaining({
        section: "risk", title: "定时任务失败 · 本地失败任务",
        evidence: expect.arrayContaining(["threadId=local-failure-next-day-thread"]),
      }),
    ]));
  });

  it("preserves more than three independent decisions when several cards have similar wording", async () => {
    const { ctx } = makeHarness({});
    const similarText = "是否保留现有只读入口";
    const decisions: MorningCompanion["featuredDecisions"] = [
      { decisionId: "independent-a", category: "direction", title: similarText, summary: "项目甲的独立决策", options: [{ kind: "decide", optionId: "a", label: "保留", decisionText: "保留项目甲入口" }], locator: { projectName: "合成项目甲", itemId: "item-a" } },
      { decisionId: "independent-b", category: "direction", title: similarText, summary: "项目乙的独立决策", options: [{ kind: "decide", optionId: "b", label: "保留", decisionText: "保留项目乙入口" }], locator: { projectName: "合成项目乙", itemId: "item-b" } },
      { decisionId: "independent-c", category: "direction", title: `${similarText}（移动端）`, summary: "移动端的独立决策", options: [{ kind: "decide", optionId: "c", label: "保留", decisionText: "保留移动端入口" }], locator: { projectName: "合成项目丙", itemId: "item-c" } },
      { decisionId: "independent-d", category: "direction", title: "是否保留现有导出入口", summary: "导出流程的独立决策", options: [{ kind: "decide", optionId: "d", label: "保留", decisionText: "保留导出入口" }], locator: { projectName: "合成项目丁", itemId: "item-d" } },
      { decisionId: "independent-e", category: "direction", title: "是否保留现有只读入口", summary: "审计流程的另一项独立决策", options: [{ kind: "decide", optionId: "e", label: "保留", decisionText: "保留审计入口" }], locator: { projectName: "合成项目戊", itemId: "item-e" } },
    ];
    const orchestrator = new MorningBriefingOrchestrator(ctx, {
      runMorningEditor: async ({ day }) => ({
        threadId: "synthetic-editor", text: makeEditorOutput(day, { decisions }),
      }),
    });

    const result = await orchestrator.orchestrate({ day: DAY, nowMs: NOW_MS });

    expect(result.companion?.featuredDecisions.map((decision) => decision.decisionId)).toEqual(
      decisions.map((decision) => decision.decisionId),
    );
  });
});
