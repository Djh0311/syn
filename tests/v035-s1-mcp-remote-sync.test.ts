import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { McpHub, StdioMcpGuard } from "../src/account-gateway/mcpHub";
import { createMcpRouteHandler } from "../src/account-gateway/mcpRoutes";
import { McpVault } from "../src/account-gateway/mcpVault";
import { readMcpOverrides, readMcpRemoteSyncRecord } from "../src/infra/gateway/mcpRemoteSyncStore";
import {
  CREDENTIAL_SYNC_PATH,
  exportCredentialSyncEnvelope,
  mergeCredentialSyncEnvelope,
  syncCredentialsWithPeers,
} from "../src/kernel/credentialSync";
import { MCP_SERVICE_SUMMARIES } from "../src/kernel/mcpServiceSummaries";
import {
  SyncedMcpRemoteServiceItemSchema,
  validateSyncableRemoteMcpUrl,
} from "../src/shared/contracts/mcpRemoteSync";

function makeTempDir(prefix = "syn-v035-mcp-sync-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("v0.3.5-S1: MCP remote HTTP/SSE sync, zero-downtime hot reload & conflict alignment", () => {
  it("validateSyncableRemoteMcpUrl & SyncedMcpRemoteServiceItemSchema block insecure/private/credential URLs and stdio payloads", () => {
    expect(validateSyncableRemoteMcpUrl("https://mcp.example.test/mcp")).toMatchObject({
      ok: true,
      url: "https://mcp.example.test/mcp",
      origin: "https://mcp.example.test",
    });

    const badUrls = [
      "http://mcp.example.test/mcp",
      "https://user:pass@mcp.example.test/mcp",
      "https://mcp.example.test/mcp#frag",
      "https://localhost/mcp",
      "https://my-host.local/mcp",
      "https://svc.internal/mcp",
      "https://127.0.0.1/mcp",
      "https://10.0.0.5/mcp",
      "https://172.16.1.2/mcp",
      "https://192.168.1.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/mcp",
      "https://[fc00::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://mcp.example.test/mcp?api_key=abc",
      "https://mcp.example.test/mcp?token=xyz",
      "https://mcp.example.test/mcp?note=sk-proj-abcdefghijklmnop",
      "https://claude.ai/mcp",
    ];
    for (const url of badUrls) {
      expect(validateSyncableRemoteMcpUrl(url).ok, `Expected rejection for ${url}`).toBe(false);
    }

    expect(
      SyncedMcpRemoteServiceItemSchema.safeParse({
        serviceId: "runway",
        transport: "stdio",
        command: "npx",
        updatedAt: "2026-12-10T10:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("syncs remote HTTP services bidirectionally, prevents stdio tombstones, clears cross-origin headers, and aligns runway conflicts", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirA = makeTempDir("syn-mcp-a-");
    const dirB = makeTempDir("syn-mcp-b-");
    const lennyA = path.join(dirA, "lenny");
    const lennyB = path.join(dirB, "lenny");
    fs.mkdirSync(path.join(lennyA, "mcp/services"), { recursive: true });
    fs.mkdirSync(path.join(lennyB, "mcp/services"), { recursive: true });

    // Machine A has: cloudflare (http), magic-patterns (http), runway (http), granola (local stdio)
    fs.writeFileSync(
      path.join(lennyA, "mcp/services/cloudflare.json"),
      JSON.stringify({ id: "cloudflare", name: "Cloudflare", transport: "http", url: "https://mcp.cloudflare.example.test/mcp" }),
    );
    fs.writeFileSync(
      path.join(lennyA, "mcp/services/runway.json"),
      JSON.stringify({ id: "runway", name: "Runway", transport: "http", url: "https://mcp.runway.example.test/mcp" }),
    );
    fs.writeFileSync(
      path.join(lennyA, "mcp/services/granola.json"),
      JSON.stringify({ id: "granola", name: "Granola", transport: "stdio", command: "npx", args: ["-y", "granola-mcp"] }),
    );

    // Machine B has: runway (local stdio), nebius (local stdio)
    fs.writeFileSync(
      path.join(lennyB, "mcp/services/runway.json"),
      JSON.stringify({ id: "runway", name: "Runway", transport: "stdio", command: "node", args: ["-e", "1"] }),
    );
    fs.writeFileSync(
      path.join(lennyB, "mcp/services/nebius.json"),
      JSON.stringify({ id: "nebius", name: "Nebius", transport: "stdio", command: "nebius-mcp" }),
    );

    const hubA = new McpHub(lennyA, undefined, undefined, undefined, undefined, { stateDir: path.join(dirA, "account-gateway") });
    const hubB = new McpHub(lennyB, undefined, undefined, undefined, undefined, { stateDir: path.join(dirB, "account-gateway") });
    onTestFinished(() => {
      hubA.close();
      hubB.close();
    });

    // Save OAuth/secret for runway on A so B also gets it via mcpSecrets
    new McpVault(path.join(dirA, "account-gateway")).update("runway", {
      accessToken: "runway_oauth_token_1234",
      refreshToken: "runway_refresh_1234",
      tokenEndpoint: "https://auth.runway.example.test/token",
    });

    // Export from A: includes cloudflare & runway (http), excludes granola (stdio)
    const envA = exportCredentialSyncEnvelope(dirA, "machine-a");
    expect(envA.mcpRemoteServices?.map((s) => s.serviceId).sort()).toEqual(["cloudflare", "runway"]);

    // Merge A -> B: cloudflare added to B overrides.services, runway recorded as conflict without touching B's stdio or stdio vault entry!
    const mergeB = mergeCredentialSyncEnvelope(dirB, envA);
    expect(mergeB.appliedMcpServices).toBe(2);
    expect(mergeB.mcpConflicts).toBe(1);
    expect(mergeB.skipped).toBe(1);
    expect(new McpVault(path.join(dirB, "account-gateway")).get("runway")).toBeUndefined();
    expect(readMcpOverrides(dirB).services.map((s) => s.id)).toEqual(["cloudflare"]);
    expect(readMcpRemoteSyncRecord(dirB).conflicts.runway).toMatchObject({
      localTransport: "stdio",
      remoteTransport: "http",
      remoteUrl: "https://mcp.runway.example.test/mcp",
    });

    // Reload B: cloudflare appears, runway still stdio with transportConflict attached
    const reloadB = hubB.reloadFromDisk();
    expect(reloadB).toMatchObject({ ok: true, added: 1, conflicts: 1 });
    const runwayBefore = hubB.connections().find((c) => c.id === "runway")!;
    expect(runwayBefore.transport).toBe("stdio");
    expect(runwayBefore.transportConflict?.remoteTransport).toBe("http");

    // Export from B: runway is local stdio on B so MUST NOT emit deleted:true tombstone!
    const envB = exportCredentialSyncEnvelope(dirB, "machine-b");
    const runwayTombOnB = envB.mcpRemoteServices?.find((s) => s.serviceId === "runway");
    expect(runwayTombOnB).toBeUndefined();
    expect(envB.mcpRemoteServices?.find((s) => s.serviceId === "nebius")).toBeUndefined();

    // Align runway on B -> switches to http, clears conflict, and subsequent sync applies runway OAuth credentials
    const aligned = await hubB.alignRemoteService("runway");
    expect(aligned.transport).toBe("http");
    expect(aligned.transportConflict).toBeUndefined();
    const mergeBAfterAlign = mergeCredentialSyncEnvelope(dirB, envA);
    expect(mergeBAfterAlign.appliedMcp).toBe(1);
    expect(new McpVault(path.join(dirB, "account-gateway")).get("runway")?.accessToken).toBe("runway_oauth_token_1234");
    expect(readMcpRemoteSyncRecord(dirB).conflicts.runway).toBeUndefined();

    // Cross-origin URL change clears stale headers from McpVault before merging new secrets
    new McpVault(path.join(dirB, "account-gateway")).update("cloudflare", {
      headers: { Authorization: "Bearer old-cf-secret" },
    });
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    mergeCredentialSyncEnvelope(dirB, {
      version: 1,
      sourceMachineId: "machine-a",
      exportedAt: futureIso,
      apiKeyProviders: [],
      mcpSecrets: [],
      mcpRemoteServices: [
        {
          serviceId: "cloudflare",
          transport: "http",
          url: "https://new-origin.cloudflare.example.test/mcp",
          enabled: true,
          updatedAt: futureIso,
        },
      ],
    });
    expect(new McpVault(path.join(dirB, "account-gateway")).get("cloudflare")?.headers).toBeUndefined();
  });

  it("retries without mcpRemoteServices on HTTP 400 from legacy v0.3.4 peer and fires reloadMcpState on GET pull", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirA = makeTempDir("syn-v034-a-");
    const lennyA = path.join(dirA, "lenny");
    fs.mkdirSync(path.join(lennyA, "mcp/services"), { recursive: true });
    fs.writeFileSync(
      path.join(lennyA, "mcp/services/cloudflare.json"),
      JSON.stringify({ id: "cloudflare", name: "Cloudflare", transport: "http", url: "https://mcp.cloudflare.example.test/mcp" }),
    );
    const hubA = new McpHub(lennyA, undefined, undefined, undefined, undefined, { stateDir: path.join(dirA, "account-gateway") });
    onTestFinished(() => hubA.close());

    const pushBodies: Array<Record<string, unknown>> = [];
    const reloadSpy = vi.fn(async () => ({ ok: true }));
    const publishSpy = vi.fn();

    const run = await syncCredentialsWithPeers(
      {
        dir: dirA,
        machine: { machineId: "machine-a" },
        nodeConfigs: () => [{ nodeId: "legacy-peer", baseUrl: "http://100.64.0.10:3400", isLocal: false, token: "tok" }],
        control: { reloadMcpState: reloadSpy },
        publishGatewayMcp: publishSpy,
      },
      {
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith(CREDENTIAL_SYNC_PATH) && init?.method === "POST") {
            const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
            pushBodies.push(parsed);
            if ("mcpRemoteServices" in parsed) {
              return new Response(JSON.stringify({ error: "Unrecognized key: mcpRemoteServices" }), { status: 400 });
            }
            return new Response(JSON.stringify({ appliedApiKeys: 0, appliedMcp: 0, skipped: 0, rejected: 0 }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              version: 1,
              sourceMachineId: "legacy-peer",
              exportedAt: "2026-12-10T11:00:00.000Z",
              apiKeyProviders: [],
              mcpSecrets: [],
              mcpRemoteServices: [
                {
                  serviceId: "magic-patterns",
                  name: "Magic Patterns",
                  transport: "http",
                  url: "https://mcp.magicpatterns.example.test/mcp",
                  enabled: true,
                  updatedAt: "2026-12-10T11:00:00.000Z",
                },
              ],
            }),
            { status: 200 },
          );
        },
      },
    );

    expect(run.peersSucceeded).toBe(1);
    expect(pushBodies).toHaveLength(2);
    expect("mcpRemoteServices" in pushBodies[0]).toBe(true);
    expect("mcpRemoteServices" in pushBodies[1]).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("McpHub.reloadFromDisk keeps running stdio guard alive and /api/mcp/reload enforces 3-factor local auth", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-reload-auth-");
    const lenny = path.join(root, "lenny");
    const stateDir = path.join(root, "account-gateway");
    fs.mkdirSync(path.join(lenny, "mcp/services"), { recursive: true });
    fs.writeFileSync(
      path.join(lenny, "mcp/services/local-tool.json"),
      JSON.stringify({
        id: "local-tool",
        name: "Local Tool",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "process.stdin.on('data',d=>{const m=JSON.parse(d.toString());if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-03-26',capabilities:{}}})+'\\n')})"],
      }),
    );

    const hub = new McpHub(lenny, 5000, 5000, 5000, undefined, { stateDir, dataDir: root });
    onTestFinished(() => hub.close());

    const initReply = await hub.rpc({ serviceId: "local-tool", jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(initReply.result).toBeDefined();
    const guardBefore = (hub as unknown as { entries: Map<string, { guard?: StdioMcpGuard }> }).entries.get("local-tool")?.guard;
    expect(guardBefore?.running).toBe(true);

    // Adding a new remote service and reloading does NOT touch running stdio guard
    fs.writeFileSync(
      path.join(lenny, "mcp/services/extra-http.json"),
      JSON.stringify({ id: "extra-http", name: "Extra", transport: "http", url: "https://extra.example.test/mcp" }),
    );
    const routes = createMcpRouteHandler({
      stateDir,
      host: "127.0.0.1",
      hub,
      getMcpPort: () => 0,
      storageId: "storage-secret-123",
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

    const badStorage = await fetch(`http://127.0.0.1:${port}/api/mcp/reload`, {
      method: "POST",
      headers: { "x-syn-storage-id": "wrong" },
    });
    expect(badStorage.status).toBe(403);

    const browserCsrf = await fetch(`http://127.0.0.1:${port}/api/mcp/reload`, {
      method: "POST",
      headers: { "x-syn-storage-id": "storage-secret-123", origin: "http://evil.example.test" },
    });
    expect(browserCsrf.status).toBe(403);

    const okReload = await fetch(`http://127.0.0.1:${port}/api/mcp/reload`, {
      method: "POST",
      headers: { "x-syn-storage-id": "storage-secret-123" },
    });
    expect(okReload.status).toBe(200);
    expect(await okReload.json()).toMatchObject({ ok: true, added: 1 });
    const guardAfter = (hub as unknown as { entries: Map<string, { guard?: StdioMcpGuard }> }).entries.get("local-tool")?.guard;
    expect(guardAfter).toBe(guardBefore);
    expect(guardAfter?.running).toBe(true);
  });

  it("updates box summary to Simular Box 云端桌面与沙箱算力", () => {
    expect(MCP_SERVICE_SUMMARIES.box).toBe("Simular Box 云端桌面与沙箱算力");
  });
});
