import { randomUUID } from "node:crypto";
import { createModuleStorage, withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import {
  ProjectFactsDocSchema, RecordProjectFactInputSchema, RecordProjectFactResultSchema,
  type ProjectFactRecord, type RecordProjectFactInput, type RecordProjectFactResult,
} from "../../shared/contracts/projectFact";
import { redactSecrets } from "../../shared/redaction";
import type { TranscriptItem } from "../../shared/protocol";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import { httpError, type IndexDb } from "../db";

const file = "project-facts.json";

export function listProjectFacts(dir: string, projectId?: string): ProjectFactRecord[] {
  const facts = createModuleStorage(dir, "memory").readJson(file, ProjectFactsDocSchema)?.facts ?? [];
  return projectId ? facts.filter(f => f.projectId === projectId) : facts;
}

// Treat the fact as a projection over old tasks, never as an approval or a signed acceptance.
export function clearedByFact(facts: readonly ProjectFactRecord[], projectId: string | null | undefined,
  ids: readonly (string | undefined)[], basis?: string) {
  return !!projectId && facts.some(f => !f.needsRecheck && f.projectId === projectId && f.status !== "awaiting_owner" &&
    f.sourceKind !== "ai_inference" && (!basis || Date.parse(f.updatedAt) >= Date.parse(basis)) &&
    ids.some(id => !!id && (id === f.topicKey || f.clearedDecisionIds?.includes(id))));
}

export function markProjectFactsNeedsRecheck(
  dir: string,
  predicate: (fact: ProjectFactRecord) => boolean,
  reason: string,
  at: string,
  beforeClear?: (ids: readonly string[]) => void,
): { affectedFactIds: string[]; clearedNotificationIdsToRestore: string[] } {
  const empty = { affectedFactIds: [], clearedNotificationIdsToRestore: [] };
  const storage = createModuleStorage(dir, "memory");
  if (!storage.readJson(file, ProjectFactsDocSchema)) return empty;
  storage.ensure();
  return withBoundedFileLock(storage.resolve(file + ".lock"), () => {
    const previous = storage.readJson(file, ProjectFactsDocSchema);
    if (!previous?.facts.length) return empty;
    const restore = new Set<string>();
    const affectedIds: string[] = [];
    const safeReason = redactSecrets(reason);
    const nextFacts = previous.facts.map((fact) => {
      if (!predicate(fact)) return fact;
      affectedIds.push(fact.id);
      for (const id of fact.clearedNotificationIds ?? []) restore.add(id);
      return {
        ...fact,
        clearedNotificationIds: [],
        needsRecheck: true,
        needsRecheckReason: safeReason,
        recheckTriggeredAt: at,
      };
    });
    const clearedNotificationIdsToRestore = [...restore];
    if (affectedIds.length > 0) {
      if (restore.size) beforeClear?.(clearedNotificationIdsToRestore);
      storage.writeJson(file, ProjectFactsDocSchema.parse({
        schemaVersion: 1,
        updatedAt: at,
        facts: nextFacts,
      }));
    }
    return { affectedFactIds: affectedIds, clearedNotificationIdsToRestore };
  });
}

export type TranscriptReader = { read: (threadId: string) => TranscriptItem[] };

export function verifyDirectQuoteItem(threadId?: string, itemId?: string, db?: IndexDb, store?: TranscriptReader): TranscriptItem | null {
  if (!threadId || !itemId || !store) return null;
  try {
    // The owner's main conversation can decide facts for other projects.
    const thread = db?.thread(threadId);
    const items = store.read(threadId);
    const itemIndex = items.findIndex(item => item.itemId === itemId);
    if (itemIndex < 0) return null;
    const item = items[itemIndex];
    return isHumanDirectTranscriptItem(item, {
      thread, itemIndex, prevItem: items[itemIndex - 1],
    }) ? item : null;
  } catch {
    return null;
  }
}

export function verifiedReceiptText(store: TranscriptReader, threadId?: string, itemId?: string, db?: IndexDb, projectId?: string) {
  if (!threadId || !itemId) return;
  try {
    if (db) {
      const thread = db.thread(threadId);
      if (!thread || (projectId && thread.projectId !== projectId)) return;
    }
    const item = store.read(threadId).find(i => i.itemId === itemId);
    if (!item || (item.threadId && item.threadId !== threadId)) return;
    if ("text" in item && item.text?.trim()) return item.text.trim();
    if (item.type === "system_error") return item.message.trim();
    if (item.type === "assistant") return item.contentBlocks?.map(b => b.type === "text" ? b.text : "").join("").trim();
    if (item.type === "tool_call" && item.rawOutput != null) {
      const output = item.rawOutput;
      if (typeof output === "object" && !Object.keys(output).length) return;
      return typeof output === "string" ? output.trim() : JSON.stringify(output);
    }
  } catch {
    return;
  }
}

export function recordProjectFact(dir: string, input: RecordProjectFactInput, db?: IndexDb, store?: TranscriptReader): RecordProjectFactResult {
  const { decisionIds = [], ...body } = RecordProjectFactInputSchema.parse(input);
  if (!body.sourceThreadId) delete body.sourceThreadId;
  if (!body.sourceItemId) delete body.sourceItemId;
  if (body.sourceKind === "owner_quote") {
    const verifiedItem = verifyDirectQuoteItem(body.sourceThreadId, body.sourceItemId, db, store);
    if (!verifiedItem) {
      body.sourceKind = "ai_inference";
    } else if (verifiedItem.createdAt && Number.isFinite(Date.parse(verifiedItem.createdAt))) {
      body.ownerQuoteAt = verifiedItem.createdAt;
    }
  }
  if (db && store && body.sourceKind === "verified_receipt" &&
      !verifiedReceiptText(store, body.sourceThreadId, body.sourceItemId, db, body.projectId)) {
    body.sourceKind = "ai_inference";
  }
  body.summary = redactSecrets(body.summary);
  if (body.ownerQuoteExcerpt) body.ownerQuoteExcerpt = redactSecrets(body.ownerQuoteExcerpt);
  const storage = createModuleStorage(dir, "memory");
  storage.ensure();
  return withBoundedFileLock(storage.resolve(file + ".lock"), () => {
    const previous = storage.readJson(file, ProjectFactsDocSchema);
    const facts = previous?.facts.slice() ?? [];
    const index = facts.findIndex(f => f.projectId === body.projectId && f.topicKey === body.topicKey);
    const prior = facts[index];
    const updatedAt = new Date().toISOString();
    if (body.ownerQuoteAt && !Number.isFinite(Date.parse(body.ownerQuoteAt))) throw httpError(400, "原话时间无效");
    if (prior?.ownerQuoteAt && body.ownerQuoteAt && Date.parse(prior.ownerQuoteAt) > Date.parse(body.ownerQuoteAt))
      throw httpError(409, "项目已有更新的本人原话，请重新核对");
    if (prior && prior.sourceKind !== "ai_inference" && body.sourceKind === "ai_inference")
      throw httpError(409, "推断不能覆盖已核实的项目事实");
    const clear = body.status !== "awaiting_owner" && body.sourceKind !== "ai_inference";
    const clearedDecisionIds = clear
      ? [...new Set([...decisionIds, ...(prior?.clearedDecisionIds ?? [])])].slice(0, 64)
      : [];
    const retained = new Set(prior?.clearedNotificationIds);
    const fact = { ...body, id: prior?.id ?? randomUUID(), updatedAt, clearedDecisionIds, clearedNotificationIds: [] as string[] };
    if (index < 0) facts.push(fact);
    else facts[index] = fact;
    const clearedNotificationIds: string[] = [];
    db?.sql.exec("SAVEPOINT record_project_fact");
    let written = false;
    try {
      if (clear && db) for (const n of db.notifications()) {
        if (n.resolved || n.projectId !== body.projectId) continue;
        if (Date.parse(n.createdAt) > Date.parse(body.ownerQuoteAt ?? updatedAt)) continue;
        const key = /^(?:morning[-_]decision|overview[-_]decision|morning|project[-_]todo|todo):(.+)$/.exec(n.dedupKey ?? "")?.[1];
        if (!key || ![body.topicKey, ...clearedDecisionIds].some(id => key === id || key === body.projectId + ":" + id)) continue;
        // Never suppress a notification we cannot restore on correction.
        if (retained.size >= 64 && !retained.has(n.notificationId)) continue;
        retained.add(n.notificationId);
        db.updateNotification(n.notificationId, { resolved: true });
        clearedNotificationIds.push(n.notificationId);
      }
      fact.clearedNotificationIds = [...retained];
      const doc = ProjectFactsDocSchema.parse({ schemaVersion: 1, updatedAt, facts });
      const result = RecordProjectFactResultSchema.parse({ ok: true, fact, clearedDecisionIds, clearedNotificationIds });
      storage.writeJson(file, doc);
      written = true;
      db?.sql.exec("RELEASE record_project_fact");
      return result;
    } catch (error) {
      if (written) storage.writeJson(file, previous ?? { schemaVersion: 1, updatedAt, facts: [] });
      db?.sql.exec("ROLLBACK TO record_project_fact; RELEASE record_project_fact");
      throw error;
    }
  });
}

export function applyProjectFacts(dir: string, companion: import("../../shared/contracts/morningCompanion").MorningCompanion) {
  const facts = listProjectFacts(dir);
  return { ...companion, featuredDecisions: companion.featuredDecisions.filter(d =>
    d.category === "authorize_once" || !clearedByFact(facts, d.locator.projectId,
      [d.decisionId, d.overviewDecisionId, d.subQuestionId], companion.finalizedAt)) };
}
