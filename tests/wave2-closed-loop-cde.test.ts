import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { BotManager } from "../src/kernel/botManager";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { resolveProjectHarnessPlan } from "../src/kernel/harness/projectPlanReader";
import {
  buildDeliveryHints,
  MORNING_DECISIONS_LEDGER_REL,
  readMorningDecisionReceipts,
  readMorningDecisionsLedgerDoc,
} from "../src/kernel/memory/decisionCoordinator";
import {
  dispatchDecisionFollowUp,
  handleMorningDecisionFollowUp,
  setMorningFollowUpAssessorForTest,
  type MorningFollowUpContext,
} from "../src/kernel/memory/decisionFollowUp";
import { KbPrimaryError } from "../src/kernel/memory/kbPrimary";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { morningActivityWindow, screenMorningProject } from "../src/kernel/memory/morningActivity";
import {
  CURRENT_BOOT_ID,
  MorningBriefingOrchestrator,
  foldStaleMorningInventory,
  isMorningLeaseAlive,
  type MorningOrchestratorContext,
} from "../src/kernel/memory/morningOrchestrator";
import {
  isNonSoftwareMissingPlanOnly,
  morningStatusPath,
  persistOrchestrateStatus,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { runMorningRehearsal } from "../src/kernel/memory/morningRehearsal";
import { MorningService, readSecondBrainDailyReceipt } from "../src/kernel/memory/morningReport";
import { mergeMorningScheduleRisks } from "../src/kernel/memory/morningScheduleRisks";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { assessMissedJobs } from "../src/kernel/ops/freshness";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import * as P from "../src/shared/protocol";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeKbEnv(prefix: string) {
  const root = tempDir(prefix);
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>, action = "decide", method = "POST") {
  return {
    section: "overview",
    id: "morning-report",
    action,
    sub: "",
    rest: [],
    url: new URL(`http://localhost/api/overview/morning-report${action ? `/${action}` : ""}`),
    method,
    data,
    headers: {},
    auth: { caller: "desktop", tokenId: "tok-local" },
    setUndo: () => {},
    versions: () => {},
    recoverModule: async () => {
      throw new Error("unused");
    },
    recordConfigHash: () => {},
    createdProject: () => {},
    cursor: { epoch: "e1", seq: 1 },
    dispatch: async () => {
      throw new Error("unused");
    },
    current: () => ({ options: {} }),
  } as never;
}

function makeMockBotDeps() {
  return {
    getEntry: (id: string) => ({
      id,
      label: id,
      command: "mock",
      args: [],
      installed: true,
      models: [{ modelId: "m1", name: "m1" }],
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
    }),
    startThreadTurn: async () => ({ runId: "r", thread: {} as P.ThreadRecord }),
    isThreadBusy: () => false,
  } as never;
}

function makeEditorOutput(day: string, opts?: { decisions?: unknown[]; highlights?: unknown[] }): string {
  const md = [
    `# 每日晨报 · ${day}`,
    "",
    "## 今日真需出面",
    "- 今天没什么要你操心",
    "",
    "## 昨日实质推进",
    "- 一切平稳推进",
    "",
    "## 关注与背景",
    "- 无额外异常",
  ].join("\n");
  const comp = {
    schemaVersion: 1,
    date: day,
    finalizedAt: `${day}T08:00:00+08:00`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: opts?.decisions ?? [],
    highlights: opts?.highlights ?? [],
    missingSources: [],
    projectBriefCount: 0,
  };
  return [
    "<<<MORNING_MARKDOWN>>>",
    md,
    "<<<END_MORNING_MARKDOWN>>>",
    "<<<MORNING_COMPANION_JSON>>>",
    JSON.stringify(comp, null, 2),
    "<<<END_MORNING_COMPANION_JSON>>>",
  ].join("\n");
}

describe("Wave 2-C · Morning Report Isolation, Freshness, Project Rename Attribution, Lease Takeover, Risks & Stale Folding", () => {
  it("MorningService.report reads ONLY 晨报/YYYY-MM-DD.md and NEVER falls back to 工具/每日任务记录/ or 每日总结/", () => {
    const { kbDir, store, ledger } = makeKbEnv("w2c-no-fallback-");
    const day = "2026-12-25";

    fs.mkdirSync(path.join(kbDir, "工具", "每日任务记录"), { recursive: true });
    fs.mkdirSync(path.join(kbDir, "每日总结"), { recursive: true });
    fs.writeFileSync(
      path.join(kbDir, "工具", "每日任务记录", "20261225.md"),
      "# 08:15 第二大脑后台运行记录\n\n- 已完成长期记忆维护与扫描\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(kbDir, "每日总结", "2026-12-25.md"),
      "# 2026-12-25 每日总结\n\n- 旧流水账长文，绝不能落到前台晨报\n",
      "utf8",
    );

    const service = new MorningService(store, ledger);
    const report = service.report(day);
    expect(report.relPath).toBeNull();
    expect(report.markdownContent).toBeNull();
    expect(report.summaryLines).toEqual([]);

    // Short background receipt is explicitly readable via readSecondBrainDailyReceipt
    const receipt = readSecondBrainDailyReceipt(store, day);
    expect(receipt.exists).toBe(true);
    expect(receipt.relPath).toBe("工具/每日任务记录/20261225.md");
    expect(receipt.summaryLine).toContain("已完成长期记忆维护与扫描");
    expect((receipt.summaryLine ?? "").length).toBeLessThanOrEqual(160);
  });

  it("P1-09: freshness.ts at 08:46 reports daily_refresh_0800 missed when only foreground 晨报/YYYY-MM-DD.md exists, and passes with valid short background receipt in 工具/每日任务记录/YYYYMMDD.md", () => {
    const day = "2026-12-25";
    const now0846 = new Date(`${day}T08:46:00`);
    const freshBackup = {
      exists: true,
      integrityOk: true,
      backedUpAt: new Date(now0846.getTime() - 2 * 3_600_000).toISOString(),
    };

    const runFreshness = (setup: (kbDir: string) => void) => {
      const root = tempDir("w2c-fresh-");
      const kbDir = path.join(root, "kb");
      fs.mkdirSync(kbDir, { recursive: true });
      setup(kbDir);
      const alerts = assessMissedJobs({
        kbDir,
        now: now0846,
        backup: freshBackup,
        radarDir: null,
      });
      return alerts.filter((a) => a.job === "daily_refresh_0800");
    };

    // Case 1: Neither file exists -> daily_refresh_0800 alert emitted
    expect(runFreshness(() => {})).toHaveLength(1);

    // Case 2: Foreground 晨报/2026-12-25.md alone does NOT mask a missing 08:15 second-brain receipt -> still missed!
    expect(
      runFreshness((kbDir) => {
        const dir = path.join(kbDir, "晨报");
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, `${day}.md`);
        fs.writeFileSync(f, `# ${day}\n\n## 今日真需出面\n- ok\n`, "utf8");
        const t = new Date(`${day}T08:02:00`);
        fs.utimesSync(f, t, t);
      }),
    ).toHaveLength(1);

    // Case 3: Valid short background receipt in 工具/每日任务记录/20261225.md (08:15) -> passes!
    expect(
      runFreshness((kbDir) => {
        const dir = path.join(kbDir, "工具", "每日任务记录");
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, "20261225.md");
        fs.writeFileSync(f, "# 08:15 第二大脑后台运行记录\n- ok\n", "utf8");
        const t = new Date(`${day}T08:15:00`);
        fs.utimesSync(f, t, t);
      }),
    ).toHaveLength(0);
  });

  it("morningActivity.ts attributes historical decisions to a renamed project via machineId + projectId", async () => {
    const root = tempDir("w2c-rename-");
    const projDir = path.join(root, "renamed-proj");
    fs.mkdirSync(projDir, { recursive: true });

    const window = morningActivityWindow("2026-12-25");
    const decidedInsideWindow = new Date(window.startMs + 7_200_000).toISOString();

    const decisions: P.MorningDecisionsLedgerDoc = {
      schemaVersion: 1,
      updatedAt: decidedInsideWindow,
      receipts: {
        "dec-renamed-1": {
          decisionId: "dec-renamed-1",
          status: "decided",
          decisionText: "采用方案A",
          projectName: "旧项目名-Alpha",
          sourceProjectId: "proj-stable-id-99",
          sourceNodeId: "mach-mac-01",
          decidedAt: decidedInsideWindow,
        },
        "dec-other-machine": {
          decisionId: "dec-other-machine",
          status: "decided",
          decisionText: "另一台机器的决定",
          projectName: "新项目名-Beta",
          sourceProjectId: "proj-stable-id-99",
          sourceNodeId: "mach-other-02",
          decidedAt: decidedInsideWindow,
        },
      },
    };

    const screened = await screenMorningProject(
      {
        window,
        missingSources: [],
        decisions,
        readLocal: () => [],
      },
      "local-node",
      {
        projectId: "proj-stable-id-99",
        name: "新项目名-Beta", // renamed from 旧项目名-Alpha!
        cwd: projDir,
        machineId: "mach-mac-01",
      },
      [],
    );

    expect(screened.decisionIds).toEqual(["dec-renamed-1"]);
  });

  it("morningOrchestrator lease (bootId/leaseUntil/heartbeatAt): stale running status from crashed bootId or expired leaseUntil is cleanly taken over by tickAutoSchedule", async () => {
    const day = "2026-12-25";
    const now0800Ms = Date.parse(`${day}T08:00:00+08:00`);

    const makeOrchestratorEnv = (label: string) => {
      const { root, store } = makeKbEnv(`w2c-lease-${label}-`);
      const db = new IndexDb(root);
      onTestFinished(() => db.sql.close());
      const bus = new EventBus(() => {});
      const tStore = new TranscriptStore(root);
      const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());
      const ctx: MorningOrchestratorContext = {
        dir: root,
        machine: { machineId: "mac-primary", displayName: "Mac", osKind: "mac" },
        db,
        store: tStore,
        bus,
        bots,
        engine: {
          busy: () => false,
          meta: {
            read: () => ({ threads: {}, projects: {} }),
            project: (p: P.ProjectRecord) => p,
            thread: (t: P.ThreadRecord) => t,
          },
          onTurnSettled: () => () => {},
          pendingQuestion: () => null,
        } as never,
        memory: store,
        nodeConfigs: () => [{ nodeId: "local", label: "Mac", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
        nodeStatus: async () => ({
          localNodeId: "local",
          nodes: [{ nodeId: "local", label: "Mac", isLocal: true, online: true, machineId: "mac-primary" }],
        }),
      };
      const editorSpy = vi.fn(async () => ({ threadId: "ed-1", text: makeEditorOutput(day) }));
      const orch = new MorningBriefingOrchestrator(ctx, {
        runMorningEditor: editorSpy,
        sendFeishuDigest: async () => {},
      });
      return { root, store, orch, editorSpy };
    };

    // Case 1: Crashed previous bootId with future leaseUntil -> NOT alive -> taken over!
    const env1 = makeOrchestratorEnv("crashed-boot");
    persistOrchestrateStatus(env1.root, {
      day,
      status: "running",
      startedAt: new Date(now0800Ms - 60_000).toISOString(),
      bootId: "previous-crashed-boot-id",
      heartbeatAt: new Date(now0800Ms - 60_000).toISOString(),
      leaseUntil: new Date(now0800Ms + 600_000).toISOString(),
      relPath: null,
      companionRelPath: null,
      projectBriefsGenerated: 0,
      projectBriefsReused: 0,
      missingSources: [],
    });
    expect(
      isMorningLeaseAlive(
        { status: "running", bootId: "previous-crashed-boot-id", leaseUntil: new Date(now0800Ms + 600_000).toISOString() },
        now0800Ms,
        false,
      ),
    ).toBe(false);
    const tick1 = await env1.orch.tickAutoSchedule(now0800Ms);
    expect(tick1.triggered).toBe(true);
    expect(env1.editorSpy).toHaveBeenCalledTimes(1);
    expect(env1.store.readOptional(`晨报/${day}.md`)).toBeTruthy();

    // Case 2: Same bootId but expired leaseUntil -> NOT alive -> taken over!
    const env2 = makeOrchestratorEnv("expired-lease");
    persistOrchestrateStatus(env2.root, {
      day,
      status: "running",
      startedAt: new Date(now0800Ms - 1_200_000).toISOString(),
      bootId: CURRENT_BOOT_ID,
      heartbeatAt: new Date(now0800Ms - 1_200_000).toISOString(),
      leaseUntil: new Date(now0800Ms - 1_000).toISOString(),
      relPath: null,
      companionRelPath: null,
      projectBriefsGenerated: 0,
      projectBriefsReused: 0,
      missingSources: [],
    });
    expect(
      isMorningLeaseAlive(
        { status: "running", bootId: CURRENT_BOOT_ID, leaseUntil: new Date(now0800Ms - 1_000).toISOString() },
        now0800Ms,
        false,
      ),
    ).toBe(false);
    const tick2 = await env2.orch.tickAutoSchedule(now0800Ms);
    expect(tick2.triggered).toBe(true);
    expect(env2.editorSpy).toHaveBeenCalledTimes(1);

    // Case 3: Alive lease (current bootId + future leaseUntil) -> stays in_flight, no takeover
    const env3 = makeOrchestratorEnv("alive-lease");
    persistOrchestrateStatus(env3.root, {
      day,
      status: "running",
      startedAt: new Date(now0800Ms - 30_000).toISOString(),
      bootId: CURRENT_BOOT_ID,
      heartbeatAt: new Date(now0800Ms - 30_000).toISOString(),
      leaseUntil: new Date(now0800Ms + 600_000).toISOString(),
      relPath: null,
      companionRelPath: null,
      projectBriefsGenerated: 0,
      projectBriefsReused: 0,
      missingSources: [],
    });
    expect(fs.existsSync(morningStatusPath(env3.root, day))).toBe(true);
    const tick3 = await env3.orch.tickAutoSchedule(now0800Ms);
    expect(tick3.triggered).toBe(false);
    expect(tick3.reason).toBe("in_flight");
    expect(env3.editorSpy).toHaveBeenCalledTimes(0);
  });

  it("non-software project with docs/harness/ideas.md but no plan.md does NOT emit fake missingSources", async () => {
    const day = "2026-12-25";
    const { root, store } = makeKbEnv("w2c-nonsw-ideas-");
    const nonSwProjDir = path.join(root, "podcast-proj");
    fs.mkdirSync(path.join(nonSwProjDir, "docs", "harness"), { recursive: true });
    fs.writeFileSync(
      path.join(nonSwProjDir, "docs", "harness", "ideas.md"),
      "# 想法箱\n\n- [2026-12-24] 录制一期播客\n",
      "utf8",
    );

    const plan = resolveProjectHarnessPlan(nonSwProjDir);
    expect(plan.entryPlanRelPath).toBeNull();
    if (plan.status === "needs_check") {
      expect(isNonSoftwareMissingPlanOnly(plan)).toBe(true);
    }

    // Also run through real orchestrator with an active delivery file so readProjectPlanTodosSafe executes
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("mac-primary", "PodcastShow", nonSwProjDir);
    const window = morningActivityWindow(day);
    const epFile = path.join(nonSwProjDir, "episode-1.md");
    fs.writeFileSync(epFile, "# Ep 1 draft\n", "utf8");
    const yest = new Date(window.startMs + 3_600_000);
    fs.utimesSync(epFile, yest, yest);

    const bus = new EventBus(() => {});
    const tStore = new TranscriptStore(root);
    const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());
    bots.create({
      name: "播客项目助手",
      mode: "persistent",
      entryId: "agy",
      projectId: proj.projectId,
    });

    const ctx: MorningOrchestratorContext = {
      dir: root,
      machine: { machineId: "mac-primary", displayName: "Mac", osKind: "mac" },
      db,
      store: tStore,
      bus,
      bots,
      engine: {
        busy: () => false,
        meta: {
          read: () => ({ threads: {}, projects: {} }),
          project: (p: P.ProjectRecord) => p,
          thread: (t: P.ThreadRecord) => t,
        },
        onTurnSettled: () => () => {},
        pendingQuestion: () => null,
      } as never,
      memory: store,
      nodeConfigs: () => [{ nodeId: "local", label: "Mac", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [{ nodeId: "local", label: "Mac", isLocal: true, online: true, machineId: "mac-primary" }],
      }),
    };

    const orch = new MorningBriefingOrchestrator(ctx, {
      allowedBusinessRoots: [root],
      runProjectAssistantBrief: async () => ({ threadId: "t-brief-1", text: "录制完成初稿" }),
      runMorningEditor: async () => ({ threadId: "t-ed-1", text: makeEditorOutput(day) }),
      sendFeishuDigest: async () => {},
    });
    const res = await orch.orchestrate({ day, nowMs: Date.parse(`${day}T08:00:00+08:00`) });
    const planMissing = res.missingSources.filter((m) => /plan\.md/i.test(m.label) || /plan\.md/i.test(m.reason));
    expect(planMissing).toEqual([]);
  });

  it("P2-04: mergeMorningScheduleRisks merges risks into ## 今日真需出面, strips conflicting '今天没什么要你操心', and keeps strictly <= 3 H2 sections", () => {
    const markdown = [
      "# 每日晨报 · 2026-12-25",
      "",
      "## 今日真需出面",
      "- 今天没什么要你操心",
      "",
      "## 昨日实质推进",
      "- 完成后端联调",
      "",
      "## 关注与背景",
      "- 无缺源",
    ].join("\n");
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: "2026-12-25",
      finalizedAt: "2026-12-25T08:00:00+08:00",
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [],
      highlights: [
        { id: "hl-1", section: "achievement", title: "联调完成", summary: "ok" },
      ],
      missingSources: [],
      projectBriefCount: 1,
    });
    const risks: P.MorningCompanionHighlight[] = [
      {
        id: "schedule-issue:local:s1:2026-12-25",
        section: "risk",
        title: "定时任务失败 · 夜间对账",
        summary: "Mac · 2026/12/25 03:00 · timeout",
      },
    ];

    const merged = mergeMorningScheduleRisks(markdown, companion, risks);
    const h2Headings = merged.markdown.split(/\r?\n/).filter((l) => /^##\s+/.test(l));
    expect(h2Headings).toEqual(["## 今日真需出面", "## 昨日实质推进", "## 关注与背景"]);
    expect(h2Headings.length).toBeLessThanOrEqual(3);
    expect(merged.markdown).not.toContain("## 定时任务风险");
    expect(merged.markdown).not.toContain("今天没什么要你操心");

    // Risk line appears inside ## 今日真需出面 (before ## 昨日实质推进)
    const idxRisk = merged.markdown.indexOf("定时任务失败");
    const idxAction = merged.markdown.indexOf("## 今日真需出面");
    const idxProgress = merged.markdown.indexOf("## 昨日实质推进");
    expect(idxRisk).toBeGreaterThan(idxAction);
    expect(idxRisk).toBeLessThan(idxProgress);
    expect(merged.companion.highlights[0]!.id).toBe("schedule-issue:local:s1:2026-12-25");

    // Even when a report already has 3 unrelated H2 headings, merging risks never adds a 4th H2
    const threeUnrelatedH2 = [
      "# 每日晨报 · 2026-12-25",
      "",
      "## 摘要一",
      "- 今天没什么要你操心。",
      "",
      "## 摘要二",
      "- 正常",
      "",
      "## 摘要三",
      "- 正常",
    ].join("\n");
    const mergedUnrelated = mergeMorningScheduleRisks(threeUnrelatedH2, companion, risks);
    const unrelatedH2 = mergedUnrelated.markdown.split(/\r?\n/).filter((l) => /^##\s+/.test(l));
    expect(unrelatedH2.length).toBeLessThanOrEqual(3);
    expect(mergedUnrelated.markdown).not.toContain("今天没什么要你操心");
    expect(mergedUnrelated.markdown).toContain("定时任务失败");
  });

  it("foldStaleMorningInventory marks old unchanged items staleArchived: true (configurable staleDays) while keeping updated/version-changed items active", () => {
    const day = "2026-12-25";
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-old-unchanged",
          category: "direction",
          title: "四天前的老待定",
          summary: "一直没动过",
          updatedAt: "2026-12-20T08:00:00+08:00",
          versionTag: "v1",
          options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
          locator: { projectName: "OldProj" },
        },
        {
          decisionId: "dec-fresh",
          category: "direction",
          title: "昨天刚更新",
          summary: "最新议题",
          updatedAt: "2026-12-24T12:00:00+08:00",
          options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
          locator: { projectName: "FreshProj" },
        },
        {
          decisionId: "dec-version-bumped",
          category: "accept_artifact",
          title: "老条目但版本升级了",
          summary: "出了 v2",
          updatedAt: "2026-12-20T08:00:00+08:00",
          options: [{ optionId: "o1", label: "验收", decisionText: "验收", kind: "accept_artifact", resolution: "confirmed" }],
          locator: { projectName: "ArtProj", artifactRelPath: "out/a.png", artifactVersion: "v2" },
        },
      ],
      highlights: [
        {
          id: "hl-old-3d",
          section: "attention",
          title: "三天前旧提示",
          summary: "未变化",
          updatedAt: "2026-12-22T07:00:00+08:00",
        },
      ],
      missingSources: [],
      projectBriefCount: 2,
    });

    const prevCompanion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: "2026-12-21",
      finalizedAt: "2026-12-21T08:00:00+08:00",
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-old-unchanged",
          category: "direction",
          title: "四天前的老待定",
          summary: "一直没动过",
          updatedAt: "2026-12-20T08:00:00+08:00",
          versionTag: "v1",
          options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
          locator: { projectName: "OldProj" },
        },
        {
          decisionId: "dec-version-bumped",
          category: "accept_artifact",
          title: "老条目旧版本",
          summary: "v1",
          updatedAt: "2026-12-20T08:00:00+08:00",
          options: [{ optionId: "o1", label: "验收", decisionText: "验收", kind: "accept_artifact", resolution: "confirmed" }],
          locator: { projectName: "ArtProj", artifactRelPath: "out/a.png", artifactVersion: "v1" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });

    const foldedDefault = foldStaleMorningInventory(companion, {
      day,
      previousCompanions: [prevCompanion],
    });
    expect(foldedDefault.featuredDecisions.find((d) => d.decisionId === "dec-old-unchanged")?.staleArchived).toBe(true);
    expect(foldedDefault.featuredDecisions.find((d) => d.decisionId === "dec-fresh")?.staleArchived).toBe(false);
    // Version changed from v1 -> v2, so MUST explicitly stay staleArchived: false!
    expect(foldedDefault.featuredDecisions.find((d) => d.decisionId === "dec-version-bumped")?.staleArchived).toBe(false);
    // 3 days + 1 hour old >= default 3 days -> staleArchived
    expect(foldedDefault.highlights.find((h) => h.id === "hl-old-3d")?.staleArchived).toBe(true);

    // Custom staleDays: 5 keeps 3-day-old highlight active while still folding 5-day-old decision
    const folded5d = foldStaleMorningInventory(companion, {
      day,
      staleDays: 5,
      previousCompanions: [prevCompanion],
    });
    expect(folded5d.highlights.find((h) => h.id === "hl-old-3d")?.staleArchived).toBe(false);
    expect(folded5d.featuredDecisions.find((d) => d.decisionId === "dec-old-unchanged")?.staleArchived).toBe(true);

    // P1-08: item already marked staleArchived: true that bumps from v1 -> v2 MUST unfold to staleArchived: false
    const bumpedFromArchived = P.MorningCompanion.parse({
      ...companion,
      featuredDecisions: [
        {
          decisionId: "dec-version-bumped",
          category: "accept_artifact",
          title: "曾折叠的老条目出了新版本",
          summary: "从 v1 升至 v2",
          updatedAt: "2026-12-20T08:00:00+08:00",
          staleArchived: true,
          options: [{ optionId: "o1", label: "验收", decisionText: "验收", kind: "accept_artifact", resolution: "confirmed" }],
          locator: { projectName: "ArtProj", artifactRelPath: "out/a.png", artifactVersion: "v2" },
        },
      ],
    });
    const unfolded = foldStaleMorningInventory(bumpedFromArchived, {
      day,
      previousCompanions: [prevCompanion],
    });
    expect(unfolded.featuredDecisions.find((d) => d.decisionId === "dec-version-bumped")?.staleArchived).toBe(false);
  });
});

describe("Wave 2-D · Morning Decision Follow-Up Lifecycle, Pre-Start Assessment, Idempotency & Handoff Isolation", () => {
  const DAY = "2026-12-25";

  function setupFollowUpHarness(prefix: string) {
    const { root, kbDir, store, ledger } = makeKbEnv(prefix);
    const db = new IndexDb(root);
    onTestFinished(() => {
      setMorningFollowUpAssessorForTest(null);
      db.sql.close();
    });
    const projDir = path.join(root, "proj-work");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = db.createProject("local-mach", "AlphaProj", projDir);

    const waitingThread = db.createThread(proj.projectId, "mock", "等待回答线程", null, { originKind: "user" });
    const archivedThread = db.createThread(proj.projectId, "mock", "已归档原线程", null, { originKind: "user" });
    db.update(archivedThread.threadId, { archived: true });

    const bus = new EventBus(() => {});
    const tStore = new TranscriptStore(root);
    const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());
    const assistantBot = bots.create({
      name: "Alpha项目助手",
      mode: "persistent",
      entryId: "mock",
      projectId: proj.projectId,
    });
    bots.saveRecipe(assistantBot.botId, `${PROJECT_ASSISTANT_RECIPE_MARKER}\n# Alpha项目助手\n`);
    const casualBotThread = db.createThread(proj.projectId, "mock", "助手日常聊天", null, {
      originKind: "bot",
      originId: assistantBot.botId,
      botId: assistantBot.botId,
    });
    db.updateBot(assistantBot.botId, { activeThreadId: casualBotThread.threadId });

    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: DAY,
      finalizedAt: `${DAY}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-record-only",
          category: "direction",
          title: "记录方向决策",
          summary: "仅记档",
          options: [{ optionId: "o1", label: "选A", decisionText: "选A", kind: "decide" }],
          locator: { projectName: "AlphaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: waitingThread.threadId, toolCallId: "tc-1" },
        },
        {
          decisionId: "dec-rework-ask",
          category: "direction",
          title: "UI 布局返工",
          summary: "待评估是否需要追问",
          options: [{ optionId: "o-rework", label: "驳回返工", decisionText: "驳回", kind: "decide", resolution: "rejected" }],
          locator: { projectName: "AlphaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: waitingThread.threadId, toolCallId: "tc-1" },
        },
        {
          decisionId: "dec-continue-fast",
          category: "answer_question",
          title: "直接放行续推",
          summary: "上下文明确",
          options: [{ optionId: "o-go", label: "继续", decisionText: "按方案A继续推进", kind: "decide" }],
          locator: { projectName: "AlphaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: waitingThread.threadId, toolCallId: "tc-1" },
        },
        {
          decisionId: "dec-archived-thread",
          category: "direction",
          title: "原对话已归档的续推",
          summary: "需要项目助手新开独立承接线程",
          options: [{ optionId: "o-cont", label: "确认继续", decisionText: "按新规范继续落地", kind: "decide" }],
          locator: { projectName: "AlphaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: archivedThread.threadId },
        },
        {
          decisionId: "dec-disagreement",
          category: "direction",
          title: "存在上下文分歧的续推",
          summary: "前端与后端方案存在未消解分歧",
          options: [{ optionId: "o-go", label: "继续", decisionText: "按方案推进", kind: "decide" }],
          locator: {
            projectName: "AlphaProj",
            projectId: proj.projectId,
            nodeId: "local-mach",
            threadId: waitingThread.threadId,
            toolCallId: "tc-1",
            disagreementSummary: "架构评审对缓存策略存在分歧：激进缓存 vs 保守直查",
          },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n\n## 今日真需出面\n- 4 项\n`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const answerQuestionSpy = vi.fn(async () => ({ answered: true }));
    const sendMessageSpy = vi.fn(async (tid: string) => ({ thread: db.thread(tid), runId: `run-${randomUUID().slice(0, 8)}` }));
    const botSendSpy = vi.spyOn(bots, "sendMessage");

    const ctx = {
      dir: root,
      machine: { machineId: "local-mach", displayName: "Local", osKind: "linux" as const },
      db,
      store: tStore,
      memory: store,
      ledger,
      bots,
      publishMemory: vi.fn(),
      engine: {
        pending: () => [],
        resolve: vi.fn(),
        pendingQuestion: (tid: string): P.PendingQuestionCard | null =>
          tid === waitingThread.threadId
            ? {
                toolCallId: "tc-1",
                status: "pending" as const,
                createdAt: `${DAY}T08:00:00+08:00`,
                questions: [{ id: "q1", header: "方向", question: "选哪个方案？", multiSelect: false, options: [] }],
              }
            : null,
        answerQuestion: answerQuestionSpy,
        sendMessage: sendMessageSpy,
      },
      nodeConfigs: () => [{ nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    return {
      root,
      kbDir,
      store,
      ledger,
      db,
      proj,
      waitingThread,
      archivedThread,
      assistantBot,
      casualBotThread,
      bots,
      ctx,
      answerQuestionSpy,
      sendMessageSpy,
      botSendSpy,
    };
  }

  it("intent: 'record' closes immediately (phase: 'recorded') with 0 wakeup calls", async () => {
    const env = setupFollowUpHarness("w2d-record-");
    const res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-record-only",
        intent: "record",
        decision: "仅记档选A",
      }),
    );
    expect(res.followUp?.intent).toBe("record");
    expect(res.followUp?.phase).toBe("recorded");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    expect(env.botSendSpy).toHaveBeenCalledTimes(0);
  });

  it("master KB sync failed or unknown yields phase: 'pending_sync' with 0 dispatch/wakeup calls", async () => {
    const env = setupFollowUpHarness("w2d-sync-fail-");
    const receipt: P.MorningDecisionReceipt = {
      decisionId: "dec-continue-fast",
      decisionRev: 1,
      status: "decided",
      decisionText: "继续推进",
      projectName: "AlphaProj",
      sourceProjectId: env.proj.projectId,
      sourceNodeId: "local-mach",
      sourceThreadId: env.waitingThread.threadId,
      sourceToolCallId: "tc-1",
      decidedAt: new Date().toISOString(),
    };
    const req = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-continue-fast",
      intent: "continue",
      decision: "继续推进",
    });
    const hints = buildDeliveryHints(env.store, req, receipt);

    for (const status of ["failed", "unknown"] as const) {
      const out = await handleMorningDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
        request: req,
        receipt,
        hints,
        kbSync: { status, detail: "remote kb unreachable" },
      });
      expect(out.followUp.phase).toBe("pending_sync");
      expect(out.followUp.blockedReason).toContain("决定待同步");
    }
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
  });

  it("awaiting_confirmation persists questions to decisions.companion.json (schemaVersion: 1), surfaces in report().pendingFollowUps, and dispatches once upon followUpAnswers + confirmFollowUp", async () => {
    const env = setupFollowUpHarness("w2d-confirm-");
    // [旧预期：defaultAssessMorningDecisionFollowUp 用中文正则猜意图返回追问 → 新预期：已物理删除正则猜意图，需通过 setMorningFollowUpAssessorForTest 注入模拟 AI 评估器触发 awaiting_confirmation → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    setMorningFollowUpAssessorForTest(({ intent }) =>
      intent === "rework"
        ? {
            summary: "开工前需确认返工范围。",
            questions: [
              {
                questionId: "q-rework-focus",
                question: "请确认本次返工希望重点修改哪一部分？",
                reason: "避免返工偏题",
              },
            ],
          }
        : { summary: "已核对拍板内容，直接推进。", questions: [] },
    );

    // Step 1: Mock AI assessor returns 1 unresolved question -> awaiting_confirmation, 0 wakeups
    const res1 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        resolution: "rejected",
      }),
    );
    expect(res1.followUp?.phase).toBe("awaiting_confirmation");
    expect(res1.followUp?.questions).toHaveLength(1);
    const qId = res1.followUp!.questions[0]!.questionId;
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);

    // Persisted in decisions.companion.json with schemaVersion: 1
    const ledgerDoc = readMorningDecisionsLedgerDoc(env.store);
    expect(ledgerDoc.schemaVersion).toBe(1);
    expect(ledgerDoc.receipts["dec-rework-ask"]?.followUp?.phase).toBe("awaiting_confirmation");
    expect(ledgerDoc.receipts["dec-rework-ask"]?.followUp?.questions[0]?.questionId).toBe(qId);

    // Surfaced in MorningService.report().pendingFollowUps
    const report = new MorningService(env.store, env.ledger).report(DAY);
    expect(report.pendingFollowUps?.some((p) => p.decisionId === "dec-rework-ask")).toBe(true);

    // Step 2: Submit followUpAnswers + confirmFollowUp: true -> transitions to dispatched and wakes ONCE
    const res2 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        confirmFollowUp: true,
        followUpAnswers: [{ questionId: qId, answer: "请把卡片对齐并保留详情区" }],
      }),
    );
    expect(res2.followUp?.phase).toBe("dispatched");
    expect(res2.followUp?.dispatchId).toBeTruthy();
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);
    const deliveredPayload = JSON.stringify(env.answerQuestionSpy.mock.calls[0]);
    expect(deliveredPayload).toContain("请把卡片对齐并保留详情区");

    // Step 3: Idempotent replay of the exact same confirmation does NOT double-wake!
    const res3 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        confirmFollowUp: true,
        followUpAnswers: [{ questionId: qId, answer: "请把卡片对齐并保留详情区" }],
      }),
    );
    expect(res3.followUp?.phase).toBe("dispatched");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);
    // And no longer in pendingFollowUps
    const reportAfter = new MorningService(env.store, env.ledger).report(DAY);
    expect(reportAfter.pendingFollowUps?.some((p) => p.decisionId === "dec-rework-ask")).toBe(false);
  });

  it("pragmatic assessor returning 0 questions leaves 1-sentence assessmentSummary and dispatches immediately", async () => {
    const env = setupFollowUpHarness("w2d-fast-");
    const res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "按方案A继续推进",
      }),
    );
    expect(res.followUp?.phase).toBe("dispatched");
    expect(res.followUp?.questions).toEqual([]);
    // [旧预期：默认无额外评估器时 assessmentSummary 返回非空文案 → 新预期：defaultAssessMorningDecisionFollowUp 诚实返回空摘要（不编造“已核对”），落盘后 assessmentSummary 为 undefined 并直接放行派工 → 依据：Astra R1 P1-02（decisionFollowUp.ts）]
    expect(res.followUp?.assessmentSummary).toBeUndefined();
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);
  });

  it("archived original thread opens a brand-new independent assistant handoff thread without touching bot.activeThreadId or double-creating on replay", async () => {
    const env = setupFollowUpHarness("w2d-handoff-");
    const activeBefore = env.db.bot(env.assistantBot.botId).activeThreadId;
    expect(activeBefore).toBe(env.casualBotThread.threadId);
    const threadCountBefore = env.db.threads().length;

    const res1 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-archived-thread",
        intent: "continue",
        decision: "按新规范继续落地",
      }),
    );
    expect(res1.followUp?.phase).toBe("dispatched");
    expect(res1.followUp?.target?.mode).toBe("assistant_handoff");
    expect(res1.followUp?.target?.botId).toBe(env.assistantBot.botId);
    const handoffThreadId = res1.followUp?.target?.threadId;
    // [旧预期：绕过 BotManager 直接 createThread + engine.sendMessage 新建重复线程 → 新预期：本机助手承接统一走 bots.sendMessage() 复用 BotManager 托管线程，不再另建重复线程 → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    expect(handoffThreadId).toBe(env.casualBotThread.threadId);
    expect(handoffThreadId).not.toBe(env.archivedThread.threadId);
    expect(env.db.threads().length).toBe(threadCountBefore);
    expect(env.botSendSpy).toHaveBeenCalledTimes(1);
    expect(env.botSendSpy).toHaveBeenCalledWith(
      env.assistantBot.botId,
      expect.objectContaining({ creationSource: "bot", createdBy: "morning_handoff" }),
    );
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    expect(env.db.bot(env.assistantBot.botId).activeThreadId).toBe(activeBefore);

    // Repeating same dispatch via handleMorningDecisionFollowUp hits SQLite idempotency_requests -> 0 duplicate sends!
    const savedReceipt = readMorningDecisionReceipts(env.store)["dec-archived-thread"]!;
    const replayReq = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-archived-thread",
      intent: "continue",
      decision: "按新规范继续落地",
    });
    const replay = await handleMorningDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
      request: replayReq,
      receipt: savedReceipt,
      hints: buildDeliveryHints(env.store, replayReq, savedReceipt),
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.followUp.target?.threadId).toBe(handoffThreadId);
    expect(env.db.threads().length).toBe(threadCountBefore);
    expect(env.botSendSpy).toHaveBeenCalledTimes(1);
  });

  it("archived project blocks wakeup via assertProjectRunnable (phase: 'blocked', 0 threads woken or created)", async () => {
    const env = setupFollowUpHarness("w2d-archived-proj-");
    env.db.sql.prepare("UPDATE projects SET archive_state='archived' WHERE project_id=?").run(env.proj.projectId);
    const threadCountBefore = env.db.threads().length;

    const res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "按方案A继续推进",
      }),
    );
    expect(res.followUp?.phase).toBe("blocked");
    expect(res.followUp?.blockedReason).toContain("已归档");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    expect(env.db.threads().length).toBe(threadCountBefore);
    // Verify ledger persisted the blocked follow-up
    expect(fs.existsSync(path.join(env.kbDir, MORNING_DECISIONS_LEDGER_REL))).toBe(true);
  });

  it("P0-02: re-submitting confirmFollowUp=true + intent='continue' on an already-recorded receipt causes 0 wakeups and 0 handoff threads", async () => {
    const env = setupFollowUpHarness("w2d-p0-02-");
    const threadCountBefore = env.db.threads().length;

    const first = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-archived-thread",
        intent: "record",
        decision: "仅记档不派工",
      }),
    );
    expect(first.followUp?.phase).toBe("recorded");
    expect(first.followUp?.intent).toBe("record");

    // Attempt to escalate via confirmFollowUp: true + intent: "continue" on the recorded receipt
    const replay = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-archived-thread",
        intent: "continue",
        confirmFollowUp: true,
        decision: "仅记档不派工",
      }),
    );
    expect(replay.followUp?.phase).toBe("recorded");
    expect(replay.followUp?.intent).toBe("record");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    expect(env.botSendSpy).toHaveBeenCalledTimes(0);
    expect(env.db.threads().length).toBe(threadCountBefore);
  });

  it("P1-10: context-driven assessment asks 1 concise question on continue when locator.disagreementSummary exists, whereas clear card proceeds with 0 questions", async () => {
    const env = setupFollowUpHarness("w2d-p1-10-");
    // [旧预期：defaultAssessMorningDecisionFollowUp 内置中文正则/2-gram 猜分歧与泛确认 → 新预期：已物理删除正则猜意图，改为注入 AI assessor 判定是否追问 → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    const mockAiAssessor = ({
      hints,
      request,
    }: Parameters<typeof handleMorningDecisionFollowUp>[1] extends { assessor?: infer A }
      ? A extends (arg: infer I) => unknown
        ? I
        : never
      : never) => {
      const disagreement = hints.matchedCompanion?.locator.disagreementSummary?.trim();
      if (disagreement && !request.decision.includes("灰度")) {
        return {
          summary: `存在未消解分歧：${disagreement}`,
          questions: [{ questionId: "q-disagree", question: `请明确分歧结论：${disagreement}` }],
        };
      }
      return { summary: "上下文清晰，直接放行。", questions: [] };
    };
    setMorningFollowUpAssessorForTest(mockAiAssessor);

    // Card with disagreementSummary -> injected AI assessor asks 1 concise question on continue, 0 wakeups
    const resDisagree = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-disagreement",
        intent: "continue",
        decision: "继续推进",
      }),
    );
    expect(resDisagree.followUp?.phase).toBe("awaiting_confirmation");
    expect(resDisagree.followUp?.questions).toHaveLength(1);
    expect(resDisagree.followUp?.questions[0]?.question).toContain("分歧");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);

    // Clear card with no disagreement -> proceeds directly with 0 questions and 1 wakeup
    const resClear = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "按方案A继续推进",
      }),
    );
    expect(resClear.followUp?.phase).toBe("dispatched");
    expect(resClear.followUp?.questions).toEqual([]);
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);

    // Explicit assessor param: generic "同意上线" asks 1 clarifying question, while concrete "先灰度上线" passes with 0 questions
    const rolloutReceipt: P.MorningDecisionReceipt = {
      decisionId: "dec-rollout-scope",
      decisionRev: 1,
      status: "decided",
      decisionText: "同意上线",
      projectName: "AlphaProj",
      sourceProjectId: env.proj.projectId,
      sourceNodeId: "local-mach",
      sourceThreadId: env.waitingThread.threadId,
      sourceToolCallId: "tc-1",
      decidedAt: new Date().toISOString(),
    };
    const rolloutCompanionDecision: P.MorningCompanionDecision = {
      decisionId: "dec-rollout-scope",
      category: "direction",
      title: "上线范围确认",
      summary: "上线范围存在分歧",
      options: [{ optionId: "o1", label: "继续", decisionText: "同意上线", kind: "decide" }],
      locator: {
        projectName: "AlphaProj",
        projectId: env.proj.projectId,
        nodeId: "local-mach",
        threadId: env.waitingThread.threadId,
        toolCallId: "tc-1",
        disagreementSummary: "上线范围存在分歧，全量还是灰度？",
      },
    };
    const genericReq = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-rollout-scope",
      intent: "continue",
      decision: "同意上线",
    });
    const genericOut = await handleMorningDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
      request: genericReq,
      receipt: rolloutReceipt,
      hints: { ...buildDeliveryHints(env.store, genericReq, rolloutReceipt), matchedCompanion: rolloutCompanionDecision },
      assessor: mockAiAssessor,
    });
    expect(genericOut.followUp.phase).toBe("awaiting_confirmation");
    expect(genericOut.followUp.questions).toHaveLength(1);
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);

    const concreteReq = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-rollout-scope",
      intent: "continue",
      decision: "先灰度上线",
    });
    const concreteOut = await handleMorningDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
      request: concreteReq,
      receipt: { ...rolloutReceipt, decisionText: "先灰度上线" },
      hints: { ...buildDeliveryHints(env.store, concreteReq, rolloutReceipt), matchedCompanion: rolloutCompanionDecision },
      assessor: mockAiAssessor,
    });
    expect(concreteOut.followUp.phase).toBe("dispatched");
    expect(concreteOut.followUp.questions).toEqual([]);
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(2);
  });

  it("P1-11: real handleMemoryModule /decide route catches KbPrimaryError(504) from flushPending(), returns phase='pending_sync', persists versioned receipt surviving GET morning-report, and re-throws explicit 409 conflict", async () => {
    const env = setupFollowUpHarness("w2d-p1-11-");
    // [旧预期：rmSync 删除 decisions.companion.json 测外部 pending-sync-followups.json 覆盖层 → 新预期：本地覆盖层已物理删除，flushPending() 504 时单份版本化回执直接在 decisions.companion.json 持久化 phase='pending_sync' 并跨 GET morning-report 读回，409 仍显式抛出 → 依据：第 1 批纠偏重构（memory.ts / decisionCoordinator.ts）]
    vi.spyOn(env.store, "flushPending").mockImplementation(async () => {
      throw new KbPrimaryError(504, "GATEWAY_TIMEOUT", "kb primary timed out after 504");
    });

    const res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "按方案A继续推进",
      }),
    );

    expect(res.followUp?.phase).toBe("pending_sync");
    expect(res.followUp?.intent).toBe("continue");
    expect(res.decisionReceipt?.intent).toBe("continue");
    expect(res.decisionReceipt?.followUp?.phase).toBe("pending_sync");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);

    // Persisted single versioned receipt survives GET /api/overview/morning-report readback!
    const reportAfter504 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({}, "", "GET"),
    );
    expect(reportAfter504.decisionReceipts?.["dec-continue-fast"]?.followUp?.phase).toBe("pending_sync");
    expect(reportAfter504.decisionReceipts?.["dec-continue-fast"]?.intent).toBe("continue");

    // Explicit 409 conflict MUST be re-thrown instead of masked as pending_sync!
    vi.spyOn(env.store, "flushPending").mockRejectedValue(
      new KbPrimaryError(409, "STALE_BASELINE", "explicit version conflict"),
    );
    await expect(
      handleMemoryModule(
        env.ctx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-record-only",
          intent: "continue",
          decision: "触发409冲突",
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("P1-12: concurrent delayed dispatch creates ONLY 1 handoff thread; updating decision v1 -> v2 increments decisionRev so v2 dispatches once and duplicate v2 is idempotent", async () => {
    const env = setupFollowUpHarness("w2d-p1-12-");
    const threadCountBefore = env.db.threads().length;

    // [旧预期：并发派工延迟 engine.sendMessage 并新建 1 条重复线程 → 新预期：本机助手承接走 bots.sendMessage()，并发派工仅调用 1 次 bots.sendMessage() 且不新建重复线程 → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    const origBotSend = BotManager.prototype.sendMessage.bind(env.bots);
    env.botSendSpy.mockImplementation(async (botId: string, req: P.SendBotMessageRequest) => {
      await new Promise((r) => setTimeout(r, 60));
      return origBotSend(botId, req);
    });

    const receiptV1: P.MorningDecisionReceipt = {
      decisionId: "dec-archived-thread",
      decisionRev: 1,
      status: "decided",
      decisionText: "v1 决策落地",
      projectName: "AlphaProj",
      sourceProjectId: env.proj.projectId,
      sourceNodeId: "local-mach",
      sourceThreadId: env.archivedThread.threadId,
      decidedAt: new Date().toISOString(),
    };
    const reqV1 = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-archived-thread",
      intent: "continue",
      decision: "v1 决策落地",
    });
    const hintsV1 = buildDeliveryHints(env.store, reqV1, receiptV1);
    const targetInfo = {
      target: {
        mode: "assistant_handoff" as const,
        nodeId: "local-mach",
        projectId: env.proj.projectId,
        botId: env.assistantBot.botId,
      },
      isLocal: true,
      projectId: env.proj.projectId,
      projectArchived: false,
    };

    // Concurrent delayed dispatches -> ONLY 1 bots.sendMessage call and 0 duplicate threads!
    const [d1, d2] = await Promise.all([
      dispatchDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
        intent: "continue",
        request: reqV1,
        receipt: receiptV1,
        hints: hintsV1,
        targetInfo,
        assessedAt: new Date().toISOString(),
        questions: [],
      }),
      dispatchDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
        intent: "continue",
        request: reqV1,
        receipt: receiptV1,
        hints: hintsV1,
        targetInfo,
        assessedAt: new Date().toISOString(),
        questions: [],
      }),
    ]);
    expect(d1.followUp.phase).toBe("dispatched");
    expect(d2.followUp.phase).toBe("dispatched");
    expect(d1.followUp.target?.threadId).toBe(env.casualBotThread.threadId);
    expect(d1.followUp.target?.threadId).toBe(d2.followUp.target?.threadId);
    expect(env.db.threads().length).toBe(threadCountBefore);
    expect(env.botSendSpy).toHaveBeenCalledTimes(1);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);

    // Real v1 -> v2 decision update via handleMemoryModule (/decide then amend)
    const v1Res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "v1 执行方案",
      }),
    );
    expect(v1Res.decisionReceipt?.decisionRev).toBe(1);
    expect(v1Res.followUp?.dispatchId).toBe("morning-dispatch:dec-continue-fast:rev1");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);

    // Amend same decision to v2 -> decisionRev increments to 2 and dispatches ONCE
    const v2Res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        kind: "amend",
        intent: "continue",
        decision: "v2 修订方案",
      }),
    );
    expect(v2Res.decisionReceipt?.decisionRev).toBe(2);
    expect(v2Res.followUp?.phase).toBe("dispatched");
    expect(v2Res.followUp?.dispatchId).toBe("morning-dispatch:dec-continue-fast:rev2");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(2);

    // Duplicate v2 replay is idempotent -> 0 extra dispatches
    const savedV2 = readMorningDecisionReceipts(env.store)["dec-continue-fast"]!;
    const v2Dup = await handleMorningDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
      request: P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "v2 修订方案",
      }),
      receipt: savedV2,
      hints: buildDeliveryHints(
        env.store,
        P.MorningDecideRequest.parse({
          source: "companion",
          reportDate: DAY,
          decisionId: "dec-continue-fast",
          intent: "continue",
          decision: "v2 修订方案",
        }),
        savedV2,
      ),
    });
    expect(v2Dup.idempotentReplay).toBe(true);
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(2);

    // P1-12 in-flight SQLite slot returns phase='assessing' instead of falsely reporting 'dispatched'
    const inFlightDecisionId = "dec-in-flight-slot";
    env.db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
      .run(
        `morning-dispatch:${inFlightDecisionId}`,
        `morning-dispatch:${inFlightDecisionId}:rev1`,
        "__claiming__",
        JSON.stringify({ status: "in_flight" }),
        new Date().toISOString(),
      );
    const inFlightRes = await dispatchDecisionFollowUp(env.ctx as unknown as MorningFollowUpContext, {
      intent: "continue",
      request: P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: DAY,
        decisionId: inFlightDecisionId,
        intent: "continue",
        decision: "测试在途占槽",
      }),
      receipt: {
        decisionId: inFlightDecisionId,
        decisionRev: 1,
        status: "decided",
        decisionText: "测试在途占槽",
        projectName: "AlphaProj",
        sourceProjectId: env.proj.projectId,
        sourceNodeId: "local-mach",
        sourceThreadId: env.archivedThread.threadId,
        decidedAt: new Date().toISOString(),
      },
      hints: { isAuthorizeOnce: false, effectiveResolution: "confirmed" },
      targetInfo,
      assessedAt: new Date().toISOString(),
      questions: [],
    });
    expect(inFlightRes.followUp.phase).toBe("assessing");
    expect(inFlightRes.idempotentReplay).toBe(true);
  });

  it("P1-13: empty followUpAnswers with confirmFollowUp=true stays awaiting_confirmation; non-empty follow-up '只修布局' is preserved in answerQuestion payload even when base decision matches preset option", async () => {
    const env = setupFollowUpHarness("w2d-p1-13-");
    // Give pendingQuestion a preset option matching the base decision "驳回"
    env.ctx.engine.pendingQuestion = (tid: string): P.PendingQuestionCard | null =>
      tid === env.waitingThread.threadId
        ? {
            toolCallId: "tc-1",
            status: "pending" as const,
            createdAt: `${DAY}T08:00:00+08:00`,
            questions: [
              {
                id: "q1",
                header: "方向",
                question: "是否通过？",
                multiSelect: false,
                options: [
                  { label: "通过", description: "通过" },
                  { label: "驳回", description: "驳回修改" },
                ],
              },
            ],
          }
        : null;

    // [旧预期：defaultAssessMorningDecisionFollowUp 内置中文正则触发追问 → 新预期：注入模拟 AI assessor 触发 awaiting_confirmation → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    setMorningFollowUpAssessorForTest(({ intent }) =>
      intent === "rework"
        ? {
            summary: "开工前需确认返工重点。",
            questions: [{ questionId: "q-layout", question: "这次返工希望重点修改哪一部分？" }],
          }
        : { summary: "直接推进。", questions: [] },
    );

    // Step 1: Mock AI assessor triggers awaiting_confirmation
    const res1 = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        resolution: "rejected",
      }),
    );
    expect(res1.followUp?.phase).toBe("awaiting_confirmation");
    const qId = res1.followUp!.questions[0]!.questionId;

    // Step 2: confirmFollowUp: true with empty followUpAnswers MUST stay awaiting_confirmation with 0 wakeups
    const resEmpty = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        confirmFollowUp: true,
        followUpAnswers: [],
      }),
    );
    expect(resEmpty.followUp?.phase).toBe("awaiting_confirmation");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);

    // Step 3: Non-empty follow-up "只修布局" dispatches AND preserves "只修布局" in answerQuestion payload despite preset option match
    const resAnswered = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-rework-ask",
        intent: "rework",
        decision: "驳回",
        confirmFollowUp: true,
        followUpAnswers: [{ questionId: qId, answer: "只修布局" }],
      }),
    );
    expect(resAnswered.followUp?.phase).toBe("dispatched");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(1);
    const answerPayload = (env.answerQuestionSpy.mock.calls[0] as unknown[])[1] as P.AnswerQuestionRequest;
    expect(answerPayload.answers[0]?.selectedOptions).toEqual(["驳回"]);
    expect(answerPayload.answers[0]?.customText).toContain("只修布局");
  });

  it("P1-14: when dedicated project assistant is disabled while a normal Bot is enabled in the same project, normal Bot is NOT hijacked for assistant_handoff", async () => {
    const env = setupFollowUpHarness("w2d-p1-14-");
    // Disable the dedicated project assistant via real BotManager.update
    env.bots.update(env.assistantBot.botId, { enabled: false });
    expect(env.bots.list().find((b) => b.botId === env.assistantBot.botId)?.enabled).toBe(false);
    // Enable an unrelated normal persistent Bot in the same project (NO project assistant marker)
    const normalBot = env.bots.create({
      name: "日常巡检普通机器人",
      mode: "persistent",
      entryId: "mock",
      projectId: env.proj.projectId,
      enabled: true,
    });
    expect(normalBot.isProjectAssistant).toBe(false);

    const threadCountBefore = env.db.threads().length;
    const res = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-archived-thread",
        intent: "continue",
        decision: "按新规范继续落地",
      }),
    );
    expect(res.followUp?.phase).toBe("blocked");
    expect(res.followUp?.target?.mode).toBe("none");
    expect(res.followUp?.target?.botId).toBeUndefined();
    expect(env.db.threads().length).toBe(threadCountBefore);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    expect(env.botSendSpy).toHaveBeenCalledTimes(0);
  });

  it("P1-14: handoff requestId passes SendMessageRequest.parse (valid z.uuid()), remote handoff failure NEVER falls back to local bot, and anchor-mismatched live thread blocks without hijacking or spawning handoff", async () => {
    const env = setupFollowUpHarness("w2d-p1-14-uuid-");

    // 1. Valid UUIDv4 requestId in local handoff bots.sendMessage call
    // [旧预期：本机助手承接绕过 BotManager 调 engine.sendMessage → 新预期：统一走 bots.sendMessage() 且 requestId 通过 SendBotMessageRequest/SendMessageRequest 校验 → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    const handoffRes = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-archived-thread",
        intent: "continue",
        decision: "按新规范继续落地",
      }),
    );
    expect(handoffRes.followUp?.phase).toBe("dispatched");
    expect(env.botSendSpy).toHaveBeenCalledTimes(1);
    expect(env.sendMessageSpy).toHaveBeenCalledTimes(0);
    const sentInput = (env.botSendSpy.mock.calls[0] as unknown[])[1] as P.SendBotMessageRequest;
    expect(() => P.SendBotMessageRequest.parse(sentInput)).not.toThrow();
    expect(() => P.SendMessageRequest.parse(sentInput)).not.toThrow();
    expect(handoffRes.followUp?.dispatchId).toBe("morning-dispatch:dec-archived-thread:rev1");

    // 2. Remote handoff failure MUST NOT fall back to local project assistant even when projectName matches locally
    const threadCountBeforeRemote = env.db.threads().length;
    const remoteReq = P.MorningDecideRequest.parse({
      source: "companion",
      reportDate: DAY,
      decisionId: "dec-remote-archived",
      intent: "continue",
      decision: "远端继续推进",
      targetNodeId: "remote-node-2",
      targetThreadId: "remote-thread-archived",
      projectName: "AlphaProj",
    });
    const remoteReceipt: P.MorningDecisionReceipt = {
      decisionId: "dec-remote-archived",
      decisionRev: 1,
      status: "decided",
      decisionText: "远端继续推进",
      projectName: "AlphaProj",
      sourceNodeId: "remote-node-2",
      sourceThreadId: "remote-thread-archived",
      decidedAt: new Date().toISOString(),
    };
    const remoteCtx: MorningFollowUpContext = {
      ...(env.ctx as unknown as MorningFollowUpContext),
      nodeConfigs: () => [
        { nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" },
        { nodeId: "remote-node-2", label: "RemoteMac", baseUrl: "http://127.0.0.1:2", isLocal: false, token: "tok" },
      ],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [
          { nodeId: "local", label: "Local", isLocal: true, online: true, machineId: "local-mach" },
          { nodeId: "remote-node-2", label: "RemoteMac", isLocal: false, online: true, machineId: "remote-mach-2" },
        ],
      }),
      createRemoteClient: () => ({
        snapshot: async () => ({ projects: [], bots: [] }) as never,
        listBots: async () => [],
        sendBotMessage: async () => {
          throw new Error("should not send");
        },
      }),
    };
    // Simulate remote waiting thread archived via valid ThreadDetailResponse -> fallback tries remote assistant -> finds no remote project -> stays blocked without falling back to local bot!
    const origFetch = globalThis.fetch;
    const nowIso = new Date().toISOString();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          epoch: "e1",
          seq: 1,
          thread: {
            threadId: "remote-thread-archived",
            projectId: "remote-proj-1",
            entryId: "mock",
            title: "远端已归档会话",
            status: "idle",
            archived: true,
            lastActivityAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          items: [],
          pendingApprovals: [],
          touchedFiles: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const remoteRes = await handleMorningDecisionFollowUp(remoteCtx, {
        request: remoteReq,
        receipt: remoteReceipt,
        hints: buildDeliveryHints(env.store, remoteReq, remoteReceipt),
      });
      expect(remoteRes.followUp.phase).toBe("blocked");
      expect(remoteRes.followUp.target?.mode).toBe("none");
      expect(remoteRes.followUp.blockedReason).toContain("远端");
      expect(env.db.threads().length).toBe(threadCountBeforeRemote);
      expect(env.botSendSpy).toHaveBeenCalledTimes(1); // still only from step 1
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. [旧预期：原窗 pendingQuestion 锚点变更（not_waiting）直接 blocked 且不交助手 → 新预期：原窗在等另一件事时不串题干扰原窗，交本项目专属助手独立承接（走 bots.sendMessage）；仅无可用助手或 authorize_once 时才 blocked → 依据：第 1 批纠偏重构（decisionFollowUp.ts）]
    const threadCountBeforeMismatch = env.db.threads().length;
    env.ctx.engine.pendingQuestion = (tid: string): P.PendingQuestionCard | null =>
      tid === env.waitingThread.threadId
        ? {
            toolCallId: "tc-NEW-DIFFERENT-QUESTION",
            status: "pending" as const,
            createdAt: `${DAY}T09:00:00+08:00`,
            questions: [{ id: "q2", header: "新问题", question: "另一件完全不同的事？", multiSelect: false, options: [] }],
          }
        : null;
    const mismatchRes = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-continue-fast",
        intent: "continue",
        decision: "按方案A继续推进",
      }),
    );
    expect(mismatchRes.followUp?.phase).toBe("dispatched");
    expect(mismatchRes.followUp?.target?.mode).toBe("assistant_handoff");
    expect(mismatchRes.followUp?.target?.botId).toBe(env.assistantBot.botId);
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0); // never hijacked waitingThread!
    expect(env.botSendSpy).toHaveBeenCalledTimes(2);
    const handoffPayload = (env.botSendSpy.mock.calls[1] as unknown[])[1] as P.SendBotMessageRequest;
    expect(handoffPayload.text).toContain("切勿干扰原窗当前问题");
    expect(env.db.threads().length).toBe(threadCountBeforeMismatch);

    // When no project assistant is available (disabled), not_waiting still blocks cleanly!
    env.bots.update(env.assistantBot.botId, { enabled: false });
    const mismatchNoBotRes = await handleMemoryModule(
      env.ctx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: DAY,
        decisionId: "dec-disagreement",
        intent: "continue",
        decision: "无助手时阻塞不串题",
      }),
    );
    expect(mismatchNoBotRes.followUp?.phase).toBe("blocked");
    expect(mismatchNoBotRes.followUp?.target?.mode).toBe("none");
    expect(env.answerQuestionSpy).toHaveBeenCalledTimes(0);
    expect(env.botSendSpy).toHaveBeenCalledTimes(2);
  });
});

describe("Wave 2-E · Zero-Side-Effect Live Morning Rehearsal", () => {
  it("runMorningRehearsal executes real orchestrator into isolated rehearsalDir with 0 formal KB/Bot/DB/Engine/Feishu side effects", async () => {
    const day = "2026-12-25";
    const { root, kbDir, store } = makeKbEnv("w2e-rehearsal-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());

    // Create an active local project WITHOUT an existing project assistant so the orchestrator exercises provisioning too!
    const projDir = path.join(root, "live-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = db.createProject("mac-live", "LiveProdProj", projDir);
    const window = morningActivityWindow(day);
    const changedFile = path.join(projDir, "report.md");
    fs.writeFileSync(changedFile, "# Live progress\n", "utf8");
    const yest = new Date(window.startMs + 3_600_000);
    fs.utimesSync(changedFile, yest, yest);

    const bus = new EventBus(() => {});
    const tStore = new TranscriptStore(root);
    const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());

    // Formal side-effect spies that MUST all stay at 0 calls!
    const spyApplyBatch = vi.spyOn(store, "applyBatchChanges");
    const spyFlushPending = vi.spyOn(store, "flushPending");
    const spyBotsCreate = vi.spyOn(bots, "create");
    const spyBotsSaveRecipe = vi.spyOn(bots, "saveRecipe");
    const spyBotsSendMessage = vi.spyOn(bots, "sendMessage");
    const spyDbCreateThread = vi.spyOn(db, "createThread");
    const spyEngineSend = vi.fn();
    const spyPublishMemory = vi.fn();
    const spyFormalFeishu = vi.fn();

    const ctx: MorningOrchestratorContext = {
      dir: root,
      machine: { machineId: "mac-live", displayName: "MacLive", osKind: "mac" },
      db,
      store: tStore,
      bus,
      bots,
      engine: {
        busy: () => false,
        sendMessage: spyEngineSend,
        meta: {
          read: () => ({ threads: {}, projects: {} }),
          project: (p: P.ProjectRecord) => p,
          thread: (t: P.ThreadRecord) => t,
        },
        onTurnSettled: () => () => {},
        pendingQuestion: () => null,
      } as never,
      memory: store,
      publishMemory: spyPublishMemory,
      nodeConfigs: () => [{ nodeId: "local", label: "MacLive", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [{ nodeId: "local", label: "MacLive", isLocal: true, online: true, machineId: "mac-live" }],
      }),
    };

    const rehearsalDir = tempDir("w2e-rehearsal-out-");
    const res = await runMorningRehearsal(
      ctx,
      { day, nowMs: Date.parse(`${day}T08:00:00+08:00`), rehearsalDir },
      { allowedBusinessRoots: [root], sendFeishuDigest: spyFormalFeishu },
    );

    expect(res.ok).toBe(true);
    expect(res.day).toBe(day);
    expect(res.rehearsalMode).toBe("synthetic_fallback");
    expect(res.rehearsalDir).toBe(fs.realpathSync(rehearsalDir));
    expect(res.sideEffectCounts).toEqual({
      formalKbWrites: 0,
      formalBotActions: 0,
      formalNotifications: 0,
    });

    // Isolated artifacts exist under rehearsalDir and are valid
    expect(res.markdownPath).toBeTruthy();
    expect(res.companionPath).toBeTruthy();
    expect(res.markdownPath!.startsWith(res.rehearsalDir)).toBe(true);
    expect(res.companionPath!.startsWith(res.rehearsalDir)).toBe(true);
    expect(fs.existsSync(res.markdownPath!)).toBe(true);
    expect(fs.existsSync(res.companionPath!)).toBe(true);
    expect(fs.existsSync(res.statusPath)).toBe(true);
    const parsedCompanion = P.MorningCompanion.parse(JSON.parse(fs.readFileSync(res.companionPath!, "utf8")));
    expect(parsedCompanion.date).toBe(day);
    // Synthetic fallback does NOT count synthetic briefs as real model-generated briefs
    expect(res.result.projectBriefsGenerated).toBe(0);
    expect(res.result.modelCalls).toBe(0);
    expect(parsedCompanion.projectBriefCount).toBe(1);

    // Formal KB has ZERO new morning artifacts
    expect(fs.existsSync(path.join(kbDir, `晨报/${day}.md`))).toBe(false);
    expect(fs.existsSync(path.join(kbDir, `晨报/${day}.companion.json`))).toBe(false);
    // Formal DB bots untouched
    expect(bots.list()).toHaveLength(0);

    // Every single formal side-effect spy called 0 times!
    expect(spyApplyBatch).toHaveBeenCalledTimes(0);
    expect(spyFlushPending).toHaveBeenCalledTimes(0);
    expect(spyBotsCreate).toHaveBeenCalledTimes(0);
    expect(spyBotsSaveRecipe).toHaveBeenCalledTimes(0);
    expect(spyBotsSendMessage).toHaveBeenCalledTimes(0);
    expect(spyDbCreateThread).toHaveBeenCalledTimes(0);
    expect(spyEngineSend).toHaveBeenCalledTimes(0);
    expect(spyPublishMemory).toHaveBeenCalledTimes(0);
    expect(spyFormalFeishu).toHaveBeenCalledTimes(0);
  });

  it("P0-03 & Rehearsal Reality: rejects formal KB dir, formal ctx.dir, and symlink alias with 0 formal mutations; isolated model runner returns real featuredDecisions with rehearsalMode='isolated_model'", async () => {
    const day = "2026-12-25";
    const { root, kbDir, store } = makeKbEnv("w2e-p0-03-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());

    const projDir = path.join(root, "model-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = db.createProject("mac-live", "ModelProj", projDir);
    const window = morningActivityWindow(day);
    const f = path.join(projDir, "spec.md");
    fs.writeFileSync(f, "# spec\n", "utf8");
    const yest = new Date(window.startMs + 3_600_000);
    fs.utimesSync(f, yest, yest);

    const bus = new EventBus(() => {});
    const tStore = new TranscriptStore(root);
    const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());

    const spyApplyBatch = vi.spyOn(store, "applyBatchChanges");
    const spyBotsCreate = vi.spyOn(bots, "create");
    const spyDbCreateThread = vi.spyOn(db, "createThread");
    const spyPublishMemory = vi.fn();

    const ctx: MorningOrchestratorContext = {
      dir: root,
      machine: { machineId: "mac-live", displayName: "MacLive", osKind: "mac" },
      db,
      store: tStore,
      bus,
      bots,
      engine: {
        busy: () => false,
        meta: {
          read: () => ({ threads: {}, projects: {} }),
          project: (p: P.ProjectRecord) => p,
          thread: (t: P.ThreadRecord) => t,
        },
        onTurnSettled: () => () => {},
        pendingQuestion: () => null,
      } as never,
      memory: store,
      publishMemory: spyPublishMemory,
      nodeConfigs: () => [{ nodeId: "local", label: "MacLive", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({
        localNodeId: "local",
        nodes: [{ nodeId: "local", label: "MacLive", isLocal: true, online: true, machineId: "mac-live" }],
      }),
    };

    // Create symlink aliases pointing to formal KB dir and formal ctx.dir
    const aliasHost = tempDir("w2e-alias-host-");
    const kbAlias = path.join(aliasHost, "kb-link");
    const ctxAlias = path.join(aliasHost, "ctx-link");
    fs.symlinkSync(kbDir, kbAlias);
    fs.symlinkSync(root, ctxAlias);

    // 1. Passing formal KB dir, formal ctx.dir, or symlink aliases MUST reject with 0 formal mutations
    for (const dangerousDir of [kbDir, root, kbAlias, ctxAlias]) {
      await expect(
        runMorningRehearsal(ctx, { day, nowMs: Date.parse(`${day}T08:00:00+08:00`), rehearsalDir: dangerousDir }),
      ).rejects.toThrow(/演练目录/);
    }
    // 1b. Intermediate symlink rehearsalDir/modules -> ctx.dir/modules MUST also be hard-rejected with 0 formal status/checkpoint writes!
    const escapedRehearsalDir = tempDir("w2e-escape-modules-");
    const formalModulesDir = path.join(root, "modules");
    fs.mkdirSync(formalModulesDir, { recursive: true });
    fs.symlinkSync(formalModulesDir, path.join(escapedRehearsalDir, "modules"));
    await expect(
      runMorningRehearsal(ctx, { day, nowMs: Date.parse(`${day}T08:00:00+08:00`), rehearsalDir: escapedRehearsalDir }),
    ).rejects.toThrow(/演练目录/);
    expect(fs.existsSync(morningStatusPath(root, day))).toBe(false);
    expect(fs.existsSync(path.join(formalModulesDir, "morning"))).toBe(false);

    expect(spyApplyBatch).toHaveBeenCalledTimes(0);
    expect(spyBotsCreate).toHaveBeenCalledTimes(0);
    expect(spyDbCreateThread).toHaveBeenCalledTimes(0);
    expect(spyPublishMemory).toHaveBeenCalledTimes(0);
    expect(fs.existsSync(path.join(kbDir, `晨报/${day}.md`))).toBe(false);

    // 2. Isolated model runner callback returns real featuredDecisions -> rehearsalMode: "isolated_model", 0 formal side effects
    const isolatedDir = tempDir("w2e-model-out-");
    const isolatedDecision: P.MorningCompanionDecision = {
      decisionId: "dec-rehearsal-model-1",
      category: "direction",
      title: "是否启用隔离演练新策略",
      summary: "来自隔离模型总编的真实待拍板项",
      options: [{ optionId: "opt-1", label: "采纳", decisionText: "采纳新策略", kind: "decide" }],
      locator: { projectName: "ModelProj", projectId: proj.projectId, nodeId: "local" },
    };
    const modelRes = await runMorningRehearsal(
      ctx,
      { day, nowMs: Date.parse(`${day}T08:00:00+08:00`), rehearsalDir: isolatedDir },
      {
        allowedBusinessRoots: [root],
        runProjectAssistantBrief: async () => ({
          threadId: "iso-brief-1",
          text: "完成规格评审，待拍板 1 项",
          executionReceipt: { realModel: true, invocationId: "inv-brief-1", entryId: "agy", modelId: "gemini-4-neon-low" },
        }),
        runMorningEditor: async () => ({
          threadId: "iso-editor-1",
          text: makeEditorOutput(day, { decisions: [isolatedDecision] }),
          executionReceipt: { realModel: true, invocationId: "inv-editor-1", entryId: "agy", modelId: "gemini-4-neon-low" },
        }),
      },
    );

    expect(modelRes.ok).toBe(true);
    expect(modelRes.rehearsalMode).toBe("isolated_model");
    expect(modelRes.result.projectBriefsGenerated).toBe(1);
    expect(modelRes.result.modelCalls).toBeGreaterThanOrEqual(2);
    expect(modelRes.sideEffectCounts).toEqual({
      formalKbWrites: 0,
      formalBotActions: 0,
      formalNotifications: 0,
    });
    const writtenComp = P.MorningCompanion.parse(JSON.parse(fs.readFileSync(modelRes.companionPath!, "utf8")));
    expect(writtenComp.featuredDecisions).toHaveLength(1);
    expect(writtenComp.featuredDecisions[0]!.decisionId).toBe("dec-rehearsal-model-1");

    // Still 0 formal side effects
    expect(fs.existsSync(path.join(kbDir, `晨报/${day}.md`))).toBe(false);
    expect(fs.existsSync(path.join(kbDir, `晨报/${day}.companion.json`))).toBe(false);
    expect(spyApplyBatch).toHaveBeenCalledTimes(0);
    expect(spyBotsCreate).toHaveBeenCalledTimes(0);
    expect(spyDbCreateThread).toHaveBeenCalledTimes(0);
    expect(spyPublishMemory).toHaveBeenCalledTimes(0);
  });
});
