import { isRemoteHttpImageUrl, safeImageSource } from "../../ImageLightbox";
import { isImageCandidatePath, isTraversalImageRef } from "../../fileLinks";
import { canonicalLanguage } from "./markdownCode";
import { displayImageLabel } from "./markdownContext";

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const TRANSPARENT_INLINE_TAGS = new Set(["em", "strong", "del", "s", "b", "i", "span"]);
const LIST_BLOCK_TAGS = new Set(["p", "ul", "ol", "blockquote", "pre", "table", "div", "hr", "h1", "h2", "h3", "h4", "h5", "h6"]);
const IMAGE_MARKER_RE = /\uE000(\d+)\uE001/g;
const CLEAN_PARENS_IMAGE_RE = /[（(]([^（）()\uE000]*\uE000\d+\uE001[^（）()]*)[）)]/g;

function hastText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

function findExtractableImageDescendant(node: HastNode, allowRemoteImages: boolean): HastNode | undefined {
  for (const child of node.children ?? []) {
    if (isExtractableImageHast(child, allowRemoteImages)) return child;
    if (child.type === "element" && TRANSPARENT_INLINE_TAGS.has(child.tagName ?? "")) {
      const nested = findExtractableImageDescendant(child, allowRemoteImages);
      if (nested) return nested;
    }
  }
  return undefined;
}

function isExtractableImageHast(node: HastNode, allowRemoteImages: boolean): boolean {
  if (node.type !== "element") return false;
  const props = node.properties ?? {};
  if (node.tagName === "img") {
    const rawSrc = String(props["data-raw-src"] ?? props.src ?? "").trim();
    if (props["data-image-rejected"] === "outside" || isTraversalImageRef(rawSrc)) return false;
    if (rawSrc && /^file:/i.test(rawSrc) && !isImageCandidatePath(rawSrc)) return false;
    if (isRemoteHttpImageUrl(rawSrc) && !allowRemoteImages) return false;
    if (rawSrc && /^(?:javascript|vbscript|data):/i.test(rawSrc) && !safeImageSource(rawSrc)) return false;
    return true;
  }
  if (node.tagName === "span" && props["data-neutralized-image-link"] === "true") {
    return Boolean(findExtractableImageDescendant(node, allowRemoteImages));
  }
  if (
    (node.tagName === "span" || node.tagName === "code" || node.tagName === "a") &&
    typeof props["data-file-path"] === "string" &&
    props["data-image-rejected"] !== "outside" &&
    isImageCandidatePath(props["data-file-path"])
  ) {
    return true;
  }
  return false;
}

function extractLabelForHastImage(node: HastNode, allowRemoteImages: boolean): string {
  const props = node.properties ?? {};
  if (node.tagName === "span" && props["data-neutralized-image-link"] === "true") {
    const inner = findExtractableImageDescendant(node, allowRemoteImages);
    if (inner) return extractLabelForHastImage(inner, allowRemoteImages);
  }
  const alt = typeof props.alt === "string" ? props.alt : hastText(node);
  const srcHint =
    typeof props["data-file-path"] === "string"
      ? props["data-file-path"]
      : typeof props["data-raw-src"] === "string"
        ? props["data-raw-src"]
        : typeof props.src === "string"
          ? props.src
          : "";
  return displayImageLabel(alt, srcHint);
}

function createMediaGroupHast(extracted: HastNode[]): HastNode {
  return {
    type: "element",
    tagName: "div",
    properties: {
      "data-markdown-media-group": "true",
      "data-markdown-media-count": String(extracted.length),
    },
    children: extracted,
  };
}

function mergeAdjacentTextNodes(nodes: HastNode[]): HastNode[] {
  const merged: HastNode[] = [];
  for (const node of nodes) {
    if (node.type === "text" && merged.length > 0 && merged[merged.length - 1].type === "text") {
      merged[merged.length - 1] = {
        type: "text",
        value: (merged[merged.length - 1].value ?? "") + (node.value ?? ""),
      };
    } else {
      merged.push(node);
    }
  }
  return merged;
}

function hasVisibleContentAfterMarker(nodes: HastNode[], nodeIdx: number, charEndOffset: number): boolean {
  const curText = nodes[nodeIdx]?.value ?? "";
  const restOfCur = curText.slice(charEndOffset).replace(IMAGE_MARKER_RE, "");
  if (restOfCur.trim().length > 0) return true;
  for (let i = nodeIdx + 1; i < nodes.length; i++) {
    const txt = hastText(nodes[i]).replace(IMAGE_MARKER_RE, "");
    if (txt.trim().length > 0) return true;
  }
  return false;
}

function extractInlineImagesFromNodes(
  inlineNodes: HastNode[],
  allowRemoteImages: boolean,
): { cleaned: HastNode[]; extracted: HastNode[] } {
  const extracted: HastNode[] = [];
  const walk = (nodes: HastNode[]): HastNode[] => {
    const out: HastNode[] = [];
    for (const node of nodes) {
      if (isExtractableImageHast(node, allowRemoteImages)) {
        const idx = extracted.length;
        extracted.push(node);
        out.push({ type: "text", value: `\uE000${idx}\uE001` });
        continue;
      }
      if (node.type === "element" && node.children?.length && !LIST_BLOCK_TAGS.has(node.tagName ?? "")) {
        const nextChildren = walk(node.children);
        const onlyMarkersOrSpace = nextChildren.every(
          (c) => c.type === "text" && (c.value ?? "").replace(IMAGE_MARKER_RE, "").trim() === "",
        );
        if (TRANSPARENT_INLINE_TAGS.has(node.tagName ?? "") && onlyMarkersOrSpace) {
          out.push(...nextChildren);
        } else {
          out.push({ ...node, children: nextChildren });
        }
        continue;
      }
      out.push(node);
    }
    return mergeAdjacentTextNodes(out);
  };

  let cleaned = walk(inlineNodes);
  if (!extracted.length) return { cleaned: inlineNodes, extracted };

  // Strip empty parentheses wrapping only extracted images & separators, e.g. （![a](a.png)）
  cleaned = cleaned.map((node) => {
    if (node.type !== "text" || !node.value) return node;
    const nextVal = node.value.replace(CLEAN_PARENS_IMAGE_RE, (full, inner: string) => {
      const stripped = inner.replace(IMAGE_MARKER_RE, "").replace(/[\s、,，;；/和与]+/g, "");
      return stripped === "" ? "" : full;
    });
    return nextVal === node.value ? node : { ...node, value: nextVal };
  });

  // Replace remaining markers: keep tiny inline badge if mid-sentence or preceded by conjunction, else drop cleanly
  const finalNodes: HastNode[] = [];
  for (let ni = 0; ni < cleaned.length; ni++) {
    const node = cleaned[ni];
    if (node.type !== "text" || !node.value || !node.value.includes("\uE000")) {
      finalNodes.push(node);
      continue;
    }
    const text = node.value;
    let cursor = 0;
    let buf = "";
    IMAGE_MARKER_RE.lastIndex = 0;
    for (const m of text.matchAll(IMAGE_MARKER_RE)) {
      const at = m.index ?? 0;
      const idx = Number(m[1]);
      buf += text.slice(cursor, at);
      cursor = at + m[0].length;
      const hasAfter = hasVisibleContentAfterMarker(cleaned, ni, cursor);
      const beforeEndsWithConjunction = /(?:^|[\s\uE001])[和与或及、]$/.test(text.slice(0, at));
      const hasBefore =
        buf.trim().length > 0 ||
        finalNodes.some((n) => hastText(n).trim().length > 0);
      if (hasAfter || (hasBefore && beforeEndsWithConjunction)) {
        const label = extractLabelForHastImage(extracted[idx], allowRemoteImages);
        if (buf) {
          finalNodes.push({ type: "text", value: buf });
          buf = "";
        }
        finalNodes.push({
          type: "element",
          tagName: "span",
          properties: { "data-inline-image-badge": "true" },
          children: [{ type: "text", value: label }],
        });
      }
    }
    buf += text.slice(cursor);
    if (buf) {
      const trimmed = buf.replace(/[ \t]{2,}/g, " ");
      if (trimmed) finalNodes.push({ type: "text", value: trimmed });
    }
  }

  const nonEmpty = finalNodes.filter((n) => !(n.type === "text" && !(n.value ?? "").trim()));
  return { cleaned: nonEmpty.length ? finalNodes : [], extracted };
}

function isMediaGroupHast(node: HastNode): boolean {
  return node.type === "element" && node.tagName === "div" && node.properties?.["data-markdown-media-group"] === "true";
}

function isWhitespaceTextHast(node: HastNode): boolean {
  return node.type === "text" && !(node.value ?? "").trim();
}

function mergeAdjacentMediaGroups(nodes: HastNode[]): HastNode[] {
  const merged: HastNode[] = [];
  let pendingSpace: HastNode[] = [];
  for (const item of nodes) {
    if (isWhitespaceTextHast(item)) {
      pendingSpace.push(item);
      continue;
    }
    const prev = merged[merged.length - 1];
    if (prev && isMediaGroupHast(prev) && isMediaGroupHast(item)) {
      merged[merged.length - 1] = createMediaGroupHast([...(prev.children ?? []), ...(item.children ?? [])]);
      pendingSpace = [];
      continue;
    }
    if (pendingSpace.length) {
      merged.push(...pendingSpace);
      pendingSpace = [];
    }
    merged.push(item);
  }
  if (pendingSpace.length) merged.push(...pendingSpace);
  return merged;
}

export function rehypeExtractInlineImages(options?: { allowRemoteImages?: boolean }) {
  const allowRemoteImages = Boolean(options?.allowRemoteImages);
  return (tree: HastNode) => {
    const transformChildren = (children: HastNode[]): HastNode[] => {
      const next: HastNode[] = [];
      for (const child of children) {
        if (child.type !== "element") {
          next.push(child);
          continue;
        }
        if (child.tagName === "p" && child.children?.length) {
          const { cleaned, extracted } = extractInlineImagesFromNodes(child.children, allowRemoteImages);
          if (extracted.length > 0) {
            if (cleaned.length > 0) {
              next.push({ ...child, children: cleaned });
            }
            next.push(createMediaGroupHast(extracted));
            continue;
          }
        }
        if (child.tagName === "li" && child.children?.length) {
          const firstBlockIdx = child.children.findIndex(
            (c) => c.type === "element" && LIST_BLOCK_TAGS.has(c.tagName ?? ""),
          );
          const head = firstBlockIdx === -1 ? child.children : child.children.slice(0, firstBlockIdx);
          const tail = firstBlockIdx === -1 ? [] : transformChildren(child.children.slice(firstBlockIdx));
          const { cleaned, extracted } = extractInlineImagesFromNodes(head, allowRemoteImages);
          if (extracted.length > 0) {
            next.push({
              ...child,
              children: [...cleaned, createMediaGroupHast(extracted), ...tail],
            });
            continue;
          }
          next.push({ ...child, children: [...head, ...tail] });
          continue;
        }
        if (child.children?.length && child.tagName !== "pre" && child.tagName !== "code") {
          next.push({ ...child, children: transformChildren(child.children) });
          continue;
        }
        next.push(child);
      }
      return mergeAdjacentMediaGroups(next);
    };
    if (tree.children?.length) {
      tree.children = transformChildren(tree.children);
    }
  };
}

const PLAIN_LINE_FIRST_CHAR_RE = /^[\s#>\-+*=0-9<|[~`!]/;
const PLAIN_LINE_FORBIDDEN_RE = /[*_`[\]<>\\!~&|:./]/;
const SETEXT_UNDERLINE_RE = /^\s{0,3}(?:=+|-+)\s*$/;
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:/m;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/;

export type MarkdownSegment =
  | { kind: "p"; text: string }
  | { kind: "code"; language: string; raw: string }
  | { kind: "md"; text: string };

function isPlainParagraphLine(line: string): boolean {
  return Boolean(line) && !PLAIN_LINE_FIRST_CHAR_RE.test(line) && !PLAIN_LINE_FORBIDDEN_RE.test(line);
}

export function splitLargeMarkdownSegments(text: string): MarkdownSegment[] | null {
  if (text.length < 4000 || text.includes("\r") || REF_DEF_RE.test(text)) return null;
  const lines = text.split("\n");
  const blocks: { lines: string[]; plainCandidate: boolean; closedFence?: { lang: string; raw: string } }[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceStartedAtZero = false;
  let fenceInfo = "";
  let cur: string[] = [];
  const flush = (closedFence?: { lang: string; raw: string }) => {
    if (!cur.length) return;
    blocks.push({
      lines: cur,
      plainCandidate: !closedFence && cur.length === 1 && isPlainParagraphLine(cur[0]),
      closedFence,
    });
    cur = [];
  };
  for (const line of lines) {
    if (fenceChar) {
      cur.push(line);
      const cm = FENCE_CLOSE_RE.exec(line);
      if (cm && cm[1][0] === fenceChar && cm[1].length >= fenceLen) {
        const closedFence = fenceStartedAtZero
          ? { lang: fenceInfo, raw: cur.length > 2 ? cur.slice(1, -1).join("\n") + "\n" : "" }
          : undefined;
        fenceChar = null;
        fenceLen = 0;
        fenceStartedAtZero = false;
        fenceInfo = "";
        if (closedFence) flush(closedFence);
      }
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const m = FENCE_OPEN_RE.exec(line);
    if (m) {
      const marker = m[1];
      const ch = marker[0] as "`" | "~";
      const rest = line.slice(m[0].length);
      if (ch === "~" || !rest.includes("`")) {
        fenceChar = ch;
        fenceLen = marker.length;
        fenceStartedAtZero = cur.length === 0 && !/^\s/.test(line);
        fenceInfo = rest.trim().split(/\s+/)[0] ?? "";
      }
    }
    cur.push(line);
  }
  flush();
  let plainCount = 0;
  const segments: MarkdownSegment[] = [];
  let mdBuf: string[] = [];
  const flushMd = () => {
    if (!mdBuf.length) return;
    segments.push({ kind: "md", text: mdBuf.join("\n\n") });
    mdBuf = [];
  };
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const nextIsSetext = i + 1 < blocks.length && blocks[i + 1].lines.length === 1 && SETEXT_UNDERLINE_RE.test(blocks[i + 1].lines[0]);
    if (b.plainCandidate && !nextIsSetext) {
      flushMd();
      segments.push({ kind: "p", text: b.lines[0] });
      plainCount++;
    } else if (b.closedFence) {
      flushMd();
      segments.push({ kind: "code", language: canonicalLanguage(b.closedFence.lang), raw: b.closedFence.raw });
    } else {
      mdBuf.push(b.lines.join("\n"));
    }
  }
  flushMd();
  return plainCount >= 20 ? segments : null;
}
