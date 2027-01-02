import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FolderInput,
  GripVertical,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { DiscussionRoomSummary } from "../../../shared/contracts/rooms";
import type { BotRecord } from "../../../shared/protocol";
import {
  clearDiscussionRoom,
  deleteRoom,
  selectDiscussionRoom,
  updateRoom,
  useSelectedRoom,
} from "../../store/roomsClient";
import { refreshAllNodesRooms, useNodeRoomSummaries } from "../../store/roomsStore";
import { deleteBot, errorLabel, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { AnchoredPopover, type PopoverAnchorRect } from "../../ui/AnchoredPopover";
import { AppleSortable, type AppleSortableRenderCtx } from "../../ui/AppleSortable";
import {
  BotEditorForm,
  isBotNodeFilter,
  matchesBotNodeFilter,
  snapshotBotRecipeBeforeDelete,
  type BotEditor,
  type BotNodeFilter,
} from "../../widgets/BotEditorForm";
import { usePersistedState } from "../../store/persistedState";
import { ThreadBrandIcon } from "../../widgets/BrandIcons";
import { CreateRoomModal } from "./rooms/CreateRoomModal";
import type { SelectedSchedule } from "../../widgets/AppShell/Sidebar";
import { formatProjectDeviceShortLabel } from "../../widgets/AppShell/projectDeviceLabel";
import { formatSidebarRelativeTime } from "../../widgets/AppShell/SidebarSections";
import { Btn, EmptyState, Seg, Tag, cn, formatTime, useConfirm } from "../../ui";
import {
  BOT_SIDEBAR_LAYOUT_STORAGE_KEY,
  DEFAULT_BOT_SIDEBAR_LAYOUT,
  botSidebarKey,
  buildBotSidebarView,
  buildDefaultModelByNode,
  copyTextToClipboard,
  createProjectBotGroup,
  deleteProjectBotGroup,
  isBotSidebarLayoutState,
  moveProjectBotToGroup,
  partitionVisibleBots,
  renameProjectBotGroup,
  reorderProjectBotGroups,
  reorderProjectBotsInLayout,
  syncKnownProjectBotOrder,
  toggleCollapseProjectBotGroup,
  togglePinProjectBot,
  type BotSidebarGroup,
  type BotSidebarLayoutState,
  type PreparedBotRow,
  type ProjectBotGroupView,
} from "./botSidebarLayout";

export { partitionVisibleBots, type PreparedBotRow };

const fail = (e: unknown) => toast.error(errorLabel(e));

type GroupPickerState = { anchorRect: PopoverAnchorRect; botKey: string; botName: string };
type BotContextMenuState = {
  x: number;
  y: number;
  threadId?: string;
  botKey: string;
  botName: string;
  isProjectBot: boolean;
};

export function BotSidebarPane({
  mac = false,
  collapsed = false,
  onCollapse,
  selectedSchedule,
  onSelectBot,
  onEditExternal,
}: {
  mac?: boolean;
  collapsed?: boolean;
  onCollapse?: () => void;
  selectedSchedule?: SelectedSchedule;
  onSelectBot: (nodeId: string, botId: string) => void;
  onSelectSchedule?: (nodeId: string, scheduleId: string) => void;
  onEditExternal?: { seq: number; editor: BotEditor };
}) {
  const allNodes = useWorkbench((s) => s.nodes);
  const selected = useWorkbench((s) => s.selected);
  const draftBotChat = useWorkbench((s) => s.draftBotChat);
  const nodes = useMemo(
    () => Object.values(allNodes).filter((n) => n.status === "online" && n.snapshot),
    [allNodes],
  );
  const defaultModelByNode = useMemo(() => buildDefaultModelByNode(nodes), [nodes]);

  const [nodeFilter, setNodeFilter] = usePersistedState<BotNodeFilter>("syn-ui:bot-node-filter", "all", isBotNodeFilter);
  const [showArchivedRooms, setShowArchivedRooms] = usePersistedState<boolean>("syn-ui:rooms-show-archived", false);
  const [layout, setLayout] = usePersistedState<BotSidebarLayoutState>(
    BOT_SIDEBAR_LAYOUT_STORAGE_KEY,
    DEFAULT_BOT_SIDEBAR_LAYOUT,
    isBotSidebarLayoutState,
  );
  const [editor, setEditor] = useState<BotEditor>();
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [pendingAssignBotKey, setPendingAssignBotKey] = useState<string | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameGroupValue, setRenameGroupValue] = useState("");
  const [groupPicker, setGroupPicker] = useState<GroupPickerState>();
  const [botMenu, setBotMenu] = useState<BotContextMenuState>();
  const newGroupInputRef = useRef<HTMLInputElement | null>(null);
  const renameGroupInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmUi, confirm] = useConfirm();
  const selectedRoom = useSelectedRoom();
  const roomSummariesByNode = useNodeRoomSummaries();
  const onlineNodeKey = nodes.map((n) => n.config.nodeId).join(",");

  useEffect(() => {
    const ids = onlineNodeKey ? onlineNodeKey.split(",") : [];
    if (!ids.length) return;
    refreshAllNodesRooms(ids, { includeArchived: true });
  }, [onlineNodeKey]);

  const allOnlineProjectKeys = useMemo(
    () =>
      partitionVisibleBots(nodes).projectBots.map((item) =>
        botSidebarKey(item.node.config.nodeId, item.bot.botId),
      ),
    [nodes],
  );
  const allOnlineProjectKeysSig = allOnlineProjectKeys.join("\0");

  useEffect(() => {
    if (!allOnlineProjectKeys.length) return;
    setLayout((prev) => syncKnownProjectBotOrder(prev, allOnlineProjectKeys));
  }, [allOnlineProjectKeysSig, setLayout]);

  useEffect(() => {
    if (creatingGroup) newGroupInputRef.current?.focus();
  }, [creatingGroup]);

  useEffect(() => {
    if (renamingGroupId) renameGroupInputRef.current?.focus();
  }, [renamingGroupId]);

  useEffect(() => {
    if (onEditExternal) setEditor(onEditExternal.editor);
  }, [onEditExternal?.seq]);

  async function copyThreadId(threadId: string) {
    setBotMenu(undefined);
    try {
      await copyTextToClipboard(threadId);
      toast.success("已复制对话 ID");
    } catch {
      toast.error("复制失败");
    }
  }

  function startCreateGroup(assignBotKey?: string) {
    setGroupPicker(undefined);
    setBotMenu(undefined);
    setPendingAssignBotKey(assignBotKey ?? null);
    setNewGroupName("");
    setCreatingGroup(true);
  }

  function cancelCreateGroup() {
    setCreatingGroup(false);
    setNewGroupName("");
    setPendingAssignBotKey(null);
  }

  function commitCreateGroup() {
    const trimmed = newGroupName.trim();
    if (!trimmed) {
      toast.error("分组名称不能为空");
      newGroupInputRef.current?.focus();
      return;
    }
    setLayout((prev) => createProjectBotGroup(prev, trimmed, pendingAssignBotKey ?? undefined)?.state ?? prev);
    cancelCreateGroup();
  }

  function startRenameGroup(group: BotSidebarGroup) {
    setRenamingGroupId(group.id);
    setRenameGroupValue(group.name);
  }

  function cancelRenameGroup() {
    setRenamingGroupId(null);
    setRenameGroupValue("");
  }

  function commitRenameGroup() {
    if (!renamingGroupId) return;
    const trimmed = renameGroupValue.trim();
    if (!trimmed) {
      toast.error("分组名称不能为空");
      renameGroupInputRef.current?.focus();
      return;
    }
    setLayout((prev) => renameProjectBotGroup(prev, renamingGroupId, trimmed) ?? prev);
    cancelRenameGroup();
  }

  function handleDeleteGroup(group: BotSidebarGroup) {
    if (renamingGroupId === group.id) cancelRenameGroup();
    setLayout((prev) => deleteProjectBotGroup(prev, group.id));
    toast.success(`已删除分组「${group.name}」，组内助手已移回未分组`);
  }

  function handleTogglePin(botKey: string) {
    setBotMenu(undefined);
    setLayout((prev) => togglePinProjectBot(prev, botKey));
  }

  function handleMoveToGroup(botKey: string, groupId: string | null) {
    setGroupPicker(undefined);
    setBotMenu(undefined);
    setLayout((prev) => moveProjectBotToGroup(prev, botKey, groupId));
  }

  const handleReorderBots = useCallback(
    (nextIds: string[]) => setLayout((prev) => reorderProjectBotsInLayout(prev, nextIds)),
    [setLayout],
  );
  const handleReorderGroups = useCallback(
    (nextIds: string[]) => setLayout((prev) => reorderProjectBotGroups(prev, nextIds)),
    [setLayout],
  );
  const getBotRowKey = useCallback(
    (item: PreparedBotRow) => botSidebarKey(item.node.config.nodeId, item.bot.botId),
    [],
  );
  const getGroupViewId = useCallback((view: ProjectBotGroupView<PreparedBotRow>) => view.group.id, []);

  const scopedNodes = nodes.filter((n) => matchesBotNodeFilter(n, nodeFilter));
  const filterEmpty = nodes.length > 0 && scopedNodes.length === 0;
  const visibleBots = partitionVisibleBots(scopedNodes);
  const sidebarView = useMemo(
    () => buildBotSidebarView(visibleBots.coreBots, visibleBots.projectBots, layout),
    [visibleBots.coreBots, visibleBots.projectBots, layout],
  );
  const showProjectSection =
    visibleBots.projectBots.length > 0 || layout.groups.length > 0 || creatingGroup;
  const showBotDeviceBadge =
    nodeFilter === "all" && scopedNodes.length > 1 && visibleBots.distinctNodeCount > 1;
  const rooms = scopedNodes.flatMap((node) =>
    (roomSummariesByNode[node.config.nodeId]?.items ?? []).map((room) => ({ node, room })),
  );
  const distinctRoomNodeCount = new Set(rooms.map((r) => r.node.config.nodeId)).size;
  const showRoomDeviceBadge =
    nodeFilter === "all" && scopedNodes.length > 1 && distinctRoomNodeCount > 1;
  const activeRooms = rooms.filter((r) => !r.room.archived);
  const archivedRooms = rooms.filter((r) => r.room.archived);
  const noMachine = nodes.length ? undefined : "机器未连接，暂时不能新建";

  const activeThread = selected
    ? allNodes[selected.nodeId]?.snapshot?.threads.find((t) => t.threadId === selected.threadId)
    : undefined;
  const activeBotKey =
    selectedRoom || selectedSchedule
      ? undefined
      : draftBotChat
        ? `${draftBotChat.nodeId}:${draftBotChat.botId}`
        : selected && activeThread?.botId
          ? `${selected.nodeId}:${activeThread.botId}`
          : undefined;

  async function removeBot(id: string, b: BotRecord) {
    try {
      await snapshotBotRecipeBeforeDelete(id, b);
      await deleteBot(id, b.botId);
      toast.success("已将助手「" + b.name + "」移入回收站", {
        description: "配方已进 30 天回收站，历史对话已保留",
      });
    } catch (e) {
      fail(e);
    }
  }

  async function archiveRoomItem(nodeId: string, r: DiscussionRoomSummary) {
    try {
      await updateRoom(nodeId, r.roomId, { archived: true });
      if (selectedRoom?.nodeId === nodeId && selectedRoom.roomId === r.roomId) clearDiscussionRoom();
      toast.success(`已归档讨论组「${r.title}」`);
    } catch (e) {
      fail(e);
    }
  }

  async function restoreRoomItem(nodeId: string, r: DiscussionRoomSummary) {
    try {
      await updateRoom(nodeId, r.roomId, { archived: false });
      toast.success(`已恢复讨论组「${r.title}」`);
    } catch (e) {
      fail(e);
    }
  }

  async function removeRoomItem(nodeId: string, r: DiscussionRoomSummary) {
    const ok = await confirm({
      title: `删除讨论组「${r.title}」`,
      consequence: "删除后将移入回收站（30 天内可在「历史与撤销 → 回收站」恢复）。",
      confirmLabel: "移入回收站",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deleteRoom(nodeId, r.roomId);
      toast.success("已将讨论组移入回收站（30 天内可在「历史与撤销 → 回收站」恢复）");
    } catch (e) {
      fail(e);
    }
  }

  function renderRoomRow({ node, room: r }: { node: NodeView; room: DiscussionRoomSummary }) {
    const id = node.config.nodeId;
    const isCurrent = selectedRoom?.nodeId === id && selectedRoom.roomId === r.roomId;
    const modeText = r.mode === "blind" ? "盲评" : "@追问";
    const previewLine = r.topic?.trim() || r.members.map((m) => m.label).join(" · ");
    const defaults = defaultModelByNode.get(id);
    const gridMembers = r.members.slice(0, 6);
    const compactSix = gridMembers.length > 4;
    const subline = [
      modeText,
      showRoomDeviceBadge ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind) : undefined,
      previewLine,
    ].filter(Boolean).join(" · ");
    return (
      <div key={`${id}:${r.roomId}`} data-room-row={r.roomId} className={cn("group/row relative flex items-center", r.archived && "opacity-75")}>
        <button
          type="button"
          onClick={() => selectDiscussionRoom({ nodeId: id, roomId: r.roomId })}
          aria-current={isCurrent ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
        >
          <span
            data-testid="room-grid-avatar"
            className={cn(
              "grid size-7 shrink-0 grid-rows-2 gap-0.5 rounded-lg border border-border/60 bg-secondary/70 p-0.5",
              compactSix ? "grid-cols-3" : "grid-cols-2",
            )}
          >
            {gridMembers.map((m) => (
              <span key={m.memberId} className="grid size-full place-items-center rounded-[3px] bg-card/85">
                <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId} defaultModelByEntry={defaults} className={compactSix ? "size-2" : "size-2.5"} />
              </span>
            ))}
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <span title={r.title} className={cn("min-w-0 flex-1 truncate text-[13px] leading-snug", isCurrent ? "font-medium text-foreground" : "font-normal text-foreground/88")}>
                {r.title}
              </span>
              <div className="flex shrink-0 items-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                <Tag className="shrink-0 text-[10px]">{r.members.length}人</Tag>
                <span title={formatTime(r.updatedAt)} className="num shrink-0 text-[11px] text-muted-foreground/75">
                  {formatSidebarRelativeTime(r.updatedAt)}
                </span>
              </div>
            </div>
            <p title={subline} className="h-4 truncate text-[11px] leading-4 text-muted-foreground/80">{subline}</p>
          </div>
        </button>
        <div className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
          {r.archived ? (
            <button type="button" title={`恢复讨论组「${r.title}」`} aria-label={`恢复讨论组 ${r.title}`} onClick={(e) => { e.stopPropagation(); void restoreRoomItem(id, r); }} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
              <ArchiveRestore size={12} />
            </button>
          ) : (
            <button type="button" title={`归档讨论组「${r.title}」`} aria-label={`归档讨论组 ${r.title}`} onClick={(e) => { e.stopPropagation(); void archiveRoomItem(id, r); }} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
              <Archive size={12} />
            </button>
          )}
          <button type="button" title={`删除讨论组「${r.title}」`} aria-label={`删除讨论组 ${r.title}`} onClick={(e) => { e.stopPropagation(); void removeRoomItem(id, r); }} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive">
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    );
  }

  function renderBotOverlay(item: PreparedBotRow) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-card px-2.5 py-1.5 shadow-md">
        <ThreadBrandIcon entryId={item.bot.entryId} modelId={item.bot.modelId} defaultModelByEntry={defaultModelByNode.get(item.node.config.nodeId)} className="size-4 shrink-0" />
        <span className="truncate text-[13px] font-medium text-foreground">{item.bot.name}</span>
      </div>
    );
  }

  function renderBotRow(item: PreparedBotRow, sortableCtx?: AppleSortableRenderCtx) {
    const { node, bot: b, thread, updatedAt, isDisabled, isProtected, isProjectGroup, statusLabel, statusClass, previewLine, previewTitle, previewIsError } = item;
    const id = node.config.nodeId;
    const key = botSidebarKey(id, b.botId);
    const isCurrent = activeBotKey === key;
    const isPinnedProject = isProjectGroup && sidebarView.pinnedKeySet.has(key);
    const deviceShortLabel = showBotDeviceBadge
      ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind)
      : "";

    return (
      <div
        key={key}
        data-bot-row={b.botId}
        data-bot-key={key}
        data-bot-pinned={isPinnedProject ? "true" : undefined}
        className={cn("group/row relative flex items-center", isDisabled && "opacity-65")}
      >
        <button
          type="button"
          onClick={() => {
            clearDiscussionRoom();
            onSelectBot(id, b.botId);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setGroupPicker(undefined);
            setBotMenu({
              x: e.clientX,
              y: e.clientY,
              threadId: b.activeThreadId ?? thread?.threadId ?? b.previousThreadId ?? undefined,
              botKey: key,
              botName: b.name,
              isProjectBot: isProjectGroup,
            });
          }}
          aria-current={isCurrent ? "page" : undefined}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-2 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]",
            sortableCtx ? "pl-1.5 pr-2.5" : "px-2.5",
          )}
        >
          <ThreadBrandIcon entryId={b.entryId} modelId={b.modelId} defaultModelByEntry={defaultModelByNode.get(id)} className="size-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <span title={b.name} className={cn("min-w-0 flex-1 truncate text-[13px] font-medium leading-snug", isCurrent ? "text-foreground" : "text-foreground/90")}>
                {b.name}
              </span>
              <div data-bot-row-meta className="flex shrink-0 items-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                {isPinnedProject && (
                  <span data-testid="bot-pin-badge" title="已置顶项目助手" aria-label="已置顶" className="inline-flex shrink-0 items-center text-primary">
                    <Pin size={10.5} aria-hidden className="fill-current" />
                  </span>
                )}
                {statusLabel && <Tag className={cn("shrink-0 px-1.5 py-0 text-[10px]", statusClass)}>{statusLabel}</Tag>}
                {deviceShortLabel && <Tag className="shrink-0 px-1.5 py-0 text-[10px]">{deviceShortLabel}</Tag>}
                <span title={formatTime(updatedAt)} className="num shrink-0 text-[11px] text-muted-foreground/75">{formatSidebarRelativeTime(updatedAt)}</span>
              </div>
            </div>
            <p title={previewTitle ?? previewLine} className={cn("h-4 truncate text-[11px] leading-4", previewIsError ? "text-destructive" : "text-muted-foreground/80")}>
              {previewLine}
            </p>
          </div>
        </button>
        {sortableCtx && (
          <span
            ref={sortableCtx.setActivatorNodeRef}
            {...sortableCtx.handleProps}
            data-testid="bot-drag-handle"
            title="拖拽调整顺序"
            aria-label={`拖拽排序 ${b.name}`}
            className="order-first grid size-5 shrink-0 cursor-grab place-items-center rounded text-muted-foreground/45 opacity-55 transition-opacity hover:text-foreground group-hover/row:opacity-100 active:cursor-grabbing"
          >
            <GripVertical size={12} aria-hidden />
          </span>
        )}
        <div className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-md bg-sidebar/95 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
          {isProjectGroup && (
            <>
              <button
                type="button"
                data-testid={isPinnedProject ? "bot-unpin-btn" : "bot-pin-btn"}
                title={isPinnedProject ? "取消置顶" : "置顶到顶部区块"}
                aria-label={isPinnedProject ? `取消置顶 ${b.name}` : `置顶助手 ${b.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleTogglePin(key);
                }}
                className={cn("grid size-6 place-items-center rounded-md hover:bg-accent", isPinnedProject ? "text-primary" : "text-muted-foreground hover:text-foreground")}
              >
                {isPinnedProject ? <PinOff size={12} /> : <Pin size={12} />}
              </button>
              <button
                type="button"
                data-testid="bot-move-group-btn"
                title="移动到分组"
                aria-label={`移动助手分组 ${b.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setBotMenu(undefined);
                  setGroupPicker({ anchorRect: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right }, botKey: key, botName: b.name });
                }}
                className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <FolderInput size={12} />
              </button>
            </>
          )}
          <button
            type="button"
            title={`编辑「${b.name}」配方`}
            aria-label={`编辑助手 ${b.name}`}
            onClick={(e) => {
              e.stopPropagation();
              setEditor({ kind: "bot", nodeId: id, bot: b });
            }}
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Settings size={12} />
          </button>
          {!isProtected && (
            <button
              type="button"
              title={`删除助手「${b.name}」`}
              aria-label={`删除助手 ${b.name}`}
              onClick={(e) => {
                e.stopPropagation();
                void removeBot(id, b);
              }}
              className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      </div>
    );
  }

  function renderGroupMoveItems(botKey: string, prefix: "pick" | "menu") {
    const currentGroupId = layout.groupByBotKey[botKey];
    const itemPrefix = prefix === "pick" ? "bot-group-pick" : "bot-menu-group";
    return (
      <>
        <div className="px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">移动到分组</div>
        {layout.groups.length === 0 ? (
          <p className="px-2 py-1 text-[11px] text-muted-foreground/75">还没有分组</p>
        ) : (
          layout.groups.map((g) => (
            <button
              key={g.id}
              type="button"
              role="menuitem"
              data-testid={`${itemPrefix}-${g.id}`}
              onClick={() => handleMoveToGroup(botKey, g.id)}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
            >
              <span className="truncate">{g.name}</span>
              {currentGroupId === g.id && <Check size={12} className="shrink-0 text-primary" />}
            </button>
          ))
        )}
        {currentGroupId && (
          <button
            type="button"
            role="menuitem"
            data-testid={`${itemPrefix}-ungrouped`}
            onClick={() => handleMoveToGroup(botKey, null)}
            className="mt-0.5 flex w-full rounded border-t border-border/60 px-2 py-1.5 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            移出分组（回未分组）
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          data-testid={`${itemPrefix}-create`}
          onClick={() => startCreateGroup(botKey)}
          className="mt-0.5 flex w-full rounded border-t border-border/60 px-2 py-1.5 text-left text-primary hover:bg-accent"
        >
          + 新建分组并移入
        </button>
      </>
    );
  }

  function renderCustomGroup({ group, bots }: ProjectBotGroupView<PreparedBotRow>, groupCtx: AppleSortableRenderCtx) {
    const isCollapsed = Boolean(group.collapsed);
    const isRenaming = renamingGroupId === group.id;
    return (
      <div data-testid="bot-sidebar-custom-group" data-bot-group-id={group.id} className="space-y-0.5">
        <div className="group/grp relative flex items-center gap-0.5 px-0.5 py-0.5">
          {isRenaming ? (
            <div className="flex min-w-0 flex-1 items-center gap-1 rounded-md bg-accent/60 px-1.5 py-0.5 ring-1 ring-border/70">
              <input
                ref={renameGroupInputRef}
                type="text"
                data-testid="bot-group-rename-input"
                aria-label="重命名分组"
                value={renameGroupValue}
                onChange={(e) => setRenameGroupValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") { e.preventDefault(); commitRenameGroup(); }
                  else if (e.key === "Escape") { e.preventDefault(); cancelRenameGroup(); }
                }}
                className="min-w-0 flex-1 rounded bg-background px-1.5 py-0.5 text-[12px] text-foreground outline-none ring-1 ring-ring/70"
              />
              <button type="button" data-testid="bot-group-rename-confirm" aria-label="确认重命名分组" onClick={commitRenameGroup} className="grid size-5 shrink-0 place-items-center rounded text-primary hover:bg-accent">
                <Check size={11} />
              </button>
              <button type="button" data-testid="bot-group-rename-cancel" aria-label="取消重命名分组" onClick={cancelRenameGroup} className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                <X size={11} />
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                data-testid={`bot-group-toggle-${group.id}`}
                aria-expanded={!isCollapsed}
                onClick={() => setLayout((prev) => toggleCollapseProjectBotGroup(prev, group.id))}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition-colors hover:bg-accent/45"
              >
                {isCollapsed ? <ChevronRight size={13} className="shrink-0 text-muted-foreground" /> : <ChevronDown size={13} className="shrink-0 text-muted-foreground" />}
                <span title={group.name} className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/85">{group.name}</span>
                <span data-testid="bot-group-count" className="num shrink-0 pr-1 text-[11px] text-muted-foreground/70 transition-opacity group-hover/grp:opacity-0 group-focus-within/grp:opacity-0">
                  {bots.length}
                </span>
              </button>
              <span
                ref={groupCtx.setActivatorNodeRef}
                {...groupCtx.handleProps}
                data-testid="bot-group-drag-handle"
                title="拖拽调整分组顺序"
                aria-label={`拖拽排序分组 ${group.name}`}
                className="order-first grid size-5 shrink-0 cursor-grab place-items-center rounded text-muted-foreground/45 opacity-55 transition-opacity hover:text-foreground group-hover/grp:opacity-100 active:cursor-grabbing"
              >
                <GripVertical size={11} aria-hidden />
              </span>
              <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-sidebar/95 opacity-0 transition-opacity group-hover/grp:pointer-events-auto group-hover/grp:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                <button type="button" data-testid={`bot-group-rename-btn-${group.id}`} title={`重命名分组「${group.name}」`} aria-label={`重命名分组 ${group.name}`} onClick={(e) => { e.stopPropagation(); startRenameGroup(group); }} className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                  <Pencil size={11} />
                </button>
                <button type="button" data-testid={`bot-group-delete-btn-${group.id}`} title={`删除分组「${group.name}」（不删除助手）`} aria-label={`删除分组 ${group.name}`} onClick={(e) => { e.stopPropagation(); handleDeleteGroup(group); }} className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive">
                  <Trash2 size={11} />
                </button>
              </div>
            </>
          )}
        </div>
        {!isCollapsed && (
          <div className="pl-2">
            {bots.length > 0 ? (
              <AppleSortable items={bots} getId={getBotRowKey} layout="list" dragHandleOnly onReorder={handleReorderBots} className="gap-0.5" renderOverlay={renderBotOverlay} renderItem={(item, ctx) => renderBotRow(item, ctx)} />
            ) : (
              <p className="px-4 py-1 text-[11px] text-muted-foreground/60">暂无助手</p>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="bot-sidebar-pane" className="flex min-h-0 flex-1 flex-col">
      {/* Top action row aligned with conversation sidebar: + 新建助手 + [收起侧栏] */}
      <div data-testid="sidebar-top-bar" className="app-drag flex shrink-0 items-center gap-1.5 px-2 pb-1.5 pt-2.5">
        <button
          type="button"
          disabled={!!noMachine}
          title={noMachine ?? "新建助手"}
          aria-label="新建助手"
          onClick={() => setEditor({ kind: "bot" })}
          className="app-no-drag flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-accent/70 px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
        >
          <Plus size={14} className="shrink-0 text-primary" />
          <span className="truncate">新建助手</span>
        </button>
        <button
          type="button"
          data-testid="sidebar-collapse-btn"
          onClick={() => onCollapse?.()}
          title={`收起侧栏（${mac ? "⌘" : "Ctrl+"}B）`}
          aria-label="收起侧栏"
          aria-expanded={!collapsed}
          aria-controls="workbench-sidebar"
          className="app-no-drag grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      {/* Node filter: 全部 | WSL | Mac */}
      <div data-testid="bot-sidebar-node-filter" className="shrink-0 px-2.5 pb-2">
        <Seg<BotNodeFilter> value={nodeFilter} onChange={setNodeFilter} options={[{ v: "all", l: "全部" }, { v: "wsl", l: "WSL" }, { v: "mac", l: "Mac" }]} className="grid w-full grid-cols-3" />
      </div>

      {/* Assistants & Discussion Rooms */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!nodes.length ? (
          <EmptyState icon={<Bot size={20} />} title="没有在线机器" hint="连接一台机器后可查看和使用助手" />
        ) : filterEmpty ? (
          <EmptyState
            icon={<Bot size={20} />}
            title={`当前没有在线的 ${nodeFilter === "mac" ? "Mac" : "WSL"} 节点`}
            hint="可切换到「全部」查看其他在线机器上的助手"
            action={<Btn size="xs" variant="outline" onClick={() => setNodeFilter("all")}>查看全部节点</Btn>}
          />
        ) : (
          <div className="space-y-3">
            {visibleBots.all.length === 0 ? (
              <div>
                <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                  <span>助手</span>
                  <span className="num opacity-75">0</span>
                </div>
                <p className="px-2 py-2 text-[11.5px] text-muted-foreground/80">还没有助手，点上方「新建助手」随时调用</p>
              </div>
            ) : (
              <>
                {sidebarView.topBots.length > 0 && (
                  <section data-testid="bot-sidebar-group-core" aria-label="核心与自定义助手">
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                      <span>核心与自定义助手</span>
                      <span className="num opacity-75">{sidebarView.topBots.length}</span>
                    </div>
                    <div className="space-y-0.5">{sidebarView.topBots.map((item) => renderBotRow(item))}</div>
                  </section>
                )}
                {showProjectSection && (
                  <section data-testid="bot-sidebar-group-project" aria-label="项目助手">
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                      <div className="flex items-center gap-1.5">
                        <span>项目助手</span>
                        <span data-testid="bot-sidebar-project-count" className="num opacity-75">{sidebarView.unpinnedProjectCount}</span>
                      </div>
                      <button
                        type="button"
                        data-testid="bot-sidebar-new-group-btn"
                        aria-label="新建分组"
                        title="新建项目助手分组"
                        onClick={() => startCreateGroup()}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                      >
                        <span>+ 新建分组</span>
                      </button>
                    </div>

                    {creatingGroup && (
                      <div className="mb-1.5 flex items-center gap-1 rounded-lg bg-accent/55 px-2 py-1 ring-1 ring-border/70">
                        <input
                          ref={newGroupInputRef}
                          type="text"
                          data-testid="bot-group-create-input"
                          aria-label="新分组名称"
                          placeholder="输入分组名称..."
                          value={newGroupName}
                          onChange={(e) => setNewGroupName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter") { e.preventDefault(); commitCreateGroup(); }
                            else if (e.key === "Escape") { e.preventDefault(); cancelCreateGroup(); }
                          }}
                          className="min-w-0 flex-1 rounded bg-background px-1.5 py-0.5 text-[12px] text-foreground outline-none ring-1 ring-ring/70"
                        />
                        <button type="button" data-testid="bot-group-create-confirm" aria-label="确认新建分组" title="确认" onClick={commitCreateGroup} className="grid size-6 shrink-0 place-items-center rounded text-primary hover:bg-accent">
                          <Check size={12} />
                        </button>
                        <button type="button" data-testid="bot-group-create-cancel" aria-label="取消新建分组" title="取消" onClick={cancelCreateGroup} className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
                          <X size={12} />
                        </button>
                      </div>
                    )}

                    {sidebarView.groupedProjectBots.length > 0 && (
                      <AppleSortable
                        items={sidebarView.groupedProjectBots}
                        getId={getGroupViewId}
                        layout="list"
                        dragHandleOnly
                        onReorder={handleReorderGroups}
                        className="mb-1.5 gap-1.5"
                        renderOverlay={({ group, bots }) => (
                          <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-card px-2.5 py-1.5 text-[12px] font-medium shadow-md">
                            <ChevronRight size={12} className="shrink-0 text-muted-foreground" />
                            <span className="truncate">{group.name}</span>
                            <span className="num text-[11px] text-muted-foreground/75">{bots.length}</span>
                          </div>
                        )}
                        renderItem={renderCustomGroup}
                      />
                    )}

                    {sidebarView.ungroupedProjectBots.length > 0 && (
                      <div data-testid="bot-sidebar-ungrouped">
                        {sidebarView.groupedProjectBots.length > 0 && (
                          <div data-testid="bot-sidebar-ungrouped-label" className="mb-0.5 flex items-center justify-between px-2 pt-0.5 text-[10.5px] font-medium text-muted-foreground/65">
                            <span>未分组</span>
                            <span className="num">{sidebarView.ungroupedProjectBots.length}</span>
                          </div>
                        )}
                        <AppleSortable items={sidebarView.ungroupedProjectBots} getId={getBotRowKey} layout="list" dragHandleOnly onReorder={handleReorderBots} className="gap-0.5" renderOverlay={renderBotOverlay} renderItem={(item, ctx) => renderBotRow(item, ctx)} />
                      </div>
                    )}

                    {sidebarView.unpinnedProjectCount === 0 && sidebarView.groupedProjectBots.length === 0 && !creatingGroup && visibleBots.projectBots.length > 0 && (
                      <p className="px-2 py-1 text-[11px] text-muted-foreground/70">项目助手已全部置顶</p>
                    )}
                  </section>
                )}
              </>
            )}

            <div data-testid="sidebar-rooms-section">
              <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                <div className="flex items-center gap-1.5">
                  <span>讨论组</span>
                  <span className="num opacity-75">{activeRooms.length}</span>
                </div>
                <button
                  type="button"
                  data-testid="sidebar-action-new-room"
                  disabled={!!noMachine}
                  title={noMachine ?? "新建讨论组（盲评会诊 / @追问）"}
                  aria-label="新建讨论组"
                  onClick={() => setCreateRoomOpen(true)}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                >
                  <span>+ 新建讨论组</span>
                </button>
              </div>
              {activeRooms.length > 0 ? (
                <div className="space-y-0.5">{activeRooms.map(renderRoomRow)}</div>
              ) : (
                <p className="px-2 py-1.5 text-[11.5px] text-muted-foreground/80">暂无进行中的讨论组</p>
              )}
              {archivedRooms.length > 0 && (
                <div className="mt-1.5">
                  <button
                    type="button"
                    data-testid="rooms-archived-toggle"
                    aria-expanded={showArchivedRooms}
                    onClick={() => setShowArchivedRooms((v) => !v)}
                    className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground/80 hover:bg-accent/50 hover:text-foreground"
                  >
                    {showArchivedRooms ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>已归档 ({archivedRooms.length})</span>
                  </button>
                  {showArchivedRooms && <div className="mt-0.5 space-y-0.5">{archivedRooms.map(renderRoomRow)}</div>}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {editor && (
        <BotEditorForm
          key={`bot:${editor.nodeId ?? ""}:${editor.kind === "bot" ? (editor.bot?.botId ?? "new") : "new"}`}
          editor={editor}
          close={() => setEditor(undefined)}
        />
      )}
      <CreateRoomModal open={createRoomOpen} onClose={() => setCreateRoomOpen(false)} defaultNodeId={scopedNodes[0]?.config.nodeId} />
      {confirmUi}
      <AnchoredPopover
        open={Boolean(groupPicker)}
        onClose={() => setGroupPicker(undefined)}
        anchorRect={groupPicker?.anchorRect ?? null}
        placement="bottom"
        align="end"
        gap={4}
        topSafeInset={40}
        avoidSidebar={false}
        role="menu"
        ariaLabel="移动助手到分组"
        className="min-w-44 rounded-lg border bg-popover p-1 text-xs shadow-lg"
      >
        {groupPicker && renderGroupMoveItems(groupPicker.botKey, "pick")}
      </AnchoredPopover>
      <AnchoredPopover
        open={Boolean(botMenu)}
        onClose={() => setBotMenu(undefined)}
        anchorPoint={botMenu ? { x: botMenu.x, y: botMenu.y } : null}
        placement="bottom"
        align="start"
        gap={2}
        topSafeInset={40}
        avoidSidebar={false}
        role="menu"
        ariaLabel="助手快捷菜单"
        className="min-w-44 rounded-lg border bg-popover p-1 text-xs shadow-lg"
      >
        {botMenu?.isProjectBot && (
          <>
            <button
              type="button"
              role="menuitem"
              data-testid="bot-menu-toggle-pin"
              onClick={() => handleTogglePin(botMenu.botKey)}
              className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
            >
              {layout.pinnedKeys.includes(botMenu.botKey) ? (
                <>
                  <PinOff size={12} className="shrink-0 text-primary" />
                  <span>取消置顶</span>
                </>
              ) : (
                <>
                  <Pin size={12} className="shrink-0 text-muted-foreground" />
                  <span>置顶到顶部区块</span>
                </>
              )}
            </button>
            <div className="my-1 border-t border-border/60" />
            {renderGroupMoveItems(botMenu.botKey, "menu")}
            <div className="my-1 border-t border-border/60" />
          </>
        )}
        <button
          type="button"
          role="menuitem"
          disabled={!botMenu?.threadId}
          title={botMenu?.threadId ? undefined : "这个对象还没有对话"}
          onClick={() => botMenu?.threadId && void copyThreadId(botMenu.threadId)}
          className="flex w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
        >
          复制对话 ID
        </button>
        <button type="button" role="menuitem" onClick={() => setBotMenu(undefined)} className="flex w-full rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-accent">
          取消
        </button>
      </AnchoredPopover>
    </div>
  );
}
