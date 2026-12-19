import { setImmediate as yieldToLoop } from "node:timers/promises";
import { projectInboxAttention } from "../../shared/inboxAttention";
import { createHash } from "node:crypto";
import * as P from "../../shared/protocol";
import {
  classifyRenewalInboxBucket,
  evaluateQuotaAlertState,
  formatRenewalCountdown,
  isQuotaQueryOnlyMessage,
} from "../../shared/alertRules";
import { EvolutionBriefService } from "../evolution/briefService";
import {
  cleanDecisionClause,
  expandOverviewItemWithCompanionSubQuestions,
  isDecisionReceiptActiveForTodo,
  readLatestFinalizedCompanion,
  readMorningDecisionReceipts,
} from "../memory/decisionCoordinator";
import { withFinalizedAcceptanceTodos } from "../memory/ledgerAcceptanceProjection";
import { findReceiptForOverviewLedgerItem } from "../memory/overviewDecisions";
import type { KernelContext } from "../modules/context";
import { AlertStateStore } from "./alertStateStore";
import { evaluateUnifiedAlerts } from "./unifiedAlerts";

const SHARED_INBOX_SOURCE_KINDS = new Set<P.InboxSourceKind>([
  "renewal",
  "overview_decision",
  "overview_acceptance",
  "morning_decision",
  "evolution_brief",
  "distill_candidate",
  "whoami_proposal",
  "kb_sync",
]);

const SHARED_INBOX_KEY_RE =
  /^(?:renewal:|overview[-_](?:decision|acceptance):|morning[-_]decision:|evolution[-_]brief:|evolution:alert:|distill[-_]candidate:|whoami[-_]proposal:|kb_sync:|(?:ops:)?(?:backup:|restic)|missed:)/i;

function resolveInboxItemSharedScope(item: P.InboxItem & { sharedScope?: boolean }): boolean {
  if (typeof item.sharedScope === "boolean") return item.sharedScope;
  const payload = item.payload as { alert?: P.UnifiedAlertItem; sharedScope?: boolean } | undefined;
  if (typeof payload?.sharedScope === "boolean") return payload.sharedScope;
  if (SHARED_INBOX_SOURCE_KINDS.has(item.sourceKind)) return true;
  if (item.sourceKind === "unified_alert") {
    const alert = payload?.alert;
    const alertPayload = alert?.payload as { sharedScope?: boolean } | undefined;
    if (typeof alertPayload?.sharedScope === "boolean") return alertPayload.sharedScope;
    if (alert?.source === "account" || alert?.source === "mcp_auth" || alert?.source === "cli_auth") return false;
    if (alert?.source === "renewal" || alert?.source === "kb_sync") return true;
    const key = item.alertId || alert?.id || item.id;
    if (key && SHARED_INBOX_KEY_RE.test(key)) return true;
    return false;
  }
  const key = item.alertId || item.id;
  return Boolean(key && SHARED_INBOX_KEY_RE.test(key));
}

const GROUP_RANK: Record<P.InboxGroup, number> = {
  blocked: 0,
  decisions: 1,
  reminders: 2,
};

const SEVERITY_RANK: Record<P.InboxSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
};

function sanitizePart(raw: string): string {
  return raw.replace(/[/\\?#\s]+/g, "_");
}

function shortText(text: string, limit = 120): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

function timestampMs(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NEGATIVE_INFINITY;
}

function sourceLabelForUnifiedAlert(source: string): string {
  switch (source) {
    case "account":
      return "账号";
    case "mcp_auth":
      return "MCP 授权";
    case "cli_auth":
      return "CLI 登录";
    case "ops":
      return "运维";
    case "schedules":
      return "定时";
    case "renewal":
      return "续费";
    case "kb_sync":
      return "知识库";
    default:
      return "通知";
  }
}

function isOverviewAcceptance(item: P.LedgerItem): boolean {
  const status = String(item.overviewStatus);
  if (status === "closed" || status === "deferred" || item.deliveryStatus === "verified_done") return false;
  return (
    status === "awaiting_acceptance" ||
    status === "awaiting_verification" ||
    item.deliveryStatus === "ai_claimed_done" ||
    /待验收|awaiting[_ -]?verification/i.test([item.title, item.detail, item.suggestedAction ?? ""].join("\n"))
  );
}

function isOverviewDecision(item: P.LedgerItem): boolean {
  const status = String(item.overviewStatus);
  return (
    item.category === "awaiting_user" ||
    item.awaitingDecision === true ||
    status === "unhandled" ||
    status === "awaiting_user" ||
    /待拍板|等你定|待定|awaiting[_ -]?user/i.test([item.title, item.detail, item.suggestedAction ?? ""].join("\n"))
  );
}

/**
 * Backend unified read model for `GET /api/inbox` (F-087).
 * Aggregates unified alerts (honoring AlertStateStore ack/snooze suppression),
 * pending approvals, active gavel tickets, thread errors, renewals (L0 thresholds),
 * evolution briefs, memory proposals/distill candidates, overview decisions,
 * and gateway quota anomalies (§1.3 silent on quota-query-only failures).
 */
export async function buildInboxReadModel(
  ctx: KernelContext,
  now = Date.now(),
): Promise<Omit<P.InboxResponse, "items"> & { items: Array<P.InboxItem & { sharedScope: boolean }> }> {
  const nodeId = ctx.machine.machineId;
  const nowIso = new Date(now).toISOString();
  const items: Array<P.InboxItem & { sharedScope: boolean }> = [];
  const seenIds = new Set<string>();
  const sourceErrors: P.AlertSourceError[] = [];

  const pushError = (source: string, error: unknown) => {
    const message = error instanceof Error && error.message ? error.message : `${source} 读取失败`;
    sourceErrors.push({ source, message, at: nowIso });
  };

  // 1. Evaluate unified alerts FIRST so AlertStateStore reconciliation (reopens / expired snoozes)
  //    takes effect before reading suppressedIds(now).
  const unifiedRenewalIds = new Set<string>();
  const unifiedNotificationIds = new Set<string>();
  let unified: P.UnifiedAlertsResponse | undefined;
  try {
    unified = await evaluateUnifiedAlerts(ctx, now);
    sourceErrors.push(...unified.sourceErrors);
  } catch (error) {
    pushError("alerts", error);
  }

  const store = new AlertStateStore(ctx.dir);
  const suppressed = store.suppressedIds(now);
  const isSuppressed = (...candidateKeys: string[]) =>
    candidateKeys.some((k) => suppressed.has(k));
  const isSuppressedAtSeverity = (severity: P.InboxSeverity, ...candidateKeys: string[]) =>
    isSuppressed(...candidateKeys) && store.isSuppressedAtSeverity(candidateKeys, severity, now);

  const addItem = (item: P.InboxItem & { sharedScope?: boolean }) => {
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    const sharedScope = resolveInboxItemSharedScope(item);
    const enriched: P.InboxItem & { sharedScope: boolean } = {
      ...item,
      attention: projectInboxAttention(item),
      alertId: item.alertId ?? item.id,
      sharedScope,
      payload: { ...(item.payload ?? {}), sharedScope },
    };
    items.push(enriched);
  };

  for (const alert of unified?.alerts ?? []) {
    if (alert.source === "renewal") unifiedRenewalIds.add(alert.id);
    if (alert.source === "notification") unifiedNotificationIds.add(alert.id);
    if (alert.status !== "active") continue;
    const group: P.InboxGroup =
      alert.severity === "critical" ? "blocked" : alert.source === "renewal" ? "decisions" : "reminders";
    addItem({
      id: `unified:${nodeId}:${alert.id}`,
      group,
      sourceKind: "unified_alert",
      sourceLabel: sourceLabelForUnifiedAlert(alert.source),
      severity: alert.severity,
      title: alert.title,
      summary: alert.summary,
      nodeId,
      timestamp: alert.lastSeenAt,
      alertId: alert.id,
      status: alert.status,
      payload: { kind: "unified_alert", alert },
    });
  }

  // Let pending chat traffic through between independent synchronous inbox sources.
  await yieldToLoop();
  // 2. Pending tool approvals & thread errors
  try {
    const threads = ctx.db.threads?.() ?? [];
    const threadById = new Map(threads.map((t) => [t.threadId, t]));
    for (const approval of ctx.engine?.pending?.() ?? []) {
      const approvalItemId = `approval:${nodeId}:${approval.approvalId}`;
      const alertKey = `approval:${sanitizePart(approval.approvalId)}`;
      if (isSuppressed(alertKey, approvalItemId)) continue;
      const thread = threadById.get(approval.threadId);
      if (thread?.originKind === "room") continue;
      addItem({
        id: approvalItemId,
        group: "blocked",
        sourceKind: "approval",
        sourceLabel: "审批",
        severity: "critical",
        title: approval.title,
        summary: `对话「${thread?.title ?? approval.threadId}」正在等你许可`,
        nodeId,
        timestamp: approval.createdAt,
        alertId: approvalItemId,
        payload: { kind: "approval", threadId: approval.threadId, approval, ...(thread ? { thread } : {}) },
      });
    }
    const activeBotThreadByBot = new Map<string, string | null>();
    if (typeof ctx.bots?.list === "function") {
      for (const b of ctx.bots.list()) {
        if (b.mode === "persistent") activeBotThreadByBot.set(b.botId, b.activeThreadId ?? null);
      }
    }
    // Keep the existing wire category for older clients. The reply always goes to the original card.
    for (const { threadId, card } of ctx.engine?.pendingQuestions?.() ?? []) {
      const thread = threadById.get(threadId);
      if (!thread || thread.originKind === "room" || thread.archived || (card.status && card.status !== "pending")) continue;
      if (thread.botId && activeBotThreadByBot.has(thread.botId) && activeBotThreadByBot.get(thread.botId) !== threadId) continue;
      addItem({
        id: `question:${nodeId}:${threadId}:${sanitizePart(card.toolCallId)}`,
        group: "decisions",
        sourceKind: "notification",
        sourceLabel: "问答",
        severity: "warn",
        title: card.questions[0]?.question ?? "有问题等你回答",
        summary: `对话「${thread.title}」正在等你回答`,
        nodeId,
        timestamp: card.createdAt,
        payload: { kind: "question", threadId, toolCallId: card.toolCallId },
      });
    }
    for (const thread of threads) {
      if (thread.originKind === "room" || thread.archived || !["error", "load_error"].includes(thread.status)) continue;
      if (thread.botId && activeBotThreadByBot.has(thread.botId) && activeBotThreadByBot.get(thread.botId) !== thread.threadId) {
        continue;
      }
      const itemId = `thread-error:${nodeId}:${thread.threadId}`;
      if (isSuppressed(itemId, `thread_error:${sanitizePart(thread.threadId)}`)) continue;
      const message = thread.errorMessage ?? thread.loadErrorMessage ?? "对话运行出错，需要打开恢复";
      addItem({
        id: itemId,
        group: "blocked",
        sourceKind: "thread_error",
        sourceLabel: "报错",
        severity: "critical",
        title: thread.title || "未命名对话",
        summary: shortText(message),
        nodeId,
        timestamp: thread.updatedAt ?? thread.lastActivityAt,
        alertId: itemId,
        payload: { kind: "thread_error", threadId: thread.threadId, thread },
      });
    }
  } catch (error) {
    pushError("threads", error);
  }

  // 3. Pending Gavel tickets (excluding expired tickets)
  try {
    const tickets = ctx.gavel?.listTickets?.() ?? [];
    for (const gavel of tickets) {
      if (gavel.status !== "pending" || gavel.expiresAt <= now) continue;
      const itemId = `gavel:${nodeId}:${gavel.id}`;
      if (isSuppressed(itemId, `gavel:${sanitizePart(gavel.id)}`)) continue;
      const severity: P.InboxSeverity =
        gavel.category === "destructive_delete" || gavel.category === "spend_or_billing" ? "critical" : "warn";
      addItem({
        id: itemId,
        group: "decisions",
        sourceKind: "gavel",
        sourceLabel: "落槌",
        severity,
        title: gavel.summary,
        summary: `${gavel.caller}发起 · ${Math.max(0, Math.ceil((gavel.expiresAt - now) / 1000))} 秒后失效`,
        nodeId,
        timestamp: gavel.createdAt,
        alertId: itemId,
        payload: { kind: "gavel", gavel },
      });
    }
  } catch (error) {
    pushError("gavel", error);
  }

  // 4. Renewals requiring user confirmation or contradiction resolution (L0 single-source rules)
  const seenRenewalIds = new Set<string>();
  try {
    if (ctx.healthy?.("workflows") !== false && ctx.readRenewals) {
      const renewals = await ctx.readRenewals();
      for (const renewal of renewals.items ?? []) {
        seenRenewalIds.add(renewal.id);
        const alertId = `renewal:${sanitizePart(renewal.id)}`;
        const bucket = classifyRenewalInboxBucket(renewal);
        if (!bucket.include) continue;
        if (isSuppressedAtSeverity(bucket.severity, alertId, `renewal:${renewal.id}`)) continue;
        // Avoid duplicating urgent renewals already surfaced by unifiedAlerts unless not present there
        if (unifiedRenewalIds.has(alertId)) continue;
        const isFree = (renewal.method || "").trim() === "永久免费";
        const hasAnomalies = bucket.contradictionMessages.length > 0;
        const titleSuffix =
          isFree && hasAnomalies
            ? "存在台账矛盾"
            : renewal.pendingConfirm && !renewal.alertReason
              ? "待确认 · 网关同步"
              : formatRenewalCountdown(renewal);
        const summary =
          bucket.contradictionMessages.join("；") ||
          (renewal.pendingConfirm ? `待确认 · 网关同步 · ${renewal.costRaw} / ${renewal.cycle}` : "") ||
          renewal.alertReason ||
          [renewal.costRaw + " / " + renewal.cycle, renewal.method, renewal.category].filter(Boolean).join(" · ");
        addItem({
          id: `renewal:${renewal.id}`,
          group: bucket.group,
          sourceKind: "renewal",
          sourceLabel: "续费",
          severity: bucket.severity,
          title: `「${renewal.name}」${titleSuffix}`,
          summary,
          nodeId,
          timestamp: null,
          payload: { kind: "renewal", renewal },
        });
      }
    }
  } catch (error) {
    if (!sourceErrors.some((e) => e.source === "renewal")) {
      pushError("renewal", error);
    }
  }

  // 5. Unread evolution briefs
  const seenBriefIds = new Set<string>();
  try {
    const briefsResp = new EvolutionBriefService(ctx.dir).listBriefs();
    for (const brief of briefsResp.briefs) {
      if (brief.status !== "unread") {
        seenBriefIds.add(brief.briefId);
        continue;
      }
      const itemId = `evolution-brief:${brief.briefId}`;
      const severity: P.InboxSeverity = brief.insufficientEvidence ? "info" : "warn";
      if (isSuppressedAtSeverity(severity, itemId)) continue;
      seenBriefIds.add(brief.briefId);
      addItem({
        id: itemId,
        group: "decisions",
        sourceKind: "evolution_brief",
        sourceLabel: "演进简报",
        severity,
        title: brief.title,
        summary: shortText(brief.summary),
        nodeId,
        timestamp: brief.createdAt,
        payload: { kind: "evolution_brief", brief },
      });
    }
  } catch (error) {
    pushError("evolution", error);
  }

  await yieldToLoop();
  // 6. Unresolved notifications not already represented via unified_alert or evolution_brief
  try {
    for (const n of ctx.db.notifications?.() ?? []) {
      if (n.resolved) continue;
      if (isQuotaQueryOnlyMessage(n.title) || isQuotaQueryOnlyMessage(n.message)) continue;
      const unifiedId = `notification:${sanitizePart(n.notificationId)}`;
      if (unifiedNotificationIds.has(unifiedId)) continue;
      const severity: P.InboxSeverity = n.level === "error" ? "critical" : n.level === "warn" ? "warn" : "info";
      if (isSuppressedAtSeverity(severity, unifiedId, `notification:${nodeId}:${n.notificationId}`)) continue;
      if (n.dedupKey?.startsWith("renewal:")) {
        const renewalSuffix = n.dedupKey.slice(8);
        const baseRenewalId = renewalSuffix.split(":")[0] ?? renewalSuffix;
        if (
          seenRenewalIds.has(renewalSuffix) ||
          seenRenewalIds.has(baseRenewalId) ||
          isSuppressed(`renewal:${sanitizePart(renewalSuffix)}`, `renewal:${sanitizePart(baseRenewalId)}`)
        ) {
          continue;
        }
      }
      if (n.dedupKey?.startsWith("evolution:brief:") && seenBriefIds.has(n.dedupKey.slice("evolution:brief:".length))) {
        continue;
      }
      addItem({
        id: `notification:${nodeId}:${n.notificationId}`,
        group: "reminders",
        sourceKind: "notification",
        sourceLabel: "通知",
        severity,
        title: n.title,
        summary: shortText(n.message),
        nodeId,
        timestamp: n.createdAt,
        payload: { kind: "notification", notification: n },
      });
    }
  } catch (error) {
    if (!sourceErrors.some((e) => e.source === "notification")) {
      pushError("notification", error);
    }
  }

  // 7. Memory proposals, distill candidates, and overview decisions
  try {
    if (ctx.healthy?.("memory") !== false && ctx.memory) {
      for (const item of ctx.memory.listPendingDistillItems?.() ?? []) {
        if (item.resolution.status !== "pending_confirmation") continue;
        const itemId = `distill-candidate:${item.itemId}`;
        if (isSuppressed(itemId)) continue;
        const sourceLabel =
          item.kind === "kb" ? "沉淀 · 知识库" : item.kind === "workflow" ? "沉淀 · 工作流" : "沉淀 · 工具服务";
        addItem({
          id: itemId,
          group: "decisions",
          sourceKind: "distill_candidate",
          sourceLabel,
          severity: "warn",
          title: item.title,
          summary: shortText([item.projectName, item.reason].filter(Boolean).join(" · ")),
          nodeId,
          timestamp: item.resolution.updatedAt ?? item.evidence.anchors[0]?.createdAt ?? null,
          payload: { kind: "distill_candidate", distillItem: item },
        });
      }
    }
  } catch (error) {
    pushError("memory", error);
  }

  try {
    if (ctx.healthy?.("memory") !== false && ctx.getOverview) {
      await yieldToLoop();
      const overview = ctx.getOverview();
      const decisionReceipts = ctx.memory ? readMorningDecisionReceipts(ctx.memory) : {};
      const canExpandSubs = Boolean(
        ctx.memory &&
          typeof ctx.memory.listShelves === "function" &&
          typeof ctx.memory.kbDir === "string",
      );
      const latestCompanion = canExpandSubs ? readLatestFinalizedCompanion(ctx.memory!) : null;
      for (const ledgerItem of withFinalizedAcceptanceTodos(overview.decisions ?? [], latestCompanion, decisionReceipts)) {
        const acceptance = isOverviewAcceptance(ledgerItem);
        const status = String(ledgerItem.overviewStatus ?? "unhandled");
        if (!acceptance && status !== "unhandled" && status !== "awaiting_user") continue;
        if (!acceptance && !isOverviewDecision(ledgerItem)) continue;
        const matchedReceipt = findReceiptForOverviewLedgerItem(ledgerItem, decisionReceipts);
        if (isDecisionReceiptActiveForTodo(ledgerItem, matchedReceipt, acceptance, latestCompanion)) continue;
        const expandedSubs =
          !acceptance && canExpandSubs
            ? expandOverviewItemWithCompanionSubQuestions(ctx.memory!, ledgerItem, {
                latestCompanion,
                allReceipts: decisionReceipts,
              })
            : [];
        if (expandedSubs.length > 0) {
          for (const sub of expandedSubs) {
            const subClause = cleanDecisionClause(sub.subQuestionClause ?? sub.title);
            const subItemId = `overview-decision:${sub.decisionId}`;
            if (isSuppressed(subItemId)) continue;
            const subLedgerItem: P.LedgerItem = {
              ...ledgerItem,
              itemId: sub.decisionId,
              title: subClause,
              detail: sub.summary || subClause,
            };
            addItem({
              id: subItemId,
              group: "decisions",
              sourceKind: "overview_decision",
              sourceLabel: "总览",
              severity: "warn",
              title: subClause,
              summary: [ledgerItem.projectName, "总览.md 待定"].filter(Boolean).join(" · "),
              nodeId,
              timestamp: ledgerItem.updatedAt ?? ledgerItem.createdAt,
              payload: { kind: "overview_decision", ledgerItem: subLedgerItem, subQuestionClause: subClause },
            });
          }
          continue;
        }
        const kind: P.InboxSourceKind = acceptance ? "overview_acceptance" : "overview_decision";
        const itemId = `${acceptance ? "overview-acceptance" : "overview-decision"}:${ledgerItem.itemId}`;
        if (isSuppressed(itemId)) continue;
        addItem({
          id: itemId,
          group: "decisions",
          sourceKind: kind,
          sourceLabel: acceptance ? "验收" : "总览",
          severity: "warn",
          title: acceptance ? `验收：${ledgerItem.title}` : ledgerItem.title,
          summary: [
            ledgerItem.projectName,
            acceptance ? ledgerItem.deliveryEvidence.claimedSummary ?? "AI 说已完成，等你验收" : "总览.md 待定",
          ]
            .filter(Boolean)
            .join(" · "),
          nodeId,
          timestamp: ledgerItem.updatedAt ?? ledgerItem.createdAt,
          payload: {
            kind,
            ledgerItem,
            ...(acceptance && ledgerItem.morningAcceptance ? { morningAcceptance: ledgerItem.morningAcceptance } : {}),
          },
        });
      }
    }
  } catch (error) {
    pushError("overview", error);
  }

  // 8. Gateway quota anomalies (L0 evaluateQuotaAlertState; §1.3 silent on `unknown`)
  try {
    if (ctx.healthy?.("gateway") !== false && ctx.gateway?.getQuotas) {
      const quotas = await ctx.gateway.getQuotas();
      for (const quotaSource of quotas.sources ?? []) {
        const evaluation = evaluateQuotaAlertState(quotaSource, now);
        if (evaluation.state === "ok") continue;
        const itemId = `quota:${nodeId}:${quotaSource.id}`;
        const exhausted = evaluation.state === "exhausted";
        const severity: P.InboxSeverity = exhausted ? "critical" : "warn";
        if (isSuppressedAtSeverity(severity, itemId, `quota:${sanitizePart(quotaSource.id)}`)) continue;
        const pctText = evaluation.pct === null ? "余量未知" : `剩余 ${Math.round(evaluation.pct)}%`;
        addItem({
          id: itemId,
          group: exhausted ? "blocked" : "reminders",
          sourceKind: "quota",
          sourceLabel: "额度",
          severity,
          title: `「${quotaSource.name}」${exhausted ? "额度耗尽" : evaluation.soonReset ? "额度临近重置" : "额度偏低"}`,
          summary: [pctText, quotaSource.resetText, quotaSource.note].filter(Boolean).join(" · "),
          nodeId,
          timestamp: quotaSource.readAt ?? quotas.at ?? null,
          payload: { kind: "quota", quotaSource },
        });
      }
    }
  } catch (error) {
    pushError("quota", error);
  }

  items.sort(
    (a, b) =>
      GROUP_RANK[a.group] - GROUP_RANK[b.group] ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      timestampMs(b.timestamp) - timestampMs(a.timestamp) ||
      a.id.localeCompare(b.id),
  );

  const counts: P.InboxCounts = {
    total: items.length,
    blocked: items.filter((i) => i.group === "blocked").length,
    decisions: items.filter((i) => i.group === "decisions").length,
    reminders: items.filter((i) => i.group === "reminders").length,
    critical: items.filter((i) => i.severity === "critical").length,
    warn: items.filter((i) => i.severity === "warn").length,
    info: items.filter((i) => i.severity === "info").length,
  };

  const revisionDigest = createHash("sha256")
    .update(
      JSON.stringify({
        nodeId,
        items: items.map((i) => ({
          id: i.id,
          group: i.group,
          sourceKind: i.sourceKind,
          severity: i.severity,
          title: i.title,
          summary: i.summary,
          status: i.status ?? null,
          attention: i.attention,
        })),
        sourceErrors: sourceErrors
          .map((e) => ({ source: e.source, message: e.message }))
          .sort((a, b) => a.source.localeCompare(b.source) || a.message.localeCompare(b.message)),
      }),
    )
    .digest("hex")
    .slice(0, 16);

  return {
    revision: `inbox-${revisionDigest}`,
    generatedAt: nowIso,
    nodeId,
    items,
    counts,
    sourceErrors,
    suppressedKeys: store.listSuppressedEntries(now),
  };
}
