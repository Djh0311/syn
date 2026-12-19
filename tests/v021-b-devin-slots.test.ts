import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { PluginHost } from "../src/account-gateway/pluginHost";
import { AccountVault } from "../src/account-gateway/accountVault";
import { migrateAccountFromMagpie, rollbackAccountMigration, verifyAccountMigration } from "../src/account-gateway/magpieCutover";
import { startGateway } from "../src/account-gateway/server";

function setup(doc: object) {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-devin-"));
  onTestFinished(() => fs.rmSync(dataDir, { force: true, recursive: true }));
  fs.writeFileSync(join(dataDir, "plugin-auth.json"), JSON.stringify(doc), { mode: 0o600 });
  return { provider: "devin", dataDir, configHome: dataDir, stateDir: join(dataDir, "state"), lennyHome: dataDir };
}
const auth = { access: "synthetic-private-value" }, email = "member@example.test";
it.each([
  [{ devin: { email, ...auth } }, email],
  [{ "devin#slotA": auth }, "slotA"],
  [{ devin:{metadata:{email,server:"workspace"},...auth} }, email+" · workspace"],
  [{ ["devin#"+email+" · slotA"]:auth }, email+" · slotA"],
  [{ devin: { slots: { slotB: { metadata: { email }, ...auth } } } }, email],
] as const)("locates plain, suffixed and nested metadata identities", async (doc, accountId) => {
  await expect(migrateAccountFromMagpie({ ...setup(doc), accountId, dryRun: true })).resolves.toMatchObject({ accountId });
});

it.each([true, false])("returns masked HTTP conflicts when all slots share validity (%s)", async live => {
  const expires = Date.now() + (live ? 60_000 : -60_000);
  const record = { metadata: { email }, ...auth, expires };
  const paths = setup({ "devin#private-slot-a": record, "devin#private-slot-b": record });
  const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, refreshMs: 0 });
  try {
    const res = await fetch("http://127.0.0.1:" + gw.port + "/api/accounts/migrate", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "devin", accountId: email, dryRun: true }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(new Set(body.error.slots).size).toBe(2);
    expect(JSON.stringify(body)).not.toMatch(/private|member@example/);
  } finally { await gw.close(); }
});

it("selects the sole unexpired slot and disables only that slot", async () => {
  const paths = setup({ "devin#old": { ...auth, metadata: { email }, expiresAt: Date.now() - 5000, on: true },
    "devin#current": { ...auth, metadata: { email }, expires_at: new Date(Date.now() + 86400_000).toISOString(), on: true } });
  const report = await migrateAccountFromMagpie({ ...paths, accountId: email, magpieStopped: true, disableInMagpie: true });
  expect(report.selectedSlot).toMatch(/^slot-[a-f0-9]+$/);
  const doc = JSON.parse(fs.readFileSync(join(paths.configHome, "plugin-auth.json"), "utf8"));
  expect(doc["devin#old"].on).toBe(true);
  expect(doc["devin#current"].on).toBe(false);
});

it("serializes concurrent batches across all external and vault slots with independent results", async () => {
  const paths = setup({ "devin#one": auth, "devin#two": auth });
  let active = 0, max = 0;
  const host = new PluginHost(paths.configHome, {
    listAccounts: () => ["three"],
    getAuth: async (_source, context) => ({ accountId: context?.accountId }),
    plugins: { devin: () => ({ auth: { usage: async get => {
      const { accountId } = await get();
      max = Math.max(max, ++active);
      await new Promise(r => setTimeout(r, 1));
      active--;
      return { user: accountId, remainingPct: 42 };
    } } }) },
  });
  try {
    for (const batch of await Promise.all([host.collectAllUsage(["devin"]), host.collectAllUsage(["devin"])]))
      expect(batch.map(r => [r.accountId, r.data?.user, r.ok])).toEqual(["three", "one", "two"].map(id => [id, id, true]));
    expect(max).toBe(1);
  } finally { await host.close(); }
});

it("preserves slot attribution when the plugin reports the same email for two distinct credentials", async () => {
  const paths = setup({ "devin#first": { access: "mock-a", metadata: { email } },
    "devin#second": { access: "mock-b", metadata: { email } } });
  const host = new PluginHost(paths.configHome, {
    plugins: { devin: () => ({ auth: { usage: async get => {
      const handle = await get();
      return { user: handle.email, remainingPct: handle.access === "mock-a" ? 25 : 50 };
    } } }) },
  });
  try {
    const results = await host.collectAllUsage(["devin"]);
    expect(results.map(r => [r.accountId, r.data?.accountId, r.data?.remainingPct])).toEqual([
      ["first", "first", 25], ["second", "second", 50],
    ]);
  } finally { await host.close(); }
});

it.each(["added", "modified", "legacy"] as const)("refuses rollback before changing any store when the source is %s", async change => {
  const record = { ...auth, email, on: true, expires: Date.now() + 50000 };
  const paths = setup({ "devin#first": record }), options = { ...paths, accountId: email, magpieStopped: true, disableInMagpie: true };
  const vault = new AccountVault(paths);
  try {
    await migrateAccountFromMagpie(options, vault);
    const dir = join(paths.stateDir, "accounts/cutover");
    const journal = join(dir, fs.readdirSync(dir).find(name => name.endsWith(".json"))!);
    const saved = JSON.parse(fs.readFileSync(journal, "utf8"));
    expect(saved.rows[0].slot).toMatch(/^slot-[a-f0-9]{16}$/);
    if (change === "legacy") {
      delete saved.rows[0].slot;
      delete saved.rows[0].peers;
      fs.writeFileSync(journal, JSON.stringify(saved));
    }
    const file = join(paths.configHome, "plugin-auth.json");
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    if (change === "modified") doc["devin#first"].access = "synthetic-edit";
    else doc["devin#new"] = record;
    fs.writeFileSync(file, JSON.stringify(doc));
    const before = [file, journal].map(f => fs.readFileSync(f));
    const grant = vault.getAuth("devin", email);
    expect(() => verifyAccountMigration(options, vault)).toThrow(expect.objectContaining({ statusCode: 409 }));
    if (change === "added") {
      await rollbackAccountMigration(options, vault);
      expect(JSON.parse(fs.readFileSync(file,"utf8"))["devin#new"]).toEqual(record);
      return;
    }
    await expect(rollbackAccountMigration(options, vault)).rejects.toMatchObject({ statusCode: 409 });
    expect([file, journal].map(f => fs.readFileSync(f))).toEqual(before);
    expect(vault.getAuth("devin", email)).toEqual(grant);
    expect(vault.owner("devin", email)).toBe("syn-gateway");
  } finally { vault.close(); }
});

it("pins both array and object roster copies across reordering and logs only the chosen masked slot", async () => {
  const paths = setup({ "devin#old": { ...auth, email, expires: 1 }, "devin#good": { ...auth, email, expires: Date.now() + 120000 } });
  const roster = join(paths.configHome, "logins.json");
  const old = { provider: "devin", id: "old", email, on: true }, good = { ...old, id: "good" };
  fs.writeFileSync(roster, JSON.stringify([old, good]));
  const onLog = vi.fn(), options = { ...paths, accountId: email, magpieStopped: true, disableInMagpie: true, onLog };
  const migrated = await migrateAccountFromMagpie(options);
  expect(onLog.mock.calls).toEqual([["info", migrated.selectedSlot]]);
  expect(migrated.selectedSlot).toMatch(/^slot-[a-f0-9]{16}$/);
  expect(JSON.parse(fs.readFileSync(roster, "utf8"))).toEqual([old, { ...good, on: false }]);
  fs.writeFileSync(roster, JSON.stringify([{ ...good, on: false }, old]));
  expect(verifyAccountMigration(options).ok).toBe(true);
  await rollbackAccountMigration(options);
  expect(JSON.parse(fs.readFileSync(roster, "utf8"))).toEqual([good, old]);
});

it("rejects masked display identifiers before creating an account or changing ownership", async () => {
  const accountId = "slot-aabbccddeeff0011", paths = setup({ ["devin#" + accountId]: auth });
  const vault = new AccountVault(paths);
  try {
    const owner = vault.owner("devin", accountId);
    await expect(migrateAccountFromMagpie({ ...paths, accountId, magpieStopped: true }, vault)).rejects.toMatchObject({ statusCode: 409 });
    expect(vault.list()).toEqual([]);
    expect(vault.owner("devin", accountId)).toBe(owner);
  } finally { vault.close(); }
});

it("supplies the Devin API key and only server metadata to external usage, and preserves the server through migration", async () => {
  const metadata = { server: "https://fixture.invalid", extra: "synthetic-private-extra" };
  const record = { type: "api", key: "synthetic-devin-key", metadata, refresh_token: "synthetic-unused-refresh" };
  const paths = setup({ "devin#first#sub": record, "devin#second": record });
  const seen: unknown[] = [];
  const host = new PluginHost(paths.configHome, { plugins: { devin: () => ({ auth: { usage: async get => {
    const handle = await get();
    seen.push(handle);
    if (handle.type !== "api" || !handle.key) return { error: "Devin isn't signed in" };
    return { windows: [{ name: "Monthly", remainingPct: 20 }] };
  } } }) } });
  const vault = new AccountVault(paths);
  try {
    const results = await host.collectAllUsage(["devin"]);
    expect(results.map(r => [r.accountId, r.ok, r.data?.windows?.length])).toEqual([["first#sub", true, 1], ["second", true, 1]]);
    for (const handle of seen) {
      expect(handle).toMatchObject({ key: record.key, metadata: { server: metadata.server } });
      expect(JSON.stringify(handle)).not.toMatch(/refresh|extra/);
    }
    await migrateAccountFromMagpie({ ...paths, accountId: "second", magpieStopped: true }, vault);
    expect(vault.getAuth("devin", "second")?.metadata).toEqual({ server: metadata.server });
  } finally { await host.close(); vault.close(); }
});

it("omits excluded slots from discovery and skips an all-excluded source", async () => {
  const paths = setup({ "devin#one": auth, "devin#two": auth });
  const usage = vi.fn(async () => ({ remainingPct: 80 }));
  const host = new PluginHost(paths.configHome, { accountRemoved: () => true,
    plugins: { devin: () => ({ auth: { usage } }) } });
  try {
    expect(host.usageAccountIds("devin")).toEqual([]);
    expect(await host.collectAllUsage(["devin"])).toEqual([]);
    expect(usage).not.toHaveBeenCalled();
  } finally { await host.close(); }
});

it("applies the existing Fetch Metadata guard to import and probe on both listeners", async () => {
  const paths = setup({});
  const gw = await startGateway({ ...paths, port: 0, mcpPort: 0, refreshMs: 0 });
  try {
    for (const port of [gw.port, gw.mcpPort]) for (const path of ["import", "probe-all"]) {
      const url = "http://127.0.0.1:" + port + "/api/mcp/" + path;
      for (const site of ["cross-site", "same-site"]) {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": site },
          body: JSON.stringify(path === "import" ? { dryRun: true } : {}) });
        expect(response.status).toBe(403);
      }
      const local = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(path === "import" ? { dryRun: true } : {}) });
      expect(local.status).not.toBe(403);
    }
  } finally { await gw.close(); }
});
