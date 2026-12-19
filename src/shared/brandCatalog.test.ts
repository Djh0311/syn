import { describe, expect, it } from "vitest";
import {
  BRAND_CATALOG,
  comparePoolFamilies,
  getBrandDisplayName,
  getBrandShortLabel,
  normalizeBrandId,
  sortByBrandOrder,
} from "./brandCatalog";
import {
  CONFLICT_ERROR_CODES,
  CreateRenewalRequest,
  GatewayAccount,
  PROTOCOL_VERSION,
  QuotaAccount,
  RenewalLedgerTolerantResponse,
  SafeSettings,
  StructuredConflictCode,
  normalizeRenewalCycle,
} from "./protocol";

describe("L0 brandCatalog & protocol v0.2.6 contracts", () => {
  it("normalizes all brand aliases and orders pool families consistently", () => {
    expect(normalizeBrandId("antigravity")).toBe("agy");
    expect(normalizeBrandId("AGY")).toBe("agy");
    expect(normalizeBrandId("openai")).toBe("codex");
    expect(normalizeBrandId("claude-cli")).toBe("claude");
    expect(normalizeBrandId("anthropic")).toBe("claude");
    expect(normalizeBrandId("plugin:factory")).toBe("factory");
    expect(normalizeBrandId("droid")).toBe("factory");
    expect(normalizeBrandId("warp-oz")).toBe("warp");

    expect(getBrandDisplayName("antigravity")).toBe(BRAND_CATALOG.agy.displayName);
    expect(getBrandShortLabel("openai")).toBe("Codex");

    expect(["claude", "gemini"].sort((a, b) => comparePoolFamilies("antigravity", a, b))).toEqual([
      "gemini",
      "claude",
    ]);
    expect(sortByBrandOrder(["warp", "antigravity", "claude"], (x) => x)).toEqual([
      "antigravity",
      "warp",
      "claude",
    ]);
  });

  it("preserves PROTOCOL_VERSION = 1 and validates backward-compatible v0.2.6 extensions", () => {
    expect(PROTOCOL_VERSION).toBe(1);

    expect(StructuredConflictCode.parse("MIGRATION_PENDING")).toBe(CONFLICT_ERROR_CODES.MIGRATION_PENDING);
    expect(StructuredConflictCode.parse("REVISION_CONFLICT")).toBe(CONFLICT_ERROR_CODES.REVISION_CONFLICT);

    const renewal = CreateRenewalRequest.parse({
      category: "AI订阅额度",
      name: "Claude 官方订阅",
      purpose: "对话",
      cycle: "月度",
      costRaw: "$20",
      nextDueDate: "已停订",
      method: "自动扣款",
      risk: "P1",
      notes: "已取消",
    });
    expect(renewal.cycle).toBe("月付");
    expect(renewal.nextDueDate).toBe("已停订");
    expect(normalizeRenewalCycle(" 月度 ")).toBe("月付");

    const tolerant = RenewalLedgerTolerantResponse.parse({
      items: [],
      anomalies: [{ line: 26, raw: "| bad |", reason: "列数不足", hint: "补齐 9 列" }],
    });
    expect(tolerant.anomalies?.[0].line).toBe(26);

    const settings = SafeSettings.parse({
      claudeOfficialStopped: true,
      gatewayPrimaryUrl: "http://100.64.0.1:3460",
      gatewayRole: "secondary",
      gatewayFallbackTimeoutMs: 1500,
    });
    expect(settings.gatewayRole).toBe("secondary");

    const quotaAccount = QuotaAccount.parse({
      id: "da***",
      label: "da***",
      available: true,
      state: "partial",
      windows: [],
      canonicalBrandId: "agy",
      effectiveState: "partial",
      primaryRemainingPct: 48.62,
      servablePct: 48.62,
      familyPools: [
        { familyId: "gemini", label: "Gemini", pct7d: 48.62, pct5h: 92.57, exhausted: false },
        { familyId: "claude", label: "Claude", pct7d: 0, pct5h: 0, exhausted: true },
      ],
      ringSlices: [
        { id: "gemini-7d", label: "Gemini", familyId: "gemini", remainingPct: 48.62, exhausted: false },
        { id: "claude-7d", label: "Claude", familyId: "claude", remainingPct: 0, exhausted: true },
      ],
      authState: "ok",
      needsReauth: false,
    });
    expect(quotaAccount.effectiveState).toBe("partial");

    const gwAccount = GatewayAccount.parse({
      agent: "factory",
      canonicalBrandId: "factory",
      email: "u***@example.invalid",
      alias: null,
      preferred: false,
      poolRemoved: false,
      renewalOwner: "syn-gateway",
      canManage: true,
      authState: "expired",
      lastErrorCode: "auth_expired",
      needsReauth: true,
    });
    expect(gwAccount.authState).toBe("expired");
  });
});
