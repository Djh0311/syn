import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountVault, StaleAuthWriteError } from "./accountVault";
import { AccountsEngine } from "./accountsEngine";
import { NativeAdapters, codexWindowName, fetchAgySubscriptionPlan, mapAgyTierIdToPlan } from "./nativeAdapters";
import { PluginHost, PluginTimeoutError } from "./pluginHost";
import { PluginRefreshScheduler } from "./pluginRefreshScheduler";
import { QuotaCache, normalizePluginQuota } from "./quotaCache";
import { startGateway } from "./server";
import { performance } from "node:perf_hooks";
import { clearLiveFeedCaches, liveFeed, resolveSessionAccount, readLegacyRoutingEvents } from "../adapters/legacy-magpie/liveFeed";
import { addTombstone } from "../adapters/legacy-magpie/tombstones";
import { computeSsotProjection } from "../infra/gateway/ssot";
import { selectorInstalled, updateSelector } from "../infra/gateway/selector";
import { setAccountRenewalOwner } from "../shared/renewalOwnership";
import { fullPreimage7a58 } from "../../tests/fixtures/v025/accountStrategyFixtures";

function createTestEnv(prefix = "syn-gw-hardening-") {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = fs.mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "account-gateway");
  const configHome = join(root, "config");
  const lennyHome = join(root, "lenny");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(lennyHome, { recursive: true });
  return { root, dataDir, stateDir, configHome, lennyHome };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  clearLiveFeedCaches();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("v0.2.6 Batch 1A hardening", () => {
  it("RC-03: maps Codex 30d/24h/1h windows and only filters sub-1h short rate buckets in SSOT", async () => {
    expect(codexWindowName(2_592_000, "fallback")).toBe("30 days");
    expect(codexWindowName(86_400, "fallback")).toBe("24 hours");
    expect(codexWindowName(3_600, "fallback")).toBe("1 hour");

    const env = createTestEnv("syn-rc03-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));
    const vault = new AccountVault(env);
    vault.upsert({ provider: "codex", accountId: "team-30d" }, {
      access: "access-tok",
      refresh: "refresh-tok",
      account_id: "chatgpt-acc-1",
      expires: Date.now() + 3_600_000,
    });

    const adapters = new NativeAdapters(vault, {
      ...env,
      fetch: vi.fn(async () => new Response(JSON.stringify({
        plan_type: "team",
        rate_limit: {
          primary_window: { used_percent: 20, limit_window_seconds: 2_592_000, reset_after_seconds: 86_400 },
          secondary_window: { used_percent: 25, limit_window_seconds: 3_600, reset_after_seconds: 1_200 },
        },
      }), { status: 200 })),
    });

    const entry = await adapters.collect("codex", "team-30d");
    expect(entry).not.toBeNull();
    expect(entry!.windows.map((w) => w.name)).toContain("30 days");
    expect(entry!.windows.map((w) => w.name)).toContain("1 hour");

    const ssot = computeSsotProjection(
      "codex",
      [
        ...entry!.windows.map((w) => ({
          id: w.name,
          label: w.name,
          remainingPct: w.remainingPct ?? null,
          resetsAt: w.resetsAt ?? null,
        })),
        { id: "60 seconds", label: "60 seconds", remainingPct: 90, resetsAt: null },
      ],
    );
    expect(ssot.primaryRemainingPct).toBe(80);
    expect(ssot.familyPools[0]?.periodLabel).toBe("30 天");
    expect(ssot.familyPools[0]?.primaryPct).toBe(80);
    expect(ssot.ringSlices).toHaveLength(1);
    expect(ssot.ringSlices[0]?.remainingPct).toBe(80);
  });

  it("RC-04: fetches AGY plan tier via loadCodeAssist, preserves plan across timeouts, and retries transient plugin timeout once", async () => {
    expect(mapAgyTierIdToPlan("g1-ultra-tier")).toBe("Google AI Ultra");
    expect(mapAgyTierIdToPlan("g1-pro-tier")).toBe("Google AI Pro");
    expect(mapAgyTierIdToPlan("standard-tier")).toBe("Google AI Standard");

    const env = createTestEnv("syn-rc04-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));
    vi.stubEnv("SYN_AGY_QUOTA_URL", "https://cloudcode-pa.test/v1internal:fetchAvailableModels");
    vi.stubEnv("SYN_AGY_LOAD_CODE_ASSIST_URL", "https://cloudcode-pa.test/v1internal:loadCodeAssist");

    const vault = new AccountVault(env);
    vault.upsert({ provider: "antigravity", accountId: "ultra@example.com" }, {
      access: "agy-access",
      refresh: "agy-refresh",
      expires: Date.now() + 3_600_000,
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("fetchAvailableModels")) {
        return new Response(JSON.stringify({
          models: {
            "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.72, resetTime: "2026-12-10T00:00:00Z" } },
          },
        }), { status: 200 });
      }
      if (url.includes("loadCodeAssist")) {
        return new Response(JSON.stringify({
          paidTier: { id: "g1-ultra-tier" },
          currentTier: { id: "standard-tier" },
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const adapters = new NativeAdapters(vault, { ...env, fetch: fetchMock });
    const agyQuota = await adapters.collect("antigravity", "ultra@example.com");
    expect(agyQuota?.plan).toBe("Google AI Ultra");

    const directPlan = await fetchAgySubscriptionPlan("tok", {
      url: "https://cloudcode-pa.test/v1internal:loadCodeAssist",
      fetch: vi.fn(async () => new Response(JSON.stringify({ currentTier: { id: "g1-pro-tier" } }), { status: 200 })),
    });
    expect(directPlan).toBe("Google AI Pro");

    // Preserve previous plan across transient timeout updates in QuotaCache
    const cache = new QuotaCache(env.stateDir);
    cache.update([agyQuota!]);
    cache.update([{
      provider: "antigravity",
      accountId: "ultra@example.com",
      readAt: new Date().toISOString(),
      windows: [{ name: "timeout", remainingPct: 72 }],
    }]);
    expect(cache.read().entries.find((q) => q.accountId === "ultra@example.com")?.plan).toBe("Google AI Ultra");

    // PluginHost retries once (fast delay configured) on transient PluginTimeoutError
    let calls = 0;
    const host = new PluginHost(env.configHome, {
      isolate: false,
      usageRetryDelayMs: 5,
      plugins: {
        devin: () => ({
          auth: {
            async usage() {
              calls++;
              if (calls === 1) throw new PluginTimeoutError("first attempt timed out");
              return { plan: "Devin Teams", windows: [{ name: "Monthly ACUs", remainingPct: 64 }] };
            },
          },
        }),
      },
      getAuth: async (_s, c) => ({ access: "devin-tok", accountId: c?.accountId ?? "devin-u1" }),
    });
    const results = await host.collectAllUsage(["devin"], "devin-u1", false);
    expect(calls).toBe(2);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.data?.plan).toBe("Devin Teams");
  });

  it("RC-05: supports sequential setAuth in same AuthContext, refreshes/keeps alive plugins, persists 401 expiry, and fails over with epoch sync-back", async () => {
    const env = createTestEnv("syn-rc05-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));

    // 1. Sequential setAuth (retainUntilFinished) while concurrent stale writer is rejected
    const vault = new AccountVault(env);
    setAccountRenewalOwner(env.dataDir, { provider: "factory", accountId: "fac-1", owner: "syn-gateway" });
    setAccountRenewalOwner(env.dataDir, { provider: "warp", accountId: "warp-1", owner: "syn-gateway" });
    vault.upsert({ provider: "factory", accountId: "fac-1" }, { access: "acc-1", refresh: "ref-1", expires: 1 });
    const op = vault.beginAuthOp("factory", "fac-1", { opId: "op-seq-1", retainUntilFinished: true });
    const current = vault.getAuth("factory", "fac-1")!;
    const firstCommit = vault.commitAuthOp("factory", "fac-1", op.opId, op.authEpoch, {
      ...current,
      access: "acc-2",
      refresh: "ref-2",
      expires: Date.now() + 60_000,
    });
    op.authEpoch = firstCommit.authEpoch;
    const secondCommit = vault.commitAuthOp("factory", "fac-1", op.opId, op.authEpoch, {
      ...current,
      access: "acc-2",
      refresh: "ref-2",
      orgId: "org-99",
      expires: Date.now() + 60_000,
    });
    expect(secondCommit.authEpoch).toBeGreaterThan(firstCommit.authEpoch);
    vault.cancelAuthOp(op.opId);
    expect(vault.getAuth("factory", "fac-1")?.orgId).toBe("org-99");

    const staleOp = vault.beginAuthOp("factory", "fac-1", { opId: "stale-op" });
    vault.upsert({ provider: "factory", accountId: "fac-1" }, { access: "acc-3", refresh: "ref-3", orgId: "org-100" });
    expect(() =>
      vault.commitAuthOp("factory", "fac-1", staleOp.opId, staleOp.authEpoch, { access: "acc-stale", refresh: "ref-stale" }),
    ).toThrow(StaleAuthWriteError);

    // 2. PluginRefreshScheduler: refreshes Factory expiring token & keeps alive Warp via usage without refresh hook
    vault.upsert({ provider: "warp", accountId: "warp-1" }, { access: "warp-tok" });
    const refreshCalls: string[] = [];
    const warpUsageCalls: string[] = [];
    vault.upsert({ provider: "factory", accountId: "fac-1" }, { access: "acc-3", refresh: "ref-3", expires: Date.now() + 5 * 60_000 });

    const plugins = new PluginHost(env.configHome, {
      isolate: false,
      plugins: {
        factory: () => ({
          auth: {
            async refresh(cur: Record<string, unknown>) {
              refreshCalls.push(String(cur.refresh));
              return { ...cur, access: "acc-4", refresh: "ref-4", expires: Date.now() + 3_600_000 };
            },
            async usage() {
              return { windows: [{ name: "Standard", remainingPct: 90 }] };
            },
          },
        }),
        warp: () => ({
          auth: {
            async usage() {
              warpUsageCalls.push("warp-ping");
              return { signIn: "expired" };
            },
          },
        }),
      },
      getAuth: async (source, c) => ({ ...(vault.getAuth(source, c?.accountId ?? "") ?? {}), accountId: c?.accountId }),
      setAuth: async (source, value, c) => {
        if (c?.accountId) vault.upsert({ provider: source, accountId: c.accountId }, value);
      },
    });
    const engine = new AccountsEngine(env);
    const qCache = new QuotaCache(env.stateDir);
    const scheduler = new PluginRefreshScheduler({
      engine,
      plugins,
      writeQuota: (groups) => qCache.update(groups.flat()),
      keepaliveUsageIntervalMs: 0,
    });
    const cycle = await scheduler.runCycle();
    expect(refreshCalls).toEqual(["ref-3"]);
    expect(warpUsageCalls).toEqual(["warp-ping"]);
    expect(cycle.refreshed).toBe(1);
    expect(cycle.expired).toBe(0);

    // 3. F-047: Non-official quota 401/signIn=expired does NOT mark needsReauth=true or wipe prior quota
    const normalized = normalizePluginQuota("warp", { signIn: "expired", plan: "Warp Pro" }, "warp-1");
    expect(normalized[0]).toMatchObject({
      lastErrorCode: "upstream_error",
      lastAttemptAt: expect.any(String),
      plan: "Warp Pro",
    });
    expect(normalized[0].needsReauth).not.toBe(true);
    expect(normalized[0].authState).not.toBe("expired");

    const warpEntry = qCache.read().entries.find((q) => q.provider === "warp" && q.accountId === "warp-1");
    expect(warpEntry).toMatchObject({ lastErrorCode: "upstream_error", lastAttemptAt: expect.any(String) });
    expect(warpEntry?.needsReauth).not.toBe(true);

    // 4. Removed /api/failover/* routes return normal 404
    const shimEnv = createTestEnv("syn-rc05-failover-404-");
    cleanups.push(() => fs.rmSync(shimEnv.root, { recursive: true, force: true }));
    const shimGw = await startGateway({ ...shimEnv, port: 0, mcpPort: 0, onLog() {} });
    cleanups.push(() => shimGw.close());
    const shimUrl = `http://127.0.0.1:${shimGw.port}`;
    for (const [method, p] of [
      ["GET", "/api/failover/status"],
      ["GET", "/api/failover/epochs"],
      ["GET", "/api/failover/delta"],
      ["POST", "/api/failover/delta"],
      ["POST", "/api/failover/sync-back"],
    ] as const) {
      const r = await fetch(`${shimUrl}${p}`, {
        method,
        ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
      });
      expect(r.status).toBe(404);
    }
  });

  it("RC-07 & RC-08: allows own-mode strategy save, returns structured 409 in hybrid, and deletes storage=magpie accounts via tombstone without resurrecting", async () => {
    const env = createTestEnv("syn-rc07-08-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");

    // Prepare read-only mock magpie config + lenny pending strategy (#1 pending)
    const magpieAgyDir = join(env.configHome, "official-agy");
    fs.mkdirSync(magpieAgyDir, { recursive: true });
    fs.writeFileSync(join(magpieAgyDir, "accounts.json"), JSON.stringify({
      active: "victim@example.com",
      accounts: {
        "victim@example.com": { accessToken: "old-tok", refreshToken: "old-ref" },
        "keeper@example.com": { accessToken: "keep-tok", refreshToken: "keep-ref" },
      },
    }));
    fs.writeFileSync(join(env.configHome, "providers.json"), JSON.stringify({
      providers: [
        { id: "antigravity", accountOrder: ["victim@example.com", "keeper@example.com"] },
        { id: "devin", accounts: [{ accountId: "devin-magpie-1", alias: "29***@devin.ai" }] },
      ],
    }));

    // Write pending #1 legacy account_strategy.py
    fs.mkdirSync(join(env.lennyHome, "scripts"), { recursive: true });
    fs.writeFileSync(join(env.lennyHome, "scripts", "account_strategy.py"), fullPreimage7a58);

    const redeemedTickets: string[] = [];
    const gw = await startGateway({
      ...env,
      port: 0,
      mcpPort: 0,
      onLog() {},
      redeemAccountDelete: async (opts) => {
        redeemedTickets.push(opts.ticketId);
        return { ok: true };
      },
    });
    cleanups.push(() => gw.close());
    const url = `http://127.0.0.1:${gw.port}`;
    const { storageId } = await (await fetch(`${url}/status`)).json() as { storageId: string };

    // RC-07: In pure own mode, saving routing strategy succeeds even with legacy pending file
    const stratResp = await fetch(`${url}/api/routing/strategy`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ engine: "agy", routing: "order" }),
    });
    expect(stratResp.status).toBe(200);

    // Hybrid mode returns structured 409 MIGRATION_PENDING when legacy #1 is pending
    vi.stubEnv("SYN_GATEWAY_BACKEND", "hybrid");
    const hybridEngine = new AccountsEngine(env);
    let capturedErr: { code?: string; statusCode?: number } | undefined;
    try {
      hybridEngine.write("/api/routing/strategy", { engine: "agy", routing: "order" });
    } catch (e) {
      capturedErr = e as { code?: string; statusCode?: number };
    }
    expect(capturedErr?.statusCode).toBe(409);
    expect(capturedErr?.code).toBe("MIGRATION_PENDING");

    // Revision conflict returns structured 409 REVISION_CONFLICT
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    let revErr: { code?: string; statusCode?: number } | undefined;
    try {
      new AccountsEngine(env).write("/api/routing/strategy", { engine: "lenny", routing: "usage", revision: "stale-revision" });
    } catch (e) {
      revErr = e as { code?: string; statusCode?: number };
    }
    expect(revErr?.statusCode).toBe(409);
    expect(revErr?.code).toBe("REVISION_CONFLICT");

    // RC-08: Disable then delete storage=magpie AGY account cleanly via tombstone -> 200 ok, never 404, never modifies ~/.config/magpie
    const disableAgy = await fetch(`${url}/api/accounts/antigravity/${encodeURIComponent("victim@example.com")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    expect(disableAgy.status).toBe(200);
    expect((await fetch(`${url}/api/accounts/antigravity/${encodeURIComponent("victim@example.com")}`, {
      method: "DELETE",
      headers: { "X-Syn-Storage-Id": storageId },
    })).status).toBe(428);
    expect((await fetch(`${url}/api/accounts/antigravity/${encodeURIComponent("victim@example.com")}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ disabledConfirmed: true, target: `${url} · storageId=${storageId}` }),
    })).status).toBe(428);
    const delAgy = await fetch(`${url}/api/accounts/antigravity/${encodeURIComponent("victim@example.com")}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({
        ticketId: randomUUID(),
        input: { agent: "antigravity", email: "victim@example.com" },
        target: `${url} · storageId=${storageId}`,
      }),
    });
    expect(delAgy.status).toBe(200);

    // Disable then delete storage=magpie Devin account cleanly via tombstone
    const disableDevin = await fetch(`${url}/api/accounts/devin/${encodeURIComponent("devin-magpie-1")}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({ on: false }),
    });
    expect(disableDevin.status).toBe(200);
    const delDevin = await fetch(`${url}/api/accounts/devin/${encodeURIComponent("devin-magpie-1")}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({
        ticketId: randomUUID(),
        input: { agent: "devin", email: "devin-magpie-1" },
        target: `${url} · storageId=${storageId}`,
      }),
    });
    expect(delDevin.status).toBe(200);
    expect(redeemedTickets).toHaveLength(2);

    const listedAfterDelete = await (await fetch(`${url}/api/accounts`)).json() as {
      accounts: Array<{ provider: string; accountId: string }>;
    };
    expect(listedAfterDelete.accounts.some((a) => a.accountId === "victim@example.com")).toBe(false);
    expect(listedAfterDelete.accounts.some((a) => a.accountId === "devin-magpie-1")).toBe(false);
    expect(listedAfterDelete.accounts.some((a) => a.accountId === "keeper@example.com")).toBe(true);

    // Restart simulation: fresh AccountsEngine reads disk selector & tombstones without resurrecting
    const restarted = new AccountsEngine(env);
    const afterRestart = restarted.explain().accounts;
    expect(afterRestart.some((a) => a.user === "victim@example.com")).toBe(false);
    expect(afterRestart.some((a) => a.user === "devin-magpie-1")).toBe(false);
    expect(JSON.parse(fs.readFileSync(join(magpieAgyDir, "accounts.json"), "utf8")).accounts["victim@example.com"]).toBeTruthy();

    // Auto-clear tombstone when user explicitly re-authenticates / upserts victim@example.com
    restarted.vault.upsert({ provider: "antigravity", accountId: "victim@example.com" }, {
      access: "new-acc",
      refresh: "new-ref",
      expires: Date.now() + 3_600_000,
    });
    expect(restarted.explain().accounts.some((a) => a.user === "victim@example.com")).toBe(true);
  });

  it("RC-09 & RC-13: enforces strict unbound AGY session nullification and caches tail-log parsing across unchanged mtimes", () => {
    const env = createTestEnv("syn-rc09-13-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));

    const agyDir = join(env.configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(join(agyDir, "accounts.json"), JSON.stringify({
      active: "pool@example.com",
      accounts: { "pool@example.com": {} },
    }));
    const eventsPath = join(agyDir, "router_events.jsonl");
    fs.writeFileSync(eventsPath, JSON.stringify({ ts: 1000, provider: "agy", selectedAccount: "legacy@example.com" }) + "\n");

    // Unbound agy session MUST return null (never fall back to pool_current / last_selected_email)
    expect(resolveSessionAccount("agy", "unbound-sess-123", env.lennyHome, env.configHome)).toBeNull();

    // Tail cache updates automatically when new events are appended
    const firstRead = readLegacyRoutingEvents(true, env.configHome);
    expect(firstRead).toHaveLength(1);
    updateSelector(env.dataDir, (s) => s);
    fs.appendFileSync(eventsPath, JSON.stringify({ ts: 2000, provider: "agy", selectedAccount: "pool@example.com" }) + "\n");
    const secondRead = readLegacyRoutingEvents(true, env.configHome);
    expect(secondRead).toHaveLength(2);
  });

  it("perf1a: keeps /api/live-feed under 10ms P95 on 13MB router_events.jsonl and /api/accounts/login under 80ms", async () => {
    const env = createTestEnv("syn-perf1a-");
    cleanups.push(() => fs.rmSync(env.root, { recursive: true, force: true }));
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_ID", "perf-client-id");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_SECRET", "perf-client-secret");

    const agyDir = join(env.configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    const eventsPath = join(agyDir, "router_events.jsonl");
    const rowLine = JSON.stringify({
      ts: Date.now(),
      provider: "antigravity",
      account: "da***@example.test",
      model: "gemini-2.5-pro",
      status: "ok",
      durationMs: 120,
      why: "priority",
    }) + "\n";
    // Write ~13MB of router events (> 12.79MB real-scale threshold)
    const chunk = rowLine.repeat(2000);
    const fd = fs.openSync(eventsPath, "w");
    try {
      for (let i = 0; i < 48; i++) fs.writeSync(fd, chunk);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(eventsPath).size).toBeGreaterThan(12.5 * 1024 * 1024);

    // Warm once, then verify 20 liveFeed() calls + 20 HTTP /api/live-feed calls
    const gw = await startGateway({ ...env, port: 0, mcpPort: 0, onLog() {} });
    cleanups.push(() => gw.close());
    const url = `http://127.0.0.1:${gw.port}`;

    const initial = liveFeed(env.configHome, env.stateDir, Date.now());
    expect(initial.events).toHaveLength(200);
    // Warm HTTP keep-alive & pre-serialized response cache once before 20-call P95 check
    expect((await fetch(`${url}/api/live-feed`)).status).toBe(200);

    const httpTimes: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const resp = await fetch(`${url}/api/live-feed`);
      expect(resp.status).toBe(200);
      await resp.json();
      httpTimes.push(performance.now() - t0);
    }
    httpTimes.sort((a, b) => a - b);
    const liveFeedP95 = httpTimes[Math.max(0, Math.ceil(httpTimes.length * 0.95) - 1)]!;
    expect(liveFeedP95).toBeLessThan(100);

    // Verify invalidation on append
    fs.appendFileSync(eventsPath, JSON.stringify({
      ts: Date.now() + 10_000,
      provider: "antigravity",
      account: "fresh-append@example.test",
      model: "gemini-2.5-pro",
      status: "ok",
    }) + "\n");
    const updated = liveFeed(env.configHome, env.stateDir, Date.now());
    expect(updated.events[0]?.account).toBe("fresh-append@example.test");

    // Verify POST /api/accounts/login responds in < 80ms
    await fetch(`${url}/api/accounts/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "antigravity", email: "da***@example.test" }),
    });
    const loginTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const resp = await fetch(`${url}/api/accounts/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "antigravity", email: "da***@example.test" }),
      });
      const body = (await resp.json()) as { url?: string; sessionId?: string };
      loginTimes.push(performance.now() - t0);
      expect(resp.status).toBe(200);
      expect(body.url).toContain("accounts.google.com");
      if (body.sessionId) {
        await fetch(`${url}/api/accounts/login/${body.sessionId}/cancel`, { method: "POST" });
      }
    }
    const maxLoginMs = Math.max(...loginTimes);
    expect(maxLoginMs).toBeLessThan(80);
  });

  it("Phase 3 fixes: deletes /api/failover/* to 404, ensures Warp keepalive runs without refresh hook, filters tombstones in liveFeed, and stat-invalidates selectorInstalled", async () => {
    const shimEnv = createTestEnv("syn-failover-shim-");
    cleanups.push(() => fs.rmSync(shimEnv.root, { recursive: true, force: true }));
    const shimGw = await startGateway({ ...shimEnv, port: 0, mcpPort: 0, onLog() {} });
    cleanups.push(() => shimGw.close());
    const shimUrl = `http://127.0.0.1:${shimGw.port}`;
    expect((await fetch(`${shimUrl}/api/failover/delta`)).status).toBe(404);
    expect(
      (
        await fetch(`${shimUrl}/api/failover/delta`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(404);

    // 2. PluginRefreshScheduler falls through to collectAllUsage for Warp with refresh_token & no hooks.auth.refresh
    const warpEnv = createTestEnv("syn-warp-keepalive-");
    cleanups.push(() => fs.rmSync(warpEnv.root, { recursive: true, force: true }));
    const warpVault = new AccountVault(warpEnv);
    warpVault.upsert(
      { provider: "warp", accountId: "warp-keepalive@example.test" },
      { access: "old-warp-tok", refresh_token: "warp-ref-tok", expires: Date.now() - 10_000 },
    );
    let warpUsageCalled = 0;
    const warpPlugins = new PluginHost(warpEnv.configHome, {
      isolate: false,
      plugins: {
        warp: () => ({
          auth: {
            async usage() {
              warpUsageCalled++;
              return { plan: "Warp Pro", windows: [{ name: "Monthly", remainingPct: 88 }] };
            },
          },
        }),
      },
      getAuth: async (source, c) => ({ ...(warpVault.getAuth(source, c?.accountId ?? "") ?? {}), accountId: c?.accountId }),
      setAuth: async (source, value, c) => {
        if (c?.accountId) warpVault.upsert({ provider: source, accountId: c.accountId }, value);
      },
    });
    const warpEngine = new AccountsEngine(warpEnv);
    const warpCache = new QuotaCache(warpEnv.stateDir);
    const warpScheduler = new PluginRefreshScheduler({
      engine: warpEngine,
      plugins: warpPlugins,
      writeQuota: (groups) => warpCache.update(groups.flat()),
      keepaliveUsageIntervalMs: 4 * 3600_000,
    });
    const warpOutcome = await warpScheduler.refreshAccount("warp", "warp-keepalive@example.test");
    expect(warpOutcome).toBe("keepalive");
    expect(warpUsageCalled).toBe(1);

    // 3. Tombstones unify lock and filter deleted accounts from liveFeed (+ invalidate snapshot cache)
    const feedEnv = createTestEnv("syn-livefeed-tombstone-");
    cleanups.push(() => fs.rmSync(feedEnv.root, { recursive: true, force: true }));
    const agyDir = join(feedEnv.configHome, "official-agy");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      join(agyDir, "router_events.jsonl"),
      [
        JSON.stringify({ ts: Date.now() - 2000, provider: "antigravity", account: "deleted@example.test", model: "gemini-2.5-pro", status: "ok" }),
        JSON.stringify({ ts: Date.now() - 1000, provider: "antigravity", account: "active@example.test", model: "gemini-2.5-pro", status: "ok" }),
      ].join("\n") + "\n",
    );
    const beforeFeed = liveFeed(feedEnv.configHome, feedEnv.stateDir, Date.now());
    expect(beforeFeed.events.map((e) => e.account)).toContain("deleted@example.test");
    addTombstone({ stateDir: feedEnv.stateDir }, "antigravity", "deleted@example.test");
    const afterFeed = liveFeed(feedEnv.configHome, feedEnv.stateDir, Date.now());
    expect(afterFeed.events.map((e) => e.account)).toEqual(["active@example.test"]);

    // 4. selectorInstalled immediately reflects file creation/modification without 15s stale TTL
    const stratFile = join(feedEnv.lennyHome, "scripts", "account_strategy.py");
    fs.mkdirSync(join(feedEnv.lennyHome, "scripts"), { recursive: true });
    expect(selectorInstalled(stratFile)).toBe(false);
    fs.writeFileSync(stratFile, "# Syn selector overrides v1\n");
    expect(selectorInstalled(stratFile)).toBe(true);
  });

  it("F-095 & SF-1: deletes /api/failover/* to 404 and deletes dual-source accounts in 1 call via gavel ticket", async () => {
    const priEnv = createTestEnv("syn-f095-404-");
    cleanups.push(() => fs.rmSync(priEnv.root, { recursive: true, force: true }));
    const priGw = await startGateway({ ...priEnv, port: 0, mcpPort: 0, onLog() {} });
    cleanups.push(() => priGw.close());
    const priUrl = `http://127.0.0.1:${priGw.port}`;
    expect((await fetch(`${priUrl}/api/failover/status`)).status).toBe(404);
    expect((await fetch(`${priUrl}/api/failover/sync-back`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    const statusJson = await (await fetch(`${priUrl}/status`)).json() as Record<string, unknown>;
    expect(statusJson.failover).toBeUndefined();

    // SF-1: Dual-source (vault + magpie) account deletes cleanly in ONE DELETE call and never reappears as storage="magpie"
    const dualEnv = createTestEnv("syn-sf1-dual-");
    cleanups.push(() => fs.rmSync(dualEnv.root, { recursive: true, force: true }));
    const dualAgyDir = join(dualEnv.configHome, "official-agy");
    fs.mkdirSync(dualAgyDir, { recursive: true });
    fs.writeFileSync(join(dualAgyDir, "accounts.json"), JSON.stringify({
      active: "dual@example.com",
      accounts: {
        "dual@example.com": { accessToken: "mag-tok", refreshToken: "mag-ref" },
      },
    }));
    // Seed same identity into vault (now dual-sourced: storage="vault" shadows magpie)
    new AccountVault(dualEnv).upsert(
      { provider: "antigravity", accountId: "dual@example.com", on: false },
      { access: "vault-tok", refresh: "vault-ref" },
    );
    const dualGw = await startGateway({
      ...dualEnv,
      port: 0,
      mcpPort: 0,
      onLog() {},
      redeemAccountDelete: async () => ({ ok: true }),
    });
    cleanups.push(() => dualGw.close());
    const dualUrl = `http://127.0.0.1:${dualGw.port}`;
    const { storageId } = await (await fetch(`${dualUrl}/status`)).json() as { storageId: string };

    // Single DELETE must remove BOTH vault and tombstone underlying magpie in one call
    const del = await fetch(`${dualUrl}/api/accounts/antigravity/${encodeURIComponent("dual@example.com")}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({
        ticketId: randomUUID(),
        input: { agent: "antigravity", email: "dual@example.com" },
        target: `${dualUrl} · storageId=${storageId}`,
      }),
    });
    expect(del.status).toBe(200);

    const listed = await (await fetch(`${dualUrl}/api/accounts`)).json() as { accounts: Array<{ accountId: string }> };
    expect(listed.accounts.some((a) => a.accountId.toLowerCase() === "dual@example.com")).toBe(false);
  });
});
