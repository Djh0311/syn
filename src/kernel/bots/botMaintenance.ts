import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BotMemoryStoreApi } from "../../shared/contracts/botMemory";
import { splitLegacyModelEffort } from "../../shared/modelIdentity";
import type {
  AcpEntryDescriptor,
  BotRecord,
  CreateBotRequest,
  OpeningDocsSelection,
  ProjectRecord,
  SendBotMessageRequest,
  SendBotMessageResponse,
  ThreadRecord,
  TranscriptItem,
  UpdateBotRequest,
  WorktreeMeta,
} from "../../shared/protocol";
import { FILE_ERROR_CODES } from "../../shared/fileLinkProtocol";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { resolveBotMaintenanceHotConfig } from "../../shared/contracts/unifiedConfig";
import { defaultDataDir } from "../config";
import { httpError, now, type IndexDb } from "../db";
import { assertProjectRunnable, isProjectArchived } from "../projectLifecycle";
import { classifyUserTranscriptItem } from "../agent/userOriginPolicy";
import type { EventBus } from "../eventBus";
import type { TranscriptStore } from "../transcriptStore";
import type { BotBindingMeta } from "./bindings";
export { deliverBotMessageTurn } from "./botMessageDelivery";
import {
  HANDOFF_PROMPT,
  buildFallbackHandoff,
  buildPrimaryBotBootstrap,
  collectRecentTurns,
  consumePersistentBotPendingCallbacks,
  lastTurns,
  safeId,
} from "./botContextBuilder";
import { enqueuePendingCallback, writePendingCallbacks } from "./pendingCallbacksStore";
import {
  createInitialBindingEpoch,
  createRebindBindingEpoch,
  matchesBindingEpoch,
  type BotTurnSettledMeta,
} from "./botBindingEpoch";
import { decideBotMaintenanceAction, type BotCompactTracker } from "./realCompactTracker";

export const DEFAULT_COMPACT_TRIGGER_RATIO = resolveBotMaintenanceHotConfig().compactTriggerRatio;
export const DEFAULT_MAX_NATIVE_COMPACTS = resolveBotMaintenanceHotConfig().maxNativeCompacts;
export const DEFAULT_ROLLOVER_RATIO = resolveBotMaintenanceHotConfig().highWaterRolloverRatio;

export function readBotMaintenanceConfig(dir = defaultDataDir()) {
  try {
    return resolveBotMaintenanceHotConfig(readCommittedUnifiedConfig(dir).domains["runtime-and-automation"]);
  } catch (error) {
    console.warn("[botMaintenance] 读取助手维护配置失败，使用安全默认值", error);
    return resolveBotMaintenanceHotConfig();
  }
}

export const DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS = 2 * 60 * 60 * 1000;
/** @deprecated 仅供旧调用方兼容。闲置检查只按配置水位判定。 */
export const DEFAULT_IDLE_TOKEN_THRESHOLD = 0;
export const ESTIMATED_CONTEXT_WINDOW = 200000;

export function automationAllowed(entry: AcpEntryDescriptor, dataDir?: string): boolean {
  const dir = dataDir ?? defaultDataDir();
  if (dir && isUnifiedConfigInitialized(dir)) {
    try {
      const policy =
        readCommittedUnifiedConfig(dir).domains.permissions.channelAutomation?.[entry.id]?.automationAllowed;
      if (policy === false) return false;
      if (policy === true) return true;
    } catch (err) {
      console.warn("[botMaintenance] 读取统一配置 channelAutomation 失败，沿用入口默认值:", err);
    }
  }
  if (entry.id === "devin" || entry.id === "devin-cli") return false;
  return entry.automationAllowed !== false;
}

export function resolveContextWindow(
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined,
  thread: ThreadRecord,
  bot?: BotRecord,
): number {
  const entry = getEntry(thread.entryId);
  const targetModelId = thread.modelId ?? bot?.modelId ?? undefined;
  if (entry?.models?.length && targetModelId) {
    const normalizedTarget = splitLegacyModelEffort(targetModelId).modelId;
    const model = entry.models.find(
      (m) => m.modelId === targetModelId || splitLegacyModelEffort(m.modelId).modelId === normalizedTarget,
    );
    if (typeof model?.contextWindow === "number" && model.contextWindow > 0) {
      return model.contextWindow;
    }
  }
  if (typeof bot?.lastSize === "number" && bot.lastSize > 0) {
    return bot.lastSize;
  }
  return ESTIMATED_CONTEXT_WINDOW;
}

export function measureThreadUsage(
  store: TranscriptStore,
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined,
  thread: ThreadRecord,
  bot?: BotRecord,
): { used: number; size: number } {
  if (thread.usageUsed != null && thread.usageSize && thread.usageSize > 0) {
    return { used: thread.usageUsed, size: thread.usageSize };
  }
  const chars = store
    .read(thread.threadId)
    .reduce(
      (n, item) =>
        n + ("text" in item ? item.text.length : "message" in item ? item.message.length : JSON.stringify(item).length),
      0,
    );
  return { used: Math.ceil(chars / 3), size: resolveContextWindow(getEntry, thread, bot) };
}

const DELIVERY = /(?:已(?:经)?|成功)(?:完成|交付|提交|生成|修复|实现|创建|发布|部署|导出|写入|更新|落盘|修改|新增|保存|上传|合并|产出|输出|整理)(?![。！!\s]*$)|(?:交付物|产物|成品|下载链接|提交记录)\s*[:：]|(?:测试|验证|验收)(?:全部)?通过|(?:报告|文件|补丁|文档|代码)已(?:就绪|提交|保存)|\b(?:delivered|implemented|fixed|committed|deployed|generated)\s+\S/i;

export function extractThreadConclusion(
  store: TranscriptStore,
  thread: ThreadRecord,
  outcome: "ok" | "error" | "cancelled",
): string {
  const items = store.read(thread.threadId);
  const lastAssistant = items.slice(items.findLastIndex((item) => item.type === "user") + 1)
    .reverse()
    .find(
      (i): i is Extract<TranscriptItem, { type: "assistant" }> =>
        i.type === "assistant" &&
        typeof i.text === "string" &&
        i.text.trim().length > 0 &&
        !i.text.startsWith("[子代理完工回传]"),
    );
  if (lastAssistant) {
    const sentences = lastAssistant.text.split(/\n+|(?<=[。！？])|(?<=\.)\s+/)
      .map((line) => line.trim().replace(/^(?:好的?|收到|明白了?|没问题|当然可以|你好|谢谢)[，,！!。\s]+/, "").trim())
      .filter((line) => line && !/^(?:好的?|收到|明白了?|我先|我会|接下来我|让我先|先来|没问题|你好|谢谢)/.test(line));
    const conclusion = sentences.find((line) => DELIVERY.test(line)) ?? sentences[0];
    if (conclusion) return conclusion.slice(0, 240);
  }
  if (thread.errorMessage?.trim()) return thread.errorMessage.trim().slice(0, 240);
  return outcome === "ok" ? "已完成" : outcome === "cancelled" ? "已取消" : "执行失败";
}

export function extractLatestTask(store: TranscriptStore, threadId: string): string | undefined {
  const items = store.read(threadId);
  const lastUser = [...items].reverse().find((i, revIdx): i is Extract<TranscriptItem, { type: "user" }> => {
    if (i.type !== "user" || !i.text.trim()) return false;
    const idx = items.length - 1 - revIdx;
    return classifyUserTranscriptItem(i, { prevItem: idx > 0 ? items[idx - 1] ?? null : null, itemIndex: idx })?.kind !== "automated";
  });
  if (!lastUser) return undefined;
  const text = lastUser.text.trim().replace(/\s+/g, " ");
  return text.length > 200 ? text.slice(0, 199) + "…" : text;
}

export function isIdleRolloverEligible(opts: {
  bot: BotRecord;
  thread: ThreadRecord | undefined;
  store: TranscriptStore;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (threadId: string) => boolean;
  nowMs: number;
  idleThresholdMs: number;
  highWaterRatio: number;
}): opts is {
  bot: BotRecord;
  thread: ThreadRecord;
  store: TranscriptStore;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (threadId: string) => boolean;
  nowMs: number;
  idleThresholdMs: number;
  highWaterRatio: number;
} {
  const { bot, thread, store, getEntry, isThreadBusy, nowMs, idleThresholdMs, highWaterRatio } = opts;
  if (bot.archived || bot.enabled === false || bot.mode !== "persistent" || bot.status !== "idle" || !bot.activeThreadId) return false;
  if (
    !thread ||
    thread.threadId !== bot.activeThreadId ||
    thread.originKind !== "bot" ||
    thread.archived ||
    thread.status !== "idle"
  ) {
    return false;
  }
  if (isThreadBusy(thread.threadId)) return false;
  const lastActivityMs = Date.parse(thread.lastActivityAt);
  const elapsedMs = nowMs - lastActivityMs;
  if (
    !Number.isFinite(lastActivityMs) ||
    (idleThresholdMs > 0 ? elapsedMs <= idleThresholdMs : elapsedMs < 0)
  ) {
    return false;
  }
  const { used, size } = measureThreadUsage(store, getEntry, thread, bot);
  return size > 0 && used / size >= highWaterRatio && lastTurns(store.read(thread.threadId)).length > 0;
}

export function healSupersededErrorThreads(opts: {
  db: IndexDb;
  bus: EventBus;
  isThreadBusy: (threadId: string) => boolean;
  publish?: boolean;
}): void {
  const { db, bus, isThreadBusy, publish = true } = opts;
  const activeByBot = new Map(
    db
      .bots()
      .filter((b) => b.mode === "persistent")
      .map((b) => [b.botId, b.activeThreadId ?? null]),
  );
  for (const t of db.threads()) {
    if (isProjectArchived(db, t.projectId)) continue;
    // Guard originKind === "bot" so errored originKind === "room" sub-channels are never archived by primary-chat healing.
    if (
      t.originKind === "bot" &&
      t.botId &&
      activeByBot.has(t.botId) &&
      !t.archived &&
      t.threadId !== activeByBot.get(t.botId) &&
      (t.status === "error" || t.status === "load_error") &&
      !isThreadBusy(t.threadId)
    ) {
      const archived = db.update(t.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });
      if (publish) bus.emit({ type: "thread-updated", thread: archived });
    }
  }
}

export interface BotCompactResult {
  ok: boolean;
  turnCompleted?: boolean;
  beforeUsed?: number | null;
  afterUsed?: number | null;
  usageSize?: number | null;
  errorCode?: string | number;
}

export function stillHighAfterCompact(
  result: BotCompactResult, size: number, dir?: string,
): boolean {
  return (result.ok || result.turnCompleted === true) && result.afterUsed != null && Number.isFinite(result.afterUsed) &&
    result.afterUsed > 0 && size > 0 && result.afterUsed / size >= readBotMaintenanceConfig(dir).highWaterRolloverRatio;
}

/** 返回 true 仅表示压缩正常结束且水位或真实压缩次数仍需换窗。 */
export async function performBotCompact(opts: {
  dir?: string;
  bot: BotRecord;
  thread: ThreadRecord;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  runNativeCompact: (
    threadId: string,
  ) => Promise<BotCompactResult>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
  compactTracker?: BotCompactTracker;
  turnRunId?: string | null;
}): Promise<boolean> {
  const { bot, thread, getEntry, runNativeCompact, patchBot, compactTracker, turnRunId } = opts;
  let result;
  try {
    result = await runNativeCompact(thread.threadId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[BotManager] native compact failed for bot=${bot.botId} thread=${thread.threadId}:`, error);
    patchBot(bot.botId, { lastError: `原生压缩失败: ${detail}` });
    return false;
  }
  if (result.errorCode != null || (!result.ok && result.turnCompleted !== true)) {
    const detail = result.errorCode != null ? `errorCode=${result.errorCode}` : "ok=false";
    console.warn(`[BotManager] native compact rejected for bot=${bot.botId} thread=${thread.threadId}: ${detail}`);
    patchBot(bot.botId, { lastError: `原生压缩未完成: ${detail}` });
    return false;
  }
  // 0 读数视为缺测，绝不作为压缩成功或下降证据，也不覆写有效水位。
  const zeroMissing = result.afterUsed === 0;
  const effectiveOk = result.ok === true && !zeroMissing;
  const afterUsed = zeroMissing ? undefined : (result.afterUsed ?? (!effectiveOk ? thread.usageUsed : undefined));
  const size = result.usageSize || thread.usageSize || resolveContextWindow(getEntry, thread, bot);
  const measured = afterUsed != null && Number.isFinite(afterUsed) && afterUsed > 0 && size > 0;
  const nextCompactCount =
    effectiveOk
      ? compactTracker
        ? compactTracker.recordExplicitCompact({
            thread,
            bot,
            afterUsed: measured ? afterUsed : null,
            usageSize: measured ? size : null,
            turnRunId: turnRunId ?? null,
          })
        : bot.nativeCompactCount + 1
      : bot.nativeCompactCount;
  patchBot(bot.botId, {
    nativeCompactCount: nextCompactCount,
    lastError: zeroMissing
      ? "压缩后读数为 0（缺测），未计入压缩成功，已保留当前会话"
      : effectiveOk
        ? measured
          ? null
          : "压缩后未取得有效水位，已保留当前会话"
        : "压缩命令已返回但未确认压缩生效",
    ...(measured ? { lastUsed: afterUsed, lastSize: size, lastRatio: Math.min(2, afterUsed / size) } : {}),
  });
  if (effectiveOk && nextCompactCount >= Math.max(0, bot.maxNativeCompacts) + 1) return true;
  return measured && stillHighAfterCompact({ ...result, ok: effectiveOk, afterUsed }, size, opts.dir);
}

export async function performBotRollover<T extends {
  bot: BotRecord;
  thread: ThreadRecord;
  store: TranscriptStore;
  handoffFile: string;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  summarizeHandoff?: (threadId: string, prompt: string) => Promise<string | null>;
  dir?: string;
  retireThread?: (threadId: string) => Promise<void>;
  archiveThread?: (threadId: string) => Promise<void>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
  createNextThread: (oldThreadId: string, turns: string[]) => Promise<void>;
  isIdle?: boolean;
  canWrite: () => boolean;
}>(opts: T): Promise<void> {
  const {
    bot,
    thread,
    store,
    handoffFile,
    getEntry,
    summarizeHandoff,
    retireThread,
    archiveThread,
    patchBot,
    createNextThread,
    isIdle,
    canWrite,
  } = opts;
  if (!canWrite()) return;
  const old = thread.threadId;
  let summary: string | undefined;
  let handoffWarning = "";
  const entry = getEntry(bot.entryId);
  if (entry && automationAllowed(entry, opts.dir)) {
    try {
      summary = (await summarizeHandoff?.(old, HANDOFF_PROMPT))?.trim();
    } catch (error) {
      if (!canWrite()) return;
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[BotManager] summarizeHandoff failed for bot=${bot.botId} thread=${old}:`, error);
      handoffWarning = `> [交接摘要降级] 自动总结失败（${detail}），以下为近期对话摘录。\n\n`;
      patchBot(bot.botId, { lastError: `交接摘要降级: ${detail}` });
    }
  }
  if (!canWrite()) return;
  if (isIdle) patchBot(bot.botId, { status: "maintaining" });
  const turns = lastTurns(store.read(old));
  fs.mkdirSync(path.dirname(handoffFile), { recursive: true });
  const temporary = handoffFile + "." + randomUUID() + ".md";
  try {
    fs.writeFileSync(temporary, summary || handoffWarning + buildFallbackHandoff(turns), { mode: 0o600 });
    fs.renameSync(temporary, handoffFile);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  if (!canWrite()) return;
  await (retireThread ?? archiveThread)?.(old);
  if (!canWrite()) return;
  await createNextThread(old, turns);
}

export function cleanupDeletedBotFiles(root: string, id: string, recipeFile: string): void {
  try {
    if (fs.existsSync(recipeFile) && fs.statSync(recipeFile).size > 0) {
      const archiveDir = path.join(root, "recipes-archive");
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.copyFileSync(recipeFile, path.join(archiveDir, `${safeId(id)}-${Date.now()}.md`));
    }
  } catch (error) {
    console.warn(`[BotManager] recipe archive failed for bot=${id}:`, error);
  }
  fs.rmSync(recipeFile, { force: true });
  const handoffDir = path.join(root, "handoffs");
  if (fs.existsSync(handoffDir)) {
    for (const file of fs.readdirSync(handoffDir)) {
      if (file.startsWith(id + "-")) fs.unlinkSync(path.join(handoffDir, file));
    }
  }
  try {
    writePendingCallbacks(root, id, { items: [], overflowCount: 0 });
    const memRoot = path.join(root, "memory");
    if (fs.existsSync(memRoot)) {
      const prefix = `${safeId(id)}__rebind-`;
      for (const entry of fs.readdirSync(memRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(prefix)) {
          fs.rmSync(path.join(memRoot, entry.name), { recursive: true, force: true });
        }
      }
    }
  } catch (error) {
    console.warn(`[BotManager] cleanup pending-callbacks failed for bot=${id}:`, error);
  }
}

function normalizeTaskSummary(raw: string | undefined): string | undefined {
  const clean = raw?.trim().replace(/\s+/g, " ");
  if (!clean) return undefined;
  return clean.length > 200 ? clean.slice(0, 199) + "…" : clean;
}

export function recordBotDoneEntry(opts: {
  db: IndexDb;
  store: TranscriptStore;
  botMemory?: BotMemoryStoreApi;
  getTouchedFilesCount?: (threadId: string) => number;
  botId: string;
  thread: ThreadRecord;
  outcome: "ok" | "error" | "cancelled";
  source: "bot" | "subagent";
  parentThreadId?: string;
  summary?: string;
  taskText?: string;
  runId?: string;
  userText?: string;
  createdBy?: string;
  startedAt?: string;
  finishedAt?: string;
  touchedFiles?: string[];
}): string {
  const {
    db,
    store,
    botMemory,
    getTouchedFilesCount,
    botId,
    thread,
    outcome,
    source,
    parentThreadId,
    summary,
    taskText,
    runId,
    userText,
    createdBy,
    startedAt,
    finishedAt,
    touchedFiles,
  } = opts;
  const conclusion = summary?.trim() || extractThreadConclusion(store, thread, outcome);
  if (!botMemory || outcome === "cancelled") return conclusion;
  if (source === "bot") {
    const dbBot = db.bots().find((b) => b.botId === botId);
    if (dbBot && !matchesBindingEpoch(dbBot.bindingEpoch, thread.bindingEpoch)) return conclusion;
  }

  const items = store.read(thread.threadId);
  const lastUserIndex = items.findLastIndex((item) => item.type === "user");
  const lastAssistantIndex = items.findLastIndex(
    (item) => item.type === "assistant" && !item.text.startsWith("[子代理完工回传]"),
  );
  // 严禁把“下一单已开启的最后一条 user 消息”冒充成上一单的任务/改动/来源！
  const nextTurnAlreadyStarted = lastUserIndex > lastAssistantIndex && lastAssistantIndex >= 0;
  const safeLegacyUser = !nextTurnAlreadyStarted && lastUserIndex >= 0 ? items[lastUserIndex] : undefined;

  let touchedFilesCount: number;
  if (Array.isArray(touchedFiles)) {
    touchedFilesCount = touchedFiles.length;
  } else {
    const files = db.touched(thread.threadId);
    if (runId && files.some((file) => file.runId === runId)) {
      touchedFilesCount = files.filter((file) => file.runId === runId).length;
    } else if (startedAt && Number.isFinite(Date.parse(startedAt))) {
      const startMs = Date.parse(startedAt);
      const endMs = finishedAt && Number.isFinite(Date.parse(finishedAt)) ? Date.parse(finishedAt) : Number.POSITIVE_INFINITY;
      touchedFilesCount = files.filter((file) => {
        const ts = Date.parse(file.updatedAt);
        return Number.isFinite(ts) && ts >= startMs && ts <= endMs;
      }).length;
    } else if (safeLegacyUser) {
      touchedFilesCount = files.length
        ? files.filter((file) => Date.parse(file.updatedAt) >= Date.parse(safeLegacyUser.createdAt)).length
        : (getTouchedFilesCount?.(thread.threadId) ?? 0);
    } else if (nextTurnAlreadyStarted) {
      touchedFilesCount = 0;
    } else {
      touchedFilesCount = getTouchedFilesCount?.(thread.threadId) ?? files.length;
    }
  }

  if (source === "bot" && !touchedFilesCount) {
    if (outcome !== "ok" || !DELIVERY.test(conclusion)) return conclusion;
    if (createdBy !== undefined) {
      const syntheticUser: Extract<TranscriptItem, { type: "user" }> = {
        itemId: runId ?? "settled-turn",
        threadId: thread.threadId,
        createdAt: startedAt ?? now(),
        type: "user",
        text: userText ?? taskText ?? "",
        createdBy,
      };
      if (classifyUserTranscriptItem(syntheticUser)?.kind === "automated") return conclusion;
    } else if (
      safeLegacyUser &&
      classifyUserTranscriptItem(safeLegacyUser, {
        prevItem: items[lastUserIndex - 1] ?? null,
        itemIndex: lastUserIndex,
      })?.kind === "automated"
    ) {
      return conclusion;
    }
  }

  const explicitTask = normalizeTaskSummary(taskText ?? userText);
  const task = explicitTask ?? (!nextTurnAlreadyStarted ? extractLatestTask(store, thread.threadId) : undefined);
  try {
    botMemory.appendDoneEntry(botId, {
      timestamp: finishedAt?.trim() || now(),
      threadId: thread.threadId,
      botId,
      title: thread.title,
      ...(task ? { task } : {}),
      touchedFilesCount,
      status: outcome,
      conclusion,
      source,
      ...(parentThreadId ? { parentThreadId } : {}),
    });
  } catch (error) {
    console.warn(`[BotManager] appendDoneEntry (${source}) failed for bot=${botId}:`, error);
  }
  return conclusion;
}

export async function runIdleSweepCycle(opts: {
  canWrite: () => boolean;
  listBots: () => BotRecord[];
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  isProjectArchived?: (projectId: string) => boolean;
  hasBotStateLock: (botId: string) => boolean;
  hasThreadLock: (threadId: string) => boolean;
  queues: Map<string, { thread: ThreadRecord; deliveries: Map<string, Promise<void>> }>;
  store: TranscriptStore;
  getEntry: (id: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (id: string) => boolean;
  nowFn: () => number;
  idleThresholdMs: number;
  highWaterRatio: number;
  serialThread: <T>(threadId: string, action: () => Promise<T>) => Promise<T>;
  rollover: (bot: BotRecord, thread: ThreadRecord, opts: { isIdle: boolean; canWrite: () => boolean }) => Promise<void>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
}): Promise<void> {
  const {
    canWrite,
    listBots,
    findBot,
    findThread,
    isProjectArchived: isProjArchived,
    hasBotStateLock,
    hasThreadLock,
    queues,
    store,
    getEntry,
    isThreadBusy,
    nowFn,
    idleThresholdMs,
    highWaterRatio,
    serialThread,
    rollover,
    patchBot,
  } = opts;
  if (!canWrite()) return;
  for (const candidate of listBots()) {
    if (!canWrite()) return;
    if (candidate.archived || (candidate.projectId && isProjArchived?.(candidate.projectId))) continue;
    if (hasBotStateLock(candidate.botId) || queues.has(candidate.botId)) continue;
    const candidateThread = findThread(candidate.activeThreadId);
    if (!candidateThread || isProjArchived?.(candidateThread.projectId) || hasThreadLock(candidateThread.threadId)) continue;
    if (
      !isIdleRolloverEligible({
        bot: candidate,
        thread: candidateThread,
        store,
        getEntry,
        isThreadBusy,
        nowMs: nowFn(),
        idleThresholdMs,
        highWaterRatio,
      })
    ) {
      continue;
    }
    const deliveries = new Map<string, Promise<void>>();
    await serialThread(candidateThread.threadId, async () => {
      if (!canWrite()) return;
      const bot = findBot(candidate.botId);
      if (
        !bot ||
        bot.archived ||
        bot.enabled === false ||
        (bot.projectId && isProjArchived?.(bot.projectId)) ||
        queues.has(bot.botId)
      ) {
        return;
      }
      const thread = findThread(bot.activeThreadId);
      if (
        !thread ||
        isProjArchived?.(thread.projectId) ||
        !isIdleRolloverEligible({
          bot,
          thread,
          store,
          getEntry,
          isThreadBusy,
          nowMs: nowFn(),
          idleThresholdMs,
          highWaterRatio,
        })
      ) {
        return;
      }
      queues.set(bot.botId, { thread, deliveries });
      try {
        await rollover(bot, thread, { isIdle: true, canWrite });
      } catch (error) {
        console.warn(`[BotManager] idle rollover failed for bot=${bot.botId}:`, error);
        if (canWrite()) patchBot(bot.botId, { status: "error", lastError: String(error) });
      } finally {
        queues.delete(bot.botId);
        const latest = findBot(bot.botId);
        if (latest?.status === "maintaining") {
          patchBot(bot.botId, { status: latest.activeThreadId && isThreadBusy(latest.activeThreadId) ? "running" : "idle" });
        }
      }
    });
    const settledDeliveries = await Promise.allSettled(deliveries.values());
    const rejectedErrors = settledDeliveries
      .filter((entry): entry is PromiseRejectedResult => entry.status === "rejected")
      .map((entry) => String(entry.reason));
    if (rejectedErrors.length) {
      const summary = `维护期排队消息投递失败(${rejectedErrors.length}条): ${rejectedErrors[0]}`;
      console.warn(`[BotManager] idle rollover queued delivery failed for bot=${candidate.botId}:`, rejectedErrors);
      const latest = findBot(candidate.botId);
      if (canWrite() && latest) {
        const running = latest.status === "running" || Boolean(latest.activeThreadId && isThreadBusy(latest.activeThreadId));
        patchBot(candidate.botId, { ...(running ? {} : { status: "error" }), lastError: summary });
      }
    }
  }
}

export async function settleBotPrimaryThread(opts: {
  dir?: string;
  thread: ThreadRecord;
  outcome: "ok" | "error" | "cancelled";
  getBot: (id: string) => BotRecord;
  findBot: (id?: string | null) => BotRecord | undefined;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
  recordDone: (botId: string, thread: ThreadRecord, outcome: "ok" | "error" | "cancelled", meta?: BotTurnSettledMeta) => void;
  retireThread?: (threadId: string) => Promise<void>;
  archiveThread?: (threadId: string) => Promise<void>;
  isThreadBusy: (threadId: string) => boolean;
  isProjectArchived?: (projectId: string) => boolean;
  store: TranscriptStore;
  getEntry: (id: string) => AcpEntryDescriptor | undefined;
  hasRuntimeCompactCommand?: (threadId: string) => boolean;
  runNativeCompact: (
    threadId: string,
  ) => Promise<BotCompactResult>;
  rollover: (bot: BotRecord, thread: ThreadRecord, opts: { canWrite: () => boolean }) => Promise<void>;
  queues: Map<string, { thread: ThreadRecord; deliveries: Map<string, Promise<void>> }>;
  serialThread: <T>(threadId: string, action: () => Promise<T>) => Promise<T>;
  willContinueCloseout?: boolean;
  compactTracker?: BotCompactTracker;
  getThreadRuntimeAccount?: (threadId: string) => string | null | undefined;
  turnRunId?: string | null;
  settledMeta?: BotTurnSettledMeta;
}): Promise<void> {
  if (opts.outcome === "ok" && opts.willContinueCloseout) return;
  const {
    thread,
    outcome,
    getBot,
    findBot,
    patchBot,
    recordDone,
    retireThread,
    archiveThread,
    isThreadBusy,
    isProjectArchived: isProjArchived,
    store,
    getEntry,
    hasRuntimeCompactCommand,
    runNativeCompact,
    rollover,
    queues,
    serialThread,
    compactTracker,
    getThreadRuntimeAccount,
    turnRunId,
  } = opts;
  const id = thread.botId!;
  const deliveries = new Map<string, Promise<void>>();
  const errors: unknown[] = [];
  await serialThread(thread.threadId, async () => {
    const bot = getBot(id);
    if (bot.archived || (bot.projectId && isProjArchived?.(bot.projectId)) || isProjArchived?.(thread.projectId)) {
      if (!bot.archived && bot.activeThreadId === thread.threadId && bot.status !== "idle") {
        patchBot(id, { status: "idle" });
      }
      return;
    }
    if (!matchesBindingEpoch(bot.bindingEpoch, thread.bindingEpoch) || (bot.projectId && thread.projectId !== bot.projectId)) {
      return;
    }
    if (outcome !== "cancelled") recordDone(id, thread, outcome, opts.settledMeta);
    if (bot.mode === "oneshot" && outcome === "ok") await (retireThread ?? archiveThread)?.(thread.threadId);
    if (bot.activeThreadId !== thread.threadId || isThreadBusy(thread.threadId)) return;
    // 无论 ok / error / cancelled，均先对本活动窗同步真实压缩补账（不复活已停任务）。
    const effectiveCompactCount =
      bot.mode === "persistent" && compactTracker
        ? compactTracker.syncThreadCompactCount({
            thread,
            bot,
            accountKey: getThreadRuntimeAccount?.(thread.threadId) ?? null,
            turnRunId,
          })
        : bot.nativeCompactCount;
    const syncedCompactPatch =
      effectiveCompactCount !== bot.nativeCompactCount ? { nativeCompactCount: effectiveCompactCount } : {};
    const currentUserCount = () => store.read(thread.threadId).filter((i) => i.type === "user").length;
    const settledUserCount = currentUserCount();
    if (bot.enabled === false || bot.mode !== "persistent" || outcome !== "ok") {
      patchBot(id, { ...syncedCompactPatch, status: outcome === "error" ? "error" : "idle", lastError: thread.errorMessage ?? null });
      return;
    }
    const { used, size } = measureThreadUsage(store, getEntry, thread, bot);
    const ratio = used / size;
    const usage = { ...syncedCompactPatch, lastUsed: used, lastSize: size, lastRatio: Math.min(2, ratio) };
    const botEntry = getEntry(bot.entryId);
    const maintenanceAutomationAllowed = !!botEntry && automationAllowed(botEntry, opts.dir);
    const canCompact =
      maintenanceAutomationAllowed &&
      (botEntry?.capabilities.nativeCompact === true || hasRuntimeCompactCommand?.(thread.threadId) === true);
    const decision = maintenanceAutomationAllowed
      ? decideBotMaintenanceAction({
          bot,
          effectiveCompactCount,
          ratio,
          highWaterRolloverRatio: readBotMaintenanceConfig(opts.dir).highWaterRolloverRatio,
          canCompact,
        })
      : { action: "none" as const, reason: "none" as const };
    if (decision.action === "none") {
      patchBot(id, { ...usage, status: "idle" });
      return;
    }
    const hasNewUserActivity = () => currentUserCount() > settledUserCount;
    if (hasNewUserActivity()) {
      if (effectiveCompactCount !== bot.nativeCompactCount) patchBot(id, syncedCompactPatch);
      return;
    }
    queues.set(id, { thread, deliveries });
    try {
      patchBot(id, { ...usage, status: "maintaining" });
      const latestForMaintenance = effectiveCompactCount !== bot.nativeCompactCount
        ? { ...bot, nativeCompactCount: effectiveCompactCount }
        : bot;
      const shouldRollover =
        decision.action === "rollover" ||
        (await performBotCompact({
          bot: latestForMaintenance,
          thread,
          getEntry,
          runNativeCompact,
          patchBot,
          dir: opts.dir,
          compactTracker,
          turnRunId,
        }));
      if (shouldRollover && !hasNewUserActivity()) {
        await rollover(latestForMaintenance, thread, { canWrite: () => !hasNewUserActivity() });
      }
    } catch (error) {
      patchBot(id, { status: "error", lastError: String(error) });
      errors.push(error);
    } finally {
      queues.delete(id);
      const latest = findBot(id);
      if (latest?.activeThreadId === thread.threadId && latest.status === "maintaining") {
        patchBot(id, { status: isThreadBusy(thread.threadId) ? "running" : "idle" });
      }
    }
  });
  const deliveryErrors: unknown[] = [];
  for (const result of await Promise.allSettled(deliveries.values())) {
    if (result.status === "rejected") {
      errors.push(result.reason);
      deliveryErrors.push(result.reason);
    }
  }
  if (deliveryErrors.length) {
    const latest = findBot(id);
    if (latest) {
      const running = latest.status === "running" || Boolean(latest.activeThreadId && isThreadBusy(latest.activeThreadId));
      patchBot(id, {
        ...(running ? {} : { status: "error" }),
        lastError: `维护期排队消息投递失败(${deliveryErrors.length}条): ${String(deliveryErrors[0])}`,
      });
    }
  }
  if (errors.length) throw new AggregateError(errors, "机器人维护或消息投递失败");
}

export async function createPrimaryBotThread(opts: {
  db: IndexDb;
  bus: EventBus;
  store: TranscriptStore;
  root: string;
  recipeFile: string;
  handoffFile?: string;
  bot: BotRecord;
  previous?: string;
  turns?: string[];
  permission?: SendBotMessageRequest["permissionMode"];
  openingDocs?: OpeningDocsSelection;
  botMemory?: BotMemoryStoreApi;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  resolveTargetProject: (bot: BotRecord) => ProjectRecord;
  getHydratedBot: (id: string) => BotRecord;
  setThreadPermission?: (threadId: string, mode: NonNullable<SendBotMessageRequest["permissionMode"]>) => void;
  setThreadEffort?: (threadId: string, effort: string | null | undefined) => void;
  initializeThreadOpeningDocs?: (threadId: string, openingDocs?: OpeningDocsSelection) => void;
  setupThreadWorktree?: (project: ProjectRecord, threadId: string, baseBranch?: string | null) => Promise<WorktreeMeta>;
  cleanupBoundThread?: (threadId: string) => void;
}): Promise<ThreadRecord> {
  const {
    db,
    bus,
    store,
    root,
    recipeFile,
    handoffFile,
    bot,
    previous,
    turns,
    permission,
    openingDocs,
    botMemory,
    findThread,
    resolveTargetProject,
    getHydratedBot,
    setThreadPermission,
    setThreadEffort,
    initializeThreadOpeningDocs,
    setupThreadWorktree,
    cleanupBoundThread,
  } = opts;
  if (bot.archived) throw httpError(409, `助手「${bot.name}」所属项目已归档，无法新建会话`);
  const project = resolveTargetProject(bot);
  if (!project.isSystem) assertProjectRunnable(db, project.projectId, undefined, "新建助手会话");
  const rawPrior = previous ? findThread(previous) : undefined;
  const sameBindingPrior =
    rawPrior &&
    rawPrior.originKind === "bot" &&
    rawPrior.botId === bot.botId &&
    rawPrior.projectId === project.projectId &&
    matchesBindingEpoch(bot.bindingEpoch, rawPrior.bindingEpoch)
      ? rawPrior
      : undefined;
  const effectivePrevious = sameBindingPrior?.threadId;
  const recent = sameBindingPrior
    ? collectRecentTurns(sameBindingPrior, store, findThread, turns)
    : undefined;
  const { context, pendingState } = buildPrimaryBotBootstrap({
    bot,
    root,
    recipeFile,
    handoffFile: effectivePrevious ? handoffFile : undefined,
    previous: effectivePrevious,
    turns: recent,
    store,
    botMemory,
  });
  const previousThread = bot.activeThreadId && effectivePrevious ? sameBindingPrior : undefined;
  let thread!: ThreadRecord;
  db.transaction(() => {
    thread = db.createThread(project.projectId, bot.entryId, bot.name, previousThread?.modelId ?? bot.modelId, {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
      bootstrapContext: context,
      previousThreadId: effectivePrevious,
      bindingEpoch: bot.bindingEpoch ?? null,
    });
    db.updateBot(bot.botId, {
      activeThreadId: thread.threadId,
      previousThreadId: effectivePrevious ?? null,
      nativeCompactCount: 0,
      lastRatio: 0,
      lastUsed: 0,
      lastSize: null,
      status: "idle",
      lastError: null,
    });
    if (permission) setThreadPermission!(thread.threadId, permission);
  });
  if (bot.useWorktree && !project.isSystem && setupThreadWorktree) {
    try {
      const wt = await setupThreadWorktree(project, thread.threadId, bot.worktreeBaseBranch);
      if (wt) (thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree = wt;
    } catch (error) {
      db.transaction(() => {
        db.sql.prepare("DELETE FROM threads WHERE thread_id=?").run(thread.threadId);
        db.updateBot(bot.botId, {
          activeThreadId: bot.activeThreadId ?? null,
          previousThreadId: bot.previousThreadId ?? null,
        });
      });
      if (permission) cleanupBoundThread?.(thread.threadId);
      throw error;
    }
  }
  if (bot.effort !== undefined) setThreadEffort?.(thread.threadId, bot.effort);
  initializeThreadOpeningDocs?.(thread.threadId, openingDocs);
  bus.emit({ type: "thread-updated", thread });
  bus.emit({ type: "bot-updated", bot: getHydratedBot(bot.botId) });
  consumePersistentBotPendingCallbacks({
    root,
    botId: bot.botId,
    bindingEpoch: bot.bindingEpoch,
    threadId: thread.threadId,
    project,
    pendingState,
    store,
    bus,
  });
  return thread;
}

export function createBotRecordInStore(opts: {
  db: IndexDb;
  bus: EventBus;
  root: string;
  recipePath: (id: string) => string;
  readBindings: () => Record<string, BotBindingMeta>;
  writeBindings: (bindings: Record<string, BotBindingMeta>) => void;
  hydrate: (bot: BotRecord) => BotRecord;
  checkEntry: (entryId: string, mode: BotRecord["mode"], id?: string) => void;
  req: CreateBotRequest;
  parentBotId?: string;
  bindingEpoch?: string | null;
}): BotRecord {
  const { db, bus, root, recipePath, readBindings, writeBindings, hydrate, checkEntry, req: rawReq, parentBotId, bindingEpoch } = opts;
  const { recipeContent, enabled, projectId, useWorktree, worktreeBaseBranch, effort, ...req } = rawReq;
  checkEntry(req.entryId, req.mode);
  if (projectId) assertProjectRunnable(db, projectId, undefined, "创建助手");
  const parsedModel = typeof req.modelId === "string" ? splitLegacyModelEffort(req.modelId) : undefined;
  const normalizedModelId = parsedModel ? parsedModel.modelId : req.modelId;
  const effectiveEffort = effort !== undefined ? effort : parsedModel?.effort;
  fs.mkdirSync(path.join(root, "recipes"), { recursive: true });
  const bindings = readBindings();
  const maintenance = readBotMaintenanceConfig(path.dirname(root));
  let bot!: BotRecord;
  db.transaction(() => {
    bot = db.createBot({
      allowedCommands: [],
      maxNativeCompacts: maintenance.maxNativeCompacts,
      compactTriggerRatio: maintenance.compactTriggerRatio,
      postCompactRolloverRatio: maintenance.highWaterRolloverRatio,
      fallbackRolloverRatio: maintenance.highWaterRolloverRatio,
      ...req,
      ...(req.modelId !== undefined ? { modelId: normalizedModelId } : {}),
      ...(parentBotId ? { parentBotId } : {}),
      bindingEpoch: bindingEpoch ?? createInitialBindingEpoch(),
      nativeCompactCount: 0,
      status: "idle",
      recipeFile: "pending",
    });
    bot = db.updateBot(bot.botId, { recipeFile: recipePath(bot.botId) });
    fs.writeFileSync(bot.recipeFile, recipeContent ?? "", { flag: "wx", mode: 0o600 });
    if (
      enabled !== undefined ||
      projectId !== undefined ||
      useWorktree !== undefined ||
      worktreeBaseBranch !== undefined ||
      effectiveEffort !== undefined
    ) {
      bindings[bot.botId] = {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(useWorktree !== undefined ? { useWorktree } : {}),
        ...(worktreeBaseBranch !== undefined ? { worktreeBaseBranch } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      };
      writeBindings(bindings);
    }
  });
  const hydrated = hydrate(bot);
  bus.emit({ type: "bot-updated", bot: hydrated });
  return hydrated;
}

export function updateBotRecordInStore(opts: {
  id: string;
  patch: UpdateBotRequest;
  db: IndexDb;
  bus: EventBus;
  getBot: (id: string) => BotRecord;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  readBindings: () => Record<string, BotBindingMeta>;
  writeBindings: (bindings: Record<string, BotBindingMeta>) => void;
  checkEntry: (entryId: string, mode: BotRecord["mode"], id?: string) => void;
  hasBotStateLock: (id: string) => boolean;
  hasThreadLock: (threadId: string) => boolean;
  isThreadBusy: (threadId: string) => boolean;
  archiveSupersededThread: (threadId: string | null | undefined) => void;
  patchBot: (id: string, values: Partial<BotRecord>) => BotRecord;
  updateThreadModel?: (threadId: string, modelId: string | null, effort?: string | null) => void;
  setThreadEffort?: (threadId: string, effort: string | null | undefined) => void;
}): BotRecord {
  const {
    id,
    patch,
    db,
    bus,
    getBot,
    findThread,
    readBindings,
    writeBindings,
    checkEntry,
    hasBotStateLock,
    hasThreadLock,
    isThreadBusy,
    archiveSupersededThread,
    patchBot,
    updateThreadModel,
    setThreadEffort,
  } = opts;
  const bot = getBot(id);
  const keys = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  if (keys.length === 0) throw httpError(400, "助手设置不能为空");
  // Allow restoring an archived standalone bot (or archiving a standalone bot) without modifying other settings.
  if (patch.archived !== undefined) {
    if (keys.length > 1) throw httpError(400, "归档或恢复助手时请勿同时修改其他配置");
    if (patch.archived === false) {
      if (!bot.archived) return bot;
      if (bot.projectId && isProjectArchived(db, bot.projectId)) {
        throw httpError(409, `助手「${bot.name}」所属项目已归档，请先在「项目」标签页恢复所属项目`);
      }
      const suspendedThread = bot.suspendedThreadId ? findThread(bot.suspendedThreadId) : undefined;
      const canRestoreSuspendedThread = Boolean(
        suspendedThread &&
          !suspendedThread.archived &&
          !suspendedThread.rolloverRetired &&
          suspendedThread.originKind !== "room" &&
          (!suspendedThread.botId || suspendedThread.botId === id) &&
          (!bot.projectId || !suspendedThread.projectId || suspendedThread.projectId === bot.projectId),
      );
      const restored = patchBot(id, {
        archived: false,
        archiveBatchId: null,
        activeThreadId: canRestoreSuspendedThread ? suspendedThread!.threadId : (bot.activeThreadId ?? null),
        suspendedThreadId: null,
      });
      bus.emit({ type: "bot-updated", bot: restored });
      return restored;
    }
    if (bot.isProtected) throw httpError(409, `内置助手「${bot.name}」不可归档`);
    if (bot.archived) return bot;
    const busyNow = bot.activeThreadId && (hasThreadLock(bot.activeThreadId) || isThreadBusy(bot.activeThreadId));
    if (hasBotStateLock(id) || busyNow) throw httpError(409, "Bot busy");
    const archivedBot = patchBot(id, {
      archived: true,
      archiveBatchId: null,
      suspendedThreadId: bot.activeThreadId ?? bot.suspendedThreadId ?? null,
      activeThreadId: null,
      status: "idle",
    });
    bus.emit({ type: "bot-updated", bot: archivedBot });
    return archivedBot;
  }
  if (bot.archived) throw httpError(409, `助手「${bot.name}」已归档，归档期间禁止修改配置或绑定`);
  if (bot.projectId && isProjectArchived(db, bot.projectId)) {
    throw httpError(409, "助手所属项目已归档或正在归档中，归档期间禁止修改配置或绑定");
  }
  const { enabled, projectId, useWorktree, worktreeBaseBranch, effort, archived: _archived, ...dbPatch } = patch;
  if (bot.parentBotId && projectId !== undefined && (projectId ?? null) !== (bot.projectId ?? null)) {
    throw httpError(400, "常驻专家必须与所属主助手保持同一项目，禁止单独跨项目改绑");
  }
  if (enabled !== false || Object.entries(patch).some(([key, value]) => key !== "enabled" && value !== undefined)) {
    checkEntry(dbPatch.entryId ?? bot.entryId, dbPatch.mode ?? bot.mode, id);
  }
  if (projectId) assertProjectRunnable(db, projectId, undefined, "绑定助手到该项目");
  const parsedModel = typeof dbPatch.modelId === "string" ? splitLegacyModelEffort(dbPatch.modelId) : undefined;
  const normalizedPatch = parsedModel ? { ...dbPatch, modelId: parsedModel.modelId } : dbPatch;
  const effectiveEffort = effort !== undefined ? effort : parsedModel?.effort;
  const bindingChanged =
    (enabled !== undefined && enabled !== bot.enabled) ||
    (projectId !== undefined && (projectId ?? null) !== (bot.projectId ?? null)) ||
    (useWorktree !== undefined && useWorktree !== Boolean(bot.useWorktree)) ||
    (worktreeBaseBranch !== undefined && (worktreeBaseBranch ?? null) !== (bot.worktreeBaseBranch ?? null)) ||
    (effectiveEffort !== undefined && (effectiveEffort ?? null) !== (bot.effort ?? null));
  const projectChanged =
    projectId !== undefined && (projectId ?? null) !== (bot.projectId ?? null);
  const resetSession =
    projectChanged ||
    (useWorktree !== undefined && useWorktree !== Boolean(bot.useWorktree)) ||
    (worktreeBaseBranch !== undefined && (worktreeBaseBranch ?? null) !== (bot.worktreeBaseBranch ?? null)) ||
    (normalizedPatch.entryId !== undefined && normalizedPatch.entryId !== bot.entryId) ||
    (normalizedPatch.mode !== undefined && normalizedPatch.mode !== bot.mode);
  const modelChanged =
    normalizedPatch.modelId !== undefined && (normalizedPatch.modelId ?? null) !== (bot.modelId ?? null);
  const effortChanged = effectiveEffort !== undefined && (effectiveEffort ?? null) !== (bot.effort ?? null);
  const activeBusy =
    bot.activeThreadId && (hasThreadLock(bot.activeThreadId) || isThreadBusy(bot.activeThreadId));
  if ((resetSession || modelChanged || effortChanged) && (hasBotStateLock(id) || activeBusy)) {
    throw httpError(409, "Bot busy");
  }
  if (bindingChanged) {
    const bindings = readBindings();
    bindings[id] = {
      ...(bindings[id] ?? {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
      ...(worktreeBaseBranch !== undefined ? { worktreeBaseBranch } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    };
    writeBindings(bindings);
  }
  if (resetSession && bot.activeThreadId) archiveSupersededThread(bot.activeThreadId);
  if (projectChanged) {
    // 改绑项目（甲→乙或乙→甲）：归档旧侧聊窗、签发全新 bindingEpoch、清空 previousThreadId，旧项目原件原地保留绝不复制到新项目！
    for (const side of db.threads()) {
      if (side.originKind === "sidechat" && side.originId === id && !side.archived) {
        const archivedSide = db.update(side.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });
        bus.emit({ type: "thread-updated", thread: archivedSide });
      }
    }
  }
  const updated = patchBot(
    id,
    projectChanged
      ? {
          ...normalizedPatch,
          bindingEpoch: createRebindBindingEpoch(),
          previousThreadId: null,
          activeThreadId: null,
          nativeCompactCount: 0,
          lastRatio: 0,
          lastUsed: 0,
          lastSize: null,
          status: "idle",
          lastError: null,
        }
      : resetSession && bot.activeThreadId
        ? { ...normalizedPatch, previousThreadId: bot.activeThreadId, activeThreadId: null, status: "idle" }
        : normalizedPatch,
  );
  if (!resetSession && (modelChanged || effortChanged) && bot.activeThreadId) {
    const active = findThread(bot.activeThreadId);
    if (active && !active.archived && ((active.modelId ?? null) !== (updated.modelId ?? null) || effortChanged)) {
      if (updateThreadModel) {
        updateThreadModel(active.threadId, updated.modelId ?? null, effectiveEffort);
      } else {
        const updatedThread = db.update(active.threadId, { modelId: updated.modelId ?? null });
        if (effortChanged) setThreadEffort?.(active.threadId, effectiveEffort);
        bus.emit({ type: "thread-updated", thread: updatedThread });
      }
    }
  }
  return updated;
}


