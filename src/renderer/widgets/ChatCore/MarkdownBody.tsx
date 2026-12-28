import { createContext, memo, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import Markdown, { type Components, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ImageLightbox, galleryImageForElement, safeImageSource, type GalleryImage } from "../ImageLightbox";
import { isFileCandidate, isTraversalImageRef, normalizeMarkdownFileLinks, remarkFileLinks } from "../fileLinks";
import { isHtmlPreviewCandidateCode, isHtmlPreviewPath } from "../htmlPreviewLink";
import { CodeBlockView, CopyCode, highlightCode, stabilizeStreamingMarkdown } from "./markdown/markdownCode";
import {
  displayImageLabel,
  MediaVariantContext,
  MessageContext,
  type RichTextContext,
} from "./markdown/markdownContext";
import {
  ExtractedMediaGroup,
  FileBatch,
  FileLink,
  HtmlHrefLink,
  OutsideImageNotice,
  ProjectImage,
  RemoteImagePlaceholder,
  ResolvedImageSlot,
} from "./markdown/markdownMedia";
import { rehypeExtractInlineImages, splitLargeMarkdownSegments } from "./markdown/markdownRehypeImages";

export { highlightCode, ProjectImage, RemoteImagePlaceholder, stabilizeStreamingMarkdown, type RichTextContext };

const rehypePlugins: Options["rehypePlugins"] = [rehypeExtractInlineImages];

const urlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && /^https?:/i.test(url)) return "";
  if (key === "href" && url.startsWith("syn-kb://")) return url;
  if (key === "href" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return url;
  if (key === "href" && isHtmlPreviewPath(url)) return url;
  if (key === "src" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return "";
  if (safeImageSource(url)) return url;
  if (key === "href" && /^https?:/i.test(url)) return url;
  return /^[^:/\\]+(?:\/[^:/\\]+)*$/.test(url) ? url : "";
};

function normalizeWikiLinks(text: string): string {
  if (!text.includes("[[")) return text;
  const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(/\[\[([^\]|\r\n#]+?)(?:#[^\]|\r\n]+)?(?:\|([^\]\r\n]+?))?\]\]/g, (_m, targetRaw: string, aliasRaw?: string) => {
        const target = targetRaw.trim();
        if (!target) return _m;
        const label = (aliasRaw ?? target).trim();
        return `[${label}](syn-kb://${encodeURIComponent(target)})`;
      });
    })
    .join("");
}

const WikiLinkContext = createContext<((target: string) => void) | undefined>(undefined);

function resolveWikiKbPath(rawTarget: string, kbPaths?: readonly string[], currentKbDocPath?: string): string {
  const clean = rawTarget
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/^01-精华层\//, "")
    .trim();
  const withExt = /\.[a-z0-9]{1,8}$/i.test(clean) ? clean : `${clean}.md`;
  if (kbPaths?.length) {
    const exact = kbPaths.find((p) => p === clean || p === withExt);
    if (exact) return exact;
    if (currentKbDocPath?.includes("/")) {
      const dir = currentKbDocPath.slice(0, currentKbDocPath.lastIndexOf("/"));
      const rel = kbPaths.find((p) => p === `${dir}/${clean}` || p === `${dir}/${withExt}`);
      if (rel) return rel;
    }
    const lowerClean = clean.toLowerCase();
    const lowerWithExt = withExt.toLowerCase();
    const suffix = kbPaths.find(
      (p) =>
        p.toLowerCase() === lowerClean ||
        p.toLowerCase() === lowerWithExt ||
        p.toLowerCase().endsWith(`/${lowerWithExt}`) ||
        p.toLowerCase().endsWith(`/${lowerClean}`),
    );
    if (suffix) return suffix;
  }
  return withExt;
}

function WikiKbLink({ href, children }: { href: string; children: ReactNode }) {
  const onOpenWikiLink = useContext(WikiLinkContext);
  const { onOpenKbDoc, kbPaths, kbDocPath } = useContext(MessageContext);
  let decoded = href.slice("syn-kb://".length);
  try {
    decoded = decodeURIComponent(decoded);
  } catch (err) {
    console.warn("[MarkdownBody] decodeURIComponent fallback:", err);
  }
  const resolved = resolveWikiKbPath(decoded, kbPaths, kbDocPath);
  if (!onOpenWikiLink && !onOpenKbDoc) {
    return <span className="font-medium text-primary/85">{children}</span>;
  }
  return (
    <button
      type="button"
      data-testid="kb-wiki-link"
      data-kb-wikilink={resolved}
      title={`打开知识库文档：${resolved}`}
      onClick={() => {
        if (onOpenWikiLink) onOpenWikiLink(decoded);
        else onOpenKbDoc?.(resolved);
      }}
      className="inline cursor-pointer rounded bg-primary/8 px-1 py-px font-medium text-primary underline decoration-primary/50 underline-offset-2 transition-colors hover:bg-primary/15 hover:text-primary/85"
    >
      {children}
    </button>
  );
}

const fastPlainPlugins: Options["remarkPlugins"] = [[remarkFileLinks, { scan: false }]];
const gfmOnlyPlugins: Options["remarkPlugins"] = [remarkGfm];
const plainPlugins: Options["remarkPlugins"] = [remarkGfm, [remarkFileLinks, { scan: false }]];
const filePlugins: Options["remarkPlugins"] = [remarkGfm, [remarkFileLinks, { scan: true }]];
const GFM_SYNTAX_RE = /\||~~|http|www\.|@|\[[ xX ]\]|\[\^/;
const STREAMING_WALK_RE = /\]|http|file:|data:|javascript:|vbscript:/;
function hasGfmSyntax(text: string): boolean {
  return GFM_SYNTAX_RE.test(text);
}

function parseFenceContainerPrefix(prefix: string): { quoteDepth: number; indentLength: number } {
  let cursor = prefix;
  let quoteDepth = 0;
  while (true) {
    const match = cursor.match(/^[ \t]*> ?/);
    if (!match) break;
    quoteDepth += 1;
    cursor = cursor.slice(match[0].length);
  }
  let indentLength = 0;
  for (const ch of cursor) {
    indentLength += ch === "\t" ? 4 : 1;
  }
  return { quoteDepth, indentLength };
}

function stripFenceContainerPrefix(
  line: string,
  quoteDepth: number,
  indentLength: number,
): { matchedQuotes: boolean; rest: string } {
  let rest = line;
  for (let i = 0; i < quoteDepth; i++) {
    const match = rest.match(/^[ \t]*> ?/);
    if (!match) return { matchedQuotes: false, rest };
    rest = rest.slice(match[0].length);
  }
  if (indentLength > 0) {
    let remaining = indentLength;
    let idx = 0;
    while (idx < rest.length && remaining > 0) {
      if (rest[idx] === " ") {
        remaining -= 1;
        idx += 1;
      } else if (rest[idx] === "\t") {
        remaining = Math.max(0, remaining - 4);
        idx += 1;
      } else {
        break;
      }
    }
    rest = rest.slice(idx);
  }
  return { matchedQuotes: true, rest };
}

function unclosedMermaidSource(text: string, isStreaming: boolean): string | undefined {
  if (!isStreaming) return undefined;
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/(?:^|\n)`{1,2}$/, (match) => (match.startsWith("\n") ? "\n" : ""));
  let fence:
    | { char: "`" | "~"; length: number; language: string; quoteDepth: number; indentLength: number; body: string[] }
    | undefined;
  const lines = normalized.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const stripped = stripFenceContainerPrefix(line, fence.quoteDepth, fence.indentLength);
      if (fence.quoteDepth > 0 && !stripped.matchedQuotes) {
        if (i === lines.length - 1 && /^[ \t]*$/.test(line)) continue;
        fence = undefined;
      } else {
        const closing = stripped.rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) {
          fence = undefined;
        } else {
          fence.body.push(stripped.rest);
        }
        continue;
      }
    }
    const opening = line.match(/^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)?)(`{3,}|~{3,})(.*)$/);
    if (!opening) continue;
    const { quoteDepth, indentLength } = parseFenceContainerPrefix(opening[1]);
    const marker = opening[2];
    const char = marker[0] as "`" | "~";
    const info = opening[3];
    if (char === "`" && info.includes("`")) continue;
    fence = {
      char,
      length: marker.length,
      language: info.trim().split(/\s+/, 1)[0]?.toLowerCase().replace(/^language-/, "") ?? "",
      quoteDepth,
      indentLength,
      body: [],
    };
  }
  return fence?.language === "mermaid" ? fence.body.join("\n") : undefined;
}

const components: Components = {
  section: ({ node, children, ...props }) =>
    typeof node?.properties?.["data-file-paths"] === "string" ? (
      <FileBatch paths={node.properties["data-file-paths"]}>{children}</FileBatch>
    ) : (
      <section {...props}>{children}</section>
    ),
  div: ({ node, children, ...props }) => {
    if (node?.properties?.["data-markdown-media-group"] === "true") {
      const count = Number(node.properties["data-markdown-media-count"]) || 1;
      return <ExtractedMediaGroup count={count}>{children}</ExtractedMediaGroup>;
    }
    return <div {...props}>{children}</div>;
  },
  span: ({ node, children, ...props }) =>
    node?.properties?.["data-inline-image-badge"] === "true" ? (
      <span
        data-inline-image-badge="true"
        className="mx-0.5 inline-flex items-center rounded bg-accent/70 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground align-baseline"
      >
        {children}
      </span>
    ) : typeof node?.properties?.["data-file-path"] === "string" ? (
      <FileLink path={node.properties["data-file-path"]}>{children}</FileLink>
    ) : (
      <span {...props}>{children}</span>
    ),
  code: ({ node, children, className }) =>
    node?.properties?.["data-image-rejected"] === "outside" ? (
      <OutsideImageNotice
        label={children}
        candidate={
          typeof node?.properties?.["data-file-path"] === "string"
            ? node.properties["data-file-path"]
            : typeof children === "string"
              ? children
              : undefined
        }
      />
    ) : typeof node?.properties?.["data-file-path"] === "string" ? (
      <FileLink path={node.properties["data-file-path"]}>{children}</FileLink>
    ) : !className && typeof children === "string" && isHtmlPreviewCandidateCode(children) ? (
      <HtmlHrefLink href={children}>{children}</HtmlHrefLink>
    ) : (
      <code className={className}>{children}</code>
    ),
  pre: ({ children }) => <CopyCode>{children}</CopyCode>,
  table: ({ children, ...props }) => <div className="markdown-table-wrap"><table {...props}>{children}</table></div>,
  img: function MessageImage({ node, alt, src }) {
    const { setImage, nodeId, projectId, threadId, messageId, isStreaming } = useContext(MessageContext);
    const variant = useContext(MediaVariantContext);
    const rawSrc =
      typeof node?.properties?.["data-raw-src"] === "string"
        ? node.properties["data-raw-src"]
        : typeof src === "string"
          ? src
          : "";
    const filePath = typeof node?.properties?.["data-file-path"] === "string" ? node.properties["data-file-path"] : undefined;

    if (/^https?:\/\//i.test(rawSrc)) {
      return <RemoteImagePlaceholder url={rawSrc} alt={alt} />;
    }
    if (typeof src === "string" && safeImageSource(src)) {
      const label = displayImageLabel(alt, rawSrc);
      const trigger = (imgClass: string, btnClass: string) => (
        <button
          type="button"
          className={btnClass}
          onClick={(e) => {
            e.currentTarget.focus({ preventScroll: true });
            setImage?.(src);
          }}
          aria-label={"放大图片 " + (alt || "")}
        >
          <img data-lightbox-image="true" src={src} alt={alt || "图片"} className={imgClass} />
        </button>
      );
      if (variant === "gallery") {
        return (
          <figure className="group m-0 overflow-hidden rounded-lg border bg-card/60">
            {trigger(
              "h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]",
              "block aspect-[4/3] w-full overflow-hidden bg-muted/20",
            )}
            <figcaption className="truncate border-t bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground" title={label}>
              {label}
            </figcaption>
          </figure>
        );
      }
      return (
        <figure className="m-0 w-fit max-w-full overflow-hidden rounded-xl border bg-card/60">
          {trigger("block max-h-72 w-auto max-w-full object-contain", "block max-w-md overflow-hidden bg-muted/20")}
          <figcaption className="flex items-center justify-between gap-3 border-t bg-card/85 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span className="truncate" title={label}>{label}</span>
          </figcaption>
        </figure>
      );
    }
    if (node?.properties?.["data-image-rejected"] === "outside" || isTraversalImageRef(rawSrc)) {
      return <OutsideImageNotice label={alt || rawSrc || "图片"} candidate={filePath ?? (rawSrc || undefined)} />;
    }
    if (rawSrc && /^(?:javascript|vbscript|data):/i.test(rawSrc)) {
      return <span data-unsafe-link="true">{alt || "图片"}</span>;
    }
    if (messageId) {
      if (isStreaming) {
        return <span className="text-xs text-muted-foreground">{alt || rawSrc || "图片"}</span>;
      }
      if (filePath) {
        return <ResolvedImageSlot candidate={filePath} fallbackAlt={alt || filePath} />;
      }
    }
    return (
      <ProjectImage
        src={typeof src === "string" && src ? src : rawSrc}
        alt={alt || "图片"}
        contextNodeId={nodeId}
        contextProjectId={projectId}
        contextThreadId={threadId}
      />
    );
  },
  // Web links open in the system browser; image-wrapping external links and unsafe schemes stay inert.
  a: ({ node, children, href }) =>
    typeof node?.properties?.["data-remote-image-link"] === "string" ? (
      <RemoteImagePlaceholder
        url={node.properties["data-remote-image-link"]}
        alt={typeof node.properties["data-remote-image-alt"] === "string" ? node.properties["data-remote-image-alt"] : undefined}
      />
    ) : node?.properties?.["data-image-rejected"] === "outside" ? (
      <OutsideImageNotice
        label={children}
        candidate={typeof node?.properties?.["data-file-path"] === "string" ? node.properties["data-file-path"] : undefined}
      />
    ) : typeof node?.properties?.["data-file-path"] === "string" ? (
      <FileLink path={node.properties["data-file-path"]}>{children}</FileLink>
    ) : href && href.startsWith("syn-kb://") ? (
      <WikiKbLink href={href}>{children}</WikiKbLink>
    ) : href && isHtmlPreviewPath(href) ? (
      <HtmlHrefLink href={href}>{children}</HtmlHrefLink>
    ) : href && /^https?:\/\//i.test(href) ? (
      <a
        href={href}
        title={"在浏览器打开 " + href}
        className="underline underline-offset-2 hover:text-foreground"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void window.synDesktop?.openExternal(href).catch(() => toast.error("无法打开链接"));
        }}
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          void window.synDesktop?.openExternal(href).catch(() => toast.error("无法打开链接"));
        }}
      >
        {children}
      </a>
    ) : (
      <span data-unsafe-link={!href ? "true" : undefined} title={href || undefined}>
        {children}
      </span>
    ),
};

function pickPlainPlugins(text: string): Options["remarkPlugins"] | undefined {
  const needsGfm = hasGfmSyntax(text);
  if (STREAMING_WALK_RE.test(text)) return needsGfm ? plainPlugins : fastPlainPlugins;
  return needsGfm ? gfmOnlyPlugins : undefined;
}

const MarkdownBody = memo(function MarkdownBody({
  text, nodeId, projectId, threadId, messageId, isStreaming = false, kbDocPath, kbPaths, onOpenKbDoc, onOpenWikiLink,
}: { text: string; onOpenWikiLink?: (target: string) => void } & RichTextContext) {
  const [image, setImage] = useState<string>();
  const markdownRootRef = useRef<HTMLDivElement>(null);
  const streamingMermaidSource = useMemo(() => unclosedMermaidSource(text, isStreaming), [text, isStreaming]);
  const context = useMemo(
    () => ({ nodeId, projectId, threadId, messageId, isStreaming, kbDocPath, kbPaths, onOpenKbDoc, setImage, streamingMermaidSource }),
    [nodeId, projectId, threadId, messageId, isStreaming, kbDocPath, kbPaths, onOpenKbDoc, streamingMermaidSource],
  );
  const enableWikiLinks = Boolean(onOpenWikiLink || onOpenKbDoc);
  const markdownText = useMemo(
    () => {
      const base = normalizeMarkdownFileLinks(stabilizeStreamingMarkdown(text, isStreaming));
      return enableWikiLinks ? normalizeWikiLinks(base) : base;
    },
    [text, isStreaming, enableWikiLinks],
  );
  const galleryImages = useMemo<GalleryImage[]>(() => {
    if (!image) return [];
    const domImgs = Array.from(
      markdownRootRef.current?.querySelectorAll<HTMLImageElement>('img[data-lightbox-image="true"]') ?? [],
    )
      .filter((el) => safeImageSource(el.src))
      .map(galleryImageForElement);
    if (domImgs.length) return domImgs;
    const matched = [...markdownText.matchAll(/!\[[^\]]*\]\(([^\s)]+)\)/g)]
      .map((m) => m[1])
      .filter(safeImageSource)
      .map((src) => ({ src }));
    return matched.length ? matched : [{ src: image }];
  }, [image, markdownText]);
  // Keep file link structure even when projectId or nodeId is transiently missing (e.g. hydrating or offline).
  const scanFiles = Boolean(!isStreaming && messageId);
  const hasFileContext = Boolean(messageId || (nodeId && (projectId || kbDocPath)));
  const largeSegments = useMemo(
    () => (scanFiles || hasFileContext ? null : splitLargeMarkdownSegments(markdownText)),
    [scanFiles, hasFileContext, markdownText],
  );
  const remarkPlugins = scanFiles
    ? filePlugins
    : hasFileContext || STREAMING_WALK_RE.test(markdownText)
      ? hasGfmSyntax(markdownText)
        ? plainPlugins
        : fastPlainPlugins
      : hasGfmSyntax(markdownText)
        ? gfmOnlyPlugins
        : undefined;
  return (
    <WikiLinkContext.Provider value={onOpenWikiLink}>
    <MessageContext.Provider value={context}>
      <div ref={markdownRootRef} className="markdown min-w-0 max-w-full">
        {image && (
          <ImageLightbox
            images={galleryImages}
            initialIndex={Math.max(0, galleryImages.findIndex((g) => g.src === image))}
            close={() => setImage(undefined)}
          />
        )}
        {largeSegments ? (
          <section data-file-paths="[]">
            {largeSegments.map((seg, idx) =>
              seg.kind === "p" ? (
                <p key={idx}>{seg.text}</p>
              ) : seg.kind === "code" ? (
                <CodeBlockView key={idx} raw={seg.raw} language={seg.language} />
              ) : (
                <Markdown key={idx} urlTransform={urlTransform} remarkPlugins={pickPlainPlugins(seg.text)} rehypePlugins={rehypePlugins} components={components}>
                  {seg.text}
                </Markdown>
              ),
            )}
          </section>
        ) : (
          <Markdown urlTransform={urlTransform} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
            {markdownText}
          </Markdown>
        )}
      </div>
    </MessageContext.Provider>
    </WikiLinkContext.Provider>
  );
});

export default MarkdownBody;
