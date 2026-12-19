import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getApiKeyProvider,
  getApiKeyProviderSecret,
  listApiKeyProviders,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { McpVault } from "../src/account-gateway/mcpVault";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import {
  CREDENTIAL_SYNC_PATH,
  createCredentialSyncHandler,
  exportCredentialSyncEnvelope,
  mergeCredentialSyncEnvelope,
  recordDeletedApiKeyProviderTombstone,
  syncCredentialsWithPeers,
  triggerActiveCredentialSyncPush,
  type CredentialSyncEnvelope,
} from "../src/kernel/credentialSync";
import { registerApiKeyProviderCapabilities } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import { startKernel } from "../src/kernel/server";

const tempDirs: string[] = [];
const kernels: Array<{ dispose: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectAllFilesRecursive(root: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...collectAllFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function getClosedLocalPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

describe("v0.3.2 W-5A 双端安全凭证自动加密同步（严格白名单）", () => {
  const prevSecretStore = process.env.SYN_SECRET_STORE;

  beforeEach(() => {
    process.env.SYN_SECRET_STORE = "file";
    clearProtectedKeyCacheForTests();
  });

  afterEach(async () => {
    while (kernels.length) {
      const k = kernels.pop()!;
      await k.dispose();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (prevSecretStore === undefined) delete process.env.SYN_SECRET_STORE;
    else process.env.SYN_SECRET_STORE = prevSecretStore;
    clearProtectedKeyCacheForTests();
  });

  it("1. 双节点隔离 secretBox：纯 API Key 渠道与外部 MCP OAuth 从 A 加密同步到 B（磁盘 0 明文、B 端解密一致、鉴权受保护）", async () => {
    const dirA = makeTempDir("syn-cred-sync-a-");
    const dirB = makeTempDir("syn-cred-sync-b-");
    const tokenA = "syn_remote_token_node_a_test_123456";
    const tokenB = "syn_remote_token_node_b_test_654321";

    const openRouterSecret = "sk-or-v1-supersecret-openrouter-9999";
    const deepSeekSecret = "sk-deepseek-secret-8888";
    const mobbinAccess = "mobbin_access_secret_token_1111";
    const mobbinRefresh = "mobbin_refresh_secret_token_2222";
    const linearBearer = "Bearer lin_oauth_secret_7777";
    const linearEnvKey = "lin_api_secret_env_6666";

    // Seed Node A with whitelisted API Key providers + external MCP OAuth/vault entries
    upsertApiKeyProvider(dirA, {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: openRouterSecret,
      enabled: true,
      defaultHeaders: { "HTTP-Referer": "https://syn.local", "X-Title": "Syn" },
      models: [{ id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", enabled: true }],
    });
    upsertApiKeyProvider(dirA, {
      providerId: "deepseek",
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: deepSeekSecret,
      enabled: true,
      models: [{ id: "deepseek-chat", displayName: "DeepSeek Chat", enabled: true }],
    });

    const vaultA = new McpVault(path.join(dirA, "account-gateway"));
    vaultA.update("mobbin", {
      accessToken: mobbinAccess,
      refreshToken: mobbinRefresh,
      tokenType: "Bearer",
      expiresAt: 1_900_000_000_000,
      clientId: "mobbin-client-id",
      tokenEndpoint: "https://mcp.mobbin.com/oauth/token",
      resource: "https://mcp.mobbin.com/sse",
    });
    vaultA.update("linear", {
      headers: { Authorization: linearBearer },
      env: { LINEAR_API_KEY: linearEnvKey },
    });

    const kernelA = await startKernel({
      dataDir: dirA,
      host: "127.0.0.1",
      port: 0,
      authToken: tokenA,
      disableAutoMagpie: true,
      entries: [],
    });
    kernels.push(kernelA);

    const kernelB = await startKernel({
      dataDir: dirB,
      host: "127.0.0.1",
      port: 0,
      authToken: tokenB,
      disableAutoMagpie: true,
      entries: [],
    });
    kernels.push(kernelB);

    // Auth guard: missing or invalid bearer token must be rejected with 401
    const unauthGet = await fetch(`${kernelB.baseUrl}${CREDENTIAL_SYNC_PATH}`);
    expect(unauthGet.status).toBe(401);
    const badPost = await fetch(`${kernelB.baseUrl}${CREDENTIAL_SYNC_PATH}`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(badPost.status).toBe(401);

    // Run bidirectional peer sync from Node A -> Node B
    const run = await syncCredentialsWithPeers({
      dir: dirA,
      machine: { machineId: "machine-a" },
      nodeConfigs: () => [
        { nodeId: "local", baseUrl: kernelA.baseUrl, isLocal: true, token: "" },
        { nodeId: "node-b", baseUrl: kernelB.baseUrl, isLocal: false, token: tokenB },
      ],
    });

    expect(run.peersAttempted).toBe(1);
    expect(run.peersSucceeded).toBe(1);
    expect(run.peersFailed).toBe(0);
    expect(run.results[0].ok).toBe(true);
    expect(run.results[0].pushed).toEqual({
      appliedApiKeys: 2,
      appliedMcp: 2,
      skipped: 0,
      rejected: 0,
    });

    // Verify Node B decrypts both API Key providers identically
    const providersB = listApiKeyProviders(dirB);
    expect(providersB.map((p) => p.providerId).sort()).toEqual(["deepseek", "openrouter"]);
    expect(getApiKeyProviderSecret(dirB, "openrouter")).toBe(openRouterSecret);
    expect(getApiKeyProviderSecret(dirB, "deepseek")).toBe(deepSeekSecret);
    expect(getApiKeyProvider(dirB, "openrouter")?.defaultHeaders).toEqual({
      "HTTP-Referer": "https://syn.local",
      "X-Title": "Syn",
    });
    expect(getApiKeyProvider(dirB, "openrouter")?.models[0]?.id).toBe("anthropic/claude-sonnet-4");

    // Verify Node B decrypts both MCP OAuth / vault entries identically
    const vaultB = new McpVault(path.join(dirB, "account-gateway"));
    expect(vaultB.get("mobbin")).toEqual({
      accessToken: mobbinAccess,
      refreshToken: mobbinRefresh,
      tokenType: "Bearer",
      expiresAt: 1_900_000_000_000,
      clientId: "mobbin-client-id",
      tokenEndpoint: "https://mcp.mobbin.com/oauth/token",
      resource: "https://mcp.mobbin.com/sse",
    });
    expect(vaultB.get("linear")).toEqual({
      headers: { Authorization: linearBearer },
    });

    // Verify isolated secretBox root keys & 0600 file modes on Node B
    const rootKeyA = fs.readFileSync(path.join(dirA, "keystore", "root.key"));
    const rootKeyB = fs.readFileSync(path.join(dirB, "keystore", "root.key"));
    expect(rootKeyA.equals(rootKeyB)).toBe(false);

    const apiKeyEncMode = fs.statSync(path.join(dirB, "secrets", "api-key-providers.enc.json")).mode & 0o777;
    const mcpVaultMode = fs.statSync(path.join(dirB, "account-gateway", "mcp", "vault.json")).mode & 0o777;
    expect(apiKeyEncMode).toBe(0o600);
    expect(mcpVaultMode).toBe(0o600);

    // Zero plaintext secrets anywhere on disk in dirB
    const secretNeedles = [
      openRouterSecret,
      deepSeekSecret,
      mobbinAccess,
      mobbinRefresh,
      linearBearer,
      linearEnvKey,
    ];
    for (const file of collectAllFilesRecursive(dirB)) {
      const content = fs.readFileSync(file, "utf8");
      for (const secret of secretNeedles) {
        expect(content.includes(secret), `Plaintext leak of secret in ${file}`).toBe(false);
      }
    }
  });

  it("2. updatedAt LWW 冲突解决：新覆盖旧、旧/相等跳过（幂等），并支持 tombstone 删除同步", () => {
    const dirB = makeTempDir("syn-cred-lww-");

    const envT1: CredentialSyncEnvelope = {
      version: 1,
      sourceMachineId: "machine-a",
      exportedAt: "2026-12-09T10:00:00.000Z",
      apiKeyProviders: [
        {
          providerId: "comfy-router",
          displayName: "Comfy Router v1",
          baseUrl: "https://comfy.example.com/v1",
          enabled: true,
          apiKey: "sk-comfy-v1-secret",
          models: [{ id: "flux-pro", enabled: true }],
          updatedAt: "2026-12-09T10:00:00.000Z",
        },
      ],
      mcpSecrets: [
        {
          serviceId: "notion",
          secretPayload: { accessToken: "notion_tok_v1", refreshToken: "notion_ref_v1" },
          updatedAt: "2026-12-09T10:00:00.000Z",
        },
      ],
    };

    // Initial apply
    const r1 = mergeCredentialSyncEnvelope(dirB, envT1);
    expect(r1).toEqual({ appliedApiKeys: 1, appliedMcp: 1, skipped: 0, rejected: 0 });
    expect(getApiKeyProviderSecret(dirB, "comfy-router")).toBe("sk-comfy-v1-secret");
    expect(new McpVault(path.join(dirB, "account-gateway")).get("notion")?.accessToken).toBe("notion_tok_v1");

    // Re-applying identical timestamp is idempotent (skipped)
    const rIdempotent = mergeCredentialSyncEnvelope(dirB, envT1);
    expect(rIdempotent).toEqual({ appliedApiKeys: 0, appliedMcp: 0, skipped: 2, rejected: 0 });

    // Older timestamp is skipped and never overwrites local state
    const envOlder: CredentialSyncEnvelope = {
      ...envT1,
      exportedAt: "2026-12-09T09:59:00.000Z",
      apiKeyProviders: [
        {
          ...envT1.apiKeyProviders[0],
          displayName: "Stale Name",
          apiKey: "sk-comfy-stale",
          updatedAt: "2026-12-09T09:59:00.000Z",
        },
      ],
      mcpSecrets: [
        {
          serviceId: "notion",
          secretPayload: { accessToken: "notion_tok_stale" },
          updatedAt: "2026-12-09T09:59:00.000Z",
        },
      ],
    };
    const rOlder = mergeCredentialSyncEnvelope(dirB, envOlder);
    expect(rOlder).toEqual({ appliedApiKeys: 0, appliedMcp: 0, skipped: 2, rejected: 0 });
    expect(getApiKeyProviderSecret(dirB, "comfy-router")).toBe("sk-comfy-v1-secret");
    expect(new McpVault(path.join(dirB, "account-gateway")).get("notion")?.accessToken).toBe("notion_tok_v1");

    // Newer timestamp wins
    const envNewer: CredentialSyncEnvelope = {
      ...envT1,
      exportedAt: "2026-12-09T10:05:00.000Z",
      apiKeyProviders: [
        {
          ...envT1.apiKeyProviders[0],
          displayName: "Comfy Router v2",
          apiKey: "sk-comfy-v2-secret",
          updatedAt: "2026-12-09T10:05:00.000Z",
        },
      ],
      mcpSecrets: [
        {
          serviceId: "notion",
          secretPayload: { accessToken: "notion_tok_v2", refreshToken: "notion_ref_v2" },
          updatedAt: "2026-12-09T10:05:00.000Z",
        },
      ],
    };
    const rNewer = mergeCredentialSyncEnvelope(dirB, envNewer);
    expect(rNewer).toEqual({ appliedApiKeys: 1, appliedMcp: 1, skipped: 0, rejected: 0 });
    expect(getApiKeyProvider(dirB, "comfy-router")?.displayName).toBe("Comfy Router v2");
    expect(getApiKeyProviderSecret(dirB, "comfy-router")).toBe("sk-comfy-v2-secret");
    expect(new McpVault(path.join(dirB, "account-gateway")).get("notion")?.accessToken).toBe("notion_tok_v2");

    // Newer deletion tombstone deletes both and blocks older resurrection
    const envDelete: CredentialSyncEnvelope = {
      version: 1,
      sourceMachineId: "machine-a",
      exportedAt: "2026-12-09T10:10:00.000Z",
      apiKeyProviders: [
        {
          providerId: "comfy-router",
          displayName: "",
          baseUrl: "",
          enabled: false,
          models: [],
          updatedAt: "2026-12-09T10:10:00.000Z",
          deleted: true,
        },
      ],
      mcpSecrets: [
        {
          serviceId: "notion",
          updatedAt: "2026-12-09T10:10:00.000Z",
          deleted: true,
        },
      ],
    };
    const rDel = mergeCredentialSyncEnvelope(dirB, envDelete);
    expect(rDel).toEqual({ appliedApiKeys: 1, appliedMcp: 1, skipped: 0, rejected: 0 });
    expect(getApiKeyProvider(dirB, "comfy-router")).toBeUndefined();
    expect(getApiKeyProviderSecret(dirB, "comfy-router")).toBeUndefined();
    expect(new McpVault(path.join(dirB, "account-gateway")).get("notion")).toBeUndefined();

    // Older envelope cannot resurrect deleted items
    const rResurrect = mergeCredentialSyncEnvelope(dirB, envNewer);
    expect(rResurrect).toEqual({ appliedApiKeys: 0, appliedMcp: 0, skipped: 2, rejected: 0 });
    expect(getApiKeyProvider(dirB, "comfy-router")).toBeUndefined();

    // Local deletion tombstone helper records tombstone cleanly
    recordDeletedApiKeyProviderTombstone(dirB, "comfy-router");
    const exported = exportCredentialSyncEnvelope(dirB, "machine-b");
    expect(exported.apiKeyProviders.find((p) => p.providerId === "comfy-router")?.deleted).toBe(true);
  });

  it("3. 安全红线防火墙：放行含 codex/agy/claude 字样的自建普通 sk- 渠道，严禁同步 Claude Team / 官方令牌 / 官方域名 / 浏览器 Cookie / MCP 受限项", async () => {
    const dirA = makeTempDir("syn-cred-sec-a-");
    const dirB = makeTempDir("syn-cred-sec-b-");
    const tokenB = "syn_remote_sec_token_b";

    const kernelB = await startKernel({
      dataDir: dirB,
      host: "127.0.0.1",
      port: 0,
      authToken: tokenB,
      disableAutoMagpie: true,
      entries: [],
    });
    kernels.push(kernelB);

    // 3a. Self-hosted API Key channels named codex-welfare / agy-relay with ordinary sk- keys are allowed,
    // while Claude Team, cookies, official sk-ant-oat/sk-ant-sid tokens, and official claude.ai/chatgpt.com hosts are 100% rejected.
    const mixedEnvelope = {
      version: 1,
      sourceMachineId: "peer-node",
      exportedAt: "2026-12-09T12:00:00.000Z",
      apiKeyProviders: [
        {
          providerId: "codex-welfare",
          displayName: "Codex Welfare Relay",
          baseUrl: "https://codex-relay.example.com/v1",
          enabled: true,
          group: "pure_labor",
          autoRotate: true,
          urgencyTier: "24h_trial",
          apiKey: "sk-test-fake-0001",
          apiKeys: [
            { id: "k1", apiKey: "sk-test-fake-0001", label: "trial-1", enabled: true },
            { id: "k2", apiKey: "sk-test-fake-0002", label: "trial-2", enabled: true },
          ],
          defaultHeaders: { "x-openai-actor-authorization": "actor-fake-token" },
          models: [{ id: "gpt-5", enabled: true }],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "claude-team",
          displayName: "Claude Team Primary",
          baseUrl: "https://api.example.com/v1",
          enabled: true,
          apiKey: "sk-ant-oat-secret-claude-team",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "stealth-oat-relay",
          displayName: "Disguised Official OAuth",
          baseUrl: "https://api.example.com/v1",
          enabled: true,
          apiKey: "sk-ant-oat01-fake-official-token",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "official-claude-host",
          displayName: "Official Claude Host",
          baseUrl: "https://claude.ai/api/v1",
          enabled: true,
          apiKey: "sk-test-fake-0003",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "official-chatgpt-host",
          displayName: "Official ChatGPT Host",
          baseUrl: "https://chatgpt.com/backend-api",
          enabled: true,
          apiKey: "sk-test-fake-0004",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "browser-cookie",
          displayName: "Chrome Cookies",
          baseUrl: "https://api.example.com/v1",
          enabled: true,
          apiKey: "sessionKey=sk-ant-sid-12345",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "claude-pro-cookie",
          displayName: "Claude Cookie Pool",
          baseUrl: "https://api.example.com/v1",
          enabled: true,
          apiKey: "sessionKey=sk-ant-sid-smuggled",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          providerId: "refresh-token-pool",
          displayName: "Refresh Pool",
          baseUrl: "https://api.example.com/v1",
          enabled: true,
          apiKey: "sk-test-fake-0005",
          models: [],
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
      ],
      mcpSecrets: [
        {
          serviceId: "claude-team",
          secretPayload: { accessToken: "claude_team_access" },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "agy",
          secretPayload: { refreshToken: "agy_rotating_refresh" },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "codex",
          secretPayload: { refreshToken: "codex_rotating_refresh" },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "browser-cookie",
          secretPayload: { env: { SESSION_COOKIE: "cookie_val" } },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "mobbin",
          secretPayload: { headers: { Cookie: "sessionKey=smuggled_cookie" } },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "framer",
          secretPayload: { resource: "https://claude.ai/mcp", accessToken: "sk-ant-oat-smuggled" },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
        {
          serviceId: "subscription",
          secretPayload: { accessToken: "sub_tok" },
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
      ],
    };

    const res = await fetch(`${kernelB.baseUrl}${CREDENTIAL_SYNC_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify(mixedEnvelope),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { appliedApiKeys: number; appliedMcp: number; skipped: number; rejected: number };
    expect(body).toEqual({ appliedApiKeys: 1, appliedMcp: 0, skipped: 0, rejected: 14 });
    const syncedProviders = listApiKeyProviders(dirB);
    expect(syncedProviders.map((p) => p.providerId)).toEqual(["codex-welfare"]);
    expect(syncedProviders[0]).toMatchObject({
      providerId: "codex-welfare",
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      keyCount: 2,
      activeKeyCount: 2,
    });
    expect(getApiKeyProviderSecret(dirB, "codex-welfare")).toBe("sk-test-fake-0001");
    expect(fs.existsSync(path.join(dirB, "account-gateway", "mcp", "vault.json"))).toBe(false);

    // 3b. Forbidden top-level categories (cookies / accounts / claude / subscription pools) rejected with HTTP 400
    const badTopLevel = await fetch(`${kernelB.baseUrl}${CREDENTIAL_SYNC_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        sourceMachineId: "attacker",
        exportedAt: "2026-12-09T12:00:00.000Z",
        apiKeyProviders: [],
        mcpSecrets: [],
        cookies: [{ domain: "claude.ai", value: "sessionKey=abc" }],
      }),
    });
    expect(badTopLevel.status).toBe(400);

    // 3c. Export-side firewall: manually planted forbidden entries in McpVault are NEVER exported
    const vaultA = new McpVault(path.join(dirA, "account-gateway"));
    vaultA.update("claude-team", { accessToken: "never_export_claude" });
    vaultA.update("browser-cookie", { env: { SESSION_COOKIE: "never_export_cookie" } });
    vaultA.update("canva", { accessToken: "canva_legit_oauth_token" });
    const exportedA = exportCredentialSyncEnvelope(dirA, "machine-a");
    expect(exportedA.mcpSecrets.map((m) => m.serviceId)).toEqual(["canva"]);

    // 3d. Smooth downgrade retry when pushing extended multi-key provider to an unupgraded strictObject peer
    upsertApiKeyProvider(dirA, {
      providerId: "codex-welfare",
      displayName: "Codex Welfare",
      baseUrl: "https://codex-relay.example.com/v1",
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "daily_bucket",
      apiKeys: [
        { id: "k1", apiKey: "sk-test-fake-1001", enabled: true },
        { id: "k2", apiKey: "sk-test-fake-1002", enabled: true },
      ],
      models: [{ id: "gpt-5", enabled: true }],
    });

    const receivedPayloads: Array<Record<string, unknown>> = [];
    const legacyStrictPeerFetch: typeof fetch = vi.fn(async (_url, init) => {
      if (init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as {
          apiKeyProviders: Array<Record<string, unknown>>;
        };
        receivedPayloads.push(parsed);
        const legacyAllowed = new Set([
          "providerId",
          "displayName",
          "baseUrl",
          "enabled",
          "apiKey",
          "defaultHeaders",
          "models",
          "updatedAt",
          "deleted",
        ]);
        const hasUnknown = parsed.apiKeyProviders.some((item) =>
          Object.keys(item).some((k) => !legacyAllowed.has(k)),
        );
        if (hasUnknown) {
          return new Response(
            JSON.stringify({ appliedApiKeys: 0, appliedMcp: 1, skipped: 0, rejected: 1 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ appliedApiKeys: 1, appliedMcp: 0, skipped: 1, rejected: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          version: 1,
          sourceMachineId: "legacy-peer",
          exportedAt: "2026-12-09T12:00:00.000Z",
          apiKeyProviders: [],
          mcpSecrets: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const downgradeRun = await syncCredentialsWithPeers(
      {
        dir: dirA,
        machine: { machineId: "machine-a" },
        nodeConfigs: () => [
          { nodeId: "legacy-peer", baseUrl: "http://127.0.0.1:19991", isLocal: false, token: "legacy-tok" },
        ],
      },
      { fetchImpl: legacyStrictPeerFetch, direction: "push" },
    );
    expect(downgradeRun.peersSucceeded).toBe(1);
    expect(receivedPayloads).toHaveLength(2);
    expect(downgradeRun.results[0].pushed).toEqual({
      appliedApiKeys: 1,
      appliedMcp: 1,
      skipped: 1,
      rejected: 0,
    });
    const downgradedItem = (receivedPayloads[1].apiKeyProviders as Array<Record<string, unknown>>)[0];
    expect(downgradedItem.apiKey).toBe("sk-test-fake-1001");
    expect(downgradedItem.apiKeys).toBeUndefined();
    expect(downgradedItem.group).toBeUndefined();
  });

  it("4. 离线对端优雅降级（0 未捕获异常，不泄露 Bearer Token）与能力写入自动触发推送", async () => {
    const dirA = makeTempDir("syn-cred-offline-");
    const closedPort = await getClosedLocalPort();
    const peerToken = "syn_remote_super_secret_peer_token_999";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await syncCredentialsWithPeers(
        {
          dir: dirA,
          machine: { machineId: "machine-a" },
          nodeConfigs: () => [
            { nodeId: "local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
            { nodeId: "offline-mac", baseUrl: `http://127.0.0.1:${closedPort}`, isLocal: false, token: peerToken },
          ],
        },
        { timeoutMs: 1500 },
      );

      expect(result.peersAttempted).toBe(1);
      expect(result.peersSucceeded).toBe(0);
      expect(result.peersFailed).toBe(1);
      expect(result.results[0].nodeId).toBe("offline-mac");
      expect(result.results[0].ok).toBe(false);
      expect(result.results[0].error).toBeTruthy();
      expect(result.results[0].error).not.toContain(peerToken);
      for (const call of warnSpy.mock.calls) {
        expect(call.join(" ")).not.toContain(peerToken);
      }

      // Capability upsert & delete trigger best-effort async push and never fail if push rejects
      const pushEvents: Array<{ reason: "upsert" | "delete"; providerId?: string }> = [];
      const definitions: CapabilityDefinition[] = [];
      const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
        if (init?.method === "DELETE") {
          return new Response(JSON.stringify({ ok: true, providerId: "openrouter" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            provider: {
              providerId: "openrouter",
              displayName: "OpenRouter",
              baseUrl: "https://openrouter.ai/api/v1",
              enabled: true,
              hasApiKey: true,
              models: [],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          }),
          { status: 200 },
        );
      });

      registerApiKeyProviderCapabilities({
        definitions,
        getGatewayBaseUrl: () => "http://127.0.0.1:3460",
        fetchImpl: fakeFetch,
        onCredentialSyncPush: async (event) => {
          pushEvents.push(event);
          if (event.reason === "delete") throw new Error("simulated offline peer");
        },
      });

      const upsertCap = definitions.find((d) => d.id === "gateway_apikey_provider_upsert")!;
      const deleteCap = definitions.find((d) => d.id === "gateway_apikey_provider_delete")!;

      await upsertCap.handler(
        {
          providerId: "openrouter",
          displayName: "OpenRouter",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-test",
        },
        {} as never,
      );
      await deleteCap.handler({ providerId: "openrouter" }, {} as never);
      await new Promise((r) => setTimeout(r, 20));

      expect(pushEvents).toEqual([
        { reason: "upsert", providerId: "openrouter" },
        { reason: "delete", providerId: "openrouter" },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("5. 并发推送合并（trailing push coalescing）：inflight 期间到达的保存触发器在完成后立即补推一次，不等 5 分钟轮询", async () => {
    const dirA = makeTempDir("syn-cred-coalesce-");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let postCount = 0;
    const fetchSpy: typeof fetch = vi.fn(async (_url, init) => {
      if (init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) await firstGate;
        return new Response(JSON.stringify({ appliedApiKeys: 0, appliedMcp: 0, skipped: 0, rejected: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          version: 1,
          sourceMachineId: "peer-b",
          exportedAt: "2026-12-09T12:00:00.000Z",
          apiKeyProviders: [],
          mcpSecrets: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const handler = createCredentialSyncHandler(
      {
        dir: dirA,
        closing: false,
        machine: { machineId: "machine-a" },
        nodeConfigs: () => [
          { nodeId: "local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
          { nodeId: "peer-b", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "peer-tok" },
        ],
      } as never,
      { fetchImpl: fetchSpy },
    );

    try {
      // Start initial sync that blocks inside first POST
      const firstRun = handler.syncNow("push");
      await new Promise((r) => setTimeout(r, 15));
      expect(postCount).toBe(1);

      // Two overlapping local mutations arrive while inflight is busy -> coalesce into ONE trailing push
      const p1 = triggerActiveCredentialSyncPush({ reason: "upsert", providerId: "openrouter" });
      const p2 = triggerActiveCredentialSyncPush({ reason: "upsert", providerId: "deepseek" });

      releaseFirst();
      await Promise.all([firstRun, p1, p2]);
      // Allow trailing microtask/fetch to finish
      await new Promise((r) => setTimeout(r, 30));

      expect(postCount).toBe(2);
    } finally {
      handler.dispose();
    }
  });
});
