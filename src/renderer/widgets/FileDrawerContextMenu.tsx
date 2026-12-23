import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AlertTriangle,
  Clipboard,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { GitChangedFileEntry, ProjectFileSearchHit, ProjectGitStatusResponse } from "../../shared/contracts/projectFiles";
import { MAX_RAW_PREVIEW_BYTES, type ExtendedFilePreviewResponse } from "../../shared/fileLinkProtocol";
import { formatFileLineReference, type FileDiffResponse } from "../../shared/fileDiff";
import { formatBytes } from "../../shared/format";
import type { KernelSnapshot } from "../../shared/protocol";
import { loadFileRawBlob, resolveNodeMediaUrl, type NodeView } from "../store/workbenchStore";
import { AlertBanner, AnchoredPopover, Btn, Card, Modal, Tag, cn } from "../ui";
import type { RichTextContext } from "./ChatCore/MarkdownBody";
import { FileActions } from "./FileActions";
import {
  buildFileContextMenuItems,
  insertFileLineReference,
  renderGitStatusBadgeMeta,
  renewVideoPlayback,
  restoreVideoPlayback,
  type FileContextMenuActionId,
  type FileContextMenuItem,
  type FileContextMenuState,
  type FileContextTarget,
  type FileInlineEditState,
  type FilePlaybackSession,
  type PermanentDeleteConfirmState,
  type NodeFileTarget,
} from "./fileDrawerOps";

const MarkdownBody = lazy(() => import("./ChatCore/MarkdownBody"));

export const RichText = memo(function RichText({ text, ...context }: { text: string } & RichTextContext) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}>
      <MarkdownBody text={text} {...context} />
    </Suspense>
  );
});

const ACTION_ICONS: Record<FileContextMenuActionId, typeof FileText> = {
  "open-system": ExternalLink,
  reveal: FolderOpen,
  "open-dir": FolderOpen,
  "copy-item": Copy,
  "copy-path": Clipboard,
  rename: Pencil,
  trash: Trash2,
  "create-file": FilePlus,
  "create-dir": FolderPlus,
  paste: ClipboardPaste,
  "open-current-dir": FolderOpen,
  refresh: RefreshCw,
};

export interface FileDrawerContextMenuProps {
  readOnly?: boolean;
  menu: FileContextMenuState | null;
  isLocalDesktop: boolean;
  isWindows: boolean;
  nodeLabel: string;
  onClose: () => void;
  onAction: (actionId: FileContextMenuActionId) => void;
}

/** Flat, single-level context menu shared by tree, search results, git changes, and blank areas. */
export function FileDrawerContextMenu({
  menu,
  isLocalDesktop,
  isWindows,
  nodeLabel,
  readOnly,
  onClose,
  onAction,
}: FileDrawerContextMenuProps) {
  const items: FileContextMenuItem[] = menu
    ? buildFileContextMenuItems(menu.target, { isLocalDesktop, isWindows, nodeLabel, readOnly })
    : [];

  return (
    <AnchoredPopover
      open={Boolean(menu)}
      onClose={onClose}
      anchorPoint={menu?.point ?? null}
      placement="bottom"
      align="start"
      gap={2}
      role="menu"
      ariaLabel="文件操作菜单"
      dataTestId="file-context-menu"
      className="w-56 rounded-xl border bg-popover p-1 text-xs shadow-lg"
    >
      {items.map((item) => {
        const Icon = ACTION_ICONS[item.id] ?? FileText;
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-file-menu-item={item.id}
            aria-disabled={item.disabled ? "true" : undefined}
            title={item.title}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
              onAction(item.id);
            }}
            className={cn(
              "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors",
              item.danger
                ? "text-destructive hover:bg-destructive/10"
                : item.disabled
                  ? "text-muted-foreground/70 hover:bg-accent/50"
                  : "text-foreground hover:bg-accent",
            )}
          >
            <Icon size={13} className="shrink-0" />
            <span className="truncate">{item.label}</span>
            {item.badge && (
              <Tag className="ml-auto shrink-0 bg-muted px-1 py-0 text-[10px] text-muted-foreground">
                {item.badge}
              </Tag>
            )}
          </button>
        );
      })}
    </AnchoredPopover>
  );
}

export interface FileInlineEditorProps {
  edit: FileInlineEditState;
  depth?: number;
  onSubmit: (value: string) => Promise<void>;
  onCancel: () => void;
}

/** Inline text field for creating a file/folder or renaming an existing entry. */
export function FileInlineEditor({ edit, depth = 0, onSubmit, onCancel }: FileInlineEditorProps) {
  const initialValue = edit.kind === "rename" ? edit.name : "";
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (edit.kind === "rename") {
      const dotIdx = edit.isDir ? -1 : edit.name.lastIndexOf(".");
      if (dotIdx > 0) input.setSelectionRange(0, dotIdx);
      else input.select();
    }
  }, [edit]);

  async function commit() {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    try {
      await onSubmit(value);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  const isFolder = edit.kind === "create_dir" || (edit.kind === "rename" && edit.isDir);
  const placeholder =
    edit.kind === "create_file" ? "输入新文件名…" : edit.kind === "create_dir" ? "输入新文件夹名…" : "输入新名称…";

  return (
    <div
      style={{ paddingLeft: 8 + depth * 14 }}
      className="flex items-center gap-1.5 rounded-md bg-accent/60 py-0.5 pr-1.5"
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      {isFolder ? <Folder size={13} className="shrink-0 text-warn/80" /> : <FileText size={12} className="shrink-0 text-muted-foreground" />}
      <input
        ref={inputRef}
        type="text"
        value={value}
        disabled={busy}
        placeholder={placeholder}
        data-file-inline-input="true"
        data-testid={edit.kind === "rename" ? "file-inline-rename-input" : "file-inline-create-input"}
        aria-label={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            void commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        onBlur={() => {
          if (!submittingRef.current) onCancel();
        }}
        className="min-w-0 flex-1 rounded border border-ring bg-background px-1.5 py-0.5 font-mono text-[11.5px] text-foreground outline-none"
      />
    </div>
  );
}

export interface PermanentDeleteConfirmModalProps {
  target: PermanentDeleteConfirmState | null;
  isLocalDesktop: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

/** Explicit confirmation dialog required when OS trash is unavailable and deletion is permanent. */
export function PermanentDeleteConfirmModal({
  target,
  isLocalDesktop,
  onConfirm,
  onCancel,
}: PermanentDeleteConfirmModalProps) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!target) setBusy(false);
  }, [target]);

  return (
    <Modal
      open={Boolean(target)}
      onClose={onCancel}
      title="永久删除确认"
      footer={
        <>
          <Btn size="sm" variant="ghost" disabled={busy} onClick={onCancel}>取消</Btn>
          <Btn
            size="sm"
            variant="danger-solid"
            loading={busy}
            data-testid="file-permanent-delete-confirm"
            onClick={() => {
              setBusy(true);
              void onConfirm().finally(() => setBusy(false));
            }}
          >
            永久删除
          </Btn>
        </>
      }
    >
      {target && (
        <div data-testid="file-permanent-delete-modal" className="space-y-3 text-xs leading-relaxed">
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-destructive">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <div className="space-y-1">
              <p className="font-medium">此位置不支持移入回收站，确认后将永久删除且不可恢复</p>
              {target.reason && <p className="text-[11px] opacity-90">{target.reason}</p>}
            </div>
          </div>
          <div className="space-y-1 rounded-lg border bg-muted/40 px-3 py-2">
            <div className="text-[11px] text-muted-foreground">
              {target.isDir ? "目标文件夹" : "目标文件"}
              {!isLocalDesktop && ` · 来源机器：${target.nodeLabel}`}
            </div>
            <div className="break-all font-mono text-foreground">{target.relPath}</div>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Virtualized chunk wrapper for large directories, preserving keyboard focus order. */
export function DirectoryRows({ count, pinned, top, render }: {
  count: number; pinned: boolean; top: boolean; render: () => ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [nearby, setNearby] = useState(false);
  const supported = typeof IntersectionObserver !== "undefined";
  useEffect(() => {
    const row = host.current;
    if (!row || !supported || pinned) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setNearby(entry.isIntersecting || row.contains(document.activeElement));
    }, { root: row.closest(".overflow-auto"), rootMargin: "640px 0px" });
    observer.observe(row);
    return () => observer.disconnect();
  }, [pinned, supported]);
  const show = !supported || pinned || nearby;
  return (
    <div ref={host} className={top ? "space-y-0.5" : undefined} style={show ? undefined : { height: count * (top ? 25 : 23) }}>
      {show && render()}
    </div>
  );
}

export function FileSearchResults({
  searching,
  searchHits,
  searchTruncated,
  workspaceExpanded,
  selected,
  inlineEdit,
  onSelect,
  onContextMenu,
  onInlineSubmit,
  onInlineCancel,
}: {
  searching: boolean;
  searchHits: ProjectFileSearchHit[];
  searchTruncated: boolean;
  workspaceExpanded: boolean;
  selected: string;
  inlineEdit: FileInlineEditState | null;
  onSelect: (relPath: string) => void;
  onContextMenu: (target: FileContextTarget, e: ReactMouseEvent) => void;
  onInlineSubmit: (value: string) => Promise<void>;
  onInlineCancel: () => void;
}) {
  return (
    <div data-testid="file-search-results" className="space-y-1">
      <div className="flex items-center justify-between px-1 text-[10.5px] text-muted-foreground">
        <span>{searching ? "正在全项目检索…" : `全项目匹配 ${searchHits.length} 项${searchTruncated ? "+" : ""}`}</span>
      </div>
      {searchHits.map((hit) =>
        inlineEdit?.kind === "rename" && inlineEdit.source === "search" && inlineEdit.relPath === hit.relPath ? (
          <FileInlineEditor key={hit.relPath} edit={inlineEdit} onSubmit={onInlineSubmit} onCancel={onInlineCancel} />
        ) : (
          <button
            key={hit.relPath}
            type="button"
            data-search-file={hit.relPath}
            aria-current={(workspaceExpanded && selected === hit.relPath) || undefined}
            onClick={() => onSelect(hit.relPath)}
            onContextMenu={(e) => onContextMenu({ kind: "file", relPath: hit.relPath, name: hit.name, source: "search" }, e)}
            title={hit.relPath}
            className="flex w-full items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/60 aria-current:bg-accent"
          >
            <FileText size={12} className="shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-[11.5px] font-medium text-foreground">{hit.name}</div>
              <div className="truncate font-mono text-[10px] text-muted-foreground/80">{hit.dir || "."}</div>
            </div>
            {hit.sizeBytes != null && <span className="num shrink-0 text-[10px] text-muted-foreground/75">{formatBytes(hit.sizeBytes)}</span>}
          </button>
        ),
      )}
    </div>
  );
}

export function FileChangesList({
  gitStatus,
  gitLoading,
  gitError,
  totalChanges,
  hasTouchedFiles,
  filteredGitFiles,
  filteredThreadChanges,
  filterText,
  workspaceExpanded,
  selected,
  inlineEdit,
  onRefreshGit,
  onSelectGitFile,
  onSelectTouchedFile,
  onContextMenu,
  onInlineSubmit,
  onInlineCancel,
}: {
  gitStatus: ProjectGitStatusResponse | null;
  gitLoading: boolean;
  gitError: string;
  totalChanges: number;
  hasTouchedFiles: boolean;
  filteredGitFiles: GitChangedFileEntry[];
  filteredThreadChanges: KernelSnapshot["touchedFilesByThread"][string];
  filterText: string;
  workspaceExpanded: boolean;
  selected: string;
  inlineEdit: FileInlineEditState | null;
  onRefreshGit: () => void;
  onSelectGitFile: (f: GitChangedFileEntry) => void;
  onSelectTouchedFile: (relPath: string) => void;
  onContextMenu: (target: FileContextTarget, e: ReactMouseEvent) => void;
  onInlineSubmit: (value: string) => Promise<void>;
  onInlineCancel: () => void;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          {gitStatus?.isGitRepo ? (
            <>
              <GitBranch size={11} className="shrink-0" />
              <span className="truncate font-mono text-foreground/80">{gitStatus.branch || "HEAD"}</span>
            </>
          ) : (
            <span>改动文件</span>
          )}
        </div>
        <button
          type="button"
          title="刷新 Git 状态"
          aria-label="刷新 Git 状态"
          onClick={onRefreshGit}
          className="rounded p-1 hover:bg-accent hover:text-foreground"
        >
          <RefreshCw size={11} className={gitLoading ? "animate-spin" : ""} />
        </button>
      </div>

      {gitError && <AlertBanner variant="warning" role="alert" className="px-2">{gitError}</AlertBanner>}

      {gitLoading && !gitStatus && !hasTouchedFiles ? (
        <p className="px-1 py-4 text-center text-muted-foreground">正在读取 Git 变更…</p>
      ) : !totalChanges ? (
        <p className="px-1 py-6 text-center text-muted-foreground">当前没有未提交改动；智能体或你在工作区修改的文件会实时显示在这里</p>
      ) : !filteredGitFiles.length && !filteredThreadChanges.length ? (
        <p className="px-1 py-6 text-center text-muted-foreground">没有匹配「{filterText}」的改动文件</p>
      ) : (
        <div data-testid="git-status-list" className="space-y-1.5">
          {filteredGitFiles.map((f) => {
            const badge = renderGitStatusBadgeMeta(f);
            return inlineEdit?.kind === "rename" && inlineEdit.source === "changes" && inlineEdit.relPath === f.relPath ? (
              <FileInlineEditor key={`git:${f.relPath}`} edit={inlineEdit} onSubmit={onInlineSubmit} onCancel={onInlineCancel} />
            ) : (
              <button
                type="button"
                key={`git:${f.relPath}`}
                data-git-changed={f.relPath}
                aria-current={(workspaceExpanded && selected === f.relPath) || undefined}
                title={`查看 ${f.relPath} Diff`}
                onClick={() => onSelectGitFile(f)}
                onContextMenu={(e) =>
                  onContextMenu(
                    {
                      kind: "file",
                      relPath: f.relPath,
                      name: f.relPath.split("/").pop() || f.relPath,
                      source: "changes",
                      deleted: f.status === "D",
                    },
                    e,
                  )
                }
                className="flex w-full items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/60 aria-current:bg-accent"
              >
                <span
                  data-git-status={f.status}
                  title={badge.title}
                  className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded font-mono text-[10px] font-semibold", badge.cls)}
                >
                  {f.status}
                </span>
                <div className="min-w-0 flex-1">
                  <div className={cn("truncate font-mono text-[11.5px]", f.status === "D" && "line-through text-muted-foreground")}>
                    {f.relPath}
                  </div>
                  {f.origPath && <div className="truncate font-mono text-[10px] text-muted-foreground">← {f.origPath}</div>}
                </div>
                <div className="flex shrink-0 items-center gap-1 text-[10px]">
                  {f.staged && <Tag className="bg-ok/10 text-ok">已暂存</Tag>}
                  {f.unstaged && <Tag>未暂存</Tag>}
                  {f.untracked && !f.staged && !f.unstaged && <Tag>未追踪</Tag>}
                  <span className="text-muted-foreground">Diff</span>
                </div>
              </button>
            );
          })}

          {filteredThreadChanges.map((f) =>
            inlineEdit?.kind === "rename" && inlineEdit.source === "changes" && inlineEdit.relPath === f.relPath ? (
              <FileInlineEditor key={`touched:${f.relPath}`} edit={inlineEdit} onSubmit={onInlineSubmit} onCancel={onInlineCancel} />
            ) : (
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-left hover:bg-accent/60 aria-current:bg-accent"
                key={`touched:${f.relPath}`}
                aria-current={(workspaceExpanded && selected === f.relPath) || undefined}
                title={"预览 " + f.relPath}
                onClick={() => onSelectTouchedFile(f.relPath)}
                onContextMenu={(e) =>
                  onContextMenu(
                    { kind: "file", relPath: f.relPath, name: f.relPath.split("/").pop() || f.relPath, source: "changes" },
                    e,
                  )
                }
              >
                <FileText size={12} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{f.relPath}</span>
                <span className="shrink-0 text-muted-foreground">Diff</span>
              </button>
            ),
          )}
        </div>
      )}
    </>
  );
}

export function FileDiffCard({
  selected,
  diffData,
  diffLoading,
  diffError,
  nodeId,
  threadId,
}: {
  selected: string;
  diffData?: FileDiffResponse;
  diffLoading: boolean;
  diffError: string;
  nodeId?: string;
  threadId?: string;
}) {
  return (
    <Card className="overflow-hidden p-3" data-testid="file-diff-view">
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="break-all font-mono">{diffData?.relPath ?? selected}</span>
        <span className="shrink-0">点行号插入 @file#L行号</span>
      </div>
      {diffError && <AlertBanner variant="warning" role="alert">{diffError}</AlertBanner>}
      {diffLoading && !diffData && <p className="text-muted-foreground">正在读取 Diff…</p>}
      {!diffLoading && !diffError && diffData && !diffData.hasDiff && (
        <p className="py-4 text-center text-muted-foreground">
          {diffData.isGitRepo ? "当前文件相对 HEAD 暂无未提交改动，可切回「原文」点击任意行号引用" : "当前目录不是 Git 仓库，请切回「原文」点击行号引用"}
        </p>
      )}
      {diffData && diffData.lines.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-background/50 font-mono text-[11.5px] leading-5">
          {diffData.lines.map((line, idx) => {
            const clickableLine = line.newLine ?? line.oldLine;
            return (
              <div
                key={idx}
                data-diff-kind={line.kind}
                className={cn(
                  "flex items-start gap-1 px-1.5",
                  line.kind === "add" && "bg-ok/10 text-foreground",
                  line.kind === "del" && "bg-warn/10 text-muted-foreground",
                  line.kind === "hunk" && "bg-accent/60 py-0.5 text-[11px] text-muted-foreground",
                  line.kind === "meta" && "text-[11px] text-muted-foreground/80",
                )}
              >
                {clickableLine !== null ? (
                  <button
                    type="button"
                    data-diff-line={clickableLine}
                    title={`点击插入 ${formatFileLineReference(diffData.relPath, clickableLine)}`}
                    onClick={() => insertFileLineReference(diffData.relPath, clickableLine, nodeId, threadId)}
                    className="num w-10 shrink-0 select-none rounded px-1 text-right text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {clickableLine}
                  </button>
                ) : (
                  <span className="w-10 shrink-0 select-none px-1 text-right text-[11px] text-muted-foreground/50">
                    {line.kind === "hunk" ? "@@" : ""}
                  </span>
                )}
                <span className="w-3 shrink-0 select-none text-center text-muted-foreground">
                  {line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "context" ? " " : ""}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{line.text}</span>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function FileListPaneResizer({
  width,
  onChange,
}: {
  width: number;
  onChange: (next: number) => void;
}) {
  const clamp = (v: number) => Math.min(560, Math.max(200, Math.round(v)));
  return (
    <div
      role="separator"
      tabIndex={0}
      data-testid="file-drawer-list-resizer"
      aria-orientation="vertical"
      aria-label="拖动调节文件列表宽度"
      aria-valuemin={200}
      aria-valuemax={560}
      aria-valuenow={width}
      title="拖动调节文件列表宽度（双击恢复默认）"
      onPointerDown={(e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = width;
        const onMove = (ev: PointerEvent) => onChange(clamp(startW + (ev.clientX - startX)));
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      }}
      onDoubleClick={() => onChange(320)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") { e.preventDefault(); onChange(clamp(width - 24)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onChange(clamp(width + 24)); }
      }}
      className="group relative z-10 -mx-1 w-2 shrink-0 cursor-col-resize select-none outline-none"
    >
      <div className="mx-auto h-full w-0.5 transition-colors group-hover:bg-primary/45 group-focus-visible:bg-primary/60" />
    </div>
  );
}

export function FileRawPreviewCard({
  preview,
  expanded = false,
  node,
  nodeId,
  projectId,
  threadId,
  desktopAbsPath,
  nodeLabel,
  selectedKbRelPath,
  nodeScope,
  nodePath,
  targetLine,
  focusLine,
  readNumber,
  url,
  selected,
  playback,
  setUrl,
  setError,
  setLightbox,
  onOpenKbDoc,
}: {
  preview: ExtendedFilePreviewResponse & { nodeId: string; kbRelPath?: string };
  expanded?: boolean;
  node?: NodeView;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  desktopAbsPath: string | null;
  nodeLabel: string;
  selectedKbRelPath?: string;
  targetLine?: number;
  focusLine: RefObject<HTMLDivElement | null>;
  readNumber: number;
  url: string;
  selected: string;
  playback: MutableRefObject<FilePlaybackSession | null>;
  setUrl: (next: string) => void;
  setError: (msg: string) => void;
  setLightbox: (open: boolean) => void;
  onOpenKbDoc: (rel: string) => void;
} & NodeFileTarget) {
  return (
    <Card
      className={cn(
        "min-w-0 max-w-full overflow-hidden",
        expanded ? "mx-auto w-full max-w-5xl border border-border/80 bg-card p-5 shadow-sm sm:p-6" : "p-3",
      )}
    >
      <p className="mb-2 break-all text-[11px] text-muted-foreground">
        {preview.relPath}
        {preview.truncated && " · 内容较长，已截断显示"}
      </p>
      {nodeId && (projectId || nodeScope) && (!selectedKbRelPath || nodeScope) && (
        <FileActions
          key={JSON.stringify([nodeId, projectId, threadId, preview.relPath])}
          nodeId={nodeId}
          projectId={projectId}
          threadId={threadId}
          nodeScope={nodeScope} nodePath={nodePath}
          localPath={desktopAbsPath ?? undefined}
          nodeLabel={nodeLabel}
          preview={preview}
          online={node?.status === "online"}
        />
      )}
      {preview.kind === "markdown" && !targetLine ? (
        <div className="min-w-0 max-w-full overflow-x-hidden break-words">
          <RichText
            text={preview.contentText ?? ""}
            nodeId={node?.config.nodeId}
            projectId={projectId}
            threadId={threadId}
            messageId={`file-preview:${preview.kbRelPath ?? preview.relPath}:${readNumber}`}
            kbDocPath={preview.kbRelPath}
            onOpenKbDoc={preview.kbRelPath ? onOpenKbDoc : undefined}
          />
        </div>
      ) : preview.kind === "text" || preview.kind === "markdown" ? (
        <div className="overflow-x-auto font-mono text-[11.5px] leading-relaxed" data-testid="file-source-lines">
          {(preview.contentText ?? "").replace(/\r\n/g, "\n").split("\n").map((lineText, idx) => {
            const lineNo = idx + 1;
            return (
              <div
                key={lineNo}
                ref={lineNo === targetLine ? focusLine : undefined}
                className={cn("flex items-start gap-2 hover:bg-accent/40", lineNo === targetLine && "bg-accent")}
              >
                <button
                  type="button"
                  data-source-line={lineNo}
                  title={`点击插入 ${formatFileLineReference(preview.relPath, lineNo)}`}
                  onClick={() => insertFileLineReference(preview.relPath, lineNo, nodeId, threadId)}
                  className="num w-9 shrink-0 select-none rounded px-1 text-right text-[11px] text-muted-foreground/75 transition-colors hover:bg-accent hover:text-foreground"
                >
                  {lineNo}
                </button>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{lineText}</span>
              </div>
            );
          })}
        </div>
      ) : preview.kind === "image" ? (
        url && <button aria-label="放大图片" onClick={() => setLightbox(true)}><img alt={preview.relPath} src={url} className="rounded" /></button>
      ) : preview.kind === "video" ? (
        url && (
          <video
            controls
            src={url}
            className="rounded"
            {...(preview.sizeBytes > MAX_RAW_PREVIEW_BYTES && preview.mediaStreamUrl && {
              onError: (event) => void renewVideoPlayback(event.currentTarget, playback.current, {
                nodeId, projectId, nodeScope, nodePath, selected, threadId, url, setUrl, setError, resolveMediaUrl: resolveNodeMediaUrl,
              }),
              onLoadedMetadata: (event) => restoreVideoPlayback(event.currentTarget, playback.current),
              onPlaying: () => { if (playback.current) playback.current.retries = 0; },
            })}
          />
        )
      ) : preview.mimeType?.startsWith("audio/") ? (
        url && (
          <audio
            controls
            src={url}
            className="max-w-full"
            onError={(event) => void renewVideoPlayback(event.currentTarget, playback.current, {
              nodeId, projectId, nodeScope, nodePath, selected, threadId, url, setUrl, setError, resolveMediaUrl: resolveNodeMediaUrl,
            })}
            onLoadedMetadata={(event) => restoreVideoPlayback(event.currentTarget, playback.current)}
            onPlaying={() => { if (playback.current) playback.current.retries = 0; }}
          />
        )
      ) : preview.kind === "pdf" ? (
        url && <embed title={preview.relPath} src={url} type="application/pdf" className="h-80 w-full" />
      ) : (
        <p className="text-muted-foreground">这种文件暂时不能在这里预览</p>
      )}
    </Card>
  );
}
