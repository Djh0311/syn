import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  adoptDesktopBaseline, applyDesktopPair, rollbackDesktopPair, readDesktopUpgradeState, setDesktopUpgradeRawFsForTest,
} from "../src/shared/desktopUpgrade";
import { sha256File, writeDesktopBundle } from "./desktopPairFixture";

let root: string, dataDir: string, installDir: string, packageDir: string;
const pieces = ["syn-v2.exe", "resources/app.asar", "resources/app.asar.unpacked", "resources/app"];
const files = [pieces[0], pieces[1], pieces[2] + "/native/addon.txt", pieces[3] + "/boot.cjs"];
const hashes = (dir = installDir) => files.map(name => {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? sha256File(file) : "missing";
});
const statePath = () => path.join(dataDir, "upgrade", "desktop-state.json");
const target = (name: string) => name === "desktop-state.json" ? statePath() : path.join(installDir, name);
const apply = () => applyDesktopPair({ dataDir, installDir, packageDir, version: "0.3.7" });
const read = () => readDesktopUpgradeState(dataDir, { installDir });

function blockRename(name: string, always = false) {
  let failures = 0;
  setDesktopUpgradeRawFsForTest({
    ...fs,
    renameSync(from, to) {
      if (to === target(name) && (always || !failures)) {
        failures++;
        throw new Error("interrupted " + name);
      }
      fs.renameSync(from, to);
    },
  });
  return () => failures;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-pair-037-"));
  dataDir = path.join(root, "data");
  installDir = path.join(root, "install");
  packageDir = path.join(root, "new");
  fs.mkdirSync(dataDir);
  const extra = { includeUnpacked: true, includeBootApp: true };
  writeDesktopBundle(installDir, "0.3.6", extra);
  writeDesktopBundle(packageDir, "0.3.7", { ...extra, writeManifest: true });
});
afterEach(() => {
  setDesktopUpgradeRawFsForTest(null);
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([...pieces, "desktop-state.json"])("新版或记录落位失败，要还原每一个原件并保留可用备份 %s", name => {
  const before = hashes();
  const count = blockRename(name);
  expect(apply).toThrow("interrupted " + name);
  expect(count()).toBe(1);
  const state = read();
  console.info(name, hashes().map((h,i) => h === before[i] ? "original" : h === "missing" ? h : "new"),
    state.backups.length, state.history.at(-1)?.rolledBack);
  expect(hashes()).toEqual(before);
  expect(state.activeVersion).toBeNull();
  expect(state.history.at(-1)).toMatchObject({ ok: false, rolledBack: true });
  const backup = state.backups.find(b=>b.backupId===state.lastGoodBackupId);
  expect(backup?.rollbackEligible).toBe(true);
  expect(hashes(backup!.backupDir)).toEqual(before);
  expect(apply().state.activeVersion).toBe("0.3.7");
  expect(hashes()).toEqual(hashes(packageDir));
});

it("原件移回也失败时如实报错，原件和备用副本可供稍后恢复", () => {
  const before = hashes();
  const count = blockRename(pieces[1], true);
  expect(apply).toThrow(/回退未完成/);
  expect(count()).toBeGreaterThan(1);
  expect(read().history.at(-1)).toMatchObject({ ok: false, rolledBack: false });
  const backup = read().backups.at(-1)!;
  expect(hashes(backup.backupDir)).toEqual(before);
  const prev = fs.readdirSync(path.dirname(target(pieces[1]))).find(f=>f.startsWith("app.asar.syn-prev-"));
  expect(prev && sha256File(path.join(installDir,"resources",prev))).toBe(before[1]);
  setDesktopUpgradeRawFsForTest(null);
  expect(rollbackDesktopPair({ installDir, dataDir }).ok).toBe(true);
  expect(hashes()).toEqual(before);
});

it("主动回退在状态落盘失败时保留正在使用的新版", () => {
  const good = apply();
  const before = hashes();
  const count = blockRename("desktop-state.json");
  expect(()=>rollbackDesktopPair({ installDir, dataDir })).toThrow("interrupted");
  expect(count()).toBe(1);
  expect(read().activeVersion).toBe("0.3.7");
  expect(read().lastGoodBackupId).toBe(good.backupId);
  expect(hashes()).toEqual(before);
});

it.each([...pieces, "desktop-state.json", "incomplete"])("离线恢复中途失败，保持启动文件、资源与版本一致 %s", name => {
  const incomplete = name === "incomplete";
  const old = hashes();
  apply();
  const current = hashes(), script = read().recoveryLauncherPath;
  const inject = path.join(root, "offline-io.mjs");
  fs.writeFileSync(inject, `
    import fs from "node:fs";
    const target = ${JSON.stringify(target(incomplete ? pieces[1] : name))}, rename = fs.renameSync;
    let failed = false;
    fs.renameSync = (from, to) => {
      if (to === target && (!failed || ${incomplete})) {
        failed = true;
        throw Error("isolated offline interruption");
      }
      return rename(from, to);
    };
  `);
  const bad = spawnSync(process.execPath, ["--import", inject, script], { encoding: "utf8", timeout: 10_000 });
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("isolated offline interruption");
  if (incomplete) {
    expect(bad.stderr).toContain("rollback incomplete");
    expect(hashes()).toEqual(current.map((h, i) => i === 1 ? "missing" : h));
    expect(read().history.at(-1)).toMatchObject({ action: "rollback", ok: false, rolledBack: false });
    expect(read().activeVersion).toBeNull();
  } else {
    expect(hashes()).toEqual(current);
    expect(read().activeVersion).toBe("0.3.7");
  }
  expect(fs.readdirSync(path.dirname(statePath())).filter(f => f.endsWith(".tmp"))).toEqual([]);
  const ok = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 10_000 });
  expect(ok.status, ok.stderr).toBe(0);
  expect(hashes()).toEqual(old);
  expect(read().activeVersion).toBe("pre-upgrade");
});

it("写状态持续失败后可用的五份历史备份不应先被淘汰", () => {
  for(let i=0;i<5;i++)apply();
  const records = read().backups;
  expect(records).toHaveLength(5);
  blockRename("desktop-state.json", true);
  expect(apply).toThrow("interrupted");
  expect(read().backups.map(b=>b.backupId)).toEqual(records.map(b=>b.backupId));
  for (const b of records) expect(sha256File(path.join(b.backupDir,b.exeRelPath))).toBe(b.exeSha256);
});

it("主动回退遇到二次失败时清空未确认的当前版本，保留可重试的备份", () => {
  const old = hashes();
  apply();
  blockRename(pieces[1], true);
  expect(() => rollbackDesktopPair({ installDir, dataDir })).toThrow(/回退未完成/);
  expect(read()).toMatchObject({ activeVersion: null, activeAsarSha256: null, activeExeSha256: null });
  expect(read().history.at(-1)).toMatchObject({ action: "rollback", ok: false, rolledBack: false });
  setDesktopUpgradeRawFsForTest(null);
  expect(rollbackDesktopPair({ installDir, dataDir }).ok).toBe(true);
  expect(hashes()).toEqual(old);
});

it("反复失败的相同四件不能挤掉五套不同版本，最新一份仍能用于恢复", () => {
  for (let i = 1; i <= 4; i++) {
    const version = "0.3." + i;
    const folder = path.join(root, version);
    writeDesktopBundle(folder, version, { includeUnpacked: true, includeBootApp: true, writeManifest: true });
    applyDesktopPair({ installDir, dataDir, packageDir: folder, version });
  }
  const old = hashes();
  for (let i = 0; i < 6; i++) {
    blockRename(pieces[0]);
    expect(apply).toThrow("interrupted");
  }
  const state = read();
  expect(state.backups.map(b => b.version)).toEqual(["pre-upgrade", "0.3.1", "0.3.2", "0.3.3", "0.3.4"]);
  for (const b of state.backups) expect(sha256File(path.join(b.backupDir, b.exeRelPath))).toBe(b.exeSha256);
  expect(hashes(state.backups.find(b => b.backupId === state.lastGoodBackupId)!.backupDir)).toEqual(old);
});

it.each(["unchanged", "damaged", "live changed"])("失败后保留同一份有效恢复点，旧副本损坏或在用内容已变时重选 %s", mode => {
  const baseline = adoptDesktopBaseline({ dataDir, installDir, version: "0.3.6" });
  const prior = baseline.state.backups.find(b => b.backupId === baseline.backupId)!;
  if (mode === "damaged") fs.appendFileSync(path.join(prior.backupDir, files[2]), "corrupted");
  if (mode === "live changed") fs.appendFileSync(target(files[3]), "repaired");
  const expected = hashes();
  blockRename(pieces[1]);
  expect(apply).toThrow("interrupted");
  const state = read();
  const backup = state.backups.find(b => b.backupId === state.lastGoodBackupId)!;
  expect(backup.backupId === baseline.backupId).toBe(mode === "unchanged");
  expect(hashes(backup.backupDir)).toEqual(expected);
  expect(hashes()).toEqual(expected);
  expect(state.history.at(-1)).toMatchObject({ ok: false, rolledBack: true });
  expect(rollbackDesktopPair({ dataDir, installDir }).backupId).toBe(backup.backupId);
  expect(hashes()).toEqual(expected);
});
