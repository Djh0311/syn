import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Row } from "../infra/gateway/storage";
import {
  normalizeDevinPlanTier,
  parseDevinAuthStatusOutput,
  type DevinAuthStatus,
  type DevinPlanTierKind,
} from "../shared/devinAuthParser";
import { accountKey, type AccountVault } from "./accountVault";
import { prepareManagedDevinHome } from "./devinNativeHome";
import type { QuotaCache, QuotaEntry } from "./quotaCache";

const execFileAsync = promisify(execFile);

export { parseDevinAuthStatusOutput, normalizeDevinPlanTier, type DevinAuthStatus, type DevinPlanTierKind };

export interface DevinObservedPlan {
  accountId?: string;
  email?: string;
  tier?: string | null;
  noPaidSubscription?: boolean;
  observedAt?: string;
  windows?: QuotaEntry["windows"];
}

export interface ReconciledDevinPlan {
  accountId: string;
  email?: string;
  plan?: string;
  tier: DevinPlanTierKind;
  observedAt: string;
  matchedIdentity: boolean;
  overridden: boolean;
  windows: QuotaEntry["windows"];
}

function baseDevinIdentity(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  const sep = trimmed.indexOf(" · ");
  return sep > 0 ? trimmed.slice(0, sep).trim() : trimmed;
}

export function devinIdentityMatches(accountId: string, observed: Pick<DevinObservedPlan, "accountId" | "email">): boolean {
  const target = accountId.trim().toLowerCase();
  if (!target) return false;
  const targetBase = baseDevinIdentity(target);
  const obsId = observed.accountId?.trim().toLowerCase();
  const obsEmail = observed.email?.trim().toLowerCase();
  if (!obsId && !obsEmail) return true;
  if (obsEmail) {
    if (obsEmail === target || targetBase === obsEmail) return true;
    // If target carries an email identity and official CLI reports a different email, refuse to misattribute.
    if (targetBase.includes("@")) return false;
  }
  if (obsId && (obsId === target || (!obsId.includes(" · ") && targetBase === obsId))) return true;
  return false;
}

export function resolveDevinObservedPlanLabel(
  input: Pick<DevinObservedPlan, "tier" | "noPaidSubscription">,
): string | undefined {
  return normalizeDevinPlanTier(input.tier, { noPaidSubscription: input.noPaidSubscription })?.planLabel;
}

export function reconcileDevinAccountPlan(input: {
  accountId: string;
  existingPlan?: string;
  existingWindows?: QuotaEntry["windows"];
  observed: DevinObservedPlan;
}): ReconciledDevinPlan {
  const observedAt = input.observed.observedAt ?? new Date().toISOString();
  const matchedIdentity = devinIdentityMatches(input.accountId, input.observed);
  const existingNorm = normalizeDevinPlanTier(input.existingPlan);
  if (!matchedIdentity) {
    return {
      accountId: input.accountId,
      ...(input.observed.email ? { email: input.observed.email } : {}),
      ...(input.existingPlan ? { plan: input.existingPlan } : {}),
      tier: existingNorm?.tier ?? "unknown",
      observedAt,
      matchedIdentity: false,
      overridden: false,
      windows: input.existingWindows ?? [],
    };
  }

  const observedNorm = normalizeDevinPlanTier(input.observed.tier, {
    noPaidSubscription: input.observed.noPaidSubscription,
  });
  if (!observedNorm) {
    return {
      accountId: input.accountId,
      ...(input.observed.email ? { email: input.observed.email } : {}),
      ...(input.existingPlan ? { plan: input.existingPlan } : {}),
      tier: existingNorm?.tier ?? "unknown",
      observedAt,
      matchedIdentity: true,
      overridden: false,
      windows: input.observed.windows ?? input.existingWindows ?? [],
    };
  }

  const tierChanged = existingNorm?.tier !== observedNorm.tier;
  const overridden = input.existingPlan !== observedNorm.planLabel;
  // When an account is confirmed to have changed tier (e.g. static Max -> live Free)
  // and no fresh windows came with the probe, do not carry stale paid windows forward.
  const windows =
    input.observed.windows !== undefined
      ? input.observed.windows
      : tierChanged
        ? []
        : (input.existingWindows ?? []);

  return {
    accountId: input.accountId,
    ...(input.observed.email ? { email: input.observed.email } : {}),
    plan: observedNorm.planLabel,
    tier: observedNorm.tier,
    observedAt,
    matchedIdentity: true,
    overridden,
    windows,
  };
}

export function buildDevinReconciledQuotaEntry(input: {
  accountId: string;
  observed: DevinObservedPlan;
  current?: QuotaEntry;
}): QuotaEntry | null {
  const reconciled = reconcileDevinAccountPlan({
    accountId: input.accountId,
    existingPlan: input.current?.plan,
    existingWindows: input.current?.windows,
    observed: input.observed,
  });
  if (!reconciled.matchedIdentity || !reconciled.plan) return null;
  return {
    provider: "devin",
    accountId: input.accountId,
    readAt: reconciled.observedAt,
    lastAttemptAt: reconciled.observedAt,
    plan: reconciled.plan,
    windows: reconciled.windows,
    ...(input.current?.models !== undefined ? { models: input.current.models } : {}),
    ...(input.current?.resetCards !== undefined ? { resetCards: input.current.resetCards } : {}),
    ...(reconciled.windows.length ? { authState: "ok" as const, needsReauth: false } : {}),
  };
}

export function shouldOverrideDevinQuotaPlan(current: QuotaEntry | undefined, next: QuotaEntry): boolean {
  if (next.provider !== "devin" || !next.plan) return false;
  if (!current) return true;
  const curNorm = normalizeDevinPlanTier(current.plan);
  const nextNorm = normalizeDevinPlanTier(next.plan);
  if (!nextNorm) return false;
  if (!curNorm) return true;
  return curNorm.tier !== nextNorm.tier || current.plan !== nextNorm.planLabel;
}

export function mergeQuotaCacheRow(prior: Row | undefined, quota: QuotaEntry, owned: boolean): Row {
  let effectivePlan = quota.plan ?? prior?.plan;
  let effectiveSubType = prior?.subscriptionType;
  let effectiveWindows = quota.windows;
  if (quota.provider === "devin" && quota.plan) {
    const reconciled = reconcileDevinAccountPlan({
      accountId: prior?.user ?? quota.accountId ?? "",
      existingPlan: typeof prior?.plan === "string" ? prior.plan : undefined,
      existingWindows: Array.isArray(prior?.windows) ? (prior.windows as QuotaEntry["windows"]) : undefined,
      observed: {
        accountId: quota.accountId ?? undefined,
        tier: quota.plan,
        observedAt: quota.readAt,
        windows: quota.windows,
      },
    });
    if (reconciled.matchedIdentity && reconciled.plan) {
      effectivePlan = reconciled.plan;
      effectiveSubType = reconciled.plan;
      effectiveWindows = reconciled.windows;
    }
  }
  return {
    ...prior,
    agent: quota.provider,
    user: prior?.user ?? quota.accountId,
    readAt: quota.readAt,
    windows: effectiveWindows,
    resets: owned ? quota.resetCards : (quota.resetCards ?? prior?.resets),
    plan: effectivePlan,
    ...(effectiveSubType !== undefined ? { subscriptionType: effectiveSubType } : {}),
    models: quota.models ?? prior?.models,
    ...(quota.authState !== undefined ? { authState: quota.authState } : {}),
    ...(quota.lastErrorCode !== undefined ? { lastErrorCode: quota.lastErrorCode } : {}),
    ...(quota.lastAttemptAt !== undefined ? { lastAttemptAt: quota.lastAttemptAt } : {}),
    ...(quota.lastError !== undefined ? { lastError: quota.lastError } : {}),
    ...(quota.needsReauth === true
      ? { needsReauth: true, needsLogin: true }
      : quota.authState === "ok"
        ? { needsReauth: false }
        : {}),
  };
}

export function syncDevinVaultPlanIfChanged(vault: AccountVault, entries: readonly QuotaEntry[]): boolean {
  let changed = false;
  const devinVaultRows = new Map(
    vault
      .list()
      .filter((a) => a.provider === "devin")
      .map((a) => [a.accountId.toLowerCase(), a]),
  );
  for (const entry of entries) {
    if (entry.provider !== "devin" || !entry.accountId || !entry.plan) continue;
    const row = devinVaultRows.get(entry.accountId.toLowerCase());
    if (!row) continue;
    const norm = normalizeDevinPlanTier(entry.plan);
    const nextPlan = norm?.planLabel ?? entry.plan;
    if (row.plan === nextPlan && row.subscriptionType === nextPlan) continue;
    try {
      vault.patch("devin", row.accountId, { plan: nextPlan, subscriptionType: nextPlan });
      changed = true;
    } catch (err) {
      console.warn(
        "[devinTierReconcile] 跳过同步 Devin Vault 套餐元数据:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return changed;
}

export function applyDevinObservedAuthToGateway(opts: {
  engine: { quotaCache: QuotaCache; vault: AccountVault; invalidate(): void };
  accountId: string;
  observed: DevinObservedPlan;
}): { updated: boolean; plan?: string; quotaRevision?: number } {
  const current = opts.engine.quotaCache
    .read()
    .entries.find((e) => e.provider === "devin" && e.accountId?.toLowerCase() === opts.accountId.toLowerCase());
  const entry = buildDevinReconciledQuotaEntry({
    accountId: opts.accountId,
    observed: opts.observed,
    current,
  });
  if (!entry) return { updated: false };
  const { state, wrote } = opts.engine.quotaCache.updateWithChanges([entry]);
  const targetKey = accountKey("devin", entry.accountId ?? "");
  const accepted = state.entries.find(
    (e) => e.provider === "devin" && e.accountId && accountKey(e.provider, e.accountId) === targetKey,
  );
  const staleRejected = wrote.size === 0 && Boolean(accepted && accepted.readAt > entry.readAt);
  const vaultChanged =
    !staleRejected && accepted ? syncDevinVaultPlanIfChanged(opts.engine.vault, [accepted]) : false;
  if (wrote.size > 0 || vaultChanged) {
    opts.engine.invalidate();
  }
  return {
    updated: wrote.size > 0 || vaultChanged,
    plan: accepted?.plan ?? entry.plan,
    quotaRevision: state.revision,
  };
}

export interface ProbeDevinAccountTierOptions {
  dataDir: string;
  configHome: string;
  engine: { quotaCache: QuotaCache; vault: AccountVault; invalidate(): void };
  accountId: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  execFileImpl?: (
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
  ) => Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>;
}

export async function probeAndReconcileDevinAccountTier(
  opts: ProbeDevinAccountTierOptions,
): Promise<{ ok: boolean; updated: boolean; plan?: string; email?: string; quotaRevision?: number }> {
  const accountId = opts.accountId.trim();
  if (!accountId) return { ok: false, updated: false };
  let prepared: ReturnType<typeof prepareManagedDevinHome>;
  try {
    prepared = prepareManagedDevinHome({
      dataDir: opts.dataDir,
      configHome: opts.configHome,
      vault: opts.engine.vault,
      accountId,
    });
  } catch {
    return { ok: false, updated: false };
  }
  const command =
    opts.command?.trim() || opts.env?.SYN_DEVIN_BIN?.trim() || process.env.SYN_DEVIN_BIN?.trim() || "devin";
  const timeoutMs = opts.timeoutMs ?? 4000;
  const runExec =
    opts.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
  const observedAt = new Date().toISOString();
  try {
    const { stdout } = await runExec(command, ["auth", "status", "--process-model", "in-process"], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
      env: {
        ...(opts.env ?? process.env),
        XDG_DATA_HOME: prepared.xdgDataHome,
        XDG_CONFIG_HOME: prepared.xdgConfigHome,
      },
    });
    if (opts.signal?.aborted) return { ok: false, updated: false };
    const parsed = parseDevinAuthStatusOutput(String(stdout ?? ""), observedAt);
    if (!parsed.loggedIn || !parsed.tier) {
      return { ok: false, updated: false, ...(parsed.email ? { email: parsed.email } : {}) };
    }
    const applied = applyDevinObservedAuthToGateway({
      engine: opts.engine,
      accountId: prepared.accountId,
      observed: {
        ...(parsed.email ? { email: parsed.email } : { accountId: prepared.accountId }),
        tier: parsed.tier,
        observedAt: parsed.observedAt ?? observedAt,
      },
    });
    return {
      ok: true,
      updated: applied.updated,
      ...(applied.plan ? { plan: applied.plan } : {}),
      ...(parsed.email ? { email: parsed.email } : {}),
      ...(applied.quotaRevision !== undefined ? { quotaRevision: applied.quotaRevision } : {}),
    };
  } catch {
    return { ok: false, updated: false };
  }
}
