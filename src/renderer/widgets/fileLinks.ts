import {
  FILE_LINK_CANDIDATE_EXTENSIONS,
  MAX_FILE_RESOLVE_CANDIDATES,
  extOfPath,
  parseFileReference,
} from "../../shared/fileLinkProtocol";
export { invalidateMessageFiles, peekMessageFiles, resolveMessageFiles } from "../store/messageFiles";

export const IMAGE_CANDIDATE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"]);

function isValidHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isUnsafeImageScheme(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^(?:javascript|vbscript):/i.test(trimmed)) return true;
  if (/^data:/i.test(trimmed) && !/^data:image\/(?:png|jpe?g|webp|gif|bmp|avif|x-icon);base64,/i.test(trimmed)) {
    return true;
  }
  return false;
}

function isSafeDirectImageSrc(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  return (
    isValidHttpUrl(trimmed) ||
    /^blob:|^data:image\/(?:png|jpe?g|webp|gif|bmp|avif|x-icon);base64,/i.test(trimmed)
  );
}

export function isImageCandidatePath(value: string): boolean {
  const ref = parseFileReference(value);
  const target = ref ? ref.file : value.replace(/[?#].*$/, "");
  return IMAGE_CANDIDATE_EXTENSIONS.has(extOfPath(target));
}

export function isTraversalImageRef(value: string): boolean {
  if (!value || /^(?:https?:|blob:|data:|javascript:|mailto:)/i.test(value)) return false;
  let clean = value.trim();
  try {
    if (/^file:\/\//i.test(clean)) clean = decodeURIComponent(clean.replace(/^file:\/\/\/?/i, "/"));
    else clean = decodeURIComponent(clean);
  } catch {
    /* keep raw */
  }
  clean = clean.replace(/[?#].*$/, "").replaceAll("\\", "/");
  return clean.split("/").includes("..") && IMAGE_CANDIDATE_EXTENSIONS.has(extOfPath(clean));
}

export function extractRemoteHost(rawUrl: string): string | null {
  if (!/^https?:\/\//i.test(rawUrl.trim())) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function isFileCandidate(value: string, options?: { allowParensAndComma?: boolean; allowBalancedParens?: boolean }) {
  if (!value || value !== value.trim()) return false;
  let checkValue = value;
  if (/^file:/i.test(value)) {
    try {
      checkValue = decodeURIComponent(value);
    } catch {
      return false;
    }
  }
  const allowPC = Boolean(options?.allowParensAndComma);
  const allowBP = Boolean(options?.allowBalancedParens);
  if (value.length > 1024 || checkValue.length > 512 || /[\x00-\x1f]/.test(checkValue)) return false;
  if (/\(\s*\)\./.test(checkValue)) return false;
  const ref = parseFileReference(value);
  if (!ref) return false;
  if (ref.file.split("/").some((seg) => seg.length > 255)) return false;
  if ((allowPC || allowBP) && (ref.file.includes("(") || ref.file.includes(")")) && !hasBalancedParens(ref.file)) {
    return false;
  }
  const refForbidden = allowPC ? /[=;<>|]/ : allowBP ? /[=,;<>|]/ : /[()=,;<>|]/;
  return !refForbidden.test(ref.file) && FILE_LINK_CANDIDATE_EXTENSIONS.has(extOfPath(ref.file));
}

export function isBareFileCandidate(value: string): boolean {
  const ref = parseFileReference(value);
  if (!ref?.file) return false;
  return !ref.file.includes("/") && !ref.file.startsWith("~/") && !/^[a-z]:/i.test(ref.file) && !/^file:/i.test(value);
}

const LABELED_DIR_RE =
  /^(?:(?:Mac|Windows|Win|WSL|Linux)\s+)?(?:(?:保存|输出|生成|所在|当前|目标|图片|文件|结果)?(?:目录|路径|文件夹|位置)|dir|directory|folder|path)\s*[:：]\s*(.+?)\s*$/i;
const PROSE_SPACE_CONNECTOR_RE = /\s+(?:和|与|及|或|然后|以及|还有|并|将|把|给|从|到|的|在|is|are|for|with|and|or|from|to|into|of|the)\s+/i;
const LEADING_PROSE_TOKEN_RE = /(?:的|了|是|请看|查看|打开|参见|如下)\s+/;
const EXCESSIVE_SPACES_RE = / {4,}|\t/;
const TRAILING_PUNCT_RE = /[。；，、！？]+$/;

function normalizeDirContext(raw: string, requireTrailingSlash = false, fromLabeled = false): string | undefined {
  let clean = raw.trim().replace(TRAILING_PUNCT_RE, "").trim();
  if ((clean.startsWith("`") && clean.endsWith("`")) || (clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'")) || (clean.startsWith("“") && clean.endsWith("”")) || (clean.startsWith("「") && clean.endsWith("」")) || (clean.startsWith("『") && clean.endsWith("』"))) {
    clean = clean.slice(1, -1).trim();
  }
  if (!clean || clean.length > 512 || /[\x00-\x1f<>|]/.test(clean) || /^(?:https?:|mailto:|data:|blob:|javascript:)/i.test(clean)) return undefined;
  if (/^file:\/\/\//i.test(clean)) {
    try { clean = decodeURIComponent(clean.slice(7)).replace(/^\/([a-z]:\/)/i, "$1"); } catch { return undefined; }
  }
  const hasTrailingSlash = /[/\\]$/.test(clean);
  if (requireTrailingSlash && !hasTrailingSlash) return undefined;
  clean = clean.replaceAll("\\", "/");
  if (clean.split("/").includes("..") || /^(?:[a-z]:)?\/\//i.test(clean)) return undefined;
  const trimmed = clean.length > 1 ? clean.replace(/\/+$/, "") : clean;
  if (!trimmed || trimmed === "~" || trimmed === ".") return undefined;
  if (!hasTrailingSlash && FILE_LINK_CANDIDATE_EXTENSIONS.has(extOfPath(trimmed))) return undefined;
  if (!trimmed.includes("/") && !/^[a-z]:$/i.test(trimmed)) {
    if (!hasTrailingSlash && !fromLabeled) return undefined;
    if (
      trimmed.length > 255 ||
      /[，。！？：；、（）【】\[\]<>""''“”「」『』`?=*:]/.test(trimmed) ||
      EXCESSIVE_SPACES_RE.test(trimmed) ||
      PROSE_SPACE_CONNECTOR_RE.test(trimmed)
    ) {
      return undefined;
    }
  }
  return trimmed;
}

export function extractDirectoryContextFromText(text: string): string | undefined {
  let found: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(DIR_CTX_LIST_PREFIX_RE, "").replace(/^(?:\*\*|__)(.*?)(?:\*\*|__)(?=\s*[:：])/, "$1");
    if (!line) continue;
    const labeled = LABELED_DIR_RE.exec(line);
    if (labeled) {
      const dir = normalizeDirContext(labeled[1], false, true);
      if (dir) { found = dir; continue; }
    }
    const standalone = normalizeDirContext(line, true, false);
    if (standalone) found = standalone;
  }
  return found;
}

export function joinDirectoryContext(dir: string | undefined, candidate: string): string {
  if (!dir || !isBareFileCandidate(candidate)) return candidate;
  return dir === "/" ? `/${candidate}` : `${dir}/${candidate}`;
}

export function normalizeMarkdownFileLinks(source: string): string {
  if (!source.includes("](")) return source;
  const lines = source.split("\n");
  let fence: string | null = null;
  const out: string[] = [];
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      out.push(line);
      continue;
    }
    if (fence || !line.includes("](")) {
      out.push(line);
      continue;
    }
    let result = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks++;
        const closer = line.indexOf("`".repeat(ticks), i + ticks);
        if (closer !== -1) {
          result += line.slice(i, closer + ticks);
          i = closer + ticks;
          continue;
        }
      }
      const isImg = line[i] === "!" && line[i + 1] === "[";
      const isLink = line[i] === "[";
      if (isImg || isLink) {
        const bracketStart = isImg ? i + 1 : i;
        const closeBracket = line.indexOf("]", bracketStart + 1);
        if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
          let depth = 1;
          let j = closeBracket + 2;
          while (j < line.length && depth > 0) {
            if (line[j] === "(") depth++;
            else if (line[j] === ")") depth--;
            j++;
          }
          if (depth === 0) {
            const rawInner = line.slice(closeBracket + 2, j - 1);
            const trimmed = rawInner.trim();
            if (
              trimmed &&
              !trimmed.startsWith("<") &&
              /\s/.test(trimmed) &&
              !/^(?:https?:|mailto:|data:|blob:|javascript:|vbscript:)/i.test(trimmed)
            ) {
              const titleMatch = /\s+(?:"[^"]*"|'[^']*')$/.exec(trimmed);
              const pathPart = titleMatch ? trimmed.slice(0, titleMatch.index).trim() : trimmed;
              const titlePart = titleMatch ? titleMatch[0] : "";
              if (
                !pathPart.includes(">") &&
                (isFileCandidate(pathPart, { allowParensAndComma: true }) || isTraversalImageRef(pathPart))
              ) {
                result += `${line.slice(i, closeBracket + 2)}<${pathPart}>${titlePart})`;
                i = j;
                continue;
              }
            }
          }
        }
      }
      result += line[i++];
    }
    out.push(result);
  }
  return out.join("\n");
}

export function resolveDesktopLocalPath(
  absPath: string,
  node?: { config?: { isLocal?: boolean }; snapshot?: { machine?: { osKind?: string; wslDistro?: string } } },
  platform?: string,
): string | null {
  if (!absPath || !node?.config?.isLocal) return null;
  const osKind = node.snapshot?.machine?.osKind;
  if (platform === "win32" && osKind === "wsl") {
    const drive = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(absPath);
    if (drive) {
      const rest = (drive[2] ?? "").replaceAll("/", "\\");
      return rest ? `${drive[1].toUpperCase()}:\\${rest}` : `${drive[1].toUpperCase()}:\\`;
    }
    if (absPath.startsWith("/")) {
      const distro = node.snapshot?.machine?.wslDistro;
      if (!distro || !/^[\w.-]+$/.test(distro)) return null;
      return `\\\\wsl.localhost\\${distro}${absPath.replaceAll("/", "\\")}`;
    }
    if (/^\\\\(?:wsl\.localhost|wsl\$)\\[\w.-]+(?:\\|$)/i.test(absPath) || /^[a-z]:\\/i.test(absPath)) {
      return absPath;
    }
    return null;
  }
  return absPath;
}

function normalizePosixRel(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length ? parts.join("/") : null;
}

export function resolveKbDocLink(
  candidate: string,
  currentKbDocPath?: string,
  knownKbPaths?: readonly string[],
): string | null {
  const ref = parseFileReference(candidate);
  if (!ref?.file) return null;
  const clean = ref.file.replaceAll("\\", "/");
  if (clean.startsWith("/") || clean.startsWith("~/") || /^[a-z]:\//i.test(clean)) return null;
  const attempts: string[] = [];
  if (currentKbDocPath && currentKbDocPath.includes("/")) {
    const dir = currentKbDocPath.slice(0, currentKbDocPath.lastIndexOf("/"));
    const rel = normalizePosixRel(`${dir}/${clean}`);
    if (rel) attempts.push(rel);
  }
  const fromRoot = normalizePosixRel(clean);
  if (fromRoot && !attempts.includes(fromRoot)) attempts.push(fromRoot);
  if (!attempts.length) return null;
  if (knownKbPaths?.length) {
    const known = new Set(knownKbPaths);
    for (const p of attempts) {
      if (known.has(p)) return p;
    }
    return null;
  }
  return attempts.find((p) => extOfPath(p) === "md") ?? null;
}

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  identifier?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

// Match a whole token only. Never turn a suffix inside a URL, command or email into a file.
const BARE_FILE_RE = /(?:^|(?<=[\s，。！？：；、（【(\[,;「『]))(?:["“']([^"”'\r\n]{1,512})["”']|([^\s<>()"'“”‘’「」『』`，。！？：；、（）【】\[\],;]+))/gu;
const UNQUOTED_SPACED_PATH_RE =
  /(?:^|(?<=[\s，。！？：；、（【(\[,;「『]))((?:file:\/\/\/|[A-Za-z]:[\\/]|~\/|\.\/|\/|[^\s<>()"'“”‘’「」『』`，。！？：；、（）【】\[\],;\/\\]+(?: [^\s<>()"'“”‘’「」『』`，。！？：；、（）【】\[\],;\/\\]+){0,2}[\\/])(?:[^\r\n<>""''“”‘’「」『』`，。！？：；、（）【】\[\],;]{1,480}?)\.(?:7z|[a-zA-Z][a-zA-Z0-9]{0,7})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)(?=$|[\s，。！？：；、）\]）】"'”’」』<>,;]|[.!]+(?=$|[\s，。！？：；、）\]）】"'”’」』<>,;]))/gu;
const DIR_CTX_LIST_PREFIX_RE = /^\s*(?:[-*+•·]\s+|\d+[.)、]\s+)?/;
const DIR_CTX_SPACED_BARE_RE =
  /^([^\s<>""''“”‘’「」『』`，。！？：；、（）【】\[\],;\/\\](?:[^\r\n<>""''“”‘’「」『』`，。！？：；、（）【】\[\],;\/\\]{0,240}?)\.(?:7z|[a-zA-Z][a-zA-Z0-9]{0,7})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)(?=$|[\s，。！？：；、）\]）】"'”’」』<>,;]|[.!]+(?=$|[\s，。！？：；、）\]）】"'”’」』<>,;]))/u;
const LEADING_DIR_PROSE_TOKEN_RE =
  /^(?:(?:请|帮我|帮忙|麻烦|可以|需要|应该|尝试|准备|正在|已经|刚刚|顺便|直接|先|再).+|(?:查看|检查|打开|核对|对比|比较|参见|详见|参考|参考下|看下|看看|看一下|一下|读取|阅读|编辑|修改|删除|保存|保存到|输出|输出到|生成|生成了|位于|来自|属于|对应|指向|进入|切换到|访问|加载|预览|显示|展示|附上|附带|包含|包括|如下|以下|上面|下面|这里|这个|那个|这是|那是|路径|文件路径|图片路径|双空格路径|相对路径|绝对路径|原路径|目标路径|当前路径|目录|文件夹|以及|还有|然后|并且|或者|但是|不过|如果|因为|所以|关于|针对|通过|使用|按照|根据)|[和与及或把将给从到在为是有见附看查改读写的了着]|(?:please|see|check|open|view|read|edit|modify|delete|remove|save|saved|write|wrote|created|generated|under|inside|from|to|into|in|at|on|of|for|with|by|via|and|or|then|also|plus|the|a|an|this|that|these|those|here|there|is|are|was|were|be|look|inspect|verify|compare|match|found|located))$/i;

function trimLeadingProseDirTokens(raw: string, rawStart: number): { matched: string; start: number; hasExplicitRoot: boolean; firstSeg: string } {
  if (/^(?:file:\/\/\/|[A-Za-z]:[\\/]|~\/|\.\/|\/)/i.test(raw)) {
    return { matched: raw, start: rawStart, hasExplicitRoot: true, firstSeg: "" };
  }
  const slashIdx = raw.search(/[\\/]/);
  if (slashIdx <= 0) {
    return { matched: raw, start: rawStart, hasExplicitRoot: false, firstSeg: raw };
  }
  const seg0 = raw.slice(0, slashIdx);
  if (!seg0.includes(" ")) {
    return { matched: raw, start: rawStart, hasExplicitRoot: false, firstSeg: seg0 };
  }
  const tokens = seg0.split(" ");
  let cutIdx = -1;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    const nextTok = tokens[i + 1];
    const isDotOrSchemePrefix = nextTok === "." || nextTok === ".." || /:$/.test(nextTok);
    const isCjkBeforeAsciiDir =
      /[\u4e00-\u9fff]/.test(tok) &&
      /^[A-Za-z0-9._-]+$/.test(nextTok) &&
      !/^(?:v\d+|\d+)$/i.test(nextTok);
    if (LEADING_DIR_PROSE_TOKEN_RE.test(tok) || isFileCandidate(tok) || isDotOrSchemePrefix || isCjkBeforeAsciiDir) {
      cutIdx = i;
    }
  }
  if (cutIdx < 0) {
    return { matched: raw, start: rawStart, hasExplicitRoot: false, firstSeg: seg0 };
  }
  const strippedPrefix = `${tokens.slice(0, cutIdx + 1).join(" ")} `;
  const nextMatched = raw.slice(strippedPrefix.length);
  const nextSlash = nextMatched.search(/[\\/]/);
  return {
    matched: nextMatched,
    start: rawStart + strippedPrefix.length,
    hasExplicitRoot: false,
    firstSeg: nextSlash > 0 ? nextMatched.slice(0, nextSlash) : nextMatched,
  };
}

export type PlainTextFileSegment =
  | { kind: "text"; text: string }
  | { kind: "file"; text: string; candidate: string }
  | { kind: "rejected"; text: string; candidate: string };

function isIgnoredToken(matched: string): boolean {
  return (
    !matched.includes(".") ||
    /^(?:console\.log|process\.env|node\.js|res\.json)$/i.test(matched) ||
    /^(?:www\.|https?:|mailto:)/i.test(matched) ||
    (/^[^@\/]+@[^@\/]+\.[a-z]{2,}$/i.test(matched) && !/@\d+x\./i.test(matched))
  );
}

function scanSingleLineCandidates(
  line: string,
  dirContext?: string,
): Array<{ start: number; end: number; text: string; candidate: string; rejected: boolean }> {
  if (!line.includes(".")) return [];
  const hits: Array<{ start: number; end: number; text: string; candidate: string; rejected: boolean }> = [];
  const blockedSpans: Array<{ start: number; end: number }> = [];
  const overlaps = (start: number, end: number) =>
    hits.some((h) => start < h.end && end > h.start) ||
    blockedSpans.some((b) => start < b.end && end > b.start);

  // 1) Quoted candidates first so spaces inside quotes stay intact.
  BARE_FILE_RE.lastIndex = 0;
  for (const m of line.matchAll(BARE_FILE_RE)) {
    if (!m[1]) continue;
    const matched = m[1];
    const start = (m.index ?? 0) + 1;
    const end = start + matched.length;
    if (isIgnoredToken(matched) || overlaps(start, end)) continue;
    if (isTraversalImageRef(matched)) {
      hits.push({ start, end, text: matched, candidate: matched, rejected: true });
    } else if (isFileCandidate(matched, { allowParensAndComma: true })) {
      hits.push({ start, end, text: matched, candidate: joinDirectoryContext(dirContext, matched), rejected: false });
    }
  }

  // 2) Unquoted spaced slash-paths (allow 1-3 consecutive spaces & connectors inside clean explicit-slash paths; block tail fragments on rejects).
  UNQUOTED_SPACED_PATH_RE.lastIndex = 0;
  for (const m of line.matchAll(UNQUOTED_SPACED_PATH_RE)) {
    const rawMatched = m[1];
    if (!rawMatched) continue;
    const trimmed = trimLeadingProseDirTokens(rawMatched, m.index ?? 0);
    const matched = trimmed.matched;
    if (!matched || !matched.includes(" ")) continue;
    const start = trimmed.start;
    const end = start + matched.length;
    if (overlaps(start, end) || isIgnoredToken(matched)) continue;
    const hasCleanLeadingDir =
      trimmed.hasExplicitRoot ||
      (Boolean(trimmed.firstSeg) &&
        !LEADING_PROSE_TOKEN_RE.test(trimmed.firstSeg) &&
        !PROSE_SPACE_CONNECTOR_RE.test(trimmed.firstSeg) &&
        !EXCESSIVE_SPACES_RE.test(trimmed.firstSeg) &&
        !/[，。！？：；、（）【】\[\]「」『』]/.test(trimmed.firstSeg));
    if (!hasCleanLeadingDir && PROSE_SPACE_CONNECTOR_RE.test(matched)) {
      blockedSpans.push({ start, end });
      continue;
    }
    const spaceCount = (matched.match(/ /g) ?? []).length;
    if (spaceCount > 12 || EXCESSIVE_SPACES_RE.test(matched)) {
      blockedSpans.push({ start, end });
      continue;
    }
    if (isTraversalImageRef(matched)) {
      hits.push({ start, end, text: matched, candidate: matched, rejected: true });
    } else if (isFileCandidate(matched, { allowParensAndComma: true })) {
      hits.push({ start, end, text: matched, candidate: matched, rejected: false });
    } else {
      blockedSpans.push({ start, end });
    }
  }

  // 3) Under an active directory context, match a bare filename containing spaces (optionally after a list prefix).
  if (dirContext) {
    const prefix = DIR_CTX_LIST_PREFIX_RE.exec(line)?.[0] ?? "";
    const rest = line.slice(prefix.length);
    const bareSpaced = DIR_CTX_SPACED_BARE_RE.exec(rest);
    const matched = bareSpaced?.[1];
    if (matched && matched.includes(" ")) {
      const start = prefix.length;
      const end = start + matched.length;
      const hasListPrefix = prefix.trim().length > 0;
      const blockedByProse = LEADING_PROSE_TOKEN_RE.test(matched) || (!hasListPrefix && PROSE_SPACE_CONNECTOR_RE.test(matched));
      if (!overlaps(start, end) && !isIgnoredToken(matched) && !blockedByProse) {
        const spaceCount = (matched.match(/ /g) ?? []).length;
        if (spaceCount > 12 || EXCESSIVE_SPACES_RE.test(matched)) {
          blockedSpans.push({ start, end });
        } else if (isTraversalImageRef(matched)) {
          hits.push({ start, end, text: matched, candidate: matched, rejected: true });
        } else if (isFileCandidate(matched, { allowBalancedParens: true })) {
          hits.push({ start, end, text: matched, candidate: joinDirectoryContext(dirContext, matched), rejected: false });
        }
      }
    }
  }

  // 4) Standard non-space file tokens (including bare filenames bound to dirContext).
  BARE_FILE_RE.lastIndex = 0;
  for (const m of line.matchAll(BARE_FILE_RE)) {
    if (m[1]) continue;
    const matched = m[2].replace(/[.!]+$/, "");
    const start = m.index ?? 0;
    const end = start + matched.length;
    if (overlaps(start, end) || isIgnoredToken(matched)) continue;
    if (isTraversalImageRef(matched)) {
      hits.push({ start, end, text: matched, candidate: matched, rejected: true });
    } else if (isFileCandidate(matched)) {
      hits.push({ start, end, text: matched, candidate: joinDirectoryContext(dirContext, matched), rejected: false });
    }
  }

  hits.sort((a, b) => a.start - b.start);
  return hits;
}

export function extractPlainTextFileSegments(
  text: string,
  initialDirContext?: string,
): { segments: PlainTextFileSegment[]; candidates: string[] } {
  const segments: PlainTextFileSegment[] = [];
  const candidateSet = new Set<string>();
  const lines = text.split("\n");
  let activeDir = initialDirContext;
  let blankStreak = 0;
  let sawFileUnderDir = false;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments.at(-1);
    if (prev?.kind === "text") prev.text += chunk;
    else segments.push({ kind: "text", text: chunk });
  };

  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      blankStreak++;
      if (blankStreak >= 2 || (sawFileUnderDir && blankStreak >= 1)) {
        activeDir = undefined;
        sawFileUnderDir = false;
      }
      pushText(rawLine + (li < lines.length - 1 ? "\n" : ""));
      continue;
    }
    blankStreak = 0;
    if (/^#{1,6}\s/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) {
      activeDir = undefined;
      sawFileUnderDir = false;
      pushText(rawLine + (li < lines.length - 1 ? "\n" : ""));
      continue;
    }
    const declared = extractDirectoryContextFromText(rawLine);
    if (declared) {
      activeDir = declared;
      sawFileUnderDir = false;
      pushText(rawLine + (li < lines.length - 1 ? "\n" : ""));
      continue;
    }
    const hits = scanSingleLineCandidates(rawLine, activeDir);
    if (!hits.length) {
      pushText(rawLine + (li < lines.length - 1 ? "\n" : ""));
      continue;
    }
    let cursor = 0;
    for (const hit of hits) {
      if (hit.start > cursor) pushText(rawLine.slice(cursor, hit.start));
      if (hit.rejected) {
        segments.push({ kind: "rejected", text: hit.text, candidate: hit.candidate });
      } else {
        if (candidateSet.has(hit.candidate) || candidateSet.size < MAX_FILE_RESOLVE_CANDIDATES) {
          candidateSet.add(hit.candidate);
          segments.push({ kind: "file", text: hit.text, candidate: hit.candidate });
          if (activeDir && hit.candidate !== hit.text) sawFileUnderDir = true;
        } else {
          pushText(hit.text);
        }
      }
      cursor = hit.end;
    }
    if (cursor < rawLine.length) pushText(rawLine.slice(cursor));
    if (li < lines.length - 1) pushText("\n");
  }

  return { segments, candidates: [...candidateSet] };
}

function collectNodeText(node: MarkdownNode): string {
  if (typeof node.alt === "string" && node.alt) return node.alt;
  if (typeof node.value === "string") return node.value;
  if (!node.children?.length) return "";
  return node.children.map(collectNodeText).join("");
}

function collectDefinitions(root: MarkdownNode): Map<string, string> {
  const defs = new Map<string, string>();
  function scan(node: MarkdownNode) {
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const key = node.identifier.trim().toLowerCase();
      if (!defs.has(key)) defs.set(key, node.url);
      return;
    }
    node.children?.forEach(scan);
  }
  scan(root);
  return defs;
}

function resolveImageNodeUrl(node: MarkdownNode, defs: Map<string, string>): string | undefined {
  if (node.type === "image") return node.url ?? "";
  if (node.type === "imageReference" && typeof node.identifier === "string") {
    return defs.get(node.identifier.trim().toLowerCase());
  }
  return undefined;
}

function inspectImageWrapperLink(
  linkNode: MarkdownNode,
  linkUrl: string,
  defs: Map<string, string>,
): {
  isImageWrapper: boolean;
  alt?: string;
  innerImageNode?: MarkdownNode;
  innerImageUrl?: string;
  externalLinkHref?: string;
  innerUnsafe?: boolean;
} {
  const transparentTypes = new Set(["emphasis", "strong", "delete"]);
  const soleImage = (node: MarkdownNode): MarkdownNode | undefined => {
    const meaningful = (node.children ?? []).filter(
      (c) => !(c.type === "text" && typeof c.value === "string" && !c.value.trim()),
    );
    if (meaningful.length !== 1) return undefined;
    const only = meaningful[0];
    if (resolveImageNodeUrl(only, defs) !== undefined) return only;
    if (transparentTypes.has(only.type)) return soleImage(only);
    return undefined;
  };
  const imageNode = soleImage(linkNode);
  const imgUrl = imageNode ? resolveImageNodeUrl(imageNode, defs) : undefined;
  if (!imageNode || imgUrl === undefined) return { isImageWrapper: false };
  const alt = collectNodeText(imageNode).trim() || undefined;
  const innerUnsafe = isUnsafeImageScheme(imgUrl);
  const externalLinkHref = isValidHttpUrl(linkUrl) ? linkUrl.trim() : undefined;
  return {
    isImageWrapper: true,
    alt,
    innerImageNode: imageNode,
    innerImageUrl: imgUrl,
    externalLinkHref,
    innerUnsafe,
  };
}

// Work from the same Markdown syntax tree that supplies the rendered elements.
export function findFileLinks(root: MarkdownNode, source: string, splitBareFiles = false) {
  const candidates = new Set<string>();
  const nodes = new Map<MarkdownNode, string>();
  const rejectedNodes = new Set<MarkdownNode>();
  const defs = collectDefinitions(root);
  const explicitEntries: Array<{ node: MarkdownNode; value: string }> = [];
  const inlineEntries: Array<{ node: MarkdownNode; value: string }> = [];
  const pairedNames = new Map<MarkdownNode, string>();

  // A repeated suffix belongs only to its immediate partner on this line. Keep
  // the visible label untouched and submit the full path to the normal resolver.
  function collectPairedNames(children: MarkdownNode[]) {
    for (let i = 2; i < children.length; i++) {
      const left = children[i - 2], separator = children[i - 1], right = children[i];
      if (left.type !== "inlineCode" || right.type !== "inlineCode" || separator.type !== "text") continue;
      if (!/^[ \t]*(?:[（(][ \t]*[\d.]+[ \t]*[KMGT]?B?[）)][ \t]*)?[/／][ \t]*$/i.test(separator.value ?? "")) continue;
      const first = /^([^/\\\r\n]+)_01[^_/\\.\r\n]*\.mp4$/i.exec(left.value ?? "");
      const suffix = right.value ?? "";
      if (first && /^_02[^/\\.\r\n]*\.mp4$/i.test(suffix)) {
        pairedNames.set(right, first[1] + suffix);
      }
    }
  }

  function queueCandidate(
    bucket: Array<{ node: MarkdownNode; value: string }>,
    node: MarkdownNode,
    value: string,
    allowParensAndComma = false,
    allowBalancedParens = false,
  ): boolean {
    if (isFileCandidate(value, { allowParensAndComma, allowBalancedParens })) {
      bucket.push({ node, value });
      return true;
    }
    return false;
  }

  function processImageLikeNode(node: MarkdownNode, rawUrl: string, dirContext?: string, linkHref?: string) {
    const altText = collectNodeText(node);
    const trimmedRaw = rawUrl.trim();
    const safeLinkHref = linkHref && !isUnsafeImageScheme(rawUrl) && isValidHttpUrl(linkHref) ? linkHref.trim() : undefined;
    node.data = {
      ...node.data,
      ...(node.type === "imageReference" ? { hName: "img" } : {}),
      hProperties: {
        ...node.data?.hProperties,
        ...(node.type === "imageReference"
          ? { alt: altText, src: isSafeDirectImageSrc(rawUrl) ? trimmedRaw : "" }
          : {}),
        "data-raw-src": rawUrl,
        ...(safeLinkHref ? { "data-image-link-href": safeLinkHref } : {}),
      },
    };
    if (/^(?:https?:|blob:|data:|javascript:|vbscript:)/i.test(trimmedRaw)) return;
    let value: string;
    try {
      value = /^file:/i.test(rawUrl) ? rawUrl : decodeURIComponent(rawUrl);
    } catch {
      return;
    }
    if (isTraversalImageRef(rawUrl) || isTraversalImageRef(value)) {
      rejectedNodes.add(node);
      return;
    }
    if (isImageCandidatePath(value)) {
      queueCandidate(explicitEntries, node, joinDirectoryContext(dirContext, value), true);
    }
  }

  function processLinkLikeNode(node: MarkdownNode, rawUrl: string, explicitBracket: boolean, dirContext?: string) {
    const wrapper = inspectImageWrapperLink(node, rawUrl, defs);
    if (wrapper.isImageWrapper) {
      if (wrapper.innerImageNode && wrapper.innerImageUrl !== undefined) {
        processImageLikeNode(
          wrapper.innerImageNode,
          wrapper.innerImageUrl,
          dirContext,
          wrapper.innerUnsafe ? undefined : wrapper.externalLinkHref,
        );
      }
      node.data = {
        ...node.data,
        hName: "span",
        hProperties: { ...node.data?.hProperties, "data-neutralized-image-link": "true" },
      };
      return;
    }

    if (node.type === "linkReference") {
      node.data = {
        ...node.data,
        hName: "a",
        hProperties: { ...node.data?.hProperties, href: rawUrl },
      };
    }

    let value: string;
    try {
      value = /^file:/i.test(rawUrl) ? rawUrl : decodeURIComponent(rawUrl);
    } catch {
      return;
    }
    const boundValue = joinDirectoryContext(dirContext, value);
    if (explicitBracket) {
      if (!queueCandidate(explicitEntries, node, boundValue, true) && (isTraversalImageRef(rawUrl) || isTraversalImageRef(value))) {
        rejectedNodes.add(node);
      }
    } else if (/^file:\/\/\//i.test(rawUrl) && isImageCandidatePath(rawUrl)) {
      queueCandidate(explicitEntries, node, rawUrl, true);
    }
  }

  function buildParagraphDirTimeline(
    rawSlice: string,
    paraStart: number,
    initialDir?: string,
  ): { entries: Array<{ offset: number; dir?: string }>; finalDir?: string; hasDeclaration: boolean } {
    const entries: Array<{ offset: number; dir?: string }> = [{ offset: paraStart, dir: initialDir }];
    let currentDir = initialDir;
    let hasDeclaration = false;
    let cursor = 0;
    while (cursor <= rawSlice.length) {
      const nl = rawSlice.indexOf("\n", cursor);
      const lineEnd = nl === -1 ? rawSlice.length : nl;
      const rawLine = rawSlice.slice(cursor, lineEnd).replace(/\r$/, "");
      const cleanLine = rawLine.replace(/^(?:\s*>\s*)+/, "");
      const declared = extractDirectoryContextFromText(cleanLine);
      if (declared) {
        currentDir = declared;
        hasDeclaration = true;
        entries.push({ offset: paraStart + cursor, dir: currentDir });
      }
      if (nl === -1) break;
      cursor = nl + 1;
    }
    return { entries, finalDir: currentDir, hasDeclaration };
  }

  function resolveDirAtOffset(
    entries: ReadonlyArray<{ offset: number; dir?: string }>,
    offset: number | undefined,
    fallbackDir?: string,
  ): string | undefined {
    if (offset === undefined) return fallbackDir;
    let active = entries[0]?.dir;
    for (const entry of entries) {
      if (entry.offset <= offset) active = entry.dir;
      else break;
    }
    return active;
  }

  function visit(node: MarkdownNode, dirContext?: string, dirLookup?: (offset?: number) => string | undefined) {
    if (node.type === "list") {
      // A directory bullet scopes subsequent siblings and their nested lists,
      // never the next paragraph outside this list or a preceding item.
      let current = dirContext;
      for (const item of node.children ?? []) {
        const header = item.children?.[0];
        if (header?.type === "paragraph") {
          const label = collectNodeText(header).split(/\r?\n/, 1)[0];
          const declared = extractDirectoryContextFromText(label);
          if (declared || LABELED_DIR_RE.test(label)) current = declared;
        }
        visit(item, current);
      }
      return;
    }
    if (node.type === "paragraph" && node.children) collectPairedNames(node.children);
    if (node.type === "root" || node.type === "blockquote" || node.type === "listItem") {
      let activeDir = dirContext;
      let prevEnd: number | undefined;
      let prevBlockType: string | undefined;
      for (const child of node.children ?? []) {
        const startOffset = child.position?.start.offset;
        if (prevEnd !== undefined && startOffset !== undefined && startOffset > prevEnd) {
          const gap = source.slice(prevEnd, startOffset);
          if (/\r?\n[ \t]*\r?\n[ \t]*\r?\n/.test(gap)) activeDir = undefined;
        }
        if (child.type === "heading" || child.type === "thematicBreak") {
          activeDir = undefined;
          visit(child, undefined);
        } else if (child.type === "code" || child.type === "definition") {
          visit(child, undefined);
        } else if (child.type === "paragraph") {
          const paraStart = child.position?.start.offset;
          const paraEnd = child.position?.end.offset;
          if (paraStart !== undefined && paraEnd !== undefined) {
            const rawSlice = source.slice(paraStart, paraEnd);
            const seedDir = prevBlockType === "list" || prevBlockType === "table" ? undefined : activeDir;
            const timeline = buildParagraphDirTimeline(rawSlice, paraStart, seedDir);
            const lookup = (offset?: number) => resolveDirAtOffset(timeline.entries, offset, timeline.finalDir);
            visit(child, timeline.finalDir, lookup);
            activeDir = timeline.finalDir;
            if (node.type !== "listItem" && !timeline.hasDeclaration && activeDir && !/[:：]\s*$/.test(rawSlice.trim()) && !rawSlice.includes(".")) {
              activeDir = undefined;
            }
          } else {
            const rawSlice = collectNodeText(child);
            const declared = extractDirectoryContextFromText(rawSlice);
            if (declared) {
              activeDir = declared;
            } else if (prevBlockType === "list" || prevBlockType === "table") {
              activeDir = undefined;
            }
            visit(child, activeDir);
            if (!declared && activeDir && !/[:：]\s*$/.test(rawSlice.trim()) && !rawSlice.includes(".")) {
              activeDir = undefined;
            }
          }
        } else {
          visit(child, activeDir);
        }
        prevEnd = child.position?.end.offset;
        prevBlockType = child.type;
      }
      return;
    }
    const effectiveDir = dirLookup ? dirLookup(node.position?.start.offset) : dirContext;
    if (node.type === "inlineCode") {
      const raw = source.slice(node.position?.start.offset, node.position?.end.offset);
      const value = raw.replace(/^`+|`+$/g, "");
      if (value !== node.value || value === "console.log") return;
      const boundValue = joinDirectoryContext(effectiveDir, effectiveDir ? pairedNames.get(node) ?? value : value);
      if (!queueCandidate(inlineEntries, node, boundValue, false, true) && isTraversalImageRef(value)) {
        rejectedNodes.add(node);
      }
      return;
    }
    if (node.type === "link") {
      const rawUrl = node.url ?? "";
      const explicitBracket = source[node.position?.start.offset ?? -1] === "[";
      processLinkLikeNode(node, rawUrl, explicitBracket, effectiveDir);
      return;
    }
    if (node.type === "linkReference") {
      const defUrl = typeof node.identifier === "string" ? defs.get(node.identifier.trim().toLowerCase()) : undefined;
      if (defUrl !== undefined) {
        processLinkLikeNode(node, defUrl, true, effectiveDir);
      }
      return;
    }
    if (node.type === "image") {
      processImageLikeNode(node, node.url ?? "", effectiveDir);
      return;
    }
    if (node.type === "imageReference") {
      const defUrl = typeof node.identifier === "string" ? defs.get(node.identifier.trim().toLowerCase()) : undefined;
      if (defUrl !== undefined) {
        processImageLikeNode(node, defUrl, effectiveDir);
      }
      return;
    }
    if (node.type === "code" || node.type === "definition") {
      return;
    }
    if (!node.children?.length) return;
    if (!splitBareFiles) {
      node.children.forEach((child) => visit(child, dirContext, dirLookup));
      return;
    }
    let mutated = false;
    const nextChildren: MarkdownNode[] = [];
    for (const child of node.children) {
      if (child.type === "text" && typeof child.value === "string") {
        if (!child.value.includes(".")) {
          nextChildren.push(child);
          continue;
        }
        const textDir = dirLookup ? dirLookup(child.position?.start.offset) : dirContext;
        const { segments } = extractPlainTextFileSegments(child.value, textDir);
        if (!segments.some((s) => s.kind !== "text")) {
          nextChildren.push(child);
          continue;
        }
        const pieces: MarkdownNode[] = [];
        for (const seg of segments) {
          if (seg.kind === "text") {
            pieces.push({ type: "text", value: seg.text });
          } else if (seg.kind === "rejected") {
            const rejNode: MarkdownNode = {
              type: "text",
              value: seg.text,
              data: { hName: "code", hProperties: { "data-image-rejected": "outside" } },
            };
            rejectedNodes.add(rejNode);
            pieces.push(rejNode);
          } else {
            const spanNode: MarkdownNode = {
              type: "text",
              value: seg.text,
              data: { hName: "span" },
            };
            queueCandidate(inlineEntries, spanNode, seg.candidate, true);
            pieces.push(spanNode);
          }
        }
        nextChildren.push(...pieces);
        mutated = true;
      } else {
        visit(child, dirContext, dirLookup);
        nextChildren.push(child);
      }
    }
    if (mutated) node.children = nextChildren;
  }

  visit(root, undefined);
  for (const entry of [...explicitEntries, ...inlineEntries]) {
    if (candidates.has(entry.value) || candidates.size < MAX_FILE_RESOLVE_CANDIDATES) {
      candidates.add(entry.value);
      nodes.set(entry.node, entry.value);
    }
  }
  return { candidates: [...candidates], nodes, rejectedNodes };
}

export function remarkFileLinks({ scan }: { scan: boolean }) {
  return (root: MarkdownNode, file: { value: unknown }) => {
    let candidates: string[] = [];
    if (scan) {
      const links = findFileLinks(root, String(file.value), true);
      candidates = links.candidates;
      for (const [node, path] of links.nodes) {
        node.data = {
          ...node.data,
          hProperties: { ...node.data?.hProperties, "data-file-path": path },
        };
      }
      for (const node of links.rejectedNodes) {
        node.data = {
          ...node.data,
          hProperties: { ...node.data?.hProperties, "data-image-rejected": "outside" },
        };
      }
    } else {
      // Fast-path: plain markdown/code without any link/image/URI syntax needs zero AST walks,
      // while STILL wrapping root.children in <section data-file-paths="[]"> below to preserve DOM text selections!
      const src = String(file.value);
      const needsStreamingWalk =
        src.includes("]") ||
        src.includes("http") ||
        src.includes("file:") ||
        src.includes("data:") ||
        src.includes("javascript:") ||
        src.includes("vbscript:");
      if (needsStreamingWalk) {
        // Even while streaming, mark images, reference images, and neutralize image-wrapping links for direct display.
        const defs = collectDefinitions(root);
        const markStreamingImageNode = (imgNode: MarkdownNode, rawImgUrl: string, linkHref?: string) => {
          const trimmedImg = rawImgUrl.trim();
          const safeLinkHref =
            linkHref && !isUnsafeImageScheme(rawImgUrl) && isValidHttpUrl(linkHref) ? linkHref.trim() : undefined;
          imgNode.data = {
            ...imgNode.data,
            ...(imgNode.type === "imageReference" ? { hName: "img" } : {}),
            hProperties: {
              ...imgNode.data?.hProperties,
              ...(imgNode.type === "imageReference"
                ? { alt: collectNodeText(imgNode), src: isSafeDirectImageSrc(rawImgUrl) ? trimmedImg : "" }
                : {}),
              "data-raw-src": rawImgUrl,
              ...(safeLinkHref ? { "data-image-link-href": safeLinkHref } : {}),
            },
          };
        };
        const markStreamingNodes = (n: MarkdownNode) => {
          if (n.type === "image") {
            markStreamingImageNode(n, n.url ?? "");
            return;
          }
          if (n.type === "imageReference") {
            const defUrl = typeof n.identifier === "string" ? defs.get(n.identifier.trim().toLowerCase()) : undefined;
            if (defUrl !== undefined) {
              markStreamingImageNode(n, defUrl);
            }
            return;
          }
          if (n.type === "link" || n.type === "linkReference") {
            const rawUrl =
              n.type === "link"
                ? (n.url ?? "")
                : typeof n.identifier === "string"
                  ? (defs.get(n.identifier.trim().toLowerCase()) ?? "")
                  : "";
            const wrapper = inspectImageWrapperLink(n, rawUrl, defs);
            if (wrapper.isImageWrapper) {
              if (wrapper.innerImageNode && wrapper.innerImageUrl !== undefined) {
                markStreamingImageNode(
                  wrapper.innerImageNode,
                  wrapper.innerImageUrl,
                  wrapper.innerUnsafe ? undefined : wrapper.externalLinkHref,
                );
              }
              n.data = {
                ...n.data,
                hName: "span",
                hProperties: { ...n.data?.hProperties, "data-neutralized-image-link": "true" },
              };
              return;
            }
          }
          n.children?.forEach(markStreamingNodes);
        };
        markStreamingNodes(root);
      }
    }
    root.children = [
      {
        type: "paragraph",
        data: { hName: "section", hProperties: { "data-file-paths": JSON.stringify(candidates) } },
        children: root.children,
      },
    ];
  };
}
