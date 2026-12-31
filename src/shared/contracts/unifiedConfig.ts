import { z } from "zod";
import {
  KB_DIRECT_WRITE_PROTECTED_DOCS,
  KbWriteMode,
  LennyResumeSettingsSchema,
  PermissionMode,
  ReleaseFeedSettingsSchema,
} from "../protocol/core.js";
import { ProjectToolsDeclaration } from "../protocol/crossProject.js";
import { SynHubCodeModeSettingsSchema } from "./synHubCodeMode.js";
import { SynHubCallerRoleSchema } from "./synHubAuthz.js";

/**
 * Pure L0 contract for Syn Unified Configuration Layer (`<dataDir>/modules/config/`).
 *
 * Design principles (Wave 3 W3-B, strict anti-over-engineering):
 * - 4 clean plaintext JSON logical domains under `revisions/<rev>/` + `global-rules.md`
 * - `CURRENT.json` atomic pointer (old revisions naturally serve as rollback snapshots; rollback creates `rev + 1`)
 * - Strict separation between shared domains (`revisions/<rev>/`) and machine-local config (`local/<machineId>.json`)
 * - Credential references bind `serviceId` + `allowedOrigins`; actual secrets remain sealed in `secretBox.ts`
 * - Simple single-primary-writer model: when primary writer is offline, local config still works, shared writes fail clearly
 */

export const UNIFIED_CONFIG_SCHEMA_VERSION = 1 as const;

export const UNIFIED_CONFIG_DOMAIN_NAMES = [
  "entries-and-connections",
  "roles-and-preferences",
  "permissions",
  "runtime-and-automation",
] as const;

export type UnifiedConfigDomainName = (typeof UNIFIED_CONFIG_DOMAIN_NAMES)[number];

export const PRIMARY_WRITER_OFFLINE_MESSAGE = "主写机离线，待主机在线后再改";

export const UnifiedConfigErrorCodeSchema = z.enum([
  "PRIMARY_WRITER_OFFLINE",
  "PRIMARY_WRITER_REQUIRED",
  "REVISION_CONFLICT",
  "CREDENTIAL_REF_INVALID",
  "PLAINTEXT_SECRET_FORBIDDEN",
  "ROLLBACK_TARGET_NOT_FOUND",
  "CONFIG_WRITE_ROLE_FORBIDDEN",
  "LOCAL_CONFIG_CONTAINS_SHARED_FIELD",
  "INVALID_CONFIG_INPUT",
]);
export type UnifiedConfigErrorCode = z.infer<typeof UnifiedConfigErrorCodeSchema>;

export const UnifiedConfigCallerRoleSchema = SynHubCallerRoleSchema;
export type UnifiedConfigCallerRole = z.infer<typeof UnifiedConfigCallerRoleSchema>;

/**
 * Allowed target origin/endpoint for a credential reference:
 * - http(s) origin/URL (e.g. `https://api.example.com` or `http://127.0.0.1:3450`)
 * - stdio binary scope (e.g. `stdio:notion-mcp`)
 */
export const AllowedOriginSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => {
    if (value.startsWith("stdio:")) {
      return value.length > "stdio:".length && !/\s/.test(value);
    }
    try {
      const parsed = new URL(value);
      return (parsed.protocol === "https:" || parsed.protocol === "http:") && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }, "allowedOrigins 必须为合法的 http(s) 目标地址或 stdio:<id>");

/**
 * Non-secret credential reference stored in plaintext config.
 * Ciphertext MUST live in `secretBox.ts` / `secretStore.ts`, never in `modules/config/`.
 */
export const CredentialRefSchema = z.strictObject({
  refId: z.string().trim().min(1).max(128),
  serviceId: z.string().trim().min(1).max(128),
  secretScope: z.string().trim().min(1).max(128),
  allowedOrigins: z.array(AllowedOriginSchema).min(1).max(32),
  description: z.string().max(240).optional(),
});
export type CredentialRef = z.infer<typeof CredentialRefSchema>;

/** Domain 1: `entries-and-connections.json` */
export const SharedEntryConfigSchema = z.object({
  id: z.string().trim().min(1).max(128),
  enabled: z.boolean().default(true),
  transport: z.enum(["acp", "cli", "http", "sse", "stdio", "plugin"]).optional(),
  label: z.string().max(128).optional(),
  credentialRefId: z.string().trim().min(1).max(128).optional(),
});

export const SharedMcpConnectionConfigSchema = z.object({
  id: z.string().trim().min(1).max(128),
  enabled: z.boolean().default(true),
  transport: z.enum(["http", "sse", "stdio"]).default("http"),
  url: z.string().max(512).optional(),
  description: z.string().max(240).optional(),
  credentialRefId: z.string().trim().min(1).max(128).optional(),
});

export const EntriesAndConnectionsDomainSchema = z.object({
  entries: z.record(z.string(), SharedEntryConfigSchema).default({}),
  mcpConnections: z.record(z.string(), SharedMcpConnectionConfigSchema).default({}),
  credentialRefs: z.record(z.string(), CredentialRefSchema).default({}),
  releaseFeed: ReleaseFeedSettingsSchema.optional(),
  sharedEndpoints: z.record(z.string(), z.string().max(512)).optional(),
});
export type EntriesAndConnectionsDomain = z.infer<typeof EntriesAndConnectionsDomainSchema>;

/** Domain 2: `roles-and-preferences.json` */
export const DEFAULT_PURE_LABOR_MODEL_ORDER = [
  { modelId: "gpt-6.1-sol", effort: "xhigh" },
  { modelId: "gpt-6-astra", effort: "xhigh" },
] as const;
export const FIXED_OWN_SUBSCRIPTION_FALLBACKS = [
  { label: "Gemini 4 Neon", entryId: "agy", modelId: "gemini-4-neon-high", effort: "high", sourceLabel: "自有订阅" },
  { label: "自有 Codex 订阅", entryId: "codex", effort: "xhigh", sourceLabel: "自有 Codex 订阅" },
] as const;

const laborModelId = z.string().trim().min(1).max(256);
const laborEffort = z.string().trim().min(1).max(32);
export const PureLaborFallbackTierSchema = z.object({
  label: z.string().trim().min(1).max(128),
  entryId: z.string().trim().min(1).max(128),
  modelId: laborModelId.optional(),
  effort: laborEffort.optional(),
  sourceLabel: z.string().trim().min(1).max(128).optional(),
});
export const PureLaborDefaultsHotConfigSchema = z.object({
  modelOrder: z.array(z.object({ modelId: laborModelId, effort: laborEffort.optional() })).max(64).optional(),
  primaryModelId: laborModelId.optional(),
  primaryEffort: laborEffort.optional(),
  ownSubscriptionFallbacks: z.array(PureLaborFallbackTierSchema).max(64).optional(),
});

export const RolesAndPreferencesDomainSchema = z.object({
  primaryWriterMachineId: z.string().trim().min(1).max(128).optional(),
  defaultEntryId: z.string().trim().min(1).max(128).optional(),
  defaultModelId: z.string().trim().min(1).max(200).optional(),
  defaultScheduleEntryId: z.string().trim().min(1).max(128).nullable().optional(),
  defaultScheduleModelId: z.string().trim().min(1).max(200).nullable().optional(),
  defaultPermissionMode: PermissionMode.optional(),
  pureLaborDefaults: PureLaborDefaultsHotConfigSchema.optional(),
  projectDefaultAgents: z.record(z.string(), z.string().trim().min(1).max(128)).optional(),
  roles: z
    .record(
      z.string(),
      z.object({
        entryId: z.string().trim().min(1).max(128).optional(),
        modelId: z.string().trim().min(1).max(200).optional(),
        permissionMode: z.enum(["ask", "auto", "bypass"]).optional(),
      }),
    )
    .default({}),
  preferences: z
    .object({
      language: z.string().max(32).optional(),
      morningStaleDays: z.number().int().min(1).max(90).optional(),
      morningDecisionHeading: z.string().max(240).optional(),
      autoArchiveOnSuccess: z.boolean().optional(),
    })
    .default({}),
  modelAliases: z.record(z.string(), z.string().trim().min(1).max(200)).optional(),
});
export type RolesAndPreferencesDomain = z.infer<typeof RolesAndPreferencesDomainSchema>;

/** Domain 3: `permissions.json` */
export const RolePermissionPolicySchema = z.object({
  allowExternalWrite: z.boolean().optional(),
  allowSynLocalWrite: z.boolean().optional(),
});
export type RolePermissionPolicy = z.infer<typeof RolePermissionPolicySchema>;

export const ChannelAutomationPolicySchema = z.object({
  automationAllowed: z.boolean().optional(),
  note: z.string().max(240).optional(),
});
export type ChannelAutomationPolicy = z.infer<typeof ChannelAutomationPolicySchema>;

/** Lightweight group-scoped permission isolation (no heavy RBAC engine). */
export const PermissionGroupSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  /** Bound members: roles (`main`/`subagent`/`schedule`/`room`), bots (`bot:<id>`), projects (`project:<id>`), or `*`. */
  members: z.array(z.string().trim().min(1).max(128)).max(128).default([]),
  /** Allowed resources: entries/accounts (`entry:<id>` / `account:<id>`), MCP services/tools (`mcp:<id>` / `<id>` / `<id>__<tool>`), or `*`. */
  resources: z.array(z.string().trim().min(1).max(160)).max(256).default([]),
  allowRead: z.boolean().default(true),
  allowWrite: z.boolean().default(false),
  allowAutomation: z.boolean().default(false),
  note: z.string().max(240).optional(),
});
export type PermissionGroup = z.infer<typeof PermissionGroupSchema>;

export const DEFAULT_KNOWN_METERED_HOSTS: readonly string[] = [
  "openrouter.ai", "api.openai.com", "openai.com", "api.anthropic.com", "anthropic.com",
  "api.deepseek.com", "deepseek.com", "generativelanguage.googleapis.com", "api.x.ai",
  "api.groq.com", "api.together.xyz", "api.fireworks.ai", "api.mistral.ai", "api.cohere.com",
  "api.perplexity.ai", "api.siliconflow.cn", "api.siliconflow.com", "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com", "ark.cn-beijing.volces.com", "ark.cn-shanghai.volces.com",
  "api.moonshot.cn", "api.moonshot.ai", "api.minimax.chat", "api.minimaxi.com",
  "open.bigmodel.cn", "api.z.ai", "api.stepfun.com", "api.aimlapi.com",
  "openai.azure.com", "aiplatform.googleapis.com", "api.cerebras.ai", "api.deepinfra.com",
];

export const DEFAULT_FAKE_FREE_PATTERNS = ["\\bsuper[-_ ]?balance\\b"] as const;

const BILLING_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const BILLING_IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isValidBillingHost(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (/:\/\/|[\s/@?#*\\]/.test(trimmed) || trimmed.startsWith(".") || trimmed.endsWith(".")) return false;
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!/^\[[0-9a-fA-F:.]+\]$/.test(trimmed)) return false;
    try {
      const parsed = new URL(`http://${trimmed}`);
      return parsed.port === "" && parsed.pathname === "/" && parsed.hostname.startsWith("[");
    } catch {
      return false;
    }
  }
  if (trimmed.includes(":")) {
    if ((trimmed.match(/:/g)?.length ?? 0) < 2 || !/^[0-9a-fA-F:.]+$/.test(trimmed)) return false;
    try {
      const parsed = new URL(`http://[${trimmed}]`);
      return parsed.port === "" && parsed.pathname === "/" && parsed.hostname.startsWith("[");
    } catch {
      return false;
    }
  }
  const labels = trimmed.split(".");
  if (labels.every((label) => /^\d+$/.test(label))) {
    return labels.length === 4 && labels.every((label) => BILLING_IPV4_OCTET_RE.test(label));
  }
  return labels.every((label) => BILLING_HOST_LABEL_RE.test(label));
}

const billingHost = z.string().trim().min(1).max(256).refine(
  isValidBillingHost,
  "主机名必须为纯 hostname（禁止包含协议、端口或路径）",
);
const hostList = z.array(billingHost).max(256);
const fakeFreePattern = z.string().trim().min(1).max(256).refine(pattern => {
  try { new RegExp(pattern, "i"); return true; } catch { return false; }
}, "无效的假免费识别正则");
export const BillingPolicyHotConfigSchema = z.object({
  allowUnpricedPureLaborAuto: z.boolean().default(true),
  knownMeteredHosts: hostList.optional(),
  extraMeteredHosts: hostList.default([]),
  trustedFreeWelfareHosts: hostList.default([]),
  blockedWelfareHosts: hostList.default([]),
  fakeFreePatterns: z.array(fakeFreePattern).max(64).optional(),
});
export type BillingPolicyHotConfigInput = z.input<typeof BillingPolicyHotConfigSchema>;
export type ResolvedBillingPolicyHotConfig = Required<z.output<typeof BillingPolicyHotConfigSchema>>;

export const PermissionsDomainSchema = z.object({
  billingPolicy: BillingPolicyHotConfigSchema.optional(),
  /** Service-level `allowWrite` toggles (shared SSOT, e.g. `{ notion: true, github: false }`) */
  allowWrite: z.record(z.string(), z.boolean()).default({}),
  /**
   * Code Mode write exceptions (entries like `"serviceId"` or `"serviceId__toolId"`).
   * High-risk hard-blocks (spend / external messaging / prod infra / framer publish / syn-local single-step-only)
   * can NEVER be bypassed via this list.
   */
  codeModeWriteExceptions: z.array(z.string().trim().min(1).max(200)).max(128).default([]),
  /** Roles allowed to mutate global shared unified config (defaults strictly to `["main"]`). */
  globalConfigWriteRoles: z.array(UnifiedConfigCallerRoleSchema).min(1).default(["main"]),
  /** Optional per-role write policies for `Syn Hub` (`main | subagent | schedule | room`). */
  rolePolicies: z.partialRecord(UnifiedConfigCallerRoleSchema, RolePermissionPolicySchema).default({}),
  /** Lightweight group permission isolation rules (same-group member + resource + action match; never cross-group). */
  groups: z.array(PermissionGroupSchema).max(64).default([]),
  /** Protected KB documents that forbid direct unreviewed writes (defaults to `KB_DIRECT_WRITE_PROTECTED_DOCS`). */
  protectedKbDocs: z.array(z.string().trim().min(1).max(256)).max(128).optional(),
  /** Uniform per-channel automation permission table (includes Warp without hardcoded discrimination). */
  channelAutomation: z.record(z.string(), ChannelAutomationPolicySchema).optional(),
});
export type PermissionsDomain = z.infer<typeof PermissionsDomainSchema>;

/** Shared infrastructure / fact SSOT entry for lightweight reverse sync to dependent project Harnesses. */
export const SharedFactRecordSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  currentFact: z.string().trim().min(1).max(400),
  staleTerms: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
  updatedAt: z.string().trim().min(1).max(64),
  source: z.string().trim().min(1).max(160),
});
export type SharedFactRecord = z.infer<typeof SharedFactRecordSchema>;

/** Domain 4: `runtime-and-automation.json` */
export const ClaudeThrottleConfigSchema = z
  .object({
    minIntervalMs: z.number(),
    maxPerMinute: z.number(),
    maxPerHour: z.number(),
  })
  .partial();

export const PromptsHotConfigSchema = z.object({
  morningEditorPromptOverride: z.string().max(80_000).optional(),
  morningCardRulesOverride: z.string().max(80_000).optional(),
  morningProjectBriefOverride: z.string().max(80_000).optional(),
  closeoutPromptOverride: z.string().max(80_000).optional(),
  morningPromptFile: z.string().trim().min(1).max(160).optional(),
  morningCardRulesFile: z.string().trim().min(1).max(160).optional(),
  morningProjectBriefFile: z.string().trim().min(1).max(160).optional(),
  closeoutPromptFile: z.string().trim().min(1).max(160).optional(),
});
export type PromptsHotConfig = z.infer<typeof PromptsHotConfigSchema>;

export const BotMaintenanceHotConfigSchema = z.object({
  idleRolloverEnabled: z.boolean().default(false),
  autoSummaryOverwriteMemory: z.boolean().default(false),
  compactTriggerRatio: z.number().min(0.1).max(0.95).default(0.5),
  maxNativeCompacts: z.number().int().min(0).max(2).default(1),
  highWaterRolloverRatio: z.number().min(0.4).max(0.95).default(0.75),
  maxPrevThreadWindows: z.number().int().min(0).max(500).default(0),
});
export type BotMaintenanceHotConfig = z.infer<typeof BotMaintenanceHotConfigSchema>;

export const NotificationsHotConfigSchema = z.object({
  infoTtlDays: z.number().int().min(1).max(365).default(7),
  ownerDecisionNeverExpire: z.boolean().default(true),
  autoClearResolvedFaults: z.boolean().default(true),
});
export type NotificationsHotConfig = z.infer<typeof NotificationsHotConfigSchema>;

export const AiIdeaHighBarConfigSchema = z.object({
  enabled: z.boolean().default(true),
  minWeightScore: z.number().int().min(0).max(100).default(85),
  requireActivePriorityLink: z.boolean().default(true),
  requireHardEvidence: z.boolean().default(true),
  rejectSelfTinkeringPenalty: z.boolean().default(true),
});
export type AiIdeaHighBarConfig = z.infer<typeof AiIdeaHighBarConfigSchema>;

export const EvolutionHotConfigSchema = z.object({
  reworkMinCount: z.number().int().min(1).max(20).default(2),
  aiInferenceArchiveDays: z.number().int().min(1).max(180).default(14),
  aiIdeaHighBar: AiIdeaHighBarConfigSchema.default(() => AiIdeaHighBarConfigSchema.parse({})),
});
export type EvolutionHotConfig = z.infer<typeof EvolutionHotConfigSchema>;

export const KnowledgeRecallHotConfigSchema = z.object({
  includeAllTopicClips: z.boolean().default(true),
  minClipChars: z.number().int().min(0).max(50_000).default(1800),
  maxClipHits: z.number().int().min(0).max(20).default(3),
  maxTotalHits: z.number().int().min(1).max(50).default(8),
  autoDisableZeroCitationDays: z.number().int().min(1).max(365).default(30),
});
export type KnowledgeRecallHotConfig = z.infer<typeof KnowledgeRecallHotConfigSchema>;

export const CliAdaptersHotConfigSchema = z.object({
  verifyRequiredModels: z.record(z.string(), z.array(z.string().trim().min(1).max(128)).max(16)).optional(),
  verifySampleModels: z.record(z.string(), z.array(z.string().trim().min(1).max(128)).max(16)).optional(),
  enabledProviders: z.array(z.string().trim().min(1).max(64)).max(32).default(["factory"]),
  primaryWriterMachineId: z.string().trim().min(1).max(128).optional(),
  adaptersDir: z.string().trim().min(1).max(512).optional(),
});
export type CliAdaptersHotConfig = z.infer<typeof CliAdaptersHotConfigSchema>;

export const RuntimeAndAutomationDomainSchema = z.object({
  /** Compatible with Wave 2 `ProjectToolsDeclaration` (`src/shared/protocol/crossProject.ts`) */
  projectTools: z.record(z.string(), ProjectToolsDeclaration).default({}),
  /** Lightweight shared infrastructure / fact SSOT list (e.g. `colab-a100` -> Tela migration). */
  sharedFacts: z.array(SharedFactRecordSchema).max(128).default([]),
  claudeThrottle: ClaudeThrottleConfigSchema.optional(),
  lennyAutoResume: LennyResumeSettingsSchema.partial().optional(),
  synHubCodeMode: SynHubCodeModeSettingsSchema.partial().optional(),
  prompts: PromptsHotConfigSchema.optional(),
  botMaintenance: BotMaintenanceHotConfigSchema.optional(),
  notifications: NotificationsHotConfigSchema.optional(),
  evolution: EvolutionHotConfigSchema.optional(),
  knowledgeRecall: KnowledgeRecallHotConfigSchema.optional(),
  cliAdapters: CliAdaptersHotConfigSchema.optional(),
  automation: z
    .object({
      missedRunWindowMinutes: z.number().int().min(1).max(1440).optional(),
      morningOrchestratorNode: z.string().trim().min(1).max(128).optional(),
      renewalSyncNode: z.string().trim().min(1).max(128).optional(),
    })
    .default({}),
  backup: z
    .object({
      retentionDays: z.number().int().min(1).max(365).optional(),
    })
    .default({}),
});
export type RuntimeAndAutomationDomain = z.infer<typeof RuntimeAndAutomationDomainSchema>;

export const UnifiedConfigDomainsSchema = z.object({
  "entries-and-connections": EntriesAndConnectionsDomainSchema,
  "roles-and-preferences": RolesAndPreferencesDomainSchema,
  permissions: PermissionsDomainSchema,
  "runtime-and-automation": RuntimeAndAutomationDomainSchema,
});
export type UnifiedConfigDomains = z.infer<typeof UnifiedConfigDomainsSchema>;

export const UnifiedConfigCurrentSchema = z.object({
  schemaVersion: z.literal(UNIFIED_CONFIG_SCHEMA_VERSION).default(UNIFIED_CONFIG_SCHEMA_VERSION),
  currentRev: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
  updatedByMachineId: z.string().trim().min(1).max(128),
  primaryWriterMachineId: z.string().trim().min(1).max(128),
  summary: z.string().max(400).optional(),
  rollbackFromRev: z.number().int().positive().optional(),
});
export type UnifiedConfigCurrent = z.infer<typeof UnifiedConfigCurrentSchema>;

export const UnifiedConfigRevisionMetaSchema = z.object({
  schemaVersion: z.literal(UNIFIED_CONFIG_SCHEMA_VERSION).default(UNIFIED_CONFIG_SCHEMA_VERSION),
  rev: z.number().int().positive(),
  parentRev: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
  updatedByMachineId: z.string().trim().min(1).max(128),
  primaryWriterMachineId: z.string().trim().min(1).max(128),
  summary: z.string().max(400).optional(),
  rollbackFromRev: z.number().int().positive().optional(),
  changedDomains: z.array(z.enum(UNIFIED_CONFIG_DOMAIN_NAMES)).default([]),
  globalRulesUpdated: z.boolean().default(false),
});
export type UnifiedConfigRevisionMeta = z.infer<typeof UnifiedConfigRevisionMetaSchema>;

export const LocalNotificationsConfigSchema = z
  .object({
    desktop: z.boolean(),
    onComplete: z.boolean(),
    onApproval: z.boolean(),
    onError: z.boolean(),
  })
  .partial();

/** Machine-local config (`local/<machineId>.json`) — editable even when primary writer is offline */
export const UnifiedConfigLocalSchema = z.strictObject({
  schemaVersion: z.literal(UNIFIED_CONFIG_SCHEMA_VERSION).default(UNIFIED_CONFIG_SCHEMA_VERSION),
  machineId: z.string().trim().min(1).max(128),
  updatedAt: z.string().min(1),
  cliPaths: z.record(z.string(), z.string().min(1).max(512)).default({}),
  localEndpoints: z.record(z.string(), z.string().min(1).max(512)).default({}),
  projectPaths: z.record(z.string(), z.string().min(1).max(512)).default({}),
  credentialBindings: z.record(z.string(), CredentialRefSchema).default({}),
  notes: z.record(z.string(), z.string().max(512)).default({}),
  kbDir: z.string().trim().min(1).max(512).optional(),
  kbWriteMode: KbWriteMode.optional(),
  kbPublishRemote: z.string().trim().min(1).max(256).optional(),
  theme: z.enum(["system", "light", "dark"]).optional(),
  locale: z.string().trim().min(1).max(64).optional(),
  spotlightShortcut: z.string().trim().min(1).max(120).optional(),
  spotlightEnabled: z.boolean().optional(),
  audioChimes: z.boolean().optional(),
  preventSleepWhileWorking: z.boolean().optional(),
  notifications: LocalNotificationsConfigSchema.optional(),
  claudeOfficialStopped: z.boolean().optional(),
  gatewayPrimaryUrl: z.string().trim().min(1).max(512).optional(),
  gatewayRole: z.enum(["primary", "secondary", "standalone"]).optional(),
  gatewayFallbackTimeoutMs: z.number().int().min(100).max(30000).optional(),
});
export type UnifiedConfigLocal = z.infer<typeof UnifiedConfigLocalSchema>;

export const UnifiedConfigLocalPatchSchema = z.strictObject({
  cliPaths: z.record(z.string(), z.string().min(1).max(512).nullable()).optional(),
  localEndpoints: z.record(z.string(), z.string().min(1).max(512).nullable()).optional(),
  projectPaths: z.record(z.string(), z.string().min(1).max(512).nullable()).optional(),
  credentialBindings: z.record(z.string(), CredentialRefSchema.nullable()).optional(),
  notes: z.record(z.string(), z.string().max(512).nullable()).optional(),
  kbDir: z.string().trim().min(1).max(512).nullable().optional(),
  kbWriteMode: KbWriteMode.nullable().optional(),
  kbPublishRemote: z.string().trim().min(1).max(256).nullable().optional(),
  theme: z.enum(["system", "light", "dark"]).nullable().optional(),
  locale: z.string().trim().min(1).max(64).nullable().optional(),
  spotlightShortcut: z.string().trim().min(1).max(120).nullable().optional(),
  spotlightEnabled: z.boolean().nullable().optional(),
  audioChimes: z.boolean().nullable().optional(),
  preventSleepWhileWorking: z.boolean().nullable().optional(),
  notifications: LocalNotificationsConfigSchema.nullable().optional(),
  claudeOfficialStopped: z.boolean().nullable().optional(),
  gatewayPrimaryUrl: z.string().trim().min(1).max(512).nullable().optional(),
  gatewayRole: z.enum(["primary", "secondary", "standalone"]).nullable().optional(),
  gatewayFallbackTimeoutMs: z.number().int().min(100).max(30000).nullable().optional(),
});
export type UnifiedConfigLocalPatch = z.infer<typeof UnifiedConfigLocalPatchSchema>;

/** SSOT field ownership split for legacy `/api/settings` SafeSettings proxy (0 dual-write). */
export const UNIFIED_CONFIG_SHARED_SETTINGS_KEYS = [
  "defaultAgent",
  "defaultModel",
  "defaultScheduleEntryId",
  "defaultScheduleModelId",
  "defaultPermissionMode",
  "projectDefaultAgents",
  "autoArchiveOnSuccess",
  "claudeThrottle",
  "lennyAutoResume",
  "synHubCodeMode",
] as const;

export const UNIFIED_CONFIG_LOCAL_SETTINGS_KEYS = [
  "kbDir",
  "kbWriteMode",
  "kbPublishRemote",
  "theme",
  "locale",
  "spotlightShortcut",
  "spotlightEnabled",
  "audioChimes",
  "preventSleepWhileWorking",
  "notifications",
  "claudeOfficialStopped",
  "gatewayPrimaryUrl",
  "gatewayRole",
  "gatewayFallbackTimeoutMs",
] as const;

export const UnifiedConfigCommitInputSchema = z.object({
  baseRev: z.number().int().nonnegative(),
  domains: z
    .object({
      "entries-and-connections": EntriesAndConnectionsDomainSchema.optional(),
      "roles-and-preferences": RolesAndPreferencesDomainSchema.optional(),
      permissions: PermissionsDomainSchema.optional(),
      "runtime-and-automation": RuntimeAndAutomationDomainSchema.optional(),
    })
    .optional(),
  globalRulesMd: z.string().max(200_000).optional(),
  summary: z.string().max(400).optional(),
});
export type UnifiedConfigCommitInput = z.input<typeof UnifiedConfigCommitInputSchema>;

export const UnifiedConfigRollbackInputSchema = z.object({
  baseRev: z.number().int().positive(),
  targetRev: z.number().int().positive(),
  summary: z.string().max(400).optional(),
});
export type UnifiedConfigRollbackInput = z.infer<typeof UnifiedConfigRollbackInputSchema>;

export const UnifiedConfigQuerySchema = z.object({
  includeRevisions: z.boolean().default(true),
  includeGlobalRules: z.boolean().default(true),
  machineId: z.string().trim().min(1).max(128).optional(),
});
export type UnifiedConfigQuery = z.infer<typeof UnifiedConfigQuerySchema>;

export function resolveProjectAssistantRoleConfig(domain?: RolesAndPreferencesDomain): { entryId: string; modelId: string } {
  const role = domain?.roles?.["project-assistant"];
  return { entryId: role?.entryId ?? "agy", modelId: role?.modelId ?? "gemini-4-neon-high" };
}

export function resolvePureLaborDefaultsHotConfig(domain?: RolesAndPreferencesDomain) {
  const config = domain?.pureLaborDefaults;
  const modelOrder = config?.modelOrder?.length ? config.modelOrder : DEFAULT_PURE_LABOR_MODEL_ORDER;
  const primaryModel = {
    modelId: config?.primaryModelId ?? modelOrder[0].modelId,
    effort: config?.primaryEffort ?? modelOrder[0].effort ?? DEFAULT_PURE_LABOR_MODEL_ORDER[0].effort,
  };
  const ownSubscriptionFallbacks: z.infer<typeof PureLaborFallbackTierSchema>[] =
    (config?.ownSubscriptionFallbacks ?? FIXED_OWN_SUBSCRIPTION_FALLBACKS).map(tier => ({ ...tier }));
  return { modelOrder: modelOrder.map(entry => ({ ...entry })), primaryModel, ownSubscriptionFallbacks };
}
export type ResolvedPureLaborDefaultsHotConfig = ReturnType<typeof resolvePureLaborDefaultsHotConfig>;

export const normalizeBillingHost = (host: string) => host.toLowerCase().replace(/^[.\s]+|[.\s]+$/g, "");
export function resolveBillingPolicyHotConfig(domain?: PermissionsDomain): ResolvedBillingPolicyHotConfig {
  const config = domain?.billingPolicy;
  const hosts = (items: readonly string[] = []) =>
    [...new Set(items.filter(isValidBillingHost).map(normalizeBillingHost).filter(Boolean))];
  const patterns = (items: readonly string[] = []) =>
    [...new Set(items.map((p) => p.trim()).filter(Boolean))];
  return {
    allowUnpricedPureLaborAuto: config?.allowUnpricedPureLaborAuto ?? true,
    knownMeteredHosts: hosts([...DEFAULT_KNOWN_METERED_HOSTS, ...(config?.knownMeteredHosts ?? [])]),
    extraMeteredHosts: hosts(config?.extraMeteredHosts),
    trustedFreeWelfareHosts: hosts(config?.trustedFreeWelfareHosts),
    blockedWelfareHosts: hosts(config?.blockedWelfareHosts),
    fakeFreePatterns: patterns([...DEFAULT_FAKE_FREE_PATTERNS, ...(config?.fakeFreePatterns ?? [])]),
  };
}

export function resolvePromptsHotConfig(domain?: RuntimeAndAutomationDomain): PromptsHotConfig {
  return PromptsHotConfigSchema.parse(domain?.prompts ?? {});
}

export function resolveBotMaintenanceHotConfig(domain?: RuntimeAndAutomationDomain): BotMaintenanceHotConfig {
  return BotMaintenanceHotConfigSchema.parse(domain?.botMaintenance ?? {});
}

export function resolveNotificationsHotConfig(domain?: RuntimeAndAutomationDomain): NotificationsHotConfig {
  return NotificationsHotConfigSchema.parse(domain?.notifications ?? {});
}

export function resolveEvolutionHotConfig(domain?: RuntimeAndAutomationDomain): EvolutionHotConfig {
  return EvolutionHotConfigSchema.parse(domain?.evolution ?? {});
}

export function resolveKnowledgeRecallHotConfig(domain?: RuntimeAndAutomationDomain): KnowledgeRecallHotConfig {
  return KnowledgeRecallHotConfigSchema.parse(domain?.knowledgeRecall ?? {});
}

export function resolveCliAdaptersHotConfig(domain?: RuntimeAndAutomationDomain): CliAdaptersHotConfig {
  return CliAdaptersHotConfigSchema.parse(domain?.cliAdapters ?? {});
}

export function createDefaultUnifiedConfigDomains(): UnifiedConfigDomains {
  return {
    "entries-and-connections": EntriesAndConnectionsDomainSchema.parse({}),
    "roles-and-preferences": RolesAndPreferencesDomainSchema.parse({}),
    permissions: PermissionsDomainSchema.parse({}),
    "runtime-and-automation": RuntimeAndAutomationDomainSchema.parse({}),
  };
}

const FORBIDDEN_PLAINTEXT_SECRET_KEY_RE =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|auth[_-]?token|cookie|authorization)$/i;

const OBVIOUS_SECRET_VALUE_PATTERNS = [
  /^sk-[A-Za-z0-9_-]{16,}/,
  /^ghp_[A-Za-z0-9]{20,}/,
  /^gho_[A-Za-z0-9]{20,}/,
  /^xox[baprs]-[A-Za-z0-9-]{16,}/,
  /^AIza[0-9A-Za-z_-]{25,}/,
  /^-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

const SENSITIVE_URL_QUERY_PARAM_RE =
  /^(?:token|api_key|apikey|key|secret|access_token|auth|password)$/i;

function findUrlCredentialViolation(raw: string, pathPrefix: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return pathPrefix || "(value)";
  }
  for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
    const trimmedKey = paramKey.trim();
    if (
      (FORBIDDEN_PLAINTEXT_SECRET_KEY_RE.test(trimmedKey) || SENSITIVE_URL_QUERY_PARAM_RE.test(trimmedKey)) &&
      paramVal.trim().length > 0
    ) {
      return `${pathPrefix || "(value)"}?${paramKey}`;
    }
  }
  return null;
}

/**
 * Guardrail ensuring plaintext secrets are never written into `modules/config/*.json`.
 * Returns the offending field path if detected, or `null` when clean.
 */
export function findPlaintextSecretViolation(value: unknown, pathPrefix = ""): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    for (const pattern of OBVIOUS_SECRET_VALUE_PATTERNS) {
      if (pattern.test(trimmed)) return pathPrefix || "(value)";
    }
    const urlViolation = findUrlCredentialViolation(trimmed, pathPrefix);
    if (urlViolation) return urlViolation;
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaintextSecretViolation(value[i], `${pathPrefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (
        FORBIDDEN_PLAINTEXT_SECRET_KEY_RE.test(key) &&
        typeof entry === "string" &&
        entry.trim().length > 0
      ) {
        return nextPath;
      }
      const nested = findPlaintextSecretViolation(entry, nextPath);
      if (nested) return nested;
    }
  }
  return null;
}

function normalizeAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("stdio:")) {
    return trimmed.length > "stdio:".length && !/\s/.test(trimmed) ? trimmed : null;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates strict CredentialRef bindings across shared domains and optional machine-local bindings:
 * 1. Every `[key, ref]` in `credentialRefs` satisfies `key === ref.refId`.
 * 2. Every entry referencing `credentialRefId` resolves to an existing ref with `ref.serviceId === entryId`.
 * 3. Every MCP connection referencing `credentialRefId` resolves to an existing ref with `ref.serviceId === connId`,
 *    includes `stdio:${connId}` when `transport === "stdio"`, and matches `new URL(conn.url).origin` against
 *    normalized `http(s)` origins in `ref.allowedOrigins` when `conn.url` is set.
 * 4. Every `[key, ref]` in `localBindings` satisfies `key === ref.refId`, and when a shared ref with the same
 *    key exists, matches `serviceId` and restricts `allowedOrigins` to a subset of the shared ref's origins.
 */
export function validateCredentialBindings(
  domains: UnifiedConfigDomains,
  localBindings?: Record<string, CredentialRef>,
): string | null {
  const eac = domains["entries-and-connections"];

  for (const [key, ref] of Object.entries(eac.credentialRefs)) {
    const parsed = CredentialRefSchema.safeParse(ref);
    if (!parsed.success) {
      return `credentialRefs["${key}"] 格式无效：${parsed.error.issues[0]?.message ?? "invalid credential ref"}`;
    }
    if (key !== ref.refId) {
      return `credentialRefs["${key}"] 的键名必须与 refId ("${ref.refId}") 一致`;
    }
  }

  for (const [entryId, entry] of Object.entries(eac.entries)) {
    if (entry.id !== entryId) {
      return `entries["${entryId}"] 的键名必须与 id ("${entry.id}") 一致`;
    }
    if (!entry.credentialRefId) continue;
    const ref = eac.credentialRefs[entry.credentialRefId];
    if (!ref) {
      return `entry "${entryId}" 引用的 credentialRefId "${entry.credentialRefId}" 未定义`;
    }
    if (ref.serviceId !== entryId) {
      return `entry "${entryId}" 引用的 credentialRef "${ref.refId}" serviceId ("${ref.serviceId}") 必须等于 "${entryId}"`;
    }
  }

  for (const [connId, conn] of Object.entries(eac.mcpConnections)) {
    if (conn.id !== connId) {
      return `mcpConnections["${connId}"] 的键名必须与 id ("${conn.id}") 一致`;
    }
    if (!conn.credentialRefId) continue;
    const ref = eac.credentialRefs[conn.credentialRefId];
    if (!ref) {
      return `mcpConnection "${connId}" 引用的 credentialRefId "${conn.credentialRefId}" 未定义`;
    }
    if (ref.serviceId !== connId) {
      return `mcpConnection "${connId}" 引用的 credentialRef "${ref.refId}" serviceId ("${ref.serviceId}") 必须等于 "${connId}"`;
    }
    if (conn.transport === "stdio") {
      const expectedStdio = `stdio:${connId}`;
      if (!ref.allowedOrigins.some((o) => o.trim() === expectedStdio)) {
        return `stdio mcpConnection "${connId}" 的 credentialRef "${ref.refId}" 必须在 allowedOrigins 中包含 "${expectedStdio}"`;
      }
    }
    if (typeof conn.url === "string" && conn.url.trim().length > 0) {
      let connOrigin: string;
      try {
        const parsedUrl = new URL(conn.url.trim());
        if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
          return `mcpConnection "${connId}" 的 url 必须为合法的 http(s) 地址`;
        }
        connOrigin = parsedUrl.origin;
      } catch {
        return `mcpConnection "${connId}" 的 url 不是合法 URL`;
      }
      const refHttpOrigins = new Set<string>();
      for (const originRaw of ref.allowedOrigins) {
        if (originRaw.trim().startsWith("stdio:")) continue;
        const norm = normalizeAllowedOrigin(originRaw);
        if (norm) refHttpOrigins.add(norm);
      }
      if (!refHttpOrigins.has(connOrigin)) {
        return `mcpConnection "${connId}" 的实际目标源 "${connOrigin}" 不在 credentialRef "${ref.refId}" 的 allowedOrigins 中`;
      }
    }
  }

  if (localBindings) {
    for (const [key, ref] of Object.entries(localBindings)) {
      const parsed = CredentialRefSchema.safeParse(ref);
      if (!parsed.success) {
        return `local credentialBindings["${key}"] 格式无效：${parsed.error.issues[0]?.message ?? "invalid credential ref"}`;
      }
      if (key !== ref.refId) {
        return `local credentialBindings["${key}"] 的键名必须与 refId ("${ref.refId}") 一致`;
      }
      const sharedRef = eac.credentialRefs[key];
      if (sharedRef) {
        if (ref.serviceId !== sharedRef.serviceId) {
          return `local credentialBindings["${key}"] 的 serviceId ("${ref.serviceId}") 必须与共享凭据引用 ("${sharedRef.serviceId}") 一致`;
        }
        const sharedOrigins = new Set(
          sharedRef.allowedOrigins
            .map((o) => normalizeAllowedOrigin(o))
            .filter((o): o is string => o !== null),
        );
        for (const originRaw of ref.allowedOrigins) {
          const norm = normalizeAllowedOrigin(originRaw);
          if (!norm || !sharedOrigins.has(norm)) {
            return `local credentialBindings["${key}"] 的 allowedOrigins 包含共享引用未授权的目标 "${originRaw}"`;
          }
        }
      }
    }
  }

  return null;
}

export interface UnifiedConfigCommittedView {
  initialized: boolean;
  current: UnifiedConfigCurrent | null;
  domains: UnifiedConfigDomains;
  globalRulesMd: string;
  globalRulesUnavailable?: boolean;
}
