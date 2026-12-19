import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { loadRenewalOwnershipPolicy, setAccountRenewalOwner } from "../shared/renewalOwnership";
import { AccountVault } from "./accountVault";
import { createMagpieColdBackup, migrateAccountFromMagpie, rollbackAccountMigration, verifyAccountMigration, verifyMagpieColdBackup, restoreMagpieColdBackup } from "./magpieCutover";

const selected = { accountId: "selected", on: true, first: true, auth: { access: "synthetic-migration-grant", refresh: "synthetic-migration-renewal" } };
const sibling = { accountId: "sibling", on: true, auth: { access: "synthetic-sibling-grant" } };
function fixture() {
  vi.stubEnv("SYN_SECRET_STORE", "file");
  const dataDir = fs.mkdtempSync(join(tmpdir(), "syn-cutover-"));
  const options = { dataDir, configHome: join(dataDir, "fixture-magpie"), stateDir: join(dataDir, "gateway"), provider: "cursor", accountId: selected.accountId };
  fs.mkdirSync(options.configHome);
  const path = join(options.configHome, "logins.json"), original = JSON.stringify({ cursor: [selected, sibling] });
  fs.writeFileSync(path, original);
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { options, path, original, vault: new AccountVault(options) };
}
afterEach(() => vi.unstubAllEnvs());
it("moves one enabled account only after disabling it and rolls back the current credentials and old owner", async () => {
  const f = fixture();
  const dry = await migrateAccountFromMagpie({ ...f.options, disableInMagpie: true, dryRun: true }, f.vault);
  expect(dry).toMatchObject({ dryRun: true, magpieDisabled: true });
  expect(fs.readFileSync(f.path, "utf8")).toBe(f.original);
  expect(fs.existsSync(f.options.stateDir)).toBe(false);
  await expect(migrateAccountFromMagpie(f.options, f.vault)).rejects.toThrow("请先停 Magpie 再迁移");
  await expect(migrateAccountFromMagpie({ ...f.options, magpieStopped: true }, f.vault)).rejects.toThrow("Disable the Magpie account");
  const report = await migrateAccountFromMagpie({ ...f.options, disableInMagpie: true, magpieStopped: true }, f.vault);
  expect(verifyAccountMigration(f.options)).toMatchObject({ ok: true });
  expect(report).toMatchObject({ dryRun: false, renewalOwner: "syn-gateway", magpieDisabled: true });
  expect(JSON.stringify(report)).not.toContain(selected.auth.refresh);
  expect(JSON.parse(fs.readFileSync(f.path, "utf8")).cursor).toEqual([{ ...selected, on: false }, sibling]);
  expect(f.vault.list()).toHaveLength(1);
  expect(f.vault.owner("cursor", "selected")).toBe("syn-gateway");
  const op = f.vault.beginAuthOp("cursor", "selected");
  const rotated = "synthetic-rotated-renewal";
  f.vault.commitAuthOp("cursor", "selected", op.opId, op.authEpoch, { refresh: rotated });
  expect(await rollbackAccountMigration(f.options, f.vault)).toMatchObject({ ok: true, renewalOwner: "magpie" });
  expect(f.vault.list()).toEqual([]);
  expect(JSON.parse(fs.readFileSync(f.path, "utf8")).cursor).toEqual([{ ...selected, auth: { ...selected.auth, refresh: rotated } }, sibling]);
});
it("blocks Claude before touching the source and rejects ambiguous records", async () => {
  const f = fixture();
  await expect(migrateAccountFromMagpie({ ...f.options, provider: "claude-team" })).rejects.toMatchObject({ statusCode: 403 });
  fs.writeFileSync(f.path, JSON.stringify({ cursor: [selected, selected] }));
  await expect(migrateAccountFromMagpie({ ...f.options, dryRun: true })).rejects.toThrow("Ambiguous Magpie account");
});
it("F1: takes all three Magpie flocks and verifies the selected row without source output", async () => {
  const f = fixture();
  const pluginFile = join(f.options.configHome, "plugin-auth.json");
  fs.writeFileSync(pluginFile, JSON.stringify({ cursor: [selected] }));
  const writer = spawn("python3", ["-c", `
import fcntl, json, os, sys
root=sys.argv[1]
with open(root+'/logins.json.renew.lock','a') as a, open(root+'/logins.json.lock','a') as b, open(root+'/plugin-auth.json.lock','a') as c:
    for lock in (a,b,c): fcntl.flock(lock,fcntl.LOCK_EX)
    path=root+'/logins.json'
    with open(path) as f: data=json.load(f)
    old=data['cursor'][0]
    print('held',flush=True)
    sys.stdin.readline()
    old['alias']='Legacy writer before cutover'
    with open(path+'.tmp','w') as f: json.dump(data,f)
    os.replace(path+'.tmp',path)
    fcntl.flock(c,fcntl.LOCK_UN)
    fcntl.flock(b,fcntl.LOCK_UN)
    fcntl.flock(a,fcntl.LOCK_UN)
    sys.stdin.readline()
    for lock in (a,b,c): fcntl.flock(lock,fcntl.LOCK_EX)
    with open(path) as f: data=json.load(f)
    data['cursor'][1]['on']=False
    with open(path+'.tmp','w') as f: json.dump(data,f)
    os.replace(path+'.tmp',path)
`, f.options.configHome], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(writer, "close");
  try {
    await once(writer.stdout, "data");
    let done = false;
    const pending = migrateAccountFromMagpie({ ...f.options, disableInMagpie: true, magpieStopped: true }, f.vault)
      .finally(() => { done = true; });
    void pending.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(done).toBe(false);
    writer.stdin.write("continue\n");
    await expect(pending).resolves.toMatchObject({ renewalOwner: "syn-gateway" });
    writer.stdin.end("continue\n");
    expect((await exited)[0]).toBe(0);
    const row = JSON.parse(fs.readFileSync(f.path, "utf8")).cursor[0];
    expect(row).toMatchObject({ on: false, alias: "Legacy writer before cutover" });
    expect(loadRenewalOwnershipPolicy(f.options.dataDir).accounts).toMatchObject([{ provider: "cursor", accountId: "selected", owner: "syn-gateway" }]);
    const before = fs.readFileSync(f.path);
    expect(verifyAccountMigration(f.options)).toEqual({ provider: "cursor", accountId: "selected", ok: true });
    expect(fs.readFileSync(f.path)).toEqual(before);
    const doc = JSON.parse(fs.readFileSync(pluginFile, "utf8"));
    doc.cursor[0].auth.refresh = "tamper-fixture-value";
    fs.writeFileSync(pluginFile, JSON.stringify(doc));
    expect(() => verifyAccountMigration(f.options)).toThrow(expect.objectContaining({ statusCode: 409 }));
  } finally { writer.stdin.destroy(); await exited; }
});

it("F1: refuses an unlocked write when python3 is unavailable", async () => {
  const f = fixture();
  const bin = join(f.options.dataDir, "empty-bin");
  fs.mkdirSync(bin);
  vi.stubEnv("PATH", bin);
  await expect(migrateAccountFromMagpie({ ...f.options, magpieStopped: true, disableInMagpie: true }, f.vault)).rejects.toMatchObject({ statusCode: 409 });
  expect(fs.readFileSync(f.path, "utf8")).toBe(f.original);
  expect(f.vault.list()).toEqual([]);
});

it("F1: fails closed and restores only the on flag if a bypassing writer tampers after the disable", async () => {
  const f = fixture();
  const rename = fs.renameSync.bind(fs);
  let tampered = false;
  const hook = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === f.path && !tampered) {
      tampered = true;
      const doc = JSON.parse(fs.readFileSync(f.path, "utf8"));
      doc.cursor[0].auth.refresh = "new-bypassing-writer-fixture";
      fs.writeFileSync(f.path, JSON.stringify(doc));
    }
  });
  try {
    await expect(migrateAccountFromMagpie({ ...f.options, magpieStopped: true, disableInMagpie: true }, f.vault)).rejects.toMatchObject({ statusCode: 409 });
    expect(f.vault.list()).toEqual([]);
    expect(f.vault.owner("cursor", "selected")).toBe("magpie");
    expect(JSON.parse(fs.readFileSync(f.path, "utf8")).cursor[0]).toMatchObject({ on: true, auth: { refresh: "new-bypassing-writer-fixture" } });
  } finally { hook.mockRestore(); }
});

it.each(["unknown-provider"])("F6: rejects %s migration and assignment without changing the source", async provider => {
  const f = fixture(), options = { ...f.options, provider };
  const source = JSON.stringify([{ agent: provider, accountId: options.accountId, auth: { access_token: "synthetic-legacy-grant", refresh_token: "synthetic-legacy-rotation", expiry_date: 123 } }]);
  fs.writeFileSync(f.path, source);
  await expect(migrateAccountFromMagpie({ ...options, dryRun: true })).rejects.toMatchObject({ statusCode: 409 });
  await expect(migrateAccountFromMagpie({ ...options, magpieStopped: true, disableInMagpie: true })).rejects.toMatchObject({ statusCode: 409 });
  expect(() => setAccountRenewalOwner(options.dataDir, { provider, accountId: options.accountId, owner: "syn-gateway" })).toThrow("该来源暂不支持由 Syn 续期，保持原托管");
  expect(fs.readFileSync(f.path, "utf8")).toBe(source);
});

it("F3: writes every rotated copy disabled, then restores owner and on flags without replaying credentials on retry", async () => {
  const f = fixture();
  const pluginFile = join(f.options.configHome, "plugin-auth.json");
  fs.writeFileSync(pluginFile, JSON.stringify({ cursor: [selected] }));
  await migrateAccountFromMagpie({ ...f.options, magpieStopped: true, disableInMagpie: true }, f.vault);
  const op = f.vault.beginAuthOp("cursor", "selected");
  const rotated = "rollback-rotation-fixture";
  f.vault.commitAuthOp("cursor", "selected", op.opId, op.authEpoch, { refresh: rotated });
  const current = (p: string) => JSON.parse(fs.readFileSync(p, "utf8")).cursor[0];
  const rename = fs.renameSync.bind(fs);
  const hook = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === pluginFile && f.vault.owner("cursor", "selected") === "magpie") {
      expect(current(pluginFile)).toMatchObject({ on: false, auth: { refresh: rotated } });
      expect(current(f.path)).toMatchObject({ on: true, auth: { refresh: rotated } });
      throw Error("interrupted in on restore");
    }
    rename(from, to);
  });
  try { await expect(rollbackAccountMigration(f.options, f.vault)).rejects.toThrow("interrupted in on restore"); }
  finally { hook.mockRestore(); }
  const doc = JSON.parse(fs.readFileSync(f.path, "utf8"));
  doc.cursor[0].auth.refresh = "magpie-new-rotation-fixture";
  fs.writeFileSync(f.path, JSON.stringify(doc));
  await expect(rollbackAccountMigration(f.options, f.vault)).resolves.toMatchObject({ ok: true, renewalOwner: "magpie" });
  expect(current(f.path)).toMatchObject({ on: true, auth: { refresh: "magpie-new-rotation-fixture" } });
  expect(current(pluginFile)).toMatchObject({ on: true, auth: { refresh: rotated } });
});

it("creates a private read-only cold backup with only digests in the manifest", () => {
  const f = fixture();
  const backup = createMagpieColdBackup({ configHome: f.options.configHome, backupRoot: join(f.options.dataDir, "retired") });
  onTestFinished(() => { if (fs.existsSync(backup.path)) fs.chmodSync(backup.path, 0o700); });
  try {
    expect(backup.retentionDays).toBe(30);
    expect(Date.parse(backup.expiresAfter) - Date.parse(backup.createdAt)).toBe(30 * 86400000);
    expect(fs.statSync(backup.path).mode & 0o777).toBe(0o500);
    expect(fs.statSync(join(backup.path, "manifest.json")).mode & 0o777).toBe(0o400);
    expect(fs.statSync(join(backup.path, "logins.json.sealed")).mode & 0o777).toBe(0o400);
    expect(fs.readFileSync(join(backup.path, "manifest.json"), "utf8")).not.toContain(selected.auth.refresh);
    expect(JSON.stringify(backup)).not.toContain(sibling.auth.access);
    expect(backup.files).toEqual([{ file: "logins.json.sealed", mode: 0o400, size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    expect(fs.readFileSync(join(backup.path,"logins.json.sealed"),"utf8")).not.toContain(selected.auth.refresh);
  } finally { fs.chmodSync(backup.path, 0o700); }
});

it.each(["codex", "agy-plugin", "agy-builtin"])("migrates and rolls back the latest native %s auth in Magpie's format", async format => {
  const f = fixture(), provider = format === "codex" ? "codex" : "antigravity";
  const options = { ...f.options, provider, magpieStopped: true };
  const lastRefresh = "2026-01-05T06:00:00.000Z", expires = Date.now() + 3600000;
  const expiresNew = expires + 3600000;
  const grant = "synthetic-cutover-" + format + "-access", refresh = "synthetic-cutover-" + format + "-refresh";
  const newer = { access: grant + "-new", refresh: refresh + "-new", expires: expiresNew };
  const plugin = format === "agy-plugin";
  const key = "antigravity#" + options.accountId;
  const path = plugin ? join(options.configHome, "plugin-auth.json") : f.path;
  const row = format === "codex" ? { agent: provider, accountId: options.accountId, on: true, first: true,
    auth: { OPENAI_API_KEY: null, tokens: { access_token: grant, refresh_token: refresh, account_id: "fixture-cutover-org", id_token: grant + "-id" }, last_refresh: lastRefresh } } :
    plugin ? { accountId: options.accountId, on: true, access: grant, refresh: refresh + "|fixture-agy-project", expires } :
      { agent: provider, accountId: options.accountId, on: true, auth: { access_token: grant, refresh_token: refresh, expiry_date: expires, project: "fixture-agy-project" } };
  fs.writeFileSync(path, JSON.stringify(plugin ? { [key]: row, unused: {} } : [row, sibling]));
  const current = () => { const data = JSON.parse(fs.readFileSync(path, "utf8")); return plugin ? data[key] : data[0]; };
  const result = await migrateAccountFromMagpie({ ...options, disableInMagpie: true }, f.vault);
  expect(result).toMatchObject({ provider, renewalOwner: "syn-gateway", magpieDisabled: true });
  expect(current().on).toBe(false);
  expect(["logins.json.renew.lock", "logins.json.lock", "plugin-auth.json.lock"].every(file => fs.existsSync(join(options.configHome, file)))).toBe(true);
  expect(verifyAccountMigration(options)).toMatchObject({ ok: true });
  expect(f.vault.getAuth(provider, options.accountId)).toMatchObject({ access: grant, refresh,
    ...(format === "codex" ? { chatgptAccountId: "fixture-cutover-org", lastRefresh } : { project: "fixture-agy-project", expires }) });
  const op = f.vault.beginAuthOp(provider, options.accountId);
  const last = "2026-01-06T06:00:00.000Z";
  f.vault.commitAuthOp(provider, options.accountId, op.opId, op.authEpoch, { ...newer, lastRefresh: last, idToken: newer.access + "-id" });
  expect(() => verifyAccountMigration(options)).not.toThrow();
  await expect(rollbackAccountMigration({ ...options, magpieStopped: false }, f.vault)).rejects.toMatchObject({ statusCode: 409 });
  const disabledBytes = fs.readFileSync(path);
  const tampered = JSON.parse(disabledBytes.toString());
  (plugin ? tampered[key] : tampered[0]).extra = "concurrent edit";
  fs.writeFileSync(path, JSON.stringify(tampered));
  await expect(rollbackAccountMigration(options, f.vault)).rejects.toMatchObject({ statusCode: 409 });
  expect(() => verifyAccountMigration(options)).toThrow(/source changed/);
  fs.writeFileSync(path, disabledBytes);
  const renamed = fs.renameSync.bind(fs);
  const audit: { on: boolean; owner: string }[] = [];
  const hook = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    renamed(from, to);
    if (to === path) audit.push({ on: current().on, owner: f.vault.owner(provider, options.accountId) });
  });
  try {
    const undone = await rollbackAccountMigration(options, f.vault);
    expect(undone).toMatchObject({ ok: true, renewalOwner: "magpie" });
    expect(JSON.stringify([result, undone])).not.toMatch(/synthetic-cutover-/);
  } finally { hook.mockRestore(); }
  expect(audit).toEqual([{ on: false, owner: "syn-gateway" }, { on: true, owner: "magpie" }]);
  const restored = current();
  if (format === "codex") expect(restored.auth).toEqual({ OPENAI_API_KEY: null, last_refresh: last,
    tokens: { access_token: newer.access, refresh_token: newer.refresh, account_id: "fixture-cutover-org", id_token: newer.access + "-id" } });
  else if (plugin) expect(restored).toMatchObject({ access: newer.access, refresh: newer.refresh + "|fixture-agy-project", expires: expiresNew });
  else expect(restored.auth).toEqual({ access_token: newer.access, refresh_token: newer.refresh, expiry_date: expiresNew, project: "fixture-agy-project" });
  expect(f.vault.getAuth(provider, options.accountId)).toBeUndefined();
});

it("migrates matching built-in and plugin Antigravity copies and restores both with the current grant", async () => {
  const f = fixture(), options = { ...f.options, provider: "antigravity", magpieStopped: true };
  const pluginPath = join(f.options.configHome, "plugin-auth.json"), project = "fixture-dual-agy";
  const access = "synthetic-multi-agy-access", refresh = "synthetic-multi-agy-refresh", expires = Date.now() + 3600000;
  const pluginKey = "antigravity#fixture-key";
  fs.writeFileSync(f.path, JSON.stringify([{ agent: options.provider, user: options.accountId, auth: { access_token: access, refresh_token: refresh, expiry_date: expires } }]));
  fs.writeFileSync(pluginPath, JSON.stringify({ [pluginKey]: { accountId: options.accountId, access, refresh: refresh + "|" + project, expires, on: false } }));
  await migrateAccountFromMagpie({ ...options, disableInMagpie: true }, f.vault);
  expect(verifyAccountMigration(options)).toMatchObject({ ok: true });
  const op = f.vault.beginAuthOp(options.provider, options.accountId);
  f.vault.commitAuthOp(options.provider, options.accountId, op.opId, op.authEpoch, { access: access + "-new", refresh: refresh + "-new" });
  await rollbackAccountMigration(options, f.vault);
  const builtIn = JSON.parse(fs.readFileSync(f.path, "utf8"))[0];
  expect(builtIn.on).toBeUndefined();
  expect(builtIn.auth).toEqual({ access_token: access + "-new", refresh_token: refresh + "-new", expiry_date: expires, project });
  expect(JSON.parse(fs.readFileSync(pluginPath, "utf8"))[pluginKey]).toMatchObject({ on: false, access: access + "-new", refresh: refresh + "-new|" + project, expires });
});

it.each(["newer", "mismatch", "escaped", "symlink-file", "equal"])("D8: compares Codex Home material safely (%s)", async variant => {
  const f = fixture(), options = { ...f.options, provider: "codex", magpieStopped: true, disableInMagpie: true };
  const root = join(options.configHome, "official-codex"), home = join(root, "fixture-home");
  const outside = join(options.dataDir, "not-codex-home");
  for (const dir of [root, outside]) fs.mkdirSync(dir);
  if (variant === "escaped") fs.symlinkSync(outside, home);
  else fs.mkdirSync(home);
  const oldAt = "2026-04-01T00:00:00.000Z", newAt = "2026-04-02T00:00:00.000Z";
  const source = { tokens: { account_id: "fixture-codex-home-account", access_token: "fixture-codex-home-old-access", refresh_token: "fixture-codex-home-old-refresh" }, last_refresh: oldAt };
  const newer = { tokens: { ...source.tokens, account_id: variant === "mismatch" || variant === "escaped" ? "other-workspace" : source.tokens.account_id,
    refresh_token: "fixture-codex-home-new-refresh" }, last_refresh: variant === "equal" ? oldAt : newAt };
  const logins = JSON.stringify([{ agent: "codex", accountId: options.accountId, home, auth: source }]);
  fs.writeFileSync(f.path, logins);
  const file = join(variant === "symlink-file" ? outside : home, "auth.json");
  fs.writeFileSync(file, JSON.stringify(newer), { mode: 0o600 });
  if (variant === "symlink-file") fs.symlinkSync(file, join(home, "auth.json"));
  if (variant === "mismatch" || variant === "symlink-file") {
    await expect(migrateAccountFromMagpie(options, f.vault)).rejects.toMatchObject({ statusCode: 409 });
    expect(fs.readFileSync(f.path, "utf8")).toBe(logins);
    expect(f.vault.getAuth("codex", options.accountId)).toBeUndefined();
  } else {
    const result = await migrateAccountFromMagpie(options, f.vault);
    expect(JSON.stringify(result)).not.toMatch(/fixture-codex-home-(?:new|old)-refresh/);
    expect(f.vault.getAuth("codex", options.accountId)).toMatchObject({
      refresh: variant === "newer" ? newer.tokens.refresh_token : source.tokens.refresh_token,
      lastRefresh: variant === "newer" ? newAt : oldAt,
    });
  }
  expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(newer));
});

it("D9: plugin-auth without an on flag cannot enable a disabled login", async () => {
  const f = fixture(), options = { ...f.options, provider: "antigravity", magpieStopped: true };
  const grant = "fixture-disabled-agy-refresh";
  fs.writeFileSync(f.path, JSON.stringify([{ agent: options.provider, user: options.accountId, on: false }]));
  fs.writeFileSync(join(options.configHome, "plugin-auth.json"), JSON.stringify({
    "antigravity#fixture-disabled": { accountId: options.accountId, refresh: grant },
  }));
  await expect(migrateAccountFromMagpie(options, f.vault)).resolves.toMatchObject({ magpieDisabled: true });
  expect(f.vault.list()).toMatchObject([{ provider: options.provider, accountId: options.accountId, on: false }]);
  expect(f.vault.getAuth(options.provider, options.accountId)?.refresh).toBe(grant);
});

it("F33: verifies and decrypts the cold backup, rejects tampering, restores byte-for-byte through the CLI", () => {
  const f = fixture(), root = join(f.options.dataDir, "retired");
  const plugin = join(f.options.configHome, "plugin-auth.json");
  fs.writeFileSync(plugin, '  {"fixture":"synthetic-cold-backup-content"}\n', { mode: 0o640 });
  const backup = createMagpieColdBackup({ configHome: f.options.configHome, backupRoot: root, retentionDays: 19 });
  onTestFinished(() => { if (fs.existsSync(backup.path)) fs.chmodSync(backup.path, 0o700); });
  const backupDir = backup.path, target = join(f.options.dataDir, "restore-here");
  const verified = verifyMagpieColdBackup({ backupDir });
  expect(verified).toEqual({ ok: true, fileCount: 2, verifiedCount: 2, readOnly: true, retentionDays: 19, expiresAfter: backup.expiresAfter, errors: [] });
  const blob = join(backupDir, "logins.json.sealed");
  const unchanged = fs.readFileSync(blob);
  const corrupted = Buffer.from(unchanged);
  corrupted[corrupted.length - 10] ^= 1;
  fs.chmodSync(blob, 0o600);
  expect(verifyMagpieColdBackup({ backupDir }).ok).toBe(true);
  fs.chmodSync(blob, 0o620);
  expect(verifyMagpieColdBackup({ backupDir })).toMatchObject({ ok: false, readOnly: false });
  fs.writeFileSync(blob, corrupted);
  fs.chmodSync(blob, 0o400);
  expect(verifyMagpieColdBackup({ backupDir })).toMatchObject({ ok: false, verifiedCount: 1, readOnly: true });
  expect(restoreMagpieColdBackup({ backupDir, destDir: target })).toMatchObject({ ok: false });
  expect(fs.existsSync(target)).toBe(false);
  fs.chmodSync(blob, 0o600);
  fs.writeFileSync(blob, unchanged);
  fs.chmodSync(blob, 0o400);
  const manifest = join(backupDir, "manifest.json"), original = fs.readFileSync(manifest);
  fs.chmodSync(manifest, 0o600);
  const copy = JSON.parse(original.toString());
  copy.files[0].sha256 = "a".repeat(64);
  fs.writeFileSync(manifest, JSON.stringify(copy));
  fs.chmodSync(manifest, 0o400);
  expect(verifyMagpieColdBackup({ backupDir })).toMatchObject({ ok: false, verifiedCount: 0 });
  fs.chmodSync(manifest, 0o600);
  fs.writeFileSync(manifest, original);
  fs.chmodSync(manifest, 0o400);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["dist/main/account-gateway.cjs", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: f.options.dataDir, SYN_SECRET_STORE: "file" },
  });
  const check = cli("--verify-cold-backup", backupDir);
  const restore = cli("--restore-cold-backup", backupDir, "--dest", target);
  expect(check.status).toBe(0);
  expect(restore.status).toBe(0);
  for (const result of [check, restore]) {
    expect(JSON.parse(result.stdout)).toEqual({ ...verified, kind: "Magpie 配置片段冷备" });
    expect(result.stdout + result.stderr).not.toMatch(/synthetic-(?:cold-backup-content|migration-renewal)/);
  }
  expect(fs.statSync(target).mode & 0o777).toBe(0o700);
  for (const name of ["logins.json", "plugin-auth.json"]) {
    const out = join(target, name);
    const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    expect(digest(out)).toBe(digest(join(f.options.configHome, name)));
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
  }
  expect(restoreMagpieColdBackup({ backupDir, destDir: target })).toMatchObject({ ok: false, errors: [expect.stringContaining("new or empty")] });
});

it.each(["missing","ambiguous"] as const)("refuses a %s rollback slot without restoring credentials",async problem=>{
  const f=fixture();
  await migrateAccountFromMagpie({...f.options,magpieStopped:true,disableInMagpie:true},f.vault);
  if (problem==="missing") {
    const dir=join(f.options.stateDir,"accounts","cutover");
    const file=join(dir,fs.readdirSync(dir).find(name=>name.endsWith(".json"))!);
    const journal=JSON.parse(fs.readFileSync(file,"utf8"));
    delete journal.rows[0].slot;
    fs.writeFileSync(file,JSON.stringify(journal));
  } else {
    const rows=JSON.parse(fs.readFileSync(f.path,"utf8"));
    rows.cursor.push({...rows.cursor[0]});
    fs.writeFileSync(f.path,JSON.stringify(rows));
  }
  const before=fs.readFileSync(f.path,"utf8");
  await expect(rollbackAccountMigration(f.options,f.vault)).rejects.toMatchObject({statusCode:409});
  expect(fs.readFileSync(f.path,"utf8")).toBe(before);
  expect(f.vault.list()).toHaveLength(1);
});

it("F-097: resolves ambiguous slots when explicit slot is passed, removes unimplemented dead-end text, and bounds .sealed backups", async () => {
  const f = fixture();
  const first = { id: "slot-a", accountId: "selected", on: true, auth: { access: "first-access", refresh: "first-refresh" } };
  const second = { id: "slot-b", accountId: "selected", on: true, auth: { access: "second-access", refresh: "second-refresh" } };
  fs.writeFileSync(f.path, JSON.stringify({ cursor: [first, second] }));

  let capturedSlots: string[] = [];
  try {
    await migrateAccountFromMagpie({ ...f.options, dryRun: true }, f.vault);
  } catch (err: unknown) {
    const slotErr = err as { code?: string; slots?: string[]; message?: string };
    expect(slotErr.code).toBe("MIGRATION_SLOT_CONFLICT");
    expect(slotErr.message).not.toContain("尚未开放");
    capturedSlots = slotErr.slots ?? [];
  }
  expect(capturedSlots).toHaveLength(2);

  // Passing explicit slot resolves ambiguity cleanly in dry-run and real cutover
  const dry = await migrateAccountFromMagpie({ ...f.options, slot: capturedSlots[1], disableInMagpie: true, dryRun: true }, f.vault);
  expect(dry).toMatchObject({ dryRun: true, accountId: "selected" });

  // Seed >20 stale .sealed files to verify bounded retention on cutover
  const cutoverDir = join(f.options.stateDir, "accounts", "cutover");
  fs.mkdirSync(cutoverDir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 24; i++) {
    fs.writeFileSync(join(cutoverDir, `2020-01-${String(i + 1).padStart(2, "0")}T00-00-00.000Z-old-${i}.sealed`), "old", { mode: 0o600 });
  }
  await migrateAccountFromMagpie({ ...f.options, slot: capturedSlots[1], disableInMagpie: true, magpieStopped: true }, f.vault);
  const sealedAfter = fs.readdirSync(cutoverDir).filter(name => name.endsWith(".sealed"));
  expect(sealedAfter.length).toBeLessThanOrEqual(20);
});
