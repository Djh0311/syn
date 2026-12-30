import { useCallback, useState } from "react";
import { Check, Pencil } from "lucide-react";
import type { MorningDecisionReceipt } from "../../../../shared/protocol";
import { isReceiptResolved, type MorningShelvedEntry } from "./morningAdapter";
import { MorningPredictAnnotator } from "./MorningPredictAnnotator";
import { useMorningItemActions } from "./useMorningItemActions";

export interface MorningShelvedRowProps {
  reportNodeId: string;
  reportDate: string;
  item: MorningShelvedEntry;
  receipt?: MorningDecisionReceipt;
  readOnly?: boolean;
  onSettled: (decisionId: string, receipt: MorningDecisionReceipt) => void;
}

export function MorningShelvedRow({
  reportNodeId,
  reportDate,
  item,
  receipt,
  readOnly,
  onSettled,
}: MorningShelvedRowProps) {
  const [openAnnotator, setOpenAnnotator] = useState(false);
  const [amending, setAmending] = useState(false);
  const resolved = isReceiptResolved(receipt);

  const handleCompleted = useCallback(() => {
    setOpenAnnotator(false);
    setAmending(false);
  }, []);

  const {
    submitting,
    highRiskReason,
    errorMessage,
    setHighRiskReason,
    clearFeedback,
    runInstruct,
  } = useMorningItemActions({
    reportNodeId,
    reportDate,
    decisionId: item.decisionId,
    source: item.source,
    projectName: item.projectName,
    projectCardPath: item.projectCardPath,
    title: item.title,
    readOnly,
    isShelved: true,
    onSettled,
    onCompleted: handleCompleted,
  });

  if (resolved && !amending && receipt) {
    const quote = receipt.ownerVerbatim?.trim() || receipt.userVerbatim?.trim() || receipt.decisionText;
    return (
      <div
        data-testid="morning-shelved-item-resolved"
        className="rounded-lg bg-[#f3f1ec] px-3 py-2 text-xs text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="min-w-0 flex-1 break-words">
            <span className="mr-1 inline-flex font-bold text-[#256847] dark:text-[#6cc293]">
              <Check className="size-3" aria-hidden />
            </span>
            <span className="font-medium text-[#1c1b18] dark:text-[#edeae3]">{item.projectName}：</span>
            <span>「{quote}」</span>
            {receipt.routedSummary && (
              <span className="ml-1 text-[#256847] dark:text-[#6cc293]">· {receipt.routedSummary}</span>
            )}
          </div>
          {!readOnly && (
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                data-testid="morning-shelved-amend-btn"
                disabled={submitting}
                onClick={() => {
                  clearFeedback();
                  setAmending(true);
                  setOpenAnnotator(true);
                }}
                className="text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
              >
                修改
              </button>
              <button
                type="button"
                data-testid="morning-shelved-revoke-btn"
                disabled={submitting}
                onClick={() => void runInstruct("revoke", "")}
                className="text-[#8a867d] hover:text-[#b5432a] dark:text-[#78746b] dark:hover:text-[#e67a63]"
              >
                撤回
              </button>
            </div>
          )}
        </div>
        {errorMessage && (
          <p
            role="alert"
            data-testid="morning-shelved-error"
            className="mt-1.5 break-words text-xs text-[#b5432a] dark:text-[#e67a63]"
          >
            {errorMessage}
          </p>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="morning-shelved-item"
      className="rounded-lg border border-[#1c1b18]/[0.09] bg-white p-3 text-xs dark:border-[#edeae3]/[0.09] dark:bg-[#1c1b18]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">{item.projectName}</span>
          <span className="rounded-full bg-[#f3f1ec] px-2 py-0.5 text-[11px] text-[#8a867d] dark:bg-[#24231f] dark:text-[#78746b]">
            连续 {item.inactiveDays} 天未理
          </span>
        </div>
        {!readOnly && (
          <button
            type="button"
            data-testid="morning-shelved-annotate-btn"
            onClick={() => setOpenAnnotator((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-[#2f5d50] hover:opacity-80 dark:text-[#68b29b]"
          >
            <Pencil className="size-3" aria-hidden />
            {openAnnotator ? "收起" : "批一句"}
          </button>
        )}
      </div>
      <div className="mt-1 break-words font-medium text-[#1c1b18] dark:text-[#edeae3]">{item.title}</div>
      {item.summary && (
        <p className="mt-1 break-words leading-relaxed text-[#56534c] dark:text-[#aea99f]">{item.summary}</p>
      )}
      {openAnnotator && (
        <MorningPredictAnnotator
          compact
          predictedText={item.predictedInstruction}
          initialValue={amending ? (receipt?.ownerVerbatim ?? receipt?.decisionText ?? "") : undefined}
          mode={amending ? "amend" : "instruct"}
          deferLabel="两周内别提醒我"
          readOnly={readOnly}
          submitting={submitting}
          highRiskReason={highRiskReason}
          errorMessage={errorMessage}
          onDismissHighRisk={() => setHighRiskReason(null)}
          onSubmit={async (text, opts) => {
            await runInstruct(amending ? "amend" : "instruct", text, Boolean(opts?.highRiskConfirmed));
          }}
          onDefer={async () => {
            await runInstruct("defer", "最近先不管这项，两周内别提醒我");
          }}
          onCancel={() => {
            setOpenAnnotator(false);
            setAmending(false);
            clearFeedback();
          }}
        />
      )}
    </div>
  );
}
