import { assistantHasContent, type TranscriptItem } from "../../shared/protocol";
import { matchesImageReplay } from "../imageReplay";
import type { Item } from "./types";

const PROMPT_SEPARATORS = ["\n\n---\n[用户消息]\n", "\n\n---\n\n"] as const;
const ATTACHMENT_REF_HEADER = "附件文件引用：\n";

function normalizePromptText(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function buildUserBodyCandidates(localUser: Item<"user">): string[] {
  const normText = normalizePromptText(localUser.text);
  const attPaths = (localUser.attachments ?? []).map((a) => a.relPath).filter(Boolean);
  const candidates = new Set<string>();
  if (normText) {
    candidates.add(normText);
  }
  if (attPaths.length) {
    const attLines = normalizePromptText(attPaths.join("\n"));
    const attRefBlock = normalizePromptText(ATTACHMENT_REF_HEADER + attPaths.join("\n"));
    if (normText) {
      candidates.add(`${normText}\n\n${attRefBlock}`);
    } else {
      candidates.add(attLines);
      candidates.add(attRefBlock);
    }
  }
  if (!candidates.size) candidates.add("");
  return [...candidates];
}

function matchAfterSeparator(
  rawLoaded: string,
  predicate: (tail: string) => boolean,
): boolean {
  const normalized = rawLoaded.replace(/\r\n/g, "\n");
  for (const sep of PROMPT_SEPARATORS) {
    let from = 0;
    while (from <= normalized.length) {
      const idx = normalized.indexOf(sep, from);
      if (idx < 0) break;
      if (predicate(normalized.slice(idx + sep.length))) return true;
      from = idx + sep.length;
    }
  }
  return false;
}

/**
 * Matches an ACP `session/load` replayed user prompt against a locally persisted
 * `user` transcript item, handling opening-context (`\n\n---\n\n`), workflow
 * (`\n\n---\n[用户消息]\n`), slash-command attachment suffixes (`\n\n附件文件引用：\n`),
 * image replay wrappers, and whitespace / CRLF normalization.
 */
export function matchReplayedUserMessage(
  loadedUser: string | undefined,
  localUser: Item<"user"> | undefined,
  cwd?: string,
): boolean {
  if (loadedUser === undefined && localUser === undefined) return true;
  if (loadedUser === undefined || localUser === undefined) return false;

  const normLoaded = normalizePromptText(loadedUser);
  const normLocal = normalizePromptText(localUser.text);
  if (loadedUser === localUser.text || normLoaded === normLocal) return true;

  if (cwd && localUser.attachments?.length && loadedUser.includes("[@image](data:image/")) {
    if (matchesImageReplay(cwd, localUser, loadedUser)) return true;
    const normalizedLoaded = loadedUser.replace(/\r\n/g, "\n").trimStart();
    if (
      matchAfterSeparator(normalizedLoaded, (tail) =>
        matchesImageReplay(cwd, localUser, tail.trimEnd()) ||
        matchesImageReplay(cwd, localUser, tail.trim()),
      )
    ) {
      return true;
    }
  }

  const candidates = buildUserBodyCandidates(localUser);
  if (candidates.includes(normLoaded)) return true;

  if (
    matchAfterSeparator(normLoaded, (tail) => {
      const normTail = tail.trim();
      return candidates.includes(normTail);
    })
  ) {
    return true;
  }

  if (!normLocal && !localUser.attachments?.length) {
    if (normLoaded.endsWith("\n\n---\n[用户消息]") || normLoaded.endsWith("\n\n---")) {
      return true;
    }
  }

  return false;
}

function hasSynPromptWrapper(text: string): boolean {
  const norm = text.replace(/\r\n/g, "\n");
  return (
    norm.includes("\n\n---\n[用户消息]\n") ||
    norm.includes("\n\n---\n\n") ||
    norm.includes(`\n\n${ATTACHMENT_REF_HEADER}`) ||
    norm.startsWith(ATTACHMENT_REF_HEADER)
  );
}

function isRecoveryInsertedUserCandidate(user: Item<"user">): boolean {
  return (
    user.userTextAuthoritative === true &&
    !user.hidden &&
    !user.attachments?.length &&
    !user.workflows?.length &&
    !user.referencedThreads?.length &&
    !user.creationSource &&
    !user.createdBy &&
    !user.retryOf &&
    !user.text.includes("[@image](data:image/")
  );
}

function assistantTextOf(items: readonly TranscriptItem[]): string {
  return items
    .filter((item): item is Item<"assistant"> => item.type === "assistant" && assistantHasContent(item))
    .map((item) => item.text.replace(/\r\n/g, "\n").trim())
    .join("\n")
    .trim();
}

function thoughtTextOf(items: readonly TranscriptItem[]): string {
  return items
    .filter((item): item is Item<"thought"> => item.type === "thought" && item.text.length > 0)
    .map((item) => item.text.replace(/\r\n/g, "\n").trim())
    .join("\n")
    .trim();
}

interface TurnGroup {
  user: Item<"user">;
  items: TranscriptItem[];
}

function canFoldDuplicateTurn(dup: TurnGroup, orig: TurnGroup, cwd?: string): boolean {
  if (!isRecoveryInsertedUserCandidate(dup.user)) return false;
  if (normalizePromptText(dup.user.text) === normalizePromptText(orig.user.text)) return false;
  if (!hasSynPromptWrapper(dup.user.text)) return false;
  if (!matchReplayedUserMessage(dup.user.text, orig.user, cwd)) return false;

  const dupAssistant = assistantTextOf(dup.items);
  const origAssistant = assistantTextOf(orig.items);
  if (dupAssistant && origAssistant && dupAssistant !== origAssistant) return false;

  const dupThought = thoughtTextOf(dup.items);
  const origThought = thoughtTextOf(orig.items);
  if (dupThought && origThought && dupThought !== origThought) return false;

  return true;
}

/**
 * Idempotently folds duplicate user/AI turns previously written into `.recovery.jsonl`
 * when older `reconcileLoadedHistory` missed workflow / opening-context / attachment
 * wrappers and spliced a duplicate turn immediately before the original local turn.
 */
export function foldDuplicateRecoveredTurns(
  items: readonly TranscriptItem[],
  cwd?: string,
): TranscriptItem[] {
  const leading: TranscriptItem[] = [];
  const turns: TurnGroup[] = [];
  for (const item of items) {
    if (item.type === "user") {
      turns.push({ user: item, items: [] });
    } else if (!turns.length) {
      leading.push(item);
    } else {
      turns.at(-1)!.items.push(item);
    }
  }
  if (turns.length < 2) return [...items];

  let folded = false;
  for (let i = turns.length - 2; i >= 0; i--) {
    const dup = turns[i]!;
    const orig = turns[i + 1]!;
    if (!canFoldDuplicateTurn(dup, orig, cwd)) continue;

    folded = true;
    const mergedItems = [...orig.items];
    const origToolIds = new Set(
      mergedItems.filter((it): it is Item<"tool_call"> => it.type === "tool_call").map((it) => it.toolCallId),
    );
    const origHasAssistant = Boolean(assistantTextOf(orig.items));
    const origHasThought = Boolean(thoughtTextOf(orig.items));
    const extraPrefix: TranscriptItem[] = [];
    for (const item of dup.items) {
      if (item.type === "tool_call" && !origToolIds.has(item.toolCallId)) {
        extraPrefix.push(item);
      } else if (item.type === "assistant" && !origHasAssistant && assistantHasContent(item)) {
        extraPrefix.push(item);
      } else if (item.type === "thought" && !origHasThought && item.text.length > 0) {
        extraPrefix.push(item);
      }
    }
    if (extraPrefix.length) {
      orig.items = [...extraPrefix, ...mergedItems];
    }
    turns.splice(i, 1);
  }

  if (!folded) return [...items];
  return [...leading, ...turns.flatMap((t) => [t.user, ...t.items])];
}
