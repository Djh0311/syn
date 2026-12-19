import { CheckCircle2, Clock3, MessageSquarePlus } from "lucide-react";
import type { UnifiedInboxItem } from "../../store/unifiedInbox";
import { Btn } from "../../ui";
import { startInboxDiscussion, type InboxSnoozeSpec } from "./inbox/inboxHelpers";

const SNOOZE_PRESETS: {
  key: string;
  testId: string;
  label: string;
  title: string;
  spec: InboxSnoozeSpec;
  success: string;
}[] = [
  { key: "snooze-1h", testId: "alert-snooze-1h-btn", label: "1 小时后", title: "暂闭 1 小时", spec: { durationMs: 60 * 60_000 }, success: "已暂闭 1 小时" },
  { key: "snooze-4h", testId: "alert-snooze-4h-btn", label: "4 小时后", title: "暂闭 4 小时", spec: { durationMs: 4 * 60 * 60_000 }, success: "已暂闭 4 小时" },
  { key: "snooze-1d", testId: "alert-snooze-1d-btn", label: "明天", title: "暂闭 1 天（明天再提醒）", spec: "1d", success: "已暂闭至明天" },
  { key: "snooze-7d", testId: "alert-snooze-7d-btn", label: "7 天", title: "暂闭 7 天", spec: "7d", success: "已暂闭 7 天" },
];

export interface InboxDetailQuickBarProps {
  item: UnifiedInboxItem;
  busy?: string;
  run: (
    key: string,
    task: () => Promise<unknown>,
    opts?: { success?: string; reload?: boolean },
  ) => Promise<void>;
  onAck: (item: UnifiedInboxItem) => Promise<void>;
  onSnooze: (item: UnifiedInboxItem, spec: InboxSnoozeSpec, label?: string) => Promise<void>;
  onOpenThread: (nodeId: string, threadId: string) => void;
  onDiscuss?: (item: UnifiedInboxItem) => void | Promise<void>;
}

/**
 * In-flow action bar rendered directly beneath the detail card for non-approval/non-gavel items.
 * Never fixed/floating over content.
 */
export function InboxDetailQuickBar({
  item,
  busy,
  run,
  onAck,
  onSnooze,
  onOpenThread,
  onDiscuss,
}: InboxDetailQuickBarProps) {
  return (
    <div
      data-testid="todo-ack-snooze-bar"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl hairline bg-card/85 px-3.5 py-2.5 shadow-2xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Btn
          size="xs"
          variant="outline"
          data-testid="alert-ack-btn"
          title="标记为知道了 (E)"
          disabled={!!busy}
          loading={busy === "ack"}
          className="border border-border/80 bg-background/70 hover:bg-accent"
          onClick={() => void run("ack", () => onAck(item), { reload: false })}
        >
          <CheckCircle2 size={12} />
          知道了
        </Btn>
        <Btn
          size="xs"
          variant="outline"
          data-testid="inbox-detail-discuss-btn"
          disabled={!!busy}
          loading={busy === "discuss"}
          className="border border-border/80 bg-background/70 hover:bg-accent"
          onClick={() => void run("discuss", () => startInboxDiscussion({ item, onOpenThread, onDiscuss }), { reload: false })}
        >
          <MessageSquarePlus size={12} />
          就此事发起对话
        </Btn>
      </div>

      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="暂闭提醒">
        <span className="mr-0.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <Clock3 size={11} />
          暂闭
        </span>
        {SNOOZE_PRESETS.map((preset) => (
          <Btn
            key={preset.key}
            size="xs"
            variant="ghost"
            data-testid={preset.testId}
            title={preset.title}
            disabled={!!busy}
            loading={busy === preset.key}
            className="h-6 rounded-md border border-transparent px-2 text-[11px] text-muted-foreground hover:border-border/80 hover:bg-secondary/80 hover:text-foreground"
            onClick={() =>
              void run(preset.key, () => onSnooze(item, preset.spec, preset.label), { reload: false })
            }
          >
            {preset.label}
          </Btn>
        ))}
      </div>
    </div>
  );
}
