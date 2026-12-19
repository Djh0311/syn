import { describe, expect, it, vi } from "vitest";
import { SingleflightSwrCache, singleflight } from "./singleflight";

describe("singleflight & SingleflightSwrCache", () => {
  it("coalesces 100 concurrent calls into 1 execution", async () => {
    const inFlight = new Map<string, Promise<number>>();
    let executions = 0;
    let release!: (value: number) => void;
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });

    const calls = Array.from({ length: 100 }, () =>
      singleflight(inFlight, "shared-key", async () => {
        executions++;
        return gate;
      }),
    );

    expect(executions).toBe(1);
    expect(inFlight.size).toBe(1);
    release(42);
    const results = await Promise.all(calls);
    expect(results).toEqual(Array(100).fill(42));
    expect(executions).toBe(1);
    expect(inFlight.size).toBe(0);
  });

  it("coalesces 100 concurrent SingleflightSwrCache calls and serves TTL cache hits", async () => {
    let clock = 1000;
    const loader = vi.fn(async () => "value-" + clock);
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 100,
      staleTtlMs: 200,
      now: () => clock,
    });

    const firstBatch = await Promise.all(
      Array.from({ length: 100 }, () => cache.getOrLoad("k", loader)),
    );
    expect(loader).toHaveBeenCalledTimes(1);
    expect(firstBatch.every((v) => v === "value-1000")).toBe(true);

    clock = 1050;
    expect(await cache.getOrLoad("k", loader)).toBe("value-1000");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("serves stale value during SWR window and coalesces background refresh", async () => {
    let clock = 1000;
    let count = 0;
    let resolveBg!: (value: string) => void;
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 100,
      staleTtlMs: 200,
      now: () => clock,
    });

    const initial = await cache.getOrLoad("k", async () => {
      count++;
      return "v1";
    });
    expect(initial).toBe("v1");
    expect(count).toBe(1);

    clock = 1150;
    const bgLoader = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          count++;
          resolveBg = resolve;
        }),
    );

    const [a, b, c] = await Promise.all([
      cache.getOrLoad("k", bgLoader),
      cache.getOrLoad("k", bgLoader),
      cache.getOrLoad("k", bgLoader),
    ]);
    expect([a, b, c]).toEqual(["v1", "v1", "v1"]);
    expect(bgLoader).toHaveBeenCalledTimes(1);

    resolveBg("v2");
    await Promise.resolve();
    await Promise.resolve();

    expect(await cache.getOrLoad("k", bgLoader)).toBe("v2");
    expect(count).toBe(2);
  });

  it("supports force bypass without returning stale data", async () => {
    let clock = 1000;
    let seq = 0;
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 60_000,
      now: () => clock,
    });

    expect(await cache.getOrLoad("k", async () => `v${++seq}`)).toBe("v1");
    expect(await cache.getOrLoad("k", async () => `v${++seq}`)).toBe("v1");
    expect(await cache.getOrLoad("k", async () => `v${++seq}`, { force: true })).toBe("v2");
    expect(await cache.getOrLoad("k", async () => `v${++seq}`)).toBe("v2");
  });

  it("retains stale cached value and records structured lastError on background and foreground failures (F-045)", async () => {
    let clock = 1000;
    const onError = vi.fn();
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 100,
      staleTtlMs: 200,
      now: () => clock,
      onError,
    });

    await cache.load("k", async () => "good");
    expect(cache.peek("k")).toBe("good");
    expect(cache.inspect("k")).toMatchObject({
      hasValue: true,
      value: "good",
      storedAt: 1000,
      isStale: false,
      consecutiveFailures: 0,
    });

    // Background SWR refresh fails -> MUST NOT delete "good"
    clock = 1150;
    let rejectBg!: (err: Error) => void;
    const failingLoader = () =>
      new Promise<string>((_, reject) => {
        rejectBg = reject;
      });

    const swrMeta = await cache.loadWithMeta("k", failingLoader);
    expect(swrMeta).toMatchObject({
      value: "good",
      storedAt: 1000,
      isStale: true,
      fromCache: true,
    });

    const bgErr = Object.assign(new Error("boom"), { code: "UPSTREAM_TIMEOUT", status: 504 });
    rejectBg(bgErr);
    await new Promise((r) => setTimeout(r, 15));

    expect(cache.peek("k")).toBe("good");
    expect(cache.size).toBe(1);
    expect(cache.getLastError("k")).toEqual({
      message: "boom",
      name: "Error",
      code: "UPSTREAM_TIMEOUT",
      status: 504,
      at: 1150,
    });
    expect(cache.inspect("k")).toMatchObject({
      hasValue: true,
      value: "good",
      storedAt: 1000,
      isStale: true,
      lastAttemptAt: 1150,
      lastSuccessAt: 1000,
      consecutiveFailures: 1,
      lastError: { message: "boom", code: "UPSTREAM_TIMEOUT", status: 504, at: 1150 },
    });
    expect(onError).toHaveBeenCalledTimes(1);

    // Foreground refresh beyond staleUntil fails -> still retains prior value & increments consecutiveFailures
    clock = 1500;
    expect(cache.peek("k")).toBeUndefined();
    await expect(
      cache.getOrLoad("k", async () => {
        throw Object.assign(new Error("still failing"), { status: 502 });
      }),
    ).rejects.toThrow("still failing");

    expect(cache.size).toBe(1);
    expect(cache.peekStale("k")).toMatchObject({
      hasValue: true,
      value: "good",
      storedAt: 1000,
      isStale: true,
      lastAttemptAt: 1500,
      consecutiveFailures: 2,
      lastError: { message: "still failing", status: 502, at: 1500 },
    });

    // Subsequent recovery resets consecutiveFailures and clears lastError
    clock = 1600;
    expect(await cache.getOrLoad("k", async () => "recovered")).toBe("recovered");
    expect(cache.getLastError("k")).toBeUndefined();
    expect(cache.inspect("k")).toMatchObject({
      hasValue: true,
      value: "recovered",
      storedAt: 1600,
      isStale: false,
      lastAttemptAt: 1600,
      lastSuccessAt: 1600,
      consecutiveFailures: 0,
    });
  });

  it("records cold-start failure metadata without cached value", async () => {
    let clock = 5000;
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 1000,
      now: () => clock,
    });

    await expect(
      cache.getOrLoad("cold", async () => {
        throw Object.assign(new Error("network down"), { code: "ECONNREFUSED" });
      }),
    ).rejects.toThrow("network down");

    expect(cache.inspect("cold")).toEqual({
      hasValue: false,
      isStale: true,
      lastAttemptAt: 5000,
      lastError: { message: "network down", name: "Error", code: "ECONNREFUSED", at: 5000 },
      consecutiveFailures: 1,
    });
  });

  it("drops pre-mutation inFlight coalescing and blocks cold-miss stale poisoning on invalidate/clear", async () => {
    let clock = 1000;
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 5000,
      staleTtlMs: Infinity,
      now: () => clock,
    });

    let resolveColdPre!: (value: string) => void;
    let calls = 0;
    const coldPre = cache.getOrLoad("k1", () => {
      calls++;
      return new Promise<string>((resolve) => {
        resolveColdPre = resolve;
      });
    });

    expect(cache.hasInFlight("k1")).toBe(true);
    cache.invalidate("k1");
    expect(cache.hasInFlight("k1")).toBe(false);

    const postInvalidate = cache.getOrLoad("k1", async () => {
      calls++;
      return "fresh-after-invalidate";
    });
    expect(await postInvalidate).toBe("fresh-after-invalidate");

    resolveColdPre("stale-before-invalidate");
    expect(await coldPre).toBe("stale-before-invalidate");
    expect(await cache.getOrLoad("k1", async () => "unexpected")).toBe("fresh-after-invalidate");
    expect(calls).toBe(2);

    let resolveColdClear!: (value: string) => void;
    let clearCalls = 0;
    const coldBeforeClear = cache.getOrLoad("k2", () => {
      clearCalls++;
      return new Promise<string>((resolve) => {
        resolveColdClear = resolve;
      });
    });
    expect(cache.hasInFlight("k2")).toBe(true);
    await Promise.resolve();
    cache.clear();
    expect(cache.hasInFlight("k2")).toBe(false);

    resolveColdClear("stale-before-clear");
    expect(await coldBeforeClear).toBe("stale-before-clear");
    expect(cache.peek("k2")).toBeUndefined();

    const afterClear = await cache.getOrLoad("k2", async () => {
      clearCalls++;
      return "fresh-after-clear";
    });
    expect(afterClear).toBe("fresh-after-clear");
    expect(clearCalls).toBe(2);

    let resolveBeforeSet!: (value: string) => void;
    const beforeSet = cache.getOrLoad("k3", () => new Promise<string>((resolve) => {
      resolveBeforeSet = resolve;
    }));
    await Promise.resolve();
    cache.set("k3", "manual-fresh");
    expect(cache.hasInFlight("k3")).toBe(false);
    resolveBeforeSet("stale-before-set");
    expect(await beforeSet).toBe("stale-before-set");
    expect(cache.peek("k3")).toBe("manual-fresh");
  });

  it("evicts oldest cold-start errorRecords when exceeding maxEntries without evicting cached values", async () => {
    let clock = 1000;
    const cache = new SingleflightSwrCache<string, string>({
      ttlMs: 5000,
      maxEntries: 3,
      now: () => clock,
    });

    // Keep one valid cached value
    await cache.load("good", async () => "ok");

    // Fail 3 distinct cold-start keys: err-1, err-2, err-3
    for (const k of ["err-1", "err-2", "err-3"]) {
      clock += 10;
      await expect(cache.getOrLoad(k, async () => Promise.reject(new Error(`fail-${k}`)))).rejects.toThrow();
    }
    expect(cache.getLastError("err-1")?.message).toBe("fail-err-1");

    // Touch err-1 with another failure so err-2 becomes the oldest failure record
    clock += 10;
    await expect(cache.getOrLoad("err-1", async () => Promise.reject(new Error("fail-err-1-again")))).rejects.toThrow();

    // Failing err-4 must evict err-2 (oldest), keeping err-3, err-1, err-4, and preserving cached "good"
    clock += 10;
    await expect(cache.getOrLoad("err-4", async () => Promise.reject(new Error("fail-err-4")))).rejects.toThrow();

    expect(cache.inspect("err-2")).toBeUndefined();
    expect(cache.getLastError("err-2")).toBeUndefined();
    expect(cache.getLastError("err-1")?.message).toBe("fail-err-1-again");
    expect(cache.getLastError("err-3")?.message).toBe("fail-err-3");
    expect(cache.getLastError("err-4")?.message).toBe("fail-err-4");
    expect(cache.peek("good")).toBe("ok");
  });
});
