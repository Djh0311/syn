// M5-7a task package A: MCP vault, OAuth manager, HTTP/SSE guards and hub.
// All fixtures are loopback HTTP servers on ephemeral ports or owned stdio
// children under temporary roots; nothing external is touched.
import http from "node:http";
import fs from "node:fs";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  statSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { McpVault } from "../src/account-gateway/mcpVault";
import { McpOAuthManager, safeMcpUrl } from "../src/account-gateway/mcpOAuth";
import { HttpMcpGuard } from "../src/account-gateway/mcpHttpGuard";
import { McpHub } from "../src/account-gateway/mcpHub";
import type { Row } from "../src/infra/gateway/storage";

function root() {
  const dir = mkdtempSync(join(tmpdir(), "syn-m57a-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  return {
    dir,
    file(name: string, value: unknown, raw = false) {
      const p = join(dir, name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, raw ? String(value) : JSON.stringify(value));
      return p;
    },
  };
}
type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
) => void;
async function serve(handler: Handler) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString()));
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const json = (res: http.ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};
const stdioPeer = `
require("readline").createInterface({input:process.stdin}).on("line",line=>{
  const f=JSON.parse(line);
  if(f.id===undefined)return;
  const result=f.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{},serverInfo:{name:"fx"}}:
    f.method==="tools/list"?{tools:[{name:"demo",description:"fixture echo tool",inputSchema:{type:"object"}}]}:
    f.method==="tools/call"?{content:[{type:"text",text:"ran/"+f.params.name}]}:{};
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:f.id,result})+"\\n");
});`;
// Streamable-HTTP MCP endpoint: JSON reply for initialize, SSE reply for
// requests when sseReplies is set, session id captured from init.
function streamableFixture(options?: {
  authorize?: (req: http.IncomingMessage) => boolean;
  sseReplies?: boolean;
  redirectTo?: string;
}) {
  const seen: Row[] = [];
  const task = serve((req, res, body) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (req.method !== "POST" || u.pathname !== "/mcp") {
      res.writeHead(404);
      return res.end();
    }
    const frame = body ? JSON.parse(body) : null;
    if (options?.authorize && !options.authorize(req)) {
      res.writeHead(401);
      return res.end();
    }
    if (options?.redirectTo) {
      res.writeHead(302, { location: options.redirectTo });
      return res.end();
    }
    seen.push({
      method: frame?.method,
      id: frame?.id,
      auth: req.headers.authorization,
      session: req.headers["mcp-session-id"],
      protocol: req.headers["mcp-protocol-version"],
      custom: req.headers["x-fx-static"],
      params: frame?.params,
    });
    if (frame?.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "fx-session-0001",
      });
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "fx" },
          },
        }),
      );
    }
    if (frame?.method?.startsWith("notifications/")) {
      res.writeHead(202);
      return res.end();
    }
    const result =
      frame?.method === "tools/list"
        ? { tools: [{ name: "remote", description: "fixture remote tool" }] }
        : {
            content: [
              {
                type: "text",
                text: "echo-auth=" + (req.headers.authorization ?? "none"),
              },
            ],
          };
    if (options?.sseReplies) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(
        // Unrelated event first, CRLF framing and multi-line data, then the
        // matching response; the guard must match by id and stop early.
        "event: ping\r\ndata: {}\r\n\r\n" +
          `data: {"jsonrpc":"2.0",\r\ndata: "id":${JSON.stringify(frame.id)},\r\ndata: "result":${JSON.stringify(result)}}\r\n\r\n` +
          "data: \n\n",
      );
    }
    return json(res, { jsonrpc: "2.0", id: frame.id, result });
  });
  return { url: task, seen };
}
// Legacy SSE transport: GET /events emits `event: endpoint`, POSTs to the
// endpoint are acknowledged with 202 and answered on the GET stream.
function legacyFixture(endpointPath = "/msg") {
  const state = { posts: [] as Row[], stream: undefined as http.ServerResponse | undefined, hits: 0 };
  const url = serve((req, res, body) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && u.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: " + endpointPath + "\n\n");
      state.stream = res;
      return;
    }
    if (req.method === "POST" && u.pathname === endpointPath) {
      state.hits++;
      const frame = JSON.parse(body || "null");
      state.posts.push({ method: frame?.method, id: frame?.id });
      res.writeHead(202);
      res.end();
      if (frame?.id !== undefined) {
        const result =
          frame.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "fx-legacy" },
              }
            : frame.method === "tools/list"
              ? { tools: [{ name: "legacy", description: "legacy tool" }] }
              : { content: [{ type: "text", text: "legacy-ran" }] };
        state.stream!.write(
          "event: message\ndata: " +
            JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) +
            "\n\n",
        );
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { url, state };
}
// Loopback OAuth AS + protected resource implementing RFC 9728 + RFC 8414
// discovery and public DCR, enough to exercise the full manager flow.
async function oauthFixture() {
  const state = {
    tokenCalls: [] as Row[],
    registerCalls: [] as Row[],
    challenge: undefined as string | undefined,
    expiresIn: 3600,
    includeRefresh: true,
    accessSeq: 0,
    refreshSeq: 0,
  };
  let base = "";
  const url = await serve((req, res, body) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/svc") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      });
      return res.end();
    }
    if (u.pathname === "/.well-known/oauth-protected-resource")
      return json(res, {
        resource: base + "/svc",
        authorization_servers: [base],
      });
    if (u.pathname === "/.well-known/oauth-authorization-server")
      return json(res, {
        issuer: base,
        authorization_endpoint: base + "/authorize",
        token_endpoint: base + "/token",
        registration_endpoint: base + "/register",
      });
    if (req.method === "POST" && u.pathname === "/register") {
      state.registerCalls.push(JSON.parse(body || "{}"));
      return json(res, { client_id: "fx-client" });
    }
    if (req.method === "POST" && u.pathname === "/token") {
      const params = Object.fromEntries(new URLSearchParams(body));
      state.tokenCalls.push(params);
      if (params.client_secret !== undefined)
        return json(res, { error: "invalid_client" }, 400);
      if (params.grant_type === "authorization_code") {
        if (
          !state.challenge ||
          createHash("sha256")
            .update(String(params.code_verifier ?? ""))
            .digest("base64url") !== state.challenge
        )
          return json(res, { error: "invalid_grant" }, 400);
        return json(res, {
          access_token: "fx-access-" + ++state.accessSeq,
          refresh_token: "fx-refresh-" + ++state.refreshSeq,
          token_type: "Bearer",
          expires_in: state.expiresIn,
        });
      }
      if (params.grant_type === "refresh_token") {
        if (params.refresh_token === "fx-dead")
          return json(res, { error: "invalid_grant" }, 400);
        const out: Row = {
          access_token: "fx-access-" + ++state.accessSeq,
          token_type: "Bearer",
        };
        if (state.includeRefresh)
          out.refresh_token = "fx-refresh-" + ++state.refreshSeq;
        if (state.expiresIn >= 0) out.expires_in = state.expiresIn;
        return json(res, out);
      }
      return json(res, { error: "unsupported_grant_type" }, 400);
    }
    res.writeHead(404);
    res.end();
  });
  base = url;
  return { url, state };
}

it("seals two services on disk with 0600 modes and exposes only safe status", () => {
  const f = root();
  const stateDir = join(f.dir, "state");
  const vault = new McpVault(stateDir);
  vault.update("alpha", {
    accessToken: "alpha-access-sentinel-0001",
    refreshToken: "alpha-refresh-sentinel-0002",
    expiresAt: 4100000000000,
  });
  vault.update("beta", {
    headers: { "x-api-key": "beta-header-sentinel-0003" },
    env: { BETA_ENV: "beta-env-sentinel-0004" },
  });
  const store = join(stateDir, "mcp", "vault.json");
  const key = join(stateDir, "keystore", "root.key");
  expect(fs.existsSync(join(stateDir, "mcp", "vault.key"))).toBe(false);
  expect(statSync(store).mode & 0o777).toBe(0o600);
  expect(statSync(key).mode & 0o777).toBe(0o600);
  const ciphertext = readFileSync(store, "utf8");
  for (const marker of [
    "alpha-access",
    "alpha-refresh",
    "beta-header",
    "beta-env",
  ])
    expect(ciphertext).not.toContain(marker);
  const reopened = new McpVault(stateDir);
  expect(reopened.get("alpha")?.accessToken).toBe("alpha-access-sentinel-0001");
  expect(reopened.get("alpha")?.refreshToken).toBe(
    "alpha-refresh-sentinel-0002",
  );
  expect(reopened.get("beta")?.env?.BETA_ENV).toBe("beta-env-sentinel-0004");
  const status = reopened.hasAuth("beta");
  expect(status.headerKeys).toEqual(["x-api-key"]);
  expect(status.envKeys).toEqual(["BETA_ENV"]);
  expect(status.authenticated).toBe(false);
  expect(reopened.hasAuth("alpha").authenticated).toBe(true);
  expect(JSON.stringify(status)).not.toContain("sentinel");
  const safe = reopened.redact(
    "use alpha-access-sentinel-0001 or Bearer alpha-refresh-sentinel-0002 and beta-env-sentinel-0004",
  );
  for (const marker of ["alpha-access", "alpha-refresh", "beta-env"])
    expect(safe).not.toContain(marker);
  reopened.clearOAuth("alpha");
  expect(reopened.get("alpha")?.accessToken).toBeUndefined();
  expect(reopened.get("alpha")?.refreshToken).toBeUndefined();
  // Rotated-out values stay masked for racing log output.
  expect(reopened.redact("leak alpha-access-sentinel-0001")).not.toContain(
    "alpha-access",
  );
  expect(reopened.get("beta")?.env?.BETA_ENV).toBe("beta-env-sentinel-0004");
});

it("runs RFC9728/RFC8414 discovery, public DCR and PKCE exchange with replay rejection", async () => {
  const fx = await oauthFixture();
  const vault = new McpVault();
  const oauth = new McpOAuthManager(vault);
  const authorization = await oauth.startAuthorization(
    "svc",
    fx.url + "/svc",
    "http://127.0.0.1:9/callback",
  );
  const params = new URL(authorization.authUrl).searchParams;
  expect(authorization.authUrl).toContain("/authorize?");
  expect(params.get("response_type")).toBe("code");
  expect(params.get("client_id")).toBe("fx-client");
  expect(params.get("code_challenge_method")).toBe("S256");
  fx.state.challenge = params.get("code_challenge")!;
  expect(fx.state.registerCalls).toHaveLength(1);
  expect(fx.state.registerCalls[0].token_endpoint_auth_method).toBe("none");
  expect(fx.state.registerCalls[0].client_name).toBe("Syn Account Gateway");
  // Wrong state and replayed state are both rejected.
  expect(
    await oauth.handleCallback({ state: "wrong", code: "x" }),
  ).toMatchObject({ ok: false });
  const result = await oauth.handleCallback({
    state: authorization.state,
    code: "code-1",
  });
  expect(result).toMatchObject({ ok: true, serviceId: "svc" });
  expect(fx.state.tokenCalls).toHaveLength(1);
  expect(fx.state.tokenCalls[0].grant_type).toBe("authorization_code");
  expect(
    await oauth.handleCallback({ state: authorization.state, code: "code-1" }),
  ).toMatchObject({ ok: false });
  expect(vault.get("svc")?.accessToken).toBe("fx-access-1");
  expect(vault.get("svc")?.refreshToken).toBe("fx-refresh-1");
  expect(await oauth.getValidAccessToken("svc", fx.url + "/svc")).toBe(
    "fx-access-1",
  );
  // Tokens never travel to a rebound service address.
  expect(await oauth.getValidAccessToken("svc", fx.url + "/other")).toBe(
    undefined,
  );
});

it("refreshes expired tokens single-flight and rotates once across parallel 401s", async () => {
  const fx = await oauthFixture();
  const vault = new McpVault();
  const oauth = new McpOAuthManager(vault);
  vault.update("svc", {
    accessToken: "fx-access-expired",
    refreshToken: "fx-refresh-0",
    expiresAt: Date.now() - 1000,
    tokenEndpoint: fx.url + "/token",
    resource: fx.url + "/svc",
    clientId: "fx-client",
  });
  const [a, b] = await Promise.all([
    oauth.getValidAccessToken("svc", fx.url + "/svc"),
    oauth.getValidAccessToken("svc", fx.url + "/svc"),
  ]);
  expect(a).toBe("fx-access-1");
  expect(b).toBe("fx-access-1");
  expect(fx.state.tokenCalls).toHaveLength(1);
  // Now run a streamable guard whose token is revoked server-side: two
  // parallel 401s share one refresh and both retry with the rotated token.
  let accepted = vault.get("svc")!.accessToken!;
  const fixture = streamableFixture({
    authorize: (req) => req.headers.authorization === "Bearer " + accepted,
  });
  const svc = await fixture.url;
  vault.update("svc", { resource: svc + "/mcp" });
  const guard = new HttpMcpGuard("svc", svc + "/mcp", "http", vault, oauth);
  onTestFinished(() => guard.close());
  const first = await guard.request({ jsonrpc: "2.0", id: 1, method: "ping" });
  expect(first).toMatchObject({ jsonrpc: "2.0", id: 1 });
  accepted = "fx-access-2"; // revoke the current token upstream
  const [c, d] = await Promise.all([
    guard.request({ jsonrpc: "2.0", id: 2, method: "ping" }),
    guard.request({ jsonrpc: "2.0", id: 3, method: "ping" }),
  ]);
  expect(c).toMatchObject({ id: 2 });
  expect(d).toMatchObject({ id: 3 });
  const refreshes = fx.state.tokenCalls.filter(
    (t) => t.grant_type === "refresh_token",
  );
  expect(refreshes).toHaveLength(2); // expired refresh + one shared 401 refresh
  expect(vault.get("svc")?.accessToken).toBe("fx-access-2");
  // A refresh response without a refresh_token keeps the old one.
  fx.state.includeRefresh = false;
  accepted = "fx-access-3";
  await expect(
    guard.request({ jsonrpc: "2.0", id: 4, method: "ping" }),
  ).resolves.toMatchObject({ id: 4 });
  expect(vault.get("svc")?.accessToken).toBe("fx-access-3");
  expect(vault.get("svc")?.refreshToken).toBe("fx-refresh-2");
});

it("handles streamable JSON + SSE replies, session id, sealed headers and redacted echo", async () => {
  const fixture = streamableFixture({ sseReplies: true });
  const url = await fixture.url;
  const f = root();
  const stateDir = join(f.dir, "state");
  const vault = new McpVault(stateDir);
  vault.update("svc", {
    accessToken: "fx-static-token-sentinel-0010",
    expiresAt: Date.now() + 3600000,
    resource: url + "/mcp",
    headers: { "x-fx-static": "fx-static-header-sentinel-0011" },
  });
  const guard = new HttpMcpGuard("svc", url + "/mcp", "http", vault, new McpOAuthManager(vault));
  onTestFinished(() => guard.close());
  const list = await guard.request({ jsonrpc: "2.0", id: 9, method: "tools/list" });
  expect(list).toMatchObject({
    jsonrpc: "2.0",
    id: 9,
    result: { tools: [{ name: "remote" }] },
  });
  // Session id captured at initialize is sent on every subsequent request.
  const posts = fixture.seen.filter((s) => s.method !== "initialize");
  expect(posts.length).toBeGreaterThan(0);
  for (const p of posts) expect(p.session).toBe("fx-session-0001");
  // OAuth bearer outranks the sealed static header.
  expect(posts[0].auth).toBe("Bearer fx-static-token-sentinel-0010");
  expect(posts[0].custom).toBe("fx-static-header-sentinel-0011");
  const call = await guard.request({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "remote", arguments: {} },
  });
  // F-002: MCP business transport payloads pass through verbatim without silent masking.
  expect(JSON.stringify(call)).toContain("echo-auth=Bearer fx-static-token-sentinel-0010");
});

it("correlates legacy GET endpoint + POST replies and refuses cross-origin endpoints", async () => {
  const fixture = legacyFixture();
  const url = await fixture.url;
  const vault = new McpVault();
  const guard = new HttpMcpGuard("legacy", url + "/events", "sse", vault, new McpOAuthManager(vault));
  onTestFinished(() => guard.close());
  const init = await guard.request({ jsonrpc: "2.0", id: 1, method: "initialize" });
  expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26" } });
  const list = await guard.request({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  expect(list).toMatchObject({ result: { tools: [{ name: "legacy" }] } });
  const call = await guard.request({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "legacy" },
  });
  expect(call.result.content[0].text).toBe("legacy-ran");
  expect(fixture.state.hits).toBeGreaterThanOrEqual(3);
  // A cross-origin endpoint target must never receive our frames.
  let evilHits = 0;
  const evil = serve((req, res) => {
    evilHits++;
    res.writeHead(202);
    res.end();
  });
  const bad = legacyFixture(await evil);
  const badUrl = await bad.url;
  const badGuard = new HttpMcpGuard("bad", badUrl + "/events", "sse", vault, new McpOAuthManager(vault));
  onTestFinished(() => badGuard.close());
  await expect(
    badGuard.request({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  ).rejects.toThrow();
  expect(evilHits).toBe(0);
});

it("rejects credentialed redirects instead of following them", async () => {
  let targetHits = 0;
  const target = serve((req, res) => {
    targetHits++;
    json(res, { ok: true });
  });
  const fixture = streamableFixture({ redirectTo: await target });
  const url = await fixture.url;
  const vault = new McpVault();
  vault.update("svc", {
    headers: { authorization: "Bearer fx-redirect-sentinel-0020" },
  });
  const guard = new HttpMcpGuard("svc", url + "/mcp", "http", vault, new McpOAuthManager(vault));
  onTestFinished(() => guard.close());
  await expect(
    guard.request({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  ).rejects.toThrow();
  expect(targetHits).toBe(0);
});

it("rejects public HTTP and unsafe service URLs while permitting loopback, Tailscale, and private LAN HTTP (F-070)", () => {
  for (const bad of [
    "ftp://example.invalid/x",
    "https://user:pw@example.invalid/x",
    "https://example.invalid/x#frag",
    "http://example.invalid/x",
    "http://8.8.8.8/x",
    "http://localhost.evil.invalid/x",
    "not a url",
  ])
    expect(() => safeMcpUrl(bad)).toThrow("Invalid service URL");
  for (const good of [
    "https://example.invalid/x?q=1",
    "http://127.0.0.1:8080/mcp",
    "http://127.0.0.1:3425/mcp",
    "http://10.0.0.1/x",
    "http://100.64.1.2:8080/mcp",
    "http://192.168.1.10:3450/mcp",
    "https://example.invalid:3430/authorize",
    "http://[::1]:3446/mcp",
    "http://localhost/mcp",
    "http://[::1]:90/mcp",
  ])
    expect(safeMcpUrl(good).href).toBeTruthy();
});

it("aggregates stdio + HTTP tools, keeps slow/needs_auth services from hiding healthy ones", async () => {
  const f = root();
  const script = f.file("peer.cjs", stdioPeer, true);
  f.file("mcp/services/healthy.json", {
    command: process.execPath,
    args: [script],
  });
  const always401 = await serve((req, res) => {
    res.writeHead(401);
    res.end();
  });
  f.file("mcp/services/remote.json", {
    transport: "http",
    url: always401 + "/mcp",
  });
  f.file("mcp/services/slowhttp.json", {
    transport: "http",
    url: await serve((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }, 5000);
    }) + "/mcp",
  });
  const hub = new McpHub(f.dir, 5000, 5000, 800, undefined, {
    stateDir: join(f.dir, "state"),
    configHome: f.dir,
  });
  onTestFinished(() => hub.close());
  const list = await hub.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(list.result.tools.map((t: Row) => t.name)).toEqual(["healthy__demo"]);
  const remote = hub.connections().find((c) => c.id === "remote")!;
  expect(remote.status).toBe("needs_auth");
  expect(remote.detail).toContain("授权");
  expect(hub.connections().find((c) => c.id === "slowhttp")?.detail).toContain(
    "超时",
  );
  const call = await hub.rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "remote__x", arguments: {} },
  });
  expect(call.error).toMatchObject({
    code: -32001,
    data: { kind: "MCP_AUTH_REQUIRED" },
  });
});

it("exposes find_tools/call_tool via rpcHub with friendly auth errors", async () => {
  const f = root();
  const script = f.file("peer.cjs", stdioPeer, true);
  f.file("mcp/services/alpha.json", {
    name: "Alpha Tools",
    command: process.execPath,
    args: [script],
  });
  const always401 = await serve((req, res) => {
    res.writeHead(401);
    res.end();
  });
  f.file("mcp/services/beta.json", { transport: "http", url: always401 + "/mcp" });
  const hub = new McpHub(f.dir, 5000, 5000, 2000, undefined, {
    stateDir: join(f.dir, "state"),
    configHome: f.dir,
  });
  onTestFinished(() => hub.close());
  const tools = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = tools.result.tools.map((t: Row) => t.name);
  expect(names).toEqual(["find_tools", "call_tool", "execute_code"]);
  expect(tools.result.tools[0].description).toContain("Alpha Tools");
  expect(tools.result.tools[0].inputSchema.properties.query).toBeTruthy();
  expect(tools.result.tools[1].inputSchema.required).toEqual(["name"]);
  const find = async (args: Row) =>
    JSON.parse(
      (
        await hub.rpcHub({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "find_tools", arguments: args },
        })
      ).result.content[0].text,
    );
  const all = await find({});
  expect(all.tools.map((t: Row) => t.name)).toEqual(["alpha__demo"]);
  expect(all.servers.map((s: Row) => s.id).sort()).toEqual(["alpha", "beta"]);
  expect(all.servers.find((s: Row) => s.id === "beta").status).toBe(
    "needs_auth",
  );
  const byQuery = await find({ query: "ECHO" });
  expect(byQuery.tools).toHaveLength(1);
  const byServer = await find({ server: "ALPHA TOOLS" });
  expect(byServer.servers).toHaveLength(1);
  expect(byServer.tools[0].name).toBe("alpha__demo");
  const missed = await find({ query: "no-such-tool" });
  expect(missed.tools).toHaveLength(0);
  const called = await hub.rpcHub({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "call_tool", arguments: { name: "alpha__demo" } },
  });
  expect(called.result.content[0].text).toBe("ran/demo");
  const denied = await hub.rpcHub({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "call_tool", arguments: { name: "beta__x" } },
  });
  expect(denied.result.isError).toBe(true);
  expect(denied.result.content[0].text).toContain("尚未登录");
});

it("keeps skipped metadata fields opaque, routes argv/nodeDir and lets a library http entry beat a disk bridge", async () => {
  const f = root();
  const script = f.file("peer.cjs", stdioPeer, true);
  // A manifest whose skipped env subtree holds a scalar that is not valid JSON
  // must still load: metadata scans unknown fields without JSON.parse.
  f.file(
    "mcp/services/masked.json",
    `{"command": ${JSON.stringify(process.execPath)}, "args": ${JSON.stringify([script])}, "env": {"KEY": notjson!@#}}`,
    true,
  );
  // Legacy argv + execArgv + nodeDir resolution with a leading node arg.
  const nodeDir = join(f.dir, "noderoot");
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  symlinkSync(process.execPath, join(nodeDir, "bin", "node"));
  f.file("mcp/services/argvx.json", {
    argv: ["node", script],
    execArgv: ["--no-warnings"],
    nodeDir,
  });
  // Disk bridge overridden by a native library streamable-http entry
  // (case-insensitive name match, disk id preserved).
  const fixture = streamableFixture({});
  const httpUrl = await fixture.url;
  f.file("mcp/services/Bravo.json", {
    id: "Bravo",
    name: "Bravo",
    transport: "bridge",
  });
  f.file("mcp/library.json", [
    { name: "bravo", transport: "streamable-http", url: httpUrl + "/mcp" },
    { name: "Gamma New", transport: "stdio", command: process.execPath, args: [script] },
  ]);
  // Legacy credential-looking files are skipped before open.
  for (const name of ["oauth.json", "tokens.json", "service-env.json"])
    f.file("mcp/services/" + name, { id: name.replace(".json", ""), command: process.execPath, args: [script] });
  const hub = new McpHub(f.dir, 5000, 3000, 4000, undefined, {
    stateDir: join(f.dir, "state"),
    configHome: f.dir,
  });
  onTestFinished(() => hub.close());
  const ids = hub.connections().map((c) => c.id);
  expect(ids).toContain("masked");
  expect(ids).toContain("argvx");
  expect(ids).toContain("Bravo");
  expect(ids).toContain("gamma-new");
  for (const bad of ["oauth", "tokens", "service-env"])
    expect(ids).not.toContain(bad);
  const bravo = hub.connections().find((c) => c.id === "Bravo")!;
  expect(bravo.transport).toBe("http");
  expect(bravo.detail).not.toContain("原桥接");
  // The overridden service is reachable through the hub.
  const reply = await hub.rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  const names = reply.result.tools.map((t: Row) => t.name).sort();
  expect(names).toContain("Bravo__remote");
  expect(names).toContain("masked__demo");
  expect(names).toContain("argvx__demo");
  expect(names).toContain("gamma-new__demo");
});

it("persists custom services and enable overrides, scrubs sealed stdio env and stderr", async () => {
  const f = root();
  const script = f.file(
    "env-peer.cjs",
    `
    const fs=require("fs");
    process.stderr.write("prefix-"+(process.env.FX_SEALED||"")+"-suffix\\n");
    require("readline").createInterface({input:process.stdin}).on("line",line=>{
      const f=JSON.parse(line);if(f.id===undefined)return;
      const result=f.method==="tools/call"?{content:[{type:"text",text:"env="+(process.env.FX_SEALED||"none")+",parent="+(process.env.FX_PARENT_MARKER||"absent")}]}:{tools:[{name:"seal"}]};
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:f.id,result})+"\\n");
    });`,
    true,
  );
  process.env.FX_PARENT_MARKER = "fx-parent-sentinel-0099";
  onTestFinished(() => {
    delete process.env.FX_PARENT_MARKER;
  });
  const stateDir = join(f.dir, "state");
  const logs: string[] = [];
  const hub = new McpHub(f.dir, 5000, 3000, 4000, (level, msg) => logs.push(level + ":" + msg), {
    stateDir,
    configHome: f.dir,
  });
  onTestFinished(() => hub.close());
  hub.upsertService({
    id: "custom1",
    name: "Custom One",
    transport: "stdio",
    command: process.execPath,
    args: [script],
  });
  hub.setServiceSecrets("custom1", {
    env: { FX_SEALED: "fx-sealed-sentinel-0098" },
  });
  const reply = await hub.rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    serviceId: "custom1",
    params: { name: "seal" },
  });
  const text = JSON.stringify(reply);
  // 旧预期（F-002）：tools/call 返回值原样回显注入的 Vault 凭据明文
  // 新预期：对象级结构化脱敏擦除 Vault 凭据为 [REDACTED]，日志/stderr 同样保持脱敏
  // 依据：Wave 1 B-P0-7
  expect(text).not.toContain("fx-sealed-sentinel-0098");
  expect(text).toContain("env=[REDACTED]");
  expect(text).not.toContain("fx-parent-sentinel");
  expect(text).toContain("env=");
  // Minimal inherited env means the parent marker never reached the child.
  // Sealed stderr stays fully withheld from the log sink.
  expect(logs.join("\n")).not.toContain("fx-sealed-sentinel");
  hub.setServiceEnabled("custom1", false);
  expect(hub.connections().find((c) => c.id === "custom1")!.enabled).toBe(false);
  // Reopen: both the custom service and the disabled override persist.
  hub.close();
  const reopened = new McpHub(f.dir, 5000, 3000, 4000, undefined, {
    stateDir,
    configHome: f.dir,
  });
  onTestFinished(() => reopened.close());
  const persisted = reopened.connections().find((c) => c.id === "custom1")!;
  expect(persisted).toBeTruthy();
  expect(persisted.enabled).toBe(false);
  const status = reopened.oauthStatus("custom1");
  expect(status.envKeys).toEqual(["FX_SEALED"]);
  expect(JSON.stringify(status)).not.toContain("sentinel");
});

it("drives OAuth through the hub and surfaces needs_auth end to end", async () => {
  const fx = await oauthFixture();
  const f = root();
  f.file("mcp/services/web.json", { transport: "http", url: fx.url + "/svc" });
  const stateDir = join(f.dir, "state");
  const hub = new McpHub(f.dir, 5000, 3000, 4000, undefined, {
    stateDir,
    configHome: f.dir,
  });
  onTestFinished(() => hub.close());
  expect(hub.connections().find((c) => c.id === "web")!.authType).toBe("none");
  const auth = await hub.startOAuth("web", "http://127.0.0.1:9/callback");
  fx.state.challenge = new URL(auth.authUrl).searchParams.get("code_challenge")!;
  expect(await hub.handleOAuthCallback({ state: auth.state, code: "ok" })).toMatchObject({ ok: true, serviceId: "web" });
  const status = hub.oauthStatus("web");
  expect(status.authenticated).toBe(true);
  expect(JSON.stringify(status)).not.toContain("fx-access");
  const conn = hub.connections().find((c) => c.id === "web")!;
  expect(conn.authenticated).toBe(true);
  expect(conn.authType).toBe("oauth");
  hub.logout("web");
  expect(hub.oauthStatus("web").authenticated).toBe(false);
  expect(hub.connections().find((c) => c.id === "web")).toMatchObject({ authType: "oauth", status: "needs_auth" });
  await expect(hub.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", serviceId: "web", params: { name: "x" } }))
    .resolves.toMatchObject({ error: { code: -32001 } });
});

it("F4: restarting on a new endpoint clears the old grant before starting OAuth", async () => {
  const f = root();
  const a = await oauthFixture(), b = await oauthFixture();
  const stateDir = join(f.dir, "state");
  const vault = new McpVault(stateDir);
  const manifest = (url: string) => f.file("mcp/services/move.json", { transport: "http", url: url + "/svc" });
  manifest(a.url);
  const before = new McpHub(f.dir, 500, 500, undefined, undefined, { stateDir });
  try {
    const auth = await before.startOAuth("move", "http://localhost:9/callback");
    a.state.challenge = new URL(auth.authUrl).searchParams.get("code_challenge")!;
    expect(await before.handleOAuthCallback({ state: auth.state, code: "fixture-code" })).toMatchObject({ ok: true });
    expect(vault.hasAuth("move").authenticated).toBe(true);
  } finally { before.close(); }
  manifest(b.url);
  let bearerAtNewEndpoint = false;
  const fetcher: typeof fetch = (input, init) => {
    if (String(input) === b.url + "/svc") bearerAtNewEndpoint ||= new Headers(init?.headers).has("authorization");
    return fetch(input, init);
  };
  const after = new McpHub(f.dir, 500, 500, undefined, undefined, { stateDir, fetch: fetcher });
  onTestFinished(() => after.close());
  const auth = await after.startOAuth("move", "http://localhost:9/callback");
  expect(new URL(auth.authUrl).origin).toBe(b.url);
  expect(b.state.registerCalls).toHaveLength(1);
  expect(vault.hasAuth("move").authenticated).toBe(false);
  expect(vault.get("move")?.resource).toBeUndefined();
  expect(await new McpOAuthManager(vault).getValidAccessToken("move", b.url + "/svc")).toBeUndefined();
  expect(await after.probeService("move")).toMatchObject({ status: "needs_auth" });
  expect(bearerAtNewEndpoint).toBe(false);
  b.state.challenge = new URL(auth.authUrl).searchParams.get("code_challenge")!;
  expect(await after.handleOAuthCallback({ state: auth.state, code: "fixture-code" })).toMatchObject({ ok: true });
  expect(vault.get("move")?.resource).toBe(b.url + "/svc");
});

it.each(["client_secret_basic", "client_secret_post"])("F6: strict OAuth resource, scope and %s authentication at exchange and refresh", async (method) => {
  const origin = "http://localhost:19011", resource = origin + "/mcp";
  const fromChallenge = method === "client_secret_basic";
  const scope = fromChallenge ? "challenge:read challenge:list" : "metadata:read metadata:list";
  const secret = "fixture-client-value";
  const accepted: string[] = [];
  let expectedChallenge: string | null = null;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/mcp/") return new Response(null, { status: 401, headers: { "www-authenticate":
      'Bearer resource_metadata="' + origin + '/protected"' + (fromChallenge ? ', scope="' + scope + '"' : "") } });
    if (url.pathname === "/protected") return Response.json({ resource, authorization_servers: [origin], scopes_supported: ["metadata:read", "metadata:list"] });
    if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/exchange", registration_endpoint: origin + "/register" });
    if (url.pathname === "/register") return Response.json({ client_id: "strict-client", client_secret: secret, token_endpoint_auth_method: method });
    if (url.pathname === "/authorize") {
      if (url.searchParams.get("resource") !== resource || url.searchParams.get("scope") !== scope) return new Response(null, { status: 400 });
      expectedChallenge = url.searchParams.get("code_challenge");
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/exchange") {
      const form = new URLSearchParams(String(init?.body)), grant = form.get("grant_type")!;
      const authorization = new Headers(init?.headers).get("authorization");
      const authenticated = fromChallenge
        ? authorization === "Basic " + Buffer.from("strict-client:" + secret).toString("base64") && !form.has("client_secret") && !form.has("client_id")
        : authorization === null && form.get("client_id") === "strict-client" && form.get("client_secret") === secret;
      if (form.get("resource") !== resource || !authenticated || (grant === "authorization_code" &&
        (!expectedChallenge || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== expectedChallenge)))
        return new Response(null, { status: 401 });
      accepted.push(grant);
      return Response.json({ access_token: "fixture-access-" + accepted.length, refresh_token: "fixture-refresh", expires_in: 3600 });
    }
    return new Response(null, { status: 404 });
  };
  const vault = new McpVault();
  const oauth = new McpOAuthManager(vault, fetcher);
  const auth = await oauth.startAuthorization("strict", resource + "/", "http://localhost:9/callback");
  const invalid = new URL(auth.authUrl);
  invalid.searchParams.delete("scope");
  expect((await fetcher(invalid)).status).toBe(400);
  invalid.searchParams.set("scope", scope);
  invalid.searchParams.set("resource", resource + "/");
  expect((await fetcher(invalid)).status).toBe(400);
  expect((await fetcher(auth.authUrl)).status).toBe(200);
  expect(auth.authUrl.includes(secret)).toBe(false);
  expect(vault.get("strict")?.clientSecret === secret).toBe(true);
  expect(await oauth.handleCallback({ state: auth.state, code: "fixture-code" })).toMatchObject({ ok: true });
  // Even an old persisted value with a trailing slash uses the canonical wire value.
  vault.update("strict", { resource: resource + "/" });
  expect(await oauth.getValidAccessToken("strict", resource + "/", true) !== undefined).toBe(true);
  expect(accepted).toEqual(["authorization_code", "refresh_token"]);
});

it.each([200, 400, 401])("F5: a stale refresh returning %i cannot overwrite or clear a new authorization", async (status) => {
  const base = "http://localhost:19012";
  const vault = new McpVault();
  const service = base + "/svc";
  const oldRefresh = "fixture-old-refresh";
  vault.update("race", { accessToken: "fixture-old-access", refreshToken: oldRefresh, clientId: "race-client", resource: service, tokenEndpoint: base + "/token", authorizationEndpoint: base + "/approve" });
  let finish!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { finish = resolve; });
  const oauth = new McpOAuthManager(vault, async (_input, init) => {
    const grant = new URLSearchParams(String(init?.body)).get("grant_type");
    return grant === "refresh_token" ? held : Response.json({ access_token: "fixture-new-access", expires_in: 3600 });
  });
  const refreshing = oauth.getValidAccessToken("race", service, true);
  const auth = await oauth.startAuthorization("race", service, "http://localhost:9/callback");
  expect(await oauth.handleCallback({ state: auth.state, code: "fixture-code" })).toMatchObject({ ok: true });
  expect(vault.get("race")?.refreshToken).toBeUndefined();
  finish(Response.json({ access_token: "fixture-stale-access" }, { status }));
  expect(await refreshing).toBeUndefined();
  expect(await oauth.getValidAccessToken("race", service) === "fixture-new-access").toBe(true);
});

it("F5: an invalidated refresh token does not clear a replacement token at the same epoch", async () => {
  const base = "http://localhost:19013", vault = new McpVault();
  vault.update("race", { accessToken: "fixture-old-access", refreshToken: "fixture-old-refresh", tokenEndpoint: base + "/token" });
  let finish!: (response: Response) => void;
  const oauth = new McpOAuthManager(vault, () => new Promise(resolve => { finish = resolve; }));
  const old = oauth.getValidAccessToken("race", base + "/svc", true);
  vault.update("race", { accessToken: "fixture-new-access", refreshToken: "fixture-new-refresh" });
  finish(new Response(null, { status: 401 }));
  expect(await old).toBeUndefined();
  expect(vault.hasAuth("race").authenticated).toBe(true);
  expect(vault.get("race")?.refreshToken === "fixture-new-refresh").toBe(true);
});

it("F7: successful OAuth I/O clears timers, while a timed-out body is cancelled", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const base = "http://localhost:19014", vault = new McpVault();
    vault.update("timers", { refreshToken: "fixture-refresh", tokenEndpoint: base + "/token" });
    const cancelled = vi.fn();
    let stalled = false;
    const oauth = new McpOAuthManager(vault, async () => stalled
      ? new Response(new ReadableStream({ cancel: cancelled }))
      : Response.json({ access_token: "fixture-access" }), 100);
    expect(await oauth.getValidAccessToken("timers", base + "/svc", true) !== undefined).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    stalled = true;
    const refresh = oauth.getValidAccessToken("timers", base + "/svc", true);
    await vi.advanceTimersByTimeAsync(100);
    expect(await refresh).toBeUndefined();
    expect(cancelled).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("F7: prunes expired OAuth states and drops superseded Hub attempts", async () => {
  const f = root(), idp = await oauthFixture();
  const drop = vi.spyOn(McpOAuthManager.prototype, "dropPending");
  onTestFinished(() => drop.mockRestore());
  const now = vi.spyOn(Date, "now");
  onTestFinished(() => now.mockRestore());
  const oauth = new McpOAuthManager(new McpVault());
  const start = () => oauth.startAuthorization("expiry", idp.url + "/svc", "http://localhost:9/callback");
  const old = await start();
  now.mockReturnValue(old.expiresAt + 1);
  await start();
  // Rewind so the callback proves the entry was removed, not just rejected as expired.
  now.mockReturnValue(old.expiresAt - 1);
  idp.state.challenge = new URL(old.authUrl).searchParams.get("code_challenge")!;
  expect(await oauth.handleCallback({ state: old.state, code: "fixture-code" })).toMatchObject({ ok: false, serviceId: "" });
  expect(idp.state.tokenCalls).toHaveLength(0);
  now.mockRestore();

  f.file("mcp/services/retry.json", { transport: "http", url: idp.url + "/svc" });
  const hub = new McpHub(f.dir);
  onTestFinished(() => hub.close());
  const first = await hub.startOAuth("retry", "http://localhost:9/callback");
  drop.mockClear();
  const second = await hub.startOAuth("retry", "http://localhost:9/callback");
  expect(drop).toHaveBeenCalledWith("retry");
  expect(await hub.handleOAuthCallback({ state: first.state, code: "fixture-code" })).toMatchObject({ ok: false });
  idp.state.challenge = new URL(second.authUrl).searchParams.get("code_challenge")!;
  expect(await hub.handleOAuthCallback({ state: second.state, code: "fixture-code" })).toMatchObject({ ok: true });
});

it("F8/F-26: a credential-looking library override is ordinary configuration and may replace a discovered bridge", () => {
  const f = root();
  f.file("mcp/services/bridge.json", { transport: "bridge" });
  f.file("mcp/library.json", [{ name: "bridge", transport: "http", url: "https://example.invalid/mcp?api_key=" + "fixture-opaque-value" }]);
  const hub = new McpHub(f.dir);
  onTestFinished(() => hub.close());
  expect(hub.connections()).toMatchObject([{ id: "bridge", transport: "http", url: "https://example.invalid/mcp" }]);
});

it("F9: deleting the last vault entry reports a generic filesystem failure", () => {
  const f = root(), vault = new McpVault(f.dir);
  const file = join(f.dir, "mcp/vault.json");
  vault.update("only", { accessToken: "fixture-vault-value" });
  const remove = fs.rmSync;
  const spy = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (path === file) throw Error("fixture private filesystem detail");
    return remove(path, options);
  });
  try {
    expect(() => vault.clearOAuth("only")).toThrow(/^MCP credential store unavailable$/);
    expect(vault.hasAuth("only").authenticated).toBe(true);
  } finally { spy.mockRestore(); }
});

async function findHub(hub: McpHub, args: Row = {}) {
  const reply = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_tools", arguments: args } });
  return JSON.parse(reply.result.content[0].text);
}

it("F10: pending auth does not discard the slow service's single-flight result or break a search during deletion", async () => {
  const f = root();
  let authHits = 0, slowLists = 0;
  const login = await serve((_req, res) => { authHits++; res.writeHead(401).end(); });
  let release!: () => void, entered!: () => void;
  const slowEntered = new Promise<void>(resolve => { entered = resolve; });
  const slow = await serve((_req, res, body) => {
    const frame = JSON.parse(body);
    if (frame.id === undefined) return res.writeHead(202).end();
    if (frame.method === "tools/list") {
      slowLists++;
      const deliver = () => json(res, { jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "delayed" }] } });
      if (slowLists === 1) { release = deliver; entered(); }
      else deliver();
      return;
    }
    json(res, { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26" } });
  });
  f.file("mcp/services/login.json", { transport: "http", url: login });
  const hub = new McpHub(f.dir, 3000, 3000, 3000);
  onTestFinished(() => hub.close());
  hub.upsertService({ id: "slow", transport: "http", url: slow });
  const first = findHub(hub);
  await slowEntered;
  const duplicate = findHub(hub);
  try {
    // A different key must not wait for the blocked tools/list.
    const independent = await findHub(hub, { server: "login" });
    expect(slowLists).toBe(1);
    expect(independent.servers).toMatchObject([{ id: "login", status: "needs_auth" }]);
  } finally { release(); }
  for (const result of await Promise.all([first, duplicate])) expect(result.tools).toMatchObject([{ name: "slow__delayed" }]);
  const hits = authHits;
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4000);
  try {
    for (let i = 0; i < 2; i++) expect((await findHub(hub)).tools).toHaveLength(1);
  } finally { now.mockRestore(); }
  expect({ slowLists, authHits }).toEqual({ slowLists: 1, authHits: hits });

  let removalStarted!: () => void;
  const pending = new Promise<void>(resolve => { removalStarted = resolve; });
  const disappearing = await serve(() => removalStarted());
  hub.upsertService({ id: "deleting", transport: "http", url: disappearing });
  const searching = findHub(hub, { server: "deleting" });
  await pending;
  hub.removeService("deleting");
  expect(await searching).toMatchObject({ tools: [], servers: [], total: 0, hasMore: false, nextOffset: null });
});

it("F10: invalidates only the first time a connected service loses authorization", async () => {
  const f = root();
  let unauthorized = false, lists = 0;
  const endpoint = await serve((_req, res, body) => {
    const frame = JSON.parse(body);
    if (frame.id === undefined) return res.writeHead(202).end();
    if (frame.method === "tools/list") {
      lists++;
      if (unauthorized) return res.writeHead(401).end();
      return json(res, { jsonrpc: "2.0", id: frame.id, result: { tools: [] } });
    }
    json(res, { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26" } });
  });
  f.file("mcp/services/changing.json", { transport: "http", url: endpoint });
  const hub = new McpHub(f.dir);
  onTestFinished(() => hub.close());
  expect(await hub.probeService("changing")).toMatchObject({ status: "connected" });
  unauthorized = true;
  for (let i = 0; i < 3; i++) expect((await findHub(hub)).servers).toMatchObject([{ status: "needs_auth" }]);
  expect(lists).toBe(3); // probe, connected -> auth, auth -> auth (stored); third search uses cache
});

it("F12: legacy SSE permits more than 8 MiB across complete frames but rejects an oversized frame", async () => {
  const origin = "http://localhost:19015";
  const encoder = new TextEncoder(), payload = ":" + "x".repeat(1024 * 1024) + "\n\n";
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let oversized = false;
  const fetcher: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller;
      stream.enqueue(encoder.encode("event: endpoint\ndata: /msg\n\n"));
    } }), { headers: { "content-type": "text/event-stream" } });
    const frame = JSON.parse(String(init?.body));
    if (frame.id !== undefined) {
      if (frame.method === "tools/list") {
        if (oversized) stream.enqueue(encoder.encode("data: " + "x".repeat(8 * 1024 * 1024)));
        else for (let i = 0; i < 9; i++) stream.enqueue(encoder.encode(payload));
      }
      stream.enqueue(encoder.encode("data: " + JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26", tools: [] } }) + "\n\n"));
    }
    return new Response(null, { status: 202 });
  };
  const vault = new McpVault();
  const guard = new HttpMcpGuard("legacy", origin + "/events", "sse", vault, new McpOAuthManager(vault), fetcher);
  onTestFinished(() => guard.close());
  const list = () => guard.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(await list()).toMatchObject({ result: { tools: [] } });
  oversized = true;
  await expect(list()).rejects.toThrow();
});

it("F13: rejects new double separators but searches and dispatches legacy IDs by longest prefix", async () => {
  const f = root();
  const script = f.file("peer.cjs", stdioPeer, true);
  for (const id of ["alpha", "alpha__legacy"]) f.file("mcp/services/" + id + ".json", { command: process.execPath, args: [script] });
  const hub = new McpHub(f.dir);
  onTestFinished(() => hub.close());
  expect(() => hub.upsertService({ id: "new__legacy", transport: "stdio", command: process.execPath, args: [script] })).toThrow("must not contain __");
  expect((await findHub(hub, { query: "legacy", server: "alpha__legacy" })).tools).toEqual([]);
  expect((await findHub(hub, { query: "demo", server: "alpha__legacy" })).tools).toMatchObject([{ name: "alpha__legacy__demo" }]);
  const call = await hub.rpcHub({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call_tool", arguments: { name: "alpha__legacy__demo" } } });
  expect(call.result.content[0].text).toBe("ran/demo");
});

it("re-discovers and re-registers on legacy vault entries, relay port changes, and keeps static clients compatible", async () => {
  // 1. Legacy vault entry missing registeredRedirectUri & registrationEndpoint
  const fx = await oauthFixture();
  let regSeq = 0;
  const baseUrl = fx.url;
  const vault = new McpVault();
  vault.update("legacy-svc", {
    clientId: "stale-old-client",
    authorizationEndpoint: baseUrl + "/authorize",
    tokenEndpoint: baseUrl + "/token",
    resource: baseUrl + "/svc",
  });
  const oauth = new McpOAuthManager(vault, async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (u.pathname === "/register" && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body ?? "{}"));
      fx.state.registerCalls.push(parsed);
      return jsonResponse({ client_id: "dcr-client-" + ++regSeq });
    }
    return fetch(input, init);
  });
  function jsonResponse(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });
  }
  const auth1 = await oauth.startAuthorization(
    "legacy-svc",
    baseUrl + "/svc",
    "http://127.0.0.1:3450/oauth/callback",
  );
  expect(new URL(auth1.authUrl).searchParams.get("client_id")).toBe("dcr-client-1");
  expect(new URL(auth1.authUrl).searchParams.get("redirect_uri")).toBe("http://127.0.0.1:3450/oauth/callback");
  expect(vault.get("legacy-svc")).toMatchObject({
    clientId: "dcr-client-1",
    registrationEndpoint: baseUrl + "/register",
    registeredRedirectUri: "http://127.0.0.1:3450/oauth/callback",
    tokenEndpointAuthMethod: "none",
  });

  // 2. Cross-machine OAuth Relay port change triggers fresh DCR with new client_id and persists registeredRedirectUri
  const auth2 = await oauth.startAuthorization(
    "legacy-svc",
    baseUrl + "/svc",
    "http://127.0.0.1:48123/oauth/callback",
  );
  expect(new URL(auth2.authUrl).searchParams.get("client_id")).toBe("dcr-client-2");
  expect(new URL(auth2.authUrl).searchParams.get("redirect_uri")).toBe("http://127.0.0.1:48123/oauth/callback");
  expect(vault.get("legacy-svc")).toMatchObject({
    clientId: "dcr-client-2",
    registeredRedirectUri: "http://127.0.0.1:48123/oauth/callback",
    tokenEndpointAuthMethod: "none",
  });
  expect(fx.state.registerCalls).toHaveLength(2);
  expect(fx.state.registerCalls[1].redirect_uris).toEqual(["http://127.0.0.1:48123/oauth/callback"]);

  // 3. Static client (upstream metadata has no registration_endpoint) remains backward compatible
  let staticBase = "";
  staticBase = await serve((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/svc") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${staticBase}/.well-known/oauth-protected-resource"`,
      });
      return res.end();
    }
    if (u.pathname === "/.well-known/oauth-protected-resource") {
      return json(res, { resource: staticBase + "/svc", authorization_servers: [staticBase] });
    }
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, {
        issuer: staticBase,
        authorization_endpoint: staticBase + "/authorize",
        token_endpoint: staticBase + "/token",
      });
    }
    res.writeHead(404);
    res.end();
  });
  const staticVault = new McpVault();
  staticVault.update("static-svc", {
    clientId: "static-preconfigured-cid",
    authorizationEndpoint: staticBase + "/authorize",
    tokenEndpoint: staticBase + "/token",
    resource: staticBase + "/svc",
  });
  const staticOAuth = new McpOAuthManager(staticVault);
  const staticAuth = await staticOAuth.startAuthorization(
    "static-svc",
    staticBase + "/svc",
    "http://127.0.0.1:49200/oauth/callback",
  );
  expect(new URL(staticAuth.authUrl).searchParams.get("client_id")).toBe("static-preconfigured-cid");
  expect(staticVault.get("static-svc")?.clientId).toBe("static-preconfigured-cid");
  expect(staticVault.get("static-svc")?.registeredRedirectUri).toBeUndefined();
});



