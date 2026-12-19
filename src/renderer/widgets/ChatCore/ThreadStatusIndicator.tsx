import type { ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import type { UnifiedThreadStatus } from "../../../shared/threadDisplayStatus";
import { cn } from "../../ui";

export interface ThreadStatusIndicatorProps {
  status: UnifiedThreadStatus;
  /** 可选自定义提示文案；默认按统一状态使用中文标签 */
  title?: string;
  /** 透传到状态灯根节点的样式类名 */
  className?: string;
  /** 当状态为 idle 时渲染的插槽（如相对时间文案）；未传时返回 null */
  idleSlot?: ReactNode;
}

export const THREAD_STATUS_DEFAULT_LABEL: Record<UnifiedThreadStatus, string> = {
  waiting_approval: "需要确认",
  running: "运行中",
  background_waiting: "等待后台任务",
  error: "执行失败",
  completed_unread: "已完成（未读）",
  idle: "空闲",
};

/**
 * 全站唯一统一会话状态灯组件（L3 widgets 正本）。
 * 供 SidebarSections、CollapsedThreadTray、CompactThreadStrip、
 * SubagentPanel、SubagentDrawerView、BackgroundWaitBanner 统一复用。
 */
export function ThreadStatusIndicator({
  status,
  title,
  className,
  idleSlot,
}: ThreadStatusIndicatorProps) {
  const label = title ?? THREAD_STATUS_DEFAULT_LABEL[status];

  switch (status) {
    case "waiting_approval":
      return (
        <span
          data-status-lamp="waiting_approval"
          data-thread-status="waiting_approval"
          role="img"
          aria-label={label}
          title={label}
          className={cn(
            "inline-flex size-[15px] shrink-0 animate-pulse items-center justify-center rounded-full bg-warn/15 text-[10px] font-bold leading-none text-warn ring-1 ring-warn/35 motion-reduce:animate-none",
            className,
          )}
        >
          ?
        </span>
      );

    case "running":
      return (
        <span
          data-status-lamp="running"
          data-thread-status="running"
          role="img"
          aria-label={label}
          title={label}
          className={cn("inline-flex size-[15px] shrink-0 items-center justify-center", className)}
        >
          <LoaderCircle
            size={14}
            aria-hidden
            className="animate-spin text-primary motion-reduce:animate-none"
          />
          <span className="sr-only">{label}</span>
        </span>
      );

    case "background_waiting":
      return (
        <svg
          className={cn("syn-lamp-pulse text-zinc-600 dark:text-zinc-400 shrink-0", className)}
          width="16"
          height="16"
          viewBox="0 0 16 16"
          role="img"
          aria-label={label}
          data-status-lamp="background_waiting"
          data-background-waiting="true"
        >
          <title>{label}</title>
          <circle
            cx="8"
            cy="8"
            r="7"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeOpacity="0.78"
            strokeWidth="1"
          />
          <circle cx="8" cy="8" r="3.25" fill="currentColor" />
        </svg>
      );

    case "error":
      return (
        <span
          data-status-lamp="error"
          data-thread-status="error"
          role="img"
          aria-label={label}
          title={label}
          className={cn(
            "inline-flex size-[15px] shrink-0 items-center justify-center rounded-full bg-destructive/15 text-[10px] font-bold leading-none text-destructive ring-1 ring-destructive/35",
            className,
          )}
        >
          !
        </span>
      );

    case "completed_unread":
      return (
        <span
          data-status-lamp="completed_unread"
          data-thread-status="completed"
          role="img"
          aria-label={label}
          title={label}
          className={cn(
            "inline-flex size-[15px] shrink-0 items-center justify-center rounded-full bg-ok text-card",
            className,
          )}
        >
          <svg width="9.5" height="9.5" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path
              d="M2.5 6.2L5 8.7L9.6 3.5"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      );

    case "idle":
    default:
      return idleSlot !== undefined ? <>{idleSlot}</> : null;
  }
}
