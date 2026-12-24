import { MAX_RAW_PREVIEW_BYTES, type ExtendedFilePreviewResponse } from "../../shared/fileLinkProtocol";
import type { ProjectFileSearchHit, ProjectGitStatusResponse } from "../../shared/contracts/projectFiles";
import type { FileDiffResponse } from "../../shared/fileDiff";
import { formatBytes } from "../../shared/format";
import { classifyMessageFileError, formatNodeSourceLabel, invalidateProjectFileLinks } from "../store/messageFiles";
import { isHtmlPreviewPath, openHtmlPreviewInBrowser } from "./htmlPreviewLink";
import { resolveDesktopLocalPath } from "./fileLinks";
import { releaseFileObjectUrl } from "../store/fileObjectUrl";
import { ImageLightbox } from "./ImageLightbox";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, ExternalLink, FileText, Folder, FolderOpen, GitCompare, RefreshCw, Search, X } from "lucide-react";
import { toast } from "sonner";
import type { KernelSnapshot, ProjectFileEntry } from "../../shared/protocol";
import { RemoteHttpError } from "../../shared/remoteClient";
import {
  errorLabel,
  loadFileDiff,
  readKbDoc,
  resolveNodeMediaUrl,
  loadProjectFiles,
  loadProjectGitStatus,
  searchProjectFiles,
  type NodeView,
  useWorkbench,
} from "../store/workbenchStore";
import { isBooleanRecord, pruneRecordKeys, usePersistedState } from "../store/persistedState";
import { AlertBanner, Btn, Seg, Tag, cn } from "../ui";
import {
  DirectoryRows,
  FileChangesList,
  FileDiffCard,
  FileDrawerContextMenu,
  FileInlineEditor,
  FileListPaneResizer,
  FileRawPreviewCard,
  FileSearchResults,
  PermanentDeleteConfirmModal,
  RichText,
} from "./FileDrawerContextMenu";
import {
  loadDrawerFilePreview as loadFilePreview,
  loadDrawerFileRawBlob as loadFileRawBlob,
  loadDrawerFileRawBlobUrl as loadFileRawBlobUrl,
  type NodeFileTarget,
  confirmPermanentTrash,
  entryMatchesFilter,
  executeFileContextAction,
  getNodeDisplayLabel,
  isFileDrawerTab,
  isFilePreviewMode,
  isSameOsLocalNode,
  parentRelDir,
  resolveLocalDesktopTarget,
  resolveProjectRootAbsPath,
  submitInlineFileMutation,
  type FileContextMenuActionId,
  type FileContextMenuState,
  type FileContextTarget,
  type FileInlineEditState,
  type FilePlaybackSession,
  type PermanentDeleteConfirmState,
} from "./fileDrawerOps";

export { isSameOsLocalNode, RichText };

const slugifyHeading = (raw: string) => raw.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]+/gu, "").replace(/\s+/g, "-");

function findMarkdownAnchorElement(container: HTMLElement, rawAnchor: string, sourceText?: string): HTMLElement | null {
  const clean = rawAnchor.replace(/^#/, "").trim();
  if (!clean) return null;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch (err) {
    console.warn("[FileDrawer] decodeURIComponent failed for anchor:", clean, err);
  }
  for (const cand of [clean, decoded]) {
    const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(cand) : cand.replace(/["\\]/g, "\\$&");
    const direct = container.querySelector<HTMLElement>(`[id="${esc}"], a[name="${esc}"]`);
    if (direct) return direct;
  }
  const slug = slugifyHeading(decoded);
  for (const h of container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")) {
    const t = h.textContent ?? "";
    if ((slug && slugifyHeading(t) === slug) || t.trim().toLowerCase() === decoded.toLowerCase()) return h;
  }
  if (!sourceText) return null;
  const lines = sourceText.replace(/\r\n/g, "\n").split("\n");
  const idx = lines.findIndex((l) => l.includes(`id="${clean}"`) || l.includes(`id='${clean}'`) || l.includes(`name="${clean}"`) || l.includes(`#${clean}`));
  if (idx < 0) return null;
  const stripMd = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s*(?:\[[ xX]\]\s*)?/, "").replace(/[`*_~]/g, "").replace(/\s+/g, " ").trim();
  const snippet = (stripMd(lines[idx] ?? "") || stripMd(lines[idx + 1] ?? "")).slice(0, 28);
  return snippet.length < 3 ? null : Array.from(container.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,li,p,td,blockquote")).find((el) => (el.textContent ?? "").replace(/\s+/g, " ").includes(snippet)) ?? null;
}

export function FileDrawer({
  node,
  thread,
  previewProjectId,
  onClose,
  expanded: workspaceExpanded = false,
}: {
  previewProjectId?: string;
  node?: NodeView;
  thread?: KernelSnapshot["threads"][number];
  onClose?: () => void;
  expanded?: boolean;
}) {
  const nodeId = node?.config.nodeId;
  const projectId = previewProjectId ?? thread?.projectId;
  const files = node?.snapshot?.touchedFilesByThread[thread?.threadId ?? ""] ?? [];
  const [tab, setTab] = usePersistedState<"browse" | "changes">("syn-ui:file-drawer-tab", "browse", isFileDrawerTab);
  const [path, setPath] = useState("");
  const [selected, setSelected] = useState("");
  const [selectedDeleted, setSelectedDeleted] = useState(false);
  const [selectedKbRelPath, setSelectedKbRelPath] = useState<string>();
  const [nodeFile, setNodeFile] = useState<NodeFileTarget>();
  const [readNumber, setReadNumber] = useState(0);
  const [targetLine, setTargetLine] = useState<number>();
  const [targetAnchor, setTargetAnchor] = useState<string | null>(null);
  const [anchorSeq, setAnchorSeq] = useState(0);
  const [preview, setPreview] = useState<ExtendedFilePreviewResponse & { nodeId: string; kbRelPath?: string }>();
  const [previewMode, setPreviewMode] = usePersistedState<"raw" | "diff">("syn-ui:file-drawer-preview-mode", "raw", isFilePreviewMode);
  const [diffData, setDiffData] = useState<FileDiffResponse>();
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [lightbox, setLightbox] = useState(false);
  useEffect(() => {
    setLightbox(false);
    setDiffData(undefined);
    setDiffError("");
  }, [node?.config.nodeId, selected]);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [errorInfo, setErrorInfo] = useState<ReturnType<typeof classifyMessageFileError> | null>(null);
  const playback = useRef<FilePlaybackSession | null>(null);

  const [dirEntries, setDirEntries] = useState<Record<string, ProjectFileEntry[]>>({});
  const [expanded, setExpanded] = usePersistedState<Record<string, boolean>>(
    `syn-ui:file-drawer-expanded:${projectId || "default"}`,
    {},
    isBooleanRecord,
  );
  const [rawListWidth, setListWidth] = usePersistedState<number>(
    "syn-ui:file-drawer-list-width",
    320,
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 200 && v <= 560,
  );
  const listWidth = Math.min(560, Math.max(200, Math.round(rawListWidth)));
  const autoFetchedDirsRef = useRef<Set<string>>(new Set());
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [treeError, setTreeError] = useState("");
  const [treeUnsupported, setTreeUnsupported] = useState(false);

  const [searchHits, setSearchHits] = useState<ProjectFileSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchRevision, setSearchRevision] = useState(0);

  const [gitStatus, setGitStatus] = useState<ProjectGitStatusResponse | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState("");
  const [gitRevision, setGitRevision] = useState(0);

  const [contextMenu, setContextMenu] = useState<FileContextMenuState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<FileInlineEditState | null>(null);
  const [permanentDelete, setPermanentDelete] = useState<PermanentDeleteConfirmState | null>(null);
  const [activeDir, setActiveDir] = useState("");

  const previewScrollRef = useRef<HTMLDivElement>(null);
  const previewScrollTopRef = useRef<Record<string, number>>({});
  const previewScrollKey = `${nodeId ?? ""}:${projectId ?? ""}:${selected}:${previewMode}`;

  useLayoutEffect(() => {
    const el = previewScrollRef.current;
    const saved = previewScrollTopRef.current[previewScrollKey];
    if (el && saved !== undefined && el.scrollTop !== saved) {
      el.scrollTop = saved;
    }
  }, [workspaceExpanded, previewScrollKey]);

  const project = node?.snapshot?.projects.find((p) => p.projectId === projectId);
  const pending = useWorkbench((s) => s.pendingFilePreview);
  const scopeKey = JSON.stringify([nodeId, projectId, thread?.threadId]);
  const [fileScope, setFileScope] = useState<{ key: string; threadId?: string; explicit: boolean }>();
  const copy = thread?.worktree;
  const peers = node?.snapshot?.threads;
  const detached = copy?.status === "handed_off" && (
    !copy.handedOffTo ||
    (peers && !peers.some((t) => t.threadId === copy.handedOffTo && t.projectId === projectId)) ||
    peers?.some((t) => t.projectId === projectId && t.worktree?.path === copy.path &&
      t.worktree.branch === copy.branch && (t.worktree.status === "discarded" || t.worktree.discardedAt))
  );
  const useCopy = copy?.status === "active" || (copy?.status === "handed_off" && !detached);
  const currentThreadId = useCopy && thread && thread.projectId === projectId ? thread.threadId : undefined;
  const pinned = fileScope?.key === scopeKey && (detached ? Boolean(selected) : fileScope.explicit);
  const threadId = pinned ? fileScope.threadId : currentThreadId;

  const fetchDir = useCallback(
    async (dir: string, signal?: AbortSignal) => {
      if (!nodeId || !projectId) return;
      setLoadingDirs((m) => ({ ...m, [dir]: true }));
      if (dir === "") {
        setTreeError("");
        setTreeUnsupported(false);
      }
      try {
        const res = await loadProjectFiles(nodeId, projectId, dir, signal, threadId);
        if (signal?.aborted) return;
        setDirEntries((m) => ({ ...m, [dir]: res.entries }));
      } catch (e) {
        if (signal?.aborted) return;
        if (dir === "" && e instanceof RemoteHttpError && e.status === 404) {
          setTreeUnsupported(true);
        } else if (dir === "") {
          setTreeError(errorLabel(e));
        }
      } finally {
        if (!signal?.aborted) setLoadingDirs((m) => ({ ...m, [dir]: false }));
      }
    },
    [nodeId, projectId, threadId],
  );

  useEffect(() => {
    setDirEntries({});
    autoFetchedDirsRef.current.clear();
    setTreeError("");
    setTreeUnsupported(false);
    setContextMenu(null);
    setInlineEdit(null);
    setPermanentDelete(null);
    setActiveDir("");
    if (!nodeId || !projectId || node?.status !== "online") return;
    const controller = new AbortController();
    void fetchDir("", controller.signal);
    return () => controller.abort();
  }, [nodeId, projectId, threadId, node?.status, fetchDir]);

  useEffect(() => {
    if (!nodeId || !projectId || node?.status !== "online" || !dirEntries[""]) return;
    const toRestore = Object.entries(expanded)
      .filter(([dir, open]) => open && dir && !dirEntries[dir] && !autoFetchedDirsRef.current.has(dir))
      .slice(0, 20);
    for (const [dir] of toRestore) {
      autoFetchedDirsRef.current.add(dir);
      void fetchDir(dir);
    }
  }, [nodeId, projectId, node?.status, dirEntries, expanded, fetchDir]);

  useEffect(() => {
    setGitStatus(null);
    setGitError("");
    if (!nodeId || !projectId || node?.status !== "online") return;
    const controller = new AbortController();
    setGitLoading(true);
    void Promise.resolve()
      .then(() => loadProjectGitStatus(nodeId, projectId, controller.signal, threadId))
      .then((res) => {
        if (!controller.signal.aborted && res && typeof res === "object" && "files" in res) {
          setGitStatus(res);
        }
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (!(e instanceof RemoteHttpError && e.status === 404) && tab === "changes") {
          setGitError(errorLabel(e));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setGitLoading(false);
      });
    return () => controller.abort();
  }, [nodeId, projectId, threadId, node?.status, gitRevision, tab]);

  const filterNeedle = path.trim().toLowerCase();
  useEffect(() => {
    const query = path.trim();
    if (tab !== "browse" || !query || !nodeId || !projectId || node?.status !== "online") {
      setSearchHits([]);
      setSearchTruncated(false);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => searchProjectFiles(nodeId, projectId, query, 50, controller.signal, threadId))
        .then((res) => {
          if (controller.signal.aborted) return;
          if (res && Array.isArray(res.matches)) {
            setSearchHits(res.matches);
            setSearchTruncated(Boolean(res.truncated));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchHits([]);
            setSearchTruncated(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, tab, nodeId, projectId, threadId, node?.status, searchRevision]);

  useEffect(() => {
    if (!pending || pending.nodeId !== nodeId) return;
    const projectThreads = node?.snapshot?.threads?.filter((t) => t.projectId === pending.projectId) ?? [];
    const expectsPreviewInstance = Boolean(pending.nodeScope || pending.preserveMainSelection) || projectThreads.length === 0;
    if (expectsPreviewInstance) {
      if (previewProjectId === undefined) return;
    } else {
      if (previewProjectId !== undefined && !thread && onClose) return;
      const targetThread =
        projectThreads.find((t) => t.threadId === pending.threadId) ??
        (thread && thread.projectId === pending.projectId ? thread : undefined) ??
        projectThreads.find((t) => !t.archived) ??
        projectThreads[0];
      if (thread && targetThread && targetThread.threadId !== thread.threadId) return;
    }
    if ((pending.nodeScope && previewProjectId !== undefined) || pending.projectId === projectId || (pending.kbRelPath && !pending.projectId)) {
      show(
        pending.relPath,
        pending.threadId !== undefined || pending.terminalSource ? { threadId: pending.threadId ?? undefined } : undefined,
        "raw",
        { kbRelPath: pending.nodeScope ? undefined : pending.kbRelPath, line: pending.line, anchor: pending.anchor ?? null, nodeScope: pending.nodeScope, nodePath: pending.nodePath },
      );
      if (useWorkbench.getState().pendingFilePreview === pending) useWorkbench.setState({ pendingFilePreview: undefined });
    }
  }, [pending, nodeId, projectId, previewProjectId, thread?.threadId, node?.snapshot?.threads, onClose]);

  const focusLine = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (targetLine && preview) focusLine.current?.scrollIntoView?.({ block: "center" });
  }, [targetLine, preview]);

  useEffect(() => {
    const container = previewScrollRef.current;
    if (!targetAnchor || previewMode !== "raw" || !preview || preview.kind !== "markdown" || !container) return;
    let highlightedEl: HTMLElement | null = null;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    let settled = false;
    const locate = () => {
      if (settled) return false;
      const el = findMarkdownAnchorElement(container, targetAnchor, preview.contentText);
      if (!el) return false;
      settled = true;
      observer?.disconnect();
      if (stopTimer) clearTimeout(stopTimer);
      el.scrollIntoView?.({ behavior: "smooth", block: "center" });
      highlightedEl = el;
      el.classList.add("bg-warn/20", "rounded", "transition-colors");
      clearTimer = setTimeout(() => el.classList.remove("bg-warn/20", "rounded", "transition-colors"), 2200);
      return true;
    };
    const rafId = requestAnimationFrame(() => {
      if (!locate() && typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => { locate(); });
        observer.observe(container, { childList: true, subtree: true });
        stopTimer = setTimeout(() => observer?.disconnect(), 2000);
      }
    });
    return () => {
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      if (stopTimer) clearTimeout(stopTimer);
      if (clearTimer) clearTimeout(clearTimer);
      highlightedEl?.classList.remove("bg-warn/20", "rounded", "transition-colors");
    };
  }, [targetAnchor, anchorSeq, preview, previewMode]);

  const updated = files.find((f) => f.relPath === selected)?.updatedAt;

  useEffect(() => {
    const controller = new AbortController();
    playback.current = { signal: controller.signal, retries: 0, refreshing: false };
    let objectUrl = "";
    setPreview(undefined);
    setUrl("");
    setError("");
    setErrorInfo(null);
    if (selected && nodeId && !selectedDeleted && previewMode === "raw" && (selectedKbRelPath || projectId || nodeFile?.nodeScope)) {
      void (async () => {
        if (selectedKbRelPath && !nodeFile?.nodeScope) {
          const doc = await readKbDoc(nodeId, selectedKbRelPath, controller.signal);
          if (controller.signal.aborted) return;
          setPreview({
            nodeId,
            kind: "markdown",
            mimeType: "text/markdown",
            relPath: doc.relPath,
            kbRelPath: doc.relPath,
            sizeBytes: doc.sizeBytes,
            truncated: false,
            contentText: doc.content,
          });
          return;
        }
        const data = await loadFilePreview(nodeId, projectId, selected, controller.signal, threadId, nodeFile);
        if (controller.signal.aborted) return;
        setPreview({ ...data, nodeId });
        const audio = data.mimeType?.startsWith("audio/");
        if ((audio || data.kind === "video") && data.sizeBytes > MAX_RAW_PREVIEW_BYTES) {
          if (data.mediaStreamUrl) setUrl(resolveNodeMediaUrl(nodeId, data.mediaStreamUrl));
          else setError("媒体文件超过 32 MiB，当前节点未提供播放地址");
        } else if (audio || ["image", "pdf", "video"].includes(data.kind)) {
          objectUrl = await loadFileRawBlobUrl(nodeId, projectId, selected, controller.signal, threadId, nodeFile);
          if (controller.signal.aborted) {
            releaseFileObjectUrl(objectUrl);
            return;
          }
          setUrl(objectUrl);
        }
      })().catch((e) => {
        if (!controller.signal.aborted) {
          const info = classifyMessageFileError(e, { nodeStatus: node?.status });
          setErrorInfo(info);
          setError(info.detail ? `${info.label}：${info.detail}` : info.label);
        }
      });
    }
    return () => {
      controller.abort();
      if (objectUrl) releaseFileObjectUrl(objectUrl);
    };
  }, [nodeId, projectId, selected, selectedDeleted, selectedKbRelPath, nodeFile, previewMode, updated, readNumber, threadId, detached]);

  useEffect(() => {
    if (!selected || !projectId || !nodeId || previewMode !== "diff") return;
    const controller = new AbortController();
    setDiffLoading(true);
    setDiffError("");
    void (async () => {
      try {
        const res = await loadFileDiff(nodeId, projectId, selected, controller.signal, threadId);
        if (!controller.signal.aborted) setDiffData(res);
      } catch (e) {
        if (!controller.signal.aborted) setDiffError(errorLabel(e));
      } finally {
        if (!controller.signal.aborted) setDiffLoading(false);
      }
    })();
    return () => controller.abort();
  }, [nodeId, projectId, selected, updated, readNumber, threadId, previewMode, detached]);

  function show(
    value: string,
    scope?: { threadId?: string },
    initialMode?: "raw" | "diff",
    opts?: { deleted?: boolean; kbRelPath?: string; line?: number; anchor?: string | null } & NodeFileTarget,
  ) {
    const clean = value.trim();
    if (!clean) return;
    const isDeleted = opts?.deleted === true;
    setActiveDir(opts?.kbRelPath ? "" : parentRelDir(clean));
    setFileScope({ key: scopeKey, explicit: !!scope, threadId: scope ? scope.threadId : currentThreadId });
    setTargetLine(opts?.line);
    const cleanAnchor = opts?.anchor?.replace(/^#/, "").trim() || null;
    setTargetAnchor(cleanAnchor);
    if (cleanAnchor) setAnchorSeq((n) => n + 1);
    setSelectedDeleted(isDeleted);
    setSelectedKbRelPath(opts?.kbRelPath);
    setNodeFile(opts?.nodeScope ? { nodeScope: opts.nodeScope, nodePath: opts.nodePath ?? clean } : undefined);
    setPreviewMode(isDeleted ? "diff" : (opts?.kbRelPath || opts?.nodeScope ? "raw" : (initialMode ?? "raw")));
    setReadNumber((n) => n + 1);
    setSelected(clean);
  }

  function toggleDir(dir: string) {
    const willOpen = !expanded[dir];
    setActiveDir(dir);
    setExpanded((m) => pruneRecordKeys({ ...m, [dir]: willOpen }));
    if (willOpen && !dirEntries[dir] && !loadingDirs[dir]) {
      void fetchDir(dir);
    }
  }

  const refreshFiles = useCallback(async (dirRelPath?: string) => {
    if (nodeId && projectId) invalidateProjectFileLinks(nodeId, projectId);
    const targets = new Set<string>([""]);
    if (dirRelPath) targets.add(dirRelPath);
    for (const [d, open] of Object.entries(expanded)) {
      if (open && d) targets.add(d);
    }
    await Promise.all([...targets].map((d) => fetchDir(d)));
    setGitRevision((n) => n + 1);
    setSearchRevision((n) => n + 1);
  }, [nodeId, projectId, expanded, fetchDir]);

  const desktop = window.synDesktop;
  const isLocalDesktop = isSameOsLocalNode(node, desktop?.platform);
  const isWindows = desktop?.platform === "win32";
  const nodeLabel = getNodeDisplayLabel(node);
  const rootAbsPath = resolveProjectRootAbsPath(project?.cwd, thread, threadId, gitStatus?.cwd);

  const openContextMenu = useCallback((target: FileContextTarget, e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ target, point: { x: e.clientX, y: e.clientY } });
  }, []);

  const handleAfterDelete = useCallback((deletedRelPath: string) => {
    setActiveDir((prev) =>
      prev === deletedRelPath || prev.startsWith(`${deletedRelPath}/`) ? parentRelDir(deletedRelPath) : prev,
    );
    setSelected((prev) => {
      if (prev === deletedRelPath || prev.startsWith(`${deletedRelPath}/`)) {
        setSelectedDeleted(false);
        setSelectedKbRelPath(undefined);
        return "";
      }
      return prev;
    });
  }, []);

  async function handleContextAction(actionId: FileContextMenuActionId) {
    if (!contextMenu) return;
    await executeFileContextAction(actionId, contextMenu.target, {
      ...(contextMenu.target.kind === "file" && contextMenu.target.relPath === selected ? nodeFile : {}),
      node,
      nodeId,
      projectId,
      threadId,
      rootAbsPath,
      isLocalDesktop,
      isWindows,
      nodeLabel,
      onStartInlineEdit: (edit) => {
        if ((edit.kind === "create_file" || edit.kind === "create_dir") && tab !== "browse") setTab("browse");
        if ((edit.kind === "create_file" || edit.kind === "create_dir") && edit.dirRelPath) {
          setExpanded((m) => pruneRecordKeys({ ...m, [edit.dirRelPath]: true }));
          if (!dirEntries[edit.dirRelPath] && !loadingDirs[edit.dirRelPath]) {
            void fetchDir(edit.dirRelPath);
          }
        }
        setInlineEdit(edit);
      },
      onRequestPermanentDelete: (confirm) => setPermanentDelete(confirm),
      onRefresh: refreshFiles,
      onAfterDelete: handleAfterDelete,
    });
  }

  async function handleInlineSubmit(rawValue: string) {
    if (!inlineEdit) return;
    const edit = inlineEdit;
    const res = await submitInlineFileMutation(edit, rawValue, {
      node,
      nodeId,
      projectId,
      threadId,
      isLocalDesktop,
      nodeLabel,
    });
    setInlineEdit(null);
    if (!res.ok) return;

    if (edit.kind === "rename" && res.relPath) {
      const nextPath = res.relPath;
      if (selected === edit.relPath) {
        setSelected(nextPath);
        setReadNumber((n) => n + 1);
        if (path.trim() === edit.relPath) setPath(nextPath);
      } else if (edit.isDir && selected.startsWith(`${edit.relPath}/`)) {
        setSelected(`${nextPath}${selected.slice(edit.relPath.length)}`);
        setReadNumber((n) => n + 1);
      }
      if (edit.isDir) {
        setActiveDir((prev) =>
          prev === edit.relPath
            ? nextPath
            : prev.startsWith(`${edit.relPath}/`)
              ? `${nextPath}${prev.slice(edit.relPath.length)}`
              : prev,
        );
        setExpanded((prev) => {
          const next: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (k === edit.relPath) next[nextPath] = v;
            else if (k.startsWith(`${edit.relPath}/`)) next[`${nextPath}${k.slice(edit.relPath.length)}`] = v;
            else next[k] = v;
          }
          return pruneRecordKeys(next);
        });
      }
      await refreshFiles(parentRelDir(edit.relPath));
      return;
    }

    if (edit.kind === "create_file" || edit.kind === "create_dir") {
      await refreshFiles(edit.dirRelPath);
    }
  }

  function renderTree(dir: string, depth: number) {
    const entries = dirEntries[dir] ?? [];
    const filtered = filterNeedle
      ? entries.filter((e) => entryMatchesFilter(e, filterNeedle, dirEntries, expanded, loadingDirs))
      : entries;
    const renderEntry = (entry: ProjectFileEntry) => {
      const isOpen = !!expanded[entry.relPath];
      const isLoading = !!loadingDirs[entry.relPath];
      const isRenaming =
        inlineEdit?.kind === "rename" && inlineEdit.source === "tree" && inlineEdit.relPath === entry.relPath;
      return (
        <div key={entry.relPath}>
          {isRenaming ? (
            <FileInlineEditor
              edit={inlineEdit}
              depth={depth}
              onSubmit={handleInlineSubmit}
              onCancel={() => setInlineEdit(null)}
            />
          ) : (
            <button
              type="button"
              data-project-file={entry.relPath}
              ref={located === entry.relPath ? locationButton : undefined}
              aria-current={(located === entry.relPath || (workspaceExpanded && selected === entry.relPath)) || undefined}
              onClick={() => (entry.isDir ? toggleDir(entry.relPath) : show(entry.relPath))}
              onContextMenu={(e) =>
                openContextMenu(
                  entry.isDir
                    ? { kind: "dir", relPath: entry.relPath, name: entry.name, source: "tree" }
                    : { kind: "file", relPath: entry.relPath, name: entry.name, source: "tree" },
                  e,
                )
              }
              style={{ paddingLeft: 8 + depth * 14 }}
              className="flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition-colors hover:bg-accent/60 aria-current:bg-accent"
              title={entry.relPath}
            >
              {entry.isDir ? (
                <>
                  {isOpen ? <ChevronDown size={12} className="shrink-0 text-muted-foreground" /> : <ChevronRight size={12} className="shrink-0 text-muted-foreground" />}
                  {isOpen ? <FolderOpen size={13} className="shrink-0 text-warn/80" /> : <Folder size={13} className="shrink-0 text-warn/80" />}
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">{entry.name}</span>
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <FileText size={12} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground/85">{entry.name}</span>
                  {entry.sizeBytes != null && (
                    <span className="num shrink-0 text-[10px] text-muted-foreground/70">{formatBytes(entry.sizeBytes)}</span>
                  )}
                </>
              )}
            </button>
          )}
          {entry.isDir && isOpen && (() => {
            const creatingInDir =
              inlineEdit &&
              (inlineEdit.kind === "create_file" || inlineEdit.kind === "create_dir") &&
              inlineEdit.dirRelPath === entry.relPath;
            return (
              <div>
                {creatingInDir && (
                  <FileInlineEditor
                    edit={inlineEdit}
                    depth={depth + 1}
                    onSubmit={handleInlineSubmit}
                    onCancel={() => setInlineEdit(null)}
                  />
                )}
                {isLoading && !dirEntries[entry.relPath] ? (
                  <p style={{ paddingLeft: 26 + depth * 14 }} className="py-1 text-[11px] text-muted-foreground">正在展开…</p>
                ) : (dirEntries[entry.relPath]?.length ?? 0) === 0 ? (
                  !creatingInDir && (
                    <p style={{ paddingLeft: 26 + depth * 14 }} className="py-1 text-[11px] text-muted-foreground/70">空文件夹</p>
                  )
                ) : (
                  renderTree(entry.relPath, depth + 1)
                )}
              </div>
            );
          })()}
        </div>
      );
    };
    if (filtered.length <= 500) return filtered.map(renderEntry);
    const rows = [];
    for (let offset = 0; offset < filtered.length; offset += 100) {
      const group = filtered.slice(offset, offset + 100);
      const pinnedGroup = offset === 0 || group.some((e) => e.relPath === located || (e.isDir && expanded[e.relPath]));
      rows.push(
        <DirectoryRows
          key={group[0]!.relPath}
          top={depth === 0}
          count={group.length}
          pinned={pinnedGroup}
          render={() => group.map(renderEntry)}
        />,
      );
    }
    return rows;
  }

  const rootMatches = filterNeedle
    ? (dirEntries[""] ?? []).filter((e) => entryMatchesFilter(e, filterNeedle, dirEntries, expanded, loadingDirs))
    : (dirEntries[""] ?? []);

  const gitFiles = gitStatus?.isGitRepo ? gitStatus.files : [];
  const mergedChanges = useMemo(() => {
    const gitPaths = new Set(gitFiles.map((f) => f.relPath));
    const threadOnly = files.filter((f) => !gitPaths.has(f.relPath));
    return { gitFiles, threadOnly, total: gitFiles.length + threadOnly.length };
  }, [gitFiles, files]);

  const filteredGitFiles = filterNeedle
    ? mergedChanges.gitFiles.filter(
        (f) => f.relPath.toLowerCase().includes(filterNeedle) || (f.origPath?.toLowerCase().includes(filterNeedle) ?? false),
      )
    : mergedChanges.gitFiles;

  const filteredThreadChanges = filterNeedle
    ? mergedChanges.threadOnly.filter((f) => f.relPath.toLowerCase().includes(filterNeedle))
    : mergedChanges.threadOnly;

  const activePreview = preview?.nodeId === nodeId && preview?.relPath === selected ? preview : undefined;
  const currentRelPath = activePreview?.relPath ?? selected;
  const desktopAbsPath = activePreview?.absPath
    ? (isLocalDesktop ? resolveDesktopLocalPath(activePreview.absPath, node, desktop?.platform) : null)
    : (selected && !error ? resolveLocalDesktopTarget(node, currentRelPath, rootAbsPath, desktop?.platform) : null);
  const isHtmlSelected = Boolean(selected && !selectedDeleted && isHtmlPreviewPath(currentRelPath));
  const [located, setLocated] = useState("");
  const locationButton = useRef<HTMLButtonElement>(null);
  const locating = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setLocated("");
    return () => locating.current?.abort();
  }, [nodeId, projectId, threadId]);
  useEffect(() => {
    if (located && (!selected || workspaceExpanded)) locationButton.current?.scrollIntoView?.({ block: "center" });
    return () => locating.current?.abort();
  }, [located, selected, workspaceExpanded]);

  async function revealCurrentFileInFolder() {
    if (desktopAbsPath && desktop?.showItemInFolder) {
      try { await desktop.showItemInFolder(desktopAbsPath); }
      catch (e) { toast.error(errorLabel(e)); }
      return;
    }
    if (!nodeId || node?.status !== "online") { toast.error("来源机器离线"); return; }
    if (!projectId) { toast.info("节点级文件不支持在项目目录树中定位"); return; }
    locating.current?.abort();
    const controller = new AbortController();
    locating.current = controller;
    const parts = selected.split("/");
    const dirs = parts.map((_, i) => parts.slice(0, i).join("/"));
    const entries: Record<string, ProjectFileEntry[]> = {};
    try {
      for (const [i, dir] of dirs.entries()) {
        const res = await loadProjectFiles(nodeId, projectId, dir, controller.signal, threadId);
        if (controller.signal.aborted) return;
        if (!res.entries.some((e) => e.name === parts[i] && e.isDir === (i < dirs.length - 1))) {
          throw new Error("源目录里没有找到这个路径，请刷新后重试");
        }
        entries[dir] = res.entries;
      }
      setDirEntries((m) => ({ ...m, ...entries }));
      setExpanded((m) => ({ ...m, ...Object.fromEntries(dirs.slice(1).map((dir) => [dir, true])) }));
      setTreeError("");
      setTreeUnsupported(false);
      setTab("browse");
      setLocated(selected);
      if (!workspaceExpanded) {
        setPath("");
        setSelected("");
      }
    } catch (e) {
      if (!controller.signal.aborted) toast.error(errorLabel(e));
    }
  }

  const creatingAtRoot =
    inlineEdit && (inlineEdit.kind === "create_file" || inlineEdit.kind === "create_dir") && inlineEdit.dirRelPath === "";

  return (
    <div
      data-testid="file-drawer-root"
      data-expanded={workspaceExpanded ? "true" : "false"}
      className="flex h-full min-h-0 min-w-0 flex-col bg-sidebar"
    >
      {lightbox && url && (
        <ImageLightbox
          images={[{
            src: url,
            name: selected.split("/").pop(),
            absPath: activePreview?.absPath,
            localRevealPath: desktopAbsPath ?? undefined,
            sourceMachineLabel: formatNodeSourceLabel(node),
            readOriginal: nodeId && (projectId || nodeFile?.nodeScope) ? () => loadFileRawBlob(nodeId, projectId, selected, undefined, threadId, nodeFile) : undefined,
          }]}
          close={() => setLightbox(false)}
        />
      )}
      <FileDrawerContextMenu
        menu={contextMenu}
        readOnly={Boolean(nodeFile?.nodeScope && contextMenu?.target.kind === "file" && contextMenu.target.relPath === selected)}
        isLocalDesktop={isLocalDesktop}
        isWindows={isWindows}
        nodeLabel={nodeLabel}
        onClose={() => setContextMenu(null)}
        onAction={(actionId) => void handleContextAction(actionId)}
      />
      <PermanentDeleteConfirmModal
        target={permanentDelete}
        isLocalDesktop={isLocalDesktop}
        onCancel={() => setPermanentDelete(null)}
        onConfirm={async () => {
          if (!permanentDelete) return;
          const ok = await confirmPermanentTrash(permanentDelete, {
            node, nodeId, projectId, threadId, isLocalDesktop, nodeLabel,
            onRefresh: refreshFiles,
            onAfterDelete: handleAfterDelete,
          });
          if (ok) setPermanentDelete(null);
        }}
      />

      <div className="flex h-9 shrink-0 items-center gap-2 border-b px-2.5">
        <Seg
          value={tab}
          options={[
            { v: "browse" as const, l: "项目文件" },
            { v: "changes" as const, l: mergedChanges.total ? `本轮改动 ${mergedChanges.total}` : "本轮改动" },
          ]}
          onChange={(next) => {
            setTab(next);
            if (!workspaceExpanded) {
              if (selected) setPath("");
              setSelected("");
              setSelectedDeleted(false);
              setSelectedKbRelPath(undefined);
            }
          }}
          className="flex-1 [&>button]:flex-1"
        />
      </div>

      <div className={cn("flex min-h-0 min-w-0 flex-1 overflow-hidden", workspaceExpanded ? "flex-row" : "flex-col")}>
        <div
          data-testid="file-drawer-list-pane"
          hidden={!workspaceExpanded && Boolean(selected)}
          style={workspaceExpanded ? { width: `${listWidth}px` } : undefined}
          onClick={(e) => {
            if (e.target === e.currentTarget && activeDir) setActiveDir("");
          }}
          onContextMenu={(e) => openContextMenu({ kind: "blank", dirRelPath: tab === "browse" ? activeDir : "", source: tab }, e)}
          className={cn(
            "min-h-0 space-y-2.5 overflow-auto p-3 text-xs",
            workspaceExpanded ? "shrink-0 border-r" : selected ? "hidden" : "flex-1",
          )}
        >
          <form
            className="flex items-center gap-1.5"
            onContextMenu={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              show(path);
            }}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border bg-card px-2 py-1 focus-within:border-ring">
              <Search size={12} className="shrink-0 text-muted-foreground" />
              <input
                aria-label="项目相对路径"
                className="w-full min-w-0 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder={tab === "browse" ? "搜索文件名或输入路径回车预览…" : "按文件名或路径筛选改动…"}
              />
              {path && (
                <button
                  type="button"
                  aria-label="清空路径"
                  onClick={() => setPath("")}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X size={11} />
                </button>
              )}
            </div>
            <Btn size="xs" variant="outline" disabled={!path.trim()} onClick={() => show(path)}>预览</Btn>
          </form>

          {tab === "browse" ? (
            <>
              {project && (
                <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
                  <button
                    type="button"
                    onClick={() => setActiveDir("")}
                    className="truncate text-left font-medium text-foreground/75 hover:text-foreground"
                    title={project.cwd}
                  >
                    {project.name}
                  </button>
                  {!treeUnsupported && (
                    <button
                      type="button"
                      title="刷新项目目录"
                      aria-label="刷新项目目录"
                      onClick={() => void refreshFiles("")}
                      className="rounded p-1 hover:bg-accent hover:text-foreground"
                    >
                      <RefreshCw size={11} className={loadingDirs[""] ? "animate-spin" : ""} />
                    </button>
                  )}
                </div>
              )}

              {filterNeedle && (searching || searchHits.length > 0) && (
                <FileSearchResults
                  searching={searching}
                  searchHits={searchHits}
                  searchTruncated={searchTruncated}
                  workspaceExpanded={workspaceExpanded}
                  selected={selected}
                  inlineEdit={inlineEdit}
                  onSelect={(rel) => show(rel)}
                  onContextMenu={openContextMenu}
                  onInlineSubmit={handleInlineSubmit}
                  onInlineCancel={() => setInlineEdit(null)}
                />
              )}

              {creatingAtRoot && (
                <FileInlineEditor
                  edit={inlineEdit}
                  depth={0}
                  onSubmit={handleInlineSubmit}
                  onCancel={() => setInlineEdit(null)}
                />
              )}

              {treeUnsupported ? (
                <p className="px-1 py-4 text-center leading-5 text-muted-foreground">
                  当前后台服务尚未升级目录浏览接口；可直接输入项目相对路径（如 README.md）点「预览」，升级后台后自动显示完整文件夹树。
                </p>
              ) : treeError ? (
                <AlertBanner variant="warning" role="alert" className="px-2">{treeError}</AlertBanner>
              ) : loadingDirs[""] && !dirEntries[""] ? (
                <p className="px-1 py-4 text-center text-muted-foreground">正在读取项目文件夹…</p>
              ) : (dirEntries[""]?.length ?? 0) === 0 ? (
                <p className="px-1 py-6 text-center text-muted-foreground">项目文件夹里暂无可预览文件</p>
              ) : filterNeedle && rootMatches.length === 0 && searchHits.length === 0 && !searching ? (
                <p className="px-1 py-6 text-center text-muted-foreground">没有匹配「{path.trim()}」的文件，可直接回车按路径预览</p>
              ) : (
                <div role="tree" aria-label="项目文件目录" className="space-y-0.5">
                  {renderTree("", 0)}
                </div>
              )}
            </>
          ) : (
            <FileChangesList
              gitStatus={gitStatus}
              gitLoading={gitLoading}
              gitError={gitError}
              totalChanges={mergedChanges.total}
              hasTouchedFiles={Boolean(files.length)}
              filteredGitFiles={filteredGitFiles}
              filteredThreadChanges={filteredThreadChanges}
              filterText={path.trim()}
              workspaceExpanded={workspaceExpanded}
              selected={selected}
              inlineEdit={inlineEdit}
              onRefreshGit={() => setGitRevision((n) => n + 1)}
              onSelectGitFile={(f) => show(f.relPath, undefined, "diff", { deleted: f.status === "D" })}
              onSelectTouchedFile={(rel) => show(rel, undefined, "diff")}
              onContextMenu={openContextMenu}
              onInlineSubmit={handleInlineSubmit}
              onInlineCancel={() => setInlineEdit(null)}
            />
          )}
        </div>

        {workspaceExpanded && <FileListPaneResizer width={listWidth} onChange={setListWidth} />}

        <div
          data-testid="file-drawer-preview-pane"
          hidden={!workspaceExpanded && !selected}
          className={cn("min-h-0 min-w-0 flex-1 flex-col overflow-hidden", workspaceExpanded || selected ? "flex" : "hidden")}
        >
          {selected ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-2 text-xs">
                {!workspaceExpanded && (
                  <Btn
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setPath("");
                      setSelected("");
                      setSelectedDeleted(false);
                      setSelectedKbRelPath(undefined);
                    }}
                    title="返回文件列表"
                  >
                    <ArrowLeft size={12} />
                    返回
                  </Btn>
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={selected}>{selected}</span>
                {selectedDeleted && <Tag className="shrink-0 bg-destructive/15 text-destructive">已删除</Tag>}
                {(selectedKbRelPath || nodeFile?.nodeScope) && <Tag className="shrink-0 bg-muted text-muted-foreground">{nodeFile?.nodeScope === "user_root" ? "用户目录只读" : "知识库只读"}</Tag>}
                {!selectedKbRelPath && !nodeFile?.nodeScope && (!preview || preview.kind === "text" || preview.kind === "markdown") && (
                  <div className="inline-flex shrink-0 items-center rounded-md border bg-background/60 p-0.5 text-[11px]">
                    <button
                      type="button"
                      data-testid="file-preview-mode-raw"
                      disabled={selectedDeleted}
                      aria-pressed={previewMode === "raw"}
                      title={selectedDeleted ? "文件已删除，仅可查看 Diff" : undefined}
                      onClick={() => setPreviewMode("raw")}
                      className={cn(
                        "rounded px-1.5 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                        previewMode === "raw" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      原文
                    </button>
                    <button
                      type="button"
                      data-testid="file-preview-mode-diff"
                      aria-pressed={previewMode === "diff"}
                      onClick={() => setPreviewMode("diff")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
                        previewMode === "diff" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <GitCompare size={11} />
                      Diff
                    </button>
                  </div>
                )}
                {isHtmlSelected && (
                  <Btn
                    size="xs"
                    variant="ghost"
                    data-testid="file-drawer-open-browser"
                    title="在系统浏览器中打开"
                    disabled={!nodeId}
                    onClick={() =>
                      void openHtmlPreviewInBrowser({
                        nodeId,
                        projectId,
                        threadId,
                        relPath: selectedKbRelPath ? undefined : currentRelPath,
                        kbRelPath: selectedKbRelPath ?? activePreview?.kbRelPath,
                        absPath: activePreview?.absPath,
                      })
                    }
                    className="shrink-0 gap-1 px-1.5"
                  >
                    <ExternalLink size={12} />
                    <span>在浏览器打开</span>
                  </Btn>
                )}
                <Btn
                  size="xs"
                  variant="ghost"
                  data-testid="file-drawer-reveal-folder"
                  title={desktopAbsPath ? "在文件夹中打开" : "在 Syn 定位"}
                  disabled={selectedDeleted || Boolean(selectedKbRelPath)}
                  onClick={() => void revealCurrentFileInFolder()}
                  className="shrink-0 gap-1 px-1.5"
                >
                  <FolderOpen size={12} />
                  <span>{desktopAbsPath ? "在文件夹中打开" : "在 Syn 定位"}</span>
                </Btn>
                <Btn
                  size="xs"
                  variant="ghost"
                  title="重新读取文件内容"
                  onClick={() => setReadNumber((n) => n + 1)}
                  className="size-6 justify-center px-0"
                >
                  <RefreshCw size={12} />
                </Btn>
              </div>
              <div
                ref={previewScrollRef}
                onContextMenu={(e) => { if (nodeFile?.nodeScope) openContextMenu({ kind: "file", relPath: selected, name: selected.split("/").at(-1)!, source: "tree" }, e); }}
                data-testid="file-preview-scroll"
                onScroll={() => {
                  if (previewScrollRef.current) {
                    previewScrollTopRef.current[previewScrollKey] = previewScrollRef.current.scrollTop;
                  }
                }}
                className={cn(
                  "min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden text-xs",
                  workspaceExpanded ? "px-5 py-4 sm:px-7 sm:py-5" : "p-3",
                )}
              >
                {error && !selectedDeleted && previewMode === "raw" && (
                  errorInfo ? (
                    <AlertBanner variant="warning" role="alert" data-file-error-kind={errorInfo.kind}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{error}</span>
                        <button type="button" className="underline" onClick={() => setReadNumber((n) => n + 1)}>重试</button>
                        <button
                          type="button"
                          className="underline"
                          onClick={() => void navigator.clipboard.writeText(activePreview?.absPath || selected).then(() => toast.success("已复制源路径"), () => toast.error("复制失败"))}
                        >
                          复制源路径
                        </button>
                        {errorInfo.kind === "preview_forbidden" && desktopAbsPath && desktop?.showItemInFolder && (
                          <button type="button" className="underline" onClick={() => void desktop.showItemInFolder(desktopAbsPath)}>
                            {desktop.platform === "darwin" ? "在访达显示" : "在文件夹显示"}
                          </button>
                        )}
                      </div>
                    </AlertBanner>
                  ) : (
                    <AlertBanner variant="warning" role="alert">{error}</AlertBanner>
                  )
                )}
                {previewMode === "diff" ? (
                  <FileDiffCard
                    selected={selected}
                    diffData={diffData}
                    diffLoading={diffLoading}
                    diffError={diffError}
                    nodeId={nodeId}
                    threadId={thread?.threadId}
                  />
                ) : (
                  <>
                    {!preview && !error && <p className="text-muted-foreground">正在读取…</p>}
                    {activePreview && preview && (
                      <FileRawPreviewCard
                        preview={preview}
                        expanded={workspaceExpanded}
                        node={node}
                        nodeId={nodeId}
                        projectId={project?.projectId ?? projectId}
                        threadId={threadId}
                        desktopAbsPath={desktopAbsPath}
                        nodeLabel={nodeLabel}
                        selectedKbRelPath={selectedKbRelPath}
                        nodeScope={nodeFile?.nodeScope} nodePath={nodeFile?.nodePath}
                        targetLine={targetLine}
                        focusLine={focusLine}
                        readNumber={readNumber}
                        url={url}
                        selected={selected}
                        playback={playback}
                        setUrl={setUrl}
                        setError={setError}
                        setLightbox={setLightbox}
                        onOpenKbDoc={(rel) => show(rel, undefined, "raw", { kbRelPath: rel })}
                      />
                    )}
                  </>
                )}
              </div>
            </>
          ) : (
            <div data-testid="file-preview-empty" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
              <FileText size={24} className="opacity-40" />
              <p>从左侧选择文件以预览内容或查看 Diff</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
