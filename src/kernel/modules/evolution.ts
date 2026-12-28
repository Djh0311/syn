import { z, ZodError } from "zod";
import { defineDomain, OperationFailure } from "./domain";
import type { DomainRequest, KernelContext } from "./context";
import { httpError } from "../db";
import { isReadOnlyMachine } from "../config";
import { redactSecrets } from "../../shared/redaction";
import {
  AlertStateStore,
  buildEvolutionAlertDiscussionPrompt,
  EvolutionAlertDedupeStore,
} from "../alerts/alertStateStore";
import {
  buildEvolutionDiscussionPrompt,
  EvolutionBriefService,
  type BriefEvidenceCandidate,
} from "../evolution/briefService";
import {
  EvolutionAlertDiscussRequestSchema,
  EvolutionAlertInputSchema,
  EvolutionBriefGenerateRequestSchema,
  EvolutionDiscussRequestSchema,
} from "../../shared/evolutionProtocol";

interface EvolutionServices {
  briefs: EvolutionBriefService;
  alerts: EvolutionAlertDedupeStore;
  inFlightDiscuss: Map<string, Promise<unknown>>;
}

const servicesByCtx = new WeakMap<KernelContext, EvolutionServices>();

function getServices(ctx: KernelContext): EvolutionServices {
  let svc = servicesByCtx.get(ctx);
  if (!svc) {
    svc = {
      briefs: new EvolutionBriefService(ctx.dir),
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

function collectContextEvidence(ctx: KernelContext, windowStart: Date, projectId?: string): BriefEvidenceCandidate[] {
  const candidates: BriefEvidenceCandidate[] = [];
  const startMs = windowStart.getTime();

  // 1. Renewal red alerts from workflows module (check module health first, SF-2)
  try {
    if (ctx.healthy?.("workflows") !== false) {
      const renewals = ctx.readRenewals?.();
      for (const alert of renewals?.redAlerts ?? []) {
        candidates.push({
          title: `续费红灯：${alert.name || alert.id}`,
          rationale: alert.alertReason || `存在高优先级续费/到期提醒（${alert.name} · ${alert.nextDueDate}）`,
          evidence: [`renewals:${alert.id}`],
          priority: "p0",
          suggestedAction: "在续费页核对扣款日与取消/续费状态",
          sourceRef: `renewals:${alert.id}`,
        });
      }
    }
  } catch {
    /* optional source */
  }

  // 2. Unresolved evolution alerts from dedupe store
  try {
    const activeAlerts = getServices(ctx)
      .alerts.list()
      .filter((a) => !a.resolved && Date.parse(a.lastSeenAt) >= startMs);
    for (const a of activeAlerts) {
      candidates.push({
        title: a.title,
        rationale: a.summary,
        evidence: [`alert:${a.alertId ?? a.dedupeKey}`],
        priority: a.severity === "critical" ? "p0" : "p1",
        sourceRef: `alert:${a.alertId ?? a.dedupeKey}`,
      });
    }
  } catch {
    /* optional source */
  }

  // 3. Pending distill items from memory store (check module health first, SF-2)
  try {
    if (ctx.healthy?.("memory") !== false) {
      const pendingDistill = ctx.memory?.listPendingDistillItems?.() ?? [];
      if (pendingDistill.length > 0) {
        candidates.push({
          title: `${pendingDistill.length} 条知识沉淀待确认`,
          rationale: `最近沉淀出 ${pendingDistill.length} 条长期记忆候选，建议审阅落盘以防信息漂移`,
          evidence: pendingDistill.slice(0, 3).map((d) => `distill:${d.itemId}:${d.title}`),
          priority: "p1",
          suggestedAction: "在收件箱或记忆页逐条确认或忽略",
          sourceRef: "memory:distill",
        });
      }
    }
  } catch {
    /* optional source */
  }

  // 4. Recent error threads within window
  try {
    const recentErrors = (ctx.db?.threads?.() ?? []).filter(
      (t) =>
        !t.archived &&
        t.status === "error" &&
        (!projectId || t.projectId === projectId) &&
        Date.parse(t.updatedAt) >= startMs,
    );
    if (recentErrors.length > 0) {
      candidates.push({
        title: `${recentErrors.length} 条近期对话异常待排查`,
        rationale: `最近 3 天内有 ${recentErrors.length} 条对话处于 error 状态，可能暴露稳定或配置摩擦点`,
        evidence: recentErrors.slice(0, 3).map((t) => `thread:${t.threadId}:${t.title}`),
        priority: "p1",
        suggestedAction: "抽查失败对话并决定修复或归档",
        sourceRef: `threads:error:${recentErrors[0].threadId}`,
      });
    }
  } catch {
    /* optional source */
  }

  return candidates;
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
    if (id === "briefs") {
      if (method === "GET" && !action) {
        return svc.briefs.listBriefs();
      }
      if (method === "GET" && action && !sub) {
        const brief = svc.briefs.getBrief(action);
        if (!brief) throw httpError(404, "演进简报不存在");
        return brief;
      }
      if (method === "POST" && action === "generate" && !sub) {
        const parsed = EvolutionBriefGenerateRequestSchema.parse(req.data ?? {});
        const project = parsed.projectId
          ? ctx.db.projects().find((p) => p.projectId === parsed.projectId)
          : undefined;
        const useContextCollector = parsed.evidenceItems === undefined;
        const brief = await svc.briefs.generateBrief(parsed, {
          projectName: project?.name,
          collectEvidence: useContextCollector
            ? (win) => collectContextEvidence(ctx, win.windowStart, win.projectId)
            : undefined,
          onNotifyInbox: (created) => {
            ctx.notify?.({
              dedupKey: `evolution:brief:${created.briefId}`,
              title: created.title,
              message: created.summary,
              level: created.insufficientEvidence ? "info" : "warn",
              ...(created.projectId ? { projectId: created.projectId } : {}),
            });
            ctx.deliver?.({
              eventType: "evolution.brief",
              source: "evolution",
              title: created.title,
              body: created.summary,
              level: "info",
              dedupeKey: `evolution:brief:${created.briefId}`,
              payload: { briefId: created.briefId, inboxLink: created.inboxLink },
            });
          },
        });
        emitOverviewUpdated(ctx);
        return brief;
      }
      if (method === "POST" && action && sub === "archive") {
        const archived = svc.briefs.archiveBrief(action);
        if (!archived) throw httpError(404, "演进简报不存在");
        resolveAssociatedNotifications(ctx, [`evolution:brief:${archived.briefId}`]);
        emitOverviewUpdated(ctx);
        return archived;
      }
      if (method === "POST" && action && sub === "discuss") {
        const briefId = action;
        const opts = EvolutionDiscussRequestSchema.parse(req.data ?? {});
        const flightKey = `brief:${briefId}`;
        const existingFlight = svc.inFlightDiscuss.get(flightKey);
        if (existingFlight) return await existingFlight;

        const run = (async () => {
          const brief = svc.briefs.getBrief(briefId);
          if (!brief) throw httpError(404, "演进简报不存在");

          if (brief.discussionThreadId) {
            const existing = ctx.db.threads().find((t) => t.threadId === brief.discussionThreadId);
            if (existing) {
              resolveAssociatedNotifications(ctx, [`evolution:brief:${brief.briefId}`], existing.threadId);
              return { brief, thread: ctx.engine.meta.thread(existing), alreadyExisted: true };
            }
          }

          const { targetProject, entryId } = resolveTargetProjectAndEntry(
            ctx,
            [opts.projectId, brief.projectId],
            opts.entryId,
          );
          const bootstrapContext = buildEvolutionDiscussionPrompt(brief, opts.prompt);
          const created = await req.dispatch(
            new URL("/api/threads", req.url),
            "POST",
            {
              projectId: targetProject.projectId,
              entryId,
              title: `讨论：${brief.title}`.slice(0, 60),
              bootstrapContext,
            },
            req.headers,
          );
          const updatedBrief = svc.briefs.markDiscussionLinked(brief.briefId, created.threadId) ?? brief;
          resolveAssociatedNotifications(ctx, [`evolution:brief:${brief.briefId}`], created.threadId);
          emitOverviewUpdated(ctx);
          return { brief: updatedBrief, thread: created, alreadyExisted: false };
        })();

        svc.inFlightDiscuss.set(flightKey, run);
        try {
          return await run;
        } finally {
          svc.inFlightDiscuss.delete(flightKey);
        }
      }
      throw httpError(404, "Not found");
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
    const rawMsg = error instanceof Error && error.message ? error.message : "演进简报模块暂不可用";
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
      id: "evolution.periodic",
      intervalMs: 60_000,
      run: async () => {
        if (ctx.closing || ctx.machine.osKind !== "wsl" || isReadOnlyMachine(ctx.dir)) return;
      const svc = getServices(ctx);
      await syncRenewalRedAlertsToDedupe(ctx, svc);
      const created = await svc.briefs.generatePeriodicIfDue({
        collectEvidence: (win) => collectContextEvidence(ctx, win.windowStart, win.projectId),
        onNotifyInbox: (brief) => {
          if (brief.insufficientEvidence) return;
          ctx.notify?.({
            dedupKey: `evolution:brief:${brief.briefId}`,
            title: brief.title,
            message: brief.summary,
            level: "warn",
          });
        },
      });
      if (created) emitOverviewUpdated(ctx);
    },
    });
  }
});

export default evolution;
