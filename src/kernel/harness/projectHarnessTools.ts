import { redactSecrets } from "../../shared/redaction";
import { createSkillCatalog } from "../skills/skillCatalog";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  commitUnifiedConfig,
  isUnifiedConfigInitialized,
  readCommittedUnifiedConfig,
} from "../../infra/config/unifiedConfigStore";
import { ProjectToolsDeclaration, type CapabilityCatalogEntry, type ThreadRecord } from "../../shared/protocol";
import type { EngineHost } from "../agent/types";
import { isProjectArchived } from "../projectLifecycle";

/**
 * Project Tools consolidated into Project Harness lifecycle (`src/kernel/harness/projectHarnessTools.ts`).
 *
 * Replaces the former 1,837-line `src/kernel/projectTools/` trio:
 * - Single source of truth: Project Harness (`docs/harness/TOOLS.md`) or explicit unified-config declaration
 * - Historical docs (`TOOLS.md`, `tools/README.md`, `scripts/README.md`) remain read-only visible without blocking
 * - Never auto-creates `TOOLS.md` for projects without Harness or explicit declaration
 * - Backfills managed block ONLY when declared tool directories actually changed (zero unconditional post-turn full scans)
 * - Preserves cross-project 4-question catalog, declared automations, and `originKey`/`promotedTo` promotion dedup
 */

export const MANAGED_TOOLS_START_MARKER = "<!-- SYN:TOOLS:START -->";
export const MANAGED_TOOLS_END_MARKER = "<!-- SYN:TOOLS:END -->";
export const HARNESS_TOOLS_DOC_REL_PATH = "docs/harness/TOOLS.md";

const LEGACY_READONLY_DOC_CANDIDATES = ["TOOLS.md", "tools/README.md", "scripts/README.md"] as const;
const DEFAULT_DOC_CANDIDATE_SET = new Set<string>([HARNESS_TOOLS_DOC_REL_PATH, ...LEGACY_READONLY_DOC_CANDIDATES]);
const DEFAULT_ROOT_CANDIDATES = ["tools", "scripts"] as const;
const FORBIDDEN_DOC_NAMES_LOWER = new Set(["agents.md", "claude.md"]);
const INTERNAL_SYSTEM_BOT_IDS = new Set(["archive-distiller", "daily-summarizer"]);
const DEFAULT_EXCLUDES = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".cache", "tmp", "temp", ".tmp",
  "coverage", "__pycache__", ".venv", "venv", ".worktrees", ".syn", ".harness",
  ".claude", ".codex", "target", "vendor",
]);
const DEFAULT_SCRIPT_EXTS = new Set([".sh", ".mjs", ".cjs", ".js", ".ts", ".py", ".ps1", ".rb", ".go", ".bat"]);
const EXPECTED_FS_ERRORS = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "EINVAL"]);
const BOILERPLATE_COMMENT_RE =
  /^(?:-\*-\s*coding\s*[:=]|coding\s*[:=]|vim:\s*set\b|shellcheck\b|eslint(?:-disable(?:-next-line|-line)?|-enable)?\b|prettier-ignore\b|type:\s*ignore\b|pyright:|mypy:|ruff:|flake8:|noqa\b|fmt:\s*(?:off|on)\b|@ts-(?:ignore|nocheck|expect-error)\b)/i;
const AUTOMATION_HEADING_RE = /^#{2,3}\s+自动化(?:\b|[\s（(:：]|$)/;
const CANDIDATE_HEADING_RE = /^#{2,4}\s+待核候选(?:\b|[\s（(:：]|$)/;
const AUTOMATION_MARKER_RE = /<!--\s*SYN:AUTOMATION\b([^>]*)-->/i;
const SYN_TOOL_COMMENT_RE = /<!--\s*syn-tool\b([^>]*)-->/i;
const CANDIDATE_PLACEHOLDER_DESC = "待补充用途说明";
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_FILES = 500;

export interface ContainedProjectPath {
  realRoot: string;
  absPath: string;
  normRel: string;
  exists: boolean;
  stat: fs.Stats | null;
}

export interface ResolvedProjectToolsConfig {
  docRelPath: string;
  /** Target doc path for managed backfill writes (always `docs/harness/TOOLS.md` for Harness projects unless explicitly declared; never rewrites legacy root `TOOLS.md`). */
  writeDocRelPath: string;
  roots: string[];
  include: string[];
  exclude: string[];
  explicit: boolean;
  hasHarness: boolean;
  docExists: boolean;
  docRelPathInvalid?: boolean;
}

export interface ParsedProjectExternalTool {
  originKey: string;
  machineId: string;
  projectId: string;
  projectName: string;
  toolKey: string;
  title: string;
  description: string;
  docRelPath: string;
  entryRelPath?: string;
  promotedTo?: string;
  evidenceRef?: string;
  observedAt?: string;
  candidate?: boolean;
}

export interface ParsedProjectDeclaredAutomation {
  automationId: string;
  projectId: string;
  projectName: string;
  name: string;
  cronText?: string;
  expectedArtifactPath?: string;
  maxAgeHours?: number;
  docRelPath: string;
}

export interface ProjectToolsBackfillResult {
  changed: boolean;
  updated: boolean;
  docRelPath?: string;
  addedCount: number;
  removedCount: number;
}

type ProjectInput = { projectId: string; name: string; cwd: string; archived?: boolean; isSystem?: boolean };

function isExpectedFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && EXPECTED_FS_ERRORS.has(code);
}

export function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function normalizeProjectRelPath(raw: string): string {
  if (!raw || raw.includes("\0")) return "";
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || path.isAbsolute(trimmed) || trimmed.startsWith("/")) return "";
  const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped || stripped === ".") return "";
  const normalized = path.posix.normalize(stripped).replace(/\/+$/, "");
  return !normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") ? "" : normalized;
}

export function isSafeToolDocRelPath(relPath: string): boolean {
  const norm = normalizeProjectRelPath(relPath);
  if (!norm) return false;
  const baseLower = path.posix.basename(norm).toLowerCase();
  return !FORBIDDEN_DOC_NAMES_LOWER.has(baseLower) && baseLower.endsWith(".md");
}

export function resolveRealProjectRoot(projectCwd: string): string | null {
  if (!projectCwd || projectCwd.includes("\0")) return null;
  try {
    const realRoot = fs.realpathSync(path.resolve(projectCwd));
    return fs.statSync(realRoot).isDirectory() ? realRoot : null;
  } catch (err) {
    if (!isExpectedFsError(err)) console.warn("[projectHarnessTools] resolveRealProjectRoot failed:", projectCwd, err);
    return null;
  }
}

export function resolveContainedProjectPath(
  projectCwd: string,
  relPath: string,
  opts: { allowMissingLeaf?: boolean; mustBeDir?: boolean; mustBeFile?: boolean; rejectSymlinks?: boolean } = {},
): ContainedProjectPath | null {
  const normRel = normalizeProjectRelPath(relPath);
  if (!normRel) return null;
  const realRoot = resolveRealProjectRoot(projectCwd);
  if (!realRoot) return null;
  const segments = normRel.split("/").filter(Boolean);
  if (!segments.length) return null;
  const lexicalTarget = path.resolve(realRoot, ...segments);
  if (!isStrictlyInside(realRoot, lexicalTarget)) return null;

  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const isLeaf = i === segments.length - 1;
    cur = path.join(cur, segments[i]!);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        if (!opts.allowMissingLeaf || opts.mustBeDir || opts.mustBeFile) return null;
        return { realRoot, absPath: lexicalTarget, normRel, exists: false, stat: null };
      }
      if (!isExpectedFsError(err)) console.warn("[projectHarnessTools] lstat failed:", cur, err);
      return null;
    }
    if (lstat.isSymbolicLink()) {
      if (opts.rejectSymlinks) return null;
      try {
        const realTarget = fs.realpathSync(cur);
        const targetStat = fs.statSync(realTarget);
        if (!isStrictlyInside(realRoot, realTarget)) return null;
        if (!isLeaf && !targetStat.isDirectory()) return null;
        if (isLeaf) {
          if (opts.mustBeDir && !targetStat.isDirectory()) return null;
          if (opts.mustBeFile && !targetStat.isFile()) return null;
          return { realRoot, absPath: realTarget, normRel, exists: true, stat: targetStat };
        }
        cur = realTarget;
        continue;
      } catch (err) {
        if (!isExpectedFsError(err)) console.warn("[projectHarnessTools] symlink resolve failed:", cur, err);
        return null;
      }
    }
    if (!isLeaf && !lstat.isDirectory()) return null;
    if (isLeaf) {
      if (opts.mustBeDir && !lstat.isDirectory()) return null;
      if (opts.mustBeFile && !lstat.isFile()) return null;
      return { realRoot, absPath: cur, normRel, exists: true, stat: lstat };
    }
  }
  return null;
}

function cleanCommentText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || BOILERPLATE_COMMENT_RE.test(trimmed)) return "";
  const stripped = trimmed.replace(/^[#=\-*~_\s]+|[#=\-*~_\s]+$/g, "").trim();
  return stripped && /[\p{L}\p{N}]/u.test(stripped) ? stripped : "";
}

export function extractDescription(script: string, ext = ""): string {
  const lines = script.split(/\r?\n/);
  const isPython = ext.toLowerCase() === ".py" || /^#!(?:\/usr\/bin\/env\s+|[^\n ]*\/)(python3?)(?:\s|$)/.test(lines[0] ?? "");
  if (isPython) {
    let headerComment = "";
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || (i === 0 && trimmed.startsWith("#!"))) continue;
      if (trimmed.startsWith("#")) {
        if (!headerComment) headerComment = cleanCommentText(trimmed.replace(/^#+/, ""));
        continue;
      }
      const docMatch = /^(?:[rRuUfF]{0,2})("""|''')([\s\S]*)$/.exec(trimmed);
      if (docMatch) {
        const quote = docMatch[1]!;
        const rest = docMatch[2]!;
        const closeSame = rest.indexOf(quote);
        const body = closeSame >= 0
          ? rest.slice(0, closeSame)
          : (() => {
              const collected = [rest];
              for (let j = i + 1; j < Math.min(lines.length, i + 50); j++) {
                const idx = lines[j]!.indexOf(quote);
                if (idx >= 0) { collected.push(lines[j]!.slice(0, idx)); break; }
                collected.push(lines[j]!);
              }
              return collected.join("\n");
            })();
        const firstLine = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0 && /[\p{L}\p{N}]/u.test(l));
        if (firstLine) {
          const sentence = (/^(.+?[。！？!?]|.+?\.(?=\s|$)|[^\r\n]+)/.exec(firstLine)?.[1] ?? firstLine).trim();
          const cleaned = cleanCommentText(sentence);
          if (cleaned) return cleaned;
        }
      }
      break;
    }
    if (headerComment) return headerComment;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && /^\s*#!/.test(line)) continue;
    const match = /^\s*(?:#(?!\!)|\/\/)\s*(.*)$/.exec(line);
    if (!match) continue;
    const cleaned = cleanCommentText(match[1]!);
    if (cleaned) return cleaned;
  }
  return "";
}

export function normalizeStableToolId(relPath: string): string {
  const norm = normalizeProjectRelPath(relPath) || relPath.trim().replace(/\\/g, "/");
  if (!norm) return "tool";
  const lower = norm.toLowerCase();
  const encoded = lower.replace(/\//g, "--").replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const needsHash = /[A-Z]/.test(norm) || /[^\x00-\x7f]/.test(norm) || /[^a-z0-9/._-]/.test(lower) || lower.includes("--");
  if (needsHash) {
    const hash = createHash("sha256").update(norm).digest("hex").slice(0, 8);
    return encoded ? `${encoded}-${hash}` : `tool-${hash}`;
  }
  return encoded || "tool";
}

function readUnifiedDeclaration(dataDir: string | undefined, projectId: string | undefined): ProjectToolsDeclaration | null {
  if (!dataDir || !projectId || !isUnifiedConfigInitialized(dataDir)) return null;
  try {
    const map = readCommittedUnifiedConfig(dataDir).domains["runtime-and-automation"].projectTools;
    return Object.hasOwn(map, projectId) ? map[projectId]! : null;
  } catch (err) {
    console.warn("[projectHarnessTools] failed to read unified projectTools:", dataDir, err);
    return null;
  }
}

function hasSafeHarnessDir(projectCwd: string): boolean {
  return resolveContainedProjectPath(projectCwd, "docs/harness", { mustBeDir: true, rejectSymlinks: true }) !== null;
}

function isValidManagedToolDocPath(projectCwd: string, relPath: string): boolean {
  if (!isSafeToolDocRelPath(relPath)) return false;
  const checked = resolveContainedProjectPath(projectCwd, relPath, { allowMissingLeaf: true, rejectSymlinks: true });
  if (!checked || (checked.exists && checked.stat && !checked.stat.isFile())) return false;
  if (!isSafeToolDocRelPath(path.basename(checked.absPath))) return false;
  if (checked.exists) {
    try {
      const realAbs = fs.realpathSync(checked.absPath);
      if (!isStrictlyInside(checked.realRoot, realAbs)) return false;
      if (!isSafeToolDocRelPath(path.relative(checked.realRoot, realAbs).replace(/\\/g, "/"))) return false;
    } catch (err) {
      if (!isExpectedFsError(err)) console.warn("[projectHarnessTools] realpath check failed:", checked.absPath, err);
      return false;
    }
  }
  return true;
}

function detectExistingDocRelPath(projectCwd: string, hasHarness: boolean): { docRelPath: string; docExists: boolean } {
  const candidates = hasHarness
    ? [HARNESS_TOOLS_DOC_REL_PATH, ...LEGACY_READONLY_DOC_CANDIDATES]
    : [...LEGACY_READONLY_DOC_CANDIDATES, HARNESS_TOOLS_DOC_REL_PATH];
  for (const candidate of candidates) {
    if (resolveContainedProjectPath(projectCwd, candidate, { mustBeFile: true, rejectSymlinks: true })) {
      return { docRelPath: candidate, docExists: true };
    }
  }
  return { docRelPath: hasHarness ? HARNESS_TOOLS_DOC_REL_PATH : "TOOLS.md", docExists: false };
}

function detectDefaultRoots(projectCwd: string): string[] {
  return DEFAULT_ROOT_CANDIDATES.filter(
    (c) => resolveContainedProjectPath(projectCwd, c, { mustBeDir: true }) !== null,
  );
}

/**
 * Resolves project tool manifest config (single-track Harness-first; no 3-track legacy config merge).
 * - Explicit unified-config declaration wins when present
 * - Otherwise uses `docs/harness/TOOLS.md` for Harness projects, with read-only visibility for historical `TOOLS.md`
 */
export function resolveProjectToolsConfig(
  projectCwd: string,
  dataDir?: string,
  projectId?: string,
): ResolvedProjectToolsConfig {
  const hasHarness = hasSafeHarnessDir(projectCwd);
  const declaration = readUnifiedDeclaration(dataDir, projectId);
  const detected = detectExistingDocRelPath(projectCwd, hasHarness);

  if (!declaration) {
    return {
      docRelPath: detected.docRelPath,
      writeDocRelPath: hasHarness ? HARNESS_TOOLS_DOC_REL_PATH : detected.docRelPath,
      roots: detectDefaultRoots(projectCwd),
      include: [],
      exclude: [...DEFAULT_EXCLUDES],
      explicit: false,
      hasHarness,
      docExists: detected.docExists,
    };
  }

  const rawDoc = declaration.docRelPath?.trim();
  const sanitizedDoc = rawDoc && isValidManagedToolDocPath(projectCwd, rawDoc) ? normalizeProjectRelPath(rawDoc) : null;
  const docRelPathInvalid = Boolean(rawDoc) && sanitizedDoc === null;
  const docRelPath = sanitizedDoc ?? detected.docRelPath;
  const writeDocRelPath = sanitizedDoc ?? (hasHarness ? HARNESS_TOOLS_DOC_REL_PATH : detected.docRelPath);
  const docExists =
    !docRelPathInvalid &&
    resolveContainedProjectPath(projectCwd, docRelPath, { mustBeFile: true, rejectSymlinks: true }) !== null;
  const roots = Array.from(
    new Set(
      (declaration.roots ?? [])
        .map((r) => resolveContainedProjectPath(projectCwd, r, { mustBeDir: true })?.normRel)
        .filter((r): r is string => Boolean(r)),
    ),
  );
  const include = (declaration.include ?? []).map((s) => s.trim().replace(/\\/g, "/")).filter(Boolean);
  const exclude = [...new Set([...DEFAULT_EXCLUDES, ...(declaration.exclude ?? []).map((s) => s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")).filter(Boolean)])];

  return {
    docRelPath,
    writeDocRelPath,
    roots,
    include,
    exclude,
    explicit: true,
    hasHarness,
    docExists,
    ...(docRelPathInvalid ? { docRelPathInvalid: true } : {}),
  };
}

export function saveProjectToolsConfig(
  dataDir: string,
  projectId: string,
  config: ProjectToolsDeclaration,
  opts?: { machineId?: string; primaryWriterMachineId?: string; useUnifiedConfig?: boolean },
): void {
  const parsed = ProjectToolsDeclaration.parse(config);
  const committed = readCommittedUnifiedConfig(dataDir);
  const machineId = opts?.machineId?.trim() || committed.current?.primaryWriterMachineId || "local";
  const primaryWriterMachineId =
    opts?.primaryWriterMachineId?.trim() ||
    committed.current?.primaryWriterMachineId ||
    committed.domains["roles-and-preferences"].primaryWriterMachineId ||
    machineId;
  const runtimeDomain = committed.domains["runtime-and-automation"];
  commitUnifiedConfig(dataDir, {
    machineId,
    primaryWriterMachineId,
    primaryWriterOnline: machineId === primaryWriterMachineId,
    callerRole: "main",
    input: {
      baseRev: committed.current?.currentRev ?? 0,
      domains: {
        "runtime-and-automation": {
          ...runtimeDomain,
          projectTools: { ...runtimeDomain.projectTools, [projectId]: parsed },
        },
      },
      summary: `Update projectTools config for ${projectId}`,
    },
  });
}

export function isDefaultProjectToolsDocRelPath(relPath: string): boolean {
  const norm = normalizeProjectRelPath(relPath);
  return Boolean(norm && DEFAULT_DOC_CANDIDATE_SET.has(norm));
}

export function isManagedProjectToolDocRelPath(
  projectCwd: string,
  relPath: string,
  dataDir?: string,
  projectId?: string,
): boolean {
  const norm = normalizeProjectRelPath(relPath);
  if (!norm || !isSafeToolDocRelPath(norm)) return false;
  if (!projectCwd) return DEFAULT_DOC_CANDIDATE_SET.has(norm);
  if (DEFAULT_DOC_CANDIDATE_SET.has(norm)) return isValidManagedToolDocPath(projectCwd, norm);
  const resolved = resolveProjectToolsConfig(projectCwd, dataDir, projectId);
  return !resolved.docRelPathInvalid && norm === resolved.docRelPath && isValidManagedToolDocPath(projectCwd, norm);
}

export function createProjectToolsPathMatcher(
  projectCwd?: string,
  dataDir?: string,
  projectId?: string,
): (relPath: string) => boolean {
  const managed = new Set<string>(DEFAULT_DOC_CANDIDATE_SET);
  if (projectCwd) {
    const resolved = resolveProjectToolsConfig(projectCwd, dataDir, projectId);
    if (!resolved.docRelPathInvalid && resolved.docRelPath && isValidManagedToolDocPath(projectCwd, resolved.docRelPath)) {
      managed.add(resolved.docRelPath);
    }
  }
  return (relPath: string) => {
    const norm = normalizeProjectRelPath(relPath);
    return Boolean(norm && managed.has(norm));
  };
}

function parseKeyValues(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(
    /\b(originKey|entry|promotedTo|evidence|observedAt|candidate|cron|artifact|maxAgeHours)=("([^"]+)"|'([^']+)'|([^\s,;)]+))/g,
  )) {
    const val = (m[3] ?? m[4] ?? m[5] ?? "").trim();
    if (val) out[m[1]!] = val;
  }
  return out;
}

function stripTrailingMetadata(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\(\s*(?:(?:originKey|entry|promotedTo|evidence|observedAt|candidate|cron|artifact|maxAgeHours)=[^)]*)\)\s*$/i, "")
    .replace(/\b(?:originKey|entry|promotedTo|evidence|observedAt|candidate|cron|artifact|maxAgeHours)=(?:"[^"]+"|'[^']+'|[^\s,;)]+)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[;,\s]+$/, "")
    .trim();
}

function readProjectToolDoc(
  project: ProjectInput,
  dataDir?: string,
  onReadError?: (projectId: string, docRelPath: string, reason: string) => void,
): { docRelPath: string; content: string } | null {
  if (project.archived || project.isSystem || !project.cwd) return null;
  let config: ResolvedProjectToolsConfig;
  try {
    config = resolveProjectToolsConfig(project.cwd, dataDir, project.projectId);
  } catch (err) {
    console.warn("[projectHarnessTools] resolve config failed:", project.cwd, err);
    onReadError?.(project.projectId, HARNESS_TOOLS_DOC_REL_PATH, err instanceof Error ? err.message : String(err));
    return null;
  }
  if (config.docRelPathInvalid || !config.docExists) return null;
  const checked = resolveContainedProjectPath(project.cwd, config.docRelPath, { mustBeFile: true, rejectSymlinks: true });
  if (!checked) return null;
  try {
    return { docRelPath: config.docRelPath, content: fs.readFileSync(checked.absPath, "utf8") };
  } catch (err) {
    console.warn("[projectHarnessTools] read tool doc failed:", checked.absPath, err);
    onReadError?.(project.projectId, config.docRelPath, err instanceof Error ? err.message : String(err));
    return null;
  }
}

function parseToolLine(
  line: string,
  ctx: { machineId: string; project: ProjectInput; docRelPath: string; inCandidateSection: boolean },
): ParsedProjectExternalTool | null {
  const trimmed = line.trim();
  const isTable = trimmed.startsWith("|") && trimmed.endsWith("|");
  const isBullet = /^[-*+]\s+/.test(trimmed);
  if ((!isTable && !isBullet) || AUTOMATION_MARKER_RE.test(trimmed)) return null;

  const commentMatch = SYN_TOOL_COMMENT_RE.exec(trimmed);
  const attrs = { ...parseKeyValues(trimmed), ...(commentMatch ? parseKeyValues(commentMatch[1]!) : {}) };

  let title = "";
  let entryRelPath: string | undefined;
  let description = "";

  if (isTable) {
    const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
    if (cells.length < 2 || cells.every((c) => /^:?-+:?$/.test(c))) return null;
    if (/^(?:工具|名称|name|tool|脚本|script|入口|path)$/i.test(cells[0]!)) return null;
    const first = cells[0]!.replace(/<!--[\s\S]*?-->/g, "").trim();
    const codeIn = /`([^`]+)`/.exec(first)?.[1];
    const linkIn = /\[([^\]]+)\]\(([^)]+)\)/.exec(first);
    const rawEntry = attrs.entry ?? codeIn ?? linkIn?.[2];
    entryRelPath = rawEntry ? normalizeProjectRelPath(rawEntry) || undefined : undefined;
    title = linkIn?.[1]?.trim() || (codeIn ? path.posix.basename(codeIn) : stripTrailingMetadata(first));
    if (!entryRelPath && !attrs.originKey && !attrs.promotedTo) return null;
    description = stripTrailingMetadata(cells[1] ?? "");
  } else {
    const body = trimmed.replace(/^[-*+]\s+/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
    if (!body || body.startsWith("（当前声明目录下暂无")) return null;
    const codeBullet = /^`([^`]+)`(?:\s*(?:—|--|[-:：])\s*(.*))?$/.exec(body);
    const linkBullet = /^\[([^\]]+)\]\(([^)]+)\)(?:\s*(?:—|--|[-:：])\s*(.*))?$/.exec(body);
    const namedBullet = /^([^—–:：-]+?)\s*(?:—|--|[:：-])\s*(.+)$/.exec(body);
    if (codeBullet) {
      const norm = normalizeProjectRelPath(attrs.entry ?? codeBullet[1]!.trim());
      entryRelPath = norm || undefined;
      title = path.posix.basename(norm || codeBullet[1]!.trim()) || codeBullet[1]!.trim();
      description = stripTrailingMetadata(codeBullet[2] ?? "");
    } else if (linkBullet) {
      title = linkBullet[1]!.trim();
      entryRelPath = normalizeProjectRelPath(attrs.entry ?? linkBullet[2]!.trim()) || undefined;
      description = stripTrailingMetadata(linkBullet[3] ?? "");
    } else if (attrs.originKey || attrs.entry || attrs.promotedTo) {
      entryRelPath = attrs.entry ? normalizeProjectRelPath(attrs.entry) || undefined : undefined;
      title = namedBullet ? stripTrailingMetadata(namedBullet[1]!) : path.posix.basename(entryRelPath ?? "") || stripTrailingMetadata(body);
      description = namedBullet ? stripTrailingMetadata(namedBullet[2]!) : "";
    } else {
      return null;
    }
  }

  if (!title && !entryRelPath) return null;
  const toolKey = normalizeStableToolId(entryRelPath ?? title);
  const originKey = attrs.originKey || `${ctx.machineId}/${ctx.project.projectId}/${toolKey}`;
  const candidate = ctx.inCandidateSection || attrs.candidate === "true";

  return {
    originKey,
    machineId: ctx.machineId,
    projectId: ctx.project.projectId,
    projectName: ctx.project.name,
    toolKey,
    title: title || toolKey,
    description: description || `${ctx.project.name} 项目工具（${entryRelPath ?? ctx.docRelPath}）`,
    docRelPath: ctx.docRelPath,
    ...(entryRelPath ? { entryRelPath } : {}),
    ...(attrs.promotedTo ? { promotedTo: attrs.promotedTo } : {}),
    ...(attrs.evidence ? { evidenceRef: attrs.evidence } : {}),
    ...(attrs.observedAt ? { observedAt: attrs.observedAt } : {}),
    ...(candidate ? { candidate: true } : {}),
  };
}

function projectSkills(project: ProjectInput, machineId: string): ParsedProjectExternalTool[] {
  if (project.archived || project.isSystem || !resolveContainedProjectPath(project.cwd, ".agents/skills", { mustBeDir: true })) return [];
  // Limit the existing catalog to this workspace. Never promote home/global skills as project tools.
  const catalog = createSkillCatalog({ machineId, machineName: machineId, homes: [project.cwd] });
  return catalog.listSkills().items.flatMap(skill => {
    const rel = path.relative(project.cwd, skill.path).replaceAll("\\", "/");
    if (!rel.startsWith(".agents/skills/") || !resolveContainedProjectPath(project.cwd, rel, { mustBeFile: true })) return [];
    const toolKey = normalizeStableToolId(rel);
    return [{
      projectId: project.projectId, projectName: project.name, machineId, toolKey,
      originKey: [machineId, project.projectId, toolKey].join("/"),
      title: skill.name, description: skill.summaryZh || skill.description || skill.name,
      docRelPath: rel, entryRelPath: rel, observedAt: skill.updatedAt,
    }];
  });
}

export function projectToolBrief(project: ProjectInput, dataDir?: string): string {
  const tools = listProjectExternalTools({ projects: [project], machineId: "local", dataDir });

  return redactSecrets(tools.map(t => t.title + " (" + t.docRelPath + ") " + t.description.slice(0, 320))
    .join("\n").slice(0, 12000));
}

export function listProjectExternalTools(params: {
  machineId: string;
  projects: Array<ProjectInput>;
  dataDir?: string;
  onReadError?: (projectId: string, docRelPath: string, reason: string) => void;
}): ParsedProjectExternalTool[] {
  const results: ParsedProjectExternalTool[] = [];
  for (const project of params.projects) {
    results.push(...projectSkills(project, params.machineId || "local"));
    const doc = readProjectToolDoc(project, params.dataDir, params.onReadError);
    if (!doc) continue;
    try {
      const byOrigin = new Map<string, ParsedProjectExternalTool>();
      const lines = doc.content.split(/\r?\n/);
      const strategy = lines.filter(line => /渠道|策略|channel|routing/i.test(line)).join(" ").trim();
      if (strategy) {
        const toolKey = normalizeStableToolId(doc.docRelPath + "/strategy");
        const originKey = [params.machineId, project.projectId, toolKey].join("/");
        byOrigin.set(originKey, {
          machineId: params.machineId, projectId: project.projectId, projectName: project.name, toolKey, originKey,
          title: "项目工具与渠道策略", docRelPath: doc.docRelPath, description: redactSecrets(strategy).slice(0, 1200),
        });
      }
      let inCandidateSection = false;
      let inAutomationSection = false;
      for (const line of doc.content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^#{2,4}\s+/.test(trimmed)) {
          inAutomationSection = AUTOMATION_HEADING_RE.test(trimmed);
          inCandidateSection = !inAutomationSection && CANDIDATE_HEADING_RE.test(trimmed);
          continue;
        }
        if (inAutomationSection) continue;
        const parsed = parseToolLine(trimmed, {
          machineId: params.machineId || "local",
          project,
          docRelPath: doc.docRelPath,
          inCandidateSection,
        });
        if (!parsed) continue;
        const existing = byOrigin.get(parsed.originKey);
        if (!existing) {
          byOrigin.set(parsed.originKey, parsed);
        } else {
          const base = existing.candidate && !parsed.candidate ? parsed : existing;
          const merged: ParsedProjectExternalTool = {
            ...base,
            ...(parsed.entryRelPath ?? existing.entryRelPath ? { entryRelPath: parsed.entryRelPath ?? existing.entryRelPath } : {}),
            ...(parsed.promotedTo ?? existing.promotedTo ? { promotedTo: parsed.promotedTo ?? existing.promotedTo } : {}),
            ...(parsed.evidenceRef ?? existing.evidenceRef ? { evidenceRef: parsed.evidenceRef ?? existing.evidenceRef } : {}),
            ...(parsed.observedAt ?? existing.observedAt ? { observedAt: parsed.observedAt ?? existing.observedAt } : {}),
          };
          if (!existing.candidate || !parsed.candidate) delete merged.candidate;
          byOrigin.set(parsed.originKey, merged);
        }
      }
      results.push(...byOrigin.values());
    } catch (err) {
      console.warn("[projectHarnessTools] parse tool doc failed:", project.projectId, doc.docRelPath, err);
      params.onReadError?.(project.projectId, doc.docRelPath, err instanceof Error ? err.message : String(err));
    }
  }
  return results;
}

export function listProjectDeclaredAutomations(params: {
  projects: Array<ProjectInput>;
  dataDir?: string;
  onReadError?: (projectId: string, docRelPath: string, reason: string) => void;
}): ParsedProjectDeclaredAutomation[] {
  const results: ParsedProjectDeclaredAutomation[] = [];
  for (const project of params.projects) {
    const doc = readProjectToolDoc(project, params.dataDir, params.onReadError);
    if (!doc) continue;
    try {
      const seen = new Set<string>();
      let inAutomationSection = false;
      for (const line of doc.content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^#{2,3}\s+/.test(trimmed)) {
          inAutomationSection = AUTOMATION_HEADING_RE.test(trimmed);
          continue;
        }
        const markerMatch = AUTOMATION_MARKER_RE.exec(trimmed);
        if (!inAutomationSection && !markerMatch) continue;
        if (!/^[-*+]\s+/.test(trimmed) && !markerMatch) continue;
        const attrs = { ...parseKeyValues(trimmed), ...(markerMatch ? parseKeyValues(markerMatch[1]!) : {}) };
        const withoutBullet = trimmed.replace(/^[-*+]\s+/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
        const name = stripTrailingMetadata((withoutBullet.split(/\s*(?:—|--|[:：]|(?=\())/)[0] ?? "").replace(/^`|`$/g, ""));
        if (!name) continue;
        const automationId = `${project.projectId}:${normalizeStableToolId(name)}`;
        if (seen.has(automationId)) continue;
        seen.add(automationId);
        const maxAgeNum = attrs.maxAgeHours ? Number(attrs.maxAgeHours) : undefined;
        results.push({
          automationId,
          projectId: project.projectId,
          projectName: project.name,
          name,
          ...(attrs.cron ? { cronText: attrs.cron } : {}),
          ...(attrs.artifact ? { expectedArtifactPath: attrs.artifact } : {}),
          ...(maxAgeNum !== undefined && Number.isFinite(maxAgeNum) && maxAgeNum > 0 ? { maxAgeHours: maxAgeNum } : {}),
          docRelPath: doc.docRelPath,
        });
      }
    } catch (err) {
      console.warn("[projectHarnessTools] parse automations failed:", project.projectId, doc.docRelPath, err);
      params.onReadError?.(project.projectId, doc.docRelPath, err instanceof Error ? err.message : String(err));
    }
  }
  return results;
}

export function buildExternalProjectToolCatalogEntries(params: {
  localNodeId: string;
  localMachine: string;
  localMachineId: string;
  projects: Array<ProjectInput>;
  dataDir?: string;
}): CapabilityCatalogEntry[] {
  return listProjectExternalTools({
    machineId: params.localMachineId,
    projects: params.projects,
    dataDir: params.dataDir,
  }).map((tool) => ({
    id: `project-tool:${tool.projectId}:${tool.toolKey}`,
    invokeCapabilityId: "list_capability_catalog",
    presetArgs: { projectId: tool.projectId, query: tool.toolKey },
    node: params.localNodeId,
    machine: params.localMachine,
    machineId: tool.machineId,
    projectId: tool.projectId,
    toolKey: tool.toolKey,
    originKey: tool.originKey,
    kind: "tool",
    moduleId: "toolbox",
    title: tool.title,
    description: tool.candidate ? `${tool.description}（待核候选）` : tool.description,
    mutating: false,
    permission: "normal",
    available: !tool.candidate,
    callable: false,
    ...(tool.candidate ? { unavailableReason: "待核候选脚本，尚未确认用途" } : {}),
    source: "project_doc",
    docRelPath: tool.docRelPath,
    ...(tool.entryRelPath ? { entryRelPath: tool.entryRelPath } : {}),
    ...(tool.promotedTo ? { promotedTo: tool.promotedTo } : {}),
    ...(tool.evidenceRef ? { evidenceRef: tool.evidenceRef } : {}),
    ...(tool.observedAt ? { observedAt: tool.observedAt } : {}),
    tags: ["project_doc", "project-tool", tool.projectName, tool.toolKey, ...(tool.candidate ? ["candidate"] : [])],
  }));
}

/**
 * Deduplicates formal toolbox entries against `project_doc` entries scoped by `machineId`
 * so a formal tool on WSL never shadows a same-named project tool on Mac.
 */
export function deduplicateCatalogEntriesByOriginKey(entries: CapabilityCatalogEntry[]): CapabilityCatalogEntry[] {
  const scopeKey = (entry: CapabilityCatalogEntry, key: string) => `${entry.machineId || entry.machine || "local"}::${key}`;
  const formalByOriginKey = new Map<string, CapabilityCatalogEntry>();
  const formalById = new Map<string, CapabilityCatalogEntry>();
  const formalByToolKey = new Map<string, CapabilityCatalogEntry>();

  for (const entry of entries) {
    if (entry.source === "project_doc") continue;
    formalById.set(scopeKey(entry, entry.id), entry);
    if (entry.toolKey) formalByToolKey.set(scopeKey(entry, entry.toolKey), entry);
    if (entry.originKey && !formalByOriginKey.has(scopeKey(entry, entry.originKey))) {
      formalByOriginKey.set(scopeKey(entry, entry.originKey), entry);
    }
  }

  const out: CapabilityCatalogEntry[] = [];
  const seenFormal = new Set<string>();
  const seenDoc = new Set<string>();

  for (const entry of entries) {
    if (entry.source !== "project_doc") {
      if (entry.originKey) {
        const k = scopeKey(entry, entry.originKey);
        if (seenFormal.has(k)) continue;
        seenFormal.add(k);
      }
      out.push(entry);
      continue;
    }
    if (entry.originKey && formalByOriginKey.has(scopeKey(entry, entry.originKey))) continue;
    const promoted = entry.promotedTo?.trim();
    if (promoted) {
      const promotedKey = promoted.replace(/^(?:toolbox|tool):/, "");
      const matched =
        formalById.get(scopeKey(entry, promoted)) ??
        formalById.get(scopeKey(entry, `tool:${promotedKey}`)) ??
        formalById.get(scopeKey(entry, `toolbox:${promotedKey}`)) ??
        formalByToolKey.get(scopeKey(entry, promoted)) ??
        formalByToolKey.get(scopeKey(entry, promotedKey)) ??
        formalByOriginKey.get(scopeKey(entry, promoted));
      if (matched) continue;
      if (entry.originKey) {
        const k = scopeKey(entry, entry.originKey);
        if (seenDoc.has(k)) continue;
        seenDoc.add(k);
      }
      out.push({ ...entry, available: false, callable: false, unavailableReason: `已晋升至正式入口 (${promoted})，请通过正式入口排查` });
      continue;
    }
    if (entry.originKey) {
      const k = scopeKey(entry, entry.originKey);
      if (seenDoc.has(k)) continue;
      seenDoc.add(k);
    }
    out.push(entry);
  }
  return out;
}

function matchesGlobOrSegment(relPath: string, name: string, pattern: string): boolean {
  const trimmed = pattern.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return false;
  if (trimmed.startsWith(".") && !trimmed.includes("/") && !trimmed.includes("*")) {
    return name.toLowerCase().endsWith(trimmed.toLowerCase());
  }
  if (!trimmed.includes("/") && !trimmed.includes("*") && !trimmed.includes("?")) {
    return name === trimmed || relPath.split("/").includes(trimmed);
  }
  const reStr =
    "^" +
    trimmed
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, ".*")
      .replace(/\*\*/g, ".*")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]") +
    "$";
  const re = new RegExp(reStr, "i");
  return re.test(relPath) || (!trimmed.includes("/") && re.test(name));
}

function scanDeclaredToolFiles(
  projectCwd: string,
  roots: readonly string[],
  include: readonly string[],
  exclude: readonly string[],
  docRelPath: string,
): Array<{ relPath: string; absPath: string }> {
  const realRoot = resolveRealProjectRoot(projectCwd);
  if (!realRoot || roots.length === 0) return [];
  const results: Array<{ relPath: string; absPath: string }> = [];
  const seenRel = new Set<string>();
  const visitedDirs = new Set<string>();

  const walk = (dirAbs: string, dirRel: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_FILES) return;
    let realDir: string;
    try { realDir = fs.realpathSync(dirAbs); } catch (err) { console.warn("[projectHarnessTools] realpath failed:", dirAbs, err); return; }
    if (!isStrictlyInside(realRoot, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(realDir, { withFileTypes: true }); } catch (err) { console.warn("[projectHarnessTools] readdir failed:", realDir, err); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) break;
      const entryRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (exclude.some((p) => matchesGlobOrSegment(entryRel, entry.name, p))) continue;
      const entryAbs = path.join(realDir, entry.name);
      try {
        const lstat = fs.lstatSync(entryAbs);
        const resolvedAbs = lstat.isSymbolicLink() ? fs.realpathSync(entryAbs) : entryAbs;
        if (lstat.isSymbolicLink() && !isStrictlyInside(realRoot, resolvedAbs)) continue;
        const stat = lstat.isSymbolicLink() ? fs.statSync(resolvedAbs) : lstat;
        if (stat.isDirectory()) {
          if (depth < MAX_SCAN_DEPTH) walk(resolvedAbs, entryRel, depth + 1);
        } else if (stat.isFile() && !seenRel.has(entryRel) && entryRel !== docRelPath && !entry.name.startsWith(".")) {
          const matched = include.length > 0
            ? include.some((p) => matchesGlobOrSegment(entryRel, entry.name, p))
            : (() => {
                const ext = path.posix.extname(entry.name).toLowerCase();
                if (DEFAULT_SCRIPT_EXTS.has(ext)) return true;
                return !ext && process.platform !== "win32" && (stat.mode & 0o111) !== 0;
              })();
          if (matched) {
            seenRel.add(entryRel);
            results.push({ relPath: entryRel, absPath: resolvedAbs });
          }
        }
      } catch (err) {
        if (!isExpectedFsError(err)) console.warn("[projectHarnessTools] stat failed:", entryAbs, err);
      }
    }
  };

  for (const root of roots) {
    const checked = resolveContainedProjectPath(projectCwd, root, { mustBeDir: true });
    if (checked) walk(checked.absPath, checked.normRel, 0);
  }
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function extractScriptPurpose(absPath: string, relPath: string): string {
  try {
    const fd = fs.openSync(absPath, "r");
    let raw: Buffer;
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0);
      raw = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
    if (!raw.length || raw.includes(0)) return "";
    const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
    const primary = extractDescription(text, path.posix.extname(relPath).toLowerCase());
    if (primary) return primary.replace(/[\r\n]+/g, " ").replace(/<!--[\s\S]*?-->/g, "").trim().slice(0, 160);
    const block = /^\s*(?:#![^\n]*\n)?\s*\/\*+\s*([\s\S]*?)\*\//.exec(text)?.[1];
    const line = block?.split(/\r?\n/).map((l) => l.replace(/^\s*\*+\s?/, "").trim()).find((l) => l && !l.startsWith("@") && /[\p{L}\p{N}]/u.test(l));
    return line ? line.replace(/[\r\n]+/g, " ").replace(/<!--[\s\S]*?-->/g, "").trim().slice(0, 160) : "";
  } catch (err) {
    console.warn("[projectHarnessTools] inspect header failed:", absPath, err);
    return "";
  }
}

function writeFileAtomic(targetAbs: string, content: string): void {
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  const temp = `${targetAbs}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, "utf8");
    fs.renameSync(temp, targetAbs);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function markProjectToolPromoted(params: {
  projectCwd: string;
  dataDir?: string;
  projectId: string;
  originKey: string;
  promotedTo: string;
}): boolean {
  const originKey = params.originKey.trim();
  const promotedTo = params.promotedTo.trim().replace(/[\r\n\s<>]+/g, "");
  if (!params.projectCwd || !params.projectId || !originKey || !promotedTo) return false;
  const config = resolveProjectToolsConfig(params.projectCwd, params.dataDir, params.projectId);
  if (config.docRelPathInvalid || !isValidManagedToolDocPath(params.projectCwd, config.docRelPath)) return false;
  const target = resolveContainedProjectPath(params.projectCwd, config.docRelPath, { mustBeFile: true, rejectSymlinks: true });
  if (!target) return false;

  const existingContent = fs.readFileSync(target.absPath, "utf8");
  const startIdx = existingContent.indexOf(MANAGED_TOOLS_START_MARKER);
  const endIdx = startIdx >= 0 ? existingContent.indexOf(MANAGED_TOOLS_END_MARKER, startIdx) : -1;
  if (startIdx < 0 || endIdx < startIdx) return false;

  const blockEnd = endIdx + MANAGED_TOOLS_END_MARKER.length;
  let matched = false;
  const nextBlock = existingContent.slice(startIdx, blockEnd).split(/\r?\n/).map((line) => {
    const commentMatch = SYN_TOOL_COMMENT_RE.exec(line);
    if (!commentMatch) return line;
    const attrs = parseKeyValues(commentMatch[1]!);
    if (attrs.originKey !== originKey) return line;
    matched = true;
    const body = commentMatch[1]!.trim();
    const updatedBody = /\bpromotedTo=(?:"[^"]+"|'[^']+'|[^\s,;)]+)/.test(body)
      ? body.replace(/\bpromotedTo=(?:"[^"]+"|'[^']+'|[^\s,;)]+)/, `promotedTo=${promotedTo}`)
      : `${body} promotedTo=${promotedTo}`;
    return line.replace(commentMatch[0], `<!-- syn-tool ${updatedBody} -->`);
  }).join("\n");
  if (!matched) return false;
  const nextContent = existingContent.slice(0, startIdx) + nextBlock + existingContent.slice(blockEnd);
  if (nextContent === existingContent) return false;
  writeFileAtomic(target.absPath, nextContent);
  return true;
}

/**
 * Syncs the managed `<!-- SYN:TOOLS:START -->...<!-- SYN:TOOLS:END -->` block ONLY for projects
 * that have a Project Harness (`docs/harness/`), an explicit declaration, or an existing managed block.
 * Never creates `TOOLS.md` for non-Harness projects without declaration, and never overwrites other blocks.
 */
export function syncProjectToolsDoc(params: {
  projectCwd: string;
  projectId: string;
  machineId: string;
  dataDir?: string;
}): ProjectToolsBackfillResult {
  const noop: ProjectToolsBackfillResult = { changed: false, updated: false, addedCount: 0, removedCount: 0 };
  if (!params.projectCwd || !params.projectId) return noop;
  const config = resolveProjectToolsConfig(params.projectCwd, params.dataDir, params.projectId);
  const writeRelPath = config.writeDocRelPath;
  if (config.roots.length === 0 || config.docRelPathInvalid || !isValidManagedToolDocPath(params.projectCwd, writeRelPath)) {
    return noop;
  }

  const target = resolveContainedProjectPath(params.projectCwd, writeRelPath, { allowMissingLeaf: true, rejectSymlinks: true });
  if (!target || (target.exists && target.stat && !target.stat.isFile())) return noop;
  const existingContent = target.exists ? fs.readFileSync(target.absPath, "utf8") : null;
  const hasManagedBlock =
    existingContent !== null &&
    existingContent.includes(MANAGED_TOOLS_START_MARKER) &&
    existingContent.includes(MANAGED_TOOLS_END_MARKER);

  // Stop auto-writing `TOOLS.md` for projects that have neither Harness nor explicit declaration nor existing managed block.
  if (!config.hasHarness && !config.explicit && !hasManagedBlock) {
    return noop;
  }

  const scannedFiles = scanDeclaredToolFiles(params.projectCwd, config.roots, config.include, config.exclude, writeRelPath);
  if (scannedFiles.length === 0 && !hasManagedBlock) return noop;

  const preserved = new Map<string, { description?: string; promotedTo?: string; evidence?: string }>();
  if (existingContent) {
    for (const line of existingContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      const commentMatch = SYN_TOOL_COMMENT_RE.exec(trimmed);
      const attrs = parseKeyValues(commentMatch ? commentMatch[1]! : trimmed);
      const entryRaw = attrs.entry ?? /`([^`]+)`/.exec(trimmed)?.[1] ?? /\[[^\]]+\]\(([^)]+)\)/.exec(trimmed)?.[1];
      const entryNorm = entryRaw ? normalizeProjectRelPath(entryRaw) : "";
      if (!entryNorm) continue;
      const sepMatch = /(?:`[^`]+`|\[[^\]]+\]\([^)]+\))\s*(?:—|--|[-:：])\s*(.+)$/.exec(trimmed.replace(/<!--[\s\S]*?-->/g, "").trim());
      const desc = sepMatch?.[1]?.replace(/\(\s*(?:originKey|entry|promotedTo|evidence|observedAt|candidate)=[^)]*\)\s*$/i, "").trim() ?? "";
      const prev = preserved.get(entryNorm) ?? {};
      preserved.set(entryNorm, {
        description: (desc && desc !== CANDIDATE_PLACEHOLDER_DESC ? desc : "") || prev.description,
        promotedTo: attrs.promotedTo || prev.promotedTo,
        evidence: attrs.evidence || prev.evidence,
      });
    }
  }

  const activeLines: string[] = [];
  const candidateLines: string[] = [];
  const machineId = params.machineId || "local";
  for (const file of scannedFiles) {
    const prev = preserved.get(file.relPath);
    const originKey = `${machineId}/${params.projectId}/${normalizeStableToolId(file.relPath)}`;
    const desc = prev?.description?.trim() || extractScriptPurpose(file.absPath, file.relPath);
    const meta = [
      `originKey=${originKey}`,
      `entry=${file.relPath}`,
      ...(prev?.promotedTo ? [`promotedTo=${prev.promotedTo}`] : []),
      ...(prev?.evidence ? [`evidence=${prev.evidence}`] : []),
      ...(!desc ? ["candidate=true"] : []),
    ];
    const bullet = `- \`${file.relPath}\` — ${desc || CANDIDATE_PLACEHOLDER_DESC} <!-- syn-tool ${meta.join(" ")} -->`;
    if (desc) activeLines.push(bullet);
    else candidateLines.push(bullet);
  }

  const blockLines = [MANAGED_TOOLS_START_MARKER, "## 项目工具索引（Syn 自动维护区块）", ""];
  if (activeLines.length > 0) blockLines.push(...activeLines);
  else if (candidateLines.length === 0) blockLines.push("- （当前声明目录下暂无已发现的工具脚本）");
  if (candidateLines.length > 0) {
    if (activeLines.length > 0) blockLines.push("");
    blockLines.push("### 待核候选", "", ...candidateLines);
  }
  blockLines.push(MANAGED_TOOLS_END_MARKER);
  const managedBlock = blockLines.join("\n");

  const nextContent = (() => {
    if (existingContent === null) return `# 项目工具索引\n\n${managedBlock}\n`;
    const startIdx = existingContent.indexOf(MANAGED_TOOLS_START_MARKER);
    const endIdx = startIdx >= 0 ? existingContent.indexOf(MANAGED_TOOLS_END_MARKER, startIdx) : -1;
    if (startIdx >= 0 && endIdx >= startIdx) {
      return `${existingContent.slice(0, startIdx)}${managedBlock}${existingContent.slice(endIdx + MANAGED_TOOLS_END_MARKER.length)}`;
    }
    const trimmedEnd = existingContent.replace(/\s+$/, "");
    return trimmedEnd ? `${trimmedEnd}\n\n${managedBlock}\n` : `${managedBlock}\n`;
  })();

  const updated = existingContent !== nextContent;
  if (updated) writeFileAtomic(target.absPath, nextContent);
  return {
    changed: updated,
    updated,
    docRelPath: writeRelPath,
    addedCount: updated ? scannedFiles.length : 0,
    removedCount: 0,
  };
}

/**
 * Lightweight on-change backfill: runs ONLY when the settled turn (filtered by `runId` when available)
 * actually touched a file inside the project's declared tool roots.
 */
export function maybeBackfillProjectToolsOnChange(
  host: EngineHost,
  thread: ThreadRecord,
  outcome: string,
  opts?: { isReadOnlyOrPlan?: boolean; isIsolatedOrPureLabor?: boolean; runId?: string },
): ProjectToolsBackfillResult {
  const noop: ProjectToolsBackfillResult = { changed: false, updated: false, addedCount: 0, removedCount: 0 };
  if (outcome !== "ok") return noop;
  if (thread.botId && INTERNAL_SYSTEM_BOT_IDS.has(thread.botId)) return noop;
  if (isProjectArchived(host.db, thread.projectId)) return noop;
  if (opts?.isReadOnlyOrPlan || opts?.isIsolatedOrPureLabor) return noop;

  const metaThread = typeof host.meta?.read === "function" ? host.meta.read().threads?.[thread.threadId] : undefined;
  if (metaThread?.worktree?.path) return noop;

  let project: ReturnType<EngineHost["db"]["project"]>;
  try {
    project = host.db.project(thread.projectId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) console.warn("[projectHarnessTools] project lookup failed:", thread.projectId, err);
    return noop;
  }
  if (project.isSystem || project.archived || !project.cwd) return noop;

  const config = resolveProjectToolsConfig(project.cwd, host.dir, project.projectId);
  if ((!config.hasHarness && !config.explicit) || config.roots.length === 0) return noop;

  const rawTouched = typeof host.db.touched === "function" ? host.db.touched(thread.threadId) : [];
  const currentRunId = opts?.runId?.trim() || undefined;
  const hasRunScopedItems = currentRunId ? rawTouched.some((item) => typeof item !== "string" && Boolean(item?.runId)) : false;
  const scopedTouched =
    currentRunId && hasRunScopedItems
      ? rawTouched.filter((item) => typeof item !== "string" && item?.runId === currentRunId)
      : rawTouched;
  const touchedToolRoot = scopedTouched.some((item) => {
    const raw = typeof item === "string" ? item : item?.relPath ?? "";
    const norm = normalizeProjectRelPath(raw);
    return Boolean(norm && config.roots.some((root) => norm === root || norm.startsWith(`${root}/`)));
  });
  if (!touchedToolRoot) return noop;

  return syncProjectToolsDoc({
    projectCwd: project.cwd,
    projectId: project.projectId,
    machineId: project.machineId || "local",
    dataDir: host.dir,
  });
}
