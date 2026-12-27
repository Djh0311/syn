import fs from "node:fs";
import path from "node:path";
import { isAttachmentDirectoryOrFile } from "../attachmentPaths";
import {
  createProjectToolsPathMatcher,
  isDefaultProjectToolsDocRelPath,
  isManagedProjectToolDocRelPath,
} from "./projectHarnessTools";

const CLOSEOUT_EXCLUDED_EXACT = new Set(["AGENTS.md", "CLAUDE.md"]);
const CLOSEOUT_EXCLUDED_DIRS = ["docs", ".harness", ".agents", ".claude", ".codex", ".syn"] as const;
const FS_EXPECTED_ERROR_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "EINVAL"]);

function isExpectedFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && FS_EXPECTED_ERROR_CODES.has(code);
}

function isInsideOrEqual(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function lstatSafe(absPath: string): fs.Stats | null | "invalid" {
  try {
    return fs.lstatSync(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    if (isExpectedFsError(err)) return "invalid";
    throw err;
  }
}

export function normalizeRepoRelPath(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");
  if (!stripped || stripped === ".") return "";
  const normalized = path.posix.normalize(stripped).replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

export function isHarnessDocPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return false;
  const norm = normalizeRepoRelPath(relPath);
  return norm === "docs/harness" || norm.startsWith("docs/harness/");
}

export interface HarnessInternalPathCheck {
  ok: boolean;
  relToHarnessPosix: string;
  leafStat: fs.Stats | null;
}

/**
 * Low-level containment & symlink-chain check inside `<projectCwd>/docs/harness/`.
 * Intended for internal kernel infrastructure (e.g. `.plan-write.lock` or template directories).
 * Restricted agent turns MUST use `isStrictHarnessDocsWriteTarget` (Markdown-only & prototype-protected).
 */
export function checkStrictHarnessDocsInternalPath(
  projectCwd: string,
  targetPath: string,
): HarnessInternalPathCheck {
  const fail: HarnessInternalPathCheck = { ok: false, relToHarnessPosix: "", leafStat: null };
  if (!projectCwd || !targetPath || projectCwd.includes("\0") || targetPath.includes("\0")) return fail;
  const trimmedTarget = targetPath.trim();
  if (!trimmedTarget) return fail;

  const resolvedProjectCwd = path.resolve(projectCwd);
  let realProjectRoot: string;
  try {
    realProjectRoot = fs.realpathSync(resolvedProjectCwd);
    if (!fs.statSync(realProjectRoot).isDirectory()) return fail;
  } catch (err) {
    if (isExpectedFsError(err)) return fail;
    throw err;
  }

  const normalizedInput = trimmedTarget.replace(/\\/g, "/");
  let candidateAbs: string;
  if (path.isAbsolute(normalizedInput) || path.isAbsolute(trimmedTarget)) {
    const rawAbs = path.resolve(normalizedInput);
    if (isInsideOrEqual(realProjectRoot, rawAbs)) {
      candidateAbs = rawAbs;
    } else if (isInsideOrEqual(resolvedProjectCwd, rawAbs)) {
      candidateAbs = path.resolve(realProjectRoot, path.relative(resolvedProjectCwd, rawAbs));
    } else {
      return fail;
    }
  } else {
    candidateAbs = path.resolve(realProjectRoot, normalizedInput);
  }

  const harnessRootAbs = path.join(realProjectRoot, "docs", "harness");
  if (!isStrictlyInside(harnessRootAbs, candidateAbs)) return fail;

  const relToHarness = path.relative(harnessRootAbs, candidateAbs);
  const innerSegments = relToHarness.split(path.sep).filter(Boolean);
  const relToHarnessPosix = innerSegments.join("/");

  // Verify `docs` and `docs/harness` cannot be symlinks or non-directories when present.
  let cur = realProjectRoot;
  for (const prefixSeg of ["docs", "harness"]) {
    cur = path.join(cur, prefixSeg);
    const stat = lstatSafe(cur);
    if (stat === null) return { ok: true, relToHarnessPosix, leafStat: null };
    if (stat === "invalid") return fail;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return fail;
  }

  let leafStat: fs.Stats | null = null;
  for (let i = 0; i < innerSegments.length; i++) {
    const isLeaf = i === innerSegments.length - 1;
    cur = path.join(cur, innerSegments[i]!);
    const stat = lstatSafe(cur);
    if (stat === null) return { ok: true, relToHarnessPosix, leafStat: null };
    if (stat === "invalid") return fail;

    if (stat.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(cur);
      } catch (err) {
        if (isExpectedFsError(err)) return fail;
        throw err;
      }
      if (isLeaf) {
        if (!isStrictlyInside(harnessRootAbs, realTarget)) return fail;
        try {
          leafStat = fs.statSync(realTarget);
        } catch (err) {
          if (isExpectedFsError(err)) return fail;
          throw err;
        }
      } else {
        if (!isInsideOrEqual(harnessRootAbs, realTarget)) return fail;
        try {
          if (!fs.statSync(realTarget).isDirectory()) return fail;
        } catch (err) {
          if (isExpectedFsError(err)) return fail;
          throw err;
        }
      }
    } else if (!isLeaf && !stat.isDirectory()) {
      return fail;
    } else if (isLeaf) {
      leafStat = stat;
    }
  }

  return { ok: true, relToHarnessPosix, leafStat };
}

function isProtectedHarnessArtifactPath(relToHarnessPosix: string): boolean {
  const segments = relToHarnessPosix
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  if (segments.length === 0) return true;
  if (
    segments[0] === "next" &&
    segments.length >= 2 &&
    (segments[1]!.startsWith("prototypes") || segments[1]!.startsWith("screenshots"))
  ) {
    return true;
  }
  for (const seg of segments) {
    if (
      seg === "prototypes" ||
      seg.startsWith("prototypes-") ||
      seg.startsWith("prototypes_") ||
      seg === "screenshots" ||
      seg.startsWith("screenshots-") ||
      seg.startsWith("screenshots_")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strict write target check for restricted harness doc alignment / closeout turns:
 * - Must stay strictly inside `<projectCwd>/docs/harness/` without symlink escape
 * - Must be a Markdown `.md` file (rejects `.html`, `.json`, scripts, lockfiles, directories)
 * - Explicitly forbids `docs/harness/next/prototypes*` and `docs/harness/next/screenshots*`.
 */
export function isStrictHarnessDocsWriteTarget(projectCwd: string, targetPath: string): boolean {
  const checked = checkStrictHarnessDocsInternalPath(projectCwd, targetPath);
  if (!checked.ok || !checked.relToHarnessPosix) return false;
  if (checked.leafStat && checked.leafStat.isDirectory()) return false;
  const relLower = checked.relToHarnessPosix.toLowerCase();
  if (!relLower.endsWith(".md")) return false;
  if (isProtectedHarnessArtifactPath(relLower)) return false;
  return true;
}

export function createVerifyFingerprintNonBusinessMatcher(
  projectCwd?: string,
  dataDir?: string,
  projectId?: string,
): (relPath: string) => boolean {
  const isManagedDoc = createProjectToolsPathMatcher(projectCwd, dataDir, projectId);
  return (relPath: string) => {
    if (!relPath || relPath.includes("\0")) return false;
    const norm = normalizeRepoRelPath(relPath);
    if (!norm) return false;
    if (norm === ".syn/tools.json") return true;
    if (isManagedDoc(norm)) return true;
    return isAttachmentDirectoryOrFile(norm) || norm === "docs" || norm.startsWith("docs/");
  };
}

export function isNonBusinessForVerifyFingerprint(
  relPath: string,
  projectCwd?: string,
  dataDir?: string,
  projectId?: string,
): boolean {
  if (!relPath || relPath.includes("\0")) return false;
  const norm = normalizeRepoRelPath(relPath);
  if (!norm) return false;
  if (norm === ".syn/tools.json") return true;
  if (projectCwd) {
    if (isManagedProjectToolDocRelPath(projectCwd, norm, dataDir, projectId)) return true;
  } else if (isDefaultProjectToolsDocRelPath(norm)) {
    return true;
  }
  return isAttachmentDirectoryOrFile(norm) || norm === "docs" || norm.startsWith("docs/");
}

export function isBusinessFileForCloseout(
  relPath: string,
  projectCwd?: string,
  dataDir?: string,
  projectId?: string,
): boolean {
  if (!relPath || relPath.includes("\0")) return false;
  const norm = normalizeRepoRelPath(relPath);
  if (!norm) return false;
  if (isAttachmentDirectoryOrFile(norm)) return false;
  if (norm === ".syn/tools.json") return false;
  if (projectCwd) {
    if (isManagedProjectToolDocRelPath(projectCwd, norm, dataDir, projectId)) return false;
  } else if (isDefaultProjectToolsDocRelPath(norm)) {
    return false;
  }
  if (CLOSEOUT_EXCLUDED_EXACT.has(norm)) return false;
  for (const dir of CLOSEOUT_EXCLUDED_DIRS) {
    if (norm === dir || norm.startsWith(`${dir}/`)) return false;
  }
  return true;
}
