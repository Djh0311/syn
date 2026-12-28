import { FeishuEvents } from "../feishuEvents";
import { redactSecrets } from "../../shared/redaction";
import { z } from "zod";
import { OperationFailure, defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import * as P from "../../shared/protocol";
import { httpError } from "../db";
import { notificationPolicy, ownerDecision, retiredDigest, staleNotification, AlertStateStore, shouldSuppressionOverwrite } from "../alerts/alertStateStore";
import { buildInboxReadModel } from "../alerts/inboxReadModel";
import { evaluateUnifiedAlerts } from "../alerts/unifiedAlerts";
import { isReadOnlyMachine } from "../config";
import { invalidateOpsResponseCaches } from "./machinesOpsRead";
import { getPeerBridge, PeerBackoffError, SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS } from "../peerBridge";

const SUPPRESSION_RECONCILE_TIMEOUT_MS = 5_000;
const SUPPRESSION_SCOPE = "suppressions";
const SHARED_ALERT_ID_RE =
  /^(?:renewal:|overview[-_](?:decision|acceptance):|morning[-_]decision:|evolution[-_]brief:|evolution:alert:|distill[-_]candidate:|whoami[-_]proposal:|kb_sync:|(?:ops:)?(?:backup:|restic)|missed:)/i;

function unwrapAlertScopeKey(alertId: string): string {
  if (!alertId.startsWith("unified:")) return alertId;
  const parts = alertId.split(":");
  return parts.length >= 3 ? parts.slice(2).join(":") : alertId;
}

function isSharedAlertScope(alertId: string, alert?: P.UnifiedAlertItem, body?: unknown): boolean {
  if (alert?.source === "renewal" || alert?.source === "kb_sync") return true;
  if ((alert?.payload as { sharedScope?: boolean } | undefined)?.sharedScope === true) return true;
  if ((body as { sharedScope?: boolean } | undefined)?.sharedScope === true) return true;
  return SHARED_ALERT_ID_RE.test(alertId) || SHARED_ALERT_ID_RE.test(unwrapAlertScopeKey(alertId));
}

function extractPropagatedMeta(body: unknown): {
  nodeId?: string;
  source?: string;
  severity?: P.UnifiedAlertSeverity;
  title?: string;
  summary?: string;
  fingerprint?: string;
} {
  if (!body || typeof body !== "object") return {};
  const raw = body as Record<string, unknown>;
  const sev = raw.severity;
  const severity = sev === "critical" || sev === "warn" || sev === "info" ? sev : undefined;
  return {
    nodeId: typeof raw.nodeId === "string" && raw.nodeId ? raw.nodeId : undefined,
    source: typeof raw.source === "string" && raw.source ? raw.source : undefined,
    severity,
    title: typeof raw.title === "string" && raw.title ? raw.title : undefined,
    summary: typeof raw.summary === "string" && raw.summary ? raw.summary : undefined,
    fingerprint: typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : undefined,
  };
}

function getConfiguredRemotePeers(ctx: KernelContext) {
  const configs = typeof ctx.nodeConfigs === "function" ? ctx.nodeConfigs() : [];
  return configs.filter((n) => !n.isLocal && Boolean(n.baseUrl?.trim()) && Boolean(n.token?.trim()));
}

function getOnlinePeers(ctx: KernelContext) {
  const onlineById = new Map((ctx.lastNodeStatus ?? []).map((n) => [n.nodeId, n.online]));
  return getConfiguredRemotePeers(ctx).filter((n) => onlineById.get(n.nodeId) !== false);
}

function buildPeerSuppressionPayload(
  alert: P.UnifiedAlertItem | undefined,
  extra: Record<string, unknown>,
): string {
  const updatedAt =
    typeof extra.updatedAt === "string"
      ? extra.updatedAt
      : typeof extra.ackedAt === "string"
        ? extra.ackedAt
        : alert?.ackedAt ?? alert?.lastSeenAt ?? new Date().toISOString();
  return JSON.stringify({
    ...extra,
    updatedAt,
    propagated: true,
    sharedScope: true,
    ...(alert
      ? {
          nodeId: alert.nodeId,
          source: alert.source,
          severity: alert.severity,
          title: alert.title,
          summary: alert.summary,
          fingerprint: alert.fingerprint,
          snoozedUntil: alert.snoozedUntil,
          ackedAt: alert.ackedAt,
        }
      : {}),
  });
}

async function postPeerAlertSuppression(
  ctx: KernelContext,
  peer: { nodeId: string; baseUrl: string; token: string },
  alertId: string,
  action: "ack" | "snooze" | "unack",
  payload: string,
  opts?: { skipIfBackedOff?: boolean },
): Promise<void> {
  try {
    const res = await getPeerBridge(ctx.dir).fetch(peer, `/api/alerts/${encodeURIComponent(alertId)}/${action}`, {
      method: "POST",
      body: payload,
      timeoutMs: SUPPRESSION_RECONCILE_TIMEOUT_MS,
      signal: ctx.shutdown?.signal,
      skipIfBackedOff: opts?.skipIfBackedOff,
      scope: SUPPRESSION_SCOPE,
      backoffScheduleMs: SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
    });
    if (!res.ok) {
      console.warn(`[Alerts] 向节点 ${peer.nodeId} 同步 ${action}(${alertId}) 返回 HTTP ${res.status}`);
    }
  } catch (err) {
    if (err instanceof PeerBackoffError) return;
    console.warn(
      `[Alerts] 向节点 ${peer.nodeId} 同步 ${action}(${alertId}) 失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function propagateAlertActionToPeers(
  ctx: KernelContext,
  alertId: string,
  action: "ack" | "snooze" | "unack",
  opts: { alert: P.UnifiedAlertItem; snoozeReq?: P.SnoozeAlertRequest },
): Promise<void> {
  if (ctx.closing) return;
  const peers = getOnlinePeers(ctx);
  if (!peers.length) return;
  const payload = buildPeerSuppressionPayload(opts.alert, {
    ...(opts.snoozeReq ?? {}),
    updatedAt: action === "unack" ? (opts.alert.reopenedAt ?? opts.alert.lastSeenAt) : (opts.alert.ackedAt ?? opts.alert.lastSeenAt),
  });
  await Promise.allSettled(
    peers.map((peer) => postPeerAlertSuppression(ctx, peer, alertId, action, payload, { skipIfBackedOff: true })),
  );
}

const inFlightReconcile = new WeakMap<KernelContext, Promise<void>>();

/**
 * Non-blocking background reconciliation of shared alert suppressions across online paired peers.
 * Never blocks `/api/inbox` or fast nodes, and preserves original `snoozedUntil` timestamps.
 */
export async function reconcileSharedSuppressionsWithPeers(ctx: KernelContext): Promise<void> {
  if (ctx.closing || ctx.shutdown?.signal.aborted) return;
  const existing = inFlightReconcile.get(ctx);
  if (existing) return existing;
  const task = runReconcileSharedSuppressions(ctx).finally(() => {
    inFlightReconcile.delete(ctx);
  });
  inFlightReconcile.set(ctx, task);
  return task;
}

async function runReconcileSharedSuppressions(ctx: KernelContext): Promise<void> {
  const peers = getConfiguredRemotePeers(ctx);
  if (!peers.length) return;
  const bridge = getPeerBridge(ctx.dir);
  const store = new AlertStateStore(ctx.dir);
  const now = Date.now();
  const localMap = new Map(
    store
      .listSuppressedEntries(now)
      .filter((e) => isSharedAlertScope(e.key))
      .map((e) => [e.key, e]),
  );
  const localAlertsById = new Map(store.list(now).map((a) => [a.id, a]));
  let anyLocalUpdated = false;

  await Promise.allSettled(
    peers.map(async (peer) => {
      if (ctx.closing || ctx.shutdown?.signal.aborted) return;
      if (bridge.isInBackoff(peer.nodeId) || bridge.isInBackoff(peer.nodeId, Date.now(), SUPPRESSION_SCOPE)) return;
      let payload: Partial<P.InboxResponse>;
      try {
        let res = await bridge.fetch(peer, "/api/alerts/suppressions", {
          method: "GET",
          timeoutMs: SUPPRESSION_RECONCILE_TIMEOUT_MS,
          signal: ctx.shutdown?.signal,
          skipIfBackedOff: true,
          scope: SUPPRESSION_SCOPE,
          backoffScheduleMs: SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
        });
        if (res.status === 404) {
          // Legacy peer without lightweight /api/alerts/suppressions endpoint: fall back once to /api/inbox.
          res = await bridge.fetch(peer, "/api/inbox", {
            method: "GET",
            timeoutMs: SUPPRESSION_RECONCILE_TIMEOUT_MS,
            signal: ctx.shutdown?.signal,
            skipIfBackedOff: true,
            scope: SUPPRESSION_SCOPE,
            backoffScheduleMs: SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
          });
        }
        if (!res.ok) {
          bridge.recordFailure(peer.nodeId, `HTTP ${res.status}`, Date.now(), {
            scope: SUPPRESSION_SCOPE,
            backoffScheduleMs: SUPPRESSION_PEER_BACKOFF_SCHEDULE_MS,
          });
          console.warn(`[Alerts] 拉取节点 ${peer.nodeId} 抑制状态对账返回 HTTP ${res.status}`);
          return;
        }
        payload = (await res.json()) as Partial<P.InboxResponse>;
      } catch (err) {
        if (err instanceof PeerBackoffError) return;
        console.warn(
          `[Alerts] 拉取节点 ${peer.nodeId} 抑制状态对账失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      bridge.recordSuccess(peer.nodeId, SUPPRESSION_SCOPE);
      if (!Array.isArray(payload?.suppressedKeys)) return;
      const peerMap = new Map(
        payload.suppressedKeys
          .filter((e) => e && typeof e.key === "string" && isSharedAlertScope(e.key))
          .map((e) => [e.key, e]),
      );

      for (const [key, entry] of peerMap) {
        if (entry.status === "acked") {
          const saved = store.recordExternalSuppression({
            id: key,
            action: "ack",
            ackedAt: entry.updatedAt,
            updatedAt: entry.updatedAt,
            nodeId: peer.nodeId,
          });
          if (saved) {
            localMap.set(key, { key, status: "acked", updatedAt: saved.ackedAt ?? entry.updatedAt });
            anyLocalUpdated = true;
          }
        } else if (entry.status === "snoozed" && entry.until) {
          const saved = store.recordExternalSuppression({
            id: key,
            action: "snooze",
            snoozedUntil: entry.until,
            updatedAt: entry.updatedAt,
            nodeId: peer.nodeId,
          });
          if (saved) {
            localMap.set(key, {
              key,
              status: "snoozed",
              until: saved.snoozedUntil ?? entry.until,
              updatedAt: entry.updatedAt,
            });
            anyLocalUpdated = true;
          }
        }
      }

      const pushNow = Date.now();
      for (const [key, entry] of localMap) {
        if (ctx.closing || ctx.shutdown?.signal.aborted) continue;
        const peerEntry = peerMap.get(key);
        if (peerEntry && !shouldSuppressionOverwrite(peerEntry, entry, pushNow)) continue;
        const alert = localAlertsById.get(key);
        if (entry.status === "acked") {
          const ackedAt = alert?.ackedAt ?? entry.updatedAt;
          const payloadStr = buildPeerSuppressionPayload(alert, { ackedAt, updatedAt: ackedAt });
          await postPeerAlertSuppression(ctx, peer, key, "ack", payloadStr);
        } else if (entry.status === "snoozed" && entry.until) {
          const remainingMs = Date.parse(entry.until) - Date.now();
          if (remainingMs <= 0) continue;
          const durationMs = Math.min(30 * 86_400_000, Math.max(1, Math.round(remainingMs)));
          const payloadStr = buildPeerSuppressionPayload(alert, {
            durationMs,
            snoozedUntil: entry.until,
            updatedAt: entry.updatedAt,
          });
          await postPeerAlertSuppression(ctx, peer, key, "snooze", payloadStr);
        }
      }
    }),
  );

  if (anyLocalUpdated && !ctx.closing) {
    ctx.bus.emit({ type: "alerts-updated", at: new Date().toISOString() });
  }
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { db, bus, notify } = ctx;
  const { section, id, action, method, data } = req;
  if (id === "feishu") {
    const service = services.get(ctx)!;
    if (method === "GET" && !action) return service.get();
    if (method === "PATCH" && !action) {
      const updated = service.update(data);
      invalidateOpsResponseCaches();
      bus.emit({ type: "ops-updated" });
      return updated;
    }
    if (method === "POST" && action === "test") {
      try { return await service.test(); }
      catch (error) {
        const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
        if (status && status >= 400 && status < 500) throw error;
        const msg = error instanceof Error && error.message ? redactSecrets(error.message) : "飞书消息发送失败";
        return new OperationFailure(httpError(502, msg));
      }
    }
  }
  if (id === "deliveries" && !req.sub) {
    if (!action && method === "GET")
      return ctx.outbox.replay(P.ReplayNotificationsRequest.parse(replayQuery(req.url)));
    if (action === "ack" && method === "POST") {
      const { consumerId, cursor } = P.ConsumerAck.parse(data);
      return ctx.outbox.ack(consumerId, cursor);
    }
    if (action === "dispatch" && method === "POST") {
      const request = P.DispatchNotificationRequest.parse(data);
      const digest = { title: request.title, dedupKey: request.dedupeKey ?? request.eventType };
      if (!ownerDecision(digest) && retiredDigest(digest)) throw httpError(410, "该后台汇总已停止前台推送");
      return ctx.deliver(request);
    }
  }
  if (section === "inbox") {
    if (!id && !action && method === "GET") {
      return await buildInboxReadModel(ctx);
    }
    throw httpError(404, "Not found");
  }
  if (section === "alerts") {
    if (!id && !action && method === "GET") {
      return await evaluateUnifiedAlerts(ctx);
    }
    if (method === "GET" && id === "suppressions" && !action) {
      const store = new AlertStateStore(ctx.dir);
      const now = Date.now();
      return {
        nodeId: ctx.machine.machineId,
        generatedAt: new Date(now).toISOString(),
        suppressedKeys: store.listSuppressedEntries(now),
      };
    }
    const store = new AlertStateStore(ctx.dir);
    const seedFromInbox = async (alertId: string) => {
      const inbox = await buildInboxReadModel(ctx);
      const match = inbox.items.find((i) => i.alertId === alertId || i.id === alertId);
      if (!match) return false;
      store.seedInboxItem(match, alertId);
      return true;
    };
    if (method === "POST" && action === "ack" && id) {
      const alertId = decodeURIComponent(id);
      const propagated = Boolean((data as { propagated?: boolean } | undefined)?.propagated);
      const rawAckedAt =
        data && typeof data === "object" && typeof (data as { ackedAt?: unknown }).ackedAt === "string"
          ? (data as { ackedAt: string }).ackedAt
          : undefined;
      const rawUpdatedAt =
        data && typeof data === "object" && typeof (data as { updatedAt?: unknown }).updatedAt === "string"
          ? (data as { updatedAt: string }).updatedAt
          : undefined;
      let alert = propagated
        ? store.recordExternalSuppression({
            id: alertId,
            action: "ack",
            ackedAt: rawAckedAt,
            updatedAt: rawUpdatedAt ?? rawAckedAt,
            ...extractPropagatedMeta(data),
          })
        : store.ack(alertId);
      if (!alert && propagated) {
        const current = store.get(alertId, Date.now());
        if (current && (current.status === "acked" || current.status === "snoozed")) {
          return { ok: true as const, alert: current, skipped: true as const };
        }
      }
      if (!alert && !propagated) {
        await evaluateUnifiedAlerts(ctx);
        alert = store.ack(alertId);
      }
      if (!alert && !propagated && (await seedFromInbox(alertId))) {
        alert = store.ack(alertId);
      }
      if (!alert) throw httpError(404, "提醒不存在或已恢复");
      bus.emit({ type: "alerts-updated", at: new Date().toISOString() });
      if (!propagated && isSharedAlertScope(alertId, alert, data)) {
        void propagateAlertActionToPeers(ctx, alertId, "ack", { alert }).catch((err) => {
          console.warn("[Alerts] ack 跨节点同步失败:", err instanceof Error ? err.message : String(err));
        });
      }
      return { ok: true as const, alert };
    }
    if (method === "POST" && action === "snooze" && id) {
      const alertId = decodeURIComponent(id);
      const propagated = Boolean((data as { propagated?: boolean } | undefined)?.propagated);
      const rawSnoozedUntil =
        data && typeof data === "object" && typeof (data as { snoozedUntil?: unknown }).snoozedUntil === "string"
          ? (data as { snoozedUntil: string }).snoozedUntil
          : undefined;
      const rawUpdatedAt =
        data && typeof data === "object" && typeof (data as { updatedAt?: unknown }).updatedAt === "string"
          ? (data as { updatedAt: string }).updatedAt
          : undefined;
      const parsed = propagated && rawSnoozedUntil ? undefined : P.SnoozeAlertRequest.parse(data);
      let alert = propagated
        ? store.recordExternalSuppression({
            id: alertId,
            action: "snooze",
            snoozeReq: parsed,
            snoozedUntil: rawSnoozedUntil,
            updatedAt: rawUpdatedAt,
            ...extractPropagatedMeta(data),
          })
        : store.snooze(alertId, parsed!);
      if (!alert && propagated) {
        const current = store.get(alertId, Date.now());
        if (current && (current.status === "acked" || current.status === "snoozed")) {
          return { ok: true as const, alert: current, skipped: true as const };
        }
      }
      if (!alert && !propagated) {
        await evaluateUnifiedAlerts(ctx);
        alert = store.snooze(alertId, parsed!);
      }
      if (!alert && !propagated && (await seedFromInbox(alertId))) {
        alert = store.snooze(alertId, parsed!);
      }
      if (!alert) throw httpError(404, "提醒不存在或已恢复");
      bus.emit({ type: "alerts-updated", at: new Date().toISOString() });
      if (!propagated && isSharedAlertScope(alertId, alert, data)) {
        void propagateAlertActionToPeers(ctx, alertId, "snooze", { alert, snoozeReq: parsed }).catch((err) => {
          console.warn("[Alerts] snooze 跨节点同步失败:", err instanceof Error ? err.message : String(err));
        });
      }
      return { ok: true as const, alert };
    }
    if (method === "POST" && action === "unack" && id) {
      const alertId = decodeURIComponent(id);
      const propagated = Boolean((data as { propagated?: boolean } | undefined)?.propagated);
      const rawUpdatedAt =
        data && typeof data === "object" && typeof (data as { updatedAt?: unknown }).updatedAt === "string"
          ? (data as { updatedAt: string }).updatedAt
          : undefined;
      const alert = propagated
        ? store.recordExternalSuppression({
            id: alertId,
            action: "reopen",
            updatedAt: rawUpdatedAt,
            ...extractPropagatedMeta(data),
          })
        : store.reopen(alertId);
      if (!alert && propagated) {
        const current = store.get(alertId, Date.now());
        if (current && current.status === "active") {
          return { ok: true as const, alert: current, skipped: true as const };
        }
        return { ok: true as const, skipped: true as const };
      }
      if (!alert) throw httpError(404, "提醒不存在或已恢复");
      bus.emit({ type: "alerts-updated", at: new Date().toISOString() });
      if (!propagated && isSharedAlertScope(alertId, alert, data)) {
        void propagateAlertActionToPeers(ctx, alertId, "unack", { alert }).catch((err) => {
          console.warn("[Alerts] unack 跨节点同步失败:", err instanceof Error ? err.message : String(err));
        });
      }
      return { ok: true as const, alert };
    }
    throw httpError(404, "Not found");
  }
  if (section === "notifications") {
    if (!id && method === "GET") {
      const policy = notificationPolicy(ctx.dir);
      const now = Date.now();
      return db.notifications().filter(n => !staleNotification(n, policy, now));
    }
    if (!id && method === "POST") {
      const request = P.CreateNotificationRequest.parse(data);
      if (!ownerDecision(request) && retiredDigest(request)) throw httpError(410, "该后台汇总已停止前台推送");
      return notify(request);
    }
    if (action === "resolve" && method === "POST") {
      const notification = db.updateNotification(id, { resolved: true });
      bus.emit({ type: "notification-resolved", notification });
      return notification;
    }
    if (action === "unresolve" && method === "POST" && id) {
      const notification = db.updateNotification(id, { resolved: false });
      const nowIso = new Date().toISOString();
      bus.emit({ type: "notification-resolved", notification });
      bus.emit({ type: "alerts-updated", at: nowIso });
      bus.emit({ type: "overview-updated", reason: "notification-unresolve", updatedAt: nowIso });
      return notification;
    }
  }
  throw httpError(404, "Not found");
}
export function replayQuery(url: URL) {
  const q = url.searchParams;
  return {
    consumerId: q.get("consumerId") ?? undefined,
    afterCursor: q.has("afterCursor") ? Number(q.get("afterCursor")) : undefined,
    limit: q.has("limit") ? Number(q.get("limit")) : undefined,
    eventTypes: q.has("eventTypes") ? q.getAll("eventTypes").flatMap((e) => e.split(",")) : undefined,
  };
}

const services = new WeakMap<KernelContext, FeishuEvents>();
export default { ...defineDomain("notifications", ["notifications", "alerts", "inbox"], handle, init),
  async dispose() {
    for (const timer of reconcileTimers) clearInterval(timer);
    reconcileTimers.clear();
    for (const timer of startupReconcileTimers) clearTimeout(timer);
    startupReconcileTimers.clear();
    for (const unsub of peerOnlineUnsubs) unsub();
    peerOnlineUnsubs.clear();
    await Promise.all([...active].map(s => s.stop()));
    active.clear();
  } };
const active = new Set<FeishuEvents>();
const reconcileTimers = new Set<ReturnType<typeof setInterval>>();
const startupReconcileTimers = new Set<ReturnType<typeof setTimeout>>();
const peerOnlineUnsubs = new Set<() => void>();

function init(ctx: KernelContext) {
  const id = "notifications";
  if (!isReadOnlyMachine(ctx.dir) && typeof ctx.db?.notifications === "function") {
    const policy = notificationPolicy(ctx.dir);
    const now = Date.now();
    for (const n of ctx.db.notifications()) {
      if (!n.resolved && staleNotification(n, policy, now)) ctx.db.updateNotification(n.notificationId, { resolved: true });
    }
  }
  const feishu = new FeishuEvents(ctx.dir, ctx.outbox);
  const canSendFeishu = !isReadOnlyMachine(ctx.dir) && ctx.machine?.osKind !== "mac";
  services.set(ctx, feishu); active.add(feishu);
  if (canSendFeishu) feishu.start();
  const pushFeishu = (...args: Parameters<FeishuEvents["enqueue"]>) => {
    if (!canSendFeishu) return;
    try { if (feishu.hasConfig()) feishu.enqueue(...args); }
    catch { console.warn("飞书事件入队失败，请检查通知配置"); }
  };
  const { deliver } = ctx;
  function desktop(
    thread: P.ThreadRecord,
    kind: "turn_completed" | "approval_required" | "turn_error",
    message: string,
  ) {
    if (thread.originKind !== "user") return;
    const options = P.resolveNotificationSettings(ctx.engine.meta.safeSettings().notifications);
    const flag = {
      turn_completed: "onComplete",
      approval_required: "onApproval",
      turn_error: "onError",
    } as const;
    if (!options?.desktop || !options[flag[kind]]) return;
    deliver({
      eventType: kind,
      source: "desktop",
      level: kind === "turn_error" ? "error" : kind === "approval_required" ? "warning" : "info",
      title: { turn_completed: "对话已完成", approval_required: "需要你确认", turn_error: "对话遇到问题" }[
        kind
      ],
      body: redactSecrets(message).slice(0, 240),
      threadId: thread.threadId,
      payload: { threadId: thread.threadId, projectId: thread.projectId, kind },
    });
  }
  const settledErrorThreads = new Map<string, string>();
  ctx.events.on("thread.settled", id, (p) => {
    const { thread, outcome, willContinueCloseout } = z
      .object({
        thread: P.ThreadRecord,
        outcome: z.string(),
        willContinueCloseout: z.boolean().optional(),
      })
      .parse(p);
    if (thread.originKind === "room") return;
    if (outcome === "ok" && willContinueCloseout) return;
    const scheduled = thread.originKind === "schedule" || thread.originKind === "bot";
    if (outcome === "ok" || outcome === "error") pushFeishu(
      scheduled ? (outcome === "ok" ? "scheduleComplete" : "scheduleError") : (outcome === "ok" ? "complete" : "error"),
      scheduled ? (outcome === "ok" ? "定时任务完成" : "定时任务失败") : (outcome === "ok" ? "对话完成" : "对话报错"),
      outcome === "error" ? thread.errorMessage ?? thread.title : thread.title, thread.threadId + ":" + thread.updatedAt + ":" + outcome, thread.threadId);
    if (outcome === "ok") desktop(thread, "turn_completed", thread.title);
    if (outcome === "error") {
      settledErrorThreads.set(thread.threadId, thread.updatedAt);
      desktop(thread, "turn_error", thread.errorMessage ?? thread.title);
    }
  });
  ctx.events.on("turn_error", id, (p) => {
    const e = z.object({ threadId: z.string(), message: z.string(), eventId: z.string().optional() }).parse(p);
    const thread = ctx.db.thread(e.threadId);
    if (thread.originKind === "room") return;
    if (settledErrorThreads.get(e.threadId) === thread.updatedAt) return;
    pushFeishu(thread.originKind === "schedule" || thread.originKind === "bot" ? "scheduleError" : "error",
      "运行报错", e.message, e.eventId ?? e.threadId + ":" + thread.updatedAt + ":error", e.threadId);
  });
  ctx.events.on("approval.requested", id, (p) => {
    const approval = P.PendingApproval.parse(p);
    const approvalThread = ctx.db.thread(approval.threadId);
    if (approvalThread.originKind === "room") return;
    pushFeishu("approval", "待你批准", approval.title, approval.approvalId, approval.threadId);
    desktop(approvalThread, "approval_required", approval.title);
  });
  ctx.events.on("notification.created", id, (p) => {
    const n = P.NotificationRecord.parse(p);
    if (!ownerDecision(n) && retiredDigest(n)) return;
    deliver({
      eventType: "notification.created",
      source: "kernel",
      title: n.title,
      body: n.message,
      level: n.level,
      threadId: n.threadId ?? undefined,
    });
  });
  ctx.events.on("gavel.requested", id, (p) => {
    const t = P.GavelTicket.parse(p);
    pushFeishu("gavel", "落槌确认单", t.summary, t.id);
    deliver({
      eventType: "gavel.requested",
      source: "governance",
      title: t.summary,
      body: t.category,
      level: "warning",
      dedupeKey: "gavel:" + t.id,
    });
  });
  ctx.events.on("job.dead", id, (p) => {
    const j = P.BackgroundJob.parse(p);
    pushFeishu("jobDead", "后台任务死信告警", j.lastError ?? j.kind, j.id + ":" + j.finishedAt);
    deliver({
      eventType: "job.dead",
      source: "jobs",
      title: j.kind,
      body: j.lastError ?? "",
      level: "error",
      dedupeKey: "job:" + j.id + ":" + j.finishedAt,
    });
  });
  const triggerReconcile = (reason: string) => {
    void reconcileSharedSuppressionsWithPeers(ctx).catch((err) => {
      console.warn(`[Alerts] ${reason}对账失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  const bridge = getPeerBridge(ctx.dir);
  ctx.events.on("nodes.updated", id, () => {
    bridge.clearAll();
    triggerReconcile("节点更新");
  });
  const unsubOnline = bridge.onPeerOnline((nodeId) => {
    if (!ctx.closing && !ctx.shutdown?.signal.aborted) {
      triggerReconcile(`节点上线(${nodeId})`);
    }
  });
  peerOnlineUnsubs.add(unsubOnline);
  const startupTimer = setTimeout(() => {
    startupReconcileTimers.delete(startupTimer);
    triggerReconcile("启动");
  }, 1000);
  startupTimer.unref?.();
  startupReconcileTimers.add(startupTimer);
  const reconcileTimer = setInterval(() => triggerReconcile("周期"), 60_000);
  reconcileTimer.unref?.();
  reconcileTimers.add(reconcileTimer);
  ctx.shutdown?.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(startupTimer);
      startupReconcileTimers.delete(startupTimer);
      clearInterval(reconcileTimer);
      reconcileTimers.delete(reconcileTimer);
      unsubOnline();
      peerOnlineUnsubs.delete(unsubOnline);
    },
    { once: true },
  );
}