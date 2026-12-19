import { describe, expect, it } from "vitest";
import { sortModelsForDisplay } from "../src/shared/modelSorting";
import { groupApiKeyProviderModelsByVendor, groupVisibleModelFamilies } from "../src/renderer/store/apiKeyModelGrouping";
import { groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/modelPickerHelpers";
import type { AcpEntryDescriptor } from "../src/shared/protocol";

describe("v0.3.7 dynamic per-vendor model sorting", () => {
  it("orders Anthropic models newest generation DESC, flagship tier first, canonical before modifiers", () => {
    const raw = [
      { id: "openrouter/anthropic/claude-opus-4.1", name: "OpenRouter / Claude Opus 4.1", vendor: "Anthropic" },
      { id: "lenny/claude-haiku-5-5-1m", name: "Claude Haiku 5.5 (@1m)", vendor: "Anthropic" },
      { id: "lenny/claude-opus-5-5-fast", name: "Claude Opus 5.5 (fast)", vendor: "Anthropic" },
      { id: "lenny/claude-fable-5-2", name: "Claude Fable 5.2", vendor: "Anthropic" },
      { id: "lenny/claude-sonnet-5-5", name: "Claude Sonnet 5.5", vendor: "Anthropic" },
      { id: "lenny/apikey/openrouter/anthropic/claude-opus-5.5", name: "Anthropic: Claude Opus 5.5", vendor: "Anthropic" },
      { id: "lenny/claude-opus-5-5-1m", name: "Claude Opus 5.5 (@1m)", vendor: "Anthropic" },
      { id: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", vendor: "Anthropic" },
      { id: "lenny/claude-haiku-5-5", name: "Claude Haiku 5.5", vendor: "Anthropic" },
      { id: "openrouter/anthropic/claude-opus-latest", name: "OpenRouter / Claude Opus Latest", vendor: "Anthropic" },
      { id: "lenny/claude-sonnet-4-6", name: "Claude Sonnet 4.6", vendor: "Anthropic" },
      { id: "lenny/claude-opus-4-6", name: "Claude Opus 4.6", vendor: "Anthropic" },
    ];
    const sorted = sortModelsForDisplay(raw, (m) => m);
    expect(sorted.map((m) => m.name)).toEqual([
      "Claude Opus 5.5",
      "Anthropic: Claude Opus 5.5",
      "Claude Opus 5.5 (@1m)",
      "Claude Opus 5.5 (fast)",
      "Claude Sonnet 5.5",
      "Claude Haiku 5.5",
      "Claude Haiku 5.5 (@1m)",
      "Claude Fable 5.2",
      "Claude Opus 4.6",
      "Claude Sonnet 4.6",
      "OpenRouter / Claude Opus 4.1",
      "OpenRouter / Claude Opus Latest",
    ]);
  });

  it("orders OpenAI and Google models newest version DESC with flagship tiers first and keeps Fusion separate", () => {
    const openai = [
      { id: "gpt-6.1-terra", name: "6.1 Terra", vendor: "OpenAI" },
      { id: "gpt-6.2-sol", name: "6.2 Sol", vendor: "OpenAI" },
      { id: "o3", name: "o3", vendor: "OpenAI" },
      { id: "gpt-6.3-astra:batch", name: "OpenAI: GPT-6.3 Astra (batch)", vendor: "OpenAI" },
      { id: "gpt-6.2-astra", name: "6.2 Astra", vendor: "OpenAI" },
      { id: "gpt-6.3-astra", name: "OpenAI: GPT-6.3 Astra", vendor: "OpenAI" },
      { id: "gpt-6.1-sol", name: "6.1 Sol", vendor: "OpenAI" },
      { id: "o4-mini", name: "o4-mini", vendor: "OpenAI" },
    ];
    expect(sortModelsForDisplay(openai, (m) => m).map((m) => m.name)).toEqual([
      "OpenAI: GPT-6.3 Astra",
      "OpenAI: GPT-6.3 Astra (batch)",
      "6.2 Astra",
      "6.2 Sol",
      "6.1 Sol",
      "6.1 Terra",
      "o4-mini",
      "o3",
    ]);

    const google = [
      { id: "gemini-4-argon-1m", name: "Gemini 4 Argon (@1m)", vendor: "Google" },
      { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", vendor: "Google" },
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", vendor: "Google" },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)", vendor: "Google" },
      { id: "gemini-4-neon-300k", name: "Gemini 4 Neon (@300k)", vendor: "Google" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", vendor: "Google" },
      { id: "gemini-4-neon", name: "Gemini 4 Neon", vendor: "Google" },
      { id: "gemini-4-neon-1m", name: "Gemini 4 Neon (@1m)", vendor: "Google" },
      { id: "gemini-4-argon", name: "Gemini 4 Argon", vendor: "Google" },
    ];
    expect(sortModelsForDisplay(google, (m) => m).map((m) => m.name)).toEqual([
      "Gemini 4 Neon",
      "Gemini 4 Neon (@300k)",
      "Gemini 4 Neon (@1m)",
      "Gemini 4 Carbon",
      "Gemini 4 Hydrogen",
      "Gemini 4 Argon",
      "Gemini 4 Argon (@1m)",
      "Gemini 3.5 Flash-Lite",
      "Orchestrator (Neon)",
    ]);

    const mixedFusion = [
      { id: "devin/fusion-gpt-6.2-claude", name: "Fusion (GPT-6.2 Astra + Claude Haiku 5.5)", vendor: "Anthropic" },
      { id: "devin/claude-opus-5.5", name: "Claude Opus 5.5", vendor: "Anthropic" },
    ];
    expect(sortModelsForDisplay(mixedFusion, (m) => m).map((m) => m.name)).toEqual([
      "Claude Opus 5.5",
      "Fusion (GPT-6.2 Astra + Claude Haiku 5.5)",
    ]);
  });

  it("handles unknown future third-party model series dynamically and keeps series grouped with version DESC", () => {
    const models = [
      { id: "openrouter/aion-labs/aion-rp-llama-3.1-8b", name: "OpenRouter / Aion-RP 1.0 (8B)", vendor: "其他" },
      { id: "openrouter/aion-2.0", name: "OpenRouter / Aion-2.0", vendor: "其他" },
      { id: "openrouter/beam-1.0-501b", name: "OpenRouter / Beam 1.0 501B A23B", vendor: "其他" },
      { id: "openrouter/aion-3.5-mini", name: "OpenRouter / Aion 3.5 Mini", vendor: "其他" },
      { id: "openrouter/aion-3.0", name: "OpenRouter / Aion-3.0", vendor: "其他" },
      { id: "openrouter/aion-3.5", name: "OpenRouter / Aion 3.5", vendor: "其他" },
      { id: "openrouter/aion-4.2", name: "OpenRouter / Aion 4.2", vendor: "其他" },
    ];
    expect(sortModelsForDisplay(models, (m) => m).map((m) => m.name)).toEqual([
      "OpenRouter / Aion 4.2",
      "OpenRouter / Aion 3.5",
      "OpenRouter / Aion 3.5 Mini",
      "OpenRouter / Aion-3.0",
      "OpenRouter / Aion-2.0",
      "OpenRouter / Aion-RP 1.0 (8B)",
      "OpenRouter / Beam 1.0 501B A23B",
    ]);
  });

  it("never misclassifies serving modifiers like (batch) or (free) as dynamic thinking efforts and sorts picker groups cleanly", () => {
    const entry: AcpEntryDescriptor = {
      id: "lenny",
      label: "订阅网关",
      command: "lenny-pi-acp",
      installed: true,
      capabilities: { mcp: false, loadSession: true, cancel: true, nativeCompact: false },
      models: [
        { modelId: "lenny/grok-4-7", name: "Grok 4.7", vendor: "xAI" },
        { modelId: "lenny/apikey/openrouter/openai/gpt-6.3-astra:batch", name: "OpenAI: GPT-6.3 Astra (batch)", vendor: "OpenAI" },
        { modelId: "lenny/apikey/openrouter/openai/gpt-6.3-astra", name: "OpenAI: GPT-6.3 Astra", vendor: "OpenAI" },
        { modelId: "lenny/claude-sonnet-5-5", name: "Claude Sonnet 5.5", vendor: "Anthropic", efforts: ["low", "high"] },
        { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", vendor: "Anthropic", efforts: ["low", "high"] },
        { modelId: "lenny/apikey/openrouter/meta/muse-ember-1.1:free", name: "Meta: Muse Ember 1.1 (free)", vendor: "Meta" },
        { modelId: "lenny/muse-spark-open", name: "Muse Spark Open", vendor: "Meta" },
      ],
    };
    const families = groupEntryModelFamilies(entry);
    const batchFam = families.find((f) => f.variants.some((v) => v.modelId.includes(":batch")));
    expect(batchFam?.baseName).toBe("OpenAI: GPT-6.3 Astra (batch)");
    expect(batchFam?.variants[0]?.effort).toBeUndefined();

    const grouped = groupVisibleModelFamilies(families, { byEntry: false });
    expect([...grouped.keys()]).toEqual(["Anthropic", "OpenAI", "Meta", "xAI"]);
    expect(grouped.get("Anthropic")?.map((f) => f.baseName)).toEqual(["Claude Opus 5.5", "Claude Sonnet 5.5"]);
    expect(grouped.get("OpenAI")?.map((f) => f.baseName)).toEqual([
      "OpenAI: GPT-6.3 Astra",
      "OpenAI: GPT-6.3 Astra (batch)",
    ]);
    expect(grouped.get("Meta")?.map((f) => f.baseName)).toEqual([
      "Muse Spark Open",
      "Meta: Muse Ember 1.1 (free)",
    ]);

    const byVendor = groupApiKeyProviderModelsByVendor([
      { id: "anthropic/claude-opus-4.5", displayName: "Claude Opus 4.5" },
      { id: "anthropic/claude-opus-5.5", displayName: "Claude Opus 5.5" },
      { id: "anthropic/claude-sonnet-5.5", displayName: "Claude Sonnet 5.5" },
    ]);
    expect(byVendor[0]?.models.map((m) => m.displayName)).toEqual([
      "Claude Opus 5.5",
      "Claude Sonnet 5.5",
      "Claude Opus 4.5",
    ]);
  });
});
