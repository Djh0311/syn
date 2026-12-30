import type { ProjectRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { isHumanDirectTranscriptItem } from "../agent/userOriginPolicy";
import {
  MorningCompanion,
  type MorningCompanionDecision,
  type MorningCompanionHighlight,
  type MorningDecisionReceipt,
  type MorningOpsBriefItem,
  type MorningPriorityTier,
  type MorningShelvedItem,
} from "../../shared/contracts/morningCompanion";
import type { ProjectBriefCheckpoint, SilentProjectTodoSummary } from "./morningOrchestratorHelpers";
import { canonicalDecisionTitleKey, stripDecisionDateSuffix, type PendingStreakItem } from "./morningWindowHelpers";

const DAY_MS = 86_400_000;
const DEFAULT_SHELVE_DAYS = 3;

const P1_SIGNAL_RE = /(?:昨晚|昨夜|夜间|交办|交卷|亲审|盲听|成片|待验收|已出炉|已上架|已完成|已完工|已产出|交付|收口|首单)/;
const P2_URGENT_RE =
  /(?:新突发|突发|急事|告警|归零|耗尽|用尽|余额不足|突降|故障|停机|断单|退款|售后|硬截止|今日截止|今天截止|明天截止|临近超时|即将超时|超时|截止|还剩\s*\d+\s*小时|只剩\s*\d+\s*小时|到期|红账|紧急|失效|崩溃|无法使用|blocked|urgent)/i;
const NEW_WORSENING_RE =
  /(?:新恶化|突然|突降|归零|耗尽|新增|扩大|升级|今日截止|今天截止|明天截止|即将超时|停机|断单|崩溃|新爆发|新发起|刚刚|翻倍|恶化|失联)/g;
const NO_NEW_WORSENING_RE = /(?:无|没有|未|并未|并无|暂无|未见|不见|不再)(?:实质|明显|任何)?(?:新|新增)?恶化/;
const MINE_HIGHLIGHT_RE = /(?:我的想法|教训|个人收藏|个人灵感|随手记|主业灵感|个人笔记|复盘反思|自用方法|personal_note)/i;
const RADAR_HIGHLIGHT_RE = /(?:情报雷达|雷达发现|外部剪藏|主题剪藏|02-Topics|开源|新工具|竞品|行业动态|github\.com|https?:\/\/)/i;
const CN_STALE_NUM: Record<string, number> = { 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

type OpsAnomalies = { renewalAlerts: string[]; activeAlerts: string[]; unresolvedNotifications: string[] };
type DailyUrgentReceipt = { relPath: string; exists: boolean; content: string | null };

export interface OwnerActivitySource {
  projects?: readonly Pick<ProjectRecord, "projectId" | "name">[];
  threads?: readonly ThreadRecord[];
  readThreadItems?: (threadId: string) => readonly TranscriptItem[];
}

export interface MorningPriorityHintsInput extends OwnerActivitySource {
  day: string;
  nowMs?: number;
  briefs: readonly ProjectBriefCheckpoint[];
  silentProjectTodos?: readonly SilentProjectTodoSummary[];
  botAndScheduleSummaries?: readonly string[];
  dailyUrgentReceipt?: DailyUrgentReceipt;
  opsAnomalies?: OpsAnomalies;
  pendingDecisionStreaks?: readonly PendingStreakItem[];
  previousCompanions?: readonly MorningCompanion[];
  staleDays?: number;
}

export interface PostProcessCompanionPriorityInput extends OwnerActivitySource {
  companion: MorningCompanion;
  day: string;
  nowMs?: number;
  staleDays?: number;
  briefs?: readonly ProjectBriefCheckpoint[];
  pendingDecisionStreaks?: readonly PendingStreakItem[];
  previousCompanions?: readonly MorningCompanion[];
  opsAnomalies?: OpsAnomalies;
  dailyUrgentReceipt?: DailyUrgentReceipt;
  markdown?: string;
  answeredIds?: ReadonlySet<string>;
  snoozedIds?: ReadonlySet<string>;
  decisionReceipts?: Record<string, MorningDecisionReceipt>;
}

const cleanOneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const normProjectKey = (name?: string | null) =>
  (name ?? "").normalize("NFKC").replace(/[\s·・\[\]【】()（）_-]+/g, "").toLowerCase();

/** Extract explicit multi-day stagnation duration from natural text (e.g. `146 小时` -> 6d, `超 6 天`, `已断流 6 天`, `连挂 4 天`, `停滞 5 天`). */
export function extractMentionedStaleDays(text: string): number {
  if (!text) return 0;
  let maxDays = 0;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:个?小时|hrs?|h(?![a-z]))/gi)) {
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 8), idx);
    const after = text.slice(idx + m[0].length, idx + m[0].length + 10);
    if (/(?:还剩|剩余|只剩|距离|距|约需|预计|将在)\s*$/.test(before)) continue;
    if (/^\s*(?:内(?:截止|到期|超时|完成|处理)|后(?:截止|到期|续费|开始))/.test(after)) continue;
    const hours = Number(m[1]);
    if (Number.isFinite(hours) && hours >= 72) maxDays = Math.max(maxDays, Math.floor(hours / 24));
  }
  const dayPatterns = [
    /(?:超过?|逾|已(?:经)?(?:断流|停滞|卡住?|未理|未动|未更新|未打开|连续|持续|挂了?|搁置)?|连续(?:未理|未动|断流|停滞|未推进|未打开)?|持续(?:断流|停滞|未理|未动)?|连挂|断流|停滞|卡了?|搁置|挂了?|未理|未动|未更新|累计|长达)\s*(\d{1,3}|[三四五六七八九十])\s*天/g,
    /(\d{1,3}|[三四五六七八九十])\s*天(?:未理|未动|未推进|未更新|未打开|无变化|无进展|无互动|断流|停滞|没动|没理)/g,
  ];
  for (const re of dayPatterns) {
    for (const m of text.matchAll(re)) {
      const idx = m.index ?? 0;
      const after = text.slice(idx + m[0].length, idx + m[0].length + 10);
      if (/^\s*(?:后(?:到期|续费|截止)|内(?:截止|到期|完成|别提醒))/.test(after)) continue;
      const rawNum = m[1]!;
      const days = CN_STALE_NUM[rawNum] ?? Number(rawNum);
      if (Number.isFinite(days) && days > 0) maxDays = Math.max(maxDays, Math.floor(days));
    }
  }
  return maxDays;
}

/** Detect substantive past-24h worsening signals per clause while respecting in-clause negations. */
export function hasSubstantive24hWorsening(text: string): boolean {
  if (!text) return false;
  for (const clause of text.split(/[，,。；;！!\n]+/).map((s) => s.trim()).filter(Boolean)) {
    if (NO_NEW_WORSENING_RE.test(clause)) continue;
    for (const m of clause.matchAll(NEW_WORSENING_RE)) {
      const idx = m.index ?? 0;
      const before = clause.slice(Math.max(0, idx - 8), idx);
      if (/(?:无|没有|未|并未|并无|暂无|未见|不再|不|非|避免|防止)(?:实质|明显|任何|新|新增)?\s*$/.test(before)) continue;
      if (/^(?:断单|停机|失联|崩溃)$/.test(m[0]) && /(?:连续|持续|长期|一直|老|旧|仍|已经?)\s*$/.test(before)) continue;
      return true;
    }
  }
  return false;
}

/** Compute days since owner's latest direct human turn per project (id, normalized name & prefix tokens). */
export function computeProjectOwnerInactiveDays(
  source: OwnerActivitySource | undefined,
  refMs: number,
): { byProjectId: Map<string, number>; byProjectKey: Map<string, number> } {
  const byProjectId = new Map<string, number>();
  const byProjectKey = new Map<string, number>();
  if (!source?.threads?.length) return { byProjectId, byProjectKey };
  const lastOwnerMsByProj = new Map<string, number>();
  for (const t of source.threads) {
    if (!t.projectId || t.originKind === "schedule") continue;
    let latest = Number.NaN;
    if (source.readThreadItems) {
      try {
        const items = source.readThreadItems(t.threadId);
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i]!;
          if (isHumanDirectTranscriptItem(it)) {
            const ts = Date.parse(it.createdAt);
            if (Number.isFinite(ts) && ts <= refMs + 3600_000) { latest = ts; break; }
          }
        }
      } catch (err) {
        console.warn("[morningPriorityClassifier] readThreadItems failed:", t.threadId, err);
      }
    } else if (!t.originKind || t.originKind === "user") {
      const ts = Date.parse(t.updatedAt);
      if (Number.isFinite(ts) && ts <= refMs + 3600_000) latest = ts;
    }
    if (Number.isFinite(latest)) {
      const prev = lastOwnerMsByProj.get(t.projectId);
      if (prev === undefined || latest > prev) lastOwnerMsByProj.set(t.projectId, latest);
    }
  }
  const projectNameById = new Map((source.projects ?? []).map((p) => [p.projectId, p.name]));
  for (const [pid, lastMs] of lastOwnerMsByProj) {
    const days = Math.max(0, Math.floor((refMs - lastMs) / DAY_MS));
    byProjectId.set(pid, days);
    const key = normProjectKey(projectNameById.get(pid));
    if (key) {
      const prev = byProjectKey.get(key);
      if (prev === undefined || days < prev) byProjectKey.set(key, days);
    }
  }
  return { byProjectId, byProjectKey };
}

function lookupProjectInactiveDays(
  ownerInactive: { byProjectId: Map<string, number>; byProjectKey: Map<string, number> },
  projectId?: string,
  projectName?: string,
  projectCardPath?: string | null,
): number | null {
  if (projectId && ownerInactive.byProjectId.has(projectId)) return ownerInactive.byProjectId.get(projectId)!;
  const keys = [normProjectKey(projectName), normProjectKey(projectCardPath?.replace(/^项目卡-|\.md$/g, ""))].filter(Boolean);
  for (const k of keys) {
    if (ownerInactive.byProjectKey.has(k)) return ownerInactive.byProjectKey.get(k)!;
  }
  for (const k of keys) {
    if (k.length < 3) continue;
    for (const [projKey, days] of ownerInactive.byProjectKey) {
      if (projKey.length >= 3 && (k.includes(projKey) || projKey.includes(k))) return days;
    }
  }
  return null;
}

function shiftCalendarDay(day: string, deltaDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays)).toISOString().slice(0, 10) : null;
}

function computeConsecutiveInactiveDaysMap(
  previousCompanions: readonly MorningCompanion[],
  day: string,
  streaks?: readonly PendingStreakItem[],
) {
  const byId = new Map<string, number>();
  const byBaseId = new Map<string, number>();
  const byTitleKey = new Map<string, number>();
  const byProjectKey = new Map<string, number>();
  const recordMax = (map: Map<string, number>, key: string, days: number) => {
    if (key && days > (map.get(key) ?? 0)) map.set(key, days);
  };
  for (const item of streaks ?? []) {
    recordMax(byId, item.id, item.streak);
    recordMax(byBaseId, stripDecisionDateSuffix(item.id), item.streak);
    recordMax(byTitleKey, canonicalDecisionTitleKey(item.projectName, item.title), item.streak);
    recordMax(byProjectKey, normProjectKey(item.projectName), item.streak);
  }
  const anchorDay = shiftCalendarDay(day, -1);
  const priorSorted = [...previousCompanions].filter((c) => c.date < day).sort((a, b) => b.date.localeCompare(a.date));
  if (!anchorDay || priorSorted.length === 0) return { byId, byBaseId, byTitleKey, byProjectKey };

  const byDate = new Map<string, MorningCompanion[]>();
  for (const comp of priorSorted) {
    const arr = byDate.get(comp.date);
    if (arr) arr.push(comp);
    else byDate.set(comp.date, [comp]);
  }
  const seenExact = new Map<string, Set<string>>();
  const seenBase = new Map<string, Set<string>>();
  const seenTitle = new Map<string, Set<string>>();
  const seenProject = new Map<string, Set<string>>();
  const addDate = (map: Map<string, Set<string>>, key: string, dt: string) => {
    if (!key) return;
    const set = map.get(key) ?? new Set<string>();
    set.add(dt);
    map.set(key, set);
  };
  const maxLookback = Math.min(14, byDate.size + 1);
  for (let offset = 0; offset < maxLookback; offset++) {
    const targetDate = shiftCalendarDay(anchorDay, -offset);
    const comps = targetDate ? byDate.get(targetDate) : undefined;
    if (!targetDate || !comps?.length) break;
    for (const comp of comps) {
      const entries = [
        ...comp.featuredDecisions.map((d) => ({
          id: d.decisionId, projectName: d.locator.projectName, projectCardPath: d.locator.projectCardPath, title: d.title, inactiveDays: d.inactiveDays,
        })),
        ...(comp.shelvedItems ?? []).map((s) => ({
          id: s.decisionId ?? s.id, projectName: s.projectName, projectCardPath: s.projectCardPath, title: s.title, inactiveDays: s.inactiveDays,
        })),
      ];
      for (const e of entries) {
        const baseId = stripDecisionDateSuffix(e.id);
        const titleKey = canonicalDecisionTitleKey(e.projectName, e.title);
        const projKeys = [normProjectKey(e.projectName), normProjectKey(e.projectCardPath?.replace(/^项目卡-|\.md$/g, ""))].filter(Boolean);
        addDate(seenExact, e.id, targetDate);
        addDate(seenBase, baseId, targetDate);
        addDate(seenTitle, titleKey, targetDate);
        for (const pk of projKeys) addDate(seenProject, pk, targetDate);
        if (offset === 0 && typeof e.inactiveDays === "number" && e.inactiveDays > 0) {
          recordMax(byId, e.id, e.inactiveDays + 1);
          recordMax(byBaseId, baseId, e.inactiveDays + 1);
          recordMax(byTitleKey, titleKey, e.inactiveDays + 1);
          for (const pk of projKeys) recordMax(byProjectKey, pk, e.inactiveDays + 1);
        }
      }
    }
  }
  const countStreak = (dates: ReadonlySet<string>): number => {
    let count = 0;
    for (let offset = 0; offset < maxLookback; offset++) {
      const targetDate = shiftCalendarDay(anchorDay, -offset);
      if (!targetDate || !dates.has(targetDate)) break;
      count++;
    }
    return count;
  };
  for (const [k, d] of seenExact) recordMax(byId, k, countStreak(d));
  for (const [k, d] of seenBase) recordMax(byBaseId, k, countStreak(d));
  for (const [k, d] of seenTitle) recordMax(byTitleKey, k, countStreak(d));
  for (const [k, d] of seenProject) recordMax(byProjectKey, k, countStreak(d));
  return { byId, byBaseId, byTitleKey, byProjectKey };
}

function decisionVersionSig(d: Pick<MorningCompanionDecision, "versionTag" | "locator">): string {
  return [
    d.versionTag?.trim() ?? "",
    d.locator.artifactVersion?.trim() ?? "",
    d.locator.artifactSha256?.trim() ?? "",
    d.locator.artifactMtimeMs !== undefined ? String(d.locator.artifactMtimeMs) : "",
  ].join("|");
}

function hasChangedVersionFromPrior(
  decision: MorningCompanionDecision,
  previousCompanions: readonly MorningCompanion[] | undefined,
): boolean {
  const sig = decisionVersionSig(decision);
  if (sig === "|||") return false;
  const baseId = stripDecisionDateSuffix(decision.decisionId);
  const titleKey = canonicalDecisionTitleKey(decision.locator.projectName, decision.title);
  for (const comp of previousCompanions ?? []) {
    for (const prev of comp.featuredDecisions) {
      const prevBase = stripDecisionDateSuffix(prev.decisionId);
      const prevTitle = canonicalDecisionTitleKey(prev.locator.projectName, prev.title);
      if (prev.decisionId === decision.decisionId || (baseId && prevBase === baseId) || (titleKey && prevTitle === titleKey)) {
        const prevSig = decisionVersionSig(prev);
        if (prevSig !== sig) return true;
      }
    }
  }
  return false;
}

function isBriefP1Candidate(brief: ProjectBriefCheckpoint): boolean {
  if (brief.status === "no_change") return false;
  if ((brief.longUserMessages?.length ?? 0) > 0) return true;
  if (/(?:用户|发言|对话|夜间|定时|交付|验收|改口|拍板)/.test((brief.activityReasons ?? []).join(" "))) return true;
  return P1_SIGNAL_RE.test(brief.briefMarkdown ?? "");
}

/** Build structured 5-tier priority pre-classification hints for the Morning Editor prompt. */
export function buildMorningPriorityHints(input: MorningPriorityHintsInput): string {
  const threshold = Math.max(1, input.staleDays ?? DEFAULT_SHELVE_DAYS);
  const p1Lines: string[] = [];
  const p2Lines: string[] = [];
  const p5Lines: string[] = [];
  const seenP5 = new Set<string>();

  for (const brief of input.briefs) {
    if (isBriefP1Candidate(brief)) {
      const cues = [
        (brief.longUserMessages?.length ?? 0) > 0 ? `本人长原话 ${brief.longUserMessages.length} 条` : "",
        (brief.activityReasons ?? []).slice(0, 3).join("、"),
      ].filter(Boolean).join(" · ");
      p1Lines.push(`- [P1候选] ${brief.projectName}（${cues || "窗口内有夜间/交办实质推进"}）`);
    }
    if (brief.status !== "no_change" && P2_URGENT_RE.test(brief.briefMarkdown)) {
      p2Lines.push(`- [P2候选·项目简报] ${brief.projectName} 提及新突发异常/硬截止，请核实是否为过去 24h 新急事`);
    }
  }
  for (const line of input.botAndScheduleSummaries ?? []) {
    const clean = line.replace(/^-\s*/, "").slice(0, 140);
    if (/(?:完结|交付|出片|生成|上架|完成)/.test(line)) p1Lines.push(`- [P1候选·夜间任务] ${clean}`);
    if (P2_URGENT_RE.test(line)) p2Lines.push(`- [P2候选·巡检/助手] ${clean}`);
  }
  if (input.dailyUrgentReceipt?.exists && input.dailyUrgentReceipt.content) {
    let p2ReceiptCount = 0;
    for (const rawLine of input.dailyUrgentReceipt.content.split(/\r?\n/)) {
      const l = rawLine.trim();
      if (l.length <= 4) continue;
      const cleanLine = l.replace(/^[-*•\d.)、\s]+/, "").slice(0, 140);
      const staleDays = extractMentionedStaleDays(l);
      const worsening = hasSubstantive24hWorsening(l);
      if (staleDays >= threshold && !worsening) {
        const key = `receipt:${cleanLine.slice(0, 48)}`;
        if (!seenP5.has(key)) {
          seenP5.add(key);
          p5Lines.push(`- [P5沉底候选·07:35巡检] ${cleanLine}（已停滞/断流约 ${staleDays} 天且无新恶化，归入 shelvedItems，不进 P2）`);
        }
        continue;
      }
      if (p2ReceiptCount < 6 && P2_URGENT_RE.test(l) && (worsening || !(NO_NEW_WORSENING_RE.test(l) && /(?:连续|持续|长期|已断流|停滞)/.test(l)))) {
        p2Lines.push(`- [P2候选·07:35巡检] ${cleanLine}`);
        p2ReceiptCount++;
      }
    }
  }
  for (const alert of [...(input.opsAnomalies?.activeAlerts ?? []), ...(input.opsAnomalies?.unresolvedNotifications ?? [])].slice(0, 6)) {
    if (P2_URGENT_RE.test(alert) || /^\[(?:error|critical|red)/i.test(alert)) p2Lines.push(`- [P2候选·告警] ${alert.slice(0, 140)}`);
  }

  const refDayMs = Date.parse(`${input.day}T08:00:00+08:00`);
  const refMs = input.nowMs ?? (Number.isFinite(refDayMs) ? refDayMs : Date.now());
  const ownerInactive = computeProjectOwnerInactiveDays(input, refMs);
  const streakMap = computeConsecutiveInactiveDaysMap(input.previousCompanions ?? [], input.day, input.pendingDecisionStreaks);
  for (const s of input.pendingDecisionStreaks ?? []) {
    const ownerDaysRaw = lookupProjectInactiveDays(ownerInactive, undefined, s.projectName);
    if (ownerDaysRaw === 0) continue;
    const days = Math.max(s.streak, streakMap.byId.get(s.id) ?? 0, streakMap.byBaseId.get(stripDecisionDateSuffix(s.id)) ?? 0, ownerDaysRaw ?? 0);
    const key = stripDecisionDateSuffix(s.id) || s.id;
    if (days >= threshold && !seenP5.has(key)) {
      seenP5.add(key);
      p5Lines.push(`- [P5沉底候选] decisionId=${s.id} | 项目=${s.projectName} | 连续未理=${days}天 | ${s.title}（无近 24h 实质新恶化则放 shelvedItems）`);
    }
  }

  const briefByProjectId = new Map<string, ProjectBriefCheckpoint>();
  const briefByProjectKey = new Map<string, ProjectBriefCheckpoint>();
  for (const brief of input.briefs) {
    if (brief.projectId) briefByProjectId.set(brief.projectId, brief);
    const pk = normProjectKey(brief.projectName);
    if (pk) briefByProjectKey.set(pk, brief);
  }
  const allProjects: Array<{ projectId?: string; projectName: string }> = [
    ...input.briefs.map((b) => ({ projectId: b.projectId, projectName: b.projectName })),
    ...(input.projects ?? []).map((p) => ({ projectId: p.projectId, projectName: p.name })),
  ];
  for (const proj of allProjects) {
    const pk = normProjectKey(proj.projectName);
    const pKey = `proj:${pk}`;
    if (!pk || seenP5.has(pKey)) continue;
    const brief = (proj.projectId ? briefByProjectId.get(proj.projectId) : undefined) ?? briefByProjectKey.get(pk);
    if (brief && (brief.longUserMessages?.length ?? 0) > 0) continue;
    const ownerDays = lookupProjectInactiveDays(ownerInactive, proj.projectId, proj.projectName);
    const projStreak = streakMap.byProjectKey.get(pk) ?? 0;
    if (ownerDays !== null && ownerDays >= threshold) {
      seenP5.add(pKey);
      p5Lines.push(`- [P5沉底候选·项目长期未理] 项目=${proj.projectName} | 老板已连续 ${ownerDays} 天未打开/未发言（前日已有未决提醒=${projStreak}天），旧问题无近 24h 实质新恶化请自动沉底至 shelvedItems`);
    }
  }
  for (const silent of (input.silentProjectTodos ?? []).slice(0, 4)) {
    p5Lines.push(`- [P5候选·静默项目] ${silent.projectName}（近期无互动，仍有 ${silent.pendingTodos.length} 条历史待办，无新恶化不占头条）`);
  }

  return [
    "## 优先级预分类线索（严格按 P1→P2→P3→P4→P5 排序与沉底）",
    "### P1 线索（昨晚交办与夜间推进交卷，优先放 featuredDecisions 前部并标 priorityTier=\"p1\"）",
    p1Lines.length ? p1Lines.slice(0, 10).join("\n") : "- （窗口内未检测到明确昨晚交办或夜间交卷）",
    "### P2 线索（过去 24h 新突发急事与硬截止，紧随 P1 后并标 priorityTier=\"p2\"）",
    p2Lines.length ? p2Lines.slice(0, 10).join("\n") : "- （过去 24h 暂无明显新突发急事或硬截止）",
    `### P5 自动沉底候选（连续 >=${threshold} 天未理老问题，无近 24h 实质新恶化则移入 shelvedItems，严禁抢占 P1/P2）`,
    p5Lines.length ? p5Lines.slice(0, 12).join("\n") : "- （无满足沉底阈值的多日未理项）",
  ].join("\n");
}

function synthesizeAdvice(decision: MorningCompanionDecision): string {
  const explicit = decision.advice?.trim() || decision.recommendation?.trim();
  if (explicit) return cleanOneLine(explicit);
  const firstActiveOpt = decision.options.find((o) => o.resolution !== "deferred");
  if (firstActiveOpt?.label?.trim()) return `建议优先考虑「${cleanOneLine(firstActiveOpt.label)}」，可直接批一句确认或改字。`;
  if (decision.category === "accept_artifact") return "建议先抽看交付成果，确认可放行项与需修改项后直接批一句。";
  if (decision.category === "authorize_once") return "建议核对影响范围与代价后，明确批一句同意本次放行或暂缓。";
  return "建议结合当前主业优先级直接拍板推进，若暂时不处理可一键先放放。";
}

function synthesizePredictedInstruction(decision: MorningCompanionDecision, advice: string, isShelved = false): string {
  const explicit = decision.predictedInstruction?.trim();
  if (explicit) return cleanOneLine(explicit);
  if (isShelved) return `最近先不管「${decision.locator.projectName || decision.title.slice(0, 16)}」这项，两周内别提醒我。`;
  const firstActiveOpt = decision.options.find((o) => o.resolution !== "deferred");
  if (firstActiveOpt?.decisionText?.trim()) {
    const cleaned = cleanOneLine(firstActiveOpt.decisionText);
    if (cleaned.length >= 4 && cleaned.length <= 120) return cleaned;
  }
  const stripped = cleanOneLine(advice)
    .replace(/^(?:AI\s*)?(?:建议|推荐|可以考虑|可优先|优先建议)[：:，,\s]*/i, "")
    .replace(/^先?结合当前主业优先级/, "先按当前方案");
  if (stripped.length >= 6 && stripped.length <= 110) return /[。.!！]$/.test(stripped) ? stripped : `${stripped}。`;
  if (decision.category === "accept_artifact") return `先按这版核对「${decision.title.slice(0, 24)}」，需要改动的地方我再标返工。`;
  if (decision.category === "authorize_once") return `同意本次执行「${decision.title.slice(0, 24)}」，仅限当前范围。`;
  return `按建议推进「${decision.title.slice(0, 26)}」，有新情况再回报。`;
}

function inferPriorityTier(
  decision: MorningCompanionDecision,
  p1Names: ReadonlySet<string>,
  p1Ids: ReadonlySet<string>,
): MorningPriorityTier {
  const text = [decision.title, decision.summary, decision.blocker, decision.advice, decision.recommendation].filter(Boolean).join(" ");
  if (decision.decisionId.startsWith("evo:") && !(hasSubstantive24hWorsening(text) && P2_URGENT_RE.test(text))) {
    return "p5_shelved";
  }
  if (decision.priorityTier === "p1" || decision.priorityTier === "p2") return decision.priorityTier;
  if (P2_URGENT_RE.test(text)) return "p2";
  if (decision.category === "accept_artifact" || P1_SIGNAL_RE.test(text)) return "p1";
  if ((decision.locator.projectId && p1Ids.has(decision.locator.projectId)) || p1Names.has(decision.locator.projectName.trim().toLowerCase())) {
    return "p1";
  }
  return "p2";
}

function normalizeHighlightSourceKind(h: MorningCompanionHighlight): "mine" | "radar" | "project" {
  if (h.sourceKind === "mine" || h.sourceKind === "radar" || h.sourceKind === "project") return h.sourceKind;
  const joined = [h.title, h.summary, h.sourceRelPath, h.sourceUrl, ...(h.evidence ?? [])].filter(Boolean).join(" ");
  if (MINE_HIGHLIGHT_RE.test(joined)) return "mine";
  if (h.section === "opportunity" || Boolean(h.sourceUrl?.trim()) || RADAR_HIGHLIGHT_RE.test(joined)) return "radar";
  return h.section === "content_topic" ? "mine" : "project";
}

function buildFallbackLeadSummary(featured: readonly MorningCompanionDecision[], shelvedCount: number): string {
  const p1 = featured.filter((d) => d.priorityTier === "p1");
  const p2 = featured.filter((d) => d.priorityTier === "p2");
  if (p1.length === 0 && p2.length === 0) {
    return shelvedCount > 0
      ? `今天没有需要立刻出面的新交卷或突发急事，另有 ${shelvedCount} 项多日未理的老问题已自动沉底折叠。`
      : "昨晚没有未收尾的夜间任务，过去 24 小时也没有新突发急事，各项目稳步推进中。";
  }
  const parts: string[] = [];
  if (p1.length > 0) parts.push(`昨晚交办与夜间推进共有 ${p1.length} 项待看（重点：${p1.slice(0, 2).map((d) => d.locator.projectName || d.title.slice(0, 16)).join("、")}）`);
  if (p2.length > 0) parts.push(`过去 24 小时有 ${p2.length} 项新急事或硬截止（${p2.slice(0, 2).map((d) => d.title.slice(0, 22)).join("、")}）`);
  return `${parts.join("；")}。其余各线进展已归拢至右侧轻读栏。`;
}

function buildOpsAlertsFromWindow(existing: readonly MorningOpsBriefItem[] | undefined, ops?: OpsAnomalies): MorningOpsBriefItem[] | undefined {
  const out: MorningOpsBriefItem[] = [...(existing ?? [])];
  const seen = new Set(out.map((item) => `${item.label}::${item.detail}`.toLowerCase()));
  const push = (id: string, label: string, detail: string, severity: "info" | "warn" | "error") => {
    const clean = cleanOneLine(detail);
    const key = `${label}::${clean}`.toLowerCase();
    if (!clean || seen.has(key)) return;
    seen.add(key);
    out.push({ id, label, detail: clean.slice(0, 240), severity });
  };
  for (const [i, l] of (ops?.renewalAlerts ?? []).slice(0, 4).entries()) {
    push(`ops-renewal-${i + 1}`, "近期到期", l.replace(/^\[[^\]]+\]\s*/, ""), /^\[red/i.test(l) ? "error" : /^\[yellow|异常/i.test(l) ? "warn" : "info");
  }
  for (const [i, l] of (ops?.activeAlerts ?? []).slice(0, 3).entries()) {
    push(`ops-alert-${i + 1}`, "运维异常", l.replace(/^\[[^\]]+\]\s*/, ""), /^\[(?:error|critical)/i.test(l) ? "error" : "warn");
  }
  for (const [i, l] of (ops?.unresolvedNotifications ?? []).slice(0, 2).entries()) {
    push(`ops-notif-${i + 1}`, "未处理提醒", l.replace(/^\[[^\]]+\]\s*/, ""), /^\[error/i.test(l) ? "error" : "warn");
  }
  return out.length > 0 ? out.slice(0, 8) : undefined;
}

function isShelvedSuppressedBySets(
  item: { id?: string; decisionId?: string; projectId?: string; locator?: { itemId?: string; projectId?: string } },
  answeredIds?: ReadonlySet<string>,
  snoozedIds?: ReadonlySet<string>,
  decisionReceipts?: Record<string, MorningDecisionReceipt>,
): boolean {
  const keys = [item.decisionId, item.id, item.locator?.itemId].filter((v): v is string => Boolean(v?.trim()));
  const projId = item.projectId ?? item.locator?.projectId;
  if (projId && snoozedIds?.has(`project:${projId}`)) return true;
  for (const k of keys) {
    if (snoozedIds?.has(k) || answeredIds?.has(k)) return true;
    const rec = decisionReceipts?.[k];
    if (rec && rec.status !== "revoked") return true;
    const base = stripDecisionDateSuffix(k);
    if (base && base !== k.toLowerCase()) {
      if (snoozedIds && [...snoozedIds].some((s) => stripDecisionDateSuffix(s) === base)) return true;
      if (answeredIds && [...answeredIds].some((a) => stripDecisionDateSuffix(a) === base)) return true;
    }
  }
  return false;
}

/** Normalize loose LLM-emitted companion fields (priorityTier casing, opsAlerts severity aliases) before Zod parse. */
export function normalizeLooseCompanionRawFields(rawCompanion: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawCompanion };
  if (Array.isArray(out.featuredDecisions)) {
    out.featuredDecisions = out.featuredDecisions.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const rec = { ...(raw as Record<string, unknown>) };
      if (typeof rec.priorityTier === "string") {
        const norm = rec.priorityTier.trim().toLowerCase();
        rec.priorityTier = norm === "p1" ? "p1" : norm === "p2" ? "p2" : /^(?:p5|p5_shelved|shelved)$/.test(norm) ? "p5_shelved" : undefined;
      }
      return rec;
    });
  }
  if (Array.isArray(out.opsAlerts)) {
    out.opsAlerts = out.opsAlerts.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const item = { ...(raw as Record<string, unknown>) };
      if (typeof item.severity === "string") {
        const s = item.severity.trim().toLowerCase();
        item.severity = /^(?:warn|warning|yellow|medium)$/.test(s) ? "warn" : /^(?:error|critical|red|high)$/.test(s) ? "error" : "info";
      }
      return item;
    });
  }
  return out;
}

/** Enforce 5-tier priority, hard >=3d shelving, advice/predictedInstruction guarantees, and highlight sourceKind. */
export function postProcessCompanionPriority(input: PostProcessCompanionPriorityInput): MorningCompanion {
  const thresholdDays = Math.max(1, input.staleDays ?? DEFAULT_SHELVE_DAYS);
  const parsedDayRef = Date.parse(`${input.day}T08:00:00+08:00`);
  const refMs = input.nowMs ?? (Number.isFinite(parsedDayRef) ? parsedDayRef : Date.now());
  const ownerInactive = computeProjectOwnerInactiveDays(input, refMs);
  const streakMaps = computeConsecutiveInactiveDaysMap(input.previousCompanions ?? [], input.day, input.pendingDecisionStreaks);
  const p1Names = new Set<string>();
  const p1Ids = new Set<string>();
  const briefByProjectId = new Map<string, ProjectBriefCheckpoint>();
  const briefByProjectKey = new Map<string, ProjectBriefCheckpoint>();
  for (const brief of input.briefs ?? []) {
    if (brief.projectId) briefByProjectId.set(brief.projectId, brief);
    const pk = normProjectKey(brief.projectName);
    if (pk) briefByProjectKey.set(pk, brief);
    if (isBriefP1Candidate(brief)) {
      p1Names.add(brief.projectName.trim().toLowerCase());
      p1Ids.add(brief.projectId);
    }
  }

  const activeDecisions: MorningCompanionDecision[] = [];
  const shelvedList: MorningShelvedItem[] = [];
  const seenShelved = new Set<string>();
  const pushShelved = (item: MorningShelvedItem) => {
    if (isShelvedSuppressedBySets(item, input.answeredIds, input.snoozedIds, input.decisionReceipts)) return;
    const idKey = stripDecisionDateSuffix(item.decisionId ?? item.id);
    const titleKey = canonicalDecisionTitleKey(item.projectName, item.title);
    if ((idKey && seenShelved.has(`id:${idKey}`)) || (titleKey && seenShelved.has(`t:${titleKey}`))) return;
    if (idKey) seenShelved.add(`id:${idKey}`);
    if (titleKey) seenShelved.add(`t:${titleKey}`);
    shelvedList.push(item);
  };
  const missingSources = input.companion.missingSources ?? [];
  const matchesMissingSource = (item: { projectId?: string; projectName?: string; locator?: { projectId?: string; projectName?: string; nodeId?: string } }) => {
    const pid = item.projectId ?? item.locator?.projectId;
    const pname = item.projectName ?? item.locator?.projectName;
    const node = item.locator?.nodeId;
    return missingSources.some((m) =>
      (!node || !m.nodeId || m.nodeId === node) &&
      ((m.sourceKind === "project_assistant" && ((m.projectId && m.projectId === pid) || (pname && m.label === pname))) ||
        (m.sourceKind === "remote_node" && Boolean(m.nodeId) && m.nodeId === node)),
    );
  };
  for (const s of input.companion.shelvedItems ?? []) {
    if (matchesMissingSource(s)) continue;
    const sId = s.decisionId ?? s.id;
    const sUpdatedMs = s.updatedAt ? Date.parse(s.updatedAt) : Number.NaN;
    const sValidUpdated = Number.isFinite(sUpdatedMs);
    const sWithin24h = sValidUpdated && refMs - sUpdatedMs <= DAY_MS && sUpdatedMs <= refMs + 3600_000;
    const sFullText = [s.title, s.summary, s.advice, s.locator?.subsequentChangesSummary].filter(Boolean).join(" ");
    if (!sId.startsWith("evo:") && (sWithin24h || !sValidUpdated) && hasSubstantive24hWorsening(sFullText)) {
      if (!isShelvedSuppressedBySets(s, input.answeredIds, input.snoozedIds, input.decisionReceipts)) {
        const advice = s.advice?.trim() || "检测到近 24 小时实质新恶化，建议优先处理或直接批一句指令。";
        activeDecisions.push({
          decisionId: sId,
          category: "direction",
          priorityTier: "p2",
          title: s.title,
          summary: s.summary,
          advice,
          predictedInstruction: s.predictedInstruction?.trim() || `优先处理「${s.projectName || s.title.slice(0, 18)}」的新突发异常。`,
          options: [],
          locator: s.locator ?? {
            projectName: s.projectName,
            ...(s.projectId ? { projectId: s.projectId } : {}),
            ...(s.projectCardPath !== undefined ? { projectCardPath: s.projectCardPath } : {}),
          },
          ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
        });
      }
      continue;
    }
    pushShelved({
      ...s,
      advice: s.advice?.trim() || "系统按多日未理自动沉底，要重捡或彻底挂起可直接批一句。",
      predictedInstruction: s.predictedInstruction?.trim() || `最近先不管「${s.projectName}」这项，两周内别提醒我。`,
    });
  }

  for (const decision of input.companion.featuredDecisions) {
    const baseId = stripDecisionDateSuffix(decision.decisionId);
    const titleKey = canonicalDecisionTitleKey(decision.locator.projectName, decision.title);
    const projKeys = [normProjectKey(decision.locator.projectName), normProjectKey(decision.locator.projectCardPath?.replace(/^项目卡-|\.md$/g, ""))].filter(Boolean);
    let projectStreak = 0;
    for (const pk of projKeys) {
      projectStreak = Math.max(projectStreak, streakMaps.byProjectKey.get(pk) ?? 0);
      if (pk.length >= 3) {
        for (const [knownPk, st] of streakMaps.byProjectKey) {
          if (knownPk.length >= 3 && (pk.includes(knownPk) || knownPk.includes(pk))) projectStreak = Math.max(projectStreak, st);
        }
      }
    }
    const ownerInactiveDaysRaw = lookupProjectInactiveDays(
      ownerInactive, decision.locator.projectId, decision.locator.projectName, decision.locator.projectCardPath,
    );
    const ownerInactiveDays = ownerInactiveDaysRaw ?? 0;
    const streakDays = Math.max(
      streakMaps.byId.get(decision.decisionId) ?? 0,
      baseId ? streakMaps.byBaseId.get(baseId) ?? 0 : 0,
      titleKey ? streakMaps.byTitleKey.get(titleKey) ?? 0 : 0,
    );
    const updatedMs = decision.updatedAt ? Date.parse(decision.updatedAt) : Number.NaN;
    const validUpdated = Number.isFinite(updatedMs);
    const ageDays = validUpdated && refMs > updatedMs ? Math.floor((refMs - updatedMs) / DAY_MS) : 0;
    const isWithin24h = validUpdated && refMs - updatedMs <= DAY_MS && updatedMs <= refMs + 3600_000;
    const fullText = [decision.title, decision.summary, decision.blocker, decision.after, decision.locator.subsequentChangesSummary].filter(Boolean).join(" ");
    const mentionedStaleDays = extractMentionedStaleDays(fullText);
    const has24hWorsening = (isWithin24h || !validUpdated) && hasSubstantive24hWorsening(fullText);
    const isEvoDecision = decision.decisionId.startsWith("evo:");
    const isHighRiskUrgentEvo = isEvoDecision && has24hWorsening && P2_URGENT_RE.test(fullText);
    const hasClauseP2Urgent = fullText
      .split(/[，,。；;！!\n]+/)
      .some((c) => P2_URGENT_RE.test(c) && !NO_NEW_WORSENING_RE.test(c) && !/(?:连续|持续|长期|已断流|停滞)/.test(c));
    const isNewUrgentOrP1 =
      !isEvoDecision &&
      (decision.priorityTier === "p1" ||
        decision.category === "accept_artifact" ||
        P1_SIGNAL_RE.test(fullText) ||
        hasClauseP2Urgent ||
        has24hWorsening);
    const isItemOldOrCarryover =
      streakDays >= 1 ||
      ageDays >= thresholdDays ||
      mentionedStaleDays >= thresholdDays ||
      decision.staleArchived === true ||
      decision.priorityTier === "p5_shelved" ||
      (projectStreak >= 2 && !isNewUrgentOrP1);
    const projectCarryoverInactive = ownerInactiveDays >= thresholdDays && isItemOldOrCarryover ? ownerInactiveDays : 0;
    const effectiveInactiveDays = Math.max(decision.inactiveDays ?? 0, streakDays, ageDays, mentionedStaleDays, projectCarryoverInactive);

    const matchingBrief =
      (decision.locator.projectId ? briefByProjectId.get(decision.locator.projectId) : undefined) ??
      projKeys.map((pk) => briefByProjectKey.get(pk)).find((b): b is ProjectBriefCheckpoint => Boolean(b));
    const hasRecentOwnerBriefActivity = Boolean(
      matchingBrief &&
        matchingBrief.status !== "no_change" &&
        ((matchingBrief.longUserMessages?.length ?? 0) > 0 || (decision.category === "accept_artifact" && (isWithin24h || !validUpdated))),
    );
    const versionRefreshed =
      hasChangedVersionFromPrior(decision, input.previousCompanions) ||
      (decision.staleArchived === false &&
        mentionedStaleDays < thresholdDays &&
        !(ownerInactiveDays >= thresholdDays && projectStreak >= 2 && !isNewUrgentOrP1));
    const ownerReengaged = ownerInactiveDaysRaw === 0 || hasRecentOwnerBriefActivity || versionRefreshed;
    const explicitlyShelved = decision.priorityTier === "p5_shelved" || decision.staleArchived === true;

    const mustShelve =
      (isEvoDecision && !isHighRiskUrgentEvo) ||
      (!has24hWorsening && !ownerReengaged && (explicitlyShelved || effectiveInactiveDays >= thresholdDays));
    const advice = synthesizeAdvice(decision);
    if (mustShelve) {
      pushShelved({
        id: decision.decisionId,
        decisionId: decision.decisionId,
        projectName: decision.locator.projectName,
        ...(decision.locator.projectId ? { projectId: decision.locator.projectId } : {}),
        ...(decision.locator.projectCardPath !== undefined ? { projectCardPath: decision.locator.projectCardPath } : {}),
        title: decision.title,
        summary: decision.summary,
        inactiveDays: Math.max(effectiveInactiveDays, decision.staleArchived ? thresholdDays : 0),
        advice,
        predictedInstruction: synthesizePredictedInstruction(decision, advice, true),
        locator: decision.locator,
        ...(decision.updatedAt ? { updatedAt: decision.updatedAt } : {}),
      });
      continue;
    }

    const inferredTier = inferPriorityTier(decision, p1Names, p1Ids);
    const tier: Exclude<MorningPriorityTier, "p5_shelved"> =
      has24hWorsening && decision.priorityTier !== "p1"
        ? "p2"
        : inferredTier === "p5_shelved"
          ? "p2"
          : inferredTier;
    const predictedInstruction = synthesizePredictedInstruction(decision, advice, false);
    const extraLink = decision.extraLink ?? (decision.locator.artifactRelPath?.trim()
      ? { label: "打开交付原件", path: decision.locator.artifactRelPath.trim() }
      : undefined);
    activeDecisions.push({
      ...decision,
      priorityTier: tier,
      ...(decision.staleArchived ? { staleArchived: false } : {}),
      advice,
      predictedInstruction,
      ...(extraLink ? { extraLink } : {}),
      ...(effectiveInactiveDays > 0 && !ownerReengaged ? { inactiveDays: effectiveInactiveDays } : {}),
    });
  }

  const orderedDecisions = [
    ...activeDecisions.filter((d) => d.priorityTier === "p1"),
    ...activeDecisions.filter((d) => d.priorityTier !== "p1"),
  ];
  const normalizedHighlights = input.companion.highlights.map((h) => ({
    ...h,
    sourceKind: normalizeHighlightSourceKind(h),
    ...(h.targetProjects?.length ? { targetProjects: h.targetProjects } : {}),
    ...(h.sourceUrl?.trim() ? { sourceUrl: h.sourceUrl.trim() } : {}),
    ...(h.sourceRelPath?.trim() ? { sourceRelPath: h.sourceRelPath.trim() } : {}),
  }));
  const leadSummary = input.companion.leadSummary?.trim() || buildFallbackLeadSummary(orderedDecisions, shelvedList.length);
  const opsAlerts = buildOpsAlertsFromWindow(input.companion.opsAlerts, input.opsAnomalies);

  return MorningCompanion.parse({
    ...input.companion,
    leadSummary,
    featuredDecisions: orderedDecisions,
    highlights: normalizedHighlights,
    ...(shelvedList.length > 0 ? { shelvedItems: shelvedList } : { shelvedItems: undefined }),
    ...(opsAlerts?.length ? { opsAlerts } : {}),
  });
}
