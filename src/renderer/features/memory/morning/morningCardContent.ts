import type { MorningCompanionDecision, MorningCompanionHighlight } from "../../../../shared/protocol";

export type MorningContentCard = MorningCompanionDecision | MorningCompanionHighlight;

export function morningCardDetailRows(card: MorningContentCard): Array<{ label: string; text: string }> {
  return [
    { label: "之前", text: card.before },
    { label: "现在", text: card.after },
    { label: "卡点 / 下一步", text: card.blocker },
    { label: "建议", text: card.recommendation },
    { label: "代价", text: card.cost },
  ].flatMap(({ label, text }) => text?.trim() ? [{ label, text }] : []);
}

export function morningCardEvidence(card: MorningContentCard): string[] {
  if (card.evidence?.length) return card.evidence;
  const locator = card.locator;
  if (!locator) return [];
  return [
    locator.quoteExcerpt,
    locator.threadId ? `threadId=${locator.threadId}${locator.itemId ? ` · itemId=${locator.itemId}` : ""}` : undefined,
    locator.projectCardPath,
    locator.artifactRelPath ? `${locator.artifactRelPath}${locator.artifactVersion ? ` · ${locator.artifactVersion}` : ""}` : undefined,
  ].filter((text): text is string => Boolean(text?.trim()));
}

export function formatMorningCardDetails(card: MorningContentCard): string {
  return [
    ...morningCardDetailRows(card).map(({ label, text }) => `${label}：${text}`),
    ...morningCardEvidence(card).map((text) => `证据：${text}`),
  ].join("\n");
}
