import type { BackgroundWaitSummary } from "../../store/threadActivityState";
import { Btn } from "../../ui";
import { ThreadStatusIndicator } from "./ThreadStatusIndicator";

export function BackgroundWaitBanner({
  backgroundWaiting,
  backgroundWait,
  approvalPending = false,
  canInterrupt = false,
  stopping = false,
  onStop,
}: {
  backgroundWaiting: boolean;
  backgroundWait?: BackgroundWaitSummary | null;
  approvalPending?: boolean;
  canInterrupt?: boolean;
  stopping?: boolean;
  onStop?: () => void;
}) {
  if (!backgroundWaiting || approvalPending) return null;
  const canStop = backgroundWait?.cancellable !== false && canInterrupt && Boolean(onStop);
  return (
    <div data-testid="thread-background-waiting" role="status" className="mb-2 flex items-center gap-2 rounded-xl bg-secondary/65 px-3 py-2 text-xs text-muted-foreground">
      <ThreadStatusIndicator status="background_waiting" />
      <span className="min-w-0 flex-1 break-words">
        正在等{backgroundWait?.primaryLabel?.trim() || "后台任务返回结果"}
        {backgroundWait && backgroundWait.count > 1 && `，等共 ${backgroundWait.count} 个后台任务`}
      </span>
      {canStop ? (
        <Btn size="xs" variant="outline" disabled={stopping} onClick={onStop} title="停止本轮，保留未执行的排队消息" className="shrink-0">停止本轮</Btn>
      ) : <span className="shrink-0 text-[11px]">等待结束</span>}
    </div>
  );
}
