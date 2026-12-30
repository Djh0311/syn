// @vitest-environment happy-dom
import { createDefaultUnifiedConfigDomains, resolveBillingPolicyHotConfig } from "../src/shared/contracts/unifiedConfig";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { fetchApiKeyProviderModels, forwardApiKeyChatCompletion, handleApiKeyProviderAdminRoute, upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { parseManualApiKeySelectionHeader, serializeManualApiKeySelectionHeader } from "../src/account-gateway/paidBillingGate";
import { commitUnifiedConfig, readCommittedUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { createModuleStorage } from "../src/infra/gateway/moduleStorage";
import { applyCodexHomeIsolationEnv } from "../src/kernel/agent/codexHomeIsolation";
import { preflightPureLaborEligibility } from "../src/kernel/agent/pureLaborPreflight";
import { assertTurnIdentitySynced, resolveLockedManualSelectedTarget, type EngineHost } from "../src/kernel/agent/types";
import { BotManager } from "../src/kernel/botManager";
import { isProtectedBuiltinOrProjectBot } from "../src/kernel/bots/botLifecycleGuard";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { buildDeliveryHints, readMorningDecisionsLedgerDoc } from "../src/kernel/memory/decisionCoordinator";
import { dispatchDecisionFollowUp, handleMorningDecisionFollowUp, setMorningFollowUpAssessorForTest, type MorningFollowUpContext } from "../src/kernel/memory/decisionFollowUp";
import { KbPrimaryError } from "../src/kernel/memory/kbPrimary";
import { runKbWriteTransaction } from "../src/kernel/memory/kbWriteTx";
import { LedgerStore } from "../src/kernel/memory/ledger";
import { MarkdownStore } from "../src/kernel/memory/markdownStore";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/memory/projectAssistantFleet";
import { handle as handleMemoryModule } from "../src/kernel/modules/memory";
import { commitOrForwardSharedUnifiedConfig, resolveUnifiedConfigWriterState, type UnifiedConfigWriterContext } from "../src/kernel/modules/unifiedConfigRoutes";
import { filterActiveRoomMembers, resolveRunnableRoomParticipants } from "../src/kernel/rooms/roomArchiveGuard";
import { ScheduleClaimStore } from "../src/kernel/scheduleClaims";
import { Scheduler } from "../src/kernel/scheduler";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { BotSidebarPane } from "../src/renderer/features/bots/BotSidebarPane";
import { MorningStageItem } from "../src/renderer/features/memory/morning/MorningStageItem";
import type { MorningStageEntry } from "../src/renderer/features/memory/morning/morningAdapter";
import { apiModelRows } from "../src/renderer/features/usage/managedModels";
import * as wb from "../src/renderer/store/workbenchStore";
import { API_KEY_PAID_CONSENT_REQUIRED, PURE_LABOR_ERROR_CODES, type ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";
import { isProtectedBotRecord } from "../src/shared/contracts/botLifecycle";
import { MASTER_ASSISTANT_BOT_ID } from "../src/shared/contracts/mascot";
import { evaluateCandidateBillingPolicy } from "../src/shared/contracts/paidBillingPolicy";
import * as P from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

const DAY = "2026-12-26";
const NOW = new Date().toISOString();
const setAct = () => { (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true; };
beforeAll(() => { process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE = "1"; setAct(); });
afterEach(() => { setMorningFollowUpAssessorForTest(null); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); setAct(); });

const makeTempDir = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); onTestFinished(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const initTempGitRepo = (prefix: string) => { const d = makeTempDir(prefix); fs.writeFileSync(path.join(d, "README.md"), "# temp\n", "utf8"); execFileSync("sh", ["-c", 'git init -q && git config user.email qa@syn.test && git config user.name QA && git add README.md && git commit -q -m init'], { cwd: d }); return d; };
const makeBotRec = (botId: string, name: string, overrides: Partial<P.BotRecord> = {}): P.BotRecord => ({ botId, name, entryId: "mock", mode: "persistent", recipeFile: "r.md", allowedCommands: [], maxNativeCompacts: 2, nativeCompactCount: 0, compactTriggerRatio: 0.6, postCompactRolloverRatio: 0.58, fallbackRolloverRatio: 0.65, status: "idle", createdAt: NOW, updatedAt: NOW, ...overrides });
const makeFakeReqRes = (headers: Record<string, string> = {}, method = "POST") => {
  const req = Object.assign(new EventEmitter(), { headers, method }) as unknown as IncomingMessage;
  let statusCode = 0;
  const res = Object.assign(new EventEmitter(), { setHeader: () => res, writeHead: (c: number) => ((statusCode = c), res), end: () => res }) as unknown as ServerResponse;
  return { req, res, sendJson: (_r: ServerResponse, _d: unknown, s = 200) => { statusCode = s; }, getStatus: () => statusCode };
};
const makeMemoryReq = (data: Record<string, unknown>) => ({ section: "overview", id: "morning-report", action: "decide", sub: "", rest: [], method: "POST", data, headers: {}, url: new URL("http://localhost/api/overview/morning-report/decide"), auth: { caller: "desktop", tokenId: "tok-local" }, setUndo: () => {}, versions: () => {}, recordConfigHash: () => {}, createdProject: () => {}, cursor: { epoch: "e1", seq: 1 }, current: () => ({ options: {} }), recoverModule: async () => { throw new Error("unused"); }, dispatch: async () => { throw new Error("unused"); } }) as never;
const makeMockBotDeps = () => ({ getEntry: (id: string) => ({ id, label: id, command: "mock", args: [], installed: true, models: [{ modelId: "m1", name: "m1" }], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } }), startThreadTurn: async () => ({ runId: `run-${randomUUID().slice(0, 8)}`, thread: {} as P.ThreadRecord }), isThreadBusy: () => false }) as never;
const flushUi = async () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function mountUi(el: ReactNode) {
  ensureTestStorage();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const prevNodes = wb.useWorkbench.getState().nodes;
  onTestFinished(async () => { await act(async () => root.unmount()); host.remove(); await act(async () => wb.useWorkbench.setState({ nodes: prevNodes })); });
  await act(async () => root.render(el));
  await flushUi();
  return { host, root };
}

describe("Batch 1 Realignment Core Regressions", () => {
  it("1. Billing policy: manual selection passes, auto-pool/fallback/spoofing blocked, verify & forward seams aligned", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const orFree = { providerId: "openrouter", displayName: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", group: "pure_labor" as const, models: [{ id: "meta/llama:free", enabled: true }] };
    const metered = { providerId: "or-paid", displayName: "Paid", baseUrl: "https://openrouter.ai/api/v1", group: "pure_labor" as const, models: [{ id: "anthropic/claude-sonnet-4", enabled: true }] };
    const unknownPl = { providerId: "mystery-labor", displayName: "Mystery", baseUrl: "https://mystery.example.test/v1", group: "pure_labor" as const, models: [{ id: "m:free", enabled: true }] };
    const ollama = { providerId: "local-11434", displayName: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", group: "pure_labor" as const, models: [{ id: "qwen", enabled: true }] };

    for (const [input, expected] of [
      [{ provider: orFree, upstreamModelId: "meta/llama:free", apiKey: "sk-1", keyId: "key-1", manualSelectedTarget: { providerId: "openrouter", upstreamModelId: "meta/llama:free", keyId: "key-1" } }, { allowed: true, executionMode: "manual_selected", billingMode: "free", requiresPaidConsent: false }],
      [{ provider: metered, upstreamModelId: "anthropic/claude-sonnet-4", apiKey: "sk-1", keyId: "key-1", manualSelectedTarget: { providerId: "or-paid", upstreamModelId: "anthropic/claude-sonnet-4", keyId: "key-1" } }, { allowed: true, executionMode: "manual_selected", billingMode: "metered", requiresPaidConsent: false }],
      // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
      [{ provider: unknownPl, upstreamModelId: "m:free", apiKey: "sk-1", keyId: "key-1", manualSelectedTarget: { providerId: "mystery-labor", upstreamModelId: "m:free", keyId: "key-1" } }, { allowed: true, executionMode: "manual_selected", billingMode: "free", requiresPaidConsent: false }],
      [{ provider: metered, upstreamModelId: "anthropic/claude-sonnet-4", apiKey: "sk-1", keyId: "key-1", manualSelectedTarget: { providerId: "or-paid", upstreamModelId: "anthropic/claude-sonnet-4", keyId: "key-1" }, isFallbackCandidate: true }, { allowed: false, executionMode: "auto_routed", requiresPaidConsent: true }],
      // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
      [{ provider: unknownPl, upstreamModelId: "m:free", apiKey: "sk-1" }, { billingMode: "free", allowed: true }],
      [{ provider: orFree, upstreamModelId: "meta/llama:free", apiKey: "sk-1" }, { billingMode: "free", allowed: true }],
      [{ provider: { ...ollama, hasApiKey: true }, upstreamModelId: "qwen", apiKey: "sk-proxy", isAutoRouted: true }, { billingMode: "unknown", allowed: false }],
      [{ provider: { ...ollama, hasApiKey: false, defaultHeaders: { Authorization: "Bearer sk-hdr" } }, upstreamModelId: "qwen", apiKey: "", isAutoRouted: true }, { billingMode: "unknown", allowed: false }],
      [{ provider: { ...ollama, hasApiKey: false }, upstreamModelId: "qwen", apiKey: "", isAutoRouted: true }, { billingMode: "free", allowed: true }],
      [{ provider: { ...metered, allowPaid: true }, upstreamModelId: "anthropic/claude-sonnet-4", apiKey: "sk-1" }, { allowed: true, hasPaidConsent: true, executionMode: "auto_routed" }],
    ] as const) {
      expect(evaluateCandidateBillingPolicy(input as never)).toMatchObject(expected);
    }
    // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
    expect(apiModelRows({ ...unknownPl, hasApiKey: true, enabled: true, createdAt: NOW, updatedAt: NOW } as ApiKeyProviderPublic)[0]?.isFree).toBe(true);
    expect(apiModelRows({ ...orFree, hasApiKey: true, enabled: true, createdAt: NOW, updatedAt: NOW } as ApiKeyProviderPublic)[0]?.isFree).toBe(true);

    const host = "mystery.example.test";
    for (const [provider, policy] of [
      [unknownPl, { allowUnpricedPureLaborAuto: false }],
      [{ ...unknownPl, group: "standard" }, {}],
      [{ ...unknownPl, baseUrl: metered.baseUrl, models: metered.models }, {}],
      [{ ...unknownPl, models: [{ id: "m:free", enabled: true, pricing: { prompt: "1" } }] }, {}],
      [unknownPl, { blockedWelfareHosts: [host] }],
      [ollama, { allowUnpricedPureLaborAuto: false }],
      [{ ...ollama, defaultHeaders: { Authorization: "Bearer sk-hdr" } }, { allowUnpricedPureLaborAuto: false }],
    ] as const) {
      expect(evaluateCandidateBillingPolicy({ provider, upstreamModelId: provider.models[0].id, apiKey: "defaultHeaders" in provider ? "" : "sk-1", isAutoRouted: true } as never,
        { billingPolicy: { ...resolveBillingPolicyHotConfig(), ...policy } as never }).allowed).toBe(false);
    }

    const hdr = serializeManualApiKeySelectionHeader({ providerId: "mystery-labor", upstreamModelId: "m:free", keyId: "key-1" });
    expect([
      parseManualApiKeySelectionHeader({ headers: { "x-syn-manual-target": hdr } }),
      parseManualApiKeySelectionHeader({ headers: { "x-syn-desktop-ui": "1", "x-syn-internal-capability": "1", "x-syn-manual-target": hdr } }),
      parseManualApiKeySelectionHeader({ headers: { "x-syn-desktop-ui": "1", "x-syn-pure-labor-only": "1", "x-syn-manual-target": JSON.stringify({ providerId: "pure-labor", upstreamModelId: "auto", keyId: "key-1" }) } }),
      parseManualApiKeySelectionHeader({ headers: { "x-syn-desktop-ui": "1", "x-syn-manual-target": JSON.stringify({ providerId: "mystery-labor", upstreamModelId: "m:free" }) } }),
      parseManualApiKeySelectionHeader({ headers: { "x-syn-desktop-ui": "1", "x-syn-pure-labor-only": "1", "x-syn-manual-target": hdr } }),
    ]).toEqual([undefined, undefined, undefined, undefined, { providerId: "mystery-labor", upstreamModelId: "m:free", keyId: "key-1" }]);

    const dataDir = makeTempDir("syn-b1-bill-");
    const repoDir = initTempGitRepo("syn-b1-repo-");
    upsertApiKeyProvider(dataDir, { providerId: "mystery-labor", displayName: "Mystery", baseUrl: "https://mystery.example.test/v1", apiKeys: [{ id: "key-1", label: "K1", apiKey: "sk-k1", enabled: true }, { id: "key-2", label: "K2", apiKey: "sk-k2", enabled: true }], group: "pure_labor", autoRotate: true, enabled: true, models: [{ id: "m1", enabled: true }] });
    upsertApiKeyProvider(dataDir, { providerId: "ollama-keyless", displayName: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", enabled: true, models: [{ id: "qwen", enabled: true }] });

    const mkTh = (modelId: string): P.ThreadRecord => ({ threadId: "t1", projectId: "p1", entryId: "lenny", title: "u", modelId, originKind: "user", status: "idle", queuedCount: 0, archived: false, lastActivityAt: NOW, createdAt: NOW, updatedAt: NOW });
    const fakeHost = { dir: dataDir } as unknown as EngineHost;
    expect([
      resolveLockedManualSelectedTarget(fakeHost, mkTh("apikey/mystery-labor/m1"), { creationSource: "user", canAuthorize: true }),
      resolveLockedManualSelectedTarget(fakeHost, mkTh("apikey/ollama-keyless/qwen"), { creationSource: "user", canAuthorize: true }),
      resolveLockedManualSelectedTarget(fakeHost, mkTh("apikey/mystery-labor/m1"), { creationSource: "user", canAuthorize: false }),
      resolveLockedManualSelectedTarget(fakeHost, mkTh("apikey/mystery-labor/m1"), { creationSource: "mcp" }),
      resolveLockedManualSelectedTarget(fakeHost, mkTh("apikey/nonexistent/m1"), { creationSource: "user", canAuthorize: true }),
    ]).toEqual([{ providerId: "mystery-labor", upstreamModelId: "m1", keyId: "key-1" }, { providerId: "ollama-keyless", upstreamModelId: "qwen", keyId: "keyless" }, undefined, undefined, undefined]);

    const okSandbox = async () => ({ ok: true, image: "img", summary: "ok" });
    // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
    expect(await preflightPureLaborEligibility({ projectDir: repoDir, dataDir, checkSandbox: okSandbox, checkProviderPool: true })).toMatchObject({ ok: true });
    expect(await preflightPureLaborEligibility({ projectDir: repoDir, dataDir, checkSandbox: okSandbox, checkProviderPool: true, targetProviderId: "mystery-labor", targetModelId: "m1", isManualTarget: true })).toMatchObject({ ok: true });

    const verifyFetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK verified." } }] }), { status: 200, headers: { "content-type": "application/json" } }));
    const verifyBody = { modelId: "m1", customProbes: [{ id: "p1", title: "Ping", category: "custom", description: "d", prompt: "OK", maxOutputTokens: 128 }], probeIds: ["p1"] };
    const nonDeskIo = makeFakeReqRes({ "content-length": "10", "x-syn-desktop-ui": "1", "x-syn-internal-capability": "1" });
    // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
    await handleApiKeyProviderAdminRoute({ req: nonDeskIo.req, res: nonDeskIo.res, path: "/api/api-key-providers/mystery-labor/verify", dataDir, readBody: async () => verifyBody, sendJson: nonDeskIo.sendJson, fetchImpl: verifyFetch as unknown as typeof fetch });
    expect([nonDeskIo.getStatus(), verifyFetch.mock.calls.length]).toEqual([200, 1]);
    const deskIo = makeFakeReqRes({ "content-length": "10", "x-syn-desktop-ui": "1" });
    await handleApiKeyProviderAdminRoute({ req: deskIo.req, res: deskIo.res, path: "/api/api-key-providers/mystery-labor/verify", dataDir, readBody: async () => verifyBody, sendJson: deskIo.sendJson, fetchImpl: verifyFetch as unknown as typeof fetch });
    expect([deskIo.getStatus(), verifyFetch.mock.calls.length]).toEqual([200, 2]);

    const forwardFetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }), { status: 200 }));
    const runFwd = async (requestedModel: string, headers: Record<string, string>, callId: string) => {
      const io = makeFakeReqRes(headers);
      await forwardApiKeyChatCompletion({ dataDir, requestedModel, body: { model: requestedModel, stream: false, messages: [{ role: "user", content: "hi" }] }, req: io.req, res: io.res, sendJson: io.sendJson, callId, fetchImpl: forwardFetch as unknown as typeof fetch });
      return io.getStatus();
    };
    const manualHdr = serializeManualApiKeySelectionHeader({ providerId: "mystery-labor", upstreamModelId: "m1", keyId: "key-1" });
    // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
    expect(await runFwd("apikey/mystery-labor/m1", {}, "c1")).toBe(200);
    expect(await runFwd("apikey/mystery-labor/m1", { "x-syn-desktop-ui": "1", "x-syn-manual-target": manualHdr }, "c2")).toBe(200);
    // [未标价纯苦力按未知计费 → 默认免费放行 → V1 未命中商业、黑名单或假免费规则]
    expect(await runFwd("apikey/pure-labor/auto", { "x-syn-pure-labor-only": "1", "x-syn-desktop-ui": "1", "x-syn-manual-target": manualHdr }, "c3")).toBe(200);
    expect(forwardFetch).toHaveBeenCalledTimes(3); // Each accepted request hits exactly one key.

    // [未标价默认拒绝 → 热关后复测原拒绝路径 → V1 不能冒用手选授权或换密钥付费]
    commitUnifiedConfig(dataDir, { machineId: "wsl-1", primaryWriterMachineId: "wsl-1", primaryWriterOnline: true,
      input: { baseRev: 0, summary: "关闭未标价纯苦力", domains: { permissions: {
        ...createDefaultUnifiedConfigDomains().permissions, billingPolicy: { ...resolveBillingPolicyHotConfig(), allowUnpricedPureLaborAuto: false },
      } } } });
    expect(await preflightPureLaborEligibility({ projectDir: repoDir, dataDir, checkSandbox: okSandbox, checkProviderPool: true }))
      .toMatchObject({ ok: false, code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE });
    await expect(handleApiKeyProviderAdminRoute({ req: nonDeskIo.req, res: nonDeskIo.res, path: "/api/api-key-providers/mystery-labor/verify",
      dataDir, readBody: async () => verifyBody, sendJson: nonDeskIo.sendJson, fetchImpl: verifyFetch }))
      .rejects.toMatchObject({ statusCode: 403, code: API_KEY_PAID_CONSENT_REQUIRED });
    expect(verifyFetch).toHaveBeenCalledTimes(2);
    forwardFetch.mockClear().mockImplementation(async () => Response.json({ error: { message: "502" } }, { status: 502 }));
    expect(await runFwd("apikey/mystery-labor/m1", {}, "closed1")).toBe(403);
    await runFwd("apikey/mystery-labor/m1", { "x-syn-desktop-ui": "1", "x-syn-manual-target": manualHdr }, "closed2");
    // [虚拟池逐项拒绝 403 → 无可用候选 503 → V1 纯苦力耗尽不得转付费]
    expect(await runFwd("apikey/pure-labor/auto", { "x-syn-pure-labor-only": "1", "x-syn-desktop-ui": "1", "x-syn-manual-target": manualHdr }, "closed3")).toBe(503);
    expect(forwardFetch).toHaveBeenCalledTimes(1);

    await fetchApiKeyProviderModels(dataDir, "mystery-labor", { fetchImpl: (async () => new Response(JSON.stringify({ data: [{ id: "m1", pricing: { prompt: "0", completion: "0" } }] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch });
    expect(await preflightPureLaborEligibility({ projectDir: repoDir, dataDir, checkSandbox: okSandbox, checkProviderPool: true })).toMatchObject({ ok: true });
  });

  it("2. Morning decision: amend/toolCallId decisionRev, local/remote sendBotMessage, pending_sync/postSync/artifact/stale-claim guards", async () => {
    const root = makeTempDir("syn-b1-morning-");
    const [kbDir, projDir] = [path.join(root, "01-精华层"), path.join(root, "proj-beta")];
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "deliverables"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "deliverables/spec.md"), "# Spec v1\n", "utf8");
    const artSha = createHash("sha256").update("# Spec v1\n").digest("hex");
    const store = new MarkdownStore(root, kbDir);
    const ledger = new LedgerStore(store, root);
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("local-mach", "BetaProj", projDir);
    const [waitTh, movedTh, archTh] = ["等待窗", "新题窗", "归档窗"].map((t) => db.createThread(proj.projectId, "mock", t, null, { originKind: "user" }));
    db.update(archTh.threadId, { archived: true });
    const bots = new BotManager(db, new EventBus(() => {}), new TranscriptStore(root), root, makeMockBotDeps());
    const bot = bots.create({ name: "Beta项目助手", mode: "persistent", entryId: "mock", projectId: proj.projectId });
    bots.saveRecipe(bot.botId, `${PROJECT_ASSISTANT_RECIPE_MARKER}\n# Beta\n`);
    const botTh = db.createThread(proj.projectId, "mock", "Beta助手对话", null, { originKind: "bot", originId: bot.botId, botId: bot.botId });
    db.updateBot(bot.botId, { activeThreadId: botTh.threadId });

    let activeTc = "tc-1";
    const writeComp = (tc: string) => {
      const mkDec = (decisionId: string, category: P.MorningCompanionDecision["category"], locator: P.MorningCompanionDecision["locator"], options: P.MorningCompanionDecision["options"] = [{ optionId: "o1", label: "继续", decisionText: "推进", kind: "decide" }]) =>
        ({ decisionId, category, title: decisionId, summary: "s", options, locator });
      const waitLoc = { projectName: "BetaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: waitTh.threadId, toolCallId: tc };
      const comp = P.MorningCompanion.parse({
        schemaVersion: 1, date: DAY, finalizedAt: `${DAY}T08:00:00+08:00`, editorModel: "gpt-6.3-astra[high]", highlights: [], missingSources: [], projectBriefCount: 1,
        featuredDecisions: [
          mkDec("dec-rec", "direction", waitLoc), mkDec("dec-wait", "answer_question", waitLoc),
          mkDec("dec-moved", "direction", { projectName: "BetaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: movedTh.threadId, toolCallId: "tc-old" }),
          mkDec("dec-arch", "direction", { projectName: "BetaProj", projectId: proj.projectId, nodeId: "local-mach", threadId: archTh.threadId }),
          mkDec("dec-ask", "direction", waitLoc), mkDec("dec-sync", "answer_question", waitLoc), mkDec("dec-post", "answer_question", waitLoc),
          mkDec("dec-art", "accept_artifact", { projectName: "BetaProj", projectId: proj.projectId, nodeId: "local-mach", artifactRelPath: "deliverables/spec.md", artifactVersion: "v1", artifactSha256: artSha }, [
            { optionId: "op-plain", label: "看看", decisionText: "看看", kind: "decide", resolution: "confirmed" },
            { optionId: "op-ok", label: "通过", decisionText: "验收通过", kind: "accept_artifact", resolution: "confirmed" },
            { optionId: "op-no", label: "退回", decisionText: "退回修改", kind: "reject_artifact", resolution: "rejected" },
          ]),
        ],
      });
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.md`), `# ${DAY}\n`, "utf8");
      fs.writeFileSync(path.join(kbDir, `晨报/${DAY}.companion.json`), JSON.stringify(comp), "utf8");
    };
    writeComp("tc-1");

    const answerSpy = vi.fn(async () => ({ answered: true }));
    const botSendSpy = vi.spyOn(bots, "sendMessage");
    const ctx = {
      dir: root, machine: { machineId: "local-mach", displayName: "Local", osKind: "linux" as const },
      db, store: new TranscriptStore(root), memory: store, ledger, bots, publishMemory: vi.fn(),
      engine: {
        pending: () => [], resolve: vi.fn(), answerQuestion: answerSpy, sendMessage: vi.fn(),
        pendingQuestion: (tid: string): P.PendingQuestionCard | null =>
          tid === waitTh.threadId ? { toolCallId: activeTc, status: "pending", createdAt: NOW, questions: [{ id: "q1", header: "h", question: "q?", multiSelect: false, options: [] }] }
            : tid === movedTh.threadId ? { toolCallId: "tc-OTHER", status: "pending", createdAt: NOW, questions: [{ id: "q2", header: "h", question: "other?", multiSelect: false, options: [] }] } : null,
      },
      nodeConfigs: () => [{ nodeId: "local", label: "Local", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [] }),
    };
    const decide = (data: Record<string, unknown>) => handleMemoryModule(ctx as never, makeMemoryReq({ source: "companion", reportDate: DAY, ...data }));

    expect((await decide({ decisionId: "dec-rec", intent: "record", decision: "仅记档" })).followUp?.phase).toBe("recorded");
    const r1 = await decide({ decisionId: "dec-wait", intent: "continue", decision: "方案A", targetToolCallId: "tc-1" });
    const r2 = await decide({ decisionId: "dec-wait", kind: "amend", intent: "continue", decision: "方案B" });
    writeComp("tc-2");
    activeTc = "tc-2";
    const r3 = await decide({ decisionId: "dec-wait", intent: "continue", decision: "新实例", targetToolCallId: "tc-2" });
    expect([r1.decisionReceipt?.decisionRev, r2.decisionReceipt?.decisionRev, r3.decisionReceipt?.decisionRev]).toEqual([1, 2, 3]);
    expect([r1.followUp?.dispatchId, r2.followUp?.dispatchId, r3.followUp?.dispatchId]).toEqual(["morning-dispatch:dec-wait:rev1", "morning-dispatch:dec-wait:rev2", "morning-dispatch:dec-wait:rev3"]);
    expect(answerSpy).toHaveBeenCalledTimes(3);

    const beforeThreads = db.threads().length;
    expect((await decide({ decisionId: "dec-arch", intent: "continue", decision: "交助手" })).followUp?.target).toMatchObject({ mode: "assistant_handoff", botId: bot.botId, threadId: botTh.threadId });
    expect((await decide({ decisionId: "dec-moved", intent: "continue", decision: "继续原事" })).followUp?.target?.mode).toBe("assistant_handoff");
    expect(((botSendSpy.mock.calls[1] as unknown[])[1] as P.SendBotMessageRequest).text).toContain("切勿干扰原窗当前问题");
    expect(db.threads().length).toBe(beforeThreads);

    // Remote handoff via client.sendBotMessage (project-only) + never fallback by projectName when explicit projectId missing
    const rBot = makeBotRec("rb-1", "Remote助手", { projectId: "rp-1", isProjectAssistant: true, enabled: true });
    const rSend = vi.fn(async (): Promise<P.SendBotMessageResponse> => ({ bot: rBot, thread: { threadId: "r-th-1" } as P.ThreadRecord, runId: "r-run", queued: false, deduplicated: false }));
    const rCtx: MorningFollowUpContext = {
      ...(ctx as unknown as MorningFollowUpContext),
      nodeConfigs: () => [{ nodeId: "local", label: "L", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }, { nodeId: "remote-mac", label: "Mac", baseUrl: "http://127.0.0.1:2", isLocal: false, token: "t" }],
      nodeStatus: async () => ({ localNodeId: "local", nodes: [{ nodeId: "local", label: "L", isLocal: true, online: true, machineId: "local-mach" }, { nodeId: "remote-mac", label: "Mac", isLocal: false, online: true, machineId: "remote-mach" }] }),
      createRemoteClient: () => ({ snapshot: async () => ({ projects: [{ projectId: "rp-1", machineId: "remote-mach", name: "RemoteProj", cwd: "/tmp/rp", isSystem: false, assistantBotId: "rb-1", createdAt: NOW, updatedAt: NOW }], bots: [rBot] }) as never, listBots: async () => [rBot], sendBotMessage: rSend }),
    };
    const rReq = P.MorningDecideRequest.parse({ source: "companion", reportDate: DAY, decisionId: "dec-rem", intent: "continue", decision: "远端推进", projectName: "RemoteProj", targetNodeId: "remote-mac" });
    const rRec: P.MorningDecisionReceipt = { decisionId: "dec-rem", decisionRev: 1, status: "decided", decisionText: "远端推进", projectName: "RemoteProj", sourceProjectId: "rp-1", sourceNodeId: "remote-mac", decidedAt: NOW };
    expect((await handleMorningDecisionFollowUp(rCtx, { request: rReq, receipt: rRec, hints: buildDeliveryHints(store, rReq, rRec) })).followUp.target).toMatchObject({ mode: "assistant_handoff", botId: "rb-1", threadId: "r-th-1" });
    expect((await dispatchDecisionFollowUp(rCtx, { intent: "continue", request: rReq, receipt: { ...rRec, decisionId: "dec-rem-miss", sourceProjectId: "rp-missing" }, hints: buildDeliveryHints(store, rReq, rRec), assessedAt: NOW, questions: [], targetInfo: { isLocal: false, projectId: "rp-missing", projectArchived: false, target: { mode: "assistant_handoff", nodeId: "remote-mac", projectId: "rp-missing" } } })).followUp.phase).toBe("blocked");
    expect(rSend).toHaveBeenCalledTimes(1);

    // discardedOnFailure -> blocked + cleans idempotency row; stale __claiming__ recovers
    botSendSpy.mockResolvedValueOnce({ bot, thread: botTh, runId: "r-disc", queued: true, deduplicated: false, discardedOnFailure: true });
    const dReq = P.MorningDecideRequest.parse({ source: "companion", reportDate: DAY, decisionId: "dec-disc", intent: "continue", decision: "丢弃回归", projectName: "BetaProj", targetNodeId: "local-mach", targetThreadId: archTh.threadId });
    const dRec: P.MorningDecisionReceipt = { decisionId: "dec-disc", decisionRev: 1, status: "decided", decisionText: "丢弃回归", projectName: "BetaProj", sourceProjectId: proj.projectId, sourceNodeId: "local-mach", sourceThreadId: archTh.threadId, decidedAt: NOW };
    expect((await handleMorningDecisionFollowUp(ctx as unknown as MorningFollowUpContext, { request: dReq, receipt: dRec, hints: buildDeliveryHints(store, dReq, dRec) })).followUp.phase).toBe("blocked");
    expect(db.sql.prepare("SELECT 1 FROM idempotency_requests WHERE thread_id=?").get("morning-dispatch:dec-disc")).toBeUndefined();
    db.sql.prepare("INSERT INTO idempotency_requests(thread_id,request_id,run_id,response_json,created_at) VALUES(?,?,?,?,?)").run("morning-dispatch:dec-stale", "morning-dispatch:dec-stale:rev1", "__claiming__", '{"status":"in_flight"}', new Date(Date.now() - 5 * 60_000).toISOString());
    expect((await handleMorningDecisionFollowUp(ctx as unknown as MorningFollowUpContext, { request: { ...dReq, decisionId: "dec-stale" }, receipt: { ...dRec, decisionId: "dec-stale" }, hints: buildDeliveryHints(store, { ...dReq, decisionId: "dec-stale" }, { ...dRec, decisionId: "dec-stale" }) })).followUp.phase).toBe("dispatched");

    const flushSpy = vi.spyOn(store, "flushPending").mockRejectedValueOnce(new KbPrimaryError(504, "GATEWAY_TIMEOUT", "timeout"));
    const p504 = await decide({ decisionId: "dec-sync", intent: "continue", decision: "推进" });
    expect(p504.followUp?.phase).toBe("pending_sync");
    const modeSpy = vi.spyOn(store, "getStorageMode").mockReturnValue("primary");
    const okSync: P.KbSyncPublishResult = { status: "ok", at: NOW, commitSha: "sha1", paths: [], detail: "ok", usedTailscale: false };
    const retrySync = (val: P.KbSyncPublishResult | null) => { flushSpy.mockResolvedValue(val as P.KbSyncPublishResult); return runKbWriteTransaction(() => decide({ decisionId: "dec-sync", intent: "continue", decision: "推进", retryDeliveryOf: p504.changeId })); };
    expect([(await retrySync(null)).followUp?.phase, (await retrySync({ ...okSync, status: "skipped" })).followUp?.phase, (await retrySync(okSync)).followUp?.phase]).toEqual(["pending_sync", "pending_sync", "dispatched"]);
    modeSpy.mockRestore();
    flushSpy.mockResolvedValueOnce(okSync).mockRejectedValueOnce(new KbPrimaryError(409, "CONFLICT", "post-sync 409"));
    expect(await decide({ decisionId: "dec-post", intent: "continue", decision: "post409" })).toMatchObject({ followUp: { phase: "dispatched" }, kbSync: { status: "failed" } });
    flushSpy.mockRestore();

    await expect(decide({ decisionId: "dec-art", optionId: "op-plain", kind: "decide", resolution: "confirmed", decision: "看看" })).rejects.toMatchObject({ status: 400 });
    expect((await decide({ decisionId: "dec-art", optionId: "op-ok", kind: "accept_artifact", resolution: "confirmed", decision: "验收通过", artifactRelPath: "deliverables/spec.md", artifactVersion: "v1", artifactSha256: artSha })).decisionReceipt?.status).toBe("artifact_accepted");
    expect((await decide({ decisionId: "dec-art", optionId: "op-no", kind: "amend", resolution: "rejected", decision: "退回修改", artifactRelPath: "deliverables/spec.md", artifactVersion: "v1", artifactSha256: artSha })).decisionReceipt).toMatchObject({ status: "artifact_rejected", decisionRev: 2 });
    setMorningFollowUpAssessorForTest(() => ({ summary: "确认范围", questions: [{ questionId: "q-s", question: "只改样式？" }] }));
    expect((await decide({ decisionId: "dec-ask", intent: "rework", decision: "退回" })).followUp?.phase).toBe("awaiting_confirmation");
    const callsBefore = answerSpy.mock.calls.length;
    const confirmArgs = { decisionId: "dec-ask", intent: "rework", decision: "退回", confirmFollowUp: true, followUpAnswers: [{ questionId: "q-s", answer: "是" }] };
    expect([(await decide(confirmArgs)).followUp?.phase, (await decide(confirmArgs)).followUp?.phase, answerSpy.mock.calls.length]).toEqual(["dispatched", "dispatched", callsBefore + 1]);
    db.sql.prepare("UPDATE projects SET archive_state='archived' WHERE project_id=?").run(proj.projectId);
    expect([(await decide({ decisionId: "dec-wait", kind: "amend", intent: "continue", decision: "归档后" })).followUp?.phase, readMorningDecisionsLedgerDoc(store).receipts["dec-wait"]?.decisionRev]).toEqual(["blocked", 4]);
  });

  it("3. Room archived member skip, identity sync & Codex graceful allow, unified config soft-start & paired non-WSL 503", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = makeTempDir("syn-b1-guards-");
    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const [pA, pB] = ["ActiveA", "ArchB"].map((n) => db.createProject("m1", n, makeTempDir(`syn-b1-${n}-`)));
    const bots = new BotManager(db, new EventBus(() => {}), new TranscriptStore(root), root, makeMockBotDeps());
    const [bA, bB] = [pA, pB].map((p, i) => bots.create({ name: `B${i}`, mode: "persistent", entryId: "mock", projectId: p.projectId }));
    db.sql.prepare("UPDATE projects SET archive_state='archived' WHERE project_id=?").run(pB.projectId);
    const dummyRoom = { roomId: "r", title: "r", targetProjectId: pA.projectId, members: [], messages: [], createdAt: NOW, updatedAt: NOW } as never;
    const filtered = filterActiveRoomMembers({ db, findBot: (id) => bots.get(id) }, dummyRoom, [{ memberId: "m-a", label: "活跃席A", entryId: "mock", botId: bA.botId }, { memberId: "m-b", label: "归档席B", entryId: "mock", botId: bB.botId }]);
    expect([filtered.active.map((m) => m.memberId), filtered.notice?.includes("归档席B")]).toEqual([["m-a"], true]);
    expect(() => resolveRunnableRoomParticipants({ db, findBot: (id) => bots.get(id) }, dummyRoom, [{ memberId: "m-b", label: "归档席B", entryId: "mock", botId: bB.botId }])).toThrow(/暂不可用/);

    await expect(assertTurnIdentitySynced({ notifyTurnIdentity: vi.fn(async () => false) } as unknown as EngineHost, { role: "subagent", threadId: "t1", turnId: "u1", creationSource: "subagent" }, "t1", "u1", "http://127.0.0.1:3460/mcp/hub")).resolves.toBeUndefined();
    await expect(assertTurnIdentitySynced({ notifyTurnIdentity: vi.fn(async () => { throw new Error("down"); }) } as unknown as EngineHost, { role: "schedule", threadId: "t2", turnId: "u2", creationSource: "schedule" }, "t2", "u2", "http://127.0.0.1:3460/mcp/hub")).resolves.toBeUndefined();
    expect(warnSpy.mock.calls.map((a) => a.join(" ")).filter((l) => l.includes("降级告警放行")).length).toBeGreaterThanOrEqual(2);

    const [srcHome, cfgCorrupt, cfgSym] = ["src", "corrupt", "sym"].map((k) => makeTempDir(`syn-b1-codex-${k}-`));
    fs.writeFileSync(path.join(srcHome, "AGENTS.md"), "# personal\n", "utf8");
    fs.writeFileSync(path.join(srcHome, "auth.json"), "{}", "utf8");
    const codexEntry = { id: "codex", label: "Codex", command: "codex", args: [], installed: true, models: [], capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true } } as never;
    const dummyTh = { threadId: "t-c", projectId: "p-1", entryId: "codex" } as never;
    fs.mkdirSync(path.join(cfgCorrupt, "modules/config"), { recursive: true });
    fs.writeFileSync(path.join(cfgCorrupt, "modules/config/CURRENT.json"), "{bad", "utf8");
    const envC = applyCodexHomeIsolationEnv(cfgCorrupt, dummyTh, codexEntry, { CODEX_HOME: srcHome });
    expect(envC?.CODEX_HOME && envC.CODEX_HOME !== srcHome && fs.existsSync(path.join(envC.CODEX_HOME, "auth.json")) && !fs.existsSync(path.join(envC.CODEX_HOME, "AGENTS.md"))).toBe(true);
    fs.mkdirSync(path.join(cfgSym, "modules/config"), { recursive: true });
    const outside = path.join(makeTempDir("syn-b1-out-"), "secret.md");
    fs.writeFileSync(outside, "s", "utf8");
    fs.symlinkSync(outside, path.join(cfgSym, "modules/config/global-rules.md"));
    expect(() => applyCodexHomeIsolationEnv(cfgSym, dummyTh, codexEntry, { CODEX_HOME: srcHome })).toThrow(/全局规则源文件安全校验失败/);

    const uDir = makeTempDir("syn-b1-ucfg-");
    commitUnifiedConfig(uDir, { machineId: "wsl-1", primaryWriterMachineId: "wsl-1", primaryWriterOnline: true, input: { baseRev: 0, summary: "v1", globalRulesMd: "# R\n" } });
    fs.unlinkSync(path.join(uDir, "modules/config/revisions/1/global-rules.md"));
    expect(readCommittedUnifiedConfig(uDir)).toMatchObject({ initialized: true, globalRulesUnavailable: true, globalRulesMd: "" });
    commitUnifiedConfig(uDir, { machineId: "wsl-1", primaryWriterMachineId: "wsl-1", primaryWriterOnline: true, input: { baseRev: 1, summary: "v2", domains: { "roles-and-preferences": { defaultPermissionMode: "auto", roles: {}, preferences: {} } } } });
    expect(fs.existsSync(path.join(uDir, "modules/config/revisions/2/global-rules.md"))).toBe(false);
    const peerOff = { nodeId: "peer", label: "WSL", baseUrl: "http://10.0.0.2:2", isLocal: false, online: false, version: null };
    const macCtx: UnifiedConfigWriterContext = {
      dir: makeTempDir("syn-b1-mac-"), machine: { machineId: "mac-1", displayName: "Mac", hostname: "mac.local", osKind: "mac" },
      nodeConfigs: () => [{ nodeId: "local", label: "Mac", baseUrl: "http://127.0.0.1:1", isLocal: true, token: "" }, { nodeId: "peer", label: "WSL", baseUrl: "http://10.0.0.2:2", isLocal: false, token: "t" }],
      lastNodeStatus: [peerOff],
      nodeStatus: async () => ({ localNodeId: "local", source: "probe", nodes: [{ nodeId: "local", label: "Mac", baseUrl: "http://127.0.0.1:1", isLocal: true, online: true, version: "0.3.17", machineId: "mac-1", osKind: "mac" }, peerOff] }) as never,
    };
    expect(await resolveUnifiedConfigWriterState(macCtx, readCommittedUnifiedConfig(macCtx.dir), true)).toMatchObject({ isPrimaryWriter: false, primaryWriterOnline: false });
    await expect(commitOrForwardSharedUnifiedConfig(macCtx, { buildInput: (c) => ({ baseRev: c.current?.currentRev ?? 0, summary: "w" }) })).rejects.toMatchObject({ statusCode: 503, code: "PRIMARY_WRITER_OFFLINE" });
  });

  it("4. Schedule claims corruption watermark guard, legacy disabled schedule allow, ordinary custom bot not mis-locked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = makeTempDir("syn-b1-bugs-");
    const claimStore = new ScheduleClaimStore(createModuleStorage(root, "automation"));
    const slotReq = { machineId: "m1", scheduleId: "s1", projectId: "p1", archiveEpoch: 0, scheduleRev: 1, timezone: "UTC", slot: "2026-12-26T09:00" };
    const claimsPath = path.join(root, "modules/automation/schedule-claims.json");
    expect([claimStore.claimSlot(slotReq), claimStore.claimSlot(slotReq)]).toEqual([expect.objectContaining({ claimed: true, corrupted: false }), expect.objectContaining({ claimed: false, corrupted: false })]);
    fs.writeFileSync(claimsPath, "{broken", "utf8");
    expect([claimStore.claimSlot({ ...slotReq, slot: "2026-12-26T09:01" }), fs.readFileSync(claimsPath, "utf8")]).toEqual([expect.objectContaining({ claimed: false, corrupted: true }), "{broken"]);

    const db = new IndexDb(root);
    onTestFinished(() => db.sql.close());
    const proj = db.createProject("m1", "SchedProj", makeTempDir("syn-b1-sp-"));
    const enqueued: string[] = [];
    const scheduler = new Scheduler(db, new EventBus(() => {}), {
      dataDir: root, machineId: "m1", timezone: "UTC", lookupEntry: (id) => ({ automationAllowed: id !== "devin" }),
      enqueueSlot: (_s, slot) => enqueued.push(slot), startScheduledThread: async () => { throw new Error("unused"); },
      isThreadActive: () => false, archiveThread: () => {}, notify: () => {},
    });
    scheduler.create({ name: "每分钟", projectId: proj.projectId, entryId: "mock", cron: "* * * * *", prompt: "ping", enabled: true });
    await scheduler.tick(new Date("2026-12-26T10:05:00.000Z"));
    expect([enqueued, fs.existsSync(path.join(root, "modules/automation/last-scan.json"))]).toEqual([[], false]);
    fs.writeFileSync(claimsPath, JSON.stringify({ version: 1, claims: [], issues: {} }), "utf8");
    await scheduler.tick(new Date("2026-12-26T10:06:00.000Z"));
    expect(enqueued).toEqual(["2026-12-26T10:05", "2026-12-26T10:06"]);

    expect(() => scheduler.create({ name: "禁用", projectId: proj.projectId, entryId: "devin", cron: "0 9 * * *", prompt: "r", enabled: true })).toThrow(/未开放后台定时自动化/);
    const legacy = db.createSchedule({ name: "历史Devin", projectId: proj.projectId, entryId: "devin", cron: "0 9 * * *", cronText: "每天", prompt: "r", enabled: true, autoArchiveOnSuccess: true });
    expect(scheduler.update(legacy.scheduleId, { enabled: false }).enabled).toBe(false);
    expect(() => scheduler.update(legacy.scheduleId, { enabled: true })).toThrow(/未开放后台定时自动化/);

    const bots = new BotManager(db, new EventBus(() => {}), new TranscriptStore(root), root, makeMockBotDeps());
    const customBot = bots.create({ name: "自定义构建助手", mode: "persistent", entryId: "mock", projectId: proj.projectId });
    const dedicatedBot = bots.create({ name: "项目助手", mode: "persistent", entryId: "mock", projectId: proj.projectId });
    bots.saveRecipe(dedicatedBot.botId, `${PROJECT_ASSISTANT_RECIPE_MARKER}\n# Dedicated\n`);
    const projMap = new Map([[proj.projectId, { ...proj, assistantBotId: dedicatedBot.botId }]]);
    expect([isProtectedBotRecord(customBot, projMap), isProtectedBuiltinOrProjectBot(customBot, db), isProtectedBuiltinOrProjectBot(dedicatedBot, db), isProtectedBotRecord({ botId: dedicatedBot.botId, projectId: proj.projectId, isProjectAssistant: false }, projMap), isProtectedBotRecord({ botId: MASTER_ASSISTANT_BOT_ID }, projMap)]).toEqual([false, false, true, true, true]);
  });

  it("5. Frontend UX: human-readable Settings/BotSidebar/MorningDecisionCard & Toaster top offset non-occlusion", async () => {
    expect(fs.readFileSync(path.resolve(__dirname, "../src/renderer/App.tsx"), "utf8")).toContain('<Toaster position="top-center" offset={{ top: 56 }}');

    const snap = P.KernelSnapshot.parse({
      epoch: "e1", seq: 1, machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" }, entries: [],
      projects: [{ projectId: "p1", machineId: "m1", name: "项目甲", cwd: "/tmp/p1", isSystem: false, createdAt: NOW, updatedAt: NOW }],
      pendingApprovals: [], touchedFilesByThread: {}, threads: [], schedules: [],
      bots: [makeBotRec("b-off", "停用巡检", { enabled: false }), makeBotRec("b-idle", "待命助手", { enabled: true }), makeBotRec("b-run", "执行助手", { enabled: true, status: "running" }), makeBotRec("b-err", "异常助手", { enabled: true, status: "error", lastError: "net" })],
    });
    const { host: botHost, root: botRoot } = await mountUi(h("div"));
    await act(async () => {
      wb.useWorkbench.setState({ nodes: { a: { config: { nodeId: "a", label: "本机", baseUrl: "http://localhost", isLocal: true, token: "t" }, snapshot: snap, status: "online" } } });
      botRoot.render(h(BotSidebarPane, { mac: false, onSelectBot: vi.fn(), onSelectSchedule: vi.fn() }));
    });
    expect(botHost.querySelector('[data-bot-row="b-off"] [data-bot-row-meta]')?.textContent ?? "").not.toContain("已停");
    expect((botHost.querySelector('[data-bot-row="b-off"]')?.textContent ?? "").match(/已停用/g)?.length).toBe(1);
    for (const [id, text] of [["b-idle", "随时待命"], ["b-run", "正在处理中"], ["b-err", "上次执行失败"]]) expect(botHost.querySelector(`[data-bot-row="${id}"]`)?.textContent).toContain(text);

    // [旧预期：MorningDecisionCard 暴露独立「仅记档/继续做/退回修改」与预设选项胶囊，kbSync 失败显示 sync-notice，accept_artifact 退回点「确认退回返工」 → 新预期：v0.3.25 物理删除 MorningDecisionCard 升级为 MorningStageItem + 行内自然语言预测批注 MorningPredictAnnotator，调用 wb.instructMorningItem；保留无旧意图条、kbSync 失败清晰提示、1 行收口回执与修改（amend）返工闭环 → 依据：v0.3.25 晨报重构]
    const dirDec: P.MorningCompanionDecision = { decisionId: "dec-card", category: "direction", title: "发布", summary: "确认", advice: "建议按当前方案推进", predictedInstruction: "确认推进", options: [{ optionId: "o1", label: "确认推进", decisionText: "确认推进", kind: "decide" }], locator: { projectName: "星海", nodeId: "local", threadId: "t-old" } };
    const toStageEntry = (d: P.MorningCompanionDecision): MorningStageEntry => ({
      num: 1, decisionId: d.decisionId, tier: "p1", source: "companion", projectName: d.locator.projectName,
      projectCardPath: d.locator.projectCardPath ?? null, tagText: `${d.locator.projectName} · 方向确认`,
      title: d.title, body: d.summary, advice: d.advice ?? "", predictedInstruction: d.predictedInstruction ?? "确认推进",
      extraLink: null, evidence: [], decision: d,
    });
    const rcDispatched: P.MorningDecisionReceipt = { decisionId: "dec-card", decisionRev: 1, intent: "continue", status: "decided", decisionText: "确认推进", ownerVerbatim: "确认推进", routedAction: "proceed", routedSummary: "已交给 星海 项目助手继续推进", projectName: "星海", sourceNodeId: "local", sourceThreadId: "t-old", decidedAt: NOW, followUp: { intent: "continue", phase: "dispatched", target: { mode: "assistant_handoff", nodeId: "local", projectId: "p1", botId: "b1", threadId: "t1" }, questions: [], dispatchId: "morning-dispatch:dec-card:rev1" } };
    const instructSpy = vi.spyOn(wb, "instructMorningItem")
      .mockResolvedValueOnce({ decisionId: "dec-card", changeId: "c-fail", routedAction: "proceed", routedSummary: "失败", kbSync: { status: "failed", at: NOW, commitSha: null, paths: [], detail: "远端超时", usedTailscale: false } } as never)
      .mockResolvedValueOnce({ decisionId: "dec-card", changeId: "c1", decisionReceipt: rcDispatched, followUp: rcDispatched.followUp, ownerVerbatim: "确认推进", routedAction: "proceed", routedSummary: "已交给 星海 项目助手继续推进", kbSync: { status: "failed", at: NOW, commitSha: null, paths: [], detail: "err", usedTailscale: false } } as never)
      .mockResolvedValueOnce({ decisionId: "dec-card", changeId: "c2", decisionReceipt: { ...rcDispatched, ownerVerbatim: "退回重做", routedAction: "rework", routedSummary: "已退回返工" }, ownerVerbatim: "退回重做", routedAction: "rework", routedSummary: "已退回返工" } as never);
    let settled: P.MorningDecisionReceipt | undefined;
    let annotating = false;
    const renderCard = (d: P.MorningCompanionDecision, rc?: P.MorningDecisionReceipt) => h(MorningStageItem, {
      reportNodeId: "local", reportDate: DAY, entry: toStageEntry(d), receipt: rc, isAnnotating: annotating,
      onToggleAnnotator: () => { annotating = !annotating; mRoot.render(renderCard(d, rc)); },
      onCloseAnnotator: () => { annotating = false; },
      onSettled: (_id: string, next: P.MorningDecisionReceipt) => { settled = next; },
    });
    const { host: mHost, root: mRoot } = await mountUi(renderCard(dirDec));
    expect(mHost.querySelector('[data-testid="morning-decision-intent-record"]')).toBeNull();
    expect(mHost.querySelector('[data-testid="morning-companion-option-pill"]')).toBeNull();
    await act(async () => (mHost.querySelector('[data-testid="morning-annotate-btn"]') as HTMLButtonElement).click());
    await act(async () => (mHost.querySelector('[data-testid="morning-predict-submit-btn"]') as HTMLButtonElement).click());
    await flushUi();
    expect(mHost.textContent).toContain("写入远端知识主本失败：远端超时");
    await act(async () => (mHost.querySelector('[data-testid="morning-predict-submit-btn"]') as HTMLButtonElement).click());
    await flushUi();
    await act(async () => mRoot.render(renderCard(dirDec, settled)));
    expect(mHost.querySelector('[data-testid="morning-stage-item-resolved"]')?.textContent).toContain("已交给 星海 项目助手继续推进");
    await act(async () => (mHost.querySelector('[data-testid="morning-item-amend-btn"]') as HTMLButtonElement).click());
    const amendArea = mHost.querySelector<HTMLTextAreaElement>('[data-testid="morning-predict-textarea"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(amendArea, "退回重做");
      amendArea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => (mHost.querySelector('[data-testid="morning-predict-submit-btn"]') as HTMLButtonElement).click());
    await flushUi();
    expect(instructSpy).toHaveBeenCalledTimes(3);
    expect(instructSpy).toHaveBeenLastCalledWith("local", expect.objectContaining({ decisionId: "dec-card", mode: "amend", instructionText: "退回重做" }));
  });
});
