import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Copy, MoreHorizontal, Plus, RefreshCw, RotateCcw, Upload } from "lucide-react";
import { toast } from "sonner";
import type { z } from "zod";
import { classifyToolForCodeMode } from "../../../shared/contracts/synHubCodeMode";
import type {
  GatewayMcpConnection,
  McpConnectionListItem,
  ProbeMcpResult,
} from "../../../shared/protocol";

type McpRecordItem = z.infer<typeof McpConnectionListItem>;
import { importMcpAuth, probeAllMcpServices } from "../../store/mcpClient";
import { errorLabel, governanceClient, invokeCapability, useNodeRead, useWorkbench } from "../../store/workbenchStore";
import {
  Btn,
  Card,
  Dot,
  EmptyState,
  Modal,
  SearchInput,
  Seg,
  Switch,
  Tag,
  cn,
  formatTime,
  useDismiss,
  useUiPersistedState,
} from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { ManusConfigDrawer } from "./ManusConfigDrawer";
import {
  type EditableMcpConnection,
  GatewayMcpLogin,
  MaskedFields,
  McpConnectionForm,
  SealedFieldForm,
  loginRequired,
  maskedTransportFields,
  transportLabel,
} from "./McpConnectionForm";
import { McpDetailDrawer } from "./McpDetailDrawer";
import { McpTransportConflictBanner } from "./McpTransportConflictBanner";
import { McpVendorIcon } from "./ResourceCards";

export { GatewayMcpLogin, transportLabel };

export type McpCategoryId = "knowledge" | "design" | "dev" | "infra" | "other";

export const MCP_CATEGORIES: { id: McpCategoryId; label: string }[] = [
  { id: "knowledge", label: "知识与协作" },
  { id: "design", label: "设计与创意" },
  { id: "dev", label: "开发与代码" },
  { id: "infra", label: "数据与云服务" },
  { id: "other", label: "其他工具" },
];

const CATEGORY_RULES: { id: Exclude<McpCategoryId, "other">; re: RegExp }[] = [
  {
    id: "knowledge",
    re: /\b(syn[-_ ]?vault|readwise|notion|granola|linear|telegram|textexpander|manus|slack|feishu|lark|obsidian|jira|confluence|dropbox|drive|calendar|mail|notes?|wiki|doc|kb)\b/i,
  },
  {
    id: "design",
    re: /\b(canva|framer|mobbin|figma|magic[-_ ]?patterns|runway|elevenlabs|higgsfield|midjourney|sketch|dribbble|adobe|blender|video|audio|image|design)\b/i,
  },
  {
    id: "dev",
    re: /\b(codegraph|github|gitlab|devin|replit|lovable|entire[-_ ]?review|gflow|jam|git|cursor|vscode|playwright|puppeteer|browser|chrome|xcode|codex|code|review|test)\b/i,
  },
  {
    id: "infra",
    re: /\b(box|supabase|railway|cloudflare|sentry|posthog|langsmith|openrouter|nebius|ploy|resend|vercel|aws|gcp|azure|postgres|mysql|sqlite|redis|mongo|datadog|stripe|analytics|db|sql|cloud)\b/i,
  },
];

export function classifyMcpCategory(item: {
  id?: string;
  name?: string;
  description?: string | null;
}): McpCategoryId {
  const hay = [item.id, item.name, item.description].filter(Boolean).join(" ");
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(hay)) return rule.id;
  }
  return "other";
}

type McpViewMode = "grid" | "table";
const isMcpCategoryFilter = (v: unknown): v is McpCategoryId | "all" =>
  v === "all" || v === "knowledge" || v === "design" || v === "dev" || v === "infra" || v === "other";
const isMcpViewMode = (v: unknown): v is McpViewMode => v === "grid" || v === "table";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isRecordBool = (v: unknown): v is Record<string, boolean> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export type DisplayMcpItem =
  | {
      kind: "manus";
      id: "manus";
      name: "manus";
      description: string;
      toolCount: number;
      configured?: boolean;
      lastTestOk?: boolean | null;
      lastTestedAt?: string | null;
    }
  | { kind: "record"; record: McpRecordItem };

export function humanizeMcpError(raw?: string | null): string {
  const clean = raw?.trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (lower.includes("mcp disconnected") || lower.includes("not connected") || lower === "disconnected") {
    return "连接已断开 · 点击重连";
  }
  if (lower.includes("deadline exceeded") || lower.includes("timed out") || lower.includes("timeout")) {
    return "连接超时 · 请检查网络或稍后重试";
  }
  if (lower.includes("enoent") || lower.includes("spawn ")) {
    return "未找到启动命令或运行环境 · 请检查配置";
  }
  if (lower.includes("connection closed") || lower.includes("exited with code") || lower.includes("epipe")) {
    return "本地服务进程意外退出 · 请查看配置或重连";
  }
  if (lower.includes("fetch failed") || lower.includes("econnrefused") || lower.includes("enotfound") || lower.includes("econnreset")) {
    return "服务暂不可达 · 请检查本地进程或接口地址";
  }
  if (lower.includes("unauthorized") || lower.includes("401") || lower.includes("403") || lower.includes("invalid_token")) {
    return "授权失效或无权限 · 点击重新授权";
  }
  if (/\b(?:502|503|504)\b/.test(lower)) {
    return "远端服务暂不可用 · 请稍后重试";
  }
  return clean;
}

const GENERIC_MCP_DESCRIPTIONS: Record<string, string> = {
  "syn-vault": "读写知识库文档、全文检索与结构更新",
  syn: "工作台能力、项目对话与知识库读写",
  readwise: "同步阅读高亮、Reader 文章与批注卡片",
  notion: "读写 Notion 页面、数据库与待办块",
  linear: "查询与创建议题、研发周期与路线图",
  granola: "读取会议纪要与行动项",
  telegram: "频道消息推送与机器人指令收发",
  textexpander: "检索与同步常用短语片段库",
  manus: "云端深度调研与任务委派，结果自动回传",
  slack: "读取频道消息与协作通知",
  feishu: "飞书文档、消息与审批协作",
  canva: "检索模板、导出封面与协作设计稿",
  framer: "编辑站点区块、CMS 集合与发布部署",
  mobbin: "检索大厂 App 交互流程与界面截图",
  figma: "读取设计稿节点、样式与切图导出",
  "magic-patterns": "按需求生成可交互前端界面方案",
  runway: "提交视频生成任务与拉取成片",
  elevenlabs: "高质量配音、音色克隆与额度查询",
  higgsfield: "AI 运镜与分镜视频生成",
  codegraph: "代码符号依赖图、调用链与源码定位",
  github: "读写代码仓库、PR 审查与 Issue 管理",
  devin: "委派云端异步开发会话并查询进度",
  replit: "管理云端沙箱、运行服务与实时日志",
  lovable: "同步全栈应用原型与预览链接",
  "entire-review": "大重构 PR 架构风险云端审查",
  gflow: "分支同步、合入流水线与发布追踪",
  jam: "读取录屏复现、控制台报错与网络包",
  playwright: "端到端浏览器操作、截图与断言核验",
  supabase: "查询数据库表、执行迁移与边缘函数日志",
  railway: "查看云服务部署、环境变量与容器日志",
  cloudflare: "管理 DNS 解析、Workers、R2 与证书状态",
  sentry: "追踪线上报错堆栈与发布健康度",
  posthog: "漏斗转化分析、事件查询与功能开关",
  langsmith: "Agent 调用链路追踪、评测集与耗时分析",
  openrouter: "模型路由、价格查询与余额核对",
  ploy: "云端快速预览部署与环境管理",
  resend: "事务邮件发送、域名验证与投递回执",
  vercel: "查看前端部署、域名与构建日志",
  stripe: "查询账单、订阅与支付流水",
};

function resolveMcpDescription(id: string, name: string, description?: string | null): string {
  const raw = description?.trim();
  if (raw) return raw;
  const normId = id.trim().toLowerCase();
  const normName = name.trim().toLowerCase();
  return (
    GENERIC_MCP_DESCRIPTIONS[normId] ??
    GENERIC_MCP_DESCRIPTIONS[normName] ??
    GENERIC_MCP_DESCRIPTIONS[normId.replace(/_/g, "-")] ??
    ""
  );
}

const isLockedRecord = (c: McpRecordItem): boolean => "locked" in c && c.locked === true;

function categoryOfItem(item: DisplayMcpItem): McpCategoryId {
  if (item.kind === "manus") return "knowledge";
  return classifyMcpCategory({
    id: item.record.id,
    name: item.record.name,
    description: "description" in item.record ? item.record.description : undefined,
  });
}

/** Shared deduplicated MCP display list (used by both CapabilitiesView tab counter and McpPanel). */
export function buildMcpDisplayItems(
  records: readonly McpRecordItem[] | undefined,
  manusStatus?: { configured?: boolean; lastTestOk?: boolean | null; lastTestedAt?: string | null } | null,
): DisplayMcpItem[] {
  if (!records) return [];
  const seen = new Set<string>();
  const items: DisplayMcpItem[] = [];
  for (const record of records) {
    const key = record.id.trim().toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    items.push({ kind: "record", record });
  }
  items.push({
    kind: "manus",
    id: "manus",
    name: "manus",
    description: "云端深度调研与任务委派，结果自动回传",
    toolCount: 4,
    ...(manusStatus ? { configured: manusStatus.configured, lastTestOk: manusStatus.lastTestOk, lastTestedAt: manusStatus.lastTestedAt } : {}),
  });
  return items;
}

export function summarizeMcpDisplayItems(items: readonly DisplayMcpItem[]): { readyCount: number; total: number } {
  let readyCount = 0;
  for (const item of items) {
    if (getItemStatusInfo(item).ready) readyCount++;
  }
  return { readyCount, total: items.length };
}

export function getItemStatusInfo(item: DisplayMcpItem): {
  id: string;
  name: string;
  enabled: boolean;
  ready: boolean;
  abnormal: "error" | "warn" | null;
  subText: string;
  toolCount?: number | null;
  transportText: string;
  badge?: string;
  codeModeWrite?: boolean;
} {
  if (item.kind === "manus") {
    const configured = item.configured;
    if (configured === false) {
      return {
        id: "manus",
        name: "manus",
        enabled: false,
        ready: false,
        abnormal: "warn",
        subText: "未配置 API Key · 点击填写配置",
        toolCount: item.toolCount,
        transportText: "Syn 托管",
        badge: "未配置",
      };
    }
    if (configured === true && item.lastTestOk === false) {
      return {
        id: "manus",
        name: "manus",
        enabled: true,
        ready: false,
        abnormal: "error",
        subText: "连通性测试未通过 · 点击排查",
        toolCount: item.toolCount,
        transportText: "Syn 托管",
        badge: "Syn托管",
      };
    }
    if (configured === true && !item.lastTestedAt) {
      return {
        id: "manus",
        name: "manus",
        enabled: true,
        ready: false,
        abnormal: "warn",
        subText: "已配置密钥（尚未测试连通性）· 点击测试",
        toolCount: item.toolCount,
        transportText: "Syn 托管",
        badge: "待验证",
      };
    }
    return {
      id: "manus",
      name: "manus",
      enabled: configured !== undefined ? Boolean(configured) : true,
      ready: configured === true && item.lastTestOk === true,
      abnormal: configured === undefined ? null : null,
      subText: configured === undefined ? "状态待检测 · 点击查看配置" : `${item.toolCount} 工具 · ${item.description}`,
      toolCount: item.toolCount,
      transportText: "Syn 托管",
      badge: "Syn托管",
    };
  }
  const c = item.record;
  if (c.managedBy === "gateway") {
    const isErr = c.status === "error" || Boolean(c.lastError);
    const needsAuth = loginRequired(c.status);
    const unverifiedRemote = c.enabled && (c.transport === "http" || c.transport === "sse") && c.status === "stopped" && !c.lastCheckedAt;
    const ready = c.enabled && (c.status === "connected" || c.status === "authorized_idle");
    const abnormal: "error" | "warn" | null = isErr ? "error" : (needsAuth || unverifiedRemote) ? "warn" : null;
    const desc = resolveMcpDescription(c.id, c.name, c.description);
    const toolPart = typeof c.toolCount === "number" && c.toolCount > 0 ? `${c.toolCount} 工具` : null;
    let subText: string;
    if (isErr) {
      subText = humanizeMcpError(c.lastError) || humanizeMcpError(c.detail) || "连接异常 · 点击排查或重连";
    } else if (needsAuth) {
      subText = c.detail || "需要网页授权 · 点击登录";
    } else if (unverifiedRemote) {
      subText = "尚未验证连接 · 点击一键检测";
    } else if (!c.enabled) {
      subText = desc ? `已停用 · ${desc}` : "已停用";
    } else if (toolPart && desc) {
      subText = `${toolPart} · ${desc}`;
    } else if (desc) {
      subText = desc;
    } else if (toolPart) {
      subText = `${toolPart} · ${transportLabel(c.transport)}`;
    } else {
      subText = c.detail?.trim() || transportLabel(c.transport);
    }
    const codeModeWrite =
      Boolean(c.allowWrite) &&
      classifyToolForCodeMode({ serviceId: c.id, bareToolName: "create_item", serviceAllowWrite: true }).admitted;
    return {
      id: c.id,
      name: c.name,
      enabled: c.enabled,
      ready,
      abnormal,
      subText,
      toolCount: c.toolCount,
      transportText: transportLabel(c.transport),
      badge: c.custom ? "自定义" : undefined,
      codeModeWrite,
    };
  }
  if (c.locked) {
    return {
      id: c.id,
      name: `连接 ${c.id}`,
      enabled: false,
      ready: false,
      abnormal: "warn",
      subText: "凭据已锁定 · 点击重新填写凭据",
      toolCount: null,
      transportText: "本地加密",
      badge: "Syn托管",
    };
  }
  const enabled = c.enabled ?? true;
  const desc = resolveMcpDescription(c.id, c.name, c.description);
  return {
    id: c.id,
    name: c.name,
    enabled,
    ready: enabled,
    abnormal: null,
    subText: desc || transportLabel(c.transport.type),
    toolCount: null,
    transportText: transportLabel(c.transport.type),
    badge: "Syn托管",
  };
}

/** Legacy standalone row export kept compatible with existing MCP status tests. */
export function GatewayMcpRow({
  nodeId,
  connection: c,
  available,
  refresh,
}: {
  nodeId: string;
  connection: GatewayMcpConnection;
  available: boolean;
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const api = () => governanceClient(nodeId);
  const disabled = !available || busy;
  const remote = c.transport === "http" || c.transport === "sse";
  const canLogin = remote && (c.authType === "oauth" || (c.authType !== "headers" && loginRequired(c.status)));
  const status = !c.enabled ? "disabled" : c.status;
  const state = {
    disabled: "已停用",
    connected: "已连接",
    authorized_idle: "已授权 · 用时自动连接",
    needs_auth: "需要授权",
    error: "连接失败",
    stopped:
      c.transport === "stdio"
        ? "用时自动启动"
        : c.lastCheckedAt || c.detail === "当前空闲"
          ? "当前空闲"
          : "尚未连接",
    unknown: "状态未知",
  }[status];
  const dotColor = {
    connected: "bg-ok",
    authorized_idle: "bg-primary",
    needs_auth: "bg-warn",
    error: "bg-destructive",
    disabled: "bg-muted-foreground/35",
    stopped: "bg-muted-foreground/35",
    unknown: "bg-muted-foreground/35",
  }[status];
  const pillColor = {
    connected: "bg-ok/12 text-ok",
    authorized_idle: "bg-primary/10 text-primary",
    needs_auth: "bg-warn/12 text-warn",
    error: "bg-destructive/12 text-destructive",
    disabled: "text-muted-foreground",
    stopped: "text-muted-foreground",
    unknown: "text-muted-foreground",
  }[status];

  async function act(work: () => Promise<unknown>, genericError?: string) {
    setBusy(true);
    try {
      await work();
      refresh();
    } catch (error) {
      toast.error(genericError ?? errorLabel(error));
    } finally {
      setBusy(false);
    }
  }

  const hasDetails = Boolean(c.description || c.url || c.detail || c.lastError || c.lastCheckedAt || available);

  return (
    <Card
      data-testid="mcp-row"
      data-mcp-state={state}
      className={cn("flex h-full flex-col justify-between gap-2 p-3 transition-colors", !c.enabled && "opacity-65")}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span aria-hidden title={state} className={cn("mt-1.5 size-2 shrink-0 rounded-full", dotColor)} />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={cn("truncate text-[13px] font-medium", c.enabled ? "text-foreground" : "text-muted-foreground")}>
                {c.name}
              </span>
              {c.custom && <Tag>自定义</Tag>}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className={cn("shrink-0 rounded px-1.5 py-px text-[10.5px] font-medium", pillColor)}>
                {state}
              </span>
              {c.toolCount != null && <span className="num shrink-0">{c.toolCount} 个工具</span>}
              <span className="shrink-0 text-muted-foreground/75">{transportLabel(c.transport)}</span>
            </div>
          </div>
        </div>
        <div data-testid="mcp-row-actions" className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
          {available && (
            <>
              {c.enabled && (canLogin || (remote && c.url && c.authType === "none" && c.status === "stopped")) && (
                <GatewayMcpLogin nodeId={nodeId} serviceId={c.id} authenticated={c.authenticated} onAuthorized={refresh} />
              )}
              <Btn size="xs" disabled={disabled || !c.enabled} onClick={() => void act(() => api().reconnectMcpService(c.id))}>
                重连
              </Btn>
              <Switch
                checked={c.enabled}
                disabled={disabled}
                label={`启用 ${c.name}`}
                onCheckedChange={(enabled) => void act(() => api().updateMcpService(c.id, { enabled }))}
              />
            </>
          )}
        </div>
      </div>
      <McpTransportConflictBanner nodeId={nodeId} connection={c} available={available} onAligned={refresh} />
      {c.lastError && <p className="line-clamp-2 text-[11px] text-destructive/90">{humanizeMcpError(c.lastError)}</p>}
      {hasDetails && (
        <details className="text-[11px] text-muted-foreground">
          <summary className="inline-flex cursor-pointer select-none items-center gap-1 text-[11px] text-muted-foreground/70 hover:text-foreground">
            {available ? "更多与凭据" : "详情"}
          </summary>
          <div className="mt-1.5 space-y-2 rounded-md bg-background/50 p-2.5">
            {c.description && <p className="text-foreground/85">{c.description}</p>}
            {c.url && <p className="break-all font-mono text-[11px]">{c.url}</p>}
            {c.lastCheckedAt && <p>最近检查：{formatTime(c.lastCheckedAt)}</p>}
            {available && (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Btn size="xs" variant="outline" disabled={disabled || !c.enabled} onClick={() => void act(() => api().probeMcpService(c.id))}>
                    试连 / 刷新
                  </Btn>
                  {c.authenticated && (
                    <Btn size="xs" variant="outline" disabled={disabled} onClick={() => void act(() => api().logoutMcpService(c.id), "已退出 MCP 网页授权")}>
                      登出
                    </Btn>
                  )}
                </div>
                {(["headers", "env"] as const).map((field) => (
                  <SealedFieldForm
                    key={field}
                    field={field}
                    disabled={disabled}
                    save={(patch) => void act(() => api().updateMcpService(c.id, patch), "已更新凭据")}
                  />
                ))}
              </>
            )}
          </div>
        </details>
      )}
    </Card>
  );
}

export function McpPanel({
  nodeId,
  openTrash,
  hideSearch = false,
  createSeq = 0,
  onOpenManus,
}: {
  nodeId: string;
  openTrash?: () => void;
  hideSearch?: boolean;
  createSeq?: number;
  onOpenManus?: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [localManusOpen, setLocalManusOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [includeStdio, setIncludeStdio] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useDismiss(moreOpen, () => setMoreOpen(false), [moreRef]);

  useEffect(() => {
    if (createSeq > 0) setAddOpen(true);
  }, [createSeq]);

  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useUiPersistedState<McpCategoryId | "all">(
    "syn-ui:mcp-category-filter",
    "all",
    isMcpCategoryFilter,
  );
  const [onlyAbnormal, setOnlyAbnormal] = useUiPersistedState<boolean>(
    "syn-ui:mcp-only-abnormal",
    false,
    isBool,
  );
  const [viewMode, setViewMode] = useUiPersistedState<McpViewMode>(
    "syn-ui:mcp-view-mode",
    "grid",
    isMcpViewMode,
  );
  const [collapsedCats, setCollapsedCats] = useUiPersistedState<Record<string, boolean>>(
    "syn-ui:mcp-collapsed-cats",
    {},
    isRecordBool,
  );

  const wsRevision = useWorkbench((s) => s.mcpRevision);
  const nodeOnline = useWorkbench((s) => (nodeId ? s.nodes[nodeId]?.status === "online" : false));
  const refresh = () => setRevision((v) => v + 1);
  const list = useNodeRead(
    nodeId,
    revision + wsRevision,
    useCallback((signal) => governanceClient(nodeId).listMcpConnectionRecords(signal), [nodeId]),
  );
  const hub = useNodeRead(
    nodeId,
    revision + wsRevision,
    useCallback((signal) => governanceClient(nodeId).getMcpHubUrl(signal), [nodeId]),
  );
  const manusStatusRead = useNodeRead(
    nodeOnline ? nodeId : "",
    revision + wsRevision,
    useCallback(
      () => invokeCapability(nodeId, "manus_config_get", {}).then((r) => r.result as { configured?: boolean; lastTestOk?: boolean | null; lastTestedAt?: string | null }),
      [nodeId],
    ),
  );

  const allRecords = list?.data ?? [];
  const hubUrl = hub?.data?.url;
  const busy = !!busyId;
  const needle = query.trim().toLowerCase();

  // Shared deduplicated list with Manus integrated as a standard MCP entry.
  const displayItems = useMemo<DisplayMcpItem[]>(
    () => buildMcpDisplayItems(list?.data, manusStatusRead?.data),
    [list?.data, manusStatusRead?.data],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<McpCategoryId, number> = { knowledge: 0, design: 0, dev: 0, infra: 0, other: 0 };
    for (const item of displayItems) {
      counts[categoryOfItem(item)]++;
    }
    return counts;
  }, [displayItems]);

  const abnormalCount = useMemo(
    () => displayItems.filter((item) => getItemStatusInfo(item).abnormal !== null).length,
    [displayItems],
  );

  const activeCategoryTabs = useMemo(
    () => MCP_CATEGORIES.filter((cat) => categoryCounts[cat.id] > 0),
    [categoryCounts],
  );

  const filtered = useMemo(() => {
    return displayItems.filter((item) => {
      const info = getItemStatusInfo(item);
      const cat = categoryOfItem(item);
      if (categoryFilter !== "all" && cat !== categoryFilter) return false;
      if (onlyAbnormal && info.abnormal === null) return false;
      if (!needle) return true;
      const hay = [
        info.name,
        info.subText,
        info.transportText,
        cat,
        item.kind === "record" && "url" in item.record ? item.record.url : "",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [displayItems, categoryFilter, onlyAbnormal, needle]);

  const grouped = useMemo(() => {
    const rank = (item: DisplayMcpItem) => {
      const info = getItemStatusInfo(item);
      if (!info.enabled) return 5;
      if (info.abnormal === "error") return 2;
      if (info.abnormal === "warn") return 3;
      return 0;
    };
    return MCP_CATEGORIES.map((cat) => {
      const allInCat = displayItems.filter((item) => categoryOfItem(item) === cat.id);
      const items = filtered
        .filter((item) => categoryOfItem(item) === cat.id)
        .sort((a, b) => rank(a) - rank(b) || getItemStatusInfo(a).name.localeCompare(getItemStatusInfo(b).name));
      const readyCount = allInCat.filter((item) => getItemStatusInfo(item).ready).length;
      const errCount = items.filter((item) => getItemStatusInfo(item).abnormal === "error").length;
      const authCount = items.filter((item) => getItemStatusInfo(item).abnormal === "warn").length;
      return { ...cat, items, totalInCat: allInCat.length, readyCount, errCount, authCount };
    }).filter((g) => g.items.length > 0);
  }, [displayItems, filtered]);

  async function run(id: string, work: () => Promise<unknown>) {
    setBusyId(id);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      setBusyId("");
    }
  }

  async function toggleEnabled(item: DisplayMcpItem, next: boolean) {
    if (item.kind !== "record" || isLockedRecord(item.record)) return;
    const rec = item.record;
    await run(rec.id, async () => {
      if (rec.managedBy === "gateway") {
        await governanceClient(nodeId).updateMcpService(rec.id, { enabled: next });
      } else {
        await governanceClient(nodeId).updateMcpConnection(rec.id, { enabled: next });
      }
      toast.success(next ? `已开启 ${rec.name}` : `已停用 ${rec.name}`);
      refresh();
    });
  }

  async function removeLocal(id: string, name: string) {
    await run(id, async () => {
      await governanceClient(nodeId).deleteMcpConnection(id);
      toast.success(`已删除「${name}」，30 天内可在「历史与撤销 → 回收站」恢复`);
      refresh();
    });
  }

  function openItem(item: DisplayMcpItem) {
    if (item.kind === "manus") {
      if (onOpenManus) onOpenManus();
      else setLocalManusOpen(true);
      return;
    }
    setSelectedId(item.record.id);
  }

  const selectedRecord = selectedId ? allRecords.find((r) => r.id === selectedId) : undefined;
  const selectedCategoryLabel = selectedRecord
    ? MCP_CATEGORIES.find(
        (c) =>
          c.id ===
          classifyMcpCategory({
            id: selectedRecord.id,
            name: selectedRecord.name,
            description: "description" in selectedRecord ? selectedRecord.description : undefined,
          }),
      )?.label ?? "其他工具"
    : "";

  return (
    <div className="space-y-4 break-words">
      {/* Top Filter & Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div data-testid="mcp-category-tabs" className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="mcp-cat-tab-all"
            onClick={() => setCategoryFilter("all")}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
              categoryFilter === "all"
                ? "hairline bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            <span>全部</span>
            <span className="num text-[11px] opacity-70">({displayItems.length})</span>
          </button>
          {activeCategoryTabs.map((cat) => (
            <button
              key={cat.id}
              type="button"
              data-testid={`mcp-cat-tab-${cat.id}`}
              onClick={() => setCategoryFilter(cat.id)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs transition-colors",
                categoryFilter === cat.id
                  ? "hairline bg-card font-semibold text-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground",
              )}
            >
              <span>{cat.label}</span>
              <span className="num text-[11px] opacity-70">({categoryCounts[cat.id]})</span>
            </button>
          ))}
          <button
            type="button"
            data-testid="mcp-abnormal-toggle"
            onClick={() => setOnlyAbnormal((v) => !v)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs transition-colors",
              onlyAbnormal
                ? "border-destructive/40 bg-destructive/12 font-semibold text-destructive"
                : "border-destructive/20 text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {abnormalCount > 0 && <Dot c="bg-destructive" />}
            <span>仅看异常</span>
            <span className="num text-[11px]">({abnormalCount})</span>
          </button>
        </div>

        <div
          data-testid="mcp-toolbar-actions"
          className="flex w-full flex-wrap items-center justify-between gap-2 2xl:w-auto 2xl:justify-end"
        >
          {!hideSearch && (
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder="搜索 MCP 名称或用途…"
              aria-label="筛选 MCP 连接"
              data-testid="mcp-search-input"
              className="w-48 sm:w-52"
            />
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Seg
              value={viewMode}
              onChange={setViewMode}
              options={[
                { v: "grid", l: "网格" },
                { v: "table", l: "紧凑表格" },
              ]}
            />
            <Btn
              variant="solid"
              size="sm"
              data-testid="mcp-add-btn"
              disabled={busy}
              onClick={() => setAddOpen(true)}
            >
              <Plus size={13} aria-hidden="true" />
              添加 MCP
            </Btn>
            <Btn
              variant="outline"
              size="sm"
              data-testid="mcp-probe-all-btn"
              disabled={busy || !hubUrl}
              loading={busyId === "probe-all"}
              onClick={() =>
                void run("probe-all", async () => {
                  const result = await probeAllMcpServices(nodeId, { includeStdio });
                  refresh();
                  toast.success(
                    `检测完成：${result.checkedCount} 项已检，失败 ${result.failedCount} 项，跳过 ${result.skippedCount} 项`,
                  );
                })
              }
            >
              {busyId !== "probe-all" && <RefreshCw size={12} aria-hidden="true" />}
              一键检测
            </Btn>

            <div ref={moreRef} className="relative">
            <Btn
              variant="ghost"
              size="sm"
              aria-label="更多 MCP 操作"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </Btn>
            {moreOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-40 mt-1.5 w-60 rounded-xl border bg-popover p-1.5 text-xs shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-accent"
                  onClick={() => {
                    setMoreOpen(false);
                    void run("import-auth", async () => {
                      const res = await importMcpAuth(nodeId, { dryRun: false });
                      refresh();
                      toast.success(`已导入 ${res.importedCount} 项外部授权，跳过 ${res.skippedCount} 项`);
                    });
                  }}
                >
                  <Upload size={13} className="text-muted-foreground" aria-hidden="true" />
                  <span>导入外部客户端授权</span>
                </button>
                {hubUrl && (
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-accent"
                    onClick={() => {
                      setMoreOpen(false);
                      void navigator.clipboard?.writeText(hubUrl).then(
                        () => toast.success(`已复制 Hub 地址：${hubUrl}`),
                        () => toast.error("复制失败，请检查剪贴板权限"),
                      );
                    }}
                  >
                    <Copy size={13} className="text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">复制 Hub 地址</span>
                  </button>
                )}
                <div className="flex items-center justify-between rounded-lg px-2.5 py-2">
                  <span className="text-muted-foreground">检测包含本地命令</span>
                  <Switch
                    checked={includeStdio}
                    onCheckedChange={setIncludeStdio}
                    label="检测包含本地命令（stdio）"
                  />
                </div>
                {openTrash && (
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => {
                      setMoreOpen(false);
                      openTrash();
                    }}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>去回收站恢复已删连接</span>
                  </button>
                )}
              </div>
            )}
            </div>
          </div>
        </div>
      </div>

      {(error || list?.error) && <AlertBanner variant="error">{error || list?.error}</AlertBanner>}

      {!list && <p className="text-xs text-muted-foreground">正在读取 MCP 连接…</p>}

      {list?.data && displayItems.length === 0 && (
        <Card>
          <EmptyState
            title="还没有外部 MCP 工具"
            hint="添加常用服务连接后，对话里的智能体即可安全调用。"
            action={
              <Btn size="sm" variant="solid" onClick={() => setAddOpen(true)}>
                <Plus size={13} aria-hidden="true" />
                添加 MCP
              </Btn>
            }
          />
        </Card>
      )}

      {list?.data && displayItems.length > 0 && grouped.length === 0 && (
        <Card>
          <EmptyState
            title="没有匹配当前筛选条件的 MCP 服务"
            action={
              <Btn
                size="sm"
                variant="outline"
                onClick={() => {
                  setCategoryFilter("all");
                  setOnlyAbnormal(false);
                  setQuery("");
                }}
              >
                重置筛选
              </Btn>
            }
          />
        </Card>
      )}

      {grouped.length > 0 && (
        <div data-testid="mcp-list" className="space-y-4">
          {grouped.map((group) => {
            const isClosed = !!collapsedCats[group.id];
            return (
              <section key={group.id} data-testid={`mcp-group-${group.id}`} className="space-y-2.5">
                <button
                  type="button"
                  aria-expanded={!isClosed}
                  onClick={() =>
                    setCollapsedCats((prev) => ({ ...prev, [group.id]: !prev[group.id] }))
                  }
                  className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-secondary/70"
                >
                  {isClosed ? (
                    <ChevronRight size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="text-[13px] font-semibold text-foreground">{group.label}</span>
                  <span className="num text-[11.5px] text-muted-foreground">
                    {group.readyCount}/{group.totalInCat} 就绪
                    {group.items.length !== group.totalInCat ? ` · 显示 ${group.items.length}` : ""}
                  </span>
                  <div className="ml-auto flex items-center gap-1.5">
                    {group.errCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-destructive/12 px-2 py-0.5 text-[10.5px] font-semibold text-destructive">
                        <Dot c="bg-destructive" />
                        {group.errCount} 连接异常
                      </span>
                    )}
                    {group.authCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-warn/14 px-2 py-0.5 text-[10.5px] font-semibold text-warn">
                        <Dot c="bg-warn" />
                        {group.authCount} 待授权
                      </span>
                    )}
                  </div>
                </button>

                {!isClosed &&
                  (viewMode === "grid" ? (
                    <div
                      data-testid={`mcp-grid-${group.id}`}
                      className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                    >
                      {group.items.map((item) => {
                        const info = getItemStatusInfo(item);
                        const isGateway = item.kind === "record" && item.record.managedBy === "gateway";
                        const canSwitch =
                          item.kind === "record" &&
                          !isLockedRecord(item.record) &&
                          (!isGateway || !!hubUrl);
                        return (
                          <div
                            key={`${item.kind}:${info.id}`}
                            data-testid="mcp-row"
                            data-mcp-id={info.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => openItem(item)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openItem(item);
                              }
                            }}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-xl border border-border/80 bg-card px-3 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border hover:bg-accent/30 dark:shadow-none",
                              !info.enabled && "opacity-60",
                            )}
                          >
                            <McpVendorIcon id={info.id} name={info.name} alertKind={info.abnormal} />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <span title={info.name} className="truncate text-[12.8px] font-semibold text-foreground">
                                  {info.name}
                                </span>
                                {info.badge && <Tag>{info.badge}</Tag>}
                                {info.codeModeWrite && <Tag>Code Mode 可写</Tag>}
                              </div>
                              <div
                                title={info.subText}
                                className={cn(
                                  "truncate text-[11.2px]",
                                  info.abnormal === "error"
                                    ? "text-destructive"
                                    : info.abnormal === "warn"
                                      ? "text-warn"
                                      : "text-muted-foreground",
                                )}
                              >
                                {info.subText}
                              </div>
                            </div>
                            {canSwitch && (
                              <div
                                data-testid="mcp-row-actions"
                                className="shrink-0"
                                onClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => e.stopPropagation()}
                              >
                                <Switch
                                  checked={info.enabled}
                                  disabled={busyId === info.id}
                                  label={`切换 ${info.name}`}
                                  onCheckedChange={(next) => void toggleEnabled(item, next)}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div data-testid={`mcp-table-${group.id}`} className="overflow-hidden rounded-xl border bg-card">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b bg-secondary/45 text-[11px] font-semibold text-muted-foreground">
                            <th className="px-3 py-2">服务名称</th>
                            <th className="px-3 py-2">用途与状态</th>
                            <th className="px-3 py-2 text-right">工具数</th>
                            <th className="px-3 py-2">接入方式</th>
                            <th className="px-3 py-2 text-right">启用</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y">
                          {group.items.map((item) => {
                            const info = getItemStatusInfo(item);
                            const isGateway = item.kind === "record" && item.record.managedBy === "gateway";
                            const canSwitch =
                              item.kind === "record" &&
                              !isLockedRecord(item.record) &&
                              (!isGateway || !!hubUrl);
                            return (
                              <tr
                                key={`${item.kind}:${info.id}`}
                                data-testid="mcp-row"
                                data-mcp-id={info.id}
                                onClick={() => openItem(item)}
                                className={cn(
                                  "cursor-pointer transition-colors hover:bg-accent/30",
                                  !info.enabled && "opacity-60",
                                )}
                              >
                                <td className="px-3 py-2">
                                  <div className="flex items-center gap-2">
                                    <McpVendorIcon id={info.id} name={info.name} alertKind={info.abnormal} size="sm" />
                                    <span className="font-semibold text-foreground">{info.name}</span>
                                    {info.badge && <Tag>{info.badge}</Tag>}
                                    {info.codeModeWrite && <Tag>Code Mode 可写</Tag>}
                                    {info.abnormal === "error" && <Dot c="bg-destructive" />}
                                    {info.abnormal === "warn" && <Dot c="bg-warn" />}
                                  </div>
                                </td>
                                <td className="max-w-[340px] px-3 py-2">
                                  <span
                                    title={info.subText}
                                    className={cn(
                                      "block truncate text-[11.5px]",
                                      info.abnormal === "error"
                                        ? "text-destructive"
                                        : info.abnormal === "warn"
                                          ? "text-warn"
                                          : "text-muted-foreground",
                                    )}
                                  >
                                    {info.subText}
                                  </span>
                                </td>
                                <td className="num px-3 py-2 text-right text-muted-foreground">
                                  {info.toolCount != null ? info.toolCount : "—"}
                                </td>
                                <td className="px-3 py-2">
                                  <Tag>{info.transportText}</Tag>
                                </td>
                                <td
                                  className="px-3 py-2 text-right"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {canSwitch ? (
                                    <div data-testid="mcp-row-actions" className="inline-flex">
                                      <Switch
                                        checked={info.enabled}
                                        disabled={busyId === info.id}
                                        label={`切换 ${info.name}`}
                                        onCheckedChange={(next) => void toggleEnabled(item, next)}
                                      />
                                    </div>
                                  ) : (
                                    <span className="text-[11px] text-muted-foreground">内置</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ))}
              </section>
            );
          })}
        </div>
      )}

      {addOpen && (
        <Modal open wide title="添加外部 MCP 服务" onClose={() => setAddOpen(false)}>
          <McpConnectionForm
            nodeId={nodeId}
            close={() => setAddOpen(false)}
            saved={() => {
              setAddOpen(false);
              toast.success("已添加 MCP 连接");
              refresh();
            }}
          />
        </Modal>
      )}

      {selectedRecord && (
        <McpDetailDrawer
          nodeId={nodeId}
          item={selectedRecord}
          categoryLabel={selectedCategoryLabel}
          available={!!hubUrl}
          onClose={() => setSelectedId(null)}
          onRefresh={refresh}
          onRemoveLocal={removeLocal}
        />
      )}

      {localManusOpen && (
        <ManusConfigDrawer
          open={localManusOpen}
          onClose={() => {
            setLocalManusOpen(false);
            refresh();
          }}
          nodeId={nodeId}
        />
      )}
    </div>
  );
}
