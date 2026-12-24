import { readFleetDevices } from "../ops/scanParser";
import type { LocalNodeIdentity } from "../../shared/nodeIdentity";
import { LedgerItem, type OverviewPayload } from "../../shared/protocol";
import { resolveUserEnvConfig } from "../userEnvConfig";
import {
  cleanDecisionClause,
  expandOverviewItemWithCompanionSubQuestions,
  isDecisionReceiptActiveForTodo,
  localDay,
  readLatestFinalizedCompanion,
  readMorningDecisionsLedgerDoc,
  splitAwaiting,
} from "./decisionCoordinator";
import { hashContent, MarkdownStore } from "./markdownStore";
import { withFinalizedAcceptanceTodos } from "./ledgerAcceptanceProjection";
import {
  PROJECT_CARD_DECISIONS_HEADING_RE,
  computeStableLedgerId,
  extractExplicitDecisionTag,
  parseOverviewAwaitingEntries,
  resolveEffectiveOverviewTodos,
  type ResolvedEffectiveOverviewTodos,
} from "./overviewDecisions";

export { localDay, splitAwaiting };
export function decisionPath(name: string) {
  const safeName = name.replace(/[%<>:"/\\|?*\x00-\x1f]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  return "项目决定/" + safeName + ".md";
}
export function appendSection(content: string, heading: string, entries: string[]) {
  const lines = content.trimEnd().split("\n");
  let i = lines.indexOf("## " + heading);
  if (i < 0) {
    lines.push("", "## " + heading, "");
    i = lines.length - 1;
  }
  let j = i + 1;
  while (j < lines.length && !lines[j].startsWith("## ")) j++;
  const section = new Set(lines.slice(i + 1, j));
  const additions = [...new Set(entries.map((s) => "- " + s.replace(/\s*\n\s*/g, " ")))].filter(
    (s) => !section.has(s),
  );
  if (!additions.length) return content;
  lines.splice(j, 0, ...additions, "");
  return lines.join("\n").trimEnd() + "\n";
}
export function appendAssets(content: string, project: string, entries: string[]) {
  const lines = content.trimEnd().split("\n");
  const parent = "## 按项目分的全部资产";
  let first = lines.indexOf(parent);
  if (first < 0) {
    lines.push("", parent, "");
    first = lines.length - 2;
  }
  let end = first + 1;
  while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++;
  let section = lines.findIndex(
    (line, index) => index > first && index < end && (line === "### " + project || line.startsWith("### " + project + "（含")),
  );
  if (section < 0) {
    lines.splice(end, 0, "### " + project, "");
    section = end;
    end += 2;
  }
  let insert = section + 1;
  while (insert < end && !lines[insert].startsWith("### ")) insert++;
  const previous = new Set(lines.slice(section + 1, insert));
  const additions = [...new Set(entries.map((e) => "- " + e.replace(/\s*\n\s*/g, " ")))].filter(
    (e) => !previous.has(e),
  );
  if (!additions.length) return content;
  lines.splice(insert, 0, ...additions, "");
  return lines.join("\n").trimEnd() + "\n";
}
function sections(content: string) {
  const result: OverviewPayload["health"] = [];
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("## ")) result.push({ heading: line.slice(3).trim(), entries: [] });
    if (line.startsWith("- ")) result.at(-1)?.entries.push(line.slice(2));
  }
  return result;
}
function activitySections(content: string) {
  const days = new Map<string, string[]>();
  for (const section of sections(content)) {
    const date = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})\b/.exec(section.heading);
    if (!date) continue;
    const heading = (date[1] ? date[1] + "-" : "") + date[2].padStart(2, "0") + "-" + date[3].padStart(2, "0");
    const entries = days.get(heading) ?? [];
    entries.push(...section.entries);
    days.set(heading, entries);
  }
  return [...days].map(([heading, entries]) => ({ heading, entries }));
}
const localScanMatchers: [RegExp, string][] = [
  [/mac/i, "mac"],
  [/wsl/i, "win-wsl"],
  [/windows|任务计划/i, "windows-tasks"],
];
function escapeLedgerRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function fleetDevices(store: MarkdownStore, dataDir?: string) {
  const resolvedDataDir = dataDir ?? store.snapshotDataDir;
  const userEnv = resolveUserEnvConfig(resolvedDataDir);
  const scanFiles: [RegExp, string][] = [...localScanMatchers];
  for (const m of userEnv.ops.remoteMachines) {
    const terms = [m.id, m.name, m.host, ...(m.aliases ?? [])]
      .map((s) => s?.trim())
      .filter((s): s is string => Boolean(s));
    if (terms.length > 0) {
      scanFiles.push([new RegExp(terms.map(escapeLedgerRegExp).join("|"), "i"), m.id]);
    }
  }
  const devices: NonNullable<OverviewPayload["fleetDevices"]> = [];
  let active = false;
  for (const line of (store.readOptional("在跑的东西.md") ?? "").split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) active = /^##\s+逐台清单\s*$/.test(line);
    if (!active) continue;
    if (line.startsWith("### ")) {
      devices.push({
        name: line.slice(4).trim(),
        scanDate: null,
        runningCount: null,
        issues: [],
        status: "unknown",
      });
    } else {
      const issue = /^\s*- 不对劲[：:]\s*(.+)/.exec(line)?.[1];
      const device = devices.at(-1);
      if (issue && device) {
        device.issues.push(issue);
        device.status = "warn";
      }
    }
  }
  for (const d of readFleetDevices({ kbDir: store.kbDir, dataDir: resolvedDataDir })) {
    let row = devices.find((row) => scanFiles.find(([re]) => re.test(row.name))?.[1] === d.id);
    if (!row) {
      row = {
        name: d.name,
        scanDate: null,
        runningCount: null,
        issues: [],
        status: "unknown",
      };
      devices.push(row);
    }
    Object.assign(row, {
      id: d.id,
      scannedAt: d.scannedAt,
      ageMs: d.ageMs,
      freshness: d.freshness,
      unclaimedPortCount: d.unclaimedPorts.length,
      diffAddedCount: d.diff.added.length,
      diffRemovedCount: d.diff.removed.length,
      source: d.source,
      issues: d.issues,
      status: d.status === "issue" ? "warn" : d.status,
      scanDate: d.scannedAt ? localDay(new Date(d.scannedAt)) : null,
    });
    row.runningCount = d.runningCount ?? null;
  }
  return devices;
}
function cleanDecisionText(s: string): string {
  return s.trim().replace(/[。.]+$/, "").trim();
}
function cards(content: string) {
  const result: OverviewPayload["projects"] = [];
  let status = "",
    card: OverviewPayload["projects"][number] | undefined;
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      status = /^## (在跑|在做|还没开始|搁置|结束)\s*$/.exec(line)?.[1] ?? "";
      card = undefined;
    } else if (status && line.startsWith("### ")) {
      card = {
        projectName: line.slice(4).replace(/\s*[（(]最近动静.*$/, "").trim(),
        status,
        current: "",
        next: "",
        awaiting: [],
      };
      result.push(card);
    } else if (card) {
      const field = /^- (现在|下一步|等他定)[：:]\s*(.*)$/.exec(line);
      if (field?.[1] === "现在") card.current = field[2];
      if (field?.[1] === "下一步") card.next = field[2];
      if (field?.[1] === "等他定")
        card.awaiting = splitAwaiting(field[2])
          .map((s) => cleanDecisionText(extractExplicitDecisionTag(s).strippedText))
          .filter((s) => s && !/^(?:无|现在没有|没有|[详参]?见(?:\[\[)?项目卡(?:[-《「（(：:].*)?)$/.test(s));
    }
  }
  return result;
}

export type ExtractedItem = Pick<LedgerItem, "title" | "projectName" | "sources" | "authorEvidence"> &
  Partial<
    Pick<
      LedgerItem,
      "detail" | "projectId" | "nodeId" | "category" | "decisionStatus" | "deliveryStatus" | "originAuthor" | "overviewStatus"
    >
  > & {
    supersedesTitle?: string;
    decisionNote?: string;
    decisionSourceItemId?: string;
    artifacts?: string[];
  };

function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

const INLINE_AI_IDEA_TAG_RE = /\[AI\s*提(?:议|过)?\]/gi;
const AI_IDEA_HEADING_RE = /AI\s*(?:提议|提过)|挑拣|非本人/i;
const EXPLICIT_DECISION_DATE_RE =
  /(?:^|[\s（(【\[])(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2})(?:[\s）)】\]：:]|$)|(?:\d{4}年)?\d{1,2}月\d{1,2}日/;
const EXPLICIT_DECISION_PROVENANCE_RE =
  /\[(?:decisionId|id):[^\]]+\]|(?:^|[\s：:（(【\[])(?:定了|已拍板|拍板|验收通过|验收退回|决定采用|已确认)(?:[\s：:）)】\]→]|$)|(?:来源|出处|依据)[：:]|syn:\/\/rooms\//i;
const REJECTED_DECISION_TEXT_RE = /(?:验收退回|退回|未通过|不通过|驳回|否决)/;

function isExplicitDecisionRecord(text: string): boolean {
  return EXPLICIT_DECISION_DATE_RE.test(text) || EXPLICIT_DECISION_PROVENANCE_RE.test(text);
}

function inferRecordedDecisionStatus(text: string): LedgerItem["decisionStatus"] {
  return REJECTED_DECISION_TEXT_RE.test(text) ? "rejected_or_revised" : "user_confirmed";
}

// Unattributed ideas live exclusively in `我的想法.md`; NEVER scan or read ideas from `项目卡-*.md`.
function parseIdeasFromKb(store: MarkdownStore, startNumber: number): LedgerItem[] {
  if (store.readOptional("我的想法.md") === null) return [];
  let doc: ReturnType<MarkdownStore["readDoc"]>;
  try {
    doc = store.readDoc("我的想法.md");
  } catch (error) {
    console.warn("[ledger] 读取 我的想法.md 失败:", error);
    return [];
  }
  const items: LedgerItem[] = [];
  let heading = "";
  let inFence = false;
  for (const rawLine of doc.content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hMatch = /^##\s+(.+?)\s*$/.exec(trimmed);
    if (hMatch) {
      heading = hMatch[1];
      continue;
    }
    if (!heading || /判断|体感|待印证/.test(heading)) continue;
    const bMatch = /^-\s+(.+)$/.exec(rawLine);
    if (!bMatch) continue;
    const fullText = stripMarkdownInline(bMatch[1]);
    if (!fullText) continue;
    const hasInlineAi = /\[AI\s*提(?:议|过)?\]/i.test(fullText);
    const isAi = AI_IDEA_HEADING_RE.test(heading) || hasInlineAi;
    const withoutInlineAi = fullText.replace(INLINE_AI_IDEA_TAG_RE, "").trim();
    const cleanIdeaText = extractExplicitDecisionTag(withoutInlineAi).strippedText.trim() || fullText;
    const boldTitle = /^\*\*(.+?)\*\*[：:]?\s*(.*)$/.exec(bMatch[1].trim());
    const rawTitle = boldTitle
      ? stripMarkdownInline(boldTitle[1]).replace(INLINE_AI_IDEA_TAG_RE, "").trim()
      : cleanIdeaText.split(/[：:。；;]/)[0]!.trim();
    const title = rawTitle.length > 48 ? rawTitle.slice(0, 47) + "…" : rawTitle;
    const stable = computeStableLedgerId("kb_idea", "未归属", withoutInlineAi || fullText);
    const number = startNumber + items.length;
    items.push(
      LedgerItem.parse({
        itemId: stable.id,
        number,
        title: title || cleanIdeaText.slice(0, 28),
        detail: fullText,
        projectName: "未归属",
        category: "idea",
        decisionStatus: isAi ? "ai_proposal" : "discussing",
        deliveryStatus: "not_started",
        overviewStatus: "unhandled",
        originAuthor: isAi ? "ai" : "user",
        authorEvidence: isAi
          ? {
              verified: false,
              creationSource: "ai_suggested",
              note: `我的想法.md · ${heading}`,
            }
          : {
              verified: true,
              note: `我的想法.md · ${heading}`,
            },
        sources: [
          {
            threadId: "我的想法.md",
            role: isAi ? "assistant" : "user",
            author: isAi ? "ai" : "user",
            createdAt: doc.updatedAt,
            quote: fullText.slice(0, 120),
            coverageStatus: "full",
          },
        ],
        deliveryEvidence: { artifacts: [], rejectionNotes: [] },
        createdAt: doc.updatedAt,
        updatedAt: doc.updatedAt,
      }),
    );
  }
  return items;
}

function parseClosedDecisionsFromKb(
  store: MarkdownStore,
  overviewContent: string,
  overviewUpdatedAt: string,
  startNumber: number,
): LedgerItem[] {
  const closed: LedgerItem[] = [];
  let activeProject = "";
  for (const line of overviewContent.split(/\r?\n/)) {
    if (line.startsWith("## ")) activeProject = "";
    else if (line.startsWith("### ")) {
      activeProject = line.slice(4).replace(/\s*[（(]最近动静.*$/, "").trim();
    } else if (activeProject) {
      const m = /^-\s*已拍板（([^）]+)）[：:]\s*(.+)$/.exec(line.trim());
      if (m) {
        const note = m[2].trim();
        closed.push(
          LedgerItem.parse({
            itemId: hashContent(JSON.stringify(["总览.md:已拍板", activeProject, m[1], note])),
            number: startNumber + closed.length,
            title: note.length > 48 ? note.slice(0, 47) + "…" : note,
            detail: note,
            projectName: activeProject,
            category: "decision",
            decisionStatus: inferRecordedDecisionStatus(note),
            deliveryStatus: "not_started",
            overviewStatus: "closed",
            originAuthor: "user",
            authorEvidence: { verified: true, note: `总览.md · 已拍板（${m[1]}）` },
            sources: [
              {
                threadId: "总览.md",
                role: "overview_md",
                author: "user",
                createdAt: overviewUpdatedAt,
                quote: note.slice(0, 120),
                coverageStatus: "full",
              },
            ],
            decisionBasis: {
              summary: note,
              updatedAt: overviewUpdatedAt,
              sourceThreadId: "总览.md",
              history: [{ at: overviewUpdatedAt, action: "user_confirmed", note, sourceThreadId: "总览.md" }],
            },
            deliveryEvidence: { artifacts: [], rejectionNotes: [], verifiedByUserAt: null },
            createdAt: overviewUpdatedAt,
            updatedAt: overviewUpdatedAt,
          }),
        );
      }
    }
  }

  const cardDocs = store
    .listShelves((p) => /^项目卡-[^/]+\.md$/.test(p), true)
    .flatMap((s) => s.docs);
  for (const entry of cardDocs) {
    try {
      const doc = store.readDoc(entry.relPath);
      const projectName = doc.title || entry.relPath.slice("项目卡-".length, -3);
      let inKeyDecisions = false;
      let keyDecisionLevel = 2;
      let keyDecisionHeadingTitle = "关键决定";
      let inFence = false;
      for (const rawLine of doc.content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (/^(`{3,}|~{3,})/.test(trimmed)) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        const h = /^(#{2,6})\s+(.+?)\s*$/.exec(trimmed);
        if (h) {
          const level = h[1].length;
          if ((level === 2 || level === 3) && PROJECT_CARD_DECISIONS_HEADING_RE.test(h[2])) {
            inKeyDecisions = true;
            keyDecisionLevel = level;
            keyDecisionHeadingTitle = h[2].trim();
          } else if (inKeyDecisions && level <= keyDecisionLevel) {
            inKeyDecisions = false;
          }
          continue;
        }
        if (!inKeyDecisions) continue;
        const b = /^-\s+(.+)$/.exec(rawLine);
        if (!b) continue;
        const text = stripMarkdownInline(b[1]);
        if (!text) continue;
        // Under the five-section heading `## 关键决定与长期约束`, only treat bullets with
        // an explicit date or decision/provenance marker as closed decisions; do not
        // mislabel generic undated long-term constraints as verified deliverables.
        if (keyDecisionHeadingTitle !== "关键决定" && !isExplicitDecisionRecord(text)) continue;
        closed.push(
          LedgerItem.parse({
            itemId: hashContent(JSON.stringify([entry.relPath, text])),
            number: startNumber + closed.length,
            title: text.length > 48 ? text.slice(0, 47) + "…" : text,
            detail: text,
            projectName,
            category: "decision",
            decisionStatus: inferRecordedDecisionStatus(text),
            deliveryStatus: "not_started",
            overviewStatus: "closed",
            originAuthor: "user",
            authorEvidence: { verified: true, note: `${entry.relPath} · ${keyDecisionHeadingTitle}` },
            sources: [
              {
                threadId: entry.relPath,
                role: "user",
                author: "user",
                createdAt: doc.updatedAt,
                quote: text.slice(0, 120),
                coverageStatus: "full",
              },
            ],
            decisionBasis: {
              summary: text,
              updatedAt: doc.updatedAt,
              sourceThreadId: entry.relPath,
              history: [{ at: doc.updatedAt, action: "user_confirmed", note: text, sourceThreadId: entry.relPath }],
            },
            deliveryEvidence: { artifacts: [], rejectionNotes: [], verifiedByUserAt: null },
            createdAt: doc.updatedAt,
            updatedAt: doc.updatedAt,
          }),
        );
        if (closed.length >= 50) return closed;
      }
    } catch {
      /* Ignore unreadable card */
    }
  }
  return closed;
}

export class LedgerStore {
  constructor(
    readonly store: MarkdownStore,
    private dataDir?: string,
  ) {
    // WP-7a (K-2): Never read, create, or rebuild 想法台账.md on construction or runtime.
  }
  syncFromOverviewMarkdown(): OverviewPayload {
    return this.getOverviewPayload();
  }
  resolveOverviewDecisionState(opts?: {
    suppressedInboxIds?: ReadonlySet<string>;
    nowMs?: number;
    localIdentity?: LocalNodeIdentity;
    overviewContent?: string;
    overviewUpdatedAt?: string;
  }): ResolvedEffectiveOverviewTodos {
    const overviewDoc =
      opts?.overviewContent !== undefined
        ? null
        : this.store.readOptional("总览.md") === null
          ? null
          : this.store.readDoc("总览.md");
    const overviewContent = opts?.overviewContent ?? overviewDoc?.content ?? "";
    const overviewUpdatedAt = opts?.overviewUpdatedAt ?? overviewDoc?.updatedAt ?? new Date(0).toISOString();
    const ledgerDoc = readMorningDecisionsLedgerDoc(this.store);
    const decisionReceipts = ledgerDoc.receipts;
    const deferredNotes = ledgerDoc.deferredNotes;
    const canExpandSubs = typeof this.store.listShelves === "function" && typeof this.store.kbDir === "string";
    const latestCompanion = canExpandSubs ? readLatestFinalizedCompanion(this.store) : null;

    const rawCandidates: LedgerItem[] = [];
    for (const entry of parseOverviewAwaitingEntries(overviewContent)) {
      if (rawCandidates.some((d) => d.itemId === entry.decisionId)) continue;
      rawCandidates.push(
        LedgerItem.parse({
          itemId: entry.decisionId,
          number: rawCandidates.length + 1,
          title: entry.cleanText,
          detail: entry.cleanText,
          projectName: entry.projectName,
          category: "awaiting_user",
          decisionStatus: "discussing",
          deliveryStatus: "not_started",
          overviewStatus: "unhandled",
          originAuthor: "user",
          authorEvidence: { verified: true, note: "总览.md · 等他定" },
          sources: [
            {
              threadId: "总览.md",
              role: "overview_md",
              author: "user",
              createdAt: overviewUpdatedAt,
              quote: entry.cleanText,
              coverageStatus: "full",
            },
          ],
          deliveryEvidence: { artifacts: [], rejectionNotes: [] },
          createdAt: overviewUpdatedAt,
          updatedAt: overviewUpdatedAt,
        }),
      );
    }

    return resolveEffectiveOverviewTodos({
      overviewDecisions: withFinalizedAcceptanceTodos(
        rawCandidates,
        latestCompanion,
        decisionReceipts,
        opts?.localIdentity,
      ),
      decisionReceipts,
      deferredNotes,
      suppressedInboxIds: opts?.suppressedInboxIds,
      nowMs: opts?.nowMs,
      isReceiptActiveForTodo: (ledgerItem, receipt, isAcceptance) =>
        isDecisionReceiptActiveForTodo(ledgerItem, receipt, isAcceptance, latestCompanion),
      hasSplitSubQuestions: latestCompanion
        ? (ledgerItem) => {
            const matching = latestCompanion.featuredDecisions.filter((d) => {
              const clause = cleanDecisionClause(d.subQuestionClause ?? "");
              if (!clause) return false;
              return (
                d.overviewDecisionId === ledgerItem.itemId ||
                (d.locator.projectName === ledgerItem.projectName && ledgerItem.title.includes(clause))
              );
            });
            return matching.length >= 2;
          }
        : undefined,
      expandSubQuestions: canExpandSubs
        ? (ledgerItem) =>
            expandOverviewItemWithCompanionSubQuestions(this.store, ledgerItem, {
              latestCompanion,
              allReceipts: decisionReceipts,
            })
        : undefined,
    });
  }
  getOverviewPayload(localIdentity?: LocalNodeIdentity): OverviewPayload {
    const overviewDoc = this.store.readOptional("总览.md") === null ? null : this.store.readDoc("总览.md");
    const overviewContent = overviewDoc?.content ?? "";
    const overviewUpdatedAt = overviewDoc?.updatedAt ?? new Date(0).toISOString();
    const projectCards = cards(overviewContent);
    const { entries: effective } = this.resolveOverviewDecisionState({
      localIdentity,
      overviewContent,
      overviewUpdatedAt,
    });
    const decisions: LedgerItem[] = effective.map((e, idx) => ({
      ...e.ledgerItem,
      number: idx + 1,
    }));

    const pendingIdeas = parseIdeasFromKb(this.store, decisions.length + 1);
    const closedItems = parseClosedDecisionsFromKb(
      this.store,
      overviewContent,
      overviewUpdatedAt,
      decisions.length + pendingIdeas.length + 1,
    );

    const report = this.store.readOptional("体检.md") ?? "";
    const health = sections(report).filter(
      (s) => s.entries.length && ["重复的", "没动的", "过时的"].includes(s.heading),
    );
    return {
      fleetDevices: fleetDevices(this.store, this.dataDir),
      health,
      healthMeta: {
        updatedAt: /^>\s*更新[：:]\s*(\d{4}-\d{2}-\d{2})/m.exec(report)?.[1] ?? null,
        itemCount: health.reduce((n, s) => n + s.entries.length, 0),
      },
      kbSyncStatus: this.store.getSyncStatus(),
      decisions,
      pendingIdeas,
      closedItems,
      projects: projectCards,
      recentActivity: activitySections(this.store.readOptional("最近动态.md") ?? ""),
    };
  }
}
