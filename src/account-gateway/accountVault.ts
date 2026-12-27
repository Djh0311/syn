import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { GatewayLeaseIssueResponse, NATIVE_RENEWABLE_PROVIDERS, SYN_NATIVE_PROVIDER_IDS, isDeprecatedLennySource } from "../shared/gatewayVaultProtocol";
import { readSelector, removed } from "../infra/gateway/selector";
import { removeTombstone } from "../adapters/legacy-magpie/tombstones";
import { removeCachedQuota } from "./quotaCache";
import { guardAccount, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { fail, isRow, type Row } from "../infra/gateway/storage";
import { RenewalPolicyError, assertProgramCanRenew, loadRenewalOwnershipPolicy, resolveAccountRenewalOwner, validateRefreshIdentity } from "../shared/renewalOwnership";
import { sealGcm, unsealGcm } from "../infra/secretBox";
import { ProtectedKeyStore, protectedDirectory, readProtectedFile } from "../infra/secretStore";
import {
  computeAgyGrantFingerprint,
  deactivateAgyNativeRefreshAccount,
  isAgyNativeRefreshActive,
  onAgyVaultUpsert,
  readDiskAgyNativeAccess,
} from "./agyNativeRefresh";
import { accountKey, atomicWriteSync, maskAccountSecrets, publicText, registerAccountSecrets, sanitizeAccountOutput, withSyncLock } from "./mcpVault";
export { accountKey, accountResponseMask, maskAccountSecrets, publicText, registerAccountSecrets, sanitizeAccountOutput } from "./mcpVault";

const AAD = Buffer.from("syn-account-vault-v1");
const unavailable = () => Error("Account vault unavailable");
export const rosterRow = z.strictObject({
  provider: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
  accountId: z.string().regex(/^[a-z0-9@._+ ·-]{1,240}$/i).pipe(publicText),
  alias: publicText.optional(), preferred: z.boolean().optional(), on: z.boolean().optional(),
  held: z.boolean().optional(), plan: publicText.optional(), subscriptionType: publicText.optional(),
});
export const accountPatch = rosterRow.omit({ provider: true, accountId: true }).partial();
export type AccountMetadata = z.infer<typeof rosterRow>;
export type AccountPatch = z.infer<typeof accountPatch>;
type Entry = AccountMetadata & { generation: number; authEpoch: number; updatedAt?: string; auth: Row };
type Vault = { sequence: number; entries: Entry[]; unreadable?:unknown[] };
export class TransientRenewalError extends Error { readonly statusCode:number = 502; }
function assertMutableVaultProvider(provider: string) {
  if (isDeprecatedLennySource(provider)) {
    const error = new Error(`Retired Lenny source ${provider} is read-only and cannot be mutated or leased`);
    (error as Error & { code?: string; statusCode?: number }).code = "retired_source";
    (error as Error & { code?: string; statusCode?: number }).statusCode = 403;
    throw error;
  }
}


export class InvalidGrantError extends Error {
  readonly status = 401;
  readonly statusCode = 401;
  readonly code: string;
  constructor(message = "OAuth refresh grant is invalid or revoked (invalid_grant)", code = "invalid_grant") {
    super(message);
    this.name = "InvalidGrantError";
    this.code = code;
  }
}
export type VaultPaths = { stateDir: string; dataDir: string };
export type AuthOp = { opId: string; authEpoch: number };
type Pending = AuthOp & { key: string; until: number; exclusive?: boolean; retainUntilFinished?: boolean };
export type LeaseRequest = { provider: string; accountId: string; requester: string; ttlSec?: number };
export type LeaseInfo = LeaseRequest & { ttlSec: number; leaseId: string; renewable: false; expiresAt: number; project?: string };


function identity(provider: string, accountId: string) {
  guardAccount(provider, accountId);
  validateRefreshIdentity(provider, { accountId });
  return accountKey(provider, accountId);
}
function guardEntry(entry: AccountMetadata, auth?: Row) {
  guardAccount(entry.provider, entry.accountId, entry);
  if (auth) {
    guardAccount(entry.provider, entry.accountId, auth);
    if (accountKey(entry.provider, validateRefreshIdentity(entry.provider, { ...auth, accountId: auth.accountId ?? entry.accountId })) !== accountKey(entry.provider, entry.accountId)) fail("Auth account mismatch", 409);
  }
}
function parsedMetadata(entry: AccountMetadata) {
  guardEntry(entry);
  return rosterRow.parse(entry);
}
const explicitAuthExpiry = (auth: Row): number => {
  const value = auth.expires ?? auth.expiresAt ?? auth.expires_at ?? auth.expiry_date ?? auth.expiryTimestamp;
  if (typeof value === "string" && !/^\d+$/.test(value)) return Date.parse(value);
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return n > 0 && n < 1e11 ? n * 1000 : n;
};
export type NativeProvider = typeof NATIVE_RENEWABLE_PROVIDERS[number];
export type SynNativeProviderId = typeof SYN_NATIVE_PROVIDER_IDS[number];
export const isNativeProvider = (provider: string): provider is NativeProvider =>
  (NATIVE_RENEWABLE_PROVIDERS as readonly string[]).includes(provider);
export const NATIVE_LEAD_MS = 10 * 60_000;
export const DEFAULT_AGY_PROJECT = "aicode-consumers";
export const authString = (...values: unknown[]): string | undefined =>
  values.find((v): v is string => typeof v === "string" && v.trim().length > 0);
export const publicAccountText = (value: unknown) => {
  const result = publicText.safeParse(value);
  return result.success ? result.data : undefined;
};
const isoDate = (value: unknown) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};
export function jwtExpiry(access: string | undefined) {
  try {
    const payload = access?.split(".")[1];
    const exp = payload && JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).exp;
    if (typeof exp === "number" && Number.isFinite(exp) && exp > 0 && exp < 8.64e12) return exp * 1000;
  } catch { /* only a scheduling hint, not authentication */ }
  return undefined;
}
export function resolveAuthExpiry(explicit: number, access: string | undefined): number {
  const jwt = jwtExpiry(access);
  return Number.isFinite(explicit) && explicit >= 0 ? Math.min(explicit, jwt ?? explicit) : jwt ?? NaN;
}
export function codexExpiry(explicit: number, access: string | undefined): number {
  return resolveAuthExpiry(explicit, access);
}
export function authExpiry(auth: Row, _provider?: string): number {
  const explicit = explicitAuthExpiry(auth);
  const access = authString(
    auth.access,
    auth.access_token,
    auth.accessToken,
    isRow(auth.tokens) ? auth.tokens.access_token : undefined,
  );
  return resolveAuthExpiry(explicit, access);
}
// Convert known legacy formats to a provider-specific structure. Never copy
// unrelated secrets into codex/antigravity grants, and never wipe provider
// API keys / metadata / OAuth fields for Devin, Factory, or Cursor.
function registerNativeAuthSecrets(provider: string, auth: Row) {
  if (provider === "codex" && isRow(auth.tokens)) {
    // The legacy tokens envelope contains a public account identifier as well
    // as credentials. Register the envelope's remaining fields as secrets.
    const { tokens: { account_id: _accountId, ...tokens }, ...rest } = auth as Row & { tokens: Row };
    registerAccountSecrets({ ...rest, tokens });
  } else registerAccountSecrets(auth);
}
export function normalizeNativeAuth(provider: SynNativeProviderId, auth: Row, complete = true): Row {
  registerNativeAuthSecrets(provider, auth);
  const tokens = isRow(auth.tokens) ? auth.tokens : {};
  const access = authString(auth.access, auth.access_token, auth.accessToken, provider === "codex" ? tokens.access_token : undefined);
  const rawRefresh = authString(auth.refresh, auth.refresh_token, auth.refreshToken, provider === "codex" ? tokens.refresh_token : undefined);
  const end = authExpiry(auth, provider);
  const expires = Number.isFinite(end) && end > 0 ? end : undefined;

  if (provider === "codex") {
    const idToken = authString(auth.idToken, auth.id_token, tokens.id_token);
    registerAccountSecrets({ access, refresh: rawRefresh, idToken });
    return Object.fromEntries(Object.entries({
      access,
      refresh: rawRefresh,
      idToken,
      expires,
      chatgptAccountId: publicAccountText(auth.chatgptAccountId ?? auth.account_id ?? tokens.account_id),
      lastRefresh: isoDate(auth.lastRefresh ?? auth.last_refresh),
      // Local launcher identity is not portable roster metadata or part of a lease.
      routingId: publicAccountText(auth.routingId),
      routingHome: publicAccountText(auth.routingHome),
    }).filter(([, value]) => value !== undefined));
  }

  if (provider === "antigravity") {
    const [refresh, packedProject] = rawRefresh ? rawRefresh.split("|", 2) : [rawRefresh];
    const idToken = authString(auth.idToken, auth.id_token);
    registerAccountSecrets({ access, refresh, idToken });
    return Object.fromEntries(Object.entries({
      access,
      refresh,
      idToken,
      expires,
      project: publicAccountText(auth.project) ?? publicAccountText(packedProject) ?? (complete ? DEFAULT_AGY_PROJECT : undefined),
    }).filter(([, value]) => value !== undefined));
  }

  if (provider === "devin") {
    const key = authString(auth.key, auth.windsurf_api_key, auth.apiKey, auth.api_key);
    registerAccountSecrets({ apiKey: key, access, refresh: rawRefresh });
    const rawMeta = isRow(auth.metadata) ? { ...auth.metadata } : undefined;
    if (rawMeta) delete rawMeta.cli;
    return Object.fromEntries(Object.entries({
      type: authString(auth.type),
      key,
      ...(authString(auth.windsurf_api_key) ? { windsurf_api_key: authString(auth.windsurf_api_key) } : {}),
      access,
      refresh: rawRefresh,
      expires,
      api_server_url: publicAccountText(auth.api_server_url),
      devin_webapp_host: publicAccountText(auth.devin_webapp_host),
      devin_api_url: publicAccountText(auth.devin_api_url),
      accountId: publicAccountText(auth.accountId),
      metadata: rawMeta && Object.keys(rawMeta).length > 0 ? rawMeta : undefined,
    }).filter(([, value]) => value !== undefined));
  }

  if (provider === "factory") {
    const key = authString(auth.key, auth.apiKey, auth.api_key);
    registerAccountSecrets({ apiKey: key, access, refresh: rawRefresh });
    const rawMeta = isRow(auth.metadata) ? { ...auth.metadata } : undefined;
    return Object.fromEntries(Object.entries({
      type: authString(auth.type),
      key,
      access,
      refresh: rawRefresh,
      expires,
      rotating: typeof auth.rotating === "boolean" ? auth.rotating : (rawRefresh ? true : undefined),
      orgId: publicAccountText(auth.orgId),
      activeOrganizationId: publicAccountText(auth.activeOrganizationId),
      region: publicAccountText(auth.region),
      premBaseHost: publicAccountText(auth.premBaseHost),
      accountId: publicAccountText(auth.accountId),
      metadata: rawMeta && Object.keys(rawMeta).length > 0 ? rawMeta : undefined,
    }).filter(([, value]) => value !== undefined));
  }

  // cursor: preserve API key, OAuth access/refresh (dropping CLI sentinel & JWT-mirrored access token), JWT-derived expires, project & metadata.
  const key = authString(auth.key, auth.apiKey, auth.api_key);
  const isMirroredAccessJwt = Boolean(rawRefresh && access && rawRefresh === access && jwtExpiry(access) !== undefined);
  const refresh = rawRefresh === "cursor-agent" || isMirroredAccessJwt ? undefined : rawRefresh;
  const hadRefreshTokenAlias = Object.hasOwn(auth, "refresh_token") && auth.refresh_token !== "cursor-agent" && !isMirroredAccessJwt;
  registerAccountSecrets({ apiKey: key, access, refresh });
  const rawMeta = isRow(auth.metadata) ? { ...auth.metadata } : undefined;
  return Object.fromEntries(Object.entries({
    type: authString(auth.type),
    key,
    access,
    refresh,
    ...(hadRefreshTokenAlias && refresh ? { refresh_token: refresh } : {}),
    expires,
    project: publicAccountText(auth.project),
    accountId: publicAccountText(auth.accountId),
    metadata: rawMeta && Object.keys(rawMeta).length > 0 ? rawMeta : undefined,
  }).filter(([, value]) => value !== undefined));
}
export class StaleAuthWriteError extends Error {
  readonly status = 409;
  readonly statusCode = 409;
  constructor() { super("Stale auth write: operation expired, cancelled or superseded"); this.name = "StaleAuthWriteError"; }
}

export class AccountVault {
  private readonly dir: string;
  private readonly file: string;
  private readonly rosterFile: string;
  private readonly keyStore: ProtectedKeyStore;
  // Normal plugin calls share a refresh in the worker; adapter refresh owns an
  // exclusive per-account window so it cannot race a rotating plugin refresh.
  private readonly operations = new Map<string, Pending>();
  private readonly deleteLocks = new Set<string>();
  private readonly leases = new Map<string, { metadata: LeaseInfo; access: string }>();
  private closed = false;
  private readonly renewals = new Map<string, Promise<void>>();
  private readonly writeListeners = new Set<(provider: string, accountId: string) => void>();
  private agyHomeRoots: readonly string[] = [];
  constructor(readonly paths: VaultPaths, private readonly renew?: (provider: string, accountId: string, leadMs: number) => Promise<void>) {
    this.dir = join(paths.stateDir, "accounts");
    this.file = join(this.dir, "vault.json");
    this.rosterFile = join(this.dir, "roster.json");
    this.keyStore = new ProtectedKeyStore({ dataDir: paths.dataDir, purpose: "account-vault", scope: resolve(paths.stateDir), existingCiphertext: !!fs.lstatSync(this.file, { throwIfNoEntry: false }) });
  }
  onAccountWrite(listener: (provider: string, accountId: string) => void): () => void {
    this.writeListeners.add(listener);
    return () => {
      this.writeListeners.delete(listener);
    };
  }
  private notifyAccountWrite(provider: string, accountId: string) {
    for (const listener of this.writeListeners) {
      try {
        listener(provider, accountId);
      } catch {
        /* listener errors never break vault persistence */
      }
    }
  }
  setAllowedAgyHomeRoots(roots: readonly string[]) {
    this.agyHomeRoots = [...roots];
  }
  private decrypted?: { raw:Buffer; mtime:number; value:Vault };
  private read(): Vault {
    try {
      if (!fs.lstatSync(this.dir, { throwIfNoEntry: false })) return { sequence: 0, entries: [] };
      protectedDirectory(this.dir);
      const raw = readProtectedFile(this.file);
      if (!raw) return { sequence: 0, entries: [] };
      const mtime = fs.statSync(this.file).mtimeMs;
      if (this.decrypted?.mtime === mtime && this.decrypted.raw.equals(raw)) return structuredClone(this.decrypted.value);
      const box = JSON.parse(raw.toString());
      if (!isRow(box) || box.v !== 1) throw unavailable();
      const data: Vault = JSON.parse(
        unsealGcm(
          this.keyStore.loadOrCreateProtectedKey(),
          {
            nonce: typeof box.nonce === "string" ? box.nonce : undefined,
            tag: typeof box.tag === "string" ? box.tag : "",
            data: typeof box.data === "string" ? box.data : undefined,
          },
          AAD,
        ).toString(),
      );
      if (!Array.isArray(data.entries) || !Number.isSafeInteger(data.sequence) || data.sequence < 0) throw unavailable();
      const visible:Entry[] = [];
      const unreadable:unknown[] = [];
      for (const raw of data.entries) {
        const entry = structuredClone(raw);
        try {
          if (!isRow(entry)) throw unavailable();
          guardAccount(entry.provider,entry.accountId,entry);
          if (isRow(entry.auth)) guardAccount(entry.provider,entry.accountId,entry.auth);
          if (!isRow(entry.auth) || !Number.isSafeInteger(entry.generation) || entry.generation < 1 || entry.generation > data.sequence) throw unavailable();
          // Old vaults had only generation. Seed the auth epoch on read and
          // persist it on the next write; metadata-only edits do not advance it.
          if (entry.authEpoch === undefined) entry.authEpoch = entry.generation;
          if (!Number.isSafeInteger(entry.authEpoch) || entry.authEpoch < 1 || entry.authEpoch > entry.generation) throw unavailable();
          if (isNativeProvider(entry.provider)) {
            guardEntry(entry, entry.auth);
            entry.auth = normalizeNativeAuth(entry.provider, entry.auth);
          } else registerAccountSecrets(entry.auth);
          this.metadata(entry);
          visible.push(entry);
        } catch (error) {
          if (error instanceof RedlineBlockedError) throw error;
          unreadable.push(raw);
        }
      }
      data.entries = visible;
      data.unreadable = unreadable;
      this.decrypted = {raw, mtime, value:structuredClone(data)};
      return data;
    } catch (error) {
      if (error instanceof RedlineBlockedError) throw error;
      throw unavailable();
    }
  }
  private locked<T>(fn: (data: Vault) => T) {
    protectedDirectory(this.dir);
    return withSyncLock(this.file + ".lock", () => fn(this.read()));
  }
  private find(data: Vault, key: string) {
    if (data.unreadable?.some(row=>isRow(row) && typeof row.provider === "string" && typeof row.accountId === "string" && accountKey(row.provider,row.accountId) === key))
      fail("账号记录损坏",409);
    return data.entries.find(a => accountKey(a.provider, a.accountId) === key);
  }
  private require(data: Vault, key: string) {
    const a = this.find(data, key);
    if (!a) return fail("Unknown vault account", 404);
    guardEntry(a, a.auth);
    return a;
  }
  private metadata({ auth: _auth, generation: _generation, authEpoch: _authEpoch, updatedAt: _updatedAt, ...row }: Entry) { return parsedMetadata(row); }
  private seal(data: unknown, aad: Buffer) {
    const sealed = sealGcm(this.keyStore.loadOrCreateProtectedKey(), JSON.stringify(data), aad);
    return JSON.stringify({ v: 1, nonce: sealed.nonceB64, tag: sealed.tagB64, data: sealed.dataB64 });
  }
  private persist(data: Vault, operation?: "delete") {
    this.decrypted = undefined;
    const visible = data.entries.map(entry => this.metadata(entry));
    const writeRoster = () => atomicWriteSync(this.rosterFile, JSON.stringify(visible));
    // Keep the vault entry available for an authorized retry if roster removal fails.
    if (operation === "delete") writeRoster();
    atomicWriteSync(this.file, this.seal({sequence:data.sequence, entries:[...data.entries,...(data.unreadable ?? [])]}, AAD));
    if (operation !== "delete") writeRoster();
  }
  sealCutoverBackup(provider: string, accountId: string, row: Row) {
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    guardAccount(provider, accountId, row);
    return this.seal(row, Buffer.from("syn-account-cutover-v1\0" + key));
  }
  private generation(data: Vault) {
    if (data.sequence >= Number.MAX_SAFE_INTEGER) throw unavailable();
    return ++data.sequence;
  }
  describeSecretBackend() { return this.keyStore.describeSecretBackend(); }
  list() {
    return this.read().entries.map(entry => { guardEntry(entry, entry.auth); return this.metadata(entry); });
  }
  // Trusted in-process use only; API callers receive metadata or an access-only lease.
  getAuth(provider: string, accountId: string): Row | undefined {
    const key = identity(provider, accountId);
    const a = this.find(this.read(), key);
    if (!a) return undefined;
    guardEntry(a, a.auth);
    return { ...a.auth, accountId: a.accountId };
  }
  getAccountAuthWithEpoch(provider: string, accountId: string): { metadata: AccountMetadata; authEpoch: number; updatedAt?: string; auth: Row } | undefined {
    const key = identity(provider, accountId);
    const a = this.find(this.read(), key);
    if (!a) return undefined;
    guardEntry(a, a.auth);
    return { metadata: this.metadata(a), authEpoch: a.authEpoch, updatedAt: a.updatedAt, auth: { ...a.auth, accountId: a.accountId } };
  }
  owner(provider: string, accountId: string) {
    identity(provider, accountId);
    return resolveAccountRenewalOwner(loadRenewalOwnershipPolicy(this.paths.dataDir), provider, accountId).owner;
  }
  private assertOwner(provider: string, accountId: string) {
    assertProgramCanRenew(loadRenewalOwnershipPolicy(this.paths.dataDir), "syn-gateway", provider, accountId);
  }
  import(input: AccountMetadata & { auth: Row }) {
    if (!isRow(input)) fail("Invalid account import");
    const { auth, ...meta } = input;
    return this.upsert(meta, auth);
  }
  upsert(meta: AccountMetadata, auth: Row, options?: { updatedAt?: string; trackLocalMutation?: boolean }) {
    assertMutableVaultProvider(meta.provider);
    if (this.closed) fail("Account vault is closing", 503);
    const key = identity(meta.provider, meta.accountId);
    if (!isRow(auth)) fail("Invalid account auth");
    guardEntry(meta, auth);
    if (isNativeProvider(meta.provider)) registerNativeAuthSecrets(meta.provider, auth);
    else registerAccountSecrets(auth);
    const row = parsedMetadata(meta);
    // Validate serialization before acquiring the writer lock; do not expose
    // exception text from an untrusted or non-JSON structured input.
    let copy: Row;
    try { copy = JSON.parse(JSON.stringify(auth)); }
    catch { return fail("Invalid account auth"); }
    if (!isRow(copy)) fail("Invalid account auth");
    guardEntry(row, copy);
    if (isNativeProvider(row.provider)) copy = normalizeNativeAuth(row.provider, copy);
    else registerAccountSecrets(copy);
    const updatedAt = options?.updatedAt && Number.isFinite(Date.parse(options.updatedAt))
      ? new Date(Date.parse(options.updatedAt)).toISOString()
      : new Date().toISOString();
    const metadataResult = this.locked(data => {
      const prev = this.find(data, key);
      if (prev) guardEntry(prev, prev.auth);
      const generation = this.generation(data);
      // New incarnations take a fresh sequence number to prevent delete/reimport ABA.
      const entry = { ...(prev ? this.metadata(prev) : {}), ...row, auth: copy, generation,
        authEpoch: prev ? prev.authEpoch + 1 : generation, updatedAt };
      if (entry.preferred) for (const a of data.entries) if (a.provider === entry.provider) a.preferred = false;
      data.entries = data.entries.filter(a => accountKey(a.provider,a.accountId) !== key);
      data.entries.push(entry);
      this.persist(data);
      this.revokeAccountLeases(key);
      try { removeTombstone({ dataDir: this.paths.dataDir }, row.provider, entry.accountId); } catch { /* best-effort tombstone clear on re-import/re-auth */ }
      if (row.provider === "antigravity") {
        onAgyVaultUpsert({
          dataDir: this.paths.dataDir,
          accountId: entry.accountId,
          newAuthEpoch: entry.authEpoch,
          refresh: authString(copy.refresh),
          on: entry.on,
          held: entry.held,
          allowedRoots: this.agyHomeRoots,
        });
      }
      return this.metadata(entry);
    });
    if (options?.trackLocalMutation !== false) {
      this.notifyAccountWrite(metadataResult.provider, metadataResult.accountId);
    }
    return metadataResult;
  }
  patch(provider: string, accountId: string, patch: AccountPatch, options?: { clearAlias?: boolean; expected?: { alias?: string | null; on?: boolean; first?: string | null } }) {
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    guardAccount(provider,accountId,patch);
    const fields = accountPatch.parse(patch);
    return this.locked(data => {
      const entry = this.require(data, key);
      const expected = options?.expected;
      if (expected && ((expected.alias !== undefined && expected.alias !== (entry.alias ?? null)) ||
        (expected.on !== undefined && expected.on !== (entry.on !== false)) ||
        (expected.first !== undefined && expected.first !== (data.entries.find(a => a.provider === entry.provider && a.preferred)?.accountId ?? null))))
        fail("Account metadata changed", 409);
      if (options?.clearAlias) delete entry.alias;
      const wasActive = entry.on !== false && entry.held !== true;
      this.applyMetadata(data, entry, fields);
      if (fields.preferred) for (const other of data.entries) if (other !== entry && other.provider === provider) other.preferred = false;
      const agyDeactivated = entry.provider === "antigravity" && wasActive && (entry.on === false || entry.held === true);
      if (agyDeactivated) {
        entry.generation = this.generation(data);
        entry.authEpoch = entry.generation;
      }
      this.persist(data);
      if (entry.on === false || entry.held) this.revokeAccountLeases(key);
      if (agyDeactivated) {
        deactivateAgyNativeRefreshAccount({
          dataDir: this.paths.dataDir,
          accountId: entry.accountId,
          newAuthEpoch: entry.authEpoch,
          reason: entry.on === false ? "账号已停用" : "账号已暂挂",
          allowedRoots: this.agyHomeRoots,
        });
      }
      return this.metadata(entry);
    });
  }
  applyRoster(rows: AccountMetadata[], exact = false) {
    for (const row of rows) assertMutableVaultProvider(row.provider);
    const patches = new Map(rows.map(({ provider, accountId, ...patch }) => [identity(provider, accountId), accountPatch.parse(patch)]));
    if (patches.size !== rows.length) fail("Duplicate roster account");
    if (!patches.size || !this.list().length) return;
    this.locked(data => {
      const agyDeactivated: { accountId: string; authEpoch: number }[] = [];
      for (const entry of data.entries) {
        guardEntry(entry, entry.auth);
        const key = accountKey(entry.provider, entry.accountId);
        const patch = patches.get(key);
        if (!patch) continue;
        guardAccount(entry.provider, entry.accountId, patch);
        const wasActive = entry.on !== false && entry.held !== true;
        if (exact) {
          if (entry.on !== patch.on || entry.held !== patch.held) entry.generation = this.generation(data);
          for (const field of ["alias", "on", "preferred", "held", "plan", "subscriptionType"] as const) delete entry[field];
          this.applyMetadata(data, entry, patch);
        } else {
          // Cross-machine metadata sync never overrides local account enablement,
          // hold switches, or locally measured plan metadata.
          const portablePatch: AccountPatch = {};
          if (patch.alias !== undefined) portablePatch.alias = patch.alias;
          if (patch.preferred !== undefined) portablePatch.preferred = patch.preferred;
          this.applyMetadata(data, entry, portablePatch);
        }
        if (entry.on === false || entry.held) {
          this.revokeAccountLeases(key);
          if (entry.provider === "antigravity" && wasActive) {
            entry.generation = this.generation(data);
            entry.authEpoch = entry.generation;
            agyDeactivated.push({ accountId: entry.accountId, authEpoch: entry.authEpoch });
          }
        }
      }
      this.persist(data);
      for (const item of agyDeactivated) {
        deactivateAgyNativeRefreshAccount({
          dataDir: this.paths.dataDir,
          accountId: item.accountId,
          newAuthEpoch: item.authEpoch,
          reason: "跨机同步已停用账号",
          allowedRoots: this.agyHomeRoots,
        });
      }
    });
  }
  private applyMetadata(data: Vault, entry: Entry, patch: AccountPatch) {
    if ((patch.on !== undefined && patch.on !== entry.on) || (patch.held !== undefined && patch.held !== entry.held))
      entry.generation = this.generation(data);
    Object.assign(entry, patch);
  }
  setAlias(p: string, a: string, alias: string) { return this.patch(p, a, { alias }); }
  setPreferred(p: string, a: string, preferred: boolean) { return this.patch(p, a, { preferred }); }
  setEnabled(p: string, a: string, on: boolean) { return this.patch(p, a, { on }); }
  setHeld(p: string, a: string, held: boolean) { return this.patch(p, a, { held }); }
  snapshotProviderPreimage(provider: string) {
    const p = provider.toLowerCase();
    return this.locked(data =>
      data.entries
        .filter(e => e.provider === p)
        .map(e => ({
          accountId: e.accountId,
          alias: e.alias,
          on: e.on,
          preferred: e.preferred,
          held: e.held,
          plan: e.plan,
          subscriptionType: e.subscriptionType,
          generation: e.generation,
          authEpoch: e.authEpoch,
        })),
    );
  }
  restoreProviderPreimage(
    provider: string,
    snapshot: ReadonlyArray<{
      accountId: string;
      alias?: string;
      on?: boolean;
      preferred?: boolean;
      held?: boolean;
      plan?: string;
      subscriptionType?: string;
      generation: number;
      authEpoch: number;
    }>,
  ) {
    const p = provider.toLowerCase();
    const byId = new Map(snapshot.map(s => [identity(p, s.accountId), s]));
    this.locked(data => {
      for (const entry of data.entries) {
        if (entry.provider !== p) continue;
        const orig = byId.get(identity(p, entry.accountId));
        if (!orig) continue;
        for (const k of ["alias", "on", "preferred", "held", "plan", "subscriptionType"] as const) {
          if (orig[k] === undefined) delete entry[k];
          else (entry as Record<string, unknown>)[k] = orig[k];
        }
        entry.generation = orig.generation;
        entry.authEpoch = orig.authEpoch;
      }
      this.persist(data);
    });
  }
  delete(provider: string, accountId: string, requireDisabled = false, options?: { deferCleanup?: boolean }) {
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    return this.locked(data => {
      const entry = this.require(data, key);
      if (requireDisabled && entry.on !== false) fail("Disable the account before deletion", 409);
      const tombstoneEpoch = entry.provider === "antigravity" ? this.generation(data) : entry.authEpoch;
      data.entries = data.entries.filter(a => a !== entry);
      this.revokeAccountLeases(key);
      this.persist(data, "delete");
      if (!options?.deferCleanup) {
        removeCachedQuota(this.paths.stateDir, provider, accountId);
        if (entry.provider === "antigravity") {
          deactivateAgyNativeRefreshAccount({
            dataDir: this.paths.dataDir,
            accountId: entry.accountId,
            newAuthEpoch: tombstoneEpoch,
            reason: "账号已删除",
            allowedRoots: this.agyHomeRoots,
            deleted: true,
          });
        }
      }
      return { ok: true as const, tombstoneEpoch };
    });
  }
  deactivateAgyPoolAccount(accountId: string, reason: string) {
    const key = identity("antigravity", accountId);
    let nextEpoch = 1;
    this.locked(data => {
      const entry = this.find(data, key);
      if (entry) {
        if (entry.on === false || entry.held === true) {
          // Replaying an already-applied disable/hold transition is externally
          // idempotent: cleanup may rerun, but the authorization generation is
          // not advanced a second time.
          nextEpoch = entry.authEpoch;
        } else {
          entry.generation = this.generation(data);
          entry.authEpoch = entry.generation;
          nextEpoch = entry.authEpoch;
          this.persist(data);
        }
      } else {
        nextEpoch = Math.max(1, data.sequence + 1);
      }
      this.revokeAccountLeases(key);
    });
    deactivateAgyNativeRefreshAccount({
      dataDir: this.paths.dataDir,
      accountId,
      newAuthEpoch: nextEpoch,
      reason,
      allowedRoots: this.agyHomeRoots,
    });
  }

  syncAgyNativeAccess(
    accountId: string,
    expectedAuthEpoch: number,
    expectedGrantFingerprint: string,
    access: string,
    expiresMs: number,
    env: NodeJS.ProcessEnv = process.env,
  ): { authEpoch: number; updated: boolean } {
    const key = identity("antigravity", accountId);
    if (typeof access !== "string" || !access.trim() || !Number.isFinite(expiresMs) || expiresMs <= 0) {
      fail("Invalid AGY access sync payload", 400);
    }
    registerAccountSecrets({ access });
    const result = this.locked(data => {
      if (this.closed) throw new StaleAuthWriteError();
      const entry = this.find(data, key);
      if (!entry || entry.on === false || entry.held || removed(readSelector(this.paths.dataDir), "antigravity", accountId)) {
        throw new StaleAuthWriteError();
      }
      if (this.owner("antigravity", accountId) !== "syn-gateway") {
        throw new StaleAuthWriteError();
      }
      if (entry.authEpoch !== expectedAuthEpoch) {
        throw new StaleAuthWriteError();
      }
      if (!isAgyNativeRefreshActive(this.paths.dataDir, entry.accountId, entry.authEpoch, env)) {
        throw new StaleAuthWriteError();
      }
      const refresh = authString(entry.auth.refresh);
      if (!refresh || access === refresh || computeAgyGrantFingerprint(entry.accountId, refresh) !== expectedGrantFingerprint) {
        throw new StaleAuthWriteError();
      }
      const currentExp = authExpiry(entry.auth, "antigravity");
      if (Number.isFinite(currentExp) && expiresMs <= currentExp) {
        return { authEpoch: entry.authEpoch, updated: false, accountId: entry.accountId };
      }
      const next = normalizeNativeAuth("antigravity", { ...entry.auth, access, expires: Math.floor(expiresMs) });
      guardEntry(entry, next);
      entry.auth = next;
      entry.generation = this.generation(data);
      entry.updatedAt = new Date().toISOString();
      this.persist(data);
      return { authEpoch: entry.authEpoch, updated: true, accountId: entry.accountId };
    });
    if (result.updated) {
      this.notifyAccountWrite("antigravity", result.accountId);
    }
    return { authEpoch: result.authEpoch, updated: result.updated };
  }
  syncAgyFromManagedHome(accountId: string, env: NodeJS.ProcessEnv = process.env): boolean {
    try {
      const snap = this.getAccountAuthWithEpoch("antigravity", accountId);
      if (!snap || snap.metadata.on === false || snap.metadata.held) return false;
      if (removed(readSelector(this.paths.dataDir), "antigravity", accountId)) return false;
      const refresh = authString(snap.auth.refresh);
      if (!refresh) return false;
      const disk = readDiskAgyNativeAccess({
        dataDir: this.paths.dataDir,
        accountId: snap.metadata.accountId,
        currentAuthEpoch: snap.authEpoch,
        expectedRefresh: refresh,
        allowedRoots: this.agyHomeRoots,
      });
      if (!disk) return false;
      const curExp = authExpiry(snap.auth, "antigravity");
      if (Number.isFinite(curExp) && disk.expiresMs <= curExp) return false;
      return this.syncAgyNativeAccess(snap.metadata.accountId, snap.authEpoch, disk.grantFingerprint, disk.access, disk.expiresMs, env).updated;
    } catch {
      return false;
    }
  }
  beginAuthOp(provider: string, accountId: string, { ttlMs = 300_000, opId = randomUUID(), exclusive, retainUntilFinished }: { ttlMs?: number; opId?: string; exclusive?: boolean; retainUntilFinished?: boolean } = {}): AuthOp {
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    this.assertOwner(provider, accountId);
    const entry = this.require(this.read(), key);
    if (entry.on === false || entry.held || !Number.isFinite(ttlMs) || ttlMs <= 0) throw new StaleAuthWriteError();
    for (const [id, op] of this.operations) if (op.until <= Date.now()) this.operations.delete(id);
    if (this.closed || this.operations.has(opId)) throw new StaleAuthWriteError();
    if (this.deleteLocks.has(key) || [...this.operations.values()].some(op => op.key === key && (exclusive || op.exclusive))) fail("An account renewal operation is already active", 409);
    const op = { opId, authEpoch: entry.authEpoch };
    this.operations.set(op.opId, { ...op, key, exclusive, retainUntilFinished, until: Date.now() + ttlMs });
    return op;
  }
  cancelAuthOp(opId: string) { return this.operations.delete(opId); }
  acquireDeleteLock(provider: string, accountId: string) {
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    if (this.hasAccountAuthOp(provider, accountId)) fail("Account operation in progress", 409);
    this.deleteLocks.add(key);
    return () => {
      this.deleteLocks.delete(key);
    };
  }
  hasAccountAuthOp(provider: string, accountId: string) {
    const key = identity(provider, accountId);
    return this.deleteLocks.has(key) || [...this.operations.values()].some(op => op.key === key && op.until > Date.now()) || this.renewals.has(key);
  }
  commitAuthOp(provider: string, accountId: string, opId: string, expectedAuthEpoch: number, auth: Row) {
    const key = identity(provider, accountId);
    if (!isRow(auth)) fail("Invalid account auth");
    guardAccount(provider, accountId, auth);
    if (isNativeProvider(provider)) registerNativeAuthSecrets(provider, auth);
    else registerAccountSecrets(auth);
    const committed = this.locked(data => {
      const op = this.operations.get(opId);
      const entry = this.find(data, key);
      // A hold/disable blocks the next operation and lease, not persistence
      // of a credential already rotated by the upstream during this operation.
      if (!op || op.key !== key || op.authEpoch !== expectedAuthEpoch || entry?.authEpoch !== expectedAuthEpoch || op.until <= Date.now()) throw new StaleAuthWriteError();
      if (!op.retainUntilFinished) this.operations.delete(opId);
      this.assertOwner(provider, accountId);
      const next = isNativeProvider(provider)
        ? { ...normalizeNativeAuth(provider, entry.auth), ...normalizeNativeAuth(provider, auth, false) }
        : { ...entry.auth, ...auth };
      guardEntry(entry, next);
      // Plugins may normalize a handle before renewing it. Keep aliases
      // coherent so later readers never prefer an old access/refresh token.
      if (!isNativeProvider(provider)) for (const aliases of [["access", "access_token", "accessToken"], ["refresh", "refresh_token", "refreshToken"], ["expires", "expires_at", "expiresAt"]]) {
        const changed = aliases.find(name => Object.hasOwn(entry.auth, name) && Object.hasOwn(auth, name) && auth[name] !== entry.auth[name]) ??
          aliases.find(name => Object.hasOwn(auth, name) && auth[name] !== undefined && auth[name] !== entry.auth[name]);
        if (!changed) continue;
        for (const name of aliases) if (Object.hasOwn(next, name)) next[name] = auth[changed];
      }
      entry.auth = next;
      entry.generation = this.generation(data);
      entry.authEpoch++;
      entry.updatedAt = new Date().toISOString();
      if (op.retainUntilFinished) op.authEpoch = entry.authEpoch;
      this.persist(data);
      return { authEpoch: entry.authEpoch, accountId: entry.accountId };
    });
    this.notifyAccountWrite(provider, committed.accountId);
    return { authEpoch: committed.authEpoch };
  }
  async issueLease(input: LeaseRequest): Promise<GatewayLeaseIssueResponse> {
    const { provider, accountId, requester, ttlSec } = input;
    assertMutableVaultProvider(provider);
    const key = identity(provider, accountId);
    const maxTtlSec = provider === "antigravity" ? 86_400 : 900;
    if (!publicText.safeParse(requester).success || (ttlSec !== undefined && (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > maxTtlSec))) fail("Invalid lease request");
    const allowed = () => {
      if (this.closed) fail("Account vault is closing", 503);
      const a = this.require(this.read(), key);
      if (a.on === false || a.held || removed(readSelector(this.paths.dataDir), provider, accountId)) fail("Account is disabled, held or excluded", 409);
      return a;
    };
    let entry = allowed();
    const native = isNativeProvider(provider);
    const coreNativeLease = provider === "codex" || provider === "antigravity";
    const agyNativeActive = provider === "antigravity" && isAgyNativeRefreshActive(this.paths.dataDir, entry.accountId, entry.authEpoch);
    if (agyNativeActive) {
      this.syncAgyFromManagedHome(entry.accountId);
      entry = allowed();
    }
    const leadMs = agyNativeActive
      ? 5_000
      : provider === "antigravity" && ttlSec !== undefined && ttlSec > 900
        ? Math.max(NATIVE_LEAD_MS, Math.min(ttlSec, 1800) * 1000)
        : coreNativeLease
          ? NATIVE_LEAD_MS
          : Math.max(60, Math.min(ttlSec ?? 300, 600)) * 1000;
    const expiry = authExpiry(entry.auth, provider);
    if ((expiry <= Date.now() + leadMs || (native && (!entry.auth.access || !Number.isFinite(expiry)))) && this.renew && this.owner(provider, accountId) === "syn-gateway") {
      const task = this.renewals.get(key) ?? Promise.resolve().then(() => {
        this.assertOwner(provider, accountId);
        allowed();
        return this.renew!(provider, accountId, leadMs);
      }).finally(() => this.renewals.delete(key));
      this.renewals.set(key, task);
      try { await task; }
      catch (error) {
        if (error instanceof RenewalPolicyError || error instanceof RedlineBlockedError || !(error instanceof TransientRenewalError)) throw error;
        const current = allowed();
        const end = authExpiry(current.auth,provider);
        if (!Number.isFinite(end) || end <= Date.now() + 120_000) throw error;
      }
      entry = allowed();
    }
    const factoryApiKey =
      provider === "factory" && entry.auth.type === "api"
        ? authString(entry.auth.key, entry.auth.apiKey, entry.auth.api_key)
        : undefined;
    const access =
      factoryApiKey ??
      [entry.auth.access, entry.auth.access_token, entry.auth.accessToken].find(v => typeof v === "string" && v.length);
    const ttl = ttlSec ?? 900;
    const end = factoryApiKey ? Date.now() + ttl * 1000 : authExpiry(entry.auth, provider);
    const cursorMirroredAccessJwt = provider === "cursor" && typeof access === "string" && jwtExpiry(access) !== undefined;
    if (typeof access !== "string" || !access || !Number.isFinite(end) || end <= Date.now() ||
        (!cursorMirroredAccessJwt && !factoryApiKey && [entry.auth.refresh, entry.auth.refresh_token, entry.auth.refreshToken, entry.auth.cookie].some(value => value === access)) ||
        (cursorMirroredAccessJwt && entry.auth.cookie === access))
      return fail("No unexpired access grant", 409);
    if (!publicText.safeParse(requester).success) fail("Invalid lease requester");
    this.listActiveLeases();
    for (const { metadata, access: current } of this.leases.values()) {
      if (metadata.provider === provider && metadata.accountId === entry.accountId && metadata.requester === requester &&
          (coreNativeLease || metadata.ttlSec === ttl) && current === access && metadata.expiresAt > Date.now() + 60_000 && end > Date.now() + 60_000) {
        if (coreNativeLease) metadata.expiresAt = Math.floor(provider === "antigravity" ? end : Math.min(end, Date.now() + ttl * 1000));
        return this.leaseResponse(metadata, access, entry.auth, native, end);
      }
    }
    if (this.leases.size >= 4096) fail("Too many active leases", 429);
    const project = publicAccountText(entry.auth.project);
    const lease: LeaseInfo = { leaseId: randomUUID(), provider, accountId: entry.accountId, requester, ttlSec: ttl,
      renewable: false, expiresAt: Math.floor(coreNativeLease ? end : Math.min(end, Date.now() + ttl * 1000)), ...(project ? { project } : {}) };
    const response = this.leaseResponse(lease, access, entry.auth, native, end);
    this.leases.set(lease.leaseId, { metadata: lease, access });
    return response;
  }
  private leaseResponse(lease: LeaseInfo, access: string, auth: Record<string, unknown>, native: boolean, end: number) {
    const idToken = authString(auth.idToken);
    return GatewayLeaseIssueResponse.parse({ ...lease, access,
      ...(native ? { expiryTimestamp: Math.floor(end / 1000) } : {}),
      ...(lease.provider === "codex" ? {
        idToken: idToken && ![auth.refresh, auth.cookie].includes(idToken) ? idToken : undefined,
        chatgptAccountId: publicAccountText(auth.chatgptAccountId), lastRefresh: isoDate(auth.lastRefresh),
      } : {}),
    });
  }
  private revokeAccountLeases(key: string) {
    for (const [id, { metadata: lease }] of this.leases) if (accountKey(lease.provider, lease.accountId) === key) this.leases.delete(id);
  }
  // Revocation removes gateway bookkeeping. An issued access token remains usable until its upstream expiry.
  revokeLease(leaseId: string) { return this.leases.delete(leaseId); }
  listActiveLeases() {
    for (const [id, { metadata: lease }] of this.leases) if (lease.expiresAt <= Date.now()) this.leases.delete(id);
    return [...this.leases.values()].map(({ metadata }) => sanitizeAccountOutput(metadata));
  }
  close() { this.closed = true; this.operations.clear(); this.deleteLocks.clear(); this.leases.clear(); }
}
