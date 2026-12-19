import { z } from "zod";
import {
  APIKEY_PROVIDER_ID_RE,
  ApiKeyEntryPublic,
  ApiKeyGroupPolicy,
  ApiKeyProviderGroup,
  ApiKeyProviderHeaders,
  ApiKeyProviderModel,
  ApiKeyProviderPublic,
  ApiKeySkipReason,
  ApiKeyUrgencyTier,
  DEFAULT_PURE_LABOR_MODEL_ORDER,
  inferApiKeyModelVendor,
} from "../../shared/contracts/apiKeyProviders";

export const FORBIDDEN_APIKEY_PROVIDER_RE =
  /(?:claude[-_]?team|cookies?|browser[-_]?cookies?|session[-_]?cookies?|refresh[-_]?token[-_]?pool)/i;

export const FORBIDDEN_CREDENTIAL_VALUE_RE =
  /(?:sk-ant-oat|sk-ant-sid|sessionKey\s*=|__Secure-next-auth|browser[_-]?cookie|refresh[_-]?token[_-]?pool|claude\.ai|chatgpt\.com\/backend-api)/i;

export const FORBIDDEN_URL_HOST_RE = /(?:^|\.)(?:claude\.ai|anthropic\.com|chatgpt\.com)$/i;

export const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "100.100.100.200",
]);

export const FORBIDDEN_APIKEY_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "cookie2",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
]);

const CREDENTIAL_CUSTOM_HEADER_NAME_RE =
  /(?:^|[-_])(?:auth|authorization|api[-_]?key|apikey|token|secret|cookie|session|credential|access[-_]?key|private[-_]?key|pass(?:word|wd)?)(?:$|[-_])|^x-key$/i;
const CREDENTIAL_CUSTOM_HEADER_VALUE_RE =
  /^(?:Bearer\s+|Basic\s+|sk-(?:proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{12,}\.)/i;

export function isCredentialLikeCustomHeader(name: string, value?: string): boolean {
  const cleanName = name.trim();
  if (CREDENTIAL_CUSTOM_HEADER_NAME_RE.test(cleanName)) return true;
  if (typeof value === "string" && CREDENTIAL_CUSTOM_HEADER_VALUE_RE.test(value.trim())) return true;
  return false;
}

/**
 * Returns header names from `nextHeaders` that appear credential-bearing and carry the exact
 * same key/value pair as `prevHeaders` (used to block cross-origin credential header leakage).
 */
export function findCarriedOverCredentialHeaders(
  prevHeaders: Readonly<Record<string, string>> | undefined,
  nextHeaders: Readonly<Record<string, string>> | undefined,
): string[] {
  if (!prevHeaders || !nextHeaders) return [];
  const prevByLower = new Map<string, string>();
  for (const [k, v] of Object.entries(prevHeaders)) {
    const lk = k.trim().toLowerCase();
    if (lk) prevByLower.set(lk, v.trim());
  }
  const carried: string[] = [];
  for (const [k, v] of Object.entries(nextHeaders)) {
    const lk = k.trim().toLowerCase();
    const prevVal = prevByLower.get(lk);
    if (prevVal === undefined) continue;
    if (prevVal === v.trim() && isCredentialLikeCustomHeader(k, v)) {
      carried.push(k.trim());
    }
  }
  return carried;
}

export function stripCarriedOverCredentialHeaders(
  prevHeaders: Readonly<Record<string, string>> | undefined,
  nextHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!nextHeaders) return undefined;
  const carried = new Set(
    findCarriedOverCredentialHeaders(prevHeaders, nextHeaders).map((k) => k.toLowerCase()),
  );
  if (!carried.size) return { ...nextHeaders };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(nextHeaders)) {
    if (!carried.has(k.trim().toLowerCase())) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export const IsoTimestampFieldSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => Number.isFinite(Date.parse(v)), "Invalid ISO timestamp");

export interface StoredApiKeySecretEntry {
  id: string;
  apiKey: string;
}

const StoredApiKeySecretEntrySchema = z.object({
  id: z.string().trim().min(1).max(64),
  apiKey: z.string().min(1).max(4096),
});

const RawSecretRecordValueSchema = z.union([
  z.string(),
  z.object({
    keys: z.array(StoredApiKeySecretEntrySchema).max(50),
  }),
]);

export const RawApiKeySecretsStoreSchema = z.record(z.string(), RawSecretRecordValueSchema);

export function maskApiKeyHint(k: string): string {
  const t = k.trim();
  if (!t) return "";
  return t.length <= 8 ? "***" : `${t.slice(0, 4)}...${t.slice(-4)}`;
}

/**
 * Normalizes a provider base URL to its canonical origin (`protocol//hostname[:port]`),
 * lowercasing protocol/hostname, stripping trailing hostname dots and default ports
 * (`:80` for http, `:443` for https), and ignoring path/query/hash.
 */
export function normalizeProviderBaseUrlOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const protocol = url.protocol.toLowerCase();
  const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) return null;
  const isDefaultPort =
    (protocol === "https:" && (url.port === "" || url.port === "443")) ||
    (protocol === "http:" && (url.port === "" || url.port === "80"));
  const portPart = isDefaultPort ? "" : `:${url.port}`;
  return `${protocol}//${hostname}${portPart}`;
}

export function isSameProviderOrigin(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const originA = normalizeProviderBaseUrlOrigin(a);
  const originB = normalizeProviderBaseUrlOrigin(b);
  return originA !== null && originB !== null && originA === originB;
}

export interface PreservedUnknownApiKeySecrets {
  unknownProviders: Record<string, unknown>;
  unknownKeyItemsByProvider: Record<string, unknown[]>;
}

/**
 * Parses sealed on-disk secrets payload while separately capturing any unrecognized future
 * per-provider values or per-key items so write-back never destroys future-version data.
 */
export function parseStoredApiKeySecretEntriesWithPreserved(
  rawData: unknown,
  providersMeta?: readonly Pick<ApiKeyProviderPublic, "providerId" | "keys">[],
): {
  entries: Record<string, StoredApiKeySecretEntry[]>;
  preserved: PreservedUnknownApiKeySecrets;
} {
  const preserved: PreservedUnknownApiKeySecrets = {
    unknownProviders: {},
    unknownKeyItemsByProvider: {},
  };
  if (rawData === null || rawData === undefined) return { entries: {}, preserved };
  if (typeof rawData !== "object" || Array.isArray(rawData)) {
    throw new Error("Invalid API key secrets store payload: expected object");
  }
  const metaById = new Map((providersMeta ?? []).map((p) => [p.providerId, p]));
  const out: Record<string, StoredApiKeySecretEntry[]> = {};
  for (const [providerId, val] of Object.entries(rawData as Record<string, unknown>)) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) continue;
      const defaultId = metaById.get(providerId)?.keys?.[0]?.id ?? "default";
      out[providerId] = [{ id: defaultId, apiKey: trimmed }];
      continue;
    }
    if (val && typeof val === "object" && !Array.isArray(val) && Array.isArray((val as { keys?: unknown }).keys)) {
      const rawKeys = (val as { keys: unknown[] }).keys;
      const seen = new Set<string>();
      const list: StoredApiKeySecretEntry[] = [];
      const unknownKeys: unknown[] = [];
      for (const rawItem of rawKeys.slice(0, 50)) {
        const parsedEntry = StoredApiKeySecretEntrySchema.safeParse(rawItem);
        if (!parsedEntry.success) {
          unknownKeys.push(rawItem);
          continue;
        }
        const id = parsedEntry.data.id.trim();
        const apiKey = parsedEntry.data.apiKey.trim();
        if (!id || !apiKey || seen.has(id)) continue;
        seen.add(id);
        list.push({ id, apiKey });
      }
      if (rawKeys.length > 50) {
        unknownKeys.push(...rawKeys.slice(50));
      }
      if (list.length > 0) {
        out[providerId] = list;
        if (unknownKeys.length > 0) {
          preserved.unknownKeyItemsByProvider[providerId] = unknownKeys;
        }
      } else if (unknownKeys.length > 0) {
        preserved.unknownProviders[providerId] = val;
      }
      continue;
    }
    console.warn(
      `[ApiKeyBundleHelpers] skipping unrecognized secret record format for provider "${providerId}"`,
    );
    preserved.unknownProviders[providerId] = val;
  }
  return { entries: out, preserved };
}

/**
 * Normalizes sealed on-disk secrets payload (backward-compatible with legacy `Record<providerId, string>`
 * and new multi-key `{ keys: [{ id, apiKey }] }`) into per-provider ordered secret entry arrays.
 * Forward-compatible: ignores extra fields on future objects and skips unrecognized per-provider
 * entries instead of failing the entire store.
 */
export function parseStoredApiKeySecretEntries(
  rawData: unknown,
  providersMeta?: readonly Pick<ApiKeyProviderPublic, "providerId" | "keys">[],
): Record<string, StoredApiKeySecretEntry[]> {
  return parseStoredApiKeySecretEntriesWithPreserved(rawData, providersMeta).entries;
}

export function serializeStoredApiKeySecretEntries(
  entriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
  preserved?: PreservedUnknownApiKeySecrets | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [providerId, entries] of Object.entries(entriesByProvider)) {
    const clean = entries
      .map((e) => ({ id: e.id.trim(), apiKey: e.apiKey.trim() }))
      .filter((e) => e.id.length > 0 && e.apiKey.length > 0);
    const unknownItems = preserved?.unknownKeyItemsByProvider[providerId];
    if (!clean.length) {
      if (unknownItems?.length) {
        out[providerId] = { keys: unknownItems };
      }
      continue;
    }
    if (clean.length === 1 && clean[0].id === "default" && !unknownItems?.length) {
      out[providerId] = clean[0].apiKey;
    } else {
      out[providerId] = { keys: unknownItems?.length ? [...clean, ...unknownItems] : clean };
    }
  }
  if (preserved?.unknownProviders) {
    for (const [providerId, rawVal] of Object.entries(preserved.unknownProviders)) {
      if (!Object.hasOwn(out, providerId)) {
        out[providerId] = rawVal;
      }
    }
  }
  return out;
}

export function parseStoredApiKeyGroupPolicies(existingRawJson: unknown): Record<string, ApiKeyGroupPolicy> {
  if (!existingRawJson || typeof existingRawJson !== "object" || Array.isArray(existingRawJson)) return {};
  const rawPolicies = (existingRawJson as Record<string, unknown>).groupPolicies;
  if (!rawPolicies || typeof rawPolicies !== "object" || Array.isArray(rawPolicies)) return {};
  const out: Record<string, ApiKeyGroupPolicy> = {};
  for (const [groupId, val] of Object.entries(rawPolicies as Record<string, unknown>)) {
    const key = groupId.trim();
    if (!key) continue;
    const parsed = ApiKeyGroupPolicy.safeParse(val);
    if (parsed.success) out[key] = parsed.data;
  }
  return out;
}

export function resolveEffectiveApiKeyGroupPolicies(
  stored: Readonly<Record<string, ApiKeyGroupPolicy>>,
): Record<string, ApiKeyGroupPolicy> {
  const out: Record<string, ApiKeyGroupPolicy> = {};
  for (const [groupId, policy] of Object.entries(stored)) {
    out[groupId] = {
      modelOrder: policy.modelOrder.map((e) => ({ ...e })),
      ...(policy.cascadeEnabled !== undefined ? { cascadeEnabled: policy.cascadeEnabled } : {}),
      ...(policy.updatedAt !== undefined ? { updatedAt: policy.updatedAt } : {}),
    };
  }
  if (!out.pure_labor) {
    out.pure_labor = {
      modelOrder: DEFAULT_PURE_LABOR_MODEL_ORDER.map((e) => ({ ...e })),
      cascadeEnabled: true,
    };
  } else {
    if (out.pure_labor.cascadeEnabled === undefined) out.pure_labor.cascadeEnabled = true;
    if (out.pure_labor.modelOrder.length === 0) {
      out.pure_labor.modelOrder = DEFAULT_PURE_LABOR_MODEL_ORDER.map((e) => ({ ...e }));
    }
  }
  return out;
}

export function mergeApiKeyMetadataStoreWithPreserved(
  providers: readonly ApiKeyProviderPublic[],
  existingRawJson: unknown,
  groupPolicies?: Readonly<Record<string, ApiKeyGroupPolicy>>,
): Record<string, unknown> {
  const validated = providers.map((r) => ApiKeyProviderPublic.parse(r));
  const writtenIds = new Set(validated.map((r) => r.providerId.trim().toLowerCase()));
  const preservedUnknownRows: unknown[] = [];
  const preservedTopLevel: Record<string, unknown> = {};
  if (existingRawJson && typeof existingRawJson === "object" && !Array.isArray(existingRawJson)) {
    const rawObj = existingRawJson as Record<string, unknown>;
    for (const [k, v] of Object.entries(rawObj)) {
      if (k !== "version" && k !== "providers" && !(groupPolicies !== undefined && k === "groupPolicies")) {
        preservedTopLevel[k] = v;
      }
    }
    if (Array.isArray(rawObj.providers)) {
      for (const item of rawObj.providers) {
        if (ApiKeyProviderPublic.safeParse(item).success) continue;
        const rawPid =
          item && typeof item === "object" && !Array.isArray(item) && typeof (item as { providerId?: unknown }).providerId === "string"
            ? (item as { providerId: string }).providerId.trim().toLowerCase()
            : "";
        if (rawPid && writtenIds.has(rawPid)) continue;
        preservedUnknownRows.push(item);
      }
    }
  }
  const validatedPolicies =
    groupPolicies !== undefined
      ? Object.fromEntries(
          Object.entries(groupPolicies)
            .filter(([k]) => k.trim().length > 0)
            .map(([k, v]) => [k.trim(), ApiKeyGroupPolicy.parse(v)]),
        )
      : undefined;
  return {
    ...preservedTopLevel,
    version: 1,
    providers: preservedUnknownRows.length ? [...validated, ...preservedUnknownRows] : validated,
    ...(validatedPolicies !== undefined ? { groupPolicies: validatedPolicies } : {}),
  };
}

export function collectAllStoredSecretValues(
  entriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
): string[] {
  const vals: string[] = [];
  for (const list of Object.values(entriesByProvider)) {
    for (const item of list) {
      if (item.apiKey) vals.push(item.apiKey);
    }
  }
  return vals;
}

export function resolvePrimarySecretForProvider(
  entries: readonly StoredApiKeySecretEntry[] | undefined,
  publicKeys?: readonly Pick<ApiKeyEntryPublic, "id" | "enabled" | "skipReason">[],
): string | undefined {
  if (!entries?.length) return undefined;
  if (publicKeys?.length) {
    const byId = new Map(entries.map((e) => [e.id, e.apiKey]));
    for (const pub of publicKeys) {
      if (pub.enabled !== false && !pub.skipReason) {
        const hit = byId.get(pub.id);
        if (hit) return hit;
      }
    }
    for (const pub of publicKeys) {
      if (pub.enabled !== false) {
        const hit = byId.get(pub.id);
        if (hit) return hit;
      }
    }
    return undefined;
  }
  return entries[0]?.apiKey;
}

export function extractPrimarySecretMap(
  entriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
  providersMeta?: readonly Pick<ApiKeyProviderPublic, "providerId" | "keys">[],
): Record<string, string> {
  const metaById = new Map((providersMeta ?? []).map((p) => [p.providerId, p]));
  const out: Record<string, string> = {};
  for (const [providerId, list] of Object.entries(entriesByProvider)) {
    const primary = resolvePrimarySecretForProvider(list, metaById.get(providerId)?.keys);
    if (primary) out[providerId] = primary;
  }
  return out;
}

export const SyncedApiKeyEntrySchema = z.object({
  id: z.string().trim().min(1).max(64),
  apiKey: z.string().min(1).max(4096),
  label: z.string().trim().max(120).optional(),
  enabled: z.boolean().optional(),
  urgencyTier: ApiKeyUrgencyTier.optional(),
  skipReason: ApiKeySkipReason.optional(),
});
export type SyncedApiKeyEntry = z.infer<typeof SyncedApiKeyEntrySchema>;

/**
 * Tolerates unknown future extension fields (no `.strict()` / `z.strictObject`)
 * so peers across rolling upgrades never reject valid API-key provider items.
 */
export const SyncedApiKeyProviderItemSchema = z.object({
  providerId: z.string().trim().regex(APIKEY_PROVIDER_ID_RE),
  displayName: z.string().trim().max(120),
  baseUrl: z.string().trim().max(1024),
  enabled: z.boolean(),
  apiKey: z.string().max(4096).optional(),
  apiKeys: z.array(SyncedApiKeyEntrySchema).max(50).optional(),
  group: ApiKeyProviderGroup.optional(),
  autoRotate: z.boolean().optional(),
  urgencyTier: ApiKeyUrgencyTier.optional(),
  requiresNonUsNode: z.boolean().optional(),
  skipReason: ApiKeySkipReason.optional(),
  defaultHeaders: ApiKeyProviderHeaders.optional(),
  models: z.array(ApiKeyProviderModel),
  updatedAt: IsoTimestampFieldSchema,
  deleted: z.boolean().optional(),
});
export type SyncedApiKeyProviderItem = z.infer<typeof SyncedApiKeyProviderItemSchema>;

export function normalizeAndValidateSyncBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hash) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host) || FORBIDDEN_URL_HOST_RE.test(host)) return null;
  if (FORBIDDEN_APIKEY_PROVIDER_RE.test(trimmed) || FORBIDDEN_CREDENTIAL_VALUE_RE.test(trimmed)) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

export function sanitizeSyncApiKeyHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined | null {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key) || /[\r\n\0]/.test(rawVal)) return null;
    if (
      FORBIDDEN_APIKEY_HEADERS.has(key.toLowerCase()) ||
      FORBIDDEN_APIKEY_PROVIDER_RE.test(key) ||
      FORBIDDEN_CREDENTIAL_VALUE_RE.test(rawVal)
    ) {
      return null;
    }
    out[key] = rawVal.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export function validateApiKeyProviderItem(raw: unknown): SyncedApiKeyProviderItem | null {
  const parsed = SyncedApiKeyProviderItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const normId = item.providerId.trim().toLowerCase();
  if (FORBIDDEN_APIKEY_PROVIDER_RE.test(normId) || FORBIDDEN_APIKEY_PROVIDER_RE.test(item.displayName)) {
    return null;
  }
  if (item.apiKey && FORBIDDEN_CREDENTIAL_VALUE_RE.test(item.apiKey)) return null;

  let normalizedKeys: SyncedApiKeyEntry[] | undefined;
  if (item.apiKeys !== undefined) {
    const seen = new Set<string>();
    normalizedKeys = [];
    for (const k of item.apiKeys) {
      const kId = k.id.trim();
      const kVal = k.apiKey.trim();
      if (!kId || !kVal) continue;
      if (FORBIDDEN_CREDENTIAL_VALUE_RE.test(kVal)) return null;
      if (k.label && FORBIDDEN_APIKEY_PROVIDER_RE.test(k.label)) return null;
      if (seen.has(kId)) continue;
      seen.add(kId);
      normalizedKeys.push({
        id: kId,
        apiKey: kVal,
        ...(k.label?.trim() ? { label: k.label.trim() } : {}),
        enabled: k.enabled !== false,
        ...(k.urgencyTier ? { urgencyTier: k.urgencyTier } : {}),
        ...(k.skipReason ? { skipReason: k.skipReason } : {}),
      });
    }
  }

  if (item.deleted) {
    return {
      providerId: normId,
      displayName: "",
      baseUrl: "",
      enabled: false,
      models: [],
      updatedAt: item.updatedAt,
      deleted: true,
    };
  }
  if (!item.displayName.trim()) return null;
  const cleanBaseUrl = normalizeAndValidateSyncBaseUrl(item.baseUrl);
  const cleanHeaders = sanitizeSyncApiKeyHeaders(item.defaultHeaders);
  if (!cleanBaseUrl || cleanHeaders === null) return null;

  const trimmedTopKey = item.apiKey?.trim() || undefined;
  const primaryFromList = normalizedKeys?.length
    ? (normalizedKeys.find((k) => k.enabled !== false && !k.skipReason)?.apiKey ??
        normalizedKeys.find((k) => k.enabled !== false)?.apiKey ??
        normalizedKeys[0]?.apiKey)
    : undefined;
  const effectiveTopKey = primaryFromList ?? trimmedTopKey;

  return {
    providerId: normId,
    displayName: item.displayName.trim(),
    baseUrl: cleanBaseUrl,
    enabled: item.enabled,
    ...(effectiveTopKey ? { apiKey: effectiveTopKey } : {}),
    ...(normalizedKeys?.length ? { apiKeys: normalizedKeys } : {}),
    ...(item.group ? { group: item.group } : {}),
    ...(item.autoRotate !== undefined ? { autoRotate: item.autoRotate } : {}),
    ...(item.urgencyTier ? { urgencyTier: item.urgencyTier } : {}),
    ...(item.requiresNonUsNode !== undefined ? { requiresNonUsNode: item.requiresNonUsNode } : {}),
    ...(item.skipReason ? { skipReason: item.skipReason } : {}),
    ...(cleanHeaders ? { defaultHeaders: cleanHeaders } : {}),
    models: item.models,
    updatedAt: item.updatedAt,
  };
}

export function buildSyncedProviderStorageState(item: SyncedApiKeyProviderItem): {
  secretEntries: StoredApiKeySecretEntry[];
  publicKeys?: ApiKeyEntryPublic[];
  hasApiKey: boolean;
  keyHint?: string;
  keyCount?: number;
  activeKeyCount?: number;
} {
  if (item.apiKeys?.length) {
    const secretEntries: StoredApiKeySecretEntry[] = item.apiKeys.map((k) => ({
      id: k.id,
      apiKey: k.apiKey,
    }));
    const publicKeys: ApiKeyEntryPublic[] = item.apiKeys.map((k) => ({
      id: k.id,
      keyHint: maskApiKeyHint(k.apiKey),
      ...(k.label ? { label: k.label } : {}),
      enabled: k.enabled !== false,
      ...(k.urgencyTier ? { urgencyTier: k.urgencyTier } : {}),
      ...(k.skipReason ? { skipReason: k.skipReason } : {}),
    }));
    const primary = resolvePrimarySecretForProvider(secretEntries, publicKeys);
    const activeKeyCount = publicKeys.filter((k) => k.enabled && !k.skipReason).length;
    return {
      secretEntries,
      publicKeys,
      hasApiKey: secretEntries.length > 0,
      ...(primary ? { keyHint: maskApiKeyHint(primary) } : {}),
      keyCount: secretEntries.length,
      activeKeyCount,
    };
  }
  const single = item.apiKey?.trim();
  if (single) {
    return {
      secretEntries: [{ id: "default", apiKey: single }],
      hasApiKey: true,
      keyHint: maskApiKeyHint(single),
      keyCount: 1,
      activeKeyCount: 1,
    };
  }
  return { secretEntries: [], hasApiKey: false };
}

export function buildExportApiKeyProviderCandidate(
  row: ApiKeyProviderPublic,
  secretEntries: readonly StoredApiKeySecretEntry[] | undefined,
  primarySecret: string | undefined,
): SyncedApiKeyProviderItem | null {
  const entries = secretEntries ?? (primarySecret ? [{ id: "default", apiKey: primarySecret }] : []);
  const secretById = new Map(entries.map((e) => [e.id, e.apiKey]));
  let apiKeys: SyncedApiKeyEntry[] | undefined;

  if (row.keys?.length && entries.length > 0) {
    const built: SyncedApiKeyEntry[] = [];
    for (const pub of row.keys) {
      const val = secretById.get(pub.id) ?? (row.keys.length === 1 && entries.length === 1 ? entries[0].apiKey : undefined);
      if (!val) continue;
      built.push({
        id: pub.id,
        apiKey: val,
        ...(pub.label ? { label: pub.label } : {}),
        enabled: pub.enabled,
        ...(pub.urgencyTier ? { urgencyTier: pub.urgencyTier } : {}),
        ...(pub.skipReason ? { skipReason: pub.skipReason } : {}),
      });
    }
    if (built.length > 0) apiKeys = built;
  } else if (entries.length > 1) {
    apiKeys = entries.map((e) => ({ id: e.id, apiKey: e.apiKey, enabled: true }));
  }

  const effectivePrimary = resolvePrimarySecretForProvider(entries, row.keys) ?? primarySecret;

  return validateApiKeyProviderItem({
    providerId: row.providerId,
    displayName: row.displayName,
    baseUrl: row.baseUrl,
    enabled: row.enabled,
    ...(effectivePrimary ? { apiKey: effectivePrimary } : {}),
    ...(apiKeys?.length ? { apiKeys } : {}),
    ...(row.group ? { group: row.group } : {}),
    ...(row.autoRotate !== undefined ? { autoRotate: row.autoRotate } : {}),
    ...(row.urgencyTier ? { urgencyTier: row.urgencyTier } : {}),
    ...(row.requiresNonUsNode !== undefined ? { requiresNonUsNode: row.requiresNonUsNode } : {}),
    ...(row.skipReason ? { skipReason: row.skipReason } : {}),
    ...(row.defaultHeaders ? { defaultHeaders: row.defaultHeaders } : {}),
    models: row.models,
    updatedAt: row.updatedAt,
  });
}

const LEGACY_APIKEY_ITEM_KEYS = new Set([
  "providerId",
  "displayName",
  "baseUrl",
  "enabled",
  "apiKey",
  "defaultHeaders",
  "models",
  "updatedAt",
  "deleted",
]);

const LEGACY_APIKEY_MODEL_KEYS = new Set([
  "id",
  "displayName",
  "contextWindow",
  "vendor",
  "enabled",
  "userToggled",
]);

export function hasExtendedApiKeySyncFields(items: readonly SyncedApiKeyProviderItem[]): boolean {
  for (const item of items) {
    for (const k of Object.keys(item)) {
      if (!LEGACY_APIKEY_ITEM_KEYS.has(k) && (item as Record<string, unknown>)[k] !== undefined) {
        return true;
      }
    }
    for (const m of item.models) {
      for (const mk of Object.keys(m)) {
        if (!LEGACY_APIKEY_MODEL_KEYS.has(mk) && (m as Record<string, unknown>)[mk] !== undefined) {
          return true;
        }
      }
    }
  }
  return false;
}

export function isLegacy9FieldSyncInput(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.group === undefined &&
    obj.apiKeys === undefined &&
    obj.autoRotate === undefined &&
    obj.urgencyTier === undefined &&
    obj.requiresNonUsNode === undefined &&
    obj.skipReason === undefined
  );
}

export function mergeLegacy9FieldStorageState(
  incomingPrimaryKey: string | undefined,
  existing: ApiKeyProviderPublic,
  existingSecrets: readonly StoredApiKeySecretEntry[],
  incomingBaseUrl?: string,
): {
  secretEntries: StoredApiKeySecretEntry[];
  publicKeys?: ApiKeyEntryPublic[];
  hasApiKey: boolean;
  keyHint?: string;
  keyCount?: number;
  activeKeyCount?: number;
} {
  const trimmedIncoming = incomingPrimaryKey?.trim();
  if (incomingBaseUrl !== undefined && !isSameProviderOrigin(existing.baseUrl, incomingBaseUrl)) {
    return buildSyncedProviderStorageState({
      providerId: existing.providerId,
      displayName: existing.displayName,
      baseUrl: incomingBaseUrl,
      enabled: existing.enabled,
      ...(trimmedIncoming ? { apiKey: trimmedIncoming } : {}),
      models: existing.models,
      updatedAt: existing.updatedAt,
    });
  }
  if (!existingSecrets.length) {
    return buildSyncedProviderStorageState({
      providerId: existing.providerId,
      displayName: existing.displayName,
      baseUrl: existing.baseUrl,
      enabled: existing.enabled,
      ...(trimmedIncoming ? { apiKey: trimmedIncoming } : {}),
      models: existing.models,
      updatedAt: existing.updatedAt,
    });
  }
  const nextSecrets = existingSecrets.map((e) => ({ ...e }));
  const basePubKeys: ApiKeyEntryPublic[] = existing.keys?.length
    ? existing.keys.map((k) => ({ ...k }))
    : nextSecrets.map((s) => ({
        id: s.id,
        keyHint: maskApiKeyHint(s.apiKey),
        enabled: true,
      }));

  if (trimmedIncoming && !nextSecrets.some((s) => s.apiKey === trimmedIncoming)) {
    const currentPrimaryVal = resolvePrimarySecretForProvider(nextSecrets, basePubKeys);
    let targetIdx = currentPrimaryVal
      ? nextSecrets.findIndex((s) => s.apiKey === currentPrimaryVal)
      : 0;
    if (targetIdx < 0) targetIdx = 0;
    const targetId = nextSecrets[targetIdx].id;
    nextSecrets[targetIdx] = { id: targetId, apiKey: trimmedIncoming };
    const pubIdx = basePubKeys.findIndex((k) => k.id === targetId);
    if (pubIdx >= 0) {
      basePubKeys[pubIdx] = { ...basePubKeys[pubIdx], keyHint: maskApiKeyHint(trimmedIncoming) };
    }
  }

  const primary = resolvePrimarySecretForProvider(nextSecrets, basePubKeys);
  const activeKeyCount = basePubKeys.filter((k) => k.enabled && !k.skipReason).length;
  return {
    secretEntries: nextSecrets,
    ...(basePubKeys.length ? { publicKeys: basePubKeys } : {}),
    hasApiKey: nextSecrets.length > 0,
    ...(primary ? { keyHint: maskApiKeyHint(primary) } : {}),
    keyCount: nextSecrets.length,
    activeKeyCount,
  };
}

export function stripApiKeyProvidersToLegacy9Fields(
  items: readonly SyncedApiKeyProviderItem[],
): SyncedApiKeyProviderItem[] {
  return items.map((p) => ({
    providerId: p.providerId,
    displayName: p.displayName,
    baseUrl: p.baseUrl,
    enabled: p.group === "pure_labor" ? false : p.enabled,
    ...(p.apiKey !== undefined ? { apiKey: p.apiKey } : {}),
    ...(p.defaultHeaders !== undefined ? { defaultHeaders: p.defaultHeaders } : {}),
    models: p.models.map((m) => ({
      id: m.id,
      ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.vendor !== undefined ? { vendor: m.vendor } : {}),
      ...(m.enabled !== undefined ? { enabled: m.enabled } : {}),
      ...(m.userToggled !== undefined ? { userToggled: m.userToggled } : {}),
    })),
    updatedAt: p.updatedAt,
    ...(p.deleted !== undefined ? { deleted: p.deleted } : {}),
  }));
}

function stableHeadersEqual(
  a?: Record<string, string>,
  b?: Record<string, string>,
): boolean {
  const entriesA = Object.entries(a ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
  const entriesB = Object.entries(b ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
  if (entriesA.length !== entriesB.length) return false;
  for (let i = 0; i < entriesA.length; i += 1) {
    if (entriesA[i][0] !== entriesB[i][0] || entriesA[i][1] !== entriesB[i][1]) return false;
  }
  return true;
}

function legacyModelsEqual(
  localModels: readonly ApiKeyProviderModel[],
  expectedModels: readonly ApiKeyProviderModel[],
  providerDisplayName: string,
): boolean {
  if (localModels.length !== expectedModels.length) return false;
  for (let i = 0; i < localModels.length; i += 1) {
    const loc = localModels[i];
    const exp = expectedModels[i];
    const expVendor =
      exp.vendor?.trim() ||
      inferApiKeyModelVendor({ id: exp.id, displayName: exp.displayName, providerDisplayName });
    const locVendor =
      loc.vendor?.trim() ||
      inferApiKeyModelVendor({ id: loc.id, displayName: loc.displayName, providerDisplayName });
    if (
      loc.id !== exp.id ||
      (loc.displayName ?? undefined) !== (exp.displayName ?? undefined) ||
      (loc.contextWindow ?? null) !== (exp.contextWindow ?? null) ||
      locVendor !== expVendor ||
      (loc.enabled ?? true) !== (exp.enabled ?? true) ||
      (loc.userToggled ?? false) !== (exp.userToggled ?? false)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Allows same-timestamp completion ONLY when:
 * 1) incoming is a non-deleted record carrying extended fields (multi-key / group / rotation / etc.);
 * 2) no same-or-newer deletion tombstone exists;
 * 3) local record has the exact same `updatedAt`, lacks extended metadata/multi-key state,
 *    and matches the exact 9-field legacy projection of `incoming`.
 */
export function canCompleteDegradedLegacy9Provider(params: {
  incoming: SyncedApiKeyProviderItem;
  incomingIsLegacy9: boolean;
  existing: ApiKeyProviderPublic | undefined;
  existingSecrets: readonly StoredApiKeySecretEntry[];
  tombstoneTs?: string;
  knownMeta?: { updatedAt?: string; deleted?: boolean };
}): boolean {
  const { incoming, incomingIsLegacy9, existing, existingSecrets, tombstoneTs, knownMeta } = params;
  if (incoming.deleted || incomingIsLegacy9 || !existing) return false;
  if (!hasExtendedApiKeySyncFields([incoming])) return false;

  const incMs = Date.parse(incoming.updatedAt);
  const locMs = Date.parse(existing.updatedAt);
  if (!Number.isFinite(incMs) || !Number.isFinite(locMs) || incMs !== locMs) return false;

  if (tombstoneTs) {
    const tombMs = Date.parse(tombstoneTs);
    if (Number.isFinite(tombMs) && tombMs >= incMs) return false;
  }
  if (knownMeta?.updatedAt) {
    const metaMs = Date.parse(knownMeta.updatedAt);
    if (Number.isFinite(metaMs)) {
      if (metaMs > incMs) return false;
      if (knownMeta.deleted && metaMs >= incMs) return false;
    }
  }

  // Local record must be missing extended fields & multi-key state (degraded 9-field shape).
  if (
    existing.group !== undefined ||
    existing.autoRotate !== undefined ||
    existing.urgencyTier !== undefined ||
    existing.requiresNonUsNode !== undefined ||
    existing.skipReason !== undefined ||
    existingSecrets.length > 1
  ) {
    return false;
  }
  if (existing.keys?.length) {
    if (existing.keys.length > 1) return false;
    const onlyKey = existing.keys[0];
    if (
      onlyKey.id !== "default" ||
      onlyKey.label !== undefined ||
      onlyKey.urgencyTier !== undefined ||
      onlyKey.skipReason !== undefined ||
      onlyKey.enabled !== true
    ) {
      return false;
    }
  }

  const expectedLegacy = stripApiKeyProvidersToLegacy9Fields([incoming])[0];
  if (!expectedLegacy) return false;
  if (existing.providerId !== expectedLegacy.providerId) return false;
  if (existing.displayName !== expectedLegacy.displayName) return false;
  if (existing.enabled !== expectedLegacy.enabled) return false;
  if (!isSameProviderOrigin(existing.baseUrl, expectedLegacy.baseUrl)) return false;
  const normLocalUrl = normalizeAndValidateSyncBaseUrl(existing.baseUrl) ?? existing.baseUrl.trim();
  const normExpectedUrl = normalizeAndValidateSyncBaseUrl(expectedLegacy.baseUrl) ?? expectedLegacy.baseUrl.trim();
  if (normLocalUrl !== normExpectedUrl) return false;

  const localPrimary = resolvePrimarySecretForProvider(existingSecrets, existing.keys)?.trim() || undefined;
  const expectedPrimary = expectedLegacy.apiKey?.trim() || undefined;
  if (localPrimary !== expectedPrimary) return false;

  if (!stableHeadersEqual(existing.defaultHeaders, expectedLegacy.defaultHeaders)) return false;
  return legacyModelsEqual(existing.models, expectedLegacy.models, expectedLegacy.displayName);
}
