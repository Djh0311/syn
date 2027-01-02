import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LEGACY_PLUGIN_SOURCES } from "../shared/gatewayVaultProtocol";
import { readSelector, removed } from "../infra/gateway/selector";
import { readProtectedFile } from "../infra/secretStore";
import { accountKey, authExpiry, authString, isNativeProvider } from "./accountVault";
import { atomicWriteSync, withSyncLock } from "./mcpVault";
import type { AccountsEngine } from "./accountsEngine";
import { isNativeAuthFailure } from "./nativeAdapters";
import type { PluginHost, PluginUsageResult, Source } from "./pluginHost";
import { normalizePluginQuota, quotaEntrySampledAt, sanitizeQuotaLastError, type QuotaEntry } from "./quotaCache";

const KEEPALIVE_STATE_FILE = "plugin-keepalive-state.json";
const MAX_KEEPALIVE_ENTRIES = 4096;
const KEEPALIVE_RETENTION_MS = 7 * 24 * 3600_000;
const keepaliveStateSchema = z.object({
  version: z.literal(1),
  lastKeepaliveAt: z.record(z.string(), z.number().finite().nonnegative()),
});

export const DEFAULT_PLUGIN_REFRESH_LEAD_MS = 15 * 60_000;
export const DEFAULT_KEEPALIVE_USAGE_INTERVAL_MS = 4 * 3600_000;

export interface PluginRefreshSchedulerOptions {
  engine: AccountsEngine;
  plugins: PluginHost;
  writeQuota: (groups: QuotaEntry[][]) => unknown;
  shouldSuppressBackgroundRefresh?: () => boolean;
  onLog?: (level: "warn" | "error", message: string) => void;
  refreshLeadMs?: number;
  keepaliveUsageIntervalMs?: number;
  now?: () => number;
}

export class PluginRefreshScheduler {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly lastKeepaliveAt = new Map<string, number>();
  private readonly pausedAuthEpochs = new Map<string, { authEpoch: number; fingerprint: string }>();
  private readonly alertedExpiredEpochs = new Map<string, { authEpoch?: number; fingerprint?: string }>();
  private readonly keepaliveStateFile: string;
  private readonly refreshLeadMs: number;
  private readonly keepaliveUsageIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: PluginRefreshSchedulerOptions) {
    this.refreshLeadMs = options.refreshLeadMs ?? DEFAULT_PLUGIN_REFRESH_LEAD_MS;
    this.keepaliveUsageIntervalMs = options.keepaliveUsageIntervalMs ?? DEFAULT_KEEPALIVE_USAGE_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.keepaliveStateFile = join(options.engine.paths.stateDir, KEEPALIVE_STATE_FILE);
    this.loadKeepaliveState();
  }

  private readKeepaliveMapFromDisk(): Map<string, number> {
    const out = new Map<string, number>();
    try {
      const raw = readProtectedFile(this.keepaliveStateFile, false);
      if (!raw) return out;
      const parsed = keepaliveStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) return out;
      const cutoff = this.now() - KEEPALIVE_RETENTION_MS;
      for (const [k, ts] of Object.entries(parsed.data.lastKeepaliveAt)) {
        if (ts >= cutoff) out.set(k, ts);
      }
    } catch {
      // Corrupt or unreadable cooldown cache starts clean without blocking keepalive.
    }
    return out;
  }

  private loadKeepaliveState() {
    for (const [k, ts] of this.readKeepaliveMapFromDisk()) {
      this.lastKeepaliveAt.set(k, ts);
    }
  }

  private recordKeepaliveAt(key: string, ts: number) {
    this.lastKeepaliveAt.set(key, ts);
    try {
      fs.mkdirSync(this.options.engine.paths.stateDir, { recursive: true, mode: 0o700 });
      withSyncLock(this.keepaliveStateFile + ".lock", () => {
        const merged = this.readKeepaliveMapFromDisk();
        for (const [k, v] of this.lastKeepaliveAt) {
          const prev = merged.get(k) ?? 0;
          if (v > prev) merged.set(k, v);
        }
        merged.set(key, Math.max(merged.get(key) ?? 0, ts));
        const cutoff = this.now() - KEEPALIVE_RETENTION_MS;
        const entries = [...merged.entries()]
          .filter(([, v]) => v >= cutoff)
          .sort((a, b) => b[1] - a[1])
          .slice(0, MAX_KEEPALIVE_ENTRIES);
        atomicWriteSync(
          this.keepaliveStateFile,
          JSON.stringify({ version: 1, lastKeepaliveAt: Object.fromEntries(entries) }),
        );
      });
    } catch {
      this.options.onLog?.("warn", "Failed to persist plugin keepalive cooldown state");
    }
  }

  private credentialFingerprint(auth: Record<string, unknown>): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          authString(auth.refresh, auth.refresh_token, auth.refreshToken) ?? "",
          authString(auth.key, auth.apiKey, auth.api_key) ?? "",
          authString(auth.access, auth.access_token, auth.accessToken) ?? "",
        ]),
      )
      .digest("hex");
  }

  private readQuotaEntry(source: Source, accountId: string): QuotaEntry | undefined {
    const key = accountKey(source, accountId);
    return this.options.engine.quotaCache
      .read()
      .entries.find((e) => accountKey(e.provider, e.accountId ?? "") === key);
  }

  isAccountReauthPaused(source: Source, accountId: string, quotaEntry?: QuotaEntry): boolean {
    const key = accountKey(source, accountId);
    const snap = this.options.engine.vault.getAccountAuthWithEpoch(source, accountId);
    if (!snap) return false;
    const fp = this.credentialFingerprint(snap.auth);
    const recorded = this.pausedAuthEpochs.get(key);
    if (recorded) {
      if (recorded.authEpoch === snap.authEpoch && recorded.fingerprint === fp) return true;
      this.pausedAuthEpochs.delete(key);
      this.alertedExpiredEpochs.delete(key);
      return false;
    }
    const entry = quotaEntry ?? this.readQuotaEntry(source, accountId);
    if (entry?.needsReauth === true || entry?.authState === "expired") {
      if (entry.expiredAuthFingerprint !== undefined && entry.expiredAuthFingerprint !== fp) return false;
      if (entry.expiredAuthEpoch !== undefined) {
        if (entry.expiredAuthEpoch === snap.authEpoch) {
          this.pausedAuthEpochs.set(key, { authEpoch: snap.authEpoch, fingerprint: fp });
          return true;
        }
        return false;
      }
      const markedMs = Date.parse(entry.lastAttemptAt ?? entry.readAt ?? "");
      const updatedMs = snap.updatedAt ? Date.parse(snap.updatedAt) : NaN;
      if (Number.isFinite(markedMs) && (!Number.isFinite(updatedMs) || updatedMs <= markedMs)) {
        this.pausedAuthEpochs.set(key, { authEpoch: snap.authEpoch, fingerprint: fp });
        return true;
      }
    }
    return false;
  }

  eligiblePluginAccounts(source: Source) {
    const selector = readSelector(this.options.engine.dataDir);
    const quotaByAccount = new Map(
      this.options.engine.quotaCache.read().entries.map((e) => [accountKey(e.provider, e.accountId ?? ""), e]),
    );
    return this.options.engine.vault.list().filter(
      (a) =>
        a.provider === source &&
        !isNativeProvider(a.provider) &&
        a.on !== false &&
        !a.held &&
        this.options.engine.vault.owner(a.provider, a.accountId) === "syn-gateway" &&
        !removed(selector, a.provider, a.accountId) &&
        !this.isAccountReauthPaused(source, a.accountId, quotaByAccount.get(accountKey(a.provider, a.accountId))),
    );
  }

  async runCycle(signal?: AbortSignal): Promise<{ refreshed: number; keptAlive: number; expired: number }> {
    if (signal?.aborted) return { refreshed: 0, keptAlive: 0, expired: 0 };
    if (this.options.shouldSuppressBackgroundRefresh?.()) {
      return { refreshed: 0, keptAlive: 0, expired: 0 };
    }

    let refreshed = 0;
    let keptAlive = 0;
    let expired = 0;

    for (const source of LEGACY_PLUGIN_SOURCES) {
      if (signal?.aborted) break;
      if (!this.options.plugins.hasConfiguredPlugin(source)) continue;
      const accounts = this.eligiblePluginAccounts(source);
      for (const account of accounts) {
        if (signal?.aborted) break;
        const outcome = await this.refreshAccount(source, account.accountId, signal);
        if (outcome === "refreshed") refreshed++;
        else if (outcome === "keepalive") keptAlive++;
        else if (outcome === "expired") expired++;
      }
    }

    return { refreshed, keptAlive, expired };
  }

  async refreshAccount(
    source: Source,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<"refreshed" | "keepalive" | "skipped" | "expired" | "failed"> {
    if (signal?.aborted) return "skipped";
    if (this.options.shouldSuppressBackgroundRefresh?.()) return "skipped";

    const key = accountKey(source, accountId);
    const existing = this.inFlight.get(key);
    if (existing) {
      await existing;
      return "skipped";
    }

    let outcome: "refreshed" | "keepalive" | "skipped" | "expired" | "failed" = "skipped";
    const task = (async () => {
      const snap = this.options.engine.vault.getAccountAuthWithEpoch(source, accountId);
      const auth = snap?.auth ?? this.options.engine.vault.getAuth(source, accountId);
      if (!auth) return;
      if (this.isAccountReauthPaused(source, accountId)) return;

      const currentMs = this.now();
      const expiry = authExpiry(auth);
      const hasRefreshGrant = Boolean(auth.refresh || auth.refresh_token || auth.refreshToken);
      const needsRefreshByExpiry =
        Number.isFinite(expiry) && expiry <= currentMs + this.refreshLeadMs;
      const lastKeepalive = this.lastKeepaliveAt.get(key) ?? 0;
      const needsKeepalive = currentMs - lastKeepalive >= this.keepaliveUsageIntervalMs;

      const beforeEpoch = snap?.authEpoch;
      const beforeFp = snap ? this.credentialFingerprint(snap.auth) : undefined;
      if (hasRefreshGrant && (needsRefreshByExpiry || !Number.isFinite(expiry))) {
        try {
          const refreshResult = await this.options.plugins.refreshAuth(source, accountId, this.refreshLeadMs);
          const afterSnap = this.options.engine.vault.getAccountAuthWithEpoch(source, accountId);
          const didAdvanceEpoch =
            beforeEpoch !== undefined && afterSnap !== undefined && afterSnap.authEpoch > beforeEpoch;
          const afterExpiry = afterSnap ? authExpiry(afterSnap.auth) : NaN;
          const expiryExtended =
            Number.isFinite(afterExpiry) && afterExpiry > this.now() + this.refreshLeadMs;
          if (didAdvanceEpoch || (refreshResult?.refreshed === true && expiryExtended)) {
            this.pausedAuthEpochs.delete(key);
            this.alertedExpiredEpochs.delete(key);
            this.recordKeepaliveAt(key, this.now());
            outcome = "refreshed";
            return;
          }
          // Fall through to lightweight usage/token keepalive when refreshAuth was a no-op
          // (e.g. Warp refreshes inside usage/token without hooks.auth.refresh, or non-numeric expires).
        } catch (error) {
          if (isAuthExpiredError(error)) {
            const latestSnap = this.options.engine.vault.getAccountAuthWithEpoch(source, accountId);
            if (
              beforeEpoch !== undefined &&
              (!latestSnap ||
                latestSnap.authEpoch !== beforeEpoch ||
                (beforeFp !== undefined && this.credentialFingerprint(latestSnap.auth) !== beforeFp))
            ) {
              return;
            }
            this.recordExpiredQuota(source, accountId, latestSnap?.authEpoch ?? beforeEpoch, latestSnap ? this.credentialFingerprint(latestSnap.auth) : beforeFp);
            outcome = "expired";
            return;
          }
          // Fall through to lightweight usage/token keepalive if refresh hook was absent or failed transiently.
        }
      }

      if (needsRefreshByExpiry || needsKeepalive) {
        try {
          const results: PluginUsageResult[] = await this.options.plugins.collectAllUsage(
            [source],
            accountId,
            false,
          );
          const anyOk = results.some((r) => r.ok);
          const nowIso = new Date(this.now()).toISOString();
          if (anyOk) {
            this.pausedAuthEpochs.delete(key);
            this.alertedExpiredEpochs.delete(key);
            this.recordKeepaliveAt(key, this.now());
          }
          const entries: QuotaEntry[] = results.flatMap((r) => {
            if (r.ok && r.data) return normalizePluginQuota(r.source, r.data, r.accountId);
            if (!r.ok && (r.accountId ?? accountId)) {
              return [{
                provider: r.source,
                accountId: r.accountId ?? accountId,
                readAt: nowIso,
                windows: [],
                lastAttemptAt: nowIso,
                lastErrorCode: r.timedOut ? ("timeout" as const) : ("upstream_error" as const),
                ...(r.error
                  ? { lastError: sanitizeQuotaLastError(r.error, r.timedOut ? "Plugin keepalive timed out" : "Plugin keepalive failed") }
                  : {}),
              }];
            }
            return [];
          });
          if (entries.length) this.options.writeQuota([entries]);
          if (anyOk) {
            outcome = "keepalive";
          } else {
            this.options.onLog?.("warn", `Plugin keepalive failed for ${source}`);
            outcome = "failed";
          }
        } catch (error) {
          const nowIso = new Date(this.now()).toISOString();
          const msg = sanitizeQuotaLastError(
            error instanceof Error ? error.message : "",
            "Plugin keepalive failed",
          );
          this.options.writeQuota([[{
            provider: source,
            accountId,
            readAt: nowIso,
            windows: [],
            lastAttemptAt: nowIso,
            lastErrorCode: "upstream_error",
            lastError: msg,
          }]]);
          this.options.onLog?.("warn", `Plugin keepalive failed for ${source}`);
          outcome = "failed";
        }
      }
    })();

    this.inFlight.set(key, task);
    try {
      await task;
    } finally {
      if (this.inFlight.get(key) === task) this.inFlight.delete(key);
    }
    return outcome;
  }

  private recordExpiredQuota(source: Source, accountId: string, authEpoch?: number, fingerprint?: string) {
    const key = accountKey(source, accountId);
    const prior = this.readQuotaEntry(source, accountId);
    if (authEpoch !== undefined && fingerprint !== undefined) {
      this.pausedAuthEpochs.set(key, { authEpoch, fingerprint });
    }
    const nowIso = new Date(this.now()).toISOString();
    this.options.writeQuota([
      [
        {
          provider: source,
          accountId,
          readAt: nowIso,
          lastAttemptAt: nowIso,
          windows: [],
          authState: "expired",
          lastErrorCode: "auth_expired",
          lastError: "OAuth refresh failed (invalid_grant)",
          needsReauth: true,
          ...(authEpoch !== undefined ? { expiredAuthEpoch: authEpoch } : {}),
          ...(fingerprint !== undefined ? { expiredAuthFingerprint: fingerprint } : {}),
        },
      ],
    ]);
    const prevAlert = this.alertedExpiredEpochs.get(key);
    const alreadyPersistedSame = Boolean(
      (prior?.needsReauth === true || prior?.authState === "expired") &&
        ((authEpoch !== undefined && prior.expiredAuthEpoch === authEpoch) ||
          (fingerprint !== undefined && prior.expiredAuthFingerprint === fingerprint)),
    );
    if (!(prevAlert && prevAlert.authEpoch === authEpoch && prevAlert.fingerprint === fingerprint) && !alreadyPersistedSame) {
      this.alertedExpiredEpochs.set(key, { authEpoch, fingerprint });
      this.options.onLog?.(
        "warn",
        JSON.stringify({
          event: "plugin_refresh_failed",
          provider: source,
          code: "auth_expired",
          status: 401,
          lastSuccessAt: quotaEntrySampledAt(prior) ?? null,
          message: "OAuth refresh failed (invalid_grant)",
        }),
      );
    }
  }
}

export function isAuthExpiredError(error: unknown): boolean {
  return isNativeAuthFailure(error);
}
