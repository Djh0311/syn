// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import * as store from "../src/renderer/store/workbenchStore";
import { ApiKeyProvidersSection } from "../src/renderer/widgets/VendorModelList/ApiKeyProvidersSection";
import { ModelPicker, entryDisplayName } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { entryLabel } from "../src/renderer/store/gatewayLabels";

let root: Root;
let host: HTMLDivElement;

function makeProvider(overrides: Partial<ApiKeyProviderPublic> = {}): ApiKeyProviderPublic {
  const now = "2026-12-09T00:00:00.000Z";
  return {
    providerId: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    enabled: true,
    hasApiKey: true,
    keyHint: "sk-o...1234",
    models: [{ id: "nousresearch/muse-ember-1.1:free", displayName: "Muse Ember 1.1 (Free)" }],
    defaultHeaders: { "HTTP-Referer": "https://syn.local", "X-Title": "Syn" },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("ApiKeyProvidersSection & OpenCode/APIKey UI labels", () => {
  it("renders multi-channel cards and supports adding via preset, toggling, fetching models, manual model CRUD, testing, and deleting", async () => {
    let providers: ApiKeyProviderPublic[] = [
      makeProvider(),
      makeProvider({
        providerId: "deepseek",
        displayName: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        keyHint: "sk-d...abcd",
        models: [{ id: "deepseek-chat" }],
        defaultHeaders: undefined,
      }),
    ];

    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, id, input = {}) => {
      if (id === "gateway_apikey_providers_list") {
        return { result: { providers }, idempotentReplay: false };
      }
      if (id === "gateway_apikey_provider_upsert") {
        const payload = input as Record<string, unknown>;
        const pid = String(payload.providerId || "local-ollama");
        const existing = providers.find((p) => p.providerId === pid);
        const next: ApiKeyProviderPublic = makeProvider({
          ...(existing ?? {}),
          providerId: pid,
          displayName: String(payload.displayName),
          baseUrl: String(payload.baseUrl),
          enabled: typeof payload.enabled === "boolean" ? payload.enabled : (existing?.enabled ?? true),
          hasApiKey: payload.clearApiKey ? false : Boolean(payload.apiKey || existing?.hasApiKey),
          keyHint: payload.apiKey ? "sk-n...9999" : existing?.keyHint,
          models: Array.isArray(payload.models)
            ? (payload.models as ApiKeyProviderPublic["models"])
            : (existing?.models ?? []),
        });
        providers = existing
          ? providers.map((p) => (p.providerId === pid ? next : p))
          : [...providers, next];
        return { result: { provider: next }, idempotentReplay: false };
      }
      if (id === "gateway_apikey_provider_fetch_models") {
        const pid = String((input as { providerId: string }).providerId);
        const updated = makeProvider({
          ...providers.find((p) => p.providerId === pid)!,
          models: [
            { id: "nousresearch/muse-ember-1.1:free", displayName: "Muse Ember 1.1 (Free)" },
            { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4" },
          ],
        });
        providers = providers.map((p) => (p.providerId === pid ? updated : p));
        return {
          result: { provider: updated, fetchedCount: 2, models: updated.models },
          idempotentReplay: false,
        };
      }
      if (id === "gateway_apikey_provider_test") {
        const pid = String((input as { providerId: string }).providerId);
        const existing = providers.find((p) => p.providerId === pid)!;
        const updated = makeProvider({
          ...existing,
          models: [
            ...existing.models,
            { id: "openai/gpt-5", displayName: "GPT-5", vendor: "OpenAI", enabled: true },
          ],
        });
        providers = providers.map((p) => (p.providerId === pid ? updated : p));
        return {
          result: {
            ok: true,
            providerId: pid,
            latencyMs: 42,
            modelCount: updated.models.length,
            statusCode: 200,
            message: `连接成功 (42ms，发现 ${updated.models.length} 个模型)`,
            models: updated.models,
            provider: updated,
          },
          idempotentReplay: false,
        };
      }
      if (id === "gateway_apikey_provider_delete") {
        const pid = String((input as { providerId: string }).providerId);
        providers = providers.filter((p) => p.providerId !== pid);
        return { result: { ok: true, providerId: pid }, idempotentReplay: false };
      }
      throw new Error(`Unexpected capability: ${id}`);
    });

    await act(async () => {
      root.render(h(ApiKeyProvidersSection, { nodeId: "n1" }));
    });
    await flush();

    // Renders both channels simultaneously without overwriting
    expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-deepseek"]')).toBeTruthy();
    expect(host.textContent).toContain("sk-o...1234");
    expect(host.textContent).toContain("sk-d...abcd");

    // Open Add form, switch to Ollama preset, then back to OpenRouter preset, then add custom Ollama channel
    await act(async () => {
      (host.querySelector('[data-testid="apikey-add-toggle"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-testid="apikey-preset-openrouter"]') as HTMLButtonElement).click();
    });
    expect((host.querySelector('[data-testid="apikey-input-base-url"]') as HTMLInputElement).value).toBe(
      "https://openrouter.ai/api/v1",
    );
    await act(async () => {
      (host.querySelector('[data-testid="apikey-preset-ollama"]') as HTMLButtonElement).click();
    });
    expect((host.querySelector('[data-testid="apikey-input-base-url"]') as HTMLInputElement).value).toBe(
      "http://127.0.0.1:11434/v1",
    );

    await act(async () => {
      (host.querySelector('[data-testid="apikey-provider-form"]') as HTMLFormElement).dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(host.querySelector('[data-testid="apikey-provider-card-local-ollama"]')).toBeTruthy();
    // Auto-fetches models right after saving a new provider without requiring a second click
    expect(invokeSpy).toHaveBeenCalledWith("n1", "gateway_apikey_provider_fetch_models", {
      providerId: "local-ollama",
    });

    // [12-17 需求改版对齐]
    // 旧预期: 卡片内直接内联渲染拉取模型按钮(apikey-fetch-models-openrouter)、厂商模型列表/开关、手动模型折叠框与删除按钮，启停按钮文本含"已停用"。
    // 新预期: 对齐 accounts.png 后，拉取模型/删除站点/模型列表管理收进单卡底栏「更多」弹层(apikey-more-<id>，portal 渲染至 document.body)，
    //         模型分组/开关/手动增删收进「模型列表管理」弹窗(apikey-models-manage-<id>)，启停改为 Switch(aria-checked/aria-label)。
    // 依据: commit 2d69895 (src/renderer/widgets/VendorModelList/ApiKeyProvidersSection.tsx)

    // Fetch models on openrouter via "更多" popover menu
    await act(async () => {
      (host.querySelector('[data-testid="apikey-more-openrouter"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.body.querySelector('[data-testid="apikey-fetch-models-openrouter"]') as HTMLButtonElement).click();
    });
    await flush();

    // Open "模型列表管理" modal on openrouter & verify vendor grouping + per-model switch
    await act(async () => {
      (host.querySelector('[data-testid="apikey-models-manage-openrouter"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(document.body.textContent).toContain("Claude Sonnet 4");
    expect(document.body.querySelector('[title="lenny/apikey/openrouter/anthropic/claude-sonnet-4"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="apikey-vendor-group-openrouter-Anthropic"]')).toBeTruthy();

    // Toggle individual model switch off on openrouter
    const modelSwitch = document.body.querySelector(
      '[data-testid="apikey-model-toggle-openrouter-anthropic/claude-sonnet-4"]',
    ) as HTMLButtonElement;
    expect(modelSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      modelSwitch.click();
    });
    await flush();
    expect(
      document.body
        .querySelector('[data-testid="apikey-model-toggle-openrouter-anthropic/claude-sonnet-4"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // Test connection on openrouter immediately merges discovered models into the provider card/modal
    expect(document.body.querySelector('[title="lenny/apikey/openrouter/openai/gpt-5"]')).toBeNull();
    await act(async () => {
      (host.querySelector('[data-testid="apikey-test-openrouter"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="apikey-test-result-openrouter"]')?.textContent).toContain("连接成功");
    expect(document.body.textContent).toContain("GPT-5");
    expect(document.body.querySelector('[title="lenny/apikey/openrouter/openai/gpt-5"]')).toBeTruthy();

    // Switch models modal to deepseek -> verify collapsed manual <details> and manual add/remove model ID
    await act(async () => {
      (host.querySelector('[data-testid="apikey-models-manage-deepseek"]') as HTMLButtonElement).click();
    });
    await flush();
    const manualDetails = document.body.querySelector(
      '[data-testid="apikey-manual-details-deepseek"]',
    ) as HTMLDetailsElement;
    expect(manualDetails).toBeTruthy();
    expect(manualDetails.open).toBe(false);

    // Manual add model ID on deepseek
    const input = document.body.querySelector('[data-testid="apikey-add-model-input-deepseek"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "deepseek-reasoner");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (document.body.querySelector('[data-testid="apikey-add-model-btn-deepseek"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(document.body.textContent).toContain("deepseek-reasoner");

    // Manual remove model ID on deepseek
    await act(async () => {
      (document.body.querySelector('[data-testid="apikey-remove-model-deepseek-deepseek-reasoner"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(document.body.querySelector('[data-testid="apikey-remove-model-deepseek-deepseek-reasoner"]')).toBeNull();

    // Toggle enabled on deepseek (now rendered as Switch with aria-checked/aria-label)
    const deepseekToggle = host.querySelector('[data-testid="apikey-toggle-deepseek"]') as HTMLButtonElement;
    expect(deepseekToggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      deepseekToggle.click();
    });
    await flush();
    const deepseekToggleAfter = host.querySelector('[data-testid="apikey-toggle-deepseek"]') as HTMLButtonElement;
    expect(deepseekToggleAfter.getAttribute("aria-checked")).toBe("false");
    expect(deepseekToggleAfter.getAttribute("aria-label")).toContain("已停用");

    // Delete local-ollama via "更多" popover menu
    await act(async () => {
      (host.querySelector('[data-testid="apikey-more-local-ollama"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.body.querySelector('[data-testid="apikey-delete-local-ollama"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="apikey-provider-card-local-ollama"]')).toBeNull();
    expect(invokeSpy).toHaveBeenCalled();
  });

  it("maps OpenCode, legacy Hermes, and API Key gateway labels in gatewayLabels and ModelPicker", () => {
    expect(entryLabel("opencode")).toBe("OpenCode");
    expect(entryLabel("hermes")).toBe("Hermes（已下线）");
    expect(entryLabel("hermes-work")).toBe("Hermes（已下线）");
    expect(entryLabel("apikey")).toBe("API Key 网关");
    expect(entryLabel("apikey/openrouter")).toBe("API Key 网关");
    expect(entryDisplayName({ id: "opencode", label: "OpenCode" })).toBe("OpenCode");

    const html = renderToStaticMarkup(
      h(ModelPicker, {
        entries: [
          {
            id: "opencode",
            label: "OpenCode",
            command: "/usr/local/bin/opencode",
            installed: true,
            isolated: true,
            capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
            models: [{ modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
          },
        ],
        entryId: "opencode",
        modelId: "gemini-4-hydrogen",
        onSelect: vi.fn(),
      }),
    );
    expect(html).toContain("Gemini 4 Hydrogen");
  });

  it("isolates standard vs pure_labor via groupFilter, defaults pure_labor creation, clears uncommitted form on switch, rejects cross-group duplicate providerId, and notifies onProvidersChange", async () => {
    let providers: ApiKeyProviderPublic[] = [
      // Missing `group` must fall into "standard"
      makeProvider({ providerId: "openrouter", displayName: "OpenRouter", group: undefined }),
      makeProvider({
        providerId: "deepseek",
        displayName: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        group: "standard",
      }),
      makeProvider({
        providerId: "jarvis",
        displayName: "Jarvis 公益站",
        baseUrl: "https://jarvis.example.test/v1",
        group: "pure_labor",
        autoRotate: true,
        urgencyTier: "24h_trial",
      }),
    ];

    const invokeSpy = vi.spyOn(store, "invokeCapability").mockImplementation(async (_nodeId, id, input = {}) => {
      if (id === "gateway_apikey_providers_list") {
        return { result: { providers }, idempotentReplay: false };
      }
      if (id === "gateway_apikey_provider_upsert") {
        const payload = input as Record<string, unknown>;
        const pid = String(payload.providerId || "custom-provider");
        const next: ApiKeyProviderPublic = makeProvider({
          providerId: pid,
          displayName: String(payload.displayName),
          baseUrl: String(payload.baseUrl),
          group: (payload.group as ApiKeyProviderPublic["group"]) ?? "standard",
          autoRotate: Boolean(payload.autoRotate),
          enabled: typeof payload.enabled === "boolean" ? payload.enabled : true,
          models: [],
        });
        providers = [...providers, next];
        return { result: { provider: next }, idempotentReplay: false };
      }
      if (id === "gateway_apikey_provider_fetch_models") {
        const pid = String((input as { providerId: string }).providerId);
        const found = providers.find((p) => p.providerId === pid)!;
        return { result: { provider: found, fetchedCount: 0, models: found.models }, idempotentReplay: false };
      }
      throw new Error(`Unexpected capability: ${id}`);
    });

    const onProvidersChange = vi.fn();
    const setInputValue = async (selector: string, val: string) => {
      const el = host.querySelector<HTMLInputElement>(selector)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    // 1. Standard group shows openrouter (missing group) + deepseek, hides jarvis (pure_labor)
    await act(async () => {
      root.render(h(ApiKeyProvidersSection, { nodeId: "n1", groupFilter: "standard", onProvidersChange }));
    });
    await flush();

    expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-deepseek"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-jarvis"]')).toBeNull();
    onProvidersChange.mockClear();

    // 2. Open form in standard group and try creating cross-group duplicate providerId "jarvis" -> MUST be rejected
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="apikey-add-toggle"]')!.click();
    });
    await setInputValue('[data-testid="apikey-input-display-name"]', "Cross Group Draft");
    await setInputValue('[data-testid="apikey-input-provider-id"]', "jarvis");
    await setInputValue('[data-testid="apikey-input-base-url"]', "https://dup.example.test/v1");
    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="apikey-provider-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(
      invokeSpy.mock.calls.filter(([, cap]) => cap === "gateway_apikey_provider_upsert"),
    ).toHaveLength(0);
    expect(onProvidersChange).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="apikey-provider-form"]')).toBeTruthy();

    // 3. Switch groupFilter to "pure_labor" while uncommitted form is open -> clears uncommitted form, shows only pure_labor
    await act(async () => {
      root.render(h(ApiKeyProvidersSection, { nodeId: "n1", groupFilter: "pure_labor", onProvidersChange }));
    });
    await flush();

    expect(host.querySelector('[data-testid="apikey-provider-form"]')).toBeNull();
    expect(host.querySelector('[data-testid="apikey-providers-section"] h3')?.textContent).toContain("纯苦力池");
    expect(host.querySelector('[data-testid="apikey-provider-card-jarvis"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="apikey-provider-card-openrouter"]')).toBeNull();
    expect(host.querySelector('[data-testid="apikey-provider-card-deepseek"]')).toBeNull();

    // 4. Open Add form under pure_labor -> clean form (no stale standard draft), defaults group="pure_labor" & autoRotate=true
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="apikey-add-toggle"]')!.click();
    });
    expect(host.querySelector<HTMLInputElement>('[data-testid="apikey-input-display-name"]')!.value).not.toBe(
      "Cross Group Draft",
    );
    expect(host.querySelector<HTMLInputElement>('[data-testid="apikey-input-auto-rotate"]')!.checked).toBe(true);

    // 5. Cross-group duplicate providerId "openrouter" (in standard group) MUST also be rejected under pure_labor
    await setInputValue('[data-testid="apikey-input-display-name"]', "Dup Standard");
    await setInputValue('[data-testid="apikey-input-provider-id"]', "openrouter");
    await setInputValue('[data-testid="apikey-input-base-url"]', "https://dup-std.example.test/v1");
    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="apikey-provider-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(
      invokeSpy.mock.calls.filter(([, cap]) => cap === "gateway_apikey_provider_upsert"),
    ).toHaveLength(0);

    // 6. Creating a unique provider under pure_labor submits group="pure_labor", autoRotate=true and calls onProvidersChange
    onProvidersChange.mockClear();
    await setInputValue('[data-testid="apikey-input-display-name"]', "Welfare Pool New");
    await setInputValue('[data-testid="apikey-input-provider-id"]', "welfare-new");
    await setInputValue('[data-testid="apikey-input-base-url"]', "https://welfare-new.example.test/v1");
    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="apikey-provider-form"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();

    expect(invokeSpy).toHaveBeenCalledWith(
      "n1",
      "gateway_apikey_provider_upsert",
      expect.objectContaining({
        providerId: "welfare-new",
        group: "pure_labor",
        autoRotate: true,
      }),
    );
    expect(host.querySelector('[data-testid="apikey-provider-card-welfare-new"]')).toBeTruthy();
    expect(onProvidersChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ providerId: "welfare-new", group: "pure_labor" })]),
    );

    // 7. Manual refresh triggers onProvidersChange(list) on success, and onProvidersChange(null) + offline notice on { unavailable: true, providers: [] }
    const refreshedProvider = makeProvider({
      providerId: "refreshed-pl",
      displayName: "Refreshed Pure Labor",
      baseUrl: "https://refreshed.example.test/v1",
      group: "pure_labor",
      autoRotate: true,
    });
    providers = [...providers, refreshedProvider];
    onProvidersChange.mockClear();
    const refreshBtn = () => host.querySelector<HTMLButtonElement>('button[title="刷新渠道列表"]')!;
    await act(async () => {
      refreshBtn().click();
    });
    await flush();
    expect(host.querySelector('[data-testid="apikey-provider-card-refreshed-pl"]')).toBeTruthy();
    expect(onProvidersChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ providerId: "refreshed-pl", group: "pure_labor" })]),
    );

    invokeSpy.mockImplementationOnce(async () => ({
      result: { unavailable: true, providers: [] },
      idempotentReplay: false,
    }));
    onProvidersChange.mockClear();
    await act(async () => {
      refreshBtn().click();
    });
    await flush();
    expect(onProvidersChange).toHaveBeenCalledWith(null);
    expect(host.querySelector('[data-testid="apikey-load-error"]')).toBeTruthy();
    expect(host.textContent).not.toContain("暂未配置");
  });
});
