import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { KbSyncPrimaryStatus, KbSyncState } from "../../shared/protocol";
import { assertIsolatedSshAllowed, isLocalFakeSshOnPath } from "../ops/io";
import {
  VaultSyncLockBusyError,
  canFallbackToTailscale,
  extractSshHostFromRemote,
  readOriginUrlFromGitConfig,
  resolveKbGitRepo,
  resolveKbGitRepoAsync,
  runGit,
  withVaultSyncLock,
  type GitResult,
} from "./kbGitSync";
import {
  clearTailscaleSticky,
  getPreferredKbRoute,
  recordTailscaleSticky,
  type KbRoute,
} from "./kbPrimary";

export const KB_MIRROR_LEASE_MS = 15_000;
export const KB_MIRROR_POLL_INTERVAL_MS = 60_000;
export const KB_MIRROR_FETCH_TIMEOUT_MS = 5_000;
export const KB_MIRROR_SLEEP_JUMP_MS = 2 * 60 * 1000;
export const KB_MIRROR_GRAY_THRESHOLD_MS = 60 * 60 * 1000;
export const KB_MIRROR_OFFLINE_UNHEALTHY_MS = 4 * 60 * 60 * 1000;
export const KB_MIRROR_CIRCUIT_BACKOFF_MS = [30_000, 60_000, 120_000] as const;

export type KbMirrorOfflineBand = "online" | "gray_le_1h" | "amber_1h_4h" | "red_gt_4h";

export type KbMirrorGitRunner = (
  cwd: string,
  args: string[],
  options?: {
    readOnly?: boolean;
    timeoutMs?: number;
    rawStdout?: boolean;
    envOverrides?: NodeJS.ProcessEnv;
  },
) => Promise<GitResult>;

export interface KbMirrorStatusProjection {
  primary: KbSyncPrimaryStatus;
  healthy: boolean;
  offlineBand: KbMirrorOfflineBand;
  offlineDurationMs: number;
  mirrorIssue: "dirty_working_tree" | "ff_blocked_by_local_changes" | "diverged" | null;
  stateOverride?: KbSyncState;
  summary: string;
  actionHint: string | null;
}

export interface KbMirrorEnsureResult {
  fresh: boolean;
  synced: boolean;
  waited: boolean;
  timedOutBudget: boolean;
  circuitOpen: boolean;
  mirrorHead: string | null;
  route: KbRoute | "none";
  error?: string;
}

export interface KbMirrorCoordinatorOptions {
  kbDir: string;
  host?: string;
  fallbackHost?: string;
  fallbackRemote?: string;
  branch?: string;
  leaseMs?: number;
  pollIntervalMs?: number;
  fetchTimeoutMs?: number;
  sleepThresholdMs?: number;
  offlineUnhealthyMs?: number;
  now?: () => number;
  gitRunner?: KbMirrorGitRunner;
  onChanged?: (projection: KbMirrorStatusProjection) => void;
  onMirrorSynced?: (mirrorHead: string | null) => void;
  hasPendingWrites?: () => boolean;
  onReconnected?: () => Promise<void> | void;
}

function readGitHeadSync(gitDir: string): string | null {
  try {
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw;
    const match = /^ref:\s*(.+)$/.exec(headRaw);
    if (!match) return null;
    const refPath = path.join(gitDir, match[1].trim());
    if (fs.existsSync(refPath)) {
      const sha = fs.readFileSync(refPath, "utf8").trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
    }
    const packed = path.join(gitDir, "packed-refs");
    if (fs.existsSync(packed)) {
      const targetRef = match[1].trim();
      for (const line of fs.readFileSync(packed, "utf8").split(/\r?\n/)) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const [sha, ref] = line.split(/\s+/);
        if (ref === targetRef && /^[0-9a-f]{40}$/i.test(sha ?? "")) return sha!;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readFetchHeadMtimeMs(gitDir: string | null): number | null {
  if (!gitDir) return null;
  try {
    const fetchHead = path.join(gitDir, "FETCH_HEAD");
    const st = fs.lstatSync(fetchHead, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    return st.mtimeMs;
  } catch {
    return null;
  }
}

function buildMirrorSshCommand(): string | undefined {
  if (process.env.GIT_SSH_COMMAND) return process.env.GIT_SSH_COMMAND;
  return [
    "ssh",
    "-o BatchMode=yes",
    "-o ConnectTimeout=3",
    "-o ServerAliveInterval=3",
    "-o ServerAliveCountMax=2",
    "-o StrictHostKeyChecking=accept-new",
    "-o UpdateHostKeys=no",
    "-o ClearAllForwardings=yes",
    "-o PermitLocalCommand=no",
    "-o ForwardAgent=no",
    "-o ControlMaster=no",
    "-o ControlPath=none",
  ].join(" ");
}

function isSshRemoteUrl(remoteUrl: string): boolean {
  return extractSshHostFromRemote(remoteUrl) !== null;
}

function toTailscaleRemoteUrl(originUrl: string, fallbackHost: string): string | null {
  const trimmed = originUrl.trim();
  const sshHost = extractSshHostFromRemote(trimmed);
  if (!trimmed || !sshHost) return null;
  const effectiveFallback = fallbackHost.trim() || `${sshHost}-ts`;
  if (/^ssh:\/\//i.test(trimmed)) {
    return trimmed.replace(
      new RegExp(`^(ssh://(?:[^@/]+@)?)${sshHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[/:]|$)`, "i"),
      `$1${effectiveFallback}`,
    );
  }
  return trimmed.replace(
    new RegExp(`^((?:[^@/]+@)?)${sshHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`, "i"),
    `$1${effectiveFallback}:`,
  );
}

function formatDurationChinese(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec} 秒前`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin} 分钟前`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟前` : `${hours} 小时前`;
}

export class KbMirrorCoordinator {
  readonly kbDir: string;
  private readonly host: string;
  private readonly fallbackHost: string;
  private readonly fallbackRemote?: string;
  private readonly branch: string;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly sleepThresholdMs: number;
  private readonly offlineUnhealthyMs: number;
  private readonly now: () => number;
  private readonly gitRunner: KbMirrorGitRunner;
  private readonly onChanged?: (projection: KbMirrorStatusProjection) => void;
  private readonly onMirrorSynced?: (mirrorHead: string | null) => void;
  private readonly hasPendingWrites?: () => boolean;
  private readonly onReconnected?: () => Promise<void> | void;

  private timer?: NodeJS.Timeout;
  private disposed = false;
  private inflightSync?: Promise<KbMirrorEnsureResult>;
  private pendingForcedSync = false;
  private inflightReconnect?: Promise<void>;

  private lastSuccessAtMs = 0;
  private lastRoute: KbRoute | "none" = "none";
  private reachable = true;
  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;
  private offlineSinceAtMs: number | null = null;
  private lastHeartbeatMs: number;
  private mirrorHead: string | null = null;
  private mirrorIssue: "dirty_working_tree" | "ff_blocked_by_local_changes" | "diverged" | null = null;
  private lastWriteId?: string;
  private lastWriteStatus?: "ok" | "failed" | "unknown" | "pending";
  private lastObservedChangeKey: string | null = null;

  constructor(options: KbMirrorCoordinatorOptions) {
    this.kbDir = options.kbDir;
    this.host = options.host ?? "";
    this.fallbackHost = options.fallbackHost ?? "";
    this.fallbackRemote = options.fallbackRemote;
    this.branch = options.branch ?? "main";
    this.leaseMs = options.leaseMs ?? KB_MIRROR_LEASE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? KB_MIRROR_POLL_INTERVAL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? KB_MIRROR_FETCH_TIMEOUT_MS;
    this.sleepThresholdMs = options.sleepThresholdMs ?? KB_MIRROR_SLEEP_JUMP_MS;
    this.offlineUnhealthyMs = options.offlineUnhealthyMs ?? KB_MIRROR_OFFLINE_UNHEALTHY_MS;
    this.now = options.now ?? Date.now;
    this.gitRunner = options.gitRunner ?? runGit;
    this.onChanged = options.onChanged;
    this.onMirrorSynced = options.onMirrorSynced;
    this.hasPendingWrites = options.hasPendingWrites;
    this.onReconnected = options.onReconnected;
    this.lastHeartbeatMs = this.now();

    const repo = resolveKbGitRepo(this.kbDir);
    if (repo) {
      this.mirrorHead = readGitHeadSync(repo.gitDir);
    }
    this.lastObservedChangeKey = this.computeChangeKey();
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      if (this.disposed) return;
      void this.backgroundTick().catch(() => undefined);
    }, this.pollIntervalMs).unref();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Detects system sleep / large clock jumps (> 2 minutes) and shifts offlineSinceAtMs
   * smoothly so waking a laptop after hours of sleep never triggers a false 4h alarm.
   */
  recordHeartbeat(nowMs: number = this.now()): void {
    const gap = nowMs - this.lastHeartbeatMs;
    if (gap > this.sleepThresholdMs && this.offlineSinceAtMs !== null) {
      const priorOnlineOfflineMs = Math.max(0, this.lastHeartbeatMs - this.offlineSinceAtMs);
      this.offlineSinceAtMs = nowMs - priorOnlineOfflineMs;
    }
    if (nowMs < this.lastHeartbeatMs && this.offlineSinceAtMs !== null) {
      // Clock moved backward.
      const priorOnlineOfflineMs = Math.max(0, this.lastHeartbeatMs - this.offlineSinceAtMs);
      this.offlineSinceAtMs = nowMs - priorOnlineOfflineMs;
    }
    this.lastHeartbeatMs = nowMs;
  }

  async backgroundTick(): Promise<void> {
    const nowMs = this.now();
    this.recordHeartbeat(nowMs);
    if (this.circuitOpenUntilMs > nowMs) {
      this.emitIfChanged();
      return;
    }
    await this.ensureFresh({ waitBudgetMs: Math.max(this.fetchTimeoutMs * 2, 12_000), force: true });
  }

  isCircuitOpen(nowMs: number = this.now()): { open: boolean; retryAfterMs?: number } {
    if (this.circuitOpenUntilMs > nowMs) {
      return { open: true, retryAfterMs: this.circuitOpenUntilMs - nowMs };
    }
    return { open: false };
  }

  recordWriteOutcome(outcome: {
    reachable: boolean;
    route: KbRoute;
    writeId?: string;
    writeStatus?: "ok" | "failed" | "unknown" | "pending";
    commitSha?: string | null;
  }): void {
    const nowMs = this.now();
    this.recordHeartbeat(nowMs);
    if (outcome.writeId) this.lastWriteId = outcome.writeId;
    if (outcome.writeStatus) this.lastWriteStatus = outcome.writeStatus;
    if (outcome.reachable) {
      this.reachable = true;
      this.lastRoute = outcome.route;
      this.consecutiveFailures = 0;
      this.circuitOpenUntilMs = 0;
      this.offlineSinceAtMs = null;
    } else {
      this.reachable = false;
      this.offlineSinceAtMs ??= nowMs;
    }
    this.emitIfChanged();
  }

  async syncAfterWrite(opts?: { commitSha?: string | null; waitBudgetMs?: number }): Promise<KbMirrorEnsureResult> {
    return this.ensureFresh({
      waitBudgetMs: opts?.waitBudgetMs ?? 1200,
      force: true,
    });
  }

  getMirrorAgeMs(nowMs: number = this.now()): number | null {
    const repo = resolveKbGitRepo(this.kbDir);
    const fetchHeadMtime = readFetchHeadMtimeMs(repo?.gitDir ?? null);
    if (fetchHeadMtime === null) return null;
    return Math.max(0, nowMs - fetchHeadMtime);
  }

  getProjection(nowMs: number = this.now()): KbMirrorStatusProjection {
    const repo = resolveKbGitRepo(this.kbDir);
    const fetchHeadMtime = readFetchHeadMtimeMs(repo?.gitDir ?? null);
    const lastContactAt = fetchHeadMtime !== null ? new Date(fetchHeadMtime).toISOString() : undefined;
    const mirrorAgeMs = fetchHeadMtime !== null ? Math.max(0, nowMs - fetchHeadMtime) : undefined;
    const mirrorHead = this.mirrorHead ?? (repo ? readGitHeadSync(repo.gitDir) : null) ?? undefined;

    const offlineDurationMs =
      !this.reachable && this.offlineSinceAtMs !== null
        ? Math.max(0, nowMs - this.offlineSinceAtMs)
        : 0;

    let offlineBand: KbMirrorOfflineBand = "online";
    if (!this.reachable) {
      if (offlineDurationMs > this.offlineUnhealthyMs) {
        offlineBand = "red_gt_4h";
      } else if (offlineDurationMs > KB_MIRROR_GRAY_THRESHOLD_MS) {
        offlineBand = "amber_1h_4h";
      } else {
        offlineBand = "gray_le_1h";
      }
    }

    const immediateUnhealthy =
      this.mirrorIssue !== null ||
      this.lastWriteStatus === "failed" ||
      this.lastWriteStatus === "unknown";
    const healthy = !immediateUnhealthy && offlineBand !== "red_gt_4h";

    let stateOverride: KbSyncState | undefined;
    let summary: string;
    let actionHint: string | null = null;

    if (this.mirrorIssue === "diverged") {
      stateOverride = "diverged";
      summary = "本机知识库镜像与远端知识主本分叉，已锁定只读保护";
      actionHint = "请核对并清理本机镜像的意外提交或分叉状态，恢复 fast-forward 对齐。";
    } else if (this.mirrorIssue === "ff_blocked_by_local_changes") {
      stateOverride = "ff_blocked_by_local_changes";
      summary = "本机镜像存在未提交改动，阻挡 fast-forward 对齐远端知识主本";
      actionHint = "请检查本机知识库工作区未提交文件，恢复只读镜像干净状态。";
    } else if (this.mirrorIssue === "dirty_working_tree") {
      stateOverride = "dirty_working_tree";
      summary = "本机知识库只读镜像出现未提交脏文件";
      actionHint = "只读镜像不允许本地手改，请清理或备份工作区脏文件。";
    } else if (this.lastWriteStatus === "unknown") {
      stateOverride = "publish_pending";
      summary = "最近一次写入结果核对中（远端知识主本双线路超时），请勿重复提交";
      actionHint = "待恢复连通后内核将自动核对 writeId 是否已落主本。";
    } else if (this.lastWriteStatus === "failed") {
      stateOverride = "publish_failed";
      summary = "最近一次写入远端知识主本失败（本机镜像未改动）";
      actionHint = "请检查公网 SSH 或 Tailscale 回退线路连通性后重试写入。";
    } else if (offlineBand === "red_gt_4h") {
      stateOverride = "fetch_failed";
      const contactHint = mirrorAgeMs !== undefined ? `（上次同步 ${formatDurationChinese(mirrorAgeMs)}）` : "";
      summary = `远端知识主本在线连续失联超过 4 小时，当前读取本机只读镜像${contactHint}`;
      actionHint = "请检查本机公网 SSH 或 Tailscale 回退线路连通性。";
    } else if (offlineBand === "amber_1h_4h") {
      const contactHint = mirrorAgeMs !== undefined ? `（上次同步 ${formatDurationChinese(mirrorAgeMs)}）` : "";
      summary = `远端主本暂未连上，当前读取本机镜像${contactHint}`;
    } else if (offlineBand === "gray_le_1h") {
      const contactHint = mirrorAgeMs !== undefined ? `上次同步 ${formatDurationChinese(mirrorAgeMs)}` : "刚刚断开";
      summary = `离线只读镜像 · ${contactHint}`;
    } else {
      const syncHint =
        mirrorAgeMs === undefined
          ? "已连接远端知识主本"
          : mirrorAgeMs < 60_000
            ? "刚刚同步"
            : `${formatDurationChinese(mirrorAgeMs)}同步`;
      summary = `远端知识主本 · ${syncHint}`;
    }

    const primary: KbSyncPrimaryStatus = {
      host: this.host || "remote",
      route: this.lastRoute,
      reachable: this.reachable,
      ...(lastContactAt ? { lastContactAt } : {}),
      ...(mirrorHead ? { mirrorHead } : {}),
      ...(mirrorAgeMs !== undefined ? { mirrorAgeMs } : {}),
      ...(this.offlineSinceAtMs !== null ? { offlineSinceAt: new Date(this.offlineSinceAtMs).toISOString() } : {}),
      ...(this.circuitOpenUntilMs > nowMs ? { circuitOpenUntil: new Date(this.circuitOpenUntilMs).toISOString() } : {}),
      ...(this.lastWriteId ? { lastWriteId: this.lastWriteId } : {}),
      ...(this.lastWriteStatus ? { lastWriteStatus: this.lastWriteStatus } : {}),
    };

    return {
      primary,
      healthy,
      offlineBand,
      offlineDurationMs,
      mirrorIssue: this.mirrorIssue,
      ...(stateOverride ? { stateOverride } : {}),
      summary,
      actionHint,
    };
  }

  private computeChangeKey(nowMs: number = this.now()): string {
    const offlineDurationMs =
      !this.reachable && this.offlineSinceAtMs !== null ? Math.max(0, nowMs - this.offlineSinceAtMs) : 0;
    const band: KbMirrorOfflineBand = this.reachable
      ? "online"
      : offlineDurationMs > this.offlineUnhealthyMs
        ? "red_gt_4h"
        : offlineDurationMs > KB_MIRROR_GRAY_THRESHOLD_MS
          ? "amber_1h_4h"
          : "gray_le_1h";
    const immediateUnhealthy =
      this.mirrorIssue !== null ||
      this.lastWriteStatus === "failed" ||
      this.lastWriteStatus === "unknown";
    const healthy = !immediateUnhealthy && band !== "red_gt_4h";
    return JSON.stringify({
      head: this.mirrorHead,
      healthy,
      band,
      mirrorIssue: this.mirrorIssue,
      lastWriteStatus: this.lastWriteStatus ?? null,
    });
  }

  private emitIfChanged(): void {
    const nextKey = this.computeChangeKey();
    if (nextKey === this.lastObservedChangeKey) return;
    this.lastObservedChangeKey = nextKey;
    try {
      this.onChanged?.(this.getProjection());
    } catch (err) {
      console.warn("[kbMirror] onChanged 回调异常:", err instanceof Error ? err.message : String(err));
    }
  }

  async ensureFresh(opts?: { waitBudgetMs?: number; force?: boolean }): Promise<KbMirrorEnsureResult> {
    const waitBudgetMs = opts?.waitBudgetMs ?? 1200;
    const force = Boolean(opts?.force);
    const nowMs = this.now();
    this.recordHeartbeat(nowMs);

    if (this.circuitOpenUntilMs > nowMs) {
      return {
        fresh: false,
        synced: false,
        waited: false,
        timedOutBudget: false,
        circuitOpen: true,
        mirrorHead: this.mirrorHead,
        route: this.lastRoute,
      };
    }

    const repo = resolveKbGitRepo(this.kbDir);
    const fetchHeadMtime = readFetchHeadMtimeMs(repo?.gitDir ?? null);
    const latestContactMs = Math.max(this.lastSuccessAtMs, fetchHeadMtime ?? 0);
    if (
      !force &&
      process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE !== "1" &&
      this.reachable &&
      this.lastWriteStatus !== "unknown" &&
      !this.hasPendingWrites?.() &&
      latestContactMs > 0 &&
      nowMs - latestContactMs < this.leaseMs
    ) {
      return {
        fresh: true,
        synced: false,
        waited: false,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: this.mirrorHead,
        route: this.lastRoute,
      };
    }

    if (!this.inflightSync) {
      const runSyncCycle = async (): Promise<KbMirrorEnsureResult> => {
        let lastPublicResult!: KbMirrorEnsureResult;
        do {
          this.pendingForcedSync = false;
          const { reconnectNeeded, ...publicResult } = await this.performSync();
          lastPublicResult = publicResult;
          if (publicResult.synced && reconnectNeeded) {
            await this.runReconnectSingleFlight().catch(() => undefined);
          }
        } while (this.pendingForcedSync && !this.disposed && this.circuitOpenUntilMs <= this.now());
        return lastPublicResult;
      };
      const task = runSyncCycle().finally(() => {
        if (this.inflightSync === task) {
          this.inflightSync = undefined;
          this.pendingForcedSync = false;
        }
      });
      this.inflightSync = task;
    } else if (force) {
      this.pendingForcedSync = true;
    }

    if (waitBudgetMs <= 0) {
      void this.inflightSync.catch((err) => {
        console.warn("[kbMirror] 后台刷新异常:", err instanceof Error ? err.message : String(err));
      });
      return {
        fresh: false,
        synced: false,
        waited: false,
        timedOutBudget: true,
        circuitOpen: false,
        mirrorHead: this.mirrorHead,
        route: this.lastRoute,
      };
    }

    const budgetMarker = Symbol("budget_timeout");
    const outcome = await Promise.race<KbMirrorEnsureResult | typeof budgetMarker>([
      this.inflightSync,
      delay(waitBudgetMs).then((): typeof budgetMarker => budgetMarker),
    ]);

    if (outcome === budgetMarker) {
      void this.inflightSync.catch((err) => {
        console.warn("[kbMirror] 超时后台刷新异常:", err instanceof Error ? err.message : String(err));
      });
      return {
        fresh: false,
        synced: false,
        waited: true,
        timedOutBudget: true,
        circuitOpen: false,
        mirrorHead: this.mirrorHead,
        route: this.lastRoute,
      };
    }

    return {
      ...outcome,
      waited: true,
    };
  }

  private runReconnectSingleFlight(): Promise<void> {
    if (!this.onReconnected) return Promise.resolve();
    if (!this.inflightReconnect) {
      this.inflightReconnect = Promise.resolve()
        .then(() => this.onReconnected!())
        .finally(() => {
          this.inflightReconnect = undefined;
        });
    }
    return this.inflightReconnect;
  }

  private async performSync(): Promise<KbMirrorEnsureResult & { reconnectNeeded?: boolean }> {
    const nowMs = this.now();

    if (process.env.SYN_V2_KB_PRIMARY_FORCE_OFFLINE === "1") {
      this.markFetchFailure(nowMs);
      this.emitIfChanged();
      return {
        fresh: false,
        synced: false,
        waited: false,
        timedOutBudget: false,
        circuitOpen: this.circuitOpenUntilMs > this.now(),
        mirrorHead: this.mirrorHead,
        route: "none",
        error: "SYN_V2_KB_PRIMARY_FORCE_OFFLINE=1",
      };
    }

    const repo = await resolveKbGitRepoAsync(this.kbDir);
    if (!repo) {
      return {
        fresh: true,
        synced: false,
        waited: false,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: null,
        route: "none",
      };
    }

    const originUrl = readOriginUrlFromGitConfig(repo.gitDir) ?? "";
    if (!originUrl) {
      return {
        fresh: true,
        synced: false,
        waited: false,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: readGitHeadSync(repo.gitDir),
        route: "none",
      };
    }

    const remoteHost = this.host || extractSshHostFromRemote(originUrl) || "remote";
    if (
      isSshRemoteUrl(originUrl) &&
      this.gitRunner === runGit &&
      !(process.env.GIT_SSH_COMMAND && process.env.SYN_V2_ALLOW_FAKE_SSH === "1")
    ) {
      assertIsolatedSshAllowed(remoteHost, { hasInjectedRunner: false });
    }

    const sshCmd = buildMirrorSshCommand();
    const envOverrides: NodeJS.ProcessEnv | undefined = sshCmd ? { GIT_SSH_COMMAND: sshCmd } : undefined;
    const tsRemoteUrl =
      this.fallbackRemote ??
      (canFallbackToTailscale(originUrl, os.homedir(), this.fallbackHost || undefined)
        ? toTailscaleRemoteUrl(originUrl, this.fallbackHost)
        : null);

    const effectiveHost = remoteHost;
    const effectiveFallbackHost = this.fallbackHost || (extractSshHostFromRemote(originUrl) ? `${extractSshHostFromRemote(originUrl)}-ts` : "");
    const preferredRoute = getPreferredKbRoute(effectiveHost, effectiveFallbackHost, nowMs);
    const attempts: Array<{ remote: string; route: KbRoute }> =
      preferredRoute === "tailscale" && tsRemoteUrl
        ? [
            { remote: tsRemoteUrl, route: "tailscale" },
            { remote: "origin", route: "direct" },
          ]
        : tsRemoteUrl
          ? [
              { remote: "origin", route: "direct" },
              { remote: tsRemoteUrl, route: "tailscale" },
            ]
          : [{ remote: "origin", route: "direct" }];

    try {
      return await withVaultSyncLock(repo.repoRoot, async () => {
      const fetchHeadFile = path.join(repo.gitDir, "FETCH_HEAD");
      const prevFetchHeadStat = fs.statSync(fetchHeadFile, { throwIfNoEntry: false });
      let fetchSucceeded = false;
      let usedRoute: KbRoute = "direct";
      let lastError = "";

      for (const attempt of attempts) {
        const res = await this.gitRunner(
          repo.repoRoot,
          ["fetch", "--quiet", attempt.remote, `+refs/heads/${this.branch}:refs/remotes/origin/${this.branch}`],
          { timeoutMs: this.fetchTimeoutMs, envOverrides },
        );
        if (res.ok) {
          fetchSucceeded = true;
          usedRoute = attempt.route;
          if (attempt.route === "tailscale" && attempts[0]?.route === "direct") {
            recordTailscaleSticky(this.host, this.fallbackHost, this.now());
          } else if (attempt.route === "direct" && attempts[0]?.route === "tailscale") {
            clearTailscaleSticky(this.host, this.fallbackHost);
          }
          break;
        }
        lastError = res.stderr || "git fetch failed";
      }

      if (!fetchSucceeded) {
        if (prevFetchHeadStat) {
          try {
            fs.utimesSync(fetchHeadFile, prevFetchHeadStat.atime, prevFetchHeadStat.mtime);
          } catch {
            /* best-effort timestamp preservation on failed fetch */
          }
        } else {
          try {
            const createdFetchHead = fs.lstatSync(fetchHeadFile, { throwIfNoEntry: false });
            if (createdFetchHead && !createdFetchHead.isSymbolicLink() && createdFetchHead.isFile()) {
              fs.unlinkSync(fetchHeadFile);
            }
          } catch {
            /* best-effort cleanup when failed fetch creates FETCH_HEAD */
          }
        }
        this.markFetchFailure(this.now());
        this.emitIfChanged();
        return {
          fresh: false,
          synced: false,
          waited: false,
          timedOutBudget: false,
          circuitOpen: this.circuitOpenUntilMs > this.now(),
          mirrorHead: this.mirrorHead,
          route: "none",
          error: lastError,
        };
      }

      // Fetch succeeded -> check working tree & merge --ff-only (NEVER git clean -x, NEVER build_index.py).
      const wasReachable = this.reachable;
      const hadUnknownWrite = this.lastWriteStatus === "unknown";
      this.reachable = true;
      this.lastRoute = usedRoute;
      this.consecutiveFailures = 0;
      this.circuitOpenUntilMs = 0;
      this.offlineSinceAtMs = null;
      this.lastSuccessAtMs = this.now();

      const mergeRes = await this.gitRunner(repo.repoRoot, ["merge", "--ff-only", "FETCH_HEAD"], {
        timeoutMs: 4000,
      });

      const statusRes = await this.gitRunner(repo.repoRoot, ["status", "--porcelain=v1", "-z", "-unormal"], {
        readOnly: true,
        timeoutMs: 4000,
      });
      const hasDirtyEssence = statusRes.ok
        ? statusRes.stdout
            .split("\0")
            .filter(Boolean)
            .map((line) => line.slice(3).replace(/\\/g, "/"))
            .some(
              (p) =>
                !p.startsWith(".vault-index/") &&
                !p.startsWith(".syn-memory/") &&
                !p.includes("/.syn-memory/") &&
                (!repo.prefix || p.startsWith(repo.prefix)),
            )
        : false;

      if (!mergeRes.ok) {
        const msg = mergeRes.stderr.toLowerCase();
        if (hasDirtyEssence || /overwritten by merge|local changes/i.test(msg)) {
          this.mirrorIssue = "ff_blocked_by_local_changes";
        } else {
          this.mirrorIssue = "diverged";
        }
      } else if (hasDirtyEssence) {
        this.mirrorIssue = "dirty_working_tree";
      } else {
        this.mirrorIssue = null;
      }

      const headRes = await this.gitRunner(repo.repoRoot, ["rev-parse", "--verify", "HEAD"], {
        readOnly: true,
        timeoutMs: 2000,
      });
      if (headRes.ok && headRes.stdout.trim()) {
        this.mirrorHead = headRes.stdout.trim();
      }
      if (this.mirrorIssue === null) {
        try {
          this.onMirrorSynced?.(this.mirrorHead);
        } catch (err) {
          console.warn("[kbMirror] onMirrorSynced 回调异常:", err instanceof Error ? err.message : String(err));
        }
      }

      const reconnectNeeded = !wasReachable || hadUnknownWrite || Boolean(this.hasPendingWrites?.());
      this.emitIfChanged();
      return {
        fresh: this.mirrorIssue === null,
        synced: true,
        waited: false,
        timedOutBudget: false,
        circuitOpen: false,
        mirrorHead: this.mirrorHead,
        route: usedRoute,
        reconnectNeeded,
        ...(mergeRes.ok ? {} : { error: mergeRes.stderr }),
      };
    });
    } catch (err) {
      if (err instanceof VaultSyncLockBusyError || (err as { code?: string })?.code === "VAULT_LOCK_BUSY") {
        return {
          fresh: false,
          synced: false,
          waited: true,
          timedOutBudget: true,
          circuitOpen: false,
          mirrorHead: this.mirrorHead,
          route: this.lastRoute,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      throw err;
    }
  }

  private markFetchFailure(nowMs: number): void {
    this.reachable = false;
    this.lastRoute = "none";
    this.consecutiveFailures += 1;
    if (this.offlineSinceAtMs === null) {
      this.offlineSinceAtMs = nowMs;
    }
    if (this.consecutiveFailures >= 2) {
      const idx = Math.min(KB_MIRROR_CIRCUIT_BACKOFF_MS.length - 1, this.consecutiveFailures - 2);
      this.circuitOpenUntilMs = nowMs + KB_MIRROR_CIRCUIT_BACKOFF_MS[idx]!;
    }
  }
}

export function isLocalFakeGitSshAllowed(): boolean {
  if (process.env.SYN_V2_ALLOW_FAKE_SSH !== "1") return false;
  return isLocalFakeSshOnPath() || Boolean(process.env.GIT_SSH_COMMAND);
}
