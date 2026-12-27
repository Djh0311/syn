import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";

type MermaidView = "diagram" | "source";
type MermaidZoomMode = "fit" | "manual";
type MermaidModule = typeof import("mermaid");

const MAX_MERMAID_SVG_WIDTH = 3200;
const MIN_INLINE_ZOOM = 0.1;
const MAX_INLINE_ZOOM = 3;
const MIN_MODAL_ZOOM = 0.1;
const MAX_MODAL_ZOOM = 4;
const ZOOM_STEP = 0.25;
const WHEEL_ZOOM_STEP = 0.15;

let mermaidModule: Promise<MermaidModule> | undefined;
let renderQueue: Promise<void> = Promise.resolve();
let nextRenderId = 0;

function loadMermaid() {
  mermaidModule ??= import("mermaid");
  return mermaidModule;
}

function renderInOrder<T>(render: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(render, render);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function removeOrphanRender(id: string) {
  for (const orphanId of [id, `d${id}`]) {
    const orphan = document.getElementById(orphanId);
    if (orphan?.parentElement === document.body) orphan.remove();
  }
}

function activeMermaidTheme(): "default" | "dark" {
  return document.documentElement.classList.contains("light") ? "default" : "dark";
}

function clampZoom(value: number, min: number, max: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Math.min(max, Math.max(min, rounded));
}

function readSvgNaturalSize(svg: SVGSVGElement | null): { width: number; height: number } | null {
  if (!svg) return null;
  const width = Number(svg.getAttribute("width"));
  const height = Number(svg.getAttribute("height"));
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return { width, height };
  }
  return null;
}

function measureFittedScale(
  svgHost: HTMLDivElement | null,
  naturalSize: { width: number; height: number } | null,
  minZoom: number,
  maxZoom: number,
): number {
  const svgEl = svgHost?.querySelector("svg");
  if (svgEl && naturalSize && naturalSize.width > 0) {
    const rect = svgEl.getBoundingClientRect();
    if (Number.isFinite(rect.width) && rect.width > 0) {
      return clampZoom(rect.width / naturalSize.width, minZoom, maxZoom);
    }
  }
  return 1;
}

function buildZoomStyle(
  mode: MermaidZoomMode,
  zoom: number,
  naturalSize: { width: number; height: number } | null,
): CSSProperties | undefined {
  if (mode !== "manual") return undefined;
  const style: Record<string, string> = {
    "--mermaid-zoom": String(zoom),
  };
  if (naturalSize) {
    style["--mermaid-svg-w"] = `${naturalSize.width}px`;
    style["--mermaid-svg-h"] = `${naturalSize.height}px`;
  }
  return style as CSSProperties;
}

const FORBIDDEN_SVG_TAGS = new Set(["script", "iframe", "object", "embed"]);

function parseSafeMermaidSvg(svgText: string): SVGSVGElement | null {
  if (typeof DOMParser === "undefined" || typeof document === "undefined") return null;
  const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (!root || root.localName.toLowerCase() !== "svg") return null;
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (FORBIDDEN_SVG_TAGS.has(el.localName.toLowerCase())) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if ((name === "href" || name === "xlink:href") && /^\s*(?:javascript|vbscript|data):/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  const viewBox = root.getAttribute("viewBox");
  const vbMatch = viewBox?.match(
    /^\s*-?[\d.]+(?:e[+-]?[\d]+)?[\s,]+-?[\d.]+(?:e[+-]?[\d]+)?[\s,]+([\d.]+(?:e[+-]?[\d]+)?)[\s,]+([\d.]+(?:e[+-]?[\d]+)?)\s*$/i,
  );
  if (vbMatch) {
    const vbWidth = Number(vbMatch[1]);
    const vbHeight = Number(vbMatch[2]);
    if (Number.isFinite(vbWidth) && vbWidth > 0 && Number.isFinite(vbHeight) && vbHeight > 0) {
      const targetWidth = Math.min(Math.ceil(vbWidth), MAX_MERMAID_SVG_WIDTH);
      const targetHeight = Math.max(1, Math.ceil((vbHeight * targetWidth) / vbWidth));
      root.setAttribute("width", String(targetWidth));
      root.setAttribute("height", String(targetHeight));
      const styleValue = root.getAttribute("style");
      if (styleValue) {
        const nextStyle = styleValue
          .replace(/(?:^|;)\s*max-width\s*:\s*[^;]+/gi, "")
          .replace(/^\s*;\s*/, "")
          .trim();
        if (nextStyle) root.setAttribute("style", nextStyle);
        else root.removeAttribute("style");
      }
    }
  }
  return document.importNode(root, true) as unknown as SVGSVGElement;
}

function extractDiagramAnchorHref(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest("a");
  if (!anchor) return null;
  return (
    anchor.getAttribute("href")
    ?? anchor.getAttribute("xlink:href")
    ?? anchor.getAttributeNS("http://www.w3.org/1999/xlink", "href")
    ?? ""
  ).trim();
}

function handleDiagramLinkClick(e: MouseEvent<HTMLDivElement>, requireMiddleButton = false) {
  if (requireMiddleButton && e.button !== 1) return;
  const href = extractDiagramAnchorHref(e.target);
  if (href === null) return;
  e.preventDefault();
  if (/^https?:\/\//i.test(href)) {
    void window.synDesktop?.openExternal(href).catch((err) => {
      console.warn("[MermaidDiagram] openExternal failed:", err);
      toast.error("无法打开链接");
    });
  }
}

function MermaidSource({ raw }: { raw: string }) {
  return (
    <pre className="m-0 min-w-0 max-w-full whitespace-pre-wrap break-words overflow-x-hidden px-3 py-2 font-mono text-xs leading-relaxed">
      <code className="language-mermaid">{raw.replace(/\n$/, "")}</code>
    </pre>
  );
}

interface MermaidModalViewerProps {
  svg: string;
  naturalSize: { width: number; height: number } | null;
  onClose: () => void;
}

function MermaidModalViewer({ svg, naturalSize, onClose }: MermaidModalViewerProps) {
  const [modalMode, setModalMode] = useState<MermaidZoomMode>("fit");
  const [modalZoom, setModalZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const modalSvgHostRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const host = modalSvgHostRef.current;
    if (!host) return;
    const parsed = parseSafeMermaidSvg(svg);
    if (parsed) host.replaceChildren(parsed);
    else host.replaceChildren();
  }, [svg]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const stepModalZoom = useCallback(
    (delta: number) => {
      const fitted =
        modalMode === "fit"
          ? measureFittedScale(modalSvgHostRef.current, naturalSize, MIN_MODAL_ZOOM, MAX_INLINE_ZOOM)
          : null;
      setModalZoom((prev) => {
        const base = fitted ?? prev;
        return clampZoom(base + delta, MIN_MODAL_ZOOM, MAX_MODAL_ZOOM);
      });
      setModalMode("manual");
    },
    [modalMode, naturalSize],
  );

  const handleReset = useCallback(() => {
    setModalMode("fit");
    setModalZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (extractDiagramAnchorHref(e.target) !== null) return;
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
      moved: false,
    };
    setDragging(true);
    if (typeof e.currentTarget.setPointerCapture === "function") {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch (err) {
        console.warn("[MermaidDiagram] setPointerCapture skipped:", err);
      }
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) state.moved = true;
    setPan({ x: state.originX + dx, y: state.originY + dy });
  };

  const finishDrag = (e: PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
    if (typeof e.currentTarget.releasePointerCapture === "function") {
      try {
        if (typeof e.currentTarget.hasPointerCapture !== "function" || e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch (err) {
        console.warn("[MermaidDiagram] releasePointerCapture skipped:", err);
      }
    }
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? WHEEL_ZOOM_STEP : -WHEEL_ZOOM_STEP;
    stepModalZoom(delta);
  };

  const zoomLabel = modalMode === "fit" ? "适应" : `${Math.round(modalZoom * 100)}%`;

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-testid="mermaid-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid 流程图大图查看"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[88vh] w-[92vw] max-w-[1600px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 text-xs text-muted-foreground">
          <span className="min-w-0 truncate font-medium text-foreground">
            <span className="font-mono">mermaid</span>
            <span className="ml-1.5 font-normal text-muted-foreground">流程图大图（支持拖拽平移与滚轮缩放）</span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="markdown-code-copy inline-flex items-center gap-0.5"
              aria-label="弹窗缩小"
              disabled={modalMode === "manual" && modalZoom <= MIN_MODAL_ZOOM}
              onClick={() => stepModalZoom(-ZOOM_STEP)}
            >
              <ZoomOut size={13} />
            </button>
            <span
              data-testid="mermaid-modal-zoom-readout"
              className="min-w-10 text-center font-mono text-[11px] text-foreground"
            >
              {zoomLabel}
            </span>
            <button
              type="button"
              className="markdown-code-copy inline-flex items-center gap-0.5"
              aria-label="弹窗放大"
              disabled={modalMode === "manual" && modalZoom >= MAX_MODAL_ZOOM}
              onClick={() => stepModalZoom(ZOOM_STEP)}
            >
              <ZoomIn size={13} />
            </button>
            <button
              type="button"
              className={`markdown-code-copy ${modalMode === "fit" ? "bg-accent text-foreground font-medium" : ""}`}
              aria-label="弹窗适应窗口"
              aria-pressed={modalMode === "fit"}
              onClick={handleReset}
            >
              适应
            </button>
            <button
              type="button"
              className={`markdown-code-copy ${modalMode === "manual" && modalZoom === 1 ? "bg-accent text-foreground font-medium" : ""}`}
              aria-label="弹窗原始尺寸 100%"
              aria-pressed={modalMode === "manual" && modalZoom === 1}
              onClick={() => {
                setModalMode("manual");
                setModalZoom(1);
              }}
            >
              100%
            </button>
            <button
              type="button"
              className="markdown-code-copy inline-flex items-center gap-0.5"
              aria-label="重置视图"
              title="重置缩放与平移位置"
              onClick={handleReset}
            >
              <RotateCcw size={12} />
            </button>
            <button
              type="button"
              className="markdown-code-copy ml-1 inline-flex items-center justify-center"
              aria-label="关闭流程图弹窗"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div
          data-testid="mermaid-modal-stage"
          className={`relative flex min-h-0 flex-1 select-none items-center justify-center overflow-hidden bg-background/60 ${
            dragging ? "cursor-grabbing" : "cursor-grab"
          }`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onWheel={handleWheel}
        >
          <div
            data-testid="mermaid-modal-pan-layer"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px)` }}
            className="flex items-center justify-center"
          >
            <div
              ref={modalSvgHostRef}
              className="mermaid-modal-svg"
              data-zoom-mode={modalMode}
              data-has-size={naturalSize ? "true" : "false"}
              style={buildZoomStyle(modalMode, modalZoom, naturalSize)}
              onClick={(e) => handleDiagramLinkClick(e)}
              onAuxClick={(e) => handleDiagramLinkClick(e, true)}
            />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function MermaidDiagram({
  raw,
  streamingPending = false,
  copyButton,
}: {
  raw: string;
  streamingPending?: boolean;
  copyButton: ReactNode;
}) {
  const [theme, setTheme] = useState(() => (typeof document === "undefined" ? "dark" : activeMermaidTheme()));
  const [view, setView] = useState<MermaidView>(streamingPending ? "source" : "diagram");
  const [svg, setSvg] = useState("");
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [zoomMode, setZoomMode] = useState<MermaidZoomMode>("fit");
  const [zoom, setZoom] = useState(1);
  const [modalOpen, setModalOpen] = useState(false);
  const svgHostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const updateTheme = () => setTheme(activeMermaidTheme());
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    updateTheme();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setFailed(false);
    setView(streamingPending ? "source" : "diagram");
    setZoomMode("fit");
    setZoom(1);
    setModalOpen(false);
  }, [raw, streamingPending]);

  useEffect(() => {
    if (streamingPending || view !== "diagram") return;
    let cancelled = false;
    setSvg("");
    setNaturalSize(null);
    setFailed(false);
    void renderInOrder(async () => {
      const mermaid = (await loadMermaid()).default;
      const id = `syn-mermaid-${++nextRenderId}`;
      try {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme,
        });
        const result = await mermaid.render(id, raw);
        if (!cancelled) {
          const parsed = parseSafeMermaidSvg(result.svg);
          if (parsed) {
            setSvg(result.svg);
            setNaturalSize(readSvgNaturalSize(parsed));
          } else {
            setSvg("");
            setNaturalSize(null);
            setFailed(true);
            setView("source");
          }
        }
      } catch (err) {
        console.warn("[MermaidDiagram] render failed, falling back to source:", err);
        removeOrphanRender(id);
        if (!cancelled) {
          setSvg("");
          setNaturalSize(null);
          setFailed(true);
          setView("source");
        }
      } finally {
        removeOrphanRender(id);
      }
    }).catch((err) => {
      console.warn("[MermaidDiagram] render queue rejected:", err);
      if (!cancelled) {
        setFailed(true);
        setView("source");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [raw, streamingPending, theme, view]);

  const showingSource = streamingPending || view === "source" || failed;
  const diagramReady = !showingSource && Boolean(svg);

  useEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;
    if (showingSource || !svg) {
      host.replaceChildren();
      return;
    }
    const parsed = parseSafeMermaidSvg(svg);
    if (parsed) {
      host.replaceChildren(parsed);
    } else {
      host.replaceChildren();
    }
  }, [svg, showingSource]);

  const handleStepZoom = (delta: number) => {
    const current =
      zoomMode === "fit"
        ? measureFittedScale(svgHostRef.current, naturalSize, MIN_INLINE_ZOOM, MAX_INLINE_ZOOM)
        : zoom;
    setZoom(clampZoom(current + delta, MIN_INLINE_ZOOM, MAX_INLINE_ZOOM));
    setZoomMode("manual");
  };

  const zoomReadout = zoomMode === "fit" ? "适应" : `${Math.round(zoom * 100)}%`;

  return (
    <div className="my-3 min-w-0 max-w-full overflow-hidden rounded-lg border bg-card/60" data-language="mermaid">
      <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate">
          <span className="font-mono">mermaid</span>
          <span className="ml-1.5">流程图</span>
        </span>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {streamingPending && <span role="status">生成流程图中…</span>}
          {diagramReady && (
            <div className="flex items-center gap-0.5 border-r border-border/60 pr-1.5" role="group" aria-label="流程图缩放控制">
              <button
                type="button"
                className="markdown-code-copy"
                aria-label="缩小流程图"
                title="缩小流程图"
                disabled={zoomMode === "manual" && zoom <= MIN_INLINE_ZOOM}
                onClick={() => handleStepZoom(-ZOOM_STEP)}
              >
                -
              </button>
              <span
                data-testid="mermaid-zoom-readout"
                className="min-w-9 text-center font-mono text-[10.5px] text-foreground/85"
              >
                {zoomReadout}
              </span>
              <button
                type="button"
                className="markdown-code-copy"
                aria-label="放大流程图"
                title="放大流程图"
                disabled={zoomMode === "manual" && zoom >= MAX_INLINE_ZOOM}
                onClick={() => handleStepZoom(ZOOM_STEP)}
              >
                +
              </button>
              <button
                type="button"
                className={`markdown-code-copy ${zoomMode === "fit" ? "bg-accent text-foreground font-medium" : ""}`}
                aria-label="适应宽度"
                aria-pressed={zoomMode === "fit"}
                onClick={() => {
                  setZoomMode("fit");
                  setZoom(1);
                }}
              >
                适应宽度
              </button>
              <button
                type="button"
                className={`markdown-code-copy ${zoomMode === "manual" && zoom === 1 ? "bg-accent text-foreground font-medium" : ""}`}
                aria-label="原始尺寸 100%"
                aria-pressed={zoomMode === "manual" && zoom === 1}
                onClick={() => {
                  setZoomMode("manual");
                  setZoom(1);
                }}
              >
                100%
              </button>
              <button
                type="button"
                className="markdown-code-copy inline-flex items-center gap-0.5"
                aria-label="弹窗大图查看"
                title="弹窗大图查看"
                onClick={() => setModalOpen(true)}
              >
                <Maximize2 size={11} />
                <span>大图</span>
              </button>
            </div>
          )}
          <button
            type="button"
            className="markdown-code-copy"
            disabled={streamingPending}
            onClick={() => {
              if (streamingPending) return;
              if (showingSource) setFailed(false);
              setView(showingSource ? "diagram" : "source");
            }}
            aria-label={showingSource ? "显示图表" : "显示源码"}
          >
            {showingSource ? "图表" : "源码"}
          </button>
          {copyButton}
        </div>
      </div>
      {showingSource ? (
        <>
          <MermaidSource raw={raw} />
          {failed && <div className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">流程图语法暂无法渲染，已展示源码</div>}
        </>
      ) : (
        <div
          className="mermaid-diagram-stage min-w-0 max-w-full p-2"
          data-zoom-mode={zoomMode}
          aria-label="Mermaid 流程图"
          role="img"
        >
          {svg ? (
            <div
              ref={svgHostRef}
              className="mermaid-diagram-svg"
              data-zoom-mode={zoomMode}
              data-has-size={naturalSize ? "true" : "false"}
              style={buildZoomStyle(zoomMode, zoom, naturalSize)}
              onClick={(e) => handleDiagramLinkClick(e)}
              onAuxClick={(e) => handleDiagramLinkClick(e, true)}
            />
          ) : (
            <span className="text-xs text-muted-foreground">正在绘制流程图…</span>
          )}
        </div>
      )}
      {modalOpen && diagramReady && (
        <MermaidModalViewer svg={svg} naturalSize={naturalSize} onClose={() => setModalOpen(false)} />
      )}
    </div>
  );
}
