import { assistantHasContent, isPublicSafeIdentifier, type TranscriptItem } from "../../shared/protocol";
import { foldDuplicateRecoveredTurns, matchReplayedUserMessage } from "./replayUserMatch";
import type { Item, LoadingHistoryState, StagedHistoryTurn } from "./types";

export const BOT_HANDOFF_PROMPT =
  "请用简短的中文交接单记录未完事项、近期定论与改口、关键文件入口。仅根据当前会话，保留原文中的路径。";

const MAINTENANCE_PROMPTS = [
  BOT_HANDOFF_PROMPT,
  "Reply only OK. No tools.",
  "/compact",
] as const;

const PROMPT_WRAPPERS = ["\n\n---\n[用户消息]\n", "\n\n---\n\n"] as const;

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function isExactMaintenanceSequence(text: string): boolean {
  let rest = normalizeEol(text).trim();
  if (!rest) return false;
  let matchedAny = false;
  while (rest.length > 0) {
    const hit = MAINTENANCE_PROMPTS.find((prompt) => rest.startsWith(prompt));
    if (!hit) return false;
    matchedAny = true;
    rest = rest.slice(hit.length).trimStart();
  }
  return matchedAny;
}

/**
 * Identifies internal Syn maintenance/compact/handoff prompts so ACP session
 * replay never persists them back into visible user transcript bubbles.
 */
export function isInternalMaintenancePrompt(rawText: string | undefined): boolean {
  if (typeof rawText !== "string") return false;
  const normalized = normalizeEol(rawText).trim();
  if (!normalized) return false;
  if (isExactMaintenanceSequence(normalized)) return true;

  for (const sep of PROMPT_WRAPPERS) {
    const idx = normalized.lastIndexOf(sep);
    if (idx < 0) continue;
    const tail = normalized.slice(idx + sep.length);
    if (!isExactMaintenanceSequence(tail)) continue;
    if (
      sep === "\n\n---\n[用户消息]\n" ||
      tail.trim() !== "/compact" ||
      /^(?:# 固定配方|从 |引用对话 )/.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

function shouldStripSuffix(before: string, suffix: string, _isRecoveryItem = false): boolean {
  void _isRecoveryItem;
  if (!before.length) return false;
  if (suffix === BOT_HANDOFF_PROMPT) return true;
  if (before.endsWith("\n") || /\S$/.test(before)) return true;
  return suffix === "Reply only OK. No tools." && before.endsWith("/compact");
}

/**
 * Strips mis-concatenated trailing maintenance commands from a dirty user item
 * without harming normal user messages that merely discuss `/compact` or errors.
 */
export function stripTrailingMaintenanceText(
  rawText: string,
  isRecoveryItem: boolean,
): { text: string; stripped: boolean } {
  let current = rawText;
  let stripped = false;
  while (true) {
    const trimmedEnd = current.replace(/[ \t\r\n]+$/, "");
    let matched = false;
    for (const suffix of MAINTENANCE_PROMPTS) {
      if (!trimmedEnd.endsWith(suffix) || trimmedEnd.length <= suffix.length) continue;
      const before = trimmedEnd.slice(0, -suffix.length);
      if (!shouldStripSuffix(before, suffix, isRecoveryItem)) continue;
      current = before.replace(/[ \t\r\n]+$/, "");
      stripped = true;
      matched = true;
      break;
    }
    if (!matched) break;
  }
  return { text: stripped ? current : rawText, stripped };
}

function foldSameTextStrippedDuplicates(
  items: TranscriptItem[],
  strippedIds: ReadonlySet<string>,
): TranscriptItem[] {
  if (!strippedIds.size || items.length < 2) return items;
  const leading: TranscriptItem[] = [];
  const turns: { user: Item<"user">; items: TranscriptItem[] }[] = [];
  for (const item of items) {
    if (item.type === "user") turns.push({ user: item, items: [] });
    else if (!turns.length) leading.push(item);
    else turns.at(-1)!.items.push(item);
  }
  if (turns.length < 2) return items;
  let changed = false;
  for (let i = turns.length - 2; i >= 0; i--) {
    const dup = turns[i]!;
    const orig = turns[i + 1]!;
    if (!strippedIds.has(dup.user.itemId)) continue;
    const isRecoveryCandidate =
      dup.user.createdBy === "acp_replay_recovery" ||
      (!dup.user.creationSource && dup.user.userTextAuthoritative === true);
    if (!isRecoveryCandidate || dup.user.hidden) continue;
    if (!matchReplayedUserMessage(dup.user.text, orig.user)) continue;
    const dupAssistant = dup.items
      .filter((it): it is Item<"assistant"> => it.type === "assistant" && assistantHasContent(it))
      .map((it) => it.text.trim())
      .join("\n");
    const origAssistant = orig.items
      .filter((it): it is Item<"assistant"> => it.type === "assistant" && assistantHasContent(it))
      .map((it) => it.text.trim())
      .join("\n");
    if (dupAssistant && origAssistant && dupAssistant !== origAssistant) continue;
    changed = true;
    turns.splice(i, 1);
  }
  return changed ? [...leading, ...turns.flatMap((t) => [t.user, ...t.items])] : items;
}

function isExplicitHumanSourceItem(item: Item<"user">): boolean {
  return item.creationSource === "user" && !item.hidden;
}

function isProtectedAuthoritativeStandaloneItem(item: Item<"user">): boolean {
  if (item.creationSource === "user") return true;
  return (
    item.creationSource === undefined &&
    item.userTextAuthoritative === true &&
    item.createdBy !== "acp_replay_recovery" &&
    !item.hidden
  );
}

function hasUnambiguousInjectedMaintenance(rawText: string, cleanedText: string): boolean {
  const tail = rawText.slice(cleanedText.length);
  if (/^[\r\t ]*\n/.test(tail)) return true;
  if (tail.includes(BOT_HANDOFF_PROMPT)) return true;
  if (tail.includes("Reply only OK. No tools.") && tail.includes("/compact")) return true;
  if (tail.length > 0 && !/^\s/.test(tail)) return true;
  return false;
}

/**
 * Read-only sanitization of historical/recovery transcript items. Removes
 * standalone maintenance turns and strips mis-concatenated trailing fragments,
 * while never dropping or stripping confirmed human user turns.
 */
export function sanitizeMaintenanceTranscriptItems(
  rawItems: readonly TranscriptItem[],
): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const strippedIds = new Set<string>();
  let skippingMaintenanceTurn = false;

  for (const item of rawItems) {
    if (item.type !== "user") {
      if (!skippingMaintenanceTurn || item.type === "subagent_notice") out.push(item);
      continue;
    }
    skippingMaintenanceTurn = false;
    if (isExplicitHumanSourceItem(item)) {
      out.push(item);
      continue;
    }
    const isStandaloneCandidate =
      !item.hidden &&
      !isProtectedAuthoritativeStandaloneItem(item) &&
      !item.attachments?.length &&
      !item.workflows?.length &&
      !item.referencedThreads?.length &&
      !item.retryOf &&
      isInternalMaintenancePrompt(item.text);
    if (isStandaloneCandidate) {
      skippingMaintenanceTurn = true;
      continue;
    }
    if (!item.hidden) {
      const isRecovery =
        item.createdBy === "acp_replay_recovery" ||
        (item.userTextAuthoritative === true && !item.creationSource);
      const cleaned = stripTrailingMaintenanceText(item.text, isRecovery);
      if (cleaned.stripped) {
        if (!cleaned.text.trim() && !item.attachments?.length) {
          skippingMaintenanceTurn = true;
          continue;
        }
        strippedIds.add(item.itemId);
        out.push({
          ...item,
          text: cleaned.text,
          ...(item.creationSource === undefined && !item.createdBy
            ? { createdBy: "acp_replay_recovery", userTextAuthoritative: false }
            : {}),
        });
        continue;
      }
    }
    out.push(item);
  }

  return foldSameTextStrippedDuplicates(out, strippedIds);
}

/**
 * Appends a `session/load` `user_message_chunk` safely, preventing empty-turn
 * concatenation from gluing maintenance prompts or separate turn wrappers onto
 * adjacent user messages.
 */
export function appendLoadingUserChunk(
  history: LoadingHistoryState,
  chunkText: string,
  addTextBytes: (chunk: string) => boolean,
): void {
  if (!addTextBytes(chunkText)) return;
  const last = history.turns.at(-1);
  const startsSeparateWrapper =
    /^(?:\n\n---\n(?:\[用户消息\]\n|\n)|# 固定配方\n|从 .+ 接手。|引用对话 )/.test(chunkText);
  const isStandaloneMaintenanceChunk =
    !/^[ \t]/.test(chunkText) &&
    !/[ \t]$/.test(last?.userText ?? "") &&
    isInternalMaintenancePrompt(chunkText);
  const canMergeIntoOpenUserTurn =
    Boolean(last) &&
    last!.parts.length === 0 &&
    last!.tools.length === 0 &&
    !startsSeparateWrapper &&
    !isInternalMaintenancePrompt(last!.userText) &&
    !isStandaloneMaintenanceChunk;
  if (canMergeIntoOpenUserTurn) {
    last!.userText = (last!.userText ?? "") + chunkText;
  } else {
    history.turns.push({ userText: chunkText, parts: [], tools: [] });
  }
}

/**
 * Matches a staged `session/load` history turn against existing local groups
 * using the raw wire text first, and only falls back to maintenance filtering
 * or trailing-instruction stripping when no raw local match exists.
 */
export function resolveHistoryTurnForReconcile<T extends { user?: Item<"user"> }>(
  turn: StagedHistoryTurn,
  localGroups: readonly T[],
  cursor: number,
  cwd?: string,
):
  | { action: "skip" }
  | { action: "no_user" }
  | { action: "match"; matchIdx: number }
  | { action: "insert"; userText: string } {
  if (turn.userText === undefined) return { action: "no_user" };

  for (let i = cursor; i < localGroups.length; i++) {
    if (matchReplayedUserMessage(turn.userText, localGroups[i]?.user, cwd)) {
      return { action: "match", matchIdx: i };
    }
  }

  if (isInternalMaintenancePrompt(turn.userText)) return { action: "skip" };

  const cleaned = stripTrailingMaintenanceText(turn.userText, true);
  if (cleaned.stripped) {
    if (!cleaned.text.trim()) return { action: "skip" };
    for (let i = cursor; i < localGroups.length; i++) {
      if (matchReplayedUserMessage(cleaned.text, localGroups[i]?.user, cwd)) {
        return { action: "match", matchIdx: i };
      }
    }
    if (hasUnambiguousInjectedMaintenance(turn.userText, cleaned.text)) {
      return { action: "insert", userText: cleaned.text };
    }
  }

  return { action: "insert", userText: turn.userText };
}

/**
 * Filters internal maintenance turns out of captured `session/load` history
 * before matching or recovery insertion.
 */
export function filterMaintenanceHistoryTurns(
  turns: readonly StagedHistoryTurn[],
): StagedHistoryTurn[] {
  const out: StagedHistoryTurn[] = [];
  for (const turn of turns) {
    if (turn.userText === undefined) {
      out.push(turn);
      continue;
    }
    if (isInternalMaintenancePrompt(turn.userText)) continue;
    const cleaned = stripTrailingMaintenanceText(turn.userText, true);
    if (cleaned.stripped && !cleaned.text.trim()) continue;
    out.push(cleaned.stripped ? { ...turn, userText: cleaned.text } : turn);
  }
  return out;
}

/**
 * Sanitizes maintenance pollution, folds duplicate recovered turns, and
 * projects trusted retry lineage without mutating persisted JSONL logs.
 */
export function foldAndProjectRetryLineage(rawItems: TranscriptItem[]): TranscriptItem[] {
  const sanitized = sanitizeMaintenanceTranscriptItems(rawItems);
  const items = foldDuplicateRecoveredTurns(sanitized);
  const userIds = new Set(items.filter((item) => item.type === "user").map((item) => item.itemId));
  // Only the stored system prompt can establish this thread's reserved retry reference.
  const closeoutIds = new Set<string>();
  const envelopeCallIds = new Set<string>();
  const envelopeTurnIds = new Set<string>();
  for (const item of items) {
    if (item.type === "user" && item.createdBy === "harness_closeout_auto" &&
        item.itemId === `harness-closeout:${item.threadId}` && isPublicSafeIdentifier(item.threadId)) {
      closeoutIds.add(item.itemId);
    }
    if (item.type === "system_error" && item.errorEnvelope) {
      if (isPublicSafeIdentifier(item.errorEnvelope.callId)) envelopeCallIds.add(item.errorEnvelope.callId);
      if (item.errorEnvelope.turnId && isPublicSafeIdentifier(item.errorEnvelope.turnId)) {
        envelopeTurnIds.add(item.errorEnvelope.turnId);
      }
    }
  }
  const validKey = (value: string | undefined, envelopeKeys: Set<string>) =>
    value !== undefined && isPublicSafeIdentifier(value) && envelopeKeys.has(value);
  return items.map((item) => {
    if (item.type !== "user" || !item.retryOf) return item;
    const itemId =
      item.retryOf.itemId && userIds.has(item.retryOf.itemId) &&
      (isPublicSafeIdentifier(item.retryOf.itemId) ||
        (item.retryOf.itemId === `harness-closeout:${item.threadId}` && closeoutIds.has(item.retryOf.itemId)))
        ? item.retryOf.itemId
        : undefined;
    const callId = validKey(item.retryOf.callId, envelopeCallIds) ? item.retryOf.callId : undefined;
    const turnId = validKey(item.retryOf.turnId, envelopeTurnIds) ? item.retryOf.turnId : undefined;
    if (!itemId && !callId && !turnId) {
      const { retryOf: _dropped, ...rest } = item;
      return rest as TranscriptItem;
    }
    return {
      ...item,
      retryOf: {
        ...(itemId ? { itemId } : {}),
        ...(callId ? { callId } : {}),
        ...(turnId ? { turnId } : {}),
      },
    };
  });
}
