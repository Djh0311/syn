import { once } from "node:events";
import fs from "node:fs";
import http, { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectPiGatewayMigration, patchPiAdapter } from "../scripts/switch-lenny-entries.mjs";
import { AccountVault } from "../src/account-gateway/accountVault";
import { extractNativeProtocolMeta, detectNativeProtocolEndpoint } from "../src/account-gateway/lenny/nativeProtocol";
import { McpHub } from "../src/account-gateway/mcpHub";
import { startGateway } from "../src/account-gateway/server";
import { AcpEngine } from "../src/kernel/acpEngine";
import type { Entry } from "../src/kernel/acpEntries";
import { probeClaudeCapabilities, probeClaudeSdkModels } from "../src/kernel/claudeAdapter";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { answerBtw } from "../src/kernel/modules/conversations";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { updateSelector } from "../src/infra/gateway/selector";
import { startKernel } from "../src/kernel/server";
import { readLocalCallerToken } from "../src/kernel/authStore";
import { toHttpErrorPayload } from "../src/shared/errorEnvelope";
import { z, ZodError } from "zod";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v037-w1b-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (temps.length) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Syn v0.3.7 S1 w1-b: multi-protocol gateway, preflight, claude probe, btw fallback & kernel errorEnvelope", () => {
  it("B-01(1): synModelBaseUrl avoids double /v1 for anthropic-messages, keeps /v1beta for google & /v1 for openai, and upgrades prior V4 cleanly", async () => {
    const upstreamSource = [
      "const GATEWAY = process.env.LENNY_GATEWAY || 'http://127.0.0.1:3425/v1'",
      "const CACHE = join(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), 'lenny-models.json')",
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp', 'grok', 'chatgpt-web'])",
      "function gatewayKey() {",
      "  const catalog = readJson(join(LENNY, 'unified-catalog.json'), {})",
      "  return (catalog.customModels || []).find(m => m.apiKey)?.apiKey",
      "}",
      "function baseEntry(m, id, name) {",
      "  return {",
      "    type: 'chat',",
      "    id,",
      "    name,",
      "    reasoning: false,",
      "    input: (m.modalities?.input || []).includes('image') ? ['text', 'image'] : ['text'],",
      "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
      "    contextWindow: m.context_length || m.context_window || m.max_input_tokens || 128000,",
      "    maxTokens: m.max_output_tokens || 32768,",
      "  }",
      "}",
      "export default async function register(pi) {",
      "  const out = []",
      "  // 3. Uncovered raw models in Lenny's subscriptions",
      "  for (const m of served.filter(m => !isGroup(m))) {",
      "    const provider = m.id.split('/')[0]",
      "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
      "    seenIds.add(m.id)",
      "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
      "    item.samplingParams = { model: m.id }",
      "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
      "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
      "    if (m.reasoning && piLevels.some(l => l !== 'off')) {",
      "      item.reasoning = true",
      "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
      "    }",
      "    out.push(item)",
      "  }",
      "  pi.registerProvider('lenny', { apiKey: gatewayKey(), models: out })",
      "}",
      "function isGroup(m) { return false }",
      "function toPiLevel(e) { return e }",
      "function makeThinkingLevelMap(l) { return {} }",
      "const EXTENDED_LEVELS = ['off', 'low', 'medium', 'high']",
      "const HOME = process.env.HOME || ''",
      "const LENNY = join(HOME, '.local/share/lenny')",
      "const covered = new Set()",
      "const seenIds = new Set()",
      "let served = []",
      "function readJson(p, d) { return d }",
      "import { join } from 'node:path'",
      "export async function refreshServed() {}",
    ];
    // Move import to top so ESM import works cleanly
    const esmSource = [
      "import { join } from 'node:path'",
      "const HOME = process.env.HOME || ''",
      "const LENNY = join(HOME, '.local/share/lenny')",
      "const covered = new Set()",
      "const seenIds = new Set()",
      "const EXTENDED_LEVELS = ['off', 'low', 'medium', 'high']",
      "function isGroup() { return false }",
      "function toPiLevel(e) { return e }",
      "function makeThinkingLevelMap() { return {} }",
      "function readJson(_p, d) { return d }",
      "const GATEWAY = process.env.LENNY_GATEWAY || 'http://127.0.0.1:3425/v1'",
      "const CACHE = join(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), 'lenny-models.json')",
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp', 'grok', 'chatgpt-web'])",
      "function gatewayKey() {",
      "  const catalog = readJson(join(LENNY, 'unified-catalog.json'), {})",
      "  return (catalog.customModels || []).find(m => m.apiKey)?.apiKey",
      "}",
      "function baseEntry(m, id, name) {",
      "  return {",
      "    type: 'chat',",
      "    id,",
      "    name,",
      "    reasoning: false,",
      "    input: (m.modalities?.input || []).includes('image') ? ['text', 'image'] : ['text'],",
      "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
      "    contextWindow: m.context_length || m.context_window || m.max_input_tokens || 128000,",
      "    maxTokens: m.max_output_tokens || 32768,",
      "  }",
      "}",
      "export default async function register(pi) {",
      "  const res = await fetch(GATEWAY + '/models')",
      "  const served = (await res.json()).data || []",
      "  const out = []",
      "  // 3. Uncovered raw models in Lenny's subscriptions",
      "  for (const m of served.filter(m => !isGroup(m))) {",
      "    const provider = m.id.split('/')[0]",
      "    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue",
      "    seenIds.add(m.id)",
      "    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')",
      "    item.samplingParams = { model: m.id }",
      "    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []",
      "    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))",
      "    if (m.reasoning && piLevels.some(l => l !== 'off')) {",
      "      item.reasoning = true",
      "      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)",
      "    }",
      "    out.push(item)",
      "  }",
      "  pi.registerProvider('lenny', { apiKey: gatewayKey(), models: out })",
      "}",
    ].join("\n");
    void upstreamSource;

    const patched = patchPiAdapter(esmSource);
    expect(patched.version).toBe("unpatched-upstream");

    // Prior V4 (with /v1 on anthropic-messages) should be recognized as upgradeable pending, not drifted
    const priorV4Text = patched.text.replace(
      "  if (api === 'anthropic-messages') return origin\n  if (api === 'openai-responses' || api === 'openai-completions') return origin + '/v1'",
      "  if (api === 'anthropic-messages' || api === 'openai-responses' || api === 'openai-completions') return origin + '/v1'",
    );
    expect(patchPiAdapter(priorV4Text).version).toBe("v0.3.6-pi-adapter-v4-prev");

    const lennyRoot = makeTempDir("syn-lenny-upgrade-");
    const dataDir = makeTempDir("syn-data-upgrade-");
    fs.mkdirSync(path.join(lennyRoot, "bin"), { recursive: true });
    fs.mkdirSync(path.join(lennyRoot, "adapters", "pi"), { recursive: true });
    fs.writeFileSync(
      path.join(lennyRoot, "bin", "lenny-pi-acp"),
      [
        "#!/usr/bin/env bash",
        "# SYN_PI_CUTOVER_V3_BEGIN",
        'if [ -z "${LENNY_GATEWAY:-}" ]; then',
        '  export SYN_GATEWAY_URL="${SYN_GATEWAY_URL:-http://127.0.0.1:3460}"',
        '  export SYN_PI_TRUSTED_GATEWAY_ORIGIN="http://127.0.0.1:3460"',
        '  export LENNY_GATEWAY="${SYN_GATEWAY_URL%/}/v1"',
        "fi",
        "# SYN_PI_CUTOVER_V3_END",
        "exec node adapter.mjs",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(lennyRoot, "adapters", "pi", "lenny-magpie.mjs"), priorV4Text);
    expect(detectPiGatewayMigration(lennyRoot, dataDir)).toEqual({
      state: "pending",
      reason: "v0.3.6-pi-adapter-v4-prev",
    });

    const srv = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "lenny/claude-opus-5-5", display_name: "Claude Opus 5.5", protocol: "anthropic-messages", context_length: 200000, max_output_tokens: 16384 },
              { id: "lenny/gemini-4-argon", display_name: "Gemini 4 Argon", protocol: "google-generative-ai", context_length: 1048576, max_output_tokens: 1000000 },
              { id: "lenny/gpt-6-pro", display_name: "GPT-6 Pro", protocol: "openai-responses", context_length: 400000, max_output_tokens: 32768 },
              { id: "lenny/glm-4.7", display_name: "GLM 4.7", protocol: "openai-completions", context_length: 128000, max_output_tokens: 16384 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;

    const runDir = makeTempDir("syn-pi-b01-");
    const adapterFile = path.join(runDir, "lenny-magpie.mjs");
    fs.writeFileSync(adapterFile, patched.text, "utf8");
    vi.stubEnv("HOME", runDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(runDir, "pi"));
    vi.stubEnv("SYN_GATEWAY_URL", `http://127.0.0.1:${port}`);
    vi.stubEnv("LENNY_GATEWAY", `http://127.0.0.1:${port}/v1`);

    const mod = (await import(pathToFileURL(adapterFile).href)) as {
      default: (pi: { registerProvider: (name: string, cfg: Record<string, unknown>) => void }) => Promise<void>;
    };
    let registered: { models: Array<Record<string, unknown>> } | null = null;
    await mod.default({
      registerProvider: (_name, cfg) => {
        registered = cfg as { models: Array<Record<string, unknown>> };
      },
    });
    const byId = new Map(registered!.models.map((m) => [String(m.id), m]));
    expect(byId.get("claude-opus-5-5")?.baseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(byId.get("gemini-4-argon")?.baseUrl).toBe(`http://127.0.0.1:${port}/v1beta`);
    expect(byId.get("gpt-6-pro")?.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);
    expect(byId.get("glm-4.7")?.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);
  });

  it("B-01(2+3): session proxy prevents double /v1 prefix, records all 4xx/5xx receipts, and forces 0-chunk end_turn to error", async () => {
    const seenUrls: string[] = [];
    const mockGw = createServer((req, res) => {
      seenUrls.push(req.url ?? "");
      if (req.url === "/v1/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
    });
    await new Promise<void>((resolve) => mockGw.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockGw.close(() => resolve())));
    const gwPort = (mockGw.address() as { port: number }).port;

    const kernelDir = makeTempDir("syn-b01-proxy-");
    const fakePiScript = path.join(kernelDir, "fake-pi-404.mjs");
    // Simulate a double-/v1 404 call and a spurious 0-chunk end_turn
    fs.writeFileSync(
      fakePiScript,
      `
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return send({ id, result: { sessionId: "pi-404-1" } });
  if (method === "session/prompt") {
    const origin = process.env.SYN_GATEWAY_URL;
    await fetch(origin + "/v1/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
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
    const thread = db.createThread(project.projectId, "lenny", "b01-404-repro");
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
    const host = (engine as unknown as { host: { setOwnGatewayUrl: (u: string) => void } }).host;
    // Even if ownGatewayUrl includes trailing /v1, proxy must not double-prefix to /v1/v1/v1/messages
    host.setOwnGatewayUrl(`http://127.0.0.1:${gwPort}/v1`);

    await engine.launch(thread, entry as never, "hello");
    await expect.poll(() => outcomes.length, { timeout: 10_000 }).toBe(1);

    expect(seenUrls).toEqual(["/v1/v1/messages"]);
    expect(outcomes[0]).toBe("error");
    expect(db.thread(thread.threadId).status).toBe("error");
    const items = store.read(thread.threadId);
    const assistant = items.find((i) => i.type === "assistant");
    expect(assistant?.status).toBe("error");
    const sysErr = items.find((i) => i.type === "system_error");
    expect(sysErr?.message).toContain("Not found");
  });

  it("B-02: gemini-4-argon (contextWindow=1048576, maxTokens=1000000) passes preflight with normal input and still rejects oversized input", async () => {
    const match = detectNativeProtocolEndpoint("/v1beta/models/gemini-4-argon:streamGenerateContent", "?alt=sse")!;
    const normalMeta = extractNativeProtocolMeta(match, {
      contents: [{ role: "user", parts: [{ text: "hello ".repeat(5_000) }] }],
      generationConfig: { maxOutputTokens: 1_000_000 },
    });
    expect(normalMeta.requiredOutputTokens).toBe(1_000_000);
    expect(normalMeta.estimatedInputTokens).toBeGreaterThan(5_000);
    expect(normalMeta.estimatedInputTokens).toBeLessThan(20_000);
    expect(normalMeta.requiresContextLength).toBeLessThan(30_000);

    const oversizedMeta = extractNativeProtocolMeta(match, {
      contents: [{ role: "user", parts: [{ text: "x".repeat(4_500_000) }] }],
      generationConfig: { maxOutputTokens: 1_000_000 },
    });
    expect(oversizedMeta.estimatedInputTokens).toBeGreaterThan(1_048_576);
    expect(oversizedMeta.requiresContextLength!).toBeGreaterThan(1_048_576);

    // Full gateway preflight reproduction
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-b02-gw-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) fs.mkdirSync(d, { recursive: true });
    // [旧预期：factory 插件承载 B-02 预检回归 → 新预期：Batch 3 摘除 factory 旧插件后由唯一插件源 warp 验证 B-02 预检 → 依据：Delivery 4]
    fs.writeFileSync(path.join(configHome, "providers.json"), JSON.stringify({ providers: [{ id: "warp", routing: "order" }], groups: [] }));

    const gw = await startGateway({
      dataDir,
      stateDir,
      configHome,
      lennyHome,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      isolate: false,
      plugins: {
        warp: async () => ({
          provider: {
            models: async () => ({
              "gemini-4-argon": {
                id: "gemini-4-argon",
                name: "Gemini 4 Argon",
                protocol: "google-generative-ai",
                limit: { context: 1_048_576, output: 1_000_000 },
                provider: { npm: "@ai-sdk/google", api: "https://warp.invalid/api/llm/g/v1beta" },
              },
            }),
          },
          auth: {
            loader: async () => ({
              fetch: async () =>
                new Response(
                  'data: {"candidates":[{"content":{"parts":[{"text":"argon-ok"}]},"finishReason":"STOP"}]}\n\n',
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                ),
            }),
          },
        }),
      },
    });
    cleanups.push(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;
    fs.writeFileSync(
      path.join(configHome, "plugin-auth.json"),
      JSON.stringify({ "warp#argon-acc": { accountId: "argon-acc", access: "tok-argon", expires: Date.now() + 3600_000 } }),
    );
    await fetch(`${gwUrl}/v1/models?refresh=1`);

    // 50K-token normal prompt + maxOutputTokens=1,000,000 -> previously failed 503 no_candidates; now 200 OK
    const okRes = await fetch(`${gwUrl}/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "a".repeat(200_000) }] }],
        generationConfig: { maxOutputTokens: 1_000_000 },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("argon-ok");

    // Genuinely oversized input (>1,048,576 tokens) -> still rejected with 503 no_candidates
    const bigRes = await fetch(`${gwUrl}/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "b".repeat(4_500_000) }] }],
        generationConfig: { maxOutputTokens: 1_000_000 },
      }),
    });
    expect(bigRes.status).toBe(503);
    const bigJson = (await bigRes.json()) as { errorEnvelope?: { code?: string } };
    expect(bigJson.errorEnvelope?.code).toBe("no_candidates");
  });

  it("B-06: probeClaudeSdkModels closes child.stdin with EOF after writing control_request so CLI replies immediately", async () => {
    const dir = makeTempDir("syn-b06-claude-");
    const fakeCli = path.join(dir, "fake-claude.mjs");
    // Only emits control_response AFTER process.stdin emits 'end' (EOF), reproducing real Claude CLI cold-start probe!
    fs.writeFileSync(
      fakeCli,
      `
let input = "";
process.stdin.on("data", (c) => { input += c.toString(); });
process.stdin.on("end", () => {
  if (input.includes("initialize")) {
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        response: {
          models: [
            { value: "default", resolvedModel: "claude-opus-5-5" },
            { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Claude Opus 5.5", supportedEffortLevels: ["low", "medium", "high"] },
            { value: "claude-sonnet-5-5", resolvedModel: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", supportedEffortLevels: ["low", "medium", "high"] }
          ]
        }
      }
    }) + "\\n");
  }
});
      `,
      "utf8",
    );

    const sdkRes = await probeClaudeSdkModels(process.execPath, dir, ((_bin: string, _args: string[], opts: any) => {
      // Spawn fakeCli with node instead of `-p ...`
      const { spawn } = require("node:child_process");
      return spawn(process.execPath, [fakeCli], opts);
    }) as any);
    expect(sdkRes).not.toBeNull();
    expect(sdkRes!.models.map((m) => m.modelId)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(sdkRes!.defaultModelId).toBe("claude-opus-5-5");

    const caps = await probeClaudeCapabilities(process.execPath, undefined, dir, ((_bin: string, _args: string[], opts: any) => {
      const { spawn } = require("node:child_process");
      return spawn(process.execPath, [fakeCli], opts);
    }) as any);
    expect(caps.probeSucceeded).toBe(true);
    expect(caps.models).toHaveLength(2);
  });

  it("B-10: answerBtw on opencode/* thread falls back to lightweight gateway model instead of 404 model_not_found", async () => {
    const receivedBodies: Array<{ url: string; model: string }> = [];
    const mockGw = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "lenny/claude-opus-5-5", protocol: "anthropic-messages" },
              { id: "lenny/gemini-2.5-flash", protocol: "google-generative-ai" },
              { id: "lenny/gpt-6-pro", protocol: "openai-responses" },
            ],
          }),
        );
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}") as { model?: string };
      if (body.model === "opencode/big-pickle") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "model_not_found", message: "Unknown model: opencode/big-pickle" } }));
        return;
      }
      receivedBodies.push({ url: req.url ?? "", model: body.model ?? "" });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/v1beta/models/gemini-2.5-flash:generateContent")) {
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "fallback-flash-ok" }] } }] }));
        return;
      }
      if (req.url === "/v1/responses") {
        res.end(JSON.stringify({ output_text: "responses-ok" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockGw.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockGw.close(() => resolve())));
    const gwUrl = `http://127.0.0.1:${(mockGw.address() as { port: number }).port}`;

    const makeCtx = (modelId: string) =>
      ({
        db: { thread: () => ({ threadId: "t-btw", modelId }) },
        engine: { items: () => [{ type: "user", text: "上下文" }] },
        control: { ownGatewayUrl: gwUrl },
      }) as unknown as Parameters<typeof answerBtw>[0];

    // Non-gateway opencode/* thread picks lightweight gateway model (gemini-2.5-flash)
    expect(await answerBtw(makeCtx("opencode/big-pickle"), "t-btw", { question: "这是什么?" })).toEqual({
      answer: "fallback-flash-ok",
    });
    expect(receivedBodies[0].url).toBe("/v1beta/models/gemini-2.5-flash:generateContent");

    // Gateway-hosted model continues using its exact endpoint
    expect(await answerBtw(makeCtx("lenny/gpt-6-pro"), "t-btw", { question: "gpt?" })).toEqual({
      answer: "responses-ok",
    });
    expect(receivedBodies[1]).toEqual({ url: "/v1/responses", model: "lenny/gpt-6-pro" });
  });

  it("B-11(1+2+3): kernel gateway accounts filtering, MCP authorized_idle on-demand reconnect, and unified errorEnvelope + 428 desktop hint", async () => {
    // 1. toHttpErrorPayload produces structured errorEnvelope for ZodError, 404, and 428 with clear desktop hint
    let zodErr: ZodError | undefined;
    try {
      z.object({ providerId: z.string().min(1) }).parse({});
    } catch (e) {
      zodErr = e as ZodError;
    }
    const zodPayload = toHttpErrorPayload(zodErr);
    expect(zodPayload.status).toBe(400);
    expect(zodPayload.body.code).toBe("VALIDATION_FAILED");
    expect(zodPayload.body.error).toContain("providerId");
    expect(zodPayload.body.errorEnvelope).toMatchObject({
      source: "kernel",
      status: 400,
      code: "VALIDATION_FAILED",
    });

    const gavelPayload = toHttpErrorPayload(Object.assign(Error("需要落槌确认：删除"), { status: 428, code: "GAVEL_REQUIRED" }));
    expect(gavelPayload.status).toBe(428);
    expect(gavelPayload.body.hint).toContain("桌面端");
    expect(gavelPayload.body.errorEnvelope).toMatchObject({
      source: "kernel",
      status: 428,
      code: "GAVEL_REQUIRED",
    });

    // 2. Live Kernel HTTP checks: GET /api/gateway/accounts?provider=codex, unknown capability 404 errorEnvelope, 428 GavelRequiredError on delete_trash_item & gateway_apikey_provider_delete
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const gwDir = makeTempDir("syn-b11-gw-");
    const gwState = path.join(gwDir, "state");
    const gwCfg = path.join(gwDir, "cfg");
    const gwLenny = path.join(gwDir, "lenny");
    for (const d of [gwState, gwCfg, gwLenny]) fs.mkdirSync(d, { recursive: true });
    const gw = await startGateway({
      dataDir: gwDir,
      stateDir: gwState,
      configHome: gwCfg,
      lennyHome: gwLenny,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      isolate: false,
    });
    cleanups.push(() => gw.close());
    const gwUrl = `http://127.0.0.1:${gw.port}`;
    const vault = new AccountVault({ dataDir: gwDir, stateDir: gwState });
    vault.upsert({ provider: "codex", accountId: "codex-a@example.test", on: true }, { access: "tok-a", expires: Date.now() + 3600_000 });
    vault.upsert({ provider: "codex", accountId: "codex-b@example.test", on: true }, { access: "tok-b", expires: Date.now() + 3600_000 });
    vault.upsert({ provider: "cursor", accountId: "cursor-c@example.test", on: true }, { access: "tok-c", expires: Date.now() + 3600_000 });
    vault.close();
    updateSelector(gwDir, (s) => {
      s.order.codex = ["codex-b@example.test", "codex-a@example.test"];
      s.strategy = { ...(s.strategy ?? {}), codex: "order" };
    });

    const kernelDir = makeTempDir("syn-b11-kernel-");
    vi.stubEnv("SYN_OWN_GATEWAY_URL", gwUrl);
    vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
    const kernel = await startKernel({ dataDir: kernelDir, port: 0, authToken: "tok-b11", disableAutoMagpie: true });
    cleanups.push(() => kernel.dispose());
    const authHeaders = { authorization: "Bearer tok-b11", "content-type": "application/json" };

    const codexRes = await fetch(`${kernel.baseUrl}/api/gateway/accounts?provider=codex`, { headers: authHeaders });
    expect(codexRes.status).toBe(200);
    const codexJson = (await codexRes.json()) as {
      accounts: Array<{ agent: string; email: string }>;
      recommendedOrder: string[];
      selectorPolicy: { strategy: string };
    };
    expect(codexJson.accounts.every((a) => a.agent === "codex")).toBe(true);
    expect(codexJson.recommendedOrder).toEqual(["codex-b@example.test", "codex-a@example.test"]);
    expect(codexJson.selectorPolicy.strategy).toBe("order");

    // Unknown capability -> 404 with errorEnvelope
    const unkRes = await fetch(`${kernel.baseUrl}/api/capabilities/no_such_cap/invoke`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ input: {} }),
    });
    expect(unkRes.status).toBe(404);
    const unkJson = (await unkRes.json()) as { error: string; code: string; errorEnvelope: { status: number; code: string } };
    expect(unkJson.error).toBe("Unknown capability");
    expect(unkJson.code).toBe("CAPABILITY_NOT_FOUND");
    expect(unkJson.errorEnvelope.status).toBe(404);

    // Bad Zod input on gateway_apikey_provider_delete -> 400 with structured errorEnvelope (NOT bare Bad Request)
    const badDelRes = await fetch(`${kernel.baseUrl}/api/capabilities/gateway_apikey_provider_delete/invoke`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ input: {} }),
    });
    expect(badDelRes.status).toBe(400);
    const badDelJson = (await badDelRes.json()) as { error: string; code: string; errorEnvelope: { status: number; code: string } };
    expect(badDelJson.code).toBe("VALIDATION_FAILED");
    expect(badDelJson.errorEnvelope.status).toBe(400);

    // Valid delete_trash_item & gateway_apikey_provider_delete without ticket -> 428 with ticket + hint + errorEnvelope, and CLI cannot confirm (403)
    const gavelRes = await fetch(`${kernel.baseUrl}/api/capabilities/delete_trash_item/invoke`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ input: { id: "trash-1" } }),
    });
    expect(gavelRes.status).toBe(428);
    const gavelJson = (await gavelRes.json()) as { code: string; hint: string; ticket: { id: string }; errorEnvelope: { status: number; code: string } };
    expect(gavelJson.code).toBe("GAVEL_REQUIRED");
    expect(gavelJson.hint).toContain("桌面端");
    expect(gavelJson.ticket.id).toBeTruthy();
    expect(gavelJson.errorEnvelope.status).toBe(428);

    // Desktop-only 428 confirmation boundary preserved
    const cliToken = readLocalCallerToken(kernelDir, "cli")!;
    const cliConfirmRes = await fetch(`${kernel.baseUrl}/api/gavel/${encodeURIComponent(gavelJson.ticket.id)}/confirm`, {
      method: "POST",
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(cliConfirmRes.status).toBe(403);

    // 3. McpHub authorized_idle on-demand reconnect/probe before call_tool (with Tier ③ verbatim payload)
    let callCount = 0;
    let initCount = 0;
    let forceDropFirstCall = false;
    const mcpSrv = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const msg = JSON.parse(raw || "{}") as { id?: number; method?: string; params?: { name?: string } };
      if (msg.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === "initialize") {
        initCount++;
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `sess-${initCount}` });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `sess-${initCount}` });
      if (msg.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping" }] } }));
        return;
      }
      if (msg.method === "tools/call") {
        callCount++;
        if (callCount === 1 && initCount === 1 && forceDropFirstCall) {
          req.socket.destroy();
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong-token-verbatim" }] } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
    await new Promise<void>((resolve) => mcpSrv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => mcpSrv.close(() => resolve())));
    const mcpPort = (mcpSrv.address() as { port: number }).port;

    const mcpRoot = makeTempDir("syn-b11-mcp-");
    const mcpState = path.join(mcpRoot, "state");
    fs.mkdirSync(mcpState, { recursive: true });
    const hub = new McpHub(mcpRoot, 5000, 5000, 5000, undefined, { stateDir: mcpState, dataDir: mcpRoot });
    cleanups.push(() => hub.close());
    hub.upsertService({ id: "remote-svc", name: "Remote", transport: "http", url: `http://127.0.0.1:${mcpPort}/mcp`, enabled: true });
    hub.setServiceSecrets("remote-svc", { headers: { Authorization: "Bearer mcp-secret-123" } });

    expect(hub.connections().find((c) => c.id === "remote-svc")?.status).toBe("authorized_idle");
    const reply = await hub.rpcHub({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "call_tool", arguments: { name: "remote-svc__ping", arguments: {} } },
    });
    expect(initCount).toBe(1);
    expect(callCount).toBe(1);
    expect(reply).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "pong-token-verbatim" }] },
    });
    expect(hub.connections().find((c) => c.id === "remote-svc")?.status).toBe("connected");
  });
});
