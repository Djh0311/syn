import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotManager } from "../src/kernel/botManager";
import { BotMemoryStore, registerBotMemoryCapabilities } from "../src/kernel/bots/botMemoryStore";
import { CapabilityRegistry } from "../src/kernel/capabilityRegistry";
import {
  BotCompactTracker,
  decideBotMaintenanceAction,
  readAgyCheckpointEvents,
} from "../src/kernel/bots/realCompactTracker";
import {
  buildProjectAssistantRecipe,
  mergeProjectAssistantRecipe,
  previewProjectAssistantRecipeSync,
} from "../src/kernel/bots/projectAssistantRecipe";
import type { AcpEntryDescriptor, BotRecord } from "../src/shared/protocol";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEntry(id: string, nativeCompact = true): AcpEntryDescriptor {
  return {
    id,
    name: id,
    installed: true,
    automationAllowed: true,
    capabilities: { nativeCompact, streaming: true, approval: true, cancel: true, resume: true },
    models: [{ modelId: "m-1", name: "m-1", contextWindow: 100_000 }],
    defaultModelId: "m-1",
  } as unknown as AcpEntryDescriptor;
}

describe("v0.3.28 W2-4: real cross-turn compact rollover, memory dual-check, and v4 recipe", () => {
  it("reads AGY CHECKPOINT status=DONE events deduplicated by (acpSessionId, step_index) and triggers cross-turn rollover even when ratio drops low", async () => {
    const dir = makeTempDir("syn-w24-agy-");
    const agyBrain = path.join(dir, "agy-brain");
    const acpSid = "sess-agy-001";
    const logDir = path.join(agyBrain, acpSid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, "transcript_full.jsonl");

    // First compaction occurs during a turn that later errors/times out.
    fs.writeFileSync(
      logFile,
      [
        JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-01T04:30:00Z" }),
        JSON.stringify({ step_index: 12, type: "CHECKPOINT", status: "PENDING", created_at: "2027-01-01T04:32:00Z" }),
        JSON.stringify({ step_index: 12, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-01T04:33:00Z" }),
        // Duplicate step_index must NOT double-count
        JSON.stringify({ step_index: 12, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-01T04:33:01Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    expect(readAgyCheckpointEvents(acpSid, { agyBrainRoots: [agyBrain] })).toHaveLength(1);

    const db = new IndexDb(dir);
    const bus = new EventBus(() => {});
    const store = new TranscriptStore(dir);
    const startThreadTurn = vi.fn(async () => ({ runId: randomUUID() }));
    const runNativeCompact = vi.fn(async () => ({ ok: true, afterUsed: 4_000, usageSize: 100_000 }));
    const manager = new BotManager(
      db,
      bus,
      store,
      dir,
      {
        machineId: "m-local",
        getEntry: (eid) => makeEntry(eid, true),
        pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
        isThreadBusy: () => false,
        startThreadTurn,
        enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
        archiveThread: async () => {},
        runNativeCompact,
        summarizeHandoff: async () => "交接摘要：已同步两次压缩状态",
      },
      { agyBrainRoots: [agyBrain] },
    );
    manager.initDefaults(false);
    const bot = manager.create({
      name: "永动助手",
      mode: "persistent",
      entryId: "agy",
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.4,
      postCompactRolloverRatio: 0.45,
      fallbackRolloverRatio: 0.45,
      recipeContent: "规则",
    });

    const first = await manager.sendMessage(bot.botId, { requestId: randomUUID(), text: "第一轮长任务" });
    const t1 = db.update(first.thread.threadId, { acpSessionId: acpSid, usageUsed: 4_000, usageSize: 100_000 });
    store.append({ itemId: randomUUID(), threadId: t1.threadId, createdAt: new Date().toISOString(), type: "user", text: "第一轮长任务" });

    // Turn 1 settles with error (timeout): must still backfill nativeCompactCount=1, must NOT rollover or revive.
    await manager.onThreadSettled(t1, "error");
    const afterTurn1 = manager.get(bot.botId);
    expect(afterTurn1.nativeCompactCount).toBe(1);
    expect(afterTurn1.activeThreadId).toBe(t1.threadId);
    expect(runNativeCompact).not.toHaveBeenCalled();

    // Turn 2: AGY auto-compacts a 2nd time mid-turn; usage drops to 4% (4,000 / 100,000).
    fs.appendFileSync(
      logFile,
      JSON.stringify({ step_index: 55, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-01T16:14:00Z" }) + "\n",
      "utf8",
    );
    // Simulate restart by creating a fresh BotManager reading persisted compact-tracking.json
    const manager2 = new BotManager(
      db,
      bus,
      store,
      dir,
      {
        machineId: "m-local",
        getEntry: (eid) => makeEntry(eid, true),
        pickDefaultEntry: () => ({ entryId: "agy", modelId: "m-1" }),
        isThreadBusy: () => false,
        startThreadTurn,
        enqueueThreadTurn: async () => ({ runId: randomUUID(), queued: true }),
        archiveThread: async () => {},
        runNativeCompact,
        summarizeHandoff: async () => "交接摘要：跨轮第2次压缩后换窗",
      },
      { agyBrainRoots: [agyBrain] },
    );
    const t1Low = db.update(t1.threadId, { usageUsed: 4_000, usageSize: 100_000 });
    await manager2.onThreadSettled(t1Low, "ok");

    const afterTurn2 = manager2.get(bot.botId);
    expect(afterTurn2.activeThreadId).not.toBe(t1.threadId);
    expect(afterTurn2.previousThreadId).toBe(t1.threadId);
    expect(afterTurn2.nativeCompactCount).toBe(0);
    expect(db.thread(t1.threadId).rolloverRetired).toBe(true);
    // Old window tracking cleared so new window starts cleanly at 0.
    expect(manager2.compactTracker.getThreadState(t1.threadId)).toBeUndefined();
  });

  it("prevents double-counting explicit /compact + late CHECKPOINT and handles non-AGY drop estimation with exclusions", () => {
    const dir = makeTempDir("syn-w24-tracker-");
    const agyBrain = path.join(dir, "agy-brain");
    const acpSid = "sess-agy-explicit";
    const logDir = path.join(agyBrain, acpSid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, "transcript_full.jsonl");
    fs.writeFileSync(logFile, "", "utf8");

    const tracker = new BotCompactTracker(path.join(dir, "bots"), { agyBrainRoots: [agyBrain] });
    const agyThread = {
      threadId: "t-agy",
      botId: "b-agy",
      entryId: "agy",
      acpSessionId: acpSid,
      modelId: "m-1",
      usageUsed: 42_000,
      usageSize: 100_000,
    };
    const agyBot = { botId: "b-agy", nativeCompactCount: 0, maxNativeCompacts: 1, compactTriggerRatio: 0.4 };

    // Explicit compact before CHECKPOINT flushes to disk -> count is 1.
    expect(tracker.recordExplicitCompact({ thread: agyThread, bot: agyBot, afterUsed: 10_000, usageSize: 100_000 })).toBe(1);
    // Late CHECKPOINT arrives for the same explicit compact -> reconciled, STILL 1 (not 2!).
    fs.appendFileSync(
      logFile,
      JSON.stringify({ step_index: 20, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-01T05:00:00Z" }) + "\n",
      "utf8",
    );
    expect(tracker.syncThreadCompactCount({ thread: agyThread, bot: agyBot })).toBe(1);

    // Non-AGY cliff drop detection vs exclusions (model switch / account switch / missing measurement)
    const codexThread = {
      threadId: "t-codex",
      botId: "b-codex",
      entryId: "codex",
      acpSessionId: "codex-1",
      modelId: "gpt-6.3",
      usageUsed: 45_000,
      usageSize: 100_000,
    };
    const codexBot = { botId: "b-codex", nativeCompactCount: 0, maxNativeCompacts: 1, compactTriggerRatio: 0.4 };
    expect(tracker.observeUsageSample({ thread: codexThread, bot: codexBot, used: 45_000, size: 100_000, modelId: "gpt-6.3", accountKey: "acct-1" })).toBe(0);
    // Model switch drops usage -> excluded (count remains 0).
    expect(tracker.observeUsageSample({ thread: codexThread, bot: codexBot, used: 5_000, size: 100_000, modelId: "gpt-6.2", accountKey: "acct-1" })).toBe(0);
    // Rise back to 46% on gpt-6.2, then genuine cliff drop to 8% on same model/account -> count becomes 1.
    expect(tracker.observeUsageSample({ thread: codexThread, bot: codexBot, used: 46_000, size: 100_000, modelId: "gpt-6.2", accountKey: "acct-1" })).toBe(0);
    expect(tracker.observeUsageSample({ thread: codexThread, bot: codexBot, used: 8_000, size: 100_000, modelId: "gpt-6.2", accountKey: "acct-1" })).toBe(1);

    // Decision rules check
    expect(
      decideBotMaintenanceAction({
        bot: { maxNativeCompacts: 1, compactTriggerRatio: 0.4 } as BotRecord,
        effectiveCompactCount: 2,
        ratio: 0.04,
        highWaterRolloverRatio: 0.45,
        canCompact: true,
      }),
    ).toEqual({ action: "rollover", reason: "real_compact_limit_exceeded" });
  });

  it("enforces memory pre-write/post-write dual-check, binds trusted botId, blocks projectId guessing, and preserves manual clear", async () => {
    const dir = makeTempDir("syn-w24-mem-");
    const db = new IndexDb(dir);
    const proj = db.createProject("m-1", "测试项目", dir, false);
    const botA = db.createBot({
      name: "项目助手 A",
      mode: "persistent",
      entryId: "agy",
      allowedCommands: [],
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.4,
      postCompactRolloverRatio: 0.45,
      fallbackRolloverRatio: 0.45,
      nativeCompactCount: 0,
      status: "idle",
      recipeFile: path.join(dir, "r-a.md"),
    });
    const botB = db.createBot({
      name: "项目助手 B",
      mode: "persistent",
      entryId: "agy",
      allowedCommands: [],
      maxNativeCompacts: 1,
      compactTriggerRatio: 0.4,
      postCompactRolloverRatio: 0.45,
      fallbackRolloverRatio: 0.45,
      nativeCompactCount: 0,
      status: "idle",
      recipeFile: path.join(dir, "r-b.md"),
    });
    const threadA = db.createThread(proj.projectId, "agy", "助手 A 主窗", null, {
      originKind: "bot",
      originId: botA.botId,
      botId: botA.botId,
    });
    db.updateBot(botA.botId, { activeThreadId: threadA.threadId });

    const memStore = new BotMemoryStore(dir);
    const definitions: import("../src/kernel/capabilityRegistry").CapabilityDefinition[] = [];
    registerBotMemoryCapabilities({ definitions, store: memStore, db });
    const registry = new CapabilityRegistry({ dataDir: dir });
    for (const def of definitions) registry.register(def);

    // 1. Valid write from botA to botA succeeds & passes post-write read-back verification.
    const validContent = "# 长期事实\n- 2027-01-02 确认主仓路径（来源：本人原话）\n";
    const okRes = await registry.invoke(
      "update_bot_memory",
      { botId: botA.botId, content: validContent },
      { caller: "mcp", originThreadId: threadA.threadId },
    );
    const okDoc = okRes.result as { content: string; updatedAt: string };
    expect(okDoc.content).toBe(validContent);

    // 2. Pre-write guard blocks content wrapped solely in legacy <!-- auto:idle-rollover --> tags, keeping good memory intact.
    await expect(
      registry.invoke(
        "update_bot_memory",
        {
          botId: botA.botId,
          content: "<!-- auto:idle-rollover -->\n- 2027-01-02 被包裹内容（来源：测试）\n<!-- /auto:idle-rollover -->",
          expectedUpdatedAt: okDoc.updatedAt,
        },
        { caller: "mcp", originThreadId: threadA.threadId },
      ),
    ).rejects.toThrow(/有效正文为空/);
    expect(memStore.readMemory(botA.botId).content).toBe(validContent);

    // 3. Cross-bot write from threadA to botB is blocked by trusted caller botId binding.
    await expect(
      registry.invoke(
        "update_bot_memory",
        { botId: botB.botId, content: validContent },
        { caller: "mcp", originThreadId: threadA.threadId },
      ),
    ).rejects.toThrow(/禁止写入其他目录/);

    // 4. Using projectId to guess bot memory directory is rejected.
    await expect(
      registry.invoke(
        "update_bot_memory",
        { botId: proj.projectId, content: validContent },
        { caller: "cli" },
      ),
    ).rejects.toThrow(/严禁用 projectId 猜记忆本目录/);

    // 5. AI non-desktop cannot silently clear non-empty memory, while desktop drawer explicit clear succeeds.
    await expect(
      registry.invoke(
        "update_bot_memory",
        { botId: botA.botId, content: "" },
        { caller: "mcp", originThreadId: threadA.threadId },
      ),
    ).rejects.toThrow(/禁止自动清空/);

    const cleared = await registry.invoke(
      "update_bot_memory",
      { botId: botA.botId, content: "" },
      { caller: "desktop", desktopUiAuthorized: true },
    );
    expect((cleared.result as { content: string; bytes: number }).bytes).toBe(0);
  });

  it("upgrades projectAssistantRecipe to v4 without obsolete 2h idle rollover text while preserving user prose", () => {
    const proj = { projectId: "p-v4", name: "灵境", cwd: "/tmp/lingjing" };
    const v4 = buildProjectAssistantRecipe(proj);
    expect(v4).toContain("SYN-ASSISTANT-MANAGED:BEGIN (v4)");
    expect(v4).not.toContain("2 小时空闲自动交接");
    expect(v4).toContain("子代理完工自动回传收口");
    expect(v4).toContain("无固定比例要求");

    const v3WithCustom = [
      "# 项目助手固定配方 · 灵境",
      "<!-- SYN-ASSISTANT-MANAGED:BEGIN (v3) -->",
      "- 角色标识：`[syn-role:project-assistant]`",
      `- 绑定项目：灵境（\`${proj.projectId}\`）`,
      `- 项目根目录：\`${proj.cwd}\``,
      "- 唤醒原则：仅在每日晨报取材、晨报拍板承接、讨论组正式拍板派发或用户本人主动发消息时工作；不主动打扰。",
      "- 记忆与交接：沿用 8 KiB 薄记忆本、自动压缩与 2 小时空闲自动交接（仅整理自身会话），只留结论、卡点与证据路径。",
      "",
      "## 项目助手专属职责",
      "1. **未授权禁止主动派工，授权内可以分工**：严禁未经用户/老板授权擅自开启新任务；授权内可拆解分工给子代理（子代理权限严格不超过当前主管）。",
      `2. **按需读项目计划与原话证据**：涉及当前计划、待办或最近交接时调用 \`get_project_harness_plan({ projectId: "${proj.projectId}" })\`，核查本人原话或长消息按 \`itemId\` 回读，不凭旧记忆猜进度。`,
      "3. **派发边界与禁止代写正式决定**：收到晨报拍板承接或讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板交办项；禁止代写正式决定（不代写知识库《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板结论）。",
      "4. 经 `invoke_capability` 按需调用 `propose_ai_idea`（仅极高价值、有硬证据且直击主业痛点，严禁自嗨）与 `kb_recall_cite`（定稿/成品真实采用主动召回的外部剪藏时回记一次引用，防 30 天误停推）。",
      "<!-- SYN-ASSISTANT-MANAGED:END -->",
      "",
      "## 老板手写补充",
      "- 严守项目自定义红线。",
    ].join("\n");

    const preview = previewProjectAssistantRecipeSync(v3WithCustom, v4);
    expect(preview.changed).toBe(true);
    expect(preview.mode).toBe("managed_block");
    const merged = mergeProjectAssistantRecipe(v3WithCustom, v4);
    expect(merged).toContain("SYN-ASSISTANT-MANAGED:BEGIN (v4)");
    expect(merged).not.toContain("2 小时空闲自动交接");
    expect(merged).toContain("跨项目主动沟通与核对");
    expect(merged).toContain("未获授权严禁替老板向其他项目派活开工");
    expect(merged).toContain("严守项目自定义红线。");

    // 11-line legacy v4 (without rule 5) upgrades cleanly to 12-line v4 while preserving user prose
    const legacyV4WithCustom = [
      "# 项目助手固定配方 · 灵境",
      "<!-- SYN-ASSISTANT-MANAGED:BEGIN (v4) -->",
      "- 角色标识：`[syn-role:project-assistant]`",
      `- 绑定项目：灵境（\`${proj.projectId}\`）`,
      `- 项目根目录：\`${proj.cwd}\``,
      "- 唤醒原则：在每日晨报取材、晨报拍板承接、讨论组正式拍板派发、子代理完工自动回传收口或用户本人主动发消息时工作；未授权不擅自开启新任务。",
      "- 记忆与交接：沿用 8 KiB 薄记忆本（通过 `update_bot_memory` 绑定自身 `botId` 仅记录带日期与来源的长期事实，建议 4–6 KiB）、真实压缩次数驱动自动换窗交接与 `done.md` 完工单（临时在跑进度进交接单，已完流水归 `done.md`）。",
      "",
      "## 项目助手专属职责",
      "1. **未授权禁止主动派工，授权内可以分工**：严禁未经用户/老板授权擅自开启新任务；授权内按实际任务类型灵活拆解并分工给子代理（无固定比例要求，子代理权限严格不超过当前主管）；需长期专项跟进时可提议新建常驻专家子代理，经老板确认后启用。",
      `2. **按需读项目计划与原话证据**：涉及当前计划、待办或最近交接时调用 \`get_project_harness_plan({ projectId: "${proj.projectId}" })\`，核查本人原话或长消息按 \`itemId\` 回读，不凭旧记忆猜进度。`,
      "3. **派发边界与禁止代写正式决定**：收到晨报拍板承接或讨论组派发（`[讨论组拍板派发]`）时，仅执行已拍板交办项；禁止代写正式决定（不代写知识库《总览.md》《项目卡-*.md》《最近动态.md》中的正式拍板结论）。",
      "4. 经 `invoke_capability` 按需调用 `propose_ai_idea`（仅极高价值、有硬证据且直击主业痛点，严禁自嗨）与 `kb_recall_cite`（定稿/成品真实采用主动召回的外部剪藏时回记一次引用，防 30 天误停推）。",
      "<!-- SYN-ASSISTANT-MANAGED:END -->",
      "",
      "## 老板手写补充",
      "- 旧 v4 手写内容必须保留。",
    ].join("\n");
    const legacyV4Preview = previewProjectAssistantRecipeSync(legacyV4WithCustom, v4);
    expect(legacyV4Preview.changed).toBe(true);
    expect(legacyV4Preview.mode).toBe("managed_block");
    expect(legacyV4Preview.mergedContent).toContain("跨项目主动沟通与核对");
    expect(legacyV4Preview.mergedContent).toContain("旧 v4 手写内容必须保留。");
  });
});
