import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { createModuleStorage, withBoundedFileLock, type SyncOnlyResult } from "../../infra/gateway/moduleStorage";
import {
  CascadeCorrectionInputSchema, EvolutionAppliedArtifactSchema, EvolutionEntrySchema, EvolutionLedgerDocSchema,
  type EvolutionAppliedArtifact,
  RecordOpportunityInputSchema, RecordReworkInputSchema, ReworkOccurrenceSchema,
  type CascadeCorrectionInput, type EvolutionEntry, type RecordOpportunityInput, type RecordReworkInput,
} from "../../shared/contracts/evolution";
import { resolveEvolutionHotConfig } from "../../shared/contracts/unifiedConfig";
import { redactSecrets } from "../../shared/redaction";
import { shanghaiDayString } from "../alerts/alertStateStore";
import { httpError, type IndexDb } from "../db";
import { listProjectFacts, markProjectFactsNeedsRecheck, verifiedReceiptText, verifyDirectQuoteItem, type TranscriptReader } from "../memory/projectFactStore";

const file = "rework-evolution.json";
const dayMs = 24 * 60 * 60 * 1000;
const proposalDays = 7;

const ReworkOccurrence2kSchema = ReworkOccurrenceSchema.extend({
  ownerQuote: z.string().trim().min(1).max(2000),
});
const EvolutionEntry2kSchema = EvolutionEntrySchema.extend({
  summary: z.string().trim().min(1).max(2000),
  occurrences: z.array(ReworkOccurrence2kSchema).max(64).default([]),
});
const RecordReworkInput2kSchema = RecordReworkInputSchema.extend({
  summary: z.string().trim().min(1).max(2000),
  ownerQuote: z.string().trim().min(1).max(2000),
});
const EvolutionAppliedArtifact2kSchema = EvolutionAppliedArtifactSchema.extend({
  summary: z.string().trim().min(1).max(2000),
});

const FrozenCrossProjectProposalSchema = z.object({
  issueKey: z.string().trim().min(1).max(160),
  baseKey: z.string().trim().min(1).max(160),
  memberRecordIds: z.array(z.string().trim().min(1).max(160)).min(2).max(64),
  memberIssueKeys: z.array(z.string().trim().min(1).max(160)).default([]),
  projects: z.array(z.object({
    projectId: z.string().trim().min(1).max(160),
    projectName: z.string().trim().min(1).max(200),
  })).default([]),
  evidenceSnapshot: z.array(ReworkOccurrence2kSchema).max(64).default([]),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(2000),
  temporalKind: EvolutionEntrySchema.shape.temporalKind,
  riskLevel: EvolutionEntrySchema.shape.riskLevel,
  highRiskDomain: EvolutionEntrySchema.shape.highRiskDomain,
  requiresOwnerGavel: z.boolean().default(false),
  status: z.enum(["candidate", "approved", "archived", "expired"]),
  proposedMondayDay: z.string().trim().min(1).max(32),
  expiresAt: z.string().trim().min(1).max(64),
  deliveredAt: z.string().trim().min(1).max(64),
  updatedAt: z.string().trim().min(1).max(64),
  archivedReason: z.string().max(400).optional(),
  lastAppliedArtifactPath: z.string().min(1).optional(),
  lastAppliedReceipt: z.string().min(1).optional(),
});
type FrozenCrossProjectProposal = z.infer<typeof FrozenCrossProjectProposalSchema>;

const ledgerSchema = EvolutionLedgerDocSchema.extend({
  entries: z.array(z.preprocess(raw => {
    if (raw && typeof raw === "object" && "updatedAt" in raw && !("lastVerified" in raw)) {
      return { ...raw, lastVerified: raw.updatedAt };
    }
    return raw;
  }, EvolutionEntry2kSchema)).default([]),
  crossProjectProposals: z.array(FrozenCrossProjectProposalSchema).default([]),
});
type Ledger = z.infer<typeof ledgerSchema>;

export function readEvolutionHotConfig(dir: string) {
  return isUnifiedConfigInitialized(dir)
    ? resolveEvolutionHotConfig(readCommittedUnifiedConfig(dir).domains["runtime-and-automation"])
    : resolveEvolutionHotConfig();
}

function timestamp(at?: string) {
  const ms = at ? Date.parse(at) : Date.now();
  if (!Number.isFinite(ms)) throw httpError(400, "时间无效");
  return new Date(ms).toISOString();
}

function transact<T>(dir: string, nowMs: number, fn: (doc: Ledger, now: string) => SyncOnlyResult<T>, readOnly = false) {
  const storage = createModuleStorage(dir, "evolution");
  const now = new Date(nowMs).toISOString();
  const run = () => {
    const doc = storage.readJson(file, ledgerSchema) ?? ledgerSchema.parse({ updatedAt: now });
    const before = readOnly ? undefined : JSON.stringify(doc);
    const result = fn(doc, now);
    if (!readOnly && before !== JSON.stringify(doc)) {
      doc.updatedAt = now;
      storage.writeJson(file, ledgerSchema.parse(doc));
    }
    return result;
  };
  if (readOnly) return run();
  storage.ensure();
  return withBoundedFileLock<T>(storage.resolve(file + ".lock"), run);
}

function findEntry(doc: Ledger, issueKey: string) {
  const entry = doc.entries.find(e => e.issueKey === issueKey);
  if (!entry) throw httpError(404, "未找到返工条目");
  return entry;
}

function changeStatus(entry: EvolutionEntry, status: EvolutionEntry["status"], now: string) {
  delete entry.keptActive;
  entry.status = status;
  entry.updatedAt = now;
  if (status !== "candidate" && status !== "expired") {
    delete entry.proposedMondayDay;
    delete entry.expiresAt;
  }
  return entry;
}

function archive(doc: Ledger, now: string, days: number) {
  const archived: EvolutionEntry[] = [];
  for (const entry of doc.entries) {
    if (entry.sourceKind !== "ai_inference" || !["active", "candidate", "needs_recheck"].includes(entry.status)) continue;
    const verified = Date.parse(entry.lastVerified);
    const baseline = Number.isFinite(verified) ? verified : Date.parse(entry.updatedAt);
    if (!(Date.parse(now) - baseline > days * dayMs)) continue;
    entry.archivedReason = `AI 推断超过 ${days} 天未核实`;
    archived.push(changeStatus(entry, "archived", now));
  }
  return archived;
}

function expire(doc: Ledger, now: string) {
  const expired: EvolutionEntry[] = [];
  const nowMs = Date.parse(now);
  const frozenExpiredMemberIds = new Set<string>();
  for (const proposal of doc.crossProjectProposals) {
    if (proposal.status !== "candidate" || !(Date.parse(proposal.expiresAt) <= nowMs)) continue;
    proposal.status = "expired";
    proposal.updatedAt = now;
    const memberSet = new Set(proposal.memberRecordIds);
    for (const entry of doc.entries) {
      if (!memberSet.has(entry.id) || entry.status !== "candidate") continue;
      frozenExpiredMemberIds.add(entry.id);
      expired.push(changeStatus(entry, "expired", now));
    }
  }
  const activeFrozenMemberIds = new Set(
    doc.crossProjectProposals
      .filter(p => p.status === "candidate" && Date.parse(p.expiresAt) > nowMs)
      .flatMap(p => p.memberRecordIds),
  );
  for (const entry of doc.entries) {
    if (frozenExpiredMemberIds.has(entry.id) || activeFrozenMemberIds.has(entry.id)) continue;
    if (entry.status !== "candidate" || !entry.expiresAt || !(Date.parse(entry.expiresAt) <= nowMs)) continue;
    expired.push(changeStatus(entry, "expired", now));
  }
  return expired;
}

function highRisk(entry: EvolutionEntry) {
  return entry.requiresOwnerGavel || entry.riskLevel === "high" || !!entry.highRiskDomain;
}

function linkedIssue(doc: Ledger, projectId?: string, decisionIds: readonly string[] = []) {
  if (!projectId || !decisionIds.length) return;
  return doc.entries.find(e => e.projectId === projectId && !["archived", "expired", "retired"].includes(e.status) &&
    decisionIds.some(id => e.issueKey === id || e.issueKey === projectId + ":" + id || e.sourceRefs.includes("decision:" + id)));
}

export function recordReworkOccurrence(dir: string, input: RecordReworkInput, deps?: {
  db?: IndexDb; store?: TranscriptReader; callerIsOwner?: boolean; decisionIds?: string[];
}) {
  const body = RecordReworkInput2kSchema.parse(input);
  if (deps?.callerIsOwner === false) body.sourceKind = "ai_inference";
  if (body.sourceKind === "owner_quote" && deps?.store) {
    const item = verifyDirectQuoteItem(body.threadId, body.itemId, deps.db, deps.store);
    if (item?.type !== "user" || !item.text?.trim()) body.sourceKind = "ai_inference";
    else {
      if (item.createdAt && Number.isFinite(Date.parse(item.createdAt))) body.at = item.createdAt;
      body.ownerQuote = item.text.trim().slice(0, 2000);
    }
  } else if (body.sourceKind === "verified_receipt" && deps?.store) {
    const text = verifiedReceiptText(deps.store, body.threadId, body.itemId, deps.db, body.projectId);
    if (!text) body.sourceKind = "ai_inference";
    else body.ownerQuote = text.slice(0, 2000);
  }
  return appendReworkOccurrence(dir, body, deps?.decisionIds);
}

function appendReworkOccurrence(dir: string, body: z.output<typeof RecordReworkInput2kSchema>, ids: string[] = []) {
  const effectiveSourceKind = body.sourceKind;
  const inference = effectiveSourceKind === "ai_inference";
  const nowMs = Date.now();
  const parsedAt = timestamp(body.at);
  const at = inference && Date.parse(parsedAt) > nowMs ? new Date(nowMs).toISOString() : parsedAt;
  const config = readEvolutionHotConfig(dir);
  const minCount = Math.max(2, config.reworkMinCount);
  return transact(dir, nowMs, (doc, now) => {
    const linked = linkedIssue(doc, body.projectId, ids);
    if (linked) body.issueKey = linked.issueKey;
    let entry = linked ?? doc.entries.find(e => e.issueKey === body.issueKey);
    if (entry?.projectId && body.projectId && entry.projectId !== body.projectId) {
      if (!ids.includes(body.issueKey)) throw httpError(409, "返工事项属于其他项目");
      body.issueKey = body.projectId + ":" + body.issueKey;
      entry = doc.entries.find(e => e.issueKey === body.issueKey);
      if (entry && entry.projectId !== body.projectId) throw httpError(409, "返工事项属于其他项目");
    }
    const decisionRefs = ids.map(id => "decision:" + id);
    const permanent = entry?.temporalKind === "permanent_rule" || body.temporalKind === "permanent_rule";
    if (inference && permanent) throw httpError(400, "AI 推断不得直接晋升为永久规则 permanent_rule");
    const duplicate = entry?.occurrences.some(o => o.threadId === body.threadId && o.itemId === body.itemId);
    const upgrade = entry?.sourceKind === "ai_inference" && !inference;
    if (entry && duplicate && !upgrade) {
      if (!inference && decisionRefs.length) entry.sourceRefs = [...new Set([...entry.sourceRefs, ...decisionRefs])].slice(0, 64);
      return entry;
    }
    const reopen = entry?.status === "archived" || entry?.status === "expired";
    if (entry?.status === "retired" || (reopen && inference)) throw httpError(409, "条目已关闭，请另建返工事项");
    if (!entry) {
      entry = EvolutionEntry2kSchema.parse({
        ...body, id: randomUUID(), createdAt: now, updatedAt: now, lastVerified: at,
        title: redactSecrets(body.title), summary: redactSecrets(body.summary),
      });
      doc.entries.push(entry);
    } else if (reopen || upgrade) {
      // Inferred quotes cannot count as human evidence after an upgrade.
      entry.sourceKind = effectiveSourceKind;
      entry.title = redactSecrets(body.title);
      entry.summary = redactSecrets(body.summary);
      entry.occurrences = [];
      entry.sourceRefs = [];
      entry.opportunityCount = 0;
      if (reopen) {
        delete entry.archivedReason;
        changeStatus(entry, "active", now);
      }
    } else if (inference && entry.sourceKind !== "ai_inference") {
      throw httpError(409, "推断不能覆盖已核实的返工证据");
    }
    // Mixed evidence must never label a receipt as the owner's words.
    if (effectiveSourceKind === "verified_receipt") entry.sourceKind = effectiveSourceKind;
    if (body.highRiskDomain) entry.highRiskDomain = body.highRiskDomain;
    if (highRisk(entry) || body.riskLevel === "high") {
      entry.riskLevel = "high";
      entry.requiresOwnerGavel = true;
    }
    if (permanent) entry.temporalKind = "permanent_rule";
    entry.sourceRefs = [...new Set([...entry.sourceRefs, ...body.sourceRefs, ...decisionRefs])];
    if (entry.sourceRefs.length > 64 || entry.occurrences.length >= 64) throw httpError(409, "返工证据已达契约容量上限");
    entry.occurrences.push({
      id: randomUUID(), threadId: body.threadId, itemId: body.itemId, at,
      ownerQuote: redactSecrets(body.ownerQuote), projectId: body.projectId, projectName: body.projectName,
    });
    if (!inference) entry.lastVerified = at;
    entry.reworkFreeCount = 0;
    entry.updatedAt = now;
    if (entry.status === "needs_recheck") return entry;
    if (entry.status === "approved" || entry.status === "pending_retire") return changeStatus(entry, "active", now);
    return changeStatus(entry, entry.occurrences.length >= minCount ? "candidate" : "active", now);
  });
}

// An unqualified id can match any source. Explicit namespaces keep identically
// named documents, threads, items and project facts independent.
function parseSource(raw: string) {
  const text = raw.trim().replace(/^syn:\/\//i, "");
  const prefix = /^(threads?|documents?|docs?|items?|facts?)[:/]+/i.exec(text);
  const kind = prefix?.[1].toLowerCase().replace(/s$/, "").replace("document", "doc");
  const id = text.slice(prefix?.[0].length ?? 0);
  return { kind, id: kind === "doc" ? id : id.replace(/(?:\/items?\/|#item:|:item:)/i, "#") };
}

function matchesSource(ref: ReturnType<typeof parseSource>, threadId?: string, itemId?: string) {
  return ((!ref.kind || ref.kind === "thread") &&
    (ref.id === threadId || (!!threadId && !!itemId && ref.id === threadId + "#" + itemId))) ||
    ((!ref.kind || ref.kind === "item") && ref.id === itemId);
}

function matchesReference(ref: ReturnType<typeof parseSource>, raw: string) {
  const target = parseSource(raw);
  if (target.id === ref.id && (!ref.kind || !target.kind || ref.kind === target.kind)) return true;
  if (target.kind === "doc") return (!ref.kind || ref.kind === "doc") && target.id.split("#")[0] === ref.id;
  if (target.kind && target.kind !== "thread") return false;
  const [thread, item] = target.id.split("#");
  return !!item && matchesSource(ref, thread, item);
}

function recheckLines(dir: string, doc: Ledger) {
  const lines = doc.entries.filter(e => e.status === "needs_recheck")
    .map(e => `- 待重核 [${e.issueKey}] ${e.title} ｜ ${e.needsRecheckReason}`);
  for (const fact of listProjectFacts(dir)) {
    if (!fact.needsRecheck) continue;
    lines.push(`- 项目事实待重核 [${fact.id}] ${fact.projectId}/${fact.topicKey} ｜ ${fact.needsRecheckReason ?? "本人已纠偏"}`);
  }
  return lines;
}

export function cascadeOwnerCorrection(dir: string, input: CascadeCorrectionInput, db?: IndexDb) {
  const { sourceRef, decisionId: explicitDecisionIdRaw, correctionReason, correctedAt } = CascadeCorrectionInputSchema.parse(input);
  const reason = redactSecrets(correctionReason);
  const ref = parseSource(sourceRef);
  if (!ref.id) throw httpError(400, "来源引用不能为空");
  return transact(dir, Date.parse(timestamp(correctedAt)), (doc, now) => {
    const explicitDecisionId = explicitDecisionIdRaw?.trim() || undefined;
    const isBareThreadRef = ref.kind === "thread" && !ref.id.includes("#");
    // A card without a thread can still point at a recorded decision or an exact notification.
    // When an explicit decisionId is paired with a bare thread:<id> ref, prefer precise matching so unrelated items on the same thread are not swept.
    const decisionId = explicitDecisionId ?? (!ref.kind ? ref.id : undefined);
    const bareDecisionId = decisionId?.replace(/^decision:/i, "") || undefined;
    const issueKey = bareDecisionId?.startsWith("evo:") ? bareDecisionId.replace(/^evo:(?:retire:)?/, "") : undefined;
    const decisionCandidates = new Set<string>();
    if (decisionId) decisionCandidates.add(decisionId);
    if (bareDecisionId) decisionCandidates.add(bareDecisionId);
    const useThreadRefMatch = !(isBareThreadRef && Boolean(explicitDecisionId));
    const dedupKeys = new Set<string>([sourceRef, ...(explicitDecisionId ? [explicitDecisionId] : [])]);
    const notifications = (decisionId || !isBareThreadRef) && db
      ? new Set(db.notifications().filter(n => n.dedupKey && dedupKeys.has(n.dedupKey)).map(n => n.notificationId))
      : undefined;
    const affectedEvolutionIds: string[] = [];
    for (const entry of doc.entries) {
      if (entry.status === "archived" || entry.status === "retired") continue;
      const matchesDecision =
        (Boolean(issueKey) && entry.issueKey === issueKey) ||
        [...decisionCandidates].some(id => entry.sourceRefs.includes("decision:" + id) || entry.sourceRefs.includes(id));
      const matchesRef =
        useThreadRefMatch &&
        (entry.sourceRefs.some(s => matchesReference(ref, s)) ||
          entry.occurrences.some(o => matchesSource(ref, o.threadId, o.itemId)));
      if (!matchesDecision && !matchesRef) continue;
      changeStatus(entry, "needs_recheck", now);
      entry.needsRecheckReason = reason;
      entry.recheckTriggeredAt = now;
      entry.reworkFreeCount = 0;
      affectedEvolutionIds.push(entry.id);
    }
    const restoredNotificationIds: string[] = [];
    const { affectedFactIds, clearedNotificationIdsToRestore } = markProjectFactsNeedsRecheck(
      dir,
      f => ((!ref.kind || ref.kind === "fact") && f.id === ref.id) ||
        (useThreadRefMatch && matchesSource(ref, f.sourceThreadId, f.sourceItemId)) ||
        [...decisionCandidates].some(id => f.clearedDecisionIds?.includes(id)) ||
        !!(notifications?.size && f.clearedNotificationIds?.some(id => notifications.has(id))) ||
        (Boolean(issueKey) && issueKey === f.projectId + ":" + f.topicKey && affectedEvolutionIds.length > 0),
      reason,
      now,
      ids => {
        if (!db) return;
        const targets = new Set(ids);
        for (const n of db.notifications()) {
          if (!targets.has(n.notificationId) || !n.resolved) continue;
          db.updateNotification(n.notificationId, { resolved: false });
          restoredNotificationIds.push(n.notificationId);
        }
      },
    );
    return {
      affectedEvolutionIds, affectedFactIds, sourceRef, reason, restoredNotificationIds,
      notificationIdsToRestore: clearedNotificationIdsToRestore, recheckLines: recheckLines(dir, doc),
    };
  });
}

export function listReworkEvolution(dir: string, nowMs = Date.now(), readOnly = false) {
  const config = readEvolutionHotConfig(dir);
  return transact(dir, nowMs, (doc, now) => {
    const archived = archive(doc, now, config.aiInferenceArchiveDays);
    const expired = expire(doc, now);
    return { entries: doc.entries, archived, expired, recheckLines: recheckLines(dir, doc) };
  }, readOnly);
}

function markDelivered(entry: EvolutionEntry, day: string, now: string) {
  if (entry.status !== "candidate" || entry.expiresAt) return;
  entry.proposedMondayDay = day;
  entry.expiresAt = new Date(Date.parse(now) + proposalDays * dayMs).toISOString();
  entry.updatedAt = now;
}

function baseIssueKey(entry: EvolutionEntry) {
  const prefix = entry.projectId && entry.projectId + ":";
  return (prefix && entry.issueKey.startsWith(prefix) ? entry.issueKey.slice(prefix.length) : entry.issueKey).trim();
}

function singleMondayCandidate(entry: EvolutionEntry, minCount: number) {
  return entry.status === "candidate" && entry.occurrences.length >= minCount && entry.sourceKind !== "ai_inference";
}

type CrossProjectCandidate = {
  entry: EvolutionEntry;
  members: EvolutionEntry[];
  baseKey: string;
  proposal?: FrozenCrossProjectProposal;
};

function candidateFromFrozenProposal(doc: Ledger, proposal: FrozenCrossProjectProposal): CrossProjectCandidate | undefined {
  const byId = new Map(doc.entries.map(e => [e.id, e]));
  const members = proposal.memberRecordIds.map(id => byId.get(id)).filter((e): e is EvolutionEntry => !!e);
  if (!members.length) return undefined;
  const representative = members.find(m => m.issueKey === proposal.issueKey) ?? members[0]!;
  return {
    baseKey: proposal.baseKey,
    members,
    proposal,
    entry: {
      ...representative,
      issueKey: proposal.issueKey,
      title: proposal.title,
      summary: proposal.summary,
      temporalKind: proposal.temporalKind,
      riskLevel: proposal.riskLevel,
      highRiskDomain: proposal.highRiskDomain,
      requiresOwnerGavel: proposal.requiresOwnerGavel,
      status: proposal.status,
      proposedMondayDay: proposal.proposedMondayDay,
      expiresAt: proposal.expiresAt,
      occurrences: proposal.evidenceSnapshot.length ? proposal.evidenceSnapshot : representative.occurrences,
      archivedReason: proposal.archivedReason,
      lastAppliedArtifactPath: proposal.lastAppliedArtifactPath,
      lastAppliedReceipt: proposal.lastAppliedReceipt,
    },
  };
}

// Read-only aggregation view over the existing ledger (0 parallel ledgers).
// Delivered proposals freeze memberRecordIds in crossProjectProposals; decisions strictly target frozen members.
function crossProjectCandidates(doc: Ledger, minCount: number, nowMs?: number): CrossProjectCandidate[] {
  const candidates: CrossProjectCandidate[] = [];
  const frozenMemberIds = new Set<string>();
  for (const proposal of doc.crossProjectProposals) {
    if (proposal.status !== "candidate") continue;
    if (nowMs !== undefined && Date.parse(proposal.expiresAt) <= nowMs) continue;
    const frozen = candidateFromFrozenProposal(doc, proposal);
    if (!frozen) continue;
    for (const id of proposal.memberRecordIds) frozenMemberIds.add(id);
    candidates.push(frozen);
  }
  const groups = new Map<string, EvolutionEntry[]>();
  const singles = new Set(doc.entries.filter(e => singleMondayCandidate(e, minCount)).map(baseIssueKey));
  // Track every (threadId, itemId) anchor across all ledger entries (including closed ones)
  // so a reposted/quoted anchor from another project can never manufacture independent evidence.
  const anchorProjects = new Map<string, Set<string>>();
  for (const entry of doc.entries) {
    for (const quote of entry.occurrences) {
      const pid = quote.projectId ?? entry.projectId;
      if (!pid) continue;
      const anchor = JSON.stringify([quote.threadId, quote.itemId]);
      let set = anchorProjects.get(anchor);
      if (!set) { set = new Set(); anchorProjects.set(anchor, set); }
      set.add(pid);
    }
  }
  for (const entry of doc.entries) {
    if (frozenMemberIds.has(entry.id)) continue;
    if (!entry.projectId || entry.sourceKind !== "owner_quote" || !["active", "candidate"].includes(entry.status)) continue;
    if (nowMs !== undefined && entry.status === "candidate" && entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) continue;
    const key = baseIssueKey(entry);
    if (!key || singles.has(key)) continue;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  for (const [baseKey, group] of groups) {
    const sources = new Map<string, { owner: EvolutionEntry; quote: EvolutionEntry["occurrences"][number] }>();
    for (const owner of group) for (const quote of owner.occurrences) {
      if (quote.projectId && quote.projectId !== owner.projectId) continue;
      const anchor = JSON.stringify([quote.threadId, quote.itemId]);
      const owners = anchorProjects.get(anchor);
      if (owners && owners.size > 1) continue;
      if (!sources.has(anchor)) sources.set(anchor, { owner, quote });
    }
    const evidence = [...sources.values()];
    if (evidence.length < minCount || new Set(evidence.map(s => s.owner.projectId)).size < 2) continue;
    const members = group.filter(e => evidence.some(s => s.owner === e)).sort((a, b) =>
      Number(highRisk(b)) - Number(highRisk(a)) || a.issueKey.localeCompare(b.issueKey) || a.id.localeCompare(b.id));
    const representative = members[0]!;
    const expiresAt = members.map(e => e.expiresAt).filter((at): at is string => !!at).sort()[0];
    const occurrences = evidence.map(({ owner, quote }) => ({
      ...quote, projectId: owner.projectId, projectName: owner.projectName ?? quote.projectName ?? owner.projectId,
    })).sort((a, b) => a.at.localeCompare(b.at) || a.threadId.localeCompare(b.threadId) || a.itemId.localeCompare(b.itemId));
    candidates.push({
      baseKey,
      members,
      entry: {
        ...representative,
        status: "candidate",
        occurrences,
        expiresAt,
        temporalKind: members.some(e => e.temporalKind === "permanent_rule") ? "permanent_rule" : representative.temporalKind,
      },
    });
  }
  return candidates.sort((a, b) => a.baseKey.localeCompare(b.baseKey) || a.entry.issueKey.localeCompare(b.entry.issueKey));
}

function deliverCrossProjectCandidate(doc: Ledger, candidate: CrossProjectCandidate, day: string, now: string) {
  if (candidate.proposal) {
    for (const member of candidate.members) {
      if (member.status === "active") changeStatus(member, "candidate", now);
      if (!member.proposedMondayDay) member.proposedMondayDay = candidate.proposal.proposedMondayDay;
      member.expiresAt = candidate.proposal.expiresAt;
    }
    return;
  }
  for (const member of candidate.members) {
    if (member.status === "active") changeStatus(member, "candidate", now);
    markDelivered(member, day, now);
    // Later deliveries never extend a proposal's earliest deadline.
    if (candidate.entry.expiresAt) member.expiresAt = candidate.entry.expiresAt;
  }
  const expiresAt =
    candidate.entry.expiresAt ??
    candidate.members.map(e => e.expiresAt).filter((at): at is string => !!at).sort()[0] ??
    new Date(Date.parse(now) + proposalDays * dayMs).toISOString();
  candidate.entry.expiresAt = expiresAt;
  for (const member of candidate.members) member.expiresAt = expiresAt;
  const projectMap = new Map<string, string>();
  for (const member of candidate.members) {
    if (member.projectId) projectMap.set(member.projectId, member.projectName ?? member.projectId);
  }
  const frozen = FrozenCrossProjectProposalSchema.parse({
    issueKey: candidate.entry.issueKey,
    baseKey: candidate.baseKey,
    memberRecordIds: candidate.members.map(m => m.id),
    memberIssueKeys: candidate.members.map(m => m.issueKey),
    projects: [...projectMap.entries()].map(([projectId, projectName]) => ({ projectId, projectName })),
    evidenceSnapshot: candidate.entry.occurrences,
    title: candidate.entry.title,
    summary: candidate.entry.summary,
    temporalKind: candidate.entry.temporalKind,
    riskLevel: candidate.entry.riskLevel,
    highRiskDomain: candidate.entry.highRiskDomain,
    requiresOwnerGavel: candidate.entry.requiresOwnerGavel,
    status: "candidate",
    proposedMondayDay: day,
    expiresAt,
    deliveredAt: now,
    updatedAt: now,
  });
  doc.crossProjectProposals.push(frozen);
  candidate.proposal = frozen;
}

export interface CrossProjectProposalSnapshot {
  issueKey: string;
  baseKey: string;
  memberRecordIds: string[];
  memberIssueKeys: string[];
  projects: Array<{ projectId: string; projectName: string }>;
  evidenceSnapshot: EvolutionEntry["occurrences"];
  title: string;
  summary: string;
  temporalKind: EvolutionEntry["temporalKind"];
  riskLevel: EvolutionEntry["riskLevel"];
  highRiskDomain?: EvolutionEntry["highRiskDomain"];
  requiresOwnerGavel: boolean;
}

function buildCrossProjectSnapshot(candidate: CrossProjectCandidate): CrossProjectProposalSnapshot {
  const projectMap = new Map<string, string>();
  for (const member of candidate.members) {
    if (member.projectId) projectMap.set(member.projectId, member.projectName ?? member.projectId);
  }
  return {
    issueKey: candidate.entry.issueKey,
    baseKey: candidate.baseKey,
    memberRecordIds: candidate.members.map(m => m.id),
    memberIssueKeys: candidate.members.map(m => m.issueKey),
    projects: [...projectMap.entries()].map(([projectId, projectName]) => ({ projectId, projectName })),
    evidenceSnapshot: candidate.entry.occurrences,
    title: candidate.entry.title,
    summary: candidate.entry.summary,
    temporalKind: candidate.entry.temporalKind,
    riskLevel: candidate.entry.riskLevel,
    highRiskDomain: candidate.entry.highRiskDomain,
    requiresOwnerGavel: candidate.entry.requiresOwnerGavel,
  };
}

function deliverCrossProjectSnapshot(doc: z.infer<typeof ledgerSchema>, snap: CrossProjectProposalSnapshot, day: string, now: string) {
  const existing = doc.crossProjectProposals.find(p => p.issueKey === snap.issueKey && p.status === "candidate");
  const members = snap.memberRecordIds
    .map(id => doc.entries.find(e => e.id === id))
    .filter((e): e is EvolutionEntry => Boolean(e));
  if (!members.length) return;
  if (existing) {
    for (const member of members) {
      if (member.status === "active") changeStatus(member, "candidate", now);
      if (!member.proposedMondayDay) member.proposedMondayDay = existing.proposedMondayDay;
      member.expiresAt = existing.expiresAt;
    }
    return;
  }
  for (const member of members) {
    if (member.status === "active") changeStatus(member, "candidate", now);
    markDelivered(member, day, now);
  }
  const expiresAt =
    members.map(e => e.expiresAt).filter((at): at is string => !!at).sort()[0] ??
    new Date(Date.parse(now) + proposalDays * dayMs).toISOString();
  for (const member of members) member.expiresAt = expiresAt;
  doc.crossProjectProposals.push(FrozenCrossProjectProposalSchema.parse({
    ...snap,
    status: "candidate",
    proposedMondayDay: day,
    expiresAt,
    deliveredAt: now,
    updatedAt: now,
  }));
}

export function markMondayEvolutionProposalsDelivered(
  dir: string,
  issueKeys: readonly string[],
  day: string,
  nowMs = Date.now(),
  crossProjectSnapshots?: readonly CrossProjectProposalSnapshot[],
) {
  const keys = new Set(issueKeys);
  if (!keys.size) return;
  const minCount = Math.max(2, readEvolutionHotConfig(dir).reworkMinCount);
  const snapByKey = new Map((crossProjectSnapshots ?? []).map(s => [s.issueKey, s]));
  transact(dir, nowMs, (doc, now) => {
    expire(doc, now);
    const handledCross = new Set<string>();
    for (const key of keys) {
      const snap = snapByKey.get(key);
      if (snap) {
        deliverCrossProjectSnapshot(doc, snap, day, now);
        handledCross.add(key);
      }
    }
    const crossProject = crossProjectCandidates(doc, minCount, nowMs);
    for (const candidate of crossProject) {
      if (keys.has(candidate.entry.issueKey) && !handledCross.has(candidate.entry.issueKey)) {
        deliverCrossProjectCandidate(doc, candidate, day, now);
      }
    }
    for (const entry of doc.entries) if (keys.has(entry.issueKey) && !handledCross.has(entry.issueKey)) markDelivered(entry, day, now);
  });
}

export function collectMondayEvolutionPromptLines(dir: string, options: {
  day: string; nowMs?: number; isMonday?: boolean; readOnly?: boolean; markDelivered?: boolean;
}) {
  const nowMs = options.nowMs ?? Date.now();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(options.day) ? options.day : shanghaiDayString(new Date(options.day));
  const isMonday = options.isMonday ?? new Date(day + "T00:00:00Z").getUTCDay() === 1;
  const config = readEvolutionHotConfig(dir);
  return transact(dir, nowMs, (doc, now) => {
    archive(doc, now, config.aiInferenceArchiveDays);
    expire(doc, now);
    if (isMonday && !options.readOnly) advanceRetirablePatches(doc, now);
    const minCount = Math.max(2, config.reworkMinCount);
    const deliveredIssueKeys: string[] = [];
    const crossProjectSnapshots: CrossProjectProposalSnapshot[] = [];
    const candidateLines: string[] = [];
    const pendingRetireLines: string[] = [];
    for (const entry of isMonday ? doc.entries : []) {
      if (entry.status === "pending_retire" && entry.temporalKind === "temporary_patch") {
        pendingRetireLines.push(`- 临时补丁待退役 [decisionId=evo:retire:${entry.issueKey}] [${entry.issueKey}] ${entry.title} ｜ ${entry.retireWhen} ｜ 固定选项：确认退役 / 继续保留`);
      }
      if (!singleMondayCandidate(entry, minCount)) continue;
      deliveredIssueKeys.push(entry.issueKey);
      if (options.markDelivered && !options.readOnly) markDelivered(entry, day, now);
      const quotes = entry.occurrences.slice(-2).map(o =>
        `${o.at} ${o.threadId}#${o.itemId}「${o.ownerQuote.replace(/\s+/g, " ")}」`);
      candidateLines.push([
        `- [decisionId=evo:${entry.issueKey}] ${highRisk(entry) ? "【高风险·须本人落槌确认】" : ""}[${entry.issueKey}] ${entry.title} — ${entry.summary}（${entry.sourceKind}）`,
        `  ${entry.sourceKind === "owner_quote" ? "本人原话：" : "实测记录（非本人原话）："}${quotes.join(" ｜ ")}`,
        "  固定选项：批准 / 驳回",
        `  未回复即 ${proposalDays} 天后自然过期，不算同意${entry.expiresAt ? "（" + entry.expiresAt + "）" : ""}`,
      ].join("\n"));
    }
    for (const candidate of isMonday ? crossProjectCandidates(doc, minCount, nowMs) : []) {
      const { entry, members, baseKey } = candidate;
      deliveredIssueKeys.push(entry.issueKey);
      crossProjectSnapshots.push(buildCrossProjectSnapshot(candidate));
      if (options.markDelivered && !options.readOnly) deliverCrossProjectCandidate(doc, candidate, day, now);
      const projects = (candidate.proposal?.projects.length
        ? candidate.proposal.projects.map(p => p.projectName || p.projectId)
        : [...new Set(members.map(e => e.projectName ?? e.projectId))]).join("、");
      const quotes = entry.occurrences.map(o =>
        `项目「${o.projectName}」（${o.projectId}） ${o.at} ${o.threadId}#${o.itemId}「${o.ownerQuote.replace(/\s+/g, " ")}」`);
      candidateLines.push([
        `- [decisionId=evo:${entry.issueKey}] ${highRisk(entry) ? "【高风险·须本人落槌确认】" : ""}跨项目同类纠错候选 [${baseKey}] ${entry.title} — ${projects}（owner_quote）`,
        `  独立本人原话：${quotes.join(" ｜ ")}`,
        "  仅提议，批准前不写入全局规则或修改配置。固定选项：批准 / 驳回",
        `  未回复即 ${proposalDays} 天后自然过期，不算同意${entry.expiresAt ? "（" + entry.expiresAt + "）" : ""}`,
      ].join("\n"));
    }
    return { isMonday, candidateLines, recheckLines: recheckLines(dir, doc), pendingRetireLines, deliveredIssueKeys, crossProjectSnapshots };
  }, options.readOnly);
}

export function assertNotPermanentRuleDeletion(entry: Pick<EvolutionEntry, "temporalKind">) {
  if (entry.temporalKind === "permanent_rule") throw httpError(403, "永久规则 permanent_rule 禁止自动删除或退役");
}

export function recordTaskOpportunity(dir: string, input: RecordOpportunityInput) {
  const body = RecordOpportunityInputSchema.parse(input);
  return transact(dir, Date.parse(timestamp(body.at)), (doc, now) => {
    const entry = findEntry(doc, body.issueKey);
    if (["archived", "retired", "expired"].includes(entry.status)) throw httpError(409, "条目已关闭");
    entry.opportunityCount++;
    if (body.reworkOccurred) delete entry.keptActive;
    entry.reworkFreeCount = body.reworkOccurred ? 0 : entry.reworkFreeCount + 1;
    if (body.reworkOccurred && entry.status === "pending_retire") changeStatus(entry, "active", now);
    entry.updatedAt = now;
    return entry;
  });
}

export function recordCleanOpportunityIfTracked(dir: string, issueKey: string, at?: string, projectId?: string, decisionIds?: string[]) {
  const tracked = transact(dir, Date.now(), doc => linkedIssue(doc, projectId, decisionIds)?.issueKey ??
    doc.entries.find(e => e.issueKey === issueKey && (!projectId || !e.projectId || e.projectId === projectId) &&
      !["archived", "retired", "expired"].includes(e.status))?.issueKey, true);
  return tracked ? recordTaskOpportunity(dir, { issueKey: tracked, reworkOccurred: false, at }) : null;
}

function advanceRetirablePatches(doc: Ledger, now: string) {
  return doc.entries.filter(entry =>
    entry.temporalKind === "temporary_patch" && entry.retireWhen?.trim() &&
    entry.reworkFreeCount >= entry.requiredCleanOpportunities &&
    (entry.status === "approved" || entry.status === "active")
  ).map(entry => changeStatus(entry, "pending_retire", now));
}

export function scanRetirablePatches(dir: string, nowMs = Date.now()) {
  return transact(dir, nowMs, advanceRetirablePatches);
}

export const EvolutionDecisionSchema = z.object({
  issueKey: RecordReworkInputSchema.shape.issueKey,
  action: z.enum(["approve", "reject", "retire", "keep_active", "recheck_passed"]),
  decisionText: z.string().optional(),
});

function buildAppliedArtifact(entry: EvolutionEntry, appliedAt: string, gavelApproved: boolean,
  decisionText?: string, project?: { projectId?: string; projectName?: string }): EvolutionAppliedArtifact {
  const risky = highRisk(entry);
  const projectId = entry.projectId ?? (!entry.projectName || entry.projectName === project?.projectName ? project?.projectId : undefined);
  const projectName = entry.projectName ?? (!entry.projectId || entry.projectId === project?.projectId ? project?.projectName : undefined);
  const owner = projectName || projectId;
  const targetScope = owner ? `「${owner}」项目助手` : "自进化台账（待本人指定项目助手）";
  const appliedId = randomUUID();
  // Never use user-supplied issue keys, titles or project names as path components.
  const base = `applied/evolution-${Date.parse(appliedAt)}-${appliedId}`;
  const artifactRelPath = base + ".json", markdownRelPath = base + ".md";
  const result = risky ? "本人已落槌，已冻结高风险补丁建议与回执" : "已批准，已生成低风险补丁方案";
  const receiptMessage = `${result}。归属：${targetScope}。方案：modules/evolution/${markdownRelPath}。回执：modules/evolution/${artifactRelPath}。未修改运行配置，未覆盖 Obsidian 正式决定文档。`;
  const suggestedSteps = [
    owner ? `由${targetScope}对照下方证据复现「${entry.title}」，记录当前结果。` : "请本人先确认归属项目和负责助手，再对照证据复现问题。",
    risky ? `按落槌范围拟定差异清单和回滚步骤，单独复核后再执行：${entry.summary}`
      : `在项目内准备最小补丁，按以下要求逐项核对：${entry.summary}`,
    `用原返工样例复测并回填证据，连续跟踪 ${entry.requiredCleanOpportunities} 次同类任务。`,
    ...(entry.temporalKind === "temporary_patch" && entry.retireWhen ? [`达到「${entry.retireWhen}」时提请本人复核退役。`] : []),
  ];
  return EvolutionAppliedArtifact2kSchema.parse({
    schemaVersion: 1, appliedId, issueKey: entry.issueKey, entryId: entry.id, title: entry.title, summary: entry.summary,
    riskLevel: risky ? "high" : "low", highRiskDomain: entry.highRiskDomain, temporalKind: entry.temporalKind,
    projectId, projectName, decisionText: decisionText && redactSecrets(decisionText), gavelApproved,
    actionMode: risky ? "high_risk_gavel_applied" : "low_risk_patch_plan", targetScope, suggestedSteps,
    artifactRelPath, markdownRelPath, receiptMessage, appliedAt,
    sourceQuotes: entry.occurrences.map(o => o.ownerQuote),
  });
}

function persistAppliedArtifact(dir: string, artifact: EvolutionAppliedArtifact, persistDecision?: (a: EvolutionAppliedArtifact) => void) {
  const storage = createModuleStorage(dir, "evolution");
  const markdown = [
    `# 自进化补丁建议单 · ${artifact.title}`, "", artifact.receiptMessage, "",
    `批准时间：${artifact.appliedAt}`, `裁决：${artifact.decisionText || "批准"}`, "",
    "## 建议步骤", ...artifact.suggestedSteps.map((step, i) => `${i + 1}. ${step}`), "",
    "## 返工证据（仅供核对）", ...artifact.sourceQuotes.map(quote => "> " + quote.replace(/\r?\n/g, "\n> ")), "",
  ].join("\n");
  const temp = storage.resolve(`applied/.${artifact.appliedId}.tmp`);
  const target = storage.resolve(artifact.markdownRelPath);
  fs.mkdirSync(storage.resolve("applied"), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(temp, "wx", 0o600);
  let cleanup = temp;
  let json: string | undefined;
  try {
    try {
      fs.writeFileSync(fd, markdown);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
    cleanup = target;
    json = storage.writeJson(artifact.artifactRelPath, artifact);
    persistDecision?.(artifact);
  } catch (error) {
    fs.rmSync(cleanup, { force: true });
    if (json) fs.rmSync(json, { force: true });
    throw error;
  }
}

export function morningEvolutionAction(text: string, resolution?: string, rework = false, isRetireCard = false) {
  text = text.trim();
  const rejected = rework || resolution === "rejected" || /^(?:确认\s*)?(?:驳回|拒绝|否决|不同意|不批准|reject\b)/i.test(text);
  if (isRetireCard && (rejected || /^(?:确认\s*)?(?:继续保留|保留|不退役|暂不退役|keep\b)/i.test(text))) return "keep_active";
  if (rejected) return "reject";
  if (/^(?:确认|同意|批准)?\s*(?:退役|清理(?:临时)?补丁|retire\b)/i.test(text)) return "retire";
  if (resolution === "confirmed" || /^(?:确认|批准|同意|approve\b)/i.test(text)) return isRetireCard ? "retire" : "approve";
  if (!isRetireCard && /^采纳/.test(text)) return "approve";
  throw httpError(400, isRetireCard ? "请明确确认退役或继续保留" : "请明确批准或驳回自进化提案");
}

export function resolveEvolutionDecision(dir: string, input: z.infer<typeof EvolutionDecisionSchema> & {
  gavelApproved?: boolean; nowMs?: number; projectId?: string; projectName?: string;
}, persistDecision?: (artifact?: EvolutionAppliedArtifact) => void): EvolutionEntry & { appliedAction?: EvolutionAppliedArtifact } {
  const { issueKey, action } = EvolutionDecisionSchema.parse(input);
  const nowMs = input.nowMs ?? Date.now();
  const config = readEvolutionHotConfig(dir);
  const minCount = Math.max(2, config.reworkMinCount);
  return transact(dir, nowMs, (doc, now) => {
    const frozenProposal = doc.crossProjectProposals.find(p => p.issueKey === issueKey && p.status === "candidate");
    const anyFrozenForKey = frozenProposal ?? doc.crossProjectProposals.find(p => p.issueKey === issueKey);
    const aggregate = frozenProposal
      ? candidateFromFrozenProposal(doc, frozenProposal)
      : anyFrozenForKey
        ? undefined
        : crossProjectCandidates(doc, minCount).find(candidate => candidate.entry.issueKey === issueKey);
    const entry = aggregate?.entry ?? findEntry(doc, issueKey);
    switch (action) {
      case "approve": {
        if (entry.sourceKind === "ai_inference") throw httpError(400, "AI 推断不得直接批准为规则");
        if (highRisk(entry) && input.gavelApproved !== true) throw httpError(428, "高风险条目须本人落槌确认");
        if (entry.status !== "candidate" || entry.occurrences.length < minCount ||
            (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs)) throw httpError(409, "当前无有效候选可批准");
        entry.lastVerified = now;
        changeStatus(entry, "approved", now);
        const appliedAction = buildAppliedArtifact(aggregate ? {
          ...entry,
          projectId: undefined,
          projectName: (aggregate.proposal?.projects.length
            ? aggregate.proposal.projects.map(p => p.projectName || p.projectId)
            : [...new Set(aggregate.members.map(e => e.projectName ?? e.projectId))]).join("、").slice(0, 200),
        } : entry, now, input.gavelApproved === true, input.decisionText, aggregate ? undefined : input);
        entry.lastAppliedArtifactPath = appliedAction.artifactRelPath;
        entry.lastAppliedReceipt = appliedAction.receiptMessage;
        persistAppliedArtifact(dir, appliedAction, persistDecision);
        if (aggregate) applyCrossProjectDecision(aggregate, entry, now);
        return { ...entry, appliedAction };
      }
      case "reject":
        if (entry.status !== "candidate") throw httpError(409, "仅可驳回候选");
        entry.archivedReason = "本人驳回";
        changeStatus(entry, "archived", now);
        break;
      case "retire":
        assertNotPermanentRuleDeletion(entry);
        if (entry.temporalKind !== "temporary_patch" || entry.status !== "pending_retire") throw httpError(409, "仅可确认待退役临时补丁");
        changeStatus(entry, "retired", now);
        break;
      case "keep_active":
        if (entry.temporalKind !== "temporary_patch" || entry.status !== "pending_retire") throw httpError(409, "仅可保留待退役临时补丁");
        entry.reworkFreeCount = 0;
        entry.lastVerified = now;
        changeStatus(entry, "active", now);
        entry.keptActive = true;
        break;
      case "recheck_passed":
        if (entry.status !== "needs_recheck") throw httpError(409, "条目未处于待重核状态");
        delete entry.needsRecheckReason;
        delete entry.recheckTriggeredAt;
        entry.lastVerified = now;
        changeStatus(entry, "active", now);
    }
    // Validate under the ledger lock before committing the morning receipt.
    persistDecision?.();
    if (aggregate) applyCrossProjectDecision(aggregate, entry, now);
    return entry;
  });
}

function applyCrossProjectDecision(candidate: CrossProjectCandidate, result: EvolutionEntry, now: string) {
  if (candidate.proposal) {
    if (result.status === "approved" || result.status === "archived" || result.status === "expired") {
      candidate.proposal.status = result.status;
    }
    candidate.proposal.updatedAt = now;
    if (result.archivedReason !== undefined) candidate.proposal.archivedReason = result.archivedReason;
    else delete candidate.proposal.archivedReason;
    if (result.lastAppliedArtifactPath !== undefined) candidate.proposal.lastAppliedArtifactPath = result.lastAppliedArtifactPath;
    else delete candidate.proposal.lastAppliedArtifactPath;
    if (result.lastAppliedReceipt !== undefined) candidate.proposal.lastAppliedReceipt = result.lastAppliedReceipt;
    else delete candidate.proposal.lastAppliedReceipt;
  }
  for (const member of candidate.members) {
    changeStatus(member, result.status, now);
    member.lastVerified = result.lastVerified;
    if (result.archivedReason !== undefined) member.archivedReason = result.archivedReason;
    else delete member.archivedReason;
    if (result.lastAppliedArtifactPath !== undefined) member.lastAppliedArtifactPath = result.lastAppliedArtifactPath;
    else delete member.lastAppliedArtifactPath;
    if (result.lastAppliedReceipt !== undefined) member.lastAppliedReceipt = result.lastAppliedReceipt;
    else delete member.lastAppliedReceipt;
    const ref = "decision:evo:" + candidate.entry.issueKey;
    if (!member.sourceRefs.includes(ref) && member.sourceRefs.length < 64) member.sourceRefs.push(ref);
  }
}

export function isEvoDecisionStateOverride(dir: string, decisionId: string, text = "") {
  if (!decisionId.startsWith("evo:")) return false;
  const retire = decisionId.startsWith("evo:retire:");
  const key = decisionId.slice(retire ? "evo:retire:".length : 4);
  const nowMs = Date.now();
  return transact(dir, nowMs, doc => {
    if (!retire && crossProjectCandidates(doc, Math.max(2, readEvolutionHotConfig(dir).reworkMinCount), nowMs)
      .some(candidate => candidate.entry.issueKey === key)) return true;
    const status = doc.entries.find(e => e.issueKey === key)?.status;
    if (retire) return status === "pending_retire";
    // Older cards used the candidate id for explicit retirement as well.
    return status === "candidate" || (status === "pending_retire" && morningEvolutionAction(text) === "retire");
  }, true);
}

const APPLIED_JSON_REL_RE = /^applied\/[a-zA-Z0-9_-]+\.json$/;
const APPLIED_MD_REL_RE = /^applied\/[a-zA-Z0-9_-]+\.md$/;
const REVOKED_MD_BANNER_RE = /^>\s*\*\*状态：已撤回\*\*/m;

function atomicRewriteAppliedMarkdown(storage: ReturnType<typeof createModuleStorage>, relPath: string, content: string) {
  const target = storage.resolve(relPath);
  const temp = storage.resolve(`applied/.${randomUUID()}.revoked.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function markAppliedArtifactsRevoked(dir: string, issueKey: string, now: string, explicitRelPath?: string) {
  const storage = createModuleStorage(dir, "evolution");
  const candidateRelPaths = new Set<string>();
  if (explicitRelPath && APPLIED_JSON_REL_RE.test(explicitRelPath)) {
    candidateRelPaths.add(explicitRelPath);
  }
  const appliedDir = storage.resolve("applied");
  if (fs.existsSync(appliedDir)) {
    for (const dirent of fs.readdirSync(appliedDir, { withFileTypes: true })) {
      if (!dirent.isFile() || dirent.isSymbolicLink()) continue;
      if (/^evolution-[a-zA-Z0-9_-]+\.json$/.test(dirent.name)) {
        candidateRelPaths.add(`applied/${dirent.name}`);
      }
    }
  }
  for (const relPath of candidateRelPaths) {
    let artifact: EvolutionAppliedArtifact | undefined;
    try {
      artifact = storage.readJson(relPath, EvolutionAppliedArtifact2kSchema);
    } catch {
      continue;
    }
    if (!artifact || artifact.issueKey !== issueKey) continue;
    const revokedAt = artifact.revokedAt ?? now;
    if (artifact.status !== "revoked" || !artifact.revokedAt) {
      storage.writeJson(relPath, EvolutionAppliedArtifact2kSchema.parse({
        ...artifact,
        status: "revoked",
        revokedAt,
      }));
    }
    if (!APPLIED_MD_REL_RE.test(artifact.markdownRelPath)) continue;
    let mdPath: string;
    let existingMd: string;
    try {
      mdPath = storage.resolve(artifact.markdownRelPath);
      const fd = fs.openSync(mdPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        existingMd = fs.readFileSync(fd, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (REVOKED_MD_BANNER_RE.test(existingMd)) continue;
    const banner = [
      `> **状态：已撤回**（撤回时间：${revokedAt}）`,
      "> 本方案对应的自进化裁决已由本人撤回，仅供留痕核对，请勿继续执行。",
      "",
    ].join("\n");
    atomicRewriteAppliedMarkdown(storage, artifact.markdownRelPath, banner + existingMd);
  }
}

export function revertMorningDecisionOnEvolution(dir: string, decisionId: string) {
  if (!decisionId.startsWith("evo:")) return;
  const retire = decisionId.startsWith("evo:retire:");
  const key = decisionId.slice(retire ? "evo:retire:".length : 4);
  transact(dir, Date.now(), (doc, now) => {
    const entry = doc.entries.find(e => e.issueKey === key);
    if (retire) {
      if (entry && entry.temporalKind === "temporary_patch" && entry.status === "active" && entry.keptActive) {
        changeStatus(entry, "pending_retire", now);
      }
      return;
    }
    const frozenProposal = doc.crossProjectProposals.find(
      p => p.issueKey === key && (p.status === "approved" || (p.status === "archived" && p.archivedReason === "本人驳回")),
    );
    if (frozenProposal) {
      const prevArtifactPath = frozenProposal.lastAppliedArtifactPath ?? entry?.lastAppliedArtifactPath;
      const memberSet = new Set(frozenProposal.memberRecordIds);
      frozenProposal.status = "candidate";
      frozenProposal.updatedAt = now;
      delete frozenProposal.archivedReason;
      delete frozenProposal.lastAppliedReceipt;
      delete frozenProposal.lastAppliedArtifactPath;
      for (const member of doc.entries) {
        if (!memberSet.has(member.id) ||
          !(member.status === "approved" || (member.status === "archived" && member.archivedReason === "本人驳回"))) continue;
        delete member.archivedReason;
        delete member.lastAppliedReceipt;
        delete member.lastAppliedArtifactPath;
        changeStatus(member, "candidate", now);
        member.proposedMondayDay = frozenProposal.proposedMondayDay;
        member.expiresAt = frozenProposal.expiresAt;
      }
      markAppliedArtifactsRevoked(dir, key, now, prevArtifactPath);
      return;
    }
    const prevArtifactPath = entry?.lastAppliedArtifactPath;
    if (entry && (entry.status === "approved" || (entry.status === "archived" && entry.archivedReason === "本人驳回"))) {
      for (const member of doc.entries) {
        if (!member.sourceRefs.includes("decision:evo:" + key) || member === entry ||
          !(member.status === "approved" || (member.status === "archived" && member.archivedReason === "本人驳回"))) continue;
        delete member.archivedReason;
        delete member.lastAppliedReceipt;
        delete member.lastAppliedArtifactPath;
        changeStatus(member, "candidate", now);
      }
      delete entry.archivedReason;
      delete entry.lastAppliedReceipt;
      delete entry.lastAppliedArtifactPath;
      changeStatus(entry, "candidate", now);
    }
    markAppliedArtifactsRevoked(dir, key, now, prevArtifactPath);
  });
}

export function applyMorningDecisionToEvolution<T extends { changeId: string }>(params: {
  dir: string;
  decisionId: string;
  receiptDecisionId: string;
  decisionText: string;
  itemTitle: string;
  verbatim: string;
  ownerFeedback?: string;
  nowIso: string;
  resolution?: string;
  isRework: boolean;
  isCleanAccept: boolean;
  isAuthorizeOnce: boolean;
  effectiveResolution?: string;
  callerCanAuthorize?: boolean;
  gavelApproved?: boolean;
  sourceThreadId?: string;
  sourceItemId?: string;
  artifactVersion?: string;
  projectId?: string;
  projectName?: string;
  persist: (artifact?: EvolutionAppliedArtifact) => T;
}): T {
  const { dir, decisionId, persist } = params;
  if (decisionId.startsWith("evo:")) {
    if (params.callerCanAuthorize === false) throw httpError(403, "仅本人可执行此自进化裁决/纠偏操作");
    const isRetireCard = decisionId.startsWith("evo:retire:");
    const issueKey = isRetireCard ? decisionId.slice("evo:retire:".length) : decisionId.slice(4);
    const action = morningEvolutionAction(params.decisionText, params.resolution, params.isRework, isRetireCard);
    let change!: T;
    resolveEvolutionDecision(dir, {
      issueKey, action, gavelApproved: params.gavelApproved === true, decisionText: params.decisionText,
      projectId: params.projectId, projectName: params.projectName,
    }, artifact => { change = persist(artifact); });
    return change;
  }
  const change = persist();
  if (dir && params.callerCanAuthorize !== false) {
    try {
      if (params.isRework) {
        const feedback = params.ownerFeedback?.trim();
        appendReworkOccurrence(dir, RecordReworkInput2kSchema.parse({
          issueKey: params.receiptDecisionId, title: params.itemTitle.slice(0, 240), summary: params.decisionText.slice(0, 2000),
          threadId: params.sourceThreadId || "morning-decision",
          itemId: params.sourceItemId || `${params.receiptDecisionId}:${params.artifactVersion || change.changeId}`,
          ownerQuote: feedback ? feedback.slice(0, 2000) : "（老板点击退回返工，未附具体文字说明）",
          at: params.nowIso, projectId: params.projectId,
          projectName: params.projectName, sourceKind: feedback ? "owner_quote" : "verified_receipt",
        }), [params.receiptDecisionId]);
      } else if (params.isCleanAccept) {
        recordCleanOpportunityIfTracked(dir, params.receiptDecisionId, params.nowIso, params.projectId, [params.receiptDecisionId]);
      }
    } catch {
      console.warn("[morning] 拍板已保存，返工台账更新失败");
    }
  }
  return change;
}
