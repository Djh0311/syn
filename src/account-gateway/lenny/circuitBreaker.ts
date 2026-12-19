import { createHash } from "node:crypto";
import type {
  ClearLennyCooldownRequest,
  LennyChannelCooldown,
  LennyCooldownTier,
  ReportLennyCooldownRequest,
} from "../../shared/contracts/lenny";
import { redactSecrets } from "../../shared/redaction";

const MAX_COOLDOWN_ENTRIES = 1024;
const PROBE_LEASE_MS = 60_000;
const STALE_EXPIRED_GC_MS = 3_600_000;

interface InternalCooldownEntry {
  key: string;
  source: string;
  accountId?: string;
  modelId?: string;
  errorFingerprint?: string;
  tier: LennyCooldownTier;
  reason: string;
  untilMs: number;
  lastFailureMs: number;
  consecutiveFailures: number;
  probeInFlight: boolean;
  probeStartedAtMs: number;
}

export interface CooldownLookupResult {
  cooldownUntilMs: number | null;
  probeAllowed: boolean;
  tier?: LennyCooldownTier;
  reason?: string;
}

function makeCooldownKey(source: string, accountId?: string, modelId?: string, errorFingerprint?: string): string {
  const raw = [
    source.trim().toLowerCase(),
    (accountId ?? "").trim().toLowerCase(),
    (modelId ?? "").trim().toLowerCase(),
    (errorFingerprint ?? "").trim().toLowerCase(),
  ].join("|");
  if (raw.length <= 240) return raw;
  return `${source.trim().toLowerCase().slice(0, 48)}|${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export function buildErrorFingerprint(status: number, code?: string | number | null, message?: string): string {
  const cleanCode = code !== undefined && code !== null ? String(code).trim().toLowerCase().slice(0, 48) : "none";
  const normMsg = (message ?? "").toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160);
  const digest = createHash("sha256").update(`${status}:${cleanCode}:${normMsg}`).digest("hex").slice(0, 12);
  return `${status}:${cleanCode}:${digest}`;
}

export function classifyCooldownTier(status: number, code?: string | number | null, message?: string): LennyCooldownTier {
  const hay = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (status === 401 || /invalid_auth|auth_expired|unauthorized|reauth_required|invalid_api_key|invalid_token/.test(hay)) {
    return "auth_invalid";
  }
  if (status === 429 || /quota_exhausted|rate_limit|insufficient_quota|exhausted|depleted/.test(hay)) {
    return "quota_exhausted";
  }
  if (status === 400 || status === 403 || status === 404 || status === 422) {
    return "protocol_error";
  }
  return "transient_502";
}

function defaultDurationForTier(tier: LennyCooldownTier, consecutiveFailures: number): number {
  if (tier === "auth_invalid") return 300_000;
  if (tier === "quota_exhausted") return 300_000;
  if (tier === "protocol_error") return 120_000;
  const shift = Math.min(4, Math.max(0, consecutiveFailures - 1));
  return 15_000 * (1 << shift);
}

export class LennyCircuitBreaker {
  private readonly entries = new Map<string, InternalCooldownEntry>();

  private prune(nowMs: number) {
    for (const [k, entry] of this.entries) {
      if (entry.probeInFlight && nowMs - entry.probeStartedAtMs >= PROBE_LEASE_MS) {
        entry.probeInFlight = false;
      }
      if (!entry.probeInFlight && nowMs - (entry.untilMs > 0 ? entry.untilMs : entry.lastFailureMs) >= STALE_EXPIRED_GC_MS) {
        this.entries.delete(k);
      }
    }
    while (this.entries.size > MAX_COOLDOWN_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private matchesScope(
    entry: InternalCooldownEntry,
    source: string,
    accountId?: string,
    modelId?: string,
  ): boolean {
    if (entry.source.toLowerCase() !== source.trim().toLowerCase()) return false;
    if (entry.accountId) {
      if (!accountId || entry.accountId.toLowerCase() !== accountId.trim().toLowerCase()) return false;
    }
    if (entry.modelId) {
      if (!modelId || entry.modelId.toLowerCase() !== modelId.trim().toLowerCase()) return false;
    }
    return true;
  }

  recordFailure(input: {
    source: string;
    accountId?: string;
    modelId?: string;
    status: number;
    code?: string | number | null;
    message?: string;
    retryAfterMs?: number;
    nowMs?: number;
  }): LennyChannelCooldown {
    const nowMs = input.nowMs ?? Date.now();
    this.prune(nowMs);
    const tier = classifyCooldownTier(input.status, input.code, input.message);
    const safeReason = redactSecrets(input.message || `HTTP ${input.status}`).replace(/[\r\n]+/g, " ").trim().slice(0, 400) || `HTTP ${input.status}`;
    const fingerprint = tier === "auth_invalid" ? "auth" : buildErrorFingerprint(input.status, input.code, safeReason);
    const scopedModel = tier === "auth_invalid" ? undefined : input.modelId;
    const key = makeCooldownKey(input.source, input.accountId, scopedModel, fingerprint);
    const prev = this.entries.get(key);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const retryMs =
      typeof input.retryAfterMs === "number" && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
        ? Math.min(86_400_000, Math.max(5_000, input.retryAfterMs))
        : defaultDurationForTier(tier, consecutiveFailures);
    const threshold = tier === "transient_502" ? 2 : tier === "quota_exhausted" ? 3 : 1;
    const tripped = consecutiveFailures >= threshold;
    const untilMs = tripped ? nowMs + retryMs : 0;
    const next: InternalCooldownEntry = {
      key,
      source: input.source.trim(),
      ...(input.accountId?.trim() ? { accountId: input.accountId.trim() } : {}),
      ...(scopedModel?.trim() ? { modelId: scopedModel.trim() } : {}),
      errorFingerprint: fingerprint,
      tier,
      reason: safeReason,
      untilMs,
      lastFailureMs: nowMs,
      consecutiveFailures,
      probeInFlight: false,
      probeStartedAtMs: 0,
    };
    this.entries.delete(key);
    this.entries.set(key, next);
    this.prune(nowMs);
    return this.toPublic(next);
  }

  reportCooldown(req: ReportLennyCooldownRequest, nowMs = Date.now()): LennyChannelCooldown {
    this.prune(nowMs);
    const parsedReset = req.resetAt ? Date.parse(req.resetAt) : NaN;
    const durationMs =
      Number.isFinite(parsedReset) && parsedReset > nowMs
        ? Math.min(86_400_000, parsedReset - nowMs)
        : req.durationMs ?? defaultDurationForTier(req.tier, 1);
    const fingerprint = req.errorFingerprint?.trim() || req.tier;
    const key = makeCooldownKey(req.source, req.accountId, req.modelId, fingerprint);
    const prev = this.entries.get(key);
    const next: InternalCooldownEntry = {
      key,
      source: req.source.trim(),
      ...(req.accountId?.trim() ? { accountId: req.accountId.trim() } : {}),
      ...(req.modelId?.trim() ? { modelId: req.modelId.trim() } : {}),
      errorFingerprint: fingerprint,
      tier: req.tier,
      reason: redactSecrets(req.reason).replace(/[\r\n]+/g, " ").trim().slice(0, 400) || req.tier,
      untilMs: nowMs + durationMs,
      lastFailureMs: nowMs,
      consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
      probeInFlight: false,
      probeStartedAtMs: 0,
    };
    this.entries.delete(key);
    this.entries.set(key, next);
    this.prune(nowMs);
    return this.toPublic(next);
  }

  clearCooldown(req: ClearLennyCooldownRequest = {}): number {
    let removed = 0;
    const src = req.source?.trim().toLowerCase();
    const acc = req.accountId?.trim().toLowerCase();
    const mod = req.modelId?.trim().toLowerCase();
    for (const [k, entry] of this.entries) {
      if (src && entry.source.toLowerCase() !== src) continue;
      if (acc && entry.accountId?.toLowerCase() !== acc) continue;
      if (mod && entry.modelId?.toLowerCase() !== mod) continue;
      this.entries.delete(k);
      removed += 1;
    }
    return removed;
  }

  recordSuccess(input: { source: string; accountId?: string; modelId?: string }) {
    for (const [k, entry] of this.entries) {
      if (this.matchesScope(entry, input.source, input.accountId, input.modelId)) {
        this.entries.delete(k);
      }
    }
  }

  getCooldownState(input: { source: string; accountId?: string; modelId?: string; nowMs?: number }): CooldownLookupResult {
    const nowMs = input.nowMs ?? Date.now();
    this.prune(nowMs);
    let maxActiveUntil: number | null = null;
    let activeEntry: InternalCooldownEntry | undefined;
    let expiredEntry: InternalCooldownEntry | undefined;
    let probeBlocked = false;

    for (const entry of this.entries.values()) {
      if (!this.matchesScope(entry, input.source, input.accountId, input.modelId)) continue;
      if (entry.untilMs === 0 && !entry.probeInFlight) continue;
      if (entry.untilMs > nowMs) {
        if (maxActiveUntil === null || entry.untilMs > maxActiveUntil) {
          maxActiveUntil = entry.untilMs;
          activeEntry = entry;
        }
      } else if (entry.probeInFlight) {
        probeBlocked = true;
        activeEntry = activeEntry ?? entry;
      } else {
        expiredEntry = expiredEntry ?? entry;
      }
    }

    if (maxActiveUntil !== null && activeEntry) {
      return { cooldownUntilMs: maxActiveUntil, probeAllowed: false, tier: activeEntry.tier, reason: activeEntry.reason };
    }
    if (probeBlocked && activeEntry) {
      return { cooldownUntilMs: nowMs + 15_000, probeAllowed: false, tier: activeEntry.tier, reason: activeEntry.reason };
    }
    if (expiredEntry) {
      return { cooldownUntilMs: nowMs + 1, probeAllowed: true, tier: expiredEntry.tier, reason: expiredEntry.reason };
    }
    return { cooldownUntilMs: null, probeAllowed: false };
  }

  tryAcquireProbe(input: { source: string; accountId?: string; modelId?: string; nowMs?: number }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    const state = this.getCooldownState({ ...input, nowMs });
    if (state.cooldownUntilMs === null) return true;
    if (!state.probeAllowed) return false;
    for (const entry of this.entries.values()) {
      if (this.matchesScope(entry, input.source, input.accountId, input.modelId) && entry.untilMs > 0 && entry.untilMs <= nowMs) {
        entry.probeInFlight = true;
        entry.probeStartedAtMs = nowMs;
      }
    }
    return true;
  }

  earliestActiveCooldownUntilMs(nowMs = Date.now()): number | null {
    let earliest: number | null = null;
    for (const entry of this.entries.values()) {
      const nextMs = entry.untilMs > nowMs
        ? entry.untilMs
        : entry.probeInFlight
          ? entry.probeStartedAtMs + PROBE_LEASE_MS
          : null;
      if (nextMs !== null && (earliest === null || nextMs < earliest)) {
        earliest = nextMs;
      }
    }
    return earliest;
  }

  listActiveCooldowns(nowMs = Date.now()): LennyChannelCooldown[] {
    this.prune(nowMs);
    const out: LennyChannelCooldown[] = [];
    for (const entry of this.entries.values()) {
      if (entry.untilMs > nowMs || entry.probeInFlight) {
        out.push(this.toPublic(entry));
      }
    }
    return out;
  }

  private toPublic(entry: InternalCooldownEntry): LennyChannelCooldown {
    return {
      key: entry.key,
      source: entry.source,
      ...(entry.accountId ? { accountId: entry.accountId } : {}),
      ...(entry.modelId ? { modelId: entry.modelId } : {}),
      ...(entry.errorFingerprint ? { errorFingerprint: entry.errorFingerprint } : {}),
      tier: entry.tier,
      reason: entry.reason,
      untilAt: new Date(entry.untilMs).toISOString(),
      consecutiveFailures: entry.consecutiveFailures,
      ...(entry.probeInFlight ? { probeInFlight: true } : {}),
    };
  }
}
