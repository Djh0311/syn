import { useState, type ReactNode } from "react";
import type { SummarySection } from "./morningAdapter";

export interface MorningQuietDayViewProps {
  summarySections: readonly SummarySection[];
  hasReadingContent: boolean;
  readingStream: ReactNode;
}

export function MorningQuietDayView({
  summarySections,
  hasReadingContent,
  readingStream,
}: MorningQuietDayViewProps) {
  const [showRawFallback, setShowRawFallback] = useState(false);

  return (
    <div className="space-y-8 pt-8">
      <div
        data-testid="morning-quiet-day-card"
        className="mx-auto max-w-[680px] rounded-xl border border-[#1c1b18]/[0.09] bg-white px-7 py-9 text-center dark:border-[#edeae3]/[0.09] dark:bg-[#1c1b18]"
      >
        <h2 className="m-0 text-[19px] font-semibold text-[#1c1b18] dark:text-[#edeae3]">
          今早一切平稳，无需你亲自拍板
        </h2>
        <p className="mt-2.5 text-[14.5px] leading-relaxed text-[#56534c] dark:text-[#aea99f]">
          昨晚没有未收尾的夜间任务，过去 24 小时也没有新突发急事。各项目都在按既有授权稳步推进，下方仍为你保留灵感、动态与账本轻读。
        </p>
        {summarySections.length > 0 && (
          <button
            type="button"
            onClick={() => setShowRawFallback((v) => !v)}
            className="mt-4 text-xs text-[#2f5d50] hover:underline dark:text-[#68b29b]"
          >
            {showRawFallback ? "收起晨报原文摘要" : "查看晨报原文摘要"}
          </button>
        )}
        {showRawFallback && summarySections.length > 0 && (
          <div className="mt-4 space-y-3 border-t border-[#1c1b18]/[0.09] pt-4 text-left text-xs text-[#56534c] dark:border-[#edeae3]/[0.09] dark:text-[#aea99f]">
            {summarySections.map((sec) => (
              <div key={sec.heading} className="space-y-1">
                <div className="font-semibold text-[#1c1b18] dark:text-[#edeae3]">{sec.heading}</div>
                {sec.items.map((line, i) => (
                  <p key={i} className="m-0 break-words leading-relaxed">
                    · {line}
                  </p>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {hasReadingContent && <div className="mx-auto max-w-[820px]">{readingStream}</div>}
    </div>
  );
}
