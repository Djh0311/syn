import { createHash } from "node:crypto";
import { redactSecrets } from "../../shared/redaction";
import type { KernelSnapshot, MorningCompanion, MorningCompanionHighlight } from "../../shared/protocol";
import { morningActivityWindow } from "./morningActivity";

type Records = Pick<KernelSnapshot, "threads"> & Partial<Pick<KernelSnapshot, "schedules" | "notifications">>;
const cleanText = (value: string) => redactSecrets(value).replace(/\s+/g, " ").trim();

function shanghaiDayOf(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Use the same snapshot as the project screen. Include failures before today's press time. */
export function collectMorningScheduleRisks(
  records: Records, nodeId: string, machineLabel: string, day: string, nowMs: number,
): MorningCompanionHighlight[] {
  const { startMs } = morningActivityWindow(day);
  const schedules = new Map(records.schedules?.map(s => [s.scheduleId, s]));
  const threads = new Map(records.threads.map(t => [t.threadId, t]));
  const unresolvedErrScheduleIds = new Set(
    (records.notifications ?? [])
      .filter((note) => !note.resolved && note.level === "error" && note.dedupKey?.startsWith("schedule-err:"))
      .map((note) => note.dedupKey!.slice("schedule-err:".length)),
  );
  const risks = new Map<string, { latestTime: number; detail?: string; threadIds: Set<string>; highlight: MorningCompanionHighlight }>();
  const add = (id: string, at: string, outcome: string, threadId?: string | null, detail?: string | null) => {
    const time = Date.parse(at);
    if (!(time >= startMs && time <= nowMs)) return;
    const schedule = schedules.get(id);
    const name = cleanText(schedule?.name || threads.get(threadId ?? "")?.title || id);
    const key = threadId
      ? `schedule-issue:${nodeId}:${id}:${shanghaiDayOf(time)}`
      : "schedule-risk:" + createHash("sha256").update(JSON.stringify([nodeId, id, at])).digest("hex").slice(0, 24);
    const lastSuccessMs = schedule?.lastOutcome === "ok"
      ? Math.max(Date.parse(schedule.lastRunAt ?? "") || 0, Date.parse(schedule.updatedAt) || 0)
      : 0;
    const recovered =
      schedule?.lastOutcome === "ok" &&
      (lastSuccessMs > time || (lastSuccessMs >= time && (!threadId || schedule.lastThreadId !== threadId)));
    if (recovered && !unresolvedErrScheduleIds.has(id)) return;
    const existing = risks.get(key);
    const prevCount = existing?.threadIds.size ?? 0;
    const mergedThreadIds = new Set(existing?.threadIds);
    if (threadId) mergedThreadIds.add(threadId);
    const cleanDetail = detail?.trim() || undefined;
    if (existing && time < existing.latestTime && (existing.detail || !cleanDetail) && mergedThreadIds.size === prevCount) {
      return;
    }
    const useNew = !existing || time >= existing.latestTime;
    const effectiveTime = existing ? Math.max(existing.latestTime, time) : time;
    const effectiveDetail = useNew ? (cleanDetail ?? existing?.detail) : (existing?.detail ?? cleanDetail);
    const effectiveThreadId = (useNew ? (threadId ?? existing?.highlight.locator?.threadId) : (existing?.highlight.locator?.threadId ?? threadId)) ?? undefined;
    const status = outcome === "cancelled" ? "已取消" : "失败";
    const when = new Date(effectiveTime).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    const countSuffix = mergedThreadIds.size > 1 ? ` · 共 ${mergedThreadIds.size} 次失败` : "";
    risks.set(key, {
      latestTime: effectiveTime,
      detail: effectiveDetail,
      threadIds: mergedThreadIds,
      highlight: {
        id: key, section: "risk", title: `定时任务${status} · ${name}`,
        summary: cleanText(`${machineLabel} · ${when}（北京时间）${effectiveDetail ? " · " + effectiveDetail : ""}${countSuffix}${recovered ? " · 后续运行已成功" : " · 请查看任务记录"}`),
        locator: { nodeId, machineLabel, projectName: name, projectId: schedule?.projectId, threadId: effectiveThreadId },
        evidence: [`scheduleId=${id}`, ...Array.from(mergedThreadIds, (tid) => `threadId=${tid}`)],
      },
    });
  };
  // Preserve failed runs even when a later run has replaced lastOutcome.
  for (const t of records.threads) {
    if (t.originKind === "schedule" && t.originId && t.status === "error")
      add(t.originId, t.lastActivityAt || t.updatedAt, "error", t.threadId, t.errorMessage);
  }
  // Enqueue errors have no run or thread. A scheduler notification is their durable record.
  const failedBeforeStart = new Set<string>();
  for (const note of records.notifications ?? []) {
    if (note.level !== "error" || !note.dedupKey?.startsWith("schedule-err:")) continue;
    const id = note.dedupKey.slice("schedule-err:".length);
    const s = schedules.get(id);
    // Resolving a notification updates `updatedAt` without changing when the
    // failure happened. An unresolved deduplicated notification uses its latest
    // update because repeated failures refresh that timestamp.
    const occurredAt = note.resolved ? note.createdAt : note.updatedAt;
    const occurredMs = Date.parse(occurredAt);
    // A failed enqueue does not change lastRunAt or lastThreadId. Neither identifies this failure.
    if (s && !note.threadId && occurredMs >= Date.parse(s.lastRunAt ?? s.updatedAt)) failedBeforeStart.add(id);
    add(id, occurredAt, s?.lastThreadId === note.threadId ? s?.lastOutcome ?? "error" : "error", note.threadId, note.message);
  }
  for (const s of schedules.values()) {
    if (s.lastOutcome !== "error" && s.lastOutcome !== "cancelled") continue;
    if (failedBeforeStart.has(s.scheduleId)) continue;
    const last = threads.get(s.lastThreadId ?? "");
    if (last?.status === "running" || last?.status === "waiting_approval") continue;
    add(s.scheduleId, s.lastRunAt ?? s.updatedAt, s.lastOutcome, s.lastThreadId, last?.errorMessage);
  }
  return [...risks.values()].map((entry) => entry.highlight);
}

function previousMorningDay(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  if (![year, month, date].every(Number.isFinite)) throw new Error("无效业务日期：" + day);
  return new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
}

export function filterPreviouslyDeliveredMorningScheduleRisks(
  risks: readonly MorningCompanionHighlight[],
  day: string,
  readCompanion: (day: string) => MorningCompanion | null,
): MorningCompanionHighlight[] {
  if (!risks.length) return [];
  const previous = readCompanion(previousMorningDay(day));
  if (!previous) return [...risks];
  const delivered = new Set(previous.highlights.filter((highlight) => highlight.section === "risk").map((highlight) => highlight.id));
  return risks.filter((risk) => !delivered.has(risk.id));
}

const PRIMARY_ACTION_HEADING_RE = /^今日真需出面(?:\s|$|（|\()/;
const FALLBACK_ACTION_HEADING_RE = /出面|需.*拍板|需.*关注/;
const NO_WORRY_PLACEHOLDER_RE = /^\s*(?:[-*+]\s+)?今天没什么要你操心(?:[（(][^）)]*[）)])?[。.!！]*\s*$/;

function formatConciseScheduleRiskBullet(risk: MorningCompanionHighlight): string {
  const machine = risk.locator?.machineLabel?.trim();
  const text = machine ? `${risk.title}（${machine}，详见风险卡片）` : `${risk.title}（详见风险卡片）`;
  return "- " + text.replace(/[\\`*_<>[\]()#]/g, "\\$&");
}

/** Merge schedule risks into the action section (keeping the body within 3 sections) before redaction and atomic commit. */
export function mergeMorningScheduleRisks(markdown: string, companion: MorningCompanion, risks: MorningCompanionHighlight[]) {
  if (!risks.length) return { markdown, companion };
  const riskLines = risks.map(formatConciseScheduleRiskBullet);
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const mdLines = markdown.replace(/\r\n/g, "\n").split("\n");
  let fence = "";
  let primaryIdx = -1;
  let fallbackIdx = -1;
  let firstH2Idx = -1;
  const headingIndices: number[] = [];

  for (let i = 0; i < mdLines.length; i++) {
    const line = mdLines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (fenceMatch && fenceMatch[1].startsWith(fence) && !fenceMatch[2].trim()) fence = "";
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h2) continue;
    headingIndices.push(i);
    if (firstH2Idx < 0) firstH2Idx = i;
    const title = h2[1]!.trim();
    if (primaryIdx < 0 && PRIMARY_ACTION_HEADING_RE.test(title)) primaryIdx = i;
    else if (fallbackIdx < 0 && FALLBACK_ACTION_HEADING_RE.test(title)) fallbackIdx = i;
  }

  // Never create a 4th H2 section: fall back to the first existing section if 3+ headings already exist.
  const targetIdx = primaryIdx >= 0 ? primaryIdx : fallbackIdx >= 0 ? fallbackIdx : headingIndices.length >= 3 ? firstH2Idx : -1;
  let nextMarkdown: string;
  if (targetIdx >= 0) {
    let nextHeadingIdx = headingIndices.find((idx) => idx > targetIdx) ?? mdLines.length;
    for (let i = nextHeadingIdx - 1; i > targetIdx; i--) {
      if (NO_WORRY_PLACEHOLDER_RE.test(mdLines[i]!)) {
        mdLines.splice(i, 1);
        nextHeadingIdx--;
      }
    }
    let insertAt = nextHeadingIdx;
    while (insertAt > targetIdx + 1 && !mdLines[insertAt - 1]!.trim()) insertAt--;
    mdLines.splice(insertAt, 0, ...riskLines);
    nextMarkdown = mdLines.join(newline);
  } else if (firstH2Idx >= 0) {
    const block = ["## 今日真需出面", ...riskLines, ""];
    if (firstH2Idx > 0 && mdLines[firstH2Idx - 1]!.trim()) block.unshift("");
    mdLines.splice(firstH2Idx, 0, ...block);
    nextMarkdown = mdLines.join(newline);
  } else {
    nextMarkdown = [markdown.trimEnd(), "", "## 今日真需出面", ...riskLines, ""].join(newline);
  }

  return {
    markdown: nextMarkdown,
    companion: { ...companion, highlights: [...risks, ...companion.highlights] },
  };
}
