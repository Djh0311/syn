/**
 * L0 pure single source of truth for model thinking/reasoning effort capabilities.
 * Shared across `account-gateway`, `kernel`, and `scripts` (kept free of `node:*` / infra / kernel imports).
 *
 * NOTE: `scripts/switch-lenny-entries.mjs` maintains an inline self-contained copy of the adaptive
 * Anthropic & thinkingLevelMap rules for standalone Pi adapter patching — keep both 100% aligned.
 */

export const PI_EXTENDED_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type PiExtendedThinkingLevel = (typeof PI_EXTENDED_THINKING_LEVELS)[number];

export const ANTHROPIC_ADAPTIVE_EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const ANTHROPIC_46_ADAPTIVE_EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
  "max",
];

export const OPENAI_REASONING_EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

export const GEMINI_3_4_REASONING_EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

export const LEGACY_REASONING_EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
];

export interface InferredModelEfforts {
  efforts: string[];
  defaultEffort?: string;
}

const LEADING_PREFIX_PATTERNS: readonly RegExp[] = [
  /^custom:magpie\//i,
  /^lenny:model\//i,
  /^lenny\//i,
  /^apikey\/[^/]+\//i,
  /^group\/lenny-u-/i,
  /^pure[-_]labor\//i,
  /^(?:openrouter|opencode|omp|codex|agy|antigravity|devin|cursor|factory|droid|warp|jarvis|magpie|windsurf|cline|kilo|kiro|amp|claude-code)\//i,
  /^(?:google-ai-ultra|google-ai-plan|google-antigravity|zhipuai-coding-plan|zhipu-coding-plan|coding-plan|vertex|bedrock|azure|fireworks|together|groq|cerebras|siliconflow|dashscope|volcengine|ark|cloudflare|github-copilot|copilot)\//i,
  /^(?:anthropic|openai|google|meta|meta-llama|deepseek|deepseek-ai|qwen|alibaba|zhipu|zhipuai|z-ai|xai|x-ai|moonshot|moonshotai|minimax|mistral|mistralai|cognition)\//i,
];

const NON_REASONING_MODEL_RE =
  /(?:^|[-_./])(?:embed(?:ding)?s?|whisper|tts|text-to-speech|speech|audio|transcribe|dall-?e|imagen|image|midjourney|flux|sdxl|stable-diffusion|moderation|rerank(?:er)?|bge|jina-embeddings|realtime|search-preview|non-reasoning)(?:$|[-_./])/i;

const NON_REASONING_FLASH_LITE_RE = /flash-lite/i;

/**
 * Strips routing/entry/relay/vendor prefixes and trailing context/effort/service-tier qualifiers
 * to obtain the bare lowercase model identifier for capability checks.
 */
export function stripModelPrefixesForCapability(modelId: string): string {
  if (typeof modelId !== "string") return "";
  let bare = modelId.trim();
  if (!bare) return "";
  for (let i = 0; i < 12; i++) {
    const prev = bare;
    for (const re of LEADING_PREFIX_PATTERNS) {
      bare = bare.replace(re, "");
    }
    if (bare === prev) break;
  }
  // Strip bracketed effort or context suffixes like `[xhigh]`, `[1m]`, `[200k]`
  bare = bare.replace(/(?:\[[a-z0-9_-]+\])+$/i, "");
  // Strip unified group effort suffix `--xhigh`
  bare = bare.replace(/--[a-z0-9_-]+$/i, "");
  // Strip `@200k` / `@1m` context suffixes
  bare = bare.replace(/@\d+[km]$/i, "");
  // Strip service tier suffixes
  bare = bare.replace(/-(?:fast|lightning|priority|turbo)$/i, "");
  return bare.trim().toLowerCase();
}

/**
 * Identifies all adaptive-thinking Claude models:
 * - Claude Opus 4.6 / 4.7 / 4.8 / 4.9 / 5+ / 5.5 (both `-` and `.` separators, prefix/suffix version order)
 * - Claude Sonnet 4.6 / 4.7+ / 5+
 * - Claude Haiku 5+
 * - Claude Fable 5*
 */
export function isAdaptiveAnthropicModel(modelId: string): boolean {
  const bare = stripModelPrefixesForCapability(modelId);
  if (!bare) return false;
  return (
    /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\d)(?:[-.@]|$)/.test(bare) ||
    /^claude-(?:[5-9]|[1-9]\d)(?:[.-]\d+)?-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare) ||
    /^claude-(?:opus|sonnet)-4[.-](?:[6-9]|[1-9]\d)(?:[-.@]|$)/.test(bare) ||
    /^claude-4[.-](?:[6-9]|[1-9]\d)-(?:opus|sonnet)(?:[-.@]|$)/.test(bare)
  );
}

/**
 * Returns `true` for Claude 4.7+ / 5+ / Fable 5+ models where upstream rejects `temperature`
 * (and `top_p`/`top_k`) and requires adaptive thinking rather than legacy `budget_tokens`.
 * Returns `false` for Claude 4.6 and older models.
 */
export function requiresAnthropicNoTemperature(modelId: string): boolean {
  const bare = stripModelPrefixesForCapability(modelId);
  if (!bare) return false;
  return (
    /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\d)(?:[-.@]|$)/.test(bare) ||
    /^claude-(?:[5-9]|[1-9]\d)(?:[.-]\d+)?-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare) ||
    /^claude-(?:opus|sonnet|haiku|fable)-4[.-](?:[7-9]|[1-9]\d)(?:[-.@]|$)/.test(bare) ||
    /^claude-4[.-](?:[7-9]|[1-9]\d)-(?:opus|sonnet|haiku|fable)(?:[-.@]|$)/.test(bare)
  );
}

/**
 * Infers real supported thinking/reasoning effort tiers for API Key & pure-labor models.
 * Returns `{ efforts: [] }` for non-reasoning or unrecognized models (never fabricates unsupported tiers).
 */
export function inferApiKeyModelEfforts(modelId: string): InferredModelEfforts {
  const bare = stripModelPrefixesForCapability(modelId);
  if (!bare || bare === "auto") return { efforts: [] };

  // Explicitly exclude non-reasoning models first.
  if (NON_REASONING_MODEL_RE.test(bare)) {
    return { efforts: [] };
  }
  if (NON_REASONING_FLASH_LITE_RE.test(bare) && !/thinking|reason/i.test(bare)) {
    return { efforts: [] };
  }
  if (/^(?:gpt-3\.5|gpt-4(?:o(?:-mini)?|-turbo)?(?:$|[-.])|claude-3-(?:haiku|sonnet|opus)|claude-3[.-]5-haiku|gemini-(?:1\.|2\.0))/.test(bare)) {
    return { efforts: [] };
  }

  // Adaptive Anthropic models (Opus/Sonnet 4.6+, Opus/Sonnet/Haiku/Fable 5+).
  if (isAdaptiveAnthropicModel(bare)) {
    const efforts = requiresAnthropicNoTemperature(bare)
      ? [...ANTHROPIC_ADAPTIVE_EFFORTS]
      : [...ANTHROPIC_46_ADAPTIVE_EFFORTS];
    return { efforts, defaultEffort: "high" };
  }

  // Legacy Claude extended thinking models (3.7 Sonnet, 4.0/4.1/4.5 Opus/Sonnet).
  if (/^claude-(?:(?:3[.-]7|4(?:[.-][0-5])?)-(?:opus|sonnet)|(?:opus|sonnet)-(?:3[.-]7|4(?:[.-][0-5])?))(?:[-.@]|$)/.test(bare)) {
    return { efforts: [...LEGACY_REASONING_EFFORTS], defaultEffort: "high" };
  }

  // OpenAI / xAI reasoning models: GPT-6*, GPT-5*, o1, o3, o4, Codex, Grok-4*.
  if (/^(?:gpt-[56](?:[.-]|$)|o[134](?:[.-]|$)|codex(?:[.-]|$)|grok-4(?:[.-]|$))/.test(bare)) {
    if (/(?:^|[-.])chat(?:$|[-.])/.test(bare)) return { efforts: [] };
    return { efforts: [...OPENAI_REASONING_EFFORTS], defaultEffort: "high" };
  }

  // Gemini 3 / 4 reasoning models (explicitly excludes Gemini 2.5 and NEVER includes `max`).
  if (/^gemini-[34](?:[.-]|$)/.test(bare)) {
    return { efforts: [...GEMINI_3_4_REASONING_EFFORTS], defaultEffort: "high" };
  }

  // Gemini 2.5 reasoning models (budget-based: low/medium/high only, never xhigh/max).
  if (/^gemini-2[.-]5-(?:pro|flash)(?:[-.@]|$)/.test(bare)) {
    return { efforts: [...LEGACY_REASONING_EFFORTS], defaultEffort: "high" };
  }

  // Explicit reasoning-family models from other vendors (DeepSeek R1/Reasoner, QwQ, *-thinking).
  if (/^(?:deepseek-r1|deepseek-reasoner|qwq)(?:[-.@]|$)/.test(bare) || /(?:^|[-.])thinking(?:$|[-.])/.test(bare)) {
    return { efforts: [...LEGACY_REASONING_EFFORTS], defaultEffort: "high" };
  }

  return { efforts: [] };
}

function normalizeRawPiThinkingLevel(raw: unknown): PiExtendedThinkingLevel | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "none" || s === "off" || s === "default" || s === "disabled") return "off";
  if (s === "thinking") return "medium";
  if (s === "ultra" || s === "extra-high" || s === "extra_high") return "xhigh";
  return (PI_EXTENDED_THINKING_LEVELS as readonly string[]).includes(s)
    ? (s as PiExtendedThinkingLevel)
    : null;
}

/**
 * Filters raw thinking effort levels against wire protocol and model capabilities.
 * - For `google-generative-ai` (or Gemini models): ALWAYS strips `max` (Pi Google adapter throws on `max`),
 *   and strips `xhigh` for Gemini 2.5.
 * - Preserves `low`/`medium`/`high`/`xhigh` and real `max` for adaptive Anthropic and OpenAI protocols.
 */
export function sanitizeThinkingLevels(
  api: string | undefined,
  rawLevels: readonly string[],
  modelId?: string,
): PiExtendedThinkingLevel[] {
  const mappedSet = new Set<PiExtendedThinkingLevel>();
  for (const raw of rawLevels) {
    const lvl = normalizeRawPiThinkingLevel(raw);
    if (lvl) mappedSet.add(lvl);
  }
  const ordered = PI_EXTENDED_THINKING_LEVELS.filter((lvl) => mappedSet.has(lvl));
  const bare = modelId ? stripModelPrefixesForCapability(modelId) : "";
  const isGoogle = api === "google-generative-ai" || (!api && /^gemini\b/.test(bare));
  if (isGoogle) {
    const isGemini25 = /^gemini-2[.-]5(?:[.-]|$)/.test(bare);
    return ordered.filter((lvl) => lvl !== "max" && (!isGemini25 || lvl !== "xhigh"));
  }
  return ordered;
}

/**
 * Builds a Pi-compatible `thinkingLevelMap` filtered by wire protocol and model capabilities.
 * Returns `undefined` when no non-`off` thinking levels remain.
 */
export function sanitizeThinkingLevelMap(
  api: string | undefined,
  rawLevels: readonly string[],
  modelId?: string,
): Record<PiExtendedThinkingLevel, string | null> | undefined {
  const allowed = sanitizeThinkingLevels(api, rawLevels, modelId);
  if (!allowed.some((lvl) => lvl !== "off")) return undefined;
  const allowedSet = new Set<PiExtendedThinkingLevel>(allowed);
  const map = {} as Record<PiExtendedThinkingLevel, string | null>;
  for (const lvl of PI_EXTENDED_THINKING_LEVELS) {
    map[lvl] = allowedSet.has(lvl) ? (lvl === "off" ? "none" : lvl) : null;
  }
  return map;
}
