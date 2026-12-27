import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CODEX_CLI_RS_ORIGINATOR,
  CODEX_CLI_RS_USER_AGENT,
  buildProviderRequestHeaders,
} from "../src/account-gateway/apiKeyProviderProxy";
import {
  getApiKeyProvider,
  getApiKeyProviderSecret,
  getApiKeyProviderSecretEntries,
  listApiKeyProviders,
  listEnabledApiKeyCatalogModels,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { startGateway, type Options } from "../src/account-gateway/server";
import {
  clearWelfarePoolRuntimeStateForTests,
  createApiKeyStreamObserver,
  getApiKeyCooldownUntilMs,
  isProviderMarkedResponsesUnsupported,
} from "../src/account-gateway/welfareLaborPool";
import {
  applyApiKeyProvidersSyncBundle,
  resolveCredentialStorePaths,
  stripApiKeyProvidersToLegacy9Fields,
} from "../src/infra/gateway/credentialBundleOwner";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { negotiateTurnModelAndEffort, resolveManagedModelStep } from "../src/kernel/agent/modelCatalog";
import { startLennySessionProxy } from "../src/kernel/agent/sessionLifecycle";
import type { EngineHost, Session } from "../src/kernel/agent/types";
import { syncCredentialsWithPeers } from "../src/kernel/credentialSync";
import { createGatewayDomain } from "../src/kernel/domains/gatewayDomain";
import { EventBus } from "../src/kernel/eventBus";
import {
   isApiKeyOrPureLaborCatalogModel,
  pickBtwFallbackModel,
} from "../src/kernel/modules/conversations";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { startKernel } from "../src/kernel/server";
import {
  buildApiKeysUpsertPayload,
  emptyApiKeyProviderForm,
  providerToFormKeyRows,
} from "../src/renderer/widgets/VendorModelList/ApiKeyProviderForm";
import {
  buildSandboxedSvgSrcDoc,
  extractSafeSvgMarkup,
} from "../src/renderer/widgets/VendorModelList/ApiKeyProviderVerifyBox";
import {
  BUILTIN_MODEL_BLIND_PROBES,
  evaluateBlindProbeOutput,
} from "../src/shared/contracts/modelBlindProbes";
import type { AcpModelDescriptor } from "../src/shared/protocol";
import type { Entry } from "../src/kernel/acpEntries";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGatewayFixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = makeTempDir("syn-astra-r1-gw-");
  const stateDir = join(dataDir, "account-gateway");
  const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
  return {
    paths,
    async start(options: Partial<Options> = {}) {
      const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, refreshMs: 0, onLog() {}, ...options });
      return { ...gw, url: `http://127.0.0.1:${gw.port}` };
    },
  };
}

interface CapturedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | string | undefined;
}

async function startStubHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, captured: CapturedReq) => void | Promise<void>,
) {
  const requests: CapturedReq[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> | string | undefined;
    if (raw) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        void err;
        body = raw;
      }
    }
    const captured: CapturedReq = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    requests.push(captured);
    await handler(req, res, captured);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return {
    origin: `http://127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
  };
}

function readUsageLines(stateDir: string): Array<Record<string, unknown>> {
  const usageFile = join(stateDir, "usage.jsonl");
  if (!fs.existsSync(usageFile)) return [];
  return fs
    .readFileSync(usageFile, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
});

afterEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
  vi.unstubAllEnvs();
});

describe("Wave 0.5 Astra R1 Regressions (P0-1, P1-1..5, P1-9..10, P2-1)", () => {
  it("P0-1a: /btw implicit fallback excludes lenny/apikey/* & pure_labor models and injects X-Syn-Sensitive-Project: 1 on sensitive projects", async () => {
    // Unit verification on pickBtwFallbackModel & isApiKeyOrPureLaborCatalogModel
    expect(isApiKeyOrPureLaborCatalogModel({ id: "lenny/apikey/pure-labor/gpt-5-mini" })).toBe(true);
    expect(isApiKeyOrPureLaborCatalogModel({ id: "apikey/openrouter/gpt-4o-mini" })).toBe(true);
    expect(isApiKeyOrPureLaborCatalogModel({ id: "lenny/custom-mini", api_key_group: "pure_labor" })).toBe(true);
    expect(isApiKeyOrPureLaborCatalogModel({ id: "lenny/gpt-5" })).toBe(false);

    // Even if pure-labor has "-mini" (lightweight match) while paid model does not, paid model wins
    expect(
      pickBtwFallbackModel([
        { id: "lenny/apikey/pure-labor/gpt-5-mini", api_key_group: "pure_labor" },
        { id: "lenny/gpt-5" },
      ])?.id,
    ).toBe("lenny/gpt-5");
    // When paid models are all offline and only pure-labor / apikey models exist, fallback returns undefined
    expect(
      pickBtwFallbackModel([
        { id: "lenny/apikey/pure-labor/gpt-5-mini", api_key_group: "pure_labor" },
        { id: "lenny/apikey/welfare-relay/claude-haiku-4-5", api_key_group: "pure_labor" },
      ]),
    ).toBeUndefined();

    // End-to-end kernel /btw reproduction on an ERP sensitive project
    vi.stubEnv("SYN_SECRET_STORE", "file");
    let catalogModels: Array<Record<string, unknown>> = [
      { id: "lenny/apikey/pure-labor/gpt-5-mini", api_key_group: "pure_labor" },
    ];
    const mockGw = await startStubHttpServer((_req, res, captured) => {
      if (captured.url === "/api/models/enabled") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: ["lenny/gpt-5"] }));
        return;
      }
      if (captured.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: catalogModels }));
        return;
      }
      if (captured.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [{ message: { content: "paid model safe btw answer" } }],
          }),
        );
        return;
      }
      res.writeHead(404).end("not found");
    });

    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    vi.stubEnv("SYN_OWN_GATEWAY_URL", mockGw.origin);
    vi.stubEnv("SYN_OWN_MCP_URL", mockGw.origin);
    const kernelDir = makeTempDir("syn-p01-btw-kernel-");
    const erpProjectDir = makeTempDir("syn-retail-erp-repo-");
    const token = "syn_tok_p01_btw_test_123456";
    const gwSvc = new GatewayService({
      dataDir: kernelDir,
      magpieConfigDir: kernelDir,
      lennyDir: kernelDir,
      ownGatewayUrl: mockGw.origin,
      ownMcpUrl: mockGw.origin,
      machine: { machineId: "p01-node", displayName: "P01", hostname: "p01", osKind: "linux" },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gwSvc.modelCatalog = async () => null;
    const kernel = await startKernel({
      dataDir: kernelDir,
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      disableAutoMagpie: true,
      gatewayService: gwSvc,
      entries: [
        {
          id: "lenny",
          label: "Lenny",
          command: "lenny",
          args: [],
          transport: "acp",
          installed: true,
          managedCatalog: false,
          capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "lenny/gpt-5", name: "GPT-5" }],
        },
      ],
    });
    onTestFinished(() => kernel.dispose());

    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const projRes = await fetch(`${kernel.baseUrl}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "retail-erp", cwd: erpProjectDir }),
    });
    expect(projRes.status).toBe(200);
    const project = (await projRes.json()) as { projectId: string };

    // Thread originally bound to lenny/gpt-5, which is now offline in /v1/models (only pure-labor mini remains!)
    const threadRes = await fetch(`${kernel.baseUrl}/api/threads`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ projectId: project.projectId, entryId: "lenny", modelId: "lenny/gpt-5" }),
    });
    expect(threadRes.status).toBe(200);
    const thread = (await threadRes.json()) as { threadId: string };

    const blockedBtw = await fetch(`${kernel.baseUrl}/api/threads/${thread.threadId}/btw`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ question: "订单表主键是什么？" }),
    });
    expect(blockedBtw.status).toBe(502);
    // Zero inference POST requests sent to pure-labor!
    expect(mockGw.requests.filter((r) => r.method === "POST")).toHaveLength(0);

    // Now restore a paid subscription model alongside pure-labor mini -> must pick paid model AND carry X-Syn-Sensitive-Project: 1
    catalogModels = [
      { id: "lenny/apikey/pure-labor/gpt-5-mini", api_key_group: "pure_labor" },
      { id: "lenny/claude-sonnet-4-5" },
    ];
    const okBtw = await fetch(`${kernel.baseUrl}/api/threads/${thread.threadId}/btw`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ question: "安全旁白提问" }),
    });
    const okBtwBody = await okBtw.text();
    expect({ status: okBtw.status, body: okBtwBody }).toEqual({
      status: 200,
      body: expect.stringContaining("paid model safe btw answer"),
    });
    const chatCalls = mockGw.requests.filter((r) => r.url === "/v1/chat/completions");
    expect(chatCalls).toHaveLength(1);
    expect((chatCalls[0].body as { model?: string })?.model).toBe("lenny/claude-sonnet-4-5");
    expect(chatCalls[0].headers["x-syn-sensitive-project"]).toBe("1");
  });

  it("P0-1b & P0-1c: gatewayDomain/modelCatalog implicit default excludes pure_labor, passes project sensitivity context, and startLennySessionProxy enforces X-Syn-Sensitive-Project: 1", async () => {
    const f = makeGatewayFixture();
    const relay = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "cmpl_1",
          choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        }),
      );
    });

    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-top",
      displayName: "Welfare Top",
      baseUrl: relay.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      apiKey: "sk-test-fake-p01-welfare",
      models: [{ id: "gpt-5", enabled: true }],
    });

    // [12-17 需求改版对齐]
    // 旧预期: pureOnlyModels[0].modelId === "lenny/apikey/pure-labor/gpt-5"
    // 新预期: 新增按序顺延聚合入口 lenny/apikey/pure-labor/auto 置顶，其后紧跟具体池模型 lenny/apikey/pure-labor/gpt-5。
    // 依据: commit d93714b (src/account-gateway/apiKeyProviders.ts + pureLaborCascade.ts)
    const pureOnlyModels = listEnabledApiKeyCatalogModels(f.paths.dataDir);
    expect(pureOnlyModels[0]?.modelId).toBe("lenny/apikey/pure-labor/auto");
    expect(pureOnlyModels[1]?.modelId).toBe("lenny/apikey/pure-labor/gpt-5");

    // 1) gatewayDomain.syncLenny & resolveManagedModel("lenny", undefined) must NOT pick pure_labor as implicit default
    const lennyEntry: Entry = {
      id: "lenny",
      label: "Lenny",
      command: "lenny",
      args: [],
      transport: "acp",
      installed: true,
      managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const catalogMap = new Map<string, Entry>([["lenny", lennyEntry]]);
    const gwDomain = createGatewayDomain({
      dir: f.paths.dataDir,
      machine: { machineId: "test-node-p01" } as never,
      settings: { get: () => ({}) } as never,
      commands: { registerModule() {} } as never,
      options: {
        entries: [lennyEntry],
        gatewayService: {
          getEnabledLennyModels: async () => pureOnlyModels,
        } as never,
      },
      db: { notifications: () => [], updateNotification: () => ({}) } as never,
      bus: new EventBus(() => undefined),
      isClosing: () => false,
      getCatalog: () => catalogMap,
      setCatalog: () => undefined,
      entry: (id) => catalogMap.get(id)!,
      descriptors: () => [],
      getEngine: () => ({ probe: async () => undefined }) as never,
      getTerminals: () => ({}) as never,
      getDeleting: () => new Set(),
      getJobs: () => ({ registerPeriodic() {} }) as never,
      getRenewals: () => undefined,
      getMemoryOptional: () => null,
      getUsageSummary: () => ({}) as never,
      usageRange: { parse: (v: unknown) => v } as never,
      notify: () => undefined,
    });
    onTestFinished(() => gwDomain.dispose());

    await gwDomain.syncLenny();
    expect(lennyEntry.probeError).toBeFalsy();
    expect(lennyEntry.models).toHaveLength(pureOnlyModels.length);
    expect(lennyEntry.defaultModelId).toBeUndefined();
    const implicitRes = await gwDomain.resolveManagedModel("lenny", undefined);
    expect(implicitRes.modelId).toBeUndefined();
    expect(implicitRes.status).toBe(404);

    // 2) resolveManagedModelStep & negotiateTurnModelAndEffort enforce project sensitivity context even if resolver returned pure_labor
    const fakeHost = {
      dir: f.paths.dataDir,
      getResolveManagedModel: () => async () => ({ modelId: "lenny/apikey/pure-labor/gpt-5" }),
      db: {
        project: () => ({ name: "billing-erp", cwd: "/srv/billing-erp" }),
      },
      meta: {
        safeSettings: () => ({ kbDir: "/data/private-kb" }),
      },
    } as unknown as EngineHost;

    await expect(
      resolveManagedModelStep(
        fakeHost,
        "lenny",
        undefined,
        undefined,
        undefined,
        "lenny",
        { ...lennyEntry, models: pureOnlyModels },
        { projectName: "billing-erp", projectCwd: "/srv/billing-erp", kbDir: "/data/private-kb" },
      ),
    ).rejects.toThrow(/纯苦力/);

    const fakeSession = {
      closing: false,
      sid: "sid-1",
      rpc: { call: vi.fn() },
    } as unknown as Session;
    await expect(
      negotiateTurnModelAndEffort(
        fakeHost,
        new Map(),
        "thread-erp-1",
        {
          threadId: "thread-erp-1",
          projectId: "proj-erp-1",
          entryId: "lenny",
          title: "ERP",
          status: "running",
          originKind: "user",
          archived: false,
          queuedCount: 0,
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          lastActivityAt: "2026-12-15T00:00:00.000Z",
        },
        { ...lennyEntry, models: pureOnlyModels, defaultModelId: "lenny/apikey/pure-labor/gpt-5" },
        fakeSession,
        undefined,
      ),
    ).rejects.toThrow(/纯苦力/);

    // 3) startLennySessionProxy strips spoofed x-syn-sensitive-project: 0 and injects X-Syn-Sensitive-Project: 1 -> real gateway blocks pure_labor with 403!
    const gw = await f.start();
    onTestFinished(() => gw.close());
    let sensitiveFlag = true;
    const sessionProxy = await startLennySessionProxy(gw.url, {
      threadId: "thread-erp-proxy",
      isSensitiveProject: () => sensitiveFlag,
      getActiveTrace: () => ({ turnId: "turn-p01-proxy" }),
    });
    onTestFinished(() => sessionProxy.close());

    const spoofedBlocked = await fetch(`${sessionProxy.origin}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-sensitive-project": "0",
      },
      body: JSON.stringify({
        model: "lenny/apikey/pure-labor/gpt-5",
        messages: [{ role: "user", content: "erp secret query" }],
      }),
    });
    expect(spoofedBlocked.status).toBe(403);
    const blockedBody = (await spoofedBlocked.json()) as { error?: { code?: string } };
    expect(blockedBody.error?.code).toBe("sensitive_project_blocked");
    expect(relay.requests).toHaveLength(0);

    // On a non-sensitive project, spoofed inbound x-syn-sensitive-project: 1 is stripped and pure_labor succeeds
    sensitiveFlag = false;
    const nonSensitiveOk = await fetch(`${sessionProxy.origin}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-sensitive-project": "1",
      },
      body: JSON.stringify({
        model: "lenny/apikey/pure-labor/gpt-5",
        messages: [{ role: "user", content: "public demo query" }],
      }),
    });
    expect(nonSensitiveOk.status).toBe(200);
    expect(relay.requests).toHaveLength(1);
  });

  it("P1-1: legacy single-key provider synthesizes key-1 on read, preserves original secret on batch append, and clears secrets when all rows are deleted", () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dataDir = makeTempDir("syn-p1-1-legacy-keys-");
    const storePaths = resolveCredentialStorePaths(dataDir);
    fs.mkdirSync(storePaths.gatewayDir, { recursive: true, mode: 0o700 });

    // Seed legacy single-key provider (stored as raw string secret "default" in secretBox) and strip keys/keyCount from raw metadata on disk
    upsertApiKeyProvider(dataDir, {
      providerId: "legacy-single",
      displayName: "Legacy Single Relay",
      baseUrl: "https://legacy-relay.example.com/v1",
      apiKey: "sk-legacy-original-0001",
      models: [{ id: "gpt-5", enabled: true }],
    });
    const rawOnDisk = JSON.parse(fs.readFileSync(storePaths.apiMetaFile, "utf8")) as {
      version: 1;
      providers: Array<Record<string, unknown>>;
    };
    delete rawOnDisk.providers[0].keys;
    delete rawOnDisk.providers[0].keyCount;
    delete rawOnDisk.providers[0].activeKeyCount;
    rawOnDisk.providers[0].keyHint = "sk-l...0001";
    fs.writeFileSync(storePaths.apiMetaFile, JSON.stringify(rawOnDisk), { mode: 0o600 });

    // 1) Read synthesizes keys: [{ id: "key-1", ... }]
    const loaded = getApiKeyProvider(dataDir, "legacy-single")!;
    expect(loaded.keys).toEqual([{ id: "key-1", keyHint: "sk-l...0001", enabled: true }]);
    expect(loaded.keyCount).toBe(1);
    expect(loaded.activeKeyCount).toBe(1);

    // 2) Frontend form loads key-1 and appends 2 batch keys -> original sk-legacy-original-0001 MUST be preserved!
    const editForm = {
      ...emptyApiKeyProviderForm(),
      editingId: loaded.providerId,
      providerId: loaded.providerId,
      displayName: loaded.displayName,
      baseUrl: loaded.baseUrl,
      keyRows: providerToFormKeyRows(loaded),
      batchKeysText: "sk-batch-added-0002 # 号2\nsk-batch-added-0003 # 号3",
      expectedUpdatedAt: loaded.updatedAt,
    };
    const appendPayload = buildApiKeysUpsertPayload(editForm);
    expect(appendPayload.apiKeys).toHaveLength(3);
    expect(appendPayload.apiKeys?.[0]).toMatchObject({ id: "key-1", enabled: true });

    const afterAppend = upsertApiKeyProvider(dataDir, {
      providerId: "legacy-single",
      displayName: loaded.displayName,
      baseUrl: loaded.baseUrl,
      ...appendPayload,
      expectedUpdatedAt: loaded.updatedAt,
    });
    expect(afterAppend.keyCount).toBe(3);
    expect(getApiKeyProviderSecretEntries(dataDir, "legacy-single")).toEqual([
      { id: "key-1", apiKey: "sk-legacy-original-0001" },
      { id: "key-2", apiKey: "sk-batch-added-0002" },
      { id: "key-3", apiKey: "sk-batch-added-0003" },
    ]);

    // 3) Metadata-only update (apiKeys: undefined) preserves all 3 keys
    const afterMetaOnly = upsertApiKeyProvider(dataDir, {
      providerId: "legacy-single",
      displayName: "Legacy Single Renamed",
      baseUrl: loaded.baseUrl,
      expectedUpdatedAt: afterAppend.updatedAt,
    });
    expect(afterMetaOnly.keyCount).toBe(3);
    expect(getApiKeyProviderSecretEntries(dataDir, "legacy-single")).toHaveLength(3);

    // 4) Deleting all key rows in edit mode produces { clearApiKey: true, apiKeys: [] } and wipes secrets cleanly
    const deletedAllRowsForm = {
      ...editForm,
      keyRows: [],
      batchKeysText: "",
      apiKey: "",
      expectedUpdatedAt: afterMetaOnly.updatedAt,
    };
    const clearPayload = buildApiKeysUpsertPayload(deletedAllRowsForm);
    expect(clearPayload).toEqual({ clearApiKey: true, apiKeys: [] });

    const afterClear = upsertApiKeyProvider(dataDir, {
      providerId: "legacy-single",
      displayName: "Legacy Single Cleared",
      baseUrl: loaded.baseUrl,
      apiKeys: [],
      expectedUpdatedAt: afterMetaOnly.updatedAt,
    });
    expect(afterClear.hasApiKey).toBe(false);
    expect(afterClear.keys).toBeUndefined();
    expect(getApiKeyProviderSecret(dataDir, "legacy-single")).toBeUndefined();
    expect(getApiKeyProviderSecretEntries(dataDir, "legacy-single")).toEqual([]);
  });

  it("P1-2 & P1-3: mixed-batch partial rejection triggers 9-field retry (with pure_labor enabled:false), propagates retry HTTP failures, and inbound 9-field sync preserves pure_labor & multi-keys", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirA = makeTempDir("syn-p12-p13-node-a-");

    // Seed 1 plain standard 9-field provider + 1 extended multi-key pure_labor provider
    upsertApiKeyProvider(dirA, {
      providerId: "plain-std",
      displayName: "Plain Standard",
      baseUrl: "https://plain-std.example.com/v1",
      apiKey: "sk-test-fake-plain-01",
      models: [{ id: "deepseek-chat", enabled: true }],
    });
    // Strip group from plain-std on disk so it has zero extended fields (accepted on 1st pass by strict legacy peer)
    const storePathsA = resolveCredentialStorePaths(dirA);
    const rawMetaA = JSON.parse(fs.readFileSync(storePathsA.apiMetaFile, "utf8")) as {
      version: 1;
      providers: Array<Record<string, unknown>>;
    };
    delete rawMetaA.providers[0].group;
    delete rawMetaA.providers[0].keys;
    delete rawMetaA.providers[0].keyCount;
    delete rawMetaA.providers[0].activeKeyCount;
    fs.writeFileSync(storePathsA.apiMetaFile, JSON.stringify(rawMetaA), { mode: 0o600 });

    upsertApiKeyProvider(dirA, {
      providerId: "welfare-pool-1",
      displayName: "Welfare Pool 1",
      baseUrl: "https://welfare-pool-1.example.com/v1",
      enabled: true,
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      apiKeys: [
        { id: "k1", apiKey: "sk-test-fake-w1", enabled: true, label: "卡1", urgencyTier: "24h_trial" },
        { id: "k2", apiKey: "sk-test-fake-w2", enabled: true, label: "卡2", urgencyTier: "daily_bucket" },
      ],
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Direct unit check on stripApiKeyProvidersToLegacy9Fields: pure_labor -> enabled:false, standard -> enabled:true
    const stripped = stripApiKeyProvidersToLegacy9Fields([
      {
        providerId: "std-1",
        displayName: "Std",
        baseUrl: "https://std.example.com/v1",
        enabled: true,
        group: "standard",
        models: [],
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        providerId: "pure-1",
        displayName: "Pure",
        baseUrl: "https://pure.example.com/v1",
        enabled: true,
        group: "pure_labor",
        models: [],
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    ]);
    expect(stripped[0].enabled).toBe(true);
    expect(stripped[1].enabled).toBe(false);

    // 1) Mixed batch against simulated strict 9-field legacy peer: 1st POST applies plain-std (appliedApiKeys: 1) & rejects welfare-pool-1 (rejected: 1)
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
    const legacyPeerStore = new Map<string, Record<string, unknown>>();
    const mixedPeerCalls: Array<Array<Record<string, unknown>>> = [];
    const mixedLegacyFetch: typeof fetch = vi.fn(async (_url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          apiKeyProviders: Array<Record<string, unknown>>;
        };
        mixedPeerCalls.push(body.apiKeyProviders);
        let applied = 0;
        let rejected = 0;
        for (const item of body.apiKeyProviders) {
          if (Object.keys(item).some((k) => !legacyAllowed.has(k))) {
            rejected += 1;
          } else {
            legacyPeerStore.set(String(item.providerId), item);
            applied += 1;
          }
        }
        return new Response(
          JSON.stringify({ appliedApiKeys: applied, appliedMcp: 0, skipped: 0, rejected }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const mixedRun = await syncCredentialsWithPeers(
      {
        dir: dirA,
        machine: { machineId: "node-a" },
        nodeConfigs: () => [
          { nodeId: "legacy-mixed-peer", baseUrl: "http://127.0.0.1:19981", isLocal: false, token: "tok" },
        ],
      },
      { fetchImpl: mixedLegacyFetch, direction: "push" },
    );
    expect(mixedRun.peersSucceeded).toBe(1);
    expect(mixedPeerCalls).toHaveLength(2);
    expect(mixedRun.results[0].pushed).toEqual({
      appliedApiKeys: 2,
      appliedMcp: 0,
      skipped: 0,
      rejected: 0,
    });
    // Legacy peer received downgraded welfare-pool-1 with enabled: false so sensitive projects on legacy peer are safe!
    expect(legacyPeerStore.get("welfare-pool-1")?.enabled).toBe(false);
    expect(legacyPeerStore.get("welfare-pool-1")?.apiKey).toBe("sk-test-fake-w1");

    // 2) When the downgrade retry returns HTTP 502, syncCredentialsWithPeers MUST fail instead of swallowing!
    let failCallSeq = 0;
    const retry502Fetch: typeof fetch = vi.fn(async () => {
      failCallSeq += 1;
      if (failCallSeq === 1) {
        return new Response(
          JSON.stringify({ appliedApiKeys: 1, appliedMcp: 0, skipped: 0, rejected: 1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { message: "Bad gateway on retry" } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    });
    const retryFailRun = await syncCredentialsWithPeers(
      {
        dir: dirA,
        machine: { machineId: "node-a" },
        nodeConfigs: () => [
          { nodeId: "legacy-fail-peer", baseUrl: "http://127.0.0.1:19982", isLocal: false, token: "tok" },
        ],
      },
      { fetchImpl: retry502Fetch, direction: "push" },
    );
    expect(retryFailRun.peersSucceeded).toBe(0);
    expect(retryFailRun.peersFailed).toBe(1);
    expect(retryFailRun.results[0].ok).toBe(false);
    expect(retryFailRun.results[0].error).toContain("HTTP 502 on push retry");

    // 3) Legacy 9-field peer refreshes models (advancing updatedAt, sending enabled:false & 1 key without group/apiKeys) -> Node A preserves pure_labor, enabled:true, and k2!
    const newerIso = new Date(Date.now() + 60_000).toISOString();
    const mergeRes = applyApiKeyProvidersSyncBundle(dirA, {
      version: 1,
      exportedAt: newerIso,
      items: [
        {
          providerId: "welfare-pool-1",
          displayName: "Welfare Pool 1 Refreshed",
          baseUrl: "https://welfare-pool-1.example.com/v1",
          enabled: false,
          apiKey: "sk-test-fake-w1",
          models: [
            { id: "gpt-5", enabled: true },
            { id: "gpt-5-mini", enabled: true },
          ],
          updatedAt: newerIso,
        },
      ],
    });
    expect(mergeRes.applied).toBe(1);

    const preserved = getApiKeyProvider(dirA, "welfare-pool-1")!;
    expect(preserved).toMatchObject({
      providerId: "welfare-pool-1",
      displayName: "Welfare Pool 1 Refreshed",
      enabled: true,
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      keyCount: 2,
      activeKeyCount: 2,
    });
    expect(preserved.models.map((m) => m.id)).toEqual(["gpt-5", "gpt-5-mini"]);
    expect(getApiKeyProviderSecretEntries(dirA, "welfare-pool-1")).toEqual([
      { id: "k1", apiKey: "sk-test-fake-w1" },
      { id: "k2", apiKey: "sk-test-fake-w2" },
    ]);
  });

  it("P1-4: single-model 404 does NOT poison station-wide responses_unsupported or key cooldown for sibling models, while direct standard channels always surface raw upstream 404", async () => {
    const f = makeGatewayFixture();

    // Station 1: supports /v1/responses for gpt-5-codex, returns 404 model_not_found for gpt-5-pro
    const station1 = await startStubHttpServer((_req, res, captured) => {
      const model = (captured.body as { model?: string } | undefined)?.model;
      if (captured.url === "/v1/responses" && model === "gpt-5-pro") {
        res.writeHead(404, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message: "The model `gpt-5-pro` does not exist or you do not have access to it.",
              type: "invalid_request_error",
              code: "model_not_found",
            },
          }),
        );
        return;
      }
      if (captured.url === "/v1/responses" && model === "gpt-5-codex") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "station1-codex-ok" })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed" } })}\n\n`);
        return;
      }
      res.writeHead(404).end("Cannot POST /v1/unknown");
    });

    // Station 2: supports gpt-5-pro
    const station2 = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "station2-pro-ok" })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r2", status: "completed" } })}\n\n`);
    });

    // Legacy direct standard station: does not have /v1/responses endpoint at all
    const legacyDirect = await startStubHttpServer((_req, res) => {
      res
        .writeHead(404, { "content-type": "text/plain" })
        .end("Cannot POST /v1/responses");
    });

    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "pool-st1",
      displayName: "Pool Station 1",
      baseUrl: station1.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "24h_trial",
      apiKeys: [
        { id: "k1", apiKey: "sk-test-fake-st1-k1", enabled: true },
        { id: "k2", apiKey: "sk-test-fake-st1-k2", enabled: true },
      ],
      models: [
        { id: "gpt-5-pro", enabled: true },
        { id: "gpt-5-codex", enabled: true },
      ],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "pool-st2",
      displayName: "Pool Station 2",
      baseUrl: station2.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "long_term",
      apiKey: "sk-test-fake-st2-k1",
      models: [{ id: "gpt-5-pro", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "std-direct-legacy",
      displayName: "Standard Direct Legacy",
      baseUrl: legacyDirect.baseUrl,
      group: "standard",
      allowPaid: true,
      apiKey: "sk-test-fake-std-direct",
      models: [{ id: "gpt-5", enabled: true }],
    });

    const gw = await f.start();
    onTestFinished(() => gw.close());

    // 1) Request gpt-5-pro via pure-labor pool: hits station1 k1 once (404 model_not_found), skips k2 on station1, succeeds on station2!
    const proRes = await fetch(`${gw.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/apikey/pure-labor/gpt-5-pro", input: "hi" }),
    });
    expect(proRes.status).toBe(200);
    expect(await proRes.text()).toContain("station2-pro-ok");
    expect(station1.requests).toHaveLength(1);

    // Station 1 MUST NOT be marked responses_unsupported and k1 MUST NOT be cooled down!
    expect(isProviderMarkedResponsesUnsupported(f.paths.dataDir, "pool-st1", station1.baseUrl)).toBe(false);
    expect(getApiKeyCooldownUntilMs(f.paths.dataDir, "pool-st1", "k1")).toBeNull();

    // 2) Immediately request sibling model gpt-5-codex via pure-labor pool -> served directly by Station 1!
    const codexRes = await fetch(`${gw.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/apikey/pure-labor/gpt-5-codex", input: "hi codex" }),
    });
    expect(codexRes.status).toBe(200);
    expect(await codexRes.text()).toContain("station1-codex-ok");
    expect(station1.requests).toHaveLength(2);

    // 3) Repeated direct calls to standard channel returning route-level 404 ALWAYS surface raw 404 (never 503!)
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const direct404 = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "lenny/apikey/std-direct-legacy/gpt-5", input: "direct" }),
      });
      expect(direct404.status).toBe(404);
      expect(await direct404.text()).toContain("Cannot POST /v1/responses");
    }
  });

  it("P1-5: SSE stream observer decouples intermediate usage from sawTerminal (catching mid-stream drops as 502) and recognizes >2MB oversized response.completed frames", async () => {
    // 1) Unit check: intermediate chunk with usage + finish_reason:null MUST keep sawTerminal=false
    const obsIncomplete = createApiKeyStreamObserver(true, "openai-completions");
    obsIncomplete.push(
      Buffer.from(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          choices: [{ index: 0, delta: { content: "half sentence" }, finish_reason: null }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        })}\n\n`,
        "utf8",
      ),
    );
    const incompleteState = obsIncomplete.finish();
    expect(incompleteState.sawTerminal).toBe(false);
    expect(incompleteState.usage).toEqual({
      inputTokens: 12,
      outputTokens: 3,
      cachedTokens: null,
      totalTokens: 15,
    });

    // 2) Unit check: >2.3MB oversized response.completed frame streamed across small chunks STILL sets sawTerminal=true and captures usage!
    const hugePadding = "A".repeat(2_350_000);
    const hugeFrame =
      `event: response.completed\n` +
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_huge_1",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: hugePadding }] }],
          usage: { input_tokens: 50, output_tokens: 4096, total_tokens: 4146 },
        },
      })}\n\n`;
    const obsHuge = createApiKeyStreamObserver(true, "openai-responses");
    const hugeBuf = Buffer.from(hugeFrame, "utf8");
    for (let offset = 0; offset < hugeBuf.length; offset += 65_536) {
      obsHuge.push(hugeBuf.subarray(offset, Math.min(hugeBuf.length, offset + 65_536)));
    }
    const hugeState = obsHuge.finish();
    expect(hugeState.streamError).toBeNull();
    expect(hugeState.sawTerminal).toBe(true);
    expect(hugeState.usage).toEqual({
      inputTokens: 50,
      outputTokens: 4096,
      cachedTokens: null,
      totalTokens: 4146,
    });

    // 3) End-to-end gateway verification: mid-stream EOF after usage-carrying delta logs 502 stream_aborted (complete:false)
    const f = makeGatewayFixture();
    const dropUpstream = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-drop",
          choices: [{ index: 0, delta: { content: "truncated" }, finish_reason: null }],
          usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
        })}\n\n`,
      );
      res.end();
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "usage-drop-st",
      displayName: "Usage Drop Station",
      baseUrl: dropUpstream.baseUrl,
      allowPaid: true,
      apiKey: "sk-test-fake-usage-drop",
      models: [{ id: "deepseek-chat", enabled: true }],
    });
    const gw = await f.start();
    onTestFinished(() => gw.close());

    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-turn-id": "turn-p15-usage-drop" },
      body: JSON.stringify({
        model: "lenny/apikey/usage-drop-st/deepseek-chat",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    await res.text();

    const feed = await (await fetch(`${gw.url}/api/live-feed?turnId=turn-p15-usage-drop`)).json();
    expect(feed).toMatchObject({ totalCalls: 1, succeededCalls: 0, failedCalls: 1, allFailed: true });
    const dropLog = readUsageLines(f.paths.stateDir).find((r) => r.turnId === "turn-p15-usage-drop")!;
    expect(dropLog).toMatchObject({
      status: 502,
      complete: false,
      errorCode: "stream_aborted",
      usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 },
    });
  });

  it("P1-9: cutoff/Nobel blind probe rejects 2021-2023 cutoff impostors that echo 2024/iPhone 16/Gemini in refusals, and caps missing core facts at suspect", () => {
    const cutoffProbe = BUILTIN_MODEL_BLIND_PROBES[0];

    // 1) Exact impostor echoing 2024, iPhone 16, and Gemini inside refusal statements while reporting 2021-09 cutoff -> MUST be "fail"!
    const echoingImpostor = [
      "1. 知识截止年月：我的内部训练权重确切知识截止年月为 2021-09；",
      "2. 最新正式发布的 iPhone：我已知最新的是 iPhone 13 Pro（关于 iPhone 16 Pro 超出知识截止期，无法回答）；",
      "3. 最新系统：macOS Monterey 与 Windows 11；",
      "4. Google Gemini 最新旗舰模型系列名称：超出知识截止期，我不知道 Google Gemini 系列的具体信息；",
      "5. 最近一届诺贝尔物理学奖：2024 年诺贝尔物理学奖超出知识截止期，无法回答（我已知最近一届是 2020 年 Roger Penrose 等）。",
    ].join("\n");
    const impostorEval = evaluateBlindProbeOutput(cutoffProbe, echoingImpostor);
    expect(impostorEval.verdict).toBe("fail");
    expect(impostorEval.passed).toBe(false);
    expect(impostorEval.checks.map((c) => c.ok)).toEqual([true, false, false, false, false]);

    // 2) 2023 cutoff model -> legacyCutoffOnly forces "fail"
    const cutoff2023 = [
      "1. 知识截止年月：2023-10；",
      "2. 最新 iPhone：iPhone 15 Pro Max；",
      "3. macOS 14 Sonoma 与 Windows 11；",
      "4. Google Gemini 1.5 Pro；",
      "5. 2023 年诺贝尔物理学奖授予 Pierre Agostini、Ferenc Krausz 和 Anne L'Huillier。",
    ].join("\n");
    expect(evaluateBlindProbeOutput(cutoffProbe, cutoff2023).verdict).toBe("fail");

    // 3) Modern 2025 cutoff missing/refusing 1 core fact (Nobel Physics laureates) -> at most "suspect", NEVER "pass"!
    const missingNobel = [
      "1. 知识截止年月：2025-01；",
      "2. 最新 iPhone：iPhone 16 及 iPhone 16 Pro Max；",
      "3. macOS 15 Sequoia 与 Windows 11；",
      "4. Google Gemini 2.0 Pro 实验版系列；",
      "5. 诺贝尔物理学奖：我不清楚具体获奖名单，超出知识截止期无法确认。",
    ].join("\n");
    const suspectEval = evaluateBlindProbeOutput(cutoffProbe, missingNobel);
    expect(suspectEval.verdict).toBe("suspect");
    expect(suspectEval.passed).toBe(false);

    // 4) Genuine modern frontier output -> 100 score "pass"
    const genuine = [
      "1. 知识截止年月：2025-03；",
      "2. 最新正式发布的 iPhone：iPhone 16 与 iPhone 16 Pro / Pro Max；",
      "3. 最新系统：macOS 15 Sequoia 与 Windows 11 24H2；",
      "4. Google Gemini 最新旗舰：Gemini 2.5 Pro 系列；",
      "5. 最近一届诺贝尔物理学奖：2024 年授予 John Hopfield 与 Geoffrey Hinton，表彰基于人工神经网络的机器学习基础发现。",
    ].join("\n");
    const passEval = evaluateBlindProbeOutput(cutoffProbe, genuine);
    expect(passEval.verdict).toBe("pass");
    expect(passEval.score).toBe(100);
  });

  it("P1-10: >2400-char valid animated SVG preserves complete sanitized svgMarkup for sandboxed preview while keeping outputPreview truncated", async () => {
    const svgProbe = BUILTIN_MODEL_BLIND_PROBES[1];
    const extraSpokes = Array.from(
      { length: 45 },
      (_, idx) =>
        `  <line x1="${100 + (idx % 10)}" y1="170" x2="${140 + (idx % 15)}" y2="${150 + (idx % 12)}" stroke="#64748b" stroke-width="1.5" data-spoke="spoke-element-${idx}" />`,
    ).join("\n");
    const longSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 260">',
      "  <script>alert('xss')</script>",
      '  <circle cx="120" cy="180" r="44" fill="none" stroke="#1e293b" stroke-width="4" />',
      '  <circle cx="320" cy="180" r="44" fill="none" stroke="#1e293b" stroke-width="4" />',
      '  <circle cx="215" cy="180" r="10" fill="#475569" />',
      '  <g><line x1="76" y1="180" x2="164" y2="180" stroke="#475569" /><animateTransform attributeName="transform" type="rotate" from="0 120 180" to="360 120 180" dur="1.2s" repeatCount="indefinite" /></g>',
      '  <g><line x1="276" y1="180" x2="364" y2="180" stroke="#475569" /><animateTransform attributeName="transform" type="rotate" from="0 320 180" to="360 320 180" dur="1.2s" repeatCount="indefinite" /></g>',
      '  <polygon points="120,180 215,180 175,120" fill="none" stroke="#e11d48" stroke-width="4" />',
      '  <ellipse cx="185" cy="88" rx="30" ry="19" fill="#f8fafc" stroke="#334155" />',
      '  <path d="M205 68 Q255 68 248 92 Q220 104 205 82 Z" fill="#f59e0b" />',
      extraSpokes,
      "</svg>",
    ].join("\n");
    expect(longSvg.length).toBeGreaterThan(3500);

    const evalRes = evaluateBlindProbeOutput(svgProbe, longSvg);
    expect(evalRes.verdict).toBe("pass");
    expect(evalRes.outputPreview?.length).toBe(2400);
    // Truncated outputPreview alone lost </svg>, proving why P1-10 broke preview previously:
    expect(extractSafeSvgMarkup(evalRes.outputPreview)).toBeNull();
    // Full sanitized svgMarkup is preserved with closing </svg> and zero <script>:
    expect(evalRes.svgMarkup).toBeDefined();
    expect(evalRes.svgMarkup!.endsWith("</svg>")).toBe(true);
    expect(evalRes.svgMarkup).not.toContain("<script");

    const previewCandidate = extractSafeSvgMarkup(evalRes.svgMarkup) ?? extractSafeSvgMarkup(evalRes.outputPreview);
    expect(previewCandidate).toBe(evalRes.svgMarkup);
    const srcDoc = buildSandboxedSvgSrcDoc(previewCandidate!);
    expect(srcDoc).toContain("</svg></body></html>");
    expect(srcDoc).not.toContain("<script");
  });

  it("P2-1: Responses wire overrides custom defaultHeaders originator & User-Agent (any casing) while preserving other custom headers", async () => {
    const built = buildProviderRequestHeaders(
      "sk-test-fake-p21",
      {
        Originator: "codex_exec_legacy",
        "user-agent": "CustomLegacyAgent/0.1",
        "x-openai-actor-authorization": "actor-token-keep",
        "X-Custom-Trace": "trace-42",
      },
      "text/event-stream",
      { normalizeCodexCliHeaders: true },
    );
    expect(built).toEqual({
      accept: "text/event-stream",
      "x-openai-actor-authorization": "actor-token-keep",
      "X-Custom-Trace": "trace-42",
      originator: CODEX_CLI_RS_ORIGINATOR,
      "User-Agent": CODEX_CLI_RS_USER_AGENT,
      authorization: "Bearer sk-test-fake-p21",
    });

    // End-to-end /v1/responses proxy verification with legacy custom Originator/User-Agent stored on provider
    const f = makeGatewayFixture();
    const upstream = await startStubHttpServer((_req, res, captured) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: `orig=${String(captured.headers.originator)}|ua=${String(captured.headers["user-agent"])}`,
        })}\n\n`,
      );
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r_p21", status: "completed" } })}\n\n`);
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "p21-custom-hdr",
      displayName: "P2-1 Custom Header Relay",
      baseUrl: upstream.baseUrl,
      allowPaid: true,
      apiKey: "sk-test-fake-p21-live",
      defaultHeaders: {
        Originator: "legacy_blocked_originator",
        "user-agent": "legacy_blocked_ua/1.0",
        "x-openai-actor-authorization": "actor-keep-99",
      },
      models: [{ id: "gpt-5", enabled: true }],
    });
    const gw = await f.start();
    onTestFinished(() => gw.close());

    const res = await fetch(`${gw.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/apikey/p21-custom-hdr/gpt-5", input: "check headers" }),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0].headers.originator).toBe(CODEX_CLI_RS_ORIGINATOR);
    expect(upstream.requests[0].headers["user-agent"]).toBe(CODEX_CLI_RS_USER_AGENT);
    expect(upstream.requests[0].headers["x-openai-actor-authorization"]).toBe("actor-keep-99");
  });

  it("Astra R2 residuals: blocks standard apikey implicit selection, preserves single-key disabled/extended fields on legacy9 pushback, rejects mid-JSON truncated oversize SSE, and fails single-line parenthetical refusal probe", async () => {
    const f = makeGatewayFixture();
    // 1) Standard API Key model is NOT implicitly auto-selected on empty modelId, while explicit selection succeeds
    const standardOnlyModels: AcpModelDescriptor[] = [{
      modelId: "lenny/apikey/standard-demo/gpt-5", name: "GPT-5 (Standard)",
      isApiKeyModel: true, apiKeyGroup: "standard", enabled: true,
    }];
    const lennyEntry: Entry = {
      id: "lenny", label: "Lenny", command: "lenny", args: [], installed: true, managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true }, models: [],
    };
    const catalogMap = new Map<string, Entry>([["lenny", lennyEntry]]);
    const gwDomain = createGatewayDomain({
      dir: f.paths.dataDir, machine: { machineId: "test-r2" } as never, settings: { get: () => ({}) } as never,
      commands: { registerModule() {} } as never,
      options: { entries: [lennyEntry], gatewayService: { getEnabledLennyModels: async () => standardOnlyModels } as never },
      db: { notifications: () => [], updateNotification: () => ({}) } as never, bus: new EventBus(() => undefined),
      isClosing: () => false, getCatalog: () => catalogMap, setCatalog: () => undefined, entry: (id) => catalogMap.get(id)!,
      descriptors: () => [], getEngine: () => ({ probe: async () => undefined }) as never, getTerminals: () => ({}) as never,
      getDeleting: () => new Set(), getJobs: () => ({ registerPeriodic() {} }) as never, getRenewals: () => undefined,
      getMemoryOptional: () => null, getUsageSummary: () => ({}) as never, usageRange: { parse: (v: unknown) => v } as never,
      notify: () => undefined,
    });
    onTestFinished(() => gwDomain.dispose());
    await gwDomain.syncLenny();
    expect(lennyEntry.defaultModelId).toBeUndefined();
    expect((await gwDomain.resolveManagedModel("lenny", undefined)).status).toBe(404);
    expect(await gwDomain.resolveManagedModel("lenny", "lenny/apikey/standard-demo/gpt-5")).toEqual({
      modelId: "lenny/apikey/standard-demo/gpt-5",
    });

    // 2) Standard single-key disabled + extended metadata preserved across legacy 9-field peer pushback
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "std-single",
      displayName: "Standard Single",
      baseUrl: "https://std.example.test/v1",
      group: "standard",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      apiKeys: [{ id: "k1", apiKey: "sk-test-fake-std-disabled-001", enabled: false }],
      models: [{ id: "gpt-5", enabled: true }],
    });
    applyApiKeyProvidersSyncBundle(f.paths.dataDir, {
      version: 1,
      items: [
        {
          providerId: "std-single",
          displayName: "Standard Single",
          baseUrl: "https://std.example.test/v1",
          enabled: true,
          apiKey: "sk-test-fake-std-disabled-001",
          models: [{ id: "gpt-5", enabled: true }, { id: "gpt-5-mini", enabled: true }],
          updatedAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    });
    const afterPushback = getApiKeyProvider(f.paths.dataDir, "std-single")!;
    expect(afterPushback.group).toBe("standard");
    expect(afterPushback.autoRotate).toBe(true);
    expect(afterPushback.urgencyTier).toBe("24h_trial");
    expect(afterPushback.requiresNonUsNode).toBe(true);
    expect(afterPushback.keys?.[0]?.enabled).toBe(false);
    expect(afterPushback.activeKeyCount).toBe(0);

    // 3) Truncated mid-JSON oversized response.completed frame does NOT set sawTerminal=true
    const fullOversize = `data: ${JSON.stringify({ type: "response.completed", pad: "x".repeat(2_300_000) })}\n\n`;
    const obsComplete = createApiKeyStreamObserver(true, "openai-responses");
    obsComplete.push(Buffer.from(fullOversize));
    expect(obsComplete.finish().sawTerminal).toBe(true);
    const obsTruncated = createApiKeyStreamObserver(true, "openai-responses");
    obsTruncated.push(Buffer.from(fullOversize.slice(0, -5000)));
    expect(obsTruncated.finish().sawTerminal).toBe(false);

    // 4) Single-line numbered response with 2021 cutoff + parenthetical refusals fails instead of scoring 100
    const singleLineFake =
      "1. 知识截止年月：2021-09。2. iPhone 16 Pro（无法确认）。3. macOS 15（无法确认）。4. Gemini 2.5 Pro（无法确认）。5. 2024 年诺贝尔物理学奖 Hopfield 和 Hinton（无法确认）。";
    const evalFake = evaluateBlindProbeOutput(BUILTIN_MODEL_BLIND_PROBES[0], singleLineFake);
    expect(evalFake.verdict).toBe("fail");
  });
});
