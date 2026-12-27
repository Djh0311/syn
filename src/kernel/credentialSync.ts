import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { z } from "zod";
import {
  applyApiKeyProvidersSyncBundle, applyMcpVaultSyncBundle, buildExportApiKeyProviderCandidate,
  canonicalHash, CREDENTIAL_BUNDLE_VERSION, FORBIDDEN_APIKEY_PROVIDER_RE, FORBIDDEN_CREDENTIAL_ID_RE,
  hasExtendedApiKeySyncFields, isForbiddenTopLevelCredentialKey, isNewerTimestamp, isSafeMcpPayload,
  IsoTimestampSchema, MCP_SERVICE_ID_RE, McpVaultEntrySchema, nextMonotonicIso,
  readApiKeyProviderStoreSnapshot, readMcpVaultStoreSnapshot, stripApiKeyProvidersToLegacy9Fields,
  stripMcpEntryEnv, SyncItemMetaSchema,
  type BundleApplyResult, type McpVaultEntryPayload, type SyncedApiKeyProviderItem,
  type SyncedMcpSecretItem, type SyncItemMeta,
} from "../infra/gateway/credentialBundleOwner";
import { createModuleStorage, withBoundedFileLock, type SyncOnlyResult } from "../infra/gateway/moduleStorage";
import { isUnifiedConfigInitialized } from "../infra/config/unifiedConfigStore";
import { mutateMcpRemoteSyncRecord, readMcpOverrides, readMcpRemoteSyncRecord } from "../infra/gateway/mcpRemoteSyncStore";
import {
  SyncedMcpRemoteServiceItemSchema, validateSyncableRemoteMcpUrl,
  type McpRemoteSyncRecord, type SyncedMcpRemoteServiceItem,
} from "../shared/contracts/mcpRemoteSync";
import { redactSecrets } from "../shared/redaction";
import { isReadOnlyMachine } from "./config";
import { httpError } from "./db";
import { readGatewayStorageId } from "./gateway/ownGatewayBackend";
import type { KernelContext } from "./modules/context";
import { getPeerBridge, PeerBackoffError } from "./peerBridge";

export const CREDENTIAL_SYNC_VERSION = CREDENTIAL_BUNDLE_VERSION;
export const CREDENTIAL_SYNC_PATH = "/api/sync/credentials";
export const DEFAULT_CREDENTIAL_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SYNC_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_STATE_BYTES = 512 * 1024;
const DEFAULT_PEER_TIMEOUT_MS = 8_000;
const OWNER_DELIVERY_TIMEOUT_MS = 5_000;

export type { McpVaultEntryPayload, SyncedApiKeyProviderItem, SyncedMcpSecretItem };

const RawEnvelopeSchema = z.strictObject({
  version: z.literal(CREDENTIAL_SYNC_VERSION),
  sourceMachineId: z.string().trim().min(1).max(128),
  exportedAt: IsoTimestampSchema,
  apiKeyProviders: z.array(z.unknown()).max(500).default([]),
  mcpSecrets: z.array(z.unknown()).max(500).default([]),
  mcpRemoteServices: z.array(z.unknown()).max(500).optional(),
});

export interface CredentialSyncEnvelope {
  version: typeof CREDENTIAL_SYNC_VERSION;
  sourceMachineId: string;
  exportedAt: string;
  apiKeyProviders: SyncedApiKeyProviderItem[];
  mcpSecrets: SyncedMcpSecretItem[];
  mcpRemoteServices?: SyncedMcpRemoteServiceItem[];
}

export interface CredentialSyncMergeResult {
  appliedApiKeys: number;
  appliedMcp: number;
  skipped: number;
  rejected: number;
  appliedMcpServices?: number;
  mcpConflicts?: number;
}

export interface CredentialSyncPeerResult {
  nodeId: string;
  ok: boolean;
  skippedBackoff?: boolean;
  pushed?: CredentialSyncMergeResult;
  pulled?: CredentialSyncMergeResult;
  error?: string;
}

export interface CredentialSyncRunResult {
  peersAttempted: number;
  peersSucceeded: number;
  peersFailed: number;
  results: CredentialSyncPeerResult[];
}

export interface CredentialSyncContext {
  dir: string;
  machine: { machineId: string };
  closing?: boolean;
  nodeConfigs: () => ReadonlyArray<{ nodeId: string; label?: string; baseUrl: string; isLocal: boolean; token: string }>;
  syncLenny?: () => Promise<unknown> | unknown;
  bus?: KernelContext["bus"];
  descriptors?: KernelContext["descriptors"];
  publishGatewayMcp?: () => void;
  control?: unknown;
}

export interface CredentialSyncPeerOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  direction?: "both" | "push" | "pull";
  respectBackoff?: boolean;
}

const SyncStateSchema = z.object({
  version: z.literal(1).default(1),
  apiKeyProviders: z.record(z.string(), SyncItemMetaSchema).default({}),
  mcpSecrets: z.record(z.string(), SyncItemMetaSchema).default({}),
});
type SyncState = z.infer<typeof SyncStateSchema>;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function assertNoForbiddenTopLevel(raw: unknown): void {
  if (!isPlainObject(raw)) throw httpError(400, "Invalid credential sync envelope");
  for (const key of Object.keys(raw)) {
    if (isForbiddenTopLevelCredentialKey(key)) {
      throw httpError(400, `Forbidden credential category rejected: ${key}`);
    }
  }
}

function pruneSyncState(state: SyncState): SyncState {
  const clone: SyncState = {
    version: 1,
    apiKeyProviders: { ...state.apiKeyProviders },
    mcpSecrets: { ...state.mcpSecrets },
  };
  let serialized = JSON.stringify(clone);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_SYNC_STATE_BYTES) return clone;
  for (const bucket of [clone.apiKeyProviders, clone.mcpSecrets]) {
    const sorted = Object.entries(bucket).sort(
      ([, a], [, b]) =>
        Number(Boolean(b.deleted)) - Number(Boolean(a.deleted)) || Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
    );
    for (const [id] of sorted) {
      if (Buffer.byteLength(serialized, "utf8") <= MAX_SYNC_STATE_BYTES) break;
      delete bucket[id];
      serialized = JSON.stringify(clone);
    }
  }
  return clone;
}

function withSyncStateLock<T>(
  dataDir: string,
  fn: (state: SyncState) => { nextState?: SyncState; value: SyncOnlyResult<T> },
): T {
  const storage = createModuleStorage(dataDir, "credential-sync");
  storage.ensure();
  return withBoundedFileLock(storage.resolve("state.json.lock"), () => {
    let state: SyncState;
    try {
      state = storage.readJson("state.json", SyncStateSchema) ?? {
        version: 1,
        apiKeyProviders: {},
        mcpSecrets: {},
      };
    } catch {
      state = { version: 1, apiKeyProviders: {}, mcpSecrets: {} };
    }
    const { nextState, value } = fn(state);
    if (nextState) storage.writeJson("state.json", pruneSyncState(nextState));
    return value;
  });
}

function readSyncStateSnapshot(dataDir: string): SyncState {
  return withSyncStateLock(dataDir, (state) => ({ value: state }));
}

function markMissingTombstones(
  metaMap: Record<string, SyncItemMeta>,
  seenIds: Set<string>,
  skipIds?: ReadonlySet<string>,
  forbiddenRe: RegExp = FORBIDDEN_CREDENTIAL_ID_RE,
  opts?: { explicitDeletedIds?: ReadonlySet<string>; guardImplicitDeletion?: boolean },
): { ids: Array<[string, string, boolean]>; dirty: boolean; skippedImplicitDeletions: number } {
  const ids: Array<[string, string, boolean]> = [];
  let dirty = false;
  let skippedImplicitDeletions = 0;
  const explicitDeleted = opts?.explicitDeletedIds;
  const liveUnseenWithoutExplicit = Object.entries(metaMap).filter(
    ([id, meta]) =>
      !meta.deleted &&
      !seenIds.has(id) &&
      !skipIds?.has(id) &&
      !forbiddenRe.test(id) &&
      !explicitDeleted?.has(id),
  );
  const suddenEmptyRead = seenIds.size === 0 && liveUnseenWithoutExplicit.length > 0;
  const blockImplicit = Boolean(opts?.guardImplicitDeletion || suddenEmptyRead);

  for (const [id, meta] of Object.entries(metaMap)) {
    if (seenIds.has(id) || skipIds?.has(id) || forbiddenRe.test(id)) continue;
    const isExplicit = Boolean(meta.explicit || explicitDeleted?.has(id));
    if (meta.deleted) {
      if (isExplicit && !meta.explicit) {
        metaMap[id] = { ...meta, explicit: true };
        dirty = true;
      }
      ids.push([id, meta.updatedAt, isExplicit]);
      continue;
    }
    if (isExplicit) {
      metaMap[id] = { updatedAt: nextMonotonicIso(meta.updatedAt), deleted: true, explicit: true };
      dirty = true;
      ids.push([id, metaMap[id].updatedAt, true]);
      continue;
    }
    if (blockImplicit) {
      skippedImplicitDeletions += 1;
      continue;
    }
    metaMap[id] = { updatedAt: nextMonotonicIso(meta.updatedAt), deleted: true };
    dirty = true;
    ids.push([id, metaMap[id].updatedAt, false]);
  }
  return { ids, dirty, skippedImplicitDeletions };
}

export function recordDeletedApiKeyProviderTombstone(dataDir: string, providerId: string): void {
  const normId = providerId.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(normId) || FORBIDDEN_APIKEY_PROVIDER_RE.test(normId)) return;
  withSyncStateLock(dataDir, (state) => ({
    nextState: {
      ...state,
      apiKeyProviders: {
        ...state.apiKeyProviders,
        [normId]: { updatedAt: nextMonotonicIso(state.apiKeyProviders[normId]?.updatedAt), deleted: true, explicit: true },
      },
    },
    value: undefined,
  }));
}

export function recordExplicitMcpSecretDeletion(dataDir: string, serviceId: string): void {
  const normId = serviceId.trim();
  if (!MCP_SERVICE_ID_RE.test(normId) || FORBIDDEN_CREDENTIAL_ID_RE.test(normId)) return;
  withSyncStateLock(dataDir, (state) => ({
    nextState: {
      ...state,
      mcpSecrets: {
        ...state.mcpSecrets,
        [normId]: { updatedAt: nextMonotonicIso(state.mcpSecrets[normId]?.updatedAt), deleted: true, explicit: true },
      },
    },
    value: undefined,
  }));
}

export function exportCredentialSyncEnvelope(dataDir: string, sourceMachineId: string): CredentialSyncEnvelope {
  const nowIso = new Date().toISOString();
  const gatewayDir = path.join(path.resolve(dataDir), "account-gateway");
  fs.mkdirSync(gatewayDir, { recursive: true, mode: 0o700 });
  const { providers, secrets, multiSecrets, tombstones } = readApiKeyProviderStoreSnapshot(dataDir);
  const { entries: mcpEntries, mtimeMs: mcpMtimeMs } = readMcpVaultStoreSnapshot(dataDir);
  const syncRec = readMcpRemoteSyncRecord(dataDir);
  const overrides = readMcpOverrides(dataDir);
  const localStdioIds = new Set<string>([
    ...syncRec.localCatalog.filter((c) => c.transport !== "http" && c.transport !== "sse").map((c) => c.id),
    ...overrides.services.filter((s) => s.transport !== "http" && s.transport !== "sse").map((s) => s.id),
  ]);

  const unifiedConfigActive = isUnifiedConfigInitialized(dataDir);
  const explicitApiDeletedIds = new Set<string>(Object.keys(tombstones));

  return withSyncStateLock(dataDir, (state) => {
    let dirty = false;
    const nextApiMeta = { ...state.apiKeyProviders };
    const nextMcpMeta = { ...state.mcpSecrets };
    const apiKeyProviders: SyncedApiKeyProviderItem[] = [];
    const mcpSecrets: SyncedMcpSecretItem[] = [];
    const seenApiIds = new Set<string>();
    const seenMcpIds = new Set<string>();

    for (const row of providers) {
      const candidate = buildExportApiKeyProviderCandidate(
        row,
        multiSecrets[row.providerId],
        secrets[row.providerId],
      );
      if (!candidate) continue;
      seenApiIds.add(candidate.providerId);
      apiKeyProviders.push(candidate);
      const prev = nextApiMeta[candidate.providerId];
      if (!prev || prev.deleted || prev.updatedAt !== candidate.updatedAt) {
        nextApiMeta[candidate.providerId] = { updatedAt: candidate.updatedAt, deleted: false };
        dirty = true;
      }
    }

    for (const [providerId, deletedAt] of Object.entries(tombstones)) {
      if (seenApiIds.has(providerId) || FORBIDDEN_APIKEY_PROVIDER_RE.test(providerId)) continue;
      const prev = nextApiMeta[providerId];
      if (!prev || !prev.deleted || !prev.explicit || isNewerTimestamp(deletedAt, prev.updatedAt)) {
        nextApiMeta[providerId] = { updatedAt: prev?.deleted && isNewerTimestamp(prev.updatedAt, deletedAt) ? prev.updatedAt : deletedAt, deleted: true, explicit: true };
        dirty = true;
      }
    }

    const explicitApiAll = new Set<string>([
      ...explicitApiDeletedIds,
      ...Object.entries(nextApiMeta).filter(([, m]) => m.explicit === true).map(([id]) => id),
    ]);
    const apiTombs = markMissingTombstones(nextApiMeta, seenApiIds, undefined, FORBIDDEN_APIKEY_PROVIDER_RE, {
      explicitDeletedIds: explicitApiAll,
      guardImplicitDeletion: unifiedConfigActive,
    });
    if (apiTombs.dirty) dirty = true;
    for (const [providerId, updatedAt, explicit] of apiTombs.ids) {
      apiKeyProviders.push({
        providerId, displayName: "", baseUrl: "", enabled: false, models: [], updatedAt, deleted: true,
        ...(explicit ? { explicit: true } : {}),
      } as SyncedApiKeyProviderItem);
    }

    for (const [serviceId, entry] of mcpEntries.entries()) {
      if (localStdioIds.has(serviceId)) continue;
      const parsedEntry = McpVaultEntrySchema.safeParse(entry);
      if (!parsedEntry.success || !MCP_SERVICE_ID_RE.test(serviceId) || FORBIDDEN_CREDENTIAL_ID_RE.test(serviceId) || !isSafeMcpPayload(parsedEntry.data)) {
        continue;
      }
      const shareable = stripMcpEntryEnv(parsedEntry.data);
      if (!shareable) continue;
      seenMcpIds.add(serviceId);
      const hash = canonicalHash(shareable);
      const prev = nextMcpMeta[serviceId];
      let updatedAt = prev?.updatedAt;
      if (!prev || prev.deleted || prev.hash !== hash) {
        updatedAt = nextMonotonicIso(prev?.updatedAt, prev ? Date.now() : mcpMtimeMs);
        nextMcpMeta[serviceId] = { updatedAt, hash, deleted: false };
        dirty = true;
      }
      mcpSecrets.push({ serviceId, secretPayload: shareable, updatedAt: updatedAt! });
    }

    const explicitMcpDeletedIds = new Set<string>(
      Object.entries(nextMcpMeta).filter(([, m]) => m.explicit === true).map(([id]) => id),
    );
    const mcpTombs = markMissingTombstones(nextMcpMeta, seenMcpIds, localStdioIds, FORBIDDEN_CREDENTIAL_ID_RE, {
      explicitDeletedIds: explicitMcpDeletedIds,
      guardImplicitDeletion: unifiedConfigActive,
    });
    if (mcpTombs.dirty) dirty = true;
    for (const [serviceId, updatedAt, explicit] of mcpTombs.ids) {
      mcpSecrets.push({ serviceId, updatedAt, deleted: true, ...(explicit ? { explicit: true } : {}) });
    }
    const skippedTotal = apiTombs.skippedImplicitDeletions + mcpTombs.skippedImplicitDeletions;
    if (skippedTotal > 0) {
      console.warn(
        `[credential-sync] 隐式删除保护已跳过 ${skippedTotal} 条凭据 tombstone 合成（apiKeys=${apiTombs.skippedImplicitDeletions}, mcp=${mcpTombs.skippedImplicitDeletions}）`,
      );
    }

    const remoteServices = exportRemoteMcpServices(dataDir, syncRec, localStdioIds, overrides, unifiedConfigActive);
    return {
      ...(dirty ? { nextState: { version: 1, apiKeyProviders: nextApiMeta, mcpSecrets: nextMcpMeta } } : {}),
      value: {
        version: CREDENTIAL_SYNC_VERSION,
        sourceMachineId,
        exportedAt: nowIso,
        apiKeyProviders,
        mcpSecrets,
        ...(remoteServices.length > 0 ? { mcpRemoteServices: remoteServices } : {}),
      },
    };
  });
}

function exportRemoteMcpServices(
  dataDir: string,
  syncRec: McpRemoteSyncRecord,
  localStdioIds: ReadonlySet<string>,
  overrides = readMcpOverrides(dataDir),
  guardImplicitDeletion = isUnifiedConfigInitialized(dataDir),
): SyncedMcpRemoteServiceItem[] {
  if (!syncRec.localCatalog.length && !overrides.services.length && !Object.keys(syncRec.remoteMeta).length) {
    return [];
  }
  const remoteCandidates = new Map<
    string,
    { serviceId: string; name?: string; description?: string; transport: "http" | "sse"; url: string; enabled: boolean }
  >();
  for (const item of syncRec.localCatalog) {
    if (item.transport !== "http" && item.transport !== "sse") continue;
    const ovField = overrides.fields[item.id];
    const url = ovField?.url ?? item.url;
    const transport = ovField?.transport ?? item.transport;
    const description = ovField?.description ?? item.description;
    const enabled = Object.hasOwn(overrides.enabled, item.id) ? overrides.enabled[item.id] : item.enabled;
    if (url) {
      remoteCandidates.set(item.id, {
        serviceId: item.id,
        name: item.name,
        ...(description !== undefined ? { description } : {}),
        transport,
        url,
        enabled,
      });
    }
  }
  for (const custom of overrides.services) {
    if (custom.transport !== "http" && custom.transport !== "sse") continue;
    const customUrl = custom.url?.trim();
    if (!customUrl || localStdioIds.has(custom.id) || remoteCandidates.has(custom.id)) continue;
    const enabled = Object.hasOwn(overrides.enabled, custom.id)
      ? overrides.enabled[custom.id]
      : custom.enabled !== false;
    remoteCandidates.set(custom.id, {
      serviceId: custom.id,
      name: custom.name?.trim() || custom.id,
      ...(custom.description !== undefined ? { description: custom.description } : {}),
      transport: custom.transport,
      url: customUrl,
      enabled,
    });
  }
  return mutateMcpRemoteSyncRecord(dataDir, (current) => {
    const nextMeta = { ...current.remoteMeta };
    const out: SyncedMcpRemoteServiceItem[] = [];
    const seenIds = new Set<string>();
    let dirty = false;
    for (const [id, cand] of remoteCandidates) {
      if (FORBIDDEN_CREDENTIAL_ID_RE.test(id) || FORBIDDEN_CREDENTIAL_ID_RE.test(cand.name ?? "")) continue;
      const checked = validateSyncableRemoteMcpUrl(cand.url);
      if (!checked.ok) continue;
      const payload = {
        serviceId: id,
        ...(cand.name ? { name: cand.name.slice(0, 120) } : {}),
        ...(cand.description !== undefined ? { description: cand.description.slice(0, 300) } : {}),
        transport: cand.transport,
        url: checked.url,
        enabled: cand.enabled,
      };
      const parsed = SyncedMcpRemoteServiceItemSchema.safeParse({ ...payload, updatedAt: new Date().toISOString() });
      if (!parsed.success) continue;
      seenIds.add(id);
      const hash = canonicalHash(payload);
      const prev = nextMeta[id];
      let updatedAt = prev?.updatedAt;
      if (!prev || prev.deleted || prev.hash !== hash) {
        updatedAt = nextMonotonicIso(prev?.updatedAt);
        nextMeta[id] = { updatedAt, hash, deleted: false };
        dirty = true;
      }
      out.push({ ...payload, updatedAt: updatedAt! });
    }
    const liveUnseenRemoteCount = Object.entries(nextMeta).filter(
      ([id, meta]) => !meta.deleted && !meta.explicit && !seenIds.has(id) && !localStdioIds.has(id) && !FORBIDDEN_CREDENTIAL_ID_RE.test(id),
    ).length;
    const blockImplicitRemote = guardImplicitDeletion || (seenIds.size === 0 && liveUnseenRemoteCount > 0);
    let skippedImplicitRemote = 0;
    for (const [id, meta] of Object.entries(nextMeta)) {
      if (seenIds.has(id) || localStdioIds.has(id) || FORBIDDEN_CREDENTIAL_ID_RE.test(id)) continue;
      if (meta.deleted) {
        out.push({ serviceId: id, updatedAt: meta.updatedAt, deleted: true, ...(meta.explicit ? { explicit: true } : {}) });
        continue;
      }
      if (meta.explicit) {
        nextMeta[id] = { updatedAt: nextMonotonicIso(meta.updatedAt), deleted: true, explicit: true };
        dirty = true;
        out.push({ serviceId: id, updatedAt: nextMeta[id].updatedAt, deleted: true, explicit: true });
        continue;
      }
      if (blockImplicitRemote) {
        skippedImplicitRemote += 1;
        continue;
      }
      nextMeta[id] = { updatedAt: nextMonotonicIso(meta.updatedAt), deleted: true };
      dirty = true;
      out.push({ serviceId: id, updatedAt: nextMeta[id].updatedAt, deleted: true });
    }
    if (skippedImplicitRemote > 0) {
      console.warn(`[credential-sync] 隐式删除保护已跳过 ${skippedImplicitRemote} 条远端 MCP 服务 tombstone 合成`);
    }
    return { ...(dirty ? { next: { ...current, remoteMeta: nextMeta } } : {}), value: out };
  });
}

function buildVersionedBundles(
  envelope: z.infer<typeof RawEnvelopeSchema>,
  state: SyncState,
) {
  const apiBundle = {
    version: CREDENTIAL_SYNC_VERSION,
    exportedAt: envelope.exportedAt,
    items: envelope.apiKeyProviders,
    knownMeta: state.apiKeyProviders,
  };
  const mcpBundle = {
    version: CREDENTIAL_SYNC_VERSION,
    exportedAt: envelope.exportedAt,
    items: envelope.mcpSecrets,
    ...(envelope.mcpRemoteServices?.length ? { remoteServices: envelope.mcpRemoteServices } : {}),
    knownMeta: state.mcpSecrets,
  };
  return { apiBundle, mcpBundle };
}

function formatMergeResult(apiRes: BundleApplyResult, mcpRes: BundleApplyResult): CredentialSyncMergeResult {
  const appliedMcpServices = mcpRes.appliedMcpServices ?? 0;
  const mcpConflicts = mcpRes.mcpConflicts ?? 0;
  return {
    appliedApiKeys: apiRes.applied,
    appliedMcp: mcpRes.applied,
    skipped: (mcpRes.remoteSkipped ?? 0) + apiRes.skipped + mcpRes.skipped,
    rejected: (mcpRes.remoteRejected ?? 0) + apiRes.rejected + mcpRes.rejected,
    ...(appliedMcpServices > 0 ? { appliedMcpServices } : {}),
    ...(mcpConflicts > 0 ? { mcpConflicts } : {}),
  };
}

function mergeSyncMetaByTimestamp(
  current: Record<string, SyncItemMeta>,
  incoming?: Record<string, SyncItemMeta>,
): Record<string, SyncItemMeta> {
  if (!incoming) return current;
  const merged: Record<string, SyncItemMeta> = { ...current };
  for (const [key, incMeta] of Object.entries(incoming)) {
    const curMeta = merged[key];
    if (!curMeta || isNewerTimestamp(incMeta.updatedAt, curMeta.updatedAt)) {
      merged[key] = incMeta;
    } else if (
      incMeta.updatedAt === curMeta.updatedAt &&
      !curMeta.deleted &&
      (incMeta.deleted || incMeta.hash !== curMeta.hash)
    ) {
      merged[key] = incMeta;
    }
  }
  return merged;
}

function persistMergedSyncMeta(
  dataDir: string,
  apiRes?: BundleApplyResult,
  mcpRes?: BundleApplyResult,
): void {
  if (!apiRes && !mcpRes) return;
  withSyncStateLock(dataDir, (state) => {
    const nextApi = mergeSyncMetaByTimestamp(state.apiKeyProviders, apiRes?.nextMeta);
    const nextMcp = mergeSyncMetaByTimestamp(state.mcpSecrets, mcpRes?.nextMeta);
    return {
      nextState: { version: 1, apiKeyProviders: nextApi, mcpSecrets: nextMcp },
      value: undefined,
    };
  });
}

function resolveRunningOwnerEndpoint(ctx: CredentialSyncContext): {
  gatewayUrl?: string;
  mcpUrl?: string;
  storageId?: string;
} {
  const storageId = readGatewayStorageId(ctx.dir);
  if (!storageId) return {};
  const ctrl = ctx.control as
    | {
        ownGatewayUrl?: string;
        accountGateway?: {
          gatewayUrl?: string;
          mcpUrl?: string;
          usesLocalAccountStore?: boolean;
          storageId?: string;
        };
      }
    | undefined;
  const gw = ctrl?.accountGateway;
  if (gw && typeof gw.storageId === "string" && gw.storageId.trim() !== "" && gw.storageId !== storageId) {
    return {};
  }
  const gatewayUrl = gw?.gatewayUrl ?? ctrl?.ownGatewayUrl;
  const mcpUrl = gw?.mcpUrl;
  return { gatewayUrl, mcpUrl, storageId };
}

type OwnerDeliveryErrorKind = "offline_refused" | "timeout_or_aborted" | "transport_other";

function classifyOwnerDeliveryError(err: unknown): OwnerDeliveryErrorKind {
  if (!err || typeof err !== "object") return "transport_other";
  const e = err as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      errors?: Array<{ code?: unknown; message?: unknown }>;
    };
  };
  const codes = [
    e.code,
    e.cause?.code,
    ...(e.cause?.errors?.map((sub) => sub.code) ?? []),
  ].filter((c): c is string => typeof c === "string" && c.length > 0);
  const names = [e.name, e.cause?.name].filter((n): n is string => typeof n === "string" && n.length > 0);
  const messages = [
    e.message,
    e.cause?.message,
    ...(e.cause?.errors?.map((sub) => sub.message) ?? []),
  ].filter((m): m is string => typeof m === "string" && m.length > 0);

  if (
    codes.some((c) => c === "ECONNREFUSED" || c === "ENOTFOUND" || c === "EADDRNOTAVAIL") ||
    messages.some((m) => /\b(?:ECONNREFUSED|ENOTFOUND|EADDRNOTAVAIL)\b|connection refused/i.test(m))
  ) {
    return "offline_refused";
  }
  if (
    names.some((n) => n === "TimeoutError" || n === "AbortError") ||
    codes.some((c) =>
      c === "ETIMEDOUT" ||
      c === "ABORT_ERR" ||
      c === "UND_ERR_CONNECT_TIMEOUT" ||
      c === "UND_ERR_HEADERS_TIMEOUT" ||
      c === "UND_ERR_BODY_TIMEOUT",
    ) ||
    messages.some((m) => /\b(?:ETIMEDOUT|ABORT_ERR)\b|timed?\s*out|aborted/i.test(m))
  ) {
    return "timeout_or_aborted";
  }
  return "transport_other";
}

function resolveOwnerProbeUrl(endpointUrl: string): string {
  const origin = new URL(endpointUrl).origin;
  return endpointUrl.includes("/api/mcp/") ? `${origin}/api/mcp/connections` : `${origin}/status`;
}

async function probeRunningOwnerLiveness(
  endpointUrl: string,
  storageId: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<"alive" | "offline" | "unresponsive"> {
  try {
    const res = await fetchFn(resolveOwnerProbeUrl(endpointUrl), {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-syn-storage-id": storageId,
      },
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(2_000, Math.max(250, timeoutMs))),
    });
    return res.status === 404 ? "offline" : "alive";
  } catch (err) {
    return classifyOwnerDeliveryError(err) === "offline_refused" ? "offline" : "unresponsive";
  }
}

async function postBundleToRunningOwnerOnce(
  endpointUrl: string,
  storageId: string,
  bundle: unknown,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<BundleApplyResult | null> {
  const res = await fetchFn(endpointUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-syn-storage-id": storageId,
    },
    body: JSON.stringify(bundle),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.ok) {
    return (await res.json()) as BundleApplyResult;
  }
  if (res.status === 409 || res.status === 503 || res.status === 404) {
    // Gateway absent, restarting, or storage changed -> fall back to L2 single owner.
    return null;
  }
  const errText = await res.text().catch(() => "");
  throw httpError(
    res.status >= 400 && res.status < 600 ? res.status : 502,
    redactSecrets(errText || `Owner rejected sync bundle (${res.status})`),
  );
}

async function deliverBundleToRunningOwner(
  endpointUrl: string,
  storageId: string,
  bundle: unknown,
  fetchFn: typeof fetch,
  timeoutMs = OWNER_DELIVERY_TIMEOUT_MS,
): Promise<BundleApplyResult | null> {
  try {
    return await postBundleToRunningOwnerOnce(endpointUrl, storageId, bundle, fetchFn, timeoutMs);
  } catch (err) {
    if (err && typeof err === "object" && "status" in err) throw err;
    if (classifyOwnerDeliveryError(err) === "offline_refused") {
      // Loopback gateway not listening -> safe to fall back to L2 local file owner.
      return null;
    }
    // Timeout / AbortError / ambiguous failure: gateway may be alive and slow.
    // Probe liveness before ever falling back to L2 disk; redeliver idempotently if alive.
    const liveness = await probeRunningOwnerLiveness(endpointUrl, storageId, fetchFn, timeoutMs);
    if (liveness === "offline") return null;
    if (liveness === "alive") {
      try {
        return await postBundleToRunningOwnerOnce(endpointUrl, storageId, bundle, fetchFn, timeoutMs);
      } catch (retryErr) {
        if (retryErr && typeof retryErr === "object" && "status" in retryErr) throw retryErr;
        if (classifyOwnerDeliveryError(retryErr) === "offline_refused") return null;
        throw httpError(
          504,
          redactSecrets(
            `Running credential owner timed out on retry: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
          ),
        );
      }
    }
    throw httpError(
      504,
      redactSecrets(
        `Running credential owner timed out and did not answer liveness probe: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }
}

export function mergeCredentialSyncEnvelope(dataDir: string, rawEnvelope: unknown): CredentialSyncMergeResult {
  assertNoForbiddenTopLevel(rawEnvelope);
  const envelope = RawEnvelopeSchema.parse(rawEnvelope);

  return withSyncStateLock(dataDir, (state) => {
    const { apiBundle, mcpBundle } = buildVersionedBundles(envelope, state);
    const apiRes = envelope.apiKeyProviders.length
      ? applyApiKeyProvidersSyncBundle(dataDir, apiBundle)
      : { applied: 0, skipped: 0, rejected: 0, nextMeta: state.apiKeyProviders };
    const mcpRes =
      envelope.mcpSecrets.length || envelope.mcpRemoteServices?.length
        ? applyMcpVaultSyncBundle(dataDir, mcpBundle)
        : { applied: 0, skipped: 0, rejected: 0, nextMeta: state.mcpSecrets };

    const stateDirty =
      apiRes.applied > 0 ||
      mcpRes.applied > 0 ||
      (mcpRes.cleared ?? 0) > 0 ||
      Object.keys(apiRes.nextMeta).length !== Object.keys(state.apiKeyProviders).length ||
      Object.keys(mcpRes.nextMeta).length !== Object.keys(state.mcpSecrets).length;
    return {
      ...(stateDirty
        ? {
            nextState: {
              version: 1,
              apiKeyProviders: apiRes.nextMeta,
              mcpSecrets: mcpRes.nextMeta,
            },
          }
        : {}),
      value: formatMergeResult(apiRes, mcpRes),
    };
  });
}

const credentialSyncDeliveryQueues = new Map<string, Promise<void>>();

function runSerializedCredentialDelivery<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(dataDir);
  const prev = credentialSyncDeliveryQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = () => {
    if (credentialSyncDeliveryQueues.get(key) === settled) credentialSyncDeliveryQueues.delete(key);
  };
  const settled = next.then(cleanup, cleanup);
  credentialSyncDeliveryQueues.set(key, settled);
  return next;
}

/**
 * Courier delivery entry for credential sync: builds versioned bundles and prefers
 * delivering to the running local account-gateway owner over HTTP; falls back to
 * the single L2 credentialBundleOwner when no local gateway process owns ctx.dir.
 */
export async function deliverCredentialSyncEnvelopeViaOwner(
  ctx: Pick<CredentialSyncContext, "dir" | "control">,
  rawEnvelope: unknown,
  opts?: { fetchImpl?: typeof fetch; ownerTimeoutMs?: number },
): Promise<CredentialSyncMergeResult> {
  assertNoForbiddenTopLevel(rawEnvelope);
  const envelope = RawEnvelopeSchema.parse(rawEnvelope);
  return runSerializedCredentialDelivery(ctx.dir, async () => {
    const stateSnapshot = readSyncStateSnapshot(ctx.dir);
    const { apiBundle, mcpBundle } = buildVersionedBundles(envelope, stateSnapshot);
    const owner = resolveRunningOwnerEndpoint(ctx as CredentialSyncContext);
    const fetchFn = opts?.fetchImpl ?? fetch;
    const ownerTimeoutMs = opts?.ownerTimeoutMs ?? OWNER_DELIVERY_TIMEOUT_MS;

    let apiRes: BundleApplyResult;
    if (envelope.apiKeyProviders.length) {
      const delivered =
        owner.gatewayUrl && owner.storageId
          ? await deliverBundleToRunningOwner(
              `${owner.gatewayUrl}/api/api-key-providers/sync-apply`,
              owner.storageId,
              apiBundle,
              fetchFn,
              ownerTimeoutMs,
            )
          : null;
      apiRes = delivered ?? applyApiKeyProvidersSyncBundle(ctx.dir, apiBundle);
    } else {
      apiRes = { applied: 0, skipped: 0, rejected: 0, nextMeta: stateSnapshot.apiKeyProviders };
    }

    let mcpRes: BundleApplyResult;
    if (envelope.mcpSecrets.length || envelope.mcpRemoteServices?.length) {
      const delivered =
        owner.mcpUrl && owner.storageId
          ? await deliverBundleToRunningOwner(
              `${owner.mcpUrl}/api/mcp/vault/sync-apply`,
              owner.storageId,
              mcpBundle,
              fetchFn,
              ownerTimeoutMs,
            )
          : null;
      mcpRes = delivered ?? applyMcpVaultSyncBundle(ctx.dir, mcpBundle);
    } else {
      mcpRes = { applied: 0, skipped: 0, rejected: 0, nextMeta: stateSnapshot.mcpSecrets };
    }

    persistMergedSyncMeta(
      ctx.dir,
      envelope.apiKeyProviders.length ? apiRes : undefined,
      envelope.mcpSecrets.length || envelope.mcpRemoteServices?.length ? mcpRes : undefined,
    );

    return formatMergeResult(apiRes, mcpRes);
  });
}

function parseErrorPayloadText(rawText: string): { detail: string; parsed?: Record<string, unknown> } {
  const trimmed = rawText.trim();
  if (!trimmed) return { detail: "" };
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      const errObj = isPlainObject(parsed.error) ? parsed.error : undefined;
      const msg =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof parsed.message === "string"
              ? parsed.message
              : trimmed;
      return { detail: redactSecrets(msg).slice(0, 200), parsed };
    }
  } catch {
    /* Non-JSON error body */
  }
  return { detail: redactSecrets(trimmed).slice(0, 200) };
}

const TOP_LEVEL_UNSUPPORTED_MCP_REMOTE_RE =
  /(?:unrecognized\s+key\(s\)\s+in\s+object\s*:\s*['"`]?mcpRemoteServices\b(?!['"`]?\s*,\s*['"`])|(?:unknown|unrecognized|unsupported)\s+(?:top[- ]level\s+)?(?:field|key|property)\s*[:'"` ]*mcpRemoteServices\b(?!['"`]?\s*,\s*['"`]))/i;
const SUBPATH_MCP_REMOTE_RE = /\bmcpRemoteServices(?:\.|\[)/;

export function isUnsupportedMcpRemoteServices400(rawText: string): boolean {
  const { parsed } = parseErrorPayloadText(rawText);
  if (parsed) {
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues
      : isPlainObject(parsed.error) && Array.isArray(parsed.error.issues)
        ? parsed.error.issues
        : [];
    if (issues.length > 0) {
      return issues.every(
        (issue) =>
          isPlainObject(issue) &&
          issue.code === "unrecognized_keys" &&
          (!Array.isArray(issue.path) || issue.path.length === 0) &&
          Array.isArray(issue.keys) &&
          issue.keys.length > 0 &&
          issue.keys.every((k) => k === "mcpRemoteServices"),
      );
    }
    const code =
      typeof parsed.code === "string"
        ? parsed.code
        : isPlainObject(parsed.error) && typeof parsed.error.code === "string"
          ? parsed.error.code
          : "";
    if (code && !/^(?:unrecognized_keys|unknown_field|unsupported_field)$/i.test(code)) {
      return false;
    }
  }
  if (SUBPATH_MCP_REMOTE_RE.test(rawText)) return false;
  return TOP_LEVEL_UNSUPPORTED_MCP_REMOTE_RE.test(rawText);
}

function afterLocalMerge(ctx: CredentialSyncContext, result: CredentialSyncMergeResult): void {
  if (ctx.closing) return;
  if (result.appliedApiKeys > 0) {
    void Promise.resolve(ctx.syncLenny?.())
      .then(() => {
        if (!ctx.closing && ctx.descriptors) ctx.bus?.emit({ type: "entries-updated", entries: ctx.descriptors() });
      })
      .catch((err) => {
        console.warn("[CredentialSync] 同步后刷新模型目录失败:", redactSecrets(err instanceof Error ? err.message : String(err)));
      });
  }
  if (result.appliedMcp > 0 || (result.appliedMcpServices ?? 0) > 0 || (result.mcpConflicts ?? 0) > 0) {
    const control = ctx.control as
      | { reloadMcpState?: () => Promise<unknown>; accountGateway?: { reloadMcpState?: () => Promise<unknown> } }
      | undefined;
    const reload = control?.reloadMcpState?.() ?? control?.accountGateway?.reloadMcpState?.();
    void Promise.resolve(reload)
      .then(() => {
        if (!ctx.closing) ctx.publishGatewayMcp?.();
      })
      .catch((err) => {
        console.warn("[CredentialSync] 同步后热重载 MCP 网关失败:", redactSecrets(err instanceof Error ? err.message : String(err)));
      });
  }
}

function downgradeOutboundEnvelope(
  env: Omit<CredentialSyncEnvelope, "mcpRemoteServices"> & { mcpRemoteServices?: SyncedMcpRemoteServiceItem[] },
  opts: { legacyApiKeys: boolean; extItems?: SyncedApiKeyProviderItem[] },
) {
  const stripExp = <T extends Record<string, unknown>>(items: readonly T[]): T[] =>
    items.map((it) => ("explicit" in it ? (({ explicit: _e, ...rest }) => rest as T)(it) : it));
  const apiSource = opts.legacyApiKeys && opts.extItems?.length ? opts.extItems : env.apiKeyProviders;
  return {
    ...env,
    apiKeyProviders: opts.legacyApiKeys
      ? stripApiKeyProvidersToLegacy9Fields(apiSource)
      : (stripExp(env.apiKeyProviders as unknown as Record<string, unknown>[]) as unknown as SyncedApiKeyProviderItem[]),
    mcpSecrets: stripExp(env.mcpSecrets as unknown as Record<string, unknown>[]) as unknown as SyncedMcpSecretItem[],
    ...(env.mcpRemoteServices
      ? { mcpRemoteServices: stripExp(env.mcpRemoteServices as unknown as Record<string, unknown>[]) as unknown as SyncedMcpRemoteServiceItem[] }
      : {}),
  };
}

export async function syncCredentialsWithPeers(
  ctx: CredentialSyncContext,
  opts: CredentialSyncPeerOptions = {},
): Promise<CredentialSyncRunResult> {
  if (ctx.closing || isReadOnlyMachine(ctx.dir)) {
    return { peersAttempted: 0, peersSucceeded: 0, peersFailed: 0, results: [] };
  }
  const peers = ctx.nodeConfigs().filter((n) => !n.isLocal && Boolean(n.baseUrl?.trim()) && Boolean(n.token?.trim()));
  if (!peers.length) return { peersAttempted: 0, peersSucceeded: 0, peersFailed: 0, results: [] };

  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
  const direction = opts.direction ?? "both";
  const skipIfBackedOff = opts.respectBackoff === true;
  const bridge = getPeerBridge(ctx.dir);
  const localEnvelope = direction !== "pull" ? exportCredentialSyncEnvelope(ctx.dir, ctx.machine.machineId) : undefined;
  const results = await Promise.all(
    peers.map(async (peer): Promise<CredentialSyncPeerResult> => {
      if (skipIfBackedOff && bridge.isInBackoff(peer.nodeId)) {
        return { nodeId: peer.nodeId, ok: false, skippedBackoff: true };
      }
      try {
        let pushed: CredentialSyncMergeResult | undefined;
        let pulled: CredentialSyncMergeResult | undefined;
        if (direction !== "pull" && localEnvelope) {
          const hasExplicitFlag =
            localEnvelope.apiKeyProviders.some((i) => (i as { explicit?: boolean }).explicit === true) ||
            localEnvelope.mcpSecrets.some((i) => i.explicit === true) ||
            Boolean(localEnvelope.mcpRemoteServices?.some((i) => i.explicit === true));
          const hasApiExt = hasExtendedApiKeySyncFields(localEnvelope.apiKeyProviders);
          let sentEnvelope: Omit<CredentialSyncEnvelope, "mcpRemoteServices"> & {
            mcpRemoteServices?: SyncedMcpRemoteServiceItem[];
          } = localEnvelope;
          let usedLegacyApiKeys = false;
          let strippedExplicit = false;
          const postEnvelope = (payload: unknown, backoff: boolean) =>
            bridge.fetch(peer, CREDENTIAL_SYNC_PATH, {
              method: "POST",
              body: JSON.stringify(payload),
              timeoutMs,
              fetchImpl: opts.fetchImpl,
              skipIfBackedOff: backoff,
            });
          let res = await postEnvelope(sentEnvelope, skipIfBackedOff);
          if (!res.ok && res.status === 400) {
            const errText = await res.text().catch(() => "");
            if (sentEnvelope.mcpRemoteServices !== undefined && isUnsupportedMcpRemoteServices400(errText)) {
              const { mcpRemoteServices: _ignored, ...noRemote } = sentEnvelope;
              sentEnvelope = noRemote;
              res = await postEnvelope(sentEnvelope, false);
              if (!res.ok && res.status === 400 && (hasApiExt || hasExplicitFlag) && !usedLegacyApiKeys) {
                usedLegacyApiKeys = hasApiExt;
                strippedExplicit = true;
                sentEnvelope = downgradeOutboundEnvelope(sentEnvelope, { legacyApiKeys: hasApiExt });
                res = await postEnvelope(sentEnvelope, false);
              }
            } else if ((hasApiExt || hasExplicitFlag) && !usedLegacyApiKeys) {
              usedLegacyApiKeys = hasApiExt;
              strippedExplicit = true;
              sentEnvelope = downgradeOutboundEnvelope(sentEnvelope, { legacyApiKeys: hasApiExt });
              res = await postEnvelope(sentEnvelope, false);
            } else {
              const { detail } = parseErrorPayloadText(errText);
              throw new Error(detail ? `HTTP ${res.status} on push: ${detail}` : `HTTP ${res.status} on push`);
            }
          }
          if (!res.ok) throw new Error(`HTTP ${res.status} on push`);
          pushed = (await res.json()) as CredentialSyncMergeResult;
          if (((hasApiExt && !usedLegacyApiKeys) || (hasExplicitFlag && !strippedExplicit)) && pushed.rejected > 0) {
            usedLegacyApiKeys = true;
            strippedExplicit = true;
            const extItems = hasApiExt ? sentEnvelope.apiKeyProviders.filter((item) => hasExtendedApiKeySyncFields([item])) : [];
            const downgraded = downgradeOutboundEnvelope(sentEnvelope, { legacyApiKeys: hasApiExt, extItems });
            const retryRes = await postEnvelope(downgraded, false);
            if (!retryRes.ok) {
              const retryErrText = await retryRes.text().catch(() => "");
              const { detail } = parseErrorPayloadText(retryErrText);
              throw new Error(detail ? `HTTP ${retryRes.status} on push retry: ${detail}` : `HTTP ${retryRes.status} on push retry`);
            }
            const retryPushed = (await retryRes.json()) as CredentialSyncMergeResult;
            const appliedMcpServices = (pushed.appliedMcpServices ?? 0) + (retryPushed.appliedMcpServices ?? 0);
            const mcpConflicts = (pushed.mcpConflicts ?? 0) + (retryPushed.mcpConflicts ?? 0);
            pushed = {
              appliedApiKeys: pushed.appliedApiKeys + retryPushed.appliedApiKeys,
              appliedMcp: pushed.appliedMcp + retryPushed.appliedMcp,
              skipped: pushed.skipped + retryPushed.skipped,
              rejected: Math.max(0, pushed.rejected - extItems.length) + retryPushed.rejected,
              ...(appliedMcpServices > 0 ? { appliedMcpServices } : {}),
              ...(mcpConflicts > 0 ? { mcpConflicts } : {}),
            };
          }
        }
        if (direction !== "push") {
          const res = await bridge.fetch(peer, CREDENTIAL_SYNC_PATH, {
            method: "GET",
            timeoutMs,
            fetchImpl: opts.fetchImpl,
            skipIfBackedOff,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status} on pull`);
          pulled = await deliverCredentialSyncEnvelopeViaOwner(ctx, await res.json(), { fetchImpl: fetchFn });
          afterLocalMerge(ctx, pulled);
        }
        return { nodeId: peer.nodeId, ok: true, ...(pushed ? { pushed } : {}), ...(pulled ? { pulled } : {}) };
      } catch (err) {
        if (err instanceof PeerBackoffError) {
          return { nodeId: peer.nodeId, ok: false, skippedBackoff: true };
        }
        const safeErr = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240);
        console.warn(`[CredentialSync] 节点 ${peer.nodeId} 凭证同步降级跳过: ${safeErr}`);
        return { nodeId: peer.nodeId, ok: false, error: safeErr };
      }
    }),
  );
  const peersSucceeded = results.filter((r) => r.ok).length;
  return { peersAttempted: peers.length, peersSucceeded, peersFailed: results.length - peersSucceeded, results };
}

async function readBoundedJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_SYNC_BODY_BYTES) throw httpError(413, "Credential sync payload too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw httpError(400, "Invalid JSON");
  }
}

type PushTrigger = (event: { reason: "upsert" | "delete"; providerId?: string }) => Promise<void>;
const activePushTriggers = new Set<PushTrigger>();

export async function triggerActiveCredentialSyncPush(event: {
  reason: "upsert" | "delete";
  providerId?: string;
}): Promise<void> {
  if (!activePushTriggers.size) return;
  await Promise.allSettled([...activePushTriggers].map((fn) => fn(event)));
}

export function createCredentialSyncHandler(
  ctx: KernelContext,
  opts: { intervalMs?: number; fetchImpl?: typeof fetch; enableTimerInTests?: boolean } = {},
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight: Promise<CredentialSyncRunResult> | undefined;
  let pendingFollowup: { direction: "both" | "push"; respectBackoff?: boolean } | null = null;
  const pendingRetryPeers = new Set<string>();
  let stopped = false;
  const runSync = (
    direction: "both" | "push" | "pull" = "both",
    runOpts?: { respectBackoff?: boolean },
  ): Promise<CredentialSyncRunResult> => {
    if (inflight) {
      if (direction === "both") {
        pendingFollowup = {
          direction: "both",
          respectBackoff: pendingFollowup
            ? Boolean(pendingFollowup.respectBackoff && runOpts?.respectBackoff)
            : runOpts?.respectBackoff,
        };
      } else if (direction === "push") {
        pendingFollowup = {
          direction: pendingFollowup?.direction ?? "push",
          respectBackoff: false,
        };
      }
      return inflight;
    }
    inflight = syncCredentialsWithPeers(ctx, {
      fetchImpl: opts.fetchImpl,
      direction,
      respectBackoff: runOpts?.respectBackoff,
    })
      .then((result) => {
        for (const peerRes of result.results) {
          if (peerRes.ok) pendingRetryPeers.delete(peerRes.nodeId);
          else pendingRetryPeers.add(peerRes.nodeId);
        }
        return result;
      })
      .finally(() => {
        inflight = undefined;
        if (!stopped && !ctx.closing && !isReadOnlyMachine(ctx.dir) && pendingFollowup) {
          const next = pendingFollowup;
          pendingFollowup = null;
          void runSync(next.direction, { respectBackoff: next.respectBackoff }).catch((err) => {
            console.warn("[CredentialSync] 尾部补推同步失败:", redactSecrets(err instanceof Error ? err.message : String(err)));
          });
        }
      });
    return inflight;
  };
  const offPeerOnline = getPeerBridge(ctx.dir).onPeerOnline((nodeId, info) => {
    if (stopped || ctx.closing || isReadOnlyMachine(ctx.dir)) return;
    if (!info.wasBackedOff && !pendingRetryPeers.has(nodeId)) return;
    void runSync("both", { respectBackoff: true }).catch((err) => {
      console.warn("[CredentialSync] 节点上线补推同步失败:", redactSecrets(err instanceof Error ? err.message : String(err)));
    });
  });
  const pushTrigger: PushTrigger = async (event) => {
    if (stopped || ctx.closing || isReadOnlyMachine(ctx.dir)) return;
    if (event.reason === "delete" && event.providerId) recordDeletedApiKeyProviderTombstone(ctx.dir, event.providerId);
    if (inflight) {
      pendingFollowup = { direction: pendingFollowup?.direction ?? "push", respectBackoff: false };
      await inflight;
      return;
    }
    await runSync("push");
  };
  activePushTriggers.add(pushTrigger);

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!ctx.config.authStore.authenticate(bearer)) throw httpError(401, "Unauthorized");
    if (ctx.closing) throw httpError(503, "Kernel shutting down");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") return exportCredentialSyncEnvelope(ctx.dir, ctx.machine.machineId);
    if (req.method === "POST") {
      const body = await readBoundedJsonBody(req);
      if (!ctx.config.authStore.authenticate(bearer)) throw httpError(401, "Revoked");
      if (ctx.closing) throw httpError(503, "Kernel shutting down");
      const result = await deliverCredentialSyncEnvelopeViaOwner(ctx, body, { fetchImpl: opts.fetchImpl });
      afterLocalMerge(ctx, result);
      return result;
    }
    throw httpError(405, "Method not allowed");
  }

  return {
    tryHandle: (req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> | null =>
      (req.url ?? "/").split("?")[0] === CREDENTIAL_SYNC_PATH ? handle(req, res) : null,
    startPeriodicSync(): void {
      if (timer || ctx.closing || isReadOnlyMachine(ctx.dir)) return;
      if ((process.env.VITEST === "true" || process.env.NODE_ENV === "test") && !opts.enableTimerInTests) return;
      timer = setInterval(() => {
        if (ctx.closing) return;
        void runSync("both", { respectBackoff: true }).catch((err) => {
          console.warn("[CredentialSync] 定时对账同步失败:", redactSecrets(err instanceof Error ? err.message : String(err)));
        });
      }, opts.intervalMs ?? DEFAULT_CREDENTIAL_SYNC_INTERVAL_MS);
      timer.unref?.();
    },
    syncNow: (direction?: "both" | "push" | "pull") => runSync(direction),
    dispose(): void {
      stopped = true;
      pendingFollowup = null;
      pendingRetryPeers.clear();
      offPeerOnline();
      activePushTriggers.delete(pushTrigger);
      if (timer) { clearInterval(timer); timer = undefined; }
    },
  };
}
