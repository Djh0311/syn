import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { startGateway, type Options } from "../src/account-gateway/server";
import { ledgerReport, recordTurn } from "../src/kernel/usage/turnLedger";
import { readRequestLedger } from "../src/kernel/usage/requestLedger";
import { lines, type Row } from "../src/infra/gateway/storage";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "syn-m57a-server-"));
  const stateDir = join(root, "account-gateway");
  const configHome = join(root, "config"), lennyHome = join(root, "lenny");
  const owned: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    try { await Promise.allSettled(owned.map((close) => close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  function file(path: string, value: unknown, raw = false) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, raw ? String(value) : JSON.stringify(value));
    return target;
  }
  return { root, stateDir, file, async start(options: Partial<Options> = {}) {
    const gateway = await startGateway({ port: 0, mcpPort: 0, stateDir, configHome, lennyHome, onLog() {}, ...options });
    owned.push(gateway.close);
    return { ...gateway, main: base(gateway.port), mcp: base(gateway.mcpPort) };
  }, owned };
}
const base = (port: number) => "http://127.0.0.1:" + port;
const post = (url: string, body?: Row, headers?: Record<string, string>, method = "POST") => fetch(url, {
  method,
  headers: { "content-type": "application/json", ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const assertNoEcho = (value: string, ...markers: string[]) => {
  expect(markers.some((marker) => value.includes(marker))).toBe(false);
};
const rpc = (url: string, method: string, params?: Row, headers?: Record<string, string>, id = 1) =>
  post(url, { jsonrpc: "2.0", method, params, id: method.startsWith("notifications/") ? undefined : id }, {
    accept: "application/json, text/event-stream", ...headers,
  });
const hubTool = (url: string, name: string, args: Row, headers?: Record<string, string>) =>
  rpc(url, "tools/call", { name, arguments: args }, headers);
const initParams = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } };
const toolSchema = { type: "object" };
const stdioPeer = [
  'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
  'const f = JSON.parse(line); if (f.id === undefined) return;',
  'const result = f.method === "initialize" ? {protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"local",version:"1"}} :',
  'f.method === "tools/list" ? {tools:[{name:"echo",description:"Local echo",inputSchema:{type:"object"}}]} :',
  '{content:[{type:"text",text:"local-ok " + (process.env.FX_MARKER || "")}]};',
  'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:f.id,result}) + "\\n"); });',
].join("\n");

async function mockIdp(f: ReturnType<typeof fixture>) {
  const access = "fixture-access-" + randomUUID(), code = "fixture-code-" + randomUUID();
  let url: string, redirectUri: string | undefined, probeCount = 0;
  const challenges = new Map<string, string>();
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url!, url).pathname;
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const reply = (rows: Row, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(rows));
    if (path === "/.well-known/oauth-protected-resource") return reply({ resource: url + "/remote", authorization_servers: [url] });
    if (path === "/.well-known/oauth-authorization-server") return reply({ issuer: url, authorization_endpoint: url + "/authorize", token_endpoint: url + "/exchange", registration_endpoint: url + "/register" });
    if (path === "/register") {
      redirectUri = JSON.parse(Buffer.concat(body).toString()).redirect_uris[0];
      return reply({ client_id: "fixture-client" });
    }
    if (path === "/exchange") {
      const params = new URLSearchParams(Buffer.concat(body).toString());
      const redirect = params.get("redirect_uri") ?? "";
      const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
      if (params.get("code") !== code || challenges.get(redirect) !== challenge)
        return reply({ error: "invalid_grant" }, 400);
      return reply({ access_token: access, expires_in: 3600 });
    }
    if (path !== "/remote") return res.writeHead(404).end();
    if (req.headers.authorization !== "Bearer " + access)
      return res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="' + url + '/.well-known/oauth-protected-resource"' }).end();
    const frame = JSON.parse(Buffer.concat(body).toString());
    if (frame.id === undefined) return res.writeHead(202).end();
    if (frame.method === "tools/list") probeCount++;
    const result = frame.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "remote", version: "1" } }
      : frame.method === "tools/list"
        ? { tools: [{ name: "echo", description: "Remote echo", inputSchema: toolSchema }] }
        : { content: [{ type: "text", text: "remote-ok " + access }] };
    return reply({ jsonrpc: "2.0", id: frame.id, result });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = base((server.address() as AddressInfo).port);
  f.owned.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url, access, code, challenges, probes: () => probeCount, registered: () => redirectUri };
}

it("serves the Poracode-style Streamable HTTP lifecycle, stdio and OAuth tools on both ports", async () => {
  const f = fixture();
  const idp = await mockIdp(f);
  const peer = f.file("peer.cjs", stdioPeer, true);
  f.file("lenny/mcp/services/local.json", { transport: "stdio", command: process.execPath, args: [peer] });
  f.file("lenny/mcp/services/web.json", { transport: "http", url: idp.url + "/remote" });
  const upstreamFetch = vi.fn<typeof fetch>((...args) => fetch(...args));
  const g = await f.start({ fetch: upstreamFetch });
  const service = "/api/mcp/services/web";
  expect((await post(g.main + service + "/oauth/start", { callbackUrl: "http://example.invalid/oauth/callback" })).status).toBe(400);
  const auth = await post(g.main + service + "/oauth/start");
  expect(auth.status).toBe(200);
  const authData = await auth.json();
  expect(authData).toMatchObject({ serviceId: "web", redirectUri: g.mcp + "/oauth/callback", expiresAt: expect.any(Number) });
  expect(idp.registered()).toBe(authData.redirectUri);
  const challengeOf = (data: Row) => new URL(data.authUrl).searchParams.get("code_challenge")!;
  idp.challenges.set(authData.redirectUri, challengeOf(authData));
  const cb = authData.redirectUri + "?" + new URLSearchParams({ state: authData.state, code: idp.code });
  const callback = await fetch(cb);
  expect(callback.status).toBe(200);
  expect(callback.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await callback.text();
  expect(html).toContain("授权成功，可关闭此标签页");
  assertNoEcho(html, idp.code, idp.access, authData.state);
  await vi.waitFor(() => expect(idp.probes()).toBeGreaterThan(0));
  const replay = await fetch(cb + "&error_description=%3Cscript%3Eevil%3C%2Fscript%3E");
  expect(replay.status).toBe(400);
  assertNoEcho(await replay.text(), idp.code, idp.access, authData.state, "<script>");
  expect(upstreamFetch).toHaveBeenCalled();

  for (const listener of [g.main, g.mcp]) {
    const status = await (await fetch(listener + service + "/oauth/status")).json();
    expect(status).toEqual({ id: "web", authenticated: true, expiresAt: expect.any(Number), hasHeaders: false, hasEnv: false });
    const url = listener + "/mcp/hub";
    const initialize = await rpc(url, "initialize", initParams);
    expect(initialize.status).toBe(200);
    const session = initialize.headers.get("mcp-session-id");
    expect(session).toMatch(/^[a-f0-9-]{36}$/);
    const reply = await initialize.json();
    expect(reply.result.serverInfo.name).toBe("syn-account-gateway");
    const headers = { "mcp-session-id": session!, "mcp-protocol-version": reply.result.protocolVersion };
    expect((await rpc(url, "notifications/initialized", undefined, headers)).status).toBe(202);
    const get = await fetch(url, { headers: { ...headers, accept: "text/event-stream" } });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, DELETE");
    const listed = await (await rpc(url, "tools/list", {}, headers)).json();
    expect(listed.result.tools.map((t: Row) => t.name)).toEqual(["find_tools", "call_tool", "execute_code"]);
    const found = await (await hubTool(url, "find_tools", { query: "echo" }, headers)).json();
    expect(JSON.parse(found.result.content[0].text).tools.map((t: Row) => t.name).sort()).toEqual(["local__echo", "web__echo"]);
    for (const [name, result, expectedTail] of [
      ["local__echo", "local-ok", undefined],
      ["web__echo", "remote-ok", idp.access],
    ] as const) {
      const called = await hubTool(url, "call_tool", { name }, headers);
      expect(called.ok).toBe(true);
      const payload = await called.text();
      expect(payload).toContain(result);
      // 旧预期（F-002）：MCP tools/call 原样回显网关注入的 Vault 凭据
      // 新预期：完整保留业务结果，同时对象级结构化脱敏擦除网关注入的 Vault 凭据为 [REDACTED]
      // 依据：Wave 1 B-P0-7
      if (expectedTail) {
        expect(payload).not.toContain(expectedTail);
        expect(payload).toContain("[REDACTED]");
      }
    }
    expect((await fetch(url, { method: "DELETE", headers })).status).toBe(204);
    expect((await rpc(url, "tools/list", {}, headers)).status).toBe(404);

    const direct = listener + "/mcp";
    const legacyInit = await rpc(direct, "initialize", initParams);
    const legacySession = legacyInit.headers.get("mcp-session-id");
    expect(legacySession).toBeTruthy();
    const legacyList = await (await rpc(direct, "tools/list")).json();
    expect(legacyList.result.tools.map((t: Row) => t.name).sort()).toEqual(["local__echo", "web__echo"]);
    expect((await fetch(direct, { method: "DELETE", headers: { "mcp-session-id": legacySession! } })).status).toBe(204);
  }
  const alias = g.main + "/api/mcp/oauth/callback";
  const reauth = await (await post(g.mcp + service + "/reauth", { callbackUrl: alias })).json();
  expect(reauth).toMatchObject({ redirectUri: alias, authUrl: expect.any(String) });
  idp.challenges.set(alias, challengeOf(reauth));
  expect((await fetch(alias + "?" + new URLSearchParams({ state: reauth.state, code: idp.code }))).status).toBe(200);
  expect(await (await post(g.mcp + service + "/logout")).json()).toMatchObject({ authenticated: false });
  expect(await (await fetch(g.main + service + "/oauth/status")).json()).toMatchObject({ authenticated: false });
  const denied = await (await hubTool(g.mcp + "/mcp/hub", "call_tool", { name: "web__echo" })).json();
  expect(denied.result).toMatchObject({ isError: true });
});

it("creates custom MCP services and persists sealed edits without modifying discovered files", async () => {
  const f = fixture();
  const command = f.file("peer.cjs", stdioPeer, true);
  const library = f.file("config/mcp/library.json", { services: [{ name: "library fixture", transport: "stdio", command: process.execPath, args: [command] }] });
  const orig = readFileSync(library, "utf8");
  const g = await f.start();
  const marker = "fixture-value-" + randomUUID();
  const config = { id: "custom", transport: "stdio", command: process.execPath, args: [command], env: { FX_MARKER: marker } };
  const created = await post(g.mcp + "/api/mcp/services", config);
  expect(created.status).toBe(201);
  assertNoEcho(await created.text(), marker);
  expect((await post(g.main + "/api/mcp/services", config)).status).toBe(409);
  const service = "/api/mcp/services/custom";
  const status = await (await fetch(g.main + service + "/oauth/status")).json();
  expect(status).toMatchObject({ hasEnv: true });
  expect((await post(g.mcp + service + "/probe")).status).toBe(200);
  const replacement = "fixture-value-" + randomUUID();
  expect((await post(g.main + service, { env: { FX_MARKER: replacement } }, undefined, "PATCH")).status).toBe(200);
  expect((await post(g.main + service + "/reconnect")).status).toBe(200);
  const payload = await (await hubTool(g.main + "/mcp/hub", "call_tool", { name: "custom__echo" })).text();
  expect(payload).toContain("local-ok");
  // 旧预期（F-002）：MCP tools/call 原样回显环境变量注入的凭据
  // 新预期：完整保留业务结果（local-ok），同时擦除网关注入的凭据为 [REDACTED]
  // 依据：Wave 1 B-P0-7
  expect(payload).not.toContain(replacement);
  expect(payload).toContain("[REDACTED]");
  assertNoEcho(payload, marker);
  expect((await post(g.mcp + service, { enabled: false }, undefined, "PATCH")).status).toBe(200);
  expect(await (await post(g.main + service, { description: "new" }, undefined, "PATCH")).json()).toMatchObject({ description: "new", enabled: false, hasEnv: true, custom: true });
  const { storageId } = (await (await fetch(g.main + "/status")).json()) as { storageId: string };
  const confirmHeaders = { "x-syn-storage-id": storageId, "x-syn-mcp-confirm": "1" };
  const discovered = "/api/mcp/services/library-fixture";
  expect((await fetch(g.mcp + discovered, { method: "DELETE" })).status).toBe(428);
  const blocked = await fetch(g.mcp + discovered, { method: "DELETE", headers: confirmHeaders });
  expect(blocked.status).toBe(409);
  expect(await blocked.text()).toContain("只能停用");
  expect((await post(g.mcp + discovered, { description: "override" }, undefined, "PATCH")).status).toBe(200);

  const upstream = await mockIdp(f);
  const oldHeader = "fixture-static-" + randomUUID();
  const web = "/api/mcp/services/custom-web";
  expect((await post(g.main + "/api/mcp/services", { id: "custom-web", transport: "http", url: upstream.url + "/remote", headers: { "x-fixture": oldHeader } })).status).toBe(201);
  for (const url of ["http://example.invalid/mcp", "https://user:pass@example.invalid/mcp"]) {
    const bad = await post(g.main + web, { url, enabled: false }, undefined, "PATCH");
    expect(bad.status).toBe(400);
    assertNoEcho(await bad.text(), oldHeader);
  }
  for (const url of [upstream.url + "/new?code=" + oldHeader, upstream.url + "/" + oldHeader]) {
    const accepted = await post(g.main + web, { url }, undefined, "PATCH");
    expect(accepted.status).toBe(200);
    assertNoEcho(await accepted.text(), oldHeader);
  }
  const changed = await post(g.mcp + web, { url: upstream.url + "/new?view=tools", description: "new endpoint" }, undefined, "PATCH");
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ url: upstream.url + "/new", description: "new endpoint", enabled: true, hasHeaders: false });
  expect((await fetch(g.mcp + service, { method: "DELETE" })).status).toBe(428);
  const deleteCustom = await fetch(g.mcp + service, { method: "DELETE", headers: confirmHeaders });
  expect(deleteCustom.status).toBe(200);
  expect(await deleteCustom.json()).toEqual({ ok: true });
  expect((await fetch(g.main + service + "/oauth/status")).status).toBe(404);
  await g.close();
  const reopened = await f.start();
  const list = await (await fetch(reopened.main + "/api/mcp/connections")).json();
  expect(list.connections).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "custom-web", url: upstream.url + "/new", description: "new endpoint", hasHeaders: false }),
    expect.objectContaining({ name: "library fixture", transport: "stdio", description: "override", custom: false }),
  ]));
  expect(list.connections.some((c: Row) => c.id === "custom")).toBe(false);
  const recreated = await post(reopened.mcp + "/api/mcp/services", { ...config, env: undefined });
  expect(recreated.status).toBe(201);
  expect(await recreated.json()).toMatchObject({ id: "custom", enabled: true, hasEnv: false });
  expect(readFileSync(library, "utf8")).toBe(orig);
  assertNoEcho(readFileSync(join(f.stateDir, "mcp/overrides.json"), "utf8"), marker, replacement, oldHeader);
});

it("isolates a runaway usage plugin, filters credentials, blocks Claude before collection and reaps workers", async () => {
  // [旧预期：devin(挂死)+cursor(健康) 双插件 → 新预期：Batch 3 摘除 devin/cursor 旧插件后由唯一插件源 warp 分两次验证健康隔离与失控超时回收 → 依据：Delivery 4]
  const f = fixture();
  const warpPlugin = "config/plugins/opencode-warp-oz/index.mjs";
  const worker = f.file("worker.mjs", 'import { runPluginWorker } from ' + JSON.stringify(new URL("../src/account-gateway/pluginWorker.ts", import.meta.url).href) + '; await runPluginWorker();', true);
  const marker = "fixture-handle-" + randomUUID();
  f.file(warpPlugin, 'export default async () => ({ auth: { async usage() { return { pid: process.pid, remaining: 90, auth: { access: ' + JSON.stringify(marker) + ' } }; } } });', true);
  const g = await f.start({ workerEntry: worker, usageTimeoutMs: 1100 });
  const url = g.main + "/api/plugins/usage/collect";
  const blocked = await post(url, { sources: ["warp", "plugin:claude-team"] });
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { ruleId: "claude_team" } });
  const status = async () => (await (await fetch(g.main + "/api/plugins/status")).json()).plugins;
  expect((await status()).every((s: Row) => s.pid === null)).toBe(true);
  const collect = await post(url, { sources: ["warp"] });
  expect(collect.status).toBe(200);
  const payload = await collect.text();
  assertNoEcho(payload, marker);
  const { quotaRevision, results } = JSON.parse(payload);
  expect(quotaRevision).toBeGreaterThan(0);
  expect(results).toMatchObject([{ source: "warp", ok: true, wrote: true, data: { remaining: 90, pid: expect.any(Number) } }]);
  const healthy = (await status()).find((s: Row) => s.source === "warp");
  expect(healthy.pid).not.toBe(process.pid);
  expect(await (await fetch(g.main + "/status")).json()).toMatchObject({ pluginWorkers: { healthy: 1, degraded: 0, timeoutCount: 0 }, mcpHubUrl: g.mcp + "/mcp/hub" });
  await g.close();
  expect(() => process.kill(healthy.pid, 0)).toThrow();
  if (process.platform !== "win32") expect(() => process.kill(-healthy.pid, 0)).toThrow();

  const f2 = fixture();
  const worker2 = f2.file("worker.mjs", 'import { runPluginWorker } from ' + JSON.stringify(new URL("../src/account-gateway/pluginWorker.ts", import.meta.url).href) + '; await runPluginWorker();', true);
  const stoppedPidFile = join(f2.root, "warp-hung.pid");
  f2.file(warpPlugin, 'import { writeFileSync } from "node:fs"; export default async () => ({ auth: { async usage() { writeFileSync(' + JSON.stringify(stoppedPidFile) + ', String(process.pid)); for (;;) {} } } });', true);
  const g2 = await f2.start({ workerEntry: worker2, usageTimeoutMs: 1100 });
  const collect2 = await post(g2.main + "/api/plugins/usage/collect", { sources: ["warp"] });
  expect(collect2.status).toBe(200);
  expect(await collect2.json()).toMatchObject({ results: [{ source: "warp", ok: false, wrote: false, timedOut: true }] });
  const rows2 = (await (await fetch(g2.main + "/api/plugins/status")).json()).plugins;
  expect(rows2.find((s: Row) => s.source === "warp")).toMatchObject({ state: "degraded", timeoutCount: 1, pid: null });
  expect(await (await fetch(g2.main + "/status")).json()).toMatchObject({ pluginWorkers: { healthy: 0, degraded: 1, timeoutCount: 1 } });
  const hungPid = Number(readFileSync(stoppedPidFile, "utf8"));
  expect(hungPid).toBeGreaterThan(0);
  await g2.close();
  expect(() => process.kill(hungPid, 0)).toThrow();
  if (process.platform !== "win32") expect(() => process.kill(-hungPid, 0)).toThrow();
});


it("F11: a legacy GET ending before POST acknowledgement does not reject unhandled or take down the gateway", async () => {
  const f = fixture();
  const pid = process.pid;
  const unhandled: unknown[] = [];
  const capture = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", capture);
  onTestFinished(() => { process.off("unhandledRejection", capture); });
  let stream: http.ServerResponse | undefined;
  let postBeforeAck = false;
  const legacy = http.createServer((req, res) => {
    if (req.method === "GET") {
      stream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: /msg\n\n");
    } else {
      req.resume();
      req.once("end", () => {
        postBeforeAck = !res.headersSent;
        stream?.end();
        // Leave the POST unacknowledged; closing the GET must retire it.
      });
    }
  });
  legacy.listen(0, "127.0.0.1");
  await once(legacy, "listening");
  f.owned.push(() => new Promise<void>(resolve => { legacy.close(() => resolve()); legacy.closeAllConnections(); }));
  f.file("lenny/mcp/services/legacy.json", { transport: "sse", url: base((legacy.address() as AddressInfo).port) + "/events" });
  const peer = f.file("peer.cjs", stdioPeer, true);
  f.file("lenny/mcp/services/healthy.json", { command: process.execPath, args: [peer] });
  const g = await f.start();
  const failed = await post(g.mcp + "/mcp/hub", { serviceId: "legacy", jsonrpc: "2.0", id: 1, method: "initialize" });
  expect(await failed.json()).toMatchObject({ error: { code: -32000 } });
  expect(postBeforeAck).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(unhandled).toEqual([]);
  expect(process.pid).toBe(pid);
  const healthy = await hubTool(g.mcp + "/mcp/hub", "call_tool", { name: "healthy__echo" });
  expect(await healthy.text()).toContain("local-ok");
  expect((await fetch(g.main + "/status")).status).toBe(200);
});

it("F9: only the gateway holding the instance lease clears stale MCP locks", async () => {
  const f = fixture();
  const lock = (name: string) => f.file("account-gateway/mcp/" + name + ".lock", "stale", true);
  const vault = lock("vault"), overrides = lock("overrides");
  const g = await f.start();
  expect(existsSync(vault)).toBe(false);
  expect(existsSync(overrides)).toBe(false);
  lock("vault"); lock("overrides");
  await expect(f.start()).rejects.toThrow("already running");
  expect(existsSync(vault)).toBe(true);
  expect(existsSync(overrides)).toBe(true);
  await g.close();
  const restarted = await f.start();
  const created = await post(restarted.mcp + "/api/mcp/services", {
    id: "fixture", transport: "stdio", command: process.execPath, env: { FIXTURE: "fixture-private-value" },
  });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ hasEnv: true });
});

it("meters OpenAI JSON and split SSE, snapshots rates, and deduplicates direct and ACP calls", async () => {
  const f = fixture();
  f.file("config/providers.json", { providers: [{ id: "warp" }, { id: "claude" }, { id: "anthropic" }] });
  f.file("lenny/unified-catalog.json", { models: [
    { id: "lenny:model/fixture", name: "Fixture", sources: [{ provider: "warp", id: "gpt-5-mini" }] },
    { id: "unpriced", name: "Unknown rate", sources: [{ provider: "warp", id: "unpriced-fixture" }] },
  ] });
  const frame = 'data: {"choices":[{"delta":{"content":"fixture response only"}}],"usage":null}\r\n\r\n';
  const end = 'data: {"choices":[],\r\ndata: "usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":2,"total_tokens":17}}\r\n\r\ndata: {"usage":null}\ndata: [DONE]\n\n';
  let releaseStream!: () => void;
  const held = new Promise<void>((resolve) => { releaseStream = resolve; });
  const g = await f.start({ plugins: { warp: async () => ({ auth: { async loader() {
    return { async fetch(_url, init) {
      const body = JSON.parse(String(init?.body));
      if (body.stream) {
        expect(body.stream_options).toEqual({ include_usage: true });
        const enc = new TextEncoder();
        return new Response(new ReadableStream({ async start(c) {
          c.enqueue(enc.encode(frame));
          await held;
          c.enqueue(enc.encode(end.slice(0, 61)));
          c.enqueue(enc.encode(end.slice(61)));
          c.close();
        } }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      return Response.json(body.noUsage ? { answer: "fixture response only" } : {
        usage: { prompt_tokens: 90, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 }, total_tokens: 100 },
      });
    } };
  } } }) } });
  const routing = await fetch(g.main + "/api/routing");
  expect(routing.status).toBe(200);
  expect((await routing.json()).lenny.sources.map((s: Row) => s.id)).toContain("warp");
  const url = g.main + "/v1/chat/completions";
  const blocked = await post(url, { model: "lenny/fixture", provider: "anthropic" });
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { ruleId: "claude_team" } });
  const request = (id: string, body: Row = {}, session?: string) => post(url, { model: "lenny/fixture", ...body }, {
    "x-syn-call-id": id, ...(session ? { "x-lenny-session": session } : {}),
  });
  const first = await request("direct-json");
  expect(first.headers.get("x-syn-call-id")).toBe("direct-json");
  expect((await first.json()).usage.total_tokens).toBe(100);
  await (await request("direct-json", { noUsage: true })).text();
  const stream = await request("direct-sse", { stream: true, stream_options: { include_usage: true } });
  expect(stream.headers.get("x-syn-call-id")).toBe("direct-sse");
  const reader = stream.body!.getReader();
  try {
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe(frame);
  } finally { releaseStream(); }
  let tail = "";
  const decoder = new TextDecoder();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    tail += decoder.decode(next.value, { stream: true });
  }
  expect(tail).toBe(end);
  const noUsage = await request("not a valid id", { noUsage: true });
  const generated = noUsage.headers.get("x-syn-call-id");
  expect(generated).toMatch(/^(?:call-)?[a-f0-9-]{36}$/);
  await noUsage.text();
  await (await request("direct-unpriced", { model: "unpriced" })).text();
  const session = "fixture-acp-session-" + randomUUID(), threadId = randomUUID();
  await (await request("near-acp", {}, session)).text();
  await (await request("independent", {}, "another-session")).text();
  const db = new DatabaseSync(join(f.root, "kernel.sqlite"));
  try {
    db.exec("CREATE TABLE threads (thread_id TEXT PRIMARY KEY, acp_session_id TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(threadId, session);
  } finally { db.close(); }
  const turn = (id: string, usage: Row) => recordTurn(f.root, {
    id, threadId, projectId: "p", entryId: "lenny", model: "lenny/fixture", effort: null, status: "ok", durationMs: 450, retryCount: 0,
  }, { source: "cursor", account: null, alias: null, why: null }, usage);
  turn("record-acp-exact", { callId: "via-acp", inputTokens: 12, outputTokens: 3 });
  await (await request("via-acp")).text();
  turn("record-acp-near", { inputTokens: 60, outputTokens: 10 });
  await g.close();
  const raw = lines(join(f.stateDir, "usage.jsonl"));
  expect(raw).toHaveLength(8);
  const at = (id: string) => raw.find((row) => row.callId === id)!;
  expect(at("direct-json")).toMatchObject({ provider: "warp", upstreamModel: "gpt-5-mini", usage: { inputTokens: 90, outputTokens: 10, cachedTokens: 30, totalTokens: 100 } });
  expect(at("direct-sse").usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedTokens: 2, totalTokens: 17 });
  expect(at(generated!).usage).toBeNull();
  for (const row of raw)
    expect(lines(join(f.stateDir, "routing", row.t.slice(0, 10) + ".jsonl"))).toContainEqual(row);
  assertNoEcho(JSON.stringify(raw), session, "fixture response only");

  // [旧预期：ledgerRows(f.root) → 新预期：readRequestLedger(f.root).rows（含显式回执 via-acp 与 near-acp） → 依据：波次 2 包 2B 物理删旧]
  const rows = readRequestLedger(f.root, Date.now() + 1000).rows;
  // [旧预期：同 callId 合并为 7 条 → 新预期：8 条执行含两次 direct-json → 依据：波次 2 R1-B03 独立网关执行按 gatewayExecutionId 独立保留，避免同 callId 吞单]
  const executionIds = raw.map((row) => row.gatewayExecutionId);
  for (const id of executionIds) expect(id).toEqual(expect.stringMatching(/\S/));
  expect(new Set(executionIds).size).toBe(8);
  const gatewayRows = rows.filter((r) => r.source === "account-gateway");
  expect(gatewayRows.map((r) => r.callId).sort()).toEqual(
    [generated!, "direct-json", "direct-json", "direct-sse", "direct-unpriced", "independent", "near-acp", "via-acp"].sort(),
  );
  expect(gatewayRows.find((r) => r.callId === "direct-json" && r.inputTokens !== null)).toMatchObject({ inputTokens: 60, cacheReadTokens: 30, estimatedUsd: expect.any(Number), unitPrice: { inputPerM: expect.any(Number), capturedAt: expect.any(String) } });
  expect(rows.find((r) => r.callId === "direct-sse")).toMatchObject({ inputTokens: 10, cacheReadTokens: 2 });
  expect(rows.find((r) => r.callId === "direct-unpriced")).toMatchObject({ unitPrice: null, estimatedUsd: null });
  expect(rows.find((r) => r.callId === generated)).toMatchObject({ inputTokens: null, outputTokens: null, estimatedUsd: null });
  expect(ledgerReport(rows).ledger).toMatchObject({ recentTurns: expect.arrayContaining([expect.objectContaining({ source: "account-gateway", callId: "direct-json" })]) });

  // A second direct call in the same session is billed, even when close in
  // time, and an old call outside the dedupe window is never consumed.
  // [旧预期：ledgerRows 靠时间窗吞掉 near-acp → 新预期：readRequestLedger 无共同回执时不按时间窗吞单，保留 near-acp / same-session-other-call / outside-window → 依据：波次 2 包 2B 物理删旧]
  const near = at("near-acp");
  // [旧预期：只改 callId 即模拟独立调用 → 新预期：追加的执行各用独立 ID → 依据：波次 2 R1-B03 按 gatewayExecutionId 去重]
  const { synCallId: _s, upstreamReceiptId: _u, requestId: _r, ...nearBase } = near as Record<string, unknown>;
  void _s; void _u; void _r;
  const acpTime = Date.parse(readRequestLedger(f.root, Date.now() + 1000).turns.find((r) => r.id === "record-acp-near")!.recordedAt);
  for (const [callId, offset] of [["same-session-other-call", 4500], ["outside-window", 6000]] as const) {
    appendFileSync(join(f.stateDir, "usage.jsonl"), JSON.stringify({ ...nearBase, gatewayExecutionId: randomUUID(), callId, t: new Date(acpTime - offset).toISOString() }) + "\n");
  }
  const deduped = readRequestLedger(f.root, Date.now() + 1000).rows.map((r) => r.callId);
  expect(deduped).toContain("same-session-other-call");
  expect(deduped).toContain("outside-window");
  expect(deduped).toContain("near-acp");
});

it("restores only a previously issued, unexpired hub session after restart", async () => {
  const fixtureState = fixture(), first = await fixtureState.start();
  const init = await rpc(first.mcp+"/mcp/hub","initialize",initParams);
  const headers = {"mcp-session-id":init.headers.get("mcp-session-id")!};
  expect(init.status).toBe(200);
  await first.close();
  const second = await fixtureState.start();
  expect((await rpc(second.mcp+"/mcp/hub","tools/list",{},headers)).status).toBe(200);
  expect((await rpc(second.mcp+"/mcp","tools/list",{},headers)).status).toBe(404);
  expect((await rpc(second.mcp+"/mcp/hub","tools/list",{},{"mcp-session-id":crypto.randomUUID()})).status).toBe(404);
});

it("I4 keeps issued hub sessions usable when the session registry cannot be written", async () => {
  const f = fixture(), g = await f.start(), url = g.mcp + "/mcp/hub";
  const file = join(f.stateDir,"mcp-hub-sessions.json");
  mkdirSync(file);
  const init = await rpc(url,"initialize",initParams);
  expect(init.status).toBe(200);
  const headers = {"mcp-session-id":init.headers.get("mcp-session-id")!};
  expect(headers["mcp-session-id"]).toBeTruthy();
  expect((await rpc(url,"tools/list",{},headers)).status).toBe(200);
  expect((await rpc(url,"tools/list",{},{"mcp-session-id":randomUUID()})).status).toBe(404);
  rmSync(file,{recursive:true});
  expect((await rpc(url,"tools/list",{},headers)).status).toBe(200);
  expect(JSON.parse(readFileSync(file,"utf8"))).toHaveLength(1);
  rmSync(file);
  mkdirSync(file);
  expect((await fetch(url,{method:"DELETE",headers})).status).toBe(204);
  expect((await rpc(url,"tools/list",{},headers)).status).toBe(404);
});
