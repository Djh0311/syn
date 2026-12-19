import { createHash } from "node:crypto";
import type { FleetUpgradeJob, FleetUpgradeDesktopReceipt } from "../../shared/contracts/upgradeFleet";
import { httpError } from "../db";
import { mergeFleetJobTarget, readFleetJobStore } from "./fleetJobStore";

const CLAIM_WINDOW_MS = 5 * 60_000;
const digest = (receiptId: string) => createHash("sha256").update(receiptId).digest("hex");

export function expectDesktopReceipt(job: FleetUpgradeJob, receiptId: string) {
  job.desktopReceiptHash = digest(receiptId);
  if (job.targets.some(t => t.platform === "win32")) return;
  // A local WSL upgrade can include the Windows delta without a Windows
  // kernel. The desktop is still part of the requested operation.
  job.targets.push({
    nodeId: "desktop-" + job.jobId, label: "Windows 桌面", platform: "win32", strategy: "win-delta-handoff",
    status: "pending", previousVersion: null, activeVersion: null, rolledBack: false, detail: "等待 Windows 桌面接手",
  });
}

// Invalidate an unclaimed offer under the same lock as claim. A desktop
// that has already taken ownership must report a result, however long it takes.
export function expireUnclaimedDesktop(dir: string, job: FleetUpgradeJob, now: Date) {
  if (!job.desktopReceiptHash || now.getTime() - Date.parse(job.startedAt) < CLAIM_WINDOW_MS) return job;
  const win = job.targets.find(t => t.platform === "win32" && t.status === "pending");
  if (!win) return job;
  const detail = "Windows 桌面未接手，本次换包请求已失效，未自动重试";
  return mergeFleetJobTarget(dir, job.jobId, win.nodeId, { status: "failed", detail }, {
    expectedStatus: "pending", error: detail, nowIso: now.toISOString(),
    stageUpdates: [{ stage: "desktop", status: "failed", detail }],
  }) ?? job;
}

export function recordDesktopReceipt(dir: string, input: FleetUpgradeDesktopReceipt, now: Date) {
  const active = readFleetJobStore(dir, true).activeJob;
  if (!active || active.jobId !== input.jobId || active.desktopReceiptHash !== digest(input.receiptId))
    throw httpError(409, "桌面接手请求已失效或任务不匹配");
  const job = expireUnclaimedDesktop(dir, active, now);
  const win = job.targets.find(t => t.platform === "win32");
  const claim = input.event === "claim";
  const success = input.event === "installed";
  if (job.status !== "running" || !win || (win.status !== "pending" && win.status !== "running") ||
      (claim && win.status !== "pending") || (success && win.status !== "running"))
    throw httpError(409, "桌面接手请求已失效或已处理");
  if (claim && job.targets.some(t => t.platform !== "win32" && t.status !== "succeeded"))
    throw httpError(409, "后台升级尚未完成，请保留当前桌面");
  const status = claim ? "running" : success ? "succeeded" : "failed";
  const detail = claim ? "Windows 桌面已接手，等待重开核验" : success
    ? "Windows 桌面已核对本次安装记录" : "Windows 桌面未完成本次换包，请核对安装状态";
  const merged = mergeFleetJobTarget(dir, job.jobId, win.nodeId, {
    status, detail, ...(success && { activeVersion: job.targetVersion }),
  }, {
    nowIso: now.toISOString(), expectedStatus: win.status, ...(status === "failed" && { error: detail }),
    stageUpdates: [{ stage: "desktop", status, detail }],
  });
  if (!merged) throw httpError(409, "桌面接手请求已失效或已处理");
  return { ok: true };
}
