import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Sparkles } from "lucide-react";
import { toast } from "sonner";
import type {
  MorningDecisionReceipt,
  MorningInstructBatchItemOutcome,
  MorningInstructBatchResult,
} from "../../../../shared/protocol";
import { buildFallbackMorningReceipt, useMorningSessionStore } from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import {
  buildBatchPredictedDraft,
  isReceiptResolved,
  type MorningStageEntry,
} from "./morningAdapter";
import { MorningBatchNoticePanel } from "./MorningBatchNoticePanel";

interface FrozenBatchItemRef {
  num: number;
  decisionId: string;
  projectName: string;
  projectCardPath: string | null;
  title: string;
  source: MorningStageEntry["source"];
}

interface FrozenBatchSnapshot {
  reportDate: string;
  reportVersion?: string;
  fingerprint: string;
  items: FrozenBatchItemRef[];
}

function buildSnapshot(
  reportDate: string,
  entries: readonly MorningStageEntry[],
  reportVersion?: string | null,
): FrozenBatchSnapshot {
  const items: FrozenBatchItemRef[] = entries.map((e) => ({
    num: e.num,
    decisionId: e.decisionId,
    projectName: e.projectName,
    projectCardPath: e.projectCardPath,
    title: e.title,
    source: e.source,
  }));
  const trimmedVersion = reportVersion?.trim() || undefined;
  return {
    reportDate,
    ...(trimmedVersion ? { reportVersion: trimmedVersion } : {}),
    fingerprint: items.map((i) => `${i.num}:${i.decisionId}`).join("|"),
    items,
  };
}

function formatRetainedSegment(item: Pick<MorningInstructBatchItemOutcome, "num" | "ownerVerbatim">): string {
  const prefix = item.num ? `#${item.num} ` : "";
  return `${prefix}${item.ownerVerbatim}`.trim();
}

export interface MorningGlobalBatchBarProps {
  reportNodeId: string;
  reportDate: string;
  reportVersion?: string | null;
  entries: readonly MorningStageEntry[];
  receipts: Record<string, MorningDecisionReceipt>;
  readOnly?: boolean;
  onBatchSettled: () => void;
}

export function MorningGlobalBatchBar({
  reportNodeId,
  reportDate,
  reportVersion,
  entries,
  receipts,
  readOnly = false,
  onBatchSettled,
}: MorningGlobalBatchBarProps) {
  const setReceiptOverride = useMorningSessionStore((s) => s.setReceiptOverride);
  const [rawText, setRawText] = useState("");
  const [frozenSnapshot, setFrozenSnapshot] = useState<FrozenBatchSnapshot | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<MorningInstructBatchResult | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const composingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const reportKey = `${reportNodeId}:${reportDate}`;
  const currentSnapshot = useMemo(
    () => buildSnapshot(reportDate, entries, reportVersion),
    [entries, reportDate, reportVersion],
  );
  const unresolvedCount = useMemo(
    () => entries.filter((e) => !isReceiptResolved(receipts[e.decisionId])).length,
    [entries, receipts],
  );
  const allResolved = entries.length > 0 && unresolvedCount === 0;
  const isSnapshotDrifted = Boolean(
    frozenSnapshot &&
      rawText.trim().length > 0 &&
      (frozenSnapshot.reportDate !== reportDate ||
        frozenSnapshot.fingerprint !== currentSnapshot.fingerprint ||
        (frozenSnapshot.reportVersion &&
          currentSnapshot.reportVersion &&
          frozenSnapshot.reportVersion !== currentSnapshot.reportVersion)),
  );

  const handleTextChange = (next: string) => {
    setRawText(next);
    if (!next.trim()) setFrozenSnapshot(null);
    else if (!frozenSnapshot) setFrozenSnapshot(currentSnapshot);
  };

  const handleFillPrediction = () => {
    if (readOnly || entries.length === 0) return;
    const predicted = buildBatchPredictedDraft(entries, receipts);
    if (!predicted) {
      toast.info("当前事项均已批示，无需重复填入");
      return;
    }
    setRawText(predicted);
    setFrozenSnapshot(currentSnapshot);
    setErrorMessage("");
    textareaRef.current?.focus();
    toast.info("已按序号填入未批示条目的预测草稿，可直接改完一键发送");
  };

  const syncDriftedSnapshot = () => {
    setFrozenSnapshot(rawText.trim() ? currentSnapshot : null);
    toast.info("已同步最新序号，请核对草稿中的 #编号 后发送");
  };

  const applyDispatchedReceipts = (outcomes: readonly MorningInstructBatchItemOutcome[]) => {
    for (const item of outcomes) {
      if (!item.ok) continue;
      const nextReceipt: MorningDecisionReceipt =
        item.receipt ??
        buildFallbackMorningReceipt({
          decisionId: item.decisionId,
          kind: "decide",
          decisionText: item.ownerVerbatim,
          userVerbatim: item.ownerVerbatim,
          ownerVerbatim: item.ownerVerbatim,
          routedAction: item.routedAction,
          routedSummary: item.routedSummary,
          projectName: item.projectName,
        });
      setReceiptOverride(reportKey, item.decisionId, {
        ...nextReceipt,
        ownerVerbatim: nextReceipt.ownerVerbatim ?? item.ownerVerbatim,
        routedAction: nextReceipt.routedAction ?? item.routedAction,
        routedSummary: nextReceipt.routedSummary ?? item.routedSummary,
      });
    }
  };

  const handleSubmit = async () => {
    const trimmed = rawText.trim();
    if (!trimmed || submitting || readOnly) return;
    if (isSnapshotDrifted) {
      toast.warning("晨报序号刚已刷新，请先核对并点击「同步最新序号」后再发送");
      return;
    }
    const activeSnapshot = frozenSnapshot ?? currentSnapshot;
    setSubmitting(true);
    setErrorMessage("");
    try {
      const result = await wb.instructMorningBatch(reportNodeId, {
        reportDate: activeSnapshot.reportDate,
        ...(activeSnapshot.reportVersion ? { reportVersion: activeSnapshot.reportVersion } : {}),
        rawText: trimmed,
        items: activeSnapshot.items.map((e) => ({
          num: e.num,
          decisionId: e.decisionId,
          projectName: e.projectName,
          title: e.title,
          source: e.source,
        })),
      });
      applyDispatchedReceipts(result.dispatched);
      const failedItems = result.dispatched.filter((d) => !d.ok);
      const retainedDraft = [
        ...failedItems.map(formatRetainedSegment),
        ...result.highRiskPending.map(formatRetainedSegment),
        ...result.unmatchedSegments.map((s) => s.trim()).filter(Boolean),
      ].join("；");

      if (retainedDraft) {
        setRawText(retainedDraft);
        setFrozenSnapshot(activeSnapshot);
      } else {
        setRawText("");
        setFrozenSnapshot(null);
      }

      setFeedback(result);
      onBatchSettled();
      window.dispatchEvent(new Event("syn:inbox-sync"));

      const okCount = result.dispatched.filter((d) => d.ok).length;
      if (failedItems.length > 0) {
        toast.warning(`已成功 ${okCount} 条，${failedItems.length} 条失败已保留在输入框`);
      } else if (okCount > 0) {
        toast.success(result.summary || `已派发 ${okCount} 条批示`);
      } else if (result.highRiskPending.length > 0) {
        toast.warning("有条目涉及高风险操作，请在下方逐条确认");
      } else if (result.unmatchedSegments.length > 0) {
        toast.warning("未匹配到对应编号，请按 #1 / #2 序号核对后重试");
      }
    } catch (err) {
      setErrorMessage(wb.errorLabel(err));
    } finally {
      setSubmitting(false);
    }
  };

  const confirmHighRiskPendingItem = async (item: MorningInstructBatchItemOutcome) => {
    if (confirmingId || readOnly) return;
    setConfirmingId(item.decisionId);
    setErrorMessage("");
    try {
      const matchedEntry =
        frozenSnapshot?.items.find((e) => e.decisionId === item.decisionId) ??
        entries.find((e) => e.decisionId === item.decisionId);
      const res = await wb.instructMorningItem(reportNodeId, {
        decisionId: item.decisionId,
        instructionText: item.ownerVerbatim,
        reportDate,
        mode: "instruct",
        source: matchedEntry?.source ?? "companion",
        projectName: matchedEntry?.projectName ?? item.projectName,
        projectCardPath: matchedEntry?.projectCardPath ?? null,
        title: matchedEntry?.title ?? item.title,
      });
      if (res.highRiskRequired) {
        setErrorMessage(res.highRiskReason || "该高风险条目仍需在弹窗完成本人落槌确认");
        return;
      }
      const nextReceipt: MorningDecisionReceipt =
        res.decisionReceipt ??
        buildFallbackMorningReceipt({
          decisionId: item.decisionId,
          kind: "decide",
          decisionText: item.ownerVerbatim,
          ownerVerbatim: res.ownerVerbatim ?? item.ownerVerbatim,
          routedAction: res.routedAction,
          routedSummary: res.routedSummary,
          projectName: item.projectName,
        });
      setReceiptOverride(reportKey, item.decisionId, nextReceipt);
      const segToDrop = formatRetainedSegment(item);
      setRawText((prev) => {
        const nextParts = prev
          .split(/[；;\n]+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && s !== segToDrop && s !== item.ownerVerbatim.trim());
        const joined = nextParts.join("；");
        if (!joined) setFrozenSnapshot(null);
        return joined;
      });
      setFeedback((prev) =>
        prev
          ? {
              ...prev,
              highRiskPending: prev.highRiskPending.filter((p) => p.decisionId !== item.decisionId),
            }
          : null,
      );
      onBatchSettled();
      window.dispatchEvent(new Event("syn:inbox-sync"));
      toast.success(res.routedSummary || "高危批示已确认并派发");
    } catch (err) {
      setErrorMessage(wb.errorLabel(err));
      toast.error(wb.errorLabel(err));
    } finally {
      setConfirmingId(null);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const failedItems = feedback?.dispatched.filter((d) => !d.ok) ?? [];
  const unmatchedSegments = feedback?.unmatchedSegments ?? [];
  const highRiskPending = feedback?.highRiskPending ?? [];
  const lineCount = Math.min(4, Math.max(1, rawText.split("\n").length, Math.ceil(rawText.length / 48)));
  const hasNotice = Boolean(
    isSnapshotDrifted ||
      errorMessage ||
      failedItems.length > 0 ||
      unmatchedSegments.length > 0 ||
      highRiskPending.length > 0,
  );

  return (
    <div
      data-testid="morning-global-batch-bar"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-[#faf9f6] via-[#faf9f6]/92 to-transparent px-5 pb-4 pt-6 min-[980px]:px-9 dark:from-[#141412] dark:via-[#141412]/92"
    >
      <div className="mx-auto grid max-w-[1148px] grid-cols-1 gap-7 min-[980px]:grid-cols-[minmax(0,1.85fr)_minmax(300px,0.95fr)] min-[980px]:gap-10">
        <div className="pointer-events-auto min-w-0 space-y-2">
          {hasNotice && (
            <MorningBatchNoticePanel
              isSnapshotDrifted={isSnapshotDrifted}
              errorMessage={errorMessage}
              failedItems={failedItems}
              unmatchedSegments={unmatchedSegments}
              highRiskPending={highRiskPending}
              confirmingId={confirmingId}
              readOnly={readOnly}
              onSyncDriftedSnapshot={syncDriftedSnapshot}
              onConfirmHighRiskItem={(item) => void confirmHighRiskPendingItem(item)}
              onClose={() => {
                setErrorMessage("");
                setFeedback(null);
              }}
            />
          )}

          <div className="flex items-end gap-2.5 rounded-[14px] border border-[#1c1b18]/[0.16] bg-white py-2.5 pl-4 pr-3 shadow-[0_10px_30px_rgba(20,18,14,0.09)] dark:border-[#edeae3]/[0.18] dark:bg-[#1c1b18] dark:shadow-[0_12px_34px_rgba(0,0,0,0.48)]">
            <textarea
              ref={textareaRef}
              data-testid="morning-batch-input"
              aria-label="一口气按序号总批示"
              rows={readOnly ? 1 : lineCount}
              disabled={readOnly || submitting}
              value={rawText}
              placeholder={
                readOnly
                  ? "正在只读查看历史晨报，切回最新日期后即可批量批示"
                  : allResolved
                    ? "当前事项均已批示，如需修改请在对应条目点击「修改」"
                    : "看完也可一口气按序号交代（例：#1 按建议先推进；#2 先查账单再定）"
              }
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onChange={(e) => handleTextChange(e.target.value)}
              onKeyDown={handleKeyDown}
              className="min-w-0 flex-1 resize-none border-none bg-transparent text-[14px] leading-6 text-[#1c1b18] outline-none placeholder:text-[#8a867d] disabled:opacity-60 dark:text-[#edeae3] dark:placeholder:text-[#78746b]"
            />
            <button
              type="button"
              data-testid="morning-batch-fill-btn"
              disabled={readOnly || submitting || entries.length === 0 || allResolved}
              onClick={handleFillPrediction}
              title={allResolved ? "当前事项均已批示，无需重复填入" : "按序号填入未批示条目的预测话术"}
              className="inline-flex shrink-0 items-center gap-1 px-1.5 py-1.5 text-xs text-[#8a867d] transition-colors hover:text-[#1c1b18] disabled:opacity-40 dark:text-[#78746b] dark:hover:text-[#edeae3]"
            >
              <Sparkles className="size-3.5" aria-hidden />
              填入预测
            </button>
            <button
              type="button"
              data-testid="morning-batch-submit-btn"
              disabled={readOnly || submitting || !rawText.trim() || isSnapshotDrifted}
              onClick={() => void handleSubmit()}
              className="shrink-0 rounded-lg bg-[#2f5d50] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:bg-[#68b29b] dark:text-[#141412]"
            >
              {submitting ? "派发中…" : "发送批示"}
            </button>
          </div>
        </div>
        <div className="hidden min-[980px]:block" aria-hidden />
      </div>
    </div>
  );
}
