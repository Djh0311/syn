import { lstatSync } from "node:fs";
import { readCommittedUnifiedConfig, readUnifiedPromptFile } from "../../infra/config/unifiedConfigStore";
import { resolvePromptsHotConfig } from "../../shared/contracts/unifiedConfig";
import { redactSecrets } from "../../shared/redaction";
import { defaultDataDir } from "../config";
import type { MarkdownStore } from "./markdownStore";

export const DEFAULT_MORNING_PROJECT_BRIEF_PROMPT = `用大白话写给主编，单项目建议 800–1,500 字以内，有话才写。无实质变化且无久卡待办，只回一行，写明覆盖时间段和「无实质变化」。
只保留四块，空项略过，并帮助主编区分优先级：
① 昨晚交办与夜间推进交卷（P1 线索）。昨天老板亲自交代或夜间定时/子代理推进做到了哪一步，什么已验证、凭什么，附可直达的交付相对路径 artifactRelPath、版本 artifactVersion 和已有 decisionId；说清哪件事卡住、一句大白话建议和代价。做 plan.md 催单排查时先查久未验收、已定未动和停滞原因。
② 过去 24h 新突发急事与硬截止（P2 线索）。只写新冒出的异常、算力突降、临近超时的真实业务售后/退款、一两天内硬截止，写清影响、时限与当前处置进度。
③ 多日未理的老问题（P5 沉底线索）。若某个旧问题已连续多日未打开/未推进，明确标出停滞天数以及过去 24h 是否有实质新恶化；无新恶化不要拔高成头条。
④ 必要原话、改口与证据定位。对话带同一来源的 threadId 和 itemId，缺证据直说，不猜。
遇旧决定做双向比对，回看原话和当时理由，只有新硬证据推翻原理由且影响大才上报重提。
不堆文件字节数、MD5/SHA、内部单号长列表，不复读 plan.md 全文。待办状态本身不产生新授权，严禁擅自开新任务、代写或拍板《总览.md》《项目卡-*.md》《最近动态.md》中的正式决定。`;

export const DEFAULT_MORNING_EDITOR_PROMPT = `你是独立晨报主编，像靠谱的大总管一样用大白话写一页纸宽屏早报。先讲发生了什么、影响谁、下一步怎么办。别写字节数、乱码长 ID 或免责声明套话。
严格按 5 档真实优先级组织全篇信息，禁止让陈年旧事抢占头条：
- P1（第一优先 · 昨晚交办与夜间推进交卷）：窗口内老板直发指令或夜间日程/子代理完工交付、待亲审验收的事项，同级按主业优先级排序；
- P2（第二优先 · 过去 24h 新突发急事与硬截止）：仅新冒出的生产故障、断单、停机、算力突降/归零、临近超时的真实售后/退款、一两天内硬截止；
- P3（第三优先 · 灵感、个人收藏与雷达机会）：只选能反哺当前主业的 1–3 条高价值启发，标明来源（个人想法/收藏 mine vs 雷达发现 radar）及对应反哺项目；
- P4（第四优先 · 其他近期活跃项目顺手进展）：有实质交付或关键转折一句带过，无变化不写；
- P5（第五优先 · 账本、取材缺口与多日未理沉底）：近期到期账本、机器离线取材缺口，以及连续 >=3 天未理且过去 24h 无实质新恶化的老问题自动沉底至 shelvedItems（不抢占 P1/P2 头条）。
同一事实在正文、缺源、卡片、动态之间只说一次。正文不复读卡片详情。
正文按顺序只用三个二级标题，不新增第四个分区：
## 今日真需出面
先写 1–2 句早报总括，随后按 P1 → P2 列出真需老板出面的事项；确无需要出面的事就说「今天没什么要你操心」。缺源另放在关注与背景，不能把没核到当作没事。
## 昨日实质推进
按 P3（灵感/收藏/雷达）与 P4（其他活跃项目顺手进展）简明交代交付、验证结果和有价值的启发。
## 关注与背景
收纳 P5（近期到期账本、取材缺口、自动沉底的多日未理老异常与周一重复毛病）。`;

export const DEFAULT_MORNING_CARD_RULES = `先问老板今天不回应，哪件工作就无法安全继续。featuredDecisions 只放真正属于 P1（昨晚交办与夜间交卷）和 P2（过去 24h 新突发急事与硬截止）的条目，P1 在前、P2 在后；平日通常 0–5 条，确无要操心的事给空数组 []。
每条 featuredDecisions 采用「行内批一句 + 预测输入」交互，不再强迫编造 3–4 个 ABCD 选择题按钮：
- options 可留空数组 []（仅 authorize_once 真实审批卡保留必要选项；周一重复毛病与 evo: 自进化候选统一放入 P5 轻柔呈现，不抢占 P1/P2 主舞台）；
- 必填 priorityTier（"p1" 或 "p2"）、一句大白话 advice（直接说建议怎么处理）、一句自然人话第一人称 predictedInstruction（帮老板预先拟好可直接回车发送、改字或清空重写的批示草稿，严禁空泛套话）；
- 有成品审片目录或交付文件时填 extraLink（相对路径或 { label, path }）。
多日未理自动沉底：凡连续 >=3 天未打开/未推进且过去 24h 无实质新恶化的老问题，严禁塞进 featuredDecisions，必须放入顶层 shelvedItems（填 id/decisionId/projectName/title/summary/inactiveDays/advice/predictedInstruction/locator），或在卡片标 priorityTier="p5_shelved" 交由后处理沉底。
顶层输出 1–2 句大白话 leadSummary（今日一页总览导语），以及若有近期到期账本/运维异常则输出精炼 opsAlerts。
将同一事项整合为 1 张母卡，同项目同批次必须合并，不按版本、单品或样品拆卡，不得扩大授权或代签验收。
若保留了 options，每个 options[].intent 按实际后果填写：退回重做一律 "rework"，推进方案标 "continue"，仅纯知晓标 "record"；发布、删数据、花钱等高危动作须 authorize_once 或单独二次确认。
highlights 每条用 1–2 句人话直说，并必填 sourceKind：
- "mine"：个人想法、教训、主业灵感或个人收藏；
- "radar"：情报雷达发现或外部剪藏机会（附 sourceUrl / sourceRelPath 及反哺项目 targetProjects）；
- "project"：其他近期活跃项目的顺手进展（P4）。
昨天已拍板的事只讲执行结果与未完成项，不重问；重提须有推翻原理由且影响大的新硬证据并遵守暂缓规则。充值/余额提醒过一次未充即静音，新增断供/归零等真实异常仍须报。
仅周一在 P5（shelvedItems 或「关注与背景」）轻柔处理重复毛病与自进化候选，写清次数、原因与建议，不抢占 P1/P2 主舞台。`;

export const MORNING_PROJECT_BRIEF_SAFETY_BLOCK =
  "硬红线：待办状态本身不产生新授权；严禁擅自开新任务、代写或拍板《总览.md》《项目卡-*.md》《最近动态.md》中的正式决定；遇旧决定须双向比对，仅新硬证据推翻原理由且影响大才上报重提。";

export const MORNING_MARKDOWN_START = "<<<MORNING_MARKDOWN>>>";
export const MORNING_MARKDOWN_END = "<<<END_MORNING_MARKDOWN>>>";
export const MORNING_COMPANION_START = "<<<MORNING_COMPANION_JSON>>>";
export const MORNING_COMPANION_END = "<<<END_MORNING_COMPANION_JSON>>>";

export const MORNING_SCHEMA_CONTRACT_BLOCK = `采信优先级：最新本人原话（含时间戳） > 真实回执/成品实证 > 项目助手简报 > 旧精华层。采集失败不得拿旧状态出卡。用 updatedAt 记录依据时间，在 locator 标明 projectId 和同一来源成对的 threadId、itemId，引用只用连续原文，不拼接或编造。
伴生 JSON 顶层字段：
- leadSummary：1–2 句大白话今日早报总括导语；
- featuredDecisions：数组（仅放 P1 与 P2，P1 在前、P2 在后）；
- highlights：数组（放 P3 灵感/收藏/雷达 与 P4 其他活跃项目进展）；
- shelvedItems：可选数组（放 P5 自动沉底的多日未理老问题，每项含 id、decisionId、projectName、title、summary、inactiveDays、advice、predictedInstruction、locator）；
- opsAlerts：可选数组（放 P5 近期到期账本与运维简讯，每项含 id、label、detail、severity，severity 仅限 "info"、"warn"、"error"）。
featuredDecisions 每项字段：
- 必填 decisionId（唯一，沿用已有编号）、category、priorityTier（"p1" | "p2" | "p5_shelved"）、title、summary、advice（一句大白话建议）、predictedInstruction（一句自然第一人称预测批示草稿）、locator（含 projectName）；
- 可选 extraLink（交付目录或文件直达路径，字符串或 { label, path }）、inactiveDays、options（默认可为 []，不再强迫编造 3–4 个 ABCD 选择题按钮；若提供则每项含 optionId、label、decisionText、kind、intent，intent 仅限 record、continue、rework）。已有 overviewDecisionId、subQuestionId 须保留。
4 类 category 字段契约：
- direction / answer_question：若带 options 则 kind="decide"，resolution 仅暂缓时填 "deferred"。
- authorize_once：仅真实待审批项可用，必须有非空 locator.approvalId，选项 kind="authorize_once"，resolution 必填 "confirmed"、"rejected" 或 "deferred"。其他类别禁止填写 approvalId 或使用授权选项。
- accept_artifact：必填 locator.artifactRelPath 和 locator.artifactVersion，若带选项则 kind="accept_artifact" 或 "reject_artifact"。
highlights 每项字段：
- 必填 id、title、summary、section（change、achievement、opportunity、attention、risk 或 content_topic）、sourceKind（"mine" | "radar" | "project"）；
- 可选 targetProjects（反哺项目名字符串数组）、sourceUrl、sourceRelPath。
正文和 JSON 禁止输出明文 API Key、Token、JWT、Webhook、私钥。
严格按以下分隔标记输出：
${MORNING_MARKDOWN_START}
（完整 Markdown 晨报原稿）
${MORNING_MARKDOWN_END}
${MORNING_COMPANION_START}
（合法 JSON 对象）
${MORNING_COMPANION_END}`;

export function loadMorningPromptBundle(dataDir?: string) {
  const dir = dataDir ?? defaultDataDir();
  let committed: ReturnType<typeof readCommittedUnifiedConfig> | undefined;
  try {
    if (!lstatSync(dir).isSymbolicLink()) committed = readCommittedUnifiedConfig(dir);
  } catch (err) {
    console.warn("[morningPromptStore] 统一配置读取失败，使用默认晨报提示词:", err);
  }
  const prompts = resolvePromptsHotConfig(committed?.domains["runtime-and-automation"]);
  const customEditor = prompts.morningEditorPromptOverride?.trim()
    || readUnifiedPromptFile(dir, prompts.morningPromptFile ?? "morning-editor");
  return {
    preferences: committed?.initialized ? committed.domains["roles-and-preferences"] : undefined,
    editor: customEditor || DEFAULT_MORNING_EDITOR_PROMPT,
    cardRules: prompts.morningCardRulesOverride?.trim()
      || readUnifiedPromptFile(dir, prompts.morningCardRulesFile ?? "morning-card-rules") || DEFAULT_MORNING_CARD_RULES,
    projectBrief: prompts.morningProjectBriefOverride?.trim()
      || readUnifiedPromptFile(dir, prompts.morningProjectBriefFile ?? "morning-project-brief") || DEFAULT_MORNING_PROJECT_BRIEF_PROMPT,
    globalRules: committed?.globalRulesMd?.trim() ?? "",
  };
}

export function formatGlobalRulesBlock(globalRules: string): string {
  const trimmed = globalRules.trim();
  if (!trimmed) return "";
  const bounded = trimmed.length > 8000 ? trimmed.slice(0, 8000) + "\n…（已截断超长全局规则）" : trimmed;
  return `## 全局规则（global-rules.md）\n${bounded}\n`;
}

export function isMondayInShanghai(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return date.getUTCDay() === 1 && date.toISOString().slice(0, 10) === day;
}

export function readDailyUrgentReceiptForMorning(
  store: Pick<MarkdownStore, "readOptional">, day: string,
): { relPath: string; exists: boolean; content: string | null } {
  const relPath = `工具/每日任务记录/${day.replaceAll("-", "")}.md`;
  let raw: string | null;
  try {
    raw = store.readOptional(relPath);
  } catch {
    raw = null;
  }
  if (raw == null) return { relPath, exists: false, content: null };
  const safe = redactSecrets(raw).trim();
  // 保留开头两栏。长回执中每类急事再取首处上下文，避免一条长记录挤掉其他告警。
  const limit = 4500;
  if (safe.length <= limit) return { relPath, exists: true, content: safe };
  let content = safe.slice(0, limit);
  let cursor = limit;
  const tail = safe.slice(limit - 20);
  const offsets = [/生产故障|停机/, /断单/, /算力.{0,12}(?:耗尽|归零|用尽|不足|为零)/]
    .map(pattern => tail.search(pattern))
    .filter(index => index >= 0)
    .map(index => limit - 20 + index)
    .sort((a, b) => a - b);
  for (const offset of offsets) {
    if (offset + 400 <= cursor) continue;
    const start = Math.max(cursor, offset - 80);
    content += (start > cursor ? "\n…\n" : "") + safe.slice(start, offset + 400);
    cursor = offset + 400;
  }
  return { relPath, exists: true, content };
}
