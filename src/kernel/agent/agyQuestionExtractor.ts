import { randomUUID } from "node:crypto";
import {
  AnswerQuestionRequestSchema,
  AnswerQuestionResponseSchema,
  PendingQuestionCardSchema,
  formatQuestionCardAnswer,
  type AnswerQuestionRequest,
  type AnswerQuestionResponse,
  type PendingQuestionCard,
} from "../../shared/contracts/questionCard";
import type { TraceContext } from "../../shared/contracts/trace";
import {
  createQuestionCardState,
  isQuestionCardTerminal,
  stepQuestionCardState,
  toWireQuestionCardStatus,
  transitionQuestionCardState,
} from "../../shared/contracts/questionCardStateMachine";
import { transitionTurnState } from "./turnStateMachine";
import type { QueueMessageRequest, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import type { RpcData } from "../acpRpc";
import { httpError, now } from "../db";
import { safePublicText, type EngineHost, type Item, type Session, type Turn } from "./types";

const ASK_QUESTION_TOOL_RE = /(?:^|[:/._-])ask[_-]?question$/i;
const FALLBACK_START_RE = /^\s*(?:[•*+-]\s*)?\[1\]\s*(?:\S|$)/;
const FALLBACK_NUMBERED_ITEM_RE = /^\s*(?:[•*+-]\s*)?\[\d+\]\s*/;
const FALLBACK_OPTION_LINE_RE = /^(?:\s{2,}|\t)(?:[•*+-]\s+|\d+[.)]\s+)/;
const FALLBACK_PREFIX_CANDIDATE_RE = /^\s*(?:[•*+-]\s*)?(?:\[(?:1(?:\])?)?)?$/;

function unwrapRawInput(raw: unknown): Record<string, unknown> | undefined {
  let current = raw;
  if (typeof current === "string") {
    const trimmed = current.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      current = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
  const obj = current as Record<string, unknown>;
  for (const nestedKey of ["input", "args", "arguments", "params"]) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const nObj = nested as Record<string, unknown>;
      if (Array.isArray(nObj.questions) || (typeof nObj.question === "string" && Array.isArray(nObj.options))) {
        return nObj;
      }
    }
  }
  return obj;
}

function normalizeOptions(rawOptions: unknown): { label: string; description?: string }[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: { label: string; description?: string }[] = [];
  for (const opt of rawOptions.slice(0, 24)) {
    if (typeof opt === "string") {
      const label = safePublicText(opt).trim().slice(0, 400);
      if (label) out.push({ label });
      continue;
    }
    if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue;
    const obj = opt as Record<string, unknown>;
    const rawLabel = obj.label ?? obj.title ?? obj.name ?? obj.value;
    if (typeof rawLabel !== "string") continue;
    const label = safePublicText(rawLabel).trim().slice(0, 400);
    if (!label) continue;
    const rawDesc = obj.description ?? obj.desc ?? obj.detail;
    const description = typeof rawDesc === "string" && rawDesc.trim() ? safePublicText(rawDesc).trim().slice(0, 800) : undefined;
    out.push({ label, ...(description ? { description } : {}) });
  }
  return out;
}

function normalizeQuestions(rawObj: Record<string, unknown>) {
  const rawList = Array.isArray(rawObj.questions)
    ? rawObj.questions
    : typeof rawObj.question === "string" && Array.isArray(rawObj.options)
      ? [rawObj]
      : [];
  const questions: Array<{
    id: string; question: string; header?: string; multiSelect: boolean;
    options: { label: string; description?: string }[]; allowCustomText?: boolean;
  }> = [];
  for (const [idx, entry] of rawList.slice(0, 12).entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const q = entry as Record<string, unknown>;
    const rawQuestion = q.question ?? q.prompt ?? q.text ?? q.title;
    const question = typeof rawQuestion === "string" ? safePublicText(rawQuestion).trim().slice(0, 2000) : "";
    const options = normalizeOptions(q.options ?? q.choices);
    if (!question || !options.length) continue;
    const id = typeof q.id === "string" && q.id.trim() ? q.id.trim().slice(0, 64) : `q${idx + 1}`;
    const rawHeader = q.header ?? q.category;
    const header = typeof rawHeader === "string" && rawHeader.trim() ? safePublicText(rawHeader).trim().slice(0, 120) : undefined;
    const allowCustom = q.allowCustomText ?? q.allow_custom_text ?? q.allowOther ?? q.allow_other;
    questions.push({
      id, question, ...(header ? { header } : {}),
      multiSelect: Boolean(q.multiSelect ?? q.multi_select ?? q.multiple ?? false),
      options,
      allowCustomText: typeof allowCustom === "boolean" ? allowCustom : true,
    });
  }
  return questions;
}

export function isQuestionToolTerminalFailure(u: RpcData): boolean {
  const status = typeof u.status === "string" ? u.status.trim().toLowerCase() : "";
  return status === "cancelled" || status === "canceled" || status === "failed" || status === "error";
}

export function isAskQuestionToolCall(u: RpcData, existing?: PendingQuestionCard | null): boolean {
  const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId.trim() : "";
  if (!toolCallId) return false;
  if (existing && existing.toolCallId === toolCallId) return true;
  const metaTool = (u._meta as Record<string, unknown> | undefined)?.toolName;
  const rawObj = unwrapRawInput(u.rawInput);
  const candidates = [u.name, u.toolName, metaTool, rawObj?.toolName, u.title];
  if (candidates.some((c) => typeof c === "string" && ASK_QUESTION_TOOL_RE.test(c.trim()))) return true;
  return Boolean(rawObj && normalizeQuestions(rawObj).length > 0);
}

export function extractPendingQuestionCardFromToolCall(
  u: RpcData,
  opts: { turnId?: string; createdAt?: string; existing?: PendingQuestionCard | null } = {},
): PendingQuestionCard | null {
  const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId.trim().slice(0, 160) : "";
  if (!toolCallId || isQuestionToolTerminalFailure(u)) return null;
  if (!isAskQuestionToolCall(u, opts.existing)) return null;

  const rawObj = unwrapRawInput(u.rawInput);
  const questions = rawObj ? normalizeQuestions(rawObj) : [];
  if (!questions.length) {
    return opts.existing && opts.existing.toolCallId === toolCallId ? opts.existing : null;
  }
  const rawTitle =
    typeof rawObj?.title === "string" && rawObj.title.trim()
      ? rawObj.title
      : typeof u.title === "string" && u.title.trim() && !ASK_QUESTION_TOOL_RE.test(u.title.trim())
        ? u.title
        : "需要你确认的问题";
  const parsed = PendingQuestionCardSchema.safeParse({
    toolCallId,
    ...(opts.turnId ? { turnId: opts.turnId.slice(0, 160) } : {}),
    title: safePublicText(rawTitle).trim().slice(0, 200),
    questions,
    createdAt: opts.existing?.toolCallId === toolCallId ? opts.existing.createdAt : (opts.createdAt ?? now()),
    status: "pending",
  });
  return parsed.success ? parsed.data : null;
}

function buildCardMatcherTokens(card: PendingQuestionCard) {
  const questionTexts = card.questions.map((q) => q.question.trim()).filter(Boolean);
  const optionLabels = card.questions.flatMap((q) => q.options.map((o) => o.label.trim()).filter(Boolean));
  return { questionTexts, optionLabels };
}

function isFallbackStartLine(line: string, tokens: ReturnType<typeof buildCardMatcherTokens>): boolean {
  if (FALLBACK_START_RE.test(line)) return true;
  const trimmed = line.replace(/^\s*(?:[•*+-]\s*)?/, "").trim();
  return Boolean(trimmed && tokens.questionTexts.some((q) => trimmed.startsWith(q) || q.startsWith(trimmed)));
}

function isFallbackContinuationLine(line: string, tokens: ReturnType<typeof buildCardMatcherTokens>): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (FALLBACK_NUMBERED_ITEM_RE.test(line) || FALLBACK_OPTION_LINE_RE.test(line)) return true;
  if (/^\s*(?:[•*+-]|\d+[.)])\s+/.test(line)) {
    const body = trimmed.replace(/^(?:[•*+-]|\d+[.)])\s+/, "").trim();
    if (
      tokens.optionLabels.some((lbl) => body.startsWith(lbl)) ||
      tokens.questionTexts.some((q) => body.startsWith(q))
    ) {
      return true;
    }
  }
  return (
    tokens.questionTexts.some((q) => trimmed === q || trimmed.startsWith(q)) ||
    tokens.optionLabels.some((lbl) => trimmed === lbl)
  );
}

export function createQuestionFallbackTextSuppressor(card: PendingQuestionCard) {
  const tokens = buildCardMatcherTokens(card);
  let lineBuf = "";
  let suppressingList = false;

  const consumeCompleteLine = (line: string): string => {
    if (!suppressingList) {
      if (isFallbackStartLine(line, tokens)) {
        suppressingList = true;
        return "";
      }
      return line + "\n";
    }
    if (isFallbackContinuationLine(line, tokens)) {
      return "";
    }
    suppressingList = false;
    return line + "\n";
  };

  return {
    push(delta: string): string {
      if (!delta) return "";
      lineBuf += delta;
      let out = "";
      while (true) {
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) break;
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        out += consumeCompleteLine(line);
      }
      if (!suppressingList && lineBuf.length > 0) {
        const mightBePrefix = lineBuf.length < 16 && FALLBACK_PREFIX_CANDIDATE_RE.test(lineBuf);
        if (!mightBePrefix) {
          out += lineBuf;
          lineBuf = "";
        }
      }
      return out;
    },
    flush(): string {
      if (!lineBuf) return "";
      const rem = lineBuf;
      lineBuf = "";
      if (suppressingList) {
        if (isFallbackContinuationLine(rem, tokens)) return "";
        suppressingList = false;
        return rem;
      }
      return isFallbackStartLine(rem, tokens) ? "" : rem;
    },
  };
}

export function stripRedundantQuestionFallbackText(text: string, card: PendingQuestionCard): string {
  if (!text) return "";
  const filter = createQuestionFallbackTextSuppressor(card);
  const cleaned = filter.push(text) + filter.flush();
  return cleaned.replace(/\n{3,}/g, "\n\n").trimEnd();
}

function isClosedQuestionToolCall(host: EngineHost, threadId: string, toolCallId: string): boolean {
  if (host.isQuestionToolCallClosed?.(threadId, toolCallId)) return true;
  if (host.closedQuestionToolCallIds?.get(threadId)?.has(toolCallId)) return true;
  if (host.closedQuestions.get(threadId)?.toolCallId === toolCallId) return true;
  const state = host.questionStates?.get(threadId);
  return Boolean(state && state.card.toolCallId === toolCallId && state.status !== "pending");
}

function markQuestionToolCallClosed(host: EngineHost, threadId: string, toolCallId: string): void {
  const key = toolCallId.trim();
  if (!key) return;
  if (host.rememberClosedQuestionToolCallId) {
    host.rememberClosedQuestionToolCallId(threadId, key);
    return;
  }
  const map = host.closedQuestionToolCallIds;
  if (!map) return;
  let set = map.get(threadId);
  if (!set) {
    set = new Set();
    map.set(threadId, set);
  } else if (set.has(key)) {
    set.delete(key);
  }
  set.add(key);
  while (set.size > 200) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function unmarkQuestionToolCallClosed(host: EngineHost, threadId: string, toolCallId: string): void {
  host.closedQuestionToolCallIds?.get(threadId)?.delete(toolCallId.trim());
}

function hasUserMessageAfterToolCall(items: readonly TranscriptItem[], toolCallId: string): boolean {
  let seenToolCall = false;
  for (const item of items) {
    if (!seenToolCall) {
      if (item.type === "tool_call" && item.toolCallId === toolCallId) seenToolCall = true;
    } else if (item.type === "user") {
      return true;
    }
  }
  return false;
}

export function processQuestionToolUpdate(
  host: EngineHost, threadId: string, turn: Turn, u: RpcData, old?: Item<"tool_call"> & { kind?: string },
): void {
  const toolCallId = typeof u.toolCallId === "string" ? u.toolCallId.trim() : "";
  if (!toolCallId) return;
  if (isClosedQuestionToolCall(host, threadId, toolCallId)) return;
  const existing = host.questions.get(threadId) ?? null;
  const merged: RpcData = { ...u, title: u.title ?? old?.title, rawInput: u.rawInput ?? old?.rawInput };
  if (existing && toolCallId === existing.toolCallId && isQuestionToolTerminalFailure(merged)) {
    host.expireQuestion?.(threadId);
    return;
  }
  if (!isAskQuestionToolCall(merged, existing)) return;
  if (hasUserMessageAfterToolCall(host.store?.read?.(threadId) ?? [], toolCallId)) return;
  const card = extractPendingQuestionCardFromToolCall(merged, { turnId: turn.turnId, existing });
  if (!card) return;
  turn.hasActivity = true;
  turn.questionCard = card;
  turn.questionTextFilter ??= createQuestionFallbackTextSuppressor(card);
  const unchanged =
    existing && existing.toolCallId === card.toolCallId && existing.status === card.status &&
    JSON.stringify(existing.questions) === JSON.stringify(card.questions);
  if (!unchanged) host.setQuestion?.(threadId, card);
  const turnRef = host.sessions.get(threadId)?.turnStateRef;
  if (turnRef) turnRef.current = transitionTurnState(turnRef.current, { type: "REQUEST_QUESTION", toolCallId: card.toolCallId });
}

export function reconcileQuestionOnTurnFinalize(host: EngineHost, threadId: string, s: Session, capturedTurn?: Turn): void {
  if (s.steering) return;
  if (s.outcome !== "ok" || s.closing) {
    host.expireQuestion?.(threadId, s.closing ? "session_cancelled" : "turn_finalized");
    return;
  }
  const active = host.questions.get(threadId);
  if (active && capturedTurn?.questionCard?.toolCallId !== active.toolCallId) host.expireQuestion?.(threadId, "turn_finalized");
}

export type AnswerDispatchFn = (
  host: EngineHost, id: string, input: QueueMessageRequest, allowQueue?: boolean, interruptedTask?: string, trace?: TraceContext,
) => { thread: ThreadRecord; runId: string; queued: boolean; deduplicated: boolean };

export function answerQuestionCommand(
  host: EngineHost, threadId: string, rawInput: AnswerQuestionRequest, dispatchAnswer: AnswerDispatchFn, trace?: TraceContext,
): AnswerQuestionResponse {
  if (host.isDisposed()) throw httpError(503, "Kernel shutting down");
  const thread = host.db.thread(threadId);
  if (thread.archived) throw httpError(409, "Thread archived");
  const input = AnswerQuestionRequestSchema.parse(rawInput);
  const active = host.pendingQuestion ? host.pendingQuestion(threadId) : (host.questions.get(threadId) ?? null);
  const closed = host.closedQuestions.get(threadId);
  if (!active) {
    if (closed?.toolCallId === input.toolCallId) {
      throw httpError(closed.status === "answered" ? 409 : 410, closed.status === "answered" ? "该问答卡已提交回答" : "该问答卡已过期或对话已取消");
    }
    throw httpError(410, "当前没有待答问答卡，或问答已过期");
  }
  if (active.toolCallId !== input.toolCallId) {
    if (closed?.toolCallId === input.toolCallId && (closed.status === "expired" || closed.status === "dismissed")) {
      throw httpError(410, "该问答卡已过期或对话已取消");
    }
    throw httpError(409, "待答问题已变化，toolCallId 不匹配");
  }
  if (active.status && active.status !== "pending") {
    throw httpError(active.status === "answered" ? 409 : 410, active.status === "answered" ? "该问答卡已提交回答" : "该问答卡已过期");
  }
  const byId = new Map(active.questions.map((q) => [q.id, q]));
  const answeredIds = new Set<string>();
  for (const entry of input.answers) {
    const q = byId.get(entry.questionId);
    if (!q) throw httpError(400, `未知的问题 ID：${entry.questionId}`);
    if (answeredIds.has(entry.questionId)) {
      throw httpError(400, `问题「${q.header?.trim() || q.question.trim()}」存在重复回答`);
    }
    answeredIds.add(entry.questionId);
    const hasSelected = entry.selectedOptions.some((opt) => opt.trim().length > 0);
    if (!hasSelected && !entry.customText?.trim()) {
      throw httpError(400, `请先选择或补充问题「${q.header?.trim() || q.question.trim()}」的回答`);
    }
    if (!q.multiSelect && entry.selectedOptions.length > 1) {
      throw httpError(400, `问题「${q.header?.trim() || q.question.trim()}」仅支持单选`);
    }
  }
  for (const q of active.questions) {
    if (!answeredIds.has(q.id)) {
      throw httpError(400, `请完整回答问题「${q.header?.trim() || q.question.trim()}」`);
    }
  }
  const { promptText } = formatQuestionCardAnswer(active, input.answers);
  const activeState = host.questionStates?.get(threadId) ?? createQuestionCardState(active);
  if (isQuestionCardTerminal(activeState)) {
    throw httpError(activeState.status === "answered" ? 409 : 410, activeState.status === "answered" ? "该问答卡已提交回答" : "该问答卡已过期或对话已取消");
  }
  const beginStep = stepQuestionCardState(activeState, { type: "BEGIN_SUBMIT", toolCallId: input.toolCallId });
  if (!beginStep.transitioned) throw httpError(409, "该问答卡正在提交中");
  host.questionStates?.set(threadId, beginStep.state);
  host.questions.delete(threadId);
  markQuestionToolCallClosed(host, threadId, input.toolCallId);
  let dispatched: ReturnType<AnswerDispatchFn>;
  const creationSource = input.creationSource?.trim() || "user";
  const createdBy =
    input.createdBy?.trim() || (creationSource === "user" ? "question_card_user" : undefined);
  try {
    dispatched = dispatchAnswer(
      host,
      threadId,
      {
        requestId: randomUUID(),
        text: promptText,
        creationSource,
        ...(createdBy ? { createdBy } : {}),
      },
      true,
      undefined,
      trace,
    );
  } catch (err) {
    unmarkQuestionToolCallClosed(host, threadId, input.toolCallId);
    host.questionStates?.set(threadId, transitionQuestionCardState(beginStep.state, { type: "SUBMIT_FAILED", toolCallId: input.toolCallId }));
    host.questions.set(threadId, active);
    throw err;
  }
  const answeredAt = now();
  const answeredState = transitionQuestionCardState(beginStep.state, {
    type: "SUBMIT_SUCCEEDED",
    toolCallId: input.toolCallId,
    runId: dispatched.runId,
    at: answeredAt,
  });
  host.questionStates?.set(threadId, answeredState);
  host.closedQuestions.set(threadId, { ...active, status: toWireQuestionCardStatus(answeredState) });
  const turnRef = host.sessions.get(threadId)?.turnStateRef;
  if (turnRef) turnRef.current = transitionTurnState(turnRef.current, { type: "RESOLVE_QUESTION" });
  if (host.closedQuestions.size > 500) {
    const oldest = host.closedQuestions.keys().next().value;
    if (oldest) { host.closedQuestions.delete(oldest); host.questionStates?.delete(oldest); }
  }
  host.bus.emit({ type: "question-card-updated", threadId, card: null });
  return AnswerQuestionResponseSchema.parse({
    ok: true, threadId, toolCallId: active.toolCallId, answeredAt,
    status: dispatched.queued ? "queued" : "started", runId: dispatched.runId,
  });
}
