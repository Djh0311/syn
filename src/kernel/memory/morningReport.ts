import { applyProjectFacts, clearedByFact, listProjectFacts } from "./projectFactStore";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { defaultDataDir } from "../config";
import { httpError } from "../db";
import { resolveUserEnvConfig } from "../userEnvConfig";
import {
  DEFAULT_DEFER_SNOOZE_MS, MORNING_DECISIONS_DEFERRED_REL, MORNING_DECISIONS_LEDGER_REL, type ProjectWorkspaceResolver,
  buildDeferredLedgerEdit, buildDeferredLedgerRemovalEdit, buildLedgerEdit, buildOverviewClauseEdit,
  canonicalDecisionText, cleanDecisionClause, deferredNoteToRuntimeReceipt, detectArtifactMutation,
  executeRevokeDecision, extractAuthenticReworkNote, findCompanionDecisionContext, findDecisionBulletIndex, guardDecisionFiles,
  localDay, locateOverviewMatch, oneLineDecisionText, readMorningDecisionsLedgerDoc,
  removeBulletFromLines, resolveDecisionMeta, resolveReportDecisionReceipts, splitAwaiting,
} from "./decisionCoordinator";
import { applyMorningDecisionToEvolution, isEvoDecisionStateOverride, revertMorningDecisionOnEvolution } from "../evolution/reworkEvolution";
import { materialReceipt } from "./distillReceiptParser";
import { LedgerStore } from "./ledger";
import { DEPRECATED_LEDGER_MESSAGE, MarkdownStore, diff, hashContent } from "./markdownStore";
import { isProtectedRuleDocPath } from "./markdownStorePaths";
import { enrichDeferredInstructionReceipts } from "./morningInstructionRouter";
import { matchProjectCardPath } from "./morningWindowHelpers";
import { PROJECT_CARD_DECISIONS_HEADING_RE, findReceiptForOverviewItem, parseOverviewAwaitingSlots } from "./overviewDecisions";

/** Soft length target for five-section project cards (advisory only; never blocks or falls back writes). */
export const PROJECT_CARD_SOFT_TARGET_CHARS = 1500;
/** @deprecated Soft target alias retained for legacy callers; no longer enforced as a hard write cap. */
export const PROJECT_CARD_MAX_CHARS = PROJECT_CARD_SOFT_TARGET_CHARS;

export function countMarkdownChars(text: string): number {
  return Array.from(text.replace(/\r\n/g, "\n")).length;
}

const reportPath = /^晨报\/(\d{4}-\d{2}-\d{2})\.md$/;
const DEFAULT_MORNING_STALE_DAYS = 3;

export interface SecondBrainDailyReceipt {
  date: string;
  relPath: string;
  exists: boolean;
  updatedAt: string | null;
  summaryLine: string | null;
}

export function resolveMorningStaleThresholdDays(explicit?: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) return explicit;
  const raw = process.env.SYN_MORNING_STALE_DAYS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed >= 1) return parsed;
  }
  return DEFAULT_MORNING_STALE_DAYS;
}

/** Extract a short background receipt from `工具/每日任务记录/YYYYMMDD.md` without surfacing its long text in the foreground morning briefing. */
export function readSecondBrainDailyReceipt(
  store: Pick<MarkdownStore, "readOptional"> & Partial<Pick<MarkdownStore, "listShelves">>,
  day?: string,
): SecondBrainDailyReceipt {
  const date = day ?? localDay(new Date());
  const relPath = `工具/每日任务记录/${date.replaceAll("-", "")}.md`;
  const content = store.readOptional(relPath);
  if (content === null) return { date, relPath, exists: false, updatedAt: null, summaryLine: null };
  const meta = store.listShelves?.((p) => p === relPath, true).flatMap((s) => s.docs).find((d) => d.relPath === relPath);
  const firstLine = extractMorningSummaryLines(content)[0] ?? null;
  return { date, relPath, exists: true, updatedAt: meta?.updatedAt ?? null, summaryLine: firstLine ? firstLine.slice(0, 160) : null };
}
const materialPath = /^(?:本机沉淀(?:-本机)?|沉淀)\/(\d{4}-\d{2}-\d{2})-[^/]+\.md$/;
const LEGACY_RECEIPT_RE = /长期记忆|(?:读|采集).*会话|设备与执行|失败|UNKNOWN|提醒/;
const SUMMARY_SECTION_HEADING_RE = /^(?:#{2,6}\s+\S|【[^】]{1,48}】\s*$|\*\*[^*]{1,48}\*\*[:：]?\s*$)/;
const MORNING_SUMMARY_MAX_LINES = 80;

/**
 * Extract structured summary lines from a morning report Markdown file while
 * skipping YAML frontmatter, fenced code blocks, and top-level `# ` titles.
 */
export function extractMorningSummaryLines(markdownContent: string): string[] {
  const rawLines = markdownContent.split(/\r?\n/);
  const bodyLines: string[] = [];
  let inFrontmatter = rawLines[0]?.trim() === "---";
  let fence = "";

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (inFrontmatter) {
      if (i > 0 && trimmed === "---") inFrontmatter = false;
      continue;
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (fenceMatch && fenceMatch[1].startsWith(fence) && !fenceMatch[2].trim()) fence = "";
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    if (!trimmed) continue;
    if (/^#\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
    bodyLines.push(trimmed);
  }

  if (bodyLines.length === 0) return [];

  const hasSectionHeadings = bodyLines.some((line) => SUMMARY_SECTION_HEADING_RE.test(line));
  if (!hasSectionHeadings && bodyLines.length <= 3) {
    const legacyReceiptLines = bodyLines.filter((line) => LEGACY_RECEIPT_RE.test(line));
    if (legacyReceiptLines.length > 0) {
      return legacyReceiptLines.slice(0, MORNING_SUMMARY_MAX_LINES);
    }
  }

  return bodyLines.slice(0, MORNING_SUMMARY_MAX_LINES);
}
function docs(store: MarkdownStore, accept: (p: string) => boolean) {
  return store.listShelves(accept).flatMap((s) => s.docs);
}
export function listDistillMaterials(store: MarkdownStore, query: z.infer<typeof P.MaterialQuery>) {
  const include = (p: string) => {
    const day = materialPath.exec(p)?.[1];
    return !!day && z.iso.date().safeParse(day).success && (!query.day || day === query.day) && (!query.since || day >= query.since);
  };
  return store
    .listShelves(include, true)
    .flatMap((s) => s.docs)
    .flatMap((doc) => {
      try {
        const day = materialPath.exec(doc.relPath)![1];
        const content = store.readDoc(doc.relPath).content,
          receipt = materialReceipt(content);
        const body = content.split("覆盖清单与程序事实")[0];
        const summary = (body.split("## 摘要")[1] ?? body.replace(/^#.*$/m, "")).trim().split(/\n/)[0];
        return [
          {
            day,
            relPath: doc.relPath,
            title: doc.title,
            updatedAt: doc.updatedAt,
            threadId: receipt?.threadId,
            projectName: receipt?.facts.projectName,
            coverageStatus: receipt?.coverageStatus,
            summary,
          },
        ];
      } catch (error) {
        console.warn("晨报读取沉淀素材摘要失败:", doc.relPath, error);
        return [];
      }
    })
    .sort((a, b) => b.day.localeCompare(a.day) || b.relPath.localeCompare(a.relPath))
    .slice(0, query.limit);
}
const categoryLabels = {
  whoami: "个人画像",
  lesson: "教训",
  workflow: "工作流",
  idea: "我的想法",
  key_decision: "关键决定",
};
function category(relPath: string): P.MorningMemoryChange["category"] | undefined {
  switch (relPath) {
    case "我是谁.md":
      return "whoami";
    case "教训.md":
      return "lesson";
    case "工作流.md":
      return "workflow";
    case "我的想法.md":
      return "idea";
    default:
      if (/^工作流\/.+\.md$/i.test(relPath)) return "workflow";
      if (/^项目卡-[^/]+\.md$/.test(relPath)) return "key_decision";
  }
}
function markdownStructure(lines: string[], allowTopLevelHeading = false) {
  let frontmatter = lines[0]?.trim() === "---",
    fence = "",
    started = false;
  return lines.map((line, index) => {
    if (frontmatter) {
      if (index && line.trim() === "---") frontmatter = false;
      return { skip: true };
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = "";
      return { skip: true };
    }
    if (delimiter) {
      fence = delimiter[1];
      return { skip: true };
    }
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match?.[1] === "##" || (allowTopLevelHeading && match?.[1] === "#")) started = true;
    if (!started) return { skip: true };
    return { skip: false, heading: match ? { level: match[1].length, title: match[2] } : undefined };
  });
}
function blocks(lines: string[], cat: keyof typeof categoryLabels) {
  const result: { key: string; start: number; lines: string[]; section: string }[] = [];
  const headings: string[] = [];
  let ordinal = 0,
    current: (typeof result)[number] | undefined;
  const structure = markdownStructure(lines, cat === "workflow");
  for (const [index, line] of lines.entries()) {
    const { skip, heading } = structure[index];
    if (skip) {
      current = undefined;
      continue;
    }
    if (heading) {
      const level = heading.level;
      headings.length = level;
      headings[level - 1] =
        cat === "workflow" ? heading.title.replace(/<!--\s*syn-wf:[\w-]+\s*-->/g, "").trim() : heading.title;
      if (level === 2 || (cat === "workflow" && level === 1)) ordinal++;
      current = undefined;
      if (cat === "workflow" && level === 1) {
        result.push({ start: index, section: "标题", lines: [line], key: "" });
      }
      continue;
    }
    if (!ordinal) continue;
    if (!line.trim()) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (current && /^\s+(?:[-*+]|\d+[.)])\s/.test(lines[next] ?? "")) current.lines.push(line);
      else current = undefined;
      continue;
    }
    const section =
      cat === "key_decision"
        ? headings.slice(1, 3).find((h) => h !== undefined && PROJECT_CARD_DECISIONS_HEADING_RE.test(h))
        : cat === "lesson" && headings.some((h) => h?.includes("已经否决、不要再提的"))
          ? "已经否决、不要再提的"
          : cat === "workflow"
            ? (headings[1] ?? headings[0] ?? "")
            : (headings[1] ?? "");
    if (
      (cat === "key_decision" && !section) ||
      (cat === "idea" && (!ordinal || ordinal > 3 || headings.some((h) => /AI\s*提过|待印证/i.test(h))))
    )
      continue;
    if (!current || /^(?:[-*+]|\d+[.)])\s/.test(line)) {
      current = { start: index, section: section ?? "", lines: [], key: "" };
      result.push(current);
    }
    current.lines.push(line);
  }
  for (const b of result) b.key = JSON.stringify([b.section, b.lines]);
  return result;
}
const split = (text: string) => text.split("\n");
function anchorContext(lines: string[], boundary: number, direction: 1 | -1) {
  const context: string[] = [];
  let nonempty = 0;
  for (let i = direction === 1 ? boundary : boundary - 1; i >= 0 && i < lines.length && nonempty < 2; i += direction) {
    context.push(lines[i]);
    if (lines[i].trim()) nonempty++;
  }
  return direction === 1 ? context : context.reverse();
}
function locate(entry: P.MorningMemoryChange, content: string, strictContext = false) {
  const lines = split(content),
    { afterLines } = entry;
  const contextBefore = entry.contextBefore.filter((l) => l.trim()),
    contextAfter = entry.contextAfter.filter((l) => l.trim());
  const eligible = blocks(lines, entry.category);
  if (afterLines.length) {
    const matches = eligible.filter(
      (b) => b.section === entry.section && JSON.stringify(b.lines) === JSON.stringify(afterLines),
    );
    if (matches.length === 1 && !strictContext) {
      const start = matches[0].start;
      if (
        (!contextBefore.length && !contextAfter.length) ||
        (contextBefore.length && neighbors(start, -1)[0] === contextBefore.at(-1)) ||
        (contextAfter.length && neighbors(start + afterLines.length - 1, 1)[0] === contextAfter[0])
      )
        return start;
      return -1;
    }
    if (!matches.length) return -1;
    return anchored(matches.map((b) => b.start));
  }
  if (!contextBefore.length && !contextAfter.length) return -1;
  const index = anchored(lines.map((_, i) => i).concat(lines.length));
  if (index < 0) return -1;
  const restored = [...lines.slice(0, index), ...entry.beforeLines, ...lines.slice(index)];
  return blocks(restored, entry.category).some(
    (b) => b.start === index && b.section === entry.section && b.lines.length === entry.beforeLines.length,
  )
    ? index
    : -1;
  function neighbors(start: number, direction: number) {
    const found: string[] = [];
    for (let i = start + direction; i >= 0 && i < lines.length && found.length < 2; i += direction)
      if (lines[i].trim()) found.push(lines[i]);
    return found;
  }
  function anchored(indices: number[]) {
    const matches = indices.filter((i) => {
      const before = neighbors(i, -1),
        after = neighbors(i + afterLines.length - 1, 1);
      return (
        contextBefore.every((s, j) => before[contextBefore.length - 1 - j] === s) &&
        contextAfter.every((s, j) => after[j] === s)
      );
    });
    if (matches.length === 1) return matches[0];
    if (afterLines.length || !matches.length || lines.slice(matches[0], matches.at(-1)).some((l) => l.trim()))
      return -1;
    const exact = matches.filter(
      (i) =>
        entry.contextBefore.every((s, j) => lines[i - entry.contextBefore.length + j] === s) &&
        entry.contextAfter.every((s, j) => lines[i + j] === s),
    );
    return exact.length === 1 ? exact[0] : -1;
  }
}
type FileDetail = P.MemoryChangeDetail["files"][number];
function atomic(file: FileDetail, record: P.MemoryChange, current: string | null): P.MorningMemoryChange[] {
  const cat = category(file.relPath)!;
  const old = blocks(split(file.beforeContent ?? ""), cat),
    lines = split(file.afterContent),
    fresh = blocks(lines, cat);
  const delta = diff(old.map((b) => b.key).join("\n"), fresh.map((b) => b.key).join("\n"));
  const result: P.MorningMemoryChange[] = [];
  const positions: number[] = [];
  let afterLine = 0;
  for (const line of file.diffLines) {
    if (line.type !== "add") positions.push(afterLine);
    if (line.type !== "del") afterLine++;
  }
  let left = 0,
    right = 0;
  for (let i = 0; i < delta.length; ) {
    if (delta[i].type === "ctx") {
      left++;
      right++;
      i++;
      continue;
    }
    const deleted: typeof old = [],
      added: typeof fresh = [];
    while (i < delta.length && delta[i].type !== "ctx") {
      if (delta[i].type === "del") deleted.push(old[left++]);
      else added.push(fresh[right++]);
      i++;
    }
    function emit(b: (typeof old)[number] | undefined, a: (typeof old)[number] | undefined) {
      const section = (a ?? b)!.section,
        beforeLines = b?.lines ?? [],
        afterLines = a?.lines ?? [];
      const start = (a ?? b)!.start;
      const anchor = a ? start : (positions[start] ?? lines.length);
      const entry: P.MorningMemoryChange = {
        entryId: hashContent(JSON.stringify([record.changeId, file.relPath, start, section, beforeLines, afterLines])),
        relPath: file.relPath,
        section,
        category: cat,
        categoryLabel: categoryLabels[cat],
        kind: a ? (b ? "modified" : "added") : "removed",
        summary: (a ?? b)!.lines.join(" ").replace(/^\s*[-*+]\s+/, "").slice(0, 180),
        beforeLines,
        afterLines,
        contextBefore: anchorContext(lines, anchor, -1),
        contextAfter: anchorContext(lines, anchor + afterLines.length, 1),
        sourceType: record.source ?? "syn",
        sourceRef: record.changeId,
        timestamp: record.createdAt,
        currentFileHash: hashContent(current ?? ""),
        requiresGavel:
          isProtectedRuleDocPath(file.relPath) ||
          cat === "whoami" ||
          (cat === "lesson" && /已经否决、不要再提的/.test(section)),
        reverted: !!record.revertedAt,
        canUndo: false,
      };
      const duplicate = !!a && fresh.some((other) => other !== a && other.key === a.key);
      entry.canUndo =
        !entry.reverted &&
        current !== null &&
        locate(entry, file.afterContent, duplicate) === anchor &&
        locate(entry, current, duplicate) >= 0;
      if (!entry.canUndo) entry.undoBlockedReason = entry.reverted ? "已撤销" : "当前文件缺少唯一匹配";
      result.push(entry);
    }
    if (deleted.length === 1 && added.length === 1 && deleted[0].section === added[0].section)
      emit(deleted[0], added[0]);
    else {
      for (const b of deleted) emit(b, undefined);
      for (const a of added) emit(undefined, a);
    }
  }
  return result;
}
function projectCard(
  projectName: string,
  paths: string[],
  store?: Pick<MarkdownStore, "listShelves" | "readOptional">,
  projectCwd?: string | null,
) {
  return matchProjectCardPath(projectName, paths, store, projectCwd);
}

function overviewRows(text: string, cardPaths: string[], store?: Pick<MarkdownStore, "listShelves" | "readOptional">) {
  const currentFileHash = hashContent(text);
  const cardCache = new Map<string, string | null>();
  const cardFor = (n: string) =>
    cardCache.has(n) ? cardCache.get(n)! : (cardCache.set(n, projectCard(n, cardPaths, store)), cardCache.get(n)!);
  return parseOverviewAwaitingSlots(text).map(({ entry, parts, slot, prefix, ending }) => {
    const item: P.OverviewMorningDecisionItem = {
      source: "overview_md",
      decisionId: entry.decisionId,
      projectName: entry.projectName,
      text: entry.cleanText,
      relPath: "总览.md",
      projectCardPath: cardFor(entry.projectName),
      currentFileHash,
    };
    return { item, index: entry.lineIndex, parts, slot, prefix, ending };
  });
}

function touchUpdateLine(lines: string[], day: string) {
  const index = lines.findIndex((line) => /^>\s*更新[：:]/.test(line));
  if (index >= 0) lines[index] = lines[index].replace(/^(\s*>\s*更新[：:]\s*).*$/, `$1${day}`);
}

function removeAwaitingFromProjectCard(card: string[], itemText: string, customHeading?: string): number {
  const structure = markdownStructure(card);
  const header = structure.findIndex(
    (s) => s.heading?.level === 2 && (customHeading ? s.heading.title.trim() === customHeading.trim() : /^(?:等.+拍板|待拍板|待决策)$/.test(s.heading.title.trim())),
  );
  if (header < 0) return 0;
  let end = card.length;
  for (let i = header + 1; i < card.length; i++) {
    if ((structure[i]?.heading?.level ?? 7) <= 2) {
      end = i;
      break;
    }
  }
  const wanted = canonicalDecisionText(itemText);
  let removed = 0;
  for (let i = header + 1; i < end; i++) {
    const match = /^(\s*[-*+]\s+)(.*)$/.exec(card[i]);
    if (!match) continue;
    const parts = splitAwaiting(match[2]);
    const kept = parts.filter((part) => {
      const same = canonicalDecisionText(part) === wanted;
      if (same) removed++;
      return !same;
    });
    if (kept.length === parts.length) continue;
    if (kept.some((part) => cleanDecisionClause(part))) card[i] = match[1] + kept.join("；");
    else {
      card.splice(i, 1);
      end--;
      i--;
    }
  }
  return removed;
}

function upsertRecentDecision(
  existing: string | null,
  entry: string,
  day: string,
  amendMatch?: { decisionId: string; title: string },
) {
  const newline = existing?.includes("\r\n") ? "\r\n" : "\n";
  const lines = (existing ?? "# 最近动态\n\n> 更新：" + day + "。\n").split(/\r?\n/);
  const collapseBlankLines = (text: string) =>
    text.replace(new RegExp(`(?:${newline === "\r\n" ? "\\r\\n" : "\\n"}){3,}`, "g"), newline + newline);
  touchUpdateLine(lines, day);
  if (amendMatch) {
    const idx = findDecisionBulletIndex(lines, amendMatch.decisionId, amendMatch.title);
    if (idx >= 0) {
      if (/^\s*-\s*合并记录[：:]/.test(lines[idx]!)) {
        removeBulletFromLines(lines, amendMatch.decisionId, amendMatch.title, { allowUntagged: false });
      } else {
        lines[idx] = entry;
        return collapseBlankLines(lines.join(newline));
      }
    }
  }
  const sectionTitle = "## " + day.slice(5);
  const header = lines.findIndex((line) => line.trim() === sectionTitle);
  if (header < 0) {
    const firstSection = lines.findIndex((line) => /^##\s+/.test(line));
    const insertAt = firstSection < 0 ? lines.length : firstSection;
    const block = [sectionTitle, "", entry, ""];
    if (insertAt > 0 && lines[insertAt - 1]?.trim()) block.unshift("");
    lines.splice(insertAt, 0, ...block);
    return collapseBlankLines(lines.join(newline));
  }
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const bulletStarts: number[] = [];
  for (let i = header + 1; i < end; i++) {
    if (/^-\s+/.test(lines[i])) bulletStarts.push(i);
  }
  if (bulletStarts.length === 0) {
    lines.splice(header + 1, 0, entry);
    return collapseBlankLines(lines.join(newline));
  }
  const firstBullet = bulletStarts[0]!;
  let blockEnd = end;
  while (blockEnd > firstBullet && !lines[blockEnd - 1].trim()) blockEnd--;
  const bulletBlocks: string[][] = [];
  for (let idx = 0; idx < bulletStarts.length; idx++) {
    const start = bulletStarts[idx]!;
    const stop = idx + 1 < bulletStarts.length ? bulletStarts[idx + 1]! : blockEnd;
    const block = lines.slice(start, stop);
    while (block.length > 1 && !block[block.length - 1].trim()) block.pop();
    bulletBlocks.push(block);
  }
  if (!bulletBlocks.some((block) => block[0] === entry)) bulletBlocks.unshift([entry]);
  const compactedLines =
    bulletBlocks.length <= 6
      ? bulletBlocks.flat()
      : [
          ...bulletBlocks.slice(0, 5).flat(),
          "- 合并记录：" +
            bulletBlocks
              .slice(5)
              .flatMap((block) => {
                const flat = block
                  .map((line) => line.trim().replace(/^-\s+/, ""))
                  .join(" / ")
                  .replace(/^(?:合并记录[：:]\s*)+/, "");
                return flat
                  .split(/(?<=\[decisionId:[^\]]+\])\s*；\s*/)
                  .map((s) => s.trim().replace(/^(?:合并记录[：:]\s*)+/, ""))
                  .filter(Boolean);
              })
              .join("；"),
        ];
  lines.splice(firstBullet, blockEnd - firstBullet, ...compactedLines);
  return collapseBlankLines(lines.join(newline));
}

function isMorningUndoChangeRecord(h: P.MemoryChange): boolean {
  return h.kind !== undefined ? h.kind === "morning_undo" : h.summary.startsWith("晨间单条撤销 ");
}

function matchesMorningUndoChangeRecord(h: P.MemoryChange, entryId: string): boolean {
  return h.kind !== undefined
    ? h.kind === "morning_undo" && h.sourceId === entryId
    : h.summary === "晨间单条撤销 " + entryId;
}

export class MorningService {
  constructor(
    readonly store: MarkdownStore,
    readonly ledger?: LedgerStore,
    readonly resolveWorkspaceDir?: ProjectWorkspaceResolver,
    readonly options?: { staleThresholdDays?: number },
  ) {}
  private overview() {
    const text = this.store.readOptional("总览.md") ?? "";
    return {
      text,
      rows: overviewRows(text, docs(this.store, (p) => category(p) === "key_decision").map((d) => d.relPath), this.store),
    };
  }
  report(requestDate?: string, opts?: { staleThresholdDays?: number }): P.MorningReport {
    const reports = docs(this.store, (p) => reportPath.test(p))
      .map((doc) => ({ path: doc.relPath, date: reportPath.exec(doc.relPath)![1]! }))
      .filter((r) => z.iso.date().safeParse(r.date).success && (!requestDate || r.date === requestDate))
      .sort((a, b) => b.date.localeCompare(a.date));
    const today = localDay(new Date()),
      date = requestDate ?? reports[0]?.date ?? today,
      relPath = reports[0]?.path ?? null;
    const markdownContent = relPath ? this.store.readDoc(relPath).content : null;
    const companionRelPath = relPath ? relPath.replace(/\.md$/i, ".companion.json") : null;
    let companion: P.MorningCompanion | null = null;
    if (companionRelPath) {
      const rawCompanion = this.store.readOptional(companionRelPath);
      if (rawCompanion !== null) {
        try {
          const parsed = P.MorningCompanion.safeParse(JSON.parse(rawCompanion));
          if (parsed.success) {
            companion = this.store.snapshotDataDir && (!requestDate || requestDate === today)
              ? applyProjectFacts(this.store.snapshotDataDir, parsed.data) : parsed.data;
          } else {
            console.warn("晨报伴生 JSON 校验失败，已忽略:", companionRelPath, parsed.error.message);
          }
        } catch (error) {
          console.warn("晨报伴生 JSON 解析失败，已忽略:", companionRelPath, error);
        }
      }
    }
    const summaryLines = markdownContent !== null ? extractMorningSummaryLines(markdownContent) : [];
    const history = this.store.listHistory(),
      state = this.store.morningState();
    const syn = history.filter(
      (h) => h.by !== "user" && localDay(new Date(h.createdAt)) === date && !isMorningUndoChangeRecord(h),
    );
    const git = this.store.listGitHistory(50, date);
    const closingSubject = /^每日任务\s+(\d{8}|\d{4}-\d{2}-\d{2})/;
    const daily = git.filter(
      (h) => closingSubject.exec(h.summary)?.[1].replaceAll("-", "") === date.replaceAll("-", ""),
    );
    const records = [
      ...(daily.length
        ? daily
        : git.filter(
            (h) =>
              !h.summary.startsWith("每日任务开始前") &&
              !closingSubject.test(h.summary) &&
              !/(?:初始|迁移|migration|initial)/i.test(h.summary) &&
              this.store.hasGitParent(h.changeId),
          )),
      ...syn,
    ];
    const changes: P.MorningMemoryChange[] = [];
    for (const record of new Map(records.map((record) => [record.changeId, record])).values()) {
      if (!record.paths.some((p) => category(p))) continue;
      const detail =
        record.source === "git"
          ? this.store.getGitHistoryDetail(record.changeId, (p) => !!category(p))
          : this.store.getHistoryDetail(record.changeId);
      for (const file of detail.files.filter((f) => category(f.relPath)))
        changes.push(...atomic(file, record, this.store.readOptional(file.relPath)));
    }
    for (const entry of changes) {
      const undo = state[entry.entryId],
        record = history.find((h) => matchesMorningUndoChangeRecord(h, entry.entryId));
      if (record && !record.revertedAt)
        Object.assign(entry, {
          reverted: true,
          canUndo: false,
          undoBlockedReason: "已撤销",
          undoChangeId: record.changeId,
          undoAuditId: undo?.auditId,
        });
    }
    const pendingProposals: Array<{ proposalId: string; reason: string; createdAt: string }> = [];
    const decisionReceipts = resolveReportDecisionReceipts(this.store, companion);
    enrichDeferredInstructionReceipts(decisionReceipts);
    const artifactMutations: Record<string, P.MorningArtifactMutation> = {};
    if (companion && this.resolveWorkspaceDir) {
      for (const d of companion.featuredDecisions) {
        if (d.category !== "accept_artifact" && !d.locator.artifactRelPath) continue;
        const mut = detectArtifactMutation({
          artifactRelPath: d.locator.artifactRelPath,
          artifactVersion: d.locator.artifactVersion,
          artifactSha256: d.locator.artifactSha256,
          artifactMtimeMs: d.locator.artifactMtimeMs,
          finalizedAt: companion.finalizedAt,
          projectId: d.locator.projectId,
          projectName: d.locator.projectName,
          nodeId: d.locator.nodeId,
          threadId: d.locator.threadId,
          resolveWorkspaceDir: this.resolveWorkspaceDir,
        });
        if (mut.mutated || mut.status === "changed" || mut.status === "unknown") artifactMutations[d.decisionId] = mut;
      }
    }
    const isHistoricalDateQuery = Boolean(requestDate && requestDate !== today);
    const hasCompanionFinalized = companion !== null;
    const pendingDecisions: P.MorningDecisionItem[] =
      isHistoricalDateQuery || hasCompanionFinalized
        ? []
        : (() => {
            const ov = this.overview();
            const rowById = new Map(ov.rows.map((r) => [r.item.decisionId, r.item]));
            const fileHash = hashContent(ov.text);
            const resolver = this.ledger ?? new LedgerStore(this.store);
            const resolved = resolver.resolveOverviewDecisionState({ overviewContent: ov.text });
            const cardPaths = docs(this.store, (p) => category(p) === "key_decision").map((d) => d.relPath);
            const cardCache = new Map<string, string | null>();
            const out: P.MorningDecisionItem[] = [];
            const facts = this.store.snapshotDataDir ? listProjectFacts(this.store.snapshotDataDir) : [];
            for (const entry of resolved.entries) {
              if (clearedByFact(facts, entry.ledgerItem.projectId, [entry.decisionId, entry.ledgerItem.itemId], entry.ledgerItem.updatedAt)) continue;
              if (entry.acceptance) continue;
              const matched = rowById.get(entry.decisionId);
              if (matched) {
                out.push(matched);
                continue;
              }
              const pn = entry.ledgerItem.projectName;
              const resolvedCard = cardCache.has(pn) ? cardCache.get(pn)! : (cardCache.set(pn, projectCard(pn, cardPaths, this.store)), cardCache.get(pn)!);
              out.push({ source: "overview_md", decisionId: entry.decisionId, projectName: pn, text: entry.title, relPath: "总览.md", projectCardPath: resolvedCard, currentFileHash: fileHash });
            }
            return out;
          })();
    const staleThresholdDays = resolveMorningStaleThresholdDays(opts?.staleThresholdDays ?? this.options?.staleThresholdDays);
    const companionTitleById = new Map((companion?.featuredDecisions ?? []).map((d) => [d.decisionId, d.title.trim()]));
    const pendingFollowUps = Object.values(readMorningDecisionsLedgerDoc(this.store).receipts)
      .filter((r) => r.status !== "revoked" && r.followUp?.phase === "awaiting_confirmation")
      .sort((a, b) => (Date.parse(b.amendedAt ?? b.decidedAt) || 0) - (Date.parse(a.amendedAt ?? a.decidedAt) || 0))
      .map((r) => {
        const ts = Date.parse(r.amendedAt ?? r.decidedAt);
        const fallbackDate = Number.isFinite(ts) ? localDay(new Date(ts)) : undefined;
        const matchedCtx = companionTitleById.has(r.decisionId) ? null : findCompanionDecisionContext(this.store, r.decisionId, fallbackDate);
        const title = (companionTitleById.get(r.decisionId) || matchedCtx?.decision.title || r.subQuestionClause || r.sourceText || r.decisionText || "").trim();
        const reportDate = companionTitleById.has(r.decisionId) ? date : (matchedCtx?.companion.date ?? fallbackDate);
        return {
          decisionId: r.decisionId,
          ...(reportDate ? { reportDate } : {}),
          ...(r.projectName ? { projectName: r.projectName } : {}),
          ...(title ? { title } : {}),
          followUp: r.followUp!,
        };
      });
    return {
      date,
      relPath,
      companionRelPath,
      markdownContent,
      companion,
      decisionReceipts,
      ...(Object.keys(artifactMutations).length > 0 ? { artifactMutations } : {}),
      summaryLines,
      changes,
      pendingDecisions,
      pendingProposals,
      staleThresholdDays,
      pendingFollowUps,
    };
  }
  undo(input: z.infer<typeof P.MorningUndoRequest>, approved: boolean) {
    if (input.date && input.date < localDay(new Date())) throw httpError(409, "历史晨报仅支持只读查看，不可再批示或撤销");
    const entry = this.report(input.date).changes.find((e) => e.entryId === input.entryId);
    if (!entry) throw httpError(409, "未找到变更");
    if (entry.requiresGavel && !approved) throw httpError(428, "修改受保护个人画像、长期规则或已否决规矩需要落槌");
    if (!entry.canUndo) throw httpError(409, entry.undoBlockedReason ?? "无法撤销");
    const content = this.store.readDoc(entry.relPath).content,
      lines = split(content);
    if (input.expectedFileHash !== undefined && hashContent(content) !== input.expectedFileHash)
      throw httpError(409, "文件已变更");
    const start = locate(entry, content);
    if (start < 0) throw httpError(409, "无法唯一定位条目");
    lines.splice(start, entry.afterLines.length, ...entry.beforeLines);
    if (entry.kind === "added") {
      const structure = markdownStructure(lines, entry.category === "workflow");
      const header = structure.slice(0, start).findLastIndex((s) => s.heading && s.heading.level <= 2);
      if (header >= 0 && structure[header].heading?.level === 2) {
        const next = structure.findIndex((s, i) => i > header && !!s.heading && s.heading.level <= 2);
        const end = next < 0 ? lines.length : next;
        if (lines.slice(header + 1, end).every((l) => !l.trim())) {
          const detail =
            entry.sourceType === "git"
              ? this.store.getGitHistoryDetail(entry.sourceRef, (p) => p === entry.relPath)
              : this.store.getHistoryDetail(entry.sourceRef);
          const file = detail.files.find((f) => f.relPath === entry.relPath);
          if (
            file &&
            !markdownStructure(split(file.beforeContent ?? ""), entry.category === "workflow").some(
              (s) => s.heading?.level === 2 && s.heading.title === structure[header].heading?.title,
            )
          )
            lines.splice(header, 1);
        }
      }
    }
    const files = [{ relPath: entry.relPath, content: lines.join("\n"), expectedFileHash: entry.currentFileHash }];
    const change = this.store.applyBatchChanges(
      files,
      {
        by: "user",
        summary: "晨间单条撤销 " + entry.entryId,
        kind: "morning_undo",
        sourceId: entry.entryId,
        undoOf: entry.sourceRef,
      },
      approved,
    );
    return { entryId: entry.entryId, changeId: change.changeId, ...(change.kbSync && { kbSync: change.kbSync }) };
  }
  preflightDecide(input: z.infer<typeof P.MorningDecideRequest>): {
    skipThreadDelivery: boolean;
    draftReceipt: P.MorningDecisionReceipt;
  } {
    if (input.source === "ledger") throw httpError(410, DEPRECATED_LEDGER_MESSAGE);
    const meta = resolveDecisionMeta(this.store, input, { resolveWorkspaceDir: this.resolveWorkspaceDir });
    const draftReceipt: P.MorningDecisionReceipt = {
      decisionId: meta.targetDecisionId,
      status: meta.isDeferred
        ? "deferred"
        : meta.isAuthorizeOnce && meta.effectiveResolution === "confirmed"
          ? "authorized_once"
          : "decided",
      ...(meta.effectiveResolution ? { resolution: meta.effectiveResolution } : {}),
      decisionText: oneLineDecisionText(input.decision),
      ...(meta.sourceNodeId ? { sourceNodeId: meta.sourceNodeId } : {}),
      ...(meta.sourceThreadId ? { sourceThreadId: meta.sourceThreadId } : {}),
      ...(meta.targetToolCallId ? { sourceToolCallId: meta.targetToolCallId } : {}),
      ...(meta.targetApprovalId ? { sourceApprovalId: meta.targetApprovalId } : {}),
      decidedAt: meta.nowIso,
    };
    if (meta.idempotentHit || meta.effectiveKind === "revoke" || meta.isDeferred || meta.decisionId.startsWith("evo:")) {
      return { skipThreadDelivery: true, draftReceipt };
    }
    this.store.assertWritable(MORNING_DECISIONS_LEDGER_REL);
    const { rows, text: overviewText } = this.overview();
    if (input.expectedFileHash !== undefined && hashContent(overviewText) !== input.expectedFileHash) {
      throw httpError(409, "待定项已变更或无法唯一定位");
    }
    if ((input.source === "overview_md" || input.source === "overview") && meta.effectiveKind !== "amend") {
      const overviewMatches = locateOverviewMatch(rows, {
        decisionId: meta.decisionId,
        overviewDecisionId: meta.overviewDecisionId,
        projectName: meta.projectName,
        subQuestionClause: meta.subQuestionClause,
        companionTitle: meta.matchedCompanion?.title,
      });
      if (overviewMatches.length !== 1) throw httpError(409, "待定项已变更或无法唯一定位");
    }
    return { skipThreadDelivery: false, draftReceipt };
  }
  decide(
    input: z.infer<typeof P.MorningDecideRequest>,
    threadDelivery?: P.MorningThreadDeliveryReceipt,
    opts?: { fromThreadSync?: boolean; callerCanAuthorize?: boolean; gavelApproved?: boolean; noSnooze?: boolean },
  ): Omit<P.MorningDecideResult, "auditId" | "receipt"> {
    if (input.source === "ledger") throw httpError(410, DEPRECATED_LEDGER_MESSAGE);
    const meta = resolveDecisionMeta(this.store, input, { ...opts, resolveWorkspaceDir: this.resolveWorkspaceDir });
    if (input.retryDeliveryOf) {
      const saved = meta.idempotentHit?.decisionReceipt;
      if (!saved || saved.status === "revoked" || saved.status === "deferred" ||
          (saved.changeId ?? saved.decidedAt) !== input.retryDeliveryOf ||
          !saved.sourceThreadId || (saved.artifactVersion && saved.artifactVersion !== input.artifactVersion)) {
        throw httpError(409, "回执或版本已变化，请刷新后查看原决定");
      }
    }
    const reopened = Boolean(meta.idempotentHit) && !input.retryDeliveryOf &&
      isEvoDecisionStateOverride(this.store.snapshotDataDir, meta.decisionId, oneLineDecisionText(input.decision));
    if (meta.idempotentHit && !reopened) return meta.idempotentHit;
    const { decisionId, targetDecisionId, nowIso, day, allReceipts, matchedCompanion, effectiveKind, isAuthorizeOnce } = meta;
    const isEvolution = decisionId.startsWith("evo:");
    if (decisionId !== targetDecisionId && (isEvolution || targetDecisionId.startsWith("evo:"))) {
      throw httpError(409, "请从原自进化卡片操作，不能跨条目改写回执");
    }
    if (effectiveKind === "revoke") {
      if (!isEvolution) return executeRevokeDecision(this.store, meta, input);
      if (opts?.callerCanAuthorize === false) throw httpError(403, "仅本人可撤回自进化裁决");
      const prior = meta.existingDirect;
      if (!prior) { if (meta.existingDeferred) return executeRevokeDecision(this.store, meta, input); throw httpError(409, "未找到可撤回的决定回执"); }
      if (prior.status === "revoked") {
        revertMorningDecisionOnEvolution(this.store.snapshotDataDir, decisionId);
        return executeRevokeDecision(this.store, meta, input);
      }
      const { edit, receipt } = buildLedgerEdit(this.store, allReceipts, decisionId, {
        ...prior, decisionRev: (prior.decisionRev ?? 0) + 1, status: "revoked", resolution: undefined, followUp: undefined, revokedAt: nowIso,
        decisionText: oneLineDecisionText(input.decision), reason: input.reason?.trim() || prior.reason,
      }, nowIso);
      guardDecisionFiles([edit]);
      const { changeId, kbSync } = this.store.applyBatchChanges([edit], { by: "user", summary: `撤回自进化裁决 ${decisionId}` });
      revertMorningDecisionOnEvolution(this.store.snapshotDataDir, decisionId);
      return { decisionId, changeId, kbSync, writtenTo: edit.relPath, decisionReceipt: { ...receipt, changeId } };
    }
    const receiptDecisionId = !isEvolution && meta.overviewScopeMode === "unknown" && (input.source === "overview_md" || input.source === "overview")
      ? hashContent(JSON.stringify([targetDecisionId, oneLineDecisionText(input.decision)]))
      : targetDecisionId;
    const files: Array<{ relPath: string; content: string; expectedFileHash?: string }> = [];
    const useOverview = !isEvolution || input.source === "overview_md" || input.source === "overview" || input.expectedFileHash !== undefined;
    const { rows, text: overviewText } = useOverview ? this.overview() : { rows: [], text: "" };
    if (input.expectedFileHash !== undefined && hashContent(overviewText) !== input.expectedFileHash) {
      throw httpError(409, "待定项已变更或无法唯一定位");
    }
    const overviewMatches = locateOverviewMatch(rows, {
      decisionId,
      overviewDecisionId: meta.overviewDecisionId,
      projectName: meta.projectName,
      subQuestionClause: meta.subQuestionClause,
      companionTitle: matchedCompanion?.title,
    });
    if ((input.source === "overview_md" || input.source === "overview") && effectiveKind !== "amend") {
      if (overviewMatches.length !== 1) throw httpError(409, "待定项已变更或无法唯一定位");
    }
    const overviewMatch = overviewMatches.length === 1 ? overviewMatches[0] : undefined;
    const resolvedProjectName =
      meta.projectName ?? overviewMatch?.item.projectName ?? meta.existingDirect?.projectName ?? "未归类项目";
    const itemTitle = oneLineDecisionText(
      meta.subQuestionClause ?? overviewMatch?.item.text ?? matchedCompanion?.title ??
        meta.existingDirect?.subQuestionClause ?? resolvedProjectName,
    );
    const verbatim = oneLineDecisionText(input.userVerbatim?.trim() || input.decision);
    const reasonPart = input.reason?.trim() ? `（理由：${oneLineDecisionText(input.reason)}）` : "";
    const scopeNoteEff =
      meta.scopeNote ??
      (meta.overviewScopeMode === "unknown" ? "未明确覆盖全部子项，保留原复合待定" : undefined);
    const scopePart = scopeNoteEff?.trim() ? `（范围：${oneLineDecisionText(scopeNoteEff)}）` : "";

    if (meta.isDeferred) {
      const prevRecent = isEvolution ? null : this.store.readOptional("最近动态.md");
      const deferBullet = `- ${itemTitle}：暂缓/最新进展 ${verbatim}（项目：${oneLineDecisionText(resolvedProjectName)}）${reasonPart}${scopePart} [decisionId:${targetDecisionId}]`;
      if (!isEvolution) files.push({
        relPath: "最近动态.md",
        content: upsertRecentDecision(prevRecent, deferBullet, day, { decisionId: targetDecisionId, title: itemTitle }),
        ...(prevRecent !== null ? { expectedFileHash: hashContent(prevRecent) } : {}),
      });
      const snoozeUntil = opts?.noSnooze ? nowIso : new Date(Date.parse(nowIso) + (input.snoozeDays ? input.snoozeDays * 86_400_000 : DEFAULT_DEFER_SNOOZE_MS)).toISOString();
      const sourceTextSnapshot = oneLineDecisionText(meta.subQuestionClause ?? overviewMatch?.item.text ?? matchedCompanion?.title ?? "");
      const deferredNote: P.MorningDeferredNote = {
        decisionId: targetDecisionId,
        ...(meta.overviewDecisionId ? { overviewDecisionId: meta.overviewDecisionId } : {}),
        ...(meta.subQuestionId ? { subQuestionId: meta.subQuestionId } : {}),
        ...(meta.subQuestionClause ? { subQuestionClause: meta.subQuestionClause } : {}),
        decisionText: oneLineDecisionText(input.decision),
        userVerbatim: verbatim,
        decidedAt: nowIso,
        snoozeUntil,
        projectName: resolvedProjectName,
        ...(matchedCompanion?.locator.projectId ? { sourceProjectId: matchedCompanion.locator.projectId } : {}),
        ...(meta.projectCardPathInput !== undefined ? { projectCardPath: meta.projectCardPathInput } : {}),
        ...(meta.sourceNodeId ? { sourceNodeId: meta.sourceNodeId } : {}),
        ...(meta.sourceThreadId ? { sourceThreadId: meta.sourceThreadId } : {}),
        ...(meta.sourceItemId ? { sourceItemId: meta.sourceItemId } : {}),
        ...(meta.targetToolCallId ? { sourceToolCallId: meta.targetToolCallId } : {}),
        ...(meta.targetApprovalId ? { sourceApprovalId: meta.targetApprovalId } : {}),
        ...(overviewMatch ? { sourceOverviewHash: overviewMatch.item.decisionId } : {}),
        ...(sourceTextSnapshot ? { sourceText: sourceTextSnapshot } : {}),
        writtenTo: isEvolution ? MORNING_DECISIONS_DEFERRED_REL : "最近动态.md",
      };
      files.push(buildDeferredLedgerEdit(this.store, targetDecisionId, deferredNote, nowIso));
      guardDecisionFiles(files);
      const change = this.store.applyBatchChanges(files, {
        by: "user",
        summary: `暂缓待定 ${itemTitle} → ${oneLineDecisionText(input.decision)}`,
      });
      return {
        decisionId: targetDecisionId,
        writtenTo: deferredNote.writtenTo,
        ...(change.kbSync ? { kbSync: change.kbSync } : {}),
        changeId: change.changeId,
        decisionReceipt: { ...deferredNoteToRuntimeReceipt(deferredNote), changeId: change.changeId },
      };
    }

    if (!isEvolution && overviewMatch) {
      const ovEdit = buildOverviewClauseEdit(overviewText, overviewMatch, meta);
      if (ovEdit) files.push(ovEdit);
    }
    let writtenTo = MORNING_DECISIONS_LEDGER_REL;
    let fallbackReason: string | undefined;
    let resolvedCardPath: string | null = null;

    if (!isEvolution && !isAuthorizeOnce) {
      const cardPaths = docs(this.store, (p) => category(p) === "key_decision").map((d) => d.relPath);
      const locator = matchedCompanion?.locator;
      const resolvedCwd = locator && this.resolveWorkspaceDir
        ? this.resolveWorkspaceDir({
            nodeId: locator.nodeId,
            projectId: locator.projectId,
            projectName: locator.projectName ?? resolvedProjectName,
            threadId: locator.threadId,
          })
        : null;
      resolvedCardPath =
        meta.projectCardPathInput &&
        /^项目卡-[^/]+\.md$/.test(meta.projectCardPathInput) &&
        this.store.readOptional(meta.projectCardPathInput) !== null
          ? meta.projectCardPathInput
          : (overviewMatch?.item.projectCardPath ?? projectCard(resolvedProjectName, cardPaths, this.store, resolvedCwd));

      const isPlainLegacyOverview =
        input.source === "overview_md" &&
        effectiveKind === "decide" &&
        !meta.subQuestionClause &&
        !input.reason?.trim() &&
        !scopeNoteEff?.trim() &&
        !input.userVerbatim?.trim();
      const isArtifactVerdict =
        !meta.isArtifactReviewOpinion && (
          effectiveKind === "accept_artifact" ||
          effectiveKind === "reject_artifact" ||
          (effectiveKind === "amend" && Boolean(meta.isAcceptArtifact))
        );
      const isArtifactRejected =
        effectiveKind === "reject_artifact" ||
        (effectiveKind === "amend" && Boolean(meta.isAcceptArtifact) && Boolean(meta.isArtifactRejectIntent));
      const verb = isArtifactVerdict ? (isArtifactRejected ? "验收退回" : "验收通过") : "定了";
      const cardBullet = isPlainLegacyOverview
        ? `- ${day.slice(5)}：定了 ${itemTitle} → ${verbatim}`
        : `- ${day.slice(5)}：${verb} ${itemTitle} → ${verbatim}${reasonPart}${scopePart} [decisionId:${receiptDecisionId}]`;

      let cardWritten = false;
      if (resolvedCardPath) {
        const content = this.store.readDoc(resolvedCardPath).content;
        const newline = content.includes("\r\n") ? "\r\n" : "\n";
        const card = content.split(newline);
        const structure = markdownStructure(card);
        const headers = structure.flatMap(({ heading }, i) =>
          heading && [2, 3].includes(heading.level) && PROJECT_CARD_DECISIONS_HEADING_RE.test(heading.title) ? [i] : [],
        );
        if (headers.length > 1) throw httpError(409, "项目卡有多处关键决定");
        if (!headers.length) {
          const entryIdx = structure.findIndex(
            ({ heading }) => heading?.level === 2 && /^(?:资料入口|索引入口)\s*$/.test(heading.title.trim()),
          );
          if (entryIdx >= 0) {
            const insertLines =
              entryIdx > 0 && card[entryIdx - 1]?.trim() !== ""
                ? ["", "## 关键决定与长期约束", ""]
                : ["## 关键决定与长期约束", ""];
            card.splice(entryIdx, 0, ...insertLines);
            headers.push(entryIdx + (insertLines[0] === "" ? 1 : 0));
          } else {
            card.push("", "## 关键决定与长期约束", "");
            headers.push(card.length - 2);
          }
        }
        const customHeading = resolveUserEnvConfig(this.store.snapshotDataDir ?? defaultDataDir()).morningDecisionHeading;
        removeAwaitingFromProjectCard(card, itemTitle, customHeading);
        touchUpdateLine(card, day);
        const amendIdx =
          effectiveKind === "amend"
            ? findDecisionBulletIndex(card, receiptDecisionId, itemTitle)
            : -1;
        if (amendIdx >= 0) {
          card[amendIdx] = cardBullet;
        } else {
          const refreshed = markdownStructure(card);
          const refreshedHeaders = refreshed.flatMap(({ heading }, i) =>
            heading && [2, 3].includes(heading.level) && PROJECT_CARD_DECISIONS_HEADING_RE.test(heading.title) ? [i] : [],
          );
          const header = refreshedHeaders[0] ?? headers[0];
          const level = card[header].indexOf(" ");
          let at = header + 1;
          while (at < card.length && (refreshed[at]?.heading?.level ?? 7) > level) at++;
          while (at > header + 1 && !card[at - 1].trim()) at--;
          card.splice(at, 0, cardBullet);
        }
        const nextCardContent = card.join(newline);
        files.push({ relPath: resolvedCardPath, content: nextCardContent, expectedFileHash: hashContent(content) });
        writtenTo = resolvedCardPath;
        cardWritten = true;
        if (effectiveKind === "amend") {
          const prevRecent = this.store.readOptional("最近动态.md");
          if (prevRecent !== null) {
            const recentNewline = prevRecent.includes("\r\n") ? "\r\n" : "\n";
            const recentLines = prevRecent.split(/\r?\n/);
            if (removeBulletFromLines(recentLines, receiptDecisionId, itemTitle, { allowUntagged: false }).changed) {
              touchUpdateLine(recentLines, day);
              files.push({
                relPath: "最近动态.md",
                content: recentLines.join(recentNewline),
                expectedFileHash: hashContent(prevRecent),
              });
            }
          }
        }
      } else {
        fallbackReason = "未找到唯一对应的项目卡，已安全回落写入 最近动态.md";
      }

      if (!cardWritten) {
        const prevRecent = this.store.readOptional("最近动态.md");
        const isLegacyUntaggedRecent = isPlainLegacyOverview && !input.projectName?.trim();
        const recentBullet = isLegacyUntaggedRecent
          ? `- ${itemTitle}：${verb} ${verbatim}`
          : `- ${itemTitle}：${verb} ${verbatim}（项目：${oneLineDecisionText(resolvedProjectName)}）${reasonPart}${scopePart} [decisionId:${receiptDecisionId}]`;
        files.push({
          relPath: "最近动态.md",
          content: upsertRecentDecision(
            prevRecent,
            recentBullet,
            day,
            effectiveKind === "amend" || Boolean(meta.existingDeferred)
              ? { decisionId: receiptDecisionId, title: itemTitle }
              : undefined,
          ),
          ...(prevRecent !== null ? { expectedFileHash: hashContent(prevRecent) } : {}),
        });
        writtenTo = "最近动态.md";
      }
    }

    const isArtifactVerdictStatus = !meta.isArtifactReviewOpinion && (effectiveKind === "accept_artifact" || effectiveKind === "reject_artifact" || (effectiveKind === "amend" && Boolean(meta.isAcceptArtifact)));
    const isArtifactRejectedStatus =
      !meta.isArtifactReviewOpinion && (effectiveKind === "reject_artifact" || (effectiveKind === "amend" && Boolean(meta.isAcceptArtifact) && Boolean(meta.isArtifactRejectIntent)));
    const nextStatus: P.MorningPersistedDecisionReceipt["status"] = isAuthorizeOnce
      ? meta.effectiveResolution === "confirmed"
        ? "authorized_once"
        : "decided"
      : isArtifactVerdictStatus
        ? (isArtifactRejectedStatus ? "artifact_rejected" : "artifact_accepted")
        : meta.isArtifactReviewOpinion
          ? "decided"
          : effectiveKind === "amend" &&
              meta.existingDirect?.status &&
              meta.existingDirect.status !== "revoked" &&
              meta.existingDirect.status !== "deferred"
            ? meta.existingDirect.status
            : "decided";
    const resolvedThreadDelivery =
      threadDelivery ??
      (!(input.targetThreadId ?? meta.sourceThreadId)
        ? { attempted: false, delivered: false, skippedReason: "no_thread" as const }
        : undefined);
    const prevReceipt = meta.isNewInstance ? undefined : meta.existingDirect;
    const effectiveOverviewId = meta.overviewDecisionId ?? prevReceipt?.overviewDecisionId ??
      (meta.overviewScopeMode === "unknown" ? targetDecisionId : undefined);
    const effectiveSubQId = meta.subQuestionId ?? prevReceipt?.subQuestionId;
    const effectiveSubQClause = meta.subQuestionClause ?? prevReceipt?.subQuestionClause ??
      (meta.overviewScopeMode === "unknown" ? verbatim : undefined);
    const effectiveCoveredIds = meta.coveredSubQuestionIds?.length ? meta.coveredSubQuestionIds : prevReceipt?.coveredSubQuestionIds;

    const persistedResolution = meta.effectiveResolution === "deferred" ? undefined : meta.effectiveResolution;
    const sourceTextSnapshot = oneLineDecisionText(
      meta.subQuestionClause ?? overviewMatch?.item.text ?? matchedCompanion?.title ?? prevReceipt?.sourceText ?? "",
    );
    const hasTarget = meta.sourceThreadId?.trim() || matchedCompanion?.locator.projectId?.trim();
    const rejected = meta.effectiveResolution === "rejected" || input.resolution === "rejected";
    const isInitialRecordOnly = !isArtifactRejectedStatus && (
      isEvolution || input.intent === "record" || nextStatus === "artifact_accepted" ||
      (!input.intent && !hasTarget && !input.confirmFollowUp && !input.followUpAnswers?.length &&
        effectiveKind !== "authorize_once" && !rejected));
    const initIntent: P.MorningDecisionIntent = isArtifactRejectedStatus ? "rework" : isInitialRecordOnly ? "record"
      : input.intent === "rework" || rejected ? "rework" : "continue";
    const authenticNote = extractAuthenticReworkNote(input.reason, input.userVerbatim, input.decision, Boolean(input.optionId));
    const reason = initIntent === "rework" ? authenticNote : input.reason?.trim();
    const initFollowUp: P.MorningDecisionFollowUp | undefined = isInitialRecordOnly
      ? { intent: "record", phase: "recorded", assessmentSummary: "仅记档收口，不唤醒执行。", questions: [] }
      : this.store.getStorageMode?.() === "primary" && !opts?.fromThreadSync && !threadDelivery?.delivered
        ? { intent: initIntent, phase: "pending_sync", questions: [], blockedReason: "主本写入同步结果未知或超时，标记为决定待同步，暂不派工" }
        : undefined;
    const nextReceipt: P.MorningPersistedDecisionReceipt = {
      intent: initIntent, ...(initFollowUp ? { followUp: initFollowUp } : {}),
      decisionId: receiptDecisionId,
      ...(effectiveOverviewId ? { overviewDecisionId: effectiveOverviewId } : {}),
      ...(effectiveSubQId ? { subQuestionId: effectiveSubQId } : {}),
      ...(effectiveSubQClause ? { subQuestionClause: effectiveSubQClause } : {}),
      status: nextStatus,
      ...(persistedResolution ? { resolution: persistedResolution } : {}),
      ...(input.optionId ? { optionId: input.optionId } : {}),
      decisionText: oneLineDecisionText(input.decision),
      userVerbatim: verbatim,
      ...(reason ? { reason: oneLineDecisionText(reason) } : {}),
      ...(scopeNoteEff?.trim() ? { scopeNote: oneLineDecisionText(scopeNoteEff) } : {}),
      ...(effectiveCoveredIds?.length ? { coveredSubQuestionIds: effectiveCoveredIds } : {}),
      ...(meta.artifactRelPath ? { artifactRelPath: meta.artifactRelPath } : {}),
      ...(meta.artifactVersion ? { artifactVersion: meta.artifactVersion } : {}),
      ...(meta.artifactSha256 ? { artifactSha256: meta.artifactSha256 } : {}),
      ...(meta.artifactMtimeMs !== undefined ? { artifactMtimeMs: meta.artifactMtimeMs } : {}),
      ...(matchedCompanion?.locator.projectId ? { sourceProjectId: matchedCompanion.locator.projectId } : {}),
      projectName: resolvedProjectName,
      ...(meta.projectCardPathInput !== undefined
        ? { projectCardPath: meta.projectCardPathInput }
        : resolvedCardPath
          ? { projectCardPath: resolvedCardPath }
          : {}),
      ...(meta.sourceNodeId ? { sourceNodeId: meta.sourceNodeId } : {}),
      ...(meta.sourceThreadId ? { sourceThreadId: meta.sourceThreadId } : {}),
      ...(meta.sourceItemId ? { sourceItemId: meta.sourceItemId } : {}),
      ...(meta.targetToolCallId ? { sourceToolCallId: meta.targetToolCallId } : {}),
      ...(meta.targetApprovalId ? { sourceApprovalId: meta.targetApprovalId } : {}),
      ...(sourceTextSnapshot ? { sourceText: sourceTextSnapshot } : {}),
      decidedAt: prevReceipt?.decidedAt ?? nowIso,
      ...(effectiveKind === "amend" ? { amendedAt: nowIso } : {}),
      writtenTo,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(resolvedThreadDelivery ? { threadDelivery: resolvedThreadDelivery } : {}),
    };

    const removeDeferredIds = isEvolution ? [decisionId] : [decisionId, targetDecisionId, ...(meta.overviewDecisionId && !meta.subQuestionClause ? [meta.overviewDecisionId] : [])];
    return applyMorningDecisionToEvolution({
      dir: this.store.snapshotDataDir, decisionId, receiptDecisionId, decisionText: nextReceipt.decisionText,
      itemTitle, verbatim, ownerFeedback: authenticNote, nowIso, resolution: meta.effectiveResolution ?? input.resolution,
      isRework: initIntent === "rework" || rejected,
      isCleanAccept: effectiveKind === "accept_artifact" || initIntent === "record",
      isAuthorizeOnce, effectiveResolution: meta.effectiveResolution, callerCanAuthorize: opts?.callerCanAuthorize,
      gavelApproved: opts?.gavelApproved,
      sourceThreadId: meta.sourceThreadId, sourceItemId: meta.sourceItemId, artifactVersion: meta.artifactVersion,
      projectId: matchedCompanion?.locator.projectId, projectName: isEvolution ? meta.projectName : resolvedProjectName,
      persist: (evolutionApplied) => {
        if (isEvolution) {
          nextReceipt.intent = "record";
          nextReceipt.followUp = { intent: "record", phase: "recorded", questions: [],
            assessmentSummary: evolutionApplied?.receiptMessage ?? "自进化裁决已记入台账。" };
        }
        const { edit, receipt } = buildLedgerEdit(this.store, allReceipts, receiptDecisionId, nextReceipt, nowIso, removeDeferredIds, {
          isAmend: effectiveKind === "amend" || reopened, isNewInstance: Boolean(meta.isNewInstance),
        });
        files.push(edit);
        const removal = buildDeferredLedgerRemovalEdit(this.store, removeDeferredIds, nowIso);
        if (removal) files.push(removal);
        guardDecisionFiles(files);
        const { changeId, kbSync } = this.store.applyBatchChanges(files, {
          by: "user", summary: `晨间拍板 ${itemTitle} → ${nextReceipt.decisionText}`,
        });
        return {
          decisionId: receiptDecisionId, writtenTo, changeId, ...(fallbackReason ? { fallbackReason } : {}), ...(kbSync ? { kbSync } : {}),
          decisionReceipt: { ...receipt, changeId }, ...(evolutionApplied ? { evolutionApplied, followUp: receipt.followUp } : {}),
        };
      },
    });
  }
}
