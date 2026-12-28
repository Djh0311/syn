import fs from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  FleetUpgradeDesktopReceipt,
  FleetUpgradeExecuteRequest,
  FleetUpgradePlanRequest,
  FleetUpgradeStatusRequest,
  computeFleetPlanDigest,
  createInitialFleetStages,
  type FleetDesktopHandoff,
  type FleetUpgradeExecuteResult,
  type FleetUpgradeJob,
  type FleetUpgradePlan,
  type FleetUpgradeStatus,
  type FleetUpgradeStatusResponse,
  type FleetUpgradeStrategy,
  type FleetUpgradeTargetPlan,
  FleetUpgradeTargetPlatform,
} from "../../shared/contracts/upgradeFleet";
import type * as P from "../../shared/protocol";
import { RemoteKernelClient } from "../../shared/remoteClient";
import { getAppVersion, resolveStableNodeBin } from "../../shared/serviceUnit";
import type { CapabilityDefinition, InvocationContext } from "../capabilityRegistry";
import { httpError } from "../db";
import {
  clearDesktopReceiptMeta,
  expectDesktopReceipt,
  expireUnclaimedDesktop,
  readDesktopReceiptMeta,
  reconcileClaimedDesktop,
  recordDesktopReceipt,
  type DesktopReceiptMeta,
} from "./desktopReceipt";
import type { runDoctorChecks } from "../doctor";
import {
  activeUpgrade, discoverHighestStagedVersion,
  mergeFleetJobTarget,
  readFleetJobStore,
  reconcileFleetJobStatus,
  type VerifiedTarget,
  resolveAndStageUpdaterScript,
  resolveDefaultPackagePaths,
  upsertFleetJob,
  writeJsonAtomic,
  type UpdaterJobSpec,
} from "./fleetJobStore";
import { launchMacDetachedUpdater } from "./macUpdater";
import { checkReleaseFeed, stageReleaseArtifacts } from "./releaseFeed";
import { launchWslDetachedUpdater } from "./wslUpdater";

const execFileAsync = promisify(execFile);

export type FleetNodeObservation = Pick<
  P.KernelNodeStatus,
  "nodeId" | "label" | "baseUrl" | "isLocal" | "online" | "version" | "osKind"
> & { failureDetail?: string | null };

export type FleetRemoteClient = {
  invokeCapability: RemoteKernelClient["invokeCapability"];
  confirmGavelTicket: RemoteKernelClient["confirmGavelTicket"];
  withGavelTicket: (ticketId: string) => { invokeCapability: RemoteKernelClient["invokeCapability"] };
};

export interface FleetOrchestratorDeps {
  switchGuard?: import("./switchGuard").SwitchGuard;
  dir: string;
  machine: P.MachineDescriptor;
  definitions: CapabilityDefinition[];
  nodeConfigs: () => P.MachineNodeConfig[];
  nodeStatus: (configs: P.MachineNodeConfig[]) => Promise<{ localNodeId: string; nodes: FleetNodeObservation[] }>;
  getBaseUrl: () => string;
  runDoctor?: (deps: Parameters<typeof runDoctorChecks>[0]) => Promise<P.DoctorReport>;
  now?: () => Date;
  isWslImpl?: () => boolean;
  wslPathToWindows?: (unixPath: string) => Promise<string>;
  launchWslUpdater?: typeof launchWslDetachedUpdater;
  launchMacUpdater?: typeof launchMacDetachedUpdater;
  createRemoteClient?: (node: P.MachineNodeConfig) => FleetRemoteClient;
  dispatchRemoteExecute?: (node: P.MachineNodeConfig, req: FleetUpgradeExecuteRequest) => Promise<unknown>;
  resolveNodeBin?: () => string;
  resolveUpdaterScript?: () => string;
  checkReleaseFeed?: typeof checkReleaseFeed;
  stageReleaseArtifacts?: typeof stageReleaseArtifacts;
  checkDesktopUpdaterStatus?: (opts: {
    job: FleetUpgradeJob;
    target: FleetUpgradeJob["targets"][number];
    receiptMeta?: DesktopReceiptMeta;
  }) => Promise<{ updaterRunning: boolean; hasInstallRecord: boolean; clientVersion?: string | null }>;
}

const FleetDesktopReceiptInputSchema = FleetUpgradeDesktopReceipt.extend({
  event: z.enum(["claim", "updater_started", "reconnect_verify", "installed", "failed"]),
  updaterStarted: z.boolean().optional(),
  updaterRunning: z.boolean().optional(),
  hasInstallRecord: z.boolean().optional(),
  clientVersion: z.string().optional(),
  reason: z.string().optional(),
});

export const FleetUpgradePlanFeedRequest = FleetUpgradePlanRequest.extend({
  fromReleaseFeed: z.boolean().optional(),
  stageFromFeed: z.boolean().optional(),
  releaseFeedLocalDir: z.string().min(1).optional(),
  releaseFeedHost: z.string().min(1).optional(),
  releaseFeedFallbackHost: z.string().min(1).optional(),
  releaseFeedRemoteDir: z.string().min(1).optional(),
});
export type FleetUpgradePlanFeedRequest = z.infer<typeof FleetUpgradePlanFeedRequest>;

export const FleetUpgradeCheckFeedRequest = z.object({
  stage: z.boolean().optional(),
  extractArchives: z.boolean().optional(),
  platforms: z.array(FleetUpgradeTargetPlatform).optional(),
  releaseFeedLocalDir: z.string().min(1).optional(),
  releaseFeedHost: z.string().min(1).optional(),
  releaseFeedFallbackHost: z.string().min(1).optional(),
  releaseFeedRemoteDir: z.string().min(1).optional(),
});
export type FleetUpgradeCheckFeedRequest = z.infer<typeof FleetUpgradeCheckFeedRequest>;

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

const defaultIsWsl = () => process.platform === "linux" && /microsoft/i.test(os.release());

async function toWindowsPath(rawPath: string | undefined, isWsl: boolean, customFn?: (p: string) => Promise<string>): Promise<string | undefined> {
  if (!rawPath) return undefined;
  if (/^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith("\\\\") || !isWsl) return rawPath;
  if (customFn) return customFn(rawPath);
  const { stdout } = await execFileAsync("wslpath", ["-w", rawPath], { encoding: "utf8", timeout: 5000 });
  const converted = stdout.trim();
  if (!converted) throw new Error(`wslpath -w 返回空路径: ${rawPath}`);
  return converted;
}

function resolveNodePlatform(node: FleetNodeObservation, localOsKind: P.MachineDescriptor["osKind"], isWslFn: () => boolean): FleetUpgradeTargetPlatform {
  const raw = node.osKind ?? (node.isLocal ? localOsKind : undefined);
  if (raw === "wsl") return "wsl";
  if (raw === "win") return "win32";
  if (raw === "mac") return "darwin";
  if (node.isLocal) {
    if (isWslFn()) return "wsl";
    if (process.platform === "darwin") return "darwin";
    if (process.platform === "win32") return "win32";
  }
  return "linux";
}

function strategyForPlatform(platform: FleetUpgradeTargetPlatform): FleetUpgradeStrategy {
  if (platform === "win32") return "win-delta-handoff";
  if (platform === "darwin") return "mac-app-atomic";
  return "wsl-systemd-detached";
}

function updateStageList(
  stages: FleetUpgradeJob["stages"],
  stage: FleetUpgradeJob["currentStage"],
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

async function buildFleetPlan(deps: FleetOrchestratorDeps, input: FleetUpgradePlanFeedRequest) {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const isWslFn = deps.isWslImpl ?? defaultIsWsl;
  const isWsl = isWslFn();
  const currentVersion = getAppVersion();
  const configs = deps.nodeConfigs();
  const statusSnapshot = await deps.nodeStatus(configs);

  const rawSelected = input.targetNodes?.length ? input.targetNodes : null;
  const localIds = new Set(statusSnapshot.nodes.filter((n) => n.isLocal).map((n) => n.nodeId));
  const selectedIds = rawSelected
    ? new Set(rawSelected.flatMap((id) => (id === "local" ? [...localIds] : [id])))
    : null;
  if (selectedIds) {
    const knownIds = new Set(statusSnapshot.nodes.map((n) => n.nodeId));
    const unknown = [...selectedIds].filter((id) => !knownIds.has(id));
    if (unknown.length > 0) throw httpError(400, `未知目标节点: ${unknown.join(", ")}`);
  }

  const selectedNodes = statusSnapshot.nodes.filter((n) => !selectedIds || selectedIds.has(n.nodeId));
  const localSelectedNodes = selectedNodes.filter((n) => n.isLocal);
  const localSelectedPlatforms = [
    ...new Set(localSelectedNodes.map((n) => resolveNodePlatform(n, deps.machine.osKind, isWslFn))),
  ];

  let releaseFeed: FleetPlanReleaseFeedInfo | undefined;
  const feedWarnings: string[] = [];
  let feedTargetVersion: string | undefined;

  if (input.fromReleaseFeed) {
    const checkFn = deps.checkReleaseFeed ?? checkReleaseFeed;
    const stageFn = deps.stageReleaseArtifacts ?? stageReleaseArtifacts;
    const feedOpts = {
      dataDir: deps.dir,
      currentVersion,
      ...(input.releaseFeedLocalDir ? { localFeedDir: input.releaseFeedLocalDir } : {}),
      ...(input.releaseFeedHost ? { host: input.releaseFeedHost } : {}),
      ...(input.releaseFeedFallbackHost ? { fallbackHost: input.releaseFeedFallbackHost } : {}),
      ...(input.releaseFeedRemoteDir ? { remoteDir: input.releaseFeedRemoteDir } : {}),
    };
    const feedRes = await checkFn(feedOpts);
    feedTargetVersion = feedRes.latestVersion;
    let stageRes: Awaited<ReturnType<typeof stageReleaseArtifacts>> | undefined;
    const shouldStage = input.stageFromFeed !== false && (feedRes.hasUpdate || input.stageFromFeed === true);
    if (shouldStage) {
      const localStagePlatforms = [...localSelectedPlatforms];
      if (localStagePlatforms.includes("wsl") && feedRes.manifest.artifacts.winDelta && !localStagePlatforms.includes("win32")) {
        localStagePlatforms.push("win32");
      }
      if (localStagePlatforms.length > 0) {
        stageRes = await stageFn({
          ...feedOpts,
          manifest: feedRes.manifest,
          platforms: localStagePlatforms,
          extractArchives: true,
        });
        feedWarnings.push(...stageRes.warnings);
      }

      const remoteStageNodes = selectedNodes.filter(
        (n) => !n.isLocal && n.online && resolveNodePlatform(n, deps.machine.osKind, isWslFn) !== "win32",
      );
      for (const remoteNode of remoteStageNodes) {
        const cfg = configs.find((c) => c.nodeId === remoteNode.nodeId);
        if (!cfg) continue;
        const remotePlatform = resolveNodePlatform(remoteNode, deps.machine.osKind, isWslFn);
        try {
          const client: FleetRemoteClient = deps.createRemoteClient
            ? deps.createRemoteClient(cfg)
            : new RemoteKernelClient(cfg.baseUrl, { token: cfg.token });
          await client.invokeCapability("fleet_upgrade_check_feed", {
            stage: true,
            extractArchives: true,
            platforms: [remotePlatform],
            ...(input.releaseFeedLocalDir ? { releaseFeedLocalDir: input.releaseFeedLocalDir } : {}),
            ...(input.releaseFeedHost ? { releaseFeedHost: input.releaseFeedHost } : {}),
            ...(input.releaseFeedFallbackHost ? { releaseFeedFallbackHost: input.releaseFeedFallbackHost } : {}),
            ...(input.releaseFeedRemoteDir ? { releaseFeedRemoteDir: input.releaseFeedRemoteDir } : {}),
          });
        } catch (remoteStageErr) {
          const msg = remoteStageErr instanceof Error ? remoteStageErr.message : String(remoteStageErr);
          if (!/Unknown capability|404/i.test(msg)) {
            feedWarnings.push(`远端节点 ${remoteNode.label} 预拉取发布包未完成（执行时将自动兜底重试）: ${msg}`);
          }
        }
      }
    }
    releaseFeed = {
      source: stageRes?.source ?? feedRes.source,
      resolvedHost: stageRes?.resolvedHost ?? feedRes.resolvedHost,
      latestVersion: feedRes.latestVersion,
      hasUpdate: feedRes.hasUpdate,
      publishedAt: feedRes.manifest.publishedAt,
      ...(feedRes.manifest.notes ? { notes: feedRes.manifest.notes } : {}),
      ...(stageRes
        ? {
            stagedDir: stageRes.stagedDir,
            missing: stageRes.missing,
            artifacts: Object.fromEntries(
              Object.entries(stageRes.artifacts)
                .filter((entry): entry is [string, NonNullable<(typeof stageRes.artifacts)[keyof typeof stageRes.artifacts]>] => Boolean(entry[1]))
                .map(([k, v]) => [
                  k,
                  {
                    relPath: v.relPath,
                    sizeBytes: v.sizeBytes,
                    sha256: v.sha256,
                    status: v.status,
                    skippedDownload: v.skippedDownload,
                  },
                ]),
            ),
          }
        : {}),
    };
  }

  const targetVersion = input.targetVersion ?? feedTargetVersion ?? discoverHighestStagedVersion(deps.dir, currentVersion);
  const resolvedPaths = resolveDefaultPackagePaths(deps.dir, targetVersion, input);
  const warnings: string[] = [...feedWarnings];
  const targets: FleetUpgradeTargetPlan[] = [];
  for (const node of selectedNodes) {
    const platform = resolveNodePlatform(node, deps.machine.osKind, isWslFn);
    const strategy = strategyForPlatform(platform);
    let ready = node.isLocal || node.online;
    let detail = ready ? undefined : (node.failureDetail ?? "节点离线");
    let reason = ready ? undefined : (node.failureDetail ?? "unreachable");
    if (!ready) warnings.push(`远端节点 ${node.label} 当前离线（${reason}）`);
    if (ready && node.isLocal && platform === "darwin" && !resolvedPaths.macAppSourcePath) {
      ready = false;
      reason = "未发现可用的 Mac .app 升级包，请先暂存或提供 macAppSourcePath";
      detail = reason;
      warnings.push(reason);
    }
    targets.push({
      nodeId: node.nodeId, label: node.label, platform, strategy,
      currentVersion: node.version ?? (node.isLocal ? currentVersion : null),
      targetVersion, online: node.online || node.isLocal, isLocal: node.isLocal, ready,
      ...(detail ? { detail } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  if (targets.length === 0) throw httpError(400, "未匹配到可升级节点");

  const winTarget = targets.find((t) => t.platform === "win32");
  const hasLocalWsl = targets.some((t) => t.isLocal && t.platform === "wsl");
  let desktopHandoff: FleetDesktopHandoff | undefined;
  if (winTarget || (hasLocalWsl && resolvedPaths.winDeltaPackageDir)) {
    const winPkg = await toWindowsPath(resolvedPaths.winDeltaPackageDir, isWsl, deps.wslPathToWindows);
    if (winTarget && !winPkg) {
      const reason = "没有找到 Windows 升级包，请先检查更新并下载";
      Object.assign(winTarget, { ready: false, reason, detail: reason });
      warnings.push(reason);
    }
    desktopHandoff = {
      required: true, receiptRequired: true, platform: "win32", strategy: winTarget?.strategy ?? "win-delta-handoff",
      ...(winPkg ? { packageDir: winPkg } : {}),
      targetVersion, ...(winTarget ? { nodeId: winTarget.nodeId } : {}),
    };
  }

  const strategyLabel = (s: string) =>
    s === "wsl-systemd-detached" ? "WSL 后台平滑升级"
      : s === "win-delta-handoff" ? "Windows 快速替换"
        : s === "mac-launchagent-bundle" ? "Mac 应用平滑替换"
          : s === "linux-systemd-user" ? "Linux 后台平滑升级" : s;
  const planDigest = computeFleetPlanDigest({ targetVersion, targets });
  const targetDesc = targets.map((t) => `${t.label}（${strategyLabel(t.strategy)}）`).join(" + ");
  const plan: FleetUpgradePlanWithFeed = {
    planId: `plan-${randomUUID().slice(0, 8)}`, planDigest, createdAt: nowIso,
    ...(deps.switchGuard && { checksActiveWork: true }),
    currentVersion, targetVersion, requiresGavel: true, gavelCategory: "architecture_or_service_switch",
    gavelSummary: `双机升级至 v${targetVersion}：${targetDesc}${input.includeMigrations ? "（含迁移对齐）" : ""}`,
    targets, warnings, ...(desktopHandoff ? { desktopHandoff } : {}),
    ...(releaseFeed ? { releaseFeed } : {}),
  };
  return { plan, configs, resolvedPaths, isWsl };
}

async function reconcileActiveJobStatus(deps: FleetOrchestratorDeps, job: FleetUpgradeJob, updaterPid?: number): Promise<FleetUpgradeJob> {
  if (!activeUpgrade(job.status)) return job;
  const now = deps.now?.() ?? new Date();
  job = expireUnclaimedDesktop(deps.dir, job, now);
  if (!activeUpgrade(job.status)) return job;
  const nowIso = now.toISOString();
  const verifiedTargets = new Map<string, VerifiedTarget>();
  let unclaimedLocalId: string | undefined;
  let updatedTargets = job.targets;

  if (job.targets.some((t) => activeUpgrade(t.status))) {
    try {
      const configs = deps.nodeConfigs();
      const snapshot = await deps.nodeStatus(configs);
      const byId = new Map(snapshot.nodes.map((n) => [n.nodeId, n]));
      const localLive = snapshot.nodes.find((n) => n.isLocal);
      const hasHandoffId = job.jobId.startsWith("fleet-") && z.uuid().safeParse(job.jobId.slice("fleet-".length)).success;
      updatedTargets = await Promise.all(job.targets.map(async t => {
        if (!activeUpgrade(t.status)) return t;
        const live = byId.get(t.nodeId);
        if (t.platform === "win32" && job.desktopReceiptHash) {
          const isVirtualDesktop = t.nodeId === `desktop-${job.jobId}`;
          if (!isVirtualDesktop && !live?.online) return t;
          if (isVirtualDesktop && localLive && !localLive.online) return t;
          const effectiveLive = live ?? { online: true, version: null };
          const probe = deps.checkDesktopUpdaterStatus
            ? await deps.checkDesktopUpdaterStatus({
                job,
                target: t,
                receiptMeta: readDesktopReceiptMeta(deps.dir, job.jobId),
              }).catch(() => undefined)
            : undefined;
          const desktopVerdict = reconcileClaimedDesktop(deps.dir, job, effectiveLive, now, probe);
          if (!desktopVerdict) return t;
          clearDesktopReceiptMeta(deps.dir, job.jobId);
          const failure: VerifiedTarget = {
            status: "failed",
            rolledBack: false,
            activeVersion: probe?.clientVersion ?? effectiveLive.version ?? null,
            detail: desktopVerdict.detail,
          };
          verifiedTargets.set(t.nodeId, failure);
          return { ...t, ...failure };
        }
        if (!live?.online) return t;
        let verified: VerifiedTarget;
        if (t.platform !== "win32" && hasHandoffId) {
          // The local updater writes its own receipt after desktop restart
          // and rollback checks. A version probe can arrive before either.
          const missing = (detail: string) => {
            const failure: VerifiedTarget = { status: "failed", rolledBack: false, activeVersion: live.version ?? null, detail };
            verifiedTargets.set(t.nodeId, failure);
            return { ...t, ...failure };
          };
          if (live.isLocal) {
            // Only unclaimed jobs expire after five minutes.
            // Recheck ownership under the job lock before closing an offer.
            if (!updaterPid && now.getTime() - Date.parse(job.startedAt) >= 5 * 60_000) {
              unclaimedLocalId = t.nodeId;
              return missing("本机更新器未接手，本次升级已失效，请核对安装包");
            }
            if (updaterPid) {
              if (Date.parse(job.startedAt) < Date.now() - os.uptime() * 1000 - 5000)
                return missing("上次升级后系统已重启，未收到更新器结果，请核对当前版本");
              try { process.kill(updaterPid, 0); }
              catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ESRCH")
                  return missing("本机更新器已退出，没有写入本次升级结果，请核对当前版本");
              }
            }
            return t;
          }
          const cfg = configs.find(n => n.nodeId === t.nodeId && !n.isLocal);
          if (!cfg) return t;
          const remoteQueryStart = Date.now();
          let receipt: FleetUpgradeJob | null;
          try {
            const client = deps.createRemoteClient?.(cfg) ?? new RemoteKernelClient(cfg.baseUrl, { token: cfg.token });
            const res = await client.invokeCapability("fleet_upgrade_status", { jobId: job.jobId });
            const status = res.result as FleetUpgradeStatusResponse;
            receipt = status.activeJob;
            if (receipt === null && Array.isArray(status.history)) {
              receipt = status.history.find(item => item.jobId === job.jobId) ?? null;
              if (!receipt) return missing("远端在线但未查到本次升级记录，未自动重发，请核对版本");
            }
          } catch (err) {
            // A peer restarting between health and status must not cancel the other checks.
            console.warn(
              `[fleet-upgrade] 暂未取得远端升级结果，稍后再核对 targetNode=${t.nodeId} label=${t.label} stage=reconcile_status durationMs=${Date.now() - remoteQueryStart} error=${err instanceof Error ? err.message : String(err)}`,
            );
            return t;
          }
          if (receipt?.jobId === job.jobId && receipt.targetVersion === job.targetVersion &&
              (receipt.status === "queued_wait_idle" || (t.status === "queued_wait_idle" && receipt.status === "running"))) {
            if (receipt.status !== t.status) verifiedTargets.set(t.nodeId, {
              status: receipt.status, activeVersion: live.version ?? null, rolledBack: false,
              detail: receipt.status === "queued_wait_idle" ? "等待远端空闲" : "远端正在切换",
            });
            return t;
          }
          if (receipt?.jobId !== job.jobId || receipt.targetVersion !== job.targetVersion ||
              !["failed", "rolled_back", "succeeded"].includes(receipt.status)) return t;
          if (receipt.status === "succeeded" && live.version !== job.targetVersion) return t;
          verified = {
            status: receipt.status, rolledBack: receipt.status === "rolled_back",
            activeVersion: live.version ?? null, detail: receipt.error ?? "已核对远端升级回执",
          };
        } else {
          // The original kernel is still online during a same-version replacement.
          if (live.version !== job.targetVersion || t.previousVersion === job.targetVersion) return t;
          verified = { status: "succeeded", rolledBack: false, activeVersion: live.version, detail: `节点在线并已核验版本 ${live.version}` };
        }
        verifiedTargets.set(t.nodeId, verified);
        return { ...t, ...verified };
      }));
    } catch (err) {
      console.warn("[fleet-upgrade] 刷新节点状态失败:", err);
    }
  }

  let doctorReport: { ok: boolean; summary: string } | undefined;
  const hasActive = updatedTargets.some((t) => activeUpgrade(t.status));
  const allSucceeded = !hasActive && updatedTargets.every((t) => t.status === "succeeded");
  if (allSucceeded && deps.runDoctor) {
    const baseUrl = deps.getBaseUrl().replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
    if (baseUrl) {
      try {
        const report = await deps.runDoctor({ dataDir: deps.dir, kernelUrl: baseUrl, machine: deps.machine });
        doctorReport = { ok: report.ok, summary: report.summary };
      } catch (err) {
        console.warn("[fleet-upgrade] 执行升级后 doctor 检查失败:", err);
      }
    }
  }

  return (
    reconcileFleetJobStatus(deps.dir, job.jobId, {
      nowIso,
      verifiedTargets, unclaimedLocalId,
      ...(doctorReport ? { doctorReport } : {}),
    }) ?? job
  );
}

function resolveHealthUrl(baseUrl: string, nodeBaseUrl?: string): string {
  const raw = (baseUrl || nodeBaseUrl || "http://127.0.0.1:18940").replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
  return new URL("/api/health", raw).toString();
}

function pushDef<S extends z.ZodType, R>(defs: CapabilityDefinition[], d: CapabilityDefinition<S, R>) {
  defs.push(d as unknown as CapabilityDefinition);
}

export function registerFleetUpgradeCapabilities(deps: FleetOrchestratorDeps): void {
  const dispatching = new Set<string>();
  const planning = new Set<string>();
  pushDef(deps.definitions, {
    id: "fleet_upgrade_check_feed",
    moduleId: "governance",
    title: "检查固定发布源版本",
    description: "从远端发布目录或本地镜像检查最新版本，并按需拉取校验安装包",
    inputSchema: FleetUpgradeCheckFeedRequest,
    isMutating: input => !!input.stage,
    permission: "normal",
    mutating: true,
    handler: async (input) => {
      const checkFn = deps.checkReleaseFeed ?? checkReleaseFeed;
      const stageFn = deps.stageReleaseArtifacts ?? stageReleaseArtifacts;
      const feedOpts = {
        dataDir: deps.dir,
        currentVersion: getAppVersion(),
        ...(input.releaseFeedLocalDir ? { localFeedDir: input.releaseFeedLocalDir } : {}),
        ...(input.releaseFeedHost ? { host: input.releaseFeedHost } : {}),
        ...(input.releaseFeedFallbackHost ? { fallbackHost: input.releaseFeedFallbackHost } : {}),
        ...(input.releaseFeedRemoteDir ? { remoteDir: input.releaseFeedRemoteDir } : {}),
      };
      const feed = await checkFn(feedOpts);
      if (!input.stage) return feed;

      let platforms = input.platforms ? [...input.platforms] : undefined;
      if (!platforms?.length) {
        const snapshot = await deps.nodeStatus(deps.nodeConfigs());
        const isWslFn = deps.isWslImpl ?? defaultIsWsl;
        const localNodes = snapshot.nodes.filter((n) => n.isLocal);
        const targetNodes = localNodes.length > 0 ? localNodes : snapshot.nodes;
        platforms = [...new Set(targetNodes.map((n) => resolveNodePlatform(n, deps.machine.osKind, isWslFn)))];
        if (platforms.includes("wsl") && feed.manifest.artifacts.winDelta && !platforms.includes("win32")) {
          platforms.push("win32");
        }
      }
      const staged = await stageFn({
        ...feedOpts,
        manifest: feed.manifest,
        platforms,
        extractArchives: input.extractArchives ?? true,
      });
      return { ...feed, staged };
    },
  });

  pushDef(deps.definitions, {
    id: "fleet_upgrade_plan",
    moduleId: "governance",
    title: "规划双机无痕升级",
    description: "汇总本机与已配对节点的版本与切换策略，支持自动检查固定发布源并生成绑定摘要的升级计划",
    inputSchema: FleetUpgradePlanFeedRequest,
    isMutating: input => !!input.fromReleaseFeed && input.stageFromFeed !== false,
    permission: "normal",
    mutating: true,
    handler: async (input) => (await buildFleetPlan(deps, input)).plan,
  });

  pushDef(deps.definitions, {
    id: "fleet_upgrade_desktop_receipt",
    moduleId: "governance",
    title: "确认 Windows 桌面升级接手与结果",
    description: "只更新本次桌面换包的进度，不启动或重试升级",
    inputSchema: FleetDesktopReceiptInputSchema,
    permission: "normal",
    mutating: true,
    handler: async input => recordDesktopReceipt(deps.dir, input, deps.now?.() ?? new Date()),
  });

  pushDef(deps.definitions, {
    id: "fleet_upgrade_status",
    moduleId: "governance",
    title: "查询双机升级进度",
    description: "返回当前双机无痕升级作业阶段、节点状态与有界历史",
    inputSchema: FleetUpgradeStatusRequest,
    permission: "normal",
    mutating: false,
    handler: async (input): Promise<FleetUpgradeStatusResponse> => {
      const store = readFleetJobStore(deps.dir, true);
      if (input.jobId && (dispatching.has(input.jobId) || planning.has(input.jobId)) && store.activeJob?.jobId !== input.jobId)
        throw httpError(409, "正在登记本次升级，请稍后核对");
      if (store.activeJob && !dispatching.has(store.activeJob.jobId) && (!input.jobId || input.jobId === store.activeJob.jobId))
        await reconcileActiveJobStatus(deps, store.activeJob, store.updaterJobId === store.activeJob.jobId ? store.updaterPid : undefined);
      const latest = readFleetJobStore(deps.dir, true);
      if (input.jobId) {
        const matched = latest.activeJob?.jobId === input.jobId
          ? latest.activeJob
          : latest.history.find((j) => j.jobId === input.jobId) ?? null;
        return { activeJob: matched, history: latest.history };
      }
      return { activeJob: latest.activeJob, history: latest.history };
    },
  });

  pushDef(deps.definitions, {
    id: "fleet_upgrade_execute",
    moduleId: "governance",
    title: "执行双机无痕升级",
    description: "核验 428 落槌摘要一致性后，拉起独立更新器或返回桌面端换包接力信息",
    inputSchema: FleetUpgradeExecuteRequest,
    permission: "gavel",
    gavelCategory: "architecture_or_service_switch",
    mutating: true,
    evaluatePolicy: async (input) => {
      const key = input.handoffId && `fleet-${input.handoffId}`;
      if (key && planning.has(key)) throw httpError(409, "本次升级正在检查，请稍后核对");
      if (key) planning.add(key);
      let plan: FleetUpgradePlan;
      try { ({ plan } = await buildFleetPlan(deps, input)); }
      finally { if (key) planning.delete(key); }
      if (input.planDigest !== plan.planDigest) {
        throw httpError(409, `升级计划摘要不匹配（期望 ${plan.planDigest}，收到 ${input.planDigest}），请重新生成升级计划`);
      }
      return {
        permission: "gavel",
        gavelCategory: "architecture_or_service_switch",
        summary: plan.gavelSummary,
        bind: { planDigest: plan.planDigest, targetVersion: input.targetVersion },
      };
    },
    handler: async (input, ctx: InvocationContext): Promise<FleetUpgradeExecuteResult> => {
      const handoffId = input.handoffId ?? randomUUID();
      const key = `fleet-${handoffId}`;
      if (dispatching.has(key) || (!input.dryRun && dispatching.size > 0)) throw httpError(409, "本次升级正在下发，请勿重复启动");
      dispatching.add(key);
      try { return await execute(input, ctx, handoffId); }
      finally { dispatching.delete(key); }
    },
  });

  async function execute(input: FleetUpgradeExecuteRequest, ctx: InvocationContext, handoffId: string): Promise<FleetUpgradeExecuteResult> {
    const nowIso = (deps.now?.() ?? new Date()).toISOString();
    const { plan, configs, resolvedPaths } = await buildFleetPlan(deps, input);
    if (input.planDigest !== plan.planDigest) {
      throw httpError(409, `升级计划摘要不匹配（期望 ${plan.planDigest}，收到 ${input.planDigest}），拒绝执行`);
    }
    const existingStore = readFleetJobStore(deps.dir, true);
    if (!input.dryRun && existingStore.activeJob && !dispatching.has(existingStore.activeJob.jobId)) {
      await reconcileActiveJobStatus(
        deps,
        existingStore.activeJob,
        existingStore.updaterJobId === existingStore.activeJob.jobId ? existingStore.updaterPid : undefined,
      );
    }
    const currentStore = readFleetJobStore(deps.dir, true);
    if (!input.dryRun && activeUpgrade(currentStore.activeJob?.status)) {
      throw httpError(409, `已有双机升级作业正在执行 (${currentStore.activeJob.jobId})`);
    }

    // Keep the existing jobId field even when an older updater reads and rewrites the job.
    const jobId = `fleet-${handoffId}`;
    if (input.handoffId && (currentStore.activeJob?.jobId === jobId || currentStore.history.some(job => job.jobId === jobId))) {
      throw httpError(409, "该升级任务已提交，请查询原任务进度");
    }
    const desktopHandoff = plan.desktopHandoff;
    let stages = updateStageList(updateStageList(createInitialFleetStages(), "prepare", "succeeded", nowIso, "计划与摘要核验通过"), "authorize", "succeeded", nowIso, "428 落槌确认通过");

    if (input.dryRun) {
      for (const st of ["backend", "desktop", "verify"] as const) stages = updateStageList(stages, st, "succeeded", nowIso, "dry-run 演练通过");
      const dryJob: FleetUpgradeJob = {
        jobId, planDigest: plan.planDigest, targetVersion: input.targetVersion, previousVersion: plan.currentVersion,
        status: "succeeded", currentStage: "verify", startedAt: nowIso, updatedAt: nowIso, completedAt: nowIso, stages,
        targets: plan.targets.map((t) => ({
          nodeId: t.nodeId, label: t.label, platform: t.platform, strategy: t.strategy, status: "succeeded",
          previousVersion: t.currentVersion, activeVersion: t.currentVersion, rolledBack: false, detail: "dry-run 演练通过，未触发真实重启",
        })),
      };
      return { ok: true, job: dryJob, ...(desktopHandoff ? { desktopHandoff } : {}) };
    }

    if (input.desktopReceiptId && !desktopHandoff?.packageDir)
      throw httpError(409, "没有找到本次 Windows 升级包，已延后切换");
    const allowWaitIdle = input.waitIdleTimeoutMs !== undefined;
    let waiting = false;
    if (plan.targets.some(t => t.isLocal && t.platform !== "win32")) {
      try { deps.switchGuard?.check(); }
      catch (error) {
        if (!allowWaitIdle || (error as { status?: number }).status !== 409) throw error;
        waiting = true;
      }
    }
    const desktopOnly = plan.targets.every(t => t.platform === "win32");
    stages = desktopOnly
      ? updateStageList(stages, "backend", "succeeded", nowIso, "仅更新 Windows 桌面，无需切换后台")
      : updateStageList(stages, "backend", waiting ? "queued_wait_idle" : "running", nowIso, waiting ? "等待内核空闲" : "正在拉起独立更新器");
    if (desktopHandoff?.required) stages = updateStageList(stages, "desktop", "pending", nowIso, "等待桌面端换包垫片接力");
    const initialJob: FleetUpgradeJob = {
      jobId, planDigest: plan.planDigest, targetVersion: input.targetVersion, previousVersion: plan.currentVersion,
      status: waiting && !desktopHandoff ? "queued_wait_idle" : "running", currentStage: desktopOnly ? "desktop" : "backend", startedAt: nowIso, updatedAt: nowIso, stages,
      targets: plan.targets.map((t) => ({
        nodeId: t.nodeId, label: t.label, platform: t.platform, strategy: t.strategy,
        status: t.platform === "win32" ? "pending" : waiting && t.isLocal ? "queued_wait_idle" : "running",
        previousVersion: t.currentVersion, activeVersion: t.currentVersion, rolledBack: false,
        detail: t.platform === "win32" ? "等待 Windows 桌面端静默换包垫片接力" : "等待独立更新器启动",
      })),
    };
    if (desktopHandoff && input.desktopReceiptId) expectDesktopReceipt(initialJob, input.desktopReceiptId);
    upsertFleetJob(deps.dir, initialJob);

    const localTarget = plan.targets.find((t) => t.isLocal);
    if (localTarget && localTarget.platform !== "win32") {
      const abortLaunch = (detail: string) =>
        mergeFleetJobTarget(deps.dir, jobId, localTarget.nodeId, { status: "failed", detail }, {
          nowIso: (deps.now?.() ?? new Date()).toISOString(), error: detail, abortBeforeDispatch: true,
          stageUpdates: [{ stage: "backend", status: "failed", detail }],
        });
      if (localTarget.platform === "darwin" && !resolvedPaths.macAppSourcePath) {
        abortLaunch("Mac 升级必须提供 macAppSourcePath");
        throw httpError(400, "Mac 升级必须提供 macAppSourcePath");
      }
      const localConfig = configs.find((c) => c.isLocal);
      let nodePath: string, updaterScriptPath: string;
      try {
        nodePath = deps.resolveNodeBin?.() ?? resolveStableNodeBin();
        updaterScriptPath = resolveAndStageUpdaterScript({
          dataDir: deps.dir, jobId, targetVersion: input.targetVersion,
          wslCandidateDir: resolvedPaths.wslCandidateDir, macAppSourcePath: resolvedPaths.macAppSourcePath,
          customResolver: deps.resolveUpdaterScript,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const failedJob = abortLaunch(msg);
        if (!failedJob) throw err;
        return { ok: false, job: failedJob };
      }
      const jobFile = path.join(path.resolve(deps.dir), "upgrade", "jobs", `${jobId}.json`);
      const spec: UpdaterJobSpec = {
        jobId, nodeId: localTarget.nodeId, platform: localTarget.platform, dataDir: path.resolve(deps.dir),
        targetVersion: input.targetVersion, previousVersion: localTarget.currentVersion,
        healthUrl: resolveHealthUrl(deps.getBaseUrl(), localConfig?.baseUrl), nodeBin: nodePath,
        ...(resolvedPaths.wslCandidateDir ? { candidateDir: resolvedPaths.wslCandidateDir } : {}),
        ...(resolvedPaths.macAppSourcePath ? { sourceAppPath: resolvedPaths.macAppSourcePath } : {}),
      };
      let guard: Awaited<ReturnType<NonNullable<FleetOrchestratorDeps["switchGuard"]>["prepare"]>> | undefined;
      try {
        if (deps.switchGuard) {
          if (!fs.readFileSync(updaterScriptPath, "utf8").includes("switchGuardSocket"))
            throw Error("更新器不支持在切换前复核，升级已延后");
          guard = await deps.switchGuard.prepare(input.waitIdleTimeoutMs, allowWaitIdle);
          spec.waitIdleTimeoutMs = input.waitIdleTimeoutMs;
          spec.switchGuardSocket = guard.socketPath;
        }
        writeJsonAtomic(jobFile, spec);
        if (localTarget.platform === "wsl" || localTarget.platform === "linux") {
          const launch = await (deps.launchWslUpdater ?? launchWslDetachedUpdater)({ jobId, nodePath, updaterScriptPath, jobFile });
          mergeFleetJobTarget(deps.dir, jobId, localTarget.nodeId, { detail: `已拉起独立 unit ${launch.unitName}` }, { nowIso: (deps.now?.() ?? new Date()).toISOString() });
        } else if (localTarget.platform === "darwin") {
          await (deps.launchMacUpdater ?? launchMacDetachedUpdater)({ jobId, nodePath, updaterScriptPath, jobFile });
          mergeFleetJobTarget(deps.dir, jobId, localTarget.nodeId, { detail: "已拉起独立 Mac 原子换包更新器" }, { nowIso: (deps.now?.() ?? new Date()).toISOString() });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        guard?.close();
        console.warn("[fleet-upgrade] 拉起本机独立更新器失败:", err);
        const failedJob = abortLaunch("拉起本机独立更新器失败，" + msg);
        if (!failedJob) throw err;
        return { ok: false, job: failedJob };
      }
    }

    const remoteTargets = plan.targets.filter((t) => !t.isLocal && t.platform !== "win32");
    let unconfirmed = false;
    const REMOTE_DISPATCH_CONCURRENCY = 3;
    let nextRemoteIdx = 0;
    const workerCount = Math.min(REMOTE_DISPATCH_CONCURRENCY, remoteTargets.length);
    await Promise.allSettled(
      Array.from({ length: workerCount }, async () => {
        while (nextRemoteIdx < remoteTargets.length) {
          const remote = remoteTargets[nextRemoteIdx++]!;
          const cfg = configs.find((c) => c.nodeId === remote.nodeId);
          if (!cfg || !remote.ready) {
            mergeFleetJobTarget(
              deps.dir,
              jobId,
              remote.nodeId,
              { status: "failed", detail: remote.detail ?? "远端节点离线或不可达" },
              { error: remote.detail },
            );
            continue;
          }
          let sending = false;
          const remoteStartMs = Date.now();
          let remoteStage = "plan";
          try {
            if (deps.dispatchRemoteExecute) {
              // A dispatch refusal is final. Only a sent remote execute can lose its reply.
              remoteStage = "dispatch";
              await deps.dispatchRemoteExecute(cfg, { ...input, handoffId });
            } else if (ctx?.consumedGavel === true) {
              const client: FleetRemoteClient = deps.createRemoteClient
                ? deps.createRemoteClient(cfg)
                : new RemoteKernelClient(cfg.baseUrl, { token: cfg.token });
              const remoteMacSource = remote.platform === "darwin" ? input.macAppSourcePath : undefined;
              const planRes = await client.invokeCapability("fleet_upgrade_plan", {
                targetVersion: plan.targetVersion,
                targetNodes: ["local"],
                ...(remoteMacSource ? { macAppSourcePath: remoteMacSource } : {}),
              });
              let remotePlan = planRes.result as FleetUpgradePlan;
              let unreadyRemote = remotePlan.targets.find((t) => !t.ready);
              if (unreadyRemote) {
                remoteStage = "fallback_stage";
                try {
                  const retryPlanRes = await client.invokeCapability("fleet_upgrade_plan", {
                    targetVersion: plan.targetVersion,
                    targetNodes: ["local"],
                    fromReleaseFeed: true,
                    stageFromFeed: true,
                  });
                  remotePlan = retryPlanRes.result as FleetUpgradePlan;
                  unreadyRemote = remotePlan.targets.find((t) => !t.ready);
                } catch (retryErr) {
                  console.warn(
                    `[fleet-upgrade] 远端节点 ${remote.label} 从发布源兜底拉取失败 targetNode=${remote.nodeId} stage=${remoteStage} durationMs=${Date.now() - remoteStartMs}:`,
                    retryErr,
                  );
                }
              }
              if (unreadyRemote) {
                throw new Error(unreadyRemote.reason ?? unreadyRemote.detail ?? "远端节点未就绪");
              }
              if (!remotePlan.checksActiveWork) {
                throw new Error("远端不支持切换前复核在途工作，升级已延后。请等远端空闲后单独升级该设备");
              }
              const remoteExecInput: Record<string, unknown> = {
                handoffId, targetVersion: plan.targetVersion, waitIdleTimeoutMs: input.waitIdleTimeoutMs,
                planDigest: remotePlan.planDigest,
                targetNodes: ["local"],
                ...(remoteMacSource ? { macAppSourcePath: remoteMacSource } : {}),
              };
              let reply;
              remoteStage = "execute";
              try {
                sending = true;
                reply = await client.invokeCapability("fleet_upgrade_execute", remoteExecInput);
              } catch (execErr) {
                const e = execErr as { status?: number; code?: string; ticket?: { id?: string } };
                if (e?.status === 428 && e?.code === "GAVEL_REQUIRED" && e.ticket?.id) {
                  sending = false;
                  remoteStage = "confirm_gavel";
                  await client.confirmGavelTicket(e.ticket.id, { autoExecute: false }, { desktopUiAuthorized: true });
                  sending = true;
                  remoteStage = "execute_with_gavel";
                  reply = await client.withGavelTicket(e.ticket.id).invokeCapability("fleet_upgrade_execute", remoteExecInput);
                } else {
                  throw execErr;
                }
              }
              const result = reply.result as FleetUpgradeExecuteResult;
              if (result.job && result.job.jobId !== jobId) throw Error("远端返回的升级任务与本次不符，请核对远端进度");
              if (!result.ok || result.job?.status === "failed" || result.job?.status === "rolled_back") {
                const rolledBack = result.job?.status === "rolled_back";
                const detail = result.job?.error || (rolledBack ? "远端已回退" : "远端更新器未启动");
                mergeFleetJobTarget(deps.dir, jobId, remote.nodeId, {
                  status: rolledBack ? "rolled_back" : "failed", rolledBack, detail,
                }, { error: detail });
                continue;
              }
            }
            mergeFleetJobTarget(deps.dir, jobId, remote.nodeId, { detail: "已下发远端独立更新器" });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status = (err as { status?: number })?.status;
            if (sending && (!status || status === 408 || status >= 500)) {
              unconfirmed = true;
              mergeFleetJobTarget(deps.dir, jobId, remote.nodeId, { detail: "远端是否接手尚未确认，正在按原任务号核对" });
              continue;
            }
            console.warn(
              `[fleet-upgrade] 远端节点 ${remote.label} 调度失败 targetNode=${remote.nodeId} stage=${remoteStage} durationMs=${Date.now() - remoteStartMs}:`,
              err,
            );
            mergeFleetJobTarget(
              deps.dir,
              jobId,
              remote.nodeId,
              { status: "failed", detail: `远端调度失败: ${msg}` },
              { error: msg },
            );
          }
        }
      }),
    );

    const finalStore = readFleetJobStore(deps.dir, true);
    let finalJob = finalStore.activeJob?.jobId === jobId
      ? finalStore.activeJob
      : finalStore.history.find(h => h.jobId === jobId) ?? initialJob;
    // A desktop still waiting for this reply must not exit after another
    // target refused. Already launched kernels own their own results.
    const failure = finalJob.targets.find(t => t.status === "failed" || t.status === "rolled_back");
    if (desktopHandoff && (failure || unconfirmed)) {
      const desktop = finalJob.targets.find(t => t.platform === "win32" && t.status === "pending");
      if (desktop) {
        const detail = "其他节点升级未完成，已保留当前桌面";
        finalJob = mergeFleetJobTarget(deps.dir, jobId, desktop.nodeId, { status: "failed", detail },
          { error: finalJob.error ?? failure?.detail ?? detail, stageUpdates: [{ stage: "desktop", status: "failed", detail }] }) ?? finalJob;
      }
      return { ok: false, job: finalJob };
    }
    return { ok: !unconfirmed && finalJob.status !== "failed" && finalJob.status !== "rolled_back", job: finalJob, ...(desktopHandoff ? { desktopHandoff } : {}) };
  }
}
