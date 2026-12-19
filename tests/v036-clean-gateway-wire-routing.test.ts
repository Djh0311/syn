import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http, { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountVault, registerAccountSecrets } from "../src/account-gateway/accountVault";
import { json as adminJson } from "../src/account-gateway/adminRoutes";
import { LennyCircuitBreaker } from "../src/account-gateway/lenny/circuitBreaker";
import { enrichLennyCatalogAndOpenAiModels } from "../src/account-gateway/lenny/modelMetadata";
import {
  extractOfferProtocolFromMetadata,
  inferLennyModelProtocol,
  resolveAccountModelQuota,
} from "../src/account-gateway/lenny/nativeProtocol";
import { PluginHost, type HostOptions } from "../src/account-gateway/pluginHost";
import { startGateway } from "../src/account-gateway/server";
import { updateSelector } from "../src/infra/gateway/selector";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { answerBtw } from "../src/kernel/modules/conversations";
import { OperationFailure } from "../src/kernel/modules/domain";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { GatewaySyncBundle } from "../src/shared/gatewayVaultProtocol";
import type { AcpEntryDescriptor, CapabilitySnapshot, QuotaSource } from "../src/shared/protocol";
import { patchNativePython } from "../scripts/switch-lenny-native-patches.mjs";
import { syntheticLenny } from "./fixtures/m57b-synthetic-lenny";

const execFileAsync = promisify(execFile);

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v036-clean-gw-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.syntheticSignature1234567890`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      /* best-effort cleanup */
    }
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

async function setupGateway(opts: {
  plugins?: Parameters<typeof startGateway>[0]["plugins"];
  fetch?: typeof fetch;
  nativeEnv?: NodeJS.ProcessEnv;
  providersJson?: Record<string, unknown>;
} = {}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = makeTempDir("syn-v036-gw-");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(dataDir, "account-gateway");
  const configHome = path.join(root, "config");
  const lennyHome = path.join(root, "lenny");
  for (const d of [dataDir, stateDir, configHome, lennyHome]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(configHome, "providers.json"),
    JSON.stringify(
      opts.providersJson ?? {
        providers: [
          { id: "factory", routing: "order" },
          { id: "cursor", routing: "order" },
          { id: "devin", routing: "order" },
          { id: "warp", routing: "order" },
        ],
        groups: [],
      },
    ),
  );
  const gw = await startGateway({
    dataDir,
    stateDir,
    configHome,
    lennyHome,
    port: 0,
    mcpPort: 0,
    refreshMs: 0,
    isolate: false,
    plugins: opts.plugins,
    fetch: opts.fetch,
    nativeEnv: opts.nativeEnv,
  });
  cleanups.push(() => gw.close());
  return { root, dataDir, stateDir, configHome, lennyHome, gw, url: `http://127.0.0.1:${gw.port}` };
}

describe("Syn v0.3.6-clean Package 3 & Patches: Factory Wire, Quota Eligibility, Pi Turn Receipt, Codex Order, Redaction, BTW, Fault #3/#4", () => {
  it("P0-3: resolves Factory 4 wires (Anthropic a/v1, Gemini g/v1, OpenAI o/v1 responses, Chat o/v1 completions), passes model provider to chat.headers, and publishes offer protocol on /v1/models", async () => {
    expect(inferLennyModelProtocol("gpt-6-pro")).toBe("openai-responses");
    expect(inferLennyModelProtocol("grok-4")).toBe("openai-responses");
    expect(
      extractOfferProtocolFromMetadata({
        id: "kimi-k2",
        api: { npm: "@ai-sdk/openai-compatible", url: "https://api.fireworks.invalid/inference/v1" },
      }),
    ).toBe("openai-completions");

    const captured: Array<{ url: string; xApiProvider: string | null; body: Record<string, unknown> }> = [];
    const factoryModels = {
      "claude-opus-4-6": {
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        provider: { npm: "@ai-sdk/anthropic", api: "https://factory.invalid/api/llm/a/v1" },
      },
      "gemini-2.5-pro": {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        provider: { npm: "@ai-sdk/google", api: "https://factory.invalid/api/llm/g/v1" },
      },
      "gpt-6-pro": {
        id: "gpt-6-pro",
        name: "GPT-6 Pro",
        provider: { npm: "@ai-sdk/openai", api: "https://factory.invalid/api/llm/o/v1" },
      },
      "glm-4.7": {
        id: "glm-4.7",
        name: "GLM 4.7",
        provider: { npm: "@ai-sdk/openai-compatible", api: "https://factory.invalid/api/llm/o/v1" },
      },
    };

    const env = await setupGateway({
      plugins: {
        factory: async () => ({
          config(cfg) {
            cfg.provider.factory = {
              id: "factory",
              // Top-level provider.api intentionally points to o/v1 to verify per-model provider.api wins!
              api: "https://factory.invalid/api/llm/o/v1",
              models: factoryModels,
            };
          },
          provider: {
            models: async () => factoryModels,
          },
          "chat.headers"(input, out) {
            const npm = String((input.model as { provider?: { npm?: string } })?.provider?.npm ?? "");
            out.headers["x-api-provider"] =
              npm === "@ai-sdk/anthropic"
                ? "anthropic"
                : npm === "@ai-sdk/google"
                  ? "google"
                  : npm === "@ai-sdk/openai"
                    ? "openai"
                    : npm === "@ai-sdk/openai-compatible"
                      ? "fireworks"
                      : "invalid";
          },
          auth: {
            loader: async () => ({
              // Also set provider-level baseURL to confirm model-level provider.api overrides it!
              baseURL: "https://factory.invalid/api/llm/o/v1",
              fetch: async (url, init) => {
                const hdrs = new Headers(init?.headers);
                const xApiProvider = hdrs.get("x-api-provider");
                const u = String(url);
                const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
                captured.push({ url: u, xApiProvider, body });
                if (!xApiProvider || xApiProvider === "invalid") {
                  return Response.json({ error: { message: "Invalid x-api-provider header" } }, { status: 400 });
                }
                if (u.includes("/api/llm/a/v1/messages") && xApiProvider === "anthropic") {
                  return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: "anthropic-ok" }] });
                }
                if (u.includes("/api/llm/g/v1/models/gemini-2.5-pro:generateContent") && xApiProvider === "google") {
                  return Response.json({ candidates: [{ content: { parts: [{ text: "gemini-ok" }] }, finishReason: "STOP" }] });
                }
                if (u.includes("/api/llm/o/v1/responses") && xApiProvider === "openai") {
                  return Response.json({ id: "resp_1", output_text: "responses-ok" });
                }
                if (u.includes("/api/llm/o/v1/chat/completions") && xApiProvider === "fireworks") {
                  return Response.json({ id: "chat_1", choices: [{ message: { role: "assistant", content: "chat-ok" } }] });
                }
                return Response.json({ error: { message: `Invalid x-api-provider header for ${u}` } }, { status: 400 });
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({ "factory#fac-1": { accountId: "fac-1", access: "tok-1", expires: Date.now() + 3600_000 } }),
    );

    const modelsRes = await fetch(`${env.url}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string; protocol?: string }> };
    const protoById = new Map(modelsJson.data.map((m) => [m.id, m.protocol]));
    expect(protoById.get("lenny/claude-opus-4-6")).toBe("anthropic-messages");
    expect(protoById.get("lenny/gemini-2.5-pro")).toBe("google-generative-ai");
    expect(protoById.get("lenny/gpt-6-pro")).toBe("openai-responses");
    expect(protoById.get("lenny/glm-4.7")).toBe("openai-completions");

    const r1 = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", max_tokens: 256, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r1.status).toBe(200);

    const r2 = await fetch(`${env.url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(r2.status).toBe(200);

    const r3 = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-6-pro", input: "hi" }),
    });
    expect(r3.status).toBe(200);

    const r4 = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/glm-4.7", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r4.status).toBe(200);

    expect(captured.map((c) => [c.url, c.xApiProvider])).toEqual([
      ["https://factory.invalid/api/llm/a/v1/messages", "anthropic"],
      ["https://factory.invalid/api/llm/g/v1/models/gemini-2.5-pro:generateContent", "google"],
      ["https://factory.invalid/api/llm/o/v1/responses", "openai"],
      ["https://factory.invalid/api/llm/o/v1/chat/completions", "fireworks"],
    ]);
    expect(captured[1].body).not.toHaveProperty("model");
  });

  it("P0-3: restricts failover strictly to same-wire offers (/chat/completions never hits Factory /responses; /responses never hits Cursor /chat/completions)", async () => {
    const hits: Array<{ source: string; account: string; url: string }> = [];
    let failFac1 = true;
    let failFac2 = false;
    let failCur1 = true;

    const env = await setupGateway({
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "gpt-6-shared": {
                id: "gpt-6-shared",
                name: "GPT-6 Shared",
                provider: { npm: "@ai-sdk/openai", api: "https://factory.invalid/api/llm/o/v1" },
              },
              "gpt-6-factory-only": {
                id: "gpt-6-factory-only",
                name: "GPT-6 Factory Only",
                provider: { npm: "@ai-sdk/openai", api: "https://factory.invalid/api/llm/o/v1" },
              },
            }),
          },
          auth: {
            loader: async (get) => ({
              fetch: async (url) => {
                const auth = await get();
                const acct = String(auth.accountId ?? "");
                hits.push({ source: "factory", account: acct, url: String(url) });
                if (acct === "fac-1" && failFac1) {
                  return Response.json({ error: { message: "fac-1 rate limited" } }, { status: 429 });
                }
                if (acct === "fac-2" && failFac2) {
                  return Response.json({ error: { message: "fac-2 rate limited" } }, { status: 429 });
                }
                return Response.json({ id: "resp_ok", output_text: `ok:${acct}` });
              },
            }),
          },
        }),
        cursor: async () => ({
          provider: {
            models: async () => ({
              "gpt-6-shared": {
                id: "gpt-6-shared",
                name: "GPT-6 Shared",
                protocol: "openai-completions",
              },
            }),
          },
          auth: {
            loader: async (get) => ({
              baseURL: "https://cursor.invalid/v1",
              fetch: async (url) => {
                const auth = await get();
                const acct = String(auth.accountId ?? "");
                hits.push({ source: "cursor", account: acct, url: String(url) });
                if (failCur1) {
                  return Response.json({ error: { message: "cursor overloaded" } }, { status: 502 });
                }
                return Response.json({ id: "chat_ok", choices: [{ message: { role: "assistant", content: "cursor-ok" } }] });
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({
        "factory#fac-1": { accountId: "fac-1", access: "tok-f1", expires: Date.now() + 3600_000 },
        "factory#fac-2": { accountId: "fac-2", access: "tok-f2", expires: Date.now() + 3600_000 },
        "cursor#cur-1": { accountId: "cur-1", access: "tok-c1", expires: Date.now() + 3600_000 },
      }),
    );

    // 1. /v1/chat/completions on factory-only responses model -> rejected at preflight (503), 0 hits on Factory!
    const mismatchRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-6-factory-only", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(mismatchRes.status).toBe(503);
    expect(hits).toHaveLength(0);

    // 2. /v1/chat/completions on shared model when cursor fails -> NEVER fails over to Factory responses offers!
    const chatFailRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-6-shared", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatFailRes.status).toBe(502);
    expect(hits).toEqual([{ source: "cursor", account: "cur-1", url: "https://cursor.invalid/v1/chat/completions" }]);

    // 3. /v1/responses on shared model: fac-1 429 -> fails over to fac-2 (same wire!), succeeds 200, never hits cursor!
    hits.length = 0;
    const respOkRes = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-6-shared", input: "hello" }),
    });
    expect(respOkRes.status).toBe(200);
    expect(hits).toEqual([
      { source: "factory", account: "fac-1", url: "https://factory.invalid/api/llm/o/v1/responses" },
      { source: "factory", account: "fac-2", url: "https://factory.invalid/api/llm/o/v1/responses" },
    ]);

    // 4. When all responses offers fail -> NEVER fails over to Cursor chat-completions!
    hits.length = 0;
    failFac2 = true;
    failCur1 = false;
    const respFailRes = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-6-shared", input: "hello2" }),
    });
    expect(respFailRes.status).toBe(429);
    expect(hits.every((h) => h.source === "factory")).toBe(true);
    expect(hits.some((h) => h.source === "cursor")).toBe(false);
  });

  it("P1-2: unifies 0% vs unknown vs unlimited quota eligibility across modelMetadata and proxyHandler", async () => {
    // Pure unit assertions on the single canonical helper
    expect(
      resolveAccountModelQuota({
        source: "factory",
        account: { state: "ready", windows: [{ id: "5h", label: "5h", remainingPct: 0 }] },
      }),
    ).toEqual({ kind: "exhausted", remainingPct: 0 });
    expect(
      resolveAccountModelQuota({
        source: "factory",
        account: { state: "unknown", windows: [] },
      }),
    ).toEqual({ kind: "unknown", remainingPct: null });
    expect(
      resolveAccountModelQuota({
        source: "factory",
        account: { state: "ready", plan: "unlimited", windows: [] },
      }),
    ).toEqual({ kind: "unlimited", remainingPct: null });

    // First-ranked available offer protocol wins when 1st offer is 0% exhausted!
    const snapshot: CapabilitySnapshot = {
      schemaVersion: 1,
      snapshotVersion: "c3-v1-test",
      generatedAt: new Date().toISOString(),
      offers: [
        {
          source: "factory",
          accountKey: "fac-zero",
          displayId: "gpt-6-dual",
          modelId: "gpt-6-dual",
          routeAliases: ["lenny/gpt-6-dual"],
          displayName: "GPT-6 Dual",
          vendor: "OpenAI",
          inputModalities: ["text"],
          entitlement: "allowed",
          evidence: { kind: "account_probe", observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
          efforts: null,
          serviceTiers: null,
          contextLength: 200_000,
          maxOutputTokens: 16_384,
          protocol: "openai-responses",
        },
        {
          source: "cursor",
          accountKey: "cur-ready",
          displayId: "gpt-6-dual",
          modelId: "gpt-6-dual",
          routeAliases: ["lenny/gpt-6-dual"],
          displayName: "GPT-6 Dual",
          vendor: "OpenAI",
          inputModalities: ["text"],
          entitlement: "allowed",
          evidence: { kind: "account_probe", observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
          efforts: null,
          serviceTiers: null,
          contextLength: 200_000,
          maxOutputTokens: 16_384,
          protocol: "openai-completions",
        },
      ],
    };
    const quotas: QuotaSource[] = [
      {
        id: "factory",
        name: "Factory",
        kind: "lenny",
        health: "ok",
        remainingPct: 0,
        pools: [],
        accounts: [
          // Intentionally keep state="ready" with 0% window to prove 0% is NEVER misread as unknown!
          { id: "fac-zero", label: "fac-zero", available: true, state: "ready", windows: [{ id: "5h", label: "5h", remainingPct: 0 }] },
        ],
      },
      {
        id: "cursor",
        name: "Cursor",
        kind: "lenny",
        health: "ok",
        remainingPct: 80,
        pools: [],
        accounts: [
          { id: "cur-ready", label: "cur-ready", available: true, state: "ready", windows: [{ id: "5h", label: "5h", remainingPct: 80 }] },
        ],
      },
    ];
    const enriched = enrichLennyCatalogAndOpenAiModels({
      catalogModels: [{ modelId: "lenny/gpt-6-dual", name: "GPT-6 Dual" }],
      openAiModels: [{ id: "lenny/gpt-6-dual", object: "model" }],
      capabilitySnapshot: snapshot,
      quotaSources: quotas,
      circuitBreaker: new LennyCircuitBreaker(),
    });
    expect(enriched.catalogModels[0].lennyMeta?.sources?.find((s) => s.source === "factory")?.available).toBe(false);
    expect(enriched.catalogModels[0].lennyMeta?.sources?.find((s) => s.source === "cursor")?.available).toBe(true);
    // Because factory (openai-responses) is 0% exhausted, /v1/models publishes cursor's real protocol (openai-completions)!
    expect(enriched.openAiModels[0].protocol).toBe("openai-completions");

    // Live gateway verification: 0% account is NEVER routed in proxyHandler (matches modelMetadata 100%)
    const attempted: string[] = [];
    const env = await setupGateway({
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "glm-4.7": {
                id: "glm-4.7",
                name: "GLM 4.7",
                provider: { npm: "@ai-sdk/openai-compatible", api: "https://factory.invalid/api/llm/o/v1" },
              },
            }),
          },
          auth: {
            loader: async (get) => ({
              fetch: async () => {
                const auth = await get();
                attempted.push(String(auth.accountId ?? ""));
                return Response.json({ id: "ok", choices: [{ message: { role: "assistant", content: "ok" } }] });
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({
        "factory#fac-zero": { accountId: "fac-zero", access: "tok-0", expires: Date.now() + 3600_000 },
      }),
    );
    fs.writeFileSync(
      path.join(env.stateDir, "quotas-cache.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          {
            provider: "factory",
            accountId: "fac-zero",
            readAt: new Date().toISOString(),
            windows: [{ name: "5 hours", remainingPct: 0 }],
          },
        ],
      }),
    );
    const enabledRes = await fetch(`${env.url}/api/models/enabled`);
    const enabledJson = (await enabledRes.json()) as {
      models: Array<{ modelId: string; lennyMeta?: { sources?: Array<{ source: string; available: boolean }> } }>;
    };
    expect(enabledJson.models[0].lennyMeta?.sources?.[0].available).toBe(false);

    const chatRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/glm-4.7", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatRes.status).toBe(503);
    expect(attempted).toEqual([]);
  });

  it("P1-3: LennyRpc default loopback proxy auto-injects X-Syn-Turn-Id/X-Syn-Call-Id and overrides fake pi-acp end_turn when all gateway calls fail", async () => {
    const seenHeaders: Array<{ turnId: string | null; callId: string | null }> = [];
    const env = await setupGateway({
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "glm-4.7": {
                id: "glm-4.7",
                name: "GLM 4.7",
                provider: { npm: "@ai-sdk/openai-compatible", api: "https://factory.invalid/api/llm/o/v1" },
              },
            }),
          },
          auth: {
            loader: async () => ({
              fetch: async (_url, init) => {
                const h = new Headers(init?.headers);
                seenHeaders.push({ turnId: h.get("x-syn-turn-id"), callId: h.get("x-syn-call-id") });
                return Response.json(
                  { error: { code: "rate_limit_exceeded", message: "Factory quota exceeded on fac-fail" } },
                  { status: 429 },
                );
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({ "factory#fac-fail": { accountId: "fac-fail", access: "tok-fail", expires: Date.now() + 3600_000 } }),
    );

    const kernelDir = makeTempDir("syn-v036-p13-kernel-");
    const fakePiScript = path.join(kernelDir, "fake-pi-acp.mjs");
    // Mimics real pi-acp: does NOT manually attach X-Syn-Turn-Id/X-Syn-Call-Id, gets 429 from gateway,
    // emits ZERO assistant chunks, and spuriously replies with stopReason="end_turn"!
    fs.writeFileSync(
      fakePiScript,
      `
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({ id, result: { sessionId: "pi-sess-1" } });
  if (method === "session/prompt") {
    const base = process.env.LENNY_GATEWAY;
    await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/glm-4.7", messages: [{ role: "user", content: "hello" }] }),
    }).then((r) => r.text());
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (id !== undefined) send({ id, result: {} });
});
      `,
      "utf8",
    );

    const db = new IndexDb(kernelDir);
    cleanups.push(() => db.sql.close());
    const store = new TranscriptStore(kernelDir);
    const bus = new EventBus(() => {});
    const project = db.createProject("m1", "p", kernelDir);
    const thread = db.createThread(project.projectId, "lenny", "pi-fake-end-turn");

    const entry: Entry = {
      id: "lenny",
      label: "Lenny",
      command: process.execPath,
      args: [fakePiScript],
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    };
    const outcomes: string[] = [];
    const engine = new AcpEngine(db, store, bus, kernelDir, [], () => entry as never, () => {});
    engine.onTurnSettled((_t, o) => { outcomes.push(o); });
    cleanups.push(() => engine.dispose());
    const host = (engine as unknown as { host: { setOwnGatewayUrl: (u: string) => void; setRoutePaths: (p: { config: string; stateDir: string }) => void } }).host;
    host.setOwnGatewayUrl(env.url);
    host.setRoutePaths({ config: env.configHome, stateDir: env.stateDir });

    await engine.launch(thread, entry as never, "trigger 429");
    await expect.poll(() => outcomes.length, { timeout: 10_000 }).toBe(1);

    // 1. Default loopback proxy automatically injected X-Syn-Turn-Id and X-Syn-Call-Id without manual lock!
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0].turnId).toBeTruthy();
    expect(seenHeaders[0].callId).toBeTruthy();

    // 2. Spurious end_turn was overridden to "error" (NEVER "ok"!)
    expect(outcomes[0]).toBe("error");
    expect(db.thread(thread.threadId).status).toBe("error");

    const items = store.read(thread.threadId);
    const assistant = items.find((i) => i.type === "assistant");
    expect(assistant?.status).toBe("error");
    expect(assistant?.turnUsage?.status).toBe("error");
    expect(assistant?.routeAttribution?.source).toBe("factory");
    expect(assistant?.routeAttribution?.account).toBe("fac-fail");
    const sysErr = items.find((i) => i.type === "system_error");
    expect(sysErr?.message).toContain("Factory quota exceeded");

    // 3. Gateway /api/live-feed?turnId=<turnId> returns aggregated terminal receipt
    const receiptRes = await fetch(`${env.url}/api/live-feed?turnId=${encodeURIComponent(seenHeaders[0].turnId!)}`);
    expect(receiptRes.status).toBe(200);
    const receiptJson = (await receiptRes.json()) as { allFailed: boolean; totalCalls: number; failedCalls: number; succeededCalls: number };
    expect(receiptJson.allFailed).toBe(true);
    expect(receiptJson.totalCalls).toBe(1);
    expect(receiptJson.failedCalls).toBe(1);
    expect(receiptJson.succeededCalls).toBe(0);
  });

  it("P1-4: /api/accounts?provider=codex returns authoritative recommendedOrder & start_codex.py uses it for new threads without breaking bound threads", async () => {
    const env = await setupGateway();
    const vault = new AccountVault({ dataDir: env.dataDir, stateDir: env.stateDir });
    for (const [id, routingId] of [
      ["codex-a@example.test", "route-a"],
      ["codex-b@example.test", "route-b"],
      ["codex-c@example.test", "route-c"],
    ] as const) {
      vault.upsert({ provider: "codex", accountId: id, on: true }, {
        access: fakeJwt({ email: id, exp: Math.floor(Date.now() / 1000) + 3600 }),
        idToken: fakeJwt({ email: id }),
        chatgptAccountId: `org-${routingId}`,
        routingId,
        expires: Date.now() + 3600_000,
      });
      setAccountRenewalOwner(env.dataDir, { provider: "codex", accountId: id, owner: "syn-gateway" });
    }
    vault.close();

    fs.writeFileSync(
      path.join(env.stateDir, "quotas-cache.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          { provider: "codex", accountId: "codex-a@example.test", readAt: new Date().toISOString(), windows: [{ name: "5 hours", remainingPct: 90 }] },
          { provider: "codex", accountId: "codex-b@example.test", readAt: new Date().toISOString(), windows: [{ name: "5 hours", remainingPct: 0 }] },
          { provider: "codex", accountId: "codex-c@example.test", readAt: new Date().toISOString(), windows: [{ name: "5 hours", remainingPct: 60 }] },
        ],
      }),
    );
    updateSelector(env.dataDir, (s) => {
      s.order.codex = ["codex-c@example.test", "codex-a@example.test", "codex-b@example.test"];
      s.strategy = { ...(s.strategy ?? {}), codex: "order" };
    });

    const orderRes = await fetch(`${env.url}/api/accounts?provider=codex`);
    expect(orderRes.status).toBe(200);
    const orderJson = (await orderRes.json()) as {
      accounts: Array<{ accountId: string }>;
      recommendedOrder: string[];
      selectorPolicy: { strategy: string; order: string[]; locked: string | null };
    };
    expect(orderJson.recommendedOrder).toEqual(["codex-c@example.test", "codex-a@example.test", "codex-b@example.test"]);
    expect(orderJson.accounts[0].accountId).toBe("codex-c@example.test");
    expect(orderJson.selectorPolicy.strategy).toBe("order");

    // Switch strategy to usage -> codex-a (90%) ranks before codex-c (60%), exhausted codex-b stays last
    updateSelector(env.dataDir, (s) => {
      s.strategy = { ...(s.strategy ?? {}), codex: "usage" };
    });
    const usageJson = (await (await fetch(`${env.url}/api/accounts?provider=codex`)).json()) as {
      recommendedOrder: string[];
      selectorPolicy: { strategy: string };
    };
    expect(usageJson.selectorPolicy.strategy).toBe("usage");
    expect(usageJson.recommendedOrder).toEqual(["codex-a@example.test", "codex-c@example.test", "codex-b@example.test"]);

    // Verify patched scripts/start_codex.py picks gateway recommendedOrder[0] on thread/start while keeping bound thread sticky
    const pyRoot = makeTempDir("syn-v036-codex-py-");
    const patchedCodex = patchNativePython("scripts/start_codex.py", syntheticLenny["scripts/start_codex.py"]);
    fs.mkdirSync(path.join(pyRoot, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(pyRoot, "scripts/runtime.py"), syntheticLenny["scripts/runtime.py"]);
    fs.writeFileSync(path.join(pyRoot, "scripts/codex_resume.py"), syntheticLenny["scripts/codex_resume.py"]);
    fs.writeFileSync(path.join(pyRoot, "scripts/start_codex.py"), patchedCodex);

    const mockServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/api/accounts?provider=codex") {
        res.end(
          JSON.stringify({
            accounts: [
              { provider: "codex", accountId: "codex-a@example.test", routingId: "route-a", storage: "vault", renewalOwner: "syn-gateway", on: true, held: false, first: true },
              { provider: "codex", accountId: "codex-c@example.test", routingId: "route-c", storage: "vault", renewalOwner: "syn-gateway", on: true, held: false, first: false },
            ],
            recommendedOrder: ["codex-c@example.test", "codex-a@example.test"],
          }),
        );
        return;
      }
      if (req.url === "/v1/magpie/quotas?kept=1") {
        res.end(
          JSON.stringify({
            data: [
              { provider: "codex", user: "codex-a@example.test", windows: [{ name: "5 hours", used: 10 }] },
              { provider: "codex", user: "codex-c@example.test", windows: [{ name: "5 hours", used: 20 }] },
            ],
          }),
        );
        return;
      }
      res.end("{}");
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())));
    const mockPort = (mockServer.address() as { port: number }).port;

    const pyCheck = `
import asyncio, os, sys
sys.path.insert(0, "scripts")
import start_codex as codex
picked_new = []
picked_bound = []
async def run():
    router = codex.Router()
    router.children = {}; router.tasks = set(); router.pending = {}; router.server_requests = {}
    router.routes = {"current": "route-a", "threads": {"thr-bound": "route-a"}}
    codex.change_routes = lambda fn: (fn(router.routes) or router.routes)
    async def fake_reuse(account, method):
        if method == "thread/start":
            picked_new.append(account["id"])
        else:
            picked_bound.append(account["id"])
        return {"syn_threads": {"thr-bound"}}
    router._syn_reuse = fake_reuse
    await router.handle({"method": "thread/start", "params": {}})
    await router.handle({"method": "turn/start", "params": {"threadId": "thr-bound"}})
    assert picked_new == ["route-c"], f"expected route-c for new thread, got {picked_new}"
    assert picked_bound == ["route-a"], f"expected bound route-a unchanged, got {picked_bound}"
    print("ok")
asyncio.run(run())
`;
    const { stdout } = await execFileAsync("python3", ["-B", "-c", pyCheck], {
      cwd: pyRoot,
      env: { ...process.env, SYN_GATEWAY_URL: `http://127.0.0.1:${mockPort}`, MAGPIE_CONFIG_DIR: pyRoot },
      timeout: 10_000,
    });
    expect(stdout.trim()).toBe("ok");
  });

  it("P2-1: /api/leases and /api/sync/export bypass Tier 2 via Tier 3 targeted payload while regular admin json() redacts leaked secrets", async () => {
    const env = await setupGateway();
    const rawAccessJwt = fakeJwt({ sub: "user-1", scope: "lease-access" });
    const rawIdTokenJwt = fakeJwt({ email: "lease-user@example.test", aud: "codex-cli" });
    const vaultSecret = "sk-proj-gatewayLeakSentinel0123456789abcdef";
    registerAccountSecrets({ apiKey: vaultSecret });

    const vault = new AccountVault({ dataDir: env.dataDir, stateDir: env.stateDir });
    vault.upsert({ provider: "codex", accountId: "lease-user@example.test", on: true }, {
      access: rawAccessJwt,
      idToken: rawIdTokenJwt,
      chatgptAccountId: "org-lease-1",
      expires: Date.now() + 3600_000,
    });
    vault.close();
    setAccountRenewalOwner(env.dataDir, { provider: "codex", accountId: "lease-user@example.test", owner: "syn-gateway" });

    // 1. /api/leases (Tier 3): preserves exact JWT access & idToken verbatim!
    const leaseRes = await fetch(`${env.url}/api/leases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", accountId: "lease-user@example.test", requester: "test-codex", ttlSec: 600 }),
    });
    expect(leaseRes.status).toBe(201);
    const leaseJson = (await leaseRes.json()) as { access: string; idToken: string };
    expect(leaseJson.access).toBe(rawAccessJwt);
    expect(leaseJson.idToken).toBe(rawIdTokenJwt);

    // 2. /api/sync/export (Tier 3): intact sync bundle
    const exportRes = await fetch(`${env.url}/api/sync/export`);
    expect(exportRes.status).toBe(200);
    const exportJson = await exportRes.json();
    expect(() => GatewaySyncBundle.parse(exportJson)).not.toThrow();

    // 3. Regular admin json() helper automatically redacts leaked JWTs and sk- secrets via gatewayRedactionExit.businessJson
    let capturedBody = "";
    const fakeRes = {
      writeHead() {
        return fakeRes;
      },
      end(chunk: string) {
        capturedBody = chunk;
      },
    } as unknown as ServerResponse;
    adminJson(fakeRes, {
      ok: true,
      note: `leaked key ${vaultSecret} and token ${rawAccessJwt}`,
    });
    expect(capturedBody).not.toContain(vaultSecret);
    expect(capturedBody).not.toContain(rawAccessJwt);
    expect(capturedBody).toContain("[REDACTED]");
  });

  it("P2-9: answerBtw dispatches per model protocol (responses, anthropic, gemini) and surfaces redacted real upstream errors", async () => {
    const received: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
    let forceError: { status: number; body: Record<string, unknown> } | null = null;

    const mockGw = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "lenny/gpt-6-pro", protocol: "openai-responses" },
              { id: "lenny/claude-opus-4-6", protocol: "anthropic-messages" },
              { id: "lenny/gemini-2.5-pro", protocol: "google-generative-ai" },
            ],
          }),
        );
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      received.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(raw || "{}") });
      if (forceError) {
        res.writeHead(forceError.status, { "content-type": "application/json" });
        res.end(JSON.stringify(forceError.body));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/responses") {
        res.end(JSON.stringify({ id: "r1", output_text: "responses-answer" }));
        return;
      }
      if (req.url === "/v1/messages") {
        res.end(JSON.stringify({ id: "m1", content: [{ type: "text", text: "anthropic-answer" }] }));
        return;
      }
      if (req.url === "/v1beta/models/gemini-2.5-pro:generateContent") {
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "gemini-answer" }] } }] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockGw.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockGw.close(() => resolve())));
    const gwUrl = `http://127.0.0.1:${(mockGw.address() as { port: number }).port}`;

    const makeCtx = (modelId: string) =>
      ({
        db: { thread: () => ({ threadId: "t1", modelId }) },
        engine: { items: () => [{ type: "user", text: "上下文消息" }] },
        control: { ownGatewayUrl: gwUrl },
      }) as unknown as Parameters<typeof answerBtw>[0];

    expect(await answerBtw(makeCtx("lenny/gpt-6-pro"), "t1", { question: "问 responses" })).toEqual({ answer: "responses-answer" });
    expect(await answerBtw(makeCtx("lenny/claude-opus-4-6"), "t1", { question: "问 claude" })).toEqual({ answer: "anthropic-answer" });
    expect(await answerBtw(makeCtx("lenny/gemini-2.5-pro"), "t1", { question: "问 gemini" })).toEqual({ answer: "gemini-answer" });
    expect(received.map((r) => r.url)).toEqual([
      "/v1/responses",
      "/v1/messages",
      "/v1beta/models/gemini-2.5-pro:generateContent",
    ]);
    expect(received[1].headers["anthropic-version"]).toBe("2023-06-01");

    // Upstream 429 error surfaces real status/code/reason redacted (not generic 502!)
    const leaked = "sk-proj-btwUpstreamSecret0123456789abcdefghijk";
    forceError = {
      status: 429,
      body: { error: { code: "rate_limit_exceeded", message: `quota hit for ${leaked}` } },
    };
    const failed = await answerBtw(makeCtx("lenny/gpt-6-pro"), "t1", { question: "触发429" });
    expect(failed).toBeInstanceOf(OperationFailure);
    const err = (failed as OperationFailure).error as Error & { status?: number };
    expect(err.status).toBe(429);
    expect(err.message).toContain("HTTP 429");
    expect(err.message).toContain("rate_limit_exceeded");
    expect(err.message).toContain("quota hit");
    expect(err.message).not.toContain(leaked);
    expect(err.message).toContain("[REDACTED]");
  });

  it("Fault Patch #3: PluginHost applies exponential crash backoff capped at maxCooldownMs and resets after a successful call", async () => {
    const root = makeTempDir("syn-v036-backoff-");
    const pluginDir = path.join(root, "plugins", "opencode-factory-pools");
    fs.mkdirSync(pluginDir, { recursive: true });
    // models() succeeds; usage() exits with code 42 to simulate a worker crash
    fs.writeFileSync(
      path.join(pluginDir, "index.mjs"),
      `export default async function CrashPlugin() {
        return {
          provider: { async models() { return { pid: process.pid }; } },
          auth: { async usage() { process.exit(42); } },
        };
      }`,
    );
    const workerUrl = new URL("../src/account-gateway/pluginWorker.ts", import.meta.url).href;
    const workerEntry = path.join(root, "worker-entry.mjs");
    fs.writeFileSync(workerEntry, `import { runPluginWorker } from ${JSON.stringify(workerUrl)}; await runPluginWorker();`);

    const baseCooldown = 80;
    const host = new PluginHost(root, { cooldownMs: baseCooldown, workerEntry } as HostOptions);
    cleanups.push(() => host.close());

    const cooldownDurations: number[] = [];
    for (let i = 0; i < 3; i++) {
      await expect(host.usage("factory")).rejects.toThrow();
      const status = host.getPluginStatuses().find((s) => s.source === "factory")!;
      expect(status.cooldownUntil).not.toBeNull();
      const delay = status.cooldownUntil! - Date.now();
      cooldownDurations.push(delay);
      // Wait for cooldown to expire before triggering next crash
      await new Promise((r) => setTimeout(r, Math.max(0, status.cooldownUntil! - Date.now()) + 15));
    }

    // Consecutive crashes grow exponentially: ~80ms -> ~160ms -> ~320ms
    expect(cooldownDurations[0]).toBeGreaterThanOrEqual(40);
    expect(cooldownDurations[0]).toBeLessThanOrEqual(120);
    expect(cooldownDurations[1]).toBeGreaterThan(cooldownDurations[0] + 40);
    expect(cooldownDurations[2]).toBeGreaterThan(cooldownDurations[1] + 80);

    // A successful call resets consecutiveCrashCount back to 0!
    await expect(host.models("factory")).resolves.toMatchObject({ pid: expect.any(Number) });
    await expect(host.usage("factory")).rejects.toThrow();
    const afterResetStatus = host.getPluginStatuses().find((s) => s.source === "factory")!;
    const resetDelay = afterResetStatus.cooldownUntil! - Date.now();
    expect(resetDelay).toBeGreaterThanOrEqual(40);
    expect(resetDelay).toBeLessThanOrEqual(120);

    // Verify 60s upper cap using default cooldownMs (5000ms * 2^4 = 80000ms -> capped at 60000ms)
    // and reset after >60s healthy worker uptime
    const capHost = new PluginHost(root, { workerEntry });
    cleanups.push(() => capHost.close());
    const internals = capHost as unknown as {
      recordCrashCooldownMs: (s: "factory") => number;
      workerStartedAt: Map<string, number>;
    };
    const calc = internals.recordCrashCooldownMs.bind(capHost);
    expect([calc("factory"), calc("factory"), calc("factory"), calc("factory"), calc("factory"), calc("factory")]).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    internals.workerStartedAt.set("factory", Date.now() - 61_000);
    expect(calc("factory")).toBe(5_000);
  });

  it("Fault Patch #4: OwnGatewayBackend.ensureRunning() clarifies OS-managed probe-only semantics when unreachable", async () => {
    // Allocate a guaranteed-closed loopback port
    const probeServer = http.createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const unusedPort = (probeServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const backend = new OwnGatewayBackend(`http://127.0.0.1:${unusedPort}`, `http://127.0.0.1:${unusedPort}`);
    const status = await backend.ensureRunning();
    expect(status.running).toBe(false);
    expect(status.detail).toBe("自有账号网关服务未运行（由系统服务托管，内核不自动拉起），请检查 syn-account-gateway 状态");
  });
});
