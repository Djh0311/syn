import path from "node:path";
import type * as P from "../../shared/protocol";
import type { ProjectAwaitingDecisionItem, ProjectTodoItem } from "../../shared/contracts/projectHarnessPlan";
import { canonicalDecisionText, cleanDecisionClause, compareArtifactVersions, splitAwaiting } from "./decisionHelpers";
import { hashContent } from "./markdownStorePaths";

export const PROJECT_CARD_DECISIONS_HEADING_RE = /^(?:#{2,3}\s*)?关键决定(?:与长期约束)?\s*$/;
export const OVERVIEW_ACTIVE_SECTION_RE = /^## (在跑|在做|还没开始)(?:\s|[（(]|$)/;
export const OVERVIEW_AWAITING_PLACEHOLDER_RE =
  /^(?:无|现在没有|没有|[详参]?见(?:\[\[)?项目卡(?:[-《「（(：:].*)?)$/;

const TRAILING_DECISION_TAG_RE =
  /(?:\s*(?:\[(?:decisionId|id):([^\s\]]+)\]|<!--\s*(?:decisionId|id)\s*:\s*([^\s>]+?)\s*-->))\s*(?=[。.\s]*$)/i;

const CONSERVATIVE_PUNCT_RUN_RE = /[，,。；;：:！!？?、"'“”‘’【】（）()]+/g;

export interface OverviewAwaitingEntry {
  projectName: string;
  rawText: string;
  cleanText: string;
  explicitDecisionId: string | null;
  decisionId: string;
  normalizedMatchKey: string;
  lineIndex: number;
}

export interface OverviewAwaitingSlot {
  entry: OverviewAwaitingEntry;
  parts: string[];
  slot: number;
  prefix: string;
  ending: string;
}

export interface OverviewRowLike {
  item: P.OverviewMorningDecisionItem;
  index: number;
  parts: string[];
  slot: number;
  prefix: string;
  ending: string;
}

/**
 * Strip trailing explicit `[decisionId:<id>]`, `[id:<id>]`, or `<!-- decisionId:<id> -->`
 * markers from a ledger/overview item and return the extracted explicit ID if present.
 */
export function extractExplicitDecisionTag(rawText: string): {
  explicitId: string | null;
  strippedText: string;
} {
  let working = rawText;
  let explicitId: string | null = null;
  while (true) {
    const match = TRAILING_DECISION_TAG_RE.exec(working);
    if (!match) break;
    const candidate = (match[1] ?? match[2] ?? "").trim();
    if (candidate && !explicitId) explicitId = candidate;
    working = working.slice(0, match.index) + working.slice(match.index + match[0].length);
  }
  return { explicitId, strippedText: working };
}

function normalizeConservativeSegment(raw: string): string {
  const { strippedText } = extractExplicitDecisionTag(raw);
  const base = strippedText.trim().replace(/\.+$/, "").trim().toLowerCase();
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

/**
 * Conservative normalization key that preserves digits, decimal points, `%`, currency symbols,
 * version numbers, negation words, and any `.`, `:`, `-`, `/` or punctuation between two digits.
 */
export function normalizeConservativeDecisionKey(scope: string, text: string): string {
  return `${normalizeConservativeSegment(scope)}::${normalizeConservativeSegment(text)}`;
}

/**
 * Compute a stable ledger/decision ID while keeping legacy raw hashes compatible for existing
 * `总览.md` awaiting items (`overview_awaiting`) and stabilizing `kb_idea` / `ideas` across
 * punctuation or heading changes.
 */
export function computeStableLedgerId(
  namespace: string,
  scope: string,
  rawText: string,
  anchor?: { projectId?: string; sourceThreadId?: string; sourceItemId?: string; overviewDecisionId?: string },
): { id: string; legacyRawId: string; explicitId: string | null; normalizedKey: string } {
  const { explicitId, strippedText } = extractExplicitDecisionTag(rawText);
  const cleanText = cleanDecisionClause(strippedText);
  const legacyRawId = hashContent(
    JSON.stringify(namespace === "overview_awaiting" ? [scope, cleanText] : [namespace, scope, cleanText]),
  );
  const normalizedKey = normalizeConservativeDecisionKey(scope, cleanText);
  const sourceId = anchor?.projectId && anchor.sourceThreadId && anchor.sourceItemId
    ? hashContent(JSON.stringify([namespace, anchor.projectId, anchor.sourceThreadId, anchor.sourceItemId])) : undefined;
  const id = anchor?.overviewDecisionId || sourceId || (explicitId
    ? explicitId
    : namespace === "overview_awaiting"
      ? legacyRawId
      : hashContent(JSON.stringify([namespace, normalizedKey])));
  return {
    id,
    legacyRawId,
    explicitId,
    normalizedKey,
  };
}

/**
 * Single source of truth for parsing `- 等他定：...` slots from active sections of `总览.md`.
 */
export function parseOverviewAwaitingSlots(overviewMarkdown: string): OverviewAwaitingSlot[] {
  const slots: OverviewAwaitingSlot[] = [];
  let active = false;
  let projectName = "";
  const lines = overviewMarkdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^#{1,2} /.test(line)) {
      active = OVERVIEW_ACTIVE_SECTION_RE.test(line);
      projectName = "";
      continue;
    }
    if (active && line.startsWith("### ")) {
      projectName = line.slice(4).replace(/\s*[（(]最近动静.*$/, "").trim();
      continue;
    }
    if (!active || !projectName) continue;
    const field = /^(\s*-\s*等他定[：:]\s*)(.*?)(\r?)$/.exec(line);
    if (!field) continue;
    const parts = splitAwaiting(field[2]!);
    for (let slot = 0; slot < parts.length; slot++) {
      const rawPart = parts[slot]!;
      const rawText = rawPart.trim();
      const { explicitId, strippedText } = extractExplicitDecisionTag(rawText);
      const cleanText = cleanDecisionClause(strippedText);
      if (!cleanText || OVERVIEW_AWAITING_PLACEHOLDER_RE.test(cleanText)) continue;
      const stable = computeStableLedgerId("overview_awaiting", projectName, rawText);
      slots.push({
        entry: {
          projectName,
          rawText,
          cleanText,
          explicitDecisionId: explicitId,
          decisionId: stable.id,
          normalizedMatchKey: stable.normalizedKey,
          lineIndex: index,
        },
        parts,
        slot,
        prefix: field[1]!,
        ending: field[3]!,
      });
    }
  }
  return slots;
}

/** Parse active `- 等他定：` entries from `总览.md`. */
export function parseOverviewAwaitingEntries(overviewMarkdown: string): OverviewAwaitingEntry[] {
  return parseOverviewAwaitingSlots(overviewMarkdown).map((s) => s.entry);
}

/** Return true when `id` matches the legacy content-hash format generated from `[projectName, cleanSourceText]`. */
export function isLegacyOverviewContentHashId(
  recordId: string | undefined,
  projectName: string | undefined,
  sourceText: string | undefined,
): boolean {
  const id = recordId?.trim();
  const proj = projectName?.trim();
  const src = sourceText?.trim();
  if (!id || !proj || !src) return false;
  return id === hashContent(JSON.stringify([proj, cleanDecisionClause(src)]));
}

/**
 * Conservative fallback matcher for receipts/deferred notes when exact `decisionId` lookup misses.
 * Strictly requires explicit `sourceText` on the stored record (NEVER falls back to `decisionText`),
 * isolates `authorize_once` / approval-bound cards, refuses to cross-match distinct explicit IDs
 * (e.g. sibling companion cards with identical titles), and refuses ambiguous matches (>= 2).
 */
export function findConservativeReceiptBySourceText<
  T extends {
    decisionId?: string;
    overviewDecisionId?: string;
    projectName?: string;
    sourceText?: string;
    status?: string;
    sourceApprovalId?: string;
  },
>(
  target: {
    decisionId?: string;
    overviewDecisionId?: string;
    projectName?: string;
    sourceText?: string;
    isCompanionCard?: boolean;
    isAuthorizeOnce?: boolean;
    approvalId?: string;
    siblingDecisionIds?: ReadonlySet<string>;
  },
  records: Iterable<T>,
  predicate?: (record: T) => boolean,
): T | undefined {
  if (target.isAuthorizeOnce || target.approvalId?.trim()) return undefined;
  const projectName = target.projectName?.trim();
  const sourceText = target.sourceText?.trim();
  if (!projectName || !sourceText) return undefined;
  const targetId = target.decisionId?.trim();
  const targetOverviewId = target.overviewDecisionId?.trim();
  const targetKey = normalizeConservativeDecisionKey(projectName, sourceText);
  const matches: T[] = [];
  for (const record of records) {
    if (record.status === "revoked") continue;
    if (record.projectName?.trim() !== projectName) continue;
    const recordSourceText = record.sourceText?.trim();
    if (!recordSourceText) continue;
    const recordId = record.decisionId?.trim();
    if (record.status === "authorized_once" || record.sourceApprovalId?.trim()) {
      if (!targetId || (recordId !== targetId && record.overviewDecisionId?.trim() !== targetId)) {
        continue;
      }
    }
    if (targetId && recordId && recordId !== targetId) {
      if (target.siblingDecisionIds?.has(recordId)) continue;
      const linkedByOverview =
        (Boolean(targetOverviewId) && recordId === targetOverviewId) ||
        record.overviewDecisionId?.trim() === targetId;
      // Untagged legacy overview rows derive their ID from the original punctuation.
      if (!linkedByOverview && (target.isCompanionCard ||
          !isLegacyOverviewContentHashId(targetId, projectName, sourceText) ||
          !isLegacyOverviewContentHashId(recordId, projectName, recordSourceText))) continue;
    }
    if (predicate && !predicate(record)) continue;
    if (normalizeConservativeDecisionKey(projectName, recordSourceText) === targetKey) {
      matches.push(record);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Return true when an overview/ledger item carries an explicit `decisionId` (not a legacy content hash)
 * and matches `receipt.decisionId` directly as the authoritative primary key.
 */
export function isExplicitPrimaryKeyReceiptMatch(
  itemId: string,
  projectName: string,
  itemText: string,
  receipt: Pick<P.MorningDecisionReceipt, "decisionId" | "overviewDecisionId" | "subQuestionClause"> | undefined,
): boolean {
  if (!receipt || receipt.decisionId !== itemId) return false;
  if (isLegacyOverviewContentHashId(itemId, projectName, itemText)) return false;
  if (
    receipt.overviewDecisionId === itemId &&
    receipt.subQuestionClause &&
    canonicalDecisionText(receipt.subQuestionClause) !== canonicalDecisionText(itemText) &&
    cleanDecisionClause(itemText).includes(cleanDecisionClause(receipt.subQuestionClause))
  ) {
    return false;
  }
  return true;
}

/** Match an overview/acceptance `LedgerItem` to an active receipt in `晨报/decisions.companion.json`. */
export function findReceiptForOverviewLedgerItem(
  ledgerItem: P.LedgerItem,
  receipts: Record<string, P.MorningDecisionReceipt>,
): P.MorningDecisionReceipt | undefined {
  const targetTitle = canonicalDecisionText(ledgerItem.title);
  const matchesSubQuestion = (receipt: P.MorningDecisionReceipt) =>
    !receipt.subQuestionClause || canonicalDecisionText(receipt.subQuestionClause) === targetTitle;
  const direct = receipts[ledgerItem.itemId];
  const directMatch =
    direct &&
    direct.status !== "revoked" &&
    (isExplicitPrimaryKeyReceiptMatch(ledgerItem.itemId, ledgerItem.projectName, ledgerItem.title, direct) ||
      matchesSubQuestion(direct))
      ? direct
      : undefined;
  const isAcceptance = isOverviewAcceptanceLedgerItem(ledgerItem);
  if (!isAcceptance && directMatch) return directMatch;
  const linked = Object.values(receipts).filter((receipt) => {
    if (receipt.status === "revoked") return false;
    if (receipt.sourceItemId === ledgerItem.itemId) return true;
    return receipt.overviewDecisionId === ledgerItem.itemId && matchesSubQuestion(receipt);
  });
  if (!isAcceptance && linked.length) return linked[0];
  if (isAcceptance) {
    // A newer delivery may keep the parent ID while receiving a new card ID.
    // Only explicit links, never version strings guessed from editorial copy.
    const paths = ledgerItem.deliveryEvidence.artifacts;
    const candidates = directMatch ? [directMatch, ...linked] : linked;
    const artifacts = candidates.filter((r) =>
      (r.status === "artifact_accepted" || r.status === "artifact_rejected") && r.artifactVersion &&
      (!r.projectName || r.projectName === ledgerItem.projectName) &&
      (!paths.length || !r.artifactRelPath || paths.includes(r.artifactRelPath)));
    if (artifacts.length) {
      const current = artifacts.filter(r => ledgerItem.sources.some(source => source.messageItemId === r.decisionId));
      return newestArtifactReceipt(current.length ? current : artifacts);
    }
    if (candidates.length) return candidates.find(r => !r.artifactVersion);
  }
  return findConservativeReceiptBySourceText(
    { decisionId: ledgerItem.itemId, projectName: ledgerItem.projectName, sourceText: ledgerItem.title },
    Object.values(receipts),
    matchesSubQuestion,
  );
}

function newestArtifactReceipt(receipts: P.MorningDecisionReceipt[]): P.MorningDecisionReceipt | undefined {
  return receipts.reduce<P.MorningDecisionReceipt | undefined>((newest, receipt) => {
    if (!newest) return receipt;
    const versionOrder = compareArtifactVersions(receipt.artifactVersion, newest.artifactVersion);
    if (versionOrder === 1) return receipt;
    if (versionOrder === -1) return newest;
    const receiptAt = Date.parse(receipt.amendedAt ?? receipt.decidedAt);
    const newestAt = Date.parse(newest.amendedAt ?? newest.decidedAt);
    return Number.isFinite(receiptAt) && (!Number.isFinite(newestAt) || receiptAt > newestAt) ? receipt : newest;
  }, undefined);
}

/** Match a morning overview decision item against active/deferred receipts using exact ID or conservative `sourceText`. */
export function findReceiptForOverviewItem(
  item: Pick<P.OverviewMorningDecisionItem, "decisionId" | "projectName" | "text">,
  receipts: Record<string, P.MorningDecisionReceipt>,
): P.MorningDecisionReceipt | undefined {
  const targetText = canonicalDecisionText(item.text);
  const direct = receipts[item.decisionId];
  if (
    direct &&
    (isExplicitPrimaryKeyReceiptMatch(item.decisionId, item.projectName, item.text, direct) ||
      !direct.subQuestionClause ||
      canonicalDecisionText(direct.subQuestionClause) === targetText)
  ) {
    return direct;
  }
  return findConservativeReceiptBySourceText(
    { decisionId: item.decisionId, projectName: item.projectName, sourceText: item.text },
    Object.values(receipts),
    (r) => !r.subQuestionClause || canonicalDecisionText(r.subQuestionClause) === targetText,
  );
}

/** Resolve whether a revoked receipt should re-attach an explicit `[decisionId:...]` tag in `总览.md`. */
export function resolveExplicitOverviewRestoreId(
  receipt: Pick<P.MorningDecisionReceipt, "decisionId" | "overviewDecisionId" | "subQuestionClause">,
  projectName: string,
  restoreClause: string,
  hasMatchedCompanion: boolean,
): string | undefined {
  const cleanRestore = cleanDecisionClause(extractExplicitDecisionTag(restoreClause).strippedText);
  if (
    receipt.overviewDecisionId &&
    !receipt.subQuestionClause &&
    !isLegacyOverviewContentHashId(receipt.overviewDecisionId, projectName, cleanRestore) &&
    !/^[0-9a-f]{64}$/i.test(receipt.overviewDecisionId)
  ) {
    return receipt.overviewDecisionId;
  }
  if (
    !hasMatchedCompanion &&
    !receipt.overviewDecisionId &&
    receipt.decisionId &&
    !isLegacyOverviewContentHashId(receipt.decisionId, projectName, cleanRestore)
  ) {
    return receipt.decisionId;
  }
  return undefined;
}

export function normalizeProjectAlias(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[《》<>「」\[\]【】()（）]/g, "")
    .replace(/[\s·・_-]+/g, "");
}

function stripParentheticalSuffix(raw: string): string {
  return raw.replace(/\s*[（(][^）)]*[）)]\s*/g, " ").replace(/\s+/g, " ").trim();
}

function extractExplicitVersionTag(raw: string): string | null {
  const core = stripParentheticalSuffix(raw).normalize("NFKC").trim().toLowerCase();
  const m = /(?:^|[\s_-])v(\d+(?:\.\d+)*)$/.exec(core);
  return m ? m[1]! : null;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function collectProjectAliasCandidates(
  projectName: string,
  projectCardPath?: string | null,
  projectCwd?: string | null,
  explicitAliases?: readonly string[],
): string[] {
  const out = new Set<string>();
  const addExact = (raw?: string | null) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const norm = normalizeProjectAlias(trimmed);
    if (norm.length >= 2) out.add(norm);
    const noParen = stripParentheticalSuffix(trimmed);
    if (noParen && noParen !== trimmed) {
      const noParenNorm = normalizeProjectAlias(noParen);
      if (noParenNorm.length >= 2) out.add(noParenNorm);
    }
  };
  addExact(projectName);
  if (projectCwd?.trim()) {
    const base = path.posix.basename(projectCwd.trim().replace(/\\/g, "/").replace(/\/+$/, ""));
    if (base) addExact(base);
  }
  if (projectCardPath?.trim()) {
    const base = projectCardPath.trim().replace(/\\/g, "/").split("/").at(-1) ?? "";
    const cardMatch = /^项目卡-(.+)\.md$/i.exec(base);
    if (cardMatch?.[1]) addExact(cardMatch[1].replace(/[（(](?:搁置|结束)[）)]$/, ""));
  }
  for (const alias of explicitAliases ?? []) {
    addExact(alias);
  }
  return Array.from(out);
}

/**
 * Inspect KB `项目卡-*.md` cards to find explicit directory/repo bindings for a project
 * (e.g. a card whose body explicitly references `<cwdBase>`), returning its exact card title aliases.
 */
export function resolveKbProjectCardAliases(
  kbStore: {
    listShelves?: (
      filter?: (relPath: string) => boolean,
      includeArchived?: boolean,
    ) => Array<{ docs: Array<{ relPath: string }> }>;
    readOptional?: (relPath: string) => string | null;
  } | null | undefined,
  projectName: string,
  projectCwd?: string | null,
): string[] {
  if (!kbStore?.listShelves || !kbStore?.readOptional) return [];
  const cwdBase = projectCwd?.trim()
    ? path.posix.basename(projectCwd.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
    : "";
  const exactTargets = new Set(collectProjectAliasCandidates(projectName, null, projectCwd));
  const cwdBoundaryRe =
    cwdBase.length >= 2
      ? new RegExp(`(?<![a-z0-9_-])${escapeRegExpLiteral(cwdBase)}(?![a-z0-9_-])`, "i")
      : null;

  const aliases = new Set<string>();
  const cardDocs = kbStore.listShelves((p) => /^项目卡-[^/]+\.md$/i.test(p), true).flatMap((s) => s.docs);
  for (const doc of cardDocs) {
    const base = path.posix.basename(doc.relPath);
    const cardMatch = /^项目卡-(.+)\.md$/i.exec(base);
    if (!cardMatch?.[1]) continue;
    const cardCore = cardMatch[1].replace(/[（(](?:搁置|结束)[）)]$/, "").trim();
    const cardNorm = normalizeProjectAlias(cardCore);
    const body = kbStore.readOptional(doc.relPath) ?? "";
    const h1 = /^#\s+(.+?)\s*$/m.exec(body)?.[1]?.trim() ?? "";
    const matchedByName = exactTargets.has(cardNorm) || (h1 ? exactTargets.has(normalizeProjectAlias(h1)) : false);
    const matchedByBodyDir = Boolean(cwdBoundaryRe && cwdBoundaryRe.test(body));
    if (!matchedByName && !matchedByBodyDir) continue;
    if (cardCore) aliases.add(cardCore);
    if (h1) aliases.add(h1);
  }
  return Array.from(aliases);
}

/**
 * Strict project alias matcher between Syn projects and `总览.md` project headings.
 * - NEVER performs arbitrary substring `.includes()` matching and NEVER strips `-v2`/`-v3` version numbers.
 * - Rejects mismatches whenever both sides carry explicit conflicting version suffixes (e.g. `syn-v2` vs `syn-v3`).
 * - Matches strictly on exact normalized names, exact `path.basename(projectCwd)`, or explicit KB `项目卡-*.md` bindings.
 */
export function matchesOverviewProjectAlias(
  target: {
    projectName: string;
    projectCwd?: string | null;
    projectCardPath?: string | null;
    explicitAliases?: readonly string[];
  },
  overviewProjectName: string,
): boolean {
  const trimmedCandidate = overviewProjectName.trim();
  if (!trimmedCandidate) return false;
  if (target.projectName.trim() === trimmedCandidate) return true;

  const targetVersions = new Set<string>();
  for (const raw of [target.projectName, target.projectCwd ? path.posix.basename(target.projectCwd.replace(/\\/g, "/")) : ""]) {
    const v = extractExplicitVersionTag(raw);
    if (v) targetVersions.add(v);
  }
  const candidateVersion = extractExplicitVersionTag(trimmedCandidate);
  if (candidateVersion && targetVersions.size > 0 && !targetVersions.has(candidateVersion)) {
    return false;
  }

  const targetExact = new Set(
    collectProjectAliasCandidates(
      target.projectName,
      target.projectCardPath,
      target.projectCwd,
      target.explicitAliases,
    ),
  );
  const candidateExact = new Set(collectProjectAliasCandidates(trimmedCandidate));
  for (const key of candidateExact) {
    if (targetExact.has(key)) return true;
  }

  // Allow explicit KB card alias to match the leading word-bounded segment of an overview heading (e.g. "Syn 个人工作台")
  if (target.explicitAliases && target.explicitAliases.length > 0) {
    const candidateLead = stripParentheticalSuffix(trimmedCandidate).split(/[\s·•—–-]+/)[0]?.trim() ?? "";
    const leadNorm = normalizeProjectAlias(candidateLead);
    if (leadNorm.length >= 2) {
      const explicitCardNorms = new Set(
        target.explicitAliases.flatMap((a) => collectProjectAliasCandidates(a)),
      );
      if (explicitCardNorms.has(leadNorm)) return true;
    }
  }
  return false;
}

export function isOverviewAcceptanceLedgerItem(item: P.LedgerItem): boolean {
  const status = String(item.overviewStatus);
  if (status === "closed" || status === "deferred" || item.deliveryStatus === "verified_done") return false;
  return (
    status === "awaiting_acceptance" ||
    status === "awaiting_verification" ||
    item.deliveryStatus === "ai_claimed_done" ||
    /待验收|awaiting[_ -]?verification/i.test([item.title, item.detail, item.suggestedAction ?? ""].join("\n"))
  );
}

export function isOverviewDecisionLedgerItem(item: P.LedgerItem): boolean {
  const status = String(item.overviewStatus);
  return (
    item.category === "awaiting_user" ||
    item.awaitingDecision === true ||
    status === "unhandled" ||
    status === "awaiting_user" ||
    /待拍板|等你定|待定|awaiting[_ -]?user/i.test([item.title, item.detail, item.suggestedAction ?? ""].join("\n"))
  );
}

export interface ResolveEffectiveOverviewTodosContext {
  overviewDecisions: readonly P.LedgerItem[];
  decisionReceipts: Record<string, P.MorningDecisionReceipt>;
  deferredNotes?: Record<string, P.MorningDeferredNote>;
  suppressedInboxIds?: ReadonlySet<string>;
  nowMs?: number;
  projectFilter?: {
    projectName: string;
    projectCwd?: string | null;
    projectCardPath?: string | null;
    explicitAliases?: readonly string[];
  };
  isReceiptActiveForTodo: (
    ledgerItem: P.LedgerItem,
    receipt: P.MorningDecisionReceipt | undefined,
    isAcceptance: boolean,
  ) => boolean;
  expandSubQuestions?: (ledgerItem: P.LedgerItem) => ReadonlyArray<{
    decisionId: string;
    title: string;
    summary?: string;
    subQuestionClause?: string;
  }>;
  hasSplitSubQuestions?: (ledgerItem: P.LedgerItem) => boolean;
}

export interface EffectiveOverviewTodoEntry {
  decisionId: string;
  inboxItemId: string;
  ledgerItem: P.LedgerItem;
  acceptance: boolean;
  title: string;
  waitingKind: "decision" | "verify";
  waitingLabel: string;
  subQuestionClause?: string;
  morningAcceptance?: P.MorningAcceptanceBinding;
}

export interface ResolvedEffectiveOverviewTodos {
  entries: EffectiveOverviewTodoEntry[];
  resolvedDecisionIds: Set<string>;
}

export interface ResolveProjectOverviewAwaitingParams {
  projectName: string;
  projectCwd?: string | null;
  projectCardPath?: string | null;
  explicitAliases?: readonly string[];
  overviewDecisions: readonly P.LedgerItem[];
  decisionReceipts: Record<string, P.MorningDecisionReceipt>;
  deferredNotes?: Record<string, P.MorningDeferredNote>;
  suppressedInboxIds?: ReadonlySet<string>;
  nowMs?: number;
  isReceiptActiveForTodo: (
    ledgerItem: P.LedgerItem,
    receipt: P.MorningDecisionReceipt | undefined,
    isAcceptance: boolean,
  ) => boolean;
  expandSubQuestions?: (ledgerItem: P.LedgerItem) => ReadonlyArray<{
    decisionId: string;
    title: string;
    subQuestionClause?: string;
  }>;
  hasSplitSubQuestions?: (ledgerItem: P.LedgerItem) => boolean;
}

export interface ResolvedProjectOverviewAwaiting {
  items: ProjectAwaitingDecisionItem[];
  resolvedDecisionIds: Set<string>;
}

function isDeferredActive(snoozeUntil: string | null | undefined, nowMs: number): boolean {
  if (!snoozeUntil) return true;
  const parsed = Date.parse(snoozeUntil);
  return !Number.isFinite(parsed) || parsed > nowMs;
}

/**
 * Single source of truth for arbitrating effective overview awaiting items across
 * Morning Report, Unified Inbox, Overview Ledger, and Project Harness Plan.
 * Consumes receipts + deferredNotes + hasSplitSubQuestions + acceptance state together
 * so answered/snoozed items and fully-answered compound parents can never resurrect.
 */
export function resolveEffectiveOverviewTodos(
  ctx: ResolveEffectiveOverviewTodosContext,
): ResolvedEffectiveOverviewTodos {
  const nowMs = ctx.nowMs ?? Date.now();
  const suppressedInboxIds = ctx.suppressedInboxIds;
  const resolvedDecisionIds = new Set<string>();

  const recordResolved = (...ids: Array<string | null | undefined>) => {
    for (const raw of ids) {
      const trimmed = raw?.trim();
      if (trimmed) resolvedDecisionIds.add(trimmed);
    }
  };

  // 1. Collect decisionIds from active receipts (decided / authorized_once / artifact_accepted / active deferred)
  for (const receipt of Object.values(ctx.decisionReceipts)) {
    if (!receipt || receipt.status === "revoked") continue;
    const activeDecided =
      receipt.status === "decided" ||
      receipt.status === "authorized_once" ||
      receipt.status === "artifact_accepted";
    const activeDeferred = receipt.status === "deferred" && isDeferredActive(receipt.snoozeUntil, nowMs);
    if (!activeDecided && !activeDeferred) continue;
    if (receipt.status === "artifact_accepted" && ctx.overviewDecisions.some((item) =>
      isOverviewAcceptanceLedgerItem(item) &&
      [receipt.decisionId, receipt.overviewDecisionId, receipt.sourceItemId].includes(item.itemId) &&
      !ctx.isReceiptActiveForTodo(item, receipt, true),
    )) continue;
    // Only suppress the parent overviewDecisionId if this receipt answers the whole item (not a single sub-clause)
    recordResolved(
      receipt.decisionId,
      receipt.sourceItemId,
      ...(receipt.subQuestionClause ? [] : [receipt.overviewDecisionId]),
      ...(receipt.coveredSubQuestionIds ?? []),
    );
  }

  // 2. Collect decisionIds from active standalone deferred notes (`decisions.deferred.json`)
  for (const note of Object.values(ctx.deferredNotes ?? {})) {
    if (!note || !isDeferredActive(note.snoozeUntil, nowMs)) continue;
    recordResolved(
      note.decisionId,
      note.sourceItemId,
      ...(note.subQuestionClause ? [] : [note.overviewDecisionId, note.sourceOverviewHash]),
    );
  }

  // 3. Collect decisionIds hidden/suppressed in unified inbox (`AlertStateStore`)
  if (suppressedInboxIds) {
    for (const key of suppressedInboxIds) {
      const m = /^(?:overview-decision|overview-acceptance|morning-decision):(.+)$/.exec(key);
      if (m?.[1]) recordResolved(m[1]);
    }
  }

  const entries: EffectiveOverviewTodoEntry[] = [];
  const seen = new Set<string>();

  for (const ledgerItem of ctx.overviewDecisions) {
    if (
      ctx.projectFilter &&
      !matchesOverviewProjectAlias(ctx.projectFilter, ledgerItem.projectName)
    ) {
      continue;
    }
    const acceptance = isOverviewAcceptanceLedgerItem(ledgerItem);
    const status = String(ledgerItem.overviewStatus ?? "unhandled");
    if (!acceptance && status !== "unhandled" && status !== "awaiting_user") continue;
    if (!acceptance && !isOverviewDecisionLedgerItem(ledgerItem)) continue;

    const matchedReceipt = findReceiptForOverviewLedgerItem(ledgerItem, ctx.decisionReceipts);
    if (ctx.isReceiptActiveForTodo(ledgerItem, matchedReceipt, acceptance)) {
      recordResolved(ledgerItem.itemId, matchedReceipt?.decisionId, matchedReceipt?.overviewDecisionId);
      continue;
    }
    if (matchedReceipt?.status === "deferred" && isDeferredActive(matchedReceipt.snoozeUntil, nowMs)) {
      recordResolved(ledgerItem.itemId, matchedReceipt.decisionId, matchedReceipt.overviewDecisionId);
      continue;
    }
    const directDeferred = ctx.deferredNotes?.[ledgerItem.itemId];
    if (directDeferred && !directDeferred.subQuestionClause && isDeferredActive(directDeferred.snoozeUntil, nowMs)) {
      recordResolved(ledgerItem.itemId, directDeferred.decisionId);
      continue;
    }

    const wasSplitIntoSubs = Boolean(!acceptance && ctx.hasSplitSubQuestions?.(ledgerItem));
    const expandedSubs = !acceptance && ctx.expandSubQuestions ? ctx.expandSubQuestions(ledgerItem) : [];
    if (wasSplitIntoSubs || expandedSubs.length > 0) {
      let emittedSubs = 0;
      for (const sub of expandedSubs) {
        if (!sub.decisionId || seen.has(sub.decisionId)) continue;
        const subInboxId = `overview-decision:${sub.decisionId}`;
        if (suppressedInboxIds?.has(subInboxId) || resolvedDecisionIds.has(sub.decisionId)) {
          recordResolved(sub.decisionId);
          continue;
        }
        seen.add(sub.decisionId);
        emittedSubs++;
        const subClause = cleanDecisionClause(sub.subQuestionClause ?? sub.title) || sub.title;
        entries.push({
          decisionId: sub.decisionId,
          inboxItemId: subInboxId,
          ledgerItem: {
            ...ledgerItem,
            itemId: sub.decisionId,
            title: subClause,
            detail: sub.summary || subClause,
          },
          acceptance: false,
          title: subClause,
          waitingKind: "decision",
          waitingLabel: "等你定",
          subQuestionClause: subClause,
        });
      }
      // If all sub-questions of a compound overview decision are answered/suppressed, mark parent resolved too.
      if (wasSplitIntoSubs && emittedSubs === 0) {
        recordResolved(ledgerItem.itemId);
      }
      continue;
    }

    const inboxItemId = `${acceptance ? "overview-acceptance" : "overview-decision"}:${ledgerItem.itemId}`;
    if (suppressedInboxIds?.has(inboxItemId) || resolvedDecisionIds.has(ledgerItem.itemId)) {
      recordResolved(ledgerItem.itemId);
      continue;
    }
    if (seen.has(ledgerItem.itemId)) continue;
    seen.add(ledgerItem.itemId);
    const morningAcceptance = (ledgerItem as { morningAcceptance?: P.MorningAcceptanceBinding }).morningAcceptance;
    entries.push({
      decisionId: ledgerItem.itemId,
      inboxItemId,
      ledgerItem,
      acceptance,
      title: ledgerItem.title,
      waitingKind: acceptance ? "verify" : "decision",
      waitingLabel: acceptance ? "等你验" : "等你定",
      ...(acceptance && morningAcceptance ? { morningAcceptance } : {}),
    });
  }
  return { entries, resolvedDecisionIds };
}

/** Project a single pre-arbitrated overview decision result onto one project without re-arbitrating. */
export function projectOverviewAwaitingFromResolved(
  resolved: ResolvedEffectiveOverviewTodos,
  projectFilter: NonNullable<ResolveEffectiveOverviewTodosContext["projectFilter"]>,
): ResolvedProjectOverviewAwaiting {
  return {
    items: resolved.entries
      .filter((e) => matchesOverviewProjectAlias(projectFilter, e.ledgerItem.projectName))
      .map((e) => ({
        decisionId: e.decisionId,
        inboxItemId: e.inboxItemId,
        title: e.title,
        waitingKind: e.waitingKind,
        waitingLabel: e.waitingLabel,
        origin: "overview_md",
        source: null,
      })),
    resolvedDecisionIds: resolved.resolvedDecisionIds,
  };
}

/**
 * Resolve active `总览.md` awaiting decisions AND the full set of resolved/deferred/suppressed
 * `decisionId`s so `plan.md` can never resurrect an already-answered or snoozed decision.
 */
export function resolveProjectOverviewAwaitingState(
  params: ResolveProjectOverviewAwaitingParams,
): ResolvedProjectOverviewAwaiting {
  const { entries, resolvedDecisionIds } = resolveEffectiveOverviewTodos({
    overviewDecisions: params.overviewDecisions,
    decisionReceipts: params.decisionReceipts,
    deferredNotes: params.deferredNotes,
    suppressedInboxIds: params.suppressedInboxIds,
    nowMs: params.nowMs,
    projectFilter: {
      projectName: params.projectName,
      projectCwd: params.projectCwd,
      projectCardPath: params.projectCardPath,
      explicitAliases: params.explicitAliases,
    },
    isReceiptActiveForTodo: params.isReceiptActiveForTodo,
    expandSubQuestions: params.expandSubQuestions,
    hasSplitSubQuestions: params.hasSplitSubQuestions,
  });
  return {
    items: entries.map((e) => ({
      decisionId: e.decisionId,
      inboxItemId: e.inboxItemId,
      title: e.title,
      waitingKind: e.waitingKind,
      waitingLabel: e.waitingLabel,
      origin: "overview_md",
      source: null,
    })),
    resolvedDecisionIds,
  };
}

/** Convenience wrapper returning only the active overview awaiting items. */
export function resolveProjectOverviewAwaitingDecisions(
  params: ResolveProjectOverviewAwaitingParams,
): ProjectAwaitingDecisionItem[] {
  return resolveProjectOverviewAwaitingState(params).items;
}

/**
 * Merge active `总览.md` awaiting decisions with incomplete `plan.md` `[等你定]/[等你验]` todos,
 * deduplicating by `decisionId` and filtering out any `decisionId` already resolved/deferred/hidden.
 */
export function mergeProjectAwaitingDecisions(
  overviewItems: readonly ProjectAwaitingDecisionItem[],
  planTodos: readonly ProjectTodoItem[],
  resolvedDecisionIds?: ReadonlySet<string>,
): ProjectAwaitingDecisionItem[] {
  const byId = new Map<string, ProjectAwaitingDecisionItem>();
  for (const item of overviewItems) {
    if (!item.decisionId || byId.has(item.decisionId)) continue;
    byId.set(item.decisionId, { ...item });
  }
  for (const todo of planTodos) {
    if (todo.status === "done" || !todo.waitingKind) continue;
    const explicitId = todo.decisionId?.trim() || null;
    const decisionId = explicitId || todo.itemId;
    if (resolvedDecisionIds && ((explicitId && resolvedDecisionIds.has(explicitId)) || resolvedDecisionIds.has(decisionId))) {
      continue;
    }
    const existing = byId.get(decisionId);
    if (existing) {
      byId.set(decisionId, {
        ...existing,
        origin: "both",
        source: existing.source ?? todo.source ?? null,
      });
    } else {
      byId.set(decisionId, {
        decisionId,
        inboxItemId: null,
        title: todo.title,
        waitingKind: todo.waitingKind,
        waitingLabel: todo.waitingLabel ?? (todo.waitingKind === "verify" ? "等你验" : "等你定"),
        origin: "plan_md",
        source: todo.source ?? null,
      });
    }
  }
  return Array.from(byId.values());
}

/** Look up the original removed `总览.md` awaiting entry from KB history for lossless revoke restoration. */
export function findPriorOverviewEntryFromHistory(
  store: {
    listHistory?: () => P.MemoryChange[];
    getHistoryDetail?: (changeId: string) => P.MemoryChangeDetail;
  },
  decisionId: string,
  preferredChangeId?: string,
): OverviewAwaitingEntry | undefined {
  if (!store.getHistoryDetail) return undefined;
  const candidateIds: string[] = [];
  if (preferredChangeId) candidateIds.push(preferredChangeId);
  for (const h of store.listHistory?.() ?? []) {
    if (h.paths.includes("总览.md") && !candidateIds.includes(h.changeId)) {
      candidateIds.push(h.changeId);
      if (candidateIds.length >= 25) break;
    }
  }
  for (const changeId of candidateIds) {
    try {
      const detail = store.getHistoryDetail(changeId);
      const ovFile = detail.files.find((f) => f.relPath === "总览.md");
      if (!ovFile?.beforeContent) continue;
      const beforeMatch = parseOverviewAwaitingEntries(ovFile.beforeContent).find((e) => e.decisionId === decisionId);
      if (!beforeMatch) continue;
      const stillPresent = parseOverviewAwaitingEntries(ovFile.afterContent).some((e) => e.decisionId === decisionId);
      if (!stillPresent) return beforeMatch;
    } catch (err) {
      console.warn("[overviewDecisions] 读取历史总览快照失败:", changeId, err);
    }
  }
  return undefined;
}

/** Restore a revoked/unanswered awaiting clause back into a project's `- 等他定：` line in `总览.md`. */
export function restoreOverviewAwaitingClause(
  overviewText: string,
  projectName: string,
  clause: string,
  day: string,
  explicitDecisionId?: string | null,
  opts?: { projectCardPath?: string | null },
): string | null {
  const parsedClause = extractExplicitDecisionTag(clause);
  const cleanClause = cleanDecisionClause(parsedClause.strippedText);
  if (!cleanClause) return null;
  const tagId = (explicitDecisionId?.trim() || parsedClause.explicitId?.trim() || "") || null;
  const formattedClause = tagId ? `${cleanClause} [decisionId:${tagId}]` : cleanClause;
  const newline = overviewText.includes("\r\n") ? "\r\n" : "\n";
  const lines = overviewText.split(/\r?\n/);
  let active = false;
  let currentProject = "";
  const activeProjectRows: Array<{ projectName: string; awaitingIdx: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^#{1,2} /.test(line)) {
      active = OVERVIEW_ACTIVE_SECTION_RE.test(line);
      currentProject = "";
    } else if (active && line.startsWith("### ")) {
      currentProject = line.slice(4).replace(/\s*[（(]最近动静.*$/, "").trim();
    } else if (active && currentProject && /^\s*-\s*等他定[：:]/.test(line)) {
      activeProjectRows.push({ projectName: currentProject, awaitingIdx: i });
      currentProject = "";
    }
  }
  let awaitingIdx = activeProjectRows.find((r) => r.projectName === projectName)?.awaitingIdx ?? -1;
  if (awaitingIdx < 0) {
    const aliasMatches = activeProjectRows.filter((r) =>
      matchesOverviewProjectAlias({ projectName, projectCardPath: opts?.projectCardPath }, r.projectName),
    );
    if (aliasMatches.length === 1) awaitingIdx = aliasMatches[0]!.awaitingIdx;
  }
  if (awaitingIdx < 0) return null;
  const field = /^(\s*-\s*等他定[：:]\s*)(.*?)(\r?)$/.exec(lines[awaitingIdx]!)!;
  const existingEntries = splitAwaiting(field[2]!)
    .map((rawPart) => {
      const trimmed = rawPart.trim();
      const { explicitId, strippedText } = extractExplicitDecisionTag(trimmed);
      const clean = cleanDecisionClause(strippedText);
      const preserved = trimmed.replace(/[。.]+$/, "").trim();
      return { explicitId, clean, preserved };
    })
    .filter((e) => e.clean && !/^(?:无|现在没有|没有)$/.test(e.clean));
  if (
    existingEntries.some((e) => {
      if (tagId && e.explicitId) return e.explicitId === tagId;
      if (tagId && e.explicitId === null) return false;
      return canonicalDecisionText(e.clean) === canonicalDecisionText(cleanClause) || e.clean.includes(cleanClause);
    })
  ) {
    return null;
  }
  lines[awaitingIdx] = `${field[1]}${[formattedClause, ...existingEntries.map((e) => e.preserved)].join("；")}。${field[3]}`;
  const updateIdx = lines.findIndex((line) => /^>\s*更新[：:]/.test(line));
  if (updateIdx >= 0) lines[updateIdx] = lines[updateIdx]!.replace(/^(\s*>\s*更新[：:]\s*).*$/, `$1${day}`);
  return lines.join(newline);
}

/** Locate matching `总览.md` awaiting row(s) by exact ID, clause, title, or conservative key. */
export function locateOverviewMatch<T extends OverviewRowLike>(
  rows: T[],
  params: {
    decisionId: string;
    overviewDecisionId?: string;
    projectName?: string;
    subQuestionClause?: string;
    companionTitle?: string;
    sourceText?: string;
  },
): T[] {
  const byPrimary = rows.filter((r) => r.item.decisionId === (params.overviewDecisionId ?? params.decisionId));
  if (byPrimary.length > 0) return byPrimary;
  if (params.overviewDecisionId && params.overviewDecisionId !== params.decisionId) {
    const byId = rows.filter((r) => r.item.decisionId === params.decisionId);
    if (byId.length > 0) return byId;
  }
  if (!params.projectName) return [];
  const legacyRows = rows.filter(r => r.item.projectName === params.projectName &&
    isLegacyOverviewContentHashId(r.item.decisionId, r.item.projectName, r.item.text));
  if (params.subQuestionClause) {
    const wanted = canonicalDecisionText(params.subQuestionClause);
    const exact = legacyRows.filter(
      (r) => canonicalDecisionText(r.item.text) === wanted,
    );
    if (exact.length > 0) return exact;
    const cleanClause = cleanDecisionClause(params.subQuestionClause);
    const partial = legacyRows.filter(
      (r) => r.item.text.includes(cleanClause),
    );
    if (partial.length > 0) return partial;
  }
  if (params.companionTitle) {
    const wantedTitle = canonicalDecisionText(params.companionTitle);
    const byTitle = legacyRows.filter(
      (r) => canonicalDecisionText(r.item.text) === wantedTitle,
    );
    if (byTitle.length > 0) return byTitle;
  }
  if (params.sourceText) {
    const wantedKey = normalizeConservativeDecisionKey(params.projectName, params.sourceText);
    const byConservative = legacyRows.filter(
      (r) =>
        normalizeConservativeDecisionKey(r.item.projectName, r.item.text) === wantedKey,
    );
    if (byConservative.length === 1) return byConservative;
  }
  return [];
}
