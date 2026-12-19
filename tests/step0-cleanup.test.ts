import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without .d.mts
import { executeVersionCleanup, planVersionCleanup } from "../scripts/clean-unused-versions.mjs";

const tempDirs: string[] = [];

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syn-step0-clean-test-"));
  tempDirs.push(root);
  const homeDir = path.join(root, "home");
  const dataDir = path.join(homeDir, ".syn-v2");
  const versionsDir = path.join(dataDir, "versions");
  const upgradeDir = path.join(dataDir, "upgrade");
  const binDir = path.join(dataDir, "bin");
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.mkdirSync(upgradeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  for (const v of ["0.1.0", "0.1.5", "0.1.6", "0.1.7", "0.1.8", "0.1.9"]) {
    const dir = path.join(versionsDir, v);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "kernel.cjs"), "// " + v);
  }

  const versionsState = {
    schemaVersion: 1,
    activeVersion: "0.1.9",
    previousVersion: "0.1.7",
    updatedAt: "2026-11-27T00:00:00.000Z",
    history: [],
  };
  const upgradeState = {
    activeVersion: "0.1.9",
    previousVersion: "0.1.7",
    platform: "linux",
  };
  const versionsStatePath = path.join(versionsDir, "state.json");
  const upgradeStatePath = path.join(upgradeDir, "state.json");
  fs.writeFileSync(versionsStatePath, JSON.stringify(versionsState, null, 2));
  fs.writeFileSync(upgradeStatePath, JSON.stringify(upgradeState, null, 2));
  fs.writeFileSync(
    path.join(binDir, "syn"),
    `#!/bin/sh\nexec '/usr/bin/node' '${path.join(versionsDir, "0.1.9", "syn.cjs")}' "$@"\n`,
  );

  return { root, homeDir, dataDir, versionsDir, versionsStatePath, upgradeStatePath };
}

const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Step 0 unused version cleanup safety guard", () => {
  it("protects activeVersion, previousVersion, systemd, launchd, shim, and Windows Scheduled Task references, and never mutates state files", () => {
    const fx = makeTempFixture();
    const systemdDir = path.join(fx.homeDir, ".config", "systemd", "user");
    fs.mkdirSync(systemdDir, { recursive: true });
    fs.writeFileSync(
      path.join(systemdDir, "syn-kernel.service"),
      `[Service]\nExecStart="/usr/bin/node" "${path.join(fx.versionsDir, "0.1.8", "kernel.cjs")}"\n`,
    );
    // Simulate shim referencing 0.1.5 and Windows task referencing 0.1.6
    fs.writeFileSync(
      path.join(fx.dataDir, "bin", "syn"),
      `#!/bin/sh\nexec '/usr/bin/node' '${path.join(fx.versionsDir, "0.1.5", "syn.cjs")}' "$@"\n`,
    );

    const beforeVersionsHash = sha256(fx.versionsStatePath);
    const beforeUpgradeHash = sha256(fx.upgradeStatePath);

    const dryRun = executeVersionCleanup({
      dataDir: fx.dataDir,
      homeDir: fx.homeDir,
      platform: "linux",
      apply: false,
      taskQuery: () => String.raw`node.exe C:\Users\admin\.syn-v2\versions\0.1.6\bridge.cjs --watch`,
    });

    expect(dryRun.applied).toBe(false);
    expect(dryRun.keep.map((k: { version: string }) => k.version)).toEqual([
      "0.1.5",
      "0.1.6",
      "0.1.7",
      "0.1.8",
      "0.1.9",
    ]);
    expect(dryRun.remove).toEqual(["0.1.0"]);
    // Dry run deletes nothing
    expect(fs.existsSync(path.join(fx.versionsDir, "0.1.0"))).toBe(true);

    const applied = executeVersionCleanup({
      dataDir: fx.dataDir,
      homeDir: fx.homeDir,
      platform: "linux",
      apply: true,
      taskQuery: () => String.raw`node.exe C:\Users\admin\.syn-v2\versions\0.1.6\bridge.cjs --watch`,
    });

    expect(applied.removed).toEqual(["0.1.0"]);
    expect(fs.existsSync(path.join(fx.versionsDir, "0.1.0"))).toBe(false);
    for (const kept of ["0.1.5", "0.1.6", "0.1.7", "0.1.8", "0.1.9"]) {
      expect(fs.existsSync(path.join(fx.versionsDir, kept))).toBe(true);
    }
    // State files must remain byte-for-byte untouched
    expect(sha256(fx.versionsStatePath)).toBe(beforeVersionsHash);
    expect(sha256(fx.upgradeStatePath)).toBe(beforeUpgradeHash);
  });

  it.each(["override.conf", "nested/override.conf"])("protects a version referenced only by systemd drop-in %s without changing state", relative => {
    const fx = makeTempFixture();
    const systemdDir = path.join(fx.homeDir, ".config/systemd/user");
    const override = path.join(systemdDir, "syn-kernel.service.d", relative);
    fs.mkdirSync(path.dirname(override), { recursive: true });
    fs.writeFileSync(path.join(systemdDir, "syn-kernel.service"),
      `[Service]\nExecStart=/usr/bin/node "${fx.versionsDir}/0.1.9/kernel.cjs"\n`);
    fs.writeFileSync(override,
      `[Service]\nExecStart=\nExecStart=/usr/bin/node "${fx.versionsDir}/0.1.6/kernel.cjs"\n`);
    const before = [fx.versionsStatePath, fx.upgradeStatePath].map(sha256);
    const options = { dataDir: fx.dataDir, homeDir: fx.homeDir, platform: "linux" };
    for (const apply of [false, true]) {
      const result = executeVersionCleanup({ ...options, apply });
      expect(result.keep).toContainEqual({
        version: "0.1.6", reasons: ["systemd:syn-kernel.service.d/" + relative],
      });
      expect(result.remove).not.toContain("0.1.6");
      expect(result.removed).not.toContain("0.1.6");
      expect(fs.existsSync(path.join(fx.versionsDir, "0.1.6/kernel.cjs"))).toBe(true);
      expect([fx.versionsStatePath, fx.upgradeStatePath].map(sha256)).toEqual(before);
    }
  });

  it("protects darwin launchd syn.bridge.plist references and rejects mismatched state files or Windows paths", () => {
    const fx = makeTempFixture();
    const launchAgents = path.join(fx.homeDir, "Library", "LaunchAgents");
    fs.mkdirSync(launchAgents, { recursive: true });
    fs.writeFileSync(
      path.join(launchAgents, "syn.bridge.plist"),
      `<plist><dict><key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>${fx.versionsDir}/0.1.8/bridge.cjs</string></array></dict></plist>`,
    );

    const plan = planVersionCleanup({
      dataDir: fx.dataDir,
      homeDir: fx.homeDir,
      platform: "darwin",
    });
    expect(plan.keep.map((k: { version: string }) => k.version)).toContain("0.1.8");
    expect(plan.keep.map((k: { version: string }) => k.version)).toContain("0.1.9");
    expect(plan.keep.map((k: { version: string }) => k.version)).toContain("0.1.7");

    // Windows versions path is unconditionally refused
    expect(() =>
      planVersionCleanup({
        dataDir: "/mnt/c/Users/admin/.syn-v2",
        homeDir: fx.homeDir,
        platform: "linux",
      }),
    ).toThrow(/Windows/i);

    // Mismatched state files are refused
    fs.writeFileSync(
      fx.upgradeStatePath,
      JSON.stringify({ activeVersion: "0.1.8", previousVersion: "0.1.7" }),
    );
    expect(() =>
      planVersionCleanup({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        platform: "darwin",
      }),
    ).toThrow(/mismatch/i);
  });
});
