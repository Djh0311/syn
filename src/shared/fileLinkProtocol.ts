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
export const FILE_ERROR_CODES = {
  OUTSIDE_SCOPE: "FILE_OUTSIDE_SCOPE",
  NOT_FOUND: "FILE_NOT_FOUND",
  WORKTREE_UNAVAILABLE: "WORKTREE_UNAVAILABLE",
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
  "mp3", "wav", "ogg", "m4a", "flac", "aac", "odt", "ods", "odp", "avif", "bmp", "heic",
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

// Preserve the candidate as the lookup key while parsing its local path once.
export function parseFileReference(value: string) {
  // Remove URI parameters before interpreting :line or #L, without decoding a literal path twice.
  let file = value.replace(/\?[^#]*/, "");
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
  if (/^file:/i.test(file)) {
    if (!/^file:\/\/\/(?!\/)/i.test(file) || /[?#\\]/.test(file)) return;
    try { file = decodeURIComponent(file.slice(7)).replace(/^\/([a-z]:\/)/i, "$1"); } catch { return; }
  }
  file = file.replaceAll("\\", "/");
  if (!file || /[\x00-\x1f]/.test(file) || /^(?:[a-z]:)?\/\//i.test(file) || file === "~/" ||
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
});
export type ResolvedFileMatch = z.infer<typeof ResolvedFileMatch>;

export const ResolvedCandidateResult = z.object({
  candidate: z.string(),
  status: z.enum(["resolved", "ambiguous", "outside", "missing"]),
  errorKind: MessageFileErrorKind.optional(),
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
});
export type ExtendedFilePreviewResponse = z.infer<typeof ExtendedFilePreviewResponse>;
