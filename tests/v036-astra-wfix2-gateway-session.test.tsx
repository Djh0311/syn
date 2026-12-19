// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import WsClient from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import {
  canCombine1mAndFast,
  evaluateCandidateEligibility,
  resolveGatewayCooldownFact,
} from "../src/shared/contracts/lenny";
import type { Entry } from "../src/kernel/acpEntries";
import { AcpEngine } from "../src/kernel/acpEngine";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { LennyAutoResume } from "../src/kernel/lennyAutoResume";
import conversationsDomain from "../src/kernel/modules/conversations";
import { startKernel, type KernelOptions } from "../src/kernel/server";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import type { GatewayRoutingResponse, QuotaSource, WsEventPayload } from "../src/shared/protocol";
import { RemoteKernelClient } from "../src/shared/remoteClient";
import { FloatingActionCard } from "../src/renderer/widgets/AppShell/FloatingActionCard";
import { QuotaContext } from "../src/renderer/widgets/AppShell/SidebarQuotaStrip";
import { ThreadAccountSwitchRow } from "../src/renderer/widgets/AppShell/ThreadAccountSwitchRow";
import * as store from "../src/renderer/store/workbenchStore";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-v036-wfix2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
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

async function setupGateway(opts: {
  plugins?: Parameters<typeof startGateway>[0]["plugins"];
  providersJson?: Record<string, unknown>;
  unifiedCatalog?: Record<string, unknown>;
  vaultEntries?: Array<{ provider: string; accountId: string; access: string }>;
}) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const root = makeTempDir("syn-gw-wfix2-");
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
          { id: "warp", routing: "order" },
        ],
        groups: [],
      },
    ),
  );
  if (opts.unifiedCatalog) {
    fs.writeFileSync(path.join(lennyHome, "unified-catalog.json"), JSON.stringify(opts.unifiedCatalog));
  }
  if (opts.vaultEntries?.length) {
    const authObj: Record<string, { accountId: string; access: string; expires: number }> = {};
    for (const e of opts.vaultEntries) {
      authObj[`${e.provider}#${e.accountId}`] = {
        accountId: e.accountId,
        access: e.access,
        expires: Date.now() + 3600_000,
      };
    }
    fs.writeFileSync(path.join(configHome, "plugin-auth.json"), JSON.stringify(authObj));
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
  });
  cleanups.push(() => gw.close());
  return { root, dataDir, stateDir, configHome, lennyHome, gw, url: `http://127.0.0.1:${gw.port}` };
}

function readUsageRows(stateDir: string): Array<Record<string, unknown>> {
  const file = path.join(stateDir, "usage.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sseResponse(frames: string[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function nodeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
  const method = init.method ?? (input instanceof Request ? input.method : "GET");
  const reqHeaders = new Headers(input instanceof Request ? input.headers : init.headers);
  if (init.headers) {
    new Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
  }
  const headersObj: Record<string, string> = {};
  reqHeaders.forEach((v, k) => {
    headersObj[k] = v;
  });
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: headersObj, signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else if (v !== undefined) {
            resHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 500;
        resolve(new Response([204, 205, 304].includes(status) ? null : body, { status, headers: resHeaders }));
      });
    });
    req.on("error", reject);
    if (typeof init.body === "string") req.write(init.body);
    else if (init.body instanceof Uint8Array) req.write(init.body);
    req.end();
  });
}

const sessionMockScript = String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const root = path.dirname(process.argv[1]);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const reply = (id, result = {}) => send({ id, result });
const update = (sessionId, updatePayload) =>
  send({ method: "session/update", params: { sessionId, update: updatePayload } });

let inFlightPromptId = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id, params: p } = JSON.parse(line);
  if (!method) return;
  fs.appendFileSync(path.join(root, "rpc-calls.jsonl"), JSON.stringify({ method, params: p }) + "\n");
  if (method === "initialize") {
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === "session/new") {
    return reply(id, { sessionId: "sid-" + crypto.randomUUID(), models: { currentModelId: "agy-model" } });
  }
  if (method === "session/load") {
    return reply(id, { models: { currentModelId: "agy-model" } });
  }
  if (method === "session/cancel") {
    if (inFlightPromptId !== null) {
      reply(inFlightPromptId, { stopReason: "cancelled" });
      inFlightPromptId = null;
    }
    return;
  }
  if (method === "session/prompt") {
    const text = p.prompt?.[0]?.text ?? "";
    if (text.includes("release-hold")) {
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } });
      return reply(id, { stopReason: "end_turn" });
    }
    if (text.includes("hold-for-queue-steer")) {
      inFlightPromptId = id;
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "holding..." } });
      return;
    }
    if (text.includes("ask-multi")) {
      update(p.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "q-multi-1",
        title: "ask_question",
        status: "completed",
        rawInput: {
          questions: [
            {
              id: "q1",
              header: "范围",
              question: "先修哪一块？",
              multiSelect: false,
              options: [{ label: "网关" }, { label: "前端" }],
            },
            {
              id: "q2",
              header: "验证",
              question: "跑哪些检查？",
              multiSelect: true,
              options: [{ label: "单测" }, { label: "类型检查" }],
            },
          ],
        },
      });
      return reply(id, { stopReason: "end_turn" });
    }
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done:" + text } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (id !== undefined) reply(id);
});
`;

async function createKernelFixture(extra: KernelOptions = {}) {
  const root = makeTempDir("syn-kernel-wfix2-");
  const script = path.join(root, "mock-acp.mjs");
  const token = extra.authToken ?? randomUUID();
  fs.writeFileSync(script, sessionMockScript);
  const dataDir = path.join(root, "data");
  const entries: Entry[] = [
    {
      id: "agy",
      label: "AGY",
      command: process.execPath,
      args: [script],
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    },
  ];
  const gw = new GatewayService({
    dataDir,
    magpieConfigDir: root,
    lennyDir: root,
    machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
    execFileImpl: async () => {
      throw Error("No gateway process in fixture");
    },
    claudeStatusProvider: () => ({ loggedIn: false }),
  });
  gw.modelCatalog = async () => null;
  const kernel = await startKernel({
    port: 0,
    dataDir,
    authToken: token,
    entries,
    entriesFile: path.join(root, "entries.json"),
    disableAutoMagpie: true,
    gatewayService: gw,
    ...extra,
  });
  const client = new RemoteKernelClient(kernel.baseUrl, {
    token,
    fetch: nodeFetch as typeof fetch,
    WebSocket: WsClient as unknown as typeof WebSocket,
  });
  const events: WsEventPayload[] = [];
  const snap = await client.snapshot();
  const ws = await client.openSocket(snap.epoch, snap.seq, new AbortController().signal);
  ws.onmessage = (msg) => {
    const parsed = JSON.parse(String(msg.data));
    if (parsed.type === "event") events.push(parsed.event);
  };
  await new Promise<void>((resolve) => {
    ws.onopen = () => resolve();
  });
  cleanups.push(async () => {
    ws.close();
    await kernel.dispose();
  });
  const project = await client.createProject({ name: "wfix2-proj", cwd: root });
  return { root, kernel, client, events, project };
}

describe("Syn v0.3.6 W-Fix2 (A62-10/11/12/15/20/23)", () => {
  it("A62-10: detects silent EOF truncation & in-stream errors across all 4 protocols + JSON, never marks complete=true or clears cooldown", async () => {
    let mode = "";
    const plugin = () => ({
      provider: {
        async models() {
          return {
            "claude-opus-4-6": { displayId: "claude-opus-4-6", modelId: "claude-opus-4-6", name: "Claude", modalities: { input: ["text"] } },
            "gpt-5.3-codex": { displayId: "gpt-5.3-codex", modelId: "gpt-5.3-codex", name: "GPT", modalities: { input: ["text"] } },
            "gemini-2.5-pro": { displayId: "gemini-2.5-pro", modelId: "gemini-2.5-pro", name: "Gemini", modalities: { input: ["text"] } },
          };
        },
      },
      auth: {
        loader: async () => ({
          baseURL: "https://factory.mock/v1",
          fetch: async () => {
            if (mode === "openai-eof") {
              return sseResponse(['data: {"id":"c1","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n']);
            }
            if (mode === "openai-finish-err") {
              return sseResponse(['data: {"id":"c2","choices":[{"delta":{},"finish_reason":"error","error":{"message":"upstream choice err"}}]}\n\n']);
            }
            if (mode === "openai-ok") {
              return sseResponse([
                'data: {"id":"c3","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
                "data: [DONE]\n\n",
              ]);
            }
            if (mode === "anthropic-eof") {
              return sseResponse([
                'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"partial"}}\n\n',
              ]);
            }
            if (mode === "anthropic-err") {
              return sseResponse([
                'event: message_start\ndata: {"type":"message_start"}\n\n',
                'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
              ]);
            }
            if (mode === "anthropic-ok") {
              return sseResponse([
                'event: message_start\ndata: {"type":"message_start"}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
              ]);
            }
            if (mode === "responses-eof") {
              return sseResponse([
                'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n',
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
              ]);
            }
            if (mode === "responses-failed") {
              return sseResponse([
                'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"server_error","message":"failed mid stream"}}}\n\n',
              ]);
            }
            if (mode === "responses-ok") {
              return sseResponse([
                'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r2"}}\n\n',
              ]);
            }
            if (mode === "gemini-eof") {
              return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n']);
            }
            if (mode === "gemini-err") {
              return sseResponse(['data: {"error":{"code":500,"message":"gemini internal stream error"}}\n\n']);
            }
            if (mode === "gemini-ok") {
              return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n']);
            }
            if (mode === "json-truncated") {
              return new Response('{"id":"chat_trunc","choices":[', { status: 200, headers: { "content-type": "application/json" } });
            }
            if (mode === "json-err") {
              return Response.json({ error: { code: "rate_limit_exceeded", message: "json embedded error" } }, { status: 200 });
            }
            return Response.json({ id: "chat_ok", choices: [{ message: { role: "assistant", content: "ok" } }] });
          },
        }),
      },
    });

    const env = await setupGateway({
      plugins: { factory: plugin },
      providersJson: { providers: [{ id: "factory", routing: "order" }], groups: [] },
      vaultEntries: [{ provider: "factory", accountId: "fac-1", access: "tok-1" }],
    });

    const cases: Array<{ m: string; endpoint: string; model: string; expectedComplete: boolean; expectedCode?: string }> = [
      { m: "openai-eof", endpoint: "/v1/chat/completions", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_truncated" },
      { m: "openai-finish-err", endpoint: "/v1/chat/completions", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_error" },
      { m: "json-truncated", endpoint: "/v1/chat/completions", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_truncated" },
      { m: "json-err", endpoint: "/v1/chat/completions", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_error" },
      { m: "anthropic-eof", endpoint: "/v1/messages", model: "lenny/claude-opus-4-6", expectedComplete: false, expectedCode: "stream_truncated" },
      { m: "anthropic-err", endpoint: "/v1/messages", model: "lenny/claude-opus-4-6", expectedComplete: false, expectedCode: "stream_error" },
      { m: "responses-eof", endpoint: "/v1/responses", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_truncated" },
      { m: "responses-failed", endpoint: "/v1/responses", model: "lenny/gpt-5.3-codex", expectedComplete: false, expectedCode: "stream_error" },
      { m: "gemini-eof", endpoint: "/v1beta/models/gemini-2.5-pro:streamGenerateContent", model: "lenny/gemini-2.5-pro", expectedComplete: false, expectedCode: "stream_truncated" },
      { m: "gemini-err", endpoint: "/v1beta/models/gemini-2.5-pro:streamGenerateContent", model: "lenny/gemini-2.5-pro", expectedComplete: false, expectedCode: "stream_error" },
      { m: "openai-ok", endpoint: "/v1/chat/completions", model: "lenny/gpt-5.3-codex", expectedComplete: true },
      { m: "anthropic-ok", endpoint: "/v1/messages", model: "lenny/claude-opus-4-6", expectedComplete: true },
      { m: "responses-ok", endpoint: "/v1/responses", model: "lenny/gpt-5.3-codex", expectedComplete: true },
      { m: "gemini-ok", endpoint: "/v1beta/models/gemini-2.5-pro:streamGenerateContent", model: "lenny/gemini-2.5-pro", expectedComplete: true },
    ];

    for (const tc of cases) {
      // Clear any cooldowns tripped by earlier synthetic cases so each protocol case hits upstream directly.
      await nodeFetch(`${env.url}/api/routing/lenny/uncooldown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "factory" }),
      });
      mode = tc.m;
      const body =
        tc.endpoint === "/v1/messages"
          ? { model: tc.model, max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }
          : tc.endpoint === "/v1/responses"
            ? { model: tc.model, stream: true, input: "hi" }
            : tc.endpoint.includes("/models/")
              ? { contents: [{ role: "user", parts: [{ text: "hi" }] }] }
              : { model: tc.model, stream: !tc.m.startsWith("json-"), messages: [{ role: "user", content: "hi" }] };

      const res = await nodeFetch(`${env.url}${tc.endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      await res.text();
      await new Promise((r) => setTimeout(r, 25));

      const lastRow = readUsageRows(env.stateDir).at(-1)!;
      expect(lastRow.complete).toBe(tc.expectedComplete);
      if (tc.expectedComplete) {
        expect(lastRow.status).toBe(200);
      } else {
        expect(lastRow.status).toBe(502);
        expect(lastRow.errorCode).toBe(tc.expectedCode);
      }
    }

    // Verify 2 consecutive silent EOFs trip cooldown on that model and keep cooldown active (not cleared).
    await nodeFetch(`${env.url}/api/routing/lenny/uncooldown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "factory" }),
    });
    mode = "openai-eof";
    for (let i = 0; i < 2; i++) {
      const r = await nodeFetch(`${env.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "lenny/gpt-5.3-codex", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      await r.text();
    }
    const routingRes = (await (await nodeFetch(`${env.url}/api/routing`)).json()) as GatewayRoutingResponse;
    expect(routingRes.lennyCooldowns?.some((c) => c.source === "factory" && c.modelId === "gpt-5.3-codex")).toBe(true);
    const blockedRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/gpt-5.3-codex", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(blockedRes.status).toBe(503);
  });

  it("A62-11: shares gateway cooldown/paused/poolExcluded facts across resolveGatewayCooldownFact, LennyAutoResume, and ThreadAccountSwitchRow", async () => {
    const nowMs = Date.now();
    const futureIso = new Date(nowMs + 120_000).toISOString();
    const pastIso = new Date(nowMs - 5_000).toISOString();
    const cooldowns: NonNullable<GatewayRoutingResponse["lennyCooldowns"]> = [
      { key: "k1", source: "factory", accountId: "acc-model-cd", modelId: "claude-opus-4-6", tier: "protocol_error", reason: "400", untilAt: futureIso },
      { key: "k2", source: "factory", accountId: "acc-probe", tier: "transient_502", reason: "probing", untilAt: pastIso, probeInFlight: true },
    ];

    expect(
      resolveGatewayCooldownFact(cooldowns, { source: "factory", accountId: "acc-model-cd", modelId: "lenny/claude-opus-4-6", nowMs }).cooldownUntilMs,
    ).toBe(Date.parse(futureIso));
    expect(
      resolveGatewayCooldownFact(cooldowns, { source: "factory", accountId: "acc-model-cd", modelId: "gpt-5.3-codex", nowMs }).cooldownUntilMs,
    ).toBeNull();
    expect(
      resolveGatewayCooldownFact(cooldowns, { source: "factory", accountId: "acc-model-cd", nowMs }).cooldownUntilMs,
    ).toBeNull();
    const probeFact = resolveGatewayCooldownFact(cooldowns, { source: "factory", accountId: "acc-probe", nowMs });
    expect(probeFact.cooldownUntilMs).toBeGreaterThan(nowMs);
    expect(probeFact.probeAllowed).toBe(false);

    // LennyAutoResume skips poolExcluded and gateway-cooled accounts, and stops on pausedSource
    const dir = makeTempDir("syn-ar-wfix2-");
    const selected: Array<{ source: string; account: string }> = [];
    const stopped: Array<{ id: string; msg: string }> = [];
    let pausedSources: string[] = [];
    const ar = new LennyAutoResume(dir, {
      settings: () => ({ enabled: true, maxSwitchesPerTurn: 3, allowWaitForReset: false }),
      routing: async () => ({
        lennyCooldowns: cooldowns,
        lennyPausedSources: pausedSources,
        poolExcluded: [{ provider: "factory", account: "acc-excluded" }],
      }),
      accounts: async () => [
        { id: "acc-old", available: true, state: "exhausted", windows: [] } as unknown as QuotaSource["accounts"][number],
        { id: "acc-excluded", available: true, state: "ready", servablePct: 95, windows: [] } as unknown as QuotaSource["accounts"][number],
        { id: "acc-model-cd", available: true, state: "ready", servablePct: 90, windows: [] } as unknown as QuotaSource["accounts"][number],
        { id: "acc-probe", available: true, state: "ready", servablePct: 88, windows: [] } as unknown as QuotaSource["accounts"][number],
        { id: "acc-good", available: true, state: "ready", servablePct: 70, windows: [] } as unknown as QuotaSource["accounts"][number],
      ],
      select: async (source, account) => { selected.push({ source, account }); },
      resume: () => {},
      notify: () => {},
      stopped: (id, msg) => { stopped.push({ id, msg }); },
      valid: () => true,
    });
    cleanups.push(() => ar.dispose());

    await ar.exhausted({
      entryId: "lenny",
      threadId: "t-ar-1",
      provider: "factory",
      account: "acc-old",
      modelId: "lenny/claude-opus-4-6",
      retryCount: 0,
      requestId: "req-1",
    });
    expect(selected).toEqual([{ source: "factory", account: "acc-good" }]);

    // Now pause factory source -> AutoResume must not switch to acc-good
    selected.length = 0;
    pausedSources = ["factory"];
    await ar.exhausted({
      entryId: "lenny",
      threadId: "t-ar-2",
      provider: "factory",
      account: "acc-old",
      modelId: "lenny/claude-opus-4-6",
      retryCount: 0,
      requestId: "req-2",
    });
    expect(selected).toEqual([]);
    expect(stopped.some((s) => s.id === "t-ar-2")).toBe(true);

    // UI ThreadAccountSwitchRow + FloatingActionCard reads loadGatewayRouting + thread snapshot modelId
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });

    store.useWorkbench.setState({
      nodes: {
        "n-wfix2": {
          config: { nodeId: "n-wfix2", label: "Node", baseUrl: "http://localhost:1", token: "t" },
          status: "online",
          snapshot: {
            threads: [
              {
                threadId: "t-ui-1",
                projectId: "p1",
                entryId: "lenny",
                modelId: "lenny/claude-opus-4-6",
                title: "UI Thread",
                status: "idle",
                archived: false,
                originKind: "user",
                queuedCount: 0,
                createdAt: nowMs,
                updatedAt: nowMs,
                lastActivityAt: nowMs,
              },
            ],
          },
        } as never,
      },
    });

    vi.spyOn(store, "loadGatewayQuotas").mockResolvedValue({
      at: new Date(nowMs).toISOString(),
      machine: { machineId: "m1", displayName: "m1", hostname: "localhost", osKind: "linux" },
      sources: [
        {
          id: "factory",
          name: "Factory",
          kind: "lenny",
          health: "ok",
          remainingPct: 80,
          pools: [],
          accounts: [
            { id: "acc-model-cd", label: "acc-model-cd", available: true, state: "ready", servablePct: 90, windows: [] },
            { id: "acc-excluded", label: "acc-excluded", available: true, state: "ready", servablePct: 85, windows: [] },
            { id: "acc-ok", label: "acc-ok", available: true, state: "ready", servablePct: 80, windows: [] },
          ],
        },
        {
          id: "warp",
          name: "Warp",
          kind: "lenny",
          health: "ok",
          remainingPct: 75,
          pools: [],
          accounts: [
            { id: "warp-paused", label: "warp-paused", available: true, state: "ready", servablePct: 75, windows: [] },
          ],
        },
      ],
    });
    const routingSpy = vi.spyOn(store, "loadGatewayRouting").mockResolvedValue({
      at: new Date(nowMs).toISOString(),
      machine: { machineId: "m1", displayName: "m1", hostname: "localhost", osKind: "linux" },
      canChange: true,
      canArrangeAccounts: true,
      claudeNote: "",
      agy: { strategy: "", accounts: [], nextPools: [], nextSummary: null },
      codex: { strategy: "", accounts: [], nextPools: [], nextSummary: null },
      lenny: { routing: "", affinity: "session", groups: 0, multi: 0, mixed: false, sources: [] },
      lennyCooldowns: cooldowns,
      lennyPausedSources: ["warp"],
      poolExcluded: [{ provider: "factory", account: "acc-excluded" }],
      models: [],
      mcpConnections: [],
    });

    await act(async () => {
      root.render(
        h(
          QuotaContext.Provider,
          { value: { sources: [], loading: false, error: null, refresh: vi.fn() } as never },
          h(FloatingActionCard, {
            threadInfo: {
              nodeId: "n-wfix2",
              threadId: "t-ui-1",
              entryId: "lenny",
              threadStatus: "idle",
              currentAccount: "factory:other",
              isDraft: false,
            },
          }),
        ),
      );
    });
    const btn = host.querySelector('[data-testid="thread-account-switch-btn"]') as HTMLButtonElement;
    await act(async () => {
      btn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(routingSpy).toHaveBeenCalledWith("n-wfix2");
    const items = [...document.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[];
    const cdItem = items.find((b) => b.textContent?.includes("acc-model-cd"));
    const exItem = items.find((b) => b.textContent?.includes("acc-excluded"));
    const warpItem = items.find((b) => b.textContent?.includes("warp-paused"));
    const okItem = items.find((b) => b.textContent?.includes("acc-ok"));
    expect(cdItem?.disabled).toBe(false);
    expect(cdItem?.textContent).toContain("冷却中");
    expect(exItem?.disabled).toBe(false);
    expect(exItem?.textContent).toContain("已移出");
    expect(warpItem?.disabled).toBe(false);
    expect(warpItem?.textContent).toContain("已暂停");
    expect(okItem?.disabled).toBe(false);

    // Also verify ThreadAccountSwitchRow directly respects explicit modelId prop
    await act(async () => {
      root.render(
        h(ThreadAccountSwitchRow, {
          nodeId: "n-wfix2",
          threadId: "t-ui-1",
          entryId: "lenny",
          modelId: "lenny/gpt-5.3-codex",
          currentAccount: "factory:other",
        }),
      );
    });
    await act(async () => {
      (host.querySelector('[data-testid="thread-account-switch-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const codexItems = [...document.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[];
    expect(codexItems.find((b) => b.textContent?.includes("acc-model-cd"))?.disabled).toBe(false);
  });

  it("A62-12 & A62-15: staticFallback verifies image/long-context capabilities without leaking multi-source context; supports1mFast=false beats variant1mFastModelId", async () => {
    // A62-15: explicit supports1mFast: false beats static suffix ID
    expect(
      canCombine1mAndFast({
        baseModelId: "lenny/claude-opus-4-6",
        supports1m: true,
        supportsFast: true,
        supports1mFast: false,
        variant1mFastModelId: "lenny/claude-opus-4-6-1m-fast",
      }),
    ).toBe(false);
    expect(
      canCombine1mAndFast({
        baseModelId: "lenny/claude-opus-4-6",
        variant1mFastModelId: "lenny/claude-opus-4-6-1m-fast",
      }),
    ).toBe(true);

    // A62-12 unit arbiter checks
    expect(
      evaluateCandidateEligibility({
        source: "warp",
        requiresImage: true,
        supportsImage: null,
        requireVerifiedCapabilities: true,
      }),
    ).toMatchObject({ eligible: false, reasons: ["missing_image_capability"] });
    expect(
      evaluateCandidateEligibility({
        source: "warp",
        requiresContextLength: 64_000,
        contextLength: null,
        requireVerifiedCapabilities: true,
      }),
    ).toMatchObject({ eligible: false, reasons: ["context_length_insufficient"] });
    expect(
      evaluateCandidateEligibility({
        source: "warp",
        requiresContextLength: 100,
        contextLength: null,
        requireVerifiedCapabilities: true,
        explicitRequiredContext: false,
      }).eligible,
    ).toBe(true);

    // A62-12 live gateway staticFallback (no live discovery): multi-source model has context=1M, only factory declares 1M + image
    const routedTo: string[] = [];
    const makePlugin = (name: string) => () => ({
      auth: {
        loader: async () => ({
          baseURL: `https://${name}.mock/v1`,
          fetch: async () => {
            routedTo.push(name);
            return Response.json({ id: `${name}_1`, choices: [{ message: { role: "assistant", content: name } }] });
          },
        }),
      },
    });
    const env = await setupGateway({
      plugins: { warp: makePlugin("warp"), factory: makePlugin("factory") },
      providersJson: {
        providers: [
          { id: "warp", routing: "order" },
          { id: "factory", routing: "order" },
        ],
        groups: [],
      },
      unifiedCatalog: {
        models: [
          {
            id: "lenny:model/omni-static",
            key: "omni-static",
            name: "Omni Static",
            context: 1_000_000,
            sources: [
              { provider: "warp", id: "warp-omni" },
              { provider: "factory", id: "fac-omni", contextLength: 1_000_000, modalities: { input: ["text", "image"] } },
            ],
          },
          {
            id: "lenny:model/unknown-static",
            key: "unknown-static",
            name: "Unknown Static",
            context: 1_000_000,
            sources: [{ provider: "warp", id: "warp-unknown" }, { provider: "factory", id: "fac-unknown" }],
          },
        ],
      },
    });

    // Short text on unknown-static is allowed (does not over-block plain text)
    const shortRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lenny/unknown-static", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(shortRes.status).toBe(200);

    // Image & long-context on unknown-static (neither source has verified image/context) -> 503
    const imgBlockRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/unknown-static",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    });
    expect(imgBlockRes.status).toBe(503);

    const ctxBlockRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-required-context": "500000" },
      body: JSON.stringify({ model: "lenny/unknown-static", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(ctxBlockRes.status).toBe(503);

    // On omni-static, warp (first in order, unverified) is filtered out and factory (verified) handles image & 500k context
    routedTo.length = 0;
    const imgPassRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lenny/omni-static",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    });
    expect(imgPassRes.status).toBe(200);
    expect(routedTo).toEqual(["factory"]);

    routedTo.length = 0;
    const ctxPassRes = await nodeFetch(`${env.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-syn-required-context": "500000" },
      body: JSON.stringify({ model: "lenny/omni-static", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(ctxPassRes.status).toBe(200);
    expect(routedTo).toEqual(["factory"]);
  });

  it("A62-20 & A62-23: propagates TraceContext on queue/steer/persistent-bot-rollover and rejects partial/duplicate multi-question answers with 400 keeping card pending", async () => {
    const f = await createKernelFixture();

    // 1. A62-23: multi-question partial & duplicate answer rejection keeps card pending
    const qThread = await f.client.createThread({ projectId: f.project.projectId, entryId: "agy" });
    await f.client.sendMessage(qThread.threadId, { requestId: randomUUID(), text: "ask-multi" });
    await expect.poll(async () => (await f.client.getThreadDetail(qThread.threadId)).pendingQuestion?.toolCallId).toBe("q-multi-1");

    // Partial answer (only q1, missing q2) -> 400 and card stays pending
    await expect(
      f.client.answerQuestion(qThread.threadId, {
        toolCallId: "q-multi-1",
        answers: [{ questionId: "q1", selectedOptions: ["网关"] }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await f.client.getThreadDetail(qThread.threadId)).pendingQuestion).toMatchObject({
      toolCallId: "q-multi-1",
      status: "pending",
    });

    // Duplicate answer (q1 twice) -> 400 and card stays pending
    await expect(
      f.client.answerQuestion(qThread.threadId, {
        toolCallId: "q-multi-1",
        answers: [
          { questionId: "q1", selectedOptions: ["网关"] },
          { questionId: "q1", selectedOptions: ["前端"] },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await f.client.getThreadDetail(qThread.threadId)).pendingQuestion).toMatchObject({
      toolCallId: "q-multi-1",
      status: "pending",
    });
    expect(
      f.events.some(
        (e) =>
          e.type === "question-card-updated" &&
          e.threadId === qThread.threadId &&
          (e.card === null || e.card?.status === "expired"),
      ),
    ).toBe(false);

    // Complete valid answers for both q1 and q2 succeed
    const okAns = await f.client.answerQuestion(qThread.threadId, {
      toolCallId: "q-multi-1",
      answers: [
        { questionId: "q1", selectedOptions: ["网关"] },
        { questionId: "q2", selectedOptions: ["单测", "类型检查"] },
      ],
    });
    expect(okAns.ok).toBe(true);
    await expect.poll(async () => (await f.client.getThreadDetail(qThread.threadId)).thread.status).toBe("idle");

    // 2. A62-20: queueMessage HTTP trace propagation + mutateQueue("steer") preserving queued runId
    const traceThread = await f.client.createThread({ projectId: f.project.projectId, entryId: "agy" });
    await f.client.withTrace({ runId: "run-wfix2-hold" }).sendMessage(traceThread.threadId, {
      requestId: randomUUID(),
      text: "hold-for-queue-steer",
    });
    await expect.poll(async () => (await f.client.getThreadDetail(traceThread.threadId)).thread.status).toBe("running");

    const queuedReqId = randomUUID();
    const queuedRes = await f.client.withTrace({ runId: "run-wfix2-queued" }).queueMessage(traceThread.threadId, {
      requestId: queuedReqId,
      text: "release-hold-queued",
    });
    expect(queuedRes.runId).toBe("run-wfix2-queued");

    await f.client.mutateQueue(traceThread.threadId, { op: "steer", requestId: queuedReqId });
    await expect.poll(async () => (await f.client.getThreadDetail(traceThread.threadId)).thread.status).toBe("idle");

    const rpcLines = fs
      .readFileSync(path.join(f.root, "rpc-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; params?: { _meta?: { runId?: string }; prompt?: Array<{ text?: string }> } });
    const prompts = rpcLines.filter((r) => r.method === "session/prompt");
    expect(prompts.find((p) => p.params?.prompt?.[0]?.text?.includes("release-hold-queued"))?.params?._meta?.runId).toBe(
      "run-wfix2-queued",
    );

    // 3. A62-20: conversations.ts -> acpEngine.ts -> turnRunner.ts trace propagation on steer + persistent-bot rollover
    const dir2 = makeTempDir("syn-conv-trace-");
    const db = new IndexDb(dir2);
    const bus = new EventBus(() => {});
    const store2 = new TranscriptStore(dir2);
    const acpScript = path.join(dir2, "mock-acp.mjs");
    fs.writeFileSync(acpScript, sessionMockScript);
    const agyEntry: Entry = {
      id: "agy",
      label: "AGY",
      command: process.execPath,
      args: [acpScript],
      installed: true,
      automationAllowed: true,
      capabilities: { nativeCompact: false, mcp: false, loadSession: true, cancel: true },
      models: [],
    };
    const engine = new AcpEngine(db, store2, bus, dir2, [], () => agyEntry, () => {});
    cleanups.push(async () => {
      await engine.dispose();
      db.sql.close();
    });
    const proj2 = db.createProject("m1", "conv-proj", dir2);
    const archivedThread = db.createThread(proj2.projectId, "agy", "archived-bot-thread", null, {
      originKind: "bot",
      originId: "bot-rollover",
      botId: "bot-rollover",
    });
    db.update(archivedThread.threadId, { archived: true });
    const activeThread = db.createThread(proj2.projectId, "agy", "active-bot-thread", null, {
      originKind: "bot",
      originId: "bot-rollover",
      botId: "bot-rollover",
    });
    const convCtx = {
      db,
      bus,
      engine,
      deleting: new Set<string>(),
      entry: () => agyEntry,
      worktreeOperations: new Set<string>(),
      bots: {
        isMaintaining: () => false,
        waitMaintenance: async () => {},
        get: () => ({ botId: "bot-rollover", mode: "persistent", activeThreadId: activeThread.threadId }),
      },
    } as never;
    const threadsPostHandler = conversationsDomain.routes!(convCtx).find((r) => r.method === "POST" && r.path === "/api/threads")!.handler;

    // 3a. Rollover on archived bot thread steer -> sendMessage(activeThread) preserves trace
    const rolloverRes = (await threadsPostHandler({
      body: {
        section: "threads",
        id: archivedThread.threadId,
        action: "steer",
        method: "POST",
        data: { requestId: randomUUID(), text: "rollover-steer-msg" },
        headers: { "x-syn-run-id": "run-wfix2-rollover" },
        url: new URL(`http://localhost/api/threads/${archivedThread.threadId}/steer`),
        setAuditMeta: () => {},
        setUndo: () => {},
      },
    } as never)) as { thread: { threadId: string }; runId: string };
    expect(rolloverRes.thread.threadId).toBe(activeThread.threadId);
    expect(rolloverRes.runId).toBe("run-wfix2-rollover");
    await expect.poll(() => db.thread(activeThread.threadId).status).toBe("idle");

    // 3b. Direct steer on busy thread preserves trace through conversations -> acpEngine -> turnRunner
    const steerTarget = db.createThread(proj2.projectId, "agy", "steer-target");
    engine.sendMessage(steerTarget.threadId, { requestId: randomUUID(), text: "hold-for-queue-steer" }, false, undefined, {
      runId: "run-wfix2-initial",
    });
    await expect.poll(() => engine.busy(steerTarget.threadId)).toBe(true);

    const directSteerRes = (await threadsPostHandler({
      body: {
        section: "threads",
        id: steerTarget.threadId,
        action: "steer",
        method: "POST",
        data: { requestId: randomUUID(), text: "release-hold-direct-steer" },
        headers: { "x-syn-run-id": "run-wfix2-steer" },
        url: new URL(`http://localhost/api/threads/${steerTarget.threadId}/steer`),
        setAuditMeta: () => {},
        setUndo: () => {},
      },
    } as never)) as { runId: string };
    expect(directSteerRes.runId).toBe("run-wfix2-steer");
    await expect.poll(() => db.thread(steerTarget.threadId).status).toBe("idle");

    const convPrompts = fs
      .readFileSync(path.join(dir2, "rpc-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; params?: { _meta?: { runId?: string }; prompt?: Array<{ text?: string }> } })
      .filter((r) => r.method === "session/prompt");
    expect(convPrompts.find((p) => p.params?.prompt?.[0]?.text?.includes("rollover-steer-msg"))?.params?._meta?.runId).toBe(
      "run-wfix2-rollover",
    );
    expect(convPrompts.find((p) => p.params?.prompt?.[0]?.text?.includes("release-hold-direct-steer"))?.params?._meta?.runId).toBe(
      "run-wfix2-steer",
    );
  });
});
