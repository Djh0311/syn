import { z } from "zod";
import { resolveOriginalModelVendor } from "../modelIdentity";
import { ModelBlindProbeDefinitionSchema, ModelBlindProbeEvalSchema } from "./modelBlindProbes";

export const APIKEY_MODEL_PREFIX = "apikey/";
export const LENNY_APIKEY_MODEL_PREFIX = `lenny/${APIKEY_MODEL_PREFIX}`;
export const PURE_LABOR_POOL_PROVIDER_ID = "pure-labor";
export const PURE_LABOR_AUTO_MODEL_ID = "auto";
export const PURE_LABOR_AUTO_FULL_MODEL_ID = `${LENNY_APIKEY_MODEL_PREFIX}${PURE_LABOR_POOL_PROVIDER_ID}/${PURE_LABOR_AUTO_MODEL_ID}`;
export const APIKEY_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const ApiKeyProviderGroup = z.enum(["standard", "pure_labor"]);
export type ApiKeyProviderGroup = z.infer<typeof ApiKeyProviderGroup>;

export const ApiKeyUrgencyTier = z.enum(["24h_trial", "daily_bucket", "7d_keepalive", "long_term"]);
export type ApiKeyUrgencyTier = z.infer<typeof ApiKeyUrgencyTier>;

export const APIKEY_URGENCY_TIER_RANK: Readonly<Record<ApiKeyUrgencyTier, number>> = {
  "24h_trial": 0,
  daily_bucket: 1,
  "7d_keepalive": 2,
  long_term: 3,
};

export const APIKEY_URGENCY_TIER_LABELS: Readonly<Record<ApiKeyUrgencyTier, string>> = {
  "24h_trial": "24h 体验包",
  daily_bucket: "每日不累计水桶",
  "7d_keepalive": "7 天保活",
  long_term: "长期粮仓",
};

export const ApiKeySkipReason = z.enum([
  "fake_free_super_balance",
  "responses_unsupported",
  "manual_disabled",
]);
export type ApiKeySkipReason = z.infer<typeof ApiKeySkipReason>;

function optionalForwardCompatEnum<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (val) => (val === undefined || val === null ? undefined : schema.safeParse(val).success ? val : undefined),
    schema.optional(),
  );
}

export const ApiKeyEntryPublic = z.object({
  id: z.string().trim().min(1).max(64),
  keyHint: z.string().max(64),
  label: z.string().max(120).optional(),
  enabled: z.boolean(),
  urgencyTier: optionalForwardCompatEnum(ApiKeyUrgencyTier),
  cooldownUntil: z.string().optional(),
  lastError: z.string().optional(),
  skipReason: optionalForwardCompatEnum(ApiKeySkipReason),
});
export type ApiKeyEntryPublic = z.infer<typeof ApiKeyEntryPublic>;

export const ApiKeyEntryInput = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  apiKey: z.string().max(4096).optional(),
  label: z.string().trim().max(120).optional(),
  enabled: z.boolean().optional(),
  urgencyTier: ApiKeyUrgencyTier.optional(),
  skipReason: ApiKeySkipReason.nullable().optional(),
});
export type ApiKeyEntryInput = z.infer<typeof ApiKeyEntryInput>;

export const ApiKeyProviderModel = z.object({
  id: z.string().trim().min(1).max(256),
  displayName: z.string().trim().min(1).max(256).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  vendor: z.string().trim().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
  userToggled: z.boolean().optional(),
  allowPaid: z.boolean().optional(),
  pricing: z.object({
    prompt: z.union([z.string(), z.number()]).nullable().optional(),
    completion: z.union([z.string(), z.number()]).nullable().optional(),
    isFree: z.boolean().optional(),
  }).nullable().optional(),
});
export type ApiKeyProviderModel = z.infer<typeof ApiKeyProviderModel>;

export const API_KEY_PAID_CONSENT_REQUIRED = "API_KEY_PAID_CONSENT_REQUIRED" as const;
export const PURE_LABOR_ERROR_CODES = {
  PROJECT_INELIGIBLE: "PURE_LABOR_PROJECT_INELIGIBLE",
  SANDBOX_UNAVAILABLE: "PURE_LABOR_SANDBOX_UNAVAILABLE",
  PROVIDER_UNAVAILABLE: "PURE_LABOR_PROVIDER_UNAVAILABLE",
} as const;
export type PureLaborFailureCategory = "project_ineligible" | "sandbox_unavailable" | "provider_unavailable";

export const ApiKeyProviderHeaders = z.record(
  z.string().trim().min(1).max(128),
  z.string().max(1024),
);
export type ApiKeyProviderHeaders = z.infer<typeof ApiKeyProviderHeaders>;

export const ApiKeyProviderPublic = z.object({
  providerId: z.string().regex(APIKEY_PROVIDER_ID_RE),
  displayName: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().min(1).max(1024),
  enabled: z.boolean(),
  hasApiKey: z.boolean(),
  keyHint: z.string().max(64).optional(),
  group: optionalForwardCompatEnum(ApiKeyProviderGroup),
  autoRotate: z.boolean().optional(),
  urgencyTier: optionalForwardCompatEnum(ApiKeyUrgencyTier),
  requiresNonUsNode: z.boolean().optional(),
  skipReason: optionalForwardCompatEnum(ApiKeySkipReason),
  allowPaid: z.boolean().optional(),
  keys: z.array(ApiKeyEntryPublic).optional(),
  keyCount: z.number().int().nonnegative().optional(),
  activeKeyCount: z.number().int().nonnegative().optional(),
  models: z.array(ApiKeyProviderModel),
  defaultHeaders: ApiKeyProviderHeaders.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastFetchedAt: z.string().optional(),
  lastError: z.string().optional(),
});
export type ApiKeyProviderPublic = z.infer<typeof ApiKeyProviderPublic>;

export const ApiKeyProviderUpsertInput = z.object({
  // Omitted by legacy clients. Null means create only. Edits must match the version shown.
  expectedUpdatedAt: z.string().nullable().optional(),
  providerId: z.string().trim().regex(APIKEY_PROVIDER_ID_RE).optional(),
  displayName: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().min(1).max(1024),
  apiKey: z.string().max(4096).optional(),
  apiKeys: z.array(ApiKeyEntryInput).max(50).optional(),
  clearApiKey: z.boolean().optional(),
  enabled: z.boolean().optional(),
  group: ApiKeyProviderGroup.optional(),
  autoRotate: z.boolean().optional(),
  urgencyTier: ApiKeyUrgencyTier.optional(),
  requiresNonUsNode: z.boolean().optional(),
  skipReason: ApiKeySkipReason.nullable().optional(),
  allowPaid: z.boolean().optional(),
  models: z.array(ApiKeyProviderModel).optional(),
  defaultHeaders: ApiKeyProviderHeaders.optional(),
});
export type ApiKeyProviderUpsertInput = z.infer<typeof ApiKeyProviderUpsertInput>;

export const ApiKeyProviderVerifyInput = z.object({
  providerId: z.string().trim().regex(APIKEY_PROVIDER_ID_RE),
  modelId: z.string().trim().min(1).max(256).optional(),
  keyId: z.string().trim().min(1).max(64).optional(),
  probeIds: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
  customProbes: z.array(ModelBlindProbeDefinitionSchema).max(10).optional(),
  protocol: z.enum(["responses", "chat_completions"]).optional(),
  allowPaid: z.boolean().optional(),
});
export type ApiKeyProviderVerifyInput = z.infer<typeof ApiKeyProviderVerifyInput>;

export const ApiKeyProviderVerifyResult = z.object({
  ok: z.boolean(),
  providerId: z.string().regex(APIKEY_PROVIDER_ID_RE),
  modelId: z.string(),
  keyHint: z.string().optional(),
  protocolUsed: z.enum(["responses", "chat_completions"]),
  overallVerdict: z.enum(["pass", "suspect", "fail"]),
  totalLatencyMs: z.number().int().nonnegative(),
  summary: z.string(),
  probes: z.array(ModelBlindProbeEvalSchema),
});
export type ApiKeyProviderVerifyResult = z.infer<typeof ApiKeyProviderVerifyResult>;

export const ApiKeyProviderIdInput = z.object({
  providerId: z.string().trim().regex(APIKEY_PROVIDER_ID_RE),
});
export type ApiKeyProviderIdInput = z.infer<typeof ApiKeyProviderIdInput>;

export const ApiKeyGroupModelOrderEntry = z.object({
  modelId: z.string().trim().min(1).max(256),
  effort: z.string().trim().min(1).max(32).optional(),
});
export type ApiKeyGroupModelOrderEntry = z.infer<typeof ApiKeyGroupModelOrderEntry>;

export const ApiKeyGroupPolicy = z.object({
  modelOrder: z.array(ApiKeyGroupModelOrderEntry).max(64).default([]),
  cascadeEnabled: z.boolean().optional(),
  updatedAt: z.string().optional(),
});
export type ApiKeyGroupPolicy = z.infer<typeof ApiKeyGroupPolicy>;

export const DEFAULT_PURE_LABOR_MODEL_ORDER: readonly ApiKeyGroupModelOrderEntry[] = [
  { modelId: "gpt-6.1-sol", effort: "xhigh" },
  { modelId: "gpt-6-astra", effort: "xhigh" },
];
export const DEFAULT_PURE_LABOR_PRIMARY_MODEL = DEFAULT_PURE_LABOR_MODEL_ORDER[0]!;
export const DEFAULT_PURE_LABOR_MODEL_IDS = DEFAULT_PURE_LABOR_MODEL_ORDER.map(({ modelId }) => modelId);

export const FIXED_OWN_SUBSCRIPTION_FALLBACKS = [
  { label: "Gemini 4 Neon", entryId: "agy", modelId: "gemini-4-neon-high", effort: "high", sourceLabel: "自有订阅" },
  { label: "自有 Codex 订阅", entryId: "codex", effort: "xhigh", sourceLabel: "自有 Codex 订阅" },
] as const;

export const ApiKeyGroupPolicyUpdateInput = z.object({
  groupId: z.string().trim().min(1).max(64),
  modelOrder: z.array(ApiKeyGroupModelOrderEntry).max(64),
  cascadeEnabled: z.boolean().optional(),
});
export type ApiKeyGroupPolicyUpdateInput = z.infer<typeof ApiKeyGroupPolicyUpdateInput>;

export const ApiKeyGroupPolicyUpdateResult = z.object({
  groupId: z.string(),
  policy: ApiKeyGroupPolicy,
  groupPolicies: z.record(z.string(), ApiKeyGroupPolicy),
});
export type ApiKeyGroupPolicyUpdateResult = z.infer<typeof ApiKeyGroupPolicyUpdateResult>;

export const ApiKeyProviderListResponse = z.object({
  providers: z.array(ApiKeyProviderPublic),
  groupPolicies: z.record(z.string(), ApiKeyGroupPolicy).optional(),
});
export type ApiKeyProviderListResponse = z.infer<typeof ApiKeyProviderListResponse>;

export const ApiKeyProviderFetchModelsResult = z.object({
  provider: ApiKeyProviderPublic,
  fetchedCount: z.number().int().nonnegative(),
  models: z.array(ApiKeyProviderModel),
});
export type ApiKeyProviderFetchModelsResult = z.infer<typeof ApiKeyProviderFetchModelsResult>;

export const ApiKeyProviderTestResult = z.object({
  ok: z.boolean(),
  providerId: z.string().regex(APIKEY_PROVIDER_ID_RE),
  latencyMs: z.number().int().nonnegative(),
  modelCount: z.number().int().nonnegative().optional(),
  statusCode: z.number().int().optional(),
  message: z.string(),
  models: z.array(ApiKeyProviderModel).optional(),
  provider: ApiKeyProviderPublic.optional(),
});
export type ApiKeyProviderTestResult = z.infer<typeof ApiKeyProviderTestResult>;

export interface ApiKeyProviderPreset {
  id: string;
  label: string;
  providerId: string;
  displayName: string;
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  note: string;
}

export const API_KEY_PROVIDER_PRESETS: readonly ApiKeyProviderPreset[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    providerId: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultHeaders: { "HTTP-Referer": "https://syn.local", "X-Title": "Syn" },
    note: "支持 Muse Ember 1.1 等百余模型，可附带 HTTP-Referer / X-Title",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    providerId: "deepseek",
    displayName: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    note: "官方 OpenAI 兼容端点，支持 deepseek-chat / deepseek-reasoner",
  },
  {
    id: "ollama",
    label: "Ollama / 本地",
    providerId: "local-ollama",
    displayName: "本地 Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    note: "本地 Ollama / vLLM 等 OpenAI 兼容服务（API Key 可留空）",
  },
  {
    id: "custom",
    label: "自定义",
    providerId: "",
    displayName: "",
    baseUrl: "",
    note: "任意 OpenAI 兼容 /v1 网关渠道",
  },
] as const;

export function formatApiKeyModelId(providerId: string, modelId: string): string {
  const cleanProvider = providerId.trim().toLowerCase();
  const cleanModel = modelId.trim().replace(/^\/+/, "");
  return `${LENNY_APIKEY_MODEL_PREFIX}${cleanProvider}/${cleanModel}`;
}

export function parseApiKeyModelId(
  rawModelId: string,
): { providerId: string; modelId: string } | null {
  if (typeof rawModelId !== "string") return null;
  const trimmed = rawModelId.trim().replace(/^lenny(?::model)?\//, "");
  if (!trimmed.startsWith(APIKEY_MODEL_PREFIX)) return null;
  const rest = trimmed.slice(APIKEY_MODEL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const providerId = rest.slice(0, slash).trim().toLowerCase();
  const modelId = rest.slice(slash + 1).trim();
  if (!APIKEY_PROVIDER_ID_RE.test(providerId) || !modelId) return null;
  return { providerId, modelId };
}

export function formatApiKeyModelDisplayName(
  providerDisplayName: string,
  model: Pick<ApiKeyProviderModel, "id" | "displayName">,
): string {
  const base = model.displayName?.trim() || model.id;
  return `${base} (${providerDisplayName})`;
}

export function normalizeApiKeyProviderId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return APIKEY_PROVIDER_ID_RE.test(slug) ? slug : "provider";
}

const VENDOR_PREFIX_MAP: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  "~google": "Google",
  meta: "Meta",
  "meta-llama": "Meta",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  minimax: "MiniMax",
  "z-ai": "Zhipu",
  zai: "Zhipu",
  zhipu: "Zhipu",
  "x-ai": "xAI",
  xai: "xAI",
  mistralai: "Mistral",
  mistral: "Mistral",
  stepfun: "StepFun",
  moonshotai: "Moonshot",
  moonshot: "Moonshot",
  cohere: "Cohere",
  nvidia: "NVIDIA",
  perplexity: "Perplexity",
  microsoft: "Microsoft",
  amazon: "Amazon",
  bytedance: "ByteDance",
  kling: "Kling",
  muse: "Muse",
};

function normalizeVendorSlug(raw: string): string {
  const cleaned = raw.trim().replace(/^~+/, "").toLowerCase();
  if (!cleaned) return "";
  if (VENDOR_PREFIX_MAP[cleaned]) return VENDOR_PREFIX_MAP[cleaned];
  if (VENDOR_PREFIX_MAP[raw.trim().toLowerCase()]) return VENDOR_PREFIX_MAP[raw.trim().toLowerCase()];
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

export function inferApiKeyModelVendor(input: {
  id: string;
  displayName?: string;
  ownedBy?: string;
  providerDisplayName?: string;
}): string {
  const rawId = input.id.trim();
  const original = resolveOriginalModelVendor(rawId, input.displayName);
  if (original !== "unknown") return original;

  const slash = rawId.indexOf("/");
  if (slash > 0) {
    const prefix = rawId.slice(0, slash).trim();
    const mapped = normalizeVendorSlug(prefix);
    if (mapped) return mapped;
  }

  const lower = rawId.toLowerCase();
  if (/^(gpt-|o1\b|o3\b|o4\b|chatgpt-)/.test(lower)) return "OpenAI";
  if (lower.startsWith("claude")) return "Anthropic";
  if (lower.startsWith("gemini") || lower.startsWith("gemma")) return "Google";
  if (lower.startsWith("deepseek")) return "DeepSeek";
  if (lower.startsWith("qwen") || lower.startsWith("qwq")) return "Qwen";
  if (lower.startsWith("llama")) return "Meta";
  if (lower.startsWith("grok")) return "xAI";
  if (lower.startsWith("glm-")) return "Zhipu";
  if (lower.startsWith("minimax")) return "MiniMax";
  if (lower.startsWith("step-")) return "StepFun";
  if (lower.startsWith("mistral") || lower.startsWith("codestral") || lower.startsWith("pixtral")) return "Mistral";
  if (lower.startsWith("muse")) return "Muse";

  const display = input.displayName?.trim() ?? "";
  const colon = display.indexOf(":");
  if (colon > 1 && colon <= 28) {
    const before = display.slice(0, colon).trim();
    if (before && !before.includes("/")) return normalizeVendorSlug(before) || before;
  }

  const owned = input.ownedBy?.trim() ?? "";
  if (owned && owned.toLowerCase() !== "system" && owned.toLowerCase() !== "organization-owner") {
    return normalizeVendorSlug(owned) || owned;
  }

  return input.providerDisplayName?.trim() || "其他";
}

export function isApiKeyModelEnabled(model: Pick<ApiKeyProviderModel, "enabled">): boolean {
  return model.enabled !== false;
}

export function isFreeApiKeyModel(model: Pick<ApiKeyProviderModel, "id" | "displayName">): boolean {
  const hay = `${model.id} ${model.displayName ?? ""}`.toLowerCase();
  return hay.includes(":free") || hay.includes("(free)") || hay.includes("限免") || hay.includes("免费");
}

const VENDOR_PRIORITY = [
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
  "Muse",
];

export function groupApiKeyModelsByVendor<
  T extends Pick<ApiKeyProviderModel, "id" | "displayName" | "vendor">,
>(models: readonly T[], providerDisplayName?: string): Array<{ vendor: string; models: T[] }> {
  const buckets = new Map<string, T[]>();
  for (const m of models) {
    const vendor = m.vendor?.trim() || inferApiKeyModelVendor({ id: m.id, displayName: m.displayName, providerDisplayName });
    const list = buckets.get(vendor);
    if (list) list.push(m);
    else buckets.set(vendor, [m]);
  }
  const rank = (vendor: string) => {
    const idx = VENDOR_PRIORITY.indexOf(vendor);
    return idx >= 0 ? idx : VENDOR_PRIORITY.length + 1;
  };
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : a.localeCompare(b, "en");
    })
    .map(([vendor, list]) => ({ vendor, models: list }));
}
