import type { FleetUpgradeJob, FleetUpgradeStatusResponse } from "../../shared/contracts/upgradeFleet";
import * as api from "./workbenchStore";

// Keep the install receipt independent of navigation and of the restored view.
// A reconnect retries only the report, never the request to replace files.
export type DesktopClaim = { nodeId: string; jobId: string; receiptId: string };
const key = (nodeId: string, jobId: string) => "syn-ui:desktop-upgrade:" + JSON.stringify([nodeId, jobId]);

type DesktopReceiptEvent = "claim" | "updater_started" | "reconnect_verify" | "installed" | "failed";
type DesktopReceiptResult = { ok?: boolean; closed?: boolean; active?: boolean; updaterStarted?: boolean };

async function report(
  { nodeId, jobId, receiptId }: DesktopClaim,
  event: DesktopReceiptEvent,
  extra?: {
    updaterStarted?: boolean;
    updaterRunning?: boolean;
    hasInstallRecord?: boolean;
    clientVersion?: string;
    reason?: string;
  },
): Promise<DesktopReceiptResult> {
  const reply = await api.invokeCapability(nodeId, "fleet_upgrade_desktop_receipt", {
    jobId,
    receiptId,
    event,
    ...(extra ?? {}),
  });
  const result = (reply.result as DesktopReceiptResult | undefined) ?? {};
  if (!result.ok) throw Error("桌面换包确认失败，请核对进度");
  if (event === "installed" || event === "failed" || (event === "reconnect_verify" && result.closed)) {
    localStorage.removeItem(key(nodeId, jobId));
  }
  return result;
}

export async function reportWindowsUpdaterStarted(claim: DesktopClaim): Promise<boolean> {
  const storageKey = key(claim.nodeId, claim.jobId);
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : { receiptId: claim.receiptId };
    localStorage.setItem(storageKey, JSON.stringify({ ...parsed, updaterStarted: true }));
  } catch { /* Best-effort local persistence before reporting */ }
  try {
    await report(claim, "updater_started", { updaterStarted: true });
    return true;
  } catch (err) {
    console.warn("[upgrade] 上报桌面更新器启动失败，稍后核对", err);
    return false;
  }
}

export async function claimWindowsDesktop(
  claim: DesktopClaim,
  job: FleetUpgradeJob,
  open: () => boolean,
  opts?: { waitIdleTimeoutMs?: number },
) {
  // A running WSL kernel may be temporarily unable to accept writes.
  // Look up this job until the backends have restarted. Never repeat the switch.
  const claimWaitMs = 5 * 60_000;
  let backendDeadline = Date.now() + claimWaitMs;
  const hasWaitIdleCap =
    typeof opts?.waitIdleTimeoutMs === "number" &&
    Number.isFinite(opts.waitIdleTimeoutMs) &&
    opts.waitIdleTimeoutMs > 0;
  const totalDeadline = hasWaitIdleCap ? Date.now() + opts!.waitIdleTimeoutMs! + claimWaitMs : backendDeadline;
  while (job.targets.some(t => t.platform !== "win32" && t.status !== "succeeded")) {
    if (job.targets.some(t => t.status === "failed" || t.status === "rolled_back"))
      throw Error("后台升级未完成，已保留当前桌面");
    const waitingIdle = job.targets.some(t => t.platform !== "win32" && t.status === "queued_wait_idle");
    if (!open() || Date.now() >= totalDeadline || (!waitingIdle && Date.now() >= backendDeadline))
      throw Error("后台尚未确认恢复，已延后桌面换包");
    let lookup: FleetUpgradeStatusResponse;
    try {
      const response = await api.invokeCapability(claim.nodeId, "fleet_upgrade_status", { jobId: claim.jobId });
      lookup = response.result as FleetUpgradeStatusResponse;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    const next = lookup.activeJob;
    if (
      !next ||
      next.jobId !== claim.jobId ||
      (next.status !== "running" && next.status !== "queued_wait_idle") ||
      next.targetVersion !== job.targetVersion
    )
      throw Error("本次升级已结束或失效，已保留当前桌面");
    job = next;
    if (job.targets.some(t => t.platform !== "win32" && t.status === "queued_wait_idle")) {
      backendDeadline = Math.min(totalDeadline, Date.now() + claimWaitMs);
    }
    if (
      job.targets.some(
        t => t.platform !== "win32" && (t.status === "pending" || t.status === "running" || t.status === "queued_wait_idle"),
      )
    )
      await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!open()) throw Error("已离开升级页面，保留当前桌面");
  const storageKey = key(claim.nodeId, claim.jobId);
  // A missing durable receipt could leave the task running after a restart.
  localStorage.setItem(storageKey, JSON.stringify({ receiptId: claim.receiptId, claimedAt: Date.now() }));
  await report(claim, "claim");
}

export async function failWindowsDesktop(claim?: DesktopClaim) {
  if (!claim) return true;
  try {
    localStorage.setItem(key(claim.nodeId, claim.jobId), JSON.stringify({ receiptId: claim.receiptId, failed: true }));
  } catch (err) {
    console.warn("[upgrade] 缓存桌面换包失败标记异常，继续在线上报", err);
  }
  try { await report(claim, "failed"); return true; }
  catch (err) { console.warn("[upgrade] 桌面换包没有完成，稍后核对", err); return false; }
}

export async function confirmWindowsDesktop(nodeId: string, job: FleetUpgradeJob): Promise<boolean> {
  const storageKey = key(nodeId, job.jobId);
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { receiptId: string; failed?: boolean; updaterStarted?: boolean };
    const { receiptId, failed } = parsed;
    const win = job.targets.find(t => t.platform === "win32");
    if (!win || !["running", "pending"].includes(win.status)) {
      localStorage.removeItem(storageKey);
      return false;
    }
    const claim = { jobId: job.jobId, nodeId, receiptId };
    if (failed) {
      await report(claim, "failed");
      return true;
    }
    if (win.status !== "running" || !window.synDesktop?.desktopUpgradeStatus) return false;
    const statusSnapshot = await window.synDesktop.desktopUpgradeStatus();
    const { state, failedDeltaBackupId } = statusSnapshot;
    const updaterRunning = (statusSnapshot as { updaterRunning?: boolean }).updaterRunning;
    const backupId = "pre-delta-" + job.jobId;
    const index = state.history.findLastIndex(e => e.action === "apply" && e.backupId === backupId);
    if (failedDeltaBackupId !== backupId && index < 0) {
      const clientVersion = state.activeVersion ?? undefined;
      if (updaterRunning === true) {
        if (!parsed.updaterStarted) {
          await report(claim, "updater_started", { updaterStarted: true });
          localStorage.setItem(storageKey, JSON.stringify({ ...parsed, updaterStarted: true }));
        }
        await report(claim, "reconnect_verify", {
          updaterRunning: true,
          hasInstallRecord: false,
          ...(clientVersion ? { clientVersion } : {}),
        });
        return false;
      }
      if (updaterRunning === false && clientVersion && clientVersion !== job.targetVersion) {
        const verified = await report(claim, "reconnect_verify", {
          updaterRunning: false,
          hasInstallRecord: false,
          clientVersion,
        });
        return Boolean(verified.closed);
      }
      return false;
    }
    const entry = state.history[index];
    const installed = failedDeltaBackupId !== backupId && entry?.ok && entry.version === job.targetVersion &&
      !state.history.slice(index + 1).some(e => e.action === "rollback" || e.action === "apply") &&
      state.activeVersion === job.targetVersion && !!state.activeAsarSha256 && state.activeAsarSha256 === entry.asarSha256 &&
      (!entry.exeSha256 || entry.exeSha256 === state.activeExeSha256);
    await report(claim, installed ? "installed" : "failed");
    return true;
  } catch (err) {
    console.warn("[upgrade] 重连后将继续核对本次桌面换包", err);
    return false;
  }
}
