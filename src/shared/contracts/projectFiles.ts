import { z } from "zod";

export const ProjectFileSearchHit = z.object({
  relPath: z.string(),
  name: z.string(),
  dir: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  score: z.number(),
});
export type ProjectFileSearchHit = z.infer<typeof ProjectFileSearchHit>;

export const ProjectFileSearchResponse = z.object({
  query: z.string(),
  truncated: z.boolean(),
  matches: z.array(ProjectFileSearchHit),
});
export type ProjectFileSearchResponse = z.infer<typeof ProjectFileSearchResponse>;

export const GitChangedFileStatus = z.enum(["M", "A", "D", "R", "C", "U", "?"]);
export type GitChangedFileStatus = z.infer<typeof GitChangedFileStatus>;

export const GitChangedFileEntry = z.object({
  relPath: z.string(),
  origPath: z.string().optional(),
  status: GitChangedFileStatus,
  staged: z.boolean(),
  unstaged: z.boolean(),
  untracked: z.boolean().optional(),
});
export type GitChangedFileEntry = z.infer<typeof GitChangedFileEntry>;

export const ProjectGitStatusResponse = z.object({
  isGitRepo: z.boolean(),
  cwd: z.string(),
  branch: z.string().optional(),
  headCommittedAt: z.string().optional(),
  truncated: z.boolean(),
  files: z.array(GitChangedFileEntry),
});
export type ProjectGitStatusResponse = z.infer<typeof ProjectGitStatusResponse>;

export const ProjectFileMutateRequest = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("create_file"),
    dirRelPath: z.string().default(""),
    name: z.string().min(1).max(255),
    threadId: z.string().optional(),
  }),
  z.object({
    op: z.literal("create_dir"),
    dirRelPath: z.string().default(""),
    name: z.string().min(1).max(255),
    threadId: z.string().optional(),
  }),
  z.object({
    op: z.literal("rename"),
    relPath: z.string().min(1),
    newName: z.string().min(1).max(255),
    threadId: z.string().optional(),
  }),
  z.object({
    op: z.literal("trash"),
    relPath: z.string().min(1),
    allowPermanent: z.boolean().optional(),
    threadId: z.string().optional(),
  }),
  z.object({
    op: z.literal("paste"),
    sourceAbsPaths: z.array(z.string().min(1)).min(1).max(64),
    targetDirRelPath: z.string().default(""),
    threadId: z.string().optional(),
  }),
]);
export type ProjectFileMutateRequest = z.infer<typeof ProjectFileMutateRequest>;

export const ProjectFileMutateResponse = z.object({
  ok: z.boolean(),
  op: z.enum(["create_file", "create_dir", "rename", "trash", "paste"]),
  relPath: z.string().optional(),
  relPaths: z.array(z.string()).optional(),
  absPath: z.string().optional(),
  trashedVia: z.enum(["os_trash", "permanent"]).optional(),
  requiresPermanentConfirm: z.boolean().optional(),
  reason: z.string().optional(),
});
export type ProjectFileMutateResponse = z.infer<typeof ProjectFileMutateResponse>;
