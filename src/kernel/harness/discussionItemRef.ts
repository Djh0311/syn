import { createHash } from "node:crypto";

export const DISCUSSION_ITEM_ANCHOR_SUFFIX_RE =
  /(?:\s*(?:<a\s+id=["']item-[0-9a-f]{8}["']\s*><\/a>|<!--\s*syn-item:[^>]*-->))+\s*$/i;

const TRAILING_DECISION_TAG_RE =
  /(?:\s*(?:\[(?:decisionId|id):([^\s\]]+)\]|<!--\s*(?:decisionId|id)\s*:\s*([^\s>]+?)\s*-->))\s*(?=[。.\s]*$)/i;

const CONSERVATIVE_PUNCT_RUN_RE = /[，,。；;：:！!？?、"'“”‘’【】（）()]+/g;

export interface ExtractedDiscussionItemRef {
  ref: string;
  anchorId: string;
  section: "approved" | "pending" | "suggestions";
  text: string;
}

/**
 * Conservatively normalize a discussion conclusion item's text for stable anchor hashing.
 * Matches `normalizeConservativeDecisionKey("room_item", cleaned)` behavior bit-for-bit
 * while staying a zero-dependency L3 leaf module.
 */
export function normalizeDiscussionConclusionItemText(itemText: string): string {
  let working = itemText.replace(DISCUSSION_ITEM_ANCHOR_SUFFIX_RE, "").trim();
  while (true) {
    const match = TRAILING_DECISION_TAG_RE.exec(working);
    if (!match) break;
    working = working.slice(0, match.index) + working.slice(match.index + match[0].length);
  }
  const base = working.trim().replace(/\.+$/, "").trim().toLowerCase();
  const withoutNonDigitPunct = base.replace(
    CONSERVATIVE_PUNCT_RUN_RE,
    (match, offset: number, full: string) => {
      const prev = offset > 0 ? full[offset - 1] : "";
      const next = offset + match.length < full.length ? full[offset + match.length] : "";
      if (/\d/.test(prev) && /\d/.test(next)) {
        return match;
      }
      return "";
    },
  );
  return withoutNonDigitPunct.replace(/\s+/g, " ").trim();
}

export function computeDiscussionItemAnchorId(itemText: string): string {
  const normalized = normalizeDiscussionConclusionItemText(itemText);
  const key = `room_item::${normalized}`;
  const hash8 = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `item-${hash8}`;
}

/**
 * Compute a stable single-item reference (`<discussionRelPath>#item-<hash8>`) from the full
 * normalized item text so long items sharing the same prefix never collide and moving across
 * sections keeps the exact same anchor.
 */
export function computeDiscussionItemRef(discussionRelPath: string, itemText: string): string {
  const normalizedRel = discussionRelPath.trim().replace(/\\/g, "/");
  return `${normalizedRel}#${computeDiscussionItemAnchorId(itemText)}`;
}

/** Extract stable single-item references from an exported discussion conclusion Markdown file. */
export function extractDiscussionItemRefs(
  discussionRelPath: string,
  markdown: string,
): ExtractedDiscussionItemRef[] {
  const results: ExtractedDiscussionItemRef[] = [];
  let section: ExtractedDiscussionItemRef["section"] | null = null;
  let inHtmlComment = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inHtmlComment = true;
      continue;
    }
    if (inHtmlComment) {
      if (trimmed.includes("-->")) inHtmlComment = false;
      continue;
    }
    if (trimmed === "## 已拍板") {
      section = "approved";
      continue;
    }
    if (trimmed === "## 待拍板") {
      section = "pending";
      continue;
    }
    if (trimmed === "## 仅建议") {
      section = "suggestions";
      continue;
    }
    if (/^#{1,2}\s+/.test(trimmed)) {
      section = null;
      continue;
    }
    if (!section) continue;
    const bullet = /^-\s+(.+)$/.exec(trimmed);
    if (!bullet) continue;
    const text = bullet[1]!.replace(DISCUSSION_ITEM_ANCHOR_SUFFIX_RE, "").trim();
    if (!text || /^（暂无.+事项）$/.test(text)) continue;
    const anchorId = computeDiscussionItemAnchorId(text);
    results.push({
      ref: computeDiscussionItemRef(discussionRelPath, text),
      anchorId,
      section,
      text,
    });
  }
  return results;
}
