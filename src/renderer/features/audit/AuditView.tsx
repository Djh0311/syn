import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, History, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { AuditRecord } from "../../../shared/protocol";
import { GavelHistorySection } from "./GavelHistorySection";
import {
  errorLabel,
  listAudit,
  listGavelTickets,
  listRedlines,
  listTrash,
  restoreTrashItem,
  undoAudit,
  useNodeRead,
  usePageNode,
  useWorkbench,
  type NodeView,
} from "../../store/workbenchStore";
import {
  AlertBanner,
  Btn,
  Card,
  EmptyState,
  PageHeader,
  PageShell,
  PageSubBar,
  SearchInput,
  Seg,
  SelectMenu,
  Tag,
  cn,
  formatTime,
  useUiPersistedState,
} from "../../ui";
import { GavelCard, callerLabel, useClock } from "../../widgets/GavelModal";

/** 历史与撤销 only holds what protects the user: confirmations, the undoable record and the 30-day recycle bin. */
type Tab = "audit" | "trash" | "gavel";
const isAuditTab = (v: unknown): v is Tab => v === "gavel" || v === "audit" || v === "trash";

const kinds: Record<string, string> = {
  schedule: "定时任务",
  tool: "工具",
  bot: "助手",
  project: "项目",
  node: "机器",
  workflow: "工作流",
  renewal: "续费项",
  thread: "对话",
  generic: "其他",
  mcp: "外部工具连接",
};
const date = (value: string) => formatTime(value);

export { callerLabel };

const actionNames: Record<string, string> = {
  issue_token: "创建访问口令",
  revoke_token: "吊销访问口令",
  undo_action: "撤销一次操作",
  restore_trash_item: "从回收站恢复",
  confirm_gavel_ticket: "确认执行了一项操作",
  reject_gavel_ticket: "拒绝了一项操作",
  "gavel.confirm.post": "确认执行了一项操作",
  ack_notifications: "确认通知已读",
  update_settings: "修改系统设置",
  patch_settings: "修改系统设置",
  update_thread: "更新对话状态",
  archive_thread: "归档对话",
  unarchive_thread: "取消归档对话",
  create_thread: "新建对话",
  send_message: "发送对话消息",
  cancel_thread: "停止对话运行",
  steer_thread: "对话中插话引导",
  queue_message: "排队发送消息",
  fork_thread: "分叉新建对话",
  handoff_thread: "交接对话到其他智能体",
  distill_thread: "沉淀对话记忆",
  set_session_mcp: "调整本对话外部工具",
  "threads.messages.post": "发送对话消息",
  "threads.config-options.post": "调整对话模型或档位",
  "threads.retry-load.post": "重新加载对话",
  "threads.cancel.post": "停止对话运行",
  "threads.queue.patch": "调整排队消息",
  "bots.messages.post": "给机器人发消息",
  "session-history.post": "恢复历史会话",
  "terminals.post": "打开项目终端",
  "terminals.delete": "关闭项目终端",
  "entries.probe.post": "刷新智能体模型清单",
  "projects.attachments.post": "上传对话附件",
  "gateway.strategy.post": "更新账号分流策略",
  upgrade_apply: "升级组件版本",
  upgrade_rollback: "回退组件版本",
  desktop_upgrade_apply: "桌面端成对自升级",
  desktop_upgrade_rollback: "回退上一版",
  recover_module: "恢复后台模块",
  refresh_overview: "刷新每日总览",
  create_project: "添加项目",
  update_project: "修改项目设置",
  delete_project: "移除项目",
  create_bot: "新建机器人",
  update_bot: "修改机器人配置",
  delete_bot: "删除机器人",
  save_bot_recipe: "保存机器人配方",
  create_schedule: "新建定时任务",
  update_schedule: "修改定时任务",
  delete_schedule: "删除定时任务",
  run_schedule: "立即运行定时任务",
  create_tool: "添加工具箱脚本",
  update_tool: "修改工具箱脚本",
  delete_tool: "删除工具箱脚本",
  start_tool: "启动常驻工具",
  stop_tool: "停止常驻工具",
  run_tool: "运行一键工具",
  create_workflow: "新建工作流",
  update_workflow: "修改工作流",
  delete_workflow: "删除工作流",
  create_mcp_connection: "新增 MCP 连接",
  update_mcp_connection: "修改 MCP 连接",
  delete_mcp_connection: "删除 MCP 连接",
  update_mcp_service: "更新 MCP 服务配置",
  reconnect_mcp_service: "重连 MCP 服务",
  logout_mcp_service: "退出 MCP 授权",
  probe_mcp_service: "检测 MCP 服务",
  probe_all_mcp: "批量检测 MCP 服务",
  import_mcp: "导入 MCP 授权",
  gateway_mcp_probe: "检测 MCP 服务",
  gateway_mcp_reconnect: "重连 MCP 服务",
  create_renewal: "新增续费条目",
  update_renewal: "更新续费台账",
  delete_renewal: "删除续费条目",
  mark_renewal_renewed: "标记续费已完成",
  seed_renewals: "初始化续费台账",
  reconcile_renewals: "从网关对账续费台账",
  kb_write: "写入知识库文档",
  kb_edit: "编辑知识库文档",
  kb_publish: "发布知识库改动",
  kb_sync: "同步知识库",
  kb_rollback: "回退知识库修改",
  memory_distill: "整理记忆沉淀",
  whoami_apply: "应用《我是谁》修改",
  overview_decide: "确认总览待定项",
  overview_accept: "验收通过总览条目",
  overview_reject: "驳回总览条目",
  morning_decide: "确认晨报待定项",
  ops_scan_run: "执行服务器巡检",
  ops_kb_summary_write: "写入巡检摘要到知识库",
  ops_backup_trigger: "触发数据备份",
  ops_service_restart: "重启运维服务",
  ops_service_start: "启动运维服务",
  ops_service_stop: "停止运维服务",
  ops_config_update: "更新运维监控配置",
  ops_remote_machine_upsert: "添加或更新设备页服务器",
  ops_remote_machine_delete: "移除设备页服务器",
  ops_alerts_dispatch: "推送运维告警",
  ops_certs_sync: "同步证书到期到续费台账",
  ops_memory_release: "释放 Syn 空闲内存",
  g4_call: "调用 G4 算力网关",
  cloud_compute_tasks: "查询云任务账本",
  cloud_task_dispatch: "派发云任务",
  cloud_task_finish: "收尾云任务",
  intel_radar_query: "查询情报雷达",
  gateway_quota_refresh: "刷新订阅额度",
  gateway_account_preferred: "设置首选账号",
  gateway_account_set_preferred: "设置首选账号",
  gateway_account_lock: "锁定/解锁账号",
  gateway_account_set_order: "调整账号优先级顺序",
  gateway_account_pool: "调整账号池状态",
  gateway_account_alias: "修改账号别名",
  gateway_account_delete: "删除网关账号",
  gateway_account_reset: "使用账号重置卡",
  gateway_routing_update: "更新分流策略",
  gateway_models_update: "更新模型渠道开关",
  gateway_vault_migrate: "迁移账号到加密库",
};

const verbs: Record<string, string> = {
  create: "新建",
  update: "修改",
  patch: "修改",
  delete: "删除",
  remove: "移除",
  start: "启动",
  stop: "停止",
  restart: "重启",
  run: "运行",
  trigger: "触发",
  save: "保存",
  set: "设置",
  reset: "重置",
  sync: "同步",
  check: "检查",
  probe: "检测",
  import: "导入",
  export: "导出",
  archive: "归档",
  restore: "恢复",
  toggle: "切换",
};

const objectNames: Record<string, string> = {
  ...kinds,
  thread: "对话",
  settings: "系统设置",
  setting: "系统设置",
  account: "账号",
  routing: "分流策略",
  model: "模型",
  models: "模型配置",
  kb: "知识库",
  memory: "记忆",
  overview: "总览",
  morning: "晨报",
  service: "服务",
  backup: "备份",
  alert: "告警",
  alerts: "告警",
  cert: "证书",
  certs: "证书",
  recipe: "机器人配方",
  vault: "加密凭据库",
  token: "访问口令",
};

function translateCapabilityId(cap: string): string | null {
  if (actionNames[cap]) return actionNames[cap];
  const parts = cap.toLowerCase().split(/[._:-]+/).filter(Boolean);
  if (parts.length >= 2) {
    const [first, second, third] = parts;
    if (verbs[first] && objectNames[second]) return verbs[first] + objectNames[second];
    if (objectNames[first] && verbs[second]) return verbs[second] + objectNames[first];
    if (third && verbs[second] && objectNames[third]) return verbs[second] + objectNames[third];
    if (first === "ops" && objectNames[second]) return "运维 · " + (third && verbs[third] ? verbs[third] : "操作") + objectNames[second];
    if (first === "gateway" && objectNames[second]) return "网关 · " + (third && verbs[third] ? verbs[third] : "管理") + objectNames[second];
    if (first === "kb" && verbs[second]) return verbs[second] + "知识库";
    if (first === "mcp" && verbs[second]) return verbs[second] + "外部工具连接";
  }
  return null;
}

export function auditSummary(record: AuditRecord) {
  if (record.summary !== record.capabilityId) {
    if (record.summary.startsWith("已撤销：")) {
      const rawCap = record.summary.slice("已撤销：".length).trim();
      const translated = translateCapabilityId(rawCap);
      return translated ? `已撤销：${translated}` : record.summary;
    }
    return record.summary;
  }
  if (record.undoSpec?.kind === "thread-unarchive") return "归档对话";
  return translateCapabilityId(record.capabilityId) ?? "系统操作";
}

export interface AuditEntityLookup {
  threadById: Map<string, string>;
  threadByShortId: Map<string, string>;
  projectById: Map<string, string>;
  projectByShortId: Map<string, string>;
  botById: Map<string, string>;
  toolById: Map<string, string>;
  scheduleById: Map<string, string>;
  workflowById: Map<string, string>;
}

/** Build a cross-node human-readable lookup table from workbench snapshots. */
export function buildAuditEntityLookup(nodes: readonly NodeView[], primaryNodeId?: string): AuditEntityLookup {
  const threadById = new Map<string, string>();
  const threadByShortId = new Map<string, string>();
  const projectById = new Map<string, string>();
  const projectByShortId = new Map<string, string>();
  const botById = new Map<string, string>();
  const toolById = new Map<string, string>();
  const scheduleById = new Map<string, string>();
  const workflowById = new Map<string, string>();

  const ordered = [...nodes].sort((a, b) => {
    const aPrimary = a.config.nodeId === primaryNodeId ? 1 : 0;
    const bPrimary = b.config.nodeId === primaryNodeId ? 1 : 0;
    if (aPrimary !== bPrimary) return bPrimary - aPrimary;
    return Number(b.status === "online") - Number(a.status === "online");
  });

  for (const node of ordered) {
    const snap = node.snapshot;
    if (!snap) continue;
    for (const t of snap.threads ?? []) {
      const tid = t.threadId?.trim();
      const title = t.title?.trim();
      if (!tid || !title) continue;
      if (!threadById.has(tid)) threadById.set(tid, title);
      const shortKey = tid.slice(0, 8).toLowerCase();
      if (shortKey.length >= 6 && !threadByShortId.has(shortKey)) {
        threadByShortId.set(shortKey, title);
      }
    }
    for (const p of snap.projects ?? []) {
      const pid = p.projectId?.trim();
      const name = p.name?.trim();
      if (!pid || !name) continue;
      if (!projectById.has(pid)) projectById.set(pid, name);
      const shortKey = pid.slice(0, 8).toLowerCase();
      if (shortKey.length >= 6 && !projectByShortId.has(shortKey)) {
        projectByShortId.set(shortKey, name);
      }
    }
    for (const b of snap.bots ?? []) {
      const bid = b.botId?.trim();
      const name = b.name?.trim();
      if (bid && name && !botById.has(bid)) botById.set(bid, name);
    }
    for (const tl of snap.tools ?? []) {
      const tlid = tl.toolId?.trim();
      const name = tl.name?.trim();
      if (tlid && name && !toolById.has(tlid)) toolById.set(tlid, name);
    }
    for (const sc of snap.schedules ?? []) {
      const sid = sc.scheduleId?.trim();
      const name = sc.name?.trim();
      if (sid && name && !scheduleById.has(sid)) scheduleById.set(sid, name);
    }
    for (const wf of snap.workflows ?? []) {
      const wfid = wf.id?.trim();
      const title = wf.title?.trim();
      if (wfid && title && !workflowById.has(wfid)) workflowById.set(wfid, title);
    }
  }

  return {
    threadById,
    threadByShortId,
    projectById,
    projectByShortId,
    botById,
    toolById,
    scheduleById,
    workflowById,
  };
}

const UUID_OR_LONG_HEX_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;

function shortenOpaqueId(rawId: string): string {
  const clean = rawId.trim();
  if (!clean) return "";
  if (UUID_OR_LONG_HEX_RE.test(clean)) return clean.slice(0, 8);
  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
}

function truncateTargetText(text: string, maxLen = 28): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function lookupThreadTitle(idPart: string, lookup?: AuditEntityLookup): string | undefined {
  if (!lookup || !idPart) return undefined;
  const clean = idPart.trim();
  return lookup.threadById.get(clean) ?? lookup.threadByShortId.get(clean.slice(0, 8).toLowerCase());
}

function lookupProjectName(idPart: string, lookup?: AuditEntityLookup): string | undefined {
  if (!lookup || !idPart) return undefined;
  const clean = idPart.trim();
  return lookup.projectById.get(clean) ?? lookup.projectByShortId.get(clean.slice(0, 8).toLowerCase());
}

const GATEWAY_TARGET_LABELS: Record<string, string> = {
  routing: "分流策略",
  strategy: "分流策略",
  accounts: "账号池",
  models: "模型渠道",
  vault: "凭据库",
};

export interface FormattedAuditTarget {
  label: string;
  tooltip: string;
  resolvedName?: string;
}

export function formatAuditTarget(
  target?: string | null,
  lookup?: AuditEntityLookup,
): FormattedAuditTarget | null {
  if (!target) return null;
  const raw = target.trim();
  if (!raw) return null;

  if (raw.startsWith("kb:")) {
    const first = raw.slice(3).split(",")[0]?.trim() ?? "";
    const base = first.split("/").pop() || first;
    return base ? { label: `知识库 · ${truncateTargetText(base)}`, tooltip: raw } : null;
  }
  if (raw === "settings.json") return { label: "系统设置", tooltip: raw };
  if (raw === "notifications:deliveries:ack") return { label: "通知状态", tooltip: raw };
  if (raw === "backup/latest" || raw.startsWith("backup/")) return { label: "数据备份", tooltip: raw };

  if (raw.startsWith("thread:")) {
    const tid = raw.slice(7).trim();
    const title = lookupThreadTitle(tid, lookup);
    return {
      label: `对话 · ${title ? truncateTargetText(title, 26) : shortenOpaqueId(tid)}`,
      tooltip: title ? `${title} (${raw})` : raw,
      resolvedName: title,
    };
  }
  if (raw.startsWith("对话 · ")) {
    const rest = raw.slice(5).trim();
    const title = lookupThreadTitle(rest, lookup);
    return {
      label: `对话 · ${title ? truncateTargetText(title, 26) : shortenOpaqueId(rest)}`,
      tooltip: title ? `${title} (${rest})` : raw,
      resolvedName: title,
    };
  }
  if (raw.startsWith("project:")) {
    const pid = raw.slice(8).trim();
    const name = lookupProjectName(pid, lookup);
    return {
      label: `项目 · ${name ? truncateTargetText(name, 26) : shortenOpaqueId(pid)}`,
      tooltip: name ? `${name} (${raw})` : raw,
      resolvedName: name,
    };
  }
  if (raw.startsWith("项目 · ")) {
    const rest = raw.slice(5).trim();
    const name = lookupProjectName(rest, lookup);
    return {
      label: `项目 · ${name ? truncateTargetText(name, 26) : shortenOpaqueId(rest)}`,
      tooltip: name ? `${name} (${rest})` : raw,
      resolvedName: name,
    };
  }
  if (raw.startsWith("bot:") || raw.startsWith("recipe:")) {
    const isRecipe = raw.startsWith("recipe:");
    const bid = raw.slice(isRecipe ? 7 : 4).trim();
    const name = lookup?.botById.get(bid);
    return {
      label: `${isRecipe ? "助手配方" : "助手"} · ${name ? truncateTargetText(name, 26) : shortenOpaqueId(bid)}`,
      tooltip: name ? `${name} (${raw})` : raw,
      resolvedName: name,
    };
  }
  if (raw.startsWith("schedule:")) {
    const sid = raw.slice(9).trim();
    const name = lookup?.scheduleById.get(sid);
    return {
      label: `定时任务 · ${name ? truncateTargetText(name, 26) : shortenOpaqueId(sid)}`,
      tooltip: name ? `${name} (${raw})` : raw,
      resolvedName: name,
    };
  }
  if (raw.startsWith("tool:")) {
    const tlid = raw.slice(5).trim();
    const name = lookup?.toolById.get(tlid);
    return {
      label: `工具 · ${name ? truncateTargetText(name, 26) : shortenOpaqueId(tlid)}`,
      tooltip: name ? `${name} (${raw})` : raw,
      resolvedName: name,
    };
  }
  if (raw.startsWith("workflow:")) {
    const wfid = raw.slice(9).trim();
    const title = lookup?.workflowById.get(wfid);
    return {
      label: `工作流 · ${title ? truncateTargetText(title, 26) : shortenOpaqueId(wfid)}`,
      tooltip: title ? `${title} (${raw})` : raw,
      resolvedName: title,
    };
  }
  if (raw.startsWith("mcp:")) return { label: `MCP · ${truncateTargetText(raw.slice(4), 26)}`, tooltip: raw };
  if (raw.startsWith("renewal:")) return { label: `续费 · ${truncateTargetText(raw.slice(8), 26)}`, tooltip: raw };
  if (raw.startsWith("gateway:")) {
    const sub = raw.slice(8).trim();
    const mapped = GATEWAY_TARGET_LABELS[sub.toLowerCase()] ?? truncateTargetText(sub, 26);
    return { label: `网关 · ${mapped}`, tooltip: raw };
  }
  if (/\.md$/i.test(raw)) {
    const base = raw.split("/").pop() || raw;
    return { label: truncateTargetText(base, 28), tooltip: raw };
  }

  const matchedThread = lookupThreadTitle(raw, lookup);
  if (matchedThread) {
    return { label: `对话 · ${truncateTargetText(matchedThread, 26)}`, tooltip: `${matchedThread} (${raw})`, resolvedName: matchedThread };
  }
  const matchedProject = lookupProjectName(raw, lookup);
  if (matchedProject) {
    return { label: `项目 · ${truncateTargetText(matchedProject, 26)}`, tooltip: `${matchedProject} (${raw})`, resolvedName: matchedProject };
  }
  const matchedBot = lookup?.botById.get(raw);
  if (matchedBot) {
    return { label: `助手 · ${truncateTargetText(matchedBot, 26)}`, tooltip: `${matchedBot} (${raw})`, resolvedName: matchedBot };
  }
  const matchedTool = lookup?.toolById.get(raw);
  if (matchedTool) {
    return { label: `工具 · ${truncateTargetText(matchedTool, 26)}`, tooltip: `${matchedTool} (${raw})`, resolvedName: matchedTool };
  }
  const matchedSchedule = lookup?.scheduleById.get(raw);
  if (matchedSchedule) {
    return { label: `定时任务 · ${truncateTargetText(matchedSchedule, 26)}`, tooltip: `${matchedSchedule} (${raw})`, resolvedName: matchedSchedule };
  }

  return {
    label: UUID_OR_LONG_HEX_RE.test(raw) ? raw.slice(0, 8) : truncateTargetText(raw, 36),
    tooltip: raw,
  };
}

export function formatAuditTargetPill(target?: string | null, lookup?: AuditEntityLookup): string | null {
  return formatAuditTarget(target, lookup)?.label ?? null;
}

const statusTag = {
  ok: ["已执行", "border border-ok/30 bg-ok/10 text-ok"],
  error: ["没有成功", "border border-destructive/30 bg-destructive/10 text-destructive"],
  undone: ["已撤销", ""],
} as const;

function remaining(expiresAt: string, now: number) {
  const ms = Date.parse(expiresAt) - now;
  if (ms <= 0) return "已过保留期，无法恢复";
  const hours = Math.ceil(ms / 3600000);
  return hours > 48 ? `还能恢复 ${Math.ceil(hours / 24)} 天` : `还能恢复 ${hours} 小时`;
}

export type AuditNavTarget =
  | { kind: "kb"; nodeId: string; relPath: string }
  | { kind: "thread"; nodeId: string; threadId: string }
  | { kind: "usage"; tab?: "usage" | "quota" | "route" | "accounts" }
  | { kind: "view"; view: "bots" | "toolbox" | "mcp" | "renewals" | "workflows" | "ops" | "settings" | "memory" };

export function resolveAuditTarget(
  r: AuditRecord,
  nodeId: string,
  threads: readonly { threadId: string }[] = [],
): AuditNavTarget | null {
  if (!nodeId) return null;
  if (r.undoSpec?.kind === "thread-unarchive") {
    return { kind: "thread", nodeId, threadId: r.undoSpec.threadId };
  }
  const raw = r.target?.trim();
  if (raw) {
    if (raw.startsWith("kb:")) {
      const p = raw.slice(3).split(",")[0]?.trim();
      if (p) return p === "续费与成本台账.md" ? { kind: "view", view: "renewals" } : { kind: "kb", nodeId, relPath: p };
    }
    if (raw.startsWith("thread:")) {
      const tid = raw.slice(7).trim();
      if (tid) return { kind: "thread", nodeId, threadId: tid };
    }
    if (raw.startsWith("mcp:")) return { kind: "view", view: "mcp" };
    if (raw.startsWith("bot:") || raw.startsWith("recipe:")) return { kind: "view", view: "bots" };
    if (raw.startsWith("tool:")) return { kind: "view", view: "toolbox" };
    if (raw.startsWith("renewal:")) return { kind: "view", view: "renewals" };
    if (raw.startsWith("workflow:")) return { kind: "view", view: "workflows" };
    if (raw === "settings.json") return { kind: "view", view: "settings" };
    if (raw.startsWith("backup/") || raw.includes("g4-call")) return { kind: "view", view: "ops" };
    if (/\.md$/i.test(raw)) {
      return raw === "续费与成本台账.md" ? { kind: "view", view: "renewals" } : { kind: "kb", nodeId, relPath: raw };
    }
    if (threads.some((t) => t.threadId === raw)) {
      return { kind: "thread", nodeId, threadId: raw };
    }
  }
  const cap = r.capabilityId.toLowerCase();
  if (cap.includes("renewal")) return { kind: "view", view: "renewals" };
  if (cap.includes("bot") || cap.includes("schedule")) return { kind: "view", view: "bots" };
  if (cap.includes("tool")) return { kind: "view", view: "toolbox" };
  if (cap.includes("mcp")) return { kind: "view", view: "mcp" };
  if (cap.includes("workflow")) return { kind: "view", view: "workflows" };
  if (cap.includes("kb") || cap.includes("memory") || cap.includes("whoami")) return { kind: "view", view: "memory" };
  if (cap.includes("gateway")) return { kind: "usage", tab: "accounts" };
  if (cap.includes("ops")) return { kind: "view", view: "ops" };
  if (cap.includes("setting") || cap.includes("token")) return { kind: "view", view: "settings" };
  return null;
}

type AuditCategory = "全部" | "仅可撤销" | "知识库" | "续费" | "对话" | "设置" | "系统";
const AUDIT_CATEGORIES: readonly AuditCategory[] = ["全部", "仅可撤销", "知识库", "续费", "对话", "设置", "系统"];

function classifyAuditRecord(r: AuditRecord): Exclude<AuditCategory, "全部" | "仅可撤销"> {
  const target = (r.target ?? "").toLowerCase();
  const cap = r.capabilityId.toLowerCase();
  if (target.startsWith("kb:") || /\.md$/i.test(target) || cap.includes("kb") || cap.includes("memory") || cap.includes("whoami")) {
    return "知识库";
  }
  if (target.startsWith("renewal:") || cap.includes("renewal")) {
    return "续费";
  }
  if (target.startsWith("thread:") || r.undoSpec?.kind === "thread-unarchive" || cap.includes("thread") || cap.includes("bot")) {
    return "对话";
  }
  if (target === "settings.json" || cap.includes("setting") || cap.includes("gateway")) {
    return "设置";
  }
  return "系统";
}

export default function AuditView({
  openSettings,
  trashFirst,
  onNavigate,
}: {
  openSettings?: () => void;
  trashFirst?: boolean;
  onNavigate?: (target: AuditNavTarget) => void;
} = {}) {
  const { nodeId, online, choose } = usePageNode();
  const defaultTab: Tab = trashFirst
    ? "trash"
    : online.some((n) => n.snapshot?.pendingGavels?.some((t) => t.expiresAt > Date.now()))
      ? "gavel"
      : "audit";
  const [tab, setTab] = useUiPersistedState<Tab>("syn-ui:audit-tab", defaultTab, isAuditTab);
  const [revision, refresh] = useState(0);
  const [query, setQuery] = useState("");
  const [auditCategory, setAuditCategory] = useState<AuditCategory>("全部");
  const [trashCategory, setTrashCategory] = useState<string>("全部");

  useEffect(() => {
    if (trashFirst) setTab("trash");
  }, [trashFirst, setTab]);

  const [busyId, setBusyId] = useState("");
  const allNodes = useWorkbench((s) => s.nodes);
  const auditVersion = useWorkbench((s) => s.auditVersion);
  const trashVersion = useWorkbench((s) => s.trashVersion);

  const entityLookup = useMemo(
    () => buildAuditEntityLookup(Object.values(allNodes), nodeId),
    [allNodes, nodeId],
  );

  const audit = useNodeRead(nodeId, auditVersion + revision, useCallback(() => listAudit(nodeId), [nodeId]));
  const trash = useNodeRead(nodeId, trashVersion + revision, useCallback(() => listTrash(nodeId), [nodeId]));
  const gavelTickets = useNodeRead(tab === "gavel" ? nodeId : "", revision, useCallback(() => listGavelTickets(nodeId), [nodeId]));
  const rules = useNodeRead(tab === "gavel" ? nodeId : "", revision, useCallback(() => listRedlines(nodeId), [nodeId]));
  const result = tab === "audit" ? audit : trash;
  const now = useClock(true, tab === "gavel" ? 1000 : 60000);

  async function act(id: string, run: () => Promise<unknown>, message: string) {
    setBusyId(id);
    try {
      await run();
      toast.success(message);
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setBusyId("");
      refresh((v) => v + 1);
    }
  }

  const pending = online.flatMap((n) =>
    (n.snapshot?.pendingGavels ?? []).filter((t) => t.expiresAt > now).map((ticket) => ({ node: n, ticket })),
  );
  const multi = online.length > 1;
  const currentNode = online.find((n) => n.config.nodeId === nodeId);
  const currentThreads = currentNode?.snapshot?.threads ?? [];

  const auditList = audit?.data ?? [];
  const trashList = trash?.data ?? [];

  const needle = query.trim().toLowerCase();
  const filteredAudit = useMemo(() => {
    return auditList.filter((r) => {
      if (auditCategory === "仅可撤销" && !(r.undoable && r.status === "ok")) return false;
      if (auditCategory !== "全部" && auditCategory !== "仅可撤销" && classifyAuditRecord(r) !== auditCategory) {
        return false;
      }
      if (!needle) return true;
      const effectiveTarget =
        r.target ?? (r.undoSpec?.kind === "thread-unarchive" ? `thread:${r.undoSpec.threadId}` : undefined);
      const formattedTarget = formatAuditTarget(effectiveTarget, entityLookup);
      const hay = [
        auditSummary(r),
        formattedTarget?.label ?? "",
        formattedTarget?.resolvedName ?? "",
        r.target ?? "",
        callerLabel(r.caller),
        r.capabilityId,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [auditList, auditCategory, entityLookup, needle]);

  const trashCategories = useMemo(() => {
    const present = [...new Set(trashList.map((r) => kinds[r.kind] ?? r.kind))];
    return ["全部", ...present];
  }, [trashList]);

  const effectiveTrashCategory = trashCategories.includes(trashCategory) ? trashCategory : "全部";

  const filteredTrash = useMemo(() => {
    return trashList.filter((r) => {
      const label = kinds[r.kind] ?? r.kind;
      if (effectiveTrashCategory !== "全部" && label !== effectiveTrashCategory) return false;
      if (!needle) return true;
      return `${r.title} ${label} ${r.kind}`.toLowerCase().includes(needle);
    });
  }, [trashList, effectiveTrashCategory, needle]);

  const tabs: { v: Tab; l: string }[] = [
    { v: "audit", l: audit?.data ? `操作记录 (${auditList.length})` : "操作记录" },
    { v: "trash", l: trash?.data ? `回收站 (${trashList.length})` : "回收站" },
    { v: "gavel", l: pending.length ? `待你确认 (${pending.length})` : "待你确认" },
  ];

  const header = (
    <PageHeader
      title="历史与撤销"
      sub="可撤销操作一键退回 · 回收站保留 30 天"
      right={
        multi && (
          <SelectMenu
            ariaLabel="机器"
            value={nodeId}
            options={online.map((n) => ({ value: n.config.nodeId, label: n.config.label }))}
            onChange={choose}
          />
        )
      }
    />
  );

  const subBar = (
    <PageSubBar
      left={<Seg className="max-w-full flex-wrap" value={tab} onChange={setTab} options={tabs} />}
      right={
        tab !== "gavel" ? (
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder={tab === "audit" ? "搜索操作记录、对象或发起方…" : "搜索回收站条目…"}
              aria-label={tab === "audit" ? "搜索操作记录" : "搜索回收站条目"}
              className="w-56"
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="分类筛选">
              {tab === "audit"
                ? AUDIT_CATEGORIES.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      aria-pressed={auditCategory === cat}
                      onClick={() => setAuditCategory(cat)}
                      className={cn(
                        "h-6 rounded-full border px-2.5 text-[11px] font-medium transition-colors",
                        auditCategory === cat
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {cat}
                    </button>
                  ))
                : trashCategories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      aria-pressed={effectiveTrashCategory === cat}
                      onClick={() => setTrashCategory(cat)}
                      className={cn(
                        "h-6 rounded-full border px-2.5 text-[11px] font-medium transition-colors",
                        effectiveTrashCategory === cat
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {cat}
                    </button>
                  ))}
            </div>
          </div>
        ) : (
          <span className="text-[11.5px] text-muted-foreground">高风险操作超时未处理将自动作废</span>
        )
      }
    />
  );

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell header={header} subBar={subBar}>
        <div className="w-full space-y-3">
          {!nodeId ? (
            <EmptyState
              icon={<ShieldCheck size={22} />}
              title="还没有在线的机器"
              hint="连接一台机器后，这里会显示它的操作记录和回收站。"
            />
          ) : (
            <>
              {tab === "gavel" && (
                <>
                  {pending.length === 0 ? (
                    <EmptyState
                      icon={<CheckCircle2 size={22} />}
                      title="没有需要你确认的操作"
                      hint="一切正常。AI 遇到高风险操作时会先在这里等你确认。"
                    />
                  ) : (
                    pending.map(({ node, ticket }) => (
                      <GavelCard
                        key={node.config.nodeId + ":" + ticket.id}
                        nodeId={node.config.nodeId}
                        label={node.config.label}
                        ticket={ticket}
                        now={now}
                      />
                    ))
                  )}
                  <GavelHistorySection
                    tickets={gavelTickets?.data}
                    loading={!gavelTickets}
                    error={gavelTickets?.error}
                    now={now}
                    onRetry={() => refresh((v) => v + 1)}
                  />
                  <details className="rounded-lg bg-secondary/40 px-3 py-2.5">
                    <summary className="cursor-pointer font-medium">AI 绝不会做的事（安全红线）</summary>
                    <ul className="mt-2.5 list-disc space-y-1 pl-5 text-xs text-foreground/90">
                      <li>删除、付费、切换服务、修改身份规则前，一定先停下来等你确认。</li>
                      <li>账号凭据只用于登录；日志、终端输出里的密钥会自动打码。</li>
                      <li>删掉的内容先进回收站，30 天内都能恢复。</li>
                    </ul>
                    {rules?.error ? (
                      <AlertBanner
                        variant="error"
                        className="mt-2"
                        action={
                          <Btn size="xs" onClick={() => refresh((v) => v + 1)}>
                            重试
                          </Btn>
                        }
                      >
                        {rules.error}
                      </AlertBanner>
                    ) : !rules?.data ? (
                      <p className="mt-2 text-xs text-muted-foreground">正在读取这台机器的红线…</p>
                    ) : (
                      rules.data.length > 0 && (
                        <>
                          <h3 className="mt-2.5 text-xs font-medium">这台机器额外执行的红线</h3>
                          <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-foreground/90">
                            {rules.data.map((rule) => (
                              <li key={rule.ruleId}>{rule.reason}</li>
                            ))}
                          </ul>
                        </>
                      )
                    )}
                  </details>
                </>
              )}

              {(tab === "audit" || tab === "trash") &&
                (result?.error ? (
                  <AlertBanner
                    variant="error"
                    action={
                      <Btn size="xs" onClick={() => refresh((v) => v + 1)}>
                        重试
                      </Btn>
                    }
                  >
                    {result.error}
                  </AlertBanner>
                ) : (
                  !result?.data && <p className="text-xs text-muted-foreground">正在读取…</p>
                ))}

              {tab === "audit" &&
                audit?.data &&
                (auditList.length === 0 ? (
                  <EmptyState
                    icon={<History size={22} />}
                    title="还没有操作记录"
                    hint="AI 或系统修改了内容后，会在这里留下记录。"
                  />
                ) : filteredAudit.length === 0 ? (
                  <EmptyState
                    icon={<History size={22} />}
                    title="没有匹配的操作记录"
                    action={
                      <Btn
                        variant="outline"
                        onClick={() => {
                          setQuery("");
                          setAuditCategory("全部");
                        }}
                      >
                        清除筛选
                      </Btn>
                    }
                  />
                ) : (
                  <div className="space-y-2">
                    {filteredAudit.map((r) => {
                      const navTarget = resolveAuditTarget(r, nodeId, currentThreads);
                      const effectiveTarget =
                        r.target ?? (r.undoSpec?.kind === "thread-unarchive" ? `thread:${r.undoSpec.threadId}` : undefined);
                      const targetMeta = formatAuditTarget(effectiveTarget, entityLookup);
                      return (
                        <Card
                          key={r.auditId}
                          data-audit-record={r.auditId}
                          className={cn(
                            "flex items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-accent/25",
                            r.status === "undone" && "opacity-70",
                          )}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Tag className={statusTag[r.status][1]}>{statusTag[r.status][0]}</Tag>
                              <span className="font-medium text-foreground">{auditSummary(r)}</span>
                              {targetMeta && (
                                <Tag
                                  title={targetMeta.tooltip}
                                  className="max-w-[280px] overflow-hidden"
                                >
                                  <span
                                    data-audit-target-pill
                                    title={targetMeta.tooltip}
                                    className="truncate"
                                  >
                                    {targetMeta.label}
                                  </span>
                                </Tag>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {date(r.createdAt)} · 发起方：{callerLabel(r.caller)}
                            </p>
                            {(r.target || r.beforeVersion || r.afterVersion) && (
                              <details className="text-xs text-muted-foreground">
                                <summary className="cursor-pointer select-none hover:text-foreground">改动详情</summary>
                                <div className="mt-1.5 space-y-0.5 rounded-md border bg-background/50 px-2.5 py-1.5 font-mono text-[11px]">
                                  {r.target && (
                                    <p className="break-all">
                                      {r.target.startsWith("kb:") ? "知识库文件：" + r.target.slice(3) : "对象：" + r.target}
                                    </p>
                                  )}
                                  {(r.beforeVersion || r.afterVersion) && (
                                    <p className="break-all">
                                      版本：{r.beforeVersion ?? "未记录"} → {r.afterVersion ?? "未记录"}
                                    </p>
                                  )}
                                </div>
                              </details>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {navTarget && (
                              <Btn
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  if (onNavigate) onNavigate(navTarget);
                                  else if (navTarget.kind === "view" && navTarget.view === "settings") openSettings?.();
                                }}
                              >
                                查看原对象 ↗
                              </Btn>
                            )}
                            {r.undoable && r.status === "ok" && (
                              <Btn
                                variant="outline"
                                size="xs"
                                loading={busyId === r.auditId}
                                disabled={!!busyId}
                                title="把这次修改退回到修改前的样子"
                                onClick={() => void act(r.auditId, () => undoAudit(nodeId, r.auditId), "已撤销这次操作")}
                              >
                                一键撤销
                              </Btn>
                            )}
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                ))}

              {tab === "trash" &&
                trash?.data &&
                (trashList.length === 0 ? (
                  <EmptyState
                    icon={<Trash2 size={22} />}
                    title="回收站是空的"
                    hint="删掉的定时任务、机器人、工具、项目等会在这里保留 30 天。"
                  />
                ) : filteredTrash.length === 0 ? (
                  <EmptyState
                    icon={<Trash2 size={22} />}
                    title="没有匹配的回收站条目"
                    action={
                      <Btn
                        variant="outline"
                        onClick={() => {
                          setQuery("");
                          setTrashCategory("全部");
                        }}
                      >
                        清除筛选
                      </Btn>
                    }
                  />
                ) : (
                  <div className="space-y-2">
                    {filteredTrash.map((r) => {
                      const expired = Date.parse(r.expiresAt) <= now;
                      return (
                        <Card
                          key={r.trashId}
                          data-trash-item={r.trashId}
                          className={cn("flex items-start gap-3 px-3.5 py-2.5", (expired || r.restoredAt) && "opacity-60")}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Tag>{kinds[r.kind] ?? r.kind}</Tag>
                              <span className="break-all font-medium text-foreground">{r.title}</span>
                              {r.restoredAt ? (
                                <Tag className="border border-ok/30 bg-ok/10 text-ok">已恢复</Tag>
                              ) : !expired ? (
                                <Tag className="border border-warn/30 bg-warn/10 text-warn">{remaining(r.expiresAt, now)}</Tag>
                              ) : null}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              删除于 {date(r.deletedAt)}
                              {expired && !r.restoredAt ? ` · ${remaining(r.expiresAt, now)}` : ""}
                            </p>
                          </div>
                          {!r.restoredAt && !expired && (
                            <Btn
                              variant="outline"
                              size="xs"
                              loading={busyId === r.trashId}
                              disabled={!!busyId}
                              onClick={() =>
                                void act(
                                  r.trashId,
                                  () => restoreTrashItem(nodeId, r.trashId),
                                  r.kind === "node"
                                    ? "机器已恢复。连接口令不会进回收站，请重新填写口令"
                                    : "已恢复到原处",
                                )
                              }
                            >
                              一键恢复
                            </Btn>
                          )}
                        </Card>
                      );
                    })}
                  </div>
                ))}
            </>
          )}
        </div>
      </PageShell>
    </main>
  );
}
