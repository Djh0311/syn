import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  lookupModelRate,
  type NormalizedModelRate,
  type RawModelPrice,
} from "../../shared/modelRules";

export type { NormalizedModelRate, RawModelPrice };

const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export function loadRates(path = join(homedir(), ".cache/magpie/models.json")) {
  const prices = new Map<string, RawModelPrice>();
  try {
    const catalog = JSON.parse(readFileSync(path, "utf8"));
    for (const [vendor, provider] of Object.entries(catalog) as [
      string,
      { models?: Record<string, { cost?: RawModelPrice }> },
    ][]) {
      for (const [id, row] of Object.entries(provider?.models ?? {})) {
        const cost = row?.cost;
        if (!cost || !valid(cost.input) || !valid(cost.output)) continue;
        prices.set((vendor + "/" + id).toLowerCase(), cost);
        const key = id.toLowerCase();
        if (
          !prices.has(key) ||
          ["openai", "anthropic", "google", "xai", "deepseek"].includes(vendor)
        ) {
          prices.set(key, cost);
        }
      }
    }
  } catch {
    /* Offline installations use the built-in estimates. */
  }
  return (model: string) => lookupModelRate(model, prices);
}

export function turnPrice(model?: string | null, file?: string) {
  const rate = model && loadRates(file)(model);
  return rate ? { ...rate, capturedAt: new Date().toISOString() } : null;
}
