import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  mergeFetchedApiKeyModels,
  parseUpstreamModelsPayload,
  testApiKeyProviderConnectionWithStore,
  type ApiKeyProviderStoreOps,
} from "../src/account-gateway/apiKeyProviderProxy";
import {
  getApiKeyProvider,
  listEnabledApiKeyCatalogModels,
  listEnabledApiKeyOpenAiModels,
  testApiKeyProviderConnection,
  upsertApiKeyProvider,
  upsertApiKeyProviderWithAutoFetch,
} from "../src/account-gateway/apiKeyProviders";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { registerApiKeyProviderCapabilities } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import {
  groupVisibleModelFamilies,
  inferApiKeyModelGroup,
} from "../src/renderer/store/apiKeyModelGrouping";
import { groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/ModelPicker";
import {
  inferApiKeyModelVendor,
  type ApiKeyProviderPublic,
} from "../src/shared/contracts/apiKeyProviders";
import type { AcpEntryDescriptor } from "../src/shared/protocol";

function makeTempDataDir(): string {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-v032-apikey-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("W-1: API Key vendor inference, auto-fetch, enabled filtering & ModelPicker grouping", () => {
  it("infers canonical upstream vendor across OpenRouter prefixes, displayName colon, owned_by, and provider fallbacks", () => {
    const prefixCases: Array<[string, string]> = [
      ["openai/gpt-5", "OpenAI"],
      ["anthropic/claude-opus-4-6", "Anthropic"],
      ["google/gemini-2.5-pro", "Google"],
      ["~google/gemini-2.5-flash", "Google"],
      ["meta-llama/llama-4-maverick", "Meta"],
      ["deepseek/deepseek-r1", "DeepSeek"],
      ["qwen/qwen3-coder", "Qwen"],
      ["minimax/minimax-m1", "MiniMax"],
      ["z-ai/glm-4.5", "Zhipu"],
      ["x-ai/grok-3", "xAI"],
      ["mistralai/mistral-large", "Mistral"],
      ["stepfun/step-2-16k", "StepFun"],
    ];
    for (const [id, expected] of prefixCases) {
      expect(inferApiKeyModelVendor({ id })).toBe(expected);
    }

    // Bare model IDs without vendor prefix
    expect(inferApiKeyModelVendor({ id: "gpt-4.1" })).toBe("OpenAI");
    expect(inferApiKeyModelVendor({ id: "claude-sonnet-4" })).toBe("Anthropic");
    expect(inferApiKeyModelVendor({ id: "gemini-2.5-pro" })).toBe("Google");
    expect(inferApiKeyModelVendor({ id: "deepseek-reasoner" })).toBe("DeepSeek");
    expect(inferApiKeyModelVendor({ id: "qwen2.5-coder:32b" })).toBe("Qwen");

    // displayName colon fallback
    expect(
      inferApiKeyModelVendor({
        id: "command-a-03-2025",
        displayName: "Cohere: Command A",
      }),
    ).toBe("Cohere");

    // owned_by fallback (ignoring generic system / organization-owner)
    expect(
      inferApiKeyModelVendor({
        id: "custom-model-v1",
        ownedBy: "nvidia",
      }),
    ).toBe("NVIDIA");
    expect(
      inferApiKeyModelVendor({
        id: "custom-model-v2",
        ownedBy: "system",
        providerDisplayName: "Acme Gateway",
      }),
    ).toBe("Acme Gateway");
    expect(
      inferApiKeyModelVendor({
        id: "custom-model-v3",
        ownedBy: "organization-owner",
      }),
    ).toBe("其他");
  });

  it("parseUpstreamModelsPayload extracts owned_by/vendor/provider, computes canonical vendor, and defaults enabled=true", () => {
    const models = parseUpstreamModelsPayload(
      {
        data: [
          { id: "openai/gpt-5", name: "OpenAI: GPT-5", context_length: 200000 },
          { id: "~google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", context_length: 1048576 },
          { id: "command-a", name: "Cohere: Command A" },
          { id: "nemotron-ultra", owned_by: "nvidia" },
          { id: "acme-internal", provider: "moonshotai" },
          { id: "unlabeled-model" },
        ],
      },
      "OpenRouter",
    );

    expect(models).toEqual([
      {
        id: "openai/gpt-5",
        displayName: "OpenAI: GPT-5",
        contextWindow: 200000,
        vendor: "OpenAI",
        enabled: true,
      },
      {
        id: "~google/gemini-2.5-pro",
        displayName: "Google: Gemini 2.5 Pro",
        contextWindow: 1048576,
        vendor: "Google",
        enabled: true,
      },
      {
        id: "command-a",
        displayName: "Cohere: Command A",
        vendor: "Cohere",
        enabled: true,
      },
      {
        id: "nemotron-ultra",
        vendor: "NVIDIA",
        enabled: true,
      },
      {
        id: "acme-internal",
        vendor: "Moonshot",
        enabled: true,
      },
      {
        id: "unlabeled-model",
        vendor: "OpenRouter",
        enabled: true,
      },
    ]);

    const fromStrings = parseUpstreamModelsPayload(["anthropic/claude-sonnet-4", "deepseek-chat"], "Custom");
    expect(fromStrings).toEqual([
      { id: "anthropic/claude-sonnet-4", vendor: "Anthropic", enabled: true },
      { id: "deepseek-chat", vendor: "DeepSeek", enabled: true },
    ]);
  });

  it("testApiKeyProviderConnectionWithStore auto-persists fetched models with vendor and preserves previously disabled flags", async () => {
    const now = "2026-12-09T00:00:00.000Z";
    let stored: ApiKeyProviderPublic = {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      enabled: true,
      hasApiKey: true,
      keyHint: "sk-o...9999",
      models: [
        { id: "openai/gpt-5", displayName: "OpenAI: GPT-5", vendor: "OpenAI", enabled: false },
        { id: "anthropic/claude-opus-4-6", vendor: "Anthropic", enabled: true },
      ],
      createdAt: now,
      updatedAt: now,
    };

    const recordSpy = vi.fn(
      (
        _dataDir: string,
        _providerId: string,
        patch: { models?: ApiKeyProviderPublic["models"]; lastFetchedAt?: string; lastError?: string | null },
      ) => {
        stored = {
          ...stored,
          ...(patch.models !== undefined ? { models: patch.models } : {}),
          ...(patch.lastFetchedAt !== undefined ? { lastFetchedAt: patch.lastFetchedAt } : {}),
          ...(patch.lastError === null ? { lastError: undefined } : patch.lastError ? { lastError: patch.lastError } : {}),
        };
        return stored;
      },
    );

    const mockStore: ApiKeyProviderStoreOps = {
      getProvider: () => stored,
      getSecret: () => "sk-or-secret-9999",
      recordFetchState: recordSpy,
    };

    const mockFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "openai/gpt-5", name: "OpenAI: GPT-5", context_length: 200000 },
            { id: "anthropic/claude-opus-4-6", name: "Anthropic: Claude Opus 4.6", context_length: 200000 },
            { id: "deepseek/deepseek-r1", name: "DeepSeek: R1", context_length: 131072 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const result = await testApiKeyProviderConnectionWithStore(mockStore, "/tmp/mock", "openrouter", {
      fetchImpl: mockFetch,
    });

    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(3);
    expect(result.models).toHaveLength(3);
    expect(result.provider?.models).toHaveLength(3);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy.mock.calls[0][2].lastFetchedAt).toBeTruthy();
    expect(recordSpy.mock.calls[0][2].lastError).toBeNull();

    // Previously disabled model stays disabled; newly discovered model defaults to enabled=true
    const byId = new Map(result.models!.map((m) => [m.id, m]));
    expect(byId.get("openai/gpt-5")).toMatchObject({ vendor: "OpenAI", enabled: false });
    expect(byId.get("anthropic/claude-opus-4-6")).toMatchObject({ vendor: "Anthropic", enabled: true });
    expect(byId.get("deepseek/deepseek-r1")).toMatchObject({ vendor: "DeepSeek", enabled: true });

    // Direct helper check
    const merged = mergeFetchedApiKeyModels(
      [{ id: "qwen/qwen3-coder", enabled: false }],
      [
        { id: "qwen/qwen3-coder", enabled: true },
        { id: "z-ai/glm-4.5" },
      ],
      "OpenRouter",
    );
    expect(merged).toEqual([
      { id: "qwen/qwen3-coder", vendor: "Qwen", enabled: false },
      { id: "z-ai/glm-4.5", vendor: "Zhipu", enabled: true },
    ]);
  });

  it("excludes user-disabled models from listEnabledApiKeyCatalogModels & listEnabledApiKeyOpenAiModels and curates OpenRouter via curateLiveModels", async () => {
    const dataDir = makeTempDataDir();
    upsertApiKeyProvider(dataDir, {
      providerId: "openrouter",
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-key-1234",
      models: [
        { id: "openai/gpt-5", displayName: "OpenAI: GPT-5", enabled: true },
        { id: "anthropic/claude-opus-4-6", displayName: "Claude Opus 4.6", enabled: false, userToggled: true },
        { id: "~google/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
      ],
    });

    // Disabled provider should never leak any models
    upsertApiKeyProvider(dataDir, {
      providerId: "disabled-chan",
      displayName: "Disabled",
      baseUrl: "https://example.com/v1",
      enabled: false,
      models: [{ id: "deepseek/deepseek-r1", enabled: true }],
    });

    const catalog = listEnabledApiKeyCatalogModels(dataDir);
    expect(catalog.map((m) => m.modelId)).toEqual([
      "lenny/apikey/openrouter/openai/gpt-5",
      "lenny/apikey/openrouter/~google/gemini-2.5-pro",
    ]);
    expect(catalog[0]).toMatchObject({
      vendor: "OpenAI",
      group: "OpenAI",
      familyName: "OpenAI: GPT-5 · OpenRouter",
    });
    expect(catalog[1]).toMatchObject({
      vendor: "Google",
      group: "Google",
      familyName: "Gemini 2.5 Pro · OpenRouter",
    });

    const openAi = listEnabledApiKeyOpenAiModels(dataDir);
    expect(openAi.map((m) => m.id)).toEqual([
      "lenny/apikey/openrouter/openai/gpt-5",
      "lenny/apikey/openrouter/~google/gemini-2.5-pro",
    ]);
    expect(openAi.map((m) => m.vendor)).toEqual(["OpenAI", "Google"]);

    // Persisted testApiKeyProviderConnection preserves userToggled disable flag and curates OpenRouter unconditionally
    const testRes = await testApiKeyProviderConnection(dataDir, "openrouter", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "openai/gpt-5", name: "OpenAI: GPT-5" },
              { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
              { id: "x-ai/grok-3", name: "xAI: Grok 3" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(testRes.ok).toBe(true);
    expect(testRes.modelCount).toBe(3);
    const saved = getApiKeyProvider(dataDir, "openrouter")!;
    expect(saved.models.find((m) => m.id === "anthropic/claude-opus-4-6")).toMatchObject({
      enabled: false,
      userToggled: true,
    });
    const grok = saved.models.find((m) => m.id === "x-ai/grok-3");
    expect(grok).toMatchObject({
      vendor: "xAI",
      enabled: false,
    });
    expect(grok?.userToggled).toBeUndefined();
    // Catalog omits user-disabled anthropic model and auto-curated non-Big4 paid x-ai/grok-3
    expect(listEnabledApiKeyCatalogModels(dataDir).map((m) => m.modelId)).toEqual([
      "lenny/apikey/openrouter/openai/gpt-5",
    ]);
  });

  it("upsertApiKeyProviderWithAutoFetch populates models on save and degrades gracefully on upstream failure", async () => {
    const dataDir = makeTempDataDir();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const okSave = await upsertApiKeyProviderWithAutoFetch(
      dataDir,
      {
        providerId: "openrouter",
        displayName: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-auto-secret-8888",
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: [
                { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" },
                { id: "openai/gpt-5", name: "GPT-5" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(okSave.autoFetched).toBe(true);
    expect(okSave.provider.models.map((m) => [m.id, m.vendor, m.enabled])).toEqual([
      ["anthropic/claude-sonnet-4", "Anthropic", true],
      ["openai/gpt-5", "OpenAI", true],
    ]);

    // When upstream fails during save, provider is still persisted and secret is never leaked
    const failSave = await upsertApiKeyProviderWithAutoFetch(
      dataDir,
      {
        providerId: "broken-or",
        displayName: "Broken Router",
        baseUrl: "https://broken.example.com/v1",
        apiKey: "sk-secret-must-not-leak-9999",
      },
      {
        fetchImpl: async () => {
          throw new Error("network down with sk-secret-must-not-leak-9999");
        },
      },
    );
    expect(failSave.autoFetched).toBe(false);
    expect(failSave.provider.providerId).toBe("broken-or");
    expect(failSave.provider.hasApiKey).toBe(true);
    expect(failSave.autoFetchError).not.toContain("sk-secret-must-not-leak-9999");
    expect(warnSpy).toHaveBeenCalled();
  });

  it("groups OpenRouter multi-vendor models cleanly by upstream vendor in ModelPicker (never one flat OpenRouter bucket)", () => {
    // Even if a stale snapshot passed vendor="OpenRouter" / group="OpenRouter", apiKeyModelGrouping splits by upstream vendor!
    expect(
      inferApiKeyModelGroup({
        modelId: "lenny/apikey/openrouter/openai/gpt-5",
        name: "OpenAI: GPT-5",
        vendor: "OpenRouter",
        group: "OpenRouter",
        familyName: "OpenAI: GPT-5 · OpenRouter",
      }),
    ).toEqual({
      vendor: "OpenAI",
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      groupLabel: "OpenAI",
    });

    // Supports unprefixed apikey/ form too
    expect(
      inferApiKeyModelGroup({
        modelId: "apikey/openrouter/anthropic/claude-opus-4-6",
        name: "Claude Opus 4.6",
      }),
    ).toEqual({
      vendor: "Anthropic",
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      groupLabel: "Anthropic",
    });

    // Single-vendor channel avoids redundant "DeepSeek · DeepSeek"
    expect(
      inferApiKeyModelGroup({
        modelId: "lenny/apikey/deepseek/deepseek-chat",
        name: "DeepSeek Chat",
        familyName: "DeepSeek Chat · DeepSeek",
      }),
    ).toEqual({
      vendor: "DeepSeek",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      groupLabel: "DeepSeek",
    });

    const entry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Lenny",
      command: "lenny",
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        // Native gateway model comes first
        { modelId: "lenny/claude-opus-4-6", name: "Claude Opus 4.6", vendor: "Anthropic", group: "Anthropic" },
        // Deliberately unsorted OpenRouter models across multiple vendors
        {
          modelId: "lenny/apikey/openrouter/meta-llama/llama-4-maverick",
          name: "Meta: Llama 4 Maverick",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "Meta: Llama 4 Maverick · OpenRouter",
        },
        {
          modelId: "lenny/apikey/openrouter/qwen/qwen3-coder",
          name: "Qwen: Qwen3 Coder",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "Qwen: Qwen3 Coder · OpenRouter",
        },
        {
          modelId: "lenny/apikey/openrouter/~google/gemini-2.5-pro",
          name: "Google: Gemini 2.5 Pro",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "Google: Gemini 2.5 Pro · OpenRouter",
        },
        {
          modelId: "lenny/apikey/openrouter/deepseek/deepseek-r1",
          name: "DeepSeek: R1",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "DeepSeek: R1 · OpenRouter",
        },
        {
          modelId: "lenny/apikey/openrouter/openai/gpt-5",
          name: "OpenAI: GPT-5",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "OpenAI: GPT-5 · OpenRouter",
        },
        {
          modelId: "lenny/apikey/openrouter/anthropic/claude-opus-4-6",
          name: "Anthropic: Claude Opus 4.6",
          vendor: "OpenRouter",
          group: "OpenRouter",
          familyName: "Anthropic: Claude Opus 4.6 · OpenRouter",
        },
      ],
    };

    const families = groupEntryModelFamilies(entry);
    const grouped = groupVisibleModelFamilies(families, { byEntry: false });
    const headers = [...grouped.keys()];

    // Native group stays at top, followed by OpenRouter models cleanly ordered by upstream vendor
    expect(headers).toEqual([
      "Anthropic",
      "OpenAI",
      "Google",
      "DeepSeek",
      "Qwen",
      "Meta",
    ]);
    expect(headers).not.toContain("OpenRouter");

    // Search / favorites mode still groups by entryLabel
    const byEntry = groupVisibleModelFamilies(families, { byEntry: true });
    expect([...byEntry.keys()]).toEqual([families[0].entryLabel]);
    expect(byEntry.get(families[0].entryLabel)).toHaveLength(7);
  });

  it("gateway_apikey_provider_test invalidates provider cache and triggers credential sync push on success with models/provider", async () => {
    const now = "2026-12-09T00:00:00.000Z";
    const definitions: CapabilityDefinition[] = [];
    const onProvidersChanged = vi.fn(async () => {});
    const pushEvents: Array<{ reason: "upsert" | "delete"; providerId?: string }> = [];
    let shouldFail = false;

    registerApiKeyProviderCapabilities({
      definitions,
      getGatewayBaseUrl: () => "http://127.0.0.1:3460",
      onProvidersChanged,
      onCredentialSyncPush: async (event) => {
        pushEvents.push(event);
      },
      fetchImpl: vi.fn(async () => {
        if (shouldFail) {
          return new Response(
            JSON.stringify({
              ok: false,
              providerId: "openrouter",
              latencyMs: 31,
              statusCode: 401,
              message: "鉴权失败",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            providerId: "openrouter",
            latencyMs: 42,
            modelCount: 2,
            statusCode: 200,
            message: "连接成功 (42ms，发现 2 个模型)",
            models: [
              { id: "openai/gpt-5", displayName: "OpenAI: GPT-5", vendor: "OpenAI", enabled: true },
              { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", vendor: "Anthropic", enabled: true },
            ],
            provider: {
              providerId: "openrouter",
              displayName: "OpenRouter",
              baseUrl: "https://openrouter.ai/api/v1",
              enabled: true,
              hasApiKey: true,
              keyHint: "sk-o...1234",
              models: [
                { id: "openai/gpt-5", displayName: "OpenAI: GPT-5", vendor: "OpenAI", enabled: true },
                { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", vendor: "Anthropic", enabled: true },
              ],
              createdAt: now,
              updatedAt: now,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

    const testCap = definitions.find((d) => d.id === "gateway_apikey_provider_test")!;
    const okRes = await testCap.handler({ providerId: "openrouter" }, {} as never);
    await new Promise((r) => setTimeout(r, 10));

    expect(okRes).toMatchObject({ ok: true, providerId: "openrouter", modelCount: 2 });
    expect(onProvidersChanged).toHaveBeenCalledTimes(1);
    expect(pushEvents).toEqual([{ reason: "upsert", providerId: "openrouter" }]);

    // Failed test must not invalidate or trigger peer push
    shouldFail = true;
    const failRes = await testCap.handler({ providerId: "openrouter" }, {} as never);
    await new Promise((r) => setTimeout(r, 10));
    expect(failRes).toMatchObject({ ok: false, providerId: "openrouter" });
    expect(onProvidersChanged).toHaveBeenCalledTimes(1);
    expect(pushEvents).toHaveLength(1);
  });

  it("keeps all fetched models enabled by default on One-API / New-API / pure_labor stations even when flagship models coexist", async () => {
    const dataDir = makeTempDataDir();
    const saved = await upsertApiKeyProviderWithAutoFetch(
      dataDir,
      {
        providerId: "newapi-welfare",
        displayName: "New-API 公益站",
        baseUrl: "https://newapi.example.com/v1",
        apiKey: "sk-test-fake-newapi-01",
        group: "pure_labor",
        autoRotate: true,
      },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: [
                { id: "gpt-5", name: "GPT-5" },
                { id: "gpt-4.1", name: "GPT-4.1" },
                { id: "deepseek-r1", name: "DeepSeek R1" },
                { id: "qwen3-coder", name: "Qwen3 Coder" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(saved.provider.models.map((m) => [m.id, m.enabled])).toEqual([
      ["gpt-5", true],
      ["gpt-4.1", true],
      ["deepseek-r1", true],
      ["qwen3-coder", true],
    ]);

    // Explicitly userToggled=false still disables a specific model and preserves group/autoRotate
    upsertApiKeyProvider(dataDir, {
      providerId: "newapi-welfare",
      displayName: "New-API 公益站",
      baseUrl: "https://newapi.example.com/v1",
      models: saved.provider.models.map((m) =>
        m.id === "gpt-4.1" ? { ...m, enabled: false, userToggled: true } : m,
      ),
    });
    const updated = getApiKeyProvider(dataDir, "newapi-welfare")!;
    expect(updated.group).toBe("pure_labor");
    expect(updated.autoRotate).toBe(true);
    expect(updated.models.find((m) => m.id === "gpt-4.1")?.enabled).toBe(false);
    expect(updated.models.find((m) => m.id === "deepseek-r1")?.enabled).toBe(true);
  });
});
