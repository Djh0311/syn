import { useEffect, useMemo } from "react";
import { Minimize2 } from "lucide-react";
import { isThreadUnread, resolveThreadUnifiedStatus, type UnifiedThreadStatus } from "../../store/threadActivityState";
import type { UiMeta } from "../../store/uiMetaClient";
import { ThreadStatusIndicator } from "../ChatCore/ThreadStatusIndicator";
import type { PreparedSidebarRow } from "./SidebarSections";

const STATUS_PRIORITY: Record<UnifiedThreadStatus, number> = {
  waiting_approval: 0,
  running: 1,
  background_waiting: 2,
  error: 3,
  completed_unread: 4,
  idle: 5,
};

export function CompactThreadStrip({
  rows,
  uiMeta,
  unreadKeys,
  onSelectThread,
  onExitBrowserExpanded,
}: {
  rows: readonly PreparedSidebarRow[];
  uiMeta: Record<string, UiMeta>;
  unreadKeys?: ReadonlySet<string>;
  onSelectThread: (nodeId: string, threadId: string) => void;
  onExitBrowserExpanded?: () => void;
}) {
  const ordered = useMemo(() => rows.map((row) => {
    const unread = isThreadUnread(row.nodeId, row.t.threadId, uiMeta, unreadKeys, row.threadKey);
    const status = resolveThreadUnifiedStatus({
      thread: row.t, online: row.nodeOnline, hasPendingApproval: row.hasPendingApproval,
      childRunning: row.childRunning, outcome: row.outcome,
      isUnread: unreadKeys?.has(row.threadKey) === true || (row.outcome === "ok" && unread),
    });
    const priority = status === "idle" && (row.t.pinned || row.t.favorited) ? 4 : STATUS_PRIORITY[status];
    return { row, status, priority };
  }).sort((a, b) => a.priority - b.priority
    || (Date.parse(b.row.t.lastActivityAt) || 0) - (Date.parse(a.row.t.lastActivityAt) || 0)
    || a.row.threadKey.localeCompare(b.row.threadKey)), [rows, uiMeta, unreadKeys]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if ([...document.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="menu"], [role="listbox"]')]
        .some(el => !el.closest('[hidden], [inert]') && (el as HTMLElement).style.display !== "none")) return;
      e.preventDefault();
      onExitBrowserExpanded?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onExitBrowserExpanded]);

  return (
    <div data-testid="compact-thread-strip" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="app-drag flex h-10 shrink-0 items-center justify-between gap-1 px-2">
        <span className="truncate text-[11px] font-medium text-muted-foreground">重要对话</span>
        <button type="button" aria-label="退出放大" title="退出放大（Esc）" onClick={onExitBrowserExpanded}
          className="app-no-drag grid size-6 shrink-0 place-items-center rounded-md hover:bg-accent">
          <Minimize2 size={13} aria-hidden />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-2">
        {ordered.map(({ row, status }) => (
          <button key={row.threadKey} type="button" data-compact-thread-id={row.t.threadId}
            title={row.t.title} onClick={() => { onSelectThread(row.nodeId, row.t.threadId); onExitBrowserExpanded?.(); }}
            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-2 text-left hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring">
            <span className="min-w-0 flex-1 truncate text-[11px]">{row.t.title}</span>
            <ThreadStatusIndicator status={status} />
          </button>
        ))}
        {!ordered.length && <p className="px-1.5 py-2 text-[11px] text-muted-foreground">暂无对话</p>}
      </div>
    </div>
  );
}
