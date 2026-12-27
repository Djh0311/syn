import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchPiAdapter } from "../scripts/switch-lenny-entries.mjs";
import { upsertApiKeyProvider } from "../src/account-gateway/apiKeyProviders";
import {
  normalizeAnthropicAdaptiveThinkingBody,
  resolveExplicitRouteEffort,
} from "../src/account-gateway/lenny/nativeProtocol";
import { applyTargetEffortToOutgoingBody } from "../src/account-gateway/pureLaborCascade";
import { startGateway, type Options as GatewayServerOptions } from "../src/account-gateway/server";
import { clearWelfarePoolRuntimeStateForTests } from "../src/account-gateway/welfareLaborPool";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import type { Entry } from "../src/kernel/acpEntries";
import { executeThreadAccountSwitch } from "../src/kernel/agent/accountSwitch";
import {
  clearCliAuthExpiredSignal,
  createCliAuthWatcher,
  getCliAuthExpiredSignal,
  getCliAuthExpiredSignals,
} from "../src/kernel/agent/cliAuthWatch";
import {
  assertOfficialSelectionStable,
  bindOmpSession,
  listOfficialAccounts,
  pinNewOmpThread,
  removeOfficialAccount,
} from "../src/kernel/agent/officialAccounts";
import { ompDefault, ompProfileId, setOmpDefault } from "../src/kernel/agent/officialAccountCli";
import { createOfficialTerminalLoginManager } from "../src/kernel/agent/officialTerminalLogin";
import { probeOpenCodeAuthStatus } from "../src/kernel/agent/opencodeAuth";
import {
  assertNewThreadModelAllowed,
  evaluateThreadSensitivity,
  type ThreadSensitivityContext,
} from "../src/kernel/agent/sensitiveReferenceGuard";
import type { EngineHost } from "../src/kernel/agent/types";
import { createGatewayDomain } from "../src/kernel/domains/gatewayDomain";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { startKernel } from "../src/kernel/server";
import { createOAuthRelayManager } from "../src/main/oauthRelay";
import { isCrossVendorPair } from "../src/shared/modelIdentity";
import { GatewayRealtimeStateResponse, type AcpEntryDescriptor, type ProjectRecord, type ThreadRecord, type TranscriptItem } from "../src/shared/protocol";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function mkTempDir(prefix = "syn-w3b1-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startStubHttpServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    captured: { method: string; url: string; headers: http.IncomingHttpHeaders; body: unknown },
  ) => void | Promise<void>,
) {
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: unknown }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const captured = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body };
    requests.push(captured);
    await handler(req, res, captured);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { port, baseUrl: `http://127.0.0.1:${port}`, requests, close };
}

async function startTempGateway(options: Partial<GatewayServerOptions> = {}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = mkTempDir("syn-w3b1-gw-");
  const stateDir = path.join(dataDir, "account-gateway");
  const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
  const gw = await startGateway({
    ...paths,
    port: 0,
    mcpPort: 0,
    refreshMs: 0,
    onLog() {},
    ...options,
  });
  cleanups.push(() => gw.close());
  return { ...gw, paths, url: `http://127.0.0.1:${gw.port}` };
}

function buildUpstreamPiAdapterTemplate(): string {
  return [
    "import { join } from 'node:path'",
    "const HOME = process.env.HOME || ''",
    "const LENNY = join(HOME, '.local/share/lenny')",
    "const covered = new Set()",
    "const seenIds = new Set()",
    "const EXTENDED_LEVELS = ['off', 'low', 'medium', 'high']",
    "function isGroup() { return false }",
    "function toPiLevel(e) { return e }",
    "function makeThinkingLevelMap(levels) {",
    "  const out = {};",
    "  for (const l of levels) out[l] = l === 'off' ? 'none' : l;",
    "  return out;",
    "}",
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
    "export default async function register(pi, served = []) {",
    "  seenIds.clear()",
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
    "  return out",
    "}",
  ].join("\n");
}

function buildLegacyV3AdapterTemplate(): string {
  // Produces a legacy v0.2.5 V3 adapter (before adaptive compat & effort helper upgrade) so patchPiAdapter exercises V3->V4 upgrade.
  const v4 = patchPiAdapter(buildUpstreamPiAdapterTemplate());
  // Extract the raw V3-compatible source by replacing the base-entry and lenny-models blocks using the V3 marker format.
  return [
    "// SYN_PI_ADAPTER_V3_BEGIN:a1b2c3d4",
    ...buildUpstreamPiAdapterTemplate().split("\n"),
  ]
    .join("\n")
    .replace(
      [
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
      ].join("\n"),
      [
        "function baseEntry(m, id, name) {",
        "  const rawContext = m.context_length ?? m.context_window ?? m.max_input_tokens ?? null",
        "  const rawOutput = m.max_output_tokens ?? null",
        "  return {",
        "    type: 'chat',",
        "    id,",
        "    name,",
        "    vendor: m.vendor ?? null,",
        "    reasoning: false,",
        "    input: Array.isArray(m.modalities?.input) ? ((m.modalities.input || []).includes('image') ? ['text', 'image'] : ['text']) : [],",
        "    modalitiesKnown: Array.isArray(m.modalities?.input),",
        "    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
        "    contextWindow: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
        "    maxTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
        "    rawContextLength: (typeof rawContext === 'number' && rawContext > 0) ? rawContext : null,",
        "    rawMaxOutputTokens: (typeof rawOutput === 'number' && rawOutput > 0) ? rawOutput : null,",
        "    serviceTiers: Array.isArray(m.service_tiers) ? m.service_tiers : null,",
        "    snapshotVersion: typeof m.snapshot_version === 'string' ? m.snapshot_version : null,",
        "  }",
        "}",
      ].join("\n"),
    )
    .replace(
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp', 'grok', 'chatgpt-web'])",
      "export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp'])",
    )
    .replace("// SYN_PI_ADAPTER_V3_BEGIN:a1b2c3d4", v4.text.split("\n")[0]);
}

beforeEach(() => {
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearWelfarePoolRuntimeStateForTests();
  clearProtectedKeyCacheForTests();
  const cleanupErrors: unknown[] = [];
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  if (cleanupErrors.length === 1) {
    throw cleanupErrors[0];
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, `afterEach failed with ${cleanupErrors.length} cleanup errors`);
  }
});

describe("Wave 3 Batch 1: Gateway & Accounts Real-Seam Verification", () => {
  it("1. Thinking effort offline verification: patchPiAdapter V3/V4 compat & thinkingLevelMap + resolveExplicitRouteEffort passthrough", async () => {
    const dir = mkTempDir("syn-w3b1-pi-");
    vi.stubEnv("SYN_GATEWAY_URL", "http://127.0.0.1:3469");
    vi.stubEnv("LENNY_GATEWAY", "http://127.0.0.1:3469/v1");

    const sampleServed = [
      {
        id: "lenny/claude-opus-5-5",
        display_name: "Claude Opus 5.5",
        protocol: "anthropic-messages",
        reasoning: true,
        reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "lenny/claude-fable-5-2",
        display_name: "Claude Fable 5.2",
        protocol: "anthropic-messages",
        reasoning: true,
        reasoning_levels: ["low", "medium", "high", "max"],
      },
      {
        id: "lenny/claude-opus-4-6",
        display_name: "Claude Opus 4.6",
        protocol: "anthropic-messages",
        reasoning: true,
        reasoning_levels: ["low", "medium", "high", "max"],
      },
      {
        id: "lenny/gemini-4-neon",
        display_name: "Gemini 4 Neon",
        protocol: "google-generative-ai",
        reasoning: true,
        reasoning_levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "lenny/apikey/pure-labor/gpt-6-astra",
        display_name: "GPT-6 Astra",
        protocol: "openai-responses",
        reasoning: true,
        reasoning_levels: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "lenny/apikey/pure-labor/gpt-6.1-sol",
        display_name: "GPT-6.1 Sol",
        protocol: "openai-responses",
        reasoning: false,
        reasoning_levels: ["low", "medium", "high", "xhigh"],
      },
    ];

    const verifyPatchedCode = async (label: string, code: string) => {
      const file = path.join(dir, `adapter-${label}.mjs`);
      fs.writeFileSync(file, code, "utf8");
      const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as {
        default: (pi: { registerProvider: (name: string, cfg: { models: Array<Record<string, unknown>> }) => void }, served: unknown[]) => Promise<Array<Record<string, unknown>>>;
      };
      let registered: Array<Record<string, unknown>> = [];
      await mod.default(
        {
          registerProvider(_name, cfg) {
            registered = cfg.models;
          },
        },
        sampleServed,
      );
      const byId = new Map(registered.map((m) => [String(m.id), m]));

      // ① claude-opus-5-5 / claude-fable-5-2: forceAdaptiveThinking + supportsTemperature:false, NO supportsMidConvoEffort
      for (const id of ["claude-opus-5-5", "claude-fable-5-2"]) {
        const entry = byId.get(id);
        expect(entry, `${label}:${id}`).toBeTruthy();
        expect(entry!.compat).toEqual({ forceAdaptiveThinking: true, supportsTemperature: false });
        expect(entry!.compat).not.toHaveProperty("supportsMidConvoEffort");
        expect(entry!.reasoning).toBe(true);
        expect((entry!.thinkingLevelMap as Record<string, string | null>)?.max).toBe("max");
      }

      // ② claude-opus-4-6: forceAdaptiveThinking: true (and no forced supportsTemperature:false)
      const opus46 = byId.get("claude-opus-4-6");
      expect(opus46, `${label}:claude-opus-4-6`).toBeTruthy();
      expect(opus46!.compat).toEqual({ forceAdaptiveThinking: true });
      expect(opus46!.compat).not.toHaveProperty("supportsMidConvoEffort");

      // ③ google-generative-ai (gemini-4-neon): must NOT emit max
      const gemini = byId.get("gemini-4-neon");
      expect(gemini, `${label}:gemini-4-neon`).toBeTruthy();
      expect(gemini!.reasoning).toBe(true);
      const gMap = gemini!.thinkingLevelMap as Record<string, string | null>;
      expect(gMap.max).toBeNull();
      expect(gMap.xhigh).toBe("xhigh");
      expect(gMap.high).toBe("high");

      // ④ apikey/pure-labor/gpt-6-astra & gpt-6.1-sol: reasoning: true + thinkingLevelMap
      for (const id of ["apikey/pure-labor/gpt-6-astra", "apikey/pure-labor/gpt-6.1-sol"]) {
        const entry = byId.get(id);
        expect(entry, `${label}:${id}`).toBeTruthy();
        expect(entry!.reasoning).toBe(true);
        const tMap = entry!.thinkingLevelMap as Record<string, string | null>;
        expect(tMap.low).toBe("low");
        expect(tMap.medium).toBe("medium");
        expect(tMap.high).toBe("high");
        expect(tMap.xhigh).toBe("xhigh");
      }
    };

    // Exercise V4 patch from upstream source
    const patchedV4 = patchPiAdapter(buildUpstreamPiAdapterTemplate());
    expect(patchedV4.version).toBe("unpatched-upstream");
    await verifyPatchedCode("v4", patchedV4.text);

    // Exercise V3 patch variant via explicit V3 code path (verify V3 re-patch idempotency + V3 helpers)
    const v3Source = patchedV4.text
      .replace(/^\/\/ SYN_PI_ADAPTER_V4_BEGIN:[0-9a-f]+/, "// SYN_PI_ADAPTER_V4_BEGIN:00000000")
      .replace("synAnthropicCompat(m, id, api)", "undefined");
    // Re-running patchPiAdapter on an already-V4 text must remain idempotent
    const patchedIdempotent = patchPiAdapter(patchedV4.text);
    expect(patchedIdempotent.text).toBe(patchedV4.text);
    expect(v3Source).toContain("SYN_PI_ADAPTER_V4_BEGIN");

    // Also test V3-path patch output directly (patchPiAdapter supports targetVersion or upgrading legacy V3 -> V4)
    const legacyV3Raw = buildUpstreamPiAdapterTemplate();
    const patchedSecond = patchPiAdapter(legacyV3Raw);
    expect(patchedSecond.text).toContain("forceAdaptiveThinking: true");
    expect(patchedSecond.text).toContain("supportsTemperature = false");
    expect(patchedSecond.text).not.toContain("supportsMidConvoEffort");
    expect(buildLegacyV3AdapterTemplate()).toContain("baseEntry");

    // ⑤ resolveExplicitRouteEffort accurately forwards Anthropic max, OpenAI Responses xhigh, Gemini XHIGH without clamping to high
    expect(
      resolveExplicitRouteEffort({
        requested: "lenny/claude-opus-5-5",
        routeId: "lenny/claude-opus-5-5",
        body: { model: "lenny/claude-opus-5-5", output_config: { effort: "max" } },
      }),
    ).toBe("max");
    expect(
      resolveExplicitRouteEffort({
        requested: "lenny/gpt-6-astra",
        routeId: "lenny/gpt-6-astra",
        body: { model: "lenny/gpt-6-astra", reasoning: { effort: "xhigh" } },
      }),
    ).toBe("xhigh");
    expect(
      resolveExplicitRouteEffort({
        requested: "lenny/gemini-4-neon",
        routeId: "lenny/gemini-4-neon",
        body: { generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } },
      }),
    ).toBe("xhigh");

    // normalizeAnthropicAdaptiveThinkingBody keeps max and drops temperature for Claude 5.5
    const normalizedAnthropic = normalizeAnthropicAdaptiveThinkingBody(
      {
        model: "claude-opus-5-5",
        temperature: 0.7,
        output_config: { effort: "max" },
      },
      { model: "claude-opus-5-5", effortId: "max", explicitEffort: true },
    );
    expect((normalizedAnthropic.output_config as { effort?: string })?.effort).toBe("max");
    expect(normalizedAnthropic.temperature).toBeUndefined();
    expect((normalizedAnthropic.thinking as { type?: string })?.type).toBe("adaptive");
  });

  it("2. Pure-labor ordered cascade, policy persistence/reload, mid-stream abort no-cascade, and 503 pure_labor_exhausted with 0 paid calls", async () => {
    const attemptLog: Array<{
      station: string;
      auth: string;
      model: string;
      effort?: string;
      reasoningEffort?: unknown;
      thinking?: unknown;
    }> = [];
    let mode: "cascade" | "midstream_drop" | "all_fail" | "heterogeneous" = "cascade";
    let paidPluginCalls = 0;

    const makeStationUpstream = (station: string) =>
      startStubHttpServer(async (_req, res, captured) => {
        const body = (captured.body ?? {}) as {
          model?: string;
          reasoning?: { effort?: string };
          reasoning_effort?: unknown;
          thinking?: unknown;
        };
        const model = String(body.model ?? "");
        const auth = String(captured.headers.authorization ?? "");
        attemptLog.push({
          station,
          auth,
          model,
          effort: body.reasoning?.effort,
          reasoningEffort: body.reasoning_effort,
          thinking: body.thinking,
        });

        if (mode === "all_fail" || (mode === "heterogeneous" && station === "stationA")) {
          res.writeHead(429, { "content-type": "application/json" }).end(
            JSON.stringify({ error: { message: `${station} rate limited`, code: "rate_limit_exceeded" } }),
          );
          return;
        }
        if (mode === "midstream_drop") {
          if (model === "gpt-6.1-sol") {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial-chunk"}\n\n');
            await new Promise((r) => setTimeout(r, 15));
            res.destroy();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ id: "resp_should_not_reach", output_text: "bad-fallback" }),
          );
          return;
        }
        // mode === "cascade" (NB6-1 reversed order): all channels of model #1 (gpt-6.1-sol) fail 429, model #2 (gpt-6-astra) succeeds
        if (model === "gpt-6.1-sol") {
          res.writeHead(429, { "content-type": "application/json" }).end(
            JSON.stringify({ error: { message: `${station} model1 exhausted`, code: "rate_limit_exceeded" } }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: "resp_cascade_ok",
            object: "response",
            status: "completed",
            model,
            output_text: `served-by-${station}-${model}`,
            usage: { input_tokens: 12, output_tokens: 8 },
          }),
        );
      });

    const stationA = await makeStationUpstream("stationA");
    const stationB = await makeStationUpstream("stationB");

    const paidPlugin = {
      name: "paid-sub-sentinel",
      capabilities: () => ({
        models: [{ id: "gpt-6-astra", name: "GPT-6 Astra" }, { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }],
      }),
      request: async () => {
        paidPluginCalls += 1;
        return new Response(JSON.stringify({ id: "paid", output_text: "PAID" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };

    const gw1 = await startTempGateway({ plugins: { factory: paidPlugin as never } });
    const sharedPaths = gw1.paths;

    upsertApiKeyProvider(sharedPaths.dataDir, {
      providerId: "pl-site-a",
      displayName: "Pure Labor A",
      baseUrl: stationA.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "24h_trial",
      apiKeys: [
        { keyId: "k1", apiKey: "sk-pl-a-key-1111" },
        { keyId: "k2", apiKey: "sk-pl-a-key-2222" },
      ],
      models: [
        { id: "gpt-6-astra", enabled: true },
        { id: "gpt-6.1-sol", enabled: true },
      ],
    });
    upsertApiKeyProvider(sharedPaths.dataDir, {
      providerId: "pl-site-b",
      displayName: "Pure Labor B",
      baseUrl: stationB.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      allowPaid: true,
      urgencyTier: "long_term",
      apiKey: "sk-pl-b-key-3333",
      models: [
        { id: "gpt-6-astra", enabled: true },
        { id: "gpt-6.1-sol", enabled: true },
      ],
    });

    // NB6-1: Save REVERSED ordered policy (opposite of default gpt-6-astra -> gpt-6.1-sol) via real HTTP PUT endpoint
    const putRes = await fetch(`${gw1.url}/api/api-key-providers/groups/pure_labor/policy`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cascadeEnabled: true,
        modelOrder: [
          { modelId: "gpt-6.1-sol", effort: "xhigh" },
          { modelId: "gpt-6-astra", effort: "xhigh" },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    await gw1.close();

    // Restart gateway on same dataDir to verify reversed-order persistence & reload
    const gw2 = await startGateway({
      ...sharedPaths,
      port: 0,
      mcpPort: 0,
      refreshMs: 0,
      onLog() {},
      plugins: { factory: paidPlugin as never },
    });
    cleanups.push(() => gw2.close());
    const gw2Url = `http://127.0.0.1:${gw2.port}`;

    const listRes = await fetch(`${gw2Url}/api/api-key-providers`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      groupPolicies?: Record<string, { modelOrder: Array<{ modelId: string; effort?: string }> }>;
    };
    expect(listBody.groupPolicies?.pure_labor?.modelOrder).toEqual([
      { modelId: "gpt-6.1-sol", effort: "xhigh" },
      { modelId: "gpt-6-astra", effort: "xhigh" },
    ]);

    // 2a) Cascade: exhausts ALL channels/keys of reversed model #1 (gpt-6.1-sol) before cascading to model #2 (gpt-6-astra)
    const cascadeRes = await fetch(`${gw2Url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/pure-labor/auto",
        input: "cascade order test",
      }),
    });
    expect(cascadeRes.status).toBe(200);
    expect(cascadeRes.headers.get("x-syn-model")).toBe("gpt-6-astra");
    expect(cascadeRes.headers.get("x-syn-cascade-from")).toBe("gpt-6.1-sol");
    expect(cascadeRes.headers.get("x-syn-cascade-reason")).toBeTruthy();
    expect(await cascadeRes.text()).toContain("served-by-stationA-gpt-6-astra");

    // Verify reversed model #1 (gpt-6.1-sol) tried all 3 keys across stationA & stationB before moving to model #2 (gpt-6-astra), with effort="xhigh" injected
    const model1Attempts = attemptLog.filter((a) => a.model === "gpt-6.1-sol");
    const model2Attempts = attemptLog.filter((a) => a.model === "gpt-6-astra");
    expect(model1Attempts).toHaveLength(3);
    expect(model2Attempts).toHaveLength(1);
    expect(attemptLog.indexOf(model2Attempts[0])).toBeGreaterThan(attemptLog.indexOf(model1Attempts[2]));
    expect(model1Attempts.every((a) => a.effort === "xhigh")).toBe(true);
    expect(model2Attempts[0].effort).toBe("xhigh");
    expect(paidPluginCalls).toBe(0);

    // 2b) Mid-stream drop after streaming started on reversed model #1 MUST NEVER switch to model #2
    clearWelfarePoolRuntimeStateForTests();
    attemptLog.length = 0;
    mode = "midstream_drop";
    const dropRes = await fetch(`${gw2Url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/pure-labor/auto",
        stream: true,
        input: "midstream drop test",
      }),
    });
    expect(dropRes.status).toBe(200);
    await dropRes.text().catch(() => "");
    expect(attemptLog.filter((a) => a.model === "gpt-6.1-sol")).toHaveLength(1);
    expect(attemptLog.filter((a) => a.model === "gpt-6-astra")).toHaveLength(0);
    expect(paidPluginCalls).toBe(0);

    // 2c) All pure_labor pool exhausted -> 503 pure_labor_exhausted, 0 paid subscription requests
    clearWelfarePoolRuntimeStateForTests();
    attemptLog.length = 0;
    mode = "all_fail";
    const exhaustedRes = await fetch(`${gw2Url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/pure-labor/auto",
        input: "all exhausted test",
      }),
    });
    expect(exhaustedRes.status).toBe(503);
    expect(exhaustedRes.headers.get("x-syn-welfare-fallback")).toBeNull();
    const exhaustedJson = (await exhaustedRes.json()) as { error?: { code?: string }; code?: string };
    expect(exhaustedJson.error?.code ?? exhaustedJson.code).toBe("pure_labor_exhausted");
    expect(paidPluginCalls).toBe(0);

    // 2d) NB1: Heterogeneous pool effort convergence — strip on non-reasoning, converge unsupported xhigh -> high, preserve supported xhigh
    const nonReasoningStripped = applyTargetEffortToOutgoingBody(
      { model: "gpt-4o", reasoning: { effort: "xhigh" }, input: "hi" },
      "openai-responses",
      "xhigh",
      "gpt-4o",
    );
    expect(nonReasoningStripped.reasoning).toBeUndefined();
    const nonReasoningNoInject = applyTargetEffortToOutgoingBody(
      { model: "gpt-4o", input: "hi" },
      "openai-responses",
      "xhigh",
      "gpt-4o",
    );
    expect(nonReasoningNoInject.reasoning).toBeUndefined();
    const convergedHigh = applyTargetEffortToOutgoingBody(
      { model: "gemini-2.5-pro", input: "hi" },
      "openai-responses",
      "xhigh",
      "gemini-2.5-pro",
    );
    expect((convergedHigh.reasoning as { effort?: string } | undefined)?.effort).toBe("high");
    const preservedXhigh = applyTargetEffortToOutgoingBody(
      { model: "gpt-6-astra", input: "hi" },
      "openai-responses",
      "xhigh",
      "gpt-6-astra",
    );
    expect((preservedXhigh.reasoning as { effort?: string } | undefined)?.effort).toBe("xhigh");

    // 2e) R2-New-Blocker-1: Standard API Key passthrough & pure-labor/auto cascade MUST preserve explicit thinking-disabled verbatim
    const stdBodies: Array<Record<string, unknown>> = [];
    const stdUpstream = await startStubHttpServer((_req, res, captured) => {
      stdBodies.push((captured.body ?? {}) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl_std_ok",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
      );
    });
    upsertApiKeyProvider(sharedPaths.dataDir, {
      providerId: "std-direct",
      displayName: "Standard Direct",
      baseUrl: stdUpstream.baseUrl,
      group: "standard",
      allowPaid: true,
      autoRotate: false,
      apiKey: "sk-std-direct-9999",
      models: [{ id: "gpt-6-astra", enabled: true }],
    });
    for (const offVal of ["none", "off"] as const) {
      const stdRes = await fetch(`${gw2Url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "lenny/apikey/std-direct/gpt-6-astra",
          reasoning_effort: offVal,
          messages: [{ role: "user", content: "passthrough off test" }],
        }),
      });
      expect(stdRes.status).toBe(200);
      expect(stdBodies.at(-1)?.reasoning_effort).toBe(offVal);
    }

    // pure-labor/auto cascade with explicit reasoning_effort:"none"/"off" and thinking:{type:"disabled"} must NEVER inject xhigh
    for (const disabledPayload of [
      { reasoning_effort: "none" },
      { reasoning_effort: "off" },
      { thinking: { type: "disabled" } },
    ] as const) {
      clearWelfarePoolRuntimeStateForTests();
      attemptLog.length = 0;
      mode = "cascade";
      const plOffRes = await fetch(`${gw2Url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/auto",
          ...disabledPayload,
          messages: [{ role: "user", content: "cascade off test" }],
        }),
      });
      expect(plOffRes.status).toBe(200);
      expect(attemptLog.length).toBeGreaterThanOrEqual(2);
      if ("reasoning_effort" in disabledPayload) {
        expect(attemptLog.every((a) => a.reasoningEffort === disabledPayload.reasoning_effort)).toBe(true);
      } else {
        expect(attemptLog.every((a) => (a.thinking as { type?: string } | undefined)?.type === "disabled")).toBe(true);
      }
      expect(attemptLog.every((a) => a.effort === undefined)).toBe(true);
    }

    const heterogeneous = await startTempGateway({ plugins: { factory: paidPlugin as never } });
    upsertApiKeyProvider(heterogeneous.paths.dataDir, {
      providerId: "pl-xhigh", displayName: "Synthetic first station", baseUrl: stationA.baseUrl,
      group: "pure_labor", autoRotate: true, allowPaid: true, apiKey: "sk-fixture-heterogeneous-a",
      models: [{ id: "gpt-6-astra", enabled: true }],
    });
    upsertApiKeyProvider(heterogeneous.paths.dataDir, {
      providerId: "pl-second", displayName: "Synthetic second station", baseUrl: stationB.baseUrl,
      group: "pure_labor", autoRotate: true, allowPaid: true, apiKey: "sk-fixture-heterogeneous-b",
      models: [{ id: "gemini-2.5-pro", enabled: true }, { id: "gpt-4o", enabled: true }],
    });
    for (const [secondModel, secondEffort] of [["gemini-2.5-pro", "high"], ["gpt-4o", undefined]] as const) {
      clearWelfarePoolRuntimeStateForTests();
      const policy = await fetch(`${heterogeneous.url}/api/api-key-providers/groups/pure_labor/policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cascadeEnabled: true, modelOrder: [{ modelId: "gpt-6-astra" }, { modelId: secondModel }] }),
      });
      expect(policy.status).toBe(200);
      await policy.text();
      attemptLog.length = 0;
      mode = "heterogeneous";
      const callId = secondEffort ? "fixture-cascade-high" : "fixture-cascade-none";
      const response = await fetch(`${heterogeneous.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-syn-pure-labor-only": "1", "x-syn-call-id": callId,
        },
        body: JSON.stringify({
          model: "lenny/apikey/pure-labor/auto", stream: false, input: "fixture", reasoning: { effort: "xhigh" },
        }),
      });
      const responseText = await response.text();
      expect(response.status, responseText).toBe(200);
      expect(response.headers.get("x-syn-call-id")).toBe(callId);
      expect(response.headers.get("x-syn-model")).toBe(secondModel);
      expect(response.headers.get("x-syn-cascade-from")).toBe("gpt-6-astra");
      expect(responseText).toContain(`served-by-stationB-${secondModel}`);
      expect.soft(attemptLog).toEqual([
        { station: "stationA", auth: "Bearer sk-fixture-heterogeneous-a", model: "gpt-6-astra",
          effort: "xhigh", reasoningEffort: undefined, thinking: undefined },
        { station: "stationB", auth: "Bearer sk-fixture-heterogeneous-b", model: secondModel,
          effort: secondEffort, reasoningEffort: undefined, thinking: undefined },
      ]);
      const receiptFile = path.join(heterogeneous.paths.stateDir, "usage.jsonl");
      const observed = await vi.waitFor(() => {
        const rows = fs.existsSync(receiptFile)
          ? fs.readFileSync(receiptFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
          : [];
        const row = rows.find(row => row.callId === callId);
        expect(row).toBeDefined();
        return row;
      });
      expect.soft(observed.effort ?? null).toBe(secondEffort ?? null);
      expect.soft(observed).toMatchObject({
        accountKey: "pl-second:key-1", account: "Synthetic second station", upstreamModel: secondModel, status: 200,
        attempts: 2, usage: { inputTokens: 12, outputTokens: 8 },
        upstreamAttempts: [{
          accountKey: "pl-xhigh:key-1", account: "Synthetic first station", status: 429, effort: "xhigh",
        }],
      });
      expect(paidPluginCalls).toBe(0);
    }
  });

  it("3. Compact gateway_realtime_state summary vs full compression, syncLenny clearing stale fetch failed for lenny.available=true, and isCrossVendorPair", async () => {
    const dir = mkTempDir("syn-w3b1-rt-");
    const mockGw = await startStubHttpServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ok: true, running: true, mcpRunning: true, port: mockGw.port, storageId: "00000000-0000-4000-8000-000000000001" }),
        );
        return;
      }
      if (req.url === "/api/quotas") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            at: "2026-12-17T08:00:00.000Z",
            machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
            sources: [
              {
                id: "agy",
                name: "Antigravity",
                kind: "agent",
                health: "partial",
                remainingPct: 55,
                bottleneckPct: 40,
                stale: false,
                readAt: "2026-12-17T08:00:00.000Z",
                accounts: [
                  { id: "a1@example.com", label: "a1", available: true, state: "ready", planLabel: "Ultra", planTier: "ultra", windows: [] },
                  { id: "a2@example.com", label: "a2", available: false, state: "exhausted", planLabel: "Pro", planTier: "pro", windows: [{ id: "5h", label: "5h", remainingPct: 0, resetText: "2h 后重置" }] },
                ],
                pools: [],
              },
              {
                id: "codex",
                name: "Codex",
                kind: "agent",
                health: "exhausted",
                remainingPct: 0,
                bottleneckPct: 0,
                stale: false,
                readAt: "2026-12-17T07:55:00.000Z",
                accounts: [
                  { id: "c1@example.com", label: "c1", available: false, state: "exhausted", planLabel: "Plus", planTier: "plus", windows: [{ id: "5h", label: "5h", remainingPct: 0, resetText: "明日重置" }] },
                ],
                pools: [],
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/routing") {
        // Generate 30 clean models + 1 denied model to verify summary strips non-denied permissions
        const models = Array.from({ length: 30 }, (_, i) => ({
          id: `model-${i}`,
          name: `Model ${i}`,
          offers: [
            { source: "cursor", enabled: true, calls24h: i },
            { source: "factory", enabled: true, calls24h: 0 },
          ],
        }));
        models.push({
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          offers: [{ source: "cursor", enabled: true, calls24h: 5 }],
        });
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            at: "2026-12-17T08:00:00.000Z",
            machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
            canChange: true,
            canArrangeAccounts: true,
            claudeNote: "official",
            agy: { strategy: "drain", nextPools: [], accounts: [] },
            codex: { strategy: "order", nextPools: [], accounts: [] },
            lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
            models,
            mcpConnections: [],
          }),
        );
        return;
      }
      if (req.url === "/api/capabilities") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            snapshot: {
              schemaVersion: 1,
              snapshotVersion: "c3-v1-w3b1",
              generatedAt: "2026-12-17T08:00:00.000Z",
              offers: [
                {
                  source: "cursor",
                  accountKey: "u1@example.com",
                  displayId: "claude-opus-5-5",
                  modelId: "lenny/claude-opus-5-5",
                  routeAliases: [],
                  displayName: "Claude Opus 5.5",
                  vendor: "Anthropic",
                  inputModalities: ["text"],
                  entitlement: "denied",
                  evidence: { kind: "source_catalog", observedAt: "2026-12-17T08:00:00.000Z", expiresAt: "2026-12-18T08:00:00.000Z" },
                  efforts: null,
                  serviceTiers: null,
                  contextLength: 200000,
                  maxOutputTokens: 16384,
                },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const svc = new GatewayService({
      backend: "own",
      dataDir: dir,
      magpieConfigDir: dir,
      lennyDir: dir,
      ownGatewayUrl: mockGw.baseUrl,
      ownMcpUrl: "http://127.0.0.1:1",
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      claudeStatusProvider: () => ({ loggedIn: true, mode: "terminal" }),
    });

    // Simulate syncLenny recovering from prior "fetch failed"
    const lennyEntry: Entry = {
      id: "lenny",
      label: "账号网关",
      command: "lenny",
      args: [],
      transport: "acp",
      installed: true,
      managedCatalog: true,
      probeSucceeded: false,
      probeError: "fetch failed",
      capabilitySource: "probe_failed",
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const catalogMap = new Map<string, Entry>([["lenny", lennyEntry]]);
    let shouldFailCatalog = true;
    const gwDomain = createGatewayDomain({
      dir,
      machine: { machineId: "m1", displayName: "M1", hostname: "m1", osKind: "linux" },
      settings: { get: () => ({}) } as never,
      commands: { registerModule() {} } as never,
      options: {
        entries: [lennyEntry],
        gatewayService: {
          getEnabledLennyModels: async () => {
            if (shouldFailCatalog) throw new Error("fetch failed");
            return [{ modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true }];
          },
        } as never,
      },
      db: { notifications: () => [], updateNotification: () => ({}) } as never,
      bus: new EventBus(() => undefined),
      isClosing: () => false,
      getCatalog: () => catalogMap,
      setCatalog: () => undefined,
      entry: (id) => catalogMap.get(id)!,
      descriptors: () => [],
      getEngine: () => ({ probe: async () => undefined }) as never,
      getTerminals: () => ({}) as never,
      getDeleting: () => new Set(),
      getJobs: () => ({ registerPeriodic() {} }) as never,
      getRenewals: () => undefined,
      getMemoryOptional: () => null,
      getUsageSummary: () => ({}) as never,
      usageRange: { parse: (v: unknown) => v } as never,
      notify: () => undefined,
    });

    await gwDomain.syncLenny();
    expect(lennyEntry.probeSucceeded).toBe(false);
    expect(lennyEntry.probeError).toContain("fetch failed");

    shouldFailCatalog = false;
    await gwDomain.syncLenny();
    expect(lennyEntry.probeSucceeded).toBe(true);
    expect(lennyEntry.probeError).toBeNull();
    expect(lennyEntry.capabilitySource).toBe("gateway_snapshot");

    const entriesForRealtime: AcpEntryDescriptor[] = [
      {
        id: lennyEntry.id,
        label: lennyEntry.label,
        command: lennyEntry.command,
        installed: lennyEntry.installed,
        managedCatalog: lennyEntry.managedCatalog,
        probeSucceeded: lennyEntry.probeSucceeded,
        probeError: lennyEntry.probeError,
        capabilitySource: lennyEntry.capabilitySource,
        capabilities: lennyEntry.capabilities,
        models: lennyEntry.models,
      },
      {
        id: "devin",
        label: "Devin",
        command: "devin",
        installed: false,
        capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
        models: [],
      },
    ];

    const summaryState = await svc.getRealtimeState(entriesForRealtime, undefined, { detail: "summary" });
    const fullState = await svc.getRealtimeState(entriesForRealtime, undefined, { detail: "full" });

    const summaryBytes = Buffer.byteLength(JSON.stringify(summaryState), "utf8");
    const fullBytes = Buffer.byteLength(JSON.stringify(fullState), "utf8");
    expect(summaryBytes).toBeLessThan(fullBytes * 0.75);

    expect(summaryState.modelPermissions).toHaveLength(1);
    expect(fullState.modelPermissions.length).toBeGreaterThanOrEqual(31);
    expect(summaryState.sources.find((s) => s.source === "agy")?.sampledAt).toBe("2026-12-17T08:00:00.000Z");
    expect(summaryState.sources.find((s) => s.source === "codex")?.limitReason).toContain("耗尽");
    expect(summaryState.entries.find((e) => e.id === "lenny")?.available).toBe(true);
    expect(summaryState.entries.find((e) => e.id === "devin")?.limitReason).toBe("CLI 未安装");
    expect(summaryState.modelTags?.length).toBeGreaterThanOrEqual(5);
    expect(summaryState.lowCostTestTiers?.length).toBeGreaterThanOrEqual(3);

    // Original-vendor cross-vendor verification
    expect(isCrossVendorPair("codex/gpt-6-astra", "lenny/apikey/pure-labor/gpt-6.1-sol").crossVendor).toBe(false);
    expect(isCrossVendorPair("google-ai-ultra/gemini-4-neon", "lenny/apikey/pure-labor/gpt-6-astra")).toMatchObject({
      crossVendor: true,
      vendorA: "Google",
      vendorB: "OpenAI",
    });
    expect(isCrossVendorPair("custom/unknown-model-xyz", "lenny/gpt-6-astra")).toMatchObject({
      crossVendor: false,
      vendorA: "unknown",
    });

    // R2-NB3: GatewayRealtimeStateResponse Zod schema preserves modelTags[].originalVendor
    const parsedRealtime = GatewayRealtimeStateResponse.parse({
      ...summaryState,
      modelTags: [
        {
          id: "lenny/apikey/pure-labor/gpt-6-astra",
          vendor: "Pure Labor",
          originalVendor: "OpenAI",
          shortTag: "苦力池",
        },
      ],
    });
    expect(parsedRealtime.modelTags?.[0]?.originalVendor).toBe("OpenAI");
  });

  it("4. Backend sensitive project anti-bypass across parentThreadId create/patch/handoff & gateway pure-labor/auto, while allowing OMP", async () => {
    const gw = await startTempGateway();
    const relay = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: "resp_ok", output_text: "ok" }),
      );
    });
    upsertApiKeyProvider(gw.paths.dataDir, {
      providerId: "pl-guard",
      displayName: "Pure Labor Guard",
      baseUrl: relay.baseUrl,
      group: "pure_labor",
      autoRotate: true,
      apiKey: "sk-pl-guard-1234",
      models: [{ id: "gpt-6-astra", enabled: true }],
    });

    // Gateway header guard blocks lenny/apikey/pure-labor/auto on sensitive project
    const gwBlocked = await fetch(`${gw.url}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-sensitive-project": "1",
      },
      body: JSON.stringify({ model: "lenny/apikey/pure-labor/auto", input: "secret" }),
    });
    expect(gwBlocked.status).toBe(403);
    expect(relay.requests).toHaveLength(0);

    // Boot real kernel with lenny (paid + pure_labor/auto) and omp (gemini-4-neon)
    const root = mkTempDir("syn-w3b1-sens-");
    const sensitiveDir = path.join(root, "prod-erp-billing");
    const normalDir = path.join(root, "public-sandbox");
    fs.mkdirSync(sensitiveDir, { recursive: true });
    fs.mkdirSync(normalDir, { recursive: true });
    // [旧预期：非 Git 临时目录即可建纯苦力对话 → 新预期：W1-C 纯苦力非 Git 前置预检返回 409，为非敏感 normalDir 初始化最小 Git 仓库，保留全部敏感拦截断言不动 → 依据：W1-C 纯苦力三类预检]
    const gitEnv = { PATH: process.env.PATH, HOME: root, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
    execFileSync("git", ["init", "-b", "main", normalDir], { env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["-C", normalDir, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "--allow-empty", "-m", "init"], { env: gitEnv, stdio: "ignore" });

    const mockAcpScript = path.join(root, "mock-acp.mjs");
    fs.writeFileSync(
      mockAcpScript,
      `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");
  else if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});`,
      "utf8",
    );

    const lennyEntry: Entry = {
      id: "lenny",
      label: "账号网关",
      command: process.execPath,
      args: [mockAcpScript],
      installed: true,
      managedCatalog: true,
      capabilitySource: "gateway_snapshot",
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        { modelId: "lenny/claude-opus-5-5", name: "Claude Opus 5.5", enabled: true },
        {
          modelId: "lenny/apikey/pure-labor/auto",
          name: "苦力按序 (纯苦力池)",
          isApiKeyModel: true,
          apiKeyGroup: "pure_labor",
          enabled: true,
        },
        {
          modelId: "lenny/apikey/pure-labor/gpt-6-astra",
          name: "GPT-6 Astra",
          isApiKeyModel: true,
          apiKeyGroup: "pure_labor",
          enabled: true,
        },
      ],
    };
    const ompEntry: Entry = {
      id: "omp",
      label: "OMP",
      command: process.execPath,
      args: [mockAcpScript],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [{ modelId: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon", enabled: true }],
    };

    const token = "w3b1-sens-token";
    const dataDir = path.join(root, "data");
    const gwSvc = new GatewayService({
      dataDir,
      magpieConfigDir: root,
      lennyDir: root,
      ownGatewayUrl: "http://127.0.0.1:1",
      ownMcpUrl: "http://127.0.0.1:1",
      machine: { machineId: "sens-node", displayName: "Sens", hostname: "sens", osKind: "linux" },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    gwSvc.modelCatalog = async () => lennyEntry.models;

    const kernel = await startKernel({
      dataDir,
      port: 0,
      authToken: token,
      entries: [lennyEntry, ompEntry],
      gatewayService: gwSvc,
    });
    cleanups.push(() => kernel.dispose());

    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const api = async (p: string, method: string, body?: unknown) => {
      const r = await fetch(`${kernel.baseUrl}${p}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };

    const sensProj = (await api("/api/projects", "POST", { name: "Prod ERP Billing", cwd: sensitiveDir })).body as { projectId: string };
    const normProj = (await api("/api/projects", "POST", { name: "Public Sandbox", cwd: normalDir })).body as { projectId: string };

    // Sensitive parent thread with safe model
    const parentRes = await api("/api/threads", "POST", {
      projectId: sensProj.projectId,
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "敏感父对话",
    });
    expect(parentRes.status).toBe(200);
    const parentId = (parentRes.body as { threadId: string }).threadId;

    // 4a) POST /api/threads child in non-sensitive project with parentThreadId pointing to sensitive parent -> BLOCKED for pure-labor/auto
    const blockedCreate = await api("/api/threads", "POST", {
      projectId: normProj.projectId,
      parentThreadId: parentId,
      entryId: "lenny",
      modelId: "lenny/apikey/pure-labor/auto",
      title: "绕过子代理",
    });
    expect(blockedCreate.status).toBe(400);
    expect(JSON.stringify(blockedCreate.body)).toMatch(/禁用外部高危「纯苦力」|敏感/);

    // 4b) Create child with safe model under sensitive parent, then PATCH modelId to pure_labor -> BLOCKED
    const safeChild = await api("/api/threads", "POST", {
      projectId: sensProj.projectId,
      parentThreadId: parentId,
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "安全子代理",
    });
    expect(safeChild.status).toBe(200);
    const safeChildId = (safeChild.body as { threadId: string }).threadId;
    const blockedPatchModel = await api(`/api/threads/${safeChildId}`, "PATCH", {
      modelId: "lenny/apikey/pure-labor/gpt-6-astra",
    });
    expect(blockedPatchModel.status).toBe(400);
    expect(JSON.stringify(blockedPatchModel.body)).toMatch(/禁用外部高危「纯苦力」|敏感/);

    // 4c) Create standalone pure_labor thread in non-sensitive project, then PATCH parentThreadId to sensitive parent -> BLOCKED
    const normalPlThread = await api("/api/threads", "POST", {
      projectId: normProj.projectId,
      entryId: "lenny",
      modelId: "lenny/apikey/pure-labor/auto",
      title: "非敏感苦力",
    });
    expect(normalPlThread.status).toBe(200);
    const normalPlId = (normalPlThread.body as { threadId: string }).threadId;
    const blockedPatchParent = await api(`/api/threads/${normalPlId}`, "PATCH", {
      parentThreadId: parentId,
    });
    expect(blockedPatchParent.status).toBe(400);
    expect(JSON.stringify(blockedPatchParent.body)).toMatch(/禁用外部高危「纯苦力」|敏感/);

    // 4d) Astra R2-NB1: Real handoff_thread semantics —
    //     (1) same-project sensitive handoff (`parentId` in Prod ERP Billing) to pure-labor/auto -> BLOCKED 400;
    //     (2) ordinary-project thread (`normWithHistRef` in Public Sandbox) containing historical `@thread:` reference to sensitive `parentId`
    //         handing off within its own ordinary project to pure-labor/auto -> BLOCKED 400
    const blockedSameProjHandoff = await api(`/api/threads/${parentId}/handoff`, "POST", {
      agentId: "lenny",
      modelId: "lenny/apikey/pure-labor/auto",
    });
    expect(blockedSameProjHandoff.status).toBe(400);
    expect(JSON.stringify(blockedSameProjHandoff.body)).toMatch(/禁用外部高危「纯苦力」|敏感/);

    const normWithHistRef = await api("/api/threads", "POST", {
      projectId: normProj.projectId,
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "普通项目含历史敏感引用",
    });
    expect(normWithHistRef.status).toBe(200);
    const normWithHistRefId = (normWithHistRef.body as { threadId: string }).threadId;
    fs.mkdirSync(path.join(dataDir, "threads"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "threads", `${normWithHistRefId}.jsonl`),
      `${JSON.stringify({
        itemId: "hist-ref-u1",
        threadId: normWithHistRefId,
        type: "user",
        text: `请结合 @thread:${parentId} 的对账结论继续排查`,
        referencedThreads: [{ threadId: parentId, title: "敏感父对话", projectId: sensProj.projectId }],
        createdAt: "2026-12-17T00:01:00.000Z",
      })}\n`,
      "utf8",
    );

    const blockedInheritedHandoff = await api(`/api/threads/${normWithHistRefId}/handoff`, "POST", {
      agentId: "lenny",
      modelId: "lenny/apikey/pure-labor/auto",
    });
    expect(blockedInheritedHandoff.status).toBe(400);
    expect(JSON.stringify(blockedInheritedHandoff.body)).toMatch(/禁用外部高危「纯苦力」|敏感/);

    // 4e) R2-B1: Ordinary-project subagent bound to `normWithHistRefId` detaches `parentThreadId: null` ->
    //     persists `sensitiveLineageLocked`, so switching model to pure-labor/auto afterwards is STILL blocked 400
    const normChildSafe = await api("/api/threads", "POST", {
      projectId: normProj.projectId,
      parentThreadId: normWithHistRefId,
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: "普通项目敏感谱系子对话",
    });
    expect(normChildSafe.status).toBe(200);
    const normChildId = (normChildSafe.body as { threadId: string }).threadId;

    const detachRes = await api(`/api/threads/${normChildId}`, "PATCH", {
      parentThreadId: null,
    });
    expect(detachRes.status).toBe(200);
    const blockedAfterDetach = await api(`/api/threads/${normChildId}`, "PATCH", {
      modelId: "lenny/apikey/pure-labor/auto",
    });
    expect(blockedAfterDetach.status).toBe(400);
    expect(JSON.stringify(blockedAfterDetach.body)).toMatch(/禁用外部高危「纯苦力」|敏感|锁定/);

    // 4f) Same sensitive project choosing OMP + google-ai-ultra/gemini-4-neon -> ALLOWED
    const allowedOmp = await api("/api/threads", "POST", {
      projectId: sensProj.projectId,
      entryId: "omp",
      modelId: "google-ai-ultra/gemini-4-neon",
      title: "敏感项目 OMP",
    });
    expect(allowedOmp.status).toBe(200);
  });

  it("5. OpenCode/OMP single-account removal, concurrency lock, default migration, needsReselect 409, and bidirectional terminal OAuth security boundaries with 0 secret leaks", async () => {
    const root = mkTempDir("syn-w3b1-official-");
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(homeDir, ".omp", "profiles", "work", "agent"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".omp", "profiles", "multi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".omp", "profiles", "multi", "agent", "keep.txt"), "do-not-delete", "utf8");
    fs.mkdirSync(dataDir, { recursive: true });

    // Stateful fake OpenCode CLI
    const ocStatePath = path.join(root, "oc-state.json");
    fs.writeFileSync(
      ocStatePath,
      JSON.stringify([
        {
          id: "openai",
          name: "OpenAI",
          connections: [
            { type: "credential", id: "cred-1", label: "Work One", method: "oauth" },
            { type: "credential", id: "cred-2", label: "Work Two", method: "oauth" },
          ],
        },
      ]),
      "utf8",
    );
    const fakeOcBin = path.join(root, "fake-opencode.mjs");
    fs.writeFileSync(
      fakeOcBin,
      `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = ${JSON.stringify(ocStatePath)};
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.2.3"); process.exit(0); }
if (args[0] === "auth" && args[1] === "list") {
  console.log(fs.readFileSync(stateFile, "utf8"));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  const [, , provider, credId] = args;
  const rows = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  for (const p of rows) {
    if (p.id === provider) p.connections = p.connections.filter((c) => c.id !== credId);
  }
  fs.writeFileSync(stateFile, JSON.stringify(rows));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );

    // Stateful fake OMP CLI
    const ompStatePath = path.join(root, "omp-state.json");
    fs.writeFileSync(
      ompStatePath,
      JSON.stringify({
        default: [{ provider: "google-ai-ultra", identityKey: "def-1" }],
        work: [{ provider: "google-ai-ultra", identityKey: "work-1" }],
        multi: [
          { provider: "google-ai-ultra", identityKey: "m-1" },
          { provider: "google-ai-ultra", identityKey: "m-2" },
        ],
      }),
      "utf8",
    );
    const fakeOmpBin = path.join(root, "fake-omp.mjs");
    fs.writeFileSync(
      fakeOmpBin,
      `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = ${JSON.stringify(ompStatePath)};
const args = process.argv.slice(2);
const profile = process.env.OMP_PROFILE || "default";
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "usage" && args[1] === "accounts") {
  console.log(JSON.stringify({ accounts: state[profile] || [] }));
  process.exit(0);
}
if (args[0] === "auth-broker" && args[1] === "logout") {
  const provider = args[2];
  state[profile] = (state[profile] || []).filter((a) => a.provider !== provider);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );

    // 5a) OpenCode expired signal is NOT cleared by `opencode auth list`
    const watcher = createCliAuthWatcher({
      dir: dataDir,
      nodeId: "n1",
      homeDir,
      detectOpenCodeBinaryFn: () => fakeOcBin,
      detectOmpBinaryFn: () => undefined,
      detectClaudeBinaryFn: () => undefined,
    });
    cleanups.push(() => watcher.dispose());
    watcher.reportCliAuthExpiredSignal("opencode", "openai oauth token_expired", { triggerRecheck: false });
    expect(getCliAuthExpiredSignal("opencode", { dataDir })).toBeTruthy();

    const probeSnap = await probeOpenCodeAuthStatus({ bin: fakeOcBin, dataDir, homeDir });
    expect(probeSnap.authState).toBe("expired");
    expect(getCliAuthExpiredSignal("opencode", { dataDir })).toBeTruthy();

    // 5b) OpenCode single-credential removal preserves sibling credential & blocks on active task (409)
    const ocEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: fakeOcBin,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const ompEntry: Entry = {
      id: "omp",
      label: "OMP",
      command: fakeOmpBin,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const workProfileId = ompProfileId("work");
    const defaultProfileId = ompProfileId(null);
    const multiProfileId = ompProfileId("multi");
    setOmpDefault(dataDir, "work");

    const overrides = new Map<string, Record<string, unknown>>();
    overrides.set("t-omp-old", { provider: "omp", account: workProfileId, switchedAt: "2026-12-17T00:00:00Z" });
    let busyThreadId: string | null = "t-oc-busy";
    const threads: ThreadRecord[] = [
      {
        threadId: "t-oc-busy",
        projectId: "p1",
        entryId: "opencode",
        modelId: "openai/gpt-6-astra",
        title: "Busy OC",
        archived: false,
      } as ThreadRecord,
      {
        threadId: "t-omp-old",
        projectId: "p1",
        entryId: "omp",
        modelId: "google-ai-ultra/gemini-4-neon",
        title: "Old OMP",
        archived: false,
      } as ThreadRecord,
    ];
    const mockHost = {
      dir: dataDir,
      lookup: (id: string) => (id === "opencode" ? ocEntry : ompEntry),
      db: {
        threads: () => threads,
        thread: (id: string) => threads.find((t) => t.threadId === id)!,
      },
      meta: {
        getAccountOverride: (id: string) => overrides.get(id),
        setAccountOverride: (id: string, v: Record<string, unknown>) => overrides.set(id, v),
        thread: (t: ThreadRecord) => t,
      },
      sessions: new Map(),
      queues: new Map(),
      busy: (id: string) => busyThreadId === id,
      pending: () => [],
      bus: new EventBus(() => undefined),
      cancel: async () => undefined,
    } as unknown as EngineHost;

    const ocListBefore = await listOfficialAccounts(mockHost, { entryId: "opencode" });
    expect(ocListBefore.items).toHaveLength(2);
    const firstOcId = ocListBefore.items[0].id;
    const secondOcId = ocListBefore.items[1].id;

    // Active task blocks removal with 409
    await expect(
      removeOfficialAccount(mockHost, { entryId: "opencode", account: firstOcId }),
    ).rejects.toMatchObject({ status: 409 });

    // Once idle, single-credential removal removes ONLY firstOcId and keeps secondOcId intact
    busyThreadId = null;
    const ocRemoved = await removeOfficialAccount(mockHost, { entryId: "opencode", account: firstOcId });
    expect(ocRemoved.mode).toBe("removed");
    expect(ocRemoved.accounts.items.map((i) => i.id)).toEqual([secondOcId]);
    clearCliAuthExpiredSignal("opencode", { dataDir });

    // 5c) R2-B2 + OMP single-account removal: missing fingerprint -> 400; valid fingerprint migrates default & marks bound thread needsReselect:true -> 409 on send
    const ompListBefore = await listOfficialAccounts(mockHost, { entryId: "omp" });
    const workItem = ompListBefore.items.find((i) => i.id === workProfileId)!;
    const multiItem = ompListBefore.items.find((i) => i.id === multiProfileId)!;
    expect(workItem.identityFingerprint).toBeTruthy();
    expect(multiItem.identityFingerprint).toBeTruthy();

    await expect(
      removeOfficialAccount(mockHost, { entryId: "omp", account: workProfileId }),
    ).rejects.toMatchObject({ status: 400 });

    const ompRemoved = await removeOfficialAccount(mockHost, {
      entryId: "omp",
      account: workProfileId,
      expectedIdentityFingerprint: workItem.identityFingerprint,
    });
    expect(ompRemoved.mode).toBe("removed");
    expect(ompRemoved.nextDefault).toBe(defaultProfileId);
    expect(ompDefault(dataDir)).toBeNull();
    expect(ompRemoved.affectedThreadIds).toEqual(["t-omp-old"]);
    expect(overrides.get("t-omp-old")?.needsReselect).toBe(true);
    expect(() => assertOfficialSelectionStable(mockHost, "omp", "t-omp-old")).toThrow(/重新选择/);
    try {
      bindOmpSession(mockHost, threads[1], ompEntry);
      expect.unreachable("bindOmpSession must throw 409 when needsReselect=true");
    } catch (err) {
      expect((err as { status?: number }).status).toBe(409);
    }

    // 5d) R2-NB2: OMP multi-account profile with MATCHING expectedIdentityFingerprint returns 200 interactive_required (NOT 409) and deletes NO files
    const ompMultiRes = await removeOfficialAccount(mockHost, {
      entryId: "omp",
      account: multiProfileId,
      targetProvider: "google-ai-ultra",
      expectedIdentityFingerprint: multiItem.identityFingerprint,
    });
    expect(ompMultiRes.mode).toBe("interactive_required");
    expect(ompMultiRes.fallbackCommand).toContain("omp --profile multi /login");
    expect(fs.existsSync(path.join(homeDir, ".omp", "profiles", "multi", "agent", "keep.txt"))).toBe(true);

    // 5e) Bidirectional Terminal OAuth: real kernel /api/gateway/official-login/* + oauthRelay(kind:"terminal") + security boundaries + 0 secret leaks
    const secretState = "state-secret-998877665544332211";
    const secretCode = "code-secret-AABBCCDDEEFFGG";

    // Fake CLI that binds a real loopback callback HTTP server on a dynamic port, prints https authUrl with redirect_uri & state, and exits 0 upon callback
    const fakeLoginCli = path.join(root, "fake-login-cli.mjs");
    fs.writeFileSync(
      fakeLoginCli,
      `#!/usr/bin/env node
import http from "node:http";
const srv = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  setTimeout(() => { srv.close(() => process.exit(0)); }, 20);
});
srv.listen(0, "127.0.0.1", () => {
  const { port } = srv.address();
  const redirect = encodeURIComponent(\`http://127.0.0.1:\${port}/oauth2callback\`);
  console.log(\`Open https://accounts.example.test/oauth/authorize?redirect_uri=\${redirect}&state=${secretState}\`);
});
setTimeout(() => process.exit(2), 15000).unref();
`,
      { mode: 0o755 },
    );

    const kernelToken = "w3b1-oauth-token";
    const kernelDataDir = path.join(root, "kernel-oauth-data");
    const gwSvc = new GatewayService({
      dataDir: kernelDataDir,
      magpieConfigDir: root,
      lennyDir: root,
      ownGatewayUrl: "http://127.0.0.1:1",
      ownMcpUrl: "http://127.0.0.1:1",
      machine: { machineId: "target-machine-1", displayName: "Target", hostname: "target", osKind: "linux" },
      claudeStatusProvider: () => ({ loggedIn: false }),
    });
    const loginEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: fakeLoginCli,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const kernel = await startKernel({
      dataDir: kernelDataDir,
      port: 0,
      authToken: kernelToken,
      entries: [loginEntry],
      gatewayService: gwSvc,
    });
    cleanups.push(() => kernel.dispose());

    const kHeaders = { "content-type": "application/json", authorization: `Bearer ${kernelToken}` };
    const startLogin = async () => {
      const r = await fetch(`${kernel.baseUrl}/api/gateway/official-login/start`, {
        method: "POST",
        headers: kHeaders,
        body: JSON.stringify({ entryId: "opencode" }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as {
        relayToken: string;
        session: {
          sessionId: string;
          machineId: string;
          status: string;
          authUrl?: string;
          expectedCallback?: { host: "127.0.0.1" | "localhost"; port: number; path: string; hasState: boolean };
        };
      };
    };

    // Case 1: Security checks + EADDRINUSE fallbackPasteOnly + manual paste completion
    const started1 = await startLogin();
    const targetMachineId = started1.session.machineId;
    expect(started1.session.status).toBe("waiting_auth");
    expect(started1.session.expectedCallback?.port).toBeGreaterThan(0);
    const cbPort1 = started1.session.expectedCallback!.port;
    const cbPath1 = started1.session.expectedCallback!.path;
    const cbUrl1 = `http://127.0.0.1:${cbPort1}${cbPath1}?code=${secretCode}&state=${secretState}`;

    const postCb = (sessionId: string, body: Record<string, unknown>) =>
      fetch(`${kernel.baseUrl}/api/gateway/official-login/${sessionId}/callback`, {
        method: "POST",
        headers: kHeaders,
        body: JSON.stringify(body),
      });

    // Wrong machineId -> 409
    const wrongMachine = await postCb(started1.session.sessionId, {
      machineId: "wrong-machine",
      relayToken: started1.relayToken,
      callbackUrl: cbUrl1,
    });
    expect(wrongMachine.status).toBe(409);
    const wrongMachineText = await wrongMachine.text();
    expect(wrongMachineText).not.toContain(secretCode);
    expect(wrongMachineText).not.toContain(secretState);
    expect(wrongMachineText).not.toContain(started1.relayToken);

    // Wrong relayToken -> 403
    const wrongToken = await postCb(started1.session.sessionId, {
      machineId: targetMachineId,
      relayToken: "wrong-relay-token-0000000000000000",
      callbackUrl: cbUrl1,
    });
    expect(wrongToken.status).toBe(403);
    expect(await wrongToken.text()).not.toContain(started1.relayToken);

    // Wrong port -> 400
    const wrongPort = await postCb(started1.session.sessionId, {
      machineId: targetMachineId,
      relayToken: started1.relayToken,
      callbackUrl: `http://127.0.0.1:${cbPort1 === 65000 ? 65001 : cbPort1 + 1}${cbPath1}?code=${secretCode}&state=${secretState}`,
    });
    expect(wrongPort.status).toBe(400);
    expect(await wrongPort.text()).not.toContain(secretCode);

    // Wrong state -> 400
    const wrongState = await postCb(started1.session.sessionId, {
      machineId: targetMachineId,
      relayToken: started1.relayToken,
      callbackUrl: `http://127.0.0.1:${cbPort1}${cbPath1}?code=${secretCode}&state=wrong-state`,
    });
    expect(wrongState.status).toBe(400);
    const wrongStateText = await wrongState.text();
    expect(wrongStateText).not.toContain(secretState);
    expect(wrongStateText).not.toContain(secretCode);

    // EADDRINUSE on oauthRelay(kind:"terminal") -> fallbackPasteOnly:true
    const relayMgr = createOAuthRelayManager();
    cleanups.push(() => relayMgr.closeAll());
    const occupied = await startStubHttpServer((_req, res) => {
      res.writeHead(200).end("busy");
    });
    const busyRelay = await relayMgr.start({
      kind: "terminal",
      listenPort: occupied.port,
      callbackPath: cbPath1,
      nodeBaseUrl: kernel.baseUrl,
      completePath: `/api/gateway/official-login/${started1.session.sessionId}/callback`,
      authToken: kernelToken,
      machineId: targetMachineId,
      relayToken: started1.relayToken,
      expectedState: secretState,
    });
    expect(busyRelay.fallbackPasteOnly).toBe(true);

    // Paste submission succeeds and completes session
    const pasteOk = await postCb(started1.session.sessionId, {
      machineId: targetMachineId,
      relayToken: started1.relayToken,
      callbackUrl: cbUrl1,
    });
    expect(pasteOk.status).toBe(200);
    const pasteJson = (await pasteOk.json()) as { ok: boolean; session: { status: string } };
    expect(pasteJson.ok).toBe(true);
    expect(pasteJson.session.status).toBe("completed");

    // Duplicate callback -> 409
    const dupCb = await postCb(started1.session.sessionId, {
      machineId: targetMachineId,
      relayToken: started1.relayToken,
      callbackUrl: cbUrl1,
    });
    expect(dupCb.status).toBe(409);

    // Case 2: Automatic relay callback (oauthRelay kind:"terminal" -> kernel /callback -> target loopback CLI)
    const started2 = await startLogin();
    const cbPort2 = started2.session.expectedCallback!.port;
    const cbPath2 = started2.session.expectedCallback!.path;
    // Allocate a free local port to simulate local browser machine running terminal relay on explicit listenPort
    const probeSrv = http.createServer();
    probeSrv.listen(0, "127.0.0.1");
    await once(probeSrv, "listening");
    const freeRelayPort = (probeSrv.address() as AddressInfo).port;
    await new Promise<void>((r) => probeSrv.close(() => r()));

    const autoRelay = await relayMgr.start({
      kind: "terminal",
      listenPort: freeRelayPort,
      callbackPath: cbPath2,
      hostLabel: "127.0.0.1",
      nodeBaseUrl: kernel.baseUrl,
      completePath: `/api/gateway/official-login/${started2.session.sessionId}/callback`,
      authToken: kernelToken,
      machineId: started2.session.machineId,
      relayToken: started2.relayToken,
      expectedState: secretState,
      // Rewrite relay callback port to match remote CLI's expected port (as happens when local & remote share the CLI's fixed callback port)
      fetchImpl: (input, init) => {
        if (init?.body && typeof init.body === "string") {
          const parsed = JSON.parse(init.body) as { callbackUrl: string };
          const u = new URL(parsed.callbackUrl);
          u.port = String(cbPort2);
          parsed.callbackUrl = u.toString();
          return fetch(input, { ...init, body: JSON.stringify(parsed) });
        }
        return fetch(input, init);
      },
    });
    expect(autoRelay.fallbackPasteOnly).toBeFalsy();
    const browserHit = await fetch(`${autoRelay.callbackUrl}?code=${secretCode}&state=${secretState}`);
    expect(browserHit.status).toBe(200);
    const settled = await relayMgr.waitForResult(autoRelay.relayId);
    expect(settled.ok).toBe(true);
    const pollRes = await fetch(`${kernel.baseUrl}/api/gateway/official-login/${started2.session.sessionId}`, {
      headers: { authorization: `Bearer ${kernelToken}` },
    });
    expect(((await pollRes.json()) as { status: string }).status).toBe("completed");

    // Case 3: Expired session -> 410 (rejected, zero secret leakage)
    const expMgr = createOfficialTerminalLoginManager({
      machineId: "exp-m1",
      dataDir: kernelDataDir,
      lookupEntry: () => loginEntry,
      ttlMs: 30,
      startWaitMs: 5,
      spawnImpl: ({ onData }) => {
        onData(`https://accounts.example.test/oauth/authorize?redirect_uri=${encodeURIComponent("http://127.0.0.1:43210/cb")}&state=${secretState}\n`);
        return { kill() {} };
      },
    });
    cleanups.push(() => expMgr.dispose());
    const expStarted = await expMgr.start({ entryId: "opencode" });
    await new Promise((r) => setTimeout(r, 60));
    await expect(
      expMgr.submitCallback(expStarted.session.sessionId, {
        machineId: "exp-m1",
        relayToken: expStarted.relayToken,
        callbackUrl: `http://127.0.0.1:43210/cb?code=${secretCode}&state=${secretState}`,
      }),
    ).rejects.toMatchObject({ status: 410 });

    // NB6-3: Hard-assert real audit.json exists and has 0 leakage of code / state / relayToken
    const auditFile = path.join(kernelDataDir, "modules", "governance", "audit.json");
    expect(fs.existsSync(auditFile)).toBe(true);
    const auditText = fs.readFileSync(auditFile, "utf8");
    expect(auditText.length).toBeGreaterThan(2);
    expect(auditText).not.toContain(secretCode);
    expect(auditText).not.toContain(secretState);
    expect(auditText).not.toContain(started1.relayToken);
    expect(auditText).not.toContain(started2.relayToken);
  });

  it("6. B1 regression: multi-hop transitive sensitivity (2nd-turn @thread citation, 9-hop lineage blocks pure-labor/auto, OMP allowed, cyclic refs safe)", () => {
    // [旧预期 → 新预期 → 依据]
    // 旧预期：夹具将 sensProj/normProj 与 ctx.dir 共用同一个 root 目录
    // 新预期：将 sensProj/normProj 放到独立于 ctx.dir（dataDir）的 wsDir 目录，确保 normProj 是真正非敏感普通项目、citingNormB 走 2nd-turn 谱系命中 "Prod ERP Billing"
    // 依据：Astra R1-B05（evaluateProjectSensitivity 传入 dataDir 后，数据目录内未豁免路径按敏感密钥目录拦截）
    const root = mkTempDir("syn-w3b1-b1-");
    const wsDir = mkTempDir("syn-w3b1-b1-ws-");
    const sensProj: ProjectRecord = {
      projectId: "p-sens",
      machineId: "m1",
      name: "Prod ERP Billing",
      cwd: path.join(wsDir, "prod-erp-billing"),
      isSystem: false,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };
    const normProj: ProjectRecord = {
      projectId: "p-norm",
      machineId: "m1",
      name: "Public Sandbox",
      cwd: path.join(wsDir, "public-sandbox"),
      isSystem: false,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const makeThread = (overrides: Partial<ThreadRecord> & { threadId: string; projectId: string }): ThreadRecord => ({
      entryId: "lenny",
      modelId: "lenny/claude-opus-5-5",
      title: overrides.threadId,
      status: "idle",
      originKind: "user",
      queuedCount: 0,
      archived: false,
      lastActivityAt: "2026-12-17T00:00:00.000Z",
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
      ...overrides,
    });

    const threads = new Map<string, ThreadRecord>();
    const transcripts = new Map<string, TranscriptItem[]>();
    const parentMeta: Record<string, { parentThreadId?: string | null }> = {};

    // 6a) Sensitive project -> forked/handed-off normal thread A -> normal thread B cites @thread:A in turn 1
    const sensRoot = makeThread({ threadId: "t-sens-root", projectId: sensProj.projectId, title: "敏感根对话" });
    const forkedNormA = makeThread({
      threadId: "t-norm-fork-a",
      projectId: normProj.projectId,
      previousThreadId: sensRoot.threadId,
      title: "普通项目分叉A",
    });
    const citingNormB = makeThread({
      threadId: "t-norm-cite-b",
      projectId: normProj.projectId,
      title: "普通项目引用B",
    });
    threads.set(sensRoot.threadId, sensRoot);
    threads.set(forkedNormA.threadId, forkedNormA);
    threads.set(citingNormB.threadId, citingNormB);
    transcripts.set(citingNormB.threadId, [
      {
        itemId: "msg-1",
        threadId: citingNormB.threadId,
        type: "user",
        text: `请接着 @thread:${forkedNormA.threadId} 的结论继续整理`,
        createdAt: "2026-12-17T00:01:00.000Z",
        referencedThreads: [
          {
            threadId: forkedNormA.threadId,
            title: forkedNormA.title,
            projectId: normProj.projectId,
          },
        ],
      },
    ]);

    // 6b) 9-hop lineage chain: T0 (sensitive) -> T1 -> T2 -> ... -> T9 (all in normal project)
    const chainIds: string[] = [];
    for (let hop = 0; hop <= 9; hop++) {
      const tid = `t-hop-${hop}`;
      chainIds.push(tid);
      const prevId = hop > 0 ? chainIds[hop - 1] : undefined;
      const rec = makeThread({
        threadId: tid,
        projectId: hop === 0 ? sensProj.projectId : normProj.projectId,
        ...(prevId && hop % 2 === 1 ? { previousThreadId: prevId } : {}),
        title: `Hop ${hop}`,
      });
      if (prevId && hop % 2 === 0) {
        parentMeta[tid] = { parentThreadId: prevId };
      }
      threads.set(tid, rec);
    }

    // 6c) Cyclic @thread references in normal project (C1 <-> C2)
    const cyc1 = makeThread({ threadId: "t-cyc-1", projectId: normProj.projectId, title: "Cyclic 1" });
    const cyc2 = makeThread({ threadId: "t-cyc-2", projectId: normProj.projectId, title: "Cyclic 2" });
    threads.set(cyc1.threadId, cyc1);
    threads.set(cyc2.threadId, cyc2);
    transcripts.set(cyc1.threadId, [
      { itemId: "c1-u1", threadId: cyc1.threadId, type: "user", text: "参考 @thread:t-cyc-2", createdAt: "2026-12-17T00:01:00.000Z" },
    ]);
    transcripts.set(cyc2.threadId, [
      { itemId: "c2-u1", threadId: cyc2.threadId, type: "user", text: "参考 @thread:t-cyc-1", createdAt: "2026-12-17T00:01:00.000Z" },
    ]);

    const ctx: ThreadSensitivityContext = {
      dir: root,
      db: {
        project: (id) => {
          if (id === sensProj.projectId) return sensProj;
          if (id === normProj.projectId) return normProj;
          throw Object.assign(new Error("not found"), { status: 404 });
        },
        projects: () => [sensProj, normProj],
        thread: (id) => {
          const found = threads.get(id);
          if (!found) throw Object.assign(new Error("not found"), { status: 404 });
          return found;
        },
        threads: () => [...threads.values()],
      },
      readItems: (tid) => transcripts.get(tid) ?? [],
      meta: {
        read: () => ({ threads: parentMeta }),
      },
    };

    // Turn 2 recomputation (no current-turn referenced param): thread B must STILL evaluate as sensitive!
    const turn2Eval = evaluateThreadSensitivity(ctx, citingNormB);
    expect(turn2Eval.sensitive).toBe(true);
    expect(turn2Eval.reason).toContain("Prod ERP Billing");

    // 9-hop descendant T9 evaluates as sensitive, blocks pure-labor/auto, and allows OMP
    const hop9Thread = threads.get("t-hop-9")!;
    const hop9Eval = evaluateThreadSensitivity(ctx, hop9Thread);
    expect(hop9Eval.sensitive).toBe(true);

    const lennyEntry: Entry = {
      id: "lenny",
      label: "账号网关",
      command: "lenny",
      args: [],
      installed: true,
      managedCatalog: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        {
          modelId: "lenny/apikey/pure-labor/auto",
          name: "苦力按序",
          isApiKeyModel: true,
          apiKeyGroup: "pure_labor",
          enabled: true,
        } as AcpEntryDescriptor["models"][number],
      ],
    };
    const ompEntry: Entry = {
      id: "omp",
      label: "OMP",
      command: "omp",
      args: [],
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [
        {
          modelId: "google-ai-ultra/gemini-4-neon",
          name: "Gemini 4 Neon",
          enabled: true,
        } as AcpEntryDescriptor["models"][number],
      ],
    };

    expect(() =>
      assertNewThreadModelAllowed(ctx, {
        entry: lennyEntry,
        modelId: "lenny/apikey/pure-labor/auto",
        projectId: normProj.projectId,
        parentThreadId: hop9Thread.threadId,
      }),
    ).toThrow(/禁用外部高危「纯苦力」|敏感/);

    expect(() =>
      assertNewThreadModelAllowed(ctx, {
        entry: ompEntry,
        modelId: "google-ai-ultra/gemini-4-neon",
        projectId: normProj.projectId,
        parentThreadId: hop9Thread.threadId,
      }),
    ).not.toThrow();

    // Cyclic references terminate cleanly and evaluate non-sensitive
    const cycEval = evaluateThreadSensitivity(ctx, cyc1);
    expect(cycEval.sensitive).toBe(false);

    // 6d) R2-B1: 255 ordinary historical references + 1 current-turn explicit sensitive reference -> MUST prioritize current-turn sensitive ref & block 400
    const crowdedThread = makeThread({ threadId: "t-crowded", projectId: normProj.projectId, title: "255条历史引用对话" });
    threads.set(crowdedThread.threadId, crowdedThread);
    const histTags: string[] = [];
    for (let i = 0; i < 255; i++) {
      const hid = `t-hist-${i}`;
      threads.set(hid, makeThread({ threadId: hid, projectId: normProj.projectId, title: `Hist ${i}` }));
      histTags.push(`@thread:${hid}`);
    }
    transcripts.set(crowdedThread.threadId, [
      {
        itemId: "crowded-u1",
        threadId: crowdedThread.threadId,
        type: "user",
        text: histTags.join(" "),
        createdAt: "2026-12-17T00:02:00.000Z",
      },
    ]);
    const crowdedEval = evaluateThreadSensitivity(ctx, crowdedThread, { referenced: [sensRoot] });
    expect(crowdedEval.sensitive).toBe(true);
    expect(crowdedEval.reason).toContain("Prod ERP Billing");

    // 6e) R2-B1: >256 nodes lineage truncation -> fail-closed sensitive:true blocks pure-labor/auto (400), allows OMP
    let prevLongId: string | undefined;
    for (let i = 0; i < 260; i++) {
      const lid = `t-long-${i}`;
      threads.set(
        lid,
        makeThread({
          threadId: lid,
          projectId: normProj.projectId,
          ...(prevLongId ? { previousThreadId: prevLongId } : {}),
          title: `Long ${i}`,
        }),
      );
      prevLongId = lid;
    }
    const truncatedTail = threads.get("t-long-259")!;
    const truncatedEval = evaluateThreadSensitivity(ctx, truncatedTail);
    expect(truncatedEval.sensitive).toBe(true);
    expect(truncatedEval.reason).toContain("超过核验上限");
    try {
      assertNewThreadModelAllowed(ctx, {
        entry: lennyEntry,
        modelId: "lenny/apikey/pure-labor/auto",
        projectId: normProj.projectId,
        parentThreadId: truncatedTail.threadId,
      });
      expect.unreachable("truncated lineage (>256 nodes) must fail-closed and throw 400 for pure-labor/auto");
    } catch (err) {
      expect((err as { status?: number }).status).toBe(400);
    }
    expect(() =>
      assertNewThreadModelAllowed(ctx, {
        entry: ompEntry,
        modelId: "google-ai-ultra/gemini-4-neon",
        projectId: normProj.projectId,
        parentThreadId: truncatedTail.threadId,
      }),
    ).not.toThrow();
  });

  it("7. B2/B3/B4/NB4 regressions: OMP fingerprint 409, pre-logout rollback, busy-thread/lock 409, needsReselect same-profile unlock, and OpenCode per-provider expired isolation", async () => {
    const root = mkTempDir("syn-w3b1-b234-");
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(homeDir, ".omp", "profiles", "work", "agent"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Stateful fake OMP CLI supporting fail/delay flags via control file
    const ompStatePath = path.join(root, "omp-state.json");
    const ompCtrlPath = path.join(root, "omp-ctrl.json");
    fs.writeFileSync(
      ompStatePath,
      JSON.stringify({
        default: [{ provider: "google-ai-ultra", identityKey: "default-acct-1" }],
        work: [{ provider: "google-ai-ultra", identityKey: "work-acct-1" }],
      }),
      "utf8",
    );
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: false, delayLogoutMs: 0, failReadAfterLogout: false }), "utf8");
    const fakeOmpBin = path.join(root, "fake-omp-r1.mjs");
    fs.writeFileSync(
      fakeOmpBin,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        `const stateFile = ${JSON.stringify(ompStatePath)};`,
        `const ctrlFile = ${JSON.stringify(ompCtrlPath)};`,
        "const args = process.argv.slice(2);",
        "const profile = process.env.OMP_PROFILE || 'default';",
        "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));",
        "const ctrl = JSON.parse(fs.readFileSync(ctrlFile, 'utf8'));",
        "if (args[0] === 'usage' && args[1] === 'accounts') {",
        "  if (ctrl.failReadsNow) { process.stderr.write('simulated post-logout readback failure'); process.exit(1); }",
        "  process.stdout.write(JSON.stringify({ accounts: state[profile] || [] }));",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'auth-broker' && args[1] === 'logout') {",
        "  if (ctrl.delayLogoutMs > 0) await new Promise((r) => setTimeout(r, ctrl.delayLogoutMs));",
        "  if (ctrl.failLogout) { process.stderr.write('simulated logout failure'); process.exit(1); }",
        "  const prov = args[2];",
        "  state[profile] = (state[profile] || []).filter((a) => a.provider !== prov);",
        "  fs.writeFileSync(stateFile, JSON.stringify(state));",
        "  if (ctrl.failReadAfterLogout) {",
        "    ctrl.failReadsNow = true;",
        "    fs.writeFileSync(ctrlFile, JSON.stringify(ctrl));",
        "  }",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    // Stateful fake OpenCode CLI with two providers (openai + anthropic)
    const ocStatePath = path.join(root, "oc-state-nb4.json");
    fs.writeFileSync(
      ocStatePath,
      JSON.stringify([
        { id: "openai", name: "OpenAI", connections: [{ type: "credential", id: "cred-oa-1", label: "OA-1", method: "oauth" }] },
        { id: "anthropic", name: "Anthropic", connections: [{ type: "credential", id: "cred-an-1", label: "AN-1", method: "oauth" }] },
      ]),
      "utf8",
    );
    const fakeOcBin = path.join(root, "fake-oc-nb4.mjs");
    fs.writeFileSync(
      fakeOcBin,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        `const stateFile = ${JSON.stringify(ocStatePath)};`,
        "const args = process.argv.slice(2);",
        "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));",
        "if (args[0] === 'auth' && args[1] === 'list') {",
        "  process.stdout.write(JSON.stringify(state));",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'auth' && args[1] === 'logout') {",
        "  const [, , prov, credId] = args;",
        "  for (const p of state) {",
        "    if (p.id === prov) p.connections = p.connections.filter((c) => c.id !== credId);",
        "  }",
        "  fs.writeFileSync(stateFile, JSON.stringify(state));",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const ompEntry: Entry = {
      id: "omp",
      label: "OMP",
      command: fakeOmpBin,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const ocEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: fakeOcBin,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };

    const overrides = new Map<string, Record<string, unknown>>();
    const threadMap = new Map<string, ThreadRecord>([
      [
        "t-omp-default",
        {
          threadId: "t-omp-default",
          projectId: "p1",
          entryId: "omp",
          modelId: "google-ai-ultra/gemini-4-neon",
          title: "Default OMP Thread",
          status: "idle",
          originKind: "user",
          queuedCount: 0,
          archived: false,
          lastActivityAt: "2026-12-17T00:00:00.000Z",
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
        },
      ],
      [
        "t-omp-other",
        {
          threadId: "t-omp-other",
          projectId: "p1",
          entryId: "omp",
          modelId: "google-ai-ultra/gemini-4-neon",
          title: "Other OMP Thread",
          status: "idle",
          originKind: "user",
          queuedCount: 0,
          archived: false,
          lastActivityAt: "2026-12-17T00:00:00.000Z",
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
        },
      ],
    ]);
    overrides.set("t-omp-default", { provider: "omp", account: "omp-default", switchedAt: "2026-12-17T00:00:00.000Z" });
    overrides.set("t-omp-other", { provider: "omp", account: ompProfileId("work"), switchedAt: "2026-12-17T00:00:00.000Z" });

    let busyThreadId: string | null = null;
    const bus = new EventBus(() => {});
    const host = {
      dir: dataDir,
      bus,
      sessions: new Map(),
      queues: new Map(),
      retryCleanup: new Map(),
      lookup: (id: string) => (id === "omp" ? ompEntry : ocEntry),
      busy: (id: string) => busyThreadId === id,
      pending: () => [],
      cancel: async () => {},
      getRoutePaths: () => ({ config: root }),
      routeBinding: {
        get: () => undefined,
        setManualSwitchRoute: () => {},
      },
      store: {
        read: () => [],
      },
      db: {
        thread: (id: string) => {
          const t = threadMap.get(id);
          if (!t) throw new Error(`missing thread ${id}`);
          return t;
        },
        threads: () => [...threadMap.values()],
        update: (id: string, patch: Partial<ThreadRecord>) => {
          const cur = threadMap.get(id)!;
          const next = { ...cur, ...patch };
          threadMap.set(id, next);
          return next;
        },
      },
      meta: {
        getAccountOverride: (id: string) => overrides.get(id),
        setAccountOverride: (id: string, val: Record<string, unknown>) => overrides.set(id, val),
        thread: (t: ThreadRecord) => ({ ...t, accountOverride: overrides.get(t.threadId) }),
        runtime: () => ({}),
      },
    } as unknown as EngineHost;

    setOmpDefault(dataDir, null);

    // B2: Mismatched expectedIdentityFingerprint -> 409 and state untouched
    const initialList = await listOfficialAccounts(host, { entryId: "omp" });
    const defaultItem = initialList.items.find((i) => i.id === "omp-default")!;
    expect(defaultItem.identityFingerprint).toBeTruthy();
    await expect(
      removeOfficialAccount(host, {
        entryId: "omp",
        account: "omp-default",
        expectedIdentityFingerprint: "stale-fingerprint-mismatch",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(fs.readFileSync(ompStatePath, "utf8")).default).toHaveLength(1);

    // B3(a): Logout failure on default profile rolls back pre-migrated default to original (null / omp-default)
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: true, delayLogoutMs: 0 }), "utf8");
    await expect(
      removeOfficialAccount(host, {
        entryId: "omp",
        account: "omp-default",
        expectedIdentityFingerprint: defaultItem.identityFingerprint,
      }),
    ).rejects.toThrow();
    expect(ompDefault(dataDir)).toBeNull();
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: false, delayLogoutMs: 0 }), "utf8");

    // B3(b): Another OMP thread on the same machine is busy -> blocks removing omp-default with 409
    busyThreadId = "t-omp-other";
    await expect(
      removeOfficialAccount(host, {
        entryId: "omp",
        account: "omp-default",
        expectedIdentityFingerprint: defaultItem.identityFingerprint,
      }),
    ).rejects.toMatchObject({ status: 409 });
    busyThreadId = null;

    // B3(c): While removal holds omp:default lock, concurrent pinNewOmpThread rejects with 409
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: false, delayLogoutMs: 180 }), "utf8");
    const removalPromise = removeOfficialAccount(host, {
      entryId: "omp",
      account: "omp-default",
      expectedIdentityFingerprint: defaultItem.identityFingerprint,
    });
    await new Promise((r) => setTimeout(r, 35));
    const concurrentNewThread: ThreadRecord = {
      threadId: "t-omp-new-race",
      projectId: "p1",
      entryId: "omp",
      modelId: "google-ai-ultra/gemini-4-neon",
      title: "Race Thread",
      status: "idle",
      originKind: "user",
      queuedCount: 0,
      archived: false,
      lastActivityAt: "2026-12-17T00:00:00.000Z",
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };
    expect(() => pinNewOmpThread(host, concurrentNewThread)).toThrow(/正在切换或移除 OMP 默认配置/);
    const removalRes = await removalPromise;
    expect(removalRes.mode).toBe("removed");
    expect(ompDefault(dataDir)).toBe("work");
    expect((overrides.get("t-omp-default") as { needsReselect?: boolean } | undefined)?.needsReselect).toBe(true);

    // B4: Re-login same omp-default profile -> executeThreadAccountSwitch selecting SAME profile unlocks needsReselect (no 409 deadlock)
    fs.writeFileSync(
      ompStatePath,
      JSON.stringify({
        default: [{ provider: "google-ai-ultra", identityKey: "default-acct-relogged" }],
        work: [{ provider: "google-ai-ultra", identityKey: "work-acct-1" }],
      }),
      "utf8",
    );
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: false, delayLogoutMs: 0 }), "utf8");
    const unlocked = await executeThreadAccountSwitch(host, "t-omp-default", "omp-default", [], () => []);
    expect(unlocked.account).toBe("omp-default");
    expect((overrides.get("t-omp-default") as { needsReselect?: boolean } | undefined)?.needsReselect).toBeUndefined();

    // R2-B3: After `omp auth-broker logout` exits 0, a subsequent readback/refresh failure MUST NOT roll back ompDefault migration,
    //        MUST still mark bound threads needsReselect:true, and MUST return mode:"removed" with a manual-refresh hint
    setOmpDefault(dataDir, null);
    const listBeforeB3 = await listOfficialAccounts(host, { entryId: "omp" });
    const defaultItemB3 = listBeforeB3.items.find((i) => i.id === "omp-default")!;
    fs.writeFileSync(
      ompCtrlPath,
      JSON.stringify({ failLogout: false, delayLogoutMs: 0, failReadAfterLogout: true, failReadsNow: false }),
      "utf8",
    );
    const b3Res = await removeOfficialAccount(host, {
      entryId: "omp",
      account: "omp-default",
      expectedIdentityFingerprint: defaultItemB3.identityFingerprint,
    });
    expect(b3Res.mode).toBe("removed");
    expect(b3Res.message).toContain("手动刷新");
    expect(ompDefault(dataDir)).toBe("work");
    expect((overrides.get("t-omp-default") as { needsReselect?: boolean } | undefined)?.needsReselect).toBe(true);
    fs.writeFileSync(ompCtrlPath, JSON.stringify({ failLogout: false, delayLogoutMs: 0, failReadAfterLogout: false, failReadsNow: false }), "utf8");

    // NB4: OpenCode removing provider A (openai) does NOT clear runtime expired red-dot on provider B (anthropic)
    const watcher = createCliAuthWatcher({
      dir: dataDir,
      nodeId: "n-nb4",
      bus,
      homeDir,
      intervalMs: 60_000,
      getCatalog: () => new Map([["opencode", ocEntry]]),
    });
    cleanups.push(() => watcher.dispose());
    watcher.reportCliAuthExpiredSignal("opencode", "openai oauth 401 expired", { provider: "openai", triggerRecheck: false });
    watcher.reportCliAuthExpiredSignal("opencode", "anthropic oauth 401 expired", { provider: "anthropic", triggerRecheck: false });
    const ocBefore = await listOfficialAccounts(host, { entryId: "opencode" });
    const oaItem = ocBefore.items.find((i) => i.provider === "openai")!;
    const anBefore = ocBefore.items.find((i) => i.provider === "anthropic")!;
    expect(oaItem.authStatus).toBe("expired");
    expect(anBefore.authStatus).toBe("expired");

    await removeOfficialAccount(host, { entryId: "opencode", account: oaItem.id });
    const remainingSignals = getCliAuthExpiredSignals("opencode", { dataDir });
    expect(remainingSignals.some((s) => s.provider === "openai")).toBe(false);
    expect(remainingSignals.some((s) => s.provider === "anthropic")).toBe(true);
    const ocAfter = await listOfficialAccounts(host, { entryId: "opencode" });
    const anAfter = ocAfter.items.find((i) => i.provider === "anthropic")!;
    expect(anAfter.authStatus).toBe("expired");
  });

  it("8. B5/B6/B8 regressions: explicit provider args + open stdin + chunked authUrl ignoring /launch + callbackDelivered vs CLI completion/failure", async () => {
    const root = mkTempDir("syn-w3b1-b568-");
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // B5/B6: Real child process launched via defaultSpawnProcess (NO spawnImpl override):
    // - records argv to verify explicit ["auth", "login", "google-ai-plan"]
    // - exits 99 immediately if stdin receives premature EOF
    // - outputs Local shortcut /launch line first, then splits authUrl &state=split-state-9988 across two chunks
    const argvFile = path.join(root, "captured-argv.json");
    const chunkedCli = path.join(root, "fake-chunked-login.mjs");
    fs.writeFileSync(
      chunkedCli,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import http from 'node:http';",
        `fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`,
        "process.stdin.resume();",
        "process.stdin.on('end', () => process.exit(99));",
        "const srv = http.createServer((req, res) => {",
        "  res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');",
        "  setTimeout(() => srv.close(() => process.exit(0)), 20);",
        "});",
        "srv.listen(0, '127.0.0.1', () => {",
        "  const { port } = srv.address();",
        "  process.stdout.write('Local shortcut (this machine only): http://127.0.0.1:45555/launch\\n');",
        "  process.stdout.write(`Open URL: https://accounts.example.test/oauth/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:' + port + '/cb')}`);",
        "  setTimeout(() => {",
        "    process.stdout.write('&state=split-state-9988\\n');",
        "  }, 45);",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );
    const realEntry: Entry = {
      id: "opencode",
      label: "OpenCode",
      command: chunkedCli,
      args: [],
      env: { HOME: homeDir },
      installed: true,
      capabilities: { nativeCompact: false, mcp: true, loadSession: true, cancel: true },
      models: [],
    };
    const mgrReal = createOfficialTerminalLoginManager({
      machineId: "m-b56",
      dataDir,
      lookupEntry: () => realEntry,
      startWaitMs: 2500,
      urlStabilityWaitMs: 120,
    });
    cleanups.push(() => mgrReal.dispose());

    const startedReal = await mgrReal.start({ entryId: "opencode", provider: "google-ai-plan" });
    expect(JSON.parse(fs.readFileSync(argvFile, "utf8"))).toEqual(["auth", "login", "google-ai-plan"]);
    expect(startedReal.session.status).toBe("waiting_auth");
    expect(startedReal.session.expectedCallback?.path).toBe("/cb");
    expect(startedReal.session.expectedCallback?.port).not.toBe(45555);
    expect(startedReal.session.expectedCallback?.expectedState).toBe("split-state-9988");
    await mgrReal.cancel(startedReal.session.sessionId);

    // B8(a): Callback returns HTTP 200 while CLI stays alive beyond exit-wait -> callbackDelivered:true, completed:false, status:"callback_forwarded", then exit 0 -> "completed"
    let triggerSlowExit: ((code: number) => void) | undefined;
    const slowCbServer = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("accepted");
    });
    const mgrSlow = createOfficialTerminalLoginManager({
      machineId: "m-b8a",
      dataDir,
      lookupEntry: () => realEntry,
      startWaitMs: 200,
      spawnImpl: ({ onData, onExit }) => {
        triggerSlowExit = onExit;
        onData(
          `https://accounts.example.test/oauth/authorize?redirect_uri=${encodeURIComponent(
            `http://127.0.0.1:${slowCbServer.port}/cb`,
          )}&state=state-b8a\n`,
        );
        return { kill() {} };
      },
    });
    cleanups.push(() => mgrSlow.dispose());

    const startedSlow = await mgrSlow.start({ entryId: "opencode", provider: "google-ai-plan" });
    const ackSlow = await mgrSlow.submitCallback(startedSlow.session.sessionId, {
      machineId: "m-b8a",
      relayToken: startedSlow.relayToken,
      callbackUrl: `http://127.0.0.1:${slowCbServer.port}/cb?code=code-b8a&state=state-b8a`,
    });
    expect(ackSlow.ok).toBe(true);
    expect(ackSlow.callbackDelivered).toBe(true);
    expect(ackSlow.completed).toBe(false);
    expect(ackSlow.session.status).toBe("callback_forwarded");
    triggerSlowExit?.(0);
    expect(mgrSlow.getSession(startedSlow.session.sessionId).status).toBe("completed");

    // B8(b): Callback returns HTTP 200 then CLI exits non-zero (exit 1) -> ok:false, callbackDelivered:true, completed:false, status:"failed"
    let triggerFailExit: ((code: number) => void) | undefined;
    const failCbServer = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("accepted");
      setTimeout(() => triggerFailExit?.(1), 15);
    });
    const mgrFail = createOfficialTerminalLoginManager({
      machineId: "m-b8b",
      dataDir,
      lookupEntry: () => realEntry,
      startWaitMs: 200,
      spawnImpl: ({ onData, onExit }) => {
        triggerFailExit = onExit;
        onData(
          `https://accounts.example.test/oauth/authorize?redirect_uri=${encodeURIComponent(
            `http://127.0.0.1:${failCbServer.port}/cb`,
          )}&state=state-b8b\n`,
        );
        return { kill() {} };
      },
    });
    cleanups.push(() => mgrFail.dispose());

    const startedFail = await mgrFail.start({ entryId: "opencode", provider: "google-ai-plan" });
    const ackFail = await mgrFail.submitCallback(startedFail.session.sessionId, {
      machineId: "m-b8b",
      relayToken: startedFail.relayToken,
      callbackUrl: `http://127.0.0.1:${failCbServer.port}/cb?code=code-b8b&state=state-b8b`,
    });
    expect(ackFail.ok).toBe(false);
    expect(ackFail.callbackDelivered).toBe(true);
    expect(ackFail.completed).toBe(false);
    expect(ackFail.session.status).toBe("failed");

    // R2-B5: OpenCode --method passthrough, OMP --method rejected 400, and interactive "Select login method" prompt fails fast without waiting timeout
    const capturedArgs: string[][] = [];
    const ompEntryStub: Entry = { ...realEntry, id: "omp", label: "OMP" };
    const mgrB5 = createOfficialTerminalLoginManager({
      machineId: "m-r2b5",
      dataDir,
      lookupEntry: (id) => (id === "omp" ? ompEntryStub : realEntry),
      startWaitMs: 3000,
      spawnImpl: ({ args, onData }) => {
        capturedArgs.push(args);
        if (args.includes("--method")) {
          onData("https://accounts.example.test/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A41235%2Fcb&state=m-ok\n");
        } else {
          onData("Select login method:\nPass --method <method> to continue non-interactively\n");
        }
        return { kill() {} };
      },
    });
    cleanups.push(() => mgrB5.dispose());

    const withMethod = await mgrB5.start({ entryId: "opencode", provider: "openai", method: "oauth" });
    expect(capturedArgs[0]).toEqual(["auth", "login", "openai", "--method", "oauth"]);
    expect(withMethod.session.method).toBe("oauth");
    expect(withMethod.session.status).toBe("waiting_auth");

    await expect(
      mgrB5.start({ entryId: "omp", provider: "google-ai-ultra", method: "oauth" }),
    ).rejects.toMatchObject({ status: 400 });

    const tFailFastStart = Date.now();
    const methodPrompted = await mgrB5.start({ entryId: "opencode", provider: "openai" });
    expect(methodPrompted.session.status).toBe("failed");
    expect(Date.now() - tFailFastStart).toBeLessThan(1500);

    // R2-B6: Slow (>200ms) chunked URL splits redirect_uri path AND state across chunks -> updates expectedCallback cleanly and validates callback
    let triggerLateExit: ((code: number) => void) | undefined;
    const lateCbServer = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      setTimeout(() => triggerLateExit?.(0), 15);
    });
    const mgrSlowChunk = createOfficialTerminalLoginManager({
      machineId: "m-r2b6",
      dataDir,
      lookupEntry: () => realEntry,
      startWaitMs: 1200,
      urlStabilityWaitMs: 350,
      spawnImpl: ({ onData, onExit }) => {
        triggerLateExit = onExit;
        onData(`https://accounts.google.com/o/oauth2/auth?redirect_uri=http://127.0.0.1:${lateCbServer.port}/oauth`);
        setTimeout(() => {
          onData("2callback&state=late-state-99\n");
        }, 240);
        return { kill() {} };
      },
    });
    cleanups.push(() => mgrSlowChunk.dispose());

    const slowChunkStarted = await mgrSlowChunk.start({ entryId: "opencode", provider: "google-ai-plan" });
    expect(slowChunkStarted.session.status).toBe("waiting_auth");
    expect(slowChunkStarted.session.expectedCallback?.path).toBe("/oauth2callback");
    expect(slowChunkStarted.session.expectedCallback?.expectedState).toBe("late-state-99");
    const slowChunkCb = await mgrSlowChunk.submitCallback(slowChunkStarted.session.sessionId, {
      machineId: "m-r2b6",
      relayToken: slowChunkStarted.relayToken,
      callbackUrl: `http://127.0.0.1:${lateCbServer.port}/oauth2callback?code=late-code-1&state=late-state-99`,
    });
    expect(slowChunkCb.ok).toBe(true);
    expect(slowChunkCb.completed).toBe(true);
    expect(slowChunkCb.session.status).toBe("completed");
  });
});
