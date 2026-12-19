import { probeFixture } from "./helpers/nodeProbe";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Window, type HTMLInputElement } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { startKernel } from "../src/kernel/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { gatewayControlCapabilities, type GatewayMcpConnection, type GatewayRoutingResponse, type GatewayPluginWorkerStatus } from "../src/shared/protocol";
import { GatewayMcpLogin, McpPanel } from "../src/renderer/features/capabilities/McpPanel";
import { CORE_MCP_TOOL_NAMES } from "../src/mcp/synMcpServer";
import { PluginStatusCard } from "../src/renderer/widgets/AccountCard/RoutingPanel";
import * as wb from "../src/renderer/store/workbenchStore";

const machine = { machineId: "d2", displayName: "D2", hostname: "fixture", osKind: "linux" as const };
const base = (port: number) => "http://127.0.0.1:" + port;
const hidden = (...sentinels: string[]) => (value: unknown) => {
  const data = typeof value === "string" ? value : JSON.stringify(value);
  expect(sentinels.some(sentinel => data.includes(sentinel))).toBe(false);
};
const originPath = "/api/mcp/gateway/web";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("proxies the MCP lifecycle and plugin isolation through Kernel, CLI and stdio MCP without echoing private data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "syn-d2-"));
  const configHome = join(dir, "config"), lennyHome = join(dir, "lenny"), stateDir = join(dir, "gateway"), dataDir = join(dir, "kernel");
  const stops: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    try { for (const stop of stops.reverse()) await stop(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const markers = Array.from({ length: 6 }, () => "fixture-opaque-" + randomUUID());
  const [access, refresh, code, header, envValue, plugin] = markers;
  const noEcho = hidden(...markers);
  const attempts = new Map<string, string>();
  let seenHeader = false, web: string;
  const logs: string[] = [];
  const idp = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const reply = (data: object, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.url === "/.well-known/oauth-protected-resource") return reply({ resource: web + "/stream", authorization_servers: [web] });
    if (req.url === "/.well-known/oauth-authorization-server") return reply({ issuer: web, authorization_endpoint: web + "/approve", token_endpoint: web + "/exchange", registration_endpoint: web + "/register" });
    if (req.url === "/register") return reply({ client_id: "fixture-client" });
    if (req.url === "/exchange") {
      const params = new URLSearchParams(body), verifier = params.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (params.get("code") !== code || attempts.get(params.get("redirect_uri") ?? "") !== challenge)
        return reply({ error_description: code }, 400);
      return reply({ access_token: access, refresh_token: refresh, expires_in: 3600 });
    }
    if (req.url !== "/stream") return res.writeHead(404).end();
    if (req.headers.authorization !== "Bearer " + access) return res.writeHead(401).end();
    seenHeader ||= req.headers["x-fixture"] === header;
    const frame = JSON.parse(body);
    if (frame.id === undefined) return res.writeHead(202).end();
    const result = frame.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "peer", version: "1" } }
      : { tools: [{ name: "fixture", description: access, inputSchema: { type: "object" } }] };
    return reply({ jsonrpc: "2.0", id: frame.id, result });
  });
  idp.listen(0, "127.0.0.1");
  await once(idp, "listening");
  web = base((idp.address() as { port: number }).port);
  stops.push(() => new Promise<void>(resolve => { idp.close(() => resolve()); idp.closeAllConnections(); }));
  mkdirSync(join(lennyHome, "mcp/services"), { recursive: true });
  mkdirSync(configHome);
  writeFileSync(join(lennyHome, "mcp/services/web.json"), JSON.stringify({ name: "网页登录服务", url: web + "/stream", transport: "http" }));
  const gateway = await startGateway({ configHome, lennyHome, stateDir, port: 0, mcpPort: 0, onLog: (_level, message) => logs.push(message),
    plugins: { cursor: async () => ({ auth: { async usage() { return { remaining: 90, arbitrary: plugin, auth: { access: plugin } }; } } }) } });
  stops.push(gateway.close);
  const own = new OwnGatewayBackend(base(gateway.port), base(gateway.mcpPort));
  const service = new GatewayService({ dataDir, machine, backend: own, magpieConfigDir: configHome, lennyDir: lennyHome });
  const token = randomUUID();
  const kernel = await startKernel({ dataDir, authToken: token, port: 0, disableAutoMagpie: true, entries: [], mcpServers: [], gatewayService: service });
  stops.push(kernel.dispose);
  const client = new RemoteKernelClient(kernel.baseUrl, { token });
  const raw = async (path: string, method = "GET", body?: object, status = 200) => {
    const response = await fetch(kernel.baseUrl + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.text();
    noEcho(payload);
    expect(response.status, path).toBe(status);
    if (path.endsWith("/oauth-start")) expect(response.headers.get("cache-control")).toBe("no-store");
    return JSON.parse(payload);
  };
  expect((await fetch(kernel.baseUrl + originPath + "/oauth-status")).status).toBe(401);
  expect(await client.getMcpHubUrl()).toEqual({ url: base(gateway.mcpPort) + "/mcp/hub" });
  expect(await raw(originPath + "/probe", "POST")).toMatchObject({ status: "needs_auth", authType: "oauth" });
  expect(await raw(originPath, "PATCH", { headers: { "X-Fixture": header }, env: { FX: envValue }, description: "edited" })).toMatchObject({ description: "edited", hasHeaders: true, hasEnv: true });
  expect(await raw(originPath, "PATCH", { description: header })).toMatchObject({ description: "[REDACTED]" });
  expect(await raw(originPath, "PATCH", { headers: { "X-Fixture": { value: header } } }, 400)).toMatchObject({ error: expect.any(String) });
  expect(await raw(originPath + "/reconnect", "POST")).toMatchObject({ id: "web", status: "authorized_idle" });

  const complete = async (auth: { authUrl: string }) => {
    const page = new URL(auth.authUrl);
    const redirect = page.searchParams.get("redirect_uri")!;
    attempts.set(redirect, page.searchParams.get("code_challenge")!);
    const callback = await fetch(redirect + "?" + new URLSearchParams({ state: page.searchParams.get("state")!, code }));
    noEcho(await callback.text());
    expect(callback.status).toBe(200);
  };
  const auth = await raw(originPath + "/oauth-start", "POST");
  expect(auth).toMatchObject({ serviceId: "web", authUrl: expect.stringContaining(web + "/approve"), expiresAt: expect.any(Number) });
  expect(auth).not.toHaveProperty("state");
  expect(await raw(originPath + "/oauth-status")).toMatchObject({ pending: true, authenticated: false });
  await complete(auth);
  expect(await raw(originPath + "/oauth-status")).toMatchObject({ authenticated: true, hasHeaders: true, hasEnv: true });
  await vi.waitFor(async () => expect((await client.listMcpConnectionRecords()).find(c => c.id === "web")).toMatchObject({ status: "connected", toolCount: 1, authenticated: true, managedBy: "gateway" }));
  expect(seenHeader).toBe(true);
  expect(await raw(originPath + "/logout", "POST")).toMatchObject({ authenticated: false, hasHeaders: true });
  expect(await raw(originPath, "PATCH", { enabled: false })).toMatchObject({ enabled: false, toolCount: null });
  expect(await raw(originPath, "PATCH", { enabled: true })).toMatchObject({ enabled: true });

  const unavailable = vi.spyOn(own, "getPluginStatuses").mockRejectedValueOnce(Object.assign(new Error("账号网关未能返回有效结果"), { status: 502 }));
  expect(await raw("/api/gateway/plugins/status", "GET", undefined, 502)).toMatchObject({ error: "账号网关未能返回有效结果" });
  unavailable.mockRestore();
  expect(await raw("/api/gateway/plugins/status")).toMatchObject({ plugins: expect.arrayContaining([expect.objectContaining({ source: "cursor", state: "idle" })]) });
  expect(await raw("/api/gateway/plugins/collect", "POST", { sources: ["cursor"] })).toMatchObject({ results: [{ source: "cursor", ok: true, data: { remaining: 90 } }] });
  expect(await raw("/api/gateway/plugins/collect", "POST", { sources: ["claude-team"] }, 403)).toMatchObject({ ruleId: "claude_team" });
  const catalog = await client.listCapabilities();
  for (const [id, spec] of Object.entries(gatewayControlCapabilities))
    expect(catalog.find(entry => entry.id === id)).toMatchObject({ mutating: spec.method !== "GET" && !("readOnly" in spec && spec.readOnly) });

  const childEnv = { ...process.env, HOME: dir, SYN_V2_DATA_DIR: dataDir, SYN_V2_URL: kernel.baseUrl, SYN_V2_AUTH_TOKEN: token };
  async function cli(...args: string[]) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["dist/main/syn.cjs", "--json", ...args], { env: childEnv });
    noEcho(stdout + stderr);
    return JSON.parse(stdout);
  }
  expect(await cli("mcp", "oauth-status", "web", "--url", kernel.baseUrl)).toMatchObject({ authenticated: false });
  expect(await cli("mcp", "gateway-update", "web", "--service-url", web + "/stream", "--url", kernel.baseUrl)).toMatchObject({ url: web + "/stream" });
  expect(await cli("mcp", "gateway-update", "web", "--enabled", "false")).toMatchObject({ enabled: false });
  const update = spawn(process.execPath, ["dist/main/syn.cjs", "--json", "mcp", "gateway-update", "web", "--enabled", "true", "--credentials-stdin"], { env: childEnv });
  const closed = once(update, "close");
  let updateOut = "", updateErr = "";
  update.stdout.on("data", chunk => { updateOut += chunk; });
  update.stderr.on("data", chunk => { updateErr += chunk; });
  update.stdin.end(JSON.stringify({ env: { EXTRA: envValue } }));
  expect((await closed)[0]).toBe(0);
  noEcho(updateOut + updateErr);
  expect(JSON.parse(updateOut)).toMatchObject({ enabled: true, hasEnv: true });
  // Exercise CLI dispatch after the HTTP refresh's per-slot manual interval.
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(Date.now()+45_000);
  try {
    expect(await cli("gateway", "plugins-collect", "--sources", "cursor")).toMatchObject({ results: [{ ok: true }] });
  } finally { vi.useRealTimers(); }
  const mcp = spawn(process.execPath, ["dist/main/syn-mcp.cjs"], { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  const eof = once(mcp, "close");
  stops.push(async () => { mcp.stdin.end(); await eof; });
  let mcpErr = "";
  mcp.stderr.on("data", chunk => { mcpErr += chunk; });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  async function rpc(method: string, params: object = {}) {
    const id = ++nextId;
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const line = (await lines.next()).value!;
    noEcho(line);
    const response = JSON.parse(line);
    expect(response.id).toBe(id);
    return response.result;
  }
  const tools = (await rpc("tools/list")).tools.map((tool: { name: string }) => tool.name);
  expect(tools.slice().sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
  async function call(name: string, args: object = {}) {
    const result = await rpc("tools/call", { name, arguments: args });
    expect(result.isError).toBeUndefined();
    return JSON.parse(result.content[0].text);
  }
  const mcpCatalog = await call("list_capability_catalog");
  expect(mcpCatalog.items.map((item: { id: string }) => item.id)).toEqual(
    expect.arrayContaining(Object.keys(gatewayControlCapabilities)),
  );
  expect(await call("gateway_plugins_status")).toMatchObject({ plugins: expect.arrayContaining([expect.objectContaining({ source: "cursor" })]) });
  const second = await call("gateway_mcp_oauth_start", { serviceId: "web", idempotencyKey: "fresh-browser-flow" });
  noEcho(second);
  expect(second.authUrl).not.toBe(auth.authUrl);
  await complete(second);
  expect(await call("gateway_mcp_oauth_status", { serviceId: "web" })).toMatchObject({ authenticated: true });
  const audit = await client.listAudit();
  noEcho(audit);
  expect(audit).toEqual(expect.arrayContaining([expect.objectContaining({ capabilityId: "gateway_mcp_update" })]));
  expect(JSON.stringify(audit)).not.toContain(new URL(second.authUrl).searchParams.get("state")!);
  const replay = join(dataDir, "modules/governance/idempotency.json");
  if (existsSync(replay)) {
    const persisted = readFileSync(replay, "utf8");
    expect(persisted).not.toContain("fresh-browser-flow");
    noEcho(persisted);
  }
  noEcho(logs.concat(mcpErr));
}, 30000);

it("routes GatewayService through OwnGatewayBackend exclusively and surfaces upstream failures cleanly", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "syn-d2-own-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const own = new OwnGatewayBackend(base(13560), base(13550), true, dataDir);
  const service = new GatewayService({ dataDir, machine, backend: own, magpieConfigDir: dataDir, lennyDir: dataDir });
  expect(service.getMcpHubUrl()).toBe(base(13550) + "/mcp/hub");
  const start = vi.spyOn(own, "startMcpOAuth").mockRejectedValue(new Error("fixture unavailable"));
  const plugin = vi.spyOn(own, "getPluginStatuses").mockResolvedValue({ plugins: [] });
  await expect(service.startMcpOAuth("web")).rejects.toThrow("fixture unavailable");
  expect(start).toHaveBeenCalledOnce();
  await expect(service.getPluginStatuses()).resolves.toEqual({ plugins: [] });
  expect(plugin).toHaveBeenCalledOnce();
});

async function renderUi(nodeId: string, fetcher: (url: URL, init: RequestInit) => Response, isLocal = true) {
  const window = new Window();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("FormData", window.FormData);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => fetcher(url, init)));
  const copy = vi.fn().mockResolvedValue(undefined), open = vi.spyOn(window, "open").mockImplementation(() => null);
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  vi.spyOn(RemoteSocketCoordinator.prototype, "start").mockImplementation(() => {});
  const success = vi.spyOn(toast, "success").mockReturnValue(1);
  const error = vi.spyOn(toast, "error").mockReturnValue(1);
  const config = { nodeId, label: nodeId, baseUrl: "http://fixture.invalid", isLocal: false, token: "" };
  Object.assign(window, { synDesktop: undefined });
  const request = fetch;
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/health") return Response.json({ ok: true, protocolVersion: 1, uptimeMs: 0, machine, seq: 0, epoch: "fixture" });
    if (url.pathname === "/api/snapshot") return Response.json({ epoch: "fixture", seq: 0, machine, entries: [], projects: [], threads: [], pendingApprovals: [], touchedFilesByThread: {} });
    return request(url, init);
  });
  vi.spyOn(RemoteKernelClient.prototype, "probeConnectionWithSnapshot").mockImplementation(probeFixture);
  await wb.addNode(config);
  wb.useWorkbench.setState({ nodes: { [nodeId]: { config:{...config,isLocal}, status: "online" } } });
  const doc = window.document;
  const root = createRoot(doc.body.appendChild(doc.createElement("div")) as unknown as Element);
  onTestFinished(async () => {
    // Restore globals for React if afterEach has already run.
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => root.unmount());
    Object.assign(window, { synDesktop: { deleteNode: vi.fn() } });
    wb.useWorkbench.setState(s => ({ nodes: { ...s.nodes, [nodeId]: { config, status: "online" } } }));
    await wb.removeNode(nodeId);
    await window.happyDOM.close();
    vi.unstubAllGlobals();
  });
  const button = (name: string) => [...doc.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!;
  const click = async (name: string) => { expect(button(name)).toBeTruthy(); await act(async () => button(name).click()); };
  const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  return { doc, window, root, click, tick, copy, open, success, error };
}

const hubUrl = "http://127.0.0.1:3450/mcp/hub";
const authUrl = "https://example.invalid/authorize?response_type=code&state=fixture";
const authStart = () => Response.json({ serviceId: "web", authUrl, expiresAt: Date.now() + 600_000 });
const mcpRow: GatewayMcpConnection = { id: "web", name: "Fixture MCP", enabled: true, transport: "sse", status: "needs_auth", authType: "oauth", authenticated: false, toolCount: 24, hasEnv: false, hasHeaders: true };

it("renders the MCP Hub, copies its address, completes OAuth polling and sends write-only edits", async () => {
  let row = { ...mcpRow }, starts = 0, polls = 0, logouts = 0, probes = 0, reconnects = 0, lists = 0;
  const patches: Array<{ enabled?: boolean; env?: Record<string, string> }> = [];
  const ui = await renderUi("d2-mcp-ui", (url, init) => {
    if (url.pathname === "/api/mcp/gateway") return Response.json({ url: hubUrl });
    if (url.pathname === "/api/mcp/connections") { lists++; return Response.json([{ ...row, managedBy: "gateway" }]); }
    if (url.pathname.endsWith("/oauth-start")) { starts++; return authStart(); }
    if (url.pathname.endsWith("/oauth-status")) {
      if (++polls === 2) row = { ...row, status: "authorized_idle", authenticated: true };
      return Response.json({ id: "web", authenticated: row.authenticated, hasHeaders: true, hasEnv: false });
    }
    if (url.pathname.endsWith("/logout")) {
      logouts++; row = { ...row, authenticated: false, status: "needs_auth" };
      return Response.json({ id: "web", authenticated: false, hasHeaders: true, hasEnv: false });
    }
    if (url.pathname.endsWith("/probe")) probes++;
    if (url.pathname.endsWith("/reconnect")) reconnects++;
    if (url.pathname === originPath && init.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      row = { ...row, enabled: patch.enabled ?? row.enabled, hasEnv: patch.env !== undefined || row.hasEnv };
    }
    return Response.json(row);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => ui.root.render(createElement(McpPanel, { nodeId: "d2-mcp-ui" })));
  const dom = () => ui.doc.body.textContent;
  await act(async () => (ui.doc.querySelector('button[aria-label="更多 MCP 操作"]') as unknown as { click(): void })!.click());
  await ui.click("复制 Hub 地址");
  expect(ui.copy).toHaveBeenCalledWith(hubUrl);
  // Open McpDetailDrawer for Fixture MCP to access OAuth, probe/reconnect/logout, and SealedFieldForm
  await act(async () => (ui.doc.querySelector('[data-mcp-id="web"]') as unknown as { click(): void })!.click());
  expect(ui.doc.querySelector('[data-testid="mcp-detail-drawer"]')).toBeTruthy();
  expect(dom()).toContain("需要授权");
  await ui.click("网页登录");
  expect(starts).toBe(1);
  expect(ui.open).toHaveBeenCalledWith(authUrl, "_blank", "noopener,noreferrer");
  expect(ui.doc.querySelector("a")?.href).toBe(authUrl);
  expect(dom()).toContain("等待网页授权");
  await ui.tick(1999);
  expect(polls).toBe(0);
  await ui.tick(1);
  expect(polls).toBe(1);
  await ui.tick(2000);
  expect(polls).toBe(2);
  expect(lists).toBeGreaterThan(1);
  expect(ui.success).toHaveBeenCalledWith("MCP 网页授权成功");
  expect(dom()).toContain("挂载 24 个工具");
  expect(dom()).toContain("网络地址（SSE）");
  await ui.click("重新授权");
  await ui.click("取消等待");
  await ui.tick(2000);
  expect(polls).toBe(2);
  await ui.click("登出授权");
  await ui.click("试连 / 刷新");
  await ui.click("重连");
  expect([logouts, probes, reconnects]).toEqual([1, 1, 1]);
  // v0.3.7 S2: McpPanel / McpDetailDrawer uses unified ui/Switch (button[role=switch]).
  const toggle = () => ui.doc.querySelector('[data-testid="mcp-detail-drawer"] button[role="switch"][aria-label^="启用 "]') as unknown as HTMLButtonElement;
  await act(async () => toggle().click());
  await act(async () => toggle().click());
  expect(patches).toEqual([{ enabled: false }, { enabled: true }]);
  const form = [...ui.doc.querySelectorAll('[data-testid="mcp-detail-drawer"] form')][1];
  const value = form.querySelector<HTMLInputElement>('input[type="password"]')!;
  const sentinel = "fixture-opaque-input";
  form.querySelector<HTMLInputElement>('input[name="key"]')!.value = "EXTRA";
  value.value = sentinel;
  await act(async () => { form.dispatchEvent(new ui.window.Event("submit", { bubbles: true, cancelable: true })); });
  expect(patches.at(-1)).toEqual({ env: { EXTRA: sentinel } });
  expect(value.value).toBe("");
  hidden(sentinel)(dom());
  expect(ui.doc.querySelector("select,datalist")).toBeNull();
  await ui.click("网页登录");
  await act(async () => ui.root.render(null));
  await ui.tick(122_000);
  expect(polls).toBe(2);
});

it("does not start a loopback OAuth flow for a remote node", async () => {
  let starts = 0;
  const ui = await renderUi("d2-remote-mcp-ui", url => {
    if (url.pathname === "/api/mcp/gateway") return Response.json({ url: hubUrl });
    if (url.pathname === "/api/mcp/connections") return Response.json([{ ...mcpRow, managedBy: "gateway" }]);
    if (url.pathname.endsWith("/oauth-start")) starts++;
    return Response.json({});
  }, false);
  await act(async () => ui.root.render(createElement(McpPanel, { nodeId:"d2-remote-mcp-ui" })));
  await act(async () => (ui.doc.querySelector('[data-mcp-id="web"]') as unknown as { click(): void })!.click());
  expect(ui.doc.body.textContent).toContain("纯浏览器远程访问不支持直接完成网页回调");
  const button = [...ui.doc.querySelectorAll("button")].find(b => b.textContent === "网页登录")!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(starts).toBe(0);
});

it("shows isolated plugin health and refresh in routing without duplicating MCP list, and stops OAuth at the deadline in McpPanel", async () => {
  let starts = 0, polls = 0, collects = 0, reads = 0;
  const worker: GatewayPluginWorkerStatus = { source: "cursor", pid: 123, state: "degraded", lastOkAt: null, lastErrorAt: 1, lastError: "插件调用失败", timeoutCount: 2, crashCount: 1, cooldownUntil: null, lastDurationMs: 15 };
  const routing: GatewayRoutingResponse = {
    at: new Date().toISOString(), machine, canChange: true, canArrangeAccounts: true, claudeNote: "",
    agy: { accounts: [], strategy: "" }, codex: { accounts: [], strategy: "" },
    lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] }, models: [], mcpConnections: [{ ...mcpRow, status: "needs_login" }],
  };
  const ui = await renderUi("d2-routing-ui", url => {
    switch (url.pathname) {
      case "/api/gateway/routing": return Response.json(routing);
      case "/api/gateway/live-feed": return Response.json({ events: [] });
      case "/api/mcp/gateway": return Response.json({ url: hubUrl });
      case "/api/mcp/connections": return Response.json([{ ...mcpRow, managedBy: "gateway", status: "needs_login" }]);
      case "/api/gateway/plugins/status": reads++; return Response.json({ plugins: [{ ...worker, crashCount: worker.crashCount + collects }] });
      case "/api/gateway/plugins/collect": collects++; return Response.json({ quotaRevision: collects, results: [{ source: "cursor", ok: true, wrote: true, durationMs: 10 }] });
      case originPath + "/oauth-start": starts++; return authStart();
      case originPath + "/oauth-status": polls++; return Response.json({ id: "web", authenticated: false, pending: true, hasHeaders: false, hasEnv: false });
      default: return Response.json({}, { status: 404 });
    }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  await act(async () => ui.root.render(createElement(PluginStatusCard, { nodeId: "d2-routing-ui", online: true, revision: 0 })));
  const dom = () => ui.doc.body.textContent;
  expect(dom()).toContain("订阅插件运行状态");
  expect(ui.doc.querySelector('[data-testid="mcp-connections"]')).toBeNull();
  expect(ui.doc.querySelector('[title="进程号 123"]')).not.toBeNull();
  expect(dom()).toContain("超时 2 · 崩溃 1");
  await ui.click("刷新插件额度");
  expect(collects).toBe(1);
  expect(reads).toBeGreaterThan(1);
  expect(dom()).toContain("超时 2 · 崩溃 2");

  // OAuth deadline check lives in McpPanel / GatewayMcpLogin (where MCP connections were consolidated)
  vi.useRealTimers();
  await act(async () => ui.root.render(createElement(GatewayMcpLogin, { nodeId: "d2-routing-ui", serviceId: "web", authenticated: false, onAuthorized: () => {} })));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await ui.click("网页登录");
  expect(starts).toBe(1);
  expect(ui.open).toHaveBeenCalled();
  await ui.tick(120_000);
  expect(polls).toBeGreaterThanOrEqual(59);
  expect(polls).toBeLessThanOrEqual(60);
  const completedPolls = polls;
  await ui.tick(4000);
  expect(polls).toBe(completedPolls);
  expect(dom()).not.toContain("等待网页授权");
  expect(ui.error).toHaveBeenCalledWith("等待授权超时，请重新发起登录");
  expect(ui.doc.querySelector("select,datalist")).toBeNull();
  for (const file of ["src/renderer/features/capabilities/McpPanel.tsx", "src/renderer/widgets/AccountCard/RoutingPanel.tsx"])
    expect(readFileSync(file, "utf8")).not.toMatch(/<select\b|<datalist\b|innerHTML|dangerouslySetInnerHTML/);
});
