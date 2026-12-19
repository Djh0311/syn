import fs from "node:fs";
import path from "node:path";
import {
  extractCanonicalDiscussionRef,
  normalizeCanonicalDiscussionRef,
  type HarnessTaskPacketDetail,
  type HarnessTaskPacketSummary,
  type PlanConflict,
  type ProjectAwaitingDecisionItem,
  type ProjectHarnessPlanResolution,
  type ProjectSourceLink,
} from "../../shared/contracts/projectHarnessPlan";
import { mergeProjectAwaitingDecisions } from "../memory/overviewDecisions";
import {
  EXTERNAL_HREF_RE,
  type HeadingInfo,
  decodeAnchor,
  extractFirstTitle,
  extractMarkdownLinksFromLine,
  iterateNonFencedLines,
  parseMarkdownStructure,
  parseMistakesByDate,
  parseProjectIdeaBox,
  parseProjectTodoList,
  slugifyHeading,
  stripInlineMarkdown,
  summarizeSection,
} from "./projectPlanMarkdown";

export * from "../../shared/contracts/projectHarnessPlan";
export { parseMistakesByDate, parseProjectIdeaBox, parseProjectTodoList };

type HttpError = Error & { status: number };
type TaskPacketCategory = HarnessTaskPacketSummary["category"];

const HARNESS_REL_ROOT = "docs/harness";
const PACKET_CATEGORY_DIRS: ReadonlyArray<{ dir: string; category: TaskPacketCategory }> = [
  { dir: "leaves", category: "leaf" },
  { dir: "done", category: "done" },
  { dir: "stages", category: "stage" },
  { dir: "handoffs", category: "handoff" },
  { dir: "next", category: "next" },
];
const STAGE_HEADING_RE = /(?:阶段|波|批|stage|phase|wave|milestone|sprint|当前入口|总纲|计划|v\d+\.\d+)/i;
const SKIP_ENTRY_H2_RE = /^(?:待办清单|todo|历史阶段|错题本|mistakes)/i;
const NON_STAGE_H2_RE = /^(?:待办清单|todo|历史阶段|错题本|mistakes|背景|概述|简介|附录|参考|说明|目录|overview|background|appendix|references)\b/i;
const COMPLETED_STAGE_RE = /(?:已完成|已完结|已上线|已归档|已结束|已封板|已废弃|\b(?:done|completed|archived|deprecated)\b)/i;
const ACTIVE_STAGE_RE = /(?:当前入口|当前阶段|进行中|推进中|在任|\bin[\s_-]?progress\b|\bactive\b|\bcurrent\b)/i;
const NON_PLAN_NEXT_FILE_RE = /^(?:00-common-brief|closeout-|review-|audit-|acceptance-|syn-founder-story-|legacy-|old-|archive)/i;
const LEGACY_PLAN_TITLE_RE = /(?:已归档|已废弃|已完结|旧总纲|旧版|\b(?:legacy|archived|deprecated)\b)/i;
const MASTER_GUIDE_RE = /(?:总纲|主计划|主入口|接手只看|接手看|工作清单|全景|唯一入口|master[\s_-]?plan|main[\s_-]?plan|roadmap)/i;
const AUXILIARY_PATH_RE =
  /^(?:\.\/)?(?:reports|handoffs|done)\/|(?:^|\/)(?:PROGRESS|MISTAKES|CHANGELOG|README|ideas)\.md$|(?:^|\/)prototypes?[-_]/i;

const createHttpError = (status: number, message: string): HttpError => Object.assign(new Error(message), { status });
const isErrnoCode = (err: unknown, ...codes: string[]): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && codes.includes(code);
};
const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface ResolvedHarnessRoot {
  harnessAbs: string;
  realHarnessAbs: string;
}

interface SafeHarnessPathResult {
  exists: boolean;
  isFile: boolean;
  absPath: string;
  relToHarness: string;
  relToProject: string;
}

function lstatRejectSymlink(absPath: string, label: string): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absPath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR")) return null;
    throw err;
  }
  if (stat.isSymbolicLink()) throw createHttpError(403, `Symlink forbidden in harness path: ${label}`);
  return stat;
}

function resolveHarnessRoot(projectCwd: string): ResolvedHarnessRoot | null {
  let current = path.resolve(projectCwd);
  for (const seg of ["docs", "harness"]) {
    current = path.join(current, seg);
    const stat = lstatRejectSymlink(current, seg);
    if (!stat || !stat.isDirectory()) return null;
  }
  return { harnessAbs: current, realHarnessAbs: fs.realpathSync(current) };
}

function resolveSafeHarnessPath(
  root: ResolvedHarnessRoot,
  rawRelPath: string,
  options?: { baseRelToHarness?: string; allowProjectPrefix?: boolean },
): SafeHarnessPathResult {
  if (!rawRelPath || rawRelPath.includes("\0")) throw createHttpError(403, "Invalid harness relative path");
  const normalizedSlashes = rawRelPath.replace(/\\/g, "/").trim();
  if (normalizedSlashes.startsWith("/") || /^[A-Za-z]:\//.test(normalizedSlashes) || path.isAbsolute(rawRelPath)) {
    throw createHttpError(403, "Absolute path is forbidden");
  }

  let inputPath = normalizedSlashes.replace(/^(?:\.\/)+/, "");
  const baseSegments = options?.baseRelToHarness
    ? options.baseRelToHarness.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".")
    : [];
  if (options?.allowProjectPrefix && baseSegments.length === 0) {
    if (inputPath === HARNESS_REL_ROOT) throw createHttpError(403, "Cannot read harness root directory");
    if (inputPath.startsWith(`${HARNESS_REL_ROOT}/`)) inputPath = inputPath.slice(HARNESS_REL_ROOT.length + 1);
  }

  const rawSegments = inputPath.split("/");
  const lexicalStack = [...baseSegments];
  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (lexicalStack.length === 0) throw createHttpError(403, `Path escapes docs/harness: ${rawRelPath}`);
      lexicalStack.pop();
    } else {
      lexicalStack.push(seg);
    }
  }
  if (lexicalStack.length === 0) throw createHttpError(403, "Path resolves to harness root directory");

  const relToHarness = lexicalStack.join("/");
  const relToProject = `${HARNESS_REL_ROOT}/${relToHarness}`;
  const finalAbs = path.join(root.harnessAbs, ...lexicalStack);

  const walkStack: string[] = [];
  let missing = false;
  for (const seg of [...baseSegments, ...rawSegments]) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      walkStack.pop();
      missing = false;
      continue;
    }
    walkStack.push(seg);
    if (!missing && !lstatRejectSymlink(path.join(root.harnessAbs, ...walkStack), walkStack.join("/"))) {
      missing = true;
    }
  }
  if (missing) return { exists: false, isFile: false, absPath: finalAbs, relToHarness, relToProject };

  let verifiedAbs = root.harnessAbs;
  let finalStat: fs.Stats | null = null;
  for (const seg of lexicalStack) {
    verifiedAbs = path.join(verifiedAbs, seg);
    finalStat = lstatRejectSymlink(verifiedAbs, relToHarness);
    if (!finalStat) return { exists: false, isFile: false, absPath: finalAbs, relToHarness, relToProject };
  }
  const realCandidate = fs.realpathSync(verifiedAbs);
  if (realCandidate !== root.realHarnessAbs && !realCandidate.startsWith(root.realHarnessAbs + path.sep)) {
    throw createHttpError(403, "Path escapes docs/harness directory");
  }
  return { exists: true, isFile: Boolean(finalStat?.isFile()), absPath: verifiedAbs, relToHarness, relToProject };
}

function readSafeFileText(
  root: ResolvedHarnessRoot,
  rawRelPath: string,
  options?: { baseRelToHarness?: string; allowProjectPrefix?: boolean },
): { resolved: SafeHarnessPathResult; content: string; mtimeMs: number } | null {
  const resolved = resolveSafeHarnessPath(root, rawRelPath, options);
  if (!resolved.exists || !resolved.isFile) return null;
  const stat = lstatRejectSymlink(resolved.absPath, resolved.relToHarness);
  if (!stat || !stat.isFile()) return null;
  return { resolved, content: fs.readFileSync(resolved.absPath, "utf8"), mtimeMs: stat.mtimeMs };
}

const HANDOFF_FILENAME_DATE_RE = /(20\d{2}-\d{2}-\d{2})/;

export { extractCanonicalDiscussionRef, normalizeCanonicalDiscussionRef };

/**
 * Lightweight lookup for the newest handoff document in `docs/harness/handoffs/`.
 * Extracts `YYYY-MM-DD` anywhere in the filename (e.g. `2026-12-16-*.md` and `handoff-2026-12-16-*.md`),
 * ranking dated files ahead of undated legacy files (`v025-*`), then by `mtimeMs` desc, then filename desc.
 * Never reads file bodies and always refuses symlinks.
 */
export function findLatestHarnessHandoff(projectCwd: string): string | null {
  const root = resolveHarnessRoot(projectCwd);
  if (!root) return null;
  return findLatestHarnessHandoffInRoot(root);
}

function findLatestHarnessHandoffInRoot(root: ResolvedHarnessRoot): string | null {
  const dirAbs = path.join(root.harnessAbs, "handoffs");
  let dirStat: fs.Stats | null;
  try {
    dirStat = lstatRejectSymlink(dirAbs, "handoffs");
  } catch (err) {
    if ((err as Partial<HttpError>)?.status === 403) return null;
    throw err;
  }
  if (!dirStat || !dirStat.isDirectory()) return null;
  const candidates: Array<{ name: string; date: string | null; mtimeMs: number }> = [];
  for (const name of fs.readdirSync(dirAbs)) {
    if (name.startsWith(".") || !name.toLowerCase().endsWith(".md") || name.toLowerCase() === "readme.md") continue;
    const childAbs = path.join(dirAbs, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(childAbs);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT", "ENOTDIR")) continue;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    const date = HANDOFF_FILENAME_DATE_RE.exec(name)?.[1] ?? null;
    candidates.push({ name, date, mtimeMs: stat.mtimeMs });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    if (a.date && b.date && a.date !== b.date) return compareAscii(b.date, a.date);
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return compareAscii(b.name, a.name);
  });
  return `${HARNESS_REL_ROOT}/handoffs/${candidates[0]!.name}`;
}

export interface ResolveProjectHarnessPlanOptions {
  overviewAwaiting?: readonly ProjectAwaitingDecisionItem[];
  resolvedDecisionIds?: ReadonlySet<string>;
}

interface UpdatedFileCandidate {
  relPath: string;
  label: string;
  mtimeMs: number;
}

function pickLatestUpdatedMeta(candidates: readonly UpdatedFileCandidate[]): {
  lastUpdatedAt: string | null;
  lastUpdatedRelPath: string | null;
  lastUpdatedLabel: string | null;
} {
  let latest: UpdatedFileCandidate | null = null;
  for (const c of candidates) {
    if (!Number.isFinite(c.mtimeMs)) continue;
    if (!latest || c.mtimeMs > latest.mtimeMs) latest = c;
  }
  if (!latest) return { lastUpdatedAt: null, lastUpdatedRelPath: null, lastUpdatedLabel: null };
  return {
    lastUpdatedAt: new Date(latest.mtimeMs).toISOString(),
    lastUpdatedRelPath: latest.relPath,
    lastUpdatedLabel: latest.label,
  };
}

function extractLinkedThreadId(markdown: string): string | null {
  let found: string | null = null;
  const metaRe =
    /^(?:[-*]\s*)?(?:\*\*)?(?:linkedThreadId|threadId|thread_id|conversationId|conversation_id|conversation|主管对话|关联对话|原对话)(?:\*\*)?\s*[:：]\s*`?(?:thread:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{8,64})`?/i;
  const inlineRe = /\bthread:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{8,64})\b/i;
  iterateNonFencedLines(markdown, (line) => {
    const match = metaRe.exec(line.trim()) ?? inlineRe.exec(line);
    if (match) {
      found = match[1];
      return false;
    }
    return undefined;
  });
  return found;
}

function inferCategoryFromRelToHarness(relToHarness: string): TaskPacketCategory {
  const first = relToHarness.split("/")[0];
  return PACKET_CATEGORY_DIRS.find((e) => e.dir === first)?.category ?? "next";
}

function collectMarkdownFilesRecursive(
  root: ResolvedHarnessRoot,
  dirRelToHarness: string,
  category: TaskPacketCategory,
  out: HarnessTaskPacketSummary[],
): void {
  const dirAbs = path.join(root.harnessAbs, ...dirRelToHarness.split("/"));
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dirAbs);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT", "ENOTDIR")) return;
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

  for (const name of fs.readdirSync(dirAbs).sort(compareAscii)) {
    if (name.startsWith(".")) continue;
    const childRel = `${dirRelToHarness}/${name}`;
    const childAbs = path.join(dirAbs, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(childAbs);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT", "ENOTDIR")) continue;
      throw err;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectMarkdownFilesRecursive(root, childRel, category, out);
      continue;
    }
    if (!stat.isFile() || !name.toLowerCase().endsWith(".md") || name.toLowerCase() === "readme.md") continue;
    const content = fs.readFileSync(childAbs, "utf8");
    out.push({
      relPath: `${HARNESS_REL_ROOT}/${childRel}`,
      category,
      title: extractFirstTitle(content, name.replace(/\.md$/i, "")),
      linkedThreadId: extractLinkedThreadId(content),
    });
  }
}

export function listHarnessTaskPackets(projectCwd: string): HarnessTaskPacketSummary[] {
  const root = resolveHarnessRoot(projectCwd);
  if (!root) return [];
  const packets: HarnessTaskPacketSummary[] = [];
  for (const { dir, category } of PACKET_CATEGORY_DIRS) collectMarkdownFilesRecursive(root, dir, category, packets);
  return packets.sort((a, b) => compareAscii(a.relPath, b.relPath));
}

export function readHarnessTaskPacket(projectCwd: string, relPath: string): HarnessTaskPacketDetail {
  const root = resolveHarnessRoot(projectCwd);
  if (!root) throw createHttpError(404, "Task packet not found");
  const resolved = resolveSafeHarnessPath(root, relPath, { allowProjectPrefix: true });
  if (!resolved.exists || !resolved.isFile) throw createHttpError(404, "Task packet not found");
  const content = fs.readFileSync(resolved.absPath, "utf8");
  const links: ProjectSourceLink[] = [];
  iterateNonFencedLines(content, (line) => {
    links.push(...extractMarkdownLinksFromLine(line, resolved.relToProject));
  });
  return {
    relPath: resolved.relToProject,
    category: inferCategoryFromRelToHarness(resolved.relToHarness),
    title: extractFirstTitle(content, path.posix.basename(resolved.relToHarness).replace(/\.md$/i, "")),
    linkedThreadId: extractLinkedThreadId(content),
    content,
    links,
  };
}

interface MasterEntryLinkCandidate {
  rawHref: string;
  pathPart: string;
  anchor: string | null;
  explicitMaster: boolean;
}

function findMasterEntryLinks(planMarkdown: string): {
  primary: MasterEntryLinkCandidate | null;
  competing: MasterEntryLinkCandidate[];
} {
  let seenH2 = false;
  let inEntryH2 = false;
  const candidateLines: string[] = [];
  iterateNonFencedLines(planMarkdown, (line) => {
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = h[1].length;
      if (level === 1) return undefined;
      if (level === 2) {
        if (seenH2 || SKIP_ENTRY_H2_RE.test(stripInlineMarkdown(h[2]))) return false;
        seenH2 = true;
        inEntryH2 = true;
        return undefined;
      }
      return inEntryH2 && level >= 3 ? false : undefined;
    }
    if (!seenH2 || inEntryH2) candidateLines.push(line);
    return undefined;
  });

  const allCandidates: MasterEntryLinkCandidate[] = [];
  const linkRe = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  const bareMdRe =
    /`([^`\s]+?\.md(?:#[^`\s]+)?)`|(?:^|[\s:：=(（])((?:docs\/harness\/)?(?:\.\.?\/)?[A-Za-z0-9._\u4e00-\u9fa5-]+(?:\/[A-Za-z0-9._\u4e00-\u9fa5-]+)*\.md(?:#[^\s,，。！？；;）)`]+)?)/g;

  const pushCandidateHref = (rawHrefInput: string, explicitMaster: boolean): void => {
    const rawHref = rawHrefInput.trim().replace(/^<(.+)>$/, "$1");
    if (!rawHref || EXTERNAL_HREF_RE.test(rawHref)) return;
    const hashIdx = rawHref.indexOf("#");
    const rawPathPart = hashIdx >= 0 ? rawHref.slice(0, hashIdx).trim() : rawHref;
    const pathPart = rawPathPart.replace(/^(?:\.\/)?docs\/harness\//i, "");
    const rawAnchor = hashIdx >= 0 ? rawHref.slice(hashIdx + 1).trim() : "";
    const anchor = rawAnchor ? decodeAnchor(rawAnchor) : null;
    const isLocalMd = (!pathPart && Boolean(anchor)) || pathPart.toLowerCase().endsWith(".md");
    if (!isLocalMd) return;
    const normPath = pathPart ? path.posix.normalize(pathPart.replace(/\\/g, "/")) : "plan.md";
    if (AUXILIARY_PATH_RE.test(normPath)) return;
    allCandidates.push({
      rawHref,
      pathPart: pathPart || "plan.md",
      anchor,
      explicitMaster,
    });
  };

  for (const line of candidateLines) {
    const clauses = line.split(/[。！？；;，,]/);
    for (const clause of clauses) {
      const clauseHasGuide = MASTER_GUIDE_RE.test(clause);
      linkRe.lastIndex = 0;
      let matchedMdLink = false;
      let m: RegExpExecArray | null;
      while ((m = linkRe.exec(clause)) !== null) {
        matchedMdLink = true;
        pushCandidateHref(m[2], MASTER_GUIDE_RE.test(m[1].trim()) || clauseHasGuide);
      }
      if (!matchedMdLink) {
        bareMdRe.lastIndex = 0;
        let bm: RegExpExecArray | null;
        while ((bm = bareMdRe.exec(clause)) !== null) {
          const rawTarget = (bm[1] || bm[2] || "").trim();
          if (rawTarget) pushCandidateHref(rawTarget, clauseHasGuide);
        }
      }
    }
  }

  const dedupe = (list: MasterEntryLinkCandidate[]): MasterEntryLinkCandidate[] => {
    const seen = new Set<string>();
    const out: MasterEntryLinkCandidate[] = [];
    for (const item of list) {
      const key = `${path.posix.normalize(item.pathPart.replace(/\\/g, "/"))}#${(item.anchor ?? "").toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  };

  const explicit = dedupe(allCandidates.filter((c) => c.explicitMaster));
  if (explicit.length > 0) {
    return { primary: explicit[0], competing: explicit.length >= 2 ? explicit : [] };
  }
  const fallback = dedupe(allCandidates);
  return { primary: fallback[0] ?? null, competing: fallback.length >= 2 ? fallback : [] };
}

function findEntryHeading(markdown: string): string | null {
  let heading: string | null = null;
  iterateNonFencedLines(markdown, (line) => {
    const h = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const clean = stripInlineMarkdown(h[1]);
      if (!SKIP_ENTRY_H2_RE.test(clean)) {
        heading = clean;
        return false;
      }
    }
    return undefined;
  });
  return heading;
}

function matchAnchorInDocument(markdown: string, anchor: string) {
  const { lines, headings, explicitAnchors } = parseMarkdownStructure(markdown);
  const needle = anchor.trim().toLowerCase();
  const needleSlug = slugifyHeading(anchor);
  const matches: Array<{ lineIndex: number; heading: HeadingInfo | null }> = [];
  const matchedLines = new Set<number>();

  for (const exp of explicitAnchors) {
    if (exp.id.toLowerCase() === needle) {
      matches.push({ lineIndex: exp.attachedHeading?.lineIndex ?? exp.lineIndex, heading: exp.attachedHeading });
      if (exp.attachedHeading) matchedLines.add(exp.attachedHeading.lineIndex);
    }
  }
  for (const h of headings) {
    if (matchedLines.has(h.lineIndex)) continue;
    if (h.slug === needle || (needleSlug && h.slug === needleSlug) || h.cleanText.toLowerCase() === needle) {
      matches.push({ lineIndex: h.lineIndex, heading: h });
    }
  }
  return { matches, lines };
}

function selectUnanchoredStageHeading(
  markdown: string,
  sourceRelPath: string,
  sources: string[],
  conflicts: PlanConflict[],
): { heading: string | null; lineIndex: number } {
  const { headings } = parseMarkdownStructure(markdown);
  const h2s = headings.filter((h) => h.level === 2 && !NON_STAGE_H2_RE.test(h.cleanText));
  if (h2s.length === 0) return { heading: null, lineIndex: 0 };

  const open = h2s.filter((h) => !COMPLETED_STAGE_RE.test(h.cleanText));
  if (open.length === 0) {
    conflicts.push({
      code: "ambiguous_stage",
      message: `${sourceRelPath} 未指定 #anchor 且候选阶段标题均已标为完结，请确认当前阶段`,
      sources,
    });
    return { heading: null, lineIndex: 0 };
  }

  const explicitActive = open.filter((h) => ACTIVE_STAGE_RE.test(h.cleanText));
  if (explicitActive.length === 1) {
    return { heading: explicitActive[0]!.cleanText, lineIndex: explicitActive[0]!.lineIndex };
  }
  if (explicitActive.length >= 2) {
    if (!conflicts.some((c) => c.code === "ambiguous_stage")) {
      conflicts.push({
        code: "ambiguous_stage",
        message: `${sourceRelPath} 未指定 #anchor 且存在多个标为当前/进行中的阶段标题：${explicitActive.map((h) => h.cleanText).join("、")}`,
        sources,
      });
    }
    return { heading: explicitActive[0]!.cleanText, lineIndex: explicitActive[0]!.lineIndex };
  }

  const stageOpen = open.filter((h) => STAGE_HEADING_RE.test(h.cleanText));
  const pool = stageOpen.length > 0 ? stageOpen : open;
  if (pool.length >= 2 && !conflicts.some((c) => c.code === "ambiguous_stage")) {
    conflicts.push({
      code: "ambiguous_stage",
      message: `${sourceRelPath} 未指定 #anchor 且存在多个未完结候选阶段标题：${pool.map((h) => h.cleanText).join("、")}`,
      sources,
    });
  }
  return { heading: pool[0]!.cleanText, lineIndex: pool[0]!.lineIndex };
}

function checkNewerUnreferencedNextPlans(
  root: ResolvedHarnessRoot,
  entryPlanRelPath: string,
  planContent: string,
  planMtimeMs: number,
  targetRelToProject: string,
  targetMtimeMs: number,
  conflicts: PlanConflict[],
): void {
  const nextDirAbs = path.join(root.harnessAbs, "next");
  let dirStat: fs.Stats | null;
  try {
    dirStat = lstatRejectSymlink(nextDirAbs, "next");
  } catch {
    return;
  }
  if (!dirStat || !dirStat.isDirectory()) return;

  const baselineMtimeMs = Math.max(planMtimeMs, targetMtimeMs);
  const newerRelPaths: string[] = [];
  for (const name of fs.readdirSync(nextDirAbs).sort(compareAscii)) {
    if (name.startsWith(".") || !name.toLowerCase().endsWith(".md") || name.toLowerCase() === "readme.md") continue;
    const relToHarness = `next/${name}`;
    const relToProject = `${HARNESS_REL_ROOT}/${relToHarness}`;
    if (relToProject === targetRelToProject) continue;
    if (AUXILIARY_PATH_RE.test(relToHarness) || NON_PLAN_NEXT_FILE_RE.test(name)) continue;
    if (planContent.includes(name)) continue;

    const childAbs = path.join(nextDirAbs, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(childAbs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.mtimeMs <= baselineMtimeMs + 1000) continue;

    const childTitle = extractFirstTitle(fs.readFileSync(childAbs, "utf8"), name);
    if (LEGACY_PLAN_TITLE_RE.test(childTitle)) continue;
    newerRelPaths.push(relToProject);
  }

  if (newerRelPaths.length > 0) {
    conflicts.push({
      code: "ambiguous_stage",
      message: `发现 docs/harness/next/ 下有未挂入 plan.md 的更新方案文件（${newerRelPaths.join("、")}），请核对是否漏改入口`,
      sources: [entryPlanRelPath, targetRelToProject, ...newerRelPaths],
    });
  }
}

function detectAmbiguousStages(markdown: string): string[] {
  const { headings } = parseMarkdownStructure(markdown);
  const groups = new Map<string, string[]>();
  for (const h of headings) {
    if (h.level !== 2 && h.level !== 3) continue;
    if (h.level === 3 && !STAGE_HEADING_RE.test(h.cleanText)) continue;
    const key = h.cleanText.normalize("NFKC").toLowerCase();
    if (key) groups.set(key, [...(groups.get(key) ?? []), h.cleanText]);
  }
  return Array.from(groups.values()).filter((l) => l.length >= 2).map((l) => l[0]);
}

function extractFilePathsFromText(text: string): string[] {
  const paths: string[] = [];
  const re = /`([^`]+)`|(?:^|[\s,，、;；])((?:src|tests|docs|scripts|\.harness)\/[A-Za-z0-9._/*-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = (m[1] || m[2] || "").trim().replace(/[),.;:]+$/, "");
    if (raw && (raw.includes("/") || /\.[a-z0-9]{1,5}$/i.test(raw))) paths.push(raw.replace(/^\.\//, ""));
  }
  return paths;
}

function scopesOverlap(a: string, b: string): boolean {
  const na = a.replace(/\/\*+$/, "").replace(/\/+$/, "");
  const nb = b.replace(/\/\*+$/, "").replace(/\/+$/, "");
  return Boolean(na && nb && (na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`)));
}

interface DeclaredPlanLink {
  relPath: string;
  anchor: string | null;
}

interface ParsedLeafMeta {
  summary: HarnessTaskPacketSummary;
  declaredPlanLinks: DeclaredPlanLink[];
  declaredStage: string | null;
  hasParallelMarker: boolean;
  parallelLane: string | null;
  claimsSolePrimary: boolean;
  writeScopes: string[];
}

function parseLeafMetadata(root: ResolvedHarnessRoot, summary: HarnessTaskPacketSummary): ParsedLeafMeta {
  const content = readSafeFileText(root, summary.relPath.slice(HARNESS_REL_ROOT.length + 1))?.content ?? "";
  const declaredPlanLinks: DeclaredPlanLink[] = [];
  let declaredStage: string | null = null;
  let hasParallelMarker = false;
  let parallelLane: string | null = null;
  let claimsSolePrimary = false;
  const writeScopes: string[] = [];

  const planRe = /(?:总纲|主计划|计划入口|所属总纲|阶段文档|master[\s_-]?plan|plan[\s_-]?entry|stage[\s_-]?doc)\s*[:：]/i;
  const stageRe = /^(?:[-*]\s*)?(?:\*\*)?(?:当前阶段|所属阶段|主阶段|阶段|stage|phase)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const parallelRe = /^(?:[-*]\s*)?(?:\*\*)?(?:并行分工|并行轨道|并行|施工包|子包|独立线|lane|track|parallel|slice)(?:\*\*)?\s*[:：]\s*(.+)$/i;
  const scopeRe = /^(?:[-*]\s*)?(?:\*\*)?(?:写入范围|改动范围|文件白名单|修改文件|write[\s_-]?scope|files|whitelist)(?:\*\*)?\s*[:：]\s*(.*)$/i;
  let inWriteScope = false;
  let scopeLevel = 0;

  iterateNonFencedLines(content, (line) => {
    const trimmed = line.trim();
    const h = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (h) {
      const clean = stripInlineMarkdown(h[2]);
      if (inWriteScope && h[1].length <= scopeLevel) inWriteScope = false;
      if (/(?:写入范围|改动范围|文件白名单|修改文件|write[\s_-]?scope|whitelist)/i.test(clean)) {
        inWriteScope = true;
        scopeLevel = h[1].length;
      }
      if (/(?:并行|施工包|子包|独立线|\blane\b|\btrack\b|\bwave\d+-[a-z]\d*\b)/i.test(clean)) {
        hasParallelMarker = true;
        parallelLane ??= clean;
      }
      if (/(?:唯一主阶段|当前唯一阶段|sole\s+primary)/i.test(clean)) claimsSolePrimary = true;
      return;
    }

    if (/(?:唯一主阶段|当前唯一阶段|sole\s+primary)/i.test(trimmed)) claimsSolePrimary = true;
    if (planRe.test(trimmed)) {
      const links = extractMarkdownLinksFromLine(trimmed, summary.relPath);
      for (const link of links) {
        if (link.resolvedRelPath?.toLowerCase().endsWith(".md")) {
          declaredPlanLinks.push({ relPath: link.resolvedRelPath, anchor: link.anchor ?? null });
        }
      }
      if (links.length === 0) {
        const bare = trimmed.match(/`?((?:docs\/harness\/)?(?:\.\.\/)?[\w./-]+\.md)(?:#([^\s`]+))?`?/i);
        if (bare) {
          const relPath = bare[1].startsWith("docs/harness/")
            ? path.posix.normalize(bare[1])
            : path.posix.normalize(path.posix.join(path.posix.dirname(summary.relPath), bare[1]));
          declaredPlanLinks.push({ relPath, anchor: bare[2] ? decodeAnchor(bare[2]) : null });
        }
      }
    }
    const sm = stageRe.exec(trimmed);
    if (sm && !declaredStage) declaredStage = stripInlineMarkdown(sm[1]) || null;
    const pm = parallelRe.exec(trimmed);
    if (pm) {
      hasParallelMarker = true;
      parallelLane = stripInlineMarkdown(pm[1]);
    }
    const sc = scopeRe.exec(trimmed);
    if (sc) {
      writeScopes.push(...extractFilePathsFromText(sc[1]));
      return;
    }
    if (inWriteScope && /^[-*+]\s+/.test(trimmed)) writeScopes.push(...extractFilePathsFromText(trimmed));
  });

  const uniqueLinks = new Map<string, DeclaredPlanLink>();
  for (const item of declaredPlanLinks) {
    uniqueLinks.set(`${item.relPath}#${(item.anchor ?? "").toLowerCase()}`, item);
  }
  return {
    summary,
    declaredPlanLinks: Array.from(uniqueLinks.values()),
    declaredStage,
    hasParallelMarker,
    parallelLane,
    claimsSolePrimary,
    writeScopes: Array.from(new Set(writeScopes)),
  };
}

interface MasterPlanContext {
  relPath: string | null;
  anchor: string | null;
  content: string | null;
  sectionRange: { start: number; end: number } | null;
  currentStage: string | null;
}

const CN_NUM_MAP: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseStageOrdinal(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed in CN_NUM_MAP) return CN_NUM_MAP[trimmed];
  return null;
}

function extractStageNumbers(text: string | null): Set<number> {
  const nums = new Set<number>();
  if (!text) return nums;
  const cnRe = /第\s*([零一二两三四五六七八九十\d]+)\s*(?:波|阶段)/g;
  const enRe = /\b(?:phase|wave|stage)[\s_-]*(\d+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = cnRe.exec(text)) !== null) {
    const n = parseStageOrdinal(m[1]);
    if (n !== null) nums.add(n);
  }
  while ((m = enRe.exec(text)) !== null) {
    nums.add(Number(m[1]));
  }
  return nums;
}

function isAnchorInsideMasterSection(masterCtx: MasterPlanContext, leafAnchor: string): boolean {
  if (!masterCtx.anchor) return true;
  if (leafAnchor.toLowerCase() === masterCtx.anchor.toLowerCase()) return true;
  if (!masterCtx.content || !masterCtx.sectionRange) return false;
  const { matches } = matchAnchorInDocument(masterCtx.content, leafAnchor);
  return matches.some((m) => m.lineIndex >= masterCtx.sectionRange!.start && m.lineIndex < masterCtx.sectionRange!.end);
}

function checkLeafConflicts(
  root: ResolvedHarnessRoot,
  activeLeaves: HarnessTaskPacketSummary[],
  entryPlanRelPath: string | null,
  masterCtx: MasterPlanContext,
  conflicts: PlanConflict[],
): void {
  if (activeLeaves.length === 0) return;
  const parsed = activeLeaves.map((leaf) => parseLeafMetadata(root, leaf));
  const masterStageNums = extractStageNumbers(masterCtx.currentStage);

  for (const leaf of parsed) {
    let flaggedMismatch = false;
    for (const target of leaf.declaredPlanLinks) {
      if (target.relPath === entryPlanRelPath) continue;
      if (masterCtx.relPath && target.relPath !== masterCtx.relPath) {
        conflicts.push({
          code: "leaf_plan_mismatch",
          message: `活动任务卡 ${leaf.summary.relPath} 指向 ${target.relPath}，与主入口总纲 ${masterCtx.relPath} 不一致`,
          sources: [entryPlanRelPath ?? HARNESS_REL_ROOT, masterCtx.relPath, leaf.summary.relPath, target.relPath],
        });
        flaggedMismatch = true;
      } else if (
        masterCtx.relPath &&
        target.relPath === masterCtx.relPath &&
        target.anchor &&
        masterCtx.anchor &&
        !isAnchorInsideMasterSection(masterCtx, target.anchor)
      ) {
        const masterRef = `${masterCtx.relPath}#${masterCtx.anchor}`;
        const leafRef = `${target.relPath}#${target.anchor}`;
        conflicts.push({
          code: "leaf_plan_mismatch",
          message: `活动任务卡 ${leaf.summary.relPath} 指向 ${leafRef}，与主入口阶段 ${masterRef} 冲突`,
          sources: [entryPlanRelPath ?? HARNESS_REL_ROOT, masterRef, leaf.summary.relPath, leafRef],
        });
        flaggedMismatch = true;
      }
    }
    if (!flaggedMismatch && masterStageNums.size > 0 && leaf.declaredStage) {
      const leafStageNums = extractStageNumbers(leaf.declaredStage);
      if (leafStageNums.size > 0 && !Array.from(leafStageNums).some((n) => masterStageNums.has(n))) {
        conflicts.push({
          code: "leaf_plan_mismatch",
          message: `活动任务卡 ${leaf.summary.relPath} 声明阶段「${leaf.declaredStage}」，与当前主阶段「${masterCtx.currentStage}」不一致`,
          sources: [entryPlanRelPath ?? HARNESS_REL_ROOT, leaf.summary.relPath],
        });
      }
    }
  }
  if (parsed.length < 2) return;

  const reasons: string[] = [];
  const overlaps: string[] = [];
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      for (const sa of parsed[i].writeScopes) {
        for (const sb of parsed[j].writeScopes) {
          if (scopesOverlap(sa, sb)) overlaps.push(`${sa} ↔ ${sb}`);
        }
      }
    }
  }
  if (overlaps.length > 0) reasons.push(`写入范围重叠（${Array.from(new Set(overlaps)).slice(0, 3).join("、")}）`);

  const stages = Array.from(
    new Set(parsed.map((l) => (l.declaredStage ? l.declaredStage.normalize("NFKC").toLowerCase().trim() : "")).filter(Boolean)),
  );
  if (stages.length >= 2) reasons.push(`活动任务卡声明互斥阶段（${stages.join(" vs ")}）`);
  if (parsed.filter((l) => l.claimsSolePrimary).length >= 2) reasons.push("多张活动任务卡各自宣称唯一主阶段");

  const hasParallelCoord =
    parsed.every((l) => l.hasParallelMarker) &&
    new Set(parsed.map((l) => l.parallelLane).filter(Boolean)).size === parsed.length;
  const hasDisjointScopes = parsed.every((l) => l.writeScopes.length > 0) && overlaps.length === 0;
  if (reasons.length === 0 && !hasParallelCoord && !hasDisjointScopes) {
    reasons.push("同时存在多张活动任务卡且缺少明确的并行分工或互斥写入范围标识");
  }
  if (reasons.length > 0) {
    conflicts.push({
      code: "parallel_leaves_conflict",
      message: `并行任务卡存在冲突：${reasons.join("；")}`,
      sources: parsed.map((l) => l.summary.relPath),
    });
  }
}

function hasAnyHarnessDocs(root: ResolvedHarnessRoot): boolean {
  for (const file of ["plan.md", "ideas.md", "MISTAKES.md"]) {
    if (lstatRejectSymlink(path.join(root.harnessAbs, file), file)?.isFile()) return true;
  }
  const probe: HarnessTaskPacketSummary[] = [];
  for (const { dir, category } of PACKET_CATEGORY_DIRS) {
    collectMarkdownFilesRecursive(root, dir, category, probe);
    if (probe.length > 0) return true;
  }
  return false;
}

export function resolveProjectHarnessPlan(
  projectCwd: string,
  options?: ResolveProjectHarnessPlanOptions,
): ProjectHarnessPlanResolution {
  const overviewAwaiting = options?.overviewAwaiting ?? [];
  const resolvedDecisionIds = options?.resolvedDecisionIds;
  const root = resolveHarnessRoot(projectCwd);
  if (!root || !hasAnyHarnessDocs(root)) {
    return {
      status: "absent",
      entryPlanRelPath: null,
      masterPlan: null,
      currentStage: null,
      activeLeaves: [],
      todos: [],
      ideas: [],
      recentMistakes: [],
      conflicts: [],
      lastUpdatedAt: null,
      lastUpdatedRelPath: null,
      lastUpdatedLabel: null,
      latestHandoffRelPath: null,
      awaitingDecisions: mergeProjectAwaitingDecisions(overviewAwaiting, [], resolvedDecisionIds),
    };
  }

  const latestHandoffRelPath = findLatestHarnessHandoffInRoot(root);
  const updatedCandidates: UpdatedFileCandidate[] = [];
  const conflicts: PlanConflict[] = [];
  const activeLeaves: HarnessTaskPacketSummary[] = [];
  collectMarkdownFilesRecursive(root, "leaves", "leaf", activeLeaves);
  activeLeaves.sort((a, b) => compareAscii(a.relPath, b.relPath));

  const ideasLoaded = readSafeFileText(root, "ideas.md");
  if (ideasLoaded) {
    updatedCandidates.push({
      relPath: ideasLoaded.resolved.relToProject,
      label: "想法箱更新",
      mtimeMs: ideasLoaded.mtimeMs,
    });
  }
  const ideas = ideasLoaded ? parseProjectIdeaBox(ideasLoaded.content, ideasLoaded.resolved.relToProject) : [];
  const mistakesLoaded = readSafeFileText(root, "MISTAKES.md");
  if (mistakesLoaded) {
    updatedCandidates.push({
      relPath: mistakesLoaded.resolved.relToProject,
      label: "错题本更新",
      mtimeMs: mistakesLoaded.mtimeMs,
    });
  }
  const allMistakes = mistakesLoaded ? parseMistakesByDate(mistakesLoaded.content) : [];
  const latestDayKey = allMistakes[0]?.sortDayKey ?? -1;
  const latestDayCount = latestDayKey > 0 ? allMistakes.filter((m) => m.sortDayKey === latestDayKey).length : 0;
  const recentMistakes = allMistakes.slice(0, Math.max(20, latestDayCount));

  const planLoaded = readSafeFileText(root, "plan.md");
  if (!planLoaded) {
    conflicts.push({
      code: "missing_target",
      message: "缺少唯一主入口文档 docs/harness/plan.md",
      sources: [`${HARNESS_REL_ROOT}/plan.md`],
    });
    checkLeafConflicts(
      root,
      activeLeaves,
      null,
      { relPath: null, anchor: null, content: null, sectionRange: null, currentStage: null },
      conflicts,
    );
    return {
      status: "needs_check",
      entryPlanRelPath: null,
      masterPlan: null,
      currentStage: null,
      activeLeaves,
      todos: [],
      ideas,
      recentMistakes,
      conflicts,
      ...pickLatestUpdatedMeta(updatedCandidates),
      latestHandoffRelPath,
      awaitingDecisions: mergeProjectAwaitingDecisions(overviewAwaiting, [], resolvedDecisionIds),
    };
  }

  const entryPlanRelPath = planLoaded.resolved.relToProject;
  updatedCandidates.push({
    relPath: entryPlanRelPath,
    label: "计划更新",
    mtimeMs: planLoaded.mtimeMs,
  });
  const planContent = planLoaded.content;
  const rawTodos = parseProjectTodoList(planContent, entryPlanRelPath);
  const todos =
    resolvedDecisionIds && resolvedDecisionIds.size > 0
      ? rawTodos.map((todo) => {
          const explicitId = todo.decisionId?.trim() || null;
          const isResolved =
            (explicitId !== null && resolvedDecisionIds.has(explicitId)) ||
            resolvedDecisionIds.has(todo.itemId);
          return isResolved ? { ...todo, waitingKind: null, waitingLabel: null } : todo;
        })
      : rawTodos;
  const absorbedDiscussionRefs = new Set(
    todos.map((t) => extractCanonicalDiscussionRef(t)).filter((v): v is string => Boolean(v)),
  );
  const filteredIdeas =
    absorbedDiscussionRefs.size > 0
      ? ideas.filter((idea) => {
          const ref = extractCanonicalDiscussionRef(idea);
          return !ref || !absorbedDiscussionRefs.has(ref);
        })
      : ideas;
  const entryHeading = findEntryHeading(planContent);
  const { primary: entryLink, competing: competingMasterLinks } = findMasterEntryLinks(planContent);
  if (competingMasterLinks.length >= 2) {
    conflicts.push({
      code: "ambiguous_stage",
      message: `主入口 ${entryPlanRelPath} 存在 ${competingMasterLinks.length} 个竞争主计划链接：${competingMasterLinks.map((c) => c.rawHref).join("、")}`,
      sources: [entryPlanRelPath, ...competingMasterLinks.map((c) => c.rawHref)],
    });
  }
  let masterPlan: ProjectHarnessPlanResolution["masterPlan"] = null;
  let currentStage: string | null = entryHeading;
  let masterContent: string | null = null;
  let masterSectionRange: { start: number; end: number } | null = null;

  if (!entryLink) {
    const docTitle = extractFirstTitle(planContent, "plan");
    const ambiguous = detectAmbiguousStages(planContent);
    if (ambiguous.length > 0) {
      conflicts.push({
        code: "ambiguous_stage",
        message: `主计划 ${entryPlanRelPath} 存在同名竞争阶段标题且未指定锚点：${ambiguous.join("、")}`,
        sources: [entryPlanRelPath],
      });
    }
    const selected = selectUnanchoredStageHeading(planContent, entryPlanRelPath, [entryPlanRelPath], conflicts);
    const lines = planContent.split(/\r?\n/);
    masterPlan = {
      relPath: entryPlanRelPath,
      anchor: null,
      title: docTitle,
      sectionHeading: selected.heading,
      scopeSummary: summarizeSection(lines, selected.heading ? selected.lineIndex + 1 : 0, selected.heading ? 2 : null),
    };
    currentStage = selected.heading ?? docTitle;
  } else {
    let targetLoaded: { resolved: SafeHarnessPathResult; content: string; mtimeMs: number } | null = null;
    try {
      targetLoaded = readSafeFileText(root, entryLink.pathPart, { allowProjectPrefix: true });
    } catch (err) {
      if ((err as Partial<HttpError>)?.status === 403) {
        conflicts.push({
          code: "missing_target",
          message: `总纲入口链接越界或包含非法符号链接：${entryLink.rawHref}`,
          sources: [entryPlanRelPath, entryLink.rawHref],
        });
      } else {
        throw err;
      }
    }

    if (!targetLoaded) {
      if (!conflicts.some((c) => c.code === "missing_target")) {
        conflicts.push({
          code: "missing_target",
          message: `总纲目标文件不存在：${entryLink.pathPart}`,
          sources: [entryPlanRelPath, entryLink.rawHref],
        });
      }
    } else {
      const targetRel = targetLoaded.resolved.relToProject;
      if (targetRel !== entryPlanRelPath) {
        updatedCandidates.push({
          relPath: targetRel,
          label: "总纲更新",
          mtimeMs: targetLoaded.mtimeMs,
        });
      }
      const targetContent = targetLoaded.content;
      masterContent = targetContent;
      const targetTitle = extractFirstTitle(
        targetContent,
        path.posix.basename(targetLoaded.resolved.relToHarness).replace(/\.md$/i, ""),
      );

      if (entryLink.anchor) {
        const { matches, lines } = matchAnchorInDocument(targetContent, entryLink.anchor);
        if (matches.length === 0) {
          conflicts.push({
            code: "missing_anchor",
            message: `在总纲 ${targetRel} 中未找到锚点 #${entryLink.anchor}`,
            sources: [entryPlanRelPath, `${targetRel}#${entryLink.anchor}`],
          });
          masterPlan = {
            relPath: targetRel,
            anchor: entryLink.anchor,
            title: targetTitle,
            sectionHeading: null,
            scopeSummary: summarizeSection(lines, 0, null),
          };
        } else {
          if (matches.length >= 2) {
            conflicts.push({
              code: "duplicate_anchor",
              message: `在总纲 ${targetRel} 中锚点 #${entryLink.anchor} 重复出现 ${matches.length} 次`,
              sources: [entryPlanRelPath, `${targetRel}#${entryLink.anchor}`],
            });
          }
          const primary = matches[0];
          const sectionHeading = primary.heading?.cleanText ?? null;
          const { headings } = parseMarkdownStructure(targetContent);
          const primaryLevel = primary.heading?.level ?? null;
          const nextSibling =
            primaryLevel !== null
              ? headings.find((h) => h.lineIndex > primary.lineIndex && h.level <= primaryLevel)
              : undefined;
          masterSectionRange = {
            start: primary.lineIndex,
            end: nextSibling ? nextSibling.lineIndex : lines.length,
          };
          masterPlan = {
            relPath: targetRel,
            anchor: entryLink.anchor,
            title: targetTitle,
            sectionHeading,
            scopeSummary: summarizeSection(
              lines,
              primary.heading ? primary.lineIndex + 1 : primary.lineIndex,
              primaryLevel,
            ),
          };
          currentStage = sectionHeading ?? entryHeading ?? targetTitle;
        }
      } else {
        const ambiguous = detectAmbiguousStages(targetContent);
        if (ambiguous.length > 0) {
          conflicts.push({
            code: "ambiguous_stage",
            message: `总纲 ${targetRel} 未指定 #anchor 且存在多个同名竞争阶段标题：${ambiguous.join("、")}`,
            sources: [entryPlanRelPath, targetRel],
          });
        }
        const selected = selectUnanchoredStageHeading(
          targetContent,
          targetRel,
          [entryPlanRelPath, targetRel],
          conflicts,
        );
        const targetLines = targetContent.split(/\r?\n/);
        masterPlan = {
          relPath: targetRel,
          anchor: null,
          title: targetTitle,
          sectionHeading: selected.heading,
          scopeSummary: summarizeSection(
            targetLines,
            selected.heading ? selected.lineIndex + 1 : 0,
            selected.heading ? 2 : null,
          ),
        };
        currentStage = selected.heading ?? entryHeading ?? targetTitle;
      }

      checkNewerUnreferencedNextPlans(
        root,
        entryPlanRelPath,
        planContent,
        planLoaded.mtimeMs,
        targetRel,
        targetLoaded.mtimeMs,
        conflicts,
      );
    }
  }

  checkLeafConflicts(
    root,
    activeLeaves,
    entryPlanRelPath,
    {
      relPath: masterPlan?.relPath ?? null,
      anchor: masterPlan?.anchor ?? null,
      content: masterContent ?? planContent,
      sectionRange: masterSectionRange,
      currentStage,
    },
    conflicts,
  );
  return {
    status: conflicts.length > 0 ? "needs_check" : "ok",
    entryPlanRelPath,
    masterPlan,
    currentStage,
    activeLeaves,
    todos,
    ideas: filteredIdeas,
    recentMistakes,
    conflicts,
    ...pickLatestUpdatedMeta(updatedCandidates),
    latestHandoffRelPath,
    awaitingDecisions: mergeProjectAwaitingDecisions(overviewAwaiting, todos, resolvedDecisionIds),
  };
}
