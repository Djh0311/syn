import { stripModelPrefixesForCapability } from "./modelEfforts";
import type { CanonicalModelVendor } from "./modelIdentity";

/**
 * L0 pure metadata for practical model role short-tags and low-cost testing tiers.
 * Strictly generic & redacted (no personal identities, hostnames, paths, or private business literals).
 */

export interface ModelRoleTag {
  id: string;
  aliases?: readonly string[];
  vendor: CanonicalModelVendor;
  shortTag: string;
  roles: readonly string[];
  recommendedEffort?: string;
  caution?: string;
  preferPureLabor?: boolean;
  avoidFrontend?: boolean;
}

export interface LowCostTestTier {
  tier: string;
  label: string;
  modelRef: string;
  recommendedEffort?: string;
  sensitiveAllowed: boolean;
  note: string;
}

export interface ModelRoleTagsSummary {
  tags: readonly ModelRoleTag[];
  lowCostTestTiers: readonly LowCostTestTier[];
  sensitivityRule: string;
}

export const MODEL_ROLE_TAGS: readonly ModelRoleTag[] = Object.freeze([
  Object.freeze({
    id: "gpt-6.3-astra",
    aliases: Object.freeze(["gpt-6-3-astra"]),
    vendor: "OpenAI",
    shortTag: "严谨架构与复核，易过度防御需主管裁决",
    roles: Object.freeze(["architecture", "review", "adjudication"]),
    recommendedEffort: "xhigh",
    caution: "复核偏严且容易过度防御，需由主管结合目标甄别真伪后裁决",
  }),
  Object.freeze({
    id: "gpt-6-astra",
    vendor: "OpenAI",
    shortTag: "主力施工与批量测试，非敏感优先纯苦力",
    roles: Object.freeze(["coding", "batch-test"]),
    recommendedEffort: "xhigh",
    caution: "非敏感项目优先走纯苦力池；敏感项目严禁走纯苦力",
    preferPureLabor: true,
  }),
  Object.freeze({
    id: "gpt-6.1-sol",
    aliases: Object.freeze(["gpt-6-1-sol"]),
    vendor: "OpenAI",
    shortTag: "主力施工与批量测试，非敏感优先纯苦力",
    roles: Object.freeze(["coding", "batch-test"]),
    recommendedEffort: "xhigh",
    caution: "非敏感项目优先走纯苦力池；敏感项目严禁走纯苦力",
    preferPureLabor: true,
  }),
  Object.freeze({
    id: "gpt-6.2-sol",
    aliases: Object.freeze(["gpt-6-2-sol"]),
    vendor: "OpenAI",
    shortTag: "自有 Codex 兜底施工",
    roles: Object.freeze(["coding", "fallback-worker"]),
    recommendedEffort: "xhigh",
  }),
  Object.freeze({
    id: "gemini-4-neon",
    vendor: "Google",
    shortTag: "轻主管与编排，需强模型把关",
    roles: Object.freeze(["orchestration", "light-coordinator"]),
    recommendedEffort: "high",
    caution: "复杂架构决策与终验需搭配强模型或跨厂商复核把关",
  }),
  Object.freeze({
    id: "gemini-4-hydrogen",
    vendor: "Google",
    shortTag: "全栈与并行施工主力",
    roles: Object.freeze(["fullstack", "parallel-worker"]),
    recommendedEffort: "high",
  }),
  Object.freeze({
    id: "gemini-4-carbon",
    vendor: "Google",
    shortTag: "只读侦探与深审",
    roles: Object.freeze(["readonly-audit", "deep-review"]),
    recommendedEffort: "high",
  }),
  Object.freeze({
    id: "claude-opus-5-5",
    aliases: Object.freeze(["claude-opus-5.5", "claude-5-5-opus", "claude-5.5-opus"]),
    vendor: "Anthropic",
    shortTag: "均衡稳健，跨厂商复核候选",
    roles: Object.freeze(["coding", "review", "cross-vendor-review"]),
    recommendedEffort: "high",
  }),
  Object.freeze({
    id: "claude-fable-5-2",
    aliases: Object.freeze(["claude-fable-5.2", "claude-5-2-fable", "claude-5.2-fable"]),
    vendor: "Anthropic",
    shortTag: "日常偏弱，不作主力",
    roles: Object.freeze(["fallback-only"]),
    caution: "日常综合表现偏弱，不作为主力施工或复核模型",
  }),
  Object.freeze({
    id: "swe-2-1",
    aliases: Object.freeze(["swe-2.1"]),
    vendor: "Cognition",
    shortTag: "禁碰前端，适合非前端机械杂活与点测",
    roles: Object.freeze(["mechanical-chore", "spot-check"]),
    caution: "严禁触碰前端界面与交互代码，仅适合非前端机械改动与定向点测",
    avoidFrontend: true,
  }),
]);

export const LOW_COST_TEST_TIERS: readonly LowCostTestTier[] = Object.freeze([
  Object.freeze({
    tier: "pure-labor-auto",
    label: "非敏感纯苦力按序池",
    modelRef: "lenny/apikey/pure-labor/auto",
    recommendedEffort: "xhigh",
    sensitiveAllowed: false,
    note: "非敏感项目的批量施工与重复测试首选；敏感项目严格禁止走纯苦力",
  }),
  Object.freeze({
    tier: "gemini-4-neon-low-medium",
    label: "Gemini 4 Neon 低/中思考档",
    modelRef: "gemini-4-neon",
    recommendedEffort: "low|medium",
    sensitiveAllowed: true,
    note: "自有订阅低消耗档位，适合重复验证、轻量编排与敏感项目低成本测试",
  }),
  Object.freeze({
    tier: "free-limited",
    label: "免费/限免模型档位",
    modelRef: "free/* (e.g. opencode/*-free)",
    sensitiveAllowed: false,
    note: "仅用于公开或脱敏样例的冒烟与批量点测，敏感项目禁用",
  }),
]);

export const SENSITIVE_PROJECT_PURE_LABOR_RULE =
  "敏感项目严禁走纯苦力池与免费/公益渠道，仅允许使用自有合规订阅通道。";

function canonicalTagKey(raw: string): string {
  const bare = stripModelPrefixesForCapability(raw)
    .replace(/-(?:off|none|minimal|low|medium|high|xhigh|thinking)$/i, "");
  return bare.replace(/\./g, "-");
}

const ROLE_TAG_INDEX: ReadonlyMap<string, ModelRoleTag> = (() => {
  const map = new Map<string, ModelRoleTag>();
  for (const tag of MODEL_ROLE_TAGS) {
    map.set(canonicalTagKey(tag.id), tag);
    if (tag.aliases) {
      for (const alias of tag.aliases) {
        map.set(canonicalTagKey(alias), tag);
      }
    }
  }
  return map;
})();

/**
 * Looks up the curated practical role tag for a model ID (tolerates routing prefixes,
 * effort/context suffixes, and dot/hyphen version separators).
 */
export function lookupModelRoleTag(modelId: string): ModelRoleTag | undefined {
  if (typeof modelId !== "string" || !modelId.trim()) return undefined;
  const key = canonicalTagKey(modelId);
  const exact = ROLE_TAG_INDEX.get(key);
  if (exact) return exact;
  // Fallback: match when an unstripped channel prefix remains or a date/preview suffix follows.
  const leaf = key.includes("/") ? key.slice(key.lastIndexOf("/") + 1) : key;
  const leafExact = ROLE_TAG_INDEX.get(leaf);
  if (leafExact) return leafExact;
  for (const [k, tag] of ROLE_TAG_INDEX.entries()) {
    if (leaf.startsWith(`${k}-`)) return tag;
  }
  return undefined;
}

/**
 * Returns the compact role-tag & low-cost test tier summary for `gateway_realtime_state`.
 */
export function getModelRoleTagsSummary(): ModelRoleTagsSummary {
  return {
    tags: MODEL_ROLE_TAGS,
    lowCostTestTiers: LOW_COST_TEST_TIERS,
    sensitivityRule: SENSITIVE_PROJECT_PURE_LABOR_RULE,
  };
}
