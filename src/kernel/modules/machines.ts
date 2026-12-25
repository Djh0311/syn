import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import { isReadOnlyMachine, loadRuntimeSettings, saveKernelNodes } from "../config";
import { isFeishuGloballyEnabled } from "../feishuEvents";
import { collectDefaultScanTargets, resolveUserEnvConfig } from "../userEnvConfig";
import { httpError } from "../db";
import { resolveTrustedInboundSource } from "../agent/userOriginPolicy";
import * as O from "../ops";
import { day, safePath } from "../ops/io";
import { memoryBill, releaseIdleMemory } from "../ops/memoryBill";
import { getResticBackupSummary } from "../ops/resticBackup";
import {
  assertG4CallActionArgs,
  executeClipHubQuery,
  executeG4Call,
  executeIntelRadarQuery,
  executeOpsBackupRun,
  executeOpsServiceAction,
} from "../ops/serviceActions";
import type { DomainRequest, KernelContext } from "./context";
import { defineDomain, OperationFailure } from "./domain";
import { createNodeService, readCapabilityCatalog, resolveLocalOpsMachine } from "./machinesNodes";
import {
  dispatchOps,
  invalidateOpsResponseCaches,
  opsContext,
  opsView,
  readOps,
  cloudComputeContext,
  readCloudTasks,
  scanFleetMachines,
  type OpsDeps,
} from "./machinesOpsRead";
import {
  deleteRemoteMachineWithSnapshot,
  readOpsCredentials,
  updateOpsConfigWithSnapshot,
  upsertRemoteMachineWithSnapshot,
} from "./settingsMcp";

export {
  createNodeService,
  opsContext,
  readCapabilityCatalog,
  readOps,
  resolveLocalOpsMachine,
  type OpsDeps,
};

/** Handle HTTP domain requests for `nodes` and `ops`. */
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { dir, bus, nodeConfigs, nodeStatus } = ctx;
  const { section, id, action, method, data, headers, recordConfigHash } = req;
  if (section === "ops") return handleOps(ctx, req);
  if (section === "nodes" && !action) {
    if (method === "GET" && id === "configs") {
      const trusted = Boolean(req.auth?.caller) && resolveTrustedInboundSource({
        caller: req.auth?.caller,
        headers: req.headers,
      }).canAuthorize === true;
      if (!trusted) throw httpError(403, "仅桌面端可读取节点凭据配置");
      return nodeConfigs();
    }
    if (method === "GET" && !id) return nodeStatus(nodeConfigs());
    if (method === "PUT" && !id) {
      if (headers["if-none-match"] === "*" && fs.existsSync(path.join(dir, "nodes.json")))
        throw httpError(412, "Machine table already initialized");
      const { nodes } = P.SaveKernelNodesRequest.parse(data);
      if (nodes.filter((n) => n.isLocal).length > 1) throw httpError(400, "Multiple local nodes");
      const configs = saveKernelNodes(dir, nodeConfigs(nodes));
      recordConfigHash();
      bus.emit({ type: "nodes-updated" });
      return nodeStatus(configs);
    }
    if (method === "DELETE" && id) {
      const configs = nodeConfigs();
      const target = configs.find((n) => n.nodeId === decodeURIComponent(id));
      if (!target) throw httpError(404, "Unknown node");
      if (target.isLocal) throw httpError(400, "Cannot delete local node");
      const remaining = saveKernelNodes(
        dir,
        configs.filter((n) => n !== target),
      );
      recordConfigHash();
      bus.emit({ type: "nodes-updated" });
      return nodeStatus(remaining);
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("machines", ["nodes", "ops"], handle, initOps);

async function runAuditedOpsAction<T>(
  ctx: KernelContext,
  req: DomainRequest,
  meta: {
    capabilityId: string;
    target: string;
    auditWrite: boolean;
    errorSummary: (msg: string) => string;
    errorParams: (durationMs: number) => Record<string, unknown>;
    auditFromResult: (res: T) => NonNullable<DomainRequest["auditMeta"]>;
  },
  exec: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const res = await exec();
    if (meta.auditWrite) {
      req.setAuditMeta?.(meta.auditFromResult(res));
    }
    return res;
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    if (meta.auditWrite) {
      const opts = req.current?.().options;
      const receipt = ctx.audit.record({
        capabilityId: meta.capabilityId,
        moduleId: "machines",
        caller: req.auth.caller,
        tokenId: req.auth.tokenId,
        summary: meta.errorSummary(msg),
        status: "error",
        target: meta.target,
        paramsPreview: meta.errorParams(Math.max(0, Date.now() - startedAt)),
        error: msg,
        gavelTicketId: opts?.gavelTicketId,
        idempotencyKey: opts?.idempotencyKey,
      });
      const saved = ctx.audit.get(receipt.auditId);
      if (saved) ctx.bus.emit({ type: "audit-recorded", record: saved });
    }
    const errObj = error as { status?: unknown; statusCode?: unknown; name?: unknown } | null;
    const status =
      typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : typeof errObj?.status === "number"
          ? errObj.status
          : undefined;
    if ((status !== undefined && status >= 400 && status < 500) || errObj?.name === "ZodError") {
      throw error;
    }
    return new OperationFailure(
      httpError(typeof status === "number" && status >= 500 ? status : 500, msg || "运维执行失败"),
    ) as never;
  }
}

async function handleOps(ctx: KernelContext, req: DomainRequest) {
  if (req.method === "GET" && req.url.pathname === "/api/ops/memory") return memoryBill(ctx.engine);
  if (req.method === "POST" && req.url.pathname === "/api/ops/memory/release-idle")
    return releaseIdleMemory(ctx.engine, () => {
      if ("pruneExpiredCache" in ctx.usage && typeof ctx.usage.pruneExpiredCache === "function") {
        ctx.usage.pruneExpiredCache();
      }
    });
  const input = opsContext(ctx);
  if (req.method === "GET" && req.url.pathname === "/api/ops/cloud-tasks") return readCloudTasks(ctx, req.url);
  if (req.method === "GET") return readOps(input, req.url);
  const v = opsView(input);
  let result;
  if (
    (req.method === "POST" && req.url.pathname === "/api/ops/remote-machines") ||
    (req.method === "PUT" && req.id === "remote-machines" && req.action && !req.sub)
  ) {
    if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
    const payload =
      req.method === "PUT" && req.action
        ? { ...(req.data && typeof req.data === "object" ? req.data : {}), id: decodeURIComponent(req.action) }
        : req.data;
    const { snapshotId, ...saved } = upsertRemoteMachineWithSnapshot(ctx.dir, payload, ctx.settings);
    req.setUndo({ kind: "config-restore", snapshotId });
    req.recordConfigHash();
    req.setAuditMeta?.({
      summary: `${saved.created ? "新增" : "更新"}服务器「${saved.machine.name ?? saved.machine.id}」(${saved.machine.host ?? saved.machine.id})`,
      target: `ops.remoteMachines:${saved.machine.id}`,
      paramsPreview: {
        id: saved.machine.id,
        name: saved.machine.name,
        host: saved.machine.host,
        created: saved.created,
      },
    });
    invalidateOpsResponseCaches();
    ctx.bus.emit({ type: "ops-updated" });
    return saved;
  }
  if (req.method === "DELETE" && req.id === "remote-machines" && req.action && !req.sub) {
    if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
    const targetId = decodeURIComponent(req.action);
    const { snapshotId, ...removed } = deleteRemoteMachineWithSnapshot(ctx.dir, targetId, ctx.settings);
    req.setUndo({ kind: "config-restore", snapshotId });
    req.recordConfigHash();
    req.setAuditMeta?.({
      summary: `移除服务器「${removed.removedId}」`,
      target: `ops.remoteMachines:${removed.removedId}`,
      paramsPreview: { id: removed.removedId },
    });
    invalidateOpsResponseCaches();
    ctx.bus.emit({ type: "ops-updated" });
    return removed;
  }
  switch (req.method + " " + req.url.pathname) {
    case "PUT /api/ops/config": {
      const { warning, snapshotId } = updateOpsConfigWithSnapshot(ctx.dir, req.data, ctx.settings);
      req.setUndo({ kind: "config-restore", snapshotId });
      req.recordConfigHash();
      invalidateOpsResponseCaches();
      result = { ...opsView(input).config, warning };
      break;
    }
    case "POST /api/ops/kb-summary":
      result = O.buildKbScanSummary(v.devices(), Object.values(v.credentials));
      break;
    case "POST /api/ops/scan": {
      P.OpsScanRequest.parse(req.data);
      const { scanned, failed } = await scanFleetMachines(ctx, v);
      O.invalidateUnifiedSchedulesCache(ctx.dir);
      const devices = v.devices();
      result = { scanned, failed, devices, missedJobs: v.missedJobs() };
      break;
    }
    case "POST /api/ops/dev-state/clean": {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const parsed = P.OpsDevStateCleanRequest.parse(req.data);
      const protections = input.devStateProtections?.() ?? {
        activeWorktreePaths: [],
        synWorktreeThreads: {},
      };
      result = await O.executeDevStateClean(parsed, {
        dataDir: ctx.dir,
        runner: ctx.opsDeps?.exec,
        now: ctx.opsDeps?.now,
        ...protections,
        ...ctx.opsDeps?.devState,
      });
      break;
    }
    case "POST /api/ops/backup-run": {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const parsed = P.OpsBackupRunRequest.parse(req.data ?? {});
      const res = await runAuditedOpsAction(
        ctx,
        req,
        {
          capabilityId: "ops_backup_run",
          target: "backup/latest",
          auditWrite: true,
          errorSummary: (msg) => `Syn 增量备份失败：${msg}`,
          errorParams: (durationMs) => ({
            action: "backup_run",
            verify: !!parsed.verify,
            result: "error",
            durationMs,
          }),
          auditFromResult: (r) => ({
            summary: r.summary,
            target: "backup/latest",
            status: r.ok ? "ok" : "error",
            ...(r.ok ? {} : { error: r.summary }),
            paramsPreview: {
              action: "backup_run",
              verify: !!parsed.verify,
              result: r.ok ? "ok" : "failed",
              durationMs: r.durationMs,
            },
          }),
        },
        () => executeOpsBackupRun(ctx.dir, parsed),
      );
      if (res instanceof OperationFailure) return res;
      result = res;
      break;
    }
    case "POST /api/ops/service-action": {
      const parsed = P.OpsServiceActionRequest.parse(req.data ?? {});
      const isWrite = parsed.action !== "status";
      if (isWrite && isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const localMachine = resolveLocalOpsMachine(ctx.machine.osKind);
      const target = `${parsed.host}:${parsed.target}`;
      const res = await runAuditedOpsAction(
        ctx,
        req,
        {
          capabilityId: "ops_service_action",
          target,
          auditWrite: isWrite,
          errorSummary: (msg) => `${parsed.host} 服务 ${parsed.target} ${parsed.action} 失败：${msg}`,
          errorParams: (durationMs) => ({
            host: parsed.host,
            source: parsed.source,
            target: parsed.target,
            action: parsed.action,
            result: "error",
            durationMs,
          }),
          auditFromResult: (r) => ({
            summary: r.summary,
            target: `${r.host}:${r.target}`,
            status: r.ok ? "ok" : "error",
            ...(r.ok ? {} : { error: r.stderr || r.summary }),
            paramsPreview: {
              host: r.host,
              resolvedHost: r.resolvedHost,
              transport: r.transport,
              source: r.source,
              target: r.target,
              action: r.action,
              exitCode: r.exitCode,
              result: r.ok ? "ok" : "failed",
              durationMs: r.durationMs,
            },
          }),
        },
        () => executeOpsServiceAction(parsed, { dataDir: ctx.dir, runner: ctx.opsDeps?.exec, localMachine }),
      );
      if (res instanceof OperationFailure) return res;
      if (!isWrite) return res;
      result = res;
      break;
    }
    case "POST /api/ops/g4-call": {
      const parsed = P.G4CallRequest.parse(req.data ?? {});
      assertG4CallActionArgs(parsed);
      const isWrite = ["wake", "stop", "cancel", "hold", "unhold", "submit"].includes(parsed.action);
      if (isWrite && isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const endpointTarget = parsed.endpoint
        ? `endpoint-${createHash("sha256").update(parsed.endpoint).digest("hex").slice(0, 12)}`
        : undefined;
      const targetSuffix = [parsed.pool ?? (parsed.jobId ? "default" : undefined), parsed.jobId, endpointTarget].filter(Boolean).join(":") || "default";
      const res = await runAuditedOpsAction(
        ctx,
        req,
        {
          capabilityId: "g4_call",
          target: `g4-call:${targetSuffix}`,
          auditWrite: isWrite,
          errorSummary: (msg) => `g4-call ${parsed.action} 失败：${msg}`,
          errorParams: (durationMs) => ({
            action: parsed.action,
            pool: parsed.pool,
            jobId: parsed.jobId,
            result: "error",
            durationMs,
          }),
          auditFromResult: (r) => ({
            summary: r.summary,
            target: `${r.machine}:g4-call:${targetSuffix}`,
            status: r.ok ? "ok" : "error",
            ...(r.ok ? {} : { error: ("stderr" in r ? r.stderr : undefined) || r.raw || r.summary }),
            paramsPreview: {
              action: r.action,
              pool: parsed.pool,
              jobId: parsed.jobId,
              machine: r.machine,
              transport: r.transport,
              exitCode: r.exitCode,
              result: r.ok ? "ok" : "failed",
              durationMs: r.durationMs,
            },
          }),
        },
        async () => {
          if (parsed.action !== "submit") {
            const result = await executeG4Call(parsed, { dataDir: ctx.dir, runner: ctx.opsDeps?.exec, detailedRunner: ctx.opsDeps?.detailedRunner });
            if (parsed.action === "cancel") await O.settleG4Cancellation(parsed, result.ok, cloudComputeContext(ctx));
            return result;
          }
          const dispatched = await O.dispatchCloudTask({
            ...(parsed.clientId ? { taskId: parsed.clientId } : {}),
            provider: "g4_colab",
            target: parsed.pool ?? parsed.endpoint ?? "default",
            ...(parsed.pool ? { pool: parsed.pool } : {}),
            ...(parsed.profile ? { profile: parsed.profile } : {}),
            ...(parsed.prompt !== undefined ? { prompt: parsed.prompt } : {}),
            projectId: parsed.projectId ?? "",
            threadId: parsed.threadId ?? "",
            externalTransferApproved: parsed.externalTransferApproved === true,
          }, cloudComputeContext(ctx));
          return {
            ok: dispatched.ok,
            action: "submit",
            machine: "local",
            transport: "local-cli",
            exitCode: dispatched.exitCode ?? (dispatched.ok ? 0 : 1),
            data: dispatched.task,
            raw: dispatched.summary,
            durationMs: 0,
            summary: dispatched.summary,
          };
        },
      );
      if (res instanceof OperationFailure) return res;
      if (!isWrite) return res;
      result = res;
      break;
    }
    case "POST /api/ops/cloud-tasks/dispatch": {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const parsed = P.CloudTaskDispatchRequest.parse(req.data ?? {});
      const target = parsed.target ?? parsed.pool ?? parsed.provider;
      const res = await runAuditedOpsAction(
        ctx, req,
        {
          capabilityId: "cloud_task_dispatch", target: parsed.provider + ":" + target, auditWrite: true,
          errorSummary: (msg) => "云任务派发失败：" + msg,
          errorParams: (durationMs) => ({ taskId: parsed.taskId, provider: parsed.provider, target, result: "error", durationMs }),
          auditFromResult: (r) => ({ summary: r.summary, target: r.task.provider + ":" + r.task.target, status: r.ok ? "ok" : "error", paramsPreview: { taskId: r.task.taskId, provider: r.task.provider, target: r.task.target, status: r.task.status, remoteJobId: r.task.remoteJobId } }),
        },
        () => O.dispatchCloudTask(parsed, cloudComputeContext(ctx)),
      );
      if (res instanceof OperationFailure) return res;
      result = res; break;
    }
    case "POST /api/ops/cloud-tasks/finish": {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const parsed = P.CloudTaskFinishRequest.parse(req.data ?? {});
      const auditTarget = parsed.taskId ? "cloud-task:" + parsed.taskId : "cloud-tasks:all";
      const res = await runAuditedOpsAction(
        ctx, req,
        {
          capabilityId: "cloud_task_finish", target: auditTarget, auditWrite: true,
          errorSummary: (msg) => "云任务收尾失败：" + msg,
          errorParams: (durationMs) => ({ taskId: parsed.taskId, action: parsed.action, result: "error", durationMs }),
          auditFromResult: (r) => ({ summary: r.summary, target: r.task ? "cloud-task:" + r.task.taskId : "cloud-tasks:all", status: r.ok ? "ok" : "error", paramsPreview: { taskId: r.task?.taskId ?? parsed.taskId, action: parsed.action, status: r.task?.status ?? "reconciled", reclaimed: r.task?.reclaimed, reconciledCount: r.reconciledCount } }),
        },
        () => O.finishCloudTask(parsed, cloudComputeContext(ctx)),
      );
      if (res instanceof OperationFailure) return res;
      result = res; break;
    }
    case "POST /api/ops/clip-hub": {
      const parsed = P.ClipHubQueryRequest.parse(req.data ?? {});
      const isWrite = parsed.action === "restart";
      if (isWrite && isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const clipCfg = resolveUserEnvConfig(ctx.dir).ops.remoteServices.clipHub;
      const target = `${clipCfg?.machine ?? "unconfigured"}:${clipCfg?.service ?? "clip-hub.service"}`;
      const res = await runAuditedOpsAction(
        ctx,
        req,
        {
          capabilityId: "clip_hub_query",
          target,
          auditWrite: isWrite,
          errorSummary: (msg) => `Clip Hub ${parsed.action} 失败：${msg}`,
          errorParams: (durationMs) => ({
            action: parsed.action,
            result: "error",
            durationMs,
          }),
          auditFromResult: (r) => ({
            summary: r.summary,
            target,
            status: r.ok ? "ok" : "error",
            ...(r.ok ? {} : { error: r.raw || r.summary }),
            paramsPreview: {
              action: r.action,
              machine: r.machine,
              transport: r.transport,
              result: r.ok ? "ok" : "failed",
              durationMs: r.durationMs,
            },
          }),
        },
        () =>
          executeClipHubQuery(parsed, {
            dataDir: ctx.dir,
            runner: ctx.opsDeps?.exec,
            kbDir: ctx.memory?.kbDir,
          }),
      );
      if (res instanceof OperationFailure) return res;
      if (!isWrite) return res;
      result = res;
      break;
    }
    case "POST /api/ops/intel-radar": {
      const parsed = P.IntelRadarQueryRequest.parse(req.data ?? {});
      const isWrite = parsed.action === "collect" || parsed.action === "restart_timers";
      if (isWrite && isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const radarCfg = resolveUserEnvConfig(ctx.dir).ops.remoteServices.intelRadar;
      const radarMachine = radarCfg?.machine ?? "unconfigured";
      const target =
        parsed.action === "collect"
          ? `${radarMachine}:${radarCfg?.service ?? "intel-radar-collect.service"}`
          : `${radarMachine}:${radarCfg?.timers?.length ? radarCfg.timers.join(",") : "intel-radar-*.timer"}`;
      const res = await runAuditedOpsAction(
        ctx,
        req,
        {
          capabilityId: "intel_radar_query",
          target,
          auditWrite: isWrite,
          errorSummary: (msg) => `Intel Radar ${parsed.action} 失败：${msg}`,
          errorParams: (durationMs) => ({
            action: parsed.action,
            result: "error",
            durationMs,
          }),
          auditFromResult: (r) => ({
            summary: r.summary,
            target,
            status: r.ok ? "ok" : "error",
            ...(r.ok ? {} : { error: r.raw || r.summary }),
            paramsPreview: {
              action: r.action,
              machine: r.machine,
              transport: r.transport,
              result: r.ok ? "ok" : "failed",
              durationMs: r.durationMs,
            },
          }),
        },
        () =>
          executeIntelRadarQuery(parsed, {
            dataDir: ctx.dir,
            runner: ctx.opsDeps?.exec,
            kbDir: ctx.memory?.kbDir,
          }),
      );
      if (res instanceof OperationFailure) return res;
      if (!isWrite) return res;
      result = res;
      break;
    }
    case "POST /api/ops/certs/sync": {
      const report = await O.checkCertDomains({ ...v.probes }, ctx.renewals.list().items);
      result = { created: 0, updated: 0, results: report.results, readOnly: true };
      break;
    }
    case "POST /api/ops/alerts/dispatch":
      result = await dispatchOps(ctx);
      break;
    default:
      throw httpError(404, "未知 Ops 资源");
  }
  invalidateOpsResponseCaches();
  ctx.bus.emit({ type: "ops-updated" });
  return result;
}

const initializedOps = new WeakSet<KernelContext>();

function initOps(ctx: KernelContext) {
  if (isReadOnlyMachine(ctx.dir)) return;
  if (!initializedOps.has(ctx)) {
    fs.rmSync(safePath(path.join(ctx.dir, "modules/ops/alerts-state.lock")), {
      recursive: true,
      force: true,
    });
    initializedOps.add(ctx);
  }
  ctx.jobs.registerHandler("ops.certs.sync", () =>
    ctx.guard("machines", async () => {
      const { probes } = opsView(opsContext(ctx));
      const report = await O.checkCertDomains({ ...probes }, ctx.renewals.list().items);
      for (const r of report.results) {
        if (r.error) continue;
        const minDays = [r.tls.daysRemaining, r.registration.daysRemaining]
          .filter((d): d is number => typeof d === "number" && Number.isFinite(d))
          .sort((a, b) => a - b)[0];
        if (minDays !== undefined && minDays <= 14 && !isReadOnlyMachine(ctx.dir)) {
          ctx.notify({
            level: minDays <= 3 ? "error" : "warn",
            title: `证书/域名到期提醒 · ${r.domain}`,
            message: `${r.domain} 距离到期仅剩 ${minDays} 天（只读巡检，未自动改写台账）`,
            dedupKey: `cert-expiry:${r.domain}`,
          });
        }
      }
      ctx.bus.emit({ type: "ops-updated" });
      return { created: 0, updated: 0, results: report.results, readOnly: true };
    }),
  );
  const canAutoCertsSync = () => ctx.machine.osKind === "wsl" && !isReadOnlyMachine(ctx.dir);
  if (canAutoCertsSync()) {
    ctx.jobs.registerPeriodic({
      id: "ops.certs.sync",
      intervalMs: 86400000,
      run: () => {
        if (canAutoCertsSync())
          ctx.jobs.enqueue({
            kind: "ops.certs.sync",
            dedupeKey: "ops.certs.sync:" + day(ctx.opsDeps?.now?.() ?? new Date()),
          });
      },
    });
  }
  ctx.jobs.registerHandler("ops.alerts", () =>
    ctx.guard("machines", async () => {
      if (ctx.machine.osKind !== "wsl" || isReadOnlyMachine(ctx.dir)) {
        return { skipped: true, reason: "非 WSL 单点权威或整机只读，跳过周期飞书告警" };
      }
      await getResticBackupSummary({
        dataDir: ctx.dir,
        runner: ctx.opsDeps?.exec,
        now: ctx.opsDeps?.now,
        timeoutMs: 15_000,
      }).catch((err) => {
        console.warn("ops.alerts 获取 restic 备份摘要失败:", err instanceof Error ? err.message : String(err));
        return undefined;
      });
      return dispatchOps(ctx);
    }),
  );
  if (ctx.machine.osKind === "wsl" && !isReadOnlyMachine(ctx.dir)) {
    ctx.jobs.registerPeriodic({
      id: "ops.alerts",
      intervalMs: 300000,
      run: () => {
        if (
          ctx.machine.osKind === "wsl" &&
          !isReadOnlyMachine(ctx.dir) &&
          isFeishuGloballyEnabled(ctx.dir) &&
          readOpsCredentials(ctx.dir).credentials.feishuWebhookUrl
        )
          ctx.jobs.enqueue({ kind: "ops.alerts", dedupeKey: "ops.alerts:" + Math.floor(Date.now() / 300000) });
      },
    });
  }
  ctx.jobs.registerHandler("ops.fleet.scan", () =>
    ctx.guard("machines", async () => {
      if (isReadOnlyMachine(ctx.dir)) return { skipped: true, reason: "整机只读" };
      const v = opsView(opsContext(ctx));
      const { scanned, failed } = await scanFleetMachines(ctx, v);
      O.invalidateUnifiedSchedulesCache(ctx.dir);
      ctx.bus.emit({ type: "ops-updated" });
      return { scanned, failed };
    }),
  );
  const canAutoFleetScan = () =>
    ctx.machine.osKind === "wsl" &&
    !isReadOnlyMachine(ctx.dir) &&
    !ctx.opsDeps?.disableDailyFleetScan &&
    process.env.SYN_V2_ISOLATED_NETNS !== "1" &&
    process.env.SYN_V2_DISABLE_AUTO_PROBE !== "1" &&
    !((process.env.VITEST === "true" || process.env.NODE_ENV === "test") && !ctx.opsDeps?.exec);
  const hasTodayFleetScan = (todayDate: Date) => {
    const stamp = day(todayDate).replaceAll("-", "");
    const targets = [
      ...new Set(loadRuntimeSettings(ctx.dir).ops?.scanTargets ?? collectDefaultScanTargets(ctx.dir, ctx.machine.osKind)),
    ];
    if (!targets.length) return true;
    const kbDir = ctx.memory?.kbDir;
    const dirs = [
      path.join(ctx.dir, "modules/ops/scans", stamp),
      ...(kbDir ? [path.join(kbDir, "工具", `扫描结果-${stamp}`)] : []),
    ];
    return targets.every((machine) =>
      dirs.some((dir) => fs.existsSync(path.join(dir, `${machine}.txt`))),
    );
  };
  if (canAutoFleetScan()) {
    const enqueueDailyFleetScan = () => {
      if (!canAutoFleetScan()) return;
      const nowDate = ctx.opsDeps?.now?.() ?? new Date();
      if (hasTodayFleetScan(nowDate)) return;
      ctx.jobs.enqueue({
        kind: "ops.fleet.scan",
        dedupeKey: "ops.fleet.scan:" + day(nowDate),
      });
    };
    ctx.jobs.registerPeriodic({
      id: "ops.fleet.scan",
      intervalMs: 3600000,
      run: enqueueDailyFleetScan,
    });
    enqueueDailyFleetScan();
  }
}
