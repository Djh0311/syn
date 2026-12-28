import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  FILE_CHUNK_BYTES, FILE_ERROR_CODES, MAX_RAW_PREVIEW_BYTES, MAX_FILE_RESOLVE_MATCHES,
  MAX_FILE_RESOLVE_SCAN_DEPTH, MAX_FILE_RESOLVE_SCAN_ENTRIES, MAX_FILE_RESOLVE_SCAN_MS,
  ResolveFilesRequest, ResolveFilesResponse, isMediaStreamPath, isSystemOpenSafePath, isWslUncPath, normalizeFilePath, parseFileReference,
  type ExtendedFilePreviewResponse, type FileAccessScope, type ResolveFilesRequest as ResolveRequest,
  type ResolveFilesResponse as ResolveResponse, type ResolvedCandidateResult, type ResolvedFileMatch,
} from "../shared/fileLinkProtocol";
import { isLocalNodeRef, resolvePeerNodeByIdentity } from "../shared/nodeIdentity";
import { isSensitiveLexicalPath, isSensitivePathSegment } from "../shared/sensitivePaths";
import { defaultDataDir, loadRuntimeSettings } from "./config";
import { httpError } from "./db";
import { getPeerBridge, isPeerTransportFailure } from "./peerBridge";
import type { KernelContext } from "./modules/context";

type RootEntry = { root: string; scope: FileAccessScope; projectId?: string; threadId?: string };
type Owner = { projectId?: string; threadId?: string };
export type NodeFileOpenRequest = Owner & { scope: FileAccessScope; path: string };
type BareIndexEntry = { incomplete: boolean; byName: Map<string, string[]> };
type ScanBudget = {
  visited: number;
  deadline: number;
  incomplete: boolean;
  wantedBareNames: ReadonlySet<string>;
  bareCache: Map<string, BareIndexEntry>;
};
type SensitiveCtx = (Pick<KernelContext, "dir"> & { memory?: { kbDir?: string | null } }) | string;
export const IGNORED_NODE_FILE_SEGMENTS = new Set([".git", ".syn-memory", ".vault-index", "node_modules", ".pnpm-store", ".ds_store", "thumbs.db"]);
const LOCAL_RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".ico"]);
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
function hasValidRasterImageMagic(fd: number, ext: string): boolean {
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

const OS_SYSTEM_ROOT_SYMLINKS = new Set(
  process.platform === "darwin" ? ["/var", "/tmp", "/etc"] : [],
);

function isSystemRootAlias(ancestor: string): boolean {
  if (!OS_SYSTEM_ROOT_SYMLINKS.has(ancestor)) return false;
  try {
    const target = fs.readlinkSync(ancestor);
    return path.resolve(path.dirname(ancestor), target) === path.join("/private", ancestor.slice(1));
  } catch {
    return false;
  }
}

/**
 * Check whether any user-space segment from `lexical` up to filesystem root (or `stopRoot`)
 * is a symlink, permitting only canonical macOS system root aliases (`/var`, `/tmp`, `/etc` -> `/private/*`).
 */
function hasUserSymlinkInChain(lexical: string, stopRoot?: string): boolean {
  let cur = path.resolve(lexical);
  const stop = stopRoot ? path.resolve(stopRoot) : undefined;
  for (;;) {
    if (stop && cur === stop) break;
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch (error) {
      if (missingFs(error)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
        continue;
      }
      return true;
    }
    if (lst?.isSymbolicLink() && !isSystemRootAlias(cur)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * Resolve the real parent directory for a non-sensitive local raster image (excluding SVG)
 * so AI-generated images saved outside the 5 fixed user directories can still be read-only previewed.
 * Rejects sensitive paths, symlinks anywhere in the user-space ancestor chain, and missing files
 * while preserving `openScopedFile` checks.
 */
function resolveLocalRasterImageEntry(
  ctx: KernelContext,
  candidatePath: string,
): { entry: RootEntry; candidate: string } | "sensitive" | undefined {
  if (!(path.isAbsolute(candidatePath) || path.win32.isAbsolute(candidatePath)) || !isLocalRasterImagePath(candidatePath)) return undefined;
  const lexical = path.resolve(candidatePath);
  if (isSensitivePath(ctx, lexical, undefined, { projectScoped: false })) return "sensitive";
  if (isWslPathNegativelyCached(lexical)) return undefined;
  let lst: fs.Stats | undefined;
  try { lst = fs.lstatSync(lexical, { throwIfNoEntry: false }); }
  catch (error) { if (unavailableFs(error)) return "sensitive"; throw error; }
  if (!lst) return undefined;
  if (lst.isSymbolicLink() || lst.nlink !== 1) return "sensitive";
  if (!lst.isFile()) return undefined;
  if (hasUserSymlinkInChain(path.dirname(lexical))) return "sensitive";
  const realParent = realDirectory(path.dirname(lexical));
  if (!realParent) return undefined;
  let targetInRealParent: string;
  try { targetInRealParent = fs.realpathSync(lexical); }
  catch (error) { if (unavailableFs(error)) return "sensitive"; throw error; }
  if (!inside(realParent, targetInRealParent) || !isLocalRasterImagePath(targetInRealParent)) return "sensitive";
  if (isSensitivePath(ctx, realParent, undefined, { projectScoped: false }) ||
      isSensitivePath(ctx, targetInRealParent, undefined, { projectScoped: false })) return "sensitive";
  return { entry: { root: realParent, scope: "user_root" }, candidate: targetInRealParent };
}
const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};
/** Stamp lexical provenance only. Opening still requires the normal access checks. */
export function messageAbsolutePath(root?: string, relative = ""): string | undefined {
  if (!root || !path.isAbsolute(root) || path.isAbsolute(relative) || relative.includes("\0")) return;
  const absolute = path.resolve(root, relative);
  return inside(root, absolute) && absolute.length <= 2048 ? absolute : undefined;
}

const fileError = (status: number, message: string, code: string) => Object.assign(httpError(status, message), { code });
const sensitiveError = () => fileError(403, "出于安全考虑，不能访问凭据、内核数据目录或逃逸的符号链接", FILE_ERROR_CODES.SENSITIVE_PATH);
const missingFs = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
const unavailableFs = (error: unknown) => missingFs(error) || ["EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");

export function isWslRuntime(): boolean {
  return process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(os.release()));
}

function localPath(value: string): string | undefined {
  const platform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : isWslRuntime() ? "wsl" : "linux";
  return normalizeFilePath(value, { platform, home: os.homedir(), wslDistroName: process.env.WSL_DISTRO_NAME });
}

function withRealpathVariants(candidates: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of candidates) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    out.add(resolved);
    if (isWslPathNegativelyCached(resolved)) continue;
    try { out.add(fs.realpathSync(resolved)); }
    catch (error) { if (!unavailableFs(error)) throw error; }
  }
  return [...out];
}

function collectConfiguredKbCandidates(ctx: SensitiveCtx, dataDir: string): string[] {
  const candidates = [path.join(dataDir, "kb")];
  const explicit =
    (typeof ctx === "object" ? ctx.memory?.kbDir : undefined) ||
    process.env.SYN_V2_KB_DIR ||
    loadRuntimeSettings(dataDir).kbDir;
  if (explicit) candidates.push(explicit);
  return withRealpathVariants(candidates);
}

/** Build a reusable sensitivity checker with pre-resolved data/kb/allowed roots (avoids per-file settings.json I/O). */
export function createSensitivePathChecker(
  ctx: SensitiveCtx,
  allowedRoot?: string,
  opts?: { projectScoped?: boolean; includeCredentialDirNames?: boolean },
): (candidate?: string) => boolean {
  const dataDir = typeof ctx === "string" ? defaultDataDir() : (ctx.dir || defaultDataDir());
  const dataRoots = withRealpathVariants([dataDir]);
  const kbRoots = collectConfiguredKbCandidates(ctx, dataDir);
  const allowedRoots = allowedRoot ? withRealpathVariants([allowedRoot]) : [];
  const projectScoped = Boolean(opts?.projectScoped);
  const includeCredentialDirNames = opts?.includeCredentialDirNames;
  const checkOpts = { dataRoots, kbRoots, allowedRoots, projectScoped, includeCredentialDirNames };
  return (candidate?: string) => {
    const raw = typeof ctx === "string" ? ctx : candidate ?? "";
    const file = localPath(parseFileReference(raw)?.file ?? raw);
    if (!file || /[\x00-\x1f]/.test(file)) return true;
    const lexical = path.resolve(file);
    if (isSensitiveLexicalPath(lexical, checkOpts)) return true;
    if (isWslPathNegativelyCached(lexical)) return false;
    let ancestor = lexical;
    for (;;) {
      if (isWslPathNegativelyCached(ancestor)) break;
      try {
        const realCandidate = path.join(fs.realpathSync(ancestor), path.relative(ancestor, lexical));
        if (realCandidate !== lexical && isSensitiveLexicalPath(realCandidate, checkOpts)) return true;
        break;
      } catch (error) {
        if (!missingFs(error)) return true;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }
    return false;
  };
}

/** Check both the spelling and nearest existing ancestor, backed by shared/sensitivePaths SSOT. */
export function isSensitivePath(
  ctx: SensitiveCtx,
  candidate?: string,
  allowedRoot?: string,
  opts?: { projectScoped?: boolean; includeCredentialDirNames?: boolean },
): boolean {
  return createSensitivePathChecker(ctx, allowedRoot, opts)(candidate);
}

function realDirectory(candidate: string, rejectLink = false): string | undefined {
  if (isWslPathNegativelyCached(candidate)) return undefined;
  try {
    if (rejectLink && fs.lstatSync(candidate).isSymbolicLink()) return undefined;
    return fs.statSync(candidate).isDirectory() ? fs.realpathSync(candidate) : undefined;
  } catch (error) { if (!unavailableFs(error)) throw error; return undefined; }
}

export function resolveNodeKbRoot(ctx: KernelContext): string | undefined {
  const configured = ctx.memory?.kbDir || process.env.SYN_V2_KB_DIR || loadRuntimeSettings(ctx.dir).kbDir || path.join(ctx.dir, "kb");
  return configured ? realDirectory(configured, true) : undefined;
}

let userRootsCache: { key: string; expiresAt: number; roots: string[] } | undefined;

const WSL_DRIVE_PROBE_TIMEOUT_MS = 800;
const WSL_DRIVE_POSITIVE_TTL_MS = 60_000;
const WSL_DRIVE_NEGATIVE_TTL_MS = 5 * 60_000;
const WSL_USER_SUBDIRS = ["Desktop", "Downloads", "Documents"] as const;

type WslDriveCacheEntry = { expiresAt: number; negative: boolean; roots: string[] };
const wslDriveCache = new Map<string, WslDriveCacheEntry>();
const wslDriveInFlight = new Map<string, Promise<string[]>>();

function extractWslDrive(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const normalized = localPath(parseFileReference(filePath)?.file ?? filePath) ?? filePath;
  const match = /^\/mnt\/([a-z])(?:\/|$)/i.exec(normalized.trim());
  return match?.[1]?.toLowerCase();
}

function collectWslDrives(paths: readonly string[]): Set<string> {
  const drives = new Set<string>();
  for (const raw of paths) {
    const drive = extractWslDrive(raw);
    if (drive) drives.add(drive);
  }
  return drives;
}

/** Return true when `candidatePath` targets a WSL `/mnt/<drive>` entry currently holding an active negative cache record. */
export function isWslPathNegativelyCached(candidatePath?: string): boolean {
  const drive = extractWslDrive(candidatePath);
  if (!drive) return false;
  const cached = wslDriveCache.get(drive);
  return Boolean(cached && cached.negative && cached.expiresAt > Date.now());
}

function isWslDrivePositivelyCached(drive: string): boolean {
  const cached = wslDriveCache.get(drive);
  return Boolean(cached && !cached.negative && cached.expiresAt > Date.now());
}

async function realDirectoryAsync(candidate: string, rejectLink = false): Promise<string | undefined> {
  try {
    if (rejectLink && (await fs.promises.lstat(candidate)).isSymbolicLink()) return undefined;
    return (await fs.promises.stat(candidate)).isDirectory() ? await fs.promises.realpath(candidate) : undefined;
  } catch (error) {
    if (!unavailableFs(error)) throw error;
    return undefined;
  }
}

async function probeWslDriveUncached(
  drive: string,
  mntRoot: string,
  isCancelled: () => boolean,
): Promise<{ roots: string[]; driveAvailable: boolean }> {
  const driveDir = path.join(mntRoot, drive);
  try {
    if (!(await fs.promises.stat(driveDir)).isDirectory()) return { roots: [], driveAvailable: false };
  } catch (error) {
    if (!unavailableFs(error)) throw error;
    return { roots: [], driveAvailable: false };
  }
  if (isCancelled()) return { roots: [], driveAvailable: false };
  const usersDir = path.join(driveDir, "Users");
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(usersDir, { withFileTypes: true });
  } catch (error) {
    if (!unavailableFs(error)) throw error;
    return { roots: [], driveAvailable: true };
  }
  if (isCancelled()) return { roots: [], driveAvailable: false };
  const candidates: string[] = [];
  for (const user of entries) {
    if (!user.isDirectory()) continue;
    for (const name of WSL_USER_SUBDIRS) candidates.push(path.join(usersDir, user.name, name));
  }
  if (!candidates.length || isCancelled()) return { roots: [], driveAvailable: true };
  const resolved = await Promise.all(candidates.map((candidate) => realDirectoryAsync(candidate, true)));
  if (isCancelled()) return { roots: [], driveAvailable: false };
  return {
    roots: [...new Set(resolved.filter((root): root is string => Boolean(root)))].sort((a, b) => b.length - a.length),
    driveAvailable: true,
  };
}

/**
 * Probe a single WSL `/mnt/<drive>/Users` root asynchronously with a short timeout and negative cache.
 * Never scans all drives under `/mnt` to avoid 9P kernel-thread deadlocks (`Dsl / p9_client_rpc`).
 */
export async function probeWslDriveRoots(
  driveLetter: string,
  opts?: { timeoutMs?: number; mntRoot?: string; forceRuntimeCheck?: boolean },
): Promise<string[]> {
  if (!opts?.forceRuntimeCheck && !isWslRuntime()) return [];
  const drive = driveLetter.trim().toLowerCase();
  if (!/^[a-z]$/.test(drive)) return [];
  const mntRoot = opts?.mntRoot ?? "/mnt";
  const cacheKey = mntRoot === "/mnt" ? drive : `${mntRoot}\0${drive}`;
  const nowMs = Date.now();
  const cached = wslDriveCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) return cached.roots;
  const existingFlight = wslDriveInFlight.get(cacheKey);
  if (existingFlight) return existingFlight;

  const timeoutMs = Math.max(1, Math.min(WSL_DRIVE_PROBE_TIMEOUT_MS, opts?.timeoutMs ?? WSL_DRIVE_PROBE_TIMEOUT_MS));
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cacheNegative = () =>
    wslDriveCache.set(cacheKey, { expiresAt: Date.now() + WSL_DRIVE_NEGATIVE_TTL_MS, negative: true, roots: [] });

  const probePromise = (async () => {
    try {
      const { roots, driveAvailable } = await probeWslDriveUncached(drive, mntRoot, () => cancelled);
      if (cancelled) return [];
      const ttl = driveAvailable ? WSL_DRIVE_POSITIVE_TTL_MS : WSL_DRIVE_NEGATIVE_TTL_MS;
      wslDriveCache.set(cacheKey, { expiresAt: Date.now() + ttl, negative: !driveAvailable, roots });
      return roots;
    } catch (error) {
      if (!cancelled) console.warn(`[nodeFileLocator] WSL drive /mnt/${drive} probe failed:`, error instanceof Error ? error.message : String(error));
      cacheNegative();
      return [];
    }
  })();

  const timeoutPromise = new Promise<string[]>((resolve) => {
    timer = setTimeout(() => {
      cancelled = true;
      console.warn(`[nodeFileLocator] WSL drive /mnt/${drive} probe timed out after ${timeoutMs}ms; negatively caching for ${WSL_DRIVE_NEGATIVE_TTL_MS / 1000}s`);
      cacheNegative();
      resolve([]);
    }, timeoutMs);
    timer.unref?.();
  });

  const flight = Promise.race([probePromise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
    if (wslDriveInFlight.get(cacheKey) === flight) wslDriveInFlight.delete(cacheKey);
  });
  wslDriveInFlight.set(cacheKey, flight);
  return flight;
}

export async function warmWslRootsForPaths(paths: readonly string[]): Promise<void> {
  if (!isWslRuntime()) return;
  const drives = collectWslDrives(paths);
  if (drives.size > 0) await Promise.all([...drives].map((drive) => probeWslDriveRoots(drive)));
}

export function clearWslDriveCacheForTest(): void {
  wslDriveCache.clear();
  wslDriveInFlight.clear();
}

export function localUserRoots(includeTmp = true): string[] {
  const home = os.homedir();
  const tmp = includeTmp ? os.tmpdir() : "";
  const key = `${home}\0${tmp}`;
  const nowMs = Date.now();
  if (userRootsCache && userRootsCache.key === key && userRootsCache.expiresAt > nowMs) {
    return userRootsCache.roots;
  }
  const roots = ["workspace", "Desktop", "Downloads", "Documents"].map((name) => path.join(home, name));
  const existing = roots.map((root) => realDirectory(root, true));
  if (includeTmp) existing.push(realDirectory(tmp));
  const list = [...new Set(existing.filter((root): root is string => Boolean(root)))].sort((a, b) => b.length - a.length);
  userRootsCache = { key, expiresAt: nowMs + 60_000, roots: list };
  return list;
}

function wslUserRoots(driveHint?: string): string[] {
  if (!isWslRuntime()) {
    return [];
  }
  const nowMs = Date.now();
  if (driveHint) {
    const drive = driveHint.toLowerCase();
    const cached = wslDriveCache.get(drive);
    if (cached && cached.expiresAt > nowMs) {
      return cached.roots;
    }
    void probeWslDriveRoots(drive);
    return [];
  }
  const roots: string[] = [];
  for (const [key, entry] of wslDriveCache.entries()) {
    if (key.includes("\0")) continue;
    if (!entry.negative && entry.expiresAt > nowMs) {
      roots.push(...entry.roots);
    }
  }
  const cEntry = wslDriveCache.get("c");
  if (!cEntry || cEntry.expiresAt <= nowMs) {
    void probeWslDriveRoots("c");
  }
  return [...new Set(roots)].sort((a, b) => b.length - a.length);
}

export function userRoots(includeWsl = true, includeTmp = true, wslDriveHint?: string): string[] {
  const local = localUserRoots(includeTmp);
  if (!includeWsl) return local;
  const wsl = wslUserRoots(wslDriveHint);
  return wsl.length ? [...new Set([...local, ...wsl])].sort((a, b) => b.length - a.length) : local;
}

export function collectNodeAllowedRoots(
  ctx: KernelContext,
  includeUserRoots = true,
  includeTmp = true,
  wslHintPaths?: readonly string[],
): string[] {
  const activeWslDrives = wslHintPaths ? collectWslDrives(wslHintPaths) : undefined;
  const roots: string[] = projectRoots(ctx, activeWslDrives ? { activeWslDrives } : undefined).map((entry) => entry.root);
  const kb = resolveNodeKbRoot(ctx);
  if (kb) roots.push(kb);
  if (includeUserRoots) roots.push(...userRoots(true, includeTmp));
  return [...new Set(roots)];
}

function projectRoots(
  ctx: KernelContext,
  opts?: { projectId?: string; threadId?: string; activeWslDrives?: ReadonlySet<string> },
): RootEntry[] {
  const shouldSkipWslPath = (p: string): boolean => {
    if (isWslPathNegativelyCached(p)) return true;
    if (!opts?.activeWslDrives || !isWslRuntime()) return false;
    const drive = extractWslDrive(p);
    return Boolean(drive && !opts.activeWslDrives.has(drive) && !isWslDrivePositivelyCached(drive));
  };
  const roots: RootEntry[] = [];
  const projects = ctx.db.projects().filter(
    (project) => !project.isSystem && project.machineId === ctx.machine.machineId && (!opts?.projectId || project.projectId === opts.projectId),
  );
  const byId = new Map(projects.map((project) => [project.projectId, project]));
  const threads = ctx.engine.meta.read().threads;
  for (const thread of ctx.db.threads()) {
    if (opts?.threadId && thread.threadId !== opts.threadId) continue;
    const project = byId.get(thread.projectId), worktree = threads[thread.threadId]?.worktree;
    if (!project || worktree?.status !== "active") continue;
    const lexical = path.resolve(worktree.path, worktree.subdir ?? "");
    if (!inside(path.resolve(worktree.path), lexical) || shouldSkipWslPath(worktree.path) || shouldSkipWslPath(lexical)) continue;
    const base = realDirectory(worktree.path), root = realDirectory(lexical);
    if (base && root && inside(base, root)) roots.push({ root, scope: "worktree", projectId: project.projectId, threadId: thread.threadId });
  }
  for (const project of projects) {
    if (shouldSkipWslPath(project.cwd)) continue;
    const root = realDirectory(project.cwd);
    if (root) roots.push({ root, scope: "project", projectId: project.projectId });
  }
  return roots.sort((a, b) => b.root.length - a.root.length || (a.scope === b.scope ? 0 : a.scope === "worktree" ? -1 : 1));
}

function orderedRoots(
  ctx: KernelContext,
  cwd: string,
  owner?: Owner,
  preferNested = false,
  activeWslDrives?: ReadonlySet<string>,
): RootEntry[][] {
  const current = cwd ? realDirectory(cwd) : undefined, projects = projectRoots(ctx, activeWslDrives ? { activeWslDrives } : undefined);
  const registered = projects.find((entry) => entry.root === current && (!owner?.threadId || entry.threadId === owner.threadId));
  const currentEntry: RootEntry | undefined = current ? {
    ...registered, root: current, scope: registered?.scope ?? "project",
    ...(owner?.projectId ? { projectId: owner.projectId } : {}), ...(owner?.threadId ? { threadId: owner.threadId } : {}),
  } : undefined;
  const moreSpecific = currentEntry ? projects.filter((entry) => entry.root !== current && inside(current!, entry.root)) : [];
  const otherProjects = projects.filter((entry) => entry.root !== current && !moreSpecific.includes(entry));
  const kb = resolveNodeKbRoot(ctx);
  return [
    ...(preferNested && moreSpecific.length ? [moreSpecific] : []),
    currentEntry ? [currentEntry] : [],
    ...(!preferNested && moreSpecific.length ? [moreSpecific] : []),
    otherProjects,
    kb ? [{ root: kb, scope: "kb" }] : [],
  ];
}

export function isIgnoredNodeFilePath(relPath: string) {
  return relPath.split(/[\\/]/).some((part) => IGNORED_NODE_FILE_SEGMENTS.has(part.toLowerCase()) || part.startsWith("._"));
}

export interface OpenScopedFileOptions {
  scope?: FileAccessScope;
  projectScoped?: boolean;
  /** When true, rejects absolute paths and `..` segments in `targetPath` before joining with `rootInput`. */
  relativeOnly?: boolean;
  /** When false, skips `IGNORED_NODE_FILE_SEGMENTS` rejection (used by project drawer/attachment reads). */
  enforceIgnored?: boolean;
  /** Return `undefined` on missing regular files instead of throwing 404 (used by batch candidate resolution). */
  returnUndefinedOnMissing?: boolean;
  /** Throw 400 `"Expected regular file"` when target is a directory/special file (used by `openProjectFile`). */
  throwOnNonRegular?: boolean;
  /** Use project-oriented error messages for backwards compatibility with `openProjectFile`. */
  projectErrorMessages?: boolean;
  /** Require `st.nlink === 1` (blocks hard-link aliases to sensitive files on the same filesystem). */
  requireSingleHardlink?: boolean;
  /** Require genuine raster image magic bytes on the open descriptor (used for outside-root raster previews). */
  requireRasterMagic?: boolean;
}

export interface OpenedScopedFile {
  fd: number;
  st: fs.Stats;
  absPath: string;
  relPath: string;
  root: string;
}

/**
 * Single authoritative fd-verified file opener for both node-level and project-level engines.
 * Holds the open descriptor with `O_NOFOLLOW | O_NONBLOCK`, validates lexical + realpath containment,
 * applies the unified symlink policy (project/worktree in-root non-sensitive symlinks allowed;
 * escaping/sensitive symlinks and kb/user_root symlinks blocked), and confirms `(dev, ino)` identity.
 */
export function openScopedFile(
  ctx: Pick<KernelContext, "dir"> & { memory?: { kbDir?: string | null } },
  rootInput: string,
  targetPath: string,
  opts: OpenScopedFileOptions & { returnUndefinedOnMissing?: false },
): OpenedScopedFile;
export function openScopedFile(
  ctx: Pick<KernelContext, "dir"> & { memory?: { kbDir?: string | null } },
  rootInput: string,
  targetPath: string,
  opts?: OpenScopedFileOptions,
): OpenedScopedFile | undefined;
export function openScopedFile(
  ctx: Pick<KernelContext, "dir"> & { memory?: { kbDir?: string | null } },
  rootInput: string,
  targetPath: string,
  opts: OpenScopedFileOptions = {},
): OpenedScopedFile | undefined {
  const outsideMsg = opts.projectErrorMessages ? "Outside project" : "文件不在指定只读范围内";
  const notFoundMsg = opts.projectErrorMessages ? "File not found" : "允许范围内未找到原文件";
  if (isWslPathNegativelyCached(rootInput)) {
    throw fileError(404, opts.projectErrorMessages ? "Project directory missing" : notFoundMsg, FILE_ERROR_CODES.NOT_FOUND);
  }
  let root: string;
  try {
    root = fs.realpathSync(rootInput);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw fileError(404, opts.projectErrorMessages ? "Project directory missing" : "允许范围内未找到原文件", FILE_ERROR_CODES.NOT_FOUND);
    }
    throw error;
  }
  const projectScoped = opts.projectScoped ?? (opts.scope === "project" || opts.scope === "worktree");
  const enforceIgnored = opts.enforceIgnored !== false;
  const checkSensitive = createSensitivePathChecker(ctx, root, { projectScoped });

  let lexical: string;
  if (opts.relativeOnly) {
    if (
      !targetPath ||
      targetPath.includes("\0") ||
      path.isAbsolute(targetPath) ||
      path.win32.isAbsolute(targetPath) ||
      targetPath.split(/[\\/]/).includes("..")
    ) {
      throw fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE);
    }
    lexical = path.join(root, targetPath);
  } else {
    lexical = targetPath;
  }

  if (checkSensitive(lexical)) throw sensitiveError();
  if (!inside(root, lexical)) throw fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE);
  if (enforceIgnored && isIgnoredNodeFilePath(path.relative(root, lexical))) throw sensitiveError();
  if (isWslPathNegativelyCached(lexical)) {
    if (opts.returnUndefinedOnMissing) return undefined;
    throw fileError(404, notFoundMsg, FILE_ERROR_CODES.NOT_FOUND);
  }

  // Symlink policy:
  // - project/worktree: allow symlinks whose real target stays inside the same root and is non-sensitive/non-ignored.
  // - kb/user_root: reject any symlink segment strictly under root.
  let linkCheck = lexical;
  while (linkCheck !== root && inside(root, linkCheck)) {
    const lst = fs.lstatSync(linkCheck, { throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) {
      if (!projectScoped) throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
      try {
        const linkReal = fs.realpathSync(linkCheck);
        if (!inside(root, linkReal)) throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
        if (checkSensitive(linkReal) || (enforceIgnored && isIgnoredNodeFilePath(path.relative(root, linkReal)))) {
          throw sensitiveError();
        }
      } catch (linkError) {
        const code = (linkError as { code?: string })?.code;
        if (code === FILE_ERROR_CODES.SENSITIVE_PATH || code === FILE_ERROR_CODES.OUTSIDE_SCOPE) throw linkError;
        if (missingFs(linkError)) throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
        throw linkError;
      }
    }
    const parent = path.dirname(linkCheck);
    if (parent === linkCheck) break;
    linkCheck = parent;
  }

  let target: string;
  try {
    if (!inside(root, fs.realpathSync(path.dirname(lexical)))) {
      throw fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE);
    }
    target = fs.realpathSync(lexical);
  } catch (error) {
    if ((error as { code?: string })?.code === FILE_ERROR_CODES.OUTSIDE_SCOPE) throw error;
    if (!missingFs(error)) throw error;
    let ancestor = lexical;
    while (ancestor !== root && inside(root, ancestor)) {
      const entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
      if (entry) {
        if (entry.isSymbolicLink() && !projectScoped) {
          throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
        }
        try {
          const real = fs.realpathSync(ancestor);
          if (!inside(root, real) || (enforceIgnored && isIgnoredNodeFilePath(path.relative(root, real)))) {
            throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
          }
        } catch (linkError) {
          if (missingFs(linkError)) throw opts.projectErrorMessages ? fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE) : sensitiveError();
          throw linkError;
        }
        break;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (opts.returnUndefinedOnMissing) return undefined;
    throw fileError(404, notFoundMsg, FILE_ERROR_CODES.NOT_FOUND);
  }

  if (!inside(root, target)) throw fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE);
  if (checkSensitive(target) || (enforceIgnored && isIgnoredNodeFilePath(path.relative(root, target)))) throw sensitiveError();
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd), checked = fs.realpathSync(lexical);
    if (fs.realpathSync(root) !== root || !inside(root, checked)) {
      throw fileError(403, outsideMsg, FILE_ERROR_CODES.OUTSIDE_SCOPE);
    }
    if (checkSensitive(checked) || (enforceIgnored && isIgnoredNodeFilePath(path.relative(root, checked)))) {
      throw sensitiveError();
    }
    const same = fs.statSync(checked);
    if (st.dev !== same.dev || st.ino !== same.ino) {
      throw opts.projectErrorMessages ? httpError(403, "File changed") : sensitiveError();
    }
    if (!st.isFile()) {
      if (opts.throwOnNonRegular) throw httpError(400, "Expected regular file");
      fs.closeSync(fd);
      return undefined;
    }
    if ((opts.requireSingleHardlink || opts.scope === "user_root") && st.nlink !== 1) {
      throw sensitiveError();
    }
    if (opts.requireRasterMagic && !hasValidRasterImageMagic(fd, path.extname(checked).toLowerCase())) {
      throw sensitiveError();
    }
    return { fd, st, absPath: checked, relPath: path.relative(root, checked).split(path.sep).join("/"), root };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Retain this descriptor through reads/streaming; re-opening the pathname loses the identity check. */
function safeOpen(
  ctx: Pick<KernelContext, "dir"> & { memory?: { kbDir?: string | null } },
  root: string,
  lexical: string,
  scope?: FileAccessScope,
  extra?: Pick<OpenScopedFileOptions, "requireSingleHardlink" | "requireRasterMagic">,
) {
  return openScopedFile(ctx, root, lexical, {
    scope,
    returnUndefinedOnMissing: true,
    enforceIgnored: true,
    ...extra,
  });
}

function matchInRoot(
  ctx: KernelContext,
  entry: RootEntry,
  file: string,
  extra?: Pick<OpenScopedFileOptions, "requireSingleHardlink" | "requireRasterMagic">,
): ResolvedFileMatch | undefined {
  if (isWslPathNegativelyCached(file)) return undefined;
  const absolute = path.isAbsolute(file) || path.win32.isAbsolute(file);
  let candidate = absolute ? path.resolve(file) : path.resolve(entry.root, file);
  if (isWslPathNegativelyCached(candidate)) return undefined;
  if (!inside(entry.root, candidate)) {
    if (!absolute) return undefined;
    if ((entry.scope === "user_root" || entry.scope === "kb") && hasUserSymlinkInChain(candidate)) {
      return undefined;
    }
    try { candidate = fs.realpathSync(candidate); }
    catch (error) { if (unavailableFs(error)) return undefined; throw error; }
    if (!inside(entry.root, candidate)) return undefined;
  }
  const opened = safeOpen(ctx, entry.root, candidate, entry.scope, extra);
  if (!opened) return undefined;
  try {
    return { relPath: opened.relPath, absPath: opened.absPath, nodePath: opened.absPath, scope: entry.scope,
      ...(entry.projectId ? { targetProjectId: entry.projectId } : {}),
      ...(entry.threadId ? { targetThreadId: entry.threadId } : {}),
      ...(entry.scope === "kb" ? { kbRelPath: opened.relPath } : {}),
      isMedia: isMediaStreamPath(opened.absPath), openableWithSystemApp: isSystemOpenSafePath(opened.absPath) };
  } finally { fs.closeSync(opened.fd); }
}

function scanBareName(ctx: KernelContext, entry: RootEntry, basename: string, budget: ScanBudget): { hits: ResolvedFileMatch[]; incomplete: boolean } {
  let cached = budget.bareCache.get(entry.root);
  if (!cached) {
    const byName = new Map<string, string[]>();
    let traversalIncomplete = false;
    const queue = [{ dir: entry.root, depth: 0 }];
    const sensOpts = { projectScoped: entry.scope === "project" || entry.scope === "worktree" };
    for (let i = 0; i < queue.length; i++) {
      if (budget.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES || performance.now() >= budget.deadline) {
        traversalIncomplete = true;
        break;
      }
      const current = queue[i];
      let handle: fs.Dir | undefined;
      try {
        const real = i === 0 ? entry.root : fs.realpathSync(current.dir);
        if (i > 0 && (!inside(entry.root, real) || isSensitivePath(ctx, real, entry.root, sensOpts))) continue;
        handle = fs.opendirSync(real);
        for (;;) {
          if (budget.visited >= MAX_FILE_RESOLVE_SCAN_ENTRIES || performance.now() >= budget.deadline) {
            traversalIncomplete = true;
            break;
          }
          const item = handle.readSync();
          if (!item) break;
          budget.visited++;
          if (isIgnoredNodeFilePath(item.name) || isSensitivePathSegment(item.name, sensOpts)) continue;
          if (item.isDirectory() && item.name.startsWith(".") && ![".syn", ".harness", ".agents"].includes(item.name)) continue;
          const file = path.join(real, item.name);
          if (item.isDirectory()) {
            if (current.depth + 1 < MAX_FILE_RESOLVE_SCAN_DEPTH) queue.push({ dir: file, depth: current.depth + 1 });
            else traversalIncomplete = true;
          } else if (budget.wantedBareNames.has(item.name) && (item.isFile() || item.isSymbolicLink())) {
            let bucket = byName.get(item.name);
            if (!bucket) {
              bucket = [];
              byName.set(item.name, bucket);
            }
            if (bucket.length <= MAX_FILE_RESOLVE_MATCHES) bucket.push(file);
          }
        }
      } catch (error) {
        if (!unavailableFs(error)) throw error;
        traversalIncomplete = true;
      } finally {
        handle?.closeSync();
      }
    }
    cached = { incomplete: traversalIncomplete, byName };
    budget.bareCache.set(entry.root, cached);
  }
  const bucket = cached.byName.get(basename) ?? [];
  let nameIncomplete = cached.incomplete;
  const hits: ResolvedFileMatch[] = [];
  for (const file of bucket) {
    try {
      const hit = matchInRoot(ctx, entry, file);
      if (hit && !hits.some((other) => other.absPath === hit.absPath)) hits.push(hit);
    } catch (error) {
      if (!unavailableFs(error) && (error as { status?: number }).status !== 403) throw error;
    }
    if (hits.length >= MAX_FILE_RESOLVE_MATCHES) {
      if (bucket.length > MAX_FILE_RESOLVE_MATCHES) nameIncomplete = true;
      break;
    }
  }
  return { hits, incomplete: nameIncomplete };
}

function localResult(ctx: KernelContext, relativeRoots: RootEntry[][], absoluteRoots: RootEntry[][], candidate: string, budget: ScanBudget): ResolvedCandidateResult {
  const ref = parseFileReference(candidate), clean = ref && localPath(ref.file);
  const result: ResolvedCandidateResult = { candidate, status: "missing", matches: [], line: ref?.line, column: ref?.column };
  const outside = (errorCode: string, errorDetail: string): ResolvedCandidateResult =>
    ({ ...result, status: "outside", errorKind: "preview_forbidden", errorCode, errorDetail });
  if (isSensitivePath(ctx, ref?.file ?? candidate, undefined, { projectScoped: true })) {
    return outside(FILE_ERROR_CODES.SENSITIVE_PATH, "出于安全考虑，不能访问密钥、凭据或内核数据目录");
  }
  if (!clean || !ref) return outside(FILE_ERROR_CODES.OUTSIDE_SCOPE, "文件路径格式无效或超出允许范围");
  if (isWslPathNegativelyCached(clean)) return outside(FILE_ERROR_CODES.OUTSIDE_SCOPE, "文件不在已登记项目、知识库或用户只读目录中");
  const absolute = path.isAbsolute(clean) || path.win32.isAbsolute(clean), bare = !absolute && !clean.includes("/") && !clean.includes("\\");
  let inTree = !absolute;
  const wslDrive = extractWslDrive(clean);
  const candidateGroups = absolute
    ? [...absoluteRoots, userRoots(Boolean(wslDrive), true, wslDrive).map((root): RootEntry => ({ root, scope: "user_root" }))]
    : relativeRoots;
  if (absolute && isLocalRasterImagePath(clean)) {
    // Compare against canonical roots without following user links into a project.
    const lexical = path.resolve(clean);
    const alias = [...OS_SYSTEM_ROOT_SYMLINKS].find(root => inside(root, lexical) && isSystemRootAlias(root));
    const comparable = alias ? path.join("/private", lexical) : lexical;
    const inAuthorizedRoot = candidateGroups.some(group => group.some(entry => inside(entry.root, comparable)));
    if (!inAuthorizedRoot && hasUserSymlinkInChain(lexical)) {
      return outside(FILE_ERROR_CODES.SENSITIVE_PATH, "路径包含受保护内容或符号链接逃逸");
    }
  }
  let candidateIncomplete = false;
  for (const group of candidateGroups) {
    const hits: ResolvedFileMatch[] = [];
    for (const entry of group) {
      if (entry.scope === "user_root" && !absolute) continue;
      inTree ||= inside(entry.root, path.resolve(clean));
      try {
        const scanned = bare
          ? scanBareName(ctx, entry, clean, budget)
          : { hits: [matchInRoot(ctx, entry, clean)].filter((hit): hit is ResolvedFileMatch => Boolean(hit)), incomplete: false };
        if (scanned.incomplete) candidateIncomplete = true;
        for (const hit of scanned.hits) if (!hits.some((other) => other.absPath === hit.absPath)) hits.push(hit);
        if (absolute && hits.length) break;
      } catch (error) {
        const rec = error as { code?: string; status?: number };
        if (rec.code === FILE_ERROR_CODES.SENSITIVE_PATH || rec.code === "ELOOP") {
          return outside(FILE_ERROR_CODES.SENSITIVE_PATH, "路径包含受保护内容或符号链接逃逸");
        }
        if (!unavailableFs(error)) throw error;
      }
    }
    if (hits.length) {
      const ambiguous = hits.length > 1 || (bare && candidateIncomplete);
      return { ...result, status: ambiguous ? "ambiguous" : "resolved", matches: hits.slice(0, MAX_FILE_RESOLVE_MATCHES),
        ...(ambiguous ? { errorKind: "ambiguous_location" } : {}), ...(bare && candidateIncomplete ? { incomplete: true } : {}) };
    }
  }
  if (absolute && isLocalRasterImagePath(clean)) {
    const raster = resolveLocalRasterImageEntry(ctx, clean);
    if (raster === "sensitive") return outside(FILE_ERROR_CODES.SENSITIVE_PATH, "路径包含受保护内容或符号链接逃逸");
    if (raster) {
      try {
        const hit = matchInRoot(ctx, raster.entry, raster.candidate, { requireSingleHardlink: true, requireRasterMagic: true });
        if (hit) return { ...result, status: "resolved", matches: [hit] };
      } catch (error) {
        const rec = error as { code?: string };
        if (rec.code === FILE_ERROR_CODES.SENSITIVE_PATH || rec.code === "ELOOP") {
          return outside(FILE_ERROR_CODES.SENSITIVE_PATH, "路径包含受保护内容或符号链接逃逸");
        }
        if (!unavailableFs(error)) throw error;
      }
    }
  }
  return { ...result, status: inTree ? "missing" : "outside", errorKind: inTree ? "missing_original" : "preview_forbidden",
    errorCode: inTree ? FILE_ERROR_CODES.NOT_FOUND : FILE_ERROR_CODES.OUTSIDE_SCOPE,
    errorDetail: inTree ? "允许范围内未找到原文件" : "文件不在已登记项目、知识库或用户只读目录中",
    ...(bare && candidateIncomplete ? { incomplete: true, errorKind: "ambiguous_location" } : {}) };
}

export function resolveLocalNodeFileCandidates(ctx: KernelContext, cwd: string, candidates: string[], owner?: Owner, stats = { visited: 0 }): ResolveResponse {
  ResolveFilesRequest.parse({ candidates });
  const wantedBareNames = new Set<string>();
  for (const candidate of candidates) {
    const ref = parseFileReference(candidate);
    const clean = ref && localPath(ref.file);
    if (clean && !path.isAbsolute(clean) && !path.win32.isAbsolute(clean) && !clean.includes("/") && !clean.includes("\\")) {
      wantedBareNames.add(clean);
    }
  }
  const budget: ScanBudget = {
    visited: 0,
    deadline: performance.now() + MAX_FILE_RESOLVE_SCAN_MS,
    incomplete: false,
    wantedBareNames,
    bareCache: new Map(),
  };
  const activeWslDrives = collectWslDrives(cwd ? [cwd, ...candidates] : candidates);
  const relativeRoots = orderedRoots(ctx, cwd, owner, false, activeWslDrives);
  const absoluteRoots = orderedRoots(ctx, cwd, owner, true, activeWslDrives);
  const results = candidates.map((candidate) => localResult(ctx, relativeRoots, absoluteRoots, candidate, budget));
  stats.visited = budget.visited;
  return { results };
}

function foreignPath(ctx: KernelContext, candidate: string): string | undefined {
  const file = parseFileReference(candidate)?.file ?? candidate;
  if (isWslUncPath(file)) return ctx.machine.osKind === "wsl" ? undefined : "wsl";
  if (/^[a-z]:\//i.test(file) && ctx.machine.osKind !== "win") return "win";
  if (/^\/Users\//.test(file) && ctx.machine.osKind !== "mac") return "mac";
  if (/^\/mnt\/[a-z]\//i.test(file)) {
    if (ctx.machine.osKind === "wsl") return "win";
    if (ctx.machine.osKind !== "win") return "wsl";
  }
  if (/^\/home\//.test(file) && ctx.machine.osKind !== "linux" && ctx.machine.osKind !== "wsl") return "linux";
  if (/^\/home\//.test(file) && ctx.machine.osKind === "win") return "wsl";
  return undefined;
}

type RemoteResult = { response?: ResolveResponse; offline?: boolean; detail?: string };
async function resolveRemote(ctx: KernelContext, node: ReturnType<KernelContext["nodeConfigs"]>[number], candidates: string[]): Promise<RemoteResult> {
  if (ctx.lastNodeStatus.find((entry) => entry.nodeId === node.nodeId)?.online === false) return { offline: true };
  const startedAt = Date.now();
  let stage = "fetch";
  try {
    const response = await getPeerBridge(ctx.dir).fetch(node, "/api/fs/files/resolve", {
      method: "POST", timeoutMs: 8000, skipIfBackedOff: true, body: JSON.stringify({ candidates, allowCrossNode: false }),
    });
    if (!response.ok) {
      console.warn(`[nodeFileLocator] cross-node resolve failed targetNode=${node.nodeId} stage=http_status status=${response.status} durationMs=${Date.now() - startedAt}`);
      return { offline: [502, 503, 504].includes(response.status), detail: "目标节点无法解析文件（HTTP " + response.status + "）" };
    }
    stage = "parse_response";
    const parsed = ResolveFilesResponse.safeParse(await response.json());
    if (!parsed.success) {
      console.warn(`[nodeFileLocator] cross-node resolve failed targetNode=${node.nodeId} stage=${stage} durationMs=${Date.now() - startedAt} detail=schema_mismatch`);
      return { detail: "目标节点返回的文件协议不兼容，请更新后重试" };
    }
    return { response: parsed.data };
  } catch (error) {
    console.warn(
      `[nodeFileLocator] cross-node resolve failed targetNode=${node.nodeId} stage=${stage} durationMs=${Date.now() - startedAt} error=${error instanceof Error ? error.message : String(error)}`,
    );
    return { offline: isPeerTransportFailure(error) || (error as { code?: string }).code === "PEER_BACKOFF",
      detail: "目标节点暂时无法完成文件解析，请检查节点连接与版本" };
  }
}

export async function resolveNodeFileCandidates(ctx: KernelContext, cwd: string, input: ResolveRequest, owner?: Owner): Promise<ResolveResponse> {
  const req = ResolveFilesRequest.parse(input);
  await warmWslRootsForPaths(cwd ? [cwd, ...req.candidates] : req.candidates);
  const local = resolveLocalNodeFileCandidates(ctx, cwd, req.candidates, owner);
  if (!req.allowCrossNode) return local;
  const localConfig = ctx.nodeConfigs().find((entry) => entry.isLocal);
  const sourceId = req.sourceMachineId && !isLocalNodeRef(req.sourceMachineId, { machineId: ctx.machine.machineId, nodeId: localConfig?.nodeId })
    ? req.sourceMachineId.trim()
    : undefined;
  const nodes = ctx.nodeConfigs().filter((entry) => !entry.isLocal);
  const pending = local.results.flatMap((result, index) => {
    const desiredOs = foreignPath(ctx, result.candidate);
    // A denial is final and must never be retried on another node.
    if (result.errorCode === FILE_ERROR_CODES.SENSITIVE_PATH || (!sourceId && !desiredOs) ||
        result.status === "resolved" || result.status === "ambiguous" || !parseFileReference(result.candidate)) return [];
    let targets: typeof nodes;
    if (sourceId) {
      const matched = resolvePeerNodeByIdentity(nodes, ctx.lastNodeStatus, sourceId);
      targets = matched ? [matched.node] : [];
    } else {
      targets = nodes.filter((entry) => {
        const status = ctx.lastNodeStatus.find((s) => s.nodeId === entry.nodeId);
        if (status?.online === false) return false;
        if (!status?.osKind) return true;
        return status.osKind === desiredOs
          || ((desiredOs === "win" || desiredOs === "linux") && status.osKind === "wsl")
          || (desiredOs === "wsl" && status.osKind === "win");
      });
    }
    return [{ result, index, targets }];
  });
  // One bounded, read-only request per paired node for the whole candidate batch.
  const batches = await Promise.all(nodes.map(async (node) => {
    const items = pending.filter((item) => item.targets.includes(node));
    return { node, items, remote: items.length ? await resolveRemote(ctx, node, items.map((item) => item.result.candidate)) : undefined };
  }));
  for (const { result, index, targets } of pending) {
    const hits: ResolvedFileMatch[] = [];
    let offline = targets.length === 0, incomplete = false, ambiguous = false;
    let detail: string | undefined, remoteFailure: ResolvedCandidateResult | undefined;
    for (const target of targets) {
      const batch = batches.find((item) => item.node === target)!, remote = batch.remote!;
      offline ||= Boolean(remote.offline);
      detail ??= remote.detail;
      const found = remote.response?.results[batch.items.findIndex((item) => item.index === index)];
      if (!found || found.candidate !== result.candidate) continue;
      if (found.status === "resolved" || found.status === "ambiguous") {
        hits.push(...found.matches.map((match) => ({ ...match, nodePath: match.nodePath ?? match.absPath, targetNodeId: target.nodeId })));
        incomplete ||= Boolean(found.incomplete);
        ambiguous ||= found.status === "ambiguous";
      } else if (!remoteFailure || found.errorCode === FILE_ERROR_CODES.SENSITIVE_PATH) remoteFailure = found;
    }
    ambiguous ||= hits.length > 1 || incomplete;
    if (hits.length) local.results[index] = { ...result, status: ambiguous ? "ambiguous" : "resolved", matches: hits.slice(0, MAX_FILE_RESOLVE_MATCHES),
      incomplete: incomplete || undefined, errorKind: ambiguous ? "ambiguous_location" : undefined, errorCode: undefined, errorDetail: undefined };
    else if (remoteFailure) local.results[index] = remoteFailure;
    else Object.assign(result, { errorKind: offline ? "node_offline" : "preview_forbidden", errorCode: FILE_ERROR_CODES.CROSS_NODE_MISMATCH,
      errorDetail: offline ? "目标节点当前离线或未连接，请重新连接来源节点后重试" : detail ?? "无法确认来源节点上的文件位置" });
  }
  return local;
}

function scopeRoots(ctx: KernelContext, scope: FileAccessScope, owner: Owner, targetPath?: string): RootEntry[] {
  if (scope === "kb") { const root = resolveNodeKbRoot(ctx); return root ? [{ root, scope }] : []; }
  if (scope === "user_root") {
    const wslDrive = extractWslDrive(targetPath);
    return userRoots(true, true, wslDrive).map((root) => ({ root, scope }));
  }
  const activeWslDrives = targetPath ? collectWslDrives([targetPath]) : undefined;
  return projectRoots(ctx, { projectId: owner.projectId, threadId: owner.threadId, ...(activeWslDrives ? { activeWslDrives } : {}) })
    .filter((entry) => entry.scope === scope);
}

export function openNodeFile(ctx: KernelContext, req: NodeFileOpenRequest) {
  const projectScoped = req.scope === "project" || req.scope === "worktree";
  if (isSensitivePath(ctx, req.path, undefined, { projectScoped })) throw sensitiveError();
  const parsed = parseFileReference(req.path), ref = parsed && localPath(parsed.file);
  if (!ref) throw fileError(403, "文件路径格式无效或越界", FILE_ERROR_CODES.OUTSIDE_SCOPE);
  const roots = scopeRoots(ctx, req.scope, req, req.path), absolute = path.isAbsolute(ref) || path.win32.isAbsolute(ref);
  let inTree = !absolute;
  if (!isWslPathNegativelyCached(ref)) {
    for (const entry of roots) {
      const candidate = absolute ? path.resolve(ref) : path.resolve(entry.root, ref);
      if (!inside(entry.root, candidate)) continue;
      inTree = true;
      const opened = safeOpen(ctx, entry.root, candidate, entry.scope);
      if (opened) return { ...opened, root: entry.root, scope: entry.scope };
    }
    if (req.scope === "user_root" && absolute && isLocalRasterImagePath(ref)) {
      const raster = resolveLocalRasterImageEntry(ctx, ref);
      if (raster === "sensitive") throw sensitiveError();
      if (raster) {
        const opened = safeOpen(ctx, raster.entry.root, raster.candidate, "user_root", { requireSingleHardlink: true, requireRasterMagic: true });
        if (opened) return { ...opened, root: raster.entry.root, scope: "user_root" as const };
      }
    }
  }
  throw fileError(inTree || !roots.length ? 404 : 403, inTree || !roots.length ? "允许范围内未找到原文件" : "文件不在指定只读范围内",
    inTree || !roots.length ? FILE_ERROR_CODES.NOT_FOUND : FILE_ERROR_CODES.OUTSIDE_SCOPE);
}

export function nodeFileVersion(st: fs.Stats) {
  return createHash("sha256").update([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":")).digest("hex");
}

export const FILE_PREVIEW_FORMATS: Record<string, [ExtendedFilePreviewResponse["kind"], string]> = {
  md: ["markdown", "text/markdown"], mdx: ["markdown", "text/markdown"], pdf: ["pdf", "application/pdf"],
  png: ["image", "image/png"], jpg: ["image", "image/jpeg"], jpeg: ["image", "image/jpeg"], gif: ["image", "image/gif"],
  webp: ["image", "image/webp"], svg: ["image", "image/svg+xml"], avif: ["image", "image/avif"], bmp: ["image", "image/bmp"], ico: ["image", "image/x-icon"],
  mp4: ["video", "video/mp4"], m4v: ["video", "video/mp4"], mov: ["video", "video/quicktime"], webm: ["video", "video/webm"],
  mp3: ["binary", "audio/mpeg"], wav: ["binary", "audio/wav"], ogg: ["binary", "audio/ogg"], m4a: ["binary", "audio/mp4"],
  flac: ["binary", "audio/flac"], aac: ["binary", "audio/aac"], csv: ["text", "text/csv"], json: ["text", "application/json"],
  html: ["text", "text/html"], htm: ["text", "text/html"], xml: ["text", "application/xml"],
  xlsx: ["binary", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], xls: ["binary", "application/vnd.ms-excel"],
  docx: ["binary", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], zip: ["binary", "application/zip"],
};

export function assertOpenFileUnchanged(
  opened: { fd: number; st: fs.Stats; absPath: string; root: string },
  version = nodeFileVersion(opened.st),
) {
  const checked = fs.realpathSync(opened.absPath);
  if (!inside(opened.root, checked) || nodeFileVersion(fs.fstatSync(opened.fd)) !== version || nodeFileVersion(fs.statSync(checked)) !== version)
    throw httpError(409, "来源文件已变化，请重新打开后复制");
}

function readBytes(fd: number, size: number, offset = 0) {
  const bytes = Buffer.alloc(size);
  for (let read = 0; read < size;) {
    const count = fs.readSync(fd, bytes, read, size - read, offset + read);
    if (!count) throw httpError(409, "来源文件已变化，请重新打开后复制");
    read += count;
  }
  return bytes;
}

export function readNodeFilePreview(ctx: KernelContext, scope: FileAccessScope, nodePath: string) {
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    const known = FILE_PREVIEW_FORMATS[path.extname(opened.absPath).slice(1).toLowerCase()];
    const bytes = readBytes(opened.fd, !known || ["text", "markdown"].includes(known[0]) ? Math.min(opened.st.size, 2 * 1024 * 1024) : 0);
    let format = known;
    if (!format) {
      let binary = bytes.includes(0);
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytes.length < opened.st.size }); }
      catch { binary = true; }
      format = binary ? ["binary", "application/octet-stream"] : ["text", "text/plain"];
    }
    assertOpenFileUnchanged(opened);
    const [kind, mimeType] = format, isText = kind === "text" || kind === "markdown";
    const preview: ExtendedFilePreviewResponse & { absPath: string; nodePath: string } = {
      kind, mimeType, relPath: opened.relPath, absPath: opened.absPath, nodePath: opened.absPath, scope, sizeBytes: opened.st.size,
      fileVersion: nodeFileVersion(opened.st), truncated: isText && bytes.length < opened.st.size,
      ...(isText ? { contentText: bytes.toString("utf8") } : { downloadUrl: "/api/fs/files/raw?" + new URLSearchParams({ scope, path: opened.absPath }) }),
    };
    return { preview, absPath: opened.absPath, root: opened.root };
  } finally { fs.closeSync(opened.fd); }
}

export function readNodeFileRaw(ctx: KernelContext, scope: FileAccessScope, nodePath: string) {
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    if (opened.st.size > MAX_RAW_PREVIEW_BYTES) throw httpError(413, "文件超过 32 MiB，请使用分片读取");
    const bytes = readBytes(opened.fd, opened.st.size);
    assertOpenFileUnchanged(opened);
    const mimeType = FILE_PREVIEW_FORMATS[path.extname(opened.absPath).slice(1).toLowerCase()]?.[1] ?? "application/octet-stream";
    return { bytes, mimeType, fileVersion: nodeFileVersion(opened.st), absPath: opened.absPath };
  } finally { fs.closeSync(opened.fd); }
}

export function readOpenedFileChunk(
  opened: Pick<OpenedScopedFile, "fd" | "st" | "absPath" | "root">,
  offset: number,
  version: string | null,
) {
  if (!version || !Number.isSafeInteger(offset) || offset < 0) throw httpError(400, "无效的复制位置");
  if (nodeFileVersion(opened.st) !== version || offset > opened.st.size) throw httpError(409, "来源文件已变化，请重新打开后复制");
  const bytes = readBytes(opened.fd, Math.min(FILE_CHUNK_BYTES, opened.st.size - offset), offset);
  assertOpenFileUnchanged(opened, version);
  return { bytes, transferCap: version };
}

export function readNodeFileChunk(ctx: KernelContext, scope: FileAccessScope, nodePath: string, offset: number, version: string | null) {
  if (!version || !Number.isSafeInteger(offset) || offset < 0) throw httpError(400, "无效的复制位置");
  const opened = openNodeFile(ctx, { scope, path: nodePath });
  try {
    return readOpenedFileChunk(opened, offset, version);
  } finally { fs.closeSync(opened.fd); }
}
