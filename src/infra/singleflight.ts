export function singleflight<K, V>(
  inFlight: Map<K, Promise<V>>,
  key: K,
  loader: () => Promise<V>,
): Promise<V> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  let inner: Promise<V>;
  try {
    inner = Promise.resolve(loader());
  } catch (err) {
    inner = Promise.reject(err);
  }
  const promise = inner.finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

export interface SingleflightRecordedError {
  message: string;
  name?: string;
  code?: string | number;
  status?: number;
  at: number;
}

export interface SingleflightCacheInspection<V> {
  hasValue: boolean;
  value?: V;
  storedAt?: number;
  expiresAt?: number;
  staleUntil?: number;
  isStale: boolean;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastError?: SingleflightRecordedError;
  consecutiveFailures: number;
}

export interface SingleflightLoadResult<V> {
  value: V;
  storedAt: number;
  isStale: boolean;
  fromCache: boolean;
  lastAttemptAt: number;
  lastError?: SingleflightRecordedError;
  consecutiveFailures: number;
}

export interface SingleflightSwrCacheOptions<K = unknown> {
  ttlMs: number;
  staleTtlMs?: number;
  swr?: boolean;
  maxEntries?: number;
  now?: () => number;
  onError?: (key: K, error: SingleflightRecordedError, rawError: unknown) => void;
}

export interface SingleflightLoadOptions {
  force?: boolean;
  ttlMs?: number;
  staleTtlMs?: number;
}

interface CacheEntry<V> {
  value: V;
  storedAt: number;
  expiresAt: number;
  staleUntil: number;
  lastAttemptAt: number;
  lastSuccessAt: number;
  lastError?: SingleflightRecordedError;
  consecutiveFailures: number;
}

interface FailureRecord {
  lastAttemptAt: number;
  lastError: SingleflightRecordedError;
  consecutiveFailures: number;
}

function normalizeRecordedError(err: unknown, at: number): SingleflightRecordedError {
  if (err instanceof Error) {
    const rec = err as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
    const code =
      typeof rec.code === "string" || typeof rec.code === "number" ? rec.code : undefined;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    return {
      message: err.message || err.name || "Unknown error",
      ...(err.name ? { name: err.name } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      at,
    };
  }
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown };
    const code =
      typeof rec.code === "string" || typeof rec.code === "number" ? rec.code : undefined;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    return {
      message: typeof rec.message === "string" ? rec.message : String(err),
      ...(code !== undefined ? { code } : {}),
      ...(status !== undefined ? { status } : {}),
      at,
    };
  }
  return { message: String(err ?? "Unknown error"), at };
}

export class SingleflightSwrCache<K, V> {
  private readonly ttlMs: number;
  private readonly staleTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onError?: (key: K, error: SingleflightRecordedError, rawError: unknown) => void;
  private readonly cache = new Map<K, CacheEntry<V>>();
  private readonly errorRecords = new Map<K, FailureRecord>();
  private readonly inFlight = new Map<K, Promise<V>>();
  private readonly forcedInFlight = new Map<K, Promise<V>>();
  private readonly generations = new Map<K, number>();

  constructor(options: SingleflightSwrCacheOptions<K>) {
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
      throw new RangeError("SingleflightSwrCache ttlMs must be a non-negative finite number");
    }
    const maxEntries = options.maxEntries ?? 256;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("SingleflightSwrCache maxEntries must be a positive integer");
    }
    this.ttlMs = options.ttlMs;
    this.staleTtlMs =
      options.swr === false
        ? 0
        : options.staleTtlMs !== undefined
          ? Math.max(0, options.staleTtlMs)
          : Infinity;
    this.maxEntries = maxEntries;
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  get size(): number {
    return this.cache.size;
  }

  hasInFlight(key: K): boolean {
    return this.inFlight.has(key) || this.forcedInFlight.has(key);
  }

  peek(key: K): V | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.staleUntil) {
      return undefined;
    }
    this.touch(key, entry);
    return entry.value;
  }

  peekStale(key: K): SingleflightCacheInspection<V> | undefined {
    return this.inspect(key);
  }

  inspect(key: K): SingleflightCacheInspection<V> | undefined {
    const current = this.now();
    const entry = this.cache.get(key);
    if (entry) {
      return {
        hasValue: true,
        value: entry.value,
        storedAt: entry.storedAt,
        expiresAt: entry.expiresAt,
        staleUntil: entry.staleUntil,
        isStale: current >= entry.expiresAt || entry.consecutiveFailures > 0,
        lastAttemptAt: entry.lastAttemptAt,
        lastSuccessAt: entry.lastSuccessAt,
        ...(entry.lastError ? { lastError: { ...entry.lastError } } : {}),
        consecutiveFailures: entry.consecutiveFailures,
      };
    }
    const errRec = this.errorRecords.get(key);
    if (errRec) {
      return {
        hasValue: false,
        isStale: true,
        lastAttemptAt: errRec.lastAttemptAt,
        lastError: { ...errRec.lastError },
        consecutiveFailures: errRec.consecutiveFailures,
      };
    }
    return undefined;
  }

  getLastError(key: K): SingleflightRecordedError | undefined {
    const entry = this.cache.get(key);
    if (entry?.lastError) return { ...entry.lastError };
    const errRec = this.errorRecords.get(key);
    return errRec ? { ...errRec.lastError } : undefined;
  }

  set(key: K, value: V, options?: { ttlMs?: number; staleTtlMs?: number }): V {
    const storedAt = this.now();
    const ttl = options?.ttlMs !== undefined ? Math.max(0, options.ttlMs) : this.ttlMs;
    const staleWindow = options?.staleTtlMs !== undefined ? Math.max(0, options.staleTtlMs) : this.staleTtlMs;
    const expiresAt = storedAt + ttl;
    const staleUntil = staleWindow === Infinity ? Infinity : expiresAt + staleWindow;
    this.bumpGeneration(key);
    this.inFlight.delete(key);
    this.forcedInFlight.delete(key);
    this.errorRecords.delete(key);
    this.cache.delete(key);
    this.cache.set(key, {
      value,
      storedAt,
      expiresAt,
      staleUntil,
      lastAttemptAt: storedAt,
      lastSuccessAt: storedAt,
      consecutiveFailures: 0,
    });
    this.evictOverflow();
    return value;
  }

  invalidate(key: K): boolean {
    this.bumpGeneration(key);
    this.inFlight.delete(key);
    this.forcedInFlight.delete(key);
    this.errorRecords.delete(key);
    return this.cache.delete(key);
  }

  clear(): void {
    const keys = new Set<K>([
      ...this.cache.keys(),
      ...this.errorRecords.keys(),
      ...this.inFlight.keys(),
      ...this.forcedInFlight.keys(),
    ]);
    for (const key of keys) this.bumpGeneration(key);
    this.cache.clear();
    this.errorRecords.clear();
    this.inFlight.clear();
    this.forcedInFlight.clear();
  }

  load(key: K, loader: () => Promise<V>, options?: SingleflightLoadOptions): Promise<V> {
    return this.getOrLoad(key, loader, options);
  }

  async loadWithMeta(
    key: K,
    loader: () => Promise<V>,
    options?: SingleflightLoadOptions,
  ): Promise<SingleflightLoadResult<V>> {
    if (options?.force) {
      const value = await this.runCoalesced(this.forcedInFlight, key, loader, options, true);
      const meta = this.inspect(key);
      return {
        value,
        storedAt: meta?.storedAt ?? this.now(),
        isStale: false,
        fromCache: false,
        lastAttemptAt: meta?.lastAttemptAt ?? this.now(),
        ...(meta?.lastError ? { lastError: meta.lastError } : {}),
        consecutiveFailures: meta?.consecutiveFailures ?? 0,
      };
    }

    const existing = this.cache.get(key);
    if (existing) {
      const current = this.now();
      if (current < existing.expiresAt) {
        this.touch(key, existing);
        return {
          value: existing.value,
          storedAt: existing.storedAt,
          isStale: false,
          fromCache: true,
          lastAttemptAt: existing.lastAttemptAt,
          ...(existing.lastError ? { lastError: { ...existing.lastError } } : {}),
          consecutiveFailures: existing.consecutiveFailures,
        };
      }
      if (current < existing.staleUntil) {
        this.touch(key, existing);
        void this.runCoalesced(this.inFlight, key, loader, options, false).catch(() => {
          /* Failure already recorded on cache entry (`lastAttemptAt`, `lastError`, `consecutiveFailures`) and `onError`. */
        });
        return {
          value: existing.value,
          storedAt: existing.storedAt,
          isStale: true,
          fromCache: true,
          lastAttemptAt: existing.lastAttemptAt,
          ...(existing.lastError ? { lastError: { ...existing.lastError } } : {}),
          consecutiveFailures: existing.consecutiveFailures,
        };
      }
    }

    const value = await this.runCoalesced(this.inFlight, key, loader, options, false);
    const meta = this.inspect(key);
    return {
      value,
      storedAt: meta?.storedAt ?? this.now(),
      isStale: false,
      fromCache: false,
      lastAttemptAt: meta?.lastAttemptAt ?? this.now(),
      ...(meta?.lastError ? { lastError: meta.lastError } : {}),
      consecutiveFailures: meta?.consecutiveFailures ?? 0,
    };
  }

  async getOrLoad(key: K, loader: () => Promise<V>, options?: SingleflightLoadOptions): Promise<V> {
    if (options?.force) {
      return this.runCoalesced(this.forcedInFlight, key, loader, options, true);
    }

    const existing = this.cache.get(key);
    if (existing) {
      const current = this.now();
      if (current < existing.expiresAt) {
        this.touch(key, existing);
        return existing.value;
      }
      if (current < existing.staleUntil) {
        this.touch(key, existing);
        void this.runCoalesced(this.inFlight, key, loader, options, false).catch(() => {
          /* Failure already recorded on cache entry (`lastAttemptAt`, `lastError`, `consecutiveFailures`) and `onError`. */
        });
        return existing.value;
      }
    }

    return this.runCoalesced(this.inFlight, key, loader, options, false);
  }

  private runCoalesced(
    flightMap: Map<K, Promise<V>>,
    key: K,
    loader: () => Promise<V>,
    options: SingleflightLoadOptions | undefined,
    isForced: boolean,
  ): Promise<V> {
    const existing = flightMap.get(key);
    if (existing) return existing;

    const gen = isForced ? this.bumpGeneration(key) : (this.generations.get(key) ?? 0);
    const promise = Promise.resolve()
      .then(loader)
      .then(
        (value) => {
          if ((this.generations.get(key) ?? 0) === gen) {
            this.writeEntry(key, value, options);
          }
          return value;
        },
        (err) => {
          if ((this.generations.get(key) ?? 0) === gen) {
            this.recordFailure(key, err);
          }
          throw err;
        },
      )
      .finally(() => {
        if (flightMap.get(key) === promise) flightMap.delete(key);
      });

    flightMap.set(key, promise);
    return promise;
  }

  private recordFailure(key: K, err: unknown): void {
    const at = this.now();
    const recorded = normalizeRecordedError(err, at);
    // NEVER delete existing cached value on loader error: preserve last good observation and record failure.
    const existing = this.cache.get(key);
    if (existing) {
      existing.lastAttemptAt = at;
      existing.lastError = recorded;
      existing.consecutiveFailures += 1;
    } else {
      const prev = this.errorRecords.get(key);
      this.errorRecords.delete(key);
      this.errorRecords.set(key, {
        lastAttemptAt: at,
        lastError: recorded,
        consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
      });
      this.evictOverflow();
    }
    try {
      this.onError?.(key, recorded, err);
    } catch {
      /* Observer callback failures must not mask the loader failure. */
    }
  }

  private writeEntry(key: K, value: V, options?: SingleflightLoadOptions): void {
    const storedAt = this.now();
    const ttl = options?.ttlMs !== undefined ? Math.max(0, options.ttlMs) : this.ttlMs;
    const staleWindow = options?.staleTtlMs !== undefined ? Math.max(0, options.staleTtlMs) : this.staleTtlMs;
    const expiresAt = storedAt + ttl;
    const staleUntil = staleWindow === Infinity ? Infinity : expiresAt + staleWindow;
    this.errorRecords.delete(key);
    this.cache.delete(key);
    this.cache.set(key, {
      value,
      storedAt,
      expiresAt,
      staleUntil,
      lastAttemptAt: storedAt,
      lastSuccessAt: storedAt,
      consecutiveFailures: 0,
    });
    this.evictOverflow();
  }

  private bumpGeneration(key: K): number {
    const next = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, next);
    return next;
  }

  private touch(key: K, entry: CacheEntry<V>): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private evictOverflow(): void {
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
    while (this.errorRecords.size > this.maxEntries) {
      const oldest = this.errorRecords.keys().next();
      if (oldest.done) break;
      this.errorRecords.delete(oldest.value);
    }
  }
}
