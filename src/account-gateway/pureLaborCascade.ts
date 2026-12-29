import { readGatewayPureLaborDefaults } from "./paidBillingGate";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  ApiKeyGroupPolicy,
  ApiKeyGroupPolicyUpdateInput,
  ApiKeyProviderPublic,
  PURE_LABOR_AUTO_FULL_MODEL_ID,
  PURE_LABOR_AUTO_MODEL_ID,
  PURE_LABOR_POOL_PROVIDER_ID,
  formatApiKeyModelId,
  isApiKeyModelEnabled,
} from "../shared/contracts/apiKeyProviders";
import type { LennyProtocolKind } from "../shared/contracts/lenny";
import { inferApiKeyModelEfforts } from "../shared/modelEfforts";
import type { AcpModelDescriptor } from "../shared/protocol";
import { extractBodyExplicitEffort, inferLennyModelProtocol } from "./lenny/nativeProtocol";

export const PURE_LABOR_AUTO_DISPLAY_NAME = "苦力按序 (纯苦力池)";
export const PURE_LABOR_GROUP_ID = "pure_labor";
const EXPLICIT_OFF_EFFORT_VALUES = new Set(["none", "off", "disabled", "0"]);
const EFFORT_RANK = new Map<string, number>([
  ["off", 0],
  ["minimal", 1],
  ["low", 2],
  ["medium", 3],
  ["high", 4],
  ["xhigh", 5],
  ["max", 6],
]);

export interface OrderedPureLaborModel {
  modelId: string;
  effort?: string;
  cascadeRank: number;
}

export interface PureLaborAttemptRecord {
  modelId: string;
  providerId: string;
  providerName: string;
  status?: number;
  code?: string;
  detail?: string;
}

export function isPureLaborAutoModel(parsedModel: { providerId: string; modelId: string }): boolean {
  return (
    parsedModel.providerId === PURE_LABOR_POOL_PROVIDER_ID &&
    parsedModel.modelId.trim().toLowerCase() === PURE_LABOR_AUTO_MODEL_ID
  );
}

/**
 * Resolves the effective ordered list of enabled models in the `pure_labor` pool.
 * Configured `groupPolicies["pure_labor"].modelOrder` (or the unified configuration defaults)
 * comes first; any remaining enabled pool models follow in deterministic order.
 */
export function resolveOrderedPureLaborModels(params: {
  providers: readonly ApiKeyProviderPublic[];
  dataDir?: string;
  policy?: ApiKeyGroupPolicy;
  isProviderEligible: (provider: ApiKeyProviderPublic) => boolean;
  isModelEligible?: (provider: ApiKeyProviderPublic, model: ApiKeyProviderPublic["models"][number]) => boolean;
}): OrderedPureLaborModel[] {
  const { providers, policy, isProviderEligible, dataDir } = params;
  const enabledByLower = new Map<string, string>();
  const discoveryOrder: string[] = [];

  for (const provider of providers) {
    if (!isProviderEligible(provider)) continue;
    for (const model of provider.models) {
      if (!isApiKeyModelEnabled(model) || params.isModelEligible?.(provider, model) === false) continue;
      const key = model.id.trim().toLowerCase();
      if (!key || enabledByLower.has(key)) continue;
      enabledByLower.set(key, model.id);
      discoveryOrder.push(key);
    }
  }

  if (enabledByLower.size === 0) return [];

  const configured =
    policy?.modelOrder && policy.modelOrder.length > 0
      ? policy.modelOrder
      : readGatewayPureLaborDefaults(dataDir).modelOrder;

  const out: OrderedPureLaborModel[] = [];
  const seen = new Set<string>();

  for (const entry of configured) {
    const key = entry.modelId.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    const canonical = enabledByLower.get(key);
    if (!canonical) continue;
    seen.add(key);
    out.push({
      modelId: canonical,
      ...(entry.effort?.trim() ? { effort: entry.effort.trim().toLowerCase() } : {}),
      cascadeRank: out.length,
    });
  }

  for (const key of discoveryOrder) {
    if (seen.has(key)) continue;
    const canonical = enabledByLower.get(key);
    if (!canonical) continue;
    seen.add(key);
    out.push({
      modelId: canonical,
      cascadeRank: out.length,
    });
  }

  return out;
}

/**
 * Builds the flat candidate chain for `lenny/apikey/pure-labor/auto`:
 * outer loop follows `orderedModels`, inner loop collects all ready channels/keys
 * for that model so a model exhausts every available channel before cascading.
 */
export function buildPureLaborAutoCandidates<TCandidate>(params: {
  orderedModels: readonly OrderedPureLaborModel[];
  cascadeEnabled?: boolean;
  collectForModel: (entry: OrderedPureLaborModel) => TCandidate[];
}): {
  candidates: TCandidate[];
  orderedModelIds: string[];
} {
  const effectiveModels =
    params.cascadeEnabled === false ? params.orderedModels.slice(0, 1) : params.orderedModels;
  const candidates: TCandidate[] = [];
  for (const entry of effectiveModels) {
    const modelCandidates = params.collectForModel(entry);
    for (const cand of modelCandidates) {
      candidates.push(cand);
    }
  }
  return {
    candidates,
    orderedModelIds: effectiveModels.map((m) => m.modelId),
  };
}

function stripBodyEffortFields(body: Row): Row {
  const out: Row = { ...body };
  delete out.reasoning_effort;
  if (isRow(out.reasoning)) {
    const { effort: _ignored, ...rest } = out.reasoning;
    if (Object.keys(rest).length > 0) out.reasoning = rest;
    else delete out.reasoning;
  }
  if (isRow(out.output_config)) {
    const { effort: _ignored, ...rest } = out.output_config;
    if (Object.keys(rest).length > 0) out.output_config = rest;
    else delete out.output_config;
  }
  if (isRow(out.generationConfig) && isRow(out.generationConfig.thinkingConfig)) {
    const { thinkingLevel: _ignored, ...restThink } = out.generationConfig.thinkingConfig;
    const nextGen: Row = { ...out.generationConfig };
    if (Object.keys(restThink).length > 0) nextGen.thinkingConfig = restThink;
    else delete nextGen.thinkingConfig;
    if (Object.keys(nextGen).length > 0) out.generationConfig = nextGen;
    else delete out.generationConfig;
  }
  return out;
}

function setBodyEffortField(body: Row, protocol: LennyProtocolKind, effort: string): Row {
  if (protocol === "openai-responses") {
    const existing = isRow(body.reasoning) ? body.reasoning : {};
    return { ...body, reasoning: { ...existing, effort } };
  }
  if (protocol === "anthropic-messages") {
    const existing = isRow(body.output_config) ? body.output_config : {};
    return { ...body, output_config: { ...existing, effort } };
  }
  if (protocol === "google-generative-ai") {
    const genCfg = isRow(body.generationConfig) ? body.generationConfig : {};
    const thinkCfg = isRow(genCfg.thinkingConfig) ? genCfg.thinkingConfig : {};
    return {
      ...body,
      generationConfig: {
        ...genCfg,
        thinkingConfig: { ...thinkCfg, thinkingLevel: effort },
      },
    };
  }
  return { ...body, reasoning_effort: effort };
}

function isExplicitOffValue(val: unknown): boolean {
  if (val === false || val === 0) return true;
  if (typeof val === "string") return EXPLICIT_OFF_EFFORT_VALUES.has(val.trim().toLowerCase());
  return false;
}

export function isExplicitThinkingDisabledBody(body: Row): boolean {
  if (isExplicitOffValue(body.reasoning_effort)) return true;
  if (isRow(body.reasoning) && isExplicitOffValue(body.reasoning.effort)) return true;
  if (isRow(body.output_config) && isExplicitOffValue(body.output_config.effort)) return true;
  if (body.thinking === false) return true;
  if (
    isRow(body.thinking) &&
    (isExplicitOffValue(body.thinking.type) ||
      body.thinking.budget_tokens === 0 ||
      body.thinking.budgetTokens === 0)
  ) {
    return true;
  }
  if (isRow(body.generationConfig) && isRow(body.generationConfig.thinkingConfig)) {
    const tc = body.generationConfig.thinkingConfig;
    if (isExplicitOffValue(tc.thinkingLevel) || tc.thinkingBudget === 0 || tc.thinking_budget === 0) {
      return true;
    }
  }
  return false;
}

export function resolveNearestSupportedEffort(
  desired: string,
  supported: readonly string[],
): string | undefined {
  if (!supported.length) return undefined;
  const norm = desired.trim().toLowerCase();
  if (supported.includes(norm)) return norm;
  if (EXPLICIT_OFF_EFFORT_VALUES.has(norm)) return undefined;
  const desiredRank = EFFORT_RANK.get(norm);
  if (desiredRank === undefined) {
    return supported.includes("high") ? "high" : supported[supported.length - 1];
  }
  let bestBelow: { effort: string; rank: number } | undefined;
  let lowestAbove: { effort: string; rank: number } | undefined;
  for (const eff of supported) {
    const rank = EFFORT_RANK.get(eff);
    if (rank === undefined) continue;
    if (rank <= desiredRank) {
      if (!bestBelow || rank > bestBelow.rank) bestBelow = { effort: eff, rank };
    } else if (!lowestAbove || rank < lowestAbove.rank) {
      lowestAbove = { effort: eff, rank };
    }
  }
  return bestBelow?.effort ?? lowestAbove?.effort ?? supported[0];
}

/**
 * Aligns thinking/reasoning effort fields on the outgoing request body for `pure-labor/auto`
 * cascade candidates with the actual selected model's supported effort tiers:
 * - Explicit thinking-disabled requests (`none`/`off`/`disabled`/`0`/`thinking.type="disabled"`):
 *   preserved verbatim and NEVER rewritten into an active reasoning tier.
 * - Non-reasoning candidate (empty supported efforts): strips unsupported effort fields and never injects `targetEffort`.
 * - Reasoning candidate: keeps exact supported explicit effort, or safely converges unsupported explicit/target effort
 *   to the nearest supported tier (preventing upstream HTTP 400 across heterogeneous pure-labor pools).
 */
export function applyTargetEffortToOutgoingBody(
  body: Row,
  protocol: LennyProtocolKind,
  targetEffort?: string,
  upstreamModelId?: string,
): Row {
  if (isExplicitThinkingDisabledBody(body)) return body;
  const explicit = extractBodyExplicitEffort(body);
  if (explicit !== null && EXPLICIT_OFF_EFFORT_VALUES.has(explicit)) return body;
  const desired = explicit ?? targetEffort?.trim().toLowerCase() ?? null;
  if (!desired || EXPLICIT_OFF_EFFORT_VALUES.has(desired)) return body;

  const modelToCheck = upstreamModelId?.trim() || (typeof body.model === "string" ? body.model.trim() : "");
  const inferred = modelToCheck ? inferApiKeyModelEfforts(modelToCheck) : { efforts: [] };
  if (inferred.efforts.length === 0) {
    return explicit !== null ? stripBodyEffortFields(body) : body;
  }

  const safeEffort = resolveNearestSupportedEffort(desired, inferred.efforts);
  if (!safeEffort) {
    return explicit !== null ? stripBodyEffortFields(body) : body;
  }
  if (explicit !== null && safeEffort === explicit) {
    return body;
  }
  const base = explicit !== null ? stripBodyEffortFields(body) : body;
  return setBodyEffortField(base, protocol, safeEffort);
}

export function buildAttemptedSummary(attempts: readonly PureLaborAttemptRecord[]): string | undefined {
  if (!attempts.length) return undefined;
  const parts = attempts.map((a) => {
    const tag = a.status ? String(a.status) : a.code || "err";
    return `${a.modelId}@${a.providerName}(${tag})`;
  });
  const joined = parts.join(" -> ");
  return joined.length > 320 ? `${joined.slice(0, 317)}...` : joined;
}

export function computeCascadeAttribution(params: {
  orderedModels?: readonly string[];
  attempts: readonly PureLaborAttemptRecord[];
  winningModelId: string;
}): {
  cascadedFrom?: string;
  cascadeReason?: string;
  attemptedSummary?: string;
} {
  const { orderedModels, attempts, winningModelId } = params;
  const attemptedSummary = buildAttemptedSummary(attempts);
  const primaryModel = orderedModels?.[0] ?? attempts[0]?.modelId;
  if (!primaryModel || primaryModel.toLowerCase() === winningModelId.toLowerCase()) {
    return { ...(attemptedSummary ? { attemptedSummary } : {}) };
  }

  const winningLower = winningModelId.toLowerCase();
  const priorReasons: string[] = [];
  const seenModels = new Set<string>();

  for (const modelId of orderedModels ?? [primaryModel]) {
    const lower = modelId.toLowerCase();
    if (lower === winningLower) break;
    if (seenModels.has(lower)) continue;
    seenModels.add(lower);
    const failedForModel = attempts.filter((a) => a.modelId.toLowerCase() === lower);
    if (!failedForModel.length) {
      priorReasons.push(`${modelId}:no_ready_keys`);
    } else {
      const codes = [...new Set(failedForModel.map((a) => (a.status ? String(a.status) : a.code || "failed")))];
      priorReasons.push(`${modelId}:${codes.join("/")}`);
    }
  }

  const cascadeReason = priorReasons.length ? priorReasons.join("; ").slice(0, 200) : "prior_model_unavailable";
  return {
    cascadedFrom: primaryModel,
    cascadeReason,
    ...(attemptedSummary ? { attemptedSummary } : {}),
  };
}

export function formatPureLaborExhaustedError(params: {
  requestedModel: string;
  orderedModels?: readonly string[];
  attempts: readonly PureLaborAttemptRecord[];
  lastDetail?: string;
}): {
  code: "pure_labor_exhausted";
  message: string;
  attemptedSummary?: string;
} {
  const { requestedModel, orderedModels, attempts, lastDetail } = params;
  const attemptedSummary = buildAttemptedSummary(attempts);
  if (attempts.length === 0) {
    const orderNote = orderedModels?.length ? `（顺延顺序：${orderedModels.join(" → ")}）` : "";
    return {
      code: "pure_labor_exhausted",
      message: `纯苦力池模型「${requestedModel}」当前无可用候选渠道或密钥${orderNote}；已停止请求，绝不自动切换付费订阅。`,
    };
  }
  const tail = lastDetail ? `；最近错误：${lastDetail.slice(0, 160)}` : "";
  return {
    code: "pure_labor_exhausted",
    message: `纯苦力池模型「${requestedModel}」所有候选渠道与顺延模型均已耗尽或失败（${attemptedSummary}）${tail}；已停止请求，绝不自动切换付费订阅。`,
    attemptedSummary,
  };
}

export function resolvePureLaborAutoEfforts(
  poolModels: readonly { id: string }[],
  policy?: ApiKeyGroupPolicy,
  dataDir?: string,
): { efforts: string[]; defaultEffort?: string; topActiveModelId?: string } {
  const merged = new Set<string>();
  const poolByLower = new Map<string, string>();
  for (const m of poolModels) {
    const key = m.id.trim().toLowerCase();
    if (key && !poolByLower.has(key)) poolByLower.set(key, m.id);
    const inferred = inferApiKeyModelEfforts(m.id);
    for (const eff of inferred.efforts) merged.add(eff);
  }
  const efforts = [...merged].sort(
    (a, b) => (EFFORT_RANK.get(a) ?? 99) - (EFFORT_RANK.get(b) ?? 99) || a.localeCompare(b),
  );

  const configuredOrder =
    policy?.modelOrder && policy.modelOrder.length > 0
      ? policy.modelOrder
      : readGatewayPureLaborDefaults(dataDir).modelOrder;

  // Match defaultEffort & protocol to the highest-priority enabled model in the pool.
  let topMatchedModelId: string | undefined;
  let topMatchedConfiguredEffort: string | undefined;
  for (const entry of configuredOrder) {
    const canonical = poolByLower.get(entry.modelId.trim().toLowerCase());
    if (canonical) {
      topMatchedModelId = canonical;
      topMatchedConfiguredEffort = entry.effort?.trim().toLowerCase() || undefined;
      break;
    }
  }
  const activeTopId = topMatchedModelId ?? poolModels[0]?.id;
  if (efforts.length === 0) {
    return { efforts: [], topActiveModelId: activeTopId };
  }
  const activeTopInferred = activeTopId ? inferApiKeyModelEfforts(activeTopId) : { efforts: [] };

  let defaultEffort: string | undefined;
  if (topMatchedConfiguredEffort && activeTopInferred.efforts.includes(topMatchedConfiguredEffort)) {
    defaultEffort = topMatchedConfiguredEffort;
  } else if (activeTopInferred.defaultEffort && efforts.includes(activeTopInferred.defaultEffort)) {
    defaultEffort = activeTopInferred.defaultEffort;
  } else if (efforts.includes("high")) {
    defaultEffort = "high";
  } else {
    defaultEffort = efforts[efforts.length - 1];
  }
  return { efforts, defaultEffort, topActiveModelId: activeTopId };
}

export function buildPureLaborAutoCatalogEntry(params: {
  poolModels: readonly { id: string; contextWindow?: number; requiresNonUsNode: boolean }[];
  dataDir?: string;
  policy?: ApiKeyGroupPolicy;
}): AcpModelDescriptor | null {
  const { poolModels, policy } = params;
  if (!poolModels.length) return null;
  const { efforts, defaultEffort, topActiveModelId } = resolvePureLaborAutoEfforts(poolModels, policy, params.dataDir);
  const topModelId = topActiveModelId ?? poolModels[0].id;
  const inferredProto = inferLennyModelProtocol(formatApiKeyModelId(PURE_LABOR_POOL_PROVIDER_ID, topModelId));
  let maxContext: number | undefined;
  let allNonUs = true;
  for (const m of poolModels) {
    if (m.contextWindow && (!maxContext || m.contextWindow > maxContext)) maxContext = m.contextWindow;
    if (!m.requiresNonUsNode) allNonUs = false;
  }
  return {
    modelId: PURE_LABOR_AUTO_FULL_MODEL_ID,
    name: PURE_LABOR_AUTO_DISPLAY_NAME,
    vendor: "Pure Labor",
    group: "纯苦力按序",
    familyId: PURE_LABOR_AUTO_FULL_MODEL_ID,
    familyName: PURE_LABOR_AUTO_DISPLAY_NAME,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(maxContext ? { contextWindow: maxContext } : {}),
    ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
    apiKeyGroup: "pure_labor",
    ...(allNonUs ? { requiresNonUsNode: true } : {}),
    capabilitySource: "gateway_snapshot",
  };
}

export function buildPureLaborAutoOpenAiEntry(params: {
  poolModels: readonly { id: string; contextWindow?: number }[];
  dataDir?: string;
  policy?: ApiKeyGroupPolicy;
}) {
  const { poolModels, policy } = params;
  if (!poolModels.length) return null;
  const { efforts, defaultEffort, topActiveModelId } = resolvePureLaborAutoEfforts(poolModels, policy, params.dataDir);
  const topModelId = topActiveModelId ?? poolModels[0].id;
  const inferredProto = inferLennyModelProtocol(formatApiKeyModelId(PURE_LABOR_POOL_PROVIDER_ID, topModelId));
  let maxContext: number | undefined;
  for (const m of poolModels) {
    if (m.contextWindow && (!maxContext || m.contextWindow > maxContext)) maxContext = m.contextWindow;
  }
  return {
    id: PURE_LABOR_AUTO_FULL_MODEL_ID,
    object: "model" as const,
    created: 0,
    owned_by: PURE_LABOR_POOL_PROVIDER_ID,
    vendor: "Pure Labor",
    display_name: PURE_LABOR_AUTO_DISPLAY_NAME,
    provider_display_name: "纯苦力池",
    api_key_group: "pure_labor" as const,
    reasoning: efforts.length > 0,
    reasoning_levels: efforts,
    ...(defaultEffort ? { default_effort: defaultEffort } : {}),
    ...(inferredProto === "openai-responses" ? { protocol: inferredProto } : {}),
    ...(maxContext ? { context_window: maxContext } : {}),
  };
}

export function normalizeGroupPolicyUpdate(rawInput: unknown): {
  groupId: string;
  policy: ApiKeyGroupPolicy;
} {
  const parsed = ApiKeyGroupPolicyUpdateInput.parse(rawInput);
  const groupId = parsed.groupId.trim();
  const seen = new Set<string>();
  const modelOrder: Array<{ modelId: string; effort?: string }> = [];
  for (const item of parsed.modelOrder) {
    const cleanId = item.modelId.trim();
    const key = cleanId.toLowerCase();
    if (!cleanId || seen.has(key)) continue;
    seen.add(key);
    const eff = item.effort?.trim().toLowerCase();
    modelOrder.push({ modelId: cleanId, ...(eff ? { effort: eff } : {}) });
  }
  const policy: ApiKeyGroupPolicy = ApiKeyGroupPolicy.parse({
    modelOrder,
    ...(parsed.cascadeEnabled !== undefined ? { cascadeEnabled: parsed.cascadeEnabled } : {}),
    updatedAt: new Date().toISOString(),
  });
  return { groupId, policy };
}
