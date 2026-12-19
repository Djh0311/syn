import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { AccountVault, InvalidGrantError } from "../src/account-gateway/accountVault";
import { agyUsage, NativeAdapters } from "../src/account-gateway/nativeAdapters";
import { PluginHost } from "../src/account-gateway/pluginHost";
import { PluginRefreshScheduler } from "../src/account-gateway/pluginRefreshScheduler";
import { QuotaCache } from "../src/account-gateway/quotaCache";
import { startGateway } from "../src/account-gateway/server";
import { applyBundle, checkedBundle, exportBundle, mcpService } from "../src/account-gateway/syncBundle";
import { McpHub } from "../src/account-gateway/mcpHub";
import { readSelector, updateSelector } from "../src/infra/gateway/selector";
import { createOAuthRelayManager } from "../src/main/oauthRelay";
import { formatProxyTransportError } from "../src/main/proxyTimeout";
import { releaseIdleAcrossNodes } from "../src/main/trayTicker";
import { ErrorEnvelope, sanitizePublicErrorEnvelope } from "../src/shared/errorEnvelope";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";

const execFileAsync = promisify(execFile);

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function gatewayPaths(dataDir: string) {
  return {
    dataDir,
    stateDir: path.join(dataDir, "account-gateway"),
    configHome: dataDir,
    lennyHome: dataDir,
  };
}

function makeJwt(expSec: number): string {
  return (
    Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url") +
    "." +
    Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url") +
    ".sig"
  );
}

beforeEach(() => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.2.7.1 gateway, desktop proxy, OAuth relay, and CLI fixes", () => {
  it("F-049: recognizes Codex refresh_token_reused/expired/invalidated as InvalidGrantError, retries collect on 401, and maps secondary_window", async () => {
    const dir = makeTempDir("syn-v0271-codex-");
    const paths = gatewayPaths(dir);
    const vault = new AccountVault(paths);
    setAccountRenewalOwner(dir, { provider: "codex", accountId: "codex-u@example.test", owner: "syn-gateway" });

    for (const errPayload of [
      { status: 400, body: JSON.stringify({ error: { code: "refresh_token_reused", message: "Refresh token already used" } }) },
      { status: 401, body: JSON.stringify({ error: { code: "refresh_token_expired" } }) },
      { status: 400, body: "refresh_token_invalidated" },
    ]) {
      vault.upsert({ provider: "codex", accountId: "codex-u@example.test" }, { refresh: "ref-old", access: "acc-old", expires: 1 });
      const adapters = new NativeAdapters(vault, {
        lennyHome: dir,
        env: { SYN_CODEX_OAUTH_URL: "http://mock.invalid/oauth/token" },
        fetch: async () => new Response(errPayload.body, { status: errPayload.status, headers: { "content-type": "application/json" } }),
      });
      await expect(adapters.renew("codex", "codex-u@example.test", Infinity)).rejects.toBeInstanceOf(InvalidGrantError);
    }

    // collect() retries once on 401 after refreshing token
    const freshJwt = makeJwt(Math.floor(Date.now() / 1000) + 3600);
    let usageCalls = 0;
    let renewCalls = 0;
    vault.upsert(
      { provider: "codex", accountId: "codex-u@example.test" },
      {
        access: makeJwt(Math.floor(Date.now() / 1000) + 1800),
        refresh: "ref-valid",
        expires: Date.now() + 1_800_000,
        chatgptAccountId: "acct-org-1",
      },
    );
    const adaptersWithRetry = new NativeAdapters(vault, {
      lennyHome: dir,
      env: {
        SYN_CODEX_OAUTH_URL: "http://mock.invalid/oauth/token",
        SYN_CODEX_USAGE_URL: "http://mock.invalid/wham/usage",
      },
      fetch: async (url, init) => {
        if (String(url).includes("/oauth/token")) {
          renewCalls++;
          return Response.json({ access_token: freshJwt, refresh_token: "ref-rotated", expires_in: 3600 });
        }
        usageCalls++;
        const auth = new Headers(init?.headers).get("Authorization");
        if (usageCalls === 1) {
          expect(auth).not.toBe(`Bearer ${freshJwt}`);
          return new Response(JSON.stringify({ error: { code: "token_expired" } }), { status: 401 });
        }
        expect(auth).toBe(`Bearer ${freshJwt}`);
        return Response.json({
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 20, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 40, limit_window_seconds: 604800 },
          },
        });
      },
    });
    const collected = await adaptersWithRetry.collect("codex", "codex-u@example.test");
    expect(renewCalls).toBe(1);
    expect(usageCalls).toBe(2);
    expect(collected.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "5 hours", remainingPct: 80 }),
        expect.objectContaining({ name: "7 days", remainingPct: 60 }),
      ]),
    );

    // agyUsage secondary_window without explicit seconds maps to "7 days", never mislabeled as "5 hours"
    const agy = agyUsage({
      models: {
        "gemini-pro": {
          quotaInfo: {
            windows: {
              primary_window: { remainingFraction: 0.7 },
              secondary_window: { remainingFraction: 0.5 },
            },
          },
        },
      },
    });
    expect(agy.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pool: "Gemini", name: "5 hours", remainingPct: 70 }),
        expect.objectContaining({ pool: "Gemini", name: "7 days", remainingPct: 50 }),
      ]),
    );
  });

  it("F-049: background native.renew marks needsReauth on refresh_token_reused and logs structured error codes", async () => {
    const dir = makeTempDir("syn-v0271-bg-reauth-");
    const paths = gatewayPaths(dir);
    const vault = new AccountVault(paths);
    const accountId = "reused-codex@example.test";
    vault.upsert(
      { provider: "codex", accountId, on: true },
      { access: "expired-acc", refresh: "reused-refresh", expires: 1, chatgptAccountId: "org-1" },
    );
    setAccountRenewalOwner(dir, { provider: "codex", accountId, owner: "syn-gateway" });

    const priorReadAt = "2026-12-06T00:00:00.000Z";
    const cache = new QuotaCache(paths.stateDir);
    cache.update([
      {
        provider: "codex",
        accountId,
        readAt: priorReadAt,
        plan: "plus",
        windows: [{ name: "5 hours", remainingPct: 66 }],
      },
    ]);

    const logs: string[] = [];
    const gw = await startGateway({
      ...paths,
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      refreshMs: 50,
      nativeEnv: {
        ...process.env,
        SYN_CODEX_OAUTH_URL: "http://mock.invalid/oauth/token",
        SYN_CODEX_USAGE_URL: "http://mock.invalid/wham/usage",
      },
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "refresh_token_reused" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      onLog: (_lvl, msg) => logs.push(msg),
    });
    try {
      await vi.waitFor(
        () => {
          const entry = cache.read().entries.find((e) => e.accountId === accountId);
          expect(entry?.needsReauth).toBe(true);
        },
        { timeout: 5_000 },
      );
      const entry = cache.read().entries.find((e) => e.accountId === accountId)!;
      expect(entry.authState).toBe("expired");
      expect(entry.lastErrorCode).toBe("auth_expired");
      expect(entry.lastAttemptAt).toBeTruthy();
      expect(entry.readAt).toBe(priorReadAt);
      expect(entry.windows).toEqual([{ name: "5 hours", remainingPct: 66 }]);
      expect(logs.some((m) => m.includes("native_refresh_failed") && m.includes("refresh_token_reused"))).toBe(true);
    } finally {
      await gw.close();
    }
  });

  it("F-047: quotaCache preserves old windows when error entry carries plan, and pluginRefreshScheduler truncates lastError & persists keepalive cooldown", async () => {
    const dir = makeTempDir("syn-v0271-f047-");
    const paths = gatewayPaths(dir);
    const cache = new QuotaCache(paths.stateDir);
    const priorReadAt = "2026-12-06T01:00:00.000Z";
    cache.update([
      {
        provider: "cursor",
        accountId: "cur@example.test",
        readAt: priorReadAt,
        plan: "pro",
        windows: [{ name: "Usage", remainingPct: 82 }],
      },
    ]);

    const errAttempt = new Date().toISOString();
    cache.update([
      {
        provider: "cursor",
        accountId: "cur@example.test",
        readAt: errAttempt,
        lastAttemptAt: errAttempt,
        plan: "pro-plus",
        windows: [],
        lastErrorCode: "upstream_error",
        lastError: "HTTP 401",
      },
    ]);
    const preserved = cache.read().entries.find((e) => e.accountId === "cur@example.test")!;
    expect(preserved.readAt).toBe(priorReadAt);
    expect(preserved.windows).toEqual([{ name: "Usage", remainingPct: 82 }]);
    expect(preserved.plan).toBe("pro-plus");
    expect(preserved.lastAttemptAt).toBe(errAttempt);
    expect(preserved.lastError).toBe("HTTP 401");

    // PluginRefreshScheduler: ultra-long secret error doesn't crash batch write; keepalive cooldown persists across restart
    const engine = new AccountsEngine(paths);
    engine.vault.upsert({ provider: "warp", accountId: "warp-long@example.test", on: true }, { access: "w-acc-secret-123" });
    engine.vault.upsert({ provider: "factory", accountId: "fac-ok@example.test", on: true }, { access: "f-acc" });
    setAccountRenewalOwner(dir, { provider: "warp", accountId: "warp-long@example.test", owner: "syn-gateway" });
    setAccountRenewalOwner(dir, { provider: "factory", accountId: "fac-ok@example.test", owner: "syn-gateway" });

    let warpCalls = 0;
    let factoryCalls = 0;
    const plugins = new PluginHost(paths.configHome, {
      isolate: false,
      plugins: {
        warp: () => ({
          auth: {
            async usage() {
              warpCalls++;
              throw new Error("sk-proj-secret1234567890123456789012345678 " + "x".repeat(600));
            },
          },
        }),
        factory: () => ({
          auth: {
            async usage() {
              factoryCalls++;
              return { windows: [{ name: "Standard", remainingPct: 91 }] };
            },
          },
        }),
      },
      getAuth: async (s, c) => ({ ...(engine.vault.getAuth(s, c?.accountId ?? "") ?? {}), accountId: c?.accountId }),
      setAuth: async () => {},
    });
    fs.mkdirSync(path.join(paths.configHome, "plugins", "opencode-warp-oz"), { recursive: true });
    fs.writeFileSync(path.join(paths.configHome, "plugins", "opencode-warp-oz", "index.mjs"), "export default () => ({});");
    fs.mkdirSync(path.join(paths.configHome, "plugins", "opencode-factory-pools"), { recursive: true });
    fs.writeFileSync(path.join(paths.configHome, "plugins", "opencode-factory-pools", "index.mjs"), "export default () => ({});");

    let nowMs = 1_700_000_000_000;
    const scheduler1 = new PluginRefreshScheduler({
      engine,
      plugins,
      writeQuota: (groups) => cache.update(groups.flat()),
      now: () => nowMs,
    });
    await scheduler1.runCycle();
    expect(warpCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    const warpAfter = cache.read().entries.find((e) => e.accountId === "warp-long@example.test");
    expect(warpAfter?.lastError).toBeTruthy();
    expect(warpAfter!.lastError!.length).toBeLessThanOrEqual(300);
    expect(warpAfter!.lastError).not.toContain("sk-proj-");

    // Restart scheduler within 4h cooldown -> factory was kept alive and must not re-fire
    nowMs += 60_000;
    const scheduler2 = new PluginRefreshScheduler({
      engine,
      plugins,
      writeQuota: (groups) => cache.update(groups.flat()),
      now: () => nowMs,
    });
    await scheduler2.runCycle();
    expect(factoryCalls).toBe(1);
    await plugins.close();
  });

  it("F-042/F-031/F-068/F-024/F-009: shares runtime router, protects syncBundle excluded & resident providers, passes HOME to worker, cleans locks, and locks deletion", async () => {
    const dir = makeTempDir("syn-v0271-gw-");
    const paths = gatewayPaths(dir);

    // 1. Startup lock cleanup includes state.json.lock, groups.json.lock, selector-overrides.json.lock
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.mkdirSync(path.join(dir, "modules/account-gateway"), { recursive: true });
    for (const rel of ["state.json.lock", "groups.json.lock", "plugin-keepalive-state.json.lock"]) {
      fs.writeFileSync(path.join(paths.stateDir, rel), "999999");
    }
    fs.writeFileSync(path.join(dir, "modules/account-gateway/selector-overrides.json.lock"), "999999");
    const lockGw = await startGateway({ ...paths, host: "127.0.0.1", port: 0, mcpPort: 0, refreshMs: 0, onLog() {} });
    await lockGw.close();
    expect(fs.existsSync(path.join(paths.stateDir, "state.json.lock"))).toBe(false);
    expect(fs.existsSync(path.join(paths.stateDir, "groups.json.lock"))).toBe(false);
    expect(fs.existsSync(path.join(paths.stateDir, "plugin-keepalive-state.json.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "modules/account-gateway/selector-overrides.json.lock"))).toBe(false);

    // 2. AccountsEngine shares runtime router latency memory for fast-strategy snapshot forecast
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    const engine = new AccountsEngine(paths);
    engine.vault.upsert({ provider: "codex", accountId: "a@example.test", on: true }, { access: "acc-a" });
    engine.vault.upsert({ provider: "codex", accountId: "b@example.test", on: true }, { access: "acc-b" });
    engine.quotaCache.update([
      { provider: "codex", accountId: "a@example.test", readAt: new Date().toISOString(), windows: [{ name: "5 hours", remainingPct: 80 }] },
      { provider: "codex", accountId: "b@example.test", readAt: new Date().toISOString(), windows: [{ name: "5 hours", remainingPct: 80 }] },
    ]);
    updateSelector(dir, (s) => {
      s.strategy = { codex: "drain" };
    });
    engine.router.selected("codex", "codex", "off", {}, 25, "b@example.test");
    expect(engine.explain().routing.codex.nextPools?.[0]?.user).toBe("b@example.test");

    // 3. syncBundle keeps query-param MCP URL, preserves target selector.excluded, and skips Cursor/Warp
    const srcDir = makeTempDir("syn-v0271-src-");
    const dstDir = makeTempDir("syn-v0271-dst-");
    const srcEngine = new AccountsEngine(gatewayPaths(srcDir));
    const dstEngine = new AccountsEngine(gatewayPaths(dstDir));
    const srcHub = new McpHub(srcDir, undefined, undefined, undefined, () => {}, { stateDir: gatewayPaths(srcDir).stateDir });
    const dstHub = new McpHub(dstDir, undefined, undefined, undefined, () => {}, { stateDir: gatewayPaths(dstDir).stateDir });
    try {
      srcEngine.vault.upsert({ provider: "factory", accountId: "fac@example.test", alias: "SrcFac", on: true }, { access: "a1" });
      srcEngine.vault.upsert({ provider: "cursor", accountId: "cur@example.test", alias: "SrcCur", on: true }, { access: "a2" });
      srcEngine.vault.upsert({ provider: "warp", accountId: "wrp@example.test", alias: "SrcWrp", on: true }, { access: "a3" });
      dstEngine.vault.upsert({ provider: "factory", accountId: "fac@example.test", alias: "DstFac", on: true }, { access: "b1" });
      dstEngine.vault.upsert({ provider: "cursor", accountId: "cur@example.test", alias: "DstCur", on: true }, { access: "b2" });
      dstEngine.vault.upsert({ provider: "warp", accountId: "wrp@example.test", alias: "DstWrp", on: true }, { access: "b3" });

      updateSelector(dstDir, (s) => {
        s.excluded.factory = ["fac@example.test"];
        s.order.cursor = ["cur@example.test"];
        s.excluded.warp = ["wrp@example.test"];
      });
      srcHub.upsertService({ id: "q-mcp", transport: "http", url: "https://mcp.example.test/sse?workspace=ws123", enabled: true });

      const bundle = exportBundle(srcEngine, srcHub);
      expect(bundle.schemaVersion).toBe(2);
      if (bundle.schemaVersion !== 2) throw new Error("Expected v2");
      expect(bundle.mcpServices[0]).toMatchObject({ id: "q-mcp", url: "https://mcp.example.test/sse" });
      expect(bundle.accountRoster.some((r) => r.provider === "cursor" || r.provider === "warp")).toBe(false);
      // Allow benign query-param MCP URLs in syncBundle.mcpService and ordinary non-secret text outside forbidden query params
      expect(
        mcpService.safeParse({
          id: "q-mcp",
          enabled: true,
          transport: "http",
          url: "https://mcp.example.test/sse?workspace=ws123",
        }).success,
      ).toBe(true);
      expect(
        mcpService.safeParse({
          id: "q-mcp",
          enabled: true,
          transport: "http",
          url: "https://mcp.example.test/sse?token=secret",
        }).success,
      ).toBe(false);
      expect(() =>
        checkedBundle({
          ...bundle,
          groups: [{ id: "g1", members: ["factory/fac@example.test"], routing: "order" }],
        }),
      ).not.toThrow();

      applyBundle(dstEngine, bundle, dstHub);
      const dstSelector = readSelector(dstDir);
      expect(dstSelector.excluded.factory).toEqual(["fac@example.test"]);
      expect(dstSelector.order.cursor).toEqual(["cur@example.test"]);
      expect(dstSelector.excluded.warp).toEqual(["wrp@example.test"]);
      expect(dstEngine.vault.list().find((a) => a.provider === "cursor")?.alias).toBe("DstCur");
      expect(dstEngine.vault.list().find((a) => a.provider === "warp")?.alias).toBe("DstWrp");
    } finally {
      srcHub.close();
      dstHub.close();
    }

    // 4. PluginHost passes HOME to isolated child worker
    const isoDir = makeTempDir("syn-v0271-home-");
    const cursorPluginDir = path.join(isoDir, "plugins/node_modules/@magpie-community/opencode-cursor-auth");
    fs.mkdirSync(cursorPluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(cursorPluginDir, "index.mjs"),
      `export default async function () {
        return { provider: { async models() { return { hasHome: typeof process.env.HOME === "string" && process.env.HOME.length > 0 }; } } };
      }`,
    );
    const isoHost = new PluginHost(isoDir, { isolate: true, onLog() {} });
    try {
      const res = (await isoHost.models("cursor")) as { hasHome?: boolean };
      expect(res.hasHome).toBe(true);
    } finally {
      await isoHost.close();
    }

    // 5. Account deletion holds operation lock, defers quotaCache & AGY disk cleanup until HTTP redeem succeeds, and blocks concurrent replay
    const delDir = makeTempDir("syn-v0271-del-");
    const delPaths = gatewayPaths(delDir);
    const agyHomes = path.join(delDir, "agy-homes");
    const delVault = new AccountVault(delPaths);
    const agyEmail = "del-agy@example.test";
    delVault.upsert({ provider: "antigravity", accountId: agyEmail, on: true }, { access: "agy-acc", refresh: "agy-ref", expires: Date.now() + 3_600_000 });
    setAccountRenewalOwner(delDir, { provider: "antigravity", accountId: agyEmail, owner: "syn-gateway" });
    const delCache = new QuotaCache(delPaths.stateDir);
    delCache.update([{ provider: "antigravity", accountId: agyEmail, readAt: new Date().toISOString(), windows: [{ pool: "Gemini", name: "5 hours", remainingPct: 77 }] }]);

    let allowRedeem = false;
    let notifyRedeemEntered: (() => void) | undefined;
    let redeemBarrier: Promise<void> = Promise.resolve();
    let releaseSlowRedeem: (() => void) | undefined;
    const mockKernel = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { ticketId?: string; verifyOnly?: boolean };
      if (!body.verifyOnly) {
        notifyRedeemEntered?.();
        await redeemBarrier;
      }
      if (!allowRedeem && !body.verifyOnly) {
        res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "redeem_failed" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ ok: true, ticketId: body.ticketId ?? "t", redeemedAt: new Date().toISOString(), verified: body.verifyOnly }),
      );
    });
    await new Promise<void>((resolve) => mockKernel.listen(0, "127.0.0.1", () => resolve()));
    const kernelPort = (mockKernel.address() as { port: number }).port;
    const delGw = await startGateway({
      ...delPaths,
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      kernelBaseUrl: `http://127.0.0.1:${kernelPort}`,
      kernelAuthToken: "tok",
      nativeEnv: {
        ...process.env,
        AGY_HOMES_DIR: agyHomes,
        SYN_AGY_OAUTH_CLIENT_ID: "test-agy-cid",
        SYN_AGY_OAUTH_CLIENT_SECRET: "test-agy-csec",
      },
      onLog() {},
    });
    try {
      const gwUrl = `http://127.0.0.1:${delGw.port}`;
      const prepRes = await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: agyEmail }),
      });
      expect(prepRes.status).toBe(200);
      const prep = (await prepRes.json()) as { homeDir: string };
      const tokenFile = path.join(prep.homeDir, "antigravity-cli", "antigravity-oauth-token");
      expect(fs.existsSync(tokenFile)).toBe(true);

      const status = (await (await fetch(`${gwUrl}/status`)).json()) as { storageId: string };
      const ticketId = randomUUID();
      const delPayload = {
        ticketId,
        input: { agent: "antigravity", email: agyEmail },
        target: `${gwUrl} · storageId=${status.storageId}`,
      };

      // Failed final redeem -> quotaCache AND AGY token file are NOT lost!
      const failRes = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent(agyEmail)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "X-Syn-Storage-Id": status.storageId },
        body: JSON.stringify(delPayload),
      });
      expect(failRes.status).toBe(409);
      expect(delCache.read().entries.some((e) => e.accountId === agyEmail)).toBe(true);
      expect(fs.existsSync(tokenFile)).toBe(true);

      // Concurrent replay during in-flight redeem -> second request fails 409 without restoring selector; after success, cache & disk are cleaned
      allowRedeem = true;
      redeemBarrier = new Promise<void>((resolve) => {
        releaseSlowRedeem = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        notifyRedeemEntered = resolve;
      });
      const firstReq = fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent(agyEmail)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "X-Syn-Storage-Id": status.storageId },
        body: JSON.stringify(delPayload),
      });
      await entered;
      const concurrentReplay = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent(agyEmail)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "X-Syn-Storage-Id": status.storageId },
        body: JSON.stringify(delPayload),
      });
      expect(concurrentReplay.status).toBe(409);
      releaseSlowRedeem?.();
      const okRes = await firstReq;
      expect(okRes.status).toBe(200);
      expect(delCache.read().entries.some((e) => e.accountId === agyEmail)).toBe(false);
      expect(fs.existsSync(tokenFile)).toBe(false);

      // Replay after deletion -> 404, selector stays clean
      const replayRes = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent(agyEmail)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "X-Syn-Storage-Id": status.storageId },
        body: JSON.stringify(delPayload),
      });
      expect(replayRes.status).toBe(404);
      expect(readSelector(delDir).excluded.antigravity ?? []).not.toContain(agyEmail);
    } finally {
      await delGw.close();
      await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
    }
  });

  it("F-076/F-029/F-058: proxyTimeout emits strict ErrorEnvelope, oauthRelay rejects pre-bind & concurrent callbacks and defaults Codex localhost/1455, tray releases all nodes", async () => {
    // 1. proxyTimeout strict ErrorEnvelope (504 timeout & 502 EHOSTUNREACH)
    const res504 = formatProxyTransportError(new DOMException("timed out", "TimeoutError"), false) as { status: number; bodyText: string };
    expect(res504.status).toBe(504);
    const body504 = JSON.parse(res504.bodyText) as { errorEnvelope: unknown };
    expect(ErrorEnvelope.parse(body504.errorEnvelope)).toMatchObject({
      category: "timeout",
      source: "desktop_proxy",
      action: "retry",
      status: 504,
      code: "gateway_timeout",
    });
    expect(sanitizePublicErrorEnvelope(body504.errorEnvelope)).toMatchObject({
      category: "timeout",
      source: "desktop_proxy",
      action: "retry",
    });

    const res502 = formatProxyTransportError(Object.assign(new Error("connect EHOSTUNREACH"), { cause: { code: "EHOSTUNREACH" } }), false) as {
      status: number;
      bodyText: string;
    };
    expect(res502.status).toBe(502);
    const body502 = JSON.parse(res502.bodyText) as { errorEnvelope: unknown };
    expect(ErrorEnvelope.parse(body502.errorEnvelope)).toMatchObject({
      category: "network",
      source: "desktop_proxy",
      action: "retry",
      status: 502,
      code: "EHOSTUNREACH",
    });
    expect(sanitizePublicErrorEnvelope(body502.errorEnvelope)).toMatchObject({
      category: "network",
      source: "desktop_proxy",
      action: "retry",
    });

    // 2. oauthRelay: pre-bind callback rejected (409), concurrent callback blocked (409), Codex localhost + preferredPort 1455
    let upstreamHits = 0;
    let releaseUpstream!: () => void;
    const upstreamBarrier = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    let notifyUpstreamStarted!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => {
      notifyUpstreamStarted = resolve;
    });
    const upstream = http.createServer(async (req, res) => {
      upstreamHits++;
      notifyUpstreamStarted();
      await upstreamBarrier;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, url: req.url }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const mgr = createOAuthRelayManager();
    try {
      const nodeBaseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
      const codexRelay = await mgr.start({
        kind: "account",
        provider: "codex",
        nodeBaseUrl,
        completePath: "/api/accounts/login/pending/complete",
      });
      expect(codexRelay.callbackUrl).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
      const localUrl = codexRelay.callbackUrl.replace("localhost", "127.0.0.1");

      // Pre-bind arrival must be rejected with 409 and must not close relay or hit upstream
      const preBindRes = await fetch(`${localUrl}?code=early&state=s1`);
      expect(preBindRes.status).toBe(409);
      expect(upstreamHits).toBe(0);

      mgr.bind(codexRelay.relayId, {
        completePath: "/api/accounts/login/sess-1/complete",
        expectedState: "s1",
        relayToken: "rt-1",
      });

      const firstFlight = fetch(`${localUrl}?code=c1&state=s1`);
      await upstreamStarted;
      const concurrentRes = await fetch(`${localUrl}?code=c1&state=s1`);
      expect(concurrentRes.status).toBe(409);
      expect(upstreamHits).toBe(1);

      releaseUpstream();
      expect((await firstFlight).status).toBe(200);
      expect(await mgr.waitForResult(codexRelay.relayId)).toMatchObject({ ok: true, status: 200 });

      // 3. main.ts hostLabel is not forced to 127.0.0.1 for Codex
      const mainSrc = fs.readFileSync(path.resolve("src/main/main.ts"), "utf8");
      expect(mainSrc).not.toContain('hostLabel: input.hostLabel === "localhost" ? "localhost" : "127.0.0.1"');
    } finally {
      mgr.closeAll();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }

    // 4. releaseIdleAcrossNodes iterates all configured online nodes
    const released: string[] = [];
    const summary = await releaseIdleAcrossNodes(
      async () => [
        { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t1", isLocal: true },
        { nodeId: "mac", label: "Mac", baseUrl: "https://mac.example.ts.net", token: "t2", isLocal: false },
      ],
      async (node) => {
        released.push(node.nodeId);
      },
    );
    expect(released).toEqual(["local", "mac"]);
    expect(summary).toEqual({ totalNodes: 2, succeededNodes: 2, failedNodeIds: [] });
  });

  it("F-018: synCli blocks migrate reconcile, upgrade stage, and kb migrate-legacy-distill when kernel is online", async () => {
    const dir = makeTempDir("syn-v0271-cli-online-");
    const mockKernel = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, pid: process.pid }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => mockKernel.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockKernel.address() as { port: number }).port;
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ activeTokens: ["test-cli-tok"], revokedTokens: [] }));
    fs.writeFileSync(
      path.join(dir, "kernel-endpoint.json"),
      JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${port}` }),
    );
    fs.writeFileSync(path.join(dir, "kernel.lock"), JSON.stringify({ pid: process.pid }));

    try {
      const cases = [
        ["migrate", "reconcile", "--data-dir", dir],
        ["upgrade", "stage", "--version", "9.9.9", "--from", dir, "--data-dir", dir],
        ["kb", "migrate-legacy-distill", "--kb-dir", path.join(dir, "kb"), "--data-dir", dir],
      ];
      for (const args of cases) {
        const res = await execFileAsync(process.execPath, ["dist/main/syn.cjs", ...args], {
          encoding: "utf8",
          env: {
            HOME: dir,
            TMPDIR: dir,
            PATH: process.env.PATH,
            SYN_V2_PORT: String(port),
            SYN_V2_AUTH_TOKEN: "test-cli-tok",
            NODE_NO_WARNINGS: "1",
          },
          timeout: 15_000,
        }).then(
          () => ({ ok: true as const, out: "" }),
          (err: { stdout?: string; stderr?: string }) => ({ ok: false as const, out: `${err.stdout ?? ""}\n${err.stderr ?? ""}` }),
        );
        expect(res.ok).toBe(false);
        expect(res.out).toMatch(/内核正在运行/);
      }
    } finally {
      await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
    }
  });
});
