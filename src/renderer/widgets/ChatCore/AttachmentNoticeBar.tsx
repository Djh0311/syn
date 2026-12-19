import { X } from "lucide-react";

export function AttachmentNoticeBar({
  notice,
  onDismiss,
  testAttr = true,
}: {
  notice: string;
  onDismiss?: () => void;
  testAttr?: boolean;
}) {
  if (!notice) return null;
  return (
    <div
      role="status"
      {...(testAttr ? { "data-attachment-notice": "" } : {})}
      className="mb-1 flex items-start justify-between gap-2 rounded-lg bg-warn/10 px-2.5 py-1.5 text-xs text-warn"
    >
      <span className="min-w-0 flex-1 break-words leading-snug">{notice}</span>
      {onDismiss && (
        <button
          type="button"
          aria-label="关闭附件提示"
          title="关闭提示"
          onClick={onDismiss}
          className="mt-0.5 grid size-4 shrink-0 place-items-center rounded text-warn/80 transition-colors hover:bg-warn/15 hover:text-warn"
        >
          <X size={12} />
        </button>
      )}
    </div>
  );
}
