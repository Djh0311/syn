import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  FleetUpgradeJob,
  createInitialFleetStages,
  type FleetUpgradeStage,
  type FleetUpgradeStatus,
} from "../../shared/contracts/upgradeFleet";
import {
  FLEET_JOB_MAX_BYTES,
  FLEET_JOB_MAX_HISTORY,
  FleetJobStoreSchema,
  UpdaterJobSpec,
  boundFleetJobStore,
  emptyFleetJobStore,
  fleetJobStorePath,
  claimFleetUpdater,
  mergeFleetJobTarget,
  readFleetJobStore,
  upsertFleetJob,
  writeFleetJobStore,
  writeJsonAtomic,
  type FleetJobStoreFile,
} from "./fleetJobStore";
import { confirmSwitch, waitForIdleSwitch } from "./switchGuard";
import { runMacDetachedSwitch, type MacSwitchOptions, type MacSwitchResult } from "./macUpdater";
import { runWslDetachedSwitch, type WslSwitchOptions, type WslSwitchResult } from "./wslUpdater";

export {
  FLEET_JOB_MAX_BYTES,
  FLEET_JOB_MAX_HISTORY,
  FleetJobStoreSchema,
  UpdaterJobSpec,
  boundFleetJobStore,
  emptyFleetJobStore,
  fleetJobStorePath,
  readFleetJobStore,
  upsertFleetJob,
  writeFleetJobStore,
  writeJsonAtomic,
  type FleetJobStoreFile,
};

export interface UpdaterRunnerDeps {
  runWsl?: (opts: WslSwitchOptions) => Promise<WslSwitchResult>;
  runMac?: (opts: MacSwitchOptions) => Promise<MacSwitchResult>;
  now?: () => Date;
}

function updateStage(
  stages: FleetUpgradeJob["stages"],
  stage: FleetUpgradeStage,
  status: FleetUpgradeStatus,
  at: string,
  detail?: string,
): FleetUpgradeJob["stages"] {
  return stages.map((entry) => {
    if (entry.stage !== stage) return entry;
    return {
      ...entry,
      status,
      startedAt: entry.startedAt ?? at,
      ...(status === "succeeded" || status === "failed" || status === "rolled_back" ? { completedAt: at } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  });
}

function standaloneJob(spec: UpdaterJobSpec, nowIso: string): FleetUpgradeJob {
  const stages = updateStage(updateStage(createInitialFleetStages(), "prepare", "succeeded", nowIso), "authorize", "succeeded", nowIso);
  return {
    jobId: spec.jobId,
    planDigest: "0".repeat(64),
    targetVersion: spec.targetVersion,
    previousVersion: spec.previousVersion ?? "unknown",
    status: "running",
    currentStage: "backend",
    startedAt: nowIso,
    updatedAt: nowIso,
    stages,
    targets: [{
      nodeId: spec.nodeId, label: spec.nodeId, platform: spec.platform, status: "running",
      previousVersion: spec.previousVersion ?? null, activeVersion: spec.previousVersion ?? null, rolledBack: false,
    }],
  };
}

export function parseUpdaterArgs(argv: readonly string[]): {
  jobFile: string;
  cleanupPlist?: string;
  cleanupLaunchdLabel?: string;
} {
  let jobFile = "";
  let cleanupPlist = "";
  let cleanupLaunchdLabel = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--job-file") { jobFile = argv[i + 1] ?? ""; i++; }
    else if (arg.startsWith("--job-file=")) { jobFile = arg.slice("--job-file=".length); }
    else if (arg === "--cleanup-plist") { cleanupPlist = argv[i + 1] ?? ""; i++; }
    else if (arg.startsWith("--cleanup-plist=")) { cleanupPlist = arg.slice("--cleanup-plist=".length); }
    else if (arg === "--cleanup-launchd-label") { cleanupLaunchdLabel = argv[i + 1] ?? ""; i++; }
    else if (arg.startsWith("--cleanup-launchd-label=")) { cleanupLaunchdLabel = arg.slice("--cleanup-launchd-label=".length); }
  }
  if (!jobFile.trim()) throw new Error("缺少必需参数 --job-file <path>");
  return {
    jobFile: path.resolve(jobFile),
    ...(cleanupPlist.trim() ? { cleanupPlist: path.resolve(cleanupPlist) } : {}),
    ...(cleanupLaunchdLabel.trim() ? { cleanupLaunchdLabel: cleanupLaunchdLabel.trim() } : {}),
  };
}

export async function runUpdaterJobFile(
  jobFilePath: string,
  deps: UpdaterRunnerDeps = {},
): Promise<{ ok: boolean; exitCode: number; job: FleetUpgradeJob }> {
  const nowFn = deps.now ?? (() => new Date());
  const spec = UpdaterJobSpec.parse(JSON.parse(fs.readFileSync(path.resolve(jobFilePath), "utf8")));
  const wslRunner = deps.runWsl ?? runWslDetachedSwitch;
  const macRunner = deps.runMac ?? runMacDetachedSwitch;

  const startIso = nowFn().toISOString();
  const job = claimFleetUpdater(spec, () => standaloneJob(spec, startIso));
  const local = job.targets.find(t => t.nodeId === spec.nodeId)!;
  if (local.status !== "pending" && local.status !== "running" && local.status !== "queued_wait_idle") {
    const ok = local.status === "succeeded";
    return { ok, exitCode: ok ? 0 : 1, job };
  }

  const onStep = async (step: string, detail?: string) => {
    const stage: FleetUpgradeStage = step === "health-probe" ? "verify" : step.startsWith("desktop") ? "desktop" : "backend";
    mergeFleetJobTarget(spec.dataDir, spec.jobId, spec.nodeId, { status: "running", detail: detail ?? step }, {
      nowIso: nowFn().toISOString(), currentStage: stage,
      stageUpdates: [{ stage, status: "running", detail: detail ?? step }],
    });
  };
  if (local.status !== "queued_wait_idle") await onStep("backend", "正在执行独立升级切换");

  let release: (() => void) | undefined;
  const beforeSwitch = async () => {
    if (!spec.switchGuardSocket) return;
    if (spec.waitIdleTimeoutMs === undefined) {
      release = await confirmSwitch(spec.switchGuardSocket);
    } else {
      release = await waitForIdleSwitch(spec.switchGuardSocket, spec.waitIdleTimeoutMs, detail => {
        mergeFleetJobTarget(spec.dataDir, spec.jobId, spec.nodeId, { status: "queued_wait_idle", detail }, {
          currentStage: "backend", stageUpdates: [{ stage: "backend", status: "queued_wait_idle", detail }],
        });
      }, spec.pollIntervalMs);
    }
    await onStep("backend", "已确认空闲，正在切换版本");
  };
  let switchResult: WslSwitchResult | MacSwitchResult;
  try {
    if (spec.platform === "wsl" || spec.platform === "linux") {
      switchResult = await wslRunner({
        beforeSwitch,
        dataDir: spec.dataDir, targetVersion: spec.targetVersion, previousVersion: spec.previousVersion,
        candidateDir: spec.candidateDir, updateServiceFiles: spec.updateServiceFiles, nodeBin: spec.nodeBin,
        healthUrl: spec.healthUrl, services: spec.services, timeoutMs: spec.timeoutMs, pollIntervalMs: spec.pollIntervalMs, onStep,
      });
    } else if (spec.platform === "darwin") {
      if (!spec.sourceAppPath) throw new Error("Mac 独立更新器缺少 sourceAppPath");
      switchResult = await macRunner({
        beforeSwitch,
        sourceAppPath: spec.sourceAppPath, targetAppPath: spec.targetAppPath, targetVersion: spec.targetVersion,
        previousVersion: spec.previousVersion, dataDir: spec.dataDir, candidateDir: spec.candidateDir,
        nodeBin: spec.nodeBin, updateServiceFiles: spec.updateServiceFiles, launchAgentsDir: spec.launchAgentsDir,
        launchAgentLabels: spec.launchAgentLabels, healthUrl: spec.healthUrl, timeoutMs: spec.timeoutMs,
        pollIntervalMs: spec.pollIntervalMs, onStep,
      });
    } else {
      throw new Error(`updaterRunner 不支持平台: ${spec.platform}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    switchResult = {
      ok: false, rolledBack: false, targetVersion: spec.targetVersion,
      previousVersion: spec.previousVersion ?? null, activeVersion: spec.previousVersion ?? null, steps: [], error: msg,
    };
  } finally {
    release?.();
  }

  const endIso = nowFn().toISOString();
  const macResult = spec.platform === "darwin" ? (switchResult as MacSwitchResult) : undefined;
  const targetStatus: FleetUpgradeStatus = switchResult.ok ? "succeeded" : switchResult.rolledBack ? "rolled_back" : "failed";
  const failure = switchResult.rollbackError
    ? `${switchResult.error ?? "升级失败"}。回退未确认，${switchResult.rollbackError}`
    : switchResult.error;
  const targetDetail = switchResult.ok
    ? macResult?.desktopDetail
      ? `已平滑切换至 ${spec.targetVersion}（${macResult.desktopDetail}）`
      : `已平滑切换至 ${spec.targetVersion}`
    : switchResult.rolledBack
      ? `升级失败并已自动回滚: ${switchResult.error ?? "unknown"}`
      : `升级失败: ${failure ?? "unknown"}`;

  const stageUpdates: Array<{ stage: FleetUpgradeStage; status: FleetUpgradeStatus; detail?: string }> = [];
  const hasPendingDesktop = job.targets.some((t) => t.platform === "win32" && t.status === "pending");
  if (spec.platform === "darwin") {
    const backendFailed = !switchResult.ok && macResult?.desktopStatus !== "failed";
    const backendStatus: FleetUpgradeStatus = backendFailed
      ? (switchResult.rolledBack ? "rolled_back" : "failed")
      : "succeeded";
    const desktopStatus: FleetUpgradeStatus =
      macResult?.desktopRestored ? "rolled_back" : macResult?.desktopStatus === "failed"
        ? "failed"
        : switchResult.ok
          ? "succeeded"
          : targetStatus;
    const desktopDetail =
      macResult?.desktopDetail ??
      (macResult?.desktopRestored ? "Mac 应用已还原" : switchResult.ok ? "Mac 应用包原子切换完成" : failure);
    stageUpdates.push(
      { stage: "backend", status: backendStatus, detail: backendFailed ? failure : "后端平滑切换与探活完成" },
      { stage: "desktop", status: desktopStatus, detail: desktopDetail },
    );
  } else {
    stageUpdates.push({ stage: "backend", status: targetStatus, detail: switchResult.ok ? "后端平滑切换完成" : failure });
    if (!hasPendingDesktop && switchResult.ok) {
      stageUpdates.push({ stage: "desktop", status: "succeeded", detail: "无待切换桌面节点" });
    }
  }

  const finalJob =
    mergeFleetJobTarget(
      spec.dataDir,
      spec.jobId,
      spec.nodeId,
      { status: targetStatus, activeVersion: switchResult.activeVersion, rolledBack: switchResult.rolledBack, detail: targetDetail },
      { nowIso: endIso, error: failure, stageUpdates },
    ) ?? job;
  return { ok: switchResult.ok, exitCode: switchResult.ok ? 0 : 1, job: finalJob };
}

export async function runUpdaterCli(argv: readonly string[], deps: UpdaterRunnerDeps = {}): Promise<number> {
  const { jobFile, cleanupPlist, cleanupLaunchdLabel } = parseUpdaterArgs(argv);
  try {
    return (await runUpdaterJobFile(jobFile, deps)).exitCode;
  } finally {
    if (cleanupPlist && /^local\.syn\.updater\./.test(path.basename(cleanupPlist))) {
      try { fs.rmSync(cleanupPlist, { force: true }); }
      catch (err) { console.warn("[syn-updater] 清理临时 plist 失败:", err); }
    }
    if (cleanupLaunchdLabel && /^local\.syn\.updater\.[a-zA-Z0-9._-]+$/.test(cleanupLaunchdLabel) && !/agy-entry-guard/i.test(cleanupLaunchdLabel)) {
      try {
        const uid = typeof process.getuid === "function" ? process.getuid() : 501;
        const child = spawn("launchctl", ["bootout", `gui/${uid}/${cleanupLaunchdLabel}`], { detached: true, stdio: "ignore" });
        child.unref();
      } catch (err) {
        console.warn("[syn-updater] 自卸载临时 LaunchAgent 失败:", err);
      }
    }
  }
}

const entryArgBase = typeof process.argv[1] === "string" ? path.basename(process.argv[1]) : "";
const isUpdaterEntry = /^updater(?:\.cjs|\.ts)?$/i.test(entryArgBase) || /^updaterRunner(?:\.cjs|\.ts)?$/i.test(entryArgBase);
const isDirectCli =
  (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module && !process.env.VITEST) ||
  (isUpdaterEntry && process.env.SYN_UPDATER_CLI !== "0");
if (isDirectCli) {
  void runUpdaterCli(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error("[syn-updater] 执行失败:", err); process.exitCode = 1; });
}
