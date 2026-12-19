import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { AccountVault } from "../src/account-gateway/accountVault";
import { resolveOffersForChatRequest } from "../src/account-gateway/capabilityCatalog";
import { discoverLocalCliCredentials, importCredentialFiles } from "../src/account-gateway/cliDiscovery";
import { McpOAuthManager, safeMcpUrl } from "../src/account-gateway/mcpOAuth";
import { McpVault, withSyncLock } from "../src/account-gateway/mcpVault";
import { PluginHost } from "../src/account-gateway/pluginHost";
import { PluginRefreshScheduler } from "../src/account-gateway/pluginRefreshScheduler";
import { QuotaCache } from "../src/account-gateway/quotaCache";
import { candidateSlotKey } from "../src/account-gateway/router";
import { startGateway } from "../src/account-gateway/server";
import type { CapabilitySnapshot } from "../src/shared/protocol";
import { readRenewalOwnershipStatus, setAccountRenewalOwner } from "../src/shared/renewalOwnership";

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

describe("v0.2.7 S1-A account-gateway contracts", () => {
  it("F-095: removes /api/failover/* routes so they return HTTP 404", async () => {
    const dir = makeTempDir("syn-s1a-failover-");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_ID", "test-agy-client-id");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_SECRET", "test-agy-client-secret");
    vi.stubEnv("SYN_AGY_QUOTA_URL", "http://127.0.0.1:9/mock-agy-quota");
    const gw = await startGateway({
      ...gatewayPaths(dir),
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      onLog() {},
    });
    const url = `http://127.0.0.1:${gw.port}`;
    try {
      const getRes = await fetch(`${url}/api/failover/status`);
      expect(getRes.status).toBe(404);

      const postRes = await fetch(`${url}/api/failover/takeover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(postRes.status).toBe(404);
    } finally {
      await gw.close();
    }
  });

  it.each([
    ["private-only", "http://192.0.2.1:29371", []],
    ["loopback", "http://127.0.0.1:29371", ["http://127.0.0.1:29371"]],
    ["empty setting", "http://127.0.0.1:29372", ["http://127.0.0.1:29372"]],
    ["missing", undefined, []],
  ] as const)("checks deletion only with this installation's kernel (%s)", async (scenario, baseUrl, expected) => {
    const dir = makeTempDir("syn-037-confirm-");
    const paths = gatewayPaths(dir);
    const accountId = "delete-guard@example.test";
    const vault = new AccountVault(paths);
    vault.upsert({ provider: "antigravity", accountId, on: true }, { access: "isolated-sample" });
    if (baseUrl) {
      fs.writeFileSync(path.join(dir, "kernel-endpoint.json"), JSON.stringify({ pid: process.pid, baseUrl }), { mode: 0o600 });
    }
    const origins: string[] = [];
    const gw = await startGateway({
      ...paths, host: "127.0.0.1", port: 0, mcpPort: 0, refreshMs: 0,
      nativeEnv: { SYN_V2_DATA_DIR: dir, HOME: dir, ...(scenario === "empty setting" ? { SYN_KERNEL_URL: " ", SYN_V2_URL: "" } : {}) },
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/redeem-account-delete")) origins.push(url.origin);
        return Response.json({ error: "test refused" }, { status: 409 });
      },
    });
    try {
      const root = "http://127.0.0.1:" + gw.port;
      const { storageId } = await (await fetch(root + "/status")).json() as { storageId: string };
      const response = await fetch(root + "/api/accounts/antigravity/" + encodeURIComponent(accountId), {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-syn-storage-id": storageId },
        body: JSON.stringify({
          ticketId: randomUUID(), input: { agent: "antigravity", email: accountId },
          target: root + " · storageId=" + storageId,
        }),
      });
      expect(origins).toEqual(expected);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(expected.length ? "test refused" : "未删除账号");
      expect(vault.list().map(a => a.accountId)).toContain(accountId);
    } finally { await gw.close(); }
  });

  it("F-009/F-022: requires gavel ticket, redeems via kernel HTTP endpoint, cleans ownership, and rolls back on redeem failure", async () => {
    const dir = makeTempDir("syn-s1a-delete-");
    const redeemedCalls: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];
    let rejectRedeem = false;
    const mockKernel = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (req.url === "/api/gavel/internal/redeem-account-delete") {
        if (rejectRedeem) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "ticket rejected by kernel" }));
          return;
        }
        if (body.verifyOnly === true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              ticketId: body.ticketId,
              redeemedAt: new Date().toISOString(),
              verified: true,
            }),
          );
          return;
        }
        redeemedCalls.push({ path: req.url, auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            ticketId: body.ticketId,
            redeemedAt: new Date().toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockKernel.listen(0, "127.0.0.1", () => resolve()));
    const kernelPort = (mockKernel.address() as { port: number }).port;

    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_ID", "test-agy-client-id");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_SECRET", "test-agy-client-secret");
    vi.stubEnv("SYN_AGY_QUOTA_URL", "http://127.0.0.1:9/mock-agy-quota");
    const gw = await startGateway({
      ...gatewayPaths(dir),
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      onLog() {},
      kernelBaseUrl: `http://127.0.0.1:${kernelPort}`,
      kernelAuthToken: "kernel-internal-secret",
    });
    const gwUrl = `http://127.0.0.1:${gw.port}`;

    try {
      const credHome = makeTempDir("syn-s1a-cred-home-");
      vi.stubEnv("HOME", credHome);
      const agyCliDir = path.join(credHome, ".gemini", "antigravity-cli");
      fs.mkdirSync(agyCliDir, { recursive: true });
      const credFile = path.join(agyCliDir, "antigravity-oauth-token");
      fs.writeFileSync(
        credFile,
        JSON.stringify({
          access_token: "agy-acc-tok-delete",
          refresh_token: "1//agy-ref-tok-delete",
          email: "acct-del-1@example.com",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      );
      const importRes = await fetch(`${gwUrl}/api/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "antigravity", files: [credFile], accessOnly: false }),
      });
      expect(importRes.status).toBe(200);

      // Missing ticket -> 428 GAVEL_REQUIRED (never bypass)
      const noTicketRes = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent("acct-del-1@example.com")}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabledConfirmed: true }),
      });
      expect(noTicketRes.status).toBe(428);

      const statusRes = await fetch(`${gwUrl}/status`);
      const storageId = ((await statusRes.json()) as { storageId: string }).storageId;
      expect(storageId).toBeTruthy();
      const targetStr = `antigravity/acct-del-1@example.com · storageId=${storageId}`;

      // Seed active lease, quota cache, and AGY managed dir tokens (antigravity-oauth-token + acp_token.json)
      const leaseRes = await fetch(`${gwUrl}/api/leases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "antigravity",
          accountId: "acct-del-1@example.com",
          requester: "mf3-test",
          ttlSec: 120,
        }),
      });
      expect(leaseRes.status).toBe(201);
      const qCache = new QuotaCache(gatewayPaths(dir).stateDir);
      qCache.update([
        {
          provider: "antigravity",
          accountId: "acct-del-1@example.com",
          readAt: new Date().toISOString(),
          windows: [{ name: "default", remainingPct: 85 }],
        },
      ]);
      const prepHomeRes = await fetch(`${gwUrl}/api/native/agy/prepare-home`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "antigravity", accountId: "acct-del-1@example.com" }),
      });
      expect(prepHomeRes.status, await prepHomeRes.clone().text()).toBe(200);
      const preparedHome = ((await prepHomeRes.json()) as { homeDir: string }).homeDir;
      const managedCliToken = path.join(preparedHome, "antigravity-cli", "antigravity-oauth-token");
      const managedAcpToken = path.join(preparedHome, "antigravity-acp", "acp_token.json");
      expect(fs.existsSync(managedCliToken)).toBe(true);
      expect(fs.existsSync(managedAcpToken)).toBe(true);

      // Kernel pre-verify rejection (rejectRedeem=true) leaves account, active lease, quota cache, and AGY managed files intact!
      rejectRedeem = true;
      const failTicket = randomUUID();
      const failRedeemRes = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent("acct-del-1@example.com")}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-syn-storage-id": storageId },
        body: JSON.stringify({
          ticketId: failTicket,
          input: { agent: "antigravity", email: "acct-del-1@example.com" },
          target: targetStr,
        }),
      });
      expect(failRedeemRes.status, await failRedeemRes.clone().text()).toBe(409);
      const listAfterRollback = (await (await fetch(`${gwUrl}/api/accounts`)).json()) as {
        accounts: Array<{ provider: string; accountId: string }>;
      };
      expect(
        listAfterRollback.accounts.some(
          (a) => a.provider === "antigravity" && a.accountId === "acct-del-1@example.com",
        ),
      ).toBe(true);
      const leasesAfterReject = (await (await fetch(`${gwUrl}/api/leases`)).json()) as {
        leases: Array<{ accountId: string }>;
      };
      expect(leasesAfterReject.leases.some((l) => l.accountId === "acct-del-1@example.com")).toBe(true);
      expect(
        qCache.read().entries.some((e) => e.provider === "antigravity" && e.accountId === "acct-del-1@example.com"),
      ).toBe(true);
      expect(fs.existsSync(managedCliToken)).toBe(true);
      expect(fs.existsSync(managedAcpToken)).toBe(true);

      // Kernel redeem success deletes account, revokes leases, removes managed tokens, redeems via HTTP, cleans renewal-ownership.json, allows re-import
      rejectRedeem = false;
      const okTicket = randomUUID();
      const okDeleteRes = await fetch(`${gwUrl}/api/accounts/antigravity/${encodeURIComponent("acct-del-1@example.com")}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-syn-storage-id": storageId },
        body: JSON.stringify({
          ticketId: okTicket,
          input: { agent: "antigravity", email: "acct-del-1@example.com" },
          target: targetStr,
        }),
      });
      expect(okDeleteRes.status, await okDeleteRes.clone().text()).toBe(200);
      expect(redeemedCalls).toHaveLength(1);
      expect(redeemedCalls[0]?.auth).toBe("Bearer kernel-internal-secret");
      expect(redeemedCalls[0]?.body).toMatchObject({
        ticketId: okTicket,
        target: targetStr,
        verifyOnly: false,
      });
      expect(fs.existsSync(managedCliToken)).toBe(false);
      expect(fs.existsSync(managedAcpToken)).toBe(false);
      const leasesAfterDelete = (await (await fetch(`${gwUrl}/api/leases`)).json()) as {
        leases: Array<{ accountId: string }>;
      };
      expect(leasesAfterDelete.leases).toHaveLength(0);
      const ownershipAfterDelete = readRenewalOwnershipStatus(dir);
      expect(
        ownershipAfterDelete.policy?.accounts?.some(
          (a) => a.provider === "antigravity" && a.accountId === "acct-del-1@example.com",
        ),
      ).toBeFalsy();

      // Re-import works immediately after delete
      const reimportRes = await fetch(`${gwUrl}/api/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "antigravity", files: [credFile], accessOnly: false }),
      });
      expect(reimportRes.status).toBe(200);
    } finally {
      await gw.close();
      await new Promise<void>((resolve) => mockKernel.close(() => resolve()));
    }
  });

  it("F-024/F-028/F-031: reclaims dead PID locks, renews AGY expired nativeRefresh without 409, and protects target on/held in applyRoster", async () => {
    const dir = makeTempDir("syn-s1a-vault-");
    const paths = gatewayPaths(dir);
    fs.mkdirSync(paths.stateDir, { recursive: true });
    const lockFile = path.join(dir, "test.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, createdAt: 0 }));
    const lockedVal = withSyncLock(lockFile, () => "acquired-stale");
    expect(lockedVal).toBe("acquired-stale");

    // F-028: expired AGY token renews cleanly when owner=syn-gateway without 409 lock
    let renewCalls = 0;
    const vault = new AccountVault(
      { stateDir: paths.stateDir, dataDir: paths.dataDir },
      async (provider, accountId) => {
        renewCalls++;
        vault.upsert(
          {
            provider,
            accountId,
            alias: "agy-idle",
            on: true,
            held: false,
          },
          {
            type: "oauth",
            access: "agy-fresh-tok",
            refresh: "agy-refresh-tok",
            expires: Date.now() + 3600_000,
          },
        );
      },
    );
    setAccountRenewalOwner(paths.dataDir, { provider: "antigravity", accountId: "agy-idle@example.com", owner: "syn-gateway" });
    vault.upsert(
      {
        provider: "antigravity",
        accountId: "agy-idle@example.com",
        alias: "agy-idle",
        on: true,
        held: false,
      },
      {
        type: "oauth",
        access: "agy-stale-tok",
        refresh: "agy-refresh-tok",
        expires: Date.now() - 120_000,
      },
    );
    const leased = await vault.issueLease({
      provider: "antigravity",
      accountId: "agy-idle@example.com",
      requester: "test-suite",
    });
    expect(renewCalls).toBe(1);
    expect(leased.leaseId).toBeTruthy();

    // F-031: applyRoster must NOT overwrite local target machine's `on` or `held`
    vault.upsert(
      {
        provider: "codex",
        accountId: "sync-user@example.com",
        alias: "orig-alias",
        on: false,
        held: true,
        plan: "pro",
        subscriptionType: "pro",
      },
      { type: "oauth", access: "codex-sync-tok", refresh: "codex-sync-ref", expires: Date.now() + 3600_000 },
    );
    vault.applyRoster(
      [
        {
          provider: "codex",
          accountId: "sync-user@example.com",
          alias: "synced-alias",
          on: true,
          held: false,
          plan: "team",
          subscriptionType: "team",
        },
      ],
      false,
    );
    const localAfter = vault.list().find((a) => a.provider === "codex" && a.accountId === "sync-user@example.com")!;
    expect(localAfter.alias).toBe("synced-alias");
    expect(localAfter.on).toBe(false);
    expect(localAfter.held).toBe(true);
    expect(localAfter.plan).toBe("pro");
  });

  it("F-030: keeps cursor/warp external and enforces strictCliDirsOnly path whitelist on importCredentialFiles", () => {
    const dir = makeTempDir("syn-s1a-cli-import-");
    const paths = gatewayPaths(dir);
    fs.mkdirSync(paths.stateDir, { recursive: true });
    const homeDir = makeTempDir("syn-s1a-home-");
    const cursorDir = path.join(homeDir, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorAuthFile = path.join(cursorDir, "auth.json");
    fs.writeFileSync(cursorAuthFile, JSON.stringify({ accessToken: "cur-tok-1", email: "c@example.com" }));

    const vault = new AccountVault({ stateDir: paths.stateDir, dataDir: paths.dataDir });
    const discovered = discoverLocalCliCredentials({ homeDir, env: {} });
    const cursorDiscovered = discovered.items.find((d) => d.provider === "cursor");
    expect(cursorDiscovered?.recommendedAccessOnly).toBe(true);

    const importedCursor = importCredentialFiles({
      provider: "cursor",
      files: [cursorAuthFile],
      accessOnly: false,
      strictCliDirsOnly: true,
      vault,
      dataDir: dir,
      homeDir,
    });
    expect(importedCursor.imported[0]?.owner).toBe("external");

    // Arbitrary host file outside CLI dirs must be rejected under strictCliDirsOnly
    const arbitraryFile = path.join(dir, "arbitrary.json");
    fs.writeFileSync(arbitraryFile, JSON.stringify({ tokens: { access_token: "a", refresh_token: "r", account_id: "x" } }));
    expect(() =>
      importCredentialFiles({
        provider: "codex",
        files: [arbitraryFile],
        strictCliDirsOnly: true,
        vault,
        dataDir: dir,
        homeDir,
      }),
    ).toThrow(/目录|路径|不允许|whitelist|白名单|仅允许/);
  });

  it("F-040: passes through null model capabilities and gracefully degrades unsupported reasoning_effort", () => {
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 3600_000).toISOString();
    const snapshot: CapabilitySnapshot = {
      schemaVersion: 1,
      snapshotVersion: "v1",
      generatedAt: now,
      offers: [
        {
          source: "cursor",
          accountKey: "acc1",
          displayId: "gpt-5.4",
          modelId: "gpt-5.4",
          routeAliases: ["gpt-5.4"],
          displayName: "GPT 5.4",
          vendor: "openai",
          inputModalities: null,
          entitlement: "allowed",
          evidence: { kind: "account_probe", observedAt: now, expiresAt: future },
          efforts: [
            { id: "low", nativeParams: {} },
            { id: "medium", nativeParams: {} },
            { id: "high", nativeParams: {} },
          ],
          serviceTiers: ["default"],
          contextLength: null,
          maxOutputTokens: null,
        },
      ],
    };

    const res = resolveOffersForChatRequest({
      snapshot,
      requestedModel: "gpt-5.4",
      requestedEffort: "max",
      requiresImage: true,
      requiredOutputTokens: 128000,
      eligibleSlotKeys: new Set([candidateSlotKey("cursor", "acc1")]),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.candidates).toHaveLength(1);
      expect(res.skippedEffort).toBe("max");
      expect(res.effortNotice).toBeTruthy();
      expect(res.candidates[0]?.effortId).toBe("high");
    }
  });

  it("F-047/F-068/F-069/F-070: decouples quota 401 from auth invalidation, avoids false keepalive, retains refreshToken, and allows Tailscale http://", async () => {
    const dir = makeTempDir("syn-s1a-quota-");
    const paths = gatewayPaths(dir);
    fs.mkdirSync(paths.stateDir, { recursive: true });

    // F-047 QuotaCache preserves prior windows & readAt on 401/error attempt
    const cache = new QuotaCache(paths.stateDir);
    const readAt = "2026-12-06T12:00:00.000Z";
    cache.updateWithChanges([
      {
        provider: "codex",
        accountId: "acc-q1",
        windows: [{ name: "5h", remainingPct: 82 }],
        plan: "pro",
        models: ["gpt-5.4"],
        readAt,
      },
    ]);
    const after401 = cache.updateWithChanges([
      {
        provider: "codex",
        accountId: "acc-q1",
        windows: [],
        readAt: "2026-12-06T13:00:00.000Z",
        lastAttemptAt: "2026-12-06T13:00:00.000Z",
        lastError: "usage endpoint returned 401",
        lastErrorCode: "upstream_error",
      },
    ]);
    expect(after401.state.entries[0]?.windows).toEqual([{ name: "5h", remainingPct: 82 }]);
    expect(after401.state.entries[0]?.readAt).toBe(readAt);
    expect(after401.state.entries[0]?.lastError).toContain("401");
    expect(after401.state.entries[0]?.needsReauth).not.toBe(true);

    // F-047 PluginRefreshScheduler must NOT record lastKeepaliveAt on !r.ok and must NOT mark account expired on quota 401
    const engine = new AccountsEngine(paths);
    setAccountRenewalOwner(paths.dataDir, { provider: "devin", accountId: "devin-1", owner: "syn-gateway" });
    engine.vault.upsert(
      {
        provider: "devin",
        accountId: "devin-1",
        on: true,
      },
      { type: "oauth", access: "valid-oauth-tok", refresh: "valid-refresh-tok", expires: Date.now() + 3 * 3600_000 },
    );
    let usagePolls = 0;
    const scheduler = new PluginRefreshScheduler({
      engine,
      plugins: {
        async collectAllUsage() {
          usagePolls++;
          return [
            {
              source: "devin",
              ok: false,
              accountId: "devin-1",
              statusCode: 401,
              authExpired: false,
              error: "usage API unauthorized",
              durationMs: 5,
            },
          ];
        },
      } as unknown as PluginHost,
      writeQuota: (groups) => cache.updateWithChanges(groups.flat()),
      keepaliveUsageIntervalMs: 4 * 3600_000,
    });
    const firstOutcome = await scheduler.refreshAccount("devin", "devin-1");
    expect(firstOutcome).toBe("failed");
    expect(engine.vault.list().find((a) => a.provider === "devin" && a.accountId === "devin-1")?.on).toBe(true);
    // Second immediate attempt is NOT skipped by a false keepalive timestamp
    const secondOutcome = await scheduler.refreshAccount("devin", "devin-1");
    expect(secondOutcome).toBe("failed");
    expect(usagePolls).toBe(2);

    // F-069 McpOAuthManager refresh preserves refreshToken on 401
    const mcpVault = new McpVault(paths.stateDir);
    mcpVault.update("svc-1", {
      accessToken: "old-access",
      refreshToken: "keep-me-refresh",
      tokenEndpoint: "https://auth.example.com/token",
      clientId: "cid-1",
      resource: "http://100.64.12.34:8080/mcp",
    });
    const mgr401 = new McpOAuthManager(mcpVault, async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } }),
    );
    expect(await mgr401.getValidAccessToken("svc-1", "http://100.64.12.34:8080/mcp", true)).toBeUndefined();
    expect(mcpVault.get("svc-1")?.refreshToken).toBe("keep-me-refresh");
    expect(mgr401.getLastRefreshError("svc-1")?.status).toBe(401);

    // SF-1: startAuthorization preserves old tokens when discovery fails on moved URL, and re-registers when redirectUri changes
    await expect(
      mgr401.startAuthorization("svc-1", "http://100.64.12.35:8080/mcp", "http://127.0.0.1:3446/oauth/callback"),
    ).rejects.toThrow();
    expect(mcpVault.get("svc-1")?.refreshToken).toBe("keep-me-refresh");
    mcpVault.update("svc-2", {
      clientId: "old-cid",
      authorizationEndpoint: "http://100.64.12.34:8080/auth",
      tokenEndpoint: "http://100.64.12.34:8080/token",
      registrationEndpoint: "http://100.64.12.34:8080/register",
      registeredRedirectUri: "http://127.0.0.1:3446/oauth/callback",
      resource: "http://100.64.12.34:8080/mcp",
    });
    const regBodies: string[] = [];
    const mgrReReg = new McpOAuthManager(mcpVault, async (_url, init) => {
      regBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ client_id: "new-cid-relay" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    });
    const reRegAuth = await mgrReReg.startAuthorization(
      "svc-2",
      "http://100.64.12.34:8080/mcp",
      "http://127.0.0.1:49999/oauth/callback",
    );
    expect(reRegAuth.redirectUri).toBe("http://127.0.0.1:49999/oauth/callback");
    expect(mcpVault.get("svc-2")).toMatchObject({
      clientId: "new-cid-relay",
      registeredRedirectUri: "http://127.0.0.1:49999/oauth/callback",
    });
    expect(regBodies[0]).toContain("http://127.0.0.1:49999/oauth/callback");

    // SF-4: PluginRefreshScheduler does not treat bare 401 from refreshAuth as permanent invalid_grant
    engine.vault.upsert(
      { provider: "devin", accountId: "devin-exp", on: true },
      { type: "oauth", access: "expiring", refresh: "ref-exp", expires: Date.now() + 60_000 },
    );
    setAccountRenewalOwner(paths.dataDir, { provider: "devin", accountId: "devin-exp", owner: "syn-gateway" });
    let refreshMode: "bare401" | "invalid_grant" = "bare401";
    const sf4Scheduler = new PluginRefreshScheduler({
      engine,
      plugins: {
        async refreshAuth() {
          if (refreshMode === "bare401") throw Object.assign(new Error("HTTP 401"), { status: 401 });
          throw Object.assign(new Error("invalid_grant"), { code: "invalid_grant" });
        },
        async collectAllUsage() {
          return [{ source: "devin", ok: false, accountId: "devin-exp", error: "transient", durationMs: 1 }];
        },
      } as unknown as PluginHost,
      writeQuota: (groups) => cache.updateWithChanges(groups.flat()),
    });
    expect(await sf4Scheduler.refreshAccount("devin", "devin-exp")).toBe("failed");
    expect(cache.read().entries.find((e) => e.accountId === "devin-exp")?.needsReauth).not.toBe(true);
    refreshMode = "invalid_grant";
    expect(await sf4Scheduler.refreshAccount("devin", "devin-exp")).toBe("expired");
    expect(cache.read().entries.find((e) => e.accountId === "devin-exp")?.needsReauth).toBe(true);

    // F-070 safeMcpUrl allows Tailscale 100.x & LAN/Win-WSL http:// while blocking public http://
    expect(safeMcpUrl("http://100.64.12.34:8080/mcp").hostname).toBe("100.64.12.34");
    expect(safeMcpUrl("http://192.168.1.50:8080/mcp").hostname).toBe("192.168.1.50");
    expect(() => safeMcpUrl("http://93.184.216.34:8080/mcp")).toThrow();
  });

  it("F-029/F-042: accepts cross-machine /api/accounts/login/:id/complete + /api/mcp/oauth/complete and /api/routing/order in own mode", async () => {
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_ID", "test-agy-client-id");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_SECRET", "test-agy-client-secret");
    vi.stubEnv("SYN_AGY_QUOTA_URL", "http://127.0.0.1:9/mock-agy-quota");
    const dir = makeTempDir("syn-s1a-cross-");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_ID", "test-agy-client-id");
    vi.stubEnv("SYN_AGY_OAUTH_CLIENT_SECRET", "test-agy-client-secret");
    vi.stubEnv("SYN_AGY_QUOTA_URL", "http://127.0.0.1:9/mock-agy-quota");
    const gw = await startGateway({
      ...gatewayPaths(dir),
      host: "127.0.0.1",
      port: 0,
      mcpPort: 0,
      onLog() {},
    });
    const gwUrl = `http://127.0.0.1:${gw.port}`;
    try {
      // Seed two codex accounts (accessOnly: true) so /api/routing/order has valid accounts in own mode
      const credDir = makeTempDir("syn-s1a-order-");
      vi.stubEnv("CODEX_HOME", credDir);
      const credA = path.join(credDir, "auth.json");
      const credB = path.join(credDir, "auth-b.json");
      fs.writeFileSync(
        credA,
        JSON.stringify({ tokens: { access_token: "tok-a", account_id: "acc-a" }, expires_at: new Date(Date.now() + 3600_000).toISOString() }),
      );
      fs.writeFileSync(
        credB,
        JSON.stringify({ tokens: { access_token: "tok-b", account_id: "acc-b" }, expires_at: new Date(Date.now() + 3600_000).toISOString() }),
      );
      const imp = await fetch(`${gwUrl}/api/accounts/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "codex", files: [credA, credB], accessOnly: true }),
      });
      expect(imp.status).toBe(200);

      // F-042: POST /api/routing/order works in own mode without 409 legacy Lenny block
      const orderRes = await fetch(`${gwUrl}/api/routing/order`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ engine: "codex", users: ["acc-b", "acc-a"] }),
      });
      expect(orderRes.status).toBe(200);

      // F-029: start account login with cross-machine relay callbackUrl and reject missing/wrong relayToken
      const startRes = await fetch(`${gwUrl}/api/accounts/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "agy",
          callbackUrl: "http://127.0.0.1:45123/oauth2callback",
        }),
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as {
        sessionId: string;
        state: string;
        callbackState: string;
        relayToken: string;
        url: string;
      };
      expect(started.url).toContain(encodeURIComponent("http://127.0.0.1:45123/oauth2callback"));
      expect(started.relayToken).toBeTruthy();

      const badRelayRes = await fetch(`${gwUrl}/api/accounts/login/${started.sessionId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "x", state: started.callbackState, relayToken: "wrong-relay-token" }),
      });
      expect(badRelayRes.status).toBe(403);

      // MF-2: omitting relayToken must also return 403 (including error branch) and unauthenticated error must not terminate session
      const missingRelayRes = await fetch(`${gwUrl}/api/accounts/login/${started.sessionId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "x", state: started.callbackState }),
      });
      expect(missingRelayRes.status).toBe(403);

      const missingRelayOnErrorRes = await fetch(`${gwUrl}/api/accounts/login/${started.sessionId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: "access_denied", state: started.callbackState }),
      });
      expect(missingRelayOnErrorRes.status).toBe(403);

      const badStateOnErrorRes = await fetch(`${gwUrl}/api/accounts/login/${started.sessionId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: "access_denied", relayToken: started.relayToken }),
      });
      expect(badStateOnErrorRes.status).toBe(400);

      const stillRunning = (await (await fetch(`${gwUrl}/api/accounts/login/${started.sessionId}`)).json()) as {
        state: string;
      };
      expect(stillRunning.state).toBe("running");

      // F-029: /api/mcp/oauth/complete route exists & validates input
      const mcpCompleteRes = await fetch(`${gwUrl}/api/mcp/oauth/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "c1", state: "unknown-state" }),
      });
      expect([400, 404]).toContain(mcpCompleteRes.status);
    } finally {
      await gw.close();
    }
  });
});
