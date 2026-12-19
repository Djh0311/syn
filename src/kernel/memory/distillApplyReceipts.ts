import { createHash } from "node:crypto";
import {
  DistillBacktrackThread,
  DistillDigestResponse,
  DistillMaterialItem,
  DistillResult,
  DistillSuggestedTarget,
  type DistillMaterialKind,
  type ProjectRecord,
  type ResolveDistillItemRequest,
  type ThreadRecord,
} from "../../shared/protocol";
import { httpError } from "../db";
import { localDay } from "./ledger";
import type { MarkdownStore } from "./markdownStore";
import { DISTILL_RECEIPT_MARKER, assessDistillRisk } from "./distillApplyMarkdown";

const STATUS_BADGES: Record<DistillMaterialItem["resolution"]["status"], string> = {
  auto_applied: "已自动沉淀",
  pending_confirmation: "待确认",
  confirmed: "已确认",
  ignored: "已忽略",
  legacy: "旧格式",
};

function renderTargetSummary(target: DistillSuggestedTarget): string {
  if (target.kind === "kb") {
    return target.section ? `${target.relPath}#${target.section}` : target.relPath;
  }
  if (target.kind === "workflow") {
    return `${target.docPath} → ${target.workflowTitle}（${target.action}）`;
  }
  return `${target.subKind === "tool" ? "工具" : "远端服务"}:${target.name}@${target.machine}`;
}

/** Render human-readable v2 distill item sections grouped by kind. */
export function renderV2DistillSections(items: DistillMaterialItem[]): string[] {
  const groups: Array<{ kind: DistillMaterialKind; heading: string }> = [
    { kind: "kb", heading: "知识库沉淀" },
    { kind: "workflow", heading: "工作流沉淀" },
    { kind: "tool_or_service", heading: "工具与远端服务候选" },
  ];
  const out: string[] = [];
  for (const group of groups) {
    const rows = items.filter((item) => item.kind === group.kind);
    if (!rows.length) continue;
    out.push(`## ${group.heading}`);
    for (const item of rows) {
      const badge = STATUS_BADGES[item.resolution.status] ?? item.resolution.status;
      const targetText = renderTargetSummary(item.resolution.appliedTarget ?? item.suggestedTarget);
      out.push(
        `- [${badge}] **${item.title}**（\`${item.itemId}\` · 置信度：${item.confidence} · 目标：\`${targetText}\`）：${item.detail}`,
      );
    }
  }
  return out;
}

function buildDistillItemsSummary(items: DistillMaterialItem[], fallbackSummary?: string): string {
  const parts = items.map((it) => {
    const tag = STATUS_BADGES[it.resolution.status] ?? it.resolution.status;
    return `${tag}：${it.title}`;
  });
  return [...new Set(parts)].join("；") || fallbackSummary || "未提取到新事项";
}

function replaceSummarySection(markdown: string, nextSummary: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const idx = lines.findIndex((line) => /^##\s+摘要\s*$/.test(line));
  if (idx < 0) return markdown;
  let bodyStart = idx + 1;
  while (bodyStart < lines.length && !lines[bodyStart].trim()) bodyStart++;
  let bodyEnd = bodyStart;
  while (bodyEnd < lines.length && lines[bodyEnd].trim() && !/^##?\s+\S/.test(lines[bodyEnd])) {
    bodyEnd++;
  }
  if (bodyStart >= lines.length || /^##?\s+\S/.test(lines[bodyStart])) {
    lines.splice(idx + 1, 0, "", nextSummary);
  } else {
    lines.splice(bodyStart, bodyEnd - bodyStart, nextSummary);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Update a distill Markdown document's summary, rendered groups, and JSON receipt items. */
export function updateDistillDocWithItems(docContent: string, items: DistillMaterialItem[]): string {
  const markerAt = docContent.lastIndexOf(DISTILL_RECEIPT_MARKER);
  if (markerAt < 0) {
    throw httpError(500, "沉淀文档缺少程序清单 JSON Receipt");
  }
  const rawReceipt = docContent
    .slice(markerAt + DISTILL_RECEIPT_MARKER.length)
    .trimEnd()
    .replace(/\n```$/, "");
  const parsedReceipt = JSON.parse(rawReceipt) as Record<string, unknown>;
  const nextSummary = buildDistillItemsSummary(
    items,
    typeof parsedReceipt.summary === "string" ? parsedReceipt.summary : undefined,
  );
  parsedReceipt.items = items;
  parsedReceipt.summary = nextSummary;

  const head = docContent.slice(0, markerAt).trimEnd();
  const groupMarkerMatch = /\n## (?:知识库沉淀|工作流沉淀|工具与远端服务候选)\n/.exec(head);
  const rawPrefixBeforeGroups = groupMarkerMatch ? head.slice(0, groupMarkerMatch.index).trimEnd() : head;
  const prefixBeforeGroups = replaceSummarySection(rawPrefixBeforeGroups, nextSummary).trimEnd();
  const renderedGroups = renderV2DistillSections(items);
  const nextBody = renderedGroups.length
    ? `${prefixBeforeGroups}\n\n${renderedGroups.join("\n\n")}`
    : prefixBeforeGroups;

  return `${nextBody}\n\n${DISTILL_RECEIPT_MARKER}${JSON.stringify(parsedReceipt, null, 2)}\n\`\`\`\n`;
}

export interface LocatedDistillItem {
  doc: { fileName: string; relPath: string; updatedAt: string; content: string };
  items: DistillMaterialItem[];
  index: number;
  item: DistillMaterialItem;
}

/** Compare two located distill items to determine which record is newer. */
export function isMoreRecentLocatedItem(cand: LocatedDistillItem, cur: LocatedDistillItem): boolean {
  const candTs = Date.parse(cand.item.resolution.updatedAt || cand.doc.updatedAt) || 0;
  const curTs = Date.parse(cur.item.resolution.updatedAt || cur.doc.updatedAt) || 0;
  if (candTs !== curTs) return candTs > curTs;
  const cmpIso = cand.item.resolution.updatedAt.localeCompare(cur.item.resolution.updatedAt);
  if (cmpIso !== 0) return cmpIso > 0;
  const candDocTs = Date.parse(cand.doc.updatedAt) || 0;
  const curDocTs = Date.parse(cur.doc.updatedAt) || 0;
  if (candDocTs !== curDocTs) return candDocTs > curDocTs;
  const cmpRel = cand.doc.relPath.localeCompare(cur.doc.relPath);
  if (cmpRel !== 0) return cmpRel > 0;
  return cur.item.resolution.status === "pending_confirmation" && cand.item.resolution.status !== "pending_confirmation";
}

/** Find all occurrences of a distill item ID across local distill documents. */
export function findAllLocalDistillItems(itemId: string, store: MarkdownStore): LocatedDistillItem[] {
  const matches: LocatedDistillItem[] = [];
  const docs = store.listDistillDocs().filter((d) => !d.relPath.startsWith("沉淀/"));
  for (const doc of docs) {
    const markerAt = doc.content.lastIndexOf(DISTILL_RECEIPT_MARKER);
    if (markerAt < 0) continue;
    const raw = doc.content
      .slice(markerAt + DISTILL_RECEIPT_MARKER.length)
      .trimEnd()
      .replace(/\n```$/, "");
    let parsed: { items?: unknown };
    try {
      parsed = JSON.parse(raw) as { items?: unknown };
    } catch {
      continue;
    }
    if (!Array.isArray(parsed.items)) continue;
    const validated: DistillMaterialItem[] = [];
    for (const entry of parsed.items) {
      const res = DistillMaterialItem.safeParse(entry);
      if (res.success) validated.push(res.data);
    }
    const index = validated.findIndex((it) => it.itemId === itemId);
    if (index >= 0) {
      matches.push({
        doc,
        items: validated,
        index,
        item: { ...validated[index], docRelPath: doc.relPath },
      });
    }
  }
  return matches;
}

/** Find the most recent occurrence of a distill item ID in local distill documents. */
export function findDistillItem(itemId: string, store: MarkdownStore): LocatedDistillItem | null {
  const matches = findAllLocalDistillItems(itemId, store);
  if (!matches.length) return null;
  let best = matches[0];
  for (let i = 1; i < matches.length; i++) {
    if (isMoreRecentLocatedItem(matches[i], best)) {
      best = matches[i];
    }
  }
  return best;
}

/** Propagate a resolved item state across any duplicate local distill docs containing the same itemId. */
export function syncResolvedItemAcrossDocs(
  matches: LocatedDistillItem[],
  primaryDocRelPath: string,
  updatedItem: DistillMaterialItem,
  store: MarkdownStore,
) {
  for (const match of matches) {
    if (match.doc.relPath === primaryDocRelPath) continue;
    const syncedItem: DistillMaterialItem = {
      ...match.item,
      docRelPath: match.doc.relPath,
      proposedContent: updatedItem.proposedContent,
      suggestedTarget: updatedItem.suggestedTarget,
      needsConfirmation: updatedItem.needsConfirmation,
      resolution: { ...updatedItem.resolution },
    };
    const nextItems = [...match.items];
    nextItems[match.index] = syncedItem;
    const nextContent = updateDistillDocWithItems(match.doc.content, nextItems);
    store.saveLocalDistillDoc(match.doc.fileName, nextContent);
  }
}

export interface DistillResolveGavelDecision {
  requiresGavel: boolean;
  reason?: string;
  targetPath?: string;
  targetRelPath?: string;
  contentHash?: string;
  targetBinding?: Record<string, unknown>;
}

/** Check whether resolving a distill item requires gavel approval before applying. */
export function needsDistillResolveGavel(
  itemId: string,
  req: ResolveDistillItemRequest,
  store: MarkdownStore,
): DistillResolveGavelDecision {
  if (req.action !== "confirm") return { requiresGavel: false };
  const located = findDistillItem(itemId, store);
  if (!located) return { requiresGavel: false };
  const effectiveTarget = req.targetOverride ?? located.item.suggestedTarget;
  const effectiveContent = (req.proposedContent ?? located.item.proposedContent).trim();
  const risk = assessDistillRisk(
    {
      ...located.item,
      suggestedTarget: effectiveTarget,
      proposedContent: effectiveContent,
    },
    store,
  );
  if (!risk.requiresGavel) return { requiresGavel: false };
  const targetRelPath =
    risk.targetPath ??
    (effectiveTarget.kind === "kb"
      ? effectiveTarget.relPath
      : effectiveTarget.kind === "workflow"
        ? effectiveTarget.docPath || `工作流/${effectiveTarget.workflowTitle}.md`
        : effectiveTarget.kbMirrorPath);
  const contentPayload =
    effectiveTarget.kind === "tool_or_service" && effectiveTarget.kbMirrorPath
      ? `${effectiveContent}\n--mirror--\n- [${effectiveTarget.subKind === "tool" ? "工具" : "远端服务"}] ${effectiveTarget.name}（${effectiveTarget.machine}）：${located.item.detail}`
      : effectiveContent;
  const contentHash = createHash("sha256").update(contentPayload, "utf8").digest("hex");
  const targetBinding: Record<string, unknown> =
    effectiveTarget.kind === "kb"
      ? {
          kind: "kb",
          relPath: targetRelPath ?? effectiveTarget.relPath,
          section: effectiveTarget.section ?? null,
          mode: effectiveTarget.mode,
        }
      : effectiveTarget.kind === "workflow"
        ? {
            kind: "workflow",
            docPath: targetRelPath ?? effectiveTarget.docPath,
            action: effectiveTarget.action,
            workflowTitle: effectiveTarget.workflowTitle,
            workflowId: effectiveTarget.workflowId ?? null,
          }
        : {
            kind: "tool_or_service",
            kbMirrorPath: targetRelPath ?? effectiveTarget.kbMirrorPath ?? null,
            subKind: effectiveTarget.subKind,
            name: effectiveTarget.name,
            machine: effectiveTarget.machine,
          };
  return {
    requiresGavel: true,
    reason: risk.reason,
    ...(risk.targetPath ? { targetPath: risk.targetPath } : {}),
    ...(targetRelPath ? { targetRelPath } : {}),
    contentHash,
    targetBinding,
  };
}

function parseRawReceipt(content: string): {
  parsed?: DistillResult;
  rawItems?: unknown[];
  rawInputs?: unknown[];
} {
  const at = content.lastIndexOf(DISTILL_RECEIPT_MARKER);
  if (at < 0) return {};
  const raw = content
    .slice(at + DISTILL_RECEIPT_MARKER.length)
    .trimEnd()
    .replace(/\n```$/, "");
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const rawItems = Array.isArray(obj.items) ? obj.items : undefined;
    const rawInputs = Array.isArray(obj.inputs) ? obj.inputs : undefined;
    const checked = DistillResult.safeParse(obj);
    if (checked.success) {
      return { parsed: checked.data, rawItems, rawInputs };
    }
    const stripped = { ...obj };
    delete stripped.items;
    const fallback = DistillResult.safeParse(stripped);
    return {
      ...(fallback.success ? { parsed: fallback.data } : {}),
      rawItems,
      rawInputs,
    };
  } catch {
    return {};
  }
}

/** Build the daily or range distill digest including counts, items, and backtrack threads. */
export function buildDistillDigest(params: {
  date?: string;
  since?: string;
  store: MarkdownStore;
  threads: ThreadRecord[];
  projects: ProjectRecord[];
}): DistillDigestResponse {
  const targetDay = params.date ?? localDay(new Date());
  const inWindow = (dayStr: string) =>
    params.since ? dayStr >= params.since && (!params.date || dayStr <= params.date) : dayStr === targetDay;

  const docs = params.store.listDistillDocs();
  const projectMap = new Map(params.projects.map((p) => [p.projectId, p.name]));

  const receiptByThreadId = new Map<
    string,
    { day: string; relPath: string; parsed?: DistillResult; rawItems?: unknown[]; rawInputs?: unknown[] }
  >();
  const itemsById = new Map<string, DistillMaterialItem>();

  for (const doc of docs) {
    const dayMatch = /^(\d{4}-\d{2}-\d{2})-/.exec(doc.fileName);
    const docDay = dayMatch?.[1] ?? "";
    const rawReceipt = parseRawReceipt(doc.content);
    const threadId = rawReceipt.parsed?.threadId;
    if (threadId) {
      const prev = receiptByThreadId.get(threadId);
      const docIsLocal = !doc.relPath.startsWith("沉淀/");
      const prevIsLocal = prev ? !prev.relPath.startsWith("沉淀/") : false;
      const docTime =
        Date.parse(rawReceipt.parsed?.facts.lastActivityAt ?? rawReceipt.parsed?.facts.endedAt ?? doc.updatedAt) || 0;
      const prevTime = prev
        ? Date.parse(prev.parsed?.facts.lastActivityAt ?? prev.parsed?.facts.endedAt ?? "") || 0
        : -1;
      if (
        !prev ||
        (docIsLocal && !prevIsLocal) ||
        (docIsLocal === prevIsLocal && (docDay > prev.day || (docDay === prev.day && docTime > prevTime)))
      ) {
        receiptByThreadId.set(threadId, { day: docDay, relPath: doc.relPath, ...rawReceipt });
      }
    }

    if (!docDay || !inWindow(docDay) || !rawReceipt.rawItems) continue;
    for (const entry of rawReceipt.rawItems) {
      const checked = DistillMaterialItem.safeParse(entry);
      if (!checked.success) continue;
      const item: DistillMaterialItem = { ...checked.data, docRelPath: doc.relPath };
      const existing = itemsById.get(item.itemId);
      const existingTs = existing ? Date.parse(existing.resolution.updatedAt) || 0 : -1;
      const nextTs = Date.parse(item.resolution.updatedAt) || 0;
      if (!existing || nextTs > existingTs) {
        itemsById.set(item.itemId, item);
      }
    }
  }

  const items = [...itemsById.values()].sort(
    (a, b) => (Date.parse(b.resolution.updatedAt) || 0) - (Date.parse(a.resolution.updatedAt) || 0),
  );

  const counts = {
    total: items.length,
    kb: items.filter((i) => i.kind === "kb").length,
    workflow: items.filter((i) => i.kind === "workflow").length,
    tool_or_service: items.filter((i) => i.kind === "tool_or_service").length,
    autoApplied: items.filter((i) => i.resolution.status === "auto_applied").length,
    pendingConfirmation: items.filter((i) => i.resolution.status === "pending_confirmation").length,
    confirmed: items.filter((i) => i.resolution.status === "confirmed").length,
    ignored: items.filter((i) => i.resolution.status === "ignored").length,
  };

  const backtrackThreads: DistillBacktrackThread[] = [];
  for (const thread of params.threads) {
    if (thread.originKind === "room" || thread.botId === "archive-distiller" || thread.botId === "daily-summarizer") continue;
    const threadDay = localDay(new Date(thread.lastActivityAt));
    if (!inWindow(threadDay)) continue;

    const receiptEntry = receiptByThreadId.get(thread.threadId);
    const reasons: DistillBacktrackThread["reasons"] = [];

    if (!receiptEntry?.parsed) {
      reasons.push("missing_receipt");
    } else {
      const receipt = receiptEntry.parsed;
      const receiptTime = Date.parse(receipt.facts.lastActivityAt ?? receipt.facts.endedAt);
      const threadTime = Date.parse(thread.lastActivityAt);
      if (Number.isFinite(threadTime) && (!Number.isFinite(receiptTime) || threadTime > receiptTime)) {
        reasons.push("stale_receipt");
      }
      if (receipt.coverageStatus === "UNKNOWN") {
        reasons.push("unknown_coverage");
      }
      if ((receipt.coverage.failedSegments?.length ?? 0) > 0) {
        reasons.push("failed_segments");
      }
      const hasMissingEvidenceInItems =
        Array.isArray(receiptEntry.rawItems) &&
        receiptEntry.rawItems.some((raw) => {
          const obj = raw as { evidence?: { anchors?: unknown[]; sourceItemIds?: unknown[] } } | null;
          return !obj?.evidence?.anchors?.length || !obj?.evidence?.sourceItemIds?.length;
        });
      const hasMissingEvidenceInInputs =
        Array.isArray(receiptEntry.rawInputs) &&
        receiptEntry.rawInputs.some((raw) => {
          const obj = raw as { sources?: unknown[] } | null;
          return !obj?.sources?.length;
        });
      if (hasMissingEvidenceInItems || hasMissingEvidenceInInputs) {
        reasons.push("insufficient_evidence");
      }
    }

    if (reasons.length > 0) {
      backtrackThreads.push({
        threadId: thread.threadId,
        projectId: thread.projectId,
        projectName: projectMap.get(thread.projectId) ?? receiptEntry?.parsed?.facts.projectName,
        title: thread.title,
        lastActivityAt: thread.lastActivityAt,
        reasons,
      });
    }
  }

  return DistillDigestResponse.parse({
    date: targetDay,
    ...(params.since ? { since: params.since } : {}),
    generatedAt: new Date().toISOString(),
    counts,
    items,
    backtrackThreads,
  });
}
