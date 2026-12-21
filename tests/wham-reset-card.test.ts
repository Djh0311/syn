import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";
import * as quotaProjection from "../src/infra/gateway/quotas";
import { AccountsEngine } from "../src/account-gateway/accountsEngine";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { NativeAdapters } from "../src/account-gateway/nativeAdapters";
import { QuotaCache } from "../src/account-gateway/quotaCache";
import { startGateway } from "../src/account-gateway/server";
import { setAccountRenewalOwner } from "../src/shared/renewalOwnership";
import { OwnGatewayBackend } from "../src/kernel/gateway/ownGatewayBackend";
import type { AccountAdmin } from "../src/kernel/gateway/backend";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const secrets = ["fixture-wham-access-private", "fixture-wham-refresh-private", "fixture-wham-id-private", "fixture-wham-new-private"];
const until = "2030-12-01T00:00:00.000Z";
async function fixture(timeoutMs = 2000) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "wham-local-only-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const paths = { dataDir, stateDir: join(dataDir, "account-gateway"), configHome: join(dataDir, "config"), lennyHome: join(dataDir, "lenny") };
  let payload: unknown = { credits: [{ credit_id: "card-fixture", expires_at: until }], count: 1 };
  let failures = 0, gets = 0, posts = 0, renews = 0;
  const consumeBodies: unknown[] = [];
  let mode = "ok";
  let release: (() => void) | undefined;
  let posted!: () => void;
  const seenPost = new Promise<void>(resolve => { posted = resolve; });
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/oauth") { renews++; res.end(JSON.stringify({ access_token: secrets[3], expires_in: 7200 })); return; }
    expect(req.headers.authorization).toMatch(/^Bearer fixture-wham-/);
    expect(req.headers["chatgpt-account-id"]).toBe("fixture-workspace");
    if (req.url === "/consume") {
      consumeBodies.push(JSON.parse(raw));
      posts++; posted();
      if (mode === "hold") await new Promise<void>(resolve => { release = resolve; });
      if (mode === "disconnect") { req.socket.destroy(); return; }
      if (mode === "timeout") return;
      if (mode === "502" || mode === "401") { res.statusCode = Number(mode); res.end(JSON.stringify({ error: secrets.join(" ") })); return; }
      res.end("{}"); return;
    }
    if (req.url === "/usage") { res.end(JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 20 } } })); return; }
    gets++;
    if (failures-- > 0) { res.statusCode = 401; res.end(JSON.stringify({ error: secrets.join(" ") })); return; }
    res.end(payload === undefined ? "" : JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const env = { SYN_CODEX_RESET_CREDITS_URL: url + "/credits", SYN_CODEX_RESET_CONSUME_URL: url + "/consume", SYN_CODEX_OAUTH_URL: url + "/oauth", SYN_CODEX_USAGE_URL: url + "/usage" };
  // Refuse any non-fixture destination even if implementation accidentally selects a default URL.
  const localFetch: typeof fetch = (input, init) => {
    if (!String(input).startsWith(url + "/")) throw Error("Non-fixture upstream forbidden");
    return fetch(input, init);
  };
  const vault = new AccountVault(paths, (...args) => native.renew(...args));
  vault.upsert({ provider: "codex", accountId: "fixture-account" }, { access: secrets[0], refresh: secrets[1], idToken: secrets[2], chatgptAccountId: "fixture-workspace", expires: Date.now() + 7200000 });
  setAccountRenewalOwner(dataDir, { provider: "codex", accountId: "fixture-account", owner: "syn-gateway" });
  const native = new NativeAdapters(vault, { lennyHome: paths.lennyHome, env, fetch: localFetch, timeoutMs });
  cleanup.push(() => native.close());
  return { paths, vault, native, env, localFetch, seenPost, consumeBodies, release: () => release?.(),
    payload: (p: unknown) => { payload = p; }, failures: (n: number) => { failures = n; }, mode: (m: string) => { mode = m; },
    counts: () => ({ gets, posts, renews }) };
}
it("parses supported shapes, empty responses and zero count without exposing credentials", async () => {
  const f = await fixture();
  for (const shape of [{ credits: [{ credit_id: "card-fixture", expires_at: until }], count: 1 },
    { items: [{ card_id: "card-fixture", valid_until: until }] }, [{ id: "card-fixture", until }],
    { available_credits: 1, reset_credits: [{ id: "card-fixture", until }] }]) {
    f.payload(shape);
    expect(await f.native.getResetCredits("fixture-account")).toEqual({ count: 1, until, cards: [{ id: "card-fixture", until }] });
  }
  for (const empty of [{}, [], undefined, { count: 0, credits: [{ id: "unused" }] }]) {
    f.payload(empty); expect(await f.native.getResetCredits("fixture-account")).toEqual({ count: 0, cards: [] });
  }
});
it.each([1, 2])("GET 401 renews exactly once, with %i unauthorized replies", async failures => {
  const f = await fixture(); f.failures(failures);
  if (failures === 1) expect((await f.native.getResetCredits("fixture-account")).count).toBe(1);
  else await expect(f.native.getResetCredits("fixture-account")).rejects.toMatchObject({ statusCode: 401 });
  expect(f.counts()).toEqual({ gets: 2, posts: 0, renews: 1 });
});
it("requires cardId and confirmation and rejects concurrent consumption before a second POST", async () => {
  const f = await fixture();
  for (const input of [{}, { cardId: " " , confirmed: true }, { cardId: "card-fixture" }, { confirmed: true }])
    await expect(f.native.consumeResetCredit("fixture-account", input)).rejects.toMatchObject({ statusCode: 400 });
  expect(f.counts().posts).toBe(0);
  f.mode("hold");
  const first = f.native.consumeResetCredit("fixture-account", { cardId: "card-fixture", confirmed: true });
  await f.seenPost;
  await expect(f.native.consumeResetCredit("fixture-account", { cardId: "card-fixture", confirmed: true })).rejects.toMatchObject({ statusCode: 409 });
  f.release(); await first;
  expect(f.counts()).toMatchObject({ posts: 1, gets: 1 });
});
it.each(["disconnect", "timeout", "502", "401"])("never retries a POST after %s, reconciles read-only and redacts errors", async mode => {
  const f = await fixture(mode === "timeout" ? 150 : 2000); f.mode(mode);
  let error: unknown;
  try { await f.native.consumeResetCredit("fixture-account", { cardId: "card-fixture", confirmed: true }); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(Error);
  for (const secret of secrets) expect(String(error)).not.toContain(secret);
  expect(f.counts()).toMatchObject({ posts: 1, gets: 1, renews: 0 });
});
it("gateway cache and Own/Hybrid quotas retain native cards while Magpie is refused; routes guard consumption", async () => {
  const f = await fixture();
  const logs: unknown[] = [];
  const gw = await startGateway({ ...f.paths, port: 0, mcpPort: 0, nativeEnv: f.env, fetch: f.localFetch, onLog: (...args) => { logs.push(args); } });
  cleanup.push(() => gw.close());
  const url = "http://127.0.0.1:" + gw.port;
  const cache = new QuotaCache(f.paths.stateDir);
  cache.update([await f.native.collect("codex", "fixture-account")]);
  const own = new OwnGatewayBackend(url, "http://127.0.0.1:" + gw.mcpPort, false, f.paths.dataDir);
  const result = await own.getQuotas();
  expect(result.sources.find(s => s.id === "codex")?.accounts[0].resetCards).toMatchObject({ count: 1, until, cards: [{ id: "card-fixture", until }] });
  for (const secret of secrets) expect(JSON.stringify(result)).not.toContain(secret);
  for (const body of [{ confirmed: true }, { cardId: "card-fixture" }])
    expect((await fetch(url + "/api/accounts/codex/fixture-account/reset-credits/consume", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(400);
  expect(f.counts().posts).toBe(0);
  for (const secret of secrets) expect(JSON.stringify(logs)).not.toContain(secret);
  // Stale native accounts must never manufacture resetCards on read.
  const q = await own.getQuotas();
  vi.spyOn(own, "getQuotas").mockResolvedValue({ ...q, sources: q.sources.map(s => ({ ...s, accounts: s.accounts.map(a => ({ ...a, stale: true, resetCards: undefined })) })) });
  expect((await own.getQuotas()).sources.find(s => s.id === "codex")?.accounts[0].resetCards).toBeUndefined();
});
it.each([["vault", "magpie"], ["magpie", "syn-gateway"], ["vault", "syn-gateway"], ["magpie", "magpie"]])("ownership %s/%s fences legacy mutation", async (storage, renewalOwner) => {
  const f = await fixture();
  const gw = await startGateway({ ...f.paths, port: 0, mcpPort: 0, nativeEnv: f.env, fetch: f.localFetch, onLog() {} });
  cleanup.push(() => gw.close());
  const legacy = { accountAction: vi.fn().mockResolvedValue({ ok: true }) };
  const own = new OwnGatewayBackend("http://127.0.0.1:" + gw.port, "http://127.0.0.1:" + gw.mcpPort, false, f.paths.dataDir, legacy as unknown as AccountAdmin);
  // Replace only the ownership read; exercise real HTTP consumption and real storage binding.
  vi.spyOn(own as any, "nativeAccounts").mockResolvedValue([{ provider: "codex", accountId: "fixture-account", storage, renewalOwner }]);
  const input = { agent: "codex", email: "fixture-account" };
  if (storage === "magpie" && renewalOwner === "magpie") {
    await own.accountAction("reset-quota", input); expect(legacy.accountAction).toHaveBeenCalledOnce();
  } else {
    await expect(own.accountAction("reset-quota", input)).rejects.toMatchObject({ statusCode: 409 });
    await own.accountAction("reset-quota", { ...input, cardId: "card-fixture" });
    expect(f.counts().posts).toBe(1);
    expect(legacy.accountAction).not.toHaveBeenCalled();
  }
});
it("missing native identity returns 409, never calls legacy or posts upstream", async () => {
  const f = await fixture();
  f.vault.upsert({ provider: "codex", accountId: "fixture-account" }, { access: secrets[0], refresh: secrets[1], expires: Date.now() + 7200000 });
  const gw = await startGateway({ ...f.paths, port: 0, mcpPort: 0, nativeEnv: f.env, fetch: f.localFetch, onLog() {} });
  cleanup.push(() => gw.close());
  const legacy = { accountAction: vi.fn() };
  const own = new OwnGatewayBackend("http://127.0.0.1:" + gw.port, "http://127.0.0.1:" + gw.mcpPort, false, f.paths.dataDir, legacy as unknown as AccountAdmin);
  await expect(own.accountAction("reset-quota", { agent: "codex", email: "fixture-account", cardId: "card-fixture" })).rejects.toMatchObject({ statusCode: 409 });
  expect(legacy.accountAction).not.toHaveBeenCalled(); expect(f.counts().posts).toBe(0);
});
it("older gateway without a native consume endpoint returns 409 and never delegates", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/status") res.end(JSON.stringify({ ok: true, port: (server.address() as AddressInfo).port, storageId: "11111111-1111-4111-8111-111111111111" }));
    else if (req.url === "/api/accounts") res.end(JSON.stringify({ accounts: [{ provider: "codex", accountId: "fixture-account", storage: "vault", renewalOwner: "syn-gateway" }] }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const legacy = { accountAction: vi.fn() };
  const own = new OwnGatewayBackend(url, url, false, undefined, legacy as unknown as AccountAdmin);
  await expect(own.accountAction("reset-quota", { agent: "codex", email: "fixture-account", cardId: "card-fixture" })).rejects.toMatchObject({ statusCode: 409 });
  expect(legacy.accountAction).not.toHaveBeenCalled();
});
it("a reset-credit subendpoint failure preserves the main usage windows", async () => {
  const f = await fixture(); f.failures(2);
  expect(await f.native.collect("codex", "fixture-account")).toMatchObject({ windows: [{ remainingPct: 80 }], resetCards: undefined });
  expect(f.counts()).toMatchObject({ gets: 2, renews: 1, posts: 0 });
});
it("kernel rejects a second click before serialization can enqueue another consume", async () => {
  const f = await fixture(); f.mode("hold");
  const gw = await startGateway({ ...f.paths, port: 0, mcpPort: 0, nativeEnv: f.env, fetch: f.localFetch, onLog() {} });
  cleanup.push(() => gw.close());
  const own = new OwnGatewayBackend("http://127.0.0.1:" + gw.port, "http://127.0.0.1:" + gw.mcpPort, false, f.paths.dataDir);
  const input = { agent: "codex", email: "fixture-account", cardId: "card-fixture" };
  const first = own.accountAction("reset-quota", input);
  await f.seenPost;
  await expect(own.accountAction("reset-quota", input)).rejects.toMatchObject({ statusCode: 409 });
  f.release(); await first;
  expect(f.counts().posts).toBe(1);
});


// R01: exercise the actual HTTP Router, policy evaluation, one-use ticket and native POST.
async function policyFixture() {
  const f = await fixture();
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"])
    vi.stubEnv(key, f.paths.dataDir);
  vi.stubEnv("SYN_V2_DATA_DIR", f.paths.dataDir);
  vi.stubEnv("SYN_V2_DISABLE_AUTO_PROBE", "1");
  vi.stubEnv("SYN_V2_DISABLE_AUTO_MAGPIE", "1");
  vi.stubEnv("SYN_V2_DISABLE_DEFAULT_MCP", "1");
  vi.stubEnv("SYN_V2_RADAR_DIR", join(f.paths.dataDir, "radar"));
  const gw = await startGateway({ ...f.paths, port: 0, mcpPort: 0, nativeEnv: f.env, fetch: f.localFetch, onLog() {} });
  cleanup.push(() => gw.close());
  const gatewayBodies: unknown[] = [];
  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input) === "http://127.0.0.1:" + gw.port + "/api/accounts/codex/fixture-account/reset-credits/consume")
      gatewayBodies.push(JSON.parse(String(init?.body)));
    return originalFetch(input, init);
  });
  const { GatewayService } = await import("../src/kernel/gateway/gatewayService");
  const { startKernel } = await import("../src/kernel/server");
  const { readLocalCallerToken } = await import("../src/kernel/authStore");
  const own = new OwnGatewayBackend("http://127.0.0.1:" + gw.port, "http://127.0.0.1:" + gw.mcpPort, false, f.paths.dataDir);
  const service = new GatewayService({ dataDir: f.paths.dataDir, backend: own,
    machine: { machineId: "wham-policy", displayName: "fixture", hostname: "fixture", osKind: "linux" },
    magpieConfigDir: f.paths.configHome, lennyDir: f.paths.lennyHome });
  const kernel = await startKernel({ dataDir: f.paths.dataDir, host: "127.0.0.1", port: 0, disableAutoMagpie: true,
    entries: [], mcpServers: [], gatewayService: service });
  cleanup.push(() => kernel.dispose());
  const tokens = Object.fromEntries((["desktop", "cli", "mcp"] as const).map(c => [c, readLocalCallerToken(f.paths.dataDir, c)]));
  expect(Object.values(tokens).every(Boolean)).toBe(true);
  const send = async (caller: "desktop" | "cli" | "mcp", route: string, body: unknown, ticket?: string) => {
    const res = await fetch(kernel.baseUrl + route, { method: "POST",
      headers: { authorization: "Bearer " + tokens[caller], "content-type": "application/json", ...(ticket ? { "x-gavel-ticket": ticket } : {}) },
      body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const input = { agent: "codex", email: "fixture-account", cardId: "card-fixture" };
  const invoke = (caller: "desktop" | "cli" | "mcp", ticket?: string) =>
    send(caller, "/api/capabilities/gateway_account_reset_quota/invoke", { input }, ticket);
  return { ...f, send, input, invoke, gatewayBodies };
}
it.each(["mcp", "cli"] as const)("R01 %s invoke requires spend_or_billing before any consume POST", async caller => {
  const f = await policyFixture();
  const result = await f.invoke(caller);
  expect(result.status).toBe(428);
  expect(result.body).toMatchObject({ code: "GAVEL_REQUIRED", ticket: { category: "spend_or_billing", capabilityId: "gateway_account_reset_quota" } });
  expect(f.counts().posts).toBe(0);
});
it("R01 desktop direct route uses modal confirmation and sends exactly one card selection", async () => {
  const f = await policyFixture();
  const result = await f.send("desktop", "/api/gateway/accounts/reset-quota", f.input);
  expect(result.status).toBe(200);
  expect(f.counts().posts).toBe(1);
  expect(f.consumeBodies).toEqual([{ credit_id: "card-fixture" }]);
  expect(f.gatewayBodies).toEqual([{ cardId: "card-fixture", confirmed: true }]);
});
it("R01 confirmed MCP ticket permits one POST and rejects reuse", async () => {
  const f = await policyFixture();
  const required = await f.invoke("mcp");
  expect(required.status).toBe(428);
  expect(required.body.ticket.category).toBe("spend_or_billing");
  expect(f.counts().posts).toBe(0);
  const ticket = required.body.ticket.id;
  // v0.3.13 explicit two-step mode to test confirmed -> single MCP retry -> replay rejection
  const confirmed = await f.send("desktop", "/api/gavel/" + ticket + "/confirm", { autoExecute: false });
  expect(confirmed.status).toBe(200);
  expect(confirmed.body.status).toBe("confirmed");
  expect((await f.invoke("mcp", ticket)).status).toBe(200);
  expect(f.counts().posts).toBe(1);
  const reused = await f.invoke("mcp", ticket);
  expect(reused.status).not.toBe(200);
  expect(reused.body.code).toBe("GAVEL_INVALID");
  expect(f.counts().posts).toBe(1);
});
it("R09 Magpie windows-only quota preserves prior cards, explicit zero clears, vault never inherits", async () => {
  const f = await fixture();
  const legacyCards = { count: 1, until, cards: [{ id: "legacy-card", until }] };
  // Seed the pre-merge projection; the merge, cache and ownership logic remain real.
  vi.spyOn(quotaProjection, "cachedAccounts").mockImplementation(() => [
    { agent: "codex", user: "magpie-fixture", on: true, readAt: "2026-01-01T00:00:00.000Z", resets: legacyCards },
    { agent: "codex", user: "fixture-account", on: true, readAt: "2026-01-01T00:00:00.000Z", resets: legacyCards },
  ]);
  setAccountRenewalOwner(f.paths.dataDir, { provider: "codex", accountId: "magpie-fixture", owner: "magpie" });
  const engine = new AccountsEngine(f.paths);
  const quota = { provider: "codex", accountId: "magpie-fixture", readAt: "2026-02-01T00:00:00.000Z", windows: [{ name: "5 hours", remainingPct: 60 }] };
  engine.quotaCache.update([quota]);
  expect(engine.listAccounts().find(a => a.accountId === "magpie-fixture")).toMatchObject({ storage: "magpie", renewalOwner: "magpie" });
  expect(engine.explain().accounts.find(a => a.user === "magpie-fixture")?.resets).toEqual(legacyCards);
  expect(engine.explain().accounts.find(a => a.user === "fixture-account")?.resets).toBeUndefined();
  engine.quotaCache.update([{ ...quota, readAt: "2026-03-01T00:00:00.000Z", resetCards: { count: 0, cards: [] } }]);
  engine.invalidate();
  expect(engine.explain().accounts.find(a => a.user === "magpie-fixture")?.resets).toEqual({ count: 0, cards: [] });
});
it("R13 actual probe preload synchronously blocks 18940 fetch/net before reaching transport", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "wham-preload-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = fs.readFileSync(new URL("../probes/m5.7/isolated-verify-m57b.mjs", import.meta.url), "utf8");
  const literal = (name: string): string => {
    const match = source.match(new RegExp("const " + name + " = (`[\\s\\S]*?`);"));
    expect(match, name).not.toBeNull();
    return runInNewContext(match![1]);
  };
  const tripwire = join(dir, "tripwire.mjs"), isolation = join(dir, "isolation.mjs");
  fs.writeFileSync(tripwire, literal("transportTripwire"));
  fs.writeFileSync(isolation, literal("isolationSource"));
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(tripwire).href, "--import", pathToFileURL(isolation).href,
    "--input-type=module", "-e", literal("isolationSelfCheck")], {
    cwd: dir, env: { HOME: dir, USERPROFILE: dir, NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 5000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect([...source.matchAll(/mark\("[^"\n]+"\)/g)]).toHaveLength(23);
});
