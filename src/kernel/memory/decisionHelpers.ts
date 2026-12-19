import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { checkSecrets } from "../../shared/redaction";
import { RemoteHttpError, RemoteKernelClient } from "../../shared/remoteClient";
import { httpError } from "../db";
import { artifactIdentityConflicts, type ArtifactBinding } from "./artifactDecisionReceipts";

const CONJUNCTION_LEADING_RE = /^(?:\s*(?:以及|并且|还有|与|和|及|[、,，/／+＋&])\s*)+/;
const CONJUNCTION_TRAILING_RE = /(?:\s*(?:以及|并且|还有|与|和|及|[、,，/／+＋&])\s*)+$/;
const DOUBLE_NEGATION_RE =
  /(?:不是|并非|并不|并不是|没|没有|不要|别|勿|不)(?:拒绝|不同意|不允许|取消|驳回|否决|不批|不授权|不推|不发|不行|不可以)/;
const CONDITIONAL_CLAUSE_RE = /(?:如果|若|要是|假如|倘若|除非|万一|一旦|的话|否则|就(?!按这个办|这样)|才|则)/;
const CLEAN_REJECT_CN_RE =
  /^(?:(?:我|本次|这次|此次|单次|该项|这个)\s*)?(?:(?:拒绝|驳回|否决|禁止|不同意|不允许|不批准|不批|不予批准|不授权|取消授权|取消)(?:[\u4e00-\u9fa5A-Za-z0-9 _./:-]{0,16})?|(?:不要|不能|别)(?:发|推|执行|运行|调用|写入|操作|授权|批准|允许|推送|发送)(?:[\u4e00-\u9fa5A-Za-z0-9 _./:-]{0,12})?|不(?:发|推|推送|执行|发送)(?:[\u4e00-\u9fa5A-Za-z0-9 _./:-]{0,12})?|算了|不行|不可以|否)$/;
const CLEAN_REJECT_EN_RE = /^(?:no|reject|deny|cancel|refuse)(?:\s+(?:once|this(?:\s+time)?|it|now))?$/i;
const AUTHORIZE_INTERROGATIVE_RE =
  /[?？]|(?:吗|呢|么)(?:[，,。.！!？?\s]|$)|(?:是否|能否|可否|能不能|好不好|行不行|要不要)/;
const AUTHORIZE_DEFERRAL_OR_CONDITION_RE =
  /(?:等我|暂缓|暂停|中止|停止|跳过|稍后|先不|先别|暂不|暂别|晚点|待定|再看|再说|再议|再想|再定|再决定|再(?:发|推|执行|运行|操作|放行)|另议|另行通知|搁置|延期|延迟|延后|定时|推迟|次日|明天|明早|后天|下周|下月|周末|今晚|晚上|凌晨|小时后|分钟后|天后|周[一二三四五六日天]|星期[一二三四五六日天]|讨论|先问|聊聊|如果|若|除非|要是|假如|倘若|万一|一旦|但|不过|只是|前提|条件|须先|需先|须等|需等|须待|需待|须经|需经|必须|仅在|只在|仅限周|才允许|才放行|才推|才发|才执行|为准|前先|先运行|先测|先看|先聊|听.+?(?:通知|命令|安排|消息)|看.+?(?:消息|通知|情况)|改为|等.+?(?:后|再|通过|确认|通知|给|出|完|看|说|回复|明确)|待.+?(?:确认|提供|给出|补充|完成|明确)|(?:通过|测试|成功|完成|确认|之后|以后|审批|审核|批准)(?:后|再|才|生效)|.+(?:后|之后|完|毕|好)(?:再)?(?:推送|发送|执行|运行|操作|放行|发|推)|(?:同意|允许|批准|放行|准许|确认)(?:本次|这次|此次|单次)?不(?:执行|推送|发送|运行|操作|发|推|批|允许)|好像|似乎|恐怕|有问题)/;
const AUTHORIZE_CN_AFFIRM_RE =
  /^(?:(?:仅)?(?:同意|允许|批准|放行|准许|确认|准了)(?:(?:本次|这次|此次|单次)?(?:推送|执行|发送|运行|操作|放行|授权|允许|确认)?|[，,\s]+(?:发吧|执行吧|推吧|办吧|按这个办|就按这个办|就这样|继续|可以|没问题|(?:仅)?允许本次(?:推送|执行|发送|运行|操作)?))|(?:可以|好的|好|行|没问题)(?:[，,\s]+(?:发吧|执行吧|推吧|办吧|按这个办|就按这个办|就这样|继续|可以|没问题|(?:仅)?允许本次(?:推送|执行|发送|运行|操作)?))?)$/;
const AUTHORIZE_POSITIVE_ACTION_VERB =
  "(?:立即|现在|直接)?(?:推送|发送|执行|运行|操作|写入|读取|修改|创建|删除|调用|生成|发版|上线|重启|合并|切换|安装|更新|同步|导入|导出|放行|授权|允许|访问|连接|提交|保存|应用|扣费|重抓|补抓|抓取|清理|吊销|开启|关闭|启用|禁用)";
const AUTHORIZE_OPTION_SINGLE_ACTION_RE = new RegExp(
  `^(?:仅)?(?:同意|允许|批准|放行|准许|确认)(?:本次|这次|此次|单次)?(?:${AUTHORIZE_POSITIVE_ACTION_VERB}[\\u4e00-\\u9fa5A-Za-z0-9 _./:-]{0,20})?$`,
);
const AUTHORIZE_EN_AFFIRM_RE =
  /^(?:allow|approve|confirm|accept|yes|ok)(?:\s+(?:once|this(?:\s+time)?))?$/i;
const SCOPE_PAREN_RE =
  /[（(](?:仅限本次(?:请求)?|不写入长期(?:白名单|规则)|不修改长期(?:白名单|规则)|仅限本次[，,]不写入长期(?:白名单|规则))[）)]/g;
const APPROVAL_ITEM_PREFIX = "approval:";
const APPROVAL_ITEM_SEP = "@@approval:";

const ARTIFACT_DEFERRAL_RE =
  /(?:先不验收|暂不验收|晚点看|稍后再看|等我看看|暂缓|再看看|待定|[?？])/;
const ARTIFACT_REWORK_OR_REJECT_RE =
  /(?:不通过|未通过|没通过|不能通过|不合格|退回|打回|重做|驳回|否决|重拍|重剪|改一下|再改|调大|调小|改大|改小|修改|调整|太小|太大|不对|有问题|有误|错别字|重出)/;
const ARTIFACT_EXPLICIT_ACCEPT_RE =
  /^(?:(?:可以|没问题|同意|行|好的)[，,]\s*)?(?:[^不未没别勿暂先]{0,24})?(?:验收)?通过(?:[（(][^）)]*[）)])?$|^合格$/;

const OVERVIEW_DEFERRAL_RE =
  /(?:暂不|先不|先别|暂别|暂缓|另议|待定|稍后|晚点|以后再定|再议|再看|再定|再决定|再说|搁置|等我|等.+?(?:再|后|确认|通知|给|出|完|看|说|回复|通过|明确)|待.+?(?:确认|提供|给出|补充|完成|明确)|先问|先聊聊|还没定|未定|先等等|等一等)/;
const OVERVIEW_ALL_CLAUSES_RE =
  /(?:全部|全都|都同意|都通过|都按|一并|一起|两个都|两项都|三项都|全按|均同意|均按)/;
const CLAUSE_STOPWORDS = new Set(["安排", "问题", "事项", "是否", "能否", "可否", "怎么", "如何", "以及", "还有", "进行"]);
const GENERIC_CLAUSE_ATTRS = new Set(["时间", "顺序", "范围", "方案", "计划", "规则", "方式", "策略", "节奏"]);

export interface DecisionDeliveryContext {
  machine: { machineId: string };
  db: { thread(id: string): P.ThreadRecord };
  store?: { read(id: string): P.TranscriptItem[] };
  engine: {
    pendingQuestion(id: string): P.PendingQuestionCard | null;
    answerQuestion(id: string, input: P.AnswerQuestionRequest): Promise<P.AnswerQuestionResponse>;
    pending(id?: string): P.PendingApproval[];
    resolve(id: string, approvalId: string, answer: P.ResolveApprovalRequest, source?: "user" | "system"): unknown;
  };
  nodeConfigs(): P.MachineNodeConfig[];
  nodeStatus(configs: P.MachineNodeConfig[]): Promise<{
    localNodeId: string;
    nodes: Array<{ nodeId: string; online?: boolean; status?: string }>;
  }>;
}

export interface DecisionDeliveryHints {
  decisionKind?: NonNullable<z.infer<typeof P.MorningDecideRequest>["kind"]>;
  isAuthorizeOnce?: boolean;
  effectiveResolution?: "confirmed" | "rejected" | "deferred";
  targetToolCallId?: string;
  targetApprovalId?: string;
  sourceItemId?: string;
  matchedCompanion?: P.MorningCompanionDecision;
}

export const DEFAULT_DEFER_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;

export type MorningDecisionsLedgerRuntimeDoc = P.MorningDecisionsLedgerDoc & {
  deferredNotes: Record<string, P.MorningDeferredNote>;
};

export interface ParsedMorningDecisionsLedger {
  schemaVersion: number;
  doc: MorningDecisionsLedgerRuntimeDoc;
  unknownTopLevel: Record<string, unknown>;
  unknownReceipts: Record<string, unknown>;
  unknownDeferredNotes: Record<string, unknown>;
}

function hydrateReceiptApprovalBinding(r: P.MorningPersistedDecisionReceipt): P.MorningPersistedDecisionReceipt {
  const rawItem = r.sourceItemId?.trim();
  if (!rawItem) return r;
  if (rawItem.startsWith(APPROVAL_ITEM_PREFIX)) {
    const recovered = rawItem.slice(APPROVAL_ITEM_PREFIX.length).trim();
    const { sourceItemId: _synthetic, ...rest } = r;
    return recovered && !rest.sourceApprovalId ? { ...rest, sourceApprovalId: recovered } : rest;
  }
  const sepIdx = rawItem.indexOf(APPROVAL_ITEM_SEP);
  if (sepIdx >= 0) {
    const realItemId = rawItem.slice(0, sepIdx).trim();
    const recovered = rawItem.slice(sepIdx + APPROVAL_ITEM_SEP.length).trim();
    const { sourceItemId: _encoded, ...rest } = r;
    return {
      ...rest,
      ...(realItemId ? { sourceItemId: realItemId } : {}),
      ...(recovered && !rest.sourceApprovalId ? { sourceApprovalId: recovered } : {}),
    };
  }
  return r;
}

/** Encode approvalId into 0.3.8-preserved `sourceItemId` (with or without a real itemId) so 0.3.8 round-trips keep binding. */
export function encodeReceiptForLegacyRoundTrip(
  r: P.MorningPersistedDecisionReceipt,
): P.MorningPersistedDecisionReceipt {
  const approvalId = r.sourceApprovalId?.trim();
  if (!approvalId) return r;
  const rawItem = r.sourceItemId?.trim();
  if (!rawItem) return { ...r, sourceItemId: `${APPROVAL_ITEM_PREFIX}${approvalId}` };
  if (rawItem.startsWith(APPROVAL_ITEM_PREFIX) || rawItem.includes(APPROVAL_ITEM_SEP)) return r;
  return { ...r, sourceItemId: `${rawItem}${APPROVAL_ITEM_SEP}${approvalId}` };
}

/** Per-entry tolerant parser for `晨报/decisions.companion.json` preserving unknown keys & future entries. */
export function parseMorningDecisionsLedgerRaw(raw: string | null): ParsedMorningDecisionsLedger {
  const empty = (): ParsedMorningDecisionsLedger => ({
    schemaVersion: 1,
    doc: { schemaVersion: 1, updatedAt: new Date(0).toISOString(), receipts: {}, deferredNotes: {} },
    unknownTopLevel: {},
    unknownReceipts: {},
    unknownDeferredNotes: {},
  });
  if (!raw || !raw.trim()) return empty();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn("[decisionCoordinator] 晨报决定台账 JSON 解析失败，已回退为空:", err);
    return empty();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("[decisionCoordinator] 晨报决定台账根节点非法，已回退为空");
    return empty();
  }
  const root = parsed as Record<string, unknown>;
  const schemaVersion = typeof root.schemaVersion === "number" && Number.isFinite(root.schemaVersion) ? root.schemaVersion : 1;
  const updatedAt = typeof root.updatedAt === "string" ? root.updatedAt : new Date(0).toISOString();
  const unknownTopLevel: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(root)) {
    if (k !== "schemaVersion" && k !== "updatedAt" && k !== "receipts" && k !== "deferredNotes") unknownTopLevel[k] = v;
  }
  const receipts: Record<string, P.MorningPersistedDecisionReceipt> = {};
  const unknownReceipts: Record<string, unknown> = {};
  if (root.receipts && typeof root.receipts === "object" && !Array.isArray(root.receipts)) {
    for (const [k, v] of Object.entries(root.receipts as Record<string, unknown>)) {
      const res = P.MorningPersistedDecisionReceipt.safeParse(v);
      if (res.success) receipts[k] = hydrateReceiptApprovalBinding(res.data);
      else {
        console.warn(`[decisionCoordinator] 跳过未知/不兼容回执条目 ${k}:`, res.error.message);
        unknownReceipts[k] = v;
      }
    }
  }
  const deferredNotes: Record<string, P.MorningDeferredNote> = {};
  const unknownDeferredNotes: Record<string, unknown> = {};
  if (root.deferredNotes && typeof root.deferredNotes === "object" && !Array.isArray(root.deferredNotes)) {
    for (const [k, v] of Object.entries(root.deferredNotes as Record<string, unknown>)) {
      const res = P.MorningDeferredNote.safeParse(v);
      if (res.success) deferredNotes[k] = res.data;
      else {
        console.warn(`[decisionCoordinator] 跳过未知/不兼容暂缓条目 ${k}:`, res.error.message);
        unknownDeferredNotes[k] = v;
      }
    }
  }
  return { schemaVersion, doc: { schemaVersion: 1, updatedAt, receipts, deferredNotes }, unknownTopLevel, unknownReceipts, unknownDeferredNotes };
}

/** Serialize `晨报/decisions.companion.json` without dual-writing `deferredNotes` and preserving 0.3.8 round-trip fields. */
export function serializeMorningDecisionsLedger(
  prevRaw: string | null,
  nowIso: string,
  mutate: (state: { receipts: Record<string, unknown>; deferredNotes: Record<string, unknown> }) => void,
): string {
  const prev = parseMorningDecisionsLedgerRaw(prevRaw);
  if (prev.schemaVersion > 1) {
    throw httpError(409, `晨报决定台账版本（schemaVersion=${prev.schemaVersion}）高于当前客户端支持的版本，拒绝覆盖写入`);
  }
  const receipts: Record<string, unknown> = { ...prev.unknownReceipts };
  for (const [k, v] of Object.entries(prev.doc.receipts)) receipts[k] = encodeReceiptForLegacyRoundTrip(v);
  const deferredNotes: Record<string, unknown> = { ...prev.unknownDeferredNotes, ...prev.doc.deferredNotes };
  mutate({ receipts, deferredNotes });
  for (const [k, v] of Object.entries(receipts)) {
    const parsed = P.MorningPersistedDecisionReceipt.safeParse(v);
    if (parsed.success) receipts[k] = encodeReceiptForLegacyRoundTrip(parsed.data);
  }
  const out: Record<string, unknown> = {
    ...prev.unknownTopLevel,
    schemaVersion: 1,
    updatedAt: nowIso,
    receipts,
    ...(Object.keys(deferredNotes).length > 0 ? { deferredNotes } : {}),
  };
  return JSON.stringify(out, null, 2) + "\n";
}

/** Per-entry tolerant parser for standalone `晨报/decisions.deferred.json`. */
export function parseMorningDeferredLedgerRaw(raw: string | null): {
  schemaVersion: number;
  updatedAt: string;
  deferredNotes: Record<string, P.MorningDeferredNote>;
  unknownTopLevel: Record<string, unknown>;
  unknownDeferredNotes: Record<string, unknown>;
} {
  const empty = () => ({
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    deferredNotes: {} as Record<string, P.MorningDeferredNote>,
    unknownTopLevel: {} as Record<string, unknown>,
    unknownDeferredNotes: {} as Record<string, unknown>,
  });
  if (!raw || !raw.trim()) return empty();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn("[decisionCoordinator] 晨报暂缓台账 JSON 解析失败，已回退为空:", err);
    return empty();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty();
  const root = parsed as Record<string, unknown>;
  const schemaVersion = typeof root.schemaVersion === "number" && Number.isFinite(root.schemaVersion) ? root.schemaVersion : 1;
  const updatedAt = typeof root.updatedAt === "string" ? root.updatedAt : new Date(0).toISOString();
  const unknownTopLevel: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(root)) {
    if (k !== "schemaVersion" && k !== "updatedAt" && k !== "deferredNotes") unknownTopLevel[k] = v;
  }
  const deferredNotes: Record<string, P.MorningDeferredNote> = {};
  const unknownDeferredNotes: Record<string, unknown> = {};
  if (root.deferredNotes && typeof root.deferredNotes === "object" && !Array.isArray(root.deferredNotes)) {
    for (const [k, v] of Object.entries(root.deferredNotes as Record<string, unknown>)) {
      const res = P.MorningDeferredNote.safeParse(v);
      if (res.success) deferredNotes[k] = res.data;
      else {
        console.warn(`[decisionCoordinator] 跳过未知/不兼容暂缓条目 ${k}:`, res.error.message);
        unknownDeferredNotes[k] = v;
      }
    }
  }
  return { schemaVersion, updatedAt, deferredNotes, unknownTopLevel, unknownDeferredNotes };
}

/** Serialize standalone `晨报/decisions.deferred.json` preserving unknown keys and blocking schemaVersion > 1 overwrites. */
export function serializeMorningDeferredLedger(
  prevRaw: string | null,
  nowIso: string,
  mutate: (deferredNotes: Record<string, unknown>) => void,
): string {
  const prev = parseMorningDeferredLedgerRaw(prevRaw);
  if (prev.schemaVersion > 1) {
    throw httpError(409, `晨报暂缓台账版本（schemaVersion=${prev.schemaVersion}）高于当前客户端支持的版本，拒绝覆盖写入`);
  }
  const deferredNotes: Record<string, unknown> = { ...prev.unknownDeferredNotes, ...prev.deferredNotes };
  mutate(deferredNotes);
  return JSON.stringify({ ...prev.unknownTopLevel, schemaVersion: 1, updatedAt: nowIso, deferredNotes }, null, 2) + "\n";
}

export function deferredNoteToRuntimeReceipt(note: P.MorningDeferredNote): P.MorningDecisionReceipt {
  return {
    decisionId: note.decisionId,
    ...(note.overviewDecisionId ? { overviewDecisionId: note.overviewDecisionId } : {}),
    ...(note.subQuestionId ? { subQuestionId: note.subQuestionId } : {}),
    ...(note.subQuestionClause ? { subQuestionClause: note.subQuestionClause } : {}),
    status: "deferred",
    resolution: "deferred",
    decisionText: note.decisionText,
    userVerbatim: note.userVerbatim,
    projectName: note.projectName,
    ...(note.projectCardPath !== undefined ? { projectCardPath: note.projectCardPath } : {}),
    ...(note.sourceNodeId ? { sourceNodeId: note.sourceNodeId } : {}),
    ...(note.sourceThreadId ? { sourceThreadId: note.sourceThreadId } : {}),
    ...(note.sourceItemId ? { sourceItemId: note.sourceItemId } : {}),
    ...(note.sourceToolCallId ? { sourceToolCallId: note.sourceToolCallId } : {}),
    ...(note.sourceApprovalId ? { sourceApprovalId: note.sourceApprovalId } : {}),
    decidedAt: note.decidedAt,
    snoozeUntil: note.snoozeUntil,
    ...(note.writtenTo ? { writtenTo: note.writtenTo } : {}),
    ...(note.changeId ? { changeId: note.changeId } : {}),
  };
}

export interface BoundTargetIdentityLike extends ArtifactBinding {
  sourceThreadId?: string;
  sourceItemId?: string;
  sourceToolCallId?: string;
  sourceApprovalId?: string;
}

/** Return true when a companion card binds a different target or artifact instance than an older receipt. */
export function isReceiptBoundToDifferentInstance(
  companion: P.MorningCompanionDecision,
  receipt: BoundTargetIdentityLike,
  opts?: { requireApprovalId?: boolean },
): boolean {
  const cNode = companion.locator.nodeId?.trim();
  const rNode = receipt.sourceNodeId?.trim();
  if (cNode && rNode && cNode !== rNode) return true;
  const cThread = companion.locator.threadId?.trim();
  const rThread = receipt.sourceThreadId?.trim();
  if (cThread && rThread && cThread !== rThread) return true;
  const question = companion.locator.toolCallId?.trim();
  if (question && receipt.sourceToolCallId && question !== receipt.sourceToolCallId) return true;
  const cApproval = companion.locator.approvalId?.trim();
  const rApproval = receipt.sourceApprovalId?.trim();
  if (opts?.requireApprovalId && companion.category === "authorize_once" && cApproval) {
    if (!rApproval || rApproval !== cApproval) return true;
  } else if (cApproval && rApproval && cApproval !== rApproval) {
    return true;
  }
  const cItem = companion.locator.itemId?.trim();
  const rItem = receipt.sourceItemId?.trim();
  if (cItem && rItem && cItem !== rItem) return true;

  return companion.category === "accept_artifact" && artifactIdentityConflicts(companion, receipt);
}

const REPROPOSAL_ID_RE = /^(?:reopen|reconsider|repropose)[-_]/i;

export function isExplicitReproposal(decision: P.MorningCompanion["featuredDecisions"][number]): boolean {
  return REPROPOSAL_ID_RE.test(decision.decisionId) && Boolean(decision.locator.subsequentChangesSummary?.trim());
}

/** Enforce hard binding between companion card / existing receipt and request target identity (409 on conflict). */
export function resolveAuthoritativeTargetIdentity(params: {
  input: Pick<
    z.infer<typeof P.MorningDecideRequest>,
    "targetNodeId" | "targetThreadId" | "targetItemId" | "targetToolCallId" | "targetApprovalId"
  >;
  matchedCompanion?: P.MorningCompanionDecision;
  existingReceipt?: BoundTargetIdentityLike;
  isAuthorizeOnce: boolean;
}): {
  sourceNodeId?: string;
  sourceThreadId?: string;
  sourceItemId?: string;
  targetToolCallId?: string;
  targetApprovalId?: string;
} {
  const { input, matchedCompanion, existingReceipt, isAuthorizeOnce } = params;
  const boundNodeId = matchedCompanion?.locator.nodeId?.trim() || existingReceipt?.sourceNodeId?.trim() || undefined;
  const boundThreadId = matchedCompanion?.locator.threadId?.trim() || existingReceipt?.sourceThreadId?.trim() || undefined;
  const boundItemId = matchedCompanion?.locator.itemId?.trim() || existingReceipt?.sourceItemId?.trim() || undefined;
  const boundToolCallId = matchedCompanion?.locator.toolCallId?.trim() || existingReceipt?.sourceToolCallId?.trim() || undefined;
  const boundApprovalId =
    matchedCompanion?.locator.approvalId?.trim() || existingReceipt?.sourceApprovalId?.trim() || undefined;

  const reqNodeId = input.targetNodeId?.trim() || undefined;
  const reqThreadId = input.targetThreadId?.trim() || undefined;
  const reqItemId = input.targetItemId?.trim() || undefined;
  const reqToolCallId = input.targetToolCallId?.trim() || undefined;
  const reqApprovalId = input.targetApprovalId?.trim() || undefined;

  if (boundNodeId && reqNodeId && reqNodeId !== boundNodeId) {
    throw httpError(409, "请求目标机器与原卡片绑定的审批/会话机器不一致，拒绝跨目标投递");
  }
  if (boundThreadId && reqThreadId && reqThreadId !== boundThreadId) {
    throw httpError(409, "请求目标会话与原卡片绑定的原对话不一致，拒绝跨目标投递");
  }
  if (boundApprovalId && reqApprovalId && reqApprovalId !== boundApprovalId) {
    throw httpError(409, "请求目标审批编号与原卡片绑定的审批不一致，拒绝跨目标投递");
  }
  if (boundToolCallId && reqToolCallId && reqToolCallId !== boundToolCallId) {
    throw httpError(409, "请求目标问题编号与原卡片绑定的原问题不一致，拒绝跨目标投递");
  }
  if (isAuthorizeOnce && matchedCompanion && !boundApprovalId && reqApprovalId) {
    throw httpError(409, "原单次授权卡片未绑定该审批编号，拒绝跨目标指定 approvalId");
  }

  return {
    sourceNodeId: boundNodeId ?? reqNodeId,
    sourceThreadId: boundThreadId ?? reqThreadId,
    sourceItemId: boundItemId ?? reqItemId,
    targetToolCallId: boundToolCallId ?? reqToolCallId,
    targetApprovalId: isAuthorizeOnce ? (boundApprovalId ?? (matchedCompanion ? undefined : reqApprovalId)) : undefined,
  };
}

export type OverviewScopeResolution =
  | { mode: "all" }
  | { mode: "partial"; answeredClauses: string[]; remainingText: string }
  | { mode: "unknown"; clauses: string[]; deferredOnly?: boolean };

/** Format a local calendar date as YYYY-MM-DD. */
export function localDay(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

/** Split an awaiting-decision line by top-level semicolons outside quotes and parentheses. */
export function splitAwaiting(value: string): string[] {
  const pairs: Record<string, string> = { "(": ")", "（": "）", "“": "”", "‘": "’", "「": "」", "『": "』", '"': '"', "'": "'" };
  const stack: string[] = [];
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const closing = stack.at(-1);
    if (ch === closing) stack.pop();
    else if (closing && ![")", "）"].includes(closing)) continue;
    else if (ch in pairs) stack.push(pairs[ch]);
    else if (!stack.length && (ch === "；" || ch === ";")) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

export const cleanDecisionClause = (s: string): string => s.trim().replace(/[。.]+$/, "").trim();
export const oneLineDecisionText = (text: string): string => text.replace(/\r?\n+/g, " / ").trim();

export function canonicalDecisionText(text: string): string {
  return cleanDecisionClause(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s；;，,。.：:（）()\[\]【】「」《》]/g, (match, offset: number, full: string) => {
      if (
        (match === "." || match === ":" || match === "-" || match === "/") &&
        offset > 0 &&
        offset + 1 < full.length &&
        /\d/.test(full[offset - 1]!) &&
        /\d/.test(full[offset + 1]!)
      ) {
        return match;
      }
      return "";
    });
}

export function guardDecisionFiles(files: { content: string }[]): void {
  if (files.some((f) => !checkSecrets(f.content).ok)) throw httpError(400, "内容含密钥，无法写回");
}

export type ProjectWorkspaceResolver = (locator: {
  projectId?: string;
  projectName?: string;
  nodeId?: string;
}) => string | undefined;

/** Detect whether a local workspace artifact file was overwritten after morning finalization. */
export function detectArtifactMutation(params: {
  artifactRelPath?: string;
  artifactVersion?: string;
  artifactSha256?: string;
  artifactMtimeMs?: number;
  finalizedAt?: string;
  projectId?: string;
  projectName?: string;
  nodeId?: string;
  resolveWorkspaceDir?: ProjectWorkspaceResolver;
}): P.MorningArtifactMutation {
  const rel = params.artifactRelPath?.trim();
  if (!rel || !params.resolveWorkspaceDir) return { mutated: false };
  const cwd = params.resolveWorkspaceDir({
    projectId: params.projectId,
    projectName: params.projectName,
    nodeId: params.nodeId,
  });
  if (!cwd) return { mutated: false };
  const normCwd = path.resolve(cwd);
  const absPath = path.resolve(normCwd, rel);
  if (absPath !== normCwd && !absPath.startsWith(normCwd + path.sep)) return { mutated: false };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { mutated: false };
  }
  if (!stat.isFile()) return { mutated: false };

  const staleMsg = "检测到当前工作区文件已在本次晨报定稿后更新，预览打开的是最新文件，旧版无法直接记为验收通过";
  const expectedSha = params.artifactSha256?.trim();
  if (expectedSha) {
    try {
      const currentSha256 = createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
      if (currentSha256.toLowerCase() !== expectedSha.toLowerCase()) {
        return { mutated: true, reason: staleMsg, currentSha256, currentMtimeMs: stat.mtimeMs };
      }
      return { mutated: false, currentSha256, currentMtimeMs: stat.mtimeMs };
    } catch {
      return { mutated: false, currentMtimeMs: stat.mtimeMs };
    }
  }
  const ver = params.artifactVersion?.trim().toLowerCase();
  const base = path.posix.basename(rel.replace(/\\/g, "/")).toLowerCase();
  const locksVer = Boolean(ver && (base.includes(ver) || (/^v\d+/.test(ver) && base.includes(ver.split(".")[0]!))));
  if (locksVer) return { mutated: false, currentMtimeMs: stat.mtimeMs };
  if (typeof params.artifactMtimeMs === "number" && Number.isFinite(params.artifactMtimeMs)) {
    if (stat.mtimeMs > params.artifactMtimeMs + 50) return { mutated: true, reason: staleMsg, currentMtimeMs: stat.mtimeMs };
  } else if (params.finalizedAt && ver) {
    const finalizedMs = Date.parse(params.finalizedAt);
    if (Number.isFinite(finalizedMs) && stat.mtimeMs > finalizedMs + 2000) {
      return { mutated: true, reason: staleMsg, currentMtimeMs: stat.mtimeMs };
    }
  }
  return { mutated: false, currentMtimeMs: stat.mtimeMs };
}

/** Detect narrow whole-sentence explicit rejection (excluding double-negations and conditional/deferred clauses). */
export function isExplicitRejectionText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || hasAuthorizeConditionOrDeferral(trimmed)) return false;
  const cleaned = trimmed
    .replace(SCOPE_PAREN_RE, "")
    .trim()
    .replace(/[。.！!]+$/, "")
    .trim();
  if (!cleaned || DOUBLE_NEGATION_RE.test(cleaned) || CONDITIONAL_CLAUSE_RE.test(cleaned)) return false;
  if (/[，,；;。！？!·]/.test(cleaned)) return false;
  return CLEAN_REJECT_CN_RE.test(cleaned) || CLEAN_REJECT_EN_RE.test(cleaned);
}

/** Detect conditions, prerequisites, temporal deferrals, questions, or multi-clause structures on approval text. */
export function hasAuthorizeConditionOrDeferral(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (AUTHORIZE_INTERROGATIVE_RE.test(trimmed) || AUTHORIZE_DEFERRAL_OR_CONDITION_RE.test(trimmed)) return true;
  const withoutScope = trimmed.replace(SCOPE_PAREN_RE, "").trim().replace(/[。.！!]+$/, "").trim();
  if (!withoutScope) return true;
  if (/[()（）]/.test(withoutScope)) return true;
  if (/[。！？!；;]/.test(withoutScope) || /\.\s/.test(withoutScope)) return true;
  return false;
}

/** Detect deferral-only answers (no affirmative decision segment) across single/compound overview & direction replies. */
export function isDeferralOnlyAnswer(answerText: string): boolean {
  const trimmed = answerText.trim();
  if (!trimmed) return false;
  const segments = trimmed.split(/[，,；;。.！!\n]+/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  let hasDeferral = false;
  let hasAffirmative = false;
  for (const seg of segments) {
    if (OVERVIEW_DEFERRAL_RE.test(seg)) hasDeferral = true;
    else hasAffirmative = true;
  }
  return hasDeferral && !hasAffirmative;
}

function isUnconditionalAuthorizeOptionText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || hasAuthorizeConditionOrDeferral(trimmed)) return false;
  if (isExplicitRejectionText(trimmed) || DOUBLE_NEGATION_RE.test(trimmed)) return false;
  const cleaned = trimmed
    .replace(SCOPE_PAREN_RE, "")
    .replace(/^推荐[：:\s]*/, "")
    .trim()
    .replace(/[。.！!]+$/, "")
    .trim();
  if (!cleaned) return false;
  if (AUTHORIZE_EN_AFFIRM_RE.test(cleaned) || AUTHORIZE_CN_AFFIRM_RE.test(cleaned)) return true;
  if (/[，,；;。！？!·]/.test(cleaned) || CONDITIONAL_CLAUSE_RE.test(cleaned)) return false;
  return AUTHORIZE_OPTION_SINGLE_ACTION_RE.test(cleaned);
}

/** Classify free-text input on an `authorize_once` card into 3 states: confirmed, rejected, or deferred. */
export function classifyAuthorizeOnceFreeText(text: string): "confirmed" | "rejected" | "deferred" {
  const trimmed = text.trim();
  if (!trimmed) return "deferred";
  if (hasAuthorizeConditionOrDeferral(trimmed)) return "deferred";
  if (DOUBLE_NEGATION_RE.test(trimmed) || CONDITIONAL_CLAUSE_RE.test(trimmed)) return "deferred";
  if (isExplicitRejectionText(trimmed)) return "rejected";
  const cleaned = trimmed
    .replace(SCOPE_PAREN_RE, "")
    .replace(/^推荐[：:\s]*/, "")
    .replace(/^不改了[，,]\s*/, "")
    .trim()
    .replace(/[。.！!]+$/, "")
    .trim();
  if (!cleaned || cleaned.length > 48) return "deferred";
  if (AUTHORIZE_EN_AFFIRM_RE.test(cleaned) || AUTHORIZE_CN_AFFIRM_RE.test(cleaned)) return "confirmed";
  return "deferred";
}

/** Classify an `authorize_once` option button into 3 states, guarding both label & decisionText even on `confirmed`. */
export function classifyAuthorizeOnceOption(
  opt: Pick<P.MorningDecisionOption, "optionId" | "label" | "decisionText" | "resolution">,
): "confirmed" | "rejected" | "deferred" {
  if (opt.resolution === "deferred") return "deferred";
  if (opt.resolution === "rejected") return "rejected";
  if (opt.resolution === "confirmed") {
    if (isExplicitRejectionText(opt.label) || isExplicitRejectionText(opt.decisionText)) {
      throw httpError(400, "授权选项 resolution 与文案拒绝意图冲突");
    }
    if (isUnconditionalAuthorizeOptionText(opt.label) && isUnconditionalAuthorizeOptionText(opt.decisionText)) {
      return "confirmed";
    }
    return "deferred";
  }
  const hasDeferral = hasAuthorizeConditionOrDeferral(opt.label) || hasAuthorizeConditionOrDeferral(opt.decisionText);
  const hasReject =
    isExplicitRejectionText(opt.label) ||
    isExplicitRejectionText(opt.decisionText) ||
    /(?:^|[-_])(?:reject|deny|cancel|refuse|no)(?:$|[-_])/i.test(opt.optionId);
  const labelOk = isUnconditionalAuthorizeOptionText(opt.label);
  const textOk = isUnconditionalAuthorizeOptionText(opt.decisionText);
  if (hasReject && (labelOk || textOk)) {
    throw httpError(400, "授权选项文案同时包含允许与拒绝语义冲突");
  }
  if (hasDeferral) return "deferred";
  if (hasReject) return "rejected";
  if (labelOk && textOk) return "confirmed";
  return "deferred";
}

/** Classify artifact acceptance/rejection text without ever defaulting unknown remarks to pass. */
export function classifyArtifactVerdict(text: string): "accept" | "reject" | "ambiguous" {
  const trimmed = text.trim();
  if (!trimmed) return "ambiguous";
  const cleaned = trimmed
    .replace(/(?:无需|不用|不必|不需要)(?:再)?(?:修改|调整|重做|重拍|重剪)/g, "")
    .replace(/[，,；;。.！!]+$/, "")
    .trim();
  if (!cleaned) return "ambiguous";
  if (ARTIFACT_REWORK_OR_REJECT_RE.test(cleaned) || isExplicitRejectionText(cleaned)) return "reject";
  if (ARTIFACT_DEFERRAL_RE.test(cleaned)) return "ambiguous";
  if (ARTIFACT_EXPLICIT_ACCEPT_RE.test(cleaned)) return "accept";
  return "ambiguous";
}

/** Compare two artifact version labels (e.g. `v2` vs `v1`). Returns 1, -1, 0, or null. */
export function compareArtifactVersions(a?: string, b?: string): number | null {
  const left = a?.trim();
  const right = b?.trim();
  if (!left || !right) return null;
  if (left === right) return 0;
  const mA = /^v?(\d+(?:\.\d+)*)$/i.exec(left);
  const mB = /^v?(\d+(?:\.\d+)*)$/i.exec(right);
  if (!mA || !mB) return null;
  const pA = mA[1].split(".").map(Number);
  const pB = mB[1].split(".").map(Number);
  const len = Math.max(pA.length, pB.length);
  for (let i = 0; i < len; i++) {
    const x = pA[i] ?? 0;
    const y = pB[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function bulletTitleMatches(line: string, itemTitle: string): boolean {
  return (
    Boolean(itemTitle) &&
    [
      `定了 ${itemTitle} →`,
      `验收通过 ${itemTitle} →`,
      `验收退回 ${itemTitle} →`,
      `- ${itemTitle}：定了 `,
      `- ${itemTitle}：验收通过 `,
      `- ${itemTitle}：验收退回 `,
    ].some((p) => line.includes(p))
  );
}

export interface BulletMatchOptions {
  expectedVerbatim?: string;
  allowUntagged?: boolean;
}

export function matchesDecisionBullet(
  line: string,
  decisionId: string,
  itemTitle: string,
  opts?: BulletMatchOptions,
): boolean {
  const tagMatch = /\[decisionId:([^\]]+)\]/.exec(line);
  if (tagMatch) {
    const tagId = tagMatch[1]!;
    if (tagId === decisionId) return true;
    if (tagId.length === 8 && decisionId.length > 8 && decisionId.startsWith(tagId)) {
      return bulletTitleMatches(line, itemTitle);
    }
    return false;
  }
  if (opts?.allowUntagged === false) return false;
  if (!bulletTitleMatches(line, itemTitle)) return false;
  if (opts?.expectedVerbatim?.trim()) {
    const v = opts.expectedVerbatim.trim();
    if (!line.includes(`→ ${v}`) && !line.includes(`定了 ${v}`) && !line.includes(`验收通过 ${v}`) && !line.includes(`验收退回 ${v}`)) {
      return false;
    }
  }
  return true;
}

/** Locate a decision bullet with two-pass precedence: exact `[decisionId:<fullId>]` first, legacy fallback second. */
export function findDecisionBulletIndex(
  lines: string[],
  decisionId: string,
  itemTitle: string,
  opts?: BulletMatchOptions,
): number {
  const exactIdx = lines.findIndex((line) => /^\s*-\s+/.test(line) && line.includes(`[decisionId:${decisionId}]`));
  if (exactIdx >= 0) return exactIdx;
  return lines.findIndex((line) => /^\s*-\s+/.test(line) && matchesDecisionBullet(line, decisionId, itemTitle, opts));
}

export function removeBulletFromLines(
  lines: string[],
  decisionId: string,
  itemTitle: string,
  opts?: BulletMatchOptions,
): { changed: boolean; exactMatched?: boolean; extractedTitle?: string } {
  const idx = findDecisionBulletIndex(lines, decisionId, itemTitle, opts);
  if (idx < 0) return { changed: false };
  const rawLine = lines[idx]!;
  const line = rawLine.trim();
  const exactTag = `[decisionId:${decisionId}]`;
  const exactMatched = line.includes(exactTag);
  const mergedMatch = /^(\s*-\s*合并记录[：:]\s*)(.*)$/.exec(rawLine);
  if (mergedMatch && exactMatched) {
    const prefix = mergedMatch[1]!;
    const entries = mergedMatch[2]!
      .split(/(?<=\[decisionId:[^\]]+\])\s*；\s*/)
      .map((s) => s.trim().replace(/^(?:合并记录[：:]\s*)+/, ""))
      .filter(Boolean);
    const removedEntry = entries.find((e) => e.includes(exactTag)) ?? "";
    const remaining = entries.filter((e) => !e.includes(exactTag));
    const extractedTitle = (
      /^(?:\d{2}-\d{2}：)?(?:定了|验收通过|验收退回)\s+(.+?)\s+→/.exec(removedEntry)?.[1] ??
      /^(.+?)：(?:定了|验收通过|验收退回)\s+/.exec(removedEntry)?.[1]
    )
      ?.replace(/^(?:合并记录[：:]\s*)+/, "")
      .trim();
    if (remaining.length > 0) {
      lines[idx] = `${prefix}${remaining.join("；")}`;
    } else {
      lines.splice(idx, 1);
    }
    return { changed: true, exactMatched: true, extractedTitle };
  }
  const extractedTitle = (
    /^-\s+\d{2}-\d{2}：(?:定了|验收通过|验收退回)\s+(.+?)\s+→/.exec(line)?.[1] ??
    /^-\s+(.+?)：(?:定了|验收通过|验收退回)\s+/.exec(line)?.[1]
  )?.trim();
  lines.splice(idx, 1);
  return { changed: true, exactMatched, extractedTitle };
}

/** Strip answered sub-question clause(s) from a combined `总览.md` clause while preserving remaining sub-questions. */
export function stripSubQuestionClause(slotText: string, clauses: string[]): string | null {
  let text = cleanDecisionClause(slotText);
  for (const rawClause of clauses) {
    const clause = cleanDecisionClause(rawClause);
    if (!clause || !text) continue;
    if (canonicalDecisionText(text) === canonicalDecisionText(clause)) return null;
    const idx = text.indexOf(clause);
    if (idx < 0) continue;
    const before = text.slice(0, idx);
    const after = text.slice(idx + clause.length);
    if (!before.trim()) text = after.replace(CONJUNCTION_LEADING_RE, "").trim();
    else if (!after.trim()) text = before.replace(CONJUNCTION_TRAILING_RE, "").trim();
    else {
      const left = before.replace(CONJUNCTION_TRAILING_RE, "").trim();
      const right = after.replace(CONJUNCTION_LEADING_RE, "").trim();
      text = left && right ? `${left}、${right}` : (left || right);
    }
  }
  text = text.replace(CONJUNCTION_LEADING_RE, "").replace(CONJUNCTION_TRAILING_RE, "").trim();
  return cleanDecisionClause(text) || null;
}

/** Split compound overview clause on conjunctions when multiple sub-clauses are joined. */
export function splitCompoundOverviewClauses(slotText: string): string[] {
  const clean = cleanDecisionClause(slotText);
  const parts = clean
    .split(/\s*(?:以及|并且|还有|与|和|及|、)\s*/)
    .map((p) => cleanDecisionClause(p))
    .filter(Boolean);
  if (parts.length < 2) return [];
  if (parts.some((p) => p.length < 2 || /^(?:是否|能否|可否|要不要|怎么|如何)$/.test(p))) return [];
  return parts;
}

function extractClauseTokens(clause: string): string[] {
  const norm = canonicalDecisionText(clause);
  const tokens = new Set<string>();
  for (let i = 0; i <= norm.length - 2; i++) {
    const bigram = norm.slice(i, i + 2);
    if (!CLAUSE_STOPWORDS.has(bigram)) tokens.add(bigram);
  }
  for (const m of norm.matchAll(/[a-z0-9]{2,}/g)) tokens.add(m[0]);
  return Array.from(tokens);
}

/** Three-state overview scope resolver (`all` | `partial` | `unknown`), never guessing complements. */
export function resolveOverviewClauseScope(
  candidateClauses: string[],
  answerText: string,
  slotText?: string,
): OverviewScopeResolution {
  const clauses = candidateClauses.map(cleanDecisionClause).filter(Boolean);
  const trimmed = answerText.trim();
  if (!trimmed) return { mode: "unknown", clauses };
  if (clauses.length <= 1) {
    if (isDeferralOnlyAnswer(trimmed)) {
      const fallbackClauses = clauses.length > 0 ? clauses : (slotText ? [cleanDecisionClause(slotText)].filter(Boolean) : []);
      return { mode: "unknown", clauses: fallbackClauses, deferredOnly: true };
    }
    return { mode: "all" };
  }

  const tokensByClause = clauses.map((c) => extractClauseTokens(c));
  const freq = new Map<string, number>();
  for (const toks of tokensByClause) {
    for (const t of toks) freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  const matchers = clauses.map((clause, idx) => {
    const cNorm = canonicalDecisionText(clause);
    const toks = tokensByClause[idx]!;
    const distinctive = toks.filter((t) => (freq.get(t) ?? 0) === 1);
    const distinctiveSubjects = distinctive.filter((t) => !GENERIC_CLAUSE_ATTRS.has(t));
    const keyTokens = distinctiveSubjects.length > 0 ? distinctiveSubjects : distinctive.length > 0 ? distinctive : toks;
    const requireAll = distinctiveSubjects.length === 0 && distinctive.length === 0;
    const matchesIn = (normText: string): boolean => {
      if (cNorm && normText.includes(cNorm)) return true;
      if (keyTokens.length === 0) return false;
      return requireAll ? keyTokens.every((t) => normText.includes(t)) : keyTokens.some((t) => normText.includes(t));
    };
    const spanNeedles = Array.from(new Set([cNorm, ...keyTokens, ...toks.filter((t) => !GENERIC_CLAUSE_ATTRS.has(t))])).filter(Boolean);
    return { clause, idx, matchesIn, spanNeedles };
  });

  const segments = trimmed.split(/[，,；;。.！!\n]+/).map((s) => s.trim()).filter(Boolean);
  const affirmativeParts: string[] = [];
  const deferredClauseIdx = new Set<number>();
  let hasDeferral = false;

  for (const seg of segments) {
    if (!OVERVIEW_DEFERRAL_RE.test(seg)) {
      affirmativeParts.push(seg);
      continue;
    }
    hasDeferral = true;
    const segNorm = canonicalDecisionText(seg);
    const mentioned = matchers.filter((m) => m.matchesIn(segNorm));
    if (mentioned.length <= 1 || OVERVIEW_ALL_CLAUSES_RE.test(seg)) {
      for (const m of mentioned) deferredClauseIdx.add(m.idx);
      continue;
    }
    // Unpunctuated multi-clause segment (e.g. "先内测推送另议"): locate and strip deferred clause spans.
    const occs: Array<{ idx: number; start: number; end: number }> = [];
    for (const m of mentioned) {
      for (const needle of m.spanNeedles) {
        let pos = 0;
        while ((pos = segNorm.indexOf(needle, pos)) >= 0) {
          occs.push({ idx: m.idx, start: pos, end: pos + needle.length });
          pos += 1;
        }
      }
    }
    const stripSpans: Array<[number, number]> = [];
    const deferRe = new RegExp(`${OVERVIEW_DEFERRAL_RE.source}(?:决定|授权|处理|定)?`, "g");
    for (const dm of segNorm.matchAll(deferRe)) {
      const dStart = dm.index ?? 0;
      const dEnd = dStart + dm[0].length;
      const isPrefixVerb = /^(?:暂不|先不|先别|暂别|暂缓)(?:决定|授权|处理|定)$/.test(dm[0]);
      const rightOcc = occs
        .filter((o) => o.start >= dEnd && o.start <= dEnd + 2)
        .sort((a, b) => a.start - b.start)[0];
      const leftOcc = occs
        .filter((o) => o.end <= dStart && dStart - o.end <= 4)
        .sort((a, b) => b.end - a.end)[0];
      if ((isPrefixVerb && rightOcc) || (!leftOcc && rightOcc)) {
        const target = rightOcc!;
        deferredClauseIdx.add(target.idx);
        const otherAfter = occs.filter((o) => o.idx !== target.idx && o.start > target.start).map((o) => o.start);
        const bound = otherAfter.length > 0 ? Math.min(...otherAfter) : segNorm.length;
        const maxEnd = Math.max(...occs.filter((o) => o.idx === target.idx && o.start >= dEnd && o.end <= bound).map((o) => o.end));
        stripSpans.push([dStart, maxEnd]);
      } else if (leftOcc) {
        deferredClauseIdx.add(leftOcc.idx);
        const otherBefore = occs.filter((o) => o.idx !== leftOcc.idx && o.end <= leftOcc.start);
        const lastOtherEnd = otherBefore.length > 0 ? Math.max(...otherBefore.map((o) => o.end)) : 0;
        let minStart = Math.min(...occs.filter((o) => o.idx === leftOcc.idx && o.start >= lastOtherEnd && o.end <= dStart).map((o) => o.start));
        if (otherBefore.length > 0) {
          const between = segNorm.slice(lastOtherEnd, minStart);
          const firstOtherStart = Math.min(...otherBefore.map((o) => o.start));
          if (firstOtherStart === 0 && /^(?:以及|并且|还有|与|和|及|跟)+$/.test(between)) {
            for (const o of otherBefore) deferredClauseIdx.add(o.idx);
            minStart = 0;
          }
        }
        stripSpans.push([minStart, dEnd]);
      }
    }
    if (stripSpans.length > 0) {
      const chars = segNorm.split("");
      for (const [s, e] of stripSpans) {
        for (let i = s; i < e && i < chars.length; i++) chars[i] = "";
      }
      const remainder = chars.join("").trim();
      if (remainder && !OVERVIEW_DEFERRAL_RE.test(remainder)) affirmativeParts.push(remainder);
    }
  }

  if (affirmativeParts.length === 0 && hasDeferral) {
    return { mode: "unknown", clauses, deferredOnly: true };
  }
  if (!hasDeferral && affirmativeParts.some((s) => OVERVIEW_ALL_CLAUSES_RE.test(s))) {
    return { mode: "all" };
  }

  const affNorm = canonicalDecisionText(affirmativeParts.join(""));
  const matched = matchers.filter((m) => !deferredClauseIdx.has(m.idx) && m.matchesIn(affNorm)).map((m) => m.clause);

  if (matched.length === clauses.length) return { mode: "all" };
  if (matched.length >= 1) {
    const remainingText = stripSubQuestionClause(slotText ?? clauses.join("与"), matched);
    return remainingText
      ? { mode: "partial", answeredClauses: matched, remainingText }
      : { mode: "all" };
  }
  return { mode: "unknown", clauses };
}

function buildQuestionAnswerPayload(pq: P.PendingQuestionCard, decision: string, userVerbatim?: string): P.AnswerQuestionRequest {
  const q = pq.questions[0];
  const answerText = (userVerbatim?.trim() || decision).trim();
  const matchedOpt = q.options.find((opt) => opt.label.trim() === answerText || opt.label.trim() === decision.trim());
  return {
    toolCallId: pq.toolCallId,
    answers: [{ questionId: q.id, selectedOptions: matchedOpt ? [matchedOpt.label] : [], ...(!matchedOpt ? { customText: answerText } : {}) }],
    creationSource: "user",
    createdBy: "decision_delivery",
  };
}

function pickOneTimeApprovalOption(approval: P.PendingApproval, resolution?: "confirmed" | "rejected"): P.ApprovalOption | undefined {
  if (resolution === "rejected") {
    return (
      approval.options.find((o) => o.kind === "reject_once") ??
      approval.options.find((o) => o.kind.includes("reject") && !o.kind.includes("always"))
    );
  }
  if (resolution === "confirmed") {
    return approval.options.find((o) => o.kind === "allow_once");
  }
  return undefined;
}

function hasItemInList(items: P.TranscriptItem[] | undefined, itemId: string): boolean {
  if (!items || items.length === 0) return false;
  return items.some((it) => it.itemId === itemId || (it.type === "tool_call" && it.toolCallId === itemId));
}

function hasVerifiedQuestionAnchor(
  items: P.TranscriptItem[] | undefined,
  pq: P.PendingQuestionCard,
  sourceItemId?: string,
): boolean {
  if (!sourceItemId || !items || items.length === 0) return false;
  const anchorIdx = items.findIndex((it) => it.itemId === sourceItemId || (it.type === "tool_call" && it.toolCallId === sourceItemId));
  if (anchorIdx < 0) return false;
  const anchorItem = items[anchorIdx]!;
  if (items.slice(anchorIdx + 1).some((it) => it.type === "user" || it.type === "approval")) return false;
  return anchorItem.type === "tool_call" && anchorItem.toolCallId === pq.toolCallId;
}

function hasTurnProgressedAfterAnchor(items: P.TranscriptItem[] | undefined, sourceItemId?: string): boolean {
  if (!sourceItemId || !items || items.length === 0) return false;
  const anchorIdx = items.findIndex((it) => it.itemId === sourceItemId || (it.type === "tool_call" && it.toolCallId === sourceItemId));
  if (anchorIdx < 0) return true;
  return items.slice(anchorIdx + 1).some((it) => it.type === "user" || it.type === "approval");
}

function matchesQuestionIdentity(
  pq: P.PendingQuestionCard,
  effectiveToolCallId?: string,
  sourceItemId?: string,
  items?: P.TranscriptItem[],
): boolean {
  if (effectiveToolCallId) return pq.toolCallId === effectiveToolCallId;
  if (!sourceItemId) return false;
  if (pq.toolCallId === sourceItemId) return true;
  return hasVerifiedQuestionAnchor(items, pq, sourceItemId);
}

async function deliverToCheckedThread(
  targetNodeId: string,
  targetThreadId: string,
  input: z.infer<typeof P.MorningDecideRequest>,
  isApprovalDecision: boolean,
  effectiveResolution: "confirmed" | "rejected" | undefined,
  guards: { effectiveToolCallId?: string; effectiveApprovalId?: string; sourceItemId?: string },
  ops: {
    archived: boolean;
    pq: P.PendingQuestionCard | null | undefined;
    approvals: P.PendingApproval[];
    items?: P.TranscriptItem[];
    answerQuestion: (payload: P.AnswerQuestionRequest) => Promise<unknown>;
    resolveApproval: (approvalId: string, payload: P.ResolveApprovalRequest) => Promise<unknown>;
  },
): Promise<P.MorningThreadDeliveryReceipt> {
  if (ops.archived) return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "archived" };
  if (hasTurnProgressedAfterAnchor(ops.items, guards.sourceItemId)) {
    return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };
  }
  if (isApprovalDecision) {
    if (!effectiveResolution || !guards.effectiveApprovalId) {
      return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };
    }
    const approvals = ops.approvals.filter((a) => a.approvalId === guards.effectiveApprovalId);
    if (approvals.length === 1) {
      const option = pickOneTimeApprovalOption(approvals[0]!, effectiveResolution);
      if (option) {
        await ops.resolveApproval(approvals[0]!.approvalId, { optionId: option.optionId });
        return { attempted: true, delivered: true, deliveryKind: "approval_resolution", nodeId: targetNodeId, threadId: targetThreadId };
      }
      if (effectiveResolution === "rejected") {
        await ops.resolveApproval(approvals[0]!.approvalId, { cancelled: true });
        return { attempted: true, delivered: true, deliveryKind: "approval_resolution", nodeId: targetNodeId, threadId: targetThreadId };
      }
    }
    return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };
  }

  const pq = ops.pq;
  if (
    pq &&
    (!pq.status || pq.status === "pending") &&
    pq.questions.length === 1 &&
    matchesQuestionIdentity(pq, guards.effectiveToolCallId, guards.sourceItemId, ops.items)
  ) {
    await ops.answerQuestion(buildQuestionAnswerPayload(pq, input.decision, input.userVerbatim));
    return { attempted: true, delivered: true, deliveryKind: "question_answer", nodeId: targetNodeId, threadId: targetThreadId };
  }
  return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };
}

/**
 * Safely auto-deliver a decision to the original conversation ONLY when it is unarchived,
 * online, and actively waiting on a matching single-question card or verified one-time approval.
 */
export async function deliverDecisionToWaitingThread(
  ctx: DecisionDeliveryContext,
  input: z.infer<typeof P.MorningDecideRequest>,
  receipt: P.MorningDecisionReceipt,
  hints?: DecisionDeliveryHints,
): Promise<P.MorningThreadDeliveryReceipt> {
  if (receipt.status === "deferred" || input.resolution === "deferred" || hints?.effectiveResolution === "deferred") {
    return { attempted: false, delivered: false, skippedReason: "not_waiting" };
  }
  const isApprovalDecision = hints
    ? hints.decisionKind === "authorize_once" || hints.isAuthorizeOnce === true
    : input.kind === "authorize_once" && receipt.status === "authorized_once" && Boolean(input.targetApprovalId ?? receipt.sourceApprovalId);
  const identity = resolveAuthoritativeTargetIdentity({
    input,
    matchedCompanion: hints?.matchedCompanion,
    existingReceipt: receipt,
    isAuthorizeOnce: isApprovalDecision,
  });
  const targetThreadId = identity.sourceThreadId;
  const targetNodeId = identity.sourceNodeId ?? ctx.machine.machineId;
  if (!targetThreadId) return { attempted: false, delivered: false, skippedReason: "no_thread" };
  if (input.kind === "revoke") return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };

  const guards = {
    effectiveToolCallId: identity.targetToolCallId ?? hints?.targetToolCallId,
    effectiveApprovalId: identity.targetApprovalId ?? hints?.targetApprovalId,
    sourceItemId: identity.sourceItemId ?? hints?.sourceItemId,
  };
  const directFree = !hints && isApprovalDecision ? classifyAuthorizeOnceFreeText(input.decision) : undefined;
  const rawResolution = !isApprovalDecision
    ? undefined
    : hints
      ? hints.effectiveResolution
      : input.resolution ?? receipt.resolution ?? (directFree && directFree !== "deferred" ? directFree : undefined);
  const effectiveResolution: "confirmed" | "rejected" | undefined =
    rawResolution === "confirmed" || rawResolution === "rejected" ? rawResolution : undefined;

  if (targetNodeId !== ctx.machine.machineId) {
    const configs = ctx.nodeConfigs();
    const nodeCfg = configs.find((n) => n.nodeId === targetNodeId);
    if (!nodeCfg) return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "offline" };
    let isOnline = false;
    try {
      const statusRes = await ctx.nodeStatus(configs);
      const entry = statusRes.nodes.find((n) => n.nodeId === targetNodeId);
      isOnline = Boolean(entry && (entry.online === true || entry.status === "online"));
    } catch (err) {
      console.warn("[decisionCoordinator] 远端节点状态检查失败:", targetNodeId, err);
    }
    if (!isOnline) return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "offline" };
    try {
      const client = new RemoteKernelClient(nodeCfg.baseUrl, { token: nodeCfg.token });
      const detail = await client.getThreadDetail(targetThreadId, undefined, { tail: 50 });
      let items = detail.items;
      if (guards.sourceItemId && detail.hasMoreBefore === true && !hasItemInList(items, guards.sourceItemId)) {
        const anchored = await client.getThreadDetail(targetThreadId, undefined, { itemId: guards.sourceItemId, around: 5 });
        if (anchored.anchorPresent !== false && hasItemInList(anchored.items, guards.sourceItemId)) {
          const seen = new Set(anchored.items.map((it) => it.itemId));
          items = [...anchored.items, ...detail.items.filter((it) => !seen.has(it.itemId))];
        }
      }
      return await deliverToCheckedThread(targetNodeId, targetThreadId, input, isApprovalDecision, effectiveResolution, guards, {
        archived: detail.thread.archived,
        pq: detail.pendingQuestion,
        approvals: detail.pendingApprovals,
        items,
        answerQuestion: (payload) => client.answerQuestion(targetThreadId, payload),
        resolveApproval: (approvalId, payload) => client.resolveApproval(targetThreadId, approvalId, payload),
      });
    } catch (err) {
      if (err instanceof RemoteHttpError && err.status === 404) {
        return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "no_thread" };
      }
      console.warn("[decisionCoordinator] 远端原对话投递失败:", targetNodeId, targetThreadId, err);
      return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "offline" };
    }
  }

  let thread: P.ThreadRecord;
  try {
    thread = ctx.db.thread(targetThreadId);
  } catch (err) {
    console.warn("[decisionCoordinator] 本地原对话不存在:", targetThreadId, err);
    return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "no_thread" };
  }
  let localItems: P.TranscriptItem[] = [];
  try {
    localItems = ctx.store?.read(targetThreadId) ?? [];
  } catch (err) {
    console.warn("[decisionCoordinator] 读取本地转录失败，已忽略:", targetThreadId, err);
  }
  try {
    return await deliverToCheckedThread(targetNodeId, targetThreadId, input, isApprovalDecision, effectiveResolution, guards, {
      archived: thread.archived,
      pq: ctx.engine.pendingQuestion(targetThreadId),
      approvals: ctx.engine.pending(targetThreadId),
      items: localItems,
      answerQuestion: (payload) => ctx.engine.answerQuestion(targetThreadId, payload),
      resolveApproval: (approvalId, payload) => Promise.resolve(ctx.engine.resolve(targetThreadId, approvalId, payload)),
    });
  } catch (err) {
    console.warn("[decisionCoordinator] 本地原对话自动投递失败:", targetThreadId, err);
    return { attempted: true, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "not_waiting" };
  }
}
