import { turnPrice } from "../infra/gateway/pricing";
import type { Row } from "../infra/gateway/storage";
import type { ApiKeyExecutionCandidate, ApiKeyStreamObservedUsage } from "./welfareLaborPool";

export function startApiKeyUsageAttempt(candidate: ApiKeyExecutionCandidate): Row {
  return {
    t: new Date().toISOString(), provider: `apikey:${candidate.provider.providerId}`,
    upstreamModel: candidate.upstreamModelId, account: candidate.provider.displayName,
    accountKey: `${candidate.provider.providerId}:${candidate.keyId}`,
    billingMode: candidate.provider.group === "pure_labor" ? "free" : "metered",
    status: 502,
  };
}

export function apiKeyUsageReceipt(attempts: Row[], usage: ApiKeyStreamObservedUsage | null, upstreamReceiptId: string | undefined): Row {
  const final = attempts.at(-1);
  const { accountKey, billingMode, upstreamModel, effort } = final ?? {};
  return {
    requestObserved: !!final, usage: usage ?? final?.usage, upstreamReceiptId, effort,
    upstreamAttempt: attempts.length, accountKey, billingMode, unitPrice: turnPrice(upstreamModel),
    ...(attempts.length > 1 ? { upstreamAttempts: attempts.slice(0, -1) } : {}),
  };
}
