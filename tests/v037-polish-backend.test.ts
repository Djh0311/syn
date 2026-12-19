import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { annotateModelCatalog } from "../src/infra/gateway/ssot";
import { createCredentialSyncHandler } from "../src/kernel/credentialSync";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { evaluateRenewal, RenewalStore } from "../src/kernel/memory/renewals";
import { clearComputeStatusCache, getComputeStatus } from "../src/kernel/ops/computeStatus";
import { clearRenewalSourcesCache, getRenewalSources } from "../src/kernel/ops/renewalSources";
import { getPeerBridge, resetPeerBridgeForTest } from "../src/kernel/peerBridge";
import { extractEffortLevel } from "../src/renderer/store/agyEffortHint";
import { formatRenewalCountdown } from "../src/shared/alertRules";
import {
  EFFORT_ORDER,
  EffortLevelSchema,
  isDoubleEffortModelId,
  isEffortLevel,
  KNOWN_EFFORT_LEVELS,
  normalizeEffortLevel,
  parseModelIdentity,
  sanitizeDoubleEffortModelId,
  splitHyphenEffortSuffix,
  splitLegacyModelEffort,
  splitParenthesizedEffortName,
} from "../src/shared/modelIdentity";
import type { CreateRenewalRequest } from "../src/shared/protocol";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Syn v0.3.7 backend polish fixes", () => {
  beforeEach(() => {
    clearComputeStatusCache();
    clearRenewalSourcesCache();
  });

  afterEach(() => {
    resetPeerBridgeForTest();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Dynamic thinking effort parsing (src/shared/modelIdentity.ts)
  // =========================================================================
  it("1. parses persistent and arbitrary future dynamic bracketed efforts while preserving context tags and -max/-ultra", () => {
    expect(KNOWN_EFFORT_LEVELS).toContain("persistent");
    expect(EFFORT_ORDER.indexOf("persistent")).toBeGreaterThan(EFFORT_ORDER.indexOf("max"));
    expect(EFFORT_ORDER.indexOf("persistent")).toBeGreaterThan(EFFORT_ORDER.indexOf("ultra"));

    // Known new effort: persistent
    expect(splitLegacyModelEffort("gpt-6.3-astra[persistent]")).toEqual({
      modelId: "gpt-6.3-astra",
      effort: "persistent",
    });
    expect(parseModelIdentity("gpt-6.3-astra[persistent]")).toMatchObject({
      baseModelId: "gpt-6.3-astra",
      effort: "persistent",
    });

    // Future arbitrary dynamic bracketed efforts
    expect(splitLegacyModelEffort("gpt-7[quantum]")).toEqual({
      modelId: "gpt-7",
      effort: "quantum",
    });
    expect(splitLegacyModelEffort("gpt-7[DEEP_THINK]")).toEqual({
      modelId: "gpt-7",
      effort: "deep_think",
    });
    expect(splitLegacyModelEffort("gpt-7[deep-think]")).toEqual({
      modelId: "gpt-7",
      effort: "deep-think",
    });

    // Digit-prefixed context window tags MUST NEVER be treated as effort
    expect(splitLegacyModelEffort("claude-opus-4-6[1m]")).toEqual({ modelId: "claude-opus-4-6[1m]" });
    expect(splitLegacyModelEffort("claude-opus-4-6[200k]")).toEqual({ modelId: "claude-opus-4-6[200k]" });
    expect(splitLegacyModelEffort("claude-fable-5-2[1m][high]")).toEqual({
      modelId: "claude-fable-5-2[1m]",
      effort: "high",
    });
    expect(splitLegacyModelEffort("claude-fable-5-2[1m][persistent]")).toEqual({
      modelId: "claude-fable-5-2[1m]",
      effort: "persistent",
    });

    // Double effort detection & sanitization
    expect(isDoubleEffortModelId("claude-fable-5-2[1m][high]")).toBe(false);
    expect(isDoubleEffortModelId("claude-fable-5-2[1m][persistent]")).toBe(false);
    expect(isDoubleEffortModelId("qwen-max[high]")).toBe(false);
    expect(isDoubleEffortModelId("qwen-max[persistent]")).toBe(false);
    expect(isDoubleEffortModelId("gpt-6.3-astra[low][persistent]")).toBe(true);
    expect(isDoubleEffortModelId("gpt-7[deep][quantum]")).toBe(true);
    expect(sanitizeDoubleEffortModelId("gpt-7[deep][quantum]", new Set(["gpt-7"]))).toBe("gpt-7");

    // -max / -ultra hyphen preservation & non-effort rejection
    expect(splitHyphenEffortSuffix("qwen-max")).toBeNull();
    expect(splitHyphenEffortSuffix("gemini-3-ultra")).toBeNull();
    expect(extractEffortLevel("qwen-max")).toBeUndefined();
    expect(extractEffortLevel("gemini-ultra")).toBeUndefined();
    expect(extractEffortLevel("gpt-6.3-astra[persistent]")).toBe("persistent");
    expect(extractEffortLevel("gpt-7[quantum]")).toBe("quantum");

    // normalizeEffortLevel / isEffortLevel / EffortLevelSchema
    expect(normalizeEffortLevel("PERSISTENT")).toBe("persistent");
    expect(normalizeEffortLevel("quantum")).toBe("quantum");
    expect(isEffortLevel("persistent")).toBe(true);
    expect(isEffortLevel("quantum")).toBe(true);
    expect(isEffortLevel("1m")).toBe(false);
    expect(isEffortLevel("qwen-max")).toBe(false);
    expect(isEffortLevel("free")).toBe(false);
    expect(EffortLevelSchema.parse("PERSISTENT")).toBe("persistent");
    expect(EffortLevelSchema.parse("quantum")).toBe("quantum");
    expect(EffortLevelSchema.safeParse("1m").success).toBe(false);

    // Parenthesized display name parsing
    expect(splitParenthesizedEffortName("GPT-6.3 Astra (persistent)")).toEqual({
      familyName: "GPT-6.3 Astra",
      effort: "persistent",
    });
    expect(splitParenthesizedEffortName("GPT-7 (quantum)")).toEqual({
      familyName: "GPT-7",
      effort: "quantum",
    });
    expect(splitParenthesizedEffortName("Big Pickle (Free)")).toEqual({ familyName: "Big Pickle (Free)" });
    expect(splitParenthesizedEffortName("GPT-5.4 (API)")).toEqual({ familyName: "GPT-5.4 (API)" });
    expect(splitParenthesizedEffortName("SWE-2 (lightning)")).toEqual({ familyName: "SWE-2 (lightning)" });

    // SSOT catalog annotation collapses both into their base family
    const annotated = annotateModelCatalog([
      { modelId: "gpt-6.3-astra[persistent]", name: "GPT-6.3 Astra (persistent)" },
      { modelId: "gpt-7[quantum]", name: "GPT-7 (quantum)" },
    ]);
    expect(annotated[0]).toMatchObject({
      familyId: "gpt-6.3-astra",
      familyName: "GPT-6.3 Astra",
      variantEffort: "persistent",
      efforts: ["persistent"],
    });
    expect(annotated[1]).toMatchObject({
      familyId: "gpt-7",
      familyName: "GPT-7",
      variantEffort: "quantum",
      efforts: ["quantum"],
    });
  });

  // =========================================================================
  // 2 & 4. G4 GPU, Simular Box, and Renewal live sources
  // =========================================================================
  it("2 & 4. probes g4-call status without --json, parses pool map & snake_case fields, parses simular-box ls columnar & JSON, and flows into renewalSources", async () => {
    const dataDir = makeTempDir("syn-v037-compute-");
    const kbDir = path.join(dataDir, "kb");
    fs.mkdirSync(kbDir, { recursive: true });
    const fakeG4Bin = path.join(dataDir, "g4-call");
    const fakeSimularBin = path.join(dataDir, "simular-box");
    fs.writeFileSync(fakeG4Bin, "#!/bin/sh\n", "utf8");
    fs.writeFileSync(fakeSimularBin, "#!/bin/sh\n", "utf8");

    const g4Stdout = JSON.stringify({
      version: "3.0.0",
      balance: 1430.11,
      account_rate: 12.35,
      pools: {
        image: {
          name: "image",
          gpu: "A100",
          status: "off",
          max_workers: 1,
          active_workers: 0,
          queue_length: 0,
        },
        video: {
          name: "video",
          gpu: "G4",
          status: "ready",
          max_workers: 1,
          active_workers: 1,
          queue_length: 2,
          running: { "job-1": { id: "job-1" }, "job-2": { id: "job-2" } },
        },
      },
    });

    const seenCalls: Array<{ cmd: string; args: string[] }> = [];
    const detailedRunner = vi.fn(async (cmd: string, args: string[]) => {
      seenCalls.push({ cmd, args });
      if (cmd === fakeG4Bin) {
        if (args.includes("--json")) {
          return {
            ok: false,
            code: 2,
            stdout: "",
            stderr: "INVALID_FLAGS: flag provided but not defined: -json",
          };
        }
        return { ok: true, code: 0, stdout: g4Stdout, stderr: "" };
      }
      if (cmd === fakeSimularBin && args[0] === "ls") {
        return {
          ok: true,
          code: 0,
          stdout: [
            "NAME   STATUS   ID",
            "----   ------   --",
            "main   asleep   cb-2d7ddc1feb89",
            "eval   running  cb-998877665544",
          ].join("\n"),
          stderr: "",
        };
      }
      return { ok: false, code: 1, stdout: "", stderr: "unexpected command" };
    });

    const compute = await getComputeStatus({
      dataDir,
      g4BinPaths: [fakeG4Bin],
      simularBoxBinPaths: [fakeSimularBin],
      detailedRunner,
    });

    expect(seenCalls).toContainEqual({ cmd: fakeG4Bin, args: ["status"] });
    expect(seenCalls.some((c) => c.cmd === fakeG4Bin && c.args.includes("--json"))).toBe(false);
    expect(seenCalls).toContainEqual({ cmd: fakeSimularBin, args: ["ls"] });

    expect(compute.g4).toMatchObject({
      configured: true,
      reachable: true,
      balance: 1430.11,
      accountRate: 12.35,
      currency: "USD",
    });
    expect(compute.g4.pools).toHaveLength(2);
    expect(compute.g4.pools.find((p) => p.id === "image")).toMatchObject({
      id: "image",
      name: "image",
      gpuType: "A100",
      status: "off",
      count: 0,
      queuedJobs: 0,
      activeJobs: null,
      vramTotalGb: null,
      vramUsedGb: null,
    });
    expect(compute.g4.pools.find((p) => p.id === "video")).toMatchObject({
      id: "video",
      name: "video",
      gpuType: "G4",
      status: "ready",
      count: 1,
      queuedJobs: 2,
      activeJobs: 2,
      vramTotalGb: null,
      vramUsedGb: null,
    });

    expect(compute.simularBox).toMatchObject({
      configured: true,
      reachable: true,
      boxes: [
        { id: "cb-2d7ddc1feb89", name: "main", status: "asleep", detail: "cb-2d7ddc1feb89" },
        { id: "cb-998877665544", name: "eval", status: "running", detail: "cb-998877665544" },
      ],
    });

    // Also verify JSON output from simular-box ls
    const jsonCompute = await getComputeStatus({
      dataDir,
      g4BinPaths: [],
      simularBoxBinPaths: [fakeSimularBin],
      detailedRunner: async (_cmd, args) => {
        expect(args).toEqual(["ls"]);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify([{ id: "cb-json-1", name: "sandbox", status: "running", detail: "us-west" }]),
          stderr: "",
        };
      },
    });
    expect(jsonCompute.simularBox.boxes).toEqual([
      { id: "cb-json-1", name: "sandbox", status: "running", detail: "us-west" },
    ]);

    // Verify G4 live balance flows cleanly into getRenewalSources
    const sources = await getRenewalSources({
      dataDir,
      kbDir,
      g4BinPaths: [fakeG4Bin],
      detailedRunner,
    });
    const g4Source = sources.items.find((i) => i.id === "live:g4");
    expect(g4Source).toMatchObject({
      id: "live:g4",
      key: "g4",
      sourceKind: "live",
      status: "ok",
      balance: 1430.11,
      amount: 12.35,
      currency: "USD",
    });
  });

  // =========================================================================
  // 3. Renewals pay-as-you-go missingDate & monthly cost calculation
  // =========================================================================
  it("3. suppresses missingDate for pay-as-you-go/one-time/stopped rows and accurately parses real monthly cost formats", () => {
    const today = new Date("2026-12-12T08:00:00Z");
    const base: CreateRenewalRequest = {
      category: "AI订阅额度",
      name: "Demo",
      purpose: "算力",
      cycle: "按量",
      costRaw: "$1430.11",
      nextDueDate: "待补",
      method: "按量余额",
      risk: "P0",
      notes: "正常",
    };

    // Pay-as-you-go balance with healthy balance: NOT missingDate, NOT red/yellow alert, NOT "缺到期日"
    const g4Payg = evaluateRenewal({ ...base, id: "g4-payg", name: "G4 算力余额" }, today);
    expect(g4Payg.missingDate).toBe(false);
    expect(g4Payg.lowBalance).toBe(false);
    expect(g4Payg.alertLevel).toBe("none");
    expect(g4Payg.alertReason).toBeNull();
    expect(formatRenewalCountdown(g4Payg)).not.toBe("缺到期日");

    // Pay-as-you-go balance with low balance: STILL alerts on lowBalance, but missingDate is false
    const lowPayg = evaluateRenewal(
      { ...base, id: "low-payg", name: "社媒采集余额", costRaw: "$0.82", risk: "P1" },
      today,
    );
    expect(lowPayg.missingDate).toBe(false);
    expect(lowPayg.lowBalance).toBe(true);
    expect(lowPayg.alertLevel).toBe("red");
    expect(lowPayg.alertReason).toBe("低余额");

    // One-time & stopped items: NOT missingDate
    const oneTime = evaluateRenewal(
      { ...base, id: "onetime", cycle: "一次性", method: "手动续费", costRaw: "$49" },
      today,
    );
    expect(oneTime.missingDate).toBe(false);
    expect(oneTime.alertLevel).toBe("none");

    const stoppedCycle = evaluateRenewal(
      { ...base, id: "stopped-c", cycle: "已停用", method: "手动续费", costRaw: "$20/月" },
      today,
    );
    expect(stoppedCycle.missingDate).toBe(false);
    expect(stoppedCycle.alertLevel).toBe("none");
    expect(stoppedCycle.monthlyCostUsd).toBeNull();

    const stoppedRisk = evaluateRenewal(
      { ...base, id: "stopped-r", cycle: "月付", method: "手动续费", risk: "已停用" as never },
      today,
    );
    expect(stoppedRisk.missingDate).toBe(false);
    expect(stoppedRisk.alertLevel).toBe("none");

    // Real monthly cost strings in a full RenewalStore ledger
    const kbDir = makeTempDir("syn-v037-renewals-");
    const store = new MarkdownStore(kbDir);
    const renewals = new RenewalStore(store);
    renewals.syncBatch(
      [
        {
          category: "SaaS与保号",
          name: "云存储套餐",
          purpose: "对象存储",
          cycle: "月付",
          costRaw: "¥15/月 (+按量)",
          nextDueDate: "2027-01-15",
          method: "自动扣款",
          risk: "P1",
          notes: "正常",
        },
        {
          category: "AI订阅额度",
          name: "Pro 订阅",
          purpose: "代码辅助",
          cycle: "月付",
          costRaw: "$20/月",
          nextDueDate: "2027-01-15",
          method: "自动扣款",
          risk: "P1",
          notes: "正常",
        },
        {
          category: "域名证书",
          name: "主域名",
          purpose: "站点域名",
          cycle: "年付",
          costRaw: "$24/年",
          nextDueDate: "2027-08-01",
          method: "手动续费",
          risk: "P0",
          notes: "正常",
        },
        {
          category: "AI订阅额度",
          name: "G4 算力余额",
          purpose: "GPU 算力",
          cycle: "按量",
          costRaw: "$1430.11",
          nextDueDate: "待补",
          method: "按量余额",
          risk: "P0",
          notes: "按量计费",
        },
      ],
      [],
      "写入实景台账测试",
    );

    const payload = renewals.list(today);
    const cnyItem = payload.items.find((i) => i.name === "云存储套餐")!;
    const usdMonthlyItem = payload.items.find((i) => i.name === "Pro 订阅")!;
    const usdAnnualItem = payload.items.find((i) => i.name === "主域名")!;
    const paygItem = payload.items.find((i) => i.name === "G4 算力余额")!;

    expect(cnyItem.monthlyCostCny).toBe(15);
    expect(cnyItem.monthlyCostUsd).toBeNull();
    expect(cnyItem.anomalies).toEqual([]);

    expect(usdMonthlyItem.monthlyCostUsd).toBe(20);
    expect(usdMonthlyItem.monthlyCostCny).toBeNull();
    expect(usdMonthlyItem.anomalies).toEqual([]);

    expect(usdAnnualItem.monthlyCostUsd).toBe(2);
    expect(usdAnnualItem.anomalies).toEqual([]);

    expect(paygItem.missingDate).toBe(false);
    expect(paygItem.alertLevel).toBe("none");
    expect(paygItem.anomalies).toEqual([]);

    expect(payload.summary.monthlyFixedCny).toBe(15);
    expect(payload.summary.monthlyFixedUsd).toBe(22);
    expect(payload.summary.missingP0Count).toBe(0);
    expect(payload.summary.anomalyCount).toBe(0);
  });

  // =========================================================================
  // 5. CredentialSync recovery retry even when wasBackedOff is false
  // =========================================================================
  it("5. triggers catch-up sync onPeerOnline for previously failed peer even when health probe already cleared backoff, then clears retry mark on success", async () => {
    const dirA = makeTempDir("syn-v037-credsync-");
    let peerOnline = false;
    let postCount = 0;
    let getCount = 0;

    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!peerOnline) {
        throw new TypeError("fetch failed");
      }
      if (init?.method === "POST") {
        postCount += 1;
        return new Response(
          JSON.stringify({ appliedApiKeys: 0, appliedMcp: 0, skipped: 0, rejected: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      getCount += 1;
      return new Response(
        JSON.stringify({
          version: 1,
          sourceMachineId: "peer-b",
          exportedAt: "2026-12-12T08:00:00.000Z",
          apiKeyProviders: [],
          mcpSecrets: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const handler = createCredentialSyncHandler(
      {
        dir: dirA,
        closing: false,
        machine: { machineId: "machine-a" },
        nodeConfigs: () => [
          { nodeId: "local", baseUrl: "http://127.0.0.1:18940", isLocal: true, token: "" },
          { nodeId: "peer-b", baseUrl: "http://127.0.0.1:18941", isLocal: false, token: "peer-tok" },
        ],
      } as never,
      { fetchImpl: fetchSpy },
    );

    try {
      // 1. Initial sync fails during upgrade restart (`fetch failed`)
      const failedRun = await handler.syncNow("both");
      expect(failedRun.peersFailed).toBe(1);
      expect(failedRun.results[0]).toMatchObject({ nodeId: "peer-b", ok: false });

      const bridge = getPeerBridge(dirA);
      expect(bridge.isInBackoff("peer-b")).toBe(true);

      // 2. Peer recovers; another health probe clears backoff BEFORE markPeerOnline fires!
      peerOnline = true;
      bridge.recordSuccess("peer-b");
      expect(bridge.isInBackoff("peer-b")).toBe(false);

      // markPeerOnline emits { wasBackedOff: false }, yet pendingRetryPeers MUST still trigger catch-up sync!
      const wasBackedOff = bridge.markPeerOnline("peer-b");
      expect(wasBackedOff).toBe(false);

      await vi.waitFor(() => {
        expect(postCount).toBe(1);
        expect(getCount).toBe(1);
      });

      // 3. Retry mark is cleared after success: another markPeerOnline with wasBackedOff:false does NOT re-sync
      bridge.markPeerOnline("peer-b");
      await new Promise((r) => setTimeout(r, 40));
      expect(postCount).toBe(1);
      expect(getCount).toBe(1);
    } finally {
      handler.dispose();
    }
  });
});
