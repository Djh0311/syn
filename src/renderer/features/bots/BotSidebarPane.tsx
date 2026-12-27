import { useEffect, useMemo, useState } from "react";
import { Archive, ArchiveRestore, Bot, ChevronDown, ChevronRight, PanelLeftClose, Plus, Settings, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import {
  isProjectAssistantGroupBot,
  isProtectedBotRecord,
  isRolloverRetiredThread,
} from "../../../shared/contracts/botLifecycle";
import { MASTER_ASSISTANT_BOT_ID } from "../../../shared/contracts/mascot";
import type { DiscussionRoomSummary } from "../../../shared/contracts/rooms";
import type { BotRecord, ProjectRecord, ThreadRecord } from "../../../shared/protocol";
import {
  clearDiscussionRoom,
  deleteRoom,
  selectDiscussionRoom,
  updateRoom,
  useSelectedRoom,
} from "../../store/roomsClient";
import { refreshAllNodesRooms, useNodeRoomSummaries } from "../../store/roomsStore";
import { deleteBot, errorLabel, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { AnchoredPopover } from "../../ui/AnchoredPopover";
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
import { resolveTriggerModelDisplay } from "../../widgets/ChatCore/ModelPicker";
import { CreateRoomModal } from "./rooms/CreateRoomModal";
import type { SelectedSchedule } from "../../widgets/AppShell/Sidebar";
import { formatProjectDeviceShortLabel } from "../../widgets/AppShell/projectDeviceLabel";
import { formatSidebarRelativeTime } from "../../widgets/AppShell/SidebarSections";
import { Btn, EmptyState, Seg, Tag, cn, formatTime, useConfirm } from "../../ui";

const fail = (e: unknown) => toast.error(errorLabel(e));

const GENERIC_THREAD_TITLES = new Set(["新对话", "未命名对话", "new chat", "untitled"]);

function isRedundantBotThreadTitle(
  threadTitle: string | null | undefined,
  botName: string,
  projectName?: string,
): boolean {
  const cleanTitle = (threadTitle ?? "").trim();
  if (!cleanTitle) return true;
  const lowerTitle = cleanTitle.toLowerCase();
  if (GENERIC_THREAD_TITLES.has(lowerTitle)) return true;
  if (cleanTitle.includes("项目助手")) return true;
  const lowerBot = botName.trim().toLowerCase();
  if (lowerBot && (lowerTitle === lowerBot || lowerTitle.startsWith(lowerBot) || lowerBot.startsWith(lowerTitle))) {
    return true;
  }
  const lowerProj = (projectName ?? "").trim().toLowerCase();
  if (lowerProj && lowerTitle === lowerProj) return true;
  return false;
}

export interface PreparedBotRow {
  node: NodeView;
  bot: BotRecord;
  thread?: ThreadRecord;
  updatedAt: string;
  isDisabled: boolean;
  isProtected: boolean;
  isProjectGroup: boolean;
  statusLabel: string | null;
  statusClass?: string;
  previewLine: string;
  previewTitle?: string;
  previewIsError: boolean;
}

function buildPreparedBotRow(
  node: NodeView,
  bot: BotRecord,
  projectsById: ReadonlyMap<string, ProjectRecord>,
): PreparedBotRow {
  const thread =
    node.snapshot?.threads.find(
      (t) => t.threadId === bot.activeThreadId && t.originKind !== "room" && !isRolloverRetiredThread(t),
    ) ??
    node.snapshot?.threads
      .filter(
        (t) =>
          t.botId === bot.botId &&
          t.originKind !== "room" &&
          !t.archived &&
          !isRolloverRetiredThread(t),
      )
      .sort((a, z) => z.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  const entry = node.snapshot?.entries.find((e) => e.id === bot.entryId);
  const modelDisp = entry ? resolveTriggerModelDisplay(entry, bot.modelId ?? "") : undefined;
  const modelText =
    modelDisp && !modelDisp.unavailable ? modelDisp.name : entry?.label ?? bot.entryId;
  const isDisabled = bot.enabled === false;
  const isRunning = bot.status === "running" || thread?.status === "running";
  const isWaiting = thread?.status === "waiting_approval";
  const isError = bot.status === "error";
  const statusLabel = isDisabled
    ? isWaiting
      ? "待办"
      : isRunning
        ? "运行"
        : null
    : isError
      ? "异常"
      : isWaiting
        ? "待办"
        : isRunning
          ? "运行"
          : null;
  const statusClass =
    !isDisabled && isError
      ? "bg-destructive/12 text-destructive"
      : isWaiting
        ? "bg-warn/12 text-warn"
        : isRunning
          ? "bg-ok/15 text-ok"
          : undefined;
  const project = bot.projectId ? projectsById.get(bot.projectId) : undefined;
  const isProjectGroup = isProjectAssistantGroupBot(bot, projectsById);
  const isProtected = isProtectedBotRecord(bot, projectsById);
  const customTitle =
    thread?.title && !isRedundantBotThreadTitle(thread.title, bot.name, project?.name)
      ? thread.title.trim()
      : undefined;
  let previewLine = "";
  let previewTitle: string | undefined;
  let previewIsError = false;
  if (!isDisabled && isError) {
    previewLine = "上次执行失败";
    const rawErr = bot.lastError?.trim().replace(/\s+/g, " ");
    previewTitle = rawErr ? `上次执行失败：${rawErr}` : "上次执行失败";
    previewIsError = true;
  } else if (isWaiting) {
    previewLine = "等你确认";
  } else if (isRunning) {
    previewLine = customTitle ? `正在处理 · ${customTitle}` : "正在处理中";
    previewTitle = modelText ? `${previewLine} · ${modelText}` : previewLine;
  } else if (isDisabled) {
    previewLine = "已停用";
    previewTitle = modelText ? `已停用（${modelText}）` : "已停用";
  } else {
    previewLine = customTitle || "随时待命";
    previewTitle = modelText ? `${previewLine} · ${modelText}` : previewLine;
  }
  return {
    node,
    bot,
    thread,
    updatedAt: thread?.lastActivityAt ?? bot.updatedAt ?? bot.createdAt,
    isDisabled,
    isProtected,
    isProjectGroup,
    statusLabel,
    statusClass,
    previewLine,
    previewTitle,
    previewIsError,
  };
}

export function partitionVisibleBots(scopedNodes: readonly NodeView[]): {
  all: PreparedBotRow[];
  coreBots: PreparedBotRow[];
  projectBots: PreparedBotRow[];
  distinctNodeCount: number;
} {
  const coreBots: PreparedBotRow[] = [];
  const projectBots: PreparedBotRow[] = [];
  const nodeIdsWithBots = new Set<string>();

  for (const node of scopedNodes) {
    const snap = node.snapshot;
    if (!snap) continue;
    const projectsById = new Map<string, ProjectRecord>();
    for (const p of snap.projects ?? []) projectsById.set(p.projectId, p);
    for (const bot of snap.bots ?? []) {
      if (bot.archived === true) continue;
      if (bot.projectId && projectsById.get(bot.projectId)?.archived === true) continue;
      const prepared = buildPreparedBotRow(node, bot, projectsById);
      nodeIdsWithBots.add(node.config.nodeId);
      if (prepared.isProjectGroup) projectBots.push(prepared);
      else coreBots.push(prepared);
    }
  }

  coreBots.sort((a, b) => {
    const disabledDiff = (a.isDisabled ? 1 : 0) - (b.isDisabled ? 1 : 0);
    if (disabledDiff !== 0) return disabledDiff;
    const masterDiff =
      (b.bot.botId === MASTER_ASSISTANT_BOT_ID ? 1 : 0) -
      (a.bot.botId === MASTER_ASSISTANT_BOT_ID ? 1 : 0);
    if (masterDiff !== 0) return masterDiff;
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.bot.name.localeCompare(b.bot.name);
  });

  projectBots.sort((a, b) => {
    const disabledDiff = (a.isDisabled ? 1 : 0) - (b.isDisabled ? 1 : 0);
    if (disabledDiff !== 0) return disabledDiff;
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.bot.name.localeCompare(b.bot.name);
  });

  return {
    all: [...coreBots, ...projectBots],
    coreBots,
    projectBots,
    distinctNodeCount: nodeIdsWithBots.size,
  };
}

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
  const nodes = Object.values(allNodes).filter((n) => n.status === "online" && n.snapshot);
  const defaultModelByNode = useMemo(() => {
    const byNode = new Map<string, Record<string, string>>();
    for (const n of Object.values(allNodes)) {
      if (n.status !== "online" || !n.snapshot) continue;
      const map: Record<string, string> = {};
      for (const entry of n.snapshot.entries ?? []) {
        const candidate = entry.defaultModelId?.trim() || entry.models?.[0]?.modelId?.trim();
        if (!candidate) continue;
        map[entry.id] = candidate;
        const canonical = normalizeBrandId(entry.id);
        if (canonical !== "unknown" && !map[canonical]) map[canonical] = candidate;
      }
      byNode.set(n.config.nodeId, map);
    }
    return byNode;
  }, [allNodes]);

  const [nodeFilter, setNodeFilter] = usePersistedState<BotNodeFilter>("syn-ui:bot-node-filter", "all", isBotNodeFilter);
  const [showArchivedRooms, setShowArchivedRooms] = usePersistedState<boolean>("syn-ui:rooms-show-archived", false);
  const [editor, setEditor] = useState<BotEditor>();
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [threadMenu, setThreadMenu] = useState<{ x: number; y: number; threadId?: string }>();
  const [confirmUi, confirm] = useConfirm();
  const selectedRoom = useSelectedRoom();
  const roomSummariesByNode = useNodeRoomSummaries();
  const onlineNodeKey = nodes.map((n) => n.config.nodeId).join(",");

  useEffect(() => {
    const ids = onlineNodeKey ? onlineNodeKey.split(",") : [];
    if (!ids.length) return;
    refreshAllNodesRooms(ids, { includeArchived: true });
  }, [onlineNodeKey]);

  function openThreadCopyMenu(e: React.MouseEvent, threadId?: string) {
    e.preventDefault();
    e.stopPropagation();
    setThreadMenu({ x: e.clientX, y: e.clientY, threadId });
  }

  async function copyThreadId(threadId: string) {
    setThreadMenu(undefined);
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(threadId);
      else {
        const area = document.createElement("textarea");
        area.value = threadId;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast.success("已复制对话 ID");
    } catch {
      toast.error("复制失败");
    }
  }

  useEffect(() => {
    if (onEditExternal) setEditor(onEditExternal.editor);
  }, [onEditExternal?.seq]);

  const scopedNodes = nodes.filter((n) => matchesBotNodeFilter(n, nodeFilter));
  const filterEmpty = nodes.length > 0 && scopedNodes.length === 0;
  const visibleBots = partitionVisibleBots(scopedNodes);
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
    const key = `${id}:${r.roomId}`;
    const isCurrent = selectedRoom?.nodeId === id && selectedRoom.roomId === r.roomId;
    const modeText = r.mode === "blind" ? "盲评" : "@追问";
    const previewLine = r.topic?.trim() || r.members.map((m) => m.label).join(" · ");
    const defaults = defaultModelByNode.get(id);
    const gridMembers = r.members.slice(0, 6);
    const compactSix = gridMembers.length > 4;
    return (
      <div key={key} data-room-row={r.roomId} className={cn("group/row relative flex items-center", r.archived && "opacity-75")}>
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
              <span
                title={r.title}
                className={cn(
                  "min-w-0 flex-1 truncate text-[13px] leading-snug",
                  isCurrent ? "font-medium text-foreground" : "font-normal text-foreground/88",
                )}
              >
                {r.title}
              </span>
              <div className="flex shrink-0 items-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                <Tag className="shrink-0 text-[10px]">{r.members.length}人</Tag>
                <span title={formatTime(r.updatedAt)} className="num shrink-0 text-[11px] text-muted-foreground/75">
                  {formatSidebarRelativeTime(r.updatedAt)}
                </span>
              </div>
            </div>
            <p
              title={[
                modeText,
                showRoomDeviceBadge
                  ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind)
                  : undefined,
                previewLine,
              ]
                .filter(Boolean)
                .join(" · ")}
              className="h-4 truncate text-[11px] leading-4 text-muted-foreground/80"
            >
              {[
                modeText,
                showRoomDeviceBadge
                  ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind)
                  : undefined,
                previewLine,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        </button>
        <div className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
          {r.archived ? (
            <button
              type="button"
              title={`恢复讨论组「${r.title}」`}
              aria-label={`恢复讨论组 ${r.title}`}
              onClick={(e) => {
                e.stopPropagation();
                void restoreRoomItem(id, r);
              }}
              className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArchiveRestore size={12} />
            </button>
          ) : (
            <button
              type="button"
              title={`归档讨论组「${r.title}」`}
              aria-label={`归档讨论组 ${r.title}`}
              onClick={(e) => {
                e.stopPropagation();
                void archiveRoomItem(id, r);
              }}
              className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Archive size={12} />
            </button>
          )}
          <button
            type="button"
            title={`删除讨论组「${r.title}」`}
            aria-label={`删除讨论组 ${r.title}`}
            onClick={(e) => {
              e.stopPropagation();
              void removeRoomItem(id, r);
            }}
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    );
  }

  function renderBotRow(item: PreparedBotRow) {
    const { node, bot: b, thread, updatedAt, isDisabled, isProtected, statusLabel, statusClass, previewLine, previewTitle, previewIsError } = item;
    const id = node.config.nodeId;
    const key = `${id}:${b.botId}`;
    const isCurrent = activeBotKey === key;
    const deviceShortLabel = showBotDeviceBadge
      ? formatProjectDeviceShortLabel(node.config.label, node.snapshot?.machine?.osKind)
      : "";

    return (
      <div
        key={key}
        data-bot-row={b.botId}
        className={cn("group/row relative flex items-center", isDisabled && "opacity-65")}
      >
        <button
          type="button"
          onClick={() => {
            clearDiscussionRoom();
            onSelectBot(id, b.botId);
          }}
          onContextMenu={(e) => {
            openThreadCopyMenu(e, b.activeThreadId ?? thread?.threadId ?? b.previousThreadId ?? undefined);
          }}
          aria-current={isCurrent ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent/55 aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border/60 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
        >
          <ThreadBrandIcon entryId={b.entryId} modelId={b.modelId} defaultModelByEntry={defaultModelByNode.get(id)} className="size-4 shrink-0" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <span
                title={b.name}
                className={cn(
                  "min-w-0 flex-1 truncate text-[13px] font-medium leading-snug",
                  isCurrent ? "text-foreground" : "text-foreground/90",
                )}
              >
                {b.name}
              </span>
              <div data-bot-row-meta className="flex shrink-0 items-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                {statusLabel && <Tag className={cn("shrink-0 px-1.5 py-0 text-[10px]", statusClass)}>{statusLabel}</Tag>}
                {deviceShortLabel && <Tag className="shrink-0 px-1.5 py-0 text-[10px]">{deviceShortLabel}</Tag>}
                <span title={formatTime(updatedAt)} className="num shrink-0 text-[11px] text-muted-foreground/75">{formatSidebarRelativeTime(updatedAt)}</span>
              </div>
            </div>
            <p
              title={previewTitle ?? previewLine}
              className={cn(
                "h-4 truncate text-[11px] leading-4",
                previewIsError ? "text-destructive" : "text-muted-foreground/80",
              )}
            >
              {previewLine}
            </p>
          </div>
        </button>
        <div className="pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-md bg-sidebar/90 opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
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
        <Seg<BotNodeFilter>
          value={nodeFilter}
          onChange={setNodeFilter}
          options={[
            { v: "all", l: "全部" },
            { v: "wsl", l: "WSL" },
            { v: "mac", l: "Mac" },
          ]}
          className="grid w-full grid-cols-3"
        />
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
            action={
              <Btn size="xs" variant="outline" onClick={() => setNodeFilter("all")}>
                查看全部节点
              </Btn>
            }
          />
        ) : (
          <div className="space-y-3">
            {visibleBots.all.length === 0 ? (
              <div>
                <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                  <span>助手</span>
                  <span className="num opacity-75">0</span>
                </div>
                <p className="px-2 py-2 text-[11.5px] text-muted-foreground/80">
                  还没有助手，点上方「新建助手」随时调用
                </p>
              </div>
            ) : (
              <>
                {visibleBots.coreBots.length > 0 && (
                  <section data-testid="bot-sidebar-group-core" aria-label="核心与自定义助手">
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                      <span>核心与自定义助手</span>
                      <span className="num opacity-75">{visibleBots.coreBots.length}</span>
                    </div>
                    <div className="space-y-0.5">{visibleBots.coreBots.map(renderBotRow)}</div>
                  </section>
                )}
                {visibleBots.projectBots.length > 0 && (
                  <section data-testid="bot-sidebar-group-project" aria-label="项目助手">
                    <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground/75">
                      <span>项目助手</span>
                      <span className="num opacity-75">{visibleBots.projectBots.length}</span>
                    </div>
                    <div className="space-y-0.5">{visibleBots.projectBots.map(renderBotRow)}</div>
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
                <p className="px-2 py-1.5 text-[11.5px] text-muted-foreground/80">
                  暂无进行中的讨论组
                </p>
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
      <CreateRoomModal
        open={createRoomOpen}
        onClose={() => setCreateRoomOpen(false)}
        defaultNodeId={scopedNodes[0]?.config.nodeId}
      />
      {confirmUi}
      <AnchoredPopover
        open={Boolean(threadMenu)}
        onClose={() => setThreadMenu(undefined)}
        anchorPoint={threadMenu ? { x: threadMenu.x, y: threadMenu.y } : null}
        placement="bottom"
        align="start"
        gap={2}
        topSafeInset={40}
        avoidSidebar={false}
        role="menu"
        ariaLabel="对话快捷菜单"
        className="min-w-36 rounded-lg border bg-popover p-1 text-xs shadow-lg"
      >
        <button type="button" role="menuitem" disabled={!threadMenu?.threadId} title={threadMenu?.threadId ? undefined : "这个对象还没有对话"} onClick={() => threadMenu?.threadId && void copyThreadId(threadMenu.threadId)} className="flex w-full rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45">复制对话 ID</button>
        <button type="button" role="menuitem" onClick={() => setThreadMenu(undefined)} className="flex w-full rounded px-2.5 py-1.5 text-left text-muted-foreground hover:bg-accent">取消</button>
      </AnchoredPopover>
    </div>
  );
}
