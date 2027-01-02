import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import { forwardApiKeyChatCompletionWithStore } from "../src/account-gateway/apiKeyProviderProxy";
import { clearReasoningFingerprintCacheForTests, clearSession, hasReasoningFingerprint, reasoningSessionKey, rememberUpstreamReasoning } from "../src/account-gateway/reasoningFingerprintCache";
import { startGateway } from "../src/account-gateway/server";
import {
  acquireWelfareConcurrency, clearWelfarePoolRuntimeStateForTests, getApiKeyCooldownUntilMs, getWelfarePoolRuntimeSummary,
  isProviderMarkedResponsesUnsupported, isWelfareModelUnsupported, recordApiKeyCandidateFailure, recordApiKeyCandidateSuccess,
  refreshWelfarePoolHealth, resolveApiKeyExecutionPlan, welfareConsecutiveFailures,
} from "../src/account-gateway/welfareLaborPool";
import { startLennySessionProxy } from "../src/kernel/agent/lennySessionProxy";
import { createPureLaborWorkspace } from "../src/kernel/agent/pureLaborWorkspace";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { isPublicSafeIdentifier } from "../src/shared/protocol";
import { checkSecretsForOpenAIResponses } from "../src/shared/redaction";
import type { ApiKeyProviderPublic } from "../src/shared/contracts/apiKeyProviders";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockUpstream(handler: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void | Promise<void>) {
  const requests: Array<{ url: string; method: string; headers: http.IncomingHttpHeaders; raw: string }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    requests.push({ url: req.url ?? "/", method: req.method ?? "GET", headers: req.headers, raw });
    await handler(req, res, raw);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  onTestFinished(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

beforeEach(() => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  clearWelfarePoolRuntimeStateForTests();
  clearReasoningFingerprintCacheForTests();
  clearProtectedKeyCacheForTests();
});

afterEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearReasoningFingerprintCacheForTests();
  clearProtectedKeyCacheForTests();
  vi.unstubAllEnvs();
});

describe("B1 & B6: session-only reasoning exemption, known-secret hitPath, clearSession & relay callId", () => {
  const fakeCiphertext = "gAAAAAB_eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sk-proj-CipherPayload1234567890abcdef";
  const realSecret = "sk-proj-RealSecretCredential9876543210abcdef";
  const knownAcctSecret = "known-vault-secret-token-xyz98765";

  it("requires non-empty sessionId (never threadId/turnId/runId), clears per session, and returns structured hitPath for known secrets", () => {
    const dir = makeTempDir("syn-w1-2-redact-");
    expect(reasoningSessionKey(dir, { "x-syn-thread-id": "th-1", "x-syn-turn-id": "turn-1", "x-syn-run-id": "run-1" })).toBeUndefined();
    const sessA = reasoningSessionKey(dir, { "x-syn-session-id": "pl-sess-A", "x-lenny-session": "legacy-ignored", "x-syn-thread-id": "th-same" });
    const sessRebuilt = reasoningSessionKey(dir, { "x-syn-session-id": "pl-sess-B", "x-syn-thread-id": "th-same" });
    expect(sessA).toBeTruthy();
    expect(sessRebuilt).not.toBe(sessA);

    rememberUpstreamReasoning(sessA, { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", encrypted_content: fakeCiphertext } });
    expect(hasReasoningFingerprint(sessA, fakeCiphertext)).toBe(true);
    expect(hasReasoningFingerprint(sessRebuilt, fakeCiphertext)).toBe(false);

    const check = (body: unknown, sess: string | undefined, raw = JSON.stringify(body)) =>
      checkSecretsForOpenAIResponses(body, raw, {
        protocol: "openai-responses",
        isVerifiedReasoningCiphertext: (v) => hasReasoningFingerprint(sess, v),
        maskKnownSecrets: (s) => s.split(knownAcctSecret).join("[REDACTED]"),
      });

    const okBody = {
      model: "gpt-6",
      input: [
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "ok" }], encrypted_content: fakeCiphertext },
        { role: "user", content: "continue" },
      ],
    };
    expect(check(okBody, sessA)).toEqual({ ok: true, matches: [] });

    const negCases: Array<{ name: string; body: unknown; sess?: string | undefined; raw?: string; expectedPath: string }> = [
      { name: "body text", body: { input: [{ role: "user", content: realSecret }] }, expectedPath: "input[0].content" },
      { name: "reasoning summary", body: { input: [{ type: "reasoning", summary: [{ type: "summary_text", text: realSecret }], encrypted_content: fakeCiphertext }] }, expectedPath: "input[0].summary[0].text" },
      { name: "tool args", body: { input: [{ type: "function_call", name: "run", arguments: JSON.stringify({ key: realSecret }) }] }, expectedPath: "input[0].arguments" },
      { name: "tool output", body: { input: [{ type: "function_call_output", call_id: "c1", output: realSecret }] }, expectedPath: "input[0].output" },
      { name: "foreign field", body: { meta: { encrypted_content: fakeCiphertext }, input: [{ type: "message", encrypted_content: fakeCiphertext }] }, expectedPath: "meta.encrypted_content" },
      { name: "same thread rebuilt session", body: okBody, sess: sessRebuilt, expectedPath: "input[0].encrypted_content" },
      { name: "missing sessionId", body: okBody, sess: undefined, expectedPath: "input[0].encrypted_content" },
      { name: "forged ciphertext", body: { input: [{ type: "reasoning", encrypted_content: realSecret }] }, expectedPath: "input[0].encrypted_content" },
      { name: "known secret structured", body: { input: [{ type: "reasoning", encrypted_content: fakeCiphertext }, { role: "user", content: knownAcctSecret }] }, expectedPath: "input[1].content" },
      { name: "known secret unstructured fallback", body: null, raw: `raw:${knownAcctSecret}`, expectedPath: "known_account_secret" },
    ];
    for (const nc of negCases) {
      const res = check(nc.body, "sess" in nc ? nc.sess : sessA, nc.raw);
      expect(res.ok, nc.name).toBe(false);
      expect(res.hitCategory, nc.name).toBeTruthy();
      expect(res.hitPath, nc.name).toBe(nc.expectedPath);
      const serialized = JSON.stringify(res);
      expect(serialized, nc.name).not.toContain(realSecret);
      expect(serialized, nc.name).not.toContain(knownAcctSecret);
      expect(serialized, nc.name).not.toContain(fakeCiphertext);
    }
    clearSession("pl-sess-A");
    expect(hasReasoningFingerprint(sessA, fakeCiphertext)).toBe(false);
  });

  it("startLennySessionProxy forwards controlled X-Syn-Session-Id and generates compliant callId on callSeq > 1 (no -r2)", async () => {
    const upstream = await startMockUpstream((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    const baseCallId = "call-11111111-2222-4333-8444-555555555555";
    const proxy = await startLennySessionProxy(upstream.baseUrl, {
      sessionId: "pl-token-1", threadId: "th-relay", getActiveTrace: () => ({ turnId: "turn-1", callId: baseCallId }),
    });
    onTestFinished(() => proxy.close());
    await fetch(`${proxy.origin}/v1/responses`, { method: "POST", headers: { "x-syn-session-id": "spoofed" }, body: "{}" });
    await fetch(`${proxy.origin}/v1/responses`, { method: "POST", body: "{}" });
    expect(upstream.requests).toHaveLength(2);
    expect(upstream.requests[0].headers["x-syn-session-id"]).toBe("pl-token-1");
    expect(upstream.requests[0].headers["x-syn-call-id"]).toBe(baseCallId);
    const secondCallId = String(upstream.requests[1].headers["x-syn-call-id"] ?? "");
    expect(secondCallId).not.toContain("-r2");
    expect(secondCallId).toMatch(/^call-/);
    expect(isPublicSafeIdentifier(secondCallId)).toBe(true);
  });
});

describe("B2 & B3: pre-delivery failover, substantive tool events (3x3), client cancel during 503 body & dual-signal race", () => {
  const sseEvent = (ev: string, data: unknown) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;

  async function setupPoolGateway(upstreams: Array<{ id: string; baseUrl: string; models?: string[] }>) {
    const dataDir = makeTempDir("syn-w1-2-proxy-");
    const stateDir = path.join(dataDir, "account-gateway");
    for (const [i, u] of upstreams.entries()) {
      upsertApiKeyProvider(dataDir, {
        providerId: u.id, displayName: `Station ${i + 1}`, baseUrl: u.baseUrl, group: "pure_labor",
        autoRotate: true, models: (u.models ?? ["gpt-6-astra"]).map((id) => ({ id, enabled: true })),
      });
    }
    const gw = await startGateway({ dataDir, stateDir, configHome: dataDir, lennyHome: dataDir, port: 0, mcpPort: 0, refreshMs: 0, onLog() {} });
    onTestFinished(() => gw.close());
    return { dataDir, stateDir, url: `http://127.0.0.1:${gw.port}` };
  }

  it("fails over cleanly before substantive output and preserves same-session reasoning roundtrip", async () => {
    const cipher = "enc_eyJhbGciOiJIUzI1NiJ9.eyJ4IjoxfQ.sk-proj-OpaqueUpstreamReasoning9999999999";
    const s1 = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req_fail_station1" });
      res.write(": keepalive\n\n");
      res.write(sseEvent("response.created", { type: "response.created", response: { id: "resp_fail_1", status: "in_progress" } }));
      res.end(sseEvent("response.failed", { type: "response.failed", response: { id: "resp_fail_1", error: { code: "rate_limit_exceeded", message: "并发已满" } } }));
    });
    const s2 = await startMockUpstream((_req, res, raw) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseEvent("response.output_item.done", { type: "response.output_item.done", item: { type: "reasoning", encrypted_content: cipher } }));
      res.write(sseEvent("response.output_text.delta", { type: "response.output_text.delta", delta: raw.includes(cipher) ? "ROUNDTRIP_OK" : "WINNER_OK" }));
      res.end(sseEvent("response.completed", { type: "response.completed", response: { id: "resp_win_2", status: "completed", usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } }));
    });
    const gw = await setupPoolGateway([{ id: "st-1", baseUrl: s1.baseUrl }, { id: "st-2", baseUrl: s2.baseUrl }]);
    const headers = { "content-type": "application/json", "x-syn-session-id": "sess-e2e-1", "x-syn-thread-id": "th-e2e-1" };
    const r1 = await fetch(`${gw.url}/v1/responses`, { method: "POST", headers, body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: "hello", stream: true }) });
    expect(r1.status).toBe(200);
    const t1 = await r1.text();
    expect(t1).toContain("WINNER_OK");
    expect(t1).not.toContain("resp_fail_1");

    const r2 = await fetch(`${gw.url}/v1/responses`, {
      method: "POST", headers,
      body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: [{ type: "reasoning", encrypted_content: cipher }, { role: "user", content: "next" }], stream: true }),
    });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("ROUNDTRIP_OK");
    const rNoSess = await fetch(`${gw.url}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-syn-thread-id": "th-e2e-1" },
      body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: [{ type: "reasoning", encrypted_content: cipher }], stream: true }),
    });
    expect(rNoSess.status).toBe(403);
  });

  it("B2: never retries station 2 across tool/call events x (single packet, same packet w/ error, split chunks) + overflow", async () => {
    const toolFrames = [
      { name: "custom_tool_call_input.delta", frame: sseEvent("response.custom_tool_call_input.delta", { type: "response.custom_tool_call_input.delta", delta: "{\"cmd\":\"ls\"}" }) },
      { name: "web_search_call.searching", frame: sseEvent("response.web_search_call.searching", { type: "response.web_search_call.searching", item_id: "ws_1" }) },
      { name: "mcp_call.in_progress", frame: sseEvent("response.mcp_call.in_progress", { type: "response.mcp_call.in_progress", item_id: "mcp_1" }) },
      { name: "output_item.added(apply_patch_call)", frame: sseEvent("response.output_item.added", { type: "response.output_item.added", item: { type: "apply_patch_call", id: "ap_1" } }) },
    ];
    const errFrame = sseEvent("response.failed", { type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "busy" } } });
    let activeFrame = toolFrames[0].frame;
    let activePath: "single" | "same_packet_err" | "split_chunk" | "overflow" = "single";
    let s1Count = 0, s2Count = 0;

    const s1 = await startMockUpstream(async (_req, res) => {
      s1Count++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (activePath === "single") res.end(activeFrame);
      else if (activePath === "same_packet_err") res.end(activeFrame + errFrame);
      else if (activePath === "split_chunk") {
        const mid = Math.floor(activeFrame.length / 2);
        res.write(activeFrame.slice(0, mid));
        await new Promise((r) => setTimeout(r, 10));
        res.write(activeFrame.slice(mid));
        await new Promise((r) => setTimeout(r, 10));
        res.end(errFrame);
      } else {
        const pad = `: ${"x".repeat(4096)}\n\n`;
        for (let i = 0; i < 70; i++) res.write(pad);
        res.end();
      }
    });
    const s2 = await startMockUpstream((_req, res) => {
      s2Count++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseEvent("response.completed", { type: "response.completed", response: { id: "resp_s2", status: "completed" } }));
    });
    const gw = await setupPoolGateway([{ id: "s1", baseUrl: s1.baseUrl }, { id: "s2", baseUrl: s2.baseUrl }]);

    for (const tf of toolFrames) {
      for (const mode of ["single", "same_packet_err", "split_chunk"] as const) {
        clearWelfarePoolRuntimeStateForTests();
        activeFrame = tf.frame; activePath = mode; s1Count = 0; s2Count = 0;
        const resp = await fetch(`${gw.url}/v1/responses`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: `${tf.name}-${mode}`, stream: true }),
        });
        await resp.text();
        expect(s1Count, `${tf.name}/${mode}`).toBe(1);
        expect(s2Count, `${tf.name}/${mode}`).toBe(0);
      }
    }
    clearWelfarePoolRuntimeStateForTests();
    activePath = "overflow"; s1Count = 0; s2Count = 0;
    await (await fetch(`${gw.url}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: "overflow", stream: true }),
    })).text();
    expect(s1Count).toBe(1);
    expect(s2Count).toBe(0);
  });

  it("B3: client cancel while reading 503 error body and dual-signal abort race both attribute 499 with 0 penalty & 0 failover", async () => {
    const dir = makeTempDir("syn-w1-2-b3-");
    const makeProv = (id: string): ApiKeyProviderPublic => ({
      providerId: id, displayName: id, baseUrl: "http://127.0.0.1:1/v1", enabled: true, hasApiKey: false,
      group: "pure_labor", autoRotate: true, models: [{ id: "gpt-6-astra", enabled: true }],
      createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z",
    });
    const p1 = makeProv("st-errbody"), p2 = makeProv("st-backup");
    const store = { getProvider: (_d: string, id: string) => (id === p1.providerId ? p1 : p2), listProviders: () => [p1, p2], getSecret: () => undefined, recordFetchState: () => p1 };

    let fetchCalls = 0;
    const logs1: Array<Record<string, unknown>> = [];
    const req1 = new http.IncomingMessage(null as never);
    await forwardApiKeyChatCompletionWithStore(store, {
      dataDir: dir, requestedModel: "apikey/pure-labor/gpt-6-astra", parsedModel: { providerId: "pure-labor", modelId: "gpt-6-astra" },
      body: { input: "b3-503", stream: true }, req: req1, res: new http.ServerResponse(req1), sendJson: () => {}, callId: "call-b3-503", firstChunkMs: 5_000,
      fetchImpl: async () => {
        fetchCalls++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode("{\"error\":")); setTimeout(() => req1.emit("aborted"), 15); },
        });
        return new Response(stream, { status: 503, headers: { "content-type": "application/json" } });
      },
      logUsage: (rec) => logs1.push(rec),
    });
    expect(fetchCalls).toBe(1);
    expect(logs1[0]).toMatchObject({ status: 499, errorCode: "client_aborted" });
    expect(getApiKeyCooldownUntilMs(dir, "st-errbody", "keyless")).toBeNull();
    expect(welfareConsecutiveFailures(dir, "st-errbody", "keyless")).toBe(0);

    let raceCalls = 0;
    const logs2: Array<Record<string, unknown>> = [];
    const req2 = new http.IncomingMessage(null as never);
    await forwardApiKeyChatCompletionWithStore(store, {
      dataDir: dir, requestedModel: "apikey/pure-labor/gpt-6-astra", parsedModel: { providerId: "pure-labor", modelId: "gpt-6-astra" },
      body: { input: "b3-race", stream: true }, req: req2, res: new http.ServerResponse(req2), sendJson: () => {}, callId: "call-b3-race", firstChunkMs: 15,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        raceCalls++;
        init?.signal?.addEventListener("abort", () => { req2.emit("aborted"); reject(new Error("aborted")); });
      }),
      logUsage: (rec) => logs2.push(rec),
    });
    expect(raceCalls).toBe(1);
    expect(logs2[0]).toMatchObject({ status: 499, errorCode: "client_aborted" });
    expect(getApiKeyCooldownUntilMs(dir, "st-errbody", "keyless")).toBeNull();
    expect(welfareConsecutiveFailures(dir, "st-errbody", "keyless")).toBe(0);
  });

  it("B4-stream: classifies SSE model_not_found (model-only unsupported, no cooldown) and invalid_request_error (no penalty, no failover)", async () => {
    let mode: "model_not_found" | "invalid_request" = "model_not_found";
    let s2Calls = 0;
    const s1 = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "model_not_found") {
        res.end(sseEvent("response.failed", { type: "response.failed", response: { error: { type: "invalid_request_error", code: "model_not_found", message: "The model gpt-6-astra does not exist" } } }));
      } else {
        res.end(sseEvent("error", { type: "error", error: { status: 400, type: "invalid_request_error", code: "invalid_request_error", message: "Unsupported parameter: bad_opt" } }));
      }
    });
    const s2 = await startMockUpstream((_req, res) => {
      s2Calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseEvent("response.output_text.delta", { type: "response.output_text.delta", delta: "S2_OK" }));
      res.end(sseEvent("response.completed", { type: "response.completed", response: { id: "resp_s2", status: "completed" } }));
    });
    const gw = await setupPoolGateway([
      { id: "st-a", baseUrl: s1.baseUrl, models: ["gpt-6-astra", "gpt-6-sol"] },
      { id: "st-b", baseUrl: s2.baseUrl, models: ["gpt-6-astra", "gpt-6-sol"] },
    ]);

    mode = "model_not_found"; s2Calls = 0;
    const rModel = await fetch(`${gw.url}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: "hi", stream: true }),
    });
    expect(rModel.status).toBe(200);
    expect(await rModel.text()).toContain("S2_OK");
    expect(s2Calls).toBe(1);
    expect(isWelfareModelUnsupported(gw.dataDir, "st-a", "openai-responses", "gpt-6-astra", Date.now())).toBe(true);
    expect(isWelfareModelUnsupported(gw.dataDir, "st-a", "openai-responses", "gpt-6-sol", Date.now())).toBe(false);
    expect(getApiKeyCooldownUntilMs(gw.dataDir, "st-a", "keyless")).toBeNull();
    expect(welfareConsecutiveFailures(gw.dataDir, "st-a", "keyless")).toBe(0);

    clearWelfarePoolRuntimeStateForTests();
    mode = "invalid_request"; s2Calls = 0;
    const rBad = await fetch(`${gw.url}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "apikey/pure-labor/gpt-6-astra", input: "bad", stream: true }),
    });
    expect(await rBad.text()).toContain("invalid_request_error");
    expect(s2Calls).toBe(0);
    expect(getApiKeyCooldownUntilMs(gw.dataDir, "st-a", "keyless")).toBeNull();
    expect(welfareConsecutiveFailures(gw.dataDir, "st-a", "keyless")).toBe(0);
  });
});

describe("B4-probe: /models 200 preserves consecutiveFailures, backoff escalates 30s->60s, congestion/isolation/never-paid", () => {
  const makeProvider = (id: string, overrides: Partial<ApiKeyProviderPublic> = {}): ApiKeyProviderPublic => ({
    providerId: id, displayName: id, baseUrl: `https://${id}.example.test/v1`, enabled: true, hasApiKey: true,
    group: "pure_labor", autoRotate: true, urgencyTier: "long_term", models: [{ id: "gpt-6-astra", enabled: true }],
    createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z", ...overrides,
  });

  it("fail(30s) -> expired /models probe 200 -> fail again => consecutiveFailures=2 & 60s cooldown; only recordSuccess resets to 0", async () => {
    const dir = makeTempDir("syn-w1-2-pool-");
    const t0 = 1_700_000_000_000;
    const pAlpha = makeProvider("alpha", { keys: [{ id: "k1", keyHint: "sk-***a1", enabled: true }, { id: "k2", keyHint: "sk-***a2", enabled: true }] });
    const pBeta = makeProvider("beta", { keys: [{ id: "k1", keyHint: "sk-***b1", enabled: true }] });
    const pPaid = makeProvider("paid-pro", { group: "standard", allowPaid: true, autoRotate: true });
    const secrets = {
      alpha: [{ id: "k1", apiKey: "sk-test-a10000000000000000000" }, { id: "k2", apiKey: "sk-test-a20000000000000000000" }],
      beta: [{ id: "k1", apiKey: "sk-test-b10000000000000000000" }],
      "paid-pro": [{ id: "k1", apiKey: "sk-test-p10000000000000000000" }],
    };

    recordApiKeyCandidateFailure({ dataDir: dir, providerId: "beta", baseUrl: pBeta.baseUrl, keyId: "k1", protocol: "openai-responses", status: 503, nowMs: t0 });
    expect(welfareConsecutiveFailures(dir, "beta", "k1")).toBe(1);
    expect(getApiKeyCooldownUntilMs(dir, "beta", "k1", t0)).toBe(t0 + 30_000);

    let probeCalls = 0;
    const ac = new AbortController();
    await Promise.all([
      refreshWelfarePoolHealth({ dataDir: dir, providers: [pBeta], poolEmpty: false, signal: ac.signal, nowMs: t0 + 31_000, probe: async () => { probeCalls++; return 200; } }),
      refreshWelfarePoolHealth({ dataDir: dir, providers: [pBeta], poolEmpty: false, signal: ac.signal, nowMs: t0 + 31_000, probe: async () => { probeCalls++; return 200; } }),
    ]);
    expect(probeCalls).toBe(1);
    expect(getApiKeyCooldownUntilMs(dir, "beta", "k1", t0 + 31_000)).toBeNull();
    expect(welfareConsecutiveFailures(dir, "beta", "k1")).toBe(1);

    recordApiKeyCandidateFailure({ dataDir: dir, providerId: "beta", baseUrl: pBeta.baseUrl, keyId: "k1", protocol: "openai-responses", status: 503, nowMs: t0 + 32_000 });
    expect(welfareConsecutiveFailures(dir, "beta", "k1")).toBe(2);
    expect(getApiKeyCooldownUntilMs(dir, "beta", "k1", t0 + 32_000)).toBe(t0 + 32_000 + 60_000);

    recordApiKeyCandidateSuccess({ dataDir: dir, providerId: "beta", keyId: "k1" });
    expect(welfareConsecutiveFailures(dir, "beta", "k1")).toBe(0);

    const relAlpha = acquireWelfareConcurrency(dir, "alpha");
    const planDiverted = resolveApiKeyExecutionPlan({
      dataDir: dir, parsedModel: { providerId: "pure-labor", modelId: "gpt-6-astra" },
      protocol: "openai-responses", providers: [pAlpha, pBeta, pPaid], secretEntriesByProvider: secrets, nowMs: t0 + 33_000,
    });
    expect(planDiverted.ok && planDiverted.candidates[0]?.provider.providerId).toBe("beta");
    expect(planDiverted.ok && planDiverted.candidates.some((c) => c.provider.providerId === "paid-pro")).toBe(false);
    relAlpha();

    recordApiKeyCandidateFailure({ dataDir: dir, providerId: "alpha", baseUrl: pAlpha.baseUrl, keyId: "k1", protocol: "openai-responses", status: 401, nowMs: t0 });
    recordApiKeyCandidateFailure({ dataDir: dir, providerId: "beta", baseUrl: pBeta.baseUrl, keyId: "k1", protocol: "openai-responses", status: 405, nowMs: t0 });
    expect(getApiKeyCooldownUntilMs(dir, "alpha", "k1", t0)).toBe(t0 + 5 * 60_000);
    expect(isProviderMarkedResponsesUnsupported(dir, "beta", pBeta.baseUrl, t0)).toBe(true);
    expect(getWelfarePoolRuntimeSummary(dir, t0).sites.length).toBeGreaterThanOrEqual(2);
  });
});

describe("B7: docs/harness/evidence exclusion, binary/conflict preservation & rev-parse diagnostics", () => {
  it("excludes docs/harness/evidence across export/review/apply, preserves host conflict, and keeps redacted rev-parse diagnostics", async () => {
    const root = makeTempDir("syn-w1-2-ws-");
    const repo = path.join(root, "repo");
    const runtime = path.join(root, "runtime");
    fs.mkdirSync(path.join(repo, "docs", "harness", "evidence"), { recursive: true });
    const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01]);
    fs.writeFileSync(path.join(repo, "logo.bin"), binBytes);
    fs.writeFileSync(path.join(repo, "main.txt"), "line1\nline2\n");
    fs.writeFileSync(path.join(repo, "docs", "harness", "evidence", "big-video.bin"), Buffer.alloc(4 * 1024 * 1024, 0xab));
    const runGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    runGit(repo, "init", "--quiet");
    runGit(repo, "add", "--all");
    runGit(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "init");

    const ws = await createPureLaborWorkspace(repo, runtime);
    onTestFinished(ws.close);
    expect(fs.readFileSync(path.join(ws.dir, "logo.bin")).equals(binBytes)).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, "docs", "harness", "evidence"))).toBe(false);
    expect(ws.reference.excludedPrefixes).toContain("docs/harness/evidence");

    fs.writeFileSync(path.join(ws.dir, "main.txt"), "worker-edit\nline2\n");
    const rev = await ws.review();
    expect(rev.patch).toContain("worker-edit");
    fs.writeFileSync(path.join(repo, "main.txt"), "host-conflict\nline2\n");
    let conflictMsg = "";
    try { await ws.apply(rev.id); } catch (e) { conflictMsg = e instanceof Error ? e.message : String(e); }
    expect(conflictMsg).toContain("apply-check");
    expect(conflictMsg).toMatch(/exit=\d+/);
    expect(fs.readFileSync(path.join(repo, "main.txt"), "utf8")).toBe("host-conflict\nline2\n");

    const nonGit = path.join(root, "non-git");
    fs.mkdirSync(nonGit, { recursive: true });
    await expect(createPureLaborWorkspace(nonGit, runtime)).rejects.toThrow(/Git 诊断：.*rev-parse.*exit=128/);

    const emptyGit = path.join(root, "empty-git");
    fs.mkdirSync(emptyGit, { recursive: true });
    runGit(emptyGit, "init", "--quiet");
    await expect(createPureLaborWorkspace(emptyGit, runtime)).rejects.toThrow(/Git 诊断：.*rev-parse.*exit=128/);
  });
});
