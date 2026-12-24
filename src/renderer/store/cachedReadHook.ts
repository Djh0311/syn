import { useEffect, useState } from "react";
import { APP_VERSION } from "../../shared/appVersion";
import { errorLabel, setState, useWorkbench } from "./nodeConnectionStore";
import { readPersisted, writePersisted } from "./persistedState";
import {
  DEFAULT_RESOURCE_MAX_AGE_MS,
  isResourceFresh,
  PERSIST_CACHE_PREFIX,
  readResource,
  useModuleInvalidation,
  writeResource,
} from "./resourceStore";

export function usePageNode(includeOffline = false) {
  const nodes = Object.values(useWorkbench((s) => s.nodes));
  const online = nodes.filter((n) => n.status === "online");
  const choice = useWorkbench((s) => s.pageNodeChoice);
  const choose = (pageNodeChoice: string) => {
    writePersisted("syn-ui:page-node-choice", pageNodeChoice);
    setState({ pageNodeChoice });
  };
  const node =
    (includeOffline ? nodes : online).find((n) => n.config.nodeId === choice) ??
    online.find((n) => n.config.isLocal) ??
    online[0] ??
    (includeOffline ? nodes[0] : undefined);
  return { nodes, online, nodeId: node?.config.nodeId ?? "", choose };
}

// Keep the last result during an invalidation, but never show another node or document's data.
export function useNodeRead<T>(key: string, version: number, read: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    Promise.resolve()
      .then(() => read(abort.signal))
      .then((data) => {
        if (!abort.signal.aborted) setResult({ key, data });
      })
      .catch((error) => {
        if (!abort.signal.aborted) setResult({ key, error: errorLabel(error) });
      });
    return () => abort.abort();
  }, [key, version, read]);
  return result?.key === key ? result : undefined;
}

function skipPersistedCacheInTest(): boolean {
  return (
    typeof process !== "undefined" &&
    Boolean(process.env?.VITEST) &&
    !(globalThis as { __synAllowPersistCacheInTest?: boolean }).__synAllowPersistCacheInTest
  );
}

function readPersistedCache<T>(
  fullKey: string,
  maxAgeMs = DEFAULT_RESOURCE_MAX_AGE_MS,
  expectedRevision?: string,
): { data: T; fetchedAt: number } | undefined {
  if (skipPersistedCacheInTest()) return undefined;
  try {
    const storageKey = PERSIST_CACHE_PREFIX + fullKey;
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as {
      data?: T;
      fetchedAt?: number;
      version?: string;
      revision?: string;
    };
    if (
      parsed &&
      parsed.data !== undefined &&
      typeof parsed.fetchedAt === "number" &&
      Number.isFinite(parsed.fetchedAt) &&
      (parsed.version === undefined || parsed.version === APP_VERSION) &&
      (parsed.revision === undefined || expectedRevision === undefined || parsed.revision === expectedRevision)
    ) {
      const age = Date.now() - parsed.fetchedAt;
      if (age >= -60_000 && age <= maxAgeMs) {
        return { data: parsed.data, fetchedAt: parsed.fetchedAt };
      }
    }
    globalThis.localStorage?.removeItem(storageKey);
  } catch {
    /* ignore storage errors */
  }
  return undefined;
}

function pruneOlderPersistedRevisions(moduleId: string, nodeId: string, activeStorageKey: string): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") return;
    const scopePrefix = `${PERSIST_CACHE_PREFIX}${moduleId}:${nodeId}:`;
    const stale: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(scopePrefix) && k !== activeStorageKey) stale.push(k);
    }
    for (const k of stale) storage.removeItem(k);
  } catch {
    /* ignore storage errors */
  }
}

function writePersistedCache<T>(
  moduleId: string,
  nodeId: string,
  fullKey: string,
  data: T,
  fetchedAt = Date.now(),
  revision?: string,
) {
  if (skipPersistedCacheInTest()) return;
  try {
    const storageKey = PERSIST_CACHE_PREFIX + fullKey;
    const payload = JSON.stringify({
      data,
      fetchedAt,
      version: APP_VERSION,
      ...(revision !== undefined ? { revision } : {}),
    });
    if (payload.length <= 262_144) {
      pruneOlderPersistedRevisions(moduleId, nodeId, storageKey);
      globalThis.localStorage?.setItem(storageKey, payload);
    }
  } catch {
    /* ignore storage quota errors */
  }
}

export interface CachedNodeReadResult<T> {
  key: string;
  data?: T;
  error?: string;
  stale?: boolean;
  fetchedAt?: number;
  revision?: string;
}

/**
 * SWR-cached variant of useNodeRead:
 * - Strictly keyed by APP_VERSION + ReadModelIndex revision (`revision#invalidationTick`)
 * - Bounds localStorage age, evicts older persisted revisions on write
 * - Preserves prior node data as stale while surfacing refresh errors ("保旧记错", F-046 / U5).
 */
export function useCachedNodeRead<T>(
  moduleId: string,
  nodeId: string,
  revision: number | string,
  read: (signal: AbortSignal) => Promise<T>,
  ttlMs = 120_000,
  maxAgeMs = Math.max(ttlMs * 5, DEFAULT_RESOURCE_MAX_AGE_MS),
): CachedNodeReadResult<T> | undefined {
  const invalidationTick = useModuleInvalidation(nodeId, moduleId);
  const connectionGeneration = useWorkbench((s) => (nodeId ? s.nodes[nodeId]?.connectionGeneration : undefined));
  const effectiveRevision =
    connectionGeneration !== undefined
      ? `${String(revision)}#${invalidationTick}@g${connectionGeneration}`
      : `${String(revision)}#${invalidationTick}`;
  const fullKey = nodeId ? `${moduleId}:${nodeId}:${effectiveRevision}` : "";

  const readInitial = (): CachedNodeReadResult<T> | undefined => {
    if (!nodeId) return undefined;
    const mem = readResource<T>(nodeId, moduleId, effectiveRevision, "", connectionGeneration);
    if (mem) {
      return {
        key: nodeId,
        data: mem.data,
        fetchedAt: mem.fetchedAt,
        stale: !isResourceFresh({ fetchedAt: mem.fetchedAt }, ttlMs),
        revision: effectiveRevision,
      };
    }
    const persisted = readPersistedCache<T>(fullKey, maxAgeMs, effectiveRevision);
    if (persisted) {
      writeResource(nodeId, moduleId, effectiveRevision, persisted.data, "", persisted.fetchedAt, connectionGeneration);
      return {
        key: nodeId,
        data: persisted.data,
        fetchedAt: persisted.fetchedAt,
        stale: !isResourceFresh({ fetchedAt: persisted.fetchedAt }, ttlMs),
        revision: effectiveRevision,
      };
    }
    return undefined;
  };

  const [result, setResult] = useState<CachedNodeReadResult<T> | undefined>(readInitial);

  useEffect(() => {
    if (!nodeId || !fullKey) return;
    const isSameGeneration = () =>
      useWorkbench.getState().nodes[nodeId]?.connectionGeneration === connectionGeneration;
    const cached = readResource<T>(nodeId, moduleId, effectiveRevision, "", connectionGeneration);
    let effectiveFetchedAt = cached?.fetchedAt;
    if (cached) {
      const stale = !isResourceFresh({ fetchedAt: cached.fetchedAt }, ttlMs);
      setResult((prev) =>
        prev?.key === nodeId &&
        prev.data === cached.data &&
        prev.fetchedAt === cached.fetchedAt &&
        prev.revision === effectiveRevision &&
        !prev.error
          ? prev
          : { key: nodeId, data: cached.data, fetchedAt: cached.fetchedAt, stale, revision: effectiveRevision },
      );
    } else {
      const persisted = readPersistedCache<T>(fullKey, maxAgeMs, effectiveRevision);
      if (persisted) {
        effectiveFetchedAt = persisted.fetchedAt;
        writeResource(nodeId, moduleId, effectiveRevision, persisted.data, "", persisted.fetchedAt, connectionGeneration);
        setResult({
          key: nodeId,
          data: persisted.data,
          fetchedAt: persisted.fetchedAt,
          stale: !isResourceFresh({ fetchedAt: persisted.fetchedAt }, ttlMs),
          revision: effectiveRevision,
        });
      } else {
        setResult((prev) =>
          prev?.key === nodeId && prev.data !== undefined && prev.revision?.endsWith(`@g${connectionGeneration}`) === (connectionGeneration !== undefined)
            ? { ...prev, stale: true }
            : prev?.key === nodeId && connectionGeneration === undefined
              ? prev
              : undefined,
        );
      }
    }
    const isTestEnv = skipPersistedCacheInTest();
    if (!isTestEnv && effectiveFetchedAt !== undefined && isResourceFresh({ fetchedAt: effectiveFetchedAt }, ttlMs)) {
      return;
    }
    const abort = new AbortController();
    Promise.resolve()
      .then(() => read(abort.signal))
      .then((data) => {
        if (abort.signal.aborted || !isSameGeneration()) return;
        const now = Date.now();
        writeResource(nodeId, moduleId, effectiveRevision, data, "", now, connectionGeneration);
        writePersistedCache(moduleId, nodeId, fullKey, data, now, effectiveRevision);
        setResult({ key: nodeId, data, fetchedAt: now, stale: false, revision: effectiveRevision });
      })
      .catch((error) => {
        if (abort.signal.aborted || !isSameGeneration()) return;
        const msg = errorLabel(error);
        setResult((prev) => {
          if (prev?.key === nodeId && prev.data !== undefined && prev.revision?.includes(`@g${connectionGeneration}`) === (connectionGeneration !== undefined)) {
            return {
              key: nodeId,
              data: prev.data,
              fetchedAt: prev.fetchedAt,
              stale: true,
              error: msg,
              revision: prev.revision ?? effectiveRevision,
            };
          }
          return { key: nodeId, error: msg, revision: effectiveRevision };
        });
      });
    return () => abort.abort();
  }, [fullKey, nodeId, moduleId, effectiveRevision, connectionGeneration, read, ttlMs, maxAgeMs]);

  if (!nodeId) return undefined;
  if (result?.key === nodeId && result.revision === effectiveRevision) return result;
  if (result?.key === nodeId && (connectionGeneration === undefined || result.revision?.endsWith(`@g${connectionGeneration}`))) return result;
  const fallbackCached = readResource<T>(nodeId, moduleId, effectiveRevision, "", connectionGeneration);
  return fallbackCached
    ? {
        key: nodeId,
        data: fallbackCached.data,
        fetchedAt: fallbackCached.fetchedAt,
        stale: !isResourceFresh({ fetchedAt: fallbackCached.fetchedAt }, ttlMs),
        revision: effectiveRevision,
      }
    : undefined;
}
