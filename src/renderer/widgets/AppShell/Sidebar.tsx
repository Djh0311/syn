import { ProjectSettingsPopover } from "../ProjectSettingsPopover";
import type { ProjectRecord, ThreadRecord } from "../../../shared/protocol";
import { sidebarModelDefaults } from "./sidebarModelDefaults";
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEventHandler, type ReactNode } from "react";
import {
  AlertTriangle,
  Archive,
  Blocks,
  BookOpen,
  Bot,
  Clock,
  Gauge,
  Inbox,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Server,
  Settings,
} from "lucide-react";
import { useClock } from "../GavelModal";
import { toast } from "sonner";
import { useRenewals } from "../../store/useRenewals";
import { patchUiMeta, useUiMeta } from "../../store/uiMetaClient";
import { usePersistedState } from "../../store/persistedState";
import { groupFoldedDescendantsByRoot, isFoldedSubagent } from "./SubagentPanel";
import type { BotEditor } from "../BotEditorForm";
import { AppleSortable, reorderById } from "../../ui";
import { cn, Dot, EmptyState, isMacDesktop, ResizableHandle, useResizableWidth } from "../../ui";
import { TruncatedText } from "../../ui";
import { MacTrafficLights, useMacWindowState } from "../../ui";
import {
  orderWorkspaceProjects,
  RecentThreadsSection,
  WorkspaceProjectsSection,
  type ChatActiveStore,
  type PreparedProjectGroup,
  type PreparedSidebarRow,
  type SidebarThreadRecord,
} from "./SidebarSections";
import {
  SidebarThreadContextMenu,
  type SidebarContextMenuState,
} from "./SidebarThreadMenu";
import { collectProjectBotPlaceholders, mergeAndSortProjectItems } from "./SidebarProjectBotRow";
import { CompactThreadStrip } from "./CompactThreadStrip";
import { compareProjectThreadRows, compareRecentThreadRows, filterRecentSidebarRows } from "./sidebarThreadOrder";
import {
  usePageNode,
  useWorkbench,
  clearOptimisticArchiveTracking,
  connections,
  deleteThread,
  listAudit,
  markOptimisticArchiveInFlight,
  openBotChat,
  optimisticPatchThread,
  setOptimisticArchived,
  undoAudit,
  updateThread,
  errorLabel,
  selectThread,
  statusColor,
  statusLabel,
} from "../../store/workbenchStore";

export type ViewId =
  | "chat"
  | "bots"
  | "schedules"
  | "usage"
  | "archived"
  | "todo"
  | "capabilities"
  | "memory"
  | "ops"
  | "settings"
  | "audit"
  | "renewals"
  | "workflows"
  | "toolbox"
  | "mcp";
export type DialogName = "machine" | "project" | "thread";
export type SelectedSchedule = { nodeId: string; scheduleId: string };

/** One name per page: the sidebar label, the page title and every 「页面 → 标签」 pointer use exactly this text. */
export const viewNames: Record<ViewId, string> = {
  chat: "对话",
  bots: "助手",
  schedules: "定时",
  usage: "用量",
  archived: "归档",
  todo: "待办",
  capabilities: "资源",
  memory: "知识",
  ops: "设备与自动化",
  renewals: "续费",
  audit: "历史与撤销",
  settings: "设置",
  workflows: "工作流",
  toolbox: "工具箱",
  mcp: "MCP",
};
export const viewHints: Partial<Record<ViewId, string>> = {
  chat: "回到当前或草稿对话",
  bots: "持续陪伴、单次助手与讨论组列表",
  schedules: "跨节点定时任务与运行记录",
  usage: "算力与账号、独立分流、模型开关",
  archived: "查看、搜索并恢复已归档的对话与项目",
  todo: "需要你处理的异常与阻塞",
  capabilities: "MCP、工作流、续费与工具箱",
  memory: "知识库、我是谁与晨报",
  ops: "机器、服务、升级、备份、证书与定时任务",
  mcp: "管理外部工具（MCP）连接、授权与汇总地址",
  renewals: "域名、订阅等资产的到期与续费",
  workflows: "可复用的做事步骤，对话时按需开启",
  toolbox: "常用脚本与工具，一键运行或让 AI 调用",
  audit: "待你确认的高危操作、审计记录与回收站",
  settings: "外观、机器、智能体与偏好",
};
const allRailNav = [
  { v: "chat", i: MessagesSquare },
  { v: "bots", i: Bot },
  { v: "schedules", i: Clock },
  { v: "usage", i: Gauge },
  { v: "archived", i: Archive },
  { v: "todo", i: Inbox },
  { v: "capabilities", i: Blocks },
  { v: "memory", i: BookOpen },
  { v: "ops", i: Server },
] as const;
type RailNavId = (typeof allRailNav)[number]["v"];
const TOP_FIXED_RAIL_IDS: readonly RailNavId[] = ["chat", "bots", "schedules", "usage", "archived"];
const BOTTOM_RAIL_IDS: readonly RailNavId[] = ["todo", "capabilities", "memory", "ops"];
const DEFAULT_RAIL_ORDER: RailNavId[] = allRailNav.map((item) => item.v);
const railNavById = new Map<RailNavId, (typeof allRailNav)[number]>(allRailNav.map((item) => [item.v, item]));

export function normalizeRailOrder(raw: unknown): RailNavId[] {
  const bottomValid = new Set<string>(BOTTOM_RAIL_IDS);
  const bottomPicked: RailNavId[] = [];
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === "string" && bottomValid.has(id) && !bottomPicked.includes(id as RailNavId)) {
        bottomPicked.push(id as RailNavId);
      }
    }
  }
  for (const id of BOTTOM_RAIL_IDS) {
    if (!bottomPicked.includes(id)) bottomPicked.push(id);
  }
  return [...TOP_FIXED_RAIL_IDS, ...bottomPicked];
}

export function reorderRailIds(order: readonly RailNavId[], fromId: RailNavId, toId: RailNavId): RailNavId[] {
  if (fromId === toId) return [...order];
  if (TOP_FIXED_RAIL_IDS.includes(fromId) || TOP_FIXED_RAIL_IDS.includes(toId)) return [...order];
  const bottom = normalizeRailOrder(order).filter((id) => !TOP_FIXED_RAIL_IDS.includes(id));
  if (!bottom.includes(fromId) || !bottom.includes(toId)) return [...order];
  // reorderById 支持拖到首位与末位（旧实现 filter+splice 永远落不到最后一格）。
  return normalizeRailOrder(reorderById(bottom, fromId, toId));
}
const railCaptions: Partial<Record<ViewId, string>> = {
  chat: "对话",
  bots: "助手",
  schedules: "定时",
  usage: "用量",
  archived: "归档",
  todo: "待办",
  capabilities: "资源",
  memory: "知识",
  ops: "设备",
  settings: "设置",
};

export const isMac = () =>
  /mac|darwin/.test((globalThis.window?.synDesktop?.platform ?? globalThis.navigator?.platform ?? "").toLowerCase());
export const modKey = () => (isMac() ? "⌘" : "Ctrl+");

function readCollapsed() {
  try {
    return localStorage.getItem("syn-sidebar-collapsed") === "true";
  } catch {
    return false;
  }
}

function collectOptimisticDescendantIds(
  threads: readonly ThreadRecord[] | undefined,
  rootId: string,
): string[] {
  if (!threads?.length) return [];
  const root = threads.find((t) => t.threadId === rootId);
  if (root && (root.originKind === "bot" || Boolean(root.botId))) return [];
  const visited = new Set<string>([rootId]);
  const queue = [rootId];
  const descendants: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const candidate of threads) {
      if (visited.has(candidate.threadId)) continue;
      if (candidate.archived || candidate.originKind === "bot" || Boolean(candidate.botId)) continue;
      if (candidate.parentThreadId !== current) continue;
      visited.add(candidate.threadId);
      descendants.push(candidate.threadId);
      queue.push(candidate.threadId);
    }
  }
  return descendants;
}

async function undoThreadArchiveCascade(
  nodeId: string,
  threadId: string,
  preferredAuditId?: string,
): Promise<void> {
  const records = await listAudit(nodeId).catch((err) => {
    console.warn("[Sidebar] listAudit before archive undo failed:", err);
    return undefined;
  });
  const matched =
    records?.find(
      (r) =>
        r.status === "ok" &&
        r.undoable &&
        r.undoSpec?.kind === "thread-unarchive" &&
        r.undoSpec.threadId === threadId &&
        (!preferredAuditId || r.auditId === preferredAuditId),
    ) ??
    records?.find(
      (r) =>
        r.status === "ok" &&
        r.undoable &&
        r.undoSpec?.kind === "thread-unarchive" &&
        r.undoSpec.threadId === threadId,
    );
  const auditId = matched?.auditId ?? preferredAuditId;
  if (auditId) {
    await undoAudit(nodeId, auditId);
    return;
  }
  await updateThread(nodeId, threadId, { archived: false });
}

export function Sidebar({
  view,
  setView,
  openDialog,
  openSearch,
  onNewChat,
  onOpenQuota,
  quotaOpen,
  botRunning,
  collapsed: collapsedProp,
  sidebarLimit,
  compactBrowserStrip = false, onExitBrowserExpanded,
  onCollapsedChange,
  // selectedSchedule / onSelectBot / onSelectSchedule / botEditorTrigger 保留在类型上供旧调用方兼容，
  // 实际由 App 注入的 botSidebarPane / scheduleSidebarPane 消费。
  unreadKeys,
  chatAlertCount = 0,
  todoAlertCount,
  onOpenTrash,
  botSidebarPane,
  scheduleSidebarPane,
}: {
  view: ViewId;
  setView: (v: ViewId) => void;
  theme?: string;
  toggleTheme?: () => void;
  openDialog: (d: DialogName) => void;
  openSearch?: () => void;
  onNewChat: (target?: { nodeId?: string; projectId?: string }) => void;
  quotaOpen?: boolean;
  onOpenQuota?: () => void;
  botOpen?: boolean;
  toggleBot?: () => void;
  botRunning?: boolean;
  collapsed?: boolean;
  sidebarLimit?: number;
  compactBrowserStrip?: boolean; onExitBrowserExpanded?: () => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  selectedSchedule?: SelectedSchedule;
  onSelectBot?: (nodeId: string, botId: string) => void;
  onSelectSchedule?: (nodeId: string, scheduleId: string) => void;
  botEditorTrigger?: { seq: number; editor: BotEditor };
  unreadKeys?: ReadonlySet<string>;
  chatAlertCount?: number;
  todoAlertCount?: number;
  onOpenTrash?: () => void;
  /** 助手列表窗格（features 层由 App 注入；widgets 不得反向依赖 features）。 */
  botSidebarPane?: ReactNode;
  /** 定时任务列表窗格（features 层由 App 注入）。 */
  scheduleSidebarPane?: ReactNode;
}) {
  const [internalCollapsed, setInternalCollapsed] = useState(readCollapsed);
  const collapsed = collapsedProp ?? internalCollapsed;
  const [sidebarFullRows, setSidebarFullRows] = useState(!collapsed);
  useEffect(() => {
    if (collapsed || sidebarFullRows) return;
    const raf = requestAnimationFrame(() => startTransition(() => setSidebarFullRows(true)));
    return () => cancelAnimationFrame(raf);
  }, [collapsed, sidebarFullRows]);
  function setCollapsed(next: boolean) {
    setInternalCollapsed(next);
    onCollapsedChange?.(next);
    try {
      localStorage.setItem("syn-sidebar-collapsed", String(next));
    } catch {
      /* Keep the in-memory state. */
    }
  }
  const width = useResizableWidth("syn-sidebar-width", 256, 232, 420, sidebarLimit);
  const [settings, setSettings] = useState<{
    nodeId: string;
    project: ProjectRecord;
    anchorRect: { top: number; left: number; bottom: number; right: number };
  }>();
  const nodesMap = useWorkbench((s) => s.nodes);
  const optimisticArchivedIds = useWorkbench((s) => s.optimisticArchivedIds);
  const nodes = useMemo(() => Object.values(nodesMap), [nodesMap]);
  const [folded, setFolded] = usePersistedState<Record<string, boolean>>("syn-ui:sidebar-folded-projects", {});
  const [recentExpanded, setRecentExpanded] = usePersistedState<boolean>("syn-ui:sidebar-recent-expanded", false);
  const [projectOrder, setProjectOrder] = usePersistedState<string[]>(
    "syn-ui:workspace-project-order",
    [],
    (v): v is string[] => Array.isArray(v) && v.every((item) => typeof item === "string"),
  );
  const macWindowState = useMacWindowState();
  const showMacTrafficLights = isMacDesktop() && !macWindowState.isFullScreen;
  const pending = nodes.filter((n) => n.status === "online").flatMap((n) => n.snapshot?.pendingGavels ?? []);
  const now = useClock(pending.length > 0);
  const minuteNow = useClock(true, 60_000);
  const pendingCount = pending.filter((t) => t.expiresAt > now).length;
  const renewalsData = useRenewals(usePageNode())?.data;
  const redCount = renewalsData
    ? renewalsData.items.filter((i) => i.method !== "永久免费" && i.alertLevel === "red").length
    : 0;
  const uiMeta = useUiMeta(nodes.filter((n) => n.status === "online").map((n) => n.config.nodeId));
  const [contextMenu, setContextMenu] = useState<SidebarContextMenuState | null>(null);
  const pinFavSeqRef = useRef<Map<string, number>>(new Map());
  const [renaming, setRenaming] = useState<{
    nodeId: string;
    threadId: string;
    value: string;
    original: string;
  } | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const submittingRenameRef = useRef(false);
  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;
  const setViewRef = useRef(setView);
  setViewRef.current = setView;
  const onNewChatRef = useRef(onNewChat);
  onNewChatRef.current = onNewChat;
  const chatActiveStore = useMemo<ChatActiveStore>(() => {
    let active = view === "chat";
    const listeners = new Set<() => void>();
    return {
      get: () => active,
      set: (next: boolean) => {
        if (active === next) return;
        active = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }, []);
  useLayoutEffect(() => {
    chatActiveStore.set(view === "chat");
  }, [view, chatActiveStore]);
  useEffect(() => {
    if (!collapsed || compactBrowserStrip) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest("#workbench-sidebar")) active.blur();
  }, [collapsed, compactBrowserStrip]);
  const archivingSetRef = useRef<Set<string>>(new Set());
  const newChatPulseSeq = useWorkbench((s) => s.newChatPulseSeq);
  const [newChatPulse, setNewChatPulse] = useState(false);

  useEffect(() => {
    if (!newChatPulseSeq) return;
    setNewChatPulse(true);
    const timer = setTimeout(() => setNewChatPulse(false), 420);
    return () => clearTimeout(timer);
  }, [newChatPulseSeq]);

  useEffect(() => {
    if (!renaming) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renaming?.nodeId, renaming?.threadId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "F2" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || e.keyCode === 229) return;
      const { selected: curSelected, draftChat: curDraft, draftBotChat: curBotDraft } = useWorkbench.getState();
      if (collapsed || view === "bots" || view === "schedules" || !curSelected || curDraft || curBotDraft || renaming) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        (active.matches("input, textarea, select, [contenteditable='true']") ||
          Boolean(active.closest(".xterm, [data-terminal-pane], .monaco-editor, .cm-editor, [data-code-editor]")))
      ) {
        return;
      }
      const node = nodes.find((n) => n.config.nodeId === curSelected.nodeId);
      const thread = node?.snapshot?.threads.find((t) => t.threadId === curSelected.threadId);
      if (!node || node.status !== "online" || !thread || thread.archived) return;
      e.preventDefault();
      beginRename(node.config.nodeId, thread);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [collapsed, view, renaming, nodes]);

  const computedBotRunning =
    botRunning ??
    nodes.some(
      (n) =>
        n.status === "online" &&
        n.snapshot?.threads.some((t) => !!t.botId && t.originKind !== "room" && (t.status === "running" || t.status === "waiting_approval")),
    );

  const openConv = useCallback((nodeId: string, threadId: string) => {
    setViewRef.current("chat");
    void selectThread(nodeId, threadId);
  }, []);
  const openProjectBot = useCallback((nodeId: string, botId: string) => {
    setViewRef.current("chat");
    void openBotChat(nodeId, botId, { targetView: "chat" });
  }, []);
  const handleNewChatForProject = useCallback((target: { nodeId: string; projectId: string }) => {
    onNewChatRef.current(target);
  }, []);
  function go(v: ViewId) {
    setView(v);
  }
  const beginRename = useCallback((nodeId: string, thread: ThreadRecord) => {
    submittingRenameRef.current = false;
    setContextMenu(null);
    setRenaming({ nodeId, threadId: thread.threadId, value: thread.title, original: thread.title });
  }, []);
  const cancelRename = useCallback(() => setRenaming(null), []);
  const handleRenameChange = useCallback((value: string) => {
    setRenaming((r) => (r ? { ...r, value } : r));
  }, []);
  const commitRename = useCallback(async () => {
    const current = renamingRef.current;
    if (!current || submittingRenameRef.current) return;
    const nextTitle = current.value.trim();
    if (!nextTitle || nextTitle === current.original) {
      setRenaming(null);
      return;
    }
    submittingRenameRef.current = true;
    setRenaming(null);
    try {
      await updateThread(current.nodeId, current.threadId, { title: nextTitle });
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      submittingRenameRef.current = false;
    }
  }, []);
  const triggerCommitRename = useCallback(() => {
    void commitRename();
  }, [commitRename]);
  const openContextMenu = useCallback((nodeId: string, thread: SidebarThreadRecord, x: number, y: number) => {
    setContextMenu({ nodeId, thread, x, y });
  }, []);
  const togglePinned = useCallback((nodeId: string, thread: SidebarThreadRecord) => {
    const key = `${nodeId}:${thread.threadId}:pinned`;
    const seq = (pinFavSeqRef.current.get(key) ?? 0) + 1;
    pinFavSeqRef.current.set(key, seq);
    const nextPinned = !Boolean(thread.pinned);
    const before = optimisticPatchThread(nodeId, thread.threadId, {
      pinned: nextPinned,
      pinnedAt: nextPinned ? new Date().toISOString() : null,
    });
    void updateThread(nodeId, thread.threadId, { pinned: nextPinned }).catch((e) => {
      if (pinFavSeqRef.current.get(key) === seq && before) {
        optimisticPatchThread(nodeId, thread.threadId, {
          pinned: before.pinned,
          pinnedAt: before.pinnedAt,
        });
      }
      toast.error(errorLabel(e));
    });
  }, []);
  const toggleFavorited = useCallback((nodeId: string, thread: SidebarThreadRecord) => {
    const key = `${nodeId}:${thread.threadId}:favorited`;
    const seq = (pinFavSeqRef.current.get(key) ?? 0) + 1;
    pinFavSeqRef.current.set(key, seq);
    const nextFavorited = !Boolean(thread.favorited);
    const before = optimisticPatchThread(nodeId, thread.threadId, {
      favorited: nextFavorited,
      favoritedAt: nextFavorited ? new Date().toISOString() : null,
    });
    void updateThread(nodeId, thread.threadId, { favorited: nextFavorited }).catch((e) => {
      if (pinFavSeqRef.current.get(key) === seq && before) {
        optimisticPatchThread(nodeId, thread.threadId, {
          favorited: before.favorited,
          favoritedAt: before.favoritedAt,
        });
      }
      toast.error(errorLabel(e));
    });
  }, []);
  const toggleUnread = useCallback((nodeId: string, thread: SidebarThreadRecord, nextUnread: boolean) => {
    setContextMenu(null);
    void patchUiMeta(nodeId, thread.threadId, { unread: nextUnread }).catch((e) => toast.error(errorLabel(e)));
  }, []);
  const archiveDirectly = useCallback((nodeId: string, thread: ThreadRecord) => {
    const key = `${nodeId}:${thread.threadId}`;
    if (archivingSetRef.current.has(key)) return;
    archivingSetRef.current.add(key);
    const snap = useWorkbench.getState().nodes[nodeId]?.snapshot;
    const descendantIds = collectOptimisticDescendantIds(snap?.threads, thread.threadId);
    const optimisticIds = [thread.threadId, ...descendantIds];
    for (const tid of optimisticIds) {
      setOptimisticArchived(nodeId, tid, true);
    }
    markOptimisticArchiveInFlight(nodeId, thread.threadId, descendantIds, true);
    const prevAuditId = connections.get(nodeId)?.client.lastReceipt?.auditId ?? null;
    void updateThread(nodeId, thread.threadId, { archived: true })
      .then(() => {
        markOptimisticArchiveInFlight(nodeId, thread.threadId, descendantIds, false);
        const receipt = connections.get(nodeId)?.client.lastReceipt;
        const capturedAuditId =
          receipt && receipt.undoable && receipt.auditId !== prevAuditId ? receipt.auditId : undefined;
        toast.success(`已归档「${thread.title}」`, {
          description: "可在「已归档」页随时查看或恢复",
          action: {
            label: "撤销",
            onClick: () => {
              clearOptimisticArchiveTracking(nodeId, optimisticIds);
              for (const tid of optimisticIds) {
                setOptimisticArchived(nodeId, tid, false);
              }
              void undoThreadArchiveCascade(nodeId, thread.threadId, capturedAuditId)
                .then(() => toast.success(`「${thread.title}」已移回对话列表`))
                .catch((e) => toast.error(errorLabel(e)));
            },
          },
        });
      })
      .catch((e) => {
        clearOptimisticArchiveTracking(nodeId, optimisticIds);
        for (const tid of optimisticIds) {
          setOptimisticArchived(nodeId, tid, false);
        }
        toast.error(errorLabel(e));
      })
      .finally(() => {
        archivingSetRef.current.delete(key);
      });
  }, []);
  const deleteDirectly = useCallback((nodeId: string, thread: ThreadRecord) => {
    void deleteThread(nodeId, thread.threadId)
      .then(() => {
        toast.success(`已移入回收站「${thread.title}」`, {
          description: "30 天内可在「历史与撤销 → 回收站」恢复",
          action: {
            label: "去回收站",
            onClick: () => {
              if (onOpenTrash) onOpenTrash();
              else window.dispatchEvent(new CustomEvent("syn:open-trash"));
            },
          },
        });
      })
      .catch((e) => toast.error(errorLabel(e)));
  }, [onOpenTrash]);

  const troubled = nodes.filter((n) => n.status !== "online");
  const multiNode = nodes.length > 1;
  const railCaptionClass = "mt-0.5 text-[10px] leading-none tracking-tight";
  const railButtonBase =
    "relative flex w-11 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 transition-colors";
  const railBtnClass = cn(
    railButtonBase,
    "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
  );
  const countBadge = (count: number) =>
    count > 0 && (
      <span
        aria-hidden
        className="num absolute right-0.5 top-0.5 min-w-3.5 rounded-full bg-destructive px-1 text-center text-[9px] leading-3.5 text-white"
      >
        {count > 99 ? "99+" : count}
      </span>
    );
  const effectiveTodoCount = todoAlertCount ?? pendingCount;
  const badgeFor = (v: ViewId) => (v === "chat" ? chatAlertCount : v === "todo" ? effectiveTodoCount : v === "capabilities" ? redCount : 0);
  const badgeText = (v: ViewId) =>
    v === "chat" && chatAlertCount
      ? `${chatAlertCount} 项对话阻塞`
      : v === "todo" && effectiveTodoCount
        ? `${effectiveTodoCount} 项待处理`
        : v === "capabilities" && redCount
          ? `${redCount} 项即将到期`
          : "";
  const activeRailClass =
    "bg-card !text-foreground shadow-xs before:pointer-events-none before:absolute before:-left-1.5 before:bottom-1 before:top-1 before:w-[3px] before:rounded-full before:bg-primary";
  const isNavActive = (v: ViewId) =>
    view === v || (v === "capabilities" && (view === "workflows" || view === "toolbox" || view === "mcp" || view === "renewals"));
  const [rawRailOrder, setRawRailOrder] = usePersistedState<RailNavId[]>(
    "syn-ui:rail-nav-order",
    DEFAULT_RAIL_ORDER,
    (v): v is RailNavId[] => Array.isArray(v),
  );
  const railOrder = normalizeRailOrder(rawRailOrder);
  const bottomRailOrder = railOrder.filter((id) => !TOP_FIXED_RAIL_IDS.includes(id));
  const getRailId = useCallback((id: RailNavId) => id, []);

  // 只透传指针激活：键盘 Enter/Space 仍走按钮本身的点击（dnd-kit 键盘激活会吞掉回车导航）。
  const navButton = (t: (typeof allRailNav)[number], handleProps: Record<string, unknown> = {}) => {
    const name = viewNames[t.v];
    const isFixedTop = TOP_FIXED_RAIL_IDS.includes(t.v);
    const tip = [name, viewHints[t.v], badgeText(t.v), !isFixedTop && "可拖动调整顺序"].filter(Boolean).join(" · ");
    const active = isNavActive(t.v);
    const onPointerDown = handleProps.onPointerDown as PointerEventHandler<HTMLButtonElement> | undefined;
    return (
      <button
        key={t.v}
        type="button"
        draggable={false}
        data-rail-nav-id={t.v}
        title={tip}
        aria-label={name}
        aria-current={active ? "page" : undefined}
        aria-description={badgeText(t.v) || undefined}
        onClick={() => go(t.v)}
        onPointerDown={isFixedTop ? undefined : onPointerDown}
        className={cn(railBtnClass, active && activeRailClass)}
      >
        <t.i size={16} />
        <span aria-hidden="true" className={railCaptionClass}>
          {railCaptions[t.v]}
        </span>
        {t.v === "bots" && computedBotRunning && (
          <span aria-hidden className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary animate-pulse syn-pulse-fast" />
        )}
        {countBadge(badgeFor(t.v))}
      </button>
    );
  };
  const projectCount = nodes.reduce((n, node) => n + (node.snapshot?.projects.filter((p) => !p.isSystem).length ?? 0), 0);
  const mod = modKey();
  const showBotList = view === "bots";
  const showScheduleList = view === "schedules";
  const preparedBase = useMemo(() => {
    if (!compactBrowserStrip && (showBotList || showScheduleList)) return { groups: [] as PreparedProjectGroup[], recent: [] as PreparedSidebarRow[] };
    const groups: PreparedProjectGroup[] = [];
    const recent: PreparedSidebarRow[] = [];
    for (const node of nodes) {
      const snap = node.snapshot;
      if (!snap) continue;
      const nodeId = node.config.nodeId;
      const nodeOnline = node.status === "online";
      const defaultModelByEntry = sidebarModelDefaults(snap.entries);
      const { visibleParentIds, descendantsByRoot } = groupFoldedDescendantsByRoot(snap.threads, snap.projects);
      const projectMap = new Map<string, ProjectRecord>();
      for (const p of snap.projects) projectMap.set(p.projectId, p);
      const pendingApprovalThreadIds = new Set<string>();
      for (const approval of snap.pendingApprovals ?? []) pendingApprovalThreadIds.add(approval.threadId);
      const rowsByProject = new Map<string, PreparedSidebarRow[]>();
      const allThreadsByProject = new Map<string, ThreadRecord[]>();
      for (const t of snap.threads) {
        let projThreads = allThreadsByProject.get(t.projectId);
        if (!projThreads) {
          projThreads = [];
          allThreadsByProject.set(t.projectId, projThreads);
        }
        projThreads.push(t);
        if (t.archived || t.originKind === "room" || isFoldedSubagent(t, visibleParentIds)) continue;
        const proj = projectMap.get(t.projectId);
        if (!proj || proj.isSystem) continue;
        if (proj.archived && t.status !== "running" && t.status !== "waiting_approval") continue;
        const children = descendantsByRoot.get(t.threadId) ?? [];
        let list = rowsByProject.get(t.projectId);
        if (!list) {
          list = [];
          rowsByProject.set(t.projectId, list);
        }
        const row: PreparedSidebarRow = {
          nodeId,
          nodeOnline,
          t,
          defaultModelByEntry,
          threadKey: JSON.stringify([nodeId, t.threadId]),
          outcome: snap.threadRuntimeByThread?.[t.threadId]?.lastOutcome,
          childRunning: children.some(child => child.status === "running"),
          hasPendingApproval: pendingApprovalThreadIds.has(t.threadId)
            || children.some(child => child.waitingQuestion || child.status === "waiting_approval" || pendingApprovalThreadIds.has(child.threadId)),
        };
        list.push(row);
        recent.push(row);
      }
      for (const p of snap.projects) {
        if (p.isSystem) continue;
        const list = rowsByProject.get(p.projectId) ?? [];
        if (p.archived && !list.length) continue;
        list.sort(compareProjectThreadRows);
        groups.push({
          key: nodeId + "/" + p.projectId,
          nodeId,
          nodeLabel: node.config.label,
          nodeOsKind: snap.machine?.osKind,
          nodeOnline,
          project: p,
          color: collapsedProjectColor(allThreadsByProject.get(p.projectId) ?? []),
          rows: list,
          projectBots: snap.bots,
        });
      }
    }
    recent.sort(compareRecentThreadRows);
    return { groups, recent };
  }, [nodes, compactBrowserStrip, showBotList, showScheduleList]);

  const { preparedProjects, recentRows, stripRows } = useMemo(() => {
    if (!compactBrowserStrip && (showBotList || showScheduleList)) {
      return { preparedProjects: [] as PreparedProjectGroup[], recentRows: [] as PreparedSidebarRow[], stripRows: [] as PreparedSidebarRow[] };
    }
    const hasOptimistic = Object.values(optimisticArchivedIds).some(Boolean);
    const isHidden = (row: PreparedSidebarRow) => Boolean(optimisticArchivedIds[`${row.nodeId}:${row.t.threadId}`]);
    const recent = hasOptimistic ? preparedBase.recent.filter((row) => !isHidden(row)) : preparedBase.recent;
    const groups: PreparedProjectGroup[] = [];
    for (const g of preparedBase.groups) {
      const filteredRows = hasOptimistic && g.rows.some(isHidden) ? g.rows.filter((row) => !isHidden(row)) : g.rows;
      if (g.project.archived && !filteredRows.length) continue;
      const bots = collectProjectBotPlaceholders(g.nodeId, g.nodeOnline, g.project, g.projectBots, filteredRows.map((r) => r.t));
      const items = mergeAndSortProjectItems(filteredRows, bots);
      groups.push({ ...g, rows: filteredRows, items });
    }
    return { preparedProjects: groups, recentRows: filterRecentSidebarRows(recent, minuteNow), stripRows: recent };
  }, [preparedBase, optimisticArchivedIds, compactBrowserStrip, showBotList, showScheduleList, minuteNow]);

  const rowActions = useMemo(
    () => ({
      chatActiveStore,
      uiMeta,
      unreadKeys,
      renaming,
      minuteNow,
      renameInputRef,
      submittingRenameRef,
      onOpen: openConv,
      onOpenProjectBot: openProjectBot,
      onTogglePin: togglePinned,
      onToggleFavorite: toggleFavorited,
      onArchive: archiveDirectly,
      onBeginRename: beginRename,
      onContextMenu: openContextMenu,
      onRenameChange: handleRenameChange,
      onCommitRename: triggerCommitRename,
      onCancelRename: cancelRename,
    }),
    [
      chatActiveStore,
      uiMeta,
      unreadKeys,
      renaming,
      minuteNow,
      openConv,
      openProjectBot,
      togglePinned,
      toggleFavorited,
      archiveDirectly,
      beginRename,
      openContextMenu,
      handleRenameChange,
      triggerCommitRename,
      cancelRename,
    ],
  );

  const handleToggleFold = useCallback(
    (key: string) => setFolded((current) => ({ ...current, [key]: !current[key] })),
    [setFolded],
  );

  const handleOpenProjectSettings = useCallback(
    (
      nodeId: string,
      project: ProjectRecord,
      anchorRect: { top: number; left: number; bottom: number; right: number },
    ) => setSettings({ nodeId, project, anchorRect }),
    [],
  );

  const handleNewProject = useCallback(() => openDialog("project"), [openDialog]);

  const orderedProjects = useMemo(
    () => orderWorkspaceProjects(preparedProjects, projectOrder),
    [preparedProjects, projectOrder],
  );

  const visibleProjects = useMemo(() => {
    if (sidebarFullRows) return orderedProjects;
    let remaining = 24;
    const sliced: PreparedProjectGroup[] = [];
    for (const group of orderedProjects) {
      const list = group.items ?? group.rows.map((row) => ({ kind: "thread" as const, row }));
      if (remaining <= 0) {
        sliced.push(list.length ? { ...group, rows: [], items: [] } : group);
      } else if (list.length <= remaining) {
        sliced.push(group);
        remaining -= list.length;
      } else {
        const slicedItems = list.slice(0, remaining);
        sliced.push({ ...group, rows: slicedItems.flatMap((it) => (it.kind === "thread" ? [it.row] : [])), items: slicedItems });
        remaining = 0;
      }
    }
    return sliced;
  }, [orderedProjects, sidebarFullRows]);

  const renderedSections = useMemo(
    () => (
      <>
        <RecentThreadsSection
          rows={recentRows}
          expanded={recentExpanded}
          onToggleExpanded={() => setRecentExpanded((v) => !v)}
          rowActions={rowActions}
        />
        {(nodes.length > 0 || visibleProjects.length > 0) && (
          <WorkspaceProjectsSection
            groups={visibleProjects}
            folded={folded}
            multiNode={multiNode}
            onToggleFold={handleToggleFold}
            onReorderProjects={setProjectOrder}
            onOpenProjectSettings={handleOpenProjectSettings}
            onNewChatForProject={handleNewChatForProject}
            onNewProject={handleNewProject}
            rowActions={rowActions}
          />
        )}
      </>
    ),
    [
      recentRows,
      recentExpanded,
      setRecentExpanded,
      rowActions,
      nodes.length,
      visibleProjects,
      folded,
      multiNode,
      handleToggleFold,
      setProjectOrder,
      handleOpenProjectSettings,
      handleNewChatForProject,
      handleNewProject,
    ],
  );

  return (
    <>
      {/* Layer 1: Persistent 56px Icon Rail */}
      <div
        data-testid="icon-rail"
        aria-label="主导航栏"
        className="flex h-full w-14 shrink-0 flex-col items-center bg-sidebar"
      >
        {showMacTrafficLights && (
          <div
            data-testid="icon-rail-traffic-slot"
            className="app-drag flex h-9 w-full shrink-0 items-center justify-center px-1 pt-1"
          >
            <MacTrafficLights windowState={macWindowState} />
          </div>
        )}
        <nav
          aria-label="页面导航"
          className={cn(
            "app-drag flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto px-1.5 pb-1.5",
            showMacTrafficLights ? "pt-1" : "pt-2.5",
          )}
        >
          {TOP_FIXED_RAIL_IDS.map((id) => {
            const item = railNavById.get(id);
            return item ? navButton(item) : null;
          })}
          <div className="my-1 h-px w-6 shrink-0 bg-border/60" aria-hidden="true" />
          <AppleSortable
            items={bottomRailOrder}
            getId={getRailId}
            dragHandleOnly
            className="w-full items-center gap-0.5"
            onReorder={(_next, activeId, overId) => {
              if (!railNavById.has(activeId as RailNavId) || !railNavById.has(overId as RailNavId)) return;
              setRawRailOrder(reorderRailIds(railOrder, activeId as RailNavId, overId as RailNavId));
            }}
            renderItem={(id, ctx) => {
              const item = railNavById.get(id);
              return item ? navButton(item, ctx.handleProps) : null;
            }}
            renderOverlay={(id) => {
              const item = railNavById.get(id);
              if (!item) return null;
              return (
                <div className={cn(railButtonBase, "bg-card text-foreground shadow-md")}>
                  <item.i size={16} />
                  <span aria-hidden="true" className={railCaptionClass}>{railCaptions[item.v]}</span>
                </div>
              );
            }}
          />
        </nav>

        <div className="flex w-full shrink-0 flex-col items-center gap-0.5 pb-2.5 pt-1">
          {troubled.length > 0 && (
            <button
              type="button"
              data-testid="sidebar-machine-alert"
              aria-label="机器连接异常"
              title={
                troubled.length === 1
                  ? `${troubled[0].config.label} ${statusLabel[troubled[0].status]} · 点击查看并重连`
                  : `${troubled.length} 台机器连接异常 · 点击查看并重连`
              }
              onClick={() => openDialog("machine")}
              className={cn(railButtonBase, "text-warn hover:bg-warn/15")}
            >
              <AlertTriangle size={15} />
              <span aria-hidden="true" className={railCaptionClass}>
                异常
              </span>
              <Dot c={statusColor[troubled[0].status]} className="absolute right-1.5 top-1.5 ring-1 ring-sidebar" />
            </button>
          )}

          <button
            type="button"
            title={[viewNames.settings, viewHints.settings].filter(Boolean).join(" · ")}
            aria-label={viewNames.settings}
            aria-current={view === "settings" ? "page" : undefined}
            onClick={() => go("settings")}
            className={cn(railBtnClass, view === "settings" && activeRailClass)}
          >
            <Settings size={16} />
            <span aria-hidden="true" className={railCaptionClass}>
              设置
            </span>
          </button>

          {!compactBrowserStrip && (collapsed || showBotList || showScheduleList) && (
            <button
              type="button"
              onClick={() => setCollapsed(!collapsed)}
              title={`${collapsed ? "展开侧栏" : "收起侧栏"}（${mod}B）`}
              aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
              aria-expanded={!collapsed}
              aria-controls="workbench-sidebar"
              className={railBtnClass}
            >
              {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
              <span aria-hidden="true" className={railCaptionClass}>
                {collapsed ? "展开" : "收起"}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Layer 2: Collapsible List Pane (Conversation List, Bot List, or Schedule List) */}
      <aside
        id="workbench-sidebar"
        aria-label={showBotList ? "助手列表" : showScheduleList ? "定时任务列表" : "对话列表"}
        hidden={collapsed && !compactBrowserStrip}
        aria-hidden={collapsed && !compactBrowserStrip ? true : undefined}
        onFocusCapture={(e) => {
          if (collapsed && !compactBrowserStrip && e.target instanceof HTMLElement) e.target.blur();
        }}
        className={cn(
          "relative flex h-full max-w-[35vw] shrink-0 flex-col bg-sidebar",
          compactBrowserStrip && "w-[140px]",
        )}
        style={compactBrowserStrip ? undefined : { width: width.width }}
      >
        {compactBrowserStrip && <CompactThreadStrip rows={stripRows} uiMeta={uiMeta} unreadKeys={unreadKeys} onSelectThread={openConv} onExitBrowserExpanded={onExitBrowserExpanded} />}
        {!collapsed && !compactBrowserStrip && (
          <ResizableHandle
            sizing={width}
            edge="right"
            label="拖动调整左侧栏宽度（会记住）"
            controls="workbench-sidebar"
          />
        )}
        <div
          hidden={compactBrowserStrip}
          className={compactBrowserStrip ? "hidden" : "flex min-h-0 flex-1 flex-col"}
          style={compactBrowserStrip ? undefined : { width: width.width, maxWidth: "35vw", contain: "layout style" }}
        >
        {settings && (() => {
          const node = nodes.find((n) => n.config.nodeId === settings.nodeId);
          const project = node?.snapshot?.projects.find((p) => p.projectId === settings.project.projectId) ?? settings.project;
          return (
            <ProjectSettingsPopover
              nodeId={settings.nodeId}
              project={project}
              anchorRect={settings.anchorRect}
              close={() => setSettings(undefined)}
            />
          );
        })()}

        {showBotList ? (
          botSidebarPane ?? null
        ) : showScheduleList ? (
          scheduleSidebarPane ?? null
        ) : (
          <>
            {/* Top action row: + 新建对话 + [收起侧栏] */}
            <div
              data-testid="sidebar-top-bar"
              className="app-drag flex shrink-0 items-center gap-1.5 px-2 pb-1.5 pt-2.5"
            >
              <button
                type="button"
                data-testid="sidebar-action-new-chat"
                data-pulse={newChatPulse ? "true" : undefined}
                title={`新建对话（${mod}N）`}
                aria-label="新建对话"
                onClick={() => onNewChat()}
                className={cn(
                  "app-no-drag flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-accent/70 px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent",
                  newChatPulse && "syn-new-chat-pulse bg-accent/90 ring-1 ring-primary/35",
                )}
              >
                <Plus size={14} className="shrink-0 text-primary" />
                <TruncatedText text="新建对话" />
              </button>
              <button
                type="button"
                data-testid="sidebar-collapse-btn"
                onClick={() => setCollapsed(true)}
                title={`收起侧栏（${mod}B）`}
                aria-label="收起侧栏"
                aria-expanded={!collapsed}
                aria-controls="workbench-sidebar"
                className="app-no-drag grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
              >
                <PanelLeftClose size={15} />
              </button>
            </div>

            {/* Recent & Workspace sections */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" style={{ contain: "strict", overflowAnchor: "none" }}>
              {!nodes.length ? (
                <EmptyState
                  title="还没有连接机器"
                  hint="连上一台机器后，就能在上面开对话、跑任务。"
                  action={
                    <button
                      type="button"
                      onClick={() => openDialog("machine")}
                      className="rounded-md hairline px-2.5 py-1 text-xs hover:bg-accent"
                    >
                      添加机器
                    </button>
                  }
                />
              ) : !projectCount && nodes.some((n) => n.status === "online") ? (
                <EmptyState
                  title="还没有项目"
                  hint="项目就是电脑上的一个文件夹，对话会在里面读写文件。"
                  action={
                    <button
                      type="button"
                      onClick={() => openDialog("project")}
                      className="rounded-md hairline px-2.5 py-1 text-xs hover:bg-accent"
                    >
                      添加项目
                    </button>
                  }
                />
              ) : null}
              {renderedSections}
            </div>
          </>
        )}

        {troubled.length > 0 && (
          <button
            type="button"
            onClick={() => openDialog("machine")}
            title="查看并重新连接机器"
            className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-xl bg-warn/10 px-2.5 py-1.5 text-left text-[11px] text-foreground/85 hover:bg-warn/15"
          >
            <Dot c={statusColor[troubled[0].status]} />
            <TruncatedText
              text={
                troubled.length === 1
                  ? `${troubled[0].config.label} ${statusLabel[troubled[0].status]}`
                  : `${troubled.length} 台机器连接异常`
              }
              className="min-w-0 flex-1"
            />
            <span className="shrink-0 text-muted-foreground">查看</span>
          </button>
        )}

        {contextMenu && (() => {
          const menuNode = nodes.find((n) => n.config.nodeId === contextMenu.nodeId);
          const liveThread =
            menuNode?.snapshot?.threads.find((t) => t.threadId === contextMenu.thread.threadId) ?? contextMenu.thread;
          const menuOnline = menuNode?.status === "online";
          const menuUnread = uiMeta[contextMenu.nodeId]?.[liveThread.threadId]?.unread === true;
          const menuProject = menuNode?.snapshot?.projects.find((p) => p.projectId === liveThread.projectId);
          const isSystemThread = Boolean(menuProject?.isSystem && !liveThread.botId && liveThread.originKind !== "bot");
          const canDeleteThread = !liveThread.botId && !isSystemThread;
          return (
            <SidebarThreadContextMenu
              contextMenu={{ ...contextMenu, thread: liveThread }}
              menuOnline={Boolean(menuOnline)}
              menuUnread={menuUnread}
              canDeleteThread={canDeleteThread}
              onClose={() => setContextMenu(null)}
              onBeginRename={beginRename}
              onToggleFavorite={toggleFavorited}
              onTogglePin={togglePinned}
              onToggleUnread={toggleUnread}
              onCopyThreadId={copyTextExact}
              onArchive={archiveDirectly}
              onDelete={deleteDirectly}
            />
          );
        })()}
        </div>
      </aside>
    </>
  );
}

export async function copyTextExact(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy unavailable");
  } finally {
    area.remove();
  }
}

export function collapsedProjectColor(threads: Pick<ThreadRecord, "status" | "archived">[]) {
  const active = threads.filter((t) => !t.archived);
  if (active.some((t) => ["error", "load_error"].includes(t.status))) return "bg-destructive";
  if (active.some((t) => t.status === "waiting_approval")) return "bg-warn";
  // 2026-12-16 本人原话（3ce38aed）：把绿色还给“做好了”，运行态统一改用蓝色动态态防误判已完工（旧：bg-ok animate-pulse）
  if (active.some((t) => t.status === "running")) return "bg-primary animate-pulse";
  return "bg-muted-foreground/35";
}
export function sortSidebarRows<T extends { node: { config: { nodeId: string } }; t: Pick<ThreadRecord, "threadId" | "lastActivityAt"> }>(
  rows: T[],
): T[] {
  return [...rows].sort((a, b) =>
    b.t.lastActivityAt > a.t.lastActivityAt
      ? 1
      : b.t.lastActivityAt < a.t.lastActivityAt
        ? -1
        : a.t.threadId > b.t.threadId
          ? 1
          : a.t.threadId < b.t.threadId
            ? -1
            : 0,
  );
}
export function snoozeTime(choice: "hours" | "morning" | "minutes", minutes = 0, now = Date.now()) {
  if (choice === "hours") return now + 7200000;
  if (choice === "minutes") {
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 525600) throw new Error("请输入 1 到 525600 之间的分钟数");
    return now + minutes * 60000;
  }
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}
