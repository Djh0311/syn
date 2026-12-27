import { isCredentialLikeCustomHeader, maskApiKeyHint } from "../infra/gateway/apiKeyBundleHelpers";
import { redactSecrets } from "../shared/redaction";
import { maskAccountSecrets } from "./accountVault";
import { turnPrice } from "../infra/gateway/pricing";
import type { Row } from "../infra/gateway/storage";
import type { ApiKeyExecutionCandidate, ApiKeyStreamObservedUsage } from "./welfareLaborPool";
import {
  evaluateCandidateBillingPolicy,
  type CandidateBillingPolicyResult,
} from "./paidBillingGate";
import { publicReceiptId, usageReceiptFields } from "./usageReceipts";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { extractTraceHeaders } from "../shared/contracts/trace";

export function collectHeaderCredentialSecrets(defaultHeaders?: Record<string, string>): string[] {
  if (!defaultHeaders) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(defaultHeaders)) {
    const trimmed = v.trim();
    if (trimmed.length >= 4 && isCredentialLikeCustomHeader(k, trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

export function maskProviderText(text: string, apiKey?: string): string {
  let out = redactSecrets(maskAccountSecrets(text));
  if (apiKey && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join(maskApiKeyHint(apiKey));
  }
  return out.slice(0, 480);
}

export function apiKeyUsageCorrelation(callId: string, turnId: string | undefined, requestId: string | undefined,
  headers: IncomingHttpHeaders, bodySessionId: unknown) {
  const trace = extractTraceHeaders(headers);
  const session = trace.sessionId ?? headers["x-lenny-session"] ?? bodySessionId;
  const sessionId = typeof session === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session) ? session : undefined;
  const sessionKey = typeof session === "string" && session.length > 0 && session.length <= 512
    ? createHash("sha256").update(session).digest("hex") : undefined;
  return { synCallId: callId, callId, requestId: publicReceiptId(requestId) ?? randomUUID(),
    turnId, runId: trace.runId, threadId: trace.threadId, sessionId, sessionKey };
}

export function startApiKeyUsageAttempt(
  candidate: ApiKeyExecutionCandidate,
  correlation: Row = {},
  billingDecision?: Pick<CandidateBillingPolicyResult, "billingMode" | "executionMode">,
): Row {
  const { synCallId, callId, requestId, runId, turnId, threadId, sessionId, sessionKey } = correlation;
  const billing =
    billingDecision ??
    evaluateCandidateBillingPolicy({
      provider: candidate.provider,
      upstreamModelId: candidate.upstreamModelId,
      apiKey: candidate.apiKey,
      keyId: candidate.keyId,
    });
  return {
    synCallId, callId, requestId, runId, turnId, threadId, sessionId, sessionKey,
    t: new Date().toISOString(), provider: `apikey:${candidate.provider.providerId}`,
    upstreamModel: candidate.upstreamModelId, account: candidate.provider.displayName,
    accountKey: `${candidate.provider.providerId}:${candidate.keyId}`,
    billingMode: billing.billingMode,
    executionMode: billing.executionMode,
    status: 502,
  };
}

export function apiKeyUsageReceipt(attempts: Row[], usage: ApiKeyStreamObservedUsage | null, upstreamReceiptId: string | undefined): Row {
  const final = attempts.at(-1);
  const { accountKey, billingMode, executionMode, upstreamModel, effort } = final ?? {};
  return {
    requestObserved: !!final, usage: usage ?? final?.usage, effort,
    ...usageReceiptFields(upstreamReceiptId ?? final?.upstreamReceiptId, final?.upstreamReceiptIds),
    upstreamAttempt: attempts.length, accountKey, billingMode,
    ...(executionMode ? { executionMode } : {}),
    unitPrice: turnPrice(upstreamModel),
    ...(attempts.length > 1 ? { upstreamAttempts: attempts.slice(0, -1) } : {}),
  };
}
