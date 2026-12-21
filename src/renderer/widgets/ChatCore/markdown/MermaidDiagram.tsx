import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { toast } from "sonner";

type MermaidView = "diagram" | "source";
type MermaidModule = typeof import("mermaid");

const MAX_MERMAID_SVG_WIDTH = 3200;

let mermaidModule: Promise<MermaidModule> | undefined;
let renderQueue: Promise<void> = Promise.resolve();
let nextRenderId = 0;

function loadMermaid() {
  mermaidModule ??= import("mermaid");
  return mermaidModule;
}

function renderInOrder<T>(render: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(render, render);
  renderQueue = result.then(() => undefined, () => undefined);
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
    void window.synDesktop?.openExternal(href).catch(() => toast.error("无法打开链接"));
  }
}

function MermaidSource({ raw }: { raw: string }) {
  return (
    <pre className="m-0 min-w-0 max-w-full whitespace-pre-wrap break-words overflow-x-hidden px-3 py-2 font-mono text-xs leading-relaxed">
      <code className="language-mermaid">{raw.replace(/\n$/, "")}</code>
    </pre>
  );
}

export function MermaidDiagram({ raw, streamingPending = false, copyButton }: { raw: string; streamingPending?: boolean; copyButton: ReactNode }) {
  const [theme, setTheme] = useState(() => typeof document === "undefined" ? "dark" : activeMermaidTheme());
  const [view, setView] = useState<MermaidView>(streamingPending ? "source" : "diagram");
  const [svg, setSvg] = useState("");
  const [failed, setFailed] = useState(false);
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
  }, [raw, streamingPending]);

  useEffect(() => {
    if (streamingPending || view !== "diagram") return;
    let cancelled = false;
    setSvg("");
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
          } else {
            setSvg("");
            setFailed(true);
            setView("source");
          }
        }
      } catch {
        removeOrphanRender(id);
        if (!cancelled) {
          setSvg("");
          setFailed(true);
          setView("source");
        }
      } finally {
        removeOrphanRender(id);
      }
    }).catch(() => {
      if (!cancelled) {
        setFailed(true);
        setView("source");
      }
    });
    return () => { cancelled = true; };
  }, [raw, streamingPending, theme, view]);

  const showingSource = streamingPending || view === "source" || failed;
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
  return (
    <div className="my-3 min-w-0 max-w-full overflow-hidden rounded-lg border bg-card/60" data-language="mermaid">
      <div className="flex min-h-8 min-w-0 items-center justify-between gap-2 border-b bg-muted/40 px-2.5 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate"><span className="font-mono">mermaid</span><span className="ml-1.5">流程图</span></span>
        <div className="flex shrink-0 items-center gap-1.5">
          {streamingPending && <span role="status">生成流程图中…</span>}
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
        <div className="min-w-0 max-w-full overflow-x-auto p-2" aria-label="Mermaid 流程图" role="img">
          {svg ? (
            <div
              ref={svgHostRef}
              className="mermaid-diagram-svg"
              onClick={(e) => handleDiagramLinkClick(e)}
              onAuxClick={(e) => handleDiagramLinkClick(e, true)}
            />
          ) : (
            <span className="text-xs text-muted-foreground">正在绘制流程图…</span>
          )}
        </div>
      )}
    </div>
  );
}
