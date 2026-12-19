import { inferApiKeyModelVendor } from "./contracts/apiKeyProviders";
import { normalizeVendorName, parseModelIdentity, resolveOriginalModelVendor } from "./modelIdentity";

export interface LiveModelInput {
  id: string; displayName?: string; vendor?: string; enabled?: boolean; userToggled?: boolean; isFree?: boolean;
  pricing?: { prompt?: string | number | null; completion?: string | number | null } | null;
}

export interface CuratedLiveModelResult {
  id: string; vendor: string; isFree: boolean; defaultEnabled: boolean; enabled: boolean; userToggled?: boolean;
}

const VENDOR_BY_SEGMENT: Record<string, string> = {
  opencode: "OpenCode", anthropic: "Anthropic", "~anthropic": "Anthropic", google: "Google", "~google": "Google",
  openai: "OpenAI", "~openai": "OpenAI", meta: "Meta", "meta-llama": "Meta", muse: "Meta",
  deepseek: "DeepSeek", "~deepseek": "DeepSeek", qwen: "Qwen", "z-ai": "Zhipu", "~z-ai": "Zhipu", zai: "Zhipu", zhipu: "Zhipu",
  "x-ai": "xAI", "~x-ai": "xAI", xai: "xAI", moonshotai: "Moonshot", "~moonshotai": "Moonshot", moonshot: "Moonshot",
  minimax: "MiniMax", mistralai: "Mistral", mistral: "Mistral", nvidia: "NVIDIA", warp: "Warp",
};

const WRAPPER_PREFIXES = new Set(["lenny", "lenny:model", "apikey", "openrouter"]);

function unwrapLeafModelId(rawId: string): string {
  const parsed = parseModelIdentity(rawId);
  const parts = parsed.baseModelId.split("/").filter(Boolean);
  return (parts.length ? parts[parts.length - 1] : parsed.baseModelId)
    .replace(/\[(?:\d+[km])\]$/i, "")
    .replace(/:[a-z0-9_-]+$/i, "")
    .trim();
}

export function inferLiveModelVendor(model: Pick<LiveModelInput, "id" | "displayName" | "vendor">): string {
  const original = resolveOriginalModelVendor(model.id, model.displayName);
  if (original !== "unknown") return original;
  const explicit = model.vendor?.trim();
  if (
    explicit &&
    !/^(?:openrouter|opencode|lenny|apikey|devin|cursor|jarvis|factory|droid|pure[-_ ]?labor|其他)$/i.test(explicit)
  ) {
    return VENDOR_BY_SEGMENT[explicit.toLowerCase()] ?? (explicit === "Muse" ? "Meta" : explicit);
  }
  const parts = model.id.trim().split("/").filter(Boolean);
  if (parts[0]?.toLowerCase() === "opencode") return "OpenCode";
  if (parts.length >= 2) {
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i].toLowerCase();
      if (WRAPPER_PREFIXES.has(seg)) continue;
      const mapped = VENDOR_BY_SEGMENT[seg];
      if (mapped) return mapped;
    }
  }
  const leaf = unwrapLeafModelId(model.id);
  if (/^muse-/i.test(leaf)) return "Meta";
  if (/^(?:opus|sonnet|haiku|fable)(?:-|$)/i.test(leaf)) return "Anthropic";
  if (/^warp(?:-|$)/i.test(leaf)) return "Warp";
  const inferred = inferApiKeyModelVendor({ id: leaf, displayName: model.displayName });
  if (inferred !== "其他") return inferred === "Muse" ? "Meta" : inferred;
  return normalizeVendorName(`${leaf} ${model.displayName ?? ""}`, "其他");
}

function hasNonZeroPricing(pricing: LiveModelInput["pricing"]): boolean {
  if (!pricing) return false;
  const p = pricing.prompt, c = pricing.completion;
  if (p == null && c == null) return false;
  const pn = typeof p === "number" ? p : typeof p === "string" && p.trim() !== "" ? Number(p) : NaN;
  const cn = typeof c === "number" ? c : typeof c === "string" && c.trim() !== "" ? Number(c) : NaN;
  return (Number.isFinite(pn) && pn > 0) || (Number.isFinite(cn) && cn > 0);
}

export function isLiveFreeModel(model: Pick<LiveModelInput, "id" | "displayName" | "isFree" | "pricing">): boolean {
  if (hasNonZeroPricing(model.pricing)) return false;
  if (model.pricing && String(model.pricing.prompt ?? "").trim() === "0" && String(model.pricing.completion ?? "").trim() === "0") return true;
  const idLower = model.id.trim().toLowerCase();
  if (idLower.startsWith("opencode/") || /(?::free|-free)$/i.test(idLower) || model.isFree) return true;
  const nameLower = (model.displayName ?? "").toLowerCase();
  return nameLower.includes("(free)") || nameLower.includes("限免") || nameLower.includes("免费");
}

function toVerScore(major: string, minor?: string): number {
  return Number(major) * 1000 + (minor ? Number(minor) : 0);
}

export function detectBig4LineVersion(
  vendor: string,
  rawId: string,
  displayName?: string,
): { lineKey: string; version: number } | null {
  const leaf = unwrapLeafModelId(rawId).toLowerCase();
  if (vendor === "Anthropic") {
    const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/.exec(leaf);
    if (m) return { lineKey: `anthropic:claude-${m[1]}`, version: toVerScore(m[2], m[3]) };
    const alias = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-latest)?$/.exec(leaf);
    if (alias) {
      const dm = new RegExp(`\\b${alias[1]}\\s+(\\d+)(?:[.-](\\d{1,2}))?\\b`, "i").exec(displayName ?? "");
      return { lineKey: `anthropic:claude-${alias[1]}`, version: dm ? toVerScore(dm[1], dm[2]) : 0 };
    }
    return null;
  }
  if (vendor === "Google") {
    const m = /^gemini-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/.exec(leaf);
    return m ? { lineKey: "google:gemini", version: toVerScore(m[1], m[2]) } : null;
  }
  if (vendor === "OpenAI") {
    const gpt = /^gpt-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/.exec(leaf);
    if (gpt) return { lineKey: "openai:gpt", version: toVerScore(gpt[1], gpt[2]) };
    const oSeries = /^o(\d+)(?:-|$)/.exec(leaf);
    return oSeries ? { lineKey: "openai:o", version: toVerScore(oSeries[1]) } : null;
  }
  if (vendor === "Meta") {
    const llama = /^llama-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/.exec(leaf);
    if (llama) return { lineKey: "meta:llama", version: toVerScore(llama[1], llama[2]) };
    const muse = /^muse-([a-z]+(?:-[a-z]+)*?)(?:-(\d+(?:[.-]\d{1,2})?))?$/.exec(leaf);
    if (muse) {
      const [maj, min] = (muse[2] ?? "").split(/[.-]/);
      return { lineKey: `meta:muse:${muse[1]}`, version: maj ? toVerScore(maj, min) : 0 };
    }
  }
  return null;
}

export function curateLiveModels<T extends LiveModelInput>(
  models: readonly T[],
  userOverrides?: Readonly<Record<string, boolean>>,
): Array<T & CuratedLiveModelResult> {
  const meta = models.map((model) => {
    const vendor = inferLiveModelVendor(model);
    const isFree = isLiveFreeModel(model);
    const line = isFree ? null : detectBig4LineVersion(vendor, model.id, model.displayName);
    return { model, vendor, isFree, line };
  });
  const maxByLine = new Map<string, number>();
  for (const item of meta) {
    if (!item.line) continue;
    const prev = maxByLine.get(item.line.lineKey);
    if (prev === undefined || item.line.version > prev) {
      maxByLine.set(item.line.lineKey, item.line.version);
    }
  }
  return meta.map(({ model, vendor, isFree, line }) => {
    const defaultEnabled = isFree || (line !== null && line.version === maxByLine.get(line.lineKey));
    const hasMapOverride = Boolean(userOverrides && Object.hasOwn(userOverrides, model.id));
    const userToggled = hasMapOverride || model.userToggled === true;
    const enabled = hasMapOverride
      ? Boolean(userOverrides![model.id])
      : model.userToggled === true
        ? model.enabled !== false
        : defaultEnabled;
    return {
      ...model,
      vendor,
      isFree,
      defaultEnabled,
      enabled,
      ...(userToggled ? { userToggled: true } : {}),
    };
  });
}
