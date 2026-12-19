import type { ReadModelSnapshot } from "../../shared/contracts/domains";

interface StoredSnapshot<TData = unknown> {
  readonly snapshot: ReadModelSnapshot<TData>;
  readonly revision: number;
}

/**
 * In-memory aggregated read model index with monotonic per-domain revision counters.
 * Delivers O(1) (<2ms) reads for `/api/snapshot`, sidebar, and overview payloads while
 * guaranteeing immediate invalidation on any domain write.
 */
export class ReadModelIndex {
  private readonly revisions = new Map<string, number>();
  private readonly snapshots = new Map<string, StoredSnapshot>();

  private key(domain: string, machineId: string): string {
    return `${domain}::${machineId}`;
  }

  getRevision(domain: string): number {
    return this.revisions.get(domain) ?? 0;
  }

  invalidate(domain: string, machineId?: string): number {
    const next = this.getRevision(domain) + 1;
    this.revisions.set(domain, next);
    if (machineId) {
      const k = this.key(domain, machineId);
      const existing = this.snapshots.get(k);
      if (existing) {
        this.snapshots.set(k, {
          ...existing,
          snapshot: { ...existing.snapshot, stale: true },
        });
      }
    } else {
      const prefix = `${domain}::`;
      for (const [k, existing] of this.snapshots.entries()) {
        if (k.startsWith(prefix)) {
          this.snapshots.set(k, {
            ...existing,
            snapshot: { ...existing.snapshot, stale: true },
          });
        }
      }
    }
    return next;
  }

  invalidateAll(): void {
    for (const domain of this.revisions.keys()) {
      this.invalidate(domain);
    }
    for (const [k, existing] of this.snapshots.entries()) {
      const domain = existing.snapshot.domain;
      if (!this.revisions.has(domain)) {
        this.revisions.set(domain, 1);
      }
      this.snapshots.set(k, {
        ...existing,
        snapshot: { ...existing.snapshot, stale: true },
      });
    }
  }

  getOrCompute<TData>(
    domain: string,
    machineId: string,
    compute: () => TData,
  ): ReadModelSnapshot<TData> {
    const rev = this.getRevision(domain);
    const cacheKey = this.key(domain, machineId);
    const cached = this.snapshots.get(cacheKey);
    if (cached && cached.revision === rev && !cached.snapshot.stale) {
      return cached.snapshot as ReadModelSnapshot<TData>;
    }
    const data = compute();
    const snapshot: ReadModelSnapshot<TData> = {
      domain,
      machineId,
      revision: rev,
      generatedAt: new Date().toISOString(),
      stale: false,
      data,
    };
    this.snapshots.set(cacheKey, { snapshot, revision: rev });
    return snapshot;
  }

  peek<TData>(domain: string, machineId: string): ReadModelSnapshot<TData> | undefined {
    const entry = this.snapshots.get(this.key(domain, machineId));
    return entry?.snapshot as ReadModelSnapshot<TData> | undefined;
  }

  clear(): void {
    this.revisions.clear();
    this.snapshots.clear();
  }
}
