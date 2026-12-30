import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Images, MessageSquare } from "lucide-react";
import type { KernelSnapshot, TranscriptItem } from "../../../shared/protocol";
import { createFileObjectUrl, fileBlobForUrl, releaseFileObjectUrl } from "../../store/fileObjectUrl";
import { resolveMatchTargetNodeId, resolveMessageOriginNodeId, resolveNodeListForOrigin } from "../../store/messageFiles";
import {
  client, loadFileRawBlob, loadFileRawBlobUrl as loadFileObjectUrl, requestTranscriptJump, useWorkbench, type NodeView,
} from "../../store/workbenchStore";
import { Btn, Modal } from "../../ui";
import { ImageLightbox, isRemoteHttpImageUrl, safeImageSource, type GalleryImage } from "../ImageLightbox";
import { resolveDesktopLocalPath, resolveMessageFiles } from "../fileLinks";
import { extractThreadImages, type ThreadGalleryImage } from "./threadImageGallery";

function ImageCard({ image, load, open, jump }: {
  image: ThreadGalleryImage;
  load: (image: ThreadGalleryImage) => Promise<GalleryImage>;
  open: () => void;
  jump: () => void;
}) {
  const host = useRef<HTMLElement>(null);
  const imageRef = useRef(image);
  imageRef.current = image;
  const [visible, setVisible] = useState(() => typeof IntersectionObserver !== "function");
  const [src, setSrc] = useState(image.kind === "data" ? image.src : "");
  const [error, setError] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  useEffect(() => {
    if (visible || !host.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: "160px" });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    setSrc(image.kind === "data" ? image.src : "");
    setError(false);
    if (!visible) return;
    let active = true;
    void load(imageRef.current).then(value => {
      if (active) {
        setError(false);
        setSrc(value.src);
      }
    }).catch(() => {
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [image.id, image.kind, image.src, load, visible, retrySeq]);
  const handleClick = () => {
    if (error) {
      setError(false);
      setSrc("");
      setRetrySeq(n => n + 1);
      return;
    }
    open();
  };
  return (
    <article ref={host} className="min-w-0 overflow-hidden rounded-xl border bg-background">
      <button type="button" aria-label={`查看图片：${image.name}`} onClick={handleClick} className="relative flex aspect-square w-full min-w-0 items-center justify-center overflow-hidden bg-secondary/50">
        {src && safeImageSource(src) ? (
          <img
            key={retrySeq}
            src={src}
            alt={image.name}
            referrerPolicy={image.kind === "remote" ? "no-referrer" : undefined}
            loading="lazy"
            onError={() => { setSrc(""); setError(true); }}
            className="h-full w-full object-contain"
          />
        ) : <span className="px-2 text-xs text-muted-foreground">{error ? "预览暂不可用，点击重试" : "等待加载…"}</span>}
      </button>
      <div className="min-w-0 space-y-1 p-2">
        <p className="truncate text-xs font-medium" title={image.name}>{image.name}</p>
        <p className="truncate text-[11px] text-muted-foreground" title={image.messagePreview}>{image.role === "user" ? "我发出的" : "助手产出"}</p>
        <button type="button" onClick={jump} className="inline-flex max-w-full items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
          <MessageSquare size={11} aria-hidden className="shrink-0" /><span className="truncate">定位原消息</span>
        </button>
      </div>
    </article>
  );
}

const MAX_GALLERY_HISTORY_PAGES = 200;

function GallerySession({
  nodeId,
  projectId,
  threadId,
  initialItems,
  initialCursor,
  close,
}: {
  nodeId: string;
  projectId: string;
  threadId: string;
  initialItems: readonly TranscriptItem[];
  initialCursor?: string;
  close: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "user" | "assistant">("all");
  const [activeImageId, setActiveImageId] = useState<string | null>(null);
  const [olderItems, setOlderItems] = useState<TranscriptItem[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(Boolean(initialCursor));
  const [historyNotice, setHistoryNotice] = useState<string>("");
  const nodes = useWorkbench(s => s.nodes);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  useEffect(() => {
    if (!initialCursor) {
      setLoadingOlder(false);
      setHistoryNotice("");
      return;
    }
    const controller = new AbortController();
    setLoadingOlder(true);
    setHistoryNotice("");
    void (async () => {
      const collected: TranscriptItem[] = [];
      let cursor: string | undefined = initialCursor;
      const seen = new Set<string>();
      let pages = 0;
      let truncated = false;
      while (cursor && !seen.has(cursor)) {
        if (controller.signal.aborted) return;
        if (pages >= MAX_GALLERY_HISTORY_PAGES) {
          truncated = true;
          break;
        }
        pages++;
        seen.add(cursor);
        // Only paginate same-thread item cursors (bot previous-thread cursors carry a ":" prefix).
        if (cursor.includes(":")) break;
        const detail = await client(nodeId).getThreadDetail(threadId, controller.signal, { tail: 200, beforeItemId: cursor });
        if (controller.signal.aborted) return;
        const batch = detail.items ?? [];
        if (!batch.length) break;
        collected.unshift(...batch);
        cursor = detail.hasMoreBefore ? (detail.oldestItemId ?? batch[0]?.itemId) : undefined;
      }
      if (!controller.signal.aborted) {
        setOlderItems(collected);
        setLoadingOlder(false);
        if (truncated) {
          setHistoryNotice(`已达历史检索上限（${MAX_GALLERY_HISTORY_PAGES} 页），仅展示已加载图片`);
        }
      }
    })().catch((err) => {
      if (!controller.signal.aborted) {
        console.warn("[ThreadImageGallery] 加载历史图片失败:", err);
        setLoadingOlder(false);
        setHistoryNotice("加载更早历史图片失败，已显示当前已加载部分");
      }
    });
    return () => controller.abort();
  }, [nodeId, threadId, initialCursor]);

  const allItems = useMemo(() => {
    if (!olderItems.length) return initialItems;
    const seen = new Set<string>();
    const merged: TranscriptItem[] = [];
    for (const item of [...olderItems, ...initialItems]) {
      if (seen.has(item.itemId)) continue;
      seen.add(item.itemId);
      merged.push(item);
    }
    return merged;
  }, [olderItems, initialItems]);

  const images = useMemo(
    () => extractThreadImages(allItems, { nodeId, projectId, threadId }),
    [allItems, nodeId, projectId, threadId],
  );

  // One owner per open gallery: filtering and lightbox navigation never revoke a live source.
  const resources = useRef({ active: true, urls: new Set<string>(), pending: new Map<string, Promise<GalleryImage>>(), controller: new AbortController() });
  useEffect(() => {
    const state = resources.current;
    state.active = true;
    if (state.controller.signal.aborted) state.controller = new AbortController();
    return () => {
      state.active = false;
      state.controller.abort();
      for (const url of state.urls) releaseFileObjectUrl(url);
      state.urls.clear();
      state.pending.clear();
    };
  }, []);

  const load = useCallback((image: ThreadGalleryImage): Promise<GalleryImage> => {
    const state = resources.current;
    const cacheKey = `${image.id}::${image.kind}::${image.src}`;
    const cached = state.pending.get(cacheKey);
    if (cached) return cached;
    const signal = state.controller.signal;
    const externalUrl =
      image.externalUrl && isRemoteHttpImageUrl(image.externalUrl)
        ? image.externalUrl.trim()
        : image.kind === "remote" && isRemoteHttpImageUrl(image.src)
          ? image.src.trim()
          : undefined;
    const task = (async (): Promise<GalleryImage> => {
      if (signal.aborted || !state.active) throw Error("画廊已关闭");
      if (image.kind === "data") {
        if (!safeImageSource(image.src)) throw Error("不安全的图片地址");
        return {
          id: image.id,
          src: image.src,
          name: image.name,
          itemId: image.itemId,
          ...(externalUrl ? { externalUrl } : {}),
        };
      }
      if (image.kind === "remote") {
        if (!isRemoteHttpImageUrl(image.src)) throw Error("不安全的图片地址");
        return {
          id: image.id,
          src: image.src,
          name: image.name,
          itemId: image.itemId,
          externalUrl: externalUrl ?? image.src,
        };
      }
      const currentNodes = nodesRef.current;
      const origin = resolveMessageOriginNodeId({ nodeId: image.nodeId, machineId: image.sourceOrigin?.machineId }, resolveNodeListForOrigin(currentNodes));
      if (!origin.nodeId || origin.offline) throw Error("图片来源设备暂不可用");
      const targetProjFallback = image.sourceOrigin?.projectId ?? image.projectId;
      const targetThreadFallback = image.sourceOrigin?.threadId ?? image.threadId;
      const batch = await resolveMessageFiles(origin.nodeId, targetProjFallback, targetThreadFallback, image.itemId, [image.src]);
      if (signal.aborted) throw Error("画廊已关闭");
      const result = batch.results[0];
      const match = result?.matches[0];
      if (result?.status !== "resolved" || result.incomplete || result.matches.length !== 1 || !match) throw Error("图片路径暂不可用或需要确认");
      const targetResolved = resolveMatchTargetNodeId(match, origin.nodeId, currentNodes);
      if (!targetResolved.nodeId || targetResolved.offline) throw Error("图片来源设备暂不可用");
      const targetNodeId = targetResolved.nodeId;
      const targetProjectId = match.targetProjectId ?? targetProjFallback;
      const targetThreadId = match.targetProjectId ? match.targetThreadId : targetThreadFallback;
      const nodeScope = match.scope === "kb" || match.scope === "user_root" ? match.scope : null;
      const resolvedNodePath = match.nodePath ?? match.absPath;
      let url: string;
      let blob: Blob | undefined;
      if (nodeScope) {
        const raw = await client(targetNodeId).getNodeFileRaw(nodeScope, resolvedNodePath, signal);
        blob = new Blob([raw.data], { type: raw.contentType || image.mimeType || "application/octet-stream" });
        url = createFileObjectUrl(blob);
      } else {
        url = await loadFileObjectUrl(targetNodeId, targetProjectId, match.relPath, signal, targetThreadId, image.mimeType);
        blob = fileBlobForUrl(url);
      }
      if (signal.aborted || !state.active || !safeImageSource(url)) {
        releaseFileObjectUrl(url);
        throw Error("图片加载已取消");
      }
      state.urls.add(url);
      const sourceNode = currentNodes[targetNodeId];
      const platform = window.synDesktop?.platform ?? document.documentElement.dataset.platform;
      const readOriginal = nodeScope
        ? async () => {
            const raw = await client(targetNodeId).getNodeFileRaw(nodeScope, resolvedNodePath);
            return new Blob([raw.data], { type: raw.contentType || image.mimeType || "application/octet-stream" });
          }
        : () => loadFileRawBlob(targetNodeId, targetProjectId, match.relPath, undefined, targetThreadId, image.mimeType);
      return {
        id: image.id,
        src: url, blob, readOriginal, name: image.name, itemId: image.itemId, absPath: match.absPath,
        ...(externalUrl ? { externalUrl } : {}),
        canRevealLocal: Boolean(sourceNode?.config.isLocal),
        localRevealPath: resolveDesktopLocalPath(match.absPath, sourceNode, platform) ?? undefined,
        sourceMachineLabel: sourceNode?.snapshot?.machine?.displayName,
      };
    })();
    state.pending.set(cacheKey, task);
    void task.catch(() => {
      if (state.pending.get(cacheKey) === task) state.pending.delete(cacheKey);
    });
    return task;
  }, []);

  const visible = useMemo(
    () => (filter === "all" ? images : images.filter(image => image.role === filter)),
    [images, filter],
  );
  const lightboxImages = useMemo<GalleryImage[]>(() => visible.map(image => {
    const externalUrl = image.externalUrl ?? (image.kind === "remote" ? image.src : undefined);
    return {
      id: image.id,
      src: image.kind === "data" || image.kind === "remote" ? image.src : "",
      name: image.name,
      itemId: image.itemId,
      ...(externalUrl ? { externalUrl } : {}),
      load: () => load(image),
    };
  }), [visible, load]);
  const jump = (itemId: string) => {
    const image = images.find(item => item.itemId === itemId);
    if (!image) return;
    setActiveImageId(null);
    close();
    requestTranscriptJump({ nodeId: image.nodeId, threadId: image.threadId, itemId: image.itemId, query: "" });
  };
  return (
    <>
      <Modal open wide title={`当前对话图片 · ${images.length}${loadingOlder ? "（检索历史中…）" : ""}`} onClose={close}>
        <div data-testid="thread-image-gallery-modal" className="min-w-0 max-w-full space-y-4 overflow-x-hidden">
          <div role="group" aria-label="图片来源筛选" className="flex min-w-0 flex-wrap gap-1.5">
            {([["all", "全部"], ["user", "我发出的"], ["assistant", "助手产出"]] as const).map(([value, label]) => (
              <Btn key={value} size="xs" variant={filter === value ? "solid" : "ghost"} pressed={filter === value} onClick={() => setFilter(value)}>{label}</Btn>
            ))}
          </div>
          {historyNotice && (
            <p role="alert" className="rounded-md bg-warn/10 px-2.5 py-1.5 text-xs text-warn">
              {historyNotice}
            </p>
          )}
          <div className="@container min-w-0">
            <div className="grid min-w-0 grid-cols-2 gap-2.5 @[440px]:grid-cols-3 @[620px]:grid-cols-4">
              {visible.map(image => <ImageCard key={image.id} image={image} load={load} open={() => setActiveImageId(image.id)} jump={() => jump(image.itemId)} />)}
            </div>
          </div>
          {visible.length === 0 && (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {loadingOlder ? "正在检索更早的对话历史…" : "暂无此类图片"}
            </p>
          )}
        </div>
      </Modal>
      {activeImageId !== null && <ImageLightbox images={lightboxImages} initialImageId={activeImageId} close={() => setActiveImageId(null)} onJumpToMessage={image => { if (image.itemId) jump(image.itemId); }} />}
    </>
  );
}

export function ThreadImageGalleryTrigger({ node, thread, items = [] }: {
  node: NodeView;
  thread: KernelSnapshot["threads"][number];
  items?: readonly TranscriptItem[];
}) {
  const [open, setOpen] = useState(false);
  const oldestPageCursor = useWorkbench(s =>
    s.selected?.nodeId === node.config.nodeId && s.selected?.threadId === thread.threadId ? s.oldestPageCursor : undefined,
  );
  const images = useMemo(() => extractThreadImages(items, { nodeId: node.config.nodeId, projectId: thread.projectId, threadId: thread.threadId }), [items, node.config.nodeId, thread.projectId, thread.threadId]);
  useEffect(() => setOpen(false), [node.config.nodeId, thread.threadId]);
  const hasOlderHistory = Boolean(oldestPageCursor && !oldestPageCursor.includes(":"));
  if (!images.length && !hasOlderHistory) return null;
  const label = images.length ? `当前对话图片（${images.length} 张${hasOlderHistory ? "+" : ""}）` : "当前对话图片（含历史消息）";
  return (
    <>
      <Btn size="xs" variant="ghost" data-testid="thread-image-gallery-trigger" title={label} aria-label={label} className="app-no-drag h-7 shrink-0 justify-center gap-1 px-1.5 @[620px]:px-2" onClick={() => setOpen(true)}>
        <Images size={13} aria-hidden className="shrink-0" />
        <span className="hidden @[620px]:inline">图片</span>
        {images.length > 0 && <span className="num rounded-full bg-secondary px-1 text-[10px] text-muted-foreground">{images.length}{hasOlderHistory ? "+" : ""}</span>}
      </Btn>
      {open && (
        <GallerySession
          key={`${node.config.nodeId}:${thread.threadId}`}
          nodeId={node.config.nodeId}
          projectId={thread.projectId}
          threadId={thread.threadId}
          initialItems={items}
          initialCursor={hasOlderHistory ? oldestPageCursor : undefined}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}
