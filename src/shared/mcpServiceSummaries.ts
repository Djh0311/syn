/**
 * Crisp Chinese plain-language 1-line summaries for common external & built-in MCP services,
 * plus bilingual Chinese-to-English query tokenization shared by Syn Hub (account-gateway) and Kernel.
 */
export const MCP_SERVICE_SUMMARIES: Readonly<Record<string, string>> = {
  mobbin: "查真实产品 UI 界面与交互参考",
  "magic-patterns": "生成与探索前端 UI 组件原型",
  lovable: "快速搭建交互式 Web 应用原型",
  framer: "设计、编辑与发布网站页面",
  canva: "海报、配图与视觉模板设计",
  linear: "项目管理与任务单追踪",
  notion: "读写 Notion 文档与数据库",
  elevenlabs: "AI 语音合成、克隆与配音",
  runway: "AI 视频生成与剪辑处理",
  railway: "云端服务部署与日志运维",
  supabase: "数据库查询与后端存储管理",
  jam: "读取用户录屏与 Bug 现场日志",
  posthog: "产品埋点与用户行为数据分析",
  readwise: "检索阅读笔记与高亮剪藏",
  "syn-vault": "读写个人 Obsidian 知识库与精华笔记",
  "entire-review": "代码评审与会话轨迹回放",
  gflow: "工作流与任务编排",
  granola: "会议纪要与沟通记录检索",
  sentry: "线上报错与崩溃堆栈排查",
  github: "代码仓库、Issue 与 PR 操作",
  cloudflare: "域名、DNS 与边缘服务运维",
  resend: "程序化发送邮件",
  openrouter: "聚合外部模型余额与路由查询",
  telegram: "收发 Telegram 消息通知",
  box: "Simular Box 云端桌面与沙箱算力",
  devin: "云端工程代理任务查询",
  langsmith: "LLM 链路追踪与评测",
  higgsfield: "AI 创意视频生成",
  ploy: "部署与托管管理",
  textexpander: "常用文本片段检索",
  figma: "读取设计稿组件与页面结构",
  playwright: "浏览器自动化操作与页面抓取",
  context7: "检索最新开发库官方文档",
  vercel: "前端部署与预览环境管理",
  slack: "检索与发送 Slack 频道消息",
  stripe: "支付、订阅与账单数据查询",
  airtable: "读写 Airtable 多维表格",
  firecrawl: "网页抓取与结构化提取",
  replit: "在线代码沙箱与快速部署",
  "syn-local": "Syn 本机无状态能力总入口（知识库、工具箱、运维、续费、Manus、网关用量）",
};

const COMPACT_SUMMARIES: ReadonlyMap<string, string> = new Map(
  Object.entries(MCP_SERVICE_SUMMARIES).map(([key, summary]) => [key.replace(/-/g, ""), summary]),
);

const PREFIX_CANDIDATES: ReadonlyArray<readonly [string, string]> = Object.entries(MCP_SERVICE_SUMMARIES)
  .filter(([key]) => key.length >= 4)
  .sort((a, b) => b[0].length - a[0].length);

const WRAPPER_PREFIX_RE = /^(?:mcp-server-|mcp-|server-|service-)+/;
const WRAPPER_SUFFIX_RE = /(?:-mcp-server|-mcp|-server|-service|-official)+$/;

export function normalizeMcpServiceKey(idOrName: string): string {
  return idOrName
    .trim()
    .toLowerCase()
    .replace(/[\s_./()[\]]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function describeMcpService(idOrName: string): string | undefined {
  if (!idOrName || typeof idOrName !== "string") return undefined;
  const normalized = normalizeMcpServiceKey(idOrName);
  if (!normalized) return undefined;

  const direct = MCP_SERVICE_SUMMARIES[normalized];
  if (direct) return direct;

  const stripped = normalized.replace(WRAPPER_PREFIX_RE, "").replace(WRAPPER_SUFFIX_RE, "");
  if (stripped) {
    const byStripped = MCP_SERVICE_SUMMARIES[stripped];
    if (byStripped) return byStripped;

    const byCompact = COMPACT_SUMMARIES.get(stripped.replace(/-/g, ""));
    if (byCompact) return byCompact;

    for (const [key, summary] of PREFIX_CANDIDATES) {
      if (stripped.startsWith(key + "-")) return summary;
    }
  }

  const byCompactRaw = COMPACT_SUMMARIES.get(normalized.replace(/-/g, ""));
  if (byCompactRaw) return byCompactRaw;

  return undefined;
}

const QUERY_SEPARATOR_RE = /[\s,，、/|+]+/;

export function tokenizeCatalogQuery(query: string): string[] {
  if (!query || typeof query !== "string") return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.trim().toLowerCase().split(QUERY_SEPARATOR_RE)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    tokens.push(raw);
  }
  return tokens;
}

/**
 * Bilingual concept dictionary allowing Chinese queries in `find_tools` to match
 * English MCP tool names, descriptions, and service IDs reliably.
 */
const ZH_TO_EN_CONCEPTS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/设计稿|设计|视觉|排版|组件|原型|界面/, ["design", "ui", "component", "frame", "layout", "figma", "framer", "mobbin", "prototype", "style"]],
  [/网页|网站|页面|落地页|建站/, ["page", "site", "website", "web", "framer", "lovable", "html", "cms", "url"]],
  [/配音|语音|声音|朗读|克隆音色|音频/, ["voice", "speech", "tts", "audio", "sound", "clone", "elevenlabs"]],
  [/视频|剪辑|画面|动画|短片/, ["video", "clip", "render", "generation", "runway", "higgsfield", "media"]],
  [/数据库|数据表|表结构|查询表|sql/, ["database", "db", "sql", "table", "query", "schema", "supabase", "postgres", "row"]],
  [/知识库|笔记|精华|黑曜石|记忆|文档/, ["kb", "vault", "note", "obsidian", "doc", "page", "notion", "memory", "readwise"]],
  [/剪藏|高亮|读书|书签/, ["highlight", "book", "article", "clip", "readwise"]],
  [/部署|上线|发布|容器|服务器|云端/, ["deploy", "deployment", "publish", "release", "service", "railway", "vercel", "cloudflare", "env"]],
  [/日志|报错|崩溃|异常|排障|堆栈|监控/, ["log", "logs", "error", "issue", "crash", "trace", "event", "sentry", "jam", "monitor"]],
  [/邮件|发信|邮箱/, ["email", "mail", "send", "resend", "inbox"]],
  [/消息|通知|群发|机器人|频道/, ["message", "send", "chat", "channel", "notify", "telegram", "slack"]],
  [/任务|工单|项目|看板|排期|待办/, ["issue", "task", "ticket", "project", "team", "cycle", "linear", "gflow", "todo", "manus"]],
  [/代码|仓库|提交|分支|评审|回放/, ["repo", "repository", "code", "commit", "branch", "pull", "pr", "review", "github", "entire"]],
  [/域名|解析|路由|证书/, ["domain", "dns", "record", "zone", "worker", "cloudflare", "cert"]],
  [/支付|账单|订阅|续费|发票|收款/, ["payment", "invoice", "subscription", "customer", "charge", "billing", "stripe", "renewal"]],
  [/多维表|表格|字段/, ["base", "table", "record", "field", "airtable"]],
  [/爬虫|抓取|提取网页|搜索网页/, ["scrape", "crawl", "extract", "search", "fetch", "firecrawl", "web"]],
  [/评测|追踪|链路|提示词/, ["run", "trace", "dataset", "prompt", "eval", "langsmith"]],
  [/埋点|转化|漏斗|统计|分析/, ["event", "insight", "funnel", "analytics", "person", "posthog"]],
  [/会议|纪要|录音/, ["meeting", "transcript", "note", "granola"]],
  [/余额|额度|用量|账号|网关/, ["quota", "usage", "balance", "credits", "account", "gateway", "openrouter"]],
  [/工具箱|脚本|本机工具|命令行/, ["tool", "toolbox", "script", "run_tool", "list_tools", "cli"]],
  [/发片|投稿|存草稿|草稿箱|预检|抖音|小红书|带货/, ["media", "media-pub", "media-publisher", "publish", "draft", "preflight", "douyin", "xiaohongshu", "video"]],
  [/技能|规程|手册/, ["skill", "global_skill", "workflow", "guide"]],
];

export function expandBilingualQueryConceptGroups(query: string): string[][] {
  const rawTokens = tokenizeCatalogQuery(query);
  if (rawTokens.length === 0) return [];

  const groups: string[][] = [];
  for (const token of rawTokens) {
    const candidates = new Set<string>([token]);
    for (const [pattern, enTerms] of ZH_TO_EN_CONCEPTS) {
      if (pattern.test(token)) {
        for (const en of enTerms) candidates.add(en);
      }
    }
    // If single CJK string contains multiple 2-char Chinese words (e.g. "网页设计" or "语音合成") without spaces,
    // check which concept groups matched; if >=2 distinct concept groups matched, keep union or split if needed.
    groups.push([...candidates]);
  }
  return groups;
}
