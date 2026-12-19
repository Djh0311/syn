import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { prepareSelector, finishSelector } from "../scripts/patch-account-strategy.mjs";
import { fullPreimage7a58 } from "./fixtures/v025/accountStrategyFixtures";
import {
  GatewayService,
  type GatewayOptions,
} from "../src/kernel/gateway/gatewayService";
import {
  annotateModelCatalog,
  annotateQuotas,
  normalizeVendorName,
} from "../src/infra/gateway/ssot";
import { groupEntryModelFamilies } from "../src/renderer/widgets/ChatCore/ModelPicker";
import {
  type AcpEntryDescriptor,
  type GatewayRoutingResponse,
  type QuotaWindow,
} from "../src/shared/protocol";

const machine = {
  machineId: "fixture",
  hostname: "fixture",
  displayName: "Fixture",
  osKind: "linux" as const,
};
function fixture(withStrategy = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-p0-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storageId = randomUUID();
  const gwDir = path.join(dir, "account-gateway");
  fs.mkdirSync(gwDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(gwDir, 0o700);
  fs.writeFileSync(path.join(gwDir, "storage-id.json"), JSON.stringify({ storageId }), { mode: 0o600 });
  if (withStrategy) {
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    const strategyScript = path.join(dir, "scripts", "account_strategy.py");
    fs.writeFileSync(strategyScript, fullPreimage7a58);
    const receipts = prepareSelector(strategyScript, path.join(dir, "selector-backups"));
    finishSelector(strategyScript, path.join(dir, "selector-backups"), receipts, false);
  }
  const options: GatewayOptions = {
    dataDir: dir,
    lennyDir: dir,
    magpieConfigDir: dir,
    machine,
    execFileImpl: async () => ({ stdout: "[]" }),
    claudeStatusProvider: () => ({ loggedIn: false }),
  };
  return { dir, options, storageId };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const engine = { strategy: "", accounts: [] };
const routing: GatewayRoutingResponse = {
  at: "now",
  machine,
  canChange: true,
  canArrangeAccounts: false,
  claudeNote: "独立",
  agy: engine,
  codex: engine,
  lenny: {
    routing: "",
    affinity: "",
    groups: 0,
    multi: 0,
    mixed: false,
    sources: [],
  },
  models: [],
  mcpConnections: [],
};
const connection = {
  id: "tools",
  name: "Tools",
  enabled: true,
  status: "connected",
  transport: "http",
  toolCount: 3,
};
it("defaults to the local backend and uses the own JSON endpoints including writable order", async () => {
  const { options, storageId } = fixture(true);
  vi.stubEnv("SYN_GATEWAY_BACKEND", undefined);
  expect(new GatewayService(options).backend.kind).toBe("own");
  vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
  const calls: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, port } = new URL(url);
    calls.push(init.method + " " + port + pathname);
    if (pathname === "/status")
      return Response.json({
        ok: true,
        port: 3460,
        mcpRunning: true,
        mcpPort: 3450,
        storageId,
        selectorMode: "own",
      });
    if (pathname === "/api/quotas")
      return Response.json({ at: "now", machine, sources: [] });
    if (pathname === "/api/models/enabled")
      return Response.json({
        models: [{ modelId: "lenny/m", name: "Qwen", efforts: ["high"] }],
      });
    if (pathname === "/api/mcp/connections") return Response.json([connection]);
    if (pathname.endsWith("/order"))
      expect(JSON.parse(String(init.body))).toEqual({
        engine: "agy",
        users: ["b", "a"],
      });
    return Response.json(routing);
  });
  vi.stubGlobal("fetch", fetch);
  const service = new GatewayService(options);
  expect(await service.ensureRunning()).toMatchObject({
    running: true,
    mcpRunning: true,
    port: 3460,
  });
  expect(await service.modelCatalog([])).toMatchObject([
    { vendor: "Qwen", familyId: "lenny/m", defaultEffort: "high" },
  ]);
  expect(await service.getQuotas()).toMatchObject({ machine, sources: [{id:"claude"}] });
  expect(await service.getRouting()).toMatchObject({
    canArrangeAccounts: false,
    mcpConnections: [connection],
  });
  expect(await service.modelCatalog([{modelId:"lenny:model/m",name:"ACP",efforts:["low","high"]}])).toMatchObject([{modelId:"lenny:model/m",efforts:["low","high"]}]);
  await service.setAccountOrder({ engine: "agy", users: ["b", "a"] });
  await service.setRoutingStrategy({ engine: "codex", routing: "order" });
  await service.updateModels({ sources: [] });
  await expect(
    service.updateModels({
      sources: [{ source: "claude", revision: "1", changes: [] }],
    }),
  ).rejects.toThrow("订阅来源无效");
  expect(calls).toEqual(
    expect.arrayContaining([
      "POST 3460/api/routing/order",
      "POST 3460/api/routing/strategy",
      "POST 3460/api/models",
      "GET 3450/api/mcp/connections",
    ]),
  );
  await service.dispose();
});
it("reads MCP from SYN_OWN_MCP_URL when online and reports unreachable own gateway cleanly", async () => {
  const { options } = fixture();
  vi.stubEnv("SYN_GATEWAY_BACKEND", "own");
  vi.stubEnv("SYN_OWN_GATEWAY_URL", undefined);
  vi.stubEnv("SYN_OWN_MCP_URL", "http://127.0.0.1:12345");
  let online = true;
  const fetch = vi.fn(async (url: string) => {
    if (online && url.startsWith("http://127.0.0.1:12345/"))
      return Response.json([connection]);
    throw Error("offline");
  });
  vi.stubGlobal("fetch", fetch);
  const service = new GatewayService(options);
  expect(await service.listMcpConnections()).toEqual([connection]);
  expect(
    fetch.mock.calls.every(([url]) => url.endsWith("/api/mcp/connections")),
  ).toBe(true);
  online = false;
  await expect(service.listMcpConnections()).rejects.toThrow("offline");
  expect((await service.probeStatus()).detail).toContain("自有账号网关");
  expect(service.getMcpHubUrl()).toBe("http://127.0.0.1:12345/mcp/hub");
});
it("does not replay an ambiguous POST write when own gateway is unreachable", async () => {
  const { options, storageId } = fixture();
  vi.stubEnv("SYN_OWN_GATEWAY_URL", "http://127.0.0.1:12346");
  vi.stubEnv("SYN_OWN_MCP_URL", undefined);
  let online = false;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (!online || init.method === "POST") throw Error("offline");
    if (url.endsWith("/status"))
      return Response.json({ ok: true, port: 12346, storageId, selectorMode: "own" });
    return Response.json(routing);
  });
  vi.stubGlobal("fetch", fetch);
  const service = new GatewayService({ ...options, backend: "own" });
  await expect(service.getRouting()).rejects.toThrow("offline");
  expect((await service.probeStatus()).detail).toContain("自有账号网关");
  expect(service.getMcpHubUrl()).toMatch(/\/mcp\/hub$/);
  online = true;
  await expect(
    service.setAccountOrder({ engine: "agy", user: "a" }),
  ).rejects.toThrow("offline");
  expect(
    fetch.mock.calls.filter(([, init]) => init.method === "POST"),
  ).toHaveLength(1);
});
it("normalizes plans and orders accounts using the filtered bottleneck", () => {
  const windows: QuotaWindow[] = [
    { id: "Droid Core", label: "Core", remainingPct: 0 },
    { id: "cloud", label: "Cloud", scope: "cloud", remainingPct: 1 },
    {
      id: "model",
      label: "模型",
      remainingPct: 67,
      resetsAt: "2020-01-01T00:00:00Z",
    },
  ];
  const plans = ["free", "g1-pro-tier", "team", "g1-ultra-tier"];
  const [source] = annotateQuotas([
    {
      id: "factory",
      name: "Factory",
      kind: "lenny",
      health: "ok",
      remainingPct: 67,
      pools: windows,
      accounts: plans.map((plan) => ({
        id: plan,
        label: plan,
        available: true,
        state: "ready",
        plan,
        windows,
      })),
      readAt: "2020-01-01T00:00:00Z",
    },
  ]);
  expect(source).toMatchObject({
    bottleneckPct: 67,
    stale: true,
    resetExpired: true,
    summaryWindows: [{ id: "model", leftPct: 67, resetExpired: true }],
  });
  expect(source.accounts.map((a) => a.planLabel)).toEqual([
    "AI Ultra",
    "AI Pro",
    "Team",
    "Free",
  ]);
  expect(source.accounts[0]).toMatchObject({
    planTier: "ultra",
    tierRank: 5,
    bottleneckPct: 67,
  });
});
it("supplies canonical vendor, family and effort while preserving ACP wire IDs", () => {
  expect(normalizeVendorName("Z.ai")).toBe("Zhipu");
  expect(normalizeVendorName("Alibaba")).toBe("Qwen");
  const models = annotateModelCatalog(
    ["low", "high"].map((level) => ({
      modelId: "gem-" + level,
      name: "Gemini (" + level + ")",
    })),
  );
  expect(models[1]).toMatchObject({
    vendor: "Google",
    familyId: "gem",
    familyName: "Gemini",
    efforts: ["high"],
    defaultEffort: "high",
  });
  const families = groupEntryModelFamilies({
    id: "agy",
    models,
  } as AcpEntryDescriptor);
  expect(families).toHaveLength(1);
  expect(families[0].variants.map((v) => v.modelId)).toEqual([
    "gem-low",
    "gem-high",
  ]);
});
it("reads routing via own gateway HTTP and reflects writes immediately", async () => {
  const { options } = fixture();
  const gwUrl = "http://127.0.0.1:15761";
  vi.stubEnv("SYN_OWN_GATEWAY_URL", gwUrl);
  vi.stubEnv("SYN_OWN_MCP_URL", gwUrl);
  let strategy = "pace";
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/routing/strategy" && init?.method === "POST") {
      strategy = JSON.parse(String(init.body)).routing;
    }
    return Response.json({
      ...routing,
      lenny: { ...routing.lenny, routing: strategy },
    });
  });
  vi.stubGlobal("fetch", fetchSpy);
  const service = new GatewayService({ ...options, backend: "own" });
  await Promise.all([service.getRouting(), service.getRouting()]);
  expect((await service.setRoutingStrategy({ engine: "lenny", routing: "order" })).lenny.routing).toBe("order");
  expect((await service.getRouting()).lenny.routing).toBe("order");
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/api/routing/strategy"))).toBe(true);
});
it("projects service manifests and merges sign-in alerts without exposing private settings", async () => {
  const { options } = fixture();
  const gwUrl = "http://127.0.0.1:15762";
  vi.stubEnv("SYN_OWN_GATEWAY_URL", gwUrl);
  vi.stubEnv("SYN_OWN_MCP_URL", gwUrl);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/models/enabled") return Response.json({ models: null });
    if (url.pathname === "/api/mcp/connections") {
      return Response.json({
        connections: [
          { id: "a", name: "Alpha", transport: "bridge", enabled: true, status: "needs_auth", env: { name: "PRIVATE_SENTINEL" }, bridge: { url: "PRIVATE_SENTINEL" } },
          { id: "b", name: "Beta", transport: "stdio", enabled: true, status: "unknown", env: { id: "PRIVATE_SENTINEL" } },
          { id: "missing", name: "missing", transport: "bridge", enabled: true, status: "needs_auth" },
        ],
      });
    }
    if (url.pathname === "/api/routing") return Response.json(routing);
    return new Response(null, { status: 404 });
  });
  const service = new GatewayService({ ...options, backend: "own" });
  const rows = await service.listMcpConnections();
  expect(rows).toMatchObject([
    { id: "a", status: "needs_auth", transport: "bridge" },
    { id: "b", status: "unknown", transport: "stdio" },
    { id: "missing", status: "needs_auth" },
  ]);
  expect(await service.modelCatalog([])).toBeNull();
  expect((await service.getRouting()).mcpConnections).toHaveLength(3);
  expect(JSON.stringify(rows)).not.toMatch(/PRIVATE_SENTINEL|"env"/);
});
it("uses structured fields, renders the registry and preserves the renderer controls", () => {
  const component = (rel: string) =>
    fs.readFileSync("src/renderer/" + rel + ".tsx", "utf8");
  const accountDirs = ["src/renderer/features/usage", "src/renderer/widgets/AccountCard"];
  const accountSubmodules = accountDirs
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) =>
      fs
        .readdirSync(dir)
        .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f))
        .map((f) => fs.readFileSync(path.join(dir, f), "utf8")),
    )
    .concat(
      ["src/renderer/store/accountDisplay.ts", "src/renderer/store/quotaDisplay.ts"]
        .filter((f) => fs.existsSync(f))
        .map((f) => fs.readFileSync(f, "utf8")),
    )
    .join("\n");
  const pickerHelperFile = "src/renderer/widgets/ChatCore/modelPickerHelpers.ts";
  const pickerHelper = fs.existsSync(pickerHelperFile) ? fs.readFileSync(pickerHelperFile, "utf8") : "";
  const picker = component("widgets/ChatCore/ModelPicker") + "\n" + pickerHelper,
    usage = component("features/usage/UsageView"),
    accounts = component("features/usage/AccountManagerPanel") + "\n" + accountSubmodules,
    mcp = component("features/capabilities/McpPanel"),
    panel = component("widgets/AccountCard/RoutingPanel");
  for (const field of ["familyId", "familyName", "vendor", "efforts"])
    expect(picker).toContain("model." + field);
  for (const field of [
    "bottleneckPct",
    "summaryWindows",
    "resetExpired",
    "planLabel",
  ])
    expect(usage + accounts).toContain(field);
  for (const field of [
    "routingLabels",
    "affinityLabels",
  ])
    expect(accounts).toContain(field);
  expect(mcp).toContain("needs_auth");
  expect(panel).not.toContain('data-testid="mcp-connections"');
  expect(picker + usage + accounts + panel).not.toMatch(
    /Magpie\s*插件|<select\b|<datalist\b|innerHTML/i,
  );
});

it("bounds own probes when the configured gateway accepts a request but never responds", async () => {
  const { options } = fixture();
  vi.stubEnv("SYN_OWN_GATEWAY_URL", "http://127.0.0.1:12346");
  vi.stubGlobal(
    "fetch",
    (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
          { once: true },
        );
      }),
  );
  const service = new GatewayService({ ...options, backend: "own" });
  const status = await service.probeStatus();
  expect(status).toMatchObject({
    running: false,
    port: 12346,
    detail: expect.stringContaining("自有账号网关"),
  });
}, 6500);
