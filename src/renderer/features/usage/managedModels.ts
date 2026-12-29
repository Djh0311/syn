import { isKnownCanonicalBrandId, normalizeBrandId } from "../../../shared/brandCatalog";
import { isApiKeyModelEnabled, isFreeApiKeyModel, type ApiKeyProviderPublic } from "../../../shared/contracts/apiKeyProviders";
import { evaluateCandidateBillingPolicy, type BillingPolicy } from "../../../shared/contracts/paidBillingPolicy";
import { KNOWN_EFFORT_LEVELS } from "../../../shared/modelIdentity";
import type { AcpEntryDescriptor, AcpModelDescriptor, GatewayRoutingResponse } from "../../../shared/protocol";
import { inferUnifiedModelVendor } from "../../store/apiKeyModelGrouping";
import { effortMetaFor, groupEntryModelFamilies } from "../../widgets/ChatCore/modelPickerHelpers";

export interface ModelPart {
  id: string;
  source?: string;
  label: string;
  enabled: boolean;
}

export interface ManagedModel {
  key: string;
  id: string;
  name: string;
  vendor: string;
  description?: string;
  sourceKey: string;
  sourceLabel: string;
  isGateway: boolean;
  enabled: boolean;
  isFree: boolean;
  ctx: string | null;
  parts: ModelPart[];
  providerId?: string;
  entryId?: string;
}

export const DIRECT_ENTRY_ORDER = ["opencode", "omp", "agy", "codex", "claude", "devin"];
export function directEntryLabel(e: Pick<AcpEntryDescriptor, "id" | "label">): string {
  const map: Record<string, string> = { opencode: "OpenCode", omp: "OMP", agy: "AGY", codex: "Codex", claude: "Claude", devin: "Devin" };
  return map[e.id.toLowerCase()] ?? (e.label || e.id);
}

const DEVIN_WARP_VENDOR = "Devin & Warp";
/** Agent-entry brands whose models group under their upstream vendor (keyed by canonical brand id). */
const BRAND_UPSTREAM_VENDOR: Readonly<Record<string, string>> = {
  claude: "Anthropic",
  codex: "OpenAI",
  agy: "Google",
  devin: DEVIN_WARP_VENDOR,
  warp: DEVIN_WARP_VENDOR,
};

function formatCtx(tokens: number | null | undefined): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}K` : String(tokens);
}

function resolveVendor(raw: string | undefined, id: string, name?: string, providerDisplayName?: string): string {
  const rawVendor = raw?.trim() ?? "";
  if (rawVendor) {
    const brand = normalizeBrandId(rawVendor);
    if (isKnownCanonicalBrandId(brand) && BRAND_UPSTREAM_VENDOR[brand]) return BRAND_UPSTREAM_VENDOR[brand];
  }
  const strippedId = id.replace(/^(?:openrouter|opencode)\//i, "");
  if (/\bswe-\d|\bdevin\b|\bwarp\b|auto-genius|\bfusion\b/.test(`${id} ${name ?? ""}`.toLowerCase())) return DEVIN_WARP_VENDOR;
  const unified = inferUnifiedModelVendor({ id: strippedId, displayName: name, vendor: rawVendor || undefined });
  if (unified !== "其他") return unified;
  return providerDisplayName?.trim() || "其他";
}

export function withParts(model: ManagedModel, parts: ModelPart[]): ManagedModel {
  return { ...model, parts, enabled: parts.some(p => p.enabled) };
}

function capabilities(m: AcpModelDescriptor): string | undefined {
  const description = m.description?.trim().replace(/\s+/g, " ");
  if (description) return description;
  return [
    m.supportsImages || m.inputModalities?.includes("image") ? "支持图片" : "",
    m.maxOutputTokens ? `最长输出 ${formatCtx(m.maxOutputTokens)} Token` : "",
    !m.variantEffort && m.efforts?.length ? `${m.efforts.length} 个思考档位` : "",
  ].filter(Boolean).join(" · ") || undefined;
}

// The picker omits hidden models. Group the complete catalog here, retaining
// every real ID exactly once. A synthesized picker effort is not a writable ID.
function catalogRows(
  source: Pick<AcpEntryDescriptor, "id" | "label" | "models" | "defaultModelId">,
  kind: "entry" | "apikey" | "gateway",
  overrides: Record<string, boolean>,
  offers?: ReadonlyMap<string, ModelPart[]>,
): ManagedModel[] {
  const families = groupEntryModelFamilies({ ...source, models: source.models.map(m => ({
    ...m, name: m.name || (m as { label?: string }).label || m.modelId, enabled: true,
  })) });
  const byId = new Map<string, { key: string; name: string; effort?: string; rank: number }>();
  for (const family of families) {
    for (const v of family.variants) {
      if (!byId.has(v.modelId)) byId.set(v.modelId, {
        key: family.key, name: family.baseName, effort: v.effort?.id, rank: v.effort?.rank ?? -1,
      });
    }
  }
  const result = new Map<string, ManagedModel>();
  const seen = new Set<string>();
  const sourceKey = kind === "gateway" ? "gateway" : kind + ":" + source.id;
  for (const m of source.models) {
    const id = m.modelId;
    if (seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    const effort = m.variantEffort ?? match?.effort;
    // An unknown bracket suffix may designate a different product or price.
    const trusted = !effort || KNOWN_EFFORT_LEVELS.some(e => e === effort) || m.efforts?.includes(effort);
    const name = trusted ? match?.name || m.familyName || m.name || id : m.name || id;
    const vendor = resolveVendor(m.vendor || m.group, id, m.name, source.label);
    const isFree = m.isFree ?? isFreeApiKeyModel({ id, displayName: m.name });
    const supplierParts = offers?.get(id);
    const signature = JSON.stringify([
      trusted ? match?.key ?? id : id, vendor, m.contextWindow, m.maxOutputTokens, m.supportsImages,
      m.inputModalities?.slice().sort(), m.serviceTiers?.slice().sort(), m.protocol, isFree,
      supplierParts?.map(p => p.source).sort(),
    ]);
    const parts = supplierParts ?? [{
      id, enabled: overrides[id] ?? m.enabled ?? true, label: effort ? effortMetaFor(effort).label : m.name || id,
    }];
    const prior = result.get(signature);
    if (prior) {
      prior.parts.push(...parts);
      prior.enabled ||= parts.some(p => p.enabled);
      prior.description ??= capabilities(m);
      continue;
    }
    result.set(signature, {
      key: sourceKey + "::" + id, id, name, vendor, description: capabilities(m),
      sourceKey, sourceLabel: source.label, isGateway: kind === "gateway",
      entryId: kind === "entry" ? source.id : undefined,
      providerId: kind === "apikey" ? source.id : undefined,
      parts, enabled: parts.some(p => p.enabled), isFree, ctx: formatCtx(m.contextWindow),
    });
  }
  for (const item of result.values()) {
    item.parts.sort((a, b) => (byId.get(a.id)?.rank ?? -1) - (byId.get(b.id)?.rank ?? -1));
  }
  return [...result.values()];
}

export function entryModelRows(entry: AcpEntryDescriptor, overrides: Record<string, boolean> = {}) {
  return catalogRows({ ...entry, label: directEntryLabel(entry) }, "entry", overrides);
}

export function apiModelRows(provider: ApiKeyProviderPublic, billingPolicy?: BillingPolicy) {
  const models = provider.models.map(m => ({
    modelId: m.id, name: m.displayName || m.id, contextWindow: m.contextWindow,
    vendor: m.vendor, enabled: isApiKeyModelEnabled(m),
    isFree: evaluateCandidateBillingPolicy({ provider, upstreamModelId: m.id, model: m, isAutoRouted: true }, { billingPolicy }).billingMode === "free",
  }));
  return catalogRows({ id: provider.providerId, label: provider.displayName, models }, "apikey", {});
}

export function aggregateModelRows(routing?: GatewayRoutingResponse, brand?: string) {
  if (!routing?.models?.length) return [];
  const labels = new Map((routing.lenny?.sources ?? []).map(s => [s.id, s.name]));
  const offers = new Map<string, ModelPart[]>();
  const models = routing.models.flatMap(m => {
    const parts = (m.offers ?? [])
      .filter(o => o.source && (!brand || normalizeBrandId(o.canonicalBrandId || o.source) === brand))
      .map(o => ({ id: m.id, enabled: o.enabled, source: o.source, label: labels.get(o.source) || o.source }));
    if (brand && !parts.length) return [];
    offers.set(m.id, parts);
    return [{ modelId: m.id, name: m.name || m.id, vendor: m.vendor, contextWindow: m.contextTokens, maxOutputTokens: m.outputTokens }];
  });
  return catalogRows({ id: "gateway", label: "聚合渠道", models }, "gateway", {}, offers);
}

export function filterModelParts(row: ManagedModel, needle: string, status: "all" | "enabled" | "disabled" | "promo") {
  const common = [row.name, row.vendor, row.sourceLabel, row.ctx, row.description].join(" ").toLowerCase().includes(needle);
  const parts = row.parts.filter(p =>
    (status !== "enabled" || p.enabled) && (status !== "disabled" || !p.enabled)
    && (common || [p.id, p.label, p.source].join(" ").toLowerCase().includes(needle)));
  if (parts.length === row.parts.length && (common || parts.length)) return row;
  return parts.length ? withParts(row, parts) : undefined;
}
