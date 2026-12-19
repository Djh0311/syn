import fs from "node:fs";
import path from "node:path";
import {
  InspectHarnessDirRequestSchema,
  type HarnessRecognitionState,
  type HarnessTemplate,
  type HarnessTemplateDiffPreview,
  type HarnessTemplateItem,
  type InspectHarnessDirRequest,
  type InspectHarnessDirResponse,
  type ProjectHarnessTemplateAlignment,
} from "../../shared/contracts/projectHarnessVerify";
import { httpError } from "../db";

export interface DetectorProjectInfo {
  projectId: string;
  name: string;
  cwd: string;
  isSystem?: boolean;
}

export interface HarnessDiskEntry {
  /** Normalized posix path relative to project root without trailing slash, e.g. `docs/harness/stages` */
  relPath: string;
  /** Display path for `detectedFiles` (directories have trailing `/`), e.g. `docs/harness/stages/` */
  displayPath: string;
  kind: "file" | "dir";
  readable: boolean;
}

export interface HarnessDirectoryScan {
  /** Whether `<cwd>` exists on disk as a safe non-symlink directory */
  rootExists: boolean;
  /** Realpath of `<cwd>` when `rootExists` is true */
  realRoot: string | null;
  /** Whether `<cwd>/docs/harness` exists as a safe non-symlink directory */
  harnessDirExists: boolean;
  /** Top-level non-dot files & directories inside `docs/harness/` (dirs have trailing `/`) */
  detectedFiles: string[];
  /** Normalized entries for template matching */
  entries: HarnessDiskEntry[];
  /** True iff `<cwd>/docs/harness/plan.md` exists as a readable regular non-symlink file */
  hasReadablePlan: boolean;
  /** True iff recognizable harness docs or standard subdirs were detected */
  hasHarnessContent: boolean;
}

const STANDARD_HARNESS_FILES = new Set(["plan.md", "ideas.md", "mistakes.md", "verify.md"]);
const STANDARD_HARNESS_DIRS = new Set([
  "stages",
  "handoffs",
  "leaves",
  "done",
  "next",
  "discussions",
  "scripts",
  "reviews",
]);

function isErrnoCode(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && codes.includes(code);
}

function lstatOptional(absPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(absPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR")) return null;
    throw err;
  }
}

function isReadableRegularFile(absPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(absPath, "r");
    return true;
  } catch (err) {
    if (isErrnoCode(err, "EACCES", "EPERM", "ENOENT", "EISDIR", "ENOTDIR")) return false;
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn("[harnessDetector] close fd failed:", closeErr);
      }
    }
  }
}

function isInsideOrEqual(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function probeRelPathSafe(
  realRoot: string,
  relPath: string,
): { exists: boolean; isDir: boolean; isFile: boolean } {
  const segments = relPath.split("/").filter(Boolean);
  let cur = realRoot;
  let lastStat: fs.Stats | null = null;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = lstatOptional(cur);
    if (!st) return { exists: false, isDir: false, isFile: false };
    if (st.isSymbolicLink()) return { exists: false, isDir: false, isFile: false };
    lastStat = st;
  }
  return {
    exists: Boolean(lastStat),
    isDir: Boolean(lastStat?.isDirectory()),
    isFile: Boolean(lastStat?.isFile()),
  };
}

/**
 * Validate a target directory path strictly in read-only mode.
 * - Existing directory -> returns `{ exists: true, absCwd, realRoot }`
 * - Non-existent directory with a valid existing directory ancestor -> returns `{ exists: false, absCwd, realRoot: null }`
 * - Symlink leaf, regular file, or broken parent (`ENOTDIR`) -> throws HTTP 400/403.
 */
export function resolveSafeInspectDirectory(rawCwd: string): {
  exists: boolean;
  absCwd: string;
  realRoot: string | null;
} {
  if (!rawCwd || rawCwd.includes("\0")) {
    throw httpError(400, "项目目录路径无效");
  }
  const trimmed = rawCwd.trim();
  if (!trimmed) {
    throw httpError(400, "项目目录路径不能为空");
  }
  const absCwd = path.resolve(trimmed);
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(absCwd);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      st = null;
    } else if (isErrnoCode(err, "ENOTDIR")) {
      throw httpError(400, "目标路径的父级不是有效目录");
    } else if (isErrnoCode(err, "EACCES", "EPERM")) {
      throw httpError(403, "无权限访问目标目录");
    } else {
      throw err;
    }
  }

  if (st) {
    if (st.isSymbolicLink()) {
      throw httpError(403, "目标目录不能为软链接");
    }
    if (!st.isDirectory()) {
      throw httpError(400, "目标路径不是有效目录");
    }
    return { exists: true, absCwd, realRoot: fs.realpathSync(absCwd) };
  }

  // Target does not exist yet: walk up to verify nearest existing ancestor is a directory.
  let cur = path.dirname(absCwd);
  while (true) {
    let ancestorStat: fs.Stats | null = null;
    try {
      ancestorStat = fs.statSync(cur);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        const parent = path.dirname(cur);
        if (parent === cur) throw httpError(400, "目标目录父路径不存在");
        cur = parent;
        continue;
      }
      if (isErrnoCode(err, "ENOTDIR")) {
        throw httpError(400, "目标路径的父级不是有效目录");
      }
      if (isErrnoCode(err, "EACCES", "EPERM")) {
        throw httpError(403, "无权限访问目标父目录");
      }
      throw err;
    }
    if (!ancestorStat.isDirectory()) {
      throw httpError(400, "目标路径的父级不是有效目录");
    }
    return { exists: false, absCwd, realRoot: null };
  }
}

/**
 * Pure read-only scan of `<projectCwd>/docs/harness/` (zero writes, rejects symlink escape).
 */
export function scanHarnessDirectory(
  projectCwd: string,
  options?: {
    templates?: readonly HarnessTemplate[];
    throwOnSymlink?: boolean;
  },
): HarnessDirectoryScan {
  const empty: HarnessDirectoryScan = {
    rootExists: false,
    realRoot: null,
    harnessDirExists: false,
    detectedFiles: [],
    entries: [],
    hasReadablePlan: false,
    hasHarnessContent: false,
  };
  if (!projectCwd || projectCwd.includes("\0")) return empty;

  const absRoot = path.resolve(projectCwd);
  let rootStat: fs.Stats | null = null;
  try {
    rootStat = fs.lstatSync(absRoot);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) return empty;
    throw err;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return empty;

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) return empty;
    throw err;
  }

  // Step-by-step symlink-safe traversal for `docs` and `docs/harness` (mirrors projectPlanReader.ts)
  let current = realRoot;
  for (const seg of ["docs", "harness"]) {
    current = path.join(current, seg);
    const st = lstatOptional(current);
    if (!st) {
      return { ...empty, rootExists: true, realRoot };
    }
    if (st.isSymbolicLink()) {
      if (options?.throwOnSymlink) {
        throw httpError(403, `Symlink forbidden in harness path: ${seg}`);
      }
      return { ...empty, rootExists: true, realRoot };
    }
    if (!st.isDirectory()) {
      return { ...empty, rootExists: true, realRoot };
    }
  }

  let realHarnessAbs: string;
  try {
    realHarnessAbs = fs.realpathSync(current);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) {
      return { ...empty, rootExists: true, realRoot };
    }
    throw err;
  }
  if (!isInsideOrEqual(realRoot, realHarnessAbs)) {
    if (options?.throwOnSymlink) {
      throw httpError(403, "docs/harness escapes project root");
    }
    return { ...empty, rootExists: true, realRoot };
  }

  let names: string[];
  try {
    names = fs.readdirSync(realHarnessAbs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) {
      return { ...empty, rootExists: true, realRoot, harnessDirExists: true };
    }
    throw err;
  }

  const entries: HarnessDiskEntry[] = [];
  const detectedFiles: string[] = [];
  let hasReadablePlan = false;
  let hasStandardSignal = false;

  for (const name of names) {
    if (name.startsWith(".")) continue;
    const childAbs = path.join(realHarnessAbs, name);
    const childSt = lstatOptional(childAbs);
    if (!childSt || childSt.isSymbolicLink()) continue;

    const lower = name.toLowerCase();
    if (childSt.isDirectory()) {
      const relPath = `docs/harness/${name}`;
      const displayPath = `${relPath}/`;
      entries.push({ relPath, displayPath, kind: "dir", readable: true });
      detectedFiles.push(displayPath);
      if (STANDARD_HARNESS_DIRS.has(lower)) {
        hasStandardSignal = true;
      }
    } else if (childSt.isFile()) {
      const readable = isReadableRegularFile(childAbs);
      const relPath = `docs/harness/${name}`;
      entries.push({ relPath, displayPath: relPath, kind: "file", readable });
      detectedFiles.push(relPath);
      if (lower === "plan.md" && readable) {
        hasReadablePlan = true;
        hasStandardSignal = true;
      } else if (readable && (STANDARD_HARNESS_FILES.has(lower) || lower.endsWith(".md"))) {
        hasStandardSignal = true;
      }
    }
  }

  let hasTemplateSignal = false;
  if (!hasStandardSignal && options?.templates?.length) {
    outer: for (const tpl of options.templates) {
      for (const ver of tpl.versions) {
        for (const item of ver.items) {
          if (item.relPath === "docs/harness") continue;
          const probe = probeRelPathSafe(realRoot, item.relPath);
          const matched = item.kind === "dir" ? probe.isDir : probe.isFile;
          if (matched) {
            hasTemplateSignal = true;
            break outer;
          }
        }
      }
    }
  }

  return {
    rootExists: true,
    realRoot,
    harnessDirExists: true,
    detectedFiles,
    entries,
    hasReadablePlan,
    hasHarnessContent: hasReadablePlan || hasStandardSignal || hasTemplateSignal,
  };
}

/**
 * Pick AT MOST ONE best matching template candidate for an unbound directory that already has `docs/harness/` docs.
 * Guarantees zero double-counting across template lists and NEVER guesses a version or writes `alignments.json`.
 */
export function selectBestCandidateTemplateIds(
  scan: HarnessDirectoryScan,
  templates: readonly HarnessTemplate[],
): string[] {
  if (!scan.realRoot || !scan.hasHarnessContent || templates.length === 0) return [];

  // Count in how many templates each specific relPath appears to compute item specificity (IDF-like).
  const templateFreq = new Map<string, number>();
  for (const tpl of templates) {
    const seen = new Set<string>();
    for (const ver of tpl.versions) {
      for (const item of ver.items) {
        if (item.relPath === "docs/harness") continue;
        seen.add(`${item.kind}:${item.relPath}`);
      }
    }
    for (const key of seen) {
      templateFreq.set(key, (templateFreq.get(key) ?? 0) + 1);
    }
  }

  const probeCache = new Map<string, { exists: boolean; isDir: boolean; isFile: boolean }>();
  const probeItem = (item: HarnessTemplateItem): boolean => {
    let probe = probeCache.get(item.relPath);
    if (!probe) {
      probe = probeRelPathSafe(scan.realRoot!, item.relPath);
      probeCache.set(item.relPath, probe);
    }
    return item.kind === "dir" ? probe.isDir : probe.isFile;
  };

  interface TemplateScore {
    templateId: string;
    isBuiltin: boolean;
    matchedCount: number;
    specificityScore: number;
    hitRatio: number;
  }

  const scored: TemplateScore[] = [];
  for (const tpl of templates) {
    let bestForTemplate: TemplateScore | null = null;
    for (const ver of tpl.versions) {
      const specificItems = ver.items.filter((item) => item.relPath !== "docs/harness");
      if (specificItems.length === 0) continue;
      let matchedCount = 0;
      let specificityScore = 0;
      for (const item of specificItems) {
        if (!probeItem(item)) continue;
        matchedCount += 1;
        const freq = templateFreq.get(`${item.kind}:${item.relPath}`) ?? 1;
        specificityScore += 1 / freq;
      }
      if (matchedCount === 0) continue;
      const hitRatio = matchedCount / specificItems.length;
      const candidate: TemplateScore = {
        templateId: tpl.templateId,
        isBuiltin: tpl.source === "builtin",
        matchedCount,
        specificityScore,
        hitRatio,
      };
      if (
        !bestForTemplate ||
        candidate.matchedCount > bestForTemplate.matchedCount ||
        (candidate.matchedCount === bestForTemplate.matchedCount &&
          candidate.specificityScore > bestForTemplate.specificityScore + 1e-6) ||
        (candidate.matchedCount === bestForTemplate.matchedCount &&
          Math.abs(candidate.specificityScore - bestForTemplate.specificityScore) <= 1e-6 &&
          candidate.hitRatio > bestForTemplate.hitRatio + 1e-6)
      ) {
        bestForTemplate = candidate;
      }
    }
    if (bestForTemplate) scored.push(bestForTemplate);
  }

  if (scored.length === 0) return [];

  scored.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
    if (Math.abs(b.specificityScore - a.specificityScore) > 1e-6) {
      return b.specificityScore - a.specificityScore;
    }
    if (Math.abs(b.hitRatio - a.hitRatio) > 1e-6) {
      return b.hitRatio - a.hitRatio;
    }
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    return a.templateId < b.templateId ? -1 : a.templateId > b.templateId ? 1 : 0;
  });

  return [scored[0]!.templateId];
}

export function deriveHarnessRecognitionState(params: {
  hasValidBinding: boolean;
  missingCount: number;
  typeMismatchCount: number;
  hasHarnessContent: boolean;
}): HarnessRecognitionState {
  if (params.hasValidBinding) {
    return params.missingCount > 0 || params.typeMismatchCount > 0 ? "partial_missing" : "bound";
  }
  return params.hasHarnessContent ? "unbound_detected" : "unused";
}

export interface InspectHarnessDirDeps {
  listTemplates: () => HarnessTemplate[];
  getProjectAlignment: (project: DetectorProjectInfo) => ProjectHarnessTemplateAlignment;
  previewForDirectory: (params: {
    projectId: string | null;
    realRoot: string | null;
    templateId: string;
    version?: string;
  }) => HarnessTemplateDiffPreview;
}

/**
 * Pure read-only directory pre-inspection for both the New Project modal and Harness resource checks.
 * Never mutates the target directory or `alignments.json`.
 */
export function inspectHarnessDirectory(
  projects: readonly DetectorProjectInfo[],
  rawReq: InspectHarnessDirRequest,
  deps: InspectHarnessDirDeps,
): InspectHarnessDirResponse {
  const req = InspectHarnessDirRequestSchema.parse(rawReq);
  const resolved = resolveSafeInspectDirectory(req.cwd);
  const templates = deps.listTemplates();

  let matchedProject: DetectorProjectInfo | null = null;
  if (resolved.realRoot) {
    for (const p of projects) {
      if (p.isSystem) continue;
      try {
        if (fs.realpathSync(path.resolve(p.cwd)) === resolved.realRoot) {
          matchedProject = p;
          break;
        }
      } catch (err) {
        if (!isErrnoCode(err, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) {
          console.warn("[harnessDetector] skipped project realpath check:", p.projectId, err);
        }
      }
    }
  }

  const scan = resolved.realRoot
    ? scanHarnessDirectory(resolved.realRoot, { templates, throwOnSymlink: true })
    : {
        rootExists: false,
        realRoot: null,
        harnessDirExists: false,
        detectedFiles: [],
        entries: [],
        hasReadablePlan: false,
        hasHarnessContent: false,
      };

  let existingBinding: ProjectHarnessTemplateAlignment | null = null;
  let recognitionState: HarnessRecognitionState;
  let candidateTemplateIds: string[];

  if (matchedProject) {
    const alignment = deps.getProjectAlignment(matchedProject);
    const hasActiveBinding =
      alignment.recognitionState === "bound" || alignment.recognitionState === "partial_missing";
    if (hasActiveBinding) {
      existingBinding = alignment;
      recognitionState = alignment.recognitionState!;
      candidateTemplateIds = [];
    } else {
      recognitionState = deriveHarnessRecognitionState({
        hasValidBinding: false,
        missingCount: 0,
        typeMismatchCount: 0,
        hasHarnessContent: scan.hasHarnessContent,
      });
      candidateTemplateIds =
        recognitionState === "unbound_detected"
          ? selectBestCandidateTemplateIds(scan, templates)
          : [];
    }
  } else {
    recognitionState = deriveHarnessRecognitionState({
      hasValidBinding: false,
      missingCount: 0,
      typeMismatchCount: 0,
      hasHarnessContent: scan.hasHarnessContent,
    });
    candidateTemplateIds =
      recognitionState === "unbound_detected"
        ? selectBestCandidateTemplateIds(scan, templates)
        : [];
  }

  const preview = req.templateId
    ? deps.previewForDirectory({
        projectId: matchedProject?.projectId ?? null,
        realRoot: resolved.realRoot,
        templateId: req.templateId,
        version: req.version,
      })
    : null;

  return {
    cwd: resolved.realRoot ?? resolved.absCwd,
    recognitionState,
    detectedFiles: scan.detectedFiles,
    hasReadablePlan: scan.hasReadablePlan,
    candidateTemplateIds,
    existingBinding,
    preview,
  };
}
