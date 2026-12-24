import { create } from "zustand";
import { APP_VERSION } from "../../shared/appVersion";

export const DEFAULT_RESOURCE_TTL_MS = 180_000;
export const HISTORICAL_USAGE_TTL_MS = 10 * 60_000;
export const DEFAULT_RESOURCE_MAX_AGE_MS = 30 * 60_000;
export const MAX_RESOURCE_ENTRIES = 64;
export const PERSIST_CACHE_ROOT = "syn-cache:";
export const PERSIST_CACHE_PREFIX = `${PERSIST_CACHE_ROOT}${APP_VERSION}:`;

/**
 * Remove persisted localStorage cache entries belonging to any version other than `currentPrefix`
 * (including legacy `syn-cache:v1:*` and unversioned `syn-cache:*` keys).
 */
export function pruneStalePersistedCacheVersions(currentPrefix = PERSIST_CACHE_PREFIX): number {
  let removed = 0;
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") return 0;
    const toDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k || !k.startsWith(PERSIST_CACHE_ROOT)) continue;
      if (!k.startsWith(currentPrefix)) toDelete.push(k);
    }
    for (const k of toDelete) {
      storage.removeItem(k);
      removed++;
    }
  } catch {
    /* ignore storage errors */
  }
  return removed;
}

pruneStalePersistedCacheVersions();

export function clearPersistedResourceCache(predicate?: (restKey: string) => boolean): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") return;
    const toDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k || !k.startsWith(PERSIST_CACHE_PREFIX)) continue;
      const rest = k.slice(PERSIST_CACHE_PREFIX.length);
      if (!predicate || predicate(rest)) toDelete.push(k);
    }
    for (const k of toDelete) storage.removeItem(k);
  } catch {
    /* ignore storage errors */
  }
}

export const GATEWAY_COUPLED_MODULES = [
  "routing",
  "accounts",
  "quotas",
  "liveFeed",
  "usage",
] as const;

export type ResourceRevision = string | number;

export interface ResourceEntry<T> {
  readonly nodeId: string;
  readonly moduleId: string;
  readonly revision: ResourceRevision;
  readonly subKey: string;
  readonly data: T;
  readonly fetchedAt: number;
  readonly connectionGeneration?: number;
}

export interface StreamFrameKey {
  readonly nodeId: string;
  readonly threadId: string;
  readonly seq: number;
}

interface ResourceStoreState {
  /** Monotonic per-(nodeId, moduleId) invalidation counter for reactive subscribers. */
  invalidations: Record<string, number>;
}

export const useResourceMeta = create<ResourceStoreState>(() => ({
  invalidations: {},
}));

const entries = new Map<string, ResourceEntry<unknown>>();
const streamWatermarks = new Map<string, number>();
const readModelRevisions = new Map<string, string>();
const nodeConnectionGenerations = new Map<string, number>();

/** Track the active connection generation for a node so late writes from old connections are dropped. */
export function setResourceNodeGeneration(nodeId: string, generation: number | undefined): void {
  if (!nodeId) return;
  if (generation === undefined) {
    nodeConnectionGenerations.delete(nodeId);
    return;
  }
  const prev = nodeConnectionGenerations.get(nodeId);
  nodeConnectionGenerations.set(nodeId, generation);
  if (prev !== undefined && prev !== generation) {
    invalidateNode(nodeId);
  }
}

export function getResourceNodeGeneration(nodeId: string): number | undefined {
  return nodeConnectionGenerations.get(nodeId);
}

function normalizeRevision(revision: ResourceRevision): string {
  return typeof revision === "number" ? String(revision) : revision;
}

export function getReadModelRevision(nodeId: string, moduleId: string): string | undefined {
  if (!nodeId || !moduleId) return undefined;
  return readModelRevisions.get(modulePrefixKey(nodeId, moduleId));
}

/**
 * Bind a frontend module cache strictly to its backend ReadModelIndex revision.
 * When the observed server revision advances/changes, immediately evict stale entries and bump invalidations.
 */
export function reconcileReadModelRevision(
  nodeId: string,
  moduleId: string,
  revision: ResourceRevision,
): boolean {
  if (!nodeId || !moduleId) return false;
  const key = modulePrefixKey(nodeId, moduleId);
  const next = normalizeRevision(revision);
  const prev = readModelRevisions.get(key);
  readModelRevisions.set(key, next);
  if (prev !== undefined && prev !== next) {
    invalidateModule(moduleId, nodeId);
    return true;
  }
  return false;
}

export function resourceKey(
  nodeId: string,
  moduleId: string,
  revision: ResourceRevision,
  subKey = "",
): string {
  return JSON.stringify([nodeId, moduleId, normalizeRevision(revision), subKey]);
}

function modulePrefixKey(nodeId: string, moduleId: string): string {
  return `${nodeId}::${moduleId}`;
}

export function streamStateKey(nodeId: string, threadId: string, seq: number): string {
  return JSON.stringify([nodeId, threadId, seq]);
}

export function recordStreamSeq(nodeId: string, threadId: string, seq: number): boolean {
  if (!nodeId || !threadId || !Number.isFinite(seq)) return false;
  const key = JSON.stringify([nodeId, threadId]);
  const prev = streamWatermarks.get(key);
  if (prev !== undefined && seq <= prev) return false;
  streamWatermarks.set(key, seq);
  if (streamWatermarks.size > 512) {
    const oldest = streamWatermarks.keys().next().value;
    if (oldest !== undefined) streamWatermarks.delete(oldest);
  }
  return true;
}

export function getStreamSeq(nodeId: string, threadId: string): number | undefined {
  return streamWatermarks.get(JSON.stringify([nodeId, threadId]));
}

export function clearStreamSeq(nodeId: string, threadId?: string): void {
  if (threadId !== undefined) {
    streamWatermarks.delete(JSON.stringify([nodeId, threadId]));
    return;
  }
  for (const key of [...streamWatermarks.keys()]) {
    const parsed = JSON.parse(key) as [string, string];
    if (parsed[0] === nodeId) streamWatermarks.delete(key);
  }
}

export function pruneExpiredResources(now = Date.now(), maxAgeMs = DEFAULT_RESOURCE_MAX_AGE_MS): number {
  let removed = 0;
  for (const [key, entry] of entries) {
    if (now - entry.fetchedAt > maxAgeMs) {
      entries.delete(key);
      removed++;
    }
  }
  return removed;
}

export function readResource<T>(
  nodeId: string,
  moduleId: string,
  revision: ResourceRevision,
  subKey = "",
  connectionGeneration?: number,
): ResourceEntry<T> | undefined {
  if (!nodeId || !moduleId) return undefined;
  pruneExpiredResources();
  const key = resourceKey(nodeId, moduleId, revision, subKey);
  const hit = entries.get(key) as ResourceEntry<T> | undefined;
  if (!hit) return undefined;
  const expectedGen = connectionGeneration ?? nodeConnectionGenerations.get(nodeId);
  if (expectedGen !== undefined && hit.connectionGeneration !== undefined && hit.connectionGeneration !== expectedGen) {
    entries.delete(key);
    return undefined;
  }
  // Refresh LRU recency on read
  entries.delete(key);
  entries.set(key, hit);
  return hit;
}

export function isResourceFresh(
  entry: Pick<ResourceEntry<unknown>, "fetchedAt"> | undefined,
  ttlMs = DEFAULT_RESOURCE_TTL_MS,
): boolean {
  return !!entry && Date.now() - entry.fetchedAt < ttlMs;
}

export function writeResource<T>(
  nodeId: string,
  moduleId: string,
  revision: ResourceRevision,
  data: T,
  subKey = "",
  fetchedAt = Date.now(),
  connectionGeneration?: number,
): ResourceEntry<T> {
  const activeGen = nodeConnectionGenerations.get(nodeId);
  if (connectionGeneration !== undefined && activeGen !== undefined && connectionGeneration !== activeGen) {
    // Reject late write from a superseded connection generation without polluting current cache.
    return { nodeId, moduleId, revision, subKey, data, fetchedAt, connectionGeneration };
  }
  pruneExpiredResources();
  const revNorm = normalizeRevision(revision);
  const effectiveGen = connectionGeneration ?? activeGen;
  // Evict stale revisions of the exact same (nodeId, moduleId, subKey) so old revisions cannot linger.
  for (const [existingKey, existing] of entries) {
    if (
      existing.nodeId === nodeId &&
      existing.moduleId === moduleId &&
      existing.subKey === subKey &&
      (normalizeRevision(existing.revision) !== revNorm ||
        (effectiveGen !== undefined && existing.connectionGeneration !== effectiveGen))
    ) {
      entries.delete(existingKey);
    }
  }
  const key = resourceKey(nodeId, moduleId, revision, subKey);
  entries.delete(key);
  const entry: ResourceEntry<T> = {
    nodeId,
    moduleId,
    revision,
    subKey,
    data,
    fetchedAt,
    ...(effectiveGen !== undefined ? { connectionGeneration: effectiveGen } : {}),
  };
  entries.set(key, entry);
  while (entries.size > MAX_RESOURCE_ENTRIES) {
    const oldest = [...entries].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0]?.[0];
    if (!oldest) break;
    entries.delete(oldest);
  }
  return entry;
}

const invalidationHooks = new Set<(moduleId: string, nodeId?: string) => void>();
const resetHooks = new Set<(modulePrefix?: string) => void>();

export function onResourceInvalidate(hook: (moduleId: string, nodeId?: string) => void): () => void {
  invalidationHooks.add(hook);
  return () => invalidationHooks.delete(hook);
}

export function onResourceClear(hook: (modulePrefix?: string) => void): () => void {
  resetHooks.add(hook);
  return () => resetHooks.delete(hook);
}

function notifyInvalidationHooks(moduleId: string, nodeId?: string): void {
  for (const hook of invalidationHooks) hook(moduleId, nodeId);
}

function bumpInvalidations(pairs: Iterable<[string, string]>) {
  useResourceMeta.setState((s) => {
    const next = { ...s.invalidations };
    for (const [nodeId, moduleId] of pairs) {
      const k = modulePrefixKey(nodeId, moduleId);
      next[k] = (next[k] ?? 0) + 1;
    }
    return { invalidations: next };
  });
}

export function invalidateModule(moduleId: string, nodeId?: string): void {
  const bumped = new Map<string, [string, string]>();
  for (const [key, entry] of entries) {
    if (entry.moduleId === moduleId && (!nodeId || entry.nodeId === nodeId)) {
      entries.delete(key);
      bumped.set(modulePrefixKey(entry.nodeId, entry.moduleId), [entry.nodeId, entry.moduleId]);
    }
  }
  if (nodeId) {
    bumped.set(modulePrefixKey(nodeId, moduleId), [nodeId, moduleId]);
  }
  clearPersistedResourceCache((rest) =>
    nodeId ? rest.startsWith(`${moduleId}:${nodeId}:`) : rest.startsWith(`${moduleId}:`),
  );
  if (bumped.size) bumpInvalidations(bumped.values());
  notifyInvalidationHooks(moduleId, nodeId);
}

export function invalidateGatewayModules(nodeId?: string): void {
  const bumped = new Map<string, [string, string]>();
  const coupled = new Set<string>(GATEWAY_COUPLED_MODULES);
  for (const [key, entry] of entries) {
    if (coupled.has(entry.moduleId) && (!nodeId || entry.nodeId === nodeId)) {
      entries.delete(key);
      bumped.set(modulePrefixKey(entry.nodeId, entry.moduleId), [entry.nodeId, entry.moduleId]);
    }
  }
  if (nodeId) {
    for (const mod of GATEWAY_COUPLED_MODULES) {
      bumped.set(modulePrefixKey(nodeId, mod), [nodeId, mod]);
    }
  }
  clearPersistedResourceCache((rest) =>
    GATEWAY_COUPLED_MODULES.some((mod) =>
      nodeId ? rest.startsWith(`${mod}:${nodeId}:`) : rest.startsWith(`${mod}:`),
    ),
  );
  if (bumped.size) bumpInvalidations(bumped.values());
  for (const mod of GATEWAY_COUPLED_MODULES) notifyInvalidationHooks(mod, nodeId);
}

export function invalidateNode(nodeId: string): void {
  const bumped = new Map<string, [string, string]>();
  for (const [key, entry] of entries) {
    if (entry.nodeId === nodeId) {
      entries.delete(key);
      bumped.set(modulePrefixKey(entry.nodeId, entry.moduleId), [entry.nodeId, entry.moduleId]);
    }
  }
  for (const key of [...readModelRevisions.keys()]) {
    if (key.startsWith(`${nodeId}::`)) readModelRevisions.delete(key);
  }
  clearStreamSeq(nodeId);
  clearPersistedResourceCache((rest) => rest.includes(`:${nodeId}:`));
  if (bumped.size) bumpInvalidations(bumped.values());
}

export function clearResourceStore(modulePrefix?: string): void {
  if (!modulePrefix) {
    entries.clear();
    streamWatermarks.clear();
    readModelRevisions.clear();
    nodeConnectionGenerations.clear();
    useResourceMeta.setState({ invalidations: {} });
    for (const hook of resetHooks) hook(undefined);
    return;
  }
  const cleanPrefix = modulePrefix.replace(/:+$/, "");
  for (const [key, entry] of entries) {
    if (entry.moduleId.startsWith(cleanPrefix) || key.includes(modulePrefix)) {
      entries.delete(key);
    }
  }
  for (const key of readModelRevisions.keys()) {
    const [, mod] = key.split("::");
    if (mod && mod.startsWith(cleanPrefix)) {
      readModelRevisions.delete(key);
    }
  }
  for (const hook of resetHooks) hook(cleanPrefix);
}

export function resourceStoreSize(): number {
  return entries.size;
}

export function useModuleInvalidation(nodeId: string, moduleId: string): number {
  return useResourceMeta((s) => s.invalidations[modulePrefixKey(nodeId, moduleId)] ?? 0);
}
