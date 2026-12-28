import { useState, type ReactNode } from "react";
import { AlertTriangle, Bell, Check, MessageSquarePlus, Shield, Sparkles, X } from "lucide-react";
import { formatTime } from "../../../../shared/format";
import type { GavelTicket, KbSyncPublishResult } from "../../../../shared/protocol";
import type { NodeEntry, UnifiedInboxItem } from "../../../store/unifiedInbox";
import * as wb from "../../../store/workbenchStore";
import { ApprovalCard } from "../../../widgets/ChatCore/ChatTranscript";
import { callerLabel, gavelTitle } from "../../../widgets/GavelModal";
import { readAgeLabel } from "../../../store/gatewayLabels";
import { InboxDetailQuickBar } from "../InboxDetailQuickBar";
import { Btn, Card, Dot, Tag } from "../../../ui";
import {
  humanizeAlertText,
  QUOTA_ACCOUNT_STATE_LABELS,
  QUOTA_HEALTH_LABELS,
  QUOTA_KIND_LABELS,
  quotaWindowRows,
  readPayload,
  requiresInboxDecision,
  SCHEDULE_SOURCE_LABELS,
  shortInboxTitle,
  startInboxDiscussion,
  type InboxDestinationInfo,
  type InboxSnoozeSpec,
  type RunDetail,
  type UnifiedAlertLike,
} from "./inboxHelpers";
import { QuestionCard } from "../../../widgets/ChatCore/QuestionCard";
import { InboxHighRiskConfirmBar, submitInboxDecisionWithGuard } from "./InboxHighRiskConfirmBar";
import { DetailFrame, stripInlineMarkdown } from "./InboxQueueStrip";
import { RenewalDetail } from "./InboxRenewalDetail";
import { ThreadErrorDetail } from "./InboxThreadErrorActions";
import { InboxUnifiedAlertDetail } from "./InboxUnifiedAlertDetail";
import { InboxAcceptanceDetail } from "./InboxAcceptanceDetail";

export type InboxHandledHandler = (
  item: UnifiedInboxItem,
  message: string,
  opts?: { undoable?: boolean; auditId?: string },
) => void;

function ApprovalDetail({
  item,
  online,
  openThread,
}: {
  item: UnifiedInboxItem;
  online: boolean;
  openThread: (nodeId: string, threadId: string) => void;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "approval") return null;
  const { approval } = payload;
  return (
    <div className="space-y-3">
      <ApprovalCard nodeId={item.nodeId} approval={approval} pending online={online} />
      <div className="flex justify-end">
        <Btn size="xs" variant="outline" onClick={() => openThread(item.nodeId, approval.threadId)}>
          去对话查看
        </Btn>
      </div>
    </div>
  );
}

function GavelDetail({
  item,
  label,
  ticket,
  now,
  run,
  busy,
  onHandled,
}: {
  item: UnifiedInboxItem;
  label: string;
  ticket: GavelTicket;
  now: number;
  run: RunDetail;
  busy?: string;
  onHandled: InboxHandledHandler;
}) {
  const [localReceipt, setExecutionTicket] = useState<GavelTicket>();
  const liveReceipt = wb.useWorkbench(s => s.gavelReceipts[item.nodeId + ":" + ticket.id]);
  const executionTicket = liveReceipt ?? (localReceipt?.id === ticket.id ? localReceipt : ticket);
  const seconds = Math.max(0, Math.ceil((ticket.expiresAt - now) / 1000));
  const danger = ticket.category === "destructive_delete";
  const consequenceText =
    ticket.capabilityId === "gateway_account_delete"
      ? "会停止向该账号分配新任务，并彻底删除本机凭据与偏好，删除后无法找回。"
      : ticket.category === "spend_or_billing"
        ? "这项操作可能产生实际费用，确认前请核对账号与金额。"
        : ticket.category === "architecture_or_service_switch"
          ? "会切换当前正在使用的服务或版本，操作后会影响后续请求走向。"
          : danger
            ? "删除后将无法从回收站找回，请确认不再需要这些内容。"
            : ticket.category === "identity_or_rules"
              ? "会直接改写助理遵守的身份设定或红线规则，请确认变更符合你的意图。"
              : "这项操作影响较大且不可轻易撤销，请确认后再执行。";

  if (executionTicket?.execution) {
    const execution = executionTicket.execution;
    const title = execution.status === "running" ? "后台执行中，可继续处理其他事项" : execution.status === "succeeded" ? "已自动执行成功"
      : execution.status === "failed" ? "自动执行失败" : "旧版确认单已确认";
    return <Card data-testid="gavel-execution-receipt" className="space-y-3.5 p-4 text-sm">
      <h3 className={execution.status === "failed" ? "font-medium text-destructive" : "font-medium"}>{title}</h3>
      {(execution.error || execution.summary) && <p className="break-words text-xs leading-5 text-muted-foreground">{humanizeAlertText(execution.error ?? execution.summary ?? "")}</p>}
      {execution.durationMs !== undefined && <p className="text-xs text-muted-foreground">执行耗时：{execution.durationMs} ms</p>}
      {execution.auditId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(execution.auditId) && (
        <p className="break-all text-xs text-muted-foreground">审计编号：{execution.auditId}</p>
      )}
      <div className="flex justify-end"><Btn variant="solid" onClick={() => onHandled(item, `${title}：${shortInboxTitle(humanizeAlertText(gavelTitle(ticket)))}`, { undoable: false })}>关闭</Btn></div>
    </Card>;
  }

  return (
    <Card
      data-testid="gavel-detail-card"
      className={danger ? "space-y-3.5 border border-destructive/35 p-4 text-sm" : "space-y-3.5 p-4 text-sm"}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Shield size={13} aria-hidden="true" />
          桌面端落槌确认
        </span>
        <Tag className={seconds <= 60 ? "border border-destructive/40 bg-destructive/10 text-destructive num" : "num"}>
          {seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后失效` : "已失效"}
        </Tag>
      </div>
      <h3 className="font-medium leading-6 text-foreground">{gavelTitle(ticket)}</h3>
      {ticket.capabilityId === "gateway_account_delete" ? (
        <div data-testid="gateway-delete-consequences">
          <p className="text-xs leading-5 text-foreground/85" data-testid="gavel-plain-consequence">
            {consequenceText}
          </p>
        </div>
      ) : (
        <p className="text-xs leading-5 text-foreground/85" data-testid="gavel-plain-consequence">
          {consequenceText}
        </p>
      )}
      <p className="break-all text-xs text-muted-foreground">
        {[label, `由${callerLabel(ticket.caller)}发起`].filter(Boolean).join(" · ")}
      </p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Btn
          variant={danger ? "danger-solid" : "solid"}
          data-testid="gavel-approve-btn"
          loading={busy === "gavel-approve"}
          disabled={!!busy || !seconds || Boolean(item.offline)}
          onClick={() =>
            void run(
              "gavel-approve",
              async () => {
                const maybeTicket = (await wb.confirmGavelTicket(item.nodeId, ticket.id)) as GavelTicket | undefined;
                const confirmed =
                  maybeTicket && typeof maybeTicket === "object" && "execution" in maybeTicket
                    ? maybeTicket
                    : wb.useWorkbench.getState().gavelReceipts?.[item.nodeId + ":" + ticket.id];
                if (confirmed?.execution) {
                  setExecutionTicket(confirmed);
                } else {
                  onHandled(item, `已批准执行：${shortInboxTitle(gavelTitle(ticket))}`, { undoable: false });
                }
              },
              { reload: false },
            )
          }
        >
          <Check size={13} aria-hidden="true" />
          批准执行
        </Btn>
        <Btn
          variant="outline"
          data-testid="gavel-reject-btn"
          loading={busy === "gavel-reject"}
          disabled={!!busy || !seconds || Boolean(item.offline)}
          onClick={() =>
            void run(
              "gavel-reject",
              async () => {
                await wb.rejectGavelTicket(item.nodeId, ticket.id);
                onHandled(item, `已拒绝落槌：${shortInboxTitle(gavelTitle(ticket))}`, { undoable: false });
              },
              { reload: false },
            )
          }
        >
          <X size={13} aria-hidden="true" />
          拒绝
        </Btn>
      </div>
      <p className="text-[11px] text-muted-foreground">
        破坏性操作必须显式批准或拒绝，不支持一键「知道了」或暂闭绕过。
      </p>
    </Card>
  );
}

function DecisionCard({
  item,
  projectName,
  sourceDoc,
  promptText,
  run,
  busy,
  onSubmitDecision,
  onOpenDoc,
  extraFooter,
}: {
  item: UnifiedInboxItem;
  projectName: string;
  sourceDoc: string;
  promptText: string;
  run: RunDetail;
  busy?: string;
  onSubmitDecision: (
    text: string,
    opts?: { highRiskConfirmed?: boolean; resolution?: "deferred" },
  ) => Promise<{
    kbSync?: KbSyncPublishResult;
    auditId?: string;
    decisionReceipt?: { status?: string; userVerbatim?: string; decisionText?: string };
  } | unknown>;
  onOpenDoc?: () => void;
  extraFooter?: ReactNode;
}) {
  const [decision, setDecision] = useState("");
  const [syncErr, setSyncErr] = useState("");
  const [deferredNote, setDeferredNote] = useState("");
  const [highRiskPending, setHighRiskPending] = useState<{ text: string; reason: string } | null>(null);

  type SubmitRes = {
    kbSync?: KbSyncPublishResult;
    auditId?: string;
    decisionReceipt?: { status?: string; userVerbatim?: string; decisionText?: string };
  } | undefined;

  async function submit(highRiskConfirmed = false, resolution?: "deferred") {
    const trimmed =
      resolution === "deferred"
        ? decision.trim() || "暂缓处理"
        : (highRiskConfirmed && highRiskPending ? highRiskPending.text : decision).trim();
    if (!trimmed || busy) return;
    setSyncErr("");
    await run(
      resolution === "deferred" ? "defer" : "decide",
      async () => {
        const res = await submitInboxDecisionWithGuard({
          text: trimmed,
          highRiskConfirmed,
          onSubmit: (t, o) =>
            onSubmitDecision(t, { ...o, ...(resolution ? { resolution } : {}) }) as Promise<SubmitRes>,
          onSyncFailed: setSyncErr,
          onRequireHighRisk: (reason) => setHighRiskPending({ text: trimmed, reason }),
          onSuccess: () => setHighRiskPending(null),
          formatError: wb.errorLabel,
        });
        if (res?.kbSync?.status !== "failed" && res?.decisionReceipt?.status === "deferred") {
          setDeferredNote(res.decisionReceipt.userVerbatim ?? res.decisionReceipt.decisionText ?? trimmed);
          setDecision("");
        }
        return res;
      },
      { reload: false, kbSyncToast: true },
    );
  }

  return (
    <Card className="space-y-3 p-4 text-sm" data-testid="todo-decision-card">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {projectName} · 来自 {sourceDoc}
        </span>
        {onOpenDoc && (
          <Btn size="xs" variant="ghost" onClick={onOpenDoc}>
            查看知识库 ↗
          </Btn>
        )}
      </div>
      {promptText && <p className="text-[13px] leading-6 text-foreground">{stripInlineMarkdown(promptText)}</p>}
      <textarea
        data-testid="todo-decision-input"
        aria-label="你的决定"
        placeholder="写下你的决定…"
        rows={3}
        value={decision}
        disabled={Boolean(busy) || Boolean(item.offline)}
        onChange={(e) => setDecision(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
        className="w-full resize-y rounded-lg hairline bg-background px-3 py-2 text-[13px] leading-6 text-foreground outline-none focus:border-ring"
      />
      {deferredNote && (
        <div
          data-testid="todo-decision-deferred-note"
          className="rounded-lg border border-warn/30 bg-warn/8 px-3 py-2 text-xs text-warn"
        >
          已记最新进展：{deferredNote}（原待定事项保留，随时可正式拍板）
        </div>
      )}
      {syncErr && <p className="text-xs text-destructive">{syncErr}</p>}
      {highRiskPending && (
        <InboxHighRiskConfirmBar
          decisionText={highRiskPending.text}
          reason={highRiskPending.reason}
          busy={busy === "decide"}
          onConfirm={() => void submit(true)}
          onCancel={() => setHighRiskPending(null)}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">
          提交后将直接记入知识库 {sourceDoc} 并移出队列
        </span>
        <div className="flex items-center gap-2">
          {extraFooter}
          <Btn
            type="button"
            variant="outline"
            data-testid="todo-decision-defer-btn"
            loading={busy === "defer"}
            disabled={Boolean(busy) || Boolean(item.offline)}
            onClick={() => void submit(false, "deferred")}
          >
            暂缓
          </Btn>
          <Btn
            type="button"
            variant="solid"
            data-testid="todo-decision-submit-btn"
            loading={busy === "decide"}
            disabled={!decision.trim() || Boolean(busy) || Boolean(item.offline)}
            onClick={() => void submit()}
          >
            ⌘↵ 记入知识库
          </Btn>
        </div>
      </div>
    </Card>
  );
}

function MorningDecisionDetail({
  item,
  run,
  busy,
  openMemory,
  onHandled,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openMemory: () => void;
  onHandled: InboxHandledHandler;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "morning_decision") return null;
  const m = payload.morningItem;
  const sourceDoc = m.projectCardPath || m.relPath || "总览.md";
  return (
    <DecisionCard
      key={item.id}
      item={item}
      projectName={m.projectName}
      sourceDoc={sourceDoc}
      promptText={m.text ?? ""}
      run={run}
      busy={busy}
      onOpenDoc={openMemory}
      onSubmitDecision={async (text, opts) => {
        const res = await wb.decideMorningItem(item.nodeId, {
          source: "overview_md",
          decisionId: m.decisionId,
          decision: text,
          expectedFileHash: m.currentFileHash,
          ...(opts?.highRiskConfirmed ? { highRiskConfirmed: true } : {}),
          ...(opts?.resolution ? { resolution: opts.resolution } : {}),
        });
        if (res.kbSync?.status !== "failed" && res.decisionReceipt?.status !== "deferred") {
          const msg = res.alreadyDecided
            ? "该事项已在晨报处理，已同步结果"
            : `已记入 ${sourceDoc}：「${shortInboxTitle(text)}」`;
          onHandled(item, msg, { undoable: !res.alreadyDecided, auditId: res.auditId });
        }
        return res;
      }}
    />
  );
}

function OverviewItemDetail({
  item,
  run,
  busy,
  openOverview,
  onHandled,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openOverview: () => void;
  onHandled: InboxHandledHandler;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "overview_decision" && payload.kind !== "overview_acceptance") return null;
  const ledgerItem = payload.ledgerItem;
  const acceptance = payload.kind === "overview_acceptance";
  const morningAcceptance = payload.kind === "overview_acceptance" ? payload.morningAcceptance : undefined;

  if (!acceptance) {
    return (
      <DecisionCard
        key={item.id}
        item={item}
        projectName={`#${ledgerItem.number} · ${ledgerItem.projectName}`}
        sourceDoc="总览.md"
        promptText={ledgerItem.detail.trim() !== ledgerItem.title.trim() ? ledgerItem.detail : ledgerItem.title}
        run={run}
        busy={busy}
        onOpenDoc={openOverview}
        onSubmitDecision={async (text, opts) => {
          const subQuestionClause = (payload as { subQuestionClause?: string }).subQuestionClause;
          const res = (await wb.decideMorningItem(item.nodeId, {
            source: "overview_md",
            decisionId: ledgerItem.itemId,
            projectName: ledgerItem.projectName,
            ...(subQuestionClause ? { subQuestionClause } : {}),
            decision: text,
            ...(opts?.highRiskConfirmed ? { highRiskConfirmed: true } : {}),
            ...(opts?.resolution ? { resolution: opts.resolution } : {}),
          })) as
            | {
                kbSync?: KbSyncPublishResult;
                auditId?: string;
                alreadyDecided?: boolean;
                decisionReceipt?: { status?: string; userVerbatim?: string; decisionText?: string };
              }
            | undefined;
          if (res?.kbSync?.status !== "failed" && res?.decisionReceipt?.status !== "deferred") {
            const msg = res?.alreadyDecided
              ? "该事项已在晨报处理，已同步结果"
              : `已记入 总览.md：「${shortInboxTitle(text)}」`;
            onHandled(item, msg, { undoable: !res?.alreadyDecided, auditId: res?.auditId });
          }
          return res;
        }}
      />
    );
  }
  return (
    <InboxAcceptanceDetail
      key={item.id + ":" + (morningAcceptance?.decisionId ?? "") + ":" + (morningAcceptance?.artifactVersion ?? "")}
      item={item}
      ledgerItem={ledgerItem}
      morningAcceptance={morningAcceptance}
      run={run}
      busy={busy}
      openOverview={openOverview}
      onHandled={onHandled}
    />
  );
}

function EvolutionBriefDetail({
  item,
  run,
  busy,
  openThread,
  onHandled,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openThread: (nodeId: string, threadId: string) => void;
  onHandled: InboxHandledHandler;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "evolution_brief") return null;
  const { brief } = payload;
  const triggerLabel =
    brief.trigger === "periodic_3d" ? "3 天定期推演" : brief.trigger === "event" ? "事件触发" : "手动生成";
  const priorityTone = {
    p0: "border-destructive/40 text-destructive",
    p1: "border-warn/40 text-warn",
    p2: "",
  } as const;
  const priorityLabel = { p0: "重要 · P0", p1: "优先 · P1", p2: "常规 · P2" } as const;
  return (
    <Card className="space-y-3 p-4" data-testid="evolution-brief-detail">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles size={14} className="text-primary" />
        <Tag>{triggerLabel}</Tag>
        {brief.projectName && <Tag>{brief.projectName}</Tag>}
        <Tag>
          {brief.items.length} / {brief.maxItems} 条建议
        </Tag>
        <time className="num ml-auto text-xs text-muted-foreground">{formatTime(brief.createdAt, "—")}</time>
      </div>
      {brief.triggerReason && <p className="text-xs text-muted-foreground">触发原因：{brief.triggerReason}</p>}
      {brief.insufficientEvidence ? (
        <div
          data-testid="evolution-brief-insufficient"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2.5 text-xs leading-5 text-muted-foreground"
        >
          <p className="font-medium text-foreground">证据不足</p>
          <p className="mt-1">{brief.evidenceNote ?? brief.summary}</p>
        </div>
      ) : (
        <ul className="space-y-2.5" data-testid="evolution-brief-items">
          {brief.items.map((entry, index) => (
            <li key={entry.id} className="rounded-lg border border-border/70 bg-background/60 p-3 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="num text-muted-foreground">#{index + 1}</span>
                <Tag className={priorityTone[entry.priority]}>{priorityLabel[entry.priority]}</Tag>
                <span className="font-medium text-foreground">{stripInlineMarkdown(entry.title)}</span>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap leading-5 text-muted-foreground">{entry.rationale}</p>
              {entry.suggestedAction && <p className="mt-1 text-foreground/90">建议动作：{entry.suggestedAction}</p>}
              <p className="mt-1.5 break-all text-[11px] text-muted-foreground">依据：{entry.evidence.join(" · ")}</p>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {brief.discussionThreadId ? (
          <Btn
            variant="solid"
            data-testid="evolution-brief-open-thread-btn"
            onClick={() => openThread(item.nodeId, brief.discussionThreadId!)}
          >
            <MessageSquarePlus size={13} />
            打开已建讨论对话
          </Btn>
        ) : (
          <Btn
            variant="solid"
            data-testid="evolution-brief-discuss-btn"
            loading={busy === "evolution-discuss"}
            onClick={() =>
              void run(
                "evolution-discuss",
                async () => {
                  const res = await wb.governanceClient(item.nodeId).discussEvolutionBrief(brief.briefId);
                  wb.applyWorkbenchEvent(item.nodeId, { type: "thread-updated", thread: res.thread });
                  openThread(item.nodeId, res.thread.threadId);
                  return res;
                },
                { success: "已转为讨论对话" },
              )
            }
          >
            <MessageSquarePlus size={13} />
            一键转为讨论对话
          </Btn>
        )}
        {brief.status === "unread" && (
          <Btn
            variant="outline"
            data-testid="evolution-brief-archive-btn"
            loading={busy === "evolution-archive"}
            onClick={() =>
              void run(
                "evolution-archive",
                async () => {
                  await wb.governanceClient(item.nodeId).archiveEvolutionBrief(brief.briefId);
                  onHandled(item, `已标记已处理：${shortInboxTitle(item.title)}`, { undoable: false });
                },
                { reload: false },
              )
            }
          >
            标记已处理
          </Btn>
        )}
      </div>
    </Card>
  );
}

function NotificationDetail({
  item,
  run,
  busy,
  openThread,
  onHandled,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openThread: (nodeId: string, threadId: string) => void;
  onHandled: InboxHandledHandler;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "notification") return null;
  const notification = payload.notification;
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Bell
          size={14}
          className={
            notification.level === "error"
              ? "text-destructive"
              : notification.level === "warn"
                ? "text-warn"
                : "text-muted-foreground"
          }
        />
        <Tag>{notification.level === "error" ? "错误通知" : notification.level === "warn" ? "警告通知" : "通知"}</Tag>
        <time className="num text-xs text-muted-foreground">{formatTime(notification.createdAt, "—")}</time>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm leading-6">{stripInlineMarkdown(humanizeAlertText(notification.message))}</p>
      <div className="flex flex-wrap gap-2">
        <Btn
          variant="solid"
          loading={busy === "resolve"}
          onClick={() =>
            void run(
              "resolve",
              async () => {
                await wb.resolveNotification(item.nodeId, notification.notificationId);
                onHandled(item, `已标记已处理：${shortInboxTitle(item.title)}`, { undoable: true });
              },
              { reload: false },
            )
          }
        >
          标记已处理
        </Btn>
        {notification.threadId ? (
          <Btn variant="outline" onClick={() => openThread(item.nodeId, notification.threadId!)}>
            打开对话
          </Btn>
        ) : (
          <Btn
            variant="outline"
            data-testid="notification-discuss-btn"
            loading={busy === "notif-discuss"}
            onClick={() =>
              void run(
                "notif-discuss",
                async () => {
                  if (notification.dedupKey?.startsWith("evolution:brief:")) {
                    const briefId = notification.dedupKey.slice("evolution:brief:".length);
                    const res = await wb.governanceClient(item.nodeId).discussEvolutionBrief(briefId);
                    wb.applyWorkbenchEvent(item.nodeId, { type: "thread-updated", thread: res.thread });
                    openThread(item.nodeId, res.thread.threadId);
                    return res;
                  }
                  if (notification.dedupKey?.startsWith("evolution:alert:")) {
                    const alertKey = notification.dedupKey.slice("evolution:alert:".length);
                    const api = wb.governanceClient(item.nodeId);
                    if (typeof api?.discussEvolutionAlert === "function") {
                      const res = await api.discussEvolutionAlert({ alertKey });
                      wb.applyWorkbenchEvent(item.nodeId, { type: "thread-updated", thread: res.thread });
                      openThread(item.nodeId, res.thread.threadId);
                      return res;
                    }
                  }
                  const snap = wb.useWorkbench.getState().nodes[item.nodeId]?.snapshot;
                  const projects = (snap?.projects ?? []).filter((p) => !p.isSystem && !p.archived);
                  const project =
                    (notification.projectId && projects.find((p) => p.projectId === notification.projectId)) ||
                    projects[0];
                  const entry = snap?.entries.find((e) => e.installed) ?? snap?.entries[0];
                  if (!project || !entry) {
                    throw new wb.WorkbenchInputError("请先添加一个可用项目并安装智能体，再转为讨论对话");
                  }
                  const created = await wb.createThread(item.nodeId, {
                    projectId: project.projectId,
                    entryId: entry.id,
                    title: `讨论：${notification.title}`.slice(0, 60),
                    bootstrapContext: `围绕收件箱通知「${notification.title}」展开讨论：\n\n${notification.message}`,
                  });
                  if (!created) throw new wb.WorkbenchInputError("创建讨论对话失败");
                  await wb.resolveNotification(item.nodeId, notification.notificationId).catch(() => {});
                  openThread(item.nodeId, created.threadId);
                  return created;
                },
                { success: "已转为讨论对话" },
              )
            }
          >
            <MessageSquarePlus size={13} />
            一键转为讨论对话
          </Btn>
        )}
      </div>
    </Card>
  );
}

function OpsDetail({
  item,
  run,
  busy,
  openOps,
  openThread,
  onDiscuss,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openOps: () => void;
  openThread: (nodeId: string, threadId: string) => void;
  onDiscuss?: (item: UnifiedInboxItem) => void | Promise<void>;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "ops_alert" && payload.kind !== "missed_job" && payload.kind !== "failed_schedule") return null;
  const schedule = payload.kind === "failed_schedule" ? payload.schedule : undefined;
  const missedJob = payload.kind === "missed_job" ? payload.missedJob : undefined;
  const alert = payload.kind === "ops_alert" ? payload.opsAlert : undefined;
  const mergedKeys =
    alert && "mergedKeys" in alert && Array.isArray((alert as { mergedKeys?: unknown }).mergedKeys)
      ? ((alert as { mergedKeys: string[] }).mergedKeys)
      : undefined;

  return (
    <Card className="space-y-3 p-4 text-sm" data-testid="ops-detail-card">
      {mergedKeys && mergedKeys.length > 1 && (
        <div
          data-testid="ops-dedup-merged-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg hairline bg-secondary/60 px-3 py-2 text-xs"
        >
          <span>已自动去重合并 {mergedKeys.length} 条同源运维告警</span>
          <span className="flex flex-wrap gap-1">
            {mergedKeys.map((k) => (
              <Tag key={k} className="font-mono text-[10.5px]">
                {k}
              </Tag>
            ))}
          </span>
        </div>
      )}
      <div className="grid gap-2 text-xs sm:grid-cols-2">
        {alert && <p>告警标识：{alert.alertKey}</p>}
        {missedJob && <p>任务：{missedJob.job}</p>}
        {missedJob?.lastRunAt && <p>上次运行：{formatTime(missedJob.lastRunAt, "—")}</p>}
        {schedule && <p>机器：{schedule.machine}</p>}
        {schedule && <p>来源：{SCHEDULE_SOURCE_LABELS[schedule.source] ?? schedule.source}</p>}
        {schedule?.lastRunAt && <p>上次运行：{formatTime(schedule.lastRunAt, "—")}</p>}
        {schedule?.nextRunAt && <p>下次运行：{formatTime(schedule.nextRunAt, "—")}</p>}
        {schedule?.lastExitCode != null && <p>退出码：{schedule.lastExitCode}</p>}
        {schedule?.enabled === false && <p>状态：已停用</p>}
      </div>
      {(schedule?.lastStatus || schedule?.detail || missedJob?.reason || alert?.message) && (
        <pre className="whitespace-pre-wrap break-words rounded-md bg-background p-3 text-xs leading-5">
          {humanizeAlertText(schedule ? [schedule.lastStatus, schedule.detail].filter(Boolean).join("\n") : missedJob?.reason ?? alert?.message ?? "")}
        </pre>
      )}
      <div className="flex flex-wrap gap-2">
        <Btn
          variant="solid"
          loading={busy === "ops-scan"}
          onClick={() =>
            void run(
              "ops-scan",
              async () => {
                const result = await wb.governanceClient(item.nodeId).opsScanRun();
                if (result.failed.length) throw new Error("这些服务器没扫描成功：" + result.failed.join("、"));
              },
              { success: "已重新扫描" },
            )
          }
        >
          立即重新扫描
        </Btn>
        <Btn
          variant="outline"
          loading={busy === "ops-discuss"}
          onClick={() => void run("ops-discuss", () => startInboxDiscussion({ item, onOpenThread: openThread, onDiscuss }), { reload: false })}
        >
          就此事发起对话
        </Btn>
        <Btn variant="outline" onClick={openOps}>
          去设备详情
        </Btn>
      </div>
    </Card>
  );
}

const KB_SYNC_DETAIL_STATE_LABELS: Record<string, string> = {
  not_git_repo: "未接入 Git",
  read_only: "只读模式",
  up_to_date: "已对齐远端知识主本",
  fast_forwarded: "已快进对齐主本",
  ff_blocked_by_local_changes: "本机镜像有直接改动，阻挡对齐主本",
  fetch_failed: "远端知识主本连续失联",
  diverged: "本机镜像与远端知识主本分叉",
  publish_failed: "未写入远端知识主本（本机没有改动）",
  local_ahead_unpublished: "本机镜像有未对齐提交",
  dirty_working_tree: "本机镜像有直接改动（存在未提交文件）",
  index_rebuild_failed: "知识库索引重建失败",
  inspect_pending: "正在核对远端知识主本状态",
  inspect_failed: "远端知识主本状态检查失败",
  publish_pending: "远端知识主本写入结果核对中",
};

function KbSyncDetail({ item, run, busy, openMemory }: { item: UnifiedInboxItem; run: RunDetail; busy?: string; openMemory: () => void }) {
  const payload = readPayload(item);
  if (payload.kind !== "kb_sync") return null;
  const status = payload.kbSyncStatus;
  const stateLabel = KB_SYNC_DETAIL_STATE_LABELS[status.state] ?? status.state;
  return (
    <Card className="space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <AlertTriangle size={14} className="text-destructive" />
        <strong className="text-destructive">知识库同步异常 · {stateLabel}</strong>
        <Tag>{status.writeMode === "read-only" ? "本机只读" : "远端知识主本"}</Tag>
        {status.dirtyCount > 0 && <Tag>精华层未提交/未跟踪 {status.dirtyCount} 项</Tag>}
        {status.aheadCount > 0 && <Tag>{status.primary ? `本机镜像多出 ${status.aheadCount} 次提交` : `超前 ${status.aheadCount}`}</Tag>}
        {status.behindCount > 0 && <Tag>{status.primary ? `落后主本 ${status.behindCount} 次` : `落后 ${status.behindCount}`}</Tag>}
      </div>
      <p className="whitespace-pre-wrap text-xs leading-5">{humanizeAlertText(status.summary)}</p>
      {status.actionHint && <p className="text-xs text-muted-foreground">处置提示：{humanizeAlertText(status.actionHint)}</p>}
      <div className="flex flex-wrap gap-2">
        <Btn variant="solid" loading={busy === "refresh"} onClick={() => void run("refresh", async () => undefined, { success: "已刷新" })}>
          立即刷新
        </Btn>
        <Btn variant="outline" onClick={openMemory}>
          去知识页
        </Btn>
      </div>
    </Card>
  );
}

function HealthIssueDetail({ item, run, busy, openMemory }: { item: UnifiedInboxItem; run: RunDetail; busy?: string; openMemory: () => void }) {
  const payload = readPayload(item);
  if (payload.kind !== "health_issue") return null;
  const entry = payload.healthEntry;
  return (
    <Card className="space-y-3 p-4">
      <Tag>体检 · {entry.heading}</Tag>
      <p className="whitespace-pre-wrap break-words text-sm leading-6">{stripInlineMarkdown(entry.entry)}</p>
      <div className="flex flex-wrap gap-2">
        <Btn variant="solid" loading={busy === "refresh"} onClick={() => void run("refresh", async () => undefined, { success: "已刷新" })}>
          立即刷新
        </Btn>
        <Btn variant="outline" onClick={openMemory}>
          去知识页
        </Btn>
      </div>
    </Card>
  );
}

function QuotaDetail({ item, openUsage }: { item: UnifiedInboxItem; openUsage: () => void }) {
  const payload = readPayload(item);
  if (payload.kind !== "quota") return null;
  const source = payload.quotaSource;
  const windows = quotaWindowRows(source);
  const age = readAgeLabel(source.readAt);
  return (
    <Card className="space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{source.name}</strong>
        <Tag>{QUOTA_KIND_LABELS[source.kind] ?? source.kind}</Tag>
        <Tag
          className={
            source.health === "exhausted"
              ? "border-destructive/40 text-destructive"
              : source.health === "ok"
                ? "border-ok/40 text-ok"
                : "border-warn/40 text-warn"
          }
        >
          {QUOTA_HEALTH_LABELS[source.health] ?? source.health}
        </Tag>
        <span className="num text-xs text-muted-foreground">
          {source.remainingPct === null ? "余量未知" : `剩余 ${Math.round(source.remainingPct)}%`}
        </span>
        {age && <span className="text-xs text-muted-foreground">{source.stale ? `额度读于 ${age}` : `更新于 ${age}`}</span>}
        {source.stale && <Tag className="text-warn">读数较旧</Tag>}
      </div>
      {source.note && <p className="text-xs text-muted-foreground">{humanizeAlertText(source.note)}</p>}
      {!!windows.length && (
        <div className="space-y-1.5">
          {windows.map((window) => (
            <div key={window.id} className="flex items-center gap-2 text-xs">
              <span title={window.label} className="min-w-0 flex-1 truncate">
                {window.label}
              </span>
              <span className="num shrink-0">{window.pct === null ? "—" : Math.round(window.pct) + "%"}</span>
              <span className="num shrink-0 text-muted-foreground">{window.resetsAt ? formatTime(window.resetsAt, "—") : ""}</span>
            </div>
          ))}
        </div>
      )}
      {!!source.accounts.length && (
        <div className="space-y-1 border-t pt-2 text-xs">
          {source.accounts.slice(0, 6).map((account) => (
            <p key={account.id} className="flex items-center gap-2">
              <Dot c={account.available && account.state !== "exhausted" ? "bg-ok" : "bg-destructive"} />
              <span title={account.label} className="min-w-0 flex-1 truncate">
                {account.label}
              </span>
              <span className="text-muted-foreground">{QUOTA_ACCOUNT_STATE_LABELS[account.state] ?? account.state}</span>
              {account.nextResetAt && <span className="num text-muted-foreground">{formatTime(account.nextResetAt, "—")}</span>}
            </p>
          ))}
        </div>
      )}
      <div className="flex justify-end">
        <Btn variant="outline" onClick={openUsage}>
          去用量与额度
        </Btn>
      </div>
    </Card>
  );
}

export function InboxDetail({
  item,
  nodes,
  now,
  reload,
  run,
  busy,
  error,
  openThread,
  openMemory,
  openRenewals,
  openOps,
  openUsage,
  openOverview,
  openMcp,
  onJump,
  onAck,
  onSnooze,
  onHandled,
  onDiscuss,
}: {
  item: UnifiedInboxItem;
  nodes: NodeEntry[];
  now: number;
  reload: () => void | Promise<void>;
  run: RunDetail;
  busy?: string;
  error?: string;
  openThread: (nodeId: string, threadId: string) => void;
  openMemory: () => void;
  openRenewals: () => void;
  openOps: () => void;
  openUsage: () => void;
  openOverview: () => void;
  openMcp?: () => void;
  onJump: (dest: InboxDestinationInfo) => void;
  onAck: (item: UnifiedInboxItem) => Promise<void>;
  onSnooze: (item: UnifiedInboxItem, spec: InboxSnoozeSpec, label?: string) => Promise<void>;
  onHandled: InboxHandledHandler;
  onDiscuss?: (item: UnifiedInboxItem) => void | Promise<void>;
}) {
  const node = nodes.find((entry) => entry.config.nodeId === item.nodeId);
  const online = !node?.status || node.status === "online";
  const payload = readPayload(item);
  const attachedAlert = payload.kind === "unified_alert" ? (payload.alert as UnifiedAlertLike | undefined) : item.unifiedAlert;

  let body: ReactNode = null;
  if (payload.kind === "unified_alert") {
    body = attachedAlert ? (
      <InboxUnifiedAlertDetail
        alert={attachedAlert}
        nodeId={item.nodeId}
        itemSummary={item.summary}
        nodes={nodes}
        reload={reload}
        run={run}
        busy={busy}
        openUsage={openUsage}
        openMcp={openMcp}
      />
    ) : null;
  } else {
    switch (payload.kind) {
      case "question":
        body = <QuestionCard key={item.id} nodeId={item.nodeId} threadId={payload.threadId} online={online}
          disabled={Boolean(item.readOnly || item.offline)} expectedToolCallId={payload.toolCallId} />;
        break;
      case "approval":
        body = <ApprovalDetail item={item} online={online} openThread={openThread} />;
        break;
      case "gavel":
        body = (
          <GavelDetail
            item={item}
            label={item.nodeLabel ?? item.nodeId}
            ticket={payload.gavel as GavelTicket}
            now={now}
            run={run}
            busy={busy}
            onHandled={onHandled}
          />
        );
        break;
      case "thread_error":
        body = (
          <ThreadErrorDetail
            item={item}
            busy={busy}
            openThread={openThread}
            onArchiveClear={(tid) =>
              void run(
                "archive-clear",
                async () => {
                  await wb.updateThread(item.nodeId, tid, { archived: true });
                  await onAck(item);
                },
                { reload: false },
              )
            }
          />
        );
        break;
      case "morning_decision":
        body = (
          <MorningDecisionDetail
            item={item}
            run={run}
            busy={busy}
            openMemory={openMemory}
            onHandled={onHandled}
          />
        );
        break;
      case "overview_decision":
      case "overview_acceptance":
        body = (
          <OverviewItemDetail
            item={item}
            run={run}
            busy={busy}
            openOverview={openOverview}
            onHandled={onHandled}
          />
        );
        break;
      case "renewal":
        body = <RenewalDetail item={item} run={run} busy={busy} openRenewals={openRenewals} onHandled={onHandled} />;
        break;
      case "notification":
        body = <NotificationDetail item={item} run={run} busy={busy} openThread={openThread} onHandled={onHandled} />;
        break;
      case "evolution_brief":
        body = <EvolutionBriefDetail item={item} run={run} busy={busy} openThread={openThread} onHandled={onHandled} />;
        break;
      case "ops_alert":
      case "missed_job":
      case "failed_schedule":
        body = (
          <OpsDetail
            item={item}
            run={run}
            busy={busy}
            openOps={openOps}
            openThread={openThread}
            onDiscuss={onDiscuss}
          />
        );
        break;
      case "kb_sync":
        body = <KbSyncDetail item={item} run={run} busy={busy} openMemory={openMemory} />;
        break;
      case "health_issue":
        body = <HealthIssueDetail item={item} run={run} busy={busy} openMemory={openMemory} />;
        break;
      case "quota":
        body = <QuotaDetail item={item} openUsage={openUsage} />;
        break;
    }
  }

  const canDismissOrSnooze = !requiresInboxDecision(item);
  return (
    <DetailFrame item={item} now={now} error={error} onJump={onJump}>
      {body}
      {canDismissOrSnooze && (
        <InboxDetailQuickBar
          item={item}
          busy={busy}
          run={run}
          onAck={onAck}
          onSnooze={onSnooze}
          onOpenThread={openThread}
          onDiscuss={onDiscuss}
        />
      )}
    </DetailFrame>
  );
}
