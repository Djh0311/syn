import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { FleetUpgradeJob, FleetUpgradeDesktopReceipt } from "../../shared/contracts/upgradeFleet";
import { httpError } from "../db";
import { mergeFleetJobTarget, readFleetJobStore, writeJsonAtomic } from "./fleetJobStore";

const CLAIM_WINDOW_MS = 5 * 60_000;
const DESKTOP_UPDATER_STALE_WINDOW_MS = 30 * 60_000;
const digest = (receiptId: string) => createHash("sha256").update(receiptId).digest("hex");

const DesktopReceiptMetaSchema = z.object({
  jobId: z.string().min(1),
  claimedAt: z.string().min(1),
  updaterStarted: z.boolean().default(false),
  updaterStartedAt: z.string().optional(),
});
export type DesktopReceiptMeta = z.infer<typeof DesktopReceiptMetaSchema>;

const DesktopReceiptMetaMapSchema = z.record(z.string(), DesktopReceiptMetaSchema);

export interface DesktopReceiptExtendedInput {
  jobId: string;
  receiptId: string;
  event: FleetUpgradeDesktopReceipt["event"] | "updater_started" | "reconnect_verify";
  updaterStarted?: boolean;
  updaterRunning?: boolean;
  hasInstallRecord?: boolean;
  clientVersion?: string;
  reason?: string;
}

function desktopReceiptMetaPath(dir: string): string {
  return path.join(path.resolve(dir), "upgrade", "desktop-receipt-meta.json");
}

function readMetaMap(dir: string): Record<string, DesktopReceiptMeta> {
  const file = desktopReceiptMetaPath(dir);
  if (!fs.existsSync(file)) return {};
  try {
    return DesktopReceiptMetaMapSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

export function readDesktopReceiptMeta(dir: string, jobId: string): DesktopReceiptMeta | undefined {
  return readMetaMap(dir)[jobId];
}

function writeDesktopReceiptMeta(dir: string, jobId: string, entry: DesktopReceiptMeta | null): void {
  const map = readMetaMap(dir);
  if (entry) map[jobId] = entry;
  else delete map[jobId];
  const entries = Object.entries(map).slice(-50);
  writeJsonAtomic(desktopReceiptMetaPath(dir), Object.fromEntries(entries));
}

export function clearDesktopReceiptMeta(dir: string, jobId: string): void {
  if (!fs.existsSync(desktopReceiptMetaPath(dir))) return;
  writeDesktopReceiptMeta(dir, jobId, null);
}

export function expectDesktopReceipt(job: FleetUpgradeJob, receiptId: string) {
  job.desktopReceiptHash = digest(receiptId);
  if (job.targets.some(t => t.platform === "win32")) return;
  // A local WSL upgrade can include the Windows delta without a Windows
  // kernel. The desktop is still part of the requested operation.
  job.targets.push({
    nodeId: "desktop-" + job.jobId, label: "Windows 桌面", platform: "win32", strategy: "win-delta-handoff",
    status: "pending", previousVersion: job.previousVersion ?? null, activeVersion: null, rolledBack: false, detail: "等待 Windows 桌面接手",
  });
}

// Invalidate an unclaimed offer under the same lock as claim. A desktop
// that has already taken ownership must report a result, however long it takes.
export function expireUnclaimedDesktop(dir: string, job: FleetUpgradeJob, now: Date) {
  if (!job.desktopReceiptHash) return job;
  const win = job.targets.find(t => t.platform === "win32" && t.status === "pending");
  if (!win) return job;
  const backendTargets = job.targets.filter(t => t.platform !== "win32");
  if (backendTargets.some(t => t.status === "pending" || t.status === "running" || t.status === "queued_wait_idle")) {
    return job;
  }
  const windowStartRaw = job.desktopClaimReadyAt ?? (backendTargets.length > 0 ? job.updatedAt : job.startedAt);
  if (now.getTime() - Date.parse(windowStartRaw) < CLAIM_WINDOW_MS) return job;
  const detail = "Windows 桌面未接手，本次换包请求已失效，未自动重试";
  clearDesktopReceiptMeta(dir, job.jobId);
  return mergeFleetJobTarget(dir, job.jobId, win.nodeId, { status: "failed", detail }, {
    expectedStatus: "pending", error: detail, nowIso: now.toISOString(),
    stageUpdates: [{ stage: "desktop", status: "failed", detail }],
  }) ?? job;
}

export function reconcileClaimedDesktop(
  dir: string,
  job: FleetUpgradeJob,
  live: { online: boolean; version?: string | null } | undefined,
  now: Date,
  probe?: { updaterRunning: boolean; hasInstallRecord: boolean; clientVersion?: string | null },
): { status: "failed"; detail: string } | null {
  if (!job.desktopReceiptHash) return null;
  const win = job.targets.find(t => t.platform === "win32" && t.status === "running");
  if (!win) return null;
  const isVirtualDesktop = win.nodeId === "desktop-" + job.jobId;
  if (!isVirtualDesktop && !live?.online) return null;
  if (isVirtualDesktop && live && !live.online) return null;
  const observedVersion = probe?.clientVersion ?? live?.version ?? null;
  if (probe) {
    if (probe.updaterRunning) return null;
    if (!probe.hasInstallRecord && observedVersion && observedVersion !== job.targetVersion) {
      return {
        status: "failed",
        detail: "Windows 重连核验：更新器未运行、无安装完成记录且客户端仍为旧版本，已结案解锁",
      };
    }
    return null;
  }
  if (!observedVersion || observedVersion === job.targetVersion) return null;
  const meta = readDesktopReceiptMeta(dir, job.jobId);
  // Require explicit receipt metadata proving the updater never started before using the grace-window unlock.
  if (!meta || meta.updaterStarted) return null;
  const claimedMs = Date.parse(meta.claimedAt);
  if (Number.isFinite(claimedMs) && now.getTime() - claimedMs >= DESKTOP_UPDATER_STALE_WINDOW_MS) {
    return {
      status: "failed",
      detail: "Windows 桌面接手后更新器从未启动、无安装完成记录且客户端仍为旧版本，已结案解锁",
    };
  }
  return null;
}

export function recordDesktopReceipt(dir: string, input: DesktopReceiptExtendedInput, now: Date) {
  const active = readFleetJobStore(dir, true).activeJob;
  if (!active || active.jobId !== input.jobId || active.desktopReceiptHash !== digest(input.receiptId))
    throw httpError(409, "桌面接手请求已失效或任务不匹配");
  const job = expireUnclaimedDesktop(dir, active, now);
  const win = job.targets.find(t => t.platform === "win32");
  const nowIso = now.toISOString();

  if (input.event === "updater_started") {
    if (job.status !== "running" || !win || win.status !== "running")
      throw httpError(409, "桌面接手请求已失效或已处理");
    const existing = readDesktopReceiptMeta(dir, job.jobId);
    writeDesktopReceiptMeta(dir, job.jobId, {
      jobId: job.jobId,
      claimedAt: existing?.claimedAt ?? job.updatedAt ?? nowIso,
      updaterStarted: true,
      updaterStartedAt: nowIso,
    });
    const detail = "Windows 桌面更新器已启动，等待安装完成核验";
    mergeFleetJobTarget(dir, job.jobId, win.nodeId, { detail }, {
      nowIso, expectedStatus: "running", stageUpdates: [{ stage: "desktop", status: "running", detail }],
    });
    return { ok: true, updaterStarted: true };
  }

  if (input.event === "reconnect_verify") {
    if (job.status !== "running" || !win || win.status !== "running")
      throw httpError(409, "桌面接手请求已失效或已处理");
    if (input.updaterRunning === true) {
      return { ok: true, active: true };
    }
    if (
      input.updaterRunning === false &&
      input.hasInstallRecord === false &&
      Boolean(input.clientVersion?.trim() && input.clientVersion.trim() !== job.targetVersion)
    ) {
      const detail = input.reason?.trim() || "Windows 更新器未运行、无安装完成记录且客户端仍为旧版本，已结案解锁";
      const merged = mergeFleetJobTarget(dir, job.jobId, win.nodeId, { status: "failed", detail }, {
        nowIso, expectedStatus: "running", error: detail,
        stageUpdates: [{ stage: "desktop", status: "failed", detail }],
      });
      if (!merged) throw httpError(409, "桌面接手请求已失效或已处理");
      clearDesktopReceiptMeta(dir, job.jobId);
      return { ok: true, closed: true };
    }
    return { ok: true, active: true };
  }

  const claim = input.event === "claim";
  const success = input.event === "installed";
  const jobAllowsEvent =
    job.status === "running" || (input.event === "failed" && job.status === "queued_wait_idle");
  if (!jobAllowsEvent || !win || (win.status !== "pending" && win.status !== "running") ||
      (claim && win.status !== "pending") || (success && win.status !== "running"))
    throw httpError(409, "桌面接手请求已失效或已处理");
  if (claim && job.targets.some(t => t.platform !== "win32" && t.status !== "succeeded"))
    throw httpError(409, "后台升级尚未完成，请保留当前桌面");
  const status = claim ? "running" : success ? "succeeded" : "failed";
  const detail = claim
    ? (input.updaterStarted ? "Windows 桌面已接手并启动更新器，等待重开核验" : "Windows 桌面已接手，等待重开核验")
    : success
      ? "Windows 桌面已核对本次安装记录"
      : input.reason?.trim() || "Windows 桌面未完成本次换包，请核对安装状态";
  const merged = mergeFleetJobTarget(dir, job.jobId, win.nodeId, {
    status, detail, ...(success && { activeVersion: job.targetVersion }),
  }, {
    nowIso, expectedStatus: win.status, ...(status === "failed" && { error: detail }),
    stageUpdates: [{ stage: "desktop", status, detail }],
  });
  if (!merged) throw httpError(409, "桌面接手请求已失效或已处理");
  if (claim) {
    writeDesktopReceiptMeta(dir, job.jobId, {
      jobId: job.jobId,
      claimedAt: nowIso,
      updaterStarted: Boolean(input.updaterStarted),
      ...(input.updaterStarted ? { updaterStartedAt: nowIso } : {}),
    });
  } else {
    clearDesktopReceiptMeta(dir, job.jobId);
  }
  return { ok: true };
}
