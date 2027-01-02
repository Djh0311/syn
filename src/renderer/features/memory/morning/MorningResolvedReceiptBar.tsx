import { useState } from "react";
import { Check, ExternalLink } from "lucide-react";
import type { MorningDecisionFollowUp, MorningDecisionReceipt } from "../../../../shared/protocol";
import * as wb from "../../../store/workbenchStore";
import { cn } from "../../../ui";
import {
  formatFollowUpDestination,
  formatThreadDeliveryNote,
  resolveFrontendNodeId,
  type MorningStageEntry,
} from "./morningAdapter";

export interface MorningResolvedReceiptBarProps {
  reportNodeId: string;
  entry: MorningStageEntry;
  receipt: MorningDecisionReceipt;
  followUp?: MorningDecisionFollowUp;
  readOnly: boolean;
  submitting: boolean;
  errorMessage: string;
  followUpAnswers: Record<string, string>;
  onFollowUpAnswerChange: (questionId: string, value: string) => void;
  onSubmitFollowUpConfirm: () => void;
  onStartAmend: () => void;
  onRevoke: () => void;
  onBeforeJump?: () => void;
  openThread?: (nodeId: string, threadId: string) => void;
}

export function MorningResolvedReceiptBar({
  reportNodeId,
  entry,
  receipt,
  followUp,
  readOnly,
  submitting,
  errorMessage,
  followUpAnswers,
  onFollowUpAnswerChange,
  onSubmitFollowUpConfirm,
  onStartAmend,
  onRevoke,
  onBeforeJump,
  openThread,
}: MorningResolvedReceiptBarProps) {
  const [receiptExpanded, setReceiptExpanded] = useState(false);

  const ownerQuote = receipt.ownerVerbatim?.trim() || receipt.userVerbatim?.trim() || receipt.decisionText;
  const routedNote =
    receipt.routedSummary?.trim() ||
    formatFollowUpDestination(followUp, receipt.projectName ?? entry.projectName) ||
    (receipt.status === "deferred"
      ? "已暂缓处理"
      : formatThreadDeliveryNote(receipt.threadDelivery) ||
        (receipt.writtenTo ? `已写入 ${receipt.writtenTo}（未送达：无承接回执）` : "已记录，未送达（无承接回执）"));
  const awaitingFollowUp = followUp?.phase === "awaiting_confirmation" && followUp.questions.length > 0;
  const allAnswered =
    awaitingFollowUp && followUp.questions.every((q) => (followUpAnswers[q.questionId] ?? q.answer ?? "").trim().length > 0);
  const isLongReceipt = ownerQuote.length + routedNote.length > 42;

  return (
    <article
      data-testid="morning-stage-item-resolved"
      data-decision-id={entry.decisionId}
      className="rounded-xl bg-[#f3f1ec] px-4 py-2.5 transition-colors hover:bg-[#eceae3] dark:bg-[#24231f] dark:hover:bg-[#2b2924]"
    >
      <div className="flex items-center justify-between gap-3">
        <div
          onClick={() => isLongReceipt && setReceiptExpanded((v) => !v)}
          className={cn(
            "min-w-0 flex-1 text-[13.5px] leading-relaxed text-[#56534c] dark:text-[#aea99f]",
            receiptExpanded ? "break-words" : "truncate",
            isLongReceipt && "cursor-pointer",
          )}
          title={!receiptExpanded ? `「${ownerQuote}」· ${routedNote}` : undefined}
        >
          <span className="mr-1.5 inline-flex items-center align-middle font-bold text-[#256847] dark:text-[#6cc293]">
            <Check className="size-3.5" aria-hidden />
          </span>
          <span className="mr-1.5 font-mono text-xs text-[#8a867d] dark:text-[#78746b]">
            #{entry.num} {entry.projectName}
          </span>
          <span className="font-medium text-[#1c1b18] dark:text-[#edeae3]">「{ownerQuote}」</span>
          <span className="ml-1.5 text-[12.5px] text-[#256847] dark:text-[#6cc293]">· {routedNote}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2.5 whitespace-nowrap text-xs">
          {isLongReceipt && (
            <button
              type="button"
              data-testid="morning-item-receipt-expand-btn"
              onClick={() => setReceiptExpanded((v) => !v)}
              className="text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              {receiptExpanded ? "收起" : "展开"}
            </button>
          )}
          {followUp?.phase === "dispatched" && followUp.target?.threadId && openThread && (
            <button
              type="button"
              onClick={() => {
                onBeforeJump?.();
                const targetNode = resolveFrontendNodeId(wb.useWorkbench.getState().nodes, followUp.target?.nodeId, reportNodeId);
                openThread(targetNode, followUp.target!.threadId!);
              }}
              className="inline-flex items-center gap-1 text-[#2f5d50] hover:underline dark:text-[#68b29b]"
            >
              承接对话 <ExternalLink className="size-3" aria-hidden />
            </button>
          )}
          {!readOnly && (
            <>
              <button
                type="button"
                data-testid="morning-item-amend-btn"
                disabled={submitting}
                onClick={onStartAmend}
                className="text-[#8a867d] transition-colors hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
              >
                修改
              </button>
              <button
                type="button"
                data-testid="morning-item-revoke-btn"
                disabled={submitting}
                onClick={onRevoke}
                className="text-[#8a867d] transition-colors hover:text-[#b5432a] dark:text-[#78746b] dark:hover:text-[#e67a63]"
              >
                撤回
              </button>
            </>
          )}
        </div>
      </div>

      {awaitingFollowUp && (
        <div
          data-testid="morning-followup-confirm-panel"
          className="mt-2.5 space-y-2 rounded-lg border border-[#9a6515]/30 bg-[#9a6515]/[0.07] p-3 text-xs dark:border-[#e2b05a]/30 dark:bg-[#e2b05a]/[0.09]"
        >
          <div className="font-medium text-[#9a6515] dark:text-[#e2b05a]">
            开工前有 {followUp.questions.length} 项待确认，答复后立即放行：
          </div>
          {followUp.questions.map((q) => {
            const ans = followUpAnswers[q.questionId] ?? q.answer ?? "";
            return (
              <div key={q.questionId} className="space-y-1.5">
                <div className="font-medium text-[#1c1b18] dark:text-[#edeae3]">{q.question}</div>
                {q.suggestedOptions && q.suggestedOptions.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {q.suggestedOptions.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        disabled={submitting || readOnly}
                        onClick={() => onFollowUpAnswerChange(q.questionId, opt)}
                        className={cn(
                          "rounded-md border border-[#1c1b18]/[0.14] bg-white px-2 py-0.5 text-[11.5px] text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#edeae3]",
                          ans === opt && "border-[#2f5d50] dark:border-[#68b29b]",
                        )}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                )}
                <input
                  data-testid="morning-followup-answer-input"
                  aria-label={q.question}
                  disabled={submitting || readOnly}
                  value={ans}
                  placeholder="输入确认答复…"
                  onChange={(e) => onFollowUpAnswerChange(q.questionId, e.target.value)}
                  className="w-full min-w-0 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-1.5 text-xs text-[#1c1b18] outline-none focus:border-[#2f5d50] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#edeae3] dark:focus:border-[#68b29b]"
                />
              </div>
            );
          })}
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="morning-followup-confirm-btn"
              disabled={submitting || readOnly || !allAnswered}
              onClick={onSubmitFollowUpConfirm}
              className="rounded-md bg-[#2f5d50] px-3 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-45 dark:bg-[#68b29b] dark:text-[#141412]"
            >
              {submitting ? "提交中…" : "确认并放行继续"}
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="mt-1.5 break-words text-xs text-[#b5432a] dark:text-[#e67a63]">
          {errorMessage}
        </p>
      )}
    </article>
  );
}
