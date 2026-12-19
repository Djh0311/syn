import { redactImageData, redactSecrets } from "../../../shared/redaction";
import type { AssistantContentBlock } from "../../../shared/protocol";

const PUBLIC_TOOL_SUMMARY_KEYS = [
  "summary",
  "preview",
  "output",
  "stdout",
  "stderr",
  "result",
  "text",
  "message",
  "error",
] as const;
const utf8Encoder = new TextEncoder();

export function agyRetries(text: string) {
  const details: string[] = [];
  const body = text
    .split("\n")
    .filter((line) => {
      if (!/^\s*⚠\s*API error \(attempt \d+\):/i.test(line)) return true;
      details.push(redactSecrets(line));
      return false;
    })
    .join("\n");
  const interrupted = /(?:^|\n)\s*⚠ There was a network issue connecting to the server[^\n]*$/.test(body.trimEnd());
  return { details, body, interrupted };
}

/** Reasoning some agents print inline; the compact (assistant panel) view never shows it. */
export const stripThinking = (text: string) => text.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/gi, "").trim();

export function projectAssistantBlocksForView(
  blocks: readonly AssistantContentBlock[],
  opts: { compact: boolean; agy: boolean },
): { index: number; block: AssistantContentBlock }[] {
  if (!opts.compact) {
    const out: { index: number; block: AssistantContentBlock }[] = [];
    blocks.forEach((b, index) => {
      if (b.type === "image") {
        out.push({ index, block: b });
      } else {
        const text = opts.agy ? agyRetries(b.text).body : b.text;
        if (text) out.push({ index, block: { type: "text", text } });
      }
    });
    return out;
  }

  let inThink = false;
  const out: { index: number; block: AssistantContentBlock }[] = [];
  const openRe = /<think\b[^>]*>/i;
  const closeRe = /<\/think\s*>/i;

  blocks.forEach((b, index) => {
    if (b.type === "image") {
      if (!inThink) out.push({ index, block: b });
      return;
    }
    let rest = opts.agy ? agyRetries(b.text).body : b.text;
    let visible = "";
    while (rest.length > 0) {
      if (inThink) {
        const closeMatch = closeRe.exec(rest);
        if (!closeMatch || closeMatch.index === undefined) {
          rest = "";
          break;
        }
        inThink = false;
        rest = rest.slice(closeMatch.index + openReOrCloseLen(closeMatch[0]));
      } else {
        const openMatch = openRe.exec(rest);
        if (!openMatch || openMatch.index === undefined) {
          visible += rest;
          rest = "";
          break;
        }
        visible += rest.slice(0, openMatch.index);
        inThink = true;
        rest = rest.slice(openMatch.index + openMatch[0].length);
      }
    }
    const trimmed = visible.trim();
    if (trimmed) out.push({ index, block: { type: "text", text: trimmed } });
  });
  return out;
}

function openReOrCloseLen(s: string) {
  return s.length;
}

export function summarizeToolOutput(rawOutput: unknown): {
  summaryText?: string;
  truncated?: boolean;
  bytes?: number;
} {
  if (rawOutput === undefined || rawOutput === null || rawOutput === "") return {};
  const safe = rawOutput;
  if (
    safe &&
    typeof safe === "object" &&
    !Array.isArray(safe) &&
    (safe as { truncated?: unknown }).truncated === true &&
    typeof (safe as { preview?: unknown }).preview === "string"
  ) {
    const rawPreview = redactImageData((safe as { preview: string }).preview);
    const preview = rawPreview.length > 600 ? rawPreview.slice(0, 600) + "…" : rawPreview;
    const bytes =
      typeof (safe as { bytes?: unknown }).bytes === "number"
        ? (safe as { bytes: number }).bytes
        : utf8Encoder.encode(rawPreview).byteLength;
    return { summaryText: preview, truncated: true, bytes };
  }
  let extractedText: string | undefined;
  if (typeof safe === "string") {
    extractedText = safe;
  } else if (typeof safe === "number" || typeof safe === "boolean") {
    extractedText = String(safe);
  } else if (Array.isArray(safe)) {
    const lines: string[] = [];
    for (const entry of safe) {
      if (typeof entry === "string" && entry) lines.push(entry);
      else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        if (obj.type === "text" && typeof obj.text === "string" && obj.text) lines.push(obj.text);
        else if (
          obj.type === "content" &&
          obj.content &&
          typeof obj.content === "object" &&
          (obj.content as { type?: unknown }).type === "text" &&
          typeof (obj.content as { text?: unknown }).text === "string"
        ) {
          lines.push((obj.content as { text: string }).text);
        }
      }
    }
    if (lines.length) extractedText = lines.join("\n");
  } else if (safe && typeof safe === "object") {
    const obj = safe as Record<string, unknown>;
    const lines: string[] = [];
    for (const key of PUBLIC_TOOL_SUMMARY_KEYS) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        lines.push(val);
      } else if (typeof val === "number" || typeof val === "boolean") {
        lines.push(`${key}: ${String(val)}`);
      }
    }
    if (lines.length) extractedText = lines.join("\n");
  }
  if (!extractedText) return {};
  const cleaned = redactImageData(extractedText).trim();
  if (!cleaned) return {};
  const totalUtf8Bytes = utf8Encoder.encode(cleaned).byteLength;
  if (cleaned.length > 600) {
    return { summaryText: cleaned.slice(0, 600) + "…", truncated: true, bytes: totalUtf8Bytes };
  }
  return { summaryText: cleaned, bytes: totalUtf8Bytes };
}

export function summarizeToolInput(input: unknown) {
  const obj = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const value = obj?.command ?? obj?.cmd ?? obj?.path ?? input;
  const text = summarizeToolOutput(Array.isArray(value) && value.every(v => typeof v === "string") ? value.join(" ") : value).summaryText;
  return text ? redactSecrets(text) : undefined;
}
