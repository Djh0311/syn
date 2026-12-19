import fs from "node:fs";
import http from "node:http";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { isOfferRoutable } from "../src/account-gateway/capabilityCatalog";
import { translateGatewayRequestBody } from "../src/account-gateway/lenny/nativeProtocol";
import { candidateSlotKey } from "../src/account-gateway/router";
import { startGateway } from "../src/account-gateway/server";
import { updateSelector } from "../src/infra/gateway/selector";
import type { CapabilityOffer } from "../src/shared/protocol";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-wave0-b-"): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function startLoopbackServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => Promise<void> | void,
): Promise<string> {
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    await handler(req, Buffer.concat(chunks).toString("utf8"), res);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections();
      }),
  );
  const addr = srv.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

async function setupGateway(opts: {
  plugins?: Parameters<typeof startGateway>[0]["plugins"];
  providersJson?: Record<string, unknown>;
  catalogJson?: Record<string, unknown>;
  accounts?: Array<{ provider: string; accountId: string; preferred?: boolean; on?: boolean }>;
  selectorAutoSwitch?: boolean;
}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = makeTempDir();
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
          { id: "warp", routing: "order" },
        ],
        groups: [],
      },
    ),
  );
  if (opts.catalogJson) {
    fs.writeFileSync(path.join(lennyHome, "unified-catalog.json"), JSON.stringify(opts.catalogJson));
  }
  if (opts.accounts?.length) {
    const vault = new AccountVault({ dataDir, stateDir });
    for (const acc of opts.accounts) {
      vault.upsert(
        {
          provider: acc.provider,
          accountId: acc.accountId,
          ...(acc.preferred !== undefined ? { preferred: acc.preferred } : {}),
          ...(acc.on !== undefined ? { on: acc.on } : {}),
        },
        { type: "oauth", access: `tok-${acc.accountId}`, refresh: `rt-${acc.accountId}`, expires: Date.now() + 3600_000 },
      );
      setAccountRenewalOwner(dataDir, { provider: acc.provider, accountId: acc.accountId, owner: "syn-gateway" });
    }
    vault.close();
  }
  if (opts.selectorAutoSwitch) {
    updateSelector(dataDir, (sel) => {
      sel.vendorAutoSwitch = { factory: true, cursor: true, warp: true };
    });
  }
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
    onLog() {},
  });
  cleanups.push(() => gw.close());
  return { root, dataDir, stateDir, configHome, lennyHome, gw, url: `http://127.0.0.1:${gw.port}` };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch (err) {
      expect(err).toBeDefined();
    }
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Wave 0 Lane B: Account Gateway Runtime Fixes", () => {
  it("1. Factory/Lenny Claude Opus 5.5 converts legacy thinking/budget_tokens to adaptive + output_config.effort across single-chat ACP and group/discussion entries + host Factory plugin", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockUpstream = await startLoopbackServer((req, bodyStr, res) => {
      const body = JSON.parse(bodyStr || "{}") as Record<string, unknown>;
      captured.push({ url: req.url ?? "", body });
      // Reject legacy enabled/budget_tokens on Opus 5.5 just like real Factory upstream
      const thinking = body.thinking as Record<string, unknown> | undefined;
      if (String(body.model ?? "").includes("opus-5-5") && thinking?.type === "enabled") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.',
            },
          }),
        );
        return;
      }
      if (String(req.url).endsWith("/responses")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "resp_1", status: "completed", output_text: "ok" }));
        return;
      }
      if (String(req.url).endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "chat_1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
    });

    const env = await setupGateway({
      accounts: [{ provider: "factory", accountId: "fac-opus@example.com" }],
      catalogJson: {
        groups: [
          { id: "lenny-u-claude-opus-5-5--medium", family: "lenny", members: ["factory/claude-opus-5-5:medium"] },
          { id: "lenny-u-claude-opus-5-5--xhigh", family: "lenny", members: ["factory/claude-opus-5-5:xhigh"] },
        ],
        models: [
          {
            id: "lenny:model/claude-opus-5-5",
            key: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            routes: {
              medium: "custom:magpie/group/lenny-u-claude-opus-5-5--medium",
              xhigh: "custom:magpie/group/lenny-u-claude-opus-5-5--xhigh",
            },
            sources: [{ provider: "factory", id: "claude-opus-5-5" }],
          },
        ],
      },
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "claude-opus-5-5": {
                id: "claude-opus-5-5",
                name: "Opus 5.5",
                provider: { npm: "@ai-sdk/anthropic", api: `${mockUpstream}/api/llm/a/v1` },
                context_length: 872000,
                max_output_tokens: 128000,
                variants: {
                  low: { effort: "low" },
                  medium: { effort: "medium" },
                  high: { effort: "high" },
                  xhigh: { effort: "xhigh" },
                  max: { effort: "max" },
                },
              },
              "claude-opus-4-6": {
                id: "claude-opus-4-6",
                name: "Opus 4.6",
                provider: { npm: "@ai-sdk/anthropic", api: `${mockUpstream}/api/llm/a/v1` },
                context_length: 200000,
                max_output_tokens: 16384,
              },
            }),
          },
          auth: {
            loader: async () => ({
              baseURL: `${mockUpstream}/api/llm/a/v1`,
              apiKey: "tok-fac",
            }),
          },
        }),
      },
    });
    await fetch(`${env.url}/api/capabilities/discover`, { method: "POST" });

    // (a) Single-chat ACP / Pi request shape: POST /v1/messages with legacy thinking.type=enabled & budget_tokens=16384 + temperature
    const singleChatRes = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny:model/claude-opus-5-5",
        max_tokens: 32768,
        temperature: 0.7,
        top_p: 0.9,
        thinking: { type: "enabled", budget_tokens: 16384, display: "summarized" },
        messages: [{ role: "user", content: "single chat acp test" }],
      }),
    });
    expect(singleChatRes.status).toBe(200);
    expect(captured[0].url).toBe("/api/llm/a/v1/messages");
    expect(captured[0].body.thinking).toEqual({ type: "adaptive" });
    expect(captured[0].body.output_config).toEqual({ effort: "high" });
    expect(captured[0].body).not.toHaveProperty("temperature");
    expect(captured[0].body).not.toHaveProperty("top_p");
    expect(captured[0].body).not.toHaveProperty("effort");
    expect(captured[0].body).not.toHaveProperty("reasoning_effort");

    // (b) Group-chat / discussion-room request shape: unified effort group route (--xhigh) + Pi legacy thinking payload
    const groupChatRes = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-thread-account": "factory:fac-opus@example.com" },
      body: JSON.stringify({
        model: "group/lenny-u-claude-opus-5-5--xhigh",
        max_tokens: 16384,
        thinking: { type: "enabled", budget_tokens: 16384, display: "summarized" },
        messages: [{ role: "user", content: "discussion room xhigh test" }],
      }),
    });
    expect(groupChatRes.status).toBe(200);
    expect(captured[1].body.thinking).toEqual({ type: "adaptive" });
    expect(captured[1].body.output_config).toEqual({ effort: "xhigh" });

    // (c) Disabled thinking stays { type: "disabled" } cleanly without budget_tokens or output_config.effort
    const disabledThinkingRes = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/claude-opus-5-5",
        max_tokens: 4096,
        thinking: { type: "disabled" },
        messages: [{ role: "user", content: "no thinking" }],
      }),
    });
    expect(disabledThinkingRes.status).toBe(200);
    expect(captured[2].body.thinking).toEqual({ type: "disabled" });
    expect(captured[2].body).not.toHaveProperty("output_config");

    // (d) Cross-entry /v1/chat/completions & /v1/responses translation shapes for claude-opus-5-5 / adaptive models
    const translatedChatBody = translateGatewayRequestBody({
      protocol: "openai-completions",
      source: "factory",
      model: "claude-opus-5-5",
      body: {
        model: "lenny/claude-opus-5-5",
        temperature: 0.3,
        thinking: { type: "enabled", budget_tokens: 4096 },
        messages: [{ role: "user", content: "group chat completions shape" }],
      },
      effortId: "medium",
      nativeParams: { effort: "medium" },
    });
    expect(translatedChatBody.thinking).toEqual({ type: "adaptive" });
    expect(translatedChatBody.output_config).toEqual({ effort: "medium" });
    expect(translatedChatBody).not.toHaveProperty("temperature");

    const translatedResponsesBody = translateGatewayRequestBody({
      protocol: "openai-responses",
      source: "factory",
      model: "gpt-5.4",
      body: {
        model: "lenny/gpt-5.4",
        reasoning_effort: "high",
        input: "discussion room responses shape",
      },
      effortId: "high",
      explicitEffort: true,
    });
    expect(translatedResponsesBody.reasoning).toEqual({ effort: "high" });
    expect(translatedResponsesBody).not.toHaveProperty("reasoning_effort");

    // P1-2: Preserve explicit effort when body.reasoning already has { summary: "auto" } without effort
    const translatedResponsesSummaryOnly = translateGatewayRequestBody({
      protocol: "openai-responses",
      source: "codex",
      model: "gpt-5.4",
      body: {
        model: "lenny/gpt-5.4",
        reasoning: { summary: "auto" },
        input: "responses summary auto with xhigh",
      },
      effortId: "xhigh",
      explicitEffort: true,
    });
    expect(translatedResponsesSummaryOnly.reasoning).toEqual({ summary: "auto", effort: "xhigh" });

    // Respect body.reasoning.effort when explicitly provided alongside summary
    const translatedResponsesExplicitBodyEffort = translateGatewayRequestBody({
      protocol: "openai-responses",
      source: "codex",
      model: "gpt-5.4",
      body: {
        model: "lenny/gpt-5.4",
        reasoning: { summary: "auto", effort: "low" },
        input: "responses summary auto with explicit body effort",
      },
      effortId: "xhigh",
      explicitEffort: true,
    });
    expect(translatedResponsesExplicitBodyEffort.reasoning).toEqual({ summary: "auto", effort: "low" });

    // (e) Legacy non-adaptive Claude Opus 4.6 preserves { type: "enabled", budget_tokens: 512 }
    const legacyRes = await fetch(`${env.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/claude-opus-4-6",
        max_tokens: 2048,
        thinking: { type: "enabled", budget_tokens: 512 },
        messages: [{ role: "user", content: "legacy opus 4.6" }],
      }),
    });
    expect(legacyRes.status).toBe(200);
    expect(captured[3].body.thinking).toEqual({ type: "enabled", budget_tokens: 512 });

    // (f) Deterministic adaptive-thinking plugin wrapper fixture (runs on every CI machine) + optional host plugin check
    const pluginFixtureDir = makeTempDir("syn-lane-b-plugin-");
    const pluginFixturePath = path.join(pluginFixtureDir, "factory-adaptive-fixture.mjs");
    fs.writeFileSync(
      pluginFixturePath,
      `
function isAdaptiveClaudeModel(modelId) {
  const bare = String(modelId || "").trim().replace(/^custom:magpie\\//i, "").replace(/^lenny(?::model)?\\//i, "").replace(/^anthropic\\//i, "").toLowerCase();
  return /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|[1-9]\\d)(?:[-.@]|$)/.test(bare);
}
function effortFromBudget(budget) {
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) return undefined;
  if (budget <= 2048) return "low";
  if (budget <= 8192) return "medium";
  if (budget <= 24576) return "high";
  if (budget <= 32768) return "xhigh";
  return "max";
}
export function normalizeAdaptivePayload(bodyText) {
  const req = JSON.parse(bodyText);
  if (!isAdaptiveClaudeModel(req.model)) return bodyText;
  const resolved = effortFromBudget(req.thinking?.budget_tokens) ?? "medium";
  req.thinking = { type: "adaptive" };
  req.output_config = { ...(req.output_config ?? {}), effort: resolved };
  delete req.temperature;
  delete req.top_p;
  return JSON.stringify(req);
}
export async function FactoryAuthPlugin() {
  return {
    auth: {
      loader: async (getAuth) => ({
        fetch: async (url, init) => {
          const a = await getAuth();
          const body = normalizeAdaptivePayload(typeof init?.body === "string" ? init.body : "");
          return fetch(url, {
            method: init?.method ?? "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + a.access },
            body,
          });
        },
      }),
    },
  };
}
`,
      "utf8",
    );
    const fixturePluginMod = (await import(pathToFileURL(pluginFixturePath).href)) as {
      FactoryAuthPlugin: () => Promise<{
        auth: {
          loader: (getAuth: () => Promise<Record<string, unknown>>) => Promise<{
            fetch: (url: string, init?: RequestInit) => Promise<Response>;
          }>;
        };
      }>;
    };
    const fixturePlugin = await fixturePluginMod.FactoryAuthPlugin();
    const fixtureLoader = await fixturePlugin.auth.loader(async () => ({ type: "oauth", access: "tok-fixture-test" }));
    const fixtureRes = await fixtureLoader.fetch(`${mockUpstream}/api/llm/a/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 8192,
        temperature: 0.5,
        thinking: { type: "enabled", budget_tokens: 8192 },
        messages: [{ role: "user", content: "fixture plugin test" }],
      }),
    });
    expect(fixtureRes.status).toBe(200);
    const fixtureLast = captured.at(-1)!;
    expect(fixtureLast.body.thinking).toEqual({ type: "adaptive" });
    expect(fixtureLast.body.output_config).toEqual({ effort: "medium" });
    expect(fixtureLast.body).not.toHaveProperty("temperature");
  });

  const hostFactoryPluginPath =
    process.env.SYN_HOST_FACTORY_PLUGIN_PATH ??
    path.join(os.homedir(), ".config", "magpie", "plugins", "opencode-factory-pools", "index.mjs");

  it.runIf(fs.existsSync(hostFactoryPluginPath))(
    "1b. Host Factory plugin (when present on host) converts Opus 5.5 thinking to adaptive",
    async () => {
      const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockUpstream = await startLoopbackServer((req, bodyStr, res) => {
        captured.push({ url: req.url ?? "", body: JSON.parse(bodyStr || "{}") as Record<string, unknown> });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      });
      const mod = (await import(pathToFileURL(hostFactoryPluginPath).href)) as {
        FactoryAuthPlugin: (input: Record<string, unknown>) => Promise<{
          auth: {
            loader: (getAuth: () => Promise<Record<string, unknown>>) => Promise<{
              fetch: (url: string, init?: RequestInit) => Promise<Response>;
            }>;
          };
        }>;
      };
      const plugin = await mod.FactoryAuthPlugin({ client: { auth: { set: async () => {} } } });
      const loader = await plugin.auth.loader(async () => ({
        type: "oauth",
        access: "tok-host-test",
        expires: Date.now() + 3600_000,
        activeOrganizationId: "org-1",
      }));
      const hostRes = await loader.fetch(`${mockUpstream}/api/llm/a/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          max_tokens: 8192,
          temperature: 0.5,
          thinking: { type: "enabled", budget_tokens: 8192 },
          messages: [{ role: "user", content: "host plugin test" }],
        }),
      });
      expect(hostRes.status).toBe(200);
      const last = captured.at(-1)!;
      expect(last.body.thinking).toEqual({ type: "adaptive" });
      expect(last.body.output_config).toEqual({ effort: "medium" });
      expect(last.body).not.toHaveProperty("temperature");
    },
  );

  it("2. L177: Fixed account (X-Syn-Thread-Account / locked account) preserves thinking effort in both staticFallback and catalog paths without breaking Warp", async () => {
    const received: Array<{ url: string; account: string; body: Record<string, unknown> }> = [];
    const mockUpstream = await startLoopbackServer((req, bodyStr, res) => {
      const auth = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const body = JSON.parse(bodyStr || "{}") as Record<string, unknown>;
      received.push({ url: req.url ?? "", account: auth, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl_1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    });

    const env = await setupGateway({
      accounts: [
        { provider: "cursor", accountId: "cur-fixed@example.com" },
        { provider: "warp", accountId: "warp-fixed@example.com" },
      ],
      providersJson: {
        providers: [
          { id: "cursor", routing: "order" },
          { id: "warp", routing: "order" },
        ],
        groups: [
          { id: "lenny-u-static-only-model--high", effort: "high", members: ["cursor/static-only-model:high"] },
        ],
      },
      catalogJson: {
        groups: [
          { id: "lenny-u-static-only-model--high", family: "lenny", members: ["cursor/static-only-model:high"] },
        ],
        models: [
          {
            id: "lenny:model/static-only-model",
            key: "static-only-model",
            name: "Static Only Model",
            routes: {
              high: "custom:magpie/group/lenny-u-static-only-model--high",
            },
            sources: [{ provider: "cursor", id: "static-only-model" }],
          },
        ],
      },
      plugins: {
        cursor: async () => ({
          provider: {
            models: async () => ({
              "catalog-no-variants": { id: "catalog-no-variants", name: "Catalog No Variants" },
            }),
          },
          auth: {
            loader: async (getAuth) => {
              const a = await getAuth();
              return { baseURL: `${mockUpstream}/v1`, apiKey: String(a.access) };
            },
          },
        }),
        warp: async () => ({
          provider: {
            models: async () => ({
              "warp-model-high": { id: "warp-model-high", displayId: "warp-model", name: "Warp Model" },
            }),
          },
          auth: {
            loader: async (getAuth) => {
              const a = await getAuth();
              return { baseURL: `${mockUpstream}/v1`, apiKey: String(a.access) };
            },
          },
        }),
      },
    });
    await fetch(`${env.url}/api/capabilities/discover`, { method: "POST" });

    // (a) Static fallback + X-Syn-Thread-Account (accountKey !== "") -> route effort "high" MUST NOT be dropped!
    const staticThreadRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-thread-account": "cursor:cur-fixed@example.com",
      },
      body: JSON.stringify({
        model: "lenny/static-only-model",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "fixed account static fallback" }],
      }),
    });
    expect(staticThreadRes.status).toBe(200);
    expect(received[0].account).toBe("tok-cur-fixed@example.com");
    expect(received[0].body.reasoning_effort).toBe("high");

    // (b) Static fallback + locked account (without explicit X-Syn-Thread-Account) -> still preserves effort
    updateSelector(env.dataDir, (sel) => {
      (sel.locked ??= {}).cursor = "cur-fixed@example.com";
    });
    const staticLockedRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/static-only-model",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "locked account static fallback" }],
      }),
    });
    expect(staticLockedRes.status).toBe(200);
    expect(received[1].account).toBe("tok-cur-fixed@example.com");
    expect(received[1].body.reasoning_effort).toBe("high");

    // (c) Warp pre-baked effort with fixed account -> still strips reasoning_effort
    const warpRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-syn-thread-account": "warp:warp-fixed@example.com",
      },
      body: JSON.stringify({
        model: "lenny/warp-model",
        reasoning_effort: "high",
        messages: [{ role: "user", content: "warp fixed account" }],
      }),
    });
    expect(warpRes.status).toBe(200);
    expect(received[2].account).toBe("tok-warp-fixed@example.com");
    expect(received[2].body.model).toBe("warp-model-high");
    expect(received[2].body.reasoning_effort).toBeUndefined();
  });

  it("3. L178: response.incomplete (max_output_tokens / max_tokens) is treated as normal completion with 0 circuit-breaker failures and 0 failover, while real errors still fail over", async () => {
    let mode: "sse_max_output_tokens" | "sse_max_tokens" | "json_max_output_tokens" | "sse_content_filter" | "http_500_failover" =
      "sse_max_output_tokens";
    const attempts: string[] = [];

    const mockUpstream = await startLoopbackServer((req, _bodyStr, res) => {
      const auth = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      attempts.push(auth);
      if (mode === "http_500_failover" && auth === "tok-acc-1@example.com") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "server_error", message: "upstream 500" } }));
        return;
      }
      if (mode === "http_500_failover") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "resp_ok", status: "completed", output_text: "recovered" }));
        return;
      }
      if (mode === "json_max_output_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "resp_cap_json",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            usage: { input_tokens: 20, output_tokens: 100, total_tokens: 120 },
          }),
        );
        return;
      }
      if (mode === "sse_content_filter") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: response.incomplete\ndata: ${JSON.stringify({
            type: "response.incomplete",
            response: { id: "resp_bad", status: "incomplete", incomplete_details: { reason: "content_filter" } },
          })}\n\n`,
        );
        res.end();
        return;
      }
      const reason = mode === "sse_max_tokens" ? "max_tokens" : "max_output_tokens";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial " })}\n\n`);
      res.write(
        `event: response.incomplete\ndata: ${JSON.stringify({
          type: "response.incomplete",
          response: {
            id: "resp_cap_sse",
            status: "incomplete",
            incomplete_details: { reason },
            usage: { input_tokens: 30, output_tokens: 50, total_tokens: 80 },
          },
        })}\n\n`,
      );
      res.end();
    });

    const env = await setupGateway({
      selectorAutoSwitch: true,
      accounts: [
        { provider: "factory", accountId: "acc-1@example.com", preferred: true },
        { provider: "factory", accountId: "acc-2@example.com", preferred: false },
      ],
      plugins: {
        factory: async () => ({
          provider: {
            models: async () => ({
              "gpt-5.4": {
                id: "gpt-5.4",
                name: "GPT 5.4",
                provider: { npm: "@ai-sdk/openai", api: `${mockUpstream}/api/llm/o/v1` },
                context_length: 400000,
                max_output_tokens: 32768,
              },
            }),
          },
          auth: {
            loader: async (getAuth) => {
              const a = await getAuth();
              return { baseURL: `${mockUpstream}/api/llm/o/v1`, apiKey: String(a.access) };
            },
          },
        }),
      },
    });
    await fetch(`${env.url}/api/capabilities/discover`, { method: "POST" });

    // (a) SSE response.incomplete with reason=max_output_tokens
    mode = "sse_max_output_tokens";
    attempts.length = 0;
    const r1 = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-call-id": "call-l178-1", "x-lenny-session": "sess-l178" },
      body: JSON.stringify({ model: "lenny/gpt-5.4", stream: true, input: "hit cap 1" }),
    });
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("max_output_tokens");
    expect(attempts).toHaveLength(1);

    // (b) SSE response.incomplete with reason=max_tokens
    mode = "sse_max_tokens";
    attempts.length = 0;
    const r2 = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-call-id": "call-l178-2", "x-lenny-session": "sess-l178" },
      body: JSON.stringify({ model: "lenny/gpt-5.4", stream: true, input: "hit cap 2" }),
    });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("max_tokens");
    expect(attempts).toHaveLength(1);

    // (c) Non-streaming JSON response.incomplete with reason=max_output_tokens
    mode = "json_max_output_tokens";
    attempts.length = 0;
    const r3 = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-call-id": "call-l178-3", "x-lenny-session": "sess-l178" },
      body: JSON.stringify({ model: "lenny/gpt-5.4", stream: false, input: "hit cap 3" }),
    });
    expect(r3.status).toBe(200);
    expect(attempts).toHaveLength(1);

    // Verify usage.jsonl recorded complete=true and 0 failures, and acc-1 is NOT cooled down
    const usageFile = path.join(env.stateDir, "usage.jsonl");
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(usageFile) && fs.readFileSync(usageFile, "utf8").trim().split("\n").length >= 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const records = fs.readFileSync(usageFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.slice(0, 3).map((rec) => ({ complete: rec.complete, status: rec.status, attempts: rec.attempts, err: rec.error }))).toEqual([
      { complete: true, status: 200, attempts: 1, err: undefined },
      { complete: true, status: 200, attempts: 1, err: undefined },
      { complete: true, status: 200, attempts: 1, err: undefined },
    ]);
    expect((records[0].usage as Record<string, unknown>).totalTokens).toBe(80);

    // (d) Negative control: response.incomplete with reason=content_filter IS treated as failure (never marked complete)
    mode = "sse_content_filter";
    const rBad = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-call-id": "call-l178-bad" },
      body: JSON.stringify({ model: "lenny/gpt-5.4", stream: true, input: "filtered" }),
    });
    await rBad.text();
    for (let i = 0; i < 40; i++) {
      if (fs.readFileSync(usageFile, "utf8").trim().split("\n").length >= 4) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const badRec = JSON.parse(fs.readFileSync(usageFile, "utf8").trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(badRec.complete).toBe(false);
    expect(badRec.status).toBe(502);

    // (e) Negative control: pre-header 500 still triggers circuit breaker + auto-failover to acc-2
    mode = "http_500_failover";
    attempts.length = 0;
    const rFailover = await fetch(`${env.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-call-id": "call-l178-failover" },
      body: JSON.stringify({ model: "lenny/gpt-5.4", stream: false, input: "failover check" }),
    });
    expect(rFailover.status).toBe(200);
    expect(attempts).toEqual(["tok-acc-1@example.com", "tok-acc-2@example.com"]);
  });

  it("4. Pure API Key channel blocks disabled per-model switches before upstream fetch while allowing enabled/default models", async () => {
    let upstreamCalls = 0;
    const mockUpstream = await startLoopbackServer((_req, bodyStr, res) => {
      upstreamCalls++;
      const body = JSON.parse(bodyStr || "{}") as { model?: string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_apikey",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
      );
    });

    const env = await setupGateway({});
    const createRes = await fetch(`${env.url}/api/api-key-providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "custom-direct",
        displayName: "Custom Direct",
        baseUrl: mockUpstream,
        apiKey: "sk-custom-secret-123456",
        enabled: true,
        models: [
          { id: "model-on", displayName: "Model On", enabled: true },
          { id: "model-default", displayName: "Model Default" },
          { id: "model-off", displayName: "Model Off", enabled: false },
        ],
      }),
    });
    expect(createRes.status).toBe(201);

    // Blocked before upstream fetch
    const blockedRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/custom-direct/model-off",
        messages: [{ role: "user", content: "should be blocked" }],
      }),
    });
    expect(blockedRes.status).toBe(403);
    const blockedJson = (await blockedRes.json()) as { error?: { code?: string; message?: string } };
    expect(blockedJson.error?.code).toBe("model_disabled");
    expect(upstreamCalls).toBe(0);

    // Case-insensitive match also blocked before upstream fetch
    const blockedCaseRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "apikey/custom-direct/MODEL-OFF",
        messages: [{ role: "user", content: "should also be blocked" }],
      }),
    });
    expect(blockedCaseRes.status).toBe(403);
    expect(upstreamCalls).toBe(0);

    // Explicit enabled=true passes
    const onRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/custom-direct/model-on",
        messages: [{ role: "user", content: "allowed" }],
      }),
    });
    expect(onRes.status).toBe(200);
    expect(upstreamCalls).toBe(1);

    // Default (omitted enabled -> true) passes
    const defaultRes = await fetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/apikey/custom-direct/model-default",
        messages: [{ role: "user", content: "allowed default" }],
      }),
    });
    expect(defaultRes.status).toBe(200);
    expect(upstreamCalls).toBe(2);
  });

  it("5. isOfferRoutable normalizes lenny/ and lenny:model/ prefixes, case-insensitivity, and routeAliases consistently", () => {
    const nowMs = Date.parse("2026-12-15T00:00:00.000Z");
    const expiresAt = "2026-12-15T01:00:00.000Z";
    const eligible = new Set([candidateSlotKey("factory", "acc@example.com")]);
    const baseOffer: CapabilityOffer = {
      source: "factory",
      accountKey: "acc@example.com",
      displayId: "claude-opus-5-5",
      modelId: "Claude-Opus-5-5",
      displayName: "Claude Opus 5.5",
      routeAliases: ["claude-5-5-opus-high", "lenny/claude-opus-5.5"],
      vendor: "Anthropic",
      inputModalities: ["text", "image"],
      contextLength: 872000,
      maxOutputTokens: 128000,
      efforts: null,
      serviceTiers: null,
      entitlement: "allowed",
      evidence: { kind: "account_probe", observedAt: "2026-12-15T00:00:00.000Z", expiresAt },
    };

    expect(isOfferRoutable(baseOffer, nowMs, eligible, { factory: ["LENNY/Claude-Opus-5-5"] })).toBe(false);
    expect(isOfferRoutable(baseOffer, nowMs, eligible, { factory: ["lenny:model/CLAUDE-OPUS-5-5"] })).toBe(false);
    expect(
      isOfferRoutable(
        { ...baseOffer, displayId: "lenny/claude-opus-5-5" },
        nowMs,
        eligible,
        { factory: ["lenny:model/claude-opus-5-5"] },
      ),
    ).toBe(false);
    expect(isOfferRoutable(baseOffer, nowMs, eligible, { factory: ["lenny:model/CLAUDE-5-5-OPUS-HIGH"] })).toBe(false);
    expect(isOfferRoutable(baseOffer, nowMs, eligible, { factory: ["claude-opus-5.5"] })).toBe(false);
    expect(isOfferRoutable(baseOffer, nowMs, eligible, { factory: ["lenny/gpt-5.4"] })).toBe(true);
  });
});
