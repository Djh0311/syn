import { turnTokenCount } from "../../shared/usageTokens";
import type { z } from "zod";
import { CANONICAL_BRAND_IDS, getBrandShortLabel, normalizeBrandId } from "../../shared/brandCatalog";
import { isClaudeTeamProvider } from "../../shared/gatewayProviderPolicy";
import { getRenewalGatewayAnchors, normalizeRenewalGatewayAnchor } from "../../shared/renewalAnchors";
import type {
  GatewayAccount,
  GatewayRoutingResponse,
  QuotaSource,
  RenewalItem,
  RoutingAccountRow,
  TurnUsageRecord,
} from "../../shared/protocol";
import { entryLabel, readAgeLabel } from "./gatewayLabels";
import {
  accountMatchKey,
  formatFamilyPoolSummaryText,
  matchQuotaRow,
  quotaSourceId,
  resolveEffectiveAccountState,
} from "./quotaDisplay";

type Account = z.infer<typeof GatewayAccount>;
type QuotaRow = QuotaSource["accounts"][number];

const DAY_MS = 24 * 3600_000;
const CLOCK_DRIFT_MS = 10 * 60_000;

/** One customizable layout row (channel / section) shown by the layout popover. */
export interface LayoutItemDef {
  id: string;
  label: string;
  description?: string;
  locked?: boolean;
}

export type AccountStatusFilter = "all" | "ok" | "issue";
export const ACCOUNT_SOURCE_ORDER: readonly string[] = [...CANONICAL_BRAND_IDS];
export const LAYOUT_CHANNEL_DEFS: readonly LayoutItemDef[] = [
  ...CANONICAL_BRAND_IDS.map((id) => ({
    id,
    label: id === "claude" ? "Claude Code" : getBrandShortLabel(id),
  })),
  { id: "opencode", label: "OpenCode" },
  { id: "omp", label: "OMP" },
  { id: "apikey", label: "纯 API Key" },
];
export const USAGE_OVERVIEW_SECTIONS: readonly LayoutItemDef[] = [
  { id: "kpis", label: "核心指标卡", description: "费用、Token、缓存省下与对话轮数" },
  { id: "ribbon", label: "渠道额度条", description: "全渠道订阅额度切换带", locked: true },
  { id: "board", label: "账号快览与用量趋势", description: "全渠道号池速览与算力消耗图表" },
  { id: "anomalies", label: "异常与告警", description: "真异常与未计量模型提醒" },
  { id: "ledger", label: "账本与回本测算", description: "订阅回本对比与逐轮明细" },
];
export const ACCOUNTS_POOL_SECTIONS: readonly LayoutItemDef[] = [
  { id: "guidance", label: "跨订阅建议", description: "额度紧张时的切换建议" },
  { id: "pools", label: "号池卡片网格", description: "各渠道账号状态与额度卡片", locked: true },
];
export const isGatewaySource = (id: string) => !isClaudeTeamProvider(id);
export const importPaths = (text: string) => text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);

/** Build a channel rank function from a custom order with canonical brand fallback. */
export function buildChannelRank(channelOrder?: readonly string[]): (id: string) => number {
  const custom = channelOrder?.map((id) => normalizeBrandId(id)) ?? [];
  return (id: string) => {
    const key = normalizeBrandId(id);
    const customIdx = custom.indexOf(key);
    if (customIdx !== -1) return customIdx;
    const defaultIdx = ACCOUNT_SOURCE_ORDER.indexOf(key);
    return custom.length + (defaultIdx < 0 ? ACCOUNT_SOURCE_ORDER.length : defaultIdx);
  };
}

export function normalizeSourceId(source: string): string {
  const canonical = normalizeBrandId(source);
  return canonical === "agy" ? "antigravity" : canonical;
}

export function healthDot(health: string, stale?: boolean) {
  if (stale && health === "unknown") return "bg-warn";
  if (health === "ok" || health === "ready") return "bg-ok";
  if (health === "partial" || health === "attention" || health === "cooldown") return "bg-warn";
  if (health === "exhausted" || health === "needsLogin" || health === "lapsed") return "bg-destructive";
  return "bg-muted-foreground/50";
}

export function healthTone(health: string) {
  return health === "ready" || health === "ok"
    ? "text-ok"
    : health === "unknown"
      ? "text-muted-foreground"
      : "text-warn";
}

export function top24hThreadsForAccount({
  agent,
  email,
  alias,
  recentTurns,
  threads,
  threadMap: threadMapArg,
  nowMs = Date.now(),
}: {
  agent: string;
  email: string;
  alias?: string | null;
  recentTurns: readonly TurnUsageRecord[];
  threads: readonly { threadId: string; title: string }[];
  threadMap?: ReadonlyMap<string, string>;
  nowMs?: number;
}): { threadId: string; title: string; tokens: number }[] {
  if (!recentTurns.length) return [];
  const targetKey = accountMatchKey(agent, email);
  const targetSource = normalizeSourceId(agent);
  const aliasLower = alias?.trim().toLowerCase();
  const byThread = new Map<string, number>();
  for (const t of recentTurns) {
    const ms = Date.parse(t.recordedAt);
    if (Number.isFinite(ms) && (nowMs - ms > DAY_MS || ms - nowMs > CLOCK_DRIFT_MS)) continue;
    const providerMatch =
      (t.account &&
        (accountMatchKey(t.provider, t.account) === targetKey ||
          accountMatchKey(t.entryId, t.account) === targetKey)) ||
      (aliasLower &&
        (normalizeSourceId(t.provider) === targetSource || normalizeSourceId(t.entryId) === targetSource) &&
        (t.accountAlias?.trim().toLowerCase() === aliasLower ||
          t.account?.trim().toLowerCase() === aliasLower));
    if (!providerMatch) continue;
    const tok = turnTokenCount(t) ?? t.inputTokens ?? t.outputTokens ?? 0;
    if (tok <= 0) continue;
    byThread.set(t.threadId, (byThread.get(t.threadId) ?? 0) + tok);
  }
  if (!byThread.size) return [];
  const threadMap = threadMapArg ?? new Map(threads.map((t) => [t.threadId, t.title]));
  return [...byThread.entries()]
    .map(([threadId, tokens]) => ({ threadId, title: threadMap.get(threadId) ?? threadId, tokens }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 3);
}

/**
 * Link a subscription account to its renewal record. Only backend-authoritative anchors count:
 * the structured `gatewayAnchor` (`<provider>/<id>`) or a `[gw:<provider>/<id>]` tag in the ledger.
 * The renderer never guesses by e-mail substrings or alias names (that mis-linked unrelated renewals).
 * `alias` stays in the signature for caller compatibility but is intentionally unused.
 */
export function matchAccountRenewal({
  agent,
  email,
  renewals,
}: {
  agent: string;
  email: string;
  alias?: string | null;
  renewals: readonly RenewalItem[];
}): RenewalItem | undefined {
  if (!renewals.length) return undefined;
  const targetKey = accountMatchKey(agent, email);
  for (const r of renewals) {
    const anchors = getRenewalGatewayAnchors(r);
    const structured = r.gatewayAnchor && normalizeRenewalGatewayAnchor(r.gatewayAnchor);
    if (structured) anchors.push(structured);
    for (const anchor of anchors) {
      const slash = anchor.indexOf("/");
      if (accountMatchKey(anchor.slice(0, slash), anchor.slice(slash + 1)) === targetKey) {
        return r;
      }
    }
  }
  return undefined;
}

export function accountHealth(
  a: Pick<Account, "poolRemoved"> & Partial<Pick<Account, "needsReauth">>,
  quota?: Pick<QuotaRow, "state" | "stale"> &
    Partial<Pick<QuotaRow, "windows" | "bottleneckPct" | "effectiveState" | "authState" | "familyPools" | "servablePct" | "needsReauth" | "readAt">> & {
      lastAttemptAt?: string | null;
    },
  fallbackReadAt?: string | null,
) {
  if (a.poolRemoved) return { label: "已停用", dot: "bg-muted-foreground/60", issue: true, effectiveState: "stopped" as const };
  const effectiveState = resolveEffectiveAccountState({
    effectiveState: quota?.effectiveState,
    state: quota?.state,
    authState: quota?.authState,
    needsReauth: a.needsReauth || quota?.needsReauth,
    familyPools: quota?.familyPools,
  });
  switch (effectiveState) {
    case "stopped": return { label: "已停用", dot: "bg-muted-foreground/60", issue: true, effectiveState };
    case "needsLogin": return { label: "需重新连接", dot: "bg-destructive", issue: true, effectiveState };
    case "exhausted": return { label: "额度用尽", dot: "bg-destructive", issue: true, effectiveState };
    case "partial": {
      const poolText = formatFamilyPoolSummaryText(quota?.familyPools);
      return { label: poolText ? `部分可用 · ${poolText}` : "部分可用", dot: "bg-warn", issue: false, effectiveState };
    }
    case "ready": return { label: "可用", dot: "bg-ok", issue: false, effectiveState };
    default: {
      if (quota?.state === "cooldown") return { label: "冷却中", dot: "bg-warn", issue: false, effectiveState: "unknown" as const };
      const hasReading = quota?.servablePct != null || quota?.bottleneckPct != null || quota?.windows?.some((w) => w.remainingPct !== null);
      const age = readAgeLabel(quota?.readAt ?? (typeof quota?.lastAttemptAt === "string" ? quota.lastAttemptAt : undefined) ?? fallbackReadAt);
      const label = quota?.stale ? (age ? `额度读于 ${age}` : "读数较旧") : hasReading ? "已读取额度" : age ? `额度读于 ${age}` : "未读到额度";
      return { label, dot: "bg-muted-foreground/50", issue: false, effectiveState };
    }
  }
}

export type UnifiedAccountItem = {
  key: string;
  agent: string;
  email: string;
  displayName: string;
  gatewayAccount?: Account;
  quotaRow?: QuotaRow;
  routingRow?: RoutingAccountRow;
  isDisabled: boolean;
  canManage: boolean;
};

export type AccountPoolGroup = {
  id: string;
  displayName: string;
  isClaude: boolean;
  qSource?: QuotaSource;
  routingEngine?: GatewayRoutingResponse["agy"] | GatewayRoutingResponse["codex"];
  items: UnifiedAccountItem[];
  allItemsCount: number;
  disabledCount: number;
};

// The gateway always lists the official CLI entry, even without a current subscription.
export function isPausedClaudePlaceholder(acc: Account, src?: QuotaSource): boolean {
  return acc.renewalOwner === "claude-cli" && acc.email.toLowerCase() === "claude team"
    && src?.kind === "claude" && src.health === "paused"
    && !src.accounts.length && !src.pools.length && !src.summaryWindows?.length;
}

export function buildAccountPools({
  shownGatewayAccounts,
  quotaSources,
  quotaRows,
  routingData,
  showDisabled,
  claudeInstalled,
  focusBrand,
  channelOrder,
  hiddenChannels,
}: {
  shownGatewayAccounts: Account[];
  quotaSources: QuotaSource[];
  quotaRows: { source: string; quota: QuotaRow }[];
  routingData?: GatewayRoutingResponse;
  showDisabled: boolean;
  claudeInstalled?: boolean;
  focusBrand: string | null;
  channelOrder?: readonly string[];
  hiddenChannels?: ReadonlySet<string>;
}) {
  const poolRank = buildChannelRank(channelOrder);
  const ids = new Set<string>();
  for (const a of shownGatewayAccounts) ids.add(quotaSourceId(a.agent));
  for (const s of quotaSources) ids.add(normalizeBrandId(s.id));
  if (routingData?.agy.accounts.length) ids.add("agy");
  if (routingData?.codex.accounts.length) ids.add("codex");
  const sortedIds = [...ids].sort((x, y) => poolRank(x) - poolRank(y) || x.localeCompare(y));

  let totalActiveCount = 0;
  let totalDisabledCount = 0;
  let issueCount = 0;

  const pools: AccountPoolGroup[] = sortedIds.flatMap((poolId) => {
    if (focusBrand && poolId !== focusBrand) return [];
    if (!focusBrand && hiddenChannels?.has(poolId)) return [];
    const qSource = quotaSources.find((s) => normalizeBrandId(s.id) === poolId);
    const poolGatewayAccounts = shownGatewayAccounts.filter((a) => quotaSourceId(a.agent) === poolId);
    const poolQuotaRows = [
      ...(qSource?.accounts.map((quota) => ({ source: qSource.id, quota })) ?? []),
      ...quotaRows.filter((r) => normalizeBrandId(r.source) === poolId && !qSource?.accounts.includes(r.quota)),
    ];
    const routingEngine = poolId === "agy" ? routingData?.agy : poolId === "codex" ? routingData?.codex : undefined;
    const items: UnifiedAccountItem[] = [];
    const matchedQuotaKeys = new Set<string>();
    const matchedRoutingUsers = new Set<string>();

    for (const acc of poolGatewayAccounts) {
      const qRow = matchQuotaRow(poolGatewayAccounts, poolQuotaRows, acc);
      if (qRow) matchedQuotaKeys.add(accountMatchKey(poolId, qRow.id) + "::" + qRow.id);
      const rRow = routingEngine?.accounts.find(
        (r) => r.user.toLowerCase() === acc.email.toLowerCase() || accountMatchKey(poolId, r.user) === accountMatchKey(acc.agent, acc.email),
      );
      if (rRow) matchedRoutingUsers.add(rRow.user.toLowerCase());
      const health = accountHealth(acc, qRow);
      const isDisabled = Boolean(acc.poolRemoved || health.effectiveState === "stopped" || qRow?.state === "off");
      if (isDisabled) totalDisabledCount++;
      else if (!isPausedClaudePlaceholder(acc, qSource)) totalActiveCount++;
      if (health.issue && !acc.poolRemoved) issueCount++;
      items.push({ key: acc.agent + ":" + acc.email, agent: acc.agent, email: acc.email, displayName: acc.alias || acc.email, gatewayAccount: acc, quotaRow: qRow, routingRow: rRow, isDisabled, canManage: acc.canManage && isGatewaySource(acc.agent) });
    }
    for (const qr of qSource?.accounts ?? []) {
      const qrKey = accountMatchKey(poolId, qr.id) + "::" + qr.id;
      if (matchedQuotaKeys.has(qrKey)) continue;
      const normKey = accountMatchKey(poolId, qr.id);
      if (poolGatewayAccounts.some((a) => accountMatchKey(a.agent, a.email) === normKey)) continue;
      matchedQuotaKeys.add(qrKey);
      const rRow = routingEngine?.accounts.find((r) => r.user.toLowerCase() === qr.id.toLowerCase() || accountMatchKey(poolId, r.user) === normKey);
      if (rRow) matchedRoutingUsers.add(rRow.user.toLowerCase());
      const eff = resolveEffectiveAccountState(qr);
      const isDisabled = qr.state === "off" || eff === "stopped";
      if (isDisabled) totalDisabledCount++; else totalActiveCount++;
      if (eff === "needsLogin" || eff === "exhausted") issueCount++;
      items.push({ key: `${poolId}:q:${qr.id}`, agent: qSource?.id ?? poolId, email: qr.id, displayName: rRow?.name || qr.label || qr.id, quotaRow: qr, routingRow: rRow, isDisabled, canManage: false });
    }
    for (const rr of routingEngine?.accounts ?? []) {
      if (matchedRoutingUsers.has(rr.user.toLowerCase())) continue;
      const normKey = accountMatchKey(poolId, rr.user);
      if (poolGatewayAccounts.some((a) => accountMatchKey(a.agent, a.email) === normKey)) continue;
      const excluded = Boolean(routingData?.poolExcluded?.some((x) => normalizeBrandId(x.provider) === poolId && x.account.toLowerCase() === rr.user.toLowerCase()));
      const eff = resolveEffectiveAccountState(rr);
      const isDisabled = excluded || eff === "stopped";
      if (isDisabled) totalDisabledCount++; else totalActiveCount++;
      items.push({ key: `${poolId}:r:${rr.user}`, agent: poolId, email: rr.user, displayName: rr.name || rr.user, routingRow: rr, isDisabled, canManage: false });
    }

    const routingOrderIndex = new Map<string, number>();
    routingEngine?.accounts.forEach((r, idx) => routingOrderIndex.set(r.user.toLowerCase(), idx));
    const sortedItems = [...items].sort((a, b) => {
      if (routingEngine?.accounts.length) {
        const ia = a.routingRow ? (routingOrderIndex.get(a.routingRow.user.toLowerCase()) ?? 9999) : 9999;
        const ib = b.routingRow ? (routingOrderIndex.get(b.routingRow.user.toLowerCase()) ?? 9999) : 9999;
        if (ia !== ib) return ia - ib;
      }
      const lockDiff = Number(Boolean(b.gatewayAccount?.locked)) - Number(Boolean(a.gatewayAccount?.locked));
      if (lockDiff !== 0) return lockDiff;
      return Number(Boolean(b.gatewayAccount?.preferred)) - Number(Boolean(a.gatewayAccount?.preferred));
    });

    const disabledCount = sortedItems.filter((i) => i.isDisabled).length;
    const visibleItems = showDisabled ? sortedItems : sortedItems.filter((i) => !i.isDisabled);
    const isClaude = poolId === "claude";
    const hasLiveClaude = isClaude && Boolean((qSource && (qSource.health !== "paused" || qSource.pools.length > 0)) || claudeInstalled);
    if (visibleItems.length === 0 && !hasLiveClaude && !(showDisabled && disabledCount > 0)) return [];
    const displayName = isClaude ? "Claude Team" : qSource?.name ?? (poolId === "agy" ? "AGY" : entryLabel(poolId));
    return [{ id: poolId, displayName, isClaude, qSource, routingEngine, items: visibleItems, allItemsCount: sortedItems.length, disabledCount }];
  });

  return { pools, totalActiveCount, totalDisabledCount, issueCount };
}
