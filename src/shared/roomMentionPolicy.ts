const MENTION_BOUNDARY_RE = /[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》]/;
const STEWARD_ALIAS_AT_START_RE =
  /^(?:ai\s*大管家|ai\s*管家|大管家|steward)(?=$|[\s,，;；:：?!！？。、.()（）\[\]【】"'“”‘’「」『』《》])/i;

export interface StewardMentionParseResult {
  mentionsSteward: boolean;
  promptWithoutSteward: string;
  stewardPrompt: string;
}

/**
 * Single source of truth for detecting `@AI大管家` / `@AI 大管家` / `@AI管家` / `@大管家` / `@steward`
 * across renderer and kernel.
 *
 * When a real room member's `label` (or `memberId`) collides with the mention at the same `@`
 * position, the mention resolves to that member instead of silently targeting the steward.
 */
export function parseStewardMention(
  prompt: string,
  members?: readonly { memberId?: string; label: string }[],
): StewardMentionParseResult {
  const memberKeysLower: string[] = [];
  const seenKeys = new Set<string>();
  for (const m of members ?? []) {
    const label = m.label.trim().toLowerCase();
    if (label && !seenKeys.has(label)) {
      seenKeys.add(label);
      memberKeysLower.push(label);
    }
    const id = m.memberId?.trim().toLowerCase();
    if (id && !seenKeys.has(id)) {
      seenKeys.add(id);
      memberKeysLower.push(id);
    }
  }

  let mentionsSteward = false;
  let result = "";
  let i = 0;
  while (i < prompt.length) {
    if (prompt[i] === "@" && (i === 0 || MENTION_BOUNDARY_RE.test(prompt[i - 1]!))) {
      const after = prompt.slice(i + 1);
      const afterLower = after.toLowerCase();
      const collidesWithMember = memberKeysLower.some((key) => {
        if (!afterLower.startsWith(key)) return false;
        const nextCh = afterLower[key.length];
        return nextCh === undefined || MENTION_BOUNDARY_RE.test(nextCh);
      });
      if (!collidesWithMember) {
        const match = STEWARD_ALIAS_AT_START_RE.exec(after);
        if (match) {
          mentionsSteward = true;
          i += 1 + match[0].length;
          if (result.length === 0 || /[ \t\n\r]$/.test(result)) {
            while (i < prompt.length && (prompt[i] === " " || prompt[i] === "\t")) {
              i += 1;
            }
          }
          continue;
        }
      }
    }
    result += prompt[i]!;
    i += 1;
  }

  const promptWithoutSteward = result.trim();
  const stewardPrompt = promptWithoutSteward.replace(/^[,，:：;；!?！？ \t]+/, "").trim();
  return { mentionsSteward, promptWithoutSteward, stewardPrompt };
}
