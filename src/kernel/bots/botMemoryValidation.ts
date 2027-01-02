const IDLE_ROLLOVER_BLOCK_RE =
  /<!-- auto:idle-rollover -->(?:(?!<!-- auto:idle-rollover -->)[\s\S])*?<!-- \/auto:idle-rollover -->/g;

/**
 * Extract the readable body of a bot's `memory.md` using the single source of truth shared by
 * pre-write validation, post-write verification, and bootstrap prompt injection.
 * Only complete paired legacy `<!-- auto:idle-rollover -->...<!-- /auto:idle-rollover -->` blocks
 * are stripped; any handwritten content outside or after an unclosed tag is strictly preserved.
 */
export function extractReadableBotMemoryBody(content: string): string {
  if (typeof content !== "string") return "";
  return content.replace(IDLE_ROLLOVER_BLOCK_RE, "").trim();
}
