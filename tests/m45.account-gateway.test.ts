import http from "node:http";
import fs from "node:fs";
import { fixture as kernelFixture } from "./kernelFixture";
import { GatewayService } from "../src/kernel/gateway/gatewayService";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  statSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it, onTestFinished, vi } from "vitest";
import { OwnGatewayBackend, readGatewayStorageId } from "../src/kernel/gateway/ownGatewayBackend";
import { LENNY_SOURCES } from "../src/infra/gateway/quotas";
import { LENNY_AFFINITIES, LENNY_STRATEGIES } from "../src/infra/gateway/ssot";
import { McpHub, StdioMcpGuard } from "../src/account-gateway/mcpHub";
import { PluginHost, type Plugin } from "../src/account-gateway/pluginHost";
import { Router } from "../src/account-gateway/router";
import { startGateway } from "../src/account-gateway/server";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import type { Row } from "../src/infra/gateway/storage";
import { prepareSelector, finishSelector } from "../scripts/patch-account-strategy.mjs";
import { fullPreimage7a58 } from "./fixtures/v025/accountStrategyFixtures";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "syn-m45-gateway-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  function file(name: string, value: unknown, raw = false) {
    const p = join(root, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, raw ? String(value) : JSON.stringify(value));
    return p;
  }
  const strategyScript = file("scripts/account_strategy.py", fullPreimage7a58, true);
  const receipts = prepareSelector(strategyScript, join(root, "selector-backups"));
  finishSelector(strategyScript, join(root, "selector-backups"), receipts, true);
  file("settings.json", { gatewayBackend: "own" });
  file("own/settings.json", { gatewayBackend: "own" });
  file("providers.json", {
    providers: [
      ...LENNY_SOURCES.map((id) => ({ id })),
      { id: "antigravity" },
      { id: "codex", accountOrder: ["a@example.invalid", "b@example.invalid"] },
    ],
  });
  file("unified-catalog.json", {
    models: [
      {
        id: "shared",
        name: "Shared",
        sources: LENNY_SOURCES.map((provider) => ({
          provider,
          id: provider + "-m",
        })),
      },
      ...LENNY_SOURCES.map((provider) => ({
        id: provider,
        name: provider,
        sources: [{ provider, id: provider + "-m" }],
      })),
    ],
  });
  file("state/agy-quotas.json", {
    "antigravity/demo": {
      at: new Date().toISOString(),
      quota: { user: "demo", plan: "g1-pro-tier", windows: [] },
    },
  });
  file("mcp/services/demo.json", {
    id: "demo",
    name: "Demo",
    description: "local fixture",
    transport: "stdio",
    env: { key: "FAKE_ENV_SENTINEL" },
  });
  return {
    root,
    file,
    opts: {
      configHome: root,
      lennyHome: root,
      stateDir: join(root, "own"),
      port: 0,
      mcpPort: 0,
    },
  };
}
const post = (url: string, data: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
async function daemon(
  opts: ReturnType<typeof fixture>["opts"],
  extra: string[] = [],
) {
  const child = spawn(
    process.execPath,
    [
      resolve("dist/main/account-gateway.cjs"),
      "--port",
      "0",
      "--mcp-port",
      "0",
      "--state-dir",
      opts.stateDir,
      "--config-home",
      opts.configHome,
      "--lenny-home",
      opts.lennyHome,
      ...extra,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const ended = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
  };
  onTestFinished(stop);
  const [line] = await Promise.race([
    once(lines, "line"),
    ended.then(() => {
      throw Error("Daemon exited before ready");
    }),
  ]);
  lines.close();
  const { port, mcpPort } = JSON.parse(line);
  const url = "http://127.0.0.1:" + port,
    mcp = "http://127.0.0.1:" + mcpPort;
  return { url, mcp, stop, b: new OwnGatewayBackend(url, mcp) };
}
it("unpacked daemon implements OwnGatewayBackend, persistence, revisions and sync rejection", async () => {
  const { opts } = fixture(),
    { b, url, mcp, stop } = await daemon(opts);
  expect(await b.probeStatus()).toMatchObject({
    running: true,
    mcpRunning: true,
  });
  expect(
    (
      await fetch(url + "/status", { headers: { accept: "text/plain" } })
    ).headers.get("content-type"),
  ).toContain("text/plain");
  expect(
    await (
      await fetch(url + "/status", {
        headers: { accept: "text/plain, application/json" },
      })
    ).json(),
  ).toMatchObject({ backend: "syn-account-gateway", mcpCount: 1 });
  // [旧预期：4 源静态目录返回 5 个 Lenny 模型 → 新预期：Batch 3 摘除 cursor/factory/devin 旧插件后仅剩 warp 承载的 2 个模型（shared + warp） → 依据：Delivery 4 + P1-9]
  expect(await b.getEnabledLennyModels()).toHaveLength(2);
  expect(
    (await b.getQuotas()).sources.find((s) => s.id === "agy")?.accounts[0]
      .planLabel,
  ).toBe("AI Pro");
  const initial = await b.getRouting();
  expect(initial.canArrangeAccounts).toBe(true);
  expect((await b.setAccountOrder({engine:"agy",user:"demo"})).agy.accounts[0].user).toBe("demo");
  const configFile = join(opts.configHome, "providers.json");
  for (const engine of ["agy", "codex"] as const) {
    const saved = await b.setRoutingStrategy({ engine, routing: "order" });
    const own = await b.getRouting();
    expect(own[engine].strategy).toBe("order");
    expect(saved.revision).toBe(own.revision);
    expect(saved[engine].strategy).toBe("order");
    expect(existsSync(configFile)).toBe(true);
  }
  await expect(b.setRoutingStrategy({engine:"lenny",routing:"order",revision:"stale"})).rejects.toMatchObject({status:409});
  const r = await b.setRoutingStrategy({
    engine: "lenny",
    routing: "free",
    affinity: "turn",
  });
  expect(r.lenny).toMatchObject({ routing: "free", affinity: "turn" });
  const changes = {
    sources: [
      {
        source: "warp",
        revision: r.lenny.sources.find((s) => s.id === "warp")!.revision,
        changes: [{ id: "warp", enabled: false }],
      },
    ],
  };
  await b.updateModels(changes);
  await expect(b.updateModels(changes)).rejects.toMatchObject({ status: 409 });
  expect(
    (await b.getEnabledLennyModels())?.some((m) => m.modelId === "lenny/warp"),
  ).toBe(false);
  expect(await b.listMcpConnections()).toMatchObject([
    { id: "demo", description: "local fixture" },
  ]);
  for (const base of [url, mcp]) {
    expect(
      await (await fetch(base + "/api/mcp/connections")).text(),
    ).not.toContain("FAKE_ENV");
    expect(
      await (await post(base + "/api/mcp/services/demo/reauth", {})).json(),
    ).toMatchObject({ action: "reauth_on_host" });
  }
  const bundle = await (await fetch(url + "/api/sync/export")).json();
  expect(JSON.stringify(bundle)).not.toContain("@");
  await b.setRoutingStrategy({ engine: "lenny", routing: "order" });
  expect((await post(url + "/api/sync/apply", bundle)).status).toBe(200);
  const revision = (await b.getRouting()).revision;
  for (const dirty of [
    "sk-ant-api03-1234567890abcdef1234567890abcdef1234567890",
    "ghp_1234567890abcdef1234567890abcdef1234",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
    "AKIA1234567890ABCDEF",
  ]) {
    expect(
      (
        await post(url + "/api/sync/apply", {
          ...bundle,
          disabledModels: { cursor: [dirty] },
        })
      ).status,
    ).toBe(400);
  }
  expect((await b.getRouting()).revision).toBe(revision);
  expect(statSync(join(opts.stateDir, "state.json")).mode & 0o777).toBe(0o600);
  await stop();
  const second = await daemon(opts);
  const restored = await second.b.getRouting();
  expect(restored.lenny.routing).toBe("free");
  expect(restored.codex.accounts.find((a) => a.first)?.user).toBe(
    "a@example.invalid",
  );
  expect(await second.b.getEnabledLennyModels()).toHaveLength(1);
});
const candidates = [
  { source: "a", model: "m", left: 30, hoursToReset: 10, latency: 50, cost: 2 },
  { source: "b", model: "m", left: 80, hoursToReset: 40, latency: 5, cost: 1 },
  { source: "c", model: "m", left: 50, hoursToReset: 1, latency: 30, cost: 0 },
  {
    source: "d",
    model: "m",
    left: 5,
    hoursToReset: 0.001,
    latency: 300,
    cost: 3,
  },
];
for (const strategy of LENNY_STRATEGIES)
  for (const affinity of LENNY_AFFINITIES) {
    it("rank " + (strategy || "smart") + " / " + (affinity || "auto"), () => {
      const router = new Router(),
        ctx = { session: "s", turn: "t" };
      const rank = (context = ctx) =>
        router.rank("m", candidates, strategy, affinity, context)[0].source;
      const expected = {
        "": "a",
        order: "a",
        drain: "a",
        rotate: "a",
        usage: "b",
        pace: "c",
        free: "c",
        fast: "b",
        cheap: "c",
      }[strategy];
      expect(rank()).toBe(expected);
      router.selected("m", "d", affinity, ctx, 300);
      const next = strategy === "drain" ? "d" : expected;
      expect(rank()).toBe(affinity === "off" ? next : "d");
      expect(rank({ ...ctx, turn: "t2" })).toBe(
        affinity === "session" || affinity === "" ? "d" : next,
      );
      expect(rank({ session: "s2", turn: "t2" })).toBe(next);
      expect(
        router.rank(
          "m",
          candidates.map((c) => ({
            ...c,
            left: c.source === "d" ? 0 : c.left,
          })),
          strategy,
          affinity,
          ctx,
        )[0].source,
      ).not.toBe("d");
    });
  }
it("smart threshold, rotate progression and pace penalty", () => {
  const r = new Router(),
    rank = (left: number) =>
      r.rank(
        "m",
        [{ ...candidates[0], left }, ...candidates.slice(1)],
        "",
        "off",
        {},
      )[0].source;
  expect(rank(19)).toBe("b");
  expect(rank(20)).toBe("a");
  r.selected("m", "a", "off", {}, 50);
  expect(r.rank("m", candidates, "rotate", "off", {})[0].source).toBe("b");
  expect(r.rank("m", candidates, "pace", "off", {}).at(-1)?.source).toBe("d");
});
const sse =
  [
    'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}',
    'data: {"choices":[{"delta":{"content":"hello"}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"fn","arguments":"{}"}}]}}]}',
    "data: [DONE]",
  ].join("\n\n") + "\n\n";
it("loads six independent OpenCode ESM modules, refreshes and preserves the wire stream", async () => {
  const f = fixture(),
    refreshed = new Map<string, Row>();
  for (const id of LENNY_SOURCES) {
    const dirs: Record<string, string> = {
      warp: "opencode-warp-oz",
      factory: "opencode-factory-pools",
      devin: "opencode-devin-guard",
    };
    f.file(
      "plugins/" +
        (dirs[id] ??
          "node_modules/@magpie-community/opencode-" + id + "-auth") +
        "/index.mjs",
      `
      async function SandboxPlugin(ctx,options) {
        return {async config(c){c.provider[${JSON.stringify(id)}]={api:"https://unused.invalid/v1"}},
          provider:{async models(){return {m:{}}}},
          "chat.headers"(input,out){out.headers["x-session"]=input.sessionID},
          auth:{refreshLead:60000,async refresh(auth){return {...auth,expires:Date.now()+120000,renewed:true}},
            async usage(get){return {ok:(await get()).renewed}},
            async loader(get){return {baseURL:"https://fixture.invalid/v2",headers:{"x-loader":"ok"},async fetch(url,init){
              if(url!=="https://fixture.invalid/v2/chat/completions"||init.headers.get("x-loader")!=="ok"||init.headers.get("x-session")!=="s"||!(await get()).renewed) throw Error();
              if(JSON.parse(init.body).stream)return new Response(${JSON.stringify(sse)},{headers:{"content-type":"text/event-stream"}});
              return Response.json({choices:[{message:{content:"ok"}}]})
            }}}
          }}
      }
      export default ${id === "devin" ? "{server:SandboxPlugin}" : "SandboxPlugin"};`,
      true,
    );
  }
  const dataDir = dirname(f.opts.stateDir);
  for (const provider of LENNY_SOURCES) {
    setAccountRenewalOwner(dataDir, { provider, accountId: provider + "-acc", owner: "syn-gateway" });
  }
  const auth = {
    getAuth: async (id: string) =>
      refreshed.get(id) ?? { accountId: id + "-acc", expires: Date.now() + 5000 },
    setAuth: async (id: string, a: Row) => {
      refreshed.set(id, a);
    },
  };
  const gw = await startGateway({ ...f.opts, dataDir, ...auth });
  onTestFinished(() => gw.close());
  const host = new PluginHost(f.root, auth);
  // [旧预期：全量 4 源均经旧插件网关推理 → 新预期：PluginHost 底座仍可加载任意 ESM 插件；网关推理仅走现役插件源 warp（cursor/factory/devin 已直切原生并摘除旧插件） → 依据：Delivery 4]
  const target = "http://127.0.0.1:" + gw.port + "/v1/chat/completions";
  expect(
    await (
      await post(target, {
        model: "warp",
        sessionId: "s",
        stream: true,
        messages: [{ content: "PRIVATE_INPUT" }],
      })
    ).text(),
  ).toBe(sse);
  expect(
    await (await post(target, { model: "warp", sessionId: "s" })).json(),
  ).toMatchObject({ choices: [{ message: { content: "ok" } }] });
  for (const id of LENNY_SOURCES) {
    expect(await host.models(id)).toEqual({ m: {} });
    expect(await host.usage(id)).toEqual({ ok: true });
  }
  expect(refreshed.size).toBe(LENNY_SOURCES.length);
  const log = join(f.opts.stateDir, "usage.jsonl");
  await vi.waitFor(() =>
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2),
  );
  expect(readFileSync(log, "utf8")).not.toContain("PRIVATE_INPUT");
  expect(
    existsSync(
      join(
        f.opts.stateDir,
        "routing",
        new Date().toISOString().slice(0, 10) + ".jsonl",
      ),
    ),
  ).toBe(true);
});
it("fails over before first byte only; a broken emitted stream never invokes another source", async () => {
  // [旧预期：4 源插件跨源故障切换 → 新预期：Batch 3 摘除三家旧插件后由 warp 多账号验证首字节前切换与首字节后零重试 → 依据：Delivery 4]
  const f = fixture(),
    calls: string[] = [];
  let cut = false;
  f.file("plugin-auth.json", {
    "warp#w1": { accountId: "w1", access: "tok-1", expires: Date.now() + 3600_000 },
    "warp#w2": { accountId: "w2", access: "tok-2", expires: Date.now() + 3600_000 },
    "warp#w3": { accountId: "w3", access: "tok-3", expires: Date.now() + 3600_000 },
    "warp#w4": { accountId: "w4", access: "tok-4", expires: Date.now() + 3600_000 },
  });
  const warpPlugin: Plugin = async () => ({
    provider: { async models() { return { shared: { displayId: "shared", modelId: "shared", name: "Shared" } }; } },
    auth: {
      loader: async (get) => ({
        async fetch() {
          const id = String((await get()).accountId ?? "");
          calls.push(id);
          if (!cut && id === "w1") return new Response(null, { status: 429 });
          if (!cut && id === "w2") throw Error("network");
          if (!cut && id === "w3") {
            return new Response(new ReadableStream({ start(c) { c.error(Error("before first byte")); } }));
          }
          if (!cut) return new Response(sse);
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode("first"));
                setTimeout(() => c.error(Error("late")), 40);
              },
            }),
          );
        },
      }),
    },
  });
  const gw = await startGateway({ ...f.opts, plugins: { warp: warpPlugin } });
  onTestFinished(() => gw.close());
  const target = "http://127.0.0.1:" + gw.port + "/v1/chat/completions";
  expect(
    await (await post(target, { model: "shared", stream: true })).text(),
  ).toBe(sse);
  expect(calls).toEqual(["w1", "w2", "w3", "w4"]);
  calls.length = 0;
  cut = true;
  const reader = (
    await post(target, { model: "shared", stream: true })
  ).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
  await expect(reader.read()).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
it("MCP replays initialization on early exit twice, never a delivered tools/call; deadlines retire children", async () => {
  const f = fixture(),
    log = join(f.root, "frames");
  const script = f.file(
    "peer.cjs",
    `
    const fs=require('fs'),log=process.argv[2];
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const f=JSON.parse(line);fs.appendFileSync(log,f.method+'\\n');
      if(f.method==='tools/call' || f.method==='initialize' && fs.readFileSync(log,'utf8').split('initialize').length<4)process.exit();
      if(f.id!==undefined && f.method!=='hang')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:f.id,result:{ok:true}})+'\\n');
    });`,
    true,
  );
  const g = new StdioMcpGuard(process.execPath, [script, log], 2000, 150);
  onTestFinished(() => g.close());
  const rpc = (method: string) => g.request({ jsonrpc: "2.0", id: 2, method });
  expect(await rpc("ping")).toMatchObject({ result: { ok: true } });
  await expect(rpc("tools/call")).rejects.toThrow();
  expect(readFileSync(log, "utf8").match(/^initialize$/gm)).toHaveLength(3);
  expect(readFileSync(log, "utf8").match(/^tools\/call$/gm)).toHaveLength(1);
  await expect(rpc("hang")).rejects.toThrow("deadline");
  expect(g.running).toBe(false);
  const silent = new StdioMcpGuard(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    60,
    1000,
  );
  onTestFinished(() => silent.close());
  await expect(
    silent.request({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  ).rejects.toThrow("deadline");
});
it("aggregates namespaced MCP tools across both ports and only calls the selected peer", async () => {
  const f = fixture();
  const script = f.file(
    "tool.cjs",
    `
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const f=JSON.parse(line);if(!('id' in f))return;
      const result=f.method==='tools/list'?{tools:[{name:'demo',inputSchema:{type:'object'}}]}:
        f.method==='tools/call'?{content:[{type:'text',text:process.argv[2]+'/'+f.params.name}]}:{};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:f.id,result})+'\\n');
    });`,
    true,
  );
  for (const id of ["one", "two"])
    f.file("mcp/services/" + id + ".json", {
      command: process.execPath,
      args: [script, id],
    });
  const gw = await startGateway(f.opts);
  onTestFinished(() => gw.close());
  const call = async (port: number, frame: Row) =>
    (
      await post("http://127.0.0.1:" + port + "/mcp", {
        jsonrpc: "2.0",
        id: "client",
        ...frame,
      })
    ).json();
  const list = await call(gw.mcpPort, { method: "tools/list" });
  expect(list.result.tools.map((t: Row) => t.name)).toEqual([
    "one__demo",
    "two__demo",
  ]);
  expect(
    (
      await call(gw.port, {
        method: "tools/call",
        params: { name: "two__demo", arguments: {} },
      })
    ).result.content[0].text,
  ).toBe("two/demo");
  expect(
    (
      await call(gw.port, {
        method: "tools/call",
        serviceId: "one",
        params: { name: "demo" },
      })
    ).result.content[0].text,
  ).toBe("one/demo");
});
it("sync CLI round-trips catalog metadata to a second daemon and its local owner refreshes in place", async () => {
  const src = fixture(),
    dest = fixture();
  rmSync(join(dest.root, "unified-catalog.json"));
  const adapter = dest.file(
    "owner.mjs",
    `
    import {writeFile} from "node:fs/promises";
    import {join} from "node:path";
    export async function refresh({configHome}){await writeFile(join(configHome,"refresh-ran"),"yes")}
    export async function getAuth(){return {owner:"sandbox"}}
  `,
    true,
  );
  dest.file(
    "plugins/opencode-warp-oz/index.mjs",
    `
    export default async()=>({auth:{async loader(get){
      if((await get()).owner!=="sandbox")throw Error();
      return {fetch:async()=>Response.json({ok:true})}
    }}})
  `,
    true,
  );
  const a = await daemon(src.opts),
    b = await daemon(dest.opts, [
      "--account-adapter",
      adapter,
      "--refresh-ms",
      "75",
    ]);
  async function cli(command: string, url: string, stdin?: string) {
    const child = spawn(
      process.execPath,
      [resolve("dist/main/syn.cjs"), "gateway", command, "--gateway-url", url],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const exit = once(child, "exit");
    child.stdin.end(stdin);
    let out = "";
    for await (const chunk of child.stdout) out += chunk;
    expect((await exit)[0]).toBe(0);
    return out;
  }
  const exported = await cli("sync-export", a.url);
  expect(JSON.parse(exported).catalogMeta.models).toHaveLength(5);
  expect(JSON.parse(await cli("sync-apply", b.url, exported))).toEqual({
    ok: true,
  });
  expect(await b.b.getEnabledLennyModels()).toHaveLength(2);
  expect(
    await (
      await post(b.url + "/v1/chat/completions", { model: "warp" })
    ).json(),
  ).toEqual({ ok: true });
  await vi.waitFor(() =>
    expect(existsSync(join(dest.root, "refresh-ran"))).toBe(true),
  );
});
it("keeps one state writer across different ports, and releases ownership on close", async () => {
  const f = fixture(),
    first = await startGateway(f.opts);
  onTestFinished(() => first.close());
  await expect(startGateway(f.opts)).rejects.toThrow();
  await first.close();
  const next = await startGateway(f.opts);
  await next.close();
});

it("resolves Pi groups, default aliases and exact offers on active Warp plugin", async () => {
  // [旧预期：cursor+warp 双插件 Pi 分组路由 → 新预期：Batch 3 摘除 cursor 旧插件后由 warp 验证 Pi 分组别名、显式档位与 401/422 容灾 → 依据：Delivery 4]
  const f = fixture();
  const high = "group/lenny-u-test--high", low = "group/lenny-u-test--low";
  f.file("unified-catalog.json", {
    models:[{id:"lenny:model/test", key:"test",name:"Test",default:"high",
      routes:{high:"custom:magpie/"+high,low:"custom:magpie/"+low},
      sources:[{provider:"warp",id:"first"},{provider:"warp",id:"second"},{provider:"warp",id:"other"}]}],
    groups:[{id:low.slice(6),strategy:"cheap",members:["warp/other"]},
      {id:high.slice(6),strategy:"order",affinity:"off",members:["warp/second:high","warp/other"]}],
  });
  let secondStatus = 200;
  const seen:Row[] = [];
  const plugin: Plugin = () => ({ auth:{loader:async()=>({fetch:async(_,init)=>{
    const body = JSON.parse(String(init?.body));
    seen.push(body);
    return new Response(body.model,{status:body.model === "second" ? secondStatus : 200});
  }})}});
  const daemon = await startGateway({...f.opts,plugins:{warp:plugin}});
  onTestFinished(()=>daemon.close());
  const url = "http://127.0.0.1:"+daemon.port;
  const modelsResp = await (await fetch(url+"/v1/models")).json();
  expect(modelsResp.data.map((m:Row)=>m.id)).toEqual(["lenny/test"]);
  expect(modelsResp.route_aliases).toContain(high);
  for (const model of [high,"custom:magpie/"+high,"lenny:model/test","lenny/test","test"]) {
    expect(await (await post(url+"/v1/chat/completions",{model,sessionId:"s",turnId:"t"})).text()).toBe("second");
    expect(seen.at(-1)).toEqual({model:"second"});
  }
  expect(await (await post(url+"/v1/chat/completions",{model:"test",reasoning_effort:"low"})).text()).toBe("other");
  await post(url+"/api/routing/strategy",{engine:"lenny",routing:""});
  secondStatus = 422;
  seen.length=0;
  expect(await (await post(url+"/v1/chat/completions",{model:high})).text()).toBe("other");
  expect(seen.map(m=>m.model)).toEqual(["second","other"]);
  await post(url+"/api/routing/lenny/uncooldown",{source:"warp"});
  expect((await fetch(url+"/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json","x-syn-no-failover":"1"},body:JSON.stringify({model:high})})).status).toBe(422);
});

it("bounds tools/list independently and describes HTTP/bridge transport", async () => {
  const f = fixture();
  for (const name of ["slow","healthy"]) f.file("mcp/services/"+name+".json",{
    command:process.execPath,args:["-e",`
      require("readline").createInterface({input:process.stdin}).on("line", line=>{
        const f=JSON.parse(line);
        if (f.id===undefined || (f.method==="tools/list" && process.argv[1]==="slow")) return;
        console.log(JSON.stringify({jsonrpc:"2.0",id:f.id,result:{tools:[{name:"ok"}]}}));
      })`,name]
  });
  for (const transport of ["http","bridge"]) f.file("mcp/services/"+transport+".json",{transport});
  const hub = new McpHub(f.root,10000,10000,150);
  onTestFinished(()=>hub.close());
  for (const serviceId of ["slow","healthy"]) await hub.rpc({jsonrpc:"2.0",id:1,method:"initialize",serviceId});
  expect(await hub.rpc({jsonrpc:"2.0",id:2,method:"tools/list"})).toMatchObject({result:{tools:[{name:"healthy__ok"}]}});
  expect(hub.connections().find(c=>c.id==="slow")?.detail).toContain("超时");
  for (const serviceId of ["http","bridge"]) {
    expect(hub.connections().find(c=>c.id===serviceId)?.detail).toContain("原桥接");
    await expect(hub.rpc({jsonrpc:"2.0",id:3,method:"tools/call",serviceId})).rejects.toMatchObject({status:501});
  }
});

it("samples unmeasured fast sources and refuses rotating refresh without persistence", async () => {
  const r = new Router();
  r.selected("m","a","off",{},12);
  expect(r.rank("m",[{source:"a",model:"a"},{source:"b",model:"b"}],"fast","off",{})[0].source).toBe("b");
  const refresh = vi.fn(async()=>({}));
  const host = new PluginHost(fixture().root,{
    plugins:{cursor:()=>({auth:{rotating:true,refresh}})},
    getAuth:async()=>({expires:0}),
  });
  await expect(host.models("cursor")).rejects.toThrow("setAuth");
  expect(refresh).not.toHaveBeenCalled();
});

it("streams past the first-chunk deadline and validates forwarded loopback authorities", async () => {
  const f = fixture();
  const gw = await startGateway({...f.opts,firstChunkMs:60,streamIdleMs:1000,
    plugins:{warp:()=>({auth:{loader:async()=>({fetch:async()=>new Response(new ReadableStream({
      start(c){c.enqueue(new Uint8Array([65]));setTimeout(()=>{c.enqueue(new Uint8Array([66]));c.close()},140);}
    }))})}})}
  });
  onTestFinished(()=>gw.close());
  const url="http://127.0.0.1:"+gw.port;
  expect(await (await post(url+"/v1/chat/completions",{model:"warp"})).text()).toBe("AB");
  // node:http sends the supplied Host verbatim, including the forwarding port.
  const status=(host:string,origin:string)=>new Promise(resolve=>{
    http.get(url+"/status",{headers:{host,origin}},r=>{r.resume();resolve(r.statusCode)}).on("error",e=>resolve(e));
  });
  for(const host of ["localhost:12345","127.0.0.1:12345","[::1]:12345"])
    expect(await status(host,"http://"+host)).toBe(200);
  expect(await status("outside.example:12345","http://outside.example:12345")).toBe(403);
  expect(await status("localhost:12345","http://outside.example")).toBe(403);
});

it("keeps the gateway module healthy after an OwnGateway write returns 502", async () => {
  vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { opts, root } = fixture();
  opts.stateDir = join(root, "account-gateway");
  const { b } = await daemon(opts);
  const config = { dataDir: root, lennyDir: opts.lennyHome, magpieConfigDir: opts.configHome, machine: (await b.getRouting()).machine };
  let failNext = true;
  const mockStorageId = readGatewayStorageId(root) ?? crypto.randomUUID();
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, port: 1, storageId: mockStorageId }));
      return;
    }
    if (req.url === "/api/routing/strategy" && req.method === "POST" && failNext) {
      failNext = false;
      res.writeHead(502, { "content-type": "application/json" }).end(
        JSON.stringify({ error: "gateway write failed\nprivate detail" }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        at: new Date().toISOString(),
        machine: config.machine,
        canChange: true,
        canArrangeAccounts: true,
        claudeNote: "独立",
        agy: { strategy: "order", accounts: [] },
        codex: { strategy: "", accounts: [] },
        lenny: { routing: "", affinity: "", groups: 0, multi: 0, mixed: false, sources: [] },
        models: [],
        mcpConnections: [],
      }),
    );
  });
  mockServer.listen(0, "127.0.0.1");
  await once(mockServer, "listening");
  onTestFinished(() => new Promise<void>((r) => mockServer.close(() => r())));
  const addr = mockServer.address() as import("node:net").AddressInfo;
  const mockUrl = `http://127.0.0.1:${addr.port}`;
  const backend = new OwnGatewayBackend(mockUrl, mockUrl, false, root);
  const token = crypto.randomUUID(), headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const f = await kernelFixture({ authToken: token, gatewayService: new GatewayService({ ...config, backend }) });
  const url = f.url + "/api/gateway/routing";
  const result = await fetch(url + "/strategy", { method: "POST", headers, body: JSON.stringify({ engine: "agy", routing: "order" }) });
  expect(result.status).toBe(502);
  const bodyText = await result.text();
  expect(bodyText).toContain("gateway write failed");
  expect(bodyText).not.toContain("private detail");
  expect(f.kernel.moduleHost.listModuleStates().find((m) => m.id === "gateway")).toMatchObject({ status: "healthy", faultCount: 0 });
  expect((await fetch(url, { headers })).status).toBe(200);
});

it("returns the confirmed native strategy with the own gateway revision", async () => {
  const { opts } = fixture(), { b } = await daemon(opts);
  const res = await b.setRoutingStrategy({ engine: "agy", routing: "order" });
  expect(res).toMatchObject({ revision: expect.any(String), agy: { strategy: "order" } });
});

it("allows routing edits if either the state directory or providers file is writable", () => {
  const {opts} = fixture();
  const file = join(opts.configHome,"providers.json");
  rmSync(file);
  const engine = new AccountsEngine(opts);
  expect(engine.explain().routing.canChange).toBe(true);
  const access = fs.accessSync;
  const spy = vi.spyOn(fs,"accessSync").mockImplementation((target, mode) => {
    if (mode===fs.constants.W_OK && (target===opts.stateDir || target===file)) throw Error("read only");
    return access(target,mode);
  });
  try { engine.invalidate(); expect(engine.explain().routing.canChange).toBe(false); }
  finally { spy.mockRestore(); }
});

it("stores strategy only in own mode and derives native preference from order without advancing state revision",async()=>{
  const {opts,file} = fixture();
  const engine = new AccountsEngine(opts);
  const {readSelector} = await import("../src/infra/gateway/selector");
  const {bothMarkers, overridesV1} = await import("./fixtures/v025/accountStrategyFixtures");
  const state = join(opts.stateDir,"state.json");
  const revision = () => existsSync(state) ? JSON.parse(readFileSync(state,"utf8")).revision : undefined;
  const before = revision();
  vi.stubEnv("SYN_GATEWAY_BACKEND","own");
  try {
    file("scripts/account_strategy.py",overridesV1,true);
    vi.stubEnv("SYN_GATEWAY_BACKEND","hybrid");
    expect(()=>engine.write("/api/routing/strategy",{engine:"codex",routing:"order"})).toThrow(/补丁/);
    vi.stubEnv("SYN_GATEWAY_BACKEND","own");
    file("scripts/account_strategy.py","# Syn selector overrides v1\n# Syn selector strategy v1\n",true);
    // F-042: own mode ignores legacy Lenny account_strategy.py drift/unpatched state.
    engine.write("/api/routing/strategy",{engine:"codex",routing:"usage"});
    file("scripts/account_strategy.py",bothMarkers,true);
    engine.write("/api/routing/strategy",{engine:"codex",routing:"order"});
    expect(readSelector(opts.stateDir).strategy).toEqual({codex:"order"});
    engine.write("/api/routing/order",{engine:"codex",users:["b@example.invalid","a@example.invalid"]});
    expect(engine.listAccounts("codex").find(a=>a.preferred)?.accountId).toBe("b@example.invalid");
    expect(revision()).toBe(before);
    vi.stubEnv("SYN_GATEWAY_BACKEND","hybrid");
    expect(()=>engine.write("/api/routing/strategy",{engine:"codex",routing:"rotate"})).toThrow(/Hybrid/);
    expect(readSelector(opts.stateDir).strategy).toEqual({codex:"order"});
  } finally { vi.unstubAllEnvs(); }
});
