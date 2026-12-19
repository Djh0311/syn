import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { withModuleFileLock } from "./moduleHost";
import { z } from "zod";
import path from "node:path";
import { entries } from "./acpEntries";
import type { CreateNotificationRequest, CreateScheduleRequest, ScheduleRecord, ThreadRecord, UpdateScheduleRequest } from "../shared/protocol";
import { splitLegacyModelEffort } from "../shared/modelIdentity";
import { formatCronSummary, matchesCron, minuteSlot } from "./cron";
import { IndexDb, now, httpError } from "./db";
import type { EventBus } from "./eventBus";

const lastScanSchema = z.object({
  minute: z.int(),
  timezone: z.string().optional(),
});

const validatedTimeZones = new Set<string>();

function resolveScheduleTimeZone(explicit?: string): string {
  const candidate =
    explicit?.trim() ||
    process.env.SYN_SCHEDULE_TZ?.trim() ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC";
  if (!validatedTimeZones.has(candidate)) {
    // Validate IANA timezone explicitly so misconfigurations fail cleanly.
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate });
    validatedTimeZones.add(candidate);
  }
  return candidate;
}

function toScheduleWallDate(date: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return new Date(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

export interface SchedulerDeps {
  dataDir?: string;
  timezone?: string;
  defaultAutoArchive?(): boolean;
  enqueueSlot?(schedule:ScheduleRecord,slot:string):void;
  reserveImmediate?(schedule:ScheduleRecord):void;
  lookupEntry?: (id: string) => { automationAllowed?: boolean; transport?: string };
  /** Open a foreground thread in schedule.projectId with schedule origin and ID,
   * then submit schedule.prompt with creationSource "schedule". */
  startScheduledThread(schedule: ScheduleRecord,jobId?:string): Promise<ThreadRecord>;
  isThreadActive(threadId: string): boolean;
  archiveThread(threadId: string): void | Promise<void>;
  notify(req: CreateNotificationRequest): void;
}

export class Scheduler {
  private starting = new Map<string, number>();

  private readonly storage;
  private scans = Promise.resolve();
  private minute: number | undefined;
  constructor(private db: IndexDb, private bus: EventBus, private deps: SchedulerDeps) {
    const dir = deps.dataDir ?? path.dirname(String(db.sql.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file));
    this.storage = createModuleStorage(dir, "automation");
    resolveScheduleTimeZone(deps.timezone);
  }
  dispose() { this.starting.clear(); }
  list() { return this.db.schedules(); }

  private publish(schedule: ScheduleRecord) {
    this.bus.emit({ type: "schedule-updated", schedule });
    return schedule;
  }

  private checkEntry(id: string) {
    const entry = this.deps.lookupEntry ? this.deps.lookupEntry(id) : entries(path.dirname(String(
      this.db.sql.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file))).get(id);
    if (entry?.automationAllowed === false || /^(?:devin|devin-cli)$/i.test(id))
      throw httpError(400, "该入口未开放后台定时自动化");
  }
  create(req: CreateScheduleRequest) {
    this.checkEntry(req.entryId);
    this.db.project(req.projectId);
    const modelId = typeof req.modelId === "string" ? splitLegacyModelEffort(req.modelId).modelId : req.modelId;
    return this.publish(this.db.createSchedule({ ...req, modelId, cronText: formatCronSummary(req.cron),
      enabled: req.enabled ?? true, autoArchiveOnSuccess: req.autoArchiveOnSuccess ?? this.deps.defaultAutoArchive?.() ?? true }));
  }

  update(id: string, patch: UpdateScheduleRequest) {
    const current = this.db.schedule(id);
    this.checkEntry(patch.entryId ?? current.entryId);
    if (patch.projectId !== undefined) this.db.project(patch.projectId);
    const cronText = patch.cron === undefined ? undefined : formatCronSummary(patch.cron);
    const modelId = typeof patch.modelId === "string" ? splitLegacyModelEffort(patch.modelId).modelId : patch.modelId;
    return this.publish(this.db.updateSchedule(id, { ...patch, ...(patch.modelId !== undefined ? { modelId } : {}), cronText }));
  }

  delete(id: string) {
    this.db.schedule(id);
    this.db.deleteSchedule(id);
    this.bus.emit({ type: "schedule-deleted", scheduleId: id });
  }

  private async launch(schedule: ScheduleRecord,jobId?:string) {
    this.checkEntry(schedule.entryId);
    const id = schedule.scheduleId;
    this.starting.set(id, (this.starting.get(id) ?? 0) + 1);
    try {
      const thread = await this.deps.startScheduledThread(schedule,jobId);
      if (this.exists(id)) this.publish(this.db.updateSchedule(id, { lastThreadId: thread.threadId }));
      return thread;
    } finally {
      const remaining = this.starting.get(id)! - 1;
      if (remaining) this.starting.set(id, remaining);
      else this.starting.delete(id);
    }
  }

  private exists(id: string) {
    return !!this.db.sql.prepare("SELECT 1 FROM schedules WHERE schedule_id=?").get(id);
  }

  tick(nowDate = new Date()) {
    const scan = this.scans.then(() => this.scanThrough(nowDate));
    this.scans = scan.then(() => {}, () => {});
    return scan;
  }
  private async scanThrough(nowDate: Date) {
    const current = Math.floor(nowDate.getTime() / 60000);
    const timezone = resolveScheduleTimeZone(this.deps.timezone);
    this.minute ??= withModuleFileLock(
      this.storage,
      "last-scan.json",
      () => this.storage.readJson("last-scan.json", lastScanSchema)?.minute,
    );
    const first = Math.min(current, Math.max(current - 10, (this.minute ?? current - 1) + 1));
    let enqueued = false;
    for (let minute = first; minute <= current; minute++) {
      if (await this.scanMinute(minute === current ? nowDate : new Date(minute * 60000), timezone)) enqueued = true;
      if (minute !== this.minute) {
        withModuleFileLock(this.storage, "last-scan.json", () => {
          const persisted = this.storage.readJson("last-scan.json", lastScanSchema)?.minute;
          if (persisted !== undefined && persisted >= minute) {
            this.minute = persisted;
            return;
          }
          this.storage.writeJson("last-scan.json", { minute, timezone });
          this.minute = minute;
        });
      }
    }
    return enqueued;
  }
  private busy(id: string) {
    return this.starting.has(id) || this.db.sql.prepare(
      "SELECT thread_id FROM threads WHERE origin_kind='schedule' AND origin_id=? AND archived=0"
    ).all(id).some(t => this.deps.isThreadActive(String(t.thread_id)));
  }
  private async scanMinute(nowDate: Date, timezone = resolveScheduleTimeZone(this.deps.timezone)) {
    const wallDate = toScheduleWallDate(nowDate, timezone);
    const slot = minuteSlot(wallDate);
    let enqueued = false;
    await Promise.all(this.list().filter(s => s.enabled).map(async s => {
      if (!matchesCron(s.cron, wallDate) || s.lastRunSlot === slot) return;
      const skip = this.busy(s.scheduleId);
      const at = nowDate.toISOString();
      if (!skip && this.deps.enqueueSlot) {
        try {
          this.deps.enqueueSlot(s, slot);
          enqueued = true;
        } catch (error) {
          if (this.exists(s.scheduleId)) this.publish(this.db.updateSchedule(s.scheduleId, { lastOutcome: "error" }));
          this.notifyError(s, error instanceof Error ? error.message : String(error));
          return;
        }
      }
      const claim = this.db.sql.prepare(`UPDATE schedules SET last_run_slot=?,
        last_run_at=CASE WHEN ? THEN last_run_at ELSE ? END, updated_at=?
        WHERE schedule_id=? AND enabled=1 AND last_run_slot IS NOT ?`)
        .run(slot, Number(skip), at, now(), s.scheduleId, slot);
      if (!claim.changes) return;
      const claimed = this.publish(this.db.schedule(s.scheduleId));
      if (!skip && !this.deps.enqueueSlot) {
        try { await this.launch(claimed); }
        catch (error) {
          if (this.exists(s.scheduleId)) this.publish(this.db.updateSchedule(s.scheduleId, { lastOutcome: "error" }));
          this.notifyError(s, String(error));
        }
      }
    }));
    return enqueued;
  }

  async runQueued(id:string, jobId:string) {
    if (this.busy(id)) return {skipped:true} as const;
    const s = this.db.schedule(id);
    try {
      const thread = await this.launch(s, jobId);
      return {threadId: thread.threadId};
    } catch (error) {
      if (this.exists(id)) this.publish(this.db.updateSchedule(id, { lastOutcome: "error" }));
      this.notifyError(s, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  runNow(id: string) {
    const schedule = this.db.schedule(id);
    this.checkEntry(schedule.entryId);
    this.deps.reserveImmediate?.(schedule);
    return this.launch(this.publish(this.db.updateSchedule(id, { lastRunAt: now() })));
  }

  private notifyError(s: ScheduleRecord, message: string, threadId?: string) {
    this.deps.notify({ level: "error", title: `定时任务：${s.name}`, message, threadId,
      projectId: s.projectId, dedupKey: "schedule-err:" + s.scheduleId });
  }

  async onThreadSettled(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") {
    if (thread.originKind !== "schedule" || !thread.originId || !this.exists(thread.originId)) return;
    const s = this.db.schedule(thread.originId);
    if (s.lastThreadId === thread.threadId) this.publish(this.db.updateSchedule(s.scheduleId, { lastOutcome: outcome }));
    if (outcome !== "ok") this.notifyError(s, thread.errorMessage ?? (outcome === "error" ? "执行失败" : "执行已取消"), thread.threadId);
    else if (s.autoArchiveOnSuccess) await this.deps.archiveThread(thread.threadId);
  }
}
