// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { quotaSources } from "../src/infra/gateway/quotas";
import { quotaTierWeight, weightedAverage } from "../src/infra/gateway/ssot";
import { tierWeightingNote } from "../src/renderer/store/quotaDisplay";
import { RuntimeSettings } from "../src/kernel/config";
import type { QuotaSource } from "../src/shared/protocol";

const row = (agent: string, user: string, plan: string, used: number, readAt = "2026-11-26T14:00:00Z") => ({
  agent,
  user,
  plan,
  on: true,
  readAt,
  windows: [{ pool: "Gemini", name: "7 days", used, resetsAt: "2026-12-01T00:00:00Z" }],
});
const agyPool = (rows: ReturnType<typeof row>[]) => quotaSources(rows, []).find((s) => s.id === "agy")!;

describe("v0.2.5 subscription-tier weighted quota aggregation", () => {
  it("keeps mathematically exact arithmetic means for same-tier accounts", () => {
    const src = agyPool([
      row("antigravity", "p1@example.com", "Google AI Pro", 20),
      row("antigravity", "p2@example.com", "Google AI Pro", 60),
    ]);
    expect(src.aggregationMode).toBe("exact");
    expect(src.pools.find((p) => p.id === "Gemini · 7 days")?.remainingPct).toBeCloseTo(60, 8);
    expect(src.tierBreakdown).toEqual([
      expect.objectContaining({ planTier: "pro", weight: 1, accountCount: 2, remainingPct: 60 }),
    ]);
  });

  it("weights AGY Ultra vs Starter in both orders and exposes a descending tier breakdown", () => {
    const ultra = row("antigravity", "ultra@example.com", "Google AI Ultra", 20); // 80 left, weight 5
    const starter = row("antigravity", "starter@example.com", "AI Starter", 80); // 20 left, weight .25
    for (const rows of [[ultra, starter], [starter, ultra]]) {
      const src = agyPool(rows);
      expect(src.aggregationMode).toBe("tier-weighted");
      expect(src.pools.find((p) => p.id === "Gemini · 7 days")?.remainingPct).toBeCloseTo((5 * 80 + 0.25 * 20) / 5.25, 8);
      expect(src.tierBreakdown?.map((t) => [t.planTier, t.weight, t.accountCount])).toEqual([
        ["ultra", 5, 1],
        ["free", 0.25, 1],
      ]);
      expect(tierWeightingNote(src)).toMatchObject({ label: "按等级加权" });
      expect(tierWeightingNote(src)?.title).toContain("AI Ultra ×1 (5×) 80%");
    }
  });

  it("weights Codex Pro and Free instead of flattening their plans", () => {
    const src = quotaSources([
      row("codex", "pro@example.com", "ChatGPT Pro", 30),
      row("codex", "free@example.com", "Free", 90),
    ], []).find((s) => s.id === "codex")!;
    expect(src.aggregationMode).toBe("tier-weighted");
    expect(src.pools.find((p) => p.id === "7 days")?.remainingPct).toBeCloseTo((10 * 70 + 0.1 * 10) / 10.1, 8);
  });

  it("exposes SSOT defaults and weightedAverage null semantics", () => {
    expect(quotaTierWeight("agy", "Google AI Ultra")).toBe(5);
    expect(quotaTierWeight("antigravity", "Google AI Ultra 20x")).toBe(20);
    expect(quotaTierWeight("agy", "AI Starter")).toBe(0.25);
    expect(quotaTierWeight("codex", "Pro 500")).toBe(50);
    expect(quotaTierWeight("codex", "Free")).toBe(0.1);
    expect(quotaTierWeight("cursor", "Pro+")).toBe(3);
    expect(quotaTierWeight("claude", "Max 20x")).toBe(20);
    expect(quotaTierWeight("lenny", "Team")).toBe(1);
    expect(weightedAverage([{ weight: 2, value: 80 }, { weight: 1, value: 20 }, { weight: 99, value: null }])).toBe(60);
    expect(weightedAverage([{ weight: 2, value: null }])).toBeNull();
  });

  it("supports settings overrides and rejects non-finite/zero/oversized weights at the settings boundary", () => {
    expect(quotaTierWeight("agy", "Google AI Ultra", { agy: { ultra: 7 } })).toBe(7);
    expect(quotaTierWeight("agy", "Google AI Ultra", { antigravity: { ultra: 8 } })).toBe(8);
    expect(RuntimeSettings.safeParse({ quotaTierWeights: { agy: { ultra: 7, pro: 2 } } }).success).toBe(true);
    for (const bad of [0, -1, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(RuntimeSettings.safeParse({ quotaTierWeights: { agy: { ultra: bad } } }).success).toBe(false);
    }
  });

  it("serializes aggregation fields through the backwards-compatible protocol schema", async () => {
    const src = agyPool([
      row("antigravity", "ultra@example.com", "Google AI Ultra", 20),
      row("antigravity", "starter@example.com", "AI Starter", 80),
    ]);
    const parsed = (await import("../src/shared/protocol")).QuotaSource.parse(src) as QuotaSource;
    expect(parsed.aggregationMode).toBe("tier-weighted");
    expect(parsed.tierBreakdown?.length).toBe(2);
  });
});
