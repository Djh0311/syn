import type { UsageTotals } from "../../shared/protocol";
import { estimateModelCostFromRate, lookupModelRate } from "../../shared/modelRules";
import { loadRates as loadInfraRates } from "../../infra/gateway/pricing";

export type Channels = Pick<
  UsageTotals,
  | "uncachedInputTokens"
  | "cachedInputTokens"
  | "cacheCreationTokens"
  | "outputTokens"
  | "reasoningTokens"
>;
export const pricingNote = "API 等值估算（非实付账单）";

export function loadRates(path?: string) {
  if (path) {
    return loadInfraRates(path);
  }
  return (model: string) => lookupModelRate(model);
}

export function loadPricing(path?: string) {
  const rates = loadRates(path);
  return (model: string, totals: Channels, reportedCostUsd?: number | null) => {
    const price = rates(model);
    const cost = estimateModelCostFromRate(price, totals, reportedCostUsd);
    return {
      estimatedUsd: cost.estimatedUsd,
      priceMissing: cost.pricingMissing,
      cacheSavingsUsd: cost.cacheSavingsUsd,
    };
  };
}

let defaultPricing: ReturnType<typeof loadPricing> | undefined;
export function estimateCost(model: string, totals: Channels, reportedCostUsd?: number | null) {
  return (defaultPricing ??= loadPricing())(model, totals, reportedCostUsd);
}
