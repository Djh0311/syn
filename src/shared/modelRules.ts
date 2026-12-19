import { splitLegacyModelEffort, stripModelEffortSuffix } from "./modelIdentity";

export type MeteredAgyModelFamily = "argon" | "carbon";

export interface RawModelPrice {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export interface NormalizedModelRate {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
  source: string;
}

export interface TokenCostChannels {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

export interface EstimatedModelCostResult {
  estimatedUsd: number | null;
  cacheSavingsUsd: number;
  pricingMissing: boolean;
}

const VALID_PRICE = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Single source of truth for AGY step model allowlist (replaces fragmented regexes in agyModel.ts).
 */
const AGY_STEP_MODEL_RE =
  /^(?:gemini|claude|gpt|o[1-9]|deepseek|glm|qwen|kimi|moonshot|minimax|mistral|codestral|gemma|orchestrator|swe-|devin)[a-zA-Z0-9_.:/@-]{0,90}$/i;

export function isRecognizedAgyStepModel(modelName: string): boolean {
  if (typeof modelName !== "string") return false;
  const { modelId } = splitLegacyModelEffort(modelName);
  const short = modelId.split("/").at(-1) ?? modelId;
  return AGY_STEP_MODEL_RE.test(short) || AGY_STEP_MODEL_RE.test(modelId);
}

/**
 * Single source of truth for AGY metered model family identification.
 */
export function classifyAgyMeteredFamily(
  model: unknown,
  allowArgonSubstring = false,
): MeteredAgyModelFamily | null {
  if (typeof model !== "string") return null;
  if (
    /(?:^|\/)gemini-4-argon(?:[-_[]|$)/i.test(model) ||
    (allowArgonSubstring && /gemini-4-argon/i.test(model))
  ) {
    return "argon";
  }
  if (/(?:^|\/)gemini-4-carbon(?:[-_[]|$)/i.test(model)) {
    return "carbon";
  }
  return null;
}

/**
 * Non-dollar-metered / subscription-included AGY models.
 * Covers `gemini-4-hydrogen*`, `gemini-pro-orchestrator*`, `claude*`, `gpt*`, `o\d*`, etc.
 * Unknown future Gemini 4 variants intentionally remain unmetered so they surface cleanly.
 */
export function isKnownZeroMultiplierAgyModel(model: string): boolean {
  const { modelId } = splitLegacyModelEffort(model.trim());
  const shortWithEffort = modelId.split("/").at(-1) ?? modelId;
  const { modelId: short } = stripModelEffortSuffix(shortWithEffort);
  return (
    /^(?:claude|gpt|o\d)[a-z0-9_.:/@-]*$/i.test(short) ||
    /^gemini-(?:pro(?:-orchestrator(?:-neon)?)?|flash|4-hydrogen(?:[-_a-z0-9]*)?|\d+(?:\.\d+)?(?:-(?:pro|flash|ultra|neon))?)$/i.test(
      short,
    )
  );
}

/**
 * Single authoritative built-in fallback pricing table (USD per 1M tokens).
 * Pure data; disk catalog overlays remain in L2 (`src/infra/gateway/pricing.ts`).
 */
export const BUILTIN_MODEL_PRICING_RULES: ReadonlyArray<{
  readonly family: string;
  readonly pattern: RegExp;
  readonly input: number;
  readonly output: number;
}> = Object.freeze([
  { family: "anthropic-opus-4-early", pattern: /opus-4-[01](?:$|[^0-9])|opus-4(?:-\d{8})?$/, input: 15, output: 75 },
  { family: "anthropic-opus", pattern: /opus/, input: 5, output: 25 },
  { family: "anthropic-sonnet", pattern: /sonnet/, input: 3, output: 15 },
  { family: "anthropic-haiku", pattern: /haiku/, input: 1, output: 5 },
  { family: "openai-gpt5-nano", pattern: /gpt-5.*nano/, input: 0.05, output: 0.4 },
  { family: "openai-gpt5-mini", pattern: /gpt-5.*mini/, input: 0.25, output: 2 },
  { family: "openai-gpt6", pattern: /gpt-6/, input: 5, output: 30 },
  { family: "openai-gpt5-codex", pattern: /gpt-5|codex/, input: 1.25, output: 10 },
  { family: "openai-o-series-mini", pattern: /(?:^|\/)o[1-4]-mini/, input: 1.1, output: 4.4 },
  { family: "openai-o-series", pattern: /(?:^|\/)o[1-4](?:$|[-_.])/, input: 2, output: 8 },
  { family: "google-gemini-flash", pattern: /gemini.*flash/, input: 0.5, output: 3 },
  { family: "google-gemini-pro-orchestrator", pattern: /gemini-pro-orchestrator/, input: 2, output: 12 },
  { family: "google-gemini-34", pattern: /gemini-[34]/, input: 2, output: 12 },
  { family: "cognition-devin-swe", pattern: /^swe-|devin/, input: 1.5, output: 6 },
  { family: "deepseek", pattern: /deepseek/, input: 0.28, output: 0.42 },
  { family: "zhipu-glm", pattern: /glm/, input: 1, output: 3 },
  { family: "qwen", pattern: /qwen/, input: 0.8, output: 3 },
  { family: "moonshot-kimi", pattern: /kimi/, input: 0.6, output: 2.5 },
]);

export function normalizeModelPrice(raw: RawModelPrice, source: string): NormalizedModelRate {
  const read = VALID_PRICE(raw.cache_read) ? raw.cache_read : raw.input * 0.1;
  const write = VALID_PRICE(raw.cache_write) ? raw.cache_write : raw.input * 1.25;
  return {
    inputPerM: raw.input,
    outputPerM: raw.output,
    cacheReadPerM: read,
    cacheWritePerM: write,
    source,
  };
}

export function lookupModelRate(
  model: string,
  catalogPrices?: ReadonlyMap<string, RawModelPrice>,
  catalogSourceName = "Magpie 模型目录",
): NormalizedModelRate | null {
  const { modelId } = splitLegacyModelEffort(model);
  const key = modelId.toLowerCase();
  const short = key.split("/").at(-1) ?? key;
  const catalogMatch = catalogPrices?.get(key) ?? catalogPrices?.get(short);
  if (catalogMatch && VALID_PRICE(catalogMatch.input) && VALID_PRICE(catalogMatch.output)) {
    return normalizeModelPrice(catalogMatch, catalogSourceName);
  }
  const builtin = BUILTIN_MODEL_PRICING_RULES.find((rule) => rule.pattern.test(short) || rule.pattern.test(key));
  if (!builtin) return null;
  return normalizeModelPrice({ input: builtin.input, output: builtin.output }, "Syn 内置估价");
}

/**
 * Unified USD cost estimation semantics:
 * - If a valid positive reportedCostUsd is present, uses it.
 * - If pricing is unknown (`rate === null`), returns `estimatedUsd: null` and `pricingMissing: true`
 *   (never silently treating unknown-rate models as `$0`!).
 */
export function estimateModelCostFromRate(
  rate: NormalizedModelRate | null,
  totals: TokenCostChannels,
  reportedCostUsd?: number | null,
): EstimatedModelCostResult {
  if (VALID_PRICE(reportedCostUsd) && reportedCostUsd > 0) {
    const cacheSavingsUsd = rate
      ? (totals.cachedInputTokens * Math.max(0, rate.inputPerM - rate.cacheReadPerM)) / 1e6
      : 0;
    return {
      estimatedUsd: reportedCostUsd,
      cacheSavingsUsd,
      pricingMissing: false,
    };
  }
  if (!rate) {
    return {
      estimatedUsd: null,
      cacheSavingsUsd: 0,
      pricingMissing: true,
    };
  }
  const estimatedUsd =
    (totals.uncachedInputTokens * rate.inputPerM +
      totals.cachedInputTokens * rate.cacheReadPerM +
      totals.cacheCreationTokens * rate.cacheWritePerM +
      totals.outputTokens * rate.outputPerM) /
    1e6;
  const cacheSavingsUsd =
    (totals.cachedInputTokens * Math.max(0, rate.inputPerM - rate.cacheReadPerM)) / 1e6;
  return {
    estimatedUsd,
    cacheSavingsUsd,
    pricingMissing: false,
  };
}
