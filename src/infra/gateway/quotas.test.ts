import { describe, expect, it } from "vitest";
import { quotaSources } from "./quotas";
import { annotateQuotas, normalizePlan, quotaTierInfoForAccount } from "./ssot";

// 2026-12-15 19:40 Codex snapshot. Keep window presence and values, redact logins.
function snapshot() {
  const base = { agent: "codex", readAt: new Date().toISOString(), on: true };
  const weekly = (remainingPct: number) => ({ name: "7 days", remainingPct });
  const empty5h = { name: "5 hours", remainingPct: 0 };
  return [
    { ...base, user: "da***", plan: "prolite", windows: [weekly(99)] },
    { ...base, user: "ro***", plan: "Plus", windows: [empty5h, weekly(53)] },
    { ...base, user: "29***", plan: "Plus", windows: [empty5h, weekly(13)] },
  ];
}

describe("Codex quota across different account windows", () => {
  it("weights each account's servable share before combining windows", () => {
    const raw = quotaSources(snapshot().reverse(), []).find((s) => s.id === "codex")!;
    const [source] = annotateQuotas([raw]);
    const expected = (5 * 99 + 0 + 0) / 7;
    expect(source.primaryRemainingPct).toBeCloseTo(expected, 8);
    expect(source.servablePct).toBeCloseTo(expected, 8);
    expect(source.remainingPct).toBeCloseTo(expected, 8);
    expect(raw.remainingPct).toBeCloseTo(expected, 8);
    expect(source.health).toBe("partial");
    expect(source.accounts[0]).toMatchObject({
      id: "da***", planLabel: "Pro Lite", planTier: "pro", tierRank: 75, state: "ready", servablePct: 99,
    });
    expect(source.accounts.map((a) => a.servablePct)).toEqual([99, 0, 0]);
    expect(source.tierBreakdown).toEqual([
      expect.objectContaining({ planLabel: "Pro Lite", weight: 5, accountCount: 1, remainingPct: 99 }),
      expect.objectContaining({ planLabel: "Plus", weight: 1, accountCount: 2, remainingPct: 0 }),
    ]);
    // The two Plus subscriptions really are out of 5h quota. Do not synthesize a third window.
    expect(source.pools.map((w) => w.remainingPct)).toEqual([0, (5 * 99 + 53 + 13) / 7]);
    expect(source.familyPools[0]).toMatchObject({ pct5h: 0, exhausted: false });
    expect(source.ringSlices[0].exhausted).toBe(false);
  });

  it("uses zero only when all eligible accounts are actually exhausted", () => {
    const [lite, ...plus] = snapshot();
    for (const excluded of [{ on: false }, { poolRemoved: true }, { windows: [{ name: "7 days", remainingPct: 0 }] }]) {
      const source = annotateQuotas(quotaSources([{ ...lite, ...excluded }, ...plus], [])).find((s) => s.id === "codex")!;
      expect(source).toMatchObject({ primaryRemainingPct: 0, servablePct: 0, remainingPct: 0, health: "exhausted" });
      expect(source.ringSlices[0].exhausted).toBe(true);
    }
  });

  it("recognizes both aliases, sorts below Pro 100, and preserves custom weights on re-annotation", () => {
    for (const plan of ["prolite", "pro lite", "ChatGPT Pro Lite"]) {
      expect(normalizePlan(plan)).toMatchObject({ planLabel: "Pro Lite", planTier: "pro" });
      expect(quotaTierInfoForAccount("codex", plan)).toMatchObject({ planTier: "pro", tierRank: 75, weight: 5 });
    }
    const [lite, ...plus] = snapshot();
    const raw = quotaSources([lite, ...plus, { ...lite, user: "pro", plan: "Pro 100" }], [], { codex: { prolite: 3 } });
    const source = annotateQuotas(annotateQuotas(raw)).find((s) => s.id === "codex")!;
    expect(source.accounts.map((a) => a.tierRank)).toEqual([80, 75, 50, 50]);
    expect(source.primaryRemainingPct).toBeCloseTo((99 * 13) / 15, 8);
  });
});
