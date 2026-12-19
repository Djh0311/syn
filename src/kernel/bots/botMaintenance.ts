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
import { httpError, now, type IndexDb } from "../db";
import { classifyUserTranscriptItem } from "../agent/userOriginPolicy";
import type { EventBus } from "../eventBus";
import { inside, isManagedAttachmentPath, readProjectFile, writeVerifiedAttachmentFile } from "../filePreview";
import { effectiveThreadCwd } from "../gitWorktree";
import type { TranscriptStore } from "../transcriptStore";
import type { BotBindingMeta } from "./bindings";
import {
  BOT_MEMORY_MAX_BYTES,
  HANDOFF_PROMPT,
  IDLE_MEM_END,
  IDLE_MEM_START,
  buildFallbackHandoff,
  buildPrimaryBotBootstrap,
  consumePersistentBotPendingCallbacks,
  lastTurns,
  safeId,
  truncateUtf8Bytes,
} from "./botContextBuilder";
import { enqueuePendingCallback, writePendingCallbacks } from "./pendingCallbacksStore";

export const DEFAULT_ROLLOVER_RATIO = 0.35;
export const DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_IDLE_TOKEN_THRESHOLD = 1;
export const ESTIMATED_CONTEXT_WINDOW = 200000;

function isNotFoundFileErr(err: unknown): boolean {
  const e = err as { code?: string; status?: number };
  return e?.status === 404 || e?.code === "ENOENT" || e?.code === FILE_ERROR_CODES.NOT_FOUND;
}

function syncMainAttachmentsToWorktree(
  project: ProjectRecord,
  wt: WorktreeMeta,
  attachments: NonNullable<SendBotMessageRequest["attachments"]>,
): void {
  let mainCwd: string, wtCwd: string;
  try {
    mainCwd = fs.realpathSync(project.cwd);
    wtCwd = fs.realpathSync(effectiveThreadCwd(project.cwd, wt));
  } catch (err) {
    throw Object.assign(httpError(409, `助手工作副本不可用，已中止发送：${err instanceof Error ? err.message : String(err)}`), { code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE });
  }
  if (wtCwd === mainCwd) return;
  for (const att of attachments) {
    if (!att.relPath.startsWith(".syn/attachments/")) continue;
    if (!isManagedAttachmentPath(att.relPath)) {
      throw Object.assign(httpError(403, `附件路径不合法，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
    }
    const savedName = att.relPath.slice(".syn/attachments/".length);
    const synDir = path.join(wtCwd, ".syn");
    const attDir = path.join(synDir, "attachments");
    const literalTarget = path.join(attDir, savedName);
    for (const dirPath of [synDir, attDir]) {
      const dirSt = fs.lstatSync(dirPath, { throwIfNoEntry: false });
      if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
        throw Object.assign(httpError(403, `工作副本附件目录不安全，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
      }
    }
    const targetSt = fs.lstatSync(literalTarget, { throwIfNoEntry: false });
    if (targetSt) {
      let resolvedTarget = "";
      try { resolvedTarget = fs.realpathSync(literalTarget); }
      catch (err) { console.warn("[BotManager] attachment realpath check failed:", err); }
      if (targetSt.isSymbolicLink() || !targetSt.isFile() || targetSt.nlink > 1 || resolvedTarget !== literalTarget || !inside(wtCwd, literalTarget)) {
        throw Object.assign(httpError(403, `工作副本附件路径不安全，已中止发送：${att.relPath}`), { code: FILE_ERROR_CODES.OUTSIDE_SCOPE });
      }
    }
    let mainBytes: Buffer | undefined;
    try { mainBytes = readProjectFile(mainCwd, project.projectId, att.relPath, true).bytes; }
    catch (err) { if (!isNotFoundFileErr(err)) throw err; }
    let wtBytes: Buffer | undefined;
    try { wtBytes = readProjectFile(wtCwd, project.projectId, att.relPath, true).bytes; }
    catch (err) { if (!isNotFoundFileErr(err)) throw err; }
    if (!mainBytes) {
      if (wtBytes) continue;
      throw Object.assign(httpError(404, `原附件缺失或无法读取，已中止发送首句：${att.name || att.relPath}`), { code: FILE_ERROR_CODES.NOT_FOUND });
    }
    if (!wtBytes) {
      try { writeVerifiedAttachmentFile(wtCwd, savedName, mainBytes); }
      catch (err) { throw Object.assign(httpError(500, `附件同步到工作副本失败，已中止发送：${att.name || att.relPath}`), { code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE, cause: err }); }
      continue;
    }
    if (wtBytes.equals(mainBytes)) continue;
    const staged = writeVerifiedAttachmentFile(wtCwd, `.sync-${randomUUID()}-${savedName}`, mainBytes);
    try {
      fs.renameSync(staged.absPath, literalTarget);
    } catch (err) {
      try { fs.unlinkSync(staged.absPath); } catch (cleanupErr) { console.warn("[BotManager] staged attachment cleanup failed:", cleanupErr); }
      throw Object.assign(httpError(500, `附件覆盖同步到工作副本失败，已中止发送：${att.name || att.relPath}`), { code: FILE_ERROR_CODES.WORKTREE_UNAVAILABLE, cause: err });
    }
  }
}

export function automationAllowed(entry: AcpEntryDescriptor): boolean {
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

export function extractThreadConclusion(
  store: TranscriptStore,
  thread: ThreadRecord,
  outcome: "ok" | "error" | "cancelled",
): string {
  const items = store.read(thread.threadId);
  const lastAssistant = [...items]
    .reverse()
    .find(
      (i): i is Extract<TranscriptItem, { type: "assistant" }> =>
        i.type === "assistant" &&
        typeof i.text === "string" &&
        i.text.trim().length > 0 &&
        !i.text.startsWith("[子代理完工回传]"),
    );
  if (lastAssistant) {
    const normalized = lastAssistant.text.trim().replace(/\s+/g, " ");
    const sentence = normalized.match(/^.{1,240}?(?:[。！？]|(?:\.\s)|$)/)?.[0]?.trim();
    if (sentence) return sentence.length > 240 ? sentence.slice(0, 239) + "…" : sentence;
    return normalized.length > 240 ? normalized.slice(0, 239) + "…" : normalized;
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

export function refreshIdleMemoryNote(
  botMemory: BotMemoryStoreApi | undefined,
  botId: string,
  summary: string,
): void {
  if (!botMemory || !summary.trim()) return;
  try {
    const doc = botMemory.readMemory(botId);
    const maxBytes = doc.maxBytes || BOT_MEMORY_MAX_BYTES;
    const autoPattern = /\n*<!-- auto:idle-rollover -->[\s\S]*?(?:<!-- \/auto:idle-rollover -->|$)/g;
    const manualContent = doc.content.replace(autoPattern, "").trimEnd();
    if (Buffer.byteLength(manualContent, "utf8") >= maxBytes) return;
    const prefix = manualContent ? manualContent + "\n\n" : "";
    const header = `${IDLE_MEM_START}\n## 最近换窗交接要点\n`;
    const footer = `\n${IDLE_MEM_END}`;
    const overhead = Buffer.byteLength(prefix + header + footer, "utf8");
    const budget = Math.min(1200, maxBytes - overhead);
    if (budget < 24) return;
    const clipped = truncateUtf8Bytes(summary.replace(/\s+/g, " ").trim(), budget);
    if (!clipped) return;
    botMemory.writeMemory(botId, prefix + header + clipped + footer);
  } catch (error) {
    console.warn(`[BotManager] refreshIdleMemoryNote failed for bot=${botId}:`, error);
  }
}

export function isIdleRolloverEligible(opts: {
  bot: BotRecord;
  thread: ThreadRecord | undefined;
  store: TranscriptStore;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (threadId: string) => boolean;
  nowMs: number;
  idleThresholdMs: number;
  idleTokenThreshold: number;
}): opts is {
  bot: BotRecord;
  thread: ThreadRecord;
  store: TranscriptStore;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (threadId: string) => boolean;
  nowMs: number;
  idleThresholdMs: number;
  idleTokenThreshold: number;
} {
  const { bot, thread, store, getEntry, isThreadBusy, nowMs, idleThresholdMs, idleTokenThreshold } = opts;
  if (bot.mode !== "persistent" || bot.status !== "idle" || !bot.activeThreadId) return false;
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
  if (measureThreadUsage(store, getEntry, thread, bot).used < idleTokenThreshold) return false;
  if (thread.usageUsed != null) return true;
  return store
    .read(thread.threadId)
    .some((i) => i.type === "user" || (i.type === "assistant" && !i.text.startsWith("[子代理完工回传]")));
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
      const archived = db.update(t.threadId, { archived: true });
      if (publish) bus.emit({ type: "thread-updated", thread: archived });
    }
  }
}

export async function performBotCompact(opts: {
  bot: BotRecord;
  thread: ThreadRecord;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  runNativeCompact: (
    threadId: string,
  ) => Promise<{ ok: boolean; beforeUsed?: number | null; afterUsed?: number | null; usageSize?: number | null; errorCode?: string | number }>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
}): Promise<boolean> {
  const { bot, thread, getEntry, runNativeCompact, patchBot } = opts;
  const count = bot.nativeCompactCount + 1;
  patchBot(bot.botId, { nativeCompactCount: count });
  let result;
  try {
    result = await runNativeCompact(thread.threadId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[BotManager] native compact failed for bot=${bot.botId} thread=${thread.threadId}:`, error);
    patchBot(bot.botId, { lastError: `原生压缩失败: ${detail}` });
    return false;
  }
  if (!result.ok) {
    const detail = result.errorCode != null ? `errorCode=${result.errorCode}` : "ok=false";
    console.warn(`[BotManager] native compact rejected for bot=${bot.botId} thread=${thread.threadId}: ${detail}`);
    patchBot(bot.botId, { lastError: `原生压缩未完成: ${detail}` });
  }
  const { beforeUsed, afterUsed } = result;
  const size = result.usageSize || thread.usageSize || resolveContextWindow(getEntry, thread, bot);
  if (
    result.ok &&
    beforeUsed != null &&
    afterUsed != null &&
    afterUsed < beforeUsed &&
    afterUsed / size < bot.postCompactRolloverRatio
  ) {
    patchBot(bot.botId, {
      status: "idle",
      lastError: null,
      lastUsed: afterUsed,
      lastSize: size,
      lastRatio: afterUsed / size,
    });
    return true;
  }
  return false;
}

export async function performBotRollover(opts: {
  bot: BotRecord;
  thread: ThreadRecord;
  store: TranscriptStore;
  handoffFile: string;
  getEntry: (entryId: string) => AcpEntryDescriptor | undefined;
  summarizeHandoff?: (threadId: string, prompt: string) => Promise<string | null>;
  botMemory?: BotMemoryStoreApi;
  archiveThread: (threadId: string) => Promise<void>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
  ensureIdleDoneEntry: (botId: string, thread: ThreadRecord) => void;
  createNextThread: (oldThreadId: string, turns: string[]) => Promise<void>;
  isIdle?: boolean;
  canWrite: () => boolean;
}): Promise<void> {
  const {
    bot,
    thread,
    store,
    handoffFile,
    getEntry,
    summarizeHandoff,
    botMemory,
    archiveThread,
    patchBot,
    ensureIdleDoneEntry,
    createNextThread,
    isIdle,
    canWrite,
  } = opts;
  if (!canWrite()) return;
  const old = thread.threadId;
  let summary: string | undefined;
  let handoffWarning = "";
  const entry = getEntry(bot.entryId);
  if (entry && automationAllowed(entry)) {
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
  if (isIdle && botMemory) {
    ensureIdleDoneEntry(bot.botId, thread);
    if (summary) refreshIdleMemoryNote(botMemory, bot.botId, summary);
  }
  if (!canWrite()) return;
  await archiveThread(old);
  if (!canWrite()) return;
  await createNextThread(old, turns);
}

export function upgradeLegacyBotDefaults(
  db: IndexDb,
  bus: EventBus,
  hydrate: (bot: BotRecord) => BotRecord,
  publish: boolean,
): void {
  const upgraded: BotRecord[] = [];
  db.transaction(() => {
    for (const existing of db.bots()) {
      const isLegacyDefault =
        (existing.compactTriggerRatio === 0.5 &&
          existing.postCompactRolloverRatio === 0.5 &&
          existing.fallbackRolloverRatio === 0.55) ||
        (existing.compactTriggerRatio === 0.6 &&
          existing.postCompactRolloverRatio === 0.58 &&
          existing.fallbackRolloverRatio === 0.65) ||
        (existing.compactTriggerRatio === 0.6 &&
          existing.postCompactRolloverRatio === 0.6 &&
          existing.fallbackRolloverRatio === 0.65) ||
        (existing.compactTriggerRatio === 0.85 &&
          (existing.postCompactRolloverRatio === 0.8 || existing.postCompactRolloverRatio === 0.85) &&
          existing.fallbackRolloverRatio === 0.85);
      if (isLegacyDefault) {
        upgraded.push(
          db.updateBot(existing.botId, {
            compactTriggerRatio: DEFAULT_ROLLOVER_RATIO,
            postCompactRolloverRatio: DEFAULT_ROLLOVER_RATIO,
            fallbackRolloverRatio: DEFAULT_ROLLOVER_RATIO,
          }),
        );
      }
    }
  });
  if (publish) {
    for (const bot of upgraded) bus.emit({ type: "bot-updated", bot: hydrate(bot) });
  }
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
  } catch (error) {
    console.warn(`[BotManager] cleanup pending-callbacks failed for bot=${id}:`, error);
  }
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
}): string {
  const { db, store, botMemory, getTouchedFilesCount, botId, thread, outcome, source, parentThreadId } = opts;
  const conclusion = extractThreadConclusion(store, thread, outcome);
  if (!botMemory) return conclusion;
  const task = extractLatestTask(store, thread.threadId);
  const touchedFilesCount = getTouchedFilesCount?.(thread.threadId) ?? db.touched(thread.threadId).length;
  try {
    botMemory.appendDoneEntry(botId, {
      timestamp: now(),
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

export function resolveParentBotThread(opts: {
  thread: ThreadRecord;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  findBot: (id?: string | null) => BotRecord | undefined;
  getParentThreadId?: (threadId: string) => string | null | undefined;
}): { bot: BotRecord; parentThread: ThreadRecord } | undefined {
  const { thread, findThread, findBot, getParentThreadId } = opts;
  const visited = new Set<string>([thread.threadId]);
  let cursor = thread.parentThreadId ?? getParentThreadId?.(thread.threadId);
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = findThread(cursor);
    if (!parent) return undefined;
    if (parent.originKind === "bot" && parent.botId) {
      const bot = findBot(parent.botId);
      return bot ? { bot, parentThread: parent } : undefined;
    }
    cursor = parent.parentThreadId ?? getParentThreadId?.(parent.threadId);
  }
  return undefined;
}

export async function handleBotSubagentSettled(opts: {
  root: string;
  db: IndexDb;
  store: TranscriptStore;
  bus: EventBus;
  botMemory?: BotMemoryStoreApi;
  getTouchedFilesCount?: (threadId: string) => number;
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  serialBotState: <T>(botId: string, action: () => Promise<T>) => Promise<T>;
  bot: BotRecord;
  parentThread: ThreadRecord;
  subagentThread: ThreadRecord;
  outcome: "ok" | "error" | "cancelled";
}): Promise<void> {
  const {
    root,
    db,
    store,
    bus,
    botMemory,
    getTouchedFilesCount,
    findBot,
    findThread,
    serialBotState,
    bot,
    parentThread,
    subagentThread,
    outcome,
  } = opts;
  const conclusion = recordBotDoneEntry({
    db,
    store,
    botMemory,
    getTouchedFilesCount,
    botId: bot.botId,
    thread: subagentThread,
    outcome,
    source: "subagent",
    parentThreadId: parentThread.threadId,
  });
  await serialBotState(bot.botId, async () => {
    const latestBot = findBot(bot.botId);
    if (!latestBot || latestBot.mode !== "persistent") return;
    const statusLabel = outcome === "ok" ? "完成" : outcome === "cancelled" ? "已取消" : "失败";
    const activeThread = latestBot.activeThreadId ? findThread(latestBot.activeThreadId) : undefined;
    if (!activeThread || activeThread.archived) {
      enqueuePendingCallback(root, latestBot.botId, {
        subagentThreadId: subagentThread.threadId,
        title: subagentThread.title,
        statusLabel,
        conclusion,
        settledAt: now(),
      });
      return;
    }
    const originProjectId = subagentThread.projectId || activeThread.projectId;
    const originProject = db.projects().find((p) => p.projectId === originProjectId);
    const completedAt = now();
    const callbackItem: TranscriptItem = {
      itemId: randomUUID(),
      threadId: activeThread.threadId,
      createdAt: completedAt,
      type: "assistant",
      status: "completed",
      text: `[子代理完工回传] 「${subagentThread.title}」(${statusLabel})：${conclusion}`,
      sourceOrigin: {
        machineId: originProject?.machineId ?? "local",
        projectId: originProject?.projectId ?? originProjectId,
        threadId: subagentThread.threadId,
      },
    };
    store.append(callbackItem);
    bus.emit({ type: "transcript-item", item: callbackItem });
  });
}

export async function runIdleSweepCycle(opts: {
  canWrite: () => boolean;
  listBots: () => BotRecord[];
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  hasBotStateLock: (botId: string) => boolean;
  hasThreadLock: (threadId: string) => boolean;
  queues: Map<string, { thread: ThreadRecord; deliveries: Map<string, Promise<void>> }>;
  store: TranscriptStore;
  getEntry: (id: string) => AcpEntryDescriptor | undefined;
  isThreadBusy: (id: string) => boolean;
  nowFn: () => number;
  idleThresholdMs: number;
  idleTokenThreshold: number;
  serialThread: <T>(threadId: string, action: () => Promise<T>) => Promise<T>;
  rollover: (bot: BotRecord, thread: ThreadRecord, opts: { isIdle: boolean; canWrite: () => boolean }) => Promise<void>;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
}): Promise<void> {
  const {
    canWrite,
    listBots,
    findBot,
    findThread,
    hasBotStateLock,
    hasThreadLock,
    queues,
    store,
    getEntry,
    isThreadBusy,
    nowFn,
    idleThresholdMs,
    idleTokenThreshold,
    serialThread,
    rollover,
    patchBot,
  } = opts;
  if (!canWrite()) return;
  for (const candidate of listBots()) {
    if (!canWrite()) return;
    if (hasBotStateLock(candidate.botId) || queues.has(candidate.botId)) continue;
    const candidateThread = findThread(candidate.activeThreadId);
    if (!candidateThread || hasThreadLock(candidateThread.threadId)) continue;
    if (
      !isIdleRolloverEligible({
        bot: candidate,
        thread: candidateThread,
        store,
        getEntry,
        isThreadBusy,
        nowMs: nowFn(),
        idleThresholdMs,
        idleTokenThreshold,
      })
    ) {
      continue;
    }
    const deliveries = new Map<string, Promise<void>>();
    await serialThread(candidateThread.threadId, async () => {
      if (!canWrite()) return;
      const bot = findBot(candidate.botId);
      if (!bot || bot.enabled === false || queues.has(bot.botId)) return;
      const thread = findThread(bot.activeThreadId);
      if (
        !thread ||
        !isIdleRolloverEligible({
          bot,
          thread,
          store,
          getEntry,
          isThreadBusy,
          nowMs: nowFn(),
          idleThresholdMs,
          idleTokenThreshold,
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
      }
    });
    await Promise.allSettled(deliveries.values());
  }
}

export async function settleBotPrimaryThread(opts: {
  thread: ThreadRecord;
  outcome: "ok" | "error" | "cancelled";
  getBot: (id: string) => BotRecord;
  findBot: (id?: string | null) => BotRecord | undefined;
  patchBot: (id: string, values: Partial<BotRecord>) => void;
  recordDone: (botId: string, thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => void;
  archiveThread: (threadId: string) => Promise<void>;
  isThreadBusy: (threadId: string) => boolean;
  store: TranscriptStore;
  getEntry: (id: string) => AcpEntryDescriptor | undefined;
  hasRuntimeCompactCommand?: (threadId: string) => boolean;
  runNativeCompact: (
    threadId: string,
  ) => Promise<{ ok: boolean; beforeUsed?: number | null; afterUsed?: number | null; usageSize?: number | null; errorCode?: string | number }>;
  rollover: (bot: BotRecord, thread: ThreadRecord, opts: { canWrite: () => boolean }) => Promise<void>;
  queues: Map<string, { thread: ThreadRecord; deliveries: Map<string, Promise<void>> }>;
  serialThread: <T>(threadId: string, action: () => Promise<T>) => Promise<T>;
  willContinueCloseout?: boolean;
}): Promise<void> {
  if (opts.outcome === "ok" && opts.willContinueCloseout) return;
  const {
    thread,
    outcome,
    getBot,
    findBot,
    patchBot,
    recordDone,
    archiveThread,
    isThreadBusy,
    store,
    getEntry,
    hasRuntimeCompactCommand,
    runNativeCompact,
    rollover,
    queues,
    serialThread,
  } = opts;
  const id = thread.botId!;
  const deliveries = new Map<string, Promise<void>>();
  const errors: unknown[] = [];
  await serialThread(thread.threadId, async () => {
    const bot = getBot(id);
    recordDone(id, thread, outcome);
    if (bot.mode === "oneshot" && outcome === "ok") await archiveThread(thread.threadId);
    if (bot.activeThreadId !== thread.threadId || isThreadBusy(thread.threadId)) return;
    const currentUserCount = () => store.read(thread.threadId).filter((i) => i.type === "user").length;
    const settledUserCount = currentUserCount();
    if (bot.enabled === false || bot.mode !== "persistent" || outcome !== "ok") {
      patchBot(id, { status: outcome === "error" ? "error" : "idle", lastError: thread.errorMessage ?? null });
      return;
    }
    const { used, size } = measureThreadUsage(store, getEntry, thread, bot);
    const ratio = used / size;
    const usage = { lastUsed: used, lastSize: size, lastRatio: Math.min(2, ratio) };
    const botEntry = getEntry(bot.entryId);
    const maintenanceAutomationAllowed = !!botEntry && automationAllowed(botEntry);
    const canCompact =
      maintenanceAutomationAllowed &&
      (botEntry?.capabilities.nativeCompact === true || hasRuntimeCompactCommand?.(thread.threadId) === true) &&
      bot.nativeCompactCount < bot.maxNativeCompacts;
    const compact = canCompact && ratio >= bot.compactTriggerRatio;
    const fallback =
      !canCompact &&
      (ratio >= bot.fallbackRolloverRatio || (bot.nativeCompactCount > 0 && ratio >= bot.postCompactRolloverRatio));
    if (!compact && !fallback) {
      patchBot(id, { ...usage, status: "idle" });
      return;
    }
    const hasNewUserActivity = () => currentUserCount() > settledUserCount;
    if (hasNewUserActivity()) return;
    queues.set(id, { thread, deliveries });
    try {
      patchBot(id, { ...usage, status: "maintaining" });
      const compacted =
        compact &&
        (await performBotCompact({
          bot,
          thread,
          getEntry,
          runNativeCompact,
          patchBot,
        }));
      if (!compacted && !hasNewUserActivity()) {
        await rollover(bot, thread, { canWrite: () => !hasNewUserActivity() });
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
  for (const result of await Promise.allSettled(deliveries.values())) {
    if (result.status === "rejected") errors.push(result.reason);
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
  const { context, pendingState } = buildPrimaryBotBootstrap({
    bot,
    root,
    recipeFile,
    handoffFile,
    previous,
    turns,
    store,
    botMemory,
  });
  const previousThread = bot.activeThreadId ? findThread(previous) : undefined;
  const project = resolveTargetProject(bot);
  let thread!: ThreadRecord;
  db.transaction(() => {
    thread = db.createThread(project.projectId, bot.entryId, bot.name, previousThread?.modelId ?? bot.modelId, {
      originKind: "bot",
      originId: bot.botId,
      botId: bot.botId,
      bootstrapContext: context,
      previousThreadId: previous,
    });
    db.updateBot(bot.botId, {
      activeThreadId: thread.threadId,
      previousThreadId: previous ?? null,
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
}): BotRecord {
  const { db, bus, root, recipePath, readBindings, writeBindings, hydrate, checkEntry, req: rawReq } = opts;
  const { recipeContent, enabled, projectId, useWorktree, worktreeBaseBranch, effort, ...req } = rawReq;
  checkEntry(req.entryId, req.mode);
  if (projectId) db.project(projectId);
  const parsedModel = typeof req.modelId === "string" ? splitLegacyModelEffort(req.modelId) : undefined;
  const normalizedModelId = parsedModel ? parsedModel.modelId : req.modelId;
  const effectiveEffort = effort !== undefined ? effort : parsedModel?.effort;
  fs.mkdirSync(path.join(root, "recipes"), { recursive: true });
  const bindings = readBindings();
  let bot!: BotRecord;
  db.transaction(() => {
    bot = db.createBot({
      allowedCommands: [],
      maxNativeCompacts: 2,
      compactTriggerRatio: DEFAULT_ROLLOVER_RATIO,
      postCompactRolloverRatio: DEFAULT_ROLLOVER_RATIO,
      fallbackRolloverRatio: DEFAULT_ROLLOVER_RATIO,
      ...req,
      ...(req.modelId !== undefined ? { modelId: normalizedModelId } : {}),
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
  const { enabled, projectId, useWorktree, worktreeBaseBranch, effort, ...dbPatch } = patch;
  if (!Object.values(patch).some((v) => v !== undefined)) throw httpError(400, "助手设置不能为空");
  if (enabled !== false || Object.entries(patch).some(([key, value]) => key !== "enabled" && value !== undefined)) {
    checkEntry(dbPatch.entryId ?? bot.entryId, dbPatch.mode ?? bot.mode, id);
  }
  if (projectId) db.project(projectId);
  const parsedModel = typeof dbPatch.modelId === "string" ? splitLegacyModelEffort(dbPatch.modelId) : undefined;
  const normalizedPatch = parsedModel ? { ...dbPatch, modelId: parsedModel.modelId } : dbPatch;
  const effectiveEffort = effort !== undefined ? effort : parsedModel?.effort;
  const bindingChanged =
    (enabled !== undefined && enabled !== bot.enabled) ||
    (projectId !== undefined && (projectId ?? null) !== (bot.projectId ?? null)) ||
    (useWorktree !== undefined && useWorktree !== Boolean(bot.useWorktree)) ||
    (worktreeBaseBranch !== undefined && (worktreeBaseBranch ?? null) !== (bot.worktreeBaseBranch ?? null)) ||
    (effectiveEffort !== undefined && (effectiveEffort ?? null) !== (bot.effort ?? null));
  const resetSession =
    (projectId !== undefined && (projectId ?? null) !== (bot.projectId ?? null)) ||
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
  const updated = patchBot(
    id,
    resetSession && bot.activeThreadId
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

export async function deliverBotMessageTurn(opts: {
  id: string;
  bot: BotRecord;
  thread: ThreadRecord;
  req: SendBotMessageRequest;
  appliedPermission: boolean;
  db: IndexDb;
  isThreadBusy: (threadId: string) => boolean;
  setThreadPermission?: (threadId: string, mode: NonNullable<SendBotMessageRequest["permissionMode"]>) => void;
  startThreadTurn: (args: {
    thread: ThreadRecord;
    text: string;
    requestId?: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"]; createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
  }) => Promise<{ runId: string }>;
  enqueueThreadTurn: (args: {
    threadId: string;
    text: string;
    requestId: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"]; createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
  }) => Promise<{ runId: string }>;
  patchBot: (id: string, values: Partial<BotRecord>) => BotRecord;
  worktree?: WorktreeMeta;
}): Promise<SendBotMessageResponse> {
  const {
    id,
    bot,
    thread,
    req,
    appliedPermission,
    db,
    isThreadBusy,
    setThreadPermission,
    startThreadTurn,
    enqueueThreadTurn,
    patchBot,
  } = opts;
  if (req.permissionMode && !appliedPermission) {
    if (isThreadBusy(thread.threadId)) throw httpError(409, "助手正在运行，等本轮结束后再修改权限");
    setThreadPermission!(thread.threadId, req.permissionMode);
  }
  const project = (() => {
    try { return db.project(thread.projectId); } catch { return undefined; }
  })();
  const activeWorktree = opts.worktree ?? (thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree;
  if (req.attachments?.length && project && activeWorktree?.status === "active") {
    syncMainAttachmentsToWorktree(project, activeWorktree, req.attachments);
  }
  const sourceOrigin = project
    ? { machineId: project.machineId, projectId: thread.projectId, threadId: thread.threadId }
    : { projectId: thread.projectId, threadId: thread.threadId };
  const stampedAttachments = req.attachments?.map((att) => (att.sourceOrigin ? att : { ...att, sourceOrigin }));
  const queued = isThreadBusy(thread.threadId);
  const composedText =
    req.docRef?.relPath && !req.text.includes(`【引用知识库：${req.docRef.relPath}】`)
      ? `【引用知识库：${req.docRef.relPath}】\n（可用 kb_read 工具或 syn kb read ${JSON.stringify(req.docRef.relPath)} 读取全文）\n${req.text.trim() || "请基于这篇文档给我梳理结论和下一步建议"}`
      : req.text;
  const turnExtras = {
    ...(req.effort !== undefined ? { effort: req.effort } : bot.effort !== undefined ? { effort: bot.effort } : {}),
    ...(req.createdBy ? { createdBy: req.createdBy } : {}),
    ...(req.workflowIds?.length ? { workflowIds: req.workflowIds } : {}),
    ...(req.referencedThreadIds?.length ? { referencedThreadIds: req.referencedThreadIds } : {}),
  };
  try {
    const { runId } = queued
      ? await enqueueThreadTurn({
          threadId: thread.threadId,
          text: composedText,
          requestId: req.requestId,
          attachments: stampedAttachments,
          creationSource: req.creationSource ?? "bot",
          ...turnExtras,
        })
      : await startThreadTurn({
          thread,
          text: composedText,
          requestId: req.requestId,
          attachments: stampedAttachments,
          creationSource: req.creationSource ?? "bot",
          ...turnExtras,
        });
    const response: SendBotMessageResponse = {
      bot: patchBot(id, { status: "running", lastError: null }),
      thread,
      runId,
      queued,
      deduplicated: false,
    };
    db.sql
      .prepare("INSERT INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)")
      .run("bot:" + id, req.requestId, runId, JSON.stringify(response), now());
    return response;
  } catch (error) {
    patchBot(id, { status: "error", lastError: String(error) });
    throw error;
  }
}


