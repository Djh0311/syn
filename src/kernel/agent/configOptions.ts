import factoryDefaultAdapter from "./adapters/factoryDefaultAdapter";
import { PureLaborSession } from "./pureLaborSession";
import {
  AcpConfigOption,
  AcpModelDescriptor,
  AgentModeInfo,
  AgentPlanEntry,
  AgentSlashCommand,
  buildErrorEnvelope,
  generateSafeCorrelationId,
  sanitizeErrorText,
  type AcpConfigChoice,
  type AcpConfigGroup,
  type ErrorEnvelope,
  type PermissionMode,
  type ThreadRuntimeInfo,
} from "../../shared/protocol";
import {
  findPermissionConfigOption,
  flattenPermissionOptionChoices,
  isFullPermissionValue,
  translateSynPermissionToAgentValue,
} from "../../shared/permissionTranslation";
import { checkSecrets, redactImageData, redactSecrets, redactValue } from "../../shared/redaction";
import { hasPrebakedEffortModelId, isSameBaseModelId, sanitizeDoubleEffortModelId, splitHyphenEffortSuffix, splitLegacyModelEffort, stripModelEffortSuffix } from "../../shared/modelIdentity";
import { ClaudeCliRunner, splitModelEffort } from "../claudeAdapter";
import { buildThreadGuardOptions } from "./sensitiveReferenceGuard";
import { inspectEntryModelEnablement, isPureLaborCatalogModel } from "../gateway/modelEnablementGuard";
import type { Entry } from "../acpEntries";
import type { RpcData } from "../acpRpc";
import { httpError, now } from "../db";
import { turnPrice } from "../usage/turnLedger";
import { invalidateContextUsage } from "./contextUsageState";
import type { EngineHost, Session, Turn } from "./types";

// Display-only sanitization for ACP configOptions shown in thread runtime UI.
function safeConfigDisplayText(value: string): string {
  return redactSecrets(redactImageData(value));
}

function safeConfigWireValue(raw: string): { value: string; lossless: boolean } {
  const noImages = redactImageData(raw);
  const secretOk = checkSecrets(noImages).ok;
  return {
    value: secretOk ? noImages : redactSecrets(noImages),
    lossless: noImages === raw && secretOk,
  };
}

function extractChoiceSupportsImages(raw: RpcData): boolean | undefined {
  const meta =
    raw?._meta && typeof raw._meta === "object" && !Array.isArray(raw._meta)
      ? raw._meta
      : raw?.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)
        ? raw.meta
        : undefined;
  if (typeof meta?.["cognition.ai/supportsImages"] === "boolean") return meta["cognition.ai/supportsImages"];
  if (typeof meta?.supportsImages === "boolean") return meta.supportsImages;
  if (typeof raw?.supportsImages === "boolean") return raw.supportsImages;
  return undefined;
}

function normalizeConfigChoice(raw: unknown): { choice: AcpConfigChoice; lossless: boolean } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as RpcData;
  if (typeof c.value !== "string" || !c.value) return null;
  const wire = safeConfigWireValue(c.value);
  const value = wire.value;
  if (!value) return null;
  const name = typeof c.name === "string" && c.name.trim() ? safeConfigDisplayText(c.name) : value;
  const description =
    typeof c.description === "string" && c.description.trim() ? safeConfigDisplayText(c.description) : undefined;
  const group = typeof c.group === "string" && c.group ? safeConfigDisplayText(c.group) : undefined;
  const supportsImages = extractChoiceSupportsImages(c);
  return {
    choice: {
      value,
      name,
      ...(description ? { description } : {}),
      ...(group ? { group } : {}),
      ...(supportsImages !== undefined ? { meta: { supportsImages } } : {}),
    },
    lossless: wire.lossless,
  };
}

type NormalizedSingleConfigOption = {
  option: AcpConfigOption;
  truncated: boolean;
  notes: string[];
};

function normalizeSingleConfigOption(raw: unknown): NormalizedSingleConfigOption | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as RpcData;
  if (typeof o.id !== "string" || !o.id) return null;
  const idWire = safeConfigWireValue(o.id);
  const id = idWire.value;
  if (!id) return null;
  let losslessWire = idWire.lossless;
  const explicitType = typeof o.type === "string" && o.type.trim() ? safeConfigDisplayText(o.type).trim() : undefined;
  const type = explicitType ?? (typeof o.currentValue === "string" && Array.isArray(o.options) ? "select" : "unknown");
  const name = typeof o.name === "string" && o.name.trim() ? safeConfigDisplayText(o.name) : id;
  const description =
    typeof o.description === "string" && o.description.trim() ? safeConfigDisplayText(o.description) : undefined;
  const category =
    typeof o.category === "string" && o.category.trim() ? safeConfigDisplayText(o.category).trim() : undefined;
  const common = {
    id,
    type,
    name,
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
  };
  const explicitlyReadOnly = o.readOnly === true || o.disabled === true || o.interactive === false;
  const notes: string[] = [];
  let truncated = false;
  let normalizedSelect:
    | { currentValue: string; options: Array<AcpConfigChoice | AcpConfigGroup> }
    | undefined;
  const MAX_SELECT_OPTIONS = 2000;
  if (type === "select" && typeof o.currentValue === "string" && o.currentValue && Array.isArray(o.options)) {
    const parsedItems: Array<AcpConfigChoice | AcpConfigGroup> = [];
    let choiceCount = 0;
    if (o.options.length > MAX_SELECT_OPTIONS) {
      truncated = true;
      notes.push(`配置项 ${id} 的选项超过 ${MAX_SELECT_OPTIONS} 个，目录不完整`);
    }
    for (const item of o.options.slice(0, MAX_SELECT_OPTIONS) as RpcData[]) {
      if (item && typeof item === "object" && !Array.isArray(item) && Array.isArray(item.options)) {
        const rawGroup =
          typeof item.group === "string" && item.group
            ? item.group
            : typeof item.name === "string" && item.name.trim()
              ? item.name
              : "";
        const groupId = rawGroup ? safeConfigDisplayText(rawGroup) : "";
        if (!groupId) continue;
        const groupName =
          typeof item.name === "string" && item.name.trim() ? safeConfigDisplayText(item.name) : groupId;
        if (item.options.length > MAX_SELECT_OPTIONS) {
          truncated = true;
          notes.push(`配置项 ${id} 的分组 ${groupId} 选项超过 ${MAX_SELECT_OPTIONS} 个，目录不完整`);
        }
        const groupChoices: AcpConfigChoice[] = [];
        for (const sub of item.options.slice(0, MAX_SELECT_OPTIONS)) {
          const normalized = normalizeConfigChoice(sub);
          if (!normalized) {
            truncated = true;
            notes.push(`配置项 ${id} 含无法无损识别的选项，目录不完整`);
            continue;
          }
          losslessWire &&= normalized.lossless;
          groupChoices.push(normalized.choice);
        }
        if (groupChoices.length) {
          parsedItems.push({ group: groupId, name: groupName, options: groupChoices });
          choiceCount += groupChoices.length;
        }
      } else {
        const normalized = normalizeConfigChoice(item);
        if (!normalized) {
          truncated = true;
          notes.push(`配置项 ${id} 含无法无损识别的选项，目录不完整`);
          continue;
        }
        losslessWire &&= normalized.lossless;
        parsedItems.push(normalized.choice);
        choiceCount += 1;
      }
    }
    const currentWire = safeConfigWireValue(o.currentValue);
    const currentValue = currentWire.value;
    losslessWire &&= currentWire.lossless;
    if (currentValue && choiceCount > 0) normalizedSelect = { currentValue, options: parsedItems };
  }
  if (!explicitlyReadOnly && normalizedSelect && losslessWire) {
    const candidate = {
      ...common,
      type: "select" as const,
      interactive: true as const,
      currentValue: normalizedSelect.currentValue,
      options: normalizedSelect.options,
    };
    const parsed = AcpConfigOption.safeParse(candidate);
    if (parsed.success) return { option: parsed.data, truncated, notes };
  }
  const cleanJson = (v: unknown): unknown => redactValue(JSON.parse(JSON.stringify(v ?? null)));
  if (!explicitType) notes.push(`配置项 ${id} 未声明类型，已按只读展示`);
  if (!losslessWire) notes.push(`配置项 ${id} 的线协议标识无法无损公开，已禁止改写`);
  const readOnlyReason =
    typeof o.readOnlyReason === "string" && o.readOnlyReason.trim()
      ? safeConfigDisplayText(o.readOnlyReason).trim()
      : !losslessWire
        ? "non_lossless_wire_identity"
        : explicitlyReadOnly
          ? "agent_read_only"
          : !explicitType
            ? "unknown_type"
            : type !== "select"
              ? `unsupported_type:${type}`
              : !Array.isArray(o.options) || o.options.length === 0
                ? "empty_options"
                : "invalid_select_state";
  if (Array.isArray(o.options) && o.options.length > 200 && !normalizedSelect) {
    truncated = true;
    notes.push(`配置项 ${id} 的只读选项超过 200 个，目录不完整`);
  }
  const readonlyOptions = normalizedSelect?.options ?? (Array.isArray(o.options) ? o.options.slice(0, 200).map(cleanJson) : undefined);
  const roCandidate = {
    ...common,
    interactive: false as const,
    ...(o.currentValue !== undefined ? { currentValue: cleanJson(o.currentValue) } : {}),
    ...(readonlyOptions ? { options: readonlyOptions } : {}),
    readOnlyReason,
  };
  const parsedRo = AcpConfigOption.safeParse(roCandidate);
  return parsedRo.success ? { option: parsedRo.data, truncated: truncated || !losslessWire || !explicitType, notes } : null;
}

export type NormalizedConfigOptions = {
  options: AcpConfigOption[];
  complete: boolean;
  note?: string;
};

export function normalizeConfigOptionsDetailed(rawList: unknown, _secrets?: unknown): NormalizedConfigOptions {
  if (!Array.isArray(rawList)) return { options: [], complete: true };
  const out: AcpConfigOption[] = [];
  const seen = new Set<string>();
  const notes: string[] = [];
  if (rawList.length > 100) notes.push(`configOptions 超过 100 项，仅显示前 100 项`);
  for (const raw of rawList.slice(0, 100)) {
    const normalized = normalizeSingleConfigOption(raw);
    if (!normalized) {
      notes.push("存在无法识别的 configOption，目录不完整");
      continue;
    }
    notes.push(...normalized.notes);
    if (seen.has(normalized.option.id)) {
      notes.push(`configOption「${normalized.option.id}」重复，已保留首项并标记目录不完整`);
      continue;
    }
    seen.add(normalized.option.id);
    out.push(normalized.option);
  }
  const uniqueNotes = [...new Set(notes)];
  return {
    options: out,
    complete: uniqueNotes.length === 0,
    ...(uniqueNotes.length ? { note: uniqueNotes.slice(0, 4).join("；") } : {}),
  };
}

export function normalizeConfigOptions(rawList: unknown, _secrets?: unknown): AcpConfigOption[] {
  return normalizeConfigOptionsDetailed(rawList).options;
}

export function flattenOptionChoices(opt?: AcpConfigOption): AcpConfigChoice[] {
  if (!opt || !opt.interactive) return [];
  const out: AcpConfigChoice[] = [];
  for (const item of opt.options) {
    if ("options" in item) {
      for (const sub of item.options) {
        out.push(sub.group ? sub : { ...sub, group: item.name });
      }
    } else {
      out.push(item);
    }
  }
  return out;
}

export function mergeConfigOptionUpdateDetailed(
  current: AcpConfigOption[] | undefined,
  updatePayload: RpcData,
  _secrets?: unknown,
): (NormalizedConfigOptions & { completenessKnown: boolean }) | undefined {
  if (Array.isArray(updatePayload?.configOptions)) {
    return { ...normalizeConfigOptionsDetailed(updatePayload.configOptions), completenessKnown: true };
  }
  const singleRaw =
    updatePayload?.configOption && typeof updatePayload.configOption === "object"
      ? updatePayload.configOption
      : typeof updatePayload?.id === "string"
        ? updatePayload
        : undefined;
  if (!singleRaw) return undefined;
  const targetId = typeof singleRaw.id === "string" ? safeConfigDisplayText(singleRaw.id) : "";
  if (!targetId) return undefined;
  if (singleRaw.removed === true) {
    return { options: (current ?? []).filter((o) => o.id !== targetId), complete: true, completenessKnown: false };
  }
  const normalized = normalizeSingleConfigOption(singleRaw);
  if (!normalized) return undefined;
  const list = [...(current ?? [])];
  const idx = list.findIndex((o) => o.id === normalized.option.id);
  if (idx >= 0) list[idx] = normalized.option;
  else list.push(normalized.option);
  const truncated = list.length > 100 || normalized.truncated;
  return {
    options: list.slice(0, 100),
    complete: !truncated,
    ...(truncated
      ? { note: [...new Set(normalized.notes.concat(list.length > 100 ? ["configOptions 超过 100 项，目录不完整"] : []))].slice(0, 4).join("；") }
      : {}),
    completenessKnown: truncated,
  };
}

export function mergeConfigOptionUpdate(
  current: AcpConfigOption[] | undefined,
  updatePayload: RpcData,
  _secrets?: unknown,
): AcpConfigOption[] | undefined {
  return mergeConfigOptionUpdateDetailed(current, updatePayload)?.options ?? current;
}

export function findNormalizedModelOption(configOptions?: AcpConfigOption[]) {
  return configOptions?.find(
    (o): o is Extract<AcpConfigOption, { interactive: true }> =>
      o.interactive && (o.category === "model" || o.id === "model"),
  );
}

export function findNormalizedEffortOption(configOptions?: AcpConfigOption[]) {
  return configOptions?.find(
    (o): o is Extract<AcpConfigOption, { interactive: true }> =>
      o.interactive &&
      (o.category === "thought_level" ||
        o.category === "reasoning_effort" ||
        o.id === "reasoning_effort" ||
        o.id === "thought_level" ||
        o.id === "effort"),
  );
}

function modeInfoFromConfigOptions(configOptions?: AcpConfigOption[]) {
  const modeOpt = configOptions?.find(
    (o): o is Extract<AcpConfigOption, { interactive: true }> =>
      o.interactive && (o.category === "mode" || o.id === "mode"),
  );
  if (!modeOpt) return undefined;
  const choices = flattenOptionChoices(modeOpt);
  const parsed = AgentModeInfo.safeParse({
    currentModeId: modeOpt.currentValue,
    currentModeName: choices.find((c) => c.value === modeOpt.currentValue)?.name,
    availableModes: choices.map((c) => ({
      id: c.value,
      name: c.name || c.value,
      ...(c.description ? { description: c.description } : {}),
    })),
  });
  return parsed.success ? parsed.data : undefined;
}

export function hasAcpPrebakedEffortModelId(modelId: string): boolean {
  return hasPrebakedEffortModelId(modelId);
}

export function sanitizeAcpModelId(modelId: string, trustedBaseIds: ReadonlySet<string> = new Set()): string {
  return sanitizeDoubleEffortModelId(modelId, trustedBaseIds);
}

export function legacySetModelFallback(modelId: string, knownIds: ReadonlySet<string> = new Set()): string {
  const clean = sanitizeAcpModelId(modelId);
  const split = splitModelEffort(clean);
  if (!split.effort || !split.model) return clean;
  if (knownIds.has(clean)) return clean;
  const hyphen = `${split.model}-${split.effort}`;
  if (knownIds.has(hyphen)) return hyphen;
  if (knownIds.has(split.model)) return split.model;
  return clean;
}

function acpModelFamilyKey(modelId: string): string {
  return stripModelEffortSuffix(sanitizeAcpModelId(modelId)).modelId.toLowerCase();
}

export function projectModelsFromConfigOptions(
  configOptions?: AcpConfigOption[],
  legacyModels?: RpcData,
): { models?: AcpModelDescriptor[]; defaultModelId?: string } {
  const modelOpt = findNormalizedModelOption(configOptions);
  const effortOpt = findNormalizedEffortOption(configOptions);
  const effortValues = effortOpt ? flattenOptionChoices(effortOpt).map((c) => c.value) : [];
  const defaultEffort = effortOpt?.currentValue;
  const optionModels: RpcData[] = modelOpt
    ? flattenOptionChoices(modelOpt).map((c) => ({
        modelId: c.value,
        name: c.name || c.value,
        ...(c.description ? { description: c.description } : {}),
        ...(c.group ? { group: c.group } : {}),
        ...(c.meta?.supportsImages !== undefined ? { supportsImages: c.meta.supportsImages } : {}),
      }))
    : [];
  const legacyRows: RpcData[] = Array.isArray(legacyModels?.availableModels) ? legacyModels.availableModels : [];
  if (legacyRows.some(row => row?._meta?.factory)) {
    const parsed = factoryDefaultAdapter.parseCatalogAndEfforts({ configOptions }, legacyModels);
    return { models: AcpModelDescriptor.array().parse(parsed.models), defaultModelId: parsed.defaultModelId };
  }
  // ACP CLI builds can expose the same family both as a legacy pre-baked list
  // and as config choices. Keep one canonical row per family, preferring the
  // legacy row because that is the exact wire identity the backend advertises.
  const trustedLegacyIds = new Set(legacyRows.map((row) => typeof row?.modelId === "string" ? row.modelId.trim() : "").filter(Boolean));
  const uniqueRows: RpcData[] = [];
  const exactIds = new Set<string>();
  for (const row of [...legacyRows, ...optionModels]) {
    if (!row || typeof row.modelId !== "string" || !row.modelId.trim()) continue;
    const cleanId = sanitizeAcpModelId(row.modelId, trustedLegacyIds);
    if (exactIds.has(cleanId)) continue;
    exactIds.add(cleanId);
    uniqueRows.push({ ...row, modelId: cleanId });
  }
  const preserveBaseWithEffortOption = legacyRows.length === 0 && Boolean(effortOpt);
  const variantFamilies = new Set(
    uniqueRows.filter((row) => hasAcpPrebakedEffortModelId(String(row.modelId))).map((row) => acpModelFamilyKey(String(row.modelId))),
  );
  // Drop a bare family row when the backend also advertises concrete pre-baked
  // variants for that family; retaining both would render the same family twice.
  const merged = preserveBaseWithEffortOption
    ? uniqueRows
    : uniqueRows.filter((row) => {
        const id = String(row.modelId);
        return hasAcpPrebakedEffortModelId(id) || !variantFamilies.has(acpModelFamilyKey(id));
      });
  const defaultModelId =
    typeof legacyModels?.currentModelId === "string" && legacyModels.currentModelId
      ? sanitizeAcpModelId(legacyModels.currentModelId, trustedLegacyIds)
      : modelOpt?.currentValue
        ? sanitizeAcpModelId(modelOpt.currentValue, trustedLegacyIds)
        : undefined;
  const hyphenBaseCounts = new Map<string, number>();
  const bareIdsLower = new Set<string>();
  for (const row of merged) {
    const mid = String(row.modelId).trim();
    const rowBracket = splitLegacyModelEffort(mid);
    if (rowBracket.effort) continue;
    const rowHyphen = splitHyphenEffortSuffix(mid);
    if (rowHyphen?.baseId) {
      const baseKey = rowHyphen.baseId.trim().toLowerCase();
      hyphenBaseCounts.set(baseKey, (hyphenBaseCounts.get(baseKey) ?? 0) + 1);
    } else {
      bareIdsLower.add(mid.toLowerCase());
    }
  }
  const models = merged.map((m: RpcData) => {
    const cleaned: RpcData = { ...m };
    for (const key of [
      "description",
      "group",
      "vendor",
      "familyId",
      "familyName",
      "variantEffort",
      "defaultEffort",
      "snapshotVersion",
      "capabilitySource",
    ]) {
      const val = cleaned[key];
      if (val === null || val === undefined || (typeof val === "string" && !val.trim())) {
        delete cleaned[key];
      }
    }
    if (cleaned.efforts === null) delete cleaned.efforts;
    if (cleaned.supportsImages === null) delete cleaned.supportsImages;
    const modelId = typeof cleaned.modelId === "string" ? cleaned.modelId.trim() : "";
    const bracket = splitLegacyModelEffort(modelId);
    const hyphen = !bracket.effort ? splitHyphenEffortSuffix(modelId) : null;
    const hyphenBaseKey = hyphen?.baseId.trim().toLowerCase();
    const hasEffortSiblings = Boolean(
      hyphenBaseKey &&
        ((hyphenBaseCounts.get(hyphenBaseKey) ?? 0) >= 2 || bareIdsLower.has(hyphenBaseKey)),
    );
    const isStandaloneWithEffortOpt = Boolean(
      preserveBaseWithEffortOption && !bracket.effort && !cleaned.variantEffort && !hasEffortSiblings,
    );
    const variant = isStandaloneWithEffortOpt ? undefined : (cleaned.variantEffort ?? bracket.effort ?? hyphen?.effort);
    const prebaked = isStandaloneWithEffortOpt
      ? false
      : Boolean(cleaned.variantEffort || variant || hasAcpPrebakedEffortModelId(modelId));
    const isActiveProbedModel = Boolean(defaultModelId && modelId === defaultModelId);
    const attachObservedEfforts = Boolean(isActiveProbedModel && !prebaked && effortValues.length && !cleaned.efforts?.length);
    const modelVerified = Boolean(isActiveProbedModel && (modelOpt || legacyRows.length));
    const inferredDefaultEffort =
      attachObservedEfforts
        ? defaultEffort
        : isStandaloneWithEffortOpt && !cleaned.defaultEffort && hyphen?.effort && !/^fusion-/i.test(modelId)
          ? hyphen.effort
          : undefined;
    return {
      ...cleaned,
      modelId,
      ...(variant && !cleaned.variantEffort ? { variantEffort: String(variant).toLowerCase() } : {}),
      ...(variant && !cleaned.familyId ? { familyId: (bracket.effort ? bracket.modelId : (hyphen?.baseId ?? modelId)).trim() } : {}),
      ...(attachObservedEfforts
        ? { efforts: effortValues, ...(defaultEffort ? { defaultEffort } : {}) }
        : inferredDefaultEffort
          ? { defaultEffort: inferredDefaultEffort }
          : {}),
      ...(modelVerified ? { capabilitySource: "session_verified" as const } : {}),
    };
  });
  const parsedModels = legacyRows.length || modelOpt ? AcpModelDescriptor.array().parse(models) : undefined;
  return { models: parsedModels, defaultModelId };
}

function findAnyModelOption(configOptions?: AcpConfigOption[]) {
  return configOptions?.find((o) => o.category === "model" || o.id === "model");
}
function findAnyEffortOption(configOptions?: AcpConfigOption[]) {
  return configOptions?.find(
    (o) =>
      o.category === "thought_level" ||
      o.category === "reasoning_effort" ||
      o.id === "reasoning_effort" ||
      o.id === "thought_level" ||
      o.id === "effort",
  );
}
function findAnyModeOption(configOptions?: AcpConfigOption[]) {
  return configOptions?.find((o) => o.category === "mode" || o.id === "mode");
}

function syncSessionConfigOptions(s: Session, configOptions?: AcpConfigOption[]) {
  if (!configOptions) return;
  s.configOptions = configOptions;
  const rawModel = findAnyModelOption(configOptions);
  const mc = findNormalizedModelOption(configOptions);
  if (mc) {
    s.modelConfigId = mc.id;
    delete s.modelConfigReadOnlyReason;
    s.model = mc.currentValue;
    const choices = flattenOptionChoices(mc);
    s.modelOptions = choices.length ? new Set(choices.map((c) => c.value)) : undefined;
    const activeChoice = choices.find((c) => c.value === mc.currentValue);
    if (activeChoice?.meta?.supportsImages !== undefined) {
      s.supportsImages = activeChoice.meta.supportsImages;
    } else if (s.promptSupportsImages !== undefined) {
      s.supportsImages = s.promptSupportsImages;
    }
  } else {
    delete s.modelOptions;
    if (rawModel) {
      s.modelConfigId = rawModel.id;
      s.modelConfigReadOnlyReason = "readOnlyReason" in rawModel ? rawModel.readOnlyReason : "invalid_select_state";
      if (typeof rawModel.currentValue === "string" && rawModel.currentValue) s.model = rawModel.currentValue;
      else delete s.model;
    } else {
      delete s.modelConfigId;
      delete s.modelConfigReadOnlyReason;
      if (s.legacyModel) s.model = s.legacyModel;
      else delete s.model;
    }
    if (s.promptSupportsImages !== undefined) s.supportsImages = s.promptSupportsImages;
    else delete s.supportsImages;
  }
  const rawEffort = findAnyEffortOption(configOptions);
  const ec = findNormalizedEffortOption(configOptions);
  if (ec) {
    s.effortConfigId = ec.id;
    delete s.effortConfigReadOnlyReason;
    s.effort = ec.currentValue;
    // Some ACP peers offer a legacy list of concrete model variants and a separate effort control.
    // Only select a sibling the same session actually advertised, never synthesize a model ID.
    if (!rawModel && s.legacyModel && s.advertisedModels?.has(s.legacyModel)) {
      const current = stripModelEffortSuffix(s.legacyModel);
      if (current.effort && current.effort !== s.effort.toLowerCase()) {
        const variant = [...s.advertisedModels].find(id => {
          const other = stripModelEffortSuffix(id);
          return other.modelId === current.modelId && other.syntax === current.syntax && other.effort === ec.currentValue.toLowerCase();
        });
        const target = variant ?? (s.advertisedModels.has(current.modelId) ? current.modelId : undefined);
        if (target) s.model = s.legacyModel = target;
      }
    }
    const choices = flattenOptionChoices(ec);
    s.effortOptions = choices.length ? new Set(choices.map((c) => c.value)) : undefined;
  } else {
    if (rawEffort) {
      s.effortConfigId = rawEffort.id;
      s.effortConfigReadOnlyReason = "readOnlyReason" in rawEffort ? rawEffort.readOnlyReason : "invalid_select_state";
    } else {
      delete s.effortConfigId;
      delete s.effortConfigReadOnlyReason;
    }
    delete s.effort;
    delete s.effortOptions;
  }
}

function configOptionWriteBlocked(_kind: "model" | "effort", reason: string, code: string, status = 422) {
  return Object.assign(Error(reason), {
    code,
    statusHint: status,
    source: "local",
    stage: "preflight",
  });
}

export function assertConfigWriteAllowed(s: Session, kind: "model" | "effort", value: string, enforceChoice = true) {
  if (!Array.isArray(s.configOptions)) return;
  const any = kind === "model" ? findAnyModelOption(s.configOptions) : findAnyEffortOption(s.configOptions);
  const label = kind === "model" ? "模型" : "思考档位";
  if (!any) {
    // Per ACP spec, model changes legitimately add/remove dependent options such as thought_level.
    return;
  }
  if (!any.interactive || any.type !== "select") {
    throw configOptionWriteBlocked(kind, `智能体已将${label}配置项标记为只读（${any.readOnlyReason}），已拦截写入`, "readonly_config_option", 400);
  }
  const allowed = new Set(flattenOptionChoices(any).map((c) => c.value));
  if (enforceChoice && !allowed.has(value)) {
    throw configOptionWriteBlocked(kind, `智能体当前${label}清单不包含「${value}」，已拦截写入`, "invalid_config_option_value", 400);
  }
}

export function applyConfigCatalogCompleteness(
  s: Session,
  merged: { complete: boolean; note?: string; completenessKnown?: boolean },
) {
  if (merged.completenessKnown === false) return;
  s.configCatalogComplete = merged.complete;
  if (merged.note) s.configCatalogNote = merged.note;
  else delete s.configCatalogNote;
}

export function commitSessionConfigOptions(
  host: EngineHost,
  id: string,
  s: Session,
  _entry: Entry | undefined,
  nextOptions: AcpConfigOption[],
): ThreadRuntimeInfo {
  syncSessionConfigOptions(s, nextOptions);
  const mode = modeInfoFromConfigOptions(nextOptions);
  const patch: ThreadRuntimeInfo = {
    configOptions: nextOptions,
    ...(mode ? { mode } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.cliVersion ? { cliVersion: s.cliVersion } : {}),
    ...(s.configCatalogComplete !== undefined ? { configCatalogComplete: s.configCatalogComplete } : {}),
    ...(s.configCatalogNote ? { configCatalogNote: s.configCatalogNote } : {}),
  };
  const clearKeys: (keyof ThreadRuntimeInfo)[] = ["configOptions", "model", "configCatalogComplete", "configCatalogNote"];
  if (mode || findAnyModeOption(nextOptions)) clearKeys.push("mode");
  const runtime = host.meta.runtime(id, patch, clearKeys);
  host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
  return runtime;
}

function configOptionClientError(
  host: EngineHost,
  id: string,
  status: number,
  code: string,
  message: string,
  configId: string,
): Error {
  const runtime = host.meta.read().threads[id]?.runtime;
  const errorEnvelope = buildErrorEnvelope({
    code,
    message,
    status,
    source: "local",
    method: "session/set_config_option",
    configId,
    callId: generateSafeCorrelationId("call"),
  });
  return Object.assign(httpError(status, message), {
    code,
    reason: message,
    errorEnvelope,
    ...(runtime ? { runtime } : {}),
  });
}

export type ResolveFailureEnvelopeFn = (
  id: string,
  error: unknown,
  opts?: { turn?: Turn; statusHint?: number; loading?: boolean },
) => ErrorEnvelope;

export async function setConfigOption(
  host: EngineHost,
  id: string,
  configId: string,
  value: string,
  resolveFailureEnvelope: ResolveFailureEnvelopeFn,
) {
  if (host.isDisposed()) throw httpError(503, "Kernel shutting down");
  const thread = host.db.thread(id);
  if (thread.archived) throw httpError(409, "对话已归档，不能修改配置项");
  if (host.busy(id)) throw httpError(409, "对话运行中，请等本轮结束后再修改配置项");

  let s = host.sessions.get(id);
  const persistedRuntime = host.meta.read().threads[id]?.runtime;
  const preKnown = s?.configOptions ?? persistedRuntime?.configOptions;
  const preTarget = preKnown?.find((o) => o.id === configId);
  if (preTarget && (!preTarget.interactive || preTarget.type !== "select")) {
    throw configOptionClientError(
      host,
      id,
      400,
      "readonly_config_option",
      `配置项「${preTarget.name}」为只读（${preTarget.readOnlyReason}），不支持修改`,
      configId,
    );
  }

  const entry = host.lookup(thread.entryId);
  if (entry.transport === "claude-cli") {
    throw configOptionClientError(
      host,
      id,
      400,
      "unsupported_entry",
      "当前入口不支持通用 ACP configOptions 会话内设置",
      configId,
    );
  }

  if (!s?.sid) {
    await host.launch(thread, entry, undefined, false);
    s = host.sessions.get(id);
    if (!s?.sid) {
      const latest = host.db.thread(id);
      const msg = latest.loadErrorMessage || latest.errorMessage || "智能体会话尚未就绪";
      const captured = host.failureEnvelopes.get(id);
      const runtime = host.meta.read().threads[id]?.runtime;
      if (captured) {
        throw Object.assign(httpError(502, captured.redactedText || msg), {
          code: String(captured.code ?? "session_unavailable"),
          reason: captured.redactedText || msg,
          errorEnvelope: captured,
          ...(runtime ? { runtime } : {}),
        });
      }
      const errorEnvelope = resolveFailureEnvelope(id, Object.assign(Error(msg), { code: "session_unavailable", source: "local" }));
      throw Object.assign(httpError(502, msg), {
        code: "session_unavailable",
        reason: msg,
        errorEnvelope,
        ...(runtime ? { runtime } : {}),
      });
    }
  }

  if (host.busy(id) || s.closing) throw httpError(409, "对话运行中，请等本轮结束后再修改配置项");
  if (!s.configOptions?.length) {
    throw configOptionClientError(
      host,
      id,
      400,
      "no_config_options",
      "当前智能体未提供可修改的 configOptions",
      configId,
    );
  }
  const target = s.configOptions.find((o) => o.id === configId);
  if (!target) {
    throw configOptionClientError(host, id, 404, "unknown_config_option", `未找到配置项：${configId}`, configId);
  }
  if (!target.interactive || target.type !== "select") {
    throw configOptionClientError(
      host,
      id,
      400,
      "readonly_config_option",
      `配置项「${target.name}」为只读（${target.readOnlyReason}），不支持修改`,
      configId,
    );
  }
  const allowedValues = new Set(flattenOptionChoices(target).map((c) => c.value));
  if (!allowedValues.has(value)) {
    throw configOptionClientError(
      host,
      id,
      400,
      "invalid_config_option_value",
      `配置项「${target.name}」当前不包含选项值 ${value}`,
      configId,
    );
  }
  const isModelTargetPre = target.category === "model" || target.id === "model";
  const isEffortTargetPre =
    target.category === "thought_level" ||
    target.category === "reasoning_effort" ||
    target.id === "thought_level" ||
    target.id === "reasoning_effort" ||
    target.id === "effort";
  const isolated = s.rpc instanceof PureLaborSession;
  const guardLiveModel = (model: string, effort?: string | null) => {
    const check = inspectEntryModelEnablement(entry, model, buildThreadGuardOptions(host, thread, effort));
    if (!check.enabled) throw configOptionClientError(host, id, 400, "model_not_found", check.reason!, configId);
    if (isolated !== isPureLaborCatalogModel(model, { dir: host.dir, matchedModel: check.matchedModel })) {
      throw httpError(409, "不能在活会话中切换纯苦力隔离状态，请新建对话");
    }
  };
  if (isModelTargetPre) guardLiveModel(value, s.effort);
  else if (isEffortTargetPre) {
    const activeModel = s.model ?? thread.modelId ?? entry.defaultModelId;
    if (activeModel) guardLiveModel(activeModel, value);
  }

  const prevOptions = s.configOptions;
  const prevModel = s.model;
  const prevEffort = s.effort;
  const prevSupportsImages = s.supportsImages;
  s.settingConfig = true;
  s.lastActiveAt = Date.now();
  try {
    const reply = await s.rpc.call("session/set_config_option", {
      sessionId: s.sid,
      configId,
      value,
    });
    if (host.sessions.get(id) !== s || s.closing) {
      throw httpError(409, "对话会话已切换或关闭，忽略过期配置应答");
    }
    let nextOptions: AcpConfigOption[];
    if (Array.isArray(reply?.configOptions) || (reply?.configOption && typeof reply.configOption === "object")) {
      const merged = mergeConfigOptionUpdateDetailed(s.configOptions, reply);
      if (!merged) throw httpError(502, "智能体未返回有效配置回读");
      nextOptions = merged.options;
      applyConfigCatalogCompleteness(s, merged);
    } else {
      throw configOptionClientError(
        host,
        id,
        502,
        "missing_config_readback",
        `智能体未返回配置项「${target.name}」的真实回读，已拒绝按请求值假定生效`,
        configId,
      );
    }
    const runtime = commitSessionConfigOptions(host, id, s, entry, nextOptions);
    const isModelTarget = target.category === "model" || target.id === "model";
    const isEffortTarget =
      target.category === "thought_level" ||
      target.category === "reasoning_effort" ||
      target.id === "thought_level" ||
      target.id === "reasoning_effort" ||
      target.id === "effort";
    if (isModelTarget || isEffortTarget) {
      const modelReadback = findNormalizedModelOption(nextOptions);
      const effortReadback = findNormalizedEffortOption(nextOptions);
      if (
        isModelTarget &&
        (!modelReadback || typeof modelReadback.currentValue !== "string" || !modelReadback.currentValue)
      ) {
        throw configOptionClientError(host, id, 502, "missing_model_readback", "智能体未回读有效的模型配置值", configId);
      }
      if (isEffortTarget && effortReadback) host.meta.setEffort(id, effortReadback.currentValue);
      const rawModelVal = modelReadback?.currentValue ?? s.model;
      if (rawModelVal) {
        const exactInEntry = (entry.models ?? []).some((m) => m.modelId === rawModelVal);
        let persistedModelId = rawModelVal;
        if (!exactInEntry) {
          const familyVariants = (entry.models ?? []).filter((m) => m.familyId === rawModelVal);
          if (familyVariants.length > 0) {
            const effVal = effortReadback?.currentValue?.toLowerCase();
            const matched =
              (effVal ? familyVariants.find((m) => m.variantEffort?.toLowerCase() === effVal) : undefined) ??
              familyVariants.find((m) => m.modelId === entry.defaultModelId) ??
              familyVariants[0];
            if (matched) persistedModelId = matched.modelId;
          }
        }
        const prevThreadModelId = host.db.thread(id).modelId;
        if (isModelTarget || persistedModelId !== prevThreadModelId) {
          guardLiveModel(persistedModelId, effortReadback?.currentValue ?? s.effort);
          host.update(id, { modelId: persistedModelId });
          if (!isSameBaseModelId(persistedModelId, prevThreadModelId) || (isModelTarget && !isSameBaseModelId(persistedModelId, prevModel))) {
            invalidateContextUsage(host, id, "model_switched", persistedModelId);
          }
        }
      }
    }
    return {
      runtime,
      thread: host.meta.thread(host.db.thread(id)),
    };
  } catch (error) {
    if (host.sessions.get(id) !== s) throw error;
    const peerUpdatedInFlight = s.configOptions !== prevOptions;
    if (!peerUpdatedInFlight) {
      s.configOptions = prevOptions;
      s.model = prevModel;
      s.effort = prevEffort;
      s.supportsImages = prevSupportsImages;
    }
    const runtime = commitSessionConfigOptions(host, id, s, entry, s.configOptions ?? []);
    if ((error as { code?: string })?.code === "process-exit") {
      host.sessions.delete(id);
      void s.rpc.close().catch(() => {});
    }
    const errorEnvelope = resolveFailureEnvelope(id, error);
    const rawMsg = error instanceof Error ? error.message : String(error ?? "设置配置项失败");
    const detail = sanitizeErrorText(rawMsg) || "设置配置项失败";
    const status = errorEnvelope.source === "local" ? 422 : 502;
    throw Object.assign(httpError(status, detail), {
      code: String(errorEnvelope.code ?? "CONFIG_OPTION_FAILED"),
      reason: detail,
      errorEnvelope,
      runtime,
    });
  } finally {
    s.settingConfig = false;
  }
}

const STRICT_HOST_APPROVAL_VALUES = new Set(["default", "ask", "manual", "prompt", "on-request", "untrusted", "normal"]);

const AUTO_OR_BELOW_AGENT_VALUES = new Set([
  ...STRICT_HOST_APPROVAL_VALUES, "accept-edits", "acceptedits", "auto-edit", "auto", "auto-low", "auto-medium",
  "smart", "workspace-write", "code", "read-only", "readonly", "plan", "spec",
]);

function normalizePermToken(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[\s_]+/g, "-") : "";
}

export function isStrictHostApprovalValue(value: unknown): boolean {
  const norm = normalizePermToken(value);
  return Boolean(norm && STRICT_HOST_APPROVAL_VALUES.has(norm));
}

export function isAgentPermissionWithinCeiling(actualValue: unknown, ceiling: PermissionMode): boolean {
  if (ceiling === "bypass") return true;
  const norm = normalizePermToken(actualValue);
  if (!norm || isFullPermissionValue(norm)) return false;
  if (ceiling === "ask") {
    return STRICT_HOST_APPROVAL_VALUES.has(norm) || norm === "read-only" || norm === "readonly" || norm === "plan";
  }
  return AUTO_OR_BELOW_AGENT_VALUES.has(norm);
}

function findStrictHostApprovalChoice(
  opt: Extract<AcpConfigOption, { interactive: true }>,
): { configId: string; value: string } | null {
  const choices = flattenPermissionOptionChoices(opt);
  const byNorm = new Map<string, { value: string; name: string; description?: string }>();
  for (const c of choices) {
    const norm = normalizePermToken(c.value);
    if (norm && !byNorm.has(norm)) byNorm.set(norm, c);
  }
  const askChoice = byNorm.get("ask");
  const askIsReadOnly = Boolean(
    askChoice &&
      /without\s+code\s+changes|read[\s-]?only|no\s+(?:code\s+)?edits|answer\s+questions/i.test(
        `${askChoice.name} ${askChoice.description ?? ""}`,
      ),
  );
  const order = askIsReadOnly
    ? ["default", "normal", "manual", "prompt", "on-request", "untrusted"]
    : ["default", "normal", "manual", "prompt", "on-request", "untrusted", "ask"];
  for (const key of order) {
    const hit = byNorm.get(key);
    if (hit) return { configId: opt.id, value: hit.value };
  }
  return null;
}

export function canConfigOptionsSupportStrictHostControl(
  entry: Entry,
  configOptions?: readonly AcpConfigOption[],
): boolean {
  if (entry.transport === "claude-cli") return true;
  const permOpt = findPermissionConfigOption(configOptions);
  if (!permOpt) return false;
  return findStrictHostApprovalChoice(permOpt) !== null;
}

async function applySerializedConfigOption(
  host: EngineHost,
  id: string,
  s: Session,
  entry: Entry,
  configId: string,
  value: string,
  logTag: string,
): Promise<void> {
  const apply = async () => {
    try {
      const reply = await s.rpc.call("session/set_config_option", { sessionId: s.sid, configId, value });
      if (host.sessions.get(id) !== s || s.closing) return;
      const merged = mergeConfigOptionUpdateDetailed(s.configOptions, reply);
      if (merged?.options) {
        applyConfigCatalogCompleteness(s, merged);
        commitSessionConfigOptions(host, id, s, entry, merged.options);
      }
    } catch (err) {
      if (logTag) console.warn(logTag, id, err);
    }
  };
  s.permissionSync = apply();
  try {
    await s.permissionSync;
  } finally {
    s.permissionSync = undefined;
  }
}

export async function restoreSessionPermissionConfigValue(
  host: EngineHost,
  id: string,
  s: Session,
  entry: Entry,
  saved: { configId: string; value: string },
): Promise<void> {
  if (s.closing || !s.sid || s.rpc instanceof ClaudeCliRunner) return;
  while (s.permissionSync) await s.permissionSync;
  if (host.sessions.get(id) !== s || s.closing) return;
  const permOpt = findPermissionConfigOption(s.configOptions);
  if (!permOpt || permOpt.id !== saved.configId || permOpt.currentValue === saved.value) return;
  const allowed = new Set(flattenPermissionOptionChoices(permOpt).map((c) => c.value));
  if (!allowed.has(saved.value)) return;
  await applySerializedConfigOption(host, id, s, entry, saved.configId, saved.value, "[configOptions] restore permission failed:");
}

/**
 * Verifies and switches the live session into a confirmed per-action host-approval mode
 * before any restricted (`harness_docs_only`) turn runs. Rejects `accept-edits`,
 * `workspace-write`, `bypass`, `auto`, and ACP sessions lacking a permission config option.
 */
export async function ensureStrictHostControlledPermission(
  host: EngineHost,
  id: string,
  s: Session,
  entry: Entry,
): Promise<{ ok: boolean; actualValue?: string; previousConfig?: { configId: string; value: string }; reason?: string }> {
  if (s.rpc instanceof ClaudeCliRunner || entry.transport === "claude-cli") {
    return { ok: true, actualValue: "manual" };
  }
  if (s.closing || !s.sid) {
    return { ok: false, reason: "智能体会话尚未就绪，无法确认逐次宿主审批锁定" };
  }
  while (s.permissionSync) await s.permissionSync;
  if (host.sessions.get(id) !== s || s.closing) {
    return { ok: false, reason: "智能体会话已关闭，无法确认逐次宿主审批锁定" };
  }
  const permOpt = findPermissionConfigOption(s.configOptions);
  if (!permOpt) {
    return { ok: false, reason: "当前执行器未暴露可验证的权限配置项，无法确认逐次宿主审批锁定" };
  }
  const previousConfig = { configId: permOpt.id, value: permOpt.currentValue };
  const target = findStrictHostApprovalChoice(permOpt);
  if (!target) {
    return {
      ok: false,
      actualValue: permOpt.currentValue,
      reason: `当前执行器无逐次宿主审批档位（当前为 ${permOpt.currentValue}），无法安全锁定仅改 docs/harness/**`,
    };
  }
  if (permOpt.currentValue !== target.value) {
    await applySerializedConfigOption(host, id, s, entry, target.configId, target.value, "[configOptions] strict host control switch failed:");
    if (host.sessions.get(id) !== s || s.closing) {
      return { ok: false, reason: "智能体会话在切换受控模式期间已关闭" };
    }
  }
  const actual = findPermissionConfigOption(s.configOptions)?.currentValue;
  if (!actual || actual !== target.value || !isStrictHostApprovalValue(actual)) {
    return {
      ok: false,
      actualValue: actual,
      reason: `执行器未确认切入逐次宿主审批模式（当前仍为 ${actual ?? "未知"}），已阻止非受控执行`,
    };
  }
  return { ok: true, actualValue: actual, previousConfig };
}

export async function syncSessionPermissionConfig(
  host: EngineHost,
  id: string,
  s: Session,
  entry: Entry,
  effectivePermissionMode: PermissionMode,
  requireConfirmation = false,
): Promise<void> {
  if (s.closing || !s.sid || s.rpc instanceof ClaudeCliRunner) return;
  while (s.permissionSync) await s.permissionSync;
  if (host.sessions.get(id) !== s || s.closing) return;
  const permOpt = findPermissionConfigOption(s.configOptions);
  if (!permOpt) return;
  let translated = translateSynPermissionToAgentValue(effectivePermissionMode, permOpt);
  if (effectivePermissionMode === "ask" && translated && !isAgentPermissionWithinCeiling(translated.value, "ask")) {
    const strictHit =
      findStrictHostApprovalChoice(permOpt) ??
      (() => {
        const ro = flattenPermissionOptionChoices(permOpt).find((c) => isAgentPermissionWithinCeiling(c.value, "ask"));
        return ro ? { configId: permOpt.id, value: ro.value } : null;
      })();
    if (strictHit) translated = strictHit;
  }
  if (translated && permOpt.currentValue !== translated.value) {
    await applySerializedConfigOption(host, id, s, entry, translated.configId, translated.value, "");
    if (host.sessions.get(id) !== s || s.closing) return;
  }
  const actual = findPermissionConfigOption(s.configOptions)?.currentValue ?? permOpt.currentValue;
  if (effectivePermissionMode !== "bypass" && isFullPermissionValue(actual)) {
    throw httpError(409, "智能体尚未确认退出完全访问，已暂停发送。请重试或重新连接。");
  }
  if (effectivePermissionMode === "ask" && !isAgentPermissionWithinCeiling(actual, "ask")) {
    throw httpError(409, `智能体当前权限档位（${actual}）高于本对话有效权限上限（ask），已拒绝启动。请切换支持逐次询问或只读的权限档位。`);
  }
  if (requireConfirmation && translated && actual !== translated.value) {
    throw httpError(409, "智能体未确认所选权限，已暂停发送。请重试或重新连接。");
  }
}

export async function syncPermissionMode(host: EngineHost, id: string, entry: Entry): Promise<void> {
  const s = host.sessions.get(id);
  if (!s || s.closing || s.turn || s.settingConfig) return;
  const thread = host.db.thread(id);
  const mode = host.meta.thread(thread).effectivePermissionMode;
  if (s.rpc instanceof ClaudeCliRunner) {
    s.rpc.permissionMode = mode;
    return;
  }
  await syncSessionPermissionConfig(host, id, s, entry, mode);
}

export function applyRuntimeUpdate(host: EngineHost, id: string, s: Session, u: RpcData): boolean {
  const active = host.sessions.get(id);
  if (active && active !== s) return true;
  let patch: ThreadRuntimeInfo;
  switch (u.sessionUpdate) {
    case "plan": {
      const entries = u.entries;
      const plan = AgentPlanEntry.array().max(200).safeParse(entries);
      if (!plan.success) return true;
      patch = { plan: plan.data };
      break;
    }
    case "available_commands_update": {
      if (!Array.isArray(u.availableCommands)) return true;
      const commands = AgentSlashCommand.array().safeParse(
        u.availableCommands
          .slice(0, 200)
          .map((c: RpcData) => ({ ...c, inputHint: c.input?.hint ?? c.inputHint })),
      );
      if (!commands.success) return true;
      patch = { availableCommands: commands.data };
      break;
    }
    case "config_option_update":
    case "config_options_update": {
      const merged = mergeConfigOptionUpdateDetailed(s.configOptions, u);
      if (!merged) return true;
      applyConfigCatalogCompleteness(s, merged);
      let entryObj: Entry | undefined;
      try {
        entryObj = host.lookup(host.db.thread(id).entryId);
      } catch { /* thread or entry lookup optional */ }
      commitSessionConfigOptions(host, id, s, entryObj, merged.options);
      return true;
    }
    case "current_mode_update": {
      const modes = u.availableModes ?? host.meta.read().threads[id]?.runtime?.mode?.availableModes;
      const mode = AgentModeInfo.safeParse({
        currentModeId: u.currentModeId,
        availableModes: modes,
        currentModeName: modes?.find((o: RpcData) => o.id === u.currentModeId)?.name,
      });
      if (!mode.success) return true;
      patch = { mode: mode.data };
      break;
    }
    case "model_update":
      if (s.turn && typeof u.model === "string") {
        s.turn.actualModel = u.model;
        s.turn.price = turnPrice(u.model);
      }
      patch = { model: u.model };
      break;
    case "compact_boundary":
      if (s.turn?.internal) Object.assign(s.turn.internal, { compacted: true, used: undefined, size: undefined });
      patch = { compactedAt: now(), contextUsage: { status: "awaiting_update", used: null, size: null, modelId: s.model?.trim() || null, reason: "compacted", updatedAt: now() } };
      break;
    default:
      return false;
  }
  const runtime = host.meta.runtime(id, patch);
  host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
  return true;
}
