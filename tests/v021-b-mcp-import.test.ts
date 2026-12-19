import fs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { startGateway } from "../src/account-gateway/server";
import { startKernel } from "../src/kernel/server";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import { randomUUID } from "node:crypto";
import { McpHub } from "../src/account-gateway/mcpHub";
import { McpVault } from "../src/account-gateway/mcpVault";
import { McpOAuthManager } from "../src/account-gateway/mcpOAuth";
import { importMcpAuth } from "../src/account-gateway/mcpImport";
import { redactValue, isSensitiveKey } from "../src/shared/redaction";
import { GatewayMcpImportRequest, GatewayMcpImportResponse } from "../src/shared/protocol";

const dirs: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "syn-o3-import-"));
  dirs.push(root);
  const config = join(root, "config"), state = join(root, "state");
  fs.mkdirSync(config);
  return { config, state, path: join(config, "mcp-signins.json"), vault: new McpVault(state) };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function watchSourceWrites(configHome: string) {
  const writes: string[] = [];
  const methods = ["writeFile","appendFile","rename","unlink","mkdir","rmdir","rm","copyFile","cp","chmod","chown",
    "lchmod","lchown","truncate","link","symlink","utimes","lutimes","mkdtemp","open","createWriteStream"];
  const protectedFds = new Set<number>();
  for (const target of [fs, fs.promises]) {
    const obj = target as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const key of [...methods, ...methods.map(k => k+"Sync"), "writeSync","writevSync","ftruncateSync","fchmodSync","fchownSync","futimesSync","closeSync"]) {
      const original = obj[key];
      if (typeof original !== "function") continue;
      vi.spyOn(obj,key).mockImplementation((...args) => {
        if (key === "closeSync") protectedFds.delete(Number(args[0]));
        const paths = args.slice(0, /rename|copy|link|^cp/.test(key) ? 2 : 1);
        if (paths.some(p => typeof p === "string" && (p === configHome || p.startsWith(configHome + "/")) || typeof p === "number" && protectedFds.has(p))) {
          const flags = args[1];
          const read = key.startsWith("open") && (typeof flags === "number"
            ? !(flags & (fs.constants.O_RDWR | fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_CREAT | fs.constants.O_APPEND))
            : flags === "r");
          if (!read) writes.push(key);
          if (read && key === "openSync") {
            const fd = original.apply(target,args) as number;
            protectedFds.add(fd);
            return fd;
          }
        }
        return original.apply(target,args);
      });
    }
  }
  return writes;
}

it("reads only the protected source, previews by URL, and refreshes with sealed imported client credentials", async () => {
  const f = fixture();
  const access = "sk-" + "A".repeat(26), refresh = "ghp_" + "B".repeat(30), secret = "client-secret-sentinel";
  const tokenEndpoint = "https://issuer.example/token", clientId = "fixture-client";
  const services = ["one","two","three"].map(id => ({ id, url: "https://example.org/" + id }));
  const signins = services.map(({ id }, i) => ({
    name: "different", url: "https://EXAMPLE.org:443/" + id + "///?display=1#section",
    oauth: { tokens: { access_token: access, refresh_token: refresh, expires_at: Date.now() + [900000,7200000,172800000][i] },
      client: { client_id: clientId, client_secret: secret }, token_endpoint: tokenEndpoint },
  }));
  fs.writeFileSync(f.path, JSON.stringify([...signins, { name: "one", url: "https://elsewhere.example/mcp" }]), { mode: 0o600 });
  const writes = watchSourceWrites(f.config);
  const logs = ["log","info","warn","error"].map(k => vi.spyOn(console,k as "log").mockImplementation(() => {}));
  const run = (req: GatewayMcpImportRequest) => GatewayMcpImportResponse.parse(importMcpAuth(f.config,services,f.vault,req));
  const preview = run({ dryRun: true });
  expect(GatewayMcpImportResponse.parse(redactValue(preview))).toEqual(preview);
  expect(isSensitiveKey("hasRefresh") || isSensitiveKey("hasClientConfig")).toBe(false);
  expect(fs.existsSync(f.state)).toBe(false);
  expect(preview.items.map(i => i.expiresBucket)).toEqual(["<1h","<1d",">1d","unknown"]);
  expect(preview.items.slice(0,3)).toEqual(services.map(({id}, i) => ({serviceId:id,matched:true,status:"would_import",
    hasRefresh:true,hasClientConfig:true,expiresBucket:["<1h","<1d",">1d"][i]})));
  expect(preview.unmatchedCount).toBe(1);
  const first = run({ dryRun: false, serviceIds: ["one"] });
  expect(first.importedCount).toBe(1);
  expect(run({ dryRun:false }).importedCount).toBe(2);
  expect(run({ dryRun:false }).skippedReasons.already_authorized).toBe(3);
  expect(run({ dryRun:false, overwrite:true }).importedCount).toBe(3);
  const sealed = fs.readFileSync(join(f.state,"mcp/vault.json"),"utf8");
  const restored = new McpVault(f.state);
  expect(restored["read"]().size).toBe(services.length);
  for (const {id} of services) expect(restored.get(id)).toMatchObject({ accessToken:access, refreshToken:refresh, clientSecret:secret,clientId,tokenEndpoint });
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(tokenEndpoint);
    const form = new URLSearchParams(String(init?.body));
    expect([form.get("client_id"),form.get("client_secret"),form.get("refresh_token")]).toEqual([clientId,secret,refresh]);
    return Response.json({ access_token:"rotated" });
  });
  expect(await new McpOAuthManager(restored,fetcher).getValidAccessToken("one",services[0].url,true)).toBe("rotated");
  expect(fetcher).toHaveBeenCalledTimes(1);
  const serialized = JSON.stringify([preview,first,logs.map(s => s.mock.calls),sealed]);
  for (const marker of [access,refresh,secret,clientId,tokenEndpoint]) expect(serialized.includes(marker)).toBe(false);
  expect(serialized).not.toMatch(/"(accessToken|refreshToken|clientSecret|clientId|tokenEndpoint|token|secret|authorization)"\s*:/i);
  expect(writes).toEqual([]);
});
it("rejects insecure modes, a foreign owner, symlinks, directories and oversized sources", () => {
  const f = fixture();
  const read = () => importMcpAuth(f.config,[],f.vault,{dryRun:true});
  fs.writeFileSync(f.path,"{}",{mode:0o600});
  fs.linkSync(f.path, f.path + ".link");
  expect(read).toThrow();
  fs.unlinkSync(f.path + ".link");
  fs.chmodSync(f.path,0o644);
  expect(read).not.toThrow();
  fs.chmodSync(f.path,0o666);
  expect(read).toThrow();
  fs.chmodSync(f.path,0o600);
  if (process.getuid) {
    const uid = vi.spyOn(process,"getuid").mockReturnValue(fs.statSync(f.path).uid + 1);
    expect(read).toThrow();
    uid.mockRestore();
  }
  fs.truncateSync(f.path,1024*1024+1);
  expect(read).toThrow();
  fs.renameSync(f.path,f.path+".original");
  fs.symlinkSync(f.path+".original",f.path);
  expect(read).toThrow();
  fs.unlinkSync(f.path);
  fs.mkdirSync(f.path);
  expect(read).toThrow();
  expect(GatewayMcpImportRequest.safeParse({dryRun:false,path:f.path}).success).toBe(false);
});

it("applies only a confirmed service through the hub and immediately reports it as idle", () => {
  const f = fixture();
  const logs: string[] = [];
  const hub = new McpHub(f.config, undefined, undefined, undefined, (_, msg) => logs.push(msg),
    { configHome: f.config, stateDir: f.state, fetch: vi.fn() });
  try {
    const url = "https://mcp.example/service";
    hub.upsertService({ id: "sample", transport: "http", url });
    const access = "fixture-access-sentinel";
    const save = (row: unknown) => fs.writeFileSync(f.path, JSON.stringify({ signins: { foreignName: row } }), { mode: 0o600 });
    save({ url, clientId: "public" });
    expect(hub.importMagpieSignins({ dryRun: true }).skippedReasons).toEqual({missing_tokens:1});
    save({ url, accessToken: access, clientId: "public" });
    expect(hub.importMagpieSignins({ dryRun: true }).items[0]).toMatchObject({ status:"would_import",hasClientConfig:false,hasRefresh:false });
    expect(hub.connections()[0].status).toBe("stopped");
    const applied = hub.importMagpieSignins({ dryRun: false, serviceIds: ["sample"] });
    expect(applied.importedCount).toBe(1);
    expect(hub.connections()[0]).toMatchObject({ status:"authorized_idle", detail:"已授权 · 用时自动连接" });
    expect(JSON.stringify([logs,applied,hub.connections()])).not.toContain(access);
  } finally { hub.close(); }
});

function httpFixture() {
  const f = fixture();
  const root = dirname(f.config);
  const lennyHome = join(root, "lenny");
  const services = join(lennyHome, "mcp", "services");
  fs.mkdirSync(services, { recursive: true });
  const url = "https://mcp.example/registered";
  fs.writeFileSync(join(services, "sample.json"), JSON.stringify({ url }));
  const source = { url, accessToken: "fixture-access-private", refreshToken: "fixture-refresh-private",
    clientId: "fixture-client-private", clientSecret: "fixture-secret-private", tokenEndpoint: "https://issuer.example/exchange" };
  fs.writeFileSync(f.path, JSON.stringify([source]), { mode: 0o600 });
  const logs: string[] = [];
  const start = () => startGateway({ configHome: f.config, lennyHome, stateDir: f.state, dataDir: root,
    port: 0, mcpPort: 0, refreshMs: 0, fetch: async () => new Response(null, { status: 503 }),
    onLog: (_, msg) => logs.push(msg) });
  return { ...f, root, lennyHome, source, logs, start };
}

function post(url: string, body: unknown, token?: string) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json",
    ...(token && { authorization: "Bearer " + token }) }, body: JSON.stringify(body) });
}

it("serves a read-only preview and idempotent import across both gateway listeners", async () => {
  const f = httpFixture();
  const gateway = await f.start();
  try {
    const writes = watchSourceWrites(f.config);
    const call = async (port: number, body: unknown) => {
      const response = await post("http://127.0.0.1:" + port + "/api/mcp/import", body);
      expect(response.status).toBe(200);
      const text = await response.text();
      for (const value of [f.source.accessToken, f.source.refreshToken, f.source.clientSecret, f.source.clientId, f.source.tokenEndpoint])
        expect(text.includes(value)).toBe(false);
      return GatewayMcpImportResponse.parse(JSON.parse(text));
    };
    for (const port of [gateway.port, gateway.mcpPort]) {
      const route = "http://127.0.0.1:" + port + "/api/mcp/import";
      expect((await post(route, { dryRun: false, configHome: f.root })).status).toBe(400);
      const preview = await call(port, { dryRun: true });
      expect(preview.items).toEqual([{ serviceId: "sample", matched: true, status: "would_import",
        hasRefresh: true, hasClientConfig: true, expiresBucket: "unknown" }]);
    }
    expect(f.vault.get("sample")).toBeUndefined();
    expect((await call(gateway.mcpPort, { dryRun: false })).importedCount).toBe(1);
    expect(await call(gateway.port, { dryRun: false })).toMatchObject({ importedCount: 0, skippedReasons: { already_authorized: 1 } });
    expect(f.vault.get("sample")).toMatchObject({ clientId: f.source.clientId, clientSecret: f.source.clientSecret });
    for (const value of Object.values(f.source)) expect(f.logs.join("\n").includes(value)).toBe(false);
    expect(writes).toEqual([]);
  } finally { await gateway.close(); }
});

it.each(["own", "own-from-settings"] as const)("forwards both kernel controls through the %s backend to the MCP port", async mode => {
  const f = httpFixture(), gateway = await f.start();
  try {
    const mainUrl = "http://127.0.0.1:" + gateway.port, mcpUrl = "http://127.0.0.1:" + gateway.mcpPort;
    const own = new OwnGatewayBackend(mainUrl, mcpUrl);
    const dataDir = join(f.root, "kernel");
    if (mode === "own-from-settings") {
      vi.stubEnv("SYN_OWN_GATEWAY_URL", mainUrl);
      vi.stubEnv("SYN_OWN_MCP_URL", mcpUrl);
    }
    const service = new GatewayService({ dataDir, lennyDir: f.lennyHome, magpieConfigDir: f.config,
      machine: { machineId: "fixture", displayName: "Fixture", hostname: "fixture", osKind: "linux" },
      backend: mode === "own" ? own : "own" });
    const token = randomUUID();
    const kernel = await startKernel({ dataDir, authToken: token, port: 0, entries: [], mcpServers: [],
      disableAutoMagpie: true, gatewayService: service });
    try {
      const requests = vi.spyOn(globalThis, "fetch");
      const route = kernel.baseUrl + "/api/mcp/gateway/";
      expect((await post(route + "import", { dryRun: false, path: f.path }, token)).status).toBe(400);
      expect(f.vault.get("sample")).toBeUndefined();
      const read = async (action: string, body: unknown) => {
        const response = await post(route + action, body, token);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await read("import", { dryRun: true })).toMatchObject({
        importedCount: 0, items: [{ status: "would_import", hasRefresh: true, hasClientConfig: true }] });
      expect(await read("import", { dryRun: false })).toMatchObject({ importedCount: 1 });
      expect(await read("probe-all", {})).toMatchObject({ checkedCount: 1, failedCount: 1,
        connections: [{ id: "sample", status: "error" }] });
      const forwarded = requests.mock.calls.filter(([url]) => [mcpUrl, mainUrl].some(origin => String(url).startsWith(origin + "/api/mcp/")))
        .filter(([, init]) => init?.method === "POST")
        .map(([url, init]) => [String(url), JSON.parse(String(init?.body))]);
      expect(forwarded).toEqual([[mcpUrl + "/api/mcp/import", { dryRun: true }],
        [mcpUrl + "/api/mcp/import", { dryRun: false }], [mcpUrl + "/api/mcp/probe-all", {}]]);
    } finally { await kernel.dispose(); }
  } finally { await gateway.close(); }
});

it("imports live native Record map entries and rotates the first token with the registered client's auth method", async () => {
  const f = fixture();
  const ids = ["seconds", "millis", "iso", "dead", "backup", "incomplete"];
  const targets = ids.map(id => ({ id, url: "https://fixture.example/" + id }));
  const now = 1800000000000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const tokenURL = "https://issuer.example/exchange";
  const records = targets.map(({ id, url }, i) => ({
    url, resource: url, access: "fixture-access-" + id, refresh: "fixture-refresh-" + id,
    clientID: "fixture-client-" + id, clientSecret: "fixture-secret-" + id, authMethod: "client_secret_basic",
    tokenURL: id === "incomplete" ? undefined : tokenURL, dead: id === "dead", spare: id === "backup",
    expires: [now/1000 - 10, now + 7200000, new Date(now + 86400001).toISOString()][i],
  }));
  fs.writeFileSync(f.path, JSON.stringify(Object.fromEntries(records.map((r,i) => ["slot" + i, r]))), {mode:0o600});
  const run = (dryRun: boolean) => importMcpAuth(f.config, targets, f.vault, {dryRun});
  const preview = GatewayMcpImportResponse.parse(redactValue(run(true)));
  expect(preview.items.map(i => i.status)).toEqual(["would_import","would_import","would_import","dead","spare","missing_client_config"]);
  expect(preview.items.slice(0,3).map(i => i.expiresBucket)).toEqual(["expired","<1d",">1d"]);
  expect(preview.items.at(-1)).toMatchObject({hasRefresh:true,hasClientConfig:false});
  const text = JSON.stringify(preview);
  for (const row of records) for (const value of [row.access,row.refresh,row.clientSecret,row.clientID,tokenURL])
    expect(text.includes(value)).toBe(false);
  expect(run(false)).toMatchObject({importedCount:3,skippedCount:3,skippedReasons:{dead:1,spare:1,missing_client_config:1}});
  const vault = new McpVault(f.state);
  expect(vault["read"]().size).toBe(3);
  expect(vault.get("seconds")?.expiresAt).toBe(now - 10000);
  expect(vault.get("iso")?.expiresAt).toBe(now + 86400001);
  const issuer = vi.fn<typeof fetch>(async (url,init) => {
    const form = new URLSearchParams(String(init?.body));
    const basic = "Basic " + Buffer.from(records[0].clientID + ":" + records[0].clientSecret).toString("base64");
    if (String(url) !== tokenURL || new Headers(init?.headers).get("authorization") !== basic ||
        form.has("client_secret") || form.get("refresh_token") !== records[0].refresh) return new Response(null,{status:401});
    return Response.json({access_token:"rotated-access",refresh_token:"rotated-refresh",expires_in:3600});
  });
  expect(await new McpOAuthManager(vault,issuer).getValidAccessToken("seconds",targets[0].url)).toBe("rotated-access");
  expect(issuer).toHaveBeenCalledTimes(1);
  expect(vault.get("seconds")?.refreshToken).toBe("rotated-refresh");
});

it("rejects ambiguous targets before filtering by ID and binds explicit resources including tenant query", () => {
  const f = fixture();
  const url = "https://service.example/mcp";
  const a = {id:"alpha",url:url+"?tenant=a"}, b = {id:"beta",url:url+"?tenant=b"};
  const save = (resource?: string) => fs.writeFileSync(f.path, JSON.stringify([{url, resource, access:"fixture-opaque"}]), {mode:0o600});
  save();
  for (const targets of [[a,{...a,id:"alias"}],[a,b]]) {
    const result = importMcpAuth(f.config,targets,f.vault,{dryRun:false,serviceIds:["alpha"],overwrite:true});
    expect(result).toMatchObject({importedCount:0,skippedReasons:{ambiguous_target:1}});
    expect(f.vault["read"]().size).toBe(0);
  }
  save(url+"?tenant=b");
  expect(importMcpAuth(f.config,[a],f.vault,{dryRun:false}).skippedReasons).toEqual({resource_mismatch:1});
  save("https://SERVICE.example:443/mcp///?tenant=a");
  expect(importMcpAuth(f.config,[a,b],f.vault,{dryRun:false}).skippedReasons).toEqual({ambiguous_target:1});
  expect(importMcpAuth(f.config,[a],f.vault,{dryRun:false}).importedCount).toBe(1);
  expect(f.vault.get("alpha")?.resource).toBe(a.url);
  expect(f.vault.get("beta")).toBeUndefined();
});

it("selects at most one usable source per service independent of order, including on overwrite", () => {
  const f = fixture();
  const target = {id:"one",url:"https://example.org/service"};
  const live = {url:target.url,access:"fixture-live"};
  const old = {...live,access:"fixture-expired",expires:1};
  const inactive = [{...live,dead:true},{...live,spare:true}];
  const run = (rows: unknown[]) => {
    fs.writeFileSync(f.path,JSON.stringify(rows),{mode:0o600});
    return importMcpAuth(f.config,[target],f.vault,{dryRun:false,overwrite:true});
  };
  for (const rows of [[old,...inactive,live],[live,...inactive,old]]) {
    expect(run(rows)).toMatchObject({importedCount:1,items:[{serviceId:"one",status:"imported"}]});
    expect(f.vault.get("one")?.accessToken).toBe(live.access);
  }
  expect(run([live,{...live,access:"second-live"}])).toMatchObject({importedCount:0,skippedCount:1,skippedReasons:{ambiguous_source:1}});
  expect(f.vault.get("one")?.accessToken).toBe(live.access);
  const privateId = "fixture-live";
  expect(JSON.stringify(importMcpAuth(f.config,[{...target,id:privateId}],f.vault,{dryRun:true}))).not.toContain(privateId);
  const spare = "old-spare-value";
  fs.writeFileSync(f.path, JSON.stringify([{...live,spare:[spare]}]));
  const protectedId = importMcpAuth(f.config,[{...target,id:spare}],f.vault,{dryRun:true});
  expect(protectedId.items[0]).toMatchObject({serviceId:null,status:"skipped"});
  expect(JSON.stringify(protectedId)).not.toContain(spare);
  expect(run([{...live,spare:[spare]}]).importedCount).toBe(1);
  expect(JSON.stringify(f.vault.get("one"))).not.toContain(spare);
});

it("preflights the entire import while the target is preparing or exchanging a login", async () => {
  const f = fixture();
  const url = "https://login.example/mcp", issuer = "https://issuer.example";
  let releaseDiscovery!: (r: Response) => void, releaseExchange!: (r: Response) => void;
  const discovery = new Promise<Response>(resolve => { releaseDiscovery = resolve; });
  const exchange = new Promise<Response>(resolve => { releaseExchange = resolve; });
  const fetcher = vi.fn<typeof fetch>(async addr => {
    if (String(addr) === url) return discovery;
    if (String(addr).includes("oauth-protected-resource")) return Response.json({resource:url, authorization_servers:[issuer]});
    if (String(addr).includes("oauth-authorization-server")) return Response.json({issuer,
      token_endpoint:issuer+"/token", authorization_endpoint:issuer+"/authorize"});
    if (String(addr) === issuer+"/token") return exchange;
    throw Error("unexpected synthetic endpoint");
  });
  const hub = new McpHub(f.config,undefined,undefined,undefined,undefined,{configHome:f.config,stateDir:f.state,fetch:fetcher});
  try {
    const first = "https://first.example/mcp";
    hub.upsertService({id:"first",url:first,transport:"http"});
    hub.upsertService({id:"login",url,transport:"http"});
    f.vault.update("login",{clientId:"test-client"});
    fs.writeFileSync(f.path,JSON.stringify([{url:first,access:"fixture-first"},{url,access:"fixture-new"}]),{mode:0o600});
    const apply = () => hub.importMagpieSignins({dryRun:false,overwrite:true});
    const pending = hub.startOAuth("login","http://127.0.0.1:9/callback");
    expect(apply).toThrow(expect.objectContaining({statusCode:409}));
    expect(f.vault.get("first")).toBeUndefined();
    releaseDiscovery(new Response(null,{status:401}));
    const login = await pending;
    const exchanging = hub.handleOAuthCallback({state:login.state,code:"test-code"});
    expect(apply).toThrow(expect.objectContaining({statusCode:409}));
    expect(f.vault.get("first")).toBeUndefined();
    releaseExchange(Response.json({access_token:"test-browser-access"}));
    expect(await exchanging).toMatchObject({ok:true});
    expect(apply().importedCount).toBe(2);
    expect(f.vault.get("login")?.accessToken).toBe("fixture-new");
  } finally { hub.close(); }
});

it("invalidates successful imports even if another item fails to persist and can be retried", () => {
  const f = fixture();
  const hub = new McpHub(f.config,undefined,undefined,undefined,undefined,{configHome:f.config,stateDir:f.state});
  try {
    const services = ["one","two","three"].map(id => ({id,url:"https://example.org/"+id}));
    for (const s of services) hub.upsertService({...s,transport:"http"});
    fs.writeFileSync(f.path,JSON.stringify(services.map(s => ({url:s.url,access:"opaque-"+s.id}))),{mode:0o600});
    const write = McpVault.prototype.importOAuth;
    const mock = vi.spyOn(McpVault.prototype,"importOAuth").mockImplementation(function(this:McpVault,id,auth,overwrite) {
      if (id === "two") throw Error("synthetic-private-diagnostic");
      return write.call(this,id,auth,overwrite);
    });
    const reset = vi.spyOn(hub["oauth"],"invalidateAuthorization");
    const result = hub.importMagpieSignins({dryRun:false});
    expect(result).toMatchObject({importedCount:2,skippedReasons:{write_failed:1}});
    expect(JSON.stringify(result)).not.toContain("synthetic-private-diagnostic");
    expect(reset.mock.calls.map(([id]) => id)).toEqual(["one","three"]);
    mock.mockRestore();
    expect(hub.importMagpieSignins({dryRun:false})).toMatchObject({importedCount:1,skippedReasons:{already_authorized:2}});
    expect(reset.mock.calls.map(([id]) => id)).toEqual(["one","three","two"]);
  } finally { hub.close(); }
});
