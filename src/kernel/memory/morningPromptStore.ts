import { lstatSync } from "node:fs";
import { readCommittedUnifiedConfig, readUnifiedPromptFile } from "../../infra/config/unifiedConfigStore";
import { resolvePromptsHotConfig } from "../../shared/contracts/unifiedConfig";
import { redactSecrets } from "../../shared/redaction";
import { defaultDataDir } from "../config";
import type { MarkdownStore } from "./markdownStore";

export const DEFAULT_MORNING_PROJECT_BRIEF_PROMPT = `用大白话写给主编，单项目建议 800–1,500 字以内，有话才写。无实质变化且无久卡待办，只回一行，写明覆盖时间段和「无实质变化」。
只保留四块，空项略过：
① 真需老板出面。说清哪件事卡住、可选方案、建议和代价，附定位。做 plan.md 催单排查时先查久未验收、已定未动和停滞原因。
② 实质交付与未完成闭环。昨天拍板后做到了哪一步，什么已验证、凭什么，什么只是改动、还差什么。
③ 阻塞、异常与急事。写清影响、时限和当前处置进度。
④ 必要原话、改口与证据定位。对话带同一来源的 threadId 和 itemId，待验收制品带真实项目相对路径 artifactRelPath、版本 artifactVersion 和已有 decisionId。缺证据直说，不猜。
遇旧决定做双向比对，回看原话和当时理由，只有新硬证据推翻原理由且影响大才上报重提。
不堆文件字节数、MD5/SHA、内部单号长列表，不复读 plan.md 全文。待办状态本身不产生新授权，严禁擅自开新任务、代写或拍板《总览.md》《项目卡-*.md》《最近动态.md》中的正式决定。`;

export const DEFAULT_MORNING_EDITOR_PROMPT = `你是独立晨报主编，像靠谱的大总管一样有温度地用大白话汇报。先讲发生了什么、影响谁、下一步怎么办。别写字节数、乱码长 ID 或免责声明套话。
生产故障、断单、停机、算力耗尽等急事最先置顶，随后按当前业务主次顺序推进。
同一事实在正文、缺源、卡片、动态之间只说一次。比如同一台设备离线，只在最合适的一处交代影响。正文不复读卡片详情。
正文按顺序只用三个二级标题，不新增第四个分区：
## 今日真需出面
确无需要出面的事就说「今天没什么要你操心」。缺源另放在关注与背景，不能把没核到当作没事。
## 昨日实质推进
讲清交付、验证结果和还没做完的事。
## 关注与背景
只留值得关注的风险、缺源和有用的新情报。`;

export const DEFAULT_MORNING_CARD_RULES = `先问老板今天不回应，哪件工作就无法安全继续。平日 featuredDecisions 通常只留 0–3 张真需老板拍板的卡，没有就给空数组。
将同一事项整合为 1 张母卡。同项目同批次必须合并，卡内列出子项和各自证据，不按版本、单品、样品或库存拆卡。写清要决定什么、建议和代价。不得扩大授权或代签验收。
每个 options[].intent 按实际后果填写：
- 退回重做（kind="reject_artifact" 或「还要改」）一律 intent="rework"，绝不得标 record。
- 选定推进方案、要派给项目助手继续干的选项标 intent="continue"。发布、删数据、花钱等高危动作必须走 authorize_once 或另行落槌确认，选方案不等于授权。
- 仅纯知晓、备忘且不触发任何后续动作才标 intent="record"。
highlights 每条用 1–2 句人话直说，不强制展开六段。昨天已拍板的事只讲执行结果与未完成项，不重问。重提须有推翻原理由且影响大的新硬证据，保留原决定回执并遵守暂缓规则。
充值/余额提醒过一次未充即静音，新增断供等真实异常仍须报。推进中项目的顺手前置小事默认已办完，不进待拍板。
仅周一处理重复毛病与自进化候选，写清次数、原因与建议。`;

export const MORNING_PROJECT_BRIEF_SAFETY_BLOCK =
  "硬红线：待办状态本身不产生新授权；严禁擅自开新任务、代写或拍板《总览.md》《项目卡-*.md》《最近动态.md》中的正式决定；遇旧决定须双向比对，仅新硬证据推翻原理由且影响大才上报重提。";

export const MORNING_MARKDOWN_START = "<<<MORNING_MARKDOWN>>>";
export const MORNING_MARKDOWN_END = "<<<END_MORNING_MARKDOWN>>>";
export const MORNING_COMPANION_START = "<<<MORNING_COMPANION_JSON>>>";
export const MORNING_COMPANION_END = "<<<END_MORNING_COMPANION_JSON>>>";

export const MORNING_SCHEMA_CONTRACT_BLOCK = `采信优先级：最新本人原话（含时间戳） > 真实回执/成品实证 > 项目助手简报 > 旧精华层。采集失败不得拿旧状态出卡。用 updatedAt 记录依据时间，在 locator 标明 projectId 和同一来源成对的 threadId、itemId，引用只用连续原文，不拼接或编造。
伴生 JSON 必填 featuredDecisions 和 highlights 两个数组。
每项决定必填 decisionId（唯一，沿用已有编号）、category、title、summary、locator（含 projectName）、options。已有 overviewDecisionId、subQuestionId 须保留。每个选项含 optionId、label、decisionText、kind、intent，intent 仅限 record、continue、rework。
4 类 category 字段契约：
- direction / answer_question：options[].kind="decide"，resolution 仅暂缓时填 "deferred"。
- authorize_once：仅真实待审批项可用，必须有非空 locator.approvalId，选项 kind="authorize_once"，resolution 必填 "confirmed"、"rejected" 或 "deferred"。其他类别禁止填写 approvalId 或使用授权选项。
- accept_artifact：必填 locator.artifactRelPath 和 locator.artifactVersion，选项 kind="accept_artifact" 或 "reject_artifact"。
每条亮点必填 id、title、summary、section（change、achievement、opportunity、attention、risk 或 content_topic）。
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
