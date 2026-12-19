import { formatCompactTokens } from "../../../../shared/format";
import type { UnifiedInboxItem } from "../../../store/unifiedInbox";
import { ErrorEnvelopeView } from "../../../widgets/ChatCore/ChatTranscript";
import { Btn, Card } from "../../../ui";
import { readPayload } from "./inboxHelpers";

export function ThreadErrorDetail({
  item,
  busy,
  openThread,
  onArchiveClear,
}: {
  item: UnifiedInboxItem;
  busy?: string;
  openThread: (nodeId: string, threadId: string) => void;
  onArchiveClear: (threadId: string) => void;
}) {
  const payload = readPayload(item);
  if (payload.kind !== "thread_error") return null;
  const { thread, envelope } = payload;
  const message = thread.errorMessage ?? thread.loadErrorMessage ?? "对话运行出错，需要打开恢复";
  return (
    <Card className="p-4">
      {thread.usageUsed != null && (
        <p className="mb-2 text-[11px] text-muted-foreground">上下文已用 {formatCompactTokens(thread.usageUsed)} tokens</p>
      )}
      <ErrorEnvelopeView
        message={message}
        envelope={envelope}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Btn size="xs" variant="solid" onClick={() => openThread(item.nodeId, thread.threadId)}>
              去对话恢复
            </Btn>
            <Btn
              size="xs"
              variant="outline"
              data-testid="inbox-archive-clear-btn"
              disabled={!!busy}
              loading={busy === "archive-clear"}
              onClick={() => onArchiveClear(thread.threadId)}
            >
              归档并清除
            </Btn>
          </div>
        }
      />
    </Card>
  );
}
