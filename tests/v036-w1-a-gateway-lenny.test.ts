import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canCombine1mAndFast,
  evaluateCandidateEligibility,
} from "../src/shared/contracts/lenny";
import { TRACE_HEADER_NAMES } from "../src/shared/contracts/trace";
import { startGateway } from "../src/account-gateway/server";
import { LennyCircuitBreaker } from "../src/account-gateway/lenny/circuitBreaker";
import { handle as handleGatewayModule } from "../src/kernel/modules/gateway";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import { startLennySessionProxy } from "../src/kernel/agent/sessionLifecycle";
import { enableAutoResumeOnEngine } from "../src/kernel/agent/turnRunner";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { AcpEngine } from "../src/kernel/acpEngine";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { ModelPicker } from "../src/renderer/widgets/ChatCore/ModelPicker";
import { LennyVariantToggles } from "../src/renderer/widgets/ChatCore/ModelPickerLennyToggles";
import { LennyChannelControlSection } from "../src/renderer/features/usage/LennyChannelControlSection";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { ThreadAccountSwitchRow } from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import { patchPiAdapter } from "../scripts/switch-lenny-entries.mjs";
import type { AcpEntryDescriptor, GatewayRoutingResponse, QuotaSource } from "../src/shared/protocol";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v036-w1a-"): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

async function setupGatewayWithPlugins(opts: {
  plugins?: Parameters<typeof startGateway>[0]["plugins"];
  fetch?: typeof fetch;
  nativeEnv?: NodeJS.ProcessEnv;
  providersJson?: Record<string, unknown>;
  logUsageHook?: (line: Record<string, unknown>) => void;
}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = makeTempDir("syn-gw-w1a-");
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

describe("Syn v0.3.6 Wave 1 W1-A: Gateway, Pi Multi-Protocol, Circuit Breaker, AutoResume & UI", () => {
  it("1. Codex reset card uses { credit_id } (not card_id) over live gateway and surfaces redacted non-2xx body", async () => {
    const receivedBodies: Record<string, unknown>[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u === "https://mock.codex.local/consume") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        receivedBodies.push(body);
        if (body.credit_id === "fail-card") {
          return Response.json({ error: { message: "credit_id rejected: sk-live-secret-abcdef123456" } }, { status: 400 });
        }
        return Response.json({ ok: true });
      }
      return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 12 } } });
    };
    const env = await setupGatewayWithPlugins({
      fetch: fetchMock,
      nativeEnv: {
        ...process.env,
        SYN_CODEX_RESET_CONSUME_URL: "https://mock.codex.local/consume",
        SYN_CODEX_USAGE_URL: "https://mock.codex.local/usage",
      },
    });
    const own = new OwnGatewayBackend(env.url, `http://127.0.0.1:${env.gw.mcpPort}`, false, env.dataDir);
    // Seed Codex vault account via NativeAdapters / vault path
    const { AccountVault } = await import("../src/account-gateway/accountVault");
    const vault = new AccountVault({ dataDir: env.dataDir, stateDir: env.stateDir });
    vault.upsert({ provider: "codex", accountId: "codex-1@example.com" }, {
      access: "codex-access-token",
      chatgptAccountId: "org-reset-test",
      expires: Date.now() + 3600_000,
    });
    vault.close();
    setAccountRenewalOwner(env.dataDir, { provider: "codex", accountId: "codex-1@example.com", owner: "syn-gateway" });

    const okRes = await fetch(`${env.url}/api/accounts/codex/${encodeURIComponent("codex-1@example.com")}/reset-credits/consume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cardId: "credit-777", confirmed: true }),
    });
    expect(okRes.status).toBe(200);
    expect(receivedBodies[0]).toEqual({ credit_id: "credit-777" });
    expect(receivedBodies[0]).not.toHaveProperty("card_id");

    const errRes = await fetch(`${env.url}/api/accounts/codex/${encodeURIComponent("codex-1@example.com")}/reset-credits/consume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cardId: "fail-card", confirmed: true }),
    });
    expect(errRes.status).toBe(400);
    const errJson = (await errRes.json()) as { error: { message: string } };
    expect(errJson.error.message).toContain("HTTP 400");
    expect(errJson.error.message).toContain("credit_id rejected");
    expect(errJson.error.message).not.toContain("sk-live-secret-abcdef123456");
    void own;
  });

  it("2. Pi multi-protocol passthrough routes /v1/messages, /v1/responses, /v1beta/models/*, /v1/chat/completions to native upstream paths with trace headers & lossless fields (#05, #06, #13, #14)", async () => {
    // [旧预期: mock factory 插件 → 新预期: mock warp 插件 → 依据: Batch 3 交付4 摘除 factory/cursor/devin 旧插件，仅保留 warp 作为活跃插件通道]
    const capturedCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const env = await setupGatewayWithPlugins({
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", modalities: { input: ["text", "image"] }, context_length: 200000, max_output_tokens: 16384 },
              "gpt-5.3-codex": { id: "gpt-5.3-codex", name: "GPT 5.3 Codex", modalities: { input: ["text", "image"] }, context_length: 400000, max_output_tokens: 32768 },
              "gemini-2.5-pro": { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", modalities: { input: ["text", "image"] }, context_length: 1000000, max_output_tokens: 65536 },
            }),
          },
          auth: {
            loader: async () => ({
              baseURL: "https://warp.mock/v1",
              fetch: async (url, init) => {
                const headersObj: Record<string, string> = {};
                new Headers(init?.headers).forEach((v, k) => { headersObj[k] = v; });
                const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
                capturedCalls.push({ url: String(url), headers: headersObj, body: parsedBody });
                if (String(url).endsWith("/messages")) {
                  return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: "anthropic ok" }] });
                }
                if (String(url).endsWith("/responses")) {
                  return Response.json({ id: "resp_1", output_text: "responses ok" });
                }
                if (String(url).includes("/models/")) {
                  return new Response('data: {"candidates":[{"content":{"parts":[{"text":"gemini ok"}]},"finishReason":"STOP"}]}\n\n', {
                    headers: { "content-type": "text/event-stream" },
                  });
                }
                return Response.json({ id: "chat_1", choices: [{ message: { role: "assistant", content: "chat ok" } }] });
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({ "warp#warp-1": { accountId: "warp-1", access: "tok-warp-1", expires: Date.now() + 3600_000 } }),
    );

    const traceHeaders = {
      [TRACE_HEADER_NAMES.callId]: "call-v036-1",
      [TRACE_HEADER_NAMES.runId]: "run-v036-1",
      [TRACE_HEADER_NAMES.turnId]: "turn-v036-1",
      [TRACE_HEADER_NAMES.sessionId]: "sess-v036-1",
      [TRACE_HEADER_NAMES.threadId]: "thread-v036-1",
    };

    // (a) Anthropic /v1/messages: preserves thinking signature, tool_use/tool_result, tool_choice: none (#13), image (#05), exact max_tokens (#14)
    const msgRes = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...traceHeaders },
      body: JSON.stringify({
        model: "lenny/claude-opus-4-6",
        max_tokens: 1024,
        thinking: { type: "enabled", budget_tokens: 512 },
        tools: [],
        tool_choice: { type: "none" },
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
              { type: "text", text: "analyze" },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "secret thought", signature: "sig-opaque-abc" },
              { type: "tool_use", id: "tu_1", name: "read", input: { path: "a.ts" } },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
          },
        ],
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(capturedCalls[0].url).toBe("https://warp.mock/v1/messages");
    expect(capturedCalls[0].body.max_tokens).toBe(1024);
    expect(capturedCalls[0].body.tool_choice).toEqual({ type: "none" });
    expect(capturedCalls[0].body).not.toHaveProperty("stream_options");
    expect(capturedCalls[0].body).not.toHaveProperty("reasoning_effort");
    expect((capturedCalls[0].body.messages as Array<{ content: Array<{ signature?: string }> }>)[1].content[0].signature).toBe("sig-opaque-abc");
    for (const [k, v] of Object.entries(traceHeaders)) {
      expect(capturedCalls[0].headers[k]).toBe(v);
    }

    // (b) OpenAI /v1/responses: routes to /responses, preserves input_image & max_output_tokens
    const respRes = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", ...traceHeaders },
      body: JSON.stringify({
        model: "lenny/gpt-5.3-codex",
        max_output_tokens: 2048,
        tool_choice: "none",
        input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }],
      }),
    });
    expect(respRes.status).toBe(200);
    expect(capturedCalls[1].url).toBe("https://warp.mock/v1/responses");
    expect(capturedCalls[1].body.max_output_tokens).toBe(2048);
    expect(capturedCalls[1].body.tool_choice).toBe("none");

    // (c) Google /v1beta/models/*: routes to /models/gemini-2.5-pro:streamGenerateContent?alt=sse without bogus top-level model field
    const gemRes = await fetch(`${env.url}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", ...traceHeaders },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "/9j/4AAQ" } }] }],
        generationConfig: { maxOutputTokens: 777 },
      }),
    });
    expect(gemRes.status).toBe(200);
    expect(await gemRes.text()).toContain("gemini ok");
    expect(capturedCalls[2].url).toBe("https://warp.mock/v1/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
    expect(capturedCalls[2].body).not.toHaveProperty("model");
    expect((capturedCalls[2].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens).toBe(777);

    // (d) OpenAI /v1/chat/completions
    const chatRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/claude-opus-4-6",
        max_completion_tokens: 512,
        tool_choice: "none",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(capturedCalls[3].url).toBe("https://warp.mock/v1/chat/completions");
    expect(capturedCalls[3].body.max_completion_tokens).toBe(512);
    expect(capturedCalls[3].body.tool_choice).toBe("none");
  });

  it("3. Pi adapter patch v4 identifies unpatched/v3/v4, rolls back byte-exact to SYN_ORIG_SHA256, rejects unknown edits (#01), and maps protocol->api + trace headers", async () => {
    const upstreamSource = fs.readFileSync(path.resolve("tests/fixtures/v025/lenny-magpie.fixture.mjs"), "utf8");
    const origHash = sha256(upstreamSource);

    const p1 = patchPiAdapter(upstreamSource);
    expect(p1.version).toBe("unpatched-upstream");
    expect(p1.text).toContain("// SYN_PI_ADAPTER_V4_BEGIN:");
    expect(p1.text).toContain(`// SYN_ORIG_SHA256:${origHash}`);

    const p2 = patchPiAdapter(p1.text);
    expect(p2.version).toBe("v0.3.6-pi-adapter-v4");
    expect(p2.text).toBe(p1.text);

    // Byte-exact rollback to SYN_ORIG_SHA256
    const rolledBack = patchPiAdapter(p1.text);
    expect(sha256(rolledBack.stripped)).toBe(origHash);
    expect(rolledBack.stripped).toBe(upstreamSource);

    // Tampered file refuses overwrite (#01)
    const tampered = p1.text.replace("const SYN_ENDPOINT", "const SYN_TAMPERED");
    expect(() => patchPiAdapter(tampered)).toThrow(/漂移/);
    const tamperedOrig = p1.text.replace("// SYN_ORIG:function gatewayKey() {", "// SYN_ORIG:function hackedKey() {");
    expect(() => patchPiAdapter(tamperedOrig)).toThrow(/校验失败漂移|漂移/);

    // Verify v4 adapter runtime maps protocol -> api and forwards X-Syn-Thread-Id / x-lenny-session / x-syn-call-id
    const gwPortServer = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "lenny/claude-opus-4-6", display_name: "Claude Opus 4.6", protocol: "anthropic-messages", context_length: 200000, max_output_tokens: 16384 },
              { id: "lenny/gemini-2.5-pro", display_name: "Gemini 2.5 Pro", protocol: "google-generative-ai", context_length: 1000000, max_output_tokens: 65536 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => gwPortServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => gwPortServer.close(() => resolve())));
    const port = (gwPortServer.address() as { port: number }).port;

    const runDir = makeTempDir("syn-pi-v4-");
    const adapterPath = path.join(runDir, "lenny-magpie.mjs");
    fs.writeFileSync(adapterPath, p1.text, "utf8");
    vi.stubEnv("HOME", runDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(runDir, "pi"));
    vi.stubEnv("SYN_GATEWAY_URL", `http://127.0.0.1:${port}`);
    vi.stubEnv("LENNY_GATEWAY", `http://127.0.0.1:${port}/v1`);
    vi.stubEnv("SYN_THREAD_ID", "thr-v4-1");
    vi.stubEnv("LENNY_SESSION", "sess-v4-1");
    vi.stubEnv("SYN_CALL_ID", "call-v4-1");

    const mod = (await import(pathToFileURL(adapterPath).href)) as {
      default: (pi: { registerProvider: (name: string, cfg: Record<string, unknown>) => void }) => Promise<void>;
    };
    let registered: { models: Array<Record<string, unknown>> } | null = null;
    await mod.default({
      registerProvider: (_name, cfg) => {
        registered = cfg as { models: Array<Record<string, unknown>> };
      },
    });
    expect(registered).not.toBeNull();
    const claudeModel = registered!.models.find((m) => m.id === "claude-opus-4-6")!;
    const geminiModel = registered!.models.find((m) => m.id === "gemini-2.5-pro")!;
    expect(claudeModel.api).toBe("anthropic-messages");
    expect(claudeModel.baseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(claudeModel.headers).toEqual({
      "X-Syn-Thread-Id": "thr-v4-1",
      "x-lenny-session": "sess-v4-1",
      "x-syn-call-id": "call-v4-1",
    });
    expect(geminiModel.api).toBe("google-generative-ai");
    expect(geminiModel.baseUrl).toBe(`http://127.0.0.1:${port}/v1beta`);
  });

  it("4. Circuit breaker isolates single 400/auth failure to one account (#08, #17), supports single-probe recovery (#19), blocks timeout auth impersonation (#18), and wires cooldown/uncooldown across gateway & kernel", async () => {
    const cb = new LennyCircuitBreaker();
    const t0 = 1_700_000_000_000;
    cb.recordFailure({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", status: 400, code: "bad_request", message: "invalid tool", nowMs: t0 });

    // acc-1 + claude-opus-4-6 is cooling; acc-2 is unaffected (#08, #17)
    const acc1State = cb.getCooldownState({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: t0 + 1000 });
    const acc2State = cb.getCooldownState({ source: "factory", accountId: "acc-2", modelId: "claude-opus-4-6", nowMs: t0 + 1000 });
    expect(acc1State.cooldownUntilMs).toBeGreaterThan(t0 + 1000);
    expect(acc1State.probeAllowed).toBe(false);
    expect(acc2State.cooldownUntilMs).toBeNull();
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "acc-1", nowMs: t0 + 1000, cooldownUntilMs: acc1State.cooldownUntilMs, probeAllowed: acc1State.probeAllowed }).eligible).toBe(false);
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "acc-2", nowMs: t0 + 1000, cooldownUntilMs: acc2State.cooldownUntilMs, probeAllowed: acc2State.probeAllowed }).eligible).toBe(true);

    // After cooldown expires -> single probe allowed once, second concurrent caller blocked
    const afterExp = (acc1State.cooldownUntilMs ?? t0) + 1;
    const probeReady = cb.getCooldownState({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: afterExp });
    expect(probeReady.probeAllowed).toBe(true);
    expect(cb.tryAcquireProbe({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: afterExp })).toBe(true);
    expect(cb.tryAcquireProbe({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: afterExp })).toBe(false);
    cb.recordSuccess({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6" });
    expect(cb.getCooldownState({ source: "factory", accountId: "acc-1", modelId: "claude-opus-4-6", nowMs: afterExp }).cooldownUntilMs).toBeNull();

    // Quota collection timeout never impersonates bad credentials (#18)
    expect(
      evaluateCandidateEligibility({
        source: "cursor",
        accountId: "c1",
        authState: "expired",
        quotaCollectionTimedOut: true,
      }).eligible,
    ).toBe(true);

    // Live gateway failover on single 400 (acc-1 -> acc-2 in 1 try, not 3 blind retries on acc-1)
    // [旧预期: mock factory 插件 → 新预期: mock warp 插件 → 依据: Batch 3 交付4 仅保留 warp 插件]
    const attemptedAccounts: string[] = [];
    const env = await setupGatewayWithPlugins({
      plugins: {
        warp: async (ctx, _opts) => {
          void ctx;
          return {
            provider: {
              models: async () => ({
                "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6", modalities: { input: ["text", "image"] }, context_length: 200000 },
              }),
            },
            auth: {
              loader: async (get) => ({
                fetch: async () => {
                  const auth = await get();
                  const acc = String(auth.accountId ?? "unknown");
                  attemptedAccounts.push(acc);
                  if (acc === "warp-bad") {
                    return Response.json({ error: { message: "bad protocol for warp-bad" } }, { status: 400 });
                  }
                  return Response.json({ id: "ok", choices: [{ message: { role: "assistant", content: "recovered via warp-good" } }] });
                },
              }),
            },
          };
        },
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({
        "warp#warp-bad": { accountId: "warp-bad", access: "tok-bad", expires: Date.now() + 3600_000 },
        "warp#warp-good": { accountId: "warp-good", access: "tok-good", expires: Date.now() + 3600_000 },
      }),
    );

    const chat1 = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chat1.status).toBe(200);
    expect(attemptedAccounts).toEqual(["warp-bad", "warp-good"]);

    // Second request immediately skips cooled warp-bad and routes straight to warp-good!
    attemptedAccounts.length = 0;
    const chat2 = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/claude-opus-4-6", messages: [{ role: "user", content: "hi2" }] }),
    });
    expect(chat2.status).toBe(200);
    expect(attemptedAccounts).toEqual(["warp-good"]);

    // Kernel module -> OwnGatewayBackend -> Gateway adminRoutes cooldown & uncooldown round-trip
    const gwService = new GatewayService({
      dataDir: env.dataDir,
      machine: { machineId: "m1", displayName: "m1", hostname: "localhost", osKind: "linux" },
      backend: new OwnGatewayBackend(env.url, `http://127.0.0.1:${env.gw.mcpPort}`, false, env.dataDir),
    });
    const emitted: unknown[] = [];
    const mockCtx = {
      control: gwService,
      gateway: gwService,
      bus: { emit: (e: unknown) => emitted.push(e) },
    } as never;
    const cdRes = await handleGatewayModule(mockCtx, {
      section: "gateway",
      id: "routing",
      action: "lenny",
      sub: "cooldown",
      rest: [],
      method: "POST",
      data: { source: "cursor", accountId: "cur-1", tier: "transient_502", reason: "502 upstream", durationMs: 60_000 },
      url: new URL("http://127.0.0.1:18940/api/gateway/routing/lenny/cooldown"),
      headers: {},
      cursor: 0,
      current: () => ({ options: {} }),
      setUndo: () => {},
      versions: () => {},
      recoverModule: async () => { throw Error("unused"); },
      recordConfigHash: () => {},
      createdProject: () => {},
      dispatch: async () => { throw Error("unused"); },
    } as never);
    expect((cdRes as { lennyCooldowns: Array<{ source: string }> }).lennyCooldowns.some((c) => c.source === "cursor")).toBe(true);

    const uncdRes = await handleGatewayModule(mockCtx, {
      section: "gateway",
      id: "routing",
      action: "lenny",
      sub: "uncooldown",
      rest: [],
      method: "POST",
      data: { source: "cursor", accountId: "cur-1" },
      url: new URL("http://127.0.0.1:18940/api/gateway/routing/lenny/uncooldown"),
      headers: {},
      cursor: 0,
      current: () => ({ options: {} }),
      setUndo: () => {},
      versions: () => {},
      recoverModule: async () => { throw Error("unused"); },
      recordConfigHash: () => {},
      createdProject: () => {},
      dispatch: async () => { throw Error("unused"); },
    } as never);
    expect((uncdRes as { lennyCooldowns: Array<{ source: string }> }).lennyCooldowns.some((c) => c.source === "cursor")).toBe(false);
    expect(emitted.length).toBeGreaterThanOrEqual(2);
  });

  it("5. Mid-stream disconnect preserves error attribution and never marks complete=true (#04); fallback verifies image & context length (#10)", async () => {
    // [旧预期: mock factory 插件 → 新预期: mock warp 插件 → 依据: Batch 3 交付4 仅保留 warp 插件]
    const env = await setupGatewayWithPlugins({
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "text-200k": { id: "text-200k", name: "Text 200K", modalities: { input: ["text"] }, context_length: 200000, max_output_tokens: 8192 },
              "vision-1m": { id: "vision-1m", name: "Vision 1M", modalities: { input: ["text", "image"] }, context_length: 1000000, max_output_tokens: 16384 },
            }),
          },
          auth: {
            loader: async () => ({
              fetch: async () => {
                const stream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
                    setTimeout(() => {
                      controller.error(new Error("ECONNRESET mid-stream drop"));
                    }, 15);
                  },
                });
                return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
              },
            }),
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({ "warp#warp-1": { accountId: "warp-1", access: "tok-1", expires: Date.now() + 3600_000 } }),
    );

    // Mid-stream failure (#04)
    const streamRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/vision-1m", stream: true, messages: [{ role: "user", content: "stream" }] }),
    });
    let clientReadError: unknown = null;
    try {
      await streamRes.text();
    } catch (e) {
      clientReadError = e;
    }
    expect(clientReadError).not.toBeNull();
    // Wait briefly for usage.jsonl async flush
    await new Promise((r) => setTimeout(r, 80));
    const usageFile = path.join(env.stateDir, "usage.jsonl");
    const usageLines = fs.readFileSync(usageFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const lastLog = usageLines.at(-1)!;
    expect(lastLog.complete).toBe(false);
    expect(lastLog.status).toBe(502);
    expect(String(lastLog.error ?? "")).toContain("mid-stream");

    // Image + context check (#10): text-200k fails eligibility for image OR >200K context!
    const imgReqRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/text-200k",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    });
    expect(imgReqRes.status).toBe(503);

    const longCtxRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-required-context": "500000" },
      body: JSON.stringify({ model: "lenny/text-200k", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(longCtxRes.status).toBe(503);
  });

  it("6. LennyAutoResume re-binds cleanly, prevents stale callbacks from overwriting cancel/new turn (#02, #11), reports 429/502 cooldown, never borrows API Key, and enforces maxSwitchesPerTurn", async () => {
    const dir = makeTempDir("syn-autoresume-");
    const reportedCooldowns: Array<{ source: string; tier: string; accountId?: string }> = [];
    const selected: Array<{ source: string; account: string }> = [];
    const resumed: Array<{ threadId: string; account?: string }> = [];
    const stopped: Array<{ id: string; outcome: string }> = [];
    let validTurn = true;
    let releaseAccounts!: (rows: QuotaSource["accounts"]) => void;

    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 2, allowWaitForReset: false }),
      accounts: () =>
        new Promise<QuotaSource["accounts"]>((resolve) => {
          releaseAccounts = resolve;
        }),
      select: async (source, account) => {
        selected.push({ source, account });
      },
      resume: (plan, account) => {
        resumed.push({ threadId: plan.threadId, account });
      },
      notify: () => {},
      stopped: (id, _msg, outcome) => {
        stopped.push({ id, outcome });
      },
      valid: () => validTurn,
      reportCooldown: (req) => {
        reportedCooldowns.push({ source: req.source, tier: req.tier, accountId: req.accountId });
      },
    });
    cleanups.push(() => ar.dispose());

    // Start exhausted on thread-1, then cancel BEFORE accounts() resolves (#02, #11)
    const p1 = ar.exhausted({
      entryId: "lenny",
      threadId: "thread-1",
      provider: "factory",
      account: "acc-1",
      retryCount: 0,
      requestId: "req-1",
      errorStatus: 429,
      errorMessage: "quota depleted",
    });
    ar.cancel("thread-1");
    validTurn = false;
    releaseAccounts([
      { id: "acc-1", label: "acc-1", available: false, state: "exhausted", windows: [] },
      { id: "acc-2", label: "acc-2", available: true, state: "ready", windows: [] },
    ]);
    await p1;
    // Stale resolution MUST NOT call select or resume or overwrite cancelled state
    expect(selected).toEqual([]);
    expect(resumed).toEqual([]);
    expect(stopped).toEqual([{ id: "thread-1", outcome: "cancelled" }]);

    // Now test active switch + API Key isolation + maxSwitchesPerTurn
    validTurn = true;
    const ar2 = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 1, allowWaitForReset: false }),
      accounts: async () => [
        { id: "acc-1", label: "acc-1", available: false, state: "exhausted", windows: [] },
        { id: "apikey/openrouter", label: "API Key", available: true, state: "ready", windows: [] },
        { id: "acc-2", label: "acc-2", available: true, state: "ready", windows: [] },
      ],
      select: async (source, account) => {
        selected.push({ source, account });
      },
      resume: (plan, account) => {
        resumed.push({ threadId: plan.threadId, account });
      },
      notify: () => {},
      stopped: (id, _msg, outcome) => {
        stopped.push({ id, outcome });
      },
      valid: () => true,
      reportCooldown: (req) => {
        reportedCooldowns.push({ source: req.source, tier: req.tier, accountId: req.accountId });
      },
    });
    cleanups.push(() => ar2.dispose());

    await ar2.exhausted({
      entryId: "lenny",
      threadId: "thread-2",
      provider: "factory",
      account: "acc-1",
      retryCount: 0,
      requestId: "req-2",
      errorStatus: 502,
      errorMessage: "upstream 502",
    });
    expect(selected).toEqual([{ source: "factory", account: "acc-2" }]);
    expect(resumed).toEqual([{ threadId: "thread-2", account: "acc-2" }]);
    expect(reportedCooldowns.some((r) => r.source === "factory" && r.accountId === "acc-1" && r.tier === "transient_502")).toBe(true);

    // Exhaustion at maxSwitchesPerTurn=1 must stop without switching
    await ar2.exhausted({
      entryId: "lenny",
      threadId: "thread-2",
      provider: "factory",
      account: "acc-2",
      retryCount: 1,
      requestId: "req-2b",
    });
    expect(stopped.some((s) => s.id === "thread-2" && s.outcome === "error")).toBe(true);

    // API Key pool exhaustion never switches/borrows
    await ar2.exhausted({
      entryId: "lenny",
      threadId: "thread-apikey",
      provider: "apikey",
      account: "openrouter",
      retryCount: 0,
      requestId: "req-ak",
    });
    expect(resumed.some((r) => r.threadId === "thread-apikey")).toBe(false);

    // P2-2: evaluateCandidateEligibility covers accountState off -> disabled, needslogin -> auth_invalid, cooldown (without cooldownUntilMs) -> cooldown_active
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "a1", accountState: "off" })).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["disabled"]),
    });
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "a2", accountState: "needslogin" })).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["auth_invalid"]),
    });
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "a3", accountState: "cooldown" })).toMatchObject({
      eligible: false,
      reasons: expect.arrayContaining(["cooldown_active"]),
    });
    expect(evaluateCandidateEligibility({ source: "factory", accountId: "a3", accountState: "cooldown", probeAllowed: true })).toEqual({
      eligible: true,
      reasons: [],
      probeOnly: true,
    });
  });

  it("6b. P1-3 real enableAutoResumeOnEngine seam (no mocked ops) writes 429 cooldown to gateway, re-binds thread to new account, closes old session, and proxy forwards /v1beta", async () => {
    // [旧预期: mock factory 插件 → 新预期: mock warp 插件 → 依据: Batch 3 交付4 仅保留 warp 插件]
    const env = await setupGatewayWithPlugins({
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "claude-opus-4-6": { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
            }),
          },
          auth: {
            loader: async () => ({
              fetch: async () => Response.json({ id: "ok", choices: [{ message: { role: "assistant", content: "ok" } }] }),
            }),
            usage: async (get) => {
              await get();
              return { windows: [{ name: "5 hours", remainingPct: 80 }] };
            },
          },
        }),
      },
    });
    fs.writeFileSync(
      path.join(env.configHome, "plugin-auth.json"),
      JSON.stringify({
        "warp#acc-1": { accountId: "acc-1", access: "tok-1", expires: Date.now() + 3600_000 },
        "warp#acc-2": { accountId: "acc-2", access: "tok-2", expires: Date.now() + 3600_000 },
      }),
    );
    expect(
      (
        await fetch(`${env.url}/api/plugins/usage/collect`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sources: ["warp"] }),
        })
      ).status,
    ).toBe(200);

    // 1. startLennySessionProxy preserves /v1beta path+query without /v1 double-prefix, overrides spoofed account header, and 404s unknown paths without hitting upstream
    const seenUpstream: Array<{ path: string; account: string | string[] | undefined }> = [];
    const mockUpstream = http.createServer((req, res) => {
      seenUpstream.push({ path: req.url ?? "", account: req.headers["x-syn-thread-account"] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockUpstream.close(() => resolve())));
    const upstreamPort = (mockUpstream.address() as { port: number }).port;
    const proxy = await startLennySessionProxy(`http://127.0.0.1:${upstreamPort}/v1`, {
      threadAccount: "warp:acc-2",
      getActiveTrace: () => undefined,
    });
    cleanups.push(() => proxy.close());

    const v1betaRes = await fetch(`${proxy.origin}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-thread-account": "warp:spoofed",
      },
      body: JSON.stringify({ contents: [] }),
    });
    expect(v1betaRes.status).toBe(200);
    expect(seenUpstream).toEqual([
      {
        path: "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
        account: "warp:acc-2",
      },
    ]);
    expect((await fetch(`${proxy.origin}/v2/unknown`)).status).toBe(404);
    expect(seenUpstream).toHaveLength(1);

    // 2. Real enableAutoResumeOnEngine(host, gatewayService) without mocking ops
    const kernelDir = makeTempDir("syn-w1a-kernel-");
    const db = new IndexDb(kernelDir);
    cleanups.push(() => db.sql.close());
    const store = new TranscriptStore(kernelDir);
    const bus = new EventBus(() => {});
    const project = db.createProject("m1", "p", kernelDir);
    const thread = db.createThread(project.projectId, "lenny", "lenny-seam");
    const requestId = "req-seam-1";
    store.append({ type: "user", threadId: thread.threadId, itemId: requestId, createdAt: new Date().toISOString(), text: "run" });

    const entry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Lenny",
      command: process.execPath,
      installed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    };
    const engine = new AcpEngine(db, store, bus, kernelDir, [], () => entry as never, () => {});
    const host = (engine as unknown as { host: Parameters<typeof enableAutoResumeOnEngine>[0] }).host;
    const gwService = new GatewayService({
      dataDir: env.dataDir,
      magpieConfigDir: env.configHome,
      lennyDir: env.lennyHome,
      ownGatewayUrl: env.url,
      machine: { machineId: "m1", displayName: "m1", hostname: "localhost", osKind: "linux" },
    });
    cleanups.push(() => gwService.dispose());
    enableAutoResumeOnEngine(host, gwService);
    cleanups.push(() => host.getAutoResume()?.dispose());

    // Pre-seed old account override & cached session (simulating active LennyRpc pinned to acc-1)
    host.meta.setAccountOverride(thread.threadId, { provider: "warp", account: "acc-1", switchedAt: new Date().toISOString() });
    const closedRpc = vi.fn(async () => {});
    host.sessions.set(thread.threadId, {
      rpc: { close: closedRpc } as never,
      cwd: kernelDir,
      closing: false,
      lastActiveAt: Date.now(),
      restorable: true,
    });
    const launched: Array<{ overrideAccount?: string; cachedCleared: boolean; opts: unknown }> = [];
    vi.spyOn(host, "launch").mockImplementation(async (_t, _e, _txt, _fresh, opts) => {
      launched.push({
        overrideAccount: host.meta.getAccountOverride(thread.threadId)?.account,
        cachedCleared: !host.sessions.has(thread.threadId),
        opts,
      });
    });

    await host.getAutoResume()!.exhausted({
      entryId: "lenny",
      threadId: thread.threadId,
      provider: "warp",
      account: "acc-1",
      retryCount: 0,
      requestId,
      errorStatus: 429,
      errorMessage: "quota depleted on acc-1",
    });

    expect(closedRpc).toHaveBeenCalledTimes(1);
    expect(launched).toHaveLength(1);
    expect(launched[0].overrideAccount).toBe("acc-2");
    expect(launched[0].cachedCleared).toBe(true);
    expect(host.routeBinding.get(thread.threadId)?.account).toBe("acc-2");

    await expect
      .poll(async () => {
        const routingJson = (await (await fetch(`${env.url}/api/routing`)).json()) as {
          lennyCooldowns?: Array<{ source: string; accountId: string; tier: string }>;
        };
        return Boolean(
          routingJson.lennyCooldowns?.some(
            (c) => c.source === "warp" && c.accountId === "acc-1" && c.tier === "quota_exhausted",
          ),
        );
      })
      .toBe(true);
  });

  it("7. ModelPicker isolates API Key entry, enforces 200K!=1M (#09), 1M+Fast incompatibility (#16), static suffixed IDs (#15), ThreadAccountSwitchRow arbiter (#20), and LennyChannelControlSection", async () => {
    const win = new Window({ url: "http://localhost/" });
    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      localStorage: globalThis.localStorage,
      innerWidth: (globalThis as Record<string, unknown>).innerWidth,
      innerHeight: (globalThis as Record<string, unknown>).innerHeight,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      Node: win.Node,
      localStorage: win.localStorage,
      innerWidth: 1280,
      innerHeight: 800,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    cleanups.push(() => {
      Object.assign(globalThis, prevGlobals);
      void win.close();
    });

    const host = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(host as never);
    const root = createRoot(host);
    cleanups.push(async () => {
      await act(async () => root.unmount());
    });

    const onSelect = vi.fn();
    const lennyEntry: AcpEntryDescriptor = {
      id: "lenny",
      label: "Syn 网关",
      command: "lenny-pi-acp",
      installed: true,
      managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [
        {
          modelId: "lenny/claude-opus-4-6-200k",
          name: "Claude Opus 4.6 200K",
          contextWindow: 200_000,
          lennyMeta: { baseModelId: "lenny/claude-opus-4-6-200k", supports1m: false, supportsFast: true, supports1mFast: false, variantFastModelId: "lenny/claude-opus-4-6-fast" },
        },
        {
          modelId: "lenny/claude-opus-4-6-1m",
          name: "Claude Opus 4.6 1M",
          contextWindow: 1_000_000,
          lennyMeta: {
            baseModelId: "lenny/claude-opus-4-6",
            supports1m: true,
            supportsFast: true,
            supports1mFast: false,
            variant1mModelId: "lenny/claude-opus-4-6-1m",
            variantFastModelId: "lenny/claude-opus-4-6-fast",
          },
        },
        {
          modelId: "lenny/gpt-5.3-codex-spark",
          name: "GPT 5.3 Codex Spark",
          contextWindow: 200_000,
        },
        {
          modelId: "lenny/apikey/openrouter/deepseek-v3",
          name: "DeepSeek V3",
          familyId: "lenny/apikey/openrouter/deepseek-v3",
          familyName: "DeepSeek V3 · OpenRouter",
          isApiKeyModel: true,
        },
      ],
    };

    // Render ModelPicker and open popover
    await act(async () => {
      root.render(h(ModelPicker, { entries: [lennyEntry], entryId: "lenny", modelId: "lenny/gpt-5.3-codex-spark", onSelect }));
    });
    const trigger = host.querySelector('[data-testid="unified-model-picker-trigger"]') as HTMLButtonElement;
    await act(async () => trigger.click());

    const popover = win.document.querySelector('[data-testid="unified-model-picker-popover"]')!;
    expect(popover).not.toBeNull();
    // Subscription tab must NOT show API Key DeepSeek V3
    expect(popover.textContent).not.toContain("DeepSeek V3");
    // Static suffixed ID sends verbatim (#15)
    const sparkOpt = [...popover.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes("Codex Spark")) as unknown as HTMLElement;
    expect(sparkOpt).toBeTruthy();
    await act(async () => sparkOpt.click());
    expect(onSelect).toHaveBeenCalledWith("lenny", "lenny/gpt-5.3-codex-spark", undefined);

    // Reopen and switch to independent API Key tab
    await act(async () => trigger.click());
    const apiKeyTab = win.document.querySelector('[data-testid="model-picker-apikey-tab"]') as unknown as HTMLButtonElement;
    expect(apiKeyTab).not.toBeNull();
    await act(async () => apiKeyTab.click());
    const popoverAfter = win.document.querySelector('[data-testid="unified-model-picker-popover"]')!;
    expect(popoverAfter.textContent).toContain("DeepSeek V3");
    expect(popoverAfter.textContent).not.toContain("Claude Opus 4.6 200K");
    const apiKeyOpt = [...popoverAfter.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes("DeepSeek V3")) as unknown as HTMLElement;
    await act(async () => apiKeyOpt.click());
    expect(onSelect).toHaveBeenCalledWith("lenny", "lenny/apikey/openrouter/deepseek-v3", undefined);

    // Verify 200K != 1M (#09) and 1M + Fast disabled (#16) in LennyVariantToggles
    expect(canCombine1mAndFast({ baseModelId: "lenny/claude-opus-4-6", supports1m: true, supportsFast: true, supports1mFast: false })).toBe(false);
    await act(async () => {
      root.render(
        h(LennyVariantToggles, {
          modelId: "lenny/claude-opus-4-6-200k",
          contextWindow: 200_000,
          lennyMeta: { baseModelId: "lenny/claude-opus-4-6-200k", supports1m: false, supportsFast: true, supports1mFast: false, variantFastModelId: "lenny/claude-opus-4-6-fast" },
          onSelectVariant: vi.fn(),
        }),
      );
    });
    expect((host.querySelector('[data-testid="lenny-toggle-1m"]') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      root.render(
        h(LennyVariantToggles, {
          modelId: "lenny/claude-opus-4-6-1m",
          contextWindow: 1_000_000,
          lennyMeta: {
            baseModelId: "lenny/claude-opus-4-6",
            supports1m: true,
            supportsFast: true,
            supports1mFast: false,
            variant1mModelId: "lenny/claude-opus-4-6-1m",
            variantFastModelId: "lenny/claude-opus-4-6-fast",
          },
          onSelectVariant: vi.fn(),
        }),
      );
    });
    expect((host.querySelector('[data-testid="lenny-toggle-fast"]') as HTMLButtonElement).disabled).toBe(true);

    // Verify LennyChannelControlSection clear cooldown & ThreadAccountSwitchRow renders cleanly
    const onClear = vi.fn();
    const mockRouting: GatewayRoutingResponse = {
      at: new Date().toISOString(),
      machine: { machineId: "m1", displayName: "m1", hostname: "localhost", osKind: "linux" },
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      agy: { strategy: "", accounts: [], nextPools: [], nextSummary: null },
      codex: { strategy: "", accounts: [], nextPools: [], nextSummary: null },
      lenny: {
        routing: "",
        affinity: "session",
        groups: 0,
        multi: 0,
        mixed: false,
        sources: [
          { id: "factory", name: "Factory", revision: "1", enabled: true, remainingPct: 80, health: "ok", modelCount: 2 },
        ],
      },
      lennyCooldowns: [
        { key: "factory|acc1", source: "factory", accountId: "acc1", tier: "protocol_error", reason: "HTTP 400", untilAt: new Date(Date.now() + 60_000).toISOString() },
      ],
      models: [],
      mcpConnections: [],
    };
    await act(async () => {
      root.render(
        h(LennyChannelControlSection, {
          routingData: mockRouting,
          onSaveOrder: vi.fn(),
          onTogglePause: vi.fn(),
          onClearCooldown: onClear,
        }),
      );
    });
    const uncdBtn = host.querySelector('[data-testid="lenny-uncooldown-factory"]') as HTMLButtonElement;
    await act(async () => uncdBtn.click());
    expect(onClear).toHaveBeenCalledTimes(1);

    // [旧预期: lenny 切号池含 factory → 新预期: lenny 切号池含 warp → 依据: Batch 3 交付4 factory 已切原生入口，lenny 仅含 warp 与 apikey]
    const switchQuotaValue = {
      sources: [
        {
          id: "warp",
          name: "Warp",
          kind: "lenny",
          accounts: [
            { id: "acc-ok", label: "acc-ok", available: true, state: "ok", servablePct: 85 },
            { id: "acc-cooldown", label: "acc-cooldown", available: true, state: "cooldown", servablePct: 50 },
            { id: "acc-timeout", label: "acc-timeout", available: true, state: "ok", lastErrorCode: "timeout", servablePct: 70 },
          ],
        },
      ] as QuotaSource[],
      loading: false,
      error: null,
      refresh: vi.fn(),
    };
    const loadNodeQuotas = vi.spyOn(workbenchStore, "loadGatewayQuotas").mockResolvedValue(switchQuotaValue as never);
    vi.spyOn(workbenchStore, "loadGatewayRouting").mockResolvedValue(mockRouting);
    await act(async () => {
      root.render(h(ThreadAccountSwitchRow, { nodeId: "n1", threadId: "t1", entryId: "lenny", currentAccount: "warp:acc-other" }));
    });
    expect(host.querySelector('[data-testid="thread-account-switch-row"]')).not.toBeNull();
    const switchBtn = host.querySelector('[data-testid="thread-account-switch-btn"]') as HTMLButtonElement;
    await act(async () => {
      switchBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const menuItems = [...win.document.querySelectorAll('[role="menuitem"]')] as unknown as HTMLButtonElement[];
    const okBtn = menuItems.find((b) => b.textContent?.includes("acc-ok"));
    const cooldownBtn = menuItems.find((b) => b.textContent?.includes("acc-cooldown"));
    const timeoutBtn = menuItems.find((b) => b.textContent?.includes("acc-timeout"));
    expect(loadNodeQuotas).toHaveBeenCalledWith("n1");
    expect(okBtn?.disabled).toBe(false);
    expect(cooldownBtn?.disabled).toBe(false);
    expect(cooldownBtn?.textContent).toContain("冷却中");
    expect(timeoutBtn?.disabled).toBe(false);
  });
});
