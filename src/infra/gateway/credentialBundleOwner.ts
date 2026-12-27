import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  APIKEY_PROVIDER_ID_RE,
  ApiKeyProviderPublic,
  inferApiKeyModelVendor,
  type ApiKeyGroupPolicy,
} from "../../shared/contracts/apiKeyProviders";
import {
  buildExportApiKeyProviderCandidate, buildSyncedProviderStorageState, canCompleteDegradedLegacy9Provider,
  collectAllStoredSecretValues, extractPrimarySecretMap, findCarriedOverCredentialHeaders,
  FORBIDDEN_APIKEY_PROVIDER_RE, FORBIDDEN_CREDENTIAL_VALUE_RE, FORBIDDEN_URL_HOST_RE,
  hasExtendedApiKeySyncFields, isCredentialLikeCustomHeader, isLegacy9FieldSyncInput, isSameProviderOrigin,
  IsoTimestampFieldSchema, maskApiKeyHint, mergeApiKeyMetadataStoreWithPreserved, mergeLegacy9FieldStorageState,
  normalizeProviderBaseUrlOrigin, parseStoredApiKeyGroupPolicies, parseStoredApiKeySecretEntries,
  parseStoredApiKeySecretEntriesWithPreserved, resolveEffectiveApiKeyGroupPolicies, serializeStoredApiKeySecretEntries,
  stripApiKeyProvidersToLegacy9Fields, stripCarriedOverCredentialHeaders, SyncedApiKeyProviderItemSchema,
  validateApiKeyProviderItem, type PreservedUnknownApiKeySecrets, type StoredApiKeySecretEntry,
  type SyncedApiKeyEntry, type SyncedApiKeyProviderItem,
} from "./apiKeyBundleHelpers";
import { SyncedMcpRemoteServiceItemSchema, validateSyncableRemoteMcpUrl, type SyncedMcpRemoteServiceItem } from "../../shared/contracts/mcpRemoteSync";
import { isSensitiveKey, registerRedactionSecrets } from "../../shared/redaction";
import { isUnifiedConfigInitialized } from "../config/unifiedConfigStore";
import { sealGcm, unsealGcm } from "../secretBox";
import { ProtectedKeyStore, protectedDirectory, readProtectedFile } from "../secretStore";
import { mutateMcpOverrides, mutateMcpRemoteSyncRecord, readMcpOverrides, readMcpRemoteSyncRecord } from "./mcpRemoteSyncStore";
import { withBoundedFileLock } from "./moduleStorage";

export const CREDENTIAL_BUNDLE_VERSION = 1 as const;

const APIKEY_AAD = Buffer.from("syn-api-key-providers-v1");
const MCP_VAULT_AAD = Buffer.from("syn-mcp-vault-v1", "utf8");
export const MCP_SERVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  "accounts", "claude", "claudeteam", "claude_team", "agy", "antigravity", "codex",
  "cookie", "cookies", "browser_cookie", "browsercookie",
  "subscription", "subscriptions", "refresh_token_pool", "refreshtokenpool",
]);
export const FORBIDDEN_CREDENTIAL_ID_RE =
  /(?:^|[^a-z0-9])(?:claude(?:[-_]?team|[-_]?code|[-_]?pro|[-_]?max|[-_]?auth|[-_]?oauth|[-_]?session)?|agy|antigravity|codex|cookie|cookies|browser[-_]?cookie|session[-_]?cookie|subscription|subscriptions|refresh[-_]?token[-_]?pool)(?:$|[^a-z0-9])|(?:claude|codex|cookie|antigravity|browser[_-]?cookie|refresh[_-]?token[_-]?pool|^agy)/i;
export {
  buildExportApiKeyProviderCandidate, canCompleteDegradedLegacy9Provider, findCarriedOverCredentialHeaders,
  FORBIDDEN_APIKEY_PROVIDER_RE, FORBIDDEN_CREDENTIAL_VALUE_RE, FORBIDDEN_URL_HOST_RE,
  hasExtendedApiKeySyncFields, isCredentialLikeCustomHeader, isSameProviderOrigin,
  normalizeProviderBaseUrlOrigin, stripApiKeyProvidersToLegacy9Fields, stripCarriedOverCredentialHeaders,
  SyncedApiKeyProviderItemSchema, validateApiKeyProviderItem,
  type PreservedUnknownApiKeySecrets, type StoredApiKeySecretEntry, type SyncedApiKeyEntry, type SyncedApiKeyProviderItem,
};
const FORBIDDEN_MCP_HEADERS = new Set(["cookie", "set-cookie", "cookie2"]);

const SecretBoxSchema = z.object({ v: z.literal(1), nonce: z.string(), tag: z.string(), data: z.string() });
const MetadataStoreSchema = z.object({ version: z.literal(1).default(1), providers: z.array(ApiKeyProviderPublic).default([]) });
export const IsoTimestampSchema = IsoTimestampFieldSchema;
const OptStr = (max: number) => z.string().max(max).optional();

export const McpVaultEntrySchema = z.strictObject({
  accessToken: OptStr(16_384),
  refreshToken: OptStr(16_384),
  tokenType: OptStr(128),
  scope: OptStr(4096),
  expiresAt: z.number().finite().nonnegative().optional(),
  clientId: OptStr(2048),
  clientSecret: OptStr(4096),
  tokenEndpointAuthMethod: OptStr(128),
  authorizationEndpoint: OptStr(2048),
  tokenEndpoint: OptStr(2048),
  registrationEndpoint: OptStr(2048),
  registeredRedirectUri: OptStr(2048),
  resource: OptStr(2048),
  headersBoundUrl: OptStr(2048),
  headers: z.record(z.string().min(1).max(256), z.string().max(16_384)).optional(),
  env: z.record(z.string().min(1).max(256), z.string().max(16_384)).optional(),
});
export type McpVaultEntryPayload = z.infer<typeof McpVaultEntrySchema>;

export const SyncedMcpSecretItemSchema = z.strictObject({
  serviceId: z.string().trim().regex(MCP_SERVICE_ID_RE),
  secretPayload: McpVaultEntrySchema.optional(),
  updatedAt: IsoTimestampSchema,
  deleted: z.boolean().optional(),
  explicit: z.boolean().optional(),
});
export type SyncedMcpSecretItem = z.infer<typeof SyncedMcpSecretItemSchema>;

export const SyncItemMetaSchema = z.object({
  updatedAt: IsoTimestampSchema,
  hash: OptStr(64),
  deleted: z.boolean().optional(),
  explicit: z.boolean().optional(),
});
export type SyncItemMeta = z.infer<typeof SyncItemMetaSchema>;

export const ApiKeyProvidersSyncBundleSchema = z.strictObject({
  version: z.literal(CREDENTIAL_BUNDLE_VERSION),
  exportedAt: IsoTimestampSchema.optional(),
  items: z.array(z.unknown()).max(500).default([]),
  knownMeta: z.record(z.string(), SyncItemMetaSchema).optional(),
});
export type ApiKeyProvidersSyncBundle = z.infer<typeof ApiKeyProvidersSyncBundleSchema>;

export const McpVaultSyncBundleSchema = z.strictObject({
  version: z.literal(CREDENTIAL_BUNDLE_VERSION),
  exportedAt: IsoTimestampSchema.optional(),
  items: z.array(z.unknown()).max(500).default([]),
  remoteServices: z.array(z.unknown()).max(500).optional(),
  clearHeaderIds: z.array(z.string().trim().regex(MCP_SERVICE_ID_RE)).max(500).optional(),
  knownMeta: z.record(z.string(), SyncItemMetaSchema).optional(),
});
export type McpVaultSyncBundle = z.infer<typeof McpVaultSyncBundleSchema>;

export interface BundleApplyResult {
  applied: number;
  skipped: number;
  rejected: number;
  cleared?: number;
  appliedMcpServices?: number;
  mcpConflicts?: number;
  remoteSkipped?: number;
  remoteRejected?: number;
  nextMeta: Record<string, SyncItemMeta>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

export const maskCredentialKeyHint = maskApiKeyHint;

export function isForbiddenTopLevelCredentialKey(key: string): boolean {
  return FORBIDDEN_TOP_LEVEL_KEYS.has(key.trim().toLowerCase().replace(/-/g, "_")) || FORBIDDEN_CREDENTIAL_ID_RE.test(key);
}

export function canonicalHash(value: unknown): string {
  const sortDeep = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortDeep)
      : isPlainObject(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]))
        : v;
  return createHash("sha256").update(JSON.stringify(sortDeep(value))).digest("hex");
}

export const nextMonotonicIso = (prevIso?: string, preferredMs = Date.now()): string => {
  const prevMs = prevIso ? Date.parse(prevIso) : NaN;
  return new Date(Number.isFinite(prevMs) && preferredMs <= prevMs ? prevMs + 1 : preferredMs).toISOString();
};

export const isNewerTimestamp = (incomingIso: string, localIso?: string): boolean => {
  if (!localIso) return true;
  const inc = Date.parse(incomingIso);
  const loc = Date.parse(localIso);
  return Number.isFinite(inc) && (!Number.isFinite(loc) || inc > loc);
};

export function maxIsoTimestamp(...isos: Array<string | undefined>): string | undefined {
  let bestIso: string | undefined;
  let bestMs = -Infinity;
  for (const iso of isos) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

export function stripMcpEntryEnv(entry: McpVaultEntryPayload): McpVaultEntryPayload | null {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k === "env" || v === undefined) continue;
    if (k === "headers" && (!isPlainObject(v) || Object.keys(v).length === 0)) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? (out as McpVaultEntryPayload) : null;
}

export function isSafeMcpPayload(payload: McpVaultEntryPayload): boolean {
  for (const rawUrl of [
    payload.authorizationEndpoint,
    payload.tokenEndpoint,
    payload.registrationEndpoint,
    payload.registeredRedirectUri,
    payload.resource,
  ]) {
    if (!rawUrl) continue;
    if (FORBIDDEN_CREDENTIAL_VALUE_RE.test(rawUrl) || FORBIDDEN_CREDENTIAL_ID_RE.test(rawUrl)) return false;
    try {
      if (FORBIDDEN_URL_HOST_RE.test(new URL(rawUrl).hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  for (const tok of [payload.accessToken, payload.refreshToken, payload.clientSecret, payload.clientId, payload.scope]) {
    if (tok && FORBIDDEN_CREDENTIAL_VALUE_RE.test(tok)) return false;
  }
  for (const [k, v] of Object.entries(payload.headers ?? {})) {
    if (
      FORBIDDEN_MCP_HEADERS.has(k.trim().toLowerCase()) ||
      FORBIDDEN_CREDENTIAL_ID_RE.test(k) ||
      FORBIDDEN_CREDENTIAL_VALUE_RE.test(v)
    ) {
      return false;
    }
  }
  for (const [k, v] of Object.entries(payload.env ?? {})) {
    if (FORBIDDEN_CREDENTIAL_ID_RE.test(k) || FORBIDDEN_CREDENTIAL_VALUE_RE.test(v)) return false;
  }
  return true;
}

export function validateMcpSecretItem(raw: unknown): SyncedMcpSecretItem | null {
  const parsed = SyncedMcpSecretItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const serviceId = item.serviceId.trim();
  if (FORBIDDEN_CREDENTIAL_ID_RE.test(serviceId)) return null;
  if (item.deleted) {
    return { serviceId, updatedAt: item.updatedAt, deleted: true, ...(item.explicit ? { explicit: true } : {}) };
  }
  if (!item.secretPayload || !Object.keys(item.secretPayload).length || !isSafeMcpPayload(item.secretPayload)) {
    return null;
  }
  return { serviceId, secretPayload: item.secretPayload, updatedAt: item.updatedAt };
}

const MIN_MCP_SECRET_LEN = 8;
const BENIGN_MCP_VALUES_RE =
  /^(?:true|false|null|undefined|yes|no|on|off|none|default|auto|info|debug|warn|error|v\d+|prod|production|dev|development|staging|test|local|localhost|utf-?8|json|text|sse|http|https|stdio|us-east-\d+|us-west-\d+|eu-west-\d+|ap-[a-z]+-\d+|\d{4}-\d{2}-\d{2})$/i;
const EXPLICIT_MCP_SECRET_PREFIX_RE = /^(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ|syn_|sntr[ysu]_|(?:cog|new1)_|-----BEGIN)/i;
const SENSITIVE_MCP_KEY_RE =
  /(?:authorization|cookie|token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)/i;

export function collectMcpRedactionSecrets(
  entry: McpVaultEntryPayload,
  out: Set<string>,
  opts?: { includeBroadEnvHeaders?: boolean },
): void {
  const push = (value: unknown, key?: string) => {
    if (typeof value !== "string" || !value) return;
    const trimmed = value.trim();
    const bearer = /^\s*Bearer\s+(.+)$/i.exec(trimmed);
    if (bearer) {
      const tokenPart = bearer[1].trim();
      if (tokenPart.length >= MIN_MCP_SECRET_LEN && !BENIGN_MCP_VALUES_RE.test(tokenPart)) out.add(tokenPart);
      if (trimmed.length >= MIN_MCP_SECRET_LEN) out.add(trimmed);
      return;
    }
    if (trimmed.length < MIN_MCP_SECRET_LEN || BENIGN_MCP_VALUES_RE.test(trimmed)) return;
    if (key === undefined || isSensitiveKey(key) || SENSITIVE_MCP_KEY_RE.test(key) || EXPLICIT_MCP_SECRET_PREFIX_RE.test(trimmed)) {
      out.add(trimmed);
      return;
    }
    // Broad env/header masking is strictly scoped to per-service diagnostics, never global redaction.
    if (opts?.includeBroadEnvHeaders && !/^\d+$/.test(trimmed)) {
      out.add(trimmed);
    }
  };
  for (const field of [entry.accessToken, entry.refreshToken, entry.clientSecret]) push(field);
  if (isPlainObject(entry.headers)) {
    for (const [k, v] of Object.entries(entry.headers)) push(v, k);
  }
  if (isPlainObject(entry.env)) {
    for (const [k, v] of Object.entries(entry.env)) push(v, k);
  }
}

export function registerMcpPayloadRedactionSecrets(entries: Iterable<McpVaultEntryPayload>): void {
  const vals = new Set<string>();
  for (const entry of entries) {
    collectMcpRedactionSecrets(entry, vals, { includeBroadEnvHeaders: false });
  }
  if (vals.size) registerRedactionSecrets(vals);
}

export function writePrivateAtomicSync(
  filePath: string,
  content: string,
  opts?: number | { mode?: number; protectDir?: boolean },
): void {
  const mode = typeof opts === "number" ? opts : (opts?.mode ?? 0o600);
  const protectDir = typeof opts === "number" ? true : opts?.protectDir !== false;
  const dir = path.dirname(filePath);
  if (protectDir) protectedDirectory(dir);
  else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      /* Directory fsync unsupported on some filesystems. */
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function resolveCredentialStorePaths(dataDir: string, mcpDirOverride?: string) {
  const root = path.resolve(dataDir);
  const gatewayDir = path.join(root, "account-gateway");
  const secretsDir = path.join(root, "secrets");
  const mcpDir = mcpDirOverride ? path.resolve(mcpDirOverride) : path.join(gatewayDir, "mcp");
  const apiMetaFile = path.join(gatewayDir, "api-key-providers.json");
  return {
    root,
    gatewayDir,
    secretsDir,
    mcpDir,
    mcpScopeDir: path.dirname(mcpDir),
    apiMetaFile,
    apiTombstonesFile: path.join(gatewayDir, "api-key-providers.tombstones.json"),
    apiSecretsFile: path.join(secretsDir, "api-key-providers.enc.json"),
    apiSecretsFormatFile: path.join(secretsDir, "api-key-providers.format.json"),
    apiLockFile: `${apiMetaFile}.lock`,
    mcpVaultFile: path.join(mcpDir, "vault.json"),
    mcpLockFile: path.join(mcpDir, "vault.lock"),
  };
}

export interface CredentialKeyCacheRef {
  key?: Buffer;
}

function loadOwnerKey(
  dataDir: string,
  kind: "apiKey" | "mcp",
  existingCiphertext: boolean,
  opts?: { mcpDir?: string; ensureDir?: boolean; keyCache?: CredentialKeyCacheRef },
): Buffer {
  if (opts?.keyCache?.key) return opts.keyCache.key;
  const p = resolveCredentialStorePaths(dataDir, opts?.mcpDir);
  let key: Buffer;
  if (kind === "apiKey") {
    if (opts?.ensureDir !== false) protectedDirectory(p.secretsDir);
    key = new ProtectedKeyStore({
      dataDir: p.root,
      purpose: "api-key-providers",
      scope: path.resolve(p.secretsDir),
      existingCiphertext,
    }).loadOrCreateProtectedKey();
  } else {
    if (opts?.ensureDir !== false) protectedDirectory(p.mcpDir);
    key = new ProtectedKeyStore({
      dataDir: p.root,
      purpose: "mcp-vault",
      scope: p.mcpScopeDir,
      legacyPointerPath: path.join(p.mcpDir, "vault.key"),
      legacyPaths: [path.join(p.mcpDir, "mcp-seal.json")],
      existingCiphertext,
    }).loadOrCreateProtectedKey();
  }
  if (opts?.keyCache) opts.keyCache.key = key;
  return key;
}

function readProtectedSealedBytes(filePath: string, strictDirCheck: boolean): Buffer | undefined {
  if (strictDirCheck) {
    const dir = fs.lstatSync(path.dirname(filePath), { throwIfNoEntry: false });
    if (!dir) return undefined;
    if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) {
      throw new Error("Protected credential directory unavailable");
    }
    if (dir.mode & 0o077) {
      if (fs.lstatSync(filePath, { throwIfNoEntry: false })) {
        throw new Error("Protected credential directory permissions too broad");
      }
      return undefined;
    }
  }
  return readProtectedFile(filePath, true);
}

function readSealedJson(
  dataDir: string,
  kind: "apiKey" | "mcp",
  filePath: string,
  aad: Buffer,
  opts?: { mcpDir?: string; strictDirCheck?: boolean; keyCache?: CredentialKeyCacheRef },
): { data: unknown; mtimeMs: number; raw: Buffer } | null {
  const raw = readProtectedSealedBytes(filePath, Boolean(opts?.strictDirCheck));
  if (!raw?.length) return null;
  const box = SecretBoxSchema.parse(JSON.parse(raw.toString("utf8")));
  if (!Buffer.from(box.data, "base64").length) {
    throw new Error("Invalid empty sealed credential payload");
  }
  const key = loadOwnerKey(dataDir, kind, true, {
    mcpDir: opts?.mcpDir,
    ensureDir: !opts?.strictDirCheck,
    keyCache: opts?.keyCache,
  });
  return {
    data: JSON.parse(unsealGcm(key, box, aad).toString("utf8")),
    mtimeMs: fs.statSync(filePath).mtimeMs,
    raw,
  };
}

function writeSealedJson(
  dataDir: string,
  kind: "apiKey" | "mcp",
  filePath: string,
  aad: Buffer,
  payload: unknown,
  opts?: { mcpDir?: string; keyCache?: CredentialKeyCacheRef },
): void {
  const sealed = sealGcm(
    loadOwnerKey(dataDir, kind, fs.existsSync(filePath), opts),
    JSON.stringify(payload),
    aad,
  );
  writePrivateAtomicSync(
    filePath,
    JSON.stringify({ v: 1, nonce: sealed.nonceB64, tag: sealed.tagB64, data: sealed.dataB64 }),
  );
}

const MAX_API_TOMBSTONES = 500;

export function hasApiKeyProviderSecretsFile(dataDir: string): boolean {
  return fs.existsSync(resolveCredentialStorePaths(dataDir).apiSecretsFile);
}

export function readApiKeyTombstonesUnlocked(dataDir: string): Record<string, string> {
  const p = resolveCredentialStorePaths(dataDir);
  if (!fs.existsSync(p.apiTombstonesFile)) return {};
  try {
    const raw = fs.readFileSync(p.apiTombstonesFile, "utf8");
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [id, ts] of Object.entries(parsed)) {
      if (typeof ts === "string" && Number.isFinite(Date.parse(ts)) && APIKEY_PROVIDER_ID_RE.test(id)) {
        out[id] = ts;
      }
    }
    return out;
  } catch (err) {
    console.warn("[CredentialBundleOwner] 读取 API Key 墓碑文件失败（已回退空映射）:", err instanceof Error ? err.message : String(err));
    return {};
  }
}

export function writeApiKeyTombstonesUnlocked(dataDir: string, tombstones: Record<string, string>): void {
  const p = resolveCredentialStorePaths(dataDir);
  const entries = Object.entries(tombstones)
    .filter(([id, ts]) => APIKEY_PROVIDER_ID_RE.test(id) && Number.isFinite(Date.parse(ts)))
    .sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))
    .slice(0, MAX_API_TOMBSTONES);
  if (!entries.length) {
    fs.rmSync(p.apiTombstonesFile, { force: true });
    return;
  }
  writePrivateAtomicSync(p.apiTombstonesFile, JSON.stringify(Object.fromEntries(entries), null, 2));
}

export function readApiKeyProviderMetadataUnlocked(dataDir: string): ApiKeyProviderPublic[] {
  const p = resolveCredentialStorePaths(dataDir);
  const raw = fs.existsSync(p.apiMetaFile) ? fs.readFileSync(p.apiMetaFile, "utf8") : "";
  if (!raw.trim()) return [];
  const parsedJson = JSON.parse(raw) as unknown;
  const direct = MetadataStoreSchema.safeParse(parsedJson);
  if (direct.success) return direct.data.providers;
  if (isPlainObject(parsedJson) && Array.isArray(parsedJson.providers)) {
    const recovered: ApiKeyProviderPublic[] = [];
    for (const item of parsedJson.providers) {
      const checked = ApiKeyProviderPublic.safeParse(item);
      if (checked.success) {
        recovered.push(checked.data);
      } else {
        console.warn("[CredentialBundleOwner] skipping unrecognized api-key provider entry during forward-compat read");
      }
    }
    return recovered;
  }
  return MetadataStoreSchema.parse(parsedJson).providers;
}

export function writeApiKeyProviderMetadataUnlocked(
  dataDir: string,
  providers: readonly ApiKeyProviderPublic[],
): void {
  const p = resolveCredentialStorePaths(dataDir);
  let existingRaw: unknown;
  if (fs.existsSync(p.apiMetaFile)) {
    const rawText = fs.readFileSync(p.apiMetaFile, "utf8").trim();
    if (rawText) existingRaw = JSON.parse(rawText) as unknown;
  }
  const merged = mergeApiKeyMetadataStoreWithPreserved(providers, existingRaw);
  writePrivateAtomicSync(p.apiMetaFile, JSON.stringify(merged, null, 2));
}

export function readApiKeyGroupPoliciesUnlocked(dataDir: string): Record<string, ApiKeyGroupPolicy> {
  const p = resolveCredentialStorePaths(dataDir);
  const raw = fs.existsSync(p.apiMetaFile) ? fs.readFileSync(p.apiMetaFile, "utf8").trim() : "";
  return resolveEffectiveApiKeyGroupPolicies(raw ? parseStoredApiKeyGroupPolicies(JSON.parse(raw)) : {});
}

export function writeApiKeyGroupPoliciesUnlocked(
  dataDir: string,
  groupPolicies: Readonly<Record<string, ApiKeyGroupPolicy>>,
): void {
  const p = resolveCredentialStorePaths(dataDir);
  const existingRaw = fs.existsSync(p.apiMetaFile) ? JSON.parse(fs.readFileSync(p.apiMetaFile, "utf8").trim() || "{}") : undefined;
  const merged = mergeApiKeyMetadataStoreWithPreserved(readApiKeyProviderMetadataUnlocked(dataDir), existingRaw, groupPolicies);
  writePrivateAtomicSync(p.apiMetaFile, JSON.stringify(merged, null, 2));
}

export function readApiKeyProviderSecretEntriesUnlocked(
  dataDir: string,
  providersMeta?: readonly Pick<ApiKeyProviderPublic, "providerId" | "keys">[],
): Record<string, StoredApiKeySecretEntry[]> {
  const p = resolveCredentialStorePaths(dataDir);
  const sealed = readSealedJson(dataDir, "apiKey", p.apiSecretsFile, APIKEY_AAD);
  const entriesByProvider = sealed
    ? parseStoredApiKeySecretEntries(sealed.data, providersMeta ?? readApiKeyProviderMetadataUnlocked(dataDir))
    : {};
  registerRedactionSecrets(collectAllStoredSecretValues(entriesByProvider));
  return entriesByProvider;
}

export function writeApiKeyProviderSecretEntriesUnlocked(
  dataDir: string,
  entriesByProvider: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
): void {
  const p = resolveCredentialStorePaths(dataDir);
  registerRedactionSecrets(collectAllStoredSecretValues(entriesByProvider));
  const existingSealed = readSealedJson(dataDir, "apiKey", p.apiSecretsFile, APIKEY_AAD);
  const preserved = existingSealed ? parseStoredApiKeySecretEntriesWithPreserved(existingSealed.data).preserved : null;
  const serialized = serializeStoredApiKeySecretEntries(entriesByProvider, preserved);
  writeSealedJson(dataDir, "apiKey", p.apiSecretsFile, APIKEY_AAD, serialized);
  const secretsSha256 = createHash("sha256").update(fs.readFileSync(p.apiSecretsFile)).digest("hex");
  const providerIds: string[] = [];
  const multiOrExtendedIds: string[] = [];
  for (const [rawId, val] of Object.entries(serialized)) {
    const pid = rawId.trim().toLowerCase();
    if (typeof val !== "string") {
      multiOrExtendedIds.push(pid || rawId);
      providerIds.push(pid || rawId);
    } else if (val.trim().length > 0) {
      providerIds.push(pid);
    }
  }
  writePrivateAtomicSync(
    p.apiSecretsFormatFile,
    JSON.stringify({
      version: 1,
      secretsSha256,
      hasMultiKeyOrExtended: multiOrExtendedIds.length > 0,
      multiOrExtendedIds: multiOrExtendedIds.sort(),
      providerIds: providerIds.sort(),
    }),
  );
}

export function readApiKeyProviderSecretsUnlocked(dataDir: string): Record<string, string> {
  const providersMeta = readApiKeyProviderMetadataUnlocked(dataDir);
  const entriesByProvider = readApiKeyProviderSecretEntriesUnlocked(dataDir, providersMeta);
  return extractPrimarySecretMap(entriesByProvider, providersMeta);
}

export function writeApiKeyProviderSecretsUnlocked(
  dataDir: string,
  secrets: Record<string, string>,
): void {
  const entriesByProvider: Record<string, StoredApiKeySecretEntry[]> = {};
  for (const [providerId, val] of Object.entries(secrets)) {
    const trimmed = val.trim();
    if (trimmed) entriesByProvider[providerId] = [{ id: "default", apiKey: trimmed }];
  }
  writeApiKeyProviderSecretEntriesUnlocked(dataDir, entriesByProvider);
}

function readApiKeyStoreUnlocked(dataDir: string): {
  providers: ApiKeyProviderPublic[];
  secrets: Record<string, string>;
  multiSecrets: Record<string, StoredApiKeySecretEntry[]>;
} {
  const providers = readApiKeyProviderMetadataUnlocked(dataDir);
  const multiSecrets = readApiKeyProviderSecretEntriesUnlocked(dataDir, providers);
  return {
    providers,
    secrets: extractPrimarySecretMap(multiSecrets, providers),
    multiSecrets,
  };
}

function writeApiKeyStoreUnlocked(
  dataDir: string,
  providers: ApiKeyProviderPublic[],
  multiSecrets: Readonly<Record<string, readonly StoredApiKeySecretEntry[]>>,
): void {
  writeApiKeyProviderSecretEntriesUnlocked(dataDir, multiSecrets);
  writeApiKeyProviderMetadataUnlocked(dataDir, providers);
}

export interface McpVaultReadCache {
  raw: Buffer;
  mtimeMs: number;
  entries: Map<string, McpVaultEntryPayload>;
}

export interface ReadMcpVaultOptions {
  mcpDir?: string;
  strictDirCheck?: boolean;
  cached?: McpVaultReadCache;
  keyCache?: CredentialKeyCacheRef;
}

export interface WriteMcpVaultOptions {
  mcpDir?: string;
  keyCache?: CredentialKeyCacheRef;
}

export function readMcpVaultUnlocked(
  dataDir: string,
  opts?: string | ReadMcpVaultOptions,
): { entries: Map<string, McpVaultEntryPayload>; mtimeMs: number; raw?: Buffer } {
  const normalized: ReadMcpVaultOptions = typeof opts === "string" ? { mcpDir: opts } : (opts ?? {});
  const p = resolveCredentialStorePaths(dataDir, normalized.mcpDir);
  if (normalized.cached) {
    const raw = readProtectedSealedBytes(p.mcpVaultFile, Boolean(normalized.strictDirCheck));
    if (!raw?.length) return { entries: new Map(), mtimeMs: Date.now() };
    const mtimeMs = fs.statSync(p.mcpVaultFile).mtimeMs;
    if (normalized.cached.mtimeMs === mtimeMs && normalized.cached.raw.equals(raw)) {
      return { entries: structuredClone(normalized.cached.entries), mtimeMs, raw };
    }
  }
  const sealed = readSealedJson(dataDir, "mcp", p.mcpVaultFile, MCP_VAULT_AAD, {
    mcpDir: normalized.mcpDir,
    strictDirCheck: normalized.strictDirCheck,
    keyCache: normalized.keyCache,
  });
  const entries = new Map<string, McpVaultEntryPayload>();
  if (sealed) {
    if (!isPlainObject(sealed.data)) {
      throw new Error("Invalid MCP vault payload");
    }
    for (const [id, entry] of Object.entries(sealed.data)) {
      if (!isPlainObject(entry)) continue;
      const checked = McpVaultEntrySchema.safeParse(entry);
      entries.set(id, checked.success ? checked.data : ({ ...entry } as McpVaultEntryPayload));
    }
  }
  registerMcpPayloadRedactionSecrets(entries.values());
  return { entries, mtimeMs: sealed?.mtimeMs ?? Date.now(), ...(sealed ? { raw: sealed.raw } : {}) };
}

export function writeMcpVaultUnlocked(
  dataDir: string,
  entries: Map<string, McpVaultEntryPayload>,
  opts?: string | WriteMcpVaultOptions,
): void {
  const normalized: WriteMcpVaultOptions = typeof opts === "string" ? { mcpDir: opts } : (opts ?? {});
  const file = resolveCredentialStorePaths(dataDir, normalized.mcpDir).mcpVaultFile;
  registerMcpPayloadRedactionSecrets(entries.values());
  if (!entries.size) {
    fs.rmSync(file, { force: true });
    return;
  }
  writeSealedJson(dataDir, "mcp", file, MCP_VAULT_AAD, Object.fromEntries(entries), normalized);
}

export function readApiKeyProviderStoreSnapshot(dataDir: string): {
  providers: ApiKeyProviderPublic[];
  secrets: Record<string, string>;
  multiSecrets: Record<string, StoredApiKeySecretEntry[]>;
  tombstones: Record<string, string>;
} {
  const p = resolveCredentialStorePaths(dataDir);
  fs.mkdirSync(p.gatewayDir, { recursive: true, mode: 0o700 });
  return withBoundedFileLock(p.apiLockFile, () => ({
    ...readApiKeyStoreUnlocked(dataDir),
    tombstones: readApiKeyTombstonesUnlocked(dataDir),
  }));
}

export function readMcpVaultStoreSnapshot(
  dataDir: string,
  opts?: { mcpDir?: string },
): { entries: Map<string, McpVaultEntryPayload>; mtimeMs: number } {
  const p = resolveCredentialStorePaths(dataDir, opts?.mcpDir);
  protectedDirectory(p.mcpDir);
  return withBoundedFileLock(p.mcpLockFile, () => readMcpVaultUnlocked(dataDir, opts?.mcpDir));
}

/**
 * Single L2 owner handler for versioned API-key provider sync bundles.
 * Validates schema/version/timestamps/redlines, acquires bounded file lock,
 * seals via canonical secretBox (AES-256-GCM), writes atomically, and refreshes redaction registry.
 */
export function applyApiKeyProvidersSyncBundle(
  dataDir: string,
  rawBundle: unknown,
  opts?: { migrationGuard?: boolean },
): BundleApplyResult {
  const bundle = ApiKeyProvidersSyncBundleSchema.parse(rawBundle);
  const migrationGuard = opts?.migrationGuard ?? isUnifiedConfigInitialized(dataDir);
  const validItems: Array<{ item: SyncedApiKeyProviderItem; isLegacy9: boolean; explicit: boolean }> = [];
  let rejected = 0;
  for (const raw of bundle.items) {
    const validated = validateApiKeyProviderItem(raw);
    if (!validated) rejected += 1;
    else validItems.push({ item: validated, isLegacy9: isLegacy9FieldSyncInput(raw), explicit: isPlainObject(raw) && raw.explicit === true });
  }
  const p = resolveCredentialStorePaths(dataDir);
  fs.mkdirSync(p.gatewayDir, { recursive: true, mode: 0o700 });
  const nextMeta: Record<string, SyncItemMeta> = { ...(bundle.knownMeta ?? {}) };
  let applied = 0;
  let skipped = 0;

  if (validItems.length > 0) {
    withBoundedFileLock(p.apiLockFile, () => {
      const { providers, multiSecrets } = readApiKeyStoreUnlocked(dataDir);
      const tombstones = readApiKeyTombstonesUnlocked(dataDir);
      const byId = new Map(providers.map((row) => [row.providerId, row]));
      let storeDirty = false;
      let tombstonesDirty = false;
      for (const { item, isLegacy9, explicit } of validItems) {
        const existing = byId.get(item.providerId);
        const existingSecrets = multiSecrets[item.providerId] ?? [];
        const tombstoneTs = tombstones[item.providerId];
        const baselineTs = maxIsoTimestamp(existing?.updatedAt, tombstoneTs, nextMeta[item.providerId]?.updatedAt);
        const isNewer = isNewerTimestamp(item.updatedAt, baselineTs);
        const canCompleteDegraded =
          !isNewer &&
          canCompleteDegradedLegacy9Provider({
            incoming: item,
            incomingIsLegacy9: isLegacy9,
            existing,
            existingSecrets,
            tombstoneTs,
            knownMeta: nextMeta[item.providerId],
          });
        if (!isNewer && !canCompleteDegraded) {
          if (tombstoneTs && (!existing || isNewerTimestamp(tombstoneTs, existing.updatedAt)) && isNewerTimestamp(tombstoneTs, nextMeta[item.providerId]?.updatedAt)) {
            nextMeta[item.providerId] = { updatedAt: tombstoneTs, deleted: true, explicit: true };
          }
          skipped += 1;
          continue;
        }
        if (item.deleted) {
          const hasLiveLocal = Boolean(existing || Object.hasOwn(multiSecrets, item.providerId));
          if (migrationGuard && !explicit && hasLiveLocal) {
            console.warn(`[CredentialBundleOwner] 迁移保护已忽略非显式 API Key 删除墓碑: ${item.providerId}`);
            skipped += 1;
            continue;
          }
          if (hasLiveLocal) {
            byId.delete(item.providerId);
            delete multiSecrets[item.providerId];
            storeDirty = true;
          }
          tombstones[item.providerId] = item.updatedAt;
          tombstonesDirty = true;
          nextMeta[item.providerId] = { updatedAt: item.updatedAt, deleted: true, ...(explicit ? { explicit: true } : {}) };
          applied += 1;
          continue;
        }
        const sameOrigin = existing ? isSameProviderOrigin(existing.baseUrl, item.baseUrl) : true;
        const preserveLocalExtended = Boolean(
          sameOrigin &&
            isLegacy9 &&
            existing &&
            (existing.group !== undefined ||
              existing.autoRotate !== undefined ||
              existing.urgencyTier !== undefined ||
              existing.requiresNonUsNode !== undefined ||
              existing.skipReason !== undefined ||
              existingSecrets.length > 1 ||
              (existing.keys?.length ?? 0) > 0),
        );
        const storageState =
          preserveLocalExtended && existing
            ? mergeLegacy9FieldStorageState(item.apiKey, existing, existingSecrets, item.baseUrl)
            : buildSyncedProviderStorageState(item);
        if (storageState.secretEntries.length > 0) multiSecrets[item.providerId] = storageState.secretEntries;
        else delete multiSecrets[item.providerId];
        const models = item.models.map((m) => ({
          ...m,
          vendor:
            m.vendor?.trim() ||
            inferApiKeyModelVendor({
              id: m.id,
              displayName: m.displayName,
              providerDisplayName: item.displayName,
            }),
        }));
        const effectiveGroup = preserveLocalExtended ? existing?.group : item.group;
        const effectiveAutoRotate = preserveLocalExtended ? existing?.autoRotate : item.autoRotate;
        const effectiveUrgency = preserveLocalExtended ? existing?.urgencyTier : item.urgencyTier;
        const effectiveNonUs = preserveLocalExtended ? existing?.requiresNonUsNode : item.requiresNonUsNode;
        const effectiveSkipReason = preserveLocalExtended ? existing?.skipReason : item.skipReason;
        const effectiveEnabled =
          preserveLocalExtended && existing?.group === "pure_labor" ? existing.enabled : item.enabled;
        const effectiveHeaders =
          existing && !sameOrigin
            ? stripCarriedOverCredentialHeaders(existing.defaultHeaders, item.defaultHeaders)
            : item.defaultHeaders;
        byId.set(
          item.providerId,
          ApiKeyProviderPublic.parse({
            providerId: item.providerId,
            displayName: item.displayName,
            baseUrl: item.baseUrl,
            enabled: effectiveEnabled,
            hasApiKey: storageState.hasApiKey,
            ...(storageState.keyHint ? { keyHint: storageState.keyHint } : {}),
            ...(storageState.publicKeys ? { keys: storageState.publicKeys } : {}),
            ...(storageState.keyCount !== undefined ? { keyCount: storageState.keyCount } : {}),
            ...(storageState.activeKeyCount !== undefined ? { activeKeyCount: storageState.activeKeyCount } : {}),
            ...(effectiveGroup ? { group: effectiveGroup } : {}),
            ...(effectiveAutoRotate !== undefined ? { autoRotate: effectiveAutoRotate } : {}),
            ...(effectiveUrgency ? { urgencyTier: effectiveUrgency } : {}),
            ...(effectiveNonUs !== undefined ? { requiresNonUsNode: effectiveNonUs } : {}),
            ...(effectiveSkipReason ? { skipReason: effectiveSkipReason } : {}),
            models,
            ...(effectiveHeaders ? { defaultHeaders: effectiveHeaders } : {}),
            createdAt: existing?.createdAt ?? item.updatedAt,
            updatedAt: item.updatedAt,
            ...(sameOrigin && existing?.lastFetchedAt ? { lastFetchedAt: existing.lastFetchedAt } : {}),
          }),
        );
        if (Object.hasOwn(tombstones, item.providerId)) {
          delete tombstones[item.providerId];
          tombstonesDirty = true;
        }
        nextMeta[item.providerId] = { updatedAt: item.updatedAt, deleted: false };
        storeDirty = true;
        applied += 1;
      }
      if (storeDirty) writeApiKeyStoreUnlocked(dataDir, [...byId.values()], multiSecrets);
      if (tombstonesDirty) writeApiKeyTombstonesUnlocked(dataDir, tombstones);
    });
  }

  return { applied, skipped, rejected, nextMeta };
}

function validateMcpRemoteServiceItem(raw: unknown): {
  item: SyncedMcpRemoteServiceItem;
  displayUrl?: string;
  origin?: string;
} | null {
  const parsed = SyncedMcpRemoteServiceItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const serviceId = item.serviceId.trim();
  if (FORBIDDEN_CREDENTIAL_ID_RE.test(serviceId) || (item.name && FORBIDDEN_CREDENTIAL_ID_RE.test(item.name))) {
    return null;
  }
  if (item.deleted) {
    return { item: { serviceId, updatedAt: item.updatedAt, deleted: true, ...(item.explicit ? { explicit: true } : {}) } };
  }
  if (!item.transport || !item.url) return null;
  const checked = validateSyncableRemoteMcpUrl(item.url);
  if (!checked.ok) return null;
  return {
    item: { ...item, serviceId, url: checked.url },
    displayUrl: checked.displayUrl,
    origin: checked.origin,
  };
}

function applyRemoteMcpServicesMerge(
  dataDir: string,
  rawServices: unknown[],
  opts?: { mcpDir?: string; migrationGuard?: boolean },
): {
  remoteRejected: number;
  remoteSkipped: number;
  appliedMcpServices: number;
  mcpConflicts: number;
  crossOriginClearedIds: string[];
} {
  const migrationGuard = opts?.migrationGuard ?? isUnifiedConfigInitialized(dataDir);
  let remoteRejected = 0;
  let remoteSkipped = 0;
  let appliedMcpServices = 0;
  let mcpConflicts = 0;
  const validRemoteMcp: Array<{ item: SyncedMcpRemoteServiceItem; displayUrl?: string; origin?: string }> = [];
  for (const raw of rawServices) {
    const v = validateMcpRemoteServiceItem(raw);
    if (!v) remoteRejected += 1;
    else validRemoteMcp.push(v);
  }
  const crossOriginClearedIds = new Set<string>();
  if (!validRemoteMcp.length) {
    return { remoteRejected, remoteSkipped, appliedMcpServices, mcpConflicts, crossOriginClearedIds: [] };
  }

  mutateMcpRemoteSyncRecord(dataDir, (syncRec) => {
    const localById = new Map(syncRec.localCatalog.map((c) => [c.id, c]));
    const nextMeta = { ...syncRec.remoteMeta };
    const nextConflicts = { ...syncRec.conflicts };
    let syncDirty = false;
    mutateMcpOverrides(
      dataDir,
      (overrides) => {
        const nextOverrides = {
          enabled: { ...overrides.enabled },
          ...(overrides.allowWrite ? { allowWrite: { ...overrides.allowWrite } } : {}),
          fields: { ...overrides.fields },
          services: [...overrides.services],
        };
        let ovDirty = false;
        for (const { item, displayUrl, origin } of validRemoteMcp) {
          const id = item.serviceId;
          const prevMeta = nextMeta[id];
          if (!isNewerTimestamp(item.updatedAt, prevMeta?.updatedAt)) {
            remoteSkipped += 1;
            continue;
          }
          if (item.deleted && migrationGuard && !item.explicit) {
            console.warn(`[CredentialBundleOwner] 迁移保护已忽略非显式远端 MCP 服务删除墓碑: ${id}`);
            remoteSkipped += 1;
            continue;
          }
          const localItem = localById.get(id);
          const existingCustomIdx = nextOverrides.services.findIndex((s) => s.id === id);
          const existingCustom = existingCustomIdx >= 0 ? nextOverrides.services[existingCustomIdx] : undefined;
          const isLocalNonRemote =
            (localItem && (localItem.transport === "stdio" || localItem.transport === "bridge")) ||
            (existingCustom && existingCustom.transport !== "http" && existingCustom.transport !== "sse");
          if (isLocalNonRemote) {
            if (item.deleted) {
              if (nextConflicts[id]) {
                delete nextConflicts[id];
                syncDirty = true;
              }
              nextMeta[id] = { updatedAt: item.updatedAt, deleted: true, ...(item.explicit ? { explicit: true } : {}) };
            } else {
              nextConflicts[id] = {
                localTransport: "stdio",
                remoteTransport: item.transport!,
                remoteUrl: displayUrl!,
                remoteEnabled: item.enabled !== false,
                updatedAt: item.updatedAt,
              };
              nextMeta[id] = { updatedAt: item.updatedAt, deleted: false };
              mcpConflicts += 1;
            }
            syncDirty = true;
            appliedMcpServices += 1;
            continue;
          }
          const existingUrl =
            nextOverrides.fields[id]?.url ??
            (existingCustom ? existingCustom.url : localItem?.url);
          if (existingUrl) {
            try {
              const oldOrigin = new URL(existingUrl).origin;
              if (item.deleted || (origin && oldOrigin !== origin)) crossOriginClearedIds.add(id);
            } catch {
              crossOriginClearedIds.add(id);
            }
          }
          if (nextConflicts[id]) {
            delete nextConflicts[id];
            syncDirty = true;
          }
          if (item.deleted) {
            if (existingCustomIdx >= 0) {
              nextOverrides.services.splice(existingCustomIdx, 1);
              ovDirty = true;
            }
            if (localItem && localItem.source !== "custom") {
              nextOverrides.enabled[id] = false;
              ovDirty = true;
            } else if (Object.hasOwn(nextOverrides.enabled, id)) {
              delete nextOverrides.enabled[id];
              ovDirty = true;
            }
            if (Object.hasOwn(nextOverrides.fields, id)) {
              delete nextOverrides.fields[id];
              ovDirty = true;
            }
            if (nextOverrides.allowWrite && Object.hasOwn(nextOverrides.allowWrite, id)) {
              delete nextOverrides.allowWrite[id];
              if (Object.keys(nextOverrides.allowWrite).length === 0) delete nextOverrides.allowWrite;
              ovDirty = true;
            }
            nextMeta[id] = { updatedAt: item.updatedAt, deleted: true, ...(item.explicit ? { explicit: true } : {}) };
          } else {
            if (localItem && localItem.source !== "custom") {
              nextOverrides.fields[id] = {
                ...nextOverrides.fields[id],
                transport: item.transport,
                url: item.url,
                ...(item.description !== undefined ? { description: item.description } : {}),
              };
              if (item.enabled !== undefined) nextOverrides.enabled[id] = item.enabled;
              ovDirty = true;
            } else {
              const nextSvc = {
                ...(existingCustom ?? {}),
                id,
                name: item.name || (existingCustom ? existingCustom.name : id),
                ...(item.description !== undefined
                  ? { description: item.description }
                  : existingCustom?.description !== undefined
                    ? { description: existingCustom.description }
                    : {}),
                transport: item.transport!,
                url: item.url!,
                enabled: item.enabled ?? (existingCustom ? existingCustom.enabled : true),
                ...(existingCustom?.allowWrite !== undefined ? { allowWrite: existingCustom.allowWrite } : {}),
              };
              if (existingCustomIdx >= 0) nextOverrides.services[existingCustomIdx] = nextSvc;
              else nextOverrides.services.push(nextSvc);
              if (item.enabled !== undefined) nextOverrides.enabled[id] = item.enabled;
              ovDirty = true;
            }
            const hash = canonicalHash({
              serviceId: id,
              ...(item.name ? { name: item.name } : {}),
              ...(item.description !== undefined ? { description: item.description } : {}),
              transport: item.transport,
              url: item.url,
              enabled: item.enabled ?? true,
            });
            nextMeta[id] = { updatedAt: item.updatedAt, hash, deleted: false };
          }
          syncDirty = true;
          appliedMcpServices += 1;
        }
        return { ...(ovDirty ? { next: nextOverrides } : {}), value: undefined };
      },
      opts,
    );
    return { ...(syncDirty ? { next: { ...syncRec, conflicts: nextConflicts, remoteMeta: nextMeta } } : {}), value: undefined };
  });

  return {
    remoteRejected,
    remoteSkipped,
    appliedMcpServices,
    mcpConflicts,
    crossOriginClearedIds: [...crossOriginClearedIds],
  };
}

/**
 * Single L2 owner handler for versioned MCP vault sync bundles.
 * Merges remote HTTP/SSE service definitions into overrides.json, validates schema/version/timestamps/redlines,
 * acquires bounded file lock, skips local stdio/bridge services and strips machine-local env,
 * clears cross-origin headers if requested, seals via canonical secretBox,
 * writes atomically, and refreshes redaction registry.
 */
export function applyMcpVaultSyncBundle(
  dataDir: string,
  rawBundle: unknown,
  opts?: { mcpDir?: string; migrationGuard?: boolean },
): BundleApplyResult {
  const bundle = McpVaultSyncBundleSchema.parse(rawBundle);
  const migrationGuard = opts?.migrationGuard ?? isUnifiedConfigInitialized(dataDir);
  const remoteRes = bundle.remoteServices?.length
    ? applyRemoteMcpServicesMerge(dataDir, bundle.remoteServices, { ...opts, migrationGuard })
    : { remoteRejected: 0, remoteSkipped: 0, appliedMcpServices: 0, mcpConflicts: 0, crossOriginClearedIds: [] as string[] };
  const validItems: SyncedMcpSecretItem[] = [];
  let rejected = 0;
  for (const raw of bundle.items) {
    const validated = validateMcpSecretItem(raw);
    if (!validated) rejected += 1;
    else validItems.push(validated);
  }
  const clearHeaderIds = [...new Set([...(bundle.clearHeaderIds ?? []), ...remoteRes.crossOriginClearedIds])];
  const p = resolveCredentialStorePaths(dataDir, opts?.mcpDir);
  protectedDirectory(p.mcpDir);
  const nextMeta: Record<string, SyncItemMeta> = { ...(bundle.knownMeta ?? {}) };
  let applied = 0;
  let skipped = 0;
  let cleared = 0;

  if (validItems.length > 0 || clearHeaderIds.length > 0) {
    withBoundedFileLock(p.mcpLockFile, () => {
      const localStdioIds = new Set<string>([
        ...readMcpRemoteSyncRecord(dataDir)
          .localCatalog.filter((c) => c.transport !== "http" && c.transport !== "sse")
          .map((c) => c.id),
        ...readMcpOverrides(dataDir, opts)
          .services.filter((s) => s.transport !== "http" && s.transport !== "sse")
          .map((s) => s.id),
      ]);
      const { entries, mtimeMs } = readMcpVaultUnlocked(dataDir, opts?.mcpDir);
      let vaultDirty = false;
      for (const clearedId of clearHeaderIds) {
        if (FORBIDDEN_CREDENTIAL_ID_RE.test(clearedId)) continue;
        if (localStdioIds.has(clearedId)) {
          skipped += 1;
          continue;
        }
        const cur = entries.get(clearedId);
        if (cur && cur.headers) {
          const curMeta = nextMeta[clearedId];
          const curShareable = stripMcpEntryEnv(cur);
          const matchedPriorMeta = Boolean(curMeta && !curMeta.deleted && curShareable && curMeta.hash === canonicalHash(curShareable));
          const { headers: _h, ...rest } = cur;
          if (Object.keys(rest).length === 0) {
            entries.delete(clearedId);
          } else {
            entries.set(clearedId, rest);
            if (matchedPriorMeta && curMeta) {
              const restShareable = stripMcpEntryEnv(rest);
              if (restShareable) nextMeta[clearedId] = { ...curMeta, hash: canonicalHash(restShareable) };
              else delete nextMeta[clearedId];
            }
          }
          vaultDirty = true;
          cleared += 1;
        }
      }
      for (const item of validItems) {
        if (localStdioIds.has(item.serviceId)) {
          skipped += 1;
          continue;
        }
        const existing = entries.get(item.serviceId);
        const existingShareable = existing ? stripMcpEntryEnv(existing) : null;
        let localMeta = nextMeta[item.serviceId];
        if (existingShareable && (!localMeta || localMeta.deleted || localMeta.hash !== canonicalHash(existingShareable))) {
          localMeta = {
            updatedAt: nextMonotonicIso(localMeta?.updatedAt, localMeta ? Date.now() : mtimeMs),
            hash: canonicalHash(existingShareable),
            deleted: false,
          };
          nextMeta[item.serviceId] = localMeta;
        }
        if (!isNewerTimestamp(item.updatedAt, localMeta?.updatedAt)) {
          skipped += 1;
          continue;
        }
        if (item.deleted) {
          if (migrationGuard && !item.explicit) {
            console.warn(`[CredentialBundleOwner] 迁移保护已忽略非显式 MCP 凭据删除墓碑: ${item.serviceId}`);
            skipped += 1;
            continue;
          }
          if (entries.delete(item.serviceId)) vaultDirty = true;
          nextMeta[item.serviceId] = { updatedAt: item.updatedAt, deleted: true, ...(item.explicit ? { explicit: true } : {}) };
          applied += 1;
          continue;
        }
        const shareable = stripMcpEntryEnv(item.secretPayload!);
        if (!shareable) {
          rejected += 1;
          continue;
        }
        const mergedPayload: McpVaultEntryPayload = existing?.env ? { ...shareable, env: existing.env } : shareable;
        entries.set(item.serviceId, mergedPayload);
        nextMeta[item.serviceId] = {
          updatedAt: item.updatedAt,
          hash: canonicalHash(shareable),
          deleted: false,
        };
        vaultDirty = true;
        applied += 1;
      }
      if (vaultDirty) writeMcpVaultUnlocked(dataDir, entries, opts?.mcpDir);
    });
  }

  return {
    applied,
    skipped,
    rejected,
    cleared,
    ...(bundle.remoteServices !== undefined
      ? {
          appliedMcpServices: remoteRes.appliedMcpServices,
          mcpConflicts: remoteRes.mcpConflicts,
          remoteSkipped: remoteRes.remoteSkipped,
          remoteRejected: remoteRes.remoteRejected,
        }
      : {}),
    nextMeta,
  };
}
