import { isReadOnlyMachine } from "../config";
import * as P from "../../shared/protocol";
import { formatRenewalCountdown, isQuotaQueryOnlyMessage } from "../../shared/alertRules";
import { redactSecrets } from "../../shared/redaction";
import { normalizeTaskExitStatus } from "../../shared/taskExitCode";
import { opsContext, readOps } from "../modules/machines";
import type { KernelContext } from "../modules/context";
import { notificationPolicy, ownerDecision, staleNotification, AlertStateStore, computeAlertFingerprint, type ObservedNodeAlert } from "./alertStateStore";

function sanitizeAlertIdPart(raw: string): string {
  return raw.replace(/[/\\?#\s]+/g, "_");
}

async function withAlertSourceTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}探活超时（>${timeoutMs}ms）`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const isQuotaQueryOnlyFailure = isQuotaQueryOnlyMessage;

const WINDOWS_HOST_JUNK_TASK_RE =
  /RazerCortex|Razer(?:Central|Synapse)|OneDrive|UUYCInstall|Adobe(?:GC|Update|Acrobat)|NvTmRep|Nvidia(?:App|Container|WebHelper)|Dropbox|iCloud|LogiOptions|360(?:Safe|Tray)|BaiduNetdisk|Sogou|Xunlei/i;

function isNonFaultInformationalNotification(n: P.NotificationRecord): boolean {
  if (n.dedupKey?.startsWith("evolution:brief:")) return true;
  if (/3日项目演进简报|项目演进简报|交互打磨建议/.test(n.title)) return true;
  return false;
}

export function stabilizeFingerprintText(raw: string): string {
  return raw
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>")
    .replace(/已超(?:过)?\s*\d+(?:\.\d+)?\s*(?:天|小时|分钟|秒)/g, "已超时")
    .replace(/已(?:过期|逾期)\s*\d+\s*天|\d+\s*天后到期/g, "到期状态")
    .replace(/剩余\s*-?\d+(?:\.\d+)?\s*天/g, "临期")
    .replace(/(?:已用|使用率)\s*\d+(?:\.\d+)?%/g, "使用率超阈值")
    .replace(/约?\s*\d+(?:\.\d+)?\s*(?:天|小时|分钟|秒)(?:前)?/g, "<时长>")
    .replace(/\s+/g, " ")
    .trim();
}

function describeKbSyncAlert(kbStatus: P.KbSyncStatus): { title: string; summary: string } {
  if (kbStatus.lastPublish?.status === "failed" || kbStatus.state === "publish_failed") {
    return {
      title: "知识库主本写入失败",
      summary: kbStatus.lastPublish?.detail?.trim() || kbStatus.summary?.trim() || "远端知识库主本当前无法写入",
    };
  }
  if (kbStatus.state === "dirty_working_tree" || kbStatus.state === "ff_blocked_by_local_changes") {
    return {
      title: "知识库本地镜像有未同步改动",
      summary: kbStatus.summary?.trim() || "本机知识库镜像存在脏文件或未合并改动，请检查处理",
    };
  }
  if (kbStatus.state === "diverged") {
    return {
      title: "知识库镜像与主本分叉",
      summary: kbStatus.summary?.trim() || "本机知识库镜像与远端知识主本存在分叉，请核对",
    };
  }
  const circuitOpen = Boolean(
    kbStatus.primary?.circuitOpenUntil && Date.parse(kbStatus.primary.circuitOpenUntil) > Date.now(),
  );
  if (kbStatus.state === "fetch_failed" || circuitOpen || kbStatus.primary?.reachable === false) {
    return {
      title: "知识库主本离线不可达",
      summary: kbStatus.summary?.trim() || "远端知识库主本当前离线或不可达",
    };
  }
  if (kbStatus.state === "local_ahead_unpublished") {
    return {
      title: "知识库本地提交尚未同步主本",
      summary: kbStatus.summary?.trim() || "存在未推送到远端知识主本的本地提交",
    };
  }
  return {
    title: "知识库同步状态异常",
    summary: kbStatus.summary?.trim() || "知识库同步健康检查未通过",
  };
}

const MISSED_JOB_LABELS: Record<P.MissedJobAlert["job"], string> = {
  backup_daily: "每日备份",
  daily_refresh_0800: "每天 08:00 刷新",
  sunday_health: "周日体检",
  intel_radar: "情报雷达",
};

function normalizeTaskKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.(?:timer|service|plist)$/i, "")
    .replace(/\s+/g, " ");
}

function deduplicateObservedDeviceVsScheduleAlerts(observed: ObservedNodeAlert[]): ObservedNodeAlert[] {
  const scheduleIndexByMachineTarget = new Map<string, number>();
  for (let i = 0; i < observed.length; i++) {
    const item = observed[i]!;
    if (item.source === "schedules" && item.payload && typeof item.payload.machine === "string") {
      const name = item.title.replace(/\s+执行失败$/, "");
      scheduleIndexByMachineTarget.set(`${item.payload.machine}\0${normalizeTaskKey(name)}`, i);
    } else if (item.id.startsWith("ops:schedule:")) {
      const rest = item.id.slice("ops:schedule:".length);
      const sep = rest.indexOf(":");
      if (sep >= 0) {
        const machine = rest.slice(0, sep);
        const m = new RegExp(`^${machine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+定时任务\\s+(.+?)\\s+异常`).exec(
          item.title,
        );
        const task = m?.[1] ?? rest.slice(sep + 1).split(":").at(-1) ?? "";
        if (task) scheduleIndexByMachineTarget.set(`${machine}\0${normalizeTaskKey(task)}`, i);
      }
    }
  }
  if (scheduleIndexByMachineTarget.size === 0) return observed;

  const out: ObservedNodeAlert[] = [];
  for (const item of observed) {
    if (!item.id.startsWith("ops:device:")) {
      out.push(item);
      continue;
    }
    const machine = item.id.slice("ops:device:".length);
    const colonIdx = item.summary.indexOf("：");
    if (colonIdx < 0) {
      out.push(item);
      continue;
    }
    const prefix = item.summary.slice(0, colonIdx);
    const clauses = item.summary
      .slice(colonIdx + 1)
      .split("，")
      .map((s) => s.trim())
      .filter(Boolean);
    const kept: string[] = [];
    for (const clause of clauses) {
      const schedM = /^定时任务\s+(.+?)(?:\s+(?:上次非零退出|异常|失败|执行失败|超时|未运行)|\s*[（(]|$)/.exec(clause);
      const unitM = /(?:^|[:：\s])([a-zA-Z0-9_.@-]+\.(?:service|timer|plist))\b/.exec(clause);
      const rawTarget = schedM?.[1] ?? unitM?.[1];
      const matchedIdx = rawTarget
        ? scheduleIndexByMachineTarget.get(`${machine}\0${normalizeTaskKey(rawTarget)}`)
        : undefined;
      if (matchedIdx !== undefined) {
        const target = observed[matchedIdx]!;
        const mergedFrom = Array.isArray(target.payload?.mergedFrom)
          ? [...(target.payload!.mergedFrom as string[]), item.id]
          : [item.id];
        target.payload = { ...(target.payload ?? {}), mergedFrom: [...new Set(mergedFrom)] };
        if (!target.summary.includes(item.id)) {
          target.summary = `${target.summary}（来源合并：${item.id}）`;
        }
        continue;
      }
      if (!kept.includes(clause)) kept.push(clause);
    }
    if (kept.length > 0) {
      const nextMsg = `${prefix}：${kept.join("，")}`;
      out.push({ ...item, title: nextMsg, summary: nextMsg });
    }
  }
  return out;
}

export async function evaluateUnifiedAlerts(ctx: KernelContext, now = Date.now()): Promise<P.UnifiedAlertsResponse> {
  const store = new AlertStateStore(ctx.dir);
  const nodeId = ctx.machine.machineId;
  const nowIso = new Date(now).toISOString();
  const observed: ObservedNodeAlert[] = [];
  const failedSources = new Set<string>();
  const sourceErrors: P.AlertSourceError[] = [];

  const recordSourceError = (source: string, error: unknown) => {
    failedSources.add(source);
    const message = error instanceof Error && error.message ? error.message : `${source} 探活失败`;
    sourceErrors.push({ source, message, at: nowIso });
  };

  // 1 & 1b. Account OAuth availability + MCP OAuth authorization expiry run concurrently so MCP checks add 0ms serial latency!
  const controlWithStrict = ctx.control as typeof ctx.control & {
    listPassiveAccountsForReconcileStrict?: () => ReturnType<typeof ctx.control.listPassiveAccountsForReconcile>;
  };
  const accountPromise = (async () => {
    const passiveAccounts =
      typeof controlWithStrict.listPassiveAccountsForReconcileStrict === "function"
        ? await controlWithStrict.listPassiveAccountsForReconcileStrict()
        : await ctx.control.listPassiveAccountsForReconcile();
    return passiveAccounts;
  })();

  const mcpPromise =
    typeof ctx.listGatewayConnections === "function"
      ? withAlertSourceTimeout(ctx.listGatewayConnections(), 150, "MCP 网关连接")
      : null;

  const opsPromise = (async () => {
    if (!ctx.healthy("machines")) {
      throw Error("运维监控模块暂不可用");
    }
    const opsCtx = opsContext(ctx);
    return (await readOps(opsCtx, new URL("http://127.0.0.1/api/ops/alerts"))) as P.OpsAlerts;
  })();

  const [accountSettled, mcpSettled, opsSettled] = await Promise.allSettled([
    accountPromise,
    mcpPromise ?? Promise.resolve(null),
    opsPromise,
  ]);

  if (accountSettled.status === "fulfilled") {
    for (const acc of accountSettled.value) {
      const state = String(acc.state ?? "");
      if (state === "needsLogin" || state === "lapsed" || state === "relogin_required") {
        const id = `account:${sanitizeAlertIdPart(acc.provider)}:${sanitizeAlertIdPart(acc.accountId)}`;
        const title = `${acc.provider} 账号需要重新登录（${acc.accountId}）`;
        const summary = "OAuth 刷新令牌已失效，无法继续调用模型，请点击重新登录。";
        observed.push({
          id,
          nodeId,
          source: "account",
          severity: "critical",
          title,
          summary,
          fingerprint: computeAlertFingerprint({ source: "account", title, summary: `${state}:${summary}` }),
          payload: { agent: acc.provider, email: acc.accountId, state },
        });
      }
    }
  } else {
    recordSourceError("account", accountSettled.reason);
  }

  // 1b. MCP OAuth authorization expiry (ONLY previously-authorized OAuth services; never unconfigured services; 0 Feishu push)
  if (mcpPromise !== null) {
    if (mcpSettled.status === "fulfilled") {
      const rawConns = mcpSettled.value;
      for (const raw of Array.isArray(rawConns) ? rawConns : []) {
        if (!raw || typeof raw !== "object") continue;
        const conn = raw as Omit<Partial<P.GatewayMcpConnection>, "status" | "detail"> & {
          status?: string;
          detail?: string | null;
        };
        if (conn.enabled !== true || conn.authType !== "oauth") continue;
        const serviceId =
          (typeof conn.id === "string" && conn.id.trim()) ||
          (typeof conn.name === "string" && conn.name.trim()) ||
          "";
        const status = typeof conn.status === "string" ? conn.status : "";
        if (!serviceId || status === "connected" || status === "authorized_idle" || status === "disabled") {
          continue;
        }
        const detailText = `${typeof conn.detail === "string" ? conn.detail : ""} ${typeof conn.lastError === "string" ? conn.lastError : ""}`.trim();
        const hasExplicitExpiryError = /invalid_grant|expired|revoked|过期|失效/i.test(detailText);
        const hasCheckedNeedsAuthSignal = Boolean(
          typeof conn.lastCheckedAt === "string" &&
            conn.lastCheckedAt.trim() &&
            /invalid_grant|expired|过期|失效|需要授权|authorization required/i.test(detailText),
        );
        const isNeedsAuthStatus = status === "needs_auth" || status === "needs_login";
        const isExpired =
          conn.authExpired === true ||
          (isNeedsAuthStatus &&
            conn.hadAuthHistory !== false &&
            (conn.hadAuthHistory === true || hasExplicitExpiryError || hasCheckedNeedsAuthSignal));
        if (!isExpired) continue;

        const serviceName = (typeof conn.name === "string" && conn.name.trim()) || serviceId;
        const rawReason = [conn.lastError, conn.detail].find(
          (v): v is string => typeof v === "string" && Boolean(v.trim()) && v.trim() !== "需要授权",
        );
        const cleanReason = rawReason ? redactSecrets(rawReason.trim()).slice(0, 180) : undefined;
        const id = `mcp_auth:${sanitizeAlertIdPart(serviceId)}`;
        const title = `MCP 服务「${serviceName}」授权已过期`;
        const summary = cleanReason
          ? `网页 OAuth 授权已失效（${cleanReason}），对话中暂无法调用该 MCP 服务，请点击一键重新授权。`
          : "网页 OAuth 授权已失效，对话中暂无法调用该 MCP 服务，请点击一键重新授权。";
        observed.push({
          id,
          nodeId,
          source: "mcp_auth",
          severity: "critical",
          title,
          summary,
          fingerprint: computeAlertFingerprint({
            source: "mcp_auth",
            title,
            summary: stabilizeFingerprintText(summary),
          }),
          payload: {
            kind: "mcp_auth",
            serviceId,
            serviceName,
            ...(cleanReason ? { detail: cleanReason } : {}),
          },
        });
      }
    } else {
      recordSourceError("mcp_auth", mcpSettled.reason);
    }
  }

  // 1c. Direct CLI login expiry (0ms synchronous memory snapshot from cliAuthWatch; never spawns on /api/inbox; 0 Feishu push)
  try {
    const cliAlerts = ctx.listCliAuthAlerts?.() ?? [];
    for (const cliAlert of cliAlerts) {
      observed.push({
        ...cliAlert,
        nodeId,
        source: "cli_auth",
        severity: "critical",
      });
    }
  } catch (error) {
    recordSourceError("cli_auth", error);
  }

  // 2. Ops alerts & missed jobs (machine health, backup, certs, monitoring)
  const coveredJobs = new Set<string>();
  const coveredScheduleIds = new Set<string>();
  try {
    if (opsSettled.status === "rejected") {
      throw opsSettled.reason;
    }
    const opsPayload = opsSettled.value;
    for (const alert of opsPayload.alerts ?? []) {
      if (isQuotaQueryOnlyFailure(alert.message)) continue;
      if (alert.alertKey.startsWith("schedule:") && WINDOWS_HOST_JUNK_TASK_RE.test(alert.message)) continue;
      if (alert.alertKey.startsWith("job:")) {
        coveredJobs.add(alert.alertKey.slice("job:".length));
      } else if (alert.alertKey.startsWith("schedule:")) {
        const rest = alert.alertKey.slice("schedule:".length);
        const sep = rest.indexOf(":");
        if (sep >= 0) coveredScheduleIds.add(rest.slice(sep + 1));
      }
      const severity: P.UnifiedAlertSeverity = alert.severity === "crit" ? "critical" : "warn";
      const id = `ops:${sanitizeAlertIdPart(alert.alertKey)}`;
      observed.push({
        id,
        nodeId,
        source: "ops",
        severity,
        title: alert.message,
        summary: alert.message,
        fingerprint: computeAlertFingerprint({
          source: "ops",
          title: alert.alertKey,
          summary: `${severity}:${stabilizeFingerprintText(alert.message)}`,
        }),
        payload: { alertKey: alert.alertKey, sharedScope: alert.sharedScope },
      });
    }
    for (const job of opsPayload.missedJobs ?? []) {
      if (coveredJobs.has(job.job)) continue;
      const id = `missed:${sanitizeAlertIdPart(job.job)}`;
      const title = `${MISSED_JOB_LABELS[job.job] ?? job.job} 漏跑/失败`;
      const summary = job.reason;
      observed.push({
        id,
        nodeId,
        source: "ops",
        severity: "critical",
        title,
        summary,
        fingerprint: computeAlertFingerprint({
          source: "ops",
          title,
          summary: stabilizeFingerprintText(summary),
        }),
        payload: { job: job.job, lastRunAt: job.lastRunAt },
      });
    }
  } catch (error) {
    recordSourceError("ops", error);
  }

  // 3. Scheduled tasks (using L0 single-source normalizeTaskExitStatus — F-083!)
  try {
    if (!ctx.healthy("machines")) {
      throw Error("定时任务读模型暂不可用");
    }
    const opsCtx = opsContext(ctx);
    const schedules = (await readOps(opsCtx, new URL("http://127.0.0.1/api/ops/schedules"))) as P.UnifiedScheduleEntry[];
    for (const sched of Array.isArray(schedules) ? schedules : []) {
      if (coveredScheduleIds.has(sched.id)) continue;
      if (sched.source === "windows-task" && WINDOWS_HOST_JUNK_TASK_RE.test(sched.name)) continue;
      const norm = normalizeTaskExitStatus(sched);
      if (!norm.failed) continue;
      const id = `schedule:${sanitizeAlertIdPart(sched.id)}`;
      const title = `${sched.name} 执行失败`;
      const summary = [sched.machine, sched.source, norm.label].filter(Boolean).join(" · ");
      observed.push({
        id,
        nodeId,
        source: "schedules",
        severity: "critical",
        title,
        summary,
        fingerprint: computeAlertFingerprint({
          source: "schedules",
          title,
          summary: `${norm.exitCode ?? ""}:${norm.label}`,
        }),
        payload: { scheduleId: sched.id, machine: sched.machine, exitCode: norm.exitCode },
      });
    }
  } catch (error) {
    recordSourceError("schedules", error);
  }

  // 4. Renewals (ONLY genuinely urgent red/yellow/lowBalance/missingDate/critical anomaly; excluding 永久免费)
  const observedRenewalIds = new Set<string>();
  try {
    if (!ctx.healthy("workflows")) {
      throw Error("续费与工作流模块暂不可用");
    }
    if (ctx.readRenewals) {
      const renewals = await ctx.readRenewals();
      for (const item of renewals.items ?? []) {
        if ((item.method || "").trim() === "永久免费") continue;
        const hasCriticalAnomaly = Boolean(item.anomalies?.some((a) => a.severity === "critical"));
        const isUrgent =
          item.alertLevel === "red" ||
          item.alertLevel === "yellow" ||
          Boolean(item.lowBalance) ||
          Boolean(item.missingDate) ||
          hasCriticalAnomaly;
        if (!isUrgent) continue;
        observedRenewalIds.add(item.id);
        const severity: P.UnifiedAlertSeverity = item.alertLevel === "red" || hasCriticalAnomaly ? "critical" : "warn";
        const id = `renewal:${sanitizeAlertIdPart(item.id)}`;
        const countdown = formatRenewalCountdown(item);
        const title = `「${item.name}」${countdown}`;
        const summary = [item.category, item.costRaw, item.notes].filter(Boolean).join(" · ") || countdown;
        const urgencyBucket = item.lowBalance
          ? "low"
          : item.missingDate
            ? "missing"
            : item.daysUntil != null && item.daysUntil < 0
              ? "overdue"
              : "due";
        observed.push({
          id,
          nodeId,
          source: "renewal",
          severity,
          title,
          summary,
          fingerprint: computeAlertFingerprint({
            source: "renewal",
            title: item.name,
            summary: `${severity}:${item.alertLevel}:${item.nextDueDate}:${urgencyBucket}`,
          }),
          payload: { renewalId: item.id, alertLevel: item.alertLevel },
        });
      }
    }
  } catch (error) {
    recordSourceError("renewal", error);
  }

  // 5. KB sync status (§1.3: report honest root cause — mirror dirty / primary offline / publish failed)
  try {
    const kbStatus = ctx.memory?.getSyncStatus?.();
    if (kbStatus && (!kbStatus.healthy || kbStatus.lastPublish?.status === "failed")) {
      const id = "kb_sync:primary";
      const { title, summary } = describeKbSyncAlert(kbStatus);
      observed.push({
        id,
        nodeId,
        source: "kb_sync",
        severity: "critical",
        title,
        summary,
        fingerprint: computeAlertFingerprint({
          source: "kb_sync",
          title,
          summary: stabilizeFingerprintText(`${kbStatus.state}:${summary}`),
        }),
      });
    }
  } catch (error) {
    recordSourceError("kb_sync", error);
  }

  const policy = notificationPolicy(ctx.dir);
  // 6. Unresolved kernel notifications (deduplicated against renewal:* / evolution:* and filtered for non-fault noise)
  try {
    for (const n of ctx.db.notifications()) {
      if (n.resolved || ownerDecision(n)) continue;
      const key = n.dedupKey ?? "";
      const source = key.startsWith("kb_sync:") ? "kb_sync" : /^(ops|missed):/.test(key) ? "ops" : undefined;
      const scheduleId = key.startsWith("schedule-err:") ? key.slice(13) : undefined;
      const recoveredSchedule = scheduleId && ctx.db.schedules?.().some(s => s.scheduleId === scheduleId
        && s.lastOutcome === "ok" && Date.parse(s.lastRunAt ?? "") > Date.parse(n.createdAt));
      const recovered = policy.autoClearResolvedFaults && (recoveredSchedule || (source && !failedSources.has(source)
        && !observed.some(a => a.id === key || (source === "kb_sync" && a.source === source)
          || (key.startsWith("missed:") && a.id === "ops:job:" + key.slice(7)))));
      if (staleNotification(n, policy, now) || recovered) {
        if (!isReadOnlyMachine(ctx.dir) && ctx.db.updateNotification) {
          const notification = ctx.db.updateNotification(n.notificationId, { resolved: true });
          ctx.bus?.emit({ type: "notification-resolved", notification });
        }
        continue;
      }
      if (isQuotaQueryOnlyFailure(n.title) || isQuotaQueryOnlyFailure(n.message)) continue;
      if (isNonFaultInformationalNotification(n)) continue;
      if (n.dedupKey?.startsWith("renewal:") || n.dedupKey?.startsWith("evolution:alert:")) {
        if (!failedSources.has("renewal")) continue;
      }
      const severity: P.UnifiedAlertSeverity =
        n.level === "error" ? "critical" : n.level === "warn" ? "warn" : "info";
      const id = `notification:${sanitizeAlertIdPart(n.notificationId)}`;
      observed.push({
        id,
        nodeId,
        source: "notification",
        severity,
        title: n.title,
        summary: n.message,
        fingerprint: computeAlertFingerprint({
          source: "notification",
          title: stabilizeFingerprintText(n.title),
          summary: stabilizeFingerprintText(n.message),
        }),
        payload: {
          notificationId: n.notificationId,
          ...(n.threadId ? { threadId: n.threadId } : {}),
          ...(n.projectId ? { projectId: n.projectId } : {}),
        },
      });
    }
  } catch (error) {
    recordSourceError("notification", error);
  }

  const dedupedObserved = deduplicateObservedDeviceVsScheduleAlerts(observed);
  const alerts = store.reconcile(dedupedObserved, failedSources, now, policy)
    .filter(a => a.id !== "missed:sunday_health" && a.id !== "ops:job:sunday_health");
  return {
    alerts,
    sourceErrors,
    counts: {
      active: alerts.filter((a) => a.status === "active").length,
      acked: alerts.filter((a) => a.status === "acked").length,
      snoozed: alerts.filter((a) => a.status === "snoozed").length,
    },
    observedAt: nowIso,
    generatedAt: nowIso,
  };
}
