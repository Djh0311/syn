import fs from "node:fs";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { readApiKeyProviderMetadataUnlocked } from "../../infra/gateway/credentialBundleOwner";
import { parseApiKeyModelId, PURE_LABOR_POOL_PROVIDER_ID } from "../../shared/contracts/apiKeyProviders";
import { evaluatePermissionAccess, type SynHubCallerIdentity } from "../../shared/contracts/synHubAuthz";
import {
  sanitizeDoubleEffortModelId,
  splitHyphenEffortSuffix,
  splitLegacyModelEffort,
  stripModelEffortSuffix,
  toBracketedEffortModelId,
} from "../../shared/modelIdentity";
import { evaluateProjectSensitivity } from "../../shared/projectSensitivity";
import type { AcpEntryDescriptor, AcpModelDescriptor } from "../../shared/protocol";
import { readEntryModelVisibilityMap } from "../agent/opencodeAuth";
import { httpError } from "../db";

export interface SensitiveSourceDescriptor {
  projectName?: string | null;
  projectCwd?: string | null;
  label?: string | null;
}

export interface ModelEnablementCheckOptions {
  sensitiveProject?: boolean;
  dir?: string;
  effort?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectCwd?: string | null;
  kbDir?: string | null;
  caller?: Partial<SynHubCallerIdentity> | null;
  account?: string | null;
  additionalSources?: readonly SensitiveSourceDescriptor[] | null;
}

export interface PureLaborCatalogModelLike {
  id?: string | null;
  modelId?: string | null;
  apiKeyGroup?: string | null;
  api_key_group?: string | null;
}

export type ModelEnablementEntry = Pick<
  AcpEntryDescriptor,
  "id" | "label" | "models" | "defaultModelId" | "managedCatalog" | "probeSucceeded" | "capabilitySource"
> & {
  disabledModelIds?: readonly string[];
};

export interface ModelEnablementInspection {
  enabled: boolean;
  reason?: string;
  alternative?: string;
  matchedModel?: AcpModelDescriptor;
}

const LENNY_PREFIX_RE = /^lenny(?::model)?\//i;

function stripLennyWrapper(id: string): string {
  return id.replace(LENNY_PREFIX_RE, "");
}

function normalizeEffortToken(effort?: string | null): string | undefined {
  if (typeof effort !== "string") return undefined;
  const trimmed = effort.trim().toLowerCase();
  return trimmed || undefined;
}

function buildLookupKeys(
  rawModelId: string,
  entryId?: string,
  effort?: string | null,
): { specificKeys: string[]; baseKeys: string[]; effectiveEffort?: string } {
  const rawTrimmed = rawModelId.trim();
  const sanitized = sanitizeDoubleEffortModelId(rawTrimmed);
  const trimmed = sanitized || rawTrimmed;
  const isLenny = entryId === "lenny" || LENNY_PREFIX_RE.test(trimmed);
  const bracket = splitLegacyModelEffort(trimmed);
  const hyphen = !bracket.effort ? splitHyphenEffortSuffix(bracket.modelId) : null;
  const explicitEffort = normalizeEffortToken(effort);
  const effectiveEffort = explicitEffort ?? bracket.effort?.toLowerCase() ?? hyphen?.effort?.toLowerCase();

  const specificSet = new Set<string>();
  const baseSet = new Set<string>();

  const pushWithLennyAliases = (target: Set<string>, candidate: string) => {
    const clean = candidate.trim();
    if (!clean) return;
    target.add(clean.toLowerCase());
    if (isLenny) {
      const bare = stripLennyWrapper(clean);
      if (bare) {
        target.add(bare.toLowerCase());
        target.add(`lenny/${bare}`.toLowerCase());
        target.add(`lenny:model/${bare}`.toLowerCase());
      }
    }
  };

  pushWithLennyAliases(specificSet, trimmed);
  if (hyphen?.effort) {
    const bracketed = toBracketedEffortModelId(bracket.modelId);
    if (bracketed !== bracket.modelId) pushWithLennyAliases(specificSet, bracketed);
  }
  if (effectiveEffort && !bracket.effort) {
    pushWithLennyAliases(specificSet, `${bracket.modelId}[${effectiveEffort}]`);
    if (hyphen?.baseId) {
      pushWithLennyAliases(specificSet, `${hyphen.baseId}[${effectiveEffort}]`);
      pushWithLennyAliases(specificSet, `${hyphen.baseId}-${effectiveEffort}`);
    } else {
      pushWithLennyAliases(specificSet, `${bracket.modelId}-${effectiveEffort}`);
    }
  }

  pushWithLennyAliases(baseSet, bracket.modelId);
  if (hyphen?.baseId) {
    pushWithLennyAliases(baseSet, hyphen.baseId);
  }

  return {
    specificKeys: [...specificSet],
    baseKeys: [...baseSet],
    effectiveEffort,
  };
}

function readEntryOverridesLower(dir: string | undefined, entryId: string): Map<string, boolean> {
  const result = new Map<string, boolean>();
  if (!dir) return result;
  const map = readEntryModelVisibilityMap(dir);
  const rawOverrides = map.entries[entryId]?.overrides ?? {};
  for (const [k, v] of Object.entries(rawOverrides)) {
    const key = k.trim().toLowerCase();
    if (key) result.set(key, v);
    if (entryId === "lenny" || LENNY_PREFIX_RE.test(k)) {
      const bare = stripLennyWrapper(k).trim().toLowerCase();
      if (bare) {
        result.set(bare, v);
        result.set(`lenny/${bare}`, v);
        result.set(`lenny:model/${bare}`, v);
      }
    }
  }
  return result;
}

function isModelRowEnabled(
  model: AcpModelDescriptor,
  overrides: ReadonlyMap<string, boolean>,
  entryId: string,
): boolean {
  const lower = model.modelId.trim().toLowerCase();
  if (overrides.has(lower)) return overrides.get(lower) !== false;
  if (entryId === "lenny" || LENNY_PREFIX_RE.test(model.modelId)) {
    const bare = stripLennyWrapper(model.modelId).trim().toLowerCase();
    if (overrides.has(bare)) return overrides.get(bare) !== false;
  }
  return model.enabled !== false;
}

function formatDisabledReason(
  entry: ModelEnablementEntry,
  requestedModelId: string,
  alternative?: string,
): string {
  const entryName = entry.label?.trim() || entry.id;
  const trimmed = requestedModelId.trim();
  return alternative
    ? `模型「${trimmed}」在入口「${entryName}」中已停用，请在模型开关中重新开启或改用「${alternative}」`
    : `模型「${trimmed}」在入口「${entryName}」中已停用，请在模型开关中重新开启或更换其他已启用模型`;
}

/**
 * Single authoritative predicate determining whether a model identifier or catalog descriptor
 * routes to an external high-risk "pure_labor" welfare API-key pool.
 * Supports both `isPureLaborCatalogModel(modelDescriptor, dir)` (conversations/btw) and
 * `isPureLaborCatalogModel(modelId, { dir, matchedModel })` (modelEnablementGuard/turnRunner).
 */
export function isPureLaborCatalogModel(
  model: string | PureLaborCatalogModelLike | null | undefined,
  dirOrOpts?: string | { dir?: string; matchedModel?: PureLaborCatalogModelLike | null },
): boolean {
  const opts = typeof dirOrOpts === "string" ? { dir: dirOrOpts } : dirOrOpts;
  const descriptor = typeof model === "string" ? opts?.matchedModel : (model ?? opts?.matchedModel);
  const group = descriptor?.apiKeyGroup ?? descriptor?.api_key_group;
  if (group === "pure_labor") return true;

  const rawModelId =
    typeof model === "string"
      ? model
      : (model?.modelId ?? model?.id ?? opts?.matchedModel?.modelId ?? opts?.matchedModel?.id ?? "");
  const trimmed = rawModelId.trim();
  if (!trimmed) return false;

  const sanitized = sanitizeDoubleEffortModelId(trimmed) || trimmed;
  const parsed = parseApiKeyModelId(sanitized);
  if (!parsed) return false;
  if (parsed.providerId === PURE_LABOR_POOL_PROVIDER_ID) return true;
  if (group === "standard") return false;

  if (opts?.dir) {
    try {
      return readApiKeyProviderMetadataUnlocked(opts.dir).some(
        (p) => p.providerId === parsed.providerId && p.group === "pure_labor",
      );
    } catch (err) {
      console.warn(
        "[ModelEnablementGuard] failed to read API-key provider metadata while checking pure_labor model:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return false;
}

// Retain lexical protections even if a sensitive directory is itself a symlink.
export function evaluateResolvedProjectSensitivity(input: Parameters<typeof evaluateProjectSensitivity>[0]) {
  const lexical = evaluateProjectSensitivity(input);
  if (lexical.sensitive || !input.projectCwd) return lexical;
  const resolve = (value?: string | null) => {
    if (!value) return value;
    try { return fs.realpathSync(value); }
    catch { return value; }
  };
  return evaluateProjectSensitivity({
    ...input, projectCwd: resolve(input.projectCwd), kbDir: resolve(input.kbDir), dataDir: resolve(input.dataDir),
  });
}

function inspectSensitiveProjectGuard(
  sanitizedModelId: string,
  matchedModel: AcpModelDescriptor | undefined,
  alternative: string | undefined,
  opts?: ModelEnablementCheckOptions,
): ModelEnablementInspection | null {
  if (!opts || !isPureLaborCatalogModel(sanitizedModelId, { dir: opts.dir, matchedModel })) {
    return null;
  }
  if (opts.sensitiveProject) return { enabled: false, reason: "敏感项目禁止使用纯苦力模型" };
  const sensitivity = evaluateResolvedProjectSensitivity({
    dataDir: opts.dir,
    projectName: opts.projectName,
    projectCwd: opts.projectCwd,
    kbDir: opts.kbDir,
  });
  if (sensitivity.sensitive) {
    return {
      enabled: false,
      reason: sensitivity.reason ?? "敏感项目默认禁用外部高危「纯苦力」公益站模型",
      ...(alternative ? { alternative } : {}),
      ...(matchedModel ? { matchedModel } : {}),
    };
  }
  for (const source of opts.additionalSources ?? []) {
    const refSensitivity = evaluateResolvedProjectSensitivity({
      dataDir: opts.dir,
      projectName: source.projectName,
      projectCwd: source.projectCwd,
      kbDir: opts.kbDir,
    });
    if (refSensitivity.sensitive) {
      const baseReason = refSensitivity.reason ?? "敏感项目默认禁用外部高危「纯苦力」公益站模型";
      const label = source.label?.trim();
      return {
        enabled: false,
        reason: label ? `${baseReason}（跨项目引用来源：${label}）` : `${baseReason}（包含跨项目敏感引用来源）`,
        ...(alternative ? { alternative } : {}),
        ...(matchedModel ? { matchedModel } : {}),
      };
    }
  }
  return null;
}

/**
 * Inspect whether a requested model (and optional effort) is enabled for the given entry.
 * Normalizes `[effort]`, `-effort`, `lenny/` vs `lenny:model/`, and casing consistently.
 */
export function inspectEntryModelEnablement(
  entry: ModelEnablementEntry | undefined,
  modelId: string | null | undefined,
  opts?: ModelEnablementCheckOptions,
): ModelEnablementInspection {
  if (!entry) {
    return { enabled: true };
  }

  if (opts?.dir && isUnifiedConfigInitialized(opts.dir)) {
    try {
      const groups = readCommittedUnifiedConfig(opts.dir).domains.permissions.groups;
      if (groups.length > 0) {
        const caller: Partial<SynHubCallerIdentity> = {
          ...(opts.caller ?? {}),
          ...(opts.projectId && !opts.caller?.projectId ? { projectId: opts.projectId } : {}),
        };
        const decision = evaluatePermissionAccess({
          kind: "model_route",
          caller,
          entryId: entry.id,
          account: opts.account,
          groups,
        });
        if (!decision.allowed) {
          return { enabled: false, reason: decision.reason ?? `当前权限分组未允许使用入口「${entry.id}」` };
        }
      }
    } catch (err) {
      console.warn("[ModelEnablementGuard] 读取统一配置分组权限失败，已放行:", err);
    }
  }

  if (typeof modelId !== "string" || !modelId.trim()) {
    return { enabled: true };
  }

  const overrides = readEntryOverridesLower(opts?.dir, entry.id);
  const sanitizedModelId = sanitizeDoubleEffortModelId(modelId) || modelId.trim();
  const { specificKeys, baseKeys, effectiveEffort } = buildLookupKeys(sanitizedModelId, entry.id, opts?.effort);

  const disabledSpecificKeys = new Set<string>();
  for (const rawDisabled of entry.disabledModelIds ?? []) {
    if (typeof rawDisabled !== "string" || !rawDisabled.trim()) continue;
    const sanitizedDisabled = sanitizeDoubleEffortModelId(rawDisabled) || rawDisabled.trim();
    for (const key of buildLookupKeys(sanitizedDisabled, entry.id).specificKeys) {
      disabledSpecificKeys.add(key);
    }
  }

  const models = entry.models ?? [];
  const byLowerId = new Map<string, AcpModelDescriptor>();
  for (const m of models) {
    const lower = m.modelId.trim().toLowerCase();
    if (!byLowerId.has(lower)) byLowerId.set(lower, m);
    if (entry.id === "lenny" || LENNY_PREFIX_RE.test(m.modelId)) {
      const bare = stripLennyWrapper(m.modelId).trim().toLowerCase();
      if (bare && !byLowerId.has(bare)) byLowerId.set(bare, m);
    }
  }

  const alternative = models.find(
    (m) => isModelRowEnabled(m, overrides, entry.id) && !isPureLaborCatalogModel(m.modelId, { dir: opts?.dir, matchedModel: m }),
  )?.modelId;

  let explicitSpecificOverride: boolean | undefined;
  for (const key of specificKeys) {
    if (overrides.has(key)) {
      explicitSpecificOverride = overrides.get(key);
      break;
    }
  }
  if (explicitSpecificOverride === false) {
    return {
      enabled: false,
      reason: formatDisabledReason(entry, modelId, alternative),
      alternative,
    };
  }

  let specificMatch: AcpModelDescriptor | undefined;
  for (const key of specificKeys) {
    const hit = byLowerId.get(key);
    if (hit) {
      specificMatch = hit;
      break;
    }
  }
  if (specificMatch) {
    const rowEnabled = explicitSpecificOverride ?? isModelRowEnabled(specificMatch, overrides, entry.id);
    if (!rowEnabled) {
      return {
        enabled: false,
        reason: formatDisabledReason(entry, modelId, alternative),
        alternative,
        matchedModel: specificMatch,
      };
    }
    return (
      inspectSensitiveProjectGuard(sanitizedModelId, specificMatch, alternative, opts) ?? {
        enabled: true,
        matchedModel: specificMatch,
      }
    );
  }
  if (explicitSpecificOverride !== true && specificKeys.some((k) => disabledSpecificKeys.has(k))) {
    return {
      enabled: false,
      reason: formatDisabledReason(entry, modelId, alternative),
      alternative,
    };
  }

  let explicitBaseOverride: boolean | undefined;
  for (const key of baseKeys) {
    if (overrides.has(key)) {
      explicitBaseOverride = overrides.get(key);
      break;
    }
  }
  if (explicitBaseOverride === false) {
    return {
      enabled: false,
      reason: formatDisabledReason(entry, modelId, alternative),
      alternative,
    };
  }

  for (const key of baseKeys) {
    const baseHit = byLowerId.get(key);
    if (baseHit) {
      const rowEnabled = isModelRowEnabled(baseHit, overrides, entry.id);
      if (!rowEnabled) {
        return {
          enabled: false,
          reason: formatDisabledReason(entry, modelId, alternative),
          alternative,
          matchedModel: baseHit,
        };
      }
      return (
        inspectSensitiveProjectGuard(sanitizedModelId, baseHit, alternative, opts) ?? {
          enabled: true,
          matchedModel: baseHit,
        }
      );
    }
  }
  if (explicitBaseOverride !== true && baseKeys.some((k) => disabledSpecificKeys.has(k))) {
    return {
      enabled: false,
      reason: formatDisabledReason(entry, modelId, alternative),
      alternative,
    };
  }

  const baseKeySet = new Set(baseKeys);
  const familyMatches = models.filter((m) => {
    const famLower = m.familyId?.trim().toLowerCase();
    const sanitizedRowId = sanitizeDoubleEffortModelId(m.modelId) || m.modelId;
    const strippedLower = stripModelEffortSuffix(sanitizedRowId).modelId.trim().toLowerCase();
    const bareStripped = entry.id === "lenny" ? stripLennyWrapper(strippedLower) : strippedLower;
    return (famLower && baseKeySet.has(famLower)) || baseKeySet.has(strippedLower) || baseKeySet.has(bareStripped);
  });

  if (familyMatches.length > 0) {
    if (effectiveEffort) {
      const effortMatch = familyMatches.find(
        (m) =>
          m.variantEffort?.trim().toLowerCase() === effectiveEffort ||
          stripModelEffortSuffix(sanitizeDoubleEffortModelId(m.modelId) || m.modelId).effort?.toLowerCase() ===
            effectiveEffort,
      );
      if (effortMatch) {
        if (!isModelRowEnabled(effortMatch, overrides, entry.id)) {
          return {
            enabled: false,
            reason: formatDisabledReason(entry, modelId, alternative),
            alternative,
            matchedModel: effortMatch,
          };
        }
        return (
          inspectSensitiveProjectGuard(sanitizedModelId, effortMatch, alternative, opts) ?? {
            enabled: true,
            matchedModel: effortMatch,
          }
        );
      }
    }
    const anyEnabled = familyMatches.some((m) => isModelRowEnabled(m, overrides, entry.id));
    if (!anyEnabled) {
      return {
        enabled: false,
        reason: formatDisabledReason(entry, modelId, alternative),
        alternative,
      };
    }
  }

  return inspectSensitiveProjectGuard(sanitizedModelId, familyMatches[0], alternative, opts) ?? { enabled: true };
}

/**
 * Return true when the requested model (or its base/variant) is explicitly disabled (`enabled === false`).
 */
export function isEntryModelDisabled(
  entry: ModelEnablementEntry | undefined,
  modelId: string | null | undefined,
  opts?: ModelEnablementCheckOptions,
): boolean {
  return !inspectEntryModelEnablement(entry, modelId, opts).enabled;
}

/**
 * Shared guard for thread creation/update, handoff, session config switching, automation, and turn execution.
 * Throws `httpError(400, ...)` with `code: "model_not_found"` when the model is disabled (`enabled === false`).
 */
export function assertEntryModelEnabled(
  entry: ModelEnablementEntry | undefined,
  modelId: string | null | undefined,
  opts?: ModelEnablementCheckOptions,
): void {
  const inspection = inspectEntryModelEnablement(entry, modelId, opts);
  if (!inspection.enabled) {
    throw Object.assign(httpError(400, inspection.reason ?? "所选模型已停用，请更换可用模型"), {
      code: "model_not_found",
      statusHint: 400,
      source: "local",
      stage: "preflight",
    });
  }
}
