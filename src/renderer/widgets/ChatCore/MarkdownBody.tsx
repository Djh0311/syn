import { memo, useContext, useMemo, useRef, useState } from "react";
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
  if (key === "href" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return url;
  if (key === "href" && isHtmlPreviewPath(url)) return url;
  if (key === "src" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return "";
  if (safeImageSource(url)) return url;
  if (key === "href" && /^https?:/i.test(url)) return url;
  return /^[^:/\\]+(?:\/[^:/\\]+)*$/.test(url) ? url : "";
};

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
  text, nodeId, projectId, threadId, messageId, isStreaming = false, kbDocPath, kbPaths, onOpenKbDoc,
}: { text: string } & RichTextContext) {
  const [image, setImage] = useState<string>();
  const markdownRootRef = useRef<HTMLDivElement>(null);
  const streamingMermaidSource = useMemo(() => unclosedMermaidSource(text, isStreaming), [text, isStreaming]);
  const context = useMemo(
    () => ({ nodeId, projectId, threadId, messageId, isStreaming, kbDocPath, kbPaths, onOpenKbDoc, setImage, streamingMermaidSource }),
    [nodeId, projectId, threadId, messageId, isStreaming, kbDocPath, kbPaths, onOpenKbDoc, streamingMermaidSource],
  );
  const markdownText = useMemo(
    () => normalizeMarkdownFileLinks(stabilizeStreamingMarkdown(text, isStreaming)),
    [text, isStreaming],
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
  );
});

export default MarkdownBody;
