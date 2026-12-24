export interface EndpointSelectorOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  headers?: HeadersInit;
}

/** Concurrent, bounded health probes. Candidate order breaks latency ties. */
export async function selectBestEndpoint(candidates: readonly string[], opts: EndpointSelectorOptions = {}): Promise<string> {
  if (!candidates.length) throw new Error("至少需要一个节点地址");
  opts.signal?.throwIfAborted();
  const origins = [...new Set(candidates.map((candidate) => {
    const url = new URL(candidate);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("无效的节点地址");
    return url.origin;
  }))];
  if (origins.length === 1) return origins[0]!;
  const results = await Promise.all(origins.map(async (origin) => {
    const controller = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let aborted: (() => void) | undefined;
    const started = performance.now();
    try {
      const interrupted = new Promise<never>((_, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
        timer = setTimeout(() => controller.abort(new DOMException("节点探测超时", "TimeoutError")), Math.max(1, opts.timeoutMs ?? 1200));
        if (signal.aborted) aborted();
      });
      const probe = (async () => {
        const response = await (opts.fetchImpl ?? globalThis.fetch)(new URL("/api/health", origin), {
          method: "GET", signal, headers: opts.headers, redirect: "error", cache: "no-store",
        });
        const ok = response.ok;
        await response.body?.cancel();
        return ok ? performance.now() - started : Infinity;
      })();
      return { origin, latency: await Promise.race([probe, interrupted]) };
    } catch (error) {
      opts.signal?.throwIfAborted();
      return { origin, latency: Infinity, error };
    } finally {
      clearTimeout(timer);
      if (aborted) signal.removeEventListener("abort", aborted);
      controller.abort();
    }
  }));
  opts.signal?.throwIfAborted();
  return results.reduce((best, result) => result.latency < best.latency ? result : best).origin;
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Per-client cache avoids sharing caller credentials or abort lifetimes. */
export class EndpointSelector {
  private readonly cache = new Map<string, { origin: string; expires: number }>();
  private readonly inFlight = new Map<string, Promise<string>>();
  async select(primary: string, alternates: readonly string[] = [], opts: EndpointSelectorOptions = {}) {
    opts.signal?.throwIfAborted();
    if (!alternates.length) return primary;
    const key = JSON.stringify([primary, ...alternates]);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.origin;
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = selectBestEndpoint([primary, ...alternates], {
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        headers: opts.headers,
      })
        .then((origin) => {
          this.remember(key, origin);
          return origin;
        })
        .finally(() => {
          if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
        });
      this.inFlight.set(key, pending);
    }
    return opts.signal ? waitWithSignal(pending, opts.signal) : pending;
  }
  fallback(primary: string, alternates: readonly string[] = []) {
    const key = JSON.stringify([primary, ...alternates]);
    this.inFlight.delete(key);
    this.remember(key, primary);
  }
  private remember(key: string, origin: string) {
    if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { origin, expires: Date.now() + 30_000 });
  }
}
