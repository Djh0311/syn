import type * as P from "../../shared/protocol";
import { EXTERNAL_FORBIDDEN_CREATED_BY } from "../../shared/protocol/core";
import { httpError } from "../db";
import { isInternalMaintenancePrompt, stripTrailingMaintenanceText } from "./replayMaintenanceFilter";

export { EXTERNAL_FORBIDDEN_CREATED_BY };

export interface ClassifyUserItemContext {
  thread?: {
    originKind?: string | null;
    parentThreadId?: string | null;
    botId?: string | null;
  } | null;
  prevItem?: P.TranscriptItem | null;
  itemIndex?: number;
  isLiveInboundTurn?: boolean;
}

const KNOWN_NON_USER_SOURCES = new Set(["mcp", "cli", "schedule", "bot", "room", "feishu"]);

const AUTOMATED_CREATED_BY = new Set([
  "acp_replay_recovery",
  "handoff_auto",
  "handoff_preamble",
  "room_dispatch",
  "harness_closeout_auto",
  "harness_align_docs",
]);

const HANDOFF_SHELL_HEAD_RE = /^从\s+.+\s+接手。/m;
const QUOTE_WRAPPER_START_RE = /^引用对话\s+\S+\s+·/m;
const QUOTE_WRAPPER_BLOCK_RE = /引用对话\s+\S+\s+·[\s\S]*?read_thread[^\n]*/g;

const MODEL_PROBE_PATTERNS: readonly RegExp[] = [
  /^你的知识库截止日期是什么时候[？?]?$/,
  /^请只回复\s*OK[。.]?\s*不要读取、修改或创建任何文件[。.]?$/,
  /^请只回复两个字[：:]\s*正常[。.]?$/,
];

const SUBAGENT_ROLE_BRIEF_RE =
  /^(?:请你作为|你是.{0,48}(?:子代理|复核|盲审|评审|终审|写手)|你作为全新干净的|You are (?:performing a strictly READ-ONLY|an independent))/m;

const RELAY_DIRECTIVE_HEAD_RE =
  /^(?:老板让我转达|【老板授权\s*·|同步.{0,12}拍板|用户已确认\s+.+\s+验收通过，现在进入)/;

function isPureQuoteOnly(item: Extract<P.TranscriptItem, { type: "user" }>): boolean {
  const normalized = item.text.replace(/\r\n/g, "\n").trim();
  if (!QUOTE_WRAPPER_START_RE.test(normalized) || !normalized.includes("read_thread")) return false;
  const marker = "\n\n---\n[用户消息]\n";
  const markerIdx = normalized.lastIndexOf(marker);
  if (markerIdx >= 0) {
    return normalized.slice(markerIdx + marker.length).trim().length === 0;
  }
  const stripped = normalized
    .replace(QUOTE_WRAPPER_BLOCK_RE, "")
    .replace(/(?:^|\n)---\s*(?:\n\[用户消息\])?\s*(?=\n|$)/g, "")
    .trim();
  return stripped.length === 0;
}

function isModelProbePrompt(trimmedText: string): boolean {
  return MODEL_PROBE_PATTERNS.some((pattern) => pattern.test(trimmedText));
}

function resolveChannel(creationSource: string | undefined, fallback: string): string {
  if (creationSource === "user") return "desktop";
  if (creationSource && creationSource.trim()) return creationSource.trim();
  return fallback;
}

export function hasDesktopUiHeader(headers?: Record<string, string | string[] | undefined>): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-syn-desktop-ui") continue;
    if (Array.isArray(value)) return value.some((entry) => entry.trim() === "1");
    return typeof value === "string" && value.trim() === "1";
  }
  return false;
}

function hasNonMainCallerRoleHeader(headers?: Record<string, string | string[] | undefined>): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-syn-caller-role") continue;
    const values = Array.isArray(value) ? value : [value];
    for (const raw of values) {
      if (typeof raw !== "string") continue;
      const clean = raw.trim().toLowerCase();
      if (clean && clean !== "main") return true;
    }
  }
  return false;
}

function hasInternalCapabilityHeader(headers?: Record<string, string | string[] | undefined>): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-syn-internal-capability") continue;
    if (Array.isArray(value)) return value.some((entry) => entry.trim() === "1");
    return typeof value === "string" && value.trim() === "1";
  }
  return false;
}

export function classifyUserTranscriptItem(
  item: P.TranscriptItem,
  ctx?: ClassifyUserItemContext,
): P.UserOriginSummary | null {
  if (item.type !== "user") return null;
  if (item.userOrigin && ctx?.isLiveInboundTurn === undefined) {
    return item.userOrigin.canAuthorize
      ? { ...item.userOrigin, canAuthorize: false }
      : item.userOrigin;
  }

  const source = item.creationSource?.trim() || undefined;
  const createdBy = item.createdBy?.trim() || "";
  const rawText = item.text ?? "";
  const trimmedText = rawText.trim();
  const threadOriginKind = ctx?.thread?.originKind?.trim() || undefined;

  const fallbackChannel =
    threadOriginKind === "schedule" || threadOriginKind === "bot" || threadOriginKind === "room"
      ? threadOriginKind
      : "legacy";
  const makeAutomated = (channel?: string): P.UserOriginSummary => ({
    kind: "automated",
    channel: channel ?? resolveChannel(source, fallbackChannel),
    sourceReliability: "automated",
    canAuthorize: false,
  });
  const makeRelayed = (channel: string, relaySource: string): P.UserOriginSummary => ({
    kind: "relayed",
    channel,
    sourceReliability: "relayed",
    relaySource,
    canAuthorize: false,
  });

  // 1. Automated exclusions (hidden, schedule/room subchannel, internal maintenance, wrappers, probes, subagent briefs)
  if (item.hidden === true) return makeAutomated();
  if (threadOriginKind === "schedule" || threadOriginKind === "room") return makeAutomated(threadOriginKind);
  // Server-trusted room conclusion dispatches to a project assistant or project thread remain relayed (canAuthorize: false).
  if (source === "room" && createdBy === "room_dispatch") {
    return makeRelayed("room", "room_dispatch");
  }
  if (source === "schedule" || source === "bot" || source === "room") return makeAutomated(source);
  if (AUTOMATED_CREATED_BY.has(createdBy) || createdBy.startsWith("schedule:")) return makeAutomated();

  const pureQuote = isPureQuoteOnly(item);
  if (
    isInternalMaintenancePrompt(rawText) ||
    stripTrailingMaintenanceText(rawText, false).stripped ||
    rawText.trimStart().startsWith("【每日晨报项目取材】") ||
    (HANDOFF_SHELL_HEAD_RE.test(rawText) && rawText.includes("【老板全部原话")) ||
    pureQuote ||
    isModelProbePrompt(trimmedText)
  ) {
    return makeAutomated();
  }

  if (
    source !== "user" &&
    (Boolean(ctx?.thread?.parentThreadId) ||
      (ctx?.itemIndex === 0 && SUBAGENT_ROLE_BRIEF_RE.test(rawText)))
  ) {
    return makeAutomated();
  }

  // 2. Relayed messages (preserve relay provenance; never grant direct authorization)
  if (source === "mcp") {
    return makeRelayed("mcp", createdBy || "mcp");
  }
  if (createdBy.startsWith("agent:") || createdBy.startsWith("relay:")) {
    return makeRelayed(resolveChannel(source, "cli"), createdBy);
  }
  if (createdBy === "decision_delivery") {
    return makeRelayed("desktop", "decision_delivery");
  }
  if (source !== "user" && RELAY_DIRECTIVE_HEAD_RE.test(trimmedText)) {
    return makeRelayed(source || "legacy", source || "relay");
  }

  // 3. Direct human-authored prompts
  if (source === "user") {
    return {
      kind: "human_direct",
      channel: "desktop",
      sourceReliability: "verified",
      // Historical transcript reads NEVER carry live authorization; only a live inbound turn may authorize.
      canAuthorize:
        ctx?.isLiveInboundTurn === true &&
        !item.retryOf &&
        createdBy !== "handoff_preamble" &&
        !pureQuote,
    };
  }
  if (source === "cli") {
    return {
      kind: "human_direct",
      channel: "cli",
      sourceReliability: "recovered_legacy",
      canAuthorize: false,
    };
  }
  if (source === undefined) {
    if (threadOriginKind === "bot") return makeAutomated("bot");
    return {
      kind: "human_direct",
      channel: "legacy",
      sourceReliability: "recovered_legacy",
      canAuthorize: false,
    };
  }

  return makeAutomated(source);
}

export function isHumanDirectTranscriptItem(
  item: P.TranscriptItem,
  ctx?: ClassifyUserItemContext,
): item is Extract<P.TranscriptItem, { type: "user" }> {
  return classifyUserTranscriptItem(item, ctx)?.kind === "human_direct";
}

export function isRelayedTranscriptItem(
  item: P.TranscriptItem,
  ctx?: ClassifyUserItemContext,
): item is Extract<P.TranscriptItem, { type: "user" }> {
  return classifyUserTranscriptItem(item, ctx)?.kind === "relayed";
}

export function resolveTrustedInboundSource(params: {
  caller?: string | null;
  requestedSource?: string | null;
  requestedCreatedBy?: string | null;
  defaultBotId?: string | null;
  headers?: Record<string, string | string[] | undefined>;
  viaCapability?: boolean;
}): { creationSource: string; createdBy?: string; canAuthorize: boolean } {
  const caller = params.caller?.trim() || "";
  const reqSource = params.requestedSource?.trim() || undefined;
  const reqCreatedBy = params.requestedCreatedBy?.trim() || undefined;
  if (reqCreatedBy && EXTERNAL_FORBIDDEN_CREATED_BY.has(reqCreatedBy)) {
    throw httpError(400, "系统保留来源不可由外部消息入口指定");
  }
  const defaultBotId = params.defaultBotId?.trim() || undefined;
  const viaCapability = Boolean(params.viaCapability || hasInternalCapabilityHeader(params.headers));
  const desktopUiHeader = !viaCapability && hasDesktopUiHeader(params.headers);
  const explicitNonUserSource =
    reqSource && KNOWN_NON_USER_SOURCES.has(reqSource) ? reqSource : undefined;

  let creationSource: string;
  if (!caller) {
    // In-process direct module calls in unit tests without auth context.
    creationSource = explicitNonUserSource ?? "user";
  } else if (caller === "mcp" || caller === "cli" || caller === "bot" || caller === "feishu") {
    creationSource = caller;
  } else if (caller === "desktop" || caller === "legacy") {
    // Strict monotonic downgrade: never upgrade an explicit non-user source to "user".
    creationSource = explicitNonUserSource ?? "user";
  } else if (caller === "remote") {
    if (viaCapability) {
      creationSource = explicitNonUserSource ?? "cli";
    } else if (desktopUiHeader) {
      creationSource = explicitNonUserSource ?? "user";
    } else {
      creationSource = explicitNonUserSource ?? "cli";
    }
  } else {
    creationSource = explicitNonUserSource ?? "cli";
  }

  const createdBy =
    reqCreatedBy ||
    (creationSource === "bot" || creationSource === "schedule" ? defaultBotId : undefined);

  const isTrustedDesktopCaller =
    !viaCapability &&
    (!caller ||
      caller === "desktop" ||
      caller === "legacy" ||
      (caller === "remote" && desktopUiHeader));
  const canAuthorize =
    isTrustedDesktopCaller &&
    creationSource === "user" &&
    createdBy !== "decision_delivery" &&
    (!createdBy || !AUTOMATED_CREATED_BY.has(createdBy)) &&
    !createdBy?.startsWith("agent:") &&
    !createdBy?.startsWith("relay:");

  return createdBy
    ? { creationSource, createdBy, canAuthorize }
    : { creationSource, canAuthorize };
}

export interface OwnerPersonalActionInput {
  caller?: string | null;
  headers?: Record<string, string | string[] | undefined>;
  viaCapability?: boolean;
  allowUnauthenticatedInProcess?: boolean;
}

/**
 * Fail-closed gate for irreversible owner-only personal actions
 * (token issuance/non-self revoke, one-time high-risk approval/gavel confirm,
 * artifact acceptance, metered/paid permission).
 */
export function isOwnerPersonalActionAuthorized(input: OwnerPersonalActionInput): boolean {
  const caller = input.caller?.trim() || "";
  const viaCapability = Boolean(input.viaCapability || hasInternalCapabilityHeader(input.headers));
  if (viaCapability || hasNonMainCallerRoleHeader(input.headers)) return false;
  if (!caller) return input.allowUnauthenticatedInProcess === true;
  if (caller === "mcp" || caller === "cli" || caller === "bot" || caller === "feishu") return false;
  return (
    resolveTrustedInboundSource({
      caller,
      headers: input.headers,
      viaCapability: false,
    }).canAuthorize === true
  );
}

export function assertOwnerPersonalAction(
  input: OwnerPersonalActionInput,
  actionLabel: string,
  extras?: Record<string, unknown>,
): void {
  if (!isOwnerPersonalActionAuthorized(input)) {
    throw httpError(403, `${actionLabel}仅限本人在桌面端确认`, extras);
  }
}
