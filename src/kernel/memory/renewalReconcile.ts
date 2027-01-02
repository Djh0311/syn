import { isDeprecatedLennySource } from "../../shared/gatewayVaultProtocol";
import { isStoppedRenewal } from "../../shared/alertRules";
import { getRenewalGatewayAnchors, normalizeRenewalGatewayProvider } from "../../shared/renewalAnchors";
import { redactSecrets } from "../../shared/redaction";
import { isClaudeTeamProvider } from "../../shared/renewalOwnership";
import {
  CreateRenewalRequest,
  type ReconcileGatewayRenewalsResponse,
  type RenewalItem,
} from "../../shared/protocol";
import type { PassiveGatewayAccount } from "../gateway/gatewayService";
import { guardAccount } from "../../infra/gateway/redlineGate";
import { checkSecrets } from "../../shared/redaction";
import { RenewalStore } from "./renewals";

const PROVIDER_LABELS: Record<string, string> = {
  antigravity: "AGY",
  codex: "Codex",
  cursor: "Cursor",
  factory: "Factory",
  devin: "Devin",
  warp: "Warp",
};

export function normalizeGatewayProvider(provider: string): { canonical: string; label: string } {
  const canonical = normalizeRenewalGatewayProvider(provider);
  const label =
    PROVIDER_LABELS[canonical] ??
    (canonical ? canonical.charAt(0).toUpperCase() + canonical.slice(1) : "Gateway");
  return { canonical, label };
}

function isAllowedAccount(acc: PassiveGatewayAccount, canonicalProvider: string): boolean {
  if (!canonicalProvider || !acc.accountId.trim()) return false;
  if (isClaudeTeamProvider(acc.provider) || isClaudeTeamProvider(canonicalProvider)) return false;
  if (isDeprecatedLennySource(acc.provider) || isDeprecatedLennySource(canonicalProvider)) return false;
  try {
    guardAccount(canonicalProvider, acc.accountId, {
      provider: acc.provider,
      accountId: acc.accountId,
      plan: acc.planLabel,
    });
    return true;
  } catch {
    return false;
  }
}

function providerKeywords(canonical: string, label: string): string[] {
  if (canonical === "antigravity") return ["antigravity", "agy"];
  const kws = new Set([canonical.toLowerCase(), label.toLowerCase()]);
  return [...kws];
}

function matchesExistingRow(
  row: RenewalItem,
  ctx: {
    anchor: string;
    accountId: string;
    alias?: string;
    providerLabel: string;
    canonicalProvider: string;
    planLabel?: string;
    planTier?: string;
    activeProviderCount: number;
    aliasCount: number;
    providerAliasCount: number;
  },
): boolean {
  const explicit = getRenewalGatewayAnchors(row);
  if (explicit.length > 0) {
    return explicit.includes(ctx.anchor);
  }
  if (row.category === "域名证书" || row.category === "服务器VPS") return false;

  const rowNameLower = row.name.trim().toLowerCase();
  const accIdLower = ctx.accountId.trim().toLowerCase();
  const aliasLower = ctx.alias?.trim().toLowerCase();
  const labelLower = ctx.providerLabel.toLowerCase();
  const matchesKeyword = (kw: string) => {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, "i").test(row.name);
  };
  const providerNamed = providerKeywords(ctx.canonicalProvider, ctx.providerLabel).some(matchesKeyword);
  const otherProviderNamed = Object.entries(PROVIDER_LABELS).some(([provider, label]) =>
    provider !== ctx.canonicalProvider && providerKeywords(provider, label).some(matchesKeyword),
  );
  if (otherProviderNamed && !providerNamed) return false;

  if (rowNameLower === accIdLower || rowNameLower === `${labelLower} (${accIdLower})`) return true;
  const namedAccount = /[（(]\s*([a-z0-9@._+%-]+)\s*[)）]$/.exec(rowNameLower)?.[1];
  if (providerNamed && namedAccount) {
    if (namedAccount === accIdLower) return true;
    if (![ctx.planLabel, ctx.planTier].some(label => label?.trim().toLowerCase() === namedAccount)) return false;
  }

  const combined = `${row.name} ${row.purpose} ${row.notes}`.toLowerCase();
  if (accIdLower.length >= 4) {
    const escaped = accIdLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[^a-z0-9._+@-])${escaped}(?:$|[^a-z0-9._+@-])`).test(combined)) return true;
  }

  // A plan summary or alias does not identify a second account.
  if (isStoppedRenewal(row) || /[a-z0-9._+%-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(combined)) return false;
  if (
    aliasLower &&
    ((rowNameLower === aliasLower && ctx.aliasCount === 1) ||
      (rowNameLower === `${labelLower} · ${aliasLower}` && ctx.providerAliasCount === 1))
  ) {
    return true;
  }
  return providerNamed && ctx.activeProviderCount === 1;
}

function passesSecretCheck(row: CreateRenewalRequest): boolean {
  const fields = [
    row.category,
    row.name,
    row.purpose,
    row.cycle,
    row.costRaw,
    row.nextDueDate,
    row.method,
    row.risk,
    row.notes,
  ];
  if (fields.some((f) => !checkSecrets(f).ok)) return false;
  return checkSecrets(fields.join(" | ")).ok;
}

export function reconcileGatewayRenewals(opts: {
  store: RenewalStore;
  accounts: PassiveGatewayAccount[];
  includeFree?: boolean;
  resyncIgnored?: boolean;
  today?: Date;
}): ReconcileGatewayRenewalsResponse {
  const includeFree = opts.includeFree === true;
  const resyncIgnored = opts.resyncIgnored === true;
  const existing = opts.store.list(opts.today);
  const ignoredAnchors = opts.store.getIgnoredGatewayAnchors();

  type NormalizedEntry = {
    acc: PassiveGatewayAccount;
    canonical: string;
    label: string;
    accountId: string;
    alias?: string;
    anchor: string;
  };

  const eligible: NormalizedEntry[] = [];
  const activeAnchorsByProvider = new Map<string, Set<string>>();
  const aliasCounts = new Map<string, number>();
  const providerAliasCounts = new Map<string, number>();
  const seenInBatch = new Set<string>();

  let scannedAccounts = 0;
  let matchedCount = 0;
  let skippedFree = 0;
  let skippedDisabled = 0;
  let skippedIgnored = 0;
  const warnings: string[] = [];

  for (const acc of opts.accounts) {
    const { canonical, label } = normalizeGatewayProvider(acc.provider);
    if (!isAllowedAccount(acc, canonical)) continue;

    const accountId = acc.accountId.trim();
    const anchor = `${canonical}/${accountId.toLowerCase()}`;
    if (seenInBatch.has(anchor)) continue;
    seenInBatch.add(anchor);

    scannedAccounts++;

    if (acc.poolRemoved === true || acc.state === "off") {
      skippedDisabled++;
      continue;
    }
    if (!includeFree && acc.planTier === "free") {
      skippedFree++;
      continue;
    }

    let set = activeAnchorsByProvider.get(canonical);
    if (!set) {
      set = new Set<string>();
      activeAnchorsByProvider.set(canonical, set);
    }
    set.add(anchor);

    const alias = acc.alias?.trim() || undefined;
    if (alias) {
      const key = alias.toLowerCase();
      const providerKey = canonical + "/" + key;
      aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1);
      providerAliasCounts.set(providerKey, (providerAliasCounts.get(providerKey) ?? 0) + 1);
    }
    eligible.push({ acc, canonical, label, accountId, alias, anchor });
  }

  const creates: CreateRenewalRequest[] = [];
  const recreatedIgnoredAnchors: string[] = [];

  for (const item of eligible) {
    if (!resyncIgnored && ignoredAnchors.has(item.anchor)) {
      skippedIgnored++;
      continue;
    }

    const activeProviderCount = activeAnchorsByProvider.get(item.canonical)?.size ?? 0;
    const aliasKey = item.alias?.toLowerCase() ?? "";
    const isMatched = existing.items.some((row) =>
      matchesExistingRow(row, {
        anchor: item.anchor,
        accountId: item.accountId,
        alias: item.alias,
        providerLabel: item.label,
        canonicalProvider: item.canonical,
        planLabel: item.acc.planLabel,
        planTier: item.acc.planTier,
        activeProviderCount,
        aliasCount: aliasCounts.get(aliasKey) ?? 0,
        providerAliasCount: providerAliasCounts.get(item.canonical + "/" + aliasKey) ?? 0,
      }),
    );
    if (isMatched) {
      matchedCount++;
      continue;
    }

    const planLabel = item.acc.planLabel?.trim() || undefined;
    const monthlyResetHint = item.acc.monthlyResetHint?.trim() || undefined;
    const name =
      item.alias && item.alias.toLowerCase() !== item.accountId.toLowerCase()
        ? `${item.label} · ${item.alias} (${item.accountId})`
        : `${item.label} (${item.accountId})`;
    const purpose = `账号网关池${planLabel ? ` · ${planLabel}` : ""}`;
    const notes =
      `[待确认 · 网关同步]` +
      (planLabel ? ` 套餐：${planLabel}` : "") +
      (monthlyResetHint ? ` · 参考重置日 ${monthlyResetHint}` : "") +
      ` [gw:${item.anchor}]`;

    const candidateRaw: CreateRenewalRequest = {
      category: "AI订阅额度",
      name,
      purpose,
      cycle: "待确认",
      costRaw: "待补",
      nextDueDate: "待补",
      method: "手动续费",
      risk: "P1",
      notes,
    };

    const parsed = CreateRenewalRequest.safeParse(candidateRaw);
    if (!parsed.success) {
      const safeId = redactSecrets(item.accountId);
      warnings.push(
        `跳过账号 ${item.label} (${safeId !== item.accountId ? safeId : "***"})：字段格式校验未通过`,
      );
      continue;
    }
    if (!passesSecretCheck(parsed.data)) {
      const safeId = redactSecrets(item.accountId);
      warnings.push(
        `跳过账号 ${item.label} (${safeId !== item.accountId ? safeId : "***"})：触发安全与脱敏规则拦截`,
      );
      continue;
    }

    creates.push(parsed.data);
    if (resyncIgnored && ignoredAnchors.has(item.anchor)) {
      recreatedIgnoredAnchors.push(item.anchor);
    }
  }

  let payload = opts.store.syncBatch(creates, [], "从网关账号对账生成待确认续费行");
  if (recreatedIgnoredAnchors.length > 0) {
    const cleared = opts.store.clearIgnoredGatewayAnchors(recreatedIgnoredAnchors);
    payload = { ...cleared, ...(payload.kbSync && !cleared.kbSync ? { kbSync: payload.kbSync } : {}) };
  }
  if (opts.today) {
    const evaluated = opts.store.list(opts.today);
    payload = { ...evaluated, ...(payload.kbSync ? { kbSync: payload.kbSync } : {}) };
  }

  return {
    ...payload,
    reconcile: {
      scannedAccounts,
      createdCount: creates.length,
      matchedCount,
      skippedFree,
      skippedDisabled,
      skippedIgnored,
      createdNames: creates.map((c) => c.name),
      warnings,
    },
  };
}

export interface GatewayRenewalLookupAccount {
  provider: string;
  accountId: string;
  alias?: string;
  planLabel?: string;
  planTier?: string;
  poolRemoved?: boolean;
  state?: string;
}

export interface GatewayRenewalLookupResult {
  subscriptionExpiresAt: string | null;
  subscriptionExpiryStatus: "known" | "unknown" | "ambiguous";
  renewalName: string | null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Strictly read-only attribution matching gateway accounts against existing rows in
 * `续费与成本台账.md`. Never writes or mutates the renewal ledger, never guesses
 * Claude Team or unverified annual expiries, and reports ambiguous/multi-account
 * collisions as unknown/ambiguous with `subscriptionExpiresAt: null`.
 */
export function matchGatewayAccountsToRenewals(
  accounts: readonly GatewayRenewalLookupAccount[],
  renewalItems: readonly RenewalItem[],
): Map<string, GatewayRenewalLookupResult> {
  const results = new Map<string, GatewayRenewalLookupResult>();
  if (!accounts.length) return results;

  type Normalized = {
    acc: GatewayRenewalLookupAccount;
    canonical: string;
    label: string;
    accountId: string;
    alias?: string;
    anchor: string;
  };

  const normalized: Normalized[] = [];
  const activeAnchorsByProvider = new Map<string, Set<string>>();
  const aliasCounts = new Map<string, number>();
  const providerAliasCounts = new Map<string, number>();
  const seen = new Set<string>();

  for (const acc of accounts) {
    const { canonical, label } = normalizeGatewayProvider(acc.provider);
    const accountId = acc.accountId.trim();
    if (!canonical || !accountId) continue;
    const anchor = `${canonical}/${accountId.toLowerCase()}`;
    if (seen.has(anchor)) continue;
    seen.add(anchor);

    if (
      !isAllowedAccount(
        {
          provider: acc.provider,
          accountId,
          alias: acc.alias,
          planLabel: acc.planLabel,
          planTier: acc.planTier as PassiveGatewayAccount["planTier"],
          poolRemoved: acc.poolRemoved,
          state: acc.state,
        },
        canonical,
      )
    ) {
      results.set(anchor, { subscriptionExpiresAt: null, subscriptionExpiryStatus: "unknown", renewalName: null });
      continue;
    }

    if (acc.poolRemoved !== true && acc.state !== "off") {
      let set = activeAnchorsByProvider.get(canonical);
      if (!set) {
        set = new Set<string>();
        activeAnchorsByProvider.set(canonical, set);
      }
      set.add(anchor);
    }

    const alias = acc.alias?.trim() || undefined;
    if (alias && alias.toLowerCase() !== accountId.toLowerCase()) {
      const key = alias.toLowerCase();
      const providerKey = `${canonical}/${key}`;
      aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1);
      providerAliasCounts.set(providerKey, (providerAliasCounts.get(providerKey) ?? 0) + 1);
    }
    normalized.push({ acc, canonical, label, accountId, alias, anchor });
  }

  const matchedByAnchor = new Map<string, RenewalItem[]>();
  const anchorsByRowId = new Map<string, Set<string>>();

  for (const item of normalized) {
    const activeProviderCount = activeAnchorsByProvider.get(item.canonical)?.size ?? 0;
    const aliasKey = item.alias?.toLowerCase() ?? "";
    const matched = renewalItems.filter((row) =>
      matchesExistingRow(row, {
        anchor: item.anchor,
        accountId: item.accountId,
        alias: item.alias,
        providerLabel: item.label,
        canonicalProvider: item.canonical,
        planLabel: item.acc.planLabel,
        planTier: item.acc.planTier,
        activeProviderCount,
        aliasCount: aliasKey ? (aliasCounts.get(aliasKey) ?? 0) : 0,
        providerAliasCount: aliasKey ? (providerAliasCounts.get(`${item.canonical}/${aliasKey}`) ?? 0) : 0,
      }),
    );
    matchedByAnchor.set(item.anchor, matched);
    for (const row of matched) {
      let owners = anchorsByRowId.get(row.id);
      if (!owners) {
        owners = new Set<string>();
        anchorsByRowId.set(row.id, owners);
      }
      owners.add(item.anchor);
    }
  }

  for (const item of normalized) {
    const matched = matchedByAnchor.get(item.anchor) ?? [];
    if (matched.length === 0) {
      results.set(item.anchor, { subscriptionExpiresAt: null, subscriptionExpiryStatus: "unknown", renewalName: null });
      continue;
    }
    if (matched.length > 1) {
      results.set(item.anchor, { subscriptionExpiresAt: null, subscriptionExpiryStatus: "ambiguous", renewalName: null });
      continue;
    }
    const row = matched[0]!;
    const sharedBy = anchorsByRowId.get(row.id)?.size ?? 0;
    if (sharedBy > 1) {
      results.set(item.anchor, { subscriptionExpiresAt: null, subscriptionExpiryStatus: "ambiguous", renewalName: null });
      continue;
    }
    const due = row.nextDueDate.trim();
    const hasReliableDate =
      ISO_DATE_RE.test(due) &&
      !isStoppedRenewal(row) &&
      row.pendingConfirm !== true &&
      row.cycle.trim() !== "待确认";
    results.set(item.anchor, {
      subscriptionExpiresAt: hasReliableDate ? due : null,
      subscriptionExpiryStatus: hasReliableDate ? "known" : "unknown",
      renewalName: row.name.trim() || null,
    });
  }

  return results;
}
