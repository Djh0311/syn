import { create } from "zustand";
import { CANONICAL_BRAND_IDS, normalizeBrandId } from "../../shared/brandCatalog";
import type { GatewayQuotasResponse, QuotaSource } from "../../shared/protocol";
import { invalidateModule, onResourceClear, onResourceInvalidate, writeResource } from "./resourceStore";

export const QUOTA_SOURCE_PRIORITY = CANONICAL_BRAND_IDS;

export function quotaSourcePriority(id: string): number {
  const idx = QUOTA_SOURCE_PRIORITY.indexOf(normalizeBrandId(id) as (typeof QUOTA_SOURCE_PRIORITY)[number]);
  return idx === -1 ? 99 : idx;
}

export interface NodeQuotaEntry {
  quota?: GatewayQuotasResponse;
  error?: string;
  fetchedAt: number;
  rev: string;
  invalidatedAt?: number;
}

interface QuotaStoreState {
  byNode: Record<string, NodeQuotaEntry>;
  syncSeq: number;
}

export const useQuotaStore = create<QuotaStoreState>(() => ({
  byNode: {},
  syncSeq: 0,
}));

export function publishNodeQuota(nodeId: string, revision: string | number, quota: GatewayQuotasResponse): void {
  if (!nodeId) return;
  writeResource(nodeId, "quotas", revision, quota);
  useQuotaStore.setState((s) => ({
    byNode: {
      ...s.byNode,
      [nodeId]: {
        quota,
        error: quota.error ?? "",
        fetchedAt: Date.now(),
        rev: String(revision),
        invalidatedAt: undefined,
      },
    },
    syncSeq: s.syncSeq + 1,
  }));
}

export function publishNodeQuotaError(nodeId: string, error: string): void {
  if (!nodeId) return;
  useQuotaStore.setState((s) => {
    const prev = s.byNode[nodeId];
    return {
      byNode: {
        ...s.byNode,
        [nodeId]: {
          quota: prev?.quota,
          error,
          fetchedAt: Date.now(),
          rev: prev?.rev ?? "",
          invalidatedAt: prev?.invalidatedAt,
        },
      },
      syncSeq: s.syncSeq + 1,
    };
  });
}

function markInvalidatedInStore(nodeId?: string): void {
  const now = Date.now();
  useQuotaStore.setState((s) => {
    const next = { ...s.byNode };
    if (nodeId) {
      const prev = next[nodeId];
      next[nodeId] = {
        quota: prev?.quota,
        error: prev?.error,
        fetchedAt: 0,
        rev: "",
        invalidatedAt: now,
      };
    } else {
      for (const id of Object.keys(next)) {
        const prev = next[id];
        next[id] = {
          quota: prev?.quota,
          error: prev?.error,
          fetchedAt: 0,
          rev: "",
          invalidatedAt: now,
        };
      }
    }
    return { byNode: next, syncSeq: s.syncSeq + 1 };
  });
}

export function invalidateNodeQuotas(nodeId?: string): void {
  invalidateModule("quotas", nodeId);
}

export function dropNodeQuota(nodeId: string): void {
  useQuotaStore.setState(s => {
    if (!s.byNode[nodeId]) return s;
    const next = { ...s.byNode };
    delete next[nodeId];
    return { byNode: next, syncSeq: s.syncSeq + 1 };
  });
}

export function clearQuotaStore(): void {
  useQuotaStore.setState({ byNode: {}, syncSeq: 0 });
}

// Single quota track: only the `quotas` resource module feeds this store (the old parallel
// `sidebar-quota` module was a second poll of the same endpoint and is gone).
onResourceInvalidate((moduleId, nodeId) => {
  if (moduleId === "quotas") markInvalidatedInStore(nodeId);
});

onResourceClear((modulePrefix) => {
  if (!modulePrefix || modulePrefix === "quotas") clearQuotaStore();
});

function timeMs(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function hasSourceData(s: QuotaSource): boolean {
  return (s.accounts?.length ?? 0) > 0 || (s.pools?.length ?? 0) > 0 || (s.summaryWindows?.length ?? 0) > 0;
}

/**
 * Group per-node quota projections by canonical brand and order them by `CANONICAL_BRAND_IDS`.
 * Each brand shows ONE node's projection verbatim (inputs are primary-node-first; a later node is used
 * only when earlier nodes report the brand with no data at all). The renderer never splices accounts,
 * windows or family pools from several machines into a synthetic cross-node pool.
 */
export function mergeOnlineQuotaSources(
  quotas: readonly GatewayQuotasResponse[],
  filterVisible: (sources: QuotaSource[]) => QuotaSource[] = (s) => s,
) {
  const ownerByBrand = new Map<string, string>();
  const byBrand = new Map<string, QuotaSource>();
  let latestGeneratedAt: string | undefined;
  let latestMs = 0;
  let allStale = true;
  for (const q of quotas) {
    const meta = q as GatewayQuotasResponse & { generatedAt?: string; stale?: boolean };
    const ts = meta.generatedAt ?? q.at;
    const ms = timeMs(ts);
    if (ts && ms >= latestMs) {
      latestMs = ms;
      latestGeneratedAt = ts;
    }
    if (!meta.stale) allStale = false;
    for (const src of filterVisible(q.sources ?? [])) {
      const brand = normalizeBrandId(src.id);
      const prev = byBrand.get(brand);
      if (!prev || (!hasSourceData(prev) && hasSourceData(src))) {
        byBrand.set(brand, src);
        if (q.machine?.machineId) ownerByBrand.set(brand, q.machine.machineId);
        else ownerByBrand.delete(brand);
      }
    }
  }
  const sources = [...byBrand.values()].sort((a, b) => quotaSourcePriority(a.id) - quotaSourcePriority(b.id));
  const sourcesAllStale = sources.length > 0 && sources.every((s) => Boolean(s.stale));
  return {
    sources,
    ownerByBrand,
    generatedAt: latestGeneratedAt,
    stale: quotas.length > 0 ? allStale || sourcesAllStale : false,
  };
}

/** Merge live quota store snapshots with base query results, keeping the primary node first. */
export function selectVisibleQuotas(
  quotaFetchNodes: readonly { config: { nodeId: string } }[],
  quotaStoreByNode: Readonly<Record<string, NodeQuotaEntry>>,
  baseFetchedAt: number,
  baseQuotas: readonly GatewayQuotasResponse[],
  primaryMachineId: string,
): GatewayQuotasResponse[] {
  const out: GatewayQuotasResponse[] = [];
  // Legacy snapshots may omit machine. Deduplicate only the very same response in that case.
  const seen = new Set<string | GatewayQuotasResponse>();
  function add(q?: GatewayQuotasResponse) {
    if (!q) return;
    const key = q.machine?.machineId || q;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(q);
  }
  for (const n of quotaFetchNodes) {
    const entry = quotaStoreByNode[n.config.nodeId];
    if (entry && !entry.invalidatedAt && entry.fetchedAt > baseFetchedAt) add(entry.quota);
  }
  baseQuotas.forEach(add);
  for (const n of quotaFetchNodes) add(quotaStoreByNode[n.config.nodeId]?.quota);
  return out.sort(
    (a, b) => (a.machine?.machineId === primaryMachineId ? 0 : 1) - (b.machine?.machineId === primaryMachineId ? 0 : 1),
  );
}
