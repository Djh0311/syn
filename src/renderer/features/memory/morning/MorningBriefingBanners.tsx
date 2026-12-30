import { AlertBanner } from "../../../ui/AlertBanner";
import type { MorningPendingFollowUpItem } from "./morningAdapter";

export interface MorningBriefingBannersProps {
  companionMissingFallback: boolean;
  activePendingFollowUps: readonly MorningPendingFollowUpItem[];
  errorMessage: string;
  onJumpToFollowUp: (item: MorningPendingFollowUpItem) => void;
  onDismissError: () => void;
}

export function MorningBriefingBanners({
  companionMissingFallback,
  activePendingFollowUps,
  errorMessage,
  onJumpToFollowUp,
  onDismissError,
}: MorningBriefingBannersProps) {
  if (!companionMissingFallback && activePendingFollowUps.length === 0 && !errorMessage) {
    return null;
  }

  return (
    <div className="mt-4 space-y-2">
      {companionMissingFallback && (
        <div
          data-testid="morning-companion-missing-notice"
          className="rounded-xl border border-[#9a6515]/30 bg-[#9a6515]/[0.08] px-3.5 py-2 text-xs text-[#9a6515] dark:border-[#e2b05a]/30 dark:bg-[#e2b05a]/[0.1] dark:text-[#e2b05a]"
        >
          伴生数据缺失，已展示《总览》现存待定项。
        </div>
      )}
      {activePendingFollowUps.length > 0 && (
        <div
          data-testid="morning-pending-followups-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#9a6515]/30 bg-[#9a6515]/[0.08] px-3.5 py-2 text-xs text-[#1c1b18] dark:border-[#e2b05a]/30 dark:bg-[#e2b05a]/[0.1] dark:text-[#edeae3]"
        >
          <span className="font-medium text-[#9a6515] dark:text-[#e2b05a]">
            有 {activePendingFollowUps.length} 项批示存在开工前追问待确认：
          </span>
          <div className="flex flex-wrap gap-1.5">
            {activePendingFollowUps.slice(0, 4).map((item) => (
              <button
                key={item.decisionId}
                type="button"
                onClick={() => onJumpToFollowUp(item)}
                className="max-w-[240px] truncate rounded-md border border-[#1c1b18]/[0.12] bg-white px-2 py-0.5 text-[11.5px] text-[#1c1b18] hover:bg-[#f3f1ec] dark:border-[#edeae3]/[0.14] dark:bg-[#1c1b18] dark:text-[#edeae3] dark:hover:bg-[#24231f]"
              >
                {item.projectName ? `${item.projectName} · ` : ""}
                {item.title || item.decisionId}
              </button>
            ))}
          </div>
        </div>
      )}
      {errorMessage && (
        <AlertBanner variant="warning" role="alert" onDismiss={onDismissError}>
          {errorMessage}
        </AlertBanner>
      )}
    </div>
  );
}
