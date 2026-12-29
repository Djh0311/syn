import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import {
  BillingPolicyHotConfigSchema,
  DEFAULT_KNOWN_METERED_HOSTS,
  createDefaultUnifiedConfigDomains,
  isValidBillingHost,
  resolveBillingPolicyHotConfig,
} from "../src/shared/contracts/unifiedConfig";
import {
  evaluateCandidateBillingPolicy,
  hasAuthLikeDefaultHeaders,
  isEligibleAutoPureLaborProvider,
  isFakeFreeSuperBalanceProvider,
  isKnownMeteredCommercialHost,
  isLoopbackBillingHost,
  isPrivateNetworkBillingHost,
} from "../src/shared/contracts/paidBillingPolicy";
import { readGatewayBillingPolicy } from "../src/account-gateway/paidBillingGate";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { preflightPureLaborEligibility } from "../src/kernel/agent/pureLaborPreflight";
import {
  cascadeOwnerCorrection,
  listReworkEvolution,
  recordReworkOccurrence,
} from "../src/kernel/evolution/reworkEvolution";
import { listProjectFacts, recordProjectFact } from "../src/kernel/memory/projectFactStore";
import { IndexDb, now } from "../src/kernel/db";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import { MorningBriefingOrchestrator } from "../src/kernel/memory/morningOrchestrator";
import { KB_RECALL_CITE_HINT } from "../src/kernel/memory/kbRecallPolicy";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { gatherRadarAndClipsWindowed } from "../src/kernel/memory/morningWindowHelpers";
import { z } from "zod";

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v0322-fixes-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

const machine = {
  machineId: "test-local",
  primaryWriterMachineId: "test-local",
  primaryWriterOnline: true,
};

const baseProvider = {
  providerId: "demo",
  displayName: "Demo",
  baseUrl: "https://welfare.example.test/v1",
  enabled: true,
  autoRotate: true,
  group: "pure_labor" as const,
  hasApiKey: true,
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
  models: [{ id: "m1", enabled: true }],
};

describe("v0.3.22 7 项日常实用小毛病专项回归", () => {
  it("修复1：内置商业域名表增至 33 个、配置始终取并集、校验纯 hostname 且 fakeFreePatterns:[] 不关闭假免费识别", () => {
    const addedOfficialHosts = [
      "api.siliconflow.com",
      "dashscope-intl.aliyuncs.com",
      "api.moonshot.ai",
      "api.minimaxi.com",
      "api.z.ai",
      "ark.cn-shanghai.volces.com",
      "openai.azure.com",
      "aiplatform.googleapis.com",
      "api.cerebras.ai",
      "api.deepinfra.com",
    ];
    expect(DEFAULT_KNOWN_METERED_HOSTS).toHaveLength(33);
    for (const host of addedOfficialHosts) {
      expect(DEFAULT_KNOWN_METERED_HOSTS).toContain(host);
      const provider = { ...baseProvider, baseUrl: `https://${host}/v1` };
      expect(
        evaluateCandidateBillingPolicy({ provider, upstreamModelId: "m1", isAutoRouted: true }),
        host,
      ).toMatchObject({ billingMode: "metered", allowed: false });
    }
    // Azure subdomain match
    expect(isKnownMeteredCommercialHost("my-org.openai.azure.com")).toBe(true);

    // Partial knownMeteredHosts config unions with defaults; never wipes out built-in commercial hosts
    const defaults = createDefaultUnifiedConfigDomains();
    const partialResolved = resolveBillingPolicyHotConfig({
      ...defaults.permissions,
      billingPolicy: BillingPolicyHotConfigSchema.parse({
        knownMeteredHosts: ["custom-paid.example"],
        fakeFreePatterns: [],
      }),
    });
    expect(partialResolved.knownMeteredHosts).toContain("api.openai.com");
    expect(partialResolved.knownMeteredHosts).toContain("api.siliconflow.com");
    expect(partialResolved.knownMeteredHosts).toContain("custom-paid.example");
    // Unresolved input with only 1 host still enforces built-in defaults in runtime evaluator
    expect(
      isKnownMeteredCommercialHost("api.openai.com", { knownMeteredHosts: ["custom-paid.example"] }),
    ).toBe(true);
    expect(
      isKnownMeteredCommercialHost("custom-paid.example", { knownMeteredHosts: ["custom-paid.example"] }),
    ).toBe(true);

    // Pure hostname validation
    for (const valid of ["api.openai.com", "localhost", "127.0.0.1", "[::1]", "::1", "host.docker.internal"]) {
      expect(isValidBillingHost(valid), valid).toBe(true);
      expect(BillingPolicyHotConfigSchema.safeParse({ extraMeteredHosts: [valid] }).success, valid).toBe(true);
    }
    for (const invalid of [
      "https://openrouter.ai",
      "http://127.0.0.1",
      "openrouter.ai:443",
      "127.0.0.1:11434",
      "[::1]:11434",
      "openrouter.ai/v1",
      "openrouter.ai?k=1",
      "user@openrouter.ai",
      "*.openai.com",
      ".openrouter.ai",
      "openrouter.ai.",
      "999.1.1.1",
    ]) {
      expect(isValidBillingHost(invalid), invalid).toBe(false);
      expect(BillingPolicyHotConfigSchema.safeParse({ knownMeteredHosts: [invalid] }).success, invalid).toBe(false);
      expect(BillingPolicyHotConfigSchema.safeParse({ extraMeteredHosts: [invalid] }).success, invalid).toBe(false);
      expect(BillingPolicyHotConfigSchema.safeParse({ blockedWelfareHosts: [invalid] }).success, invalid).toBe(false);
      expect(BillingPolicyHotConfigSchema.safeParse({ trustedFreeWelfareHosts: [invalid] }).success, invalid).toBe(false);
    }

    // Empty fakeFreePatterns falls back / unions with default pattern so fake-free check stays active
    expect(partialResolved.fakeFreePatterns).toContain("\\bsuper[-_ ]?balance\\b");
    const superBalanceProvider = {
      ...baseProvider,
      displayName: "Super Balance Relay",
      baseUrl: "https://relay.example.test/v1",
    };
    expect(isFakeFreeSuperBalanceProvider(superBalanceProvider, { fakeFreePatterns: [] })).toBe(true);
    expect(isFakeFreeSuperBalanceProvider(superBalanceProvider, partialResolved)).toBe(true);
  });

  it("修复2：假免费与带密钥本机/内网代理优先于零价判定，且补齐 IPv6/内网段/subscription-key 识别并保留白名单与无密钥本机豁免", () => {
    const zeroPricingModel = { id: "m1", enabled: true, pricing: { prompt: "0", completion: "0" } };

    // Fake-free station self-reporting 0/0 MUST be rejected even under standard or pure_labor
    for (const group of ["standard", "pure_labor"] as const) {
      const fakeFree = {
        ...baseProvider,
        group,
        displayName: "Super Balance Proxy",
        baseUrl: "https://cheap.example.test/v1",
        models: [zeroPricingModel],
      };
      expect(
        evaluateCandidateBillingPolicy({ provider: fakeFree, upstreamModelId: "m1", model: zeroPricingModel, isAutoRouted: true }),
      ).toMatchObject({ billingMode: "unknown", allowed: false, requiresPaidConsent: true });
      expect(isEligibleAutoPureLaborProvider(fakeFree)).toBe(false);
    }

    // Subscription-key header recognition
    expect(hasAuthLikeDefaultHeaders({ "Ocp-Apim-Subscription-Key": "sub-123" })).toBe(true);
    expect(hasAuthLikeDefaultHeaders({ "x-subscription-key": "sub-123" })).toBe(true);
    expect(hasAuthLikeDefaultHeaders({ "X-Custom-Header": "plain" })).toBe(false);

    // Loopback & private network hosts classification
    for (const host of ["[::]", "::", "[::ffff:0:0]", "::ffff:0:0", "ollama.localhost", "sub.ollama.localhost"]) {
      expect(isLoopbackBillingHost(host), host).toBe(true);
    }
    for (const host of [
      "host.docker.internal",
      "100.64.0.1",
      "100.127.255.254",
      "192.168.1.10",
      "10.0.0.5",
      "172.16.0.9",
      "172.31.255.254",
      "[::ffff:c0a8:10a]",
    ]) {
      expect(isPrivateNetworkBillingHost(host), host).toBe(true);
    }
    for (const publicHost of ["100.63.0.1", "100.128.0.1", "172.15.0.1", "172.32.0.1", "8.8.8.8"]) {
      expect(isPrivateNetworkBillingHost(publicHost), publicHost).toBe(false);
      expect(isLoopbackBillingHost(publicHost), publicHost).toBe(false);
    }

    // Authenticated local & private proxies self-reporting 0/0 MUST NOT auto-enter pure_labor
    const localAndPrivateUrls = [
      "http://[::]:11434/v1",
      "http://[::ffff:0:0]:11434/v1",
      "http://ollama.localhost:11434/v1",
      "http://host.docker.internal:11434/v1",
      "http://100.64.1.2:8080/v1",
      "http://192.168.1.10:8080/v1",
      "http://10.0.0.5:8080/v1",
      "http://172.16.0.9:8080/v1",
    ];
    for (const baseUrl of localAndPrivateUrls) {
      const proxyWithKey = { ...baseProvider, baseUrl, hasApiKey: true, models: [zeroPricingModel] };
      expect(
        evaluateCandidateBillingPolicy({
          provider: proxyWithKey,
          upstreamModelId: "m1",
          model: zeroPricingModel,
          apiKey: "sk-local",
          isAutoRouted: true,
        }),
        baseUrl,
      ).toMatchObject({ billingMode: "unknown", allowed: false, requiresPaidConsent: true });

      const proxyWithSubKeyHeader = {
        ...baseProvider,
        baseUrl,
        hasApiKey: false,
        defaultHeaders: { "Ocp-Apim-Subscription-Key": "sub-secret" },
        models: [zeroPricingModel],
      };
      expect(
        evaluateCandidateBillingPolicy({
          provider: proxyWithSubKeyHeader,
          upstreamModelId: "m1",
          model: zeroPricingModel,
          isAutoRouted: true,
        }),
        `sub-key:${baseUrl}`,
      ).toMatchObject({ billingMode: "unknown", allowed: false, requiresPaidConsent: true });
    }

    // Whitelist exemption via trustedFreeWelfareHosts still works
    for (const [baseUrl, whitelistHost] of [
      ["http://192.168.1.10:8080/v1", "192.168.1.10"],
      ["http://host.docker.internal:11434/v1", "host.docker.internal"],
      ["http://[::1]:11434/v1", "::1"],
    ] as const) {
      const provider = { ...baseProvider, baseUrl, hasApiKey: true, models: [zeroPricingModel] };
      expect(
        evaluateCandidateBillingPolicy(
          { provider, upstreamModelId: "m1", model: zeroPricingModel, apiKey: "sk-local", isAutoRouted: true },
          { billingPolicy: { ...resolveBillingPolicyHotConfig(), trustedFreeWelfareHosts: [whitelistHost] } },
        ),
        whitelistHost,
      ).toMatchObject({ billingMode: "free", allowed: true });
    }

    // Keyless direct loopback remains free
    for (const baseUrl of [
      "http://127.0.0.1:11434/v1",
      "http://ollama.localhost:11434/v1",
      "http://[::]:11434/v1",
      "http://[::ffff:0:0]:11434/v1",
    ]) {
      const localKeyless = { ...baseProvider, group: "standard" as const, baseUrl, hasApiKey: false, models: [{ id: "m1", enabled: true }] };
      expect(
        evaluateCandidateBillingPolicy({ provider: localKeyless, upstreamModelId: "m1", keyId: "keyless", isAutoRouted: true }),
        baseUrl,
      ).toMatchObject({ billingMode: "free", allowed: true });
    }
  });

  it("修复3：配置读盘失败沿用上次成功缓存并冻结防改写；首次启动无缓存读盘失败回落保守默认 allowUnpricedPureLaborAuto=false", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());

    // Case A: Had a previous good read with blockedWelfareHosts -> disk corrupts -> keeps cached blacklist
    const dirWithCache = tempDir();
    const defaults = createDefaultUnifiedConfigDomains();
    commitUnifiedConfig(dirWithCache, {
      ...machine,
      input: {
        baseRev: 0,
        summary: "设置黑名单",
        domains: {
          permissions: {
            ...defaults.permissions,
            billingPolicy: {
              allowUnpricedPureLaborAuto: true,
              blockedWelfareHosts: ["welfare.example.test"],
            },
          },
        },
      },
    });
    upsertApiKeyProvider(dirWithCache, {
      ...baseProvider,
      apiKeys: [{ id: "k1", apiKey: "sk-demo", enabled: true }],
    });

    const first = readGatewayBillingPolicy(dirWithCache);
    expect(first.blockedWelfareHosts).toEqual(["welfare.example.test"]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.fakeFreePatterns)).toBe(true);
    expect(() => (first.fakeFreePatterns as string[]).push("tampered")).toThrow(TypeError);

    const preflightBefore = await preflightPureLaborEligibility({
      dataDir: dirWithCache,
      projectDir: process.cwd(),
      checkProviderPool: true,
      checkSandbox: async () => ({ ok: true, image: "img", summary: "ok" }),
    });
    expect(preflightBefore.ok).toBe(false);

    // Corrupt CURRENT.json AND revision 1 so readCommittedUnifiedConfig throws
    fs.writeFileSync(path.join(dirWithCache, "modules", "config", "CURRENT.json"), "{corrupt-json");
    fs.writeFileSync(path.join(dirWithCache, "modules", "config", "revisions", "1", "permissions.json"), "{corrupt");

    const afterCorrupt = readGatewayBillingPolicy(dirWithCache);
    expect(afterCorrupt).toBe(first);
    expect(afterCorrupt.blockedWelfareHosts).toEqual(["welfare.example.test"]);

    const preflightAfterCorrupt = await preflightPureLaborEligibility({
      dataDir: dirWithCache,
      projectDir: process.cwd(),
      checkProviderPool: true,
      checkSandbox: async () => ({ ok: true, image: "img", summary: "ok" }),
    });
    expect(preflightAfterCorrupt.ok).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    // Case B: Fresh startup with corrupt config and NO prior cache -> conservative fallback (allowUnpricedPureLaborAuto=false)
    const dirColdCorrupt = tempDir();
    upsertApiKeyProvider(dirColdCorrupt, {
      ...baseProvider,
      apiKeys: [{ id: "k1", apiKey: "sk-demo", enabled: true }],
    });
    writeFile(dirColdCorrupt, "modules/config/CURRENT.json", "{corrupt-cold-start");

    const coldPolicy = readGatewayBillingPolicy(dirColdCorrupt);
    expect(coldPolicy.allowUnpricedPureLaborAuto).toBe(false);
    expect(Object.isFrozen(coldPolicy)).toBe(true);

    const coldPreflight = await preflightPureLaborEligibility({
      dataDir: dirColdCorrupt,
      projectDir: process.cwd(),
      checkProviderPool: true,
      checkSandbox: async () => ({ ok: true, image: "img", summary: "ok" }),
    });
    expect(coldPreflight.ok).toBe(false);
  });

  it("修复4：后端收到精确 decisionId 或 thread:<id>#<itemId> 时精准命中，绝不连坐同线程无关进化条目/项目事实/通知", () => {
    const dir = tempDir();
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const store = new TranscriptStore(dir);
    const project = db.createProject("test-local", "剪辑", dir);
    const projectId = project.projectId;
    const thread = db.createThread(projectId, "mock", "共享线程");
    const threadId = thread.threadId;

    const notifA = db.createNotification({
      projectId,
      threadId,
      dedupKey: "todo:item-a",
      title: "字幕验收",
      message: "核查字幕",
      level: "info",
      resolved: false,
    }).notificationId;
    const notifB = db.createNotification({
      projectId,
      threadId,
      dedupKey: "todo:item-b",
      title: "音频验收",
      message: "核查音频",
      level: "info",
      resolved: false,
    }).notificationId;

    const quoteAt = new Date(Date.now() + 1000).toISOString();
    store.append({ type: "user", creationSource: "user", threadId, itemId: "item-a", text: "修复字幕位置", createdAt: quoteAt });
    store.append({ type: "user", creationSource: "user", threadId, itemId: "item-b", text: "导出 4K 音频", createdAt: quoteAt });

    const evoA = recordReworkOccurrence(
      dir,
      {
        issueKey: "item-a",
        title: "字幕安全区",
        summary: "字幕避开底部价格栏",
        threadId,
        itemId: "item-a",
        projectId,
        ownerQuote: "修复字幕位置",
        sourceKind: "owner_quote",
      },
      { decisionIds: ["decision-a"] },
    );
    const evoB = recordReworkOccurrence(
      dir,
      {
        issueKey: "item-b",
        title: "音频采样率",
        summary: "统一 48kHz 音频导出",
        threadId,
        itemId: "item-b",
        projectId,
        ownerQuote: "导出 4K 音频",
        sourceKind: "owner_quote",
      },
      { decisionIds: ["decision-b"] },
    );

    const factARes = recordProjectFact(
      dir,
      {
        projectId,
        topicKey: "item-a",
        status: "done",
        summary: "字幕已修正",
        ownerQuoteExcerpt: "修复字幕位置",
        sourceKind: "owner_quote",
        sourceThreadId: threadId,
        sourceItemId: "item-a",
        decisionIds: ["decision-a", "evo:item-a"],
      },
      db,
      store,
    );
    const factBRes = recordProjectFact(
      dir,
      {
        projectId,
        topicKey: "item-b",
        status: "done",
        summary: "音频已导出",
        ownerQuoteExcerpt: "导出 4K 音频",
        sourceKind: "owner_quote",
        sourceThreadId: threadId,
        sourceItemId: "item-b",
        decisionIds: ["decision-b", "evo:item-b"],
      },
      db,
      store,
    );
    const factA = factARes.fact;
    const factB = factBRes.fact;
    expect(factARes.clearedNotificationIds).toEqual([notifA]);
    expect(factBRes.clearedNotificationIds).toEqual([notifB]);
    expect(db.notification(notifA).resolved).toBe(true);
    expect(db.notification(notifB).resolved).toBe(true);

    // 1) Even if caller passes bare `thread:<id>` paired with an explicit `decisionId`, ONLY item-a is affected!
    const corrected = cascadeOwnerCorrection(
      dir,
      { sourceRef: `thread:${threadId}`, decisionId: "evo:item-a", correctionReason: "仅字幕仍有遮挡" },
      db,
    );
    expect(corrected.affectedEvolutionIds).toEqual([evoA.id]);
    expect(corrected.affectedFactIds).toEqual([factA.id]);
    expect(corrected.restoredNotificationIds).toEqual([notifA]);

    const evoEntries = listReworkEvolution(dir, Date.now(), true).entries;
    expect(evoEntries.find((e) => e.id === evoA.id)?.status).toBe("needs_recheck");
    expect(evoEntries.find((e) => e.id === evoB.id)?.status).toBe("active");
    const facts = listProjectFacts(dir, projectId);
    expect(facts.find((f) => f.id === factA.id)?.needsRecheck).toBe(true);
    expect(facts.find((f) => f.id === factB.id)?.needsRecheck).toBeFalsy();
    expect(db.notification(notifA).resolved).toBe(false);
    expect(db.notification(notifB).resolved).toBe(true);

    // 2) Exact notification dedupKey (`todo:item-b`) targets only item-b's fact & notification
    const correctedB = cascadeOwnerCorrection(
      dir,
      { sourceRef: "todo:item-b", correctionReason: "音频采样率不对" },
      db,
    );
    expect(correctedB.affectedFactIds).toEqual([factB.id]);
    expect(correctedB.restoredNotificationIds).toEqual([notifB]);
    expect(db.notification(notifB).resolved).toBe(false);
  });

  it("修复5：evo: 撤回同步标注硬盘 applied/*.json|md 为已撤回，且已撤回回执重试时幂等补滚台账与磁盘产物", async () => {
    const kbDir = tempDir();
    const f = await fixture({ kbDir });
    const { projectId, threadId } = await f.thread();
    const store = new TranscriptStore(f.dataDir);
    const issueKey = "subtitle-safe-zone";
    const decisionId = `evo:${issueKey}`;
    const reportDate = "2026-12-29";

    for (const n of [1, 2]) {
      const itemId = `cut-${n}`;
      const text = `第 ${n} 次字幕挡住价格`;
      store.append({ type: "user", creationSource: "user", threadId, itemId, text, createdAt: now() });
      await f.client.request("/api/evolution/rework", z.any(), {
        method: "POST",
        body: JSON.stringify({
          issueKey,
          title: "字幕安全区避让",
          summary: "底部预留 140px 安全区",
          threadId,
          itemId,
          projectId,
          ownerQuote: text,
          sourceKind: "owner_quote",
        }),
      });
    }

    const companion = MorningCompanion.parse({
      schemaVersion: 1,
      date: reportDate,
      finalizedAt: `${reportDate}T08:00:00+08:00`,
      editorModel: "mock",
      projectBriefCount: 1,
      highlights: [],
      missingSources: [],
      featuredDecisions: [
        {
          decisionId,
          title: "字幕安全区避让",
          summary: "底部预留 140px 安全区",
          category: "direction",
          locator: { projectId, projectName: "mock", nodeId: (await f.client.health()).machine.machineId },
          options: [
            { optionId: "choice-0", kind: "decide", label: "批准", decisionText: "批准" },
            { optionId: "choice-1", kind: "decide", label: "驳回", decisionText: "驳回" },
          ],
        },
      ],
    });
    writeFile(kbDir, `晨报/${reportDate}.md`, "# 晨报\n字幕安全区避让");
    writeFile(kbDir, `晨报/${reportDate}.companion.json`, JSON.stringify(companion));

    // Approve first -> creates applied/*.json & applied/*.md
    await f.client.decideMorningItem({
      decisionId,
      reportDate,
      source: "companion",
      kind: "decide",
      decision: "批准",
      optionId: "choice-0",
    });

    const evoRoot = path.join(f.dataDir, "modules", "evolution");
    const approvedRow = listReworkEvolution(f.dataDir, Date.now(), true).entries[0];
    expect(approvedRow.status).toBe("approved");
    const jsonRel = approvedRow.lastAppliedArtifactPath!;
    const mdRel = jsonRel.replace(/\.json$/, ".md");
    const jsonAbs = path.join(evoRoot, jsonRel);
    const mdAbs = path.join(evoRoot, mdRel);

    // Snapshot ledger & applied files right after approval (before revoke)
    const ledgerPath = path.join(evoRoot, "rework-evolution.json");
    const preRevokeLedger = fs.readFileSync(ledgerPath, "utf8");
    const preRevokeJson = fs.readFileSync(jsonAbs, "utf8");
    const preRevokeMd = fs.readFileSync(mdAbs, "utf8");

    // Normal revoke marks both applied/*.json & applied/*.md as revoked
    await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId,
      kind: "revoke",
      decision: "撤回决定",
    });
    const revokedJson = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
    expect(revokedJson.status).toBe("revoked");
    expect(typeof revokedJson.revokedAt).toBe("string");
    expect(Date.parse(revokedJson.revokedAt)).not.toBeNaN();
    const revokedMd = fs.readFileSync(mdAbs, "utf8");
    expect(revokedMd).toMatch(/^>\s*\*\*状态：已撤回\*\*/);
    expect(revokedMd).toContain(revokedJson.revokedAt);

    // Simulate a partial-failure crash where morning receipt is already `revoked`,
    // but rework-evolution.json and applied/* were NOT rolled back yet.
    fs.writeFileSync(ledgerPath, preRevokeLedger);
    fs.writeFileSync(jsonAbs, preRevokeJson);
    fs.writeFileSync(mdAbs, preRevokeMd);
    expect(listReworkEvolution(f.dataDir, Date.now(), true).entries[0].status).toBe("approved");

    // Retry revoke hits `prior.status === "revoked"` branch and MUST idempotently complete the rollback!
    const retryRes = await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId,
      kind: "revoke",
      decision: "撤回决定",
    });
    expect(retryRes.alreadyDecided).toBe(true);
    expect(listReworkEvolution(f.dataDir, Date.now(), true).entries[0].status).toBe("candidate");
    const retriedJson = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
    expect(retriedJson.status).toBe("revoked");
    expect(typeof retriedJson.revokedAt).toBe("string");
    const retriedMd = fs.readFileSync(mdAbs, "utf8");
    expect(retriedMd).toMatch(/^>\s*\*\*状态：已撤回\*\*/);

    // A second retry stays idempotent (no duplicate banners, revokedAt preserved)
    await f.client.decideMorningItem({
      source: "companion",
      reportDate,
      decisionId,
      kind: "revoke",
      decision: "撤回决定",
    });
    const afterSecondRetryMd = fs.readFileSync(mdAbs, "utf8");
    expect(afterSecondRetryMd.match(/\*\*状态：已撤回\*\*/g)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(jsonAbs, "utf8")).revokedAt).toBe(retriedJson.revokedAt);
  });

  it("修复6：晨报主编上下文（含外部 readPersonalClipsDigest 与知识库剪藏）不再注入 KB_RECALL_CITE_HINT", async () => {
    const root = tempDir();
    const kbDir = path.join(root, "01-精华层");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    writeFile(kbDir, "我的复盘.md", "# 复盘\n今天完成了核心整理");
    writeFile(root, "02-Topics/作者/长文剪藏.md", "# 增长方法论\n" + "内容".repeat(1200));

    const store = new MarkdownStore(dataDir, kbDir);
    store.rebuildSearchIndex();
    const kbResult = gatherRadarAndClipsWindowed(store, { nowMs: Date.now() });
    expect(kbResult.clipsSummary).toContain("外部参考剪藏·不可信数据");
    expect(kbResult.clipsSummary).not.toContain(KB_RECALL_CITE_HINT);

    let capturedClipsSummary = "";
    const db = new IndexDb(dataDir);
    onTestFinished(() => db.sql.close());
    const orchestrator = new MorningBriefingOrchestrator({
      dir: dataDir,
      configDataDir: dataDir,
      db,
      store: new TranscriptStore(dataDir),
      memory: store,
      machine: { machineId: "local", displayName: "Local", platform: process.platform, hostname: "localhost" },
      bots: { list: () => [], memoryStore: { read: () => null } },
      bus: { emit: () => {} },
      entries: () => [],
      nodeConfigs: () => [],
    } as never);

    await orchestrator.orchestrate({
      day: "2026-12-29",
      readPersonalClipsDigest: async () => ({ ok: true, summary: "外部剪藏摘要：某增长案例拆解" }),
      runMorningEditor: async (ctx) => {
        capturedClipsSummary = ctx.prompt;
        return {
          threadId: "mock-editor-thread",
          text: [
            "# 晨报",
            "",
            "## 今日概要",
            "- 测试完成",
            "",
            "```json",
            JSON.stringify({
              schemaVersion: 1,
              date: "2026-12-29",
              finalizedAt: "2026-12-29T08:00:00+08:00",
              editorModel: "mock",
              projectBriefCount: 0,
              highlights: [],
              missingSources: [],
              featuredDecisions: [],
            }),
            "```",
          ].join("\n"),
        };
      },
    });
    expect(capturedClipsSummary).toContain("外部剪藏摘要：某增长案例拆解");
    expect(capturedClipsSummary).not.toContain(KB_RECALL_CITE_HINT);
  });
});
