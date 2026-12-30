import { z } from "zod";
import { FilePreviewResponse } from "./protocol";

export const FILE_CHUNK_BYTES = 1024 * 1024;
export const MAX_RAW_PREVIEW_BYTES = 32 * 1024 * 1024;
export const MAX_FILE_RESOLVE_CANDIDATES = 80;
export const MAX_FILE_RESOLVE_MATCHES = 5;
export const MAX_FILE_RESOLVE_SCAN_ENTRIES = 20_000;
export const MAX_FILE_RESOLVE_SCAN_DEPTH = 8;
export const MAX_FILE_RESOLVE_SCAN_MS = 1_500;
export const MEDIA_TOKEN_MAX_TTL_MS = 10 * 60 * 1000;

export const MessageFileErrorKind = z.enum(["missing_original", "node_offline", "ambiguous_location", "preview_forbidden"]);
export type MessageFileErrorKind = z.infer<typeof MessageFileErrorKind>;
export const FileAccessScope = z.enum(["project", "worktree", "kb", "user_root"]);
export type FileAccessScope = z.infer<typeof FileAccessScope>;
export const FILE_ERROR_CODES = {
  OUTSIDE_SCOPE: "FILE_OUTSIDE_SCOPE",
  SENSITIVE_PATH: "FILE_SENSITIVE_PATH",
  NOT_FOUND: "FILE_NOT_FOUND",
  WORKTREE_UNAVAILABLE: "WORKTREE_UNAVAILABLE",
  CROSS_NODE_MISMATCH: "FILE_CROSS_NODE_MISMATCH",
} as const;

export const FILE_LINK_CANDIDATE_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "webm",
  "m4v",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "pdf",
  "md",
  "txt",
  "json",
  "csv",
  "yaml",
  "yml",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "html",
  "css",
  "sh", "jsonl", "sql", "cjs", "mjs", "toml", "log",
  "mdx", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "rtf", "epub", "xml",
  "conf", "cfg", "ini", "env", "plist", "service", "timer", "bat", "ps1", "cmd",
  "go", "rs", "java", "swift", "c", "cpp", "h", "hpp", "scss", "less", "vue", "svelte",
  "lock", "diff", "patch", "htm", "zip", "rar", "tar", "gz", "tgz", "7z", "bz2", "xz",
  "mp3", "wav", "ogg", "m4a", "flac", "aac", "odt", "ods", "odp", "avif", "bmp", "heic", "ico",
]);

export const MEDIA_STREAM_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "webm",
  "m4v",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "aac",
]);

export const SYSTEM_OPEN_SAFE_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "webm",
  "m4v",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "pdf",
]);

export function windowsPathToWsl(value: string): string {
  const match = /^([a-z]):[\\/](.*)$/i.exec(value);
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll("\\", "/")}` : value.replaceAll("\\", "/");
}

export function wslPathToWindows(value: string): string {
  const match = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(value.replaceAll("\\", "/"));
  return match ? `${match[1].toUpperCase()}:\\${(match[2] ?? "").replaceAll("/", "\\")}` : value;
}

export const WSL_UNC_PATH_RE = /^(?:\\\\|\/\/)(wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;

export function isWslUncPath(value: string): boolean {
  return WSL_UNC_PATH_RE.test(value.trim());
}

export function wslUncToLinuxPath(value: string, wslDistroName?: string): string | undefined {
  const match = WSL_UNC_PATH_RE.exec(value.trim());
  if (!match) return undefined;
  const distro = match[2]!;
  if (wslDistroName && distro.toLowerCase() !== wslDistroName.toLowerCase()) return undefined;
  const rest = (match[3] ?? "").replaceAll("\\", "/").replace(/^\/+/, "");
  return rest ? `/${rest}` : "/";
}

export function normalizeFilePath(
  value: string,
  options: { platform?: string; home?: string; wslDistroName?: string } = {},
): string | undefined {
  let file = value.trim();
  if (/^file:/i.test(file)) {
    let tail = file.replace(/^file:/i, "").replaceAll("\\", "/");
    if (tail.startsWith("//")) {
      tail = tail.slice(2);
      if (/^(?:wsl\.localhost|wsl\$)\//i.test(tail)) {
        try { file = decodeURIComponent(`//${tail}`); } catch { return undefined; }
        file = file.replace(/^(?:\/\/)+/, "//");
      } else {
        if (!tail.startsWith("/") && !/^localhost\//i.test(tail) && !/^[a-z]:\//i.test(tail)) return undefined;
        if (/^localhost\//i.test(tail)) tail = tail.replace(/^localhost/i, "");
        tail = tail.replace(/^\/+/, "/");
        try { file = decodeURIComponent(tail); } catch { return undefined; }
        file = file.replace(/^\/([a-z]:[\/])/i, "$1").replace(/\/{2,}/g, "/");
      }
    } else {
      tail = tail.replace(/^\/+/, "/");
      try { file = decodeURIComponent(tail); } catch { return undefined; }
      file = file.replace(/^\/([a-z]:[\/])/i, "$1").replace(/\/{2,}/g, "/");
    }
  }
  const uncMatch = WSL_UNC_PATH_RE.exec(file);
  if (uncMatch) {
    const [, host, distro, restRaw = ""] = uncMatch;
    if (options.platform === "wsl") {
      return wslUncToLinuxPath(file, options.wslDistroName);
    }
    if (options.platform === "win32") {
      const restWin = restRaw.replaceAll("/", "\\").replace(/^\\+/, "");
      return restWin ? `\\\\${host}\\${distro}\\${restWin}` : `\\\\${host}\\${distro}`;
    }
    const restPosix = restRaw.replaceAll("\\", "/").replace(/^\/+/, "");
    return restPosix ? `//${host}/${distro}/${restPosix}` : `//${host}/${distro}`;
  }
  file = file.replaceAll("\\", "/");
  if (file.startsWith("~/") && options.home) file = `${options.home.replaceAll("\\", "/").replace(/\/$/, "")}/${file.slice(2)}`;
  if ((options.platform === "wsl" || options.platform === "linux") && /^([a-z]):\//i.test(file)) {
    if (options.platform === "wsl") file = windowsPathToWsl(file);
  }
  if (options.platform === "win32") file = wslPathToWindows(file);
  return file;
}

// Preserve the candidate as the lookup key while parsing its local path once.
export function parseFileReference(value: string) {
  // Remove URI parameters before interpreting :line or #L, without decoding a literal path twice.
  let file = value.trim().replace(/\?[^#]*/, "");
  const suffix = /(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::(\d+))?)$/.exec(file);
  if (suffix) {
    file = file.slice(0, suffix.index);
  } else {
    const hashIdx = file.indexOf("#");
    if (hashIdx > 0) {
      const beforeHash = file.slice(0, hashIdx);
      const afterHash = file.slice(hashIdx + 1);
      if (!/[\\/]/.test(afterHash) && (/^file:/i.test(beforeHash) || Boolean(extOfPath(beforeHash)))) {
        file = beforeHash;
      }
    }
  }
  const normalized = normalizeFilePath(file);
  if (!normalized) return;
  file = normalized;
  const isWslUnc = isWslUncPath(file);
  if (!file || /[\x00-\x1f]/.test(file) || (!isWslUnc && /^(?:[a-z]:)?\/\//i.test(file)) || file === "~/" ||
      file.split("/").includes("..") || file.replace(/^[a-z]:\//i, "").includes(":")) return;
  const line = Number(suffix?.[1] ?? suffix?.[3]);
  const endLine = Number(suffix?.[2]);
  const column = Number(suffix?.[4]);
  return {
    file,
    line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
    ...(Number.isSafeInteger(endLine) && endLine > 0 ? { endLine } : {}),
    column: Number.isSafeInteger(column) && column > 0 ? column : undefined,
  };
}

export function extOfPath(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isMediaStreamPath(filePath: string): boolean {
  return MEDIA_STREAM_EXTENSIONS.has(extOfPath(filePath));
}

export function isSystemOpenSafePath(filePath: string): boolean {
  return SYSTEM_OPEN_SAFE_EXTENSIONS.has(extOfPath(filePath));
}

export const ResolveFilesRequest = z.object({
  candidates: z.array(z.string().min(1).max(1024)).max(MAX_FILE_RESOLVE_CANDIDATES),
  threadId: z.string().min(1).max(200).optional(),
  sourceMachineId: z.string().min(1).max(128).optional(),
  allowCrossNode: z.boolean().optional(),
});
export type ResolveFilesRequest = z.infer<typeof ResolveFilesRequest>;

export const ResolvedFileMatch = z.object({
  relPath: z.string().min(1),
  absPath: z.string().min(1),
  isMedia: z.boolean().optional(),
  openableWithSystemApp: z.boolean().optional(),
  targetProjectId: z.string().min(1).optional(),
  targetThreadId: z.string().min(1).optional(),
  kbRelPath: z.string().min(1).optional(),
  scope: FileAccessScope.optional(),
  targetNodeId: z.string().min(1).optional(),
  targetMachineId: z.string().min(1).optional(),
  nodePath: z.string().min(1).optional(),
});
export type ResolvedFileMatch = z.infer<typeof ResolvedFileMatch>;

export const ResolvedCandidateResult = z.object({
  candidate: z.string(),
  status: z.enum(["resolved", "ambiguous", "outside", "missing"]),
  errorKind: MessageFileErrorKind.optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
  incomplete: z.boolean().optional(),
  matches: z.array(ResolvedFileMatch).max(MAX_FILE_RESOLVE_MATCHES),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
});
export type ResolvedCandidateResult = z.infer<typeof ResolvedCandidateResult>;

export const ResolveFilesResponse = z.object({
  results: z.array(ResolvedCandidateResult),
});
export type ResolveFilesResponse = z.infer<typeof ResolveFilesResponse>;

export const ExtendedFilePreviewResponse = FilePreviewResponse.extend({
  fileVersion: z.string().optional(),
  mediaStreamUrl: z.string().optional(),
  absPath: z.string().optional(),
  scope: FileAccessScope.optional(),
  nodePath: z.string().optional(),
});
export type ExtendedFilePreviewResponse = z.infer<typeof ExtendedFilePreviewResponse>;
