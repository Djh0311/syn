import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { checkSecrets } from "../../shared/redaction";
import { RemoteHttpError, RemoteKernelClient } from "../../shared/remoteClient";
import { isLocalNodeRef, resolvePeerNodeByIdentity } from "../../shared/nodeIdentity";
import { httpError } from "../db";
import { effectiveThreadCwd } from "../gitWorktree";
import { artifactIdentityConflicts, type ArtifactBinding } from "./artifactDecisionReceipts";

const CONJUNCTION_LEADING_RE = /^(?:\s*(?:以及|并且|还有|与|和|及|[、,，/／+＋&])\s*)+/;
const CONJUNCTION_TRAILING_RE = /(?:\s*(?:以及|并且|还有|与|和|及|[、,，/／+＋&])\s*)+$/;
const EXPLICIT_REJECT_LITERAL_RE =
  /^(?:no|reject|deny|cancel|refuse|拒绝|驳回|否决|不同意|不批准|不授权|取消授权)$/i;
const REJECT_OPTION_ID_RE = /(?:^|[-_])(?:reject|deny|cancel|refuse|no)(?:$|[-_])/i;
const APPROVAL_ITEM_PREFIX = "approval:";
const APPROVAL_ITEM_SEP = "@@approval:";

const OVERVIEW_DEFERRAL_RE =
  /(?:暂不|先不|先别|暂别|暂缓|另议|待定|稍后|晚点|以后再定|再议|再看|再定|再决定|再说|再想想|再考虑|还没想好|没想好|搁置|等我|等.+?(?:再|后|确认|通知|给|出|完|看|说|回复|通过|明确)|待.+?(?:确认|提供|给出|补充|完成|明确)|先问|先聊聊|暂未定|还没定|还没确定|没确定|未确定|没定|未定|先不定|暂不定|先等等|等一等|另外.*没|其余.*没|剩下.*没|其[他它].*没)/;
export const PARTIAL_SCOPE_QUALIFIER_RE =
  /(?:只确认|仅确认|先确认|只定|仅定|没定|未定|暂未定|还没定|还没确定|未确定|没确定|先不定|暂不定|待定|再定|再想想|再考虑|其余不变|剩下.*(?:再定|没|未)|另外.*(?:再说|没|未)|其余.*(?:再说|再定|没|未)|其[他它].*(?:再说|再定|没|未))/;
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
    nodes: Array<{ nodeId: string; machineId?: string | null; online?: boolean; status?: string; authorized?: boolean | null }>;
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
  threadId?: string;
  artifactRelPath?: string;
}) => string | undefined;

/** Resolve candidate local roots for an artifact (active thread worktree first, then project main cwd). */
export function resolveArtifactWorkspaceRoots(
  projectCwd: string,
  worktree?: Parameters<typeof effectiveThreadCwd>[1],
): string[] {
  const roots: string[] = [];
  if (worktree) {
    const wtCwd = effectiveThreadCwd(projectCwd, worktree);
    if (wtCwd && !roots.includes(wtCwd)) roots.push(wtCwd);
  }
  if (projectCwd && !roots.includes(projectCwd)) roots.push(projectCwd);
  return roots;
}

const ARTIFACT_STALE_MSG =
  "检测到当前工作区文件已在本次晨报定稿后更新，预览打开的是最新文件，旧版无法直接记为验收通过";
const ARTIFACT_UNKNOWN_MSG =
  "成品文件无法核验（缺失、不可读或缺少核验基线），禁止静默放行";

/** Detect whether a local workspace artifact file was overwritten or cannot be verified after morning finalization. */
export function detectArtifactMutation(params: {
  artifactRelPath?: string;
  artifactVersion?: string;
  artifactSha256?: string;
  artifactMtimeMs?: number;
  finalizedAt?: string;
  projectId?: string;
  projectName?: string;
  nodeId?: string;
  threadId?: string;
  resolveWorkspaceDir?: ProjectWorkspaceResolver;
}): P.MorningArtifactMutation {
  const rel = params.artifactRelPath?.trim();
  if (!rel || !params.resolveWorkspaceDir) return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG };
  const cwd = params.resolveWorkspaceDir({
    projectId: params.projectId, projectName: params.projectName,
    nodeId: params.nodeId, threadId: params.threadId, artifactRelPath: rel,
  });
  if (!cwd) return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG };
  const normCwd = path.resolve(cwd);
  const absPath = path.resolve(normCwd, rel);
  if (absPath !== normCwd && !absPath.startsWith(normCwd + path.sep)) {
    return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG };
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(absPath); }
  catch { return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG }; }
  if (!stat.isFile()) return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG };

  const expectedSha = params.artifactSha256?.trim();
  if (expectedSha) {
    try {
      const currentSha256 = createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
      if (currentSha256.toLowerCase() !== expectedSha.toLowerCase()) {
        return { mutated: true, status: "changed", reason: ARTIFACT_STALE_MSG, currentSha256, currentMtimeMs: stat.mtimeMs };
      }
      return { mutated: false, status: "verified", currentSha256, currentMtimeMs: stat.mtimeMs };
    } catch {
      return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG, currentMtimeMs: stat.mtimeMs };
    }
  }
  try {
    const fd = fs.openSync(absPath, "r");
    fs.closeSync(fd);
  } catch {
    return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG, currentMtimeMs: stat.mtimeMs };
  }
  const ver = params.artifactVersion?.trim().toLowerCase();
  const base = path.posix.basename(rel.replace(/\\/g, "/")).toLowerCase();
  const locksVer = Boolean(ver && (base.includes(ver) || (/^v\d+/.test(ver) && base.includes(ver.split(".")[0]!))));
  if (typeof params.artifactMtimeMs === "number" && Number.isFinite(params.artifactMtimeMs)) {
    if (stat.mtimeMs > params.artifactMtimeMs + 50) {
      return { mutated: true, status: "changed", reason: ARTIFACT_STALE_MSG, currentMtimeMs: stat.mtimeMs };
    }
    return { mutated: false, status: "verified", currentMtimeMs: stat.mtimeMs };
  }
  if (params.finalizedAt) {
    const finalizedMs = Date.parse(params.finalizedAt);
    if (Number.isFinite(finalizedMs)) {
      if (stat.mtimeMs > finalizedMs + 2000) {
        return { mutated: true, status: "changed", reason: ARTIFACT_STALE_MSG, currentMtimeMs: stat.mtimeMs };
      }
      if (ver) return { mutated: false, status: "verified", currentMtimeMs: stat.mtimeMs };
    }
  }
  if (locksVer) return { mutated: false, status: "verified", currentMtimeMs: stat.mtimeMs };
  return { mutated: false, status: "unknown", reason: ARTIFACT_UNKNOWN_MSG, currentMtimeMs: stat.mtimeMs };
}

/** Fail-closed gate for accepting an artifact: requires owner confirmation and verified workspace file state. */
export function assertArtifactAcceptanceAllowed(params: Parameters<typeof detectArtifactMutation>[0] & {
  callerCanAuthorize?: boolean;
}): void {
  if (params.callerCanAuthorize !== undefined && params.callerCanAuthorize !== true) {
    throw httpError(403, "成品验收通过仅限本人在桌面端确认");
  }
  if (!params.resolveWorkspaceDir) return;
  const mutation = detectArtifactMutation(params);
  if (mutation.status !== "verified") {
    throw httpError(
      409,
      mutation.reason ?? (mutation.status === "changed" ? ARTIFACT_STALE_MSG : ARTIFACT_UNKNOWN_MSG),
      {
        code: mutation.status === "changed" ? "ARTIFACT_MUTATED" : "ARTIFACT_UNVERIFIED",
        verificationStatus: mutation.status,
      },
    );
  }
}

/** Exact literal check for explicit rejection labels/tokens (no fuzzy Chinese free-text guessing). */
export function isExplicitRejectionText(text: string): boolean {
  const trimmed = text.trim().replace(/[。.！!]+$/, "").trim();
  return Boolean(trimmed) && EXPLICIT_REJECT_LITERAL_RE.test(trimmed);
}

export const MORNING_REWORK_RE =
  /(?:重做|退回|打回|不行|不要这样|改成|重写|还要改|太差|不对|改一下|返工|重新|不同意|不批准|不允许|不放行|不要放行|禁止放行|严禁放行|不得放行|不能放行|别放行|先不放行|暂不放行|不要批准|禁止批准|严禁批准|不得批准|不能批准|别批准|先不批准|暂不批准|不要同意|禁止同意|不得同意|不能同意|别同意|先不同意|暂不同意|不要允许|禁止允许|别允许|不要授权|禁止授权|不授权|别授权|驳回|否决|拒绝|不通过|未通过|没通过|通不过|不过关|(?:^|(?<![，,；;。.！!\n]))不过(?=$|[。.！!；;，,]|关)|\b(?:reject|deny|decline)\b)/i;
export const MORNING_ACKNOWLEDGE_RE =
  /(?:知道了|不用提醒|以后别提|忽略|已处理|我已处理|已经处理|已手动处理|已看|仅记档|记一下就行|不用动|停掉提醒|停止提醒|不再提醒|已在.*点同意|已点同意|我已.*同意|记账收口|记档收口|已办完|已经办完|已退款|纯知悉)/;

const CONDITIONAL_FUTURE_REWORK_CLAUSE_RE = /(?:如果|若|后续|细节|之后|后面)有(?:细节)?问题再/;
export function hasImmediateReworkIntent(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || !MORNING_REWORK_RE.test(cleaned)) return false;
  return cleaned.split(/[，,。；;！!\n]+/).map((s) => s.trim()).filter(Boolean).some((c) => MORNING_REWORK_RE.test(c) && !CONDITIONAL_FUTURE_REWORK_CLAUSE_RE.test(c));
}
export function isDeferralOnlyAnswer(answerText: string): boolean {
  const segments = answerText.trim().split(/[，,；;。.！!\n]+/).map((s) => s.trim()).filter(Boolean);
  return segments.length > 0 && segments.every((seg) => OVERVIEW_DEFERRAL_RE.test(seg));
}
export function classifyAuthorizeOnceFreeText(text: string): "confirmed" | "rejected" | "deferred" {
  return isUnambiguousAuthorizeOnceRejection(text) ? "rejected" : "deferred";
}
export function classifyAuthorizeOnceOption(opt: Pick<P.MorningDecisionOption, "optionId" | "label" | "decisionText" | "resolution">): "confirmed" | "rejected" | "deferred" {
  if (opt.resolution === "deferred") return "deferred";
  if (opt.resolution === "rejected") return "rejected";
  const looksReject = REJECT_OPTION_ID_RE.test(opt.optionId) || isExplicitRejectionText(opt.label) || isExplicitRejectionText(opt.decisionText);
  if (opt.resolution === "confirmed") {
    if (looksReject) throw httpError(400, "授权选项 resolution 与拒绝标识冲突");
    return "confirmed";
  }
  return looksReject ? "rejected" : "deferred";
}
export function classifyArtifactVerdict(text: string): "accept" | "reject" | "ambiguous" {
  return isExplicitRejectionText(text) ? "reject" : "ambiguous";
}

const POSITIVE_COLLOQUIAL_PHRASE_RE =
  /(?<!(?:不是|不太|不算|不怎么|不够|没那么|并不))(?:没问题|没什么问题|没啥问题|没毛病|没有问题|没有毛病|挺不错|很不错|蛮不错|还不错|不错|特别好|非常好|挺好|很好|蛮好|极好|全都可以|都可以|全都能|都能|挺棒|很棒|没意见|没有意见|不赖)/g;
const ARTIFACT_FREE_TEXT_WAIT_OR_NEG_RE =
  /(?:先放放|先等等|过几天再说|暂缓|先不管|跳过|回头再看|延后|先搁置|缓一缓|改天再看|以后再说|晚点|先核对|先看|抽看|再验收|待定|回头|暂不|先不|先不做|等我|稍后|再说|先检查|待看|待验|尚未|还未|还没|还没有|并未|还没法|不能|不可|不可以|无法|不要|不用|不得|不准|禁止|严禁|先别|别发|不要发|不能发|不可发|别动|别做|别上|别推|别用|勿|莫|不行|不通过|未通过|没通过|通不过|不过关|未验收|没验收|不验收|未签收|没签收|不签收|不定稿|未定稿|没定稿|不放行|未放行|没放行|有问题|不好|不太|不怎么|不算|不够|不了|不满意|不合适|不妥|不完整|不清晰|不准确|重写|返工|打回|退回|重做|[?？]|(?:吗|呢|么|是否|是不是|要不要|能不能|可不可以|行不行)(?:$|[，,。！!？?\s]))/;
const AUTHORIZE_EXPLICIT_NEG_RE =
  /(?:(?:没|没有|未|并未|不|别|不要|勿|莫)[\u4e00-\u9fa5]{0,4}(?:同意|批准|允许|放行|通过|确认|授权|执行|签收)|不要|不用|不得|不能|不准|不可|不可以|禁止|严禁|阻止|先不|暂不|先不做|先别|别发|别做|别动|勿|莫|尚未|还未|还没|并未|不行|有问题|不好|不太|不够|返工|重写|打回|退回|驳回|否决|拒绝)/;
const AUTH_ONCE_QUALIFIER_RE =
  /[?？。；;！!\n，,]|撤|收回|作废|反悔|算了|等|若|如果|假如|假设|要是|除非|前提|条件|只要|只有|才|再|先|须|需|经|签字|审核|审批中|复核|核完|核对|生效|为准|的话|怎样|怎么|如何|什么|为何|为什么|哪里|哪个|有何|影响|取决于|视.*而定|看情况|预算|(?:本次|这次|此次)只|只看|只查|仅看|仅查|吗|呢|么|是否|是不是|要不要|能不能|可不可以|行不行|但是|但|可是|然而|除了|延期|延迟|暂缓|推迟|延后|定时|改天|另行|稍后|晚点|之后|以后|小时|分钟|次日|明天|后天|下周|下月|周[一二三四五六日天]|凌晨|晚上|上午|下午|听.*(?:通知|命令)|看.*消息|改为|跳过|搁置|放弃|暂停|说过|讲过|提过|之前|刚才|刚刚|曾经|上次|已经|已点|已在|别人|他|她|谁|还在|正在|尚未|仍|(?:同意|批准|授权|放行)(?:书|函|单据|协议|模板|文件)|待|直到|直至|在.{1,10}(?:后|前|中|时)|后(?:推送|执行|放行|发送|发|生效)/;
const AUTH_ONCE_APPROVAL_NEG_RE = /没|未|不|别|勿|莫|无|否|非|禁|止|拒|驳|退|打回|重做|返工|取消|停止|中止|终止/;
const AUTH_ONCE_APPROVAL_RE = /^(?:(?:我|本人)?(?:仅限?本次|仅允许本次|本次|这次|此次)?(?:准予|确认)?(?:同意|批准|允许|放行|授权)(?:放行|批准|允许|授权|执行|一次|本次|这次|此次){0,2}|(?:我|本人)?(?:准予|确认)?(?:仅)?(?:同意|批准|允许|放行|授权)(?:仅限?)?(?:本次|这次|此次)[\u4e00-\u9fa5a-zA-Z0-9_.\s-]{1,28}|(?:我|本人)?(?:仅允许本次[\u4e00-\u9fa5a-zA-Z0-9_.\s-]{0,30}|仅限?本次(?:同意|批准|允许|放行|授权|执行|推送|调用|切换)[\u4e00-\u9fa5a-zA-Z0-9_.\s-]{0,24}))$/;
const AUTH_ONCE_REJECTION_RE = /^(?:(?:no|reject|deny|cancel|refuse)|(?:我|本人)?(?:明确|坚决)?(?:拒绝|驳回|否决|取消授权|(?:不|不要|禁止|严禁|不得|不能)(?:同意|批准|允许|放行|授权))(?:(?:放行|批准|允许|授权|执行|一次|本次|这次|此次)|(?:仅限?)?(?:本次|这次|此次)[\u4e00-\u9fa5a-zA-Z0-9_.\s-]{1,28})?)$/i;
const normalizeAuthOnceCore = (text: string): string => text.trim().replace(/[。.!！]+$/g, "").replace(/(?:[（(]\s*(?:仅限?本次|仅允许本次)\s*[）)]|[，,]\s*(?:仅限?本次|仅允许本次))$/g, "").trim().replace(/[。.!！]+$/g, "").trim();
export function isUnambiguousAuthorizeOnceApproval(text: string): boolean {
  const core = normalizeAuthOnceCore(text);
  return Boolean(core) && core.length <= 36 && AUTH_ONCE_APPROVAL_RE.test(core) && !AUTH_ONCE_QUALIFIER_RE.test(core) && !AUTH_ONCE_APPROVAL_NEG_RE.test(core);
}
export function isUnambiguousAuthorizeOnceRejection(text: string): boolean {
  const core = normalizeAuthOnceCore(text);
  return Boolean(core) && core.length <= 36 && AUTH_ONCE_REJECTION_RE.test(core) && !AUTH_ONCE_QUALIFIER_RE.test(core);
}

export function stripPositiveColloquialPhrases(text: string): string {
  return text.replace(POSITIVE_COLLOQUIAL_PHRASE_RE, " ");
}
export function hasArtifactNegation(text: string): boolean {
  const clauses = text.trim().split(/[，,。；;！!\n]+/).map((s) => s.trim()).filter(Boolean);
  return clauses.some((clause) => {
    if (CONDITIONAL_FUTURE_REWORK_CLAUSE_RE.test(clause)) return false;
    const stripped = stripPositiveColloquialPhrases(clause);
    return stripped.trim() ? ARTIFACT_FREE_TEXT_WAIT_OR_NEG_RE.test(stripped) : false;
  });
}
export function hasAuthorizeNegation(text: string): boolean {
  const stripped = stripPositiveColloquialPhrases(text.trim());
  return !stripped.trim() ? false : AUTHORIZE_EXPLICIT_NEG_RE.test(stripped);
}

/** Guard unmatched free-text `accept_artifact`: rework -> reject, defer/wait -> defer, positive review -> recordReviewOpinion. */
export function resolveArtifactKindDecision(
  input: Pick<z.infer<typeof P.MorningDecideRequest>, "kind" | "decision" | "userVerbatim" | "resolution">,
  hasMatchedOption: boolean,
): { kind?: "accept_artifact" | "reject_artifact"; deferFreeText?: boolean; recordReviewOpinion?: boolean } {
  if (input.kind === "accept_artifact" && !hasMatchedOption && input.resolution !== "confirmed" && input.userVerbatim?.trim()) {
    const text = input.userVerbatim.trim();
    if (input.resolution === "rejected") return { kind: "reject_artifact" };
    if (isDeferralOnlyAnswer(text) || hasArtifactNegation(text) || isExplicitRejectionText(text) || hasImmediateReworkIntent(text)) {
      return { deferFreeText: true };
    }
    return { recordReviewOpinion: true };
  }
  return input.kind === "accept_artifact" || input.kind === "reject_artifact" ? { kind: input.kind } : {};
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
  return Boolean(itemTitle) && [`定了 ${itemTitle} →`, `验收通过 ${itemTitle} →`, `验收退回 ${itemTitle} →`, `- ${itemTitle}：定了 `, `- ${itemTitle}：验收通过 `, `- ${itemTitle}：验收退回 `].some((p) => line.includes(p));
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

/** Split compound overview clause on conjunctions, commas, or slashes when multiple sub-clauses are joined. */
export function splitCompoundOverviewClauses(slotText: string): string[] {
  const clean = cleanDecisionClause(slotText);
  const parts = clean
    .split(/\s*(?:以及|并且|还有|与|和|及|、|，|(?<!\d),(?!\d)|(?<![:/\d])[/／](?![/\d]))\s*/)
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
    const fallbackClauses = clauses.length > 0 ? clauses : (slotText ? [cleanDecisionClause(slotText)].filter(Boolean) : []);
    if (isDeferralOnlyAnswer(trimmed)) return { mode: "unknown", clauses: fallbackClauses, deferredOnly: true };
    if (PARTIAL_SCOPE_QUALIFIER_RE.test(trimmed)) return { mode: "unknown", clauses: fallbackClauses };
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
  const hasPartialQualifier = PARTIAL_SCOPE_QUALIFIER_RE.test(trimmed);
  if (!hasDeferral && !hasPartialQualifier && affirmativeParts.some((s) => OVERVIEW_ALL_CLAUSES_RE.test(s))) {
    return { mode: "all" };
  }

  const affNorm = canonicalDecisionText(affirmativeParts.join(""));
  const matched = matchers.filter((m) => !deferredClauseIdx.has(m.idx) && m.matchesIn(affNorm)).map((m) => m.clause);
  const hasUnresolvedSignal = hasPartialQualifier || hasDeferral || deferredClauseIdx.size > 0;

  if (matched.length === clauses.length) return hasUnresolvedSignal ? { mode: "unknown", clauses } : { mode: "all" };
  if (matched.length >= 1) {
    const remainingClauses = clauses.filter((c) => !matched.includes(c));
    const remainingText = stripSubQuestionClause(slotText ?? clauses.join("与"), matched) || (remainingClauses.length > 0 ? remainingClauses.join("、") : null);
    return remainingText
      ? { mode: "partial", answeredClauses: matched, remainingText }
      : hasUnresolvedSignal ? { mode: "unknown", clauses } : { mode: "all" };
  }
  return { mode: "unknown", clauses };
}

function buildQuestionAnswerPayload(pq: P.PendingQuestionCard, decision: string, userVerbatim?: string): P.AnswerQuestionRequest {
  const q = pq.questions[0];
  const trimmedDecision = decision.trim();
  const trimmedVerbatim = userVerbatim?.trim() || "";
  const answerText = trimmedVerbatim || trimmedDecision;
  const matchedOpt = q.options.find((opt) => opt.label.trim() === answerText || opt.label.trim() === trimmedDecision);
  const hasSupplementaryNote = Boolean(matchedOpt && answerText && answerText !== matchedOpt.label.trim());
  return {
    toolCallId: pq.toolCallId,
    answers: [
      {
        questionId: q.id,
        selectedOptions: matchedOpt ? [matchedOpt.label] : [],
        ...(!matchedOpt || hasSupplementaryNote ? { customText: answerText } : {}),
      },
    ],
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
  opts?: { callerCanAuthorize?: boolean },
): Promise<P.MorningThreadDeliveryReceipt> {
  if (
    input.intent === "record" ||
    (input.kind !== "amend" && (receipt.intent === "record" || receipt.followUp?.phase === "recorded"))
  ) {
    return { attempted: false, delivered: false, skippedReason: "not_waiting" };
  }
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
  if (isApprovalDecision && (effectiveResolution === "confirmed" || effectiveResolution === "rejected") && opts !== undefined && opts.callerCanAuthorize !== true) {
    throw httpError(403, "请由本人在桌面端审批");
  }

  const configs = ctx.nodeConfigs();
  const localNodeId = configs.find((n) => n.isLocal)?.nodeId;
  const isTargetLocal = isLocalNodeRef(targetNodeId, { machineId: ctx.machine.machineId, nodeId: localNodeId });
  if (!isTargetLocal) {
    let statusNodes: Array<{ nodeId: string; machineId?: string | null; online?: boolean; status?: string; authorized?: boolean | null }> = [];
    try {
      const statusRes = await ctx.nodeStatus(configs);
      statusNodes = statusRes.nodes;
    } catch (err) {
      console.warn("[decisionCoordinator] 远端节点状态检查失败:", targetNodeId, err);
    }
    const matched = resolvePeerNodeByIdentity(configs, statusNodes, targetNodeId);
    const nodeCfg = matched?.node;
    if (!nodeCfg) return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "offline" };
    if (isLocalNodeRef(nodeCfg.nodeId, { machineId: ctx.machine.machineId, nodeId: localNodeId })) {
      // Matched back to local machine via identity; deliver in-process below.
    } else {
      const entry = matched?.status as { online?: boolean; status?: string; authorized?: boolean | null } | undefined;
      if (entry?.authorized === false) return { attempted: false, delivered: false, nodeId: nodeCfg.nodeId, threadId: targetThreadId, skippedReason: "unauthorized" };
      const isOnline = Boolean(entry && (entry.online === true || entry.status === "online"));
      if (!isOnline) return { attempted: false, delivered: false, nodeId: nodeCfg.nodeId, threadId: targetThreadId, skippedReason: "offline" };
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
        return await deliverToCheckedThread(nodeCfg.nodeId, targetThreadId, input, isApprovalDecision, effectiveResolution, guards, {
          archived: detail.thread.archived,
          pq: detail.pendingQuestion,
          approvals: detail.pendingApprovals,
          items,
          answerQuestion: (payload) => client.answerQuestion(targetThreadId, payload),
          resolveApproval: async (approvalId, payload) => {
            try {
              return await client.resolveApproval(targetThreadId, approvalId, payload, undefined, {
                desktopUiAuthorized: opts?.callerCanAuthorize === true,
              });
            } catch (err) {
              if (err instanceof RemoteHttpError && err.status === 403) {
                throw Object.assign(err, { synApprovalUnauthorized: true });
              }
              throw err;
            }
          },
        });
      } catch (err) {
        if (err instanceof RemoteHttpError && err.status === 404) {
          return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "no_thread" };
        }
        if (err instanceof RemoteHttpError && err.status === 403 && (err as { synApprovalUnauthorized?: boolean }).synApprovalUnauthorized === true) {
          console.warn("[decisionCoordinator] 远端原对话审批授权被拒（403）:", targetNodeId, targetThreadId, err);
          return { attempted: true, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "unauthorized" };
        }
        console.warn("[decisionCoordinator] 远端原对话投递失败:", targetNodeId, targetThreadId, err);
        return { attempted: false, delivered: false, nodeId: targetNodeId, threadId: targetThreadId, skippedReason: "offline" };
      }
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
