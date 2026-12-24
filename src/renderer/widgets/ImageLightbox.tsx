import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FolderOpen,
  MessageSquare,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { fileBlobForUrl } from "../store/fileObjectUrl";
import type { SaveImageResult } from "../../shared/contracts/desktopBridge";
import { cn, useLeftTitlebarInset, useTitlebarInset } from "../ui";

export type GalleryImage = {
  /** Stable identifier so async list prepends never shift the active lightbox image or resolved path. */
  id?: string;
  src: string;
  itemId?: string;
  /** Optional lazy source; its owner keeps object URLs alive until the gallery closes. */
  load?: () => Promise<GalleryImage>;
  name?: string;
  /** Backend-verified absolute path on the source machine. */
  absPath?: string;
  /** Local host-OS path suitable for showItemInFolder (local nodes incl. Win->WSL only). */
  localRevealPath?: string;
  /** Whether the source node is local (allows revealing in local folder once resolved). */
  canRevealLocal?: boolean;
  /** Source machine label shown for remote path copy (e.g. "Mac", "WSL"). */
  sourceMachineLabel?: string;
  /** Lazy backend lookup for verified original path when not pre-resolved. */
  resolveAbsPath?: () => Promise<{ absPath: string; localRevealPath?: string } | undefined>;
  directory?: string;
  blob?: Blob;
  readOriginal?: () => Promise<Blob>;
};
// Capture each image's own reference when a mixed-project gallery is opened.
export const imageReferences = new WeakMap<HTMLImageElement, GalleryImage>();
export function galleryImageForElement(img: HTMLImageElement): GalleryImage {
  const ref = imageReferences.get(img);
  return { ...(ref?.src === img.src ? ref : { src: img.src, name: img.alt }), blob: fileBlobForUrl(img.src) };
}

export function safeImageSource(src: string) {
  return /^blob:|^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(src);
}

async function imageData({ src, blob: loaded, readOriginal }: GalleryImage) {
  if (!safeImageSource(src)) throw Error("不安全的图片地址");
  if (src.startsWith("data:")) return src;
  const blob = loaded ?? fileBlobForUrl(src) ?? await readOriginal?.();
  if (!blob) throw Error("图片原件不可用，请重新打开图片");
  if (blob.size > 20 * 1024 * 1024) throw Error("图片超过 20 MiB");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(Error("读取图片数据失败"));
    reader.readAsDataURL(blob);
  });
}

async function rasterizeToPngDataUrl(srcUrl: string): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(Error("无法解码该图片格式"));
    img.src = srcUrl;
  });
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) throw Error("图片尺寸无效，无法转码复制");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("无法初始化画布上下文");
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL("image/png");
}

async function toCopyableImageDataUrl(originalSrc: string, dataUrl: string): Promise<string> {
  if (/^data:image\/(?:png|jpeg);base64,/i.test(dataUrl)) return dataUrl;
  const rasterSource = /^data:image\//i.test(dataUrl) ? dataUrl : originalSrc;
  return rasterizeToPngDataUrl(rasterSource);
}

export interface ImageLightboxProps {
  images: GalleryImage[];
  initialIndex?: number;
  initialImageId?: string;
  close(): void;
  onJumpToMessage?: (item: GalleryImage) => void;
}

function galleryImageKey(item: GalleryImage | undefined, fallbackIndex: number): string {
  if (!item) return `idx:${fallbackIndex}`;
  return item.id ?? (item.itemId ? `${item.itemId}:${item.name ?? item.src}` : item.src || `idx:${fallbackIndex}`);
}

export function ImageLightbox({
  images,
  initialIndex = 0,
  initialImageId,
  close,
  onJumpToMessage,
}: ImageLightboxProps) {
  const resolveInitialKey = () => {
    if (initialImageId) return initialImageId;
    const clamped = Math.max(0, Math.min(initialIndex, images.length - 1));
    return galleryImageKey(images[clamped], clamped);
  };
  const [activeKey, setActiveKey] = useState<string>(resolveInitialKey);
  const index = (() => {
    const found = images.findIndex((item, idx) => galleryImageKey(item, idx) === activeKey);
    if (found >= 0) return found;
    return Math.max(0, Math.min(initialIndex, images.length - 1));
  })();
  const [zoom, setZoom] = useState<"fit" | number>("fit");
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const backdropDown = useRef(false);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(
    null,
  );
  const closeRef = useRef(close);
  closeRef.current = close;
  const moveRef = useRef<(delta: number) => void>(() => {});
  const titlebarInset = useTitlebarInset();
  const leftInset = useLeftTitlebarInset();

  function move(delta: number) {
    if (!images.length) return;
    setActiveKey((prevKey) => {
      const cur = images.findIndex((item, idx) => galleryImageKey(item, idx) === prevKey);
      const base = cur >= 0 ? cur : Math.max(0, Math.min(initialIndex, images.length - 1));
      const nextIdx = (base + delta + images.length) % images.length;
      return galleryImageKey(images[nextIdx], nextIdx);
    });
    setZoom("fit");
    setPan({ x: 0, y: 0 });
  }
  moveRef.current = move;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        moveRef.current(-1);
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        moveRef.current(1);
      }
      if (e.key === "Tab") {
        const buttons = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        buttons[(current + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      previous?.focus();
    };
  }, [images.length]);

  const requestedImage = images[index];
  const requestedKey = galleryImageKey(requestedImage, index);
  const [loadedImages, setLoadedImages] = useState(() => new Map<string, GalleryImage>());
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const image = loadedImages.get(requestedKey) ?? requestedImage;
  const imageReady = Boolean(image && safeImageSource(image.src));
  useEffect(() => {
    setLoadError("");
    if (!requestedImage?.load || loadedImages.has(requestedKey)) return;
    let active = true;
    void requestedImage.load().then(value => {
      if (!safeImageSource(value.src)) throw Error("不安全的图片地址");
      if (active) setLoadedImages(previous => new Map(previous).set(requestedKey, value));
    }).catch(error => {
      if (active) setLoadError(error instanceof Error ? error.message : "图片加载失败");
    });
    return () => { active = false; };
  }, [requestedImage, requestedKey, loadedImages, retry]);
  const [resolvedPaths, setResolvedPaths] = useState<Record<string, { absPath?: string; localRevealPath?: string }>>({});
  useEffect(() => {
    const cur = images[index];
    const key = galleryImageKey(cur, index);
    if (!cur || cur.absPath || !cur.resolveAbsPath || resolvedPaths[key]) return;
    let active = true;
    void cur.resolveAbsPath().then(
      (res) => {
        if (active && res) setResolvedPaths((prev) => ({ ...prev, [key]: res }));
      },
      () => {
        /* ignore lazy absPath lookup error */
      },
    );
    return () => { active = false; };
  }, [images, index, resolvedPaths]);

  if (!image || (!imageReady && !requestedImage.load)) return null;

  const effectiveAbsPath = image.absPath ?? resolvedPaths[requestedKey]?.absPath;
  const effectiveLocalRevealPath = image.localRevealPath ?? resolvedPaths[requestedKey]?.localRevealPath;
  const isMacPlatform = (window.synDesktop?.platform ?? document.documentElement.dataset.platform) === "darwin";
  const revealLabel = isMacPlatform ? "在访达显示" : "在文件夹显示";
  const sourceLabel = image.sourceMachineLabel || "来源设备";
  const canRevealLocal = Boolean(
    (effectiveLocalRevealPath || (image.canRevealLocal && image.resolveAbsPath)) && window.synDesktop?.showItemInFolder,
  );
  const canCopyRemotePath = Boolean(
    !canRevealLocal && (effectiveAbsPath || (image.canRevealLocal === false && image.resolveAbsPath)),
  );
  const canOpenLegacyDir = Boolean(!canRevealLocal && !effectiveAbsPath && image.directory && window.synDesktop?.openDirectoryPath);

  function currentZoomRatio() {
    const img = imgRef.current;
    if (!img || img.naturalWidth <= 0) return 1;
    const width = img.getBoundingClientRect().width;
    return width > 0 ? width / img.naturalWidth : 1;
  }

  const scale = (factor: number) =>
    setZoom((z) => {
      const base = z === "fit" ? currentZoomRatio() : z;
      return Math.min(8, Math.max(0.1, Number((base * factor).toFixed(4))));
    });

  async function action(kind: "copy" | "save" | "directory" | "copy-source-path") {
    try {
      if (kind === "directory") {
        let localTarget = effectiveLocalRevealPath;
        let absTarget = effectiveAbsPath;
        if (!localTarget && !absTarget && image.resolveAbsPath) {
          try {
            const fetched = await image.resolveAbsPath();
            if (fetched) {
              setResolvedPaths((prev) => ({ ...prev, [requestedKey]: fetched }));
              localTarget = fetched.localRevealPath;
              absTarget = fetched.absPath;
            }
          } catch (err) {
            console.warn("[ImageLightbox] resolveAbsPath failed:", err);
          }
        }
        if (localTarget && window.synDesktop?.showItemInFolder) {
          await window.synDesktop.showItemInFolder(localTarget);
          toast.success(isMacPlatform ? "已在访达中显示" : "已在文件夹中显示");
        } else if (absTarget) {
          await navigator.clipboard.writeText(absTarget);
          toast.success(`已复制源路径（来自 ${sourceLabel}）`);
        } else if (image.directory && window.synDesktop?.openDirectoryPath) {
          await window.synDesktop.openDirectoryPath(image.directory);
        } else {
          toast.error("无法核实原件所在目录，请稍后重试");
        }
        return;
      }
      if (kind === "copy-source-path") {
        let absTarget = effectiveAbsPath;
        if (!absTarget && image.resolveAbsPath) {
          try {
            const fetched = await image.resolveAbsPath();
            if (fetched) {
              setResolvedPaths((prev) => ({ ...prev, [requestedKey]: fetched }));
              absTarget = fetched.absPath;
            }
          } catch (err) {
            console.warn("[ImageLightbox] resolveAbsPath failed:", err);
          }
        }
        if (!absTarget) {
          toast.error("无法核实原件所在目录，请稍后重试");
          return;
        }
        await navigator.clipboard.writeText(absTarget);
        toast.success(`已复制源路径（来自 ${sourceLabel}）`);
        return;
      }
      if (kind === "copy" || kind === "save") {
        const isSvg = image.blob?.type === "image/svg+xml" || /\.svg$/i.test(image.name ?? "");
        if (isSvg) {
          toast.error("SVG 矢量图暂不支持按位图复制或保存，请通过文件抽屉下载原文件");
          return;
        }
      }
      const data = await imageData(image);
      if (kind === "copy") {
        const copyData = await toCopyableImageDataUrl(image.src, data);
        if (window.synDesktop?.copyImage) {
          await window.synDesktop.copyImage(copyData);
          toast.success("已复制图片");
        } else if (typeof navigator !== "undefined" && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
          const png = copyData.startsWith("data:image/png;") ? copyData : await rasterizeToPngDataUrl(copyData);
          const bytes = Uint8Array.from(atob(png.slice(png.indexOf(",") + 1)), c => c.charCodeAt(0));
          await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
          toast.success("已复制图片");
        } else {
          throw Error("当前环境不支持复制图片");
        }
      } else if (window.synDesktop?.saveImage) {
        const result: SaveImageResult = await window.synDesktop.saveImage(data, image.name);
        if (result?.saved) toast.success("已保存图片");
      } else {
        const a = document.createElement("a");
        a.href = data;
        a.download = image.name || "image.png";
        a.click();
        toast.info("已请求下载图片");
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      toast.error(detail ? `图片操作失败：${detail}` : "图片操作失败");
    }
  }

  const toolBtn =
    "inline-flex h-7 items-center justify-center gap-1 rounded-full px-2.5 text-xs text-white/85 transition-colors hover:bg-white/15 hover:text-white disabled:pointer-events-none disabled:opacity-35";

  return createPortal(
    <div
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="图片灯箱"
      className="fixed inset-0 z-[100] flex flex-col bg-black/92 text-white outline-none select-none"
      onPointerDown={(e) => {
        backdropDown.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropDown.current && e.target === e.currentTarget) closeRef.current();
      }}
    >
      {/* Top info pill kept clear of native titlebar & Windows/Mac window controls */}
      <div
        data-testid="lightbox-top-bar"
        className={cn(
          "pointer-events-none flex items-center justify-center px-4 pt-11",
          leftInset && "pl-20",
          titlebarInset && "pr-36",
        )}
      >
        <div className="pointer-events-auto inline-flex max-w-[70vw] items-center gap-2 rounded-full border border-white/10 bg-zinc-900/80 px-3 py-1 text-xs text-white/90 backdrop-blur-md">
          <span className="truncate">{image.name || "图片"}</span>
          <span className="num shrink-0 text-white/60">
            {index + 1}/{images.length}
          </span>
        </div>
      </div>

      {/* Centered viewport stage */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6"
        onWheel={(e) => {
          scale(e.deltaY < 0 ? 1.1 : 1 / 1.1);
        }}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            e.stopPropagation();
            backdropDown.current = true;
          } else {
            backdropDown.current = false;
          }
        }}
        onClick={(e) => {
          if (backdropDown.current && e.target === e.currentTarget) {
            e.stopPropagation();
            closeRef.current();
          }
        }}
      >
        {!imageReady ? (
          <div className="min-w-0 max-w-full break-words text-center text-sm text-white/80" role="status">
            {loadError || "正在加载图片…"}
            {loadError && <button type="button" className="ml-2 underline" onClick={() => setRetry(n => n + 1)}>重试</button>}
          </div>
        ) : <img
          ref={imgRef}
          src={image.src}
          alt={image.name || "图片"}
          draggable={false}
          onDoubleClick={() => {
            if (zoom === "fit") {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            } else {
              setZoom("fit");
              setPan({ x: 0, y: 0 });
            }
          }}
          onPointerDown={(e) => {
            if (typeof zoom !== "number" || e.button !== 0) return;
            e.stopPropagation();
            backdropDown.current = false;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, originX: pan.x, originY: pan.y };
          }}
          onPointerMove={(e) => {
            const cur = drag.current;
            if (!cur || cur.pointerId !== e.pointerId) return;
            setPan({ x: cur.originX + (e.clientX - cur.startX), y: cur.originY + (e.clientY - cur.startY) });
          }}
          onPointerUp={(e) => {
            if (drag.current?.pointerId === e.pointerId) drag.current = null;
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
          className={
            zoom === "fit"
              ? "max-h-full max-w-full cursor-zoom-in rounded object-contain shadow-2xl"
              : "cursor-grab rounded shadow-2xl active:cursor-grabbing"
          }
          style={
            zoom === "fit"
              ? undefined
              : {
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  transformOrigin: "center center",
                  maxWidth: "none",
                }
          }
        />}
      </div>

      {/* Bottom floating pill toolbar */}
      <div className="pointer-events-none flex justify-center px-4 pb-4">
        <div className="pointer-events-auto inline-flex flex-wrap items-center justify-center gap-1 rounded-full border border-white/10 bg-zinc-900/85 px-2.5 py-1.5 shadow-2xl backdrop-blur-md">
          <button type="button" disabled={images.length < 2} onClick={() => move(-1)} title="上一张" className={toolBtn}>
            <ChevronLeft size={14} aria-hidden />
            <span className="sr-only">上一张</span>
          </button>
          <button type="button" disabled={images.length < 2} onClick={() => move(1)} title="下一张" className={toolBtn}>
            <ChevronRight size={14} aria-hidden />
            <span className="sr-only">下一张</span>
          </button>
          <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden />
          <button type="button" onClick={() => scale(0.8)} title="缩小" className={toolBtn}>
            <ZoomOut size={14} aria-hidden />
            <span className="sr-only">缩小</span>
          </button>
          <output className="num min-w-12 text-center text-xs text-white/85">
            {zoom === "fit" ? "自适应" : `${Math.round(zoom * 100)}%`}
          </output>
          <button type="button" onClick={() => scale(1.25)} title="放大" className={toolBtn}>
            <ZoomIn size={14} aria-hidden />
            <span className="sr-only">放大</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            title="原始像素 1:1"
            className={toolBtn}
          >
            1:1
          </button>
          <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden />
          <button type="button" disabled={!imageReady} onClick={() => void action("copy")} title="复制图片" className={toolBtn}>
            <Copy size={13} aria-hidden />
            <span className="sr-only">复制图片</span>
          </button>
          <button type="button" disabled={!imageReady} onClick={() => void action("save")} title="保存图片" className={toolBtn}>
            <Download size={13} aria-hidden />
            <span className="sr-only">保存图片</span>
          </button>
          {canCopyRemotePath ? (
            <button
              type="button"
              data-testid="lightbox-copy-source-path"
              onClick={() => void action("copy-source-path")}
              title={effectiveAbsPath ? `复制源路径（来自 ${sourceLabel}）：${effectiveAbsPath}` : `复制源路径（来自 ${sourceLabel}）`}
              className={toolBtn}
            >
              <Copy size={13} aria-hidden />
              <span>复制源路径（来自 {sourceLabel}）</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="lightbox-reveal-folder"
              disabled={!canRevealLocal && !canOpenLegacyDir && !image.resolveAbsPath}
              onClick={() => void action("directory")}
              title={effectiveLocalRevealPath ? `${revealLabel}：${effectiveLocalRevealPath}` : revealLabel}
              className={toolBtn}
            >
              <FolderOpen size={13} aria-hidden />
              <span className="sr-only">{revealLabel}</span>
            </button>
          )}
          {onJumpToMessage && image.itemId && (
            <button type="button" data-testid="lightbox-jump-to-message" className={toolBtn} onClick={() => onJumpToMessage(image)}>
              <MessageSquare size={13} aria-hidden />
              <span>定位原消息</span>
            </button>
          )}
          <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden />
          <button
            type="button"
            data-testid="lightbox-close-btn"
            title="关闭图片（Esc）"
            aria-label="关闭图片"
            onClick={close}
            className={toolBtn}
          >
            <X size={14} aria-hidden />
            <span className="sr-only">关闭图片</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
