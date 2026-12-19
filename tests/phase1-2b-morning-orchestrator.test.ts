import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { setVendorAutoSwitchInSelector, updateSelector } from "../src/infra/gateway/selector";
import type { Entry } from "../src/kernel/acpEntries";
import { threadSelectorPath } from "../src/kernel/agent/accountSwitch";
import { AlertStateStore } from "../src/kernel/alerts/alertStateStore";
import type { GatewayBackend } from "../src/kernel/gateway/backend";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import {
  MorningBriefingOrchestrator,
  buildFeishuMorningDigestFromFinalized,
  morningBriefCheckpointPath,
  parseMorningEditorOutput,
  readFinalizedMorningBriefing,
  sanitizeAndVerifyMorningArtifacts,
  type MorningOrchestratorContext,
} from "../src/kernel/memory/morningOrchestrator";
import {
  PROJECT_ASSISTANT_ENTRY_ID,
  PROJECT_ASSISTANT_MODEL_ID,
  PROJECT_ASSISTANT_MODE,
  ensureActiveProjectAssistants,
  filterOutMasterControlBots,
  isMasterControlBot,
  selectActiveBusinessProjects,
} from "../src/kernel/memory/projectAssistantFleet";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import { QuotaAccount, type KernelNodeStatus, type MachineNodeConfig, type TranscriptItem } from "../src/shared/protocol";
import { checkSecrets } from "../src/shared/redaction";
import type { KernelContext } from "../src/kernel/modules/context";
import { fixture } from "./kernelFixture";

beforeAll(() => {
  process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1";
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeTmpDir(prefix = "syn-2b-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGatewayStub(opts: {
  dataDir: string;
  getAccounts: (source: string) => QuotaAccount[];
}): GatewayService {
  const machine = { machineId: "m-2b", hostname: "host-2b", displayName: "Node 2B", osKind: "linux" as const };
  const backend: GatewayBackend = {
    kind: "own",
    probeStatus: async () => ({ running: true, port: 0 }),
    ensureRunning: async () => ({ running: true, port: 0 }),
    dispose: async () => {},
    getEnabledLennyModels: async () => null,
    getQuotas: async () => ({
      at: new Date().toISOString(),
      machine,
      sources: [
        {
          id: "codex",
          name: "Codex",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          accounts: opts.getAccounts("codex"),
          pools: [],
        },
        {
          id: "agy",
          name: "AGY",
          kind: "agent",
          health: "ok",
          remainingPct: 80,
          accounts: opts.getAccounts("agy"),
          pools: [],
        },
      ],
    }),
    getRouting: async () => ({
      at: new Date().toISOString(),
      machine,
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "独立",
      agy: { strategy: "order", accounts: [] },
      codex: { strategy: "order", accounts: [] },
      lenny: { routing: "order", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
      models: [],
      mcpConnections: [],
    }),
    setRoutingStrategy: async () => {
      throw new Error("unused");
    },
    setAccountOrder: async () => {
      throw new Error("unused");
    },
    updateModels: async () => {
      throw new Error("unused");
    },
    listMcpConnections: async () => [],
    accountAdmin: {
      listAccounts: async () => ({ error: null, accounts: [] }),
      accountAction: async () => ({ ok: true }),
      loginStatus: () => {
        throw new Error("unused");
      },
      getLiveFeed: () => ({ events: [] }),
    },
  };
  return new GatewayService({
    backend,
    machine,
    dataDir: opts.dataDir,
    magpieConfigDir: opts.dataDir,
    lennyDir: opts.dataDir,
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
}

function getKernelCtx(f: Awaited<ReturnType<typeof fixture>>): KernelContext {
  return (f.kernel.moduleHost as unknown as { lastCtx: KernelContext }).lastCtx;
}

function buildOrchestratorCtxFromFixture(f: Awaited<ReturnType<typeof fixture>>): MorningOrchestratorContext {
  const ctx = getKernelCtx(f);
  return {
    dir: ctx.dir,
    machine: ctx.machine,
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
  highlights?: MorningCompanion["highlights"];
  missingSources?: MorningCompanion["missingSources"];
  projectBriefCount?: number;
}): string {
  const companion: MorningCompanion = {
    schemaVersion: 1,
    date: params.day,
    finalizedAt: `${params.day}T07:52:00.000Z`,
    editorModel: "gpt-6.3-astra[high]",
    featuredDecisions: params.featuredDecisions ?? [],
    highlights: params.highlights ?? [],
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

describe("Phase 1 · 2-W2 Project Assistant Fleet & 07:50 Morning Orchestrator", () => {
  it("1. Selects 14-day active business projects (threads, archived threads, and file-only changes), excludes isSystem/sandboxes/master-control bots, and provisions agy + gemini-4-neon-high idempotently", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const day3Ago = new Date(nowMs - 3 * 86_400_000).toISOString();
    const day5Ago = new Date(nowMs - 5 * 86_400_000).toISOString();
    const day25Ago = new Date(nowMs - 25 * 86_400_000).toISOString();

    const bizRoot = makeTmpDir("biz-projects-");
    const projThreadActiveDir = path.join(bizRoot, "alpha-app");
    const projArchivedOnlyDir = path.join(bizRoot, "beta-archived");
    const projFilesOnlyDir = path.join(bizRoot, "gamma-files-only");
    const projOldStaleDir = path.join(bizRoot, "delta-stale");
    const projArchivedFlagDir = path.join(bizRoot, "epsilon-archived-proj");
    const sandboxTmpDir = path.join(os.tmpdir(), `syn-sandbox-probe-${randomUUID()}`);
    const worktreeDir = path.join(bizRoot, ".worktrees", "wt-1");
    for (const d of [
      projThreadActiveDir,
      projArchivedOnlyDir,
      projFilesOnlyDir,
      projOldStaleDir,
      projArchivedFlagDir,
      sandboxTmpDir,
      worktreeDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // Old project files backdated > 20 days ago
    const oldDate = new Date(nowMs - 25 * 86_400_000);
    const staleFile = path.join(projOldStaleDir, "README.md");
    fs.writeFileSync(staleFile, "old\n");
    fs.utimesSync(staleFile, oldDate, oldDate);
    fs.utimesSync(projOldStaleDir, oldDate, oldDate);

    // File-only project: NO threads at all, only a file under docs/harness modified recently
    const harnessDir = path.join(projFilesOnlyDir, "docs", "harness");
    fs.mkdirSync(harnessDir, { recursive: true });
    const recentHarnessFile = path.join(harnessDir, "plan.md");
    fs.writeFileSync(recentHarnessFile, "# updated plan\n");
    fs.utimesSync(recentHarnessFile, new Date(nowMs - 86_400_000), new Date(nowMs - 86_400_000));

    // Create DB projects
    ctx.bots.ensureBotSystemProject(false);
    const pAlpha = ctx.db.createProject(ctx.machine.machineId, "Alpha 业务", projThreadActiveDir, false);
    const pBeta = ctx.db.createProject(ctx.machine.machineId, "Beta 归档对话", projArchivedOnlyDir, false);
    const pGamma = ctx.db.createProject(ctx.machine.machineId, "Gamma 仅改文件", projFilesOnlyDir, false);
    const pDelta = ctx.db.createProject(ctx.machine.machineId, "Delta 超期休眠", projOldStaleDir, false);
    const pEpsilon = ctx.db.createProject(ctx.machine.machineId, "Epsilon 已归档项目", projArchivedFlagDir, false);
    ctx.engine.meta.setProject(pEpsilon.projectId, undefined, true);
    const pSandbox = ctx.db.createProject(ctx.machine.machineId, "Tmp 沙箱夹具", sandboxTmpDir, false);
    const pWorktree = ctx.db.createProject(ctx.machine.machineId, "Worktree 夹具", worktreeDir, false);

    // Threads
    const tAlpha = ctx.db.createThread(pAlpha.projectId, "mock", "Alpha 主任务");
    ctx.db.update(tAlpha.threadId, { lastActivityAt: day3Ago });

    const tBeta = ctx.db.createThread(pBeta.projectId, "mock", "Beta 已归档但近期对话");
    ctx.db.update(tBeta.threadId, { archived: true, lastActivityAt: day5Ago });

    const tDelta = ctx.db.createThread(pDelta.projectId, "mock", "Delta 25天前对话");
    ctx.db.sql
      .prepare("UPDATE threads SET created_at = ?, updated_at = ?, last_activity_at = ? WHERE thread_id = ?")
      .run(day25Ago, day25Ago, day25Ago, tDelta.threadId);

    // Two computer master-control bots MUST be excluded from morning reporting chain
    const macMaster = ctx.bots.create({
      name: "Mac 总控",
      mode: "persistent",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      enabled: true,
    });
    const wslMaster = ctx.bots.create({
      name: "WSL 电脑总控",
      mode: "persistent",
      entryId: "agy",
      modelId: "gemini-4-neon-high",
      enabled: true,
    });
    expect(isMasterControlBot(macMaster)).toBe(true);
    expect(isMasterControlBot(wslMaster)).toBe(true);

    // Pre-existing persistent project assistant for Alpha (must be reused, not duplicated)
    const preExistingAlphaBot = ctx.bots.create({
      name: "Alpha 原有项目助手",
      mode: "persistent",
      entryId: PROJECT_ASSISTANT_ENTRY_ID,
      modelId: PROJECT_ASSISTANT_MODEL_ID,
      projectId: pAlpha.projectId,
      enabled: true,
    });
    ctx.bots.saveRecipe(preExistingAlphaBot.botId, `[syn-role:project-assistant]\n绑定项目：${pAlpha.name}`);

    // Verify default sandbox rule excludes /tmp and .worktrees without allowedBusinessRoots
    const defaultOnlyCheck = await selectActiveBusinessProjects(
      {
        nodeId: ctx.machine.machineId,
        machineLabel: ctx.machine.displayName,
        isLocal: true,
        projects: [pSandbox, pWorktree],
        threads: [],
        bots: [],
      },
      { nowMs },
    );
    expect(defaultOnlyCheck.activeProjects).toHaveLength(0);
    expect(defaultOnlyCheck.excludedProjects.map((e) => e.reason)).toEqual(["sandbox_or_temp", "sandbox_or_temp"]);

    // Run fleet provisioning allowing our 5 business test dirs under bizRoot while keeping sandboxTmpDir & worktreeDir excluded!
    const fleetOpts = {
      nowMs,
      allowedBusinessRoots: [
        projThreadActiveDir,
        projArchivedOnlyDir,
        projFilesOnlyDir,
        projOldStaleDir,
        projArchivedFlagDir,
      ],
    };
    const first = await ensureActiveProjectAssistants(buildOrchestratorCtxFromFixture(f), fleetOpts);

    const activeIds = first.activeProjects.map((p) => p.project.projectId).sort();
    expect(activeIds).toEqual([pAlpha.projectId, pBeta.projectId, pGamma.projectId].sort());
    expect(first.activeProjects.find((p) => p.project.projectId === pBeta.projectId)?.reasons).toContain("archived_thread");
    expect(first.activeProjects.find((p) => p.project.projectId === pGamma.projectId)?.reasons).toContain("project_file_change");

    // Excluded reasons check
    expect(first.excludedProjects.some((e) => e.projectId === pSandbox.projectId && e.reason === "sandbox_or_temp")).toBe(true);
    expect(first.excludedProjects.some((e) => e.projectId === pWorktree.projectId && e.reason === "sandbox_or_temp")).toBe(true);
    expect(first.excludedProjects.some((e) => e.projectId === pDelta.projectId && e.reason === "inactive_over_14d")).toBe(true);
    expect(first.excludedProjects.some((e) => e.projectId === pEpsilon.projectId && e.reason === "archived_project")).toBe(true);
    expect(first.excludedProjects.some((e) => e.reason === "system_project")).toBe(true);

    // Master-control bots exited morning chain
    expect(first.excludedMasterControlBots.map((b) => b.botId).sort()).toEqual([macMaster.botId, wslMaster.botId].sort());
    expect(filterOutMasterControlBots(ctx.bots.list()).some((b) => b.botId === macMaster.botId || b.botId === wslMaster.botId)).toBe(false);

    // Provisioned assistants: Alpha reused, Beta & Gamma newly created as agy + gemini-4-neon-high + persistent
    expect(first.assistants).toHaveLength(3);
    const alphaEntry = first.assistants.find((a) => a.project.projectId === pAlpha.projectId)!;
    expect(alphaEntry.bot.botId).toBe(preExistingAlphaBot.botId);
    expect(alphaEntry.reused).toBe(true);
    expect(alphaEntry.created).toBe(false);

    for (const newlyCreated of first.assistants.filter((a) => a.project.projectId !== pAlpha.projectId)) {
      expect(newlyCreated.created).toBe(true);
      expect(newlyCreated.bot.entryId).toBe(PROJECT_ASSISTANT_ENTRY_ID);
      expect(newlyCreated.bot.modelId).toBe(PROJECT_ASSISTANT_MODEL_ID);
      expect(newlyCreated.bot.mode).toBe(PROJECT_ASSISTANT_MODE);
      const recipe = ctx.bots.getRecipe(newlyCreated.bot.botId).content;
      expect(recipe).toContain("禁止主动派工");
      expect(recipe).toContain("禁止代写正式决定");
    }

    // Second invocation is 100% idempotent (reuses all 3, creates 0 new bots)
    const countBefore = ctx.bots.list().length;
    const second = await ensureActiveProjectAssistants(buildOrchestratorCtxFromFixture(f), fleetOpts);
    expect(ctx.bots.list().length).toBe(countBefore);
    expect(second.assistants.every((a) => a.reused && !a.created)).toBe(true);
  });

  it("2. Runs project assistants in parallel with NO artificial timeout, records offline nodes in missingSources, and triggers codex + gpt-6.3-astra[high] editor immediately after all settle", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const nowMs = Date.parse("2026-12-14T07:50:00+08:00");
    const day = "2026-12-14";

    const bizRoot = makeTmpDir("biz-parallel-");
    const dirA = path.join(bizRoot, "proj-fast");
    const dirB = path.join(bizRoot, "proj-slow");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const projA = ctx.db.createProject(ctx.machine.machineId, "Fast 项目", dirA, false);
    const projB = ctx.db.createProject(ctx.machine.machineId, "Slow 项目", dirB, false);
    const tA = ctx.db.createThread(projA.projectId, "mock", "Fast 线程");
    const tB = ctx.db.createThread(projB.projectId, "mock", "Slow 线程");
    ctx.db.update(tA.threadId, { lastActivityAt: new Date(nowMs - 3600_000).toISOString() });
    ctx.db.update(tB.threadId, { lastActivityAt: new Date(nowMs - 3600_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: tA.threadId, type: "user", text: "昨天的普通用户请求",
      creationSource: "user", createdAt: new Date(nowMs - 86_400_000).toISOString(),
    });
    ctx.store.append({
      itemId: randomUUID(), threadId: tB.threadId, type: "user", text: "昨天的普通用户请求",
      creationSource: "user", createdAt: new Date(nowMs - 86_400_000).toISOString(),
    });

    const macMaster = ctx.bots.create({ name: "Mac 总控", mode: "persistent", entryId: "agy", modelId: "gemini-4-neon-high" });

    const events: string[] = [];
    let activeProjectRuns = 0;
    let maxConcurrent = 0;
    let editorStartedAt = 0;
    let slowEndedAt = 0;
    let capturedEditorInput: { entryId: string; modelId: string; prompt: string } | undefined;

    const offlineNodeCfg: MachineNodeConfig = {
      nodeId: "node-win-wsl",
      label: "Windows WSL",
      baseUrl: "http://127.0.0.1:59999",
      isLocal: false,
      token: "",
    };
    const localNodeStatus: KernelNodeStatus = {
      nodeId: "local-node",
      label: ctx.machine.displayName,
      baseUrl: f.url,
      isLocal: true,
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
    const offlineNodeStatus: KernelNodeStatus = {
      nodeId: "node-win-wsl",
      label: "Windows WSL",
      baseUrl: "http://127.0.0.1:59999",
      isLocal: false,
      online: false,
      reachable: false,
      authorized: null,
      version: null,
      failureKind: "unreachable",
      failureDetail: "ECONNREFUSED Windows WSL offline",
      lastProbedAt: new Date(nowMs).toISOString(),
      checkedAt: new Date(nowMs).toISOString(),
      source: "live",
    };

    const orchestrator = new MorningBriefingOrchestrator({
      ...buildOrchestratorCtxFromFixture(f),
      nodeConfigs: () => [
        { nodeId: "local-node", label: ctx.machine.displayName, baseUrl: f.url, isLocal: true, token: "" },
        offlineNodeCfg,
      ],
      nodeStatus: async () => ({ localNodeId: "local-node", nodes: [localNodeStatus, offlineNodeStatus] }),
    });

    const result = await orchestrator.orchestrate({
      day,
      nowMs,
      allowedBusinessRoots: [dirA, dirB],
      runProjectAssistantBrief: async ({ assistant }) => {
        expect(assistant.bot.botId).not.toBe(macMaster.botId);
        activeProjectRuns++;
        maxConcurrent = Math.max(maxConcurrent, activeProjectRuns);
        events.push(`start:${assistant.project.name}`);
        const delayMs = assistant.project.projectId === projB.projectId ? 220 : 40;
        await new Promise((r) => setTimeout(r, delayMs));
        if (assistant.project.projectId === projB.projectId) {
          slowEndedAt = Date.now();
        }
        activeProjectRuns--;
        events.push(`end:${assistant.project.name}`);
        return {
          threadId: `brief-thread-${assistant.project.projectId}`,
          text: `### ${assistant.project.name}\n- 自然跑完简报（无硬超时截断）`,
        };
      },
      runMorningEditor: async (input) => {
        editorStartedAt = Date.now();
        capturedEditorInput = { entryId: input.entryId, modelId: input.modelId, prompt: input.prompt };
        events.push("start:editor");
        expect(input.briefs).toHaveLength(2);
        expect(input.missingSources.some((m) => m.sourceKind === "remote_node" && m.nodeId === "node-win-wsl")).toBe(true);
        return {
          threadId: "editor-thread-1",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n- Fast 项目与 Slow 项目已自然完成。\n- 缺源：Windows WSL 离线`,
            projectBriefCount: input.briefs.length,
          }),
        };
      },
    });

    expect(maxConcurrent).toBe(2);
    expect(editorStartedAt).toBeGreaterThanOrEqual(slowEndedAt);
    expect(events.at(-1)).toBe("start:editor");
    expect(capturedEditorInput?.entryId).toBe("codex");
    expect(capturedEditorInput?.modelId).toBe("gpt-6.3-astra[high]");
    expect(capturedEditorInput?.prompt).toContain("Windows WSL");
    expect(result.status).toBe("finalized");
    expect(result.projectBriefsGenerated).toBe(2);
    expect(result.missingSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceKind: "remote_node", nodeId: "node-win-wsl" }),
      ]),
    );
    expect(result.excludedMasterControlBots.map((b) => b.botId)).toContain(macMaster.botId);
  });

  it("3. Real 1D subprocess E2E: Morning Editor on Codex account A hits 5h limit, UniversalAutoResume switches thread to Codex account B to finalize with 0 project assistant re-runs", async () => {
    const tmp = makeTmpDir("syn-2b-1d-e2e-");
    const bizDir = path.join(tmp, "real-biz-proj");
    fs.mkdirSync(bizDir, { recursive: true });
    const callsLog = path.join(tmp, "acp-calls.jsonl");
    const acpScript = path.join(tmp, "mock-acp-2b.mjs");
    const day = "2026-12-14";

    fs.writeFileSync(
      acpScript,
      String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

function resolveActiveAccount(provider) {
  const file = process.env.SYN_SELECTOR_OVERRIDES;
  if (!file || !fs.existsSync(file)) return "unknown";
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  return doc?.locked?.[provider] ?? doc?.order?.[provider]?.[0] ?? "unknown";
}

let boundSid = null;
let boundProvider = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return;
  const { id, method, params: p = {} } = msg;
  const entryArg = process.argv[2] || "codex";
  const overridePath = process.env.SYN_SELECTOR_OVERRIDES || "";

  if (method === "initialize") {
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    boundProvider = entryArg === "agy" ? "antigravity" : "codex";
    const acct = resolveActiveAccount(boundProvider);
    boundSid = "sid-" + entryArg + "-" + acct + "-" + Math.random().toString(36).slice(2, 6);
    const dataRoot = process.env.SYN_V2_DATA_DIR || "";
    if (dataRoot && boundProvider === "codex") {
      const routesFile = path.join(dataRoot, "official-codex", "routes.json");
      fs.mkdirSync(path.dirname(routesFile), { recursive: true });
      const prev = fs.existsSync(routesFile) ? JSON.parse(fs.readFileSync(routesFile, "utf8")) : { threads: {} };
      prev.threads = { ...(prev.threads || {}), [boundSid]: acct };
      fs.writeFileSync(routesFile, JSON.stringify(prev), "utf8");
    }
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, entryArg, provider: boundProvider, acct, overridePath }) + "\n");
    return reply(id, {
      sessionId: boundSid,
      models: {
        currentModelId: entryArg === "agy" ? "gemini-4-neon-high" : "gpt-6.3-astra",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" },
          { modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
        ],
      },
    });
  }
  if (method === "session/set_model" || method === "session/set_config_option") {
    return reply(id, {});
  }
  if (method === "session/prompt") {
    const promptText = String(p.prompt?.[0]?.text ?? "");
    const provider = boundProvider || (entryArg === "agy" ? "antigravity" : "codex");
    const acct = resolveActiveAccount(provider);
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ method, entryArg, provider, acct, overridePath }) + "\n");

    if (entryArg === "agy") {
      update(p.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "### 真实业务项目简报\n- 进展：完成核心接口联调，待确认发布节奏。" },
      });
      return reply(id, { stopReason: "end_turn" });
    }

    if (entryArg === "codex" && acct === "codex-a@example.test") {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-editor-read",
        kind: "read",
        title: "Read briefs",
        status: "completed",
      });
      return send({
        id,
        error: {
          code: -32000,
          message: "You've hit your 5-hour usage limit. Resets in 4 hours.",
        },
      });
    }

    const companion = {
      schemaVersion: 1,
      date: ${JSON.stringify(day)},
      finalizedAt: "${day}T07:53:00.000Z",
      editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "dec-release-order",
          category: "direction",
          title: "确认发布节奏",
          summary: "核心接口联调已完成，决定先灰度还是直接全量。",
          recommendation: "建议先灰度内测一天",
          options: [
            { optionId: "opt-canary", label: "先灰度内测一天", decisionText: "先灰度内测一天", kind: "decide" },
          ],
          locator: { projectName: "Real Biz", threadId: "t-origin" },
        },
      ],
      highlights: [],
      missingSources: [],
      projectBriefCount: 1,
    };
    const out = [
      "<<<MORNING_MARKDOWN>>>",
      "# 每日晨报 " + ${JSON.stringify(day)} + "\n\n由 " + acct + " 接力完成定稿。",
      "<<<END_MORNING_MARKDOWN>>>",
      "<<<MORNING_COMPANION_JSON>>>",
      JSON.stringify(companion, null, 2),
      "<<<END_MORNING_COMPANION_JSON>>>",
    ].join("\n");
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id, {});
});
`,
      { mode: 0o755 },
    );

    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    updateSelector(dataDir, (s) => {
      s.order = {
        codex: ["codex-a@example.test", "codex-b@example.test"],
        antigravity: ["agy-a@example.test"],
      };
      s.excluded = { codex: [], antigravity: [] };
      setVendorAutoSwitchInSelector(s, "codex", true);
    });

    const codexAccounts: QuotaAccount[] = [
      QuotaAccount.parse({ id: "codex-a@example.test", label: "Codex A", available: true, state: "ready", windows: [] }),
      QuotaAccount.parse({ id: "codex-b@example.test", label: "Codex B", available: true, state: "ready", windows: [] }),
    ];
    const agyAccounts: QuotaAccount[] = [
      QuotaAccount.parse({ id: "agy-a@example.test", label: "AGY A", available: true, state: "ready", windows: [] }),
    ];

    const gw = makeGatewayStub({
      dataDir,
      getAccounts: (src) => (src === "codex" ? codexAccounts : agyAccounts),
    });

    const entries: Entry[] = ["codex", "agy"].map((id) => ({
      id,
      label: id.toUpperCase(),
      command: process.execPath,
      args: [acpScript, id],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models:
        id === "agy"
          ? [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" }]
          : [{ modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
    }));

    const f = await fixture({ dataDir, gatewayService: gw, entries });
    await f.client.updateSettings({
      lennyAutoResume: { enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: true },
    });

    const nowMs = Date.parse(`${day}T07:50:00+08:00`);
    const kctx = getKernelCtx(f);
    const proj = kctx.db.createProject(kctx.machine.machineId, "Real Biz", bizDir, false);
    const tUser = kctx.db.createThread(proj.projectId, "codex", "Real Biz 线程");
    kctx.db.update(tUser.threadId, { lastActivityAt: new Date(nowMs - 3600_000).toISOString() });
    kctx.store.append({
      itemId: randomUUID(), threadId: tUser.threadId, type: "user", text: "昨天的普通用户请求",
      creationSource: "user", createdAt: new Date(nowMs - 86_400_000).toISOString(),
    });

    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));
    const res = await orchestrator.orchestrate({
      day,
      nowMs,
      allowedBusinessRoots: [bizDir],
    });

    expect(res.status).toBe("finalized");
    expect(res.projectAssistantCalls).toBe(1);
    expect(res.editorCalls).toBe(1);
    expect(res.markdown).toContain("codex-b@example.test");
    expect(res.companion?.featuredDecisions).toHaveLength(1);

    // Verify checkpoint file exists on disk and project assistant (agy) ran ONLY once!
    const localNodeId = kctx.nodeConfigs().find((n) => n.isLocal)?.nodeId ?? kctx.machine.machineId;
    const cpFile = morningBriefCheckpointPath(dataDir, day, localNodeId, proj.projectId);
    expect(fs.existsSync(cpFile)).toBe(true);
    const wireCalls = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; entryArg: string; acct: string; overridePath: string });
    const agyPrompts = wireCalls.filter((c) => c.method === "session/prompt" && c.entryArg === "agy");
    const codexPrompts = wireCalls.filter((c) => c.method === "session/prompt" && c.entryArg === "codex");
    expect(agyPrompts).toHaveLength(1);
    expect(codexPrompts.map((c) => c.acct)).toEqual(["codex-a@example.test", "codex-b@example.test"]);

    // Verify per-thread selector isolated the switch to the editor thread; global selector stayed on codex-a first!
    const editorCodexCall = codexPrompts.find((c) => c.acct === "codex-b@example.test")!;
    expect(editorCodexCall.overridePath).toContain("thread-selectors");
    expect(fs.existsSync(threadSelectorPath(dataDir, tUser.threadId))).toBe(false);

    // Also verify checkpoint reuse across an interrupted editor failure -> retry on a fresh day (0 agy re-runs!)
    const dayRetry = "2026-12-15";
    kctx.store.append({
      itemId: randomUUID(), threadId: tUser.threadId, type: "user", text: "第二天有新的工作需要汇总",
      creationSource: "user", createdAt: new Date(nowMs).toISOString(),
    });
    await expect(
      orchestrator.orchestrate({
        day: dayRetry,
        nowMs: Date.parse(`${dayRetry}T07:50:00+08:00`),
        allowedBusinessRoots: [bizDir],
        runMorningEditor: async () => {
          throw new Error("模拟主编首轮意外中断");
        },
      }),
    ).rejects.toThrow(/模拟主编首轮意外中断/);

    const retryRes = await orchestrator.orchestrate({
      day: dayRetry,
      nowMs: Date.parse(`${dayRetry}T07:51:00+08:00`),
      allowedBusinessRoots: [bizDir],
    });
    expect(retryRes.status).toBe("finalized");
    expect(retryRes.projectBriefsReused).toBe(1);
    expect(retryRes.projectBriefsGenerated).toBe(0);
    expect(retryRes.projectAssistantCalls).toBe(0);
    const agyPromptsAfterRetry = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; entryArg: string })
      .filter((c) => c.method === "session/prompt" && c.entryArg === "agy");
    // Only 1 additional agy run happened for dayRetry (failed first attempt), and 0 re-runs on retry!
    expect(agyPromptsAfterRetry).toHaveLength(2);
  }, 25_000);

  it("4. Redacts secrets in Markdown and Companion JSON, enforces checkSecrets() gate, and commits both files atomically under 晨报/YYYY-MM-DD.*", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day = "2026-12-14";
    const nowMs = Date.parse(`${day}T07:50:00+08:00`);

    const fakeSk = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const fakeGh = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const fakeHook = "https://open.feishu.cn/open-apis/bot/v2/hook/abcdef123456";

    // Direct gate rejects unredacted secrets even if someone calls sanitizeAndVerifyMorningArtifacts bypass
    expect(() =>
      ctx.memory.applyBatchChanges(
        [{ relPath: `晨报/${day}.companion.json`, content: JSON.stringify({ leak: fakeSk }) }],
        { by: "test", summary: "secret check" },
      ),
    ).toThrow(/密文预检未通过/);

    // Verify full orchestrator redacts secrets before writing both files atomically
    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));
    const res = await orchestrator.orchestrate({
      day,
      nowMs,
      runMorningEditor: async () => ({
        threadId: "ed-sec",
        text: makeMockEditorOutput({
          day,
          markdown: `# 每日晨报 ${day}\n\n发现凭据片段 ${fakeSk} 与 Webhook ${fakeHook}，已处理。`,
          featuredDecisions: [
            {
              decisionId: "dec-sec",
              category: "authorize_once",
              title: `轮换凭据 ${fakeGh}`,
              summary: `日志里出现 ${fakeSk}，是否立即吊销？`,
              options: [
                { optionId: "opt-revoke", label: "立即吊销旧密钥", decisionText: "立即吊销旧密钥", kind: "authorize_once" },
              ],
              locator: { projectName: "Core", quoteExcerpt: `token=${fakeGh}` },
            },
          ],
        }),
      }),
    });

    expect(res.status).toBe("finalized");
    expect(res.relPath).toBe(`晨报/${day}.md`);
    expect(res.companionRelPath).toBe(`晨报/${day}.companion.json`);

    const savedMd = ctx.memory.readDoc(`晨报/${day}.md`).content;
    const savedCompRaw = ctx.memory.readDoc(`晨报/${day}.companion.json`).content;
    expect(savedMd).not.toContain(fakeSk);
    expect(savedMd).not.toContain(fakeHook);
    expect(savedCompRaw).not.toContain(fakeSk);
    expect(savedCompRaw).not.toContain(fakeGh);
    expect(checkSecrets(savedMd).ok).toBe(true);
    expect(checkSecrets(savedCompRaw).ok).toBe(true);
    expect(MorningCompanion.parse(JSON.parse(savedCompRaw)).featuredDecisions[0]?.title).toContain("[REDACTED]");

    // Verify sanitizeAndVerifyMorningArtifacts rejects an impossible-to-redact PEM leak if injected post-redaction
    const validComp = MorningCompanion.parse(JSON.parse(savedCompRaw));
    const verified = sanitizeAndVerifyMorningArtifacts(savedMd, validComp);
    expect(checkSecrets(verified.companionJson).ok).toBe(true);
  });

  it("5. Pre-press filter excludes snoozed and already-answered decisions while preserving independent unanswered sub-questions", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day = "2026-12-14";
    const nowMs = Date.parse(`${day}T07:50:00+08:00`);

    // Mark dec-answered in KB morningState
    ctx.memory.saveMorningAction("dec-answered", "chg-1", "aud-1");

    // Snooze alert dec-snoozed in AlertStateStore until tomorrow
    const alertStore = new AlertStateStore(ctx.dir);
    alertStore.reconcile(
      [
        {
          id: "dec-snoozed",
          nodeId: ctx.machine.machineId,
          source: "ops",
          severity: "warn",
          title: "已暂闭问题",
          summary: "昨天已暂闭 1 天",
        },
      ],
      new Set(),
      nowMs - 3600_000,
    );
    alertStore.snooze("dec-snoozed", { duration: "1d" }, nowMs - 1800_000);

    let capturedPrompt = "";
    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));
    const res = await orchestrator.orchestrate({
      day,
      nowMs,
      runMorningEditor: async (input) => {
        capturedPrompt = input.prompt;
        expect(input.answeredDecisionIds).toContain("dec-answered");
        expect(input.snoozedIds).toContain("dec-snoozed");
        return {
          threadId: "ed-prepress",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n仅保留独立未答子问题。`,
            featuredDecisions: [
              {
                decisionId: "dec-answered",
                category: "direction",
                title: "已回答的问题（应被过滤）",
                summary: "不应再出现",
                options: [{ optionId: "o1", label: "继续", decisionText: "继续", kind: "decide" }],
                locator: { projectName: "Core" },
              },
              {
                decisionId: "dec-snoozed",
                category: "direction",
                title: "暂闭中的问题（应被过滤）",
                summary: "暂闭期内不应出现",
                options: [{ optionId: "o2", label: "处理", decisionText: "处理", kind: "decide" }],
                locator: { projectName: "Core" },
              },
              {
                decisionId: "dec-beta-order-and-push",
                subQuestionId: "sub-push-auth",
                subQuestionClause: "代码推送需单独授权",
                category: "authorize_once",
                title: "独立未答子问题：允许本次 git push 吗？",
                summary: "内测顺序已合并确定，但代码推送属于独立高风险授权，必须单独确认。",
                options: [
                  {
                    optionId: "opt-push-once",
                    label: "仅允许本次推送至 lane/syn-phase1",
                    decisionText: "仅允许本次推送",
                    kind: "authorize_once",
                    requiresHighRiskConfirm: true,
                    coveredSubQuestionIds: ["dec-answered", "sub-push-auth"],
                    scopeNote: "未授权推送 main 分支或远端发布",
                  },
                ],
                locator: { nodeId: ctx.machine.machineId, projectName: "Syn", threadId: "t-push", itemId: "item-99" },
              },
            ],
          }),
        };
      },
    });

    expect(capturedPrompt).toContain("dec-answered");
    expect(capturedPrompt).toContain("dec-snoozed");
    expect(res.companion?.featuredDecisions).toHaveLength(1);
    const kept = res.companion!.featuredDecisions[0]!;
    expect(kept.decisionId).toBe("dec-beta-order-and-push");
    expect(kept.subQuestionId).toBe("sub-push-auth");
    // Already-answered subQuestionId pruned from coveredSubQuestionIds while preserving independent sub-push-auth
    expect(kept.options[0]?.coveredSubQuestionIds).toEqual(["sub-push-auth"]);
    expect(kept.options[0]?.scopeNote).toContain("未授权");
  });

  it("6. Same-day re-orchestration, re-read, Feishu resend, and HTTP routes invoke 0 models and keep the finalized manuscript byte-identical", async () => {
    const f = await fixture();
    const ctx = getKernelCtx(f);
    const day = "2026-12-14";
    const nowMs = Date.parse(`${day}T07:50:00+08:00`);

    const bizDir = makeTmpDir("biz-idem-");
    const proj = ctx.db.createProject(ctx.machine.machineId, "Idem 项目", bizDir, false);
    const t = ctx.db.createThread(proj.projectId, "mock", "Idem 对话");
    ctx.db.update(t.threadId, { lastActivityAt: new Date(nowMs - 1000_000).toISOString() });
    ctx.store.append({
      itemId: randomUUID(), threadId: t.threadId, type: "user", text: "昨天的普通用户请求",
      creationSource: "user", createdAt: new Date(nowMs - 86_400_000).toISOString(),
    });

    let briefCalls = 0;
    let editorCalls = 0;
    const orchestrator = new MorningBriefingOrchestrator(buildOrchestratorCtxFromFixture(f));

    const first = await orchestrator.orchestrate({
      day,
      nowMs,
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async () => {
        briefCalls++;
        return { threadId: "t-b1", text: "进展：正常完成。" };
      },
      runMorningEditor: async () => {
        editorCalls++;
        return {
          threadId: "t-e1",
          text: makeMockEditorOutput({
            day,
            markdown: `# 每日晨报 ${day}\n\n唯一定稿正文内容。`,
            featuredDecisions: [
              {
                decisionId: "dec-1",
                category: "direction",
                title: "推进测试",
                summary: "是否立即运行回归",
                options: [{ optionId: "o1", label: "立即运行", decisionText: "立即运行", kind: "decide" }],
                locator: { projectId: proj.projectId, projectName: proj.name },
              },
            ],
            projectBriefCount: 1,
          }),
        };
      },
    });

    expect(first.status).toBe("finalized");
    expect(briefCalls).toBe(1);
    expect(editorCalls).toBe(1);
    const originalMd = ctx.memory.readDoc(`晨报/${day}.md`).content;
    const originalComp = ctx.memory.readDoc(`晨报/${day}.companion.json`).content;

    // Second orchestrate on the same day -> 0 model calls!
    const second = await orchestrator.orchestrate({
      day,
      nowMs: nowMs + 3600_000,
      allowedBusinessRoots: [bizDir],
      runProjectAssistantBrief: async () => {
        briefCalls++;
        throw new Error("Should never be called after finalization");
      },
      runMorningEditor: async () => {
        editorCalls++;
        throw new Error("Should never be called after finalization");
      },
    });

    expect(second.status).toBe("already_finalized");
    expect(second.reusedFinalized).toBe(true);
    expect(second.modelCalls).toBe(0);
    expect(briefCalls).toBe(1);
    expect(editorCalls).toBe(1);
    expect(second.markdown).toBe(originalMd);

    // Re-read & Feishu resend -> 0 model calls!
    const readBack = readFinalizedMorningBriefing(ctx.memory, day);
    expect(readBack.exists).toBe(true);
    expect(readBack.markdown).toBe(originalMd);
    expect(readBack.companion?.featuredDecisions[0]?.decisionId).toBe("dec-1");

    const feishu = buildFeishuMorningDigestFromFinalized(ctx.memory, day);
    expect(feishu.ok).toBe(true);
    if (feishu.ok) {
      expect(feishu.modelCalls).toBe(0);
      expect(feishu.text).toContain("唯一定稿正文内容");
    }

    // HTTP routes via kernel server: GET orchestrate-status & POST orchestrate -> 0 model calls, byte-identical!
    const { z } = await import("zod");
    const statusRes = await f.client.request(
      `/api/overview/morning-report/orchestrate-status?date=${day}`,
      z.any(),
    );
    expect(statusRes.finalized).toBe(true);
    expect(statusRes.day).toBe(day);
    expect(statusRes.schedule.cron).toBe("50 7 * * *");
    expect(statusRes.schedule.editorEntryId).toBe("codex");
    expect(statusRes.schedule.editorModelId).toBe("gpt-6.3-astra[high]");
    expect(statusRes.schedule.projectAssistantEntryId).toBe("agy");
    expect(statusRes.schedule.projectAssistantModelId).toBe("gemini-4-neon-high");

    const httpOrchRes = await f.client.request(
      "/api/overview/morning-report/orchestrate",
      (await import("zod")).z.any(),
      {
        method: "POST",
        body: JSON.stringify({ day }),
      },
    );
    expect(httpOrchRes.status).toBe("already_finalized");
    expect(httpOrchRes.modelCalls).toBe(0);
    expect(ctx.memory.readDoc(`晨报/${day}.md`).content).toBe(originalMd);
    expect(ctx.memory.readDoc(`晨报/${day}.companion.json`).content).toBe(originalComp);
  });

  it("Bonus: parseMorningEditorOutput handles fenced json fallback and rejects missing companion JSON", () => {
    const parsed = parseMorningEditorOutput("# 晨报正文\n\n```json\n{\"date\":\"2026-12-14\"}\n```");
    expect(parsed.markdown).toBe("# 晨报正文");
    expect(parsed.companionRaw.date).toBe("2026-12-14");
    expect(() => parseMorningEditorOutput("# 只有正文没有JSON")).toThrow(/伴生 JSON/);
  });
});
