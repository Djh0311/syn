import { createApiKeyStreamRedactionGate } from "./apiKeyStreamRedactionGate";
import type { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { publicField } from "../adapters/legacy-magpie/liveFeed";
import { normalizePlan } from "../infra/gateway/ssot";
import { turnPrice } from "../infra/gateway/pricing";
import { assertNotClaudeTeamSource, RedlineBlockedError } from "../infra/gateway/redlineGate";
import { canonicalAgent, isAccountAutoSwitchExcluded, isVendorAutoSwitchEnabled, lockedAccount, readSelector, removed } from "../infra/gateway/selector";
import { hasTombstone, readTombstones } from "../adapters/legacy-magpie/tombstones";
import { isRow, type Row } from "../infra/gateway/storage";
import {
  buildErrorEnvelope, classifyErrorCause, sanitizeAttemptIdentifier, sanitizeCorrelationId,
  sanitizeErrorText, sanitizeOptionalCorrelationId, sanitizePublicErrorEnvelope, type ErrorAttempt, type ErrorCause,
} from "../shared/errorEnvelope";
import { evaluateCandidateEligibility, type LennyProtocolKind } from "../shared/contracts/lenny";
import { isLegacyPluginSource } from "../shared/gatewayVaultProtocol";
import { buildTraceHeaders, extractTraceHeaders, sanitizeTraceId } from "../shared/contracts/trace";
import {
  buildUpstreamPathForChoice,
  detectNativeProtocolEndpoint,
  extractBodyExplicitEffort,
  extractNativeProtocolMeta,
  extractOfferProtocolFromMetadata,
  isCandidateProtocolCompatible,
  isExplicitRequestEffort,
  isPureClientBadRequest,
  resolveAccountModelQuota,
  resolveExplicitRouteEffort,
  resolveScopedSourceQuota,
  translateGatewayRequestBody,
  type NativeProtocolMatch,
} from "./lenny/nativeProtocol";
import { RoutedAccount, type AcpModelDescriptor, type AffinityId, type CapabilitySource, type RoutingStrategyId } from "../shared/protocol";
import { forwardApiKeyChatCompletion, listEnabledApiKeyCatalogModels, listEnabledApiKeyOpenAiModels } from "./apiKeyProviders";
import { parseManualApiKeySelectionHeader } from "./paidBillingGate";
import { createPublicStreamSanitizer } from "../shared/redaction";
import { RenewalPolicyError } from "../shared/renewalOwnership";
import { maskAccountSecrets } from "./accountVault";
import type { AccountsEngine } from "./accountsEngine";
import { resolveOffersForChatRequest } from "./capabilityCatalog";
import { PluginHost, PluginTimeoutError } from "./pluginHost";
import { candidateSlotKey, type Candidate } from "./router";
import { publicReceiptId, upstreamHeaderReceiptIds, usageReceiptFields } from "./usageReceipts";

export const PROVIDER_USAGE_CAPABILITIES: Readonly<Partial<Record<string, boolean>>> = { cursor: false, factory: true, devin: false, warp: false };
const callIdPattern = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const sessionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export interface ProxyHandlerDeps {
  engine: AccountsEngine;
  plugins: PluginHost;
  attribution: AsyncLocalStorage<{ account?: string }>;
  ensureCapabilitiesDiscovered: (force?: boolean) => Promise<unknown>;
  logUsage: (record: Row) => void;
  sendJson: (res: ServerResponse, data: unknown, status?: number) => void;
  firstChunkMs?: number;
  streamIdleMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
}

export function mergeApiKeyCatalogModels(dataDir: string, existing: AcpModelDescriptor[], catalogAvailable: boolean): AcpModelDescriptor[] | null {
  const extra = listEnabledApiKeyCatalogModels(dataDir).map((m) => ({ ...m, isApiKeyModel: true as const }));
  if (!catalogAvailable && !extra.length) return null;
  return [...(catalogAvailable ? existing : []), ...extra];
}

export function mergeApiKeyOpenAiModels(dataDir: string, existing: Array<Record<string, unknown>>) {
  const extra = listEnabledApiKeyOpenAiModels(dataDir);
  return extra.length ? [...existing, ...extra] : existing;
}

type ObservedUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  toolUsePromptTokens?: number;
  totalTokens: number | null;
};

function readUsage(data: unknown): ObservedUsage | "contradicted" | null {
  if (!isRow(data)) return null;
  const responseUsage = isRow(data.response) && isRow(data.response.usage) ? data.response.usage : null;
  const messageUsage = isRow(data.message) && isRow(data.message.usage) ? data.message.usage : null;
  const usageMeta = isRow(data.usageMetadata) ? data.usageMetadata : null;
  const u = isRow(data.usage) ? data.usage : responseUsage ?? messageUsage ?? usageMeta;
  if (!u) return null;
  const isGemini = !isRow(data.usage) && !responseUsage && !messageUsage && Boolean(usageMeta);
  const count = (...values: unknown[]) => values.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ?? null;
  const cacheWriteTokens = isGemini ? null : count(u.cache_creation_input_tokens);
  const reasoningTokens = isGemini ? count(u.thoughtsTokenCount) : null;
  const toolUsePromptTokens = isGemini ? count(u.toolUsePromptTokenCount) : null;
  const channels: ObservedUsage = isGemini
    ? {
        inputTokens: count(u.promptTokenCount),
        outputTokens: count(u.candidatesTokenCount),
        cachedTokens: count(u.cachedContentTokenCount),
        ...(reasoningTokens !== null ? { reasoningTokens } : {}),
        ...(toolUsePromptTokens !== null ? { toolUsePromptTokens } : {}),
        totalTokens: count(u.totalTokenCount),
      }
    : {
        inputTokens: count(u.prompt_tokens, u.input_tokens),
        outputTokens: count(u.completion_tokens, u.output_tokens),
        cachedTokens: count(u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens, u.cache_read_input_tokens),
        ...(cacheWriteTokens !== null ? { cacheWriteTokens } : {}),
        totalTokens: count(u.total_tokens),
      };
  if (channels.totalTokens !== null && channels.inputTokens !== null && channels.outputTokens !== null) {
    const sum = channels.inputTokens + channels.outputTokens;
    if (isGemini) {
      const thoughts = reasoningTokens ?? 0;
      const tools = toolUsePromptTokens ?? 0;
      if (channels.totalTokens < sum || channels.totalTokens > sum + thoughts + tools + (channels.cachedTokens ?? 0)) {
        return "contradicted" as const;
      }
    } else {
      // OpenAI prompt_tokens includes cache; Anthropic input_tokens reports cache read/write separately.
      const separate = u.prompt_tokens === undefined && (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
      if (channels.totalTokens !== sum && (!separate || channels.totalTokens !== sum + (channels.cachedTokens ?? 0) + (cacheWriteTokens ?? 0))) return "contradicted" as const;
    }
  }
  return Object.values(channels).some((v) => v !== null) ? channels : null;
}

// Observe bytes already being forwarded; a large frame disables only usage parsing, never the response.
function usageObserver(sse: boolean, protocol: NativeProtocolMatch["protocol"], upstreamContentType = "") {
  const max = 8 * 1024 * 1024, decoder = new TextDecoder();
  let pending = "", event = "", eventName = "", skip = false, parsedCurrentEvent = false, contradicted = false, flushed = false;
  let sawTerminal = false;
  let separateCache = protocol === "anthropic-messages";
  let streamError: { message: string } | null = null;
  let usage: ObservedUsage | null = null;
  let upstreamReceiptId: string | undefined;
  const expectJsonBody = !sse && (!upstreamContentType || /json/i.test(upstreamContentType));
  const recordStreamError = (msg?: unknown, code?: unknown) => {
    if (streamError) return;
    const codeStr = typeof code === "string" || typeof code === "number" ? String(code).trim() : "";
    const msgStr = typeof msg === "string" ? msg.trim() : "";
    const combined = codeStr && msgStr && !msgStr.includes(codeStr) ? `[${codeStr}] ${msgStr}` : (msgStr || codeStr || "Upstream stream error");
    streamError = { message: combined };
  };
  const isMaxTokensIncompleteReason = (reason: unknown) =>
    typeof reason === "string" && /^(?:max_output_tokens|max_tokens)$/i.test(reason.trim());
  const inspectPayload = (data: unknown, evName: string) => {
    if (!isRow(data)) return;
    const id = data.response?.id ?? data.message?.id ?? data.responseId ?? data.id;
    if (typeof id === "string" && callIdPattern.test(id) && publicField(id) === id) upstreamReceiptId ??= id;
    const type = typeof data.type === "string" ? data.type : "";
    const incompleteReason =
      (isRow(data.response) && isRow(data.response.incomplete_details) ? data.response.incomplete_details.reason : undefined) ??
      (isRow(data.incomplete_details) ? data.incomplete_details.reason : undefined);
    if (
      (evName === "response.incomplete" || type === "response.incomplete" || data.status === "incomplete") &&
      isMaxTokensIncompleteReason(incompleteReason)
    ) {
      sawTerminal = true;
      return;
    }
    if (
      evName === "error" ||
      evName === "response.failed" ||
      evName === "response.incomplete" ||
      type === "error" ||
      type === "response.failed" ||
      type === "response.incomplete" ||
      data.status === "incomplete" ||
      data.status === "failed"
    ) {
      const errObj = isRow(data.error) ? data.error : isRow(data.response) && isRow(data.response.error) ? data.response.error : data;
      recordStreamError(errObj.message ?? incompleteReason ?? type ?? data.status ?? evName, errObj.code ?? errObj.type ?? type ?? data.status ?? evName);
      return;
    }
    if (isRow(data.error)) {
      recordStreamError(data.error.message, data.error.code ?? data.error.type);
      return;
    }
    if (Array.isArray(data.choices) && data.choices.some((c) => isRow(c) && c.finish_reason === "error")) {
      const errChoice = data.choices.find((c) => isRow(c) && c.finish_reason === "error") as Row | undefined;
      recordStreamError(isRow(errChoice?.error) ? errChoice.error.message : "Upstream choice finish_reason=error", "error");
      return;
    }
    if (!sse) { sawTerminal = true; return; }
    if (protocol === "openai-completions") {
      if ((Array.isArray(data.choices) && data.choices.some((c) => isRow(c) && c.finish_reason != null && c.finish_reason !== "error")) || isRow(data.usage)) {
        sawTerminal = true;
      }
    } else if (protocol === "anthropic-messages") {
      if (evName === "message_stop" || type === "message_stop" || ((evName === "message_delta" || type === "message_delta") && isRow(data.delta) && typeof data.delta.stop_reason === "string" && data.delta.stop_reason.length > 0)) {
        sawTerminal = true;
      }
    } else if (protocol === "openai-responses") {
      if (evName === "response.completed" || type === "response.completed") sawTerminal = true;
    } else if (protocol === "google-generative-ai") {
      if (Array.isArray(data.candidates) && data.candidates.some((c) => isRow(c) && c.finishReason != null && c.finishReason !== "")) {
        sawTerminal = true;
      }
    }
  };
  const parse = (text: string, evName = "") => {
    const trimmed = text.trim();
    if (sse && trimmed === "[DONE]") {
      if (protocol === "openai-completions" || protocol === "openai-responses") sawTerminal = true;
      return true;
    }
    try {
      const parsed = JSON.parse(text);
      inspectPayload(parsed, evName);
      const next = readUsage(parsed);
      if (next === "contradicted") { contradicted = true; usage = null; }
      else if (next && !contradicted) {
        const rawUsage = isRow(parsed)
          ? (isRow(parsed.usage) ? parsed.usage : isRow(parsed.message) && isRow(parsed.message.usage) ? parsed.message.usage : null)
          : null;
        if (rawUsage && rawUsage.prompt_tokens === undefined && (rawUsage.cache_read_input_tokens !== undefined || rawUsage.cache_creation_input_tokens !== undefined)) {
          separateCache = true;
        }
        const cacheWriteTokens = next.cacheWriteTokens ?? usage?.cacheWriteTokens;
        const reasoningTokens = next.reasoningTokens ?? usage?.reasoningTokens;
        const toolUsePromptTokens = next.toolUsePromptTokens ?? usage?.toolUsePromptTokens;
        usage = {
          inputTokens: next.inputTokens ?? usage?.inputTokens ?? null,
          outputTokens: next.outputTokens ?? usage?.outputTokens ?? null,
          cachedTokens: next.cachedTokens ?? usage?.cachedTokens ?? null,
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(toolUsePromptTokens !== undefined ? { toolUsePromptTokens } : {}),
          totalTokens: next.totalTokens ?? usage?.totalTokens ?? null,
        };
      }
      return true;
    } catch {
      if (sse && (evName === "error" || evName === "response.failed" || evName === "response.incomplete")) {
        recordStreamError(trimmed || evName, evName);
        return true;
      }
      return false;
    }
  };
  const flushSseEvent = () => {
    const evName = eventName;
    if (!skip && event) {
      parse(event, evName);
    } else if (!skip && evName && !parsedCurrentEvent) {
      if (evName === "error" || evName === "response.failed" || evName === "response.incomplete") recordStreamError(evName, evName);
      else if (protocol === "anthropic-messages" && evName === "message_stop") sawTerminal = true;
      else if (protocol === "openai-responses" && evName === "response.completed") sawTerminal = true;
    }
    skip = false; parsedCurrentEvent = false; event = ""; eventName = "";
  };
  const line = (value: string) => {
    if (value.endsWith("\r")) value = value.slice(0, -1);
    if (!value) { flushSseEvent(); }
    else if (!skip && value.startsWith("event:")) {
      eventName = value.slice(6).trim();
    } else if (!skip && value.startsWith("data:")) {
      const data = value.slice(5).replace(/^ /, "");
      if (!event && (data.trim() === "[DONE]" || (data.startsWith("{") && data.endsWith("}"))) && parse(data, eventName)) {
        parsedCurrentEvent = true;
        return;
      }
      if (event.length + data.length > max) { skip = true; event = ""; }
      else event += (event ? "\n" : "") + data;
    }
  };
  const feed = (text: string) => {
    if (sse) {
      let start = 0;
      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
        if (pending.length + end - start > max) { skip = true; event = ""; }
        else line(pending + text.slice(start, end));
        pending = "";
        start = end + 1;
      }
      text = text.slice(start);
    }
    if (!skip) {
      if (pending.length + text.length > max) { skip = true; pending = ""; event = ""; }
      else pending += text;
    }
  };
  const flushEnd = () => {
    if (!flushed) {
      flushed = true;
      feed(decoder.decode());
      if (sse) { if (pending) line(pending); line(""); }
      else if (!skip && pending) {
        const trimmed = pending.trim();
        if (!parse(pending) && !expectJsonBody && trimmed && !trimmed.startsWith("{") && !trimmed.startsWith("[")) {
          sawTerminal = true;
        }
      }
    }
    return { sawTerminal, streamError };
  };
  return {
    push(chunk: Uint8Array) { feed(decoder.decode(chunk, { stream: true })); },
    get receiptId() { return upstreamReceiptId; },
    flushEnd,
    finish(complete: boolean) {
      if (complete && !flushed) flushEnd();
      if (contradicted) return "contradicted" as const;
      if (
        usage &&
        separateCache &&
        usage.totalTokens === null &&
        usage.inputTokens !== null &&
        usage.outputTokens !== null
      ) {
        return {
          ...usage,
          totalTokens:
            usage.inputTokens +
            usage.outputTokens +
            (usage.cachedTokens ?? 0) +
            (usage.cacheWriteTokens ?? 0),
        };
      }
      return usage;
    },
  };
}

function parseRetryAfterHeaderMs(rawHeader: string | null): number | undefined {
  const trimmed = rawHeader?.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? Math.max(0, parsedDate - Date.now()) : undefined;
}

function extractJsonRetryMs(obj: Record<string, any> | undefined): number | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const directMs = obj.retry_after_ms ?? obj.retryAfterMs;
  if (typeof directMs === "number" && Number.isFinite(directMs) && directMs >= 0) return Math.round(directMs);
  const sec = obj.retry_after ?? obj.retryAfter;
  if (typeof sec === "number" && Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  if (typeof sec === "string" && /^\d+(?:\.\d+)?$/.test(sec.trim())) return Math.round(Number(sec.trim()) * 1000);
  const resetRaw = obj.reset_at ?? obj.resets_at ?? obj.resetAt ?? obj.resetsAt;
  if (typeof resetRaw === "number" && Number.isFinite(resetRaw)) return Math.max(0, Math.round((resetRaw > 1e12 ? resetRaw : resetRaw * 1000) - Date.now()));
  if (typeof resetRaw === "string" && resetRaw.trim()) {
    const parsed = Date.parse(resetRaw.trim());
    if (Number.isFinite(parsed)) return Math.max(0, parsed - Date.now());
  }
  return undefined;
}

async function readUpstreamFailureCause(upstream: Response, httpStatus: number, reportUsage: (usage: ObservedUsage | "contradicted" | null, receiptId?: string) => void, clientSignal?: AbortSignal): Promise<ErrorCause> {
  const HEAD_CAP = 12 * 1024, TAIL_CAP = 2 * 1024, STREAM_SCAN_CAP = 256 * 1024;
  const headerRetryAfterMs = parseRetryAfterHeaderMs(upstream.headers.get("retry-after"));
  let jsonRetryAfterMs: number | undefined, detail = "", upstreamCode: unknown, totalBytes = 0, rawLen = 0;
  let streamInterrupted = false, streamComplete = false, safeHead = "", safeTail = "";
  const rawChunks: Buffer[] = [], decoder = new TextDecoder(), sanitizer = createPublicStreamSanitizer({ extraMask: maskAccountSecrets });
  const rememberSafe = (text: string) => {
    if (!text) return;
    if (safeHead.length < HEAD_CAP) safeHead = (safeHead + text).slice(0, HEAD_CAP);
    safeTail = (safeTail + text).slice(-TAIL_CAP);
  };
  const bodyReader = upstream.body?.getReader();
  const bodyDeadline = bodyReader && setTimeout(() => void bodyReader.cancel().catch(() => {}), 2500);
  const onClientAbort = () => { void bodyReader?.cancel().catch((err) => console.debug("[proxyHandler] error body cancel ignored:", err)); };
  clientSignal?.addEventListener("abort", onClientAbort, { once: true });
  if (clientSignal?.aborted) onClientAbort();
  if (bodyReader && !clientSignal?.aborted) {
    try {
      while (totalBytes < STREAM_SCAN_CAP && !clientSignal?.aborted) {
        const chunk = await bodyReader.read();
        if (chunk.done) { streamComplete = true; break; }
        const buf = Buffer.from(chunk.value);
        if (!buf.length) continue;
        totalBytes += buf.length;
        if (rawLen < STREAM_SCAN_CAP) { rawChunks.push(buf); rawLen += buf.length; }
        rememberSafe(sanitizer.push(decoder.decode(buf, { stream: true })));
      }
    } catch { streamInterrupted = true; }
    finally { clearTimeout(bodyDeadline); clientSignal?.removeEventListener("abort", onClientAbort); void bodyReader.cancel().catch(() => {}); }
  } else { clearTimeout(bodyDeadline); clientSignal?.removeEventListener("abort", onClientAbort); void bodyReader?.cancel().catch((err) => console.debug("[proxyHandler] error body cleanup ignored:", err)); }
  if (streamComplete) { rememberSafe(sanitizer.push(decoder.decode())); rememberSafe(sanitizer.flush()); }

  const raw = Buffer.concat(rawChunks).toString("utf8");
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Record<string, any>;
      reportUsage(readUsage(parsed), publicReceiptId(parsed.response?.id ?? parsed.message?.id ?? parsed.responseId ?? parsed.id));
      const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      const rawCode = errObj?.code ?? errObj?.type;
      if (typeof rawCode === "string" || typeof rawCode === "number") upstreamCode = rawCode;
      jsonRetryAfterMs = extractJsonRetryMs(errObj) ?? extractJsonRetryMs(parsed);
      const msg = errObj?.message ?? (typeof parsed?.error === "string" ? parsed.error : undefined);
      detail = typeof msg === "string" ? sanitizeErrorText(msg, maskAccountSecrets) : safeHead.trim();
    } catch {
      if (!upstreamCode) {
        try {
          const codeMatch = /"(?:code|type)"\s*:\s*("[^"]{1,128}"|-?\d+)/.exec(raw.slice(0, HEAD_CAP));
          if (codeMatch) upstreamCode = JSON.parse(codeMatch[1]);
        } catch { /* ignore partial JSON */ }
      }
      if (totalBytes > HEAD_CAP || streamInterrupted || !streamComplete) {
        const marker = `...[truncated ${totalBytes} bytes${streamInterrupted ? ", stream interrupted" : ""}]...`;
        detail = safeTail && streamComplete && totalBytes <= STREAM_SCAN_CAP ? `${safeHead.trim()}\n${marker}\n${safeTail.trim()}` : `${safeHead.trim()}\n${marker}`;
      } else detail = safeHead.trim();
    }
  }
  const retryAfterMs = jsonRetryAfterMs ?? headerRetryAfterMs;
  const masked = sanitizeErrorText(detail, maskAccountSecrets);
  return classifyErrorCause({
    code: upstreamCode,
    message: masked || (retryAfterMs !== undefined ? `HTTP ${httpStatus} (retry_after_ms=${retryAfterMs})` : `HTTP ${httpStatus}`),
    status: httpStatus, retryAfterMs, source: "upstream", hasUpstreamResponse: true, extraMask: maskAccountSecrets,
  });
}

function sendEnvelopeResponse(sendJson: ProxyHandlerDeps["sendJson"], res: ServerResponse, httpStatus: number, envelope: ErrorCause) {
  sendJson(res, { error: { message: envelope.redactedText, ...(envelope.code !== undefined ? { code: envelope.code } : {}), errorEnvelope: envelope }, errorEnvelope: envelope }, httpStatus);
}

function makeAttemptEntry(provider: string | undefined, account: string | undefined, targetAccountId: string | undefined, cause: ErrorCause, includeSlot = true): ErrorAttempt {
  return {
    source: sanitizeAttemptIdentifier(provider, "gateway", false, maskAccountSecrets),
    accountKey: sanitizeAttemptIdentifier(publicField(account ?? "unknown") || "unknown", "unknown", true, maskAccountSecrets),
    ...(includeSlot ? { attemptedSlot: sanitizeAttemptIdentifier(publicField(targetAccountId ?? "unknown") || "unknown", "unknown", true, maskAccountSecrets) } : {}),
    cause,
  };
}

function readRawStaticCatalogModel(paths: { lennyHome?: string; configHome?: string } | undefined, modelId: string): Row | null {
  const candidates = [
    paths?.lennyHome ? join(paths.lennyHome, "unified-catalog.json") : "",
    paths?.configHome ? join(paths.configHome, "plugins/lenny-subscriptions/catalog.json") : "",
  ].filter(Boolean);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Row;
      const models = Array.isArray(parsed?.models) ? (parsed.models as Row[]) : [];
      const found = models.find((m) => isRow(m) && m.id === modelId);
      if (found) return found;
    } catch (err) {
      console.warn("[proxyHandler] failed to read static catalog capabilities:", err);
    }
  }
  return null;
}

export function createChatProxyHandler(deps: ProxyHandlerDeps) {
  const { engine, plugins, attribution, ensureCapabilitiesDiscovered, sendJson } = deps;

  return async function handleChat(body: Row, req: IncomingMessage, res: ServerResponse, nativeProtoArg?: NativeProtocolMatch) {
    const reqUrl = new URL(req.url ?? "/v1/chat/completions", "http://localhost");
    const nativeProto = nativeProtoArg ?? detectNativeProtocolEndpoint(reqUrl.pathname, reqUrl.search) ?? { protocol: "openai-completions" as const, upstreamPath: "/chat/completions" };
    const protoMeta = extractNativeProtocolMeta(nativeProto, body, req.headers);
    const incomingTrace = extractTraceHeaders(req.headers);
    const provided = incomingTrace.callId ?? req.headers["x-syn-call-id"];
    const callId = sanitizeCorrelationId(typeof provided === "string" && callIdPattern.test(provided) && publicField(provided) === provided ? provided : undefined, undefined, maskAccountSecrets);
    const turnHeader = incomingTrace.turnId ?? req.headers["x-syn-turn-id"];
    const turnId = typeof turnHeader === "string" && callIdPattern.test(turnHeader) && publicField(turnHeader) === turnHeader
      ? sanitizeOptionalCorrelationId(turnHeader, maskAccountSecrets)
      : undefined;
    const runId = incomingTrace.runId ?? sanitizeTraceId(body.runId);
    const threadId = incomingTrace.threadId ?? sanitizeTraceId(body.threadId);
    const reqHeader = req.headers["x-syn-request-id"];
    const requestId =
      (typeof reqHeader === "string" && callIdPattern.test(reqHeader) && publicField(reqHeader) === reqHeader
        ? sanitizeOptionalCorrelationId(reqHeader, maskAccountSecrets)
        : undefined) ?? randomUUID();
    const rawSynSess = Array.isArray(req.headers["x-syn-session-id"]) ? req.headers["x-syn-session-id"][0] : req.headers["x-syn-session-id"];
    const rawLegacySess = Array.isArray(req.headers["x-lenny-session"]) ? req.headers["x-lenny-session"][0] : req.headers["x-lenny-session"];
    const controlledSession = typeof rawSynSess === "string" && rawSynSess.trim() ? sanitizeTraceId(rawSynSess) : sanitizeTraceId(rawLegacySess);
    if (controlledSession) req.headers["x-syn-session-id"] = controlledSession;
    const session = controlledSession ?? body.sessionId;
    const sessionId = typeof session === "string" && sessionIdPattern.test(session) ? session : undefined;
    const sessionKey = typeof session === "string" && session.length > 0 && session.length <= 512
      ? createHash("sha256").update(session).digest("hex") : undefined;
    const gatewayExecutionId = randomUUID();
    const correlation = { synCallId: callId, gatewayExecutionId, callId, requestId, runId, turnId, threadId, sessionId, sessionKey };
    const logUsage = (record: Row) => deps.logUsage({ ...record, ...correlation });
    res.setHeader("X-Syn-Call-Id", callId);
    res.setHeader("X-Syn-Request-Id", requestId);
    if (turnId) res.setHeader("X-Syn-Turn-Id", turnId);
    if (runId) res.setHeader("X-Syn-Run-Id", runId);
    let threadAccountSpec: { raw: string; provider?: string; accountId: string } | undefined;
    const sendGatewayPreflightError = (httpStatus: number, code: string, rawMessage: string) => {
      const envelope = buildErrorEnvelope({ code, message: rawMessage, status: httpStatus, source: "gateway", stage: "gateway_preflight", callId, turnId, extraMask: maskAccountSecrets });
      if (turnId) {
        logUsage({
          t: new Date().toISOString(), callId, turnId, ...(runId ? { runId } : {}),
          model: publicField(protoMeta.requestedModel) ?? "unknown", upstreamModel: null, provider: threadAccountSpec?.provider,
          status: httpStatus, requestObserved: false, complete: false, usage: null,
          error: envelope.redactedText, errorCode: envelope.code, errorEnvelope: envelope,
          attempts: 0, account: threadAccountSpec?.accountId, why: "gateway-preflight", durationMs: 0,
        });
      }
      sendEnvelopeResponse(sendJson, res, httpStatus, envelope);
    };
    const rawThreadAccount = req.headers["x-syn-thread-account"];
    if (Array.isArray(rawThreadAccount)) {
      sendGatewayPreflightError(400, "invalid_thread_account", "Invalid X-Syn-Thread-Account header");
      return;
    }
    if (typeof rawThreadAccount === "string" && rawThreadAccount.trim()) {
      const trimmed = rawThreadAccount.trim();
      const colon = trimmed.indexOf(":");
      if (colon >= 0) {
        const prefix = canonicalAgent(trimmed.slice(0, colon).trim().toLowerCase());
        const rest = trimmed.slice(colon + 1).trim();
        if (!prefix || !rest || !/^[a-z][a-z0-9-]{0,31}$/.test(prefix)) {
          sendGatewayPreflightError(400, "invalid_thread_account", "Invalid X-Syn-Thread-Account header");
          return;
        }
        threadAccountSpec = { raw: trimmed, provider: prefix, accountId: rest };
      } else {
        threadAccountSpec = { raw: trimmed, accountId: trimmed };
      }
    }
    const requestedRawModel = protoMeta.requestedModel;
    if (!requestedRawModel) { sendGatewayPreflightError(404, "model_not_found", "Unknown model"); return; }
    const manualSelectedTarget = parseManualApiKeySelectionHeader(req);
    if (await forwardApiKeyChatCompletion({ dataDir: engine.dataDir, requestedModel: requestedRawModel, body, req, res, sendJson, callId, requestId, turnId, nativeProto, fetchImpl: deps.fetchImpl, firstChunkMs: deps.firstChunkMs, streamIdleMs: deps.streamIdleMs, ...(manualSelectedTarget ? { manualSelectedTarget } : {}), logUsage })) return;

    if (req.headers["x-syn-pure-labor-only"] === "1") {
      sendGatewayPreflightError(403, "pure_labor_route_required", "苦力 Codex 只允许使用纯苦力网关路由");
      return;
    }

    const abort = new AbortController();
    const closed = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", closed);
    await ensureCapabilitiesDiscovered();
    if (abort.signal.aborted) { res.off("close", closed); if (!res.destroyed) res.destroy(); return; }

    const snap = engine.explain(), { routing } = snap;
    const tombstones = readTombstones({ dataDir: engine.dataDir });
    const requested = requestedRawModel.replace(/^custom:magpie\//, "");
    const key = requested.replace(/^lenny(?::model)?\//, "");
    const base = snap.models.find((m) => m.id === requested || (m.key ?? m.id.replace(/^lenny:model\//, "")) === key);
    const bodyExplicitEffort = extractBodyExplicitEffort(body);
    const routeId = base?.routes
      ? ((bodyExplicitEffort && Object.hasOwn(base.routes, bodyExplicitEffort) ? base.routes[bodyExplicitEffort] : undefined) ??
          (Object.hasOwn(base.routes, base.defaultEffort ?? "") ? base.routes[base.defaultEffort ?? ""] : undefined) ??
          Object.values(base.routes)[0])?.replace(/^custom:magpie\//, "")
      : requested;
    const route = snap.routes.get(routeId);

    type ChatCandidate = Candidate & {
      accountKey: string; displayId: string; routeAlias: string | null; effortId: string | null;
      nativeParams: Record<string, unknown>; serviceTier: string | null; contextLength: number | null;
      maxOutputTokens: number | null;
      supportsImage: boolean | null; supportsFast: boolean | null; authState?: string | null;
      accountState?: string | null; held?: boolean; quotaCollectionTimedOut?: boolean;
      remainingPct?: number | null; protocol?: LennyProtocolKind;
    };
    let displayModelId = requested;
    let candidates: ChatCandidate[] = [];

    const canonicalRequest = route ? (route.model.key ?? route.model.id.replace(/^lenny:model\//, "")) : requested;
    const imageRequired = protoMeta.requiresImage;
    const requestedOutputTokens = protoMeta.requiredOutputTokens;
    const findLiveThreadAccount = (source: string, accountId: string): string | undefined => {
      if (hasTombstone(tombstones, source, accountId)) return undefined;
      const acct = snap.accounts.find((a) => a.agent === source && a.user.toLowerCase() === accountId.toLowerCase());
      if (acct) return acct.user;
      const vault = engine.vault.list().find((a) => a.provider === source && a.accountId.toLowerCase() === accountId.toLowerCase());
      if (vault) return vault.accountId;
      return plugins.usageAccountIds(source as CapabilitySource).find((id) => id.toLowerCase() === accountId.toLowerCase());
    };
    let effectiveSnapshot = snap.capabilitySnapshot;
    let effectiveEligibleSlotKeys = snap.eligibleSlotKeys;
    if (threadAccountSpec) {
      const augmented = new Set(snap.eligibleSlotKeys);
      const sourcesWithSpecOffers = new Set<string>();
      for (const o of snap.capabilitySnapshot.offers) {
        if (threadAccountSpec.provider && o.source.toLowerCase() !== threadAccountSpec.provider.toLowerCase()) continue;
        if (o.accountKey.toLowerCase() !== threadAccountSpec.accountId.toLowerCase()) continue;
        if (hasTombstone(tombstones, o.source, o.accountKey)) continue;
        sourcesWithSpecOffers.add(o.source);
        augmented.add(candidateSlotKey(o.source, o.accountKey));
      }
      // A poolRemoved account was skipped by capability discovery; reuse its source's discovered catalog offers only when no offer exists for that account yet.
      const donorBySource = new Map<string, { canonicalId: string; donorAccountKey: string }>();
      for (const o of snap.capabilitySnapshot.offers) {
        if (threadAccountSpec.provider && o.source.toLowerCase() !== threadAccountSpec.provider.toLowerCase()) continue;
        if (sourcesWithSpecOffers.has(o.source) || donorBySource.has(o.source)) continue;
        const canonicalId = findLiveThreadAccount(o.source, threadAccountSpec.accountId);
        if (canonicalId) donorBySource.set(o.source, { canonicalId, donorAccountKey: o.accountKey });
      }
      if (donorBySource.size > 0) {
        const syntheticOffers = snap.capabilitySnapshot.offers.flatMap((o) => {
          const donor = donorBySource.get(o.source);
          if (!donor || o.accountKey !== donor.donorAccountKey) return [];
          augmented.add(candidateSlotKey(o.source, donor.canonicalId));
          return [{ ...o, accountKey: donor.canonicalId }];
        });
        if (syntheticOffers.length > 0) {
          effectiveSnapshot = { ...snap.capabilitySnapshot, offers: [...snap.capabilitySnapshot.offers, ...syntheticOffers] };
        }
      }
      effectiveEligibleSlotKeys = augmented;
    }
    const resolvedRequestedEffort = resolveExplicitRouteEffort({
      requested,
      routeId,
      body,
      routeOffers: route?.offers,
      routeGroup: route?.group,
    });
    const resolved = resolveOffersForChatRequest({
      snapshot: effectiveSnapshot, requestedModel: canonicalRequest,
      requestedEffort: resolvedRequestedEffort,
      requestedServiceTier: typeof body.service_tier === "string" ? body.service_tier : null,
      requiresImage: imageRequired, requiredOutputTokens: requestedOutputTokens,
      eligibleSlotKeys: effectiveEligibleSlotKeys, disabledModels: snap.effectiveDisabledModels,
    });
    const capabilityEvidence = effectiveSnapshot.offers.some((o) =>
      o.displayId === canonicalRequest || o.displayId === requested || o.modelId === canonicalRequest || o.routeAliases.includes(requested) || o.routeAliases.includes(canonicalRequest));
    const staticFallback = !resolved.ok && !capabilityEvidence;
    if (!resolved.ok && !staticFallback) {
      if (resolved.reason === "no_eligible_accounts") sendGatewayPreflightError(503, "no_candidates", resolved.message);
      else sendGatewayPreflightError(404, "model_not_found", resolved.message);
      return;
    }
    if (resolved.ok && resolved.skippedEffort) res.setHeader("X-Syn-Effort-Skipped", encodeURIComponent(resolved.skippedEffort));
    if (staticFallback) {
      const model = route?.model ?? base;
      if (!model || (base?.routes && !route)) {
        sendGatewayPreflightError(404, "model_not_found", `Unknown model: ${requested}`);
        return;
      }
      const offers = route?.offers ?? snap.enabledOffers.get(model.id) ?? [];
      if (!offers.length) { sendGatewayPreflightError(503, "no_candidates", `No active entitled account available for model: ${requested}`); return; }
      displayModelId = model.id;
      const rawStaticModel = readRawStaticCatalogModel(engine.paths, model.id);
      const rawStaticSources = Array.isArray(rawStaticModel?.sources) ? (rawStaticModel.sources as Row[]) : [];
      const liveSelector = readSelector(engine.dataDir);
      candidates = offers.flatMap((offer) => {
        assertNotClaudeTeamSource({ provider: offer.provider });
        if (!isLegacyPluginSource(offer.provider)) {
          return [];
        }
        if (threadAccountSpec?.provider && offer.provider.toLowerCase() !== threadAccountSpec.provider.toLowerCase()) {
          return [];
        }
        const q = snap.quotas.sources.find((s) => s.id === offer.provider);
        const lockedId = threadAccountSpec ? undefined : lockedAccount(liveSelector, offer.provider);
        let targetId = threadAccountSpec?.accountId ?? lockedId;
        if (threadAccountSpec) {
          if (hasTombstone(tombstones, offer.provider, threadAccountSpec.accountId)) return [];
          const matchedAcct = snap.accounts.find((a) => a.agent === offer.provider && a.user.toLowerCase() === threadAccountSpec.accountId.toLowerCase());
          const matchedVault = engine.vault.list().find((a) => a.provider === offer.provider && a.accountId.toLowerCase() === threadAccountSpec.accountId.toLowerCase());
          const matchedPlugin = plugins.usageAccountIds(offer.provider as CapabilitySource).find((id) => id.toLowerCase() === threadAccountSpec.accountId.toLowerCase());
          const inQuota = q?.accounts.some((a) => a.id.toLowerCase() === threadAccountSpec.accountId.toLowerCase());
          if (!inQuota && !matchedAcct && !matchedVault && !matchedPlugin) return [];
          targetId = matchedAcct?.user ?? matchedVault?.accountId ?? matchedPlugin ?? threadAccountSpec.accountId;
        }
        const scopedAccounts = targetId ? (q?.accounts.filter((a) => a.id.toLowerCase() === targetId.toLowerCase()) ?? []) : (q?.accounts ?? []);
        const usable = scopedAccounts.filter((a) => a.available);
        const quota = resolveScopedSourceQuota(offer.provider, scopedAccounts, q?.remainingPct, offer.id);
        const reset = Math.min(...scopedAccounts.flatMap((a) => (a.nextResetAt ? [Date.parse(a.nextResetAt)] : [])));
        const provider = snap.providers.find((p) => p.id === offer.provider);
        const singleAcct = scopedAccounts.length === 1 ? scopedAccounts[0] : undefined;
        const acctRow = targetId ? snap.accounts.find((a) => a.agent === offer.provider && a.user.toLowerCase() === targetId.toLowerCase()) : undefined;
        const vaultRow = targetId ? engine.vault.list().find((a) => a.provider === offer.provider && a.accountId.toLowerCase() === targetId.toLowerCase()) : undefined;
        const rawStaticOffer = rawStaticSources.find((s) => isRow(s) && s.provider === offer.provider && s.id === offer.id);
        const offerRow = { ...(rawStaticOffer ?? {}), ...(offer as Row) } as Row;
        const modelRow = { ...(rawStaticModel ?? {}), ...(model as Row) } as Row;
        const offerModalities = isRow(offerRow.modalities) && Array.isArray(offerRow.modalities.input)
          ? offerRow.modalities.input
          : Array.isArray(offerRow.inputModalities)
            ? offerRow.inputModalities
            : offers.length === 1 && isRow(modelRow.modalities) && Array.isArray(modelRow.modalities.input)
              ? modelRow.modalities.input
              : null;
        const offerSupportsImage = typeof offerRow.supportsImage === "boolean"
          ? offerRow.supportsImage
          : offerModalities
            ? offerModalities.some((m) => String(m).toLowerCase() === "image")
            : typeof offerRow.supports_image === "boolean"
              ? offerRow.supports_image
              : (offers.length === 1 && typeof modelRow.supportsImage === "boolean" ? modelRow.supportsImage : null);
        const rawOfferCtx = offerRow.contextLength ?? offerRow.context ?? offerRow.context_length ?? (offers.length === 1 ? model.context : null);
        const offerContextLength = typeof rawOfferCtx === "number" && Number.isFinite(rawOfferCtx) && rawOfferCtx > 0 ? rawOfferCtx : null;
        const rawOfferOut = offerRow.maxOutputTokens ?? offerRow.max_output_tokens ?? (offers.length === 1 ? (modelRow.maxOutputTokens ?? modelRow.max_output_tokens) : null);
        const offerMaxOutputTokens = typeof rawOfferOut === "number" && Number.isFinite(rawOfferOut) && rawOfferOut > 0 ? rawOfferOut : null;
        const singleAuthExpired = Boolean(
          singleAcct?.needsReauth ||
            acctRow?.needsReauth ||
            acctRow?.needsLogin ||
            acctRow?.lapsed ||
            acctRow?.authState === "expired" ||
            singleAcct?.authState === "expired",
        );
        const singleAuthState = singleAuthExpired ? "expired" : singleAcct?.authState ?? (typeof acctRow?.authState === "string" ? acctRow.authState : undefined);
        const offerEffort = typeof (offer as Row).effort === "string" && String((offer as Row).effort).trim() ? String((offer as Row).effort).trim() : null;
        const requestedBodyEffort = typeof body.reasoning_effort === "string" && body.reasoning_effort.trim() ? body.reasoning_effort.trim() : null;
        const staticEffort = offerEffort ?? requestedBodyEffort;
        const staticNativeParams: Record<string, unknown> = staticEffort && offer.provider !== "warp" ? { reasoning_effort: staticEffort } : {};
        return [{
          source: offer.provider, accountKey: targetId ?? "", displayId: model.key ?? model.id.replace(/^lenny:model\//, ""),
          model: offer.id, routeAlias: route ? requested : null, effort: staticEffort ?? undefined, effortId: staticEffort,
          nativeParams: staticNativeParams, serviceTier: null, contextLength: offerContextLength, maxOutputTokens: offerMaxOutputTokens,
          supportsImage: offerSupportsImage, supportsFast: null,
          authState: singleAuthState,
          accountState: quota.kind === "unlimited" && singleAcct?.state === "exhausted" ? undefined : singleAcct?.state,
          held: Boolean(vaultRow?.held || acctRow?.held),
          quotaCollectionTimedOut: singleAcct?.lastErrorCode === "timeout" || acctRow?.lastErrorCode === "timeout",
          available: quota.kind !== "exhausted" && (threadAccountSpec ? !singleAuthExpired : ((!scopedAccounts.length && !targetId && !routing.poolExcluded?.some((a) => a.provider === offer.provider)) || usable.length > 0 || !!scopedAccounts.some((a) => a.state === "unknown"))),
          remainingPct: quota.remainingPct,
          left: quota.remainingPct ?? undefined,
          protocol: extractOfferProtocolFromMetadata(offerRow),
          hoursToReset: Number.isFinite(reset) ? (reset - Date.now()) / 3600000 : undefined,
          free: (offer as Row).free ?? provider?.free, cost: (offer as Row).cost ?? provider?.cost,
        }];
      });
    } else displayModelId = route?.model.id ?? (resolved.ok ? resolved.displayId : requested);
    if (abort.signal.aborted) { if (!res.destroyed) res.destroy(); return; }

    for (const matched of staticFallback || !resolved.ok ? [] : resolved.candidates) {
      const { offer } = matched;
      assertNotClaudeTeamSource({ provider: offer.source });
      if (!isLegacyPluginSource(offer.source)) continue;
      if (threadAccountSpec) {
        if (threadAccountSpec.provider && offer.source.toLowerCase() !== threadAccountSpec.provider.toLowerCase()) continue;
        if (offer.accountKey.toLowerCase() !== threadAccountSpec.accountId.toLowerCase()) continue;
        if (hasTombstone(tombstones, offer.source, offer.accountKey)) continue;
      }
      const q = snap.quotas.sources.find((s) => s.id === offer.source), provider = snap.providers.find((p) => p.id === offer.source);
      const acct = q?.accounts.find((a) => a.id.toLowerCase() === offer.accountKey.toLowerCase());
      const acctRow = snap.accounts.find((a) => a.agent === offer.source && a.user.toLowerCase() === offer.accountKey.toLowerCase());
      const vaultRow = engine.vault.list().find((a) => a.provider === offer.source && a.accountId.toLowerCase() === offer.accountKey.toLowerCase());
      const quota = resolveAccountModelQuota({ source: offer.source, account: acct, sourceRemainingPct: q?.remainingPct, modelId: offer.modelId });
      const rawAuthExpired = Boolean(
        acct?.needsReauth ||
          acctRow?.needsReauth ||
          acctRow?.needsLogin ||
          acctRow?.lapsed ||
          acctRow?.authState === "expired" ||
          acct?.authState === "expired",
      );
      const authState = rawAuthExpired ? "expired" : acct?.authState ?? (typeof acctRow?.authState === "string" ? acctRow.authState : undefined);
      const resetMs = acct?.nextResetAt ? Date.parse(acct.nextResetAt) : NaN;
      candidates.push({
        source: offer.source, accountKey: offer.accountKey, displayId: offer.displayId, model: offer.modelId,
        routeAlias: route ? requested : matched.routeAlias, effort: matched.effortId ?? undefined, effortId: matched.effortId,
        nativeParams: matched.nativeParams, serviceTier: matched.serviceTier, contextLength: offer.contextLength, maxOutputTokens: offer.maxOutputTokens,
        supportsImage: Array.isArray(offer.inputModalities) ? offer.inputModalities.includes("image") : null,
        supportsFast: Array.isArray(offer.serviceTiers) ? offer.serviceTiers.includes("fast") : null,
        authState,
        accountState: quota.kind === "unlimited" && acct?.state === "exhausted" ? undefined : acct?.state,
        held: Boolean(vaultRow?.held || acctRow?.held),
        quotaCollectionTimedOut: acct?.lastErrorCode === "timeout" || acctRow?.lastErrorCode === "timeout",
        available: quota.kind !== "exhausted" && (acct ? acct.available || acct.state === "unknown" || (Boolean(threadAccountSpec) && acct.state === "off" && !rawAuthExpired) : true),
        remainingPct: quota.remainingPct,
        left: quota.remainingPct ?? undefined,
        protocol: offer.protocol,
        hoursToReset: Number.isFinite(resetMs) ? (resetMs - Date.now()) / 3600000 : undefined,
        free: provider?.free, cost: provider?.cost,
      });
    }
    const nowPreFilter = Date.now();
    const pausedSet = new Set((engine.state.lennyPausedSources ?? []).map((s) => s.toLowerCase()));
    const rawCtxHdr = req.headers["x-syn-required-context"] ?? req.headers["x-syn-min-context"];
    const ctxHdrStr = Array.isArray(rawCtxHdr) ? rawCtxHdr[0] : rawCtxHdr;
    const explicitRequiredContext = typeof ctxHdrStr === "string" && /^\d+$/.test(ctxHdrStr.trim()) && Number(ctxHdrStr.trim()) > 0;
    const hasExplicitInboundProtocol = candidates.some((c) => c.protocol === nativeProto.protocol);
    const requestedOutputCap =
      protoMeta.requiredOutputTokens !== null && protoMeta.requiredOutputTokens > 0
        ? protoMeta.requiredOutputTokens
        : null;
    const hasOutputCapMatch =
      requestedOutputCap !== null &&
      candidates.some((c) => c.maxOutputTokens === null || c.maxOutputTokens >= requestedOutputCap);
    const prefiltered = candidates.filter((c) => {
      if (!isCandidateProtocolCompatible(c.protocol, nativeProto.protocol, hasExplicitInboundProtocol)) return false;
      if (
        hasOutputCapMatch &&
        requestedOutputCap !== null &&
        typeof c.maxOutputTokens === "number" &&
        c.maxOutputTokens > 0 &&
        requestedOutputCap > c.maxOutputTokens
      ) {
        return false;
      }
      if (threadAccountSpec && c.accountKey && hasTombstone(tombstones, c.source, c.accountKey)) return false;
      const cb = engine.circuitBreaker.getCooldownState({ source: c.source, accountId: c.accountKey || undefined, modelId: c.model, nowMs: nowPreFilter });
      const excluded = Boolean(c.accountKey && routing.poolExcluded?.some((x) => x.provider.toLowerCase() === c.source.toLowerCase() && x.account.toLowerCase() === c.accountKey.toLowerCase()));
      const effectiveAccountState = threadAccountSpec && c.accountState === "off" ? undefined : c.accountState;
      return evaluateCandidateEligibility({
        source: c.source, accountId: c.accountKey || undefined, modelId: c.model, nowMs: nowPreFilter,
        held: c.held,
        removed: threadAccountSpec ? false : excluded,
        pausedSource: threadAccountSpec ? false : pausedSet.has(c.source.toLowerCase()), cooldownUntilMs: cb.cooldownUntilMs, probeAllowed: cb.probeAllowed,
        authState: c.authState, accountState: effectiveAccountState, remainingPct: c.remainingPct, quotaCollectionTimedOut: c.quotaCollectionTimedOut,
        requiresImage: imageRequired, supportsImage: c.supportsImage,
        requiresContextLength: protoMeta.requiresContextLength, contextLength: c.contextLength,
        requireVerifiedCapabilities: staticFallback, explicitRequiredContext,
        requiresFast: body.service_tier === "fast", supportsFast: c.supportsFast, allowApiKeyPool: false,
      }).eligible;
    });
    if (candidates.length > 0 && prefiltered.length === 0) {
      sendGatewayPreflightError(503, "no_candidates", `No eligible candidate satisfies model/capability/cooldown requirements for: ${sanitizeErrorText(requested, maskAccountSecrets)}`);
      return;
    }
    candidates = prefiltered;
    if (threadAccountSpec && !candidates.length) {
      sendGatewayPreflightError(
        503,
        "no_candidates",
        `指定对话账号 ${sanitizeErrorText(threadAccountSpec.raw, maskAccountSecrets)} 不可用或不支持当前模型，已禁止跨账号切号`,
      );
      return;
    }

    const ctx = {
      session,
      turn: turnId ?? (req.headers["x-lenny-turn"] as string) ?? body.turnId,
    };
    const affinity = ((engine.state.affinityConfigured ?? !!engine.state.affinity) ? engine.state.affinity : (route?.group.affinity ?? (route ? "" : routing.lenny.affinity))) as AffinityId;
    const groupKey = route ? routeId : displayModelId;
    const ranked = engine.router.rank(groupKey, candidates, (engine.state.routing.lenny ?? route?.group.routing ?? route?.group.strategy ?? (route ? "" : routing.lenny.routing)) as RoutingStrategyId, affinity, ctx);
    // Intra-source account-first failover ordering: exhaust all eligible accounts of top-ranked source before crossing to the next source.
    const sourceOrder: string[] = [];
    for (const c of ranked) if (!sourceOrder.includes(c.source)) sourceOrder.push(c.source);
    if (engine.state.lennyChannelOrder?.length) {
      const chOrder = engine.state.lennyChannelOrder;
      sourceOrder.sort((a, b) => {
        const ia = chOrder.indexOf(a);
        const ib = chOrder.indexOf(b);
        if (ia >= 0 && ib >= 0) return ia - ib;
        if (ia >= 0) return -1;
        if (ib >= 0) return 1;
        return 0;
      });
    }
    const orderedChoices: ChatCandidate[] = [];
    const seenSlot = new Set<string>();
    for (const src of sourceOrder) {
      for (const c of ranked) {
        if (c.source !== src) continue;
        const sk = `${candidateSlotKey(c.source, c.accountKey)}::${c.model}`;
        if (!seenSlot.has(sk)) { seenSlot.add(sk); orderedChoices.push(c); }
      }
    }
    const selector = readSelector(engine.dataDir);
    const primaryChoice = orderedChoices[0];
    const autoSwitchFilteredChoices =
      !threadAccountSpec && primaryChoice
        ? orderedChoices.filter((candidate, idx) => {
            if (idx === 0) return true;
            if (!isVendorAutoSwitchEnabled(selector, primaryChoice.source) && candidate.source === primaryChoice.source) {
              return false;
            }
            if (!isVendorAutoSwitchEnabled(selector, candidate.source)) {
              return false;
            }
            if (candidate.accountKey && isAccountAutoSwitchExcluded(selector, candidate.source, candidate.accountKey)) {
              return false;
            }
            return true;
          })
        : orderedChoices;
    const requestedAttemptsRaw = req.headers["x-syn-max-attempts"];
    const requestedAttempts = typeof requestedAttemptsRaw === "string" && /^\d+$/.test(requestedAttemptsRaw) ? Math.max(1, Math.min(32, Number(requestedAttemptsRaw))) : undefined;
    const maxAttempts = req.headers["x-syn-no-failover"] === "1" || Boolean(threadAccountSpec) ? 1 : Math.max(1, Math.min(deps.maxAttempts ?? 6, requestedAttempts ?? deps.maxAttempts ?? 6));
    const choices = autoSwitchFilteredChoices.slice(0, maxAttempts), start = Date.now();
    let account: string | undefined, failoverFrom: string | undefined, provider: string | undefined;
    let upstreamModel: string | null = null, finalDecision: RoutedAccount | undefined, observed: ReturnType<typeof usageObserver> | undefined;
    let complete = false, status = 503, attempts = 0, terminalClientBadRequest = false;
    let terminalError: ErrorCause | undefined;
    const failedAttempts: ErrorAttempt[] = [];
    const upstreamAttempts: Row[] = [];

    try {
      for (const choice of choices) {
        const targetAccountId = choice.accountKey || undefined;
        const attemptNow = Date.now();
        const cbState = engine.circuitBreaker.getCooldownState({ source: choice.source, accountId: targetAccountId, modelId: choice.model, nowMs: attemptNow });
        const liveElig = evaluateCandidateEligibility({
          source: choice.source, accountId: targetAccountId, modelId: choice.model, nowMs: attemptNow,
          held: choice.held,
          pausedSource: threadAccountSpec ? false : pausedSet.has(choice.source.toLowerCase()), cooldownUntilMs: cbState.cooldownUntilMs, probeAllowed: cbState.probeAllowed,
          authState: choice.authState, accountState: threadAccountSpec && choice.accountState === "off" ? undefined : choice.accountState, remainingPct: choice.remainingPct, quotaCollectionTimedOut: choice.quotaCollectionTimedOut,
          requiresImage: imageRequired, supportsImage: choice.supportsImage,
          requiresContextLength: protoMeta.requiresContextLength, contextLength: choice.contextLength,
          requiresFast: body.service_tier === "fast", supportsFast: choice.supportsFast, allowApiKeyPool: false,
        });
        if (!liveElig.eligible) continue;
        if (
          !threadAccountSpec &&
          attempts >= 1 &&
          (() => {
            const liveSelector = readSelector(engine.dataDir);
            return (
              (primaryChoice &&
                !isVendorAutoSwitchEnabled(liveSelector, primaryChoice.source) &&
                choice.source === primaryChoice.source) ||
              !isVendorAutoSwitchEnabled(liveSelector, choice.source) ||
              Boolean(targetAccountId && isAccountAutoSwitchExcluded(liveSelector, choice.source, targetAccountId))
            );
          })()
        ) {
          continue;
        }
        if (liveElig.probeOnly && !engine.circuitBreaker.tryAcquireProbe({ source: choice.source, accountId: targetAccountId, modelId: choice.model, nowMs: attemptNow })) {
          continue;
        }
        const attemptStart = Date.now(), deadline = new AbortController();
        let timer = setTimeout(() => deadline.abort(), deps.firstChunkMs ?? 300000);
        const signal = AbortSignal.any([abort.signal, deadline.signal]);
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, rejectRequest!: (reason: unknown) => void;
        let streamGate: ReturnType<typeof createApiKeyStreamRedactionGate> | undefined;
        const interrupted = new Promise<never>((_, reject) => { rejectRequest = reject; });
        const cancelReader = () => { rejectRequest(signal.reason); void reader?.cancel().catch(() => {}); };
        signal.addEventListener("abort", cancelReader, { once: true });
        let usageAttempt: Row | undefined;
        let attemptObserved: ReturnType<typeof usageObserver> | undefined;
        try {
          signal.throwIfAborted();
          if (targetAccountId) {
            const liveSelector = readSelector(engine.dataDir), liveLocked = lockedAccount(liveSelector, choice.source);
            if (!threadAccountSpec && liveLocked && targetAccountId.toLowerCase() !== liveLocked.toLowerCase()) continue;
            const liveVault = engine.vault.list().find((a) => a.provider === choice.source && a.accountId.toLowerCase() === targetAccountId.toLowerCase());
            const externalLive = plugins.usageAccountIds(choice.source as CapabilitySource).some((id) => id.toLowerCase() === targetAccountId.toLowerCase());
            const isTombstoned = hasTombstone(readTombstones({ dataDir: engine.dataDir }), choice.source, targetAccountId);
            if (
              isTombstoned ||
              (!liveVault && !externalLive) ||
              (liveVault && liveVault.held) ||
              (!threadAccountSpec && (removed(liveSelector, choice.source, targetAccountId) || (liveVault && liveVault.on === false)))
            ) continue;
            if (abort.signal.aborted) throw abort.signal.reason;
          }
          if (attempts) failoverFrom = account ?? provider;
          attempts++; account = undefined; provider = choice.source; upstreamModel = publicField(choice.model);
          res.setHeader("X-Syn-Source", encodeURIComponent(provider));
          res.setHeader("X-Syn-Account", "unknown");
          res.setHeader("X-Syn-Account-Why", threadAccountSpec ? "thread-account-override" : attempts > 1 ? "failover" : "routing-strategy");
          if (failoverFrom) res.setHeader("X-Syn-Failover-From", encodeURIComponent(failoverFrom));
          const routeAccount: { account?: string } = {};
          const explicitRequestEffort = isExplicitRequestEffort({
            requested,
            routeId,
            body,
            routeOffers: route?.offers,
            routeGroup: route?.group,
            routeAlias: choice.routeAlias,
            effortId: choice.effortId,
          });
          const translatedBody = translateGatewayRequestBody({
            protocol: nativeProto.protocol,
            source: choice.source,
            model: choice.model,
            body,
            effortId: choice.effortId,
            nativeParams: choice.nativeParams,
            serviceTier: choice.serviceTier,
            explicitEffort: explicitRequestEffort,
            usageCapable: Boolean(PROVIDER_USAGE_CAPABILITIES[choice.source]),
          });
          const forwardHeaders: Record<string, string> = {};
          if (nativeProto.protocol === "anthropic-messages") {
            for (const headerName of ["anthropic-version", "anthropic-beta"] as const) {
              const rawHeader = req.headers[headerName];
              const joined = Array.isArray(rawHeader) ? rawHeader.join(", ") : rawHeader;
              const clean = typeof joined === "string" ? joined.trim() : "";
              if (clean && clean.length <= 1024 && !/[\r\n\0]/.test(clean)) {
                forwardHeaders[headerName] = clean;
              }
            }
          }
          const requestMeta = {
            protocol: nativeProto.protocol,
            upstreamPath: buildUpstreamPathForChoice(nativeProto, choice.model),
            ...(Object.keys(forwardHeaders).length ? { forwardHeaders } : {}),
            traceHeaders: buildTraceHeaders({
              callId, runId, turnId,
              sessionId: typeof ctx.session === "string" ? ctx.session : undefined,
              threadId,
            }),
          };
          usageAttempt = { ...correlation, provider, account: targetAccountId, upstreamModel, effort: extractBodyExplicitEffort(translatedBody),
            status: 502, t: new Date().toISOString() };
          upstreamAttempts.push(usageAttempt);
          const upstream = await Promise.race([
            interrupted,
            attribution.run(routeAccount, () => plugins.request(choice.source, choice.model, translatedBody, ctx.session, signal, targetAccountId, requestMeta)),
          ]);
          account = routeAccount.account ?? targetAccountId;
          const metadata = account && engine.vault.list().find(row => row.provider === choice.source && row.accountId === account);
          const tier = metadata ? normalizePlan(metadata.plan ?? metadata.subscriptionType).planTier : "unknown";
          usageAttempt.billingMode = tier === "free" ? "free" : tier === "unknown" ? "unknown" : "subscription";
          res.setHeader("X-Syn-Account", encodeURIComponent(account ?? "unknown"));
          res.setHeader("X-Syn-Snapshot-Version", snap.capabilitySnapshot.snapshotVersion);
          status = upstream.status;
          Object.assign(usageAttempt, { account, status });
          Object.assign(usageAttempt, usageReceiptFields(undefined, upstreamHeaderReceiptIds(upstream.headers)));
          if (!upstream.ok) {
            const cause = await readUpstreamFailureCause(upstream, status, (meters, receiptId) => {
              if (usageAttempt && meters && meters !== "contradicted") usageAttempt.usage = meters;
              if (usageAttempt) Object.assign(usageAttempt, usageReceiptFields(receiptId, usageAttempt.upstreamReceiptIds));
            }, abort.signal);
            if (abort.signal.aborted) throw abort.signal.reason ?? new Error("client_aborted");
            if (isPureClientBadRequest(status, cause)) {
              failedAttempts.push(makeAttemptEntry(provider, account, targetAccountId, cause));
              terminalClientBadRequest = true;
              break;
            }
            engine.circuitBreaker.recordFailure({
              source: choice.source, accountId: account ?? targetAccountId, modelId: choice.model,
              status, code: cause.code, message: cause.redactedText, retryAfterMs: cause.retryAfterMs,
            });
            engine.invalidate();
            if (
              snap.hasLiveDiscovery && targetAccountId &&
              /feature_not_enabled|model_not_supported|not entitled|entitlement|plan does not include|model.*not (?:supported|available|enabled)/i.test(String(cause.code ?? "") + " " + cause.redactedText) &&
              (status === 400 || status === 403 || status === 404 || status === 422)
            ) {
              engine.capabilityCatalog.markNegativeEntitlement(choice.source as CapabilitySource, targetAccountId, choice.model, cause.redactedText);
              engine.invalidate();
            }
            failedAttempts.push(makeAttemptEntry(provider, account, targetAccountId, cause));
            continue;
          }
          reader = upstream.body?.getReader();
          if (!reader) throw Error("Empty upstream");
          signal.throwIfAborted();
          let first = await reader.read();
          while (!first.done && !first.value.length) first = await reader.read();
          signal.throwIfAborted();
          if (first.done) throw Error("Empty upstream");
          engine.router.selected(groupKey, provider, affinity, ctx, Date.now() - attemptStart, account ?? targetAccountId);
          const safeAccountKey = sanitizeAttemptIdentifier(publicField(account ?? targetAccountId ?? "unknown") || "unknown", "unknown", true, maskAccountSecrets);
          const parsedDecision = RoutedAccount.safeParse({
            source: provider, accountKey: safeAccountKey, snapshotVersion: snap.capabilitySnapshot.snapshotVersion,
            displayId: choice.displayId, modelId: choice.model, routeAlias: choice.routeAlias, effortId: choice.effortId,
            serviceTier: choice.serviceTier, contextLength: choice.contextLength, callId, ...(turnId ? { turnId } : {}), ...(runId ? { runId } : {}),
          });
          if (parsedDecision.success) finalDecision = parsedDecision.data;
          const upstreamCt = upstream.headers.get("content-type") ?? "";
          const type = /^text\/event-stream(?:\s*;|$)/i.test(upstreamCt) || (!upstreamCt && (body.stream || protoMeta.stream)) ? "text/event-stream" : "application/json";
          observed = usageObserver(type === "text/event-stream", nativeProto.protocol, upstreamCt);
          attemptObserved = observed;
          if (usageAttempt.upstreamReceiptId) res.setHeader("X-Syn-Upstream-Receipt-Id", usageAttempt.upstreamReceiptId);
          res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
          const gate = createApiKeyStreamRedactionGate({ isSse: type === "text/event-stream" });
          streamGate = gate;
          const writeSafe = async (chunks: Uint8Array[]) => {
            for (const bytes of chunks) {
              if (!res.write(bytes)) await once(res, "drain", { signal });
            }
          };
          let chunk = first;
          for (;;) {
            clearTimeout(timer);
            timer = setTimeout(() => deadline.abort(), deps.streamIdleMs ?? 300000);
            observed.push(chunk.value);
            await writeSafe(gate.push(chunk.value));
            const next = await reader.read();
            signal.throwIfAborted();
            if (next.done) break;
            chunk = next;
          }
          await writeSafe(gate.finish());
          const streamState = observed.flushEnd();
          if (!streamState.streamError && streamState.sawTerminal) {
            complete = true;
            engine.circuitBreaker.recordSuccess({ source: choice.source, accountId: account ?? targetAccountId, modelId: choice.model });
            res.end();
            return;
          }
          status = 502;
          const streamCause = classifyErrorCause({
            code: streamState.streamError ? "stream_error" : "stream_truncated",
            message: sanitizeErrorText(streamState.streamError?.message || "Upstream stream ended without terminal event", maskAccountSecrets) || (streamState.streamError ? "Upstream stream error" : "Upstream stream truncated"),
            status: 502, source: "upstream", hasUpstreamResponse: true, extraMask: maskAccountSecrets,
          });
          terminalError = streamCause;
          failedAttempts.push(makeAttemptEntry(provider, account, targetAccountId, streamCause));
          engine.circuitBreaker.recordFailure({
            source: choice.source, accountId: account ?? targetAccountId, modelId: choice.model,
            status: 502, code: streamCause.code, message: streamCause.redactedText,
          });
          engine.invalidate();
          res.end();
          return;
        } catch (error) {
          if (usageAttempt) usageAttempt.status = abort.signal.aborted ? 499 : deadline.signal.aborted ? 504 : 502;
          if (error instanceof RedlineBlockedError) { status = 403; throw error; }
          if (res.headersSent || abort.signal.aborted) {
            const clientAborted = abort.signal.aborted;
            const timedOut = !clientAborted && (deadline.signal.aborted || error instanceof PluginTimeoutError);
            status = clientAborted ? 499 : timedOut ? 504 : 502;
            const rawCode = isRow(error) && typeof error.code === "string" ? error.code : undefined;
            const rawMsg = error instanceof Error ? error.message : String(error ?? "Stream interrupted");
            const cause = classifyErrorCause({
              code: clientAborted ? "client_aborted" : timedOut ? "stream_idle_timeout" : (rawCode ?? "stream_interrupted"),
              message: sanitizeErrorText(rawMsg, maskAccountSecrets) || (timedOut ? "Stream idle timeout" : "Upstream stream interrupted"),
              status, source: clientAborted ? "local" : "gateway", extraMask: maskAccountSecrets,
            });
            terminalError = cause;
            failedAttempts.push(makeAttemptEntry(provider, account, targetAccountId, cause));
            if (!clientAborted) {
              if (streamGate && !res.destroyed && !res.writableEnded) {
                for (const bytes of streamGate.finish()) {
                  if (!bytes.length || res.destroyed || res.writableEnded) break;
                  await new Promise<void>((resolve) => {
                    try { res.write(bytes, () => resolve()); } catch { resolve(); }
                  });
                }
              }
              engine.circuitBreaker.recordFailure({
                source: choice.source, accountId: account ?? targetAccountId, modelId: choice.model,
                status, code: cause.code, message: cause.redactedText,
              });
              engine.invalidate();
            }
            if (!res.destroyed) res.destroy();
            return;
          }
          if (error instanceof RenewalPolicyError) {
            status = 409;
            failedAttempts.push(makeAttemptEntry(provider, account, targetAccountId, classifyErrorCause({
              code: "renewal_policy", message: sanitizeErrorText(error.message || "Renewal policy blocked candidate", maskAccountSecrets) || "账号续期归属策略限制",
              status: 409, source: "local", extraMask: maskAccountSecrets,
            })));
            continue;
          }
          const timedOut = (deadline.signal.aborted && !abort.signal.aborted) || error instanceof PluginTimeoutError;
          status = timedOut ? 504 : 502;
          const cause = classifyErrorCause({
            code: timedOut ? "timeout" : "gateway_upstream_error",
            message: sanitizeErrorText(error instanceof Error ? error.message : String(error ?? "Gateway upstream error"), maskAccountSecrets) || (timedOut ? "gateway upstream timed out" : "gateway upstream failed"),
            status, source: "gateway", extraMask: maskAccountSecrets,
          });
          engine.circuitBreaker.recordFailure({
            source: choice.source, accountId: account ?? targetAccountId, modelId: choice.model,
            status, code: cause.code, message: cause.redactedText,
          });
          engine.invalidate();
          failedAttempts.push(makeAttemptEntry(provider, account, undefined, cause, false));
        } finally {
          if (usageAttempt && attemptObserved) Object.assign(usageAttempt,
            usageReceiptFields(attemptObserved.receiptId, usageAttempt.upstreamReceiptIds));
          clearTimeout(timer);
          signal.removeEventListener("abort", cancelReader);
          void reader?.cancel().catch(() => {});
        }
      }
      const lastAttempt = failedAttempts.at(-1);
      if (!lastAttempt) {
        status = 503;
        const msg = threadAccountSpec
          ? `指定对话账号 ${sanitizeErrorText(threadAccountSpec.raw, maskAccountSecrets)} 不可用或已移出号池，已禁止跨账号切号`
          : "No available candidate accounts";
        sendEnvelopeResponse(sendJson, res, status, buildErrorEnvelope({ code: "no_candidates", message: msg, status: 503, source: "gateway", callId, turnId, extraMask: maskAccountSecrets }));
        return;
      }
      status = lastAttempt.cause.status ?? status;
      const message = lastAttempt.cause.redactedText || `HTTP ${status}`;
      const errorEnvelope = failedAttempts.length === 1 || terminalClientBadRequest
        ? (sanitizePublicErrorEnvelope({ ...lastAttempt.cause, callId, ...(turnId ? { turnId } : {}), attempts: failedAttempts }, { extraMask: maskAccountSecrets }) ??
           buildErrorEnvelope({ ...lastAttempt.cause, message, callId, turnId, attempts: failedAttempts, extraMask: maskAccountSecrets }))
        : buildErrorEnvelope({ code: "exhausted", message, status, retryAfterMs: lastAttempt.cause.retryAfterMs, source: "gateway", callId, turnId, attempts: failedAttempts, extraMask: maskAccountSecrets });
      terminalError = errorEnvelope;
      sendEnvelopeResponse(sendJson, res, status, errorEnvelope);
    } finally {
      res.off("close", closed);
      const usage = observed?.finish(complete) ?? null;
      const lastAttemptAcct = failedAttempts.at(-1)?.accountKey;
      const recordedAccount = account ?? (lastAttemptAcct && lastAttemptAcct !== "unknown" ? lastAttemptAcct : undefined);
      const finalAttempt = upstreamAttempts.at(-1);
      logUsage({
        t: new Date().toISOString(), callId, ...(turnId ? { turnId } : {}), ...(runId ? { runId } : {}), model: publicField(displayModelId), upstreamModel, provider, status,
        requestObserved: !!finalAttempt, complete, usage: usage === "contradicted" ? null : usage ?? finalAttempt?.usage ?? null,
        ...usageReceiptFields(observed?.receiptId ?? finalAttempt?.upstreamReceiptId, finalAttempt?.upstreamReceiptIds),
        upstreamAttempt: upstreamAttempts.length,
        effort: finalAttempt?.effort,
        ...(upstreamAttempts.length > 1 ? { upstreamAttempts: upstreamAttempts.slice(0, -1) } : {}),
        ...(finalAttempt ? { provider: finalAttempt.provider, upstreamModel: finalAttempt.upstreamModel, billingMode: finalAttempt.billingMode } : {}),
        ...(usage === "contradicted" ? { usageStatus: "unknown", estimatedUsd: null } : {}),
        ...(terminalError ? { error: terminalError.redactedText, errorCode: terminalError.code, errorEnvelope: terminalError } : {}),
        sessionId: typeof ctx.session === "string" && sessionIdPattern.test(ctx.session) ? ctx.session : undefined,
        sessionKey: typeof ctx.session === "string" && ctx.session.length > 0 && ctx.session.length <= 512 ? createHash("sha256").update(ctx.session).digest("hex") : undefined,
        unitPrice: turnPrice(finalAttempt?.upstreamModel ?? upstreamModel ?? displayModelId), attempts, account: finalAttempt?.account ?? recordedAccount, failoverFrom, attempted: failedAttempts,
        why: attempts > 1 ? "failover" : "routing-strategy", ...(finalDecision ? { decision: finalDecision } : {}), durationMs: Date.now() - start,
      });
    }
  };
}
