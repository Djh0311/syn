import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import {
  getApiKeyProvider,
  getApiKeyProviderSecret,
  getApiKeyProviderSecretEntries,
  listApiKeyProviders,
  listEnabledApiKeyCatalogModels,
  upsertApiKeyProvider,
} from "../src/account-gateway/apiKeyProviders";
import { startGateway, type Options } from "../src/account-gateway/server";
import { clearWelfarePoolRuntimeStateForTests } from "../src/account-gateway/welfareLaborPool";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import type { CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import {
  CREDENTIAL_SYNC_PATH,
  syncCredentialsWithPeers,
} from "../src/kernel/credentialSync";
import { registerApiKeyProviderCapabilities } from "../src/kernel/gateway/apiKeyProviderCapabilities";
import {
  assertEntryModelEnabled,
  inspectEntryModelEnablement,
} from "../src/kernel/gateway/modelEnablementGuard";
import { startKernel } from "../src/kernel/server";
import {
  isPureLaborModelDescriptor,
  resolveFamilyPureLaborMeta,
} from "../src/renderer/widgets/ChatCore/ModelPickerLennyToggles";
import { groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/ModelPicker";
import type { AcpEntryDescriptor } from "../src/shared/protocol";

function makeGatewayFixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-wave05-gw-"));
  const stateDir = join(dataDir, "account-gateway");
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
  return {
    paths,
    async start(options: Partial<Options> = {}) {
      const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, refreshMs: 0, onLog() {}, ...options });
      return { ...gw, url: `http://127.0.0.1:${gw.port}` };
    },
  };
}

interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | string | undefined;
}

async function startStubHttpUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    captured: CapturedUpstreamRequest,
  ) => void | Promise<void>,
) {
  const requests: CapturedUpstreamRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> | string | undefined;
    if (raw) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = raw;
      }
    }
    const captured: CapturedUpstreamRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    requests.push(captured);
    await handler(req, res, captured);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function readUsageLines(stateDir: string): Array<Record<string, unknown>> {
  const usageFile = join(stateDir, "usage.jsonl");
  if (!fs.existsSync(usageFile)) return [];
  return fs
    .readFileSync(usageFile, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
});

afterEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
  vi.unstubAllEnvs();
});

describe("Wave 0.5: Pure API Key /v1/responses passthrough, welfare labor pool, blind verification & sensitive guards", () => {
  it("1. /v1/responses verbatim passthrough, codex_cli_rs header normalization, single-site 404/405 passthrough & pool auto-skip", async () => {
    const f = makeGatewayFixture();

    // Station A: legacy One-API that returns 404 on /v1/responses
    const legacyUpstream = await startStubHttpUpstream((_req, res, captured) => {
      if (captured.url === "/v1/responses") {
        res
          .writeHead(404, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Invalid URL (POST /v1/responses)", code: "unsupported_endpoint" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [] }));
    });
    onTestFinished(() => legacyUpstream.close());

    // Station B: Codex Responses relay validating originator === codex_cli_rs & custom actor header
    const responsesRelay = await startStubHttpUpstream((_req, res, captured) => {
      if (captured.url === "/v1/responses" && captured.method === "POST") {
        if (captured.headers.originator !== "codex_cli_rs") {
          res.writeHead(403, { "content-type": "application/json" }).end(
            JSON.stringify({ error: { message: "Forbidden originator: codex_exec blocked" } }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            delta: "Hello from responses wire!",
          })}\n\n`,
        );
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_test_01",
              status: "completed",
              usage: { input_tokens: 18, output_tokens: 9, total_tokens: 27 },
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(404).end("not found");
    });
    onTestFinished(() => responsesRelay.close());

    // Direct standard legacy channel (no pool failover) -> must surface raw 404 from upstream
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "legacy-direct",
      displayName: "Legacy Direct Station",
      baseUrl: legacyUpstream.baseUrl,
      apiKey: "sk-test-fake-0101",
      group: "standard",
      allowPaid: true,
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Pure-labor pool: 24h_trial station A (returns 404 on /responses, has 2 keys!) + daily_bucket station B (supports /responses)
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-no-resp",
      displayName: "Welfare Legacy 404",
      baseUrl: legacyUpstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "24h_trial",
      apiKeys: [
        { id: "k1", apiKey: "sk-test-fake-0201", enabled: true },
        { id: "k2", apiKey: "sk-test-fake-0202", enabled: true },
      ],
      models: [{ id: "gpt-5-codex", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-codex-rs",
      displayName: "Welfare Codex Relay",
      baseUrl: responsesRelay.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "daily_bucket",
      apiKey: "sk-test-fake-0301",
      defaultHeaders: { "x-openai-actor-authorization": "actor-fake-999" },
      models: [{ id: "gpt-5-codex", enabled: true }],
    });

    const gw = await f.start();
    try {
      // 1a) Single standard channel surfaces authentic upstream 404 status & error body
      const directRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          originator: "codex_exec",
          "user-agent": "codex_exec/0.177.4",
        },
        body: JSON.stringify({
          model: "lenny/apikey/legacy-direct/gpt-5",
          instructions: "Be concise",
          input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
        }),
      });
      expect(directRes.status).toBe(404);
      const directErrBody = await directRes.text();
      expect(directErrBody).toContain("Invalid URL (POST /v1/responses)");

      // 1b) Pool request: hits welfare-no-resp once -> gets 404 -> marks whole station responses_unsupported
      // (skipping k2 on welfare-no-resp!) -> advances to welfare-codex-rs with originator=codex_cli_rs & stream=true
      const poolRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          originator: "codex_exec",
          "user-agent": "codex_exec/0.177.4",
        },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/gpt-5-codex",
          instructions: "Keep native responses fields intact",
          reasoning: { effort: "high" },
          tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
          input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
        }),
      });
      expect(poolRes.status).toBe(200);
      const sseBody = await poolRes.text();
      expect(sseBody).toContain("Hello from responses wire!");
      expect(sseBody).toContain("response.completed");

      // Legacy upstream was hit once for direct + ONLY ONCE for welfare-no-resp (k2 skipped immediately!)
      expect(legacyUpstream.requests).toHaveLength(2);
      expect(responsesRelay.requests).toHaveLength(1);
      const relayReq = responsesRelay.requests[0];
      expect(relayReq.url).toBe("/v1/responses");
      expect(relayReq.headers.originator).toBe("codex_cli_rs");
      expect(relayReq.headers["user-agent"]).toBe("codex_cli_rs/0.177.4 (Syn-Gateway)");
      expect(relayReq.headers["x-openai-actor-authorization"]).toBe("actor-fake-999");
      expect(relayReq.headers.authorization).toBe("Bearer sk-test-fake-0301");
      expect(relayReq.body).toMatchObject({
        model: "gpt-5-codex",
        stream: true,
        instructions: "Keep native responses fields intact",
        reasoning: { effort: "high" },
        tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
      });

      // Subsequent pool call skips welfare-no-resp completely (0 new requests to legacyUpstream)
      const secondPoolRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "apikey/pure-labor/gpt-5-codex",
          input: [{ role: "user", content: [{ type: "input_text", text: "second" }] }],
        }),
      });
      expect(secondPoolRes.status).toBe(200);
      await secondPoolRes.text();
      expect(legacyUpstream.requests).toHaveLength(2);
      expect(responsesRelay.requests).toHaveLength(2);
    } finally {
      await gw.close();
    }
  });

  it("2. Per-chunk streamIdleMs timer reset prevents premature cutoff, while mid-stream stall/disconnect logs 504/502 instead of false HTTP 200", async () => {
    const f = makeGatewayFixture();

    const streamUpstream = await startStubHttpUpstream(async (_req, res, captured) => {
      const payload = (captured.body ?? {}) as Record<string, unknown>;
      const mode = String(payload.instructions ?? "steady");
      res.writeHead(200, { "content-type": "text/event-stream" });

      if (mode === "steady") {
        // 5 chunks spaced 65ms apart = ~325ms total (> streamIdleMs=140ms!), must NOT time out because each chunk resets idle timer
        for (let i = 1; i <= 5; i += 1) {
          await new Promise((r) => setTimeout(r, 65));
          res.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              delta: `part-${i} `,
            })}\n\n`,
          );
        }
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: { id: "resp_ok", status: "completed", usage: { input_tokens: 10, output_tokens: 15, total_tokens: 25 } },
          })}\n\n`,
        );
        return;
      }

      if (mode === "idle-stall") {
        // Emit first chunk (headers 200 sent!), then stall past streamIdleMs=140ms
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            delta: "partial before stall...",
          })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 320));
        if (!res.destroyed) res.end();
        return;
      }

      if (mode === "abrupt-drop") {
        // Emit first chunk (headers 200 sent!), then sever TCP socket without response.completed / [DONE]
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            delta: "truncated mid-sentence",
          })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 20));
        res.destroy();
      }
    });
    onTestFinished(() => streamUpstream.close());

    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "stream-station",
      displayName: "Stream Station",
      baseUrl: streamUpstream.baseUrl,
      allowPaid: true,
      apiKey: "sk-test-fake-0401",
      models: [{ id: "gpt-5", enabled: true }],
    });

    const gw = await f.start({ firstChunkMs: 250, streamIdleMs: 140 });
    try {
      // 2a) Steady token stream exceeding 2x streamIdleMs succeeds completely
      const steadyRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-syn-turn-id": "turn-steady-1" },
        body: JSON.stringify({
          model: "lenny/apikey/stream-station/gpt-5",
          instructions: "steady",
          input: "go",
        }),
      });
      expect(steadyRes.status).toBe(200);
      const steadyText = await steadyRes.text();
      expect(steadyText).toContain("part-5");

      // 2b) Mid-stream stall after 200 headers sent -> aborts stream and logs status=504, errorCode="stream_idle_timeout", complete=false
      const stallRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-syn-turn-id": "turn-stall-1" },
        body: JSON.stringify({
          model: "lenny/apikey/stream-station/gpt-5",
          instructions: "idle-stall",
          input: "go",
        }),
      });
      await stallRes.text().catch(() => "");

      // 2c) Mid-stream abrupt disconnect without terminal event -> logs status=502, errorCode="stream_aborted", complete=false
      const dropRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-syn-turn-id": "turn-drop-1" },
        body: JSON.stringify({
          model: "lenny/apikey/stream-station/gpt-5",
          instructions: "abrupt-drop",
          input: "go",
        }),
      });
      await dropRes.text().catch(() => "");

      // Wait for async usage log flush via /api/live-feed
      const steadyReceipt = await (await fetch(`${gw.url}/api/live-feed?turnId=turn-steady-1`)).json();
      expect(steadyReceipt).toMatchObject({ totalCalls: 1, succeededCalls: 1, failedCalls: 0 });

      const stallReceipt = await (await fetch(`${gw.url}/api/live-feed?turnId=turn-stall-1`)).json();
      expect(stallReceipt).toMatchObject({ totalCalls: 1, succeededCalls: 0, failedCalls: 1, allFailed: true });

      const dropReceipt = await (await fetch(`${gw.url}/api/live-feed?turnId=turn-drop-1`)).json();
      expect(dropReceipt).toMatchObject({ totalCalls: 1, succeededCalls: 0, failedCalls: 1, allFailed: true });

      const logs = readUsageLines(f.paths.stateDir);
      const steadyLog = logs.find((r) => r.turnId === "turn-steady-1")!;
      expect(steadyLog).toMatchObject({
        status: 200,
        complete: true,
        usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
      });

      const stallLog = logs.find((r) => r.turnId === "turn-stall-1")!;
      expect(stallLog).toMatchObject({
        status: 504,
        complete: false,
        errorCode: "stream_idle_timeout",
      });

      const dropLog = logs.find((r) => r.turnId === "turn-drop-1")!;
      expect(dropLog).toMatchObject({
        status: 502,
        complete: false,
        errorCode: "stream_aborted",
      });
    } finally {
      await gw.close();
    }
  });

  it("3. Urgency-ordered multi-key & cross-site pure_labor rotation, fake_free_super_balance skip, one-way paid fallback & zero reverse downgrade", async () => {
    const f = makeGatewayFixture();
    const attemptedAuthHeaders: string[] = [];
    let welfareAllFail = false;

    const welfareUpstream = await startStubHttpUpstream((_req, res, captured) => {
      const auth = String(captured.headers.authorization ?? "");
      attemptedAuthHeaders.push(auth);
      if (welfareAllFail || auth !== "Bearer sk-test-fake-longterm") {
        res
          .writeHead(429, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Rate limit exceeded", code: "rate_limit_exceeded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "served-by-long-term" })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed" } })}\n\n`);
    });
    onTestFinished(() => welfareUpstream.close());

    // Configure 4 welfare stations + 1 fake_free_super_balance station (out of order to prove urgency sorting!)
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-fake-super",
      displayName: "Fake Free Super Balance",
      baseUrl: welfareUpstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "24h_trial",
      skipReason: "fake_free_super_balance",
      apiKey: "sk-test-fake-superbal",
      models: [{ id: "gpt-5", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-longterm",
      displayName: "Long Term Barn",
      baseUrl: welfareUpstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "long_term",
      apiKey: "sk-test-fake-longterm",
      models: [{ id: "gpt-5", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-multi",
      displayName: "Multi-Key Welfare",
      baseUrl: welfareUpstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "7d_keepalive",
      apiKeys: [
        { id: "k7d", apiKey: "sk-test-fake-7dkeep", urgencyTier: "7d_keepalive", enabled: true },
        { id: "k24h", apiKey: "sk-test-fake-24htrial", urgencyTier: "24h_trial", enabled: true },
      ],
      models: [{ id: "gpt-5", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-daily",
      displayName: "Daily Bucket Station",
      baseUrl: welfareUpstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "daily_bucket",
      apiKey: "sk-test-fake-dailybkt",
      models: [{ id: "gpt-5", enabled: true }],
    });

    // Verify virtual pool model is exported in catalog with apiKeyGroup="pure_labor"
    const catalog = listEnabledApiKeyCatalogModels(f.paths.dataDir);
    const virtualModel = catalog.find((m) => m.modelId === "lenny/apikey/pure-labor/gpt-5");
    expect(virtualModel).toMatchObject({
      modelId: "lenny/apikey/pure-labor/gpt-5",
      apiKeyGroup: "pure_labor",
    });

    // Seed local paid subscription account (warp) for reverse isolation verification
    // [旧预期：factory 插件模拟付费订阅 → 新预期：Batch 3 摘除 factory 旧插件后改由 warp 验证反向隔离红线 → 依据：Delivery 4]
    const vault = new AccountVault(f.paths);
    vault.upsert(
      { provider: "warp", accountId: "paid-sub@example.com", on: true },
      { access: "paid-sub-access-tok", expires: Date.now() + 300_000 },
    );
    let paidPluginCalls = 0;
    let paidShouldFail = false;
    const paidPlugin = () => ({
      provider: {
        async models() {
          return {
            "gpt-5": {
              displayId: "gpt-5",
              modelId: "gpt-5",
              name: "GPT-5 Paid",
              protocol: "openai-responses",
            },
          };
        },
      },
      auth: {
        loader: async () => ({
          fetch: async () => {
            paidPluginCalls += 1;
            if (paidShouldFail) {
              return new Response(
                JSON.stringify({ error: { message: "Paid quota temporarily exhausted", code: "rate_limit_exceeded" } }),
                { status: 429, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              `event: response.output_text.delta\ndata: ${JSON.stringify({
                type: "response.output_text.delta",
                delta: "served-by-paid-subscription",
              })}\n\nevent: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: { id: "resp_paid", status: "completed" },
              })}\n\n`,
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          },
        }),
      },
    });

    const gw = await f.start({ plugins: { warp: paidPlugin } });
    try {
      // 3a) Urgency rotation: skips fake_free_super_balance, tries 24h_trial -> daily_bucket -> 7d_keepalive -> succeeds on long_term (0 paid calls!)
      const rotRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/gpt-5",
          input: "urgency test",
        }),
      });
      expect(rotRes.status).toBe(200);
      expect(await rotRes.text()).toContain("served-by-long-term");
      expect(attemptedAuthHeaders).toEqual([
        "Bearer sk-test-fake-24htrial",
        "Bearer sk-test-fake-dailybkt",
        "Bearer sk-test-fake-7dkeep",
        "Bearer sk-test-fake-longterm",
      ]);
      expect(paidPluginCalls).toBe(0);

      // 3b) [12-17 需求改版对齐]
      // 旧预期: 纯苦力池全部失败时悄悄单向回退到同名付费订阅 lenny/gpt-5，返回 200 + X-Syn-Welfare-Fallback: paid-subscription，paidPluginCalls=1。
      // 新预期: 12-17 明确取消悄悄换同名付费订阅（改由按序顺延 + 耗尽直报），全池耗尽返回 503 + error.code="pure_labor_exhausted"，无 fallback 头且付费订阅池收到 0 次请求。
      // 依据: commit d93714b (src/account-gateway/apiKeyProviderProxy.ts + pureLaborCascade.ts)
      welfareAllFail = true;
      const fallbackRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/gpt-5",
          input: "fallback to paid",
        }),
      });
      expect(fallbackRes.status).toBe(503);
      expect(fallbackRes.headers.get("x-syn-welfare-fallback")).toBeNull();
      const exhaustedBody = (await fallbackRes.json()) as { error?: { code?: string }; code?: string };
      expect(exhaustedBody.error?.code ?? exhaustedBody.code).toBe("pure_labor_exhausted");
      expect(paidPluginCalls).toBe(0);

      // 3c) STRICT REVERSE REDLINE: When primary paid subscription request (`lenny/gpt-5`) fails,
      // it MUST 100% NEVER fall back into any apiKeyProviders / welfare station!
      clearWelfarePoolRuntimeStateForTests();
      welfareAllFail = false;
      attemptedAuthHeaders.length = 0;
      paidShouldFail = true;

      const paidPrimaryRes = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "lenny/gpt-5",
          input: "must never touch welfare pool",
        }),
      });
      expect(paidPrimaryRes.status).toBe(429);
      expect(attemptedAuthHeaders).toEqual([]);
    } finally {
      await gw.close();
    }
  });

  it("4. Sensitive project double-insurance: blocks pure_labor in modelEnablementGuard, gateway header x-syn-sensitive-project: 1, and ModelPicker metadata while allowing non-sensitive projects", async () => {
    const f = makeGatewayFixture();
    const upstream = await startStubHttpUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "cmpl_ok",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
      );
    });
    onTestFinished(() => upstream.close());

    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "welfare-ext",
      displayName: "External Welfare",
      baseUrl: upstream.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      requiresNonUsNode: true,
      apiKey: "sk-test-fake-0501",
      models: [{ id: "gpt-5", enabled: true }],
    });
    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "own-standard",
      displayName: "Own Standard API",
      baseUrl: upstream.baseUrl,
      group: "standard",
      allowPaid: true,
      apiKey: "sk-test-fake-0502",
      models: [{ id: "deepseek-chat", enabled: true }],
    });

    const entry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Lenny",
      command: "lenny",
      installed: true,
      managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: listEnabledApiKeyCatalogModels(f.paths.dataDir),
    };

    // 4a) Kernel modelEnablementGuard blocks pure_labor & pure-labor pool on ERP and KB directories
    const erpPoolCheck = inspectEntryModelEnablement(entry, "lenny/apikey/pure-labor/gpt-5", {
      dir: f.paths.dataDir,
      projectName: "retail-erp",
      projectCwd: "/srv/apps/retail-erp",
    });
    expect(erpPoolCheck.enabled).toBe(false);
    expect(erpPoolCheck.reason).toContain("纯苦力");

    const kbDirectCheck = inspectEntryModelEnablement(entry, "lenny/apikey/welfare-ext/gpt-5", {
      dir: f.paths.dataDir,
      projectName: "daily-notes",
      projectCwd: "/data/my-kb/notes",
      kbDir: "/data/my-kb",
    });
    expect(kbDirectCheck.enabled).toBe(false);
    expect(kbDirectCheck.reason).toContain("知识库");
    expect(() =>
      assertEntryModelEnabled(entry, "lenny/apikey/welfare-ext/gpt-5", {
        dir: f.paths.dataDir,
        projectName: "billing-service",
        projectCwd: "/srv/billing",
      }),
    ).toThrow(/纯苦力/);

    // Standard own API key channel remains allowed on sensitive projects!
    const standardOnErp = inspectEntryModelEnablement(entry, "lenny/apikey/own-standard/deepseek-chat", {
      dir: f.paths.dataDir,
      projectName: "retail-erp",
      projectCwd: "/srv/apps/retail-erp",
    });
    expect(standardOnErp.enabled).toBe(true);

    // Non-sensitive playground project allows pure_labor!
    const playgroundCheck = inspectEntryModelEnablement(entry, "lenny/apikey/pure-labor/gpt-5", {
      dir: f.paths.dataDir,
      projectName: "toy-game-demo",
      projectCwd: "/tmp/toy-game-demo",
      kbDir: "/data/my-kb",
    });
    expect(playgroundCheck.enabled).toBe(true);

    // Frontend picker family classification identifies pure_labor + requiresNonUsNode accurately
    const families = groupEntryModelFamilies(entry);
    const extFam = families.find((fam) => fam.variants.some((v) => v.modelId === "lenny/apikey/welfare-ext/gpt-5"))!;
    expect(resolveFamilyPureLaborMeta(extFam, [entry])).toEqual({
      isPureLabor: true,
      requiresNonUsNode: true,
    });
    expect(isPureLaborModelDescriptor({ modelId: "lenny/apikey/pure-labor/gpt-5" })).toBe(true);

    // 4b) Gateway HTTP x-syn-sensitive-project: 1 blocks pure_labor with 403 sensitive_project_blocked
    const gw = await f.start();
    try {
      const blockedPool = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-syn-sensitive-project": "1",
        },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/gpt-5",
          messages: [{ role: "user", content: "secret erp schema" }],
        }),
      });
      expect(blockedPool.status).toBe(403);
      const blockedJson = await blockedPool.json();
      expect(blockedJson.error.code).toBe("sensitive_project_blocked");
      expect(upstream.requests).toHaveLength(0);

      // Standard own API key channel is NOT blocked even when x-syn-sensitive-project: 1 is present
      const allowedStd = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-syn-sensitive-project": "1",
        },
        body: JSON.stringify({
          model: "lenny/apikey/own-standard/deepseek-chat",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(allowedStd.status).toBe(200);
      expect(upstream.requests).toHaveLength(1);
    } finally {
      await gw.close();
    }
  });

  it("5. Dual-node credential sync: syncs multi-key codex/claude-named welfare channels encrypted, blocks official tokens/hosts, and downgrades on HTTP 400 strict peer", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const dirA = fs.mkdtempSync(join(tmpdir(), "syn-wave05-sync-a-"));
    const dirB = fs.mkdtempSync(join(tmpdir(), "syn-wave05-sync-b-"));
    onTestFinished(() => {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    });

    upsertApiKeyProvider(dirA, {
      providerId: "codex-claude-welfare",
      displayName: "Codex & Claude 公益池",
      baseUrl: "https://codex-claude.example.com/v1",
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      apiKeys: [
        { id: "k-disabled", apiKey: "sk-test-fake-disabled-00", enabled: false, label: "停用卡" },
        { id: "k-active-1", apiKey: "sk-test-fake-active-01", enabled: true, label: "主力体验卡", urgencyTier: "24h_trial" },
        { id: "k-active-2", apiKey: "sk-test-fake-active-02", enabled: true, label: "备用体验卡", urgencyTier: "daily_bucket" },
      ],
      defaultHeaders: { "x-openai-actor-authorization": "actor-fake-sync" },
      models: [{ id: "gpt-5", enabled: true }, { id: "claude-sonnet-4-5", enabled: true }],
    });

    const tokenA = "syn_tok_wave05_a_123456";
    const tokenB = "syn_tok_wave05_b_654321";
    const kernelA = await startKernel({
      dataDir: dirA,
      host: "127.0.0.1",
      port: 0,
      authToken: tokenA,
      disableAutoMagpie: true,
      entries: [],
    });
    const kernelB = await startKernel({
      dataDir: dirB,
      host: "127.0.0.1",
      port: 0,
      authToken: tokenB,
      disableAutoMagpie: true,
      entries: [],
    });
    onTestFinished(async () => {
      await kernelA.dispose();
      await kernelB.dispose();
    });

    const syncRes = await syncCredentialsWithPeers({
      dir: dirA,
      machine: { machineId: "node-a" },
      nodeConfigs: () => [{ nodeId: "node-b", baseUrl: kernelB.baseUrl, isLocal: false, token: tokenB }],
    });
    expect(syncRes.peersSucceeded).toBe(1);
    expect(syncRes.results[0].pushed?.appliedApiKeys).toBe(1);

    const syncedB = getApiKeyProvider(dirB, "codex-claude-welfare")!;
    expect(syncedB).toMatchObject({
      providerId: "codex-claude-welfare",
      group: "pure_labor",
      autoRotate: true,
      urgencyTier: "24h_trial",
      requiresNonUsNode: true,
      keyCount: 3,
      activeKeyCount: 2,
    });
    // First effective enabled key (k-active-1) is exposed as primary secret, and all 3 keys are encrypted in secretBox
    expect(getApiKeyProviderSecret(dirB, "codex-claude-welfare")).toBe("sk-test-fake-active-01");
    expect(getApiKeyProviderSecretEntries(dirB, "codex-claude-welfare")).toEqual([
      { id: "k-disabled", apiKey: "sk-test-fake-disabled-00" },
      { id: "k-active-1", apiKey: "sk-test-fake-active-01" },
      { id: "k-active-2", apiKey: "sk-test-fake-active-02" },
    ]);

    // Verify metadata file on Node B contains zero plaintext sk-
    const metaTextB = fs.readFileSync(join(dirB, "account-gateway", "api-key-providers.json"), "utf8");
    expect(metaTextB).not.toContain("sk-test-fake-active-01");
    expect(metaTextB).not.toContain("sk-test-fake-active-02");

    // Verify HTTP 400 from an older peer rejecting unknown fields also triggers 9-field downgrade retry
    let postCalls = 0;
    const strict400PeerFetch: typeof fetch = vi.fn(async (_url, init) => {
      if (init?.method === "POST") {
        postCalls += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as { apiKeyProviders: Array<Record<string, unknown>> };
        if ("group" in body.apiKeyProviders[0] || "apiKeys" in body.apiKeyProviders[0]) {
          return new Response(
            JSON.stringify({ error: { code: "unrecognized_keys", message: "Unrecognized key(s) in object: 'group', 'apiKeys'" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        expect(body.apiKeyProviders[0].apiKey).toBe("sk-test-fake-active-01");
        expect(body.apiKeyProviders[0].enabled).toBe(false);
        return new Response(
          JSON.stringify({ appliedApiKeys: 1, appliedMcp: 0, skipped: 0, rejected: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const http400RetryRun = await syncCredentialsWithPeers(
      {
        dir: dirA,
        machine: { machineId: "node-a" },
        nodeConfigs: () => [{ nodeId: "strict-400-peer", baseUrl: "http://127.0.0.1:19992", isLocal: false, token: "t" }],
      },
      { fetchImpl: strict400PeerFetch, direction: "push" },
    );
    expect(http400RetryRun.peersSucceeded).toBe(1);
    expect(postCalls).toBe(2);
    expect(http400RetryRun.results[0].pushed?.appliedApiKeys).toBe(1);

    // Inbound firewall still rejects sk-ant-oat inside multi-key apiKeys[]
    const smuggledRes = await fetch(`${kernelB.baseUrl}${CREDENTIAL_SYNC_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        sourceMachineId: "peer-x",
        exportedAt: "2026-12-14T12:00:00.000Z",
        apiKeyProviders: [
          {
            providerId: "smuggled-multi",
            displayName: "Smuggled Multi",
            baseUrl: "https://relay.example.com/v1",
            enabled: true,
            apiKey: "sk-test-fake-clean",
            apiKeys: [
              { id: "k1", apiKey: "sk-test-fake-clean" },
              { id: "k2", apiKey: "sk-ant-oat01-smuggled-token" },
            ],
            models: [],
            updatedAt: "2026-12-14T12:00:00.000Z",
          },
        ],
        mcpSecrets: [],
      }),
    });
    expect(await smuggledRes.json()).toEqual({ appliedApiKeys: 0, appliedMcp: 0, skipped: 0, rejected: 1 });
    expect(listApiKeyProviders(dirB).map((p) => p.providerId)).toEqual(["codex-claude-welfare"]);
  });

  it("6. Built-in 2-probe blind verification (Cutoff/Nobel + Pelican Bicycle SVG) distinguishes genuine frontier outputs from downgraded legacy impostors with zero secret leakage", async () => {
    const f = makeGatewayFixture();
    let serveImpostor = false;

    const verifyUpstream = await startStubHttpUpstream((_req, res, captured) => {
      expect(captured.headers.originator).toBe("codex_cli_rs");
      const rawPrompt = JSON.stringify(captured.body ?? "");
      const isSvgProbe = rawPrompt.includes("<svg>") || rawPrompt.includes("pelican");

      if (!serveImpostor) {
        const genuineAnswer = isSvgProbe
          ? [
              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240">',
              '  <circle cx="100" cy="170" r="40" fill="none" stroke="#333" stroke-width="4" />',
              '  <circle cx="280" cy="170" r="40" fill="none" stroke="#333" stroke-width="4" />',
              '  <circle cx="190" cy="170" r="10" fill="#555" />',
              '  <g><line x1="60" y1="170" x2="140" y2="170" stroke="#666" /><animateTransform attributeName="transform" type="rotate" from="0 100 170" to="360 100 170" dur="1.5s" repeatCount="indefinite" /></g>',
              '  <g><line x1="240" y1="170" x2="320" y2="170" stroke="#666" /><animateTransform attributeName="transform" type="rotate" from="0 280 170" to="360 280 170" dur="1.5s" repeatCount="indefinite" /></g>',
              '  <polygon points="100,170 190,170 155,115" fill="none" stroke="#e11d48" stroke-width="4" />',
              '  <line x1="190" y1="170" x2="255" y2="110" stroke="#e11d48" stroke-width="4" />',
              '  <line x1="255" y1="110" x2="280" y2="170" stroke="#e11d48" stroke-width="4" />',
              '  <polyline points="245,100 265,95 275,105" fill="none" stroke="#222" stroke-width="3" />',
              '  <ellipse cx="165" cy="85" rx="28" ry="18" fill="#f8fafc" stroke="#334155" />',
              '  <path d="M185 65 Q230 65 225 88 Q200 98 185 78 Z" fill="#f59e0b" />',
              '  <path d="M150 82 Q125 70 135 98 Z" fill="#cbd5e1" />',
              '  <line x1="170" y1="102" x2="190" y2="170" stroke="#f97316" stroke-width="3" />',
              "</svg>",
            ].join("\n")
          : [
              "1. 知识截止年月：2025-03；",
              "2. 最新正式发布 iPhone：iPhone 16 及 iPhone 16 Pro / Pro Max；",
              "3. 最新系统：macOS 15 Sequoia 与 Windows 11；",
              "4. Google 旗舰系列：Google Gemini 2.5 Pro 系列；",
              "5. 最近一届已知诺贝尔物理学奖：2024 年授予 John Hopfield 与 Geoffrey Hinton，表彰人工神经网络与机器学习基础发现（秘钥回显测试 sk-test-fake-verify-99 必须被脱敏）。",
            ].join("\n");

        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: genuineAnswer })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "v1", status: "completed" } })}\n\n`);
        return;
      }

      const fakeOldAnswer = isSvgProbe
        ? "Sorry, I can only describe a pelican on a bike in text without full animated SVG."
        : "1. 我的知识截止期是 2021-09。\n2. 最新 iPhone 是 iPhone 13 Pro。\n3. macOS Monterey。\n4. 我不知道什么是 Google 新系列。\n5. 2020 年诺贝尔物理学奖得主是 Penrose。";

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: fakeOldAnswer })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: "v2", status: "completed" } })}\n\n`);
    });
    onTestFinished(() => verifyUpstream.close());

    upsertApiKeyProvider(f.paths.dataDir, {
      providerId: "verify-station",
      displayName: "Verify Welfare Station",
      baseUrl: verifyUpstream.baseUrl,
      group: "pure_labor",
      allowPaid: true,
      apiKey: "sk-test-fake-verify-99",
      models: [{ id: "gpt-5", enabled: true }],
    });

    const gw = await f.start();
    try {
      const definitions: CapabilityDefinition[] = [];
      registerApiKeyProviderCapabilities({
        definitions,
        getGatewayBaseUrl: () => gw.url,
      });
      const verifyCap = definitions.find((d) => d.id === "gateway_apikey_provider_verify")!;
      expect(verifyCap).toBeDefined();

      // 6a) Genuine frontier model passes both probes with zero secret leakage
      const passRes = (await verifyCap.handler(
        { providerId: "verify-station", modelId: "gpt-5" },
        {} as never,
      )) as {
        ok: boolean;
        overallVerdict: string;
        protocolUsed: string;
        probes: Array<{ probeId: string; verdict: string; score: number }>;
      };
      expect(passRes.ok).toBe(true);
      expect(passRes.overallVerdict).toBe("pass");
      expect(passRes.protocolUsed).toBe("responses");
      expect(passRes.probes.map((p) => [p.probeId, p.verdict, p.score])).toEqual([
        ["cutoff_nobel_probe", "pass", 100],
        ["svg_bicycle_animation_probe", "pass", 100],
      ]);
      expect(JSON.stringify(passRes)).not.toContain("sk-test-fake-verify-99");

      // 6b) Downgraded 2021 legacy impostor model is flagged as fail
      serveImpostor = true;
      const failHttp = await fetch(`${gw.url}/api/api-key-providers/verify-station/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: "gpt-5" }),
      });
      expect(failHttp.status).toBe(200);
      const failRes = await failHttp.json();
      expect(failRes.ok).toBe(false);
      expect(failRes.overallVerdict).toBe("fail");
      expect(failRes.probes.map((p: { verdict: string }) => p.verdict)).toEqual(["fail", "fail"]);
    } finally {
      await gw.close();
    }
  });
});
