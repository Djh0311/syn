export interface MorningLeadBandProps {
  leadText: string;
  openP1Count: number;
  totalP1Count: number;
  openP2Count: number;
  totalP2Count: number;
  p3Count: number;
  shelvedCount: number;
  resolvedStageCount: number;
  totalStageCount: number;
}

export function MorningLeadBand({
  leadText,
  openP1Count,
  totalP1Count,
  openP2Count,
  totalP2Count,
  p3Count,
  shelvedCount,
  resolvedStageCount,
  totalStageCount,
}: MorningLeadBandProps) {
  return (
    <section
      data-testid="morning-lead-band"
      className="grid grid-cols-1 items-start gap-5 border-b border-[#1c1b18]/[0.09] py-6 min-[980px]:grid-cols-[minmax(0,1.85fr)_minmax(240px,0.9fr)] min-[980px]:gap-7 dark:border-[#edeae3]/[0.09]"
    >
      <p className="m-0 break-words text-[16px] leading-[1.78] text-[#1c1b18] dark:text-[#edeae3]">{leadText}</p>
      <div
        data-testid="morning-lead-pulse"
        className="flex flex-wrap gap-x-5 gap-y-2 border-t border-[#1c1b18]/[0.09] pt-3 text-[13px] text-[#56534c] min-[980px]:flex-col min-[980px]:gap-2 min-[980px]:border-l min-[980px]:border-t-0 min-[980px]:pl-6 min-[980px]:pt-0 dark:border-[#edeae3]/[0.09] dark:text-[#aea99f]"
      >
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[#8a867d] dark:text-[#78746b]">昨晚交办</span>
          <span className="font-mono font-semibold text-[#1c1b18] dark:text-[#edeae3]">
            {openP1Count > 0 ? `${openP1Count} 项待看` : totalP1Count > 0 ? "已清空" : "0 项"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[#8a867d] dark:text-[#78746b]">24h 急事</span>
          <span className="font-mono font-semibold text-[#1c1b18] dark:text-[#edeae3]">
            {openP2Count > 0 ? `${openP2Count} 项待看` : totalP2Count > 0 ? "已清空" : "0 项"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[#8a867d] dark:text-[#78746b]">灵感雷达 · 沉底</span>
          <span className="font-mono font-semibold text-[#1c1b18] dark:text-[#edeae3]">
            {p3Count} · {shelvedCount}
          </span>
        </div>
        {totalStageCount > 0 && (
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[#8a867d] dark:text-[#78746b]">已批示收口</span>
            <span className="font-mono font-semibold text-[#256847] dark:text-[#6cc293]">
              {resolvedStageCount} / {totalStageCount}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
