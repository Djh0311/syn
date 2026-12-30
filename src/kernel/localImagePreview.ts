import fs from "node:fs";
import path from "node:path";
import type { FileAccessScope } from "../shared/fileLinkProtocol";

export const LOCAL_RASTER_IMAGE_EXTS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".ico",
]);

export function isLocalRasterImagePath(filePath: string): boolean {
  return LOCAL_RASTER_IMAGE_EXTS.has(path.extname(filePath).toLowerCase());
}

function eqBytes(buf: Buffer, offset: number, expected: readonly number[]): boolean {
  if (offset < 0 || offset + expected.length > buf.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (buf[offset + i] !== expected[i]) return false;
  }
  return true;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const;
const FTYP_MAGIC = [0x66, 0x74, 0x79, 0x70] as const;
const AVIF_BRAND = [0x61, 0x76, 0x69, 0x66] as const;
const AVIS_BRAND = [0x61, 0x76, 0x69, 0x73] as const;
const MIF1_BRAND = [0x6d, 0x69, 0x66, 0x31] as const;
const MSF1_BRAND = [0x6d, 0x73, 0x66, 0x31] as const;
const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 108, 124]);

/**
 * Verify that an already-open descriptor starts with genuine raster image magic bytes
 * (using exact byte comparisons and format-specific structural bounds, never lossy ASCII decoding).
 * Prevents non-image files (e.g. plaintext keys, JSON, SQLite, scripts) renamed or linked
 * with an image extension from being exfiltrated via the outside-root raster preview path.
 */
export function hasValidRasterImageMagic(fd: number, ext: string): boolean {
  const fileSize = fs.fstatSync(fd).size;
  const header = Buffer.alloc(64);
  const read = fs.readSync(fd, header, 0, 64, 0);
  // Strong universal raster signatures (PNG, JPEG, GIF, WEBP, AVIF)
  if (read >= 8 && eqBytes(header, 0, PNG_MAGIC)) return true;
  if (read >= 3 && eqBytes(header, 0, JPEG_MAGIC)) return true;
  if (read >= 6 && (eqBytes(header, 0, GIF87A_MAGIC) || eqBytes(header, 0, GIF89A_MAGIC))) return true;
  if (read >= 12 && eqBytes(header, 0, RIFF_MAGIC) && eqBytes(header, 8, WEBP_MAGIC)) return true;
  if (read >= 12 && eqBytes(header, 4, FTYP_MAGIC)) {
    const boxSize = header.readUInt32BE(0);
    if (boxSize >= 12 && boxSize <= fileSize) {
      if (eqBytes(header, 8, AVIF_BRAND) || eqBytes(header, 8, AVIS_BRAND)) return true;
      if (eqBytes(header, 8, MIF1_BRAND) || eqBytes(header, 8, MSF1_BRAND)) {
        const scanEnd = Math.min(boxSize, read);
        for (let off = 16; off + 4 <= scanEnd; off += 4) {
          if (eqBytes(header, off, AVIF_BRAND) || eqBytes(header, off, AVIS_BRAND)) return true;
        }
      }
    }
  }
  // Short signatures scoped strictly to their declared extension with structural bounds
  const lower = ext.toLowerCase();
  if (lower === ".bmp" && read >= 26 && header[0] === 0x42 && header[1] === 0x4d) {
    const declaredSize = header.readUInt32LE(2), dataOffset = header.readUInt32LE(10), dibSize = header.readUInt32LE(14);
    return declaredSize >= 26 && declaredSize <= fileSize && header.readUInt16LE(6) === 0 &&
      header.readUInt16LE(8) === 0 && dataOffset >= 26 && dataOffset < fileSize && BMP_DIB_HEADER_SIZES.has(dibSize);
  }
  if (lower === ".ico" && read >= 22 && header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x01 && header[3] === 0x00) {
    const count = header.readUInt16LE(4), dirEnd = 6 + count * 16;
    const bytesInRes = header.readUInt32LE(14), imageOffset = header.readUInt32LE(18);
    return count >= 1 && fileSize >= dirEnd && bytesInRes > 0 && imageOffset >= dirEnd && imageOffset + bytesInRes <= fileSize;
  }
  return false;
}

export interface LocalRasterImageRootEntry {
  root: string;
  scope: FileAccessScope;
}

export interface LocalRasterImageResolveDeps {
  isSensitivePath: (candidatePath: string) => boolean;
  isWslPathNegativelyCached: (candidatePath: string) => boolean;
  realDirectory: (candidatePath: string) => string | undefined;
  inside: (root: string, target: string) => boolean;
}

const unavailableFs = (error: unknown) =>
  ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Resolve the real parent directory for a non-sensitive local raster image (excluding SVG)
 * so chat images stored anywhere outside fixed directories — including under symlinked
 * parent directories — can be read-only previewed while keeping two hard security gates:
 * 1) lexical and canonical paths must not hit sensitive/credential zones;
 * 2) leaf must be a single-hardlink regular file whose descriptor passes raster magic validation.
 */
export function resolveLocalRasterImageEntry(
  candidatePath: string,
  deps: LocalRasterImageResolveDeps,
): { entry: LocalRasterImageRootEntry; candidate: string } | "sensitive" | undefined {
  if (!(path.isAbsolute(candidatePath) || path.win32.isAbsolute(candidatePath)) || !isLocalRasterImagePath(candidatePath)) {
    return undefined;
  }
  const lexical = path.resolve(candidatePath);
  if (deps.isSensitivePath(lexical)) return "sensitive";
  if (deps.isWslPathNegativelyCached(lexical)) return undefined;
  let lst: fs.Stats | undefined;
  try {
    lst = fs.lstatSync(lexical, { throwIfNoEntry: false });
  } catch (error) {
    if (unavailableFs(error)) return "sensitive";
    throw error;
  }
  if (!lst) return undefined;
  if (lst.isSymbolicLink() || lst.nlink !== 1) return "sensitive";
  if (!lst.isFile()) return undefined;
  const realParent = deps.realDirectory(path.dirname(lexical));
  if (!realParent) return undefined;
  let targetInRealParent: string;
  try {
    targetInRealParent = fs.realpathSync(lexical);
  } catch (error) {
    if (unavailableFs(error)) return "sensitive";
    throw error;
  }
  if (!deps.inside(realParent, targetInRealParent) || !isLocalRasterImagePath(targetInRealParent)) {
    return "sensitive";
  }
  if (deps.isSensitivePath(realParent) || deps.isSensitivePath(targetInRealParent)) {
    return "sensitive";
  }
  return { entry: { root: realParent, scope: "user_root" }, candidate: targetInRealParent };
}
