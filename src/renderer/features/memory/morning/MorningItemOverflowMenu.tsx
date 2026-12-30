import { FileText, MessageSquare } from "lucide-react";
import type { MorningDecisionReceipt, MorningSourceLocator } from "../../../../shared/protocol";
import { correctionSourceRef, OwnerCorrectionControl } from "../../../widgets/OwnerCorrectionControl";

export interface MorningItemOverflowMenuProps {
  reportNodeId: string;
  decisionId: string;
  projectCardPath: string | null;
  locator?: MorningSourceLocator;
  receipt?: MorningDecisionReceipt;
  evidenceCount: number;
  evidenceOpen: boolean;
  submitting: boolean;
  readOnly: boolean;
  onToggleEvidence: () => void;
  onDiscussInProject: () => void;
  onOpenProjectCard?: () => void;
  onAskEntry?: () => void;
}

export function MorningItemOverflowMenu({
  reportNodeId,
  decisionId,
  projectCardPath,
  locator,
  receipt,
  evidenceCount,
  evidenceOpen,
  submitting,
  readOnly,
  onToggleEvidence,
  onDiscussInProject,
  onOpenProjectCard,
  onAskEntry,
}: MorningItemOverflowMenuProps) {
  return (
    <div
      data-testid="morning-item-more-menu"
      className="mt-2.5 space-y-2.5 rounded-lg border border-[#1c1b18]/[0.1] bg-[#f3f1ec]/80 p-3 text-xs dark:border-[#edeae3]/[0.1] dark:bg-[#24231f]"
    >
      <div className="flex flex-wrap items-center gap-2">
        {evidenceCount > 0 && (
          <button
            type="button"
            onClick={onToggleEvidence}
            className="inline-flex items-center gap-1 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-1 text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
          >
            {evidenceOpen ? "收起背景证据" : `查看背景证据 (${evidenceCount})`}
          </button>
        )}
        <button
          type="button"
          onClick={onDiscussInProject}
          className="inline-flex items-center gap-1 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-1 text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
        >
          <MessageSquare className="size-3" aria-hidden />
          在项目另聊
        </button>
        {projectCardPath && onOpenProjectCard && (
          <button
            type="button"
            onClick={onOpenProjectCard}
            className="inline-flex items-center gap-1 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-1 text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
          >
            <FileText className="size-3" aria-hidden />
            打开项目卡
          </button>
        )}
        {onAskEntry && (
          <button
            type="button"
            onClick={onAskEntry}
            className="inline-flex items-center gap-1 rounded-md border border-[#1c1b18]/[0.14] bg-white px-2.5 py-1 text-[#56534c] hover:text-[#1c1b18] dark:border-[#edeae3]/[0.16] dark:bg-[#1c1b18] dark:text-[#aea99f] dark:hover:text-[#edeae3]"
          >
            就本条问 AI
          </button>
        )}
      </div>
      <OwnerCorrectionControl
        compact
        nodeId={reportNodeId}
        sourceRef={correctionSourceRef(decisionId, locator, receipt)}
        decisionId={decisionId}
        disabled={submitting || readOnly}
      />
    </div>
  );
}
