import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { FleetUpgradeJob, FleetUpgradeTargetPlatform } from "../../shared/contracts/upgradeFleet";
import { withBoundedFileLock } from "../../infra/gateway/moduleStorage";
import { httpError } from "../db";

export function activeUpgrade(status?: string) {
  return status === "pending" || status === "running" || status === "queued_wait_idle";
}

function activeStatus(targets: FleetUpgradeJob["targets"]) {
  // The Windows receipt protocol requires a running parent until desktop acknowledgement.
  return targets.some(t => t.status === "queued_wait_idle") &&
    !targets.some(t => t.platform === "win32" && activeUpgrade(t.status)) ? "queued_wait_idle" : "running";
}

export const FLEET_JOB_MAX_HISTORY = 500;
export const FLEET_JOB_MAX_BYTES = 512 * 1024;

export const FleetJobStoreSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string(),
  activeJob: FleetUpgradeJob.nullable(),
  updaterJobId: z.string().optional(),
  updaterPid: z.number().int().positive().optional(),
  history: z.array(FleetUpgradeJob),
});
export type FleetJobStoreFile = z.infer<typeof FleetJobStoreSchema>;

export const UpdaterJobSpec = z.object({
  jobId: z.string().min(1),
  nodeId: z.string().min(1),
  platform: FleetUpgradeTargetPlatform,
  dataDir: z.string().min(1),
  targetVersion: z.string().min(1),
  previousVersion: z.string().nullable().optional(),
  healthUrl: z.string().min(1).optional(),
  switchGuardSocket: z.string().regex(/^\/tmp\/syn-upgrade-[a-zA-Z0-9]+\/switch$/).optional(),
  nodeBin: z.string().optional(),
  candidateDir: z.string().optional(),
  updateServiceFiles: z.boolean().optional(),
  services: z.array(z.string()).optional(),
  sourceAppPath: z.string().optional(),
  targetAppPath: z.string().optional(),
  launchAgentsDir: z.string().optional(),
  launchAgentLabels: z.array(z.string()).optional(),
  waitIdleTimeoutMs: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
  pollIntervalMs: z.number().int().positive().optional(),
});
export type UpdaterJobSpec = z.infer<typeof UpdaterJobSpec>;

export function fleetJobStorePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "upgrade", "fleet-job.json");
}

function fleetJobLockPath(dataDir: string): string {
  return `${fleetJobStorePath(dataDir)}.lock`;
}

export function emptyFleetJobStore(nowIso = new Date(0).toISOString()): FleetJobStoreFile {
  return { schemaVersion: 1, updatedAt: nowIso, activeJob: null, history: [] };
}

export function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) + "\n";
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readFleetJobStore(dataDir: string, strict = false): FleetJobStoreFile {
  const file = fleetJobStorePath(dataDir);
  if (!fs.existsSync(file)) return emptyFleetJobStore();
  try {
    return FleetJobStoreSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (err) {
    if (strict) throw httpError(409, "升级记录暂时无法读取，请保留原任务并稍后核对");
    console.warn(`[fleet-upgrade] 读取 ${file} 失败，回退为空状态:`, err);
    return emptyFleetJobStore();
  }
}

function compactJobText(job: FleetUpgradeJob): FleetUpgradeJob {
  return {
    ...job,
    error: job.error?.slice(0, 500),
    targets: job.targets.map((t) => ({ ...t, detail: t.detail?.slice(0, 300), doctorSummary: t.doctorSummary?.slice(0, 300) })),
    stages: job.stages.map((s) => ({ ...s, detail: s.detail?.slice(0, 200) })),
  };
}

export function boundFleetJobStore(store: FleetJobStoreFile): FleetJobStoreFile {
  const bounded: FleetJobStoreFile = {
    schemaVersion: 1,
    updatedAt: store.updatedAt,
    activeJob: store.activeJob,
    ...(store.updaterJobId && store.activeJob?.jobId === store.updaterJobId && activeUpgrade(store.activeJob.status) && {
      updaterJobId: store.updaterJobId, ...(store.updaterPid && { updaterPid: store.updaterPid }),
    }),
    history: store.history.slice(-FLEET_JOB_MAX_HISTORY),
  };
  let serialized = JSON.stringify(bounded);
  while (Buffer.byteLength(serialized, "utf8") > FLEET_JOB_MAX_BYTES && bounded.history.length > 0) {
    bounded.history.shift();
    serialized = JSON.stringify(bounded);
  }
  if (Buffer.byteLength(serialized, "utf8") > FLEET_JOB_MAX_BYTES && bounded.activeJob) {
    bounded.activeJob = compactJobText(bounded.activeJob);
  }
  return bounded;
}

export function writeFleetJobStore(dataDir: string, store: FleetJobStoreFile): FleetJobStoreFile {
  const bounded = boundFleetJobStore(store);
  writeJsonAtomic(fleetJobStorePath(dataDir), bounded);
  return bounded;
}

function upsertFleetJobUnlocked(
  dataDir: string,
  job: FleetUpgradeJob,
  opts?: { moveToHistory?: boolean },
): FleetJobStoreFile {
  const store = readFleetJobStore(dataDir, true);
  const nextHistory = store.history.filter((h) => h.jobId !== job.jobId);
  if (opts?.moveToHistory || job.status === "succeeded" || job.status === "rolled_back" || job.status === "failed") {
    nextHistory.push(job);
  }
  return writeFleetJobStore(dataDir, { ...store, updatedAt: job.updatedAt, activeJob: job, history: nextHistory });
}

export function upsertFleetJob(
  dataDir: string,
  job: FleetUpgradeJob,
  opts?: { moveToHistory?: boolean },
): FleetJobStoreFile {
  return withBoundedFileLock(fleetJobLockPath(dataDir), () => upsertFleetJobUnlocked(dataDir, job, opts));
}

// Only one detached updater runs on a kernel, even when the job also
// contains other desktops and peers. Claim it under the same lock as progress.
export function claimFleetUpdater(spec: UpdaterJobSpec, standalone: () => FleetUpgradeJob): FleetUpgradeJob {
  return withBoundedFileLock(fleetJobLockPath(spec.dataDir), () => {
    const store = readFleetJobStore(spec.dataDir, true);
    const active = store.activeJob;
    let job = active?.jobId === spec.jobId ? active : store.history.find(h => h.jobId === spec.jobId);
    if (!job) {
      if (spec.switchGuardSocket || activeUpgrade(active?.status)) throw Error("本次升级已失效或其他升级正在执行");
      job = standalone();
    }
    const local = job.targets.find(t => t.nodeId === spec.nodeId && t.platform === spec.platform);
    if (!local || job.targetVersion !== spec.targetVersion) throw Error("更新器与升级任务不匹配");
    if (!activeUpgrade(local.status)) return job;
    if (!activeUpgrade(job.status) || (job !== active && store.history.includes(job))) throw Error("本次升级已失效");
    if (store.updaterJobId === job.jobId) throw Error("本次升级正在执行，请勿重复启动");
    writeFleetJobStore(spec.dataDir, { ...store, activeJob: job, updaterJobId: job.jobId, updaterPid: process.pid, updatedAt: job.updatedAt });
    return job;
  });
}

export function mergeFleetJobTarget(
  dataDir: string,
  jobId: string,
  nodeId: string,
  patch: Partial<FleetUpgradeJob["targets"][number]>,
  opts?: {
    nowIso?: string;
    currentStage?: FleetUpgradeJob["currentStage"];
    abortBeforeDispatch?: boolean;
    expectedStatus?: "pending" | "running";
    error?: string;
    stageUpdates?: Array<{
      stage: FleetUpgradeJob["currentStage"];
      status: FleetUpgradeJob["status"];
      detail?: string;
    }>;
  },
): FleetUpgradeJob | null {
  return withBoundedFileLock(fleetJobLockPath(dataDir), () => {
    const store = readFleetJobStore(dataDir, true);
    const existing = store.activeJob;
    if (existing?.jobId !== jobId && opts?.expectedStatus) return null;
    if (existing?.jobId !== jobId) return store.history.find(h => h.jobId === jobId) ?? null;
    const target = existing.targets.find(t => t.nodeId === nodeId);
    if (opts?.expectedStatus && target?.status !== opts.expectedStatus) return null;
    if (!target || (!activeUpgrade(target.status))) return existing;

    const at = opts?.nowIso ?? new Date().toISOString();
    const targets = existing.targets.map((t) => {
      if (t.nodeId === nodeId) return { ...t, ...patch };
      if (opts?.abortBeforeDispatch && (activeUpgrade(t.status))) {
        return { ...t, status: "failed" as const, detail: "本机未能启动更新，未下发" };
      }
      return t;
    });
    const hasActive = targets.some((t) => activeUpgrade(t.status));
    const anyFailed = targets.some((t) => t.status === "failed");
    const anyRolledBack = targets.some((t) => t.rolledBack || t.status === "rolled_back");
    const finalStatus: FleetUpgradeJob["status"] = hasActive
      ? activeStatus(targets)
      : anyFailed
        ? "failed"
        : anyRolledBack
          ? "rolled_back"
          : "succeeded";

    const mergedError = opts?.error ?? existing.error;
    const hasPendingWin = targets.some((t) => t.platform === "win32" && t.status === "pending");
    const backendTargets = targets.filter((t) => t.platform !== "win32");
    const allBackendSucceeded = backendTargets.length > 0 && backendTargets.every((t) => t.status === "succeeded");
    const desktopClaimReadyAt =
      existing.desktopClaimReadyAt ?? (allBackendSucceeded && hasPendingWin ? at : undefined);
    const stageMap = new Map((opts?.stageUpdates ?? []).map((u) => [u.stage, u]));
    const nextStages = existing.stages.map((s) => {
      const upd = stageMap.get(s.stage);
      if (upd) {
        return {
          ...s,
          status: upd.status,
          startedAt: s.startedAt ?? at,
          ...(upd.status === "succeeded" || upd.status === "failed" || upd.status === "rolled_back" ? { completedAt: at } : {}),
          ...(upd.detail !== undefined ? { detail: upd.detail } : {}),
        };
      }
      if (!hasActive && s.stage === "verify") {
        return {
          ...s,
          status: finalStatus,
          startedAt: s.startedAt ?? at,
          completedAt: at,
          detail: finalStatus === "succeeded" ? `全部 ${targets.length} 个节点核验通过` : mergedError ?? s.detail,
        };
      }
      return s;
    });

    const merged: FleetUpgradeJob = {
      ...existing,
      targets,
      stages: nextStages,
      status: finalStatus,
      currentStage: hasActive ? opts?.currentStage ?? existing.currentStage : "verify",
      updatedAt: at,
      ...(desktopClaimReadyAt ? { desktopClaimReadyAt } : {}),
      ...(hasActive ? {} : { completedAt: existing.completedAt ?? at }),
      ...(mergedError ? { error: mergedError } : {}),
    };
    upsertFleetJobUnlocked(dataDir, merged, { moveToHistory: !hasActive });
    return merged;
  });
}

export type VerifiedTarget = Pick<FleetUpgradeJob["targets"][number], "activeVersion" | "detail" | "status" | "rolledBack">;

export function reconcileFleetJobStatus(
  dataDir: string,
  jobId: string,
  reconciliation: {
    nowIso: string;
    verifiedTargets: ReadonlyMap<string, VerifiedTarget>;
    unclaimedLocalId?: string;
    doctorReport?: { ok: boolean; summary: string };
  },
): FleetUpgradeJob | null {
  return withBoundedFileLock(fleetJobLockPath(dataDir), () => {
    const store = readFleetJobStore(dataDir, true);
    const existing =
      store.activeJob?.jobId === jobId
        ? store.activeJob
        : store.history.find((h) => h.jobId === jobId);
    if (!existing) return null;
    if (!activeUpgrade(existing.status)) return existing;

    let changed = false;
    let updatedTargets = existing.targets.map((t) => {
      if (!activeUpgrade(t.status)) return t;
      if (reconciliation.unclaimedLocalId === t.nodeId && store.updaterJobId === jobId) return t;
      const verified = reconciliation.verifiedTargets.get(t.nodeId);
      if (!verified) return t;
      changed = true;
      return { ...t, ...verified };
    });

    const hasActive = updatedTargets.some((t) => activeUpgrade(t.status));
    const anyFailed = updatedTargets.some((t) => t.status === "failed");
    const anyRolledBack = updatedTargets.some((t) => t.rolledBack || t.status === "rolled_back");
    const allSucceeded = !hasActive && !anyFailed && !anyRolledBack && updatedTargets.every((t) => t.status === "succeeded");

    if (allSucceeded && reconciliation.doctorReport) {
      const report = reconciliation.doctorReport;
      updatedTargets = updatedTargets.map((t) => {
        if (t.doctorSummary) return t;
        changed = true;
        return { ...t, doctorHealthy: report.ok, doctorSummary: report.summary };
      });
    }

    const hasPendingWin = updatedTargets.some((t) => t.platform === "win32" && t.status === "pending");
    const backendTargets = updatedTargets.filter((t) => t.platform !== "win32");
    const allBackendSucceeded = backendTargets.length > 0 && backendTargets.every((t) => t.status === "succeeded");
    const desktopClaimReadyAt =
      existing.desktopClaimReadyAt ?? (allBackendSucceeded && hasPendingWin ? reconciliation.nowIso : undefined);
    if (!existing.desktopClaimReadyAt && desktopClaimReadyAt) changed = true;

    if (!changed && hasActive) return existing;
    const finalStatus: FleetUpgradeJob["status"] = hasActive
      ? activeStatus(updatedTargets)
      : anyFailed
        ? "failed"
        : anyRolledBack
          ? "rolled_back"
          : "succeeded";
    const error = existing.error ?? updatedTargets.find(t => t.status === "failed" || t.status === "rolled_back")?.detail;
    const nextStages = existing.stages.map((s) => {
      const targets = updatedTargets.filter(t => (s.stage === "desktop" ? t.platform === "win32" : t.platform !== "win32"));
      if ((s.stage === "desktop" || s.stage === "backend") && !hasActive && targets.length) {
        const failed = targets.find(t => t.status === "failed") ?? targets.find(t => t.status === "rolled_back");
        if (failed) return { ...s, status: failed.status, detail: failed.detail, completedAt: reconciliation.nowIso };
        if (activeUpgrade(s.status)) {
          return { ...s, status: "succeeded" as const, completedAt: reconciliation.nowIso, detail: "已核对升级结果" };
        }
      }
      if (allSucceeded && s.stage === "desktop") {
        return {
          ...s,
          status: "succeeded" as const,
          startedAt: s.startedAt ?? reconciliation.nowIso,
          completedAt: reconciliation.nowIso,
          detail: "双端版本已在线核验",
        };
      }
      if (!hasActive && s.stage === "verify") {
        return {
          ...s,
          status: finalStatus,
          startedAt: s.startedAt ?? reconciliation.nowIso,
          completedAt: reconciliation.nowIso,
          detail: finalStatus === "succeeded" ? `全部 ${updatedTargets.length} 个节点核验通过` : error ?? s.detail,
        };
      }
      return s;
    });

    const nextJob: FleetUpgradeJob = {
      ...existing,
      targets: updatedTargets,
      ...(error && { error }),
      stages: nextStages,
      updatedAt: reconciliation.nowIso,
      ...(desktopClaimReadyAt ? { desktopClaimReadyAt } : {}),
      status: finalStatus,
      currentStage: hasActive ? existing.currentStage : "verify",
      ...(hasActive ? {} : { completedAt: existing.completedAt ?? reconciliation.nowIso }),
    };
    upsertFleetJobUnlocked(dataDir, nextJob, { moveToHistory: !hasActive });
    return nextJob;
  });
}

const VERSION_NAME_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function compareSemverLoose(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/i, "").split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], pre: pre ?? "" };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, "en", { numeric: true });
}

export function stagedPackageRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), "upgrade", "staged");
}

export function discoverHighestStagedVersion(dataDir: string, currentVersion: string): string {
  const candidates = new Set<string>();
  const dir = stagedPackageRoot(dataDir);
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && VERSION_NAME_RE.test(entry.name)) candidates.add(entry.name);
    }
  }
  const newer = [...candidates].filter((v) => compareSemverLoose(v, currentVersion) > 0).sort(compareSemverLoose);
  return newer.at(-1) ?? currentVersion;
}

export function resolveDefaultPackagePaths(dataDir: string, targetVersion: string, input: {
  winDeltaPackageDir?: string;
  macAppSourcePath?: string;
  wslCandidateDir?: string;
}) {
  const root = path.resolve(dataDir);
  const dir = path.join(stagedPackageRoot(root), targetVersion);
  const versionDir = path.join(root, "versions", targetVersion);
  const wslBundle = path.join(dir, "wsl-bundle");
  const wslCandidateDir = input.wslCandidateDir ?? (fs.existsSync(wslBundle) ? wslBundle : undefined);
  const stagedMacApps = [path.join(dir, "syn-v2.app"), path.join(dir, "Syn v2.app")];
  const macAppSourcePath = input.macAppSourcePath ?? stagedMacApps.find(candidate => fs.existsSync(candidate));
  const winDelta = path.join(dir, "win-delta");
  const winDeltaPackageDir = input.winDeltaPackageDir ??
    (fs.existsSync(path.join(winDelta, "delta-manifest.json")) ? winDelta : undefined);
  return { wslCandidateDir, macAppSourcePath, winDeltaPackageDir, hasVersionDir: fs.existsSync(versionDir) };
}

export function resolveAndStageUpdaterScript(opts: {
  dataDir: string;
  jobId: string;
  targetVersion: string;
  wslCandidateDir?: string;
  macAppSourcePath?: string;
  customResolver?: () => string;
}): string {
  if (opts.customResolver) {
    const custom = opts.customResolver();
    if (!fs.existsSync(custom)) return custom;
    const dest = path.join(path.resolve(opts.dataDir), "upgrade", "jobs", `updater-${opts.jobId}.cjs`);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(custom, dest);
    fs.chmodSync(dest, 0o700);
    return dest;
  }
  const candidates = [
    opts.wslCandidateDir ? path.join(opts.wslCandidateDir, "updater.cjs") : null,
    path.join(path.resolve(opts.dataDir), "versions", opts.targetVersion, "updater.cjs"),
    opts.macAppSourcePath ? path.join(opts.macAppSourcePath, "Contents", "Resources", "app.asar.unpacked", "dist", "main", "updater.cjs") : null,
    typeof __dirname === "string" ? path.join(__dirname, "updater.cjs") : null,
    path.resolve("dist/main/updater.cjs"),
  ].filter((p): p is string => Boolean(p));

  const found = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!found) throw httpError(500, `未找到独立更新器 updater.cjs（已检索: ${candidates.join(", ")}）`);
  const destDir = path.join(path.resolve(opts.dataDir), "upgrade", "jobs");
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const dest = path.join(destDir, `updater-${opts.jobId}.cjs`);
  const tmp = path.join(destDir, `.updater-${opts.jobId}.tmp.${randomUUID()}`);
  try {
    fs.copyFileSync(found, tmp);
    fs.chmodSync(tmp, 0o700);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return dest;
}
