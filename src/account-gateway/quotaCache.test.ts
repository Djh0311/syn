import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { QuotaCache, normalizePluginQuota } from "./quotaCache";
import { AccountVault } from "./accountVault";
import { updateSelector } from "../infra/gateway/selector";
import { startGateway } from "./server";

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "syn-quota-test-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
it("persists normalized, versioned records without plugin data and rejects timestamp regression", () => {
  const root = fixture(), cache = new QuotaCache(root), accountId = "mock-user", marker = "opaque-fixture-value";
  expect(cache.read()).toMatchObject({ version: 1, revision: 0, entries: [] });
  const entries = normalizePluginQuota("cursor", { accountId, auth: { access: marker }, windows: [
    { name: "Cursor Models", used: 35, resetsAt: "2027-01-01T00:00:00.000Z", junk: marker }, { name: marker, used: 10 },
  ], readAt: "2027-01-01T00:00:00Z" });
  expect(cache.update(entries)).toMatchObject({ revision: 1, entries: [{ accountId, windows: [{ name: "Cursor Models", remainingPct: 65 }] }] });
  cache.update(normalizePluginQuota("cursor", { accountId, readAt: "2026-01-01T00:00:00Z", remaining: 2 }));
  expect(new QuotaCache(root).read()).toMatchObject({ revision: 1, entries: [{ windows: [{ remainingPct: 65 }] }] });
  const file = join(root, "quotas-cache.json");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(file, "utf8")).not.toContain(marker);
});
it("accepts harmless cache extensions and preserves a damaged generation before recovery", () => {
  const root = fixture(), cache = new QuotaCache(root), file = join(root,"quotas-cache.json");
  fs.writeFileSync(file,JSON.stringify({version:1,revision:18,updatedAt:null,entries:[],future:true}),{mode:0o644});
  expect(cache.read()).toEqual({version:1,revision:18,updatedAt:null,entries:[]});
  fs.writeFileSync(file,"damaged");
  expect(cache.read().revision).toBeGreaterThanOrEqual(18);
  const old = fs.readdirSync(root).find(name=>name.startsWith("quotas-cache.json.corrupt-"))!;
  expect(fs.readFileSync(join(root,old),"utf8")).toBe("damaged");
  fs.linkSync(file,join(root,"another-link"));
  expect(() => cache.read()).toThrow();
  expect(() => cache.update([{provider:"claude",accountId:"x",readAt:new Date().toISOString(),windows:[]}])).toThrow();
});
it("collects into the durable cache and immediately refreshes quota and compatibility views", async () => {
  // [旧预期：cursor 插件采集 → 新预期：Batch 3 摘除 cursor 旧插件后改由唯一现役插件源 warp 验证插件额度采集链 → 依据：Delivery 4]
  const root = fixture(), accountId = "fixture-quota-user";
  fs.writeFileSync(join(root, "providers.json"), JSON.stringify({ providers: [{ id: "warp", accounts: [{ accountId }] }] }));
  fs.writeFileSync(join(root, "quotas.json"), JSON.stringify({ ["warp/" + accountId]: { at: "2025-01-01T00:00:00.000Z", quota: { user: accountId, windows: [{ name: "Warp Credits", remainingPct: 5 }] } } }));
  const gw = await startGateway({ port: 0, mcpPort: 0, stateDir: root, configHome: root, lennyHome: root, onLog() {},
    getAuth: async () => ({ accountId }), plugins: { warp: () => ({ auth: { async usage(get) { await get(); return { windows: [{ name: "Warp Credits", remainingPct: 80 }] }; } } }) } });
  try {
    const url = "http://127.0.0.1:" + gw.port;
    const view = async () => (await (await fetch(url + "/api/quotas")).json()).sources.find((s: { id: string }) => s.id === "warp");
    expect((await view()).accounts[0].windows[0].remainingPct).toBe(5);
    const reply = await fetch(url + "/api/plugins/usage/collect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sources: ["warp"] }) });
    expect(reply.status).toBe(200);
    expect((await view()).accounts[0].windows[0].remainingPct).toBe(80);
    expect(await (await fetch(url + "/api/vault/status")).json()).toMatchObject({ quotaRevision: 1 });
    expect(await (await fetch(url + "/v1/magpie/quotas?kept=1")).json()).toMatchObject({ data: [{ provider: "warp", user: accountId, windows: [{ used: 20 }] }] });
    expect(await (await fetch(url + "/api/quotas/cache")).json()).toMatchObject({ ["warp/" + accountId]: { quota: { windows: [{ remainingPct: 80 }] } } });
  } finally { await gw.close(); }
});

it("F19/F18: targets a nonpreferred account and distinguishes writes, unchanged results and empty results", async () => {
  const root = fixture();
  const vault = new AccountVault({ stateDir: root, dataDir: root });
  for (const [accountId, preferred] of [["fixture-first", true], ["fixture-second", false]] as const)
    vault.upsert({ provider: "warp", accountId, preferred }, { access: "fixture-access-" + accountId, expires: Date.now() + 300_000 });
  vi.useFakeTimers({toFake:["Date"]});
  onTestFinished(()=>{vi.useRealTimers();});
  let empty = false;
  const cache = new QuotaCache(root);
  cache.update(normalizePluginQuota("warp", { accountId: "fixture-first", readAt: "2027-01-01T00:00:00Z", remaining: 55 }));
  const gw = await startGateway({ port: 0, mcpPort: 0, stateDir: root, configHome: root, lennyHome: root, onLog() {},
    redeemAccountDelete: async () => ({ ok: true }),
    plugins: { warp: () => ({ auth: { async usage(get) {
      const auth = await get();
      expect(auth.accountId).toBe("fixture-second");
      return empty ? { pid: 123 } : { remaining: 0, readAt: "2027-01-02T00:00:00Z" };
    } } }) } });
  try {
    const url = "http://127.0.0.1:" + gw.port + "/api/plugins/usage/collect";
    const collect = (sources: string[]) => fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sources, accountId: "fixture-second" }) });
    expect((await collect(["cursor", "warp"])).status).toBe(400);
    const result = await collect(["warp"]);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ quotaRevision: 2, results: [{ source: "warp", accountId: "fixture-second", ok: true, wrote: true }] });
    expect(cache.read().entries).toMatchObject([
      { accountId: "fixture-first", windows: [{ remainingPct: 55 }] },
      { accountId: "fixture-second", windows: [{ remainingPct: 0 }] },
    ]);
    vi.setSystemTime(Date.now()+45_000);
    expect(await (await collect(["warp"])).json()).toMatchObject({ quotaRevision: 2, results: [{ wrote: false, ok: true }] });
    empty = true;
    vi.setSystemTime(Date.now()+45_000);
    expect(await (await collect(["warp"])).json()).toMatchObject({ quotaRevision: 2, results: [{ wrote: false, ok: true }] });
    const base = "http://127.0.0.1:" + gw.port;
    const { storageId } = await (await fetch(base + "/status")).json() as { storageId: string };
    const account = base + "/api/accounts/warp/fixture-second";
    const disabled = await fetch(account, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"on":false}' });
    expect(disabled.status).toBe(200);
    expect((await fetch(account, {
      method: "DELETE",
      headers: { "content-type": "application/json", "X-Syn-Storage-Id": storageId },
      body: JSON.stringify({
        ticketId: randomUUID(),
        input: { agent: "warp", email: "fixture-second" },
        target: `${base} · storageId=${storageId}`,
      }),
    })).status).toBe(200);
    expect(await (await fetch(base + "/api/accounts")).json()).toMatchObject({ accounts: [{ accountId: "fixture-first" }] });
    expect(cache.read()).toMatchObject({ revision: 3, entries: [{ accountId: "fixture-first" }] });
    expect(cache.read().entries).toHaveLength(1);
  } finally { await gw.close(); }
});

it("F20: the Magpie DTO exposes used percentages and kept-account filtering", async () => {
  const root = fixture(), provider = "cursor";
  const ids = ["exhausted-fixture", "disabled-fixture", "excluded-fixture"];
  const readAt = new Date().toISOString();
  fs.writeFileSync(join(root, "providers.json"), JSON.stringify({ providers: [{ id: provider, accounts: ids.map((accountId, i) => ({ accountId, on: i !== 1 })) }] }));
  new QuotaCache(root).update(ids.flatMap(accountId => normalizePluginQuota(provider, { accountId, readAt, plan: "Fixture Plan",
    windows: [{ name: "Cursor Models", pool: "models", family: "fixture", remainingPct: 0, resetsAt: "2027-07-01T00:00:00.000Z" }] })));
  updateSelector(root, s => { s.excluded[provider] = [ids[2]]; });
  const gw = await startGateway({ port: 0, mcpPort: 0, stateDir: root, configHome: root, lennyHome: root, onLog() {} });
  try {
    const url = "http://127.0.0.1:" + gw.port + "/v1/magpie/quotas";
    const { data } = await (await fetch(url + "?kept=1")).json();
    expect(data).toHaveLength(1);
    // Legacy _kept_quotas/live_windows: iterate .data, locate provider/user,
    // use readAt as freshness and compute remaining from the used percentage.
    const selected = data.find((r: { provider: string; user: string; readAt: string }) => r.provider === provider && r.user === ids[0] && r.readAt === readAt);
    expect(selected).toMatchObject({ plan: "Fixture Plan", windows: [{ name: "Cursor Models", pool: "models", family: "fixture", used: 100, resetsAt: "2027-07-01T00:00:00.000Z" }] });
    expect(selected.windows.every((w: { used: number }) => 100 - w.used <= 0)).toBe(true);
    expect((await (await fetch(url)).json()).data).toHaveLength(3);
  } finally { await gw.close(); }
});

it("K3 keeps the quota revision monotonic after the cache file disappears", () => {
  const root = fixture(), cache = new QuotaCache(root);
  const update = (remaining: number) => cache.update(normalizePluginQuota("cursor",{accountId:"slot",remaining}));
  update(10);
  const before = update(20).revision;
  fs.unlinkSync(join(root,"quotas-cache.json"));
  expect(cache.read().revision).toBe(before);
  expect(update(30).revision).toBeGreaterThan(before);
});
