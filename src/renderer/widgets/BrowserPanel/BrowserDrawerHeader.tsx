import { Bot, Hand, Maximize2, Minimize2, Square, X } from "lucide-react";
import type { BrowserControlMode } from "../../../shared/contracts/browser";
import { Btn, Tag, cn, isMacDesktop } from "../../ui";

export interface BrowserDrawerHeaderProps {
  controlMode: BrowserControlMode;
  connectedRelay: boolean;
  hasDesktopApi: boolean;
  isFullscreen: boolean;
  overlayFullscreen?: boolean;
  activeSpaceName?: string;
  runningSpaceCount?: number;
  hasAnyAiSpace?: boolean;
  onToggleControlMode: () => void;
  onStopAll?: () => void;
  onToggleFullscreen: () => void;
  onClose?: () => void;
}

export function BrowserDrawerHeader({
  controlMode,
  connectedRelay,
  hasDesktopApi,
  isFullscreen,
  overlayFullscreen = isFullscreen,
  activeSpaceName,
  runningSpaceCount = 0,
  hasAnyAiSpace,
  onToggleControlMode,
  onStopAll,
  onToggleFullscreen,
  onClose,
}: BrowserDrawerHeaderProps) {
  const isHuman = controlMode === "human";
  const relayLabel = connectedRelay ? "WS 中继在线" : hasDesktopApi ? "中继待连" : "预览模式";
  const spaceLabel = activeSpaceName || "当前工作区";
  const canStopAll = runningSpaceCount > 0 || (hasAnyAiSpace ?? !isHuman);

  return (
    <div
      data-testid="browser-drawer-header"
      className={cn(
        "flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1 border-b px-2 py-1 text-xs transition-colors",
        isHuman
          ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          : "border-border/70 bg-secondary/45 text-foreground",
        overlayFullscreen && isMacDesktop() && "pl-20",
      )}
    >
      <div className="flex min-w-0 items-center gap-1">
        <span className="truncate font-medium text-foreground">内置浏览器</span>

        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap",
            isHuman
              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
              : "bg-background/70 text-foreground ring-1 ring-border/60",
          )}
        >
          {isHuman ? <Hand size={11} className="shrink-0" aria-hidden /> : <Bot size={11} className="shrink-0 text-primary" aria-hidden />}
          <span data-testid="browser-control-status">{isHuman ? "人工接管中" : "AI 操控中"}</span>
        </span>

        {isFullscreen ? (
          <Tag className="text-[10px]" title={relayLabel}>
            <span data-testid="browser-relay-status">{relayLabel}</span>
          </Tag>
        ) : (
          <span
            data-testid="browser-relay-status"
            title={relayLabel}
            aria-label={relayLabel}
            className={cn(
              "inline-block size-1.5 shrink-0 rounded-full",
              connectedRelay ? "bg-emerald-500" : hasDesktopApi ? "bg-amber-500/80" : "bg-muted-foreground/50",
            )}
          />
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <Btn
          type="button"
          size="xs"
          variant={isHuman ? "solid" : "outline"}
          data-testid="browser-takeover-toggle"
          title={
            isHuman
              ? `仅将工作区「${spaceLabel}」交还给 AI 自动操作`
              : `仅接管工作区「${spaceLabel}」，其他工作区不受影响`
          }
          onClick={onToggleControlMode}
          className="h-6 px-1.5 text-[11px]"
        >
          {isHuman ? "交还给 AI" : "接管"}
        </Btn>

        {onStopAll && (
          <Btn
            type="button"
            size="xs"
            variant="ghost"
            disabled={!canStopAll}
            data-testid="browser-stop-all"
            title="一键急停全部工作区的 AI 任务并转人工接管"
            onClick={onStopAll}
            className={cn(
              "h-6 gap-1 px-1.5 text-[11px]",
              canStopAll ? "text-destructive hover:bg-destructive/10 hover:text-destructive" : "text-muted-foreground",
            )}
          >
            <Square size={10} className="fill-current" aria-hidden />
            <span>全部停止</span>
          </Btn>
        )}

        <Btn
          type="button"
          size="xs"
          variant="ghost"
          pressed={isFullscreen}
          data-testid="browser-fullscreen-toggle"
          aria-label={isFullscreen ? "退出全屏还原右侧栏" : "全屏展开浏览器"}
          title={isFullscreen ? "退出全屏还原右侧栏 (Esc)" : "全屏展开浏览器"}
          onClick={onToggleFullscreen}
          className="size-6 justify-center px-0"
        >
          {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </Btn>

        {onClose && (
          <Btn
            type="button"
            size="xs"
            variant="ghost"
            aria-label="收起右侧栏"
            title="收起展开面板"
            onClick={onClose}
            className="size-6 justify-center px-0"
          >
            <X size={13} />
          </Btn>
        )}
      </div>
    </div>
  );
}
