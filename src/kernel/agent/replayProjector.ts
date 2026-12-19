import { foldDuplicateRecoveredTurns } from "./replayUserMatch";
import {
  appendLoadingUserChunk,
  foldAndProjectRetryLineage,
  resolveHistoryTurnForReconcile,
  sanitizeMaintenanceTranscriptItems,
} from "./replayMaintenanceFilter";
import { randomUUID } from "node:crypto";
import {
  appendImageBlock,
  appendTextBlock,
  assistantHasContent,
  projectBlocksText,
  sanitizeErrorText,
  sanitizePublicErrorEnvelope,
  type AssistantContentBlock,
  type AssistantImageRef,
  type PendingQuestionCard,
  type RetryLineage,
  TranscriptItem,
} from "../../shared/protocol";
import {
  createQuestionCardState,
  isQuestionCardTerminal,
  transitionQuestionCardState,
} from "../../shared/contracts/questionCardStateMachine";
import {
  extractPendingQuestionCardFromToolCall,
  stripRedundantQuestionFallbackText,
} from "./agyQuestionExtractor";
import { createBlackboxLogger } from "../../shared/blackbox";
import { redactImageData } from "../../shared/redaction";
import { createUxSensorStore } from "../../infra/uxSensorStore";
import {
  MAX_ASSISTANT_TURN_IMAGE_BYTES,
  MAX_ASSISTANT_TURN_IMAGES,
  cleanupStagedAssistantImage,
  promoteStagedAssistantImage,
  readAttachmentSha256,
  stageAssistantImageAttachment,
} from "../filePreview";
import type { RpcData } from "../acpRpc";
import { now } from "../db";
import { reconcileCommandWaitTimer, syncThreadBackgroundWait } from "./threadStatusProjector";
import {
  MAX_LOAD_HISTORY_TEXT_BYTES,
  MAX_REPLAY_TEXT_BYTES,
  clipToolInput,
  clipToolPayload,
  safePublicText,
  type EngineHost,
  type Item,
  type LoadingHistoryState,
  type ReplayPart,
  type Session,
  type StagedHistoryTurn,
  type StagedReplayBlock,
  type Turn,
  ACTIVE_STREAM_WINDOW_MS,
} from "./types";

const PUBLIC_TOOL_OUTPUT_KEYS = new Set([
  "result",
  "output",
  "stdout",
  "stderr",
  "text",
  "message",
  "error",
  "summary",
  "preview",
]);

function extractAcpToolContentBlocks(rawContent: unknown): string | undefined {
  if (typeof rawContent === "string") {
    return safePublicText(rawContent);
  }
  if (!Array.isArray(rawContent)) return undefined;
  const parts: string[] = [];
  for (const entry of rawContent) {
    if (typeof entry === "string") {
      if (entry) parts.push(safePublicText(entry));
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as RpcData;
    if (obj.type === "text" && typeof obj.text === "string") {
      if (obj.text) parts.push(safePublicText(obj.text));
      continue;
    }
    if (obj.type === "content" && obj.content && typeof obj.content === "object") {
      const inner = obj.content as RpcData;
      if (inner.type === "text" && typeof inner.text === "string" && inner.text) {
        parts.push(safePublicText(inner.text));
      } else if (inner.type === "image") {
        parts.push("[图片结果]");
      }
      continue;
    }
    if (obj.type === "diff" && typeof obj.path === "string") {
      const header = `变更文件 ${safePublicText(obj.path)}`;
      const snippet = typeof obj.newText === "string" && obj.newText
        ? safePublicText(obj.newText.slice(0, 2048))
        : "";
      parts.push(snippet ? `${header}\n${snippet}` : header);
      continue;
    }
    if (obj.type === "terminal" && typeof obj.terminalId === "string") {
      parts.push(`终端输出 (${safePublicText(obj.terminalId)})`);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function projectPublicToolOutput(
  u: RpcData,
  oldRawOutput: Item<"tool_call">["rawOutput"],
): Item<"tool_call">["rawOutput"] {
  if (u.content !== undefined) {
    const publicContent = extractAcpToolContentBlocks(u.content);
    return publicContent !== undefined ? clipToolPayload(publicContent) : undefined;
  }
  if (u.rawOutput === undefined) return oldRawOutput;
  const masked = u.rawOutput;
  if (masked === undefined || masked === null) return undefined;
  if (typeof masked === "string") {
    // A bare string is adapter-internal debug output, not ACP public content.
    // Persisting it would make implementation details (and potentially secrets)
    // part of the public transcript contract. Only structured ACP content or
    // the explicit trusted-summary shapes below may become public.
    return undefined;
  }
  if (typeof masked === "number" || typeof masked === "boolean") {
    return String(masked);
  }
  if (Array.isArray(masked)) {
    const extracted = extractAcpToolContentBlocks(masked);
    return extracted !== undefined ? clipToolPayload(extracted) : undefined;
  }
  if (typeof masked === "object") {
    const obj = masked as Record<string, unknown>;
    if (obj.truncated === true && typeof obj.bytes === "number" && typeof obj.preview === "string") {
      return {
        truncated: true,
        bytes: obj.bytes,
        preview: safePublicText(obj.preview).slice(0, 2048),
      };
    }
    const filtered: Record<string, string | number | boolean | null> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (!PUBLIC_TOOL_OUTPUT_KEYS.has(key)) continue;
      if (typeof val === "string") {
        filtered[key] = safePublicText(val);
      } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
        filtered[key] = val;
      }
    }
    if (!Object.keys(filtered).length) return undefined;
    return clipToolPayload(filtered);
  }
  return undefined;
}

export function buildToolCallItem(
  threadId: string,
  u: RpcData,
  old?: Item<"tool_call"> & { kind?: string },
): (Item<"tool_call"> & { kind?: string }) | undefined {
  if (typeof u.toolCallId !== "string" || !u.toolCallId.trim()) return undefined;
  const kind = u.kind ?? old?.kind;
  const item: Item<"tool_call"> = {
    type: "tool_call",
    threadId,
    itemId: old?.itemId ?? randomUUID(),
    createdAt: old?.createdAt ?? now(),
    toolCallId: u.toolCallId,
    title: safePublicText((u.title ?? old?.title)?.trim() || "工具调用"),
    status:
      u.status === undefined
        ? (old?.status ?? "pending")
        : ["pending", "in_progress", "completed", "failed", "cancelled"].includes(u.status)
          ? u.status
          : "in_progress",
    rawInput: clipToolInput(u.rawInput ?? old?.rawInput),
    rawOutput: projectPublicToolOutput(u, old?.rawOutput),
  };
  if (!TranscriptItem.safeParse(item).success) return undefined;
  return { ...item, kind };
}

export const projectRetryLineage = foldAndProjectRetryLineage;

export function trustedRetryOf(
  host: EngineHost,
  id: string,
  retryOf: RetryLineage | undefined,
): { retryOf: RetryLineage; harnessCloseoutAuto?: { text: string } } | { invalidHarnessCloseout: true } | undefined {
  if (!retryOf) return undefined;
  const history = host.store.read(id);
  const matches = retryOf.itemId ? history.filter((item): item is Item<"user"> =>
    item.type === "user" && item.threadId === id && item.itemId === retryOf.itemId) : [];
  const source = matches.length === 1 && matches[0]?.createdBy === "harness_closeout_auto" ? matches[0] : undefined;
  if (!source && (retryOf.itemId?.startsWith("harness-closeout:") || matches.some(item => item.createdBy === "harness_closeout_auto"))) {
    return { invalidHarnessCloseout: true };
  }
  const synthetic = { type: "user", threadId: id, itemId: `retry-projection-${randomUUID()}`,
    createdAt: now(), text: "", retryOf } as Item<"user">;
  const projected = projectRetryLineage([...history, synthetic]).at(-1);
  const projectedRetryOf = projected?.type === "user" ? projected.retryOf : undefined;
  if (source && projectedRetryOf?.itemId !== source.itemId) return { invalidHarnessCloseout: true };
  if (!projectedRetryOf) return undefined;
  return {
    retryOf: projectedRetryOf,
    ...(source ? { harnessCloseoutAuto: { text: source.text } } : {}),
  };
}

export function safeItem<T extends TranscriptItem>(item: T): T {
  // Preserve protocol discriminators and user/agent business text verbatim while omitting raw inline image payloads.
  if (item.type === "user") {
    return {
      ...item,
      ...(item.referencedThreads
        ? { referencedThreads: item.referencedThreads.map((ref) => ({ ...ref, title: safePublicText(ref.title) })) }
        : {}),
      ...(item.workflows
        ? { workflows: item.workflows.map((workflow) => ({ ...workflow, title: safePublicText(workflow.title) })) }
        : {}),
    };
  }
  if (item.type === "assistant") {
    return {
      ...item,
      text: safePublicText(item.text),
      ...(item.contentBlocks
        ? {
            contentBlocks: item.contentBlocks.map((block) =>
              block.type === "text" ? { ...block, text: safePublicText(block.text) } : block,
            ),
          }
        : {}),
    };
  }
  if ("text" in item) {
    return { ...item, text: safePublicText(item.text) };
  }
  if (item.type === "system_error") {
    return {
      ...item,
      message: sanitizeErrorText(item.message),
      ...(item.errorEnvelope
        ? {
            errorEnvelope: sanitizePublicErrorEnvelope(item.errorEnvelope),
          }
        : {}),
    };
  }
  if (item.type === "tool_call") {
    return {
      ...item,
      title: safePublicText(item.title),
    };
  }
  if (item.type === "subagent_notice") {
    return {
      ...item,
      subagentTitle: safePublicText(item.subagentTitle),
      ...(item.previewText !== undefined ? { previewText: safePublicText(item.previewText) } : {}),
    };
  }
  return {
    ...item,
    approval: {
      ...item.approval,
      title: safePublicText(item.approval.title),
      options: item.approval.options.map((option) => ({
        ...option,
        name: safePublicText(option.name),
      })),
    },
  };
}

export function cleanupStagedSet(cwd: string, stagedNames?: Iterable<string>) {
  if (!stagedNames) return;
  for (const name of stagedNames) {
    cleanupStagedAssistantImage(cwd, name);
  }
}

function appendTextToStagedBlocks(blocks: StagedReplayBlock[], text: string): StagedReplayBlock[] {
  if (!text) return blocks;
  const last = blocks.at(-1);
  if (last?.type === "text") {
    return [...blocks.slice(0, -1), { type: "text", text: last.text + text }];
  }
  return [...blocks, { type: "text", text }];
}

function accumulateStagedReplayBlocks(
  cwd: string,
  blocks: StagedReplayBlock[],
  content: RpcData,
  budget: { remainingBytes: number; remainingCount: number },
  stagedSet: Set<string>,
): StagedReplayBlock[] {
  if (content?.type === "image") {
    const res = stageAssistantImageAttachment(cwd, content?.mimeType, content?.data, budget);
    if (res.ok) {
      stagedSet.add(res.staged.stagedName);
      return [...blocks, { type: "image", staged: res.staged }];
    }
    return appendTextToStagedBlocks(blocks, `[图片未显示：${res.reason}]`);
  }
  if (typeof content?.text === "string" && content.text) {
    return appendTextToStagedBlocks(blocks, safePublicText(content.text));
  }
  return blocks;
}

function appendReplayChunkToParts(
  cwd: string,
  parts: ReplayPart[],
  u: RpcData,
  imageBudget: { remainingBytes: number; remainingCount: number },
  stagedImages: Set<string>,
) {
  if (u.sessionUpdate === "agent_thought_chunk") {
    if (typeof u.content?.text !== "string" || !u.content.text) return;
    const cleaned = safePublicText(u.content.text);
    const last = parts.at(-1);
    if (last?.type === "thought") last.text += cleaned;
    else if (cleaned) parts.push({ type: "thought", text: cleaned });
    return;
  }
  const prevBlocks =
    parts.at(-1)?.type === "assistant"
      ? (parts.at(-1) as Extract<ReplayPart, { type: "assistant" }>).blocks
      : [];
  const nextBlocks = accumulateStagedReplayBlocks(cwd, prevBlocks, u.content, imageBudget, stagedImages);
  const last = parts.at(-1);
  if (last?.type === "assistant") {
    if (nextBlocks !== last.blocks) {
      last.blocks = nextBlocks;
      last.text = nextBlocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    }
  } else if (nextBlocks.length) {
    parts.push({
      type: "assistant",
      blocks: nextBlocks,
      text: nextBlocks.map((b) => (b.type === "text" ? b.text : "")).join(""),
    });
  }
}

export function partHasContent(part: ReplayPart): boolean {
  if (part.type === "thought") return part.text.length > 0;
  return part.blocks.some((b) => b.type === "image" || b.text.length > 0);
}

function stripPrevious(
  parts: ReplayPart[],
  previous: (Item<"thought"> | Item<"assistant">)[],
  cwd: string,
): ReplayPart[] | undefined {
  if (!previous.length) return;
  const remaining: ReplayPart[] = parts.map((part) =>
    part.type === "thought"
      ? { ...part }
      : { ...part, blocks: part.blocks.map((b) => (b.type === "text" ? { ...b } : { type: "image", staged: { ...b.staged } })) },
  );
  let index = 0;
  for (const prev of previous) {
    if (prev.type === "thought") {
      if (!prev.text) continue;
      const next = remaining[index];
      if (next?.type !== "thought" || !next.text.startsWith(prev.text)) return;
      next.text = next.text.slice(prev.text.length);
      if (!next.text) index++;
      continue;
    }
    const prevBlocks: AssistantContentBlock[] = prev.contentBlocks?.length
      ? prev.contentBlocks
      : prev.text
        ? [{ type: "text", text: prev.text }]
        : [];
    if (!prevBlocks.length) continue;
    const next = remaining[index];
    if (next?.type !== "assistant") return;
    for (const pb of prevBlocks) {
      const head = next.blocks[0];
      if (!head) return;
      if (pb.type === "text") {
        if (!pb.text) continue;
        if (head.type !== "text" || !head.text.startsWith(pb.text)) return;
        head.text = head.text.slice(pb.text.length);
        if (!head.text) next.blocks.shift();
      } else {
        if (
          head.type !== "image" ||
          head.staged.sizeBytes !== pb.attachment.sizeBytes ||
          head.staged.mimeType !== pb.attachment.mimeType
        ) {
          return;
        }
        const diskSha = readAttachmentSha256(cwd, pb.attachment.relPath);
        if (!diskSha || head.staged.sha256 !== diskSha) {
          return;
        }
        next.blocks.shift();
      }
    }
    next.text = next.blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (!next.blocks.length) index++;
  }
  return remaining.slice(index);
}

function assistantPartMatchesLocal(
  part: Extract<ReplayPart, { type: "assistant" }>,
  local: Item<"assistant">,
  cwd: string,
): boolean {
  const localBlocks: AssistantContentBlock[] = local.contentBlocks?.length
    ? local.contentBlocks
    : local.text
      ? [{ type: "text", text: local.text }]
      : [];
  const normPart: StagedReplayBlock[] = [];
  for (const b of part.blocks) {
    if (b.type === "text") {
      if (!b.text) continue;
      const prev = normPart.at(-1);
      if (prev?.type === "text") prev.text += b.text;
      else normPart.push({ type: "text", text: b.text });
    } else {
      normPart.push(b);
    }
  }
  const normLocal: AssistantContentBlock[] = [];
  for (const b of localBlocks) {
    if (b.type === "text") {
      if (!b.text) continue;
      const prev = normLocal.at(-1);
      if (prev?.type === "text") prev.text += b.text;
      else normLocal.push({ type: "text", text: b.text });
    } else {
      normLocal.push(b);
    }
  }
  if (normPart.length !== normLocal.length) return false;
  for (let i = 0; i < normPart.length; i++) {
    const a = normPart[i];
    const b = normLocal[i];
    if (a.type === "text" && b.type === "text") {
      if (a.text !== b.text) return false;
    } else if (a.type === "image" && b.type === "image") {
      if (a.staged.mimeType !== b.attachment.mimeType || a.staged.sizeBytes !== b.attachment.sizeBytes) return false;
      const diskSha = readAttachmentSha256(cwd, b.attachment.relPath);
      if (!diskSha || a.staged.sha256 !== diskSha) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function clearVisibleIdleTimer(turn: Turn | undefined): void {
  if (turn?.visibleIdleTimer) {
    clearTimeout(turn.visibleIdleTimer);
    turn.visibleIdleTimer = undefined;
  }
}

export function resetTurnStreamingOutput(host: EngineHost, turn: Turn | undefined, emitIfChanged: boolean): void {
  if (!turn) return;
  clearVisibleIdleTimer(turn);
  if (turn.streamingOutput) {
    turn.streamingOutput = false;
    if (!turn.internal) {
      reconcileCommandWaitTimer(host, turn.assistant.threadId);
      if (emitIfChanged) host.emitThreadState?.(turn.assistant.threadId);
    }
  }
}

function hasVisibleTextOutsideThink(turn: Turn, delta: string): boolean {
  let cursor = 0;
  let visible = false;
  while (cursor < delta.length) {
    if (turn.inlineThinkOpen) {
      const closeIdx = delta.toLowerCase().indexOf("</think>", cursor);
      if (closeIdx < 0) return visible;
      turn.inlineThinkOpen = false;
      cursor = closeIdx + "</think>".length;
    } else {
      const openIdx = delta.toLowerCase().indexOf("<think>", cursor);
      const seg = openIdx < 0 ? delta.slice(cursor) : delta.slice(cursor, openIdx);
      if (/\S/.test(seg)) visible = true;
      if (openIdx < 0) break;
      turn.inlineThinkOpen = true;
      cursor = openIdx + "<think>".length;
    }
  }
  return visible;
}

export function markTurnVisibleOutput(host: EngineHost, turn: Turn): void {
  if (turn.internal) return;
  turn.lastVisibleOutputAt = Date.now();
  clearVisibleIdleTimer(turn);
  turn.visibleIdleTimer = setTimeout(() => {
    turn.visibleIdleTimer = undefined;
    if (turn.streamingOutput) {
      turn.streamingOutput = false;
      reconcileCommandWaitTimer(host, turn.assistant.threadId);
      host.emitThreadState?.(turn.assistant.threadId);
    }
  }, ACTIVE_STREAM_WINDOW_MS);
  turn.visibleIdleTimer.unref?.();
  if (!turn.streamingOutput) {
    turn.streamingOutput = true;
    reconcileCommandWaitTimer(host, turn.assistant.threadId);
    syncThreadBackgroundWait(host, turn.assistant.threadId);
    host.emitThreadState?.(turn.assistant.threadId);
  }
}

export function appendAssistantText(host: EngineHost, turn: Turn, rawDelta: string, emitWs: boolean) {
  const delta = redactImageData(rawDelta);
  if (!delta) return;
  turn.assistantBlocks = appendTextBlock(turn.assistantBlocks, delta);
  turn.assistant.text = projectBlocksText(turn.assistantBlocks);
  if (turn.hasAssistantImage) {
    turn.assistant.contentBlocks = turn.assistantBlocks;
  }
  if (emitWs) {
    if (!turn.internal) host.store.checkpoint(turn.assistant, delta);
    if (hasVisibleTextOutsideThink(turn, delta)) {
      markTurnVisibleOutput(host, turn);
    }
    host.bus.emit({
      type: "assistant-delta",
      threadId: turn.assistant.threadId,
      itemId: turn.assistant.itemId,
      delta,
    });
  }
}

export function appendPromotedAssistantImage(host: EngineHost, turn: Turn, attachment: AssistantImageRef, emitWs: boolean) {
  turn.hasAssistantImage = true;
  turn.assistantBlocks = appendImageBlock(turn.assistantBlocks, attachment);
  turn.assistant.text = projectBlocksText(turn.assistantBlocks);
  turn.assistant.contentBlocks = turn.assistantBlocks;
  if (emitWs) {
    if (!turn.internal) host.store.checkpoint(turn.assistant, attachment);
    markTurnVisibleOutput(host, turn);
    host.bus.emit({
      type: "transcript-item",
      item: safeItem({ ...turn.assistant, status: "streaming" }),
    });
  }
}

export function emitTurnOutput(host: EngineHost, turn: Turn, type: "assistant" | "thought", delta: string) {
  if (!delta) return;
  if (type === "assistant") {
    appendAssistantText(host, turn, delta, true);
    return;
  }
  const clean = redactImageData(delta);
  if (!clean) return;
  const item = turn.thought;
  item.text += clean;
  if (!turn.internal) host.store.checkpoint(item, clean);
  host.bus.emit({ type: "thought-delta", threadId: item.threadId, itemId: item.itemId, delta: clean });
}

export function flushTurnOutput(host: EngineHost, turn: Turn, final = true) {
  if (turn.replay || !turn.output) return;
  for (const type of ["thought", "assistant"] as const) {
    const flushed = turn.output[type].flush(final);
    const text =
      type === "assistant" && turn.questionTextFilter
        ? turn.questionTextFilter.push(flushed) + (final ? turn.questionTextFilter.flush() : "")
        : flushed;
    emitTurnOutput(host, turn, type, text);
  }
}

function promoteStagedIntoAssistantBlocks(
  cwd: string,
  staged: Extract<StagedReplayBlock, { type: "image" }>["staged"],
  stagedImages: Set<string>,
  budget: { remainingBytes: number; remainingCount: number },
  blocks: AssistantContentBlock[],
  overBudgetNotice: string,
): { blocks: AssistantContentBlock[]; promoted: boolean } {
  if (budget.remainingCount <= 0 || staged.sizeBytes > budget.remainingBytes) {
    return { blocks: appendTextBlock(blocks, overBudgetNotice), promoted: false };
  }
  const promoted = promoteStagedAssistantImage(cwd, staged);
  stagedImages.delete(staged.stagedName);
  if (promoted) {
    budget.remainingCount -= 1;
    budget.remainingBytes -= promoted.sizeBytes;
    return { blocks: appendImageBlock(blocks, promoted), promoted: true };
  }
  return { blocks: appendTextBlock(blocks, "[图片未显示：恢复图片未能安全写入]"), promoted: false };
}

export function captureLoadingHistoryUpdate(id: string, s: Session, p: RpcData, u: RpcData) {
  const history = s.loadingHistory;
  if (!history || history.overflowed || p.sessionId !== history.targetSid) return;
  const ensureTurn = (): StagedHistoryTurn => {
    let last = history.turns.at(-1);
    if (!last) {
      last = { parts: [], tools: [] };
      history.turns.push(last);
    }
    return last;
  };
  const addTextBytes = (chunk: string): boolean => {
    history.textBytes += Buffer.byteLength(chunk, "utf8");
    if (history.textBytes > MAX_LOAD_HISTORY_TEXT_BYTES || history.turns.length > 500) {
      history.overflowed = true;
      cleanupStagedSet(s.cwd, history.stagedImages);
      history.stagedImages.clear();
      history.turns = [];
      return false;
    }
    return true;
  };
  if (u.sessionUpdate === "user_message_chunk") {
    if (typeof u.content?.text !== "string") return;
    appendLoadingUserChunk(history, u.content.text, addTextBytes);
    return;
  }
  if (u.sessionUpdate === "agent_thought_chunk" || u.sessionUpdate === "agent_message_chunk") {
    if (typeof u.content?.text === "string" && u.content.text && !addTextBytes(u.content.text)) return;
    const t = ensureTurn();
    appendReplayChunkToParts(s.cwd, t.parts, u, history.imageBudget, history.stagedImages);
    return;
  }
  if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
    if (typeof u.toolCallId !== "string" || !u.toolCallId.trim()) return;
    const t = ensureTurn();
    const existingIdx = t.tools.findIndex((tool) => tool.toolCallId === u.toolCallId);
    const old = existingIdx >= 0 ? t.tools[existingIdx] : undefined;
    const next = buildToolCallItem(id, u, old);
    if (!next) return;
    if (existingIdx >= 0) t.tools[existingIdx] = next;
    else t.tools.push(next);
  }
}

export function reconcileLoadedHistory(host: EngineHost, id: string, s: Session, history: LoadingHistoryState) {
  try {
    if (history.overflowed || !history.turns.length) return;
    const localItems = foldDuplicateRecoveredTurns(sanitizeMaintenanceTranscriptItems(host.store.read(id)), s.cwd);
    interface LocalTurnGroup {
      user?: Item<"user">;
      items: TranscriptItem[];
    }
    const localGroups: LocalTurnGroup[] = [];
    for (const item of localItems) {
      if (item.type === "user") {
        localGroups.push({ user: item, items: [] });
      } else {
        if (!localGroups.length) localGroups.push({ items: [] });
        localGroups.at(-1)!.items.push(item);
      }
    }

    const groupMatchesParts = (parts: ReplayPart[], groupItems: TranscriptItem[]): boolean => {
      const assistantParts = parts.filter(
        (p): p is Extract<ReplayPart, { type: "assistant" }> => p.type === "assistant" && partHasContent(p),
      );
      const localAssistants = groupItems.filter(
        (i): i is Item<"assistant"> => i.type === "assistant" && assistantHasContent(i),
      );
      if (!assistantParts.length && !localAssistants.length) {
        const thoughtParts = parts.filter(
          (p): p is Extract<ReplayPart, { type: "thought" }> => p.type === "thought" && p.text.length > 0,
        );
        const localThoughts = groupItems.filter(
          (i): i is Item<"thought"> => i.type === "thought" && i.text.length > 0,
        );
        if (!thoughtParts.length) return true;
        return (
          thoughtParts.length === localThoughts.length &&
          thoughtParts.every((tp, idx) => tp.text === localThoughts[idx].text)
        );
      }
      if (assistantParts.length !== localAssistants.length) return false;
      return assistantParts.every((ap, idx) => assistantPartMatchesLocal(ap, localAssistants[idx], s.cwd));
    };

    const materializeParts = (parts: ReplayPart[], tools: (Item<"tool_call"> & { kind?: string })[]): TranscriptItem[] => {
      const out: TranscriptItem[] = [];
      const existingToolIds = new Set(
        localGroups.flatMap((g) => g.items.flatMap((i) => (i.type === "tool_call" ? [i.toolCallId] : []))),
      );
      for (const tool of tools) {
        if (existingToolIds.has(tool.toolCallId)) continue;
        const { kind: _kind, ...cleanTool } = tool;
        out.push(safeItem(cleanTool));
      }
      const budget = { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES, remainingCount: MAX_ASSISTANT_TURN_IMAGES };
      const turnQuestionCard = tools.reduce<PendingQuestionCard | null>(
        (found, tool) => extractPendingQuestionCardFromToolCall(tool, { createdAt: tool.createdAt, existing: found }) ?? found,
        null,
      );
      for (const part of parts) {
        if (!partHasContent(part)) continue;
        if (part.type === "thought") {
          out.push(
            safeItem({
              type: "thought",
              threadId: id,
              itemId: randomUUID(),
              createdAt: now(),
              text: part.text,
            }),
          );
          continue;
        }
        let blocks: AssistantContentBlock[] = [];
        let hasImage = false;
        for (const b of part.blocks) {
          if (b.type === "text") {
            const cleaned = turnQuestionCard ? stripRedundantQuestionFallbackText(b.text, turnQuestionCard) : b.text;
            const clean = safePublicText(cleaned);
            if (clean) blocks = appendTextBlock(blocks, clean);
          } else {
            const res = promoteStagedIntoAssistantBlocks(
              s.cwd,
              b.staged,
              history.stagedImages,
              budget,
              blocks,
              "[图片未显示：恢复历史超出单轮原生图片预算]",
            );
            blocks = res.blocks;
            if (res.promoted) hasImage = true;
          }
        }
        const projected = projectBlocksText(blocks);
        if (projected || hasImage) {
          out.push(
            safeItem({
              type: "assistant",
              threadId: id,
              itemId: randomUUID(),
              createdAt: now(),
              status: "completed",
              text: projected,
              ...(hasImage ? { contentBlocks: blocks } : {}),
            }),
          );
        }
      }
      return out;
    };

    const mergeAssistantPartIntoLocal = (
      part: Extract<ReplayPart, { type: "assistant" }>,
      local: Item<"assistant">,
    ): Item<"assistant"> | undefined => {
      if (assistantPartMatchesLocal(part, local, s.cwd)) return undefined;
      const localBlocks: AssistantContentBlock[] = local.contentBlocks?.length
        ? local.contentBlocks
        : local.text
          ? [{ type: "text", text: local.text }]
          : [];
      const blockEquals = (a: StagedReplayBlock | AssistantContentBlock, b: AssistantContentBlock) => {
        if (a.type === "text" && b.type === "text") return a.text === b.text;
        if (a.type === "image" && b.type === "image") {
          const diskSha = readAttachmentSha256(s.cwd, b.attachment.relPath);
          const aMime = "staged" in a ? a.staged.mimeType : a.attachment.mimeType;
          const aSize = "staged" in a ? a.staged.sizeBytes : a.attachment.sizeBytes;
          const aSha = "staged" in a ? a.staged.sha256 : readAttachmentSha256(s.cwd, a.attachment.relPath);
          return aMime === b.attachment.mimeType && aSize === b.attachment.sizeBytes && diskSha === aSha;
        }
        return false;
      };
      // Merge only when every existing local block is a stable ordered
      // subsequence of the loaded part. Conflicting local content remains
      // authoritative and is never overwritten silently.
      let scan = 0;
      for (const lb of localBlocks) {
        let found = -1;
        for (let i = scan; i < part.blocks.length; i++) {
          if (blockEquals(part.blocks[i], lb)) { found = i; break; }
        }
        if (found < 0) return undefined;
        scan = found + 1;
      }
      const budget = { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES, remainingCount: MAX_ASSISTANT_TURN_IMAGES };
      let blocks: AssistantContentBlock[] = [];
      let hasImage = false;
      for (const b of part.blocks) {
        if (b.type === "text") {
          const clean = safePublicText(b.text);
          if (clean) blocks = appendTextBlock(blocks, clean);
          continue;
        }
        const existing = localBlocks.find((lb) => blockEquals(b, lb));
        if (existing) {
          if (existing.type === "image") blocks = appendImageBlock(blocks, existing.attachment);
          hasImage = true;
          continue;
        }
        const res = promoteStagedIntoAssistantBlocks(
          s.cwd,
          b.staged,
          history.stagedImages,
          budget,
          blocks,
          "[图片未显示：恢复历史超出单轮原生图片预算]",
        );
        blocks = res.blocks;
        if (res.promoted) hasImage = true;
      }
      const projected = projectBlocksText(blocks);
      if (!projected && !hasImage) return undefined;
      return safeItem({
        ...local,
        status: local.status ?? "completed",
        text: projected,
        ...(hasImage ? { contentBlocks: blocks } : {}),
      });
    };

    const recoveredItems: TranscriptItem[] = [];
    let insertedBeforeExisting = false;
    let cursor = 0;

    for (const ht of history.turns) {
      const resolved = resolveHistoryTurnForReconcile(ht, localGroups, cursor, s.cwd);
      if (resolved.action === "skip") continue;
      if (resolved.action === "no_user") {
        const alreadyPresent = localGroups.some((g) => groupMatchesParts(ht.parts, g.items));
        if (alreadyPresent) continue;
        const materialized = materializeParts(ht.parts, ht.tools);
        if (!materialized.length) continue;
        if (!localGroups.length) localGroups.push({ items: [] });
        localGroups.at(-1)!.items.push(...materialized);
        recoveredItems.push(...materialized);
        continue;
      }

      if (resolved.action === "match") {
        const matchIdx = resolved.matchIdx;
        cursor = matchIdx + 1;
        const targetGroup = localGroups[matchIdx];
        if (groupMatchesParts(ht.parts, targetGroup.items)) continue;
        const localAssistants = targetGroup.items.filter(
          (i): i is Item<"assistant"> => i.type === "assistant" && assistantHasContent(i),
        );
        const loadedAssistants = ht.parts.filter(
          (part): part is Extract<ReplayPart, { type: "assistant" }> => part.type === "assistant" && partHasContent(part),
        );
        let mergedPartial = false;
        if (loadedAssistants.length && loadedAssistants.length === localAssistants.length) {
          const updates: Item<"assistant">[] = [];
          let conflict = false;
          for (let i = 0; i < loadedAssistants.length; i++) {
            const merged = mergeAssistantPartIntoLocal(loadedAssistants[i], localAssistants[i]);
            if (merged) updates.push(merged);
            else if (!assistantPartMatchesLocal(loadedAssistants[i], localAssistants[i], s.cwd)) conflict = true;
          }
          if (!conflict && updates.length) {
            const byId = new Map(updates.map((item) => [item.itemId, item]));
            targetGroup.items = targetGroup.items.map((item) => byId.get(item.itemId) ?? item);
            const missingTools = materializeParts([], ht.tools);
            targetGroup.items.push(...missingTools);
            recoveredItems.push(...updates, ...missingTools);
            mergedPartial = true;
            insertedBeforeExisting = true;
          }
        }
        const hasLocalAssistant = localAssistants.length > 0;
        if (!mergedPartial && !hasLocalAssistant) {
          const materialized = materializeParts(ht.parts, ht.tools);
          if (materialized.length) {
            targetGroup.items.push(...materialized);
            recoveredItems.push(...materialized);
            if (matchIdx < localGroups.length - 1) insertedBeforeExisting = true;
          }
        }
      } else {
        const userItem = safeItem<Item<"user">>({
          type: "user",
          threadId: id,
          itemId: randomUUID(),
          createdAt: now(),
          text: resolved.userText,
          userTextAuthoritative: false,
          createdBy: "acp_replay_recovery",
        });
        const materialized = materializeParts(ht.parts, ht.tools);
        const newGroup: LocalTurnGroup = { user: userItem, items: materialized };
        if (cursor < localGroups.length) {
          localGroups.splice(cursor, 0, newGroup);
          insertedBeforeExisting = true;
        } else {
          localGroups.push(newGroup);
        }
        cursor += 1;
        recoveredItems.push(userItem, ...materialized);
      }
    }

    if (!recoveredItems.length) return;
    if (insertedBeforeExisting) {
      // Historical JSONL is immutable. Derive insertion anchors from the desired
      // order and persist only the recovered gaps in the append-only recovery
      // sidecar; snapshots for pre-existing item IDs remain ordinary append updates.
      const flattened = localGroups.flatMap((g) => (g.user ? [g.user, ...g.items] : g.items));
      const originalById = new Map(localItems.map((item) => [item.itemId, item]));
      const originalIds = new Set(localItems.map((item) => item.itemId));
      const updatedExisting: TranscriptItem[] = [];
      const runs: { beforeItemId?: string; items: TranscriptItem[] }[] = [];
      let run: TranscriptItem[] = [];
      const flushRun = (beforeItemId?: string) => {
        if (!run.length) return;
        runs.push({ ...(beforeItemId ? { beforeItemId } : {}), items: run });
        run = [];
      };
      for (let index = 0; index < flattened.length; index++) {
        const item = flattened[index];
        if (originalIds.has(item.itemId)) {
          flushRun(item.itemId);
          if (originalById.get(item.itemId) !== item) updatedExisting.push(item);
          continue;
        }
        run.push(item);
      }
      flushRun(undefined);
      for (const item of updatedExisting) host.store.append(item);
      for (const batch of runs) {
        if (batch.beforeItemId) host.store.insertRecoveryBatch(id, batch.beforeItemId, batch.items);
        else for (const item of batch.items) host.store.append(item);
      }
      for (const item of recoveredItems) {
        host.bus.emit(item.type === "tool_call" ? { type: "tool-call-update", item } : { type: "transcript-item", item });
      }
    } else {
      for (const item of recoveredItems) {
        host.store.append(item);
        host.bus.emit(item.type === "tool_call" ? { type: "tool-call-update", item } : { type: "transcript-item", item });
      }
    }
    const existingQState = host.questionStates?.get(id);
    if (!host.questions.has(id) && !host.closedQuestions.has(id) && !(existingQState && isQuestionCardTerminal(existingQState))) {
      const recoveredCard = projectPendingQuestionFromTranscript(host.store.read(id), host.db.thread(id).status);
      if (recoveredCard) host.setQuestion?.(id, recoveredCard);
    }
  } finally {
    cleanupStagedSet(s.cwd, history.stagedImages);
    history.stagedImages.clear();
  }
}

export function startTurnReplay(
  host: EngineHost,
  id: string,
  turn: Turn | undefined,
  initialUser: string,
  echoAmbiguous = false,
): NonNullable<Turn["replay"]> | undefined {
  if (!turn) return undefined;
  const replay: NonNullable<Turn["replay"]> = {
    previous: [],
    segments: [{ user: initialUser, parts: [] }],
    knownTools: new Set(),
    stagedImages: new Set(),
    imageBudget: { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES * 2, remainingCount: MAX_ASSISTANT_TURN_IMAGES * 2 },
    textBytes: Buffer.byteLength(initialUser, "utf8"),
    frozen: false,
    echoAmbiguous,
  };
  turn.replay = replay;
  if (turn.internal) turn.internal.text = "";
  try {
    const { items, skippedLines } = host.store.readWithMeta(id);
    const prior = items.slice(0, items.findLastIndex((item) => item.type === "user"));
    replay.previous = prior
      .slice(prior.findLastIndex((item) => item.type === "user") + 1)
      .filter((item): item is Item<"thought"> | Item<"assistant"> => item.type === "thought" || item.type === "assistant");
    replay.knownTools = new Set(items.flatMap((item) => (item.type === "tool_call" ? [item.toolCallId] : [])));
    replay.frozen = skippedLines > 0;
  } catch {
    replay.frozen = true;
  }
  return replay;
}

export function handleTurnReplayUpdate(s: Session, turn: Turn, u: RpcData): boolean {
  if (!turn.replay) return false;
  if (u.sessionUpdate === "usage_update" || u.sessionUpdate === "plan") return true;
  if (turn.replay.frozen) return true;
  const freezeReplay = () => {
    turn.replay!.frozen = true;
    cleanupStagedSet(s.cwd, turn.replay!.stagedImages);
    turn.replay!.stagedImages.clear();
    turn.replay!.segments = [{ user: "", parts: [] }];
  };
  const segment = turn.replay.segments.at(-1)!;
  if (u.sessionUpdate === "user_message_chunk") {
    if (typeof u.content?.text === "string") {
      turn.replay.textBytes += Buffer.byteLength(u.content.text, "utf8");
      if (turn.replay.textBytes > MAX_REPLAY_TEXT_BYTES || turn.replay.segments.length > 256) {
        freezeReplay();
        return true;
      }
      if (segment.parts.length) {
        turn.replay.segments.push({ user: u.content.text, parts: [] });
        turn.replay.echoAmbiguous = false;
      } else {
        segment.user += u.content.text;
      }
    }
    return true;
  }
  if ((u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") && turn.replay.knownTools.has(u.toolCallId)) {
    return true;
  }
  if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
    if (!turn.internal) {
      if (typeof u.content?.text === "string" && u.content.text) {
        turn.replay.textBytes += Buffer.byteLength(u.content.text, "utf8");
        if (turn.replay.textBytes > MAX_REPLAY_TEXT_BYTES) {
          freezeReplay();
          return true;
        }
      }
      appendReplayChunkToParts(s.cwd, segment.parts, u, turn.replay.imageBudget, turn.replay.stagedImages);
    }
    return true;
  }
  return false;
}

export function finalizeTurnReplay(host: EngineHost, s: Session, turn: Turn) {
  const replay = turn.replay;
  try {
    if (replay && !turn.internal) {
      const clean = (parts: ReplayPart[]): ReplayPart[] =>
        parts.map((part) =>
          part.type === "thought"
            ? { ...part, text: safePublicText(part.text) }
            : {
                ...part,
                blocks: part.blocks.map((b) =>
                  b.type === "text" ? { ...b, text: safePublicText(b.text) } : b,
                ),
                text: safePublicText(part.text),
              },
        );
      const last = replay.segments.at(-1)!;
      let remaining: ReplayPart[] | undefined;
      if (!replay.frozen) {
        const parts = clean(last.parts);
        if (replay.segments.length >= 2) {
          const prior = replay.segments.at(-2);
          const matchesCurrentPrompt = last.user.trim() === turn.prompt.trim();
          const priorVerified =
            !replay.previous.length ||
            !prior ||
            stripPrevious(clean(prior.parts), replay.previous, s.cwd)?.length === 0;
          if (matchesCurrentPrompt && priorVerified && parts.some(partHasContent)) {
            remaining = parts;
          } else {
            const stripped = stripPrevious(parts, replay.previous, s.cwd);
            if (stripped && stripped.some(partHasContent)) remaining = stripped;
          }
        } else if (replay.echoAmbiguous) {
          if (parts.some(partHasContent)) remaining = parts;
        } else {
          const stripped = stripPrevious(parts, replay.previous, s.cwd);
          if (stripped && stripped.some(partHasContent)) remaining = stripped;
        }
      }
      if (remaining) {
        const questionCard = turn.questionCard ?? host.questions.get(turn.assistant.threadId);
        for (const part of remaining) {
          if (part.type === "thought") {
            turn.thought.text += redactImageData(part.text);
          } else {
            for (const block of part.blocks) {
              if (block.type === "text") {
                const text = questionCard ? stripRedundantQuestionFallbackText(block.text, questionCard) : block.text;
                if (text) appendAssistantText(host, turn, text, false);
              } else {
                if (
                  turn.imageBudget.remainingCount <= 0 ||
                  block.staged.sizeBytes > turn.imageBudget.remainingBytes
                ) {
                  appendAssistantText(host, turn, "[图片未显示：超出本轮原生图片预算]", false);
                  continue;
                }
                const promoted = promoteStagedAssistantImage(s.cwd, block.staged);
                replay.stagedImages.delete(block.staged.stagedName);
                if (promoted) {
                  turn.imageBudget.remainingCount -= 1;
                  turn.imageBudget.remainingBytes -= promoted.sizeBytes;
                  appendPromotedAssistantImage(host, turn, promoted, false);
                } else {
                  appendAssistantText(host, turn, "[图片未显示：恢复图片未能安全写入]", false);
                }
              }
            }
          }
        }
      } else {
        const message = "检测到 ACP 历史重放，已拦截重复内容";
        turn.assistant.text = message;
        turn.assistant.contentBlocks = undefined;
        turn.assistantBlocks = [];
        turn.hasAssistantImage = false;
        createBlackboxLogger({ name: "kernel", dataDir: host.dir }).write("acp/replay", message);
        try { createUxSensorStore({ dataDir: host.dir }).recordAcpReplay(); }
        catch { /* Disk diagnostics must never interrupt turn cleanup. */ }
      }
    }
  } finally {
    cleanupStagedSet(s.cwd, replay?.stagedImages);
    replay?.stagedImages.clear();
  }
}

function wasToolCallAnsweredEarlier(
  items: readonly TranscriptItem[],
  currentIndex: number,
  toolCallId: string,
): boolean {
  let seenUserBetween = false;
  for (let j = currentIndex - 1; j >= 0; j--) {
    const earlier = items[j];
    if (!earlier) continue;
    if (earlier.type === "user") {
      seenUserBetween = true;
    } else if (earlier.type === "tool_call" && earlier.toolCallId === toolCallId && seenUserBetween) {
      return true;
    }
  }
  return false;
}

export function projectPendingQuestionFromTranscript(
  items: readonly TranscriptItem[],
  threadStatus?: string,
): PendingQuestionCard | null {
  if (threadStatus === "error") return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (item.type === "user" || item.type === "system_error") return null;
    if (item.type === "assistant" && (item.status === "cancelled" || item.status === "error")) return null;
    if (item.type === "tool_call") {
      const card = extractPendingQuestionCardFromToolCall(item, { createdAt: item.createdAt });
      if (card) {
        if (wasToolCallAnsweredEarlier(items, i, card.toolCallId)) continue;
        let state = createQuestionCardState(card);
        if (threadStatus === "load_error") {
          state = transitionQuestionCardState(state, { type: "EXPIRE", reason: "restarted" });
        }
        return isQuestionCardTerminal(state) ? null : state.card;
      }
    }
  }
  return null;
}
