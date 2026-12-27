import {
  MorningCompanion as MorningCompanionSchema,
  isOverviewMorningDecisionItem,
  type MorningArtifactMutation,
  type MorningCompanion,
  type MorningCompanionDecision,
  type MorningCompanionHighlight,
  type MorningDecisionFollowUp,
  type MorningDecisionIntent,
  type MorningDecisionOption,
  type MorningDecisionReceipt,
  type MorningMemoryChange,
  type MorningMissingSource,
  type MorningReport,
  type MorningThreadDeliveryReceipt,
  type OverviewMorningDecisionItem,
} from "../../../../shared/protocol";

import { formatMorningCardDetails } from "./morningCardContent";

const DECISION_MUTATIONS = new WeakMap<MorningCompanionDecision, MorningArtifactMutation>();

export function getDecisionArtifactMutation(decision: MorningCompanionDecision): MorningArtifactMutation | undefined {
  return DECISION_MUTATIONS.get(decision);
}

export type MorningViewId = "overview" | "projects" | "intel";
export type MorningDecisionSourceMode = "companion" | "markdown_only" | "legacy_overview";

export const MORNING_VIEW_ORDER: readonly MorningViewId[] = [
  "overview",
  "projects",
  "intel",
];

export const CHANGE_CATEGORY_LABELS: Record<MorningMemoryChange["category"], string> = {
  whoami: "我是谁",
  lesson: "教训",
  workflow: "工作流",
  idea: "我的想法",
  key_decision: "项目卡关键决定",
};

export const CHANGE_KIND_LABELS: Record<MorningMemoryChange["kind"], string> = {
  added: "新增",
  modified: "修改",
  removed: "删除",
};

export const COMPANION_DECISION_CATEGORY_LABELS: Record<MorningCompanionDecision["category"], string> = {
  direction: "方向选择",
  authorize_once: "单次授权",
  answer_question: "原问待答",
  accept_artifact: "成品验收",
};

export const COMPANION_HIGHLIGHT_SECTION_LABELS: Record<MorningCompanionHighlight["section"], string> = {
  change: "重要变化",
  achievement: "值得看的成果",
  opportunity: "新机会",
  content_topic: "内容选题",
  attention: "需留意",
  risk: "风险提示",
};

export const MISSING_SOURCE_KIND_LABELS: Record<MorningMissingSource["sourceKind"], string> = {
  project_assistant: "项目助手",
  remote_node: "跨端机器",
  radar: "情报雷达",
  clips: "个人剪藏",
  rooms: "独立讨论组",
  ops: "设备与服务",
};

export const MORNING_DECISION_INTENT_LABELS: Record<MorningDecisionIntent, string> = {
  record: "仅记档",
  continue: "继续做",
  rework: "退回修改",
};

export const MORNING_FOLLOWUP_PHASE_LABELS: Record<MorningDecisionFollowUp["phase"], string> = {
  recorded: "已记档",
  assessing: "确认去向中",
  awaiting_confirmation: "开工前等你确认",
  ready: "准备继续",
  dispatched: "已派工",
  blocked: "已记档 · 未派工",
  pending_sync: "待同步确认",
};

export function formatFollowUpDestination(
  followUp?: MorningDecisionFollowUp,
  projectName?: string,
): string | null {
  if (!followUp) return null;
  const proj = projectName?.trim() || "该项目";
  switch (followUp.phase) {
    case "recorded":
      return "已记档，不派工";
    case "dispatched":
      if (followUp.target?.mode === "waiting_thread") return "已回复原问题继续";
      if (followUp.target?.mode === "assistant_handoff") return `已交给 ${proj} 项目助手处理`;
      return "已派工继续处理";
    case "blocked": {
      const reason = followUp.blockedReason?.trim() ?? "";
      if (/(?:原等待会话|原对话|会话|对话).*归档/i.test(reason) || /\b(?:thread|session)\b.*archived/i.test(reason)) {
        return "原对话已归档，仅记档未唤醒";
      }
      if (/项目助手.*归档/.test(reason)) {
        return reason;
      }
      if (/项目.*归档/.test(reason) || /\bproject\b.*archived/i.test(reason)) {
        return "项目已归档，仅记档未唤醒";
      }
      return reason || "暂无法派工，仅已记档";
    }
    case "pending_sync":
      return "决定已暂存，等待同步确认";
    case "awaiting_confirmation":
      return "开工前等你确认，确认后立即继续";
    case "ready":
      return followUp.target?.mode === "waiting_thread"
        ? "待回复原问题继续"
        : `待交给 ${proj} 项目助手处理`;
    case "assessing":
      return "正在确认承接去向…";
    default:
      return null;
  }
}

export type MorningPendingFollowUpItem = NonNullable<MorningReport["pendingFollowUps"]>[number];

export interface MorningTopProjectGroup {
  groupId: string;
  title: string;
  isOtherBucket: boolean;
  projectNames: string[];
  decisions: MorningCompanionDecision[];
  highlights: MorningCompanionHighlight[];
}

export interface SummarySection {
  heading: string;
  items: string[];
}

export interface MorningHighlight {
  index: number;
  text: string;
  section?: string;
}

export interface MorningProjectGroup {
  id: string;
  name: string;
  relPath: string | null;
  changes: MorningMemoryChange[];
  decisions: OverviewMorningDecisionItem[];
  featuredDecisions: MorningCompanionDecision[];
  companionHighlights: MorningCompanionHighlight[];
  categories: MorningMemoryChange["category"][];
}

export interface MorningAskContext {
  key: string;
  label: string;
  title: string;
  relPath: string;
  content: string;
}

export interface AdaptedMorningReport {
  date: string;
  dateDisplay: string;
  greeting: string;
  observedAt?: string;
  relPath: string | null;
  companionRelPath: string | null;
  markdownContent: string | null;
  companion: MorningCompanion | null;
  featuredDecisions: MorningCompanionDecision[];
  companionHighlights: MorningCompanionHighlight[];
  topProjectGroups: MorningTopProjectGroup[];
  staleDecisions: MorningCompanionDecision[];
  staleHighlights: MorningCompanionHighlight[];
  staleThresholdDays: number;
  pendingFollowUps: MorningPendingFollowUpItem[];
  missingSources: MorningMissingSource[];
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
  projects: MorningProjectGroup[];
  proposals: NonNullable<MorningReport["pendingProposals"]>;
  hasDetails: boolean;
}

const WEEKDAYS_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export function formatMorningDateDisplay(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day);
  if (Number.isNaN(d.getTime())) return isoDate;
  return `${year} 年 ${month} 月 ${day} 日 · ${WEEKDAYS_ZH[d.getDay()] ?? ""}`;
}

export function getTimeGreeting(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "早安";
  if (hour >= 12 && hour < 18) return "午安";
  return "晚上好";
}

function stripBulletPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*+•]|(?:\d{1,2}[.)、]))\s+/, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .trim();
}

function extractSectionHeading(raw: string): { title: string; level: number } | null {
  const trimmed = raw.trim();
  const mdHeading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
  if (mdHeading) {
    return {
      title: mdHeading[2].replace(/\*\*(.*?)\*\*/g, "$1").trim(),
      level: mdHeading[1].length,
    };
  }
  const bracketHeading = /^【([^】]{1,48})】\s*$/.exec(trimmed);
  if (bracketHeading) return { title: bracketHeading[1].trim(), level: 2 };
  const boldHeading = /^\*\*([^*]{1,48})\*\*[:：]?\s*$/.exec(trimmed);
  if (boldHeading) return { title: boldHeading[1].trim(), level: 2 };
  return null;
}

function fallbackLinesFromMarkdown(markdownContent: string): string[] {
  const rawLines = markdownContent.split(/\r?\n/);
  const result: string[] = [];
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
    if (!trimmed || /^#\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
    result.push(trimmed);
  }
  return result;
}

export function parseSummaryLines(lines: readonly string[]): {
  sections: SummarySection[];
  highlights: MorningHighlight[];
} {
  const sections: SummarySection[] = [];
  const highlights: MorningHighlight[] = [];
  let current: SummarySection | null = null;
  let activeH2Title = "";

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const heading = extractSectionHeading(trimmed);
    if (heading) {
      let label = heading.title;
      if (heading.level <= 2) {
        activeH2Title = heading.title;
      } else if (activeH2Title && heading.title !== activeH2Title) {
        label = `${activeH2Title} · ${heading.title}`;
      }
      current = { heading: label, items: [] };
      sections.push(current);
      continue;
    }
    const clean = stripBulletPrefix(trimmed);
    if (!clean) continue;
    if (!current) {
      current = { heading: "今日要点", items: [] };
      sections.push(current);
    }
    current.items.push(clean);
    highlights.push({
      index: highlights.length + 1,
      text: clean,
      section: current.heading !== "今日要点" ? current.heading : undefined,
    });
  }

  return {
    sections: sections.filter((s) => s.items.length > 0),
    highlights,
  };
}

export function docDisplayName(relPath: string): string {
  const fileName = relPath.replace(/\\/g, "/").split("/").pop() ?? relPath;
  const base = fileName.replace(/\.md$/i, "");
  return base.startsWith("项目卡-") ? base.slice("项目卡-".length) || base : base;
}

export function buildProjectGroups(
  changes: readonly MorningMemoryChange[],
  decisions: readonly OverviewMorningDecisionItem[],
  companion: MorningCompanion | null = null,
): MorningProjectGroup[] {
  const map = new Map<string, MorningProjectGroup>();

  const ensureGroup = (key: string, name: string, relPath: string | null): MorningProjectGroup => {
    const existing = map.get(key);
    if (existing) {
      if (!existing.relPath && relPath) existing.relPath = relPath;
      return existing;
    }
    const created: MorningProjectGroup = {
      id: key,
      name,
      relPath,
      changes: [],
      decisions: [],
      featuredDecisions: [],
      companionHighlights: [],
      categories: [],
    };
    map.set(key, created);
    return created;
  };

  for (const item of companion?.featuredDecisions ?? []) {
    const name = item.locator.projectName.trim() || "未命名项目";
    const key = `proj:${name.toLowerCase()}`;
    const group = ensureGroup(key, name, item.locator.projectCardPath ?? null);
    group.featuredDecisions.push(item);
  }

  for (const hl of companion?.highlights ?? []) {
    const name = hl.locator?.projectName?.trim();
    if (!name) continue;
    const key = `proj:${name.toLowerCase()}`;
    const group = ensureGroup(key, name, hl.locator?.projectCardPath ?? null);
    group.companionHighlights.push(hl);
  }

  for (const item of decisions) {
    const name = item.projectName.trim() || "未命名项目";
    const key = `proj:${name.toLowerCase()}`;
    const group = ensureGroup(key, name, item.projectCardPath ?? item.relPath);
    group.decisions.push(item);
  }

  for (const ch of changes) {
    const name = docDisplayName(ch.relPath);
    const projKey = `proj:${name.toLowerCase()}`;
    const key = map.has(projKey) ? projKey : `doc:${ch.relPath.toLowerCase()}`;
    const group = ensureGroup(key, name, ch.relPath);
    group.changes.push(ch);
    if (!group.categories.includes(ch.category)) {
      group.categories.push(ch.category);
    }
  }

  return [...map.values()].sort((a, b) => {
    const scoreA =
      a.featuredDecisions.length * 20 + a.decisions.length * 10 + a.companionHighlights.length * 5 + a.changes.length;
    const scoreB =
      b.featuredDecisions.length * 20 + b.decisions.length * 10 + b.companionHighlights.length * 5 + b.changes.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

export function buildProjectAskContext(
  adapted: AdaptedMorningReport,
  project: MorningProjectGroup,
): MorningAskContext {
  const parts: string[] = [`【晨报项目上下文】${adapted.date} · ${project.name}`];
  if (project.relPath) parts.push(`关联文档：${project.relPath}`);
  if (project.featuredDecisions.length > 0) {
    parts.push(
      "精选待拍板：\n" +
        project.featuredDecisions
          .map((d) => `- ${d.title}：${d.summary}\n${formatMorningCardDetails(d)}`)
          .join("\n"),
    );
  }
  if (project.companionHighlights.length > 0) {
    parts.push(
      "晨报重点：\n" + project.companionHighlights.map((h) => `- ${h.title}：${h.summary}\n${formatMorningCardDetails(h)}`).join("\n"),
    );
  }
  const matchingSections = adapted.summarySections.filter(
    (s) => s.heading.includes(project.name) || s.items.some((item) => item.includes(project.name)),
  );
  if (matchingSections.length > 0) {
    parts.push(
      "晨报原文提及：\n" +
        matchingSections
          .map((s) => `## ${s.heading}\n${s.items.map((item) => `- ${item}`).join("\n")}`)
          .join("\n"),
    );
  }
  if (project.decisions.length > 0) {
    parts.push("总览待定：\n" + project.decisions.map((d) => `- ${d.text}`).join("\n"));
  }
  if (project.changes.length > 0) {
    parts.push("记忆变动：\n" + project.changes.map((c) => `- [${c.section || c.categoryLabel}] ${c.summary}`).join("\n"));
  }
  return {
    key: `project:${project.id}`,
    label: project.name,
    title: `晨报追问 · ${adapted.date} · ${project.name}`,
    relPath: project.relPath ?? adapted.relPath ?? "总览.md",
    content: parts.join("\n\n"),
  };
}

export function buildGeneralAskContext(adapted: AdaptedMorningReport): MorningAskContext {
  const fallbackBody =
    adapted.markdownContent ||
    adapted.summaryLines.join("\n") ||
    `请帮我梳理 ${adapted.date} 的晨报重点。`;
  return {
    key: "general",
    label: "今日晨报",
    title: `晨报追问 · ${adapted.date}`,
    relPath: adapted.relPath ?? "总览.md",
    content: fallbackBody,
  };
}

function parseCompanion(raw: MorningReport["companion"]): MorningCompanion | null {
  if (!raw) return null;
  const parsed = MorningCompanionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const DAY_MS = 86_400_000;

function isStaleInventoryItem(
  item: { staleArchived?: boolean; updatedAt?: string },
  staleThresholdDays: number,
  referenceMs: number,
): boolean {
  if (item.staleArchived !== undefined) return item.staleArchived;
  if (!item.updatedAt) return false;
  const updatedMs = Date.parse(item.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  return referenceMs - updatedMs > staleThresholdDays * DAY_MS;
}

export function buildTopProjectGroups(
  decisions: readonly MorningCompanionDecision[],
  highlights: readonly MorningCompanionHighlight[],
): MorningTopProjectGroup[] {
  const map = new Map<string, MorningTopProjectGroup>();
  const ensure = (key: string, title: string, projectName?: string): MorningTopProjectGroup => {
    const existing = map.get(key);
    if (existing) {
      if (projectName && !existing.projectNames.includes(projectName)) existing.projectNames.push(projectName);
      return existing;
    }
    const created: MorningTopProjectGroup = {
      groupId: key,
      title,
      isOtherBucket: false,
      projectNames: projectName ? [projectName] : [],
      decisions: [],
      highlights: [],
    };
    map.set(key, created);
    return created;
  };

  for (const d of decisions) {
    const projectName = d.locator.projectName.trim() || "综合动态";
    const key = `top-proj:${projectName.toLowerCase()}`;
    ensure(key, projectName, projectName).decisions.push(d);
  }
  for (const hl of highlights) {
    const projectName = hl.locator?.projectName?.trim();
    const label = projectName || COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section] || "综合动态";
    const key = projectName ? `top-proj:${projectName.toLowerCase()}` : `top-topic:${hl.section}`;
    ensure(key, label, projectName).highlights.push(hl);
  }

  const sorted = [...map.values()].sort((a, b) => {
    const scoreA = a.decisions.length * 10 + a.highlights.length;
    const scoreB = b.decisions.length * 10 + b.highlights.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.title.localeCompare(b.title, "zh-CN");
  });

  if (sorted.length <= 4) return sorted;

  const topThree = sorted.slice(0, 3);
  const tail = sorted.slice(3);
  const otherGroup: MorningTopProjectGroup = {
    groupId: "top-group:other",
    title: "其他项目与动态",
    isOtherBucket: true,
    projectNames: Array.from(new Set(tail.flatMap((g) => (g.projectNames.length > 0 ? g.projectNames : [g.title])))),
    decisions: tail.flatMap((g) => g.decisions),
    highlights: tail.flatMap((g) => g.highlights),
  };
  return [...topThree, otherGroup];
}

export function adaptMorningReport(report: MorningReport, now?: Date): AdaptedMorningReport {
  const companion = parseCompanion(report.companion);
  const artifactMutations = report.artifactMutations ?? {};
  for (const d of companion?.featuredDecisions ?? []) {
    const mut = artifactMutations[d.decisionId];
    if (mut) DECISION_MUTATIONS.set(d, mut);
  }
  const staleThresholdDays = report.staleThresholdDays ?? 3;
  const parsedFinalized = companion?.finalizedAt ? Date.parse(companion.finalizedAt) : Number.NaN;
  const referenceMs = now
    ? now.getTime()
    : Number.isFinite(parsedFinalized)
      ? parsedFinalized
      : Date.now();
  const allFeaturedDecisions = companion?.featuredDecisions ?? [];
  const allCompanionHighlights = companion?.highlights ?? [];
  const activeDecisions: MorningCompanionDecision[] = [];
  const staleDecisions: MorningCompanionDecision[] = [];
  for (const d of allFeaturedDecisions) {
    if (isStaleInventoryItem(d, staleThresholdDays, referenceMs)) staleDecisions.push(d);
    else activeDecisions.push(d);
  }
  const activeHighlights: MorningCompanionHighlight[] = [];
  const staleHighlights: MorningCompanionHighlight[] = [];
  for (const hl of allCompanionHighlights) {
    if (isStaleInventoryItem(hl, staleThresholdDays, referenceMs)) staleHighlights.push(hl);
    else activeHighlights.push(hl);
  }
  const topProjectGroups = buildTopProjectGroups(activeDecisions, activeHighlights);
  const pendingFollowUps = report.pendingFollowUps ?? [];
  const markdownContent = typeof report.markdownContent === "string" ? report.markdownContent : null;
  const effectiveSummaryLines =
    report.summaryLines.length > 0
      ? report.summaryLines
      : markdownContent
        ? fallbackLinesFromMarkdown(markdownContent)
        : [];
  const overviewDecisions = report.pendingDecisions.filter(isOverviewMorningDecisionItem);
  const legacyLedgerCount = report.pendingDecisions.length - overviewDecisions.length;
  const { sections, highlights } = parseSummaryLines(effectiveSummaryLines);
  const projects = buildProjectGroups(report.changes, overviewDecisions, companion);
  const extended = report as MorningReport & { observedAt?: string; generatedAt?: string };
  const observedAt = extended.observedAt ?? extended.generatedAt;
  const proposals = report.pendingProposals ?? [];
  const decisionSourceMode: MorningDecisionSourceMode = companion
    ? "companion"
    : markdownContent !== null
      ? "markdown_only"
      : "legacy_overview";

  return {
    date: report.date,
    dateDisplay: formatMorningDateDisplay(report.date),
    greeting: getTimeGreeting(now),
    observedAt,
    relPath: report.relPath,
    companionRelPath: report.companionRelPath ?? null,
    markdownContent,
    companion,
    featuredDecisions: allFeaturedDecisions,
    companionHighlights: allCompanionHighlights,
    topProjectGroups,
    staleDecisions,
    staleHighlights,
    staleThresholdDays,
    pendingFollowUps,
    missingSources: companion?.missingSources ?? [],
    coverageNote: companion?.coverageNote ?? null,
    editorModel: companion?.editorModel ?? null,
    finalizedAt: companion?.finalizedAt ?? null,
    projectBriefCount: companion?.projectBriefCount ?? 0,
    decisionReceipts: report.decisionReceipts ?? {},
    artifactMutations,
    decisionSourceMode,
    overviewDecisions,
    legacyLedgerCount,
    changes: report.changes,
    summaryLines: effectiveSummaryLines,
    summarySections: sections,
    highlights,
    projects,
    proposals,
    hasDetails:
      report.changes.length > 0 ||
      effectiveSummaryLines.length > 0 ||
      Boolean(companion && (companion.featuredDecisions.length > 0 || companion.highlights.length > 0)),
  };
}

export interface NodeLikeForProject {
  status?: string;
  snapshot?: { projects: readonly { projectId: string; name: string; isSystem?: boolean; archived?: boolean }[] };
}

export function resolveTargetProject(
  nodes: Record<string, NodeLikeForProject>,
  targetNodeId: string,
  locator: MorningCompanionDecision["locator"],
): { status: "matched"; projectId: string } | { status: "offline" } | { status: "ambiguous_or_missing"; reason: string } {
  const nodeView = nodes[targetNodeId];
  if (!nodeView || nodeView.status !== "online" || !nodeView.snapshot) return { status: "offline" };
  const projects = nodeView.snapshot.projects.filter((p) => !p.isSystem && !p.archived);
  if (locator.projectId) {
    const byId = projects.find((p) => p.projectId === locator.projectId);
    if (byId) return { status: "matched", projectId: byId.projectId };
    return { status: "ambiguous_or_missing", reason: `未在对应机器上找到项目「${locator.projectName}」，请先核对出处` };
  }
  const needle = locator.projectName.trim().toLowerCase();
  if (!needle) return { status: "ambiguous_or_missing", reason: "缺少项目名称，无法确定目标项目" };
  const matches = projects.filter((p) => p.name.trim().toLowerCase() === needle);
  if (matches.length === 1) return { status: "matched", projectId: matches[0].projectId };
  if (matches.length > 1) return { status: "ambiguous_or_missing", reason: `存在 ${matches.length} 个同名项目「${locator.projectName}」，请先核对出处后再打开` };
  return { status: "ambiguous_or_missing", reason: `未在对应机器上找到名为「${locator.projectName}」的在线项目，请先核对出处` };
}

export function formatThreadDeliveryNote(delivery?: MorningThreadDeliveryReceipt): string | null {
  if (!delivery) return null;
  if (delivery.delivered) return "已送达原等待会话继续执行";
  if (delivery.attempted) {
    if (delivery.skippedReason === "unauthorized") return "对端拒绝审批授权，请前往目标机器桌面端确认";
    if (delivery.skippedReason === "offline") return "原对话投递失败（机器离线），可重试";
    if (delivery.skippedReason === "no_thread") return "原对话投递失败（未找到会话），可重试";
    if (delivery.skippedReason === "archived") return "原对话投递失败（会话已归档），可重试";
    return "原对话投递失败（当前未等待回答），可重试";
  }
  if (delivery.skippedReason === "unauthorized") return "对端拒绝审批授权，仅更新知识库与项目记录，请前往目标机器桌面端确认";
  if (delivery.skippedReason === "archived") return "原对话已归档，仅更新知识库与项目记录，可重试";
  if (delivery.skippedReason === "offline") return "原对话所在机器离线，仅更新知识库与项目记录，可重试";
  if (delivery.skippedReason === "no_thread") return "仅更新知识库与项目记录，可重试";
  return "原对话未在等待回答，仅更新知识库与项目记录，可重试";
}

export function receiptStatusFromKind(kind?: string, resolution?: string): MorningDecisionReceipt["status"] {
  if (resolution === "deferred") return "deferred";
  if (kind === "authorize_once") return "authorized_once";
  if (kind === "accept_artifact") return "artifact_accepted";
  if (kind === "reject_artifact") return "artifact_rejected";
  if (kind === "revoke") return "revoked";
  return "decided";
}

export function formatDecisionOptionLabel(opt: MorningDecisionOption, isAuthorizeOnce: boolean): string {
  if (!isAuthorizeOnce || opt.resolution === "rejected" || opt.resolution === "deferred") return opt.label;
  if (opt.label.startsWith("仅允许本次") || opt.label.startsWith("拒绝") || opt.label.startsWith("暂缓")) return opt.label;
  return `仅允许本次 · ${opt.label}`;
}

export function resolveAskContextByKey(adapted: AdaptedMorningReport, key: string | null): MorningAskContext | null {
  if (!key) return null;
  if (key.startsWith("decision:")) {
    const d = adapted.featuredDecisions.find((item) => item.decisionId === key.slice("decision:".length));
    if (d) {
      return {
        key,
        label: `${d.locator.projectName} · ${d.title}`,
        title: `晨报追问 · ${adapted.date} · ${d.locator.projectName}`,
        relPath: d.locator.projectCardPath ?? adapted.relPath ?? "总览.md",
        content: `【晨报精选待拍板】${adapted.date} · ${d.locator.projectName}\n\n标题：${d.title}\n\n说明：${d.summary}\n\n${formatMorningCardDetails(d)}`,
      };
    }
  }
  if (key.startsWith("section:")) {
    const sec = adapted.summarySections.find((s) => s.heading === key.slice("section:".length));
    if (sec) return { key, label: sec.heading, title: `晨报追问 · ${adapted.date} · ${sec.heading}`, relPath: adapted.relPath ?? "总览.md", content: `## ${sec.heading}\n${sec.items.map((item) => `- ${item}`).join("\n")}` };
  }
  if (key.startsWith("highlight:")) {
    const hl = adapted.companionHighlights.find((h) => h.id === key.slice("highlight:".length));
    if (hl) {
      const label = hl.locator?.projectName ?? COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section];
      return { key, label: hl.title, title: `晨报追问 · ${adapted.date} · ${label}`, relPath: hl.locator?.projectCardPath ?? adapted.relPath ?? "总览.md", content: `【晨报${COMPANION_HIGHLIGHT_SECTION_LABELS[hl.section]}】${adapted.date}\n\n标题：${hl.title}\n\n内容：${hl.summary}\n\n${formatMorningCardDetails(hl)}` };
    }
  }
  return null;
}
