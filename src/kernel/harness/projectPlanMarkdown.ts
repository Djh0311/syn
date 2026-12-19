import crypto from "node:crypto";
import path from "node:path";
import type {
  MistakeEntry,
  ProjectIdeaChannel,
  ProjectIdeaItem,
  ProjectItemAuthorKind,
  ProjectSourceLink,
  ProjectTodoItem,
  ProjectTodoStatus,
  ProjectWaitingKind,
} from "../../shared/contracts/projectHarnessPlan";

export type DateParts = { year: number; month: number; day: number };

export interface HeadingInfo {
  level: number;
  cleanText: string;
  slug: string;
  lineIndex: number;
}

export const EXTERNAL_HREF_RE = /^(?:https?:|mailto:|kb:|thread:|syn:|file:)/i;

const TODO_STATUS_MAP: Record<string, ProjectTodoStatus> = {
  待办: "todo",
  " ": "todo",
  在做: "in_progress",
  进行中: "in_progress",
  施工中: "in_progress",
  "~": "in_progress",
  "-": "in_progress",
  待验: "pending_verify",
  待验收: "pending_verify",
  验收中: "pending_verify",
  "?": "pending_verify",
  完成: "done",
  x: "done",
  X: "done",
};

const pad2 = (n: number): string => String(n).padStart(2, "0");
const isValidMonthDay = (m: number, d: number): boolean => m >= 1 && m <= 12 && d >= 1 && d <= 31;
const shortHash = (input: string): string => crypto.createHash("sha256").update(input).digest("hex").slice(0, 12);
const normalizeForId = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export function decodeAnchor(raw: string): string {
  try {
    return decodeURIComponent(raw.trim());
  } catch (err) {
    if (err instanceof URIError) return raw.trim();
    throw err;
  }
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function slugifyHeading(text: string): string {
  return stripInlineMarkdown(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

export function iterateNonFencedLines(
  markdown: string,
  visitor: (line: string, lineIndex: number) => boolean | void,
): void {
  const lines = markdown.split(/\r?\n/);
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const token = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence) {
      if (token && token[0] === fence[0] && token.length >= fence.length) fence = null;
      continue;
    }
    if (token) {
      fence = token;
      continue;
    }
    if (visitor(line, i) === false) break;
  }
}

export function resolveLinkTarget(
  href: string,
  docRelPath: string,
): { resolvedRelPath: string | null; anchor: string | null } {
  const trimmed = href.trim().replace(/^<(.+)>$/, "$1");
  const hashIdx = trimmed.indexOf("#");
  const pathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed;
  const rawAnchor = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
  const anchor = rawAnchor ? decodeAnchor(rawAnchor) : null;
  if (EXTERNAL_HREF_RE.test(trimmed)) return { resolvedRelPath: null, anchor };
  if (!pathPart) return { resolvedRelPath: docRelPath, anchor };
  const cleanPath = pathPart.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const isProjectRooted = /^(?:docs\/harness\/|docs\/)/i.test(cleanPath);
  const baseDir = path.posix.dirname(docRelPath.replace(/\\/g, "/"));
  const joined = path.posix.normalize(
    isProjectRooted || baseDir === "." ? cleanPath : path.posix.join(baseDir, cleanPath),
  );
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) {
    return { resolvedRelPath: null, anchor };
  }
  return { resolvedRelPath: joined, anchor };
}

export function extractMarkdownLinksFromLine(line: string, docRelPath: string): ProjectSourceLink[] {
  const links: ProjectSourceLink[] = [];
  const re = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const { resolvedRelPath, anchor } = resolveLinkTarget(match[2].trim(), docRelPath);
    links.push({ label: match[1].trim(), href: match[2].trim(), resolvedRelPath, anchor });
  }
  return links;
}

export function extractFirstTitle(markdown: string, fallback: string): string {
  let title: string | null = null;
  iterateNonFencedLines(markdown, (line) => {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      title = stripInlineMarkdown(match[1]);
      return false;
    }
    return undefined;
  });
  return title || fallback;
}

export function parseMarkdownStructure(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  const headings: HeadingInfo[] = [];
  const rawExplicit: Array<{ id: string; lineIndex: number }> = [];
  const anchorTagRe = /<a\b[^>]*\b(?:id|name)\s*=\s*["']([^"']+)["'][^>]*>/gi;

  iterateNonFencedLines(markdown, (line, lineIndex) => {
    anchorTagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = anchorTagRe.exec(line)) !== null) {
      if (m[1].trim()) rawExplicit.push({ id: m[1].trim(), lineIndex });
    }
    const hMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      headings.push({
        level: hMatch[1].length,
        cleanText: stripInlineMarkdown(hMatch[2]),
        slug: slugifyHeading(hMatch[2]),
        lineIndex,
      });
    }
  });

  const headingByLine = new Map(headings.map((h) => [h.lineIndex, h]));
  const explicitAnchors = rawExplicit.map(({ id, lineIndex }) => {
    const inlineHeading = headingByLine.get(lineIndex) ?? null;
    if (inlineHeading) return { id, lineIndex, attachedHeading: inlineHeading };
    const remainder = lines[lineIndex].replace(/<a\b[^>]*>.*?<\/a>/gi, "").replace(/<a\b[^>]*>/gi, "").trim();
    if (!remainder) {
      for (let next = lineIndex + 1; next < Math.min(lines.length, lineIndex + 5); next++) {
        const t = lines[next].trim();
        if (!t || /^<a\b[^>]*>(?:<\/a>)?$/i.test(t)) continue;
        return { id, lineIndex, attachedHeading: headingByLine.get(next) ?? null };
      }
    }
    return { id, lineIndex, attachedHeading: null };
  });
  return { lines, headings, explicitAnchors };
}

export function summarizeSection(
  lines: string[],
  startLine: number,
  headingLevel: number | null,
  maxChars = 640,
): string {
  const parts: string[] = [];
  let totalChars = 0;
  iterateNonFencedLines(lines.slice(startLine).join("\n"), (line, offset) => {
    if (offset > 0) {
      const h = /^(#{1,6})\s+/.exec(line);
      if (h) return headingLevel === null || h[1].length <= headingLevel || parts.length >= 6 ? false : undefined;
    }
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed === "---" ||
      trimmed === "***" ||
      /^<a\b[^>]*>(?:<\/a>)?$/i.test(trimmed) ||
      /^<\/?(?:details|summary)>/i.test(trimmed) ||
      /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed)
    ) {
      return undefined;
    }
    const cleaned =
      trimmed.startsWith("|") && trimmed.endsWith("|")
        ? trimmed.slice(1, -1).split("|").map(stripInlineMarkdown).filter(Boolean).join(" | ")
        : stripInlineMarkdown(
            trimmed.replace(/^>\s*/, "").replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/, "").replace(/^\d+\.\s+/, ""),
          );
    if (!cleaned) return undefined;
    parts.push(cleaned);
    totalChars += cleaned.length;
    return parts.length >= 8 || totalChars >= maxChars ? false : undefined;
  });
  const joined = parts.join("；");
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}

export function extractFullDate(text: string): DateParts | null {
  const m1 = /(?<!\d)(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text);
  if (m1 && isValidMonthDay(Number(m1[3]), Number(m1[4]))) {
    return { year: Number(m1[1]), month: Number(m1[3]), day: Number(m1[4]) };
  }
  const m2 = /(?<!\d)(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text);
  if (m2 && isValidMonthDay(Number(m2[2]), Number(m2[3]))) {
    return { year: Number(m2[1]), month: Number(m2[2]), day: Number(m2[3]) };
  }
  return null;
}

function formatDateParts(d: DateParts): string {
  return `${d.year}-${pad2(d.month)}-${pad2(d.day)}`;
}

function extractMonthDayOnly(text: string): { month: number; day: number } | null {
  const cn = /(\d{1,2})月(\d{1,2})日/.exec(text);
  if (cn && isValidMonthDay(Number(cn[1]), Number(cn[2]))) return { month: Number(cn[1]), day: Number(cn[2]) };
  const dash = /(?:^|[^\d.\-/])(\d{1,2})-(\d{1,2})(?![\d.\-/])/.exec(text);
  if (dash && isValidMonthDay(Number(dash[1]), Number(dash[2]))) return { month: Number(dash[1]), day: Number(dash[2]) };
  return null;
}

export function parseMistakesByDate(markdown: string, referenceYear?: number): MistakeEntry[] {
  if (!markdown) return [];
  const sections: Array<{
    heading: string;
    lineNumber: number;
    bodyLines: string[];
    explicitDate: DateParts | null;
    monthDayOnly: { month: number; day: number } | null;
    originalIndex: number;
  }> = [];

  let current: (typeof sections)[number] | null = null;
  iterateNonFencedLines(markdown, (line, idx) => {
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      if (current) sections.push(current);
      const heading = h[1].trim();
      const explicitDate = extractFullDate(heading);
      current = {
        heading,
        lineNumber: idx + 1,
        bodyLines: [],
        explicitDate,
        monthDayOnly: explicitDate ? null : extractMonthDayOnly(heading),
        originalIndex: sections.length,
      };
    } else if (current) {
      current.bodyLines.push(line);
    }
  });
  if (current) sections.push(current);

  const fallbackYear = referenceYear ?? new Date().getFullYear();
  const resolveContextYear = (index: number): number => {
    for (let d = 1; d < sections.length; d++) {
      if (sections[index - d]?.explicitDate) return sections[index - d].explicitDate!.year;
      if (sections[index + d]?.explicitDate) return sections[index + d].explicitDate!.year;
    }
    return fallbackYear;
  };

  return sections
    .map((sec, idx) => {
      let date: string | null = null;
      let sortDayKey = -1;
      if (sec.explicitDate) {
        const { year, month, day } = sec.explicitDate;
        date = formatDateParts(sec.explicitDate);
        sortDayKey = year * 10000 + month * 100 + day;
      } else if (sec.monthDayOnly) {
        const year = resolveContextYear(idx);
        const { month, day } = sec.monthDayOnly;
        date = `${year}-${pad2(month)}-${pad2(day)}`;
        sortDayKey = year * 10000 + month * 100 + day;
      }
      return {
        entry: {
          heading: sec.heading,
          date,
          sortDayKey,
          summary: summarizeSection(sec.bodyLines, 0, null, 240),
          lineNumber: sec.lineNumber,
        } satisfies MistakeEntry,
        originalIndex: sec.originalIndex,
      };
    })
    .sort((a, b) => b.entry.sortDayKey - a.entry.sortDayKey || a.originalIndex - b.originalIndex)
    .map((x) => x.entry);
}

function splitPipeSegmentsOutsideLinks(text: string): string[] {
  const segments: string[] = [];
  let current = "";
  let bracketDepth = 0;
  let parenDepth = 0;
  for (const ch of text) {
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "(" && bracketDepth === 0) parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    if ((ch === "｜" || ch === "|") && bracketDepth === 0 && parenDepth === 0) {
      segments.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current.trim());
  return segments;
}

function maskMarkdownLinks(text: string): { masked: string; restore: (s: string) => string } {
  const placeholders: string[] = [];
  const masked = text.replace(/(?<!!)\[[^\]]+\]\([^)]+\)/g, (m) => {
    placeholders.push(m);
    return `\u0000L${placeholders.length - 1}\u0000`;
  });
  return {
    masked,
    restore: (s: string) => s.replace(/\u0000L(\d+)\u0000/g, (_, idx: string) => placeholders[Number(idx)] ?? ""),
  };
}

function extractInlineMetaAndTags(text: string) {
  let explicitId: string | null = null;
  let decisionId: string | null = null;
  let discussionRef: string | null = null;
  const tags: string[] = [];
  const { masked, restore } = maskMarkdownLinks(text);

  let working = masked;
  working = working.replace(/\[id:([^\]]+)\]/gi, (_, v: string) => ((explicitId ??= v.trim()), ""));
  working = working.replace(/\[decisionId:([^\]]+)\]/gi, (_, v: string) => ((decisionId ??= v.trim()), ""));
  working = working.replace(/\[ref:([^\]]+)\]/gi, (_, v: string) => ((discussionRef ??= v.trim()), ""));
  working = working.replace(/(^|\s)#([^\s｜|[\]()`"']+)/g, (_, pre: string, tag: string) => {
    if (tag) tags.push(tag);
    return pre;
  });

  return { cleaned: restore(working).replace(/\s+/g, " ").trim(), explicitId, decisionId, discussionRef, tags };
}

function extractTodoBadgesAnywhere(text: string): {
  cleaned: string;
  waitingKind: ProjectWaitingKind | null;
  waitingLabel: string | null;
  authorKind: ProjectItemAuthorKind | null;
} {
  let waitingKind: ProjectWaitingKind | null = null;
  let waitingLabel: string | null = null;
  let authorKind: ProjectItemAuthorKind | null = null;
  const { masked, restore } = maskMarkdownLinks(text);

  const stripped = masked.replace(/\[([^\]]+)\]/g, (full, rawToken: string) => {
    const token = rawToken.trim();
    if (token === "等你定") {
      waitingKind ??= "decision";
      waitingLabel ??= "等你定";
      return "";
    }
    if (token === "等你验") {
      waitingKind ??= "verify";
      waitingLabel ??= "等你验";
      return "";
    }
    const customWait = /^等你[：:]\s*(.+)$/.exec(token);
    if (customWait) {
      const detail = customWait[1].trim();
      waitingKind ??= /(?:验|审|看片|签收|verify)/i.test(detail) ? "verify" : "decision";
      waitingLabel ??= token;
      return "";
    }
    if (/^AI\s*提$/i.test(token)) {
      authorKind ??= "ai";
      return "";
    }
    if (token === "本人") {
      authorKind ??= "human";
      return "";
    }
    return full;
  });

  return { cleaned: restore(stripped), waitingKind, waitingLabel, authorKind };
}

function makeUniqueItemId(baseId: string, used: Set<string>): string {
  if (!used.has(baseId)) {
    used.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (used.has(`${baseId}-${suffix}`)) suffix++;
  const next = `${baseId}-${suffix}`;
  used.add(next);
  return next;
}

function parseBareSourceTarget(raw: string, docRelPath: string): ProjectSourceLink | null {
  const cleaned = raw
    .trim()
    .replace(/^`|`$/g, "")
    .replace(/^<(.+)>$/, "$1")
    .replace(/\s+\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?$/, "")
    .trim();
  if (!cleaned) return null;

  const isUri = EXTERNAL_HREF_RE.test(cleaned);
  const isVaultRel = /^(?:01-精华层|02-Topics|专题资料|工具|情报雷达收件箱)\//i.test(cleaned);
  const isProjectRel = /^(?:docs|src|tests|scripts|\.harness)\//i.test(cleaned);
  const isLocalFile =
    isProjectRel ||
    /^(?:\.\.?\/|next\/|stages\/|handoffs\/|leaves\/|done\/|reports\/)/i.test(cleaned) ||
    /^[^\s]+\.(?:md|html|json|txt)(?:#[^\s]+)?$/i.test(cleaned);

  if (!isUri && !isVaultRel && !isLocalFile) return null;

  const hashIdx = cleaned.indexOf("#");
  const pathPart = hashIdx >= 0 ? cleaned.slice(0, hashIdx).trim() : cleaned;
  const rawAnchor = hashIdx >= 0 ? cleaned.slice(hashIdx + 1).trim() : "";
  const anchor = rawAnchor ? decodeAnchor(rawAnchor) : null;

  const labelFromPath = (p: string): string => {
    const noScheme = p.replace(/^(?:kb|thread|syn):\/\//i, "").replace(/^thread:/i, "");
    return path.posix.basename(noScheme.replace(/\\/g, "/")) || cleaned;
  };

  if (isUri || isVaultRel) {
    const label = /^https?:/i.test(cleaned) ? cleaned : labelFromPath(pathPart);
    return { label, href: cleaned, resolvedRelPath: null, anchor };
  }

  if (isProjectRel) {
    const norm = path.posix.normalize(pathPart.replace(/\\/g, "/"));
    return {
      label: labelFromPath(norm),
      href: cleaned,
      resolvedRelPath: norm.startsWith("..") ? null : norm,
      anchor,
    };
  }

  const { resolvedRelPath, anchor: resolvedAnchor } = resolveLinkTarget(cleaned, docRelPath);
  return { label: labelFromPath(pathPart), href: cleaned, resolvedRelPath, anchor: resolvedAnchor };
}

function parseSourceFromSegment(raw: string, docRelPath: string): ProjectSourceLink | null {
  return extractMarkdownLinksFromLine(raw, docRelPath)[0] ?? parseBareSourceTarget(raw, docRelPath);
}

export function parseProjectTodoList(markdown: string, docRelPath = "docs/harness/plan.md"): ProjectTodoItem[] {
  if (!markdown) return [];
  const items: ProjectTodoItem[] = [];
  const usedIds = new Set<string>();
  let inTodoSection = false;

  iterateNonFencedLines(markdown, (line, idx) => {
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      if (h[1].length <= 2) {
        if (inTodoSection) return false;
        if (h[1].length === 2 && /^待办清单(?:\s|$|·|：|:)/.test(stripInlineMarkdown(h[2]))) inTodoSection = true;
      }
      return undefined;
    }
    if (!inTodoSection) return undefined;

    const bulletMatch = /^\s*-\s+\[(待办|在做|进行中|施工中|待验|待验收|验收中|完成| |~|-|\?|x|X)\]\s*(.+)$/.exec(line);
    if (!bulletMatch) return undefined;

    const status = TODO_STATUS_MAP[bulletMatch[1]];
    const meta = extractInlineMetaAndTags(bulletMatch[2].trim());
    const badges = extractTodoBadgesAnywhere(meta.cleaned);
    const segments = splitPipeSegmentsOutsideLinks(badges.cleaned)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);

    let title = "";
    let source: ProjectSourceLink | null = null;
    let date: string | null = null;
    let fallbackDate: string | null = null;

    for (const seg of segments) {
      const srcPrefix = /^出处[：:]\s*(.+)$/.exec(seg);
      if (srcPrefix) {
        const parsedSrc: ProjectSourceLink | null = source === null ? parseSourceFromSegment(srcPrefix[1], docRelPath) : null;
        if (!source && parsedSrc) source = parsedSrc;
        if (!fallbackDate) {
          let nonLinkText = srcPrefix[1].replace(/(?<!!)\[[^\]]+\]\([^)]+\)/g, "").trim();
          if (parsedSrc && nonLinkText.includes(parsedSrc.href)) {
            nonLinkText = nonLinkText.replace(parsedSrc.href, "").replace(/`/g, "").trim();
          }
          const d = nonLinkText ? extractFullDate(nonLinkText) : null;
          if (d) fallbackDate = formatDateParts(d);
        }
        continue;
      }
      if (!title) {
        title = seg;
        continue;
      }
      const nonLinkText = seg.replace(/(?<!!)\[[^\]]+\]\([^)]+\)/g, "").trim();
      const pureDate = nonLinkText ? isPureDateToken(nonLinkText) : null;
      if (pureDate && !date) {
        date = formatDateParts(pureDate);
        continue;
      }
      if (!source) {
        const found = parseSourceFromSegment(seg, docRelPath);
        if (found) {
          source = found;
          continue;
        }
      }
      if (!date && nonLinkText) {
        const d = extractFullDate(nonLinkText);
        if (d) date = formatDateParts(d);
      }
    }
    date ??= fallbackDate;

    if (!title) return undefined;
    const baseId = meta.explicitId || `todo-${shortHash(`${normalizeForId(title)}|${meta.decisionId ?? source?.href ?? ""}`)}`;
    items.push({
      itemId: makeUniqueItemId(baseId, usedIds),
      status,
      title,
      waitingKind: badges.waitingKind,
      waitingLabel: badges.waitingLabel,
      authorKind: badges.authorKind,
      source,
      date,
      decisionId: meta.decisionId,
      discussionRef: meta.discussionRef,
      tags: meta.tags,
      rawLine: line,
      lineNumber: idx + 1,
    });
    return undefined;
  });

  return items;
}

function classifyIdeaChannel(rawToken: string): { channel: ProjectIdeaChannel; channelLabel: string } | null {
  const hasPrefix = /^来源[：:]/.test(rawToken);
  const label = rawToken.replace(/^来源[：:]\s*/, "").trim();
  if (!label) return null;
  if (/^(?:本人)?原话$/.test(label)) return { channel: "quote", channelLabel: label };
  if (/^(?:抖音|网页)?剪藏$/.test(label)) return { channel: "clip", channelLabel: label };
  if (/^(?:雷达)?(?:早报|晨报|雷达)$/.test(label)) return { channel: "briefing", channelLabel: label };
  if (/^讨论(?:组)?[·•\-—\s]*待拍板$/.test(label)) return { channel: "room_pending", channelLabel: label };
  if (/^讨论(?:组)?[·•\-—\s]*仅建议$/.test(label)) return { channel: "room_suggest", channelLabel: label };
  return hasPrefix ? { channel: "other", channelLabel: label } : null;
}

function isPureDateToken(token: string): DateParts | null {
  if (!/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?$/.test(token.trim())) return null;
  return extractFullDate(token.trim());
}

function consumeIdeaMetaToken(
  rawToken: string,
  state: {
    date: string | null;
    authorKind: ProjectItemAuthorKind;
    channel: ProjectIdeaChannel | null;
    channelLabel: string | null;
    parsedHeader: boolean;
  },
): boolean {
  const token = rawToken.trim();
  if (!token) return false;
  const parsedDate = state.date === null ? isPureDateToken(token) : null;
  if (parsedDate) {
    state.date = formatDateParts(parsedDate);
    state.parsedHeader = true;
    return true;
  }
  if (/^(?:本人|本人提|我提)$/.test(token)) {
    state.authorKind = "human";
    state.parsedHeader = true;
    return true;
  }
  if (/^AI\s*提$/i.test(token) || /^AI$/i.test(token)) {
    state.authorKind = "ai";
    state.parsedHeader = true;
    return true;
  }
  const classified = classifyIdeaChannel(token);
  if (classified) {
    state.channel = classified.channel;
    state.channelLabel = classified.channelLabel;
    state.parsedHeader = true;
    return true;
  }
  return false;
}

export function parseProjectIdeaBox(markdown: string, docRelPath = "docs/harness/ideas.md"): ProjectIdeaItem[] {
  if (!markdown) return [];
  let hasH1IdeaBox = false;
  let hasH2IdeaBox = false;
  iterateNonFencedLines(markdown, (line) => {
    const h = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) return;
    const clean = stripInlineMarkdown(h[2]);
    if (h[1].length === 1 && /想法箱/.test(clean)) hasH1IdeaBox = true;
    if (h[1].length === 2 && /^(?:后续)?想法箱/.test(clean)) hasH2IdeaBox = true;
  });

  const scopedToH2 = !hasH1IdeaBox && hasH2IdeaBox;
  let inTargetSection = !scopedToH2 && !hasH1IdeaBox;
  const items: ProjectIdeaItem[] = [];
  const usedIds = new Set<string>();

  iterateNonFencedLines(markdown, (line, idx) => {
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const clean = stripInlineMarkdown(h[2]);
      if (hasH1IdeaBox && h[1].length === 1) inTargetSection = /想法箱/.test(clean);
      else if (scopedToH2 && h[1].length <= 2) inTargetSection = h[1].length === 2 && /^(?:后续)?想法箱/.test(clean);
      return;
    }
    if (!inTargetSection) return;

    const bulletMatch = /^\s*-\s+(.+)$/.exec(line);
    if (!bulletMatch) return;

    const meta = extractInlineMetaAndTags(bulletMatch[1].trim());
    const segments = splitPipeSegmentsOutsideLinks(meta.cleaned).filter(Boolean);
    if (segments.length === 0) return;

    const state = {
      date: null as string | null,
      authorKind: "human" as ProjectItemAuthorKind,
      channel: null as ProjectIdeaChannel | null,
      channelLabel: null as string | null,
      parsedHeader: false,
    };

    let title = "";
    let source: ProjectSourceLink | null = null;

    for (const rawSeg of segments) {
      let seg = rawSeg.trim();
      if (!seg) continue;

      const srcPrefix = /^出处[：:]\s*(.+)$/.exec(seg);
      if (srcPrefix) {
        if (!source) source = parseSourceFromSegment(srcPrefix[1], docRelPath);
        continue;
      }

      // Entire segment (with or without [...]) is a standalone metadata slot (e.g. `2026-12-16` / `[AI 提]` / `[来源:讨论待拍板]`)
      const unwrapped = /^\[([^\]]+)\]$/.exec(seg)?.[1] ?? seg;
      if (consumeIdeaMetaToken(unwrapped, state)) continue;

      if (!title) {
        // Peel leading date or bracketed tokens off the front of a combined header+title segment
        if (state.date === null) {
          const leadDate = /^(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)(?:\s+|$)(.*)$/.exec(seg);
          const parsed = leadDate ? isPureDateToken(leadDate[1]) : null;
          if (leadDate && parsed) {
            state.date = formatDateParts(parsed);
            state.parsedHeader = true;
            seg = leadDate[2].trim();
          }
        }
        while (seg.startsWith("[")) {
          const m = /^\[([^\]]+)\]\s*(.*)$/.exec(seg);
          if (!m || !consumeIdeaMetaToken(m[1], state)) break;
          seg = m[2].trim();
        }
        if (seg) title = seg;
        continue;
      }

      if (!source) {
        const found = parseSourceFromSegment(seg, docRelPath);
        if (found) source = found;
      }
    }

    if (!state.parsedHeader || !title) return;

    const baseId = meta.explicitId || `idea-${shortHash(`${normalizeForId(title)}|${source?.href ?? ""}`)}`;
    items.push({
      itemId: makeUniqueItemId(baseId, usedIds),
      date: state.date,
      authorKind: state.authorKind,
      channel: state.channel,
      channelLabel: state.channelLabel,
      title,
      source,
      discussionRef: meta.discussionRef,
      tags: meta.tags,
      rawLine: line,
      lineNumber: idx + 1,
    });
  });

  return items;
}
