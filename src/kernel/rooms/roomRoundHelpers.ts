import { httpError } from "../db";
import {
  ROOM_MENTION_CONTEXT_BUDGET_CHARS,
  type ActiveRoomMemberStream,
  type DiscussionRoom,
  type RoomMember,
  type RoomMessage,
  type RoomMode,
} from "../../shared/contracts/rooms";
import type { RoomMetaFile } from "./roomStore";

function buildOmittedHistoryDigest(
  omitted: ReadonlyArray<{ seq?: number; speaker: string; compact: string }>,
  maxChars: number,
): string {
  if (!omitted.length || maxChars < 24) return "";
  const seqs = omitted.map((o) => o.seq).filter((s): s is number => typeof s === "number" && s > 0);
  const seqLabel = seqs.length ? `seq ${Math.min(...seqs)}..${Math.max(...seqs)} ` : "";
  const speakers = [...new Set(omitted.map((o) => o.speaker))].join("、");
  const prefix = `[增量上下文折叠 ${seqLabel}共 ${omitted.length} 条较早公开消息（发言人：${speakers}）：`;
  const suffix = "]";
  if (prefix.length + suffix.length >= maxChars) {
    return `[增量上下文折叠 ${seqLabel}共 ${omitted.length} 条较早公开消息（发言人：${speakers}）]`.slice(0, maxChars);
  }
  const previewBudget = Math.max(8, maxChars - prefix.length - suffix.length);
  const perItemLimit = Math.max(12, Math.floor(previewBudget / Math.min(omitted.length, 5)));
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < omitted.length; i++) {
    const item = omitted[i];
    const clean = item.compact.replace(/\s+/g, " ").trim();
    const tag = item.seq ? `#${item.seq} ${item.speaker}` : item.speaker;
    const snippet = `${tag}:${clean.slice(0, perItemLimit)}`;
    const sep = parts.length ? " | " : "";
    if (used + sep.length + snippet.length > previewBudget) {
      const rem = previewBudget - used - sep.length;
      if (rem >= 8) parts.push(`${snippet.slice(0, rem - 1)}…`);
      break;
    }
    parts.push(snippet);
    used += sep.length + snippet.length;
  }
  return `${prefix}${parts.join(" | ")}${suffix}`;
}

// A new seat has no session history. Keep the original questions verbatim,
// even when long answers would push them out of the compact history.
export function buildSeatHistory(messages: readonly RoomMessage[]): string {
  const questions = messages.filter(m => m.kind === "user");
  if (!questions.length) return buildLightweightHistoryContext(messages);
  const lines: string[] = [];
  let remaining = ROOM_MENTION_CONTEXT_BUDGET_CHARS;
  for (let i = questions.length - 1; i >= 0; i--) {
    const line = `[用户原话] ${questions[i].content}`;
    // The newest question can itself reach the 32k input limit.
    if (lines.length && line.length + 1 > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  const other = buildLightweightHistoryContext(messages.filter(m => m.kind !== "user"), remaining);
  return [...lines.reverse(), other].filter(Boolean).join("\n");
}

export function buildLightweightHistoryContext(
  messages: readonly RoomMessage[],
  charBudget = ROOM_MENTION_CONTEXT_BUDGET_CHARS,
): string {
  if (!messages.length || charBudget <= 0) return "";
  const rendered: Array<{ seq?: number; speaker: string; compact: string; line: string }> = [];
  let totalCost = 0;
  for (const m of messages) {
    if (m.kind === "blind_reveal") continue;
    const who = m.memberLabel ?? m.memberId ?? "成员";
    const speaker =
      m.kind === "user" ? "用户"
        : m.kind === "steward_summary" ? "AI管家"
        : m.kind === "judge_summary" ? `裁判(${who})`
        : m.kind === "conclusion_approved" ? "老板拍板"
        : who;
    const body = m.status === "error" ? `[失败: ${m.error ?? m.content}]` : m.content.trim();
    const compact = body.length > 2000 ? `${body.slice(0, 2000)}…(已略)` : body;
    const line = `[${m.mode === "blind" ? "盲评" : "追问"} · ${speaker}]: ${compact}`;
    totalCost += (rendered.length ? 1 : 0) + line.length;
    rendered.push({ seq: m.seq, speaker, compact, line });
  }
  if (!rendered.length) return "";
  if (totalCost <= charBudget) return rendered.map((r) => r.line).join("\n");

  const digestReserve = charBudget >= 500 ? 400 : Math.floor(charBudget * 0.35);
  const tailBudget = Math.max(0, charBudget - digestReserve - 1);
  const lines: string[] = [];
  let used = 0;
  let firstIncludedIdx = rendered.length;
  for (let i = rendered.length - 1; i >= 0; i--) {
    const { line } = rendered[i];
    const cost = line.length + (lines.length ? 1 : 0);
    if (used + cost > tailBudget && lines.length > 0) break;
    if (cost > tailBudget) {
      if (tailBudget >= 24) {
        lines.unshift(`${line.slice(0, Math.max(16, tailBudget - 1))}…`);
        firstIncludedIdx = i;
      }
      break;
    }
    lines.unshift(line);
    used += cost;
    firstIncludedIdx = i;
  }
  const omitted = rendered.slice(0, firstIncludedIdx);
  const header = buildOmittedHistoryDigest(omitted, digestReserve);
  if (!header) return lines.join("\n");
  return lines.length ? `${header}\n${lines.join("\n")}` : header;
}

export function buildSeatPromptText(p: {
  room: DiscussionRoom;
  member: RoomMember;
  mode: RoomMode;
  historyContext: string;
  isIncremental: boolean;
  userPromptOrQuoted: string;
  hasQuotes: boolean;
}): string {
  const parts =
    p.mode === "blind"
      ? [
          `你正在参与多模型「独立盲评会诊」（讨论组：${p.room.title}）。`,
          `你的身份名称：${p.member.label}。`,
          "请严格独立作答，不要假设或引用其他未给出的同行观点；给出清晰、可验证的分析与结论。",
        ]
      : [`你正在参与多模型讨论组「${p.room.title}」的自由追问环节。`, `你的身份名称：${p.member.label}。`];
  if (p.member.roleHint) parts.push(`你的视角提示：${p.member.roleHint}`);
  if (p.room.topic) parts.push(`讨论背景：${p.room.topic}`);
  if (p.historyContext) {
    const label = p.isIncremental ? "自上次发言后的公开讨论增量" : p.mode === "blind" ? "过往已完成轮次摘要" : "近期讨论上下文摘要";
    parts.push(`${label}：\n${p.historyContext}`);
  }
  const qLabel = p.mode === "blind" ? "本轮会诊问题" : "用户最新追问";
  parts.push(p.hasQuotes ? p.userPromptOrQuoted : `${qLabel}：\n${p.userPromptOrQuoted}`);
  return parts.join("\n\n");
}

export function buildJudgePrompt(
  room: DiscussionRoom,
  judge: RoomMember,
  userQuestion: string,
  answers: readonly RoomMessage[],
  extraPrompt?: string,
  attendanceHeader?: string,
): string {
  const blocks = answers.map((a, idx) => {
    const tag = `${idx + 1}. ${a.memberLabel ?? a.memberId ?? "成员"} (${a.entryId ?? ""}${a.modelId ? ` / ${a.modelId}` : ""})`;
    return `### ${tag}\n${a.content}`;
  });
  return [
    `你现在担任多模型讨论组「${room.title}」的综合裁判（${judge.label}）。`,
    judge.roleHint ? `你的裁判视角：${judge.roleHint}` : "",
    room.topic ? `讨论背景：${room.topic}` : "",
    attendanceHeader?.trim() ? `本轮出勤情况（如实保留，勿脑补缺席席位观点）：\n${attendanceHeader.trim()}` : "",
    `原始问题：\n${userQuestion}`,
    `各成员有效回答如下：\n\n${blocks.join("\n\n")}`,
    "请输出结构化的裁判综合结论，至少包含：\n1. 共识要点（各方一致认可的结论）\n2. 核心分歧（不同方案或判断的差异与原因）\n3. 建议行动（面向执行者的明确优先级建议与风险提示）",
    extraPrompt?.trim() ? `补充裁决要求：${extraPrompt.trim()}` : "",
  ].filter(Boolean).join("\n\n");
}

export const ROOM_INTERRUPTED_SEAT_MESSAGE = "执行机重启，该席位在结果落盘前中断，可手动原位补答";

export interface RoundSeatProgress {
  question: RoomMessage | undefined;
  kind: "blind_answer" | "mention_reply";
  targetMemberIds: string[];
  latestReplyByMember: Map<string, RoomMessage>;
  interruptedMemberIds: string[];
  unresolvedBlindSeatIds: Set<string>;
}

export interface RetryTargetSpec {
  member: RoomMember;
  prevReply?: RoomMessage;
  isInterruptedRecovery: boolean;
}

/**
 * Resolves the single unambiguous round ID eligible for auto-approval when a user
 * sends an approval message.
 *
 * - Without any quote (`quotedRoundId` / `quotedMessageIds`), falls back to the latest
 *   approved-eligible `steward_summary` round.
 * - With `quotedMessageIds` and/or `quotedRoundId`, every quoted message must exist in
 *   the room and all quoted targets must resolve to one unique revealed round; otherwise
 *   returns `null` so auto-approval is refused instead of approving the wrong round.
 */
export function resolveAutoApprovalTargetRound(params: {
  room: DiscussionRoom;
  unrevealedRoundIds?: readonly string[];
  quotedRoundId?: string;
  quotedMessageIds?: readonly string[];
}): string | null {
  const { room } = params;
  const unrevealed = new Set(params.unrevealedRoundIds ?? room.unrevealedRoundIds ?? []);
  const explicitRoundId = params.quotedRoundId?.trim() || undefined;
  const hasRawQuotedMessages = Array.isArray(params.quotedMessageIds) && params.quotedMessageIds.length > 0;
  const normalizedMsgIds = hasRawQuotedMessages
    ? params.quotedMessageIds!.map((id) => id.trim()).filter(Boolean)
    : [];
  const hasExplicitQuote = Boolean(explicitRoundId) || hasRawQuotedMessages;

  if (!hasExplicitQuote) {
    const latestSummary = room.messages.findLast(
      (m) =>
        (m.kind === "steward_summary" || m.kind === "judge_summary") &&
        m.status === "ok" &&
        !unrevealed.has(m.roundId),
    );
    if (!latestSummary) return null;
    const roundApprovals = (room.approvals ?? []).filter((a) => a.roundId === latestSummary.roundId);
    if (roundApprovals.length > 0) {
      if (latestSummary.summaryHash && roundApprovals.some((a) => a.summaryHash === latestSummary.summaryHash)) {
        return null;
      }
      if (!latestSummary.summaryHash && roundApprovals.some((a) => a.summaryMessageId === latestSummary.messageId)) {
        return null;
      }
    } else if (room.messages.some((m) => m.kind === "conclusion_approved" && m.roundId === latestSummary.roundId)) {
      return null;
    }
    return latestSummary.roundId;
  }

  if (hasRawQuotedMessages && normalizedMsgIds.length === 0) return null;

  const resolvedRounds = new Set<string>();
  if (explicitRoundId) {
    if (!room.messages.some((m) => m.roundId === explicitRoundId)) return null;
    resolvedRounds.add(explicitRoundId);
  }

  if (normalizedMsgIds.length > 0) {
    const byId = new Map(room.messages.map((m) => [m.messageId, m]));
    for (const msgId of normalizedMsgIds) {
      const msg = byId.get(msgId);
      if (!msg || !msg.roundId?.trim()) return null;
      resolvedRounds.add(msg.roundId);
    }
  }

  if (resolvedRounds.size !== 1) return null;
  const targetRoundId = [...resolvedRounds][0]!;
  if (unrevealed.has(targetRoundId)) return null;

  const targetSummary = room.messages.findLast(
    (m) =>
      m.roundId === targetRoundId &&
      (m.kind === "steward_summary" || m.kind === "judge_summary") &&
      m.status === "ok",
  );
  if (!targetSummary) return null;
  const roundApprovals = (room.approvals ?? []).filter((a) => a.roundId === targetRoundId);
  if (roundApprovals.length > 0) {
    if (targetSummary.summaryHash && roundApprovals.some((a) => a.summaryHash === targetSummary.summaryHash)) {
      return null;
    }
    if (!targetSummary.summaryHash && roundApprovals.some((a) => a.summaryMessageId === targetSummary.messageId)) {
      return null;
    }
  } else if (room.messages.some((m) => m.kind === "conclusion_approved" && m.roundId === targetRoundId)) {
    return null;
  }
  return targetRoundId;
}

export function resolveRoundParticipantBotIds(room: DiscussionRoom, roundId: string): string[] {
  const successfulReplies = room.messages.filter(
    (m) =>
      m.roundId === roundId &&
      (m.kind === "blind_answer" || m.kind === "mention_reply") &&
      m.status === "ok" &&
      m.content.trim().length > 0,
  );
  if (successfulReplies.length === 0) return [];
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));
  const botIds: string[] = [];
  const seen = new Set<string>();
  for (const msg of successfulReplies) {
    let resolvedBotId: string | null = null;
    if (msg.botId !== undefined) {
      resolvedBotId = msg.botId.trim() || null;
    } else if (msg.memberBotId !== undefined) {
      resolvedBotId = msg.memberBotId ? msg.memberBotId.trim() || null : null;
    } else if (msg.memberId) {
      const member = memberById.get(msg.memberId);
      resolvedBotId = member?.botBoundAt ? null : member?.botId?.trim() || null;
    }
    if (resolvedBotId && !seen.has(resolvedBotId)) {
      seen.add(resolvedBotId);
      botIds.push(resolvedBotId);
    }
  }
  return botIds;
}

export function hasUnresolvedStagedBlindSeats(params: {
  meta: RoomMetaFile;
  roundId: string;
  targetMemberIds: readonly string[];
  activeSeatIds: ReadonlySet<string>;
}): boolean {
  const { meta, roundId, targetMemberIds, activeSeatIds } = params;
  const staged = meta.stagedBlindAnswers[roundId] ?? [];
  const settledMemberIds = new Set(staged.map((m) => m.memberId).filter((id): id is string => Boolean(id)));
  const memberById = new Set(meta.members.map((m) => m.memberId));
  const effectiveTargets =
    targetMemberIds.length > 0
      ? targetMemberIds
      : meta.members.filter((m) => m.enabled !== false).map((m) => m.memberId);
  for (const memberId of effectiveTargets) {
    if (activeSeatIds.has(memberId)) return true;
    if (!settledMemberIds.has(memberId) && memberById.has(memberId)) return true;
  }
  return false;
}

export function getRoundTargetMemberIds(room: DiscussionRoom, question: RoomMessage): string[] {
  const raw = question.targetMemberIds?.length
    ? question.targetMemberIds
    : room.members.filter((m) => m.enabled !== false).map((m) => m.memberId);
  return [...new Set(raw.filter(Boolean))];
}

/**
 * Computes round seat progress strictly from persisted round facts (persisted user question
 * targetMemberIds, persisted public/staged replies) combined with currently running seat IDs.
 */
export function analyzeRoundSeatProgress(params: {
  room: DiscussionRoom;
  meta: RoomMetaFile;
  roundId: string;
  activeSeatIds: ReadonlySet<string>;
}): RoundSeatProgress {
  const { room, meta, roundId, activeSeatIds } = params;
  const publicRoundMsgs = room.messages.filter((m) => m.roundId === roundId);
  const stagedMsgs = meta.stagedBlindAnswers[roundId] ?? [];
  const question = publicRoundMsgs.find((m) => m.kind === "user");
  const kind: "blind_answer" | "mention_reply" =
    question?.mode === "blind" ? "blind_answer" : "mention_reply";
  const allReplies = [...publicRoundMsgs, ...stagedMsgs].filter((m) => m.kind === kind);
  const latestReplyByMember = new Map<string, RoomMessage>();
  for (const msg of allReplies) {
    if (msg.memberId) latestReplyByMember.set(msg.memberId, msg);
  }

  const targetMemberIds = question ? getRoundTargetMemberIds(room, question) : [];
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));
  const interruptedMemberIds: string[] = [];
  const unresolvedBlindSeatIds = new Set<string>();

  for (const memberId of targetMemberIds) {
    if (activeSeatIds.has(memberId)) {
      unresolvedBlindSeatIds.add(memberId);
      continue;
    }
    const latestReply = latestReplyByMember.get(memberId);
    if (!latestReply) {
      if (memberById.has(memberId)) {
        interruptedMemberIds.push(memberId);
        unresolvedBlindSeatIds.add(memberId);
      }
      continue;
    }
    // Seats with a persisted `ok` or terminal/explicitly-stopped `error` reply are settled.
  }

  return {
    question,
    kind,
    targetMemberIds,
    latestReplyByMember,
    interruptedMemberIds,
    unresolvedBlindSeatIds,
  };
}

/**
 * Finds unrevealed blind rounds where every persisted target seat is already settled
 * (no running seats and no interrupted absent seats), eligible for idempotent recovery reveal
 * without re-running any model.
 */
export function findReadyToRevealBlindRoundIds(params: {
  room: DiscussionRoom;
  meta: RoomMetaFile;
  activeSeatIdsByRound: (roundId: string) => ReadonlySet<string>;
}): string[] {
  const { room, meta, activeSeatIdsByRound } = params;
  const ready: string[] = [];
  for (const roundId of meta.unrevealedRoundIds) {
    if (room.messages.some((m) => m.roundId === roundId && m.kind === "blind_reveal")) {
      continue;
    }
    const activeSeatIds = activeSeatIdsByRound(roundId);
    if (activeSeatIds.size > 0) continue;
    const progress = analyzeRoundSeatProgress({ room, meta, roundId, activeSeatIds });
    if (!progress.question || progress.question.mode !== "blind" || progress.targetMemberIds.length === 0) {
      continue;
    }
    if (progress.interruptedMemberIds.length > 0 || progress.unresolvedBlindSeatIds.size > 0) {
      continue;
    }
    ready.push(roundId);
  }
  return ready;
}

/**
 * Builds masked stream projections for unrevealed blind rounds, including both staged answers
 * and absent target seats interrupted before their first answer could be persisted.
 */
export function buildUnrevealedBlindStreams(params: {
  room: DiscussionRoom;
  meta: RoomMetaFile;
  seenKeys: Set<string>;
}): ActiveRoomMemberStream[] {
  const { room, meta, seenKeys } = params;
  const out: ActiveRoomMemberStream[] = [];
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));

  for (const roundId of meta.unrevealedRoundIds) {
    const runningSeatIds = new Set<string>();
    const prefix = `${roundId}::`;
    for (const key of seenKeys) {
      if (key.startsWith(prefix)) runningSeatIds.add(key.slice(prefix.length));
    }

    for (const m of meta.stagedBlindAnswers[roundId] ?? []) {
      const memberId = m.memberId ?? "unknown";
      const key = `${roundId}::${memberId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push({
        attemptId: m.messageId,
        roundId,
        memberId,
        memberLabel: m.memberLabel ?? memberId,
        kind: "blind_answer",
        entryId: m.entryId ?? "unknown",
        ...(m.modelId ? { modelId: m.modelId } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        account: m.account ?? null,
        phase: m.status === "ok" ? "done" : "error",
        content: "",
        masked: true,
        seq: 1_000_000,
        startedAt: m.createdAt,
        ...(m.status === "error" ? { error: m.error, errorCategory: m.errorCategory } : {}),
        ...(m.latencyMs !== undefined ? { latencyMs: m.latencyMs } : {}),
      });
    }

    const progress = analyzeRoundSeatProgress({
      room,
      meta,
      roundId,
      activeSeatIds: runningSeatIds,
    });
    if (!progress.question) continue;
    for (const memberId of progress.interruptedMemberIds) {
      const key = `${roundId}::${memberId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const member = memberById.get(memberId);
      out.push({
        attemptId: `interrupted:${roundId}:${memberId}`,
        roundId,
        memberId,
        memberLabel: member?.label ?? memberId,
        kind: "blind_answer",
        entryId: member?.entryId ?? "unknown",
        ...(member?.modelId ? { modelId: member.modelId } : {}),
        ...(member?.effort ? { effort: member.effort } : {}),
        account: member?.accountOverride ?? member?.lastAccount ?? null,
        phase: "error",
        content: "",
        masked: true,
        seq: 1_000_000,
        startedAt: progress.question.createdAt,
        error: ROOM_INTERRUPTED_SEAT_MESSAGE,
        errorCategory: "unknown",
      });
    }
  }

  return out;
}

/**
 * Resolves retry/recovery targets for a round, supporting both previously failed replies
 * and absent target seats interrupted before their first result persisted.
 */
export function resolveRoundRetryTargets(params: {
  room: DiscussionRoom;
  meta: RoomMetaFile;
  roundId: string;
  memberId?: string;
  activeSeatIds: ReadonlySet<string>;
}): { question: RoomMessage; kind: "blind_answer" | "mention_reply"; targets: RetryTargetSpec[] } {
  const { room, meta, roundId, memberId, activeSeatIds } = params;
  const progress = analyzeRoundSeatProgress({ room, meta, roundId, activeSeatIds });
  const { question, kind, targetMemberIds, latestReplyByMember } = progress;
  if (!question) throw httpError(404, "找不到原问题");
  const targetIdSet = new Set(targetMemberIds);

  if (memberId) {
    const member = room.members.find((m) => m.memberId === memberId);
    if (!member || member.enabled === false) throw httpError(404, `成员不存在或已停用：${memberId}`);
    if (activeSeatIds.has(member.memberId)) throw httpError(409, "该席位仍在作答中");
    const prevReply = latestReplyByMember.get(member.memberId);
    if (prevReply) {
      if (prevReply.status !== "error") throw httpError(409, "该席位已作答成功，无需补答");
      return {
        question,
        kind,
        targets: [{ member, prevReply, isInterruptedRecovery: false }],
      };
    }
    if (!targetIdSet.has(member.memberId)) {
      throw httpError(404, "找不到该席位的历史回答");
    }
    return {
      question,
      kind,
      targets: [{ member, isInterruptedRecovery: true }],
    };
  }

  const targets: RetryTargetSpec[] = [];
  for (const member of room.members) {
    if (member.enabled === false) continue;
    if (activeSeatIds.has(member.memberId)) throw httpError(409, "该轮仍有席位在作答中");
    const prevReply = latestReplyByMember.get(member.memberId);
    if (prevReply?.status === "error") {
      targets.push({ member, prevReply, isInterruptedRecovery: false });
    } else if (!prevReply && targetIdSet.has(member.memberId)) {
      targets.push({ member, isInterruptedRecovery: true });
    }
  }
  if (!targets.length) throw httpError(409, "没有可重试的失败成员");
  return { question, kind, targets };
}

export interface RoundAttendanceSeatIssue {
  memberId: string;
  label: string;
  reason: string;
}

export interface RoundAttendanceSummary {
  expectedCount: number;
  answeredCount: number;
  answeredLabels: string[];
  absentSeats: RoundAttendanceSeatIssue[];
  isUnrevealed: boolean;
  headerLine: string;
}

/**
 * Summarize round attendance from target seat list and latest per-seat outcome.
 * - A seat retried to success is counted once.
 * - Unrevealed blind rounds never leak member identities or staged outcomes.
 */
export function summarizeRoundAttendance(params: {
  room: DiscussionRoom;
  meta: RoomMetaFile;
  roundId: string;
  activeSeatIds: ReadonlySet<string>;
}): RoundAttendanceSummary {
  const { room, meta, roundId, activeSeatIds } = params;
  const progress = analyzeRoundSeatProgress({ room, meta, roundId, activeSeatIds });
  const isUnrevealed = meta.unrevealedRoundIds.includes(roundId);
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));
  const publicReplies = room.messages.filter(
    (m) => m.roundId === roundId && (m.kind === "blind_answer" || m.kind === "mention_reply"),
  );
  const latestPublicByMember = new Map<string, RoomMessage>();
  for (const msg of publicReplies) {
    if (msg.memberId) latestPublicByMember.set(msg.memberId, msg);
  }

  const expectedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of progress.targetMemberIds) {
    if (!seen.has(id)) {
      seen.add(id);
      expectedIds.push(id);
    }
  }
  if (expectedIds.length === 0 && !isUnrevealed) {
    for (const [memberId, msg] of latestPublicByMember.entries()) {
      if (msg.status === "ok" && msg.content.trim() && !seen.has(memberId)) {
        seen.add(memberId);
        expectedIds.push(memberId);
      }
    }
  }

  const expectedCount = expectedIds.length;
  if (expectedCount === 0) {
    return { expectedCount: 0, answeredCount: 0, answeredLabels: [], absentSeats: [], isUnrevealed, headerLine: "" };
  }
  if (isUnrevealed) {
    return {
      expectedCount,
      answeredCount: 0,
      answeredLabels: [],
      absentSeats: [],
      isUnrevealed: true,
      headerLine: `> 本轮盲答尚未揭晓，暂不披露席位名单（本轮应答 ${expectedCount} 席）`,
    };
  }

  const answeredLabels: string[] = [];
  const absentSeats: RoundAttendanceSeatIssue[] = [];
  for (const memberId of expectedIds) {
    const latest = latestPublicByMember.get(memberId);
    const label = memberById.get(memberId)?.label ?? latest?.memberLabel ?? memberId;
    if (latest && latest.status === "ok" && latest.content.trim()) {
      answeredLabels.push(label);
    } else if (activeSeatIds.has(memberId)) {
      absentSeats.push({ memberId, label, reason: "作答中" });
    } else if (latest && latest.status === "error") {
      absentSeats.push({ memberId, label, reason: "报错" });
    } else {
      absentSeats.push({ memberId, label, reason: "缺席未答" });
    }
  }

  const absentText = absentSeats.length
    ? absentSeats.map((s) => `${s.label}（${s.reason}）`).join("、")
    : "无";
  return {
    expectedCount,
    answeredCount: answeredLabels.length,
    answeredLabels,
    absentSeats,
    isUnrevealed: false,
    headerLine: `> 本轮应答 ${expectedCount} 席、实答 ${answeredLabels.length} 席、缺席/报错席位：${absentText}`,
  };
}

export function prependRoundAttendanceHeader(content: string, headerLine: string): string {
  const cleanHeader = headerLine.trim();
  if (!cleanHeader) return content;
  const trimmed = content.trimStart();
  if (trimmed.startsWith(cleanHeader)) return trimmed;
  return `${cleanHeader}\n\n${trimmed}`;
}

export function attachAttendanceAndSummaryHash(
  msg: RoomMessage,
  headerLine: string,
  computeHash: (draft: Pick<RoomMessage, "kind" | "content" | "steward">) => string,
  parsed?: { displayContent: string; summary: NonNullable<RoomMessage["steward"]> },
): RoomMessage {
  const base: RoomMessage = {
    ...msg,
    ...(parsed
      ? { content: prependRoundAttendanceHeader(parsed.displayContent, headerLine), steward: parsed.summary }
      : msg.status === "ok"
        ? { content: prependRoundAttendanceHeader(msg.content, headerLine) }
        : {}),
  };
  return base.status === "ok" ? { ...base, summaryHash: computeHash(base) } : base;
}

// A failed operation rejects its own caller, but must not poison later writes.
export function serializeRoomTask<T>(queues: Map<string, Promise<void>>, key: string, run: () => T | Promise<T>) {
  const next = (queues.get(key) ?? Promise.resolve()).then(run);
  const release = () => { if (queues.get(key) === tail) queues.delete(key); };
  const tail = next.then(release, release);
  queues.set(key, tail);
  return next;
}
