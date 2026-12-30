import {
  MorningCompanion as MorningCompanionSchema,
  isOverviewMorningDecisionItem,
  type MorningArtifactMutation,
  type MorningCompanion,
  type MorningCompanionDecision,
  type MorningCompanionHighlight,
  type MorningDecisionReceipt,
  type MorningExtraLink,
  type MorningMemoryChange,
  type MorningMissingSource,
  type MorningOpsBriefItem,
  type MorningReport,
  type MorningSourceLocator,
  type OverviewMorningDecisionItem,
} from "../../../../shared/protocol";
import {
  COMPANION_DECISION_CATEGORY_LABELS,
  COMPANION_HIGHLIGHT_SECTION_LABELS,
  extractMorningLeadParagraph,
  fallbackLinesFromMarkdown,
  formatMorningDateDisplay,
  formatShortZhDate,
  getTimeGreeting,
  parseSummaryLines,
  stripBriefMarkdown,
  type MorningHighlight,
  type SummarySection,
} from "./morningTextHelpers";

export {
  CHANGE_CATEGORY_LABELS,
  CHANGE_KIND_LABELS,
  COMPANION_DECISION_CATEGORY_LABELS,
  COMPANION_HIGHLIGHT_SECTION_LABELS,
  MISSING_SOURCE_KIND_LABELS,
  MORNING_DECISION_INTENT_LABELS,
  MORNING_FOLLOWUP_PHASE_LABELS,
  buildBatchPredictedDraft,
  buildBatchPredictionText,
  buildGeneralAskContext,
  buildReadingAskContext,
  buildStageEntryAskContext,
  docDisplayName,
  extractHighRiskErrorReason,
  extractMorningLeadParagraph,
  formatFollowUpDestination,
  formatMorningDateDisplay,
  formatShortZhDate,
  formatThreadDeliveryNote,
  getPreviousIsoDate,
  getTimeGreeting,
  isReceiptResolved,
  localTodayDate,
  parseSummaryLines,
  resolveChangeDisplayText,
  resolveFrontendNodeId,
  resolveTargetProject,
  stripBriefMarkdown,
  type MorningAskContext,
  type MorningHighlight,
  type NodeLikeForProject,
  type SummarySection,
} from "./morningTextHelpers";

export type MorningDecisionSourceMode = "companion" | "markdown_only" | "legacy_overview";

export interface MorningStageEntry {
  num: number;
  decisionId: string;
  tier: "p1" | "p2";
  source: "companion" | "overview_md";
  projectName: string;
  projectCardPath: string | null;
  tagText: string;
  title: string;
  body: string;
  advice: string;
  predictedInstruction: string;
  extraLink: { label: string; path: string } | null;
  evidence: string[];
  artifactMutation?: MorningArtifactMutation;
  decision?: MorningCompanionDecision;
  overviewItem?: OverviewMorningDecisionItem;
}

export interface MorningReadingItem {
  id: string;
  tier: "p3" | "p4";
  sourceKind: "mine" | "radar" | "project";
  sourceLabel: string;
  projectName: string;
  title: string;
  summary: string;
  targetProjects: string[];
  sourceUrl?: string;
  sourceRelPath?: string;
  projectCardPath?: string | null;
  raw?: MorningCompanionHighlight;
}

export interface MorningShelvedEntry {
  id: string;
  decisionId: string;
  source: "shelved" | "companion";
  projectName: string;
  projectCardPath: string | null;
  title: string;
  summary: string;
  inactiveDays: number;
  advice: string;
  predictedInstruction: string;
  locator?: MorningSourceLocator;
}

export type MorningPendingFollowUpItem = NonNullable<MorningReport["pendingFollowUps"]>[number];

export interface AdaptedMorningReport {
  date: string;
  dateDisplay: string;
  shortDateTitle: string;
  weekdaySubtitle: string;
  greeting: string;
  observedAt?: string;
  relPath: string | null;
  companionRelPath: string | null;
  markdownContent: string | null;
  companion: MorningCompanion | null;
  companionMissingFallback: boolean;
  leadSummary: string;
  stageEntries: MorningStageEntry[];
  p1Entries: MorningStageEntry[];
  p2Entries: MorningStageEntry[];
  p3ReadingItems: MorningReadingItem[];
  p4ReadingItems: MorningReadingItem[];
  shelvedItems: MorningShelvedEntry[];
  opsAlerts: MorningOpsBriefItem[];
  missingSources: MorningMissingSource[];
  isQuietDay: boolean;
  featuredDecisions: MorningCompanionDecision[];
  companionHighlights: MorningCompanionHighlight[];
  staleThresholdDays: number;
  pendingFollowUps: MorningPendingFollowUpItem[];
  coverageNote: string | null;
  editorModel: string | null;
  finalizedAt: string | null;
  projectBriefCount: number;
  decisionReceipts: Record<string, MorningDecisionReceipt>;
  artifactMutations: Record<string, MorningArtifactMutation>;
  decisionSourceMode: MorningDecisionSourceMode;
  overviewDecisions: OverviewMorningDecisionItem[];
  legacyLedgerCount: number;
  changes: MorningMemoryChange[];
  summaryLines: string[];
  summarySections: SummarySection[];
  highlights: MorningHighlight[];
  proposals: NonNullable<MorningReport["pendingProposals"]>;
  hasDetails: boolean;
}

function normalizeExtraLink(
  extraLink?: MorningExtraLink,
  artifactRelPath?: string,
): { label: string; path: string } | null {
  if (typeof extraLink === "string" && extraLink.trim()) {
    return { label: "打开关联文件", path: extraLink.trim() };
  }
  if (extraLink && typeof extraLink === "object" && extraLink.path?.trim()) {
    return { label: extraLink.label?.trim() || "打开关联文件", path: extraLink.path.trim() };
  }
  if (artifactRelPath?.trim()) {
    return { label: "查看成品原件", path: artifactRelPath.trim() };
  }
  return null;
}

function collectDecisionEvidence(d: MorningCompanionDecision): string[] {
  const lines: string[] = [];
  if (d.evidence?.length) {
    lines.push(...d.evidence.map((item) => stripBriefMarkdown(item)).filter(Boolean));
  }
  if (d.before?.trim()) lines.push(`之前：${stripBriefMarkdown(d.before)}`);
  if (d.after?.trim()) lines.push(`现在：${stripBriefMarkdown(d.after)}`);
  if (d.blocker?.trim()) lines.push(`卡点：${stripBriefMarkdown(d.blocker)}`);
  if (d.cost?.trim()) lines.push(`代价：${stripBriefMarkdown(d.cost)}`);
  if (d.locator.quoteExcerpt?.trim()) lines.push(`原问摘录：${stripBriefMarkdown(d.locator.quoteExcerpt)}`);
  if (d.locator.subsequentChangesSummary?.trim()) {
    lines.push(`后续变化：${stripBriefMarkdown(d.locator.subsequentChangesSummary)}`);
  }
  if (d.locator.artifactRelPath?.trim()) {
    lines.push(`交付路径：${d.locator.artifactRelPath}${d.locator.artifactVersion ? ` (${d.locator.artifactVersion})` : ""}`);
  }
  if (d.locator.projectCardPath?.trim()) lines.push(`项目卡：${d.locator.projectCardPath}`);
  return Array.from(new Set(lines));
}

function derivePredictedInstruction(d: MorningCompanionDecision): string {
  if (d.predictedInstruction?.trim()) return stripBriefMarkdown(d.predictedInstruction);
  const firstOpt = d.options.find((opt) => opt.resolution !== "rejected" && opt.resolution !== "deferred");
  if (firstOpt?.decisionText?.trim()) return stripBriefMarkdown(firstOpt.decisionText);
  const advice = stripBriefMarkdown(d.advice ?? d.recommendation ?? "");
  if (advice) return advice.replace(/^建议[:：]?\s*/, "按建议处理：");
  if (d.category === "accept_artifact") return "我看过交付物了，先按当前版本推进，细节有问题再单点返工。";
  if (d.category === "authorize_once") return "先只做只读核实，确认清楚风险后再执行。";
  return `同意按「${stripBriefMarkdown(d.title)}」推荐方向推进。`;
}

function inferDecisionTier(
  d: MorningCompanionDecision,
  staleThresholdDays: number,
  referenceMs: number,
): "p1" | "p2" | "p5_shelved" {
  if (d.priorityTier) return d.priorityTier;
  if (d.staleArchived) return "p5_shelved";
  if (d.staleArchived !== false && typeof d.inactiveDays === "number" && d.inactiveDays >= staleThresholdDays) {
    return "p5_shelved";
  }
  if (d.staleArchived !== false && d.updatedAt) {
    const updatedMs = Date.parse(d.updatedAt);
    if (Number.isFinite(updatedMs) && referenceMs - updatedMs > staleThresholdDays * 86_400_000) {
      return "p5_shelved";
    }
  }
  const combined = `${d.title} ${d.summary}`;
  if (d.category === "authorize_once" || /截止|超时|告警|归零|退款|故障|紧急|急事|失效/.test(combined)) {
    return "p2";
  }
  return "p1";
}

function parseCompanion(raw: MorningReport["companion"]): MorningCompanion | null {
  if (!raw) return null;
  const parsed = MorningCompanionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function adaptMorningReport(report: MorningReport, now?: Date): AdaptedMorningReport {
  const companion = parseCompanion(report.companion);
  const artifactMutations = report.artifactMutations ?? {};
  const staleThresholdDays = report.staleThresholdDays ?? 3;
  const parsedFinalized = companion?.finalizedAt ? Date.parse(companion.finalizedAt) : Number.NaN;
  const referenceMs = now ? now.getTime() : Number.isFinite(parsedFinalized) ? parsedFinalized : Date.now();
  const allFeatured = companion?.featuredDecisions ?? [];
  const allHighlights = companion?.highlights ?? [];
  const overviewDecisions = report.pendingDecisions.filter(isOverviewMorningDecisionItem);
  const legacyLedgerCount = report.pendingDecisions.length - overviewDecisions.length;

  const p1Raw: Omit<MorningStageEntry, "num">[] = [];
  const p2Raw: Omit<MorningStageEntry, "num">[] = [];
  const shelvedMap = new Map<string, MorningShelvedEntry>();

  const pushShelved = (item: MorningShelvedEntry) => {
    if (!shelvedMap.has(item.decisionId)) shelvedMap.set(item.decisionId, item);
  };

  for (const s of companion?.shelvedItems ?? []) {
    const decisionId = s.decisionId?.trim() || s.id;
    pushShelved({
      id: s.id,
      decisionId,
      source: "shelved",
      projectName: s.projectName || "搁置事项",
      projectCardPath: s.projectCardPath ?? s.locator?.projectCardPath ?? null,
      title: stripBriefMarkdown(s.title),
      summary: stripBriefMarkdown(s.summary),
      inactiveDays: s.inactiveDays,
      advice: stripBriefMarkdown(s.advice ?? ""),
      predictedInstruction: stripBriefMarkdown(s.predictedInstruction ?? "") || "最近先不管这项，两周内别提醒我。",
      locator: s.locator,
    });
  }

  for (const d of allFeatured) {
    const tier = inferDecisionTier(d, staleThresholdDays, referenceMs);
    const projectName = d.locator.projectName.trim() || "综合事项";
    const advice = stripBriefMarkdown(d.advice ?? d.recommendation ?? "");
    const predicted = derivePredictedInstruction(d);
    if (tier === "p5_shelved") {
      pushShelved({
        id: d.decisionId,
        decisionId: d.decisionId,
        source: "companion",
        projectName,
        projectCardPath: d.locator.projectCardPath ?? null,
        title: stripBriefMarkdown(d.title),
        summary: stripBriefMarkdown(d.summary),
        inactiveDays: d.inactiveDays ?? staleThresholdDays,
        advice,
        predictedInstruction: d.predictedInstruction?.trim()
          ? stripBriefMarkdown(d.predictedInstruction)
          : "最近先不管这项，两周内别提醒我。",
        locator: d.locator,
      });
      continue;
    }
    const catLabel = COMPANION_DECISION_CATEGORY_LABELS[d.category] ?? "待处理";
    const entry: Omit<MorningStageEntry, "num"> = {
      decisionId: d.decisionId,
      tier,
      source: "companion",
      projectName,
      projectCardPath: d.locator.projectCardPath ?? null,
      tagText: `${projectName} · ${catLabel}`,
      title: stripBriefMarkdown(d.title),
      body: stripBriefMarkdown(d.summary),
      advice,
      predictedInstruction: predicted,
      extraLink: normalizeExtraLink(d.extraLink, d.locator.artifactRelPath),
      evidence: collectDecisionEvidence(d),
      artifactMutation: artifactMutations[d.decisionId],
      decision: d,
    };
    if (tier === "p1") p1Raw.push(entry);
    else p2Raw.push(entry);
  }

  const markdownContent = typeof report.markdownContent === "string" ? report.markdownContent : null;
  const companionMissingFallback = !companion && overviewDecisions.length > 0;
  if (companionMissingFallback) {
    for (const ov of overviewDecisions) {
      const cleanText = stripBriefMarkdown(ov.text);
      const projectName = ov.projectName.trim() || "总览待定";
      p1Raw.push({
        decisionId: ov.decisionId,
        tier: "p1",
        source: "overview_md",
        projectName,
        projectCardPath: ov.projectCardPath ?? ov.relPath,
        tagText: `${projectName} · 总览待定`,
        title: cleanText.length > 56 ? `${cleanText.slice(0, 55)}…` : cleanText,
        body: cleanText,
        advice: "可直接在下方批一句推进意见，或说明暂缓安排。",
        predictedInstruction: `按当前方案继续推进「${projectName}」这项安排。`,
        extraLink: ov.projectCardPath ? { label: "打开项目卡", path: ov.projectCardPath } : null,
        evidence: [`来源：${ov.relPath}`],
        artifactMutation: artifactMutations[ov.decisionId],
        overviewItem: ov,
      });
    }
  }

  const stageEntries: MorningStageEntry[] = [...p1Raw, ...p2Raw].map((item, idx) => ({ ...item, num: idx + 1 }));
  const p1Entries = stageEntries.filter((e) => e.tier === "p1");
  const p2Entries = stageEntries.filter((e) => e.tier === "p2");

  const p3ReadingItems: MorningReadingItem[] = [];
  const p4ReadingItems: MorningReadingItem[] = [];
  for (const hl of allHighlights) {
    const inferredKind: "mine" | "radar" | "project" =
      hl.sourceKind ??
      (hl.section === "content_topic" ? "mine" : hl.section === "opportunity" ? "radar" : "project");
    const isP3 = inferredKind === "mine" || inferredKind === "radar";
    const sourceLabel =
      inferredKind === "mine"
        ? "个人想法"
        : inferredKind === "radar"
          ? "雷达机会"
          : hl.locator?.projectName?.trim() || COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section] || "项目动态";
    const item: MorningReadingItem = {
      id: hl.id,
      tier: isP3 ? "p3" : "p4",
      sourceKind: inferredKind,
      sourceLabel,
      projectName: hl.locator?.projectName?.trim() || sourceLabel,
      title: stripBriefMarkdown(hl.title),
      summary: stripBriefMarkdown(hl.summary),
      targetProjects: hl.targetProjects?.filter(Boolean) ?? (hl.locator?.projectName ? [hl.locator.projectName] : []),
      sourceUrl: hl.sourceUrl,
      sourceRelPath: hl.sourceRelPath ?? hl.locator?.projectCardPath ?? undefined,
      projectCardPath: hl.locator?.projectCardPath,
      raw: hl,
    };
    if (isP3) p3ReadingItems.push(item);
    else p4ReadingItems.push(item);
  }

  const effectiveSummaryLines =
    report.summaryLines.length > 0 ? report.summaryLines : markdownContent ? fallbackLinesFromMarkdown(markdownContent) : [];
  const { sections, highlights } = parseSummaryLines(effectiveSummaryLines);
  const { shortDateTitle, weekdaySubtitle } = formatShortZhDate(report.date);
  const fallbackLead = extractMorningLeadParagraph({ markdownContent, summaryLines: effectiveSummaryLines, highlights });
  const leadSummary = stripBriefMarkdown(companion?.leadSummary ?? "") || fallbackLead;
  const extended = report as MorningReport & { observedAt?: string; generatedAt?: string };

  return {
    date: report.date,
    dateDisplay: formatMorningDateDisplay(report.date),
    shortDateTitle,
    weekdaySubtitle,
    greeting: getTimeGreeting(now),
    observedAt: extended.observedAt ?? extended.generatedAt,
    relPath: report.relPath,
    companionRelPath: report.companionRelPath ?? null,
    markdownContent,
    companion,
    companionMissingFallback,
    leadSummary,
    stageEntries,
    p1Entries,
    p2Entries,
    p3ReadingItems,
    p4ReadingItems,
    shelvedItems: [...shelvedMap.values()],
    opsAlerts: companion?.opsAlerts ?? [],
    missingSources: companion?.missingSources ?? [],
    isQuietDay: p1Entries.length === 0 && p2Entries.length === 0,
    featuredDecisions: allFeatured,
    companionHighlights: allHighlights,
    staleThresholdDays,
    pendingFollowUps: report.pendingFollowUps ?? [],
    coverageNote: companion?.coverageNote ?? null,
    editorModel: companion?.editorModel ?? null,
    finalizedAt: companion?.finalizedAt ?? null,
    projectBriefCount: companion?.projectBriefCount ?? 0,
    decisionReceipts: report.decisionReceipts ?? {},
    artifactMutations,
    decisionSourceMode: companion ? "companion" : companionMissingFallback ? "legacy_overview" : "markdown_only",
    overviewDecisions,
    legacyLedgerCount,
    changes: report.changes,
    summaryLines: effectiveSummaryLines,
    summarySections: sections,
    highlights,
    proposals: report.pendingProposals ?? [],
    hasDetails:
      report.changes.length > 0 ||
      effectiveSummaryLines.length > 0 ||
      Boolean(companion && (companion.featuredDecisions.length > 0 || companion.highlights.length > 0)),
  };
}
