import { z } from "zod";

/**
 * Shared L0 contract for Syn Hub Code Mode (@opencode/codemode@2.5.1 standalone ESM worker):
 * - Three configurable fuses + single-script burst concurrency limit
 * - Zero-maintenance automatic read-only triage + per-service write unlock + high-risk hard block
 * - Service-level & global usage statistics
 * - Worker JSON-RPC over stdio / IPC request & response contracts
 */

export const DEFAULT_SYN_HUB_CODEMODE_LIMITS = {
  timeoutMs: 300_000, // 5 minutes per script execution
  maxToolCalls: 50,
  maxOutputBytes: 36_864, // 36 KB (within 32–40 KB spec)
  maxConcurrentCalls: 6, // single-script burst concurrency cap
} as const;

export const SynHubCodeModeSettingsSchema = z.object({
  timeoutMs: z.number().int().min(5_000).max(1_800_000),
  maxToolCalls: z.number().int().min(1).max(500),
  maxOutputBytes: z.number().int().min(4_096).max(524_288),
  maxConcurrentCalls: z.number().int().min(1).max(32),
});
export type SynHubCodeModeSettings = z.infer<typeof SynHubCodeModeSettingsSchema>;

export function resolveSynHubCodeModeLimits(
  raw?: Partial<SynHubCodeModeSettings> | null,
): SynHubCodeModeSettings {
  const clampInt = (val: unknown, fallback: number, min: number, max: number): number => {
    if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(val)));
  };
  return {
    timeoutMs: clampInt(raw?.timeoutMs, DEFAULT_SYN_HUB_CODEMODE_LIMITS.timeoutMs, 5_000, 1_800_000),
    maxToolCalls: clampInt(raw?.maxToolCalls, DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxToolCalls, 1, 500),
    maxOutputBytes: clampInt(raw?.maxOutputBytes, DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxOutputBytes, 4_096, 524_288),
    maxConcurrentCalls: clampInt(
      raw?.maxConcurrentCalls,
      DEFAULT_SYN_HUB_CODEMODE_LIMITS.maxConcurrentCalls,
      1,
      32,
    ),
  };
}

export const SynHubServiceUsageStatsSchema = z.object({
  findCalls: z.number().int().nonnegative().default(0),
  singleToolCalls: z.number().int().nonnegative().default(0),
  codeModeExecutions: z.number().int().nonnegative().default(0),
  codeModeToolCalls: z.number().int().nonnegative().default(0),
  readOnlyCalls: z.number().int().nonnegative().default(0),
  writeCalls: z.number().int().nonnegative().default(0),
  blockedCalls: z.number().int().nonnegative().default(0),
  lastUsedAt: z.string().optional(),
});
export type SynHubServiceUsageStats = z.infer<typeof SynHubServiceUsageStatsSchema>;

export type CodeModeTriageTier =
  | "readonly_auto"
  | "write_service_allowed"
  | "write_default_single_step"
  | "hard_blocked_high_risk";

export interface CodeModeToolClassification {
  admitted: boolean;
  tier: CodeModeTriageTier;
  isReadOnly: boolean;
  reason?: string;
}

export interface CodeModeCatalogTool {
  fullToolName: string;
  serviceId: string;
  serviceName?: string;
  serviceDescription?: string;
  serviceAllowWrite?: boolean;
  admittedByException?: boolean;
  mutating?: boolean;
  bareToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
}

const READONLY_LEADING_VERBS = new Set([
  "get",
  "list",
  "search",
  "read",
  "query",
  "find",
  "fetch",
  "describe",
  "inspect",
  "check",
  "status",
  "count",
  "view",
  "show",
  "lookup",
  "resolve",
  "probe",
  "ping",
  "whoami",
  "cat",
  "head",
  "tail",
  "diff",
  "explain",
  "analyze",
  "summary",
  "summarize",
  "history",
  "logs",
]);

const STRICT_QUERY_LEADING_VERBS = new Set([
  "get",
  "list",
  "search",
  "read",
  "query",
  "find",
  "fetch",
  "describe",
  "inspect",
  "check",
  "status",
  "count",
  "whoami",
  "view",
  "show",
  "lookup",
  "explain",
]);

const MUTATING_TOKENS = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "drop",
  "destroy",
  "truncate",
  "insert",
  "upsert",
  "patch",
  "put",
  "post",
  "write",
  "edit",
  "modify",
  "mutate",
  "set",
  "reset",
  "send",
  "reply",
  "broadcast",
  "forward",
  "publish",
  "unpublish",
  "deploy",
  "redeploy",
  "rollback",
  "promote",
  "generate",
  "synthesize",
  "clone",
  "dub",
  "render",
  "charge",
  "pay",
  "purchase",
  "buy",
  "execute",
  "run",
  "apply",
  "migrate",
  "start",
  "stop",
  "restart",
  "kill",
  "cancel",
  "approve",
  "reject",
  "merge",
  "push",
  "commit",
  "install",
  "uninstall",
  "import",
  "restore",
  "purge",
  "clean",
  "flush",
  "invalidate",
  "pin",
  "unpin",
  "ban",
  "unban",
  "kick",
  "mute",
  "revoke",
  "rotate",
  "undo",
  "submit",
  "dispatch",
]);

const SPEND_SERVICES = new Set(["elevenlabs", "runway", "higgsfield"]);
const EXTERNAL_MESSAGE_SERVICES = new Set(["resend", "telegram"]);
const PROD_INFRA_SERVICES = new Set(["cloudflare", "railway", "supabase"]);
const PUBLISH_TOKENS = new Set(["publish", "unpublish", "deploy", "redeploy", "promote", "release"]);

const SPEND_ACTION_TOKENS = new Set([
  "speech",
  "tts",
  "animate",
  "upscale",
  "inpaint",
  "outpaint",
  "transform",
  "convert",
  "transcribe",
  "isolate",
  "remix",
  "extend",
  "interpolate",
  "lipsync",
  "sfx",
]);

const SPEND_ACTION_PHRASES = [
  "text_to_speech",
  "speech_to_speech",
  "voice_clone",
  "image_to_video",
  "text_to_video",
  "video_to_video",
  "text_to_image",
  "text_to_sound",
] as const;

const EXTERNAL_MESSAGE_ACTION_TOKENS = new Set([
  "send",
  "reply",
  "broadcast",
  "forward",
  "post",
  "create",
  "delete",
  "remove",
  "update",
  "edit",
  "pin",
  "unpin",
  "ban",
  "unban",
  "kick",
  "mute",
  "dispatch",
  "deliver",
  "notify",
]);

const UNAMBIGUOUS_WRITE_LEADING_VERBS = new Set([
  "delete",
  "drop",
  "destroy",
  "truncate",
  "purge",
  "send",
  "broadcast",
  "deploy",
  "redeploy",
  "publish",
  "unpublish",
  "charge",
  "pay",
  "purchase",
]);

export const SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "gateway_apikey_provider_verify",
  "gateway_apikey_provider_test",
  "gateway_apikey_provider_fetch_models",
  "probe_mcp_connection",
  "agent_updates_check",
  "ops_scan_run",
  "run_tool",
  "start_tool",
  "toolbox.run",
  "toolbox.start",
]);

function normalizeServiceFamily(serviceId: string): string {
  return serviceId
    .trim()
    .toLowerCase()
    .replace(/^(?:mcp-server-|mcp-|server-|service-)+/, "")
    .replace(/(?:-mcp-server|-mcp|-server|-service|-official)+$/, "");
}

function splitToolNameTokens(bareToolName: string): string[] {
  return bareToolName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isStrictHighRiskPureQuery(
  tokens: readonly string[],
  normalizedSnake: string,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | null | undefined,
  extraForbiddenTokens?: ReadonlySet<string>,
  extraForbiddenPhrases?: readonly string[],
): boolean {
  if (annotations?.destructiveHint === true || annotations?.readOnlyHint === false) {
    return false;
  }
  if (tokens.length === 0 || !STRICT_QUERY_LEADING_VERBS.has(tokens[0])) {
    return false;
  }
  if (tokens.some((t) => MUTATING_TOKENS.has(t) || PUBLISH_TOKENS.has(t))) {
    return false;
  }
  if (extraForbiddenTokens && tokens.some((t) => extraForbiddenTokens.has(t))) {
    return false;
  }
  if (extraForbiddenPhrases && extraForbiddenPhrases.some((p) => normalizedSnake.includes(p))) {
    return false;
  }
  return true;
}

export function isToolReadOnlyByHeuristic(input: {
  bareToolName: string;
  serviceId?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
  mutating?: boolean;
}): boolean {
  if (input.mutating === true) return false;
  const ann = input.annotations;
  const bareLower = input.bareToolName.trim().toLowerCase();
  if (SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(bareLower)) return false;
  if (ann?.destructiveHint === true || ann?.readOnlyHint === false) return false;

  const tokens = splitToolNameTokens(input.bareToolName);
  if (tokens.length === 0) return false;
  const normalizedSnake = tokens.join("_");

  if (input.serviceId) {
    const family = normalizeServiceFamily(input.serviceId);
    if (SPEND_SERVICES.has(family)) {
      return isStrictHighRiskPureQuery(tokens, normalizedSnake, ann, SPEND_ACTION_TOKENS, SPEND_ACTION_PHRASES);
    }
    if (EXTERNAL_MESSAGE_SERVICES.has(family)) {
      return isStrictHighRiskPureQuery(tokens, normalizedSnake, ann, EXTERNAL_MESSAGE_ACTION_TOKENS);
    }
    if (PROD_INFRA_SERVICES.has(family)) {
      return isStrictHighRiskPureQuery(tokens, normalizedSnake, ann);
    }
    if (family === "framer" && tokens.some((t) => PUBLISH_TOKENS.has(t))) {
      return false;
    }
  }

  // Never let a mis-annotated readOnlyHint:true disguise unambiguous destructive/publish/spend actions
  if (
    UNAMBIGUOUS_WRITE_LEADING_VERBS.has(tokens[0]) ||
    tokens.some((t) => PUBLISH_TOKENS.has(t)) ||
    SPEND_ACTION_PHRASES.some((p) => normalizedSnake.includes(p))
  ) {
    return false;
  }

  if (ann?.readOnlyHint === true) return true;
  if (tokens.some((t) => MUTATING_TOKENS.has(t))) return false;
  return READONLY_LEADING_VERBS.has(tokens[0]) || (tokens.length >= 2 && READONLY_LEADING_VERBS.has(tokens[tokens.length - 1]));
}

export function classifyToolForCodeMode(input: {
  serviceId: string;
  bareToolName: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
  serviceAllowWrite?: boolean;
  mutating?: boolean;
}): CodeModeToolClassification {
  const family = normalizeServiceFamily(input.serviceId);
  const bareLower = input.bareToolName.trim().toLowerCase();
  const tokens = splitToolNameTokens(input.bareToolName);
  const normalizedSnake = tokens.join("_");

  // 1. syn-local active outbound probes & live LLM blind verification never enter Code Mode loops
  if (family === "syn-local" && SYN_LOCAL_SINGLE_STEP_ONLY_TOOLS.has(bareLower)) {
    if (bareLower === "gateway_apikey_provider_verify") {
      return {
        admitted: false,
        tier: "hard_blocked_high_risk",
        isReadOnly: false,
        reason: `本机能力 ${input.serviceId}__${input.bareToolName} 每次调用都会向外部网关发起真实大模型盲测推理请求（可能消耗额度或费用），硬性禁止进入批量 Code Mode，请改用单步 call_tool 调用。`,
      };
    }
    return {
      admitted: false,
      tier: "write_default_single_step",
      isReadOnly: false,
      reason: `本机主动探测能力 ${input.serviceId}__${input.bareToolName} 不进入批量 Code Mode，请改用单步 call_tool 调用。`,
    };
  }

  // 2. High-risk guardrails evaluated BEFORE generic readOnlyHint:true admission (immune to upstream mis-annotation)
  if (SPEND_SERVICES.has(family)) {
    if (
      input.mutating !== true &&
      isStrictHighRiskPureQuery(tokens, normalizedSnake, input.annotations, SPEND_ACTION_TOKENS, SPEND_ACTION_PHRASES)
    ) {
      return { admitted: true, tier: "readonly_auto", isReadOnly: true };
    }
    return {
      admitted: false,
      tier: "hard_blocked_high_risk",
      isReadOnly: false,
      reason: `服务 ${input.serviceId} 的生成/扣费操作（${input.bareToolName}）涉及真实资金消耗，硬性禁止进入批量 Code Mode，请改用单步 call_tool 逐次调用。`,
    };
  }

  if (EXTERNAL_MESSAGE_SERVICES.has(family)) {
    if (
      input.mutating !== true &&
      isStrictHighRiskPureQuery(tokens, normalizedSnake, input.annotations, EXTERNAL_MESSAGE_ACTION_TOKENS)
    ) {
      return { admitted: true, tier: "readonly_auto", isReadOnly: true };
    }
    return {
      admitted: false,
      tier: "hard_blocked_high_risk",
      isReadOnly: false,
      reason: `服务 ${input.serviceId} 的对外发信操作（${input.bareToolName}）硬性禁止进入批量 Code Mode，防止循环误发，请改用单步 call_tool。`,
    };
  }

  if (PROD_INFRA_SERVICES.has(family)) {
    if (input.mutating !== true && isStrictHighRiskPureQuery(tokens, normalizedSnake, input.annotations)) {
      return { admitted: true, tier: "readonly_auto", isReadOnly: true };
    }
    return {
      admitted: false,
      tier: "hard_blocked_high_risk",
      isReadOnly: false,
      reason: `线上基础设施服务 ${input.serviceId} 的变更/部署操作（${input.bareToolName}）硬性禁止进入批量 Code Mode，请改用单步 call_tool。`,
    };
  }

  if (family === "framer" && tokens.some((t) => PUBLISH_TOKENS.has(t))) {
    return {
      admitted: false,
      tier: "hard_blocked_high_risk",
      isReadOnly: false,
      reason: `Framer 线上发布操作（${input.bareToolName}）硬性禁止进入批量 Code Mode，请改用单步 call_tool。`,
    };
  }

  // 3. Standard services: automatic read-only admission + per-service write unlock
  const readOnly = isToolReadOnlyByHeuristic({
    bareToolName: input.bareToolName,
    serviceId: input.serviceId,
    annotations: input.annotations,
    mutating: input.mutating,
  });

  if (readOnly) {
    return { admitted: true, tier: "readonly_auto", isReadOnly: true };
  }

  if (input.serviceAllowWrite === true && family !== "syn-local") {
    return { admitted: true, tier: "write_service_allowed", isReadOnly: false };
  }

  return {
    admitted: false,
    tier: "write_default_single_step",
    isReadOnly: false,
    reason: `写入类工具 ${input.serviceId}__${input.bareToolName} 默认不进入 Code Mode；请改用单步 call_tool 调用，或在「资源 → MCP」该服务详情中开启「允许该服务写入进入 Code Mode」。`,
  };
}
