import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  mergeManagedGlobalRulesContent,
  stripRetiredGlobalRuleBlocks,
} from "../../infra/config/globalRulesDistribute";
import type { BotMemoryStoreApi } from "../../shared/contracts/botMemory";
import type { RoomMember } from "../../shared/contracts/rooms";
import type { BotRecord, ProjectRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { httpError, now } from "../db";
import { classifyUserTranscriptItem } from "../agent/userOriginPolicy";
import type { EventBus } from "../eventBus";
import type { TranscriptStore } from "../transcriptStore";
import {
  readPendingCallbacks,
  writePendingCallbacks,
  type PendingCallback,
  type PendingCallbacksState,
} from "./pendingCallbacksStore";
import { matchesBindingEpoch, pendingCallbackScopeKey } from "./botBindingEpoch";
import { extractReadableBotMemoryBody } from "./botMemoryValidation";

export const BOT_MEMORY_MAX_BYTES = 8192;
export const IDLE_MEM_START = "<!-- auto:idle-rollover -->";
export const IDLE_MEM_END = "<!-- /auto:idle-rollover -->";
export const HANDOFF_PROMPT =
  "请用简短的中文交接单记录未完事项、近期定论与改口、关键文件入口。仅根据当前会话，保留原文中的路径。";
export const SUBAGENT_CALLBACK_PREFIX = "[子代理完工回传]";

const BOOTSTRAP_CHAR_BUDGET = 40_000;
const ROOM_MEMORY_EXCERPT_LIMIT = 8_000;
const MAX_CARRIED_COMPLETED_CALLBACKS = 12;
const SUBAGENT_THREAD_ID_TAG_RE = /(?:\bsubagentThreadId|\bthreadId)\s*[:=]\s*([a-zA-Z0-9_-]+)/i;
const SUBAGENT_RUN_ID_TAG_RE = /(?:运行编号[：:]\s*|\brunId\s*[:=]\s*)([a-zA-Z0-9_.:-]+)/i;
const SUBAGENT_CB_ITEM_ID_RE = /^subagent-cb:([^:]+):(.+)$/;

export function makeSubagentCallbackItemId(subagentThreadId: string, runId?: string): string {
  const cleanRun = runId?.trim();
  const cleanTid = subagentThreadId.trim();
  if (cleanTid && cleanRun) return `subagent-cb:${cleanTid}:${cleanRun}`;
  return randomUUID();
}

export interface NormalizedSubagentCallback {
  subagentThreadId?: string;
  runId?: string;
  completedAt: string;
  body: string;
  text: string;
  pairKey?: string;
  bodyKey: string;
}

export function formatPendingCallbackBody(cb: Pick<PendingCallback, "title" | "statusLabel" | "conclusion" | "runId">): string {
  return `「${cb.title}」(${cb.statusLabel})：${cb.conclusion}`;
}

export function subagentCallbackPairKey(subagentThreadId: string, completedAt: string, runId?: string): string {
  const cleanRun = runId?.trim();
  if (cleanRun) return `run:${subagentThreadId.trim()}|${cleanRun}`;
  return `${subagentThreadId.trim()}|${completedAt.trim()}`;
}

export function normalizeCallbackBodyKey(body: string): string {
  return body.replace(/\s+/g, " ").trim();
}

/**
 * Extract recent completed `[子代理完工回传]` transcript entries from a session,
 * deduplicated by `(subagentThreadId, completedAt)` when thread identity is known
 * (and by normalized body when legacy entries lack explicit subagent thread identity).
 */
export function extractCompletedSubagentCallbacks(
  items: readonly TranscriptItem[],
  parentThreadId?: string,
): NormalizedSubagentCallback[] {
  const result: NormalizedSubagentCallback[] = [];
  const seenPairs = new Set<string>();
  const seenBodies = new Set<string>();
  for (const item of items) {
    if (item.type !== "assistant" || item.status === "error") continue;
    const trimmed = item.text.trim();
    if (!trimmed.startsWith(SUBAGENT_CALLBACK_PREFIX)) continue;
    const body = trimmed.slice(SUBAGENT_CALLBACK_PREFIX.length).trim();
    if (!body || (body.startsWith("另有 ") && body.includes("归档至完工单 done.md"))) continue;
    const originTid =
      item.sourceOrigin?.threadId && item.sourceOrigin.threadId !== (parentThreadId ?? item.threadId)
        ? item.sourceOrigin.threadId
        : undefined;
    const itemIdMatch = SUBAGENT_CB_ITEM_ID_RE.exec(item.itemId ?? "");
    const tagTid = SUBAGENT_THREAD_ID_TAG_RE.exec(body)?.[1];
    const subagentThreadId = originTid ?? itemIdMatch?.[1] ?? tagTid;
    const runId = itemIdMatch?.[2]?.trim() ?? SUBAGENT_RUN_ID_TAG_RE.exec(body)?.[1]?.trim();
    const completedAt = typeof item.createdAt === "string" ? item.createdAt.trim() : "";
    const hasIdentity = Boolean(subagentThreadId || runId || completedAt);
    const pairKey = hasIdentity ? subagentCallbackPairKey(subagentThreadId ?? "", completedAt, runId) : undefined;
    const bodyKey = normalizeCallbackBodyKey(body);
    if (pairKey) {
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
    } else {
      if (seenBodies.has(bodyKey)) continue;
      seenBodies.add(bodyKey);
    }
    result.push({
      ...(subagentThreadId ? { subagentThreadId } : {}),
      ...(runId ? { runId } : {}),
      completedAt,
      body,
      text: `${SUBAGENT_CALLBACK_PREFIX} ${body}`,
      ...(pairKey ? { pairKey } : {}),
      bodyKey,
    });
  }
  return result.slice(-MAX_CARRIED_COMPLETED_CALLBACKS);
}

/**
 * Uniformly merge and deduplicate `pendingCallbacks` with recent completed `[子代理完工回传]`
 * items from the previous session by `(subagentThreadId, completedAt)` (plus normalized body fallback).
 */
export function mergeSubagentCallbacksForHandoff(opts: {
  pendingState: PendingCallbacksState;
  previousItems?: readonly TranscriptItem[];
  parentThreadId?: string;
}): {
  pendingItems: PendingCallback[];
  historyCallbacks: NormalizedSubagentCallback[];
  overflowCount: number;
} {
  const { pendingState, previousItems, parentThreadId } = opts;
  const dedupedPending: PendingCallback[] = [];
  const seenPairs = new Set<string>();
  const seenLegacyBodies = new Set<string>();

  for (const cb of pendingState.items) {
    const subTid = cb.subagentThreadId.trim();
    const settledAt = cb.settledAt.trim();
    const runId = cb.runId?.trim();
    const hasIdentity = Boolean(subTid || runId || settledAt);
    const pairKey = hasIdentity ? subagentCallbackPairKey(subTid, settledAt, runId) : undefined;
    const bodyKey = normalizeCallbackBodyKey(formatPendingCallbackBody(cb));
    if (pairKey) {
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
    } else {
      if (seenLegacyBodies.has(bodyKey)) continue;
      seenLegacyBodies.add(bodyKey);
    }
    dedupedPending.push(cb);
  }

  const historyCallbacks: NormalizedSubagentCallback[] = [];
  if (previousItems?.length) {
    for (const cb of extractCompletedSubagentCallbacks(previousItems, parentThreadId)) {
      if (cb.pairKey) {
        if (seenPairs.has(cb.pairKey)) continue;
        seenPairs.add(cb.pairKey);
      } else {
        if (seenLegacyBodies.has(cb.bodyKey)) continue;
        seenLegacyBodies.add(cb.bodyKey);
      }
      historyCallbacks.push(cb);
    }
  }

  return {
    pendingItems: dedupedPending,
    historyCallbacks,
    overflowCount: pendingState.overflowCount,
  };
}

export function safeId(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw httpError(400, "无效的文件标识");
  return id;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let out = text.slice(0, lo);
  if (out.length > 0 && out.charCodeAt(out.length - 1) >= 0xd800 && out.charCodeAt(out.length - 1) <= 0xdbff) {
    out = out.slice(0, -1);
  }
  return out;
}

export function excerpt(text: string, limit: number, headRatio = 0.5): string {
  if (text.length <= limit) return text;
  const marker = "\n……\n";
  if (limit <= marker.length) return text.slice(0, Math.max(0, limit));
  const avail = limit - marker.length;
  const head = Math.max(0, Math.min(avail, Math.floor(avail * headRatio)));
  const tail = Math.max(0, avail - head);
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

/**
 * Clip a single turn while preserving the user/dispatch message (with itemId and trailing correction)
 * first, trimming the assistant portion before touching the user's text.
 */
function clipTurnPreservingUser(turn: string, limit: number): string {
  if (turn.length <= limit) return turn;
  const splitIdx = turn.indexOf("\n\n助手：");
  if (splitIdx > 0) {
    const userPart = turn.slice(0, splitIdx);
    const assistantPart = turn.slice(splitIdx + 2);
    if (userPart.length + 32 <= limit) {
      const assistantBudget = Math.max(24, limit - userPart.length - 2);
      return userPart + "\n\n" + excerpt(assistantPart, assistantBudget, 0.4);
    }
    const userBudget = Math.max(Math.min(userPart.length, Math.floor(limit * 0.78)), limit - 120);
    const clippedUser = excerpt(userPart, Math.min(limit, userBudget), 0.45);
    const remaining = limit - clippedUser.length - 2;
    if (remaining >= 40) {
      return clippedUser + "\n\n" + excerpt(assistantPart, remaining, 0.4);
    }
    return clippedUser;
  }
  return excerpt(turn, limit, 0.45);
}

function packRecentTurnsWithinBudget(turns: readonly string[], budget: number): string {
  if (budget <= 0 || !turns.length) return "";
  const full = turns.join("\n\n");
  if (full.length <= budget) return full;
  const latest = turns[turns.length - 1]!;
  if (turns.length === 1 || latest.length >= budget) {
    return clipTurnPreservingUser(latest, budget);
  }
  const packed: string[] = [latest];
  let used = latest.length;
  for (let i = turns.length - 2; i >= 0; i--) {
    const cand = turns[i]!;
    const sep = 2;
    if (used + sep + cand.length <= budget) {
      packed.unshift(cand);
      used += sep + cand.length;
    } else {
      const rem = budget - used - sep;
      if (rem >= 160) {
        packed.unshift(clipTurnPreservingUser(cand, rem));
      }
      break;
    }
  }
  return packed.join("\n\n");
}

export function lastTurns(items: TranscriptItem[], room = false): string[] {
  const turns: string[][] = [];
  let skipAutomatedTurn = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === "user") {
      const origin = classifyUserTranscriptItem(item, {
        prevItem: i > 0 ? items[i - 1] ?? null : null,
        itemIndex: i,
      });
      const roomPrompt = room && item.creationSource === "room";
      if (!item.text.trim() || item.hidden || (!roomPrompt && origin?.kind === "automated")) {
        skipAutomatedTurn = true;
        continue;
      }
      skipAutomatedTurn = false;
      turns.push([]);
      if (turns.length > 4) turns.shift();
      const prefix =
        roomPrompt ? `讨论组提问 (itemId: ${item.itemId})：` : origin?.kind === "relayed"
          ? origin.relaySource === "room_dispatch"
            ? `[讨论组拍板派发] (itemId: ${item.itemId})：`
            : `代转 (itemId: ${item.itemId})：`
          : `用户 (itemId: ${item.itemId})：`;
      // Use head+tail preservation favoring tail slightly so late corrections are never dropped.
      turns[turns.length - 1].push(prefix + excerpt(item.text, 1800, 0.45));
      continue;
    }
    if (item.type === "assistant" && !item.text.startsWith(SUBAGENT_CALLBACK_PREFIX) && !skipAutomatedTurn && turns.length) {
      turns[turns.length - 1].push("助手：" + excerpt(item.text, 2000, 0.45));
    }
  }
  return turns.map((turn) => turn.join("\n\n"));
}

export function collectRecentTurns(
  first: ThreadRecord, store: TranscriptStore, findThread: (id: string) => ThreadRecord | undefined,
  initial?: string[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  let cursor: ThreadRecord | undefined = first;
  while (cursor && result.length < 4 && !seen.has(cursor.threadId)) {
    if (cursor.originKind !== first.originKind || cursor.botId !== first.botId ||
      cursor.projectId !== first.projectId || !matchesBindingEpoch(first.bindingEpoch, cursor.bindingEpoch) ||
      (first.originKind === "room" && cursor.originId !== first.originId)) break;
    seen.add(cursor.threadId);
    const turns = cursor === first && initial ? initial : lastTurns(store.read(cursor.threadId), first.originKind === "room");
    result.unshift(...turns.slice(result.length - 4));
    if (result.length === 4 || !cursor.previousThreadId) break;
    cursor = findThread(cursor.previousThreadId);
  }
  return result;
}

function uniqueSummary(raw: string, existing: string): string {
  // 降级交接单本身只是原话摘录，不能再与原话叠加。
  if (raw.includes("# 交接单\n\n近期对话摘录")) return "";
  return raw.split("\n").filter((line) => !line.trim() || !existing.includes(line.trim())).join("\n").trim();
}

export function buildFallbackHandoff(turns: string[]): string {
  if (!turns.length) return "# 交接单\n\n近期对话摘录\n\n暂无对话记录。";
  const formatted = turns.map((turn, idx) => {
    const isLatest = idx === turns.length - 1;
    // Head+tail preserve user text, itemId, and trailing corrections without exceeding fallback budget.
    return clipTurnPreservingUser(turn, isLatest ? 800 : 400);
  });
  return "# 交接单\n\n近期对话摘录\n\n" + formatted.join("\n\n");
}

export function buildPersistentBotCarryoverBlocks(opts: {
  botId: string;
  bindingEpoch?: string | null;
  root: string;
  botMemory?: BotMemoryStoreApi;
  includePendingCallbacks?: boolean;
  pendingStateOverride?: PendingCallbacksState;
  previousItems?: readonly TranscriptItem[];
  parentThreadId?: string;
  includeHistoryCallbacks?: boolean;
}): {
  memoryBlock: string;
  pendingBlock: string;
  pendingState: PendingCallbacksState;
  historyCallbacks: NormalizedSubagentCallback[];
} {
  const memoryBlock = readBoundedBotMemoryBlock(opts.botMemory, opts.botId);
  if (opts.includePendingCallbacks === false) {
    return {
      memoryBlock,
      pendingBlock: "",
      pendingState: { items: [], overflowCount: 0 },
      historyCallbacks: [],
    };
  }
  const cbScope = pendingCallbackScopeKey(opts.botId, opts.bindingEpoch);
  const rawPendingState = opts.pendingStateOverride ?? readPendingCallbacks(opts.root, cbScope);
  const merged = mergeSubagentCallbacksForHandoff({
    pendingState: rawPendingState,
    previousItems: opts.previousItems,
    parentThreadId: opts.parentThreadId,
  });
  const pendingState: PendingCallbacksState = {
    items: merged.pendingItems,
    overflowCount: merged.overflowCount,
  };
  const pendingLines = pendingState.items.map((cb) => `- ${formatPendingCallbackBody(cb)}`);
  if (pendingState.overflowCount > 0) {
    pendingLines.push(
      `- （另有 ${pendingState.overflowCount} 条更早的子代理完工回传已归档至完工单 done.md，请通过 read_bot_done_log 回查完整记录）`,
    );
  }
  const sections: string[] = [];
  if (pendingLines.length) {
    sections.push("# 待接收子代理完工回传\n\n" + pendingLines.join("\n"));
  }
  if (opts.includeHistoryCallbacks && merged.historyCallbacks.length) {
    const historyLines = merged.historyCallbacks.map(
      (cb) => `- ${cb.body}${cb.subagentThreadId ? ` (threadId=${cb.subagentThreadId})` : ""}`,
    );
    sections.push("# 近期已完成子代理完工回传\n\n" + historyLines.join("\n"));
  }
  const pendingBlock = sections.length ? "\n\n" + sections.join("\n\n") : "";
  return { memoryBlock, pendingBlock, pendingState, historyCallbacks: merged.historyCallbacks };
}

/**
 * Shared bootstrap builder for manual handoff of an active persistent bot thread,
 * carrying over recipe, bounded 8KB thin memory, and pending subagent callbacks snapshot
 * (without draining the pending queue until thread creation succeeds).
 */
export function buildManualPersistentBotHandoffBootstrap(opts: {
  botId: string;
  root: string;
  recipeContent?: string;
  handoffContextText: string;
  note?: string;
  botMemory?: BotMemoryStoreApi;
  pendingStateOverride?: PendingCallbacksState;
  previousItems?: readonly TranscriptItem[];
  parentThreadId?: string;
}): { context: string; pendingState: PendingCallbacksState } {
  const {
    botId,
    root,
    recipeContent,
    handoffContextText,
    note,
    botMemory,
    pendingStateOverride,
    previousItems,
    parentThreadId,
  } = opts;
  const includeHistoryCallbacks =
    Boolean(previousItems?.length) && !handoffContextText.includes("【近期已完成子代理完工回传】");
  const { memoryBlock, pendingBlock, pendingState } = buildPersistentBotCarryoverBlocks({
    botId,
    root,
    botMemory,
    includePendingCallbacks: true,
    pendingStateOverride,
    previousItems,
    parentThreadId,
    includeHistoryCallbacks,
  });
  const trimmedRecipe = recipeContent?.trim() ?? "";
  const recipeHeading = trimmedRecipe ? "# 固定配方\n\n" : "";
  const noteBlock = note?.trim() ? "\n\n" + note.trim() : "";
  const handoffHeading = handoffContextText ? "\n\n" : "";
  const fixedLen =
    recipeHeading.length +
    memoryBlock.length +
    pendingBlock.length +
    handoffHeading.length +
    handoffContextText.length +
    noteBlock.length;
  const recipeBudget = Math.max(0, BOOTSTRAP_CHAR_BUDGET - fixedLen);
  const recipeBlock = trimmedRecipe
    ? recipeHeading + (trimmedRecipe.length > recipeBudget ? excerpt(trimmedRecipe, recipeBudget, 0.5) : trimmedRecipe)
    : "";
  const prefix = [recipeBlock, memoryBlock.trim(), pendingBlock.trim()].filter(Boolean).join("\n\n");
  const context = [prefix, handoffContextText, note?.trim() || undefined].filter(Boolean).join("\n\n");
  return { context, pendingState };
}

function validCallbackIsoTimestamp(raw: string): string {
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw) && Number.isFinite(Date.parse(raw))) {
    return raw;
  }
  return now();
}

/**
 * Flush and clear pending subagent callbacks onto a newly created primary bot thread.
 * Must ONLY be called after the new thread has been durably created (never on failure or room subchannels).
 * Throws if clearing the pending-callbacks file fails so callers can record retry state instead of swallowing.
 */
export function consumePersistentBotPendingCallbacks(opts: {
  root: string;
  botId: string;
  bindingEpoch?: string | null;
  threadId: string;
  project: Pick<ProjectRecord, "machineId" | "projectId">;
  pendingState: PendingCallbacksState;
  store: TranscriptStore;
  bus: EventBus;
}): void {
  const { root, botId, bindingEpoch, threadId, project, pendingState, store, bus } = opts;
  const cbScope = pendingCallbackScopeKey(botId, bindingEpoch);
  const deduped = mergeSubagentCallbacksForHandoff({ pendingState });
  if (!deduped.pendingItems.length && deduped.overflowCount <= 0) return;

  const existingItems = store.read(threadId);
  const existingCallbacks = extractCompletedSubagentCallbacks(existingItems, threadId);
  const existingPairKeys = new Set(existingCallbacks.map((c) => c.pairKey).filter((k): k is string => Boolean(k)));
  const existingLegacyTexts = new Set(existingCallbacks.filter((c) => !c.pairKey).map((c) => c.text));
  const existingOverflowTexts = new Set(
    existingItems
      .filter((item): item is Extract<TranscriptItem, { type: "assistant" }> => item.type === "assistant")
      .map((item) => item.text),
  );

  for (const cb of deduped.pendingItems) {
    const subTid = cb.subagentThreadId.trim();
    const settledAt = cb.settledAt.trim();
    const runId = cb.runId?.trim();
    const hasIdentity = Boolean(subTid || runId || settledAt);
    const pairKey = hasIdentity ? subagentCallbackPairKey(subTid, settledAt, runId) : undefined;
    const text = `${SUBAGENT_CALLBACK_PREFIX} ${formatPendingCallbackBody(cb)}`;
    if (pairKey) {
      if (existingPairKeys.has(pairKey)) continue;
      existingPairKeys.add(pairKey);
    } else {
      if (existingLegacyTexts.has(text)) continue;
      existingLegacyTexts.add(text);
    }
    const callbackItem: TranscriptItem = {
      itemId: makeSubagentCallbackItemId(cb.subagentThreadId, cb.runId),
      threadId,
      createdAt: validCallbackIsoTimestamp(cb.settledAt),
      type: "assistant",
      status: "completed",
      text,
      sourceOrigin: {
        machineId: project.machineId,
        projectId: project.projectId,
        threadId: cb.subagentThreadId || threadId,
      },
    };
    store.append(callbackItem);
    bus.emit({ type: "transcript-item", item: callbackItem });
  }

  if (deduped.overflowCount > 0) {
    const overflowText = `${SUBAGENT_CALLBACK_PREFIX} 另有 ${deduped.overflowCount} 条更早的子代理完工记录已归档至完工单 done.md，请通过 read_bot_done_log 回查完整记录`;
    if (!existingOverflowTexts.has(overflowText)) {
      const overflowItem: TranscriptItem = {
        itemId: randomUUID(),
        threadId,
        createdAt: now(),
        type: "assistant",
        status: "completed",
        text: overflowText,
        sourceOrigin: { machineId: project.machineId, projectId: project.projectId, threadId },
      };
      store.append(overflowItem);
      bus.emit({ type: "transcript-item", item: overflowItem });
    }
  }

  const latest = readPendingCallbacks(root, cbScope);
  const consumedKeys = new Set(
    deduped.pendingItems.map((cb) => subagentCallbackPairKey(cb.subagentThreadId, cb.settledAt, cb.runId)),
  );
  const remainingItems = latest.items.filter(
    (cb) => !consumedKeys.has(subagentCallbackPairKey(cb.subagentThreadId, cb.settledAt, cb.runId)),
  );
  const remainingOverflow = Math.max(0, latest.overflowCount - deduped.overflowCount);
  writePendingCallbacks(root, cbScope, {
    items: remainingItems,
    overflowCount: remainingOverflow,
  });
}

export function readBoundedBotMemorySummary(
  readMemory: ((botId: string) => { content: string; updatedAt: string | null }) | undefined,
  botId: string,
): { block: string; updatedAt: string | null; readError: string | null } {
  if (!readMemory) return { block: "", updatedAt: null, readError: null };
  try {
    const doc = readMemory(botId);
    // 仅在读取时剔除完整的旧自动块，不改写原文件或吞掉残缺标记后的手写内容。
    const trimmed = extractReadableBotMemoryBody(doc?.content ?? "");
    if (!trimmed) return { block: "", updatedAt: doc?.updatedAt ?? null, readError: null };
    const capNotice = "\n……（已按 8KB 上限裁剪）";
    const capped =
      Buffer.byteLength(trimmed, "utf8") > BOT_MEMORY_MAX_BYTES
        ? truncateUtf8Bytes(trimmed, BOT_MEMORY_MAX_BYTES - Buffer.byteLength(capNotice, "utf8")) + capNotice
        : trimmed;
    return {
      block: "\n\n# 机器人薄记忆本\n\n" + capped,
      updatedAt: doc?.updatedAt ?? null,
      readError: null,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[BotManager] readMemory failed for bot=${botId}:`, error);
    return {
      block: `\n\n# 机器人薄记忆本\n\n> [记忆本读取失败] 当前无法读取 memory.md（${detail}）；禁止凭空白猜测或自动覆盖原记忆本，请先排查原文件后再操作。`,
      updatedAt: null,
      readError: detail,
    };
  }
}

export function readBoundedBotMemoryBlock(botMemory: BotMemoryStoreApi | undefined, botId: string): string {
  return readBoundedBotMemorySummary(botMemory ? (id) => botMemory.readMemory(id) : undefined, botId).block;
}

export function sanitizeRecipeForBootstrap(raw: string): string {
  if (!raw.trim()) return "";
  const strippedGlobal = mergeManagedGlobalRulesContent(raw, "");
  const withoutGlobal = strippedGlobal.ok ? strippedGlobal.nextContent : raw;
  return stripRetiredGlobalRuleBlocks(withoutGlobal).cleaned.trim();
}

export function buildPrimaryBotBootstrap(opts: {
  bot: BotRecord;
  root: string;
  recipeFile: string;
  handoffFile?: string;
  previous?: string;
  turns?: string[];
  store: TranscriptStore;
  botMemory?: BotMemoryStoreApi;
}): { context: string; pendingState: PendingCallbacksState } {
  const { bot, root, recipeFile, handoffFile, previous, turns, store, botMemory } = opts;
  const recipe = fs.existsSync(recipeFile)
    ? sanitizeRecipeForBootstrap(fs.readFileSync(recipeFile, "utf8"))
    : "";
  const heading = "# 固定配方\n\n";
  const previousItems = previous ? store.read(previous) : undefined;
  const { memoryBlock, pendingBlock, pendingState } = buildPersistentBotCarryoverBlocks({
    botId: bot.botId,
    bindingEpoch: bot.bindingEpoch,
    root,
    botMemory,
    includePendingCallbacks: true,
    previousItems,
    parentThreadId: previous,
    includeHistoryCallbacks: true,
  });
  const identityBlock =
    bot.mode === "persistent" && (memoryBlock || previous)
      ? `\n\n# 助手身份与记忆分工\n\n- 当前助手标识：\`${bot.botId}\`（更新记忆本请显式传 \`botId: "${bot.botId}"\`，仅记录带日期与来源的长期事实，建议 4–6 KiB、上限 8 KiB；在跑进度留交接单，已完流水归 \`done.md\`）`
      : "";
  const summaryHeading = previous ? "\n\n# 极简交接单\n\n" : "";
  const turnsHeading = previous ? "\n\n# 最近四轮原话\n\n" : "";
  const pointer = previous
    ? `\n\n# 上一条会话\n\n上一条会话编号：${previous}。可用 read_thread 或 syn threads read ${previous} 回读更早原话。`
    : "";
  let budget =
    BOOTSTRAP_CHAR_BUDGET -
    heading.length -
    identityBlock.length -
    memoryBlock.length -
    pendingBlock.length -
    summaryHeading.length -
    turnsHeading.length -
    pointer.length;
  const recipeBudget = Math.max(0, Math.min(8000, budget - (previous ? 4000 : 0)));
  const recipeSource = recipe.length > recipeBudget ? "完整配方：" + recipeFile + "\n\n" : "";
  const recipeText = recipeSource + excerpt(recipe, Math.max(0, recipeBudget - recipeSource.length));
  budget = Math.max(0, budget - recipeText.length);
  let context = heading + recipeText + memoryBlock + identityBlock + pendingBlock;
  if (previous) {
    const recent = turns ?? lastTurns(previousItems ?? []);
    const history = packRecentTurnsWithinBudget(recent, Math.min(8000, Math.max(0, budget)));
    const raw = handoffFile && fs.existsSync(handoffFile) ? fs.readFileSync(handoffFile, "utf8") : "";
    const summary = excerpt(uniqueSummary(raw, context + history), Math.min(3000, Math.max(0, budget - history.length)));
    if (summary) context += summaryHeading + summary;
    if (history) context += turnsHeading + history;
    context += pointer;
  }
  return { context, pendingState };
}

export function buildRoomSubchannelBootstrap(opts: {
  roomTitle: string;
  roomTopic?: string;
  roomMemory?: string;
  member: RoomMember;
  bot?: BotRecord;
  recipeFile?: string;
  botMemory?: BotMemoryStoreApi;
  previousThreadId?: string | null;
  handoffSummary?: string | null;
  recentTurns?: string[];
}): string {
  const seatLines = [
    "# 多模型讨论组席位",
    "",
    `- 讨论组：${opts.roomTitle}`,
    ...(opts.roomTopic?.trim() ? [`- 讨论主题：${opts.roomTopic.trim()}`] : []),
    `- 你的席位名称：${opts.member.label}（memberId=${opts.member.memberId}）`,
    ...(opts.member.roleHint?.trim() ? [`- 席位职责与角度：${opts.member.roleHint.trim()}`] : []),
    "- 隔离规则：此会话为讨论组独立子通道，与机器人 1:1 主对话隔离；请专注回答当前讨论组问题，不要主动播报主对话任务。",
  ];
  const seatBlock = seatLines.join("\n");
  const roomMemTrimmed = opts.roomMemory?.trim();
  const roomMemBlock = roomMemTrimmed
    ? "\n\n# 讨论组共享记忆\n\n" + excerpt(roomMemTrimmed, ROOM_MEMORY_EXCERPT_LIMIT)
    : "";

  const recipe = opts.recipeFile && fs.existsSync(opts.recipeFile)
    ? sanitizeRecipeForBootstrap(fs.readFileSync(opts.recipeFile, "utf8"))
    : "";
  const recipeHeading = recipe ? "\n\n# 固定配方\n\n" : "";

  const hasHandoff = Boolean(opts.previousThreadId);
  const handoffHeading = hasHandoff ? "\n\n# 子通道换窗交接单\n\n" : "";
  const turnsHeading = hasHandoff && opts.recentTurns?.length ? "\n\n# 最近四轮原话\n\n" : "";

  let budget =
    BOOTSTRAP_CHAR_BUDGET -
    seatBlock.length -
    roomMemBlock.length -
    recipeHeading.length -
    handoffHeading.length -
    turnsHeading.length;

  let recipeBlock = "";
  if (recipe) {
    const recipeBudget = Math.max(0, Math.min(4000, budget - (hasHandoff ? 2000 : 0)));
    const recipeSource = recipe.length > recipeBudget ? "完整配方：" + opts.recipeFile + "\n\n" : "";
    const recipeText = recipeSource + excerpt(recipe, Math.max(0, recipeBudget - recipeSource.length));
    budget = Math.max(0, budget - recipeText.length);
    recipeBlock = recipeHeading + recipeText;
  }

  let handoffBlock = "";
  if (hasHandoff) {
    const recent = opts.recentTurns ?? [];
    const history = packRecentTurnsWithinBudget(recent, Math.min(4000, Math.max(0, budget)));
    const summary = uniqueSummary(opts.handoffSummary ?? "", seatBlock + recipeBlock + roomMemBlock + history);
    if (summary) handoffBlock = handoffHeading + excerpt(summary, Math.min(1500, Math.max(0, budget - history.length)));
    if (history) handoffBlock += turnsHeading + history;
  }

  // Room sub-channels intentionally NEVER read or drain pendingCallbacks.
  return seatBlock + recipeBlock + roomMemBlock + handoffBlock;
}
