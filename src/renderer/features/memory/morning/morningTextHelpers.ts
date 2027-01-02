import { matchesNodeIdentity } from "../../../../shared/nodeIdentity";
import type {
  MorningCompanionDecision,
  MorningCompanionHighlight,
  MorningDecisionFollowUp,
  MorningDecisionIntent,
  MorningDecisionReceipt,
  MorningMemoryChange,
  MorningMissingSource,
  MorningSourceLocator,
  MorningThreadDeliveryReceipt,
} from "../../../../shared/protocol";
import type { NodeView } from "../../../store/nodeConnectionStore";
import type { AdaptedMorningReport, MorningReadingItem, MorningStageEntry } from "./morningAdapter";

export interface SummarySection {
  heading: string;
  items: string[];
}

export interface MorningHighlight {
  index: number;
  text: string;
  section?: string;
}

export interface MorningAskContext {
  key: string;
  label: string;
  title: string;
  relPath: string;
  content: string;
}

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
  direction: "方向确认",
  authorize_once: "单次授权",
  answer_question: "原问待答",
  accept_artifact: "成品亲审",
};

export const COMPANION_HIGHLIGHT_SECTION_LABELS: Record<MorningCompanionHighlight["section"], string> = {
  change: "重要变化",
  achievement: "阶段成果",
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
  continue: "继续推进",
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

const WEEKDAYS_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export function localTodayDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function stripBriefMarkdown(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)、])\s+/, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/\*\*\s*([\s\S]*?)\s*\*\*/g, "$1")
    .replace(/__\s*([\s\S]*?)\s*__/g, "$1")
    .replace(/~~\s*([\s\S]*?)\s*~~/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/(?:^|\s)\*([^*\n]+)\*(?=\s|$)/g, " $1")
    .replace(/\*{2,}/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMorningLeadParagraph(
  adapted: Pick<AdaptedMorningReport, "markdownContent" | "summaryLines" | "highlights">,
  stripFn: (raw: string) => string = stripBriefMarkdown,
): string {
  const shorten = (text: string) => {
    const chars = Array.from(text);
    return chars.length > 220 ? chars.slice(0, 219).join("") + "…" : text;
  };
  for (const source of [adapted.markdownContent, adapted.summaryLines.join("\n"), adapted.highlights[0]?.text]) {
    if (!source?.trim()) continue;
    const lines = source.trim().split(/\r?\n/).map((line) => line.trim());
    const fmEnd = lines[0] === "---" ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)$/.test(line)) : -1;
    let section = "";
    let firstBody = "";
    let fence = "";
    for (const line of lines.slice(fmEnd + 1)) {
      if (fence) {
        if (line.startsWith(fence)) fence = "";
        continue;
      }
      fence = /^(`{3,}|~{3,})/.exec(line)?.[0] ?? "";
      if (fence || !line || /^(?:>|[-*_]{3,}$|\||<!--)/.test(line)) continue;
      if (/^##(?:\s|$)/.test(line)) section = line;
      if (/^#{1,6}(?:\s|$)/.test(line)) continue;
      if (!section && /^(?:日期|时间|来源|版本|更新|生成时间|覆盖窗口|模式说明)\s*[:：]/.test(line)) continue;
      const text = stripFn(line);
      if (!text) continue;
      if (!section || section.includes("今日") || section.includes("总览")) return shorten(text);
      firstBody ||= text;
    }
    if (firstBody) return shorten(firstBody);
  }
  return "";
}

export function resolveChangeDisplayText(change: MorningMemoryChange): string {
  const sourceLines = change.afterLines.length > 0 ? change.afterLines : change.beforeLines;
  const joinedLines = sourceLines.join(" ").replace(/^\s*[-*+]\s+/, "").trim();
  const rawSummary = (change.summary ?? "").trim();
  const fullRaw =
    joinedLines.length > rawSummary.length && rawSummary.length > 0 && joinedLines.startsWith(rawSummary)
      ? joinedLines
      : rawSummary || joinedLines;
  return stripBriefMarkdown(fullRaw);
}

export function formatMorningDateDisplay(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(d.getTime())) return isoDate;
  return `${Number(match[1])} 年 ${Number(match[2])} 月 ${Number(match[3])} 日 · ${WEEKDAYS_ZH[d.getDay()] ?? ""}`;
}

export function formatShortZhDate(isoDate: string): { shortDateTitle: string; weekdaySubtitle: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return { shortDateTitle: isoDate, weekdaySubtitle: "早报" };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day);
  if (Number.isNaN(d.getTime())) return { shortDateTitle: isoDate, weekdaySubtitle: "早报" };
  return {
    shortDateTitle: `${month} 月 ${day} 日`,
    weekdaySubtitle: `${WEEKDAYS_ZH[d.getDay()] ?? ""} · 早报`,
  };
}

export function getPreviousIsoDate(isoDate: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return null;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function getTimeGreeting(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "早安";
  if (hour >= 12 && hour < 18) return "午安";
  return "晚上好";
}

export function docDisplayName(relPath: string): string {
  const fileName = relPath.replace(/\\/g, "/").split("/").pop() ?? relPath;
  const base = fileName.replace(/\.md$/i, "");
  return base.startsWith("项目卡-") ? base.slice("项目卡-".length) || base : base;
}

export function formatFollowUpDestination(followUp?: MorningDecisionFollowUp, projectName?: string): string | null {
  if (!followUp) return null;
  const proj = projectName?.trim() || "该项目";
  switch (followUp.phase) {
    case "recorded":
      return "已记档，不派工";
    case "dispatched":
      if (followUp.target?.mode === "waiting_thread") return "已回复原对话继续";
      if (followUp.target?.mode === "assistant_handoff") return `已交给 ${proj} 助手处理`;
      return "已派工继续处理";
    case "blocked":
      return followUp.blockedReason?.trim() || "已记录，未送达（暂无法派工）";
    case "pending_sync":
      return "已暂存，等待远端同步确认";
    case "awaiting_confirmation":
      return "开工前等你确认，确认后立即继续";
    case "ready":
      return followUp.target?.mode === "waiting_thread" ? "待回复原对话继续" : `待交给 ${proj} 助手处理`;
    case "assessing":
      return "正在确认承接去向…";
    default:
      return null;
  }
}

export function formatThreadDeliveryNote(delivery?: MorningThreadDeliveryReceipt): string | null {
  if (!delivery) return null;
  if (delivery.delivered) return "已送达原等待会话继续执行";
  if (delivery.skippedReason === "unauthorized") return "已记录，未送达（对端拒绝审批授权，请前往目标机器桌面端确认）";
  if (delivery.skippedReason === "offline") return "已记录，未送达（原对话所在机器离线）";
  if (delivery.skippedReason === "archived") return "已记录，未送达（原对话已归档）";
  if (delivery.skippedReason === "no_thread") return "已记录，未送达（未关联活跃原对话）";
  return "已记录，未送达（原对话未在等待回答）";
}

export function fallbackLinesFromMarkdown(markdownContent: string): string[] {
  const rawLines = markdownContent.split(/\r?\n/);
  const result: string[] = [];
  let inFrontmatter = rawLines[0]?.trim() === "---";
  let fence = "";
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (inFrontmatter) {
      if (i > 0 && trimmed === "---") inFrontmatter = false;
      continue;
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLines[i].trimEnd());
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
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const mdHeading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (mdHeading) {
      current = { heading: stripBriefMarkdown(mdHeading[2]), items: [] };
      sections.push(current);
      continue;
    }
    const clean = stripBriefMarkdown(trimmed);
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
  return { sections: sections.filter((s) => s.items.length > 0), highlights };
}

export function buildGeneralAskContext(adapted: AdaptedMorningReport): MorningAskContext {
  const body =
    adapted.markdownContent ||
    adapted.leadSummary ||
    adapted.summaryLines.join("\n") ||
    `请帮我梳理 ${adapted.date} 的晨报重点。`;
  return {
    key: "general",
    label: "今日晨报",
    title: `晨报追问 · ${adapted.date}`,
    relPath: adapted.relPath ?? "总览.md",
    content: body,
  };
}

export function buildStageEntryAskContext(
  date: string,
  entry: MorningStageEntry,
  fallbackRelPath?: string | null,
): MorningAskContext {
  const lines = [
    `【晨报条目 #${entry.num} · ${entry.projectName}】${date}`,
    `标题：${entry.title}`,
    `摘要：${entry.body}`,
    ...(entry.advice ? [`AI 建议：${entry.advice}`] : []),
    ...(entry.evidence.length ? ["依据：", ...entry.evidence.map((e) => `- ${e}`)] : []),
  ];
  return {
    key: `stage:${entry.decisionId}`,
    label: `${entry.projectName} · ${entry.title}`,
    title: `晨报追问 · ${date} · ${entry.projectName}`,
    relPath: entry.projectCardPath ?? fallbackRelPath ?? "总览.md",
    content: lines.join("\n\n"),
  };
}

export function buildReadingAskContext(
  date: string,
  item: MorningReadingItem,
  fallbackRelPath?: string | null,
): MorningAskContext {
  const lines = [
    `【晨报${item.sourceLabel}】${date}`,
    `标题：${item.title}`,
    `说明：${item.summary}`,
    ...(item.targetProjects.length ? [`可反哺项目：${item.targetProjects.join(" · ")}`] : []),
    ...(item.sourceUrl ? [`参考链接：${item.sourceUrl}`] : []),
  ];
  return {
    key: `reading:${item.id}`,
    label: item.title,
    title: `晨报灵感探讨 · ${date} · ${item.title}`,
    relPath: item.sourceRelPath ?? item.projectCardPath ?? fallbackRelPath ?? "总览.md",
    content: lines.join("\n\n"),
  };
}

export function extractHighRiskErrorReason(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { status?: number }).status;
  const code = (err as { code?: string }).code;
  const message = err instanceof Error ? err.message : String((err as { message?: string }).message ?? "");
  const isHighRisk =
    status === 428 ||
    code === "HIGH_RISK_CONFIRM_REQUIRED" ||
    /HIGH_RISK_CONFIRM_REQUIRED|需先明确确认风险|高危操作|高风险操作/.test(message);
  if (!isHighRisk) return null;
  return message.trim() || "该操作涉及高风险变更（费用/删除/发布/全局规则），请二次确认后再执行。";
}

export function isReceiptResolved(receipt?: MorningDecisionReceipt): boolean {
  return Boolean(receipt && receipt.status !== "revoked");
}

export function buildBatchPredictedDraft(
  entries: readonly MorningStageEntry[],
  receipts: Record<string, MorningDecisionReceipt>,
): string {
  const unresolved = entries.filter((e) => !isReceiptResolved(receipts[e.decisionId]));
  if (unresolved.length === 0) return "";
  return unresolved.map((e) => `#${e.num} ${e.predictedInstruction}`).join("；");
}

export const buildBatchPredictionText = buildBatchPredictedDraft;

export interface NodeLikeForProject {
  status?: string;
  snapshot?: { projects: readonly { projectId: string; name: string; isSystem?: boolean; archived?: boolean }[] };
}

export function resolveFrontendNodeId(
  nodes: Record<string, NodeView>,
  ref: string | undefined,
  fallbackNodeId: string,
): string {
  const target = ref?.trim();
  if (!target) return fallbackNodeId;
  if (nodes[target]) return target;
  const matched = Object.values(nodes).find((entry) =>
    matchesNodeIdentity(
      entry.config,
      entry.probe ??
        (entry.health?.machine?.machineId
          ? { nodeId: entry.config.nodeId, machineId: entry.health.machine.machineId }
          : undefined),
      target,
    ),
  );
  return matched?.config.nodeId ?? target;
}

export function resolveTargetProject(
  nodes: Record<string, NodeLikeForProject>,
  targetNodeId: string,
  locator: Pick<MorningSourceLocator, "projectId" | "projectName">,
):
  | { status: "matched"; projectId: string }
  | { status: "offline" }
  | { status: "ambiguous_or_missing"; reason: string } {
  const nodeView = nodes[targetNodeId];
  if (!nodeView || nodeView.status !== "online" || !nodeView.snapshot) return { status: "offline" };
  const projects = nodeView.snapshot.projects.filter((p) => !p.isSystem && !p.archived);
  if (locator.projectId) {
    const byId = projects.find((p) => p.projectId === locator.projectId);
    if (byId) return { status: "matched", projectId: byId.projectId };
    return { status: "ambiguous_or_missing", reason: `未在目标机器找到项目「${locator.projectName}」` };
  }
  const needle = locator.projectName.trim().toLowerCase();
  if (!needle) return { status: "ambiguous_or_missing", reason: "缺少项目名称" };
  const matches = projects.filter((p) => p.name.trim().toLowerCase() === needle);
  if (matches.length === 1) return { status: "matched", projectId: matches[0].projectId };
  return { status: "ambiguous_or_missing", reason: `未在目标机器唯一匹配到项目「${locator.projectName}」` };
}
