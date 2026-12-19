import { inferLiveModelVendor } from "./liveModelCurator";
import { parseModelIdentity } from "./modelIdentity";

export interface SortableModelInput {
  id: string;
  name?: string;
  vendor?: string;
  isDefault?: boolean;
  isFree?: boolean;
  contextWindow?: number | null;
}

export interface SortModelsOptions {
  /** Sort by upstream vendor priority first (useful in multi-vendor catch-all groups such as OpenRouter or search results). */
  groupByVendor?: boolean;
  /** Pin `isDefault === true` models to the very top of the bucket. */
  defaultFirst?: boolean;
}

/** Shared canonical vendor display order across ModelPicker, ModelSwitchboardView, and API-key drawers. */
export const CANONICAL_VENDOR_ORDER: readonly string[] = [
  "Anthropic",
  "OpenAI",
  "Google",
  "DeepSeek",
  "Qwen",
  "Meta",
  "xAI",
  "Zhipu",
  "MiniMax",
  "StepFun",
  "Mistral",
  "Moonshot",
  "NVIDIA",
  "Warp",
  "Devin & Warp",
];

/** Priority rank for vendor / group headers. Lower comes first. */
export function vendorDisplayRank(vendorOrGroup: string): number {
  const trimmed = vendorOrGroup.trim();
  if (!trimmed) return 900;
  if (trimmed === "其他") return 999;
  if (trimmed === "Devin Fusion") return -30;
  if (trimmed === "Cognition SWE") return -20;
  if (trimmed === "OpenCode") return 800;
  if (trimmed === "OpenRouter") return 850;
  const vendorPart = trimmed.split(" · ")[0]?.trim() || trimmed;
  const idx = CANONICAL_VENDOR_ORDER.indexOf(vendorPart);
  return idx >= 0 ? idx : 500;
}

const LEADING_DISPLAY_PREFIX_RE =
  /^(?:(?:Google AI (?:Ultra|Pro|Plus) plan|OpenRouter|OpenCode|Anthropic|OpenAI|Google|Meta|DeepSeek|Qwen|xAI|Zhipu|Moonshot|MiniMax|Mistral|NVIDIA|Amazon)\s*(?:\/|:)\s*)+/i;

const WRAPPER_ID_PREFIX_RE =
  /^(?:(?:lenny\/apikey\/[^/]+|apikey\/[^/]+|lenny:model|lenny|openrouter|opencode|~?anthropic|~?openai|~?google|~?deepseek|~?x-ai|~?z-ai|~?moonshotai|meta-llama|mistralai)\/)+/i;

const CONTEXT_TOKEN_RE = /(?:\(\s*@?\d+(?:\.\d+)?\s*[km]\s*\)|\[@?\d+(?:\.\d+)?\s*[km]\]|(?:^|[\s_-])@?\d+(?:\.\d+)?[km](?=$|[\s_)\]-]))/gi;
const PARAM_SIZE_RE = /(?:\(\s*a?\d+(?:\.\d+)?b\s*\)|(?:^|[\s_-])a?\d+(?:\.\d+)?b(?=$|[\s_)\]-]))/gi;
const DATE_SUFFIX_RE = /(?:^|[\s_-])(?:20\d{2}(?:[.-]?\d{2}(?:[.-]?\d{2})?)?|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?=$|[\s_)\]-])/g;

interface SeriesInfo {
  priority: number;
  key: string;
}

const KNOWN_SERIES_PATTERNS: ReadonlyArray<{ re: RegExp; key: string; priority: number }> = [
  { re: /\bfusion\b/i, key: "fusion", priority: 10 },
  { re: /\borchestrator\b/i, key: "orchestrator", priority: 20 },
  { re: /\bclaude\b|\b(?:opus|sonnet|haiku|fable)\b/i, key: "claude", priority: 0 },
  { re: /\bgpt\b|\bcodex\b|\b(?:astra|sol|terra|luna)\b/i, key: "gpt", priority: 0 },
  { re: /(?:^|[\s/_-])o(\d+)(?:[\s._-]|$)/i, key: "o-series", priority: 10 },
  { re: /\bgemini\b/i, key: "gemini", priority: 0 },
  { re: /\bgemma\b/i, key: "gemma", priority: 10 },
  { re: /\bdeepseek\b/i, key: "deepseek", priority: 0 },
  { re: /\bqwen\b|\bqwq\b/i, key: "qwen", priority: 0 },
  { re: /\bmuse\b/i, key: "muse", priority: 0 },
  { re: /\bllama\b/i, key: "llama", priority: 10 },
  { re: /\bgrok\b/i, key: "grok", priority: 0 },
  { re: /\bglm\b/i, key: "glm", priority: 0 },
  { re: /\bkimi\b|\bmoonshot\b/i, key: "kimi", priority: 0 },
  { re: /\bminimax\b/i, key: "minimax", priority: 0 },
  { re: /\bmistral\b|\bmixtral\b/i, key: "mistral", priority: 0 },
  { re: /\b(?:codestral|devstral|pixtral|ministral)\b/i, key: "mistral-spec", priority: 10 },
  { re: /\bswe(?:-|\s|$)/i, key: "swe", priority: 0 },
  { re: /\bwarp\b/i, key: "warp", priority: 20 },
  { re: /^(?:adaptive|auto(?:[\s_-]|$))/i, key: "auto", priority: 80 },
];

const TIER_RULES: ReadonlyArray<{ re: RegExp; rank: number }> = [
  { re: /\bflash[\s_-]?lite\b/i, rank: 60 },
  { re: /\bpro[\s_-]?max\b/i, rank: 8 },
  { re: /\b(?:opus|neon|astra|ultra|max|heavy|flagship|genius)\b/i, rank: 10 },
  { re: /\bpro\b/i, rank: 18 },
  { re: /\b(?:sonnet|carbon|sol|wonder|reasoner|r1|high|large|plus)\b/i, rank: 20 },
  { re: /\bfable\b/i, rank: 25 },
  { re: /\b(?:hydrogen|medium|air|super)\b/i, rank: 35 },
  { re: /\b(?:argon|terra|ember)\b/i, rank: 40 },
  { re: /\b(?:haiku|flash|luna|mini|small|lightning|efficient)\b/i, rank: 50 },
  { re: /\b(?:lite|nano|micro|tiny)\b/i, rank: 60 },
];

function stripWrapperPrefixes(rawName: string, rawId: string): { cleanName: string; cleanId: string } {
  const cleanName = rawName.trim().replace(LEADING_DISPLAY_PREFIX_RE, "").trim() || rawName.trim();
  const parsed = parseModelIdentity(rawId.trim());
  const cleanId = parsed.baseModelId.replace(WRAPPER_ID_PREFIX_RE, "").trim() || parsed.baseModelId;
  return { cleanName, cleanId };
}

function parseContextModifier(text: string): number | null {
  const m = /(?:^|[\s(@\[_-])@?(\d+(?:\.\d+)?)\s*([km])(?=$|[\s)\],_-])/i.exec(text);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  return m[2].toLowerCase() === "m" ? Math.round(val * 1_000_000) : Math.round(val * 1_000);
}

function parseModifierRank(cleanName: string, cleanId: string, isFree?: boolean): { rank: number; ctxMod: number } {
  const combined = `${cleanName} ${cleanId}`.toLowerCase();
  const ctxMod = parseContextModifier(combined);
  if (ctxMod !== null) return { rank: 10, ctxMod };
  if (/\(\s*(?:fast|priority)\s*\)|(?:^|[:_-])(?:fast|priority|nitro|floor)(?:$|\b)/i.test(combined)) {
    return { rank: 20, ctxMod: 0 };
  }
  if (/\(\s*(?:batch|preview|beta|exp|tee)\s*\)|(?:^|[:_-])(?:batch|preview|beta|exp|experimental|tee)(?:$|\b)/i.test(combined)) {
    return { rank: 30, ctxMod: 0 };
  }
  if (/\(\s*latest\s*\)|(?:^|[\s_-])latest(?=$|[\s)_\]-])/i.test(combined)) {
    return { rank: 40, ctxMod: 0 };
  }
  if (isFree || /\(\s*free\s*\)|(?:^|[:\s_-])free(?=$|[\s)_\]-])/i.test(combined)) {
    return { rank: 50, ctxMod: 0 };
  }
  return { rank: 0, ctxMod: 0 };
}

function extractVersionScore(cleanName: string, cleanId: string): { hasVersion: boolean; score: number } {
  // Prefer clean display name first (more human-canonical), then fallback to cleanId.
  for (const raw of [cleanName, cleanId]) {
    if (!raw) continue;
    const stripped = raw
      .replace(CONTEXT_TOKEN_RE, " ")
      .replace(PARAM_SIZE_RE, " ")
      .replace(DATE_SUFFIX_RE, " ")
      .trim();

    // OpenAI o-series (`o4`, `o3-mini`, `o1`)
    const oMatch = /(?:^|[\s/_-])o(\d{1,2})(?:[.-](\d{1,2}))?(?=$|[\s/_-])/i.exec(stripped);
    if (oMatch) {
      const maj = Number(oMatch[1]);
      const min = oMatch[2] ? Number(oMatch[2]) : 0;
      if (maj > 0 && maj < 100) return { hasVersion: true, score: maj * 10_000 + min * 100 };
    }

    // Standard semantic version (`6.3`, `5.5`, `V4.1`, `4-6`, `2.0`, `4`)
    const verRe = /(?:^|[\s/_-])[vk]?(\d{1,2})(?:(?:\.(\d{1,2})(?:\.(\d{1,2}))?)|(?:-(\d{1,2})(?=$|[\s/_-])))?(?=$|[\s/_)-])/gi;
    let m: RegExpExecArray | null;
    while ((m = verRe.exec(stripped)) !== null) {
      const maj = Number(m[1]);
      const min = m[2] !== undefined ? Number(m[2]) : m[4] !== undefined ? Number(m[4]) : 0;
      const pat = m[3] !== undefined ? Number(m[3]) : 0;
      if (Number.isFinite(maj) && maj >= 1 && maj <= 99) {
        return { hasVersion: true, score: maj * 10_000 + min * 100 + pat };
      }
    }
  }
  return { hasVersion: false, score: -1 };
}

function extractSeries(cleanName: string, cleanId: string): SeriesInfo {
  for (const item of KNOWN_SERIES_PATTERNS) {
    if (item.re.test(cleanName)) return { priority: item.priority, key: item.key };
  }
  // Only fall back to cleanId when cleanName itself looks like a raw id/slug without spaces,
  // so fine-tunes like "Aion-RP 1.0 (8B)" (id: "...aion-rp-llama-3.1-8b") stay grouped under Aion.
  if (!cleanName || !/\s/.test(cleanName)) {
    for (const item of KNOWN_SERIES_PATTERNS) {
      if (item.re.test(cleanId)) return { priority: item.priority, key: item.key };
    }
  }
  // Generic fallback: extract leading alphabetic product-family name so unrelated
  // models inside catch-all buckets (e.g. Aion 3.5 / 3.0 / 2.0 vs Beam 1.0) stay grouped!
  const normalized = cleanName
    .replace(CONTEXT_TOKEN_RE, " ")
    .replace(PARAM_SIZE_RE, " ")
    .replace(/\([^)]*\)/g, " ")
    .trim();
  const tokens = normalized.split(/[\s/_-]+/).filter(Boolean);
  const head: string[] = [];
  for (const tok of tokens) {
    if (/^[vk]?\d/i.test(tok)) break;
    if (/^(?:free|latest|mini|nano|micro|tiny|lite|flash|pro|max|ultra|plus|high|low|medium|turbo|fast|open|chat|base|rp)$/i.test(tok)) {
      if (head.length > 0) break;
    }
    head.push(tok.toLowerCase());
    if (head.length >= 2) break;
  }
  const key = head.join(" ") || cleanName.toLowerCase() || cleanId.toLowerCase();
  return { priority: 50, key };
}

function extractTierRank(cleanName: string, cleanId: string): number {
  // Strip explicit parenthesized modifiers like `(fast)` / `(priority)` / `(free)` so they affect modifierRank, not tierRank.
  const withoutParens = cleanName.replace(/\(\s*(?:fast|priority|batch|free|latest|preview|beta|exp|tee|@?\d+[km])\s*\)/gi, " ");
  const text = `${withoutParens} ${cleanId}`;
  for (const rule of TIER_RULES) {
    if (rule.re.test(text)) return rule.rank;
  }
  return 30;
}

interface ParsedSortKey {
  vendorRank: number;
  vendorName: string;
  seriesPriority: number;
  seriesKey: string;
  isFreeVariant: boolean;
  isWrappedProxy: boolean;
  hasVersion: boolean;
  versionScore: number;
  tierRank: number;
  modifierRank: number;
  ctxMod: number;
  cleanNameLower: string;
  idLower: string;
}

function buildSortKey(item: SortableModelInput): ParsedSortKey {
  const rawName = (item.name || item.id || "").trim();
  const rawId = (item.id || rawName).trim();
  const { cleanName, cleanId } = stripWrapperPrefixes(rawName, rawId);
  const vendorName =
    item.vendor?.trim() ||
    inferLiveModelVendor({ id: rawId, displayName: rawName });
  const vendorRank = vendorDisplayRank(vendorName);
  const series = extractSeries(cleanName, cleanId);
  const ver = extractVersionScore(cleanName, cleanId);
  const tierRank = extractTierRank(cleanName, cleanId);
  const mod = parseModifierRank(cleanName, cleanId, item.isFree);
  const isWrappedProxy = /^(?:lenny\/apikey\/|apikey\/|openrouter\/)/i.test(rawId) || LEADING_DISPLAY_PREFIX_RE.test(rawName);
  return {
    vendorRank,
    vendorName,
    seriesPriority: series.priority,
    seriesKey: series.key,
    isFreeVariant: mod.rank >= 50,
    isWrappedProxy,
    hasVersion: ver.hasVersion,
    versionScore: ver.score,
    tierRank,
    modifierRank: mod.rank,
    ctxMod: mod.ctxMod,
    cleanNameLower: cleanName.toLowerCase(),
    idLower: rawId.toLowerCase(),
  };
}

function compareKeys(ka: ParsedSortKey, kb: ParsedSortKey, opts?: SortModelsOptions): number {
  if (opts?.groupByVendor) {
    if (ka.vendorRank !== kb.vendorRank) return ka.vendorRank - kb.vendorRank;
    if (ka.vendorName !== kb.vendorName) return ka.vendorName.localeCompare(kb.vendorName, "en");
  }

  if (ka.seriesPriority !== kb.seriesPriority) return ka.seriesPriority - kb.seriesPriority;
  if (ka.seriesKey !== kb.seriesKey) return ka.seriesKey.localeCompare(kb.seriesKey, "en");

  // Standard paid models precede explicit `:free` variants within the same series.
  if (ka.isFreeVariant !== kb.isFreeVariant) return ka.isFreeVariant ? 1 : -1;

  // Unversioned aliases go below concrete versioned models; concrete models sort newest generation DESC.
  if (ka.hasVersion !== kb.hasVersion) return ka.hasVersion ? -1 : 1;
  if (ka.versionScore !== kb.versionScore) return kb.versionScore - ka.versionScore;

  if (ka.tierRank !== kb.tierRank) return ka.tierRank - kb.tierRank;
  if (ka.modifierRank !== kb.modifierRank) return ka.modifierRank - kb.modifierRank;
  if (ka.ctxMod !== kb.ctxMod) return ka.ctxMod - kb.ctxMod;

  const nameCmp = ka.cleanNameLower.localeCompare(kb.cleanNameLower, "en", { numeric: true });
  if (nameCmp !== 0) return nameCmp;
  // Direct native models precede proxy-wrapped duplicates of the exact same model.
  if (ka.isWrappedProxy !== kb.isWrappedProxy) return ka.isWrappedProxy ? 1 : -1;
  return ka.idLower.localeCompare(kb.idLower, "en");
}

/**
 * Deterministic, dynamic display comparator for models within a vendor (or across vendors when `groupByVendor` is true).
 * Order: [default] -> [vendor priority] -> series priority & series key -> paid before free -> version DESC
 * -> tier ASC (flagship first) -> variant modifier ASC (standard before @1m / fast / batch / latest / free)
 * -> clean name -> native before proxy wrapper -> id.
 */
export function compareModelsForDisplay(
  a: SortableModelInput,
  b: SortableModelInput,
  opts?: SortModelsOptions,
): number {
  if (opts?.defaultFirst && Boolean(a.isDefault) !== Boolean(b.isDefault)) {
    return a.isDefault ? -1 : 1;
  }
  return compareKeys(buildSortKey(a), buildSortKey(b), opts);
}

export function sortModelsForDisplay<T>(
  items: readonly T[],
  toInput: (item: T) => SortableModelInput,
  opts?: SortModelsOptions,
): T[] {
  if (items.length <= 1) return [...items];
  const keyed = items.map((item) => {
    const input = toInput(item);
    return { item, input, key: buildSortKey(input) };
  });
  keyed.sort((a, b) => {
    if (opts?.defaultFirst && Boolean(a.input.isDefault) !== Boolean(b.input.isDefault)) {
      return a.input.isDefault ? -1 : 1;
    }
    return compareKeys(a.key, b.key, opts);
  });
  return keyed.map((entry) => entry.item);
}
