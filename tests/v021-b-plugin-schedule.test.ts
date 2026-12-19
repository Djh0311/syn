import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AccountVault } from "../src/account-gateway/accountVault";
import { DEFAULT_REFRESH_MS, startGateway } from "../src/account-gateway/server";
import { PluginHost, type Plugin } from "../src/account-gateway/pluginHost";

const minute = 60_000;
it("runs enabled plugin sources without a refresh callback and enforces serial slots, jitter and per-account backoff", async () => {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const root = fs.mkdtempSync(join(tmpdir(), "syn-schedule-")), stateDir = join(root, "state");
  const providers = ["cursor", "factory", "devin"] as const;
  const calls = new Map<string, number[]>(), busy = new Map<string, number>();
  let maximum = 0;
  const plugin: Plugin = () => ({ auth: { usage: async (get, provider) => {
    const { accountId } = await get(), source = provider.id;
    const n = (busy.get(source) ?? 0) + 1;
    busy.set(source, n);
    maximum = Math.max(maximum, n);
    const starts = calls.get(accountId) ?? [];
    starts.push(Date.now());
    calls.set(accountId, starts);
    await new Promise(r => setTimeout(r, 10));
    busy.set(source, n - 1);
    const code = accountId.split("-")[1];
    if (code !== "ok" && starts.length === 1) {
      if (code === "401") return { error: "Your sign-in has expired", signIn: "expired" };
      if (code === "403") return { error: { statusCode: 403 } };
      throw Object.assign(Error("synthetic upstream detail"), { status: Number(code) });
    }
    return { remainingPct: 39 };
  } } });
  const slots = providers.flatMap((s, i) => [s + "-" + [401, 403, 429][i], s + "-ok"].map(id =>
    [s + "#" + id, { access: "test-access-" + s }]));
  fs.writeFileSync(join(root, "plugin-auth.json"), JSON.stringify(Object.fromEntries(slots.filter(([key]) => key !== "devin#devin-ok"))), { mode: 0o600 });
  const vault = new AccountVault({ stateDir, dataDir: root });
  vault.upsert({ provider: "devin", accountId: "devin-ok", on: true },
    { access: "vault-access-fixture", expires: Date.now() + 86400_000 });
  vault.close();
  const start = Date.now();
  const gateway = await startGateway({ stateDir, dataDir: root, configHome: root, lennyHome: root,
    port: 0, mcpPort: 0, refreshMs: DEFAULT_REFRESH_MS, plugins: { devin: plugin, factory: plugin, cursor: plugin }, onLog() {} });
  try {
    await vi.advanceTimersByTimeAsync(35 * minute);
    expect(calls.size).toBe(6);
    const statuses = await (await fetch("http://127.0.0.1:" + gateway.port + "/api/plugins/status")).json();
    for (const [i, source] of providers.entries()) {
      const status = statuses.plugins.find((s: { source: string }) => s.source === source);
      expect(status.lastError).toBe("HTTP " + [401, 403, 429][i] + (source === "factory" ? " · 退避 2 小时" : " · 退避 2 分钟"));
      if (source === "factory") expect(status.cooldownUntil).toBeGreaterThan(start + 144 * minute);
    }
    const file = join(stateDir, "quotas-cache.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const cachedEntries = JSON.parse(fs.readFileSync(file, "utf8")).entries as Array<{ accountId?: string; authState?: string; needsReauth?: boolean; lastErrorCode?: string }>;
    // F-047/F-068: All 6 slots are cached (3 ok + 3 failed attempts with lastErrorCode), and quota 401 never marks authState=expired.
    expect(cachedEntries).toHaveLength(6);
    expect(cachedEntries.filter((e) => e.authState !== "expired")).toHaveLength(6);
    expect(cachedEntries.find((e) => e.accountId === "cursor-401")).toMatchObject({ lastErrorCode: "upstream_error" });
    expect(cachedEntries.find((e) => e.accountId === "cursor-401")?.needsReauth).not.toBe(true);
    await vi.advanceTimersByTimeAsync(113 * minute);
    for (const [id, times] of calls) if (id.endsWith("-403")) expect(times).toHaveLength(1); else expect(times.length).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(65 * minute);
    for (const [id, times] of calls) {
      expect(times.length).toBeGreaterThan(1);
      if (id.endsWith("-403")) expect(times[1] - times[0]).toBeGreaterThanOrEqual(120 * minute);
      for (let i = 1; i < times.length; i++) {
        expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(24 * minute);
        if (id.endsWith("-ok")) expect(times[i] - times[i - 1]).toBeLessThanOrEqual(36 * minute);
      }
    }
    expect(maximum).toBe(1);
  } finally {
    await gateway.close();
    const count = [...calls.values()].flat().length;
    await vi.advanceTimersByTimeAsync(37 * minute);
    expect([...calls.values()].flat()).toHaveLength(count);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("marks only interpreted successes and backs off expired rows and thrown authorization failures per account", async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(join(tmpdir(), "syn-slot-errors-"));
  const calls: string[] = [];
  const host = new PluginHost(dir, { getAuth: async (_s, ctx) => ({ accountId: ctx?.accountId }),
    plugins: { devin: () => ({ auth: { usage: async get => {
      const { accountId } = await get();
      calls.push(accountId);
      if (accountId === "expired") return { accounts: [{ signIn: "expired", error: "sign-in has expired" }] };
      if (accountId === "object") return { error: { message: "please sign in again" } };
      if (accountId === "generic") return { accounts: [{ error: { detail: "unknown" } }] };
      if (accountId === "thrown") throw Error("HTTP 403");
      return { remainingPct: 50 };
    } } }) } });
  try {
    const collect = async (id: string) => (await host.collectAllUsage(["devin"], id))[0];
    const lastOk = () => host.getPluginStatuses().find(s => s.source === "devin")?.lastOkAt;
    expect((await collect("ok")).ok).toBe(true);
    const at = lastOk();
    await vi.advanceTimersByTimeAsync(10);
    for (const id of ["expired", "object", "thrown", "generic"]) expect((await collect(id)).ok).toBe(false);
    expect(lastOk()).toBe(at);
    await vi.advanceTimersByTimeAsync(2 * minute - 1);
    for (const id of ["expired", "object", "thrown"]) {
      expect((await collect(id)).ok).toBe(false);
      expect(calls.filter(c => c === id)).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(1);
    for (const id of ["expired", "object"]) {
      await collect(id);
      expect(calls.filter(c => c === id)).toHaveLength(2);
    }
    await collect("thrown");
    expect(calls.filter(c=>c === "thrown")).toHaveLength(1);
    await host.collectAllUsage(["devin"],"thrown",true);
    await host.collectAllUsage(["devin"],"thrown",true);
    expect(calls.filter(c=>c === "thrown")).toHaveLength(2);
    expect(lastOk()).toBe(at);
  } finally { await host.close(); vi.useRealTimers(); fs.rmSync(dir, { recursive: true }); }
});

it("waits for a timed-out in-process hook to finish before starting its sibling", async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(join(tmpdir(), "syn-hook-drain-"));
  const calls: string[] = [];
  const host = new PluginHost(dir, { usageTimeoutMs: 10, cooldownMs: 1, listAccounts: () => ["one", "two"],
    getAuth: async (_s, ctx) => ({ accountId: ctx?.accountId }),
    plugins: { devin: () => ({ auth: { usage: async get => {
      const { accountId } = await get();
      calls.push(accountId);
      if (accountId === "one") await new Promise(r => setTimeout(r, 100));
      return { remainingPct: 30 };
    } } }) } });
  try {
    const batch = host.collectAllUsage(["devin"]);
    await vi.advanceTimersByTimeAsync(90);
    expect(calls).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(11);
    expect((await batch).map(r => r.ok)).toEqual([false, true]);
    expect(calls).toEqual(["one", "two"]);
  } finally { await host.close(); vi.useRealTimers(); fs.rmSync(dir, { recursive: true }); }
});

it("J3 throttles healthy manual slot refreshes for 45 seconds without changing status", async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(join(tmpdir(),"manual-slot-"));
  const usage = vi.fn(async () => ({remainingPct:50}));
  const host = new PluginHost(dir,{getAuth:async()=>({accountId:"slot"}),plugins:{devin:()=>({auth:{usage}})}});
  try {
    const run = async () => (await host.collectAllUsage(["devin"],"slot",true))[0];
    expect((await run()).ok).toBe(true);
    const status = host.getPluginStatuses();
    await vi.advanceTimersByTimeAsync(44_999);
    expect(await run()).toMatchObject({ok:false,error:"刚刷新过，请稍后再试",durationMs:0});
    expect(host.getPluginStatuses()).toEqual(status);
    expect(usage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await run()).ok).toBe(true);
    expect(usage).toHaveBeenCalledTimes(2);
  } finally {await host.close(); vi.useRealTimers(); fs.rmSync(dir,{recursive:true});}
});
