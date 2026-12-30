import { useCallback, useState } from "react";
import { AlertTriangle, ArrowUpRight, MoreHorizontal, Pencil } from "lucide-react";
import { toast } from "sonner";
import type { MorningDecisionFollowUp, MorningDecisionReceipt } from "../../../../shared/protocol";
import {
  buildMorningProjectDiscussDraft,
  buildReturnContextFromDecision,
  useMorningSessionStore,
} from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import { cn } from "../../../ui";
import {
  isReceiptResolved,
  resolveFrontendNodeId,
  resolveTargetProject,
  type MorningStageEntry,
} from "./morningAdapter";
import { MorningItemOverflowMenu } from "./MorningItemOverflowMenu";
import { MorningPredictAnnotator } from "./MorningPredictAnnotator";
import { MorningResolvedReceiptBar } from "./MorningResolvedReceiptBar";
import { useMorningItemActions } from "./useMorningItemActions";

export interface MorningStageItemProps {
  reportNodeId: string;
  reportDate: string;
  entry: MorningStageEntry;
  receipt?: MorningDecisionReceipt;
  isAnnotating: boolean;
  readOnly?: boolean;
  draftValue?: string;
  onDraftChange?: (value: string) => void;
  onToggleAnnotator: () => void;
  onCloseAnnotator: () => void;
  onSettled: (decisionId: string, receipt: MorningDecisionReceipt) => void;
  onBeforeJump?: () => void;
  onAskEntry?: () => void;
  openKbDoc?: (relPath: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
}

export function MorningStageItem({
  reportNodeId,
  reportDate,
  entry,
  receipt,
  isAnnotating,
  readOnly = false,
  draftValue,
  onDraftChange,
  onToggleAnnotator,
  onCloseAnnotator,
  onSettled,
  onBeforeJump,
  onAskEntry,
  openKbDoc,
  openThread,
}: MorningStageItemProps) {
  const setReturnContext = useMorningSessionStore((s) => s.setReturnContext);
  const setReceiptOverride = useMorningSessionStore((s) => s.setReceiptOverride);
  const [amending, setAmending] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [followUpSubmitting, setFollowUpSubmitting] = useState(false);
  const [followUpAnswers, setFollowUpAnswers] = useState<Record<string, string>>({});

  const reportKey = `${reportNodeId}:${reportDate}`;
  const resolved = isReceiptResolved(receipt);
  const locator = entry.decision?.locator;
  const followUp: MorningDecisionFollowUp | undefined = receipt?.followUp;
  const isP2 = entry.tier === "p2";
  const showAnnotator = !readOnly && (isAnnotating || amending);
  const artifactMutated = Boolean(
    entry.artifactMutation?.mutated || entry.artifactMutation?.status === "changed",
  );

  const handleActionCompleted = useCallback(() => {
    onDraftChange?.("");
    setAmending(false);
    onCloseAnnotator();
  }, [onCloseAnnotator, onDraftChange]);

  const {
    submitting: actionSubmitting,
    highRiskReason,
    errorMessage,
    setHighRiskReason,
    setErrorMessage,
    clearFeedback,
    runInstruct,
  } = useMorningItemActions({
    reportNodeId,
    reportDate,
    decisionId: entry.decisionId,
    source: entry.source,
    projectName: entry.projectName,
    projectCardPath: entry.projectCardPath,
    title: entry.title,
    expectedFileHash: entry.overviewItem?.currentFileHash,
    readOnly,
    onSettled,
    onCompleted: handleActionCompleted,
  });

  const submitting = actionSubmitting || followUpSubmitting;

  const submitFollowUpConfirm = async () => {
    if (!receipt || !followUp || submitting || readOnly) return;
    const answers = followUp.questions
      .map((q) => ({ questionId: q.questionId, answer: (followUpAnswers[q.questionId] ?? q.answer ?? "").trim() }))
      .filter((a) => a.answer.length > 0);
    if (answers.length < followUp.questions.length) return;
    setFollowUpSubmitting(true);
    setErrorMessage("");
    try {
      const res = await wb.decideMorningItem(reportNodeId, {
        source: entry.source === "overview_md" ? "overview_md" : "companion",
        reportDate,
        decisionId: entry.decisionId,
        kind: "decide",
        intent: followUp.intent,
        confirmFollowUp: true,
        followUpAnswers: answers,
        decision: receipt.ownerVerbatim ?? receipt.decisionText,
        userVerbatim: receipt.ownerVerbatim ?? receipt.userVerbatim ?? receipt.decisionText,
        projectName: entry.projectName,
        projectCardPath: entry.projectCardPath,
      });
      const updated = res.decisionReceipt ?? { ...receipt, followUp: res.followUp ?? receipt.followUp };
      setReceiptOverride(reportKey, entry.decisionId, updated);
      onSettled(entry.decisionId, updated);
      toast.success("已确认并放行继续执行");
    } catch (err) {
      setErrorMessage(wb.errorLabel(err));
    } finally {
      setFollowUpSubmitting(false);
    }
  };

  const handleOpenExtraLink = () => {
    if (!entry.extraLink) return;
    const relPath = entry.extraLink.path;
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator?.nodeId, reportNodeId);
    if (locator) {
      const match = resolveTargetProject(nodes, targetNodeId, locator);
      if (match.status === "matched") {
        onBeforeJump?.();
        if (entry.decision) {
          setReturnContext(
            buildReturnContextFromDecision(reportNodeId, reportDate, "inspect_artifact", entry.decision, {
              targetNodeId,
              targetProjectId: match.projectId,
            }),
          );
        }
        wb.openFilePreview({ nodeId: targetNodeId, projectId: match.projectId, relPath, threadId: locator.threadId });
        return;
      }
    }
    if (openKbDoc) {
      onBeforeJump?.();
      openKbDoc(relPath);
      return;
    }
    toast.info(`关联路径：${relPath}`);
  };

  const handleJumpOriginalThread = () => {
    if (!locator?.threadId) return;
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator.nodeId, reportNodeId);
    if (nodes[targetNodeId] && nodes[targetNodeId].status !== "online") {
      toast.error("原对话所在机器当前离线");
      return;
    }
    onBeforeJump?.();
    if (entry.decision) {
      setReturnContext(
        buildReturnContextFromDecision(reportNodeId, reportDate, "answer_question", entry.decision, { targetNodeId }),
      );
    }
    if (openThread) openThread(targetNodeId, locator.threadId);
    else {
      void wb.selectThread(targetNodeId, locator.threadId);
      wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "chat" }));
    }
    wb.requestTranscriptJump({
      nodeId: targetNodeId,
      threadId: locator.threadId,
      ...(locator.itemId ? { itemId: locator.itemId } : {}),
      query: locator.quoteExcerpt ?? entry.title,
    });
  };

  const handleDiscussInProject = () => {
    if (!entry.decision || !locator) {
      onAskEntry?.();
      return;
    }
    const nodes = wb.useWorkbench.getState().nodes;
    const targetNodeId = resolveFrontendNodeId(nodes, locator.nodeId, reportNodeId);
    const match = resolveTargetProject(nodes, targetNodeId, locator);
    if (match.status !== "matched") {
      toast.error(match.status === "offline" ? "对应机器当前离线" : match.reason);
      return;
    }
    onBeforeJump?.();
    const draft = buildMorningProjectDiscussDraft(reportDate, entry.decision);
    setReturnContext(
      buildReturnContextFromDecision(reportNodeId, reportDate, "discuss_draft", entry.decision, {
        targetNodeId,
        targetProjectId: match.projectId,
      }),
    );
    if (!wb.startNewChat({ fresh: true, nodeId: targetNodeId, projectId: match.projectId })) {
      toast.error("暂时无法在该项目开启新对话");
      return;
    }
    wb.updateDraftChat({ text: draft });
    wb.useWorkbench.setState((s) => ({ mainOpenSeq: s.mainOpenSeq + 1, mainOpenTarget: "draft" }));
  };

  if (resolved && !amending && receipt) {
    return (
      <MorningResolvedReceiptBar
        reportNodeId={reportNodeId}
        entry={entry}
        receipt={receipt}
        followUp={followUp}
        readOnly={readOnly}
        submitting={submitting}
        errorMessage={errorMessage}
        followUpAnswers={followUpAnswers}
        onFollowUpAnswerChange={(qId, val) => setFollowUpAnswers((prev) => ({ ...prev, [qId]: val }))}
        onSubmitFollowUpConfirm={() => void submitFollowUpConfirm()}
        onStartAmend={() => {
          setAmending(true);
          clearFeedback();
        }}
        onRevoke={() => void runInstruct("revoke", "")}
        onBeforeJump={onBeforeJump}
        openThread={openThread}
      />
    );
  }

  return (
    <article
      data-testid="morning-stage-item"
      data-decision-id={entry.decisionId}
      data-tier={entry.tier}
      className={cn(
        "min-w-0 rounded-xl border transition-all",
        isP2 && !showAnnotator
          ? "border-transparent bg-transparent px-4 py-3.5 hover:border-[#1c1b18]/[0.09] hover:bg-white hover:shadow-[0_1px_2px_rgba(20,18,14,0.04)] dark:hover:border-[#edeae3]/[0.09] dark:hover:bg-[#1c1b18] dark:hover:shadow-[0_1px_2px_rgba(0,0,0,0.28)]"
          : "border-[#1c1b18]/[0.09] bg-white px-5 py-4 shadow-[0_1px_2px_rgba(20,18,14,0.04)] hover:border-[#1c1b18]/[0.16] dark:border-[#edeae3]/[0.09] dark:bg-[#1c1b18] dark:shadow-[0_1px_2px_rgba(0,0,0,0.28)] dark:hover:border-[#edeae3]/[0.18]",
        showAnnotator && "border-[#2f5d50] shadow-[0_4px_18px_rgba(47,93,80,0.08)] dark:border-[#68b29b]",
      )}
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-[#8a867d] dark:text-[#78746b]">
        <span className="font-mono text-[11.5px] font-semibold">#{entry.num}</span>
        <span
          className={cn(
            "rounded-full px-2 py-0.5 text-[11.5px] font-semibold",
            isP2
              ? "bg-[#b5432a]/[0.09] text-[#b5432a] dark:bg-[#e67a63]/[0.14] dark:text-[#e67a63]"
              : "bg-[#2f5d50]/[0.09] text-[#2f5d50] dark:bg-[#68b29b]/[0.13] dark:text-[#68b29b]",
          )}
        >
          {entry.tagText}
        </span>
        {artifactMutated && (
          <span
            data-testid="morning-artifact-mutated-badge"
            title={entry.artifactMutation?.reason || "成品原件在生成晨报后发生了变动，建议先复看再批示"}
            className="inline-flex items-center gap-1 rounded-full bg-[#9a6515]/[0.12] px-2 py-0.5 text-[11px] font-medium text-[#9a6515] dark:bg-[#e2b05a]/[0.16] dark:text-[#e2b05a]"
          >
            <AlertTriangle className="size-3 shrink-0" aria-hidden />
            原件已变动，建议复看
          </span>
        )}
      </div>

      <h3 className="m-0 mb-1.5 break-words text-[16px] font-semibold leading-snug text-[#1c1b18] dark:text-[#edeae3]">
        {entry.title}
      </h3>
      <p className="m-0 break-words text-[14.5px] leading-[1.72] text-[#56534c] dark:text-[#aea99f]">{entry.body}</p>

      {entry.advice && (
        <p className="mt-2.5 break-words border-l-2 border-[#2f5d50] pl-2.5 text-[13.5px] leading-relaxed text-[#1c1b18] dark:border-[#68b29b] dark:text-[#edeae3]">
          <span className="font-medium text-[#2f5d50] dark:text-[#68b29b]">AI 建议：</span>
          {entry.advice}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3.5 text-[13px]">
          {entry.extraLink && (
            <button
              type="button"
              onClick={handleOpenExtraLink}
              className="inline-flex items-center gap-1 text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              <ArrowUpRight className="size-3.5" aria-hidden />
              {entry.extraLink.label}
            </button>
          )}
          {entry.evidence.length > 0 && (
            <button
              type="button"
              data-testid="morning-item-evidence-btn"
              aria-expanded={evidenceOpen}
              onClick={() => setEvidenceOpen((v) => !v)}
              className="text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              {evidenceOpen ? "收起依据" : "看依据"}
            </button>
          )}
          {locator?.threadId && (
            <button
              type="button"
              onClick={handleJumpOriginalThread}
              className="text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              去原对话
            </button>
          )}
          {entry.projectCardPath && openKbDoc && (
            <button
              type="button"
              onClick={() => {
                onBeforeJump?.();
                openKbDoc(entry.projectCardPath!);
              }}
              className="text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              项目卡
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {!readOnly && (
            <button
              type="button"
              data-testid="morning-annotate-btn"
              onClick={() => {
                if (amending) setAmending(false);
                else onToggleAnnotator();
              }}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-semibold text-[#2f5d50] transition-colors hover:bg-[#2f5d50]/[0.08] dark:text-[#68b29b] dark:hover:bg-[#68b29b]/[0.12]"
            >
              <Pencil className="size-3.5" aria-hidden />
              {showAnnotator ? "收起批注" : "批一句"}
            </button>
          )}
          <button
            type="button"
            data-testid="morning-item-more-btn"
            aria-label="更多操作"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((v) => !v)}
            className="grid size-7 place-items-center rounded-md text-[#8a867d] transition-colors hover:bg-[#f3f1ec] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:bg-[#24231f] dark:hover:text-[#edeae3]"
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </button>
        </div>
      </div>

      {moreOpen && (
        <MorningItemOverflowMenu
          reportNodeId={reportNodeId}
          decisionId={entry.decisionId}
          projectCardPath={entry.projectCardPath}
          locator={locator}
          receipt={receipt}
          evidenceCount={entry.evidence.length}
          evidenceOpen={evidenceOpen}
          submitting={submitting}
          readOnly={readOnly}
          onToggleEvidence={() => setEvidenceOpen((v) => !v)}
          onDiscussInProject={handleDiscussInProject}
          onOpenProjectCard={
            entry.projectCardPath && openKbDoc
              ? () => {
                  onBeforeJump?.();
                  openKbDoc(entry.projectCardPath!);
                }
              : undefined
          }
          onAskEntry={onAskEntry}
        />
      )}

      {evidenceOpen && entry.evidence.length > 0 && (
        <div
          data-testid="morning-item-evidence-box"
          className="mt-2.5 rounded-lg bg-[#f3f1ec] px-3.5 py-2.5 text-[13px] leading-relaxed text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]"
        >
          <div className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">依据与溯源</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-4">
            {entry.evidence.map((ev, idx) => (
              <li key={idx} className="break-words">
                {ev}
              </li>
            ))}
          </ul>
        </div>
      )}

      {showAnnotator && (
        <MorningPredictAnnotator
          key={`${entry.decisionId}:${amending ? "amend" : "instruct"}`}
          predictedText={entry.predictedInstruction}
          initialValue={
            amending ? (receipt?.ownerVerbatim ?? receipt?.userVerbatim ?? receipt?.decisionText ?? "") : undefined
          }
          draftValue={amending ? undefined : draftValue}
          onDraftChange={amending ? undefined : onDraftChange}
          mode={amending ? "amend" : "instruct"}
          readOnly={readOnly}
          submitting={submitting}
          highRiskReason={highRiskReason}
          errorMessage={errorMessage}
          onDismissHighRisk={() => setHighRiskReason(null)}
          onSubmit={async (text, opts) => {
            await runInstruct(amending ? "amend" : "instruct", text, Boolean(opts?.highRiskConfirmed));
          }}
          onDefer={async () => {
            await runInstruct("defer", "先放放，过几天再说");
          }}
          onCancel={() => {
            setAmending(false);
            clearFeedback();
            onCloseAnnotator();
          }}
        />
      )}
    </article>
  );
}
