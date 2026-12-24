import { createFileObjectUrl } from "../store/fileObjectUrl";
import { readFileBytesParallel, type NodeFileScope } from "../store/fileTransfer";
import { isSystemOpenSafePath } from "../../shared/fileLinkProtocol";
import { RemoteHttpError } from "../../shared/remoteClient";
import { toast } from "sonner";
import type { GitChangedFileEntry, GitChangedFileStatus } from "../../shared/contracts/projectFiles";
import { formatFileLineReference } from "../../shared/fileDiff";
import type { KernelSnapshot, ProjectFileEntry } from "../../shared/protocol";
import {
  WorkbenchInputError,
  client,
  errorLabel,
  loadFilePreview,
  loadFileRawBlob,
  loadFileRawBlobUrl,
  mutateProjectFile,
  setThreadDraft,
  updateDraftChat,
  useWorkbench,
  type NodeView,
} from "../store/workbenchStore";

const MAX_REMOTE_COPY_BYTES = 512 * 1024 * 1024;
const MAX_REMOTE_SYSTEM_OPEN_BYTES = 64 * 1024 * 1024;

export type NodeFileTarget = { nodeScope?: NodeFileScope; nodePath?: string };

export function loadDrawerFilePreview(nodeId: string, projectId: string | undefined, relPath: string,
  signal?: AbortSignal, threadId?: string, target: NodeFileTarget = {}) {
  if (target.nodeScope) return client(nodeId).getNodeFilePreview(target.nodeScope, target.nodePath ?? relPath, signal);
  if (!projectId) throw new WorkbenchInputError("缺少文件所属项目");
  return loadFilePreview(nodeId, projectId, relPath, signal, threadId);
}

export async function loadDrawerFileRawBlob(nodeId: string, projectId: string | undefined, relPath: string,
  signal?: AbortSignal, threadId?: string, target: NodeFileTarget = {}) {
  if (target.nodeScope) {
    const file = await client(nodeId).getNodeFileRaw(target.nodeScope, target.nodePath ?? relPath, signal);
    return new Blob([file.data], { type: file.contentType });
  }
  if (!projectId) throw new WorkbenchInputError("缺少文件所属项目");
  return loadFileRawBlob(nodeId, projectId, relPath, signal, threadId);
}

export async function loadDrawerFileRawBlobUrl(
  nodeId: string,
  projectId: string | undefined,
  relPath: string,
  signal?: AbortSignal,
  threadId?: string,
  target: NodeFileTarget = {},
) {
  if (!target.nodeScope) {
    if (!projectId) throw new WorkbenchInputError("缺少文件所属项目");
    return loadFileRawBlobUrl(nodeId, projectId, relPath, signal, threadId);
  }
  return createFileObjectUrl(await loadDrawerFileRawBlob(nodeId, projectId, relPath, signal, threadId, target));
}

export async function readRemoteFileBytes(nodeId: string, projectId: string | undefined, relPath: string,
  threadId?: string, target: NodeFileTarget = {}, signal?: AbortSignal): Promise<Uint8Array> {
  try {
    const blob = await loadDrawerFileRawBlob(nodeId, projectId, relPath, signal, threadId, target);
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    if (!(error instanceof RemoteHttpError && error.status === 413)) throw error;
  }
  const preview = await loadDrawerFilePreview(nodeId, projectId, relPath, signal, threadId, target);
  if (preview.sizeBytes > MAX_REMOTE_COPY_BYTES) {
    throw new WorkbenchInputError("文件超过 512 MiB 跨机副本上限，请改用「保存到本机」");
  }
  return readFileBytesParallel(client(nodeId), { projectId, threadId, preview, signal, ...target });
}
import { resolveDesktopLocalPath } from "./fileLinks";

export const GIT_STATUS_BADGE: Record<GitChangedFileStatus, { cls: string; title: string }> = {
  M: { cls: "bg-warn/15 text-warn", title: "已修改" },
  A: { cls: "bg-ok/15 text-ok", title: "新增" },
  D: { cls: "bg-destructive/15 text-destructive", title: "已删除" },
  R: { cls: "bg-primary/15 text-primary", title: "重命名" },
  C: { cls: "bg-primary/15 text-primary", title: "复制" },
  U: { cls: "bg-warn/15 text-warn", title: "未合并冲突" },
  "?": { cls: "bg-ok/10 text-ok", title: "未追踪新文件" },
};

export const isFileDrawerTab = (v: unknown): v is "browse" | "changes" => v === "browse" || v === "changes";
export const isFilePreviewMode = (v: unknown): v is "raw" | "diff" => v === "raw" || v === "diff";

export type FileContextTarget =
  | { kind: "file"; relPath: string; name: string; source: "tree" | "search" | "changes"; deleted?: boolean }
  | { kind: "dir"; relPath: string; name: string; source: "tree" }
  | { kind: "blank"; dirRelPath: string; source: "browse" | "changes" };

export interface FileContextMenuState {
  target: FileContextTarget;
  point: { x: number; y: number };
}

export type FileInlineEditState =
  | { kind: "create_file" | "create_dir"; dirRelPath: string }
  | { kind: "rename"; relPath: string; name: string; isDir: boolean; source: "tree" | "search" | "changes" };

export interface PermanentDeleteConfirmState {
  relPath: string;
  name: string;
  isDir: boolean;
  reason?: string;
  nodeLabel: string;
}

export type FileContextMenuActionId =
  | "open-system"
  | "reveal"
  | "open-dir"
  | "copy-item"
  | "copy-path"
  | "rename"
  | "trash"
  | "create-file"
  | "create-dir"
  | "paste"
  | "open-current-dir"
  | "refresh";

export interface FileContextMenuItem {
  id: FileContextMenuActionId;
  label: string;
  badge?: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

export interface FilePlaybackSession {
  signal: AbortSignal;
  retries: number;
  refreshing: boolean;
  resume?: { time: number; paused: boolean };
}

/** Checks whether the node runs on the same local machine/OS (including Windows + local WSL). */
export function isSameOsLocalNode(node?: NodeView, platform?: string) {
  const m = node?.snapshot?.machine;
  const os = m?.osKind;
  return (
    node?.config.isLocal === true &&
    ((platform === "darwin" && os === "mac") ||
      (platform === "linux" && (os === "linux" || os === "wsl")) ||
      (platform === "win32" && (os === "win" || (os === "wsl" && Boolean(m?.wslDistro && /^[\w.-]+$/.test(m.wslDistro))))))
  );
}

export function getNodeDisplayLabel(node?: NodeView): string {
  return node?.snapshot?.machine?.displayName || node?.config.label || "来源机器";
}

export function resolveProjectRootAbsPath(
  projectCwd?: string,
  thread?: KernelSnapshot["threads"][number],
  activeThreadId?: string,
  gitCwd?: string,
): string | undefined {
  if (activeThreadId && thread?.worktree?.path) return thread.worktree.path;
  return gitCwd || projectCwd;
}

export function joinNodeAbsPath(rootCwd: string, relPath: string): string {
  if (!relPath) return rootCwd;
  const useBackslash = /^[a-zA-Z]:[\\/]|^\\\\/.test(rootCwd) || (rootCwd.includes("\\") && !rootCwd.includes("/"));
  if (useBackslash) {
    const cleanRoot = rootCwd.replace(/[\\/]+$/, "");
    const cleanRel = relPath.replace(/^[\\/]+/, "").replaceAll("/", "\\");
    return cleanRel ? `${cleanRoot}\\${cleanRel}` : cleanRoot;
  }
  const cleanRoot = rootCwd.replace(/\/+$/, "");
  const cleanRel = relPath.replace(/^\/+/, "");
  return cleanRel ? `${cleanRoot}/${cleanRel}` : cleanRoot;
}

export function resolveLocalDesktopTarget(
  node: NodeView | undefined,
  relPath: string,
  rootCwd: string | undefined,
  platform: string | undefined,
): string | null {
  if (!isSameOsLocalNode(node, platform) || !rootCwd) return null;
  const abs = joinNodeAbsPath(rootCwd, relPath);
  return resolveDesktopLocalPath(abs, node, platform);
}

export function parentRelDir(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx <= 0 ? "" : relPath.slice(0, idx);
}

export function computeRenamedRelPath(oldRelPath: string, newName: string): string {
  const parent = parentRelDir(oldRelPath);
  return parent ? `${parent}/${newName}` : newName;
}

export function entryMatchesFilter(
  entry: ProjectFileEntry,
  needle: string,
  dirEntries: Record<string, ProjectFileEntry[]>,
  expanded: Record<string, boolean>,
  loadingDirs: Record<string, boolean>,
): boolean {
  if (!needle) return true;
  if (entry.name.toLowerCase().includes(needle) || entry.relPath.toLowerCase().includes(needle)) return true;
  if (!entry.isDir) return false;
  const children = dirEntries[entry.relPath];
  if (!children) return !!expanded[entry.relPath] && !!loadingDirs[entry.relPath];
  return children.some((child) => entryMatchesFilter(child, needle, dirEntries, expanded, loadingDirs));
}

export function insertFileLineReference(
  relPath: string,
  lineNumber: number,
  fallbackNodeId?: string,
  fallbackThreadId?: string,
) {
  const token = formatFileLineReference(relPath, lineNumber);
  const state = useWorkbench.getState();
  if (state.draftChat) {
    const existing = state.draftChat.text ?? "";
    const spacer = existing && !/\s$/.test(existing) ? " " : "";
    updateDraftChat({ text: `${existing}${spacer}${token} ` });
    document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")?.focus();
    toast.success(`已插入 ${token}`);
    return;
  }
  const targetNodeId = state.selected?.nodeId ?? fallbackNodeId;
  const targetThreadId = state.selected?.threadId ?? fallbackThreadId;
  if (targetNodeId && targetThreadId) {
    const draftKey = `${targetNodeId}:${targetThreadId}`;
    const existing = state.draftsByThread[draftKey] ?? "";
    const spacer = existing && !/\s$/.test(existing) ? " " : "";
    setThreadDraft(draftKey, `${existing}${spacer}${token} `);
    window.dispatchEvent(new CustomEvent("syn-composer-focus", { detail: draftKey }));
    document.querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")?.focus();
    toast.success(`已插入 ${token}`);
    return;
  }
  void navigator.clipboard?.writeText(token).then(
    () => toast.success(`已复制 ${token}`),
    () => toast.info(token),
  );
}

export async function renewVideoPlayback(
  video: HTMLMediaElement,
  session: FilePlaybackSession | null,
  ctx: {
    nodeId?: string;
    projectId?: string;
    nodeScope?: NodeFileScope;
    nodePath?: string;
    selected: string;
    threadId?: string;
    url: string;
    setUrl: (next: string) => void;
    setError: (msg: string) => void;
    resolveMediaUrl: (nodeId: string, streamPath: string) => string;
  },
) {
  if (!session || session.signal.aborted || session.refreshing || (!ctx.projectId && !ctx.nodeScope) || !ctx.nodeId) return;
  const expired = video.tagName === "VIDEO" ? "视频播放地址已失效，请重新打开" : "音频播放地址已失效，请重新打开";
  if (session.retries >= 2) {
    ctx.setError(expired);
    return;
  }
  session.resume ??= { time: video.currentTime, paused: video.paused };
  session.refreshing = true;
  try {
    while (session.retries < 2 && !session.signal.aborted) {
      session.retries++;
      try {
        const data = await loadDrawerFilePreview(ctx.nodeId, ctx.projectId, ctx.selected, session.signal, ctx.threadId, ctx);
        if (session.signal.aborted) return;
        if (!data.mediaStreamUrl) break;
        const next = ctx.resolveMediaUrl(ctx.nodeId, data.mediaStreamUrl);
        if (next === ctx.url) video.load();
        else ctx.setUrl(next);
        return;
      } catch {
        // A failed renewal shares the same two-attempt budget as playback errors.
      }
    }
    if (!session.signal.aborted) ctx.setError(expired);
  } finally {
    session.refreshing = false;
  }
}

export function restoreVideoPlayback(video: HTMLMediaElement, session: FilePlaybackSession | null) {
  if (!session?.resume || session.signal.aborted) return;
  const { time, paused } = session.resume;
  session.resume = undefined;
  video.currentTime = time;
  if (!paused) void video.play().catch((err) => console.warn("[FileDrawer] video resume play skipped:", err));
}

/** Builds the exact flat menu items (6 file / 5 folder / 5 blank) in strict specification order. */
export function buildFileContextMenuItems(
  target: FileContextTarget,
  opts: { isLocalDesktop: boolean; isWindows: boolean; nodeLabel: string; readOnly?: boolean },
): FileContextMenuItem[] {
  const { isLocalDesktop, isWindows, nodeLabel } = opts;
  const explorerName = isWindows ? "资源管理器" : "访达";
  if (target.kind === "file") {
    return [
      { id: "open-system", label: "用系统应用打开", badge: !isLocalDesktop ? "副本" : undefined },
      {
        id: "reveal",
        label: isWindows ? "在资源管理器中显示" : "在访达中显示",
        disabled: !isLocalDesktop,
        title: !isLocalDesktop ? `位于 ${nodeLabel}，无法在本机${explorerName}中显示` : undefined,
      },
      { id: "copy-item", label: "复制文件", badge: !isLocalDesktop ? "副本" : undefined },
      { id: "copy-path", label: "复制路径" },
      { id: "rename", label: "重命名", disabled: opts.readOnly, title: opts.readOnly ? "节点级文件仅支持只读操作" : undefined },
      { id: "trash", label: "移入回收站", danger: true, disabled: opts.readOnly },
    ];
  }
  if (target.kind === "dir") {
    return [
      {
        id: "open-dir",
        label: isWindows ? "在资源管理器中打开" : "在访达中打开",
        disabled: !isLocalDesktop,
        title: !isLocalDesktop ? `位于 ${nodeLabel}，无法在本机${explorerName}中打开` : undefined,
      },
      {
        id: "copy-item",
        label: "复制文件夹",
        disabled: !isLocalDesktop,
        title: !isLocalDesktop ? "跨机不支持直接复制整个文件夹到剪贴板" : undefined,
      },
      { id: "copy-path", label: "复制路径" },
      { id: "rename", label: "重命名", disabled: opts.readOnly, title: opts.readOnly ? "节点级文件仅支持只读操作" : undefined },
      { id: "trash", label: "移入回收站", danger: true, disabled: opts.readOnly },
    ];
  }
  const scopeBadge = target.dirRelPath ? target.dirRelPath : "根目录";
  const scopeTitle = target.dirRelPath ? `目标目录：${target.dirRelPath}/` : "目标目录：项目根目录";
  return [
    { id: "create-file", label: "新建文件", badge: scopeBadge, title: scopeTitle },
    { id: "create-dir", label: "新建文件夹", badge: scopeBadge, title: scopeTitle },
    {
      id: "paste",
      label: "粘贴",
      badge: target.dirRelPath || undefined,
      disabled: !isLocalDesktop,
      title: !isLocalDesktop ? `当前项目位于 ${nodeLabel}，不支持跨机粘贴剪贴板` : scopeTitle,
    },
    {
      id: "open-current-dir",
      label: "打开当前文件夹",
      badge: target.dirRelPath || undefined,
      disabled: !isLocalDesktop,
      title: !isLocalDesktop ? `位于 ${nodeLabel}，无法在本机${explorerName}中打开` : scopeTitle,
    },
    { id: "refresh", label: "刷新" },
  ];
}

export interface FileContextActionEnv extends NodeFileTarget {
  node?: NodeView;
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  rootAbsPath?: string;
  isLocalDesktop: boolean;
  isWindows: boolean;
  nodeLabel: string;
  onStartInlineEdit: (edit: FileInlineEditState) => void;
  onRequestPermanentDelete: (confirm: PermanentDeleteConfirmState) => void;
  onRefresh: (dirRelPath?: string) => Promise<void> | void;
  onAfterDelete: (deletedRelPath: string) => void;
}

export async function executeFileContextAction(
  actionId: FileContextMenuActionId,
  target: FileContextTarget,
  env: FileContextActionEnv,
): Promise<void> {
  const desktop = window.synDesktop;
  const explorerName = env.isWindows ? "资源管理器" : "访达";
  const relPath = target.kind === "blank" ? target.dirRelPath : target.relPath;
  if (env.nodeScope && ["rename", "trash", "create-file", "create-dir", "paste"].includes(actionId)) {
    toast.info("节点级文件仅支持预览、下载与复制，不能修改来源文件");
    return;
  }
  const remoteAbsPath = env.nodePath ?? (env.rootAbsPath ? joinNodeAbsPath(env.rootAbsPath, relPath) : relPath);
  const localPath = env.nodeScope && env.nodePath
    ? (env.isLocalDesktop ? resolveDesktopLocalPath(env.nodePath, env.node, desktop?.platform) : null)
    : resolveLocalDesktopTarget(env.node, relPath, env.rootAbsPath, desktop?.platform);

  if (actionId === "refresh") {
    await env.onRefresh(target.kind === "blank" ? target.dirRelPath : undefined);
    return;
  }
  if (actionId === "create-file" || actionId === "create-dir") {
    env.onStartInlineEdit({
      kind: actionId === "create-file" ? "create_file" : "create_dir",
      dirRelPath: target.kind === "blank" ? target.dirRelPath : "",
    });
    return;
  }
  if (actionId === "rename" && target.kind !== "blank") {
    env.onStartInlineEdit({
      kind: "rename",
      relPath: target.relPath,
      name: target.name,
      isDir: target.kind === "dir",
      source: target.source,
    });
    return;
  }

  try {
    if (actionId === "copy-path") {
      const value = env.isLocalDesktop ? (localPath ?? remoteAbsPath) : remoteAbsPath;
      if (!navigator.clipboard?.writeText) {
        toast.error("当前环境不支持写入剪贴板");
        return;
      }
      await navigator.clipboard.writeText(value);
      toast.success(env.isLocalDesktop ? "已复制路径" : `已复制来源路径（${env.nodeLabel}）`);
      return;
    }

    if (actionId === "reveal") {
      if (!env.isLocalDesktop) {
        toast.info(`文件位于 ${env.nodeLabel}，无法在本机${explorerName}中直接显示`);
        return;
      }
      if (!localPath || !desktop?.showItemInFolder) {
        toast.error("当前环境不支持在文件管理器中显示");
        return;
      }
      await desktop.showItemInFolder(localPath);
      return;
    }

    if (actionId === "open-dir" || actionId === "open-current-dir") {
      if (!env.isLocalDesktop) {
        toast.info(`文件夹位于 ${env.nodeLabel}，无法在本机${explorerName}中直接打开`);
        return;
      }
      const openDir = desktop?.openDirectoryPath ?? desktop?.showItemInFolder;
      if (!localPath || !openDir) {
        toast.error("当前环境不支持打开本机文件夹");
        return;
      }
      await openDir(localPath);
      return;
    }

    if (actionId === "open-system" && target.kind === "file") {
      if (env.isLocalDesktop) {
        if (!localPath || !desktop?.openFilePath) {
          toast.error("当前环境不支持用系统应用打开本机文件");
          return;
        }
        await desktop.openFilePath(localPath);
        return;
      }
      if (!env.nodeId || (!env.projectId && !env.nodeScope) || env.node?.status !== "online") {
        toast.error("来源机器离线");
        return;
      }
      if (!desktop?.stageTempFileCopy) {
        toast.error("当前桌面端不支持打开远端文件副本");
        return;
      }
      if (!isSystemOpenSafePath(target.name)) {
        toast.error("出于安全考虑，不允许直接用系统应用打开该类型的远端文件副本");
        return;
      }
      const bytes = await readRemoteFileBytes(env.nodeId, env.projectId, target.relPath, env.threadId, env);
      if (bytes.byteLength > MAX_REMOTE_SYSTEM_OPEN_BYTES) {
        toast.error("远端临时副本超过 64 MiB 上限，请改用「保存到本机」");
        return;
      }
      await desktop.stageTempFileCopy({
        suggestedName: target.name,
        bytes,
        sourceLabel: env.nodeLabel,
        openWithSystem: true,
      });
      toast.success(`已用本机应用打开副本（来自 ${env.nodeLabel}）`);
      return;
    }

    if (actionId === "copy-item") {
      if (target.kind === "dir") {
        if (!env.isLocalDesktop) {
          toast.error("跨机不支持直接复制整个文件夹到剪贴板，请仅复制单个文件或保存到本机");
          return;
        }
        if (!localPath || !desktop?.copyFile) {
          toast.error("当前环境不支持复制文件夹到剪贴板");
          return;
        }
        await desktop.copyFile(localPath);
        toast.success("已复制文件夹到剪贴板");
        return;
      }
      if (target.kind === "file") {
        if (env.isLocalDesktop) {
          if (!localPath || !desktop?.copyFile) {
            toast.error("当前环境不支持复制文件到剪贴板");
            return;
          }
          await desktop.copyFile(localPath);
          toast.success("已复制文件到剪贴板");
          return;
        }
        if (!env.nodeId || (!env.projectId && !env.nodeScope) || env.node?.status !== "online") {
          toast.error("来源机器离线");
          return;
        }
        if (!desktop?.stageTempFileCopy) {
          toast.error("当前桌面端不支持复制远端文件副本");
          return;
        }
        const bytes = await readRemoteFileBytes(env.nodeId, env.projectId, target.relPath, env.threadId, env);
        await desktop.stageTempFileCopy({
          suggestedName: target.name,
          bytes,
          sourceLabel: env.nodeLabel,
          copyToClipboard: true,
        });
        toast.success(`已复制文件副本到本机剪贴板（来自 ${env.nodeLabel}）`);
        return;
      }
    }

    if (actionId === "paste" && target.kind === "blank") {
      if (!env.isLocalDesktop) {
        toast.info(`当前项目位于 ${env.nodeLabel}，不支持跨机直接粘贴本机剪贴板文件`);
        return;
      }
      if (!desktop?.readClipboardFiles) {
        toast.error("当前环境不支持读取剪贴板文件");
        return;
      }
      if (!env.nodeId || !env.projectId || env.node?.status !== "online") {
        toast.error("来源机器离线");
        return;
      }
      const sourceAbsPaths = await desktop.readClipboardFiles();
      if (!sourceAbsPaths?.length) {
        toast.info("剪贴板中没有可粘贴的文件");
        return;
      }
      const res = await mutateProjectFile(env.nodeId, env.projectId, {
        op: "paste",
        sourceAbsPaths,
        targetDirRelPath: target.dirRelPath,
        threadId: env.threadId,
      });
      if (!res.ok) {
        toast.error(res.reason || "粘贴失败");
        return;
      }
      await env.onRefresh(target.dirRelPath);
      toast.success(`已粘贴 ${res.relPaths?.length ?? sourceAbsPaths.length} 项`);
      return;
    }

    if (actionId === "trash" && target.kind !== "blank") {
      if (!env.nodeId || !env.projectId || env.node?.status !== "online") {
        toast.error("来源机器离线");
        return;
      }
      const res = await mutateProjectFile(env.nodeId, env.projectId, {
        op: "trash",
        relPath: target.relPath,
        threadId: env.threadId,
      });
      if (res.requiresPermanentConfirm) {
        env.onRequestPermanentDelete({
          relPath: target.relPath,
          name: target.name,
          isDir: target.kind === "dir",
          reason: res.reason,
          nodeLabel: env.nodeLabel,
        });
        return;
      }
      if (!res.ok) {
        toast.error(res.reason || "删除失败");
        return;
      }
      env.onAfterDelete(target.relPath);
      await env.onRefresh(parentRelDir(target.relPath));
      if (res.trashedVia === "permanent") {
        toast.success(env.isLocalDesktop ? "已永久删除" : `已在 ${env.nodeLabel} 永久删除`);
      } else {
        toast.success(env.isLocalDesktop ? "已移入回收站" : `已移入 ${env.nodeLabel} 回收站`);
      }
    }
  } catch (err) {
    toast.error(errorLabel(err));
  }
}

export async function confirmPermanentTrash(
  confirm: PermanentDeleteConfirmState,
  env: Pick<FileContextActionEnv, "node" | "nodeId" | "projectId" | "threadId" | "isLocalDesktop" | "nodeLabel" | "onRefresh" | "onAfterDelete">,
): Promise<boolean> {
  if (!env.nodeId || !env.projectId || env.node?.status !== "online") {
    toast.error("来源机器离线");
    return false;
  }
  try {
    const res = await mutateProjectFile(env.nodeId, env.projectId, {
      op: "trash",
      relPath: confirm.relPath,
      allowPermanent: true,
      threadId: env.threadId,
    });
    if (!res.ok) {
      toast.error(res.reason || "永久删除失败");
      return false;
    }
    env.onAfterDelete(confirm.relPath);
    await env.onRefresh(parentRelDir(confirm.relPath));
    toast.success(env.isLocalDesktop ? "已永久删除" : `已在 ${env.nodeLabel} 永久删除`);
    return true;
  } catch (err) {
    toast.error(errorLabel(err));
    return false;
  }
}

export type InlineMutationResult = { ok: true; relPath?: string } | { ok: false };

export async function submitInlineFileMutation(
  edit: FileInlineEditState,
  rawValue: string,
  env: {
    node?: NodeView;
    nodeId?: string;
    projectId?: string;
    threadId?: string;
    isLocalDesktop: boolean;
    nodeLabel: string;
  },
): Promise<InlineMutationResult> {
  if (!rawValue || rawValue.trim().length === 0) return { ok: false };
  const name = rawValue;
  if (edit.kind === "rename" && name === edit.name) return { ok: false };
  const trimmedName = name.trim();
  if (name === "." || name === ".." || trimmedName === "." || trimmedName === ".." || /[\\/\0]/.test(name)) {
    toast.error("名称不能包含路径分隔符或特殊路径");
    return { ok: false };
  }
  if (!env.nodeId || !env.projectId || env.node?.status !== "online") {
    toast.error("来源机器离线");
    return { ok: false };
  }
  try {
    if (edit.kind === "create_file" || edit.kind === "create_dir") {
      const res = await mutateProjectFile(env.nodeId, env.projectId, {
        op: edit.kind,
        dirRelPath: edit.dirRelPath,
        name,
        threadId: env.threadId,
      });
      if (!res.ok) {
        toast.error(res.reason || "创建失败");
        return { ok: false };
      }
      toast.success(
        edit.kind === "create_file"
          ? env.isLocalDesktop ? "已创建文件" : `已在 ${env.nodeLabel} 创建文件`
          : env.isLocalDesktop ? "已创建文件夹" : `已在 ${env.nodeLabel} 创建文件夹`,
      );
      return { ok: true, relPath: res.relPath ?? (edit.dirRelPath ? `${edit.dirRelPath}/${name}` : name) };
    }
    if (edit.kind !== "rename") return { ok: false };
    const res = await mutateProjectFile(env.nodeId, env.projectId, {
      op: "rename",
      relPath: edit.relPath,
      newName: name,
      threadId: env.threadId,
    });
    if (!res.ok) {
      toast.error(res.reason || "重命名失败");
      return { ok: false };
    }
    toast.success(env.isLocalDesktop ? "已重命名" : `已在 ${env.nodeLabel} 重命名`);
    return { ok: true, relPath: res.relPath ?? computeRenamedRelPath(edit.relPath, name) };
  } catch (err) {
    toast.error(errorLabel(err));
    return { ok: false };
  }
}

export function renderGitStatusBadgeMeta(entry: GitChangedFileEntry) {
  return GIT_STATUS_BADGE[entry.status] ?? GIT_STATUS_BADGE.M;
}
