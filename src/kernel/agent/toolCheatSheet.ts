import { GatewayMcpConnection, type ThreadRecord } from "../../shared/protocol";
import type { Entry } from "../acpEntries";
import { describeMcpService, normalizeMcpServiceKey } from "../mcpServiceSummaries";
import type { EngineHost } from "./types";

const DEFAULT_LOOPBACK_TIMEOUT_MS = 400;
const MAX_ITEMS_PER_GROUP = 10;
const MAX_CUSTOM_DESC_CHARS = 28;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WRAPPER_PREFIX_RE = /^(?:mcp-server-|mcp-|server-|service-)+/;
const WRAPPER_SUFFIX_RE = /(?:-mcp-server|-mcp|-server|-service|-official)+$/;

type GroupId = "design" | "media" | "knowledge" | "dev" | "other";

const GROUP_META: ReadonlyArray<{ id: GroupId; label: string; keys: ReadonlySet<string> }> = [
  { id: "design", label: "设计/原型/视觉", keys: new Set(["mobbin", "magic-patterns", "lovable", "framer", "canva", "figma"]) },
  { id: "media", label: "音视频/创作", keys: new Set(["elevenlabs", "runway", "higgsfield"]) },
  {
    id: "knowledge",
    label: "知识/文档/协作",
    keys: new Set([
      "syn-vault", "notion", "linear", "readwise", "granola", "gflow",
      "telegram", "resend", "box", "textexpander", "slack", "airtable",
    ]),
  },
  {
    id: "dev",
    label: "开发/数据/运维",
    keys: new Set([
      "github", "entire-review", "supabase", "railway", "cloudflare", "sentry",
      "jam", "posthog", "devin", "langsmith", "openrouter", "ploy", "vercel",
      "playwright", "context7", "stripe", "firecrawl",
    ]),
  },
  { id: "other", label: "其他已就绪外部 MCP", keys: new Set() },
];

interface SessionMcpLike {
  name?: unknown;
  url?: unknown;
  description?: unknown;
}

export interface ToolCheatSheetContext {
  host: Pick<EngineHost, "dir" | "meta" | "servers" | "getMcpProvider">;
  thread: ThreadRecord;
  entry: Pick<Entry, "id" | "capabilities">;
  gatewayConnections?: readonly GatewayMcpConnection[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function parseLoopbackOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function canonicalKey(idOrName: string): string {
  const norm = normalizeMcpServiceKey(idOrName);
  return norm.replace(WRAPPER_PREFIX_RE, "").replace(WRAPPER_SUFFIX_RE, "") || norm;
}

function classifyServiceGroup(id: string, name: string): GroupId {
  const candidates = [canonicalKey(id), canonicalKey(name)].filter(Boolean);
  for (const group of GROUP_META) {
    if (group.id === "other") continue;
    for (const candidate of candidates) {
      if (group.keys.has(candidate)) return group.id;
      for (const key of group.keys) {
        if (key.length >= 4 && (candidate.startsWith(key + "-") || candidate.replace(/-/g, "") === key.replace(/-/g, ""))) {
          return group.id;
        }
      }
    }
  }
  return "other";
}

function formatServiceToken(id: string, name: string, rawDescription?: string): string {
  const label = id || name;
  const cleaned = rawDescription?.replace(/\s+/g, " ").trim();
  const custom =
    cleaned && cleaned.toLowerCase() !== id.toLowerCase() && cleaned.toLowerCase() !== name.toLowerCase()
      ? cleaned.length > MAX_CUSTOM_DESC_CHARS
        ? cleaned.slice(0, MAX_CUSTOM_DESC_CHARS - 1) + "…"
        : cleaned
      : undefined;
  const summary = describeMcpService(id) ?? describeMcpService(name) ?? custom;
  return summary ? `\`${label}\`（${summary}）` : `\`${label}\``;
}

function isGatewayMcpReady(conn: GatewayMcpConnection): boolean {
  return conn.enabled && (conn.status === "connected" || conn.status === "authorized_idle" || conn.status === "stopped");
}

async function readLoopbackGatewayConnections(
  origin: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GatewayMcpConnection[] | null> {
  try {
    const response = await fetchImpl(`${origin}/api/mcp/connections`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { connections?: unknown };
    if (!Array.isArray(payload?.connections)) return null;
    const rows: GatewayMcpConnection[] = [];
    for (const item of payload.connections) {
      const parsed = GatewayMcpConnection.safeParse(item);
      if (parsed.success) rows.push(parsed.data);
    }
    return rows;
  } catch {
    return null;
  }
}

function formatCappedItems(items: readonly string[]): string {
  const shown = items.slice(0, MAX_ITEMS_PER_GROUP).join("；");
  return items.length > MAX_ITEMS_PER_GROUP ? `${shown} 等共 ${items.length} 项` : shown;
}

function formatOmittedNote(needsAuthCount: number, otherOmittedCount: number): string {
  const parts: string[] = [];
  if (needsAuthCount > 0) parts.push(`${needsAuthCount} 个需授权`);
  if (otherOmittedCount > 0) parts.push(`${otherOmittedCount} 个停用/异常`);
  return parts.length ? `（已省略 ${parts.join("、")}服务）` : "";
}

/**
 * Builds a concise, token-frugal opening tool & external MCP cheat sheet for Turn 1 of a new thread.
 * Reads live ready syn-hub MCP status via fast loopback in-memory endpoint with safe non-blocking fallback.
 */
export async function buildOpeningToolCheatSheet(ctx: ToolCheatSheetContext): Promise<string | null> {
  if (!ctx.entry.capabilities.mcp) return null;

  const disabledMcpNames = new Set(ctx.host.meta.read().threads[ctx.thread.threadId]?.disabledMcpNames ?? []);
  const rawSessionServers = (ctx.host.getMcpProvider()?.(ctx.thread) ?? []) as SessionMcpLike[];
  const enabledSessionServers = rawSessionServers.filter((srv) => {
    const name = typeof srv?.name === "string" ? srv.name : "";
    return Boolean(name) && !disabledMcpNames.has(name);
  });

  const synHubServer = enabledSessionServers.find((srv) => srv.name === "syn-hub");
  const synHubOrigin = parseLoopbackOrigin(synHubServer?.url);
  const hasSynHub = Boolean(synHubServer) || (ctx.gatewayConnections !== undefined && !disabledMcpNames.has("syn-hub"));
  const directMcps = enabledSessionServers.filter((srv) => srv.name !== "syn" && srv.name !== "syn-hub");
  const hasBuiltinSyn =
    (ctx.host.servers as SessionMcpLike[]).some((srv) => srv?.name === "syn") ||
    enabledSessionServers.some((srv) => srv.name === "syn");

  if (!hasSynHub && directMcps.length === 0) return null;

  let gatewayConnections: readonly GatewayMcpConnection[] | null = null;
  if (hasSynHub) {
    gatewayConnections =
      ctx.gatewayConnections !== undefined
        ? ctx.gatewayConnections
        : synHubOrigin
          ? await readLoopbackGatewayConnections(
              synHubOrigin,
              ctx.fetchImpl ?? fetch,
              ctx.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS,
            )
          : null;
  }

  const readyGateway: GatewayMcpConnection[] = [];
  let needsAuthCount = 0;
  let otherOmittedCount = 0;
  for (const conn of gatewayConnections ?? []) {
    if (isGatewayMcpReady(conn)) readyGateway.push(conn);
    else if (conn.enabled && conn.status === "needs_auth") needsAuthCount++;
    else otherOmittedCount++;
  }

  const seenKeys = new Set<string>();
  const grouped = new Map<GroupId, string[]>();
  for (const conn of readyGateway) {
    const key = canonicalKey(conn.id || conn.name);
    if (key) seenKeys.add(key);
    const groupId = classifyServiceGroup(conn.id, conn.name);
    const list = grouped.get(groupId) ?? [];
    list.push(formatServiceToken(conn.id, conn.name, conn.description));
    grouped.set(groupId, list);
  }

  const directTokens: string[] = [];
  for (const srv of directMcps) {
    const name = String(srv.name);
    const key = canonicalKey(name);
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    directTokens.push(formatServiceToken(name, name, typeof srv.description === "string" ? srv.description : undefined));
  }

  const lines: string[] = [
    "## Syn 已就绪工具与外部 MCP 速查卡",
    "遇到界面/原型设计、竞品参考、配音出图、代码评审、查知识库/项目任务、线上排障等需求时，优先主动调用 `syn-hub`（`find_tools` → `call_tool`）或 `execute_code` 批量只读编排及 `syn` 内置直连能力，无需等待用户提醒。",
  ];
  if (hasBuiltinSyn) {
    lines.push(
      "- **Syn 内置核心（`syn`）**：`kb_search`/`kb_read`（检索与读取知识库）；`record_project_fact`（本人明确确认项目进展时按同一 topicKey 更新状态，不代替授权）；`browser_inspect`/`browser_act`（内置多 Space 浏览器快照与操作；本机可用原版 ego-browser 时优先调原版，也可按需任选）；`spawn_subagent`/`wait_threads`（派工与等待；非敏感批量调查/施工/测试优先调 `spawn_subagent` 走纯苦力，主管在任务书中直给目标与红线，勿误拿原生 AGY 子代理当苦力烧自有额度）；`gateway_realtime_state`（账号池实时额度）；`list_capability_catalog`（检索能力目录）；`run_tool`（运行工具箱脚本）；经 `invoke_capability` 按目录 id 调用「propose_ai_idea」（仅极高价值、有硬证据且直击主业痛点，严禁自嗨）与「kb_recall_cite」（任一项目定稿/成品真实采用主动召回的外部剪藏时回记一次引用，防 30 天误停推）",
    );
  }
  for (const meta of GROUP_META) {
    const items = grouped.get(meta.id);
    if (items?.length) lines.push(`- **${meta.label}（\`syn-hub\`）**：${formatCappedItems(items)}`);
  }
  if (directTokens.length > 0) lines.push(`- **直连外部 MCP**：${formatCappedItems(directTokens)}`);
  if (hasSynHub) {
    const omittedNote = formatOmittedNote(needsAuthCount, otherOmittedCount);
    lines.push(
      readyGateway.length > 0
        ? `- **调用提示**：\`syn-hub\` 支持中英文 \`find_tools\` 检索、单步 \`call_tool\`、多步只读短代码编排 \`execute_code\`（含 \`syn-local\` 本机无状态能力总入口），已授权待连服务首次调用时自动连接${omittedNote}。`
        : `- **外部 MCP（\`syn-hub\`）**：可通过 \`find_tools\` 按中英文关键词发现已授权外部工具与 \`syn-local\` 本机无状态能力，支持 \`call_tool\` 单步调用与 \`execute_code\` 批量只读编排${omittedNote}。`,
    );
  }
  return lines.join("\n");
}
