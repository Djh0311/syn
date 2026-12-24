import { toast } from "sonner";
import { confirmWindowsDesktop } from "./desktopUpgradeReceipt";
import type {
  FleetDesktopHandoff,
  FleetUpgradeExecuteRequest,
  FleetUpgradeExecuteResult,
  FleetUpgradeJob,
  FleetUpgradePlan,
  FleetUpgradePlanRequest,
  FleetUpgradeStage,
  FleetUpgradeStageRecord,
  FleetUpgradeStatus,
  FleetUpgradeStatusResponse,
  FleetUpgradeStrategy,
  FleetUpgradeTargetPlan,
  FleetUpgradeTargetPlatform,
  FleetUpgradeTargetStatus,
} from "../../shared/contracts/upgradeFleet";
import * as api from "./workbenchStore";

export type {
  FleetDesktopHandoff,
  FleetUpgradeExecuteRequest,
  FleetUpgradeExecuteResult,
  FleetUpgradeJob,
  FleetUpgradePlan,
  FleetUpgradePlanRequest,
  FleetUpgradeStage,
  FleetUpgradeStageRecord,
  FleetUpgradeStatus,
  FleetUpgradeStatusResponse,
  FleetUpgradeStrategy,
  FleetUpgradeTargetPlan,
  FleetUpgradeTargetPlatform,
  FleetUpgradeTargetStatus,
};
export type FleetUpgradePlanFeedRequest = FleetUpgradePlanRequest & {
  fromReleaseFeed?: boolean;
  stageFromFeed?: boolean;
  releaseFeedLocalDir?: string;
  releaseFeedHost?: string;
  releaseFeedFallbackHost?: string;
  releaseFeedRemoteDir?: string;
};
export interface FleetPlanReleaseFeedInfo {
  source: "local-mirror" | "ssh-direct" | "ssh-tailscale";
  resolvedHost: string;
  latestVersion: string;
  hasUpdate: boolean;
  publishedAt: string;
  notes?: string;
  stagedDir?: string;
  missing?: string[];
  artifacts?: Record<string, { relPath: string; sizeBytes: number; sha256: string; status: "cached" | "downloaded"; skippedDownload: boolean }>;
}
export type FleetUpgradePlanWithFeed = FleetUpgradePlan & {
  releaseFeed?: FleetPlanReleaseFeedInfo;
};
export interface FleetReleaseFeedCheckRequest {
  stage?: boolean;
  extractArchives?: boolean;
  platforms?: FleetUpgradeTargetPlatform[];
  releaseFeedLocalDir?: string;
  releaseFeedHost?: string;
  releaseFeedFallbackHost?: string;
  releaseFeedRemoteDir?: string;
}
export interface FleetReleaseFeedCheckResult {
  ok: true;
  source: "local-mirror" | "ssh-direct" | "ssh-tailscale";
  resolvedHost: string;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  manifest: {
    version: string;
    publishedAt: string;
    notes?: string;
    artifacts: Record<string, { relPath: string; sizeBytes: number; sha256: string } | undefined>;
  };
  staged?: {
    stagedDir: string;
    missing: string[];
    warnings: string[];
    artifacts: Record<string, unknown>;
  };
}
export type FleetUpgradeStageState = Omit<FleetUpgradeStageRecord, "label" | "status"> & {
  label?: string;
  status: FleetUpgradeStatus | "skipped";
};
export type FleetUpgradeTargetResult = FleetUpgradeTargetStatus;
export type FleetUpgradeDesktopHandoff = FleetDesktopHandoff;
export type WinUpdaterPrecheckRequest = { packageDir: string; installDir?: string; targetVersion?: string };
export type WinUpdaterPrecheckResult = {
  ok: boolean; mode: "win-delta" | "win-full"; targetVersion: string; expectedElectronVersion: string;
  currentElectronVersion: string; fileCount: number; installDir: string; errors: string[]; warnings: string[];
};
export type WinUpdaterHandoffRequest = { fleetJobId?: string; packageDir: string; installDir?: string; targetVersion?: string; relaunchAfter?: boolean };
export type WinUpdaterHandoffResult = { ok: boolean; scriptPath?: string; backupId?: string; installDir?: string; willQuit?: boolean; error?: string };
export interface UpgradeResumePayload {
  statusNotified?: boolean;
  jobId: string; nodeId: string; targetVersion: string; selectedNodeId?: string; selectedThreadId?: string; page?: string;
}
export interface UpgradeResumeRecord extends UpgradeResumePayload { savedAt: number }

export const UPGRADE_RESUME_STORAGE_KEY = "syn-ui:upgrade-resume";
export const UPGRADE_RESUME_TTL_MS = 48 * 60 * 60_000;

function safeLocalStorage(): Storage | undefined {
  try { return globalThis.localStorage ?? undefined; } catch { return undefined; }
}
function safeSessionStorage(): Storage | undefined {
  try { return globalThis.sessionStorage ?? undefined; } catch { return undefined; }
}

export async function checkFleetReleaseFeed(
  nodeId: string,
  input: FleetReleaseFeedCheckRequest = {},
): Promise<FleetReleaseFeedCheckResult> {
  return (await api.invokeCapability(nodeId, "fleet_upgrade_check_feed", input as unknown as Record<string, unknown>)).result as FleetReleaseFeedCheckResult;
}
export async function loadFleetUpgradePlan(nodeId: string, input: FleetUpgradePlanFeedRequest = {}): Promise<FleetUpgradePlanWithFeed> {
  return (await api.invokeCapability(nodeId, "fleet_upgrade_plan", input as unknown as Record<string, unknown>)).result as FleetUpgradePlanWithFeed;
}
export async function loadFleetUpgradeStatus(nodeId: string, jobId?: string): Promise<FleetUpgradeStatusResponse> {
  const query = async () => (await api.invokeCapability(nodeId, "fleet_upgrade_status", jobId ? { jobId } : {})).result as FleetUpgradeStatusResponse;
  const status = await query();
  const job = status.activeJob;
  if (job && (!jobId || job.jobId === jobId) && job.targets?.some(t => t.platform === "win32") && await confirmWindowsDesktop(nodeId, job))
    return query();
  return status;
}
function isGavel428Error(err: unknown): err is { status?: number; code?: string; ticket?: { id?: string } } {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { status?: number; code?: string; ticket?: { id?: string } };
  return (candidate.status === 428 || candidate.code === "GAVEL_REQUIRED") && Boolean(candidate.ticket?.id);
}
export async function executeFleetUpgrade(
  nodeId: string,
  input: FleetUpgradeExecuteRequest,
  options?: { idempotencyKey?: string; gavelTicketId?: string; seamlessGavel?: boolean },
): Promise<FleetUpgradeExecuteResult> {
  const invokeOptions =
    options?.idempotencyKey || options?.gavelTicketId
      ? {
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
          ...(options.gavelTicketId ? { gavelTicketId: options.gavelTicketId } : {}),
        }
      : undefined;

  if (!options?.seamlessGavel || options?.gavelTicketId) {
    return (await api.invokeCapability(nodeId, "fleet_upgrade_execute", input as unknown as Record<string, unknown>, invokeOptions)).result as FleetUpgradeExecuteResult;
  }

  const handledTickets = new Set<string>();
  const unsubscribe = typeof api.useWorkbench?.subscribe === "function"
    ? api.useWorkbench.subscribe((state) => {
        const focus = state.focusedGavel;
        if (!focus || focus.nodeId !== nodeId || handledTickets.has(focus.ticketId)) return;
        const pending = state.nodes[nodeId]?.snapshot?.pendingGavels;
        const ticket = pending?.find((item) => item.id === focus.ticketId);
        if (!ticket || ticket.capabilityId !== "fleet_upgrade_execute") return;
        handledTickets.add(ticket.id);
        api.useWorkbench.setState({ focusedGavel: undefined });
        if (typeof api.confirmGavelTicket === "function") {
          void api.confirmGavelTicket(nodeId, ticket.id, { autoExecute: false }).catch((confirmErr) => {
            console.warn("[upgradeResume] seamless confirmGavelTicket failed:", confirmErr);
          });
        }
      })
    : undefined;

  try {
    return (await api.invokeCapability(nodeId, "fleet_upgrade_execute", input as unknown as Record<string, unknown>, invokeOptions)).result as FleetUpgradeExecuteResult;
  } catch (err) {
    if (isGavel428Error(err) && err.ticket?.id && typeof api.confirmGavelTicket === "function") {
      await api.confirmGavelTicket(nodeId, err.ticket.id, { autoExecute: false });
      return (
        await api.invokeCapability(nodeId, "fleet_upgrade_execute", input as unknown as Record<string, unknown>, {
          ...(invokeOptions ?? {}),
          gavelTicketId: err.ticket.id,
        })
      ).result as FleetUpgradeExecuteResult;
    }
    throw err;
  } finally {
    unsubscribe?.();
  }
}
export async function precheckWinDesktopHandoff(opts: WinUpdaterPrecheckRequest): Promise<WinUpdaterPrecheckResult | null> {
  if (typeof window === "undefined" || typeof window.synDesktop?.winUpdaterPrecheck !== "function") return null;
  return await window.synDesktop.winUpdaterPrecheck(opts);
}
export async function triggerWinDesktopHandoff(opts: WinUpdaterHandoffRequest): Promise<WinUpdaterHandoffResult | null> {
  if (typeof window === "undefined" || typeof window.synDesktop?.winUpdaterHandoff !== "function") return null;
  return await window.synDesktop.winUpdaterHandoff(opts);
}

let stopWatchingView: (() => void) | undefined;
function stopViewWatch() {
  stopWatchingView?.();
  stopWatchingView = undefined;
}

export function clearUpgradeResume(): void {
  stopViewWatch();
  try { safeLocalStorage()?.removeItem(UPGRADE_RESUME_STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
  try { safeSessionStorage()?.removeItem(UPGRADE_RESUME_STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
}
export function saveUpgradeResume(payload: UpgradeResumePayload, now = Date.now()): UpgradeResumeRecord {
  stopViewWatch();
  const record: UpgradeResumeRecord = { ...payload, savedAt: now };
  const serialized = JSON.stringify(record);
  try { safeLocalStorage()?.setItem(UPGRADE_RESUME_STORAGE_KEY, serialized); } catch { /* Storage may be unavailable. */ }
  try { safeSessionStorage()?.setItem(UPGRADE_RESUME_STORAGE_KEY, serialized); } catch { /* Storage may be unavailable. */ }
  return record;
}
export function readUpgradeResume(now = Date.now()): UpgradeResumeRecord | null {
  let raw: string | null = null;
  try { raw = safeLocalStorage()?.getItem(UPGRADE_RESUME_STORAGE_KEY) ?? null; } catch { raw = null; }
  if (!raw) {
    try { raw = safeSessionStorage()?.getItem(UPGRADE_RESUME_STORAGE_KEY) ?? null; } catch { return null; }
  }
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<UpgradeResumeRecord> | null;
    if (!p || typeof p !== "object" || typeof p.jobId !== "string" || !p.jobId || typeof p.nodeId !== "string" || !p.nodeId ||
        typeof p.targetVersion !== "string" || !p.targetVersion || typeof p.savedAt !== "number" || !Number.isFinite(p.savedAt)) {
      clearUpgradeResume();
      return null;
    }
    if (now - p.savedAt > UPGRADE_RESUME_TTL_MS) {
      clearUpgradeResume();
      return null;
    }
    return {
      jobId: p.jobId,
      nodeId: p.nodeId,
      targetVersion: p.targetVersion,
      savedAt: p.savedAt,
      ...(p.statusNotified === true && { statusNotified: true }),
      ...(typeof p.selectedNodeId === "string" && p.selectedNodeId ? { selectedNodeId: p.selectedNodeId } : {}),
      ...(typeof p.selectedThreadId === "string" && p.selectedThreadId ? { selectedThreadId: p.selectedThreadId } : {}),
      ...(typeof p.page === "string" && p.page ? { page: p.page } : {}),
    };
  } catch {
    clearUpgradeResume();
    return null;
  }
}

export function findJobInStatusResponse(res: FleetUpgradeStatusResponse, jobId: string): FleetUpgradeJob | null {
  if (res.activeJob?.jobId === jobId) return res.activeJob;
  return res.history.find(item => item.jobId === jobId) ?? null;
}
export function summarizeFleetJobHealth(job: FleetUpgradeJob): string {
  if (!job.targets.length) return job.error || `目标版本 ${job.targetVersion}`;
  return job.targets.map((t) => {
    const ver = t.activeVersion ?? t.previousVersion ?? "?";
    const health = t.doctorHealthy === true ? "体检通过" : t.doctorHealthy === false ? "体检异常" : t.rolledBack ? "已回滚" : t.status;
    return `${t.label} ${ver}（${health}${t.doctorSummary ? ` · ${t.doctorSummary}` : ""}）`;
  }).join("；");
}

function waitForNodeOnline(nodeId: string, timeoutMs: number): Promise<boolean> {
  if (api.useWorkbench.getState().nodes[nodeId]?.status === "online") return Promise.resolve(true);
  if (timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); unsub(); resolve(ok); } };
    const timer = setTimeout(() => finish(api.useWorkbench.getState().nodes[nodeId]?.status === "online"), timeoutMs);
    const unsub = api.useWorkbench.subscribe((state) => { if (state.nodes[nodeId]?.status === "online") finish(true); });
  });
}

const activeRestoreJobs = new Set<string>();
export async function tryRestoreUpgradeResume(options?: { waitOnlineTimeoutMs?: number; pollIntervalMs?: number; maxPolls?: number }): Promise<{ restoredThread: boolean; job: FleetUpgradeJob | null } | null> {
  const resume = readUpgradeResume();
  if (!resume || activeRestoreJobs.has(resume.jobId)) return null;
  stopViewWatch();
  activeRestoreJobs.add(resume.jobId);
  const waitMs = options?.waitOnlineTimeoutMs ?? 20_000, pollMs = options?.pollIntervalMs ?? 1_500, maxPolls = options?.maxPolls ?? 16;
  try {
    const current = () => {
      const record = readUpgradeResume();
      return record?.jobId === resume.jobId && record.nodeId === resume.nodeId && record.savedAt === resume.savedAt;
    };
    let restoredThread = false;
    const generation = api.getNavigationGeneration();
    let needsView = !!resume.selectedNodeId && !!resume.selectedThreadId;
    if (resume.selectedNodeId && resume.selectedThreadId && (await waitForNodeOnline(resume.selectedNodeId, waitMs)) &&
        current() && generation === api.getNavigationGeneration()) {
      const threads = api.useWorkbench.getState().nodes[resume.selectedNodeId]?.snapshot?.threads;
      if (threads && !threads.some(t => t.threadId === resume.selectedThreadId)) {
        needsView = false;
        toast.warning("原对话已不在这台机器的列表中，未能恢复原位置");
      } else {
        try {
          const load = api.selectThread(resume.selectedNodeId, resume.selectedThreadId);
          const selection = api.getNavigationGeneration();
          await load;
          // A reconnect snapshot can replace this read without a user
          // navigation. Let the current history request settle first.
          if (selection === api.getNavigationGeneration()) await api.waitForThreadReady();
          const { selected, loading, detailError, rebuildError } = api.useWorkbench.getState();
          restoredThread = selected?.nodeId === resume.selectedNodeId && selected?.threadId === resume.selectedThreadId &&
            !loading && !detailError && !rebuildError;
          needsView = !restoredThread && selection === api.getNavigationGeneration();
        } catch (err) {
          console.warn("[upgradeResume] selectThread restore failed:", err);
        }
      }
    } else if (generation !== api.getNavigationGeneration()) {
      needsView = false;
    }
    // View restoration and the upgrade receipt can finish in either order.
    // Consume each only once, without extending the original expiration.
    const persist = (notified: boolean) => {
      if (!current()) return;
      if (notified && !needsView) return clearUpgradeResume();
      saveUpgradeResume({
        ...resume, statusNotified: notified,
        ...(!needsView && { selectedNodeId: undefined, selectedThreadId: undefined }),
      }, resume.savedAt);
      if (!needsView) return;
      // While the source is offline a later manual navigation supersedes
      // only the view, even if the application closes before reconnecting.
      const lastSelection = api.getNavigationGeneration();
      stopWatchingView = api.useWorkbench.subscribe(() => {
        if (lastSelection === api.getNavigationGeneration()) return;
        stopViewWatch();
        needsView = false;
        persist(notified);
      });
    };
    persist(!!resume.statusNotified);
    if (resume.statusNotified || !current() || !(await waitForNodeOnline(resume.nodeId, waitMs))) return { restoredThread, job: null };
    let latestJob: FleetUpgradeJob | null = null;
    let missing = 0;
    for (let i = 0; i < maxPolls; i++) {
      try {
        if (!current()) break;
        const status = await loadFleetUpgradeStatus(resume.nodeId, resume.jobId);
        const job = findJobInStatusResponse(status, resume.jobId);
        if (job?.targetVersion === resume.targetVersion) latestJob = job;
        else if (!latestJob) missing++;
        if (latestJob && latestJob.status !== "pending" && latestJob.status !== "running" && latestJob.status !== "queued_wait_idle") break;
      } catch (err) {
        missing = 0;
        console.warn("[upgradeResume] loadFleetUpgradeStatus failed:", err);
      }
      if (latestJob?.status === "queued_wait_idle" && options?.maxPolls === undefined && Date.now() - resume.savedAt < UPGRADE_RESUME_TTL_MS) {
        i = -1;
        await new Promise(r => setTimeout(r, options?.pollIntervalMs ?? 15_000));
      } else if (i + 1 < maxPolls) await new Promise((r) => setTimeout(r, pollMs));
    }
    if (latestJob && current() && latestJob.status !== "pending" && latestJob.status !== "running" && latestJob.status !== "queued_wait_idle") {
      const summary = summarizeFleetJobHealth(latestJob);
      if (latestJob.status === "succeeded") toast.success(`双机已升级至 ${latestJob.targetVersion}：${summary}`, { duration: 7000 });
      else if (latestJob.status === "rolled_back" || latestJob.targets.some(t => t.rolledBack)) toast.warning(`双机升级已触发自动回滚：${summary}`, { duration: 8000 });
      else toast.error(`双机升级未完成：${latestJob.error || summary}`, { duration: 8000 });
      persist(true);
    } else if (current() && !latestJob && missing > 0 && missing >= Math.min(3, maxPolls)) {
      // Require consecutive, successful misses at the end of polling. An
      // incomplete lookup or a known running job keeps the receipt.
      toast.warning("没有查到本次升级记录，请到升级页核对版本");
      persist(true);
    }
    return { restoredThread, job: latestJob };
  } finally {
    activeRestoreJobs.delete(resume.jobId);
  }
}
