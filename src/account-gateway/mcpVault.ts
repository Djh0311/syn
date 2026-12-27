// Sealed storage for MCP service credentials. OAuth tokens and sealed
// header/env values are encrypted at rest with a random per-installation
// AES-256-GCM key. All file access is synchronous (the gateway resolves
// credentials on the request hot path) and failures surface only generic
// diagnostics so filesystem/crypto errors never leak detail or raw secrets.
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { protectedDirectory } from "../infra/secretStore";
import { redactSecrets } from "../shared/blackbox";
import { containsSyncCredential, isPresignedUrl, registerRedactionSecretProvider } from "../shared/redaction";
import {
  applyMcpVaultSyncBundle,
  collectMcpRedactionSecrets,
  readMcpVaultUnlocked,
  writeMcpVaultUnlocked,
  writePrivateAtomicSync,
  type BundleApplyResult,
  type CredentialKeyCacheRef,
  type McpVaultReadCache,
} from "../infra/gateway/credentialBundleOwner";
import { BoundedFileLockBusyError, withBoundedFileLock, type SyncOnlyResult } from "../infra/gateway/moduleStorage";
import { isRow } from "../infra/gateway/storage";
import { z } from "zod";

// Shared account redaction lives with the gateway's vault storage helpers,
// so quota persistence does not have to import the account vault itself.
// Only explicit credential fields (>= 8 chars) are registered for display/error
// masking — ordinary words ("Bearer", "windsurf", "cursor-agent"), URLs, and
// business streams are never masked.
const seen = new Set<string>();
registerRedactionSecretProvider(() => seen);
const MAX_ACCOUNT_SECRET_MASKS = 8192;
const MIN_ACCOUNT_SECRET_LEN = 8;
const EXPLICIT_ACCOUNT_SECRET_KEY_RE =
  /^(?:access|access_token|accessToken|refresh|refresh_token|refreshToken|id_token|idToken|client_secret|clientSecret|api_key|apiKey|apikey|password|passwd|secret|windsurf_api_key|cursorAccessToken|cursorRefreshToken)$/i;
const BENIGN_CREDENTIAL_LITERALS = new Set([
  "bearer",
  "basic",
  "windsurf",
  "cursor-agent",
  "true",
  "false",
  "null",
  "undefined",
]);

function addSeenSecret(value: string) {
  if (!value || value.length < MIN_ACCOUNT_SECRET_LEN) return;
  if (/^https?:\/\//i.test(value)) return;
  if (BENIGN_CREDENTIAL_LITERALS.has(value.toLowerCase())) return;
  if (seen.has(value)) seen.delete(value);
  seen.add(value);
  while (seen.size > MAX_ACCOUNT_SECRET_MASKS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}
export function registerAccountSecrets(auth: unknown) {
  const visited = new WeakSet<object>();
  const visit = (v: unknown, secret = false) => {
    if (typeof v === "string" && secret && v) {
      const bearer = /^Bearer\s+(.+)$/i.exec(v);
      if (bearer) {
        addSeenSecret(bearer[1].trim());
        return;
      }
      addSeenSecret(v);
      for (const pair of v.split(/;\s*/)) {
        const cookie = /^[^=\s]+=([^;]+)$/.exec(pair);
        if (cookie) addSeenSecret(cookie[1]);
      }
    } else if (v && typeof v === "object" && !visited.has(v)) {
      visited.add(v);
      for (const [k, value] of Object.entries(v)) {
        visit(value, secret || EXPLICIT_ACCOUNT_SECRET_KEY_RE.test(k));
      }
    }
  };
  visit(auth);
}
export function maskAccountSecrets(text: string) {
  for (const value of [...seen].sort((a, b) => b.length - a.length)) {
    if (value.length >= MIN_ACCOUNT_SECRET_LEN) text = text.replaceAll(value, "[REDACTED]");
  }
  return text;
}
// Keep a possible split credential in memory until the next transport chunk.
export function accountResponseMask() {
  let pending = "", size = -1;
  let needles: string[] = [];
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const encoder = new TextEncoder();
  return (bytes?: Uint8Array) => {
    const text = pending + decoder.decode(bytes, { stream: bytes !== undefined });
    if (seen.size !== size) {
      size = seen.size;
      needles = [...new Set([...seen].filter(v => v.length >= MIN_ACCOUNT_SECRET_LEN).flatMap(v => [v, JSON.stringify(v).slice(1, -1)]))]
        .sort((a, b) => b.length - a.length);
    }
    let end = text.length;
    if (bytes) for (const v of needles) {
      for (let n = Math.min(v.length - 1, text.length); n > text.length - end; n--) {
        if (text.endsWith(v.slice(0, n))) { end = text.length - n; break; }
      }
    }
    let safe = "", pos = 0;
    while (pos < end) {
      let next = end, match = "";
      for (const v of needles) {
        const i = text.indexOf(v, pos);
        if (i >= 0 && i < next) { next = i; match = v; }
      }
      safe += text.slice(pos, next) + (match ? "[REDACTED]" : "");
      pos = next + match.length;
    }
    pending = text.slice(pos);
    return encoder.encode(safe);
  };
}
export function sanitizeAccountOutput<T>(data: T): T {
  function visit(v: unknown): unknown {
    if (typeof v === "string") return redactSecrets(maskAccountSecrets(v));
    if (Array.isArray(v)) return v.map(visit);
    if (isRow(v)) return Object.fromEntries(Object.entries(v).map(([k,value]) => [maskAccountSecrets(k), visit(value)]));
    return v;
  }
  return visit(data) as T;
}
export function accountKey(provider: string, accountId: string) { return provider + "/" + accountId.toLowerCase(); }
export const publicText = z.string().min(1).max(300).refine(s => maskAccountSecrets(s) === s && !containsSyncCredential(s));

export type McpOAuthCredentials = {
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  scope?: string;
  expiresAt?: number;
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  registeredRedirectUri?: string;
  resource?: string;
  everAuthenticated?: boolean;
};
export type McpSealedSecrets = {
  headers?: Record<string, string>;
  headersBoundUrl?: string;
  env?: Record<string, string>;
};
export type McpVaultEntry = McpOAuthCredentials & McpSealedSecrets;

function hasOAuthTokenMaterial(entry?: Partial<McpOAuthCredentials> | null): boolean {
  return Boolean(
    (typeof entry?.accessToken === "string" && entry.accessToken.length > 0) ||
      (typeof entry?.refreshToken === "string" && entry.refreshToken.length > 0),
  );
}

const GENERIC = "MCP credential store unavailable";
const OAUTH_FIELDS = [
  "accessToken",
  "refreshToken",
  "tokenType",
  "scope",
  "expiresAt",
  "clientId",
  "clientSecret",
  "tokenEndpointAuthMethod",
  "authorizationEndpoint",
  "tokenEndpoint",
  "registrationEndpoint",
  "registeredRedirectUri",
  "resource",
] as const;
const SECRET_FIELDS = ["accessToken", "refreshToken", "clientSecret"] as const;
const MASK = "[REDACTED]";

// Exclusive bounded lock used by synchronous gateway writers (delegates to L2 withBoundedFileLock,
// ensuring live PIDs are never broken as stale and async callbacks are rejected).
export function withSyncLock<T>(lockFile: string, fn: () => T): T {
  try {
    return withBoundedFileLock(lockFile, fn as () => SyncOnlyResult<T>);
  } catch (err) {
    if (err instanceof BoundedFileLockBusyError) {
      throw Object.assign(new Error(GENERIC), { status: 409, statusCode: 409, code: err.code });
    }
    throw err;
  }
}
export function atomicWriteSync(file: string, body: string, mode = 0o600) {
  writePrivateAtomicSync(file, body, { mode, protectDir: false });
}

const MIN_MCP_SECRET_LEN = 8;

function collect(entry: McpVaultEntry, out: Set<string>, includeBroadEnvHeaders = true) {
  collectMcpRedactionSecrets(entry, out, { includeBroadEnvHeaders });
}

export class McpVault {
  private readonly dir?: string;
  private readonly keyCache: CredentialKeyCacheRef = {};
  private memory = new Map<string, McpVaultEntry>();
  // Scoped per-service secret memory so non-secret config or one service's values
  // never pollute unrelated services or diagnostics.
  private seenByService = new Map<string, Set<string>>();
  private decrypted?: McpVaultReadCache;
  constructor(stateDir?: string) {
    this.dir = stateDir === undefined ? undefined : join(resolve(stateDir), "mcp");
  }
  private resolveDataDir(): string {
    const stateDir = dirname(this.dir!);
    return basename(stateDir) === "account-gateway" ? dirname(stateDir) : stateDir;
  }
  private rememberEntry(serviceId: string, entry: McpVaultEntry) {
    let bucket = this.seenByService.get(serviceId);
    if (!bucket) {
      bucket = new Set<string>();
      this.seenByService.set(serviceId, bucket);
    }
    collect(entry, bucket, true);
    const globalSecrets = new Set<string>();
    collect(entry, globalSecrets, false);
    for (const v of globalSecrets) addSeenSecret(v);
  }
  private readAuthHistoryIds(): Set<string> {
    if (!this.dir) return new Set();
    const historyFile = join(this.dir, "auth-history.json");
    if (!fs.existsSync(historyFile)) return new Set();
    try {
      const parsed = JSON.parse(fs.readFileSync(historyFile, "utf8")) as { services?: unknown };
      if (!Array.isArray(parsed?.services)) return new Set();
      return new Set(parsed.services.filter((v): v is string => typeof v === "string" && v.length > 0));
    } catch (err) {
      void err;
      return new Set();
    }
  }
  private writeAuthHistoryIds(ids: ReadonlySet<string>): void {
    if (!this.dir) return;
    const historyFile = join(this.dir, "auth-history.json");
    if (ids.size === 0) {
      if (fs.existsSync(historyFile)) fs.rmSync(historyFile, { force: true });
      return;
    }
    atomicWriteSync(historyFile, JSON.stringify({ version: 1, services: [...ids].sort() }), 0o600);
  }
  private read(): Map<string, McpVaultEntry> {
    if (!this.dir) {
      const out = new Map<string, McpVaultEntry>();
      for (const [id, entry] of this.memory.entries()) {
        const everAuth = entry.everAuthenticated === true || hasOAuthTokenMaterial(entry);
        out.set(id, everAuth ? { ...entry, everAuthenticated: true } : { ...entry });
      }
      return out;
    }
    try {
      const result = readMcpVaultUnlocked(this.resolveDataDir(), {
        mcpDir: this.dir,
        strictDirCheck: true,
        cached: this.decrypted,
        keyCache: this.keyCache,
      });
      if (result.raw) {
        this.decrypted = {
          raw: result.raw,
          mtimeMs: result.mtimeMs,
          entries: structuredClone(result.entries),
        };
      } else {
        this.decrypted = undefined;
      }
      const historyIds = this.readAuthHistoryIds();
      const merged = new Map<string, McpVaultEntry>();
      for (const [id, entry] of result.entries.entries()) {
        const everAuth =
          (entry as McpVaultEntry).everAuthenticated === true ||
          historyIds.has(id) ||
          hasOAuthTokenMaterial(entry);
        merged.set(id, everAuth ? { ...entry, everAuthenticated: true } : { ...entry });
      }
      for (const id of historyIds) {
        if (!merged.has(id)) {
          merged.set(id, { everAuthenticated: true });
        }
      }
      return merged;
    } catch {
      throw Error(GENERIC);
    }
  }
  private persist(all: Map<string, McpVaultEntry>) {
    this.decrypted = undefined;
    if (!this.dir) {
      this.memory = new Map(all);
      return;
    }
    try {
      const vaultPayloads = new Map<string, McpVaultEntry>();
      const everAuthIds = new Set<string>();
      for (const [id, entry] of all.entries()) {
        if (entry.everAuthenticated === true || hasOAuthTokenMaterial(entry)) {
          everAuthIds.add(id);
        }
        const { everAuthenticated: _ignored, ...rest } = entry;
        if (Object.keys(rest).length > 0) {
          vaultPayloads.set(id, rest);
        }
      }
      writeMcpVaultUnlocked(this.resolveDataDir(), vaultPayloads, {
        mcpDir: this.dir,
        keyCache: this.keyCache,
      });
      this.writeAuthHistoryIds(everAuthIds);
    } catch {
      throw Error(GENERIC);
    }
  }
  private locked<T>(fn: () => T): T {
    if (!this.dir) return fn();
    protectedDirectory(this.dir);
    return withSyncLock(join(this.dir, "vault.lock"), fn);
  }
  private clone(entry?: McpVaultEntry): McpVaultEntry | undefined {
    if (!entry) return undefined;
    const { everAuthenticated: _ignored, ...rest } = entry;
    if (Object.keys(rest).length === 0) return undefined;
    return {
      ...rest,
      headers: rest.headers ? { ...rest.headers } : undefined,
      env: rest.env ? { ...rest.env } : undefined,
    };
  }
  hasAuthHistory(serviceId: string): boolean {
    const entry = this.read().get(serviceId);
    return Boolean(entry?.everAuthenticated === true || hasOAuthTokenMaterial(entry));
  }
  // Internal gateway credential resolution only; never expose to outward APIs.
  get(serviceId: string): McpVaultEntry | undefined {
    const all = this.read();
    const entry = all.get(serviceId);
    if (entry) this.rememberEntry(serviceId, entry);
    return this.clone(entry);
  }
  update(serviceId: string, patch: Partial<McpVaultEntry>): void {
    this.locked(() => {
      const all = this.read();
      const previous = all.get(serviceId);
      if (previous) this.rememberEntry(serviceId, previous);
      const current: McpVaultEntry = { ...(previous ?? {}) };
      for (const field of OAUTH_FIELDS) {
        if (!(field in patch)) continue;
        const value = patch[field];
        if (value === undefined) delete current[field];
        else (current as Record<string, unknown>)[field] = value;
      }
      for (const store of ["headers", "env"] as const) {
        if (!(store in patch)) continue;
        if (patch[store] === undefined) {
          delete current[store];
          if (store === "headers") delete current.headersBoundUrl;
          continue;
        }
        const merged = { ...(current[store] ?? {}) };
        for (const [key, value] of Object.entries(patch[store]!)) {
          if (value === undefined) delete merged[key];
          else merged[key] = value;
        }
        if (Object.keys(merged).length) current[store] = merged;
        else {
          delete current[store];
          if (store === "headers") delete current.headersBoundUrl;
        }
      }
      if ("headersBoundUrl" in patch) {
        if (patch.headersBoundUrl === undefined || !current.headers) delete current.headersBoundUrl;
        else current.headersBoundUrl = patch.headersBoundUrl;
      }
      if (patch.everAuthenticated === false) {
        delete current.everAuthenticated;
      } else if (
        patch.everAuthenticated === true ||
        hasOAuthTokenMaterial(current) ||
        previous?.everAuthenticated === true ||
        hasOAuthTokenMaterial(previous)
      ) {
        current.everAuthenticated = true;
      }
      this.rememberEntry(serviceId, current);
      if (Object.keys(current).length) all.set(serviceId, current);
      else all.delete(serviceId);
      this.persist(all);
    });
  }
  importOAuth(serviceId: string, credentials: McpOAuthCredentials, overwrite: boolean): boolean {
    return this.locked(() => {
      const all = this.read();
      const previous = all.get(serviceId);
      if (!overwrite && (previous?.accessToken || previous?.refreshToken || Object.values(previous?.headers ?? {}).some(Boolean))) return false;
      if (previous) this.rememberEntry(serviceId, previous);
      const next: McpVaultEntry = {
        headers: previous?.headers,
        env: previous?.env,
        ...(previous?.everAuthenticated === true || hasOAuthTokenMaterial(previous)
          ? { everAuthenticated: true }
          : {}),
        ...credentials,
      };
      if (hasOAuthTokenMaterial(next)) {
        next.everAuthenticated = true;
      }
      this.rememberEntry(serviceId, next);
      all.set(serviceId, next);
      this.persist(all);
      return true;
    });
  }
  clearOAuth(serviceId: string): void {
    this.locked(() => {
      const all = this.read();
      const entry = all.get(serviceId);
      if (!entry) return;
      this.rememberEntry(serviceId, entry);
      const next: McpVaultEntry = {
        headers: entry.headers,
        env: entry.env,
      };
      if (Object.values(next).some((v) => v && Object.keys(v).length))
        all.set(serviceId, next);
      else all.delete(serviceId);
      this.persist(all);
    });
  }
  applySyncBundle(rawBundle: unknown): BundleApplyResult {
    if (!this.dir) throw Error(GENERIC);
    const deletedIds = new Set<string>();
    if (rawBundle && typeof rawBundle === "object" && Array.isArray((rawBundle as { items?: unknown }).items)) {
      for (const item of (rawBundle as { items: unknown[] }).items) {
        if (item && typeof item === "object" && (item as { deleted?: unknown }).deleted === true) {
          const sid = (item as { serviceId?: unknown }).serviceId;
          if (typeof sid === "string" && sid.trim()) deletedIds.add(sid.trim());
        }
      }
    }
    const result = applyMcpVaultSyncBundle(this.resolveDataDir(), rawBundle, { mcpDir: this.dir });
    this.decrypted = undefined;
    this.locked(() => {
      const rawVault = readMcpVaultUnlocked(this.resolveDataDir(), {
        mcpDir: this.dir,
        strictDirCheck: true,
        keyCache: this.keyCache,
      });
      const historyIds = this.readAuthHistoryIds();
      let historyDirty = false;
      for (const id of deletedIds) {
        if (!rawVault.entries.has(id) && historyIds.delete(id)) historyDirty = true;
      }
      for (const [id, entry] of rawVault.entries.entries()) {
        if (hasOAuthTokenMaterial(entry) && !historyIds.has(id)) {
          historyIds.add(id);
          historyDirty = true;
        }
      }
      if (historyDirty) this.writeAuthHistoryIds(historyIds);
    });
    for (const [serviceId, entry] of this.read().entries()) {
      this.rememberEntry(serviceId, entry);
    }
    return result;
  }
  // Only non-secret fields leave this method; private material never does.
  hasAuth(serviceId: string): {
    authenticated: boolean;
    expiresAt?: number;
    headerKeys: string[];
    envKeys: string[];
  } {
    const entry = this.get(serviceId) ?? {};
    return {
      authenticated: !!(entry.accessToken || entry.refreshToken),
      expiresAt: entry.expiresAt,
      headerKeys: Object.keys(entry.headers ?? {}).sort(),
      envKeys: Object.keys(entry.env ?? {}).sort(),
    };
  }
  private secretValues(serviceId?: string): string[] {
    const values = new Set<string>();
    if (serviceId !== undefined) {
      for (const v of this.seenByService.get(serviceId) ?? []) values.add(v);
      try {
        const entry = this.read().get(serviceId);
        if (entry) collect(entry, values);
      } catch {
        /* Redaction still covers in-memory values on store failure. */
      }
      return [...values];
    }
    for (const bucket of this.seenByService.values()) {
      for (const v of bucket) values.add(v);
    }
    try {
      for (const entry of this.read().values()) collect(entry, values);
    } catch {
      /* Redaction still covers in-memory values on store failure. */
    }
    return [...values];
  }
  /**
   * Display-only secret masking for logs and diagnostics.
   * Never call on business MCP transport payloads.
   */
  redact(text: string, serviceId?: string, exactOnly = true): string {
    const values = this.secretValues(serviceId);
    let out = text;
    for (const value of values
      .filter((v) => v.length >= MIN_MCP_SECRET_LEN)
      .sort((a, b) => b.length - a.length))
      out = out.split(value).join(MASK);
    return exactOnly ? out : redactSecrets(out);
  }
  /**
   * Display-only structured redaction (preserves presigned URLs).
   * Never call on business MCP tool calls or responses.
   */
  redactValue<T>(value: T, serviceId?: string): T {
    const ancestors = new WeakSet<object>();
    const visit = (item: unknown): unknown => {
      if (typeof item === "string") {
        if (isPresignedUrl(item)) return item;
        return this.sanitizeString(item, serviceId);
      }
      if (!item || typeof item !== "object") return item;
      if (ancestors.has(item)) return "[Circular]";
      ancestors.add(item);
      try {
        if (Array.isArray(item)) return item.map(visit);
        const out: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(item))
          out[this.sanitizeString(key, serviceId)] =
            key === "nextCursor" && typeof v === "string"
              ? this.redact(v, serviceId, true)
              : visit(v);
        return out;
      } finally {
        ancestors.delete(item);
      }
    };
    return visit(value) as T;
  }
  // Mask both literal and JSON-escaped registered secret values without re-serializing JSON,
  // preserving original whitespace/indentation and integers exceeding Number.MAX_SAFE_INTEGER.
  private sanitizeString(text: string, serviceId?: string): string {
    if (isPresignedUrl(text)) return text;
    const values = this.secretValues(serviceId);
    if (!values.length) return text;
    const expanded = new Set<string>();
    for (const v of values) {
      if (!v || v.length < MIN_MCP_SECRET_LEN) continue;
      expanded.add(v);
      const escaped = JSON.stringify(v).slice(1, -1);
      if (escaped !== v) expanded.add(escaped);
    }
    let out = text;
    for (const value of [...expanded].sort((a, b) => b.length - a.length)) {
      if (out.includes(value)) out = out.split(value).join(MASK);
    }
    return out;
  }
}
