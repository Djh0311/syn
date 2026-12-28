import { normalizeBrandId } from "../../../shared/brandCatalog";
import {
  normalizeEffortLevel,
  splitHyphenEffortSuffix,
  splitLegacyModelEffort,
  splitParenthesizedEffortName,
} from "../../../shared/modelIdentity";
import type { AcpEntryDescriptor, AcpModelDescriptor } from "../../../shared/protocol";
import { inferModelGroup } from "../../store/apiKeyModelGrouping";
import { entryLabel } from "../../store/gatewayLabels";

export interface EffortMeta {
  id: string;
  label: string;
  shortLabel: string;
  rank: number;
}

export interface ModelVariant {
  modelId: string;
  rawName: string;
  effort?: EffortMeta;
  description?: string;
  isDefault: boolean;
}

export interface ModelFamily {
  key: string;
  entryId: string;
  entryLabel: string;
  baseName: string;
  group: string;
  variants: ModelVariant[];
  hasDefault: boolean;
  contextWindow?: number | null;
}

export type CuratedModelDescriptor = AcpModelDescriptor & {
  enabled?: boolean;
  isFree?: boolean;
  vendor?: string;
  userToggled?: boolean;
};

const EFFORT_MAP: Record<string, EffortMeta> = {
  default: { id: "default", label: "默认", shortLabel: "Default", rank: -1 },
  none: { id: "none", label: "关闭", shortLabel: "None", rank: 0 },
  minimal: { id: "minimal", label: "极速", shortLabel: "Minimal", rank: 1 },
  low: { id: "low", label: "低", shortLabel: "Low", rank: 2 },
  medium: { id: "medium", label: "中", shortLabel: "Medium", rank: 3 },
  high: { id: "high", label: "高", shortLabel: "High", rank: 4 },
  xhigh: { id: "xhigh", label: "超高", shortLabel: "XHigh", rank: 5 },
  max: { id: "max", label: "极限", shortLabel: "Max", rank: 6 },
  ultra: { id: "ultra", label: "极致", shortLabel: "Ultra", rank: 7 },
  persistent: { id: "persistent", label: "持久", shortLabel: "持久", rank: 65 },
};

const ANY_BRACKET_SUFFIX_RE = /^(.*)\[([^\]]+)\]$/;
const CONTEXT_WINDOW_TAG_RE = /^\d+(?:k|m)$/i;
const DYNAMIC_EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}(?:\s+[a-z0-9_-]{1,16})*$/i;
const NON_EFFORT_MODIFIER_RE =
  /^(?:batch|free|fast|priority|latest|tee|preview|beta|alpha|exp|experimental|nitro|floor|online|exacto|standard|legacy|open|chat|base)$/i;
const VERBOSE_TRIGGER_PREFIX_RE =
  /^(?:Google AI (?:Ultra|Pro|Plus) plan|OpenRouter|Anthropic|OpenAI)\s*\/\s*/i;

function formatDynamicEffortLabel(raw: string): string {
  return raw
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function compactTriggerModelName(name: string): string {
  const trimmed = name.trim();
  let cur = trimmed;
  while (VERBOSE_TRIGGER_PREFIX_RE.test(cur)) {
    const next = cur.replace(VERBOSE_TRIGGER_PREFIX_RE, "").trim();
    if (!next || next === cur) break;
    cur = next;
  }
  return cur || trimmed;
}

function triggerNameFields(rawName: string): { name: string; fullName?: string } {
  const fullName = rawName.trim() || rawName;
  const name = compactTriggerModelName(fullName);
  return name !== fullName ? { name, fullName } : { name };
}

export function splitPickerModelEffort(rawModelId: string): {
  modelId: string;
  effort?: string;
} {
  const legacy = splitLegacyModelEffort(rawModelId);
  if (legacy.effort) return legacy;
  const trimmed = rawModelId.trim();
  const match = ANY_BRACKET_SUFFIX_RE.exec(trimmed);
  if (!match) return { modelId: trimmed };
  const base = match[1].trim();
  const effort = normalizePickerEffort(match[2]);
  if (!base || !effort) return { modelId: trimmed };
  return { modelId: base, effort };
}

export function hasPrebakedEffortModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  return (
    splitHyphenEffortSuffix(trimmed)?.effort !== undefined ||
    splitPickerModelEffort(trimmed).effort !== undefined
  );
}

export function normalizePickerEffort(levelKey?: string | null): string | undefined {
  if (!levelKey) return undefined;
  const trimmed = levelKey.trim().toLowerCase().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  if (trimmed === "default") return "default";
  const known = normalizeEffortLevel(trimmed);
  if (known) return known;
  if (CONTEXT_WINDOW_TAG_RE.test(trimmed)) return undefined;
  if (NON_EFFORT_MODIFIER_RE.test(trimmed)) return undefined;
  return DYNAMIC_EFFORT_RE.test(trimmed) ? trimmed : undefined;
}

export function effortMetaFor(levelKey: string, fallbackRank = 70): EffortMeta {
  const key = normalizePickerEffort(levelKey) ?? levelKey.trim().toLowerCase();
  if (EFFORT_MAP[key]) return EFFORT_MAP[key];
  const formatted = formatDynamicEffortLabel(levelKey) || key;
  return { id: key, label: formatted, shortLabel: formatted, rank: fallbackRank };
}

export function parseModelEffort(
  model: AcpModelDescriptor,
  opts?: { allowHyphenSuffix?: boolean; fallbackRank?: number },
): {
  baseKey: string;
  baseName: string;
  effort?: EffortMeta;
} {
  const trimmedName = model.name.trim();
  const trimmedId = model.modelId.trim();
  const parsedName = splitParenthesizedEffortName(trimmedName);
  const parsedBracket = splitPickerModelEffort(trimmedId);
  const parsedHyphen = splitHyphenEffortSuffix(trimmedId);
  // Only split hyphenated suffixes like "-max" / "-ultra" when the display name ALSO carries "(Level)"
  // OR when the caller confirms the entry has >= 2 distinct effort variants / a matching base ID / explicit variant metadata.
  // This prevents standalone models like "qwen-3-max" or "gemini-1.5-ultra" from being falsely merged.
  const useHyphen = Boolean(
    parsedHyphen?.effort && (parsedName.effort || opts?.allowHyphenSuffix || model.variantEffort),
  );
  const levelKey = normalizePickerEffort(
    model.variantEffort ??
      parsedName.effort ??
      parsedBracket.effort ??
      (useHyphen ? parsedHyphen?.effort : undefined),
  );
  const effort = levelKey ? effortMetaFor(levelKey, opts?.fallbackRank) : undefined;
  if (!effort) {
    return { baseKey: model.modelId, baseName: model.name };
  }
  const trailingSpace = !parsedName.effort && useHyphen ? trimmedName.match(/^(.*?)\s+([a-z]+)$/i) : null;
  const trailingHyphen = !parsedName.effort && useHyphen ? splitHyphenEffortSuffix(trimmedName) : null;
  const trailingDynamicParen = !parsedName.effort ? trimmedName.match(/^(.*?)\s*\(([^)]+)\)$/) : null;
  const trailingDynamicBracket = !parsedName.effort ? trimmedName.match(/^(.*?)\s*\[([^\]]+)\]$/) : null;
  const cleanedName = parsedName.effort
    ? parsedName.familyName
    : trailingDynamicParen && normalizePickerEffort(trailingDynamicParen[2]) === levelKey
      ? trailingDynamicParen[1]
      : trailingDynamicBracket && normalizePickerEffort(trailingDynamicBracket[2]) === levelKey
        ? trailingDynamicBracket[1]
        : trailingHyphen && trailingHyphen.effort === levelKey
          ? trailingHyphen.baseId
          : trailingSpace && normalizeEffortLevel(trailingSpace[2]) === levelKey
            ? trailingSpace[1]
            : model.name;
  const baseName = cleanedName.trim() || model.name;
  const idBase = parsedBracket.effort
    ? parsedBracket.modelId
    : useHyphen && parsedHyphen?.effort
      ? parsedHyphen.baseId
      : undefined;
  const baseKey = (idBase ?? baseName.toLowerCase()).trim() || model.modelId;
  return { baseKey, baseName, effort };
}

type CatalogEntry = Pick<AcpEntryDescriptor, "id" | "label" | "models" | "defaultModelId">;
const entryFamiliesCache = new WeakMap<
  CatalogEntry,
  { models: AcpEntryDescriptor["models"]; defaultModelId?: string; families: ModelFamily[] }
>();

export function groupEntryModelFamilies(entry: CatalogEntry): ModelFamily[] {
  const cached = entryFamiliesCache.get(entry);
  if (cached && cached.models === entry.models && cached.defaultModelId === entry.defaultModelId) return cached.families;
  // Pre-scan base IDs and hyphenated suffixes across ALL models (even when dirty catalogs also attach `efforts`).
  const baseModelIds = new Set<string>();
  const hyphenLevelsByBase = new Map<string, Set<string>>();
  for (const model of entry.models as CuratedModelDescriptor[]) {
    if (model.enabled === false) continue;
    const trimmedId = model.modelId.trim();
    const hm = splitHyphenEffortSuffix(trimmedId);
    if (hm?.effort) {
      const base = hm.baseId.trim();
      const lvl = hm.effort;
      if (!hyphenLevelsByBase.has(base)) hyphenLevelsByBase.set(base, new Set());
      hyphenLevelsByBase.get(base)!.add(lvl);
    } else if (!splitPickerModelEffort(trimmedId).effort) {
      baseModelIds.add(trimmedId);
    }
  }

  const byKey = new Map<string, ModelFamily>();
  let modelIdx = 0;
  for (const model of entry.models as CuratedModelDescriptor[]) {
    const currentIdx = modelIdx++;
    if (model.enabled === false) continue;
    const trimmedId = model.modelId.trim();
    const hm = splitHyphenEffortSuffix(trimmedId);
    const hmBase = hm?.baseId.trim() ?? "";
    const hmLvl = hm?.effort ?? "";
    const hasBracketPrebaked = Boolean(splitPickerModelEffort(trimmedId).effort);
    const hasSiblingHyphenVariants = Boolean(
      hm?.effort && ((hyphenLevelsByBase.get(hmBase)?.size ?? 0) >= 2 || baseModelIds.has(hmBase)),
    );
    const hasPrebakedSuffix = Boolean(model.variantEffort || hasBracketPrebaked || hasSiblingHyphenVariants);
    // First-class explicit efforts metadata (Lenny unified catalog, Claude CLI, ACP thought_level).
    // NEVER synthesize `model[effort]` strings (F-038); keep real modelId + orthogonal effort metadata!
    if (!hasPrebakedSuffix && model.efforts && model.efforts.length > 0) {
      const baseKey = model.familyId ?? model.modelId;
      const existing = byKey.get(baseKey);
      const rawFamilyName = model.familyName && model.familyName !== model.name ? model.familyName : undefined;
      const cleanedPriorityName =
        !rawFamilyName && model.efforts.length > 1
          ? model.name.replace(/\s+(?:none|minimal|low|medium|high|xhigh)\s+(priority)$/i, " $1")
          : (rawFamilyName ?? model.name);
      const resolvedBaseName =
        rawFamilyName ??
        (model.efforts.length > 1 && hm?.effort
          ? parseModelEffort({ ...model, name: cleanedPriorityName }, { allowHyphenSuffix: true }).baseName
          : cleanedPriorityName);
      const variants: ModelVariant[] = model.efforts.map((lvl, idx) => {
        const normLvl = normalizePickerEffort(lvl) ?? lvl.trim().toLowerCase();
        const literalExisting = existing?.variants.find(
          (v) => v.effort?.id === normLvl && !splitPickerModelEffort(v.modelId).effort,
        );
        if (literalExisting) return literalExisting;
        const defaultTarget = normalizePickerEffort(model.defaultEffort ?? model.efforts![0]);
        const isDefault =
          (entry.defaultModelId === model.modelId && normLvl === defaultTarget) ||
          (!entry.defaultModelId && normLvl === normalizePickerEffort(model.defaultEffort ?? ""));
        return {
          modelId: model.modelId,
          rawName: `${resolvedBaseName} (${lvl})`,
          effort: effortMetaFor(normLvl, 70 + idx),
          description: model.description,
          isDefault,
        };
      });
      if (existing) {
        for (const prev of existing.variants) {
          if (
            !variants.some(
              (v) => v.modelId === prev.modelId && v.effort?.id === prev.effort?.id,
            ) &&
            !variants.some((v) => prev.effort && v.effort?.id === prev.effort.id)
          ) {
            variants.push(prev);
          }
        }
      }
      variants.sort((a, b) => (a.effort?.rank ?? -1) - (b.effort?.rank ?? -1));
      byKey.set(baseKey, {
        key: `${entry.id}::${baseKey}`,
        entryId: entry.id,
        entryLabel: entryDisplayName(entry),
        baseName: resolvedBaseName,
        group: inferModelGroup(model, resolvedBaseName, entry.id, model.vendor),
        variants,
        hasDefault:
          Boolean(existing?.hasDefault) ||
          entry.defaultModelId === model.modelId ||
          variants.some((v) => v.isDefault),
        contextWindow: Math.max(model.contextWindow ?? 0, existing?.contextWindow ?? 0) || null,
      });
      continue;
    }

    const dirtyEffortOnSuffixed = Boolean(
      hm?.effort &&
        model.efforts?.length &&
        model.efforts.some((e) => normalizePickerEffort(e) === hmLvl) &&
        !/^(?:qwen|glm|minimax|yi|baichuan)/i.test(hmBase),
    );
    const allowHyphenSuffix = Boolean(
      hm?.effort &&
        ((hyphenLevelsByBase.get(hmBase)?.size ?? 0) >= 2 ||
          (baseModelIds.has(hmBase) && !/^(?:max|ultra)$/i.test(hmLvl)) ||
          Boolean(model.variantEffort) ||
          dirtyEffortOnSuffixed),
    );
    const explicitDistinctFamily = Boolean(
      model.familyId &&
        model.familyName &&
        (model.familyId !== model.modelId || Boolean(model.variantEffort && !allowHyphenSuffix)),
    );
    const parsed = explicitDistinctFamily
      ? {
          baseKey: model.familyId!,
          baseName: model.familyName!,
          effort: model.variantEffort ? effortMetaFor(model.variantEffort, 70 + currentIdx) : undefined,
        }
      : parseModelEffort(model, { allowHyphenSuffix, fallbackRank: 70 + currentIdx });
    const isDefault = model.modelId === entry.defaultModelId;
    const existing = byKey.get(parsed.baseKey);
    const variant: ModelVariant = {
      modelId: model.modelId,
      rawName: model.name,
      effort: parsed.effort,
      description: model.description,
      isDefault,
    };
    if (existing) {
      const synthIdx = variant.effort
        ? existing.variants.findIndex(
            (v) => v.effort?.id === variant.effort!.id && v.modelId === parsed.baseKey,
          )
        : -1;
      if (synthIdx >= 0) {
        existing.variants[synthIdx] = {
          ...variant,
          isDefault: variant.isDefault || existing.variants[synthIdx].isDefault,
        };
      } else if (
        !existing.variants.some(
          (v) => v.modelId === variant.modelId && v.effort?.id === variant.effort?.id,
        )
      ) {
        existing.variants.push(variant);
      }
      if (isDefault) existing.hasDefault = true;
      if (typeof model.contextWindow === "number" && model.contextWindow > (existing.contextWindow ?? 0)) {
        existing.contextWindow = model.contextWindow;
      }
    } else {
      byKey.set(parsed.baseKey, {
        key: `${entry.id}::${parsed.baseKey}`,
        entryId: entry.id,
        entryLabel: entryDisplayName(entry),
        baseName: parsed.baseName,
        group: inferModelGroup(model, parsed.baseName, entry.id, model.vendor),
        variants: [variant],
        hasDefault: isDefault,
        contextWindow: model.contextWindow ?? null,
      });
    }
  }
  for (const family of byKey.values()) {
    family.variants.sort((a, b) => (a.effort?.rank ?? -1) - (b.effort?.rank ?? -1));
  }
  const result = [...byKey.values()];
  entryFamiliesCache.set(entry, { models: entry.models, defaultModelId: entry.defaultModelId, families: result });
  return result;
}

export function pickPreferredVariant(
  family: ModelFamily,
  currentModelId?: string,
  currentEffort?: string,
): ModelVariant {
  const normEffort = normalizePickerEffort(currentEffort) ?? currentEffort?.toLowerCase();
  if (currentModelId) {
    if (normEffort) {
      const exactWithEffort = family.variants.find(
        (v) => v.modelId === currentModelId && v.effort?.id === normEffort,
      );
      if (exactWithEffort) return exactWithEffort;
    }
    const exactDefault = family.variants.find((v) => v.modelId === currentModelId && v.isDefault);
    if (exactDefault) return exactDefault;
    const exact = family.variants.find((v) => v.modelId === currentModelId);
    if (exact && family.variants.filter((v) => v.modelId === currentModelId).length <= 1) return exact;
  }
  return (
    family.variants.find((v) => v.isDefault) ??
    family.variants.find((v) => v.effort?.id === "high") ??
    family.variants.find((v) => v.effort?.id === "medium") ??
    family.variants[0]
  );
}

export function entryDisplayName(entry?: Pick<AcpEntryDescriptor, "id" | "label">): string {
  if (!entry) return "未选择";
  const canonical = normalizeBrandId(entry.id);
  if (canonical === "claude") return "Claude";
  if (canonical === "devin") return (!entry.label || /^devin$/i.test(entry.label.trim())) ? "Devin（官方 CLI）" : entry.label;
  if (canonical === "omp") return "OMP";
  if (canonical === "opencode") return entry.label?.trim() || "OpenCode";
  if (canonical === "hermes" || /^hermes[:-]/i.test(entry.id.trim())) return "Hermes（已下线）";
  return ["agy", "codex", "lenny"].includes(canonical) ? entryLabel(canonical) : (entry.label || entryLabel(entry.id));
}

export function entryShortLabel(entry: Pick<AcpEntryDescriptor, "id" | "label">): string {
  const canonical = normalizeBrandId(entry.id);
  if (canonical === "devin") return "Devin CLI";
  if (canonical === "claude") return "Claude";
  if (canonical === "cursor") return "Cursor";
  if (canonical === "factory") return "Factory";
  if (canonical === "omp") return "OMP";
  if (canonical === "opencode") return "OpenCode";
  if (canonical === "hermes" || /^hermes[:-]/i.test(entry.id.trim())) return "Hermes";
  return ["agy", "codex", "lenny"].includes(canonical) ? entryLabel(canonical) : (entry.label || entry.id).slice(0, 8);
}

/** A session can echo the provider's family ID while the catalog lists separate effort variants. */
export function catalogSelection(entry: AcpEntryDescriptor | undefined, modelId: string, effort?: string) {
  if (!entry || !modelId) return;
  const exact = entry.models.find(m => m.modelId === modelId);
  if (exact) return exact;
  const family = entry.models.filter(m => m.familyId === modelId);
  const level = normalizePickerEffort(effort);
  if (level) return family.find(m => normalizePickerEffort(m.variantEffort) === level);
  return family.length === 1 ? family[0] : family.find(m => m.modelId === entry.defaultModelId);
}

export function resolveTriggerModelDisplay(
  entry: AcpEntryDescriptor | undefined,
  selectedModelId: string,
  selectedEffort?: string,
): { name: string; fullName?: string; effort?: string; unavailable?: boolean; model?: AcpModelDescriptor } {
  if (!entry) return { name: "选择模型", unavailable: true };
  if (entry.managedCatalog && !entry.models.length) {
    return { name: "暂无可用模型", unavailable: true };
  }
  // Never falsely show models[0] when neither user selection nor authoritative defaultModelId exists (A-04).
  const effectiveRaw = selectedModelId || entry.defaultModelId || "";
  if (!effectiveRaw) {
    const requested = normalizePickerEffort(selectedEffort);
    return {
      name: `${entryDisplayName(entry)} 默认`,
      ...(requested ? { effort: effortMetaFor(requested).label } : {}),
    };
  }
  const splitEffective = splitPickerModelEffort(effectiveRaw);
  const effectiveId = splitEffective.modelId || effectiveRaw;
  const requestedEffort = normalizePickerEffort(selectedEffort ?? splitEffective.effort);

  const exact = catalogSelection(entry, effectiveRaw, requestedEffort) ?? catalogSelection(entry, effectiveId, requestedEffort);
  if (exact) {
    if ((exact as CuratedModelDescriptor).enabled === false) {
      return {
        ...triggerNameFields(exact.familyName ?? exact.name),
        ...(requestedEffort ? { effort: effortMetaFor(requestedEffort).label } : {}),
        model: exact,
        unavailable: true,
      };
    }
    const prebakedBase = Boolean(
      exact.variantEffort ||
        splitPickerModelEffort(exact.modelId).effort ||
        (!exact.efforts?.length && hasPrebakedEffortModelId(exact.modelId)),
    );
    if (splitEffective.effort && exact.modelId === splitEffective.modelId) {
      const effortUnsupported = Boolean(
        prebakedBase ||
          ((entry.managedCatalog || entry.probeSucceeded === true) &&
            (!exact.efforts?.length || !exact.efforts.some((e) => normalizePickerEffort(e) === splitEffective.effort))),
      );
      if (effortUnsupported) {
        return {
          ...triggerNameFields(exact.familyName ?? exact.name),
          effort: effortMetaFor(splitEffective.effort).label,
          model: exact,
          unavailable: true,
        };
      }
    }
    const families = groupEntryModelFamilies(entry);
    const matchedFamily = families.find(
      (f) => f.variants.some((v) => v.modelId === exact.modelId) || f.key === `${entry.id}::${exact.familyId ?? exact.modelId}`,
    );
    const matchedVar =
      matchedFamily?.variants.find(
        (v) => v.modelId === exact.modelId && (!requestedEffort || v.effort?.id === requestedEffort),
      ) ?? matchedFamily?.variants.find((v) => v.modelId === exact.modelId);
    const explicitEffortLabel = requestedEffort
      ? matchedVar?.effort?.id === requestedEffort
        ? matchedVar.effort.label
        : exact.efforts?.length
          ? exact.efforts.some((e) => normalizePickerEffort(e) === requestedEffort)
            ? effortMetaFor(requestedEffort).label
            : undefined
          : !prebakedBase
            ? effortMetaFor(requestedEffort).label
            : undefined
      : undefined;
    if (matchedFamily) {
      return {
        ...triggerNameFields(matchedFamily.baseName),
        effort:
          explicitEffortLabel ??
          matchedVar?.effort?.label ??
          (exact.defaultEffort ? effortMetaFor(exact.defaultEffort).label : undefined),
        model: exact,
      };
    }
    const parsed = parseModelEffort(exact);
    return {
      ...triggerNameFields(exact.familyName ?? parsed.baseName),
      effort: explicitEffortLabel ?? parsed.effort?.label,
      model: exact,
    };
  }
  if (selectedModelId) {
    const names = new Set(entry.models.filter(m => m.familyId === effectiveId).map(m => m.familyName).filter(Boolean));
    const familyName = names.size === 1 ? [...names][0] : undefined;
    const authoritative = Boolean(entry.managedCatalog || entry.probeSucceeded === true || entry.probeSucceeded === false);
    return {
      ...triggerNameFields(familyName ?? selectedModelId),
      ...(requestedEffort ? { effort: effortMetaFor(requestedEffort).label } : {}),
      ...(authoritative ? { unavailable: true } : {}),
    };
  }
  return { name: `${entryDisplayName(entry)} 默认` };
}
