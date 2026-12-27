import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GatewayService,
  AGY_CODEX_STRATEGIES,
  LENNY_AFFINITIES,
  LENNY_STRATEGIES,
} from "../src/kernel/gateway/gatewayService";
import type { GatewayOptions } from "../src/kernel/gateway/gatewayService";
import { startGateway } from "../src/account-gateway/server";
import { prepareSelector, finishSelector } from "../scripts/patch-account-strategy.mjs";
import { fullPreimage7a58 } from "./fixtures/v025/accountStrategyFixtures";

const machine = { machineId: "test", displayName: "Test", osKind: "linux" as const, hostname: "test" };
let dir: string, service: GatewayService, opts: GatewayOptions, closeGw: (() => Promise<void>) | undefined;
const calls: string[][] = [];
function write(file: string, data: unknown) {
  const path = join(dir, file);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(data));
}
const providers = () => JSON.parse(fs.readFileSync(join(dir, "providers.json"), "utf8"));
const rows = [
  {
    agent: "antigravity",
    user: "one@host",
    windows: [
      { name: "5 hours", pool: "Gemini", used: 30 },
      { name: "7 days", pool: "Claude & GPT", used: 100 },
    ],
  },
  ...["A@host", "B@host", "C@host"].map((user) => ({
    agent: "codex",
    user,
    windows: [{ name: "5 hours", used: 20, resetsAt: "2030-01-01T00:00:00Z" }],
  })),
];
beforeEach(async () => {
  dir = fs.mkdtempSync(join(tmpdir(), "syn-gateway-"));
  calls.length = 0;
  fs.mkdirSync(join(dir,"scripts"));
  const strategyScript = join(dir,"scripts/account_strategy.py");
  fs.writeFileSync(strategyScript, fullPreimage7a58);
  const receipts = prepareSelector(strategyScript, join(dir, "selector-backups"));
  finishSelector(strategyScript, join(dir, "selector-backups"), receipts, true);
  write("settings.json", { gatewayBackend: "own" });
  write("logins.json", [
    { agent: "antigravity", user: "one@host", on: true },
    ...["A@host", "B@host", "C@host"].map((user) => ({ agent: "codex", user, on: true })),
    { agent: "cursor", user: "cursor@host", on: true },
    { agent: "warp", user: "warp@host", on: true },
  ]);
  write("providers.json", {
    providers: [
      { id: "antigravity" },
      { id: "codex", accountOrder: ["B@host", "C@host", "A@host"] },
      { id: "cursor" },
      { id: "warp" },
    ],
    groups: [
      { id: "g", family: "lenny", members: ["a", "b"] },
      { id: "single", family: "lenny", members: ["a"] },
    ],
  });
  write("unified-catalog.json", {
    models: [
      {
        id: "m",
        name: "Model",
        sources: [
          { provider: "warp", id: "m1" },
          { provider: "warp", id: "m2" },
        ],
      },
    ],
  });
  write("usage.jsonl", { provider: "warp", model: "m2", t: new Date().toISOString() });
  write("official-codex/routes-log.jsonl", { event: "start", account: "1", at: new Date().toISOString() });
  write("library.json", {
    mcp: [
      {
        name: "one",
        agents: ["codex"],
        headers: { private: "sensitive-control" },
        env: { private: "sensitive-control" },
      },
      { name: "two", off: true },
      { name: "three", transport: "http", local: true },
    ],
  });
  write("signin-alerts.json", ["one"]);
  write("quotas.json", {
    "antigravity/one@host": {
      at: new Date().toISOString(),
      quota: { windows: [{ name: "5 hours", pool: "Gemini", used: 30 }, { name: "7 days", pool: "Claude & GPT", used: 100 }] },
    },
    ...Object.fromEntries(["A@host", "B@host", "C@host"].map((u) => [
      `codex/${u}`,
      { at: new Date().toISOString(), quota: { windows: [{ name: "5 hours", used: 20, resetsAt: "2030-01-01T00:00:00Z" }] } },
    ])),
  });
  const gw = await startGateway({
    dataDir: dir,
    stateDir: join(dir, "account-gateway"),
    configHome: dir,
    lennyHome: dir,
    accountStrategyPath: strategyScript,
    refreshMs: 0,
    port: 0,
    mcpPort: 0,
    onLog() {},
  });
  closeGw = () => gw.close();
  vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw.port}`);
  vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw.mcpPort}`);
  opts = {
    backend: "own",
    dataDir: dir,
    magpieConfigDir: dir,
    lennyDir: dir,
    machine,
    claudeStatusProvider: () => ({ loggedIn: false }),
  };
  service = new GatewayService(opts);
});
afterEach(async () => {
  await closeGw?.();
  closeGw = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
it("isolates Claude and preserves unknown AGY pools", async () => {
  const { sources } = await service.getQuotas();
  expect(sources.find((s) => s.id === "agy")?.pools.map((w) => w.remainingPct)).toEqual([70, null, null, 0]);
  expect(sources.find((s) => s.id === "codex")?.pools[0]).toMatchObject({
    remainingPct: 80,
    resetsAt: "2030-01-01T00:00:00Z",
  });
  expect(sources.at(-1)).toMatchObject({
    isolated: true,
    health: "paused",
    remainingPct: null,
    note: "Claude 官方订阅已停用（未登录），不参与网关轮换",
  });
  opts.claudeStatusProvider = () => ({ loggedIn: true, subscriptionType: "Team" });
  write("gateway/claude-rate-limit.json", {
    unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1900000000 } },
  });
  expect((await service.getQuotas()).sources.at(-1)).toMatchObject({
    note: "Team",
    health: "ok",
    remainingPct: 75,
    pools: [{ resetsAt: new Date(1900000000000).toISOString() }],
  });
});
it("falls back to quota cache and reports plugin attention status", async () => {
  write("quotas.json", {
    "codex/B@host": { at: new Date().toISOString(), quota: { windows: [{ name: "5 hours", used: 9 }] } },
  });
  write("logins.json", [
    { agent: "antigravity", user: "one@host", on: true },
    ...["A@host", "B@host", "C@host"].map((user) => ({ agent: "codex", user, on: true })),
    { agent: "cursor", user: "cursor@host", lapsed: true, on: true },
  ]);
  write("plugin-providers.json", [{ id: "cursor", accounts: [{ accountId: "cursor1", lapsed: true }] }]);
  const q = await service.getQuotas();
  expect(q.sources.find((s) => s.id === "codex")?.remainingPct).toBe(91);
  expect(q.sources.find((s) => s.id === "cursor")?.health).toBe("attention");
});
it("reports strategies, picker statistics, model calls and projected MCP fields", async () => {
  expect(AGY_CODEX_STRATEGIES).toHaveLength(6);
  expect(LENNY_STRATEGIES).toHaveLength(9);
  expect(LENNY_AFFINITIES).toHaveLength(4);
  const r = await service.getRouting();
  expect(r.codex.accounts[0]).toMatchObject({
    name: "B",
    first: true,
    pos: 0,
    state: "ready",
    left: 80,
  });
  expect(r.codex.nextSummary).toContain("B");
  expect(r.agy.accounts[0].left).toBe(70);
  expect(r.lenny).toMatchObject({ groups: 2, multi: 1, mixed: false });
  expect(r.models[0].offers[0]).toMatchObject({ enabled: true });
  expect(r.mcpConnections).toBeInstanceOf(Array);
  expect(JSON.stringify(r)).not.toMatch(/sensitive-control|headers|"env"/);
});
it("validates strategies and persists routing updates through own gateway", async () => {
  await expect(service.setRoutingStrategy({ engine: "agy", routing: "free" })).rejects.toThrow();
  const afterAgy = await service.setRoutingStrategy({ engine: "agy", routing: "pace" });
  expect(afterAgy.agy.strategy).toBe("pace");
  const afterLenny = await service.setRoutingStrategy({ engine: "lenny", routing: "free", affinity: "turn" });
  expect(afterLenny.lenny).toMatchObject({ routing: "free", affinity: "turn" });
  const rev = afterLenny.revision;
  await service.setRoutingStrategy({ engine: "codex", routing: "pace", revision: rev });
  await expect(service.setRoutingStrategy({ engine: "codex", routing: "order", revision: rev })).rejects.toMatchObject({
    status: 409,
  });
});
it("arranges first and partial order using known account spelling", async () => {
  const r1 = await service.setAccountOrder({ engine: "codex", user: "a@host" });
  expect(r1.codex.accounts.map((a) => a.user)).toEqual(["A@host", "B@host", "C@host"]);
  const r2 = await service.setAccountOrder({ engine: "codex", users: ["c@host", "b@host"] });
  expect(r2.codex.accounts.map((a) => a.user)).toEqual(["C@host", "B@host", "A@host"]);
  await expect(service.setAccountOrder({ engine: "codex", users: ["c@host", "C@host"] })).rejects.toThrow();
});
it("serializes concurrent edits, checks revisions and confirms the selected offers", async () => {
  const summary = (await service.getRouting()).lenny.sources.find((s) => s.id === "warp")!;
  const input = {
    sources: [{ source: "warp", revision: summary.revision, changes: [{ id: "m", enabled: false }] }],
  };
  const [first, second] = await Promise.allSettled([service.updateModels(input), service.updateModels(input)]);
  expect(first.status).toBe("fulfilled");
  expect(second).toMatchObject({ status: "rejected", reason: { status: 409 } });
  const r = await service.getRouting();
  expect(r.models[0].offers[0].enabled).toBe(false);
  input.sources[0].revision = r.lenny.sources.find((s) => s.id === "warp")!.revision;
  input.sources[0].changes[0].enabled = true;
  await service.updateModels(input);
  expect((await service.getRouting()).models[0].offers[0].enabled).toBe(true);
});
it("persists local ordering without opening control files", async () => {
  const open = vi.spyOn(fs,"readFileSync");
  expect((await service.getRouting()).canArrangeAccounts).toBe(true);
  expect((await service.setAccountOrder({engine:"codex",user:"C@host"})).codex.accounts[0].user).toBe("C@host");
  expect(open.mock.calls.every(([p])=>!String(p).includes("web" + "-page.json") && !String(p).endsWith("library.json"))).toBe(true);
});
it("rejects stale revisions cleanly on repeated strategy updates", async () => {
  const first = await service.setRoutingStrategy({ engine: "agy", routing: "pace" });
  const second = await service.setRoutingStrategy({ engine: "agy", routing: "rotate", revision: first.revision });
  expect(second.agy.strategy).toBe("rotate");
  await expect(service.setRoutingStrategy({ engine: "agy", routing: "order", revision: first.revision })).rejects.toMatchObject({
    status: 409,
  });
});
it("updates model visibility across disable and re-enable edits", async () => {
  const r0 = await service.getRouting();
  const rev0 = r0.lenny.sources.find((s) => s.id === "warp")!.revision;
  const r1 = await service.updateModels({
    sources: [{ source: "warp", revision: rev0, changes: [{ id: "m", enabled: false }] }],
  });
  expect(r1.models[0].offers[0].enabled).toBe(false);
  const rev1 = r1.lenny.sources.find((s) => s.id === "warp")!.revision;
  const r2 = await service.updateModels({
    sources: [{ source: "warp", revision: rev1, changes: [{ id: "m", enabled: true }] }],
  });
  expect(r2.models[0].offers[0].enabled).toBe(true);
});

it("merges quota stores by reading time and flags stale snapshots", async () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
  const at = ago(181), recent = ago(4), reset = "2030-01-01T00:00:00Z";
  const record = (at: string, used: number) => ({ at, quota: { windows: [{ pool: "Gemini", name: "5 hours", used, resetsAt: reset }] } });
  write("quotas.json", {
    "antigravity/one@host": record(ago(240), 88),
    "cursor/cursor@host": record(recent, 42),
    "codex/C@host": { at: recent, quota: { windows: [{ name: "7 days", used: 10, resetsAt: reset }] } },
  });
  write("plugins/lenny-subscriptions/state/agy-quotas.json", { "antigravity/one@host": record(at, 11) });
  const { sources } = await service.getQuotas();
  expect(sources[0]).toMatchObject({ remainingPct: 89, readAt: at, stale: true, accounts: [{readAt: at, stale: true}] });
  expect(sources[0].pools[0]).toMatchObject({ resetsAt: reset, label: "Gemini · 5 小时" });
  expect(sources.find(s => s.id === "cursor")).toMatchObject({ remainingPct: 58, stale: false });
  const {agy,codex} = await service.getRouting();
  expect(agy.accounts[0]).toMatchObject({ stale: true });
  expect(codex.accounts.find((a) => a.user === "C@host")?.pools?.[0]).toMatchObject({ remainingPct: 90, resetsAt: reset });
});

it("computes enabled Lenny sources via own gateway catalog", async () => {
  write("providers.json", {providers:[{id:"warp",models:["m1"]},{id:"factory",noModels:true}]});
  expect(await service.getEnabledLennyModels()).toEqual([
    expect.objectContaining({modelId:"lenny/m",name:"Model",vendor:"其他"}),
  ]);
  const d2 = fs.mkdtempSync(join(tmpdir(), "syn-gw-cat-"));
  try {
    fs.mkdirSync(join(d2, "plugins/lenny-subscriptions"), { recursive: true });
    fs.writeFileSync(join(d2, "providers.json"), JSON.stringify({
      providers: [{ id: "warp", models: ["m1"] }, { id: "factory", noModels: true }],
      groups: [{ id: "group", family: "lenny", members: ["warp/m1"] }],
    }));
    fs.writeFileSync(join(d2, "plugins/lenny-subscriptions/catalog.json"), JSON.stringify({
      models: [{ id: "m", key: "m-pi", name: "Model", routes: { pi: "group" }, sources: [{ provider: "warp", id: "m1" }, { provider: "factory", id: "f" }] }],
    }));
    const gw2 = await startGateway({ dataDir: d2, stateDir: join(d2, "gw"), configHome: d2, lennyHome: d2, refreshMs: 0, port: 0, mcpPort: 0, onLog() {} });
    try {
      vi.stubEnv("SYN_OWN_GATEWAY_URL", `http://127.0.0.1:${gw2.port}`);
      vi.stubEnv("SYN_OWN_MCP_URL", `http://127.0.0.1:${gw2.mcpPort}`);
      const svc2 = new GatewayService({ backend: "own", dataDir: d2, magpieConfigDir: d2, lennyDir: d2, machine, claudeStatusProvider: () => ({ loggedIn: false }) });
      expect(await svc2.getEnabledLennyModels()).toEqual([
        expect.objectContaining({ modelId: "lenny/m-pi", name: "Model", vendor: "其他" }),
      ]);
      const rev = (await svc2.getRouting()).lenny.sources.find((s) => s.id === "warp")!.revision;
      await svc2.updateModels({ sources: [{ source: "warp", revision: rev, changes: [{ id: "m", enabled: false }] }] });
      expect(await svc2.getEnabledLennyModels()).toEqual([]);
    } finally {
      await gw2.close();
    }
  } finally {
    fs.rmSync(d2, { recursive: true, force: true });
  }
});
