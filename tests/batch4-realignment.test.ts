// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commitUnifiedConfig, mirrorCommittedRevisionFromPrimary, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { quotaSources } from "../src/infra/gateway/quotas";
import { computeSsotProjection } from "../src/infra/gateway/ssot";
import { BotManager } from "../src/kernel/botManager";
import { BotBindings } from "../src/kernel/bots/bindings";
import { runOfflineMaintenanceRecover } from "../src/kernel/bots/maintenanceRecover";
import { acquireLock } from "../src/kernel/config";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { inspectEntryModelEnablement } from "../src/kernel/gateway/modelEnablementGuard";
import { auditSharedFactSyncForProjects, syncSharedFactsToProjects } from "../src/kernel/harness/sharedFactSync";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { morningActivityWindow } from "../src/kernel/memory/morningActivity";
import type { MorningOrchestratorContext } from "../src/kernel/memory/morningOrchestrator";
import { runMorningRehearsal } from "../src/kernel/memory/morningRehearsal";
import { ModuleRegistry } from "../src/kernel/moduleRegistry";
import { filterActiveRoomMembers } from "../src/kernel/rooms/roomArchiveGuard";
import { ToolboxManager } from "../src/kernel/toolbox";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import type { MorningStageEntry } from "../src/renderer/features/memory/morning/morningAdapter";
import * as wb from "../src/renderer/store/workbenchStore";
import { evaluateCandidateBillingPolicy } from "../src/shared/contracts/paidBillingPolicy";
import type { DiscussionRoom, RoomMember } from "../src/shared/contracts/rooms";
import { authorizeToolCall, type PermissionGroupRule } from "../src/shared/contracts/synHubAuthz";
import { createDefaultUnifiedConfigDomains } from "../src/shared/contracts/unifiedConfig";
import { LEGACY_PLUGIN_SOURCES } from "../src/shared/gatewayVaultProtocol";
import type * as P from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const NOW_ISO = "2026-12-27T04:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const baseBotInput = (recipesDir: string, name: string, entryId: string, modelId: string | null) => ({
  name, mode: "persistent" as const, recipeFile: path.join(recipesDir, `${name}-${randomUUID().slice(0, 6)}.md`),
  entryId, modelId, allowedCommands: [] as string[], maxNativeCompacts: 2, compactTriggerRatio: 0.8,
  postCompactRolloverRatio: 0.9, fallbackRolloverRatio: 0.9, nativeCompactCount: 0, status: "idle" as const,
});

function makeMockBotDeps() {
  return {
    machineId: "m-iso",
    getEntry: (id: string) => ({ id, label: id, command: "mock", args: [], installed: true, models: [{ modelId: "m1", name: "m1" }], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } }),
    pickDefaultEntry: () => ({ entryId: "agy", modelId: "gemini-4-neon-high" }),
    isThreadBusy: () => false,
    startThreadTurn: async () => ({ runId: `run-${randomUUID().slice(0, 8)}` }),
    enqueueThreadTurn: async () => ({ runId: `run-${randomUUID().slice(0, 8)}` }),
    archiveThread: async () => {},
    runNativeCompact: async () => ({ ok: false }),
  } as never;
}

function makeEditorOutput(day: string, summaryLine: string): string {
  const md = `# 每日晨报 · ${day}\n\n## 今日真需出面\n- ${summaryLine}\n\n## 昨日实质推进\n- 已完成隔离演练\n\n## 关注与背景\n- 无\n`;
  const comp = { schemaVersion: 1, date: day, finalizedAt: NOW_ISO, editorModel: "gemini-4-neon-low", featuredDecisions: [], highlights: [], missingSources: [], projectBriefCount: 1 };
  return `<<<MORNING_MARKDOWN>>>\n${md}\n<<<END_MORNING_MARKDOWN>>>\n<<<MORNING_COMPANION_JSON>>>\n${JSON.stringify(comp)}\n<<<END_MORNING_COMPANION_JSON>>>`;
}

describe("Batch 4 Closeout & Cross-Batch Acceptance Regressions", () => {
  it("1. Offline maintenance recover: dry-run zero-write, read-only & lock guards, subthread-only lenny, safe empty bot policy & idempotency", () => {
    const dataDir = makeTempDir("syn-b4-maint-");
    const db = new IndexDb(dataDir);
    const meta = new ConversationMeta(dataDir);
    const bindings = new BotBindings(path.join(dataDir, "bots"));
    const recipesDir = path.join(dataDir, "bots", "recipes");
    fs.mkdirSync(recipesDir, { recursive: true });

    const sysProj = db.createProject("m1", "Syn 机器人内部会话", path.join(dataDir, "bots"), true);
    const archivedProj = db.createProject("m1", "legacy-archived", makeTempDir("syn-b4-arch-"));
    const orphanProj = db.createProject("m1", "orphan-shop", makeTempDir("syn-b4-orphan-"));
    const disabledProj = db.createProject("m1", "disabled-asst", makeTempDir("syn-b4-dis-"));
    const activeProj = db.createProject("m1", "active-app", makeTempDir("syn-b4-active-"));

    meta.setProject(archivedProj.projectId, undefined, true);
    meta.setProjectAssistantDisabled(disabledProj.projectId, true);
    const archBot = db.createBot(baseBotInput(recipesDir, "legacy-archived · 项目助手", "agy", "gemini-4-neon-high"));
    const archThread = db.createThread(archivedProj.projectId, "agy", "legacy-archived · 项目助手", "gemini-4-neon-high", { originKind: "bot", originId: archBot.botId, botId: archBot.botId });
    db.updateBot(archBot.botId, { activeThreadId: archThread.threadId });

    const oldOriginId = "origin-chain-keep-1";
    const tOld1 = db.createThread(orphanProj.projectId, "agy", "orphan-shop · 项目助手", "gemini-4-neon-high", { originKind: "bot", originId: oldOriginId });
    const tCur = db.createThread(orphanProj.projectId, "agy", "orphan-shop · 项目助手", "gemini-4-neon-high", { originKind: "bot", originId: oldOriginId, previousThreadId: tOld1.threadId });
    db.update(tOld1.threadId, { archived: true });
    // Assistant-disabled project orphan MUST be skipped
    db.createThread(disabledProj.projectId, "agy", "disabled-asst · 项目助手", "gemini-4-neon-high", { originKind: "bot", originId: "dis-origin" });

    const master = db.createBot(baseBotInput(recipesDir, "总控助理", "agy", "gemini-4-neon-high"));
    const mDupOld = db.createThread(sysProj.projectId, "agy", "总控助理", "gemini-4-neon-high", { originKind: "bot", originId: master.botId, botId: master.botId });
    const mActive = db.createThread(sysProj.projectId, "agy", "总控助理", "gemini-4-neon-high", { originKind: "bot", originId: master.botId, botId: master.botId });
    const mHist = db.createThread(sysProj.projectId, "agy", "总控助理", "gemini-4-neon-high", { originKind: "bot", originId: master.botId, botId: master.botId });
    db.update(mHist.threadId, { archived: true });
    db.updateBot(master.botId, { activeThreadId: mActive.threadId, lastUsed: 120 });

    // Stale dead lenny SUBTHREAD (has parentThreadId -> archived) vs same-age TOP-LEVEL lenny error thread (preserved!)
    const parentThread = db.createThread(activeProj.projectId, "agy", "主对话");
    const staleLennySub = db.createThread(activeProj.projectId, "lenny", "[苦力] 过期死单", "lenny/apikey/pure-labor/auto");
    const staleLennyTop = db.createThread(activeProj.projectId, "lenny", "顶层报错对话", "lenny/apikey/pure-labor/auto");
    meta.setParentThreadId(staleLennySub.threadId, parentThread.threadId);
    for (const tid of [staleLennySub.threadId, staleLennyTop.threadId]) {
      db.sql.prepare("UPDATE threads SET status='error', last_activity_at=?, updated_at=? WHERE thread_id=?").run("2026-12-20T10:00:00.000Z", "2026-12-20T10:00:00.000Z", tid);
    }

    // Never-run active lenny pure-labor bot MUST NOT be auto-pruned; targeted pruneBotIds removes exact shell bot only
    const activeLennyBot = db.createBot(baseBotInput(recipesDir, "pure-labor-bot", "lenny", "lenny/apikey/pure-labor/auto"));
    const targetedShell = db.createBot(baseBotInput(recipesDir, "syn2", "lenny", "lenny/claude-opus-5-5"));
    bindings.write({ [archBot.botId]: { enabled: true, projectId: archivedProj.projectId }, [activeLennyBot.botId]: { projectId: null }, [targetedShell.botId]: { projectId: null } });
    db.sql.close();

    // Dry-run is strictly zero-write
    const sqlitePath = path.join(dataDir, "kernel.sqlite");
    const beforeStat = fs.statSync(sqlitePath);
    const dry = runOfflineMaintenanceRecover({ dataDir, apply: false, nowMs: NOW_MS, pruneEmptyBots: "obsolete", pruneBotIds: [targetedShell.botId] });
    expect(fs.statSync(sqlitePath).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(dry.orphanedProjectAssistants.map((x) => x.projectId)).toEqual([orphanProj.projectId]);
    expect(dry.skippedOrphanProjects).toContainEqual(expect.objectContaining({ projectId: disabledProj.projectId, reason: "assistant_disabled" }));
    expect(dry.staleErrorLennyThreads.map((t) => t.threadId)).toEqual([staleLennySub.threadId]);
    expect(dry.emptyShellBots.find((b) => b.botId === activeLennyBot.botId)?.action).toBe("suggested");
    expect(dry.emptyShellBots.find((b) => b.botId === targetedShell.botId)?.action).toBe("would_prune");

    // Read-only machine guard & lock guard block --apply
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ readOnlyMode: true }));
    expect(() => runOfflineMaintenanceRecover({ dataDir, apply: true, nowMs: NOW_MS })).toThrow(/只读/);
    fs.rmSync(path.join(dataDir, "settings.json"));
    const unlock = acquireLock(dataDir);
    try { expect(() => runOfflineMaintenanceRecover({ dataDir, apply: true, nowMs: NOW_MS })).toThrow(); } finally { unlock(); }

    const applied = runOfflineMaintenanceRecover({ dataDir, apply: true, nowMs: NOW_MS, pruneEmptyBots: "obsolete", pruneBotIds: [targetedShell.botId] });
    expect(applied.backupDir && fs.existsSync(path.join(applied.backupDir, "kernel.sqlite"))).toBe(true);
    expect(runOfflineMaintenanceRecover({ dataDir, apply: true, nowMs: NOW_MS, pruneEmptyBots: "obsolete", pruneBotIds: [targetedShell.botId] }).totalMutations).toBe(0);

    const vdb = new IndexDb(dataDir);
    onTestFinished(() => vdb.sql.close());
    expect(vdb.project(archivedProj.projectId).archiveState).toBe("archived");
    expect(vdb.thread(mDupOld.threadId)).toMatchObject({ archived: true, rolloverRetired: true });
    expect(vdb.thread(tCur.threadId)).toMatchObject({ archived: false, rolloverRetired: false, originId: oldOriginId });
    expect(vdb.thread(staleLennySub.threadId).archived).toBe(true);
    expect(vdb.thread(staleLennyTop.threadId).archived).toBe(false);
    expect(vdb.bots().some((b) => b.botId === activeLennyBot.botId)).toBe(true);
    expect(vdb.bots().some((b) => b.botId === targetedShell.botId)).toBe(false);
  });

  it("2. morningRehearsal P0-5: requires real executionReceipt on BOTH stages & preserves actual modelId; MorningDecisionCard '仅记档' sends intent=record", async () => {
    const day = "2026-12-27";
    const root = makeTempDir("syn-b4-rehearsal-");
    const kbDir = path.join(root, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const store = new MarkdownStore(root, kbDir);
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());

    const projDir = path.join(root, "proj-a");
    fs.mkdirSync(projDir, { recursive: true });
    db.createProject("m-iso", "ProjA", projDir);
    const f = path.join(projDir, "work.md");
    fs.writeFileSync(f, "# updated\n", "utf8");
    const yest = new Date(morningActivityWindow(day).startMs + 3_600_000);
    fs.utimesSync(f, yest, yest);

    const bus = new EventBus(() => {});
    const tStore = new TranscriptStore(root);
    const bots = new BotManager(db, bus, tStore, root, makeMockBotDeps());
    const ctx: MorningOrchestratorContext = {
      dir: root, machine: { machineId: "m-iso", displayName: "IsoNode", osKind: "linux" },
      db, store: tStore, bus, bots, memory: store,
      engine: { busy: () => false, meta: { read: () => ({ threads: {}, projects: {} }), project: (p: P.ProjectRecord) => p, thread: (t: P.ThreadRecord) => t }, onTurnSettled: () => () => {}, pendingQuestion: () => null } as never,
      nodeConfigs: () => [{ nodeId: "local", label: "IsoNode", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "local", label: "IsoNode", isLocal: true, online: true, machineId: "m-iso" }] }),
    };

    // Stub callbacks WITHOUT executionReceipt MUST NOT be promoted to isolated_model
    const noReceipt = await runMorningRehearsal(ctx, { day, nowMs: NOW_MS, rehearsalDir: makeTempDir("syn-b4-rh-no-") }, {
      allowedBusinessRoots: [root],
      runProjectAssistantBrief: async () => ({ threadId: "stub-1", text: "stub" }),
      runMorningEditor: async () => ({ threadId: "stub-2", text: makeEditorOutput(day, "stub") }),
    });
    expect(noReceipt.rehearsalMode).toBe("synthetic_fallback");
    expect(noReceipt.stageEvidence.bothStagesRealModel).toBe(false);

    // Single stage with real receipt -> partial_model
    const singleReal = await runMorningRehearsal(ctx, { day, nowMs: NOW_MS, rehearsalDir: makeTempDir("syn-b4-rh-one-") }, {
      allowedBusinessRoots: [root],
      runMorningEditor: async () => ({
        threadId: "real-ed-1", text: makeEditorOutput(day, "单段真调用"),
        executionReceipt: { realModel: true, invocationId: "inv-ed-1", entryId: "agy", modelId: "gemini-4-neon-low" },
      }),
    });
    expect(singleReal.rehearsalMode).toBe("partial_model");

    // Both stages with real receipts -> isolated_model & accurate actual modelId
    const fullReal = await runMorningRehearsal(ctx, { day, nowMs: NOW_MS, rehearsalDir: makeTempDir("syn-b4-rh-full-") }, {
      allowedBusinessRoots: [root],
      runProjectAssistantBrief: async () => ({
        threadId: "real-asst-2", text: "项目A真实取材完成",
        executionReceipt: { realModel: true, invocationId: "inv-asst-2", entryId: "agy", modelId: "gemini-4-neon-low" },
      }),
      runMorningEditor: async () => ({
        threadId: "real-ed-3", text: makeEditorOutput(day, "双段真模型通过"),
        executionReceipt: { realModel: true, invocationId: "inv-ed-3", entryId: "agy", modelId: "gemini-4-neon-low" },
      }),
    });
    expect(fullReal.rehearsalMode).toBe("isolated_model");
    expect(fullReal.stageEvidence.bothStagesRealModel).toBe(true);
    expect(fullReal.stageEvidence.projectAssistant.receipts[0]).toMatchObject({ invocationId: "inv-asst-2", modelId: "gemini-4-neon-low" });
    expect(fullReal.stageEvidence.morningEditor.receipts[0]).toMatchObject({ invocationId: "inv-ed-3", modelId: "gemini-4-neon-low" });

    // [旧预期：MorningDecisionCard 点击「仅记档」胶囊提交 decideMorningItem({ intent: "record" }) → 新预期：v0.3.25 升级为 MorningStageItem + 行内自然语言预测批注，输入「知道了不用提醒」走 instructMorningItem（后台路由为 acknowledge 仅记档不派工），点「先放放，过几天再说」走 mode="defer" → 依据：v0.3.25 晨报重构]
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    ensureTestStorage();
    const instructSpy = vi.spyOn(wb, "instructMorningItem").mockResolvedValue({
      decisionId: "dec-intent-1", changeId: "chg-1", routedAction: "acknowledge", routedSummary: "已记档收口", writtenTo: "总览.md",
    } as never);
    onTestFinished(() => instructSpy.mockRestore());
    const host = document.body.appendChild(document.createElement("div"));
    const rootUi = createRoot(host);
    onTestFinished(async () => { await act(async () => rootUi.unmount()); host.remove(); });
    const decision: P.MorningCompanionDecision = {
      decisionId: "dec-intent-1", category: "direction", title: "算力切换", summary: "确认是否切换",
      options: [],
      locator: { projectName: "视频工坊", projectId: "p1", threadId: "t1", nodeId: "local" },
    };
    const stageEntry: MorningStageEntry = {
      num: 1, decisionId: decision.decisionId, tier: "p1", source: "companion", projectName: "视频工坊",
      projectCardPath: null, tagText: "视频工坊 · 方向确认", title: decision.title, body: decision.summary,
      advice: "建议确认是否切换", predictedInstruction: "知道了不用提醒", extraLink: null, evidence: [], decision,
    };
    await act(async () => {
      rootUi.render(h(MorningStageItem, {
        entry: stageEntry, reportNodeId: "local", reportDate: day, isAnnotating: true,
        onToggleAnnotator: () => {}, onCloseAnnotator: () => {}, onSettled: () => {},
      }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="morning-predict-submit-btn"]')!.click(); });
    expect(instructSpy).toHaveBeenCalledWith("local", expect.objectContaining({ decisionId: "dec-intent-1", mode: "instruct", instructionText: "知道了不用提醒" }));
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="morning-predict-defer-btn"]')!.click(); });
    expect(instructSpy).toHaveBeenLastCalledWith("local", expect.objectContaining({ decisionId: "dec-intent-1", mode: "defer" }));
  });

  it("3. Closure B & C: A100->Tela sync, cross-machine globalRulesUnavailable preservation, entry-level group guard, strict manual keyId, Cursor pool & Warp-only", async () => {
    const dataDir = makeTempDir("syn-b4-tela-");
    const p1Dir = makeTempDir("syn-b4-tela-p1-");
    const p2Dir = makeTempDir("syn-b4-tela-p2-");
    for (const dir of [p1Dir, p2Dir]) {
      fs.mkdirSync(path.join(dir, "docs", "harness"), { recursive: true });
      fs.writeFileSync(path.join(dir, "docs", "harness", "plan.md"), "# 计划\n<!-- syn-deps: colab-a100 -->\n<!-- SYN:SHARED-FACTS:BEGIN -->\n- 旧提醒：ComfyUI\n<!-- SYN:SHARED-FACTS:END -->\n", "utf8");
    }
    const base = createDefaultUnifiedConfigDomains();
    const groups: PermissionGroupRule[] = [
      { id: "g1", name: "只读组", members: ["subagent"], resources: ["mcp:notion"], allowRead: true, allowWrite: false, allowAutomation: false },
      { id: "g2", name: "写代码组", members: ["subagent"], resources: ["mcp:github"], allowRead: true, allowWrite: true, allowAutomation: false },
    ];
    commitUnifiedConfig(dataDir, {
      machineId: "m-iso", primaryWriterMachineId: "m-iso", primaryWriterOnline: true,
      input: {
        baseRev: 0, summary: "A100->Tela + 分组",
        domains: {
          permissions: { ...base.permissions, groups },
          "runtime-and-automation": { ...base["runtime-and-automation"], sharedFacts: [{ id: "colab-a100", name: "算力切换", currentFact: "已切换至 Tela", staleTerms: ["ComfyUI"], updatedAt: "2026-12-27", source: "老板拍板" }] },
        },
      },
    });
    const proj1 = { projectId: "p1", name: "视频项目1", cwd: p1Dir };
    const proj2 = { projectId: "p2", name: "视频项目2", cwd: p2Dir };
    expect(syncSharedFactsToProjects({ dataDir, projects: [proj1], dryRun: false })).toMatchObject({ updatedProjects: 1 });
    expect(auditSharedFactSyncForProjects({ dataDir, projects: [proj1, proj2] }).map((f) => f.projectId)).toEqual(["p2"]);

    // Entry-level permission group check works even when modelId is null/unnegotiated (Factory/Cursor startup)
    expect(inspectEntryModelEnablement({ id: "factory", label: "Factory", models: [] }, null, { dir: dataDir, caller: { role: "subagent" } }).enabled).toBe(false);

    // Cross-machine mirror with globalRulesUnavailable=true MUST NOT write an empty global-rules.md
    const mirrorDir = makeTempDir("syn-b4-mirror-");
    const committed = readCommittedUnifiedConfig(dataDir);
    mirrorCommittedRevisionFromPrimary(mirrorDir, {
      current: committed.current!,
      meta: { schemaVersion: 1, rev: committed.current!.currentRev, parentRev: 0, updatedAt: NOW_ISO, updatedByMachineId: "m-iso", primaryWriterMachineId: "m-iso", changedDomains: [], globalRulesUpdated: false },
      domains: committed.domains, globalRulesMd: "", globalRulesUnavailable: true,
    });
    expect(readCommittedUnifiedConfig(mirrorDir).globalRulesUnavailable).toBe(true);

    // Group authz, strict manual keyId billing policy, room skip archived, archived tool 409, Cursor pool & Warp-only
    expect(authorizeToolCall({ caller: { role: "subagent" }, groups }, "notion", "search", "call_tool").allowed).toBe(true);
    expect(authorizeToolCall({ caller: { role: "subagent" }, groups }, "notion", "create_page", "call_tool").allowed).toBe(false);
    expect(authorizeToolCall({ caller: { role: "subagent" }, sharedAllowWrite: false, groups }, "github", "create_issue", "call_tool").allowed).toBe(false);

    const paidProvider = { providerId: "or-paid", displayName: "OR", baseUrl: "https://openrouter.ai/api/v1", group: "pure_labor" as const, models: [{ id: "anthropic/claude-sonnet-4", enabled: true }] };
    expect(evaluateCandidateBillingPolicy({ provider: paidProvider, upstreamModelId: "anthropic/claude-sonnet-4", apiKey: "sk-1", keyId: "k1", manualSelectedTarget: { providerId: "or-paid", upstreamModelId: "anthropic/claude-sonnet-4", keyId: "k1" } }).allowed).toBe(true);
    expect(evaluateCandidateBillingPolicy({ provider: paidProvider, upstreamModelId: "anthropic/claude-sonnet-4", apiKey: "sk-1", keyId: "k1", manualSelectedTarget: { providerId: "or-paid", upstreamModelId: "anthropic/claude-sonnet-4" } }).allowed).toBe(false);

    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const liveP = db.createProject("m-iso", "LiveP", p1Dir);
    const archP = db.createProject("m-iso", "ArchP", p2Dir);
    db.sql.prepare("UPDATE projects SET archive_state='archived' WHERE project_id=?").run(archP.projectId);
    const members: RoomMember[] = [{ memberId: "m-live", label: "正常成员", entryId: "agy", enabled: true }, { memberId: "m-arch", label: "归档成员", entryId: "agy", botId: "b-arch", enabled: true }];
    const filtered = filterActiveRoomMembers({ db, findBot: (id) => (id === "b-arch" ? ({ botId: "b-arch", name: "归档助手", archived: true, projectId: archP.projectId } as P.BotRecord) : undefined) }, { roomId: "r1", title: "讨论组", targetProjectId: liveP.projectId, members } as unknown as DiscussionRoom, members);
    expect(filtered.active.map((m) => m.memberId)).toEqual(["m-live"]);
    expect(filtered.skipped.map((m) => m.memberId)).toEqual(["m-arch"]);

    const toolbox = new ToolboxManager(db, new EventBus(() => {}), dataDir, new ModuleRegistry(), true);
    onTestFinished(async () => { await toolbox.dispose(); });
    const boundTool = toolbox.create({ name: "ArchTool", purpose: "test", kind: "oneshot", command: "echo hi", cwd: p2Dir, projectId: archP.projectId });
    expect(() => toolbox.run(boundTool.toolId)).toThrow(/已归档/);

    const cur = quotaSources([{ agent: "cursor", user: "pro@example.test", on: true, plan: "Pro", readAt: NOW_ISO, windows: [{ name: "Cursor Models", pool: "Cursor Models", remainingPct: 100 }, { name: "Other Models", pool: "Other Models", remainingPct: 0 }] }], [{ id: "cursor", accounts: [{ accountId: "pro@example.test", on: true }] }]).find((s) => s.id === "cursor")!;
    expect(cur).toMatchObject({ health: "partial", remainingPct: 100 });
    expect(computeSsotProjection("cursor", cur.accounts[0]!.windows)).toMatchObject({ servablePct: 100, effectiveState: "partial" });
    expect([...LEGACY_PLUGIN_SOURCES]).toEqual(["warp"]);
  });
});
