import { memo, useCallback, useLayoutEffect, useMemo, useState, type PointerEventHandler, type RefObject } from "react";
import { Archive, ChevronDown, ChevronRight, Pin, Plus, Settings, Star } from "lucide-react";
import { isBotOwnedThread } from "../../../shared/contracts/botLifecycle";
import type { BotRecord, ConversationThreadRecord, ProjectRecord, ThreadRecord, ThreadRuntimeInfo } from "../../../shared/protocol";
import type { UiMeta } from "../../store/uiMetaClient";
import { useWorkbench } from "../../store/workbenchStore";
import { ThreadBrandIcon } from "../BrandIcons";
import { TruncatedText } from "../../ui";
import { writeThreadDrag } from "./threadDrag";
import { ThreadStatusIndicator } from "../ChatCore/ThreadStatusIndicator";
import { isThreadUnread, resolveThreadUnifiedStatus } from "../../store/threadActivityState";
import { AppleSortable, cn, Dot, formatTime } from "../../ui";
import { sliceRecentSidebarRows } from "./sidebarThreadOrder";
import { formatProjectDeviceShortLabel } from "./projectDeviceLabel";
import { SidebarProjectBotRow, type SidebarProjectItem } from "./SidebarProjectBotRow";

export type SidebarThreadRecord = ThreadRecord &
  Pick<ConversationThreadRecord, "pinned" | "pinnedAt" | "favorited" | "favoritedAt">;

export interface ChatActiveStore {
  get: () => boolean;
  set: (next: boolean) => void;
  subscribe: (listener: () => void) => () => void;
}

export interface PreparedSidebarRow {
  nodeId: string;
  nodeOnline: boolean;
  t: SidebarThreadRecord;
  defaultModelByEntry?: Record<string, string>;
  threadKey: string;
  childRunning?: boolean;
  outcome?: ThreadRuntimeInfo["lastOutcome"];
  hasPendingApproval: boolean;
}

export interface PreparedProjectGroup {
  key: string;
  nodeId: string;
  nodeLabel: string;
  nodeOsKind?: string;
  nodeOnline: boolean;
  project: ProjectRecord;
  color: string;
  rows: PreparedSidebarRow[];
  projectBots?: readonly BotRecord[];
  items?: SidebarProjectItem<PreparedSidebarRow>[];
}

const MINUTE_MS = 60_000;
const CLOCK_DRIFT_TOLERANCE_MS = 10 * MINUTE_MS;

export function formatSidebarRelativeTime(value: string | number | Date | null | undefined, now = Date.now()): string {
  if (value == null || value === "") return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(now)) return "—";
  const elapsedRaw = now - date.getTime();
  if (elapsedRaw < -CLOCK_DRIFT_TOLERANCE_MS) return "—";
  const elapsed = Math.max(0, elapsedRaw);
  if (elapsed < MINUTE_MS) return "刚刚";
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.max(1, Math.floor(days / 30))}月`;
  return `${Math.max(1, Math.floor(days / 365))}年`;
}

export const RECENT_DEFAULT_COUNT = 3;
export const WORKSPACE_PROJECT_DRAG_MIME = "application/x-syn-workspace-project";

export function orderWorkspaceProjects<T extends { key: string }>(
  groups: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (!savedOrder.length || groups.length <= 1) return [...groups];
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const key of savedOrder) {
    if (seen.has(key)) continue;
    const group = byKey.get(key);
    if (!group) continue;
    seen.add(key);
    ordered.push(group);
  }
  for (const group of groups) {
    if (!seen.has(group.key)) ordered.push(group);
  }
  return ordered;
}

export function reorderWorkspaceProjects(
  currentKeys: readonly string[],
  fromKey: string,
  toKey: string,
  position: "before" | "after",
): string[] {
  if (!fromKey || !toKey || fromKey === toKey) return [...currentKeys];
  if (!currentKeys.includes(fromKey) || !currentKeys.includes(toKey)) return [...currentKeys];
  const next = currentKeys.filter((k) => k !== fromKey);
  const targetIdx = next.indexOf(toKey);
  if (targetIdx < 0) return [...currentKeys];
  const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
  next.splice(insertIdx, 0, fromKey);
  return next;
}

interface SidebarThreadRowProps {
  section?: "recent" | "workspace";
  nodeId: string;
  nodeOnline: boolean;
  t: SidebarThreadRecord;
  defaultModelByEntry?: Record<string, string>;
  chatActiveStore: ChatActiveStore;
  isUnread: boolean;
  hasCompletionUnread?: boolean;
  isRenaming: boolean;
  renameValue: string;
  hasPendingApproval: boolean;
  childRunning?: boolean;
  outcome?: ThreadRuntimeInfo["lastOutcome"];
  minuteNow: number;
  renameInputRef: RefObject<HTMLInputElement | null>;
  submittingRenameRef: RefObject<boolean>;
  onOpen: (nodeId: string, threadId: string) => void;
  onOpenProjectBot?: (nodeId: string, botId: string) => void;
  onTogglePin?: (nodeId: string, thread: SidebarThreadRecord) => void;
  onToggleFavorite?: (nodeId: string, thread: SidebarThreadRecord) => void;
  onArchive: (nodeId: string, thread: SidebarThreadRecord) => void;
  onBeginRename: (nodeId: string, thread: SidebarThreadRecord) => void;
  onContextMenu?: (nodeId: string, thread: SidebarThreadRecord, x: number, y: number) => void;
  onRenameChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
}

export const SidebarThreadRow = memo(function SidebarThreadRow({
  section = "workspace",
  nodeId,
  nodeOnline,
  t,
  defaultModelByEntry,
  chatActiveStore,
  isUnread,
  hasCompletionUnread,
  isRenaming,
  renameValue,
  hasPendingApproval,
  childRunning,
  outcome,
  minuteNow,
  renameInputRef,
  submittingRenameRef,
  onOpen,
  onTogglePin,
  onToggleFavorite,
  onArchive,
  onBeginRename,
  onContextMenu,
  onRenameChange,
  onCommitRename,
  onCancelRename,
}: SidebarThreadRowProps) {
  const isOptimisticArchived = useWorkbench((s) => Boolean(s.optimisticArchivedIds[`${nodeId}:${t.threadId}`]));
  const isSelectedThread = useWorkbench(
    (s) =>
      s.selected?.nodeId === nodeId &&
      s.selected?.threadId === t.threadId &&
      !s.draftChat &&
      !s.draftBotChat,
  );
  const [chatViewActive, setChatViewActive] = useState(() => chatActiveStore.get());
  useLayoutEffect(() => {
    if (!isSelectedThread) return;
    setChatViewActive(chatActiveStore.get());
    return chatActiveStore.subscribe(() => setChatViewActive(chatActiveStore.get()));
  }, [isSelectedThread, chatActiveStore]);
  const isCurrent = isSelectedThread && chatViewActive;
  const completionUnread = hasCompletionUnread ?? (outcome === "ok" ? isUnread : false);
  const status = resolveThreadUnifiedStatus({ thread: t, online: nodeOnline, hasPendingApproval, childRunning, outcome, isUnread: completionUnread });
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const showActionIcons = hovered || focused;
  const canArchiveThread = !isBotOwnedThread(t);
  const hasHoverActions = Boolean(onToggleFavorite || onTogglePin || canArchiveThread);
  const statusVisibilityClass = cn("transition-opacity", hasHoverActions && "group-hover/row:opacity-0 group-focus-within/row:opacity-0");
  const relTime = useMemo(
    () => formatSidebarRelativeTime(t.lastActivityAt, minuteNow),
    [t.lastActivityAt, minuteNow],
  );
  if (isOptimisticArchived) return null;

  const rowAttrProps =
    section === "recent"
      ? { "data-recent-thread-id": t.threadId, "data-testid": "recent-thread-row" }
      : { "data-thread-id": t.threadId };

  return (
    <div
      className="group/row relative flex items-center"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
      onContextMenu={(e) => {
        if (!onContextMenu) return;
        e.preventDefault();
        onContextMenu(nodeId, t, e.clientX, e.clientY);
      }}
    >
      {isRenaming ? (
        <div
          {...rowAttrProps}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg bg-accent px-2.5 py-1.5 text-left ring-1 ring-border/70"
        >
          <ThreadBrandIcon
            entryId={t.entryId}
            modelId={t.modelId}
            defaultModelByEntry={defaultModelByEntry}
            className="size-3.5 shrink-0"
          />
          <input
            ref={renameInputRef}
            type="text"
            aria-label="重命名对话"
            value={renameValue}
            onChange={(e) => onRenameChange(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                onCommitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onCancelRename();
              }
            }}
            onBlur={() => {
              if (!submittingRenameRef.current) onCancelRename();
            }}
            className="min-w-0 flex-1 rounded bg-background px-1.5 py-0.5 text-[13px] leading-snug text-foreground outline-none ring-1 ring-ring"
          />
        </div>
      ) : (
        <button
          type="button"
          // writeThreadDrag 非排序：拖对话引用到输入框（原生 DnD 写 dataTransfer，供 composer 接收）
          draggable
          onDragStart={(e) => writeThreadDrag(e.dataTransfer, nodeId, t)}
          {...rowAttrProps}
          onClick={() => onOpen(nodeId, t.threadId)}
          onKeyDown={(e) => {
            if (e.key === "F2" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && nodeOnline) {
              e.preventDefault();
              e.stopPropagation();
              onBeginRename(nodeId, t);
            }
          }}
          aria-current={isCurrent ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
        >
          <ThreadBrandIcon
            entryId={t.entryId}
            modelId={t.modelId}
            defaultModelByEntry={defaultModelByEntry}
            className="size-3.5 shrink-0"
          />
          <span
            title={t.title}
            data-unread={isUnread || undefined}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (nodeOnline) onBeginRename(nodeId, t);
            }}
            className={cn(
              "min-w-0 flex-1 truncate text-[12.5px] leading-snug tracking-[0.005em]",
              isUnread
                ? "font-semibold text-foreground"
                : isCurrent
                  ? "font-medium text-foreground"
                  : "font-normal text-foreground/85",
            )}
          >
            {t.title}
          </span>
          {(t.favorited || t.pinned) && (
            <span className={cn("inline-flex shrink-0 items-center gap-1", statusVisibilityClass)}>
              {t.favorited && (
                <span
                  title="已收藏"
                  aria-label="已收藏"
                  data-testid="thread-favorite-badge"
                  className="inline-flex items-center text-warn"
                >
                  <Star size={11} aria-hidden className="fill-current" />
                </span>
              )}
              {t.pinned && (
                <span
                  title="已置顶"
                  aria-label="已置顶"
                  data-testid="thread-pin-badge"
                  className="inline-flex items-center text-primary"
                >
                  <Pin size={11} aria-hidden className="fill-current" />
                </span>
              )}
            </span>
          )}
          <ThreadStatusIndicator
            status={status}
            className={statusVisibilityClass}
            idleSlot={<span title={formatTime(t.lastActivityAt)} className={cn("num shrink-0 text-right text-[11px] text-muted-foreground/70", statusVisibilityClass)}>{relTime}</span>}
          />
        </button>
      )}
      {!isRenaming && hasHoverActions && (
        <>
          {onToggleFavorite && (
            <button
              type="button"
              data-testid="thread-row-favorite-btn"
              title={t.favorited ? "取消收藏" : "收藏"}
              aria-label={(t.favorited ? "取消收藏对话 " : "收藏对话 ") + t.title}
              aria-pressed={Boolean(t.favorited)}
              disabled={!nodeOnline}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFavorite(nodeId, t);
              }}
              className={cn(
                "absolute top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-md opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 hover:bg-accent disabled:pointer-events-none disabled:opacity-40",
                canArchiveThread && onTogglePin ? "right-[46px]" : canArchiveThread || onTogglePin ? "right-[26px]" : "right-1.5",
                isCurrent ? "bg-card/95" : "bg-sidebar/95",
                t.favorited ? "text-warn" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {(showActionIcons || t.favorited) && <Star size={11.5} aria-hidden className={t.favorited ? "fill-current" : undefined} />}
            </button>
          )}
          {onTogglePin && (
            <button
              type="button"
              data-testid="thread-row-pin-btn"
              title={t.pinned ? "取消置顶" : "置顶"}
              aria-label={(t.pinned ? "取消置顶对话 " : "置顶对话 ") + t.title}
              aria-pressed={Boolean(t.pinned)}
              disabled={!nodeOnline}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(nodeId, t);
              }}
              className={cn(
                "absolute top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-md opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 hover:bg-accent disabled:pointer-events-none disabled:opacity-40",
                canArchiveThread ? "right-[26px]" : "right-1.5",
                isCurrent ? "bg-card/95" : "bg-sidebar/95",
                t.pinned ? "text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {(showActionIcons || t.pinned) && <Pin size={11.5} aria-hidden className={t.pinned ? "fill-current" : undefined} />}
            </button>
          )}
          {canArchiveThread && (
            <button
              type="button"
              title="归档"
              aria-label={(section === "recent" ? "从最近归档对话 " : "归档对话 ") + t.title}
              disabled={!nodeOnline}
              onClick={(e) => {
                e.stopPropagation();
                onArchive(nodeId, t);
              }}
              className={cn(
                "absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
                isCurrent ? "bg-card/95" : "bg-sidebar/95",
              )}
            >
              {showActionIcons && <Archive size={11.5} aria-hidden />}
            </button>
          )}
        </>
      )}
    </div>
  );
});

interface SharedRowActions {
  chatActiveStore: ChatActiveStore;
  uiMeta: Record<string, UiMeta>;
  unreadKeys?: ReadonlySet<string>;
  renaming: { nodeId: string; threadId: string; value: string; original: string } | null;
  minuteNow: number;
  renameInputRef: RefObject<HTMLInputElement | null>;
  submittingRenameRef: RefObject<boolean>;
  onOpen: (nodeId: string, threadId: string) => void;
  onOpenProjectBot?: (nodeId: string, botId: string) => void;
  onTogglePin?: (nodeId: string, thread: SidebarThreadRecord) => void;
  onToggleFavorite?: (nodeId: string, thread: SidebarThreadRecord) => void;
  onArchive: (nodeId: string, thread: SidebarThreadRecord) => void;
  onBeginRename: (nodeId: string, thread: SidebarThreadRecord) => void;
  onContextMenu?: (nodeId: string, thread: SidebarThreadRecord, x: number, y: number) => void;
  onRenameChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
}

export function RecentThreadsSection({
  rows,
  expanded,
  onToggleExpanded,
  rowActions,
}: {
  rows: PreparedSidebarRow[];
  expanded: boolean;
  onToggleExpanded: () => void;
  rowActions: SharedRowActions;
}) {
  if (!rows.length) return null;
  const { visibleRows, hiddenCount, canToggle } = sliceRecentSidebarRows(rows, expanded, RECENT_DEFAULT_COUNT);

  return (
    <section data-testid="sidebar-recent-section" aria-label="最近" className="pb-2">
      <div className="flex items-center justify-between px-2.5 pb-1 pt-1.5">
        <span className="text-[11px] font-medium tracking-wider text-muted-foreground/75">最近</span>
      </div>
      <div className="space-y-0.5">
        {visibleRows.map((row) => {
          const isUnread = isThreadUnread(row.nodeId, row.t.threadId, rowActions.uiMeta, rowActions.unreadKeys, row.threadKey);
          const hasCompletionUnread = rowActions.unreadKeys?.has(row.threadKey) === true || (row.outcome === "ok" && isUnread);
          const isRenaming =
            rowActions.renaming?.nodeId === row.nodeId && rowActions.renaming.threadId === row.t.threadId;
          return (
            <SidebarThreadRow
              key={`recent:${row.nodeId}:${row.t.threadId}`}
              section="recent"
              nodeId={row.nodeId}
              nodeOnline={row.nodeOnline}
              t={row.t}
              defaultModelByEntry={row.defaultModelByEntry}
              chatActiveStore={rowActions.chatActiveStore}
              isUnread={isUnread}
              hasCompletionUnread={hasCompletionUnread}
              isRenaming={isRenaming}
              renameValue={isRenaming && rowActions.renaming ? rowActions.renaming.value : ""}
              hasPendingApproval={row.hasPendingApproval}
              childRunning={row.childRunning}
              outcome={row.outcome}
              minuteNow={rowActions.minuteNow}
              renameInputRef={rowActions.renameInputRef}
              submittingRenameRef={rowActions.submittingRenameRef}
              onOpen={rowActions.onOpen}
              onTogglePin={rowActions.onTogglePin}
              onToggleFavorite={rowActions.onToggleFavorite}
              onArchive={rowActions.onArchive}
              onBeginRename={rowActions.onBeginRename}
              onContextMenu={rowActions.onContextMenu}
              onRenameChange={rowActions.onRenameChange}
              onCommitRename={rowActions.onCommitRename}
              onCancelRename={rowActions.onCancelRename}
            />
          );
        })}
      </div>
      {canToggle && (
        <button
          type="button"
          data-testid="sidebar-recent-toggle"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className="mt-1 flex w-full items-center rounded-lg px-2.5 py-1 text-left text-[11.5px] font-medium text-muted-foreground/80 transition-colors hover:bg-accent/45 hover:text-foreground"
        >
          {expanded ? "收起" : `+ 还有 ${hiddenCount} 个`}
        </button>
      )}
    </section>
  );
}

export function WorkspaceProjectsSection({
  groups,
  folded,
  multiNode,
  onToggleFold,
  onReorderProjects,
  onOpenProjectSettings,
  onNewChatForProject,
  onNewProject,
  rowActions,
}: {
  groups: PreparedProjectGroup[];
  folded: Record<string, boolean>;
  multiNode: boolean;
  onToggleFold: (key: string) => void;
  onReorderProjects?: (nextOrder: string[]) => void;
  onOpenProjectSettings: (
    nodeId: string,
    project: ProjectRecord,
    anchorRect: { top: number; left: number; bottom: number; right: number },
  ) => void;
  onNewChatForProject: (target: { nodeId: string; projectId: string }) => void;
  onNewProject: () => void;
  rowActions: SharedRowActions;
}) {
  const groupKeys = useMemo(() => groups.map((g) => g.key), [groups]);
  const getGroupKey = useCallback((g: PreparedProjectGroup) => g.key, []);

  return (
    <section data-testid="sidebar-workspaces-section" aria-label="工作区" className="pt-1">
      <div className="flex items-center justify-between px-2.5 pb-1 pt-1">
        <span className="text-[11px] font-medium tracking-wider text-muted-foreground/75">工作区</span>
        <button
          type="button"
          data-testid="sidebar-action-new-project"
          title="新建项目"
          aria-label="新建项目"
          onClick={onNewProject}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
        >
          <span>+ 新建项目</span>
        </button>
      </div>
      <AppleSortable
        items={groups}
        getId={getGroupKey}
        dragHandleOnly
        disabled={!onReorderProjects}
        className="gap-3 pt-0.5"
        onReorder={(_next, activeId, overId) => {
          // dnd-kit 的 over 即目标槽位：上移插到其前、下移插到其后，首位/末位都可达。
          const position = groupKeys.indexOf(activeId) < groupKeys.indexOf(overId) ? "after" : "before";
          onReorderProjects?.(reorderWorkspaceProjects(groupKeys, activeId, overId, position));
        }}
        renderOverlay={(g) => (
          <div className="flex items-center gap-1.5 rounded-md bg-card px-2.5 py-1 shadow-md">
            <ChevronRight size={14} className="shrink-0 text-foreground/80" />
            <TruncatedText text={g.project.name} className="min-w-0 text-[13.5px] font-semibold tracking-tight text-foreground" />
          </div>
        )}
        renderItem={({ key, nodeId, nodeLabel, nodeOsKind, nodeOnline, project: p, color, rows, items }, ctx) => {
          const isFolded = Boolean(folded[key]);
          const deviceShortLabel = formatProjectDeviceShortLabel(nodeLabel, nodeOsKind);
          const headingTitle = multiNode && nodeLabel ? `${p.name} · ${nodeLabel}` : p.name;
          const handlePointerDown = ctx.handleProps.onPointerDown as PointerEventHandler<HTMLDivElement> | undefined;
          const projectItems: SidebarProjectItem<PreparedSidebarRow>[] =
            items ?? rows.map((row) => ({ kind: "thread", row }));
          const renderItemRow = (item: SidebarProjectItem<PreparedSidebarRow>) => {
            if (item.kind === "project-bot") {
              return (
                <SidebarProjectBotRow
                  key={`bot:${nodeId}:${item.bot.botId}`}
                  nodeId={nodeId}
                  bot={item.bot}
                  sortAt={item.sortAt}
                  relTime={formatSidebarRelativeTime(item.sortAt, rowActions.minuteNow)}
                  chatActiveStore={rowActions.chatActiveStore}
                  onOpen={(nId, bId) => rowActions.onOpenProjectBot?.(nId, bId)}
                />
              );
            }
            const row = item.row;
            const t = row.t;
            const isUnread = isThreadUnread(nodeId, t.threadId, rowActions.uiMeta, rowActions.unreadKeys, row.threadKey);
            const hasCompletionUnread = rowActions.unreadKeys?.has(row.threadKey) === true || (row.outcome === "ok" && isUnread);
            const isRenaming =
              rowActions.renaming?.nodeId === nodeId && rowActions.renaming.threadId === t.threadId;
            return (
              <SidebarThreadRow
                key={nodeId + t.threadId}
                section="workspace"
                nodeId={nodeId}
                nodeOnline={nodeOnline}
                t={t}
                defaultModelByEntry={row.defaultModelByEntry}
                chatActiveStore={rowActions.chatActiveStore}
                isUnread={isUnread}
                hasCompletionUnread={hasCompletionUnread}
                isRenaming={isRenaming}
                renameValue={isRenaming && rowActions.renaming ? rowActions.renaming.value : ""}
                hasPendingApproval={row.hasPendingApproval}
                childRunning={row.childRunning}
                outcome={row.outcome}
                minuteNow={rowActions.minuteNow}
                renameInputRef={rowActions.renameInputRef}
                submittingRenameRef={rowActions.submittingRenameRef}
                onOpen={rowActions.onOpen}
                onTogglePin={rowActions.onTogglePin}
                onToggleFavorite={rowActions.onToggleFavorite}
                onArchive={rowActions.onArchive}
                onBeginRename={rowActions.onBeginRename}
                onContextMenu={rowActions.onContextMenu}
                onRenameChange={rowActions.onRenameChange}
                onCommitRename={rowActions.onCommitRename}
                onCancelRename={rowActions.onCancelRename}
              />
            );
          };

          return (
            <div key={key} data-workspace-project-key={key}>
              <div
                data-project-heading-row={p.projectId}
                ref={ctx.setActivatorNodeRef}
                onPointerDown={(e) => {
                  // 项目设置 / 新建对话按钮不触发排序。
                  if (e.target instanceof Element && e.target.closest('[data-project-action="true"]')) return;
                  handlePointerDown?.(e);
                }}
                className="group/project relative flex items-center px-1 py-0.5"
              >
                <button
                  type="button"
                  data-project-heading={p.projectId}
                  title={headingTitle}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent/45"
                  aria-expanded={!isFolded}
                  onClick={() => onToggleFold(key)}
                >
                  {isFolded ? (
                    <ChevronRight size={14} className="shrink-0 text-foreground/80" />
                  ) : (
                    <ChevronDown size={14} className="shrink-0 text-foreground/80" />
                  )}
                  {isFolded && <Dot c={color.includes("animate-pulse") ? `${color} syn-pulse-fast` : color} />}
                  <TruncatedText
                    text={p.name}
                    title={headingTitle}
                    className="min-w-0 shrink text-[13.5px] font-semibold tracking-tight text-foreground"
                  />
                  {multiNode && deviceShortLabel && (
                    <small
                      title={nodeLabel}
                      className="ml-auto min-w-0 shrink-[9999] truncate text-right text-[10px] font-medium text-muted-foreground/65 transition-opacity group-hover/project:opacity-0 group-focus-within/project:opacity-0"
                    >
                      {deviceShortLabel}
                    </small>
                  )}
                </button>
                <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-sidebar/95 pl-1 opacity-0 transition-opacity group-hover/project:pointer-events-auto group-hover/project:opacity-100 group-focus-within/project:pointer-events-auto group-focus-within/project:opacity-100">
                  <button
                    type="button"
                    data-project-action="true"
                    draggable={false}
                    title="项目设置"
                    aria-label={`项目设置 ${p.name}`}
                    disabled={!nodeOnline}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      onOpenProjectSettings(nodeId, p, {
                        top: rect.top,
                        left: rect.left,
                        bottom: rect.bottom,
                        right: rect.right,
                      });
                    }}
                    className="pointer-events-auto grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-30"
                  >
                    <Settings size={12} />
                  </button>
                  {!p.archived && (
                    <button
                      type="button"
                      data-project-action="true"
                      draggable={false}
                      title="新建对话"
                      aria-label={`在 ${p.name} 新建对话`}
                      onClick={() => onNewChatForProject({ nodeId, projectId: p.projectId })}
                      className="pointer-events-auto grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:opacity-100"
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </div>
              </div>
              {!isFolded && <div className="space-y-0.5">{projectItems.map(renderItemRow)}</div>}
              {isFolded && p.archived && <div className="space-y-0.5">{projectItems.map(renderItemRow)}</div>}
            </div>
          );
        }}
      />
    </section>
  );
}
