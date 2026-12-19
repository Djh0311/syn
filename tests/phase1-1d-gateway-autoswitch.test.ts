import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import { AccountVault } from "../src/account-gateway/accountVault";
import { json } from "../src/account-gateway/adminRoutes";
import type { PluginHost } from "../src/account-gateway/pluginHost";
import { createChatProxyHandler } from "../src/account-gateway/proxyHandler";
import { startGateway } from "../src/account-gateway/server";
import { addTombstone } from "../src/adapters/legacy-magpie/tombstones";
import { readSelector } from "../src/infra/gateway/selector";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import type { CapabilitySource } from "../src/shared/protocol";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-1d-autoswitch-"): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function createGatewayFixture(opts?: {
  backendMode?: "own" | "hybrid";
  accounts?: Array<{ provider: string; accountId: string; on?: boolean; alias?: string }>;
  providers?: Array<Record<string, unknown>>;
}) {
  const root = makeTempDir();
  const dataDir = path.join(root, "data");
  const stateDir = path.join(dataDir, "account-gateway");
  const configHome = path.join(root, "config");
  const lennyHome = path.join(root, "lenny");
  for (const d of [dataDir, stateDir, configHome, lennyHome]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const mode = opts?.backendMode ?? "own";
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ gatewayBackend: mode }));
  fs.writeFileSync(
    path.join(configHome, "providers.json"),
    JSON.stringify({
      providers: opts?.providers ?? [
        { id: "antigravity", routing: "order" },
        { id: "codex", routing: "order" },
        { id: "cursor", routing: "order" },
        { id: "factory", routing: "order" },
        { id: "devin", routing: "order" },
        { id: "warp", routing: "order" },
      ],
      groups: [],
    }),
  );

  const vault = new AccountVault({ dataDir, stateDir });
  for (const acc of opts?.accounts ?? []) {
    vault.upsert(
      { provider: acc.provider, accountId: acc.accountId, ...(acc.on !== undefined ? { on: acc.on } : {}), ...(acc.alias ? { alias: acc.alias } : {}) },
      { access: `tok-${acc.accountId}`, expires: Date.now() + 600_000 },
    );
  }
  vault.close();

  return { root, dataDir, stateDir, configHome, lennyHome };
}

function createProxyTestHarness(opts: {
  paths: { dataDir: string; stateDir: string; configHome: string; lennyHome: string };
  modelId?: string;
  discoveredByAccount: Array<{
    source: CapabilitySource;
    accountKey: string;
    modelId: string;
    supportsImage?: boolean;
  }>;
  onRequest: (args: { source: string; model: string; accountId?: string }) => Promise<Response> | Response;
}) {
  const engine = new AccountsEngine(opts.paths);
  cleanups.push(() => engine.vault.close());

  const bySource = new Map<CapabilitySource, string[]>();
  for (const row of opts.discoveredByAccount) {
    const list = bySource.get(row.source) ?? [];
    if (!list.includes(row.accountKey)) list.push(row.accountKey);
    bySource.set(row.source, list);
  }

  const fakePlugins = {
    usageAccountIds: (source: CapabilitySource) => bySource.get(source) ?? [],
    request: async (
      source: string,
      model: string,
      _body: unknown,
      _sessionId: string | undefined,
      _signal: AbortSignal,
      accountId?: string,
    ) => opts.onRequest({ source, model, accountId }),
  } as unknown as PluginHost;

  const attribution = new AsyncLocalStorage<{ account?: string }>();
  const handler = createChatProxyHandler({
    engine,
    plugins: fakePlugins,
    attribution,
    ensureCapabilitiesDiscovered: async () => {
      await engine.capabilityCatalog.discover({
        accountsBySource: bySource,
        hasPlugin: (source) => bySource.has(source),
        callPluginModels: async (source, accountKey) => {
          const matched = opts.discoveredByAccount.filter(
            (r) => r.source === source && r.accountKey.toLowerCase() === accountKey.toLowerCase(),
          );
          return Object.fromEntries(
            matched.map((r) => [
              r.modelId,
              {
                displayId: r.modelId,
                modelId: r.modelId,
                name: r.modelId,
                ...(r.supportsImage !== undefined
                  ? { inputModalities: r.supportsImage ? ["text", "image"] : ["text"] }
                  : {}),
              },
            ]),
          );
        },
        annotations: engine.explain().annotations,
      });
      engine.invalidate();
      return { discoveredSlots: opts.discoveredByAccount.length, errors: [] };
    },
    logUsage: () => {},
    sendJson: json,
    maxAttempts: 6,
  });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    await handler(body, req, res);
  });

  return { engine, server };
}

async function startProxyServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test proxy server");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1-1D: two-level gateway auto-switch & manual thread override", () => {
  it("1) persists and projects vendorAutoSwitch & accountAutoSwitch independently of poolRemoved across own & hybrid modes", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const paths = createGatewayFixture({
      backendMode: "own",
      accounts: [
        { provider: "cursor", accountId: "a@example.com" },
        { provider: "cursor", accountId: "b@example.com" },
        { provider: "codex", accountId: "codex-a@example.com" },
        { provider: "antigravity", accountId: "agy-a@example.com" },
      ],
    });

    const gw = await startGateway({
      ...paths,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      onLog() {},
    });
    cleanups.push(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;
    const mcpUrl = `http://127.0.0.1:${gw.mcpPort}`;

    const backend = new OwnGatewayBackend(gwUrl, mcpUrl, false, paths.dataDir);
    const service = new GatewayService({
      dataDir: paths.dataDir,
      magpieConfigDir: paths.configHome,
      lennyDir: paths.lennyHome,
      backend,
      ownGatewayUrl: gwUrl,
      ownMcpUrl: mcpUrl,
      machine: { osKind: "linux", hostname: "test", displayName: "test", machineId: "test" },
    });

    // Establish initial lenny & agy strategies so we can verify partial auto-switch updates do not clobber them
    const seededLenny = await service.setRoutingStrategy({ engine: "lenny", routing: "free", affinity: "turn" });
    expect(seededLenny.lenny).toMatchObject({ routing: "free", affinity: "turn" });
    const seededAgy = await service.setRoutingStrategy({ engine: "agy", routing: "pace", revision: seededLenny.revision });
    expect(seededAgy.agy.strategy).toBe("pace");

    // Toggle vendorAutoSwitch across native + lenny providers without passing routing/affinity
    const afterVendors = await service.setRoutingStrategy({
      engine: "lenny",
      revision: seededAgy.revision,
      vendorAutoSwitch: {
        codex: false,
        agy: false,
        cursor: false,
        factory: true,
        devin: false,
        warp: true,
      },
    });
    expect(afterVendors.lenny).toMatchObject({ routing: "free", affinity: "turn" });
    expect(afterVendors.agy.strategy).toBe("pace");
    expect(afterVendors.vendorAutoSwitch).toEqual({
      codex: false,
      antigravity: false,
      cursor: false,
      factory: true,
      devin: false,
      warp: true,
    });

    // Stale revision must be rejected with 409
    await expect(
      service.setRoutingStrategy({
        engine: "lenny",
        revision: seededAgy.revision,
        accountAutoSwitch: { provider: "cursor", account: "b@example.com", enabled: false },
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Toggle single-account autoSwitchEnabled=false on cursor:b@example.com (keeping it in pool!)
    const afterAccountOff = await service.setRoutingStrategy({
      engine: "lenny",
      revision: afterVendors.revision,
      accountAutoSwitch: { provider: "cursor", account: "b@example.com", enabled: false },
    });
    expect(afterAccountOff.autoSwitchExcluded).toEqual([{ provider: "cursor", account: "b@example.com" }]);
    expect(afterAccountOff.poolExcluded).toEqual([]);
    expect(afterAccountOff.lenny).toMatchObject({ routing: "free", affinity: "turn" });

    // Read back via GET /api/routing & /api/accounts (OwnGatewayBackend + GatewayService)
    const routingRead = await service.getRouting();
    expect(routingRead.vendorAutoSwitch).toEqual({
      codex: false,
      antigravity: false,
      cursor: false,
      factory: true,
      devin: false,
      warp: true,
    });
    expect(routingRead.autoSwitchExcluded).toEqual([{ provider: "cursor", account: "b@example.com" }]);

    const accountsRead = await backend.listAccounts();
    const cursorA = accountsRead.accounts.find((a) => a.agent === "cursor" && a.email === "a@example.com");
    const cursorB = accountsRead.accounts.find((a) => a.agent === "cursor" && a.email === "b@example.com");
    expect(cursorA).toMatchObject({ poolRemoved: false, autoSwitchEnabled: true });
    expect(cursorB).toMatchObject({ poolRemoved: false, autoSwitchEnabled: false });

    // Verify quota/routing state of cursor:b is NOT marked "off"
    const quotas = await service.getQuotas();
    const cursorQuotaB = quotas.sources.find((s) => s.id === "cursor")?.accounts.find((a) => a.id === "b@example.com");
    expect(cursorQuotaB?.state).not.toBe("off");

    // Re-verify poolRemoved independence: removing a@example.com from pool does not disable its autoSwitchEnabled
    await backend.accountAction("pool", { agent: "cursor", email: "a@example.com", poolRemoved: true });
    const accountsAfterPool = await backend.listAccounts();
    expect(accountsAfterPool.accounts.find((a) => a.email === "a@example.com")).toMatchObject({
      poolRemoved: true,
      autoSwitchEnabled: true,
    });
    expect(accountsAfterPool.accounts.find((a) => a.email === "b@example.com")).toMatchObject({
      poolRemoved: false,
      autoSwitchEnabled: false,
    });

    // Hybrid mode: GatewayService must still persist vendorAutoSwitch & accountAutoSwitch into the same selector-overrides.json
    vi.stubEnv("SYN_GATEWAY_BACKEND", "hybrid");
    const afterHybrid = await service.setRoutingStrategy({
      engine: "agy",
      vendorAutoSwitch: { codex: true, cursor: true },
      accountAutoSwitch: { provider: "codex", account: "codex-a@example.com", enabled: false },
    });
    expect(afterHybrid.vendorAutoSwitch).toMatchObject({ codex: true, cursor: true, antigravity: false });
    expect(afterHybrid.autoSwitchExcluded).toEqual(
      expect.arrayContaining([
        { provider: "cursor", account: "b@example.com" },
        { provider: "codex", account: "codex-a@example.com" },
      ]),
    );
    const diskSelector = readSelector(paths.dataDir);
    expect(diskSelector.vendorAutoSwitch).toMatchObject({ codex: true, cursor: true, antigravity: false });
    expect(diskSelector.autoSwitchExcluded?.codex).toEqual(["codex-a@example.com"]);
    expect(diskSelector.strategy).toEqual({ antigravity: "pace" });
  });

  it("2) never silently fails over to second account of same vendor when vendorAutoSwitch is false", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const paths = createGatewayFixture({
      accounts: [
        { provider: "cursor", accountId: "a@example.com" },
        { provider: "cursor", accountId: "b@example.com" },
      ],
    });
    const seen: string[] = [];
    const { engine, server } = createProxyTestHarness({
      paths,
      discoveredByAccount: [
        { source: "cursor", accountKey: "a@example.com", modelId: "gpt-4o" },
        { source: "cursor", accountKey: "b@example.com", modelId: "gpt-4o" },
      ],
      onRequest: ({ accountId }) => {
        seen.push(accountId ?? "unknown");
        if (accountId === "a@example.com") {
          return new Response(JSON.stringify({ error: { message: "rate limited", code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "ok-b", choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    engine.write("/api/routing/strategy", { engine: "lenny", vendorAutoSwitch: { cursor: false } });
    const baseUrl = await startProxyServer(server);

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hello" }] }),
    });
    const resText = await res.text();
    expect(res.status, resText).toBe(429);
    expect(seen).toEqual(["a@example.com"]);
  });

  it("3) skips account B with autoSwitchEnabled=false on 429 and switches only to C (or returns 429 when no C exists)", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const paths = createGatewayFixture({
      accounts: [
        { provider: "cursor", accountId: "a@example.com" },
        { provider: "cursor", accountId: "b@example.com" },
        { provider: "cursor", accountId: "c@example.com" },
      ],
    });
    const seen: string[] = [];
    let allowC = true;
    const { engine, server } = createProxyTestHarness({
      paths,
      discoveredByAccount: [
        { source: "cursor", accountKey: "a@example.com", modelId: "gpt-4o" },
        { source: "cursor", accountKey: "b@example.com", modelId: "gpt-4o" },
        { source: "cursor", accountKey: "c@example.com", modelId: "gpt-4o" },
      ],
      onRequest: ({ accountId }) => {
        seen.push(accountId ?? "unknown");
        if (accountId === "a@example.com") {
          return new Response(JSON.stringify({ error: { message: "rate limited", code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        if (accountId === "c@example.com" && allowC) {
          return new Response(JSON.stringify({ id: "ok-c", choices: [{ message: { role: "assistant", content: "from-c" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "unexpected", choices: [{ message: { role: "assistant", content: "bad" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    // Turn off auto-switch only on B (still in pool: poolRemoved=false)
    engine.write("/api/routing/strategy", {
      engine: "lenny",
      accountAutoSwitch: { provider: "cursor", account: "b@example.com", enabled: false },
    });
    const listed = engine.listAccounts("cursor");
    expect(listed.find((a) => a.accountId === "b@example.com")).toMatchObject({
      poolRemoved: false,
      autoSwitchEnabled: false,
    });

    const baseUrl = await startProxyServer(server);
    // Case A: C is eligible -> A hits 429 -> skips B -> switches to C (200)
    const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Syn-Account")).toBe("c%40example.com");
    expect(seen).toEqual(["a@example.com", "c@example.com"]);

    // Case B: No C available (C also disables autoSwitchEnabled) -> A hits 429 -> B & C both skipped -> 429
    seen.length = 0;
    allowC = false;
    engine.circuitBreaker.clearCooldown({ source: "cursor" });
    engine.write("/api/routing/strategy", {
      engine: "lenny",
      accountAutoSwitch: { provider: "cursor", account: "c@example.com", enabled: false },
    });
    const r2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi again" }] }),
    });
    expect(r2.status).toBe(429);
    expect(seen).toEqual(["a@example.com"]);
  });

  it("4) honors X-Syn-Thread-Account even when poolRemoved=true + vendorAutoSwitch=false + autoSwitchEnabled=false, while still blocking deleted/expired/incompatible accounts", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const paths = createGatewayFixture({
      accounts: [
        { provider: "cursor", accountId: "a@example.com", on: true },
        { provider: "cursor", accountId: "b@example.com", on: false },
        { provider: "cursor", accountId: "expired@example.com", on: false },
        { provider: "cursor", accountId: "tomb@example.com", on: true },
      ],
    });
    const seen: string[] = [];
    let failTargetB = false;

    const { engine, server } = createProxyTestHarness({
      paths,
      discoveredByAccount: [
        { source: "cursor", accountKey: "a@example.com", modelId: "gpt-4o", supportsImage: false },
        { source: "cursor", accountKey: "b@example.com", modelId: "gpt-4o", supportsImage: false },
        { source: "cursor", accountKey: "expired@example.com", modelId: "gpt-4o", supportsImage: false },
      ],
      onRequest: ({ accountId }) => {
        seen.push(accountId ?? "unknown");
        if (failTargetB && accountId === "b@example.com") {
          return new Response(JSON.stringify({ error: { message: "rate limit", code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "ok-manual", choices: [{ message: { role: "assistant", content: "manual-ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    // Put b@example.com in selector.excluded as well (on top of on=false), disable vendorAutoSwitch & accountAutoSwitch, and pause cursor
    engine.write("/api/routing/strategy", {
      engine: "lenny",
      lennyPausedSources: ["cursor"],
      vendorAutoSwitch: { cursor: false },
      accountAutoSwitch: { provider: "cursor", account: "b@example.com", enabled: false },
    });
    const { updateSelector } = await import("../src/infra/gateway/selector");
    updateSelector(paths.dataDir, (s) => {
      s.excluded.cursor = ["b@example.com", "expired@example.com"];
    });
    // Mark expired@example.com as needsReauth/expired in quotaCache
    engine.quotaCache.update([
      {
        provider: "cursor",
        accountId: "expired@example.com",
        readAt: new Date().toISOString(),
        windows: [{ name: "monthly", remainingPct: 80 }],
        authState: "expired",
        needsReauth: true,
      },
    ]);
    // Mark tomb@example.com as tombstoned
    addTombstone({ dataDir: paths.dataDir }, "cursor", "tomb@example.com");
    engine.invalidate();

    const baseUrl = await startProxyServer(server);

    // 4a) Valid credentials + poolRemoved=true + vendorAutoSwitch=false + autoSwitchEnabled=false + pausedSource -> 200 OK
    const rOk = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:b@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rOk.status).toBe(200);
    expect(rOk.headers.get("X-Syn-Account")).toBe("b%40example.com");
    expect(rOk.headers.get("X-Syn-Account-Why")).toBe("thread-account-override");
    expect(seen).toEqual(["b@example.com"]);

    // 4b) Image request to a non-image model on b@example.com is still blocked by capability boundaries
    seen.length = 0;
    const rImage = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:b@example.com" },
      body: JSON.stringify({
        model: "cursor/gpt-4o",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }],
      }),
    });
    expect(rImage.status).toBe(503);
    expect(seen).toEqual([]);

    // 4c) Manual target returning 429 must NOT fail over to a@example.com (maxAttempts=1)
    failTargetB = true;
    const r429 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:b@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r429.status).toBe(429);
    expect(seen).toEqual(["b@example.com"]);

    // 4d) Expired / needsReauth account is still safely rejected
    seen.length = 0;
    const rExpired = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:expired@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rExpired.status).toBe(503);
    expect(seen).toEqual([]);

    // 4e) Tombstoned / deleted account is still safely rejected
    const rTomb = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:tomb@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rTomb.status).toBe(503);
    expect(seen).toEqual([]);
  });

  it("5) blocks cross-vendor failover onto a vendor with vendorAutoSwitch=false or account with autoSwitchEnabled=false, and handles undiscovered poolRemoved manual targets", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const paths = createGatewayFixture({
      accounts: [
        { provider: "cursor", accountId: "cur-a@example.com", on: true },
        { provider: "cursor", accountId: "cur-removed@example.com", on: false },
        { provider: "factory", accountId: "fac-a@example.com", on: true },
      ],
    });
    const seen: string[] = [];
    const { engine, server } = createProxyTestHarness({
      paths,
      discoveredByAccount: [
        { source: "cursor", accountKey: "cur-a@example.com", modelId: "gpt-4o" },
        // Note: cur-removed@example.com intentionally omitted from discovery (as if poolRemoved before discovery ran)
        { source: "factory", accountKey: "fac-a@example.com", modelId: "gpt-4o" },
      ],
      onRequest: ({ source, accountId }) => {
        seen.push(`${source}:${accountId ?? "unknown"}`);
        if (source === "cursor" && accountId === "cur-a@example.com") {
          return new Response(JSON.stringify({ error: { message: "rate limit", code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "ok", choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    // cursor primary hits 429; factory has vendorAutoSwitch=false -> must NOT failover to factory
    engine.write("/api/routing/strategy", {
      engine: "lenny",
      lennyChannelOrder: ["cursor", "factory"],
      vendorAutoSwitch: { factory: false },
    });
    const baseUrl = await startProxyServer(server);

    const rBlockedCross = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rBlockedCross.status).toBe(429);
    expect(seen).toEqual(["cursor:cur-a@example.com"]);

    // Manual override targeting undiscovered poolRemoved account cur-removed@example.com still succeeds
    seen.length = 0;
    const rManualUndiscovered = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Syn-Thread-Account": "cursor:cur-removed@example.com" },
      body: JSON.stringify({ model: "cursor/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rManualUndiscovered.status).toBe(200);
    expect(seen).toEqual(["cursor:cur-removed@example.com"]);
  });
});
