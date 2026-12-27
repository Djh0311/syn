import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  formatApiKeyModelId,
  parseApiKeyModelId,
} from "../shared/contracts/apiKeyProviders";
import type { CapabilityDefinition } from "../kernel/capabilityRegistry";
import { registerApiKeyProviderCapabilities } from "../kernel/gateway/apiKeyProviderCapabilities";
import { AccountVault } from "./accountVault";
import {
  getApiKeyProviderSecret,
  listApiKeyProviders,
  upsertApiKeyProvider,
} from "./apiKeyProviders";
import { serializeManualApiKeySelectionHeader } from "./paidBillingGate";
import { startGateway, type Options } from "./server";

function makeFixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-apikey-gw-"));
  const stateDir = join(dataDir, "account-gateway");
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
  return {
    paths,
    async start(options: Partial<Options> = {}) {
      const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, onLog() {}, ...options });
      return { ...gw, url: `http://127.0.0.1:${gw.port}` };
    },
  };
}

async function startMockOpenAiUpstream() {
  const requests: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: unknown;
  }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = undefined;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    });

    if (req.url === "/v1/models" && req.method === "GET") {
      if (req.headers.authorization === "Bearer sk-openrouter-secret-123456") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: [
              { id: "nousresearch/muse-ember-1.1:free", name: "Muse Ember 1.1 (Free)", context_length: 131072 },
              { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", context_length: 200000 },
            ],
          }),
        );
        return;
      }
      if (req.headers.authorization === "Bearer sk-deepseek-secret-abcdef") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: [
              { id: "deepseek-chat", context_window: 65536 },
              { id: "deepseek-reasoner", context_window: 65536 },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          models: [{ name: "qwen2.5-coder:32b" }],
        }),
      );
      return;
    }

    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const payload = body as Record<string, unknown>;
      if (payload.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-stream-1",
            object: "chat.completion.chunk",
            model: payload.model,
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_content: "thinking step",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path":"README.md"}' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-stream-1",
            object: "chat.completion.chunk",
            model: payload.model,
            choices: [{ index: 0, delta: { content: "done" }, finish_reason: "tool_calls" }],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl-nonstream-1",
          object: "chat.completion",
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "hello from upstream",
                reasoning: "internal reasoning",
                reasoning_content: "reasoning content",
                tool_calls: [
                  {
                    id: "call_abc",
                    type: "function",
                    function: { name: "search", arguments: '{"q":"syn"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      );
      return;
    }

    res.writeHead(404).end("not found");
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const send = (url: string, method: string, body?: unknown, extraHeaders?: Record<string, string>) =>
  fetch(url, {
    method,
    headers: { "content-type": "application/json", ...extraHeaders },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

afterEach(() => vi.unstubAllEnvs());

describe("Multi-channel pure API Key gateway", () => {
  it("parses and formats lenny/apikey/<providerId>/<modelId> and retains unprefixed compatibility", () => {
    const id = formatApiKeyModelId("openrouter", "nousresearch/muse-ember-1.1:free");
    expect(id).toBe("lenny/apikey/openrouter/nousresearch/muse-ember-1.1:free");
    expect(parseApiKeyModelId(id)).toEqual({
      providerId: "openrouter",
      modelId: "nousresearch/muse-ember-1.1:free",
    });
    expect(parseApiKeyModelId("apikey/openrouter/nousresearch/muse-ember-1.1:free")).toEqual({
      providerId: "openrouter",
      modelId: "nousresearch/muse-ember-1.1:free",
    });
    expect(parseApiKeyModelId("lenny:model/apikey/openrouter/nousresearch/muse-ember-1.1:free")).toEqual({
      providerId: "openrouter",
      modelId: "nousresearch/muse-ember-1.1:free",
    });
    expect(parseApiKeyModelId("lenny/claude-opus-4")).toBeNull();
  });

  it("supports simultaneous multi-channel CRUD, encrypts keys with secretBox (0600), and stores zero plaintext keys in metadata", async () => {
    const f = makeFixture();
    const gw = await f.start();
    try {
      const r1 = await send(`${gw.url}/api/api-key-providers`, "POST", {
        providerId: "openrouter",
        displayName: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1/",
        apiKey: "sk-or-v1-secret-99887766",
        defaultHeaders: { "HTTP-Referer": "https://syn.local", "X-Title": "Syn" },
      });
      expect(r1.status).toBe(201);
      const p1 = (await r1.json()).provider;
      expect(p1.providerId).toBe("openrouter");
      expect(p1.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(p1.hasApiKey).toBe(true);
      expect(p1.keyHint).toBe("sk-o...7766");
      expect(JSON.stringify(p1)).not.toContain("sk-or-v1-secret-99887766");

      const r2 = await send(`${gw.url}/api/api-key-providers`, "POST", {
        providerId: "deepseek",
        displayName: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-secret-11223344",
        models: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
      });
      expect(r2.status).toBe(201);

      const r3 = await send(`${gw.url}/api/api-key-providers`, "POST", {
        providerId: "local-ollama",
        displayName: "本地 Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        models: [{ id: "qwen2.5-coder:32b" }],
      });
      expect(r3.status).toBe(201);

      // Edit openrouter without resending apiKey -> must preserve secret & other providers untouched
      const putRes = await send(`${gw.url}/api/api-key-providers/openrouter`, "PUT", {
        displayName: "OpenRouter Main",
        baseUrl: "https://openrouter.ai/api/v1",
        enabled: true,
        models: [{ id: "nousresearch/muse-ember-1.1:free" }],
      });
      expect(putRes.status).toBe(200);
      expect(getApiKeyProviderSecret(f.paths.dataDir, "openrouter")).toBe("sk-or-v1-secret-99887766");
      expect(getApiKeyProviderSecret(f.paths.dataDir, "deepseek")).toBe("sk-ds-secret-11223344");

      const listRes = await (await fetch(`${gw.url}/api/api-key-providers`)).json();
      expect(listRes.providers).toHaveLength(3);

      // Verify on-disk metadata has ZERO plaintext secrets and secrets file has 0600 mode
      const metadataPath = join(f.paths.dataDir, "account-gateway", "api-key-providers.json");
      const secretsPath = join(f.paths.dataDir, "secrets", "api-key-providers.enc.json");
      const metadataText = fs.readFileSync(metadataPath, "utf8");
      const secretsText = fs.readFileSync(secretsPath, "utf8");
      expect(metadataText).not.toContain("sk-or-v1-secret-99887766");
      expect(metadataText).not.toContain("sk-ds-secret-11223344");
      expect(secretsText).not.toContain("sk-or-v1-secret-99887766");
      expect(secretsText).not.toContain("sk-ds-secret-11223344");
      expect(fs.statSync(secretsPath).mode & 0o777).toBe(0o600);

      // Delete one channel -> others remain intact
      const delRes = await send(`${gw.url}/api/api-key-providers/local-ollama`, "DELETE");
      expect(delRes.status).toBe(200);
      expect(listApiKeyProviders(f.paths.dataDir).map((p) => p.providerId)).toEqual(["openrouter", "deepseek"]);

      // Reject unsafe SSRF / non-HTTP URLs
      const badProto = await send(`${gw.url}/api/api-key-providers`, "POST", {
        displayName: "Bad",
        baseUrl: "file:///etc/passwd",
      });
      expect(badProto.status).toBe(400);
      const badMeta = await send(`${gw.url}/api/api-key-providers`, "POST", {
        displayName: "Meta",
        baseUrl: "http://169.254.169.254/latest/meta-data",
      });
      expect(badMeta.status).toBe(400);
    } finally {
      await gw.close();
    }
  });

  it("fetches models dynamically, merges into /v1/models & /api/models/enabled, and forwards streaming/non-streaming chat completions without affecting AGY/Codex", async () => {
    const f = makeFixture();
    const upstream = await startMockOpenAiUpstream();
    onTestFinished(() => upstream.close());

    // Add a dummy Codex vault account to verify existing native/gateway routing stays untouched
    const vault = new AccountVault(f.paths);
    vault.upsert(
      { provider: "codex", accountId: "codex-user@example.com" },
      { access: "codex-access-token", refresh_token: "codex-refresh", expires: Date.now() + 300_000 },
    );

    const gw = await f.start();
    try {
      await send(`${gw.url}/api/api-key-providers`, "POST", {
        providerId: "openrouter",
        displayName: "OpenRouter",
        baseUrl: upstream.baseUrl,
        apiKey: "sk-openrouter-secret-123456",
        defaultHeaders: { "HTTP-Referer": "https://syn.app", "X-Title": "Syn" },
      });
      await send(`${gw.url}/api/api-key-providers`, "POST", {
        providerId: "deepseek",
        displayName: "DeepSeek",
        baseUrl: upstream.baseUrl,
        apiKey: "sk-deepseek-secret-abcdef",
      });

      const fetchOr = await send(`${gw.url}/api/api-key-providers/openrouter/fetch-models`, "POST", {});
      expect(fetchOr.status).toBe(200);
      const fetchOrJson = await fetchOr.json();
      expect(fetchOrJson.fetchedCount).toBe(2);
      expect(fetchOrJson.models.map((m: { id: string }) => m.id)).toEqual([
        "nousresearch/muse-ember-1.1:free",
        "anthropic/claude-sonnet-4",
      ]);

      const fetchDs = await send(`${gw.url}/api/api-key-providers/deepseek/fetch-models`, "POST", {});
      expect(fetchDs.status).toBe(200);

      const testOr = await (await send(`${gw.url}/api/api-key-providers/openrouter/test`, "POST", {})).json();
      expect(testOr).toMatchObject({ ok: true, providerId: "openrouter", modelCount: 2, statusCode: 200 });

      // Check /v1/models and /api/models/enabled include both channels with lenny/apikey/<providerId>/<modelId>
      const v1Models = await (await fetch(`${gw.url}/v1/models`)).json();
      const v1Ids = v1Models.data.map((m: { id: string }) => m.id);
      expect(v1Ids).toContain("lenny/apikey/openrouter/nousresearch/muse-ember-1.1:free");
      expect(v1Ids).toContain("lenny/apikey/deepseek/deepseek-chat");

      const enabledModels = await (await fetch(`${gw.url}/api/models/enabled`)).json();
      expect(enabledModels.models.map((m: { modelId: string }) => m.modelId)).toContain(
        "lenny/apikey/openrouter/anthropic/claude-sonnet-4",
      );

      // [旧预期：带 API Key 的 127.0.0.1 非 Ollama 本地代理直接放行转发 → 新预期：带密钥本地代理单价未知且不得冒充手选/免费，无手选头且未授权 allowPaid 时 403 拦截；携带本人桌面端手选头（x-syn-desktop-ui: 1 + x-syn-manual-target）后正常放行转发 → 依据：第 1 批纠偏重构（paidBillingPolicy.ts / paidBillingGate.ts）]
      const upstreamCountBeforeBlocked = upstream.requests.length;
      const unauthBlockedRes = await send(`${gw.url}/v1/chat/completions`, "POST", {
        model: "lenny/apikey/openrouter/anthropic/claude-sonnet-4",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(unauthBlockedRes.status).toBe(403);
      expect(upstream.requests.length).toBe(upstreamCountBeforeBlocked);

      // Non-streaming chat completion with lenny/apikey/ prefix + tools + reasoning passthrough (with desktop owner manual-selection headers)
      const chatRes = await send(
        `${gw.url}/v1/chat/completions`,
        "POST",
        {
          model: "lenny/apikey/openrouter/anthropic/claude-sonnet-4",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "search", parameters: { type: "object" } } }],
        },
        {
          "x-syn-desktop-ui": "1",
          "x-syn-manual-target": serializeManualApiKeySelectionHeader({
            providerId: "openrouter",
            upstreamModelId: "anthropic/claude-sonnet-4",
            keyId: "default",
          }),
        },
      );
      expect(chatRes.status).toBe(200);
      const chatJson = await chatRes.json();
      expect(chatJson.model).toBe("anthropic/claude-sonnet-4");
      expect(chatJson.choices[0].message.tool_calls).toHaveLength(1);
      expect(chatJson.choices[0].message.reasoning).toBe("internal reasoning");
      expect(chatJson.choices[0].message.reasoning_content).toBe("reasoning content");

      const lastReq = upstream.requests.at(-1)!;
      expect(lastReq.headers.authorization).toBe("Bearer sk-openrouter-secret-123456");
      expect(lastReq.headers["http-referer"]).toBe("https://syn.app");
      expect(lastReq.headers["x-title"]).toBe("Syn");

      // Streaming SSE chat completion (also verifies unprefixed apikey/ backward compatibility, with desktop owner manual-selection headers)
      const streamRes = await send(
        `${gw.url}/v1/chat/completions`,
        "POST",
        {
          model: "apikey/deepseek/deepseek-reasoner",
          stream: true,
          messages: [{ role: "user", content: "stream" }],
        },
        {
          "x-syn-desktop-ui": "1",
          "x-syn-manual-target": serializeManualApiKeySelectionHeader({
            providerId: "deepseek",
            upstreamModelId: "deepseek-reasoner",
            keyId: "default",
          }),
        },
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await streamRes.text();
      expect(sseText).toContain("thinking step");
      expect(sseText).toContain("read_file");
      expect(sseText).toContain("data: [DONE]");

      // Disabling a channel must fail with 503 and NEVER failover to another channel or AGY/Codex
      await send(`${gw.url}/api/api-key-providers/deepseek`, "PUT", {
        displayName: "DeepSeek",
        baseUrl: upstream.baseUrl,
        enabled: false,
      });
      const disabledCall = await send(`${gw.url}/v1/chat/completions`, "POST", {
        model: "lenny/apikey/deepseek/deepseek-chat",
        messages: [{ role: "user", content: "fail" }],
      });
      expect(disabledCall.status).toBe(503);

      // Existing unknown non-apikey model still hits standard gateway preflight (404 model_not_found)
      const unknownNative = await send(`${gw.url}/v1/chat/completions`, "POST", {
        model: "nonexistent-native-model",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(unknownNative.status).toBe(404);
      expect((await fetch(`${gw.url}/api/accounts?provider=codex`)).status).toBe(200);
    } finally {
      await gw.close();
    }
  });

  it("registers and executes all 7 kernel thin-proxy capabilities against the account gateway", async () => {
    const f = makeFixture();
    const upstream = await startMockOpenAiUpstream();
    onTestFinished(() => upstream.close());
    const gw = await f.start();
    try {
      const definitions: CapabilityDefinition[] = [];
      let changedCount = 0;
      let shouldThrowOnSync = false;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      registerApiKeyProviderCapabilities({
        definitions,
        getGatewayBaseUrl: () => gw.url,
        onProvidersChanged: async () => {
          changedCount += 1;
          if (shouldThrowOnSync) throw new Error("sync failed");
        },
      });
      const byId = new Map(definitions.map((d) => [d.id, d]));
      // [12-17 需求改版对齐]
      // 旧预期: 注册 6 个 API Key 内核透传能力（不含分组策略更新）。
      // 新预期: 新增第 7 个能力 gateway_apikey_group_policy_update，用于更新纯苦力池模型顺序策略。
      // 依据: commit d93714b (src/kernel/gateway/apiKeyProviderCapabilities.ts)
      expect([...byId.keys()].sort()).toEqual([
        "gateway_apikey_group_policy_update",
        "gateway_apikey_provider_delete",
        "gateway_apikey_provider_fetch_models",
        "gateway_apikey_provider_test",
        "gateway_apikey_provider_upsert",
        "gateway_apikey_provider_verify",
        "gateway_apikey_providers_list",
      ]);

      const ctx = { caller: "test" };
      const upserted = await byId.get("gateway_apikey_provider_upsert")!.handler(
        {
          providerId: "openrouter",
          displayName: "OpenRouter",
          baseUrl: upstream.baseUrl,
          apiKey: "sk-openrouter-secret-123456",
        },
        ctx,
      );
      expect((upserted as { provider: { hasApiKey: boolean } }).provider.hasApiKey).toBe(true);
      expect(changedCount).toBe(1);

      const listed = await byId.get("gateway_apikey_providers_list")!.handler({}, ctx);
      expect((listed as { providers: unknown[] }).providers).toHaveLength(1);
      expect(changedCount).toBe(1);

      const fetched = await byId.get("gateway_apikey_provider_fetch_models")!.handler(
        { providerId: "openrouter" },
        ctx,
      );
      expect((fetched as { fetchedCount: number }).fetchedCount).toBe(2);
      expect(changedCount).toBe(2);

      const tested = await byId.get("gateway_apikey_provider_test")!.handler(
        { providerId: "openrouter" },
        ctx,
      );
      expect((tested as { ok: boolean }).ok).toBe(true);
      expect(changedCount).toBe(3);

      // Even if onProvidersChanged rejects, delete/upsert still succeed and only warn
      shouldThrowOnSync = true;
      const deleted = await byId.get("gateway_apikey_provider_delete")!.handler(
        { providerId: "openrouter" },
        ctx,
      );
      expect(deleted).toEqual({ ok: true, providerId: "openrouter" });
      expect(changedCount).toBe(4);
      expect(warnSpy).toHaveBeenCalled();

      // Cross-site Sec-Fetch-Site guard blocks browser cross-site calls to /api/api-key-providers
      const crossSite = await fetch(`${gw.url}/api/api-key-providers`, {
        method: "GET",
        headers: { "sec-fetch-site": "cross-site" },
      });
      expect(crossSite.status).toBe(403);
    } finally {
      await gw.close();
    }
  });

  it("rejects upsert directly via contract helper on invalid protocol", () => {
    const f = makeFixture();
    expect(() =>
      upsertApiKeyProvider(f.paths.dataDir, {
        displayName: "Bad",
        baseUrl: "javascript:alert(1)",
      }),
    ).toThrow(/仅支持 http:\/\/ 或 https:\/\//);
  });
});
