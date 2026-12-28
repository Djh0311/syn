import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { claimWindowsDesktop, failWindowsDesktop, reportWindowsUpdaterStarted, type DesktopClaim } from "../../store/desktopUpgradeReceipt";
import * as api from "../../store/workbenchStore";
import {
  checkFleetReleaseFeed, clearUpgradeResume, executeFleetUpgrade, findJobInStatusResponse, loadFleetUpgradePlan, loadFleetUpgradeStatus,
  precheckWinDesktopHandoff, readUpgradeResume, saveUpgradeResume, summarizeFleetJobHealth, triggerWinDesktopHandoff,
  type FleetDesktopHandoff, type FleetUpgradeJob, type FleetUpgradePlanWithFeed, type FleetUpgradeStage,
  type FleetUpgradeStageState, type FleetUpgradeStatus, type FleetUpgradeStrategy,
} from "../../store/upgradeResume";
import { AlertBanner } from "../../ui/AlertBanner";
import { Btn, Card, Dot, Tag, Bar, isMacDesktop, isWindowsDesktop } from "../../ui";

const STAGES: { stage: FleetUpgradeStage; label: string }[] = [
  { stage: "prepare", label: "构建与预检" },
  { stage: "authorize", label: "确认授权" },
  { stage: "backend", label: "后端平滑切换" },
  { stage: "desktop", label: "桌面端换包重连" },
  { stage: "verify", label: "双机体检回执" },
];

const STRATEGY_LABEL: Record<FleetUpgradeStrategy, string> = {
  "wsl-systemd-detached": "WSL 后台平滑升级",
  "win-delta-handoff": "Windows 快速替换",
  "win-full-installer": "Windows 完整安装",
  "mac-app-atomic": "Mac 一键替换",
};

const STATUS_DOT: Record<FleetUpgradeStatus | "skipped", string> = {
  pending: "bg-muted-foreground/45",
  queued_wait_idle: "bg-warn animate-pulse",
  running: "bg-warn animate-pulse",
  succeeded: "bg-ok",
  rolled_back: "bg-warn",
  failed: "bg-destructive",
  skipped: "bg-muted-foreground/30",
};

const STATUS_TEXT: Record<FleetUpgradeStatus | "skipped", string> = {
  pending: "等待中",
  queued_wait_idle: "等待空闲切换",
  running: "进行中",
  succeeded: "已完成",
  rolled_back: "已回滚",
  failed: "失败",
  skipped: "已跳过",
};

function resolveStageState(job: FleetUpgradeJob | null, stage: FleetUpgradeStage): FleetUpgradeStageState {
  if (!job) return { stage, status: "pending" };
  const raw = Array.isArray(job.stages)
    ? job.stages.find((s) => s.stage === stage)
    : job.stages?.[stage];
  if (raw) return raw;
  const curIdx = STAGES.findIndex((s) => s.stage === job.currentStage);
  const idx = STAGES.findIndex((s) => s.stage === stage);
  if (idx < curIdx) return { stage, status: "succeeded" };
  if (idx === curIdx) return { stage, status: job.status };
  return { stage, status: "pending" };
}

function targetStatusInfo(
  ready: boolean,
  reason: string | undefined,
  result: FleetUpgradeJob["targets"][number] | undefined,
) {
  if (!result) return { label: ready ? "就绪" : reason || "未就绪", cls: ready ? "text-ok" : "text-warn" };
  if (result.rolledBack) return { label: "已自动回滚", cls: "text-warn" };
  if (result.doctorHealthy === true) return { label: "体检通过", cls: "text-ok" };
  if (result.doctorHealthy === false) return { label: "体检异常", cls: "text-destructive" };
  return { label: STATUS_TEXT[result.status], cls: result.status === "succeeded" ? "text-ok" : result.status === "failed" ? "text-destructive" : undefined };
}

export function FleetUpgradeCard({
  nodeId,
  pollIntervalMs = 1500,
}: {
  nodeId: string;
  pollIntervalMs?: number;
}) {
  const node = api.useWorkbench((s) => s.nodes[nodeId]);
  const online = node?.status === "online";
  const [plan, setPlan] = useState<FleetUpgradePlanWithFeed | null>(null);
  const [job, setJob] = useState<FleetUpgradeJob | null>(null);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [feedStep, setFeedStep] = useState<"" | "checking" | "staging" | "planning">("");
  const [showInlineConfirm, setShowInlineConfirm] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notifiedJobRef = useRef<string | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const notifyTerminalJob = useCallback((nextJob: FleetUpgradeJob) => {
    const key = `${nextJob.jobId}:${nextJob.status}`;
    if (notifiedJobRef.current === key) return;
    notifiedJobRef.current = key;
    const summary = summarizeFleetJobHealth(nextJob);
    if (nextJob.status === "succeeded") toast.success(`双机升级完成：${summary}`);
    else if (nextJob.status === "rolled_back" || nextJob.targets.some((t) => t.rolledBack)) {
      toast.warning(`双机升级已触发自动回滚：${summary}`);
    } else if (nextJob.status === "failed") {
      toast.error(`双机升级失败：${nextJob.error || summary}`);
    }
  }, []);

  const schedulePoll = useCallback(
    (targetJobId: string) => {
      stopPolling();
      pollTimer.current = setTimeout(async () => {
        if (!alive.current) return;
        try {
          const res = await loadFleetUpgradeStatus(nodeId, targetJobId);
          if (!alive.current) return;
          const nextJob = findJobInStatusResponse(res, targetJobId);
          if (nextJob) {
            setJob(nextJob);
            if (nextJob.status === "pending" || nextJob.status === "running" || nextJob.status === "queued_wait_idle") {
              schedulePoll(targetJobId);
            } else {
              notifyTerminalJob(nextJob);
            }
          } else {
            schedulePoll(targetJobId);
          }
        } catch (err) {
          if (alive.current) {
            console.warn("[FleetUpgradeCard] poll status failed:", err);
            schedulePoll(targetJobId);
          }
        }
      }, pollIntervalMs);
    },
    [nodeId, notifyTerminalJob, pollIntervalMs, stopPolling],
  );

  const refreshPlanAndStatus = useCallback(
    async (explicit = false) => {
      if (!online) return;
      setLoading(true);
      if (explicit) setError("");
      const [planRes, statusRes] = await Promise.allSettled([
        loadFleetUpgradePlan(nodeId),
        loadFleetUpgradeStatus(nodeId),
      ]);
      if (!alive.current) return;
      setLoading(false);

      if (planRes.status === "fulfilled") {
        setPlan(planRes.value);
        setUnsupported(false);
        setError("");
      } else if (explicit) {
        setError(api.errorLabel(planRes.reason));
      } else {
        setUnsupported(true);
      }

      if (statusRes.status === "fulfilled") {
        const latest = statusRes.value.activeJob ?? statusRes.value.history[0] ?? null;
        if (latest) {
          setJob(latest);
          if (latest.status === "pending" || latest.status === "running" || latest.status === "queued_wait_idle") {
            schedulePoll(latest.jobId);
          }
        }
      }
    },
    [nodeId, online, schedulePoll],
  );

  useEffect(() => {
    alive.current = true;
    setPlan(null);
    setJob(null);
    setError("");
    setUnsupported(false);
    void refreshPlanAndStatus(false);
    return () => {
      alive.current = false;
      stopPolling();
    };
  }, [refreshPlanAndStatus, stopPolling]);

  function readActiveViewSafely(): string | undefined {
    try { return globalThis.localStorage?.getItem("syn-ui:active-view") ?? undefined; } catch { return undefined; }
  }

  async function handleCheckFeedAndPrepare() {
    if (!online || loading || executing || Boolean(feedStep)) return;
    setError("");
    setShowInlineConfirm(false);
    setFeedStep("checking");
    try {
      let targetVersionHint: string | undefined;
      try {
        const feedRes = await checkFleetReleaseFeed(nodeId, { stage: false });
        if (!alive.current) return;
        targetVersionHint = feedRes.latestVersion;
      } catch (checkErr) {
        const msg = checkErr instanceof Error ? checkErr.message : String(checkErr);
        if (!/Unknown capability|404/i.test(msg)) {
          throw checkErr;
        }
      }

      setFeedStep("staging");
      const nextPlan = await loadFleetUpgradePlan(nodeId, {
        ...(targetVersionHint ? { targetVersion: targetVersionHint } : {}),
        fromReleaseFeed: true,
        stageFromFeed: true,
      });
      if (!alive.current) return;
      setFeedStep("planning");
      setPlan(nextPlan);
      setUnsupported(false);
      setShowInlineConfirm(true);
    } catch (err) {
      if (!alive.current) return;
      const msg = api.errorLabel(err);
      setError(msg);
      toast.error(msg);
    } finally {
      if (alive.current) setFeedStep("");
    }
  }

  async function handleExecute(waitForIdle = false) {
    if (!plan || executing || !online) return;
    setExecuting(true);
    setShowInlineConfirm(false);
    setError("");
    const hasLocalMac = isMacDesktop() || plan.targets.some((t) => t.isLocal && t.platform === "darwin");
    const handoffId = hasLocalMac ? crypto.randomUUID() : undefined;
    let claim: DesktopClaim | undefined;
    try {
      const plannedHandoff = (plan as FleetUpgradePlanWithFeed & { desktopHandoff?: FleetDesktopHandoff }).desktopHandoff;
      const receiptId = isWindowsDesktop() && plannedHandoff?.receiptRequired ? crypto.randomUUID() : undefined;
      if (receiptId && !plannedHandoff?.packageDir) {
        setError("没有找到 Windows 升级包，请先检查更新并下载");
        return;
      }
      if (plannedHandoff?.receiptRequired && plannedHandoff.nodeId && !isWindowsDesktop()) {
        setError("计划包含 Windows 桌面，请从 Windows 桌面发起，或只选择当前后台升级");
        return;
      }
      let precheckedKey: string | null = null;
      if (isWindowsDesktop() && plannedHandoff?.required && plannedHandoff.packageDir) {
        const pre = await precheckWinDesktopHandoff({
          packageDir: plannedHandoff.packageDir,
          installDir: plannedHandoff.installDir,
          targetVersion: plannedHandoff.targetVersion ?? plan.targetVersion,
        });
        if (!alive.current) return;
        if (!pre || !pre.ok) {
          const msg = pre ? pre.errors.join("；") || "Windows 换包前置预检未通过，已取消本次升级" : "当前桌面端暂不支持静默换包移交";
          setError(msg);
          toast.error(msg);
          return;
        }
        precheckedKey = `${plannedHandoff.packageDir}\0${plannedHandoff.installDir ?? ""}`;
      }

      if (hasLocalMac) {
        const state = api.useWorkbench.getState();
        saveUpgradeResume({
          jobId: `fleet-${handoffId}`,
          nodeId,
          targetVersion: plan.targetVersion,
          selectedNodeId: state.selected?.nodeId,
          selectedThreadId: state.selected?.threadId,
          page: readActiveViewSafely(),
        });
      }

      const res = await executeFleetUpgrade(
        nodeId,
        {
          targetVersion: plan.targetVersion,
          planDigest: plan.planDigest,
          ...(waitForIdle ? { waitIdleTimeoutMs: 24 * 60 * 60_000 } : {}),
          ...(handoffId && { handoffId }),
          ...(receiptId && { desktopReceiptId: receiptId }),
          ...(plannedHandoff?.packageDir ? { winDeltaPackageDir: plannedHandoff.packageDir } : {}),
        },
        { seamlessGavel: true },
      );
      if (!res.ok || res.job.status === "failed" || res.job.status === "rolled_back") {
        if (handoffId && readUpgradeResume()?.jobId === "fleet-" + handoffId) clearUpgradeResume();
        if (!alive.current) return;
        setJob(res.job);
        const message = res.job.error || "升级未完成，已保留当前窗口";
        setError(message);
        if (res.job.status === "pending" || res.job.status === "running" || res.job.status === "queued_wait_idle") {
          toast.error(message);
          schedulePoll(res.job.jobId);
        } else notifyTerminalJob(res.job);
        return;
      }
      if (receiptId && res.desktopHandoff?.receiptRequired) claim = { nodeId, jobId: res.job.jobId, receiptId };
      if (!alive.current) return failWindowsDesktop(claim);
      if (hasLocalMac) {
        const state = api.useWorkbench.getState();
        saveUpgradeResume({
          jobId: res.job.jobId,
          nodeId,
          targetVersion: res.job.targetVersion,
          selectedNodeId: state.selected?.nodeId,
          selectedThreadId: state.selected?.threadId,
          page: readActiveViewSafely(),
        });
      }
      setJob(res.job);
      if (res.job.status === "pending" || res.job.status === "running" || res.job.status === "queued_wait_idle") schedulePoll(res.job.jobId);
      else notifyTerminalJob(res.job);

      if (res.desktopHandoff?.required && isWindowsDesktop()) {
        const state = api.useWorkbench.getState();
        const targetVersion = res.desktopHandoff.targetVersion ?? res.job.targetVersion;
        const pkgDir = res.desktopHandoff.packageDir ?? "";
        saveUpgradeResume({
          jobId: res.job.jobId, nodeId, targetVersion,
          selectedNodeId: state.selected?.nodeId, selectedThreadId: state.selected?.threadId, page: readActiveViewSafely(),
        });

        const curKey = `${pkgDir}\0${res.desktopHandoff.installDir ?? ""}`;
        if (precheckedKey !== curKey) {
          const precheck = await precheckWinDesktopHandoff({
            packageDir: pkgDir, installDir: res.desktopHandoff.installDir, targetVersion,
          });
          if (!alive.current) return failWindowsDesktop(claim);
          if (!precheck || !precheck.ok) {
            if (await failWindowsDesktop(claim)) clearUpgradeResume();
            const msg = precheck ? precheck.errors.join("；") || "Windows 换包预检未通过，已中止退出" : "当前桌面端暂不支持静默换包移交";
            setError(msg);
            toast.error(msg);
            return;
          }
        }

        if (claim) {
          await claimWindowsDesktop(
            claim,
            res.job,
            () => alive.current,
            { waitIdleTimeoutMs: waitForIdle ? 24 * 60 * 60_000 : undefined },
          );
          if (!alive.current) return failWindowsDesktop(claim);
        }
        const handoff = await triggerWinDesktopHandoff({
          ...(claim && { fleetJobId: claim.jobId }),
          packageDir: pkgDir, installDir: res.desktopHandoff.installDir, targetVersion, relaunchAfter: res.desktopHandoff.relaunchAfter ?? true,
        });
        if (!handoff || !handoff.ok) {
          const reported = await failWindowsDesktop(claim);
          if (!alive.current) return;
          if (reported) clearUpgradeResume();
          const msg = handoff?.error || "启动 Windows 更新垫片失败，已保留当前窗口";
          setError(msg);
          toast.error(msg);
          return;
        }
        if (claim) await reportWindowsUpdaterStarted(claim);
        claim = undefined;
        if (alive.current) toast.info("正在切换桌面端，3–5 秒后自动重连并恢复当前对话…");
      }
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      // An expired or duplicate claim must never cancel the real owner.
      if (claim && status !== 409) await failWindowsDesktop(claim);
      // A dropped connection may mean the old Mac kernel already exited. Keep
      // the receipt in that case, but discard a definitively rejected request.
      if (handoffId && status && status >= 400 && status < 500 &&
          readUpgradeResume()?.jobId === `fleet-${handoffId}`) clearUpgradeResume();
      if (!alive.current) return;
      const msg = api.errorLabel(err);
      setError(msg);
      toast.error(msg);
    } finally {
      if (alive.current) setExecuting(false);
    }
  }

  if (unsupported && !plan && !job) return null;

  const jobRunning = job?.status === "pending" || job?.status === "running" || job?.status === "queued_wait_idle";
  const cannotExecute = Boolean(plan && (
    (plan.targets.length > 0 && plan.targets.every(t => !t.ready)) ||
    (plan.desktopHandoff?.receiptRequired && !plan.desktopHandoff.packageDir)
  ));
  const completedCount = STAGES.filter(({ stage }) => resolveStageState(job, stage).status === "succeeded").length;
  const rolledBackAny = Boolean(job && (job.status === "rolled_back" || job.targets.some((t) => t.rolledBack)));

  return (
    <Card className="space-y-3 p-4 text-xs" data-testid="fleet-upgrade-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-medium">双机无痕一键升级</h3>
            {plan && (
              <span data-testid="fleet-upgrade-version-tag">
                <Tag>{plan.currentVersion} → {plan.targetVersion}</Tag>
              </span>
            )}
            {job && (
              <span data-testid="fleet-upgrade-job-status">
                <Tag className={job.status === "succeeded" ? "text-ok" : rolledBackAny ? "text-warn" : job.status === "failed" ? "text-destructive" : undefined}>
                  <Dot c={STATUS_DOT[job.status]} />
                  {STATUS_TEXT[job.status]}
                </Tag>
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {plan ? plan.gavelSummary : "一次确认即可协调 WSL / Mac 后台升级与 Windows 自动换包重连"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Btn size="xs" variant="outline" loading={loading} disabled={!online || executing || jobRunning || Boolean(feedStep)} onClick={() => void refreshPlanAndStatus(true)}>
            刷新预检
          </Btn>
          <Btn
            size="xs"
            variant="outline"
            data-testid="fleet-upgrade-check-feed-btn"
            loading={Boolean(feedStep)}
            disabled={!online || executing || jobRunning || Boolean(feedStep)}
            title="从固定发布源检查最新版本、拉取校验包并生成升级计划"
            onClick={() => void handleCheckFeedAndPrepare()}
          >
            检查并一键升级
          </Btn>
          {plan?.targets.some(t => t.platform !== "win32") && (
            <Btn
              size="xs"
              variant="outline"
              data-testid="fleet-upgrade-wait-idle-btn"
              disabled={!online || executing || jobRunning || cannotExecute || Boolean(feedStep)}
              onClick={() => void handleExecute(true)}
            >
              等待后台空闲后升级（最多 24 小时）
            </Btn>
          )}
          <Btn
            size="xs"
            variant="solid"
            data-testid="fleet-upgrade-execute-btn"
            loading={executing || jobRunning}
            disabled={!online || !plan || executing || jobRunning || cannotExecute || Boolean(feedStep)}
            title={plan ? `确认后将双机升级至 ${plan.targetVersion}` : "等待读取双机升级计划"}
            onClick={() => void handleExecute()}
          >
            一键升级双机
          </Btn>
        </div>
      </div>

      {feedStep && (
        <div className="rounded-md border bg-background/60 px-3 py-2 text-[11px] text-muted-foreground" data-testid="fleet-upgrade-feed-progress">
          {{
            checking: "1/3 检查更新：正在查询最新版本信息…",
            staging: "2/3 下载安装包：正在下载缺失产物并校验完整性…",
            planning: "3/3 生成升级计划：正在汇总双机版本与切换策略…",
          }[feedStep]}
        </div>
      )}

      {showInlineConfirm && plan && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3" data-testid="fleet-upgrade-inline-confirm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              确认双机无痕升级：{plan.currentVersion} → {plan.targetVersion}
            </span>
            {plan.releaseFeed && (
              <Tag className="text-ok">
                {plan.releaseFeed.source === "local-mirror"
                  ? "本地安装包已校验"
                  : plan.releaseFeed.source === "ssh-tailscale"
                    ? `内网穿透通道 (${plan.releaseFeed.resolvedHost})`
                    : `直连 (${plan.releaseFeed.resolvedHost})`} · 文件校验通过
              </Tag>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            涉及节点：{plan.targets.map((t) => `${t.label}（${STRATEGY_LABEL[t.strategy] ?? t.strategy}）`).join(" + ")}
          </p>
          <p className="text-[11px] text-muted-foreground">
            预计耗时约 20–45 秒；执行前已保存 5 分钟自动恢复记录，桌面端重启后将自动恢复当前页面与对话并回执体检结果。
          </p>
          <div className="flex items-center justify-end gap-2">
            <Btn size="xs" variant="ghost" data-testid="fleet-upgrade-cancel-confirm-btn" onClick={() => setShowInlineConfirm(false)}>
              取消
            </Btn>
            <Btn
              size="xs"
              variant="solid"
              data-testid="fleet-upgrade-confirm-execute-btn"
              loading={executing}
              disabled={!online || executing || jobRunning || cannotExecute}
              onClick={() => void handleExecute()}
            >
              确认并开始升级
            </Btn>
          </div>
        </div>
      )}

      {error && <AlertBanner variant="error" compact data-testid="fleet-upgrade-error">{error}</AlertBanner>}
      {plan && plan.warnings.length > 0 && (
        <AlertBanner variant="warning" compact data-testid="fleet-upgrade-warnings">
          {plan.warnings.join("；")}
        </AlertBanner>
      )}
      {rolledBackAny && (
        <AlertBanner variant="warning" compact data-testid="fleet-upgrade-rollback-banner">
          检测到节点健康检查未通过，已自动回滚至上一稳定版本（{job?.previousVersion ?? plan?.currentVersion ?? "原版本"}）。
        </AlertBanner>
      )}

      <div className="space-y-1.5" data-testid="fleet-upgrade-stages">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>升级阶段进度</span>
          <span className="num">{completedCount}/{STAGES.length}</span>
        </div>
        <Bar
          pct={Math.round((completedCount / STAGES.length) * 100)}
          c={rolledBackAny ? "bg-warn" : job?.status === "failed" ? "bg-destructive" : "bg-ok"}
        />
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
          {STAGES.map(({ stage, label }, idx) => {
            const st = resolveStageState(job, stage);
            return (
              <div
                key={stage}
                data-testid={`fleet-stage-${stage}`}
                data-stage-status={st.status}
                className="flex items-center gap-1.5 rounded-md border bg-background/50 px-2 py-1.5"
              >
                <Dot c={STATUS_DOT[st.status]} />
                <span className="min-w-0 truncate text-[11px]">{idx + 1}. {label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {((plan?.targets.length ?? 0) > 0 || (job?.targets.length ?? 0) > 0) && (
        <div className="space-y-1.5" data-testid="fleet-upgrade-targets">
          {(plan?.targets.length ? plan.targets : (job?.targets ?? []).map((t) => ({
            nodeId: t.nodeId,
            label: t.label,
            platform: t.platform,
            strategy: t.strategy ?? ("wsl-systemd-detached" as FleetUpgradeStrategy),
            currentVersion: t.previousVersion,
            targetVersion: t.activeVersion ?? job?.targetVersion ?? "",
            ready: true,
            reason: undefined,
          }))).map((target) => {
            const result = job?.targets.find((r) => r.nodeId === target.nodeId);
            const fromVer = result?.previousVersion ?? target.currentVersion ?? "未知";
            const toVer = result?.activeVersion ?? target.targetVersion;
            const unreadyText = target.reason ?? ("detail" in target ? target.detail : undefined);
            const badge = targetStatusInfo(target.ready, unreadyText, result);
            return (
              <div
                key={target.nodeId}
                data-testid={`fleet-target-${target.nodeId}`}
                className="flex flex-wrap items-center gap-2 border-t pt-2"
              >
                <Dot c={result ? STATUS_DOT[result.status] : target.ready ? "bg-ok" : "bg-warn"} />
                <span className="font-medium">{target.label}</span>
                <span className="num text-muted-foreground">{fromVer} → {toVer}</span>
                <Tag>{STRATEGY_LABEL[target.strategy] ?? target.strategy}</Tag>
                <Tag className={badge.cls}>{badge.label}</Tag>
                {(result?.doctorSummary || result?.detail || (!result && unreadyText)) && (
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                    {result?.doctorSummary ?? result?.detail ?? unreadyText}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
