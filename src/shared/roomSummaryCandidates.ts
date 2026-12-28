export const ROOM_PLAIN_SUMMARY_CANDIDATE_MAX_CHARS = 600;

function isPlainSummaryPlaceholderItem(text: string): boolean {
  return /^(?:暂无|无|none|n\/a|-)$/i.test(text.trim());
}

function cleanPlainSummaryBulletLine(line: string): string {
  return line.replace(/^\s*(?:[-*+•]|\d+[.)、])\s*/, "").trim();
}

/**
 * Extracts approval candidates from an unstructured / plain-text summary using identical
 * rules on both renderer and kernel so displayed checkboxes and server approvals match 1:1.
 */
export function extractCandidatesFromPlainSummary(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const hasKnownHeading = /^#{1,4}\s*(?:共识|分歧|待拍板|仅建议)/m.test(trimmed);
  if (hasKnownHeading) {
    const consensusAndPending: string[] = [];
    let active: "consensus" | "pendingDecisions" | "other" | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      const h = line.match(/^#{1,4}\s*(.+)$/)?.[1]?.trim();
      if (h) {
        if (/共识/.test(h)) active = "consensus";
        else if (/待拍板/.test(h)) active = "pendingDecisions";
        else active = "other";
        continue;
      }
      if (active !== "consensus" && active !== "pendingDecisions") continue;
      const item = cleanPlainSummaryBulletLine(line);
      if (!item || isPlainSummaryPlaceholderItem(item)) continue;
      consensusAndPending.push(item);
    }
    const combined = Array.from(new Set(consensusAndPending));
    if (combined.length > 0) return combined;
  }

  const bullets: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+•]|\d+[.)、])\s*(.+)$/.exec(line);
    if (m?.[1]) {
      const cleaned = m[1].trim();
      if (cleaned && !isPlainSummaryPlaceholderItem(cleaned)) bullets.push(cleaned);
    }
  }
  if (bullets.length > 0) return Array.from(new Set(bullets));

  const singleLine = trimmed.replace(/\s*\r?\n\s*/g, " ").trim();
  return singleLine ? [singleLine.slice(0, ROOM_PLAIN_SUMMARY_CANDIDATE_MAX_CHARS)] : [];
}

export interface StewardCandidateSummaryInput {
  consensus: readonly string[];
  divergences: readonly string[];
  pendingDecisions: readonly string[];
  suggestions: readonly string[];
}

/**
 * Resolves the authoritative candidate list from either structured steward output
 * (`consensus` + `pendingDecisions`) or unstructured fallback text.
 */
export function resolveRoomConclusionCandidates(
  steward?: StewardCandidateSummaryInput | null,
  fallbackText?: string | null,
): string[] {
  if (steward) {
    const stewardCandidates = Array.from(new Set([...steward.consensus, ...steward.pendingDecisions]));
    if (stewardCandidates.length > 0) return stewardCandidates;
    if (steward.suggestions.length > 0 || steward.divergences.length > 0) return [];
  }
  return fallbackText ? extractCandidatesFromPlainSummary(fallbackText) : [];
}
