import { foldUserAttachmentMarkers, type TranscriptItem } from "../../shared/protocol";

const THINK_BLOCK_RE = /<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/gi;
const AGY_RETRY_PREFIX_RE = /^(?:(?:⚠️|⚡)?\s*(?:正在重试|模型限流|自动重试|Retry(?:ing)?\s+\d+\/\d+|AGY\s+重试)[^\n]*\n+)+/i;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

// Match fenced code blocks (``` or ~~~) or inline code spans (`...`) so code is NEVER mutated by prose stripping
const CODE_SEGMENT_RE = /(?:^|\n)(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$)|`+[^`\n]+`+/g;

/**
 * Strips thinking blocks, AGY retry chatter, and UI zero-width artifacts from prose segments
 * while preserving fenced code blocks and inline code spans byte-for-byte.
 */
export function cleanMarkdownText(raw: string, opts: { agy?: boolean; stripThink?: boolean } = {}): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(ZERO_WIDTH_RE, "");
  const stripThink = opts.stripThink !== false;

  const placeholders: string[] = [];
  const protectedText = normalized.replace(CODE_SEGMENT_RE, (match) => {
    const idx = placeholders.length;
    placeholders.push(match);
    return `\uE000CODE_SEG_${idx}\uE001`;
  });

  let out = protectedText;
  if (stripThink) {
    out = out.replace(THINK_BLOCK_RE, "");
  }
  if (opts.agy) {
    out = out.replace(AGY_RETRY_PREFIX_RE, "");
  }
  out = out.replace(/\n{3,}/g, "\n\n");

  out = out.replace(/\uE000CODE_SEG_(\d+)\uE001/g, (_, idxStr) => placeholders[Number(idxStr)] ?? "");
  return out.trim();
}

function extractCleanAssistantBody(
  item: Extract<TranscriptItem, { type: "assistant" }>,
  agy: boolean,
): string {
  if (item.contentBlocks?.length) {
    const parts: string[] = [];
    for (const block of item.contentBlocks) {
      if (block.type === "text") {
        const cleaned = cleanMarkdownText(block.text, { agy });
        if (cleaned) parts.push(cleaned);
      }
    }
    if (parts.length) return parts.join("\n\n");
  }
  return cleanMarkdownText(item.text, { agy });
}

/**
 * Builds a clean, paste-ready Markdown transcript containing ONLY user and assistant prose
 * and code blocks — zero UI timestamps, tool-call chrome, status pills, route badges, or thinking tags.
 */
export function buildCleanTranscriptMarkdown(
  items: readonly TranscriptItem[],
  opts: { title?: string; agy?: boolean } = {},
): string {
  const agy = Boolean(opts.agy);
  const sections: string[] = [];

  if (opts.title?.trim()) {
    sections.push(`# ${opts.title.trim()}`);
  }

  for (const item of items) {
    if (item.type === "user") {
      const folded = foldUserAttachmentMarkers(item.text, item.attachments, {
        userTextAuthoritative: item.userTextAuthoritative,
        createdBy: item.createdBy,
      });
      // Never strip literal <think> tags typed by the user!
      const body = folded.replace(/\r\n/g, "\n").replace(ZERO_WIDTH_RE, "").trim();
      if (!body) continue;
      sections.push(`## 用户\n\n${body}`);
    } else if (item.type === "assistant") {
      const body = extractCleanAssistantBody(item, agy);
      if (!body) continue;
      sections.push(`## 助手\n\n${body}`);
    }
    // Intentionally omit tool_call, approval, status, system_error, and UI badges
  }

  return sections.join("\n\n").trim();
}
