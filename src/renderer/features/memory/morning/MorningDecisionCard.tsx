import { useState } from "react";
import {
  AlertTriangle, CheckCircle2, ExternalLink, FileCheck2, FileText,
  MessageSquare, MessageSquarePlus, RotateCcw, ShieldAlert,
} from "lucide-react";
import { toast } from "sonner";
import type { z } from "zod";
import { matchesNodeIdentity } from "../../../../shared/nodeIdentity";
import type {
  MorningArtifactMutation,
  MorningCompanionDecision,
  MorningDecideRequest,
  MorningDecisionOption,
  MorningDecisionReceipt,
} from "../../../../shared/protocol";
import {
  buildFallbackMorningReceipt, buildMorningProjectDiscussDraft,
  buildReturnContextFromDecision, useMorningSessionStore,
} from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import { Btn, Tag, cn } from "../../../ui";
import { MorningCardDetails } from "./MorningCardDetails";
import {
  COMPANION_DECISION_CATEGORY_LABELS, formatDecisionOptionLabel,
  formatThreadDeliveryNote, getDecisionArtifactMutation, resolveTargetProject,
} from "./morningAdapter";

type DecidePayload = z.input<typeof MorningDecideRequest>;
type DecisionBody = Omit<
  DecidePayload,
  | "source" | "reportDate" | "decisionId" | "overviewDecisionId" | "subQuestionId" | "subQuestionClause"
  | "projectName" | "projectCardPath" | "targetNodeId" | "targetThreadId" | "targetItemId"
>;

export interface MorningDecisionCardProps {
  reportNodeId: string;
  reportDate: string;
  decision: MorningCompanionDecision;
  receipt?: MorningDecisionReceipt;
  artifactMutation?: MorningArtifactMutation;
  selected?: boolean;
  onSelect?: () => void;
  onAskContext?: (selectedOptionLabel?: string) => void;
  openKbDoc?: (relPath: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
  onDecisionSettled?: (decisionId: string, receipt: MorningDecisionReceipt, alreadyDecided?: boolean) => void;
  stripBriefMarkdown: (raw: string) => string;
  chatBusy?: boolean;
  draftValue: string;
  onDraftChange: (value: string) => void;
  onBeforeJump?: () => void;
}

function resolveFrontendNodeId(
  nodes: Record<string, wb.NodeView>,
  ref: string | undefined,
  fallbackNodeId: string,
): string {
  const target = ref?.trim();
  if (!target) return fallbackNodeId;
  if (nodes[target]) return target;
  const matched = Object.values(nodes).find((entry) =>
    matchesNodeIdentity(entry.config, entry.probe ?? (entry.health?.machine?.machineId ? { nodeId: entry.config.nodeId, machineId: entry.health.machine.machineId } : undefined), target),
  );
  return matched?.config.nodeId ?? target;
}

export function MorningDecisionCard({
  reportNodeId, reportDate, decision, receipt, artifactMutation: artifactMutationProp, selected, onSelect, onAskContext,
  openKbDoc, openThread, onDecisionSettled, stripBriefMarkdown, chatBusy, draftValue, onDraftChange, onBeforeJump,
}: MorningDecisionCardProps) {
  const setReturnContext = useMorningSessionStore((s) => s.setReturnContext);
  const setReceiptOverride = useMorningSessionStore((s) => s.setReceiptOverride);
  const [submitting, setSubmitting] = useState(false);
  const [amending, setAmending] = useState(false);
  const [highRiskPendingOpt, setHighRiskPendingOpt] = useState<MorningDecisionOption | null>(null);
  const [evidenceBoxOpen, setEvidenceBoxOpen] = useState(false);
  const [evidenceReason, setEvidenceReason] = useState("");
  const [actionError, setActionError] = useState("");

  const { locator } = decision;
  const isDeferredReceipt = receipt?.status === "deferred";
  const hasActiveReceipt = Boolean(receipt && receipt.status !== "revoked" && receipt.status !== "deferred");
  const isArtifactCategory = decision.category === "accept_artifact" || Boolean(locator.artifactRelPath);
  const artifactMutation = artifactMutationProp ?? getDecisionArtifactMutation(decision);
  const isArtifactMutated = Boolean(isArtifactCategory && artifactMutation?.mutated);
  const hasUncertainEvidence = Boolean(locator.uncertainEvidence?.length);
  const showAnswerOriginal = decision.category === "answer_question" || Boolean(locator.threadId) || hasUncertainEvidence;
  const showFallbackReject =
    decision.category === "authorize_once" &&
    !decision.options.some((o) => o.resolution === "rejected" || o.label.includes("拒绝"));
  const showFallbackDefer = !decision.options.some((o) => o.resolution === "deferred");
  const reportKey = `${reportNodeId}:${reportDate}`;

  const submitDecisionPayload = async (payload: DecisionBody, opts?: { clearDraft?: boolean }) => {
    if (submitting) return;
    setSubmitting(true);
    setActionError("");
    try {
      const backingId =
        (payload.kind === "revoke" || payload.kind === "amend") &&
        receipt?.decisionId &&
        receipt.decisionId !== decision.decisionId
          ? receipt.decisionId
          : undefined;
      const result = await wb.decideMorningItem(reportNodeId, {
        source: "companion",
        reportDate,
        decisionId: decision.decisionId,
        ...(backingId ? { backingDecisionId: backingId } : {}),
        overviewDecisionId: decision.overviewDecisionId,
        subQuestionId: decision.subQuestionId,
        subQuestionClause: decision.subQuestionClause,
        projectName: locator.projectName,
        projectCardPath: locator.projectCardPath,
        targetNodeId: locator.nodeId,
        targetThreadId: locator.threadId,
        targetItemId: locator.itemId,
        targetToolCallId: locator.toolCallId,
        targetApprovalId: locator.approvalId,
        ...(locator.artifactSha256 ? { artifactSha256: locator.artifactSha256 } : {}),
        ...(locator.artifactMtimeMs !== undefined ? { artifactMtimeMs: locator.artifactMtimeMs } : {}),
        ...payload,
      });
      if (result.kbSync?.status === "failed") {
        setActionError(`未写入远端知识主本（本机没有改动）：${result.kbSync.detail ?? "同步失败"}`);
        return;
      }
      const nextReceipt: MorningDecisionReceipt =
        result.decisionReceipt ??
        (payload.resolution === "deferred"
          ? {
              decisionId: decision.decisionId,
              overviewDecisionId: decision.overviewDecisionId,
              subQuestionId: decision.subQuestionId,
              subQuestionClause: decision.subQuestionClause,
              status: "deferred",
              resolution: "deferred",
              decisionText: payload.decision,
              userVerbatim: payload.userVerbatim ?? payload.decision,
              projectName: locator.projectName,
              projectCardPath: locator.projectCardPath,
              sourceNodeId: locator.nodeId,
              sourceThreadId: locator.threadId,
              sourceItemId: locator.itemId,
              decidedAt: new Date().toISOString(),
              writtenTo: result.writtenTo,
              changeId: result.changeId,
            }
          : buildFallbackMorningReceipt({
              decisionId: decision.decisionId,
              overviewDecisionId: decision.overviewDecisionId,
              subQuestionId: decision.subQuestionId,
              subQuestionClause: decision.subQuestionClause,
              kind: payload.kind,
              optionId: payload.optionId,
              decisionText: payload.decision,
              userVerbatim: payload.userVerbatim,
              reason: payload.reason,
              scopeNote: payload.scopeNote,
              coveredSubQuestionIds: payload.coveredSubQuestionIds,
              artifactRelPath: payload.artifactRelPath ?? locator.artifactRelPath,
              artifactVersion: payload.artifactVersion ?? locator.artifactVersion,
              projectName: locator.projectName,
              projectCardPath: locator.projectCardPath,
              sourceNodeId: locator.nodeId,
              sourceThreadId: locator.threadId,
              sourceItemId: locator.itemId,
              writtenTo: result.writtenTo,
              fallbackReason: result.fallbackReason,
              changeId: result.changeId,
            }));
      setReceiptOverride(reportKey, decision.decisionId, nextReceipt);
      if (nextReceipt.decisionId && nextReceipt.decisionId !== decision.decisionId) {
        setReceiptOverride(reportKey, nextReceipt.decisionId, nextReceipt);
      }
      if (opts?.clearDraft) onDraftChange("");
      setAmending(false);
      setHighRiskPendingOpt(null);
      if (result.alreadyDecided && !payload.retryDeliveryOf) toast.info("该项已在其他入口处理，已同步最新结果");
      if (result.kbSync?.status === "pending") toast.info("远端知识主本写入结果核对中，连上后将自动确认");
      onDecisionSettled?.(decision.decisionId, nextReceipt, result.alreadyDecided);
      window.dispatchEvent(new Event("syn:inbox-sync"));
    } catch (e) {
      const status = (e as { status?: number })?.status;
      const errCode = (e as { code?: string })?.code;
      const errMsg = wb.errorLabel(e);
      const rawMsg = e instanceof Error ? e.message.trim() : "";
      const displayErr = status === 409 && rawMsg && errMsg === "操作失败，请检查机器连接后重试" ? rawMsg : errMsg;
      const isHighRiskConfirm409 =
        status === 409 &&
        (errCode === "HIGH_RISK_CONFIRM_REQUIRED" ||
          /需先明确确认风险后再提交|高风险操作/.test(errMsg) ||
          /需先明确确认风险后再提交|高风险操作/.test(rawMsg));
      if (
        isHighRiskConfirm409 &&
        decision.category === "authorize_once" &&
        payload.resolution !== "rejected" &&
        payload.resolution !== "deferred" &&
        !payload.highRiskConfirmed
      ) {
        setHighRiskPendingOpt({
          optionId: payload.optionId ?? "",
          label: payload.decision,
          decisionText: payload.decision,
          kind: "authorize_once",
          resolution: "confirmed",
          requiresHighRiskConfirm: true,
          scopeNote: payload.scopeNote ?? "仅限本次请求，不写入长期规则",
          ...(payload.coveredSubQuestionIds ? { coveredSubQuestionIds: payload.coveredSubQuestionIds } : {}),
          ...(payload.remainingOverviewClause !== undefined ? { remainingOverviewClause: payload.remainingOverviewClause } : {}),
        });
        return;
      }
      setActionError(displayErr);
    } finally {
      setSubmitting(false);
    }
  };

  const handleOptionClick = (opt: MorningDecisionOption) => {
    void submitDecisionPayload({
      optionId: opt.optionId,
      kind: amending ? "amend" : opt.kind,
      decision: opt.decisionText,
      userVerbatim: opt.decisionText,
      scopeNote: opt.scopeNote,
      coveredSubQuestionIds: opt.coveredSubQuestionIds,
      remainingOverviewClause: opt.remainingOverviewClause,
      resolution: opt.resolution,
      requiresHighRiskConfirm: opt.requiresHighRiskConfirm,
      artifactRelPath: locator.artifactRelPath,
      artifactVersion: locator.artifactVersion,
    });
  };

  const showUncertain = (reason: string) => {
    setEvidenceReason(reason);
    setEvidenceBoxOpen(true);
  };

  const navigateToOriginalThread = () => {
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator.nodeId, reportNodeId);
    const threadId = locator.threadId;
    if (!threadId) return;
    const nodeEntry = nodes[targetNodeId];
    if (nodeEntry && nodeEntry.status !== "online") {
      toast.error("原对话所在机器目前离线，连上后可直达原问题");
      return;
    }
    onBeforeJump?.();
    setReturnContext(buildReturnContextFromDecision(reportNodeId, reportDate, "answer_question", decision, { targetNodeId }));
    if (openThread) openThread(targetNodeId, threadId);
    else {
      void wb.selectThread(targetNodeId, threadId);
      wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "chat" }));
    }
    wb.requestTranscriptJump({
      nodeId: targetNodeId,
      threadId,
      ...(locator.itemId ? { itemId: locator.itemId } : {}),
      query: locator.quoteExcerpt ?? decision.title,
    });
  };

  const handleJumpOriginalQuestion = () => {
    if (!locator.threadId || hasUncertainEvidence) {
      showUncertain(
        !locator.threadId
          ? "未记录确切原对话编号（threadId），先核对可确认依据，不会猜测列表第一项。"
          : "该出处存在待核对证据，请先确认依据后再决定是否打开原对话。",
      );
      return;
    }
    navigateToOriginalThread();
  };

  const handleJumpProjectDraft = () => {
    if (hasUncertainEvidence) {
      showUncertain("该项目出处存在待核对证据，请先确认依据，不会自动猜测列表第一项。");
      return;
    }
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator.nodeId, reportNodeId);
    const resolved = resolveTargetProject(nodes, targetNodeId, locator);
    if (resolved.status !== "matched") {
      showUncertain(
        resolved.status === "offline"
          ? `机器 ${targetNodeId} 当前离线，无法确认项目列表，请先查看以下依据。`
          : resolved.reason,
      );
      return;
    }
    onBeforeJump?.();
    const preparedText = buildMorningProjectDiscussDraft(reportDate, decision);
    setReturnContext(
      buildReturnContextFromDecision(reportNodeId, reportDate, "discuss_draft", decision, {
        targetNodeId,
        targetProjectId: resolved.projectId,
      }),
    );
    if (!wb.startNewChat({ fresh: true, nodeId: targetNodeId, projectId: resolved.projectId })) {
      showUncertain(`无法在机器 ${targetNodeId} 打开项目草稿，请检查项目或机器状态。`);
      return;
    }
    wb.updateDraftChat({ text: preparedText });
    wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "draft" }));
  };

  const handleJumpInspectArtifact = () => {
    const relPath = locator.artifactRelPath;
    if (hasUncertainEvidence || !relPath) {
      showUncertain(!relPath ? "未指定成品相对路径，请先核对可确认依据。" : "成品出处存在待核对证据，请先确认依据，不会自动猜测项目。");
      return;
    }
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator.nodeId, reportNodeId);
    const resolved = resolveTargetProject(nodes, targetNodeId, locator);
    if (resolved.status === "matched") {
      onBeforeJump?.();
      setReturnContext(
        buildReturnContextFromDecision(reportNodeId, reportDate, "inspect_artifact", decision, {
          targetNodeId,
          targetProjectId: resolved.projectId,
        }),
      );
      wb.openFilePreview({ nodeId: targetNodeId, projectId: resolved.projectId, relPath, threadId: locator.threadId });
      return;
    }
    if (!locator.projectId && openKbDoc) {
      onBeforeJump?.();
      setReturnContext(buildReturnContextFromDecision(reportNodeId, reportDate, "inspect_artifact", decision, { targetNodeId }));
      openKbDoc(relPath);
      return;
    }
    showUncertain(resolved.status === "offline" ? `机器 ${targetNodeId} 当前离线，无法打开项目成品预览。` : resolved.reason);
  };

  const deliveryNote = formatThreadDeliveryNote(receipt?.threadDelivery) ?? (hasActiveReceipt && receipt?.sourceThreadId ? "尚未收到回传结果" : null);
  const deliveryRetryable = Boolean(
    receipt &&
      receipt.status !== "revoked" &&
      receipt.status !== "deferred" &&
      receipt.sourceThreadId &&
      !receipt.threadDelivery?.delivered,
  );
  const retryDelivery = () => {
    if (!receipt || !deliveryRetryable) return;
    const kind: DecisionBody["kind"] =
      receipt.status === "artifact_rejected"
        ? "reject_artifact"
        : receipt.status === "artifact_accepted"
          ? "accept_artifact"
          : receipt.status === "authorized_once"
            ? "authorize_once"
            : "decide";
    void submitDecisionPayload({
      kind, retryDeliveryOf: receipt.changeId ?? receipt.decidedAt,
      decision: receipt.decisionText,
      userVerbatim: receipt.userVerbatim ?? receipt.decisionText,
      ...(receipt.resolution ? { resolution: receipt.resolution } : {}),
      ...(locator.artifactRelPath ? { artifactRelPath: locator.artifactRelPath } : {}),
      ...(locator.artifactVersion ? { artifactVersion: locator.artifactVersion } : {}),
    });
  };

  return (
    <article
      data-testid="morning-companion-decision-card"
      data-decision-id={decision.decisionId}
      onClick={onSelect}
      className={cn(
        "cursor-pointer rounded-xl hairline bg-secondary/40 p-3 transition-colors hover:bg-secondary/65",
        selected && "ring-2 ring-ring/60 bg-secondary/75",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Tag className="border border-warn/30 bg-warn/12 text-warn">{locator.projectName}</Tag>
        <Tag className="bg-card text-foreground">{COMPANION_DECISION_CATEGORY_LABELS[decision.category]}</Tag>
        {locator.machineLabel && <span className="text-[11px] text-muted-foreground">· {locator.machineLabel}</span>}
        {receipt?.status === "revoked" && (
          <span data-testid="morning-decision-revoked-tag" className="ml-auto">
            <Tag className="bg-secondary text-muted-foreground">已撤回</Tag>
          </span>
        )}
        {isDeferredReceipt && receipt && (
          <span data-testid="morning-decision-deferred-tag" className="ml-auto">
            <Tag className="bg-warn/15 text-warn">暂缓中</Tag>
          </span>
        )}
        {hasActiveReceipt && receipt && (
          <Tag className="ml-auto bg-ok/15 text-ok">已处理：{receipt.decisionText}</Tag>
        )}
      </div>

      <h4 className="mt-2 text-[13px] font-semibold leading-snug text-foreground">{stripBriefMarkdown(decision.title)}</h4>
      <p className="mt-1 text-xs leading-5 text-foreground/90">{stripBriefMarkdown(decision.summary)}</p>
      <MorningCardDetails card={decision} stripBriefMarkdown={stripBriefMarkdown} />

      {isArtifactCategory && (
        <div data-testid="morning-artifact-meta" className="mt-2 min-w-0 max-w-full space-y-1 overflow-hidden rounded-lg hairline bg-card/70 px-2.5 py-2 text-[11.5px]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <FileCheck2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            {locator.artifactRelPath && <span className="min-w-0 max-w-full break-all font-mono text-foreground">{locator.artifactRelPath}</span>}
            {locator.artifactVersion && (
              <span
                data-testid="morning-artifact-version-badge"
                className="inline-block min-w-0 max-w-full rounded-md bg-secondary px-1.5 py-0.5 text-left text-[10.5px] leading-relaxed whitespace-normal break-all text-foreground"
              >
                核对版本：{locator.artifactVersion}（预览打开当前工作区文件）
              </span>
            )}
          </div>
          {locator.artifactComparisonNote && <p className="min-w-0 break-words text-muted-foreground">对照说明：{locator.artifactComparisonNote}</p>}
          {isArtifactMutated && (
            <div
              data-testid="morning-artifact-mutated-banner"
              className="flex items-start gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-2 py-1.5 text-[11.5px] text-warn"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                {artifactMutation?.reason ||
                  "检测到当前工作区文件已在本次晨报定稿后更新，预览打开的是最新文件，旧版无法直接记为验收通过"}
              </span>
            </div>
          )}
        </div>
      )}

      {isDeferredReceipt && receipt && (
        <div
          data-testid="morning-decision-deferred-note"
          onClick={(ev) => ev.stopPropagation()}
          className="mt-2.5 space-y-1 rounded-lg border border-warn/30 bg-warn/8 px-3 py-2 text-xs"
        >
          <div className="font-medium text-warn">
            已记最新进展：{receipt.userVerbatim ?? receipt.decisionText}
          </div>
          {receipt.writtenTo && (
            <div className="text-[11px] text-muted-foreground">
              记录位置：{receipt.writtenTo}（原待定事项保留，随时可正式拍板）
            </div>
          )}
        </div>
      )}

      {hasActiveReceipt && receipt && (
        <div data-testid="morning-decision-receipt" onClick={(ev) => ev.stopPropagation()} className="mt-2.5 space-y-1.5 rounded-lg border border-ok/30 bg-ok/8 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-ok">
              <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
              <span>已处理：{receipt.decisionText}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <Btn size="xs" variant="outline" data-testid="morning-decision-amend-btn" disabled={submitting} onClick={() => setAmending((v) => !v)}>
                {amending ? "收起改口" : "改口"}
              </Btn>
              <Btn
                size="xs"
                variant="ghost"
                data-testid="morning-decision-revoke-btn"
                disabled={submitting}
                onClick={() =>
                  void submitDecisionPayload({
                    kind: "revoke",
                    decision: "撤回决定",
                    userVerbatim: "撤回决定",
                    ...(locator.artifactVersion ? { artifactVersion: locator.artifactVersion } : {}),
                  })
                }
              >
                <RotateCcw className="size-3" aria-hidden />
                撤回
              </Btn>
              {deliveryRetryable && (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="morning-decision-delivery-retry-btn"
                  disabled={submitting}
                  onClick={retryDelivery}
                >
                  重试投递
                </Btn>
              )}
            </div>
          </div>
          {(receipt.writtenTo || receipt.fallbackReason || deliveryNote) && (
            <div className="space-y-0.5 text-[11px] text-muted-foreground">
              {receipt.writtenTo && (
                <div>写入：{receipt.writtenTo}{receipt.fallbackReason ? `（${receipt.fallbackReason}）` : ""}</div>
              )}
              {deliveryNote && <div data-testid="morning-decision-delivery-note">{deliveryNote}</div>}
            </div>
          )}
        </div>
      )}

      {(!hasActiveReceipt || amending) && (
        <div className="mt-2.5 space-y-2" onClick={(ev) => ev.stopPropagation()}>
          {(decision.options.length > 0 || showFallbackReject || showFallbackDefer) && (
            <div className="flex flex-wrap gap-1.5">
              {decision.options.map((opt) => {
                const isAuthOpt = decision.category === "authorize_once" || opt.kind === "authorize_once";
                const isMutatedArtifactAcceptOpt =
                  isArtifactMutated &&
                  opt.kind !== "reject_artifact" &&
                  opt.resolution !== "rejected" &&
                  opt.resolution !== "deferred";
                return (
                  <button
                    key={opt.optionId}
                    type="button"
                    disabled={submitting || isMutatedArtifactAcceptOpt}
                    data-testid="morning-companion-option-pill"
                    title={opt.scopeNote ? `${opt.decisionText}（${opt.scopeNote}）` : opt.decisionText}
                    onClick={(ev) => { ev.stopPropagation(); handleOptionClick(opt); }}
                    className={cn(
                      "rounded-lg hairline bg-card px-2.5 py-1 text-left text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50",
                      opt.resolution === "rejected" && "text-muted-foreground hover:text-destructive",
                      opt.resolution === "deferred" && "text-muted-foreground hover:text-warn",
                    )}
                  >
                    {formatDecisionOptionLabel(opt, isAuthOpt)}
                  </button>
                );
              })}
              {showFallbackReject && (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="morning-companion-option-pill"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    void submitDecisionPayload({ kind: amending ? "amend" : "authorize_once", resolution: "rejected", decision: "拒绝", userVerbatim: "拒绝" });
                  }}
                  className="rounded-lg hairline bg-card px-2.5 py-1 text-left text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-destructive disabled:opacity-50"
                >
                  拒绝
                </button>
              )}
              {showFallbackDefer && !amending && (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="morning-decision-defer-btn"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    const note = draftValue.trim() || "暂缓处理";
                    void submitDecisionPayload(
                      {
                        kind: decision.category === "authorize_once" ? "authorize_once" : "decide",
                        resolution: "deferred",
                        decision: note,
                        userVerbatim: note,
                      },
                      { clearDraft: Boolean(draftValue.trim()) },
                    );
                  }}
                  className="rounded-lg hairline bg-card px-2.5 py-1 text-left text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-warn disabled:opacity-50"
                >
                  暂缓
                </button>
              )}
            </div>
          )}

          {highRiskPendingOpt && (
            <div data-testid="morning-high-risk-confirm" className="space-y-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
              <div className="flex items-start gap-1.5 text-warn">
                <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>高风险 / 涉及费用确认：{highRiskPendingOpt.decisionText}{highRiskPendingOpt.scopeNote ? `（${highRiskPendingOpt.scopeNote}）` : ""}</span>
              </div>
              <div className="flex items-center gap-2">
                <Btn
                  size="xs"
                  variant="solid"
                  data-testid="morning-high-risk-confirm-btn"
                  loading={submitting}
                  onClick={() =>
                    void submitDecisionPayload(
                      {
                        ...(highRiskPendingOpt.optionId ? { optionId: highRiskPendingOpt.optionId } : {}),
                        kind: amending ? "amend" : highRiskPendingOpt.kind,
                        decision: highRiskPendingOpt.decisionText,
                        userVerbatim: highRiskPendingOpt.decisionText,
                        scopeNote: highRiskPendingOpt.scopeNote,
                        coveredSubQuestionIds: highRiskPendingOpt.coveredSubQuestionIds,
                        remainingOverviewClause: highRiskPendingOpt.remainingOverviewClause,
                        resolution: highRiskPendingOpt.resolution,
                        requiresHighRiskConfirm: true,
                        highRiskConfirmed: true,
                      },
                      { clearDraft: !highRiskPendingOpt.optionId },
                    )
                  }
                >
                  确认仅允许本次
                </Btn>
                <Btn size="xs" disabled={submitting} onClick={() => setHighRiskPendingOpt(null)}>取消</Btn>
              </div>
            </div>
          )}

          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(ev) => {
              ev.preventDefault();
              const text = draftValue.trim();
              if (isArtifactCategory) {
                if (!text) return;
                // Enter on artifact feedback input saves a deferred comment, never accept_artifact.
                void submitDecisionPayload(
                  {
                    kind: "decide",
                    resolution: "deferred",
                    decision: text,
                    userVerbatim: text,
                  },
                  { clearDraft: true },
                );
                return;
              }
              if (!text) return;
              const isAuthCard = decision.category === "authorize_once";
              void submitDecisionPayload(
                {
                  kind: amending ? "amend" : (isAuthCard ? "authorize_once" : "decide"),
                  ...(isAuthCard ? { resolution: "deferred" as const } : {}),
                  decision: text,
                  userVerbatim: text,
                },
                { clearDraft: true },
              );
            }}
          >
            {isArtifactCategory && decision.options.length === 0 && !amending && (
              <Btn
                type="button"
                size="xs"
                variant="solid"
                data-testid="morning-artifact-accept-btn"
                loading={submitting}
                disabled={submitting || isArtifactMutated}
                onClick={() => {
                  if (submitting || isArtifactMutated) return;
                  const text = draftValue.trim();
                  const acceptText = text
                    ? `验收通过：${text}`
                    : `验收通过${locator.artifactVersion ? `（${locator.artifactVersion}）` : ""}`;
                  void submitDecisionPayload(
                    {
                      kind: "accept_artifact",
                      resolution: "confirmed",
                      decision: acceptText,
                      userVerbatim: text || "验收通过",
                      artifactRelPath: locator.artifactRelPath,
                      artifactVersion: locator.artifactVersion,
                    },
                    { clearDraft: Boolean(text) },
                  );
                }}
              >
                {draftValue.trim() ? "附说明通过" : "验收通过"}
              </Btn>
            )}
            <input
              aria-label="补充说明或自定义决定"
              data-testid="morning-decision-custom-input"
              value={draftValue}
              disabled={submitting}
              placeholder={
                isArtifactCategory
                  ? decision.options.length > 0
                    ? "或填写具体修改意见 / 补充说明…"
                    : "补充说明，或填写退回修改意见…"
                  : "补充说明或自定义决定…"
              }
              onChange={(ev) => onDraftChange(ev.target.value)}
              className="min-w-[148px] flex-1 rounded-md hairline bg-background px-2.5 py-1 text-xs text-foreground outline-none focus:border-ring"
            />
            {isArtifactCategory ? (
              <>
                <Btn
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="morning-artifact-custom-reject"
                  disabled={submitting || !draftValue.trim()}
                  onClick={() => {
                    const text = draftValue.trim();
                    if (!text) return;
                    void submitDecisionPayload(
                      {
                        kind: "reject_artifact",
                        resolution: "rejected",
                        decision: text,
                        userVerbatim: text,
                        reason: text,
                        artifactRelPath: locator.artifactRelPath,
                        artifactVersion: locator.artifactVersion,
                      },
                      { clearDraft: true },
                    );
                  }}
                >
                  退回修改
                </Btn>
                {decision.options.length > 0 && (
                  <Btn
                    type="button"
                    size="xs"
                    variant="solid"
                    data-testid="morning-artifact-accept-btn"
                    loading={submitting}
                    disabled={submitting || !draftValue.trim() || isArtifactMutated}
                    onClick={() => {
                      const text = draftValue.trim();
                      if (!text || submitting || isArtifactMutated) return;
                      void submitDecisionPayload(
                        {
                          kind: "accept_artifact",
                          resolution: "confirmed",
                          decision: `验收通过：${text}`,
                          userVerbatim: text,
                          artifactRelPath: locator.artifactRelPath,
                          artifactVersion: locator.artifactVersion,
                        },
                        { clearDraft: true },
                      );
                    }}
                  >
                    按说明通过
                  </Btn>
                )}
              </>
            ) : decision.category === "authorize_once" ? (
              <>
                <Btn
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="morning-auth-custom-reject"
                  disabled={submitting || !draftValue.trim()}
                  onClick={() => {
                    const text = draftValue.trim();
                    if (!text) return;
                    void submitDecisionPayload(
                      {
                        kind: amending ? "amend" : "authorize_once",
                        resolution: "rejected",
                        decision: text,
                        userVerbatim: text,
                      },
                      { clearDraft: true },
                    );
                  }}
                >
                  以此说明拒绝
                </Btn>
                <Btn
                  type="submit"
                  size="xs"
                  variant="outline"
                  data-testid="morning-decision-custom-submit"
                  loading={submitting}
                  disabled={!draftValue.trim()}
                >
                  {amending ? "存为改口备注（待确认）" : "存为备注（待确认）"}
                </Btn>
              </>
            ) : (
              <Btn type="submit" size="xs" variant="outline" data-testid="morning-decision-custom-submit" loading={submitting} disabled={!draftValue.trim()}>
                {amending ? "确认改口" : "提交决定"}
              </Btn>
            )}
          </form>
        </div>
      )}

      {actionError && (
        <p className="mt-2 text-xs text-destructive" onClick={(ev) => ev.stopPropagation()}>{actionError}</p>
      )}

      {evidenceBoxOpen && (
        <div data-testid="morning-uncertain-evidence-box" onClick={(ev) => ev.stopPropagation()} className="mt-2.5 space-y-1.5 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5 font-medium text-warn">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{evidenceReason || "出处尚未完全确认，请先核对可确认依据："}</span>
            </div>
            <button type="button" onClick={() => setEvidenceBoxOpen(false)} className="text-[11px] text-muted-foreground hover:text-foreground">收起</button>
          </div>
          {locator.uncertainEvidence && locator.uncertainEvidence.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-foreground/90">
              {locator.uncertainEvidence.map((evText, idx) => <li key={idx}>{evText}</li>)}
            </ul>
          )}
          {locator.quoteExcerpt && (
            <p className="rounded bg-background/70 px-2 py-1 text-[11.5px] text-muted-foreground">摘录：{locator.quoteExcerpt}</p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {openKbDoc && locator.projectCardPath && (
              <Btn size="xs" variant="outline" onClick={() => openKbDoc(locator.projectCardPath!)}>
                <FileText className="size-3" aria-hidden />
                查看项目卡 ({locator.projectCardPath})
              </Btn>
            )}
            {locator.threadId && (
              <Btn size="xs" variant="solid" data-testid="morning-confirm-uncertain-thread" onClick={navigateToOriginalThread}>
                已核对依据，打开该对话
              </Btn>
            )}
          </div>
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5" onClick={(ev) => ev.stopPropagation()}>
        {showAnswerOriginal && (
          <Btn size="xs" variant="outline" data-testid="morning-jump-original-question" onClick={handleJumpOriginalQuestion}>
            <ExternalLink className="size-3" aria-hidden />
            回答原问题
          </Btn>
        )}
        <Btn size="xs" variant="outline" data-testid="morning-jump-project-draft" onClick={handleJumpProjectDraft}>
          <MessageSquarePlus className="size-3" aria-hidden />
          在本项目另聊
        </Btn>
        {isArtifactCategory && (
          <Btn size="xs" variant="outline" data-testid="morning-jump-inspect-artifact" onClick={handleJumpInspectArtifact}>
            <FileCheck2 className="size-3" aria-hidden />
            查看成品
          </Btn>
        )}
        {openKbDoc && locator.projectCardPath && (
          <Btn size="xs" variant="ghost" onClick={() => openKbDoc(locator.projectCardPath!)}>
            <FileText className="size-3" aria-hidden />
            项目卡
          </Btn>
        )}
        {onAskContext && (
          <Btn size="xs" variant="ghost" disabled={chatBusy} data-testid="morning-decision-ask-ai" onClick={() => onAskContext()}>
            <MessageSquare className="size-3" aria-hidden />
            就该项问 AI
          </Btn>
        )}
      </div>
    </article>
  );
}
