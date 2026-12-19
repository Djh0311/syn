import { comparePoolFamilies, normalizeBrandId } from "../../shared/brandCatalog";
import type { EffectiveAccountState, FamilyPoolSummary, QuotaSummaryWindow, RingSlice } from "../../shared/contracts/ssot";
import type { QuotaAccount, QuotaSource, QuotaWindow, RoutingAccountRow } from "../../shared/protocol";

// Pure display adapter for backend quota SSOT payloads; never fabricates windows or re-derives weights/pools.
const MIN_VALID_RESET_MS = 86_400_000;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Reject epoch-0 sentinel reset timestamps (AGY reports 1970-01-01 for unused pools). */
export function isValidResetAt(s: string | null | undefined): s is string {
  if (!s) return false;
  if (!/^\d{4}-\d\d-\d\dT/.test(s)) return true;
  const ms = Date.parse(s);
  return Number.isFinite(ms) && ms > MIN_VALID_RESET_MS;
}

const PLAN_ALIASES: Record<string, string> = {
  pro: "Pro", prolite: "Pro Lite", "pro lite": "Pro Lite", "pro-lite": "Pro Lite",
  plus: "Plus", team: "Team", free: "Free", max: "Max", ultra: "Ultra", starter: "Starter",
};
export function compactPlan(plan?: string | null): string | null {
  const trimmed = plan?.trim();
  if (!trimmed || /^unknown$/i.test(trimmed)) return null;
  const cleaned = trimmed
    .replace(/^g1-ultra-tier$/i, "AI Ultra").replace(/^g1-pro-tier$/i, "AI Pro").replace(/^g1-starter-tier$/i, "Starter")
    .replace(/^standard-tier$/i, "Free").replace(/^Google AI\s+/i, "AI ").replace(/^ChatGPT\s+/i, "")
    .replace(/^Antigravity\s+Starter\s+Quota$/i, "Starter").replace(/^Antigravity\s+/i, "").replace(/^Devin\s+/i, "");
  if (!cleaned || /^unknown$/i.test(cleaned)) return null;
  return PLAN_ALIASES[cleaned.toLowerCase().replace(/\s+/g, " ")] ?? cleaned;
}

const PLAN_TIERS = ["unknown", "free", "plus", "pro", "max", "ultra"] as const;
export function normalizePlan(plan?: string) {
  const planLabel = compactPlan(plan) ?? undefined;
  const key = (planLabel ?? "").toLowerCase().replace(/starter/g, "free").replace(/team/g, "pro");
  const planTier = PLAN_TIERS.find((t) => new RegExp("\\b" + t + "\\b").test(key)) ?? "unknown";
  return { planLabel, planTier, tierRank: PLAN_TIERS.indexOf(planTier) };
}

/** Display-ready plan badge from backend `planLabel` / `planTier`; never leaks raw "unknown". */
export function resolveDisplayPlanLabel(opts: { planLabel?: string | null; planTier?: string | null; plan?: string | null; hasQuotaOrAccount?: boolean }): string | null {
  const label = compactPlan(opts.planLabel) ?? compactPlan(opts.plan);
  if (label) return label;
  const tier = opts.planTier?.trim().toLowerCase();
  if (tier && tier !== "unknown") return compactPlan(tier);
  return opts.hasQuotaOrAccount ? "档位待同步" : null;
}

export function accountMatchKey(provider: string, id: string): string {
  const canonical = normalizeBrandId(provider);
  // The official CLI placeholder and its quota source use different fixed IDs.
  if (canonical === "claude" && id.trim().toLowerCase() === "claude team") return "claude:claude";
  return (canonical === "agy" ? "antigravity" : canonical) + ":" + id.toLowerCase().split(/\s+·|#/, 1)[0].trim();
}

type QuotaCard = { agent: string; email: string };
export function matchQuotaRow<T extends { id: string }>(cards: readonly QuotaCard[], rows: readonly { source: string; quota: T }[], card: QuotaCard): T | undefined {
  const key = accountMatchKey(card.agent, card.email);
  const candidates = rows.filter((r) => accountMatchKey(r.source, r.quota.id) === key);
  const exact = candidates.filter((r) => r.quota.id.toLowerCase() === card.email.toLowerCase());
  if (exact.length) return exact.length === 1 ? exact[0].quota : undefined;
  if (candidates.length === 1 && cards.filter((c) => accountMatchKey(c.agent, c.email) === key).length === 1) return candidates[0].quota;
  return undefined;
}

export const isWeeklyWindow = (id: string, label: string) => /7\s*(?:d|天)|weekly|seven_day|每周/i.test(id + " " + label);
export const isMonthlyWindow = (id: string, label: string) => /30\s*(?:d|天)|monthly|thirty_day|月度|2592000/i.test(id + " " + label);

export function planBadgeClass(plan?: string | null, sourceId?: string): string {
  const p = (plan ?? "").toLowerCase();
  const s = normalizeBrandId(sourceId);
  if (p.includes("ultra")) return "plan-ultra";
  if (s === "codex" && p.includes("pro")) return "plan-codex-pro";
  if (s === "codex" && p.includes("plus")) return "plan-codex-plus";
  if (s === "claude" || p.includes("team") || p.includes("max")) return "plan-claude";
  if (p.includes("pro")) return "plan-pro";
  if (p.includes("plus")) return "plan-codex-plus";
  return "plan-starter";
}

const HEALTH_RANK: Record<string, number> = { ready: 4, ok: 4, partial: 3, cooldown: 2, unknown: 1 };
type SortableAccount = { tierRank?: number; plan?: string | null; state: string; stale?: boolean; windows?: { remainingPct: number | null }[]; left?: number | null };
/** Backend order wins whenever it ranked every account (`tierRank`); legacy payloads get a display-only sort. */
export function sortQuotaAccounts<T extends SortableAccount>(accounts: T[]): T[] {
  if (accounts.every((a) => a.tierRank !== undefined)) return accounts;
  const health = (a: T) => (a.stale && a.state === "unknown" ? 1 : HEALTH_RANK[a.state] ?? 0);
  const avg = (a: T) => { const n = (a.windows ?? []).map((w) => w.remainingPct).filter(finite); return n.length ? n.reduce((x, y) => x + y, 0) / n.length : a.left ?? -1; };
  return [...accounts].sort((a, b) =>
    normalizePlan(b.plan ?? undefined).tierRank - normalizePlan(a.plan ?? undefined).tierRank
    || Number(!!a.stale) - Number(!!b.stale) || health(b) - health(a) || avg(b) - avg(a));
}

/** Legacy payloads without `summaryWindows`: map raw windows 1:1 (no filtering, re-ordering or synthetic slots). */
export function quotaSummary(_id: string, windows: readonly QuotaWindow[]): { summaryWindows: QuotaSummaryWindow[]; bottleneckPct: number | null; resetExpired: boolean } {
  const now = Date.now();
  const summaryWindows = windows.map((w) => {
    const resetsAt = isValidResetAt(w.resetsAt) ? w.resetsAt : null;
    const ms = resetsAt ? Date.parse(resetsAt) : NaN;
    return { id: w.id, label: w.label, leftPct: w.remainingPct, resetsAt, resetExpired: Number.isFinite(ms) && ms <= now };
  });
  const known = summaryWindows.map((w) => w.leftPct).filter(finite);
  return { summaryWindows, bottleneckPct: known.length ? Math.min(...known) : null, resetExpired: summaryWindows.some((w) => w.resetExpired) };
}

/** Backend summary windows, masking any window whose raw reading is explicitly unknown. Never adds windows. */
export function displayQuotaWindows(_source: string, windows: readonly QuotaSummaryWindow[], raw: readonly QuotaWindow[] = []): QuotaSummaryWindow[] {
  return windows.map((w) => (raw.some((r) => r.id === w.id && r.remainingPct === null) ? { ...w, leftPct: null } : w));
}

/** Backend `familyPools` in catalog family order; absent pools stay absent (no regex re-derivation). */
export function resolveFamilyPools(sourceId: string, pools?: readonly FamilyPoolSummary[], ..._legacy: unknown[]): FamilyPoolSummary[] {
  if (!pools?.length) return [];
  const brand = normalizeBrandId(sourceId);
  return [...pools].sort((a, b) => comparePoolFamilies(brand, a.familyId, b.familyId));
}

const round = (v: number | null | undefined) => (finite(v) ? Math.round(v) : null);

/** Headline remaining % straight from backend SSOT fields. */
export function resolvePrimaryRemainingPct(source: Partial<Pick<QuotaSource, "primaryRemainingPct" | "servablePct" | "bottleneckPct" | "remainingPct">>): number | null {
  return round(source.primaryRemainingPct) ?? round(source.servablePct) ?? round(source.bottleneckPct) ?? round(source.remainingPct);
}

/** Formats remaining % without rounding small positive balances (0 < rawPct < 0.5) down to "0%". */
export function formatRemainingPctText(rawPct: number | null | undefined, opts?: { exhausted?: boolean; prefix?: string }): string | null {
  if (!finite(rawPct)) return null;
  const prefix = opts?.prefix ?? "剩 ";
  const rounded = Math.round(rawPct);
  return rawPct > 0 && rounded === 0 && !opts?.exhausted ? `${prefix}<1%` : `${prefix}${rounded}%`;
}

/** Backend `effectiveState` first; otherwise a 1:1 label mapping of the raw state (no pool math). */
export function resolveEffectiveAccountState(input: { effectiveState?: EffectiveAccountState; state?: string; authState?: "ok" | "expired"; needsReauth?: boolean; familyPools?: readonly FamilyPoolSummary[] }): EffectiveAccountState {
  if (input.effectiveState) return input.effectiveState;
  if (input.authState === "expired" || input.needsReauth || input.state === "needsLogin") return "needsLogin";
  if (input.state === "off" || input.state === "stopped") return "stopped";
  if (input.state === "partial" || input.state === "exhausted") return input.state;
  if (input.state === "ready" || input.state === "ok") return "ready";
  return "unknown";
}

/** Servable % for account/routing bars: backend `servablePct`, then `primaryRemainingPct`, then raw readings. */
export function resolveServablePct(input: Partial<Pick<QuotaAccount, "servablePct" | "primaryRemainingPct" | "bottleneckPct" | "familyPools" | "effectiveState">> & Partial<Pick<RoutingAccountRow, "left" | "state">>): number | null {
  if (finite(input.servablePct)) return input.servablePct;
  if (finite(input.primaryRemainingPct)) return input.primaryRemainingPct;
  return input.left ?? input.bottleneckPct ?? null;
}

/** Remaining % of a single window, whichever field name the payload uses. */
export function windowRemainingPct(w: { leftPct?: number | null; remainingPct?: number | null } | null | undefined): number | null {
  if (!w) return null;
  return finite(w.leftPct) ? w.leftPct : finite(w.remainingPct) ? w.remainingPct : null;
}

/** "Gemini 49% · Claude 0%" from backend family pools. */
export function formatFamilyPoolSummaryText(pools?: readonly FamilyPoolSummary[]): string | null {
  if (!pools?.length) return null;
  return pools.map((p) => { const pct = p.pct7d ?? p.primaryPct; return `${p.label} ${pct == null ? "—" : `${Math.round(pct)}%`}`; }).join(" · ");
}

/** "2天3小时" / "3小时12分" / "12分" until reset; null when unknown or invalid. */
export function formatResetCountdown(resetsAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!isValidResetAt(resetsAt) || !/^\d{4}-\d\d-\d\dT/.test(resetsAt)) return null;
  const diff = Date.parse(resetsAt) - nowMs;
  if (!Number.isFinite(diff)) return null;
  if (diff <= 0) return "已重置";
  const mins = Math.floor(diff / 60_000), hours = Math.floor(mins / 60), days = Math.floor(hours / 24);
  if (days > 0) return `${days}天${hours % 24 ? `${hours % 24}小时` : ""}`;
  if (hours > 0) return `${hours}小时${mins % 60 ? `${mins % 60}分` : ""}`;
  return `${Math.max(1, mins)}分`;
}

const clampPct = (v: number | null | undefined) => (finite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);

/** Sidebar ring slices: backend `ringSlices`, else backend `familyPools`, else one headline slice. */
export function extract7dRingSlices(s: QuotaSource): RingSlice[] {
  if (s.ringSlices?.length) return s.ringSlices.map((r) => ({ ...r, remainingPct: clampPct(r.remainingPct) }));
  const families = resolveFamilyPools(s.id, s.familyPools);
  if (families.length) {
    return families.map((f) => { const pct = clampPct(f.pct7d ?? f.primaryPct); return { id: f.familyId, label: f.label, familyId: f.familyId, remainingPct: pct, resetsAt: f.resetsAt ?? null, exhausted: f.exhausted || pct === 0 }; });
  }
  const primary = clampPct(resolvePrimaryRemainingPct(s));
  return [{ id: normalizeBrandId(s.id), label: s.kind === "claude" ? "Claude" : s.name, remainingPct: primary, resetsAt: null, exhausted: primary === 0 || s.health === "exhausted" }];
}

type QuotaWindowLike = { remainingPct?: number | null; leftPct?: number | null; resetsAt?: string | null };
type FilterableSource = { id: string; name: string; kind: string; health: string; accounts: { state: string; windows?: readonly QuotaWindowLike[] }[]; pools?: readonly QuotaWindowLike[]; summaryWindows?: readonly QuotaWindowLike[] };

/** Hide switched-off accounts and sources left with nothing to show (pure visibility, no quota math). */
export function visibleQuotaSources<S extends FilterableSource>(sources: readonly S[]) {
  let hiddenAccounts = 0;
  const hiddenSources: string[] = [], shown: S[] = [];
  for (const s of sources) {
    const active = s.accounts.filter((a) => a.state !== "off");
    hiddenAccounts += s.accounts.length - active.length;
    const live = [...(s.pools ?? []), ...(s.summaryWindows ?? []), ...active.flatMap((a) => a.windows ?? [])]
      .some((w) => windowRemainingPct(w) !== null || (!!w.resetsAt && Date.parse(w.resetsAt) > Date.now()));
    const deadClaude = s.kind === "claude" && s.health !== "ok" && s.health !== "ready" && !live;
    if (active.length === 0 && (s.kind !== "claude" || deadClaude)) { hiddenSources.push(s.name); continue; }
    shown.push(active.length === s.accounts.length ? s : { ...s, accounts: active });
  }
  return { sources: shown, hiddenAccounts, hiddenSources };
}

/** Formats the backend's own tier-weighting breakdown (the weighting itself is computed server-side). */
export function tierWeightingNote(source: Pick<QuotaSource, "aggregationMode" | "tierBreakdown">) {
  if (source.aggregationMode !== "tier-weighted" || !source.tierBreakdown?.length) return null;
  const detail = source.tierBreakdown.map((t) => `${t.planLabel} ×${t.accountCount} (${t.weight}×) ${t.remainingPct === null ? "—" : `${Math.round(t.remainingPct)}%`}`).join(" · ");
  return { label: "按等级加权", title: `按订阅等级加权：${detail}` };
}

/** Canonical quota-source id for a gateway account agent (`antigravity` -> `agy`). */
export const quotaSourceId = (agent: string): string => normalizeBrandId(agent);
