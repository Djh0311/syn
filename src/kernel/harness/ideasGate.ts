import {
  AI_HIGH_BAR_IDEA_TAG, AiIdeaProposalInputSchema,
  type AiIdeaGateDecision, type AiIdeaProposalInput,
} from "../../shared/contracts/evolution";
import { redactDiagnosticText } from "../../shared/redaction";
import { shanghaiDayString } from "../alerts/alertStateStore";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { resolveEvolutionHotConfig } from "../../shared/contracts/unifiedConfig";
import { appendGatedAiIdeaToHarness } from "./projectPlanWriter";

function singleLine(value: string) {
  return redactDiagnosticText(value).replace(/\s+/g, " ").trim();
}

const externalWork = /收入|营收|客户|订单|销售|回款|交付|履约|主业|直播|出单|收款|revenue|delivery|customer/i;
const placeholder = /^(?:无|暂无|待补充?|未知|没有|none|null|n\/a|tbd|todo|test|测试|\[REDACTED\])$/i;
const selfWork = /给\s*syn|syn\s*(?:新增|增加|加一个?|加个|优化|改造|美化|重做|重构).*(?:面板|页面|tab|按钮|卡片|仪表盘|看板|ui|界面|抽象|架构|脚本)|元工程|(?:改|优化|重构|美化|升级)\s*syn\s*(?:自己|自身|本身)?|syn\s*(?:自己|自身|内部)|(?:新增|增加|加)(?:一个?|个)?新?面板|内部重构|美化代码|(?:增|添)?加抽象层|代码美化|self[- ]?tinkering/i;
const blocking = /阻塞|阻断|卡住|无法交付|无法上线|故障|停摆|block(?:ed|ing|er)|outage/i;
const penaltyPoints = 40;

export function evaluateAiIdeaProposal(dataDir: string, input: AiIdeaProposalInput, opts?: { activeProjectNames?: readonly string[] }): AiIdeaGateDecision {
  const body = AiIdeaProposalInputSchema.parse(input);
  const domain = isUnifiedConfigInitialized(dataDir)
    ? readCommittedUnifiedConfig(dataDir).domains["runtime-and-automation"] : undefined;
  const gate = resolveEvolutionHotConfig(domain).aiIdeaHighBar;
  const hasProjects = opts?.activeProjectNames?.some(name => name.trim()) || Object.keys(domain?.projectTools ?? {}).length > 0;
  const reasons: string[] = [];
  let effectiveScore = body.estimatedImpactScore;
  const title = singleLine(body.title);
  const summary = singleLine(body.summary);
  const link = singleLine(body.activePriorityLink ?? "");
  const evidence = body.evidenceRefs.map(singleLine).filter(ref =>
    !placeholder.test(ref) &&
    /[\p{Letter}\p{Number}]/u.test(ref) && /[0-9#:/_.-]|工单|回执|记录|报告|截图|日志|文档|邮件/u.test(ref));
  let accepted = false;
  if (!gate.enabled) {
    reasons.push("AI 想法箱主动提案已在热配置关闭");
  } else {
    if ((gate.requireActivePriorityLink && !link) || (hasProjects && (link.length < 2 || placeholder.test(link) || !/[\p{Letter}\p{Number}]/u.test(link)))) {
      reasons.push("缺少活跃主业或高优痛点关联");
    }
    if (gate.requireHardEvidence && !evidence.length) reasons.push("缺少可核查的硬证据或出处");
    const hardChecksPassed = !reasons.length;
    const blocked = evidence.some(ref =>
      blocking.test(ref) && (externalWork.test(ref) || /工单|日志|回执|ticket|incident/i.test(ref)) &&
      /(?:工单|日志|回执|故障|ticket|incident)\s*\d+|[#:/：-]\s*[a-z0-9][\w.-]*|https?:\/\/\S+/i.test(ref));
    if (gate.rejectSelfTinkeringPenalty && (body.isSelfTinkering || (selfWork.test(title + " " + summary) && !blocked))) {
      effectiveScore = Math.max(0, effectiveScore - penaltyPoints);
      reasons.push(`严惩改 Syn 自己的元工程自嗨，扣 ${penaltyPoints} 分`);
    }
    if (effectiveScore < gate.minWeightScore) reasons.push(`未达到权重门槛 ${gate.minWeightScore} 分`);
    accepted = hardChecksPassed && effectiveScore >= gate.minWeightScore;
  }
  const decision: AiIdeaGateDecision = {
    accepted, effectiveScore, minWeightScore: gate.minWeightScore, reasons, sourceTag: AI_HIGH_BAR_IDEA_TAG,
  };
  if (accepted) {
    decision.formattedLine = `- [${shanghaiDayString(new Date())}] ${AI_HIGH_BAR_IDEA_TAG} ${title} — ${summary} ｜ 关联主业：${link} ｜ 证据：${evidence.join("、")} [score:${effectiveScore}]`;
  } else {
    console.info(JSON.stringify({ time: new Date().toISOString(), level: 2, module: "ideas-gate",
      title: title.slice(0, 120), effectiveScore, reasons }));
  }
  return decision;
}

export async function proposeAiIdeaWithGate(dataDir: string, projectCwd: string, input: AiIdeaProposalInput) {
  const decision = evaluateAiIdeaProposal(dataDir, input);
  const written = decision.accepted && decision.formattedLine
    ? await appendGatedAiIdeaToHarness(projectCwd, decision.formattedLine) : false;
  return { ...decision, written };
}
