import type { ResolvedDecisionMeta } from "./decisionCoordinator";
import {
  PARTIAL_SCOPE_QUALIFIER_RE, canonicalDecisionText, cleanDecisionClause,
  splitAwaiting, splitCompoundOverviewClauses, stripSubQuestionClause,
} from "./decisionHelpers";
import { hashContent } from "./markdownStorePaths";
import { extractExplicitDecisionTag, type OverviewRowLike } from "./overviewDecisions";

const marker = /[①-⑳]|(?<=^|[；;、，,\s])(?:[（(]\d{1,2}[）)]|\d{1,2}(?:[.．](?!\d)|[、)）])|[一二三四五六七八九十]+、)/gu;

export function splitOverviewSlot(text: string) {
  const marks = [...text.matchAll(marker)];
  if (marks.length > 1 || (marks.length && !/[；;]/.test(text) && !text.slice(0, marks[0].index).trim())) {
    const prefix = text.slice(0, marks[0].index);
    const rows = marks.map((m, i) => text.slice(m.index, marks[i + 1]?.index));
    return {
      clauses: rows.map(row => row.replace(marker, "").replace(/[；;、，,\s]+$/, "").trim()),
      retain: (removed: Set<number>) =>
        (prefix + rows.filter((_, i) => !removed.has(i)).join("")).replace(/^[；;、，,\s]+|[；;、，,\s]+$/g, ""),
    };
  }
  const segments = splitAwaiting(text);
  if (segments.length > 1) return {
    clauses: segments.map(cleanDecisionClause),
    retain: (removed: Set<number>) => segments.filter((_, i) => !removed.has(i)).join("；"),
  };
  const compound = splitCompoundOverviewClauses(text);
  return { clauses: compound.length ? compound : [text] };
}

function tokens(text: string) {
  const result = new Set<string>();
  for (const match of text.matchAll(/[\p{Script=Han}]+|[a-z0-9]+/gu)) {
    const word = match[0];
    if (/^[a-z0-9]/.test(word)) result.add(word);
    else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
  }
  return result;
}

function similarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  // A shared subject alone cannot resolve conflicting amounts, versions or negations.
  const qualifiers = (s: string) => s.match(/\d+(?:[.:]\d+)*%?|不|禁止|取消|暂停|暂缓|无需|拒绝/g)?.join("|");
  if (qualifiers(a) !== qualifiers(b)) return 0;
  const left = tokens(a), right = tokens(b);
  const common = [...left].filter(t => right.has(t)).length;
  return common >= 3 ? 2 * common / (left.size + right.size) : 0;
}

function matchingClauses(clauses: string[], wanted: string[]) {
  const keys = clauses.map(canonicalDecisionText);
  const removed = new Set<number>();
  for (const clause of wanted) {
    const key = canonicalDecisionText(clause.replace(marker, ""));
    const scores = keys.map(k => similarity(k, key));
    const best = Math.max(...scores);
    const index = scores.indexOf(best);
    if (best < 0.65 || scores.some((s, i) => i !== index && (s === best || (best < 1 && best - s < 0.2)))) continue;
    removed.add(index);
  }
  return removed;
}

function scope(meta: ResolvedDecisionMeta) {
  const card = meta.matchedCompanion ?? meta.companionCtx?.decision;
  const parent = card?.overviewDecisionId ?? meta.overviewDecisionId;
  const project = card?.locator.projectId;
  const name = meta.projectName ?? card?.locator.projectName;
  const siblings = (meta.companionCtx?.companion.featuredDecisions ?? []).filter(s => {
    if (project && s.locator.projectId && project !== s.locator.projectId) return false;
    if (name && s.locator.projectName && name !== s.locator.projectName) return false;
    if (parent || s.overviewDecisionId) return s.overviewDecisionId === (parent ?? meta.decisionId);
    return Boolean((project && project === s.locator.projectId) || (name && name === s.locator.projectName));
  });
  const covered = new Set(meta.coveredSubQuestionIds);
  const wanted = new Set(meta.answeredSubQuestionClauses);
  if (meta.subQuestionClause?.trim()) wanted.add(meta.subQuestionClause);
  for (const s of siblings) {
    if (s.subQuestionId && covered.has(s.subQuestionId)) wanted.add(s.subQuestionClause ?? s.title);
  }
  const pending = siblings.filter(s => {
    const previous = meta.allReceipts?.[s.decisionId];
    return !previous || previous.status === "revoked" || previous.status === "deferred";
  });
  const uncovered = pending.filter(s => s.decisionId !== meta.decisionId && s.decisionId !== meta.targetDecisionId &&
    !(s.subQuestionId && (s.subQuestionId === meta.subQuestionId || covered.has(s.subQuestionId))));
  const hasUncoveredSiblings = siblings.length > 1 && uncovered.length > 0;
  const partial = Boolean(meta.subQuestionId?.trim() || meta.subQuestionClause?.trim() || covered.size ||
    meta.answeredSubQuestionClauses?.length || meta.overviewScopeMode === "partial" || hasUncoveredSiblings);
  if (partial && !meta.subQuestionClause?.trim() && card?.title) wanted.add(card.title);
  const allCovered = siblings.length > 1 && pending.length > 0 && !uncovered.length;
  return { partial, allCovered, hasUncoveredSiblings, wanted: [...wanted].map(cleanDecisionClause).filter(Boolean) };
}

export function buildOverviewClauseEdit(
  overviewText: string,
  overviewMatch: OverviewRowLike,
  meta: ResolvedDecisionMeta,
): { relPath: string; content: string; expectedFileHash: string } | null {
  const { index, slot, prefix, ending } = overviewMatch;
  const parts = [...overviewMatch.parts];
  const raw = parts[slot];
  if (!raw) return null;
  const hadPeriod = raw.trim().endsWith("。") || parts.at(-1)?.trim().endsWith("。") === true;
  const { explicitId, strippedText } = extractExplicitDecisionTag(raw);
  const text = cleanDecisionClause(strippedText);
  const hasPartialQualifier = Boolean(meta.decisionText && PARTIAL_SCOPE_QUALIFIER_RE.test(meta.decisionText));
  let remaining = "";
  if (meta.remainingOverviewClause !== undefined) {
    const rem = cleanDecisionClause(meta.remainingOverviewClause);
    remaining = rem === "无" ? "" : rem;
    if (!remaining) {
      const { partial, hasUncoveredSiblings } = scope(meta);
      const { clauses } = splitOverviewSlot(text);
      if (hasPartialQualifier || (partial && hasUncoveredSiblings) || (clauses.length > 1 && meta.overviewScopeMode !== "all")) return null;
    } else if (explicitId && !/\[decisionId:[^\]]+\]/.test(remaining)) {
      remaining += ` [decisionId:${explicitId}]`;
    }
  } else {
    if (meta.overviewScopeMode === "unknown" || !text) return null;
    const { partial, allCovered, hasUncoveredSiblings, wanted } = scope(meta);
    const explicitMatch = explicitId && (explicitId === meta.decisionId || explicitId === meta.targetDecisionId);
    const childSlot = explicitId && explicitId === meta.subQuestionId && explicitId !== meta.overviewDecisionId &&
      explicitId !== meta.matchedCompanion?.overviewDecisionId;
    const { clauses, retain } = splitOverviewSlot(text);
    const compound = clauses.length > 1;
    if (partial && !childSlot) {
      if (!wanted.length) return null;
      const exact = stripSubQuestionClause(text, wanted);
      const removed = matchingClauses(clauses, wanted);
      if (!removed.size) return null;
      if (removed.size === clauses.length) {
        if (hasPartialQualifier) return null;
        const otherSlotsRemain = parts.some(
          (p, i) => i !== slot && Boolean(cleanDecisionClause(extractExplicitDecisionTag(p).strippedText)),
        );
        const answeredAll = compound && clauses.every(c => meta.answeredSubQuestionClauses?.some(
          answer => canonicalDecisionText(answer) === canonicalDecisionText(c)));
        if ((compound || !otherSlotsRemain) && (hasUncoveredSiblings || !(allCovered || answeredAll || meta.overviewScopeMode === "all"))) return null;
      } else {
        // A substring hit can land inside a different, longer sibling. Check the entire remainder.
        const kept = clauses.filter((_, i) => !removed.has(i));
        if (retain) remaining = cleanDecisionClause(retain(removed));
        else {
          const hits = clauses.filter((_, i) => removed.has(i));
          const valid = (result: string | null) => result && result !== text &&
            kept.every(c => result.includes(c)) && !hits.some(c => result.includes(c));
          const stripped = valid(exact) ? exact : stripSubQuestionClause(text, hits);
          remaining = stripped && valid(stripped) ? stripped : kept.join("、");
        }
        if (!remaining || remaining === text) return null;
        if (explicitId) remaining += ` [decisionId:${explicitId}]`;
      }
    } else if (hasPartialQualifier) {
      return null;
    } else if (compound && !childSlot && meta.overviewScopeMode !== "all" && !allCovered) {
      return null;
    } else if (explicitId && !explicitMatch && !childSlot && explicitId !== meta.overviewDecisionId) {
      return null;
    }
  }
  if (remaining) parts[slot] = remaining + (hadPeriod ? "。" : "");
  else parts.splice(slot, 1);
  const hasRemaining = parts.some(p => cleanDecisionClause(extractExplicitDecisionTag(p).strippedText));
  let nextBody = hasRemaining ? parts.join("；") : "无。";
  if (hasRemaining && hadPeriod && !/[。.]$/.test(nextBody.trim())) nextBody = nextBody.trimEnd() + "。";
  const lines = overviewText.split("\n");
  lines[index] = prefix + nextBody + ending;
  const uIdx = lines.findIndex(line => /^>\s*更新[：:]/.test(line));
  if (uIdx >= 0) lines[uIdx] = lines[uIdx].replace(/^(\s*>\s*更新[：:]\s*).*$/, `$1${meta.day}`);
  return { relPath: "总览.md", content: lines.join("\n"), expectedFileHash: hashContent(overviewText) };
}
