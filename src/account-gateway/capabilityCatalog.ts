import { createHash } from "node:crypto";
import { isRow, rowsOf, type Row } from "../infra/gateway/storage";
import { normalizeVendorName } from "../infra/gateway/ssot";
import {
  EFFORT_ORDER,
  KNOWN_EFFORT_LEVELS,
  STRIPPABLE_HYPHEN_EFFORT_LEVELS,
  splitLegacyModelEffort,
} from "../shared/modelIdentity";
import {
  AcpModelDescriptor,
  CapabilityOffer,
  CapabilitySnapshot,
  type CapabilityOfferEffort,
  type CapabilitySource,
} from "../shared/protocol";
import { LENNY_SOURCES, isDeprecatedLennySource } from "../shared/gatewayVaultProtocol";
import { publicAccountText } from "./accountVault";
import { containsSyncCredential } from "../shared/redaction";
import { candidateSlotKey } from "./router";
import { extractOfferProtocolFromMetadata } from "./lenny/nativeProtocol";

export interface LennyPluginContract {
  source: CapabilitySource;
  packageName: string;
  verifiedVersion: string;
  discoveryGranularity: "account" | "source";
  defaultEntitlement: "allowed" | "unknown";
  clientMethodsUsed: readonly string[];
  hooksImplemented: readonly string[];
  missingHooks: readonly string[];
  notes: string;
}

export const PLUGIN_CONTRACTS: Readonly<Record<CapabilitySource, LennyPluginContract>> = {
  cursor: {
    source: "cursor",
    packageName: "@magpie-community/opencode-cursor-auth",
    verifiedVersion: "0.2.44",
    discoveryGranularity: "account",
    defaultEntitlement: "allowed",
    clientMethodsUsed: [],
    hooksImplemented: ["config", "provider.models", "chat.headers", "auth.loader", "auth.usage"],
    missingHooks: ["auth.refresh"],
    notes: "Per-account live RPC via AiService/AvailableModels + GetUsableModels; context variants encoded as @300k/@1m; fast boolean flag.",
  },
  factory: {
    source: "factory",
    packageName: "opencode-factory-pools (@magpie-community/opencode-factory-auth)",
    verifiedVersion: "1.0.0 (0.1.63)",
    discoveryGranularity: "source",
    defaultEntitlement: "unknown",
    clientMethodsUsed: ["client.auth.set"],
    hooksImplemented: ["config", "provider.models", "chat.headers", "auth.loader", "auth.usage", "auth.refresh"],
    missingHooks: [],
    notes: "Source-level compiled catalog; feature-flagged models have unknown per-account entitlement until request + short-term negative cache.",
  },
  devin: {
    source: "devin",
    packageName: "opencode-devin-guard (@magpie-community/opencode-devin-auth)",
    verifiedVersion: "0.1.0 (0.1.48)",
    discoveryGranularity: "account",
    defaultEntitlement: "allowed",
    clientMethodsUsed: ["client.auth.set"],
    hooksImplemented: ["config", "provider.models", "auth.loader", "auth.usage"],
    missingHooks: ["chat.headers", "auth.refresh"],
    notes: "Per-account GetCliModelConfigs RPC when API key present (filters Adaptive/Fusion); collapses effort families while preserving -fast/-priority and -1m.",
  },
  warp: {
    source: "warp",
    packageName: "opencode-warp-oz",
    verifiedVersion: "0.1.0",
    discoveryGranularity: "source",
    defaultEntitlement: "unknown",
    clientMethodsUsed: ["client.auth.set"],
    hooksImplemented: ["config", "provider.models", "auth.loader", "auth.usage"],
    missingHooks: ["chat.headers", "auth.refresh"],
    notes: "Source-level models.json with pre-baked effort (-low..-max/-thinking) and speed (-fast) suffixes; internal token renewal via client.auth.set.",
  },
};

export { KNOWN_EFFORT_LEVELS };
const EFFORT_SET = new Set<string>(KNOWN_EFFORT_LEVELS);

const SERVICE_TIER_SET = new Set(["fast", "lightning", "priority", "turbo"]);
const AT_CONTEXT_RE = /^(.*)@(\d+)(k|m)$/i;
const HYPHEN_CONTEXT_RE = /^(.*)-(100k|128k|200k|256k|300k|500k|1m|2m)$/i;
const SERVICE_TIER_SUFFIX_RE = /^(.*)-(fast|lightning|priority|turbo)$/i;
const EFFORT_SUFFIX_RE = new RegExp(`^(.*)-(${STRIPPABLE_HYPHEN_EFFORT_LEVELS.join("|")})$`, "i");

export interface WeakModelAnnotation {
  canonicalKey: string;
  name: string;
  vendor: string | null;
}

export function buildWeakAnnotationIndex(catalogModels: readonly Row[]): {
  bySourceAndRawId: Map<string, WeakModelAnnotation>;
  byKey: Map<string, WeakModelAnnotation>;
} {
  const bySourceAndRawId = new Map<string, WeakModelAnnotation>();
  const byKey = new Map<string, WeakModelAnnotation>();
  for (const m of catalogModels) {
    if (!isRow(m) || typeof m.id !== "string" || typeof m.name !== "string") continue;
    const canonicalKey = String(m.key ?? m.id.replace(/^lenny(?::model)?\//, "")).trim();
    if (!canonicalKey) continue;
    const vendor = typeof m.vendor === "string" && m.vendor.trim() ? normalizeVendorName(m.vendor) : null;
    const ann: WeakModelAnnotation = { canonicalKey, name: m.name.trim(), vendor };
    byKey.set(canonicalKey.toLowerCase(), ann);
    for (const s of rowsOf(m.sources)) {
      const provider = typeof s.provider === "string" ? s.provider.toLowerCase() : "";
      const sid = typeof s.id === "string" ? s.id.trim() : "";
      if (!provider || !sid || isDeprecatedLennySource(provider)) continue;
      bySourceAndRawId.set(`${provider}/${sid.toLowerCase()}`, ann);
      const parsedSid = parseThreeDimensions(sid);
      if (parsedSid.baseStem && parsedSid.baseStem.toLowerCase() !== sid.toLowerCase()) {
        if (!bySourceAndRawId.has(`${provider}/${parsedSid.baseStem.toLowerCase()}`)) {
          bySourceAndRawId.set(`${provider}/${parsedSid.baseStem.toLowerCase()}`, ann);
        }
      }
    }
  }
  return { bySourceAndRawId, byKey };
}

function parseTokenCountFromTag(numStr: string, unit: string): number | null {
  const n = Number(numStr);
  if (!Number.isFinite(n) || n <= 0) return null;
  const mult = unit.toLowerCase() === "m" ? 1_000_000 : 1_000;
  return Math.round(n * mult);
}

function positiveIntOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function inferVendorFromId(modelId: string, name: string): string | null {
  const vendor = normalizeVendorName(`${modelId} ${name}`, "");
  return vendor || null;
}

function humanizeModelSlug(slug: string): string {
  return slug
    .replace(/@(\d+[km])$/i, " ($1)")
    .split(/[-_/]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^gpt$/i.test(part)) return "GPT";
      if (/^glm$/i.test(part)) return "GLM";
      if (/^swe$/i.test(part)) return "SWE";
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

function normalizeNativeParams(
  source: CapabilitySource,
  effortId: string,
  rawParams: unknown,
): CapabilityOfferEffort["nativeParams"] {
  if (isRow(rawParams)) {
    const keys = Object.keys(rawParams);
    // Preserve custom/wire-specific shapes verbatim (e.g. { thinking: { budget_tokens: 8192 } }, { level: "off" }, { reasoning_effort: "high" }).
    if (keys.length === 1 && keys[0] === "reasoningEffort" && typeof rawParams.reasoningEffort === "string") {
      // OpenCode AI-SDK convention `{ reasoningEffort: e }` translates to OpenAI wire `reasoning_effort` on chat-completions plugins.
      if (source === "warp") return {};
      return { reasoning_effort: rawParams.reasoningEffort };
    }
    return JSON.parse(JSON.stringify(rawParams)) as CapabilityOfferEffort["nativeParams"];
  }
  if (source === "warp") return {};
  return { reasoning_effort: effortId };
}

export interface ThreeDimensionParseResult {
  baseStem: string;
  extractedEffort: string | null;
  extractedServiceTier: string | null;
  contextTag: string | null;
  inferredContextTokens: number | null;
}

/**
 * Strictly separates 3 orthogonal dimensions:
 *   1. Thinking effort (`off|none|minimal|low|medium|high|xhigh|ultra|max|thinking`)
 *   2. Speed / service tier (`fast|lightning|priority|turbo`)
 *   3. Context window (`@300k|@1m|-500k|-1m` etc.)
 * Unknown suffixes are NEVER stripped or folded into effort.
 */
export function parseThreeDimensions(rawModelId: string): ThreeDimensionParseResult {
  let working = rawModelId.trim();
  let contextTag: string | null = null;
  let inferredContextTokens: number | null = null;

  const atMatch = AT_CONTEXT_RE.exec(working);
  if (atMatch && atMatch[1]) {
    working = atMatch[1];
    contextTag = `@${atMatch[2].toLowerCase()}${atMatch[3].toLowerCase()}`;
    inferredContextTokens = parseTokenCountFromTag(atMatch[2], atMatch[3]);
  } else {
    const hyCtx = HYPHEN_CONTEXT_RE.exec(working);
    if (hyCtx && hyCtx[1]) {
      working = hyCtx[1];
      const tag = hyCtx[2].toLowerCase();
      contextTag = `-${tag}`;
      const unit = tag.endsWith("m") ? "m" : "k";
      inferredContextTokens = parseTokenCountFromTag(tag.slice(0, -1), unit);
    }
  }

  let extractedServiceTier: string | null = null;
  let extractedEffort: string | null = null;
  // Speed and effort suffixes are orthogonal and may appear in either order in
  // plugin-native IDs. Strip only repeatedly proven suffixes; unknown tails stay
  // part of the model identity. A lone `-max` is ambiguous with real model
  // names and therefore requires explicit plugin effort metadata instead of
  // being guessed here.
  for (let depth = 0; depth < 2; depth++) {
    const tierMatch = SERVICE_TIER_SUFFIX_RE.exec(working);
    const effortMatch = EFFORT_SUFFIX_RE.exec(working);
    if (tierMatch?.[1] && (!extractedServiceTier || extractedServiceTier === tierMatch[2].toLowerCase())) {
      working = tierMatch[1];
      extractedServiceTier = tierMatch[2].toLowerCase();
      continue;
    }
    if (effortMatch?.[1] && !extractedEffort) {
      const effort = effortMatch[2].toLowerCase();
      if (effort === "max" && !extractedServiceTier && !contextTag && depth === 0) break;
      working = effortMatch[1];
      extractedEffort = effort;
      continue;
    }
    break;
  }

  return {
    baseStem: working,
    extractedEffort,
    extractedServiceTier,
    contextTag,
    inferredContextTokens,
  };
}

function extractRawModelsMap(payload: unknown): Array<[string, Row]> {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload)) {
    return payload.flatMap((item) => {
      if (typeof item === "string" && item.trim()) return [[item.trim(), {}]];
      if (isRow(item) && typeof (item.id ?? item.modelId) === "string") {
        const id = String(item.id ?? item.modelId).trim();
        return id ? [[id, item]] : [];
      }
      return [];
    });
  }
  const obj = payload as Row;
  if (Array.isArray(obj.models) || Array.isArray(obj.data)) {
    return extractRawModelsMap(obj.models ?? obj.data);
  }
  if (isRow(obj.models)) {
    return Object.entries(obj.models).flatMap(([k, v]) => (isRow(v) ? [[k, v]] : []));
  }
  return Object.entries(obj).flatMap(([k, v]) => {
    if (["pid", "calls", "home", "sentinel", "pathSet", "ok"].includes(k)) return [];
    return isRow(v) ? [[k, v]] : [];
  });
}

function parseInputModalities(raw: Row): string[] | null {
  if (Array.isArray(raw.inputModalities)) {
    const clean = raw.inputModalities.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    return clean.length ? clean : null;
  }
  if (isRow(raw.modalities) && Array.isArray(raw.modalities.input)) {
    const clean = raw.modalities.input.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    return clean.length ? clean : null;
  }
  const capInput = isRow(raw.capabilities) && isRow(raw.capabilities.input) ? raw.capabilities.input : isRow(raw.input) ? raw.input : undefined;
  if (capInput && ("image" in capInput || "text" in capInput)) {
    const out: string[] = [];
    if (capInput.text === true) out.push("text");
    if (capInput.image === true) out.push("image");
    return out.length ? out : null;
  }
  return null;
}

const PUBLIC_CATALOG_TEXT_MAX = 240;
const PUBLIC_CATALOG_SAFE_RE = /^[^\u0000-\u001f\u007f]+$/;
function publicCatalogText(value: unknown, max = PUBLIC_CATALOG_TEXT_MAX): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || !PUBLIC_CATALOG_SAFE_RE.test(trimmed)) return null;
  if (containsSyncCredential(trimmed) || trimmed.includes("[REDACTED]")) return null;
  return trimmed;
}
function hasUnsafePublicString(value: unknown, depth = 0): boolean {
  if (depth > 16) return true;
  if (typeof value === "string") return publicCatalogText(value, 1024) === null;
  if (Array.isArray(value)) return value.some((item) => hasUnsafePublicString(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([key, item]) =>
      publicCatalogText(key, 200) === null || hasUnsafePublicString(item, depth + 1),
    );
  }
  return false;
}
function sanitizeNativeParamsForPublicOffer(value: CapabilityOfferEffort["nativeParams"]): CapabilityOfferEffort["nativeParams"] | null {
  return hasUnsafePublicString(value) ? null : value;
}

export interface NormalizeOffersOptions {
  source: CapabilitySource;
  accountKey: string;
  rawModelsPayload: unknown;
  observedAt: string;
  expiresAt: string;
  evidenceKind: "account_probe" | "source_catalog" | "annotation";
  entitlement: "allowed" | "denied" | "unknown";
  annotations?: ReturnType<typeof buildWeakAnnotationIndex>;
  isNegativelyCached?: (source: CapabilitySource, accountKey: string, modelId: string) => boolean;
}

export function normalizeAccountModelOffers(opts: NormalizeOffersOptions): CapabilityOffer[] {
  const {
    source,
    accountKey,
    rawModelsPayload,
    observedAt,
    expiresAt,
    evidenceKind,
    entitlement,
    annotations,
    isNegativelyCached,
  } = opts;
  const rawEntries = extractRawModelsMap(rawModelsPayload);
  const offersByComposite = new Map<string, CapabilityOffer>();

  for (const [mapKey, raw] of rawEntries) {
    const rawModelId = publicCatalogText(String(raw.modelId ?? raw.id ?? mapKey ?? ""));
    if (!rawModelId) continue;

    const rawExplicitDisplayId = typeof raw.displayId === "string" && raw.displayId.trim() ? raw.displayId.trim() : undefined;
    const explicitDisplayId = rawExplicitDisplayId === undefined ? undefined : publicCatalogText(rawExplicitDisplayId);
    if (rawExplicitDisplayId !== undefined && !explicitDisplayId) continue;
    const dim = parseThreeDimensions(rawModelId);

    // Parse explicit efforts / variants (filtering out any speed tiers mistakenly put in variants)
    const explicitEfforts: CapabilityOfferEffort[] = [];
    const tierSet = new Set<string>();
    if (Array.isArray(raw.serviceTiers)) {
      for (const t of raw.serviceTiers) {
        const tier = typeof t === "string" ? publicCatalogText(t.trim().toLowerCase(), 80) : null;
        if (tier) tierSet.add(tier);
      }
    }
    if (raw.fast === true) {
      tierSet.add("standard");
      tierSet.add("fast");
    }
    if (dim.extractedServiceTier) {
      tierSet.add(dim.extractedServiceTier);
    }

    if (Array.isArray(raw.efforts)) {
      for (const item of raw.efforts) {
        if (typeof item === "string" && item.trim()) {
          const eid = item.trim().toLowerCase();
          if (SERVICE_TIER_SET.has(eid)) tierSet.add(eid);
          else {
            if (!publicCatalogText(eid, 80)) continue;
            const nativeParams = sanitizeNativeParamsForPublicOffer(normalizeNativeParams(source, eid, undefined));
            if (nativeParams) explicitEfforts.push({ id: eid, nativeParams });
          }
        } else if (isRow(item) && typeof item.id === "string" && item.id.trim()) {
          const eid = item.id.trim().toLowerCase();
          if (SERVICE_TIER_SET.has(eid)) tierSet.add(eid);
          else {
            if (!publicCatalogText(eid, 80)) continue;
            const nativeParams = sanitizeNativeParamsForPublicOffer(normalizeNativeParams(source, eid, item.nativeParams));
            if (nativeParams) explicitEfforts.push({ id: eid, nativeParams });
          }
        }
      }
    } else if (isRow(raw.effort)) {
      const inferredId =
        (typeof raw.effort.reasoning_effort === "string" && raw.effort.reasoning_effort) ||
        (typeof raw.effort.effort === "string" && raw.effort.effort) ||
        (typeof raw.effort.level === "string" && raw.effort.level) ||
        dim.extractedEffort ||
        "default";
      const effortId = inferredId.toLowerCase();
      const nativeParams = publicCatalogText(effortId, 80)
        ? sanitizeNativeParamsForPublicOffer(normalizeNativeParams(source, effortId, raw.effort))
        : null;
      if (nativeParams) explicitEfforts.push({ id: effortId, nativeParams });
    } else if (isRow(raw.variants)) {
      for (const [variantKey, variantVal] of Object.entries(raw.variants)) {
        const lowerKey = variantKey.trim().toLowerCase();
        if (!lowerKey) continue;
        if (SERVICE_TIER_SET.has(lowerKey)) {
          tierSet.add(lowerKey);
          continue;
        }
        if (EFFORT_SET.has(lowerKey)) {
          const nativeParams = publicCatalogText(lowerKey, 80)
            ? sanitizeNativeParamsForPublicOffer(normalizeNativeParams(source, lowerKey, variantVal))
            : null;
          if (nativeParams) explicitEfforts.push({ id: lowerKey, nativeParams });
        }
      }
    } else if (Array.isArray(raw.levels)) {
      for (const lvl of raw.levels) {
        if (typeof lvl !== "string" || !lvl.trim()) continue;
        const lowerKey = lvl.trim().toLowerCase();
        if (SERVICE_TIER_SET.has(lowerKey)) tierSet.add(lowerKey);
        else {
          const nativeParams = publicCatalogText(lowerKey, 80)
            ? sanitizeNativeParamsForPublicOffer(normalizeNativeParams(source, lowerKey, undefined))
            : null;
          if (nativeParams) explicitEfforts.push({ id: lowerKey, nativeParams });
        }
      }
    }

    // Determine canonical displayId:
    // - Keep contextTag (@300k/@1m/-500k/-1m) and serviceTier suffix (-fast/-priority) as separate dimensions on displayId
    //   so speed and context variants are NEVER collapsed into thinking efforts!
    // - Only collapse trailing recognized effort suffix when no explicit displayId was provided.
    const lookupRawAnnotation =
      annotations?.bySourceAndRawId.get(`${source}/${rawModelId.toLowerCase()}`) ??
      annotations?.bySourceAndRawId.get(`${source}/${dim.baseStem.toLowerCase()}`);

    let displayId: string;
    let efforts: CapabilityOfferEffort[] | null = explicitEfforts.length ? explicitEfforts : null;
    if (explicitDisplayId) {
      displayId = explicitDisplayId.replace(/^lenny(?::model)?\//, "");
      if (!efforts && dim.extractedEffort) {
        efforts = [{ id: dim.extractedEffort, nativeParams: normalizeNativeParams(source, dim.extractedEffort, undefined) }];
      }
    } else {
      const canonicalStem = lookupRawAnnotation?.canonicalKey ?? dim.baseStem;
      const tierSuffix =
        dim.extractedServiceTier && !canonicalStem.toLowerCase().endsWith(`-${dim.extractedServiceTier}`)
          ? `-${dim.extractedServiceTier}`
          : "";
      const ctxSuffix =
        dim.contextTag && !canonicalStem.toLowerCase().endsWith(dim.contextTag.toLowerCase()) ? dim.contextTag : "";
      if (!efforts && dim.extractedEffort) {
        displayId = `${canonicalStem}${tierSuffix}${ctxSuffix}`;
        efforts = [{ id: dim.extractedEffort, nativeParams: normalizeNativeParams(source, dim.extractedEffort, undefined) }];
      } else {
        displayId = explicitEfforts.length
          ? `${canonicalStem}${tierSuffix}${ctxSuffix}`
          : lookupRawAnnotation
            ? `${lookupRawAnnotation.canonicalKey}${tierSuffix}${ctxSuffix}`
            : rawModelId;
      }
    }

    displayId = publicCatalogText(displayId) ?? "";
    if (!displayId) continue;
    const keyAnnotation = annotations?.byKey.get(displayId.toLowerCase()) ?? lookupRawAnnotation;
    const rawName = typeof raw.name === "string" && raw.name.trim() ? publicCatalogText(raw.name) : undefined;
    if (typeof raw.name === "string" && raw.name.trim() && !rawName) continue;
    const displayName =
      explicitDisplayId
        ? rawName ?? displayId
        : keyAnnotation?.name
          ? dim.extractedServiceTier && !new RegExp(`\\b${dim.extractedServiceTier}\\b`, "i").test(keyAnnotation.name)
            ? `${keyAnnotation.name} (${dim.extractedServiceTier})`
            : dim.contextTag && !keyAnnotation.name.toLowerCase().includes(dim.contextTag.slice(1).toLowerCase())
              ? `${keyAnnotation.name} (${dim.contextTag})`
              : keyAnnotation.name
          : rawName ?? humanizeModelSlug(displayId);

    const vendor =
      (typeof raw.vendor === "string" && raw.vendor.trim() ? (publicCatalogText(raw.vendor, 120) ? normalizeVendorName(raw.vendor) : null) : null) ??
      keyAnnotation?.vendor ??
      inferVendorFromId(displayId, displayName);

    const limitObj = isRow(raw.limit) ? raw.limit : undefined;
    const contextLength =
      positiveIntOrNull(raw.contextLength) ??
      positiveIntOrNull(raw.context_length) ??
      positiveIntOrNull(limitObj?.context) ??
      positiveIntOrNull(raw.context) ??
      dim.inferredContextTokens ??
      null;
    const maxOutputTokens =
      positiveIntOrNull(raw.maxOutputTokens) ??
      positiveIntOrNull(raw.max_output_tokens) ??
      positiveIntOrNull(limitObj?.output) ??
      positiveIntOrNull(raw.output) ??
      null;

    const inputModalities = parseInputModalities(raw);
    const serviceTiers = tierSet.size > 0 ? [...tierSet] : null;
    const protocol = extractOfferProtocolFromMetadata(raw);
    const denied = isNegativelyCached?.(source, accountKey, rawModelId) === true;
    const effectiveEntitlement = denied ? "denied" : entitlement;

    const aliases = new Set<string>([
      rawModelId,
      `lenny/${displayId}`,
      `${source}/${rawModelId}`,
    ].map((v) => publicCatalogText(v, 300)).filter((v): v is string => Boolean(v)));
    if (rawModelId !== displayId) aliases.add(`lenny/${rawModelId}`);
    if (dim.extractedEffort && displayId !== dim.baseStem) {
      aliases.add(dim.baseStem);
      aliases.add(`lenny/${dim.baseStem}`);
    }

    const compositeKey = `${displayId}::${rawModelId}`;
    const existing = offersByComposite.get(compositeKey);
    if (existing) {
      const mergedAliases = [...new Set([...existing.routeAliases, ...aliases])];
      const mergedEfforts =
        existing.efforts || efforts
          ? [...new Map([...(existing.efforts ?? []), ...(efforts ?? [])].map((e) => [e.id, e])).values()]
          : null;
      offersByComposite.set(compositeKey, {
        ...existing,
        routeAliases: mergedAliases,
        efforts: mergedEfforts,
        ...(existing.protocol || protocol ? { protocol: existing.protocol ?? protocol } : {}),
      });
    } else {
      offersByComposite.set(compositeKey, {
        source,
        accountKey,
        displayId,
        modelId: rawModelId,
        routeAliases: [...aliases],
        displayName,
        vendor,
        inputModalities,
        entitlement: effectiveEntitlement,
        evidence: {
          kind: evidenceKind,
          observedAt,
          expiresAt,
        },
        efforts,
        serviceTiers,
        contextLength,
        maxOutputTokens,
        ...(protocol ? { protocol } : {}),
      });
    }
  }

  return [...offersByComposite.values()].map((o) => CapabilityOffer.parse(o));
}

export function sortEfforts(effortIds: Iterable<string>): string[] {
  return [...new Set(effortIds)].sort((a, b) => {
    const ia = (EFFORT_ORDER as readonly string[]).indexOf(a);
    const ib = (EFFORT_ORDER as readonly string[]).indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

export function pickDefaultEffortId(efforts: readonly string[]): string | undefined {
  if (!efforts.length) return undefined;
  for (const preferred of ["high", "medium", "low", "minimal", "xhigh", "max", "off", "none"]) {
    if (efforts.includes(preferred)) return preferred;
  }
  return efforts[0];
}

export interface ProjectCatalogOptions {
  snapshot: CapabilitySnapshot;
  nowMs?: number;
  /** Set of `candidateSlotKey(source, accountKey)` for currently active, non-revoked, non-excluded accounts. */
  eligibleSlotKeys: ReadonlySet<string>;
  disabledModels?: Partial<Record<CapabilitySource, readonly string[]>>;
}

export interface ProjectedExecutableModel {
  descriptor: AcpModelDescriptor;
  openAiModel: {
    id: string;
    object: "model";
    owned_by: string;
    display_name: string;
    vendor: string | null;
    modalities: { input: string[] } | null;
    context_length: number | null;
    max_output_tokens: number | null;
    reasoning: boolean;
    reasoning_levels: string[];
    service_tiers: string[] | null;
    snapshot_version: string;
  };
}

function normalizeOfferMatchId(id: string): string {
  return id.trim().replace(/^lenny(?::model)?\//i, "").toLowerCase();
}

export function isOfferRoutable(
  offer: CapabilityOffer,
  nowMs: number,
  eligibleSlotKeys: ReadonlySet<string>,
  disabledModels?: Partial<Record<CapabilitySource, readonly string[]>>,
): boolean {
  if (offer.entitlement === "denied") return false;
  // Cognition SWE models belong to the dedicated standalone Devin entry, not Lenny's aggregated catalog.
  if (/^(?:lenny(?::model)?\/)?swe-/i.test(offer.displayId)) return false;
  const exp = Date.parse(offer.evidence.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return false;
  if (!eligibleSlotKeys.has(candidateSlotKey(offer.source, offer.accountKey))) return false;
  const disabled = disabledModels?.[offer.source];
  if (disabled?.length) {
    const disabledSet = new Set(disabled.map(normalizeOfferMatchId).filter(Boolean));
    if (
      disabledSet.has(normalizeOfferMatchId(offer.displayId)) ||
      disabledSet.has(normalizeOfferMatchId(offer.modelId)) ||
      offer.routeAliases.some((alias) => disabledSet.has(normalizeOfferMatchId(alias)))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Projects a single C3 CapabilitySnapshot atomically into:
 *   1. `/api/models/enabled` (`AcpModelDescriptor[]` for Syn Kernel & UI)
 *   2. `/v1/models` (OpenAI-compatible rich model objects for Pi & external loopback clients, free of group route IDs)
 */
export function projectExecutableCatalog(opts: ProjectCatalogOptions): ProjectedExecutableModel[] {
  const nowMs = opts.nowMs ?? Date.now();
  const byDisplayId = new Map<string, CapabilityOffer[]>();

  for (const offer of opts.snapshot.offers) {
    if (!isOfferRoutable(offer, nowMs, opts.eligibleSlotKeys, opts.disabledModels)) continue;
    let bucket = byDisplayId.get(offer.displayId);
    if (!bucket) {
      bucket = [];
      byDisplayId.set(offer.displayId, bucket);
    }
    bucket.push(offer);
  }

  const out: ProjectedExecutableModel[] = [];
  for (const [displayId, offers] of byDisplayId.entries()) {
    const primary = offers[0];
    const effortIds = sortEfforts(offers.flatMap((o) => (o.efforts ?? []).map((e) => e.id)));
    const defaultEffort = pickDefaultEffortId(effortIds);

    const knownContexts = offers
      .map((o) => o.contextLength)
      .filter((n): n is number => typeof n === "number" && n > 0);
    const contextWindow = knownContexts.length > 0 ? Math.max(...knownContexts) : null;

    const knownOutputs = offers
      .map((o) => o.maxOutputTokens)
      .filter((n): n is number => typeof n === "number" && n > 0);
    const maxOutputTokens = knownOutputs.length > 0 ? Math.max(...knownOutputs) : null;

    const knownModalities = offers.filter((o) => Array.isArray(o.inputModalities) && o.inputModalities.length > 0);
    const inputModalities =
      knownModalities.length > 0
        ? [...new Set(knownModalities.flatMap((o) => o.inputModalities ?? []))]
        : null;
    const supportsImages = inputModalities === null ? undefined : inputModalities.includes("image");

    const knownTiers = [...new Set(offers.flatMap((o) => o.serviceTiers ?? []))];
    const serviceTiers = knownTiers.length > 0 ? knownTiers : null;
    const vendor = offers.find((o) => o.vendor)?.vendor ?? null;
    const modelId = displayId.startsWith("lenny/") ? displayId : `lenny/${displayId}`;

    const hasVerifiedAccountOffer = offers.some(
      (o) => o.evidence.kind === "account_probe" || o.entitlement === "allowed",
    );
    const descriptor = AcpModelDescriptor.parse({
      modelId,
      name: primary.displayName,
      ...(vendor ? { vendor, group: vendor } : {}),
      ...(effortIds.length > 0 ? { efforts: effortIds } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(supportsImages !== undefined ? { supportsImages } : {}),
      contextWindow,
      maxOutputTokens,
      inputModalities,
      serviceTiers,
      snapshotVersion: opts.snapshot.snapshotVersion,
      capabilitySource: hasVerifiedAccountOffer ? "gateway_snapshot" : "static_seed",
    });

    const reasoning = effortIds.some((e) => e !== "off" && e !== "none" && e !== "default");
    out.push({
      descriptor,
      openAiModel: {
        id: modelId,
        object: "model",
        owned_by: (vendor ?? "lenny").toLowerCase(),
        display_name: primary.displayName,
        vendor,
        modalities: inputModalities ? { input: inputModalities } : null,
        context_length: contextWindow,
        max_output_tokens: maxOutputTokens,
        reasoning,
        reasoning_levels: effortIds,
        service_tiers: serviceTiers,
        snapshot_version: opts.snapshot.snapshotVersion,
      },
    });
  }

  return out;
}

export interface MatchedOfferCandidate {
  offer: CapabilityOffer;
  routeAlias: string | null;
  effortId: string | null;
  nativeParams: Record<string, unknown>;
  serviceTier: string | null;
}

export type OfferResolutionResult =
  | { ok: true; displayId: string; candidates: MatchedOfferCandidate[]; skippedEffort?: string; effortNotice?: string }
  | { ok: false; reason: "model_not_found" | "no_eligible_accounts"; message: string };

export function resolveOffersForChatRequest(opts: {
  snapshot: CapabilitySnapshot;
  requestedModel: string;
  requestedEffort?: string | null;
  requestedServiceTier?: string | null;
  requiresImage?: boolean;
  requiredOutputTokens?: number | null;
  nowMs?: number;
  eligibleSlotKeys: ReadonlySet<string>;
  disabledModels?: Partial<Record<CapabilitySource, readonly string[]>>;
}): OfferResolutionResult {
  const nowMs = opts.nowMs ?? Date.now();
  const rawReq = opts.requestedModel.trim().replace(/^custom:magpie\//, "");
  const strippedReq = rawReq.replace(/^lenny(?::model)?\//, "");

  // Also parse legacy `model[effort]` syntax if caller passed it (read-only decomposition).
  const bracketSplit = splitLegacyModelEffort(strippedReq);
  const targetSlug = bracketSplit.modelId || strippedReq;
  const explicitBracketEffort = bracketSplit.effort;
  let explicitEffort =
    (typeof opts.requestedEffort === "string" && opts.requestedEffort.trim()
      ? opts.requestedEffort.trim().toLowerCase()
      : undefined) ?? explicitBracketEffort;

  // Match against displayId first, then routeAliases
  let matchedOffers = opts.snapshot.offers.filter(
    (o) => o.displayId === targetSlug || o.displayId === rawReq,
  );
  let matchedViaAlias = false;
  if (matchedOffers.length === 0) {
    matchedOffers = opts.snapshot.offers.filter(
      (o) => o.routeAliases.includes(rawReq) || o.routeAliases.includes(targetSlug) || o.modelId === targetSlug,
    );
    matchedViaAlias = matchedOffers.length > 0;
    // If matched via a pre-baked effort alias like `gpt-6.5-nova-high` -> displayId `gpt-6.5-nova`, infer that effort!
    if (matchedViaAlias && !explicitEffort) {
      const dim = parseThreeDimensions(targetSlug);
      if (dim.extractedEffort && matchedOffers.some((o) => o.displayId !== targetSlug)) {
        explicitEffort = dim.extractedEffort;
      }
    }
  }

  if (matchedOffers.length === 0) {
    return {
      ok: false,
      reason: "model_not_found",
      message: `Unknown model: ${(publicAccountText(rawReq) ?? "unknown").slice(0, 120)}`,
    };
  }

  const routable = matchedOffers.filter((o) =>
    isOfferRoutable(o, nowMs, opts.eligibleSlotKeys, opts.disabledModels),
  );
  if (routable.length === 0) {
    return {
      ok: false,
      reason: "no_eligible_accounts",
      message: `No active entitled account available for model: ${(publicAccountText(rawReq) ?? "unknown").slice(0, 120)}`,
    };
  }

  const reqTier =
    typeof opts.requestedServiceTier === "string" && opts.requestedServiceTier.trim()
      ? opts.requestedServiceTier.trim().toLowerCase()
      : null;

  // F-040: The gateway routes and translates; it NEVER pre-rejects requests for
  // unknown (`null`) `inputModalities` / `maxOutputTokens` / `serviceTiers` or unsupported
  // `reasoning_effort` (400/409/422). Rank compatible offers first, and pass through.
  const capabilityPreferenceScore = (offer: CapabilityOffer): number => {
    let score = 0;
    if (reqTier && reqTier !== "standard" && Array.isArray(offer.serviceTiers)) {
      score += offer.serviceTiers.includes(reqTier) ? 2 : -1;
    }
    if (opts.requiresImage && Array.isArray(offer.inputModalities)) {
      score += offer.inputModalities.includes("image") ? 2 : -1;
    }
    if (
      typeof opts.requiredOutputTokens === "number" &&
      opts.requiredOutputTokens > 0 &&
      typeof offer.maxOutputTokens === "number"
    ) {
      score += offer.maxOutputTokens >= opts.requiredOutputTokens ? 2 : -1;
    }
    return score;
  };
  const orderedRoutable = [...routable].sort(
    (a, b) => capabilityPreferenceScore(b) - capabilityPreferenceScore(a),
  );

  const buildCandidate = (offer: CapabilityOffer, useExplicitEffort: boolean): MatchedOfferCandidate | null => {
    let effortId: string | null = null;
    let nativeParams: Record<string, unknown> = {};

    if (useExplicitEffort && explicitEffort) {
      if (offer.efforts && offer.efforts.length > 0) {
        const found =
          offer.efforts.find((e) => e.id.toLowerCase() === explicitEffort) ??
          (explicitEffort === "none" ? offer.efforts.find((e) => e.id.toLowerCase() === "off") : undefined) ??
          (explicitEffort === "off" ? offer.efforts.find((e) => e.id.toLowerCase() === "none") : undefined);
        if (!found) return null;
        effortId = found.id;
        nativeParams = structuredClone(found.nativeParams) as Record<string, unknown>;
      } else {
        // Model does not declare discrete efforts — check if its own pre-baked suffix matches explicitEffort
        const dim = parseThreeDimensions(offer.modelId);
        if (dim.extractedEffort !== explicitEffort) return null;
        effortId = explicitEffort;
        nativeParams = {};
      }
    } else if (offer.efforts && offer.efforts.length > 0) {
      const defId = pickDefaultEffortId(offer.efforts.map((e) => e.id));
      const found = offer.efforts.find((e) => e.id === defId) ?? offer.efforts[0];
      effortId = found.id;
      nativeParams = structuredClone(found.nativeParams) as Record<string, unknown>;
    }

    const serviceTier = reqTier ?? offer.serviceTiers?.[0] ?? null;
    const canonicalModelId = `lenny/${offer.displayId}`;
    const routeAlias = rawReq !== canonicalModelId && rawReq !== offer.displayId ? rawReq : null;
    return {
      offer,
      routeAlias,
      effortId,
      nativeParams,
      serviceTier,
    };
  };

  let candidates: MatchedOfferCandidate[] = [];
  for (const offer of orderedRoutable) {
    const cand = buildCandidate(offer, true);
    if (cand) candidates.push(cand);
  }

  let skippedEffort: string | undefined;
  let effortNotice: string | undefined;
  if (candidates.length === 0 && explicitEffort) {
    // Graceful intent downgrade: skip unsupported effort and forward with model default instead of failing 400/409/422.
    skippedEffort = explicitEffort;
    effortNotice = `模型不支持思考档位 ${explicitEffort}，已自动跳过`;
    for (const offer of orderedRoutable) {
      const cand = buildCandidate(offer, false);
      if (cand) candidates.push(cand);
    }
  }

  return {
    ok: true,
    displayId: orderedRoutable[0].displayId,
    candidates,
    ...(skippedEffort ? { skippedEffort, effortNotice } : {}),
  };
}

export class CapabilityCatalog {
  private versionCounter = 0;
  private lastDigest = "";
  private currentVersion = "v0-empty";
  private lastGeneratedAt = new Date(0).toISOString();
  private cachedOffers = new Map<string, CapabilityOffer[]>();
  private probedSlots = new Set<string>();
  private discoveryStates = new Map<string, { state: "success" | "empty" | "failed"; checkedAt: number; generation: number }>();
  private discoveryGeneration = 0;
  private negativeCache = new Map<string, { until: number; reason: string }>();
  private readonly maxSlots = 4096;
  private readonly maxNegativeEntries = 8192;

  readonly discoveryTtlMs: number;
  readonly negativeTtlMs: number;

  constructor(opts: { discoveryTtlMs?: number; negativeTtlMs?: number } = {}) {
    this.discoveryTtlMs = opts.discoveryTtlMs ?? 300_000;
    this.negativeTtlMs = opts.negativeTtlMs ?? 300_000;
  }

  private pruneBoundedState(nowMs = Date.now()) {
    for (const [key, entry] of this.negativeCache) if (entry.until <= nowMs) this.negativeCache.delete(key);
    while (this.negativeCache.size > this.maxNegativeEntries) {
      const first = this.negativeCache.keys().next().value;
      if (first === undefined) break;
      this.negativeCache.delete(first);
    }
    while (this.cachedOffers.size > this.maxSlots) {
      const first = this.cachedOffers.keys().next().value;
      if (first === undefined) break;
      this.cachedOffers.delete(first);
      this.probedSlots.delete(first);
      this.discoveryStates.delete(first);
    }
  }

  private negKey(source: string, accountKey: string, modelId: string): string {
    return JSON.stringify([source.toLowerCase(), accountKey.toLowerCase(), modelId.toLowerCase()]);
  }

  isNegativelyCached(source: CapabilitySource, accountKey: string, modelId: string, nowMs = Date.now()): boolean {
    const k = this.negKey(source, accountKey, modelId);
    const entry = this.negativeCache.get(k);
    if (!entry) return false;
    if (entry.until <= nowMs) {
      this.negativeCache.delete(k);
      return false;
    }
    return true;
  }

  markNegativeEntitlement(
    source: CapabilitySource,
    accountKey: string,
    modelId: string,
    reason: string,
    nowMs = Date.now(),
  ) {
    const key = this.negKey(source, accountKey, modelId);
    this.negativeCache.delete(key);
    this.negativeCache.set(key, {
      until: nowMs + this.negativeTtlMs,
      reason,
    });
    this.pruneBoundedState(nowMs);
  }

  clearNegativeEntitlements() {
    this.negativeCache.clear();
  }

  hasAnyLiveDiscovery(): boolean {
    for (const state of this.discoveryStates.values()) if (state.state === "success" || state.state === "empty") return true;
    return false;
  }

  hasSlotDiscovery(source: CapabilitySource, accountKey: string): boolean {
    return this.probedSlots.has(candidateSlotKey(source, accountKey));
  }

  recordSlotOffers(source: CapabilitySource, accountKey: string, offers: CapabilityOffer[], nowMs = Date.now(), generation = this.discoveryGeneration) {
    const slot = candidateSlotKey(source, accountKey);
    this.probedSlots.add(slot);
    this.cachedOffers.delete(slot);
    this.cachedOffers.set(slot, offers);
    this.discoveryStates.set(slot, { state: offers.length ? "success" : "empty", checkedAt: nowMs, generation });
    this.pruneBoundedState(nowMs);
  }

  recordSlotFailure(source: CapabilitySource, accountKey: string, nowMs = Date.now(), generation = this.discoveryGeneration) {
    const slot = candidateSlotKey(source, accountKey);
    this.discoveryStates.set(slot, { state: "failed", checkedAt: nowMs, generation });
    this.pruneBoundedState(nowMs);
  }

  slotDiscoveryState(source: CapabilitySource, accountKey: string) {
    return this.discoveryStates.get(candidateSlotKey(source, accountKey))?.state ?? "unprobed";
  }

  removeSlot(source: CapabilitySource, accountKey: string) {
    const slot = candidateSlotKey(source, accountKey);
    this.probedSlots.delete(slot);
    this.cachedOffers.delete(slot);
    this.discoveryStates.delete(slot);
  }

  /**
   * Produces a validated C3 CapabilitySnapshot with a monotonic `snapshotVersion`
   * that advances whenever the normalized offer content or entitlements change.
   */
  snapshot(extraOffers: readonly CapabilityOffer[] = [], nowMs = Date.now(), versionContext: unknown = undefined): CapabilitySnapshot {
    const allOffers: CapabilityOffer[] = [];
    for (const list of this.cachedOffers.values()) {
      for (const o of list) {
        const denied = this.isNegativelyCached(o.source, o.accountKey, o.modelId, nowMs);
        allOffers.push(denied && o.entitlement !== "denied" ? { ...o, entitlement: "denied" } : o);
      }
    }
    for (const o of extraOffers) {
      const denied = this.isNegativelyCached(o.source, o.accountKey, o.modelId, nowMs);
      allOffers.push(denied && o.entitlement !== "denied" ? { ...o, entitlement: "denied" } : o);
    }

    const digestPayload = allOffers.map((o) => ({
      s: o.source,
      a: o.accountKey,
      d: o.displayId,
      m: o.modelId,
      ent: o.entitlement,
      ev: o.evidence,
      al: o.routeAliases,
      name: o.displayName,
      vendor: o.vendor,
      ef: o.efforts,
      st: o.serviceTiers,
      ctx: o.contextLength,
      out: o.maxOutputTokens,
      mod: o.inputModalities,
      proto: o.protocol,
    }));
    const digest = createHash("sha256").update(JSON.stringify({ offers: digestPayload, context: versionContext })).digest("hex").slice(0, 12);
    if (digest !== this.lastDigest) {
      this.versionCounter += 1;
      this.lastDigest = digest;
      this.currentVersion = `c3-v${this.versionCounter}-${digest}`;
      this.lastGeneratedAt = new Date(nowMs).toISOString();
    }

    return CapabilitySnapshot.parse({
      schemaVersion: 1,
      snapshotVersion: this.currentVersion,
      generatedAt: this.lastGeneratedAt,
      offers: allOffers,
    });
  }

  /**
   * Discovers per-account capabilities across active 4-source Lenny accounts:
   * - `cursor` & `devin`: per-account `models(source, accountKey)` -> `entitlement: "allowed"`, `evidence.kind: "account_probe"`
   * - `factory` & `warp`: source-level `models(source, firstAccountKey)` replicated across active accounts -> `entitlement: "unknown"`, `evidence.kind: "source_catalog"`
   */
  async discover(params: {
    accountsBySource: ReadonlyMap<CapabilitySource, readonly string[]>;
    callPluginModels: (source: CapabilitySource, accountKey: string) => Promise<unknown>;
    hasPlugin: (source: CapabilitySource) => boolean;
    annotations?: ReturnType<typeof buildWeakAnnotationIndex>;
    force?: boolean;
    nowMs?: number;
  }): Promise<{ discoveredSlots: number; errors: Array<{ source: CapabilitySource; accountKey: string; error: string }> }> {
    const nowMs = params.nowMs ?? Date.now();
    const generation = ++this.discoveryGeneration;
    const isSlotFreshForGeneration = (source: CapabilitySource, accKey: string) => {
      const existing = this.discoveryStates.get(candidateSlotKey(source, accKey));
      return !existing || existing.generation <= generation;
    };
    const observedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.discoveryTtlMs).toISOString();
    let discoveredSlots = 0;
    const errors: Array<{ source: CapabilitySource; accountKey: string; error: string }> = [];

    for (const source of LENNY_SOURCES) {
      const accountKeys = params.accountsBySource.get(source) ?? [];
      if (!accountKeys.length || !params.hasPlugin(source)) continue;
      const contract = PLUGIN_CONTRACTS[source];

      if (contract.discoveryGranularity === "account") {
        for (const accKey of accountKeys) {
          const slot = candidateSlotKey(source, accKey);
          const state = this.discoveryStates.get(slot);
          if (!params.force && state && state.state !== "failed" && nowMs - state.checkedAt < this.discoveryTtlMs) {
            continue;
          }
          try {
            const payload = await params.callPluginModels(source, accKey);
            if (isRow(payload) && payload.__synNoModelsHook === true) break;
            const offers = normalizeAccountModelOffers({
              source,
              accountKey: accKey,
              rawModelsPayload: payload,
              observedAt,
              expiresAt,
              evidenceKind: "account_probe",
              entitlement: "allowed",
              annotations: params.annotations,
              isNegativelyCached: (s, a, m) => this.isNegativelyCached(s, a, m, nowMs),
            });
            if (isSlotFreshForGeneration(source, accKey)) {
              this.recordSlotOffers(source, accKey, offers, nowMs, generation);
              discoveredSlots += 1;
            }
          } catch (err) {
            if (isSlotFreshForGeneration(source, accKey)) this.recordSlotFailure(source, accKey, nowMs, generation);
            errors.push({
              source,
              accountKey: accKey,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } else {
        // Source-level catalog (`factory`, `warp`): fetch once using first eligible account, apply to all active accounts as `entitlement: "unknown"`.
        const needFetch =
          params.force ||
          accountKeys.some((accKey) => {
            const state = this.discoveryStates.get(candidateSlotKey(source, accKey));
            return !state || state.state === "failed" || nowMs - state.checkedAt >= this.discoveryTtlMs;
          });
        if (!needFetch) continue;
        try {
          const payload = await params.callPluginModels(source, accountKeys[0]);
          if (isRow(payload) && payload.__synNoModelsHook === true) continue;
          for (const accKey of accountKeys) {
            const offers = normalizeAccountModelOffers({
              source,
              accountKey: accKey,
              rawModelsPayload: payload,
              observedAt,
              expiresAt,
              evidenceKind: "source_catalog",
              entitlement: "unknown",
              annotations: params.annotations,
              isNegativelyCached: (s, a, m) => this.isNegativelyCached(s, a, m, nowMs),
            });
            if (isSlotFreshForGeneration(source, accKey)) {
              this.recordSlotOffers(source, accKey, offers, nowMs, generation);
              discoveredSlots += 1;
            }
          }
        } catch (err) {
          for (const accKey of accountKeys) {
            if (isSlotFreshForGeneration(source, accKey)) this.recordSlotFailure(source, accKey, nowMs, generation);
          }
          errors.push({
            source,
            accountKey: accountKeys[0],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { discoveredSlots, errors };
  }
}
