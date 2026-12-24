import {
  attachmentDisplayName, extractLegacyAttachmentRefs, inferAttachmentMimeType, isImageAttachment,
  type MessageSourceOrigin, type TranscriptItem,
} from "../../../shared/protocol";
import { parseFileReference } from "../../../shared/fileLinkProtocol";
import { safeImageSource } from "../ImageLightbox";
import { extractPlainTextFileSegments, isFileCandidate, isImageCandidatePath, isTraversalImageRef } from "../fileLinks";

export interface ThreadGalleryImage {
  id: string;
  itemId: string;
  role: "user" | "assistant";
  createdAt: string;
  name: string;
  src: string;
  kind: "data" | "file";
  mimeType?: string;
  nodeId: string;
  projectId: string;
  threadId: string;
  sourceOrigin?: MessageSourceOrigin;
  messagePreview: string;
}

export interface ThreadGalleryContext { nodeId: string; projectId: string; threadId: string }

/** Strip fenced Markdown code blocks (``` or ~~~) while preserving line structure for plain-text parsing. */
function stripMarkdownCodeFences(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

/** Extract Markdown image references supporting angle-bracket paths and balanced parentheses in paths. */
function extractMarkdownImages(text: string, onImage: (target: string, alt: string) => void): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("![", i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    const altEnd = text.indexOf("](", start + 2);
    if (altEnd < 0) {
      out += text.slice(i);
      break;
    }
    const alt = text.slice(start + 2, altEnd);
    let pos = altEnd + 2;
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    let target = "";
    let closed = false;
    if (text[pos] === "<") {
      const gt = text.indexOf(">", pos + 1);
      if (gt >= 0) {
        target = text.slice(pos + 1, gt);
        let after = gt + 1;
        while (after < text.length && /\s/.test(text[after])) after++;
        if (text[after] === '"' || text[after] === "'") {
          const q = text[after];
          const qEnd = text.indexOf(q, after + 1);
          if (qEnd >= 0) after = qEnd + 1;
        }
        while (after < text.length && /\s/.test(text[after])) after++;
        if (text[after] === ")") {
          out += text.slice(i, start) + " ";
          onImage(target, alt);
          i = after + 1;
          closed = true;
        }
      }
    } else {
      let depth = 0;
      let cursor = pos;
      while (cursor < text.length) {
        const ch = text[cursor];
        if (ch === "(") {
          depth++;
          cursor++;
        } else if (ch === ")") {
          if (depth === 0) {
            target = text.slice(pos, cursor).trim();
            closed = true;
            out += text.slice(i, start) + " ";
            onImage(target, alt);
            i = cursor + 1;
            break;
          }
          depth--;
          cursor++;
        } else if (/\s/.test(ch)) {
          const maybeTarget = text.slice(pos, cursor);
          let after = cursor;
          while (after < text.length && /\s/.test(text[after])) after++;
          if (text[after] === '"' || text[after] === "'") {
            const q = text[after];
            const qEnd = text.indexOf(q, after + 1);
            if (qEnd >= 0) {
              after = qEnd + 1;
              while (after < text.length && /\s/.test(text[after])) after++;
            }
          }
          if (text[after] === ")") {
            target = maybeTarget;
            closed = true;
            out += text.slice(i, start) + " ";
            onImage(target, alt);
            i = after + 1;
            break;
          }
          break;
        } else {
          cursor++;
        }
      }
    }
    if (!closed) {
      out += text.slice(i, start + 2);
      i = start + 2;
    }
  }
  return out;
}

/** Pure projection. File paths remain references until the existing backend resolver authorizes them. */
export function extractThreadImages(items: readonly TranscriptItem[], context: ThreadGalleryContext): ThreadGalleryImage[] {
  const images: ThreadGalleryImage[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if ((item.type !== "user" && item.type !== "assistant") || item.threadId !== context.threadId) continue;
    const messagePreview = item.text.replace(/data:image\/[^\s)]+/gi, "[图片]").replace(/\s+/g, " ").trim().slice(0, 120);
    let ordinal = 0;
    const add = (raw: string, name?: string, mimeType?: string, origin = item.sourceOrigin) => {
      const src = raw.trim();
      const isData = /^data:/i.test(src);
      if (isData) {
        if (!safeImageSource(src) || !/^data:image\/[^;]+;base64,[a-z0-9+/]+={0,2}$/i.test(src)) return;
      } else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(src) && !/^(?:file:\/\/\/|[a-z]:[\\/])/i.test(src)) {
        return;
      } else if (isTraversalImageRef(src) || !isFileCandidate(src, { allowParensAndComma: true })) return;
      const file = isData ? src : (parseFileReference(src)?.file ?? src).replace(/\\/g, "/").replace(/^\.\//, "");
      if (!isData && (!isImageAttachment({ relPath: file, name, mimeType }) || file.split("/").includes(".."))) return;
      const key = isData ? src : JSON.stringify([origin?.machineId ?? context.nodeId, origin?.projectId ?? context.projectId, origin?.threadId ?? context.threadId, file]);
      if (seen.has(key)) return;
      seen.add(key);
      images.push({
        ...context, id: `${item.itemId}:image:${ordinal++}`, itemId: item.itemId, role: item.type,
        createdAt: item.createdAt, name: name?.trim() || (isData ? "图片" : attachmentDisplayName({ relPath: file })),
        src: isData ? src : file, kind: isData ? "data" : "file",
        mimeType: mimeType ?? (isData ? /^data:([^;]+)/i.exec(src)?.[1] : inferAttachmentMimeType(file)),
        sourceOrigin: origin, messagePreview,
      });
    };
    if (item.type === "user") {
      for (const att of item.attachments ?? []) {
        if (isImageAttachment(att)) add(att.relPath, att.name, att.mimeType, att.sourceOrigin ?? item.sourceOrigin);
      }
      for (const att of extractLegacyAttachmentRefs(item.text)) {
        if (isImageAttachment(att)) add(att.relPath, att.name, att.mimeType);
      }
    } else {
      for (const block of item.contentBlocks ?? []) {
        if (block.type === "image") add(block.attachment.relPath, undefined, block.attachment.mimeType);
      }
    }
    const texts = item.type === "assistant"
      ? [item.text, ...(item.contentBlocks ?? []).flatMap(block => block.type === "text" ? [block.text] : [])]
      : [item.text];
    for (const rawText of texts) {
      const text = stripMarkdownCodeFences(rawText);
      const withoutImages = extractMarkdownImages(text, (target, alt) => {
        if (item.type === "assistant") add(target, alt);
      });
      for (const segment of extractPlainTextFileSegments(withoutImages).segments) {
        if (segment.kind === "file" && isImageCandidatePath(segment.candidate)) add(segment.candidate);
      }
    }
  }
  return images;
}
