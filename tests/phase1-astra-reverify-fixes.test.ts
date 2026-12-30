import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { isMorningOrchestratorOwner } from "../src/kernel/config";
import {
  readMorningDecisionReceipts,
  syncThreadBusEventToMorning,
} from "../src/kernel/memory/decisionCoordinator";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore, hashContent } from "../src/kernel/memory/markdownStore";
import {
  readAnsweredAndSnoozedSets,
  sanitizeAndBuildCompanion,
} from "../src/kernel/memory/morningOrchestratorHelpers";
import { ensureActiveProjectAssistants } from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleConversations } from "../src/kernel/modules/conversations";
import memoryModule, { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { getProjectGitStatus } from "../src/kernel/projectFileSearch";
import { submitInlineFileMutation } from "../src/renderer/widgets/fileDrawerOps";
import * as wb from "../src/renderer/store/workbenchStore";
import * as P from "../src/shared/protocol";
import { renderLaunchdPlist, renderSystemdUnit } from "../src/shared/serviceUnit";
import { fixture } from "./kernelFixture";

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

describe("Phase 1 · Astra Incremental Re-Verification Fixes (All 10 PARTIAL Findings)", () => {
  it("P0-01 & NEW-P0-01: enforces consistent authorize_once semantics across custom kind=decide, '不同意推送', '稍后再说', and high-risk '同意'", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-rv-p0-01-");
    const day = "2026-12-14";
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：代码推送授权。\n\n## 结束\n", "utf8");
    const highRiskCompanion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-hr-auth",
          category: "authorize_once",
          title: "代码推送授权",
          summary: "高风险推送授权",
          options: [
            {
              optionId: "opt-allow",
              label: "允许",
              decisionText: "仅允许本次推送",
              kind: "authorize_once",
              resolution: "confirmed",
              requiresHighRiskConfirm: true,
            },
          ],
          locator: { projectName: "社交棋", threadId: "t-auth", approvalId: "A-1" },
        },
        {
          decisionId: "dec-normal-auth",
          category: "authorize_once",
          title: "测试写入授权",
          summary: "普通单次写入",
          options: [
            {
              optionId: "opt-allow-n",
              label: "允许",
              decisionText: "允许本次写入",
              kind: "authorize_once",
              resolution: "confirmed",
            },
          ],
          locator: { projectName: "社交棋", threadId: "t-auth-n", approvalId: "A-2" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# 每日晨报 ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(highRiskCompanion, null, 2), "utf8");

    const resolvedCalls: Array<{ threadId: string; approvalId: string; answer: P.ResolveApprovalRequest }> = [];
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
            approvalId: tid === "t-auth-n" ? "A-2" : "A-1",
            threadId: tid ?? "t-auth",
            createdAt: new Date().toISOString(),
            title: "Push code",
            kind: "exec",
            rawInput: {},
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          }),
        ],
        resolve: (threadId: string, approvalId: string, answer: P.ResolveApprovalRequest) => {
          resolvedCalls.push({ threadId, approvalId, answer });
          return {};
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：高危选项 opt-allow 缺 highRiskConfirmed 时抛 409
    // 新预期：未携带服务端已验证落槌（consumedGavel）一律抛 428（含伪造 highRiskConfirmed:true），0 次审批调用且 0 次最近动态写入
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-hr-auth", optionId: "opt-allow", kind: "authorize_once", resolution: "confirmed", decision: "仅允许本次推送" }),
      ),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-hr-auth", optionId: "opt-allow", kind: "authorize_once", resolution: "confirmed", decision: "仅允许本次推送", highRiskConfirmed: true }),
      ),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });
    expect(resolvedCalls).toHaveLength(0);
    expect(store.readOptional("最近动态.md")).toBeNull();

    // [旧预期 → 新预期 → 依据：v0.3.25 P0-01 服务端真实 428 落槌票据门禁]
    // 旧预期：自由文本 "同意" 在高危授权卡上保守 deferred 并写最近动态
    // 新预期：高危授权卡上显式批准词 "同意" 未经服务端落槌（consumedGavel）即被 428 拦截，0 次审批调用且 0 次最近动态写入
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-hr-auth", kind: "decide", decision: "同意" }),
      ),
    ).rejects.toMatchObject({ status: 428, code: "HIGH_RISK_CONFIRM_REQUIRED" });
    expect(resolvedCalls).toHaveLength(0);
    expect(store.readOptional("最近动态.md")).toBeNull();

    // 2) Morning custom input (`kind: "decide"`) with "稍后再说" -> deferred progress, 0 approval calls, 最近动态 records progress (never "定了")
    const deferRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-hr-auth", kind: "decide", decision: "稍后再说" }),
    );
    expect(deferRes.decisionReceipt?.status).toBe("deferred");
    expect(deferRes.decisionReceipt?.userVerbatim).toBe("稍后再说");
    expect(resolvedCalls).toHaveLength(0);
    const recentAfterDefer = store.readOptional("最近动态.md") ?? "";
    expect(recentAfterDefer).toContain("稍后再说");
    expect(recentAfterDefer).not.toContain("定了");

    // [旧预期：自由文本 "不同意推送" 触发 reject_once 且 status="decided"、不写最近动态 → 新预期：非字面精确拒绝词保守 deferred 且 0 次调用；字面精确拒绝 "不同意" 才触发 reject_once ("deny") 且 status="decided" → 依据：波次 2 口径 3A 取消中文自由文本猜授权/验收正则，仅认显式按钮/结构化 resolution]
    const nonLiteralRejectRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-normal-auth", kind: "decide", decision: "不同意推送" }),
    );
    expect(nonLiteralRejectRes.decisionReceipt?.status).toBe("deferred");
    expect(resolvedCalls).toHaveLength(0);
    const recentAfterNonLiteralReject = store.readOptional("最近动态.md") ?? "";

    const rejectRes = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-normal-auth", kind: "decide", decision: "不同意" }),
    );
    expect(resolvedCalls).toEqual([{ threadId: "t-auth-n", approvalId: "A-2", answer: { optionId: "deny" } }]);
    expect(rejectRes.decisionReceipt?.status).toBe("decided");
    expect(store.readOptional("最近动态.md")).toBe(recentAfterNonLiteralReject);
  });

  it("P0-02: never approves a sole pending approval without approvalId and never cross-delivers an approval card to a pending question", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-rv-p0-02-");
    const day = "2026-12-14";
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-thread-only-auth",
          category: "authorize_once",
          title: "旧卡仅有线程ID无approvalId",
          summary: "旧卡",
          options: [{ optionId: "allow", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-only" },
        },
        {
          decisionId: "dec-approval-to-question",
          category: "authorize_once",
          title: "旧审批卡A但线程现正等待新问题B",
          summary: "跨类型",
          options: [{ optionId: "allow", label: "允许", decisionText: "允许", kind: "authorize_once", resolution: "confirmed" }],
          locator: { projectName: "社交棋", threadId: "t-cross", approvalId: "A-old" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# 每日晨报 ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const answerQuestion = vi.fn();
    const resolveApproval = vi.fn();
    const fakeCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: { thread: () => ({ archived: false }) },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: (tid: string): P.PendingQuestionCard | null =>
          tid === "t-cross"
            ? {
                toolCallId: "Q-B",
                createdAt: new Date().toISOString(),
                status: "pending",
                questions: [{ id: "q1", question: "问题 B", multiSelect: false, options: [{ label: "允许" }] }],
              }
            : null,
        answerQuestion,
        pending: (tid?: string) =>
          tid === "t-only"
            ? [
                P.PendingApproval.parse({
                  approvalId: "B-new",
                  threadId: "t-only",
                  createdAt: new Date().toISOString(),
                  title: "New approval B",
                  kind: "exec",
                  rawInput: {},
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                }),
              ]
            : [],
        resolve: resolveApproval,
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    const res1 = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-thread-only-auth", optionId: "allow", decision: "允许" }),
    );
    expect(resolveApproval).not.toHaveBeenCalled();
    expect(res1.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });

    const res2 = await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: day, decisionId: "dec-approval-to-question", optionId: "allow", decision: "允许" }),
    );
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(resolveApproval).not.toHaveBeenCalled();
    expect(res2.decisionReceipt?.threadDelivery).toMatchObject({ attempted: false, delivered: false, skippedReason: "not_waiting" });
  });

  it("P1-01: submitInlineFileMutation preserves intentional leading/trailing spaces in created and renamed filenames", async () => {
    const spy = vi.spyOn(wb, "mutateProjectFile").mockImplementation(async (_nid, _pid, req) => ({
      ok: true,
      op: req.op,
      relPath:
        req.op === "rename"
          ? req.newName
          : req.op === "create_file" || req.op === "create_dir"
            ? req.name
            : "",
    }));
    onTestFinished(() => spy.mockRestore());

    const env = {
      node: { status: "online" } as never,
      nodeId: "n1",
      projectId: "p1",
      isLocalDesktop: true,
      nodeLabel: "本机",
    };

    const createRes = await submitInlineFileMutation(
      { kind: "create_file", dirRelPath: "" },
      " report.md",
      env,
    );
    expect(createRes).toEqual({ ok: true, relPath: " report.md" });
    expect(spy).toHaveBeenCalledWith("n1", "p1", expect.objectContaining({ op: "create_file", name: " report.md" }));

    const renameRes = await submitInlineFileMutation(
      { kind: "rename", relPath: "old.md", name: "old.md", isDir: false, source: "tree" },
      " report-v2.md ",
      env,
    );
    expect(renameRes).toEqual({ ok: true, relPath: " report-v2.md " });
    expect(spy).toHaveBeenCalledWith("n1", "p1", expect.objectContaining({ op: "rename", newName: " report-v2.md " }));
  });

  it("P1-04: production launchd service env (SYN_V2_DISABLE_AUTO_MAGPIE=1) runs morning cron ONLY on Mac owner and skips Linux secondary", async () => {
    const launchdPlist = renderLaunchdPlist({
      name: "kernel",
      home: "/Users/test",
      dataDir: "/Users/test/.syn-v2",
      logsDir: "/Users/test/.syn-v2/logs",
      args: ["/usr/local/bin/node", "kernel.cjs"],
      servicePath: "/usr/local/bin:/usr/bin",
    });
    const systemdUnit = renderSystemdUnit({
      name: "kernel",
      home: "/home/test",
      dataDir: "/home/test/.syn-v2",
      logsDir: "/home/test/.syn-v2/logs",
      args: ["/usr/bin/node", "kernel.cjs"],
      servicePath: "/usr/bin",
    });
    expect(launchdPlist).toContain("SYN_V2_DISABLE_AUTO_MAGPIE");
    expect(systemdUnit).toContain("SYN_V2_DISABLE_AUTO_MAGPIE=1");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-rv-cron-"));
    onTestFinished(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    expect(isMorningOrchestratorOwner(tmpDir, { machineId: "mac-1", osKind: "mac" })).toBe(true);
    expect(isMorningOrchestratorOwner(tmpDir, { machineId: "wsl-1", osKind: "wsl" })).toBe(false);
    expect(isMorningOrchestratorOwner(tmpDir, { machineId: "linux-1", osKind: "linux" })).toBe(false);

    // Simulate non-test production service env with SYN_V2_DISABLE_AUTO_MAGPIE=1
    const origVitest = process.env.VITEST;
    const origNodeEnv = process.env.NODE_ENV;
    const origMagpie = process.env.SYN_V2_DISABLE_AUTO_MAGPIE;
    onTestFinished(() => {
      process.env.VITEST = origVitest;
      process.env.NODE_ENV = origNodeEnv;
      if (origMagpie === undefined) delete process.env.SYN_V2_DISABLE_AUTO_MAGPIE;
      else process.env.SYN_V2_DISABLE_AUTO_MAGPIE = origMagpie;
    });

    const { kbDir, store } = makeTmpKb("p1-rv-cron-kb-");
    // Pre-write finalized report so tickAutoSchedule enters and returns `already_finalized` deterministically
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
    fs.writeFileSync(path.join(kbDir, `晨报/${today}.md`), "# 已定稿\n\n- ok", "utf8");
    fs.writeFileSync(
      path.join(kbDir, `晨报/${today}.companion.json`),
      JSON.stringify({
        schemaVersion: 1,
        date: today,
        finalizedAt: `${today}T08:00:00+08:00`,
        editorModel: "gpt-6.3-astra[high]",
        featuredDecisions: [],
        highlights: [],
        missingSources: [],
        projectBriefCount: 0,
      }),
      "utf8",
    );

    let macEnsureFreshCalls = 0;
    let linuxEnsureFreshCalls = 0;
    const macJobs: Array<{ id: string; run: () => Promise<void> }> = [];
    const linuxJobs: Array<{ id: string; run: () => Promise<void> }> = [];

    memoryModule.init?.({
      dir: tmpDir,
      machine: { machineId: "mac-1", displayName: "Mac", osKind: "mac" },
      memory: store,
      initializeMemory: () => {},
      ensureKbMirrorFresh: async () => { macEnsureFreshCalls++; },
      healthy: () => true,
      events: { on: () => {} },
      jobs: { registerHandler: () => {}, registerPeriodic: (j: never) => macJobs.push(j) },
    } as never);

    memoryModule.init?.({
      dir: tmpDir,
      machine: { machineId: "wsl-1", displayName: "WSL", osKind: "wsl" },
      memory: store,
      initializeMemory: () => {},
      ensureKbMirrorFresh: async () => { linuxEnsureFreshCalls++; },
      healthy: () => true,
      events: { on: () => {} },
      jobs: { registerHandler: () => {}, registerPeriodic: (j: never) => linuxJobs.push(j) },
    } as never);

    delete process.env.VITEST;
    process.env.NODE_ENV = "production";
    process.env.SYN_V2_DISABLE_AUTO_MAGPIE = "1";

    await macJobs.find((j) => j.id === "morning.briefing.cron")!.run();
    await linuxJobs.find((j) => j.id === "morning.briefing.cron")!.run();

    // Linux secondary skipped completely; Mac entered tickAutoSchedule (without being blocked by SYN_V2_DISABLE_AUTO_MAGPIE=1)
    expect(linuxEnsureFreshCalls).toBe(0);
    const hzHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "2-digit", hour12: false }).format(new Date()));
    const hzMin = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", minute: "2-digit" }).format(new Date()));
    if (hzHour >= 8) {
      expect(macEnsureFreshCalls).toBe(1);
    }
  });

  it("P1-06 & P1-08: does not hijack custom AGY persistent bots via projectWithAssistantBot, and exposes headCommittedAt + deep nested remote file activity", async () => {
    const f = await fixture();
    const bizDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-rv-git-"));
    onTestFinished(() => fs.rmSync(bizDir, { recursive: true, force: true }));

    // Initialize a real git repo with ONLY a committed deep file `src/kernel/foo.ts` (clean status, 0 dirty files)
    execFileSync("git", ["init"], { cwd: bizDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: bizDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: bizDir });
    fs.mkdirSync(path.join(bizDir, "src", "kernel"), { recursive: true });
    fs.writeFileSync(path.join(bizDir, "src", "kernel", "foo.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: bizDir });
    execFileSync("git", ["commit", "-m", "deep commit"], { cwd: bizDir });

    const gitStatus = await getProjectGitStatus(bizDir);
    expect(gitStatus.isGitRepo).toBe(true);
    expect(gitStatus.files).toHaveLength(0);
    expect(gitStatus.headCommittedAt).toBeTruthy();
    expect(Number.isFinite(Date.parse(gitStatus.headCommittedAt!))).toBe(true);

    // Create project WITHOUT auto-creating assistant bot, then create a custom persistent AGY review bot
    const proj = await f.client.createProject({ name: "核心引擎", cwd: bizDir, enableProjectAssistant: false });
    // Re-enable assistant eligibility via PATCH? Wait: test a project created without assistant bot (or manually created in db)
    const ctx = (f.kernel.moduleHost as unknown as { lastCtx: Parameters<typeof handleConversations>[0] }).lastCtx;
    const rawProj = ctx.db.createProject(ctx.machine.machineId, "深层仓库项目", bizDir, false);
    const customAgyBot = ctx.bots.create({
      name: "自定义代码评审官",
      projectId: rawProj.projectId,
      entryId: "agy",
      modelId: "gemini-4-carbon-high",
      mode: "persistent",
      enabled: true,
      recipeContent: "只做代码评审，不是项目晨报助手。",
    });
    ctx.bots.saveRecipe(customAgyBot.botId, "只做代码评审，不是项目晨报助手。");

    // `ctx.engine.meta.project` (wrapped by `conversations.ts`) MUST NOT bind `customAgyBot` as `assistantBotId`!
    const snap = await f.client.snapshot();
    const hydratedProj = snap.projects.find((p: P.ProjectRecord) => p.projectId === rawProj.projectId)!;
    expect(hydratedProj.assistantBotId).toBeNull();
    expect(proj.assistantDisabled).toBe(true);

    // Fleet provisioning MUST create a dedicated Neon project assistant rather than reusing `customAgyBot`
    const fleet = await ensureActiveProjectAssistants(
      {
        dir: ctx.dir,
        machine: ctx.machine,
        db: ctx.db,
        bots: ctx.bots,
        bus: ctx.bus,
        store: ctx.store,
        engine: ctx.engine,
        nodeConfigs: () => [],
        nodeStatus: async () => ({ localNodeId: ctx.machine.machineId, nodes: [] }),
      },
      { allowedBusinessRoots: [bizDir] },
    );

    const provisioned = fleet.assistants.find((a) => a.project.projectId === rawProj.projectId);
    expect(provisioned).toBeDefined();
    expect(provisioned!.reused).toBe(false);
    expect(provisioned!.bot.botId).not.toBe(customAgyBot.botId);
    expect(provisioned!.bot.modelId).toBe("gemini-4-neon-high");
  });

  it("P1-11, P1-12, P1-14, P1-15: preserves sibling clause on plain '先内测' + next-day dedupe, deletes exact same-title decisionId on revoke, records optionKind=reject_once as rejected, and protects v2/v3 artifacts", async () => {
    const { root, kbDir, store, ledger } = makeTmpKb("p1-rv-decisions-");
    const day = "2026-12-14";
    fs.writeFileSync(
      path.join(kbDir, "总览.md"),
      "# 总览\n\n## 在跑\n### 社交棋\n- 等他定：内测启动顺序与代码推送时间。\n\n## 结束\n",
      "utf8",
    );
    const parentOverviewId = hashContent(JSON.stringify(["社交棋", "内测启动顺序与代码推送时间"]));

    const dayPrev = "2026-12-13";
    const companionDayPrev = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: dayPrev,
      finalizedAt: `${dayPrev}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-only-beta",
          overviewDecisionId: parentOverviewId,
          subQuestionId: "sq-beta",
          subQuestionClause: "内测启动顺序",
          category: "direction",
          title: "内测启动顺序",
          summary: "仅精选内测子问",
          options: [],
          locator: { projectName: "社交棋" },
        },
        {
          decisionId: "dec-social-A",
          category: "direction",
          title: "发布顺序",
          summary: "同标题 A",
          options: [],
          locator: { projectName: "社交棋" },
        },
        {
          decisionId: "dec-social-B",
          category: "direction",
          title: "发布顺序",
          summary: "同标题 B",
          options: [],
          locator: { projectName: "社交棋" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    // [旧预期：未落盘成品文件直接通过 accept_artifact → 新预期：W1-D 成品核验 unknown 硬门要求工作区存在真实匹配成品文件 → 依据：W1-D 成品核验硬门禁]
    const videoWsDir = path.join(root, "ws-video-workshop");
    fs.mkdirSync(path.join(videoWsDir, "out"), { recursive: true });
    fs.writeFileSync(path.join(videoWsDir, "out/intro.mp4"), "intro-v2-bytes", "utf8");
    const introV2Sha = hashContent("intro-v2-bytes");
    const companion = P.MorningCompanion.parse({
      schemaVersion: 1,
      date: day,
      finalizedAt: `${day}T08:00:00+08:00`,
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-video-artifact",
          category: "accept_artifact",
          title: "开场动画成片",
          summary: "v2 成片",
          options: [],
          locator: { projectName: "视频工坊", artifactRelPath: "out/intro.mp4", artifactVersion: "v2", artifactSha256: introV2Sha },
        },
        {
          decisionId: "dec-origin-approval",
          category: "authorize_once",
          title: "原对话审批反向同步",
          summary: "绑定 approvalId=APP-1",
          options: [{ optionId: "1", label: "允许", decisionText: "允许", kind: "authorize_once" }],
          locator: { projectName: "社交棋", threadId: "t-rev", approvalId: "APP-1" },
        },
        {
          decisionId: "dec-thread-only-dir",
          category: "direction",
          title: "无 toolCallId 的方向卡",
          summary: "仅关联线程 t-rev",
          options: [],
          locator: { projectName: "社交棋", threadId: "t-rev" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${dayPrev}.md`), `# 每日晨报 ${dayPrev}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${dayPrev}.companion.json`), JSON.stringify(companionDayPrev, null, 2), "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.md`), `# 每日晨报 ${day}\n\n- ok`, "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${day}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const fakeCtx = {
      dir: root,
      machine: { machineId: "local" },
      db: {
        thread: () => ({ archived: false }),
        projects: () => [{ projectId: "p-video", name: "视频工坊", cwd: videoWsDir, machineId: "local", isSystem: false }],
      },
      store: { read: () => [] },
      memory: store,
      ledger,
      publishMemory: vi.fn(),
      engine: {
        pendingQuestion: () => null,
        answerQuestion: vi.fn(),
        pending: () => [
          P.PendingApproval.parse({
            approvalId: "APP-1",
            threadId: "t-rev",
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
        resolve: vi.fn(() => ({ threadId: "t-rev" })),
      },
      deleting: new Set<string>(),
      events: {
        emit: async (topic: string, payload: unknown) => {
          if (topic === "thread.approval_resolved") {
            await syncThreadBusEventToMorning(fakeCtx as never, "approval", payload);
          } else if (topic === "thread.question_answered") {
            await syncThreadBusEventToMorning(fakeCtx as never, "question", payload);
          }
        },
      },
      nodeConfigs: () => [],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };

    // 1) P1-11: Todo submits plain "先内测" (without "另议") against parentOverviewId -> keeps "代码推送时间。" in 总览.md!
    await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "overview_md", decisionId: parentOverviewId, projectName: "社交棋", decision: "先内测" }),
    );
    expect(store.readOptional("总览.md")).toContain("- 等他定：代码推送时间。");

    // Next-day dedupe MUST keep unanswered "代码推送时间" card even though it shares `overviewDecisionId: parentOverviewId`!
    const setsAfterPartial = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    const nextDayPartialCheck = sanitizeAndBuildCompanion({
      rawCompanion: {
        featuredDecisions: [
          {
            decisionId: "dec-next-beta",
            overviewDecisionId: parentOverviewId,
            subQuestionId: "sq-beta",
            subQuestionClause: "内测启动顺序",
            category: "direction",
            title: "内测启动顺序",
            summary: "已答子问应过滤",
            options: [],
            locator: { projectName: "社交棋" },
          },
          {
            decisionId: "dec-next-push",
            overviewDecisionId: parentOverviewId,
            subQuestionId: "sq-push",
            subQuestionClause: "代码推送时间",
            category: "direction",
            title: "代码推送时间",
            summary: "未答子问应保留",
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
      ...setsAfterPartial,
    });
    expect(nextDayPartialCheck.featuredDecisions.map((d) => d.decisionId)).toEqual(["dec-next-push"]);

    // 2) P1-12: Write dec-social-A then dec-social-B (both titled "发布顺序" into 最近动态.md), then revoke dec-social-A -> ONLY A removed, B preserved!
    await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: dayPrev, decisionId: "dec-social-A", decision: "定了 A" }),
    );
    await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: dayPrev, decisionId: "dec-social-B", decision: "定了 B" }),
    );
    await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({ source: "companion", reportDate: dayPrev, decisionId: "dec-social-A", kind: "revoke", decision: "撤回 A" }),
    );
    const recentAfterRevoke = store.readOptional("最近动态.md") ?? "";
    expect(recentAfterRevoke).toContain("[decisionId:dec-social-B]");
    expect(recentAfterRevoke).not.toContain("[decisionId:dec-social-A]");

    // 3) P1-14: Original thread resolves approval APP-1 with optionId="2" (`kind: "reject_once"`) -> receipt MUST be rejected (`decided`), NEVER `authorized_once`!
    // 旧预期：无人类桌面授权上下文也放行审批
    // 新预期：按 B-P0-3 拍板，审批接口必须携带人类桌面授权上下文（caller: "desktop" / x-syn-desktop-ui: 1）
    // 依据：Wave 1 B-P0-3
    await handleConversations(
      fakeCtx as never,
      {
        method: "POST",
        section: "threads",
        id: "t-rev",
        action: "approvals",
        sub: "APP-1",
        rest: [],
        url: new URL("http://localhost/api/threads/t-rev/approvals/APP-1"),
        data: { optionId: "2" },
        headers: { "x-syn-desktop-ui": "1" },
        auth: { caller: "desktop" },
      } as never,
    );
    const receiptsAfterRevSync = readMorningDecisionReceipts(store);
    expect(receiptsAfterRevSync["dec-origin-approval"]?.status).toBe("decided");
    expect(receiptsAfterRevSync["dec-origin-approval"]?.status).not.toBe("authorized_once");

    // Unrelated question answered on `t-rev` with `toolCallId: "UNRELATED-Q"` MUST NOT close `dec-thread-only-dir`!
    await fakeCtx.events.emit("thread.question_answered", {
      threadId: "t-rev",
      toolCallId: "UNRELATED-Q",
      answers: [{ questionId: "q99", selectedOptions: ["随便"] }],
    });
    expect(readMorningDecisionReceipts(store)["dec-thread-only-dir"]).toBeUndefined();

    // 4) P1-15: Accept v2 of `dec-video-artifact`, then attempt revoke from stale v1 card -> blocked with 409, v2 stays `artifact_accepted`!
    await handleMemoryModule(
      fakeCtx as never,
      makeMemoryReq({
        source: "companion",
        reportDate: day,
        decisionId: "dec-video-artifact",
        kind: "accept_artifact",
        decision: "v2 验收通过",
        artifactVersion: "v2",
      }),
    );
    await expect(
      handleMemoryModule(
        fakeCtx as never,
        makeMemoryReq({
          source: "companion",
          reportDate: day,
          decisionId: "dec-video-artifact",
          kind: "revoke",
          decision: "旧窗口撤回",
          artifactVersion: "v1",
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(readMorningDecisionReceipts(store)["dec-video-artifact"]?.status).toBe("artifact_accepted");

    // And next-day Morning Briefing with same stable `decisionId: "dec-video-artifact"` at `artifactVersion: "v3"` MUST NOT be filtered out!
    const setsAfterV2 = readAnsweredAndSnoozedSets({ dir: root, memory: store }, Date.now());
    const nextDayV3 = sanitizeAndBuildCompanion({
      rawCompanion: {
        featuredDecisions: [
          {
            decisionId: "dec-video-artifact",
            category: "accept_artifact",
            title: "开场动画成片 v3",
            summary: "新版成片",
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
      ...setsAfterV2,
    });
    expect(nextDayV3.featuredDecisions.map((d) => `${d.decisionId}@${d.locator.artifactVersion}`)).toEqual([
      "dec-video-artifact@v3",
    ]);
  });
});
