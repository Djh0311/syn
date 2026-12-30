import { z } from "zod";

const id = z.string().min(1);
const count = z.int().nonnegative();

export const LEGACY_ATTACHMENT_COMPAT_PRODUCER = "syn-legacy-attachment-compat";

export const AssistantImageRef = z.strictObject({
  relPath: id.max(1024),
  mimeType: id.max(128),
  sizeBytes: count,
});
export type AssistantImageRef = z.infer<typeof AssistantImageRef>;

export const AssistantContentBlock = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("image"), attachment: AssistantImageRef }),
]);
export type AssistantContentBlock = z.infer<typeof AssistantContentBlock>;

/** Append streaming text to ordered blocks: adjacent text blocks merge, text across an image block never merges. */
export function appendTextBlock(
  blocks: readonly AssistantContentBlock[],
  delta: string,
): AssistantContentBlock[] {
  if (!delta) return [...blocks];
  const last = blocks.at(-1);
  if (last?.type === "text") {
    return [...blocks.slice(0, -1), { type: "text", text: last.text + delta }];
  }
  return [...blocks, { type: "text", text: delta }];
}

export function appendImageBlock(
  blocks: readonly AssistantContentBlock[],
  attachment: AssistantImageRef,
): AssistantContentBlock[] {
  return [...blocks, { type: "image", attachment }];
}

export function projectBlocksText(blocks: readonly AssistantContentBlock[]): string {
  return blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
}

export function assistantHasContent(item: {
  text: string;
  contentBlocks?: readonly AssistantContentBlock[];
}): boolean {
  return item.text.length > 0 || Boolean(item.contentBlocks?.length);
}

export interface AttachmentLike {
  relPath: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

const IMAGE_MIME_RE = /^image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i;

/**
 * Determine whether an attachment should be displayed as an image thumbnail.
 * Never fabricates an image block from extension alone when an explicit non-image mimeType is present.
 */
export function isImageAttachment(att: AttachmentLike): boolean {
  if (att.mimeType && att.mimeType !== "application/octet-stream") {
    return IMAGE_MIME_RE.test(att.mimeType);
  }
  return IMAGE_EXT_RE.test(att.relPath) || (att.name ? IMAGE_EXT_RE.test(att.name) : false);
}

export function inferAttachmentMimeType(relPath: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(relPath)?.[1]?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    case "ico":
      return "image/x-icon";
    case "pdf":
      return "application/pdf";
    case "txt":
    case "md":
      return "text/plain";
    case "csv":
      return "text/csv";
    default:
      return undefined;
  }
}

export function attachmentDisplayName(att: AttachmentLike): string {
  if (att.name?.trim()) return att.name.trim();
  const base = att.relPath.replace(/\\/g, "/").split("/").pop() ?? att.relPath;
  const stripped = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(.+)$/i.exec(base)?.[1];
  return stripped || base || "附件";
}

export function extractLegacyAttachmentRefs(text: string): AttachmentLike[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: AttachmentLike[] = [];
  const re = /@(\.syn\/attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[^\s<>()"'`]+)(?=\s|$)/gi;
  for (const m of text.matchAll(re)) {
    const relPath = m[1];
    if (!relPath || seen.has(relPath)) continue;
    seen.add(relPath);
    out.push({
      relPath,
      name: attachmentDisplayName({ relPath }),
      mimeType: inferAttachmentMimeType(relPath),
    });
  }
  return out;
}

export interface FoldUserAttachmentOptions {
  userTextAuthoritative?: boolean;
  createdBy?: string;
}

/**
 * Project user-authored text without guessing or deleting user-typed `@.syn/attachments/...` paths:
 * 1. Authoritative new user messages (`userTextAuthoritative === true`) return `text` verbatim.
 * 2. Explicit legacy compat producer (`createdBy === "syn-legacy-attachment-compat"`) folds ONLY the exact
 *    machine-generated leading `@<relPath>` prefix block, preserving any trailing user-authored text verbatim.
 * 3. Historical records with unknown origin preserve `text` verbatim (never guessing whether a path was typed by a human).
 */
export function foldUserAttachmentMarkers(
  text: string,
  attachments?: readonly AttachmentLike[],
  options?: FoldUserAttachmentOptions,
): string {
  if (!text) return text;
  if (options?.userTextAuthoritative) return text;
  if (options?.createdBy !== LEGACY_ATTACHMENT_COMPAT_PRODUCER) {
    return text;
  }

  if (attachments?.length) {
    const validRels = attachments
      .map((a) => a.relPath)
      .filter((rel) => rel && rel.replace(/\\/g, "/").startsWith(".syn/attachments/"));
    if (!validRels.length) return text;
    const prefix = validRels.map((rel) => "@" + rel).join("\n");
    if (text === prefix) return "";
    if (text.startsWith(prefix + "\n")) return text.slice(prefix.length + 1);
    return text;
  }

  // Legacy node without echoed `attachments` index (`createdBy === "syn-legacy-attachment-compat"`):
  // strip only the leading `@.syn/attachments/<uuid>-...` line block emitted by the compat shim.
  const lines = text.split("\n");
  let idx = 0;
  while (
    idx < lines.length &&
    /^@\.syn\/attachments\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[^\s<>()"'`]+$/i.test(lines[idx])
  ) {
    idx++;
  }
  return idx > 0 ? lines.slice(idx).join("\n") : text;
}
