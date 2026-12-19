import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GatewayMcpRow } from "../src/renderer/features/capabilities/McpPanel";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { McpHub, StdioMcpGuard } from "../src/account-gateway/mcpHub";
import { HttpMcpGuard } from "../src/account-gateway/mcpHttpGuard";
import { startGateway } from "../src/account-gateway/server";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { GatewayMcpProbeAllResponse } from "../src/shared/protocol";
import { McpVault } from "../src/account-gateway/mcpVault";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(),"syn-o3-status-"));
  cleanups.push(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function hubAt(root: string, fetcher = vi.fn<typeof fetch>()) {
  const hub = new McpHub(root,undefined,undefined,undefined,undefined,{stateDir:root,configHome:root,fetch:fetcher});
  cleanups.push(() => hub.close());
  return hub;
}
it("loads authorization and stopped services without initiating a connection for 60 seconds", async () => {
  const root = fixture(), fetcher = vi.fn<typeof fetch>();
  const dir = join(root,"mcp/services");
  fs.mkdirSync(dir,{recursive:true});
  for (const id of ["ready","off","login","fresh"])
    fs.writeFileSync(join(dir,id+".json"),JSON.stringify({url:"https://example.org/"+id,enabled:id!=="off",authType:id==="login"?"oauth":undefined}));
  fs.writeFileSync(join(dir,"local.json"),JSON.stringify({command:process.execPath,args:["-v"]}));
  const vault = new McpVault(root);
  vault.update("ready",{accessToken:"fixture-access"});
  vi.useFakeTimers();
  const http = vi.spyOn(HttpMcpGuard.prototype,"request"), stdio = vi.spyOn(StdioMcpGuard.prototype,"request");
  const hub = hubAt(root,fetcher);
  await vi.advanceTimersByTimeAsync(60000);
  const rows = Object.fromEntries(hub.connections().map(c => [c.id,c]));
  expect(rows.ready).toMatchObject({status:"authorized_idle",detail:"已授权 · 用时自动连接"});
  const markup = renderToStaticMarkup(createElement(GatewayMcpRow, {
    nodeId: "fixture", connection: rows.ready, available: false, refresh: () => {},
  }));
  expect(markup).toContain('data-mcp-state="已授权 · 用时自动连接"');
  expect(rows.login.status).toBe("needs_auth");
  expect(rows.fresh.status).toBe("stopped");
  expect(rows.off.status).toBe("disabled");
  expect(fetcher).not.toHaveBeenCalled(); expect(http).not.toHaveBeenCalled(); expect(stdio).not.toHaveBeenCalled();
});

it("caps remote concurrency at three and aborts the entire probe at ten seconds", async () => {
  const root = fixture();
  vi.useFakeTimers();
  let active = 0, peak = 0;
  const fetcher = vi.fn<typeof fetch>((_url,init) => new Promise((_resolve,reject) => {
    peak = Math.max(peak,++active);
    init!.signal!.addEventListener("abort",() => { active--; reject(Error("aborted")); });
  }));
  const hub = hubAt(root,fetcher);
  for (let i=0;i<5;i++) hub.upsertService({id:"web"+i,transport:i%2?"sse":"http",url:"https://example.org/"+i});
  hub.upsertService({id:"disabled",enabled:false,transport:"http",url:"https://example.org/off"});
  hub.upsertService({id:"local",transport:"stdio",command:process.execPath,args:["-v"]});
  const stdio = vi.spyOn(StdioMcpGuard.prototype,"request");
  const result = hub.probeAllServices();
  await vi.advanceTimersByTimeAsync(9999);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetcher).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(10000);
  const summary = await result;
  expect(summary).toMatchObject({checkedCount:5,failedCount:5,skippedCount:2});
  expect(summary.connections.filter(c => c.status === "error" && c.lastError?.includes("超时"))).toHaveLength(5);
  expect([active,peak]).toEqual([0,3]); expect(stdio).not.toHaveBeenCalled();
});
it("reaps each stdio child before launching the next and preserves an existing session", async () => {
  const root = fixture(), log = join(root,"children"), script = join(root,"peer.cjs");
  writePeer(script);
  const hub = hubAt(root);
  for (const id of ["existing","second","third"]) hub.upsertService({id,transport:"stdio",command:process.execPath,args:[script,log]});
  expect((await hub.probeService("existing")).status).toBe("connected");
  const pid = Number(fs.readFileSync(log,"utf8").split(" ")[0]);
  const requestLog = log + "." + pid;
  const before = fs.readFileSync(requestLog,"utf8");
  expect(await hub.probeAllServices({includeStdio:true})).toMatchObject({checkedCount:3,failedCount:0});
  const children = fs.readFileSync(log,"utf8").trim().split("\n").map(line=>line.split(" ").map(Number));
  expect(children[0][0]).toBe(pid);
  expect(fs.readFileSync(requestLog,"utf8")).toBe(before);
  expect(children.map(([,prior]) => prior)).toEqual([0,1,1]);
  expect(() => process.kill(children[0][0],0)).not.toThrow();
  for (const [pid] of children.slice(1)) expect(() => process.kill(pid,0)).toThrow();
});

function writePeer(script: string) {
  fs.writeFileSync(script,`const fs = require("node:fs");
const log = process.argv[2];
const alive = pid => { try { process.kill(pid,0); return true; } catch { return false; } };
const prior = fs.existsSync(log) ? fs.readFileSync(log,"utf8").trim().split("\\n").map(s => Number(s.split(" ")[0])) : [];
fs.appendFileSync(log, process.pid+" "+prior.filter(alive).length+"\\n");
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const f=JSON.parse(line); fs.appendFileSync(log+"."+process.pid,f.method+"\\n"); if(f.id===undefined)return;
  const result=f.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{},serverInfo:{name:"fx",version:"1"}}:{tools:[]};
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:f.id,result})+"\\n");
});`);
}

it("starts a silent gateway and bounds remote and local probes on its HTTP endpoints", async () => {
  const root = fixture(), dir = join(root, "lenny", "mcp", "services");
  fs.mkdirSync(dir, { recursive: true });
  const log = join(root, "children"), script = join(root, "peer.cjs");
  writePeer(script);
  for (const id of ["local-a", "local-b", "local-c"]) fs.writeFileSync(join(dir, id + ".json"),
    JSON.stringify({ command: process.execPath, args: [script, log] }));

  let active = 0, peak = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      const frame = JSON.parse(Buffer.concat(chunks).toString());
      if (frame.id === undefined) { res.writeHead(202).end(); return; }
      const result = frame.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "test", version: "1" } }
        : { tools: [] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({jsonrpc: "2.0", id: frame.id, result}));
    } finally { active--; }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  try {
    const origin = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
    for (let i = 0; i < 6; i++) fs.writeFileSync(join(dir, "web-" + i + ".json"),
      JSON.stringify({ transport: "http", url: origin + "/" + i, enabled: i !== 5 }));
    const fetcher = vi.fn(fetch);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const gateway = await startGateway({ dataDir: root, stateDir: join(root, "state"), configHome: join(root, "config"),
      lennyHome: join(root, "lenny"), port: 0, mcpPort: 0, fetch: fetcher });
    try {
      await vi.advanceTimersByTimeAsync(60000);
      expect(fetcher).not.toHaveBeenCalled();
      expect(peak).toBe(0);
      expect(fs.existsSync(log)).toBe(false);
      vi.useRealTimers();
      const probe = async (port: number, body: unknown) => {
        const response = await fetch("http://127.0.0.1:" + port + "/api/mcp/probe-all",
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return response;
      };
      expect((await probe(gateway.port, { includeStdio: "true" })).status).toBe(400);
      const remote = GatewayMcpProbeAllResponse.parse(await (await probe(gateway.mcpPort, {})).json());
      expect(remote).toMatchObject({ checkedCount: 5, failedCount: 0, skippedCount: 4 });
      expect(remote.connections.filter(c => c.status === "connected")).toHaveLength(5);
      expect(peak).toBe(3);
      expect(fs.existsSync(log)).toBe(false);
      const all = GatewayMcpProbeAllResponse.parse(await (await probe(gateway.port, { includeStdio: true })).json());
      expect(all).toMatchObject({ checkedCount: 8, failedCount: 0, skippedCount: 1 });
      expect(all.connections.filter(c => c.transport === "stdio" && c.lastCheckedAt && c.status !== "connected")).toHaveLength(3);
      expect(peak).toBe(3);
      const children = fs.readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" ").map(Number));
      expect(children.map(([, alreadyAlive]) => alreadyAlive)).toEqual([0, 0, 0]);
      for (const [pid] of children) expect(() => process.kill(pid, 0)).toThrow();
    } finally { vi.useRealTimers(); await gateway.close(); }
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it("finishes an in-flight business call and saves its rotation when a concurrent probe times out", async () => {
  const root = fixture(), url = "https://peer.example/service", tokenEndpoint = "https://issuer.example/token";
  const vault = new McpVault(root);
  vault.update("web", {resource:url, refreshToken:"fixture-refresh",tokenEndpoint,clientId:"fixture-public"});
  vi.useFakeTimers();
  let release!: (r: Response) => void;
  const rotation = new Promise<Response>(resolve => { release = resolve; });
  const fetcher = vi.fn<typeof fetch>(async (address, init) => {
    if (String(address) === tokenEndpoint) return rotation;
    if (init?.signal?.aborted) throw Error("closed probe");
    const frame = JSON.parse(String(init?.body));
    if (frame.id === undefined) return new Response(null, {status:202});
    const result = frame.method === "initialize" ? {protocolVersion:"2025-03-26",capabilities:{}} : {business:"complete"};
    return Response.json({jsonrpc:"2.0",id:frame.id,result});
  });
  const hub = hubAt(root,fetcher);
  hub.upsertService({id:"web",url,transport:"http"});
  const cancel = vi.spyOn(hub["oauth"], "cancelRefresh");
  const business = hub.rpc({serviceId:"web",jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"example"}});
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const signal = fetcher.mock.calls[0][1]?.signal;
  const batch = hub.probeAllServices();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await batch).toMatchObject({failedCount:1, connections:[{id:"web",status:"error",lastError:"检测超时（10 秒）"}]});
  expect(signal?.aborted).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
  release(Response.json({access_token:"rotated-access",refresh_token:"rotated-refresh",expires_in:3600}));
  expect(await business).toMatchObject({result:{business:"complete"}});
  expect(vault.get("web")?.refreshToken).toBe("rotated-refresh");
  const before = fetcher.mock.calls.length;
  expect(await hub.probeAllServices()).toMatchObject({checkedCount:1,failedCount:0,connections:[{status:"connected"}]});
  expect(fetcher).toHaveBeenCalledTimes(before);
});

it("keeps a live session connected after reauthorization fails and reserves 30 seconds on idle access", async () => {
  const root = fixture();
  const vault = new McpVault(root);
  const now = 1800000000000;
  vi.spyOn(Date,"now").mockReturnValue(now);
  vault.update("soon",{accessToken:"soon-access", expiresAt:now+30000});
  vault.update("later",{accessToken:"later-access", expiresAt:now+30001});
  const fetcher = vi.fn<typeof fetch>(async (_addr,init) => {
    if (init?.method !== "POST") return new Response(null,{status:404});
    const frame = JSON.parse(String(init.body));
    if (frame.id === undefined) return new Response(null,{status:202});
    return Response.json({jsonrpc:"2.0",id:frame.id,result:frame.method === "initialize" ? {capabilities:{}} : {tools:[{name:"fixture"}]}});
  });
  const hub = hubAt(root,fetcher);
  for (const id of ["soon","later","active"]) hub.upsertService({id,url:"https://example.org/"+id,transport:"http"});
  const status = (id: string) => hub.connections().find(c => c.id === id)?.status;
  expect(status("soon")).toBe("needs_auth");
  expect(status("later")).toBe("authorized_idle");
  expect(await hub.probeService("active")).toMatchObject({status:"connected",toolCount:1});
  await expect(hub.startOAuth("active","http://127.0.0.1:9/callback")).rejects.toThrow();
  expect(hub.oauthStatus("active").authorizationFailed).toBe(true);
  expect(status("active")).toBe("connected");
  const before = fetcher.mock.calls.length;
  expect(await hub.probeAllServices()).toMatchObject({connections:expect.arrayContaining([
    expect.objectContaining({id:"active",status:"connected",toolCount:1})])});
  expect(fetcher.mock.calls.slice(before).some(([addr]) => String(addr).endsWith("/active"))).toBe(false);
});

it.each([
  // F-069: Only confirmed RFC 6749 400 invalid_grant revokes refreshToken; 401 unauthorized preserves it.
  [400,"invalid_client",false], [400,"invalid_grant",true], [401,"unauthorized",false], [503,"invalid_grant",false],
] as const)("keeps or clears the stored refresh token for %i %s",async(status,error,clear)=>{
  const {McpOAuthManager} = await import("../src/account-gateway/mcpOAuth");
  const vault = new McpVault(fixture());
  vault.update("fixture",{accessToken:"old",refreshToken:"test-refresh",tokenEndpoint:"https://issuer.example/token"});
  const oauth = new McpOAuthManager(vault, async()=>Response.json({error},{status}));
  try {
    expect(await oauth.getValidAccessToken("fixture","https://service.example/mcp",true)).toBeUndefined();
    expect(vault.get("fixture")?.refreshToken).toBe(clear ? undefined : "test-refresh");
  } finally { oauth.close(); }
});
