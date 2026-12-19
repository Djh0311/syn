import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { restoreBackup, runIncrementalBackup } from "./backup";

let dir: string;
const file = (key: string) => path.join(dir, key);
const mirror = (key: string) => file("backup/latest/" + key);
function put(key: string, text: string) {
  fs.mkdirSync(path.dirname(file(key)), { recursive: true });
  fs.writeFileSync(file(key), text);
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-gateway-backup-test-"));
  const db = new DatabaseSync(file("kernel.sqlite"));
  try { db.exec("PRAGMA user_version=1"); } finally { db.close(); }
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it("incrementally mirrors and restores only allowlisted public gateway files", () => {
  const publicFiles = ["state.json", "groups.json", "quotas-cache.json", "mcp/overrides.json", "accounts/roster.json"];
  const excluded = ["accounts/vault.json", "mcp/vault.json", "vault.key", "accounts/vault.key", "keystore/example",
    "accounts/keystore/example", "mcp/private.key", "usage.jsonl", "routing/day.jsonl"];
  for (const key of publicFiles) put("account-gateway/" + key, "{}");
  for (const key of excluded) put("account-gateway/" + key, "local fixture");
  const lease = new DatabaseSync(file("account-gateway/instance.lock"));
  try {
    lease.exec("BEGIN EXCLUSIVE");
    runIncrementalBackup({ dataDir: dir });
    expect(runIncrementalBackup({ dataDir: dir })).toMatchObject({ copiedCount: 0, unchangedCount: 6 });
  } finally { lease.close(); }
  const manifest = JSON.parse(fs.readFileSync(mirror("manifest.json"), "utf8"));
  expect(Object.keys(manifest.files).sort()).toEqual([...publicFiles.map(key => "account-gateway/" + key), "kernel.sqlite"].sort());
  for (const key of [...excluded, "instance.lock"]) expect(fs.existsSync(mirror("account-gateway/" + key))).toBe(false);
  for (const key of publicFiles) fs.unlinkSync(file("account-gateway/" + key));
  restoreBackup({ dataDir: dir });
  for (const key of publicFiles) expect(fs.readFileSync(file("account-gateway/" + key), "utf8")).toBe("{}");
  for (const key of excluded) expect(fs.readFileSync(file("account-gateway/" + key), "utf8")).toBe("local fixture");
});

it("does not replace gateway files while a SQLite instance lease is held", () => {
  put("account-gateway/groups.json", "[]");
  runIncrementalBackup({ dataDir: dir });
  put("account-gateway/groups.json", '["keep"]');
  const lease = new DatabaseSync(file("account-gateway/instance.lock"));
  try {
    lease.exec("BEGIN EXCLUSIVE");
    expect(() => restoreBackup({ dataDir: dir })).toThrow("账号网关正在运行");
    expect(() => restoreBackup({ dataDir: dir, allowWhileRunning: true })).toThrow("账号网关正在运行");
    expect(fs.readFileSync(file("account-gateway/groups.json"), "utf8")).toBe('["keep"]');
  } finally { lease.close(); }
  expect(restoreBackup({ dataDir: dir })).toMatchObject({ restoredCount: 2 });
  expect(fs.readFileSync(file("account-gateway/groups.json"), "utf8")).toBe("[]");
});

it("never packages renewal ownership or replaces the target policy from an old manifest", () => {
  const keys = ["renewal-ownership.json", "modules/account-gateway/renewal-ownership.json"];
  const current = '{ "accounts": [{ "owner": "syn-gateway" }] }\n';
  for (const key of keys) put(key, current);
  put("settings.json", '{"revision":1}');
  runIncrementalBackup({ dataDir: dir });
  const manifestPath = mirror("manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  for (const key of keys) {
    expect(manifest.files).not.toHaveProperty([key]);
    expect(fs.existsSync(mirror(key))).toBe(false);
  }
  // The new format also must not remove a local policy absent from the mirror.
  restoreBackup({ dataDir: dir });
  for (const key of keys) expect(fs.readFileSync(file(key), "utf8")).toBe(current);

  const old = Buffer.from('{"accounts":[{"owner":"magpie"}]}');
  for (const key of keys) {
    fs.mkdirSync(path.dirname(mirror(key)), { recursive: true });
    fs.writeFileSync(mirror(key), old);
    manifest.files[key] = { size: old.length, sha256: createHash("sha256").update(old).digest("hex"), mtimeMs: 0 };
  }
  delete manifest.dbSchemaVersion;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  put("settings.json", '{"revision":2}');
  expect(restoreBackup({ dataDir: dir })).toMatchObject({ restoredCount: 2 });
  expect(fs.readFileSync(file("settings.json"), "utf8")).toBe('{"revision":1}');
  for (const key of keys) expect(fs.readFileSync(file(key), "utf8")).toBe(current);
});

it("does not traverse a symlink on a public gateway file's parent path", () => {
  put("elsewhere/roster.json", "fixture");
  fs.mkdirSync(file("account-gateway"));
  fs.symlinkSync(file("elsewhere"), file("account-gateway/accounts"), process.platform === "win32" ? "junction" : "dir");
  runIncrementalBackup({ dataDir: dir });
  expect(fs.existsSync(mirror("account-gateway/accounts/roster.json"))).toBe(false);
});
