import { Pin, Star } from "lucide-react";
import { toast } from "sonner";
import { isBotOwnedThread } from "../../../shared/contracts/botLifecycle";
import { AnchoredPopover } from "../../ui";
import type { SidebarThreadRecord } from "./SidebarSections";

export type {
  ChatActiveStore,
  PreparedProjectGroup,
  PreparedSidebarRow,
  SidebarThreadRecord,
} from "./SidebarSections";

export interface SidebarContextMenuState {
  nodeId: string;
  thread: SidebarThreadRecord;
  x: number;
  y: number;
}

export function SidebarThreadContextMenu({
  contextMenu,
  menuOnline,
  menuUnread,
  canDeleteThread,
  onClose,
  onBeginRename,
  onToggleFavorite,
  onTogglePin,
  onToggleUnread,
  onCopyThreadId,
  onArchive,
  onDelete,
}: {
  contextMenu: SidebarContextMenuState;
  menuOnline: boolean;
  menuUnread: boolean;
  canDeleteThread: boolean;
  onClose: () => void;
  onBeginRename: (nodeId: string, thread: SidebarThreadRecord) => void;
  onToggleFavorite: (nodeId: string, thread: SidebarThreadRecord) => void;
  onTogglePin: (nodeId: string, thread: SidebarThreadRecord) => void;
  onToggleUnread: (nodeId: string, thread: SidebarThreadRecord, nextUnread: boolean) => void;
  onCopyThreadId: (threadId: string) => Promise<void>;
  onArchive: (nodeId: string, thread: SidebarThreadRecord) => void;
  onDelete: (nodeId: string, thread: SidebarThreadRecord) => void;
}) {
  const { nodeId, thread, x, y } = contextMenu;
  const handoffRunning = thread.status === "running";
  return (
    <AnchoredPopover
      open={true}
      onClose={onClose}
      anchorPoint={{ x, y }}
      placement="bottom"
      align="start"
      gap={2}
      topSafeInset={40}
      avoidSidebar={false}
      role="menu"
      ariaLabel="对话快捷菜单"
      className="min-w-44 rounded-lg border bg-popover p-1 text-xs shadow-lg"
    >
      <button
        type="button"
        role="menuitem"
        disabled={!menuOnline}
        onClick={() => onBeginRename(nodeId, thread)}
        className="flex w-full items-center justify-between gap-3 rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
      >
        <span>重命名</span>
        <span className="text-[10px] text-muted-foreground">F2</span>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-favorite-btn"
        disabled={!menuOnline}
        onClick={() => {
          onClose();
          onToggleFavorite(nodeId, thread);
        }}
        className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
      >
        <Star size={12} className={thread.favorited ? "fill-current text-warn" : "text-muted-foreground"} />
        <span>{thread.favorited ? "取消收藏" : "收藏"}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-pin-btn"
        disabled={!menuOnline}
        onClick={() => {
          onClose();
          onTogglePin(nodeId, thread);
        }}
        className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
      >
        <Pin size={12} className={thread.pinned ? "fill-current text-primary" : "text-muted-foreground"} />
        <span>{thread.pinned ? "取消置顶" : "置顶"}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!menuOnline || thread.archived || handoffRunning}
        title={handoffRunning ? "本轮结束后才能交接" : "把这个对话交给另一个智能体接着做"}
        onClick={() => {
          onClose();
          window.dispatchEvent(new CustomEvent("syn:handoff-thread", { detail: { nodeId, thread } }));
        }}
        className="flex w-full items-center rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
      >
        换智能体
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!menuOnline}
        onClick={() => onToggleUnread(nodeId, thread, !menuUnread)}
        className="flex w-full items-center rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
      >
        {menuUnread ? "标为已读" : "标为未读"}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          void onCopyThreadId(thread.threadId).then(
            () => toast.success("已复制对话 ID"),
            () => toast.error("复制失败"),
          );
        }}
        className="flex w-full items-center rounded px-2.5 py-1.5 text-left hover:bg-accent"
      >
        复制对话 ID
      </button>
      {!isBotOwnedThread(thread) && (
        <button
          type="button"
          role="menuitem"
          disabled={!menuOnline}
          onClick={() => {
            onClose();
            onArchive(nodeId, thread);
          }}
          className="flex w-full items-center rounded px-2.5 py-1.5 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
        >
          归档
        </button>
      )}
      {canDeleteThread && (
        <button
          type="button"
          role="menuitem"
          disabled={!menuOnline || handoffRunning}
          title={handoffRunning ? "对话运行中，不能删除" : "删除并移入回收站（30 天内可恢复）"}
          onClick={() => {
            onClose();
            onDelete(nodeId, thread);
          }}
          className="flex w-full items-center justify-between gap-3 rounded px-2.5 py-1.5 text-left text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-45"
        >
          <span>删除</span>
          <span className="text-[10px] text-muted-foreground">移入回收站</span>
        </button>
      )}
    </AnchoredPopover>
  );
}
