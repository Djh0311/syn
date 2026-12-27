import fs from "node:fs";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { renewalOwnershipPath, setAccountRenewalOwner } from "../shared/renewalOwnership";
import { withSyncLock } from "./mcpVault";
import { AccountVault, StaleAuthWriteError } from "./accountVault";
import { QuotaCache } from "./quotaCache";
import { readSelector, removed, updateSelector } from "../infra/gateway/selector";
import { GatewayNativeAccounts } from "../shared/gatewayVaultProtocol";
import { readTombstones, hasTombstone } from "../adapters/legacy-magpie/tombstones";
import { startGateway, type Options } from "./server";

function fixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-gateway-core-")), stateDir = join(dataDir, "account-gateway");
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const paths = { dataDir, stateDir, configHome: dataDir, lennyHome: dataDir };
  return { paths, async start(options: Partial<Options> = {}) {
    const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, onLog() {}, ...options });
    // Always close before the fixture deletes its files.
    return { ...gw, url: "http://127.0.0.1:" + gw.port, mcpUrl: "http://127.0.0.1:" + gw.mcpPort };
  } };
}
const send = (url: string, method: string, body?: unknown, headers?: Record<string, string>) => fetch(url, {
  method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
afterEach(() => vi.unstubAllEnvs());
it("boots the bundled account gateway CLI without a vault/cache initialization cycle", async () => {
  const f = fixture();
  if (!fs.existsSync("dist/main/account-gateway.cjs")) throw Error("Run pnpm test so the CLI bundle is built first");
  const child = spawn(process.execPath, ["dist/main/account-gateway.cjs", "--port", "0", "--mcp-port", "0",
    "--state-dir", f.paths.stateDir, "--config-home", f.paths.configHome, "--lenny-home", f.paths.lennyHome,
    "--log-dir", join(f.paths.dataDir, "logs")], { env: { ...process.env, SYN_SECRET_STORE: "file", HOME: f.paths.dataDir },
    stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(5000) }).then(([line]) => JSON.parse(line)),
      closed.then(([code]) => { throw Error("Bundled gateway exited before listening (" + code + ")"); }),
    ]);
    expect(await (await fetch("http://127.0.0.1:" + ready.port + "/status")).json()).toMatchObject({ ok: true, vault: { quotaRevision: 0 } });
  } finally { lines.close(); child.kill(); await closed; }
});
it("F18: identifies persisted storage and exposes only access plus lease metadata on issue", async () => {
  const f = fixture(), id = { provider: "cursor", accountId: "fixture-user" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { access: "lease-example-access-value", refresh_token: "lease-example-refresh-value", expires: Date.now() + 300_000 });
  const one = await f.start();
  let storageId;
  try {
    const status = await (await fetch(one.url + "/status")).json();
    storageId = status.storageId;
    expect(storageId).toMatch(/^[a-f0-9-]{36}$/i);
    expect(status.vault).toMatchObject({ accountCount: 1, synOwnedCount: 0, activeLeaseCount: 0 });
    expect(await (await fetch(one.url + "/api/accounts")).json()).toMatchObject({ accounts: [{ ...id, storage: "vault", renewalOwner: "magpie" }] });
    const reply = await send(one.url + "/api/leases", "POST", { ...id, requester: "fixture", ttlSec: 60 });
    expect(reply.status).toBe(201);
    const issued = await reply.json();
    expect(issued).toMatchObject({ access: "lease-example-access-value", renewable: false });
    expect(JSON.stringify(issued)).not.toContain("lease-example-refresh-value");
    const leases = await (await fetch(one.url + "/api/leases")).text();
    expect(leases).toContain(issued.leaseId);
    expect(leases).not.toContain(issued.access);
    expect((await send(one.url + "/api/leases/" + issued.leaseId, "DELETE")).status).toBe(200);
    expect((await fetch(one.mcpUrl + "/api/accounts")).status).toBe(404);
    expect((await send(one.url + "/api/accounts/claude-team/fixture", "PATCH", { on: false })).status).toBe(403);
  } finally { await one.close(); }
  const two = await f.start();
  try { expect((await (await fetch(two.url + "/status")).json()).storageId).toBe(storageId); }
  finally { await two.close(); }
});
it("F15: aborts refresh, rejects late vault writes and closes within a five-second grace period", async () => {
  // [旧预期：cursor 插件刷新钩子 → 新预期：Batch 3 摘除 cursor 旧插件后改由唯一现役插件源 warp 验证刷新中止与关闭宽限期 → 依据：Delivery 4]
  const f = fixture(), id = { provider: "warp", accountId: "refresh-fixture" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { access: "original-refresh-fixture-value", refresh: "rotation-fixture-value", expires: Date.now() + 30_000 });
  setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  let release!: () => void, started!: () => void, done!: (e: unknown) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = new Promise<void>(resolve => { started = resolve; });
  const completed = new Promise(resolve => { done = resolve; });
  let notified = false;
  const g = await f.start({ refreshMs: 10, async refresh(p, signal) {
    const value = await p.getAuth("warp");
    signal.addEventListener("abort", () => { notified = true; });
    started();
    await gate;
    try { await p.setAuth("warp", { ...value, access: "late-fixture-value" }); done(null); }
    catch (e) { done(e); }
  } });
  try {
    await start;
    const before = Date.now();
    await g.close();
    expect(Date.now() - before).toBeLessThan(6000);
    expect(notified).toBe(true);
    release();
    expect(await completed).toBeInstanceOf(StaleAuthWriteError);
    expect(vault.getAuth("warp", id.accountId)?.access).toBe("original-refresh-fixture-value");
  } finally { release(); await g.close(); }
});
it("renews a Syn-owned lease through the plugin exactly once across concurrent callers", async () => {
  const f = fixture(), id = { provider: "warp", accountId: "lease-refresh-fixture" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { access: "expiring-lease-fixture-value", refresh: "rotating-lease-fixture-value", expires: Date.now() - 1000 });
  setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  const refresh = vi.fn(async () => ({ access: "renewed-lease-fixture-value", expires: Date.now() + 300_000 }));
  const g = await f.start({ plugins: { warp: () => ({ auth: { refresh } }) } });
  try {
    const results = await Promise.all(Array.from({ length: 3 }, () => send(g.url + "/api/leases", "POST", { ...id, requester: "fixture", ttlSec: 120 })));
    expect(results.map(r => r.status)).toEqual([201, 201, 201]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((await (await fetch(g.url + "/api/leases")).json()).leases).toHaveLength(1);
    for (const reply of results) {
      const lease = await reply.json();
      expect(lease).toMatchObject({ access: "renewed-lease-fixture-value", renewable: false });
      expect(JSON.stringify(lease)).not.toContain("rotating-lease-fixture-value");
    }
    expect(vault.getAuth(id.provider, id.accountId)?.access).toBe("renewed-lease-fixture-value");
  } finally { await g.close(); }
});
it("rejects a late setAuth from an isolated worker and preserves a newer committed grant", async () => {
  const f = fixture(), id = { provider: "warp", accountId: "cas-fixture" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { access: "old-cas-fixture-value", refresh: "cas-refresh-fixture-value", expires: Date.now() + 300_000 });
  setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  const marker = join(f.paths.configHome, "worker-read"), release = join(f.paths.configHome, "worker-release");
  const entry = join(f.paths.configHome, "worker.mjs");
  fs.writeFileSync(entry, 'import { runPluginWorker } from ' + JSON.stringify(new URL("./pluginWorker.ts", import.meta.url).href) + '; await runPluginWorker();');
  const dir = join(f.paths.configHome, "plugins/opencode-warp-oz");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "index.mjs"), `import { existsSync, writeFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    export default ({client}) => ({auth:{ async usage(get) {
      const auth = await get();
      writeFileSync(${JSON.stringify(marker)}, "ready");
      while (!existsSync(${JSON.stringify(release)})) await setTimeout(5);
      await client.auth.set({body:{...auth, access:"stale-cas-worker-value"}});
      return {remaining: 50};
    } }});`);
  const fw = await f.start({ workerEntry: entry });
  try {
    const call = send(fw.url + "/api/plugins/usage/collect", "POST", { sources: ["warp"] });
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 4000 });
    const newer = vault.beginAuthOp("warp", id.accountId);
    vault.commitAuthOp("warp", id.accountId, newer.opId, newer.authEpoch, { access: "new-cas-fixture-value" });
    fs.writeFileSync(release, "release");
    expect(await (await call).json()).toMatchObject({ results: [{ source: "warp", ok: false }] });
    expect(vault.getAuth("warp", id.accountId)?.access).toBe("new-cas-fixture-value");
  } finally { await fw.close(); }
});
it.each(["worker", "inline"])("F7: persists an already rotating credential after HTTP disconnect (%s)", async mode => {
  const f = fixture(), id = { provider: "warp", accountId: "disconnect-fixture" };
  const vault = new AccountVault(f.paths);
  const rotated = "fixture-refresh-after-disconnect";
  fs.writeFileSync(join(f.paths.configHome, "logins.json"), JSON.stringify({ warp: [{ ...id, on: true,
    auth: { access: "fixture-access-before-disconnect", refresh: "fixture-refresh-before-disconnect", expires: Date.now() + 63_000 } }] }));
  fs.writeFileSync(join(f.paths.configHome, "providers.json"), JSON.stringify({ providers: [{ id: "warp" }] }));
  fs.writeFileSync(join(f.paths.lennyHome, "unified-catalog.json"), JSON.stringify({ models: [{ id: "warp", name: "Warp", sources: [{ id: "fixture", provider: "warp" }] }] }));
  const { migrateAccountFromMagpie } = await import("./magpieCutover");
  await migrateAccountFromMagpie({ ...f.paths, ...id, magpieStopped: true, disableInMagpie: true }, vault);
  const baseline = vault.beginAuthOp(id.provider, id.accountId);
  vault.cancelAuthOp(baseline.opId);
  const marker = join(f.paths.configHome, "rotating"), release = join(f.paths.configHome, "rotate-release");
  let selected: Partial<Options>;
  if (mode === "worker") {
    const entry = join(f.paths.configHome, "worker.mjs");
    fs.writeFileSync(entry, 'import { runPluginWorker } from ' + JSON.stringify(new URL("./pluginWorker.ts", import.meta.url).href) + '; await runPluginWorker();');
    const pluginDir = join(f.paths.configHome, "plugins/opencode-warp-oz");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(join(pluginDir, "index.mjs"), `import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      export default () => ({provider:{async models(){return {warp:{displayId:"warp",modelId:"warp",name:"Warp"}}}},auth:{async refresh() {
        writeFileSync(${JSON.stringify(marker)},"ready");
        while (!existsSync(${JSON.stringify(release)})) await setTimeout(5);
        return { refresh: ${JSON.stringify(rotated)}, expires: Date.now()+300000 };
      } }});`);
    selected = { workerEntry: entry };
  } else selected = { plugins: { warp: () => ({ provider: { async models() { return { warp: { displayId: "warp", modelId: "warp", name: "Warp" } }; } }, auth: { async refresh() {
    fs.writeFileSync(marker, "ready");
    while (!fs.existsSync(release)) await new Promise(resolve => setTimeout(resolve, 5));
    return { refresh: rotated, expires: Date.now() + 300_000 };
  } } }) } };
  const g = await f.start(selected);
  const abort = new AbortController();
  try {
    expect((await send(g.url + "/api/capabilities/discover", "POST", {})).status).toBe(200);
    // Cross the plugin refreshLead boundary after catalog discovery, so the
    // rotation under test starts on the inference path rather than discovery.
    await new Promise(resolve => setTimeout(resolve, 3100));
    const call = fetch(g.url + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "warp" }), signal: abort.signal });
    void call.catch(() => {});
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 10_000 });
    abort.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    // Wait for the gateway to observe the disconnect before releasing refresh.
    await vi.waitFor(() => expect(fs.existsSync(join(f.paths.stateDir, "usage.jsonl"))).toBe(true), { timeout: 10_000 });
    const rollback = g.url + "/api/accounts/migrate/rollback";
    const blocked = await send(rollback, "POST", id);
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toContain("still in progress");
    fs.writeFileSync(release, "continue");
    await vi.waitFor(() => expect(vault.getAuth(id.provider, id.accountId)?.refresh).toBe(rotated), { timeout: 10_000 });
    const after = vault.beginAuthOp(id.provider, id.accountId);
    expect(after.authEpoch).toBe(baseline.authEpoch + 1);
    vault.cancelAuthOp(after.opId);
    await vi.waitFor(async () => expect((await send(rollback, "POST", id)).status).toBe(200), { timeout: 10_000 });
    expect(JSON.parse(fs.readFileSync(join(f.paths.configHome, "logins.json"), "utf8")).warp[0]).toMatchObject({ on: true, auth: { refresh: rotated } });
  } finally { abort.abort(); fs.writeFileSync(release, "continue"); await g.close(); }
});

it("F1/F6: migration HTTP enforces the stopped acknowledgement and verifies the disabled source read-only", async () => {
  const f = fixture();
  const id = { provider: "cursor", accountId: "migration-http-fixture" };
  const file = join(f.paths.configHome, "logins.json");
  const grant = "opaque-cutover-fixture-token";
  fs.writeFileSync(file, JSON.stringify({ cursor: [{ ...id, on: true, auth: { access: grant } }] }));
  const g = await f.start();
  try {
    const migrate = g.url + "/api/accounts/migrate", verify = migrate + "/verify";
    const missing = await send(migrate, "POST", { ...id, disableInMagpie: true });
    expect(missing.status).toBe(409);
    expect(await missing.text()).toContain("请先停 Magpie 再迁移");
    expect((await send(migrate, "POST", { ...id, dryRun: true })).status).toBe(200);
    expect((await send(g.url + "/api/renewal-ownership", "PUT", { ...id, provider: "unknown-provider", owner: "syn-gateway" })).status).toBe(409);
    expect((await send(migrate, "POST", { ...id, magpieStopped: true, disableInMagpie: true })).status).toBe(200);
    const result = await send(verify, "POST", id);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ...id, ok: true });
    const raw = JSON.parse(fs.readFileSync(file, "utf8")); raw.cursor[0].on = true;
    fs.writeFileSync(file, JSON.stringify(raw));
    const tampered = await send(verify, "POST", id);
    expect(tampered.status).toBe(409);
    expect(await tampered.text()).not.toContain(grant);
  } finally { await g.close(); }
});

it("F25: sweeps instance locks and recovers dead-pid and aged writer locks without sweeping keystore", async () => {
  const f = fixture(), state = f.paths.stateDir;
  const paths = ["mcp/vault.lock", "mcp/overrides.lock", "accounts/vault.json.lock", "accounts/cutover/migration.lock",
    "quotas-cache.json.lock", "sync-undo/sync.lock", "sync.lock", "storage-id.json.lock"];
  const { dirname } = await import("node:path");
  const vault = new AccountVault(f.paths);
  const id = { provider: "cursor", accountId: "stale-lock-fixture" };
  vault.upsert(id, { access: "lock-fixture-access-value" });
  for (const rel of paths) {
    const file = join(state, rel);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
  }
  const shared = join(f.paths.dataDir, "keystore/.keys.lock");
  fs.writeFileSync(shared, "shared-lock-fixture");
  const g = await f.start();
  try {
    expect(paths.every(rel => !fs.existsSync(join(state, rel)))).toBe(true);
    expect(fs.readFileSync(shared, "utf8")).toBe("shared-lock-fixture");
    fs.rmSync(shared);
    const lock = join(state, "accounts", "vault.json.lock");
    // Dead PID lock is cleanly recovered; live PID lock is NEVER broken as stale (F-024).
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, createdAt: Date.now() }));
    expect((await send(g.url + "/api/accounts/cursor/" + id.accountId, "PATCH", { alias: "Lock fixture" })).status).toBe(200);
    expect(fs.existsSync(lock)).toBe(false);

    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 31_000 }));
    expect((await send(g.url + "/api/accounts/cursor/" + id.accountId, "PATCH", { alias: "Lock busy" })).status).toBe(409);
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(lock, { force: true });
    withSyncLock(lock, () => expect(JSON.parse(fs.readFileSync(lock, "utf8"))).toMatchObject({ pid: process.pid, createdAt: expect.any(Number) }));
  } finally { await g.close(); }
});

it("F21/F20: injects usage only for capable streaming providers and records the validated turn ID", async () => {
  // [旧预期：factory+warp 双插件验证 stream_options 与 turnId → 新预期：Batch 3 摘除 factory 旧插件后由 warp 验证透传/矛盾统计/turnId，并直测 translateGatewayRequestBody 能力开关 → 依据：Delivery 4]
  const { translateGatewayRequestBody } = await import("./lenny/nativeProtocol");
  expect(translateGatewayRequestBody({ protocol: "openai-completions", source: "factory", model: "m", body: { model: "m", stream: true }, effortId: null, nativeParams: {}, serviceTier: null, explicitEffort: false, usageCapable: true }).stream_options).toEqual({ include_usage: true });
  expect(translateGatewayRequestBody({ protocol: "openai-completions", source: "factory", model: "m", body: { model: "m", stream: true, stream_options: { include_usage: false } }, effortId: null, nativeParams: {}, serviceTier: null, explicitEffort: false, usageCapable: true }).stream_options).toEqual({ include_usage: false });
  expect(translateGatewayRequestBody({ protocol: "openai-completions", source: "factory", model: "m", body: { model: "m", stream: true, stream_options: { extra: 42 } }, effortId: null, nativeParams: {}, serviceTier: null, explicitEffort: false, usageCapable: true }).stream_options).toEqual({ extra: 42, include_usage: true });
  expect(translateGatewayRequestBody({ protocol: "openai-completions", source: "warp", model: "m", body: { model: "m", stream: true }, effortId: null, nativeParams: {}, serviceTier: null, explicitEffort: false, usageCapable: false }).stream_options).toBeUndefined();

  const f = fixture(), seen: Record<string, unknown>[] = [];
  fs.writeFileSync(join(f.paths.configHome, "providers.json"), JSON.stringify({ providers: [{ id: "warp" }] }));
  fs.writeFileSync(join(f.paths.lennyHome, "unified-catalog.json"), JSON.stringify({ models: [{ id: "warp", name: "warp", sources: [{ id: "warp", provider: "warp" }] }] }));
  const vault = new AccountVault(f.paths);
  vault.upsert({ provider: "warp", accountId: "warp-fixture-account", on: true }, { access: "warp-fixture-access", expires: Date.now() + 300_000 });
  const plugin = () => ({ provider: { async models() {
    return { warp: { displayId: "warp", modelId: "warp", name: "warp" } };
  } }, auth: { loader: async () => ({ fetch: async (_u: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    const contradiction = seen.at(-1)?.testContradiction === true;
    return new Response('data: {"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n' + (contradiction
      ? 'data: {"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":45}}\n\ndata: {"usage":{"completion_tokens":2}}\n\n' : ''),
      { headers: { "content-type": "text/event-stream" } });
  } }) } });
  const g = await f.start({ plugins: { warp: plugin } });
  try {
    const url = g.url + "/v1/chat/completions";
    for (const body of [{ model: "warp", stream: true }, { model: "warp", stream: true, stream_options: { include_usage: false } }, { model: "warp" }, { model: "warp", stream: true, testContradiction: true }]) {
      const response = await send(url, "POST", body, { "x-syn-turn-id": "fixture-turn-001" });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect((await send(url, "POST", { model: "warp" }, { "x-syn-turn-id": "not a valid id" })).status).toBe(200);
  } finally { await g.close(); }
  expect(seen.map(x => x.stream_options)).toEqual([undefined, { include_usage: false }, undefined, undefined, undefined]);
  const saved = fs.readFileSync(join(f.paths.stateDir, "usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(saved).toHaveLength(5);
  expect(saved.filter(row => row.turnId === undefined)).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain("not a valid id");
  expect(saved.filter(row => row.turnId === "fixture-turn-001" && row.usage?.totalTokens === 9)).toHaveLength(3);
  expect(saved.find(row => row.usage === null)).toMatchObject({ usageStatus: "unknown", estimatedUsd: null });
  const route = fs.readdirSync(join(f.paths.stateDir, "routing"))[0];
  expect(fs.readFileSync(join(f.paths.stateDir, "routing", route), "utf8")).toContain('"turnId":"fixture-turn-001"');
});

it("F7: disconnecting a native borrower does not discard a rotated Codex refresh token", async () => {
  const f = fixture(), id = { provider: "codex", accountId: "fixture-disconnect-codex" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { tokens: { refresh_token: "fixture-native-old-refresh", account_id: "fixture-native-workspace" } });
  setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = new Promise<void>(resolve => { started = resolve; });
  const mock = vi.fn<typeof fetch>(async () => {
    started();
    await gate;
    return Response.json({ access_token: "fixture-native-fresh-access", refresh_token: "fixture-native-new-refresh",
      expires_in: 3600, id_token: "fixture-native-fresh-id" });
  });
  const g = await f.start({ fetch: mock, nativeEnv: { SYN_CODEX_OAUTH_URL: "http://localhost/mock-codex" } });
  const abort = new AbortController();
  const url = g.url + "/api/leases", body = { ...id, requester: "fixture-disconnected", ttlSec: 90 };
  try {
    const result = fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: abort.signal });
    void result.catch(() => {});
    await start;
    abort.abort();
    await expect(result).rejects.toHaveProperty("name", "AbortError");
    expect((await send(g.url + "/api/accounts/migrate/rollback", "POST", { ...id, magpieStopped: true })).status).toBe(409);
    release();
    await vi.waitFor(() => expect(vault.getAuth(id.provider, id.accountId)?.refresh).toBe("fixture-native-new-refresh"));
    const reply = await send(url, "POST", body);
    expect(reply.status).toBe(201);
    const lease = await reply.json();
    expect(lease).toMatchObject({ renewable: false, access: "fixture-native-fresh-access", idToken: "fixture-native-fresh-id",
      chatgptAccountId: "fixture-native-workspace" });
    expect(JSON.stringify(lease)).not.toMatch(/"refresh(?:_token)?"|fixture-native-new-refresh/);
    expect(mock).toHaveBeenCalledTimes(1);
  } finally { abort.abort(); release(); await g.close(); }
});

it("collects native quota, lists public account metadata and feeds the kept Magpie-compatible projection", async () => {
  const f = fixture(), vault = new AccountVault(f.paths);
  const codex = { provider: "codex", accountId: "fixture-quota-codex" };
  const agy = { provider: "antigravity", accountId: "fixture-quota-antigravity" };
  const expiry = Math.floor(Date.now() / 1000) + 7200;
  vault.upsert(codex, { access: "fixture-wham-bearer", refresh: "fixture-wham-renewal", expires: expiry, chatgptAccountId: "fixture-wham-org" });
  vault.upsert({ ...agy, preferred: true }, { access: "fixture-cc-bearer", refresh: "fixture-cc-renewal|fake-gcp-project", expires: expiry });
  for (const id of [codex, agy]) setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  const resetTime = new Date(expiry * 1000).toISOString();
  const mock = vi.fn<typeof fetch>(async url => {
    if (url === "http://localhost/mock-reset-credits") return Response.json({ credits: [{ id: "fixture-card", until: resetTime }], count: 1 });
    if (url === "http://localhost/mock-wham") return Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 20, reset_at: expiry } } });
    expect(url).toBe("http://localhost/mock-quota");
    return Response.json({ plan: "pro", models: { "gemini-pro": {} }, pools: {
      gemini: { windows: [{ period: "5 hours", remainingFraction: 0.75, resetTime }, { period: "7 days", remainingFraction: 0, resetTime }] },
      claude: { windows: [{ period: "5 hours", remainingFraction: 0.5, resetTime }, { period: "7 days", remainingFraction: 0.9, resetTime }] },
    } });
  });
  const g = await f.start({ fetch: mock, nativeEnv: { SYN_CODEX_RESET_CREDITS_URL: "http://localhost/mock-reset-credits", SYN_CODEX_USAGE_URL: "http://localhost/mock-wham", SYN_AGY_QUOTA_URL: "http://localhost/mock-quota" } });
  try {
    const url = g.url + "/api/plugins/usage/collect";
    const collect = await send(url, "POST", { sources: ["codex", "antigravity"] });
    expect(collect.status).toBe(200);
    expect(await collect.json()).toMatchObject({ quotaRevision: 1, results: [codex, agy].map(id => ({ source: id.provider, accountId: id.accountId, ok: true, wrote: true })) });
    // A second snapshot needs a distinct timestamp to advance the revision.
    await new Promise(resolve => setTimeout(resolve, 2));
    const target = await send(url, "POST", { sources: ["antigravity"], accountId: agy.accountId });
    expect(await target.json()).toMatchObject({ quotaRevision: 2, results: [{ source: "antigravity", accountId: agy.accountId, ok: true, wrote: true }] });
    const lease = await send(g.url + "/api/leases", "POST", { ...agy, requester: "fixture", ttlSec: 30 });
    expect(lease.status).toBe(201);
    const borrowed = await lease.json();
    expect(borrowed).toMatchObject({ access: "fixture-cc-bearer", project: "fake-gcp-project", expiryTimestamp: expiry, renewable: false });
    expect(JSON.stringify(borrowed)).not.toMatch(/"refresh(?:_token)?"|fixture-cc-renewal/);
    const accountUrl = g.url + "/api/accounts/antigravity/"+agy.accountId;
    updateSelector(f.paths.dataDir, s => { s.order.antigravity = ["deleted-account"]; });
    expect((await send(accountUrl,"PATCH",{preferred:true,expected:{first:"other"}})).status).toBe(409);
    expect((await send(accountUrl,"PATCH",{preferred:true,expected:{first:null}})).status).toBe(200);
    expect(readSelector(f.paths.dataDir).order.antigravity[0]).toBe(agy.accountId);
    const accounts = await (await fetch(g.url + "/api/accounts?provider=antigravity")).text();
    expect(JSON.parse(accounts)).toEqual({ accounts: [{ ...agy, first: true, preferred: true, on: true, held: false, plan: "pro",
      project: "fake-gcp-project", storage: "vault", renewalOwner: "syn-gateway", poolRemoved: false, models: ["gemini-pro"] }] });
    expect(accounts).not.toMatch(/fixture-cc-(?:bearer|renewal)/);
    const quotas = await (await fetch(g.url + "/v1/magpie/quotas?kept=1")).json();
    expect(quotas.data).toMatchObject([
      { provider: "codex", user: codex.accountId, plan: "plus", windows: [{ name: "5 hours", used: 20, resetsAt: resetTime }] },
      { provider: "antigravity", user: agy.accountId, plan: "pro", windows: [
        { name: "5 hours", pool: "Gemini", family: null, used: 25, resetsAt: resetTime },
        { name: "7 days", pool: "Gemini", family: null, used: 100, resetsAt: resetTime },
        { name: "5 hours", pool: "Claude & GPT", family: null, used: 50, resetsAt: resetTime },
        { name: "7 days", pool: "Claude & GPT", family: null, used: 10, resetsAt: resetTime },
      ] },
    ]);
    expect(new QuotaCache(f.paths.stateDir).read().entries.find(e => e.provider === "antigravity")?.windows.map(w => w.family))
      .toEqual(["Gemini", "Gemini", "Claude & GPT", "Claude & GPT"]);
    for (const [path, body] of [["/api/plugins/usage/collect", { sources: ["claude-team"] }],
      ["/api/leases", { ...codex, provider: "claude-team", requester: "fixture", ttlSec: 1 }],
      ["/api/accounts/migrate", { ...codex, provider: "claude-team", dryRun: true }]] as const)
      expect((await send(g.url + path, "POST", body)).status).toBe(403);
    expect((await fetch(g.url + "/api/accounts?provider=claude-team")).status).toBe(403);
    expect(mock).toHaveBeenCalledTimes(4);
    expect(new QuotaCache(f.paths.stateDir).read().entries.find(e => e.provider === "codex")?.resetCards).toMatchObject({ count: 1, cards: [{ id: "fixture-card", until: resetTime }] });
  } finally { await g.close(); }
});

it("runs the native-only background refresh loop without touching non-owned or held accounts", async () => {
  const f = fixture(), vault = new AccountVault(f.paths);
  for (const [provider, accountId, owner] of [["codex", "timer-codex", "syn-gateway"], ["antigravity", "timer-agy", "syn-gateway"],
    ["codex", "timer-external", "external"], ["antigravity", "timer-magpie", "magpie"], ["codex", "timer-held", "syn-gateway"]] as const) {
    const id = { provider, accountId };
    vault.upsert({ ...id, held: accountId === "timer-held" }, { refresh: "synthetic-grant-" + accountId, expires: Date.now() + 120_000 });
    setAccountRenewalOwner(f.paths.dataDir, { ...id, owner });
  }
  const mock = vi.fn<typeof fetch>(async (_url, init) => {
    const suffix = (init?.body as URLSearchParams).get("refresh_token");
    return Response.json({ access_token: "synthetic-timer-access-for-" + suffix, expires_in: 3600 });
  });
  const g = await f.start({ fetch: mock, refreshMs: 15, nativeEnv: { SYN_CODEX_OAUTH_URL: "http://localhost/mock-openai",
    SYN_AGY_OAUTH_URL: "http://localhost/mock-google", SYN_AGY_OAUTH_CLIENT_ID: "test-oauth-installed",
    SYN_AGY_OAUTH_CLIENT_SECRET: "synthetic-timer-client-config" } });
  try {
    await vi.waitFor(() => {
      expect(vault.getAuth("codex", "timer-codex")?.access).toBeDefined();
      expect(vault.getAuth("antigravity", "timer-agy")?.access).toBeDefined();
    });
    expect(mock.mock.calls.filter(([, init]) => init?.body instanceof URLSearchParams)
      .map(([, init]) => (init?.body as URLSearchParams).get("refresh_token")).sort()).toEqual([
      "synthetic-grant-timer-agy", "synthetic-grant-timer-codex",
    ]);
  } finally { await g.close(); }
});

it.each([{ on: false }, { held: true }])("D1: persists in-flight OAuth rotation across PATCH %j", async patch => {
  const f = fixture(), id = { provider: "codex", accountId: "fixture-rotate-during-patch" };
  const vault = new AccountVault(f.paths);
  vault.upsert(id, { refresh: "fixture-epoch-old-refresh", chatgptAccountId: "fixture-epoch-workspace" });
  setAccountRenewalOwner(f.paths.dataDir, { ...id, owner: "syn-gateway" });
  const before = vault.beginAuthOp(id.provider, id.accountId);
  vault.cancelAuthOp(before.opId);
  let started!: () => void, patched!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { patched = resolve; });
  const mock = vi.fn<typeof fetch>(async () => {
    started();
    await Promise.all([gate, new Promise(resolve => setTimeout(resolve, 300))]);
    return Response.json({ access_token: "fixture-epoch-new-access", refresh_token: "fixture-epoch-new-refresh", expires_in: 3600 });
  });
  const g = await f.start({ fetch: mock, nativeEnv: { SYN_CODEX_OAUTH_URL: "http://localhost/mock-epoch" } });
  const account = g.url + "/api/accounts/codex/" + id.accountId;
  const lease = () => send(g.url + "/api/leases", "POST", { ...id, requester: "fixture", ttlSec: 60 });
  const owner = (owner: string) => send(g.url + "/api/renewal-ownership", "PUT", { ...id, owner });
  try {
    const pending = lease();
    void pending.catch(() => {});
    await start;
    expect((await send(account, "PATCH", { ...patch, alias: "Renamed" })).status).toBe(200);
    expect(() => vault.beginAuthOp(id.provider, id.accountId)).toThrow(StaleAuthWriteError);
    for (const next of ["magpie", "claude-cli"]) {
      const result = await owner(next);
      expect(result.status).toBe(409);
      expect(await result.text()).toContain("still in progress");
    }
    patched();
    expect((await pending).status).toBe(409);
    expect(vault.getAuth(id.provider, id.accountId)?.refresh).toBe("fixture-epoch-new-refresh");
    expect(vault.list()).toMatchObject([{ ...id, ...patch, alias: "Renamed" }]);
    expect((await lease()).status).toBe(409);
    const forbidden = await owner("claude-cli");
    expect(forbidden.status).toBe(409);
    expect(await forbidden.text()).toContain("只有 Claude");
    expect((await send(account, "PATCH", { on: true, held: false })).status).toBe(200);
    const after = vault.beginAuthOp(id.provider, id.accountId);
    expect(after.authEpoch).toBe(before.authEpoch + 1);
    vault.cancelAuthOp(after.opId);
    expect(mock).toHaveBeenCalledTimes(1);
  } finally { patched(); await g.close(); }
});

function codexCutoverFixture() {
  const f = fixture(), vault = new AccountVault(f.paths), id = { provider: "codex", accountId: "fixture-cutover-codex" };
  const file = join(f.paths.configHome, "logins.json");
  fs.writeFileSync(file, JSON.stringify([{ agent: id.provider, accountId: id.accountId, on: true,
    auth: { tokens: { access_token: "fixture-cutover-initial-access", refresh_token: "fixture-cutover-initial-refresh", account_id: "fixture-cutover-workspace" } } }]));
  return { f, vault, id, file };
}

it.each(["migrated-not-owned", "vault-missing", "vault-incomplete"])("D10: rejects verification with reason %s", async reason => {
  const { f, vault, id } = codexCutoverFixture(), g = await f.start();
  const endpoint = g.url + "/api/accounts/migrate";
  try {
    expect((await send(endpoint, "POST", { ...id, magpieStopped: true, disableInMagpie: true })).status).toBe(200);
    expect((await send(endpoint + "/verify", "POST", id)).status).toBe(200);
    if (reason === "migrated-not-owned") fs.unlinkSync(renewalOwnershipPath(f.paths.dataDir));
    else if (reason === "vault-missing") vault.delete(id.provider, id.accountId);
    else vault.upsert(id, { access: "fixture-incomplete-cutover-access", refresh: "fixture-incomplete-cutover-refresh" });
    const result = await send(endpoint + "/verify", "POST", id);
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: { reason, message: reason } });
  } finally { await g.close(); }
});

it("D11/D19: manual owner change cannot delete a newer grant; journal phase survives until rollback finishes", async () => {
  const { f, vault, id, file } = codexCutoverFixture();
  const rotated = "fixture-cutover-new-refresh";
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ access_token: "fixture-cutover-fresh-access", refresh_token: rotated, expires_in: 3600 }));
  const g = await f.start({ fetch: fetcher, nativeEnv: { SYN_CODEX_OAUTH_URL: "http://localhost/mock-cutover" } });
  const endpoint = g.url + "/api/accounts/migrate";
  const setOwner = (owner: string) => send(g.url + "/api/renewal-ownership", "PUT", { ...id, owner });
  const accountList = async () => GatewayNativeAccounts.parse(await (await fetch(g.url + "/api/accounts?provider=codex")).json()).accounts;
  const rollback = () => send(endpoint + "/rollback", "POST", { ...id, magpieStopped: true });
  try {
    expect((await send(endpoint, "POST", { ...id, magpieStopped: true, disableInMagpie: true })).status).toBe(200);
    const borrowed = await send(g.url + "/api/leases", "POST", { ...id, requester: "fixture", ttlSec: 60 });
    expect(borrowed.status).toBe(201);
    expect(await borrowed.json()).toMatchObject({ expiryTimestamp: expect.any(Number) });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const disabled = fs.readFileSync(file);
    expect((await setOwner("magpie")).status).toBe(200);
    const denied = await rollback();
    expect(denied.status).toBe(409);
    expect(await denied.text()).toContain("请先把续期归属改回 syn-gateway 再回滚");
    expect(fs.readFileSync(file)).toEqual(disabled);
    expect(vault.getAuth(id.provider, id.accountId)?.refresh).toBe(rotated);
    expect(await accountList()).toMatchObject([{ ...id, storage: "vault", renewalOwner: "magpie", cutoverPhase: "migrated" }]);
    expect((await setOwner("syn-gateway")).status).toBe(200);
    const rename = fs.renameSync.bind(fs);
    const interrupted = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file && vault.owner(id.provider, id.accountId) === "magpie") throw Error("fixture interrupted before re-enable");
      rename(from, to);
    });
    try { expect((await rollback()).status).toBe(500); }
    finally { interrupted.mockRestore(); }
    expect(await accountList()).toMatchObject([{ ...id, renewalOwner: "magpie", cutoverPhase: "auth-restored" }]);
    expect((await rollback()).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))[0]).toMatchObject({ on: true, auth: { tokens: { refresh_token: rotated } } });
    expect(vault.getAuth(id.provider, id.accountId)).toBeUndefined();
    expect((await accountList()).some(row => row.cutoverPhase)).toBe(false);
  } finally { await g.close(); }
});

it.each([false, true])("D4: bundled CLI renews and collects on the default timer; explicit zero disables both (zero=%s)", async zero => {
  const f = fixture(), vault = new AccountVault(f.paths);
  const ids = ["fixture-timer-first", "fixture-timer-second", "fixture-timer-held", "fixture-timer-unowned", "fixture-timer-excluded", "fixture-timer-off"];
  for (const [index, accountId] of ids.entries()) {
    vault.upsert({ provider: "codex", accountId, held: index === 2, on: index !== 5 }, { refresh: "fixture-default-oauth-" + accountId,
      chatgptAccountId: "fixture-default-workspace-" + index });
    if (index !== 3) setAccountRenewalOwner(f.paths.dataDir, { provider: "codex", accountId, owner: "syn-gateway" });
  }
  updateSelector(f.paths.dataDir, s => { s.excluded.codex = [ids[4]]; });
  const calls: string[] = [];
  let failFirst = true;
  const upstream = http.createServer((req, res) => {
    const quota = req.url === "/usage";
    const workspace = req.headers["chatgpt-account-id"];
    calls.push(quota ? String(workspace) : "renew");
    req.resume();
    const fail = quota && workspace === "fixture-default-workspace-0" && failFirst;
    if (fail) failFirst = false;
    res.writeHead(fail ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(quota ? { plan_type: "plus" } : { access_token: "fixture-default-timer-access", expires_in: 7200 }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const local = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
  // The child preloader accelerates only the production 300 s interval, not the
  // CLI parser or renewal/collection implementation. It reports each tick.
  const clock = join(f.paths.dataDir, "timer-fixture.cjs"), ticks = join(f.paths.dataDir, "ticks");
  fs.writeFileSync(clock, [
    'const fs = require("node:fs"), real = global.setInterval;',
    'global.setInterval = (fn, ms, ...args) => ms === 300000 ? real(() => {',
    '  fs.appendFileSync(' + JSON.stringify(ticks) + ', "x"); fn(...args);',
    '}, 75) : real(fn, ms, ...args);',
  ].join("\n"));
  const child = spawn(process.execPath, ["--require", clock, "dist/main/account-gateway.cjs", "--port", "0", "--mcp-port", "0",
    "--state-dir", f.paths.stateDir, "--config-home", f.paths.configHome, "--lenny-home", f.paths.lennyHome,
    "--log-dir", join(f.paths.dataDir, "logs"), ...(zero ? ["--refresh-ms", "0"] : [])], {
    env: { ...process.env, HOME: f.paths.dataDir, SYN_SECRET_STORE: "file", SYN_CODEX_OAUTH_URL: local + "/oauth", SYN_CODEX_USAGE_URL: local + "/usage" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(child, "close"), lines = createInterface({ input: child.stdout });
  const cache = new QuotaCache(f.paths.stateDir);
  try {
    await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(3000) }), closed.then(() => { throw Error("Gateway exited early"); })]);
    if (zero) {
      await new Promise(resolve => setTimeout(resolve, 380));
      expect(fs.existsSync(ticks)).toBe(false);
      expect(calls).toEqual([]);
      expect(cache.read().revision).toBe(0);
    } else {
      await vi.waitFor(() => {
        expect(cache.read().entries.filter(e => e.plan === "plus").map(e => e.accountId).sort()).toEqual(ids.slice(0, 2));
      }, { timeout: 2500 });
      expect(calls.slice(0, 4)).toEqual(["renew", "renew", "fixture-default-workspace-0", "fixture-default-workspace-1"]);
      expect(calls.filter(call => call === "renew")).toHaveLength(2);
      expect(fs.statSync(ticks).size).toBeGreaterThanOrEqual(6);
      expect(vault.getAuth("codex", ids[0])?.access).toBe("fixture-default-timer-access");
    }
  } finally {
    lines.close(); child.kill(); await closed;
    await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
  }
});

it("keeps a shared HTTP lease when the second borrower disconnects during renewal", async () => {
  const f = fixture(), id = {provider:"warp",accountId:"shared-disconnect"};
  new AccountVault(f.paths).upsert(id,{access:"fixture-expired",refresh:"fixture-refresh",expires:Date.now()-1000});
  setAccountRenewalOwner(f.paths.dataDir,{...id,owner:"syn-gateway"});
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const refresh = vi.fn(async () => { await gate; return {access:"fixture-renewed",expires:Date.now()+300_000}; });
  const g = await f.start({plugins:{warp:()=>({auth:{refresh}})}});
  const issue = vi.spyOn(AccountVault.prototype,"issueLease");
  const events = vi.spyOn(http.ServerResponse.prototype,"emit");
  const url = g.url+"/api/leases", body = {...id,requester:"fixture",ttlSec:120};
  const abort = new AbortController();
  try {
    const first = send(url,"POST",body);
    await vi.waitFor(()=>expect(refresh).toHaveBeenCalledOnce());
    const second = fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),signal:abort.signal});
    await vi.waitFor(()=>expect(issue).toHaveBeenCalledTimes(2));
    abort.abort();
    await expect(second).rejects.toHaveProperty("name","AbortError");
    await vi.waitFor(()=>expect(events.mock.calls.some(([event],i)=>event==="close" && events.mock.contexts[i] instanceof http.ServerResponse && !(events.mock.contexts[i] as http.ServerResponse).writableEnded)).toBe(true));
    release();
    const reply = await first;
    expect(reply.status).toBe(201);
    const {leaseId} = await reply.json();
    expect((await (await fetch(url)).json()).leases).toEqual([expect.objectContaining({leaseId})]);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally { release(); abort.abort(); issue.mockRestore(); events.mockRestore(); await g.close(); }
});

it.each(["vault only", "legacy login", "roster failure"])("removes an enabled account and its live leases only with its consumed deletion receipt (%s)",async scenario=>{
  const f=fixture(), id={provider:"cursor",accountId:"receipt-fixture"};
  const vault=new AccountVault(f.paths);
  updateSelector(f.paths.dataDir,s=>{s.order.cursor = [id.accountId,"next"];});
  if (scenario === "legacy login") fs.writeFileSync(join(f.paths.configHome,"logins.json"),
    JSON.stringify([{agent:"cursor",user:id.accountId,on:true}]));
  vault.upsert(id,{access:"fixture-live-grant",expires:Date.now()+3600000});
  const {GavelGate,digestArgs}=await import("../kernel/gavelGate");
  const gate=new GavelGate(f.paths.dataDir);
  const g=await f.start({
    redeemAccountDelete: async (opts) => {
      gate.redeemConsumedAccountDelete(opts.ticketId, opts.input, opts.target);
      return { ok: true };
    },
  });
  try {
    const {storageId}=await (await fetch(g.url+"/status")).json();
    const route=g.url+"/api/accounts/cursor/receipt-fixture";
    const ticketInput={agent:id.provider,email:id.accountId};
    const target=g.url+" · storageId="+storageId;
    const args={input:ticketInput,bind:{poolRemoved:true,target}};
    const issue=()=>gate.requestTicket({caller:"desktop",capabilityId:"gateway_account_delete",category:"destructive_delete",summary:"将同时移出号池",args});
    const ticket=issue();
    const proof={ticketId:ticket.id,input:ticketInput,target};
    const del=(ticketId=ticket.id)=>send(route,"DELETE",{...proof,ticketId},{"x-syn-storage-id":storageId});
    expect((await send(route,"DELETE")).status).toBe(428);
    expect((await del()).status).toBe(409);
    expect(vault.list()[0].on).not.toBe(false);
    expect((await send(g.url+"/api/leases","POST",{...id,requester:"receipt-fixture",ttlSec:60})).status).toBe(201);
    gate.confirmTicket(ticket.id);
    gate.consumeConfirmedTicket(ticket.id,{capabilityId:ticket.capabilityId,argsDigest:digestArgs(args)});
    expect((await send(route,"DELETE",{...proof,target:"different · storageId="+storageId},{"x-syn-storage-id":storageId})).status).toBe(409);
    expect((await send(g.url+"/api/accounts/claude-team/fixture","DELETE")).status).toBe(403);
    const roster = join(f.paths.stateDir, "accounts/roster.json");
    if (scenario === "roster failure") {
      fs.renameSync(roster,roster+".saved");
      fs.mkdirSync(roster);
      expect((await del()).status).toBe(500);
    } else {
      expect((await del()).status).toBe(200);
      expect(vault.list()).toEqual([]);
      expect(readSelector(f.paths.dataDir).order.cursor).toEqual(["next"]);
    }
    // F-009: on roster failure (500), selector rolls back cleanly AND the ticket is NOT burned so retry succeeds!
    expect(removed(readSelector(f.paths.dataDir), "cursor", id.accountId)).toBe(false);
    if (scenario === "legacy login") {
      expect(hasTombstone(readTombstones(f.paths.dataDir), "cursor", id.accountId)).toBe(true);
      const response = await fetch(g.url + "/api/accounts");
      expect((await response.json()).accounts.some((a: { accountId: string }) => a.accountId === id.accountId)).toBe(false);
      expect((await send(g.url+"/api/leases","POST",{...id,requester:"another",ttlSec:60})).status).toBe(404);
    }
    if (scenario === "roster failure") {
      expect((await send(g.url+"/api/leases","POST",{...id,requester:"another",ttlSec:60})).status).toBe(201);
      fs.rmdirSync(roster);
      fs.renameSync(roster+".saved",roster);
      expect((await del()).status).toBe(200);
      expect(vault.list()).toEqual([]);
      const selector = readSelector(f.paths.dataDir);
      expect(selector.order.cursor).toEqual(["next"]);
      expect(removed(selector,id.provider,id.accountId)).toBe(false);
      expect((await del()).status).toBe(404);
    } else {
      expect((await (await fetch(g.url+"/api/leases")).json()).leases).toEqual([]);
      expect((await del()).status).toBe(404);
    }
  } finally { await g.close(); }
});

it("returns just the redacted upstream 4xx message without upstream headers or error metadata",async()=>{
  const f=fixture();
  fs.writeFileSync(join(f.paths.configHome,"providers.json"),JSON.stringify({providers:[{id:"warp"}]}));
  fs.writeFileSync(join(f.paths.lennyHome,"unified-catalog.json"),JSON.stringify({models:[{id:"fixture",name:"fixture",sources:[{id:"fixture",provider:"warp"}]}]}));
  const vault=new AccountVault(f.paths);
  vault.upsert({provider:"warp",accountId:"redaction-fixture",on:true},{access:"warp-redaction-access",expires:Date.now()+300_000});
  const plugin=()=>({provider:{async models(){return {fixture:{displayId:"fixture",modelId:"fixture",name:"fixture"}}}},auth:{loader:async()=>({fetch:async()=>Response.json({error:{message:"bad parameter Authorization: Bearer abcdefghijklmnop",extra:"private"}},{status:422,headers:{"x-private":"private"}})})}});
  const g=await f.start({plugins:{warp:plugin}});
  try {
    const reply=await send(g.url+"/v1/chat/completions","POST",{model:"fixture"});
    expect(reply.status).toBe(422);
    const body=await reply.json();
    expect(body).toMatchObject({error:{message:expect.stringContaining("bad parameter")}});
    expect(JSON.stringify(body)).not.toMatch(/private|abcdefghijklmnop/);
    expect(reply.headers.get("x-private")).toBeNull();
  } finally {await g.close();}
});

it.each(["timeout","reset","nested reset","401","invalid_grant"])("I4 classifies plugin renewal %s before issuing a degraded lease",async kind=>{
  const f = fixture(), id = {provider:"warp", accountId:"renewal-slot"};
  const {PluginTimeoutError} = await import("./pluginHost");
  const vault = new AccountVault(f.paths);
  vault.upsert(id,{access:"fixture-renewal-grant",refresh:"fixture-refresh-token",expires:Date.now()+180_000});
  setAccountRenewalOwner(f.paths.dataDir,{...id,owner:"syn-gateway"});
  const refresh = vi.fn(async () => {
    if (kind === "timeout") throw new PluginTimeoutError();
    if (kind === "401") throw Object.assign(Error("access denied"),{status:401,code:"ECONNRESET"});
    if (kind === "invalid_grant") throw Object.assign(Error("invalid_grant"),{code:"ECONNRESET"});
    if (kind === "nested reset") throw Error("fetch failed",{cause:{code:"ECONNRESET",detail:"fixture private cause"}});
    throw {code:"ECONNRESET"};
  });
  const g = await f.start({plugins:{warp:()=>({auth:{refresh}})}});
  try {
    const response = await send(g.url+"/api/leases","POST",{...id,requester:"fixture",ttlSec:500});
    expect(refresh).toHaveBeenCalledTimes(1);
    if (kind === "401" || kind === "invalid_grant") expect(response.ok).toBe(false);
    else {
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({access:"fixture-renewal-grant",renewable:false});
    }
  } finally {await g.close();}
});

it.each(["ECONNRESET","UNKNOWN_PRIVATE_CODE"])("J3 filters nested renewal codes over the worker wire (%s)",async code=>{
  const f=fixture(), id={provider:"warp",accountId:"wire-slot"};
  new AccountVault(f.paths).upsert(id,{access:"fixture-wire-access",refresh:"fixture-wire-refresh",expires:Date.now()+180_000});
  setAccountRenewalOwner(f.paths.dataDir,{...id,owner:"syn-gateway"});
  const worker=join(f.paths.configHome,"worker.mjs");
  fs.writeFileSync(worker,'import {runPluginWorker} from '+JSON.stringify(new URL("./pluginWorker.ts",import.meta.url).href)+';await runPluginWorker();');
  const dir=join(f.paths.configHome,"plugins/opencode-warp-oz");
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(join(dir,"index.mjs"),'export default () => ({auth:{refresh(){throw Error("connection failed",{cause:{code:'+JSON.stringify(code)+',detail:"fixture private cause"}})}}});');
  const g=await f.start({workerEntry:worker});
  try {
    const response=await send(g.url+"/api/leases","POST",{...id,requester:"fixture",ttlSec:500});
    expect(response.status===201).toBe(code==="ECONNRESET");
    expect(await response.text()).not.toMatch(/fixture private cause|UNKNOWN_PRIVATE_CODE/);
  } finally {await g.close();}
});
