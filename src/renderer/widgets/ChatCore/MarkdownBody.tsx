import { createContext, memo, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import Markdown, { type Components, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ImageLightbox, isRemoteHttpImageUrl, safeImageSource, type GalleryImage } from "../ImageLightbox";
import { extractRemoteHost, isFileCandidate, isTraversalImageRef, normalizeMarkdownFileLinks, remarkFileLinks } from "../fileLinks";
import { isHtmlPreviewCandidateCode, isHtmlPreviewPath } from "../htmlPreviewLink";
import { CodeBlockView, CopyCode, highlightCode, stabilizeStreamingMarkdown } from "./markdown/markdownCode";
import {
  displayImageLabel,
  MessageContext,
  type RichTextContext,
} from "./markdown/markdownContext";
import {
  ExtractedMediaGroup,
  FileBatch,
  FileLink,
  HtmlHrefLink,
  InlineDataImage,
  OutsideImageNotice,
  ProjectImage,
  ResolvedImageSlot,
} from "./markdown/markdownMedia";
import { RemoteImage } from "./markdown/RemoteImage";
import { rehypeExtractInlineImages, splitLargeMarkdownSegments } from "./markdown/markdownRehypeImages";

export { highlightCode, ProjectImage, RemoteImage, stabilizeStreamingMarkdown, type RichTextContext };

const rehypePluginsDefault: Options["rehypePlugins"] = [[rehypeExtractInlineImages, { allowRemoteImages: false }]];
const rehypePluginsWithRemote: Options["rehypePlugins"] = [[rehypeExtractInlineImages, { allowRemoteImages: true }]];

function createUrlTransform(allowRemoteImages: boolean): UrlTransform {
  return (url, key, node) => {
    if (key === "href" && url.startsWith("syn-kb://")) return url;
    if (key === "href" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return url;
    if (key === "href" && isHtmlPreviewPath(url)) return url;
    if (key === "src" && node.properties["data-file-path"] && isFileCandidate(url, { allowParensAndComma: true })) return "";
    if (key === "src" && isRemoteHttpImageUrl(url)) return allowRemoteImages ? url : "";
    if (safeImageSource(url)) return url;
    if (key === "href" && /^https?:/i.test(url)) return url;
    return /^[^:/\\]+(?:\/[^:/\\]+)*$/.test(url) ? url : "";
  };
}

const urlTransformDefault = createUrlTransform(false);
const urlTransformWithRemote = createUrlTransform(true);

function ExternalImageLinkChip({ url, alt, linkHref }: { url: string; alt?: string; linkHref?: string }) {
  const normalizedUrl = url.trim();
  const targetUrl = linkHref && isRemoteHttpImageUrl(linkHref) ? linkHref.trim() : normalizedUrl;
  const host = extractRemoteHost(normalizedUrl) ?? "外部域名";
  const label = displayImageLabel(alt, normalizedUrl);
  const summary = label && label !== "图片" ? `${label} · ${host}` : host;
  return (
    <span
      data-external-image-link={normalizedUrl}
      title={targetUrl}
      className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground align-baseline"
    >
      <span className="min-w-0 truncate">外链图片：{summary}</span>
      <button
        type="button"
        className="shrink-0 text-primary underline underline-offset-2 hover:text-primary/80"
        onClick={() => {
          if (!window.synDesktop?.openExternal) {
            toast.error("当前环境不支持在浏览器打开链接");
            return;
          }
          void window.synDesktop.openExternal(targetUrl).catch(() => toast.error("无法打开链接"));
        }}
      >
        打开原链接
      </button>
    </span>
  );
}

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
    const { nodeId, projectId, threadId, messageId, isStreaming, allowRemoteImages } = useContext(MessageContext);
    const rawSrc =
      typeof node?.properties?.["data-raw-src"] === "string"
        ? node.properties["data-raw-src"]
        : typeof src === "string"
          ? src
          : "";
    const filePath = typeof node?.properties?.["data-file-path"] === "string" ? node.properties["data-file-path"] : undefined;
    const rawLinkHref =
      typeof node?.properties?.["data-image-link-href"] === "string"
        ? node.properties["data-image-link-href"]
        : undefined;
    const linkHref = rawLinkHref && isRemoteHttpImageUrl(rawLinkHref) ? rawLinkHref : undefined;

    if (isRemoteHttpImageUrl(rawSrc)) {
      return allowRemoteImages === true ? (
        <RemoteImage url={rawSrc} alt={alt} linkHref={linkHref} />
      ) : (
        <ExternalImageLinkChip url={rawSrc} alt={alt} linkHref={linkHref} />
      );
    }
    if (rawSrc && /^https?:/i.test(rawSrc.trim())) {
      return <span data-unsafe-link="true">{alt || "图片"}</span>;
    }
    if (typeof src === "string" && safeImageSource(src)) {
      return <InlineDataImage src={src} alt={alt} rawSrc={rawSrc} externalUrl={linkHref} />;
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
        return <ResolvedImageSlot candidate={filePath} fallbackAlt={alt || filePath} externalUrl={linkHref} />;
      }
    }
    return (
      <ProjectImage
        src={typeof src === "string" && src ? src : rawSrc}
        alt={alt || "图片"}
        contextNodeId={nodeId}
        contextProjectId={projectId}
        contextThreadId={threadId}
        externalUrl={linkHref}
      />
    );
  },
  // Web links open in the system browser; image-wrapping links are neutralized to spans and unsafe schemes stay inert.
  a: ({ node, children, href }) =>
    node?.properties?.["data-image-rejected"] === "outside" ? (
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
  text, nodeId, projectId, threadId, messageId, isStreaming = false, kbDocPath, kbPaths, onOpenKbDoc, onOpenWikiLink, allowRemoteImages = false,
}: { text: string; onOpenWikiLink?: (target: string) => void } & RichTextContext) {
  const [gallery, setGallery] = useState<{ items: GalleryImage[]; initialIndex: number }>();
  const markdownRootRef = useRef<HTMLDivElement>(null);
  const streamingMermaidSource = useMemo(() => unclosedMermaidSource(text, isStreaming), [text, isStreaming]);
  const context = useMemo(
    () => ({
      nodeId,
      projectId,
      threadId,
      messageId,
      isStreaming,
      kbDocPath,
      kbPaths,
      onOpenKbDoc,
      allowRemoteImages,
      openGallery: setGallery,
      streamingMermaidSource,
    }),
    [nodeId, projectId, threadId, messageId, isStreaming, kbDocPath, kbPaths, onOpenKbDoc, allowRemoteImages, streamingMermaidSource],
  );
  const enableWikiLinks = Boolean(onOpenWikiLink || onOpenKbDoc);
  const markdownText = useMemo(
    () => {
      const base = normalizeMarkdownFileLinks(stabilizeStreamingMarkdown(text, isStreaming));
      return enableWikiLinks ? normalizeWikiLinks(base) : base;
    },
    [text, isStreaming, enableWikiLinks],
  );
  const activeUrlTransform = allowRemoteImages === true ? urlTransformWithRemote : urlTransformDefault;
  const activeRehypePlugins = allowRemoteImages === true ? rehypePluginsWithRemote : rehypePluginsDefault;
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
        {gallery && (
          <ImageLightbox
            images={gallery.items}
            initialIndex={gallery.initialIndex}
            close={() => setGallery(undefined)}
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
                <Markdown key={idx} urlTransform={activeUrlTransform} remarkPlugins={pickPlainPlugins(seg.text)} rehypePlugins={activeRehypePlugins} components={components}>
                  {seg.text}
                </Markdown>
              ),
            )}
          </section>
        ) : (
          <Markdown urlTransform={activeUrlTransform} remarkPlugins={remarkPlugins} rehypePlugins={activeRehypePlugins} components={components}>
            {markdownText}
          </Markdown>
        )}
      </div>
    </MessageContext.Provider>
    </WikiLinkContext.Provider>
  );
});

export default MarkdownBody;
