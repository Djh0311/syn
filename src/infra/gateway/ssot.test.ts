import { describe, expect, it } from "vitest";
import {
  annotateQuotas,
  computeSsotProjection,
  modelWindows,
  normalizePlan,
  quotaSummary,
  quotaTierInfoForAccount,
} from "./ssot";
import { quotaSources } from "./quotas";

describe("RC-02 / RC-03 SSOT multi-pool quotas, 7d baseline, and Codex 30d window", () => {
  it("computes partial AGY servablePct & 7d primaryRemainingPct without zeroing out da***", () => {
    const rows = [
      {
        agent: "antigravity",
        user: "da***@example.test",
        plan: "Google AI Pro",
        on: true,
        readAt: new Date().toISOString(),
        windows: [
          { pool: "Gemini", name: "5 hours", remainingPct: 92.57, resetsAt: "2030-01-01T05:00:00Z" },
          { pool: "Gemini", name: "7 days", remainingPct: 48.62, resetsAt: "2030-01-07T00:00:00Z" },
          { pool: "Claude & GPT", name: "5 hours", remainingPct: 0, resetsAt: "2030-01-01T05:00:00Z" },
          { pool: "Claude & GPT", name: "7 days", remainingPct: 0, resetsAt: "2030-01-07T00:00:00Z" },
        ],
      },
    ];
    const sources = annotateQuotas(quotaSources(rows, []));
    const agy = sources.find((s) => s.id === "agy")!;
    expect(agy.canonicalBrandId).toBe("agy");
    const acc = agy.accounts[0];
    expect(acc.canonicalBrandId).toBe("agy");
    expect(acc.state).toBe("partial");
    expect(acc.effectiveState).toBe("partial");
    expect(acc.primaryRemainingPct).toBeCloseTo(48.62, 2);
    expect(acc.servablePct).toBeCloseTo(48.62, 2);
    expect(acc.familyPools).toEqual([
      expect.objectContaining({ familyId: "gemini", label: "Gemini", pct7d: 48.62, pct5h: 92.57, exhausted: false }),
      expect.objectContaining({ familyId: "claude", label: "Claude & GPT", pct7d: 0, pct5h: 0, exhausted: true }),
    ]);
    expect(acc.ringSlices).toHaveLength(2);
    expect(agy.tierBreakdown).toEqual([
      expect.objectContaining({ planTier: "pro", accountCount: 1, remainingPct: 48.62 }),
    ]);
  });

  it("uses 7-day baseline for ready AGY accounts across multiple family pools", () => {
    const ssot = computeSsotProjection("antigravity", [
      { id: "Gemini · 5 hours", label: "Gemini · 5 小时", group: "Gemini", remainingPct: 98, resetsAt: null },
      { id: "Gemini · 7 days", label: "Gemini · 7 天", group: "Gemini", remainingPct: 78, resetsAt: null },
      { id: "Claude & GPT · 5 hours", label: "Claude & GPT · 5 小时", group: "Claude & GPT", remainingPct: 100, resetsAt: null },
      { id: "Claude & GPT · 7 days", label: "Claude & GPT · 7 天", group: "Claude & GPT", remainingPct: 67, resetsAt: null },
    ]);
    expect(ssot.canonicalBrandId).toBe("agy");
    expect(ssot.effectiveState).toBe("ready");
    expect(ssot.primaryRemainingPct).toBe(67);
    expect(ssot.familyPools?.map((p) => [p.familyId, p.pct7d])).toEqual([
      ["gemini", 78],
      ["claude", 67],
    ]);
  });

  it("keeps Codex 30 days and >= 3600s windows while filtering < 3600s rate-limit buckets", () => {
    const filtered = modelWindows("codex", [
      { id: "60 seconds", label: "60 seconds", remainingPct: 100, resetsAt: null },
      { id: "3600 seconds", label: "1 hour", remainingPct: 95, resetsAt: null },
      { id: "30 days", label: "30 天", remainingPct: 82, resetsAt: "2030-02-01T00:00:00Z" },
    ]);
    expect(filtered.map((w) => w.id)).toEqual(["3600 seconds", "30 days"]);

    const summary = quotaSummary("codex", [
      { id: "30 days", label: "30 天", remainingPct: 82, resetsAt: "2030-02-01T00:00:00Z" },
    ]);
    expect(summary.bottleneckPct).toBe(82);

    const sources = annotateQuotas(
      quotaSources(
        [
          {
            agent: "codex",
            user: "ro***@example.test",
            plan: "Free",
            on: true,
            readAt: new Date().toISOString(),
            windows: [{ name: "30 days", remainingPct: 82, resetsAt: "2030-02-01T00:00:00Z" }],
          },
        ],
        [],
      ),
    );
    const codex = sources.find((s) => s.id === "codex")!;
    expect(codex.accounts[0].state).toBe("ready");
    expect(codex.accounts[0].effectiveState).toBe("ready");
    expect(codex.accounts[0].primaryRemainingPct).toBe(82);
  });

  it("marks expired auth as needsLogin with null primaryRemainingPct", () => {
    const sources = annotateQuotas(
      quotaSources(
        [
          {
            agent: "warp",
            user: "wa***@example.test",
            plan: "Pro",
            on: true,
            authState: "expired",
            lastErrorCode: "auth_expired",
            needsReauth: true,
            readAt: new Date().toISOString(),
            windows: [{ name: "Warp subscription credits", remainingPct: 99.3 }],
          },
        ],
        [],
      ),
    );
    const warp = sources.find((s) => s.id === "warp")!;
    expect(warp.accounts[0].state).toBe("needsLogin");
    expect(warp.accounts[0].effectiveState).toBe("needsLogin");
    expect(warp.accounts[0].authState).toBe("expired");
    expect(warp.accounts[0].needsReauth).toBe(true);
    expect(warp.accounts[0].primaryRemainingPct).toBeNull();
  });

  it("recognizes Codex Pro Lite aliases with tierRank 75 & weight 5 while keeping non-Codex normalizePlan tierRank intact", () => {
    const now = new Date().toISOString();
    for (const alias of ["prolite", "pro lite", "ChatGPT Pro Lite"]) {
      expect(normalizePlan(alias)).toMatchObject({ planLabel: "Pro Lite", planTier: "pro" });
      expect(quotaTierInfoForAccount("codex", alias)).toMatchObject({
        planLabel: "Pro Lite",
        planTier: "pro",
        tierRank: 75,
        weight: 5,
      });
      const codex = annotateQuotas(
        quotaSources(
          [
            {
              agent: "codex",
              user: `lite-${alias}@example.test`,
              plan: alias,
              on: true,
              readAt: now,
              windows: [{ name: "7 days", remainingPct: 88 }],
            },
          ],
          [],
        ),
      ).find((s) => s.id === "codex")!;
      expect(codex.accounts[0]).toMatchObject({
        planLabel: "Pro Lite",
        planTier: "pro",
        tierRank: 75,
      });
    }

    // Non-Codex vendor (Factory g1-ultra-tier) retains original normalizePlan tierRank: 5
    expect(normalizePlan("g1-ultra-tier")).toEqual({
      planLabel: "AI Ultra",
      planTier: "ultra",
      tierRank: 5,
    });
    const factory = annotateQuotas(
      quotaSources(
        [
          {
            agent: "factory",
            user: "fa***@example.test",
            plan: "g1-ultra-tier",
            on: true,
            readAt: now,
            windows: [{ name: "7 days", remainingPct: 64 }],
          },
        ],
        [],
      ),
    ).find((s) => s.id === "factory")!;
    expect(factory.accounts[0]).toMatchObject({
      planLabel: "AI Ultra",
      planTier: "ultra",
      tierRank: 5,
    });
  });

  it("weights active non-AGY accounts when another account needsLogin (82.5%) without zeroing or nulling", () => {
    const now = new Date().toISOString();
    const rows = [
      {
        agent: "codex",
        user: "expired-plus@example.test",
        plan: "Plus",
        on: true,
        needsLogin: true,
        authState: "expired",
        needsReauth: true,
        readAt: now,
        windows: [{ name: "7 days", remainingPct: 80 }],
      },
      {
        agent: "codex",
        user: "lite@example.test",
        plan: "prolite",
        on: true,
        readAt: now,
        windows: [{ name: "7 days", remainingPct: 99 }],
      },
      {
        agent: "codex",
        user: "empty5h-plus@example.test",
        plan: "Plus",
        on: true,
        readAt: now,
        windows: [
          { name: "5 hours", remainingPct: 0 },
          { name: "7 days", remainingPct: 53 },
        ],
      },
    ];
    const rawSources = quotaSources(rows, []);
    const rawCodex = rawSources.find((s) => s.id === "codex")!;
    const codex = annotateQuotas(rawSources).find((s) => s.id === "codex")!;
    const expected = (5 * 99 + 0) / 6; // 82.5%

    expect(codex.health).toBe("attention");
    expect(codex.primaryRemainingPct).not.toBeNull();
    expect(codex.primaryRemainingPct).not.toBe(0);
    expect(codex.primaryRemainingPct).toBeCloseTo(expected, 6);
    expect(codex.servablePct).toBeCloseTo(expected, 6);
    expect(codex.remainingPct).toBeCloseTo(expected, 6);
    expect(rawCodex.remainingPct).toBeCloseTo(expected, 6);
    expect(codex.ringSlices?.[0]?.exhausted).toBe(false);
    expect(codex.tierBreakdown).toEqual([
      expect.objectContaining({ planLabel: "Pro Lite", weight: 5, accountCount: 1, remainingPct: 99 }),
      expect.objectContaining({ planLabel: "Plus", weight: 1, accountCount: 1, remainingPct: 0 }),
    ]);
  });

  it("is order-invariant and idempotent across double annotateQuotas with custom Pro 100(10)/Business(3)/Plus(1) weights", () => {
    const now = new Date().toISOString();
    const customWeights = { codex: { "pro-100": 10, business: 3 } };
    expect(quotaTierInfoForAccount("codex", "Pro 100", customWeights).weight).toBe(10);
    expect(quotaTierInfoForAccount("codex", "Business", customWeights).weight).toBe(3);
    expect(quotaTierInfoForAccount("codex", "Plus", customWeights).weight).toBe(1);

    const aPro = {
      agent: "codex",
      user: "pro100@example.test",
      plan: "Pro 100",
      on: true,
      readAt: now,
      windows: [{ name: "7 days", remainingPct: 99 }],
    };
    const aBiz = {
      agent: "codex",
      user: "biz@example.test",
      plan: "Business",
      on: true,
      readAt: now,
      windows: [
        { name: "5 hours", remainingPct: 0 },
        { name: "7 days", remainingPct: 50 },
      ],
    };
    const aPlus = {
      agent: "codex",
      user: "plus@example.test",
      plan: "Plus",
      on: true,
      readAt: now,
      windows: [
        { name: "5 hours", remainingPct: 0 },
        { name: "7 days", remainingPct: 20 },
      ],
    };

    const expected = (10 * 99 + 0 + 0) / 14; // 70.71428571...
    for (const perm of [
      [aPro, aBiz, aPlus],
      [aPlus, aBiz, aPro],
      [aBiz, aPlus, aPro],
    ]) {
      const raw = quotaSources(perm, [], customWeights);
      const twice = annotateQuotas(annotateQuotas(raw)).find((s) => s.id === "codex")!;
      expect(twice.health).toBe("partial");
      expect(twice.primaryRemainingPct).toBeCloseTo(expected, 6);
      expect(twice.servablePct).toBeCloseTo(expected, 6);
      expect(twice.remainingPct).toBeCloseTo(expected, 6);
      expect(twice.ringSlices?.[0]?.exhausted).toBe(false);
    }
  });

  it("preserves null when all windows are null and 0% + exhausted when all eligible accounts are genuinely exhausted", () => {
    const now = new Date().toISOString();
    const allNull = annotateQuotas(
      quotaSources(
        [
          {
            agent: "codex",
            user: "null-1@example.test",
            plan: "prolite",
            on: true,
            readAt: now,
            windows: [
              { name: "5 hours", remainingPct: null },
              { name: "7 days", remainingPct: null },
            ],
          },
          {
            agent: "codex",
            user: "null-2@example.test",
            plan: "Plus",
            on: true,
            readAt: now,
            windows: [{ name: "7 days", remainingPct: null }],
          },
        ],
        [],
      ),
    ).find((s) => s.id === "codex")!;
    expect(allNull.primaryRemainingPct).toBeNull();
    expect(allNull.servablePct).toBeNull();
    expect(allNull.remainingPct).toBeNull();
    expect(allNull.health).toBe("unknown");

    const allExhausted = annotateQuotas(
      quotaSources(
        [
          {
            agent: "codex",
            user: "zero-lite@example.test",
            plan: "prolite",
            on: true,
            readAt: now,
            windows: [{ name: "7 days", remainingPct: 0 }],
          },
          {
            agent: "codex",
            user: "zero-plus@example.test",
            plan: "Plus",
            on: true,
            readAt: now,
            windows: [
              { name: "5 hours", remainingPct: 0 },
              { name: "7 days", remainingPct: 40 },
            ],
          },
        ],
        [],
      ),
    ).find((s) => s.id === "codex")!;
    expect(allExhausted.primaryRemainingPct).toBe(0);
    expect(allExhausted.servablePct).toBe(0);
    expect(allExhausted.remainingPct).toBe(0);
    expect(allExhausted.health).toBe("exhausted");
    expect(allExhausted.ringSlices?.[0]?.exhausted).toBe(true);
  });

  it("reports 0% + exhausted (never 0% + partial) when stale Pro Lite 99% is mixed with fresh exhausted Plus accounts", () => {
    const staleAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    const freshAt = new Date().toISOString();
    const rows = [
      {
        agent: "codex",
        user: "da***",
        plan: "prolite",
        on: true,
        readAt: staleAt,
        windows: [{ name: "7 days", remainingPct: 99 }],
      },
      {
        agent: "codex",
        user: "ro***",
        plan: "Plus",
        on: true,
        readAt: freshAt,
        windows: [
          { name: "5 hours", remainingPct: 0 },
          { name: "7 days", remainingPct: 53 },
        ],
      },
      {
        agent: "codex",
        user: "29***",
        plan: "Plus",
        on: true,
        readAt: freshAt,
        windows: [
          { name: "5 hours", remainingPct: 0 },
          { name: "7 days", remainingPct: 13 },
        ],
      },
    ];
    const codex = annotateQuotas(quotaSources(rows, [])).find((s) => s.id === "codex")!;
    expect(codex.accounts.find((a) => a.id === "da***")?.stale).toBe(true);
    expect(codex.primaryRemainingPct).toBe(0);
    expect(codex.servablePct).toBe(0);
    expect(codex.remainingPct).toBe(0);
    expect(codex.health).toBe("exhausted");
    expect(codex.ringSlices?.[0]?.exhausted).toBe(true);
  });

  it("keeps Pro Lite servable (99%) and pool partial (~70.714%) when Pro Lite has 7d=99% with 5h=null alongside exhausted Plus accounts", () => {
    const now = new Date().toISOString();
    const rows = [
      {
        agent: "codex",
        user: "da***",
        plan: "prolite",
        on: true,
        readAt: now,
        windows: [
          { name: "5 hours", remainingPct: null },
          { name: "7 days", remainingPct: 99 },
        ],
      },
      {
        agent: "codex",
        user: "ro***",
        plan: "Plus",
        on: true,
        readAt: now,
        windows: [
          { name: "5 hours", remainingPct: 0 },
          { name: "7 days", remainingPct: 53 },
        ],
      },
      {
        agent: "codex",
        user: "29***",
        plan: "Plus",
        on: true,
        readAt: now,
        windows: [
          { name: "5 hours", remainingPct: 0 },
          { name: "7 days", remainingPct: 13 },
        ],
      },
    ];
    const codex = annotateQuotas(quotaSources(rows, [])).find((s) => s.id === "codex")!;
    const lite = codex.accounts.find((a) => a.id === "da***")!;
    const expected = (5 * 99 + 0 + 0) / 7; // 70.71428571...

    expect(lite.servablePct).toBe(99);
    expect(lite.primaryRemainingPct).toBe(99);
    expect(lite.state).not.toBe("exhausted");
    expect(lite.effectiveState).not.toBe("exhausted");
    expect(lite.available).toBe(true);

    expect(codex.primaryRemainingPct).toBeCloseTo(expected, 6);
    expect(codex.servablePct).toBeCloseTo(expected, 6);
    expect(codex.remainingPct).toBeCloseTo(expected, 6);
    expect(codex.health).toBe("partial");
    expect(codex.ringSlices?.[0]?.exhausted).toBe(false);
  });
});
