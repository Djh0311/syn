import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  deleteApiKeyProvider,
  getApiKeyProvider,
  getApiKeyProviderSecret,
  listApiKeyProviders,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { McpHub } from "../src/account-gateway/mcpHub";
import { createMcpRouteHandler } from "../src/account-gateway/mcpRoutes";
import { McpVault } from "../src/account-gateway/mcpVault";
import {
  applyApiKeyProvidersSyncBundle,
  applyMcpVaultSyncBundle,
  readApiKeyProviderStoreSnapshot,
  writeApiKeyTombstonesUnlocked,
} from "../src/infra/gateway/credentialBundleOwner";
import { mutateMcpRemoteSyncRecord, readMcpOverrides } from "../src/infra/gateway/mcpRemoteSyncStore";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import {
  CREDENTIAL_SYNC_PATH,
  deliverCredentialSyncEnvelopeViaOwner,
  exportCredentialSyncEnvelope,
  isUnsupportedMcpRemoteServices400,
  mergeCredentialSyncEnvelope,
  syncCredentialsWithPeers,
} from "../src/kernel/credentialSync";

function makeTempDir(prefix = "syn-wfix1-sync-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearProtectedKeyCacheForTests();
});

describe("v0.3.6 W-Fix1: cross-machine sync boundaries, single-writer overrides & tombstones", () => {
  it("A62-02: excludes local stdio/bridge entries and strips machine-local env on both export and inbound apply", () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirA = makeTempDir("syn-a6202-a-");
    const dirB = makeTempDir("syn-a6202-b-");
    const vaultA = new McpVault(path.join(dirA, "account-gateway"));
    const vaultB = new McpVault(path.join(dirB, "account-gateway"));

    mutateMcpRemoteSyncRecord(dirA, (cur) => ({
      next: {
        ...cur,
        localCatalog: [
          { id: "local-stdio", source: "disk", transport: "stdio", name: "Local Stdio", enabled: true },
          { id: "local-bridge", source: "disk", transport: "bridge", name: "Local Bridge", enabled: true },
          {
            id: "remote-http",
            source: "custom",
            transport: "http",
            url: "https://mcp.remote.example.test/mcp",
            name: "Remote HTTP",
            enabled: true,
          },
          {
            id: "env-only-http",
            source: "custom",
            transport: "http",
            url: "https://mcp.envonly.example.test/mcp",
            name: "Env Only HTTP",
            enabled: true,
          },
        ],
      },
      value: undefined,
    }));

    vaultA.update("local-stdio", { env: { STDIO_SECRET: "stdio_secret_1111" }, headers: { Authorization: "Bearer local_hdr" } });
    vaultA.update("local-bridge", { env: { BRIDGE_SECRET: "bridge_secret_2222" } });
    vaultA.update("remote-http", {
      headers: { Authorization: "Bearer remote_http_token_3333" },
      env: { LOCAL_MACHINE_PATH: "/Users/local/bin" },
    });
    vaultA.update("env-only-http", { env: { LOCAL_ONLY_ENV: "only_env_value" } });

    const envA = exportCredentialSyncEnvelope(dirA, "machine-a");
    expect(envA.mcpSecrets.map((item) => item.serviceId)).toEqual(["remote-http"]);
    expect(envA.mcpSecrets[0].secretPayload).toEqual({
      headers: { Authorization: "Bearer remote_http_token_3333" },
    });
    expect(envA.mcpSecrets[0].secretPayload?.env).toBeUndefined();

    // Even if a service previously had sync state and then became local stdio, export MUST NOT emit a tombstone
    mutateMcpRemoteSyncRecord(dirA, (cur) => ({
      next: {
        ...cur,
        localCatalog: [
          ...cur.localCatalog.filter((c) => c.id !== "remote-http"),
          { id: "remote-http", source: "disk", transport: "stdio", name: "Now Stdio", enabled: true },
        ],
      },
      value: undefined,
    }));
    const envAAfterFlip = exportCredentialSyncEnvelope(dirA, "machine-a");
    expect(envAAfterFlip.mcpSecrets.find((item) => item.serviceId === "remote-http")).toBeUndefined();

    // Inbound side: Machine B has local stdio/bridge entries plus local env on remote-http
    mutateMcpRemoteSyncRecord(dirB, (cur) => ({
      next: {
        ...cur,
        localCatalog: [
          { id: "shared-id-stdio", source: "disk", transport: "stdio", name: "B Stdio", enabled: true },
          { id: "shared-id-bridge", source: "disk", transport: "bridge", name: "B Bridge", enabled: true },
        ],
      },
      value: undefined,
    }));
    vaultB.update("shared-id-stdio", {
      headers: { Authorization: "Bearer keep_b_stdio_hdr" },
      env: { B_STDIO_ENV: "keep_b_stdio_env" },
    });
    vaultB.update("shared-id-bridge", { env: { B_BRIDGE_ENV: "keep_b_bridge_env" } });
    vaultB.update("remote-http", {
      headers: { Authorization: "Bearer old_remote_hdr" },
      env: { LOCAL_KEEP_ENV: "preserve_me_on_b" },
    });

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const resB = applyMcpVaultSyncBundle(dirB, {
      version: 1,
      exportedAt: futureIso,
      clearHeaderIds: ["shared-id-stdio"],
      items: [
        {
          serviceId: "shared-id-stdio",
          secretPayload: { headers: { Authorization: "Bearer overwrite_attempt" } },
          updatedAt: futureIso,
        },
        {
          serviceId: "shared-id-bridge",
          deleted: true,
          updatedAt: futureIso,
        },
        {
          serviceId: "remote-http",
          secretPayload: {
            headers: { Authorization: "Bearer new_remote_hdr" },
            env: { INJECTED_REMOTE_ENV: "must_be_stripped" },
          },
          updatedAt: futureIso,
        },
        {
          serviceId: "env-only-inbound",
          secretPayload: { env: { ONLY_ENV: "must_be_rejected" } },
          updatedAt: futureIso,
        },
      ],
    });

    expect(resB.applied).toBe(1);
    // clearHeaderIds + update on shared-id-stdio + delete on shared-id-bridge = 3 skipped
    expect(resB.skipped).toBe(3);
    expect(resB.rejected).toBe(1);

    expect(vaultB.get("shared-id-stdio")).toEqual({
      headers: { Authorization: "Bearer keep_b_stdio_hdr" },
      env: { B_STDIO_ENV: "keep_b_stdio_env" },
    });
    expect(vaultB.get("shared-id-bridge")).toEqual({ env: { B_BRIDGE_ENV: "keep_b_bridge_env" } });
    expect(vaultB.get("remote-http")).toEqual({
      headers: { Authorization: "Bearer new_remote_hdr" },
      env: { LOCAL_KEEP_ENV: "preserve_me_on_b" },
    });
    expect(vaultB.get("env-only-inbound")).toBeUndefined();
  });

  it("A62-03: kernel credentialSync has no overrides writer and online McpHub.applyVaultSyncBundle reloads synchronously before local mutations", async () => {
    const credSyncSource = fs.readFileSync(path.resolve("src/kernel/credentialSync.ts"), "utf8");
    expect(credSyncSource).not.toMatch(/\bmutateMcpOverrides\b/);
    expect(credSyncSource).not.toMatch(/overrides\.json/);

    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-a6203-hub-");
    const lenny = path.join(root, "lenny");
    const stateDir = path.join(root, "account-gateway");
    fs.mkdirSync(path.join(lenny, "mcp/services"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
    const storageId = randomUUID();
    fs.writeFileSync(path.join(stateDir, "storage-id.json"), JSON.stringify({ storageId }), { mode: 0o600 });

    const hub = new McpHub(lenny, undefined, undefined, undefined, undefined, { stateDir, dataDir: root });
    onTestFinished(() => hub.close());

    const routes = createMcpRouteHandler({
      stateDir,
      host: "127.0.0.1",
      hub,
      getMcpPort: () => 0,
      storageId,
    });
    const srv = http.createServer(async (req, res) => {
      try {
        await routes.handle(req, res, (req.url ?? "/").split("?")[0], new URL(req.url ?? "/", "http://127.0.0.1"));
      } catch (err) {
        res.writeHead((err as { status?: number }).status ?? 500).end(String(err));
      }
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    onTestFinished(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as AddressInfo).port;

    const syncApplyCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const spyFetch: typeof fetch = async (input, init) => {
      syncApplyCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return fetch(input, init);
    };

    const t1 = "2026-12-11T01:00:00.000Z";
    const res1 = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir: root,
        control: { accountGateway: { mcpUrl: `http://127.0.0.1:${port}`, storageId } },
      },
      {
        version: 1,
        sourceMachineId: "peer-mac",
        exportedAt: t1,
        apiKeyProviders: [],
        mcpSecrets: [
          {
            serviceId: "linear-remote",
            secretPayload: { headers: { Authorization: "Bearer linear_origin_1" } },
            updatedAt: t1,
          },
        ],
        mcpRemoteServices: [
          {
            serviceId: "linear-remote",
            name: "Linear Remote",
            transport: "http",
            url: "https://origin-one.example.test/mcp",
            enabled: true,
            updatedAt: t1,
          },
        ],
      },
      { fetchImpl: spyFetch },
    );

    expect(syncApplyCalls).toHaveLength(1);
    expect(syncApplyCalls[0].url).toBe(`http://127.0.0.1:${port}/api/mcp/vault/sync-apply`);
    expect(Array.isArray(syncApplyCalls[0].body.remoteServices)).toBe(true);
    expect(res1.appliedMcpServices).toBe(1);
    expect(res1.appliedMcp).toBe(1);
    // Immediately visible in live McpHub memory without external reloadFromDisk()
    expect(hub.connections().find((c) => c.id === "linear-remote")?.url).toBe("https://origin-one.example.test/mcp");

    // Subsequent local McpHub mutation MUST NOT clobber the synced remote service in overrides.json
    hub.upsertService({
      id: "local-custom-http",
      name: "Local Custom HTTP",
      transport: "http",
      url: "https://local-custom.example.test/mcp",
      enabled: true,
    });
    expect(readMcpOverrides(root).services.map((s) => s.id).sort()).toEqual(["linear-remote", "local-custom-http"]);

    // Cross-origin URL update clears stale headers atomically in the same owner call
    const t2 = "2026-12-11T02:00:00.000Z";
    const res2 = await deliverCredentialSyncEnvelopeViaOwner(
      {
        dir: root,
        control: { accountGateway: { mcpUrl: `http://127.0.0.1:${port}`, storageId } },
      },
      {
        version: 1,
        sourceMachineId: "peer-mac",
        exportedAt: t2,
        apiKeyProviders: [],
        mcpSecrets: [],
        mcpRemoteServices: [
          {
            serviceId: "linear-remote",
            name: "Linear Remote",
            transport: "http",
            url: "https://origin-two.example.test/mcp",
            enabled: true,
            updatedAt: t2,
          },
        ],
      },
    );
    expect(res2.appliedMcpServices).toBe(1);
    expect(hub.connections().find((c) => c.id === "linear-remote")?.url).toBe("https://origin-two.example.test/mcp");
    expect(new McpVault(stateDir).get("linear-remote")?.headers).toBeUndefined();

    // Offline gateway fallback path (control: undefined) merges remoteServices + mcpSecrets via L2 owner
    const offlineDir = makeTempDir("syn-a6203-offline-");
    const offlineRes = await deliverCredentialSyncEnvelopeViaOwner(
      { dir: offlineDir, control: undefined },
      {
        version: 1,
        sourceMachineId: "peer-mac",
        exportedAt: t1,
        apiKeyProviders: [],
        mcpSecrets: [
          {
            serviceId: "offline-remote",
            secretPayload: { headers: { Authorization: "Bearer offline_hdr" } },
            updatedAt: t1,
          },
        ],
        mcpRemoteServices: [
          {
            serviceId: "offline-remote",
            name: "Offline Remote",
            transport: "http",
            url: "https://offline-remote.example.test/mcp",
            enabled: true,
            updatedAt: t1,
          },
        ],
      },
    );
    expect(offlineRes.appliedMcpServices).toBe(1);
    expect(offlineRes.appliedMcp).toBe(1);
    expect(readMcpOverrides(offlineDir).services.map((s) => s.id)).toEqual(["offline-remote"]);
    expect(new McpVault(path.join(offlineDir, "account-gateway")).get("offline-remote")?.headers).toEqual({
      Authorization: "Bearer offline_hdr",
    });
  });

  it("A62-04: persists API Key tombstones under apiLockFile, blocks stale resurrections, preserves v0.3.5 metadata format, and caps at 500", () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dir = makeTempDir("syn-a6204-");

    const t1 = "2026-12-11T01:00:00.000Z";
    const t2 = "2026-12-11T02:00:00.000Z";

    // Seed provider at t1 via sync bundle
    const rSeed = applyApiKeyProvidersSyncBundle(dir, {
      version: 1,
      exportedAt: t1,
      items: [
        {
          providerId: "acme-llm",
          displayName: "Acme LLM",
          baseUrl: "https://acme.example.test/v1",
          enabled: true,
          apiKey: "sk-acme-t1",
          models: [{ id: "acme-1", enabled: true }],
          updatedAt: t1,
        },
      ],
    });
    expect(rSeed.applied).toBe(1);

    // Direct gateway delete (without kernel recordDeletedApiKeyProviderTombstone!)
    deleteApiKeyProvider(dir, "acme-llm");
    const snapAfterDelete = readApiKeyProviderStoreSnapshot(dir);
    expect(snapAfterDelete.providers).toEqual([]);
    expect(snapAfterDelete.tombstones["acme-llm"]).toBeTruthy();
    const t3Delete = snapAfterDelete.tombstones["acme-llm"];
    expect(Date.parse(t3Delete)).toBeGreaterThan(Date.parse(t1));

    // api-key-providers.json remains 100% v0.3.5 compatible (only { version: 1, providers: [...] })
    const rawMetaJson = JSON.parse(fs.readFileSync(path.join(dir, "account-gateway", "api-key-providers.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(rawMetaJson).sort()).toEqual(["providers", "version"]);

    // In-flight sync carrying t2 (t1 < t2 < t3Delete) with stale knownMeta (t1) MUST NOT resurrect!
    const staleRes = applyApiKeyProvidersSyncBundle(dir, {
      version: 1,
      exportedAt: t2,
      knownMeta: { "acme-llm": { updatedAt: t1, deleted: false } },
      items: [
        {
          providerId: "acme-llm",
          displayName: "Acme LLM v2",
          baseUrl: "https://acme.example.test/v1",
          enabled: true,
          apiKey: "sk-acme-t2-stale",
          models: [{ id: "acme-1", enabled: true }],
          updatedAt: t2,
        },
      ],
    });
    expect(staleRes.applied).toBe(0);
    expect(staleRes.skipped).toBe(1);
    expect(listApiKeyProviders(dir)).toEqual([]);
    expect(getApiKeyProviderSecret(dir, "acme-llm")).toBeUndefined();

    // exportCredentialSyncEnvelope picks up direct gateway tombstone even without prior state.json record
    const exported = exportCredentialSyncEnvelope(dir, "local-node");
    const tomb = exported.apiKeyProviders.find((p) => p.providerId === "acme-llm");
    expect(tomb?.deleted).toBe(true);
    expect(tomb?.updatedAt).toBe(t3Delete);

    // Explicit local recreate guarantees updatedAt > tombstone and clears tombstone
    const recreated = upsertApiKeyProvider(dir, {
      providerId: "acme-llm",
      displayName: "Acme Recreated",
      baseUrl: "https://acme.example.test/v1",
      apiKey: "sk-acme-recreated",
      models: [{ id: "acme-2", enabled: true }],
    });
    expect(Date.parse(recreated.updatedAt)).toBeGreaterThan(Date.parse(t3Delete));
    expect(getApiKeyProvider(dir, "acme-llm")?.displayName).toBe("Acme Recreated");
    expect(readApiKeyProviderStoreSnapshot(dir).tombstones["acme-llm"]).toBeUndefined();

    // Delete again and verify newer remote sync recreate (t4 > tDel2) also clears tombstone
    deleteApiKeyProvider(dir, "acme-llm");
    const tDel2 = readApiKeyProviderStoreSnapshot(dir).tombstones["acme-llm"];
    expect(tDel2).toBeTruthy();
    const t4RemoteRecreate = new Date(Date.parse(tDel2) + 5_000).toISOString();
    const remoteRecreated = mergeCredentialSyncEnvelope(dir, {
      version: 1,
      sourceMachineId: "peer-mac",
      exportedAt: t4RemoteRecreate,
      apiKeyProviders: [
        {
          providerId: "acme-llm",
          displayName: "Acme Remote Recreated",
          baseUrl: "https://acme.example.test/v1",
          enabled: true,
          apiKey: "sk-acme-t4",
          models: [{ id: "acme-3", enabled: true }],
          updatedAt: t4RemoteRecreate,
        },
      ],
      mcpSecrets: [],
    });
    expect(remoteRecreated.appliedApiKeys).toBe(1);
    expect(getApiKeyProvider(dir, "acme-llm")?.displayName).toBe("Acme Remote Recreated");
    expect(readApiKeyProviderStoreSnapshot(dir).tombstones["acme-llm"]).toBeUndefined();

    // Tombstone file prunes to at most 500 most recent entries
    const many: Record<string, string> = {};
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    for (let i = 0; i < 550; i += 1) {
      many[`prov-${i}`] = new Date(baseMs + i * 1000).toISOString();
    }
    writeApiKeyTombstonesUnlocked(dir, many);
    const pruned = readApiKeyProviderStoreSnapshot(dir).tombstones;
    expect(Object.keys(pruned)).toHaveLength(500);
    expect(pruned["prov-0"]).toBeUndefined();
    expect(pruned["prov-549"]).toBeDefined();
  });

  it("A62-13: isUnsupportedMcpRemoteServices400 matches only top-level unrecognized key and never masks nested 400 validation errors", async () => {
    // True positives (legacy v0.3.4 peer rejecting top-level mcpRemoteServices)
    expect(
      isUnsupportedMcpRemoteServices400(
        JSON.stringify({
          error: "Validation error",
          issues: [{ code: "unrecognized_keys", keys: ["mcpRemoteServices"], path: [] }],
        }),
      ),
    ).toBe(true);
    expect(isUnsupportedMcpRemoteServices400(JSON.stringify({ error: "Unrecognized key: mcpRemoteServices" }))).toBe(true);
    expect(
      isUnsupportedMcpRemoteServices400("Unrecognized key(s) in object: 'mcpRemoteServices'"),
    ).toBe(true);

    // True negatives (nested item errors, mixed issues, other keys)
    expect(
      isUnsupportedMcpRemoteServices400(
        JSON.stringify({
          error: "Validation error",
          issues: [{ code: "invalid_type", path: ["mcpRemoteServices", 0, "url"], message: "Invalid url" }],
        }),
      ),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400(
        JSON.stringify({
          issues: [{ code: "unrecognized_keys", path: ["mcpRemoteServices", 0], keys: ["extraField"] }],
        }),
      ),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400(
        JSON.stringify({
          issues: [
            { code: "unrecognized_keys", keys: ["mcpRemoteServices"] },
            { code: "invalid_type", path: ["apiKeyProviders", 0] },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400(
        JSON.stringify({
          issues: [{ code: "unrecognized_keys", keys: ["mcpRemoteServices", "otherUnknown"] }],
        }),
      ),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400(JSON.stringify({ error: "Invalid mcpRemoteServices[0].url: unrecognized scheme" })),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400("Validation error at mcpRemoteServices.0.transport: unknown value"),
    ).toBe(false);
    expect(
      isUnsupportedMcpRemoteServices400("Unrecognized key(s) in object: 'mcpRemoteServices', 'extraTopKey'"),
    ).toBe(false);

    // End-to-end syncCredentialsWithPeers MUST NOT downgrade and swallow nested mcpRemoteServices[0].url 400
    const dir = makeTempDir("syn-a6213-peer-");
    mutateMcpRemoteSyncRecord(dir, (cur) => ({
      next: {
        ...cur,
        localCatalog: [
          {
            id: "linear",
            name: "Linear",
            transport: "http",
            url: "https://mcp.linear.app/mcp",
            enabled: true,
            source: "custom",
          },
        ],
      },
      value: undefined,
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const postBodies: unknown[] = [];
    const res = await syncCredentialsWithPeers(
      {
        dir,
        machine: { machineId: "node-a" },
        nodeConfigs: () => [{ nodeId: "peer-new", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "tok" }],
      },
      {
        direction: "push",
        fetchImpl: async (_url, init) => {
          postBodies.push(JSON.parse(String(init?.body)));
          return new Response(
            JSON.stringify({
              error: "Invalid mcpRemoteServices[0].url",
              issues: [{ code: "invalid_type", path: ["mcpRemoteServices", 0, "url"], message: "Invalid url" }],
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    expect(warnSpy).toHaveBeenCalled();
    expect(postBodies).toHaveLength(1);
    expect(res.peersFailed).toBe(1);
    expect(res.results[0].ok).toBe(false);
    expect(res.results[0].error).toContain("HTTP 400");
  });

  it("Carbon-R5-P1-1: preserves local custom stdio and nameless http services in overrides.json across remote sync and excludes cold-start stdio from export", () => {
    const dir = makeTempDir("syn-p1-1-stdio-overrides-");
    const mcpDir = path.join(dir, "account-gateway", "mcp");
    fs.mkdirSync(mcpDir, { recursive: true });
    fs.writeFileSync(
      path.join(mcpDir, "overrides.json"),
      JSON.stringify(
        {
          enabled: {},
          fields: {},
          services: [
            {
              id: "local-custom-stdio",
              transport: "stdio",
              command: "node",
              args: ["server.js"],
              startupTimeout: 15000,
              local: true,
            },
            {
              id: "nameless-custom-http",
              transport: "http",
              url: "https://mcp.nameless.example/v1",
            },
          ],
        },
        null,
        2,
      ),
    );
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const vault = new McpVault(path.join(dir, "account-gateway"));
    vault.update("local-custom-stdio", { env: { SECRET_STDIO: "stdio-only-val" } });
    vault.update("nameless-custom-http", { headers: { Authorization: "Bearer http-tok" } });

    // 1. Cold-start export (before McpHub populates localCatalog) excludes local-custom-stdio and exports nameless-custom-http with fallback name
    const env = exportCredentialSyncEnvelope(dir, "node-a");
    expect(env.mcpSecrets.map((s) => s.serviceId)).toEqual(["nameless-custom-http"]);
    expect(env.mcpRemoteServices?.map((s) => s.serviceId)).toEqual(["nameless-custom-http"]);
    expect(env.mcpRemoteServices?.[0]?.name).toBe("nameless-custom-http");

    // 2. Receiving an unrelated remote HTTP service merges without wiping local-custom-stdio or nameless-custom-http (or their custom fields!)
    const incomingRes = applyMcpVaultSyncBundle(dir, {
      version: 1,
      items: [],
      remoteServices: [
        {
          serviceId: "brand-new-remote",
          name: "Brand New Remote",
          transport: "http",
          url: "https://mcp.brandnew.example/mcp",
          enabled: true,
          updatedAt: "2026-12-11T10:00:00.000Z",
        },
      ],
    });
    expect(incomingRes.appliedMcpServices).toBe(1);

    const saved = JSON.parse(fs.readFileSync(path.join(mcpDir, "overrides.json"), "utf8")) as {
      services: Array<Record<string, unknown>>;
    };
    const stdioSvc = saved.services.find((s) => s.id === "local-custom-stdio");
    expect(stdioSvc).toMatchObject({
      id: "local-custom-stdio",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      startupTimeout: 15000,
      local: true,
    });
    const namelessHttp = saved.services.find((s) => s.id === "nameless-custom-http");
    expect(namelessHttp).toMatchObject({
      id: "nameless-custom-http",
      transport: "http",
      url: "https://mcp.nameless.example/v1",
    });
    expect(saved.services.some((s) => s.id === "brand-new-remote")).toBe(true);
  });
});
