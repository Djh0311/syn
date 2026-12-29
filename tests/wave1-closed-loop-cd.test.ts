import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { fetchApiKeyProviderModels, forwardApiKeyChatCompletion, handleApiKeyProviderAdminRoute, upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { verifyApiKeyProviderModels } from "../src/account-gateway/apiKeyProviderVerify";
import {
  applyDevinObservedAuthToGateway,
  devinIdentityMatches,
  mergeQuotaCacheRow,
  parseDevinAuthStatusOutput,
} from "../src/account-gateway/devinTierReconcile";
import { QuotaCache } from "../src/account-gateway/quotaCache";
import { hasTrustedExplicitPaidConsentHeader } from "../src/account-gateway/paidBillingGate";
import { getApiKeyCooldownUntilMs } from "../src/account-gateway/welfareLaborPool";
import { commitUnifiedConfig } from "../src/infra/config/unifiedConfigStore";
import { createModuleStorage } from "../src/infra/gateway/moduleStorage";
import { classifyPureLaborFailure, preflightPureLaborEligibility } from "../src/kernel/agent/pureLaborPreflight";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { executeApiKeyProviderUpsert, executeApiKeyProviderVerify } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import { evaluateToolPermissionGate } from "../src/kernel/harness/closeoutEvaluator";
import { detectArtifactMutation } from "../src/kernel/memory/decisionHelpers";
import { collectMorningScheduleRisks } from "../src/kernel/memory/morningScheduleRisks";
import { Scheduler, type ScheduleEnqueueContext } from "../src/kernel/scheduler";
import { requestDetails } from "../src/kernel/usage/requestProjection";
import { recordTurn } from "../src/kernel/usage/turnLedger";
import { RouteMetadata } from "../src/renderer/widgets/ChatCore/RouteMetadata";
import { API_KEY_PAID_CONSENT_REQUIRED, PURE_LABOR_ERROR_CODES } from "../src/shared/contracts/apiKeyProviders";
import { createDefaultUnifiedConfigDomains, resolveBillingPolicyHotConfig } from "../src/shared/contracts/unifiedConfig";
import { MorningCompanion } from "../src/shared/contracts/morningCompanion";
import * as P from "../src/shared/protocol";
import { fixture } from "./kernelFixture";

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
  const env = { PATH: process.env.PATH, HOME: path.dirname(repoDir), LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
  for (const args of [["init", "-b", "main", repoDir], ["-C", repoDir, "config", "user.name", "Wave1 QA"], ["-C", repoDir, "config", "user.email", "qa@example.invalid"], ["-C", repoDir, "add", "."], ["-C", repoDir, "commit", "-m", "init"]]) {
    execFileSync("git", args, { env, stdio: "ignore" });
  }
}

function makeFakeReqRes(headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), { headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  const responseHeaders = new Map<string, string>();
  let statusCode = 200;
  let body: unknown = null;
  const rawChunks: string[] = [];
  const resState = Object.assign(new EventEmitter(), {
    headersSent: false, writableEnded: false,
    setHeader(k: string, v: string) { responseHeaders.set(k.toLowerCase(), v); },
    writeHead(status: number, hdrs?: Record<string, string>) {
      statusCode = status; resState.headersSent = true;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) responseHeaders.set(k.toLowerCase(), v);
      return resState;
    },
    write(chunk: string | Buffer) { rawChunks.push(String(chunk)); return true; },
    end(chunk?: string | Buffer) { if (chunk !== undefined) rawChunks.push(String(chunk)); resState.writableEnded = true; },
  });
  const res = resState as unknown as ServerResponse;
  const sendJson = (_res: ServerResponse, data: unknown, status = 200) => { statusCode = status; body = data; resState.headersSent = true; resState.writableEnded = true; };
  return { req, res, sendJson, getStatus: () => statusCode, getBody: () => body ?? (rawChunks.length ? JSON.parse(rawChunks.join("")) : null) };
}

describe("Wave 1-C · 纯苦力三类预检 + Devin 套餐合流 + 按量付费硬拦 + 核账拆分", () => {
  it("fails fast on non-Git project (409, no empty thread) and unavailable Docker (503, before cloning workspace)", async () => {
    const token = randomUUID();
    const f = await fixture({ authToken: token });
    const nonGitDir = path.join(f.root, "not-a-git-dir");
    fs.mkdirSync(nonGitDir, { recursive: true });
    const nonGitProj = await f.client.createProject({ name: "非Git项目", cwd: nonGitDir });

    // Seed a pure_labor API key provider so pure-labor model detection triggers via spawn_subagent -> POST /api/threads.
    upsertApiKeyProvider(f.dataDir, {
      providerId: "pl-qa-pool",
      displayName: "Pure Labor QA Pool",
      baseUrl: "https://pool.example.test/v1",
      apiKey: "sk-pl-qa-fixture-0001",
      group: "pure_labor",
      enabled: true,
      models: [{ id: "free-worker-model", displayName: "Free Worker", enabled: true }],
    });

    const threadsBefore = (await f.client.snapshot()).threads.length;
    const spawnRes = await fetch(`${f.url}/api/capabilities/spawn_subagent/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        input: {
          projectId: nonGitProj.projectId,
          entryId: "lenny",
          modelId: "lenny/apikey/pl-qa-pool/free-worker-model",
          task: "执行纯苦力任务",
        },
      }),
    });
    expect(spawnRes.status).toBe(409);
    const spawnBody = (await spawnRes.json()) as {
      code?: string;
      errorEnvelope?: { retryable?: boolean; code?: string };
      error?: string;
    };
    expect(spawnBody.code).toBe(PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE);
    expect(classifyPureLaborFailure({ status: spawnRes.status, ...spawnBody })).toMatchObject({
      category: "project_ineligible",
      code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE,
      status: 409,
      retryable: false,
    });

    // No empty thread should be left behind in SQLite!
    expect((await f.client.snapshot()).threads.length).toBe(threadsBefore);

    // Direct preflight check: non-Git returns 409 retryable=false.
    const nonGitRes = await preflightPureLaborEligibility({
      projectDir: nonGitDir,
      checkSandbox: false,
    });
    expect(nonGitRes).toMatchObject({
      ok: false,
      category: "project_ineligible",
      code: PURE_LABOR_ERROR_CODES.PROJECT_INELIGIBLE,
      status: 409,
      retryable: false,
    });

    // Valid Git repo + Docker unavailable -> 503 PURE_LABOR_SANDBOX_UNAVAILABLE, retryable=false, BEFORE cloning workspace!
    const gitRepo = path.join(f.root, "valid-git-repo");
    initGitRepo(gitRepo);
    const pureLaborRoot = path.join(f.dataDir, "pure-labor");
    const sandboxRes = await preflightPureLaborEligibility({
      projectDir: gitRepo,
      checkSandbox: async () => ({
        ok: false,
        image: "syn-pure-labor-codex:latest",
        summary: "Docker 守护进程不可用",
        suggestion: "请启动 Docker 后重试",
      }),
    });
    expect(sandboxRes).toMatchObject({
      ok: false,
      category: "sandbox_unavailable",
      code: PURE_LABOR_ERROR_CODES.SANDBOX_UNAVAILABLE,
      status: 503,
      retryable: false,
    });
    expect(fs.existsSync(pureLaborRoot)).toBe(false);

    // P1-06: Initialized api-key-providers.json with no usable pure_labor provider -> 503 PURE_LABOR_PROVIDER_UNAVAILABLE.
    const emptyPoolDir = tempDir("syn-w1c-p106-");
    upsertApiKeyProvider(emptyPoolDir, {
      providerId: "std-only",
      displayName: "Standard Only",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-std-only-fixture",
      group: "standard",
      enabled: true,
      models: [{ id: "gpt-5", enabled: true }],
    });
    const poolRes = await preflightPureLaborEligibility({
      projectDir: gitRepo,
      dataDir: emptyPoolDir,
      checkSandbox: false,
      checkProviderPool: true,
    });
    expect(poolRes).toMatchObject({
      ok: false,
      category: "provider_unavailable",
      code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE,
      status: 503,
      retryable: true,
    });

    // R2-2: pure_labor pool containing only autoRotate:false (or zero enabled models) -> 503 PURE_LABOR_PROVIDER_UNAVAILABLE!
    const noRotateDir = tempDir("syn-w1c-r2-norotate-");
    upsertApiKeyProvider(noRotateDir, {
      providerId: "pl-manual-only",
      displayName: "Pure Labor No AutoRotate",
      baseUrl: "https://pool-manual.example.test/v1",
      apiKey: "sk-pl-manual-001",
      group: "pure_labor",
      autoRotate: false,
      enabled: true,
      models: [{ id: "m-1", enabled: true }],
    });
    upsertApiKeyProvider(noRotateDir, {
      providerId: "pl-no-enabled-models",
      displayName: "Pure Labor Disabled Models",
      baseUrl: "https://pool-nomodels.example.test/v1",
      apiKey: "sk-pl-nomodels-001",
      group: "pure_labor",
      autoRotate: true,
      enabled: true,
      models: [{ id: "m-off", enabled: false }],
    });
    expect(
      await preflightPureLaborEligibility({ projectDir: gitRepo, dataDir: noRotateDir, checkSandbox: false, checkProviderPool: true }),
    ).toMatchObject({ ok: false, status: 503, code: PURE_LABOR_ERROR_CODES.PROVIDER_UNAVAILABLE });
  });

  it("reconciles stale static Devin Max down to live Devin Free from official CLI output without sticky Max", () => {
    const dir = tempDir("syn-w1c-devin-");
    const stateDir = path.join(dir, "account-gateway");
    fs.mkdirSync(stateDir, { recursive: true });
    const vault = new AccountVault({ dataDir: dir, stateDir });
    const quotaCache = new QuotaCache(stateDir);

    const accountId = "alice@example.test";
    vault.upsert(
      {
        provider: "devin",
        accountId,
        plan: "Devin Max",
        subscriptionType: "Devin Max",
      },
      { type: "api", key: "tok-fixture", accountId, metadata: { email: accountId } },
    );
    quotaCache.updateWithChanges([
      {
        provider: "devin",
        accountId,
        readAt: "2026-12-20T00:00:00.000Z",
        plan: "Devin Max",
        windows: [{ name: "ACU", remainingPct: 90, resetsAt: "2026-12-27T00:00:00.000Z" }],
        models: ["claude-opus-5-5"],
      },
    ]);

    const parsed = parseDevinAuthStatusOutput(
      "Status: Logged in\nEmail: alice@example.test\nTier: Devin Free\n",
      "2026-12-25T10:00:00.000Z",
    );
    expect(parsed).toMatchObject({
      loggedIn: true,
      email: accountId,
      tier: "Devin Free",
    });

    const invalidated = vi.fn();
    const applied = applyDevinObservedAuthToGateway({
      engine: { quotaCache, vault, invalidate: invalidated },
      accountId,
      observed: { email: parsed.email, tier: parsed.tier, observedAt: parsed.observedAt },
    });
    expect(applied.updated).toBe(true);
    expect(applied.plan).toBe("Devin Free");
    expect(invalidated).toHaveBeenCalledTimes(1);

    // P1-08: Persisted quota cache and vault MUST both reflect Devin Free with stale 90% Max windows cleared.
    const cached = quotaCache.read().entries.find((e) => e.provider === "devin" && e.accountId === accountId)!;
    expect(cached.plan).toBe("Devin Free");
    expect(cached.windows).toEqual([]);

    const vaultRow = vault.list().find((a) => a.provider === "devin" && a.accountId === accountId)!;
    expect(vaultRow.plan).toBe("Devin Free");
    expect(vaultRow.subscriptionType).toBe("Devin Free");

    // P1-08: A stale/older Max response rejected by quotaCache MUST NOT overwrite Vault back to Max!
    const staleRes = applyDevinObservedAuthToGateway({
      engine: { quotaCache, vault, invalidate: invalidated },
      accountId,
      observed: {
        email: accountId,
        tier: "Devin Max",
        observedAt: "2026-12-21T00:00:00.000Z",
        windows: [{ name: "ACU", remainingPct: 90, resetsAt: "2026-12-27T00:00:00.000Z" }],
      },
    });
    expect(staleRes.updated).toBe(false);
    expect(vault.list().find((a) => a.provider === "devin" && a.accountId === accountId)?.plan).toBe("Devin Free");
    expect(quotaCache.read().entries.find((e) => e.provider === "devin" && e.accountId === accountId)?.plan).toBe("Devin Free");

    // R2-3a: Conflicting official email MUST fail devinIdentityMatches even when accountId matches!
    expect(devinIdentityMatches("alice@example.com · Org", { email: "bob@example.com" })).toBe(false);
    expect(devinIdentityMatches("alice@example.com · Org", { accountId: "alice@example.com · Org", email: "bob@example.com" })).toBe(false);
    expect(devinIdentityMatches("alice@example.com · Org", { email: "alice@example.com" })).toBe(true);

    // R2-3b: A failed quota capture carrying stale plan: "Devin Max" (lastErrorCode + empty windows) MUST NOT revert confirmed Devin Free!
    quotaCache.updateWithChanges([
      {
        provider: "devin",
        accountId,
        readAt: "2026-12-25T12:00:00.000Z",
        plan: "Devin Max",
        windows: [],
        lastErrorCode: "timeout",
        lastAttemptAt: "2026-12-25T12:00:00.000Z",
        lastError: "simulated timeout",
      },
    ]);
    expect(quotaCache.read().entries.find((e) => e.provider === "devin" && e.accountId === accountId)?.plan).toBe("Devin Free");

    // Merging onto a legacy Max roster row must also override to Devin Free.
    const merged = mergeQuotaCacheRow(
      { agent: "devin", user: accountId, plan: "Devin Max", subscriptionType: "Devin Max", windows: [{ name: "ACU", remainingPct: 90 }] },
      cached,
      true,
    );
    expect(merged.plan).toBe("Devin Free");
    expect(merged.subscriptionType).toBe("Devin Free");
    expect(merged.windows).toEqual([]);
  });

  it("blocks unpaid OpenRouter metered requests (even when group=pure_labor) BEFORE upstream fetch and allows :free or allowPaid=true", async () => {
    const dir = tempDir("syn-w1c-paid-gate-");
    // Deliberately set group="pure_labor" on OpenRouter commercial host to prove mutable group cannot bypass paid gate!
    upsertApiKeyProvider(dir, {
      providerId: "or-bypass-attempt",
      displayName: "OpenRouter Disguised",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-v1-fixture-paid-gate-0001",
      group: "pure_labor",
      allowPaid: false,
      enabled: true,
      models: [
        { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", enabled: true },
        { id: "openai/gpt-5-spoof", displayName: "GPT (free)", enabled: true, pricing: { isFree: true } },
        { id: "meta-llama/llama-3.3-70b-instruct:free", displayName: "Llama 3.3 Free", enabled: true },
      ],
    });

    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "cmpl-ok",
          choices: [{ message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    // 1. Proxy call to paid OpenRouter model (even with unauthenticated x-syn-allow-paid: 1 header!) -> 403, 0 upstream fetch, NOT cooled down!
    const paidIo = makeFakeReqRes({ "x-syn-allow-paid": "1" });
    expect(hasTrustedExplicitPaidConsentHeader(paidIo.req)).toBe(false);
    const handledPaid = await forwardApiKeyChatCompletion({
      dataDir: dir,
      requestedModel: "apikey/or-bypass-attempt/anthropic/claude-sonnet-4",
      body: { model: "apikey/or-bypass-attempt/anthropic/claude-sonnet-4", messages: [{ role: "user", content: "hi" }] },
      req: paidIo.req,
      res: paidIo.res,
      sendJson: paidIo.sendJson,
      callId: "call-paid-blocked",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(handledPaid).toBe(true);
    expect(paidIo.getStatus()).toBe(403);
    expect(JSON.stringify(paidIo.getBody())).toContain(API_KEY_PAID_CONSENT_REQUIRED);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(getApiKeyCooldownUntilMs(dir, "or-bypass-attempt", "key-1")).toBeNull();

    // P0-02: Spoofed displayName "GPT (free)" & client-set pricing.isFree: true MUST still be blocked 403!
    const spoofIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: dir,
      requestedModel: "apikey/or-bypass-attempt/openai/gpt-5-spoof",
      body: { model: "apikey/or-bypass-attempt/openai/gpt-5-spoof", messages: [{ role: "user", content: "hi" }] },
      req: spoofIo.req,
      res: spoofIo.res,
      sendJson: spoofIo.sendJson,
      callId: "call-spoof-blocked",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(spoofIo.getStatus()).toBe(403);
    expect(JSON.stringify(spoofIo.getBody())).toContain(API_KEY_PAID_CONSENT_REQUIRED);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // P0-01: Capability or non-owner cli enabling allowPaid on upsert/verify -> 403; ordinary rename / disable allowPaid -> allowed!
    const mkProviderRow = (displayName: string) => ({
      providerId: "or-bypass-attempt", displayName, baseUrl: "https://openrouter.ai/api/v1", group: "standard",
      enabled: true, allowPaid: false, hasApiKey: true, models: [], createdAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z",
    });
    const fakeGatewayFetch = vi.fn(async (url: string | URL, init?: RequestInit) =>
      String(url).endsWith("/api/api-key-providers") && (!init?.method || init.method === "GET")
        ? Response.json({ providers: [mkProviderRow("OpenRouter Disguised")] })
        : Response.json({ provider: mkProviderRow("Renamed Safe") }),
    );
    const capDeps = { dataDir: dir, getGatewayBaseUrl: () => "http://127.0.0.1:3460", fetchImpl: fakeGatewayFetch as unknown as typeof fetch };
    for (const authCtx of [{ caller: "desktop", viaCapability: true }, { caller: "cli", viaCapability: false }]) {
      await expect(
        executeApiKeyProviderUpsert(capDeps, { providerId: "or-bypass-attempt", displayName: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", allowPaid: true }, authCtx),
      ).rejects.toMatchObject({ status: 403, code: API_KEY_PAID_CONSENT_REQUIRED });
      await expect(
        executeApiKeyProviderVerify(capDeps, { providerId: "or-bypass-attempt", modelId: "anthropic/claude-sonnet-4", allowPaid: true }, authCtx),
      ).rejects.toMatchObject({ status: 403, code: API_KEY_PAID_CONSENT_REQUIRED });
    }
    const safeRename = await executeApiKeyProviderUpsert(
      capDeps,
      { providerId: "or-bypass-attempt", displayName: "Renamed Safe", baseUrl: "https://openrouter.ai/api/v1", allowPaid: false },
      { caller: "cli", viaCapability: false },
    );
    expect(safeRename.provider.displayName).toBe("Renamed Safe");

    // 2. verifyApiKeyProviderModels without allowPaid -> 403 pre-check, 0 upstream fetch!
    await expect(
      verifyApiKeyProviderModels(
        dir,
        { providerId: "or-bypass-attempt", modelId: "anthropic/claude-sonnet-4" },
        { fetchImpl: fetchSpy as unknown as typeof fetch },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: API_KEY_PAID_CONSENT_REQUIRED });
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 3. :free model on OpenRouter -> allowed, upstream fetch called once!
    const freeIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: dir,
      requestedModel: "apikey/or-bypass-attempt/meta-llama/llama-3.3-70b-instruct:free",
      body: {
        model: "apikey/or-bypass-attempt/meta-llama/llama-3.3-70b-instruct:free",
        messages: [{ role: "user", content: "hi" }],
      },
      req: freeIo.req,
      res: freeIo.res,
      sendJson: freeIo.sendJson,
      callId: "call-free-ok",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(freeIo.getStatus()).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 4. Explicit allowPaid: true on provider -> paid model allowed!
    upsertApiKeyProvider(dir, {
      providerId: "or-bypass-attempt",
      displayName: "OpenRouter Disguised",
      baseUrl: "https://openrouter.ai/api/v1",
      group: "pure_labor",
      allowPaid: true,
      enabled: true,
      models: [
        { id: "anthropic/claude-sonnet-4", displayName: "Claude Sonnet 4", enabled: true },
        { id: "meta-llama/llama-3.3-70b-instruct:free", displayName: "Llama 3.3 Free", enabled: true },
      ],
    });
    const allowedPaidIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: dir,
      requestedModel: "apikey/or-bypass-attempt/anthropic/claude-sonnet-4",
      body: { model: "apikey/or-bypass-attempt/anthropic/claude-sonnet-4", messages: [{ role: "user", content: "hi" }] },
      req: allowedPaidIo.req,
      res: allowedPaidIo.res,
      sendJson: allowedPaidIo.sendJson,
      callId: "call-paid-allowed",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(allowedPaidIo.getStatus()).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // P1-09: Multi-candidate pool attribution isolation & skipping unpaid paid candidate to hit coexisting free candidate!
    // [旧预期：未标价 pure_labor 公益站默认拦截 403 → 新预期：v0.3.22 线 1 将纯苦力未标价公益站放行策略迁入统一配置 permissions.billingPolicy.allowUnpricedPureLaborAuto（默认 true），当配置显式关闭 allowUnpricedPureLaborAuto=false 时仍先验 403 拦截且 0 上游请求 → 依据：plan-v0322 线 1]
    const unknownPoolDir = tempDir("syn-w1c-p109-unknown-");
    const strictDomains = createDefaultUnifiedConfigDomains();
    commitUnifiedConfig(unknownPoolDir, {
      machineId: "test-main",
      primaryWriterMachineId: "test-main",
      callerRole: "main",
      input: {
        baseRev: 0,
        summary: "disable allowUnpricedPureLaborAuto for strict unknown-price gate check",
        domains: {
          ...strictDomains,
          permissions: {
            ...strictDomains.permissions,
            billingPolicy: { ...resolveBillingPolicyHotConfig(), allowUnpricedPureLaborAuto: false },
          },
        },
      },
    });
    upsertApiKeyProvider(unknownPoolDir, {
      providerId: "cand-unknown-labor", displayName: "Unknown Price Pure Labor", baseUrl: "https://pool-unknown.example.test/v1",
      apiKey: "sk-pool-unknown-001", group: "pure_labor", autoRotate: true, priority: 1, enabled: true,
      models: [{ id: "shared-worker-model", enabled: true }],
    });
    const unknownFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    const unknownIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: unknownPoolDir, requestedModel: "apikey/pure-labor/shared-worker-model",
      body: { model: "apikey/pure-labor/shared-worker-model", messages: [{ role: "user", content: "hi" }] },
      req: unknownIo.req, res: unknownIo.res, sendJson: unknownIo.sendJson, callId: "call-p109-unknown-blocked",
      fetchImpl: unknownFetch as unknown as typeof fetch,
    });
    expect(unknownFetch).toHaveBeenCalledTimes(0);
    expect(unknownIo.getStatus()).toBe(403);
    expect((unknownIo.getBody() as { error?: { code?: string } })?.error?.code).toBe(API_KEY_PAID_CONSENT_REQUIRED);

    const poolDir = tempDir("syn-w1c-p109-pool-");
    upsertApiKeyProvider(poolDir, {
      providerId: "cand-a-fail", displayName: "Free Pool A", baseUrl: "https://pool-a.example.test/v1",
      apiKey: "sk-pool-a-001", group: "pure_labor", autoRotate: true, priority: 1, enabled: true,
      models: [{ id: "shared-worker-model", enabled: true }],
    });
    // Verify free pricing through upstream model fetch (upsert rejects client-spoofed zero pricing).
    await fetchApiKeyProviderModels(poolDir, "cand-a-fail", {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ data: [{ id: "shared-worker-model", pricing: { prompt: "0", completion: "0" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    upsertApiKeyProvider(poolDir, {
      providerId: "cand-b-or-paid", displayName: "OpenRouter Disguised B", baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-b-002", group: "pure_labor", autoRotate: true, priority: 2, allowPaid: false, enabled: true, models: [{ id: "shared-worker-model", enabled: true }],
    });
    const usageLogs: Array<Record<string, unknown>> = [];
    const failFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "upstream 502" } }), { status: 502 }));
    const attrIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: poolDir, requestedModel: "apikey/pure-labor/shared-worker-model",
      body: { model: "apikey/pure-labor/shared-worker-model", messages: [{ role: "user", content: "hi" }] },
      req: attrIo.req, res: attrIo.res, sendJson: attrIo.sendJson, callId: "call-p109-attr",
      fetchImpl: failFetch as unknown as typeof fetch, logUsage: (rec) => usageLogs.push(rec),
    });
    expect(failFetch).toHaveBeenCalledTimes(1);
    expect(attrIo.getStatus()).toBe(503);
    // Ledger attribution stays on cand-a-fail (never misattributed to blocked cand-b-or-paid)!
    expect(usageLogs.some((r) => r.provider === "apikey:cand-a-fail" || r.providerId === "cand-a-fail" || String(r.account ?? "").includes("cand-a-fail"))).toBe(true);
    expect(usageLogs.some((r) => String(r.provider ?? "").includes("cand-b-or-paid") || String(r.account ?? "").includes("cand-b-or-paid"))).toBe(false);

    // Coexisting paid (priority 1) + free (priority 2): skips unpaid candidate 1 and succeeds on free candidate 2!
    const poolDir2 = tempDir("syn-w1c-p109-skip-");
    upsertApiKeyProvider(poolDir2, {
      providerId: "cand-1-or-paid", displayName: "OpenRouter Paid 1", baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-1", group: "pure_labor", autoRotate: true, priority: 1, allowPaid: false, enabled: true, models: [{ id: "shared-free-model", enabled: true }],
    });
    // [旧预期：cand-2-free 带 apiKey: "sk-local-2" 访问 http://127.0.0.1:11434/v1 仍自动判免费 → 新预期：本机回环仅真正无密钥（!hasKey）时自动判免费，带密钥回环代理判 unknown；此处改为无密钥本机 Ollama 以保留对 OpenRouter 未付费拦截 + 本机无密钥放行的验证 → 依据：Astra R2 P0-04（paidBillingPolicy.ts）]
    upsertApiKeyProvider(poolDir2, {
      providerId: "cand-2-free", displayName: "Local Free 2", baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "", group: "pure_labor", autoRotate: true, priority: 2, enabled: true, models: [{ id: "shared-free-model", enabled: true }],
    });
    const calledUrls: string[] = [];
    const skipFetch = vi.fn(async (url: string | URL) => {
      calledUrls.push(String(url));
      return new Response(
        JSON.stringify({ id: "ok-2", choices: [{ message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const skipIo = makeFakeReqRes();
    await forwardApiKeyChatCompletion({
      dataDir: poolDir2, requestedModel: "apikey/pure-labor/shared-free-model",
      body: { model: "apikey/pure-labor/shared-free-model", messages: [{ role: "user", content: "hi" }] },
      req: skipIo.req, res: skipIo.res, sendJson: skipIo.sendJson, callId: "call-p109-skip",
      fetchImpl: skipFetch as unknown as typeof fetch,
    });
    expect(skipIo.getStatus()).toBe(200);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("127.0.0.1:11434");

    // R2-1a: Switching provider baseUrl origin clears old allowPaid (provider & models) and old model pricing!
    const originDir = tempDir("syn-w1c-r2-origin-");
    upsertApiKeyProvider(originDir, {
      providerId: "or-origin-switch",
      displayName: "Origin Switch Provider",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-old-origin-key",
      allowPaid: true,
      enabled: true,
      models: [
        { id: "model-x", displayName: "Model X", enabled: true, allowPaid: true, pricing: { prompt: "0", completion: "0", isFree: true } },
      ],
    });
    const switched = upsertApiKeyProvider(originDir, {
      providerId: "or-origin-switch",
      displayName: "Origin Switch Provider",
      baseUrl: "https://new-host.example.test/v1",
      apiKey: "sk-new-origin-key",
      enabled: true,
    });
    expect(switched.allowPaid).not.toBe(true);
    expect(switched.models[0]?.allowPaid).not.toBe(true);
    expect(switched.models[0]?.pricing).toBeUndefined();

    // R2-1b: Direct gateway HTTP POST /api/api-key-providers/:id/verify with allowPaid:true and NO x-syn-desktop-ui:1 -> 403 & 0 upstream calls!
    const directVerifyFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    const verifyIo = makeFakeReqRes({ "content-length": "32" });
    (verifyIo.req as { method?: string }).method = "POST";
    await expect(
      handleApiKeyProviderAdminRoute({
        req: verifyIo.req,
        res: verifyIo.res,
        path: "/api/api-key-providers/or-origin-switch/verify",
        dataDir: originDir,
        readBody: async () => ({ allowPaid: true, modelId: "model-x" }),
        sendJson: verifyIo.sendJson,
        fetchImpl: directVerifyFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: API_KEY_PAID_CONSENT_REQUIRED });
    expect(directVerifyFetch).toHaveBeenCalledTimes(0);
  });

  it("splits usageStatus (measured) from priceStatus (unknown) in recordTurn, requestDetails, and RouteMetadata", () => {
    const dir = tempDir("syn-w1c-ledger-");
    const rec = recordTurn(
      dir,
      {
        id: "turn-unknown-price-1",
        threadId: "t-1",
        projectId: "p-1",
        entryId: "lenny",
        model: "custom/unpriced-model-v99",
        effort: null,
        status: "ok",
        durationMs: 1200,
        retryCount: 0,
      },
      { source: "lenny", account: "acct-1", alias: null, why: null },
      { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
      undefined,
      null,
    );
    expect(rec.usageStatus).toBe("measured");
    expect(rec.priceStatus).toBe("unknown");
    expect(rec.priceKnown).toBe(false);
    expect(rec.estimatedUsd).toBeNull();

    const projected = requestDetails(
      {
        ts: Date.now(),
        provider: "lenny",
        sessionId: "s-1",
        model: "custom/unpriced-model-v99",
        projectId: "p-1",
        threadId: "t-1",
        uncachedInputTokens: 1200,
        outputTokens: 300,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        estimatedUsd: null,
        priceKnown: false,
      } as Parameters<typeof requestDetails>[0],
      0,
    );
    expect(projected.usageStatus).toBe("measured");
    expect(projected.priceStatus).toBe("unknown");
    expect(projected.estimatedUsd).toBeNull();

    // P2: When underlying ledgerRow explicitly settled usageStatus: "unknown", requestDetails preserves "unknown"!
    const preservedUnknown = requestDetails(
      {
        ts: Date.now(),
        provider: "lenny",
        sessionId: "s-unk",
        model: "custom/unpriced-model-v99",
        projectId: "p-1",
        threadId: "t-1",
        uncachedInputTokens: 1200,
        outputTokens: 300,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        estimatedUsd: null,
        priceKnown: false,
        ledgerRow: { ...rec, usageStatus: "unknown" },
      } as Parameters<typeof requestDetails>[0],
      1,
    );
    expect(preservedUnknown.usageStatus).toBe("unknown");

    const html = renderToStaticMarkup(
      React.createElement(RouteMetadata, {
        createdAt: "2026-12-25T08:00:00Z",
        durationMs: 1200,
        usage: rec,
        status: "completed",
      }),
    );
    expect(html).toContain("1.5K Token");
    expect(html).toContain("单价未知");
    expect(html).not.toContain("用量未知");
    expect(html).not.toContain("暂时无法统计");
  });
});

describe("Wave 1-D · 定时认领/漏跑自消 + 成品 unknown 守门 + 4 类本人确认 & bypass=A 畅通", () => {
  it("persists schedule claim before enqueue, carries epoch/rev context, skips gracefully on rev/archive change, and auto-resolves missed-window alerts on ok", async () => {
    const dir = tempDir("syn-w1d-sched-");
    const db = new IndexDb(dir);
    onTestFinished(() => db.sql.close());
    const bus = new EventBus(() => {});
    const proj = db.createProject("mach-sched", "定时项目", dir);
    const enqueued: Array<{ scheduleId: string; slot: string; context?: ScheduleEnqueueContext; persistedClaimBeforeEnqueue: boolean }> = [];
    let threadSeq = 0;

    const scheduler = new Scheduler(db, bus, {
      dataDir: dir,
      machineId: "mach-sched",
      timezone: "UTC",
      lookupEntry: () => ({ automationAllowed: true }),
      enqueueSlot: (schedule, slot, context) => {
        const claim = context ? scheduler.claims.getClaim(context.claimKey) : undefined;
        enqueued.push({
          scheduleId: schedule.scheduleId,
          slot,
          context,
          persistedClaimBeforeEnqueue: claim?.status === "claimed",
        });
      },
      startScheduledThread: async (schedule) => {
        const t = db.createThread(schedule.projectId, schedule.entryId, `run-${++threadSeq}`, null, {
          originKind: "schedule",
          originId: schedule.scheduleId,
        });
        return t;
      },
      isThreadActive: () => false,
      archiveThread: () => {},
      notify: (req) => {
        db.createNotification({ ...req, level: req.level ?? "error", resolved: false });
      },
    });
    onTestFinished(() => scheduler.dispose());

    const sched = scheduler.create({
      name: "每分钟巡检",
      projectId: proj.projectId,
      entryId: "mock",
      cron: "* * * * *",
      prompt: "check health",
      enabled: true,
    });

    // 1. scanMinute persists claim BEFORE enqueueSlot and includes full context payload.
    const t0 = new Date("2026-12-25T10:00:05.000Z");
    await scheduler.tick(t0);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.persistedClaimBeforeEnqueue).toBe(true);
    expect(enqueued[0]!.context).toMatchObject({
      machineId: "mach-sched",
      projectId: proj.projectId,
      archiveEpoch: 0,
      scheduleRev: 1,
      timezone: "UTC",
      slot: "2026-12-25T10:00",
    });

    // Re-ticking the same minute is idempotent (already claimed).
    await scheduler.tick(new Date("2026-12-25T10:00:40.000Z"));
    expect(enqueued).toHaveLength(1);

    // 2. When scheduleRev changes, stale queued job skips gracefully and marks claim skipped.
    const staleCtx = enqueued[0]!.context!;
    scheduler.update(sched.scheduleId, { prompt: "updated prompt" });
    const revSkip = await scheduler.runQueued(sched.scheduleId, "job-stale-rev", staleCtx);
    expect(revSkip).toEqual({ skipped: true, reason: "schedule_rev_mismatch" });
    expect(scheduler.claims.getClaim(staleCtx.claimKey)?.status).toBe("skipped");

    // 3. When project is archived, queued job skips gracefully.
    const t1 = new Date("2026-12-25T10:01:05.000Z");
    await scheduler.tick(t1);
    expect(enqueued).toHaveLength(2);
    const archivedCtx = enqueued[1]!.context!;
    db.sql.prepare("UPDATE projects SET archive_state='archived', archive_epoch=archive_epoch+1 WHERE project_id=?").run(proj.projectId);
    const archSkip = await scheduler.runQueued(sched.scheduleId, "job-archived", archivedCtx);
    expect(archSkip).toEqual({ skipped: true, reason: "PROJECT_ARCHIVED" });
    expect(scheduler.claims.getClaim(archivedCtx.claimKey)?.status).toBe("skipped");

    // Restore project to active for missed-window test.
    db.sql.prepare("UPDATE projects SET archive_state='active', archive_epoch=archive_epoch+1 WHERE project_id=?").run(proj.projectId);

    // 4. Simulate >10m downtime (last scan 25 minutes ago) -> records missed claims + open schedule-err notification.
    const storage = createModuleStorage(dir, "automation");
    // Align morning business day to UTC/Shanghai date of tNow so there is zero midnight fragility.
    const tNow = new Date("2026-12-25T11:00:05.000Z");
    const lastScanMin = Math.floor(tNow.getTime() / 60000) - 25;
    storage.writeJson("last-scan.json", { minute: lastScanMin, timezone: "UTC" });

    const upsertNotif = (req: P.CreateNotificationRequest) => {
      const existing = req.dedupKey ? db.notifications().find((n) => !n.resolved && n.dedupKey === req.dedupKey) : undefined;
      if (existing) db.updateNotification(existing.notificationId, { message: req.message, title: req.title });
      else db.createNotification({ ...req, level: req.level ?? "error", resolved: false });
    };
    const scheduler2 = new Scheduler(db, bus, {
      dataDir: dir, machineId: "mach-sched", timezone: "UTC",
      lookupEntry: () => ({ automationAllowed: true }), enqueueSlot: () => {}, hasPendingJob: () => false,
      startScheduledThread: async (schedule) =>
        db.createThread(schedule.projectId, schedule.entryId, `run-${++threadSeq}`, null, { originKind: "schedule", originId: schedule.scheduleId }),
      isThreadActive: () => false, archiveThread: () => {}, notify: upsertNotif,
    });
    onTestFinished(() => scheduler2.dispose());

    // P1-10a: Crash after claimSlot (before enqueue) -> after >10m scan, reconcileStaleClaims converts claimed -> missed + alert!
    const staleClaim = scheduler2.claims.claimSlot({
      machineId: "mach-sched", scheduleId: sched.scheduleId, projectId: proj.projectId,
      archiveEpoch: 2, scheduleRev: 2, timezone: "UTC", slot: "2026-12-25T10:30", status: "claimed",
    });
    expect(staleClaim.claimed).toBe(true);

    await scheduler2.tick(tNow);
    expect(scheduler2.claims.getClaim(staleClaim.record.claimKey)?.status).toBe("missed");
    expect(scheduler2.claims.listClaims(sched.scheduleId).filter((c) => c.status === "missed").length).toBeGreaterThan(0);
    expect(db.notifications().filter((n) => n.dedupKey === `schedule-err:${sched.scheduleId}` && !n.resolved)).toHaveLength(1);

    const checkDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const risksBefore = collectMorningScheduleRisks(
      { threads: db.threads(), schedules: db.schedules(), notifications: db.notifications() },
      "mach-sched", "SchedHost", checkDay, Date.now() + 60_000,
    );
    expect(risksBefore.length).toBeGreaterThan(0);

    // P1-10b: Out-of-order late success from an older thread (not lastThreadId) MUST NOT resolve newer run's error alert!
    const olderThread = await scheduler2.runNow(sched.scheduleId);
    const newerThread = await scheduler2.runNow(sched.scheduleId);
    await scheduler2.onThreadSettled({ ...newerThread, status: "error", errorMessage: "新运行失败" }, "error");
    await scheduler2.onThreadSettled(olderThread, "ok");
    expect(db.notifications().filter((n) => n.dedupKey === `schedule-err:${sched.scheduleId}` && !n.resolved)).toHaveLength(1);

    // P1-10c: Multiple consecutive failed threads for the same schedule merge into 1 highlight in collectMorningScheduleRisks!
    const mergedRisks = collectMorningScheduleRisks(
      {
        schedules: [{ ...db.schedule(sched.scheduleId), lastOutcome: "error", lastThreadId: "t-fail-2", lastRunAt: "2026-12-25T02:00:00.000Z" }],
        threads: [
          { ...olderThread, threadId: "t-fail-1", status: "error", errorMessage: "失败1", updatedAt: "2026-12-25T01:00:00.000Z", lastActivityAt: "2026-12-25T01:00:00.000Z" },
          { ...newerThread, threadId: "t-fail-2", status: "error", errorMessage: "失败2", updatedAt: "2026-12-25T02:00:00.000Z", lastActivityAt: "2026-12-25T02:00:00.000Z" },
        ],
        notifications: [],
      },
      "mach-sched", "SchedHost", "2026-12-25", Date.parse("2026-12-25T03:00:00.000Z"),
    );
    expect(mergedRisks).toHaveLength(1);
    expect(mergedRisks[0]!.summary).toContain("共 2 次失败");
    expect(mergedRisks[0]!.evidence).toContain("threadId=t-fail-1");
    expect(mergedRisks[0]!.evidence).toContain("threadId=t-fail-2");

    // Subsequent successful run settles ok -> resolves schedule-err notification & clears active morning risk!
    const okThread = await scheduler2.runNow(sched.scheduleId);
    await scheduler2.onThreadSettled(okThread, "ok");
    const resolvedNotifs = db.notifications().filter((n) => n.dedupKey === `schedule-err:${sched.scheduleId}`);
    expect(resolvedNotifs.length).toBeGreaterThan(0);
    expect(resolvedNotifs.every((n) => n.resolved)).toBe(true);
    expect(scheduler2.claims.listIssues(sched.scheduleId).every((i) => i.status === "resolved")).toBe(true);
    expect(
      collectMorningScheduleRisks(
        { threads: db.threads(), schedules: db.schedules(), notifications: db.notifications() },
        "mach-sched", "SchedHost", checkDay, Date.now() + 60_000,
      ),
    ).toHaveLength(0);

    // R2-4: Corrupted schedule-claims.json -> claimSlot fails closed (not claimed), enqueueSlot called 0 times, and raw file NOT overwritten!
    const corruptDir = tempDir("syn-w1d-r2-corrupt-");
    const cDb = new IndexDb(corruptDir);
    onTestFinished(() => cDb.sql.close());
    const cBus = new EventBus(() => {});
    const cProj = cDb.createProject("mach-corrupt", "损坏认领测试", corruptDir);
    const corruptEnqueued: string[] = [];
    const cSched = new Scheduler(cDb, cBus, {
      dataDir: corruptDir, machineId: "mach-corrupt", timezone: "UTC",
      lookupEntry: () => ({ automationAllowed: true }),
      enqueueSlot: (_s, slot) => corruptEnqueued.push(slot),
      startScheduledThread: async () => { throw new Error("unused"); },
      isThreadActive: () => false, archiveThread: () => {}, notify: () => {},
    });
    onTestFinished(() => cSched.dispose());
    cSched.create({ name: "防重复任务", projectId: cProj.projectId, entryId: "mock", cron: "* * * * *", prompt: "hi", enabled: true });
    const claimsFile = path.join(corruptDir, "modules", "automation", "schedule-claims.json");
    fs.mkdirSync(path.dirname(claimsFile), { recursive: true });
    const corruptPayload = "{corrupted-json-must-not-be-overwritten";
    fs.writeFileSync(claimsFile, corruptPayload, "utf8");
    await cSched.tick(new Date("2026-12-25T12:00:05.000Z"));
    expect(corruptEnqueued).toHaveLength(0);
    expect(fs.readFileSync(claimsFile, "utf8")).toBe(corruptPayload);
  });

  it("enforces detectArtifactMutation verified/changed/unknown and blocks unknown/changed accept_artifact (409) while allowing reject_artifact", async () => {
    const root = tempDir("syn-w1d-artifact-");
    const wsDir = path.join(root, "ws");
    const kbDir = path.join(root, "kb");
    fs.mkdirSync(path.join(wsDir, "out"), { recursive: true });
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });

    const originalBytes = Buffer.from("artifact-v1-exact-bytes");
    const originalSha = createHash("sha256").update(originalBytes).digest("hex");
    const artifactPath = path.join(wsDir, "out/spec.png");
    fs.writeFileSync(artifactPath, originalBytes);

    // Direct checks for verified / changed / unknown (missing file & missing baseline):
    expect(detectArtifactMutation({ artifactRelPath: "out/spec.png", artifactSha256: originalSha, resolveWorkspaceDir: () => wsDir }))
      .toMatchObject({ mutated: false, status: "verified" });
    fs.writeFileSync(artifactPath, "artifact-mutated-bytes");
    expect(detectArtifactMutation({ artifactRelPath: "out/spec.png", artifactSha256: originalSha, resolveWorkspaceDir: () => wsDir }))
      .toMatchObject({ mutated: true, status: "changed" });
    expect(detectArtifactMutation({ artifactRelPath: "out/missing.png", artifactSha256: originalSha, resolveWorkspaceDir: () => wsDir }))
      .toMatchObject({ mutated: false, status: "unknown" });
    fs.writeFileSync(artifactPath, originalBytes);
    expect(detectArtifactMutation({ artifactRelPath: "out/spec.png", resolveWorkspaceDir: () => wsDir }))
      .toMatchObject({ mutated: false, status: "unknown" });

    // P1-11a: Version-locked filename (report-v2.md) without SHA MUST return "changed" when mtimeMs > artifactMtimeMs!
    const versionedPath = path.join(wsDir, "out/report-v2.md");
    fs.writeFileSync(versionedPath, "# report v2 edited\n", "utf8");
    const verStat = fs.statSync(versionedPath);
    expect(
      detectArtifactMutation({
        artifactRelPath: "out/report-v2.md",
        artifactVersion: "v2",
        artifactMtimeMs: verStat.mtimeMs - 5_000,
        resolveWorkspaceDir: () => wsDir,
      }),
    ).toMatchObject({ mutated: true, status: "changed" });

    // Real HTTP seam:
    const f = await fixture({ kbDir });
    const localMachineId = (await f.client.health()).machine.machineId;
    const proj = await f.client.createProject({ name: "成品项目", cwd: wsDir });
    const reportDate = "2026-12-25";
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 成品项目\n- 现在：就绪。\n", "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-成品项目.md"), "# 项目卡-成品项目\n\n## 关键决定\n\n", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.md`), `# ${reportDate} 晨报\n`, "utf8");
    const companion = MorningCompanion.parse({
      schemaVersion: 1, date: reportDate, finalizedAt: `${reportDate}T08:00:00+08:00`, editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "art-missing", category: "accept_artifact", title: "缺失成品", summary: "缺失文件",
          options: [{ optionId: "ok", label: "验收通过", decisionText: "通过", kind: "accept_artifact" }],
          locator: { projectName: "成品项目", projectCardPath: "项目卡-成品项目.md", nodeId: localMachineId, projectId: proj.projectId, artifactRelPath: "out/does-not-exist.png", artifactSha256: originalSha },
        },
        {
          decisionId: "art-valid", category: "accept_artifact", title: "有效成品", summary: "校验哈希一致",
          options: [{ optionId: "ok", label: "验收通过", decisionText: "通过", kind: "accept_artifact" }],
          locator: { projectName: "成品项目", projectCardPath: "项目卡-成品项目.md", nodeId: localMachineId, projectId: proj.projectId, artifactRelPath: "out/spec.png", artifactSha256: originalSha },
        },
        {
          decisionId: "art-no-baseline", category: "accept_artifact", title: "缺基线成品", summary: "伴生卡未记录 SHA/mtime",
          options: [{ optionId: "ok", label: "验收通过", decisionText: "通过", kind: "accept_artifact" }],
          locator: { projectName: "成品项目", projectCardPath: "项目卡-成品项目.md", nodeId: localMachineId, projectId: proj.projectId, artifactRelPath: "out/spec.png" },
        },
        {
          decisionId: "art-proj-a-only", category: "accept_artifact", title: "仅项目A成品", summary: "只绑定项目A缺失文件",
          options: [{ optionId: "ok", label: "验收通过", decisionText: "通过", kind: "accept_artifact" }],
          locator: { projectName: "成品项目", projectCardPath: "项目卡-成品项目.md", nodeId: localMachineId, artifactRelPath: "out/only-in-b.png", artifactSha256: originalSha },
        },
      ],
      highlights: [], missingSources: [], projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    // 1. Missing file (unknown) -> accept_artifact blocked 409; P1-11b: spoofing valid artifactRelPath/artifactSha256
    //    in request body MUST NOT override matched companion card's authoritative locator!
    await expect(
      f.client.decideMorningItem({
        source: "companion",
        reportDate,
        decisionId: "art-missing",
        optionId: "ok",
        kind: "accept_artifact",
        decision: "通过",
        artifactRelPath: "out/spec.png",
        artifactSha256: originalSha,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // R2-5a: Companion card missing artifactSha256/artifactMtimeMs -> request body supplying current SHA MUST still be rejected 409!
    await expect(
      f.client.decideMorningItem({
        source: "companion",
        reportDate,
        decisionId: "art-no-baseline",
        optionId: "ok",
        kind: "accept_artifact",
        decision: "通过",
        artifactSha256: originalSha,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // R2-5b: Companion card targets 成品项目 (missing out/only-in-b.png) -> passing another projectName that DOES have the file MUST still fail 409!
    const wsOther = path.join(root, "ws-other");
    fs.mkdirSync(path.join(wsOther, "out"), { recursive: true });
    fs.writeFileSync(path.join(wsOther, "out/only-in-b.png"), originalBytes);
    await f.client.createProject({ name: "另一项目B", cwd: wsOther });
    await expect(
      f.client.decideMorningItem({
        source: "companion",
        reportDate,
        decisionId: "art-proj-a-only",
        optionId: "ok",
        kind: "accept_artifact",
        decision: "通过",
        projectName: "另一项目B",
      }),
    ).rejects.toMatchObject({ status: 409 });

    const rejected = await f.client.decideMorningItem({
      source: "companion", reportDate, decisionId: "art-missing", kind: "reject_artifact", decision: "成品缺失，退回补充", reason: "缺失",
    });
    expect(rejected.decisionReceipt?.status).toBe("artifact_rejected");

    const accepted = await f.client.decideMorningItem({
      source: "companion", reportDate, decisionId: "art-valid", optionId: "ok", kind: "accept_artifact", decision: "通过",
    });
    expect(accepted.decisionReceipt?.status).toBe("artifact_accepted");
  });

  it("blocks cli/mcp/bot on all 4 owner-personal actions (403) while keeping bypass=A normal operations 100% unobstructed", async () => {
    const desktopToken = randomUUID();
    const root = tempDir("syn-w1d-owner4-");
    const wsDir = path.join(root, "ws");
    const kbDir = path.join(root, "kb");
    fs.mkdirSync(path.join(wsDir, "out"), { recursive: true });
    fs.mkdirSync(path.join(kbDir, "晨报"), { recursive: true });
    const bytes = Buffer.from("verified-artifact-bytes");
    const sha = createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(path.join(wsDir, "out/deliverable-v1.png"), bytes);

    const f = await fixture({ authToken: desktopToken, kbDir });
    const localMachineId = (await f.client.health()).machine.machineId;
    const proj = await f.client.createProject({ name: "权限边界项目", cwd: wsDir });

    const reportDate = "2026-12-25";
    fs.writeFileSync(path.join(kbDir, "总览.md"), "# 总览\n\n## 在跑\n### 权限边界项目\n- 等他定：常规方向选择。\n", "utf8");
    fs.writeFileSync(path.join(kbDir, "项目卡-权限边界项目.md"), "# 项目卡-权限边界项目\n\n## 关键决定\n\n", "utf8");
    fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.md`), `# ${reportDate} 晨报\n`, "utf8");
    const companion = MorningCompanion.parse({
      schemaVersion: 1, date: reportDate, finalizedAt: `${reportDate}T08:00:00+08:00`, editorModel: "gpt-6.3-astra[high]",
      featuredDecisions: [
        {
          decisionId: "owner-art-1", category: "accept_artifact", title: "本人验收成品", summary: "需本人确认",
          options: [{ optionId: "ok", label: "验收通过", decisionText: "验收通过", kind: "accept_artifact" }],
          locator: { projectName: "权限边界项目", projectCardPath: "项目卡-权限边界项目.md", nodeId: localMachineId, projectId: proj.projectId, artifactRelPath: "out/deliverable-v1.png", artifactVersion: "v1", artifactSha256: sha },
        },
        {
          decisionId: "normal-dir-1", category: "direction", title: "常规方向决定", summary: "普通方向选择",
          options: [{ optionId: "go", label: "采用方案A", decisionText: "采用方案A", kind: "decide" }],
          locator: { projectName: "权限边界项目", projectCardPath: "项目卡-权限边界项目.md" },
        },
      ],
      highlights: [], missingSources: [], projectBriefCount: 1,
    });
    fs.writeFileSync(path.join(kbDir, `晨报/${reportDate}.companion.json`), JSON.stringify(companion, null, 2), "utf8");

    const issueCallerToken = async (caller: "cli" | "mcp" | "bot") => {
      const res = await fetch(`${f.url}/api/tokens/issue`, {
        method: "POST",
        headers: { authorization: `Bearer ${desktopToken}`, "content-type": "application/json" },
        body: JSON.stringify({ caller, label: `qa-${caller}` }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { token?: string };
      expect(body.token).toBeTruthy();
      return body.token!;
    };
    const callerTokens = {
      cli: await issueCallerToken("cli"),
      mcp: await issueCallerToken("mcp"),
      bot: await issueCallerToken("bot"),
    };

    const gavelTrigger = await fetch(`${f.url}/api/capabilities/ops_dev_state_clean/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${desktopToken}`, "content-type": "application/json" },
      body: JSON.stringify({ input: { action: "clean_exited_containers", containerIds: ["syn-qa-dummy-container"] } }),
    });
    expect(gavelTrigger.status).toBe(428);
    const ticketId = ((await gavelTrigger.json()) as { ticket?: { id?: string } }).ticket?.id;
    expect(ticketId).toBeTruthy();

    const approvalThread = await f.client.createThread({ projectId: proj.projectId, entryId: "mock", title: "审批线程" });
    await f.message(approvalThread.threadId, "permission");
    await expect.poll(async () => (await f.client.getThreadDetail(approvalThread.threadId)).pendingApprovals.length).toBe(1);
    const approvalId = (await f.client.getThreadDetail(approvalThread.threadId)).pendingApprovals[0]!.approvalId;

    // All 3 non-owner callers MUST receive 403 on ALL 4 owner-personal actions!
    for (const [caller, tok] of Object.entries(callerTokens)) {
      const hdrs = { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-syn-desktop-ui": "1" };
      const r1 = await fetch(`${f.url}/api/overview/morning-report/decide`, {
        method: "POST", headers: hdrs,
        body: JSON.stringify({ source: "companion", reportDate, decisionId: "owner-art-1", optionId: "ok", kind: "accept_artifact", decision: "验收通过" }),
      });
      expect(r1.status, `${caller} accept_artifact must be 403`).toBe(403);

      const r2 = await fetch(`${f.url}/api/tokens/issue`, {
        method: "POST", headers: hdrs, body: JSON.stringify({ caller: "cli", label: "unauthorized-subtoken" }),
      });
      expect(r2.status, `${caller} tokens/issue must be 403`).toBe(403);

      const r3 = await fetch(`${f.url}/api/gavel/${encodeURIComponent(ticketId!)}/confirm`, {
        method: "POST", headers: hdrs, body: JSON.stringify({ autoExecute: false }),
      });
      expect(r3.status, `${caller} gavel/confirm must be 403`).toBe(403);

      const r4 = await fetch(
        `${f.url}/api/threads/${encodeURIComponent(approvalThread.threadId)}/approvals/${encodeURIComponent(approvalId)}`,
        { method: "POST", headers: hdrs, body: JSON.stringify({ optionId: "yes" }) },
      );
      expect(r4.status, `${caller} thread approval must be 403`).toBe(403);
    }

    // === Bidirectional check: bypass=A normal operations remain 100% unobstructed ===
    const cliHdrs = { authorization: `Bearer ${callerTokens.cli}`, "content-type": "application/json" };

    const bypassThreadRes = await fetch(`${f.url}/api/threads`, {
      method: "POST", headers: cliHdrs,
      body: JSON.stringify({ projectId: proj.projectId, entryId: "mock", title: "bypass-A-normal-thread", permissionMode: "bypass" }),
    });
    expect(bypassThreadRes.status).toBe(200);

    const gateDecision = evaluateToolPermissionGate({
      approval: {
        approvalId: "ap-bypass-1", threadId: approvalThread.threadId, title: "Run shell command", kind: "execute",
        rawInput: { command: "ls -la" }, createdAt: new Date().toISOString(),
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }, { optionId: "opt-deny", name: "Deny", kind: "reject_once" }],
      },
      toolKindRaw: "execute", cwd: wsDir, effectivePermissionMode: "bypass",
    });
    expect(gateDecision).toEqual({ action: "allow", optionId: "opt-allow", decidedBy: "mode" });

    const settingsRes = await fetch(`${f.url}/api/settings`, {
      method: "PATCH", headers: cliHdrs, body: JSON.stringify({ defaultPermissionMode: "bypass" }),
    });
    expect(settingsRes.status).toBe(200);

    const normalDecideRes = await fetch(`${f.url}/api/overview/morning-report/decide`, {
      method: "POST", headers: cliHdrs,
      body: JSON.stringify({ source: "companion", reportDate, decisionId: "normal-dir-1", optionId: "go", kind: "decide", decision: "采用方案A" }),
    });
    expect(normalDecideRes.status).toBe(200);
  });
});
