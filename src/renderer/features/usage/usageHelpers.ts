import { useCallback, useEffect, useRef, useState } from "react";
import { getBrandShortLabel, normalizeBrandId } from "../../../shared/brandCatalog";
import type { ApiKeyProviderListResponse, ApiKeyProviderPublic } from "../../../shared/contracts/apiKeyProviders";
import type { QuotaSource, RoutingStrategyId, TurnUsageRecord, UsageRange, UsageSummaryResponse } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { entryLabel } from "../../store/gatewayLabels";
import type { AccountStatusFilter } from "../../store/accountDisplay";
import type { WorkbenchChannelId } from "./UnifiedQuotaRibbon";
import type { Metric } from "./UsageCharts";

const LOGIN_SOURCE_IDS = new Set(["agy", "antigravity", "codex", "cursor", "factory", "devin", "warp"]);
export const supportsAccountLogin = (id: string) => LOGIN_SOURCE_IDS.has(normalizeBrandId(id));

export type MainTab = "overview" | "models" | "groups";
export type UsageTab =
  | MainTab
  | "usage"
  | "accounts"
  | "routing"
  | "quota"
  | "quotas"
  | "route"
  | "services"
  | "up"
  | "slim";

export const USAGE_TABS: { v: MainTab; l: string }[] = [
  { v: "overview", l: "总览" },
  { v: "models", l: "全部模型" },
  { v: "groups", l: "分组" },
];

export function normalizeUsageTab(tab: string | undefined | null): MainTab | undefined {
  if (!tab) return undefined;
  if (tab === "models") return "models";
  if (tab === "groups") return "groups";
  return "overview";
}

export const isMainTab = (v: unknown): v is MainTab => USAGE_TABS.some((t) => t.v === v);
export const isChannelId = (v: unknown): v is WorkbenchChannelId =>
  typeof v === "string" && v.trim().length > 0 && v !== "all-accounts" && v !== "hermes";
export const isAccountStatusFilter = (v: unknown): v is AccountStatusFilter => v === "all" || v === "ok" || v === "issue";
export const isString = (v: unknown): v is string => typeof v === "string";
export const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
export type UsageScope = "all" | "proj";
export const isUsageScope = (v: unknown): v is UsageScope => v === "all" || v === "proj";
export const isUsageRange = (v: unknown): v is UsageRange => v === "24h" || v === "7d" || v === "30d" || v === "90d";
export const isUsageMetric = (v: unknown): v is Metric => v === "usd" || v === "tokens";
export const DEFAULT_ACCOUNT_SOURCES = ["agy", "devin", "codex", "cursor", "factory", "warp"].map((id) => ({
  id,
  name: entryLabel(id),
}));

export function clearLegacyUsageLayoutStorage(): void {
  try {
    localStorage.removeItem("syn-ui:layout-v1:channels");
    localStorage.removeItem("syn-ui:layout-v1:usage-overview");
    localStorage.removeItem("syn-ui:layout-v1:usage-accounts");
  } catch {
    /* Storage may be unavailable. */
  }
}

export function compactQuotaWindowLabel(label: string): string {
  return label
    .replace(/Claude\s*&\s*GPT/i, "Claude/GPT")
    .replace(/\s*·\s*/g, " ")
    .replace(/\bMonthly\b/gi, "月度")
    .replace(/\bWeekly\b/gi, "周度")
    .replace(/\bDaily\b/gi, "每日")
    .replace(/5\s*小时/, "5h")
    .replace(/7\s*天/, "7d");
}

export const PURE_LABOR_CHANNEL_ID = "pure-labor";

export const LOVABLE_VENDOR_ORDER = [
  "agy",
  "codex",
  "claude",
  "devin",
  "cursor",
  "factory",
  "warp",
  "opencode",
  "omp",
  "apikey",
  "pure-labor",
] as const;

export function normalizeUsageVendorOrder(
  savedOrder: readonly string[],
  defaultOrder: readonly string[] = LOVABLE_VENDOR_ORDER,
): string[] {
  const normalized: string[] = [];
  for (const raw of savedOrder) {
    const id = normalizeBrandId(raw);
    if (!id || id === "unknown" || id === "overview" || normalized.includes(id)) continue;
    normalized.push(id);
  }
  if (normalized.length === 0) return [];
  const defaultHasPureLabor = defaultOrder.some((id) => normalizeBrandId(id) === PURE_LABOR_CHANNEL_ID);
  if (defaultHasPureLabor && !normalized.includes(PURE_LABOR_CHANNEL_ID)) {
    const apikeyIdx = normalized.indexOf("apikey");
    if (apikeyIdx !== -1) {
      normalized.splice(apikeyIdx + 1, 0, PURE_LABOR_CHANNEL_ID);
    }
  }
  return normalized;
}

const isFinitePct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function resolveRawPrimaryRemainingPct(
  source: Partial<Pick<QuotaSource, "primaryRemainingPct" | "servablePct" | "bottleneckPct" | "remainingPct">>,
): number | null {
  if (isFinitePct(source.primaryRemainingPct)) return source.primaryRemainingPct;
  if (isFinitePct(source.servablePct)) return source.servablePct;
  if (isFinitePct(source.bottleneckPct)) return source.bottleneckPct;
  if (isFinitePct(source.remainingPct)) return source.remainingPct;
  return null;
}

export interface ApiKeyGroupStats {
  usable: number;
  total: number;
}

export interface ApiKeyChannelCounts {
  standard: ApiKeyGroupStats;
  pure_labor: ApiKeyGroupStats;
}

function isApiKeyProviderStaticallyUsable(p: ApiKeyProviderPublic): boolean {
  if (p.enabled === false || p.skipReason === "manual_disabled" || p.skipReason === "fake_free_super_balance") {
    return false;
  }
  const requiresApiKey = (p as { requiresApiKey?: boolean }).requiresApiKey !== false;
  if (requiresApiKey) {
    if (p.hasApiKey === false) return false;
    if (typeof p.activeKeyCount === "number" && p.activeKeyCount <= 0) return false;
  }
  if (Array.isArray(p.models) && p.models.length > 0 && p.models.every((m) => m.enabled === false)) {
    return false;
  }
  return true;
}

export function summarizeApiKeyProvidersByGroup(
  providers: readonly ApiKeyProviderPublic[],
): ApiKeyChannelCounts {
  const standard: ApiKeyGroupStats = { usable: 0, total: 0 };
  const pure_labor: ApiKeyGroupStats = { usable: 0, total: 0 };
  for (const p of providers) {
    const bucket = (p.group ?? "standard") === "pure_labor" ? pure_labor : standard;
    bucket.total += 1;
    if (isApiKeyProviderStaticallyUsable(p)) bucket.usable += 1;
  }
  return { standard, pure_labor };
}

export function useApiKeyChannelCounts(
  nodeId: string,
  enabled: boolean,
  revision: number,
  refreshTick: number,
): {
  counts: ApiKeyChannelCounts | undefined;
  syncProviders: (providers: readonly ApiKeyProviderPublic[] | null) => void;
} {
  const [state, setState] = useState<{ nodeId: string; counts: ApiKeyChannelCounts } | undefined>(undefined);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    let cancelled = false;
    if (!enabled || !nodeId) {
      setState(undefined);
      return () => {
        cancelled = true;
        seqRef.current += 1;
      };
    }
    void Promise.resolve()
      .then(() => api.invokeCapability(nodeId, "gateway_apikey_providers_list", {}))
      .then((res) => {
        if (cancelled || seq !== seqRef.current) return;
        const rawRes = res as { unavailable?: boolean; result?: unknown } | undefined;
        const data = rawRes?.result as (ApiKeyProviderListResponse & { error?: string; unavailable?: boolean }) | undefined;
        if (
          rawRes?.unavailable === true ||
          data?.unavailable === true ||
          data?.error ||
          !Array.isArray(data?.providers)
        ) {
          setState(undefined);
          return;
        }
        setState({ nodeId, counts: summarizeApiKeyProvidersByGroup(data.providers) });
      })
      .catch(() => {
        if (cancelled || seq !== seqRef.current) return;
        setState(undefined);
      });
    return () => {
      cancelled = true;
      seqRef.current += 1;
    };
  }, [nodeId, enabled, revision, refreshTick]);

  const syncProviders = useCallback(
    (providers: readonly ApiKeyProviderPublic[] | null) => {
      if (!nodeId) return;
      seqRef.current += 1;
      if (providers === null) {
        setState(undefined);
        return;
      }
      setState({ nodeId, counts: summarizeApiKeyProvidersByGroup(providers) });
    },
    [nodeId],
  );

  const counts = enabled && nodeId && state?.nodeId === nodeId ? state.counts : undefined;
  return { counts, syncProviders };
}

export const POOL_MICRO_STRATEGIES: ReadonlyArray<{
  value: RoutingStrategyId;
  label: string;
  title: string;
}> = [
  { value: "rotate", label: "均衡消耗", title: "在多个账号间均匀轮换消耗" },
  { value: "drain", label: "优先用满", title: "优先用满当前主账号后再切换下一个" },
  { value: "order", label: "固定主力", title: "始终优先使用顺位 #1 主力账号" },
];

const EMPTY_RECENT_TURNS: TurnUsageRecord[] = [];

export function resolveNodeRecentTurns(
  summaries: readonly UsageSummaryResponse[],
  activeMachineId?: string,
  coveredByHistorical?: boolean,
): TurnUsageRecord[] | undefined {
  if (activeMachineId) {
    const matched = summaries.find((summary) => summary.machine?.machineId === activeMachineId);
    if (matched) return matched.ledger?.recentTurns ?? EMPTY_RECENT_TURNS;
  }
  return coveredByHistorical ? EMPTY_RECENT_TURNS : undefined;
}

export function vendorLabel(channel: string) {
  if (channel === "opencode") return "OpenCode";
  if (channel === "omp") return "OMP";
  if (channel === "apikey") return "纯 API Key";
  if (channel === PURE_LABOR_CHANNEL_ID) return "纯苦力池";
  return getBrandShortLabel(channel) || entryLabel(channel);
}
