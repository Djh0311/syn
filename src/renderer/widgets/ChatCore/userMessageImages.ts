import { parseFileReference } from "../../../shared/fileLinkProtocol";
import { isRemoteHttpImageUrl, safeImageSource } from "../ImageLightbox";
import { isFileCandidate, isImageCandidatePath, isTraversalImageRef } from "../fileLinks";

export type UserBubbleMediaItem =
  | { kind: "remote"; url: string; alt?: string; externalUrl?: string }
  | { kind: "data"; src: string; alt?: string; externalUrl?: string }
  | { kind: "local"; candidate: string; alt?: string; externalUrl?: string }
  | { kind: "rejected"; candidate: string; text: string };

export type PlainTextSegmentLike =
  | { kind: "text"; text: string }
  | { kind: "file"; text: string; candidate: string }
  | { kind: "rejected"; text: string; candidate: string };

export interface MarkdownImageExtractionResult {
  images: UserBubbleMediaItem[];
  textForPlainFileScan: string;
  displayTextForBubble: string;
}

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i;

interface LineRecord {
  start: number;
  end: number;
  endWithNewline: number;
  raw: string;
  isFenced: boolean;
}

interface RefDefinition {
  key: string;
  url: string;
  start: number;
  end: number;
  endWithNewline: number;
}

function normalizeRefKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function isEscapedAt(text: string, idx: number): boolean {
  let backslashes = 0;
  let k = idx - 1;
  while (k >= 0 && text[k] === "\\") {
    backslashes++;
    k--;
  }
  return backslashes % 2 === 1;
}

function scanLinesWithFences(text: string): LineRecord[] {
  const lines: LineRecord[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let pos = 0;

  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const hasNl = nl >= 0;
    const rawEnd = hasNl ? nl : text.length;
    const lineEnd = rawEnd > pos && text[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    const raw = text.slice(pos, lineEnd);
    const endWithNewline = hasNl ? nl + 1 : text.length;
    const trimmed = raw.trimStart();

    let isFenced = false;
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        const ch = open[1][0] as "`" | "~";
        const rest = trimmed.slice(open[1].length);
        if (ch === "~" || !rest.includes("`")) {
          fenceChar = ch;
          fenceLen = open[1].length;
          isFenced = true;
        }
      }
    } else {
      isFenced = true;
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }

    lines.push({ start: pos, end: lineEnd, endWithNewline, raw, isFenced });
    if (!hasNl) break;
    pos = nl + 1;
  }

  return lines;
}

function extractDefinitionTarget(rawRhs: string): string | null {
  const rhs = rawRhs.trim();
  if (!rhs) return null;
  if (rhs.startsWith("<")) {
    const gt = rhs.indexOf(">", 1);
    if (gt < 0) return null;
    const inner = rhs.slice(1, gt).trim();
    return inner || null;
  }
  const titleMatch = /\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\))$/.exec(rhs);
  const withoutTitle = titleMatch ? rhs.slice(0, titleMatch.index).trim() : rhs;
  if (
    withoutTitle &&
    /\s/.test(withoutTitle) &&
    !/^(?:https?:|mailto:|data:|blob:|javascript:|vbscript:)/i.test(withoutTitle) &&
    !withoutTitle.includes(">") &&
    (isFileCandidate(withoutTitle, { allowParensAndComma: true }) || isTraversalImageRef(withoutTitle))
  ) {
    return withoutTitle;
  }
  const token = /^\S+/.exec(rhs)?.[0];
  return token || null;
}

function collectReferenceDefinitions(lines: readonly LineRecord[]): Map<string, RefDefinition> {
  const defs = new Map<string, RefDefinition>();
  for (const line of lines) {
    if (line.isFenced) continue;
    const m = /^\s{0,3}\[([^\]]+)\]:\s*(.+)$/.exec(line.raw);
    if (!m) continue;
    const key = normalizeRefKey(m[1]);
    if (!key || defs.has(key)) continue;
    const url = extractDefinitionTarget(m[2]);
    if (!url) continue;
    defs.set(key, {
      key,
      url,
      start: line.start,
      end: line.end,
      endWithNewline: line.endWithNewline,
    });
  }
  return defs;
}

function parseBracketContent(
  text: string,
  openBracketIdx: number,
  maxEnd: number,
): { content: string; closeIdx: number } | null {
  if (text[openBracketIdx] !== "[") return null;
  let depth = 1;
  let cursor = openBracketIdx + 1;
  while (cursor < maxEnd) {
    const ch = text[cursor];
    if (ch === "\n") {
      if (text[cursor + 1] === "\n" || (text[cursor + 1] === "\r" && text[cursor + 2] === "\n")) {
        return null;
      }
      cursor++;
      continue;
    }
    if (ch === "`" && !isEscapedAt(text, cursor)) {
      let ticks = 1;
      while (cursor + ticks < maxEnd && text[cursor + ticks] === "`") ticks++;
      const closer = text.indexOf("`".repeat(ticks), cursor + ticks);
      if (closer >= 0 && closer + ticks <= maxEnd) {
        cursor = closer + ticks;
        continue;
      }
      cursor += ticks;
      continue;
    }
    if (ch === "[" && !isEscapedAt(text, cursor)) {
      depth++;
    } else if (ch === "]" && !isEscapedAt(text, cursor)) {
      depth--;
      if (depth === 0) {
        return { content: text.slice(openBracketIdx + 1, cursor), closeIdx: cursor };
      }
    }
    cursor++;
  }
  return null;
}

function parseInlineDestination(
  text: string,
  openParenIdx: number,
  maxEnd: number,
): { target: string; endIdx: number } | null {
  if (text[openParenIdx] !== "(") return null;
  let pos = openParenIdx + 1;
  while (pos < maxEnd && (text[pos] === " " || text[pos] === "\t")) pos++;
  if (pos >= maxEnd || text[pos] === "\n" || text[pos] === "\r") return null;

  if (text[pos] === "<") {
    let gt = pos + 1;
    while (gt < maxEnd && text[gt] !== ">" && text[gt] !== "\n" && text[gt] !== "\r") {
      if (text[gt] === "\\" && gt + 1 < maxEnd) gt += 2;
      else gt++;
    }
    if (gt >= maxEnd || text[gt] !== ">") return null;
    const target = text.slice(pos + 1, gt).trim();
    if (!target) return null;
    let after = gt + 1;
    while (after < maxEnd && (text[after] === " " || text[after] === "\t")) after++;
    if (text[after] === '"' || text[after] === "'") {
      const q = text[after];
      const qEnd = text.indexOf(q, after + 1);
      if (qEnd < 0 || qEnd >= maxEnd || text.slice(after + 1, qEnd).includes("\n")) return null;
      after = qEnd + 1;
      while (after < maxEnd && (text[after] === " " || text[after] === "\t")) after++;
    }
    return text[after] === ")" ? { target, endIdx: after + 1 } : null;
  }

  let depth = 0;
  let cursor = pos;
  while (cursor < maxEnd) {
    const ch = text[cursor];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\" && cursor + 1 < maxEnd) {
      cursor += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
      cursor++;
    } else if (ch === ")") {
      if (depth === 0) {
        const rawInner = text.slice(pos, cursor).trim();
        if (!rawInner) return null;
        if (!/\s/.test(rawInner)) {
          return { target: rawInner, endIdx: cursor + 1 };
        }
        const titleMatch = /\s+(?:"[^"]*"|'[^']*')$/.exec(rawInner);
        const beforeTitle = titleMatch ? rawInner.slice(0, titleMatch.index).trim() : rawInner;
        if (!beforeTitle) return null;
        if (!/\s/.test(beforeTitle)) {
          return { target: beforeTitle, endIdx: cursor + 1 };
        }
        if (
          !/^(?:https?:|mailto:|data:|blob:|javascript:|vbscript:)/i.test(beforeTitle) &&
          !beforeTitle.includes(">") &&
          (isFileCandidate(beforeTitle, { allowParensAndComma: true }) || isTraversalImageRef(beforeTitle))
        ) {
          return { target: beforeTitle, endIdx: cursor + 1 };
        }
        return null;
      }
      depth--;
      cursor++;
    } else {
      cursor++;
    }
  }
  return null;
}

interface ParsedImageExpr {
  altRaw: string;
  rawTarget: string;
  endIdx: number;
  usedDefKey?: string;
}

function parseImageExpression(
  text: string,
  bangIdx: number,
  defs: ReadonlyMap<string, RefDefinition>,
  maxEnd: number,
): ParsedImageExpr | null {
  if (text[bangIdx] !== "!" || text[bangIdx + 1] !== "[") return null;
  const altBracket = parseBracketContent(text, bangIdx + 1, maxEnd);
  if (!altBracket) return null;
  const altRaw = altBracket.content;
  const afterAlt = altBracket.closeIdx + 1;

  // 1. Inline image: ![alt](target)
  if (afterAlt < maxEnd && text[afterAlt] === "(") {
    const dest = parseInlineDestination(text, afterAlt, maxEnd);
    if (dest) {
      return { altRaw, rawTarget: dest.target, endIdx: dest.endIdx };
    }
  }

  // 2. Full / collapsed reference image: ![alt][ref] or ![ref][]
  if (afterAlt < maxEnd && text[afterAlt] === "[") {
    const refBracket = parseBracketContent(text, afterAlt, maxEnd);
    if (refBracket) {
      const refKey = normalizeRefKey(refBracket.content || altRaw);
      const def = refKey ? defs.get(refKey) : undefined;
      if (def) {
        return { altRaw, rawTarget: def.url, endIdx: refBracket.closeIdx + 1, usedDefKey: refKey };
      }
    }
  }

  // 3. Shortcut reference image: ![ref]
  const shortcutKey = normalizeRefKey(altRaw);
  const shortcutDef = shortcutKey ? defs.get(shortcutKey) : undefined;
  if (shortcutDef) {
    return { altRaw, rawTarget: shortcutDef.url, endIdx: afterAlt, usedDefKey: shortcutKey };
  }

  return null;
}

interface ParsedLinkWrappedImage {
  inner: ParsedImageExpr;
  outerRawUrl: string;
  endIdx: number;
  usedOuterDefKey?: string;
}

function parseLinkWrappedImage(
  text: string,
  openOuterIdx: number,
  defs: ReadonlyMap<string, RefDefinition>,
  maxEnd: number,
): ParsedLinkWrappedImage | null {
  if (text[openOuterIdx] !== "[") return null;
  let innerStart = openOuterIdx + 1;
  while (innerStart < maxEnd && (text[innerStart] === " " || text[innerStart] === "\t")) innerStart++;
  if (text[innerStart] !== "!" || text[innerStart + 1] !== "[" || isEscapedAt(text, innerStart)) return null;

  const inner = parseImageExpression(text, innerStart, defs, maxEnd);
  if (!inner) return null;

  let closeOuter = inner.endIdx;
  while (closeOuter < maxEnd && (text[closeOuter] === " " || text[closeOuter] === "\t")) closeOuter++;
  if (closeOuter >= maxEnd || text[closeOuter] !== "]") return null;

  const afterOuter = closeOuter + 1;
  if (afterOuter < maxEnd && text[afterOuter] === "(") {
    const outerDest = parseInlineDestination(text, afterOuter, maxEnd);
    if (outerDest) {
      return { inner, outerRawUrl: outerDest.target, endIdx: outerDest.endIdx };
    }
  }
  if (afterOuter < maxEnd && text[afterOuter] === "[") {
    const outerRefBracket = parseBracketContent(text, afterOuter, maxEnd);
    if (outerRefBracket) {
      const outerKey = normalizeRefKey(outerRefBracket.content || inner.altRaw);
      const outerDef = outerKey ? defs.get(outerKey) : undefined;
      if (outerDef) {
        return {
          inner,
          outerRawUrl: outerDef.url,
          endIdx: outerRefBracket.closeIdx + 1,
          usedOuterDefKey: outerKey,
        };
      }
    }
  }
  return null;
}

type ClassifiedTarget =
  | { kind: "blocked" }
  | { kind: "item"; item: UserBubbleMediaItem }
  | null;

function classifyImageTarget(
  rawTarget: string,
  altRaw: string,
  outerRawUrl?: string,
): ClassifiedTarget {
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;
  const alt = altRaw.trim() || undefined;
  const externalUrl = outerRawUrl && isRemoteHttpImageUrl(outerRawUrl) ? outerRawUrl.trim() : undefined;

  if (/^(?:javascript|vbscript):/i.test(trimmed)) {
    return { kind: "blocked" };
  }
  if (/^data:/i.test(trimmed)) {
    const compact = trimmed.replace(/\s+/g, "");
    if (safeImageSource(compact) && SAFE_DATA_IMAGE_RE.test(compact)) {
      return { kind: "item", item: { kind: "data", src: compact, alt, ...(externalUrl ? { externalUrl } : {}) } };
    }
    return { kind: "blocked" };
  }
  if (isRemoteHttpImageUrl(trimmed)) {
    return { kind: "item", item: { kind: "remote", url: trimmed, alt, ...(externalUrl ? { externalUrl } : {}) } };
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(trimmed) && !/^(?:file:\/\/\/|[a-z]:[\\/])/i.test(trimmed)) {
    return { kind: "blocked" };
  }

  let decoded = trimmed;
  if (!/^file:/i.test(trimmed)) {
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      decoded = trimmed;
    }
  }
  if (isTraversalImageRef(trimmed) || isTraversalImageRef(decoded)) {
    return { kind: "item", item: { kind: "rejected", candidate: decoded, text: alt || decoded } };
  }
  if (isFileCandidate(decoded, { allowParensAndComma: true }) && isImageCandidatePath(decoded)) {
    return { kind: "item", item: { kind: "local", candidate: decoded, alt, ...(externalUrl ? { externalUrl } : {}) } };
  }
  return null;
}

function applyMaskSpans(text: string, spans: readonly { start: number; end: number }[]): string {
  if (!spans.length) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: string[] = [];
  let cursor = 0;
  for (const span of sorted) {
    const start = Math.max(span.start, cursor);
    if (span.end <= start) continue;
    if (start > cursor) out.push(text.slice(cursor, start));
    out.push(text.slice(start, span.end).replace(/[^\r\n]/g, " "));
    cursor = span.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out.join("");
}

function applyBubbleReplacements(
  text: string,
  replacements: readonly { start: number; end: number; replacement: string }[],
  removedDefLine: boolean,
): string {
  if (!replacements.length) return text;
  const sorted = [...replacements].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: string[] = [];
  let cursor = 0;
  for (const rep of sorted) {
    const start = Math.max(rep.start, cursor);
    if (rep.end < start) continue;
    if (start > cursor) out.push(text.slice(cursor, start));
    out.push(rep.replacement);
    cursor = rep.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  let result = out.join("");
  if (removedDefLine) {
    result = result.replace(/\n{3,}/g, "\n\n").replace(/(?:\r?\n)+$/, "");
  }
  return result;
}

export function extractMarkdownImagesDetailed(text: string): MarkdownImageExtractionResult {
  if (!text) {
    return { images: [], textForPlainFileScan: "", displayTextForBubble: "" };
  }

  const lines = scanLinesWithFences(text);
  const defs = collectReferenceDefinitions(lines);
  const images: UserBubbleMediaItem[] = [];
  const scanMaskSpans: Array<{ start: number; end: number }> = [];
  const bubbleReplacements: Array<{ start: number; end: number; replacement: string }> = [];
  const usedDefKeys = new Set<string>();
  const usedDataDefKeys = new Set<string>();

  // Build contiguous non-fenced scanning chunks while masking fenced code blocks for plain-text scanning.
  const scanChunks: Array<{ start: number; end: number }> = [];
  let chunkStart = -1;
  for (const line of lines) {
    if (line.isFenced) {
      scanMaskSpans.push({ start: line.start, end: line.end });
      if (chunkStart >= 0) {
        scanChunks.push({ start: chunkStart, end: line.start });
        chunkStart = -1;
      }
    } else if (chunkStart < 0) {
      chunkStart = line.start;
    }
  }
  if (chunkStart >= 0) {
    scanChunks.push({ start: chunkStart, end: text.length });
  }

  for (const chunk of scanChunks) {
    let i = chunk.start;
    while (i < chunk.end) {
      // Skip inline backtick code spans
      if (text[i] === "`" && !isEscapedAt(text, i)) {
        let ticks = 1;
        while (i + ticks < chunk.end && text[i + ticks] === "`") ticks++;
        const closer = text.indexOf("`".repeat(ticks), i + ticks);
        if (closer >= 0 && closer + ticks <= chunk.end) {
          scanMaskSpans.push({ start: i, end: closer + ticks });
          i = closer + ticks;
          continue;
        }
        i += ticks;
        continue;
      }

      // Link-wrapped image: [![...](...)](...) or reference variants
      if (text[i] === "[" && !isEscapedAt(text, i)) {
        const wrapped = parseLinkWrappedImage(text, i, defs, chunk.end);
        if (wrapped) {
          const classified = classifyImageTarget(wrapped.inner.rawTarget, wrapped.inner.altRaw, wrapped.outerRawUrl);
          if (classified) {
            scanMaskSpans.push({ start: i, end: wrapped.endIdx });
            if (wrapped.inner.usedDefKey) usedDefKeys.add(wrapped.inner.usedDefKey);
            if (wrapped.usedOuterDefKey) usedDefKeys.add(wrapped.usedOuterDefKey);
            if (classified.kind === "item") {
              images.push(classified.item);
              if (classified.item.kind === "data") {
                const label = classified.item.alt ? `[图片：${classified.item.alt}]` : "[图片]";
                bubbleReplacements.push({ start: i, end: wrapped.endIdx, replacement: label });
                if (wrapped.inner.usedDefKey) usedDataDefKeys.add(wrapped.inner.usedDefKey);
              }
            }
            i = wrapped.endIdx;
            continue;
          }
        }
      }

      // Standalone image: ![alt](target), ![alt][ref], ![ref][], ![ref]
      if (text[i] === "!" && text[i + 1] === "[") {
        if (isEscapedAt(text, i)) {
          // Escaped \![...] is literal text; mask its syntax in plain-text scan so local paths inside aren't re-extracted.
          const escapedExpr = parseImageExpression(text, i, defs, chunk.end);
          if (escapedExpr) {
            scanMaskSpans.push({ start: i, end: escapedExpr.endIdx });
            if (escapedExpr.usedDefKey) usedDefKeys.add(escapedExpr.usedDefKey);
            i = escapedExpr.endIdx;
            continue;
          }
          i += 2;
          continue;
        }
        const expr = parseImageExpression(text, i, defs, chunk.end);
        if (expr) {
          const classified = classifyImageTarget(expr.rawTarget, expr.altRaw);
          if (classified) {
            scanMaskSpans.push({ start: i, end: expr.endIdx });
            if (expr.usedDefKey) usedDefKeys.add(expr.usedDefKey);
            if (classified.kind === "item") {
              images.push(classified.item);
              if (classified.item.kind === "data") {
                const label = classified.item.alt ? `[图片：${classified.item.alt}]` : "[图片]";
                bubbleReplacements.push({ start: i, end: expr.endIdx, replacement: label });
                if (expr.usedDefKey) usedDataDefKeys.add(expr.usedDefKey);
              }
            }
            i = expr.endIdx;
            continue;
          }
        }
      }

      i++;
    }
  }

  for (const key of usedDefKeys) {
    const def = defs.get(key);
    if (def) {
      scanMaskSpans.push({ start: def.start, end: def.end });
    }
  }

  let removedDefLine = false;
  for (const key of usedDataDefKeys) {
    const def = defs.get(key);
    if (def) {
      bubbleReplacements.push({ start: def.start, end: def.endWithNewline, replacement: "" });
      removedDefLine = true;
    }
  }

  return {
    images,
    textForPlainFileScan: applyMaskSpans(text, scanMaskSpans),
    displayTextForBubble: applyBubbleReplacements(text, bubbleReplacements, removedDefLine),
  };
}

export function extractUserMarkdownImages(text: string): UserBubbleMediaItem[] {
  return extractMarkdownImagesDetailed(text).images;
}

function normalizeLocalKey(candidate: string): string {
  return (parseFileReference(candidate)?.file ?? candidate).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function collectUserBubbleMedia(
  markdownImages: readonly UserBubbleMediaItem[],
  plainSegments: readonly PlainTextSegmentLike[],
  plainCandidates: readonly string[],
  attachedRelPaths: ReadonlySet<string>,
): { items: UserBubbleMediaItem[]; fileCandidates: string[] } {
  const attachedNorm = new Set<string>();
  for (const rel of attachedRelPaths) {
    attachedNorm.add(rel);
    attachedNorm.add(normalizeLocalKey(rel));
  }

  const items: UserBubbleMediaItem[] = [];
  const seenLocal = new Set<string>();
  const seenRejected = new Set<string>();
  const candidateSet = new Set<string>(plainCandidates);

  for (const item of markdownImages) {
    if (item.kind === "remote" || item.kind === "data") {
      items.push(item);
      continue;
    }
    if (item.kind === "rejected") {
      if (seenRejected.has(item.candidate)) continue;
      seenRejected.add(item.candidate);
      items.push(item);
      continue;
    }
    const norm = normalizeLocalKey(item.candidate);
    if (attachedNorm.has(norm) || attachedNorm.has(item.candidate) || seenLocal.has(norm)) continue;
    seenLocal.add(norm);
    candidateSet.add(item.candidate);
    items.push(item);
  }

  for (const seg of plainSegments) {
    if (seg.kind === "text") continue;
    if (seg.kind === "rejected") {
      if (attachedNorm.has(seg.candidate) || seenRejected.has(seg.candidate)) continue;
      seenRejected.add(seg.candidate);
      items.push({ kind: "rejected", candidate: seg.candidate, text: seg.text });
      continue;
    }
    if (!isImageCandidatePath(seg.candidate)) continue;
    const norm = normalizeLocalKey(seg.candidate);
    if (attachedNorm.has(norm) || attachedNorm.has(seg.candidate) || seenLocal.has(norm)) continue;
    seenLocal.add(norm);
    candidateSet.add(seg.candidate);
    items.push({ kind: "local", candidate: seg.candidate, alt: seg.text });
  }

  return { items, fileCandidates: [...candidateSet] };
}
