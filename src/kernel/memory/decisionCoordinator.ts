import { splitOverviewSlot } from "./overviewClauseEdit";
import { applyProjectFacts } from "./projectFactStore";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { isReadOnlyMachine } from "../config";
import { httpError } from "../db";
import type { LedgerStore } from "./ledger";
import { MarkdownStore, hashContent } from "./markdownStore";
import { findArtifactDecisionReceipt, sameArtifactDecisionIdentity } from "./artifactDecisionReceipts";
import {
  DEFAULT_DEFER_SNOOZE_MS, type DecisionDeliveryContext, type DecisionDeliveryHints,
  type OverviewScopeResolution, type ProjectWorkspaceResolver,
  assertArtifactAcceptanceAllowed, canonicalDecisionText, classifyArtifactVerdict, classifyAuthorizeOnceFreeText, classifyAuthorizeOnceOption,
  cleanDecisionClause, compareArtifactVersions, deferredNoteToRuntimeReceipt, deliverDecisionToWaitingThread,
  detectArtifactMutation, findDecisionBulletIndex, guardDecisionFiles, hasImmediateReworkIntent, isDeferralOnlyAnswer,
  isExplicitRejectionText, isExplicitReproposal, isReceiptBoundToDifferentInstance, isUnambiguousAuthorizeOnceApproval, isUnambiguousAuthorizeOnceRejection, localDay, matchesDecisionBullet,
  MORNING_ACKNOWLEDGE_RE, MORNING_REWORK_RE,
  oneLineDecisionText, parseMorningDecisionsLedgerRaw, parseMorningDeferredLedgerRaw,
  removeBulletFromLines, resolveArtifactKindDecision, resolveArtifactWorkspaceRoots, resolveAuthoritativeTargetIdentity, resolveOverviewClauseScope,
  serializeMorningDecisionsLedger, serializeMorningDeferredLedger, splitAwaiting,
  stripSubQuestionClause,
} from "./decisionHelpers";

import {
  type OverviewRowLike, findConservativeReceiptBySourceText,
  findPriorOverviewEntryFromHistory, findReceiptForOverviewLedgerItem, isExplicitPrimaryKeyReceiptMatch,
  locateOverviewMatch, parseOverviewAwaitingEntries, resolveExplicitOverviewRestoreId,
  restoreOverviewAwaitingClause,
} from "./overviewDecisions";

export {
  DEFAULT_DEFER_SNOOZE_MS, type DecisionDeliveryContext, type DecisionDeliveryHints,
  type OverviewRowLike, type OverviewScopeResolution, type ProjectWorkspaceResolver,
  canonicalDecisionText, classifyArtifactVerdict, classifyAuthorizeOnceFreeText, classifyAuthorizeOnceOption,
  cleanDecisionClause, compareArtifactVersions, deferredNoteToRuntimeReceipt, deliverDecisionToWaitingThread,
  detectArtifactMutation, findDecisionBulletIndex, findReceiptForOverviewLedgerItem, guardDecisionFiles,
  isDeferralOnlyAnswer, isExplicitRejectionText, isReceiptBoundToDifferentInstance, localDay, locateOverviewMatch,
  matchesDecisionBullet, oneLineDecisionText, parseMorningDecisionsLedgerRaw, parseMorningDeferredLedgerRaw,
  removeBulletFromLines, resolveArtifactWorkspaceRoots, resolveAuthoritativeTargetIdentity, resolveOverviewClauseScope,
  restoreOverviewAwaitingClause, serializeMorningDecisionsLedger, serializeMorningDeferredLedger, splitAwaiting,
  stripSubQuestionClause,
};

export const MORNING_DECISIONS_LEDGER_REL = "晨报/decisions.companion.json";
export const MORNING_DECISIONS_DEFERRED_REL = "晨报/decisions.deferred.json";

const ACTIVE_TODO_RECEIPT_STATUSES = new Set<P.MorningDecisionReceipt["status"]>(["decided", "authorized_once", "artifact_accepted"]);

export interface ThreadResolutionSyncEvent {
  kind: "question" | "approval";
  threadId: string;
  toolCallId?: string;
  approvalId?: string;
  answerText: string;
  rejected?: boolean;
  creationSource?: unknown;
  createdBy?: unknown;
  canAuthorize?: unknown;
}

export interface ThreadResolutionSyncContext {
  dir?: string;
  machine: { machineId: string };
  memory?: MarkdownStore & {
    flushPending?: () => Promise<P.KbSyncPublishResult>;
    saveMorningAction?: (targetId: string, changeId: string, auditId: string) => void;
  };
  ledger?: LedgerStore;
  publishMemory?: (reason: string, force?: boolean) => void;
}

/** Read receipts (`decisions.companion.json`) merged with standalone deferred notes (`decisions.deferred.json`). */
export function readMorningDecisionsLedgerDoc(
  store: Pick<MarkdownStore, "readOptional">,
): P.MorningDecisionsLedgerDoc & { deferredNotes: Record<string, P.MorningDeferredNote> } {
  const main = parseMorningDecisionsLedgerRaw(store.readOptional(MORNING_DECISIONS_LEDGER_REL)).doc;
  const deferred = parseMorningDeferredLedgerRaw(store.readOptional(MORNING_DECISIONS_DEFERRED_REL));
  const updatedAt = deferred.updatedAt > main.updatedAt ? deferred.updatedAt : main.updatedAt;
  return { ...main, updatedAt, deferredNotes: { ...main.deferredNotes, ...deferred.deferredNotes } };
}

/** Read all persisted non-deferred decision receipts keyed by `decisionId`. */
export function readMorningDecisionReceipts(
  store: Pick<MarkdownStore, "readOptional">,
): Record<string, P.MorningDecisionReceipt> {
  return readMorningDecisionsLedgerDoc(store).receipts;
}

const isCompanionAuthorizeOnce = (d?: P.MorningCompanionDecision): boolean =>
  Boolean(d && (d.category === "authorize_once" || d.locator?.approvalId?.trim()));

function companionConservativeTarget(
  d: P.MorningCompanionDecision,
  siblingDecisionIds?: ReadonlySet<string>,
) {
  return {
    decisionId: d.decisionId, overviewDecisionId: d.overviewDecisionId,
    projectName: d.locator?.projectName, sourceText: d.subQuestionClause ?? d.title,
    isCompanionCard: true, isAuthorizeOnce: isCompanionAuthorizeOnce(d),
    approvalId: d.locator?.approvalId, siblingDecisionIds,
  };
}

function isReceiptCompatibleWithCardVersion(
  decision: P.MorningCompanionDecision,
  receipt: P.MorningDecisionReceipt,
  opts?: { requireApprovalId?: boolean },
): boolean {
  if (isReceiptBoundToDifferentInstance(decision, receipt, opts)) return false;
  const cardVer = decision.locator?.artifactVersion?.trim();
  const receiptVer = receipt.artifactVersion?.trim();
  if (!cardVer || !receiptVer || cardVer === receiptVer) return true;
  const cmp = compareArtifactVersions(cardVer, receiptVer);
  return cmp !== 1 && cmp !== null;
}

function receiptMatchesCompanionSubQuestion(
  decision: P.MorningCompanionDecision,
  receipt: P.MorningDecisionReceipt,
  matchedViaOverviewId: boolean,
): boolean {
  if (receipt.status === "revoked" || !isReceiptCompatibleWithCardVersion(decision, receipt)) return false;
  const covered = Boolean(decision.subQuestionId && receipt.coveredSubQuestionIds?.includes(decision.subQuestionId));
  if (receipt.subQuestionId && decision.subQuestionId && receipt.subQuestionId !== decision.subQuestionId && !covered) return false;
  if (
    receipt.subQuestionClause && decision.subQuestionClause && !covered &&
    canonicalDecisionText(receipt.subQuestionClause) !== canonicalDecisionText(decision.subQuestionClause)
  ) return false;
  if (matchedViaOverviewId && isCompanionAuthorizeOnce(decision)) {
    if (receipt.status !== "authorized_once") return false;
    if (isReceiptBoundToDifferentInstance(decision, receipt, { requireApprovalId: true })) return false;
  }
  return true;
}

function isDirectReceiptCompatible(
  decision: P.MorningCompanionDecision,
  receipt: P.MorningDecisionReceipt,
): boolean {
  if (!isReceiptCompatibleWithCardVersion(decision, receipt)) return false;
  if (isCompanionAuthorizeOnce(decision) && decision.locator?.approvalId?.trim() && !receipt.sourceApprovalId?.trim()) {
    if (receipt.status === "decided" && receipt.resolution !== "rejected") return false;
  }
  return true;
}

/** Resolve an active receipt matching a companion card (direct or mirrored from Station 3 Todo). */
export function resolveCompanionReceipt(
  decision: P.MorningCompanionDecision,
  allReceipts: Record<string, P.MorningDecisionReceipt>,
  siblingDecisionIds?: ReadonlySet<string>,
  opts?: { finalizedAtMs?: number },
): P.MorningDecisionReceipt | undefined {
  const isAuthCard = isCompanionAuthorizeOnce(decision);
  const direct = allReceipts[decision.decisionId];
  if (direct && isDirectReceiptCompatible(decision, direct)) return direct;
  if (isExplicitReproposal(decision)) return undefined;
  const artifact = decision.category === "accept_artifact";
  const sameVersion = artifact && findArtifactDecisionReceipt(decision, allReceipts);
  if (sameVersion) return sameVersion;
  const projectName = decision.locator?.projectName;
  if (!artifact && projectName && decision.subQuestionClause) {
    const byClause = allReceipts[hashContent(JSON.stringify([projectName, cleanDecisionClause(decision.subQuestionClause)]))];
    // A legacy compound Todo is re-keyed to the remaining clause when its sibling is answered.
    if (byClause && decision.overviewDecisionId && decision.subQuestionId && opts?.finalizedAtMs &&
        Date.parse(byClause.decidedAt) > opts.finalizedAtMs &&
        Object.values(allReceipts).some(r => r.overviewDecisionId === decision.overviewDecisionId &&
          r.decisionId !== decision.decisionId && siblingDecisionIds?.has(r.decisionId) && r.status !== "revoked") &&
        receiptMatchesCompanionSubQuestion(decision, byClause, false)) return byClause;
  }
  if (decision.overviewDecisionId) {
    const byOverview = allReceipts[decision.overviewDecisionId];
    if (byOverview && receiptMatchesCompanionSubQuestion(decision, byOverview, true)) return byOverview;
  }
  if (decision.subQuestionId) {
    const covered = Object.values(allReceipts).find((r) => {
      if (r.status === "revoked" || !r.coveredSubQuestionIds?.includes(decision.subQuestionId!)) return false;
      if (isAuthCard && (r.status !== "authorized_once" || isReceiptBoundToDifferentInstance(decision, r, { requireApprovalId: true }))) return false;
      if (!isReceiptCompatibleWithCardVersion(decision, r)) return false;
      const sameParent = Boolean(r.overviewDecisionId && decision.overviewDecisionId) && r.overviewDecisionId === decision.overviewDecisionId;
      const sameProject = Boolean(r.projectName) && r.projectName === decision.locator.projectName;
      return sameParent || sameProject;
    });
    if (covered) return covered;
  }
  if (!artifact && projectName && !isAuthCard) {
    return findConservativeReceiptBySourceText(
      companionConservativeTarget(decision, siblingDecisionIds),
      Object.values(allReceipts),
      (r) => receiptMatchesCompanionSubQuestion(decision, r, false),
    );
  }
  return undefined;
}

/** Resolve decision receipts exposed on `MorningReport`, including active `deferredNotes` as runtime `deferred` receipts. */
export function resolveReportDecisionReceipts(
  store: Pick<MarkdownStore, "readOptional">,
  companion: P.MorningCompanion | null,
): Record<string, P.MorningDecisionReceipt> {
  const doc = readMorningDecisionsLedgerDoc(store);
  const allReceipts: Record<string, P.MorningDecisionReceipt> = { ...doc.receipts };
  const deferredReceipts: Record<string, P.MorningDecisionReceipt> = {};
  for (const [id, note] of Object.entries(doc.deferredNotes ?? {})) {
    const defReceipt: P.MorningDecisionReceipt = { ...deferredNoteToRuntimeReceipt(note), ...(note.sourceText ? { sourceText: note.sourceText } : {}) };
    deferredReceipts[id] = defReceipt;
    const existing = allReceipts[id];
    const existingTs = existing ? Date.parse(existing.amendedAt ?? existing.revokedAt ?? existing.decidedAt) : Number.NEGATIVE_INFINITY;
    const noteTs = Date.parse(note.decidedAt);
    if (!existing || (existing.status === "revoked" && noteTs >= existingTs) || (Number.isFinite(noteTs) && Number.isFinite(existingTs) && noteTs > existingTs)) {
      allReceipts[id] = defReceipt;
    }
  }
  const result: Record<string, P.MorningDecisionReceipt> = { ...allReceipts };
  const siblingIds = new Set((companion?.featuredDecisions ?? []).map((d) => d.decisionId));
  const finalizedAtMs = companion?.finalizedAt ? Date.parse(companion.finalizedAt) : undefined;
  for (const decision of companion?.featuredDecisions ?? []) {
    if (result[decision.decisionId] && isDirectReceiptCompatible(decision, result[decision.decisionId])) continue;
    const directDef = deferredReceipts[decision.decisionId];
    if (directDef && isDirectReceiptCompatible(decision, directDef)) {
      result[decision.decisionId] = directDef;
      continue;
    }
    if (isExplicitReproposal(decision)) {
      delete result[decision.decisionId];
      continue;
    }
    const compatOpts = isCompanionAuthorizeOnce(decision) ? { requireApprovalId: true } : undefined;
    const defCandidate = findConservativeReceiptBySourceText(
      companionConservativeTarget(decision, siblingIds),
      Object.values(deferredReceipts),
      (r) => isReceiptCompatibleWithCardVersion(decision, r, compatOpts),
    );
    if (defCandidate && isReceiptCompatibleWithCardVersion(decision, defCandidate, compatOpts)) {
      result[decision.decisionId] = defCandidate;
      continue;
    }
    const mirrored = resolveCompanionReceipt(decision, allReceipts, siblingIds, { finalizedAtMs });
    if (mirrored) result[decision.decisionId] = mirrored;
    else delete result[decision.decisionId];
  }
  return result;
}

/** Determine whether a `MorningDecisionReceipt` should suppress an overview/acceptance Todo item. */
export function isDecisionReceiptActiveForTodo(
  ledgerItem: P.LedgerItem,
  receipt: P.MorningDecisionReceipt | undefined,
  isAcceptance: boolean,
  latestCompanion?: P.MorningCompanion | null,
): boolean {
  if (!receipt || receipt.status === "revoked") return false;
  if (
    !isAcceptance &&
    !isExplicitPrimaryKeyReceiptMatch(ledgerItem.itemId, ledgerItem.projectName, ledgerItem.title, receipt) &&
    receipt.subQuestionClause &&
    canonicalDecisionText(receipt.subQuestionClause) !== canonicalDecisionText(ledgerItem.title)
  ) {
    return false;
  }
  if (isAcceptance && receipt.artifactVersion) {
    const receiptAt = Date.parse(receipt.amendedAt ?? receipt.decidedAt);
    const claimedDoneAt = Date.parse(ledgerItem.deliveryEvidence.claimedDoneAt ?? "");
    if (Number.isFinite(receiptAt) && Number.isFinite(claimedDoneAt) && claimedDoneAt > receiptAt) return false;
    const ids = [ledgerItem.itemId, receipt.decisionId, receipt.overviewDecisionId];
    let sameVersion = false;
    for (const card of latestCompanion?.featuredDecisions ?? []) {
      if (card.category !== "accept_artifact" ||
          !ids.some(id => id && (id === card.decisionId || id === card.overviewDecisionId))) continue;
      const version = card.locator.artifactVersion?.trim();
      const order = compareArtifactVersions(version, receipt.artifactVersion);
      if (order === -1) continue;
      if ((version && order !== 0) || isReceiptBoundToDifferentInstance(card, receipt)) return false;
      if (order === 0) sameVersion = true;
    }
    const versions = ledgerItem.deliveryEvidence.artifacts.flatMap(path =>
      path.match(/(?<![a-z0-9])v\d+(?:\.\d+)*(?![a-z0-9])/gi) ?? []);
    if (versions.some(v => compareArtifactVersions(v, receipt.artifactVersion) === 1)) return false;
    if (sameVersion || versions.some(v => compareArtifactVersions(v, receipt.artifactVersion) === 0))
      return receipt.status === "artifact_accepted" || receipt.status === "artifact_rejected";
  }
  if (ACTIVE_TODO_RECEIPT_STATUSES.has(receipt.status)) return true;
  if (receipt.status === "artifact_rejected" && isAcceptance) {
    const receiptAt = Date.parse(receipt.amendedAt ?? receipt.decidedAt);
    const itemAt = Date.parse(ledgerItem.updatedAt);
    return !(Number.isFinite(receiptAt) && Number.isFinite(itemAt) && itemAt > receiptAt);
  }
  return false;
}

function listFinalizedCompanions(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  preferredDate?: string,
): Array<{ relPath: string; companion: P.MorningCompanion }> {
  const candidates: string[] = [];
  if (preferredDate) candidates.push(`晨报/${preferredDate}.companion.json`);
  candidates.push(`晨报/${localDay(new Date())}.companion.json`);
  try {
    const morningDir = path.join(store.kbDir, "晨报");
    if (fs.existsSync(morningDir)) {
      const files = fs
        .readdirSync(morningDir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.companion\.json$/i.test(f))
        .sort((a, b) => b.localeCompare(a));
      for (const file of files) candidates.push(`晨报/${file}`);
    }
  } catch (err) {
    console.warn("[decisionCoordinator] 扫描晨报伴生文件目录失败:", err);
  }
  for (const mdDoc of store.listShelves((p) => /^晨报\/\d{4}-\d{2}-\d{2}\.md$/.test(p), true).flatMap((s) => s.docs)) {
    candidates.push(mdDoc.relPath.replace(/\.md$/i, ".companion.json"));
  }
  const results: Array<{ relPath: string; companion: P.MorningCompanion }> = [];
  for (const relPath of new Set(candidates)) {
    const raw = store.readOptional(relPath);
    if (!raw || !raw.trim()) continue;
    try {
      const parsed = P.MorningCompanion.safeParse(JSON.parse(raw));
      if (parsed.success) results.push({ relPath, companion: parsed.data });
    } catch (err) {
      console.warn("[decisionCoordinator] 解析晨报伴生 JSON 失败:", relPath, err);
    }
  }
  return results;
}

/** Read the single latest finalized companion file once (for batch Todo projections). */
export function readLatestFinalizedCompanion(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
): P.MorningCompanion | null {
  const companion = listFinalizedCompanions(store)[0]?.companion ?? null;
  return companion && "snapshotDataDir" in store && typeof store.snapshotDataDir === "string"
    ? applyProjectFacts(store.snapshotDataDir, companion) : companion;
}

/** Find companion decision metadata for `decisionId` across finalized companion files without calling models. */
export function findCompanionDecisionContext(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  decisionId: string,
  reportDate?: string,
): { companion: P.MorningCompanion; decision: P.MorningCompanionDecision } | null {
  for (const { companion } of listFinalizedCompanions(store, reportDate)) {
    const decision = companion.featuredDecisions.find((d) => d.decisionId === decisionId);
    if (decision) return { companion, decision };
  }
  return null;
}

/**
 * Expand a compound `总览.md` `LedgerItem` into open sub-questions from the latest finalized
 * companion when the companion split that overview slot into 2+ sub-questions.
 */
export function expandOverviewItemWithCompanionSubQuestions(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  ledgerItem: P.LedgerItem,
  preloaded?: {
    latestCompanion?: P.MorningCompanion | null;
    allReceipts?: Record<string, P.MorningDecisionReceipt>;
  },
): P.MorningCompanionDecision[] {
  const latest = preloaded && "latestCompanion" in preloaded
    ? preloaded.latestCompanion
    : readLatestFinalizedCompanion(store);
  if (!latest) return [];
  const matching = latest.featuredDecisions.filter((d) => {
    const clause = cleanDecisionClause(d.subQuestionClause ?? "");
    if (!clause) return false;
    return (
      d.overviewDecisionId === ledgerItem.itemId ||
      (d.locator.projectName === ledgerItem.projectName && ledgerItem.title.includes(clause))
    );
  });
  if (matching.length < 2) return [];
  const allReceipts = preloaded?.allReceipts ?? readMorningDecisionReceipts(store);
  const siblingIds = new Set(latest.featuredDecisions.map((d) => d.decisionId));
  return matching.filter((d) => {
    const receipt = resolveCompanionReceipt(d, allReceipts, siblingIds);
    return !receipt || receipt.status === "revoked" || receipt.status === "deferred";
  });
}

export function computeNextDecisionRev(
  prev: Pick<P.MorningDecisionReceipt, "decisionRev" | "amendedAt" | "status" | "artifactVersion" | "artifactSha256"> | undefined,
  next: Pick<P.MorningPersistedDecisionReceipt, "decisionRev" | "amendedAt" | "status" | "artifactVersion" | "artifactSha256">,
  opts?: { isAmend?: boolean; isNewInstance?: boolean },
): number {
  if (next.decisionRev !== undefined) return next.decisionRev;
  if (!prev) return 1;
  const artifactChanged = Boolean((next.artifactVersion?.trim() && next.artifactVersion.trim() !== prev.artifactVersion?.trim()) || (next.artifactSha256?.trim() && next.artifactSha256.trim() !== prev.artifactSha256?.trim()));
  const isNewRev = Boolean(opts?.isAmend || opts?.isNewInstance || (next.amendedAt && next.amendedAt !== prev.amendedAt) || (prev.status === "revoked" && next.status !== "revoked") || (prev.status !== "revoked" && next.status === "revoked") || artifactChanged);
  return isNewRev ? (prev.decisionRev ?? 1) + 1 : (prev.decisionRev ?? 1);
}

export function buildLedgerEdit(
  store: Pick<MarkdownStore, "readOptional">, _allReceipts: Record<string, P.MorningDecisionReceipt>,
  decisionId: string, nextReceipt: P.MorningPersistedDecisionReceipt, nowIso: string,
  removeDeferredIds: readonly string[] = [], opts?: { isAmend?: boolean; isNewInstance?: boolean },
): { edit: { relPath: string; content: string; expectedFileHash?: string }; receipt: P.MorningPersistedDecisionReceipt } {
  const prevRaw = store.readOptional(MORNING_DECISIONS_LEDGER_REL);
  const prev = parseMorningDecisionsLedgerRaw(prevRaw).doc.receipts[decisionId];
  const validated = P.MorningPersistedDecisionReceipt.parse({ ...nextReceipt, decisionRev: computeNextDecisionRev(prev, nextReceipt, opts) });
  const content = serializeMorningDecisionsLedger(prevRaw, nowIso, ({ receipts, deferredNotes }) => {
    receipts[decisionId] = validated;
    delete deferredNotes[decisionId];
    for (const rid of removeDeferredIds) if (rid) delete deferredNotes[rid];
  });
  return { edit: { relPath: MORNING_DECISIONS_LEDGER_REL, content, ...(prevRaw !== null ? { expectedFileHash: hashContent(prevRaw) } : {}) }, receipt: validated };
}

export function buildDeferredLedgerEdit(
  store: Pick<MarkdownStore, "readOptional">,
  decisionId: string,
  nextNote: P.MorningDeferredNote,
  nowIso: string,
): { relPath: string; content: string; expectedFileHash?: string } {
  const prevRaw = store.readOptional(MORNING_DECISIONS_DEFERRED_REL);
  const content = serializeMorningDeferredLedger(prevRaw, nowIso, (notes) => { notes[decisionId] = P.MorningDeferredNote.parse(nextNote); });
  return { relPath: MORNING_DECISIONS_DEFERRED_REL, content, ...(prevRaw !== null ? { expectedFileHash: hashContent(prevRaw) } : {}) };
}

export function buildDeferredLedgerRemovalEdit(
  store: Pick<MarkdownStore, "readOptional">,
  ids: readonly string[],
  nowIso: string,
): { relPath: string; content: string; expectedFileHash: string } | null {
  const prevRaw = store.readOptional(MORNING_DECISIONS_DEFERRED_REL);
  const targetIds = ids.filter(Boolean);
  if (prevRaw === null || targetIds.length === 0) return null;
  const prev = parseMorningDeferredLedgerRaw(prevRaw);
  if (!targetIds.some((id) => id in prev.deferredNotes || id in prev.unknownDeferredNotes)) return null;
  const content = serializeMorningDeferredLedger(prevRaw, nowIso, (notes) => { for (const id of targetIds) delete notes[id]; });
  return { relPath: MORNING_DECISIONS_DEFERRED_REL, content, expectedFileHash: hashContent(prevRaw) };
}

/** Build delivery identity and resolution hints strictly from authoritative card/receipt identity (no free-text guessing). */
export function buildDeliveryHints(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  input: z.infer<typeof P.MorningDecideRequest>,
  receipt: P.MorningDecisionReceipt,
): DecisionDeliveryHints {
  const matchedCompanion =
    findCompanionDecisionContext(store, receipt.decisionId, input.reportDate)?.decision ??
    (input.decisionId ? findCompanionDecisionContext(store, input.decisionId, input.reportDate)?.decision : undefined);
  if (receipt.status === "deferred" || input.resolution === "deferred") {
    return { decisionKind: input.kind ?? "decide", isAuthorizeOnce: false, effectiveResolution: "deferred", matchedCompanion };
  }
  if (matchedCompanion && isReceiptBoundToDifferentInstance(matchedCompanion, receipt, { requireApprovalId: true })) {
    throw httpError(409, "历史回执绑定的审批目标与当前卡片不一致，拒绝跨目标投递");
  }
  const isCompanionAuthorizeOnce = matchedCompanion?.category === "authorize_once";
  const isAuthorizeOnce = matchedCompanion
    ? isCompanionAuthorizeOnce
    : receipt.status === "authorized_once" ||
      (input.kind === "authorize_once" && Boolean(receipt.sourceApprovalId?.trim() || input.targetApprovalId?.trim()));
  const identity = resolveAuthoritativeTargetIdentity({ input, matchedCompanion, existingReceipt: receipt, isAuthorizeOnce });
  const decisionKind: DecisionDeliveryHints["decisionKind"] = isAuthorizeOnce ? "authorize_once" : (input.kind ?? "decide");
  const effectiveResolution = isAuthorizeOnce ? receipt.resolution : undefined;
  return {
    decisionKind,
    isAuthorizeOnce,
    effectiveResolution,
    targetToolCallId: identity.targetToolCallId,
    targetApprovalId: identity.targetApprovalId,
    sourceItemId: identity.sourceItemId,
    matchedCompanion,
  };
}

function patchPersistedReceipt(
  store: MarkdownStore, decisionId: string, patch: Partial<P.MorningPersistedDecisionReceipt>,
  summary: string, changeId?: string, expectedDecidedAt?: string, expectedDecisionRev?: number,
): P.MorningDecisionReceipt | undefined {
  const prevRaw = store.readOptional(MORNING_DECISIONS_LEDGER_REL);
  const doc = readMorningDecisionsLedgerDoc(store);
  const current = doc.receipts[decisionId];
  if (!current || current.status === "revoked" || (changeId && current.changeId && current.changeId !== changeId) || (expectedDecidedAt && current.decidedAt !== expectedDecidedAt) || (expectedDecisionRev !== undefined && (current.decisionRev ?? 1) !== expectedDecisionRev)) return undefined;
  const newerDeferred = doc.deferredNotes?.[decisionId];
  if (newerDeferred && Date.parse(newerDeferred.decidedAt) > Date.parse(current.amendedAt ?? current.decidedAt)) return undefined;
  const updated: P.MorningPersistedDecisionReceipt = { ...current, ...(changeId && changeId !== "already-decided" && !current.changeId ? { changeId } : {}), ...patch, decisionRev: current.decisionRev ?? expectedDecisionRev ?? 1 };
  const content = serializeMorningDecisionsLedger(prevRaw, new Date().toISOString(), ({ receipts }) => { receipts[decisionId] = updated; });
  store.applyBatchChanges([{ relPath: MORNING_DECISIONS_LEDGER_REL, content, ...(prevRaw !== null ? { expectedFileHash: hashContent(prevRaw) } : {}) }], { by: "user", summary });
  return updated;
}

/** Persist the `threadDelivery` outcome onto an existing `MorningDecisionReceipt` in KB if not superseded. */
export function updateReceiptThreadDelivery(store: MarkdownStore, decisionId: string, delivery: P.MorningThreadDeliveryReceipt, changeId?: string, expectedDecidedAt?: string, expectedDecisionRev?: number): P.MorningDecisionReceipt | undefined {
  return patchPersistedReceipt(store, decisionId, { threadDelivery: delivery }, `记录原对话投递状态 ${decisionId}`, changeId, expectedDecidedAt, expectedDecisionRev);
}

/** Persist lightweight follow-up assessment, dispatch state, and optional instruction metadata atomically with decisionRev check. */
export function updateReceiptFollowUp(
  store: MarkdownStore, decisionId: string, followUp: P.MorningDecisionFollowUp, changeId?: string,
  expectedDecidedAt?: string, delivery?: P.MorningThreadDeliveryReceipt, expectedDecisionRev?: number,
  extraMeta?: { ownerVerbatim?: string; routedAction?: P.MorningInstructionAction; routedSummary?: string; sourceProjectId?: string },
): P.MorningDecisionReceipt | undefined {
  return patchPersistedReceipt(store, decisionId, {
    followUp, intent: followUp.intent, ...(delivery ? { threadDelivery: delivery } : {}),
    ...(extraMeta?.ownerVerbatim ? { ownerVerbatim: extraMeta.ownerVerbatim } : {}),
    ...(extraMeta?.routedAction ? { routedAction: extraMeta.routedAction } : {}),
    ...(extraMeta?.routedSummary ? { routedSummary: extraMeta.routedSummary } : {}),
    ...(extraMeta?.sourceProjectId ? { sourceProjectId: extraMeta.sourceProjectId } : {}),
  }, `更新晨报后续衔接状态 ${decisionId}`, changeId, expectedDecidedAt, expectedDecisionRev);
}

export interface ResolvedDecisionMeta {
  decisionId: string;
  targetDecisionId: string;
  decisionText?: string;
  nowIso: string;
  day: string;
  allReceipts: Record<string, P.MorningDecisionReceipt>;
  companionCtx: { companion: P.MorningCompanion; decision: P.MorningCompanionDecision } | null;
  matchedCompanion?: P.MorningCompanionDecision;
  effectiveKind: NonNullable<z.infer<typeof P.MorningDecideRequest>["kind"]>;
  isAuthorizeOnce: boolean;
  isDeferred: boolean;
  isAcceptArtifact?: boolean;
  isArtifactRejectIntent?: boolean;
  isArtifactReviewOpinion?: boolean;
  effectiveResolution?: "confirmed" | "rejected" | "deferred";
  projectName?: string;
  projectCardPathInput?: string | null;
  overviewDecisionId?: string;
  overviewScopeMode?: "all" | "partial" | "unknown";
  subQuestionId?: string;
  subQuestionClause?: string;
  answeredSubQuestionClauses?: string[];
  coveredSubQuestionIds?: string[];
  remainingOverviewClause?: string;
  scopeNote?: string;
  artifactRelPath?: string;
  artifactVersion?: string;
  artifactSha256?: string;
  artifactMtimeMs?: number;
  sourceNodeId?: string;
  sourceThreadId?: string;
  sourceItemId?: string;
  targetToolCallId?: string;
  targetApprovalId?: string;
  existingDirect?: P.MorningDecisionReceipt;
  existingDeferred?: P.MorningDeferredNote;
  isNewInstance?: boolean;
  idempotentHit?: Omit<P.MorningDecideResult, "auditId" | "receipt">;
}

function resolveOverviewScopeFromStore(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir">,
  decisionId: string,
  decisionText: string,
  reportDate?: string,
  extra?: { overviewDecisionId?: string; projectName?: string; companionTitle?: string },
): { mode: "all" | "partial" | "unknown"; deferredOnly?: boolean; clauses: string[]; remainingText?: string; companionMatches: P.MorningCompanionDecision[] } | undefined {
  const targetOverviewId = extra?.overviewDecisionId ?? decisionId;
  const companions = listFinalizedCompanions(store, reportDate);
  const companionDecisions = companions
    .flatMap((c) => c.companion.featuredDecisions)
    .filter((d) => (d.overviewDecisionId === targetOverviewId || d.overviewDecisionId === decisionId) && d.subQuestionClause?.trim());
  const companionClauses = Array.from(
    new Set(companionDecisions.map((d) => cleanDecisionClause(d.subQuestionClause!)).filter(Boolean)),
  );
  const evaluateClauses = (candidateClauses: string[], slotText?: string) => {
    const scope = resolveOverviewClauseScope(candidateClauses, decisionText, slotText);
    const clauses = scope.mode === "partial" ? scope.answeredClauses : scope.mode === "all" ? candidateClauses : [];
    return {
      mode: scope.mode,
      ...(scope.mode === "unknown" && scope.deferredOnly ? { deferredOnly: true } : {}),
      clauses,
      remainingText: scope.mode === "partial" ? scope.remainingText : undefined,
      companionMatches: companionDecisions.filter((d) =>
        clauses.some((c) => canonicalDecisionText(d.subQuestionClause ?? "") === canonicalDecisionText(c)),
      ),
    };
  };
  if (companionClauses.length >= 2) return evaluateClauses(companionClauses);

  const overviewText = store.readOptional("总览.md");
  if (!overviewText) return undefined;
  const entries = parseOverviewAwaitingEntries(overviewText);
  let matchedEntry = entries.find((e) => e.decisionId === decisionId || e.decisionId === targetOverviewId);
  if (!matchedEntry && extra?.projectName) {
    const byProject = entries.filter((e) => e.projectName === extra.projectName);
    if (byProject.length === 1) matchedEntry = byProject[0];
    else if (byProject.length > 1 && extra.companionTitle) {
      const cleanTitle = canonicalDecisionText(extra.companionTitle);
      const titleHits = byProject.filter((e) => canonicalDecisionText(e.cleanText).includes(cleanTitle) || cleanTitle.includes(canonicalDecisionText(e.cleanText)));
      if (titleHits.length === 1) matchedEntry = titleHits[0];
    }
  }
  if (matchedEntry) {
    const { clauses: splitClauses, retain } = splitOverviewSlot(matchedEntry.cleanText);
    const mergedClauses = splitClauses.length >= 2 ? splitClauses : companionClauses;
    const inferred = evaluateClauses(mergedClauses, matchedEntry.cleanText);
    // Rebuild numbered lists from original spans in buildOverviewClauseEdit.
    if (retain && inferred.mode === "partial") inferred.remainingText = undefined;
    return inferred;
  }
  return undefined;
}

function requestConservativeTarget(
  decisionId: string,
  input: z.infer<typeof P.MorningDecideRequest>,
  matchedCompanion?: P.MorningCompanionDecision,
  siblingDecisionIds?: ReadonlySet<string>,
) {
  const isAuth = Boolean(isCompanionAuthorizeOnce(matchedCompanion) || input.kind === "authorize_once" || input.targetApprovalId?.trim());
  return {
    decisionId, overviewDecisionId: input.overviewDecisionId ?? matchedCompanion?.overviewDecisionId,
    projectName: input.projectName ?? matchedCompanion?.locator.projectName,
    sourceText: input.subQuestionClause ?? matchedCompanion?.subQuestionClause ?? matchedCompanion?.title,
    isCompanionCard: Boolean(matchedCompanion), isAuthorizeOnce: isAuth,
    approvalId: input.targetApprovalId ?? matchedCompanion?.locator.approvalId, siblingDecisionIds,
  };
}

function findCrossEntryReceipt(
  decisionId: string,
  allReceipts: Record<string, P.MorningDecisionReceipt>,
  input: z.infer<typeof P.MorningDecideRequest>,
  matchedCompanion?: P.MorningCompanionDecision,
  siblingDecisionIds?: ReadonlySet<string>,
): P.MorningDecisionReceipt | undefined {
  if (matchedCompanion && isExplicitReproposal(matchedCompanion)) return undefined;
  const target = requestConservativeTarget(decisionId, input, matchedCompanion, siblingDecisionIds);
  const compatOpts = target.isAuthorizeOnce ? { requireApprovalId: true } : undefined;
  if (input.backingDecisionId && allReceipts[input.backingDecisionId]) {
    const byBacking = allReceipts[input.backingDecisionId]!;
    if (!matchedCompanion || isReceiptCompatibleWithCardVersion(matchedCompanion, byBacking, compatOpts)) return byBacking;
  }
  if (matchedCompanion) {
    const mirrored = resolveCompanionReceipt(matchedCompanion, allReceipts, siblingDecisionIds);
    if (mirrored) return mirrored;
  }
  const byLink = Object.values(allReceipts).find((r) => {
    if (r.status === "revoked") return false;
    if (matchedCompanion && !isReceiptCompatibleWithCardVersion(matchedCompanion, r, compatOpts)) return false;
    if (target.isAuthorizeOnce && !matchedCompanion && input.targetApprovalId?.trim() && r.sourceApprovalId?.trim() !== input.targetApprovalId.trim()) return false;
    if (r.sourceItemId === decisionId) return true;
    if (r.overviewDecisionId === decisionId) {
      return !r.subQuestionClause || !input.subQuestionClause || canonicalDecisionText(r.subQuestionClause) === canonicalDecisionText(input.subQuestionClause);
    }
    return false;
  });
  if (byLink || target.isAuthorizeOnce) return byLink;
  return findConservativeReceiptBySourceText(target, Object.values(allReceipts), (r) => !matchedCompanion || isReceiptCompatibleWithCardVersion(matchedCompanion, r));
}

export function resolveDecisionMeta(
  store: Pick<MarkdownStore, "readOptional" | "listShelves" | "kbDir"> & Partial<Pick<MarkdownStore, "morningState">>,
  input: z.infer<typeof P.MorningDecideRequest>,
  opts?: { fromThreadSync?: boolean; callerCanAuthorize?: boolean; gavelApproved?: boolean; resolveWorkspaceDir?: ProjectWorkspaceResolver },
): ResolvedDecisionMeta {
  guardDecisionFiles([
    { content: input.decision },
    ...(input.userVerbatim ? [{ content: input.userVerbatim }] : []),
    ...(input.reason ? [{ content: input.reason }] : []),
    ...(input.scopeNote ? [{ content: input.scopeNote }] : []),
  ]);
  if (!input.decisionId) throw httpError(400, "缺少 decisionId");
  const decisionId = input.decisionId;
  const nowIso = new Date().toISOString();
  const day = localDay(new Date());
  const ledgerDoc = readMorningDecisionsLedgerDoc(store);
  const allReceipts = ledgerDoc.receipts;
  const companionCtx = findCompanionDecisionContext(store, decisionId, input.reportDate);
  const matchedCompanion = companionCtx?.decision;
  const explicitReproposal = Boolean(matchedCompanion && isExplicitReproposal(matchedCompanion));
  const siblingDecisionIds = companionCtx ? new Set(companionCtx.companion.featuredDecisions.map((d) => d.decisionId)) : undefined;
  const existingDeferred = ledgerDoc.deferredNotes?.[decisionId] ?? (
    explicitReproposal
      ? undefined
      : findConservativeReceiptBySourceText(
          requestConservativeTarget(decisionId, input, matchedCompanion, siblingDecisionIds),
          Object.values(ledgerDoc.deferredNotes ?? {}),
        )
  );
  const matchedOption = input.optionId && matchedCompanion
    ? matchedCompanion.options.find((o) => o.optionId === input.optionId)
    : undefined;

  // P0-01: Single source of truth for authorization. Non-authorize_once companion cards CANNOT carry approvalId or authorize_once.
  if (matchedCompanion && matchedCompanion.category !== "authorize_once") {
    if (
      input.targetApprovalId?.trim() ||
      matchedCompanion.locator.approvalId?.trim() ||
      input.kind === "authorize_once" ||
      matchedOption?.kind === "authorize_once"
    ) {
      throw httpError(400, "非单次授权卡片不允许携带 approvalId 或 authorize_once 类型");
    }
  }
  let existingDirect: P.MorningDecisionReceipt | undefined = allReceipts[decisionId];
  const crossEntry = findCrossEntryReceipt(decisionId, allReceipts, input, matchedCompanion, siblingDecisionIds);
  const cardIsAuthorizeOnce = Boolean(
    matchedCompanion?.category === "authorize_once" ||
      (!matchedCompanion && (input.kind === "authorize_once" || existingDirect?.status === "authorized_once" || crossEntry?.status === "authorized_once")),
  );
  const explicitDefer = !opts?.fromThreadSync && input.kind !== "revoke" && (input.resolution === "deferred" || matchedOption?.resolution === "deferred");
  if (
    !matchedCompanion &&
    input.kind === "authorize_once" &&
    !explicitDefer &&
    !input.targetApprovalId?.trim() &&
    existingDirect?.status !== "authorized_once" &&
    crossEntry?.status !== "authorized_once"
  ) {
    throw httpError(400, "无伴生卡的单次授权请求必须绑定有效的 approvalId");
  }

  const cardIsAcceptArtifact = Boolean(
    matchedCompanion?.category === "accept_artifact" ||
      existingDirect?.status === "artifact_accepted" ||
      existingDirect?.status === "artifact_rejected" ||
      crossEntry?.status === "artifact_accepted" ||
      crossEntry?.status === "artifact_rejected",
  );

  // Determine artifact verdict from structured kind/resolution first without guessing acceptance from free text.
  let isArtifactRejectIntent = false; let forceArtifactDefer = false; let isArtifactReviewOpinion = false;
  let resolvedArtifactKind: "accept_artifact" | "reject_artifact" | undefined;
  if (!explicitDefer && (input.kind === "accept_artifact" || input.kind === "reject_artifact")) {
    const guarded = resolveArtifactKindDecision(input, Boolean(matchedOption));
    if (guarded.deferFreeText) forceArtifactDefer = true;
    else if (guarded.recordReviewOpinion) isArtifactReviewOpinion = true;
    else { resolvedArtifactKind = guarded.kind; isArtifactRejectIntent = guarded.kind === "reject_artifact"; }
  } else if (!explicitDefer && (matchedOption?.kind === "accept_artifact" || matchedOption?.kind === "reject_artifact")) {
    resolvedArtifactKind = matchedOption.kind; isArtifactRejectIntent = matchedOption.kind === "reject_artifact";
  } else if (!explicitDefer && cardIsAcceptArtifact && input.kind !== "revoke") {
    const isRejectRes = matchedOption?.resolution === "rejected" || input.resolution === "rejected" || Boolean(matchedOption && /(?:^|[-_])(?:reject|return|rework)(?:$|[-_])/i.test(matchedOption.optionId));
    if (isRejectRes) {
      resolvedArtifactKind = "reject_artifact"; isArtifactRejectIntent = true;
    } else if (input.kind === "amend" && input.resolution === "confirmed" && (!matchedOption || matchedOption.kind !== "decide")) {
      resolvedArtifactKind = "accept_artifact";
    } else if (input.kind === "amend" && !matchedOption && input.userVerbatim?.trim()) {
      const guarded = resolveArtifactKindDecision({ ...input, kind: "accept_artifact" }, false);
      if (guarded.deferFreeText) forceArtifactDefer = true;
      else if (guarded.recordReviewOpinion) isArtifactReviewOpinion = true;
      else if (guarded.kind) { resolvedArtifactKind = guarded.kind; isArtifactRejectIntent = guarded.kind === "reject_artifact"; }
    } else {
      const verdict = classifyArtifactVerdict(matchedOption ? `${matchedOption.label} ${matchedOption.decisionText}` : input.decision);
      if (verdict === "ambiguous") throw httpError(400, matchedOption ? "该成品选项语义不明确，请选择明确的验收通过或退回修改" : "该成品验收未明确通过或退回结论，请点击「验收通过」或「退回修改」");
      resolvedArtifactKind = verdict === "reject" ? "reject_artifact" : "accept_artifact";
      isArtifactRejectIntent = verdict === "reject";
    }
  }

  const effectiveKind: ResolvedDecisionMeta["effectiveKind"] =
    input.kind === "revoke"
      ? "revoke"
      : input.kind === "amend"
        ? "amend"
        : cardIsAuthorizeOnce
          ? "authorize_once"
          : isArtifactReviewOpinion
            ? "decide"
            : resolvedArtifactKind ?? input.kind ?? matchedOption?.kind ?? "decide";
  const isAuthorizeOnce = effectiveKind !== "revoke" && cardIsAuthorizeOnce;

  let isDeferred = explicitDefer || forceArtifactDefer;
  let effectiveResolution: "confirmed" | "rejected" | "deferred" | undefined = isDeferred ? "deferred" : undefined;
  if (opts?.fromThreadSync) {
    effectiveResolution = input.resolution;
  } else if (!explicitDefer && isAuthorizeOnce && matchedOption) {
    let optIntent = classifyAuthorizeOnceOption(matchedOption);
    const verbatim = input.userVerbatim?.trim();
    const isOptionClick = !verbatim || verbatim === matchedOption.decisionText.trim() || verbatim === matchedOption.label.trim();
    if (optIntent === "confirmed" && !isOptionClick && !isUnambiguousAuthorizeOnceApproval(verbatim)) optIntent = isUnambiguousAuthorizeOnceRejection(verbatim) ? "rejected" : "deferred";
    else if (optIntent === "rejected" && !isOptionClick && !isUnambiguousAuthorizeOnceRejection(verbatim)) optIntent = "deferred";
    else if (optIntent === "confirmed" && input.decision.trim() !== matchedOption.decisionText.trim() && classifyAuthorizeOnceFreeText(input.decision) !== "confirmed") optIntent = "deferred";
    effectiveResolution = optIntent;
    if (optIntent === "deferred") isDeferred = true;
  } else if (!explicitDefer && isAuthorizeOnce) {
    effectiveResolution = input.resolution === "rejected" && (!input.userVerbatim?.trim() || isUnambiguousAuthorizeOnceRejection(input.userVerbatim))
      ? "rejected"
      : classifyAuthorizeOnceFreeText(input.userVerbatim?.trim() || input.decision);
    if (effectiveResolution === "deferred") isDeferred = true;
  } else if (!explicitDefer && !isDeferred && (input.resolution === "rejected" || matchedOption?.resolution === "rejected" || input.intent === "rework" || isExplicitRejectionText(input.userVerbatim ?? input.decision) || (!matchedOption && hasImmediateReworkIntent((input.userVerbatim ?? input.decision).trim())))) {
    effectiveResolution = "rejected";
  }

  // P1-10: Cross-entry revoke/amend targets the active backing receipt when direct decisionId is absent/mirrored.
  let targetDecisionId = decisionId;
  if (
    (effectiveKind === "revoke" || effectiveKind === "amend") &&
    (!existingDirect || existingDirect.status === "revoked") &&
    crossEntry &&
    crossEntry.status !== "revoked"
  ) {
    targetDecisionId = crossEntry.decisionId;
    existingDirect = crossEntry;
  }

  const loc = matchedCompanion && cardIsAcceptArtifact ? matchedCompanion.locator : undefined;
  const artifactRelPath = loc ? loc.artifactRelPath?.trim() : (matchedCompanion?.locator.artifactRelPath?.trim() || input.artifactRelPath);
  const artifactVersion = loc ? loc.artifactVersion?.trim() : (matchedCompanion?.locator.artifactVersion?.trim() || input.artifactVersion);
  const artifactSha256 = loc ? loc.artifactSha256?.trim() : (matchedCompanion?.locator.artifactSha256?.trim() || input.artifactSha256);
  const artifactMtimeMs = loc ? loc.artifactMtimeMs : (matchedCompanion?.locator.artifactMtimeMs ?? input.artifactMtimeMs);

  const existingActive =
    existingDirect && crossEntry && existingDirect.artifactVersion && crossEntry.artifactVersion &&
    compareArtifactVersions(crossEntry.artifactVersion, existingDirect.artifactVersion) === 1
      ? crossEntry
      : (existingDirect ?? crossEntry);

  const isNewInstance = Boolean(
    matchedCompanion &&
      existingActive &&
      existingActive.status !== "revoked" &&
      !sameArtifactDecisionIdentity(matchedCompanion, existingActive) &&
      (isReceiptBoundToDifferentInstance(matchedCompanion, existingActive, { requireApprovalId: true }) ||
        (cardIsAcceptArtifact && artifactVersion && existingActive.artifactVersion &&
          artifactVersion !== existingActive.artifactVersion && compareArtifactVersions(artifactVersion, existingActive.artifactVersion) !== -1)),
  );
  const matchingDeferred =
    existingDeferred && (!matchedCompanion || !isReceiptBoundToDifferentInstance(matchedCompanion, existingDeferred, { requireApprovalId: true }))
      ? existingDeferred
      : undefined;

  // Astra 2-4 / 2.2: Enforce hard target identity binding against companion card / matching receipt BEFORE idempotent hit.
  const boundIdentity =
    effectiveKind === "revoke"
      ? {
          sourceNodeId: matchedCompanion?.locator.nodeId ?? input.targetNodeId,
          sourceThreadId: matchedCompanion?.locator.threadId ?? input.targetThreadId,
          sourceItemId: matchedCompanion?.locator.itemId ?? input.targetItemId,
          targetToolCallId: matchedCompanion?.locator.toolCallId ?? input.targetToolCallId,
          targetApprovalId: isAuthorizeOnce ? (matchedCompanion?.locator.approvalId ?? input.targetApprovalId) : undefined,
        }
      : resolveAuthoritativeTargetIdentity({
          input,
          matchedCompanion,
          existingReceipt: (!isNewInstance && existingActive && existingActive.status !== "revoked" ? existingActive : undefined) ?? matchingDeferred,
          isAuthorizeOnce,
        });
  const requestedArtifactVersion = input.artifactVersion?.trim() || artifactVersion;
  if (
    effectiveKind === "revoke" &&
    existingActive &&
    existingActive.status !== "revoked" &&
    requestedArtifactVersion &&
    existingActive.artifactVersion &&
    compareArtifactVersions(requestedArtifactVersion, existingActive.artifactVersion) === -1
  ) {
    throw httpError(
      409,
      `该成品已有更新版本（${existingActive.artifactVersion}）的验收回执，旧版本（${requestedArtifactVersion}）入口不能撤回新版记录`,
    );
  }

  const buildIdempotentHit = (active: P.MorningDecisionReceipt): Omit<P.MorningDecideResult, "auditId" | "receipt"> => {
    const savedChangeId =
      active.changeId ?? store.morningState?.()[active.decisionId]?.changeId ?? store.morningState?.()[decisionId]?.changeId;
    return {
      decisionId: active.decisionId,
      changeId: savedChangeId ?? "already-decided",
      ...(active.writtenTo ? { writtenTo: active.writtenTo } : {}),
      ...(active.fallbackReason ? { fallbackReason: active.fallbackReason } : {}),
      alreadyDecided: true,
      decisionReceipt: savedChangeId ? { ...active, changeId: savedChangeId } : active,
    };
  };

  let idempotentHit: Omit<P.MorningDecideResult, "auditId" | "receipt"> | undefined;
  if (effectiveKind !== "amend" && effectiveKind !== "revoke" && existingActive && existingActive.status !== "revoked") {
    let isNewVersion = isNewInstance;
    if (!isNewVersion && artifactVersion && existingActive.artifactVersion && artifactVersion !== existingActive.artifactVersion) {
      const cmp = compareArtifactVersions(artifactVersion, existingActive.artifactVersion);
      isNewVersion = cmp === 1 || cmp === null;
    }
    if (!isNewVersion) idempotentHit = buildIdempotentHit(existingActive);
  } else if (
    effectiveKind === "amend" &&
    existingActive &&
    existingActive.status !== "revoked" &&
    !isNewInstance &&
    requestedArtifactVersion &&
    existingActive.artifactVersion &&
    compareArtifactVersions(requestedArtifactVersion, existingActive.artifactVersion) === -1
  ) {
    idempotentHit = buildIdempotentHit(existingActive);
  }

  const requiresHighRiskConfirm = Boolean(
    input.requiresHighRiskConfirm ||
      matchedOption?.requiresHighRiskConfirm ||
      (!matchedOption && matchedCompanion?.options.some((o) => o.requiresHighRiskConfirm && o.resolution !== "rejected" && o.resolution !== "deferred")),
  );
  const changesApproval = isAuthorizeOnce && (effectiveResolution === "confirmed" || effectiveResolution === "rejected");
  if (!idempotentHit && !isDeferred && changesApproval && opts?.callerCanAuthorize !== undefined && opts.callerCanAuthorize !== true) throw httpError(403, "请由本人在桌面端审批");
  const isDirectionAckRecordOnly = !isAuthorizeOnce && !matchedOption && input.intent === "record" && MORNING_ACKNOWLEDGE_RE.test((input.userVerbatim ?? input.decision).trim());
  const highRiskApproved = opts?.gavelApproved !== undefined ? opts.gavelApproved === true : input.highRiskConfirmed === true;
  if (!idempotentHit && !isDeferred && !isDirectionAckRecordOnly && !opts?.fromThreadSync && effectiveKind !== "revoke" && effectiveKind !== "reject_artifact" && effectiveResolution !== "rejected" && requiresHighRiskConfirm && (!isAuthorizeOnce || effectiveResolution === "confirmed") && !highRiskApproved) {
    throw Object.assign(httpError(opts?.gavelApproved !== undefined ? 428 : 409, "该单次授权涉及费用或高风险操作，需本人落槌确认后再提交"), {
      code: "HIGH_RISK_CONFIRM_REQUIRED",
      ...(opts?.gavelApproved !== undefined ? { highRiskRequired: true } : {}),
    });
  }

  if (!idempotentHit && !isDeferred && !isArtifactReviewOpinion && (effectiveKind === "accept_artifact" || (effectiveKind === "amend" && cardIsAcceptArtifact && !isArtifactRejectIntent))) {
    assertArtifactAcceptanceAllowed({
      artifactRelPath, artifactVersion, artifactSha256, artifactMtimeMs,
      finalizedAt: companionCtx?.companion.finalizedAt,
      projectId: matchedCompanion?.locator.projectId,
      projectName: loc ? matchedCompanion?.locator.projectName : (matchedCompanion?.locator.projectName ?? input.projectName),
      nodeId: boundIdentity.sourceNodeId, threadId: boundIdentity.sourceThreadId,
      resolveWorkspaceDir: opts?.resolveWorkspaceDir, callerCanAuthorize: opts?.callerCanAuthorize,
    });
  }

  let subQuestionClause = input.subQuestionClause ?? matchedCompanion?.subQuestionClause;
  let answeredSubQuestionClauses: string[] | undefined;
  let subQuestionId = input.subQuestionId ?? matchedCompanion?.subQuestionId;
  let overviewDecisionId = explicitReproposal ? undefined : input.overviewDecisionId ?? matchedCompanion?.overviewDecisionId;
  let inferredCoveredSubIds: string[] | undefined;
  let overviewScopeMode: "all" | "partial" | "unknown" | undefined;
  let remainingOverviewClause = input.remainingOverviewClause ?? matchedOption?.remainingOverviewClause;

  if (!isDeferred && !isAuthorizeOnce && !cardIsAcceptArtifact && !opts?.fromThreadSync && effectiveKind !== "revoke") {
    const hasSubQuestion = subQuestionClause || subQuestionId || input.coveredSubQuestionIds?.length || matchedOption?.coveredSubQuestionIds?.length;
    if (!hasSubQuestion && effectiveKind !== "amend") {
      const inferred = resolveOverviewScopeFromStore(store, decisionId, input.decision, input.reportDate, {
        overviewDecisionId,
        projectName: input.projectName ?? matchedCompanion?.locator.projectName,
        companionTitle: matchedCompanion?.title,
      });
      if (inferred) {
        if (inferred.deferredOnly) {
          isDeferred = true;
          effectiveResolution = "deferred";
        } else {
          overviewScopeMode = inferred.mode;
          if (inferred.mode === "partial" && inferred.clauses.length > 0) {
            answeredSubQuestionClauses = inferred.clauses;
            subQuestionClause = inferred.clauses.join("、");
            if (inferred.remainingText !== undefined && remainingOverviewClause === undefined) remainingOverviewClause = inferred.remainingText;
            if (!overviewDecisionId) overviewDecisionId = decisionId;
            if (inferred.companionMatches.length === 1 && !subQuestionId && inferred.companionMatches[0]?.subQuestionId) {
              subQuestionId = inferred.companionMatches[0].subQuestionId;
            } else if (inferred.companionMatches.length > 1) {
              inferredCoveredSubIds = inferred.companionMatches.map((m) => m.subQuestionId).filter((v): v is string => Boolean(v));
            }
          }
        }
      }
    } else if (!matchedOption && isDeferralOnlyAnswer(input.decision)) {
      isDeferred = true;
      effectiveResolution = "deferred";
    }
  }

  return {
    decisionId, targetDecisionId, decisionText: input.decision, nowIso, day, allReceipts, companionCtx, matchedCompanion,
    effectiveKind, isAuthorizeOnce, isDeferred, isAcceptArtifact: cardIsAcceptArtifact, isArtifactRejectIntent, isArtifactReviewOpinion, effectiveResolution,
    projectName: input.projectName ?? matchedCompanion?.locator.projectName,
    projectCardPathInput: input.projectCardPath !== undefined ? input.projectCardPath : matchedCompanion?.locator.projectCardPath,
    overviewDecisionId, overviewScopeMode, subQuestionId, subQuestionClause, answeredSubQuestionClauses,
    coveredSubQuestionIds: input.coveredSubQuestionIds ?? matchedOption?.coveredSubQuestionIds ?? inferredCoveredSubIds,
    remainingOverviewClause,
    scopeNote: input.scopeNote ?? matchedOption?.scopeNote ?? (isAuthorizeOnce && !isDeferred ? "仅限本次请求，不写入长期规则" : isArtifactReviewOpinion ? "已记录验收意见，对外发布或高危动作另行确认" : undefined),
    artifactRelPath, artifactVersion, artifactSha256, artifactMtimeMs,
    sourceNodeId: boundIdentity.sourceNodeId, sourceThreadId: boundIdentity.sourceThreadId, sourceItemId: boundIdentity.sourceItemId,
    targetToolCallId: boundIdentity.targetToolCallId, targetApprovalId: boundIdentity.targetApprovalId,
    existingDirect, existingDeferred, isNewInstance, idempotentHit,
  };
}

export function executeRevokeDecision(
  store: MarkdownStore,
  meta: ResolvedDecisionMeta,
  input: z.infer<typeof P.MorningDecideRequest>,
): Omit<P.MorningDecideResult, "auditId" | "receipt"> {
  const { targetDecisionId, existingDirect, existingDeferred, allReceipts, matchedCompanion, projectName, subQuestionClause, nowIso, day } = meta;
  if ((!existingDirect || existingDirect.status === "revoked") && existingDeferred) {
    const defId = existingDeferred.decisionId || targetDecisionId;
    const files: Array<{ relPath: string; content: string; expectedFileHash?: string }> = [];
    const recentRaw = store.readOptional("最近动态.md");
    if (recentRaw !== null) {
      const nl = recentRaw.includes("\r\n") ? "\r\n" : "\n", lines = recentRaw.split(/\r?\n/);
      const title = oneLineDecisionText(existingDeferred.subQuestionClause ?? existingDeferred.sourceText ?? matchedCompanion?.title ?? "");
      if (removeBulletFromLines(lines, defId, title, { allowUntagged: false }).changed) {
        const uIdx = lines.findIndex((line) => /^>\s*更新[：:]/.test(line));
        if (uIdx >= 0) lines[uIdx] = lines[uIdx].replace(/^(\s*>\s*更新[：:]\s*).*$/, `$1${day}`);
        files.push({ relPath: "最近动态.md", content: lines.join(nl), expectedFileHash: hashContent(recentRaw) });
      }
    }
    const removeIds = [targetDecisionId, defId, meta.decisionId];
    const deferredRemoval = buildDeferredLedgerRemovalEdit(store, removeIds, nowIso);
    if (deferredRemoval) files.push(deferredRemoval);
    const { snoozeUntil: _su, ...defBase } = existingDeferred;
    const revokedDeferredReceipt: P.MorningPersistedDecisionReceipt = {
      ...defBase, decisionId: defId, decisionRev: (existingDirect?.decisionRev ?? 0) + 1, status: "revoked", decisionText: oneLineDecisionText(input.decision),
      ...(input.reason?.trim() ? { reason: oneLineDecisionText(input.reason) } : {}),
      projectName: existingDeferred.projectName ?? projectName, revokedAt: nowIso,
    };
    const ledgerWrite = buildLedgerEdit(store, allReceipts, defId, revokedDeferredReceipt, nowIso, removeIds);
    files.push(ledgerWrite.edit);
    guardDecisionFiles(files);
    const change = store.applyBatchChanges(files, { by: "user", summary: `撤回晨间暂缓 ${defId}` });
    return { decisionId: defId, changeId: change.changeId, ...(existingDeferred.writtenTo ? { writtenTo: existingDeferred.writtenTo } : {}), ...(change.kbSync ? { kbSync: change.kbSync } : {}), decisionReceipt: { ...ledgerWrite.receipt, changeId: change.changeId } };
  }
  if (!existingDirect) throw httpError(409, "未找到可撤回的决定回执");
  if (existingDirect.status === "revoked") {
    return {
      decisionId: targetDecisionId,
      changeId: existingDirect.changeId ?? "already-revoked",
      ...(existingDirect.writtenTo ? { writtenTo: existingDirect.writtenTo } : {}),
      alreadyDecided: true,
      decisionReceipt: existingDirect,
    };
  }
  const revokeTitle = oneLineDecisionText(existingDirect.subQuestionClause ?? subQuestionClause ?? matchedCompanion?.title ?? "");
  let extractedTitle: string | undefined;
  const files: Array<{ relPath: string; content: string; expectedFileHash?: string }> = [];
  const isValidHistoryDoc = (v?: string | null): v is string =>
    Boolean(v && (v === "最近动态.md" || /^项目卡-[^/]+\.md$/.test(v)));
  const exactScanDocs = Array.from(
    new Set<string>(
      [existingDirect.writtenTo, existingDirect.projectCardPath ?? undefined, "最近动态.md"].filter(isValidHistoryDoc),
    ),
  );
  const expectedVerbatim = existingDirect.userVerbatim ?? existingDirect.decisionText;
  const stripBulletFromDoc = (relPath: string, allowUntagged: boolean): boolean => {
    const content = store.readOptional(relPath);
    if (content === null) return false;
    const newline = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const removed = removeBulletFromLines(lines, targetDecisionId, revokeTitle, { allowUntagged, expectedVerbatim });
    if (!removed.changed) return false;
    if (!extractedTitle && removed.extractedTitle) extractedTitle = removed.extractedTitle;
    const uIdx = lines.findIndex((line) => /^>\s*更新[：:]/.test(line));
    if (uIdx >= 0) lines[uIdx] = lines[uIdx].replace(/^(\s*>\s*更新[：:]\s*).*$/, `$1${day}`);
    files.push({ relPath, content: lines.join(newline), expectedFileHash: hashContent(content) });
    return true;
  };
  let exactMatchedAny = false;
  for (const relPath of exactScanDocs) {
    if (stripBulletFromDoc(relPath, false)) exactMatchedAny = true;
  }
  if (!exactMatchedAny && isValidHistoryDoc(existingDirect.writtenTo)) {
    stripBulletFromDoc(existingDirect.writtenTo, true);
  }
  const priorOverview = findPriorOverviewEntryFromHistory(store, targetDecisionId, existingDirect.changeId);
  const restoreProject = priorOverview?.projectName ?? existingDirect.projectName ?? projectName;
  const restoreClause = priorOverview?.rawText ?? existingDirect.subQuestionClause ?? existingDirect.sourceText ?? extractedTitle ?? matchedCompanion?.title;
  const overviewText = store.readOptional("总览.md");
  if (
    overviewText !== null && restoreProject && restoreClause &&
    (priorOverview || existingDirect.overviewDecisionId || existingDirect.subQuestionClause ||
      existingDirect.status === "decided" || existingDirect.status === "authorized_once" ||
      existingDirect.status === "artifact_accepted" || existingDirect.status === "artifact_rejected")
  ) {
    const explicitRestoreId =
      priorOverview?.explicitDecisionId ??
      resolveExplicitOverviewRestoreId(existingDirect, restoreProject, restoreClause, Boolean(matchedCompanion));
    const restored = restoreOverviewAwaitingClause(overviewText, restoreProject, restoreClause, day, explicitRestoreId, {
      projectCardPath: existingDirect.projectCardPath ?? matchedCompanion?.locator.projectCardPath,
    });
    if (restored !== null) files.push({ relPath: "总览.md", content: restored, expectedFileHash: hashContent(overviewText) });
  }
  const { followUp: _clearedFollowUp, ...existingWithoutFollowUp } = existingDirect;
  const revokedReceipt: P.MorningPersistedDecisionReceipt = {
    ...existingWithoutFollowUp,
    decisionRev: (existingDirect.decisionRev ?? 0) + 1,
    status: "revoked",
    resolution: existingDirect.resolution === "deferred" ? undefined : existingDirect.resolution,
    decisionText: oneLineDecisionText(input.decision),
    ...(input.reason?.trim() ? { reason: oneLineDecisionText(input.reason) } : {}),
    revokedAt: nowIso,
  };
  const removeDeferredIds = [targetDecisionId, meta.decisionId, ...(existingDeferred?.decisionId ? [existingDeferred.decisionId] : [])];
  const ledgerWrite = buildLedgerEdit(store, allReceipts, targetDecisionId, revokedReceipt, nowIso, removeDeferredIds);
  files.push(ledgerWrite.edit);
  const deferredRemoval = buildDeferredLedgerRemovalEdit(store, removeDeferredIds, nowIso);
  if (deferredRemoval) files.push(deferredRemoval);
  guardDecisionFiles(files);
  const change = store.applyBatchChanges(files, { by: "user", summary: `撤回晨间决定 ${targetDecisionId}` });
  return {
    decisionId: targetDecisionId,
    changeId: change.changeId,
    ...(existingDirect.writtenTo ? { writtenTo: existingDirect.writtenTo } : {}),
    ...(change.kbSync ? { kbSync: change.kbSync } : {}),
    decisionReceipt: { ...ledgerWrite.receipt, changeId: change.changeId },
  };
}

export { buildOverviewClauseEdit } from "./overviewClauseEdit";

export function extractAuthenticReworkNote(
  reason?: string, userVerbatim?: string, decision?: string, hasOptionId = false,
): string | undefined {
  const note = reason?.trim() || userVerbatim?.trim();
  if (!note || (!reason?.trim() && hasOptionId && note === decision?.trim())) return undefined;
  const label = note.normalize("NFKC").replace(/[\s。.!！]+/g, "");
  return /^(?:退回修改|还要改|退回返工|退回|不通过|驳回|拒绝验收)(?:\(不通过\))?$/.test(label) ? undefined : note;
}

function isNonUserAuthorizedThreadEvent(p: { canAuthorize?: unknown; creationSource?: unknown; createdBy?: unknown }): boolean {
  if (p.canAuthorize === false || (p.creationSource !== undefined && p.creationSource !== "user")) return true;
  const by = typeof p.createdBy === "string" ? p.createdBy.trim() : "";
  return by === "decision_delivery" || by.startsWith("agent:");
}

/**
 * Reverse-sync an answer or approval made directly in the original thread back into
 * `晨报/decisions.companion.json` and `总览.md` / Project Card when uniquely matched.
 */
export async function syncThreadResolutionToMorningDecisions(
  ctx: ThreadResolutionSyncContext,
  event: ThreadResolutionSyncEvent,
): Promise<Omit<P.MorningDecideResult, "auditId" | "receipt"> | null> {
  if (!ctx.memory || !event.threadId || !event.answerText.trim()) return null;
  if (isNonUserAuthorizedThreadEvent(event)) return null;
  const allReceipts = readMorningDecisionReceipts(ctx.memory);
  const seenIds = new Set<string>();
  const matches: Array<{ companion: P.MorningCompanion; decision: P.MorningCompanionDecision }> = [];

  for (const { companion } of listFinalizedCompanions(ctx.memory)) {
    const siblingIds = new Set(companion.featuredDecisions.map((x) => x.decisionId));
    for (const d of companion.featuredDecisions) {
      if (seenIds.has(d.decisionId)) continue;
      seenIds.add(d.decisionId);
      if (d.locator.threadId !== event.threadId) continue;
      const existing = resolveCompanionReceipt(d, allReceipts, siblingIds);
      if (existing && existing.status !== "revoked" && existing.status !== "deferred") continue;
      if (event.kind === "question") {
        if (d.category === "authorize_once" || d.category === "accept_artifact") continue;
        if (!event.toolCallId) continue;
        if (d.locator.toolCallId !== event.toolCallId && d.locator.itemId !== event.toolCallId) continue;
        matches.push({ companion, decision: d });
      } else {
        // P0-01: Reverse-sync of approval events ONLY matches `authorize_once` companion cards.
        if (d.category !== "authorize_once") continue;
        if (!event.approvalId) continue;
        if (d.locator.approvalId === event.approvalId) {
          matches.push({ companion, decision: d });
        }
      }
    }
  }

  if (matches.length !== 1) return null;
  const { companion, decision } = matches[0];
  const { MorningService } = await import("./morningReport");
  const decideInput = P.MorningDecideRequest.parse({
    source: "companion", reportDate: companion.date, decisionId: decision.decisionId,
    decision: event.answerText.trim(), userVerbatim: event.answerText.trim(),
    ...(event.rejected ? { resolution: "rejected" as const } : { resolution: "confirmed" as const, highRiskConfirmed: true }),
    kind: decision.category === "authorize_once" ? "authorize_once" : "decide",
  });
  const delivery: P.MorningThreadDeliveryReceipt = {
    attempted: true, delivered: true, nodeId: ctx.machine.machineId, threadId: event.threadId,
    deliveryKind: event.kind === "question" ? "question_answer" : "approval_resolution",
  };
  const out = new MorningService(ctx.memory, ctx.ledger).decide(decideInput, delivery, { fromThreadSync: true });
  if (!out.alreadyDecided) {
    await ctx.memory.flushPending?.();
    ctx.publishMemory?.("decide_morning_item", true);
  }
  return out;
}

/** Normalize raw kernel event-bus payloads from `thread.question_answered` / `thread.approval_resolved`. */
export async function syncThreadBusEventToMorning(
  ctx: ThreadResolutionSyncContext,
  kind: "question" | "approval",
  raw: unknown,
): Promise<void> {
  if ((ctx.dir && isReadOnlyMachine(ctx.dir)) || !ctx.memory) return;
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (isNonUserAuthorizedThreadEvent(p)) return;
  const threadId = typeof p.threadId === "string" ? p.threadId : "";
  if (!threadId) return;
  if (kind === "question") {
    const toolCallId = typeof p.toolCallId === "string" ? p.toolCallId : undefined;
    const answers = Array.isArray(p.answers)
      ? p.answers.map((a) => {
          const rec = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
          const opts = Array.isArray(rec.selectedOptions) ? rec.selectedOptions.map(String) : [];
          const custom = typeof rec.customText === "string" ? rec.customText.trim() : "";
          return [...opts, ...(custom ? [custom] : [])].join("、");
        }).filter(Boolean).join(" / ")
      : "";
    const answerText = (typeof p.answerText === "string" && p.answerText.trim()) || (typeof p.text === "string" && p.text.trim()) || answers || "已在原对话回答";
    await syncThreadResolutionToMorningDecisions(ctx, { kind: "question", threadId, toolCallId, answerText });
    return;
  }
  const approvalId = typeof p.approvalId === "string" ? p.approvalId : undefined;
  const optionKind = typeof p.optionKind === "string" ? p.optionKind : "";
  const optionId = typeof p.optionId === "string" ? p.optionId : "";
  const rejected = typeof p.rejected === "boolean"
    ? p.rejected
    : p.cancelled === true || p.resolution === "rejected" || (optionKind ? optionKind.includes("reject") : /reject|deny|cancel/i.test(optionId));
  const answerText = (typeof p.answerText === "string" && p.answerText.trim()) || (typeof p.optionName === "string" && p.optionName.trim()) || (rejected ? "已在原对话拒绝" : "已在原对话允许本次");
  await syncThreadResolutionToMorningDecisions(ctx, { kind: "approval", threadId, approvalId, answerText, rejected });
}
