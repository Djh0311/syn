import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { httpError } from "../db";
import {
  parseStewardMention,
  ROOM_BOT_MEMORY_BLOCK_MAX_BYTES,
  ROOM_IDLE_DISTILL_MS,
  ROOM_MENTION_CONTEXT_BUDGET_CHARS,
  ROOM_STEWARD_DEFAULT_LABEL,
  ROOM_STEWARD_MEMBER_ID,
  StewardStructuredSummarySchema,
  type ApproveRoomConclusionRequest,
  type DiscussionRoom,
  type RoomApprovalRecord,
  type RoomErrorCategory,
  type RoomMember,
  type RoomMessage,
  type StewardFollowUpChip,
  type StewardStructuredSummary,
} from "../../shared/contracts/rooms";
import { buildQuotedDiscussionPrompt } from "./roomQuoteBuilder";
import { buildLightweightHistoryContext, resolveRoundParticipantBotIds } from "./roomRoundHelpers";
import type { RoomBotMemoryWriter } from "./roomSubchannelTypes";
import type { RoomService } from "./roomService";

export const STEWARD_MEMBER_ID = ROOM_STEWARD_MEMBER_ID;
export const STEWARD_LABEL = ROOM_STEWARD_DEFAULT_LABEL;

export { parseStewardMention };
const mentionBoundary = /[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/;

export function resolveMentionTargets(
  members: readonly RoomMember[],
  prompt: string,
  explicitTargetIds?: readonly string[],
): RoomMember[] {
  const byId = new Map(members.map((member) => [member.memberId, member]));
  if (explicitTargetIds?.length) {
    const selectedIds = new Set<string>();
    for (const id of explicitTargetIds) {
      if (id === ROOM_STEWARD_MEMBER_ID) continue;
      if (!byId.has(id)) throw httpError(400, "未找到指定成员：" + id);
      selectedIds.add(id);
    }
    return members.filter((member) => selectedIds.has(member.memberId));
  }
  const selectedIds = new Set<string>();
  if (/(?:^|[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》])@(?:all|全体成员|全体)(?=$|[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》])/i.test(prompt)) {
    for (const member of members) if (member.enabled !== false) selectedIds.add(member.memberId);
  }
  const candidates = members
    .flatMap((member) => [{ key: member.label.trim(), memberId: member.memberId }, { key: member.memberId.trim(), memberId: member.memberId }])
    .filter((candidate) => candidate.key.length > 0)
    .sort((a, b) => b.key.length - a.key.length);
  for (let i = 0; i < prompt.length; i++) {
    if (prompt[i] !== "@") continue;
    if (i > 0 && !mentionBoundary.test(prompt[i - 1]!)) continue;
    const after = prompt.slice(i + 1);
    for (const candidate of candidates) {
      if (!after.toLowerCase().startsWith(candidate.key.toLowerCase())) continue;
      const next = after[candidate.key.length];
      if (next === undefined || mentionBoundary.test(next)) {
        selectedIds.add(candidate.memberId);
        break;
      }
    }
  }
  const resolved = members.filter((member) => selectedIds.has(member.memberId));
  if (resolved.length) return resolved;
  if (parseStewardMention(prompt, members).mentionsSteward) return [];
  const enabledFallback = members.filter((member) => member.enabled !== false);
  if (!enabledFallback.length) throw httpError(400, "请至少开启 1 位发言成员");
  return enabledFallback;
}

export function isStewardEnabled(room: Pick<DiscussionRoom, "stewardEnabled">): boolean {
  return room.stewardEnabled === true;
}

export function findLatestSummarizableRoundId(
  room: Pick<DiscussionRoom, "messages">,
  opts?: {
    partial?: boolean;
    unrevealedRoundIds?: readonly string[];
    stagedBlindAnswers?: Readonly<Record<string, readonly RoomMessage[]>>;
  },
): string | undefined {
  if (opts?.partial && opts.unrevealedRoundIds?.length && opts.stagedBlindAnswers) {
    for (let i = opts.unrevealedRoundIds.length - 1; i >= 0; i--) {
      const rid = opts.unrevealedRoundIds[i]!;
      const staged = opts.stagedBlindAnswers[rid];
      if (staged?.some((m) => m.status === "ok" && m.content.trim().length > 0)) {
        return rid;
      }
    }
  }
  for (let i = room.messages.length - 1; i >= 0; i--) {
    const m = room.messages[i]!;
    if (
      (m.kind === "blind_answer" || m.kind === "mention_reply") &&
      m.status === "ok" &&
      m.content.trim().length > 0
    ) {
      return m.roundId;
    }
  }
  return undefined;
}

export function classifyRoomError(errorText?: string, cancelled = false): RoomErrorCategory {
  if (cancelled) return "cancelled";
  const text = (errorText ?? "").toLowerCase();
  if (!text) return "unknown";
  if (/已手动停掉这一席|本轮已取消|aborted|cancelled|canceled/.test(text)) return "cancelled";
  if (/econnreset|etimedout|enotfound|econnrefused|eai_again|socket hang up|fetch failed|network|网络|断连|连接超时/.test(text)) {
    return "network";
  }
  if (/429|rate.?limit|quota|too many requests|insufficient_quota|限流|额度|配额/.test(text)) {
    return "quota_rate_limit";
  }
  if (/401|403|unauthorized|unauthenticated|auth.?expired|token.?expired|invalid.?api.?key|登录过期|未登录|认证失败/.test(text)) {
    return "auth_expired";
  }
  if (/400|invalid.?param|model.?not.?found|unsupported.?model|context.?length|参数|模型不可用|未采用/.test(text)) {
    return "invalid_params";
  }
  if (/tool.?error|mcp|enoent|eacces|exit code|spawn|工具执行|工具报错/.test(text)) {
    return "tool_error";
  }
  return "unknown";
}

export function resolveStewardHostMember(room: DiscussionRoom, requestedMemberId?: string): RoomMember {
  const pick =
    (requestedMemberId ? room.members.find((m) => m.memberId === requestedMemberId) : undefined) ??
    (room.stewardMemberId ? room.members.find((m) => m.memberId === room.stewardMemberId) : undefined) ??
    room.members.find((m) => m.enabled !== false) ??
    room.members[0];
  if (!pick) throw httpError(400, "讨论组没有可用的管家宿主成员");
  return {
    ...pick,
    memberId: STEWARD_MEMBER_ID,
    label: STEWARD_LABEL,
  };
}

export function formatSeatTag(members: readonly RoomMember[], msg: RoomMessage): string {
  const idx = msg.memberId ? members.findIndex((m) => m.memberId === msg.memberId) : -1;
  const seatNo = idx >= 0 ? `#${idx + 1} ` : "";
  const label = msg.memberLabel ?? msg.memberId ?? "成员";
  return `[${seatNo}${label}]`;
}

export function buildStewardReferencedContext(params: {
  room: DiscussionRoom;
  unrevealedRoundIds?: readonly string[];
  stagedMessageIds?: ReadonlySet<string>;
  roundId: string;
  userQuestion: string;
  quotedMessageIds?: readonly string[];
  quotedRoundId?: string;
}): string | undefined {
  const unrevealedSet = new Set(params.unrevealedRoundIds ?? params.room.unrevealedRoundIds ?? []);
  const eligibleMsgs = params.room.messages.filter((m) => {
    if (m.roundId === params.roundId) return false;
    if (unrevealedSet.has(m.roundId)) return false;
    if (params.stagedMessageIds?.has(m.messageId)) return false;
    return true;
  });
  const sections: string[] = [];
  if (params.quotedMessageIds?.length || params.quotedRoundId) {
    const quoted = buildQuotedDiscussionPrompt({
      room: { ...params.room, messages: eligibleMsgs, unrevealedRoundIds: [...unrevealedSet] },
      userPrompt: params.userQuestion,
      quotedMessageIds: params.quotedMessageIds,
      quotedRoundId: params.quotedRoundId,
      blockedMessageIds: params.stagedMessageIds,
    });
    if (quoted.hasQuotes && quoted.quoteBlock.trim()) {
      sections.push(`用户显式引用的过往讨论内容：\n${quoted.quoteBlock.trim()}`);
    }
  }
  const historyMsgs = eligibleMsgs.filter(
    (m) =>
      m.kind === "user" ||
      m.kind === "steward_summary" ||
      m.kind === "judge_summary" ||
      m.kind === "conclusion_approved" ||
      ((m.kind === "blind_answer" || m.kind === "mention_reply") && m.status === "ok" && m.content.trim().length > 0),
  );
  const recentHistory = buildLightweightHistoryContext(historyMsgs, ROOM_MENTION_CONTEXT_BUDGET_CHARS);
  if (recentHistory.trim()) {
    sections.push(`近期已落盘公开讨论上下文（可供参考汇总）：\n${recentHistory.trim()}`);
  }
  return sections.length ? sections.join("\n\n") : undefined;
}

export function buildStewardSynthesisPrompt(params: {
  room: DiscussionRoom;
  roundId: string;
  userQuestion: string;
  answers: readonly RoomMessage[];
  partial?: boolean;
  lateUpdatedFromSeats?: readonly string[];
  extraPrompt?: string;
  referencedContext?: string;
}): string {
  const { room, userQuestion, answers, partial, lateUpdatedFromSeats, extraPrompt, referencedContext } = params;
  const blocks = answers.map((a) => {
    const seatTag = formatSeatTag(room.members, a);
    const meta = [a.entryId ?? "", a.modelId ?? ""].filter(Boolean).join(" / ");
    const lateNote = a.lateArrival ? " [晚到补充]" : "";
    return `### ${seatTag}${meta ? ` (${meta})` : ""}${lateNote}\n${a.content.trim()}`;
  });

  const parts = [
    `你是多模型讨论组「${room.title}」的 AI 管家（顺从型幕僚，不越权拍板，不自动 @ 任何成员发言）。`,
    room.topic ? `讨论背景：${room.topic}` : "",
    "本轮问题：\n" + (userQuestion || "（用户尚未补充问题，请依据讨论主题直接作答）"),
    answers.length
      ? "各席位有效回答（请在引用观点时严格标注席位编号，如 [#1 成员名]、[#2 成员名]）：\n\n" + blocks.join("\n\n")
      : "",
    referencedContext?.trim() ? referencedContext.trim() : "",
    partial ? "注意：当前为「先按已答完的总结」部分汇总，仍有其他席位正在作答中。" : "",
    lateUpdatedFromSeats?.length
      ? `补充说明：以下席位刚刚晚到完成作答（${lateUpdatedFromSeats.join("、")}），请将其观点吸收进本次更新汇总。`
      : "",
    [
      "请严格按以下 Markdown 二级标题结构输出汇总（每个标题下使用 `- ` 列表项，若无内容写 `- 暂无`）：",
      "## 共识",
      "## 分歧（保留少数派）",
      "## 待拍板",
      "## 仅建议",
      "## 建议追问",
      "（「## 建议追问」最多给 3 条，格式：`- 按钮标签 | 目标成员名（逗号分隔） | 追问提示词`；仅作用户点击建议，切勿触发任何自动执行。）",
    ].join("\n"),
    extraPrompt?.trim() ? `老板补充要求（请优先按此要求汇总）：${extraPrompt.trim()}` : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

function cleanBulletLine(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+\.)\s*/, "").trim();
}

function isPlaceholderItem(text: string): boolean {
  return /^(?:暂无|无|none|n\/a|-)$/i.test(text.trim());
}

function resolveMemberIdsFromHint(hint: string, members: readonly RoomMember[]): string[] {
  const tokens = hint
    .split(/[,，、/\s]+/)
    .map((t) => t.trim().replace(/^@/, ""))
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    const matched = members.find(
      (m) => m.memberId.toLowerCase() === low || m.label.trim().toLowerCase() === low,
    );
    if (matched && !seen.has(matched.memberId)) {
      seen.add(matched.memberId);
      out.push(matched.memberId);
    }
  }
  return out;
}

function parseFollowUpLine(line: string, members: readonly RoomMember[]): StewardFollowUpChip | null {
  const clean = cleanBulletLine(line);
  if (!clean || isPlaceholderItem(clean)) return null;
  const segs = clean.split("|").map((s) => s.trim());
  if (segs.length >= 3) {
    const label = segs[0].slice(0, 120);
    const targetMemberIds = resolveMemberIdsFromHint(segs[1], members);
    const prompt = segs.slice(2).join(" | ").slice(0, 4000);
    if (label && prompt) return { label, targetMemberIds, prompt };
  }
  return {
    label: clean.slice(0, 40),
    targetMemberIds: [],
    prompt: clean.slice(0, 4000),
  };
}

export function parseStewardStructuredSummary(
  rawText: string,
  members: readonly RoomMember[],
  opts?: { isPartial?: boolean; lateUpdatedFromSeats?: readonly string[] },
): { summary: StewardStructuredSummary; displayContent: string } {
  const trimmed = rawText.trim();
  const jsonMatch = /```json\s*([\s\S]*?)```/i.exec(trimmed);
  const jsonCandidate = jsonMatch?.[1]?.trim() ?? (trimmed.startsWith("{") ? trimmed : null);
  if (jsonCandidate) {
    try {
      const parsedJson = JSON.parse(jsonCandidate) as Record<string, unknown>;
      const summary = StewardStructuredSummarySchema.parse({
        consensus: Array.isArray(parsedJson.consensus) ? parsedJson.consensus : [],
        divergences: Array.isArray(parsedJson.divergences) ? parsedJson.divergences : [],
        pendingDecisions: Array.isArray(parsedJson.pendingDecisions) ? parsedJson.pendingDecisions : [],
        suggestions: Array.isArray(parsedJson.suggestions) ? parsedJson.suggestions : [],
        suggestedFollowUps: Array.isArray(parsedJson.suggestedFollowUps)
          ? parsedJson.suggestedFollowUps.slice(0, 3)
          : [],
        ...(opts?.isPartial ? { isPartial: true } : {}),
        ...(opts?.lateUpdatedFromSeats?.length ? { lateUpdatedFromSeats: [...opts.lateUpdatedFromSeats] } : {}),
      });
      const displayContent = trimmed.startsWith("{") ? formatStewardMarkdown(summary) : trimmed;
      return { summary, displayContent };
    } catch (jsonErr) {
      console.warn("[RoomSteward] JSON parse fallback to markdown headings:", jsonErr);
    }
  }

  const buckets: Record<"consensus" | "divergences" | "pendingDecisions" | "suggestions" | "followUps", string[]> = {
    consensus: [],
    divergences: [],
    pendingDecisions: [],
    suggestions: [],
    followUps: [],
  };
  let active: keyof typeof buckets | null = null;
  for (const line of trimmed.split(/\r?\n/)) {
    const h = line.match(/^#{1,4}\s*(.+)$/)?.[1]?.trim();
    if (h) {
      if (/共识/.test(h)) active = "consensus";
      else if (/分歧/.test(h)) active = "divergences";
      else if (/待拍板/.test(h)) active = "pendingDecisions";
      else if (/仅建议/.test(h)) active = "suggestions";
      else if (/建议追问|追问/.test(h)) active = "followUps";
      else active = null;
      continue;
    }
    if (!active) continue;
    const item = cleanBulletLine(line);
    if (!item || isPlaceholderItem(item)) continue;
    buckets[active].push(item);
  }

  if (
    !buckets.consensus.length &&
    !buckets.divergences.length &&
    !buckets.pendingDecisions.length &&
    !buckets.suggestions.length &&
    trimmed
  ) {
    buckets.consensus.push(trimmed.slice(0, 1200));
  }

  const chips: StewardFollowUpChip[] = [];
  for (const line of buckets.followUps) {
    const chip = parseFollowUpLine(line, members);
    if (chip) chips.push(chip);
    if (chips.length >= 3) break;
  }

  const summary = StewardStructuredSummarySchema.parse({
    consensus: buckets.consensus,
    divergences: buckets.divergences,
    pendingDecisions: buckets.pendingDecisions,
    suggestions: buckets.suggestions,
    suggestedFollowUps: chips,
    ...(opts?.isPartial ? { isPartial: true } : {}),
    ...(opts?.lateUpdatedFromSeats?.length ? { lateUpdatedFromSeats: [...opts.lateUpdatedFromSeats] } : {}),
  });

  return { summary, displayContent: trimmed };
}

export function formatStewardMarkdown(summary: StewardStructuredSummary): string {
  const fmt = (title: string, items: readonly string[]) =>
    `## ${title}\n${items.length ? items.map((x) => `- ${x}`).join("\n") : "- 暂无"}`;
  return [
    fmt("共识", summary.consensus),
    fmt("分歧（保留少数派）", summary.divergences),
    fmt("待拍板", summary.pendingDecisions),
    fmt("仅建议", summary.suggestions),
  ].join("\n\n");
}

export function detectBossApprovalIntent(prompt: string): boolean {
  const text = prompt.trim();
  if (!text) return false;
  if (
    /[?？]|(?:不是|并非|不算)没问题|有问题|不同意|反对|驳回|(?:但是?|不过|只是|先别|暂不|不要|不能|别拍板|未拍板|除了|待确认|再看看|有疑问)/u.test(
      text,
    )
  ) {
    return false;
  }
  return /^[\s，,。!！]*(?:方案没问题|没问题[，,\s]*(?:按这个|照此)?(?:拍板|定案|执行)?|全部拍板|同意该方案|就按这个定)[\s。!！]*$/u.test(
    text,
  );
}

export function computeRoomSummaryHash(
  summaryMsg: Pick<RoomMessage, "kind" | "content" | "steward">,
): string {
  const payload = {
    kind: summaryMsg.kind,
    content: summaryMsg.content.trim(),
    steward: summaryMsg.steward
      ? {
          consensus: summaryMsg.steward.consensus,
          divergences: summaryMsg.steward.divergences,
          pendingDecisions: summaryMsg.steward.pendingDecisions,
          suggestions: summaryMsg.steward.suggestions,
          isPartial: Boolean(summaryMsg.steward.isPartial),
          lateUpdatedFromSeats: summaryMsg.steward.lateUpdatedFromSeats ?? [],
        }
      : null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function extractCandidatesFromPlainSummary(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const hasKnownHeading = /^#{1,4}\s*(?:共识|分歧|待拍板|仅建议)/m.test(trimmed);
  if (hasKnownHeading) {
    const parsed = parseStewardStructuredSummary(trimmed, []).summary;
    const combined = [...new Set([...parsed.consensus, ...parsed.pendingDecisions])];
    if (combined.length > 0) return combined;
  }
  const bullets: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+•]|\d+[.)、])\s*(.+)$/.exec(line);
    if (m?.[1]) {
      const cleaned = m[1].trim();
      if (cleaned && !isPlaceholderItem(cleaned)) bullets.push(cleaned);
    }
  }
  if (bullets.length > 0) return [...new Set(bullets)];
  return [trimmed.slice(0, 1200)];
}

function matchesSingleObjection(item: string, cleanObjection: string): boolean {
  const itemLow = item.trim().toLowerCase();
  const objLow = cleanObjection.trim().toLowerCase();
  return objLow.length > 0 && (itemLow.includes(objLow) || objLow.includes(itemLow));
}

export interface ResolveApprovedItemsResult {
  ok: boolean;
  approvedItems: string[];
  remainingPending: string[];
  objectedItems: string[];
  unmatchedObjections: string[];
  ambiguousObjections: string[];
  error?: string;
}

export function resolveApprovedItemsFromSteward(
  summary: StewardStructuredSummary | undefined,
  req: Pick<ApproveRoomConclusionRequest, "approveAll" | "objections" | "approvedItems">,
  fallbackContent?: string,
): ResolveApprovedItemsResult {
  const fallbackCandidates = !summary && fallbackContent ? extractCandidatesFromPlainSummary(fallbackContent) : [];
  const candidates = summary
    ? [...new Set([...summary.consensus, ...summary.pendingDecisions])]
    : fallbackCandidates;
  const candidateByNorm = new Map(candidates.map((c) => [c.trim(), c]));
  const objections = req.objections ?? [];

  let canonicalRequestedApproved: string[] | undefined;
  if (req.approvedItems?.length) {
    const invalidItems: string[] = [];
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of req.approvedItems) {
      const clean = rawItem.trim();
      const matchedCandidate = clean ? candidateByNorm.get(clean) : undefined;
      if (!matchedCandidate) {
        invalidItems.push(rawItem);
      } else if (!seen.has(matchedCandidate)) {
        seen.add(matchedCandidate);
        normalized.push(matchedCandidate);
      }
    }
    if (invalidItems.length > 0) {
      return {
        ok: false,
        approvedItems: [],
        remainingPending: [...candidates],
        objectedItems: [],
        unmatchedObjections: [],
        ambiguousObjections: [],
        error: `所选拍板项不在当前总结候选范围内，禁止拍板总结外内容：${invalidItems.join("、")}`,
      };
    }
    canonicalRequestedApproved = normalized;
  }

  if (canonicalRequestedApproved?.length && objections.length === 0) {
    const approvedSet = new Set(canonicalRequestedApproved);
    const remainingPending = candidates.filter((p) => !approvedSet.has(p));
    return {
      ok: true,
      approvedItems: canonicalRequestedApproved,
      remainingPending,
      objectedItems: [],
      unmatchedObjections: [],
      ambiguousObjections: [],
    };
  }

  if (!req.approveAll && !objections.length) {
    return {
      ok: true,
      approvedItems: [],
      remainingPending: [...(summary?.pendingDecisions ?? candidates)],
      objectedItems: [],
      unmatchedObjections: [],
      ambiguousObjections: [],
    };
  }

  const unmatchedObjections: string[] = [];
  const ambiguousObjections: string[] = [];
  const objectedSet = new Set<string>();

  for (const rawObj of objections) {
    const clean = rawObj.trim();
    if (!clean) {
      unmatchedObjections.push(rawObj);
      continue;
    }
    const matched = candidates.filter((item) => matchesSingleObjection(item, clean));
    if (matched.length === 0) {
      unmatchedObjections.push(clean);
      continue;
    }
    if (matched.length > 1) {
      const exactMatches = matched.filter((item) => item.trim().toLowerCase() === clean.toLowerCase());
      if (exactMatches.length === 1) {
        objectedSet.add(exactMatches[0]!);
      } else {
        ambiguousObjections.push(clean);
      }
      continue;
    }
    objectedSet.add(matched[0]!);
  }

  if (unmatchedObjections.length > 0 || ambiguousObjections.length > 0) {
    const reasons: string[] = [];
    if (unmatchedObjections.length > 0) {
      reasons.push(`以下异议未命中任何待拍板/共识项：${unmatchedObjections.join("、")}`);
    }
    if (ambiguousObjections.length > 0) {
      reasons.push(`以下异议指向不清（同时命中多条）：${ambiguousObjections.join("、")}`);
    }
    return {
      ok: false,
      approvedItems: [],
      remainingPending: [...candidates],
      objectedItems: [],
      unmatchedObjections,
      ambiguousObjections,
      error: `${reasons.join("；")}，请指明具体异议条目后再拍板`,
    };
  }

  const baseList = canonicalRequestedApproved?.length ? canonicalRequestedApproved : candidates;
  const approvedItems: string[] = [];
  const remainingPending: string[] = [];
  for (const item of baseList) {
    if (objectedSet.has(item)) remainingPending.push(item);
    else approvedItems.push(item);
  }
  return {
    ok: true,
    approvedItems,
    remainingPending,
    objectedItems: [...objectedSet],
    unmatchedObjections: [],
    ambiguousObjections: [],
  };
}

function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  let lo = 0;
  let hi = raw.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let end = mid;
    if (end > 0 && end < raw.length && raw.charCodeAt(end - 1) >= 0xd800 && raw.charCodeAt(end - 1) <= 0xdbff) {
      end -= 1;
    }
    const candidate = `${raw.slice(0, end)}\n…(已按 1.5KB 上限截断)`;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      best = end;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best > 0 ? `${raw.slice(0, best)}\n…(已按 1.5KB 上限截断)` : "";
}

export function buildBotMemoryConclusionMarkdown(
  room: DiscussionRoom,
  roundId: string,
  approvedItems: readonly string[],
  bossNote?: string,
): string {
  const lines = [
    `### 讨论组已拍板结论 · ${room.title}`,
    `- roomId: ${room.roomId} | roundId: ${roundId}`,
    ...approvedItems.map((item) => `- [已拍板] ${item}`),
  ];
  if (bossNote?.trim()) lines.push(`- 老板批注：${bossNote.trim()}`);
  return truncateUtf8Bytes(lines.join("\n"), ROOM_BOT_MEMORY_BLOCK_MAX_BYTES);
}

export async function writeApprovedConclusionToBotMemory(params: {
  botMemory?: RoomBotMemoryWriter;
  room: DiscussionRoom;
  roundId: string;
  approvedItems: readonly string[];
  targetBotIds?: readonly string[];
  bossNote?: string;
  approvedAt?: string;
}): Promise<{ writtenCount: number; writtenBotIds: string[]; failedBotIds: string[]; skippedEval: boolean }> {
  const { botMemory, room, roundId, approvedItems, bossNote } = params;
  if (room.evalMode === true) {
    return { writtenCount: 0, writtenBotIds: [], failedBotIds: [], skippedEval: true };
  }
  if (!approvedItems.length || !botMemory) {
    return { writtenCount: 0, writtenBotIds: [], failedBotIds: [], skippedEval: false };
  }
  const uniqueBotIds = params.targetBotIds
    ? [...new Set(params.targetBotIds.map((id) => id.trim()).filter(Boolean))]
    : resolveRoundParticipantBotIds(room, roundId);
  if (!uniqueBotIds.length) {
    return { writtenCount: 0, writtenBotIds: [], failedBotIds: [], skippedEval: false };
  }
  const conclusionMarkdown = buildBotMemoryConclusionMarkdown(room, roundId, approvedItems, bossNote);
  const approvedAt = params.approvedAt ?? new Date().toISOString();
  const safeRoomId = room.roomId.replace(/[^a-zA-Z0-9._:-]/g, "_") || "room";
  const safeRoundId = roundId.replace(/[^a-zA-Z0-9._:-]/g, "_") || "round";
  const expectedStartTag = `<!-- auto:room-conclusion:${safeRoomId}:${safeRoundId} -->`;
  const maybeReader = botMemory as RoomBotMemoryWriter & { readMemory?: (botId: string) => { content: string } };
  const writtenBotIds: string[] = [];
  const failedBotIds: string[] = [];

  for (const botId of uniqueBotIds) {
    try {
      await botMemory.appendApprovedRoomConclusion(botId, {
        roomId: room.roomId,
        roundId,
        roomTitle: room.title,
        approvedAt,
        conclusionMarkdown,
      });
      if (typeof maybeReader.readMemory === "function") {
        const doc = maybeReader.readMemory(botId);
        if (!doc.content.includes(expectedStartTag)) {
          failedBotIds.push(botId);
          continue;
        }
      }
      writtenBotIds.push(botId);
    } catch (err) {
      console.warn(`[RoomSteward] bot memory writeback failed for bot=${botId} room=${room.roomId} round=${roundId}:`, err);
      failedBotIds.push(botId);
    }
  }
  return { writtenCount: writtenBotIds.length, writtenBotIds, failedBotIds, skippedEval: false };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export async function executeRoomApproval(params: {
  roomService: RoomService;
  botMemory?: RoomBotMemoryWriter;
  roomId: string;
  req: ApproveRoomConclusionRequest;
}) {
  const { roomService, botMemory, roomId, req } = params;
  return roomService.withRoomWriteTx(roomId, async (tx) => {
    const meta = tx.getMeta();
    if (meta.unrevealedRoundIds.includes(req.roundId)) {
      throw httpError(409, "该轮盲评尚未开牌，暂不能拍板");
    }
    const room = tx.getRoom();
    const latestSummary = room.messages.findLast(
      (m) => m.roundId === req.roundId && (m.kind === "steward_summary" || m.kind === "judge_summary") && m.status === "ok",
    );
    if (!latestSummary) {
      throw httpError(404, "该轮尚无可供拍板的管家汇总");
    }
    const currentHash = computeRoomSummaryHash(latestSummary);
    if (req.summaryMessageId && req.summaryMessageId !== latestSummary.messageId) {
      throw httpError(409, "总结已更新，请重新查看最新总结后再拍板");
    }
    if (req.summaryHash && req.summaryHash !== currentHash) {
      throw httpError(409, "总结已更新，请重新查看最新总结后再拍板");
    }

    const resolved = resolveApprovedItemsFromSteward(latestSummary.steward, req, latestSummary.content);
    if (!resolved.ok) {
      throw httpError(400, resolved.error ?? "部分异议未能明确匹配条目，请指明具体内容");
    }
    const { approvedItems, remainingPending, objectedItems } = resolved;
    if (approvedItems.length === 0) {
      throw httpError(400, "没有可拍板的条目");
    }

    const participantBotIds = resolveRoundParticipantBotIds(room, req.roundId);
    const latestForRound = (meta.approvals ?? []).findLast((a) => a.roundId === req.roundId);
    const existing =
      latestForRound &&
      latestForRound.summaryMessageId === latestSummary.messageId &&
      latestForRound.summaryHash === currentHash &&
      sameStringArray(latestForRound.approvedItems, approvedItems) &&
      sameStringArray(latestForRound.objectedItems, objectedItems)
        ? latestForRound
        : undefined;

    const now = new Date().toISOString();
    if (existing) {
      const skippedEval = room.evalMode === true;
      const pendingBotIds = skippedEval
        ? []
        : participantBotIds.filter((id) => !existing.memoryWrittenBotIds.includes(id));
      let record: RoomApprovalRecord = existing;
      if (pendingBotIds.length > 0 && botMemory) {
        const retryRes = await writeApprovedConclusionToBotMemory({
          botMemory,
          room,
          roundId: req.roundId,
          approvedItems,
          targetBotIds: pendingBotIds,
          bossNote: req.bossNote ?? existing.bossNote,
          approvedAt: existing.approvedAt,
        });
        const mergedWritten = [...new Set([...existing.memoryWrittenBotIds, ...retryRes.writtenBotIds])];
        record = {
          ...existing,
          participantBotIds,
          memoryWrittenBotIds: mergedWritten,
          memoryWritebackCount: mergedWritten.length,
          ...(skippedEval ? { memoryWritebackSkippedEval: true } : {}),
        };
        tx.upsertApproval(record);
      } else if (skippedEval && !existing.memoryWritebackSkippedEval) {
        record = { ...existing, memoryWritebackSkippedEval: true };
        tx.upsertApproval(record);
      }
      const updatedRoom = tx.getRoom();
      return {
        ok: true as const,
        approvalId: record.approvalId,
        approval: record,
        summaryMessageId: record.summaryMessageId,
        summaryHash: record.summaryHash,
        approvedItems,
        remainingPending,
        objectedItems,
        writtenBotCount: record.memoryWritebackCount,
        skippedEval: Boolean(record.memoryWritebackSkippedEval),
        memoryWritebackCount: record.memoryWritebackCount,
        memoryWritebackSkippedEval: Boolean(record.memoryWritebackSkippedEval),
        memoryWrittenBotIds: record.memoryWrittenBotIds,
        deduplicated: true,
        room: updatedRoom,
      };
    }

    const approvedMsg: RoomMessage = {
      messageId: randomUUID(),
      kind: "conclusion_approved",
      roundId: req.roundId,
      mode: room.mode,
      content: [
        `已拍板 ${approvedItems.length} 项结论：`,
        ...approvedItems.map((item) => `- ${item}`),
        ...(remainingPending.length ? [`\n仍待拍板（${remainingPending.length} 项）：`, ...remainingPending.map((p) => `- ${p}`)] : []),
      ].join("\n"),
      approvedItems,
      status: "ok",
      createdAt: now,
    };
    const roomAfterAppend = tx.appendMessages([approvedMsg]).room;
    const approvalId = randomUUID();
    const initialRecord: RoomApprovalRecord = {
      approvalId,
      roundId: req.roundId,
      summaryMessageId: latestSummary.messageId,
      summaryHash: currentHash,
      approvedItems,
      objectedItems,
      ...(req.bossNote?.trim() ? { bossNote: req.bossNote.trim() } : {}),
      approvedAt: now,
      participantBotIds,
      memoryWrittenBotIds: [],
      memoryWritebackCount: 0,
      ...(roomAfterAppend.evalMode === true ? { memoryWritebackSkippedEval: true } : {}),
    };
    tx.upsertApproval(initialRecord);

    const memRes = await writeApprovedConclusionToBotMemory({
      botMemory,
      room: roomAfterAppend,
      roundId: req.roundId,
      approvedItems,
      targetBotIds: participantBotIds,
      bossNote: req.bossNote,
      approvedAt: now,
    });
    const finalRecord: RoomApprovalRecord = {
      ...initialRecord,
      memoryWrittenBotIds: memRes.writtenBotIds,
      memoryWritebackCount: memRes.writtenCount,
      ...(memRes.skippedEval ? { memoryWritebackSkippedEval: true } : {}),
    };
    tx.upsertApproval(finalRecord);
    const updatedRoom = tx.getRoom();
    return {
      ok: true as const,
      approvalId: finalRecord.approvalId,
      approval: finalRecord,
      summaryMessageId: finalRecord.summaryMessageId,
      summaryHash: finalRecord.summaryHash,
      approvedItems,
      remainingPending,
      objectedItems,
      writtenBotCount: finalRecord.memoryWritebackCount,
      skippedEval: memRes.skippedEval,
      memoryWritebackCount: finalRecord.memoryWritebackCount,
      memoryWritebackSkippedEval: memRes.skippedEval,
      memoryWrittenBotIds: finalRecord.memoryWrittenBotIds,
      deduplicated: false,
      room: updatedRoom,
    };
  });
}

export function isReadOnlyMachine(dir: string): boolean {
  if (process.env.SYN_READONLY_MACHINE === "1") return true;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    const roomsDir = path.join(dir, "modules", "rooms");
    if (fs.lstatSync(roomsDir, { throwIfNoEntry: false })) {
      fs.accessSync(roomsDir, fs.constants.W_OK);
    }
    return false;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT") return false;
    return true;
  }
}

export function buildRoomDistilledMemoryMarkdown(room: DiscussionRoom, settledSeq: number): string {
  const unrevealed = new Set(room.unrevealedRoundIds ?? []);
  const settled = room.messages.filter((m) => (m.seq ?? 0) <= settledSeq && !unrevealed.has(m.roundId));
  const rounds = new Map<string, RoomMessage[]>();
  for (const msg of settled) {
    const arr = rounds.get(msg.roundId) ?? [];
    arr.push(msg);
    rounds.set(msg.roundId, arr);
  }
  const lines = [
    `# 讨论组记忆 · ${room.title}`,
    room.topic ? `> 议题背景：${room.topic}` : "",
    `> 最后整理序号：seq=${settledSeq}`,
  ].filter(Boolean);

  for (const [roundId, msgs] of rounds.entries()) {
    const q = msgs.find((m) => m.kind === "user");
    const steward = msgs.findLast((m) => m.kind === "steward_summary" && m.status === "ok");
    const approved = msgs.filter((m) => m.kind === "conclusion_approved");
    lines.push(`\n## 轮次 ${roundId}`);
    if (q) lines.push(`- 问题：${q.content.trim().slice(0, 400)}`);
    if (steward?.steward) {
      if (steward.steward.consensus.length) {
        lines.push(`- 共识：${steward.steward.consensus.join("；")}`);
      }
      if (steward.steward.pendingDecisions.length) {
        lines.push(`- 待拍板：${steward.steward.pendingDecisions.join("；")}`);
      }
    }
    for (const ap of approved) {
      if (ap.approvedItems?.length) {
        lines.push(`- 已拍板：${ap.approvedItems.join("；")}`);
      }
    }
  }
  return lines.join("\n");
}

export async function sweepIdleRoomMemories(
  service: RoomService,
  dir: string,
  nowMs = Date.now(),
): Promise<string[]> {
  if (isReadOnlyMachine(dir)) return [];
  const distilledIds: string[] = [];
  const rooms = service.listRooms(true);
  for (const summary of rooms) {
    const updatedMs = Date.parse(summary.updatedAt);
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs < ROOM_IDLE_DISTILL_MS) continue;
    try {
      const meta = service.getRoomMeta(summary.roomId);
      if (meta.lastSettledSeq <= meta.lastDistilledSeq) continue;
      const room = service.getRoom(summary.roomId);
      const md = buildRoomDistilledMemoryMarkdown(room, meta.lastSettledSeq);
      await service.writeRoomMemory(room.roomId, md);
      await service.markRoomDistilled(room.roomId, meta.lastSettledSeq);
      distilledIds.push(room.roomId);
    } catch (err) {
      console.warn(`[RoomSteward] idle distill skipped for ${summary.roomId}:`, err);
    }
  }
  return distilledIds;
}
