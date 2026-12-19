import type { ReactNode } from "react";
import { cn } from "../../ui";

export interface ComposerLayoutProps {
  compact?: boolean;
  resizeHandle?: ReactNode;
  above?: ReactNode;
  editor: ReactNode;
  /** Input-inner bottom-left: 工作流 -> 回形针 -> 模型与思考档位 */
  workflowSlot?: ReactNode;
  attachSlot?: ReactNode;
  modelSlot?: ReactNode;
  /** Optional extra left-toolbar item placed after modelSlot (avoid breaking 工作流->回形针->模型 order). */
  extraLeftSlot?: ReactNode;
  overlay?: ReactNode;
  /** Input-inner bottom-right: 完全访问 -> 发送 (or 排队 / 插话 / 停止 in-place when running) */
  permissionSlot?: ReactNode;
  statusSlot?: ReactNode;
  actionSlot: ReactNode;
  /** When true, the conversation has started and the below-composer auxiliary strip is hard-gated off (0 DOM). */
  started?: boolean;
  /** Below-composer auxiliary row: 项目、工作副本、我是谁、会话选项 */
  auxiliary?: ReactNode;
  className?: string;
}

/**
 * Unified 5-surface composer shell (§1.4):
 * - Inner bottom-left: 工作流 -> 回形针 -> 模型与思考档位
 * - Inner bottom-right: 完全访问 -> 发送 (in-place 排队 / 插话 / 停止 when running, zero line-wrap/height jump)
 * - Below auxiliary strip: 项目、工作副本、我是谁、会话选项
 */
export function ComposerLayout({
  compact = false,
  resizeHandle,
  above,
  editor,
  workflowSlot,
  attachSlot,
  modelSlot,
  extraLeftSlot,
  overlay,
  permissionSlot,
  statusSlot,
  actionSlot,
  started = false,
  auxiliary,
  className,
}: ComposerLayoutProps) {
  return (
    <div data-testid="composer-layout" className={cn("w-full", className)}>
      <div
        data-chat-composer
        className={cn(
          "bg-card shadow-[0_2px_12px_rgba(0,0,0,0.05)] ring-1 ring-inset ring-black/10 transition-all focus-within:ring-ring/55 dark:ring-white/10 dark:shadow-none",
          compact ? "rounded-xl p-2" : "rounded-2xl p-3",
        )}
      >
        {resizeHandle}
        {above}
        {editor}
        <div
          data-testid="composer-toolbar"
          className={cn(
            "relative flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 text-xs text-muted-foreground",
            compact ? "mt-1 min-h-7 gap-y-1" : "mt-2 min-h-8 gap-y-1.5",
          )}
        >
          <div
            data-testid="composer-bottom-left"
            className={cn(
              "flex min-w-0 max-w-full flex-1 flex-nowrap items-center gap-0.5",
              compact && "min-w-[168px]",
            )}
          >
            {workflowSlot}
            {attachSlot}
            {modelSlot}
            {extraLeftSlot}
          </div>
          {overlay}
          <div
            data-testid="composer-bottom-right"
            className={cn(
              "ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1 whitespace-nowrap",
              compact ? "min-h-7" : "min-h-8",
            )}
          >
            {permissionSlot}
            {statusSlot}
            {actionSlot}
          </div>
        </div>
      </div>
      {!started && auxiliary && (
        <div
          data-testid="composer-auxiliary-bar"
          className={cn(
            "flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground",
            compact ? "mt-1.5 px-0.5" : "mt-2 px-1",
          )}
        >
          {auxiliary}
        </div>
      )}
    </div>
  );
}
