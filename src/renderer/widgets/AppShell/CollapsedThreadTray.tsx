import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Inbox } from "lucide-react";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { sidebarModelDefaults } from "./sidebarModelDefaults";
import type { ThreadRecord } from "../../../shared/protocol";
import { useUiMeta } from "../../store/uiMetaClient";
import { isThreadUnread, sidebarActivity, type SidebarActivity } from "../../store/threadActivityState";
import { useWorkbench, type NodeView } from "../../store/workbenchStore";
import { ThreadBrandIcon } from "../BrandIcons";
import { ThreadStatusIndicator, THREAD_STATUS_DEFAULT_LABEL } from "../ChatCore/ThreadStatusIndicator";
import { groupFoldedDescendantsByRoot, isFoldedSubagent } from "./SubagentPanel";
import { cn, useDismiss } from "../../ui";

export type TrayThreadStatus = Exclude<SidebarActivity, undefined>;

export interface TrayThreadEntry {
  node: NodeView;
  thread: ThreadRecord;
  status: TrayThreadStatus;
  projectName: string;
  defaultModelByEntry?: Record<string, string>;
}

const STATUS_PRIORITY: Record<TrayThreadStatus, number> = {
  waiting_approval: 0,
  running: 1,
  background: 2,
  error: 3,
  completed: 4,
};
const INDICATOR_STATUS = {
  waiting_approval: "waiting_approval", running: "running", background: "background_waiting",
  error: "error", completed: "completed_unread",
} as const;

export function collectCollapsedTrayThreads(
  nodes: readonly NodeView[],
  uiMeta: ReturnType<typeof useUiMeta>,
  unreadKeys?: ReadonlySet<string>,
): TrayThreadEntry[] {
  const entries: TrayThreadEntry[] = [];
  for (const node of nodes) {
    if (node.status !== "online" || !node.snapshot) continue;
    const snap = node.snapshot;
    const defaultModelByEntry = sidebarModelDefaults(snap.entries);
    const projectMap = new Map(snap.projects.map((p) => [p.projectId, p]));
    const pendingSet = new Set((snap.pendingApprovals ?? []).map((a) => a.threadId));
    const { visibleParentIds: activeParentIds, descendantsByRoot } = groupFoldedDescendantsByRoot(snap.threads, snap.projects);
    for (const thread of snap.threads) {
      if (thread.archived) continue;
      if (isFoldedSubagent(thread, activeParentIds)) continue;
      const proj = projectMap.get(thread.projectId);
      if (proj?.isSystem || proj?.archived || thread.botId || thread.originKind === "bot" || thread.originKind === "room") continue;
      const threadKey = JSON.stringify([node.config.nodeId, thread.threadId]);
      const isUnread = isThreadUnread(node.config.nodeId, thread.threadId, uiMeta, unreadKeys, threadKey);
      const outcome = snap.threadRuntimeByThread?.[thread.threadId]?.lastOutcome;

      const children = descendantsByRoot.get(thread.threadId) ?? [];
      const status = sidebarActivity(thread, true,
        pendingSet.has(thread.threadId) || children.some(child => Boolean(child.waitingQuestion) || child.status === "waiting_approval" || pendingSet.has(child.threadId)),
        children.some(child => child.status === "running"), outcome, isUnread);
      if (!status) continue;
      entries.push({
        node,
        thread,
        status,
        projectName: proj?.name ?? "工作区",
        defaultModelByEntry,
      });
    }
  }
  entries.sort((a, b) => {
    const pDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (pDiff !== 0) return pDiff;
    return Date.parse(b.thread.lastActivityAt) - Date.parse(a.thread.lastActivityAt);
  });
  return entries;
}

/**
 * Top-left quick conversation tray shown when the left conversation list is collapsed.
 * Expands downward into an icon-width vertical strip showing only vendor icons + status dots
 * for completed, waiting-approval, failed, and running conversations.
 */
export function CollapsedThreadTray({
  openThread,
  unreadKeys,
  defaultModelByEntry,
}: {
  openThread: (nodeId: string, threadId: string) => void;
  unreadKeys?: ReadonlySet<string>;
  defaultModelByEntry?: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [trayStyle, setTrayStyle] = useState<CSSProperties>({ left: 8, top: 46, maxHeight: "65vh" });
  useDismiss(open, () => setOpen(false), [rootRef]);

  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const btn = toggleRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
      const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
      const top = Math.max(40, Math.min(r.bottom + 6, vh - 96));
      const left = Math.max(8, Math.min(r.left, vw - 52));
      const maxHeight = Math.max(80, Math.min(vh * 0.65, vh - top - 12));
      setTrayStyle({ left, top, maxHeight });
    }
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  const nodes = Object.values(useWorkbench((s) => s.nodes));
  const selected = useWorkbench((s) => s.selected);
  const uiMeta = useUiMeta(nodes.filter((n) => n.status === "online").map((n) => n.config.nodeId));
  const items = collectCollapsedTrayThreads(nodes, uiMeta, unreadKeys);

  const hasUrgent = items.some((i) => i.status === "waiting_approval" || i.status === "error");
  const hasRunning = items.some((i) => i.status === "running" || i.status === "background");

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        ref={toggleRef}
        type="button"
        data-testid="collapsed-thread-tray-toggle"
        aria-label="对话收纳"
        aria-expanded={open}
        title={
          items.length > 0
            ? `对话收纳 · ${items.length} 个进行中/待处理/已完成对话`
            : "对话收纳（暂无进行中、待确认、失败或已完成对话）"
        }
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "relative grid size-7 place-items-center rounded-lg transition-colors",
          open
            ? "bg-accent text-foreground shadow-xs"
            : "text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        <Inbox size={15} aria-hidden />
        {items.length > 0 && (
          <span
            aria-hidden
            className={cn(
              "num absolute -right-0.5 -top-0.5 grid min-w-3.5 place-items-center rounded-full px-0.5 text-[8.5px] font-medium leading-3.5 text-white",
              hasUrgent ? "bg-destructive" : hasRunning ? "bg-primary" : "bg-primary",
            )}
          >
            {items.length > 9 ? "9+" : items.length}
          </span>
        )}
      </button>

      {open && (
        <div
          data-testid="collapsed-thread-tray-list"
          role="menu"
          aria-label="活跃与状态对话列表"
          style={trayStyle}
          className="fixed z-50 flex w-11 flex-col items-center gap-1 overflow-y-auto rounded-2xl bg-card p-1 shadow-xl ring-1 ring-border/70 [scrollbar-width:none]"
        >
          {items.length === 0 ? (
            <span
              title="暂无进行中、待确认、失败或已完成对话"
              className="grid size-9 place-items-center text-[11px] text-muted-foreground/70"
            >
              —
            </span>
          ) : (
            items.map(({ node, thread, status, projectName, defaultModelByEntry: nodeDefaults }) => {
              const indicatorStatus = INDICATOR_STATUS[status];
              const label = THREAD_STATUS_DEFAULT_LABEL[indicatorStatus];
              const isSelected =
                selected?.nodeId === node.config.nodeId && selected.threadId === thread.threadId;
              const effectiveModelId =
                thread.modelId?.trim() ||
                defaultModelByEntry?.[thread.entryId] ||
                defaultModelByEntry?.[normalizeBrandId(thread.entryId)] ||
                nodeDefaults?.[thread.entryId] ||
                nodeDefaults?.[normalizeBrandId(thread.entryId)];
              return (
                <button
                  key={`${node.config.nodeId}:${thread.threadId}`}
                  type="button"
                  role="menuitem"
                  data-testid="collapsed-tray-item"
                  data-tray-status={status}
                  aria-label={`${label} · ${thread.title}`}
                  title={`[${label}] ${thread.title} · ${projectName}`}
                  onClick={() => {
                    openThread(node.config.nodeId, thread.threadId);
                    setOpen(false);
                  }}
                  className={cn(
                    "relative grid size-9 shrink-0 place-items-center rounded-xl transition-colors",
                    isSelected
                      ? "bg-accent text-foreground ring-1 ring-primary/40"
                      : "hover:bg-secondary",
                  )}
                >
                  <ThreadBrandIcon
                    entryId={thread.entryId}
                    modelId={effectiveModelId}
                    className="size-4"
                  />
                  <ThreadStatusIndicator status={indicatorStatus} className="absolute -bottom-0.5 -right-0.5 ring-2 ring-card" />
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
