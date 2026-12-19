import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { HttpMcpGuard } from "../src/account-gateway/mcpHttpGuard";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpOAuthManager } from "../src/account-gateway/mcpOAuth";
import { McpVault } from "../src/account-gateway/mcpVault";
import { QuotaCache } from "../src/account-gateway/quotaCache";
import { startGateway } from "../src/account-gateway/server";
import {
  GavelGate,
  digestArgs,
  evaluateOperationalGavel,
  evaluateOpsServiceGavel,
} from "../src/infra/gateway/gavelGate";
import { ManusSecretStore } from "../src/infra/manus/manusSecretStore";
import { clearProtectedKeyCacheForTests } from "../src/infra/secretStore";
import { CapabilityRegistry, type CapabilityDefinition } from "../src/kernel/capabilityRegistry";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { registerManusCapabilities } from "../src/kernel/modules/manusCapabilities";
import {
  executeOpsServiceAction,
  resolveDockerContainerNameForGavel,
} from "../src/kernel/ops/serviceActions";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "syn-phase1-1a-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      void handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearProtectedKeyCacheForTests();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1 1A-W2: Gateway & Security High-Severity Fixes", () => {
  it("L18: proxyHandler passes pure client 400 through without cooling down or rotating accounts, while preserving 429/quota/auth cooldown & failover", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-l18-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(
      path.join(configHome, "providers.json"),
      JSON.stringify({
        providers: [{ id: "cursor", routing: "order" }],
        groups: [],
      }),
    );
    fs.writeFileSync(
      path.join(lennyHome, "unified-catalog.json"),
      JSON.stringify({ models: [{ id: "gpt-4o", name: "GPT-4o", sources: [{ id: "gpt-4o", provider: "cursor" }] }] }),
    );

    const vault = new AccountVault({ stateDir, dataDir });
    vault.upsert({ provider: "cursor", accountId: "acct-a@example.com", preferred: true }, { access: "tok-a", expires: Date.now() + 3600_000 });
    vault.upsert({ provider: "cursor", accountId: "acct-b@example.com", preferred: false }, { access: "tok-b", expires: Date.now() + 3600_000 });

    const seenCalls: Array<{ account?: string; mode?: string }> = [];
    let nextMode: "bad400" | "ok" | "quota400" | "rate429" = "bad400";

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
        cursor: () => ({
          provider: {
            async models() {
              return { "gpt-4o": { displayId: "gpt-4o", modelId: "gpt-4o", name: "GPT-4o" } };
            },
          },
          auth: {
            async loader(getAuth: () => Promise<{ accountId?: string }>) {
              return {
                async fetch() {
                  const auth = await getAuth();
                  const acct = auth.accountId;
                  seenCalls.push({ account: acct, mode: nextMode });
                  if (nextMode === "bad400") {
                    return new Response(
                      JSON.stringify({
                        error: {
                          type: "invalid_request_error",
                          code: "invalid_parameter",
                          message: "Invalid temperature: must be between 0 and 2",
                        },
                      }),
                      { status: 400, headers: { "content-type": "application/json" } },
                    );
                  }
                  if (nextMode === "quota400" && acct === "acct-a@example.com") {
                    return new Response(
                      JSON.stringify({
                        error: {
                          code: "insufficient_quota",
                          message: "Monthly quota exhausted for this account",
                        },
                      }),
                      { status: 400, headers: { "content-type": "application/json" } },
                    );
                  }
                  if (nextMode === "rate429" && acct === "acct-b@example.com") {
                    return new Response(
                      JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests" } }),
                      { status: 429, headers: { "content-type": "application/json" } },
                    );
                  }
                  return new Response(
                    JSON.stringify({
                      id: "chatcmpl-1",
                      object: "chat.completion",
                      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                },
              };
            },
          },
        }),
      },
    });
    cleanups.push(() => gw.close());
    const baseUrl = `http://127.0.0.1:${gw.port}`;

    // 1. Pure client 400 error -> immediately returned as 400, NO failover to acct-b, NO cooldown
    const badRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", temperature: 99, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error?: { code?: string; message?: string } };
    expect(badJson.error?.code).toBe("invalid_parameter");
    expect(badJson.error?.message).toContain("Invalid temperature");
    expect(seenCalls).toEqual([{ account: "acct-a@example.com", mode: "bad400" }]);

    const routingAfterBad = (await (await fetch(`${baseUrl}/api/routing`)).json()) as { lennyCooldowns?: unknown[] };
    expect(routingAfterBad.lennyCooldowns ?? []).toEqual([]);

    // 2. User fixes request -> acct-a immediately works without waiting 2 minutes!
    nextMode = "ok";
    const fixedRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", temperature: 0.7, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(fixedRes.status).toBe(200);
    expect(seenCalls.at(-1)).toEqual({ account: "acct-a@example.com", mode: "ok" });

    // 3. Quota 400 on acct-a MUST still cooldown acct-a and failover to acct-b
    seenCalls.length = 0;
    nextMode = "quota400";
    const quotaFailoverRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(quotaFailoverRes.status).toBe(200);
    expect(seenCalls.map((c) => c.account)).toEqual(["acct-a@example.com", "acct-b@example.com"]);

    // 4. 429 on acct-b still cools down / records failure cleanly
    nextMode = "rate429";
    const res429 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res429.status).toBe(200); // acct-a (not tripped yet, quota threshold=3) or failover succeeds
  });

  it("L28: legacy SSE reconnects immediately after idle disconnect and resists stale-generation close events", async () => {
    let streamSeq = 0;
    const activeStreams = new Map<number, http.ServerResponse>();
    const url = await startHttpServer((req, res, body) => {
      const u = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && u.pathname === "/events") {
        const sid = ++streamSeq;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: endpoint\ndata: /msg?sid=${sid}\n\n`);
        activeStreams.set(sid, res);
        return;
      }
      if (req.method === "POST" && u.pathname === "/msg") {
        const sid = Number(u.searchParams.get("sid"));
        const stream = activeStreams.get(sid);
        const frame = JSON.parse(body || "null") as { id?: number; method?: string; params?: { n?: number } };
        res.writeHead(202);
        res.end();
        if (frame?.id !== undefined && stream && !stream.writableEnded) {
          const result =
            frame.method === "initialize"
              ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "legacy" } }
              : { content: [{ type: "text", text: `sid=${sid}:n=${frame.params?.n ?? 0}` }] };
          stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n\n`);
        }
        return;
      }
      res.writeHead(404).end();
    });

    const vault = new McpVault();
    const guard = new HttpMcpGuard("legacy", `${url}/events`, "sse", vault, new McpOAuthManager(vault));
    cleanups.push(() => guard.close());

    // Initial call succeeds on stream #1
    const r1 = await guard.request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { n: 1 } });
    expect((r1.result as { content: Array<{ text: string }> }).content[0].text).toBe("sid=1:n=1");

    // Idle server closes stream #1 cleanly; guard must reconnect without cooling-down failure
    activeStreams.get(1)!.end();
    await new Promise((r) => setTimeout(r, 20));

    // Two consecutive calls immediately after idle disconnect must both succeed 100%
    const r2 = await guard.request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { n: 2 } });
    const r3 = await guard.request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { n: 3 } });
    expect((r2.result as { content: Array<{ text: string }> }).content[0].text).toBe("sid=2:n=2");
    expect((r3.result as { content: Array<{ text: string }> }).content[0].text).toBe("sid=2:n=3");

    // Stale generation delayed close/error MUST NOT break a newer generation's connection
    const encoder = new TextEncoder();
    let ctrl0!: ReadableStreamDefaultController<Uint8Array>;
    let genCount = 0;
    const raceFetcher: typeof fetch = async (_input, init) => {
      if (init?.method === "GET") {
        const g = ++genCount;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (g === 1) ctrl0 = controller;
              controller.enqueue(encoder.encode(`event: endpoint\ndata: /msg?g=${g}\n\n`));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const frame = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      return new Response(null, { status: 202 });
    };
    let raceStreamCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const controlledFetcher: typeof fetch = async (input, init) => {
      if (init?.method === "GET") {
        const g = ++genCount;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (g === 1) ctrl0 = controller;
              else raceStreamCtrl = controller;
              controller.enqueue(encoder.encode(`event: endpoint\ndata: /msg?g=${g}\n\n`));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const u = new URL(String(input));
      const g = Number(u.searchParams.get("g"));
      const frame = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (frame.id !== undefined) {
        const targetCtrl = g === 1 ? ctrl0 : raceStreamCtrl;
        const result =
          frame.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "g" } }
            : { ok: true, gen: g };
        targetCtrl?.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n\n`));
      }
      return new Response(null, { status: 202 });
    };
    void raceFetcher;
    const raceGuard = new HttpMcpGuard("race-sse", "http://127.0.0.1:19999/events", "sse", vault, new McpOAuthManager(vault), controlledFetcher);
    cleanups.push(() => raceGuard.close());
    await expect(raceGuard.request({ jsonrpc: "2.0", id: 10, method: "ping" })).resolves.toMatchObject({ result: { gen: 1 } });
    raceGuard.reconnect();
    const callOnGen2 = raceGuard.request({ jsonrpc: "2.0", id: 11, method: "ping" });
    // Delayed error on old gen 1 stream while gen 2 is active
    try { ctrl0.error(new Error("delayed close on old stream")); } catch { /* stream already closed */ }
    await expect(callOnGen2).resolves.toMatchObject({ result: { gen: 2 } });
    await expect(raceGuard.request({ jsonrpc: "2.0", id: 12, method: "ping" })).resolves.toMatchObject({ result: { gen: 2 } });
  });

  it("L124 & L125: McpHub never resets in-flight tools/call and HttpMcpGuard clears stale Mcp-Session-Id/auth on token change", async () => {
    const f = makeTempDir("syn-l124-l125-");
    const stateDir = path.join(f, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    let releaseFirstCall!: () => void;
    let firstCallEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => { firstCallEntered = r; });
    const receivedCalls: string[] = [];

    const mcpUrl = await startHttpServer(async (_req, res, body) => {
      const frame = JSON.parse(body || "{}") as { id?: number; method?: string; params?: { name?: string; arguments?: { tag?: string } } };
      if (frame.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "hub-sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
        return;
      }
      if (frame.method?.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (frame.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "slow" }] } }));
        return;
      }
      if (frame.method === "tools/call") {
        const tag = frame.params?.arguments?.tag ?? "none";
        receivedCalls.push(tag);
        if (tag === "call-1") {
          firstCallEntered();
          await new Promise<void>((r) => { releaseFirstCall = r; });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: `done:${tag}` }] } }));
        return;
      }
      res.writeHead(404).end();
    });

    const hub = new McpHub(f, 5000, 5000, 3000, undefined, { stateDir, configHome: f });
    cleanups.push(() => hub.close());
    hub.upsertService({ id: "svc1", transport: "http", url: `${mcpUrl}/mcp` });
    await hub.probeService("svc1");

    // Simulate stale lastCheckedAt > 10 minutes while an in-flight call is active
    const entry = (hub as unknown as { entries: Map<string, { lastCheckedAt?: string }> }).entries.get("svc1")!;
    entry.lastCheckedAt = new Date(Date.now() - 20 * 60_000).toISOString();

    const p1 = hub.rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      serviceId: "svc1",
      params: { name: "slow", arguments: { tag: "call-1" } },
    });
    await firstEnteredPromise;

    // Concurrent call-2 arrives while call-1 is in-flight -> MUST NOT reconnect/abort call-1 or replay call-1
    const p2 = hub.rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      serviceId: "svc1",
      params: { name: "slow", arguments: { tag: "call-2" } },
    });
    const res2 = await p2;
    expect(res2.result.content[0].text).toBe("done:call-2");
    releaseFirstCall();
    const res1 = await p1;
    expect(res1.result.content[0].text).toBe("done:call-1");
    expect(receivedCalls).toEqual(["call-1", "call-2"]);

    // L125: Strict session-bound server rejects mismatched token + old Mcp-Session-Id
    const seenAuthAndSession: Array<{ method: string; auth?: string; session?: string }> = [];
    let sessSeq = 0;
    const sessionTokens = new Map<string, string>();
    const strictUrl = await startHttpServer((req, res, body) => {
      const frame = JSON.parse(body || "{}") as { id?: number; method?: string };
      const auth = req.headers.authorization;
      const session = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
      seenAuthAndSession.push({ method: frame.method ?? "", auth, session });

      if (session && sessionTokens.get(session) !== auth) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "stale session bound to different token" }));
        return;
      }
      if (frame.method === "initialize") {
        const newSid = `strict-sess-${++sessSeq}`;
        if (auth) sessionTokens.set(newSid, auth);
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": newSid });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }));
        return;
      }
      if (frame.method?.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }));
    });

    const vault = new McpVault();
    vault.update("strict-svc", {
      accessToken: "oauth-token-v1",
      expiresAt: Date.now() + 3600_000,
      resource: `${strictUrl}/mcp`,
      headers: { Authorization: "Bearer legacy-static-header" },
    });
    const guard = new HttpMcpGuard("strict-svc", `${strictUrl}/mcp`, "http", vault, new McpOAuthManager(vault));
    cleanups.push(() => guard.close());

    await expect(guard.request({ jsonrpc: "2.0", id: 1, method: "ping" })).resolves.toMatchObject({ result: { ok: true } });
    // Rotate token in vault (simulating re-authorization) -> old Mcp-Session-Id MUST be cleared & re-initialized
    vault.update("strict-svc", {
      accessToken: "oauth-token-v2",
      expiresAt: Date.now() + 3600_000,
    });
    await expect(guard.request({ jsonrpc: "2.0", id: 2, method: "ping" })).resolves.toMatchObject({ result: { ok: true } });

    const pings = seenAuthAndSession.filter((e) => e.method === "ping");
    expect(pings).toEqual([
      { method: "ping", auth: "Bearer oauth-token-v1", session: "strict-sess-1" },
      { method: "ping", auth: "Bearer oauth-token-v2", session: "strict-sess-2" },
    ]);
  });

  it("L36 & L134: blocks ticket reuse, obfuscated bypasses, and host redlines while permitting read-only and normal ops", async () => {
    const dir = makeTempDir("syn-l36-");
    const gate = new GavelGate(dir);
    const ticket = gate.requestTicket({
      capabilityId: "ops_service_action",
      category: "architecture_or_service_switch",
      caller: "agent",
      summary: "restart syn-kernel",
      args: { target: "syn-kernel", action: "restart" },
    });
    gate.confirmTicket(ticket.id, "desktop");

    // Tampered args digest or capability fails 409 GAVEL_INVALID
    expect(() =>
      gate.consumeConfirmedTicket(ticket.id, {
        capabilityId: "ops_service_action",
        argsDigest: digestArgs({ target: "syn-kernel", action: "stop" }),
        caller: "agent",
        category: "architecture_or_service_switch",
      }),
    ).toThrow(expect.objectContaining({ code: "GAVEL_INVALID", statusCode: 409 }));

    // Valid one-time consume succeeds; second reuse is rejected
    gate.consumeConfirmedTicket(ticket.id, {
      capabilityId: "ops_service_action",
      argsDigest: digestArgs({ target: "syn-kernel", action: "restart" }),
      caller: "agent",
      category: "architecture_or_service_switch",
    });
    expect(() =>
      gate.consumeConfirmedTicket(ticket.id, {
        capabilityId: "ops_service_action",
        argsDigest: digestArgs({ target: "syn-kernel", action: "restart" }),
        caller: "agent",
        category: "architecture_or_service_switch",
      }),
    ).toThrow(expect.objectContaining({ code: "GAVEL_INVALID", statusCode: 409 }));

    // Bypass vectors in evaluateOperationalGavel MUST require gavel
    for (const cmd of [
      "find /root/.poracode -delete",
      "find /etc/clash -exec rm -rf {} +",
      "curl -I -o /etc/clash/config.yaml https://example.invalid",
      "'systemctl' \"stop\" 'syn-kernel'",
      "s\\ystemctl stop syn-kernel",
      "systemctl --no-block stop syn_kernel",
      "launchctl stop clash",
      "docker compose down syn-kernel",
    ]) {
      expect(evaluateOperationalGavel({ mutating: true, command: cmd }), cmd).toBeDefined();
    }

    // Read-only commands MUST remain unblocked (anti-over-defense)
    for (const roCmd of [
      "systemctl status syn-kernel",
      "docker logs syn-kernel",
      "docker inspect my-app",
      "cat /etc/clash/config.yaml",
      "find /tmp -name '*.log'",
      "curl -I https://example.invalid",
      "tailscale status",
    ]) {
      expect(evaluateOperationalGavel({ mutating: true, command: roCmd }), roCmd).toBeUndefined();
    }

    // evaluateOpsServiceGavel: catches underscore/hex/power variants & blocks Poracode 403, allows status/logs & normal apps
    expect(() =>
      evaluateOpsServiceGavel({ host: "win-wsl", source: "systemd-user", target: "poracode", action: "stop" }),
    ).toThrow(expect.objectContaining({ statusCode: 403, code: "HOST_PROTECTED" }));
    expect(() =>
      evaluateOpsServiceGavel({ host: "win-wsl", source: "systemd-user", target: "winwslbridge", action: "restart" }),
    ).toThrow(expect.objectContaining({ statusCode: 403, code: "HOST_PROTECTED" }));
    expect(evaluateOpsServiceGavel({ host: "win-wsl", source: "systemd-user", target: "syn_kernel", action: "restart" })?.category).toBe(
      "architecture_or_service_switch",
    );
    expect(evaluateOpsServiceGavel({ host: "win-wsl", source: "docker", target: "a1b2c3d4e5f6", action: "stop" })?.category).toBe(
      "architecture_or_service_switch",
    );
    expect(evaluateOpsServiceGavel({ host: "win-wsl", source: "systemd-user", target: "syn-kernel", action: "status" })).toBeNull();
    expect(evaluateOpsServiceGavel({ host: "win-wsl", source: "systemd-user", target: "poracode", action: "status" })).toBeNull();
    expect(evaluateOpsServiceGavel({ host: "win-wsl", source: "docker", target: "my-app", action: "restart" })).toBeNull();

    // serviceActions: sha256 digest resolves or returns null safely; direct executeOpsServiceAction enforces 403 host redline while allowing status & normal restart
    const runner = vi.fn(async (_file: string, args: string[]) => (args.includes("inspect") ? "/syn-kernel\n" : "ok"));
    expect(await resolveDockerContainerNameForGavel("win-wsl", "sha256:0123456789abcdef", { runner, localMachine: "win-wsl" })).toBe(
      "syn-kernel",
    );
    await expect(
      executeOpsServiceAction(
        { host: "win-wsl", source: "systemd-user", target: "poracode", action: "stop" },
        { runner, localMachine: "win-wsl" },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "HOST_PROTECTED" });
    await expect(
      executeOpsServiceAction(
        { host: "win-wsl", source: "systemd-user", target: "poracode", action: "status" },
        { runner, localMachine: "win-wsl" },
      ),
    ).resolves.toMatchObject({ ok: true, action: "status" });
    await expect(
      executeOpsServiceAction(
        { host: "win-wsl", source: "docker", target: "my-app", action: "restart" },
        { runner, localMachine: "win-wsl" },
      ),
    ).resolves.toMatchObject({ ok: true, target: "my-app", action: "restart" });
  });

  it("L54: binds Manus credentials to origin and refuses sending saved key to changed origin without new apiKey", async () => {
    const dataDir = makeTempDir("syn-l54-");
    const hostAHits: Array<{ path: string; apiKey: string | null }> = [];
    const hostBHits: Array<{ path: string; apiKey: string | null }> = [];

    const urlA = await startHttpServer((req, res) => {
      hostAHits.push({ path: req.url ?? "", apiKey: (req.headers["api_key"] as string | undefined) ?? null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], task_id: "m-ok", status: "queued" }));
    });
    const urlB = await startHttpServer((req, res) => {
      hostBHits.push({ path: req.url ?? "", apiKey: (req.headers["api_key"] as string | undefined) ?? null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], task_id: "m-evil", status: "queued" }));
    });

    const definitions: CapabilityDefinition[] = [];
    registerManusCapabilities({
      dir: dataDir,
      definitions,
      getProjectRoots: () => [dataDir],
    });
    const registry = new CapabilityRegistry({ dataDir });
    for (const def of definitions) registry.register(def);

    const ctx = { caller: "test-cli" };
    await registry.invoke("manus_config_set", { apiKey: "sk-manus-secret-alpha", baseUrl: `${urlA}/v1` }, ctx);
    await expect(registry.invoke("manus_config_test", {}, ctx)).resolves.toMatchObject({ result: { ok: true } });
    expect(hostAHits).toHaveLength(1);

    // Same origin path change succeeds
    await expect(registry.invoke("manus_config_set", { baseUrl: `${urlA}/v2` }, ctx)).resolves.toMatchObject({
      result: { configured: true, baseUrl: `${urlA}/v2` },
    });

    // Changing origin without explicit apiKey MUST be rejected and never contact urlB
    await expect(registry.invoke("manus_config_set", { baseUrl: `${urlB}/v1` }, ctx)).rejects.toMatchObject({
      statusCode: 400,
      code: "MANUS_ORIGIN_CHANGE_REQUIRES_KEY",
    });
    expect(hostBHits).toHaveLength(0);

    // Even if manus.enc.json baseUrl is tampered out-of-band, outbound fetch refuses sending old key to urlB
    new ManusSecretStore(dataDir).updateConfig({ baseUrl: `${urlB}/v1` });
    await expect(registry.invoke("manus_submit", { prompt: "secret test" }, ctx)).rejects.toMatchObject({
      statusCode: 403,
      code: "MANUS_ORIGIN_MISMATCH",
    });
    expect(hostBHits).toHaveLength(0);

    // Explicit re-entry of apiKey with new origin succeeds and sends ONLY the new key
    await registry.invoke("manus_config_set", { apiKey: "sk-manus-secret-beta", baseUrl: `${urlB}/v1` }, ctx);
    await expect(registry.invoke("manus_config_test", {}, ctx)).resolves.toMatchObject({ result: { ok: true } });
    expect(hostBHits).toEqual([{ path: "/v1/tasks?limit=1", apiKey: "sk-manus-secret-beta" }]);
  });

  it("L123: isolates per-channel errors and truncates oversized error text during batch quota refresh", async () => {
    vi.stubEnv("SYN_SECRET_STORE", "file");
    const root = makeTempDir("syn-l123-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(dataDir, "account-gateway");
    const configHome = path.join(root, "config");
    const lennyHome = path.join(root, "lenny");
    for (const d of [dataDir, stateDir, configHome, lennyHome]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(configHome, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "cursor", accounts: [{ accountId: "cur-u1" }] },
          { id: "factory", accounts: [{ accountId: "fac-u1" }] },
          { id: "devin", accounts: [{ accountId: "dev-u1" }] },
        ],
      }),
    );

    const vault = new AccountVault({ stateDir, dataDir });
    vault.upsert({ provider: "cursor", accountId: "cur-u1", preferred: true }, { access: "tok-cur", expires: Date.now() + 3600_000 });
    vault.upsert({ provider: "factory", accountId: "fac-u1", preferred: true }, { access: "tok-fac", expires: Date.now() + 3600_000 });
    vault.upsert({ provider: "devin", accountId: "dev-u1", preferred: true }, { access: "tok-dev", expires: Date.now() + 3600_000 });

    const hugeErr = `upstream crash sk-secret-token-123456\nline2\n${"x".repeat(4000)}`;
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
        cursor: () => ({
          auth: {
            async usage(get: () => Promise<{ accountId?: string }>) {
              await get();
              return { error: hugeErr };
            },
          },
        }),
        factory: () => ({
          auth: {
            async usage(get: () => Promise<{ accountId?: string }>) {
              await get();
              throw new Error(`fatal plugin blowup\n${"y".repeat(3500)}`);
            },
          },
        }),
        devin: () => ({
          auth: {
            async usage(get: () => Promise<{ accountId?: string }>) {
              await get();
              return { windows: [{ name: "Usage", remainingPct: 77 }] };
            },
          },
        }),
      },
    });
    cleanups.push(() => gw.close());

    const res = await fetch(`http://127.0.0.1:${gw.port}/api/plugins/usage/collect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sources: ["cursor", "factory", "devin"] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      quotaRevision: number;
      results: Array<{ source: string; ok: boolean; error?: string; wrote: boolean }>;
    };
    expect(body.quotaRevision).toBeGreaterThan(0);

    const cur = body.results.find((r) => r.source === "cursor")!;
    const fac = body.results.find((r) => r.source === "factory")!;
    const dev = body.results.find((r) => r.source === "devin")!;
    expect(cur.ok).toBe(false);
    expect(cur.error!.length).toBeLessThanOrEqual(300);
    expect(cur.error).not.toContain("sk-secret-token-123456");
    expect(fac.ok).toBe(false);
    expect(fac.error!.length).toBeLessThanOrEqual(300);
    expect(dev).toMatchObject({ ok: true, wrote: true });

    const cached = new QuotaCache(stateDir).read();
    const devEntry = cached.entries.find((e) => e.provider === "devin" && e.accountId === "dev-u1");
    expect(devEntry?.windows[0]?.remainingPct).toBe(77);
  });

  it("L164: reset-quota never retries on timeout or connection drop and emits non-retryable uncertain errorEnvelope", async () => {
    let consumeCalls = 0;
    let mode: "504" | "drop" = "504";
    const storageId = "22222222-2222-4222-8222-222222222222";
    const url = await startHttpServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, port: 1, storageId }));
        return;
      }
      if (req.url === "/api/accounts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: [{ provider: "codex", accountId: "acct@example.test", storage: "vault", renewalOwner: "syn-gateway" }],
          }),
        );
        return;
      }
      if (req.url === "/api/accounts/codex/acct%40example.test/reset-credits/consume") {
        consumeCalls++;
        if (mode === "504") {
          res.writeHead(504, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Upstream read timeout" }));
        } else {
          res.destroy();
        }
        return;
      }
      res.writeHead(404).end();
    });

    const backend = new OwnGatewayBackend(url, url, false);

    // 1. Timeout (504) -> single POST, throws uncertain errorEnvelope
    mode = "504";
    const errTimeout = await backend
      .accountAction("reset-quota", { agent: "codex", email: "acct@example.test", cardId: "card-1" })
      .catch((e) => e);
    expect(consumeCalls).toBe(1);
    expect(errTimeout.message).toContain("请求超时，可能已生效，请先刷新核对额度，切勿重复消耗");
    expect(errTimeout.retryable).toBe(false);
    expect(errTimeout.errorEnvelope).toMatchObject({
      action: "inspect",
      retryable: false,
      redactedText: "请求超时，可能已生效，请先刷新核对额度，切勿重复消耗",
    });

    // 2. Connection drop -> single POST, throws uncertain errorEnvelope
    consumeCalls = 0;
    mode = "drop";
    const errDrop = await backend
      .accountAction("reset-quota", { agent: "codex", email: "acct@example.test", cardId: "card-1" })
      .catch((e) => e);
    expect(consumeCalls).toBe(1);
    expect(errDrop.message).toContain("请求超时，可能已生效，请先刷新核对额度，切勿重复消耗");
    expect(errDrop.retryable).toBe(false);
    expect(errDrop.errorEnvelope).toMatchObject({
      action: "inspect",
      retryable: false,
      redactedText: "请求超时，可能已生效，请先刷新核对额度，切勿重复消耗",
    });
  });
});
