import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { guardAccount } from "../infra/gateway/redlineGate";
import { isRow, rowsOf, type Row } from "../infra/gateway/storage";
import { readProtectedFile } from "../infra/secretStore";
import { isDeprecatedLennySource } from "../shared/gatewayVaultProtocol";
import { normalizeDevinPlanTier } from "../shared/devinAuthParser";
import { redactSecrets } from "../shared/redaction";
import { accountKey, atomicWriteSync, maskAccountSecrets, publicText, registerAccountSecrets, withSyncLock } from "./mcpVault";
import { AccountAuthStateSchema, QuotaErrorCodeSchema } from "../shared/contracts/ssot";
const windowRow = z.object({ name: publicText, pool: publicText.optional(), family: publicText.optional(),
  remainingPct: z.number().min(0).max(100).optional(), resetsAt: z.iso.datetime().optional(), scope: z.enum(["model", "cloud"]).optional() });
export const quotaModelId = (value: unknown) => {
  const id = publicString(value);
  return id && /^[a-z0-9][a-z0-9._:/-]{0,149}$/i.test(id) ? id : undefined;
};
const quotaEntry = z.object({ provider: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/), accountId: publicText.nullable(),
  resetCards: z.object({ count: z.int().nonnegative(), until: z.iso.datetime().optional(), cards: z.array(z.object({ id: publicText.optional(), until: z.iso.datetime().optional() })) }).optional(),
  readAt: z.iso.datetime(), sampledAt: z.iso.datetime().optional(), plan: publicText.optional(), windows: z.array(windowRow), models: z.array(publicText.refine(id => quotaModelId(id) === id)).optional(),
  authState: AccountAuthStateSchema.optional(), lastErrorCode: QuotaErrorCodeSchema.optional(), needsReauth: z.boolean().optional(),
  expiredAuthEpoch: z.number().int().positive().optional(),
  expiredAuthFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  lastAttemptAt: z.iso.datetime().optional(), lastError: publicText.optional() });
const schema = z.object({ version: z.literal(1), revision: z.int().nonnegative(), updatedAt: z.iso.datetime().nullable(), entries: z.array(quotaEntry) });
export type QuotaEntry = z.infer<typeof quotaEntry>;
export type QuotaState = z.infer<typeof schema>;

/** Return last successful sample timestamp; undefined if an entry only ever recorded failure attempts. */
export function quotaEntrySampledAt(
  entry: Pick<QuotaEntry, "readAt" | "sampledAt" | "windows" | "lastErrorCode" | "authState" | "needsReauth"> | undefined,
): string | undefined {
  if (!entry) return undefined;
  if (entry.sampledAt) return entry.sampledAt;
  if (entry.windows.length > 0) return entry.readAt;
  if (entry.lastErrorCode || entry.authState === "expired" || entry.needsReauth) return undefined;
  return entry.readAt;
}
const empty: QuotaState = { version: 1, revision: 0, updatedAt: null, entries: [] };
const percent = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : undefined;
const publicString = (v: unknown) => { const r = publicText.safeParse(v); return r.success ? r.data : undefined; };
/**
 * Redacts, normalizes, and bounds a quota error message so it always passes `publicText`
 * (`<= 300` chars, non-empty, secret-free) without breaking batch `QuotaCache` writes.
 */
export function sanitizeQuotaLastError(raw: unknown, fallback = "quota_collection_failed"): string {
  const safeFallback = publicString(fallback) ?? "quota_collection_failed";
  if (typeof raw !== "string") return safeFallback;
  const cleaned = redactSecrets(maskAccountSecrets(raw))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 300)
    .trim();
  if (!cleaned) return safeFallback;
  return publicString(cleaned) ?? safeFallback;
}
export function quotaTimestamp(value: unknown) {
  const stamp = typeof value === "string" && !/^\d+$/.test(value) ? Date.parse(value) :
    typeof value === "number" || typeof value === "string" ? (Number(value) < 1e11 ? Number(value) * 1000 : Number(value)) : NaN;
  return Number.isFinite(stamp) && Math.abs(stamp) < 8.64e15 ? new Date(stamp).toISOString() : undefined;
}
export function isQuotaCollectionErrorSignal(row: Row): { code: "timeout" | "upstream_error"; message: string } | undefined {
  const status = row.statusCode ?? row.status ?? (isRow(row.error) ? (row.error.statusCode ?? row.error.status) : undefined);
  const rawErrCode =
    typeof row.errorCode === "string" ? row.errorCode
    : typeof row.code === "string" ? row.code
    : isRow(row.error) && typeof row.error.code === "string" ? row.error.code : undefined;
  const rawMsg =
    (typeof row.error === "string" ? row.error : isRow(row.error) && typeof row.error.message === "string" ? row.error.message : "") ||
    (typeof row.message === "string" ? row.message : "");
  const hasErrorSignal = Boolean(
    row.error ||
    row.signIn === "expired" ||
    row.authExpired === true ||
    (typeof status === "number" && status >= 400),
  );
  if (!hasErrorSignal) return undefined;
  const isTimeout = status === 504 || row.timedOut === true || rawErrCode === "timeout" || rawErrCode === "ETIMEDOUT";
  const fallbackMsg = typeof status === "number" ? `HTTP ${status}` : row.signIn === "expired" ? "quota_endpoint_401" : "quota_collection_failed";
  const safeMsg = sanitizeQuotaLastError(rawMsg, fallbackMsg);
  return { code: isTimeout ? "timeout" : "upstream_error", message: safeMsg };
}

export function isExpiredAuthSignal(_row: Row): boolean {
  // Decoupled per v0.2.7 (F-047): usage/quota responses (including HTTP 401/403/timeout)
  // must NEVER invalidate an OAuth credential or mark needsReauth=true. Only real OAuth
  // refresh InvalidGrantError marks an account expired.
  return false;
}

export function normalizePluginQuota(provider: string, data: Row, attributedAccount?: string): QuotaEntry[] {
  registerAccountSecrets(data);
  const known = rowsOf(data.accounts);
  const now = new Date().toISOString();
  return (known.length ? known : [data]).flatMap(row => {
    const quota = isRow(row.quota) ? row.quota : row;
    const accountId = row.accountId ?? row.user ?? quota.user ?? attributedAccount;
    guardAccount(provider, accountId, row);
    guardAccount(provider, accountId, quota);
    if ((accountId !== undefined && !publicString(accountId)) ||
        (attributedAccount && accountId && attributedAccount.toLowerCase() !== String(accountId).toLowerCase())) return [];
    const collectionError = isQuotaCollectionErrorSignal(row) ?? isQuotaCollectionErrorSignal(quota);
    if (collectionError) {
      if (!accountId) return [];
      const entry = quotaEntry.safeParse({
        provider,
        accountId,
        readAt: quotaTimestamp(row.readAt ?? quota.readAt ?? row.at) ?? now,
        plan: publicString(quota.plan ?? row.plan),
        windows: [],
        lastAttemptAt: now,
        lastErrorCode: collectionError.code,
        lastError: collectionError.message,
      });
      return entry.success ? [entry.data] : [];
    }
    const numeric = percent(quota.remainingPct ?? quota.remaining ?? quota.left) ?? (typeof quota.used === "number" ? percent(100 - quota.used) : undefined);
    const raw = rowsOf(quota.windows ?? quota.pools);
    const windows = (raw.length ? raw : numeric === undefined ? [] : [{ name: "Usage", remainingPct: numeric, resetsAt: quota.resetsAt }]).flatMap(w => {
      const result = windowRow.safeParse({ name: publicString(w.name ?? w.label ?? w.id), pool: publicString(w.pool ?? w.group), family: publicString(w.family),
        remainingPct: typeof w.used === "number" ? percent(100 - w.used) : percent(w.remainingPct ?? w.remaining ?? w.left),
        resetsAt: quotaTimestamp(w.resetsAt ?? w.resetAt), scope: w.scope === "cloud" || w.scope === "model" ? w.scope : undefined });
      return result.success ? [result.data] : [];
    });
    const rawPlan = publicString(
      quota.plan ?? row.plan ?? quota.tier ?? row.tier ?? quota.subscriptionType ?? row.subscriptionType,
    );
    const noPaidSubscription =
      quota.hasPaidSubscription === false ||
      row.hasPaidSubscription === false ||
      quota.isFree === true ||
      row.isFree === true;
    const plan =
      provider === "devin"
        ? (normalizeDevinPlanTier(rawPlan, { noPaidSubscription })?.planLabel ?? rawPlan)
        : rawPlan;
    if (!windows.length && !plan) return [];
    const ts = quotaTimestamp(row.readAt ?? quota.readAt ?? row.at) ?? now;
    const entry = quotaEntry.safeParse({ provider, accountId: accountId ?? null,
      readAt: ts, ...(windows.length ? { sampledAt: ts } : {}), lastAttemptAt: now, plan, windows,
      ...(windows.length ? { authState: "ok" as const, needsReauth: false } : {}) });
    return entry.success ? [entry.data] : [];
  });
}
export class QuotaCache {
  private file: string;
  constructor(stateDir: string) { this.file = join(stateDir, "quotas-cache.json"); }
  private lastRevision = 0;
  currentRevision() { return this.lastRevision; }
  private load(includeDeprecated = false): QuotaState {
      const bytes = readProtectedFile(this.file, false);
      const state = bytes ? schema.parse(JSON.parse(bytes.toString())) : {...structuredClone(empty), revision:this.lastRevision};
      for (const e of state.entries) guardAccount(e.provider, e.accountId ?? undefined, e);
      this.lastRevision = Math.max(this.lastRevision,state.revision);
      return includeDeprecated ? state : { ...state, entries: state.entries.filter(e => !isDeprecatedLennySource(e.provider)) };
  }
  private recoverLocked(includeDeprecated = false) {
    // Re-read under the writer lock before quarantining a damaged generation.
    try { return this.load(includeDeprecated); } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      const revision = Math.max(this.lastRevision,Date.now());
      let stamp = Date.now();
      while (fs.lstatSync(this.file + ".corrupt-" + stamp,{throwIfNoEntry:false})) stamp++;
      fs.renameSync(this.file,this.file + ".corrupt-" + stamp);
      const state = {...structuredClone(empty),revision};
      atomicWriteSync(this.file,JSON.stringify(state));
      return state;
    }
  }
  read(): QuotaState {
    try { return this.load(); }
    catch { return withSyncLock(this.file + ".lock", () => this.recoverLocked()); }
  }
  private write(old: QuotaState, entries: QuotaEntry[]) {
    const state = schema.parse({ version: 1, revision: Math.max(old.revision, this.lastRevision) + 1, updatedAt: new Date().toISOString(), entries });
    atomicWriteSync(this.file, JSON.stringify(state));
    this.lastRevision = state.revision;
    return state;
  }
  update(updates: readonly QuotaEntry[]): QuotaState { return this.updateWithChanges(updates).state; }
  updateWithChanges(updates: readonly QuotaEntry[]): { state: QuotaState; wrote: Set<string> } {
    if (!updates.length) return { state: this.read(), wrote: new Set() };
    for (const e of updates) guardAccount(e.provider, e.accountId ?? undefined, e);
    return withSyncLock(this.file + ".lock", () => {
      const old = this.recoverLocked(true);
      const key = (e: QuotaEntry) => accountKey(e.provider, e.accountId ?? "");
      const before = new Map(old.entries.map(e => [key(e), e]));
      const entries = new Map(before);
      for (const raw of updates) {
        if (isDeprecatedLennySource(raw.provider)) continue;
        const next = quotaEntry.parse(JSON.parse(JSON.stringify(raw)));
        const isExpired = next.authState === "expired" || next.needsReauth === true;
        const hasAttemptError = next.lastErrorCode !== undefined || next.lastError !== undefined;
        const isAttemptErrorOnly =
          !isExpired &&
          !next.windows.length &&
          (hasAttemptError || (!next.plan && next.models === undefined && next.lastAttemptAt !== undefined));
        if (!next.windows.length && !next.plan && next.models === undefined && !isExpired && !isAttemptErrorOnly) continue;
        const k = key(next), current = entries.get(k);
        if (!isAttemptErrorOnly && !isExpired && current && current.readAt > next.readAt) continue;
        const hadExplicitModels = raw.models !== undefined;
        if (next.provider === "devin" && next.plan) {
          const normDevin = normalizeDevinPlanTier(next.plan);
          if (normDevin) next.plan = normDevin.planLabel;
        }
        const devinPlanChanged = Boolean(
          next.provider === "devin" &&
            current &&
            next.plan &&
            (normalizeDevinPlanTier(current.plan)?.tier !== normalizeDevinPlanTier(next.plan)?.tier ||
              (normalizeDevinPlanTier(next.plan)?.tier === "free" &&
                normalizeDevinPlanTier(current.plan)?.tier !== "free")),
        );
        if (current && next.models === undefined && current.models !== undefined) next.models = current.models;
        if (current && !next.plan && current.plan) next.plan = current.plan;
        if (current && !devinPlanChanged && next.resetCards === undefined && current.resetCards !== undefined) next.resetCards = current.resetCards;
        if (isExpired) {
          const prevSampledAt = next.windows.length ? (next.sampledAt ?? next.readAt) : quotaEntrySampledAt(current);
          const merged: QuotaEntry = {
            ...(current ?? {}),
            ...next,
            readAt: current?.readAt ?? next.readAt,
            windows: next.windows.length ? next.windows : (current?.windows ?? []),
            plan: next.plan ?? current?.plan,
            models: next.models ?? current?.models,
            resetCards: next.resetCards ?? current?.resetCards,
            expiredAuthEpoch: next.expiredAuthEpoch ?? current?.expiredAuthEpoch,
            expiredAuthFingerprint: next.expiredAuthFingerprint ?? current?.expiredAuthFingerprint,
            lastAttemptAt: next.lastAttemptAt ?? next.readAt,
            authState: "expired",
            lastErrorCode: next.lastErrorCode ?? "auth_expired",
            needsReauth: true,
          };
          if (prevSampledAt) merged.sampledAt = prevSampledAt;
          else delete merged.sampledAt;
          entries.set(k, merged);
        } else if (isAttemptErrorOnly) {
          // Retain the last valid quota windows & sampledAt; never promote first-failure timestamp to sampledAt.
          const prevSampledAt = quotaEntrySampledAt(current);
          const merged: QuotaEntry = {
            ...(current ?? next),
            readAt: current?.readAt ?? next.readAt,
            windows: current?.windows ?? [],
            plan: next.provider === "devin" ? (current?.plan ?? next.plan) : (next.plan ?? current?.plan),
            models: current?.models ?? next.models,
            resetCards: current?.resetCards ?? next.resetCards,
            lastAttemptAt: next.lastAttemptAt ?? next.readAt,
            ...(next.lastErrorCode !== undefined ? { lastErrorCode: next.lastErrorCode } : {}),
            ...(next.lastError !== undefined ? { lastError: next.lastError } : {}),
          };
          if (prevSampledAt) merged.sampledAt = prevSampledAt;
          else delete merged.sampledAt;
          entries.set(k, merged);
        } else if (current && !next.windows.length && !devinPlanChanged && hadExplicitModels && next.models !== undefined) {
          // Model-only responses update routing metadata without resetting the age of known quota.
          entries.set(k, {
            ...current,
            plan: next.plan ?? current.plan,
            models: next.models,
            ...(next.lastAttemptAt !== undefined ? { lastAttemptAt: next.lastAttemptAt } : {}),
          });
        } else {
          if (current && !next.windows.length && next.plan) {
            if (devinPlanChanged) {
              // Tier changed (e.g. Devin Max -> Devin Free): clear stale paid windows & reset cards.
              next.windows = [];
              delete next.resetCards;
            } else if (current.windows.length > 0) {
              next.windows = current.windows;
            }
          }
          if (next.windows.length > 0) {
            next.sampledAt = next.sampledAt ?? next.readAt;
          } else {
            const prevSampledAt = quotaEntrySampledAt(current);
            if (prevSampledAt) next.sampledAt = prevSampledAt;
          }
          if (next.windows.length > 0 && (next.authState === undefined || next.authState === "ok")) {
            next.authState = "ok";
            next.needsReauth = false;
            delete next.expiredAuthEpoch;
            delete next.expiredAuthFingerprint;
            delete next.lastErrorCode;
            delete next.lastError;
          }
          if (current && !current.lastError && !current.lastErrorCode && current.readAt === next.readAt) {
            // Preserve previous lastAttemptAt on idempotent replay so quotaRevision does not churn.
            if (current.lastAttemptAt !== undefined) next.lastAttemptAt = current.lastAttemptAt;
            else delete next.lastAttemptAt;
          }
          entries.set(k, next);
        }
      }
      const wrote = new Set([...entries].filter(([k,e]) => !isDeepStrictEqual(before.get(k), e)).map(([k]) => k));
      const persisted = wrote.size ? this.write(old, [...entries.values()]) : old;
      return { state: { ...persisted, entries: persisted.entries.filter(e => !isDeprecatedLennySource(e.provider)) }, wrote };
    });
  }
  delete(provider: string, accountId: string) {
    guardAccount(provider, accountId);
    return withSyncLock(this.file + ".lock", () => {
      const old = this.recoverLocked(), key = accountKey(provider, accountId);
      const entries = old.entries.filter(e => e.accountId === null || accountKey(e.provider, e.accountId) !== key);
      return entries.length === old.entries.length ? old : this.write(old, entries);
    });
  }
}
export function removeCachedQuota(stateDir: string, provider: string, accountId: string) {
  return new QuotaCache(stateDir).delete(provider, accountId);
}
