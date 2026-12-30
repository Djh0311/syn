import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import {
  classifyMessageFileError,
  formatNodeSourceLabel,
  isNodeExplicitlyOffline,
  MessageOriginContext,
  MessageShellContext,
  openMessageFileTarget,
  resolveMatchTargetNodeId,
  watchProjectFileLinks,
} from "../../../store/messageFiles";
import { Copy, ExternalLink, FolderOpen } from "lucide-react";
import { toast } from "sonner";
import { parseFileReference, type ResolvedCandidateResult, type ResolvedFileMatch } from "../../../../shared/fileLinkProtocol";
import type { MessageSourceOrigin } from "../../../../shared/protocol";
import { createFileObjectUrl, fileBlobForUrl, releaseFileObjectUrl } from "../../../store/fileObjectUrl";
import { client, loadFilePreview, loadFileRawBlob, loadFileRawBlobUrl, useWorkbench } from "../../../store/workbenchStore";
import { AnchoredPopover } from "../../../ui";
import {
  ImageLightbox,
  collectMessageLightboxImages,
  imageReferences,
  isRemoteHttpImageUrl,
  safeImageSource,
  type GalleryImage,
} from "../../ImageLightbox";
import {
  invalidateMessageFiles,
  isBareFileCandidate,
  isImageCandidatePath,
  peekMessageFiles,
  resolveDesktopLocalPath,
  resolveKbDocLink,
  resolveMessageFiles,
} from "../../fileLinks";
import {
  extractHtmlAbsPath,
  isHtmlPreviewPath,
  openHtmlHrefCandidate,
  openHtmlPreviewInBrowser,
  resolveDesktopPlatform,
  resolveKbHtmlRelPath,
  tryOpenResolvedHtmlMatch,
} from "../../htmlPreviewLink";
import {
  displayImageLabel,
  extractLocalAbsolutePath,
  MatchesContext,
  MediaVariantContext,
  MessageContext,
  type MediaVariant,
} from "./markdownContext";

export function FileBatch({ paths, children }: { paths: string; children?: ReactNode }) {
  const msgCtx = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const nodeId = originCtx?.nodeId ?? msgCtx.nodeId;
  const projectId = originCtx?.projectId ?? msgCtx.projectId;
  const threadId = originCtx?.threadId ?? msgCtx.threadId;
  const { messageId, isStreaming } = msgCtx;
  const [nonce, setNonce] = useState(0);
  const isEmpty = paths === "[]";
  const initialCached =
    !isEmpty && nodeId && messageId && !isStreaming && !originCtx?.offline
      ? peekMessageFiles(nodeId, projectId, threadId, messageId, JSON.parse(paths))
      : undefined;
  const [results, setResults] = useState<ResolvedCandidateResult[]>(() => initialCached?.results ?? []);
  const [loaded, setLoaded] = useState<boolean>(() => Boolean(initialCached) || (!isStreaming && isEmpty));
  const [error, setError] = useState(false);
  const [reason, setReason] = useState("");
  const status = useWorkbench((s) => nodeId ? s.nodes[nodeId]?.status : undefined);
  const isOriginOffline = Boolean(originCtx?.offline || (nodeId && isNodeExplicitlyOffline(status)));
  const changes = useWorkbench((s) => !isEmpty && nodeId && threadId
    ? s.nodes[nodeId]?.snapshot?.touchedFilesByThread?.[threadId] : undefined);
  const touched = useMemo(() => {
    if (!changes?.length || isEmpty) return "";
    const names = new Set((JSON.parse(paths) as string[]).map(p => parseFileReference(p)?.file.split("/").at(-1)));
    return changes.filter(f => names.has(f.relPath.split("/").at(-1))).map(f => f.relPath + ":" + f.updatedAt).join("|");
  }, [paths, changes, isEmpty]);

  const refresh = useCallback(() => {
    const candidates: string[] = JSON.parse(paths);
    if (!nodeId || !messageId || !candidates.length) {
      setNonce((n) => n + 1);
      return;
    }
    invalidateMessageFiles(nodeId, projectId, threadId, messageId, candidates);
    setError(false);
    setNonce((n) => n + 1);
  }, [paths, nodeId, projectId, threadId, messageId]);

  useEffect(() => {
    if (nodeId && projectId && !isEmpty && !isStreaming && !isOriginOffline) return watchProjectFileLinks(nodeId, projectId, refresh);
  }, [nodeId, projectId, isEmpty, isStreaming, isOriginOffline, refresh]);

  const lastTouched = useRef(touched);
  useEffect(() => {
    if (lastTouched.current !== touched) refresh();
    lastTouched.current = touched;
  }, [touched, refresh]);

  useEffect(() => {
    if (isEmpty || isStreaming || !messageId) {
      const nextLoaded = !isStreaming && isEmpty;
      setResults((prev) => (prev.length ? [] : prev));
      setError((prev) => (prev ? false : prev));
      setLoaded((prev) => (prev === nextLoaded ? prev : nextLoaded));
      return;
    }
    if (isOriginOffline) {
      setResults([]);
      setReason(classifyMessageFileError(undefined, { nodeStatus: "offline" }).label);
      setError(true);
      setLoaded(true);
      return;
    }
    if (!nodeId) {
      setResults((prev) => (prev.length ? [] : prev));
      setError(false);
      setLoaded(false);
      return;
    }
    const candidates: string[] = JSON.parse(paths);
    if (!candidates.length) {
      setResults((prev) => (prev.length ? [] : prev));
      setError((prev) => (prev ? false : prev));
      setLoaded((prev) => (prev ? prev : true));
      return;
    }
    const cached = peekMessageFiles(nodeId, projectId, threadId, messageId, candidates);
    if (cached) {
      setResults(cached.results);
      setError(false);
      setLoaded(true);
      return;
    }
    setLoaded(false);
    setError(false);
    let active = true;
    void resolveMessageFiles(nodeId, projectId, threadId, messageId, candidates).then(
      (batch) => {
        if (active) {
          setResults(batch.results);
          setError(false);
          setLoaded(true);
        }
      },
      (e) => {
        if (active) {
          setReason(classifyMessageFileError(e, { nodeStatus: status }).label);
          setResults([]);
          setError(true);
          setLoaded(true);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [paths, nodeId, projectId, threadId, messageId, isStreaming, nonce, status, isOriginOffline]);

  const value = useMemo(() => ({ results, loaded, error, reason, refresh }), [results, loaded, error, reason, refresh]);
  return <MatchesContext.Provider value={value}>{children}</MatchesContext.Provider>;
}

async function revealOutsidePath(_absPath: string, revealTarget?: string | null) {
  const desktop = window.synDesktop;
  if (!desktop?.showItemInFolder || !revealTarget) {
    toast.error("无法在文件夹中显示");
    return;
  }
  try {
    await desktop.showItemInFolder(revealTarget);
    toast.success("已在文件夹中显示");
  } catch {
    toast.error("无法在文件夹中显示");
  }
}

async function copyOutsidePath(absPath: string) {
  try {
    await navigator.clipboard.writeText(absPath);
    toast.success("已复制路径");
  } catch {
    toast.error("复制失败");
  }
}

function OutsidePathPopover({
  open,
  onClose,
  anchorRef,
  absPath,
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  absPath: string;
}) {
  const { nodeId, projectId, threadId } = useContext(MessageContext);
  const node = useWorkbench((s) => (nodeId ? s.nodes[nodeId] : undefined));
  const platform = resolveDesktopPlatform();
  const revealTarget = resolveDesktopLocalPath(absPath, node, platform || undefined);
  const revealLabel = platform === "darwin" ? "在访达显示" : "在文件夹显示";
  const canOpenHtml = Boolean(nodeId && isHtmlPreviewPath(absPath));
  return (
    <AnchoredPopover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      placement="bottom"
      align="start"
      gap={6}
      topSafeInset={40}
      restoreFocusOnClose
      role="dialog"
      ariaLabel="项目外路径操作"
      dataTestId="outside-path-popover"
      className="select-none w-max min-w-[220px] max-w-[min(360px,calc(100vw-16px))] rounded-xl border bg-card p-2.5 text-xs shadow-xl"
    >
      <div className="mb-2 flex items-start gap-1.5 border-b border-border/60 pb-1.5">
        <span className="mt-0.5 shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          项目外
        </span>
        <span
          data-testid="outside-path-full"
          className="min-w-0 flex-1 break-all font-mono text-[11px] leading-snug text-foreground/90"
          title={absPath}
        >
          {absPath}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {canOpenHtml && nodeId && (
          <button
            type="button"
            aria-label="在浏览器打开"
            title={"在浏览器打开：" + absPath}
            onClick={() => {
              onClose();
              void openHtmlPreviewInBrowser({ nodeId, projectId, threadId, absPath });
            }}
            className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border bg-background/70 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
            <span>在浏览器打开</span>
          </button>
        )}
        <button
          type="button"
          aria-label="复制路径"
          title={"复制路径：" + absPath}
          onClick={() => {
            onClose();
            void copyOutsidePath(absPath);
          }}
          className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border bg-background/70 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          <Copy className="size-3.5 shrink-0 text-muted-foreground" />
          <span>复制路径</span>
        </button>
        {revealTarget && (
          <button
            type="button"
            aria-label="在文件夹显示"
            title={`${revealLabel}：` + revealTarget}
            onClick={() => {
              onClose();
              void revealOutsidePath(absPath, revealTarget);
            }}
            className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border bg-background/70 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{revealLabel}</span>
          </button>
        )}
      </div>
    </AnchoredPopover>
  );
}

function OutsidePathChip({ absPath, children }: { absPath: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [absPath]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-outside-path-chip={absPath}
        title={absPath}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline cursor-pointer rounded-[5px] border-0 bg-transparent p-0 text-left align-baseline [&_code]:transition-colors hover:[&_code]:border-foreground/30 hover:[&_code]:bg-accent/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
          open ? "[&_code]:border-foreground/35 [&_code]:bg-accent/80" : ""
        }`}
      >
        <code>{children}</code>
      </button>
      <OutsidePathPopover open={open} onClose={() => setOpen(false)} anchorRef={buttonRef} absPath={absPath} />
    </>
  );
}

export function OutsideImageNotice({ label, candidate }: { label?: ReactNode; candidate?: string }) {
  const { nodeId } = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const effectiveNodeId = nodeId ?? originCtx?.nodeId;
  const node = useWorkbench((s) => (effectiveNodeId ? s.nodes[effectiveNodeId] : undefined));
  const isLocal = Boolean(node?.config.isLocal);
  const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
  const absPath = extractLocalAbsolutePath(candidate);
  const platform = resolveDesktopPlatform();
  const revealTarget = absPath ? resolveDesktopLocalPath(absPath, node, platform || undefined) : null;
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [absPath, isLocal]);

  if (absPath && isLocal && desktop && revealTarget) {
    return (
      <>
        <button
          ref={buttonRef}
          type="button"
          data-image-rejected="outside"
          data-file-error-kind="preview_forbidden"
          title={absPath}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`inline-block cursor-pointer rounded bg-warn/10 px-2 py-0.5 text-xs text-warn transition-colors hover:bg-warn/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
            open ? "bg-warn/20 ring-1 ring-warn/40" : ""
          }`}
        >
          {label}（当前无权预览）
        </button>
        <OutsidePathPopover open={open} onClose={() => setOpen(false)} anchorRef={buttonRef} absPath={absPath} />
      </>
    );
  }
  return (
    <span
      data-image-rejected="outside"
      data-file-error-kind="preview_forbidden"
      title={absPath ? `当前无权预览（项目外路径：${absPath}）` : "当前无权预览（项目外路径）"}
      className="inline-flex flex-wrap items-center gap-1.5 rounded bg-warn/10 px-2 py-0.5 text-xs text-warn"
    >
      <span>{label}（当前无权预览）</span>
    </span>
  );
}

export function ResolvedImageSlot({
  candidate,
  children,
  fallbackAlt,
  externalUrl,
}: {
  candidate: string;
  children?: ReactNode;
  fallbackAlt?: string;
  externalUrl?: string;
}) {
  const { results, loaded, error, reason, refresh } = useContext(MatchesContext);
  const msgCtx = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const nodeId = originCtx?.nodeId ?? msgCtx.nodeId;
  const projectId = originCtx?.projectId ?? msgCtx.projectId;
  const threadId = originCtx?.threadId ?? msgCtx.threadId;
  const { isStreaming } = msgCtx;
  const nodeStatus = useWorkbench((s) => (nodeId ? s.nodes[nodeId]?.status : undefined));
  const [chosenMatch, setChosenMatch] = useState<ResolvedFileMatch>();
  useEffect(() => setChosenMatch(undefined), [candidate, nodeId, projectId, threadId]);

  const result = results.find((r) => r.candidate === candidate);
  const labelText = fallbackAlt || candidate;

  if (isStreaming) {
    return <code>{children ?? labelText}</code>;
  }
  if (originCtx?.offline || (error && (!nodeId || isNodeExplicitlyOffline(nodeStatus)))) {
    const info = classifyMessageFileError(undefined, { nodeStatus: "offline" });
    return (
      <span
        data-image-rejected="resolve-error"
        data-file-error-kind={info.kind}
        className="inline-flex flex-wrap items-center gap-2 rounded bg-warn/10 px-2 py-0.5 text-xs text-warn"
      >
        <span>{info.label}：{children ?? labelText}</span>
        <button type="button" className="underline" onClick={refresh}>重试</button>
        <button type="button" className="underline" onClick={() => void copyOutsidePath(candidate)}>复制源路径</button>
      </span>
    );
  }
  if (!nodeId || !loaded) {
    return <code>{children ?? labelText}</code>;
  }
  if (error) {
    const info = classifyMessageFileError(reason || undefined, { nodeStatus });
    return (
      <span
        data-image-rejected="resolve-error"
        data-file-error-kind={info.kind}
        className="inline-flex flex-wrap items-center gap-2 rounded bg-warn/10 px-2 py-0.5 text-xs text-warn"
      >
        <span>{reason || info.label}：{children ?? labelText}</span>
        <button type="button" className="underline" onClick={refresh}>重试</button>
        <button type="button" className="underline" onClick={() => void copyOutsidePath(candidate)}>复制源路径</button>
      </span>
    );
  }
  if (!result) {
    return <code>{children ?? labelText}</code>;
  }
  if (result.errorKind === "node_offline") {
    return (
      <span
        data-image-rejected="offline"
        data-file-error-kind="node_offline"
        className="inline-flex flex-wrap items-center gap-2 rounded bg-warn/10 px-2 py-0.5 text-xs text-warn"
      >
        <span>来源设备离线：{children ?? labelText}</span>
        <button type="button" className="underline" onClick={refresh}>重试</button>
        <button type="button" className="underline" onClick={() => void copyOutsidePath(candidate)}>复制源路径</button>
      </span>
    );
  }
  if (result.status === "outside" || result.errorKind === "preview_forbidden") {
    return <OutsideImageNotice label={children ?? labelText} candidate={candidate} />;
  }
  if (result.status === "missing") {
    const bare = isBareFileCandidate(candidate);
    const info = classifyMessageFileError(undefined, { status: "missing", isBareFilename: bare, incomplete: result.incomplete });
    return (
      <span
        data-image-rejected="missing"
        data-file-error-kind={result.errorKind ?? info.kind}
        className="inline-flex flex-wrap items-center gap-2 rounded bg-warn/10 px-2 py-0.5 text-xs text-warn"
      >
        <span>
          {info.label}
          {info.kind === "ambiguous_location" ? "（请提供所在目录）" : ""}：{children ?? labelText}
        </span>
        <button type="button" className="underline" onClick={refresh}>重试</button>
        {info.kind !== "ambiguous_location" && (
          <button type="button" className="underline" onClick={() => void copyOutsidePath(candidate)}>复制源路径</button>
        )}
      </span>
    );
  }
  if (result.status === "ambiguous") {
    if (chosenMatch) {
      const chosenNodeScope = chosenMatch.scope === "kb" || chosenMatch.scope === "user_root" ? chosenMatch.scope : undefined;
      return (
        <ProjectImage
          src={chosenMatch.relPath}
          alt={chosenMatch.relPath}
          verifiedAbsPath={chosenMatch.absPath}
          contextNodeId={chosenMatch.targetNodeId}
          contextMachineId={chosenMatch.targetMachineId}
          contextProjectId={chosenMatch.targetProjectId ?? projectId}
          contextThreadId={chosenMatch.targetProjectId ? chosenMatch.targetThreadId : threadId}
          nodeScope={chosenNodeScope}
          nodePath={chosenMatch.nodePath ?? chosenMatch.absPath}
          externalUrl={externalUrl}
        />
      );
    }
    return (
      <span
        data-image-rejected="ambiguous"
        data-file-error-kind="ambiguous_location"
        className="inline-flex flex-wrap items-center gap-1.5 rounded border bg-card px-2 py-1 text-xs text-muted-foreground"
      >
        <span>位置不明确，请选择要预览的路径：</span>
        {result.incomplete && <span className="p-1 text-muted-foreground">仅列出已查到的文件</span>}
        {result.matches.slice(0, 5).map((m) => (
          <button
            key={m.relPath}
            type="button"
            className="rounded bg-accent/60 px-1.5 py-0.5 underline hover:text-foreground"
            onClick={() => setChosenMatch(m)}
          >
            {m.relPath}
          </button>
        ))}
        <button type="button" className="underline" onClick={refresh}>重试</button>
      </span>
    );
  }
  const matched = result.matches[0];
  if (!matched) return <code>{children ?? labelText}</code>;
  const matchedNodeScope = matched.scope === "kb" || matched.scope === "user_root" ? matched.scope : undefined;
  return (
    <ProjectImage
      src={matched.relPath}
      alt={fallbackAlt || matched.relPath}
      verifiedAbsPath={matched.absPath}
      contextNodeId={matched.targetNodeId}
      contextMachineId={matched.targetMachineId}
      contextProjectId={matched.targetProjectId ?? projectId}
      contextThreadId={matched.targetProjectId ? matched.targetThreadId : threadId}
      nodeScope={matchedNodeScope}
      nodePath={matched.nodePath ?? matched.absPath}
      externalUrl={externalUrl}
    />
  );
}

export function FileLink({ path, children, choice }: { path: string; children?: ReactNode; choice?: ResolvedCandidateResult }) {
  const { results, loaded, error, reason, refresh } = useContext(MatchesContext);
  const msgCtx = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const shell = useContext(MessageShellContext);
  const nodeId = originCtx?.nodeId ?? msgCtx.nodeId;
  const projectId = originCtx?.projectId ?? msgCtx.projectId;
  const threadId = originCtx?.threadId ?? msgCtx.threadId;
  const { kbDocPath, kbPaths, onOpenKbDoc } = msgCtx;
  const node = useWorkbench((s) => (nodeId ? s.nodes[nodeId] : undefined));
  const isLocal = Boolean(node?.config.isLocal);
  const [expanded, setExpanded] = useState(Boolean(choice));
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (isImageCandidatePath(path)) {
    return <ResolvedImageSlot candidate={path}>{children}</ResolvedImageSlot>;
  }
  const directKbHtmlRel = kbDocPath && isHtmlPreviewPath(path) ? resolveKbHtmlRelPath(path, kbDocPath) : null;
  if (directKbHtmlRel && nodeId) {
    return (
      <button type="button" className="underline underline-offset-2" onClick={() => void openHtmlPreviewInBrowser({ nodeId, projectId, threadId, kbRelPath: directKbHtmlRel })}>
        {children}
      </button>
    );
  }
  const directKbRel = onOpenKbDoc && kbDocPath ? resolveKbDocLink(path, kbDocPath, kbPaths) : null;
  if (directKbRel) {
    return (
      <button type="button" className="underline underline-offset-2" onClick={() => onOpenKbDoc!(directKbRel)}>
        {children}
      </button>
    );
  }

  const result = choice ?? results.find((r) => r.candidate === path);
  if (originCtx?.offline) {
    const info = classifyMessageFileError(undefined, { nodeStatus: "offline" });
    return (
      <span data-file-error-kind={info.kind} className="inline-flex flex-wrap items-center gap-1.5">
        <code>{children}</code>
        <span className="text-xs text-muted-foreground">
          {info.label}{" "}
          <button type="button" className="underline" onClick={refresh}>重试</button>{" "}
          <button type="button" className="underline" onClick={() => void copyOutsidePath(path)}>复制源路径</button>
        </span>
      </span>
    );
  }
  if (!nodeId || !result?.matches.length || !["resolved", "ambiguous"].includes(result.status)) {
    const desktop = typeof window !== "undefined" ? window.synDesktop : undefined;
    const htmlAbs = result?.status === "outside" && isHtmlPreviewPath(path) ? extractHtmlAbsPath(path) : null;
    if (nodeId && htmlAbs) {
      if (desktop && isLocal) {
        return <OutsidePathChip absPath={htmlAbs}>{children}</OutsidePathChip>;
      }
      return (
        <button type="button" className="underline underline-offset-2" onClick={() => void openHtmlPreviewInBrowser({ nodeId, projectId, threadId, absPath: htmlAbs })}>
          {children}
        </button>
      );
    }
    if (result?.errorKind === "node_offline") {
      return (
        <span data-file-error-kind="node_offline" className="inline-flex flex-wrap items-center gap-1.5">
          <code>{children}</code>
          <span className="text-xs text-muted-foreground">
            来源设备离线{" "}
            <button type="button" className="underline" onClick={refresh}>重试</button>{" "}
            <button type="button" className="underline" onClick={() => void copyOutsidePath(path)}>复制源路径</button>
          </span>
        </span>
      );
    }
    const codeNode = (
      <code
        title={result?.status === "outside" ? "项目外文件，不提供预览" : undefined}
        data-file-error-kind={result?.status === "outside" || result?.errorKind === "preview_forbidden" ? "preview_forbidden" : undefined}
      >
        {children}
      </code>
    );
    if (result?.status === "outside" || result?.errorKind === "preview_forbidden") {
      const absPath = extractLocalAbsolutePath(path);
      if (absPath && desktop && isLocal) {
        return <OutsidePathChip absPath={absPath}>{children}</OutsidePathChip>;
      }
      if (absPath) {
        return (
          <span data-file-error-kind="preview_forbidden" className="inline-flex flex-wrap items-center gap-1.5">
            {codeNode}
            <span className="text-xs text-muted-foreground">当前无权预览</span>
          </span>
        );
      }
      return codeNode;
    }
    if (nodeId && loaded && (error || result?.status === "missing")) {
      const info = error
        ? classifyMessageFileError(reason || undefined, { nodeStatus: node?.status })
        : classifyMessageFileError(result, {
            status: "missing",
            isBareFilename: isBareFileCandidate(path),
            incomplete: result?.incomplete,
          });
      return (
        <span data-file-error-kind={result?.errorKind ?? info.kind} className="inline-flex flex-wrap items-center gap-1.5">
          {codeNode}
          <span className="text-xs text-muted-foreground">
            {info.label}
            {info.kind === "ambiguous_location" ? "（请提供目录）" : ""}{" "}
            <button type="button" className="underline" onClick={refresh}>重试</button>
            {info.kind !== "ambiguous_location" && (
              <>
                {" "}
                <button type="button" className="underline" onClick={() => void copyOutsidePath(path)}>复制源路径</button>
              </>
            )}
          </span>
        </span>
      );
    }
    return codeNode;
  }
  const open = (match: ResolvedFileMatch) => {
    setExpanded(false);
    const resolvedTarget = resolveMatchTargetNodeId(match, nodeId, useWorkbench.getState().nodes);
    if (resolvedTarget.offline || !resolvedTarget.nodeId) {
      toast.error("来源设备离线，暂无法打开该文件");
      return;
    }
    const targetNodeId = resolvedTarget.nodeId;
    const nodeScope = match.scope === "kb" || match.scope === "user_root" ? match.scope : undefined;
    if (tryOpenResolvedHtmlMatch({ nodeId: targetNodeId, projectId, threadId, match, onOpenKbDoc })) return;
    if (match.kbRelPath && onOpenKbDoc && /\.mdx?$/i.test(match.kbRelPath)) {
      onOpenKbDoc(match.kbRelPath);
      return;
    }
    if (nodeScope) {
      void openMessageFileTarget({ nodeId: targetNodeId, nodeScope, nodePath: match.nodePath ?? match.absPath,
        relPath: match.relPath, line: result.line, shell });
      return;
    }
    if (match.kbRelPath) {
      if (onOpenKbDoc) onOpenKbDoc(match.kbRelPath);
      else if (projectId) {
        void openMessageFileTarget({ nodeId: targetNodeId, projectId, threadId, relPath: match.kbRelPath, kbRelPath: match.kbRelPath, shell });
      }
      return;
    }
    const targetProject = match.targetProjectId ?? projectId;
    if (!targetProject) return;
    void openMessageFileTarget({
      nodeId: targetNodeId,
      projectId: targetProject,
      threadId: (match.targetProjectId ? match.targetThreadId : threadId) ?? null,
      relPath: match.relPath,
      line: result.line,
      shell,
    });
  };
  const multiple = result.status === "ambiguous";
  return (
    <span className="relative">
      <button
        ref={buttonRef}
        type="button"
        className="underline underline-offset-2"
        aria-expanded={multiple ? expanded : undefined}
        onClick={() => (multiple ? setExpanded(!expanded) : open(result.matches[0]))}
      >
        {children}
      </button>
      <AnchoredPopover
        open={expanded}
        onClose={() => setExpanded(false)}
        anchorRef={buttonRef}
        placement="bottom"
        align="start"
        gap={4}
        topSafeInset={40}
        role="menu"
        ariaLabel="选择匹配文件"
        className="grid max-w-[min(360px,calc(100vw-16px))] rounded-lg border bg-card p-1.5 text-xs shadow-xl"
      >
        {result.incomplete && <span className="p-2 text-muted-foreground">仅列出已查到的文件</span>}
        {result.matches.slice(0, 5).map((m) => (
          <button
            key={JSON.stringify([m.targetNodeId, m.scope, m.absPath, m.targetProjectId, m.targetThreadId])}
            type="button"
            role="menuitem"
            title={m.absPath}
            className="truncate rounded px-2 py-1 text-left hover:bg-accent"
            onClick={() => open(m)}
          >
            {result.matches.some(x => x !== m && x.relPath === m.relPath) ? m.absPath : m.relPath}
          </button>
        ))}
      </AnchoredPopover>
    </span>
  );
}

export function ExtractedMediaGroup({ count, children }: { count: number; children?: ReactNode }) {
  const variant: MediaVariant = count >= 2 ? "gallery" : "card";
  return (
    <MediaVariantContext.Provider value={variant}>
      <div
        data-markdown-media-group="true"
        data-markdown-gallery={variant}
        className={
          variant === "gallery"
            ? count === 2
              ? "my-2.5 grid max-w-xl grid-cols-2 gap-2.5"
              : "my-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-3"
            : "my-2.5"
        }
      >
        {children}
      </div>
    </MediaVariantContext.Provider>
  );
}

export function HtmlHrefLink({ href, children }: { href: string; children?: ReactNode }) {
  const { nodeId, projectId, threadId, kbDocPath } = useContext(MessageContext);
  const scope = JSON.stringify([nodeId, projectId, threadId, kbDocPath, href]);
  const [choice, setChoice] = useState<{ scope: string; result: ResolvedCandidateResult }>();
  if (!nodeId) return <code>{children}</code>;
  if (choice?.scope === scope) return <FileLink path={href} choice={choice.result}>{children}</FileLink>;
  return (
    <button type="button" className="underline underline-offset-2" onClick={() => void openHtmlHrefCandidate({
      nodeId, projectId, threadId, kbDocPath, href, onAmbiguous: result => setChoice({ scope, result }),
    })}>
      {children}
    </button>
  );
}

export function InlineDataImage({
  src,
  alt,
  rawSrc,
  externalUrl,
}: {
  src: string;
  alt?: string;
  rawSrc?: string;
  externalUrl?: string;
}) {
  const { openGallery } = useContext(MessageContext);
  const variant = useContext(MediaVariantContext);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [localGallery, setLocalGallery] = useState<{ items: GalleryImage[]; initialIndex: number }>();
  const label = displayImageLabel(alt, rawSrc);
  const safeExternalUrl = externalUrl && isRemoteHttpImageUrl(externalUrl) ? externalUrl.trim() : undefined;
  const item = useMemo<GalleryImage>(
    () => ({
      src,
      name: label,
      ...(safeExternalUrl ? { externalUrl: safeExternalUrl } : {}),
    }),
    [src, label, safeExternalUrl],
  );

  useEffect(() => {
    if (imgRef.current) imageReferences.set(imgRef.current, item);
  }, [item]);

  if (!safeImageSource(src)) return null;

  const rememberImage = (el: HTMLImageElement | null) => {
    imgRef.current = el;
    if (el) imageReferences.set(el, item);
  };

  const handleOpen = (e: MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.focus({ preventScroll: true });
    const clickedImg =
      imgRef.current ?? e.currentTarget.querySelector<HTMLImageElement>('img[data-lightbox-image="true"]');
    const collected = collectMessageLightboxImages(e.currentTarget, clickedImg, item);
    if (openGallery) openGallery(collected);
    else setLocalGallery(collected);
  };

  const trigger = (imgClass: string, btnClass: string) => (
    <button
      type="button"
      className={btnClass}
      onClick={handleOpen}
      aria-label={"放大图片 " + (alt || "")}
    >
      <img ref={rememberImage} data-lightbox-image="true" src={src} alt={alt || "图片"} className={imgClass} />
    </button>
  );

  const lightbox = localGallery ? (
    <ImageLightbox
      images={localGallery.items}
      initialIndex={localGallery.initialIndex}
      close={() => setLocalGallery(undefined)}
    />
  ) : null;

  if (variant === "gallery") {
    return (
      <>
        <figure className="group m-0 overflow-hidden rounded-lg border bg-card/60">
          {trigger(
            "h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]",
            "block aspect-[4/3] w-full overflow-hidden bg-muted/20",
          )}
          <figcaption className="truncate border-t bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground" title={label}>
            {label}
          </figcaption>
        </figure>
        {lightbox}
      </>
    );
  }
  return (
    <>
      <figure className="m-0 w-fit max-w-full overflow-hidden rounded-xl border bg-card/60">
        {trigger("block max-h-72 w-auto max-w-full object-contain", "block max-w-md overflow-hidden bg-muted/20")}
        <figcaption className="flex items-center justify-between gap-3 border-t bg-card/85 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate" title={label}>{label}</span>
        </figcaption>
      </figure>
      {lightbox}
    </>
  );
}

export function ProjectImage({
  src,
  alt,
  mimeType,
  contextNodeId,
  contextMachineId,
  contextProjectId,
  contextThreadId,
  verifiedAbsPath,
  nodeScope,
  nodePath,
  sourceOrigin,
  externalUrl,
}: {
  src: string;
  alt: string;
  mimeType?: string;
  contextNodeId?: string;
  contextMachineId?: string;
  contextProjectId?: string;
  contextThreadId?: string;
  verifiedAbsPath?: string;
  nodeScope?: "kb" | "user_root";
  nodePath?: string;
  sourceOrigin?: MessageSourceOrigin;
  externalUrl?: string;
}) {
  const msgCtx = useContext(MessageContext);
  const originCtx = useContext(MessageOriginContext);
  const nodes = useWorkbench((s) => s.nodes);
  const fallbackNodeId = originCtx?.nodeId ?? msgCtx.nodeId;
  const originResolution = useMemo(() => {
    if (contextNodeId || contextMachineId) {
      return resolveMatchTargetNodeId(
        { targetNodeId: contextNodeId, targetMachineId: contextMachineId },
        fallbackNodeId,
        nodes,
      );
    }
    const explicitMachineId = sourceOrigin?.machineId ?? originCtx?.machineId;
    if (!explicitMachineId && !fallbackNodeId) return { nodeId: undefined, offline: false };
    return resolveMatchTargetNodeId(
      { targetNodeId: fallbackNodeId, targetMachineId: explicitMachineId },
      undefined,
      nodes,
    );
  }, [contextNodeId, contextMachineId, fallbackNodeId, sourceOrigin?.machineId, originCtx?.machineId, nodes]);
  const resolvedNodeId = originResolution.nodeId ?? undefined;
  const node = resolvedNodeId ? nodes[resolvedNodeId] : undefined;
  const ownProjectId = sourceOrigin?.projectId ?? originCtx?.projectId ?? msgCtx.projectId;
  const isCrossProject = Boolean(contextProjectId && ownProjectId && contextProjectId !== ownProjectId);
  const candidateThreadId = isCrossProject
    ? contextThreadId
    : (contextThreadId ?? sourceOrigin?.threadId ?? originCtx?.threadId ?? msgCtx.threadId);
  const candidateThread = candidateThreadId
    ? node?.snapshot?.threads.find((t) => t.threadId === candidateThreadId)
    : undefined;
  const resolvedProjectId = contextProjectId ?? ownProjectId ?? candidateThread?.projectId;
  const effectiveThreadId =
    candidateThread && resolvedProjectId && candidateThread.projectId !== resolvedProjectId
      ? undefined
      : candidateThreadId;
  const hasExplicitTarget = Boolean(contextNodeId || contextMachineId);
  const isOriginOffline = Boolean(
    originResolution.offline || (!hasExplicitTarget && originCtx?.offline) || isNodeExplicitlyOffline(node?.status),
  );

  const safePath = nodeScope ? Boolean(nodePath || src) : Boolean(src) && !/^(?:[a-z]+:|[\\/])|(?:^|\/)\.\.(?:\/|$)/i.test(src);
  const hasPreviewableImageType =
    /\.(png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i.test(src) ||
    Boolean(mimeType && /^image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i.test(mimeType));
  const canPreview = Boolean(resolvedNodeId && (resolvedProjectId || nodeScope) && safePath && hasPreviewableImageType && !isOriginOffline);

  const variant = useContext(MediaVariantContext);
  const label = displayImageLabel(alt, src);
  const hostRef = useRef<HTMLSpanElement>(null);
  const [nearViewport, setNearViewport] = useState<boolean>(() => typeof IntersectionObserver !== "function");
  const [url, setUrl] = useState("");
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [gallery, setGallery] = useState<{ items: GalleryImage[]; initialIndex: number }>();

  useEffect(() => {
    if (!canPreview || nearViewport) return;
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver !== "function") {
      setNearViewport(true);
      return;
    }
    const scrollRoot = el.closest("[data-chat-scroll]");
    if (!scrollRoot) {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "200px 0px", threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [canPreview, nearViewport, src]);

  useEffect(() => {
    setGallery(undefined);
  }, [src]);

  useEffect(() => {
    setUrl("");
    setLoadFailed(false);
    setLoadError(null);
    if (!canPreview || !nearViewport || !resolvedNodeId || (!resolvedProjectId && !nodeScope)) return;
    const controller = new AbortController();
    let objectUrl = "";
    const fetchUrl = nodeScope
      ? Promise.resolve()
          .then(() => client(resolvedNodeId).getNodeFileRaw(nodeScope, nodePath ?? src, controller.signal))
          .then((raw) => createFileObjectUrl(new Blob([raw.data], { type: raw.contentType || mimeType || "application/octet-stream" })))
      : loadFileRawBlobUrl(resolvedNodeId, resolvedProjectId!, src, controller.signal, effectiveThreadId, mimeType);
    void fetchUrl
      .then((value) => {
        if (controller.signal.aborted) releaseFileObjectUrl(value);
        else {
          objectUrl = value;
          setLoadFailed(false);
          setLoadError(null);
          setUrl(value);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadError(err);
          setLoadFailed(true);
        }
      });
    return () => {
      controller.abort();
      if (objectUrl) releaseFileObjectUrl(objectUrl);
    };
  }, [canPreview, nearViewport, resolvedNodeId, resolvedProjectId, nodeScope, nodePath, effectiveThreadId, src, mimeType, retryCount]);

  let content: ReactNode;
  if (isOriginOffline && safePath && hasPreviewableImageType) {
    const info = classifyMessageFileError(undefined, { nodeStatus: "offline" });
    content = (
      <span ref={hostRef} data-image-error={src} data-file-error-kind={info.kind} className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1 text-xs text-warn">
        <span>{info.label}：{alt || src}</span>
        <button type="button" className="underline" onClick={() => setRetryCount((n) => n + 1)}>重试</button>
        <button type="button" className="underline" onClick={() => void copyOutsidePath(verifiedAbsPath || src)}>复制源路径</button>
      </span>
    );
  } else if (!canPreview) {
    content = (
      <span data-image-unpreviewable={src || "true"} className="inline-flex items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-foreground">
        {alt || src || "图片"}
      </span>
    );
  } else if (loadFailed) {
    const info = classifyMessageFileError(loadError, { nodeStatus: node?.status });
    const platform = resolveDesktopPlatform();
    const localReveal = verifiedAbsPath ? resolveDesktopLocalPath(verifiedAbsPath, node, platform || undefined) : null;
    const revealLabel = platform === "darwin" ? "在访达显示" : "在文件夹显示";
    content = (
      <span ref={hostRef} data-image-error={src} data-file-error-kind={info.kind} className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1 text-xs text-warn">
        <span>{info.label}：{alt || src}</span>
        <button type="button" className="underline" onClick={() => { setLoadFailed(false); setLoadError(null); setRetryCount((n) => n + 1); }}>
          重试
        </button>
        {info.kind === "preview_forbidden" && localReveal && window.synDesktop?.showItemInFolder && (
          <button type="button" className="underline" onClick={() => void revealOutsidePath(verifiedAbsPath!, localReveal)}>
            {revealLabel}
          </button>
        )}
        <button type="button" className="underline" onClick={() => void copyOutsidePath(verifiedAbsPath || src)}>
          复制源路径
        </button>
      </span>
    );
  } else {
    const platform = resolveDesktopPlatform();
    const verifiedLocalRevealPath = verifiedAbsPath
      ? (resolveDesktopLocalPath(verifiedAbsPath, node, platform || undefined) ?? undefined)
      : undefined;
    const safeExternalUrl = externalUrl && isRemoteHttpImageUrl(externalUrl) ? externalUrl.trim() : undefined;
    const item: GalleryImage = {
      src: url,
      name: src.split("/").pop() || alt,
      absPath: verifiedAbsPath,
      localRevealPath: verifiedLocalRevealPath,
      canRevealLocal: Boolean(node?.config?.isLocal),
      sourceMachineLabel: formatNodeSourceLabel(node),
      ...(safeExternalUrl ? { externalUrl: safeExternalUrl } : {}),
      resolveAbsPath:
        !verifiedAbsPath && resolvedNodeId && resolvedProjectId
          ? async () => {
              try {
                const p = await loadFilePreview(resolvedNodeId, resolvedProjectId, src, undefined, effectiveThreadId);
                const abs = p?.absPath;
                return abs ? { absPath: abs, localRevealPath: resolveDesktopLocalPath(abs, node, platform || undefined) ?? undefined } : undefined;
              } catch (err) {
                console.warn("[ProjectImage] loadFilePreview path lookup failed:", err);
                return undefined;
              }
            }
          : undefined,
      readOriginal: resolvedNodeId && nodeScope
        ? async () => {
            const raw = await client(resolvedNodeId).getNodeFileRaw(nodeScope, nodePath ?? src);
            return new Blob([raw.data], { type: raw.contentType || mimeType || "application/octet-stream" });
          }
        : resolvedNodeId && resolvedProjectId
          ? () => loadFileRawBlob(resolvedNodeId, resolvedProjectId, src, undefined, effectiveThreadId, mimeType)
          : undefined,
    };
    const rememberImage = (el: HTMLImageElement | null) => { if (el) imageReferences.set(el, item); };
    const openLightbox = (event: MouseEvent<HTMLButtonElement>) => {
      event.currentTarget.focus({ preventScroll: true });
      const clickedImg = event.currentTarget.querySelector<HTMLImageElement>('img[data-lightbox-image="true"]');
      setGallery(collectMessageLightboxImages(event.currentTarget, clickedImg, { ...item, blob: fileBlobForUrl(url) }));
    };

    if (variant === "gallery" || variant === "card") {
      const isGallery = variant === "gallery";
      content = (
        <span ref={hostRef} className="block" data-inline-image-slot={src}>
          {url ? (
            <figure className={isGallery ? "group m-0 overflow-hidden rounded-lg border bg-card/60" : "m-0 w-fit max-w-full overflow-hidden rounded-xl border bg-card/60"}>
              <button
                type="button"
                data-inline-image={src}
                aria-label={"放大图片 " + alt}
                className={isGallery ? "block aspect-[4/3] w-full overflow-hidden bg-muted/20" : "block max-w-md overflow-hidden bg-muted/20"}
                onClick={openLightbox}
              >
                <img
                  data-lightbox-image="true" ref={rememberImage}
                  src={url}
                  alt={alt}
                  className={isGallery ? "h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]" : "block max-h-72 w-auto max-w-full object-contain"}
                  onError={() => { releaseFileObjectUrl(url); setUrl(""); setLoadFailed(true); }}
                />
              </button>
              <figcaption
                className={isGallery ? "truncate border-t bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground" : "flex items-center justify-between gap-3 border-t bg-card/85 px-3 py-1.5 text-[11px] text-muted-foreground"}
                title={label}
              >
                <span className="truncate">{label}</span>
              </figcaption>
            </figure>
          ) : (
            <span aria-label={alt} className={isGallery ? "block aspect-[4/3] w-full animate-pulse rounded-lg border bg-muted/25" : "block h-40 w-64 animate-pulse rounded-xl border bg-muted/25"} />
          )}
        </span>
      );
    } else {
      content = (
        <span ref={hostRef} className="inline-block align-middle" data-inline-image-slot={src}>
          {url ? (
            <button type="button" data-inline-image={src} aria-label={"放大图片 " + alt} onClick={openLightbox}>
              <img
                data-lightbox-image="true" ref={rememberImage}
                src={url}
                alt={alt}
                className="max-h-64 rounded"
                onError={() => { releaseFileObjectUrl(url); setUrl(""); setLoadFailed(true); }}
              />
            </button>
          ) : (
            <span aria-label={alt} className="inline-block min-h-8 min-w-8 rounded bg-muted/20" />
          )}
        </span>
      );
    }
  }

  return (
    <>
      {content}
      {gallery && <ImageLightbox images={gallery.items} initialIndex={gallery.initialIndex} close={() => setGallery(undefined)} />}
    </>
  );
}
