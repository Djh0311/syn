import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  deliverDecisionToWaitingThread,
  readMorningDecisionReceipts,
  syncThreadBusEventToMorning,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import { MorningBriefingOrchestrator } from "../src/kernel/memory/morningOrchestrator";
import {
  buildMorningEditorPrompt,
  morningCompanionRelPath,
  readAnsweredAndSnoozedSets,
  sanitizeAndBuildCompanion,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { MorningService } from "../src/kernel/memory/morningReport";
import {
  ensureActiveProjectAssistants,
  isDedicatedProjectAssistantBot,
  selectActiveBusinessProjects,
} from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import * as P from "../src/shared/protocol";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

function makeTmpKb(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const kbDir = path.join(root, "01-精华层");
  fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new MarkdownStore(root, kbDir);
  const ledger = new LedgerStore(store, root);
  return { root, kbDir, store, ledger };
}

function makeMemoryReq(data: Record<string, unknown>) {
  return {
    section: "overview",
    id: "morning-report",
    action: "decide",
    sub: "",
    rest: [],
    url: new URL("http://localhost/api/overview/morning-report/decide"),
    method: "POST",
    data,
    headers: {},
    auth: { caller: "desktop", tokenId: "tok" },
    setUndo: () => {},
    versions: () => {},
    recoverModule: async () => { throw new Error("unused"); },
    recordConfigHash: () => {},
    createdProject: () => {},
    cursor: { epoch: "e", seq: 1 },
    dispatch: async () => { throw new Error("unused"); },
    current: () => ({ options: {} }),
  } as never;
}

describe("Phase 1 · Astra Round-2 Re-Verification Fixes (All 9 Remaining PARTIAL Findings)", () => {
  it("P0-01: '拒绝' option button omitting `resolution` calls reject_once (never allow_once), and questions/conditional approvals return 400 with 0 approvals", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-r2-p0-01-");
    const day = "2026-12-14";
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-auth-no-res",
          category: "authorize_once",
          title: "允许生成预览图",
          summary: "仅生成预览",
          options: [
            { optionId: "deny", label: "拒绝", decisionText: "拒绝", kind: "authorize_once" },
            { optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" },
          ],
          locator: { projectName: "社交棋", threadId: "T-1", approvalId: "APP-B" },
        },
        {
          decisionId: "dec-auth-free",
          category: "authorize_once",
          title: "普通单次推送授权",
          summary: "单次推送",
          options: [{ optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "T-2", approvalId: "APP-C" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# 每日晨报 ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const resolved: Array<[string, P.ResolveApprovalRequest]> = [];
    const fakeCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }) },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: (tid?: string) => [
          P.PendingApproval.parse({
            approvalId: tid === "T-2" ? "APP-C" : "APP-B",
            threadId: tid ?? "T-1",
            createdAt: new Date().toISOString(),
            title: "Exec",
            kind: "exec",
            rawInput: {},
            options: [
              { optionId: "1", name: "Allow", kind: "allow_once" },
              { optionId: "2", name: "Deny", kind: "reject_once" },
            ],
          }),
        ],
        resolve: (_tid: string, appId: string, ans: P.ResolveApprovalRequest) => {
          resolved.push([appId, ans]);
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // 1) Clicking "拒绝" option WITHOUT `resolution` -> calls `reject_once` ("2"), receipt is `decided`!
    const denyRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-no-res", optionId: "deny", kind: "authorize_once", decision: "拒绝" }),
    );
    expect(resolved).toEqual([["APP-B", { optionId: "2" }]]);
    expect(denyRes.decisionReceipt?.status).toBe("decided");

    // 2) Interrogatives & conditional free-text MUST NOT approve (`deferred` with verbatim preserved, 0 additional resolve calls)
    for (const text of ["可以吗？", "可以等我确认后再推送吗？", "同意先评估，推送等我确认"]) {
      const deferRes = await handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-auth-free", kind: "decide", decision: text }),
      );
      expect(deferRes.decisionReceipt?.status).toBe("deferred");
      expect(deferRes.decisionReceipt?.userVerbatim).toBe(text);
    }
    expect(resolved).toHaveLength(1);
  });

  it("P0-02: morning finalization never guesses sole pending approvalId/toolCallId for thread-only cards, and paginated missing anchor never delivers", async () => {
    const { root, store, ledger } = makeTmpKb("p1-r2-p0-02-");
    const day = "2026-12-14";
    const resolved: unknown[] = [];
    const answered: unknown[] = [];

    const orchCtx = {
      dir: root,
      machine: { machineId: "local", displayName: "Mac", osKind: "mac" as const },
      db: {
        projects: () => [],
        threads: () => [],
        thread: () => ({ archived: false } as P.ThreadRecord),
      },
      store: { read: () => [] },
      bus: { emit: () => {} },
      bots: { list: () => [], create: vi.fn(), ensureBotSystemProject: vi.fn() },
      engine: {
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "UNRELATED-DEL-ORIG",
            threadId: "T-preview",
            createdAt: new Date().toISOString(),
            title: "删除 original.png",
            kind: "exec",
            rawInput: {},
            options: [{ optionId: "1", name: "Allow", kind: "allow_once" }],
          }),
        ],
        pendingQuestion: (): P.PendingQuestionCard => ({
          toolCallId: "UNRELATED-Q2",
          createdAt: new Date().toISOString(),
          status: "pending",
          questions: [{ id: "q1", question: "无关问题 Q2", multiSelect: false, options: [{ label: "方案A" }] }],
        }),
        answerQuestion: async (_tid: string, p: unknown) => {
          answered.push(p);
          return { ok: true, threadId: "T-preview", toolCallId: "UNRELATED-Q2", answeredAt: new Date().toISOString(), status: "answered" as const };
        },
        resolve: (_tid: string, appId: string, p: unknown) => {
          resolved.push([appId, p]);
          return {};
        },
      },
      memory: store,
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    const orchestrator = new MorningBriefingOrchestrator(orchCtx as never, {
      runMorningEditor: async () => ({
        threadId: "ed-1",
        text: [
          "<<<MORNING_MARKDOWN>>>",
          `# 每日晨报 ${day}\n\n- 正常汇总。`,
          "<<<END_MORNING_MARKDOWN>>>",
          "<<<MORNING_COMPANION_JSON>>>",
          JSON.stringify({
            featuredDecisions: [
              {
                decisionId: "dec-preview-only-tid",
                category: "authorize_once",
                title: "允许生成 preview.png",
                summary: "仅有线程 ID 未带原审批 ID",
                options: [{ optionId: "yes", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
                locator: { projectName: "社交棋", threadId: "T-preview" },
              },
              {
                decisionId: "dec-dir-only-tid",
                category: "direction",
                title: "普通方向卡",
                summary: "仅有线程 ID 未带 toolCallId",
                options: [{ optionId: "a", label: "方案A", decisionText: "方案A", kind: "decide" }],
                locator: { projectName: "社交棋", threadId: "T-preview" },
              },
            ],
            highlights: [],
            missingSources: [],
            projectBriefCount: 0,
          }),
          "<<<END_MORNING_COMPANION_JSON>>>",
        ].join("\n"),
      }),
    });

    await orchestrator.orchestrate({ day });
    const savedComp = P.MorningCompanion.parse(JSON.parse(store.readOptional(morningCompanionRelPath(day))!));
    expect(savedComp.featuredDecisions[0]?.locator.approvalId).toBeUndefined();
    expect(savedComp.featuredDecisions[1]?.locator.toolCallId).toBeUndefined();

    const fakeMemoryCtx = { ...orchCtx, ledger, publishMemory: vi.fn() };
    const r1 = await handleMemoryModule(
      fakeMemoryCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-preview-only-tid", optionId: "yes", kind: "authorize_once", decision: "允许" }),
    );
    const r2 = await handleMemoryModule(
      fakeMemoryCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-dir-only-tid", optionId: "a", kind: "decide", decision: "方案A" }),
    );
    expect(r1.decisionReceipt?.threadDelivery?.skippedReason).toBe("not_waiting");
    expect(r2.decisionReceipt?.threadDelivery?.skippedReason).toBe("not_waiting");
    expect(resolved).toHaveLength(0);
    expect(answered).toHaveLength(0);

    // Also verify remote paginated transcript (`hasMoreBefore: true`) where old `sourceItemId` is scrolled out of tail window -> `not_waiting`!
    const remoteDelivery = await deliverDecisionToWaitingThread(
      {
        ...orchCtx,
        nodeConfigs: () => [{ nodeId: "rem-1", label: "Rem", baseUrl: "http://127.0.0.1:9", token: "t", isLocal: false }],
        nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "rem-1", online: true }] }),
      } as never,
      P.MorningDecideRequest.parse({
        source: "companion",
        decisionId: "dec-paginated",
        decision: "方案A",
        targetThreadId: "T-preview",
        targetItemId: "missing-scrolled-out-anchor",
      }),
      { decisionId: "dec-paginated", status: "decided", decisionText: "方案A", decidedAt: new Date().toISOString() },
    );
    expect(remoteDelivery.delivered).toBe(false);
    expect(answered).toHaveLength(0);
  });

  it("P1-06, P1-07, P1-08: never reuses custom Neon bot named '评审项目助手', keeps renamed remote assistant '晨间调查员' excluded from 14d activity, and scans docs/harness ahead of 18 wide root dirs", async () => {
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    // P1-06: Custom Neon bot named "评审项目助手" without marker
    const botDefaults = {
      maxNativeCompacts: 3,
      compactTriggerRatio: 0.75,
      postCompactRolloverRatio: 0.75,
      fallbackRolloverRatio: 0.75,
      allowedCommands: [] as string[],
      nativeCompactCount: 0,
      status: "idle" as const,
    };
    const customNeonNamedLikeAssistant = {
      ...botDefaults,
      botId: "custom-neon",
      name: "评审项目助手",
      mode: "persistent" as const,
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      projectId: "p-1",
      enabled: true,
      recipeFile: "/nonexistent/local-custom.md",
      recipeContent: "你是代码评审员，仅在收到 PR 时评审。",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    expect(isDedicatedProjectAssistantBot(customNeonNamedLikeAssistant)).toBe(false);

    // P1-07: Remote project bound to renamed dedicated assistant "晨间调查员" (remote unreadable recipeFile) with only scheduled/bot briefing runs
    const remoteProject: P.ProjectRecord = {
      projectId: "rem-proj-1",
      machineId: "mac-rem",
      name: "停滞远端项目",
      cwd: "/Users/user/workspace/stagnant-app",
      isSystem: false,
      archived: false,
      assistantBotId: "bot-rem-renamed",
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    };
    const remoteRenamedBot: P.BotRecord = {
      ...botDefaults,
      botId: "bot-rem-renamed",
      name: "晨间调查员",
      mode: "persistent",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      projectId: "rem-proj-1",
      enabled: true,
      recipeFile: "/Users/mac-only-unreadable/.syn-v2/bots/recipes/bot-rem-renamed.md",
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: new Date(nowMs - 3600_000).toISOString(),
    };
    const briefingOnlyThread: P.ThreadRecord = {
      threadId: "rem-t-brief",
      projectId: "rem-proj-1",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      title: "晨报取材",
      status: "idle",
      archived: false,
      queuedCount: 0,
      originKind: "bot",
      originId: "bot-rem-renamed",
      botId: "bot-rem-renamed",
      createdAt: new Date(nowMs - 7200_000).toISOString(),
      updatedAt: new Date(nowMs - 3600_000).toISOString(),
      lastActivityAt: new Date(nowMs - 3600_000).toISOString(),
    };
    const p107 = await selectActiveBusinessProjects(
      {
        nodeId: "mac-rem",
        machineLabel: "Mac",
        isLocal: false,
        projects: [remoteProject],
        threads: [briefingOnlyThread],
        bots: [remoteRenamedBot],
      },
      { nowMs, hasDirectUserTurn: () => false },
    );
    expect(p107.activeProjects).toHaveLength(0);
    expect(p107.excludedProjects[0]?.reason).toBe("inactive_over_14d");

    // P1-08: Remote project with `docs` + `src` + 18 wide sibling root dirs (`dir01`..`dir18`), only `docs/harness/plan.md` changed!
    const wideRootEntries = [
      ...Array.from({ length: 18 }, (_, i) => ({
        name: `dir${String(i + 1).padStart(2, "0")}`,
        relPath: `dir${String(i + 1).padStart(2, "0")}`,
        isDir: true,
      })),
      { name: "docs", relPath: "docs", isDir: true },
      { name: "src", relPath: "src", isDir: true },
    ];
    const wideRemoteProj: P.ProjectRecord = {
      projectId: "rem-wide",
      machineId: "mac-rem",
      name: "宽目录远端项目",
      cwd: "/Users/user/workspace/wide-app",
      isSystem: false,
      archived: false,
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    };
    const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), "p1-r2-fleet-"));
    onTestFinished(() => fs.rmSync(tmpLocal, { recursive: true, force: true }));

    const fleetRes = await ensureActiveProjectAssistants(
      {
        dir: tmpLocal,
        machine: { machineId: "wsl-local", displayName: "WSL" },
        db: { projects: () => [], threads: () => [] },
        bots: { list: () => [], create: vi.fn() },
        bus: { emit: () => {} } as never,
        nodeConfigs: () => [{ nodeId: "mac-rem", label: "Mac", baseUrl: "http://127.0.0.1:41999", token: "t", isLocal: false }],
        nodeStatus: async () => ({ localNodeId: "wsl-local", nodes: [{ nodeId: "mac-rem", label: "Mac", online: true }] }),
      },
      {
        nowMs,
        createRemoteClient: () => ({
          snapshot: async () => ({
            machine: { machineId: "mac-rem", displayName: "Mac", osKind: "mac", hostname: "mac" },
            projects: [wideRemoteProj],
            threads: [],
            bots: [],
          }),
          listBots: async () => [],
          createBot: async (b) => ({
            ...botDefaults,
            botId: "created-rem-bot",
            name: b.name,
            mode: b.mode,
            entryId: b.entryId,
            modelId: b.modelId,
            projectId: b.projectId,
            enabled: true,
            recipeFile: "/Users/mac/.syn-v2/bots/recipes/created.md",
            isProjectAssistant: true,
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
          }),
          getProjectGitStatus: async () => ({ files: [] }),
          listProjectFiles: async (_pid, dir = "") => {
            if (dir === "") return { entries: wideRootEntries };
            if (dir === "docs") return { entries: [{ name: "harness", relPath: "docs/harness", isDir: true }] };
            if (dir === "docs/harness") {
              return { entries: [{ name: "plan.md", relPath: "docs/harness/plan.md", isDir: false, mtimeMs: nowMs - 60_000 }] };
            }
            return { entries: [] };
          },
        }),
      },
    );
    expect(fleetRes.activeProjects.map((p) => p.project.projectId)).toEqual(["rem-wide"]);
    expect(fleetRes.activeProjects[0]?.recentFilePaths).toContain("docs/harness/plan.md");
  });

  it("P1-11, P1-12, P1-14, P1-15: handles 3-clause/unpunctuated/2-char partial replies & distinct parent sub-clauses, cross-doc revoke isolation, '执行'/'仅本次' reverse sync, and stale-date revoke & v3 subQuestion exemption", async () => {
    // 1) P1-11: All 3 tricky partial reply shapes preserve remaining clause
    const partialCases = [
      { raw: "内测启动顺序与代码推送时间", reply: "先内测推送另议", expectedRemain: "- 等他定：代码推送时间。" },
      { raw: "内测启动顺序、代码推送时间与预算上限", reply: "先内测，预算上限定为一万，推送另议", expectedRemain: "- 等他定：代码推送时间。" },
      { raw: "内测与推送", reply: "先内测", expectedRemain: "- 等他定：推送。" },
    ];
    for (const tc of partialCases) {
      const { kbDir, store, ledger } = makeTmpKb("p1-r2-p111-");
      fs.writeFileSync(path.join(kbDir, "总览.md"), `# 总览\n\n## 在跑\n### 社交棋\n- 等他定：${tc.raw}。\n\n## 结束\n`, "utf8");
      const id = hashContent(JSON.stringify(["社交棋", tc.raw]));
      new MorningService(store, ledger).decide(
        P.MorningDecideRequest.parse({ source: "overview_md", decisionId: id, projectName: "社交棋", decision: tc.reply }),
      );
      expect(store.readOptional("总览.md")).toContain(tc.expectedRemain);
    }

    // 2) NEW-P1-02: Same project ("社交棋"), different `overviewDecisionId` (`releaseA` vs `releaseB`), same `subQuestionClause: "发布时间"`
    const { root, kbDir, store, ledger } = makeTmpKb("p1-r2-all-");
    const d13 = "2026-12-13";
    const d14 = "2026-12-14";
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 项目B\n- 等他定：发布顺序。\n### 社交棋\n- 等他定：无。\n\n## 结束\n", "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-社交棋.md"), "# 项目卡-社交棋\n\n## 关键决定\n", "utf8");

    const comp13 = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: d13,
      finalizedAt: `${d13}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-rel-a",
          overviewDecisionId: "releaseA",
          subQuestionId: "releaseA-time",
          subQuestionClause: "发布时间",
          category: "direction",
          title: "视频A发布时间",
          summary: "视频A",
          options: [],
          locator: { projectName: "社交棋" },
        },
        {
          decisionId: "dec-video-art",
          subQuestionId: "sq-intro-cut",
          subQuestionClause: "开场动画成片",
          category: "accept_artifact",
          title: "开场动画成片 v1",
          summary: "v1",
          options: [],
          locator: { projectName: "视频工坊", artifactRelPath: "out/intro.mp4", artifactVersion: "v1" },
        },
        {
          decisionId: "dec-social-A",
          category: "direction",
          title: "发布顺序",
          summary: "社交棋发布顺序",
          options: [],
          locator: { projectName: "社交棋", projectCardPath: "项目卡-社交棋.md" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    const comp14 = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: d14,
      finalizedAt: `${d14}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-video-art",
          subQuestionId: "sq-intro-cut",
          subQuestionClause: "开场动画成片",
          category: "accept_artifact",
          title: "开场动画成片 v2",
          summary: "v2",
          options: [],
          locator: { projectName: "视频工坊", artifactRelPath: "out/intro.mp4", artifactVersion: "v2" },
        },
        {
          decisionId: "dec-exec-auth",
          category: "authorize_once",
          title: "执行按钮授权",
          summary: "按钮名为执行",
          options: [{ optionId: "1", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-exec", approvalId: "APP-EXEC" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${d13}.md`), "# 13\n\n- ok", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${d13}.companion.json`), JSON.stringify(comp13, null, 2), "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${d14}.md`), "# 14\n\n- ok", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${d14}.companion.json`), JSON.stringify(comp14, null, 2), "utf8");

    const svc = new MorningService(store, ledger);
    svc.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d13, decisionId: "dec-rel-a", decision: "明天发" }));

    const sets1 = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    const keptRelB = sanitizeAndBuildCompanion({
      rawCompanion: {
        featuredDecisions: [
          {
            decisionId: "dec-rel-b",
            overviewDecisionId: "releaseB",
            subQuestionId: "releaseB-time",
            subQuestionClause: "发布时间",
            category: "direction",
            title: "视频B发布时间",
            summary: "视频B",
            options: [],
            locator: { projectName: "社交棋" },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      },
      day: "2026-12-15",
      nowIso: "2026-12-15T08:00:00Z",
      missingSources: [],
      briefCount: 1,
      ...sets1,
    });
    expect(keptRelB.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-rel-b"]);

    // 3) P1-12: Cross-doc revoke — ProjectB writes "发布顺序" via Todo into 最近动态.md, 社交棋 writes "dec-social-A" into 项目卡-社交棋.md; revoking A MUST NOT delete B!
    const projBId = hashContent(JSON.stringify(["项目B", "发布顺序"]));
    svc.decide(P.MorningDecideRequest.parse({ source: "overview_md", decisionId: projBId, projectName: "项目B", decision: "优先 B" }));
    expect(store.readOptional("最近动态.md")).toContain("优先 B");

    svc.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d13, decisionId: "dec-social-A", decision: "优先 A" }));
    expect(store.readOptional("项目卡-社交棋.md")).toContain("[decisionId:dec-social-A]");

    svc.decide(P.MorningDecideRequest.parse({ source: "companion", reportDate: d13, decisionId: "dec-social-A", kind: "revoke", decision: "撤回 A" }));
    expect(store.readOptional("项目卡-社交棋.md")).not.toContain("优先 A");
    expect(store.readOptional("最近动态.md")).toContain("优先 B");

    // 4) P1-14: Original thread approves `allow_once` option named "执行" (and "仅本次") -> writes `authorized_once` receipt!
    const convCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ projectId: "p1", archived: false }) },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      deleting: new Set<string>(),
      engine: {
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "APP-EXEC",
            threadId: "t-exec",
            createdAt: new Date().toISOString(),
            title: "Exec",
            kind: "exec",
            rawInput: {},
            options: [{ optionId: "opt-run", name: "执行", kind: "allow_once" }],
          }),
        ],
        resolve: () => ({ threadId: "t-exec" }),
      },
      events: {
        emit: async (_topic: string, payload: unknown) => {
          await syncThreadBusEventToMorning(convCtx as never, "approval", payload);
        },
      },
    };
    // 旧预期：无人类桌面授权上下文也放行审批
    // 新预期：按 B-P0-3 拍板，审批接口必须携带人类桌面授权上下文（caller: "desktop" / x-syn-desktop-ui: 1）
    // 依据：Wave 1 B-P0-3
    await handleConversations(
      convCtx as never,
      {
        method: "POST",
        section: "threads",
        id: "t-exec",
        action: "approvals",
        sub: "APP-EXEC",
        rest: [],
        url: new URL("http://localhost/api/threads/t-exec/approvals/APP-EXEC"),
        data: { optionId: "opt-run" },
        headers: { "x-syn-desktop-ui": "1" },
        auth: { caller: "desktop" },
      } as never,
    );
    expect(readMorningDecisionReceipts(store)["dec-exec-auth"]?.status).toBe("authorized_once");

    // 5) P1-15: Accept v2 (`d14`), then stale window revokes via `reportDate: d13` (v1) WITHOUT `artifactVersion` in body -> 409!
    svc.decide(
      P.MorningDecideRequest.parse({
        source: "companion",
        reportDate: d14,
        decisionId: "dec-video-art",
        kind: "accept_artifact",
        decision: "v2 通过",
      }),
    );
    expect(() =>
      svc.decide(
        P.MorningDecideRequest.parse({
          source: "companion",
          reportDate: d13,
          decisionId: "dec-video-art",
          kind: "revoke",
          decision: "从旧日晨报撤回",
        }),
      ),
    ).toThrow(/更新版本/);
    expect(readMorningDecisionReceipts(store)["dec-video-art"]?.status).toBe("artifact_accepted");

    // And v3 with the SAME `subQuestionId` ("sq-intro-cut") and `subQuestionClause` ("开场动画成片") passes filter AND editor prompt exempts newer versions!
    const setsV2 = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    const promptText = buildMorningEditorPrompt({
      day: "2026-12-15",
      briefs: [],
      missingSources: [],
      roomsSummary: [],
      orphanThreads: [],
      radarSummary: "",
      clipsSummary: "",
      opsAnomalies: { renewalAlerts: [], activeAlerts: [], unresolvedNotifications: [] },
      answeredIds: setsV2.answeredIds,
      snoozedIds: setsV2.snoozedIds,
      answeredArtifactVersions: setsV2.answeredArtifactVersions,
      overviewPendingText: "",
    });
    expect(promptText).toContain("dec-video-art@v2");
    expect(promptText).toContain("更高版本成品");

    const keptV3 = sanitizeAndBuildCompanion({
      rawCompanion: {
        featuredDecisions: [
          {
            decisionId: "dec-video-art",
            subQuestionId: "sq-intro-cut",
            subQuestionClause: "开场动画成片",
            category: "accept_artifact",
            title: "开场动画成片 v3",
            summary: "v3",
            options: [],
            locator: { projectName: "视频工坊", artifactRelPath: "out/intro.mp4", artifactVersion: "v3" },
          },
        ],
        highlights: [],
        missingSources: [],
        projectBriefCount: 1,
      },
      day: "2026-12-15",
      nowIso: "2026-12-15T08:00:00Z",
      missingSources: [],
      briefCount: 1,
      ...setsV2,
    });
    expect(keptV3.featuredDecisions.map((d) => `${d.decisionId}@${d.locator.artifactVersion}`)).toEqual(["dec-video-art@v3"]);
  });
});
