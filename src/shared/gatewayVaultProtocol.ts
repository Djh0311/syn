import { z } from "zod";
import { AGY_CODEX_STRATEGIES, LENNY_AFFINITIES, LENNY_STRATEGIES } from "./contracts/ssot";
import { containsSyncCredential, isSensitiveKey } from "./redaction";
import { FORBIDDEN_OAUTH_QUERY_KEY_RE } from "./urlPolicy";

export const LENNY_SOURCES = ["cursor", "factory", "devin", "warp"] as const;
/** Retired legacy sources: hidden/ignored on read, never physically deleted from user disk. */
export const DEPRECATED_LENNY_SOURCES = ["grok", "chatgpt-web"] as const;
export function isDeprecatedLennySource(value: unknown): boolean {
  return typeof value === "string" && (DEPRECATED_LENNY_SOURCES as readonly string[]).includes(value.toLowerCase().replace(/^plugin:/, ""));
}
export const CORE_NATIVE_PROVIDERS = ["codex", "antigravity"] as const;
export type CoreNativeProviderId = (typeof CORE_NATIVE_PROVIDERS)[number];
export function isCoreNativeProvider(provider: string): provider is CoreNativeProviderId {
  return (CORE_NATIVE_PROVIDERS as readonly string[]).includes(provider.toLowerCase());
}
export const NATIVE_RENEWABLE_PROVIDERS = ["codex", "antigravity", "devin", "factory", "cursor"] as const;
export const SYN_NATIVE_PROVIDER_IDS = NATIVE_RENEWABLE_PROVIDERS;
/** Only Warp remains on a third-party OpenCode plugin; Devin, Factory, and Cursor are natively managed in Syn. */
export const LEGACY_PLUGIN_SOURCES = ["warp"] as const;
export function isLegacyPluginSource(value: unknown): value is (typeof LEGACY_PLUGIN_SOURCES)[number] {
  return typeof value === "string" && (LEGACY_PLUGIN_SOURCES as readonly string[]).includes(value.toLowerCase().replace(/^plugin:/, ""));
}
export const SYN_RENEWABLE_PROVIDERS = ["cursor", "factory", "devin", "warp", "codex", "antigravity"] as const;
const publicId = z.string().min(1).max(300);
const publicText = publicId.refine(s => !containsSyncCredential(s));
export const GatewayNativeIdentity = z.strictObject({ provider: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
  accountId: z.string().regex(/^[a-z0-9@._+ ·-]{1,240}$/i).pipe(publicText) });
export const GatewayNativeAccount = GatewayNativeIdentity.extend({
  alias: publicText.optional(), preferred: z.boolean().optional(), locked: z.boolean().optional(), on: z.boolean().optional(),
  held: z.boolean().optional(), plan: publicText.optional(), subscriptionType: publicText.optional(),
});
export const GatewayCutoverPhase = z.enum(["staged", "migrated", "auth-restored"]);
export const GatewayNativeAccounts = z.object({ accounts: GatewayNativeAccount.extend({
  storage: z.enum(["vault", "magpie"]), renewalOwner: z.enum(["syn-gateway", "magpie", "claude-cli", "external"]).nullable(),
  poolRemoved: z.boolean().optional(), first: z.boolean().optional(), project: publicText.optional(), models: publicText.array().optional(),
  routingId: publicText.optional(), routingHome: publicText.optional(), cutoverPhase: GatewayCutoverPhase.optional(),
  nativeRefresh: z.boolean().optional(), needsReauth: z.boolean().optional(), renewalNote: publicText.optional(),
}).array() });
export const GatewayMigrationRequest = GatewayNativeIdentity.extend({
  disableInMagpie: z.boolean().optional(), dryRun: z.boolean().optional(), magpieStopped: z.boolean().optional(),
}).refine(input => input.dryRun === true || input.magpieStopped === true, {
  message: "请先停 Magpie 再迁移", path: ["magpieStopped"],
});
export const GatewayMigrationRollbackRequest = GatewayNativeIdentity.extend({ magpieStopped: z.boolean().optional() });
export const GatewayMigrationVerifyResponse = GatewayNativeIdentity.extend({ ok: z.literal(true) }).strip();
export const GatewayMigrationResponse = GatewayNativeIdentity.extend({ renewalOwner: z.literal("syn-gateway"), magpieDisabled: z.boolean(), dryRun: z.boolean() }).strip();
export const GatewayMigrationRollbackResponse = GatewayNativeIdentity.extend({ renewalOwner: z.enum(["magpie", "external", "claude-cli"]), ok: z.literal(true) }).strip();
export const GatewayVaultStatus = z.object({ backend: publicId, accountCount: z.int().nonnegative(), synOwnedCount: z.int().nonnegative(), activeLeaseCount: z.int().nonnegative(), quotaRevision: z.int().nonnegative() });
export const GatewayLeaseRequest = z.strictObject({ provider: z.string(), accountId: z.string(), requester: publicText, ttlSec: z.int().min(1).max(86400).optional() });
const leaseMetadata = GatewayNativeIdentity.extend({ leaseId: z.uuid(), requester: publicText, ttlSec: z.int().min(1).max(86400),
  renewable: z.literal(false), expiresAt: z.int().positive(), project: publicText.optional() });
export const GatewayLeasesResponse = z.object({ leases: leaseMetadata.strip().array() });
// A fixed, flat allowlist: never spread an auth handle into this response.
export const GatewayLeaseIssueResponse = leaseMetadata.extend({ access: z.string().min(1),
  idToken: z.string().min(1).optional(), chatgptAccountId: publicText.optional(), lastRefresh: z.iso.datetime().optional(),
  expiryTimestamp: z.int().positive().optional(), // Codex/Antigravity access expiry in Unix seconds, not the expiresAt lease deadline in ms
}).strip();
export type GatewayLeaseIssueResponse = z.infer<typeof GatewayLeaseIssueResponse>;

const safeLocalPath = z.string().min(1).max(1024).refine(s => !containsSyncCredential(s));
export const GatewayAgyPrepareHomeRequest = z.strictObject({
  provider: z.literal("antigravity"),
  accountId: GatewayNativeIdentity.shape.accountId,
  homeDir: safeLocalPath.optional(),
  runHomeDir: safeLocalPath.optional(),
  requester: publicText.optional(),
});
// Strictly token-free response: neither refresh_token nor access_token ever crosses HTTP.
export const GatewayAgyPrepareHomeResponse = z.object({
  ok: z.literal(true),
  provider: z.literal("antigravity"),
  accountId: GatewayNativeIdentity.shape.accountId,
  mode: z.literal("native-refresh"),
  homeDir: safeLocalPath,
  authEpoch: z.int().positive(),
  grantFingerprint: z.string().regex(/^[0-9a-f]{32}$/),
  expiryTimestamp: z.int().nonnegative(),
  project: publicText,
}).strip();
export type GatewayAgyPrepareHomeResponse = z.infer<typeof GatewayAgyPrepareHomeResponse>;

export const GatewayAgySyncAccessRequest = z.strictObject({
  provider: z.literal("antigravity"),
  accountId: GatewayNativeIdentity.shape.accountId,
  authEpoch: z.int().positive(),
  grantFingerprint: z.string().regex(/^[0-9a-f]{32}$/),
  access: z.string().min(1).max(8192),
  expiryTimestamp: z.int().positive(),
});
export const GatewayAgySyncAccessResponse = z.object({
  ok: z.literal(true),
  authEpoch: z.int().positive(),
  updated: z.boolean(),
}).strip();

const alias = z.string().regex(/^[a-p]{64}$/);
const selectors = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,60}$/), z.array(alias));
const stripDeprecatedSourcesMap = (raw: unknown) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !isDeprecatedLennySource(k)));
};
const stripDeprecatedSelectorOverrides = (raw: unknown) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const row = raw as Record<string, unknown>;
  return {
    ...row,
    ...(row.order !== undefined ? { order: stripDeprecatedSourcesMap(row.order) } : {}),
    ...(row.excluded !== undefined ? { excluded: stripDeprecatedSourcesMap(row.excluded) } : {}),
  };
};
const stripDeprecatedOfferRows = (raw: unknown) => {
  if (!Array.isArray(raw)) return raw;
  return raw.filter((item) => !(item && typeof item === "object" && isDeprecatedLennySource((item as { provider?: unknown }).provider)));
};
const common = {
  exportedAt: z.iso.datetime(), routingStrategies: z.partialRecord(z.enum(["agy", "codex", "lenny"]), z.enum(LENNY_STRATEGIES)),
  affinities: z.strictObject({ lenny: z.enum(LENNY_AFFINITIES) }),
  accountOrders: z.partialRecord(z.enum(["agy", "codex"]), z.array(alias)),
  disabledModels: z.preprocess(stripDeprecatedSourcesMap, z.partialRecord(z.enum(LENNY_SOURCES), z.array(z.string()))),
  catalogMeta: z.strictObject({ modelCount: z.int().nonnegative(), models: z.array(z.strictObject({
    id: publicId, name: publicId, key: publicId.optional(), vendor: publicId.optional(), levels: publicId.array().optional(),
    defaultEffort: publicId.optional(), context: z.number().nonnegative().optional(), output: z.number().nonnegative().optional(),
    sources: z.preprocess(stripDeprecatedOfferRows, z.array(z.strictObject({ provider: z.enum(LENNY_SOURCES), id: publicId, levels: publicId.array().optional(),
      free: z.boolean().optional(), cost: z.number().nonnegative().optional() }))),
  })) }),
};
export const GatewaySyncBundle = z.discriminatedUnion("schemaVersion", [
  z.strictObject({ schemaVersion: z.literal(1), ...common }),
  z.strictObject({ schemaVersion: z.literal(2), ...common,
    selectorOverrides: z.preprocess(stripDeprecatedSelectorOverrides, z.strictObject({ order: selectors, excluded: selectors })),
    groups: z.strictObject({ id: publicText, family: publicText.optional(), members: publicText.array().optional(),
      routing: z.enum(LENNY_STRATEGIES).optional(), strategy: z.enum(LENNY_STRATEGIES).optional(), affinity: z.enum(LENNY_AFFINITIES).optional() }).array(),
    mcpServices: z.strictObject({ id: z.string().regex(/^[a-z\d][\w.-]{0,100}$/i).refine(id => !id.includes("__")), enabled: z.boolean(),
      name: publicText.optional(), description: publicText.optional(), transport: z.enum(["stdio", "http", "sse", "bridge", "custom"]).optional(),
      url: z.url().refine(value => { try {
        const u = new URL(value);
        const hasForbiddenQueryParam = [...u.searchParams.keys()].some((k) => FORBIDDEN_OAUTH_QUERY_KEY_RE.test(k));
        const decoded = decodeURIComponent(u.href);
        return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash && !hasForbiddenQueryParam && !containsSyncCredential(decoded);
      } catch { return false; } }).optional(),
    }).array(),
    accountRoster: GatewayNativeAccount.array(),
  }),
]).refine(bundle => {
  const safe = (v: unknown): boolean => typeof v === "string" ? !containsSyncCredential(v)
    : Array.isArray(v) ? v.every(safe)
    : !v || typeof v !== "object" || Object.entries(v).every(([key, child]) =>
      child === undefined || ((key === "key" || !(isSensitiveKey(key) || /^(?:headers|env|access|refresh|renewal[-_]?ownership)$/i.test(key))) && safe(key) && safe(child)));
  return safe(bundle) && (["agy", "codex"] as const).every(k => (AGY_CODEX_STRATEGIES as readonly string[]).includes(bundle.routingStrategies[k] ?? "!"));
}, "Invalid portable gateway metadata");
export const GatewaySyncApplyResponse = z.object({ ok: z.literal(true), revision: z.int().nonnegative(), undoId: z.uuid().optional() });
export type GatewaySyncBundle = z.infer<typeof GatewaySyncBundle>;
