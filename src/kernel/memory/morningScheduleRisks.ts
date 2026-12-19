import { createHash } from "node:crypto";
import { redactSecrets } from "../../shared/redaction";
import type { KernelSnapshot, MorningCompanion, MorningCompanionHighlight } from "../../shared/protocol";
import { morningActivityWindow } from "./morningActivity";

type Records = Pick<KernelSnapshot, "threads"> & Partial<Pick<KernelSnapshot, "schedules" | "notifications">>;
const cleanText = (value: string) => redactSecrets(value).replace(/\s+/g, " ").trim();

/** Use the same snapshot as the project screen. Include failures before today's press time. */
export function collectMorningScheduleRisks(
  records: Records, nodeId: string, machineLabel: string, day: string, nowMs: number,
): MorningCompanionHighlight[] {
  const { startMs } = morningActivityWindow(day);
  const schedules = new Map(records.schedules?.map(s => [s.scheduleId, s]));
  const threads = new Map(records.threads.map(t => [t.threadId, t]));
  const risks = new Map<string, MorningCompanionHighlight>();
  const add = (id: string, at: string, outcome: string, threadId?: string | null, detail?: string | null) => {
    const time = Date.parse(at);
    if (!(time >= startMs && time <= nowMs)) return;
    const schedule = schedules.get(id);
    const name = cleanText(schedule?.name || threads.get(threadId ?? "")?.title || id);
    const key = "schedule-risk:" + createHash("sha256").update(JSON.stringify(threadId ? [nodeId, threadId] : [nodeId, id, at])).digest("hex").slice(0, 24);
    if (risks.has(key) && !detail) return;
    const recovered = schedule?.lastOutcome === "ok" && Date.parse(schedule.lastRunAt ?? "") > time;
    const status = outcome === "cancelled" ? "已取消" : "失败";
    const when = new Date(time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    risks.set(key, {
      id: key, section: "risk", title: `定时任务${status} · ${name}`,
      summary: cleanText(`${machineLabel} · ${when}（北京时间）${detail ? " · " + detail : ""}${recovered ? " · 后续运行已成功" : " · 请查看任务记录"}`),
      locator: { nodeId, machineLabel, projectName: name, projectId: schedule?.projectId, threadId: threadId ?? undefined },
      evidence: [`scheduleId=${id}`, ...(threadId ? [`threadId=${threadId}`] : [])],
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
  return [...risks.values()];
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

/** Append after editing, before the existing redaction and atomic Markdown/JSON commit. */
export function mergeMorningScheduleRisks(markdown: string, companion: MorningCompanion, risks: MorningCompanionHighlight[]) {
  if (!risks.length) return { markdown, companion };
  const lines = risks.map(r => "- " + (r.title + "：" + r.summary).replace(/[\\`*_<>[\]()#]/g, "\\$&"));
  return {
    markdown: [markdown.trimEnd(), "", "## 定时任务风险", ...lines, ""].join("\n"),
    companion: { ...companion, highlights: [...risks, ...companion.highlights] },
  };
}
