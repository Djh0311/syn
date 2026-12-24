export type SupportedImageMimeFormat = "png" | "jpeg" | "jpg" | "webp" | "gif";
export type NormalizedImageExt = "png" | "jpg" | "webp" | "gif";

export interface ImageFormatSpec {
  ext: NormalizedImageExt;
  mime: string;
  filter: { name: string; extensions: string[] };
}

export interface DecodedImagePayload {
  format: SupportedImageMimeFormat;
  ext: NormalizedImageExt;
  mime: string;
  bytes: Buffer;
  filter: { name: string; extensions: string[] };
}

export interface SaveImageResult {
  saved: boolean;
  filePath?: string;
}

const MAX_IMAGE_DATA_URL_LENGTH = 28 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_IMAGE_STEM = "syn-image";
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const IMAGE_FORMAT_SPECS: Record<SupportedImageMimeFormat, ImageFormatSpec> = {
  png: { ext: "png", mime: "image/png", filter: { name: "PNG", extensions: ["png"] } },
  jpeg: { ext: "jpg", mime: "image/jpeg", filter: { name: "JPEG", extensions: ["jpg", "jpeg"] } },
  jpg: { ext: "jpg", mime: "image/jpg", filter: { name: "JPEG", extensions: ["jpg", "jpeg"] } },
  webp: { ext: "webp", mime: "image/webp", filter: { name: "WebP", extensions: ["webp"] } },
  gif: { ext: "gif", mime: "image/gif", filter: { name: "GIF", extensions: ["gif"] } },
};

const DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i;
const KNOWN_IMAGE_EXT_RE = /\.(png|jpeg|jpg|webp|gif)$/i;

/**
 * Decodes and validates a base64 image data URL (`png | jpeg | jpg | webp | gif`)
 * while preserving the original format metadata and raw encoded bytes.
 */
export function decodeImagePayload(raw: unknown): DecodedImagePayload {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_IMAGE_DATA_URL_LENGTH) {
    throw Error("图片过大或格式无效");
  }
  if (/^data:image\/svg\+xml\b/i.test(raw)) {
    throw Error("SVG 矢量图暂不支持按位图保存，请通过文件抽屉下载原文件");
  }
  const match = DATA_URL_RE.exec(raw);
  if (!match) throw Error("不支持的图片格式");
  const format = match[1].toLowerCase() as SupportedImageMimeFormat;
  const base64 = match[2];
  if (base64.length % 4 === 1) throw Error("不支持的图片格式");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
    throw Error("图片过大或格式无效");
  }
  const spec = IMAGE_FORMAT_SPECS[format];
  return {
    format,
    ext: spec.ext,
    mime: spec.mime,
    bytes,
    filter: { name: spec.filter.name, extensions: [...spec.filter.extensions] },
  };
}

/**
 * Decodes a base64 image data URL (`png | jpeg | jpg | webp | gif`) into raw bytes.
 */
export function decodeImageData(raw: unknown): Buffer {
  return decodeImagePayload(raw).bytes;
}

function cleanFileStem(rawStem: string): string {
  const cleaned = rawStem
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_")
    .replace(/^\.+|[.\s]+$/g, "")
    .trim()
    .slice(0, 120)
    .replace(/^\.+|[.\s]+$/g, "")
    .trim();
  if (!cleaned || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return DEFAULT_IMAGE_STEM;
  }
  return cleaned;
}

/**
 * Sanitizes an optional renderer-suggested image filename and aligns its suffix
 * with the decoded image format.
 */
export function sanitizeImageFileName(
  suggestedName: unknown,
  ext: NormalizedImageExt,
  allowedExtensions: readonly string[] = [ext],
): string {
  if (typeof suggestedName !== "string" || !suggestedName.trim()) {
    return `${DEFAULT_IMAGE_STEM}.${ext}`;
  }
  const segments = suggestedName.trim().split(/[/\\]+/).filter(Boolean);
  const rawBase = segments.at(-1) ?? "";
  if (!rawBase || rawBase === "." || rawBase === "..") {
    return `${DEFAULT_IMAGE_STEM}.${ext}`;
  }
  const extMatch = KNOWN_IMAGE_EXT_RE.exec(rawBase);
  if (extMatch) {
    const candidateExt = extMatch[1].toLowerCase();
    const stem = cleanFileStem(rawBase.slice(0, -extMatch[0].length));
    const finalExt = allowedExtensions.includes(candidateExt) ? candidateExt : ext;
    return `${stem}.${finalExt}`;
  }
  const stem = cleanFileStem(rawBase);
  return `${stem}.${ext}`;
}
