import { z, ZodError } from "zod";
import { defineDomain, OperationFailure } from "./domain";
import type { DomainRequest, KernelContext } from "./context";
import { hasDesktopUiHeader, isOwnerPersonalActionAuthorized } from "../agent/userOriginPolicy";
import { httpError } from "../db";
import { isReadOnlyMachine } from "../config";
import { redactSecrets } from "../../shared/redaction";
import {
  AlertStateStore,
  buildEvolutionAlertDiscussionPrompt,
  EvolutionAlertDedupeStore,
} from "../alerts/alertStateStore";
import {
  EvolutionAlertDiscussRequestSchema,
  EvolutionAlertInputSchema,
} from "../../shared/evolutionProtocol";

import { AiIdeaProposalInputSchema } from "../../shared/contracts/evolution";
import {
  cascadeOwnerCorrection, EvolutionDecisionSchema, listReworkEvolution, recordReworkOccurrence,
  recordTaskOpportunity, resolveEvolutionDecision, scanRetirablePatches,
} from "../evolution/reworkEvolution";
import { evaluateAiIdeaProposal, proposeAiIdeaWithGate } from "../harness/ideasGate";

interface EvolutionServices {
  alerts: EvolutionAlertDedupeStore;
  inFlightDiscuss: Map<string, Promise<unknown>>;
}

const servicesByCtx = new WeakMap<KernelContext, EvolutionServices>();

function getServices(ctx: KernelContext): EvolutionServices {
  let svc = servicesByCtx.get(ctx);
  if (!svc) {
    svc = {
      alerts: new EvolutionAlertDedupeStore(ctx.dir),
      inFlightDiscuss: new Map(),
    };
    servicesByCtx.set(ctx, svc);
  }
  return svc;
}

function emitOverviewUpdated(ctx: KernelContext) {
  try {
    ctx.bus?.emit?.({
      type: "overview-updated",
      reason: "evolution",
      updatedAt: new Date().toISOString(),
    });
  } catch {
    /* non-fatal */
  }
}

function resolveAssociatedNotifications(
  ctx: KernelContext,
  dedupKeys: readonly string[],
  threadId?: string,
) {
  const keySet = new Set(dedupKeys.filter(Boolean));
  if (!keySet.size) return;
  try {
    for (const notif of ctx.db.notifications()) {
      if (!notif.dedupKey || !keySet.has(notif.dedupKey)) continue;
      if (notif.resolved && (!threadId || notif.threadId === threadId)) continue;
      const updated = ctx.db.updateNotification(notif.notificationId, {
        resolved: true,
        ...(threadId ? { threadId } : {}),
      });
      ctx.bus?.emit?.({ type: "notification-resolved", notification: updated });
    }
  } catch {
    /* non-fatal */
  }
}

function resolveTargetProjectAndEntry(
  ctx: KernelContext,
  preferredProjectIds: readonly (string | undefined)[],
  preferredEntryId?: string,
) {
  const projects = ctx.db.projects().filter((p) => !p.isSystem && !p.archived);
  let targetProject = projects[0];
  for (const pid of preferredProjectIds) {
    if (!pid) continue;
    const found = projects.find((p) => p.projectId === pid);
    if (found) {
      targetProject = found;
      break;
    }
  }
  if (!targetProject) {
    throw httpError(409, "请先创建一个可用项目，再转为讨论对话");
  }
  const entries = ctx.descriptors();
  const chosenEntry =
    (preferredEntryId && entries.find((e) => e.id === preferredEntryId && e.installed)) ||
    entries.find((e) => e.installed) ||
    entries[0];
  return { targetProject, entryId: chosenEntry?.id ?? "agy" };
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { id, action, sub, method } = req;
  const svc = getServices(ctx);

  try {
    if (id === "rework" && !action && !sub && method === "GET") {
      return listReworkEvolution(ctx.dir, Date.now(), isReadOnlyMachine(ctx.dir));
    }
    if (method === "POST" && !sub && id !== "alerts") {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const data = req.data ?? {};
      if (id === "ideas" && action === "propose") {
        const { dryRun, ...input } = AiIdeaProposalInputSchema.extend({ dryRun: z.boolean().optional() }).parse(data);
        if (dryRun) return { ...evaluateAiIdeaProposal(ctx.dir, input), written: false };
        if (!input.projectId) throw httpError(400, "写入想法箱须指定 projectId");
        const project = ctx.db.project(input.projectId);
        if (project.isSystem || project.archived || !project.cwd) throw httpError(403, "项目不可写");
        return await proposeAiIdeaWithGate(ctx.dir, project.cwd, input);
      }
      if (!action) {
        const callerIsOwner = (id === "decide" && Boolean(req.consumedGavel)) ||
          isOwnerPersonalActionAuthorized({ caller: req.auth?.caller, headers: req.headers });
        const isCorrectionRoute = id === "recheck" || id === "owner-correction";
        const correctionDesktopDirect = !isCorrectionRoute ||
          req.auth?.caller === "desktop" || (req.auth?.caller === "remote" && hasDesktopUiHeader(req.headers));
        if ((!callerIsOwner || !correctionDesktopDirect) && (id === "decide" || isCorrectionRoute || id === "retire-scan" || id === "opportunities")) {
          throw httpError(403, "仅本人可执行此自进化裁决/纠偏操作");
        }
        switch (id) {
          case "rework": return recordReworkOccurrence(ctx.dir, data, { db: ctx.db, store: ctx.store, callerIsOwner });
          case "owner-correction":
          case "recheck": {
            const result = cascadeOwnerCorrection(ctx.dir, data, ctx.db);
            for (const key of result.restoredNotificationIds) {
              ctx.bus?.emit?.({ type: "notification-resolved", notification: ctx.db.notification(key) });
            }
            if (result.affectedEvolutionIds.length || result.affectedFactIds.length || result.restoredNotificationIds.length) {
              ctx.bus?.emit?.({ type: "alerts-updated", at: new Date().toISOString() });
              emitOverviewUpdated(ctx);
            }
            return result;
          }
          case "opportunities": return recordTaskOpportunity(ctx.dir, data);
          case "retire-scan":
            z.object({}).strict().parse(data);
            return { pendingRetire: scanRetirablePatches(ctx.dir) };
          case "decide": return resolveEvolutionDecision(ctx.dir, {
            ...EvolutionDecisionSchema.parse(data), gavelApproved: Boolean(req.consumedGavel),
          });
        }
      }
    }
    if (id === "alerts") {
      if (method === "GET" && !action) {
        return { alerts: svc.alerts.list(), storagePath: svc.alerts.storagePath };
      }
      if (method === "POST" && action === "evaluate" && !sub) {
        const parsed = EvolutionAlertInputSchema.parse(req.data ?? {});
        const res = await svc.alerts.evaluateAndNotify(parsed, {
          onNotifyInbox: (record) => {
            ctx.notify?.({
              dedupKey: `evolution:alert:${record.alertId ?? record.correlationKey ?? record.dedupeKey}`,
              title: record.title,
              message: record.summary,
              level: record.severity === "critical" ? "error" : record.severity === "warning" ? "warn" : "info",
              ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
            });
          },
        });
        if (res.emitted || res.feishuDispatched) emitOverviewUpdated(ctx);
        return res;
      }
      if (method === "POST" && action === "discuss" && !sub) {
        const opts = EvolutionAlertDiscussRequestSchema.parse(req.data ?? {});
        const flightKey = `alert:${opts.alertKey}`;
        const existingFlight = svc.inFlightDiscuss.get(flightKey);
        if (existingFlight) return await existingFlight;

        const run = (async () => {
          const alert = svc.alerts.findAlert(opts.alertKey);
          if (!alert) throw httpError(404, "告警记录不存在");
          const notifKeys = [
            alert.alertId ? `evolution:alert:${alert.alertId}` : "",
            alert.correlationKey ? `evolution:alert:${alert.correlationKey}` : "",
            `evolution:alert:${alert.dedupeKey}`,
          ];
          if (alert.discussionThreadId) {
            const existing = ctx.db.threads().find((t) => t.threadId === alert.discussionThreadId);
            if (existing) {
              resolveAssociatedNotifications(ctx, notifKeys, existing.threadId);
              return { alert, thread: ctx.engine.meta.thread(existing), alreadyExisted: true };
            }
          }

          const { targetProject, entryId } = resolveTargetProjectAndEntry(ctx, [opts.projectId], opts.entryId);
          const bootstrapContext = buildEvolutionAlertDiscussionPrompt(alert, opts.prompt);
          const created = await req.dispatch(
            new URL("/api/threads", req.url),
            "POST",
            {
              projectId: targetProject.projectId,
              entryId,
              title: `讨论：${alert.title}`.slice(0, 60),
              bootstrapContext,
            },
            req.headers,
          );
          const updatedAlert =
            svc.alerts.markDiscussionLinked(alert.alertId ?? alert.dedupeKey, created.threadId) ?? alert;
          resolveAssociatedNotifications(ctx, notifKeys, created.threadId);
          emitOverviewUpdated(ctx);
          return { alert: updatedAlert, thread: created, alreadyExisted: false };
        })();

        svc.inFlightDiscuss.set(flightKey, run);
        try {
          return await run;
        } finally {
          svc.inFlightDiscuss.delete(flightKey);
        }
      }
      if (method === "POST" && action === "clear" && !sub) {
        const parsed = z
          .object({ dedupeKey: z.string().min(1).max(200).optional(), all: z.boolean().optional() })
          .parse(req.data ?? {});
        if (!parsed.dedupeKey && parsed.all !== true) {
          throw httpError(400, "请指定 dedupeKey 或明确传入 all: true");
        }
        const out = svc.alerts.clearResolvedOrAll(parsed.dedupeKey);
        emitOverviewUpdated(ctx);
        return out;
      }
      throw httpError(404, "Not found");
    }

    throw httpError(404, "Not found");
  } catch (error) {
    const status =
      (error as { statusCode?: number; status?: number })?.statusCode ??
      (error as { status?: number })?.status;
    if (error instanceof ZodError || (typeof status === "number" && status >= 400 && status < 500)) {
      throw error;
    }
    const safeStatus = typeof status === "number" && status >= 500 && status < 600 ? status : 500;
    const rawMsg = error instanceof Error && error.message ? error.message : "告警模块暂不可用";
    return new OperationFailure(httpError(safeStatus, redactSecrets(rawMsg)));
  }
}

async function syncRenewalRedAlertsToDedupe(ctx: KernelContext, svc: EvolutionServices) {
  if (ctx.healthy?.("workflows") === false) return;
  try {
    const suppressed = new AlertStateStore(ctx.dir).suppressedIds();
    const renewals = ctx.readRenewals?.();
    for (const alert of renewals?.redAlerts ?? []) {
      const unifiedId = `renewal:${alert.id.replace(/[/\\?#\s]+/g, "_")}`;
      if (suppressed.has(unifiedId)) continue;
      // The renewal engine already provides the in-app notification.
      await svc.alerts.evaluateAndNotify({
        category: "renewal",
        entityId: alert.id,
        title: `续费红灯：${alert.name || alert.id}`,
        summary: alert.alertReason || `到期日 ${alert.nextDueDate}（${alert.costRaw}）`,
        severity: "critical",
        sendFeishu: true,
      });
    }
  } catch {
    /* non-fatal periodic sync */
  }
}

const evolution = defineDomain("evolution", ["evolution"], handle, (ctx) => {
  if (ctx.machine.osKind === "wsl" && !isReadOnlyMachine(ctx.dir)) {
    ctx.jobs?.registerPeriodic?.({
      id: "evolution.renewal-alerts",
      intervalMs: 60_000,
      run: async () => {
        if (ctx.closing || ctx.machine.osKind !== "wsl" || isReadOnlyMachine(ctx.dir)) return;
        await syncRenewalRedAlertsToDedupe(ctx, getServices(ctx));
      },
    });
  }
});

export default evolution;
