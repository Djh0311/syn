import type { QuotaSource, RenewalAnomalyKind, RenewalItem } from "./protocol";

/**
 * Pure L0 single-source alert & threshold rules (F-087).
 * Zero Node imports — shared cleanly across backend read models and frontend renderers.
 */

export const RENEWAL_RED_DAYS = 3;
export const RENEWAL_AUTO_CANCEL_RED_DAYS = 7;
export const RENEWAL_YELLOW_MIN_DAYS = 4;
export const RENEWAL_YELLOW_MAX_DAYS = 14;
export const RENEWAL_GREEN_MIN_DAYS = 15;
export const RENEWAL_GREEN_MAX_DAYS = 30;
export const RENEWAL_LOW_BALANCE_USD = 2;
export const RENEWAL_LOW_BALANCE_CNY = 15;

export function isStoppedRenewal(
  item: Partial<Pick<RenewalItem, "nextDueDate" | "cycle" | "costRaw" | "risk">>,
): boolean {
  return [item.nextDueDate, item.cycle, item.costRaw, item.risk].some(value => {
    const status = value?.trim();
    return status === "已停订" || status === "已停用" || status === "已取消";
  });
}

export const RENEWAL_CONTRADICTION_ANOMALY_KINDS = new Set<RenewalAnomalyKind>([
  "free_with_due_date",
  "free_with_positive_cost",
  "duplicate_entry",
  "expired_marked_normal",
]);

export const QUOTA_LOW_PCT = 20;
export const QUOTA_EXHAUSTED_PCT = 0;
export const QUOTA_NEAR_RESET_WINDOW_MS = 24 * 60 * 60 * 1000;
export const QUOTA_NEAR_RESET_HIGH_USE_PCT = 50;

export const CERT_DOMAIN_WARN_DAYS = 14;
export const MONITOR_DISK_WARN_PCT = 85;
export const MONITOR_TRAFFIC_WARN_PCT = 85;

export function isQuotaQueryOnlyMessage(noteOrMessage?: string | null): boolean {
  if (!noteOrMessage) return false;
  return /quota|wham\/usage|cloudcode-pa|额度读取|额度查询|余量未知/i.test(noteOrMessage);
}

export function formatRenewalCountdown(
  item: Pick<RenewalItem, "method" | "daysUntil" | "lowBalance" | "missingDate" | "nextDueDate">,
): string {
  if ((item.method || "").trim() === "永久免费") return "无需续费";
  if (item.daysUntil == null) {
    if (item.lowBalance) return "余额不足";
    if (item.missingDate) return "缺到期日";
    return item.nextDueDate;
  }
  if (item.daysUntil < 0) return `已过期 ${-item.daysUntil} 天`;
  if (item.daysUntil === 0) return "今天到期";
  return `${item.daysUntil} 天后到期`;
}

export function classifyRenewalInboxBucket(item: RenewalItem): {
  include: boolean;
  group: "decisions" | "reminders";
  severity: "critical" | "warn";
  contradictionMessages: string[];
} {
  if (isStoppedRenewal(item)) {
    return { include: false, group: "reminders", severity: "warn", contradictionMessages: [] };
  }
  const isFree = (item.method || "").trim() === "永久免费";
  const realAnomalies = (item.anomalies ?? []).filter((a) =>
    RENEWAL_CONTRADICTION_ANOMALY_KINDS.has(a.kind),
  );
  const hasRealAnomalies = realAnomalies.length > 0;
  const hasCriticalAnomaly = Boolean(
    item.anomalies?.some((a) => a.severity === "critical"),
  );
  const isPendingConfirm = Boolean(item.pendingConfirm);
  const contradictionMessages = realAnomalies.map((a) => a.message);

  if (isFree) {
    if (isPendingConfirm || hasRealAnomalies) {
      return { include: true, group: "decisions", severity: "warn", contradictionMessages };
    }
    return { include: false, group: "reminders", severity: "warn", contradictionMessages };
  }

  if (item.alertLevel === "red" || item.lowBalance || hasCriticalAnomaly) {
    return { include: true, group: "decisions", severity: "critical", contradictionMessages };
  }
  if (isPendingConfirm || hasRealAnomalies || item.missingDate) {
    return { include: true, group: "decisions", severity: "warn", contradictionMessages };
  }
  if (item.alertLevel === "yellow") {
    return { include: true, group: "reminders", severity: "warn", contradictionMessages };
  }
  return { include: false, group: "reminders", severity: "warn", contradictionMessages };
}

export function collectQuotaPctValues(source: QuotaSource): number[] {
  const values: number[] = [];
  for (const value of [source.remainingPct, source.bottleneckPct]) {
    if (typeof value === "number" && Number.isFinite(value)) values.push(value);
  }
  for (const window of source.summaryWindows ?? []) {
    if (typeof window.leftPct === "number" && Number.isFinite(window.leftPct)) values.push(window.leftPct);
  }
  for (const pool of source.pools ?? []) {
    if (typeof pool.remainingPct === "number" && Number.isFinite(pool.remainingPct)) values.push(pool.remainingPct);
  }
  for (const account of source.accounts ?? []) {
    for (const window of account.windows ?? []) {
      if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) values.push(window.remainingPct);
    }
    for (const window of account.summaryWindows ?? []) {
      if (typeof window.leftPct === "number" && Number.isFinite(window.leftPct)) values.push(window.leftPct);
    }
  }
  return values;
}

export function effectiveQuotaRemainingPct(source: QuotaSource): number | null {
  // Cursor uses independent quota pools (e.g., Cursor Models 100%, Other Models 0%):
  // never flatten across independent pools into a false 0% exhausted alert.
  const brand = (source.canonicalBrandId ?? source.id ?? "").toLowerCase();
  if (brand === "cursor") {
    for (const candidate of [source.servablePct, source.primaryRemainingPct, source.remainingPct, source.bottleneckPct]) {
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
    const poolVals = (source.familyPools ?? [])
      .map((p) => p.primaryPct)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (poolVals.length) {
      const servable = poolVals.filter((v) => v > 0);
      return servable.length ? Math.max(...servable) : 0;
    }
    const grouped = new Map<string, number[]>();
    for (const account of source.accounts ?? []) {
      for (const w of account.windows ?? []) {
        if (typeof w.remainingPct !== "number" || !Number.isFinite(w.remainingPct)) continue;
        const gKey = w.group?.trim() || w.label?.trim() || w.id;
        const list = grouped.get(gKey) ?? [];
        list.push(w.remainingPct);
        grouped.set(gKey, list);
      }
    }
    if (grouped.size > 0) {
      const tightest = [...grouped.values()].map((vs) => Math.min(...vs));
      const servable = tightest.filter((v) => v > 0);
      return servable.length ? Math.max(...servable) : 0;
    }
  }
  const values = collectQuotaPctValues(source);
  return values.length ? Math.min(...values) : null;
}

function collectQuotaResetTimes(source: QuotaSource): string[] {
  const times: string[] = [];
  for (const window of source.summaryWindows ?? []) if (window.resetsAt) times.push(window.resetsAt);
  for (const pool of source.pools ?? []) if (pool.resetsAt) times.push(pool.resetsAt);
  for (const account of source.accounts ?? []) {
    if (account.nextResetAt) times.push(account.nextResetAt);
    for (const window of account.windows ?? []) if (window.resetsAt) times.push(window.resetsAt);
    for (const window of account.summaryWindows ?? []) if (window.resetsAt) times.push(window.resetsAt);
  }
  return times;
}

export interface QuotaAlertEvaluation {
  state: "ok" | "low" | "exhausted";
  pct: number | null;
  soonReset?: boolean;
}

/**
 * Single-source quota threshold evaluation (F-087).
 * §1.3 silence rule: when OAuth is healthy and only quota query failed/timed out (`health === "unknown"`),
 * NEVER raise an inbox/alert warning.
 */
export function evaluateQuotaAlertState(source: QuotaSource, nowMs: number): QuotaAlertEvaluation {
  if (source.health === "unknown") return { state: "ok", pct: null };
  const pct = effectiveQuotaRemainingPct(source);
  const activeAccounts = (source.accounts ?? []).filter((account) => account.state !== "off");
  const accountUnavailable = (account: (typeof activeAccounts)[number]) =>
    account.state === "needsLogin" || account.state === "exhausted" || !account.available;
  const someUnavailable = activeAccounts.some(accountUnavailable);
  const allUnavailable = activeAccounts.length > 0 && activeAccounts.every(accountUnavailable);
  if (pct === null && !someUnavailable) return { state: "ok", pct };
  const exhausted = (pct !== null && pct <= QUOTA_EXHAUSTED_PCT) || source.health === "exhausted" || allUnavailable;
  if (exhausted) return { state: "exhausted", pct };
  const low = (pct !== null && pct > QUOTA_EXHAUSTED_PCT && pct <= QUOTA_LOW_PCT) || someUnavailable;
  const soonReset = collectQuotaResetTimes(source).some((value) => {
    const at = Date.parse(value);
    return Number.isFinite(at) && at >= nowMs && at - nowMs <= QUOTA_NEAR_RESET_WINDOW_MS;
  });
  const nearResetHighUse = soonReset && pct !== null && pct <= QUOTA_NEAR_RESET_HIGH_USE_PCT;
  return { state: low || nearResetHighUse ? "low" : "ok", pct, soonReset };
}
