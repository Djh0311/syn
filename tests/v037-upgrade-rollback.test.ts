import { runWslDetachedSwitch } from "../src/kernel/upgrade/wslUpdater";
import { runUpdaterJobFile } from "../src/kernel/upgrade/updaterRunner";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it } from "vitest";
import { runMacDetachedSwitch } from "../src/kernel/upgrade/macUpdater";

let temp: string;
afterEach(() => { if (temp) fs.rmSync(temp, { recursive: true, force: true }); });

async function macFail(point: "before" | "same" | "slow" | "missing" | "nonzero" | "unhealthy" | "restored") {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "syn-mac-rb-"));
  const target = path.join(temp, "install", "syn-v2.app");
  const source = path.join(temp, "source.app");
  const dataDir = path.join(temp, "data");
  const launchAgentsDir = path.join(temp, "agents");
  const put = (file: string, value: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const versionFile = "Contents/Info.plist";
  put(path.join(source, versionFile), "new");
  put(path.join(target, versionFile), "old");
  put(path.join(launchAgentsDir, "syn.kernel.plist"), "old");
  if (point !== "missing") put(path.join(dataDir, "rollback-launcher.mjs"), "// isolated");
  const sameVersion = point === "same" || point === "slow";
  const previousVersion = sameVersion ? "0.3.7" : "0.3.6";
  const cmds: string[] = [];
  let now = 0, launcherCalls = 0;
  const result = await runMacDetachedSwitch({
    sourceAppPath: source, targetAppPath: target, dataDir, homeDir: temp, launchAgentsDir,
    targetVersion: "0.3.7", previousVersion, timeoutMs: 10, pollIntervalMs: 5, restartDesktop: false,
    nowImpl: () => now,
    sleepImpl: async ms => { now += ms; },
    applyVersionImpl: async () => {
      if (point === "before") throw Error("preflight refused");
      return { state: { previousVersion: sameVersion ? "0.3.5" : "0.3.6", history: [{ fromVersion: previousVersion }] } } as never;
    },
    execImpl: async (file, args) => {
      cmds.push([file, ...args].join(" "));
      if (file === "ditto") fs.cpSync(args[0], args[1], { recursive: true });
      if (args[0]?.endsWith("rollback-launcher.mjs")) {
        launcherCalls++;
        if (point === "nonzero") return { exitCode: 1, stdout: "", stderr: "restore denied" };
      }
      return { exitCode: file === "launchctl" && args[0] === "print" ? 113 : 0, stdout: "", stderr: "" };
    },
    fetchImpl: async () => {
      const ok = (point === "restored" && launcherCalls === 1) || (point === "slow" && now > 10);
      return Response.json({ ok, version: previousVersion }, { status: ok ? 200 : 503 });
    },
  });
  expect(fs.readFileSync(path.join(target, versionFile), "utf8")).toBe("old");
  expect(result.ok).toBe(false);
  return { result, cmds, launcherCalls };
}

it("Mac 后台切换前被拒只还原应用，不得回退或重启原服务", async () => {
  const { result, launcherCalls, cmds } = await macFail("before");
  expect(launcherCalls).toBe(0);
  expect(cmds.filter(c => c.startsWith("launchctl"))).toEqual([]);
  expect(result).toMatchObject({ rolledBack: true, activeVersion: "0.3.6", error: "preflight refused" });
});

it.each(["same", "slow"] as const)("同版本重启失败或缓慢 %s 不应误退至上一轮或误报后台已回退", async point => {
  const { launcherCalls, result } = await macFail(point);
  expect(launcherCalls).toBe(0);
  expect(result).toMatchObject({ rolledBack: false, rollbackOk: false, activeVersion: null });
});

it.each(["missing", "nonzero", "unhealthy"] as const)("应用已还原但后台未确认恢复 %s 时不能报回退成功", async point => {
  const { result, launcherCalls } = await macFail(point);
  expect(launcherCalls).toBe(point === "missing" ? 0 : 1);
  expect(result).toMatchObject({ rolledBack: false, rollbackOk: false, activeVersion: null });
  expect(result.rollbackError).toMatch(point === "nonzero" ? /restore denied/ : /回退|回滚|探活/);
});

it("新版失败，回退脚本成功且旧版重新健康才记录已回退", async () => {
  const { launcherCalls, result } = await macFail("restored");
  expect(launcherCalls).toBe(1);
  expect(result).toMatchObject({ rolledBack: true, rollbackOk: true, activeVersion: "0.3.6" });
});

it.each(["same", "untouched", "unhealthy", "restored"] as const)("WSL 同版本或回退后未健康不报成功 %s", async point => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "syn-wsl-rb-"));
  fs.writeFileSync(path.join(temp, "rollback-launcher.mjs"), "// isolated");
  if (point !== "untouched") fs.mkdirSync(path.join(temp, "versions", "0.3.7"), { recursive: true });
  let now = 0, calls = 0;
  const previousVersion = point === "same" ? "0.3.7" : "0.3.6";
  const result = await runWslDetachedSwitch({
    dataDir: temp, targetVersion: "0.3.7", previousVersion, timeoutMs: 10, pollIntervalMs: 5,
    nowImpl: () => now, sleepImpl: async ms => { now += ms; },
    readUpgradeStateImpl: () => ({ activeVersion: previousVersion }),
    applyVersionImpl: async () => ({ state: { history: [{ fromVersion: previousVersion }] } }) as never,
    execFileImpl: async (_, args) => {
      if (args[0]?.endsWith("rollback-launcher.mjs")) calls++;
      return { stdout: "", stderr: "" };
    },
    fetchImpl: async () => Response.json({ ok: point === "restored" && calls === 1, version: previousVersion }),
  });
  expect(calls).toBe(point === "same" || point === "untouched" ? 0 : 1);
  expect(result.rolledBack).toBe(point === "restored");
  expect(result.activeVersion).toBe(point === "restored" ? previousVersion : null);
});

it("Mac 后台回退失败的原因，必须写进任务以及后台阶段。桌面单独展示已还原", async () => {
  const { result } = await macFail("nonzero");
  const spec = path.join(temp, "job.json");
  fs.writeFileSync(spec, JSON.stringify({
    jobId: "mac-rollback", nodeId: "local", platform: "darwin", dataDir: temp,
    targetVersion: "0.3.7", previousVersion: "0.3.6", sourceAppPath: path.join(temp, "source.app"),
  }));
  const { job } = await runUpdaterJobFile(spec, { runMac: async () => result });
  expect(job.status).toBe("failed");
  expect(job.targets[0]).toMatchObject({ activeVersion: null, rolledBack: false, status: "failed" });
  expect(job.targets[0].detail).toContain("restore denied");
  expect(job.error).toContain("restore denied");
  expect(job.stages.find(s => s.stage === "backend")?.detail).toContain("restore denied");
  expect(job.stages.find(s => s.stage === "desktop")?.status).toBe("rolled_back");
});
