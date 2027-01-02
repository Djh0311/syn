import { readSelector, removed } from "../infra/gateway/selector";
import type { AccountsEngine } from "./accountsEngine";
import { accountKey, InvalidGrantError, isNativeProvider } from "./accountVault";
import { failedQuotaEntry } from "./adminRoutes";
import { isAgyNativeRefreshActive } from "./agyNativeRefresh";
import type { McpLog } from "./mcpHub";
import { isNativeAuthFailure, type NativeAdapters } from "./nativeAdapters";
import { quotaEntrySampledAt, sanitizeQuotaLastError, type QuotaEntry } from "./quotaCache";

export class ExpiredAuthAlertTracker {
  private readonly alerted = new Map<string, { authEpoch?: number; fingerprint?: string }>();

  shouldLogOnce(
    provider: string,
    accountId: string,
    fields: { expiredAuthEpoch?: number; expiredAuthFingerprint?: string },
    prior?: QuotaEntry,
  ): boolean {
    const key = accountKey(provider, accountId);
    const epoch = fields.expiredAuthEpoch;
    const fp = fields.expiredAuthFingerprint;
    const prev = this.alerted.get(key);
    if (prev && prev.authEpoch === epoch && prev.fingerprint === fp) return false;
    const alreadyPersistedSameEpoch = Boolean(
      (prior?.needsReauth === true || prior?.authState === "expired") &&
        ((epoch !== undefined && prior.expiredAuthEpoch === epoch) ||
          (fp !== undefined && prior.expiredAuthFingerprint === fp)),
    );
    this.alerted.set(key, { authEpoch: epoch, fingerprint: fp });
    return !alreadyPersistedSameEpoch;
  }

  clear(provider: string, accountId: string): void {
    this.alerted.delete(accountKey(provider, accountId));
  }
}

export function formatNativeFailure(
  event: "native_refresh_failed" | "native_quota_failed",
  provider: string,
  err: unknown,
) {
  const row = (err && typeof err === "object" ? err : {}) as {
    code?: unknown;
    statusCode?: unknown;
    status?: unknown;
  };
  const status =
    typeof row.statusCode === "number"
      ? row.statusCode
      : typeof row.status === "number"
        ? row.status
        : undefined;
  const rawCode = err instanceof InvalidGrantError ? err.code : row.code;
  const code =
    typeof rawCode === "string" && rawCode.trim()
      ? rawCode.trim()
      : status === 504
        ? "timeout"
        : "upstream_error";
  const fallbackMsg =
    event === "native_refresh_failed" ? "Native provider refresh failed" : "Native quota collection failed";
  const safeMessage = sanitizeQuotaLastError(err instanceof Error ? err.message : fallbackMsg, fallbackMsg);
  return {
    code,
    safeMessage,
    timedOut: status === 504 || code === "ETIMEDOUT",
    logLine: JSON.stringify({
      event,
      provider,
      code,
      ...(status !== undefined ? { status } : {}),
      message: safeMessage,
    }),
  };
}

export function listEligibleNativeAccounts(engine: AccountsEngine, native: NativeAdapters) {
  const selector = readSelector(engine.dataDir);
  const quotaByAccount = new Map(
    engine.quotaCache.read().entries.map((e) => [accountKey(e.provider, e.accountId ?? ""), e]),
  );
  return engine.vault.list().filter(
    (a) =>
      isNativeProvider(a.provider) &&
      a.on !== false &&
      !a.held &&
      engine.vault.owner(a.provider, a.accountId) === "syn-gateway" &&
      !removed(selector, a.provider, a.accountId) &&
      !native.isReauthPaused(a.provider, a.accountId, quotaByAccount.get(accountKey(a.provider, a.accountId))),
  );
}

export async function runNativeRefreshCycle(opts: {
  engine: AccountsEngine;
  native: NativeAdapters;
  alerts: ExpiredAuthAlertTracker;
  collectQuota: boolean;
  signal: AbortSignal;
  nativeEnv?: NodeJS.ProcessEnv;
  readQuotaEntry: (provider: string, accountId: string) => QuotaEntry | undefined;
  writeQuota: (groups: QuotaEntry[][]) => unknown;
  onLog?: McpLog;
}): Promise<void> {
  const { engine, native, alerts, collectQuota, signal, nativeEnv, readQuotaEntry, writeQuota, onLog } = opts;
  const failed = new Set<string>();
  await Promise.all(
    listEligibleNativeAccounts(engine, native).map(async ({ provider, accountId }) => {
      if (provider === "antigravity" && isAgyNativeRefreshActive(engine.dataDir, accountId, undefined, nativeEnv)) {
        engine.vault.syncAgyFromManagedHome(accountId, nativeEnv);
        return;
      }
      const beforeEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
      const priorQuota = readQuotaEntry(provider, accountId);
      try {
        await native.renew(provider, accountId);
        alerts.clear(provider, accountId);
      } catch (err) {
        const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
        if (!currentEpoch || (beforeEpoch !== undefined && currentEpoch !== beforeEpoch)) return;
        failed.add(accountKey(provider, accountId));
        const detail = formatNativeFailure("native_refresh_failed", provider, err);
        const entry = failedQuotaEntry(provider, accountId, detail.timedOut, detail.safeMessage);
        if (err instanceof InvalidGrantError || isNativeAuthFailure(err)) {
          const fields = native.reauthQuotaFields(provider, accountId);
          writeQuota([[{ ...entry, ...fields }]]);
          if (!signal.aborted && alerts.shouldLogOnce(provider, accountId, fields, priorQuota)) {
            onLog?.(
              "warn",
              JSON.stringify({
                event: "native_refresh_failed",
                provider,
                code: detail.code,
                status: 401,
                lastSuccessAt: quotaEntrySampledAt(priorQuota) ?? null,
                message: detail.safeMessage,
              }),
            );
          }
        } else {
          writeQuota([[entry]]);
          if (!signal.aborted) onLog?.("warn", detail.logLine);
        }
      }
    }),
  );
  if (!collectQuota || signal.aborted) return;
  await Promise.all(
    listEligibleNativeAccounts(engine, native).map(async ({ provider, accountId }) => {
      if (
        signal.aborted ||
        failed.has(accountKey(provider, accountId)) ||
        engine.vault.owner(provider, accountId) !== "syn-gateway"
      ) {
        return;
      }
      const beforeEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
      const priorQuota = readQuotaEntry(provider, accountId);
      try {
        const collected = await native.collect(provider, accountId);
        const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
        if (
          beforeEpoch !== undefined &&
          currentEpoch !== beforeEpoch &&
          (collected.needsReauth === true || collected.authState === "expired")
        ) {
          return;
        }
        if (collected.needsReauth === true || collected.authState === "expired") {
          const fields = native.reauthQuotaFields(provider, accountId);
          writeQuota([[{ ...collected, ...fields }]]);
          if (!signal.aborted && alerts.shouldLogOnce(provider, accountId, fields, priorQuota)) {
            onLog?.(
              "warn",
              JSON.stringify({
                event: "native_quota_failed",
                provider,
                code: collected.lastErrorCode ?? "auth_expired",
                status: 401,
                lastSuccessAt: quotaEntrySampledAt(priorQuota) ?? null,
                message: collected.lastError ?? "auth_expired",
              }),
            );
          }
        } else {
          alerts.clear(provider, accountId);
          writeQuota([[collected]]);
        }
      } catch (err) {
        const currentEpoch = engine.vault.getAccountAuthWithEpoch(provider, accountId)?.authEpoch;
        if (beforeEpoch !== undefined && currentEpoch !== beforeEpoch) return;
        if (!signal.aborted) {
          const detail = formatNativeFailure("native_quota_failed", provider, err);
          const entry = failedQuotaEntry(provider, accountId, detail.timedOut, detail.safeMessage);
          if (err instanceof InvalidGrantError) {
            const fields = native.reauthQuotaFields(provider, accountId);
            writeQuota([[{ ...entry, ...fields }]]);
            if (alerts.shouldLogOnce(provider, accountId, fields, priorQuota)) {
              onLog?.(
                "warn",
                JSON.stringify({
                  event: "native_quota_failed",
                  provider,
                  code: detail.code,
                  status: 401,
                  lastSuccessAt: quotaEntrySampledAt(priorQuota) ?? null,
                  message: detail.safeMessage,
                }),
              );
            }
          } else {
            onLog?.("warn", detail.logLine);
            writeQuota([[entry]]);
          }
        }
      }
    }),
  );
}
