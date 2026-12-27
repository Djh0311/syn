import {
  getBrandShortLabel,
  normalizeBrandId,
} from "../../shared/brandCatalog";
import {
  normalizeVendorName,
  splitHyphenEffortSuffix,
  splitLegacyModelEffort,
  splitParenthesizedEffortName,
} from "../../shared/modelIdentity";
import { isQuotaTimestampStale } from "../../shared/providerProfiles";
import {
  AFFINITY_LABELS,
  AGY_CODEX_STRATEGIES,
  LENNY_AFFINITIES,
  LENNY_STRATEGIES,
  ROUTING_LABELS,
  type AccountAuthState,
  type EffectiveAccountState,
  type FamilyPoolSummary,
  type QuotaErrorCode,
  type RingSlice,
} from "../../shared/contracts/ssot";
import type {
  AcpModelDescriptor,
  GatewayRoutingResponse,
  QuotaSource,
  QuotaWindow,
} from "../../shared/protocol";

export {
  AFFINITY_LABELS,
  AGY_CODEX_STRATEGIES,
  LENNY_AFFINITIES,
  LENNY_STRATEGIES,
  ROUTING_LABELS,
};

export { normalizeVendorName };

export function annotateModelCatalog(
  models: AcpModelDescriptor[],
): AcpModelDescriptor[] {
  const siblings = new Map<string, Set<string>>();
  for (const model of models) {
    const m = !model.efforts?.length ? splitHyphenEffortSuffix(model.modelId) : null;
    if (m?.effort)
      siblings.set(
        m.baseId,
        (siblings.get(m.baseId) ?? new Set()).add(m.effort),
      );
  }
  return models.map((m) => {
    const paren = splitParenthesizedEffortName(m.name);
    const hyphen = splitHyphenEffortSuffix(m.modelId);
    const bracketSplit = splitLegacyModelEffort(m.modelId);
    const hasBracket = bracketSplit.effort !== undefined;
    const hasHyphen =
      !m.efforts?.length &&
      !hasBracket &&
      hyphen?.effort !== undefined &&
      (paren.effort !== undefined || (siblings.get(hyphen.baseId)?.size ?? 0) > 1);
    const effort =
      m.variantEffort ??
      ((!m.efforts?.length && (paren.effort || (hasBracket ? bracketSplit.effort : hasHyphen ? hyphen?.effort : undefined))) ||
        undefined);
    const familyName = m.familyName ?? (effort && paren.effort ? paren.familyName : m.name);
    const familyId =
      m.familyId ??
      (hasBracket
        ? bracketSplit.modelId
        : hasHyphen && hyphen
          ? hyphen.baseId
          : effort
            ? familyName.toLowerCase()
            : m.modelId);
    return {
      ...m,
      familyName,
      familyId,
      vendor: normalizeVendorName(
        m.vendor || m.group || m.name + " " + m.modelId,
        m.vendor || m.group || "其他",
      ),
      ...(effort
        ? {
            variantEffort: effort.toLowerCase(),
            efforts: [effort.toLowerCase()],
            defaultEffort: effort.toLowerCase(),
          }
        : {}),
      ...(m.efforts?.length
        ? { defaultEffort: m.defaultEffort ?? m.efforts[0] }
        : {}),
    };
  });
}

export function compactPlan(plan?: string | null) {
  if (!plan) return null;
  const trimmed = plan.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/^g1-ultra-tier$/i, "AI Ultra")
    .replace(/^g1-pro-tier$/i, "AI Pro")
    .replace(/^g1-starter-tier$/i, "Starter")
    .replace(/^standard-tier$/i, "Free")
    .replace(/^Google AI\s+/i, "AI ")
    .replace(/^ChatGPT\s+/i, "")
    .replace(/^Antigravity\s+Starter\s+Quota$/i, "Starter")
    .replace(/^Antigravity\s+/i, "")
    .replace(/^Devin\s+/i, "");
  const key = cleaned.toLowerCase().replace(/\s+/g, " ");
  return (
    (
      {
        pro: "Pro",
        prolite: "Pro Lite",
        "pro lite": "Pro Lite",
        "pro-lite": "Pro Lite",
        plus: "Plus",
        team: "Team",
        free: "Free",
        max: "Max",
        ultra: "Ultra",
        starter: "Starter",
      } as Record<string, string>
    )[key] ?? cleaned
  );
}

export type PlanTier = "ultra" | "max" | "pro" | "plus" | "free" | "unknown";

export function normalizePlan(plan?: string) {
  const planLabel = compactPlan(plan) ?? undefined;
  const tiers: readonly PlanTier[] = ["unknown", "free", "plus", "pro", "max", "ultra"];
  const key = (planLabel ?? "")
    .toLowerCase()
    .replace(/starter/g, "free")
    .replace(/standard/g, "free")
    .replace(/team/g, "pro");
  const planTier: PlanTier =
    tiers.find((t) => new RegExp("\\b" + t + "\\b").test(key)) ?? "unknown";
  return { planLabel, planTier, tierRank: tiers.indexOf(planTier) };
}

export type QuotaTierWeights = Record<string, Record<string, number>>;
export type QuotaTierInfo = {
  key: string;
  planLabel: string;
  planTier: PlanTier;
  tierRank: number;
  weight: number;
};

function normalizedPlanText(plan?: string | null): string {
  return (compactPlan(plan) ?? "unknown")
    .toLowerCase()
    .replace(/\+/g, " plus ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function quotaTierInfo(sourceId: string, plan?: string | null): QuotaTierInfo {
  const source = normalizeBrandId(sourceId);
  const text = normalizedPlanText(plan);
  const compact = text.replace(/\s+/g, "");
  const label = compactPlan(plan) ?? "未知";
  const make = (key: string, planTier: PlanTier, tierRank: number, weight: number): QuotaTierInfo => ({
    key,
    planLabel: label,
    planTier,
    tierRank,
    weight,
  });
  const has = (re: RegExp) => re.test(text) || re.test(compact);
  if (source === "agy") {
    if (has(/\bultra\s*20x\b/i)) return make("ultra-20x", "ultra", 100, 20);
    if (has(/\bultra\b/i)) return make("ultra", "ultra", 80, 5);
    if (has(/\b(?:pro|plus)\b/i)) return make("pro", "pro", 50, 1);
    if (has(/\b(?:starter|free|standard)\b/i)) return make("starter", "free", 10, 0.25);
    return make("unknown", "unknown", 0, 1);
  }
  if (source === "codex") {
    if (has(/\bpro\s*500\b/i)) return make("pro-500", "pro", 100, 50);
    if (has(/\bpro\s*200\b/i)) return make("pro-200", "pro", 90, 20);
    if (has(/\bpro\s*lite\b|\bprolite\b/i)) return make("pro-lite", "pro", 75, 5);
    if (has(/\b(?:pro|pro\s*100|max)\b/i)) return make("pro", "pro", 80, 10);
    if (has(/\b(?:team|business|plus)\b/i)) return make("team", "plus", 50, 1);
    if (has(/\bfree\b/i)) return make("free", "free", 10, 0.1);
    return make("unknown", "unknown", 0, 1);
  }
  if (source === "cursor") {
    if (has(/\bultra\b/i)) return make("ultra", "ultra", 90, 10);
    if (has(/\bpro\s*plus\b/i)) return make("pro-plus", "plus", 70, 3);
    if (has(/\b(?:pro|team)\b/i)) return make("pro", "pro", 50, 1);
    if (has(/\bfree\b/i)) return make("free", "free", 10, 0.1);
    return make("unknown", "unknown", 0, 1);
  }
  if (source === "claude") {
    if (has(/\bmax\s*20x\b/i)) return make("max-20x", "max", 100, 20);
    if (has(/\bmax\b/i)) return make("max", "max", 80, 5);
    if (has(/\b(?:team|pro)\b/i)) return make("pro", "pro", 50, 1);
    if (has(/\bfree\b/i)) return make("free", "free", 10, 0.1);
    return make("unknown", "unknown", 0, 1);
  }
  if (has(/\b(?:ultra|max)\b/i)) return make(has(/\bultra\b/i) ? "ultra" : "max", has(/\bultra\b/i) ? "ultra" : "max", 80, 5);
  if (has(/\b(?:pro|team|plus)\b/i)) return make("pro", "pro", 50, 1);
  if (has(/\b(?:free|starter|standard)\b/i)) return make("free", "free", 10, 0.2);
  return make("unknown", "unknown", 0, 1);
}

function quotaWeightTable(sourceId: string, customWeights?: QuotaTierWeights): Record<string, number> | undefined {
  if (!customWeights) return undefined;
  const source = sourceId.toLowerCase().replace(/^plugin:/, "");
  const aliases = source === "antigravity" ? [source, "agy"] : source === "agy" ? [source, "antigravity"] : [source];
  for (const alias of aliases) {
    const table = customWeights[alias];
    if (table && typeof table === "object") return table;
  }
  return undefined;
}

export function quotaTierWeight(sourceId: string, plan?: string | null, customWeights?: QuotaTierWeights): number {
  const info = quotaTierInfo(sourceId, plan);
  const table = quotaWeightTable(sourceId, customWeights);
  if (!table) return info.weight;
  const normalizedLabel = info.planLabel.toLowerCase().replace(/\+/g, " plus ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  const candidates = [
    normalizedLabel,
    normalizedLabel.replace(/\s+/g, "-"),
    normalizedLabel.replace(/\s+/g, ""),
    info.key,
    info.planTier,
  ];
  for (const key of candidates) {
    const value = table[key] ?? table[key.toLowerCase()];
    if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1000) return value;
  }
  return info.weight;
}

export function quotaTierInfoForAccount(sourceId: string, plan?: string | null, customWeights?: QuotaTierWeights): QuotaTierInfo {
  const base = quotaTierInfo(sourceId, plan);
  return { ...base, weight: quotaTierWeight(sourceId, plan, customWeights) };
}

export function weightedAverage(items: readonly { weight: number; value?: number | null; remainingPct?: number | null }[]): number | null {
  let numerator = 0;
  let denominator = 0;
  for (const item of items) {
    const value = item.value ?? item.remainingPct;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (typeof item.weight !== "number" || !Number.isFinite(item.weight) || item.weight <= 0) continue;
    numerator += item.weight * value;
    denominator += item.weight;
  }
  return denominator ? numerator / denominator : null;
}

export interface ServableQuotaAccountLike {
  state: string;
  plan?: string | null;
  stale?: boolean;
  poolRemoved?: boolean;
  servablePct?: number | null;
  primaryRemainingPct?: number | null;
  windows?: QuotaWindow[];
  pools?: QuotaWindow[];
}

export interface TierBreakdownLike {
  weight: number;
  accountCount: number;
  remainingPct: number | null;
}

export function accountServableRemainingPct(
  sourceId: string,
  account: ServableQuotaAccountLike,
): number | null {
  if (account.state === "off" || account.state === "needsLogin") return null;
  if (typeof account.servablePct === "number" && Number.isFinite(account.servablePct)) {
    return account.servablePct;
  }
  if (typeof account.primaryRemainingPct === "number" && Number.isFinite(account.primaryRemainingPct)) {
    return account.primaryRemainingPct;
  }
  const wins = account.windows ?? account.pools ?? [];
  const values = modelWindows(sourceId, wins)
    .map((w) => w.remainingPct)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!values.length) return null;
  return account.state === "partial" ? Math.max(...values) : Math.min(...values);
}

export function selectEffectiveServableAccounts<T extends ServableQuotaAccountLike>(
  sourceId: string,
  accounts: readonly T[],
): Array<{ account: T; pct: number }> {
  const eligible = accounts.filter(
    (a) => !a.poolRemoved && a.state !== "off" && a.state !== "needsLogin",
  );
  const measurable = eligible
    .map((account) => ({ account, pct: accountServableRemainingPct(sourceId, account) }))
    .filter((x): x is { account: T; pct: number } => x.pct !== null);
  if (!measurable.length) return [];
  const fresh = measurable.filter((x) => !x.account.stale);
  return fresh.length ? fresh : measurable;
}

/**
 * Single source of truth for pool-level weighted servable remaining %.
 * 0% exhausted accounts participate in the denominator; null/unknown readings are excluded.
 */
export function weightedServablePct(opts: {
  sourceId: string;
  accounts?: readonly ServableQuotaAccountLike[];
  tierBreakdown?: readonly TierBreakdownLike[];
  customWeights?: QuotaTierWeights;
}): number | null {
  if (opts.tierBreakdown?.length) {
    const fromBreakdown = weightedAverage(
      opts.tierBreakdown.map((t) => ({
        weight: t.weight * t.accountCount,
        value: t.remainingPct,
      })),
    );
    if (fromBreakdown !== null) return fromBreakdown;
  }
  if (!opts.accounts?.length) return null;
  const effective = selectEffectiveServableAccounts(opts.sourceId, opts.accounts);
  if (!effective.length) return null;
  return weightedAverage(
    effective.map((x) => ({
      weight: quotaTierWeight(opts.sourceId, x.account.plan, opts.customWeights),
      value: x.pct,
    })),
  );
}

/**
 * Single source of truth for single-pool non-AGY health, evaluated on the exact same
 * effective account cohort used to compute `servablePct` so health and remaining % never contradict.
 */
export function resolveSinglePoolHealth(opts: {
  sourceId: string;
  isPaused: boolean;
  accounts?: readonly ServableQuotaAccountLike[];
  tierBreakdown?: readonly TierBreakdownLike[];
  servablePct: number | null;
  preserveAttentionWhenEmpty?: boolean;
}): QuotaSource["health"] {
  if (opts.isPaused) return "paused";
  const inPool = (opts.accounts ?? []).filter((a) => !a.poolRemoved);
  const active = inPool.filter((a) => a.state !== "off");
  const hasNeedsLogin =
    active.some((a) => a.state === "needsLogin") ||
    Boolean(opts.preserveAttentionWhenEmpty && active.length === 0);
  if (hasNeedsLogin) return "attention";
  if (opts.servablePct !== null) {
    if (opts.servablePct <= 0) return "exhausted";
    const effective = selectEffectiveServableAccounts(opts.sourceId, active);
    if (effective.length > 0) {
      return effective.every((x) => x.pct > 0 && x.account.state !== "partial") ? "ok" : "partial";
    }
    if (opts.tierBreakdown?.length) {
      const knownTiers = opts.tierBreakdown.filter(
        (t) => typeof t.remainingPct === "number" && Number.isFinite(t.remainingPct),
      );
      if (knownTiers.length > 0) {
        return knownTiers.every((t) => (t.remainingPct ?? 0) > 0) ? "ok" : "partial";
      }
    }
    return "ok";
  }
  return active.some((a) => a.state === "exhausted") ? "exhausted" : "unknown";
}

export const isStale = (at?: string | null, providerOrSource?: string | null, now = Date.now()) =>
  isQuotaTimestampStale(at, providerOrSource ?? "agy", now);

export function modelWindows(id: string, windows: QuotaWindow[]) {
  const brand = normalizeBrandId(id);
  return windows.filter((w) => {
    if (w.scope === "cloud") return false;
    if (brand === "codex") {
      const secMatch = /^(\d+)\s*seconds?$/i.exec(w.id.trim());
      if (secMatch && Number(secMatch[1]) < 3600) return false;
    }
    if (brand === "factory" && /^Droid Core/i.test(w.id)) return false;
    return true;
  });
}

const MIN_VALID_RESET_MS = 86_400_000;
function validResetIso(resetsAt?: string | null): string | null {
  if (!resetsAt) return null;
  if (/^\d{4}-\d\d-\d\dT/.test(resetsAt)) {
    const ms = Date.parse(resetsAt);
    if (!Number.isFinite(ms) || ms <= MIN_VALID_RESET_MS) return null;
  }
  return resetsAt;
}

function codexWindowRank(idOrLabel: string): number {
  const s = idOrLabel.toLowerCase();
  if (/(?:^|\b)(?:5\s*hours?|five_hour|5\s*小时|5h|1\s*hour|1\s*小时|1h)(?:\b|$)/i.test(s)) return 0;
  if (/(?:^|\b)(?:1\s*day|24\s*hours?|24\s*小时|每日|1d)(?:\b|$)/i.test(s)) return 1;
  if (/weekly_scoped|专项/i.test(s)) return 3;
  if (/(?:^|\b)(?:7\s*days?|seven_day|7\s*天|7d)(?:\b|$)/i.test(s)) return 2;
  if (/(?:^|\b)(?:30\s*days?|30\s*天|30d|2592000\s*seconds?)(?:\b|$)/i.test(s)) return 4;
  return 5;
}

function claudeWindowRank(id: string, label: string): number {
  const raw = `${id} ${label}`.toLowerCase();
  if (/five_hour|5\s*hours?|5\s*小时|\b5h\b/i.test(raw)) return 0;
  if (/weekly_scoped|专项|·\s*7\s*天/i.test(raw)) return 3;
  if (/seven_day|7\s*days?|7\s*天|\b7d\b/i.test(raw)) return 2;
  return codexWindowRank(raw);
}

export function agyWindowRank(idOrLabel: string): number {
  const s = idOrLabel.toLowerCase();
  const groupRank = /gemini/.test(s) ? 0 : /claude|gpt/.test(s) ? 2 : 4;
  const periodRank = /(?:5\s*hours?|five_hour|5\s*小时|\b5h\b)/i.test(s)
    ? 0
    : /(?:7\s*days?|seven_day|7\s*天|\b7d\b)/i.test(s)
      ? 1
      : 2;
  return groupRank + periodRank;
}

const RE_7D = /(?:seven_day|7\s*days?|7\s*天|\b7d\b)/i;
const RE_5H = /(?:five_hour|5\s*hours?|5\s*小时|\b5h\b)/i;
const RE_MONTHLY = /(?:30\s*days?|30\s*天|\b30d\b|2592000\s*seconds?|month|credits|usage|订阅|模型额度)/i;

export interface SsotProjection {
  canonicalBrandId: string;
  effectiveState: EffectiveAccountState;
  primaryRemainingPct: number | null;
  servablePct: number | null;
  familyPools: FamilyPoolSummary[];
  ringSlices: RingSlice[];
}

function inferCursorPoolGroup(w: QuotaWindow): string {
  if (w.group?.trim()) return w.group.trim();
  const text = `${w.id ?? ""} ${w.label ?? ""}`.toLowerCase();
  if (/\bcursor\s*models?\b|\bauto\b|\bcomposer\b/.test(text)) return "Cursor Models";
  if (/\bother\s*models?\b|\bapi\b|\bthird[- ]?party\b/.test(text)) return "Other Models";
  if (/\bfree\b/.test(text)) return "Free usage";
  if (/\bon[- ]?demand\b/.test(text)) return "On-demand";
  return w.label?.trim() || "cursor";
}

export function computeSsotProjection(
  sourceId: string,
  windows: QuotaWindow[],
  opts?: {
    state?: string;
    authState?: AccountAuthState;
    needsReauth?: boolean;
    stopped?: boolean;
  },
): SsotProjection {
  const canonicalBrandId = normalizeBrandId(sourceId);
  const filtered = modelWindows(canonicalBrandId, windows);
  const familyPools: FamilyPoolSummary[] = [];

  if (canonicalBrandId === "agy") {
    const agyFamilies: Array<{ familyId: string; label: string; match: (w: QuotaWindow) => boolean }> = [
      {
        familyId: "gemini",
        label: "Gemini",
        match: (w) => w.group === "Gemini" || /gemini/i.test(`${w.id} ${w.label}`),
      },
      {
        familyId: "claude",
        label: "Claude & GPT",
        match: (w) => w.group === "Claude & GPT" || /claude|gpt/i.test(`${w.id} ${w.label}`),
      },
    ];
    for (const fam of agyFamilies) {
      const groupWins = filtered.filter(fam.match);
      const w7d = groupWins.find((w) => RE_7D.test(`${w.id} ${w.label}`));
      const w5h = groupWins.find((w) => RE_5H.test(`${w.id} ${w.label}`));
      const pct7d = w7d?.remainingPct ?? null;
      const pct5h = w5h?.remainingPct ?? null;
      const known = groupWins.map((w) => w.remainingPct).filter((v): v is number => v !== null);
      const primaryPct = pct7d ?? pct5h ?? (known.length ? Math.min(...known) : null);
      const periodLabel = pct7d !== null ? "7 天" : pct5h !== null ? "5 小时" : null;
      const resetsAt = validResetIso((pct7d !== null ? w7d?.resetsAt : w5h?.resetsAt) ?? groupWins.find((w) => w.resetsAt)?.resetsAt);
      const exhausted = known.some((v) => v === 0);
      familyPools.push({
        familyId: fam.familyId,
        label: fam.label,
        pct7d,
        pct5h,
        primaryPct,
        periodLabel,
        resetsAt,
        resetText: w7d?.resetText ?? w5h?.resetText ?? null,
        exhausted,
      });
    }
  } else {
    const grouped = new Map<string, QuotaWindow[]>();
    for (const w of filtered) {
      const key = canonicalBrandId === "cursor" ? inferCursorPoolGroup(w) : (w.group?.trim() || canonicalBrandId);
      const list = grouped.get(key) ?? [];
      list.push(w);
      grouped.set(key, list);
    }
    if (grouped.size === 0) {
      grouped.set(canonicalBrandId, []);
    }
    for (const [groupKey, groupWins] of grouped) {
      const w7d = groupWins.find((w) => RE_7D.test(`${w.id} ${w.label}`));
      const w5h = groupWins.find((w) => RE_5H.test(`${w.id} ${w.label}`));
      const wPrimary =
        w7d ??
        groupWins.find((w) => RE_MONTHLY.test(`${w.id} ${w.label}`) && w !== w5h) ??
        groupWins.find((w) => w !== w5h) ??
        w5h ??
        groupWins[0];
      const pct7d = w7d?.remainingPct ?? null;
      const pct5h = w5h?.remainingPct ?? null;
      const known = groupWins.map((w) => w.remainingPct).filter((v): v is number => v !== null);
      const primaryPct =
        canonicalBrandId === "cursor"
          ? (known.length ? Math.min(...known) : null)
          : (pct7d ?? wPrimary?.remainingPct ?? (known.length ? Math.min(...known) : null));
      const periodLabel =
        pct7d !== null
          ? "7 天"
          : wPrimary
            ? (wPrimary.period ?? (/30\s*days?|2592000\s*seconds?/i.test(wPrimary.id) ? "30 天" : wPrimary.label))
            : null;
      const resetsAt = validResetIso(wPrimary?.resetsAt ?? groupWins.find((w) => w.resetsAt)?.resetsAt);
      const exhausted = known.some((v) => v === 0);
      const label =
        groupKey === canonicalBrandId ? getBrandShortLabel(canonicalBrandId) : groupKey;
      familyPools.push({
        familyId: groupKey === canonicalBrandId ? canonicalBrandId : groupKey.toLowerCase(),
        label,
        pct7d,
        pct5h,
        primaryPct,
        periodLabel,
        resetsAt,
        resetText: wPrimary?.resetText ?? null,
        exhausted,
      });
    }
  }

  const ringSlices: RingSlice[] = familyPools.map((pool) => ({
    id: pool.familyId,
    label: pool.label,
    familyId: pool.familyId,
    remainingPct: pool.primaryPct ?? null,
    resetsAt: pool.resetsAt ?? null,
    exhausted: pool.exhausted,
  }));

  const isNeedsLogin =
    opts?.authState === "expired" ||
    opts?.needsReauth === true ||
    opts?.state === "needsLogin";
  const isStopped = opts?.stopped === true || opts?.state === "stopped";

  const knownPools = familyPools.filter((p) => p.primaryPct !== null || p.exhausted);
  const servablePools = knownPools.filter(
    (p) => !p.exhausted && typeof p.primaryPct === "number" && p.primaryPct > 0,
  );
  const exhaustedPools = knownPools.filter((p) => p.exhausted || p.primaryPct === 0);

  let effectiveState: EffectiveAccountState;
  if (isNeedsLogin) {
    effectiveState = "needsLogin";
  } else if (isStopped) {
    effectiveState = "stopped";
  } else if (servablePools.length > 0 && exhaustedPools.length > 0) {
    effectiveState = "partial";
  } else if (servablePools.length > 0) {
    effectiveState = "ready";
  } else if (exhaustedPools.length > 0) {
    effectiveState = "exhausted";
  } else {
    effectiveState = "unknown";
  }

  let servablePct: number | null = null;
  if (effectiveState === "partial") {
    const vals = servablePools.map((p) => p.primaryPct).filter((v): v is number => v !== null);
    servablePct = vals.length ? Math.max(...vals) : null;
  } else if (effectiveState === "ready") {
    const vals = servablePools.map((p) => p.primaryPct).filter((v): v is number => v !== null);
    servablePct = vals.length ? Math.min(...vals) : null;
  } else if (effectiveState === "exhausted") {
    servablePct = 0;
  }

  return {
    canonicalBrandId,
    effectiveState,
    primaryRemainingPct: servablePct,
    servablePct,
    familyPools,
    ringSlices,
  };
}

export function quotaSummary(id: string, windows: QuotaWindow[]) {
  const filtered = modelWindows(id, windows);
  const mapped = filtered.map((w) => {
    const resetsAt = validResetIso(w.resetsAt);
    const parsedReset = resetsAt ? Date.parse(resetsAt) : NaN;
    return {
      id: w.id,
      label: w.label,
      leftPct: w.remainingPct,
      resetsAt,
      resetExpired: Number.isFinite(parsedReset) && parsedReset > MIN_VALID_RESET_MS && parsedReset <= Date.now(),
    };
  });
  const key = normalizeBrandId(id);
  const known = mapped.map((w) => w.leftPct).filter((v): v is number => v !== null);
  let bottleneckPct = known.length ? Math.min(...known) : null;
  if (key === "cursor" && filtered.length > 0) {
    const groups = new Map<string, number[]>();
    for (const w of filtered) {
      if (typeof w.remainingPct !== "number" || !Number.isFinite(w.remainingPct)) continue;
      const gKey = inferCursorPoolGroup(w);
      const list = groups.get(gKey) ?? [];
      list.push(w.remainingPct);
      groups.set(gKey, list);
    }
    if (groups.size > 0) {
      const poolTightest = [...groups.values()].map((vs) => Math.min(...vs));
      const servable = poolTightest.filter((v) => v > 0);
      const hasExhausted = poolTightest.some((v) => v <= 0);
      bottleneckPct =
        servable.length > 0 && hasExhausted
          ? Math.max(...servable)
          : servable.length > 0
            ? Math.min(...servable)
            : 0;
    }
  }
  const summaryWindows =
    key === "codex"
      ? [...mapped].sort((a, b) => codexWindowRank(a.id) - codexWindowRank(b.id) || (a.leftPct ?? Infinity) - (b.leftPct ?? Infinity))
      : key === "claude"
        ? [...mapped].sort((a, b) => claudeWindowRank(a.id, a.label) - claudeWindowRank(b.id, b.label) || (a.leftPct ?? Infinity) - (b.leftPct ?? Infinity))
        : key === "agy"
          ? [...mapped].sort(
              (a, b) =>
                Math.min(agyWindowRank(a.id), agyWindowRank(a.label)) -
                  Math.min(agyWindowRank(b.id), agyWindowRank(b.label)) ||
                (a.leftPct ?? Infinity) - (b.leftPct ?? Infinity),
            )
          : [...mapped].sort((a, b) => (a.leftPct ?? Infinity) - (b.leftPct ?? Infinity));
  return {
    summaryWindows,
    bottleneckPct,
    resetExpired: summaryWindows.some((w) => w.resetExpired),
  };
}

function accounts<
  T extends {
    plan?: string;
    state: string;
    readAt?: string | null;
    stale?: boolean;
    windows?: QuotaWindow[];
    pools?: QuotaWindow[];
    left?: number | null;
    authState?: AccountAuthState;
    lastErrorCode?: QuotaErrorCode;
    needsReauth?: boolean;
  },
>(id: string, rows: T[]) {
  const health: Record<string, number> = {
    ready: 4,
    ok: 4,
    partial: 3,
    cooldown: 2,
    unknown: 1,
  };
  const normalizedBrand = normalizeBrandId(id);
  return rows
    .map((a) => {
      const winList = a.windows ?? a.pools ?? [];
      const summary = quotaSummary(id, winList);
      const ssot = computeSsotProjection(id, winList, {
        state: a.state,
        authState: a.authState,
        needsReauth: a.needsReauth,
      });
      const basePlan = normalizePlan(a.plan);
      const planFields =
        normalizedBrand === "codex"
          ? (() => {
              const info = quotaTierInfo(id, a.plan);
              return {
                planLabel: basePlan.planLabel,
                planTier: info.planTier,
                tierRank: info.tierRank,
              };
            })()
          : basePlan;
      return {
        ...a,
        ...planFields,
        ...summary,
        ...ssot,
        bottleneckPct: summary.bottleneckPct ?? a.left ?? null,
        stale: a.readAt ? isStale(a.readAt, id) : (a.stale ?? false),
      };
    })
    .sort(
      (a, b) =>
        b.tierRank - a.tierRank ||
        (health[b.state] ?? 0) - (health[a.state] ?? 0) ||
        (Date.parse(b.readAt ?? "") || 0) - (Date.parse(a.readAt ?? "") || 0) ||
        Number(a.stale) - Number(b.stale) ||
        (b.servablePct ?? b.bottleneckPct ?? -1) - (a.servablePct ?? a.bottleneckPct ?? -1),
    );
}

export function annotateQuotas(sources: QuotaSource[]) {
  return sources.map((s) => {
    const summary = quotaSummary(s.id, s.pools);
    const annotatedAccounts = accounts(s.id, s.accounts);
    const inPoolAccounts = annotatedAccounts.filter((a) => !a.poolRemoved);
    const activeInPool = inPoolAccounts.filter((a) => a.state !== "off");
    const hasValidActiveNonLogin = activeInPool.some((a) => a.state !== "needsLogin");
    const allActiveNeedsLogin =
      s.health === "attention" && (activeInPool.length === 0 || !hasValidActiveNonLogin);
    const ssot = computeSsotProjection(s.id, s.pools, {
      stopped: s.health === "paused",
      state: allActiveNeedsLogin ? "needsLogin" : undefined,
    });
    const activeAccounts = annotatedAccounts.filter((a) => a.state !== "off" && a.state !== "needsLogin");
    const allActiveStale = activeAccounts.length > 0 && activeAccounts.every((a) => a.stale);
    const isSinglePoolNonAgy = ssot.canonicalBrandId !== "agy" && ssot.familyPools.length === 1;
    const accountServablePct =
      isSinglePoolNonAgy && s.health !== "paused"
        ? weightedServablePct({
            sourceId: s.id,
            tierBreakdown: s.tierBreakdown,
            accounts: annotatedAccounts,
          })
        : null;
    const useAccountServable = isSinglePoolNonAgy && s.health !== "paused" && accountServablePct !== null;
    const poolExhausted = useAccountServable ? accountServablePct <= 0 : false;
    const resolvedHealth =
      isSinglePoolNonAgy && (useAccountServable || activeInPool.length > 0)
        ? resolveSinglePoolHealth({
            sourceId: s.id,
            isPaused: s.health === "paused",
            accounts: annotatedAccounts,
            tierBreakdown: s.tierBreakdown,
            servablePct: accountServablePct,
            preserveAttentionWhenEmpty: s.health === "attention",
          })
        : s.health;
    const familyPools = useAccountServable
      ? [{ ...ssot.familyPools[0], primaryPct: accountServablePct, exhausted: poolExhausted }]
      : ssot.familyPools;
    const ringSlices = useAccountServable
      ? [{ ...ssot.ringSlices[0], remainingPct: accountServablePct, exhausted: poolExhausted }]
      : ssot.ringSlices;
    return {
      ...s,
      ...summary,
      canonicalBrandId: ssot.canonicalBrandId,
      health: resolvedHealth,
      remainingPct: useAccountServable ? accountServablePct : s.remainingPct,
      primaryRemainingPct: useAccountServable ? accountServablePct : ssot.primaryRemainingPct,
      servablePct: useAccountServable ? accountServablePct : ssot.servablePct,
      familyPools,
      ringSlices,
      stale: (s.readAt ? isStale(s.readAt, s.id) : (s.stale ?? false)) || allActiveStale,
      accounts: annotatedAccounts,
    };
  });
}

export function annotateRouting(
  r: GatewayRoutingResponse,
): GatewayRoutingResponse {
  return {
    ...r,
    routingLabels: { ...ROUTING_LABELS, ...r.routingLabels },
    affinityLabels: { ...AFFINITY_LABELS, ...r.affinityLabels },
    agy: {
      ...r.agy,
      accounts: accounts("agy", r.agy.accounts).sort((a, b) =>
        r.canArrangeAccounts ? a.pos - b.pos : 0,
      ),
    },
    codex: {
      ...r.codex,
      accounts: accounts("codex", r.codex.accounts).sort((a, b) =>
        r.canArrangeAccounts ? a.pos - b.pos : 0,
      ),
    },
    lenny: {
      ...r.lenny,
      sources: r.lenny.sources.map((src) => ({
        ...src,
        canonicalBrandId: normalizeBrandId(src.id),
      })),
    },
    models: r.models.map((m) => ({
      ...m,
      vendor: normalizeVendorName(m.vendor ?? m.name, m.vendor ?? "其他"),
      offers: m.offers.map((o) => ({
        ...o,
        canonicalBrandId: normalizeBrandId(o.source),
      })),
    })),
  };
}
