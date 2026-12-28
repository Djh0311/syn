import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { resolveNotificationsHotConfig, type NotificationsHotConfig } from "../../shared/contracts/unifiedConfig";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import {
  buildEvolutionInboxLink,
  EVOLUTION_FEISHU_MAX_CHARS,
  EvolutionAlertInputSchema,
  EvolutionAlertRecordSchema,
  type EvolutionAlertCategory,
  type EvolutionAlertInput,
  type EvolutionAlertRecord,
} from "../../shared/evolutionProtocol";
import { withModuleFileLock } from "../moduleHost";
import { createModuleStorage, type SyncOnlyResult } from "../../infra/gateway/moduleStorage";
import { isReadOnlyMachine } from "../config";
import { isFeishuQuietHours, readSealedFeishuWebhook } from "../feishuEvents";
import { cleanFeishuText, sendFeishuText } from "../ops/feishuAlert";

export function notificationPolicy(dir: string): NotificationsHotConfig {
  try {
    if (dir && isUnifiedConfigInitialized(dir))
      return resolveNotificationsHotConfig(readCommittedUnifiedConfig(dir).domains["runtime-and-automation"]);
  } catch (error) {
    console.warn("[alerts] 通知配置不可用，使用默认值", error);
  }
  return resolveNotificationsHotConfig();
}

export function ownerDecision(n: Pick<P.NotificationRecord, "dedupKey">): boolean {
  return /^(?:owner_decision|gavel|approval|morning_decision|overview_decision|overview_acceptance)(?:$|:)/i
    .test((n.dedupKey ?? "").replaceAll("-", "_"));
}

export function retiredDigest(n: Pick<P.NotificationRecord, "title" | "dedupKey">) {
  return /^(?:evolution:brief|evolution[-_]brief|second[-_]brain:daily|sunday[-_]health)(?:$|:)/i.test(n.dedupKey ?? "")
    || /(?:3|三)\s*日(?:项目)?演进简报|项目演进简报|早间驾驶舱|周日体检/.test(n.title);
}

export function staleNotification(n: P.NotificationRecord, policy: NotificationsHotConfig, now: number) {
  // Even a misconfigured TTL must never dismiss a human decision.
  if (ownerDecision(n)) return false;
  if (retiredDigest(n)) return true;
  if (n.level !== "info" || /^(?:fault|status|ops|missed|kb_sync|schedule-err|renewal):/.test(n.dedupKey ?? "")) return false;
  return now - Date.parse(n.createdAt) > policy.infoTtlDays * 86_400_000;
}

const SEVERITY_RANK: Record<P.UnifiedAlertSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
};

const StoredAlertRecordSchema = P.UnifiedAlertItem.extend({
  ackedSeverity: P.UnifiedAlertSeverity.nullish().optional(),
  ackedFingerprint: z.string().nullish().optional(),
  propagated: z.boolean().optional(),
  suppressedAt: z.string().nullish().optional(),
});
type StoredAlertRecord = z.infer<typeof StoredAlertRecordSchema>;

export interface SuppressionComparable {
  status: "acked" | "snoozed";
  updatedAt?: string | null;
  until?: string | null;
}

/**
 * Single timestamp-based arbitration rule for cross-node alert suppression merges:
 * - Expired existing snooze always yields.
 * - Strictly newer action timestamp wins (so newer ack beats old snooze and late old snooze never overwrites new ack).
 * - On equal timestamp, ack beats snooze; two snoozes keep the later expiry.
 * - A legacy snooze lacking an explicit action timestamp never overwrites an ack.
 */
export function shouldSuppressionOverwrite(
  existing: SuppressionComparable,
  incoming: SuppressionComparable,
  now = Date.now(),
): boolean {
  if (existing.status === "snoozed") {
    const existingUntil = existing.until ? Date.parse(existing.until) : Number.NaN;
    if (!Number.isFinite(existingUntil) || existingUntil <= now) return true;
  }
  const existingAt = existing.updatedAt ? Date.parse(existing.updatedAt) : Number.NaN;
  const incomingAt = incoming.updatedAt ? Date.parse(incoming.updatedAt) : Number.NaN;
  const hasExistingAt = Number.isFinite(existingAt);
  const hasIncomingAt = Number.isFinite(incomingAt);

  if (hasExistingAt && hasIncomingAt) {
    if (incomingAt > existingAt) return true;
    if (incomingAt < existingAt) return false;
  } else if (!hasIncomingAt) {
    if (existing.status === "acked" && incoming.status === "snoozed") return false;
    if (existing.status === "snoozed" && incoming.status === "acked") return true;
    if (existing.status === "acked" && incoming.status === "acked") return false;
  } else if (!hasExistingAt) {
    return true;
  }

  const rank = (s: "acked" | "snoozed") => (s === "acked" ? 2 : 1);
  if (rank(incoming.status) !== rank(existing.status)) {
    return rank(incoming.status) > rank(existing.status);
  }
  if (incoming.status === "snoozed" && existing.status === "snoozed") {
    const existingUntil = existing.until ? Date.parse(existing.until) : Number.NaN;
    const incomingUntil = incoming.until ? Date.parse(incoming.until) : Number.NaN;
    return Number.isFinite(incomingUntil) && (!Number.isFinite(existingUntil) || incomingUntil > existingUntil);
  }
  return false;
}

const PersistedAlertStateSchema = z.object({
  version: z.literal(1).default(1),
  records: z.record(z.string(), StoredAlertRecordSchema).default({}),
});

export interface ObservedNodeAlert {
  id: string;
  nodeId: string;
  source: string;
  severity: P.UnifiedAlertSeverity;
  title: string;
  summary: string;
  fingerprint?: string;
  payload?: Record<string, unknown>;
}

export function computeAlertFingerprint(input: {
  source: string;
  title: string;
  summary: string;
  payload?: Record<string, unknown>;
}): string {
  const canonical = JSON.stringify({
    source: input.source,
    title: input.title.trim(),
    summary: input.summary.trim(),
    payload: input.payload ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function toPublicAlert(record: StoredAlertRecord): P.UnifiedAlertItem {
  const { ackedSeverity: _s, ackedFingerprint: _f, propagated: _p, suppressedAt: _sa, ...rest } = record;
  return rest;
}

export class AlertStateStore {
  private readonly storage;
  private readonly stateFile = "state.json";

  constructor(private readonly dataDir: string) {
    this.storage = createModuleStorage(dataDir, "alerts");
  }

  private withReadOrWriteLock<T>(fn: (readOnly: boolean) => SyncOnlyResult<T>): T {
    if (isReadOnlyMachine(this.dataDir)) return fn(true) as T;
    return withModuleFileLock(this.storage, this.stateFile, () => fn(false));
  }

  private readState(): z.infer<typeof PersistedAlertStateSchema> {
    return (
      this.storage.readJson(this.stateFile, PersistedAlertStateSchema) ?? {
        version: 1,
        records: {},
      }
    );
  }

  private writeState(state: z.infer<typeof PersistedAlertStateSchema>): void {
    this.storage.writeJson(this.stateFile, state);
  }

  list(now = Date.now()): P.UnifiedAlertItem[] {
    return this.withReadOrWriteLock((readOnly) => {
      const state = this.readState();
      const out: P.UnifiedAlertItem[] = [];
      let changed = false;
      const nowIso = new Date(now).toISOString();
      for (const [id, rec] of Object.entries(state.records)) {
        if (rec.status === "resolved") continue;
        if (rec.status === "snoozed" && rec.snoozedUntil && now >= Date.parse(rec.snoozedUntil)) {
          rec.status = "active";
          rec.snoozedUntil = null;
          rec.suppressedAt = null;
          rec.reopenedAt = nowIso;
          rec.reopenCount = (rec.reopenCount ?? 0) + 1;
          state.records[id] = rec;
          changed = true;
        }
        out.push(toPublicAlert(rec));
      }
      if (changed && !readOnly) this.writeState(state);
      return out.sort(
        (a, b) =>
          SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
          Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) ||
          a.id.localeCompare(b.id),
      );
    });
  }

  get(id: string, now = Date.now()): P.UnifiedAlertItem | undefined {
    return this.withReadOrWriteLock(() => {
      const state = this.readState();
      const rec = state.records[id];
      if (!rec || rec.status === "resolved") return undefined;
      if (rec.status === "snoozed" && rec.snoozedUntil && now >= Date.parse(rec.snoozedUntil)) {
        return toPublicAlert({ ...rec, status: "active", snoozedUntil: null });
      }
      return toPublicAlert(rec);
    });
  }

  suppressedIds(now = Date.now()): Set<string> {
    return this.withReadOrWriteLock(() => {
      const state = this.readState();
      const ids = new Set<string>();
      for (const [id, rec] of Object.entries(state.records)) {
        if (rec.status === "acked") {
          ids.add(id);
        } else if (rec.status === "snoozed" && rec.snoozedUntil && now < Date.parse(rec.snoozedUntil)) {
          ids.add(id);
        }
      }
      return ids;
    });
  }

  listSuppressedEntries(now = Date.now()): NonNullable<P.InboxResponse["suppressedKeys"]> {
    return this.withReadOrWriteLock(() => {
      const state = this.readState();
      const entries: NonNullable<P.InboxResponse["suppressedKeys"]> = [];
      for (const [key, rec] of Object.entries(state.records)) {
        if (rec.status === "acked") {
          entries.push({
            key,
            status: "acked",
            updatedAt: rec.ackedAt ?? rec.suppressedAt ?? rec.lastSeenAt,
          });
        } else if (rec.status === "snoozed" && rec.snoozedUntil && now < Date.parse(rec.snoozedUntil)) {
          entries.push({
            key,
            status: "snoozed",
            until: rec.snoozedUntil,
            updatedAt: rec.suppressedAt ?? rec.lastSeenAt,
          });
        }
      }
      return entries.sort((a, b) => a.key.localeCompare(b.key));
    });
  }

  reconcile(
    observed: readonly ObservedNodeAlert[],
    failedSources: ReadonlySet<string>,
    now = Date.now(),
    policy = notificationPolicy(this.dataDir),
  ): P.UnifiedAlertItem[] {
    return this.withReadOrWriteLock((readOnly) => {
      const state = this.readState();
      const nowIso = new Date(now).toISOString();
      const observedById = new Map<string, ObservedNodeAlert & { fingerprint: string }>();

      for (const item of observed) {
        const fingerprint =
          item.fingerprint ??
          computeAlertFingerprint({
            source: item.source,
            title: item.title,
            summary: item.summary,
            payload: item.payload,
          });
        observedById.set(item.id, { ...item, fingerprint });
      }

      // 1. Retain existing alerts from failed/disconnected sources untouched (anti-zombie),
      //    preserve active inbox_item suppressions, and mark vanished alerts from healthy sources as resolved.
      for (const [id, prev] of Object.entries(state.records)) {
        if (observedById.has(id)) continue;
        if (prev.status === "resolved") {
          delete state.records[id];
          continue;
        }
        if (prev.source === "inbox_item") {
          if (prev.status === "acked") continue;
          if (prev.status === "snoozed" && prev.snoozedUntil && now < Date.parse(prev.snoozedUntil)) continue;
          delete state.records[id];
          continue;
        }
        if (failedSources.has(prev.source) || (!policy.autoClearResolvedFaults && prev.source !== "notification" && prev.severity !== "info")) {
          // Source probe failed / disconnected / restarting: NEVER auto-resolve!
          continue;
        }
        // Healthy source no longer reports this condition -> cleanly resolved.
        delete state.records[id];
      }

      // 2. Apply newly observed alerts against existing state machine records.
      for (const [id, next] of observedById) {
        const prev = state.records[id];
        if (!prev || prev.status === "resolved") {
          state.records[id] = {
            id,
            nodeId: next.nodeId,
            source: next.source,
            severity: next.severity,
            title: next.title,
            summary: next.summary,
            status: "active",
            fingerprint: next.fingerprint,
            firstSeenAt: nowIso,
            lastSeenAt: nowIso,
            ackedAt: null,
            snoozedUntil: null,
            reopenedAt: null,
            reopenCount: 0,
            ...(next.payload ? { payload: next.payload } : {}),
          };
          continue;
        }

        const prevSource = prev.source;
        prev.nodeId = next.nodeId;
        prev.source = next.source;
        prev.title = next.title;
        prev.summary = next.summary;
        prev.lastSeenAt = nowIso;
        if (next.payload) prev.payload = next.payload;
        else delete prev.payload;

        if (prev.status === "acked") {
          const ackSev = prev.ackedSeverity ?? prev.severity;
          const worsened = SEVERITY_RANK[next.severity] < SEVERITY_RANK[ackSev];
          if (!worsened && prev.propagated && (!prev.ackedFingerprint || prevSource !== next.source)) {
            prev.ackedSeverity = next.severity;
            prev.ackedFingerprint = next.fingerprint;
          }
          const contentChanged = next.fingerprint !== (prev.ackedFingerprint ?? prev.fingerprint);
          if (worsened || contentChanged) {
            prev.status = "active";
            prev.ackedAt = null;
            prev.ackedSeverity = null;
            prev.ackedFingerprint = null;
            prev.suppressedAt = null;
            prev.propagated = undefined;
            prev.reopenedAt = nowIso;
            prev.reopenCount = (prev.reopenCount ?? 0) + 1;
          }
        } else if (prev.status === "snoozed") {
          const untilMs = prev.snoozedUntil ? Date.parse(prev.snoozedUntil) : Number.NaN;
          if (!Number.isFinite(untilMs) || now >= untilMs) {
            prev.status = "active";
            prev.snoozedUntil = null;
            prev.suppressedAt = null;
            prev.reopenedAt = nowIso;
            prev.reopenCount = (prev.reopenCount ?? 0) + 1;
          }
        }

        prev.severity = next.severity;
        prev.fingerprint = next.fingerprint;
      }

      if (!readOnly) this.writeState(state);
      return Object.values(state.records)
        .filter((r) => r.status !== "resolved")
        .map(toPublicAlert)
        .sort(
          (a, b) =>
            SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
            Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) ||
            a.id.localeCompare(b.id),
        );
    });
  }

  isSuppressedAtSeverity(
    keys: readonly string[],
    severity: P.UnifiedAlertSeverity,
    now = Date.now(),
  ): boolean {
    return this.withReadOrWriteLock((readOnly) => {
      const state = this.readState();
      const nowIso = new Date(now).toISOString();
      let changed = false;
      let suppressed = false;
      for (const key of keys) {
        const rec = state.records[key];
        if (!rec || rec.status === "resolved") continue;
        if (rec.status === "snoozed") {
          if (rec.snoozedUntil && now < Date.parse(rec.snoozedUntil)) {
            suppressed = true;
            break;
          }
          continue;
        }
        if (rec.status === "acked") {
          const ackSev = rec.ackedSeverity ?? rec.severity;
          if (SEVERITY_RANK[severity] < SEVERITY_RANK[ackSev]) {
            rec.status = "active";
            rec.ackedAt = null;
            rec.ackedSeverity = null;
            rec.ackedFingerprint = null;
            rec.suppressedAt = null;
            rec.propagated = undefined;
            rec.severity = severity;
            rec.lastSeenAt = nowIso;
            rec.reopenedAt = nowIso;
            rec.reopenCount = (rec.reopenCount ?? 0) + 1;
            changed = true;
            continue;
          }
          suppressed = true;
          break;
        }
      }
      if (changed && !readOnly) this.writeState(state);
      return suppressed;
    });
  }

  seedInboxItem(item: P.InboxItem, keyOverride?: string, now = Date.now()): void {
    const key = keyOverride ?? item.alertId ?? item.id;
    const nowIso = new Date(now).toISOString();
    const fingerprint = computeAlertFingerprint({
      source: "inbox_item",
      title: item.title,
      summary: item.summary,
    });
    withModuleFileLock(this.storage, this.stateFile, () => {
      const state = this.readState();
      const existing = state.records[key];
      if (existing && existing.status !== "resolved") return;
      state.records[key] = {
        id: key,
        nodeId: item.nodeId,
        source: "inbox_item",
        severity: item.severity,
        title: item.title,
        summary: item.summary,
        status: "active",
        fingerprint,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        ackedAt: null,
        snoozedUntil: null,
        reopenedAt: null,
        reopenCount: 0,
      };
      this.writeState(state);
    });
  }

  ack(id: string, now = Date.now()): P.UnifiedAlertItem | undefined {
    return withModuleFileLock(this.storage, this.stateFile, () => {
      const state = this.readState();
      const rec = state.records[id];
      if (!rec || rec.status === "resolved") return undefined;
      const nowIso = new Date(now).toISOString();
      rec.status = "acked";
      rec.ackedAt = nowIso;
      rec.suppressedAt = nowIso;
      rec.lastSeenAt = nowIso;
      rec.snoozedUntil = null;
      rec.ackedSeverity = rec.severity;
      rec.ackedFingerprint = rec.fingerprint;
      this.writeState(state);
      return toPublicAlert(rec);
    });
  }

  snooze(id: string, req: P.SnoozeAlertRequest, now = Date.now()): P.UnifiedAlertItem | undefined {
    return withModuleFileLock(this.storage, this.stateFile, () => {
      const state = this.readState();
      const rec = state.records[id];
      if (!rec || rec.status === "resolved") return undefined;
      const nowIso = new Date(now).toISOString();
      const durationMs =
        "duration" in req ? (req.duration === "7d" ? 7 * 86_400_000 : 86_400_000) : req.durationMs;
      rec.status = "snoozed";
      rec.snoozedUntil = new Date(now + durationMs).toISOString();
      rec.suppressedAt = nowIso;
      rec.lastSeenAt = nowIso;
      rec.ackedAt = null;
      rec.ackedSeverity = null;
      rec.ackedFingerprint = null;
      this.writeState(state);
      return toPublicAlert(rec);
    });
  }

  reopen(id: string, now = Date.now()): P.UnifiedAlertItem | undefined {
    return withModuleFileLock(this.storage, this.stateFile, () => {
      const state = this.readState();
      const rec = state.records[id];
      if (!rec || rec.status === "resolved") return undefined;
      if (rec.status !== "acked" && rec.status !== "snoozed") return toPublicAlert(rec);
      const nowIso = new Date(now).toISOString();
      rec.status = "active";
      rec.ackedAt = null;
      rec.ackedSeverity = null;
      rec.ackedFingerprint = null;
      rec.snoozedUntil = null;
      rec.suppressedAt = null;
      rec.propagated = undefined;
      rec.lastSeenAt = nowIso;
      rec.reopenedAt = nowIso;
      rec.reopenCount = (rec.reopenCount ?? 0) + 1;
      this.writeState(state);
      return toPublicAlert(rec);
    });
  }

  recordExternalSuppression(opts: {
    id: string;
    action: "ack" | "snooze" | "reopen";
    snoozeReq?: P.SnoozeAlertRequest;
    snoozedUntil?: string | null;
    ackedAt?: string | null;
    updatedAt?: string | null;
    nodeId?: string;
    source?: string;
    severity?: P.UnifiedAlertSeverity;
    title?: string;
    summary?: string;
    fingerprint?: string;
    now?: number;
  }): P.UnifiedAlertItem | undefined {
    return withModuleFileLock(this.storage, this.stateFile, () => {
      const state = this.readState();
      const now = opts.now ?? Date.now();
      const nowIso = new Date(now).toISOString();
      const existing = state.records[opts.id];
      if (opts.action === "reopen") {
        if (!existing || existing.status === "resolved") return undefined;
        if (existing.status === "active") return toPublicAlert(existing);
        const existingAt =
          existing.status === "acked"
            ? (existing.ackedAt ?? existing.suppressedAt ?? existing.lastSeenAt)
            : (existing.suppressedAt ?? existing.lastSeenAt);
        const existingAtMs = existingAt ? Date.parse(existingAt) : Number.NaN;
        const incomingAtMs = opts.updatedAt ? Date.parse(opts.updatedAt) : Number.NaN;
        if (Number.isFinite(existingAtMs) && Number.isFinite(incomingAtMs) && incomingAtMs < existingAtMs) {
          return undefined;
        }
        existing.status = "active";
        existing.ackedAt = null;
        existing.ackedSeverity = null;
        existing.ackedFingerprint = null;
        existing.snoozedUntil = null;
        existing.suppressedAt = null;
        existing.propagated = undefined;
        existing.lastSeenAt = nowIso;
        existing.reopenedAt = nowIso;
        existing.reopenCount = (existing.reopenCount ?? 0) + 1;
        this.writeState(state);
        return toPublicAlert(existing);
      }
      let snoozeUntil: string | null = null;
      if (opts.action === "snooze") {
        if (opts.snoozedUntil) {
          const parsedUntil = Date.parse(opts.snoozedUntil);
          if (!Number.isFinite(parsedUntil) || parsedUntil <= now) {
            return undefined;
          }
          snoozeUntil = new Date(parsedUntil).toISOString();
        } else if (opts.snoozeReq) {
          const durationMs =
            "duration" in opts.snoozeReq
              ? opts.snoozeReq.duration === "7d"
                ? 7 * 86_400_000
                : 86_400_000
              : opts.snoozeReq.durationMs;
          snoozeUntil = new Date(now + durationMs).toISOString();
        } else {
          return undefined;
        }
      }
      const rawActionAt = opts.action === "ack" ? (opts.ackedAt ?? opts.updatedAt) : opts.updatedAt;
      const parsedActionAt = rawActionAt ? Date.parse(rawActionAt) : Number.NaN;
      const hasExplicitActionAt = Number.isFinite(parsedActionAt);
      const actionAtIso = hasExplicitActionAt ? new Date(parsedActionAt).toISOString() : nowIso;
      const ackedAtIso = opts.action === "ack" ? actionAtIso : null;
      const incomingStatus: "acked" | "snoozed" = opts.action === "ack" ? "acked" : "snoozed";

      if (existing && existing.status !== "resolved") {
        if (existing.status === "active" && existing.reopenedAt) {
          const reopenedAtMs = Date.parse(existing.reopenedAt);
          if (Number.isFinite(reopenedAtMs) && (!hasExplicitActionAt || parsedActionAt <= reopenedAtMs)) {
            return undefined;
          }
        }
        if (existing.status === "acked" || existing.status === "snoozed") {
          const existingComp: SuppressionComparable = {
            status: existing.status,
            updatedAt:
              existing.status === "acked"
                ? (existing.ackedAt ?? existing.suppressedAt ?? existing.lastSeenAt)
                : (existing.suppressedAt ?? existing.lastSeenAt),
            until: existing.snoozedUntil ?? null,
          };
          const incomingComp: SuppressionComparable = {
            status: incomingStatus,
            updatedAt: hasExplicitActionAt ? actionAtIso : null,
            until: snoozeUntil,
          };
          if (!shouldSuppressionOverwrite(existingComp, incomingComp, now)) {
            return undefined;
          }
        }
        existing.status = incomingStatus;
        existing.ackedAt = ackedAtIso;
        existing.snoozedUntil = snoozeUntil;
        existing.suppressedAt = actionAtIso;
        existing.ackedSeverity = opts.action === "ack" ? opts.severity ?? existing.severity : null;
        existing.ackedFingerprint =
          opts.action === "ack" ? opts.fingerprint ?? existing.ackedFingerprint ?? existing.fingerprint : null;
        existing.propagated = true;
        existing.lastSeenAt = nowIso;
        this.writeState(state);
        return toPublicAlert(existing);
      }

      const severity = opts.severity ?? "warn";
      const rec: StoredAlertRecord = {
        id: opts.id,
        nodeId: opts.nodeId ?? "shared",
        source: opts.source ?? "inbox_item",
        severity,
        title: opts.title ?? opts.id,
        summary: opts.summary ?? "已由对端节点同步处理",
        status: incomingStatus,
        fingerprint: opts.fingerprint ?? "",
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        ackedAt: ackedAtIso,
        snoozedUntil: snoozeUntil,
        suppressedAt: actionAtIso,
        reopenedAt: null,
        reopenCount: 0,
        ackedSeverity: opts.action === "ack" ? severity : null,
        ackedFingerprint: opts.action === "ack" ? opts.fingerprint ?? null : null,
        propagated: true,
      };
      state.records[opts.id] = rec;
      this.writeState(state);
      return toPublicAlert(rec);
    });
  }
}

const DEDUPE_FILE = "alert-dedupe.json";
const MAX_STORED_ALERTS = 300;
const FEISHU_SEND_LEASE_MS = 15_000;

const AlertDedupeStateSchema = z.object({
  version: z.literal(1).default(1),
  records: z.array(EvolutionAlertRecordSchema).default([]),
});
type AlertDedupeState = z.infer<typeof AlertDedupeStateSchema>;

/**
 * Compute local Beijing/Shanghai calendar day (`YYYY-MM-DD`) so alerts before/after
 * 08:00 CST (UTC 00:00) belong to the same calendar day and never split into duplicate pushes.
 */
export function shanghaiDayString(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function normalizeEntityId(raw: string): string {
  return redactSecrets(raw).trim().toLowerCase().replace(/\s+/g, "-").slice(0, 120);
}

/**
 * Compact, pure-ASCII, redaction-invariant deep-link identifier (`ea-<12 hex>`).
 * Guarantees `syn://inbox?alert=ea-xxxxxxxxxxxx` is strictly 33 ASCII chars, invariant under
 * `cleanFeishuText` / `redactSecrets`, and leaves >= 86 chars of prose budget inside the 120-char cap.
 */
export function makeCompactAlertId(seed: string): string {
  return `ea-${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

/**
 * Formats a <=120-char Feishu summary that ALWAYS preserves the direct Syn inbox link intact
 * BOTH before and after `cleanFeishuText` / `redactSecrets`, clipping only the prose body with `…`.
 */
export function formatEvolutionFeishuSummary(params: {
  prefix: string;
  body: string;
  inboxLink: string;
  webhookUrl?: string;
  signingSecret?: string;
  maxLen?: number;
}): string {
  const maxLen = Math.min(EVOLUTION_FEISHU_MAX_CHARS, Math.max(40, params.maxLen ?? EVOLUTION_FEISHU_MAX_CHARS));
  const clean = (s: string) =>
    cleanFeishuText(redactSecrets(s), params.webhookUrl, params.signingSecret)
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  let link = params.inboxLink.trim();
  if (link) {
    const cleanedLink = clean(link);
    if (cleanedLink !== link || Array.from(link).length > maxLen - 10 || link.length > maxLen - 10) {
      link = buildEvolutionInboxLink({ alertKey: makeCompactAlertId(link) });
    }
  }
  const suffix = link ? ` ${link}` : "";
  const prefixClean = clean(params.prefix);
  const bodyClean = clean(params.body);
  const combined = prefixClean ? `${prefixClean}：${bodyClean}` : bodyClean;

  const suffixChars = Array.from(suffix);
  const suffixUnits = suffix.length;
  const maxContentChars = Math.max(0, maxLen - suffixChars.length);
  const maxContentUnits = Math.max(0, maxLen - suffixUnits);

  const fit = (text: string): string => {
    const chars = Array.from(text);
    if (chars.length <= maxContentChars && text.length <= maxContentUnits) return text;
    const out: string[] = [];
    let units = 0;
    const limitChars = Math.max(0, maxContentChars - 1);
    const limitUnits = Math.max(0, maxContentUnits - 1);
    for (const ch of chars) {
      if (out.length >= limitChars || units + ch.length > limitUnits) break;
      out.push(ch);
      units += ch.length;
    }
    return out.length > 0 ? out.join("") + "…" : "";
  };

  let contentPart = fit(combined);
  let finalText = contentPart ? `${contentPart}${suffix}` : link;

  let afterClean = clean(finalText);
  if (Array.from(afterClean).length > maxLen || afterClean.length > maxLen) {
    const overflow = Math.max(Array.from(afterClean).length - maxLen, afterClean.length - maxLen);
    const trimmedContent = Array.from(contentPart);
    const keep = Math.max(0, trimmedContent.length - overflow - 1);
    contentPart = keep > 0 ? trimmedContent.slice(0, keep).join("") + "…" : "";
    finalText = contentPart ? `${contentPart}${suffix}` : link;
    afterClean = clean(finalText);
    if (Array.from(afterClean).length > maxLen || afterClean.length > maxLen) {
      finalText = link;
    }
  }
  return finalText;
}

export interface EvaluateAlertResult {
  emitted: boolean;
  suppressed: boolean;
  reason: "emitted" | "suppressed_same_day_duplicate" | "suppressed_same_day_cost_redline";
  record: EvolutionAlertRecord;
  feishuDispatched: boolean;
  feishuSummary?: string;
}

function recoverDedupeMarkersFromCorruptText(raw: string): EvolutionAlertRecord[] {
  const recovered: EvolutionAlertRecord[] = [];
  const seen = new Set<string>();
  const keyMatch = raw.matchAll(/"correlationKey"\s*:\s*"(cost_redline:(\d{4}-\d{2}-\d{2}))"/g);
  for (const m of keyMatch) {
    const correlationKey = m[1];
    const day = m[2];
    if (seen.has(correlationKey)) continue;
    seen.add(correlationKey);
    const alertId = makeCompactAlertId(correlationKey);
    const nowIso = `${day}T00:00:00.000Z`;
    recovered.push({
      alertId,
      dedupeKey: `billing:recovered:${day}`,
      correlationKey,
      category: "billing",
      entityId: "recovered",
      title: "同日成本红线告警（已从损坏状态恢复去重标记）",
      summary: "已保留同日成本红线抑制，避免状态文件恢复触发重复推送",
      severity: "critical",
      day,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      suppressedCount: 0,
      correlatedCategories: ["billing"],
      resolved: false,
      feishuSent: true,
      inboxLink: buildEvolutionInboxLink({ alertKey: alertId }),
    });
  }
  return recovered;
}

function readDedupeStateOrQuarantine(
  storage: ReturnType<typeof createModuleStorage>,
  file: string,
): AlertDedupeState {
  try {
    return storage.readJson(file, AlertDedupeStateSchema) ?? { version: 1, records: [] };
  } catch {
    let rawText = "";
    try {
      const fullPath = storage.resolve(file);
      if (fs.existsSync(fullPath)) {
        rawText = fs.readFileSync(fullPath, "utf8");
        fs.renameSync(fullPath, `${fullPath}.corrupt-${Date.now()}.json`);
      }
    } catch {
      /* ignore quarantine rename failure */
    }
    const recovered = recoverDedupeMarkersFromCorruptText(rawText);
    const healed: AlertDedupeState = { version: 1, records: recovered };
    if (recovered.length > 0) {
      try {
        storage.writeJson(file, healed);
      } catch {
        /* ignore */
      }
    }
    return healed;
  }
}

export class EvolutionAlertDedupeStore {
  private readonly storage;

  constructor(
    private readonly dataDir: string,
    private readonly transport?: typeof fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.storage = createModuleStorage(dataDir, "evolution");
  }

  get storagePath(): string {
    return this.storage.resolve(DEDUPE_FILE);
  }

  list(): EvolutionAlertRecord[] {
    return withModuleFileLock(this.storage, DEDUPE_FILE, () =>
      readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE).records,
    );
  }

  findAlert(key: string): EvolutionAlertRecord | undefined {
    const clean = key.trim();
    if (!clean) return undefined;
    return this.list().find(
      (r) => r.alertId === clean || r.correlationKey === clean || r.dedupeKey === clean,
    );
  }

  markDiscussionLinked(key: string, threadId: string): EvolutionAlertRecord | undefined {
    const clean = key.trim();
    if (!clean) return undefined;
    return withModuleFileLock(this.storage, DEDUPE_FILE, () => {
      const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
      const idx = state.records.findIndex(
        (r) => r.alertId === clean || r.correlationKey === clean || r.dedupeKey === clean,
      );
      if (idx < 0) return undefined;
      const updated: EvolutionAlertRecord = {
        ...state.records[idx],
        discussionThreadId: threadId,
        resolved: true,
        lastSeenAt: this.now().toISOString(),
      };
      state.records[idx] = updated;
      this.storage.writeJson(DEDUPE_FILE, state);
      return updated;
    });
  }

  clearResolvedOrAll(dedupeKey?: string): { cleared: number } {
    return withModuleFileLock(this.storage, DEDUPE_FILE, () => {
      const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
      const before = state.records.length;
      if (dedupeKey) {
        state.records = state.records.filter(
          (r) => r.dedupeKey !== dedupeKey && r.alertId !== dedupeKey && r.correlationKey !== dedupeKey,
        );
      } else {
        state.records = [];
      }
      this.storage.writeJson(DEDUPE_FILE, state);
      return { cleared: before - state.records.length };
    });
  }

  async evaluateAndNotify(
    rawInput: EvolutionAlertInput,
    opts: {
      now?: Date;
      fetch?: typeof fetch;
      feishuWebhook?: { webhookUrl: string; signingSecret?: string } | null;
      onNotifyInbox?: (record: EvolutionAlertRecord) => void;
    } = {},
  ): Promise<EvaluateAlertResult> {
    const input = EvolutionAlertInputSchema.parse(rawInput);
    const nowDt = opts.now ?? this.now();
    const nowMs = nowDt.getTime();
    const nowIso = nowDt.toISOString();
    const day = input.day ?? shanghaiDayString(nowDt);
    const normEntity = normalizeEntityId(input.entityId);
    const dedupeKey = `${input.category}:${normEntity}:${day}`;
    const isCostRedline =
      (input.category === "billing" || input.category === "renewal") && input.severity !== "info";
    const correlationKey = isCostRedline ? `cost_redline:${day}` : undefined;
    const alertId = makeCompactAlertId(correlationKey ?? dedupeKey);
    const inboxLink = buildEvolutionInboxLink({ alertKey: alertId });

    const safeTitle = redactSecrets(input.title).trim();
    const safeSummary = redactSecrets(input.summary).trim();

    let decision!: {
      emitted: boolean;
      shouldSendFeishu: boolean;
      notifyInbox: boolean;
      reason: EvaluateAlertResult["reason"];
      record: EvolutionAlertRecord;
    };

    withModuleFileLock(this.storage, DEDUPE_FILE, () => {
      const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);

      const exactIdx = state.records.findIndex((r) => r.dedupeKey === dedupeKey);
      const corrIdx =
        exactIdx < 0 && correlationKey
          ? state.records.findIndex((r) => r.correlationKey === correlationKey)
          : -1;
      const matchIdx = exactIdx >= 0 ? exactIdx : corrIdx;

      if (matchIdx >= 0) {
        const existing = state.records[matchIdx];
        const cats = Array.from(
          new Set<EvolutionAlertCategory>([...existing.correlatedCategories, existing.category, input.category]),
        );
        const mergedSummary =
          corrIdx >= 0 && !existing.summary.includes(safeTitle)
            ? `${existing.summary}；同日关联：${safeTitle}`.slice(0, 1000)
            : existing.summary;
        const activeLease =
          typeof existing.feishuSendingUntil === "number" && existing.feishuSendingUntil > nowMs;
        const canBackfillFeishu = input.sendFeishu && !existing.feishuSent && !activeLease;
        const updated: EvolutionAlertRecord = {
          ...existing,
          alertId: existing.alertId ?? alertId,
          summary: mergedSummary,
          lastSeenAt: nowIso,
          suppressedCount: existing.suppressedCount + (canBackfillFeishu ? 0 : 1),
          correlatedCategories: cats,
          ...(canBackfillFeishu ? { feishuSendingUntil: nowMs + FEISHU_SEND_LEASE_MS } : {}),
        };
        state.records[matchIdx] = updated;
        this.storage.writeJson(DEDUPE_FILE, state);
        decision = {
          emitted: false,
          shouldSendFeishu: canBackfillFeishu,
          notifyInbox: false,
          reason: corrIdx >= 0 ? "suppressed_same_day_cost_redline" : "suppressed_same_day_duplicate",
          record: updated,
        };
        return;
      }

      const fresh: EvolutionAlertRecord = {
        alertId,
        dedupeKey,
        ...(correlationKey ? { correlationKey } : {}),
        category: input.category,
        entityId: normEntity,
        title: safeTitle,
        summary: safeSummary,
        severity: input.severity,
        day,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        ...(input.sendFeishu ? { feishuSendingUntil: nowMs + FEISHU_SEND_LEASE_MS } : {}),
        suppressedCount: 0,
        correlatedCategories: [input.category],
        resolved: false,
        feishuSent: false,
        inboxLink,
      };
      state.records.unshift(fresh);
      if (state.records.length > MAX_STORED_ALERTS) {
        state.records = state.records.slice(0, MAX_STORED_ALERTS);
      }
      this.storage.writeJson(DEDUPE_FILE, state);
      decision = {
        emitted: true,
        shouldSendFeishu: input.sendFeishu,
        notifyInbox: true,
        reason: "emitted",
        record: fresh,
      };
    });

    if (decision.notifyInbox) {
      opts.onNotifyInbox?.(decision.record);
    }

    let feishuDispatched = false;
    let feishuSummary: string | undefined;
    const blockedByRuntimePolicy =
      (opts.feishuWebhook === undefined && isReadOnlyMachine(this.dataDir)) ||
      isFeishuQuietHours(this.dataDir, nowDt);
    if (decision.shouldSendFeishu && !blockedByRuntimePolicy) {
      const secret = opts.feishuWebhook !== undefined ? opts.feishuWebhook : readSealedFeishuWebhook(this.dataDir);
      if (secret?.webhookUrl) {
        const prefixMap: Record<EvolutionAlertCategory, string> = {
          billing: "计费红线",
          renewal: "续费红灯",
          phone_share: "精选素材",
        };
        feishuSummary = formatEvolutionFeishuSummary({
          prefix: prefixMap[decision.record.category],
          body: `${decision.record.title} ${decision.record.summary}`,
          inboxLink: decision.record.inboxLink,
          webhookUrl: secret.webhookUrl,
          signingSecret: secret.signingSecret,
        });
        try {
          await sendFeishuText({
            webhookUrl: secret.webhookUrl,
            signingSecret: secret.signingSecret,
            text: feishuSummary,
            now: nowDt,
            fetch: opts.fetch ?? this.transport,
          });
          feishuDispatched = true;
          withModuleFileLock(this.storage, DEDUPE_FILE, () => {
            const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
            const idx = state.records.findIndex(
              (r) => r.alertId === decision.record.alertId || r.dedupeKey === decision.record.dedupeKey,
            );
            if (idx >= 0) {
              const next: EvolutionAlertRecord = {
                ...state.records[idx],
                feishuSent: true,
                lastSentAt: nowIso,
                feishuSummary,
              };
              delete next.feishuSendingUntil;
              state.records[idx] = next;
              decision.record = next;
              this.storage.writeJson(DEDUPE_FILE, state);
            }
          });
        } catch {
          withModuleFileLock(this.storage, DEDUPE_FILE, () => {
            const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
            const idx = state.records.findIndex(
              (r) => r.alertId === decision.record.alertId || r.dedupeKey === decision.record.dedupeKey,
            );
            if (idx >= 0 && state.records[idx].feishuSendingUntil !== undefined) {
              const next = { ...state.records[idx] };
              delete next.feishuSendingUntil;
              state.records[idx] = next;
              decision.record = next;
              this.storage.writeJson(DEDUPE_FILE, state);
            }
          });
        }
      } else {
        withModuleFileLock(this.storage, DEDUPE_FILE, () => {
          const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
          const idx = state.records.findIndex(
            (r) => r.alertId === decision.record.alertId || r.dedupeKey === decision.record.dedupeKey,
          );
          if (idx >= 0 && state.records[idx].feishuSendingUntil !== undefined) {
            const next = { ...state.records[idx] };
            delete next.feishuSendingUntil;
            state.records[idx] = next;
            decision.record = next;
            this.storage.writeJson(DEDUPE_FILE, state);
          }
        });
      }
    } else if (decision.shouldSendFeishu) {
      withModuleFileLock(this.storage, DEDUPE_FILE, () => {
        const state = readDedupeStateOrQuarantine(this.storage, DEDUPE_FILE);
        const idx = state.records.findIndex(
          (r) => r.alertId === decision.record.alertId || r.dedupeKey === decision.record.dedupeKey,
        );
        if (idx >= 0 && state.records[idx].feishuSendingUntil !== undefined) {
          const next = { ...state.records[idx] };
          delete next.feishuSendingUntil;
          state.records[idx] = next;
          decision.record = next;
          this.storage.writeJson(DEDUPE_FILE, state);
        }
      });
    }

    return {
      emitted: decision.emitted,
      suppressed: !decision.emitted && !feishuDispatched,
      reason: decision.reason,
      record: decision.record,
      feishuDispatched,
      ...(feishuSummary ? { feishuSummary } : {}),
    };
  }
}

export function buildEvolutionAlertDiscussionPrompt(
  alert: EvolutionAlertRecord,
  customPrompt?: string,
): string {
  const lines = [
    `# 演进告警讨论：${alert.title}`,
    `- 告警标识：\`${alert.alertId ?? alert.dedupeKey}\``,
    `- 类别：${alert.category}${alert.correlatedCategories.length > 1 ? `（同日关联：${alert.correlatedCategories.join(" / ")}）` : ""}`,
    `- 日期：${alert.day}`,
    `- 摘要：${alert.summary}`,
    "",
    customPrompt?.trim() || "请帮我核查该告警根因，并给出可执行的收敛与处理方案。",
  ];
  return lines.join("\n");
}
