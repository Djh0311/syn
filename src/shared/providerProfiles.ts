import { normalizeBrandId, type KnownCanonicalBrandId } from "./brandCatalog";

/**
 * Single source of truth for OAuth protocol constants, freshness budgets,
 * and single-machine / non-rotating official client ownership policies.
 * Pure data + pure functions only (no node:fs).
 */
export const AGY_OAUTH_SCOPES: readonly string[] = Object.freeze([
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
]);

export const AGY_OAUTH_SCOPE_STRING = AGY_OAUTH_SCOPES.join(" ");

export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_OAUTH_SCOPE_STRING = "openid profile email offline_access";

/** Freshness budget for native providers (AGY / Codex / Claude): 45 minutes. */
export const NATIVE_QUOTA_STALE_MS = 45 * 60_000;

/** Freshness budget for plugin providers (Cursor / Factory / Devin / Warp): 75 minutes. */
export const PLUGIN_QUOTA_STALE_MS = 75 * 60_000;

/**
 * Official clients whose refresh tokens are single-use / non-rotatable across
 * concurrent clients on the same machine (`cursor`, `warp`).
 * Local discovery MUST classify these as external/single-machine resident
 * instead of seizing `"syn-gateway"` ownership and fighting the official client.
 */
export const NON_ROTATING_EXTERNAL_CLIENTS = ["cursor", "warp"] as const;
export type NonRotatingExternalClient = (typeof NON_ROTATING_EXTERNAL_CLIENTS)[number];

export const SINGLE_MACHINE_RESIDENT_PROVIDERS = ["cursor", "warp"] as const;
export type SingleMachineResidentProvider = (typeof SINGLE_MACHINE_RESIDENT_PROVIDERS)[number];

export type ProviderKind = "native" | "plugin" | "local_cli";

export interface ProviderProfile {
  readonly id: KnownCanonicalBrandId;
  readonly kind: ProviderKind;
  readonly freshnessBudgetMs: number;
  readonly nonRotatingOfficialClient: boolean;
  readonly singleMachineResident: boolean;
  readonly oauthScopes?: readonly string[];
  readonly pluginPackageName?: string;
}

export const PROVIDER_PROFILES: Readonly<Record<KnownCanonicalBrandId, ProviderProfile>> = Object.freeze({
  agy: Object.freeze({
    id: "agy",
    kind: "native",
    freshnessBudgetMs: NATIVE_QUOTA_STALE_MS,
    nonRotatingOfficialClient: false,
    singleMachineResident: false,
    oauthScopes: AGY_OAUTH_SCOPES,
  }),
  codex: Object.freeze({
    id: "codex",
    kind: "native",
    freshnessBudgetMs: NATIVE_QUOTA_STALE_MS,
    nonRotatingOfficialClient: false,
    singleMachineResident: false,
    oauthScopes: CODEX_OAUTH_SCOPE_STRING.split(" "),
  }),
  claude: Object.freeze({
    id: "claude",
    kind: "local_cli",
    freshnessBudgetMs: NATIVE_QUOTA_STALE_MS,
    nonRotatingOfficialClient: true,
    singleMachineResident: true,
  }),
  cursor: Object.freeze({
    id: "cursor",
    kind: "plugin",
    freshnessBudgetMs: PLUGIN_QUOTA_STALE_MS,
    nonRotatingOfficialClient: true,
    singleMachineResident: true,
  }),
  factory: Object.freeze({
    id: "factory",
    kind: "plugin",
    freshnessBudgetMs: PLUGIN_QUOTA_STALE_MS,
    nonRotatingOfficialClient: false,
    singleMachineResident: false,
    pluginPackageName: "opencode-factory-pools",
  }),
  devin: Object.freeze({
    id: "devin",
    kind: "plugin",
    freshnessBudgetMs: PLUGIN_QUOTA_STALE_MS,
    nonRotatingOfficialClient: false,
    singleMachineResident: false,
    pluginPackageName: "opencode-devin-guard",
  }),
  warp: Object.freeze({
    id: "warp",
    kind: "plugin",
    freshnessBudgetMs: PLUGIN_QUOTA_STALE_MS,
    nonRotatingOfficialClient: true,
    singleMachineResident: true,
    pluginPackageName: "opencode-warp-oz",
  }),
});

export function getProviderProfile(providerOrSource: string | null | undefined): ProviderProfile | undefined {
  const brand = normalizeBrandId(providerOrSource);
  return Object.hasOwn(PROVIDER_PROFILES, brand)
    ? PROVIDER_PROFILES[brand as KnownCanonicalBrandId]
    : undefined;
}

export function getProviderFreshnessBudgetMs(providerOrSource?: string | null): number {
  const profile = getProviderProfile(providerOrSource);
  if (profile) return profile.freshnessBudgetMs;
  const raw = typeof providerOrSource === "string" ? providerOrSource.trim().toLowerCase() : "";
  if (raw.startsWith("plugin:")) return PLUGIN_QUOTA_STALE_MS;
  return NATIVE_QUOTA_STALE_MS;
}

export function isQuotaTimestampStale(
  readAt: string | null | undefined,
  providerOrSource?: string | null,
  now = Date.now(),
): boolean {
  if (!readAt) return false;
  const ts = Date.parse(readAt);
  if (!Number.isFinite(ts)) return false;
  return now - ts > getProviderFreshnessBudgetMs(providerOrSource);
}

export function isNonRotatingExternalClient(providerOrSource?: string | null): boolean {
  return getProviderProfile(providerOrSource)?.nonRotatingOfficialClient ?? false;
}

export function isSingleMachineResidentProvider(providerOrSource?: string | null): boolean {
  return getProviderProfile(providerOrSource)?.singleMachineResident ?? false;
}
