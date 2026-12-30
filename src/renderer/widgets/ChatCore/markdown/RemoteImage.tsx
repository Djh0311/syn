import { useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ImageLightbox,
  collectMessageLightboxImages,
  imageReferences,
  isRemoteHttpImageUrl,
  type GalleryImage,
} from "../../ImageLightbox";
import { extractRemoteHost } from "../../fileLinks";
import { displayImageLabel, MediaVariantContext } from "./markdownContext";

export function RemoteImage({ url, alt, linkHref }: { url: string; alt?: string; linkHref?: string }) {
  const normalizedUrl = url.trim();
  const isValid = isRemoteHttpImageUrl(normalizedUrl);
  const safeLinkHref = linkHref && isRemoteHttpImageUrl(linkHref) ? linkHref.trim() : undefined;
  const externalTarget = safeLinkHref ?? normalizedUrl;
  const variant = useContext(MediaVariantContext);
  const label = displayImageLabel(alt, normalizedUrl);
  const host = extractRemoteHost(normalizedUrl) ?? "外部域名";
  const imgElRef = useRef<HTMLImageElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [gallery, setGallery] = useState<{ items: GalleryImage[]; initialIndex: number }>();

  useEffect(() => {
    setFailed(false);
    setRetryCount(0);
    setGallery(undefined);
  }, [normalizedUrl]);

  const effectiveSrc = normalizedUrl;
  const item = useMemo<GalleryImage>(
    () => ({
      src: effectiveSrc,
      name: label,
      externalUrl: externalTarget,
    }),
    [effectiveSrc, label, externalTarget],
  );

  useEffect(() => {
    if (imgElRef.current) {
      imageReferences.set(imgElRef.current, item);
    }
  }, [item]);

  if (!isValid) {
    return <span data-unsafe-link="true">{alt || "图片"}</span>;
  }

  const rememberImage = (el: HTMLImageElement | null) => {
    imgElRef.current = el;
    if (el) imageReferences.set(el, item);
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(externalTarget);
      toast.success("已复制图片链接");
    } catch {
      toast.error("复制链接失败");
    }
  };

  const handleOpenExternal = async () => {
    if (!isRemoteHttpImageUrl(externalTarget)) return;
    if (!window.synDesktop?.openExternal) {
      toast.error("当前环境不支持在浏览器打开链接");
      return;
    }
    try {
      await window.synDesktop.openExternal(externalTarget);
    } catch {
      toast.error("无法打开链接");
    }
  };

  const openLightbox = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({ preventScroll: true });
    const clickedImg =
      imgElRef.current ?? event.currentTarget.querySelector<HTMLImageElement>('img[data-lightbox-image="true"]');
    setGallery(collectMessageLightboxImages(event.currentTarget, clickedImg, item));
  };

  let content: ReactNode;
  if (failed) {
    const summaryTitle = label && label !== "图片" ? `${label} · ${host}` : host;
    const isGallery = variant === "gallery";
    content = (
      <span
        data-remote-image-error={normalizedUrl}
        title={externalTarget}
        className={
          isGallery
            ? "flex min-w-0 flex-col justify-between gap-2 rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-xs text-warn"
            : "inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-xs text-warn"
        }
      >
        <span className="min-w-0 truncate">图片加载失败：{summaryTitle}</span>
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            className="underline"
            onClick={() => {
              setFailed(false);
              setRetryCount((n) => n + 1);
            }}
          >
            重试
          </button>
          <button type="button" className="underline" onClick={() => void handleCopyLink()}>
            复制链接
          </button>
          <button type="button" className="underline" onClick={() => void handleOpenExternal()}>
            打开原链接
          </button>
        </span>
      </span>
    );
  } else if (variant === "gallery" || variant === "card") {
    const isGallery = variant === "gallery";
    content = (
      <span className="block min-w-0">
        <figure
          className={
            isGallery
              ? "group m-0 min-w-0 overflow-hidden rounded-lg border bg-card/60"
              : "m-0 w-fit max-w-full overflow-hidden rounded-xl border bg-card/60"
          }
        >
          <button
            type="button"
            data-remote-image-trigger={normalizedUrl}
            aria-label={"放大图片 " + (alt || label)}
            className={
              isGallery
                ? "block aspect-[4/3] w-full overflow-hidden bg-muted/20"
                : "block max-w-md overflow-hidden bg-muted/20"
            }
            onClick={openLightbox}
          >
            <img
              key={retryCount}
              ref={rememberImage}
              data-lightbox-image="true"
              data-remote-image-url={normalizedUrl}
              src={effectiveSrc}
              alt={alt || "图片"}
              referrerPolicy="no-referrer"
              loading="lazy"
              className={
                isGallery
                  ? "h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                  : "block max-h-72 w-auto max-w-full object-contain"
              }
              onError={() => setFailed(true)}
            />
          </button>
          <figcaption
            className={
              isGallery
                ? "truncate border-t bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground"
                : "flex items-center justify-between gap-3 border-t bg-card/85 px-3 py-1.5 text-[11px] text-muted-foreground"
            }
            title={label}
          >
            <span className="truncate">{label}</span>
          </figcaption>
        </figure>
      </span>
    );
  } else {
    content = (
      <span className="inline-block max-w-full align-middle">
        <button
          type="button"
          data-remote-image-trigger={normalizedUrl}
          aria-label={"放大图片 " + (alt || label)}
          className="inline-block max-w-full overflow-hidden rounded"
          onClick={openLightbox}
        >
          <img
            key={retryCount}
            ref={rememberImage}
            data-lightbox-image="true"
            data-remote-image-url={normalizedUrl}
            src={effectiveSrc}
            alt={alt || "图片"}
            referrerPolicy="no-referrer"
            loading="lazy"
            className="max-h-64 max-w-full rounded object-contain"
            onError={() => setFailed(true)}
          />
        </button>
      </span>
    );
  }

  return (
    <>
      {content}
      {gallery && (
        <ImageLightbox
          images={gallery.items}
          initialIndex={gallery.initialIndex}
          close={() => setGallery(undefined)}
        />
      )}
    </>
  );
}
