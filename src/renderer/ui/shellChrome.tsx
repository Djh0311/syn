import { createContext, type ReactNode, useContext } from "react";
import { cn } from "./primitives";

export type RightPanelMode = "files" | "experts" | "bot" | "project" | "browser" | "subagent" | "sidechat";

export const RightPanelContext = createContext<{
  open: boolean;
  toggle: () => void;
  leftInset?: boolean;
  rightMode?: RightPanelMode;
  filesAvailable?: boolean;
  openRightMode?: (mode: RightPanelMode) => void;
  openSearch?: () => void;
  openHistoryUndo?: () => void;
  historyActive?: boolean;
  onNewChat?: () => void;
  openBots?: () => void;
  botsActive?: boolean;
  toggleBot?: () => void;
  botOpen?: boolean;
  botRunning?: boolean;
  expertCount?: number;
  expertRunning?: boolean;
  pendingExpertProposals?: number;
  sideChatOpen?: boolean;
  sideChatAvailable?: boolean;
  toggleSideChat?: () => void;
  subagentCount?: number;
  subagentRunning?: boolean;
  subagentError?: boolean;
  attentionCount?: number;
  attentionDetail?: string;
  jumpAttention?: () => void;
  terminalOpen?: boolean;
  toggleTerminal?: () => void;
  terminalAvailable?: boolean;
  runningCount?: number;
  kanbanCount?: number;
  /** Chat-only floating action card layout state. */
  floatingCardState?: "expanded" | "collapsed" | "hidden";
  /** True when the unified right dock column is occupying the right edge (and clearing the Windows 40px titlebar itself). */
  rightDockOpen?: boolean;
  /** Embedded slot element inside `chat-right-dock` directly below `FloatingActionCard` for DiscussionRoomView's member dock. */
  roomDockContainer?: HTMLDivElement | null;
  onRoomDockOpenChange?: (open: boolean) => void;
  closeRoomDockRef?: { current: (() => void) | null };
  closeRightPanel?: () => void;
  /** Top-left collapsed conversation quick-tray button rendered when the left thread list is collapsed. */
  collapsedTray?: ReactNode;
} | null>(null);

export function GlobalHeaderNavButtons() {
  const panel = useContext(RightPanelContext);
  if (!panel?.openSearch && !panel?.openHistoryUndo) return null;
  return (
    <>
      {panel.openSearch && (
        <button
          type="button"
          data-testid="global-search-btn"
          aria-label="全局搜索"
          title="全局搜索 (Ctrl+K)"
          onClick={panel.openSearch}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          搜索
        </button>
      )}
      {panel.openHistoryUndo && (
        <button
          type="button"
          data-testid="global-history-undo-btn"
          aria-label="历史与撤销"
          aria-current={panel.historyActive ? "page" : undefined}
          title="历史与撤销（审计记录与回收站）"
          onClick={panel.openHistoryUndo}
          className={cn(
            "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] transition-colors",
            panel.historyActive
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          历史与撤销
        </button>
      )}
    </>
  );
}

export const desktopPlatform = () => (globalThis.window?.synDesktop?.platform ?? "") as string;
/** Windows draws its min/max/close buttons over the top-right 138px of a frameless window. */
export const isWindowsDesktop = () => desktopPlatform() === "win32";
export const isMacDesktop = () => desktopPlatform() === "darwin";

/** True when this top bar is the right-most one on a Windows frameless window (the right panel is closed), so it must keep clear of the system buttons. */
export function useTitlebarInset() {
  const panel = useContext(RightPanelContext);
  return isWindowsDesktop() && !panel?.rightDockOpen && !panel?.open;
}

/** True on macOS when the thread list pane is collapsed so the main header clears the traffic lights beside the 48px icon rail. */
export function useLeftTitlebarInset() {
  const panel = useContext(RightPanelContext);
  return panel?.leftInset === true;
}

export function PageHeader({
  title,
  sub,
  right,
  left,
  className,
}: {
  title: string;
  sub?: ReactNode;
  right?: ReactNode;
  left?: ReactNode;
  className?: string;
}) {
  const panel = useContext(RightPanelContext);
  const inset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();
  return (
    <header
      className={cn(
        "app-drag flex h-10 shrink-0 items-center gap-2 bg-background px-5",
        leftInset && "pl-7",
        inset && "pr-[138px]",
        className,
      )}
    >
      {panel?.collapsedTray && <div className="app-no-drag flex shrink-0 items-center">{panel.collapsedTray}</div>}
      {left && <div className="app-no-drag flex items-center">{left}</div>}
      <div className="min-w-0 truncate text-[14px] font-semibold tracking-tight">{title}</div>
      {sub && <div className="min-w-0 truncate text-[11px] text-muted-foreground">{sub}</div>}
      <div className="app-no-drag ml-auto flex min-w-0 items-center gap-2">
        {right}
        <GlobalHeaderNavButtons />
      </div>
    </header>
  );
}

/** View switcher & action strip placed directly beneath the 40px top titlebar (clears Windows native min/max/close row). */
export function PageSubBar({ left, right, className }: { left?: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <div
      data-testid="page-sub-bar"
      className={cn(
        "shrink-0 flex flex-wrap items-center justify-between gap-2 bg-background px-5 pb-2 pt-0.5 text-xs",
        className,
      )}
    >
      {left && <div className="flex min-w-0 flex-wrap items-center gap-2">{left}</div>}
      {right && <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}

/** Alias kept for compatibility; visually identical to PageSubBar and positioned right below PageHeader. */
export const PageFooterBar = PageSubBar;
