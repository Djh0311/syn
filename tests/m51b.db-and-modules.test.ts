import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { z } from "zod";
import { DatabaseDowngradeError, IndexDb, inspectDatabaseSchemaVersion } from "../src/kernel/db";
import { assertValidModuleId, createModuleStorage, ensureModuleDir, getModulesRoot, listModuleDirs } from "../src/infra/gateway/moduleStorage";

let dir: string, file: string, snapshots: string;
const connections: DatabaseSync[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-m51b-'"));
  file = path.join(dir, "kernel.sqlite");
  snapshots = path.join(dir, "db-snapshots");
});
afterEach(() => {
  try {
    for (const sql of connections.splice(0).reverse()) sql.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function track(sql: DatabaseSync) {
  connections.push(sql);
  return sql;
}
const mode = (file: string) => fs.statSync(file).mode & 0o777;
const tables = (sql: DatabaseSync) => sql.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
).all().map(row => row.name);
const version = (sql: DatabaseSync) => sql.prepare("PRAGMA user_version").get()!.user_version;

test("inspection leaves an absent database absent and initialization creates exactly eight tables", () => {
  expect(inspectDatabaseSchemaVersion(dir)).toEqual({
    exists: false, version: 0, compatible: true, needsMigration: false, supportedVersion: 1,
  });
  expect(fs.readdirSync(dir)).toEqual([]);
  const sql = track(new IndexDb(dir).sql);
  expect(version(sql)).toBe(1);
  expect(tables(sql)).toEqual(["bots", "idempotency_requests", "notifications", "projects", "schedules", "threads", "toolbox_items", "touched_files"]);
  expect(fs.existsSync(snapshots)).toBe(false);
});

test("an existing empty database needs no snapshot", () => {
  fs.writeFileSync(file, "");
  expect(version(track(new IndexDb(dir).sql))).toBe(1);
  expect(fs.existsSync(snapshots)).toBe(false);
});

test("migration preserves a standalone snapshot including committed WAL rows", () => {
  const old = track(new DatabaseSync(file));
  old.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE projects(project_id TEXT); INSERT INTO projects VALUES('legacy')");
  expect(fs.statSync(file + "-wal").size).toBeGreaterThan(0);
  expect(inspectDatabaseSchemaVersion(dir)).toMatchObject({ version: 0, needsMigration: true });
  expect(version(track(new IndexDb(dir).sql))).toBe(1);
  const names = fs.readdirSync(snapshots);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^kernel-v0-to-v1-.*\.sqlite$/);
  const saved = path.join(snapshots, names[0]);
  expect([mode(snapshots), mode(saved)]).toEqual([0o700, 0o600]);
  const backup = track(new DatabaseSync(saved, { readOnly: true }));
  expect(version(backup)).toBe(0);
  expect(tables(backup)).toEqual(["projects"]);
  expect(backup.prepare("SELECT * FROM projects").all()).toEqual([{ project_id: "legacy" }]);
});

test("a newer WAL database is rejected without changing any files", () => {
  const old = new DatabaseSync(file);
  old.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=99");
  old.close();
  const before = fs.readFileSync(file);
  expect(inspectDatabaseSchemaVersion(dir)).toMatchObject({ version: 99, compatible: false, needsMigration: false });
  expect(() => new IndexDb(dir)).toThrow(DatabaseDowngradeError);
  expect(() => new IndexDb(dir)).toThrow(expect.objectContaining({ code: "DB_VERSION_TOO_NEW", dbVersion: 99, supportedVersion: 1 }));
  expect(fs.readdirSync(dir)).toEqual(["kernel.sqlite"]);
  expect(fs.readFileSync(file)).toEqual(before);
});

test("inspection of a recovered database reads its WAL without rebuilding the source WAL index", () => {
  const live = path.join(dir, "live");
  const writer = track(new DatabaseSync(live));
  writer.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=99");
  fs.copyFileSync(live, file);
  fs.copyFileSync(live + "-wal", file + "-wal");
  expect(inspectDatabaseSchemaVersion(dir)).toMatchObject({ compatible: false, version: 99 });
  expect(() => new IndexDb(dir)).toThrow(DatabaseDowngradeError);
  expect(fs.existsSync(file + "-shm")).toBe(false);
});

test.each([true, false])("v2 migration with injected failure=%s retains its pre-migration snapshot", fail => {
  const original = track(new IndexDb(dir).sql);
  const migrate = () => track(new IndexDb(dir, { targetVersion: 2, migrations: { 2: sql => {
    expect(fs.readdirSync(snapshots)).toHaveLength(1);
    sql.exec("ALTER TABLE projects ADD COLUMN extra TEXT");
    if (fail) throw new Error("injected failure");
  } } }).sql);
  if (fail) expect(migrate).toThrow("injected failure");
  else migrate();
  const backup = track(new DatabaseSync(path.join(snapshots, fs.readdirSync(snapshots)[0]), { readOnly: true }));
  const hasExtra = (sql: DatabaseSync) => sql.prepare("PRAGMA table_info(projects)").all().some(row => row.name === "extra");
  expect([version(backup), hasExtra(backup)]).toEqual([1, false]);
  expect([version(original), hasExtra(original)]).toEqual([fail ? 1 : 2, !fail]);
});

test("snapshot failure prevents migration", () => {
  const old = track(new DatabaseSync(file));
  old.exec("CREATE TABLE projects(project_id TEXT)");
  fs.writeFileSync(snapshots, "block");
  expect(() => new IndexDb(dir)).toThrow();
  expect([version(old), tables(old)]).toEqual([0, ["projects"]]);
});

test("retention removes only the oldest managed snapshots", () => {
  const original = track(new IndexDb(dir).sql);
  fs.mkdirSync(snapshots);
  fs.writeFileSync(path.join(snapshots, "manual.sqlite"), "");
  for (let i = 1; i <= 10; i++) {
    const old = path.join(snapshots, `kernel-v0-to-v1-${i}-old.sqlite`);
    fs.writeFileSync(old, "");
    fs.utimesSync(old, i, i);
  }
  original.exec("PRAGMA user_version=0");
  track(new IndexDb(dir).sql);
  expect(fs.readdirSync(snapshots)).toHaveLength(11);
  expect(fs.existsSync(path.join(snapshots, "manual.sqlite"))).toBe(true);
  expect(fs.existsSync(path.join(snapshots, "kernel-v0-to-v1-1-old.sqlite"))).toBe(false);
});

test("module JSON replacement is atomic and directories and files are private", () => {
  const store = createModuleStorage(dir, "module-1");
  const schema = z.object({ value: z.number() });
  expect(store.readJson("nested/data.json", schema)).toBeUndefined();
  expect(listModuleDirs(dir)).toEqual([]);
  expect(fs.readdirSync(dir)).toEqual([]);
  const file = store.writeJson("nested/data.json", { value: 1 });
  expect(file).toBe(store.resolve("nested", "data.json"));
  const fd = fs.openSync(file, "r");
  try {
    store.writeJson("nested/data.json", { value: 2 });
    expect(JSON.parse(fs.readFileSync(fd, "utf8"))).toEqual({ value: 1 });
    expect(store.readJson("nested/data.json", schema)).toEqual({ value: 2 });
    expect(() => store.readJson("nested/data.json", z.string())).toThrow();
  } finally { fs.closeSync(fd); }
  expect(fs.readdirSync(path.dirname(file))).toEqual(["data.json"]);
  expect([getModulesRoot(dir), store.ensure(), path.dirname(file), file].map(mode)).toEqual([0o700, 0o700, 0o700, 0o600]);
  ensureModuleDir(dir, "a");
  fs.mkdirSync(path.join(getModulesRoot(dir), "BAD"));
  fs.writeFileSync(path.join(getModulesRoot(dir), "file"), "");
  expect(listModuleDirs(dir)).toEqual(["a", "module-1"]);
});

test("rejects invalid IDs and escaping paths before creating directories", () => {
  for (const id of ["", ".", "..", "../x", "Upper", "a/b", "a.b", "z".repeat(65)]) {
    expect(() => assertValidModuleId(id)).toThrow();
  }
  const store = createModuleStorage(dir, "test");
  for (const bad of ["", ".", "../x", "a/../b", "/absolute", "C:\\absolute", "..\\x", "a\0b"]) {
    expect(() => store.writeJson(bad, 3)).toThrow();
  }
  expect(fs.readdirSync(dir)).toEqual([]);
});

test.each(["root", "module", "parent", "file"])("rejects a symlink at %s", level => {
  const store = createModuleStorage(dir, "test");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside);
  const root = getModulesRoot(dir);
  const nested = path.join(store.dir, "nested");
  const target = { root, module: store.dir, parent: nested, file: path.join(nested, "data") }[level]!;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(outside, target, "dir");
  expect(() => store.readJson("nested/data", z.unknown())).toThrow();
  expect(() => store.writeJson("nested/data", 1)).toThrow();
  if (level === "module") expect(listModuleDirs(dir)).toEqual([]);
  if (level === "root" || level === "module") expect(() => store.ensure()).toThrow();
  expect(fs.readdirSync(outside)).toEqual([]);
});
