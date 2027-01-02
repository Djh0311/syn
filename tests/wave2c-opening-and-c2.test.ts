import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { syntheticLenny } from "./fixtures/m57b-synthetic-lenny";
import { startGateway } from "../src/account-gateway/server";
import { applyCodexHomeIsolationEnv, prepareIsolatedCodexHome } from "../src/kernel/agent/codexHomeIsolation";
import {
  createOpeningDocsTurnTracker,
  isExplicitPreModelPromptRejection,
  resolveOpeningDocsPromptBlocks,
} from "../src/kernel/agent/openingDocsState";
import { classifyUserTranscriptItem } from "../src/kernel/agent/userOriginPolicy";
import {
  buildFallbackHandoff,
  extractCompletedSubagentCallbacks,
  lastTurns,
  mergeSubagentCallbacksForHandoff,
} from "../src/kernel/bots/botContextBuilder";
import {
  enqueuePendingCallback,
  readPendingCallbacks,
  writePendingCallbacks,
} from "../src/kernel/bots/pendingCallbacksStore";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { computeRoomSummaryHash } from "../src/kernel/rooms/roomSteward";
import {
  DiscussionRoomSchema,
  ExportRoomConclusionResponseSchema,
  RoomRoundResponseSchema,
} from "../src/shared/contracts/rooms";
import {
  PROJECT_ASSISTANT_MANAGED_BEGIN,
  PROJECT_ASSISTANT_MANAGED_END,
  PROJECT_ASSISTANT_RECIPE_MARKER,
  buildProjectAssistantManagedSection,
  buildProjectAssistantRecipe,
  mergeProjectAssistantRecipe,
  previewProjectAssistantRecipeSync,
  syncProjectAssistantRecipeIfNeeded,
} from "../src/kernel/bots/projectAssistantRecipe";
import { buildHandoffContext } from "../src/kernel/modules/handoffContextBuilder";
import type { TranscriptItem } from "../src/shared/protocol";
import { z } from "zod";

const WHOAMI_SENTINEL = "WHOAMI_PERSONAL_PROFILE_ALPHA_917";
const AGENTS_MD_SENTINEL = "AGENTS_MD_GLOBAL_COOP_BETA_428";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedOpeningKbDocs(kbDir: string): void {
  fs.mkdirSync(kbDir, { recursive: true });
  fs.writeFileSync(path.join(kbDir, "我是谁.md"), `# 我是谁\n\n- 核心特征：${WHOAMI_SENTINEL}\n`, "utf8");
  fs.writeFileSync(path.join(kbDir, "AGENTS.md"), `# 全局协作约定\n\n- 铁律：${AGENTS_MD_SENTINEL}\n`, "utf8");
}

function seedProjectPlan(projectDir: string): void {
  const harnessDir = path.join(projectDir, "docs", "harness");
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.writeFileSync(
    path.join(harnessDir, "plan.md"),
    [
      "# 测试项目计划",
      "",
      "## Phase 2 自动化验证",
      "- 当前主线推进中",
      "",
      "## 待办清单",
      "- [ ] 完成主链路收口",
      "- [x] 已完成基线扫描",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("Wave 2C — 开场白双开关全矩阵、6类会话、Codex 隔离与 C2 能力接缝", () => {
  it("项目助手只允许在明确授权范围内分工，并把子代理权限限制在主管之下", () => {
    const recipe = buildProjectAssistantManagedSection({ projectId: "p-auth", name: "授权项目", cwd: "/tmp/auth" });
    expect(recipe).toContain("授权内可以分工");
    expect(recipe).toContain("子代理权限严格不超过当前主管");
    expect(recipe).toContain("严禁未经用户/老板授权擅自开启新任务");
  });

  it("开场白双开关全 4 种组合、切对话不串、第2轮不重注、已发出不可假撤回、首轮失败可重试、普通交接 bootstrap 与工具速查解耦", async () => {
    // 启动真实本地 gateway（带 syn-hub），验证 toolCheatSheet 在开场白双关时仍照常注入
    const gwDir = makeTempDir("syn-w2c-gw-");
    const gwConfig = path.join(gwDir, "config");
    const gwLenny = path.join(gwDir, "lenny");
    const gwState = path.join(gwDir, "state");
    fs.mkdirSync(path.join(gwLenny, "mcp/services"), { recursive: true });
    fs.mkdirSync(gwConfig, { recursive: true });
    fs.writeFileSync(path.join(gwConfig, "providers.json"), JSON.stringify({ providers: [], groups: [] }));
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      dataDir: gwDir,
      configHome: gwConfig,
      lennyHome: gwLenny,
      stateDir: gwState,
    });
    onTestFinished(() => gw.close());
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
    vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);

    const f = await fixture();
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    seedOpeningKbDocs(kbDir);
    const projectDir = makeTempDir("syn-w2c-opening-proj-");
    seedProjectPlan(projectDir);
    const project = await f.client.createProject({ name: "开场白验证项目", cwd: projectDir });

    const allPrompts = () =>
      f
        .calls()
        .filter((c) => c.method === "session/prompt")
        .map((c) => String(c.params.prompt[0].text));

    // 1. 全 4 种组合真实首轮 wire prompt 核对 + 切对话不串
    const tBothOn = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "双开",
      openingDocs: { whoamiEnabled: true, agentsMdEnabled: true },
    });
    const tWhoamiOnly = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "仅画像",
      openingDocs: { whoamiEnabled: true, agentsMdEnabled: false },
    });
    const tAgentsOnly = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "仅AGENTS",
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: true },
    });
    const tBothOff = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "双关",
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: false },
    });

    // 切对话不串：并发创建并互改开关前先确认各自状态互不串染
    const [sOn, sWho, sAg, sOff] = await Promise.all([
      f.client.getThreadContextState(tBothOn.threadId),
      f.client.getThreadContextState(tWhoamiOnly.threadId),
      f.client.getThreadContextState(tAgentsOnly.threadId),
      f.client.getThreadContextState(tBothOff.threadId),
    ]);
    expect({ w: sOn.whoami?.enabled, a: sOn.agentsMd?.enabled }).toEqual({ w: true, a: true });
    expect({ w: sWho.whoami?.enabled, a: sWho.agentsMd?.enabled }).toEqual({ w: true, a: false });
    expect({ w: sAg.whoami?.enabled, a: sAg.agentsMd?.enabled }).toEqual({ w: false, a: true });
    expect({ w: sOff.whoami?.enabled, a: sOff.agentsMd?.enabled }).toEqual({ w: false, a: false });

    const runAndGrab = async (threadId: string, text: string) => {
      const before = allPrompts().length;
      await f.message(threadId, text);
      await f.done(threadId);
      const after = allPrompts();
      expect(after.length).toBe(before + 1);
      return after.at(-1)!;
    };

    const pBothOn = await runAndGrab(tBothOn.threadId, "组合双开首句");
    expect(pBothOn).toContain(WHOAMI_SENTINEL);
    expect(pBothOn).toContain(AGENTS_MD_SENTINEL);
    expect(pBothOn).toContain("[全局协作约定 · AGENTS.md]");
    expect(pBothOn).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(pBothOn).toContain("[Syn 项目计划索引");

    const pWhoamiOnly = await runAndGrab(tWhoamiOnly.threadId, "组合仅画像首句");
    expect(pWhoamiOnly).toContain(WHOAMI_SENTINEL);
    expect(pWhoamiOnly).not.toContain(AGENTS_MD_SENTINEL);
    expect(pWhoamiOnly).toContain("## Syn 已就绪工具与外部 MCP 速查卡");

    const pAgentsOnly = await runAndGrab(tAgentsOnly.threadId, "组合仅AGENTS首句");
    expect(pAgentsOnly).not.toContain(WHOAMI_SENTINEL);
    expect(pAgentsOnly).toContain(AGENTS_MD_SENTINEL);
    expect(pAgentsOnly).toContain("## Syn 已就绪工具与外部 MCP 速查卡");

    const pBothOff = await runAndGrab(tBothOff.threadId, "组合双关首句");
    expect(pBothOff).not.toContain(WHOAMI_SENTINEL);
    expect(pBothOff).not.toContain(AGENTS_MD_SENTINEL);
    // 工具速查卡与开场白双开关解耦：双关时工具速查卡照常注入
    expect(pBothOff).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
    expect(pBothOff).toContain("组合双关首句");

    // 2. 第 2 轮绝不重复注入（包括开场白与工具速查卡）
    const pBothOnTurn2 = await runAndGrab(tBothOn.threadId, "双开第二轮纯文本");
    expect(pBothOnTurn2).toBe("双开第二轮纯文本");
    const pBothOffTurn2 = await runAndGrab(tBothOff.threadId, "双关第二轮纯文本");
    expect(pBothOffTurn2).toBe("双关第二轮纯文本");

    // 3. 已发出不可假撤回：PATCH 关闭开关返回真实已带入态
    const afterAttemptRevoke = await f.client.setThreadContextEnabled(tBothOn.threadId, {
      enabled: false,
      whoamiEnabled: false,
      agentsMdEnabled: false,
    });
    expect(afterAttemptRevoke.firstTurnSent).toBe(true);
    expect(afterAttemptRevoke.whoami?.applied).toBe(true);
    expect(afterAttemptRevoke.agentsMd?.applied).toBe(true);

    // 4. 首轮发送前失败可重试：mock 遇到 reject-bootstrap 返回 JSON-RPC -32000（无 turn activity），开场白不提前标 applied，重试时仍真实注入
    const tRetry = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "首轮失败重试",
      openingDocs: { whoamiEnabled: true, agentsMdEnabled: true },
    });
    await f.message(tRetry.threadId, "reject-bootstrap");
    await expect
      .poll(async () => (await f.client.getThreadDetail(tRetry.threadId)).thread.status)
      .toBe("error");
    const stateAfterFail = await f.client.getThreadContextState(tRetry.threadId);
    expect(stateAfterFail.whoami?.applied).toBe(false);
    expect(stateAfterFail.agentsMd?.applied).toBe(false);

    const pRetryOk = await runAndGrab(tRetry.threadId, "重试成功首句");
    expect(pRetryOk).toContain(WHOAMI_SENTINEL);
    expect(pRetryOk).toContain(AGENTS_MD_SENTINEL);
    const stateAfterRetry = await f.client.getThreadContextState(tRetry.threadId);
    expect(stateAfterRetry.whoami?.applied).toBe(true);
    expect(stateAfterRetry.agentsMd?.applied).toBe(true);

    // 5. 普通交接带 bootstrapContext 即使双关开场白也照常注入
    const handoffChild = await f.client.handoffThread(tBothOn.threadId, {
      agentId: "mock",
      note: "交接备注：继续做下半场",
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: false },
    });
    const pHandoff = await runAndGrab(handoffChild.threadId, "接棒后首句");
    expect(pHandoff).toContain("交接备注：继续做下半场");
    expect(pHandoff).toContain("组合双开首句");
    expect(pHandoff).not.toContain(WHOAMI_SENTINEL);
    expect(pHandoff).not.toContain(AGENTS_MD_SENTINEL);
    expect(pHandoff).toContain("## Syn 已就绪工具与外部 MCP 速查卡");
  }, 45_000);

  it("覆盖 6 类会话并保留 Harness 开场索引对讨论组 / 子代理 / 定时任务的既有排除", async () => {
    const f = await fixture();
    const kbDir = path.join(f.dataDir, "kb-sandbox");
    seedOpeningKbDocs(kbDir);
    const projectDir = makeTempDir("syn-w2c-6types-proj-");
    seedProjectPlan(projectDir);
    const project = await f.client.createProject({ name: "六类会话验证项目", cwd: projectDir });

    const allPrompts = () =>
      f
        .calls()
        .filter((c) => c.method === "session/prompt")
        .map((c) => String(c.params.prompt[0].text));

    const sendAndCapture = async (threadId: string, text: string) => {
      const before = allPrompts().length;
      await f.message(threadId, text);
      await f.done(threadId);
      return allPrompts().slice(before);
    };

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：普通对话默认开场白双关（whoamiEnabled/agentsMdEnabled = false），仍保留 Harness 索引
    const normalThread = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "普通" });
    const [pNormal] = await sendAndCapture(normalThread.threadId, "普通对话首句");
    expect(pNormal).not.toContain(WHOAMI_SENTINEL);
    expect(pNormal).not.toContain(AGENTS_MD_SENTINEL);
    expect(pNormal).toContain("[Syn 项目计划索引");

    // 类型 2：交接对话 -> 有开场白 + 有 Harness 索引
    const handoffThread = await f.client.handoffThread(normalThread.threadId, {
      agentId: "mock",
      openingDocs: { whoamiEnabled: true, agentsMdEnabled: true },
    });
    const [pHandoff] = await sendAndCapture(handoffThread.threadId, "交接对话首句");
    expect(pHandoff).toContain(WHOAMI_SENTINEL);
    expect(pHandoff).toContain(AGENTS_MD_SENTINEL);
    expect(pHandoff).toContain("[Syn 项目计划索引");

    // 类型 3：助手（持久化项目 Bot）-> 支持自定义开场白开关 + 有 Harness 索引
    const bot = await f.client.createBot({
      name: "开场白测试助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const beforeBot = allPrompts().length;
    const botResp = await f.client.sendBotMessage(bot.botId, {
      requestId: randomUUID(),
      text: "助手首句",
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: true },
    });
    await f.done(botResp.thread.threadId);
    const pBot = allPrompts().slice(beforeBot)[0];
    expect(pBot).not.toContain(WHOAMI_SENTINEL);
    expect(pBot).toContain(AGENTS_MD_SENTINEL);
    expect(pBot).toContain("[Syn 项目计划索引");

    // 类型 4：讨论组（originKind: "room"）-> 走房间真实创建与运行，排除 Harness 开场索引
    const createdRoom = await f.client.request(
      "/api/rooms",
      z.object({ roomId: z.string(), members: z.array(z.object({ memberId: z.string() })) }),
      {
        method: "POST",
        body: JSON.stringify({
          title: "六类会话讨论组",
          mode: "blind",
          targetProjectId: project.projectId,
          members: [
            { memberId: "m1", label: "评审甲", entryId: "mock", enabled: true },
            { memberId: "m2", label: "评审乙", entryId: "mock", enabled: true },
          ],
        }),
      },
    );
    const beforeRoom = allPrompts().length;
    await f.client.request(`/api/rooms/${encodeURIComponent(createdRoom.roomId)}/blind`, z.unknown(), {
      method: "POST",
      body: JSON.stringify({ prompt: "讨论组首轮提问" }),
    });
    await expect
      .poll(() => allPrompts().length, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(beforeRoom + 2);
    const roomPrompts = allPrompts().slice(beforeRoom);
    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：讨论组新建线程默认开场白双关，且继续排除 Harness 开场索引
    for (const rp of roomPrompts) {
      expect(rp).not.toContain(WHOAMI_SENTINEL);
      expect(rp).not.toContain(AGENTS_MD_SENTINEL);
      expect(rp).not.toContain("[Syn 项目计划索引");
    }

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：子代理默认开场白双关且排除 Harness 索引；显式开启 openingDocs 时仍注入开场白并排除 Harness 索引
    const subagentThread = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "子代理任务",
      parentThreadId: normalThread.threadId,
    });
    const [pSub] = await sendAndCapture(subagentThread.threadId, "子代理执行");
    expect(pSub).not.toContain(WHOAMI_SENTINEL);
    expect(pSub).not.toContain(AGENTS_MD_SENTINEL);
    expect(pSub).not.toContain("[Syn 项目计划索引");

    const subagentExplicitOn = await f.client.createThread({
      projectId: project.projectId,
      entryId: "mock",
      title: "子代理显式开场白",
      parentThreadId: normalThread.threadId,
      openingDocs: { whoamiEnabled: true, agentsMdEnabled: true },
    });
    const subOnPrompts = await sendAndCapture(subagentExplicitOn.threadId, "子代理显式开启执行");
    // v0.3.28 W2-1: preceding subagent settlement may concurrently emit a parent wakeup turn; select the prompt for this subagent turn.
    const pSubOn = subOnPrompts.find((p) => p.includes("子代理显式开启执行")) ?? subOnPrompts[0]!;
    expect(pSubOn).toContain(WHOAMI_SENTINEL);
    expect(pSubOn).toContain(AGENTS_MD_SENTINEL);
    expect(pSubOn).not.toContain("[Syn 项目计划索引");

    // 旧预期 → 新预期（2026-12-17 第三波第 2 批拍板）：自动任务默认开场白双关，且继续排除 Harness 开场索引
    const sched = await f.client.createSchedule({
      name: "开场白定时巡检",
      projectId: project.projectId,
      entryId: "mock",
      cron: "0 9 * * *",
      prompt: "定时巡检任务执行",
      enabled: true,
    });
    const beforeSched = allPrompts().length;
    const schedThread = await f.client.runSchedule(sched.scheduleId);
    await f.done(schedThread.threadId);
    const pSched = allPrompts().slice(beforeSched)[0];
    expect(pSched).not.toContain(WHOAMI_SENTINEL);
    expect(pSched).not.toContain(AGENTS_MD_SENTINEL);
    expect(pSched).not.toContain("[Syn 项目计划索引");
  }, 45_000);

  it("prepareIsolatedCodexHome 与 applyCodexHomeIsolationEnv 排除全局 AGENTS*.md、保留 auth.json 与项目 <cwd>/AGENTS.md", () => {
    const root = makeTempDir("syn-w2c-codex-iso-");
    const dataDir = path.join(root, "data");
    const sourceCodexHome = path.join(root, "source-codex");
    const projectCwd = path.join(root, "my-project");
    fs.mkdirSync(path.join(sourceCodexHome, "skills", "demo"), { recursive: true });
    fs.mkdirSync(projectCwd, { recursive: true });

    fs.writeFileSync(path.join(sourceCodexHome, "AGENTS.md"), "全局私人口味，必须隔离", "utf8");
    fs.writeFileSync(path.join(sourceCodexHome, "AGENTS.override.md"), "全局覆盖口味，必须隔离", "utf8");
    fs.writeFileSync(path.join(sourceCodexHome, "auth.json"), JSON.stringify({ token: "demo" }), "utf8");
    fs.writeFileSync(path.join(sourceCodexHome, "config.toml"), "model = 'gpt-6'\n", "utf8");
    fs.writeFileSync(path.join(sourceCodexHome, "skills", "demo", "SKILL.md"), "# demo", "utf8");
    fs.writeFileSync(path.join(projectCwd, "AGENTS.md"), "# 项目规范\n保留项目自身约定", "utf8");

    const isolated = prepareIsolatedCodexHome(dataDir, sourceCodexHome);
    expect(fs.existsSync(path.join(isolated, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(isolated, "AGENTS.override.md"))).toBe(false);
    expect(fs.existsSync(path.join(isolated, "auth.json"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(isolated, "auth.json"), "utf8"))).toEqual({ token: "demo" });
    expect(fs.existsSync(path.join(isolated, "config.toml"))).toBe(true);
    expect(fs.existsSync(path.join(isolated, "skills", "demo", "SKILL.md"))).toBe(true);
    // 项目目录自身 AGENTS.md 完好无损
    expect(fs.readFileSync(path.join(projectCwd, "AGENTS.md"), "utf8")).toContain("保留项目自身约定");

    // 即使有人手动往 isolated 目录塞入残留 AGENTS.md，再次调用也会清掉
    fs.writeFileSync(path.join(isolated, "AGENTS.md"), "stale", "utf8");
    prepareIsolatedCodexHome(dataDir, sourceCodexHome);
    expect(fs.existsSync(path.join(isolated, "AGENTS.md"))).toBe(false);

    // applyCodexHomeIsolationEnv 仅对 codex entry 生效，非 codex entry 原样返回
    const dummyThread = { threadId: "t1", projectId: "p1", entryId: "codex" } as never;
    const baseCaps = { loadSession: true, cancel: true, mcp: true, nativeCompact: false };
    const codexEnv = applyCodexHomeIsolationEnv(
      dataDir,
      dummyThread,
      { id: "codex", label: "Codex", command: "codex", args: [], installed: true, capabilities: baseCaps, models: [] },
      { CODEX_HOME: sourceCodexHome, PATH: "/usr/bin" },
    );
    expect(codexEnv?.CODEX_HOME).toBe(isolated);
    expect(codexEnv?.SYN_CODEX_SKIP_GLOBAL_AGENTS_MD).toBe("1");

    const claudeBase = { CODEX_HOME: sourceCodexHome };
    const claudeEnv = applyCodexHomeIsolationEnv(
      dataDir,
      dummyThread,
      { id: "claude", label: "Claude", command: "claude", args: [], installed: true, capabilities: baseCaps, models: [] },
      claudeBase,
    );
    expect(claudeEnv).toBe(claudeBase);
  });

  it("C2: mergeProjectAssistantRecipe 差异保留自定义（含无锚点旧模板）+ get_project_harness_plan 真接缝 + room_dispatch 分类/滚窗/交接/400拦截 + 持久化 Bot 交接与降级交接", async () => {
    const proj = { projectId: "p-alpha", name: "核心引擎", cwd: "/workspace/alpha" };

    // 1. mergeProjectAssistantRecipe：带锚点标准受管块（v1）升级并保留锚点前后本人自定义
    // R1-B09 契约升级：锚点内必须匹配已知标准 v1/v2 受管模板才自动升级，防止覆盖用户在锚点内手改的条款。
    const v2Section = buildProjectAssistantManagedSection(proj);
    const standardV1Body = [
      "- 角色标识：`[syn-role:project-assistant]`",
      "- 绑定项目：核心引擎（`p-alpha`）",
      "- 项目根目录：`/workspace/alpha`",
      "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；不主动打扰。",
      "- 记忆与交接：沿用现有 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接能力（仅整理自身会话）。",
      "",
      "## 严守边界（红线）",
      "1. **禁止主动派工（不主动派工）**：不得替用户向其他机器人、线程或远端节点下达开发/执行任务。",
      "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
      "3. **调查与证据纪律**：必须区分“普通对话 / 已归档对话 / 文件与测试实态 / 失败教训与被否决方案”；超过 500 字的用户消息必须按 `itemId` 调 `read_thread` 读完整原话与后续改口，严禁臆测。",
    ].join("\n");
    const oldAnchored = [
      "# 项目助手固定配方 · 核心引擎",
      "",
      "## 本人前置自定义",
      "- 永远优先中文回答。",
      "",
      "<!-- SYN-ASSISTANT-MANAGED:BEGIN (v1) -->",
      standardV1Body,
      PROJECT_ASSISTANT_MANAGED_END,
      "",
      "## 本人后置自定义",
      "- 每次汇报先给结论。",
    ].join("\n");
    const previewAnchored = previewProjectAssistantRecipeSync(oldAnchored, v2Section);
    expect(previewAnchored.changed).toBe(true);
    expect(previewAnchored.mode).toBe("managed_block");
    const mergedAnchored = mergeProjectAssistantRecipe(oldAnchored, v2Section);
    expect(mergedAnchored).toContain("## 本人前置自定义\n- 永远优先中文回答。");
    expect(mergedAnchored).toContain("## 本人后置自定义\n- 每次汇报先给结论。");
    expect(mergedAnchored).toContain("get_project_harness_plan");
    expect(mergedAnchored).not.toContain("## 严守边界（红线）");

    // R1-B09：锚点内手改或人工补充条款绝不覆盖
    const anchoredHandEdited = oldAnchored.replace(
      "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；不主动打扰。",
      "- 唤醒原则：仅在每日晨报取材或用户本人主动发消息时工作；周五下午额外汇总一次。",
    );
    const previewHandEdited = previewProjectAssistantRecipeSync(anchoredHandEdited, v2Section);
    expect(previewHandEdited.changed).toBe(false);
    expect(previewHandEdited.mode).toBe("preserved_unrecognized");
    expect(previewHandEdited.customPreserved).toBe(true);
    expect(previewHandEdited.mergedContent).toBe(anchoredHandEdited);

    // 无锚点旧 v1 模板升级并保留本人附加自定义段
    const legacyV1 = [
      "# 项目助手固定配方 · 核心引擎",
      "",
      standardV1Body,
      "",
      "## 老板手写补充",
      "- 上线前必须核对灰度开关。",
    ].join("\n");
    const previewLegacy = previewProjectAssistantRecipeSync(legacyV1, buildProjectAssistantRecipe(proj));
    expect(previewLegacy.changed).toBe(true);
    expect(previewLegacy.mode).toBe("legacy_template_upgraded");
    expect(previewLegacy.mergedContent).toContain("## 老板手写补充\n- 上线前必须核对灰度开关。");
    expect(previewLegacy.mergedContent).toContain(PROJECT_ASSISTANT_MANAGED_BEGIN);

    // R1-B09：旧 v1 模板在标准行末附带本人行末备注时严禁覆写，原样保留
    const legacyWithInlineComment = legacyV1.replace(
      "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。",
      "2. **禁止代写正式决定**：不得擅自修改《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板/授权结论。（本人备注：也不改周报.md）",
    );
    const previewInlineComment = previewProjectAssistantRecipeSync(
      legacyWithInlineComment,
      buildProjectAssistantRecipe(proj),
    );
    expect(previewInlineComment.changed).toBe(false);
    expect(previewInlineComment.mode).toBe("preserved_unrecognized");
    expect(previewInlineComment.customPreserved).toBe(true);
    expect(previewInlineComment.mergedContent).toBe(legacyWithInlineComment);

    // 无锚点且非 v1 模板的手写自定义：严禁覆写，原样保留
    const customFreeform = "# 我的专属项目助手\n- 角色标识：`[syn-role:project-assistant]`\n- 完全自由定制指令";
    const previewFreeform = previewProjectAssistantRecipeSync(customFreeform, v2Section);
    expect(previewFreeform.changed).toBe(false);
    expect(previewFreeform.mode).toBe("preserved_unrecognized");
    expect(previewFreeform.mergedContent).toBe(customFreeform);

    // syncProjectAssistantRecipeIfNeeded：并发修改检测不覆盖
    let currentRecipe = oldAnchored;
    let reads = 0;
    const syncSkipped = syncProjectAssistantRecipeIfNeeded({
      project: proj,
      botId: "b-1",
      getRecipe: () => ({ content: ++reads === 1 ? currentRecipe : currentRecipe + "\n- 并发新增" }),
      saveRecipe: (_id, next) => {
        currentRecipe = next;
      },
    });
    expect(syncSkipped.updated).toBe(false);
    expect(currentRecipe).toBe(oldAnchored);

    // 2. room_dispatch 分类、滚窗、交接保留与外部 HTTP 400 硬拦截
    const roomDispatchItem: TranscriptItem = {
      itemId: "item-rd-01",
      threadId: "t-proj",
      createdAt: "2026-12-16T08:00:00Z",
      type: "user",
      text: "[讨论组拍板派发] 仅执行已拍板项 A，待拍板项 B 保持只读。",
      creationSource: "room",
      createdBy: "room_dispatch",
    };
    const origin = classifyUserTranscriptItem(roomDispatchItem, { thread: { originKind: "bot" }, isLiveInboundTurn: true });
    expect(origin).toMatchObject({
      kind: "relayed",
      channel: "room",
      relaySource: "room_dispatch",
      canAuthorize: false,
    });
    const turns = lastTurns([
      roomDispatchItem,
      {
        itemId: "item-a-01",
        threadId: "t-proj",
        createdAt: "2026-12-16T08:01:00Z",
        type: "assistant",
        status: "completed",
        text: "已收到讨论组拍板派发，按已拍板项 A 执行。",
      },
    ]);
    expect(turns[0]).toContain("[讨论组拍板派发] (itemId: item-rd-01)");
    expect(turns[0]).toContain("仅执行已拍板项 A");

    const handoffRes = buildHandoffContext({
      thread: { threadId: "t-proj", title: "项目助手线程", entryId: "mock" } as never,
      projectName: "核心引擎",
      sourceLabel: "Mock",
      allItems: [roomDispatchItem],
      touchedFiles: [],
    });
    expect(handoffRes.contextText).toContain("[讨论组拍板派发] (itemId: item-rd-01)");
    expect(handoffRes.contextText).toContain("仅执行已拍板项 A");

    // 3. 降级交接 buildFallbackHandoff & lastTurns：超长消息末尾临时改口与 itemId 保留
    const longFiller = "背景描述段落。".repeat(320); // > 2200 chars
    const trailingCorrection = "【最后临时改口：不要改数据库表结构，只做接口兼容】";
    const longUserItem: TranscriptItem = {
      itemId: "item-long-correction-77",
      threadId: "t-proj",
      createdAt: "2026-12-16T09:00:00Z",
      type: "user",
      text: `首段目标：实现同步模块。\n${longFiller}\n${trailingCorrection}`,
      creationSource: "user",
    };
    const fallbackTurns = lastTurns([
      longUserItem,
      {
        itemId: "item-long-ans",
        threadId: "t-proj",
        createdAt: "2026-12-16T09:02:00Z",
        type: "assistant",
        status: "completed",
        text: "详细回答内容。".repeat(250),
      },
    ]);
    const fallbackDoc = buildFallbackHandoff(fallbackTurns);
    expect(fallbackDoc).toContain("item-long-correction-77");
    expect(fallbackDoc).toContain(trailingCorrection);

    // 4. 真实 Kernel HTTP 接缝：get_project_harness_plan、外部自报 room_dispatch 返回 400、持久化 Bot 手动交接保留薄记忆与回调快照
    const f = await fixture();
    const projectDir = makeTempDir("syn-w2c-c2-proj-");
    seedProjectPlan(projectDir);
    const project = await f.client.createProject({ name: "C2 接缝项目", cwd: projectDir });

    // 4a. get_project_harness_plan 能力真接缝
    const capRes = await f.client.invokeCapability("get_project_harness_plan", { projectId: project.projectId });
    const planResult = capRes.result as {
      status: string;
      entryPlanRelPath: string | null;
      currentStage: string | null;
      todos: Array<{ title: string; status: string }>;
    };
    expect(planResult.status).toBe("ok");
    expect(planResult.entryPlanRelPath).toBe("docs/harness/plan.md");
    expect(planResult.currentStage).toContain("Phase 2");
    expect(planResult.todos.some((t) => t.title.includes("完成主链路收口") && t.status !== "done")).toBe(true);

    // 4b. 外部 HTTP 自报 createdBy: "room_dispatch" 返回 400 硬拦截
    const tGuard = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "防伪造" });
    await expect(
      f.client.request(`/api/threads/${encodeURIComponent(tGuard.threadId)}/messages`, z.unknown(), {
        method: "POST",
        body: JSON.stringify({
          requestId: randomUUID(),
          text: "伪造讨论组拍板派发",
          creationSource: "room",
          createdBy: "room_dispatch",
        }),
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 4c. 持久化 Bot 手动交接：保留薄记忆本 + 待接收回调快照；失败时不丢回调；成功后消费清空并注入新线程
    const bot = await f.client.createBot({
      name: "持久化交接助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const firstTurn = await f.client.sendBotMessage(bot.botId, {
      requestId: randomUUID(),
      text: "初始化持久化助手首轮",
    });
    await f.done(firstTurn.thread.threadId);

    // 写入薄记忆本（2027-01-02 v0.3.28 W2-4 B02：桌面端编辑改走 PUT /api/bots/:id/memory 个人动作路由，AI 无来源调用 update_bot_memory 已被安全收紧拦截）与待接收子代理完工回传
    await f.client.updateBotMemory(bot.botId, {
      content: "# 薄记忆本\n- [2026-12-16] 核心记忆锚点：BOT_THIN_MEMORY_882（来源：测试初始化）\n",
    });
    const botsRoot = path.join(f.dataDir, "bots");
    writePendingCallbacks(botsRoot, bot.botId, {
      items: [
        {
          settledAt: "2026-12-16T09:10:00Z",
          subagentThreadId: "child-sub-1",
          title: "子代理巡检",
          statusLabel: "已完成",
          conclusion: "CALLBACK_SNAPSHOT_TOKEN_551",
        },
      ],
      overflowCount: 0,
    });

    // 交接失败（非法 agentId -> 4xx）绝不消耗/丢失 pending callbacks
    await expect(
      f.client.handoffThread(firstTurn.thread.threadId, {
        agentId: "nonexistent-agent-xyz",
        note: "应失败",
      }),
    ).rejects.toMatchObject({ status: expect.any(Number) });
    expect(readPendingCallbacks(botsRoot, bot.botId).items).toHaveLength(1);
    expect(readPendingCallbacks(botsRoot, bot.botId).items[0].conclusion).toBe("CALLBACK_SNAPSHOT_TOKEN_551");

    // 交接成功 -> 新线程消费并写入回传消息、清空 pending-callbacks.json，且首轮 prompt 带上薄记忆与回调快照
    const handed = await f.client.handoffThread(firstTurn.thread.threadId, {
      agentId: "mock",
      note: "交接给新线程继续",
    });
    expect(readPendingCallbacks(botsRoot, bot.botId).items).toHaveLength(0);
    const childDetail = await f.client.getThreadDetail(handed.threadId);
    expect(
      childDetail.items.some(
        (it) => it.type === "assistant" && it.text.includes("[子代理完工回传]") && it.text.includes("CALLBACK_SNAPSHOT_TOKEN_551"),
      ),
    ).toBe(true);

    const promptsBefore = f.calls().filter((c) => c.method === "session/prompt").length;
    await f.message(handed.threadId, "接手后开工");
    await f.done(handed.threadId);
    const childPrompt = f
      .calls()
      .filter((c) => c.method === "session/prompt")
      .slice(promptsBefore)[0]
      .params.prompt[0].text as string;
    expect(childPrompt).toContain("BOT_THIN_MEMORY_882");
    expect(childPrompt).toContain("CALLBACK_SNAPSHOT_TOKEN_551");
  }, 45_000);

  it("R1-B05: Codex 隔离失败含 AGENTS.md 明确抛错不回退 + switch-lenny-entries.mjs 识别旧补丁触发升级", () => {
    const root = makeTempDir("syn-w2c-b05-");
    const sourceCodexHome = path.join(root, "source-codex");
    fs.mkdirSync(sourceCodexHome, { recursive: true });
    fs.writeFileSync(path.join(sourceCodexHome, "AGENTS.md"), "# 宿主机全局约束\n", "utf8");
    // 故意把 dataDir 指向普通文件，触发 prepareIsolatedCodexHome 创建目录失败（ENOTDIR）
    const blockingFileAsDataDir = path.join(root, "not-a-directory");
    fs.writeFileSync(blockingFileAsDataDir, "blocker", "utf8");

    const dummyThread = {
      threadId: "t-b05",
      projectId: "p-b05",
      entryId: "codex",
      originKind: "chat" as const,
      queuedCount: 0,
      title: "Codex B05",
      status: "idle" as const,
      archived: false,
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      lastActivityAt: "2026-12-16T00:00:00Z",
    };
    const codexEntry = {
      id: "codex",
      label: "Codex",
      command: "codex",
      args: [],
      installed: true,
      capabilities: {
        nativeCompact: false,
        mcp: true,
        loadSession: true,
        cancel: true,
      },
      models: [],
    };
    expect(() =>
      applyCodexHomeIsolationEnv(blockingFileAsDataDir, dummyThread, codexEntry, { CODEX_HOME: sourceCodexHome }),
    ).toThrow(/隔离失败|AGENTS\.md/);
    try {
      applyCodexHomeIsolationEnv(blockingFileAsDataDir, dummyThread, codexEntry, { CODEX_HOME: sourceCodexHome });
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CODEX_ISOLATION_FAILED");
    }

    // 2. switch-lenny-entries.mjs 对缺 SYN_CODEX_SKIP_GLOBAL_AGENTS_MD 的已切换 syn 旧补丁触发升级
    const lennyHome = path.join(root, "lenny-home");
    const configHome = path.join(root, "lenny-config");
    const stubBin = path.join(root, "stub-bin");
    fs.mkdirSync(stubBin, { recursive: true });
    const pgrepStub = path.join(stubBin, "pgrep");
    fs.writeFileSync(pgrepStub, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    for (const dir of ["official-codex", "official-agy", "plugins"]) {
      fs.mkdirSync(path.join(configHome, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(configHome, "providers.json"), "{}", "utf8");

    const codexRel = "scripts/start_codex.py";
    const codexFile = path.join(lennyHome, codexRel);
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    const origCodex = syntheticLenny[codexRel];
    fs.writeFileSync(codexFile, origCodex, { mode: 0o644 });

    // 先切换到 syn 模式建立合法 backup manifest，再把磁盘文件与 manifest.syn 改写为不含 SYN_CODEX_SKIP_GLOBAL_AGENTS_MD 的旧 syn 补丁
    const runSwitch = (args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "scripts/switch-lenny-entries.mjs",
            "--mode",
            "syn",
            "--lenny-home",
            lennyHome,
            "--gateway-url",
            "http://127.0.0.1:14660",
            "--config-home",
            configHome,
            "--entries",
            "codex",
            ...args,
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: root,
              USERPROFILE: root,
              PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          },
        ),
      );

    // 写入 codex entry 组需要的其余文件（codex-acp, bin/codex）
    for (const rel of ["bin/codex-acp", "bin/codex"]) {
      const target = path.join(lennyHome, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, syntheticLenny[rel], { mode: 0o755 });
    }
    runSwitch([]);
    const backupDir = path.join(lennyHome, ".syn-entry-backup-v2");
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      entries: Array<{ file: string; original: string; mode: number; syn: string }>;
    };
    const oldSynContent = "# Syn gateway cutover v1 (legacy without AGENTS guard)\n" + origCodex;
    fs.writeFileSync(codexFile, oldSynContent, { mode: 0o644 });
    const entryRec = manifest.entries.find((e) => e.file === codexRel)!;
    entryRec.syn = createHash("sha256").update(oldSynContent).digest("hex");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

    const dryRunRes = runSwitch(["--dry-run"]) as { mode: string; upgradeNeeded?: string[] };
    expect(dryRunRes.mode).toBe("syn");
    expect(dryRunRes.upgradeNeeded).toContain(codexRel);

    runSwitch([]);
    expect(fs.readFileSync(codexFile, "utf8")).toContain("SYN_CODEX_SKIP_GLOBAL_AGENTS_MD");
  });

  it("R1-B06/B07/B08/B10: attempted 防盲重注 + Bot 复用空线程应用 openingDocs + room_dispatch 队列禁 edit 放行 remove + Bot 手动交接回传去重与清空失败幂等重试", async () => {
    const kbDir = makeTempDir("syn-w2c-r1-kb-");
    seedOpeningKbDocs(kbDir);
    const f = await fixture({ kbDir });
    const project = await f.client.createProject({ name: "R1 核心接缝", cwd: f.root });

    // --- B06: 首轮发送前落 attempted: true；传输中断保留 attempted: true, applied: false，重试绝不盲重注 ---
    expect(isExplicitPreModelPromptRejection({ code: -32600, message: "Invalid Request" })).toBe(true);
    expect(isExplicitPreModelPromptRejection(Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }))).toBe(false);
    expect(isExplicitPreModelPromptRejection(Object.assign(new Error("process-exit"), { code: "process-exit" }))).toBe(
      false,
    );

    const isolatedData = makeTempDir("syn-w2c-b06-meta-");
    const metaB06 = new ConversationMeta(isolatedData);
    const memB06 = new MarkdownStore(isolatedData, kbDir);
    const fakeThreadB06 = {
      threadId: "t-b06-drop",
      projectId: project.projectId,
      entryId: "mock",
      originKind: "chat" as const,
      queuedCount: 0,
      title: "B06 中断态",
      status: "idle" as const,
      archived: false,
      createdAt: "2026-12-16T00:00:00Z",
      updatedAt: "2026-12-16T00:00:00Z",
      lastActivityAt: "2026-12-16T00:00:00Z",
    };
    metaB06.initializeThreadOpeningDocs(fakeThreadB06.threadId);
    const providerB06 = {
      getStartupContext: () => memB06.getStartupContext(),
      isThreadContextEnabled: (tid: string) => metaB06.getThreadOpeningDocs(tid).whoamiEnabled,
      isThreadContextApplied: (tid: string) => metaB06.getThreadOpeningDocs(tid).whoamiApplied,
      markThreadContextApplied: (tid: string) =>
        metaB06.markThreadOpeningDocsSent(tid, { whoami: true, agentsMd: false }),
      markOpeningDocsAttempted: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        metaB06.markThreadOpeningDocsAttempted(tid, sent),
      clearOpeningDocsAttempted: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        metaB06.clearThreadOpeningDocsAttempted(tid, sent),
      markOpeningDocsApplied: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        metaB06.markThreadOpeningDocsSent(tid, sent),
    };
    const tracker = createOpeningDocsTurnTracker(
      { getStartupContextProvider: () => providerB06 as never },
      fakeThreadB06.threadId,
      { whoami: true, agentsMd: true },
    );
    tracker.markAttempted();
    // 模拟传输中断（非显式前模型拒绝）：保留 attempted: true, applied: false，不盲目重注
    const afterDrop = metaB06.getThreadOpeningDocs(fakeThreadB06.threadId);
    expect(afterDrop.whoamiAttempted).toBe(true);
    expect(afterDrop.whoamiApplied).toBe(false);
    expect(afterDrop.agentsMdAttempted).toBe(true);
    expect(afterDrop.agentsMdApplied).toBe(false);
    const resolvedRetry = resolveOpeningDocsPromptBlocks({
      thread: fakeThreadB06,
      meta: metaB06,
      memory: memB06,
    });
    expect(resolvedRetry.blocks).toHaveLength(0);
    expect(resolvedRetry.sent).toEqual({ whoami: false, agentsMd: false });
    // 真实 HTTP 验证：向正在传输中的首轮（attempted 态）发起 PATCH 不得假切换
    const tB06Http = await f.client.createThread({ projectId: project.projectId, entryId: "mock", title: "B06 HTTP 态" });
    await f.restart(() => {
      const diskMeta = new ConversationMeta(f.dataDir);
      diskMeta.initializeThreadOpeningDocs(tB06Http.threadId);
      diskMeta.markThreadOpeningDocsAttempted(tB06Http.threadId, { whoami: true, agentsMd: true });
    });
    const stateAfterDrop = await f.client.getThreadContextState(tB06Http.threadId);
    expect(stateAfterDrop.whoami?.attempted).toBe(true);
    expect(stateAfterDrop.whoami?.applied).toBe(false);
    expect(stateAfterDrop.agentsMd?.attempted).toBe(true);
    expect(stateAfterDrop.agentsMd?.applied).toBe(false);
    expect(stateAfterDrop.firstTurnSent).toBe(true);
    const attemptedPatch = await f.client.setThreadContextEnabled(tB06Http.threadId, {
      whoamiEnabled: false,
      agentsMdEnabled: false,
    });
    expect(attemptedPatch.whoami?.attempted).toBe(true);
    expect(attemptedPatch.whoami?.applied).toBe(false);

    // --- B07: Bot 复用未发过首句的空线程时，应用本次 sendBotMessage 传入的 openingDocs ---
    const botB07 = await f.client.createBot({
      name: "B07 复用空线程助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const seedTurn = await f.client.sendBotMessage(botB07.botId, {
      requestId: randomUUID(),
      text: "初始化前置会话",
    });
    await f.done(seedTurn.thread.threadId);
    // 手动交接（autoSendFirstMessage: false）产出该持久化 Bot 的全新未触碰空活跃线程
    const emptyActive = await f.client.handoffThread(seedTurn.thread.threadId, {
      agentId: "mock",
      note: "等待首句",
      autoSendFirstMessage: false,
    });
    const promptsBeforeB07 = f.calls().filter((c) => c.method === "session/prompt").length;
    const reuseRes = await f.client.sendBotMessage(botB07.botId, {
      requestId: randomUUID(),
      text: "复用空线程首句",
      openingDocs: { whoamiEnabled: false, agentsMdEnabled: true },
    });
    expect(reuseRes.thread.threadId).toBe(emptyActive.threadId);
    await f.done(emptyActive.threadId);
    const b07Prompt = f
      .calls()
      .filter((c) => c.method === "session/prompt")
      .slice(promptsBeforeB07)[0]
      .params.prompt[0].text as string;
    expect(b07Prompt).not.toContain(WHOAMI_SENTINEL);
    expect(b07Prompt).toContain(AGENTS_MD_SENTINEL);

    // --- B08: 讨论组正式派发（真实 export-conclusion 接缝）入队后 mutate_queue(edit) 返回 403，remove 正常放行 ---
    const projB08 = await f.client.createProject({ name: "B08 讨论组队列项目", cwd: f.root });
    const botB08 = await f.client.createBot({
      name: "B08 项目主管",
      projectId: projB08.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
      recipeContent: `${PROJECT_ASSISTANT_RECIPE_MARKER}\n负责 B08 队列保护测试。`,
    });
    const room = await f.client.request("/api/rooms", DiscussionRoomSchema, {
      method: "POST",
      body: JSON.stringify({
        title: "B08 派发队列保护讨论组",
        mode: "blind",
        stewardEnabled: true,
        targetProjectId: projB08.projectId,
        members: [
          { memberId: "m1", label: "甲", entryId: "mock" },
          { memberId: "m2", label: "乙", entryId: "mock" },
        ],
      }),
    });
    const r1 = await f.client.request(`/api/rooms/${room.roomId}/blind`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ prompt: "拍板执行项" }),
    });
    // 旧预期（默认自动总结）→ 新预期（默认关，仅开关开启且手动 @AI大管家 或显式总结时触发）
    expect(r1.room.messages.filter((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)).toHaveLength(0);
    const s1 = await f.client.request(`/api/rooms/${room.roomId}/summarize`, RoomRoundResponseSchema, {
      method: "POST",
      body: JSON.stringify({ roundId: r1.roundId }),
    });
    const sum1 = s1.room.messages.findLast((m) => m.kind === "steward_summary" && m.roundId === r1.roundId)!;
    await f.client.request(`/api/rooms/${room.roomId}/approve`, z.object({ ok: z.literal(true) }), {
      method: "POST",
      body: JSON.stringify({
        roundId: r1.roundId,
        summaryMessageId: sum1.messageId,
        summaryHash: sum1.summaryHash ?? computeRoomSummaryHash(sum1),
        approveAll: true,
      }),
    });

    // 发送 "segments" 使主管线程保持 running，再走真实 export-conclusion 入队
    const holdRes = await f.client.sendBotMessage(botB08.botId, {
      requestId: randomUUID(),
      text: "segments",
    });
    const busyTid = holdRes.thread.threadId;
    await expect
      .poll(async () => (await f.client.getThreadDetail(busyTid)).thread.status, { interval: 15 })
      .toBe("running");

    const roomDispatchReqId = randomUUID();
    const exported = await f.client.request(
      `/api/rooms/${room.roomId}/export-conclusion`,
      ExportRoomConclusionResponseSchema,
      {
        method: "POST",
        body: JSON.stringify({
          targetProjectId: projB08.projectId,
          roundId: r1.roundId,
          mode: "dispatch_supervisor",
          dispatchId: roomDispatchReqId,
          sections: { approved: ["严格只做已拍板项"], pending: [], suggestions: [] },
        }),
      },
    );
    expect(exported.exportReceipt.dispatchStatus).toBe("queued");

    try {
      // edit 必须被 403 硬拒
      await expect(
        f.client.request(`/api/threads/${encodeURIComponent(busyTid)}/queue`, z.unknown(), {
          method: "PATCH",
          body: JSON.stringify({ op: "edit", requestId: roomDispatchReqId, text: "试图篡改拍板正文" }),
        }),
      ).rejects.toMatchObject({ status: 403 });

      // remove 必须正常放行并移出队列
      const removed = (await f.client.request(`/api/threads/${encodeURIComponent(busyTid)}/queue`, z.unknown(), {
        method: "PATCH",
        body: JSON.stringify({ op: "remove", requestId: roomDispatchReqId }),
      })) as { queuedMessages: Array<{ requestId: string }> };
      expect(removed.queuedMessages.some((m) => m.requestId === roomDispatchReqId)).toBe(false);
    } finally {
      fs.writeFileSync(path.join(f.root, "finish"), "done", "utf8");
      await f.done(busyTid);
    }

    // --- B10: 持久化 Bot 手动交接保留已完成子代理回传、与 pendingCallbacks 去重、清空失败抛错、幂等重试补齐消费 ---
    const botB10 = await f.client.createBot({
      name: "B10 交接去重与重试助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const b10First = await f.client.sendBotMessage(botB10.botId, {
      requestId: randomUUID(),
      text: "启动 B10 助手",
    });
    await f.done(b10First.thread.threadId);

    const dupSettledAt = "2026-12-16T09:20:00Z";
    const botsRoot = path.join(f.dataDir, "bots");
    // 写入父线程已完成子代理回传（1 条独有 + 1 条与 pendingCallbacks 重复）并重启内核加载真实落盘记录
    await f.restart(() => {
      const diskStore = new TranscriptStore(f.dataDir);
      diskStore.append({
        itemId: randomUUID(),
        threadId: b10First.thread.threadId,
        createdAt: "2026-12-16T09:15:00Z",
        type: "assistant",
        status: "completed",
        text: "[子代理完工回传] 「历史巡检」(已完成)：HISTORY_ONLY_CALLBACK_101",
        sourceOrigin: { machineId: project.machineId, projectId: project.projectId, threadId: "sub-hist-1" },
      });
      diskStore.append({
        itemId: randomUUID(),
        threadId: b10First.thread.threadId,
        createdAt: dupSettledAt,
        type: "assistant",
        status: "completed",
        text: "[子代理完工回传] 「重复巡检」(已完成)：DUP_CALLBACK_TOKEN_202",
        sourceOrigin: { machineId: project.machineId, projectId: project.projectId, threadId: "sub-dup-1" },
      });
      writePendingCallbacks(botsRoot, botB10.botId, {
        items: [
          {
            settledAt: dupSettledAt,
            subagentThreadId: "sub-dup-1",
            title: "重复巡检",
            statusLabel: "已完成",
            conclusion: "DUP_CALLBACK_TOKEN_202",
          },
          {
            settledAt: "2026-12-16T09:25:00Z",
            subagentThreadId: "sub-new-2",
            title: "新完工子代理",
            statusLabel: "已完成",
            conclusion: "PENDING_ONLY_CALLBACK_303",
          },
        ],
        overflowCount: 0,
      });
    });

    // 模拟清空 pending-callbacks.json 时发生真实磁盘错误 -> 交接接口必须抛错，绝不静默假绿
    const origRmSync = fs.rmSync.bind(fs);
    let injectedFail = false;
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
      if (!injectedFail && String(target).endsWith("pending-callbacks.json")) {
        injectedFail = true;
        throw new Error("EACCES: simulated pending-callbacks clear failure");
      }
      return origRmSync(target, opts);
    });

    const idemKey = `b10-handoff-${randomUUID()}`;
    try {
      await expect(
        f.client.handoffThread(
          b10First.thread.threadId,
          { agentId: "mock", note: "B10 交接" },
          undefined,
          idemKey,
        ),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      expect(injectedFail).toBe(true);
      // 失败后 pending-callbacks.json 仍保留在磁盘上
      expect(readPendingCallbacks(botsRoot, botB10.botId).items).toHaveLength(2);
    } finally {
      rmSpy.mockRestore();
      // 若底层磁盘异常触发 conversations 模块熔断降级，先恢复模块后再走幂等重试
      await f.client.recoverModule("conversations").catch(() => {});
    }

    // 幂等重试：使用同一 idempotencyKey 重新发起 -> 补齐消费并清空 pending-callbacks.json，且不重复建子线程
    const reconciledChild = await f.client.handoffThread(
      b10First.thread.threadId,
      { agentId: "mock", note: "B10 交接" },
      undefined,
      idemKey,
    );
    expect(readPendingCallbacks(botsRoot, botB10.botId).items).toHaveLength(0);

    // 验证新线程 bootstrap 与首轮 prompt：保留历史已完成回传 + pending 回传，且重复项去重只出现一次
    const promptsBeforeB10 = f.calls().filter((c) => c.method === "session/prompt").length;
    await f.message(reconciledChild.threadId, "检查去重后的交接上下文");
    await f.done(reconciledChild.threadId);
    const b10Prompt = f
      .calls()
      .filter((c) => c.method === "session/prompt")
      .slice(promptsBeforeB10)[0]
      .params.prompt[0].text as string;
    expect(b10Prompt).toContain("HISTORY_ONLY_CALLBACK_101");
    expect(b10Prompt).toContain("PENDING_ONLY_CALLBACK_303");
    const dupOccurrences = b10Prompt.split("DUP_CALLBACK_TOKEN_202").length - 1;
    expect(dupOccurrences).toBe(1);
  }, 60_000);

  it("R2-B06 & R2-B10: 429/404/401 解锁重试 vs -32603/500/503 保持 attempted 锁；同名同结论不同来源/时间回传保留 2 份；重试仅消费原批次不误吞新到达回传", async () => {
    // --- R2-B06: 精确区分可解锁显式前模型拒绝（429/404/401）与不确定投递态（-32603/500/503） ---
    expect(isExplicitPreModelPromptRejection({ status: 429, message: "Too Many Requests" })).toBe(true);
    expect(isExplicitPreModelPromptRejection({ status: 404, message: "Model Not Found" })).toBe(true);
    expect(isExplicitPreModelPromptRejection({ status: 401, message: "Unauthorized" })).toBe(true);
    expect(isExplicitPreModelPromptRejection({ code: -32603, message: "Internal error" })).toBe(false);
    expect(isExplicitPreModelPromptRejection({ status: 500, message: "Internal Server Error" })).toBe(false);
    expect(isExplicitPreModelPromptRejection({ status: 503, message: "Service Unavailable" })).toBe(false);

    const b06Data = makeTempDir("syn-w2c-r2b06-");
    const b06Kb = makeTempDir("syn-w2c-r2b06-kb-");
    seedOpeningKbDocs(b06Kb);
    const meta = new ConversationMeta(b06Data);
    const mem = new MarkdownStore(b06Data, b06Kb);
    const mkProvider = () => ({
      getStartupContext: () => mem.getStartupContext(),
      isThreadContextEnabled: (tid: string) => meta.getThreadOpeningDocs(tid).whoamiEnabled,
      isThreadContextApplied: (tid: string) => meta.getThreadOpeningDocs(tid).whoamiApplied,
      markThreadContextApplied: (tid: string) => meta.markThreadOpeningDocsSent(tid, { whoami: true, agentsMd: false }),
      markOpeningDocsAttempted: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        meta.markThreadOpeningDocsAttempted(tid, sent),
      clearOpeningDocsAttempted: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        meta.clearThreadOpeningDocsAttempted(tid, sent),
      markOpeningDocsApplied: (tid: string, sent: { whoami: boolean; agentsMd: boolean }) =>
        meta.markThreadOpeningDocsSent(tid, sent),
    });

    // 429 解锁 -> clearAttempted 后可重新注入
    meta.initializeThreadOpeningDocs("t-429");
    const tr429 = createOpeningDocsTurnTracker({ getStartupContextProvider: () => mkProvider() as never }, "t-429", {
      whoami: true,
      agentsMd: true,
    });
    tr429.markAttempted();
    if (isExplicitPreModelPromptRejection({ status: 429 })) tr429.clearAttempted();
    expect(meta.getThreadOpeningDocs("t-429")).toMatchObject({
      whoamiAttempted: false,
      whoamiApplied: false,
      agentsMdAttempted: false,
      agentsMdApplied: false,
    });

    // -32603 / 500 / 503 不解锁 -> 保持 attempted: true, applied: false
    for (const [tid, err] of [
      ["t-32603", { code: -32603 }],
      ["t-500", { status: 500 }],
      ["t-503", { status: 503 }],
    ] as const) {
      meta.initializeThreadOpeningDocs(tid);
      const tr = createOpeningDocsTurnTracker({ getStartupContextProvider: () => mkProvider() as never }, tid, {
        whoami: true,
        agentsMd: true,
      });
      tr.markAttempted();
      if (isExplicitPreModelPromptRejection(err)) tr.clearAttempted();
      expect(meta.getThreadOpeningDocs(tid)).toMatchObject({
        whoamiAttempted: true,
        whoamiApplied: false,
        agentsMdAttempted: true,
        agentsMdApplied: false,
      });
    }

    // --- R2-B10a: 两份同名同结论但不同来源/完成时间的子代理回传必须保留 2 份 ---
    const sameText = "[子代理完工回传] 「代码巡检」(已完成)：SAME_CONCLUSION_BODY_999";
    const twoDistinctCallbacks: TranscriptItem[] = [
      {
        itemId: "cb-a",
        threadId: "t-parent",
        createdAt: "2026-12-16T10:00:00Z",
        type: "assistant",
        status: "completed",
        text: sameText,
        sourceOrigin: { machineId: "m1", projectId: "p1", threadId: "sub-alpha" },
      },
      {
        itemId: "cb-b",
        threadId: "t-parent",
        createdAt: "2026-12-16T10:05:00Z",
        type: "assistant",
        status: "completed",
        text: sameText,
        sourceOrigin: { machineId: "m1", projectId: "p1", threadId: "sub-beta" },
      },
    ];
    const extracted = extractCompletedSubagentCallbacks(twoDistinctCallbacks, "t-parent");
    expect(extracted).toHaveLength(2);
    const merged = mergeSubagentCallbacksForHandoff({
      pendingState: { items: [], overflowCount: 0 },
      previousItems: twoDistinctCallbacks,
      parentThreadId: "t-parent",
    });
    expect(merged.historyCallbacks).toHaveLength(2);

    // --- R2-B10b: 幂等重试仅消费原批次，重试期间新到达的回传留在 pending-callbacks.json ---
    const f = await fixture();
    const project = await f.client.createProject({ name: "R2-B10 原批次隔离", cwd: f.root });
    const bot = await f.client.createBot({
      name: "B10 批次隔离助手",
      projectId: project.projectId,
      entryId: "mock",
      mode: "persistent",
      enabled: true,
    });
    const firstTurn = await f.client.sendBotMessage(bot.botId, {
      requestId: randomUUID(),
      text: "首轮",
    });
    await f.done(firstTurn.thread.threadId);

    const botsRoot = path.join(f.dataDir, "bots");
    writePendingCallbacks(botsRoot, bot.botId, {
      items: [
        {
          settledAt: "2026-12-16T10:10:00Z",
          subagentThreadId: "sub-orig-batch-1",
          title: "原批次子代理",
          statusLabel: "已完成",
          conclusion: "ORIG_BATCH_CALLBACK_111",
        },
      ],
      overflowCount: 0,
    });

    // 首次交接在清空 pending-callbacks.json 时模拟磁盘失败
    const origRmSync = fs.rmSync.bind(fs);
    let failOnce = false;
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
      if (!failOnce && String(target).endsWith("pending-callbacks.json")) {
        failOnce = true;
        throw new Error("EACCES: simulated clear fail for batch test");
      }
      return origRmSync(target, opts);
    });
    const idemKey = `r2-b10-batch-${randomUUID()}`;
    try {
      await expect(
        f.client.handoffThread(firstTurn.thread.threadId, { agentId: "mock", note: "交接" }, undefined, idemKey),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      expect(failOnce).toBe(true);
    } finally {
      rmSpy.mockRestore();
      await f.client.recoverModule("conversations").catch(() => {});
    }

    // 关键场景：在失败之后、幂等重试之前，一条新的子代理回传写入 pending-callbacks.json
    enqueuePendingCallback(botsRoot, bot.botId, {
      settledAt: "2026-12-16T10:12:00Z",
      subagentThreadId: "sub-arrived-later-2",
      title: "重试期间新到的子代理",
      statusLabel: "已完成",
      conclusion: "LATE_ARRIVAL_MUST_SURVIVE_222",
    });
    expect(readPendingCallbacks(botsRoot, bot.botId).items).toHaveLength(2);

    // 幂等重试：只消费原批次 sub-orig-batch-1，新到达的 sub-arrived-later-2 必须完好留在 pending-callbacks.json
    const child = await f.client.handoffThread(
      firstTurn.thread.threadId,
      { agentId: "mock", note: "交接" },
      undefined,
      idemKey,
    );
    const remaining = readPendingCallbacks(botsRoot, bot.botId);
    expect(remaining.items).toHaveLength(1);
    expect(remaining.items[0].subagentThreadId).toBe("sub-arrived-later-2");
    expect(remaining.items[0].conclusion).toBe("LATE_ARRIVAL_MUST_SURVIVE_222");

    // 确认子线程内仅写入了原批次，没有误吞新到的回传
    const childDetail = await f.client.getThreadDetail(child.threadId);
    expect(childDetail.items.some((i) => i.type === "assistant" && i.text.includes("ORIG_BATCH_CALLBACK_111"))).toBe(
      true,
    );
    expect(
      childDetail.items.some((i) => i.type === "assistant" && i.text.includes("LATE_ARRIVAL_MUST_SURVIVE_222")),
    ).toBe(false);
  }, 45_000);
});
