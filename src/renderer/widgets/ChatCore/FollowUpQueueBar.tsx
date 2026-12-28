import { useState } from "react";
import {
  attachmentDisplayName,
  foldUserAttachmentMarkers,
  type QueuedMessage,
  type QueueMutation,
} from "../../../shared/protocol";
import { Btn } from "../../ui";
import { AlertBanner } from "../../ui";

export function FollowUpQueueBar({
  queuedMessages,
  change,
  disabled = false,
  onStopAndClear,
}: {
  queuedMessages: QueuedMessage[];
  change: (mutation: QueueMutation) => Promise<unknown>;
  disabled?: boolean;
  onStopAndClear?: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState<string>(),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  if (!queuedMessages.length) return null;
  const run = async (mutation: QueueMutation) => {
    setBusy(true);
    setError("");
    try {
      await change(mutation);
      setEditing(undefined);
    } catch {
      setError("操作失败，请刷新后重试");
    } finally {
      setBusy(false);
    }
  };
  const move = (index: number, offset: number) => {
    const ids = queuedMessages.map((q) => q.requestId);
    [ids[index], ids[index + offset]] = [ids[index + offset], ids[index]];
    void run({ op: "reorder", requestIds: ids });
  };
  return (
    <section
      aria-label="追问队列"
      className="mb-2 flex max-h-[min(11rem,28dvh)] flex-col overflow-hidden rounded-lg border bg-card/70 p-2 text-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 pb-1 text-muted-foreground">
        <span>等待追问 · {queuedMessages.length}</span>
        {onStopAndClear && (
          <Btn
            size="xs"
            variant="outline"
            data-testid="queue-stop-and-clear-btn"
            disabled={busy || disabled}
            onClick={() =>
              void (async () => {
                setBusy(true);
                setError("");
                try {
                  await onStopAndClear();
                  setEditing(undefined);
                } catch {
                  setError("操作失败，请刷新后重试");
                } finally {
                  setBusy(false);
                }
              })()
            }
          >
            停止并清空
          </Btn>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        {queuedMessages.map((q, i) => {
          const hasAttachments = Boolean(q.attachments?.length);
          const displayQueuedText = foldUserAttachmentMarkers(q.text, q.attachments, { userTextAuthoritative: q.userTextAuthoritative, createdBy: q.createdBy });
          const attLabel = hasAttachments
            ? ` [${q.attachments!.map(attachmentDisplayName).join(", ")}]`
            : "";
          return (
            <div key={q.requestId} className="flex flex-wrap items-center gap-2 py-1">
              {editing === q.requestId ? (
                <>
                  <input
                    aria-label="追问内容"
                    className="field min-w-0 flex-1 py-0.5 text-xs"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                  <Btn
                    size="xs"
                    variant="solid"
                    disabled={busy || disabled || (!text.trim() && !hasAttachments)}
                    onClick={() => void run({ op: "edit", requestId: q.requestId, text })}
                  >
                    保存
                  </Btn>
                  <Btn size="xs" variant="ghost" onClick={() => setEditing(undefined)}>
                    取消
                  </Btn>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate" title={(displayQueuedText || "") + attLabel}>
                    {displayQueuedText || "（仅附件）"}
                    {attLabel}
                  </span>
                  <Btn
                    size="xs"
                    variant="outline"
                    disabled={busy || disabled}
                    onClick={() => {
                      setEditing(q.requestId);
                      setText(displayQueuedText);
                    }}
                  >
                    改字
                  </Btn>
                </>
              )}
              <Btn size="xs" variant="outline" disabled={busy || disabled || i === 0} onClick={() => move(i, -1)}>
                上移
              </Btn>
              <Btn
                size="xs"
                variant="outline"
                disabled={busy || disabled || i === queuedMessages.length - 1}
                onClick={() => move(i, 1)}
              >
                下移
              </Btn>
              <Btn size="xs" variant="outline" disabled={busy || disabled} onClick={() => void run({ op: "steer", requestId: q.requestId })}>
                立刻插话
              </Btn>
              <Btn size="xs" variant="ghost" disabled={busy || disabled} onClick={() => void run({ op: "remove", requestId: q.requestId })}>
                删除
              </Btn>
            </div>
          );
        })}
      </div>
      {error && (
        <AlertBanner variant="warning" compact className="mt-1 shrink-0">
          {error}
        </AlertBanner>
      )}
    </section>
  );
}
