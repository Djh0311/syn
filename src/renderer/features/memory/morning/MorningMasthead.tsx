import { ChevronLeft, MessageSquare, RefreshCw } from "lucide-react";
import type { MorningMissingSource } from "../../../../shared/protocol";
import { formatMorningMissingSource } from "../../../../shared/morningMissingSource";

export interface MorningMastheadProps {
  greeting: string;
  shortDateTitle: string;
  weekdaySubtitle: string;
  date: string;
  latestDate: string;
  isHistoricalReadOnly: boolean;
  canReturnLatest: boolean;
  switchingDate: boolean;
  activeChangesCount: number;
  missingSourcesCount: number;
  missingSources?: readonly MorningMissingSource[];
  chatBusy: boolean;
  hasAskWithDoc: boolean;
  onPrevDay: () => void;
  onReturnLatest: () => void;
  onOpenMemoryDrawer: () => void;
  onJumpMissingSources: () => void;
  onRefresh: () => void;
  onAskGeneral: () => void;
}

export function MorningMasthead({
  greeting,
  shortDateTitle,
  weekdaySubtitle,
  date,
  latestDate,
  isHistoricalReadOnly,
  canReturnLatest,
  switchingDate,
  activeChangesCount,
  missingSourcesCount,
  missingSources = [],
  chatBusy,
  hasAskWithDoc,
  onPrevDay,
  onReturnLatest,
  onOpenMemoryDrawer,
  onJumpMissingSources,
  onRefresh,
  onAskGeneral,
}: MorningMastheadProps) {
  return (
    <header
      data-testid="morning-masthead"
      className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1c1b18]/[0.09] pb-4 dark:border-[#edeae3]/[0.09]"
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-2.5 overflow-hidden whitespace-nowrap">
        <h1 className="m-0 shrink-0 text-[22px] font-semibold tracking-tight text-[#1c1b18] dark:text-[#edeae3]">
          {greeting}，{shortDateTitle}
        </h1>
        <span className="min-w-0 truncate text-[13.5px] text-[#8a867d] dark:text-[#78746b]">
          {weekdaySubtitle} · <time className="font-mono text-xs">{date}</time>
        </span>
        <button
          type="button"
          data-testid="morning-prev-day-btn"
          disabled={switchingDate}
          onClick={onPrevDay}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-2 py-0.5 text-[13px] text-[#8a867d] transition-colors hover:bg-[#f3f1ec] hover:text-[#1c1b18] disabled:opacity-45 dark:text-[#78746b] dark:hover:bg-[#24231f] dark:hover:text-[#edeae3]"
        >
          <ChevronLeft className="size-3.5" aria-hidden />
          昨日
        </button>
        {isHistoricalReadOnly && (
          <span
            data-testid="morning-readonly-badge"
            className="shrink-0 rounded-full bg-[#f3f1ec] px-2 py-0.5 text-[11px] font-medium text-[#56534c] dark:bg-[#24231f] dark:text-[#aea99f]"
          >
            只读原稿
          </span>
        )}
        {canReturnLatest && (
          <button
            type="button"
            data-testid="morning-return-latest-date"
            onClick={onReturnLatest}
            className="shrink-0 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-0.5 text-xs text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
          >
            返回最新 ({latestDate})
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
        {activeChangesCount > 0 && (
          <button
            type="button"
            data-testid="morning-memory-changes-pill"
            onClick={onOpenMemoryDrawer}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#1c1b18]/[0.09] bg-white px-2.5 py-1 text-xs text-[#56534c] transition-colors hover:border-[#1c1b18]/[0.18] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.09] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:border-[#edeae3]/[0.2] dark:hover:text-[#edeae3]"
          >
            <span className="size-1.5 rounded-full bg-[#2f5d50] dark:bg-[#68b29b]" />
            <span>记忆变动 ({activeChangesCount})</span>
          </button>
        )}

        {missingSourcesCount > 0 && (
          <button
            type="button"
            data-testid="morning-missing-sources-pill"
            onClick={onJumpMissingSources}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#9a6515]/[0.1] px-2.5 py-1 text-xs text-[#9a6515] transition-opacity hover:opacity-85 dark:bg-[#e2b05a]/[0.14] dark:text-[#e2b05a]"
          >
            <span className="size-1.5 rounded-full bg-current" />
            <span>取材缺口 ({missingSourcesCount})</span>
          </button>
        )}

        <button
          type="button"
          data-testid="morning-refresh-btn"
          onClick={onRefresh}
          title="刷新晨报"
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-[#8a867d] transition-colors hover:bg-[#f3f1ec] hover:text-[#1c1b18] dark:text-[#78746b] dark:hover:bg-[#24231f] dark:hover:text-[#edeae3]"
        >
          <RefreshCw className="size-3.5" aria-hidden />
          刷新
        </button>

        {hasAskWithDoc && (
          <button
            type="button"
            data-testid="morning-ask-ai-btn"
            disabled={chatBusy}
            onClick={onAskGeneral}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-[#8a867d] transition-colors hover:bg-[#f3f1ec] hover:text-[#1c1b18] disabled:opacity-45 dark:text-[#78746b] dark:hover:bg-[#24231f] dark:hover:text-[#edeae3]"
          >
            <MessageSquare className="size-3.5" aria-hidden />
            问 AI
          </button>
        )}
      </div>
      {missingSources.length > 0 && (
        <div
          data-testid="morning-masthead-missing-sources"
          className="w-full space-y-1 break-words rounded-lg bg-[#9a6515]/[0.06] px-3 py-2 text-xs leading-5 text-[#9a6515] dark:bg-[#e2b05a]/[0.1] dark:text-[#e2b05a]"
        >
          {missingSources.map((source, index) => (
            <p key={`${source.sourceKind}:${source.nodeId ?? ""}:${source.projectId ?? ""}:${source.label}:${index}`}>
              {source.nodeId || source.sourceKind === "remote_node" || source.sourceKind === "project_assistant"
                ? formatMorningMissingSource(source)
                : `${source.label} · 局部缺项 · ${source.reason}（未查到不代表没干活）`}
            </p>
          ))}
        </div>
      )}
    </header>
  );
}
