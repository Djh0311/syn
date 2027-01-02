import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { redactSecrets } from "../../shared/redaction";
import { listRedlines } from "../../infra/gateway/redlineGate";
import { publishSettings, undoConnectionUpdate } from "./settingsMcp";
import { resolveUnifiedConfigCallerRole } from "./unifiedConfigRoutes";
import { invalidateOpsResponseCaches } from "./machinesOpsRead";
import { docPath as renewalPath } from "../memory/renewals";
import { getSnapshot } from "../gitSnapshot";
import { purgeExpiredLocalArtifactsAsync } from "../maintenanceCleanup";
import {
  GavelAccountDeleteRedeemRequest,
  GavelAccountDeleteRedeemResponse,
} from "../../infra/gateway/gavelGate";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import * as P from "../../shared/protocol";
import type { UnifiedConfigCallerRole } from "../../shared/contracts/unifiedConfig";
import { httpError } from "../db";
import { assertOwnerPersonalAction } from "../agent/userOriginPolicy";
import { prepareThreadArchiveScope } from "../domains/sessionsDomain";
import { assertGavelConfirmAllowedForFrozen } from "./routerGavel";
import {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  isBotOwnedThread,
  isRolloverRetiredThread,
} from "../bots/botLifecycleGuard";

const PROTECTED_THREAD_SAFE_ROW_COLUMNS = new Set(["title", "entry_id", "model_id"]);
const BOT_LIFECYCLE_PROTECTED_ROW_COLUMNS = new Set([
  "active_thread_id",
  "previous_thread_id",
  "suspended_thread_id",
  "archived",
  "archive_batch_id",
  "status",
  "last_error",
  "native_compact_count",
  "last_ratio",
  "last_used",
  "last_size",
]);
export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const {
    mcp,
    db,
    dir,
    config,
    gavel,
    audit,
    trash,
    capabilities,
    registry,
    bus,
    restore,
    updateThread,
    restoreConfig,
    resources,
    memory,
    publishMemory,
    recipePath,
    bots,
    tickets,
    sockets,
  } = ctx;
  const { section, id, action, method, data, auth, dispatch, current } = req;
  if (section === "gavel" && id === "internal" && action === "redeem-account-delete" && !req.sub && method === "POST") {
    const body = GavelAccountDeleteRedeemRequest.parse(data ?? {});
    if (!body.verifyOnly && body.poolRemoved === false) {
      throw httpError(409, "账号尚未从号池移除，禁止核销删号票据");
    }
    gavel.redeemConsumedAccountDelete(body.ticketId, body.input, body.target, {
      verifyOnly: body.verifyOnly === true,
    });
    return GavelAccountDeleteRedeemResponse.parse({
      ok: true,
      ticketId: body.ticketId,
      redeemedAt: new Date().toISOString(),
      ...(body.verifyOnly === true ? { verified: true } : {}),
    });
  }
  if (section === "gavel" && method === "GET" && id && action === "execution" && !req.sub) {
    assertOwnerPersonalAction({ caller: auth.caller, headers: req.headers }, "读取落槌执行结果");
    const result = ctx.gavelResults.get(id);
    const ticket = gavel.getTicket(id);
    if (!ticket || !result || result.actor !== auth.tokenId) throw httpError(404, "执行数据不可用");
    ctx.gavelResults.delete(id);
    return { ...ticket, executionData: result.data };
  }
  if (section === "gavel" && method === "GET" && id && !action)
    return (
      gavel.getTicket(id) ??
      (() => {
        throw httpError(404, "Unknown ticket");
      })()
    );
  if (method === "GET" && !id) {
    if (section === "capabilities") return capabilities.listCapabilities();
    if (section === "gavel") return gavel.listTickets();
    if (section === "redlines") return listRedlines();
    if (section === "audit") return audit.list();
    if (section === "trash") return trash.list();
    if (section === "tokens") return config.authStore.listTokens();
  }
  if (method === "POST" && section === "tokens" && id === "issue") {
    assertOwnerPersonalAction(
      { caller: req.auth?.caller, headers: req.headers },
      "签发访问口令",
    );
    const issued = config.authStore.issueToken(
      P.PublicTokenRecord.pick({ caller: true, label: true }).parse(data),
    );
    current().issued = issued.token;
    return { ...issued, token: "[REDACTED]" };
  }
  if (method === "POST" && section === "gavel" && (action === "confirm" || action === "reject")) {
    if (action === "confirm") {
      assertOwnerPersonalAction(
        { caller: req.auth?.caller, headers: req.headers },
        "确认落槌票据",
        { code: "GAVEL_DESKTOP_ONLY", hint: "请前往 Syn 桌面端确认落槌票据" },
      );
    }
    if (action === "reject") {
      const ticket = gavel.rejectTicket(id, auth.tokenId, z.string().optional().parse(data.reason));
      bus.emit({ type: "gavel-resolved", ticket });
      return ticket;
    }
    const { autoExecute = true, sync } = z.object({ autoExecute: z.boolean().optional(), sync: z.boolean().optional() }).parse(data ?? {});
    if (!autoExecute) {
      const ticket = gavel.confirmTicket(id, auth.tokenId, (frozen) =>
        assertGavelConfirmAllowedForFrozen(frozen, auth.caller),
      );
      bus.emit({ type: "gavel-resolved", ticket });
      return ticket;
    }
    if (ctx.closing) throw httpError(503, "正在关机，暂时无法执行");
    const claim = gavel.claimPendingForExecution(id, auth.tokenId);
    if (claim.mode === "legacy") {
      bus.emit({ type: "gavel-resolved", ticket: claim.ticket });
      return claim.ticket;
    }
    bus.emit({ type: "gavel-resolved", ticket: claim.ticket });
    const execute = async () => {
      const startedAt = Date.now();
      let execution: P.GavelExecutionReceipt;
      let rawResult: unknown;
      try {
        if (!ctx.executeFrozenGavel) throw Object.assign(Error("冻结命令执行器尚未就绪"), { code: "GAVEL_EXECUTOR_UNAVAILABLE" });
        rawResult = await ctx.executeFrozenGavel(claim.frozen, {
          ticketId: id,
          actor: auth.tokenId,
          confirmCaller: auth.caller,
          confirmHeaders: req.headers,
          expectedCategory: claim.ticket.category,
        });
        const record = rawResult && typeof rawResult === "object" ? rawResult as Record<string, unknown> : {};
        const result = record.result && typeof record.result === "object" ? record.result as Record<string, unknown> : {};
        const actionReceipt = record.receipt && typeof record.receipt === "object" ? record.receipt as Record<string, unknown> :
          result.receipt && typeof result.receipt === "object" ? result.receipt as Record<string, unknown> : {};
        const runObj = (record.run && typeof record.run === "object" ? record.run : result.run && typeof result.run === "object" ? result.run : undefined) as Record<string, unknown> | undefined;
        const execObj = (record.execution && typeof record.execution === "object" ? record.execution : result.execution && typeof result.execution === "object" ? result.execution : undefined) as Record<string, unknown> | undefined;
        const runFailed = Boolean(
          runObj && (
            runObj.status === "fail" ||
            runObj.status === "failed" ||
            runObj.status === "error" ||
            runObj.status === "timeout" ||
            (typeof runObj.exitCode === "number" && runObj.exitCode !== 0)
          ),
        );
        const execFailed = Boolean(
          (execObj && (
            execObj.ok === false ||
            (typeof execObj.exitCode === "number" && execObj.exitCode !== 0) ||
            (execObj.parsedResult && typeof execObj.parsedResult === "object" && (execObj.parsedResult as Record<string, unknown>).ok === false)
          )) ||
          record.status === "error" ||
          result.status === "error",
        );
        const failedPayload =
          record.ok === false
            ? record
            : result.ok === false
              ? result
              : runFailed
                ? runObj
                : execFailed
                  ? (execObj ?? (record.status === "error" ? record : result))
                  : undefined;
        if (failedPayload) {
          const jobObj = failedPayload.job && typeof failedPayload.job === "object"
            ? failedPayload.job as Record<string, unknown>
            : undefined;
          const exitCodeFallback = typeof failedPayload.exitCode === "number" && failedPayload.exitCode !== 0
            ? `命令执行失败（退出码 ${failedPayload.exitCode}）`
            : "执行未成功";
          const parsedErr =
            failedPayload.parsedResult && typeof failedPayload.parsedResult === "object"
              ? ((failedPayload.parsedResult as Record<string, unknown>).error ??
                (failedPayload.parsedResult as Record<string, unknown>).status)
              : undefined;
          const rawErr =
            failedPayload.error ??
            failedPayload.errorMessage ??
            parsedErr ??
            jobObj?.error ??
            failedPayload.message ??
            (typeof failedPayload.stderrTail === "string" && failedPayload.stderrTail.trim() ? failedPayload.stderrTail.trim() : undefined) ??
            (runFailed ? (failedPayload.summary || exitCodeFallback) : exitCodeFallback);
          const errMessage = typeof rawErr === "string"
            ? rawErr
            : rawErr && typeof rawErr === "object" && typeof (rawErr as Record<string, unknown>).message === "string"
              ? String((rawErr as Record<string, unknown>).message)
              : String(rawErr);
          const rawCode = failedPayload.errorCode ?? failedPayload.code ?? jobObj?.errorCode ?? jobObj?.code;
          execution = {
            status: "failed",
            error: redactSecrets(errMessage),
            ...(typeof rawCode === "string" && rawCode ? { errorCode: redactSecrets(rawCode) } : {}),
            ...(typeof actionReceipt.auditId === "string" ? { auditId: actionReceipt.auditId } : {}),
            durationMs: Math.max(0, Date.now() - startedAt),
            executedAt: new Date().toISOString(),
          };
        } else {
          const summary = typeof record.summary === "string" ? record.summary :
            typeof actionReceipt.summary === "string" ? actionReceipt.summary :
            typeof result.summary === "string" ? result.summary : "已按冻结命令执行";
          execution = {
            status: "succeeded",
            summary,
            ...(typeof actionReceipt.auditId === "string" ? { auditId: actionReceipt.auditId } : {}),
            durationMs: Math.max(0, Date.now() - startedAt),
            executedAt: new Date().toISOString(),
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const errorCode = error && typeof error === "object" && "code" in error ? Reflect.get(error, "code") : undefined;
        execution = {
          status: "failed",
          error: message,
          ...(typeof errorCode === "string" ? { errorCode } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
          executedAt: new Date().toISOString(),
        };
      }
      const ticket = gavel.recordExecutionResult(id, execution);
      if (!sync && execution.status === "succeeded" && rawResult !== undefined && ctx.gavelResults) {
        ctx.gavelResults.set(id, { actor: auth.tokenId, data: rawResult });
        setTimeout(() => ctx.gavelResults.delete(id), 30_000).unref();
      }
      bus.emit({ type: "gavel-resolved", ticket });
      if (ticket.originThreadId) {
        try {
          const thread = ctx.db.thread(ticket.originThreadId);
          if (ticket.originProjectId && thread.projectId !== ticket.originProjectId) throw Error("来源项目不匹配");
          const receipt = ticket.execution!;
          const text = receipt.status === "failed" ? "执行失败：" + receipt.error : "执行成功：" + receipt.summary;
          const item: P.TranscriptItem = {
            type: "assistant", status: "completed", itemId: "gavel-" + ticket.id, threadId: thread.threadId,
            createdAt: receipt.executedAt, text: "【系统回执】" + ticket.summary + " · " + text,
          };
          ctx.store.append(item);
          bus.emit({ type: "transcript-item", item });
        } catch (error) {
          console.warn("[gavel] 来源对话回执写入失败", id, error);
        }
      }
      return execution.status === "succeeded" && rawResult !== undefined
        ? { ...ticket, executionData: rawResult }
        : ticket;
    };
    if (sync) return execute();
    const task = new Promise<void>(resolve => setImmediate(resolve)).then(execute);
    const executions = ctx.gavelExecutions ??= new Set<Promise<unknown>>();
    executions.add(task);
    const release = () => executions.delete(task);
    task.then(release, error => {
      release();
      console.error("[gavel] 后台执行回执失败", id, error);
    });
    return { ...claim.ticket, asyncAccepted: true };
  }
  if (section === "trash" && method === "DELETE" && id && !action) {
    trash.permanentlyDelete(id);
    return { ok: true };
  }
  if (section === "trash" && method === "POST" && id === "purge-expired")
    return { count: trash.purgeExpired() };
  if (section === "trash" && method === "POST" && action === "restore") return restore(id);
  if (section === "audit" && method === "POST" && action === "undo")
    return audit.undo(id, {
      "trash-restore": (s) => restore(s.trashId),
      "thread-unarchive": (s) => {
        const live = db.thread(s.threadId);
        if ((isBotOwnedThread(live) && live.originKind !== "room") || isRolloverRetiredThread(live)) {
          throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
        }
        return s.previousArchived
          ? updateThread(s.threadId, { archived: true })
          : ctx.domains.sessions.unarchiveThreads(s.threadId, s.childThreadIds ?? []);
      },
      "config-restore": async (s, record) => {
        if (record.capabilityId === "update_settings") {
          const settingsWithAsync = ctx.settings as typeof ctx.settings & {
            restoreAsync?: (
              rawSnapshot: unknown,
              opts?: {
                callerRole?: UnifiedConfigCallerRole;
                headers?: Record<string, string | string[] | undefined>;
              },
            ) => Promise<ReturnType<typeof ctx.settings.restore>>;
          };
          const callerRole = resolveUnifiedConfigCallerRole(ctx, req);
          const restored = settingsWithAsync.restoreAsync
            ? await settingsWithAsync.restoreAsync(s.snapshotId, {
                callerRole,
                headers: req.headers,
              })
            : ctx.settings.restore(s.snapshotId);
          publishSettings(ctx, true);
          return restored;
        }
        const file = s.afterHash && getSnapshot(s.snapshotId, dir)?.files[0]?.relPath;
        const restored = restoreConfig(
          s.snapshotId,
          s.afterHashes ?? (file && s.afterHash ? { [file]: s.afterHash } : undefined),
        );
        if (record.capabilityId.startsWith("ops_")) {
          invalidateOpsResponseCaches();
          bus.emit({ type: "ops-updated" });
        }
        return restored;
      },
      "kb-revert": (s) => {
        const ids=[...(s.changeIds ?? [s.changeId!])].reverse();
        const simulated=new Map<string,string|null>();
        const touchedPaths = new Set<string>();
        for(const id of ids) {
          const change=memory.getHistoryDetail(id);
          if(change.revertedAt) continue;
          const touchesProtected = change.files.some(
            (file) =>
              file.relPath.toLowerCase() === "我是谁.md" ||
              (file.relPath.toLowerCase() === "教训.md" &&
                ((file.beforeContent && file.beforeContent.includes("已经否决")) ||
                  (file.afterContent && file.afterContent.includes("已经否决")))),
          );
          if (touchesProtected && !req.consumedGavel) {
            throw Object.assign(httpError(428, "撤销个人画像或已否决规矩修改需要落槌确认"), {
              code: "GAVEL_REQUIRED",
              hint: "高风险操作仅限桌面端人工确认：请前往 Syn 桌面端确认落槌票据后再重试（CLI/API 无法直接确认，避免后续 409）。",
            });
          }
          for(const file of change.files) {
            memory.assertWritable(file.relPath);
            const current=simulated.has(file.relPath)?simulated.get(file.relPath):memory.readOptional(file.relPath);
            if(current!==(file.deleted?null:file.afterContent)) throw httpError(409,"文件已变更，无法整批撤销");
            simulated.set(file.relPath,file.beforeContent);
            touchedPaths.add(file.relPath);
          }
        }
        for (const changeId of ids) {
          memory.revertChange(changeId);
        }
        if (touchedPaths.has(renewalPath)) ctx.syncRenewalNotifications();
        publishMemory("undo", true);
      },
      "row-restore": (s) => {
        const resource = Object.values(resources).find(([table, key]) => s.table === table && s.key === key);
        if (!resource) throw Error("Unknown restore table");
        const [table, key, kind] = resource;
        db.transaction(() => {
          const live = db.sql.prepare("SELECT * FROM " + table + " WHERE " + key + "=?").get(s.id);
          if (!live) throw httpError(409, "原记录已删除");
          const protectThreadLifecycle =
            kind === "thread" &&
            (() => {
              const liveThread = {
                botId: typeof live.bot_id === "string" ? live.bot_id : null,
                originKind: typeof live.origin_kind === "string" ? live.origin_kind : null,
                rolloverRetired: Boolean(live.rollover_retired),
              };
              const snapThread = {
                botId: typeof s.row.bot_id === "string" ? s.row.bot_id : null,
                originKind: typeof s.row.origin_kind === "string" ? s.row.origin_kind : null,
                rolloverRetired: Boolean(s.row.rollover_retired),
              };
              return (
                (isBotOwnedThread(liveThread) && liveThread.originKind !== "room") ||
                isRolloverRetiredThread(liveThread) ||
                (isBotOwnedThread(snapThread) && snapThread.originKind !== "room") ||
                isRolloverRetiredThread(snapThread)
              );
            })();
          const columns = Object.keys(s.row).filter(
            (k) =>
              k !== key &&
              (!protectThreadLifecycle || PROTECTED_THREAD_SAFE_ROW_COLUMNS.has(k)) &&
              (kind !== "bot" || !BOT_LIFECYCLE_PROTECTED_ROW_COLUMNS.has(k)),
          );
          if ((protectThreadLifecycle || kind === "bot") && columns.length === 0) {
            throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
          }
          if (!columns.every((k) => /^[a-z_]+$/.test(k) && Object.hasOwn(live, k)))
            throw Error("Invalid restore column");
          const values = columns.map((k) => {
            const stored = s.row[k];
            if (stored && typeof stored === "object") {
              const { sha256 } = z.object({ masked: z.literal(true), sha256: z.string() }).parse(stored);
              if (createHash("sha256").update(String(live[k])).digest("hex") !== sha256)
                throw httpError(409, "原值已遮蔽，无法安全恢复");
              return live[k];
            }
            const value = z.union([z.string(), z.number(), z.null()]).parse(stored);
            if (typeof value === "string" && value.includes("[REDACTED]")) {
              if (redactSecrets(String(live[k])) !== value) throw httpError(409, "原值已遮蔽，无法安全恢复");
              return live[k];
            }
            return value;
          });
          db.sql
            .prepare(
              "UPDATE " + table + " SET " + columns.map((k) => k + "=?").join(",") + " WHERE " + key + "=?",
            )
            .run(...values, s.id);
        });
        if (kind === "thread") bus.emit({ type: "thread-updated", thread: db.thread(s.id) });
        if (kind === "bot") bus.emit({ type: "bot-updated", bot: db.bot(s.id) });
        if (kind === "project") bus.emit({ type: "project-updated", project: db.project(s.id) });
        if (kind === "tool") bus.emit({ type: "tool-updated", tool: db.tool(s.id) });
        if (kind === "schedule") bus.emit({ type: "schedule-updated", schedule: db.schedule(s.id) });
      },
      custom: async (s) => {
        const key = z.string().parse(s.id);
        if (s.section === "mcp-create" || s.section === "mcp-update") {
          if (mcp.get(key).updatedAt !== s.updatedAt) throw httpError(409, "MCP connection changed");
          if (s.section === "mcp-create") return mcp.delete(key);
          if (mcp.list().some((c) => c.id !== key && c.name === s.previousName))
            throw httpError(409, "Duplicate MCP name");
          const result = undoConnectionUpdate(dir, key, z.uuid().parse(s.snapshotId));
          bus.emit({type:"mcp-updated",version:Date.now()});
          return result;
        }
        if (s.section === "bot-recipe") {
          if (!s.preservedRecipe) return bots.saveRecipe(key, z.string().parse(s.content));
          const recipe = recipePath(key);
          fs.renameSync(recipe + "." + z.uuid().parse(s.preservedRecipe) + ".undo", recipe);
          return;
        }
        if (s.section === "threads") {
          const live = db.thread(key);
          if ((isBotOwnedThread(live) && live.originKind !== "room") || isRolloverRetiredThread(live)) {
            throw httpError(409, BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE);
          }
          if (ctx.engine.busy(key)) throw httpError(409, "对话运行中，不能撤销");
          await prepareThreadArchiveScope({ db, engine: ctx.engine, dir }, key, { cancelBusy: true, throwOnBusy: true });
          return updateThread(key, { archived: true });
        }
        if (!["projects", "tools", "bots", "schedules"].includes(String(s.section)))
          throw Error("不支持的撤销方式");
        return dispatch(
          new URL("/api/" + s.section + "/" + encodeURIComponent(key), "http://localhost"),
          "DELETE",
          {},
          {},
        );
      },
    });
  if (section === "tokens" && id === "revoke" && !action && method === "POST") {
    const target = P.RevokeTokenRequest.parse(data);
    const selfRevokeOnly = !target.tokenId && !target.token;
    if (!selfRevokeOnly) {
      assertOwnerPersonalAction(
        { caller: req.auth?.caller, headers: req.headers },
        "吊销访问口令",
      );
    }
    const result = config.authStore.revokeToken(target.tokenId ?? target.token ?? auth.tokenId);
    for (const [k, v] of tickets) if (v.tokenId === result.tokenId) tickets.delete(k);
    for (const [ws, t] of sockets) if (t === result.tokenId) ws.close(1008, "revoked");
    return { ok: true, revoked: result.revoked, rotated: !!result.rotated };
  }
  if (section === "commands" && !id && !action && method === "GET") {
    return registry.listCommands();
  }
  throw httpError(404, "Not found");
}

export default defineDomain(
  "governance",
  ["capabilities", "gavel", "redlines", "audit", "trash", "tokens", "commands", "upgrade"],
  handle,
  init,
);

function init(ctx: KernelContext) {
  const id = "governance";
  const { jobs, trash } = ctx;
  trash.purgeExpired();
  jobs.registerPeriodic({
    id: "trash.purgeExpired",
    intervalMs: 86400000,
    run: () => ctx.guard(id, () => trash.purgeExpired()),
  });

  let inFlight = false;
  const busy = () => ctx.closing || ctx.shutdown?.signal?.aborted || ctx.switchGuard.switching ||
    ctx.switchGuard.roomBusy?.() || ctx.engine.upgradeBlockers().length > 0 || ctx.bots.hasActiveWork() ||
    ctx.jobs.list().some(job => job.status === "running" || job.status === "queued") ||
    ctx.terminals.list().some(terminal => terminal.status === "running") ||
    ctx.db.threads().some(thread => thread.status === "running" || thread.status === "waiting_approval" || ctx.engine.busy(thread.threadId));
  const runMaintenancePurge = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      return await ctx.guard(id, async () => {
        if (busy()) return;
        const result = await purgeExpiredLocalArtifactsAsync({
          dataDir: ctx.dir,
          audit: ctx.audit,
          trash: ctx.trash,
          db: ctx.db,
          meta: ctx.engine.meta,
          activeThreadIds: new Set<string>(),
        }, busy);
        if (result && !result.dryRun && result.counts.total > 0) {
          ctx.audit.record({
            capabilityId: "maintenance.purgeExpiredLocal", moduleId: id, caller: "system:maintenance",
            summary: `定期清理过时本地数据 ${result.counts.total} 项`,
            paramsPreview: { counts: result.counts },
          });
        }
        return result;
      });
    } finally {
      inFlight = false;
    }
  };

  jobs.registerPeriodic({
    id: "maintenance.purgeExpiredLocal",
    intervalMs: 86_400_000,
    run: runMaintenancePurge,
  });

  // Low-disturbance startup delay (5 min) so 30-day stale-artifact scanning never competes with boot or initial user turns.
  const startupTimer = setTimeout(() => {
    if (ctx.closing || ctx.shutdown?.signal?.aborted) return;
    void runMaintenancePurge().catch(error => console.warn("[governance] 启动清理失败", error));
  }, 300_000);
  startupTimer.unref?.();
  ctx.shutdown?.signal?.addEventListener("abort", () => clearTimeout(startupTimer), { once: true });
}
