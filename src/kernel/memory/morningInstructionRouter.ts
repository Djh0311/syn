import type { z } from "zod";
import type {
  MorningCompanion, MorningCompanionDecision, MorningDecisionReceipt, MorningInstructionAction, MorningShelvedItem,
} from "../../shared/contracts/morningCompanion";
import * as P from "../../shared/protocol";
import { AlertStateStore } from "../alerts/alertStateStore";
import { httpError } from "../db";
import { listReworkEvolution, morningEvolutionAction, recordReworkOccurrence } from "../evolution/reworkEvolution";
import type { DomainRequest, KernelContext } from "../modules/context";
import {
  MORNING_DECISIONS_LEDGER_REL, buildDeliveryHints, findCompanionDecisionContext,
  localDay, readMorningDecisionsLedgerDoc, updateReceiptFollowUp,
} from "./decisionCoordinator";
import { handleMorningDecisionFollowUp } from "./decisionFollowUp";
import { MORNING_ACKNOWLEDGE_RE, MORNING_REWORK_RE } from "./decisionHelpers";
import type { MarkdownStore } from "./markdownStore";
import type { MorningService } from "./morningReport";

type DecideReqInput = z.infer<typeof P.MorningDecideRequest>;

const DEFER_RE = /(?:先放放|过几天再说|暂缓|先不管|跳过|回头再看|延后|先搁置|最近先不管|两周内别提醒|别提醒我|先放一边|缓一缓|改天再看|以后再说)/;
const REWORK_RE = MORNING_REWORK_RE;
const ACKNOWLEDGE_RE = MORNING_ACKNOWLEDGE_RE;
const AUTHORIZE_APPROVE_RE = /(?:同意|批准|允许|放行)/;
const QUESTION_SENTENCE_RE = /[?？]|(?:吗|呢|么|是否|是不是|要不要|能不能|可不可以|行不行)(?:$|[，,。！!？?\s])/;
const AUTHORIZE_NEGATION_RE =
  /(?:不要|不用|不得|不能|不准|不可|禁止|严禁|阻止|先不|暂不|别|勿|莫|尚未|还未|还没|并未|没|未|不)/;
const AUTHORIZE_WAIT_OR_CONDITIONAL_RE =
  /(?:等我|确认后再|核对后再|看完再|待我|先核实|先查|先看|稍后|晚点|之后再|再决定|先别|再放行|再批准|再同意|再授权|再说|待定|暂缓)/;
const EXPLICIT_ARTIFACT_ACCEPT_RE =
  /(?:确认签收|正式签收|验收通过|通过验收|签收通过|确认定稿|正式定稿|可以定稿|准予放行|正式放行|验收合格)/;
const ARTIFACT_WAIT_OR_HESITATE_RE =
  /(?:晚点|先核对|先看|抽看|再验收|待定|回头|暂不|先不|下午给反馈|等我|稍后|改天|再说|先检查|待看|待验)/;
const ARTIFACT_CLAUSE_NEGATION_RE =
  /(?:尚未|还未|还没|还没有|并未|还没法|不能|不可|无法|暂未|暂不|不要|不用|不得|不准|禁止|严禁|别|勿|莫|没|未|不)/;
const CIRCLED_NUMS: Record<string, number> = { "①": 1, "②": 2, "③": 3, "④": 4, "⑤": 5, "⑥": 6, "⑦": 7, "⑧": 8, "⑨": 9, "⑩": 10 };
const CN_NUM_MAP: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const BATCH_SPLIT_LOOKAHEAD_RE =
  /[；;\n]+\s*(?=(?:[①-⑩]|#\s*\d{1,2}(?:[\s、.．)\）\-—]|[:：](?!\d)|$)|第\s*\d{1,2}\s*[项条个](?:[\s、.．)\）\-—]|[:：](?!\d)|$)|\d{1,2}\s*(?:[、)\）]|[:：](?!\d)|\.(?!\d)|．)|\d{1,2}\s+(?!\s*(?:天|小时|周|个?月|分钟|秒|元|块|万|千|百|%|次|版|份))))/;
const EMBEDDED_BATCH_NUM_RE = /(?:^|\s)(?:#\s*(\d{1,2})(?=\s|[、.．)\）]|[:：](?!\d)|$)|第\s*(\d{1,2})\s*[项条个])|([①-⑩])/g;
const HISTORICAL_READONLY_MSG = "历史晨报仅支持只读查看，不可再批示或撤销";

export interface ParsedBatchSegment { num: number; text: string; raw: string; }
export interface HandleMorningInstructOptions {
  morning: MorningService; callerCanAuthorize: boolean; gavelApproved: boolean; onReceipt?: DomainRequest["onReceipt"];
}

function clampSnoozeDays(days: number): number {
  return Math.max(1, Math.min(60, Math.round(days)));
}

function parseChineseSmallInt(raw: string): number | null {
  if (!raw) return null;
  if (raw === "十") return 10;
  const idx = raw.indexOf("十");
  if (idx >= 0) {
    const tens = idx === 0 ? 1 : (CN_NUM_MAP[raw.slice(0, idx)] ?? Number.NaN);
    const ones = idx === raw.length - 1 ? 0 : (CN_NUM_MAP[raw.slice(idx + 1)] ?? Number.NaN);
    const val = tens * 10 + ones;
    return Number.isFinite(val) ? val : null;
  }
  return raw.length === 1 && CN_NUM_MAP[raw] !== undefined ? CN_NUM_MAP[raw]! : null;
}

/** Parse explicit snooze duration in days (1-60) from owner's instruction text, or undefined for default 3 days. */
export function parseSnoozeDaysFromInstruction(text: string): number | undefined {
  const cleaned = text.trim();
  if (!cleaned) return undefined;
  if (/(?:两个月|二个月|2\s*个月)/.test(cleaned)) return 60;
  if (/(?:一个月|1\s*个月|一月内)/.test(cleaned)) return 30;
  if (/(?:半个月|半月)/.test(cleaned)) return 15;
  if (/(?:四周|4\s*周|四星期|4\s*个?星期)/.test(cleaned)) return 28;
  if (/(?:三周|3\s*周|三星期|3\s*个?星期)/.test(cleaned)) return 21;
  if (/(?:两周|二周|2\s*周|两星期|二星期|2\s*个?星期)/.test(cleaned)) return 14;
  if (/(?:一周|1\s*周|一星期|1\s*个?星期|下周)/.test(cleaned)) return 7;
  const weekNum = /(\d{1,2})\s*(?:周|个?星期)/.exec(cleaned);
  if (weekNum) return clampSnoozeDays(Number(weekNum[1]) * 7);
  const monthNum = /(\d{1,2})\s*个月/.exec(cleaned);
  if (monthNum) return clampSnoozeDays(Number(monthNum[1]) * 30);
  const dayNum = /(\d{1,2})\s*天/.exec(cleaned);
  if (dayNum) return clampSnoozeDays(Number(dayNum[1]));
  const cnDay = /([一二两三四五六七八九十]{1,3})\s*天/.exec(cleaned);
  if (cnDay) {
    const parsed = parseChineseSmallInt(cnDay[1]!);
    if (parsed !== null) return clampSnoozeDays(parsed);
  }
  return undefined;
}

/** Check whether an instruction explicitly accepts an artifact without any rework/defer/wait/negation/question signal. */
export function isExplicitArtifactAcceptance(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (REWORK_RE.test(cleaned) || DEFER_RE.test(cleaned) || ARTIFACT_WAIT_OR_HESITATE_RE.test(cleaned)) return false;
  if (QUESTION_SENTENCE_RE.test(cleaned)) return false;
  const clauses = cleaned.split(/[，,。；;！!\n]+/).map((s) => s.trim()).filter(Boolean);
  let matchedAccept = false;
  for (const clause of clauses) {
    if (EXPLICIT_ARTIFACT_ACCEPT_RE.test(clause)) {
      if (ARTIFACT_CLAUSE_NEGATION_RE.test(clause)) return false;
      matchedAccept = true;
    }
  }
  return matchedAccept;
}

/** Check whether an instruction explicitly approves a one-time authorization without negation, condition, or question. */
export function isExplicitAuthorizeApproval(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (REWORK_RE.test(cleaned) || DEFER_RE.test(cleaned)) return false;
  if (QUESTION_SENTENCE_RE.test(cleaned)) return false;
  if (AUTHORIZE_NEGATION_RE.test(cleaned)) return false;
  if (AUTHORIZE_WAIT_OR_CONDITIONAL_RE.test(cleaned)) return false;
  return AUTHORIZE_APPROVE_RE.test(cleaned);
}

/** Parse owner's natural-language instruction into a deterministic MorningInstructionAction. */
export function parseMorningInstructionIntent(
  text: string,
  mode: P.MorningInstructRequest["mode"] = "instruct",
  decision?: Pick<MorningCompanionDecision, "category">,
): MorningInstructionAction {
  if (mode === "revoke") return "revoke";
  if (mode === "defer") return "defer";
  const cleaned = text.trim();
  if (!cleaned || DEFER_RE.test(cleaned)) return "defer";
  if (REWORK_RE.test(cleaned)) return "rework";
  if (ACKNOWLEDGE_RE.test(cleaned)) return "acknowledge";
  if (decision?.category === "authorize_once") {
    if (isExplicitAuthorizeApproval(cleaned)) return "authorize_once";
    if (AUTHORIZE_WAIT_OR_CONDITIONAL_RE.test(cleaned) || QUESTION_SENTENCE_RE.test(cleaned)) return "defer";
  }
  return "proceed";
}

/** Single source of truth for whether a morning text/resolution actually triggers an evo `approve` action. */
export function doesMorningTextApproveEvo(
  text: string,
  decisionId?: string,
  resolution?: string,
  isRework = false,
): boolean {
  if (decisionId !== undefined && (!decisionId.startsWith("evo:") || decisionId.startsWith("evo:retire:"))) {
    return false;
  }
  try {
    return morningEvolutionAction(text, resolution, isRework, false) === "approve";
  } catch {
    return false;
  }
}

/** Detect structured high-risk morning actions (high-risk evo proposals or explicit high-risk options) requiring owner gavel confirmation (428 gate). */
export function isHighRiskInstruction(
  text: string,
  decision?: Pick<MorningCompanionDecision, "category" | "options" | "decisionId">,
  opts?: {
    action?: MorningInstructionAction;
    isHighRiskEvo?: boolean;
    decisionId?: string;
    resolution?: string;
    matchedOption?: Pick<MorningCompanionDecision["options"][number], "requiresHighRiskConfirm" | "resolution">;
    explicitRequiresHighRiskConfirm?: boolean;
  },
): { highRisk: boolean; reason?: string } {
  const action = opts?.action ?? parseMorningInstructionIntent(text, "instruct", decision);
  if (action === "defer" || action === "revoke") return { highRisk: false };
  if (opts?.isHighRiskEvo) {
    return doesMorningTextApproveEvo(text, decision?.decisionId ?? opts.decisionId, opts.resolution, action === "rework")
      ? { highRisk: true, reason: "该自进化提案属于高风险规则或权限变更，须本人二次确认后方可执行" }
      : { highRisk: false };
  }
  if (action === "acknowledge") return { highRisk: false };
  if (opts?.matchedOption && (opts.matchedOption.resolution === "deferred" || opts.matchedOption.resolution === "rejected")) {
    return { highRisk: false };
  }
  const hasHighRiskOpt = opts?.matchedOption
    ? Boolean(opts.explicitRequiresHighRiskConfirm || opts.matchedOption.requiresHighRiskConfirm)
    : Boolean(
        opts?.explicitRequiresHighRiskConfirm ||
          decision?.options?.some((o) => o.requiresHighRiskConfirm && o.resolution !== "rejected" && o.resolution !== "deferred"),
      );
  if (!hasHighRiskOpt) return { highRisk: false };
  const explicitConfirmedOpt = Boolean(
    opts?.matchedOption &&
      opts.matchedOption.resolution === "confirmed" &&
      (opts.matchedOption.requiresHighRiskConfirm || opts.explicitRequiresHighRiskConfirm) &&
      action !== "rework" &&
      opts.resolution !== "deferred" &&
      opts.resolution !== "rejected",
  );
  if (decision?.category === "authorize_once") {
    return action === "authorize_once" || explicitConfirmedOpt
      ? { highRisk: true, reason: "该条目涉及费用、权限或高风险操作，需明确确认风险后再提交" }
      : { highRisk: false };
  }
  if (decision?.category === "accept_artifact") {
    return isExplicitArtifactAcceptance(text) || explicitConfirmedOpt
      ? { highRisk: true, reason: "该条目涉及费用、权限或高风险操作，需明确确认风险后再提交" }
      : { highRisk: false };
  }
  if (action !== "rework") {
    return { highRisk: true, reason: "该条目涉及费用、权限或高风险操作，需明确确认风险后再提交" };
  }
  return { highRisk: false };
}

/** Enrich deferred runtime receipts with ownerVerbatim / routedAction / routedSummary for page refresh. */
export function enrichDeferredInstructionReceipts(receipts: Record<string, MorningDecisionReceipt>): void {
  for (const rec of Object.values(receipts)) {
    if (rec.status !== "deferred") continue;
    if (!rec.ownerVerbatim && rec.userVerbatim) rec.ownerVerbatim = rec.userVerbatim;
    if (!rec.routedAction) rec.routedAction = "defer";
    if (!rec.routedSummary) rec.routedSummary = "已静默暂缓，近期不再重复提醒";
  }
}

function findShelvedItemContext(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  decisionId: string,
  reportDate?: string,
): { companion: MorningCompanion; item: MorningShelvedItem } | null {
  const dates = new Set<string>([localDay(new Date()), ...(reportDate ? [reportDate] : [])]);
  for (const shelf of store.listShelves((p) => /^晨报\/\d{4}-\d{2}-\d{2}\.md$/.test(p), true)) {
    for (const doc of shelf.docs) {
      const m = /^晨报\/(\d{4}-\d{2}-\d{2})\.md$/.exec(doc.relPath);
      if (m) dates.add(m[1]!);
    }
  }
  for (const d of [...dates].sort((a, b) => b.localeCompare(a))) {
    const raw = store.readOptional(`晨报/${d}.companion.json`);
    if (!raw?.trim()) continue;
    try {
      const parsed = P.MorningCompanion.safeParse(JSON.parse(raw));
      const item = parsed.success ? parsed.data.shelvedItems?.find((s) => s.decisionId === decisionId || s.id === decisionId) : undefined;
      if (parsed.success && item) return { companion: parsed.data, item };
    } catch (err) {
      console.warn("[morningInstructionRouter] parse companion for shelved lookup failed:", d, err);
    }
  }
  return null;
}

function isHighRiskEvoDecision(dataDir: string | undefined, decisionId: string): boolean {
  if (!dataDir || !decisionId.startsWith("evo:") || decisionId.startsWith("evo:retire:")) return false;
  const issueKey = decisionId.slice(4).trim();
  if (!issueKey) return false;
  try {
    const entry = listReworkEvolution(dataDir, Date.now(), true).entries.find((e) => e.issueKey === issueKey);
    return Boolean(entry && entry.status === "candidate" && (entry.requiresOwnerGavel || entry.riskLevel === "high" || entry.highRiskDomain));
  } catch (err) {
    console.warn("[morningInstructionRouter] inspect evo risk failed:", decisionId, err);
    return false;
  }
}

function buildRoutedSummary(params: {
  action: MorningInstructionAction;
  originalAction: MorningInstructionAction;
  projectLabel: string;
  receiptStatus?: MorningDecisionReceipt["status"];
  category?: MorningCompanionDecision["category"];
  followUp?: P.MorningDecisionFollowUp;
  snoozeDays?: number;
  artifactNoteDeferred?: boolean;
  artifactAckNoSnooze?: boolean;
  reworkRecorded?: boolean;
  reworkRecordError?: string;
}): string {
  const {
    action, originalAction, projectLabel, receiptStatus, category, followUp,
    snoozeDays, artifactNoteDeferred, artifactAckNoSnooze, reworkRecorded, reworkRecordError,
  } = params;
  const proj = projectLabel ? `「${projectLabel}」` : "对应项目";
  if (action === "revoke" || receiptStatus === "revoked") return "已撤回批示并恢复待定";
  if (artifactAckNoSnooze && receiptStatus === "deferred") {
    return "已记下知悉备注，成品仍保持待验收，未签收放行";
  }
  if (artifactNoteDeferred && receiptStatus === "deferred") {
    return "已记下备注，成品仍保持待验收（需明确写「验收通过/签收」才正式放行）";
  }
  if (category === "authorize_once" && receiptStatus === "deferred" && originalAction === "authorize_once") {
    return "已暂缓（尚未正式放行授权）";
  }
  if (action === "defer" || receiptStatus === "deferred") {
    return snoozeDays ? `已静默暂缓 ${snoozeDays} 天，期间不再重复提醒` : "已静默暂缓，近期不再重复提醒";
  }
  if (action === "acknowledge") return "已记档收口，停止重复提醒";
  if (receiptStatus === "artifact_accepted") return "已正式验收签收并同步更新《总览》";
  const phase = followUp?.phase;
  const dispatched = phase === "dispatched";
  const notDispatchedReason = followUp?.blockedReason ?? (phase === "pending_sync" ? "主本写入待同步" : "等待助手承接");
  if (action === "rework") {
    const evoNote = reworkRecordError
      ? `返工账本写入失败（${reworkRecordError}）`
      : reworkRecorded
        ? "已记入返工进化账本"
        : "已记录返工决定";
    if (dispatched) return `${evoNote}并唤醒${proj}助手返工`;
    if (phase === "pending_sync" || phase === "blocked") return `${evoNote}但尚未派发（${notDispatchedReason}）`;
    return `${evoNote}（${notDispatchedReason}）`;
  }
  if (action === "authorize_once") {
    if (dispatched) return `已批准本次授权并通知${proj}继续执行`;
    if (phase === "pending_sync" || phase === "blocked") return `已记账本次授权但尚未派发（${notDispatchedReason}）`;
    return `已批准本次授权并落盘回执（${notDispatchedReason}）`;
  }
  if (dispatched) return `已转给${proj}助手继续推进并同步更新《总览》`;
  if (phase === "pending_sync" || phase === "blocked") return `已记账但尚未派发（${notDispatchedReason}）`;
  if (phase === "awaiting_confirmation") return "已记账，等待补充确认后再派发";
  return `已记账并同步《总览》（${followUp?.blockedReason ?? "未唤醒助手"}）`;
}

async function safeFlushKb(ctx: KernelContext, postDispatch = false) {
  if (!ctx.memory?.flushPending) return { status: "skipped" as const };
  try {
    const res = await ctx.memory.flushPending();
    return res
      ? { status: res.status as "ok" | "skipped" | "pending" | "failed" | "unknown", detail: res.detail, raw: res }
      : { status: "skipped" as const };
  } catch (err) {
    const errStatus = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
    if (!postDispatch && errStatus === 409) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    console.warn("[morningInstructionRouter] flushPending threw:", detail);
    return { status: postDispatch ? ("failed" as const) : ("unknown" as const), detail };
  }
}

function mapActionToDecideParams(
  routedAction: MorningInstructionAction,
  isAmend: boolean,
  category: MorningCompanionDecision["category"] | undefined,
  ownerVerbatim: string,
): {
  kind: DecideReqInput["kind"];
  resolution?: DecideReqInput["resolution"];
  intent: P.MorningDecisionIntent;
  artifactNoteDeferred?: boolean;
  artifactAckNoSnooze?: boolean;
} {
  const isArt = category === "accept_artifact";
  const isAuth = category === "authorize_once";
  if (routedAction === "revoke") return { kind: "revoke", intent: "record" };
  if (routedAction === "defer") return { kind: isAmend ? "amend" : "decide", resolution: "deferred", intent: "record" };
  if (isArt) {
    if (routedAction === "rework") {
      return { kind: isAmend ? "amend" : "reject_artifact", resolution: "rejected", intent: "rework" };
    }
    if (routedAction === "proceed" && isExplicitArtifactAcceptance(ownerVerbatim)) {
      return { kind: isAmend ? "amend" : "accept_artifact", resolution: "confirmed", intent: "record" };
    }
    const noSnooze = routedAction === "acknowledge" || QUESTION_SENTENCE_RE.test(ownerVerbatim);
    return {
      kind: isAmend ? "amend" : "decide",
      resolution: "deferred",
      intent: "record",
      artifactNoteDeferred: true,
      ...(noSnooze ? { artifactAckNoSnooze: routedAction === "acknowledge" } : {}),
    };
  }
  if (routedAction === "rework") {
    return { kind: isAmend ? "amend" : isAuth ? "authorize_once" : "decide", resolution: "rejected", intent: "rework" };
  }
  if (routedAction === "acknowledge") return { kind: isAmend ? "amend" : "decide", intent: "record" };
  if (routedAction === "authorize_once") return { kind: isAmend ? "amend" : "authorize_once", resolution: "confirmed", intent: "continue" };
  return { kind: isAmend ? "amend" : "decide", intent: "continue" };
}

function ackAlertsForMorningDecision(
  dataDir: string | undefined,
  params: {
    candidateIds: readonly string[];
    primaryDecisionId: string;
    title: string;
    summary: string;
  },
): void {
  if (!dataDir) return;
  try {
    const alertStore = new AlertStateStore(dataDir);
    const idSet = new Set(params.candidateIds.map((v) => v.trim()).filter(Boolean));
    const matchedAlertIds = new Set<string>();
    for (const alert of alertStore.list()) {
      if (alert.status === "acked") continue;
      const payloadDecisionId = typeof alert.payload?.decisionId === "string" ? alert.payload.decisionId : undefined;
      const payloadAlertId = typeof alert.payload?.alertId === "string" ? alert.payload.alertId : undefined;
      if (
        idSet.has(alert.id) ||
        (payloadDecisionId && idSet.has(payloadDecisionId)) ||
        (payloadAlertId && idSet.has(payloadAlertId))
      ) {
        matchedAlertIds.add(alert.id);
      }
    }
    for (const alertId of matchedAlertIds) alertStore.ack(alertId);
    if (!matchedAlertIds.has(params.primaryDecisionId)) {
      alertStore.recordExternalSuppression({
        id: params.primaryDecisionId,
        action: "ack",
        source: "inbox_item",
        title: params.title,
        summary: params.summary,
      });
    }
  } catch (err) {
    console.warn("[morningInstructionRouter] ack AlertStateStore failed:", params.primaryDecisionId, err);
  }
}

/** Handle a single natural-language morning instruction (featured decision, shelved item, or overview item). */
export async function handleMorningInstruct(
  ctx: KernelContext,
  rawReq: P.MorningInstructRequest,
  opts: HandleMorningInstructOptions,
): Promise<Omit<P.MorningInstructResult, "auditId" | "receipt">> {
  if (!opts.callerCanAuthorize) throw httpError(403, "仅本人可执行晨报批示操作");
  const req = P.MorningInstructRequest.parse(rawReq);
  const today = localDay(new Date());
  if (req.reportDate && req.reportDate < today) throw httpError(409, HISTORICAL_READONLY_MSG);

  const { memory, publishMemory } = ctx;
  const ownerVerbatim = req.instructionText.trim();
  if (req.mode !== "revoke" && req.mode !== "defer" && !ownerVerbatim) throw httpError(400, "批示内容不能为空");

  const companionCtx = findCompanionDecisionContext(memory, req.decisionId, req.reportDate);
  const matchedDecision = companionCtx?.decision;
  const shelvedCtx = matchedDecision ? null : findShelvedItemContext(memory, req.decisionId, req.reportDate);
  const matchedShelved = shelvedCtx?.item;
  const resolvedDate = companionCtx?.companion.date ?? shelvedCtx?.companion.date;
  if (resolvedDate && resolvedDate < today) {
    const todayRaw = memory.readOptional(`晨报/${today}.companion.json`);
    let existsInToday = false;
    if (todayRaw?.trim()) {
      try {
        const parsedToday = P.MorningCompanion.safeParse(JSON.parse(todayRaw));
        if (parsedToday.success) {
          existsInToday =
            parsedToday.data.featuredDecisions.some((d) => d.decisionId === req.decisionId) ||
            Boolean(parsedToday.data.shelvedItems?.some((s) => s.decisionId === req.decisionId || s.id === req.decisionId));
        }
      } catch (err) {
        console.warn("[morningInstructionRouter] parse today companion for readonly check failed:", today, err);
      }
    }
    if (!existsInToday) throw httpError(409, HISTORICAL_READONLY_MSG);
  }
  const existingReceipt = readMorningDecisionsLedgerDoc(memory).receipts[req.decisionId];

  const routedAction = parseMorningInstructionIntent(ownerVerbatim, req.mode, matchedDecision);
  const isHighRiskEvo = isHighRiskEvoDecision(ctx.dir, req.decisionId);
  const risk = isHighRiskInstruction(ownerVerbatim, matchedDecision, {
    action: routedAction,
    isHighRiskEvo,
    decisionId: req.decisionId,
  });
  if (risk.highRisk && opts.gavelApproved !== true) {
    throw Object.assign(httpError(428, risk.reason ?? "该批示涉及高危或不可逆操作，需本人落槌确认"), {
      code: "HIGH_RISK_CONFIRM_REQUIRED", highRiskRequired: true, highRiskReason: risk.reason,
    });
  }

  const effectiveSource = matchedDecision || matchedShelved ? "companion" : req.source === "overview_md" ? "overview_md" : "companion";
  const resolvedProjectName = req.projectName?.trim() || matchedDecision?.locator.projectName || matchedShelved?.projectName || existingReceipt?.projectName;
  const resolvedProjectCardPath = req.projectCardPath !== undefined
    ? req.projectCardPath : (matchedDecision?.locator.projectCardPath ?? matchedShelved?.projectCardPath);
  const effectiveText = ownerVerbatim || (routedAction === "revoke" ? "已撤回批示" : "先放放，过几天再说");
  const isAmend = req.mode === "amend" || (
    routedAction !== "revoke" && routedAction !== "defer" &&
    Boolean(existingReceipt && existingReceipt.status !== "revoked" && existingReceipt.decisionText !== effectiveText)
  );
  const mapped = mapActionToDecideParams(routedAction, isAmend, matchedDecision?.category, ownerVerbatim);
  const shelvedLoc = matchedShelved?.locator;
  const snoozeDays = parseSnoozeDaysFromInstruction(ownerVerbatim);

  const matchedAuthOption =
    matchedDecision?.category === "authorize_once" &&
    ((routedAction === "authorize_once" && isExplicitAuthorizeApproval(ownerVerbatim)) || routedAction === "rework")
      ? (() => {
          const targetRes = routedAction === "authorize_once" ? "confirmed" : "rejected";
          return (
            matchedDecision.options.find((o) => o.kind === "authorize_once" && o.resolution === targetRes) ??
            matchedDecision.options.find((o) => o.resolution === targetRes)
          );
        })()
      : undefined;

  const decideInput = P.MorningDecideRequest.parse({
    decisionId: req.decisionId,
    reportDate: req.reportDate ?? companionCtx?.companion.date ?? shelvedCtx?.companion.date,
    source: effectiveSource,
    decision: matchedAuthOption?.decisionText?.trim() || effectiveText,
    userVerbatim: effectiveText,
    kind: mapped.kind,
    intent: mapped.intent,
    ...(mapped.resolution ? { resolution: mapped.resolution } : {}),
    ...(matchedAuthOption ? { optionId: matchedAuthOption.optionId } : {}),
    ...(matchedDecision?.category === "authorize_once" && matchedDecision.locator.approvalId
      ? { targetApprovalId: matchedDecision.locator.approvalId }
      : {}),
    ...(matchedDecision?.overviewDecisionId ? { overviewDecisionId: matchedDecision.overviewDecisionId } : {}),
    ...(matchedDecision?.subQuestionId ? { subQuestionId: matchedDecision.subQuestionId } : {}),
    ...(matchedDecision?.subQuestionClause ? { subQuestionClause: matchedDecision.subQuestionClause } : {}),
    ...(routedAction === "rework" && ownerVerbatim ? { reason: ownerVerbatim.slice(0, 2000) } : {}),
    ...(snoozeDays !== undefined ? { snoozeDays } : {}),
    ...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
    ...(resolvedProjectCardPath !== undefined ? { projectCardPath: resolvedProjectCardPath } : {}),
    ...(shelvedLoc?.nodeId ? { targetNodeId: shelvedLoc.nodeId } : {}),
    ...(shelvedLoc?.threadId ? { targetThreadId: shelvedLoc.threadId } : {}),
    ...(shelvedLoc?.itemId ? { targetItemId: shelvedLoc.itemId } : {}),
    ...(opts.gavelApproved === true ? { highRiskConfirmed: true } : {}),
    ...(req.expectedFileHash !== undefined ? { expectedFileHash: req.expectedFileHash } : {}),
  });

  const out = opts.morning.decide(decideInput, undefined, {
    callerCanAuthorize: opts.callerCanAuthorize,
    gavelApproved: opts.gavelApproved,
    noSnooze: Boolean(mapped.artifactAckNoSnooze || (mapped.artifactNoteDeferred && QUESTION_SENTENCE_RE.test(ownerVerbatim))),
  });

  const finalStatus = out.decisionReceipt?.status;
  const finalRoutedAction: MorningInstructionAction =
    finalStatus === "deferred" ? "defer" : finalStatus === "revoked" ? "revoke" : routedAction;

  let reworkRecorded = false;
  let reworkRecordError: string | undefined;
  if (finalRoutedAction === "rework" && !req.decisionId.startsWith("evo:") && !out.alreadyDecided && ctx.dir) {
    try {
      const entry = listReworkEvolution(ctx.dir, Date.now(), true).entries
        .find((e) => e.issueKey === out.decisionId || e.sourceRefs.includes(`decision:${out.decisionId}`));
      const sameChangeRecorded = Boolean(
        entry?.occurrences.some(
          (o) =>
            o.itemId === `${out.decisionId}:${out.changeId}` ||
            o.itemId.startsWith(`${out.decisionId}:${out.changeId}:`) ||
            (out.decisionReceipt?.artifactVersion && o.itemId === `${out.decisionId}:${out.decisionReceipt.artifactVersion}`) ||
            (out.decisionReceipt?.sourceItemId && o.itemId === out.decisionReceipt.sourceItemId) ||
            (ownerVerbatim && o.ownerQuote.includes(ownerVerbatim)),
        ),
      );
      if (sameChangeRecorded) {
        reworkRecorded = true;
      } else {
        recordReworkOccurrence(ctx.dir, {
          issueKey: out.decisionId,
          title: (matchedDecision?.title ?? matchedShelved?.title ?? req.title ?? resolvedProjectName ?? out.decisionId).slice(0, 240),
          summary: effectiveText.slice(0, 2000),
          threadId: out.decisionReceipt?.sourceThreadId || "morning-instruct",
          itemId: `${out.decisionId}:${out.changeId}:verbatim`,
          ownerQuote: (ownerVerbatim || effectiveText).slice(0, 2000),
          at: out.decisionReceipt?.amendedAt ?? out.decisionReceipt?.decidedAt ?? new Date().toISOString(),
          projectId: out.decisionReceipt?.sourceProjectId ?? matchedDecision?.locator.projectId ?? matchedShelved?.projectId,
          projectName: resolvedProjectName, sourceKind: "owner_quote", sourceRefs: [`decision:${out.decisionId}`],
        });
        reworkRecorded = true;
      }
    } catch (err) {
      reworkRecorded = false;
      reworkRecordError = err instanceof Error ? err.message : String(err);
      console.warn("[morningInstructionRouter] recordReworkOccurrence failed:", reworkRecordError);
    }
  }

  if (finalRoutedAction === "acknowledge") {
    ackAlertsForMorningDecision(ctx.dir, {
      candidateIds: [
        req.decisionId,
        out.decisionId,
        matchedDecision?.overviewDecisionId ?? "",
        matchedDecision?.locator.itemId ?? "",
        matchedShelved?.id ?? "",
        matchedShelved?.locator?.itemId ?? "",
      ],
      primaryDecisionId: req.decisionId,
      title: matchedDecision?.title ?? matchedShelved?.title ?? req.title ?? req.decisionId,
      summary: ownerVerbatim || "老板已在晨报确认知晓并止噪",
    });
  }

  const targetProjectId = matchedShelved?.projectId ?? matchedShelved?.locator?.projectId;
  const flushed = await safeFlushKb(ctx);
  if (flushed.raw && flushed.status !== "skipped") out.kbSync = flushed.raw;
  const syncUncertain = flushed.status === "failed" || flushed.status === "pending" || flushed.status === "unknown";

  let followUp = out.followUp ?? out.decisionReceipt?.followUp;
  let delivery: P.MorningThreadDeliveryReceipt | undefined;
  const shouldRecordOnly =
    finalRoutedAction === "defer" ||
    finalRoutedAction === "revoke" ||
    finalRoutedAction === "acknowledge" ||
    finalStatus === "deferred" ||
    finalStatus === "revoked" ||
    finalStatus === "artifact_accepted";

  if (shouldRecordOnly) {
    const recSummary = buildRoutedSummary({
      action: finalRoutedAction, originalAction: routedAction, projectLabel: resolvedProjectName ?? "",
      receiptStatus: finalStatus, category: matchedDecision?.category, snoozeDays,
      artifactNoteDeferred: mapped.artifactNoteDeferred,
      artifactAckNoSnooze: mapped.artifactAckNoSnooze,
    });
    followUp = { intent: "record", phase: "recorded", assessmentSummary: recSummary, questions: [] };
  } else if (!syncUncertain && out.decisionReceipt) {
    const receiptForFollowUp = targetProjectId && !out.decisionReceipt.sourceProjectId
      ? { ...out.decisionReceipt, sourceProjectId: targetProjectId }
      : out.decisionReceipt;
    const hints = buildDeliveryHints(memory, decideInput, receiptForFollowUp);
    const fu = await handleMorningDecisionFollowUp(ctx, {
      request: decideInput, receipt: receiptForFollowUp, hints, kbSync: flushed.raw ?? out.kbSync, callerCanAuthorize: opts.callerCanAuthorize,
    });
    followUp = fu.followUp;
    delivery = fu.delivery;
  } else if (syncUncertain && out.decisionReceipt) {
    followUp = { intent: mapped.intent, phase: "pending_sync", questions: [], blockedReason: "主本写入同步结果未知或超时，标记为决定待同步，暂不派工" };
  }

  const routedSummary = buildRoutedSummary({
    action: finalRoutedAction, originalAction: routedAction, projectLabel: resolvedProjectName ?? "",
    receiptStatus: finalStatus, category: matchedDecision?.category, followUp, snoozeDays,
    artifactNoteDeferred: mapped.artifactNoteDeferred,
    artifactAckNoSnooze: mapped.artifactAckNoSnooze,
    reworkRecorded, reworkRecordError,
  });

  if (out.decisionReceipt && finalStatus !== "deferred") {
    const persisted = updateReceiptFollowUp(
      memory,
      out.decisionReceipt.decisionId,
      followUp ?? { intent: "record", phase: "recorded", assessmentSummary: routedSummary, questions: [] },
      out.changeId,
      out.decisionReceipt.decidedAt,
      delivery,
      out.decisionReceipt.decisionRev,
      {
        ownerVerbatim: ownerVerbatim || undefined,
        routedAction: finalRoutedAction,
        routedSummary,
        sourceProjectId: !out.decisionReceipt.sourceProjectId ? targetProjectId : undefined,
      },
    );
    if (persisted) {
      out.decisionReceipt = persisted;
      const postSync = await safeFlushKb(ctx, true);
      if (postSync.raw && postSync.status !== "skipped") {
        out.kbSync = {
          ...postSync.raw,
          paths: Array.from(new Set([...(out.kbSync?.paths ?? []), ...(postSync.raw.paths ?? []), MORNING_DECISIONS_LEDGER_REL])),
        };
      }
    }
  } else if (out.decisionReceipt) {
    out.decisionReceipt = {
      ...out.decisionReceipt,
      ...(ownerVerbatim ? { ownerVerbatim } : {}),
      routedAction: finalRoutedAction,
      routedSummary,
    };
  }

  opts.onReceipt?.((receipt) => {
    if (!out.alreadyDecided) {
      if (out.decisionReceipt?.status !== "deferred") memory.saveMorningAction(out.decisionId, out.changeId, receipt.auditId);
      publishMemory("instruct_morning_item", true);
    }
    return { auditId: receipt.auditId };
  });

  return {
    ...out, ...(followUp ? { followUp } : {}), ...(ownerVerbatim ? { ownerVerbatim } : {}),
    routedAction: finalRoutedAction, routedSummary, ...(reworkRecorded ? { reworkRecorded: true } : {}),
  };
}

function hasConflictingEmbeddedNumber(body: string, expectedNum: number): boolean {
  for (const m of body.matchAll(EMBEDDED_BATCH_NUM_RE)) {
    const circled = m[3] ? CIRCLED_NUMS[m[3]] : undefined;
    const found = circled ?? Number(m[1] ?? m[2]);
    if (Number.isInteger(found) && found !== expectedNum) return true;
  }
  return false;
}

/** Parse bottom batch instruction text (`#1 ...; #2 ...`, `1. ...\n2. ...`, `1、...`, `第1项...`) strictly by index. */
export function parseBatchInstructionSegments(rawText: string): { segments: ParsedBatchSegment[]; unmatched: string[] } {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { segments: [], unmatched: [] };
  const segments: ParsedBatchSegment[] = [];
  const unmatched: string[] = [];

  for (const part of normalized.split(BATCH_SPLIT_LOOKAHEAD_RE).map((s) => s.trim()).filter(Boolean)) {
    let num: number | null = null;
    let body = "";
    const circled = CIRCLED_NUMS[part[0] ?? ""];
    if (circled !== undefined) {
      num = circled;
      body = part.slice(1).replace(/^[\s、.．:：\-—]+/, "").trim();
    } else {
      const m = /^(?:#\s*(\d{1,2})(?:[\s、.．)\）\-—]+|[:：](?!\d)\s*|$)|第\s*(\d{1,2})\s*[项条个]?(?:[\s、.．)\）\-—]+|[:：](?!\d)\s*|$)|(\d{1,2})\s*(?:[、)\）]|[:：](?!\d)|\.(?!\d)|．)\s*|(\d{1,2})\s+)(.*)$/s.exec(part);
      const parsedNum = m ? Number(m[1] ?? m[2] ?? m[3] ?? m[4]) : Number.NaN;
      if (m && Number.isInteger(parsedNum) && parsedNum >= 1 && parsedNum <= 99) {
        num = parsedNum;
        body = (m[5] ?? "").trim();
      }
    }
    if (num === null || !body || hasConflictingEmbeddedNumber(body, num)) {
      unmatched.push(part);
      continue;
    }
    const existing = segments.find((s) => s.num === num);
    if (existing) { existing.text = `${existing.text}；${body}`; existing.raw = `${existing.raw}；${part}`; }
    else segments.push({ num, text: body, raw: part });
  }
  return { segments, unmatched };
}

/** Dispatch a batch of numbered instructions strictly to their matching P1+P2 items without cross-project misrouting. */
export async function handleMorningInstructBatch(
  ctx: KernelContext,
  rawReq: P.MorningInstructBatchRequest,
  opts: Omit<HandleMorningInstructOptions, "onReceipt">,
): Promise<P.MorningInstructBatchResult> {
  if (!opts.callerCanAuthorize) throw httpError(403, "仅本人可执行批量晨报批示操作");
  const req = P.MorningInstructBatchRequest.parse(rawReq);
  const today = localDay(new Date());
  if (req.reportDate && req.reportDate < today) throw httpError(409, HISTORICAL_READONLY_MSG);

  const reportDate = req.reportDate ?? today;
  const report = opts.morning.report(reportDate);
  if (report.date < today || (report.companion?.date && report.companion.date < today)) {
    throw httpError(409, HISTORICAL_READONLY_MSG);
  }
  const active = (report.companion?.featuredDecisions ?? []).filter((d) => d.priorityTier !== "p5_shelved" && !d.staleArchived);
  const ordered = [...active.filter((d) => d.priorityTier === "p1"), ...active.filter((d) => d.priorityTier !== "p1")];
  const clientItemsByNum = new Map((req.items ?? []).map((ref) => [ref.num, ref]));
  const versionMismatch = Boolean(req.reportVersion && report.companion?.finalizedAt && req.reportVersion !== report.companion.finalizedAt);

  const { segments, unmatched } = parseBatchInstructionSegments(req.rawText);
  const unmatchedSegments = [...unmatched];
  const dispatched: P.MorningInstructBatchItemOutcome[] = [];
  const highRiskPending: P.MorningInstructBatchItemOutcome[] = [];

  for (const seg of segments) {
    const authItem = ordered[seg.num - 1];
    const clientRef = clientItemsByNum.get(seg.num);
    if (!authItem && !clientRef) { unmatchedSegments.push(seg.raw); continue; }
    if (
      versionMismatch ||
      !authItem ||
      (req.items?.length && (!clientRef || clientRef.decisionId !== authItem.decisionId))
    ) {
      dispatched.push({
        num: seg.num,
        decisionId: clientRef?.decisionId ?? authItem?.decisionId ?? `num-${seg.num}`,
        projectName: clientRef?.projectName ?? authItem?.locator.projectName,
        title: clientRef?.title ?? authItem?.title,
        ownerVerbatim: seg.text,
        ok: false,
        error: "早报条目序号已变化，请刷新后再试",
      });
      continue;
    }

    const ledgerDoc = readMorningDecisionsLedgerDoc(ctx.memory);
    const existingReceipt = report.decisionReceipts?.[authItem.decisionId] ?? ledgerDoc.receipts[authItem.decisionId];
    const existingDeferred = ledgerDoc.deferredNotes?.[authItem.decisionId];
    const isDeferredActive =
      existingReceipt?.status === "deferred" ||
      Boolean(
        existingDeferred &&
          (!existingReceipt ||
            existingReceipt.status === "revoked" ||
            Date.parse(existingDeferred.decidedAt) >=
              Date.parse(existingReceipt.amendedAt ?? existingReceipt.revokedAt ?? existingReceipt.decidedAt)),
      );
    if (isDeferredActive) {
      dispatched.push({
        num: seg.num,
        decisionId: authItem.decisionId,
        projectName: authItem.locator.projectName,
        title: authItem.title,
        ownerVerbatim: seg.text,
        ok: false,
        error: "该事项已暂缓，如需变更请在该条点「修改」或「撤回」",
      });
      continue;
    }
    if (existingReceipt && existingReceipt.status !== "revoked") {
      dispatched.push({
        num: seg.num,
        decisionId: authItem.decisionId,
        projectName: authItem.locator.projectName,
        title: authItem.title,
        ownerVerbatim: seg.text,
        ok: false,
        error: "该事项已批示，如需修改请在该条点「修改」",
      });
      continue;
    }

    try {
      const res = await handleMorningInstruct(ctx, {
        decisionId: authItem.decisionId,
        instructionText: seg.text,
        reportDate,
        mode: "instruct",
        source: "companion",
        ...(authItem.locator.projectName ? { projectName: authItem.locator.projectName } : {}),
        ...(authItem.title ? { title: authItem.title } : {}),
      }, { ...opts, gavelApproved: false });
      dispatched.push({
        num: seg.num, decisionId: authItem.decisionId, projectName: authItem.locator.projectName, title: authItem.title,
        ownerVerbatim: seg.text, ok: true, routedAction: res.routedAction, routedSummary: res.routedSummary,
        ...(res.decisionReceipt ? { receipt: res.decisionReceipt } : {}),
      });
    } catch (err) {
      const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      const code = (err as { code?: string })?.code;
      const message = err instanceof Error ? err.message : String(err);
      const base = { num: seg.num, decisionId: authItem.decisionId, projectName: authItem.locator.projectName, title: authItem.title, ownerVerbatim: seg.text, ok: false };
      if (status === 428 || code === "HIGH_RISK_CONFIRM_REQUIRED") highRiskPending.push({ ...base, highRiskRequired: true, highRiskReason: message });
      else dispatched.push({ ...base, error: message });
    }
  }

  let dispatchedCount = 0;
  let recordedOrDeferredCount = 0;
  let notDispatchedCount = 0;
  let failedCount = 0;
  for (const d of dispatched) {
    if (!d.ok) { failedCount++; continue; }
    const phase = d.receipt?.followUp?.phase;
    if (phase === "dispatched") dispatchedCount++;
    else if (phase === "pending_sync" || phase === "blocked") notDispatchedCount++;
    else recordedOrDeferredCount++;
  }
  const summaryParts = [
    dispatchedCount > 0 ? `已派发 ${dispatchedCount} 条` : "",
    recordedOrDeferredCount > 0 ? `已记档/暂缓 ${recordedOrDeferredCount} 条` : "",
    notDispatchedCount > 0 ? `已记账未派发 ${notDispatchedCount} 条` : "",
    failedCount > 0 ? `${failedCount} 条失败` : "",
    highRiskPending.length > 0 ? `${highRiskPending.length} 条触发高危确认待单独放行` : "",
    unmatchedSegments.length > 0 ? `${unmatchedSegments.length} 段未匹配到当日编号` : "",
  ].filter(Boolean);

  return P.MorningInstructBatchResult.parse({
    reportDate, dispatched, unmatchedSegments, highRiskPending,
    summary: summaryParts.length > 0 ? summaryParts.join("，") : "未解析出可派发的编号批示",
  });
}
