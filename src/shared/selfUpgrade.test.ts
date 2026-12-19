import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, afterEach, beforeEach, expect, it, vi } from "vitest";
import { version } from "../../package.json";
import { applyVersion, BACKEND_VERSION_BUNDLES, probeVersion, readUpgradeState, rollbackVersion, stageVersion } from "./selfUpgrade";

let dataDir: string;
const bundle = path.resolve("dist/main");
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-plugin-upgrade-test-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

it("boots a real plugin worker from the staged five-file bundle, then reaps it", async () => {
  stageVersion({ dataDir, sourceDir: bundle, version });
  const result = await probeVersion({ dataDir, version, nodeBin: process.execPath });
  if (!result.ok) throw Error(result.stage + ": " + result.error);
  expect(result.checks).toEqual(expect.arrayContaining([
    { stage: "gateway", ok: true }, { stage: "plugin_worker", ok: true }, { stage: "plugin_worker_reap", ok: true },
  ]));
  expect(fs.readdirSync(dataDir)).toEqual(["versions"]);
  expect(fs.existsSync(path.join(dataDir, "versions", version, "codemode-worker.mjs"))).toBe(true);
});

it("normalizes a symlinked TMPDIR and boots the real plugin worker", async () => {
  const real = path.join(dataDir, "target"), link = path.join(dataDir, "tmp-link");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  vi.stubEnv("TMPDIR", link);
  vi.stubEnv("TEMP", link);
  expect(os.tmpdir()).toBe(link);
  stageVersion({ dataDir, sourceDir: bundle, version });
  const result = await probeVersion({ dataDir, version, nodeBin: process.execPath });
  if (!result.ok) throw Error(result.stage + ": " + result.error);
  expect(result.checks).toContainEqual({ stage: "plugin_worker", ok: true });
  expect(fs.readdirSync(real)).toEqual([]);
});

it("blocks rollback before switching while accounts still need Syn renewal", async () => {
  const flags = { dataDir, nodeBin: process.execPath, skipProbe: true };
  stageVersion({ dataDir, sourceDir: bundle, version: "0.1.7" });
  stageVersion({ dataDir, sourceDir: bundle, version: "0.1.8" });
  const applied = await applyVersion({ ...flags, version: "0.2.0", sourceDir: bundle });
  const file = path.join(dataDir, "modules/account-gateway/renewal-ownership.json");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const updatedAt = new Date().toISOString();
  const accounts = [
    { provider: "warp", accountId: "fixture-one@example.invalid", owner: "syn-gateway", updatedAt },
    { provider: "cursor", accountId: "fixture-two", owner: "syn-gateway", updatedAt },
    { provider: "warp", accountId: "untouched-magpie-account", owner: "magpie", updatedAt },
  ];
  const save = () => fs.writeFileSync(file, JSON.stringify({ version: 1, defaultOwner: "magpie", updatedAt, accounts }), { mode: 0o600 });
  save();
  const original = fs.readFileSync(applied.shimPath);
  const state = readUpgradeState(dataDir);
  for (const targetVersion of ["0.1.7", "0.1.8"]) {
    const expected = "拒绝切换：仍有账号由 Syn 托管续期，请先逐个执行迁移回滚并完成落槌：\n" +
      "syn gateway accounts-migrate-rollback --provider warp --account-id fixture-one@example.invalid\n" +
      "syn gateway accounts-migrate-rollback --provider cursor --account-id fixture-two";
    await expect(rollbackVersion({ ...flags, targetVersion })).rejects.toThrow(expected);
    expect(readUpgradeState(dataDir)).toEqual(state);
    expect(fs.readFileSync(applied.shimPath)).toEqual(original);
  }
  for (const account of accounts) account.owner = "magpie";
  save();
  expect((await rollbackVersion({ ...flags, targetVersion: "0.1.7" })).state.activeVersion).toBe("0.1.7");
});

it("blocks rollback to <=0.3.7 when dataDir contains 0.3.8-only room threads or multi-key providers", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const flags = { dataDir, nodeBin: process.execPath, skipProbe: true };
  stageVersion({ dataDir, sourceDir: bundle, version: "0.3.7" });
  const applied = await applyVersion({ ...flags, version: "0.3.8", sourceDir: bundle });
  const original = fs.readFileSync(applied.shimPath);
  const state = readUpgradeState(dataDir);

  const db = new DatabaseSync(path.join(dataDir, "kernel.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, origin_kind TEXT)");
  db.prepare("INSERT INTO threads (id, origin_kind) VALUES (?, ?)").run("t-room-1", "room");
  db.close();

  await expect(rollbackVersion({ ...flags, targetVersion: "0.3.7" })).rejects.toThrow(
    /拒绝回退到 0\.3\.7.*originKind="room".*syn backup restore/,
  );
  expect(readUpgradeState(dataDir)).toEqual(state);
  expect(fs.readFileSync(applied.shimPath)).toEqual(original);

  // Removing incompatible 0.3.8 records allows rollback to 0.3.7 cleanly
  fs.rmSync(path.join(dataDir, "kernel.sqlite"), { force: true });
  expect((await rollbackVersion({ ...flags, targetVersion: "0.3.7" })).state.activeVersion).toBe("0.3.7");
});

it("rejects a gateway whose /status passes but plugin-worker entrypoint fails", async () => {
  const sourceDir = path.join(dataDir, "fixture-bundle");
  fs.mkdirSync(sourceDir);
  for (const file of BACKEND_VERSION_BUNDLES) fs.copyFileSync(path.join(bundle, file), path.join(sourceDir, file));
  const gateway = path.join(sourceDir, "account-gateway.cjs");
  const script = fs.readFileSync(gateway, "utf8");
  const offset = script.startsWith("#!") ? script.indexOf("\n") + 1 : 0;
  fs.writeFileSync(gateway, script.slice(0, offset) + 'if (process.argv.includes("--plugin-worker")) process.exit(1);\n' + script.slice(offset));
  stageVersion({ dataDir, sourceDir, version });
  const result = await probeVersion({ dataDir, version, nodeBin: process.execPath });
  expect(result).toMatchObject({ ok: false, stage: "plugin_worker" });
  expect(result.checks).toContainEqual({ stage: "gateway", ok: true });
});

describe("F1-C darwin bridge service output", () => {
  it("generates three launch agents, preserves bridge arguments on upgrade; Linux remains two", async () => {
    const { serviceOutputs } = await import("./selfUpgrade");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(path.join(tmpdir(), "syn-f1c-bridge-"));
    try {
      const data = path.join(home, "data");
      const first = serviceOutputs("darwin", home, data, "0.1.10", "/usr/local/bin/node");
      expect(first.files.map(f => path.basename(f.file))).toEqual(["syn.account-gateway.plist", "syn.kernel.plist", "syn.bridge.plist"]);
      const bridge = first.files[2];
      expect(bridge.file).toBe(path.join(home, "Library/LaunchAgents/syn.bridge.plist"));
      expect(bridge.content).toContain("<string>syn.bridge</string>");
      expect(bridge.content).toContain(path.join(data, "versions/0.1.10/bridge.cjs"));
      expect(bridge.content).toContain("bridge-launchd.log");
      expect(bridge.content).toContain("<string>--already-running-ok</string>");
      mkdirSync(path.dirname(bridge.file), { recursive: true });
      writeFileSync(bridge.file, bridge.content.replace("<string>18940</string>", "<string>19999</string>"));
      const next = serviceOutputs("darwin", home, data, "0.1.11", "/opt/homebrew/bin/node");
      expect(next.files[2].content).toContain("<string>19999</string>");
      expect(next.files[2].content).toContain("<string>/opt/homebrew/bin/node</string>");
      expect(next.files[2].content).toContain("versions/0.1.11/bridge.cjs");
      expect(next.files[2].content).not.toContain("versions/0.1.10");
      expect(next.reloadHint).toContain("syn.bridge");
      expect(serviceOutputs("linux", home, data, "0.1.11", "/usr/bin/node").files).toHaveLength(2);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
