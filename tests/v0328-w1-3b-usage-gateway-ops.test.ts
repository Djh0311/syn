import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountVault, InvalidGrantError, TransientRenewalError } from "../src/account-gateway/accountVault";
import type { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { isNativeAuthFailure, NativeAdapters } from "../src/account-gateway/nativeAdapters";
import type { PluginHost } from "../src/account-gateway/pluginHost";
import { isAuthExpiredError, PluginRefreshScheduler } from "../src/account-gateway/pluginRefreshScheduler";
import { QuotaCache, quotaEntrySampledAt } from "../src/account-gateway/quotaCache";
import { startGateway } from "../src/account-gateway/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { buildRealtimeSourceSummaries } from "../src/kernel/gateway/realtimeSourceTimings";
import { matchGatewayAccountsToRenewals } from "../src/kernel/memory/renewalReconcile";
import { evaluateRenewal } from "../src/kernel/memory/renewals";
import { getComputeStatus } from "../src/kernel/ops/computeStatus";
import { ledgerRowsToExtraUsageRecords } from "../src/kernel/usage/readLocalUsage";
import { readPureLaborTurnSummary, readRequestLedger } from "../src/kernel/usage/requestLedger";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { formatPoolLeaseLine } from "../src/renderer/features/ops/OpsComputePanels";
import type { QuotaSource } from "../src/shared/protocol";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";

const tempDirs: string[] = [];
function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("W1-3B Spec 1: Usage ledger billingMode (89 mislabeled + 12 blank) & Factory unknown usage", () => {
  const price = { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.5, cacheWritePerM: 0.25, source: "fixture", capturedAt: new Date().toISOString() };

  it("writes free for pure-labor-pool, unknown for ordinary lenny-pool, corrects legacy mislabeled/blank projections read-only", () => {
    const dir = makeTempDir("syn-w1-3b-usage-");
    fs.mkdirSync(path.join(dir, "account-gateway"), { recursive: true });
    fs.mkdirSync(path.join(dir, "modules/usage"), { recursive: true });
    const baseCtx = { threadId: "t1", projectId: "p1", entryId: "lenny", model: "lenny/apikey/pure-labor/auto", effort: "high", status: "ok" as const, durationMs: 1200, retryCount: 0 };

    expect(recordTurn(dir, { ...baseCtx, id: "run-free", turnId: "turn-free" }, { source: "apikey:omni", account: null, alias: null, why: "apikey-pure-labor-pool", accessMode: "lenny-pool" }, { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, undefined, price).billingMode).toBe("free");
    expect(recordTurn(dir, { ...baseCtx, id: "run-unknown", turnId: "turn-unknown", model: "lenny/gpt-6" }, { source: "codex", account: "a@example.com", alias: null, why: "routing-strategy", accessMode: "lenny-pool" }, { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, undefined, price).billingMode).toBe("unknown");
    expect(recordTurn(dir, { ...baseCtx, id: "run-blocked", turnId: "turn-blocked", status: "error" }, { source: "apikey:omni", account: null, alias: null, why: "pure-labor-secret-blocked", accessMode: "lenny-pool" }, {}, undefined, price).billingMode).toBe("unknown");

    const ledgerFile = path.join(dir, "modules/usage", `turns-${new Date().toISOString().slice(0, 7)}.jsonl`);
    const nowIso = new Date().toISOString();
    const baseLegacy = {
      recordedAt: nowIso, threadId: "t1", projectId: "p1", entryId: "lenny", provider: "apikey:omni",
      model: "lenny/apikey/pure-labor/auto", effort: "high", account: null, accountAlias: null,
      routeSource: "apikey:omni", failoverFrom: null, cliVersion: "0.0.36", accessMode: "lenny-pool",
      inputScope: "uncached", cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      unitPrice: price, durationMs: 1000, status: "ok", retryCount: 0,
    };
    const legacyRows = [
      { ...baseLegacy, id: "legacy-pl-free", accountWhy: "apikey-pure-labor-pool", usageStatus: "measured", inputTokens: 100, outputTokens: 50, totalTokens: 150, estimatedUsd: 0.0002, billingMode: "subscription" },
      { ...baseLegacy, id: "legacy-pl-exhausted", accountWhy: "pure-labor-exhausted", usageStatus: "unknown", inputTokens: null, outputTokens: null, totalTokens: null, estimatedUsd: null, billingMode: "subscription", status: "error" },
      { ...baseLegacy, id: "legacy-pl-blank", accountWhy: "apikey-pure-labor-pool", usageStatus: "measured", inputTokens: 40, outputTokens: 20, totalTokens: 60, estimatedUsd: 0.0001 },
    ];
    for (const row of legacyRows) fs.appendFileSync(ledgerFile, JSON.stringify(row) + "\n");

    expect(recordTurn(dir, { ...baseCtx, id: "run-cascade", turnId: "turn-cascade", callIds: ["call-cascade-1"] }, { source: "apikey:omni", account: null, alias: null, why: "apikey-pure-labor-cascade", accessMode: "lenny-pool" }, {}, undefined, price).billingMode).toBe("unknown");
    const rawBefore = fs.readFileSync(ledgerFile, "utf8");
    fs.appendFileSync(path.join(dir, "account-gateway/usage.jsonl"), JSON.stringify({
      t: nowIso, callId: "call-cascade-1", turnId: "turn-cascade", model: "lenny/apikey/pure-labor/auto",
      provider: "apikey:omni", why: "apikey-pure-labor-cascade", billingMode: "free", attempts: 2, status: 200,
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      upstreamAttempts: [{ t: nowIso, provider: "apikey:backup", status: 503, billingMode: "free" }],
    }) + "\n");

    const ledger = readRequestLedger(dir, Date.now() + 5000);
    expect(fs.readFileSync(ledgerFile, "utf8")).toBe(rawBefore);
    expect(ledger.turns.find((r) => r.id === "legacy-pl-free")?.billingMode).toBe("free");
    expect(ledger.turns.find((r) => r.id === "legacy-pl-blank")?.billingMode).toBe("free");
    expect(ledger.turns.find((r) => r.id === "legacy-pl-exhausted")?.billingMode).toBe("unknown");
    expect(ledger.turns.find((r) => r.id === "run-cascade")?.billingMode).toBe("free");

    const extra = ledgerRowsToExtraUsageRecords(ledger.rows);
    expect(extra.find((r) => r.key?.includes("legacy-pl-free"))?.explicitFree).toBe(true);
    expect(extra.find((r) => r.key?.includes("run-unknown"))?.explicitFree).toBe(false);
  });

  it("keeps Factory turns without upstream token usage as unknown/null (never 0) and preserves token fields when provided", () => {
    const dir = makeTempDir("syn-w1-3b-factory-");
    const factoryRoute = { source: "factory", account: "user@example.com", alias: "Factory（官方 CLI）", why: "Factory（官方 CLI） 原生 ACP 直连（v1.42.0）", accessMode: "official-cli" as const, cliVersion: "1.42.0" };

    const noUsage = recordTurn(dir, { id: "factory-no-usage", threadId: "ft1", projectId: "p1", entryId: "factory", model: "glm-5.3", effort: "max", status: "ok", durationMs: 60000, retryCount: 0 }, factoryRoute, {}, undefined, price);
    expect(noUsage).toMatchObject({ usageStatus: "unknown", inputTokens: null, outputTokens: null, totalTokens: null, estimatedUsd: null });

    const withUsage = recordTurn(dir, { id: "factory-with-usage", threadId: "ft2", projectId: "p1", entryId: "factory", model: "claude-opus-5-6", effort: "max", status: "ok", durationMs: 60000, retryCount: 0 }, factoryRoute, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheCreationTokens: 400, thinkingTokens: 300 }, undefined, price);
    expect(withUsage).toMatchObject({ usageStatus: "measured", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 400, reasoningTokens: 300 });
    expect(withUsage.estimatedUsd).not.toBeNull();
  });

  it("B6 & B5: recognizes legacy -rN retry aliases, groups nested attempts, and exposes pureLaborTurnSummary in gateway_realtime_state", async () => {
    const dir = makeTempDir("syn-w1-3b-b5b6-");
    fs.mkdirSync(path.join(dir, "account-gateway"), { recursive: true });
    fs.mkdirSync(path.join(dir, "modules/usage"), { recursive: true });
    const nowMs = Date.parse("2027-01-02T06:00:00.000Z");
    const tIso = (minAgo: number) => new Date(nowMs - minAgo * 60_000).toISOString();
    const turnsFile = path.join(dir, "modules/usage/turns-2027-01.jsonl");
    const gwFile = path.join(dir, "account-gateway/usage.jsonl");
    const baseTurn = {
      threadId: "t-pl", projectId: "p-pl", entryId: "lenny", provider: "apikey:omni",
      model: "lenny/apikey/pure-labor/auto", effort: "high", account: null, accountAlias: null,
      accountWhy: "apikey-pure-labor-pool", routeSource: "apikey:omni", failoverFrom: null,
      accessMode: "lenny-pool", usageStatus: "measured", inputScope: "uncached",
      inputTokens: 100, outputTokens: 50, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      totalTokens: 150, unitPrice: price, estimatedUsd: 0.0002, durationMs: 1000, retryCount: 0, billingMode: "subscription",
    };
    const turnRows = [
      // B6: legacy -r2/-r10 aliases + 3-attempt nested retry -> free
      { ...baseTurn, id: "t-ok-alias", turnId: "turn-ok-alias", status: "ok", recordedAt: tIso(10), synCallId: "call-a1", callIds: ["call-a1", "call-a1-r2", "req-a2", "req-a2-r10"], requestIds: ["req-a2"] },
      // B6: genuinely unmatched callId -> unknown
      { ...baseTurn, id: "t-missing", turnId: "turn-missing", status: "ok", recordedAt: tIso(20), synCallId: "call-m1", callIds: ["call-m1", "call-ghost-unmatched"] },
      // B5 terminal failure categories
      { ...baseTurn, id: "t-stream", turnId: "turn-stream", status: "error", recordedAt: tIso(30), callIds: ["call-stream"] },
      { ...baseTurn, id: "t-exhaust", turnId: "turn-exhaust", status: "error", accountWhy: "pure-labor-exhausted", recordedAt: tIso(40), callIds: ["call-exhaust"] },
      { ...baseTurn, id: "t-secret", turnId: "turn-secret", status: "error", accountWhy: "pure-labor-secret-blocked", recordedAt: tIso(50), callIds: ["call-secret"] },
      { ...baseTurn, id: "t-cancel-u", turnId: "turn-cancel-u", status: "error", cancelReason: "user_stopped", recordedAt: tIso(60), callIds: ["call-cu"] },
      { ...baseTurn, id: "t-cancel-t", turnId: "turn-cancel-t", status: "error", cancelReason: "caller_timeout", recordedAt: tIso(70), callIds: ["call-ct"] },
      { ...baseTurn, id: "t-cancel-k", turnId: "turn-cancel-k", status: "error", recordedAt: tIso(80), callIds: ["call-ck"] },
      { ...baseTurn, id: "t-other", turnId: "turn-other", status: "error", recordedAt: tIso(90), callIds: ["call-other"] },
    ];
    for (const r of turnRows) fs.appendFileSync(turnsFile, JSON.stringify(r) + "\n");
    const gwRows = [
      { t: tIso(11), gatewayExecutionId: "exec-1", callId: "call-a1", synCallId: "call-a1", requestId: "req-a2", turnId: "turn-ok-alias", model: "lenny/apikey/pure-labor/auto", provider: "apikey:omni", why: "apikey-pure-labor-pool", status: 200, billingMode: "free", attempts: 3, upstreamAttempt: 3, usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, upstreamAttempts: [{ t: tIso(11.2), provider: "apikey:a", status: 503, billingMode: "free" }, { t: tIso(11.1), provider: "apikey:b", status: 503, billingMode: "free" }] },
      { t: tIso(21), gatewayExecutionId: "exec-2", callId: "call-m1", synCallId: "call-m1", turnId: "turn-missing", model: "lenny/apikey/pure-labor/auto", provider: "apikey:omni", why: "apikey-pure-labor-pool", status: 200, billingMode: "free", attempts: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { t: tIso(31), callId: "call-stream", turnId: "turn-stream", model: "lenny/apikey/pure-labor/auto", why: "apikey-pure-labor-pool", status: 502, errorCode: "stream_error", error: "Upstream HTTP/2 stream failed" },
      { t: tIso(41), callId: "call-exhaust", turnId: "turn-exhaust", model: "lenny/apikey/pure-labor/auto", why: "pure-labor-exhausted", status: 503, errorCode: "pure_labor_exhausted" },
      { t: tIso(51), callId: "call-secret", turnId: "turn-secret", model: "lenny/apikey/pure-labor/auto", why: "pure-labor-secret-blocked", status: 403, errorCode: "pure_labor_secret_blocked" },
      { t: tIso(61), callId: "call-cu", turnId: "turn-cancel-u", model: "lenny/apikey/pure-labor/auto", why: "apikey-pure-labor-pool", status: 499, errorCode: "client_aborted" },
      { t: tIso(71), callId: "call-ct", turnId: "turn-cancel-t", model: "lenny/apikey/pure-labor/auto", why: "apikey-pure-labor-pool", status: 499, errorCode: "client_aborted" },
      { t: tIso(81), callId: "call-ck", turnId: "turn-cancel-k", model: "lenny/apikey/pure-labor/auto", why: "apikey-pure-labor-pool", status: 499, errorCode: "client_aborted", error: "This operation was aborted" },
      { t: tIso(91), callId: "call-other", turnId: "turn-other", model: "lenny/apikey/pure-labor/auto", why: "apikey-pure-labor-pool", status: 500, errorCode: "internal_error" },
    ];
    for (const r of gwRows) fs.appendFileSync(gwFile, JSON.stringify(r) + "\n");

    const ledger = readRequestLedger(dir, nowMs, 7);
    expect(ledger.corruptLines).toBe(0);
    expect(ledger.turns.find((t) => t.id === "t-ok-alias")?.billingMode).toBe("free");
    expect(ledger.turns.find((t) => t.id === "t-missing")?.billingMode).toBe("unknown");

    const summary = readPureLaborTurnSummary(dir, nowMs, 7);
    expect(summary).toMatchObject({
      windowHours: 168, totalTurns: 9, completedTurns: 2, lastSuccessAt: tIso(10),
      terminalBreakdown: {
        ok: 2, streamDisconnected: 1, poolExhausted: 1, secretBlocked: 1,
        clientCancelled: { total: 3, userStopped: 1, callerTimeout: 1, unknown: 1 }, otherError: 1,
      },
    });
    expect(summary.completionRate).toBeCloseTo(2 / 9, 4);

    const svc = new GatewayService({
      dataDir: dir, machine: { machineId: "local", displayName: "WSL", hostname: "wsl", osKind: "linux" },
      backend: {
        kind: "own", getEnabledLennyModels: () => [], listMcpConnections: () => [],
        probeStatus: async () => ({ running: true, port: 3460, mcpRunning: true }),
        ensureRunning: async () => ({ running: true, port: 3460, mcpRunning: true }),
        getQuotas: async () => ({ at: new Date(nowMs).toISOString(), machine: { machineId: "local", displayName: "WSL", hostname: "wsl", osKind: "linux" }, sources: [] }),
        getRouting: async () => ({ at: new Date(nowMs).toISOString(), machine: { machineId: "local", displayName: "WSL", hostname: "wsl", osKind: "linux" }, canChange: true, canArrangeAccounts: true, claudeNote: "", agy: { strategy: "order", accounts: [] }, codex: { strategy: "order", accounts: [] }, lenny: { routing: "order", affinity: "turn", groups: 0, multi: 0, mixed: false, sources: [] }, models: [], mcpConnections: [] }),
        setRoutingStrategy: async () => { throw new Error("unused"); }, setAccountOrder: async () => { throw new Error("unused"); },
        updateModels: async () => { throw new Error("unused"); }, dispose: () => {},
      } as never,
    });
    const rt = await svc.getRealtimeState([], undefined, { nowMs });
    expect(rt.pureLaborTurnSummary).toEqual(summary);
  });
});

describe("W1-3B Spec 2: Codex/Cursor 401 refresh silence, isolation & auto-recovery", () => {
  it("pauses expired Codex account after first 401 without affecting healthy sibling, logs once per authEpoch, and auto-recovers on re-login", async () => {
    const dir = makeTempDir("syn-w1-3b-gw-");
    const dataDir = path.join(dir, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const lennyHome = path.join(dir, "lenny");
    const configHome = path.join(dir, "config");
    for (const d of [stateDir, lennyHome, configHome]) fs.mkdirSync(d, { recursive: true });

    const makeJwt = (acctId: string, expSec: number) =>
      `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ exp: expSec, "https://api.openai.com/auth": { chatgpt_account_id: acctId } })).toString("base64url")}.sig`;
    const pastExpMs = Date.now() - 60_000;
    const futureExpMs = Date.now() + 3600_000;
    const vault = new AccountVault({ dataDir, stateDir });
    vault.upsert({ provider: "codex", accountId: "bad@example.com" }, { type: "oauth", access: makeJwt("acct-bad", Math.floor(pastExpMs / 1000)), refresh: "bad-refresh-token", expires: pastExpMs, chatgptAccountId: "acct-bad" });
    setAccountRenewalOwner(dataDir, { provider: "codex", accountId: "bad@example.com", owner: "syn-gateway" });
    vault.upsert({ provider: "codex", accountId: "good@example.com" }, { type: "oauth", access: makeJwt("acct-good", Math.floor(futureExpMs / 1000)), refresh: "good-refresh-token", expires: futureExpMs, chatgptAccountId: "acct-good" });
    setAccountRenewalOwner(dataDir, { provider: "codex", accountId: "good@example.com", owner: "syn-gateway" });
    const lastOkReadAt = "2026-12-20T08:00:00.000Z";
    new QuotaCache(stateDir).update([{ provider: "codex", accountId: "bad@example.com", readAt: lastOkReadAt, windows: [{ name: "5h", remainingPct: 80 }], authState: "ok", needsReauth: false }]);
    vault.close();

    let badRefreshCalls = 0;
    let goodQuotaCalls = 0;
    const logs: string[] = [];
    const fetchMock: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/oauth/token")) {
        if (String(init?.body ?? "").includes("bad-refresh-token")) {
          badRefreshCalls++;
          return new Response(JSON.stringify({ error: { code: "refresh_token_invalidated" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ access_token: makeJwt("acct-bad-new", Math.floor((Date.now() + 3600_000) / 1000)), refresh_token: "relogged-refresh-token", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/wham/usage")) {
        goodQuotaCalls++;
        return new Response(JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 3600 } } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const nativeEnv = { SYN_CODEX_OAUTH_URL: "https://auth.example.test/oauth/token", SYN_CODEX_USAGE_URL: "https://api.example.test/wham/usage" };
    const gw = await startGateway({ dataDir, stateDir, lennyHome, configHome, port: 0, mcpPort: 0, refreshMs: 40, fetch: fetchMock, nativeEnv, onLog: (_lvl, msg) => logs.push(msg) });
    try {
      await new Promise((r) => setTimeout(r, 260));
      expect(badRefreshCalls).toBe(1);
      expect(goodQuotaCalls).toBeGreaterThanOrEqual(1);
      const badWarnings = logs.filter((l) => l.includes("native_refresh_failed") && l.includes("codex"));
      expect(badWarnings).toHaveLength(1);
      expect(badWarnings[0]).toContain(lastOkReadAt);

      const badEntry = new QuotaCache(stateDir).read().entries.find((e) => e.provider === "codex" && e.accountId === "bad@example.com");
      expect(badEntry).toMatchObject({ needsReauth: true, authState: "expired", readAt: lastOkReadAt });
      expect(badEntry?.expiredAuthEpoch).toBeGreaterThan(0);
      expect(badEntry?.expiredAuthFingerprint).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await gw.close();
    }

    const vault2 = new AccountVault({ dataDir, stateDir });
    const cache2 = new QuotaCache(stateDir);
    const adapters = new NativeAdapters(vault2, { lennyHome, configHome, fetch: fetchMock, readQuota: (p, a) => cache2.read().entries.find((e) => e.provider === p && e.accountId === a), env: nativeEnv });
    expect(adapters.isReauthPaused("codex", "bad@example.com")).toBe(true);
    await expect(adapters.collect("codex", "bad@example.com")).rejects.toBeInstanceOf(InvalidGrantError);

    vault2.upsert({ provider: "codex", accountId: "bad@example.com" }, { type: "oauth", access: makeJwt("acct-bad-new", Math.floor(futureExpMs / 1000)), refresh: "relogged-refresh-token", expires: futureExpMs, chatgptAccountId: "acct-bad-new" });
    expect(adapters.isReauthPaused("codex", "bad@example.com")).toBe(false);
    const recovered = await adapters.collect("codex", "bad@example.com");
    expect(recovered.windows.length).toBeGreaterThan(0);
    cache2.update([recovered]);
    const updatedEntry = cache2.read().entries.find((e) => e.accountId === "bad@example.com");
    expect(updatedEntry?.needsReauth).toBe(false);
    expect(updatedEntry?.expiredAuthEpoch).toBeUndefined();
    await adapters.close();
    vault2.close();
  });

  it("keeps transient quota endpoint errors separate from auth expiration and pauses expired plugin accounts per authEpoch", async () => {
    const dir = makeTempDir("syn-w1-3b-plugin-");
    const dataDir = path.join(dir, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    fs.mkdirSync(stateDir, { recursive: true });
    const vault = new AccountVault({ dataDir, stateDir });
    vault.upsert({ provider: "codex", accountId: "transient@example.com" }, { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3600_000, chatgptAccountId: "acct-t" });
    const adapters = new NativeAdapters(vault, { lennyHome: dir, fetch: (async () => new Response("server error", { status: 502 })) as typeof fetch, env: { SYN_CODEX_USAGE_URL: "https://api.example.test/wham/usage" } });
    await expect(adapters.collect("codex", "transient@example.com")).rejects.toBeInstanceOf(TransientRenewalError);
    expect(adapters.isReauthPaused("codex", "transient@example.com")).toBe(false);
    await adapters.close();

    const quotaCache = new QuotaCache(stateDir);
    vault.upsert({ provider: "warp", accountId: "expired@example.com" }, { type: "oauth", access: "old-a", refresh: "old-r", expires: Date.now() - 10_000 });
    setAccountRenewalOwner(dataDir, { provider: "warp", accountId: "expired@example.com", owner: "syn-gateway" });
    let refreshCalls = 0;
    const logs: string[] = [];
    const scheduler = new PluginRefreshScheduler({
      engine: { dataDir, paths: { stateDir, dataDir }, vault, quotaCache } as unknown as AccountsEngine,
      plugins: {
        hasConfiguredPlugin: (src: string) => src === "warp",
        refreshAuth: async () => { refreshCalls++; throw Object.assign(new Error("auth_expired"), { status: 401, code: "auth_expired" }); },
        collectAllUsage: async () => [],
      } as unknown as PluginHost,
      writeQuota: (groups) => quotaCache.update(groups.flat()),
      onLog: (_lvl, msg) => logs.push(msg),
    });
    expect((await scheduler.runCycle()).expired).toBe(1);
    expect((await scheduler.runCycle()).expired).toBe(0);
    expect(refreshCalls).toBe(1);
    expect(logs).toHaveLength(1);

    // B10: bare 401 and 503 never trigger permanent auth failure; explicit permanent codes/messages align across native & plugin
    for (const err of [
      Object.assign(new Error("HTTP 401"), { status: 401 }),
      Object.assign(new Error("Unauthorized"), { statusCode: 401, code: "unauthorized" }),
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
    ]) {
      expect(isNativeAuthFailure(err)).toBe(false);
      expect(isAuthExpiredError(err)).toBe(false);
    }
    for (const err of [
      { status: 401, code: "invalid_grant" },
      { status: 401, code: "refresh_token_invalidated" },
      { status: 401, code: "token_revoked" },
      { status: 401, code: "auth_expired" },
      { status: 401, code: "invalid_refresh_token" },
      { status: 401, code: "account_suspended" },
      { status: 401, code: "relogin_required" },
      { status: 401, message: "Cursor 凭据过期且不支持无交互静默刷新" },
    ]) {
      expect(isNativeAuthFailure(err)).toBe(true);
      expect(isAuthExpiredError(err)).toBe(true);
    }
    vault.close();
  });
});

describe("W1-3B Spec 3: gateway_realtime_state read-only renewal ledger matching & 24h stale label", () => {
  it("separates subscription expiry, quota reset, and sample time, labels >24h stale without rejecting accounts, and marks ambiguous/unmatched as unknown", () => {
    const nowMs = Date.parse("2027-01-02T12:00:00.000Z");
    const renewalItems = [
      evaluateRenewal({ id: "r-codex-main", category: "AI订阅额度", name: "Codex (main@example.com)", purpose: "账号网关池 · prolite", cycle: "月付", costRaw: "cny583", nextDueDate: "2027-01-12", method: "手动续费", risk: "P1", notes: "套餐：prolite [gw:codex/main@example.com]" }),
      evaluateRenewal({ id: "r-codex-free", category: "AI订阅额度", name: "Codex (free@example.com)", purpose: "账号网关池 · Plus", cycle: "长期", costRaw: "免费", nextDueDate: "长期", method: "永久免费", risk: "P1", notes: "套餐：Plus [gw:codex/free@example.com]" }),
      evaluateRenewal({ id: "r-cursor", category: "AI订阅额度", name: "Cursor Pro", purpose: "现役来源", cycle: "年付", costRaw: "待补", nextDueDate: "2027-09-29", method: "手动续费", risk: "P1", notes: "现役" }),
      evaluateRenewal({ id: "r-dup-1", category: "AI订阅额度", name: "Factory (dup@example.com)", purpose: "现役", cycle: "月付", costRaw: "$20", nextDueDate: "2027-02-01", method: "手动续费", risk: "P1", notes: "副本1" }),
      evaluateRenewal({ id: "r-dup-2", category: "AI订阅额度", name: "Factory (dup@example.com)", purpose: "现役", cycle: "月付", costRaw: "$20", nextDueDate: "2027-03-01", method: "手动续费", risk: "P1", notes: "副本2" }),
    ];
    const allSources: QuotaSource[] = [
      {
        id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 90, readAt: "2027-01-01T10:00:00.000Z", stale: false, pools: [],
        accounts: [
          { id: "main@example.com", label: "main@example.com", available: true, state: "ready", readAt: "2027-01-01T10:00:00.000Z", nextResetAt: "2027-01-02T17:00:00.000Z", windows: [{ id: "5h", label: "5h", remainingPct: 90, resetsAt: "2027-01-02T17:00:00.000Z", resetText: "5h后重置" }] },
          { id: "free@example.com", label: "free@example.com", available: true, state: "ready", readAt: "2027-01-02T11:55:00.000Z", windows: [{ id: "5h", label: "5h", remainingPct: 100, resetsAt: "2027-01-02T18:00:00.000Z" }] },
        ],
      },
      {
        id: "cursor", name: "Cursor", kind: "lenny", health: "ok", remainingPct: 80, readAt: "2027-01-02T11:50:00.000Z", stale: false, pools: [],
        accounts: [{ id: "solo@example.com", label: "solo@example.com", available: true, state: "ready", readAt: "2027-01-02T11:50:00.000Z", windows: [{ id: "monthly", label: "Monthly", remainingPct: 80, resetsAt: "2027-01-29T00:00:00.000Z" }] }],
      },
      {
        id: "factory", name: "Factory", kind: "lenny", health: "ok", remainingPct: 100, readAt: "2027-01-02T11:50:00.000Z", stale: false, pools: [],
        accounts: [{ id: "dup@example.com", label: "dup@example.com", available: true, state: "ready", readAt: "2027-01-02T11:50:00.000Z", windows: [] }],
      },
    ];

    const summaries = buildRealtimeSourceSummaries({ allSources, routingCooldownBySource: new Map(), renewalItems, nowMs });
    const codex = summaries.find((s) => s.source === "codex")!;
    expect(codex).toMatchObject({ stale: true, staleOver24h: true, staleLabel: "采样超24h已过期", availableAccounts: 2, subscriptionExpiresAt: "2027-01-12", quotaResetsAt: "2027-01-02T17:00:00.000Z", quotaSampledAt: "2027-01-01T10:00:00.000Z" });
    expect(codex.accounts?.[0]).toMatchObject({ accountId: "main@example.com", available: true, subscriptionExpiresAt: "2027-01-12", subscriptionExpiryStatus: "known", staleOver24h: true, staleLabel: "采样超24h已过期" });
    expect(codex.accounts?.[1]).toMatchObject({ accountId: "free@example.com", subscriptionExpiresAt: null, subscriptionExpiryStatus: "unknown", staleOver24h: false });

    expect(summaries.find((s) => s.source === "cursor")).toMatchObject({ subscriptionExpiresAt: "2027-09-29", quotaResetsAt: "2027-01-29T00:00:00.000Z", staleOver24h: false });
    expect(summaries.find((s) => s.source === "factory")).toMatchObject({ subscriptionExpiresAt: null, subscriptionExpiryStatus: "ambiguous" });
    expect(matchGatewayAccountsToRenewals([{ provider: "claude-team", accountId: "org@example.com" }], renewalItems).get("claude-team/org@example.com"))
      .toEqual({ subscriptionExpiresAt: null, subscriptionExpiryStatus: "unknown", renewalName: null });

    // N2: never borrow sibling/channel sampledAt when account lacks readAt, and never display first-failure time as sampledAt
    const n2Dir = makeTempDir("syn-w1-3b-n2-");
    const qc = new QuotaCache(n2Dir);
    qc.update([{ provider: "codex", accountId: "never-ok@example.com", readAt: "2027-01-02T11:59:00.000Z", windows: [], lastAttemptAt: "2027-01-02T11:59:00.000Z", lastErrorCode: "timeout", lastError: "timeout" }]);
    const storedFail = qc.read().entries.find((e) => e.accountId === "never-ok@example.com");
    expect(storedFail?.sampledAt).toBeUndefined();
    expect(quotaEntrySampledAt(storedFail)).toBeUndefined();
    const n2Summaries = buildRealtimeSourceSummaries({
      allSources: [{
        id: "codex", name: "Codex", kind: "agent", health: "ok", remainingPct: 80, readAt: "2027-01-02T11:55:00.000Z", stale: false, pools: [],
        accounts: [
          { id: "ok@example.com", label: "ok@example.com", available: true, state: "ready", readAt: "2027-01-02T11:55:00.000Z", windows: [{ id: "5h", label: "5h", remainingPct: 80 }] },
          { id: "missing-ts@example.com", label: "missing-ts@example.com", available: true, state: "ready", windows: [] },
          { id: "first-fail@example.com", label: "first-fail@example.com", available: false, state: "unknown", readAt: "2027-01-02T11:59:00.000Z", lastErrorCode: "timeout", windows: [] },
        ],
      }],
      routingCooldownBySource: new Map(), renewalItems: [], nowMs,
    });
    expect(n2Summaries[0]?.sampledAt).toBe("2027-01-02T11:55:00.000Z");
    expect(n2Summaries[0]?.accounts?.find((a) => a.accountId === "ok@example.com")?.sampledAt).toBe("2027-01-02T11:55:00.000Z");
    expect(n2Summaries[0]?.accounts?.find((a) => a.accountId === "missing-ts@example.com")?.sampledAt).toBeUndefined();
    expect(n2Summaries[0]?.accounts?.find((a) => a.accountId === "first-fail@example.com")?.sampledAt).toBeUndefined();
  });
});

describe("W1-3B Spec 4: Ops GPU card g4-call lease parsing & read-only single-line display", () => {
  it("parses g4-call status leases, held flag, and last completed event time with pure read-only display", async () => {
    const dir = makeTempDir("syn-w1-3b-ops-");
    const bin = path.join(dir, "g4-call");
    fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const statusJson = JSON.stringify({
      version: "3.0.0", balance: 1800, account_rate: 9.5,
      pools: {
        "t4-light": { name: "t4-light", gpu: "T4", status: "ready", active_workers: 1, running: {}, queued: [], queue_length: 0, held: true, leases: [{ owner: "ai-ecom", acquired_at: "2027-01-01T20:37:27Z", expires_at: "2027-01-01T21:37:27Z" }] },
        "video-a100": {
          name: "video-a100", gpu: "A100", status: "ready", active_workers: 1, running: { "job-40": 1 }, queued: [], queue_length: 0, held: true,
          leases: [
            { owner: "personal-ip", acquired_at: "2027-01-01T13:57:03Z", expires_at: "2027-01-01T23:52:23Z" },
            { owner: "ai-ecom", acquired_at: "2027-01-01T18:24:26Z", expires_at: "2027-01-01T21:24:26Z" },
          ],
        },
      },
      events: [
        { time: "2027-01-01T20:25:59Z", pool: "video-a100", kind: "completed", message: "job-37" },
        { time: "2027-01-01T20:30:00Z", pool: "video-a100", kind: "completed", message: "job-39" },
      ],
    });
    const invokedArgs: string[][] = [];
    const result = await getComputeStatus({
      dataDir: dir, g4BinPaths: [bin],
      detailedRunner: async (_cmd, args) => {
        invokedArgs.push(args);
        if (args[0] === "status") return { ok: true, code: 0, stdout: statusJson, stderr: "" };
        if (args[0] === "accounts") return { ok: true, code: 0, stdout: "[]", stderr: "" };
        if (args[0] === "instances") {
          return { ok: true, code: 0, stdout: JSON.stringify({ instances: [{ endpoint: "gpu-a100-1", account: "ultra-2", pool: "video-a100", gpu_display: "A100 40GB", status: "ready", managed: true, last_active_at: "2027-01-01T20:30:00Z" }], unmanaged_count: 0 }), stderr: "" };
        }
        return { ok: true, code: 0, stdout: "{}", stderr: "" };
      },
    });
    // Strictly read-only commands invoked (never release/stop/destroy)
    expect(invokedArgs.every((a) => ["status", "accounts", "instances"].includes(a[0]))).toBe(true);

    const t4 = result.g4.pools.find((p) => p.id === "t4-light")!;
    expect(t4).toMatchObject({ held: true, activeJobs: 0, queuedJobs: 0 });
    expect(t4.lastCompletedAt).toBeUndefined();
    expect(t4.leases).toEqual([{ owner: "ai-ecom", acquiredAt: "2027-01-01T20:37:27Z", expiresAt: "2027-01-01T21:37:27Z" }]);
    const t4Line = formatPoolLeaseLine(t4);
    expect(t4Line.heldIdle).toBe(true);
    expect(t4Line.text).toMatch(/当前占用项目 ai-ecom.*上一单完成 未知.*仍占用/);

    const a100 = result.g4.pools.find((p) => p.id === "video-a100")!;
    expect(a100.lastCompletedAt).toBe("2027-01-01T20:30:00Z");
    const a100Line = formatPoolLeaseLine(a100);
    expect(a100Line.heldIdle).toBe(false);
    expect(a100Line.text).toMatch(/当前占用项目 personal-ip、ai-ecom.*队列 0 \/ 运行 1/);

    const missingPoolLine = formatPoolLeaseLine({ id: "unknown-pool", name: "unknown-pool", status: "off", vramTotalGb: null, vramUsedGb: null });
    expect(missingPoolLine.heldIdle).toBe(false);
    expect(missingPoolLine.text).toMatch(/当前占用项目 未知.*上一单完成 未知.*队列未知/);

    // N3: null/undefined queue or running shows "未知" (never 0); held=true with empty leases shows "仍占用（租约明细待同步）" (never "0 份租约")
    const partialUnknown = formatPoolLeaseLine({ id: "p-unk", name: "p-unk", status: "ready", activeJobs: null, queuedJobs: 0, held: true, leases: [{ owner: "ai-ecom" }], vramTotalGb: null, vramUsedGb: null });
    expect(partialUnknown.heldIdle).toBe(false);
    expect(partialUnknown.text).toContain("队列 0 / 运行 未知");
    const heldEmptyLeases = formatPoolLeaseLine({ id: "p-held-empty", name: "p-held-empty", status: "ready", activeJobs: 0, queuedJobs: 0, held: true, leases: [], vramTotalGb: null, vramUsedGb: null });
    expect(heldEmptyLeases.heldIdle).toBe(true);
    expect(heldEmptyLeases.text).toContain("仍占用（租约明细待同步）");
    expect(heldEmptyLeases.text).not.toContain("0 份租约");
  });
});
