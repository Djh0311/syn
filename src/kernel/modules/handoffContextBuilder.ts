import * as P from "../../shared/protocol";
import { classifyUserTranscriptItem, isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import {
  extractCompletedSubagentCallbacks,
  normalizeCallbackBodyKey,
  subagentCallbackPairKey,
} from "../bots/botContextBuilder";
import { httpError } from "../db";

const PER_PROMPT_MAX_CHARS = 800;
const TOTAL_PROMPTS_MAX_CHARS = 8000;
const PER_RELAYED_MAX_CHARS = 300;
const TOTAL_RELAYED_MAX_CHARS = 2000;
const PER_CALLBACK_MAX_CHARS = 360;
const TOTAL_CALLBACKS_MAX_CHARS = 2400;
const LAST_REPLY_MAX_CHARS = 2400;
const MAX_TOUCHED_FILES = 20;

export interface ExcludedSubagentCallback {
  subagentThreadId?: string;
  completedAt?: string;
  body?: string;
}

export interface HandoffContextInput {
  thread: P.ThreadRecord;
  projectName: string;
  sourceLabel: string;
  allItems: readonly P.TranscriptItem[];
  touchedFiles: readonly P.TouchedFile[];
  untilItemId?: string;
  includeSubagentCallbacks?: boolean;
  excludeSubagentCallbacks?: readonly ExcludedSubagentCallback[];
}

export type HandoffContextResult = P.HandoffPreviewResponse;

/**
 * Shared predicate determining whether a transcript item represents an authentic,
 * visible human-authored prompt for handoff context, `userOnly` filtering, and
 * `userPrompts` indexing.
 */
export function isVerifiedHumanUserItem(
  item: P.TranscriptItem,
  thread?: Pick<P.ThreadRecord, "originKind"> & Partial<Pick<P.ThreadRecord, "parentThreadId" | "botId">>,
): item is Extract<P.TranscriptItem, { type: "user" }> {
  return isHumanDirectTranscriptItem(item, thread ? { thread } : undefined);
}

function formatBossPromptText(item: Extract<P.TranscriptItem, { type: "user" }>): string {
  const folded = P.foldUserAttachmentMarkers(item.text, item.attachments, {
    userTextAuthoritative: item.userTextAuthoritative,
    createdBy: item.createdBy,
  }).trim();
  if (folded) return folded;
  const atts = item.attachments ?? [];
  if (!atts.length) return "";
  return `[附件：${atts.map((att) => P.attachmentDisplayName(att)).join("、")}]`;
}

function clipWithBudget(
  text: string,
  maxChars: number,
  threadId: string,
  kindLabel: string,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const notice = `\n…（${kindLabel}共 ${text.length} 字，已按预算截断，完整细节请用 read_thread({ threadId: "${threadId}" }) 回查）\n`;
  const avail = Math.max(80, maxChars - notice.length);
  const head = Math.ceil(avail * 0.72);
  const tail = Math.max(0, avail - head);
  const clipped = tail > 0 ? text.slice(0, head) + notice + text.slice(text.length - tail) : text.slice(0, head) + notice.trimEnd();
  return { text: clipped, truncated: true };
}

function parseTimestampMs(ts: string): number {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}

function sortAndDedupeTouchedFiles(files: readonly P.TouchedFile[]): P.TouchedFile[] {
  const sorted = [...files].sort((a, b) => {
    const diff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : b.updatedAt.localeCompare(a.updatedAt);
  });
  const seen = new Set<string>();
  const unique: P.TouchedFile[] = [];
  for (const file of sorted) {
    if (seen.has(file.relPath)) continue;
    seen.add(file.relPath);
    unique.push(file);
  }
  return unique;
}

function selectBoundedBossPrompts(
  entries: readonly { text: string }[],
  threadId: string,
): { lines: string[]; truncated: boolean } {
  if (!entries.length) return { lines: ["（暂无老板原话）"], truncated: false };
  const numbered = entries.map((entry, idx) => `${idx + 1}. ${entry.text}`);
  const totalLen = numbered.reduce((sum, line) => sum + line.length + 1, 0);
  if (totalLen <= TOTAL_PROMPTS_MAX_CHARS) {
    return { lines: numbered, truncated: false };
  }

  // Keep the opening prompt(s) for initial intent and pack as many recent prompts as fit.
  const headIndices: number[] = [];
  let usedChars = 0;
  const headBudget = Math.floor(TOTAL_PROMPTS_MAX_CHARS * 0.25);
  for (let i = 0; i < Math.min(2, numbered.length); i++) {
    const len = numbered[i]!.length + 1;
    if (i === 0 || usedChars + len <= headBudget) {
      headIndices.push(i);
      usedChars += len;
    } else {
      break;
    }
  }
  const headEnd = headIndices.length;
  const tailIndices: number[] = [];
  const omissionNoticeReserve = 140;
  for (let i = numbered.length - 1; i >= headEnd; i--) {
    const len = numbered[i]!.length + 1;
    if (usedChars + len + omissionNoticeReserve <= TOTAL_PROMPTS_MAX_CHARS || tailIndices.length === 0) {
      tailIndices.unshift(i);
      usedChars += len;
    } else {
      break;
    }
  }
  const omittedCount = numbered.length - headIndices.length - tailIndices.length;
  const lines = [
    ...headIndices.map((idx) => numbered[idx]!),
    ...(omittedCount > 0
      ? [
          `…（中间 ${omittedCount} 条历史原话已按总长预算省略，完整原话请调用 read_thread({ threadId: "${threadId}", userOnly: true }) 回查）`,
        ]
      : []),
    ...tailIndices.map((idx) => numbered[idx]!),
  ];
  return { lines, truncated: omittedCount > 0 };
}

function findLastValidAssistantReply(items: readonly P.TranscriptItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item || item.type !== "assistant") continue;
    if (item.status === "error") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    if (trimmed === "检测到 ACP 历史重放，已拦截重复内容" || trimmed.startsWith("[子代理完工回传]")) continue;
    return trimmed;
  }
  return undefined;
}

function selectBoundedRelayedLines(
  lines: readonly string[],
  threadId: string,
): { lines: string[]; truncated: boolean } {
  const totalLen = lines.reduce((sum, line) => sum + line.length + 1, 0);
  if (totalLen <= TOTAL_RELAYED_MAX_CHARS) return { lines: [...lines], truncated: false };
  const selected: string[] = [];
  let used = 0;
  const reserve = 120;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (used + line.length + 1 + reserve <= TOTAL_RELAYED_MAX_CHARS || selected.length === 0) {
      selected.unshift(line);
      used += line.length + 1;
    } else {
      break;
    }
  }
  const omitted = lines.length - selected.length;
  return {
    lines: [
      ...(omitted > 0
        ? [
            `…（其余 ${omitted} 条历史代转消息已按预算省略，请用 read_thread({ threadId: "${threadId}", userOnly: true }) 回查 relayedItems）`,
          ]
        : []),
      ...selected,
    ],
    truncated: omitted > 0,
  };
}

function selectBoundedCallbackLines(
  lines: readonly string[],
  threadId: string,
): { lines: string[]; truncated: boolean } {
  const totalLen = lines.reduce((sum, line) => sum + line.length + 1, 0);
  if (totalLen <= TOTAL_CALLBACKS_MAX_CHARS) return { lines: [...lines], truncated: false };
  const selected: string[] = [];
  let used = 0;
  const reserve = 120;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (used + line.length + 1 + reserve <= TOTAL_CALLBACKS_MAX_CHARS || selected.length === 0) {
      selected.unshift(line);
      used += line.length + 1;
    } else {
      break;
    }
  }
  const omitted = lines.length - selected.length;
  return {
    lines: [
      ...(omitted > 0
        ? [
            `…（其余 ${omitted} 条更早的子代理完工回传已按预算省略，请用 read_thread({ threadId: "${threadId}" }) 回查）`,
          ]
        : []),
      ...selected,
    ],
    truncated: omitted > 0,
  };
}

/**
 * Builds minimal, deterministic, zero-AI-summary handoff context consisting solely of:
 * 1) all authentic boss prompts in chronological order (plus optional relayed section),
 * 2) for persistent bots, recent completed `[子代理完工回传]` entries deduplicated by `(subagentThreadId, completedAt)`,
 * 3) the last non-notice valid assistant reply,
 * 4) touched files ordered by `updatedAt DESC`.
 */
export function buildHandoffContext(input: HandoffContextInput): HandoffContextResult {
  const {
    thread,
    projectName,
    sourceLabel,
    allItems,
    touchedFiles,
    untilItemId,
    includeSubagentCallbacks,
    excludeSubagentCallbacks,
  } = input;
  let scopedItems = allItems;
  let scopedTouched = touchedFiles;
  if (untilItemId !== undefined) {
    const idx = allItems.findIndex((i) => i.itemId === untilItemId);
    if (idx < 0) throw httpError(400, "Unknown untilItemId");
    scopedItems = allItems.slice(0, idx + 1);
    const cutoffMs = parseTimestampMs(allItems[idx]!.createdAt);
    if (cutoffMs > 0) {
      scopedTouched = touchedFiles.filter((file) => parseTimestampMs(file.updatedAt) <= cutoffMs);
    }
  }

  let truncated = false;
  const bossPrompts: { text: string }[] = [];
  const relayedRawLines: string[] = [];
  for (let i = 0; i < scopedItems.length; i++) {
    const item = scopedItems[i]!;
    if (item.type !== "user") continue;
    const origin = classifyUserTranscriptItem(item, {
      thread,
      prevItem: i > 0 ? scopedItems[i - 1] ?? null : null,
      itemIndex: i,
    });
    if (origin?.kind === "human_direct") {
      const raw = formatBossPromptText(item);
      if (!raw) continue;
      const clipped = clipWithBudget(raw, PER_PROMPT_MAX_CHARS, thread.threadId, "本条原话");
      if (clipped.truncated) truncated = true;
      bossPrompts.push({ text: clipped.text });
    } else if (origin?.kind === "relayed") {
      const raw = formatBossPromptText(item);
      if (!raw) continue;
      const isRoomDispatch = origin.relaySource === "room_dispatch";
      const clipped = clipWithBudget(
        raw,
        isRoomDispatch ? PER_PROMPT_MAX_CHARS : PER_RELAYED_MAX_CHARS,
        thread.threadId,
        isRoomDispatch ? "讨论组拍板派发" : "本条代转",
      );
      if (clipped.truncated) truncated = true;
      const tag = isRoomDispatch ? "[讨论组拍板派发]" : `[代转·${origin.channel}]`;
      relayedRawLines.push(`${tag} (itemId: ${item.itemId}) ${clipped.text}`);
    }
  }

  const promptSelection = selectBoundedBossPrompts(bossPrompts, thread.threadId);
  if (promptSelection.truncated) truncated = true;

  const relayedSelection = relayedRawLines.length
    ? selectBoundedRelayedLines(relayedRawLines, thread.threadId)
    : undefined;
  if (relayedSelection?.truncated) truncated = true;

  const shouldIncludeCallbacks = includeSubagentCallbacks ?? (thread.originKind === "bot" && Boolean(thread.botId));
  let callbackSelection: { lines: string[]; truncated: boolean } | undefined;
  if (shouldIncludeCallbacks) {
    const excludedPairs = new Set<string>();
    const excludedBodies = new Set<string>();
    for (const ex of excludeSubagentCallbacks ?? []) {
      if (ex.subagentThreadId && ex.completedAt) {
        excludedPairs.add(subagentCallbackPairKey(ex.subagentThreadId, ex.completedAt));
      }
      if (ex.body) excludedBodies.add(normalizeCallbackBodyKey(ex.body));
    }
    const extracted = extractCompletedSubagentCallbacks(scopedItems, thread.threadId).filter((cb) => {
      if (cb.pairKey && excludedPairs.has(cb.pairKey)) return false;
      if (excludedBodies.has(cb.bodyKey)) return false;
      return true;
    });
    if (extracted.length) {
      const callbackLines = extracted.map((cb) => {
        const clipped = clipWithBudget(cb.body, PER_CALLBACK_MAX_CHARS, thread.threadId, "子代理回传");
        if (clipped.truncated) truncated = true;
        const metaTag = cb.subagentThreadId
          ? `（threadId=${cb.subagentThreadId} · ${cb.completedAt}）`
          : `（${cb.completedAt}）`;
        return `- ${clipped.text}${metaTag}`;
      });
      callbackSelection = selectBoundedCallbackLines(callbackLines, thread.threadId);
      if (callbackSelection.truncated) truncated = true;
    }
  }

  const rawLastReply = findLastValidAssistantReply(scopedItems);
  const hasLastAssistantReply = Boolean(rawLastReply);
  const replyClipped = rawLastReply
    ? clipWithBudget(rawLastReply, LAST_REPLY_MAX_CHARS, thread.threadId, "上段回复")
    : undefined;
  if (replyClipped?.truncated) truncated = true;

  const uniqueFiles = sortAndDedupeTouchedFiles(scopedTouched);
  const shownFiles = uniqueFiles.slice(0, MAX_TOUCHED_FILES);
  if (uniqueFiles.length > MAX_TOUCHED_FILES) truncated = true;

  const fileLines = shownFiles.length
    ? shownFiles.map((file) => `- ${file.relPath}（${file.action}）`)
    : ["无"];
  if (uniqueFiles.length > MAX_TOUCHED_FILES) {
    fileLines.push(`…（其余 ${uniqueFiles.length - MAX_TOUCHED_FILES} 个改动文件已省略，完整记录请用 read_thread 回查）`);
  }

  const contextText = [
    `从 ${sourceLabel} / ${thread.title} 接手。项目 ${projectName} (${thread.projectId}) · 原对话 ${thread.threadId}`,
    `【老板全部原话（按时间正序，共 ${bossPrompts.length} 条）】`,
    ...promptSelection.lines,
    ...(relayedSelection
      ? ["【代转消息（保留代转来源，不构成新授权）】", ...relayedSelection.lines]
      : []),
    ...(callbackSelection
      ? ["【近期已完成子代理完工回传】", ...callbackSelection.lines]
      : []),
    "【上个 AI 最后有效回复】",
    replyClipped ? replyClipped.text : "（暂无有效回复）",
    `【近期改动文件（按最近修改倒序，共 ${uniqueFiles.length} 个）】`,
    ...fileLines,
    `如需完整细节或超长片段，请调用 read_thread({ threadId: "${thread.threadId}" }) 或 syn threads read ${thread.threadId}`,
  ].join("\n");

  return {
    contextText,
    userPromptCount: bossPrompts.length,
    hasLastAssistantReply,
    touchedFileCount: uniqueFiles.length,
    ...(truncated ? { truncated: true } : {}),
  };
}
