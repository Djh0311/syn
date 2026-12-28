import { toast } from "sonner";
import { RENEWAL_CONTRADICTION_ANOMALY_KINDS } from "../../../../shared/alertRules";
import type { EvolutionAlertRecord, EvolutionBrief } from "../../../../shared/evolutionProtocol";
import { formatTime } from "../../../../shared/format";
import type {
  DistillMaterialItem,
  ErrorEnvelope,
  GavelTicket,
  InboxResponse,
  KbSyncStatus,
  LedgerItem,
  MissedJobAlert,
  MonitoringSummary,
  MorningAcceptanceBinding,
  MorningDecisionItem,
  MorningReport,
  NotificationRecord,
  OpsAlertItem,
  PendingApproval,
  QuotaSource,
  RenewalItem,
  ThreadRecord,
  UnifiedScheduleEntry,
} from "../../../../shared/protocol";
import { safeLoginUrl } from "../../../store/gatewayLoginUrl";
import { getNodeActiveOrigin } from "../../../store/nodeConnectionStore";
import type { InboxGroup, NodeEntry, NodeInboxSlice, UnifiedInboxItem } from "../../../store/unifiedInbox";
import * as wb from "../../../store/workbenchStore";

export type UnifiedInboxDestination = "ops" | "renewals" | "usage" | "memory" | "overview" | "chat" | "mcp";
export type InboxSnoozeSpec = "1d" | "7d" | { durationMs: number };

export interface UnifiedAlertLike {
  id: string;
  nodeId?: string;
  source: string;
  sourceId?: string;
  severity: "info" | "warn" | "critical";
  title: string;
  summary: string;
  status: "active" | "acked" | "snoozed" | "resolved";
  fingerprint?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  ackedAt?: string | null;
  snoozedUntil?: string | null;
  reopenedAt?: string | null;
  reopenCount?: number;
  payload?: Record<string, unknown>;
}

export interface InboxDestinationInfo {
  destination: UnifiedInboxDestination;
  label: string;
  shortLabel: string;
  threadId?: string;
}

export const ALERT_SOURCE_LABELS: Record<string, string> = {
  account: "账号",
  mcp_auth: "MCP 授权",
  cli_auth: "CLI 登录",
  ops: "运维",
  ops_alerts: "运维告警",
  renewal: "续费",
  renewals: "续费台账",
  kb: "知识库",
  kb_sync: "知识库",
  schedules: "定时任务",
  notifications: "通知",
  notification: "通知",
  evolution: "演进",
  quota: "额度",
  gavel: "落槌",
  approval: "审批",
  thread_error: "报错",
  overview: "总览",
  morning: "晨报",
  health: "体检",
  inbox: "待办列表",
  alerts: "告警服务",
};

const HRESULT_REASONS: Record<number, string> = {
  2147942402: "找不到指定文件或可执行路径",
  2147942403: "找不到指定目录",
  2147942405: "权限不足或拒绝访问",
  2147942667: "工作目录无效",
  2147943467: "进程被意外终止",
  2147943640: "任务运行被中止",
  2147750687: "任务实例已在运行中",
  2147750703: "计划任务尚未就绪",
};

const UUID_36_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const GIT_CMD_RE =
  /`?git\s+(?:-C\s+(?:"[^"]+"|\S+)\s+)?(status|pull|push|fetch|merge|rebase|checkout|reset|rev-parse|rev-list|log|diff|clone|clean|add|commit|stash|branch)(?:[^\n`"'，。；）)]*)?`?/gi;

function summarizeGitCommand(subcommand: string): string {
  const cmd = subcommand.toLowerCase();
  if (cmd === "pull" || cmd === "fetch") return "「拉取远端更新」";
  if (cmd === "status") return "「检查本地文件状态」";
  if (cmd === "merge" || cmd === "rebase") return "「合并远端更新」";
  if (cmd === "push") return "「推送本地更新」";
  if (cmd === "checkout" || cmd === "reset" || cmd === "clean") return "「重置文件状态」";
  return "「同步状态检查」";
}

export function humanizeAlertText(text: string): string {
  let out = text.replace(/\bwindows-tasks?\b/gi, "Windows 本机");
  out = out.replace(/\b(2147\d{6})\b/g, (_match, rawCode: string) => {
    const num = Number(rawCode);
    const hex = `0x${(num >>> 0).toString(16).toUpperCase()}`;
    const reason = HRESULT_REASONS[num];
    return reason ? `${reason}（退出码 ${rawCode} / ${hex}）` : `Windows 任务异常（退出码 ${rawCode} / ${hex}）`;
  });
  out = out.replace(GIT_CMD_RE, (_m, subcommand: string) => summarizeGitCommand(subcommand));
  // Hide 36-char UUIDs in queue/receipt text while keeping surrounding context natural.
  out = out.replace(/(?:对话|线程)\s*[「"']?\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*[」"']?/gi, "相关对话");
  out = out.replace(/[（(\[]\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*[）)\]]/gi, "");
  out = out.replace(/(?:threadId|projectId|changeId|ticketId|auditId|botId|alertId|id|编号)\s*[:：=]\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "");
  out = out.replace(UUID_36_RE, "");
  out = out.replace(/[ \t]{2,}/g, " ").replace(/\s+([，。；：、])/g, "$1").trim();
  return out;
}

export function translateInboxSourceErrorMessage(raw: string): string {
  const clean = humanizeAlertText(raw).trim();
  if (!clean) return "服务暂时不可用";
  const lower = clean.toLowerCase();
  if (lower.includes("fetch failed") || lower.includes("econnrefused") || lower.includes("enotfound") || lower.includes("econnreset")) {
    return "暂时连不上（可能离线或网络未通）";
  }
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("etimedout") || lower.includes("aborterror")) {
    return "请求超时，服务响应较慢";
  }
  if (lower.includes("unauthorized") || /\b401\b/.test(lower)) {
    return "登录凭证已失效，请重新授权";
  }
  if (lower.includes("forbidden") || /\b403\b/.test(lower)) {
    return "暂无访问权限";
  }
  if (/\b(?:502|503|504)\b/.test(lower) || lower.includes("bad gateway") || lower.includes("service unavailable")) {
    return "服务暂时不可用，请稍后重试";
  }
  return clean;
}

export function formatInboxReadErrors(
  slicesByNode: Record<string, NodeInboxSlice>,
  nodes: readonly NodeEntry[],
  hasControlledSlices: boolean,
): string[] {
  const nodeLabelMap = new Map(nodes.map((n) => [n.config.nodeId, n.config.label || n.config.nodeId] as const));
  const grouped = new Map<string, { nodeLabel: string; message: string; sources: Set<string> }>();
  const add = (nodeId: string, source: string, rawMsg: string) => {
    const message = translateInboxSourceErrorMessage(rawMsg);
    const nodeLabel = nodeLabelMap.get(nodeId) ?? nodeId;
    const sourceLabel = ALERT_SOURCE_LABELS[source] ?? source;
    const key = `${nodeLabel}::${message}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = { nodeLabel, message, sources: new Set() };
      grouped.set(key, entry);
    }
    if (sourceLabel) entry.sources.add(sourceLabel);
  };

  for (const [nid, slice] of Object.entries(slicesByNode)) {
    for (const se of slice?.inbox?.sourceErrors ?? []) {
      if (se.message) add(nid, se.source, se.message);
    }
    if (slice?.sourceErrors) {
      for (const [src, msg] of Object.entries(slice.sourceErrors)) {
        if (msg) add(nid, src, msg);
      }
    }
  }
  if (!hasControlledSlices) {
    for (const [nid, slice] of Object.entries(slicesByNode)) {
      if (slice?.sourceErrors) {
        for (const [src, msg] of Object.entries(slice.sourceErrors)) {
          if (msg) add(nid, src, msg);
        }
      }
    }
  }

  const multiNode = nodes.length > 1;
  return Array.from(grouped.values()).map(({ nodeLabel, message, sources }) => {
    const srcList = Array.from(sources);
    const srcText =
      srcList.length > 2
        ? `${srcList.slice(0, 2).join("、")}等 ${srcList.length} 项`
        : srcList.join("、");
    const prefix = multiNode ? `${nodeLabel}${srcText ? `（${srcText}）` : ""}` : srcText || nodeLabel;
    return prefix ? `${prefix}：${message}` : message;
  });
}

export function validExternalUrl(value: string | null | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

export type TodoInboxTarget = {
  seq: number;
  briefId?: string;
  alertKey?: string;
  itemId?: string;
};

export interface UnifiedAlertsResponseLike {
  alerts: UnifiedAlertLike[];
  sourceErrors?: { source: string; message: string; at?: string }[];
  counts?: { active: number; acked: number; snoozed: number };
  observedAt?: string;
  generatedAt?: string;
}

export function unifiedAlertDismissKey(itemId: string, alert?: UnifiedAlertLike): string {
  if (!alert) return itemId;
  return `${itemId}::${alert.status}::${alert.reopenedAt ?? ""}::${alert.fingerprint ?? ""}::${alert.reopenCount ?? 0}`;
}

export type InboxPayloadView =
  | { kind: "question"; threadId: string; toolCallId: string }
  | { kind: "approval"; approval: PendingApproval; thread?: ThreadRecord }
  | { kind: "gavel"; gavel: GavelTicket }
  | { kind: "thread_error"; thread: ThreadRecord; envelope?: ErrorEnvelope }
  | { kind: "overview_decision"; ledgerItem: LedgerItem }
  | {
      kind: "overview_acceptance";
      ledgerItem: LedgerItem;
      morningAcceptance?: MorningAcceptanceBinding;
    }
  | { kind: "morning_decision"; morningItem: MorningDecisionItem; morningReport?: MorningReport }
  | { kind: "notification"; notification: NotificationRecord }
  | { kind: "ops_alert"; opsAlert: OpsAlertItem }
  | { kind: "missed_job"; missedJob: MissedJobAlert }
  | { kind: "failed_schedule"; schedule: UnifiedScheduleEntry }
  | { kind: "renewal"; renewal: RenewalItem }
  | { kind: "health_issue"; healthEntry: { heading: string; entry: string; index: number } }
  | { kind: "kb_sync"; kbSyncStatus: KbSyncStatus }
  | { kind: "distill_candidate"; distillItem: DistillMaterialItem }
  | { kind: "evolution_brief"; brief: EvolutionBrief }
  | { kind: "quota"; quotaSource: QuotaSource }
  | { kind: "unified_alert"; alert: UnifiedAlertLike }
  | { kind: "unknown_payload" };

export function readPayload(item: UnifiedInboxItem): InboxPayloadView {
  const raw = item.payload;
  if (raw && typeof raw === "object" && typeof (raw as { kind?: unknown }).kind === "string") {
    return raw as InboxPayloadView;
  }
  return { kind: "unknown_payload" };
}

export function requiresInboxDecision(item: UnifiedInboxItem) {
  return item.sourceKind === "approval" || item.sourceKind === "gavel" || readPayload(item).kind === "question";
}

export function resolveInboxDestination(item: UnifiedInboxItem): InboxDestinationInfo {
  const payload = readPayload(item);
  if (payload.kind === "question") return { destination: "chat", label: "前往对话", shortLabel: "对话", threadId: payload.threadId };
  if (payload.kind === "approval") return { destination: "chat", label: "前往对话", shortLabel: "对话", threadId: payload.approval.threadId };
  if (payload.kind === "thread_error") return { destination: "chat", label: "前往对话", shortLabel: "对话", threadId: payload.thread.threadId };
  if (payload.kind === "notification" && payload.notification.threadId) return { destination: "chat", label: "前往对话", shortLabel: "对话", threadId: payload.notification.threadId };
  if (payload.kind === "evolution_brief" && payload.brief.discussionThreadId) return { destination: "chat", label: "前往对话", shortLabel: "对话", threadId: payload.brief.discussionThreadId };
  if (payload.kind === "renewal") return { destination: "renewals", label: "前往续费", shortLabel: "续费" };
  if (payload.kind === "quota") return { destination: "usage", label: "前往算力与账号", shortLabel: "用量" };
  if (payload.kind === "kb_sync" || payload.kind === "health_issue" || payload.kind === "morning_decision") return { destination: "memory", label: "前往知识库", shortLabel: "知识库" };
  if (payload.kind === "overview_decision" || payload.kind === "overview_acceptance") return { destination: "overview", label: "前往总览", shortLabel: "总览" };
  if (payload.kind === "unified_alert") {
    const src = payload.alert.source;
    if (src === "mcp_auth") return { destination: "mcp", label: "前往 MCP 管理", shortLabel: "MCP" };
    if (src === "renewal") return { destination: "renewals", label: "前往续费", shortLabel: "续费" };
    if (src === "account" || src === "quota" || src === "cli_auth") return { destination: "usage", label: "前往算力与账号", shortLabel: "用量" };
    if (src === "kb" || src === "kb_sync" || src === "health") return { destination: "memory", label: "前往知识库", shortLabel: "知识库" };
    if (src === "thread_error" || src === "approval") return { destination: "chat", label: "前往对话", shortLabel: "对话" };
  }
  return { destination: "ops", label: "前往设备与自动化", shortLabel: "设备" };
}

export function collectEvidenceBullets(item: UnifiedInboxItem): string[] {
  const payload = readPayload(item);
  const out: string[] = [];
  if (payload.kind === "unified_alert") {
    const a = payload.alert;
    if (a.firstSeenAt) out.push(`首次发现：${formatTime(a.firstSeenAt, "—")}`);
    if (a.lastSeenAt && a.lastSeenAt !== a.firstSeenAt) out.push(`最近出现：${formatTime(a.lastSeenAt, "—")}`);
    if (a.reopenCount) out.push(`复发次数：${a.reopenCount} 次`);
    if (typeof a.payload?.email === "string" && a.payload.email.trim()) out.push(`账号：${a.payload.email.trim()}`);
    if (typeof a.payload?.serviceName === "string" && a.payload.serviceName.trim()) out.push(`服务：${a.payload.serviceName.trim()}`);
    if (typeof a.payload?.loginCommand === "string" && a.payload.loginCommand.trim()) out.push(`重登命令：${a.payload.loginCommand.trim()}`);
    if (typeof a.payload?.detail === "string" && a.payload.detail.trim()) out.push(humanizeAlertText(a.payload.detail.trim()));
  } else if (payload.kind === "morning_decision") {
    out.push(`项目：${payload.morningItem.projectName}`, `待决内容：${payload.morningItem.text}`);
    if (payload.morningItem.relPath) out.push(`来源文件：${payload.morningItem.relPath}`);
  } else if (payload.kind === "overview_decision" || payload.kind === "overview_acceptance") {
    const li = payload.ledgerItem;
    out.push(`#${li.number} · ${li.projectName}`);
    if (li.detail.trim() && li.detail.trim() !== li.title.trim()) out.push(li.detail.trim());
    if (li.deliveryEvidence?.claimedSummary) out.push(`完成说明：${li.deliveryEvidence.claimedSummary}`);
  } else if (payload.kind === "renewal") {
    const r = payload.renewal;
    out.push(`费用与周期：${r.costRaw} / ${r.cycle}（${r.method}）`, `下次到期：${r.nextDueDate}`);
    if (r.alertReason) out.push(`提醒原因：${r.alertReason}`);
    for (const anomaly of (r.anomalies ?? []).slice(0, 2)) out.push(anomaly.message);
  } else if (payload.kind === "quota") {
    const s = payload.quotaSource;
    out.push(`渠道：${s.name} · ${s.remainingPct === null ? "余量未知" : `剩余 ${Math.round(s.remainingPct)}%`}`);
    if (s.note) out.push(humanizeAlertText(s.note));
  } else if (payload.kind === "failed_schedule") {
    out.push(`机器：${payload.schedule.machine}`);
    if (payload.schedule.lastExitCode != null) out.push(`退出码：${payload.schedule.lastExitCode}`);
    if (payload.schedule.detail) out.push(humanizeAlertText(payload.schedule.detail));
  } else if (payload.kind === "missed_job") {
    out.push(`任务：${payload.missedJob.job}`);
    if (payload.missedJob.reason) out.push(humanizeAlertText(payload.missedJob.reason));
  } else if (payload.kind === "ops_alert") {
    out.push(`告警标识：${payload.opsAlert.alertKey}`);
    if (payload.opsAlert.message) out.push(humanizeAlertText(payload.opsAlert.message));
  } else if (payload.kind === "kb_sync") {
    out.push(payload.kbSyncStatus.summary);
    if (payload.kbSyncStatus.actionHint) out.push(`处置提示：${payload.kbSyncStatus.actionHint}`);
  } else if (payload.kind === "health_issue") {
    out.push(`体检项：${payload.healthEntry.heading}`, payload.healthEntry.entry);
  } else if (payload.kind === "notification") {
    if (payload.notification.message && payload.notification.message !== item.summary) out.push(payload.notification.message);
  } else if (payload.kind === "evolution_brief") {
    if (payload.brief.triggerReason) out.push(`触发原因：${payload.brief.triggerReason}`);
    for (const entry of payload.brief.items.slice(0, 3)) {
      out.push(`${entry.title}${entry.suggestedAction ? ` — ${entry.suggestedAction}` : ""}`);
    }
  }
  return out.filter(Boolean);
}

export async function startInboxDiscussion(opts: {
  item: UnifiedInboxItem;
  onOpenThread: (nodeId: string, threadId: string) => void;
  onDiscuss?: (item: UnifiedInboxItem) => void | Promise<void>;
}): Promise<void> {
  const { item, onOpenThread, onDiscuss } = opts;
  if (onDiscuss) {
    await onDiscuss(item);
    return;
  }
  const dest = resolveInboxDestination(item);
  if (dest.threadId) {
    onOpenThread(item.nodeId, dest.threadId);
    return;
  }
  const payload = readPayload(item);
  if (payload.kind === "evolution_brief") {
    const res = await wb.governanceClient(item.nodeId).discussEvolutionBrief(payload.brief.briefId);
    wb.applyWorkbenchEvent(item.nodeId, { type: "thread-updated", thread: res.thread });
    onOpenThread(item.nodeId, res.thread.threadId);
    return;
  }
  const titleText = humanizeAlertText(item.title);
  const summaryText = item.summary ? humanizeAlertText(item.summary) : "";
  const evidence = collectEvidenceBullets(item);
  const snap = wb.useWorkbench.getState().nodes[item.nodeId]?.snapshot;
  const project = (snap?.projects ?? []).find((p) => !p.isSystem && !p.archived);
  const entry = snap?.entries.find((e) => e.installed) ?? snap?.entries[0];
  if (!project || !entry) throw new wb.WorkbenchInputError("请先添加可用项目并安装智能体，再发起讨论对话");
  const created = await wb.createThread(item.nodeId, {
    projectId: project.projectId,
    entryId: entry.id,
    title: `讨论：${titleText}`.slice(0, 60),
    bootstrapContext: `围绕待办提醒「${titleText}」展开处理：\n\n${summaryText || evidence.join("\n")}`,
  });
  if (!created) throw new wb.WorkbenchInputError("创建讨论对话失败");
  onOpenThread(item.nodeId, created.threadId);
}

export const ALERT_STATUS_LABELS: Record<string, string> = { active: "待处理", acked: "已确认", snoozed: "已暂闭", resolved: "已恢复" };
export const QUOTA_KIND_LABELS: Record<string, string> = { agent: "代理", lenny: "官方直连", claude: "Claude 直连", channel: "渠道", api: "接口" };
export const QUOTA_HEALTH_LABELS: Record<string, string> = {
  ok: "正常", ready: "就绪", low: "余量偏低", attention: "需关注", exhausted: "已耗尽",
  paused: "已暂停", cooldown: "冷却中", needsLogin: "需重新登录", lapsed: "已过期", partial: "部分异常", unknown: "未知",
};
export const QUOTA_ACCOUNT_STATE_LABELS: Record<string, string> = {
  available: "可用", ready: "就绪", ok: "正常", off: "已停用", cooling_down: "冷却中", cooldown: "冷却中",
  exhausted: "已耗尽", needs_login: "需重新登录", needsLogin: "需重新登录", unauthenticated: "需重新登录",
  expired: "已过期", disabled: "已停用", error: "异常", unknown: "未知",
};
export const SCHEDULE_SOURCE_LABELS: Record<string, string> = {
  launchd: "macOS 定时任务", systemd: "Linux 系统定时", "windows-task": "Windows 计划任务", cron: "Cron 定时任务",
};

export interface UnifiedInboxPaneProps {
  nodeId?: string;
  nodes?: NodeEntry[];
  inbox?: InboxResponse;
  slicesByNode?: Record<string, NodeInboxSlice>;
  monitoring?: MonitoringSummary;
  evolutionAlerts?: EvolutionAlertRecord[];
  now?: number;
  initialSelectedId?: string;
  initialAlertKey?: string;
  selectionSeq?: number;
  onReload?: () => void | Promise<void>;
  reload?: () => void | Promise<void>;
  onNavigate?: (destination: UnifiedInboxDestination, nodeId: string) => void;
  onOpenThread?: (nodeId: string, threadId: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
  onOpenMemory?: (nodeId: string) => void;
  openMemory?: () => void;
  onOpenRenewals?: (nodeId: string) => void;
  openRenewals?: () => void;
  onOpenOps?: (nodeId: string) => void;
  openOps?: () => void;
  onOpenUsage?: (nodeId: string) => void;
  openUsage?: () => void;
  onOpenUsageTab?: (tab: "usage" | "quota" | "route" | "accounts", nodeId: string) => void;
  onOpenOverview?: (nodeId: string) => void;
  openOverview?: () => void;
  onOpenMcp?: (nodeId: string) => void;
  openMcp?: () => void;
  onDiscuss?: (item: UnifiedInboxItem) => void | Promise<void>;
}

export type RunDetail = (
  key: string,
  task: () => Promise<unknown>,
  opts?: {
    success?: string;
    reload?: boolean;
    kbSyncToast?: boolean;
    resolutionNote?: (result: unknown) => string | undefined;
  },
) => Promise<void>;

export type InboxFilter = "all" | InboxGroup;
export function isInboxFilter(value: unknown): value is InboxFilter {
  return value === "all" || value === "blocked" || value === "decisions" || value === "reminders";
}
export const groupMeta: { id: InboxGroup; label: string }[] = [
  { id: "blocked", label: "卡住了" },
  { id: "decisions", label: "等你定" },
  { id: "reminders", label: "提醒" },
];
export const severityColor = { critical: "bg-destructive", warn: "bg-warn", info: "bg-muted-foreground/50" } as const;
export const severityLabel = { critical: "紧急", warn: "注意", info: "提醒" } as const;

export function shortInboxTitle(text: string, maxLen = 22): string {
  if (!text) return "";
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

export function firstNodeId(nodes: NodeEntry[]) {
  return nodes.find((node) => (!node.status || node.status === "online") && node.config.nodeId)?.config.nodeId ?? nodes[0]?.config.nodeId ?? "";
}

export function renewalCountdown(item: RenewalItem) {
  if ((item.method || "").trim() === "永久免费") return "无需续费";
  if (item.daysUntil === null) return item.lowBalance ? "余额不足" : item.missingDate ? "缺到期日" : item.nextDueDate;
  if (item.daysUntil < 0) return "已过期 " + -item.daysUntil + " 天";
  return item.daysUntil === 0 ? "今天到期" : item.daysUntil + " 天后";
}

export function stripPendingConfirmPrefix(notes: string) {
  return notes.replace(/\[待确认\s*[·・]\s*网关同步\]\s*/gi, "").trim();
}

export function quotaWindowRows(source: QuotaSource) {
  if (source.summaryWindows?.length) {
    return source.summaryWindows.map((window) => ({ id: window.id, label: window.label, pct: window.leftPct, resetsAt: window.resetsAt }));
  }
  return source.pools.map((pool) => ({ id: pool.id, label: pool.label, pct: pool.remainingPct, resetsAt: pool.resetsAt }));
}

export function computeRenewalHealth(items: readonly UnifiedInboxItem[]): {
  redCount: number;
  yellowCount: number;
  checkCount: number;
} {
  let redCount = 0;
  let yellowCount = 0;
  let checkCount = 0;
  for (const item of items) {
    const payload = readPayload(item);
    const renewal = payload.kind === "renewal" ? (payload.renewal as RenewalItem | undefined) : undefined;
    const isUnifiedRenewal = payload.kind === "unified_alert" && (payload.alert as UnifiedAlertLike | undefined)?.source === "renewal";
    if (!renewal && !isUnifiedRenewal) continue;
    if (renewal) {
      const isFree = (renewal.method || "").trim() === "永久免费";
      const hasContradiction = (renewal.anomalies ?? []).some((a) => RENEWAL_CONTRADICTION_ANOMALY_KINDS.has(a.kind));
      if (!isFree && renewal.alertLevel === "red") redCount++;
      else if (!isFree && renewal.alertLevel === "yellow") yellowCount++;
      if (renewal.pendingConfirm || hasContradiction) checkCount++;
    } else if (isUnifiedRenewal) {
      if (item.severity === "critical") redCount++;
      else if (item.severity === "warn") yellowCount++;
    }
  }
  return { redCount, yellowCount, checkCount };
}

export async function runAccountReloginFlow(opts: {
  nodeId: string;
  agent: string;
  email?: string;
  nodes: NodeEntry[];
  reload: () => void | Promise<void>;
  openUsage: () => void;
}) {
  const { nodeId, agent, email, nodes, reload, openUsage } = opts;
  const nodeConfig = nodes.find((entry) => entry.config.nodeId === nodeId)?.config;
  const api = (typeof wb.governanceClient === "function" ? wb.governanceClient(nodeId) : undefined) as (ReturnType<typeof wb.governanceClient> & {
    gatewayAccountLogin?: (body: Record<string, unknown>) => Promise<{
      sessionId?: string;
      url?: string;
      userCode?: string;
      state?: string;
      callbackState?: string;
      relayToken?: string;
    }>;
  }) | undefined;
  if (!agent || typeof api?.gatewayAccountLogin !== "function") {
    openUsage();
    return;
  }
  const desktop = typeof window !== "undefined" ? (window as Window & {
    synDesktop?: {
      openExternal?: (url: string) => Promise<void>;
      oauthRelayStart?: (opts: Record<string, unknown>) => Promise<{ relayId: string; callbackUrl: string }>;
      oauthRelayBind?: (opts: Record<string, unknown>) => Promise<{ ok: true; callbackUrl: string }>;
      oauthRelayWait?: (relayId: string) => Promise<{ ok: boolean; status: number; error?: string }>;
      oauthRelayCancel?: (relayId: string) => Promise<{ ok: true }>;
    };
  }).synDesktop : undefined;
  const normAgent = agent.toLowerCase();
  const isRemote = nodeConfig?.isLocal === false;
  const isRelayProvider = normAgent === "codex" || normAgent === "agy" || normAgent === "antigravity";
  const openAuthUrl = async (targetUrl?: string) => {
    if (!targetUrl) return false;
    const verified = safeLoginUrl(targetUrl);
    if (!verified) throw new wb.WorkbenchInputError("授权链接未通过安全校验，已拦截跳转");
    if (typeof desktop?.openExternal === "function") await desktop.openExternal(verified);
    else if (typeof window !== "undefined") window.open(verified, "_blank", "noopener,noreferrer");
    return true;
  };
  if (isRemote && isRelayProvider && desktop?.oauthRelayStart && desktop?.oauthRelayBind && desktop?.oauthRelayWait) {
    const provider = normAgent === "codex" ? "codex" : "antigravity";
    const resolveOrigin = () => getNodeActiveOrigin(nodeId) ?? nodeConfig?.baseUrl;
    const initialOrigin = resolveOrigin();
    const started = await desktop.oauthRelayStart({
      kind: "account",
      provider,
      callbackPath: provider === "codex" ? "/auth/callback" : "/oauth2callback",
      hostLabel: provider === "codex" ? "localhost" : "127.0.0.1",
      ...(provider === "codex" ? { preferredPort: 1455 } : {}),
      ...(initialOrigin ? { nodeBaseUrl: initialOrigin } : {}),
      completePath: "/api/gateway/accounts/login/pending/complete",
      ...(nodeConfig?.token ? { authToken: nodeConfig.token } : {}),
    });
    try {
      const res = await api.gatewayAccountLogin({
        agent,
        ...(email ? { email } : {}),
        callbackUrl: started.callbackUrl,
        relayCallback: true,
      });
      if (!res.sessionId) throw new wb.WorkbenchInputError("未返回登录会话编号");
      const boundOrigin = resolveOrigin();
      await desktop.oauthRelayBind({
        relayId: started.relayId,
        ...(boundOrigin ? { nodeBaseUrl: boundOrigin } : {}),
        completePath: `/api/gateway/accounts/login/${encodeURIComponent(res.sessionId)}/complete`,
        ...(res.callbackState ? { expectedState: res.callbackState } : {}),
        ...(res.relayToken ? { relayToken: res.relayToken } : {}),
      });
      const opened = await openAuthUrl(res.url);
      if (!opened) throw new wb.WorkbenchInputError("未返回有效授权链接");
      toast.info("已在浏览器打开授权页，等待回调完成…");
      void desktop.oauthRelayWait(started.relayId).then(
        async (relayRes) => {
          if (relayRes?.ok) {
            await Promise.resolve(reload()).catch(() => {});
            toast.success("跨机账号重新登录已完成");
          } else if (relayRes && relayRes.status !== 499) {
            toast.error(relayRes.error || "跨机授权回调未完成");
          }
        },
        (err) => toast.error(wb.errorLabel(err)),
      );
      return;
    } catch (err) {
      void desktop.oauthRelayCancel?.(started.relayId);
      throw err;
    }
  }
  const res = await api.gatewayAccountLogin({ agent, ...(email ? { email } : {}) });
  const opened = await openAuthUrl(res.url);
  if (res.sessionId && typeof wb.saveGatewayLoginSession === "function") {
    wb.saveGatewayLoginSession(nodeId, agent, {
      sessionId: res.sessionId,
      state: (res.state as "running" | "completed" | "failed" | "cancelled") ?? "running",
      url: safeLoginUrl(res.url),
      userCode: res.userCode,
      relayToken: res.relayToken,
    });
  }
  if (!opened) openUsage();
}
