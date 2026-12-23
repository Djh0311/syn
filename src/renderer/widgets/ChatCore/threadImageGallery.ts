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
    for (const text of texts) {
      // Explicit Markdown images include inline data and angle-bracket paths with spaces.
      const withoutImages = text.replace(/!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s]+?))(?:\s+["'][^"']*["'])?\s*\)/g, (_match, alt: string, angled: string, plain: string) => {
        if (item.type === "assistant") add(angled ?? plain, alt);
        return " ";
      });
      for (const segment of extractPlainTextFileSegments(withoutImages).segments) {
        if (segment.kind === "file" && isImageCandidatePath(segment.candidate)) add(segment.candidate);
      }
    }
  }
  return images;
}
