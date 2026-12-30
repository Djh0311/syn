import { useState } from "react";
import { AlertCircle, RefreshCw, ShieldAlert, X } from "lucide-react";
import type { MorningInstructBatchItemOutcome } from "../../../../shared/protocol";

const MAX_COLLAPSED_ITEMS = 3;

export interface MorningBatchNoticePanelProps {
  isSnapshotDrifted: boolean;
  errorMessage: string;
  failedItems: readonly MorningInstructBatchItemOutcome[];
  unmatchedSegments: readonly string[];
  highRiskPending: readonly MorningInstructBatchItemOutcome[];
  confirmingId: string | null;
  readOnly: boolean;
  onSyncDriftedSnapshot: () => void;
  onConfirmHighRiskItem: (item: MorningInstructBatchItemOutcome) => void;
  onClose: () => void;
}

export function MorningBatchNoticePanel({
  isSnapshotDrifted,
  errorMessage,
  failedItems,
  unmatchedSegments,
  highRiskPending,
  confirmingId,
  readOnly,
  onSyncDriftedSnapshot,
  onConfirmHighRiskItem,
  onClose,
}: MorningBatchNoticePanelProps) {
  const [showAllFailed, setShowAllFailed] = useState(false);
  const [showAllHighRisk, setShowAllHighRisk] = useState(false);
  const [showAllUnmatched, setShowAllUnmatched] = useState(false);

  const visibleFailed = showAllFailed ? failedItems : failedItems.slice(0, MAX_COLLAPSED_ITEMS);
  const visibleHighRisk = showAllHighRisk ? highRiskPending : highRiskPending.slice(0, MAX_COLLAPSED_ITEMS);
  const visibleUnmatched = showAllUnmatched ? unmatchedSegments : unmatchedSegments.slice(0, MAX_COLLAPSED_ITEMS);

  return (
    <div className="rounded-xl border border-[#1c1b18]/[0.14] bg-white px-3.5 py-2.5 text-xs shadow-sm dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18]">
      <div className="flex items-start justify-between gap-2">
        <div
          data-testid="morning-batch-notice-scroll"
          className="min-w-0 flex-1 space-y-2 pr-1"
          style={{ maxHeight: "11rem", overflowY: "auto" }}
        >
          {isSnapshotDrifted && (
            <div
              data-testid="morning-batch-drift-warning"
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#9a6515]/[0.1] px-2.5 py-1.5 text-[#9a6515] dark:bg-[#e2b05a]/[0.14] dark:text-[#e2b05a]"
            >
              <span>晨报列表刚刷新，序号已变化，为防错派已锁定发送，请核对后再发。</span>
              <button
                type="button"
                data-testid="morning-batch-sync-snapshot-btn"
                onClick={onSyncDriftedSnapshot}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-current/30 bg-white/80 px-2 py-0.5 text-[11px] font-medium hover:opacity-85 dark:bg-[#1c1b18]"
              >
                <RefreshCw className="size-3" aria-hidden />
                同步最新序号
              </button>
            </div>
          )}

          {errorMessage && (
            <p role="alert" className="break-words text-[#b5432a] dark:text-[#e67a63]">
              {errorMessage}
            </p>
          )}

          {failedItems.length > 0 && (
            <div data-testid="morning-batch-failed" className="space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-[#b5432a] dark:text-[#e67a63]">
                <AlertCircle className="size-3.5 shrink-0" aria-hidden />
                <span>以下 {failedItems.length} 条批示执行失败（草稿已保留）：</span>
              </div>
              {visibleFailed.map((item, idx) => (
                <div
                  key={`${item.decisionId}:${idx}`}
                  className="rounded-lg bg-[#b5432a]/[0.07] px-2.5 py-1.5 text-[#1c1b18] dark:bg-[#e67a63]/[0.12] dark:text-[#edeae3]"
                >
                  <span className="font-mono text-[11px] text-[#8a867d] dark:text-[#78746b]">
                    {item.num ? `#${item.num} ` : ""}
                  </span>
                  {item.projectName ? <span className="font-medium">{item.projectName} · </span> : null}
                  <span className="break-words">「{item.ownerVerbatim}」</span>
                  <span className="ml-1 break-words text-[#b5432a] dark:text-[#e67a63]">
                    — {item.error || "执行失败，请重试"}
                  </span>
                </div>
              ))}
              {failedItems.length > MAX_COLLAPSED_ITEMS && (
                <button
                  type="button"
                  data-testid="morning-batch-failed-toggle"
                  onClick={() => setShowAllFailed((v) => !v)}
                  className="text-[11.5px] text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
                >
                  {showAllFailed ? "收起失败列表" : `展开全部 ${failedItems.length} 条`}
                </button>
              )}
            </div>
          )}

          {unmatchedSegments.length > 0 && (
            <div data-testid="morning-batch-unmatched" className="space-y-1 text-[#9a6515] dark:text-[#e2b05a]">
              <div className="font-semibold">
                以下 {unmatchedSegments.length} 段未匹配到编号（未自动猜派，草稿已保留）：
              </div>
              <div className="break-words">{visibleUnmatched.join("；")}</div>
              {unmatchedSegments.length > MAX_COLLAPSED_ITEMS && (
                <button
                  type="button"
                  onClick={() => setShowAllUnmatched((v) => !v)}
                  className="text-[11.5px] underline underline-offset-2"
                >
                  {showAllUnmatched ? "收起" : `展开全部 ${unmatchedSegments.length} 条`}
                </button>
              )}
            </div>
          )}

          {highRiskPending.length > 0 && (
            <div data-testid="morning-batch-high-risk" className="space-y-1.5 pt-0.5">
              <div className="flex items-center gap-1.5 font-semibold text-[#b5432a] dark:text-[#e67a63]">
                <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                <span>需逐条独立落槌确认的高风险条目（{highRiskPending.length}）：</span>
              </div>
              {visibleHighRisk.map((item) => (
                <div
                  key={item.decisionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f3f1ec] px-2.5 py-1.5 dark:bg-[#24231f]"
                >
                  <div className="min-w-0 flex-1 break-words text-[#1c1b18] dark:text-[#edeae3]">
                    {item.num ? `#${item.num} ` : ""}
                    {item.projectName ? `${item.projectName} · ` : ""}
                    「{item.ownerVerbatim}」
                    {item.highRiskReason && (
                      <span className="ml-1 text-[#8a867d] dark:text-[#78746b]">（{item.highRiskReason}）</span>
                    )}
                  </div>
                  <button
                    type="button"
                    data-testid="morning-batch-high-risk-confirm-btn"
                    disabled={Boolean(confirmingId) || readOnly}
                    onClick={() => onConfirmHighRiskItem(item)}
                    className="shrink-0 rounded-md bg-[#b5432a] px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90 disabled:opacity-50 dark:bg-[#e67a63] dark:text-[#141412]"
                  >
                    {confirmingId === item.decisionId ? "确认中…" : "独立确认执行"}
                  </button>
                </div>
              ))}
              {highRiskPending.length > MAX_COLLAPSED_ITEMS && (
                <button
                  type="button"
                  data-testid="morning-batch-high-risk-toggle"
                  onClick={() => setShowAllHighRisk((v) => !v)}
                  className="text-[11.5px] text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
                >
                  {showAllHighRisk ? "收起高危列表" : `展开全部 ${highRiskPending.length} 条`}
                </button>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label="关闭提示"
          onClick={onClose}
          className="text-[#8a867d] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:text-[#edeae3]"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
