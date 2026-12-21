import { z } from "zod";

/**
 * Single source of truth for thinking/reasoning effort levels across the repository.
 * Unifies known effort tiers with dynamic bracketed effort tokens without synthesizing `model[effort]`.
 */
export const KNOWN_EFFORT_LEVELS = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
  "persistent",
  "thinking",
] as const;

export type KnownEffortLevel = (typeof KNOWN_EFFORT_LEVELS)[number];
export type EffortLevel = KnownEffortLevel | (string & {});

/**
 * Dynamic bracketed effort token pattern (`[a-z][a-z0-9_-]{1,24}`, case-insensitive).
 * Must start with a letter so context-window tags like `[1m]` or `[200k]` are never parsed as effort.
 */
export const DYNAMIC_EFFORT_TOKEN_PATTERN = "[a-z][a-z0-9_-]{1,24}";
const DYNAMIC_EFFORT_TOKEN_RE = new RegExp(`^${DYNAMIC_EFFORT_TOKEN_PATTERN}$`, "i");
const DYNAMIC_STANDALONE_EFFORT_RE = /^[a-z][a-z0-9_]{1,24}$/i;

export const EffortLevelSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(new RegExp(`^${DYNAMIC_EFFORT_TOKEN_PATTERN}$`), "Invalid reasoning effort level");

export const EFFORT_ORDER: readonly KnownEffortLevel[] = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "thinking",
  "high",
  "xhigh",
  "ultra",
  "max",
  "persistent",
];

/**
 * Effort suffixes safe to strip when grouping sibling hyphenated variants (e.g. `gem-low`, `gem-high`).
 * Intentionally EXCLUDES `ultra` and `max` because `-ultra` and `-max` on model IDs denote
 * distinct model tiers (e.g. `qwen-max`, `gemini-ultra`, `claude-opus-4-max`), never reasoning effort.
 */
export const STRIPPABLE_HYPHEN_EFFORT_LEVELS = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "thinking",
] as const;

export type StrippableHyphenEffortLevel = (typeof STRIPPABLE_HYPHEN_EFFORT_LEVELS)[number];

const KNOWN_EFFORT_SET = new Set<string>(KNOWN_EFFORT_LEVELS);
const STRIPPABLE_HYPHEN_EFFORT_SET = new Set<string>(STRIPPABLE_HYPHEN_EFFORT_LEVELS);
const NON_EFFORT_QUALIFIER_WORDS = new Set([
  "default",
  "auto",
  "free",
  "paid",
  "api",
  "beta",
  "alpha",
  "preview",
  "experimental",
  "latest",
  "legacy",
  "deprecated",
  "fast",
  "turbo",
  "lightning",
  "priority",
  "batch",
  "tee",
  "exp",
  "nitro",
  "floor",
  "online",
  "exacto",
  "open",
  "neon",
  "carbon",
  "argon",
  "hydrogen",
  "pro",
  "plus",
  "lite",
  "mini",
  "nano",
  "flash",
  "standard",
  "custom",
  "local",
  "cloud",
  "instruct",
  "vision",
  "coder",
  "vertex",
  "distill",
  "chat",
  "base",
  "sonnet",
  "opus",
  "haiku",
  "gpt",
  "claude",
  "gemini",
  "codex",
  "qwen",
  "deepseek",
  "grok",
  "kimi",
  "glm",
  "minimax",
  "mistral",
  "llama",
  "devin",
  "agy",
  "droid",
  "openrouter",
  "new",
  "old",
  "rc",
  "ga",
  "stable",
  "nightly",
  "canary",
  "snapshot",
]);
const ALL_EFFORTS_GROUP = KNOWN_EFFORT_LEVELS.join("|");
const HYPHEN_EFFORTS_GROUP = STRIPPABLE_HYPHEN_EFFORT_LEVELS.join("|");

export const BRACKET_EFFORT_LEVEL_PATTERN = ALL_EFFORTS_GROUP;
export const HYPHEN_EFFORT_LEVEL_PATTERN = HYPHEN_EFFORTS_GROUP;

const BRACKET_EFFORT_RE = new RegExp(`^(.+?)\\[(${DYNAMIC_EFFORT_TOKEN_PATTERN})\\]$`, "i");
const PAREN_EFFORT_NAME_RE = new RegExp(`^(.*?)\\s*\\((${ALL_EFFORTS_GROUP})\\)$`, "i");
const PAREN_DYNAMIC_EFFORT_NAME_RE = new RegExp(`^(.*?)\\s*\\((${DYNAMIC_EFFORT_TOKEN_PATTERN})\\)$`, "i");
const HYPHEN_EFFORT_SUFFIX_RE = new RegExp(`^(.*?)[-/:](${HYPHEN_EFFORTS_GROUP})$`, "i");
const SERVICE_TIER_SUFFIX_RE = /^(.*)-(fast|lightning|priority|turbo)$/i;
const AT_CONTEXT_RE = /^(.*)@(\d+)(k|m)$/i;
const HYPHEN_CONTEXT_RE = /^(.*)-(100k|128k|200k|256k|300k|500k|1m|2m)$/i;

export function isEffortLevel(value: unknown): value is EffortLevel {
  return normalizeEffortLevel(value) !== undefined;
}

export function isStrippableHyphenEffortLevel(value: unknown): value is StrippableHyphenEffortLevel {
  return typeof value === "string" && STRIPPABLE_HYPHEN_EFFORT_SET.has(value.trim().toLowerCase());
}

export function normalizeEffortLevel(value: unknown): EffortLevel | undefined {
  if (typeof value !== "string") return undefined;
  const norm = value.trim().toLowerCase();
  if (!norm) return undefined;
  if (KNOWN_EFFORT_SET.has(norm)) return norm as KnownEffortLevel;
  if (NON_EFFORT_QUALIFIER_WORDS.has(norm)) return undefined;
  if (DYNAMIC_STANDALONE_EFFORT_RE.test(norm)) return norm;
  return undefined;
}

/**
 * Parse-only decomposition of a legacy `model[effort]` composite string.
 * Supports both known effort levels and dynamic bracketed effort tokens starting with `[a-z]`.
 * Never treats digit-prefixed context window tags like `[1m]` or `[200k]` as effort, and never synthesizes `model[effort]`.
 */
export function splitLegacyModelEffort(rawModelId: string): {
  modelId: string;
  effort?: EffortLevel;
} {
  const trimmed = rawModelId.trim();
  if (!trimmed) return { modelId: "" };
  const match = BRACKET_EFFORT_RE.exec(trimmed);
  if (!match) return { modelId: trimmed };
  const base = match[1].trim();
  const token = match[2].trim().toLowerCase();
  if (!base || !DYNAMIC_EFFORT_TOKEN_RE.test(token)) return { modelId: trimmed };
  return { modelId: base, effort: token };
}

/**
 * Parses a hyphen/slash/colon effort suffix (e.g. `gem-high` -> `{ baseId: "gem", effort: "high" }`).
 * Never strips `-ultra` or `-max` so distinct models are never merged together.
 */
export function splitHyphenEffortSuffix(rawModelId: string): {
  baseId: string;
  effort?: StrippableHyphenEffortLevel;
} | null {
  const trimmed = rawModelId.trim();
  const match = HYPHEN_EFFORT_SUFFIX_RE.exec(trimmed);
  if (!match) return null;
  const baseId = match[1].trim();
  const effort = match[2].toLowerCase() as StrippableHyphenEffortLevel;
  if (!baseId) return null;
  return { baseId, effort };
}

/**
 * Strips either a trailing `[effort]` or a trailing strippable hyphen effort suffix (`-low`, `-high`, etc.).
 * Never strips `-ultra` or `-max` (preserving `gemini-3-ultra`, `qwen-max`, etc.).
 */
export function stripModelEffortSuffix(rawModelId: string): {
  modelId: string;
  effort?: EffortLevel;
  syntax?: "bracket" | "hyphen";
} {
  const bracket = splitLegacyModelEffort(rawModelId);
  if (bracket.effort !== undefined) {
    return { modelId: bracket.modelId, effort: bracket.effort, syntax: "bracket" };
  }
  const hyphen = splitHyphenEffortSuffix(bracket.modelId);
  if (hyphen?.effort !== undefined) {
    return { modelId: hyphen.baseId, effort: hyphen.effort, syntax: "hyphen" };
  }
  return { modelId: bracket.modelId };
}

/**
 * Normalizes a model identifier to its lowercase effort-stripped base ID,
 * returning `""` when the input is nullish or blank.
 */
export function normalizeBaseModelId(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  return stripModelEffortSuffix(trimmed).modelId.toLowerCase();
}

/**
 * Compares two model identifiers by their normalized effort-stripped base ID.
 * Nullish and blank values both normalize to `""`, so null/blank vs non-empty returns `false`.
 */
export function isSameBaseModelId(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return normalizeBaseModelId(a) === normalizeBaseModelId(b);
}

/**
 * Returns true if the model ID already embeds a pre-baked effort suffix (`[effort]` or `-effort`).
 * Never treats `-ultra` or `-max` model tiers as pre-baked efforts.
 */
export function hasPrebakedEffortModelId(rawModelId: string): boolean {
  const trimmed = rawModelId.trim();
  if (!trimmed) return false;
  return (
    splitLegacyModelEffort(trimmed).effort !== undefined ||
    splitHyphenEffortSuffix(trimmed)?.effort !== undefined
  );
}

/**
 * Returns true when a model ID has stacked/poisoned effort suffixes such as `model-high[high]` or `model[low][high]`.
 * Preserves legitimate context+effort combinations like `claude-fable-5-2[1m][high]` and `qwen-max[high]`.
 */
export function isDoubleEffortModelId(rawModelId?: string | null): boolean {
  if (!rawModelId) return false;
  const outer = splitLegacyModelEffort(rawModelId);
  if (!outer.effort || !outer.modelId) return false;
  return hasPrebakedEffortModelId(outer.modelId);
}

/**
 * Heals stacked/poisoned double-effort model IDs and optionally unwraps `[effort]` back to a trusted base ID.
 */
export function sanitizeDoubleEffortModelId(
  rawModelId?: string | null,
  trustedBaseIds?: ReadonlySet<string>,
): string {
  if (!rawModelId) return "";
  let cur = rawModelId.trim();
  while (cur && isDoubleEffortModelId(cur)) {
    cur = splitLegacyModelEffort(cur).modelId;
  }
  if (trustedBaseIds?.size) {
    if (trustedBaseIds.has(cur)) return cur;
    const single = splitLegacyModelEffort(cur);
    if (single.effort && trustedBaseIds.has(single.modelId)) return single.modelId;
  }
  return cur;
}

/**
 * Converts a trailing strippable hyphen effort suffix (`model-high`) into `model[high]`, leaving `-max`/`-ultra` intact.
 */
export function toBracketedEffortModelId(rawModelId: string): string {
  const hyphen = splitHyphenEffortSuffix(rawModelId);
  if (!hyphen?.effort) return rawModelId;
  return `${hyphen.baseId}[${hyphen.effort}]`;
}

/**
 * Parses a display-name parenthesized effort annotation such as `Gemini (high)`,
 * `GPT-6.3 Astra (persistent)`, or dynamic effort tiers like `GPT-7 (quantum)`.
 * Ignores non-effort qualifiers such as `(Free)`, `(API)`, `(lightning)`, `(Preview)`.
 */
export function splitParenthesizedEffortName(
  rawName: string,
  expectedEffort?: string,
): {
  familyName: string;
  effort?: EffortLevel;
} {
  const trimmed = rawName.trim();
  const knownMatch = PAREN_EFFORT_NAME_RE.exec(trimmed);
  if (knownMatch) {
    const familyName = knownMatch[1].trim();
    const effort = knownMatch[2].trim().toLowerCase() as KnownEffortLevel;
    if (familyName && effort) return { familyName, effort };
  }
  const dynMatch = PAREN_DYNAMIC_EFFORT_NAME_RE.exec(trimmed);
  if (dynMatch) {
    const familyName = dynMatch[1].trim();
    const token = dynMatch[2].trim().toLowerCase();
    const normExpected = expectedEffort?.trim().toLowerCase();
    if (familyName && ((normExpected && token === normExpected) || normalizeEffortLevel(token))) {
      return { familyName, effort: token };
    }
  }
  return { familyName: trimmed };
}

export interface ParsedModelIdentity {
  rawId: string;
  baseModelId: string;
  providerPrefix?: string;
  effort?: EffortLevel;
  serviceTier?: string;
  contextTag?: string;
}

/**
 * Pure normalization & parsing of a model identifier into its structural dimensions.
 * Never strips `-ultra` or `-max` as an effort level and never generates `model[effort]`.
 */
export function parseModelIdentity(rawModelId: string): ParsedModelIdentity {
  const trimmed = rawModelId.trim();
  const bracketSplit = splitLegacyModelEffort(trimmed);
  let cursor = bracketSplit.modelId;
  let effort = bracketSplit.effort;

  let providerPrefix: string | undefined;
  const slashIdx = cursor.indexOf("/");
  if (slashIdx > 0) {
    providerPrefix = cursor.slice(0, slashIdx).trim();
    cursor = cursor.slice(slashIdx + 1).trim();
  }

  let serviceTier: string | undefined;
  const tierMatch = SERVICE_TIER_SUFFIX_RE.exec(cursor);
  if (tierMatch && tierMatch[1].trim()) {
    cursor = tierMatch[1].trim();
    serviceTier = tierMatch[2].toLowerCase();
  }

  if (!effort) {
    const hyphenSplit = splitHyphenEffortSuffix(cursor);
    if (hyphenSplit) {
      cursor = hyphenSplit.baseId;
      effort = hyphenSplit.effort;
    }
  }

  let contextTag: string | undefined;
  const atMatch = AT_CONTEXT_RE.exec(cursor);
  if (atMatch && atMatch[1].trim()) {
    cursor = atMatch[1].trim();
    contextTag = `${atMatch[2]}${atMatch[3].toLowerCase()}`;
  } else {
    const hyphenCtx = HYPHEN_CONTEXT_RE.exec(cursor);
    if (hyphenCtx && hyphenCtx[1].trim()) {
      cursor = hyphenCtx[1].trim();
      contextTag = hyphenCtx[2].toLowerCase();
    }
  }

  return {
    rawId: trimmed,
    baseModelId: cursor || bracketSplit.modelId,
    ...(providerPrefix ? { providerPrefix } : {}),
    ...(effort ? { effort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...(contextTag ? { contextTag } : {}),
  };
}

const VENDOR_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude|anthropic/i, "Anthropic"],
  [/openai|gpt|codex|\bo[1-9]\b/i, "OpenAI"],
  [/google|gemini|gemma|orchestrator/i, "Google"],
  [/deepseek/i, "DeepSeek"],
  [/xai|grok/i, "xAI"],
  [/kimi|moonshot/i, "Moonshot"],
  [/glm|z\.ai|zhipu/i, "Zhipu"],
  [/qwen|alibaba|dashscope/i, "Qwen"],
  [/minimax/i, "MiniMax"],
  [/mistral|codestral/i, "Mistral"],
  [/swe-|devin|cognition/i, "Cognition"],
];

export function normalizeVendorName(raw: string, fallback = raw.trim() || "其他"): string {
  return VENDOR_PATTERNS.find(([re]) => re.test(raw))?.[1] ?? fallback;
}

export type CanonicalModelVendor =
  | "OpenAI"
  | "Anthropic"
  | "Google"
  | "Meta"
  | "DeepSeek"
  | "Qwen"
  | "Zhipu"
  | "xAI"
  | "Moonshot"
  | "MiniMax"
  | "Mistral"
  | "Cognition"
  | "unknown";

const ROUTING_AND_RELAY_PREFIX_RES: readonly RegExp[] = [
  /^custom:magpie\//i,
  /^lenny:model\//i,
  /^lenny\//i,
  /^apikey\/[^/]+\//i,
  /^group\/lenny-u-/i,
  /^pure[-_]labor\//i,
  /^(?:openrouter|opencode|omp|codex|agy|antigravity|devin|cursor|factory|droid|warp|jarvis|magpie|windsurf|cline|kilo|kiro|amp|claude-code)\//i,
  /^(?:google-ai-ultra|google-ai-plan|google-antigravity|zhipuai-coding-plan|zhipu-coding-plan|coding-plan|vertex|bedrock|azure|fireworks|together|groq|cerebras|siliconflow|dashscope|volcengine|ark|cloudflare|github-copilot|copilot)\//i,
  /^(?:openai|anthropic|google|meta|meta-llama|deepseek|deepseek-ai|qwen|alibaba|zhipu|zhipuai|z-ai|xai|x-ai|moonshot|moonshotai|minimax|mistral|mistralai|cognition)\//i,
];

const ORIGINAL_MODEL_BODY_VENDOR_RULES: ReadonlyArray<readonly [RegExp, Exclude<CanonicalModelVendor, "unknown">]> = [
  [/^(?:claude(?:[-.\s\d]|$)|opus(?:[-.\s\d]|$)|sonnet(?:[-.\s\d]|$)|haiku(?:[-.\s\d]|$)|fable(?:[-.\s\d]|$))/i, "Anthropic"],
  [/^(?:gpt(?:[-.\s\d]|$)|chatgpt(?:[-.\s\d]|$)|o[134](?:[-.\s]|$)|codex(?:[-.\s\d]|$)|text-embedding-|whisper(?:[-.\s\d]|$)|dall-?e)/i, "OpenAI"],
  [/^(?:gemini(?:[-.\s\d]|$)|gemma(?:[-.\s\d]|$)|learnlm(?:[-.\s\d]|$)|imagen(?:[-.\s\d]|$)|veo(?:[-.\s\d]|$)|orchestrator(?:[-.\s\d]|$))/i, "Google"],
  [/^(?:llama(?:[-.\s\d]|$)|muse(?:[-.\s\d]|$)|maverick(?:[-.\s\d]|$)|scout(?:[-.\s\d]|$)|codellama(?:[-.\s\d]|$))/i, "Meta"],
  [/^deepseek(?:[-.\s\d]|$)/i, "DeepSeek"],
  [/^(?:qwen(?:[-.\s\d]|$)|qwq(?:[-.\s\d]|$)|qvq(?:[-.\s\d]|$)|wan(?:[-.\s\d]|$))/i, "Qwen"],
  [/^(?:glm(?:[-.\s\d]|$)|chatglm(?:[-.\s\d]|$)|codegeex(?:[-.\s\d]|$)|cogview(?:[-.\s\d]|$))/i, "Zhipu"],
  [/^grok(?:[-.\s\d]|$)/i, "xAI"],
  [/^(?:kimi(?:[-.\s\d]|$)|moonshot(?:[-.\s\d]|$))/i, "Moonshot"],
  [/^(?:minimax(?:[-.\s\d]|$)|abab\d)/i, "MiniMax"],
  [/^(?:mistral(?:[-.\s\d]|$)|mixtral(?:[-.\s\d]|$)|codestral(?:[-.\s\d]|$)|devstral(?:[-.\s\d]|$)|pixtral(?:[-.\s\d]|$)|ministral(?:[-.\s\d]|$)|magistral(?:[-.\s\d]|$))/i, "Mistral"],
  [/^swe(?:[-.\s\d]|$)/i, "Cognition"],
];

function stripRoutingAndRelayPrefixes(raw: string): string {
  let cursor = raw.trim();
  if (!cursor) return "";
  for (let i = 0; i < 12; i++) {
    const prev = cursor;
    for (const re of ROUTING_AND_RELAY_PREFIX_RES) {
      cursor = cursor.replace(re, "");
    }
    if (cursor === prev) break;
  }
  // Remove trailing bracketed effort / context window tags, group effort suffix, and `@context`.
  cursor = cursor
    .replace(/(?:\[[a-z0-9_-]+\])+$/i, "")
    .replace(/--[a-z0-9_-]+$/i, "")
    .replace(/@\d+[km]$/i, "")
    .trim();
  return cursor;
}

function matchOriginalVendorFromModelBody(rawBody: string): CanonicalModelVendor {
  const cleaned = stripRoutingAndRelayPrefixes(rawBody);
  if (!cleaned) return "unknown";
  // If an unrecognized custom channel/relay prefix remains (e.g. `my-relay/gpt-6-astra`),
  // inspect only the trailing model segment so channel names never impersonate the original vendor.
  const leaf = cleaned.includes("/") ? cleaned.slice(cleaned.lastIndexOf("/") + 1).trim() : cleaned;
  if (!leaf) return "unknown";
  for (const [re, vendor] of ORIGINAL_MODEL_BODY_VENDOR_RULES) {
    if (re.test(leaf)) return vendor;
  }
  return "unknown";
}

/**
 * Authoritative original-vendor resolver for cross-vendor review verification.
 * Recursively strips all routing, entry, and relay prefixes and matches ONLY the model body.
 * Never treats a channel/proxy/entry name (e.g. OpenCode, OpenRouter, Devin, Pure-Labor) as the vendor.
 */
export function resolveOriginalModelVendor(modelId: string, displayName?: string): CanonicalModelVendor {
  if (typeof modelId === "string" && modelId.trim()) {
    const byId = matchOriginalVendorFromModelBody(modelId);
    if (byId !== "unknown") return byId;
  }
  if (typeof displayName === "string" && displayName.trim()) {
    // Strip trailing channel/effort annotations such as ` (Devin)` or ` (high)` before matching the model name.
    const cleanName = displayName.trim().replace(/\s*\([^)]*\)\s*$/g, "").trim();
    const byName = matchOriginalVendorFromModelBody(cleanName);
    if (byName !== "unknown") return byName;
  }
  return "unknown";
}

/**
 * Verifies whether two models genuinely come from different original vendors.
 * Returns `crossVendor: false` whenever either side resolves to `"unknown"` (fail-closed honesty).
 */
export function isCrossVendorPair(
  modelA: string,
  modelB: string,
): {
  crossVendor: boolean;
  vendorA: CanonicalModelVendor;
  vendorB: CanonicalModelVendor;
  reason: string;
} {
  const vendorA = resolveOriginalModelVendor(modelA);
  const vendorB = resolveOriginalModelVendor(modelB);
  if (vendorA === "unknown" || vendorB === "unknown") {
    const missing =
      vendorA === "unknown" && vendorB === "unknown"
        ? "双方模型原厂均未知"
        : vendorA === "unknown"
          ? `模型 A (${modelA || "空"}) 原厂未知`
          : `模型 B (${modelB || "空"}) 原厂未知`;
    return {
      crossVendor: false,
      vendorA,
      vendorB,
      reason: `${missing}，不能认定为跨厂商组合`,
    };
  }
  if (vendorA === vendorB) {
    return {
      crossVendor: false,
      vendorA,
      vendorB,
      reason: `双方原厂均为 ${vendorA}，不属于跨厂商组合`,
    };
  }
  return {
    crossVendor: true,
    vendorA,
    vendorB,
    reason: `跨厂商组合（${vendorA} vs ${vendorB}）`,
  };
}
