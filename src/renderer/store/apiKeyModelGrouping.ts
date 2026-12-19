import {
  parseApiKeyModelId,
  PURE_LABOR_AUTO_FULL_MODEL_ID,
  PURE_LABOR_AUTO_MODEL_ID,
  PURE_LABOR_POOL_PROVIDER_ID,
  type ApiKeyProviderModel,
} from "../../shared/contracts/apiKeyProviders";
import { inferLiveModelVendor } from "../../shared/liveModelCurator";
import { sortModelsForDisplay, vendorDisplayRank } from "../../shared/modelSorting";
import type { AcpModelDescriptor } from "../../shared/protocol";

export const APIKEY_TAB_ID = "__apikey__";
export const PURE_LABOR_TAB_ID = "__pure_labor__";

export type LennyModelBucket = "subscription" | "apikey" | "pure_labor";

export function isApiKeyModelDescriptor(
  model?: Pick<AcpModelDescriptor, "modelId" | "isApiKeyModel"> | null,
): boolean {
  if (!model) return false;
  return model.isApiKeyModel === true || parseApiKeyModelId(model.modelId) !== null;
}

/**
 * Single source of truth for identifying external high-risk "pure labor" models:
 * matches both the virtual rotation pool (`lenny/apikey/pure-labor/*`) and single-site
 * channels tagged `apiKeyGroup === "pure_labor"`.
 */
export function isPureLaborModelDescriptor(
  model?: Pick<AcpModelDescriptor, "modelId" | "apiKeyGroup"> | null,
): boolean {
  if (!model) return false;
  if (model.apiKeyGroup === "pure_labor") return true;
  if (model.modelId.trim().toLowerCase() === PURE_LABOR_AUTO_FULL_MODEL_ID) return true;
  return parseApiKeyModelId(model.modelId)?.providerId === PURE_LABOR_POOL_PROVIDER_ID;
}

export function classifyLennyModel(
  model?: Pick<AcpModelDescriptor, "modelId" | "isApiKeyModel" | "apiKeyGroup"> | null,
): LennyModelBucket {
  if (isPureLaborModelDescriptor(model)) return "pure_labor";
  if (isApiKeyModelDescriptor(model)) return "apikey";
  return "subscription";
}

export function resolveLennyModelTabId(
  model?: Pick<AcpModelDescriptor, "modelId" | "isApiKeyModel" | "apiKeyGroup"> | null,
): string {
  const bucket = classifyLennyModel(model);
  if (bucket === "pure_labor") return PURE_LABOR_TAB_ID;
  if (bucket === "apikey") return APIKEY_TAB_ID;
  return "lenny";
}

export function favoriteKeyAliases(familyKey: string): string[] {
  if (familyKey.startsWith(`${PURE_LABOR_TAB_ID}::`)) {
    const tail = familyKey.slice(PURE_LABOR_TAB_ID.length + 2);
    return [familyKey, `${APIKEY_TAB_ID}::${tail}`];
  }
  if (familyKey.startsWith(`${APIKEY_TAB_ID}::`)) {
    const tail = familyKey.slice(APIKEY_TAB_ID.length + 2);
    return [familyKey, `${PURE_LABOR_TAB_ID}::${tail}`];
  }
  return [familyKey];
}

export function isFamilyFavorited(favoriteSet: ReadonlySet<string>, familyKey: string): boolean {
  return favoriteKeyAliases(familyKey).some((k) => favoriteSet.has(k));
}

export function toggleFavoriteKey(prev: readonly string[], familyKey: string): string[] {
  const aliases = new Set(favoriteKeyAliases(familyKey));
  if (prev.some((k) => aliases.has(k))) {
    return prev.filter((k) => !aliases.has(k));
  }
  return [...prev, familyKey];
}

/**
 * Vendor classification has ONE source of truth: the shared `inferLiveModelVendor`
 * (the same function the backend curated-model membrane uses). The renderer never
 * keeps its own prefix table, so e.g. `muse-*` is always grouped under 「Meta」
 * exactly like the backend, instead of splitting into a separate 「Muse」 bucket.
 */
export function inferUnifiedModelVendor(model: { id: string; displayName?: string; vendor?: string }): string {
  return inferLiveModelVendor(model);
}

const PROVIDER_LABEL_OVERRIDES: Record<string, string> = {
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  "local-ollama": "本地 Ollama",
  ollama: "Ollama",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  "pure-labor": "纯苦力自动轮换池",
};

function vendorPriorityRank(groupHeader: string): number {
  return vendorDisplayRank(groupHeader);
}

function humanizeProviderId(providerId: string): string {
  const norm = providerId.trim().toLowerCase();
  if (PROVIDER_LABEL_OVERRIDES[norm]) return PROVIDER_LABEL_OVERRIDES[norm];
  return norm
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

export function resolveApiKeyProviderLabel(
  providerId: string,
  model?: Pick<AcpModelDescriptor, "familyName" | "vendor" | "group">,
): string {
  const familyName = model?.familyName?.trim() ?? "";
  const sepIdx = familyName.lastIndexOf(" · ");
  if (sepIdx > 0 && sepIdx < familyName.length - 3) {
    const suffix = familyName.slice(sepIdx + 3).trim();
    if (suffix) return suffix;
  }
  return humanizeProviderId(providerId);
}

export interface ApiKeyModelGroupInfo {
  vendor: string;
  providerId: string;
  providerLabel: string;
  groupLabel: string;
}

export function inferApiKeyModelGroup(model: AcpModelDescriptor): ApiKeyModelGroupInfo | null {
  const parsed = parseApiKeyModelId(model.modelId);
  if (!parsed) return null;

  const providerLabel = resolveApiKeyProviderLabel(parsed.providerId, model);
  if (
    parsed.providerId === PURE_LABOR_POOL_PROVIDER_ID &&
    parsed.modelId.toLowerCase() === PURE_LABOR_AUTO_MODEL_ID
  ) {
    return {
      vendor: providerLabel,
      providerId: parsed.providerId,
      providerLabel,
      groupLabel: providerLabel,
    };
  }
  const inferred = inferUnifiedModelVendor({
    id: parsed.modelId,
    displayName: model.name,
  });

  const explicitRaw = model.vendor?.trim() ?? "";
  const explicitVendor = explicitRaw ? inferUnifiedModelVendor({ id: parsed.modelId, vendor: explicitRaw }) : "";
  const explicitIsUpstream =
    Boolean(explicitVendor) &&
    explicitVendor.toLowerCase() !== providerLabel.toLowerCase() &&
    explicitVendor.toLowerCase() !== parsed.providerId.toLowerCase() &&
    explicitVendor !== "其他";

  const vendor =
    inferred && inferred !== "其他"
      ? inferred
      : explicitIsUpstream
        ? explicitVendor
        : providerLabel;

  const isOpenRouter =
    parsed.providerId === "openrouter" || providerLabel.toLowerCase() === "openrouter";
  const groupLabel =
    isOpenRouter || vendor.toLowerCase() === providerLabel.toLowerCase()
      ? vendor
      : `${vendor} · ${providerLabel}`;

  return {
    vendor,
    providerId: parsed.providerId,
    providerLabel,
    groupLabel,
  };
}

export function inferModelGroup(
  model: AcpModelDescriptor,
  baseName: string,
  entryId: string,
  explicitVendor?: string,
): string {
  const apiKeyGroup = inferApiKeyModelGroup(model);
  if (apiKeyGroup) return apiKeyGroup.groupLabel;

  const trimmedId = model.modelId.trim();
  if (entryId === "opencode") {
    if (/^opencode\//i.test(trimmedId)) return "OpenCode";
    if (/^openrouter\//i.test(trimmedId)) return "OpenRouter";
  }

  const lower = (baseName + " " + model.modelId).toLowerCase();
  if (entryId === "devin") {
    if (lower.includes("fusion")) return "Devin Fusion";
    if (/\bswe-\d/.test(lower) || lower.includes("cognition")) return "Cognition SWE";
  }
  const stripOpenRouterTail = (label: string) => label.replace(/\s*·\s*OpenRouter$/i, "").trim();
  const vendor = stripOpenRouterTail(explicitVendor?.trim() || model.vendor?.trim() || "");
  if (vendor) return vendor;
  if (model.group?.trim()) return stripOpenRouterTail(model.group.trim());
  if (entryId === "codex") return "OpenAI";
  if (entryId === "claude") return "Anthropic";
  if (lower.includes("fusion")) return "Devin Fusion";
  if (lower.includes("claude")) return "Anthropic";
  if (lower.includes("gemini") || lower.includes("orchestrator")) return "Google";
  if (lower.includes("gpt") || lower.includes("codex") || /\bo[134]\b/.test(lower)) return "OpenAI";
  if (lower.includes("deepseek")) return "DeepSeek";
  if (lower.includes("qwen")) return "Qwen";
  if (lower.includes("kimi") || lower.includes("moonshot")) return "Moonshot";
  if (lower.includes("glm")) return "Zhipu";
  if (lower.includes("minimax")) return "MiniMax";
  return "";
}

export interface GroupableModelFamily {
  entryLabel: string;
  group: string;
  baseName?: string;
  hasDefault?: boolean;
  contextWindow?: number | null;
  variants: readonly { modelId: string; rawName?: string }[];
}

function isApiKeyFamily(family: GroupableModelFamily): boolean {
  return family.variants.some((v) => parseApiKeyModelId(v.modelId) !== null);
}

const MULTI_VENDOR_GROUP_RE = /^(?:openrouter|opencode|其他|)$/i;

function sortFamilyBucket<T extends GroupableModelFamily>(list: readonly T[], groupKey: string, byEntry: boolean): T[] {
  const groupByVendor = byEntry || MULTI_VENDOR_GROUP_RE.test(groupKey.trim());
  return sortModelsForDisplay(
    list,
    (f) => ({
      id: f.variants[0]?.modelId ?? f.baseName ?? "",
      name: f.baseName ?? f.variants[0]?.rawName ?? f.variants[0]?.modelId ?? "",
      vendor: MULTI_VENDOR_GROUP_RE.test(f.group.trim()) ? undefined : f.group.split(" · ")[0]?.trim(),
      isDefault: Boolean(f.hasDefault),
      contextWindow: f.contextWindow ?? null,
    }),
    { groupByVendor },
  );
}

export function groupVisibleModelFamilies<T extends GroupableModelFamily>(
  families: readonly T[],
  opts: { byEntry: boolean },
): Map<string, T[]> {
  if (opts.byEntry) {
    const byEntry = new Map<string, T[]>();
    for (const family of families) {
      const key = family.entryLabel;
      const list = byEntry.get(key);
      if (list) list.push(family);
      else byEntry.set(key, [family]);
    }
    const sorted = new Map<string, T[]>();
    for (const [key, list] of byEntry.entries()) {
      sorted.set(key, sortFamilyBucket(list, key, true));
    }
    return sorted;
  }

  const groups = new Map<string, T[]>();
  for (const family of families) {
    const key = family.group;
    const list = groups.get(key);
    if (list) list.push(family);
    else groups.set(key, [family]);
  }

  const sortedEntries = [...groups.entries()].sort(([a], [b]) => {
    const rankDiff = vendorPriorityRank(a) - vendorPriorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.localeCompare(b, "en");
  });

  const merged = new Map<string, T[]>();
  for (const [key, list] of sortedEntries) {
    merged.set(key, sortFamilyBucket(list, key, false));
  }
  return merged;
}

/** Group an API-key provider's model list by upstream vendor (shared classification, priority-sorted). */
export function groupApiKeyProviderModelsByVendor<T extends Pick<ApiKeyProviderModel, "id" | "displayName" | "vendor">>(
  models: readonly T[],
  providerDisplayName?: string,
): Array<{ vendor: string; models: T[] }> {
  const buckets = new Map<string, T[]>();
  for (const m of models) {
    const inferred = inferUnifiedModelVendor({ id: m.id, displayName: m.displayName, vendor: m.vendor });
    const vendor = inferred === "其他" && providerDisplayName?.trim() ? providerDisplayName.trim() : inferred;
    const list = buckets.get(vendor);
    if (list) list.push(m);
    else buckets.set(vendor, [m]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => vendorPriorityRank(a) - vendorPriorityRank(b) || a.localeCompare(b, "en"))
    .map(([vendor, list]) => ({
      vendor,
      models: sortModelsForDisplay(list, (m) => ({
        id: m.id,
        name: m.displayName || m.id,
        vendor,
      })),
    }));
}
