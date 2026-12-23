import fs from "node:fs";
import os from "node:os";
import type { ServerResponse } from "node:http";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { FileDiffResponse } from "../shared/fileDiff";
import {
  FILE_ERROR_CODES,
  parseFileReference, MAX_RAW_PREVIEW_BYTES, MAX_FILE_RESOLVE_MATCHES, MAX_FILE_RESOLVE_SCAN_DEPTH,
  MAX_FILE_RESOLVE_SCAN_ENTRIES, MAX_FILE_RESOLVE_SCAN_MS, MEDIA_TOKEN_MAX_TTL_MS,
  ResolveFilesRequest, isMediaStreamPath, isSystemOpenSafePath, type ResolvedCandidateResult,
  type ResolvedFileMatch, type ExtendedFilePreviewResponse, type FileAccessScope,
} from "../shared/fileLinkProtocol";
import path from "node:path";
import { isManagedAttachmentPath } from "./attachmentPaths";
import { defaultDataDir } from "./config";
import { httpError } from "./db";
import { isSensitivePath } from "./nodeFileLocator";
import { readDeletedFileDiff, readGitFileDiff } from "./projectFileSearch";
import { attachmentDisplayName, type AssistantImageRef, type AttachmentLike, type FilePreviewResponse } from "../shared/protocol";
export { isManagedAttachmentPath };
export function inside(root: string, target: string) {
  const r = path.relative(root, target);
  return r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r);
}
export { listProjectFiles } from "./projectFileSearch";
const formats: Record<string, [FilePreviewResponse["kind"], string]> = {
  md: ["markdown", "text/markdown"],
  mdx: ["markdown", "text/markdown"],
  png: ["image", "image/png"],
  gif: ["image", "image/gif"],
  jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"],
  webp: ["image", "image/webp"],
  svg: ["image", "image/svg+xml"],
  pdf: ["pdf", "application/pdf"],
  m4v: ["video", "video/mp4"],
  mp4: ["video", "video/mp4"],
  mp3: ["binary", "audio/mpeg"],
  wav: ["binary", "audio/wav"],
  ogg: ["binary", "audio/ogg"],
  m4a: ["binary", "audio/mp4"],
  flac: ["binary", "audio/flac"],
  aac: ["binary", "audio/aac"],
  webm: ["video", "video/webm"],
  mov: ["video", "video/quicktime"],
};
export function fileVersion(st: fs.Stats) {
  return createHash("sha256").update([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":")).digest("hex");
}
function fileHttpError(status: number, message: string, code: (typeof FILE_ERROR_CODES)[keyof typeof FILE_ERROR_CODES]) {
  return Object.assign(httpError(status, message), { code });
}
export function openProjectFile(cwd: string, rel: string) {
  let root: string;
  try {
    root = fs.realpathSync(cwd);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw fileHttpError(404, "Project directory missing", FILE_ERROR_CODES.NOT_FOUND);
    throw err;
  }
  const dataCtx = { dir: defaultDataDir() };
  if (
    !rel ||
    rel.includes("\0") ||
    path.isAbsolute(rel) ||
    path.win32.isAbsolute(rel) ||
    rel.split(/[\\/]/).includes("..")
  )
    throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  const file = path.join(root, rel);
  if (isSensitivePath(dataCtx, file, root, { projectScoped: true })) throw fileHttpError(403, "不能访问密钥、凭据或内核数据目录", FILE_ERROR_CODES.SENSITIVE_PATH);
  let target: string;
  try {
    if (!inside(root, fs.realpathSync(path.dirname(file)))) throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
    target = fs.realpathSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
      }
      let anc = path.dirname(file);
      while (anc !== root && inside(root, anc)) {
        const ls = fs.lstatSync(anc, { throwIfNoEntry: false });
        if (ls?.isSymbolicLink()) throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
        if (ls) {
          if (!inside(root, fs.realpathSync(anc))) throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
          break;
        }
        anc = path.dirname(anc);
      }
      throw fileHttpError(404, "File not found", FILE_ERROR_CODES.NOT_FOUND);
    }
    throw err;
  }
  if (!inside(root, target)) throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  if (isSensitivePath(dataCtx, target, root, { projectScoped: true })) throw fileHttpError(403, "不能访问密钥或凭据文件", FILE_ERROR_CODES.SENSITIVE_PATH);
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const st = fs.fstatSync(fd);
    const checked = fs.realpathSync(file);
    if (isSensitivePath(dataCtx, checked, root, { projectScoped: true })) throw fileHttpError(403, "不能访问密钥或凭据文件", FILE_ERROR_CODES.SENSITIVE_PATH);
    if (!inside(root, checked)) throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
    const same = fs.statSync(checked);
    if (same.ino !== st.ino || same.dev !== st.dev) throw httpError(403, "File changed");
    if (!st.isFile()) throw httpError(400, "Expected regular file");
    return { fd, st, absPath: checked };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
export const MAX_PROMPT_IMAGE_COUNT = 4;
export const MAX_SINGLE_PROMPT_IMAGE_BYTES = Math.floor(3.5 * 1024 * 1024);
export const MAX_TOTAL_PROMPT_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_ASSISTANT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ASSISTANT_TURN_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_ASSISTANT_TURN_IMAGES = 20;
export const MAX_RAW_IMAGE_DATA_CHARS = Math.ceil((MAX_ASSISTANT_IMAGE_BYTES * 4) / 3) + 65536;
export const MAX_IMAGE_DIMENSION = 16384;
export const MAX_IMAGE_PIXELS = 67_108_864;

export interface DetectedImageInfo {
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  ext: "png" | "jpg" | "webp" | "gif";
  width?: number;
  height?: number;
}

function detectImageMagic(header: Buffer): Pick<DetectedImageInfo, "mimeType" | "ext"> | undefined {
  if (header.length < 6) return undefined;
  if (header.length >= 8 && header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    return { mimeType: "image/png", ext: "png" };
  }
  if (header.subarray(0, 3).toString("hex") === "ffd8ff") {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (
    header.length >= 12 &&
    header.toString("latin1", 0, 4) === "RIFF" &&
    header.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  if (/^GIF8[79]a/.test(header.toString("latin1", 0, 6))) {
    return { mimeType: "image/gif", ext: "gif" };
  }
  return undefined;
}

export function inspectRasterImageBytes(bytes: Buffer): { ok: true; info: DetectedImageInfo } | { ok: false; reason: string } {
  const magic = detectImageMagic(bytes);
  if (!magic) return { ok: false, reason: "无法识别的图片文件头" };
  let width = 0;
  let height = 0;

  if (magic.mimeType === "image/png") {
    if (bytes.length < 33 || bytes.toString("latin1", 12, 16) !== "IHDR") {
      return { ok: false, reason: "PNG 文件头结构不完整" };
    }
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
    const tailWindow = bytes.subarray(Math.max(0, bytes.length - 64));
    if (!tailWindow.includes(Buffer.from("IEND"))) {
      return { ok: false, reason: "PNG 缺少结束块 IEND" };
    }
  } else if (magic.mimeType === "image/gif") {
    if (bytes.length < 10) return { ok: false, reason: "GIF 文件头过短" };
    width = bytes.readUInt16LE(6);
    height = bytes.readUInt16LE(8);
  } else if (magic.mimeType === "image/webp") {
    if (bytes.length < 25) return { ok: false, reason: "WebP 文件头过短" };
    const chunkTag = bytes.toString("latin1", 12, 16);
    if (chunkTag === "VP8X" && bytes.length >= 30) {
      width = 1 + bytes.readUIntLE(24, 3);
      height = 1 + bytes.readUIntLE(27, 3);
    } else if (chunkTag === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (chunkTag === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff;
      height = bytes.readUInt16LE(28) & 0x3fff;
    } else {
      return { ok: false, reason: "WebP 缺少可验证的尺寸头" };
    }
  } else if (magic.mimeType === "image/jpeg") {
    // Scan JPEG markers for SOF frame dimensions; unknown dimensions are rejected rather than assumed safe.
    width = 0;
    height = 0;
    let pos = 2;
    while (pos + 8 < bytes.length) {
      if (bytes[pos] !== 0xff) {
        pos++;
        continue;
      }
      while (pos < bytes.length && bytes[pos] === 0xff) pos++;
      if (pos >= bytes.length) break;
      const marker = bytes[pos++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen >= 7) {
          height = bytes.readUInt16BE(pos + 3);
          width = bytes.readUInt16BE(pos + 5);
        }
        break;
      }
      pos += segLen;
    }
  }

  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    return { ok: false, reason: `图片像素尺寸异常（${width}x${height}）` };
  }
  return { ok: true, info: { ...magic, width, height } };
}

export interface AttachmentFsOps {
  realpathSync: typeof fs.realpathSync;
  lstatSync: typeof fs.lstatSync;
  statSync: typeof fs.statSync;
  fstatSync: typeof fs.fstatSync;
  mkdirSync: typeof fs.mkdirSync;
  openSync: typeof fs.openSync;
  writeSync: typeof fs.writeSync;
  closeSync: typeof fs.closeSync;
  renameSync: typeof fs.renameSync;
  unlinkSync: typeof fs.unlinkSync;
}

function anchoredChildPath(dirFd: number | undefined, fallbackDir: string, name: string) {
  // Node does not expose openat(2)/renameat(2). On Linux, /proc/self/fd gives
  // the same directory-fd anchoring for the final-component operations; on
  // other platforms the validating descriptor remains open and identity checks
  // fail closed instead of silently trusting a moved directory.
  if (dirFd !== undefined && process.platform === "linux") return `/proc/self/fd/${dirFd}/${name}`;
  return path.join(fallbackDir, name);
}

function ensureTrustedAttachmentsDir(cwd: string, ops: AttachmentFsOps) {
  const rootLstat = ops.lstatSync(cwd, { throwIfNoEntry: false });
  if (!rootLstat) throw httpError(404, "Project directory missing");
  const root = ops.realpathSync(cwd);
  const rootStat = ops.statSync(root);
  if (!rootStat.isDirectory()) throw httpError(400, "Expected project directory");

  const openDirFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_DIRECTORY ?? 0);
  let current = root;
  let currentFd: number | undefined;
  let lastDirStat = rootStat;
  const closeCurrent = () => {
    if (currentFd !== undefined) {
      try { ops.closeSync(currentFd); } catch { /* best effort */ }
      currentFd = undefined;
    }
  };

  try {
    currentFd = ops.openSync(root, openDirFlags);
    for (const part of [".syn", "attachments"]) {
      const nextPath = path.join(current, part);
      const anchoredNext = anchoredChildPath(currentFd, current, part);
      const existing = ops.lstatSync(anchoredNext, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isDirectory()) {
          throw httpError(403, "Attachment directory must not be a symlink or alias");
        }
      } else {
        ops.mkdirSync(anchoredNext, { mode: 0o700 });
      }
      const dirFd = ops.openSync(anchoredNext, openDirFlags);
      let fdStat: fs.Stats;
      try {
        fdStat = ops.fstatSync(dirFd);
      } catch (err) {
        try { ops.closeSync(dirFd); } catch { /* ignore */ }
        throw err;
      }
      const afterLstat = ops.lstatSync(anchoredNext);
      if (
        afterLstat.isSymbolicLink() ||
        !fdStat.isDirectory() ||
        afterLstat.ino !== fdStat.ino ||
        afterLstat.dev !== fdStat.dev
      ) {
        try { ops.closeSync(dirFd); } catch { /* ignore */ }
        throw httpError(403, "Attachment directory identity changed");
      }
      const resolvedNext = ops.realpathSync(nextPath);
      if (resolvedNext !== nextPath || !inside(root, resolvedNext)) {
        try { ops.closeSync(dirFd); } catch { /* ignore */ }
        throw httpError(403, "Attachment directory alias outside canonical root");
      }
      closeCurrent();
      currentFd = dirFd;
      current = nextPath;
      lastDirStat = fdStat;
    }
  } catch (err) {
    closeCurrent();
    throw err;
  }

  return { root, dest: current, dirIno: lastDirStat.ino, dirDev: lastDirStat.dev, dirFd: currentFd! };
}

function assertSameDirectoryIdentity(
  root: string,
  dest: string,
  expectedIno: number | bigint,
  expectedDev: number | bigint,
  ops: AttachmentFsOps,
) {
  const st = ops.lstatSync(dest, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory() || st.ino !== expectedIno || st.dev !== expectedDev) {
    throw httpError(403, "Attachment parent directory identity drifted");
  }
  const real = ops.realpathSync(dest);
  if (real !== dest || !inside(root, real)) {
    throw httpError(403, "Attachment parent directory escaped canonical root");
  }
}

function safeUnlinkVerified(filePath: string, expectedIno: number | bigint | undefined, expectedDev: number | bigint | undefined, ops: AttachmentFsOps) {
  try {
    const st = ops.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    if (expectedIno !== undefined && (st.ino !== expectedIno || st.dev !== expectedDev)) return;
    ops.unlinkSync(filePath);
  } catch {
    /* Best-effort cleanup of temp/unpublished file. */
  }
}

/**
 * Atomically create and publish an attachment inside `<cwd>/.syn/attachments/<savedName>`
 * without following symlinks, anchoring parent directory `(dev, ino)` before/during/after write & rename,
 * and unlinking any temp or unpublished file on failure.
 */
export function writeVerifiedAttachmentFile(
  cwd: string,
  savedName: string,
  bytes: Buffer,
  ops: AttachmentFsOps = fs,
): { relPath: string; absPath: string; sizeBytes: number } {
  if (!savedName || savedName.includes("/") || savedName.includes("\\") || savedName.includes("..") || savedName.includes("\0")) {
    throw httpError(403, "Invalid attachment filename");
  }
  const { root, dest, dirIno, dirDev, dirFd } = ensureTrustedAttachmentsDir(cwd, ops);
  const closeDir = () => {
    try { ops.closeSync(dirFd); } catch { /* best effort */ }
  };
  const tmpName = `.tmp-${randomUUID()}`;
  const tmpPath = anchoredChildPath(dirFd, dest, tmpName);
  const finalPath = anchoredChildPath(dirFd, dest, savedName);
  const canonicalFinalPath = path.join(dest, savedName);
  const createFlags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);

  let tmpIno: number | bigint | undefined;
  let tmpDev: number | bigint | undefined;
  let renamed = false;

  try {
    assertSameDirectoryIdentity(root, dest, dirIno, dirDev, ops);
    const tmpFd = ops.openSync(tmpPath, createFlags, 0o600);
    try {
      const initialSt = ops.fstatSync(tmpFd);
      tmpIno = initialSt.ino;
      tmpDev = initialSt.dev;
      if (!initialSt.isFile() || initialSt.nlink !== 1) {
        throw httpError(403, "Unexpected temporary attachment link count");
      }
      let offset = 0;
      while (offset < bytes.length) {
        const written = ops.writeSync(tmpFd, bytes, offset, bytes.length - offset, offset);
        if (written <= 0) throw httpError(500, "Short write on attachment");
        offset += written;
      }
    } catch (err) {
      try { ops.closeSync(tmpFd); } catch { /* ignore */ }
      safeUnlinkVerified(tmpPath, tmpIno, tmpDev, ops);
      throw err;
    }
    ops.closeSync(tmpFd);

    assertSameDirectoryIdentity(root, dest, dirIno, dirDev, ops);
    const preRenameTmp = ops.lstatSync(tmpPath, { throwIfNoEntry: false });
    if (!preRenameTmp || preRenameTmp.isSymbolicLink() || preRenameTmp.ino !== tmpIno || preRenameTmp.dev !== tmpDev || preRenameTmp.nlink !== 1) {
      throw httpError(403, "Temporary attachment mutated before publish");
    }
    const existingFinal = ops.lstatSync(finalPath, { throwIfNoEntry: false });
    if (existingFinal) {
      throw httpError(409, "Target attachment already exists");
    }
    // Keep the validated directory descriptor open across both names of the
    // publish operation. On Linux these are fd-anchored /proc paths. On other
    // platforms Node cannot openat/renameat, so the path fallback necessarily
    // retains a small residual TOCTOU window; the before/after parent identity,
    // canonical-root, no-follow, link-count and post-publish inode checks above
    // and below fail closed if that window is won.
    ops.renameSync(tmpPath, finalPath);
    renamed = true;

    assertSameDirectoryIdentity(root, dest, dirIno, dirDev, ops);
    const verifyFd = ops.openSync(
      finalPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const postSt = ops.fstatSync(verifyFd);
      const postLstat = ops.lstatSync(finalPath);
      if (
        postLstat.isSymbolicLink() ||
        !postSt.isFile() ||
        postSt.nlink !== 1 ||
        postSt.size !== bytes.length ||
        postSt.ino !== tmpIno ||
        postSt.dev !== tmpDev ||
        postLstat.ino !== tmpIno ||
        postLstat.dev !== tmpDev
      ) {
        throw httpError(403, "Published attachment failed post-verification");
      }
    } finally {
      ops.closeSync(verifyFd);
    }
    return {
      relPath: `.syn/attachments/${savedName}`,
      absPath: canonicalFinalPath,
      sizeBytes: bytes.length,
    };
  } catch (err) {
    if (renamed) {
      safeUnlinkVerified(finalPath, tmpIno, tmpDev, ops);
    } else {
      safeUnlinkVerified(tmpPath, tmpIno, tmpDev, ops);
    }
    throw err;
  } finally {
    closeDir();
  }
}

export interface StagedAssistantImage {
  stagedName: string;
  mimeType: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
}

export function cleanupStagedAssistantImage(cwd: string, stagedName: string, ops: AttachmentFsOps = fs): void {
  if (!stagedName || !/^\.staged-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/.test(stagedName)) return;
  try {
    const root = ops.realpathSync(cwd);
    const target = path.join(root, ".syn", "attachments", stagedName);
    safeUnlinkVerified(target, undefined, undefined, ops);
  } catch {
    /* ignore */
  }
}

export function promoteStagedAssistantImage(
  cwd: string,
  staged: StagedAssistantImage,
  ops: AttachmentFsOps = fs,
): AssistantImageRef | undefined {
  if (!/^\.staged-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/.test(staged.stagedName)) return undefined;
  const { root, dest, dirIno, dirDev, dirFd } = ensureTrustedAttachmentsDir(cwd, ops);
  const closeDir = () => { try { ops.closeSync(dirFd); } catch { /* ignore */ } };
  const stagedPath = anchoredChildPath(dirFd, dest, staged.stagedName);
  const finalName = `${randomUUID()}-acp-image.${staged.ext}`;
  const finalPath = anchoredChildPath(dirFd, dest, finalName);
  const st = ops.lstatSync(stagedPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size !== staged.sizeBytes) {
    safeUnlinkVerified(stagedPath, st?.ino, st?.dev, ops);
    closeDir();
    return undefined;
  }
  assertSameDirectoryIdentity(root, dest, dirIno, dirDev, ops);
  ops.renameSync(stagedPath, finalPath);
  try {
    assertSameDirectoryIdentity(root, dest, dirIno, dirDev, ops);
    const post = ops.lstatSync(finalPath);
    if (post.isSymbolicLink() || post.ino !== st.ino || post.dev !== st.dev || post.size !== staged.sizeBytes) {
      safeUnlinkVerified(finalPath, st.ino, st.dev, ops);
      closeDir();
      return undefined;
    }
  } catch (err) {
    safeUnlinkVerified(finalPath, st.ino, st.dev, ops);
    closeDir();
    throw err;
  }
  closeDir();
  return {
    relPath: `.syn/attachments/${finalName}`,
    mimeType: staged.mimeType,
    sizeBytes: staged.sizeBytes,
  };
}

export function readAttachmentSha256(cwd: string, relPath: string): string | undefined {
  try {
    const { fd, st } = openProjectFile(cwd, relPath);
    try {
      if (st.size <= 0 || st.size > MAX_RAW_PREVIEW_BYTES) return undefined;
      const buf = Buffer.alloc(st.size);
      let pos = 0;
      while (pos < buf.length) {
        const n = fs.readSync(fd, buf, pos, buf.length - pos, pos);
        if (n <= 0) break;
        pos += n;
      }
      if (pos !== buf.length) return undefined;
      return createHash("sha256").update(buf).digest("hex");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export type PromptAttachmentDisposition =
  | { relPath: string; name: string; status: "delivered_image"; mimeType: string; sizeBytes: number; sha256: string }
  | { relPath: string; name: string; status: "downgraded_image_ref"; reason: string; sizeBytes?: number }
  | { relPath: string; name: string; status: "file_reference"; sizeBytes?: number }
  | { relPath: string; name: string; status: "unavailable"; reason: string };

export interface PromptAttachmentsInspection {
  imageBlocks: { type: "image"; mimeType: string; data: string }[];
  dispositions: PromptAttachmentDisposition[];
  noticeMessage?: string;
}

/**
 * Inspect user attachments in exact order without eagerly base64-encoding non-vision or over-limit files.
 * Returns binary `image` blocks for eligible images and explicit per-file downgrade reasons so zero images silently degrade to path-only.
 */
export function inspectPromptAttachments(
  cwd: string,
  files: readonly AttachmentLike[],
  opts: { supportsImages: boolean; allowGif: boolean; isSlashCommand?: boolean },
): PromptAttachmentsInspection {
  const imageBlocks: { type: "image"; mimeType: string; data: string }[] = [];
  const dispositions: PromptAttachmentDisposition[] = [];
  let remainingBytes = MAX_TOTAL_PROMPT_IMAGE_BYTES;

  for (const att of files) {
    const relPath = att.relPath;
    const displayName = attachmentDisplayName(att);
    if (!relPath || !isManagedAttachmentPath(relPath)) {
      dispositions.push({ relPath: relPath || "", name: displayName, status: "unavailable", reason: "附件路径不在受管目录内" });
      continue;
    }

    let opened: ReturnType<typeof openProjectFile> | undefined;
    try {
      const rootReal = fs.realpathSync(cwd);
      const expectedAbs = path.join(rootReal, relPath);
      opened = openProjectFile(cwd, relPath);
      const { fd, st, absPath } = opened;
      if (absPath !== expectedAbs || st.nlink !== 1) {
        dispositions.push({ relPath, name: displayName, status: "unavailable", reason: "附件链接状态异常" });
        continue;
      }

      // Read only 64-byte header first so non-vision / over-limit / non-image files never allocate full base64!
      const headerLen = Math.min(st.size, 64);
      const headerBuf = Buffer.alloc(headerLen);
      if (headerLen > 0) fs.readSync(fd, headerBuf, 0, headerLen, 0);
      const magic = detectImageMagic(headerBuf);
      const declaredImg =
        typeof att.mimeType === "string" &&
        att.mimeType !== "application/octet-stream" &&
        /^image\//i.test(att.mimeType);

      if (!magic) {
        if (declaredImg) {
          dispositions.push({
            relPath,
            name: displayName,
            status: "downgraded_image_ref",
            reason: /^image\/svg/i.test(att.mimeType ?? "") ? "SVG 矢量图不作为位图块直传（格式限制）" : "图片文件头无效或与声明类型不符（格式限制）",
            sizeBytes: st.size,
          });
        } else {
          dispositions.push({ relPath, name: displayName, status: "file_reference", sizeBytes: st.size });
        }
        continue;
      }

      if (!opts.supportsImages) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: "当前智能体或模型不支持直接识图",
          sizeBytes: st.size,
        });
        continue;
      }

      if (opts.isSlashCommand) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: "斜杠命令模式不附带直传图像块",
          sizeBytes: st.size,
        });
        continue;
      }

      if (magic.mimeType === "image/gif" && !opts.allowGif) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: "当前入口不支持 GIF 格式直传（格式限制）",
          sizeBytes: st.size,
        });
        continue;
      }

      if (imageBlocks.length >= MAX_PROMPT_IMAGE_COUNT) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: `超过单次最多 ${MAX_PROMPT_IMAGE_COUNT} 张图片直传上限（数量限制）`,
          sizeBytes: st.size,
        });
        continue;
      }

      if (st.size > MAX_SINGLE_PROMPT_IMAGE_BYTES) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: "单张图片超过 3.5 MiB 直传上限（大小限制）",
          sizeBytes: st.size,
        });
        continue;
      }

      if (st.size > remainingBytes) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: "多张图片累计超过 12 MiB 直传上限（总大小限制）",
          sizeBytes: st.size,
        });
        continue;
      }

      const bytes = Buffer.alloc(st.size);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || fs.fstatSync(fd).size !== bytes.length) {
        dispositions.push({ relPath, name: displayName, status: "unavailable", reason: "读取附件内容时文件发生变化" });
        continue;
      }

      const rasterCheck = inspectRasterImageBytes(bytes);
      if (!rasterCheck.ok) {
        dispositions.push({
          relPath,
          name: displayName,
          status: "downgraded_image_ref",
          reason: rasterCheck.reason,
          sizeBytes: st.size,
        });
        continue;
      }

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      imageBlocks.push({ type: "image", mimeType: magic.mimeType, data: bytes.toString("base64") });
      remainingBytes -= bytes.length;
      dispositions.push({
        relPath,
        name: displayName,
        status: "delivered_image",
        mimeType: magic.mimeType,
        sizeBytes: bytes.length,
        sha256,
      });
    } catch {
      dispositions.push({ relPath, name: displayName, status: "unavailable", reason: "附件无法打开读取" });
    } finally {
      if (opened) {
        try {
          fs.closeSync(opened.fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  const downgraded = dispositions.filter(
    (d): d is Extract<PromptAttachmentDisposition, { status: "downgraded_image_ref" | "unavailable" }> =>
      d.status === "downgraded_image_ref" || d.status === "unavailable",
  );
  const noticeParts: string[] = [];
  if (downgraded.length > 0) {
    if (!opts.supportsImages && downgraded.every((d) => d.status === "downgraded_image_ref")) {
      const names = downgraded.map((d) => d.name).join("、");
      noticeParts.push(`当前智能体或模型不支持直接识图，已将 ${names} 改为发送图片路径（文件引用）`);
    } else {
      const details = downgraded.map((d) => `${d.name}（${d.reason}）`).join("；");
      noticeParts.push(`部分图片未直传图像字节，已改为发送文件引用：${details}`);
    }
  }
  if (opts.isSlashCommand) {
    const fileRefs = dispositions.filter((d) => d.status === "file_reference").map((d) => d.name);
    if (fileRefs.length) noticeParts.push(`非图片附件已作为文件引用发送：${fileRefs.join("、")}`);
  }
  const noticeMessage = noticeParts.length ? noticeParts.join("；") : undefined;

  return { imageBlocks, dispositions, noticeMessage };
}

/** Decode only regular, single-link uploads under the literal attachment directory. */
export function promptImages(cwd: string, files: readonly { relPath: string; name?: string; mimeType?: string }[], allowGif: boolean) {
  return inspectPromptAttachments(cwd, files, { supportsImages: true, allowGif }).imageBlocks;
}

function validateAndDecodeAssistantImage(
  rawMimeType: unknown,
  rawData: unknown,
  budget?: { remainingBytes: number; remainingCount: number },
): { ok: true; bytes: Buffer; info: DetectedImageInfo; sha256: string } | { ok: false; reason: string } {
  if (budget && budget.remainingCount <= 0) {
    return { ok: false, reason: `已超过单轮最多 ${MAX_ASSISTANT_TURN_IMAGES} 张原生图片的上限` };
  }
  if (budget && budget.remainingBytes <= 0) {
    return { ok: false, reason: "已超过单轮 32 MiB 原生图片总容量上限" };
  }
  if (typeof rawData !== "string" || rawData.length === 0) {
    return { ok: false, reason: "原生图块缺少图像数据" };
  }
  if (rawData.length > MAX_RAW_IMAGE_DATA_CHARS) {
    return { ok: false, reason: "原生图块超过单张 10 MiB 上限" };
  }
  if (typeof rawMimeType !== "string" || !rawMimeType.trim()) {
    return { ok: false, reason: "原生图块缺少声明的 MIME 类型" };
  }
  const declared = rawMimeType.trim().toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
  if (!/^image\/(?:png|jpeg|webp|gif)$/.test(declared)) {
    return { ok: false, reason: `不支持的原生图片类型：${declared.slice(0, 32)}` };
  }

  const cleanBase64 = rawData
    .trim()
    .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "")
    .replace(/\s+/g, "");
  const maxEncoded = Math.ceil((MAX_ASSISTANT_IMAGE_BYTES * 4) / 3) + 4;
  if (!cleanBase64 || cleanBase64.length > maxEncoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
    return { ok: false, reason: "原生图块编码无效或超过单张 10 MiB 上限" };
  }
  const bytes = Buffer.from(cleanBase64, "base64");
  if (!bytes.length || bytes.length > MAX_ASSISTANT_IMAGE_BYTES) {
    return { ok: false, reason: "原生图块解码后超过单张 10 MiB 上限" };
  }
  if (budget && bytes.length > budget.remainingBytes) {
    return { ok: false, reason: "原生图块超过本轮剩余 32 MiB 容量预算" };
  }
  const raster = inspectRasterImageBytes(bytes);
  if (!raster.ok) {
    return raster;
  }
  if (declared !== raster.info.mimeType) {
    return { ok: false, reason: "原生图块声明 MIME 与实际文件头不符" };
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ok: true, bytes, info: raster.info, sha256 };
}

function chargeAssistantImageEnvelope(rawData: unknown, budget?: { remainingBytes: number; remainingCount: number }) {
  if (!budget) return;
  budget.remainingCount -= 1;
  budget.remainingBytes -= 1024;
}

export function stageAssistantImageAttachment(
  cwd: string,
  rawMimeType: unknown,
  rawData: unknown,
  budget?: { remainingBytes: number; remainingCount: number },
  ops: AttachmentFsOps = fs,
): { ok: true; staged: StagedAssistantImage } | { ok: false; reason: string } {
  const validationBudget = budget ? { ...budget } : undefined;
  chargeAssistantImageEnvelope(rawData, budget);
  const validated = validateAndDecodeAssistantImage(rawMimeType, rawData, validationBudget);
  if (!validated.ok) return validated;
  const stagedName = `.staged-${randomUUID()}.${validated.info.ext}`;
  try {
    writeVerifiedAttachmentFile(cwd, stagedName, validated.bytes, ops);
  } catch {
    return { ok: false, reason: "原生图块无法安全写入附件目录" };
  }
  if (budget) {
    budget.remainingBytes -= validated.bytes.length;
  }
  return {
    ok: true,
    staged: {
      stagedName,
      mimeType: validated.info.mimeType,
      ext: validated.info.ext,
      sizeBytes: validated.bytes.length,
      sha256: validated.sha256,
    },
  };
}

export function saveAssistantImageAttachmentDetailed(
  cwd: string,
  rawMimeType: unknown,
  rawData: unknown,
  budget?: { remainingBytes: number; remainingCount: number },
  ops: AttachmentFsOps = fs,
): { ok: true; attachment: AssistantImageRef; sha256: string } | { ok: false; reason: string } {
  const validationBudget = budget ? { ...budget } : undefined;
  chargeAssistantImageEnvelope(rawData, budget);
  const validated = validateAndDecodeAssistantImage(rawMimeType, rawData, validationBudget);
  if (!validated.ok) return validated;
  const savedName = `${randomUUID()}-acp-image.${validated.info.ext}`;
  let written: ReturnType<typeof writeVerifiedAttachmentFile>;
  try {
    written = writeVerifiedAttachmentFile(cwd, savedName, validated.bytes, ops);
  } catch {
    return { ok: false, reason: "原生图块无法安全写入附件目录" };
  }
  if (budget) {
    budget.remainingBytes -= validated.bytes.length;
  }
  return {
    ok: true,
    attachment: {
      relPath: written.relPath,
      mimeType: validated.info.mimeType,
      sizeBytes: written.sizeBytes,
    },
    sha256: validated.sha256,
  };
}

/**
 * Validate an ACP native image block (MIME, magic header, raster dimensions, byte & turn capacity limits),
 * atomically write it under the thread's `.syn/attachments` directory without following symlinks, and verify identity.
 */
export function saveAssistantImageAttachment(
  cwd: string,
  rawMimeType: unknown,
  rawData: unknown,
  budget?: { remainingBytes: number; remainingCount: number },
  ops: AttachmentFsOps = fs,
): AssistantImageRef | undefined {
  const res = saveAssistantImageAttachmentDetailed(cwd, rawMimeType, rawData, budget, ops);
  return res.ok ? res.attachment : undefined;
}
export function readProjectFile(cwd: string, id: string, rel: string, raw: boolean, threadId?: string) {
  const { fd, st, absPath } = openProjectFile(cwd, rel);
  try {
    if (raw && st.size > MAX_RAW_PREVIEW_BYTES) throw httpError(413, "File exceeds 32 MiB");
    const format = formats[path.extname(rel).slice(1).toLowerCase()];
    const limit = raw
      ? st.size
      : format && format[0] !== "markdown"
        ? 0
        : Math.min(st.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(limit);
    let read = 0;
    while (read < limit) {
      const n = fs.readSync(fd, buf, read, limit - read, read);
      if (!n) break;
      read += n;
    }
    const bytes = buf.subarray(0, read);
    let binary = bytes.includes(0);
    if (!format && !binary) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: read < st.size });
      } catch {
        binary = true;
      }
    }
    const detectedMagic = !format && raw ? detectImageMagic(bytes) : undefined;
    const [kind, mimeType] =
      format ??
      (detectedMagic
        ? (["image", detectedMagic.mimeType] as const)
        : binary
          ? ["binary", "application/octet-stream"]
          : ["text", "text/plain"]);
    const preview: ExtendedFilePreviewResponse & { absPath: string } = {
      absPath,
      kind,
      mimeType,
      relPath: rel,
      sizeBytes: st.size,
      fileVersion: fileVersion(st),
      truncated: false,
    };
    if (kind === "text" || kind === "markdown") {
      if (!raw) preview.contentText = bytes.toString("utf8");
      preview.truncated = read < st.size;
    } else preview.downloadUrl = "/api/projects/" + id + "/files/raw?path=" + encodeURIComponent(rel) + (threadId ? "&threadId=" + encodeURIComponent(threadId) : "");
    return { bytes, preview };
  } finally {
    fs.closeSync(fd);
  }
}

const ignoredDirectories = new Set(["node_modules", ".git"]);
const allowedDotDirectories = new Set([".syn", ".harness", ".agents"]);

export function resolveProjectFileCandidates(cwd: string, candidates: string[], stats = { visited: 0 }) {
  const deadline = performance.now() + MAX_FILE_RESOLVE_SCAN_MS;
  let exhausted = false;
  ResolveFilesRequest.parse({ candidates });
  const root = fs.realpathSync(cwd);
  const names = new Map<string, ResolvedFileMatch[]>();
  function match(file: string): ResolvedFileMatch | undefined {
    // A missing leaf under an escaping directory link must produce the same
    // result as an existing leaf. Check the nearest resolvable ancestor.
    let ancestor = file, absPath: string;
    for (;;) {
      try {
        absPath = fs.realpathSync(ancestor);
        break;
      } catch (error) {
        if (!inside(root, ancestor) || ancestor === root ||
            !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw httpError(403, "Outside project");
        if (fs.lstatSync(ancestor, {throwIfNoEntry:false})?.isSymbolicLink()) throw httpError(403, "Outside project");
        ancestor = path.dirname(ancestor);
      }
    }
    if (!inside(root, absPath)) throw httpError(403, "Outside project");
    if (ancestor !== file || !fs.statSync(absPath).isFile()) return;
    const relPath = path.relative(root, absPath).split(path.sep).join("/");
    return { relPath, absPath, isMedia: isMediaStreamPath(relPath), openableWithSystemApp: isSystemOpenSafePath(relPath) };
  }
  const results = candidates.map((candidate): ResolvedCandidateResult => {
    const ref = parseFileReference(candidate);
    const clean = ref?.file ? (ref.file.startsWith("~/") ? path.join(os.homedir(), ref.file.slice(2)) : ref.file) : undefined;
    const result: ResolvedCandidateResult = { candidate, status: "missing", matches: [], line: ref?.line, column: ref?.column };
    if (!clean || (path.win32.isAbsolute(clean) && !path.isAbsolute(clean))) {
      result.status = "outside";
    } else if (clean.includes("/")) {
      try {
        const hit = match(path.resolve(root, clean));
        if (hit) { result.matches.push(hit); result.status = "resolved"; }
      } catch (error) {
        const denied = error as { status?: number; statusCode?: number };
        if ((denied.status ?? denied.statusCode) === 403) result.status = "outside";
      }
    } else {
      if (!names.has(clean)) names.set(clean, []);
      result.matches = names.get(clean)!;
    }
    return result;
  });
  const queue = [{ dir: root, depth: 0 }];
  stats.visited = 0;
  scan: for (let i = 0; names.size && i < queue.length; i++) {
    const { dir, depth } = queue[i];
    let handle: fs.Dir | undefined;
    try {
      if (performance.now() >= deadline || stats.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES) {
        exhausted = true;
        break;
      }
      const resolved = fs.realpathSync(dir);
      if (!inside(root, resolved)) continue;
      handle = fs.opendirSync(resolved);
      for (;;) {
        if (stats.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES || performance.now() >= deadline) {
          exhausted = true;
          break scan;
        }
        const ent = handle.readSync();
        if (!ent) break;
        stats.visited++;
        const file = path.join(resolved, ent.name);
        if (ent.isDirectory()) {
          if ((ent.name.startsWith(".") && !allowedDotDirectories.has(ent.name)) || ignoredDirectories.has(ent.name)) continue;
          if (depth + 1 < MAX_FILE_RESOLVE_SCAN_DEPTH) queue.push({ dir: file, depth: depth + 1 });
          else exhausted = true;
        } else {
          const hits = names.get(ent.name);
          if (!hits) continue;
          try {
            const hit = match(file);
            if (hit && !hits.some(item => item.absPath === hit.absPath)) hits.push(hit);
            if (hits.length === MAX_FILE_RESOLVE_MATCHES) names.delete(ent.name);
            if (!names.size) break scan;
          } catch { /* Broken, inaccessible or protected entry. */ }
        }
      }
    } catch { exhausted = true; }
    finally { handle?.closeSync(); }
  }
  for (const result of results) {
    const name = parseFileReference(result.candidate)?.file;
    const isBare = Boolean(name && !name.includes("/"));
    if (exhausted && name && names.has(name)) result.incomplete = true;
    if (result.matches.length) {
      if (result.matches.length > 1 || result.incomplete) {
        result.status = "ambiguous";
        result.errorKind = "ambiguous_location";
      } else {
        result.status = "resolved";
        delete result.errorKind;
      }
    } else if (result.status === "missing") {
      result.errorKind = isBare ? "ambiguous_location" : "missing_original";
    } else if (result.status === "outside") {
      result.errorKind = "preview_forbidden";
    }
  }
  return { results };
}

type MediaBinding = { root: string; projectId: string; relPath: string; threadId?: string; scope?: FileAccessScope };
function mediaMac(secret: string, binding: MediaBinding, exp: number) {
  const fields = [binding.projectId, binding.relPath, binding.threadId ?? "", binding.root, String(exp)];
  if (binding.scope !== undefined) fields.push(binding.scope);
  return createHmac("sha256", secret).update(fields.map(encodeURIComponent).join("|")).digest();
}
export function signMediaToken(secret: string, binding: MediaBinding & {expMs?: number}) {
  const now = Date.now(), exp = binding.expMs ?? now + MEDIA_TOKEN_MAX_TTL_MS;
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + MEDIA_TOKEN_MAX_TTL_MS)
    throw httpError(403, "Invalid media expiry");
  return exp + "." + mediaMac(secret, binding, exp).toString("hex");
}
export function verifyMediaToken(secret: string, token: string, binding: MediaBinding & {nowMs?: number}) {
  const parts = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(token);
  if (!parts) return false;
  const exp = Number(parts[1]), now = binding.nowMs ?? Date.now();
  return exp > now && exp <= now + MEDIA_TOKEN_MAX_TTL_MS &&
    timingSafeEqual(mediaMac(secret, binding, exp), Buffer.from(parts[2], "hex"));
}

export function readProjectFileDiff(cwd: string, rel: string): Promise<FileDiffResponse> {
  const MAX_DIFF_CHARS = 256 * 1024;
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
    throw fileHttpError(403, "Outside project", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  }
  const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = fs.realpathSync(cwd);
  if (!fs.lstatSync(path.join(root, cleanRel), { throwIfNoEntry: false })) {
    return readDeletedFileDiff(root, cleanRel);
  }
  // Enforce exact same containment + symlink + regular-file security checks as readProjectFile
  const { fd, st, absPath } = openProjectFile(root, cleanRel);
  let fileContent = "";
  try {
    const readSize = Math.min(st.size, MAX_DIFF_CHARS);
    const buf = Buffer.alloc(readSize);
    if (readSize > 0) fs.readSync(fd, buf, 0, readSize, 0);
    if (!buf.includes(0)) fileContent = buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const normalizedRel = path.relative(root, absPath).split(path.sep).join("/");

  return readGitFileDiff(root, normalizedRel, fileContent);
}

export async function streamProjectMediaFile(cwd: string, rel: string, range: string | undefined, res: ServerResponse) {
  if (!isMediaStreamPath(rel)) throw httpError(403, "Expected media");
  return streamOpenMedia(openProjectFile(cwd, rel), range, res);
}

// Takes ownership of the already verified file. Never reopen a path after
// the project or HTML preview handler has checked its bounds and identity.
export async function streamOpenMedia(
  { fd, st, absPath }: ReturnType<typeof openProjectFile>, range: string | undefined, res: ServerResponse,
) {
  let ownsFd = true;
  try {
    if (!isMediaStreamPath(absPath)) throw httpError(403, "Expected media");
    const ext = path.extname(absPath).slice(1).toLowerCase();
    const headers = { "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
      "Content-Type": formats[ext][1], "X-Content-Type-Options": "nosniff" };
    let start = 0, end = st.size - 1;
    res.on("error", () => {});
    if (range !== undefined) {
      const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (parts?.[1]) start = Number(parts[1]);
      if (parts?.[2]) {
        if (parts[1]) end = Math.min(end, Number(parts[2]));
        else start = Math.max(0, st.size - Number(parts[2]));
      }
      if ((!parts?.[1] && !parts?.[2]) || start > end || start >= st.size) {
        res.writeHead(416, { ...headers, "Content-Range": "bytes */" + st.size }).end();
        return;
      }
    }
    res.writeHead(range ? 206 : 200, { ...headers, "Content-Length": end - start + 1,
      ...(range && { "Content-Range": 'bytes ' + start + '-' + end + '/' + st.size }) });
    try {
      if (!st.size || res.req?.method === "HEAD") return;
      const source = fs.createReadStream(absPath, { fd, start, end });
      ownsFd = false;
      await pipeline(source, res);
    } catch {
      res.destroy();
    } finally {
      if (!res.writableEnded) res.end();
    }
  } finally {
    if (ownsFd) {
      try { fs.closeSync(fd); }
      catch (error) { if (!res.headersSent) throw error; }
    }
  }
}
