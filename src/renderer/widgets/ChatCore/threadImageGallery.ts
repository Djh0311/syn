import {
  attachmentDisplayName, extractLegacyAttachmentRefs, inferAttachmentMimeType, isImageAttachment,
  type MessageSourceOrigin, type TranscriptItem,
} from "../../../shared/protocol";
import { parseFileReference } from "../../../shared/fileLinkProtocol";
import { isRemoteHttpImageUrl, safeImageSource } from "../ImageLightbox";
import { extractPlainTextFileSegments, isFileCandidate, isImageCandidatePath, isTraversalImageRef } from "../fileLinks";
import { displayImageLabel } from "./markdown/markdownContext";
import { extractMarkdownImagesDetailed } from "./userMessageImages";

export interface ThreadGalleryImage {
  id: string;
  itemId: string;
  role: "user" | "assistant";
  createdAt: string;
  name: string;
  src: string;
  kind: "data" | "file" | "remote";
  externalUrl?: string;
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
    const add = (
      raw: string,
      name?: string,
      mimeType?: string,
      origin = item.sourceOrigin,
      externalUrl?: string,
    ) => {
      const src = raw.trim();
      const isData = /^data:/i.test(src);
      const isRemote = isRemoteHttpImageUrl(src);
      if (isData) {
        if (!safeImageSource(src) || !/^data:image\/[^;]+;base64,[a-z0-9+/]+={0,2}$/i.test(src)) return;
      } else if (isRemote) {
        // Valid http(s) remote image URL
      } else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(src) && !/^(?:file:\/\/\/|[a-z]:[\\/])/i.test(src)) {
        return;
      } else if (isTraversalImageRef(src) || !isFileCandidate(src, { allowParensAndComma: true })) return;
      const file = isData || isRemote ? src : (parseFileReference(src)?.file ?? src).replace(/\\/g, "/").replace(/^\.\//, "");
      if (!isData && !isRemote && (!isImageAttachment({ relPath: file, name, mimeType }) || file.split("/").includes(".."))) return;
      // Assign message-local stable slot BEFORE global deduplication so prepending older history never shifts IDs.
      const slot = ordinal++;
      const key =
        isData || isRemote
          ? src
          : JSON.stringify([origin?.machineId ?? context.nodeId, origin?.projectId ?? context.projectId, origin?.threadId ?? context.threadId, file]);
      if (seen.has(key)) return;
      seen.add(key);
      const safeExternalUrl = externalUrl && isRemoteHttpImageUrl(externalUrl) ? externalUrl.trim() : undefined;
      images.push({
        ...context,
        id: `${item.itemId}:image:${slot}`,
        itemId: item.itemId,
        role: item.type,
        createdAt: item.createdAt,
        name: name?.trim() || (isData ? "图片" : isRemote ? displayImageLabel(name, src) : attachmentDisplayName({ relPath: file })),
        src: isData || isRemote ? src : file,
        kind: isData ? "data" : isRemote ? "remote" : "file",
        ...(safeExternalUrl ? { externalUrl: safeExternalUrl } : {}),
        mimeType:
          mimeType ??
          (isData
            ? /^data:([^;]+)/i.exec(src)?.[1]
            : isRemote
              ? inferAttachmentMimeType(src.split(/[?#]/)[0])
              : inferAttachmentMimeType(file)),
        sourceOrigin: origin,
        messagePreview,
      });
    };
    if (item.type === "user") {
      for (const att of item.attachments ?? []) {
        if (isImageAttachment(att) || (/^data:/i.test(att.relPath) && safeImageSource(att.relPath))) {
          add(att.relPath, att.name, att.mimeType, att.sourceOrigin ?? item.sourceOrigin);
        }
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
      const { images: mdImages, textForPlainFileScan } = extractMarkdownImagesDetailed(rawText);
      for (const img of mdImages) {
        if (img.kind === "remote") {
          add(img.url, img.alt, undefined, item.sourceOrigin, img.externalUrl);
        } else if (img.kind === "data") {
          add(img.src, img.alt, undefined, item.sourceOrigin, img.externalUrl);
        } else if (img.kind === "local") {
          add(img.candidate, img.alt, undefined, item.sourceOrigin, img.externalUrl);
        }
      }
      for (const segment of extractPlainTextFileSegments(textForPlainFileScan).segments) {
        if (segment.kind === "file" && isImageCandidatePath(segment.candidate)) add(segment.candidate);
      }
    }
  }
  return images;
}
