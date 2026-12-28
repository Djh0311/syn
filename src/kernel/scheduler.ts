import { createModuleStorage } from "../infra/gateway/moduleStorage";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../infra/config/unifiedConfigStore";
import { isEntryAutomationAllowed } from "../shared/contracts/synHubAuthz";
import { withModuleFileLock } from "./moduleHost";
import { z } from "zod";
import path from "node:path";
import { entries } from "./acpEntries";
import type { CreateNotificationRequest, CreateScheduleRequest, ScheduleRecord, ThreadRecord, UpdateScheduleRequest } from "../shared/protocol";
import { splitLegacyModelEffort } from "../shared/modelIdentity";
import { formatCronSummary, matchesCron, minuteSlot } from "./cron";
import { IndexDb, now, httpError } from "./db";
import type { EventBus } from "./eventBus";
import { assertProjectRunnable, getProjectArchiveInfo, isProjectArchived } from "./projectLifecycle";
import {
  ScheduleClaimStore,
  buildScheduleClaimKey,
  buildScheduleDedupeKey,
  buildScheduleErrorDedupKey,
} from "./scheduleClaims";

const lastScanSchema = z.object({
  minute: z.int(),
  timezone: z.string().optional(),
});

const MAX_MISSED_LOOKBACK_MINUTES = 24 * 60;

export interface ScheduleEnqueueContext {
  machineId: string;
  projectId: string;
  archiveEpoch: number;
  scheduleRev: number;
  timezone: string;
  slot: string;
  claimKey: string;
  dedupeKey: string;
}

export interface RunQueuedContext {
  entryId?: string;
  projectId?: string;
  archiveEpoch?: number;
  scheduleRev?: number;
  slot?: string;
  timezone?: string;
  claimKey?: string;
}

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
  machineId?: string;
  timezone?: string;
  defaultAutoArchive?(): boolean;
  hasPendingJob?(dedupeKey: string): boolean;
  enqueueSlot?(schedule: ScheduleRecord, slot: string, context?: ScheduleEnqueueContext): void;
  reserveImmediate?(schedule: ScheduleRecord): void;
  lookupEntry?: (id: string) => { automationAllowed?: boolean; transport?: string };
  /** Open a foreground thread in schedule.projectId with schedule origin and ID,
   * then submit schedule.prompt with creationSource "schedule". */
  startScheduledThread(schedule: ScheduleRecord, jobId?: string): Promise<ThreadRecord>;
  isThreadActive(threadId: string): boolean;
  archiveThread(threadId: string): void | Promise<void>;
  notify(req: CreateNotificationRequest): void;
}

export class Scheduler {
  private starting = new Map<string, number>();

  private readonly dataDir: string;
  private readonly storage;
  private readonly machineId: string;
  readonly claims: ScheduleClaimStore;
  private scans = Promise.resolve();
  private minute: number | undefined;
  private pendingCorruptedStartMinute: number | undefined;
  constructor(private db: IndexDb, private bus: EventBus, private deps: SchedulerDeps) {
    const dir = deps.dataDir ?? path.dirname(String(db.sql.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file));
    this.dataDir = dir;
    this.storage = createModuleStorage(dir, "automation");
    this.claims = new ScheduleClaimStore(this.storage);
    this.machineId = deps.machineId?.trim() || "local";
    resolveScheduleTimeZone(deps.timezone);
  }
  dispose() { this.starting.clear(); }
  list() { return this.db.schedules(); }

  private missedRunWindowMinutes(): number {
    if (isUnifiedConfigInitialized(this.dataDir)) {
      try {
        const configured =
          readCommittedUnifiedConfig(this.dataDir).domains["runtime-and-automation"].automation
            .missedRunWindowMinutes;
        if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1) {
          return configured;
        }
      } catch (err) {
        console.warn("[scheduler] 读取统一配置 missedRunWindowMinutes 失败，回退默认 10 分钟:", err);
      }
    }
    return 10;
  }

  private publish(schedule: ScheduleRecord) {
    this.bus.emit({ type: "schedule-updated", schedule });
    return schedule;
  }

  private checkEntry(id: string, projectId?: string) {
    const entry = this.deps.lookupEntry ? this.deps.lookupEntry(id) : entries(this.dataDir).get(id);
    let permissions = undefined;
    if (isUnifiedConfigInitialized(this.dataDir)) {
      try {
        permissions = readCommittedUnifiedConfig(this.dataDir).domains.permissions;
      } catch (err) {
        console.warn("[scheduler] 读取统一配置 permissions 失败，沿用入口默认值:", err);
      }
    }
    const decision = isEntryAutomationAllowed({
      entryId: id,
      entryDefaultAllowed: entry?.automationAllowed,
      channelAutomation: permissions?.channelAutomation,
      groups: permissions?.groups,
      caller: { role: "schedule", ...(projectId ? { projectId } : {}) },
    });
    if (!decision.allowed) {
      throw httpError(400, decision.reason ?? "该入口未开放后台定时自动化");
    }
  }
  create(req: CreateScheduleRequest) {
    this.checkEntry(req.entryId, req.projectId);
    this.db.project(req.projectId);
    const modelId = typeof req.modelId === "string" ? splitLegacyModelEffort(req.modelId).modelId : req.modelId;
    return this.publish(this.db.createSchedule({ ...req, modelId, cronText: formatCronSummary(req.cron),
      enabled: req.enabled ?? true, autoArchiveOnSuccess: req.autoArchiveOnSuccess ?? this.deps.defaultAutoArchive?.() ?? true }));
  }

  update(id: string, patch: UpdateScheduleRequest) {
    const current = this.db.schedule(id);
    const nextEnabled = patch.enabled ?? current.enabled;
    if (nextEnabled) {
      this.checkEntry(patch.entryId ?? current.entryId, patch.projectId ?? current.projectId);
    }
    if (patch.projectId !== undefined) this.db.project(patch.projectId);
    const cronText = patch.cron === undefined ? undefined : formatCronSummary(patch.cron);
    const modelId = typeof patch.modelId === "string" ? splitLegacyModelEffort(patch.modelId).modelId : patch.modelId;
    const revChanged =
      (patch.cron !== undefined && patch.cron !== current.cron) ||
      (patch.prompt !== undefined && patch.prompt !== current.prompt) ||
      (patch.entryId !== undefined && patch.entryId !== current.entryId) ||
      (patch.modelId !== undefined && modelId !== current.modelId) ||
      (patch.projectId !== undefined && patch.projectId !== current.projectId) ||
      (patch.enabled !== undefined && patch.enabled !== current.enabled);
    const nextRev = revChanged ? (current.scheduleRev ?? 1) + 1 : undefined;
    return this.publish(this.db.updateSchedule(id, {
      ...patch,
      ...(patch.modelId !== undefined ? { modelId } : {}),
      cronText,
      ...(nextRev !== undefined ? { scheduleRev: nextRev } : {}),
    }));
  }

  delete(id: string) {
    this.db.schedule(id);
    this.db.deleteSchedule(id);
    this.bus.emit({ type: "schedule-deleted", scheduleId: id });
  }

  private async launch(schedule: ScheduleRecord, jobId?: string, claimKey?: string) {
    this.checkEntry(schedule.entryId, schedule.projectId);
    const id = schedule.scheduleId;
    this.starting.set(id, (this.starting.get(id) ?? 0) + 1);
    try {
      const thread = await this.deps.startScheduledThread(schedule, jobId);
      if (claimKey) this.claims.markStarted(claimKey, thread.threadId);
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

  private notifyMissed(
    s: ScheduleRecord,
    missedSlots: string[],
    timezone: string,
    reasonPrefix = "超出 10 分钟补跑窗口",
  ) {
    if (missedSlots.length === 0) return;
    const sorted = [...new Set(missedSlots)].sort();
    const message =
      sorted.length === 1
        ? `${reasonPrefix}，漏跑时段：${sorted[0]}（${timezone}）`
        : `${reasonPrefix}，共漏跑 ${sorted.length} 个时段（${sorted[0]} ～ ${sorted[sorted.length - 1]}，${timezone}）`;
    this.claims.recordIssue({
      machineId: this.machineId,
      scheduleId: s.scheduleId,
      projectId: s.projectId,
      kind: "missed",
      message,
      missedSlots: sorted,
    });
    this.notifyError(s, message);
  }

  private reconcileStaleClaims(currentMinute: number, defaultTimezone: string, windowMinutes = this.missedRunWindowMinutes()) {
    const cutoffDate = new Date((currentMinute - windowMinutes) * 60000);
    const defaultCutoffSlot = minuteSlot(toScheduleWallDate(cutoffDate, defaultTimezone));
    const converted = this.claims.reconcileStaleClaims({
      machineId: this.machineId,
      cutoffSlot: defaultCutoffSlot,
      cutoffSlotForTimezone: (tz) => {
        try {
          return minuteSlot(toScheduleWallDate(cutoffDate, tz));
        } catch {
          return defaultCutoffSlot;
        }
      },
      hasPendingJob: this.deps.hasPendingJob,
    });
    if (converted.length === 0) return;
    const bySchedule = new Map<string, { timezone: string; slots: string[] }>();
    for (const claim of converted) {
      const entry = bySchedule.get(claim.scheduleId) ?? { timezone: claim.timezone, slots: [] };
      entry.slots.push(claim.slot);
      bySchedule.set(claim.scheduleId, entry);
    }
    for (const [scheduleId, group] of bySchedule) {
      if (!this.exists(scheduleId)) continue;
      const schedule = this.db.schedule(scheduleId);
      this.notifyMissed(schedule, group.slots, group.timezone, "认领后未入队或进程中断");
    }
  }

  private recordMissedWindow(
    startMinute: number,
    endMinute: number,
    timezone: string,
    windowMinutes = 10,
  ): { corrupted: boolean } {
    if (startMinute > endMinute) return { corrupted: false };
    const candidates = this.list().filter((s) => s.enabled && !isProjectArchived(this.db, s.projectId));
    for (const s of candidates) {
      const projInfo = getProjectArchiveInfo(this.db, s.projectId);
      if (!projInfo || projInfo.archived) continue;
      const missedSlots: string[] = [];
      for (let m = startMinute; m <= endMinute; m++) {
        const wallDate = toScheduleWallDate(new Date(m * 60000), timezone);
        if (!matchesCron(s.cron, wallDate)) continue;
        const slot = minuteSlot(wallDate);
        if (s.lastRunSlot && slot <= s.lastRunSlot) continue;
        const recorded = this.claims.recordMissedSlot({
          machineId: this.machineId,
          scheduleId: s.scheduleId,
          projectId: s.projectId,
          archiveEpoch: projInfo.archiveEpoch,
          scheduleRev: s.scheduleRev ?? 1,
          timezone,
          slot,
          reason: windowMinutes === 10 ? "missed_window_gt_10m" : `missed_window_gt_${windowMinutes}m`,
        });
        if (recorded.corrupted) {
          return { corrupted: true };
        }
        if (recorded.recorded) missedSlots.push(slot);
      }
      if (missedSlots.length > 0) {
        this.notifyMissed(s, missedSlots, timezone, `超出 ${windowMinutes} 分钟补跑窗口`);
      }
    }
    return { corrupted: false };
  }

  private async scanThrough(nowDate: Date) {
    const current = Math.floor(nowDate.getTime() / 60000);
    const timezone = resolveScheduleTimeZone(this.deps.timezone);
    const windowMinutes = this.missedRunWindowMinutes();
    this.reconcileStaleClaims(current, timezone, windowMinutes);
    this.minute ??= withModuleFileLock(
      this.storage,
      "last-scan.json",
      () => this.storage.readJson("last-scan.json", lastScanSchema)?.minute,
    );
    const effectiveWatermark =
      this.minute ?? (this.pendingCorruptedStartMinute !== undefined ? this.pendingCorruptedStartMinute - 1 : undefined);
    if (effectiveWatermark !== undefined && effectiveWatermark < current - windowMinutes) {
      const missedStart = Math.max(effectiveWatermark + 1, current - MAX_MISSED_LOOKBACK_MINUTES);
      const missedResult = this.recordMissedWindow(missedStart, current - windowMinutes - 1, timezone, windowMinutes);
      if (missedResult.corrupted) {
        console.warn(
          `[scheduler] schedule-claims.json 读取损坏，已停止推进 last-scan.json 与扫描水位（保持在 minute=${this.minute ?? effectiveWatermark}），保留漏跑补跑机会`,
        );
        return false;
      }
    }
    const first = Math.min(current, Math.max(current - windowMinutes, (effectiveWatermark ?? current - 1) + 1));
    let enqueued = false;
    for (let minute = first; minute <= current; minute++) {
      const scanResult = await this.scanMinute(minute === current ? nowDate : new Date(minute * 60000), timezone);
      if (scanResult.enqueued) enqueued = true;
      if (scanResult.corrupted) {
        if (this.minute === undefined) {
          this.pendingCorruptedStartMinute =
            this.pendingCorruptedStartMinute === undefined ? minute : Math.min(this.pendingCorruptedStartMinute, minute);
        }
        console.warn(
          `[scheduler] schedule-claims.json 读取损坏，已停止推进 last-scan.json 与扫描水位（保持在 minute=${this.minute ?? "unset"}，未推进至 ${minute}），保留补跑机会`,
        );
        break;
      }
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
      this.pendingCorruptedStartMinute = undefined;
    }
    return enqueued;
  }
  private busy(id: string) {
    return this.starting.has(id) || this.db.sql.prepare(
      "SELECT thread_id FROM threads WHERE origin_kind='schedule' AND origin_id=? AND archived=0"
    ).all(id).some(t => this.deps.isThreadActive(String(t.thread_id)));
  }
  private async scanMinute(
    nowDate: Date,
    timezone = resolveScheduleTimeZone(this.deps.timezone),
  ): Promise<{ enqueued: boolean; corrupted: boolean }> {
    const wallDate = toScheduleWallDate(nowDate, timezone);
    const slot = minuteSlot(wallDate);
    let enqueued = false;
    let corrupted = false;
    await Promise.all(this.list().filter(s => s.enabled).map(async s => {
      if (!matchesCron(s.cron, wallDate) || (s.lastRunSlot && slot <= s.lastRunSlot)) return;
      const projInfo = getProjectArchiveInfo(this.db, s.projectId);
      if (!projInfo || projInfo.archived) return;
      const skip = this.busy(s.scheduleId);
      const at = nowDate.toISOString();
      const scheduleRev = s.scheduleRev ?? 1;
      const claimKey = buildScheduleClaimKey(this.machineId, s.scheduleId, timezone, slot);
      const dedupeKey = buildScheduleDedupeKey(this.machineId, s.scheduleId, timezone, slot);

      const claimedSlot = this.claims.claimSlot({
        machineId: this.machineId,
        scheduleId: s.scheduleId,
        projectId: s.projectId,
        archiveEpoch: projInfo.archiveEpoch,
        scheduleRev,
        timezone,
        slot,
        status: skip ? "skipped" : "claimed",
        ...(skip ? { reason: "previous_run_active" } : {}),
        claimedAt: at,
      });
      if (claimedSlot.corrupted) {
        corrupted = true;
        return;
      }
      if (!claimedSlot.claimed) return;

      const prevLastRunSlot = s.lastRunSlot ?? null;
      const prevLastRunAt = s.lastRunAt ?? null;
      const claim = this.db.sql.prepare(`UPDATE schedules SET last_run_slot=?,
        last_run_at=CASE WHEN ? THEN last_run_at ELSE ? END, updated_at=?
        WHERE schedule_id=? AND enabled=1 AND (last_run_slot IS NULL OR last_run_slot < ?)`)
        .run(slot, Number(skip), at, now(), s.scheduleId, slot);
      if (!claim.changes) {
        this.claims.markSkipped(claimKey, "db_claim_raced");
        return;
      }
      const claimed = this.publish(this.db.schedule(s.scheduleId));
      if (!skip && this.deps.enqueueSlot) {
        try {
          this.deps.enqueueSlot(claimed, slot, {
            machineId: this.machineId,
            projectId: s.projectId,
            archiveEpoch: projInfo.archiveEpoch,
            scheduleRev,
            timezone,
            slot,
            claimKey,
            dedupeKey,
          });
          enqueued = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.claims.markSkipped(claimKey, `enqueue_failed:${message}`);
          this.claims.recordIssue({
            machineId: this.machineId,
            scheduleId: s.scheduleId,
            projectId: s.projectId,
            kind: "error",
            message,
          });
          if (this.exists(s.scheduleId)) {
            this.db.sql.prepare(
              "UPDATE schedules SET last_run_slot=?, last_run_at=?, last_outcome='error', updated_at=? WHERE schedule_id=? AND last_run_slot=?"
            ).run(prevLastRunSlot, prevLastRunAt, now(), s.scheduleId, slot);
            this.publish(this.db.schedule(s.scheduleId));
          }
          this.notifyError(s, message);
          return;
        }
      } else if (!skip && !this.deps.enqueueSlot) {
        try { await this.launch(claimed, undefined, claimKey); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.claims.markSkipped(claimKey, `launch_failed:${message}`);
          this.claims.recordIssue({
            machineId: this.machineId,
            scheduleId: s.scheduleId,
            projectId: s.projectId,
            kind: "error",
            message,
          });
          if (this.exists(s.scheduleId)) this.publish(this.db.updateSchedule(s.scheduleId, { lastOutcome: "error" }));
          this.notifyError(s, message);
        }
      }
    }));
    return { enqueued, corrupted };
  }

  async runQueued(id: string, jobId: string, context?: RunQueuedContext) {
    if (!this.exists(id)) {
      if (context?.claimKey) this.claims.markSkipped(context.claimKey, "schedule_deleted");
      return { skipped: true, reason: "schedule_deleted" } as const;
    }
    const s = this.db.schedule(id);
    if (!s.enabled) {
      if (context?.claimKey) this.claims.markSkipped(context.claimKey, "schedule_disabled");
      return { skipped: true, reason: "schedule_disabled" } as const;
    }
    if (context?.entryId && s.entryId !== context.entryId) {
      if (context.claimKey) this.claims.markSkipped(context.claimKey, "entry_changed");
      return { skipped: true, reason: "entry_changed" } as const;
    }
    if (context?.projectId && s.projectId !== context.projectId) {
      if (context.claimKey) this.claims.markSkipped(context.claimKey, "project_changed");
      return { skipped: true, reason: "project_changed" } as const;
    }
    if (context?.scheduleRev !== undefined && (s.scheduleRev ?? 1) !== context.scheduleRev) {
      if (context.claimKey) this.claims.markSkipped(context.claimKey, "schedule_rev_mismatch");
      return { skipped: true, reason: "schedule_rev_mismatch" } as const;
    }
    try {
      assertProjectRunnable(this.db, s.projectId, context?.archiveEpoch, "执行定时任务");
    } catch (error) {
      const reason = (error as { code?: string })?.code ?? "project_not_runnable";
      if (context?.claimKey) this.claims.markSkipped(context.claimKey, error instanceof Error ? error.message : String(error));
      return { skipped: true, reason } as const;
    }
    if (this.busy(id)) {
      if (context?.claimKey) this.claims.markSkipped(context.claimKey, "previous_run_active");
      return { skipped: true, reason: "busy" } as const;
    }
    try {
      const thread = await this.launch(s, jobId, context?.claimKey);
      return { threadId: thread.threadId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (context?.claimKey) this.claims.markSkipped(context.claimKey, `run_failed:${message}`);
      this.claims.recordIssue({
        machineId: this.machineId,
        scheduleId: s.scheduleId,
        projectId: s.projectId,
        kind: "error",
        message,
      });
      if (this.exists(id)) this.publish(this.db.updateSchedule(id, { lastOutcome: "error" }));
      this.notifyError(s, message);
      throw error;
    }
  }

  runNow(id: string) {
    const schedule = this.db.schedule(id);
    assertProjectRunnable(this.db, schedule.projectId, undefined, "运行定时任务");
    this.checkEntry(schedule.entryId, schedule.projectId);
    this.deps.reserveImmediate?.(schedule);
    return this.launch(this.publish(this.db.updateSchedule(id, { lastRunAt: now() })));
  }

  private notifyError(s: ScheduleRecord, message: string, threadId?: string) {
    this.deps.notify({
      level: "error",
      title: `定时任务：${s.name}`,
      message,
      threadId,
      projectId: s.projectId,
      dedupKey: buildScheduleErrorDedupKey(s.scheduleId),
    });
  }

  private resolveScheduleErrorNotifications(scheduleId: string) {
    const dedupKey = buildScheduleErrorDedupKey(scheduleId);
    const openRows = this.db.sql
      .prepare("SELECT notification_id FROM notifications WHERE dedup_key=? AND resolved=0")
      .all(dedupKey) as Array<{ notification_id: string }>;
    for (const row of openRows) {
      const updated = this.db.updateNotification(row.notification_id, { resolved: true });
      this.bus.emit({ type: "notification-resolved", notification: updated });
    }
  }

  async onThreadSettled(thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") {
    if (thread.originKind !== "schedule" || !thread.originId || !this.exists(thread.originId)) return;
    const s = this.db.schedule(thread.originId);
    const isLatestThread = !s.lastThreadId || s.lastThreadId === thread.threadId;
    if (isLatestThread) {
      this.publish(this.db.updateSchedule(s.scheduleId, { lastOutcome: outcome }));
    }
    if (outcome !== "ok") {
      const message = thread.errorMessage ?? (outcome === "error" ? "执行失败" : "执行已取消");
      this.claims.markFinished({ scheduleId: s.scheduleId, threadId: thread.threadId }, "finished", outcome);
      this.claims.recordIssue({
        machineId: this.machineId,
        scheduleId: s.scheduleId,
        projectId: s.projectId,
        kind: "error",
        message,
      });
      this.notifyError(s, message, thread.threadId);
    } else {
      this.claims.markFinished({ scheduleId: s.scheduleId, threadId: thread.threadId }, "finished");
      if (isLatestThread) {
        this.claims.resolveIssue(this.machineId, s.scheduleId, thread.threadId);
        this.resolveScheduleErrorNotifications(s.scheduleId);
      }
      if (s.autoArchiveOnSuccess) await this.deps.archiveThread(thread.threadId);
    }
  }
}
