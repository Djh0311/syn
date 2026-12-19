import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatCronSummary, matchesCron, minuteSlot, validateCron } from "../src/kernel/cron";
import { IndexDb } from "../src/kernel/db";
import { EventBus } from "../src/kernel/eventBus";
import { TranscriptStore } from "../src/kernel/transcriptStore";
import { Scheduler, type SchedulerDeps } from "../src/kernel/scheduler";
import { createSystemDomain } from "../src/kernel/domains/systemDomain";
import { collectMorningScheduleRisks } from "../src/kernel/memory/morningScheduleRisks";
import type { ScheduleRecord } from "../src/shared/protocol";

const sunday = new Date(2026, 2, 1, 8, 10, 59);
it("matches local minutes, ranges, steps, lists and traditional day-field rules", () => {
  expect(minuteSlot(sunday)).toBe("2026-03-01T08:10");
  for (const expr of ["0,5-15/5 7-9 * 3 7", "*/10 8 2 * 0", "10 8 1 * 1", "10 8 */2 * 0"])
    expect(matchesCron(expr, sunday)).toBe(true);
  for (const expr of ["*/3 * * * *", "10 8 2 * *", "10 8 * * 1", "10 8 */2 * 1"])
    expect(matchesCron(expr, sunday)).toBe(false);
  for (const expr of ["@daily", "@weekly", "@hourly"])
    expect(matchesCron(expr, new Date(2026, 2, 1))).toBe(true);
  expect(formatCronSummary("0 8 * * *")).toBe("每天 08:00");
  expect(formatCronSummary("*/10 * * * *")).toBe("每 10 分钟");
});
it.each(["", "@yearly", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *",
  "* * * * 8", "*/0 * * * *", "5-2 * * * *", "1,,2 * * * *", "*/x * * * *"])("rejects %s", expr => {
  expect(() => validateCron(expr)).toThrow(expect.objectContaining({ status: 400 }));
});

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture(options: { cron?: string; timezone?: string; systemNotifications?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-scheduler-"));
  const db = new IndexDb(dir);
  const project = db.createProject("machine", "project", dir);
  const bus = new EventBus(() => {});
  const systemDomain = options.systemNotifications ? createSystemDomain({
    db, dir,
    machine: { machineId: "machine", displayName: "测试节点", hostname: "test", osKind: "linux" } as never,
    bus,
    host: { eventBus: { emit: () => Promise.resolve() } } as never,
    capabilities: {} as never,
    getBaseUrl: () => "http://127.0.0.1",
    getEngine: () => ({} as never),
    getBots: () => ({} as never),
    getMcp: () => ({} as never),
  }) : undefined;
  const deps = {
    ...(options.timezone ? { timezone: options.timezone } : {}),
    startScheduledThread: vi.fn(async (s: ScheduleRecord) => db.createThread(s.projectId, s.entryId, s.name,
      s.modelId, { originId: s.scheduleId, originKind: "schedule" })),
    isThreadActive: vi.fn((_id: string) => false), archiveThread: vi.fn(), notify: systemDomain?.notify ?? vi.fn(),
    enqueueSlot: undefined as ((schedule: ScheduleRecord, slot: string) => void) | undefined,
  } satisfies SchedulerDeps;
  const scheduler = new Scheduler(db, bus, deps);
  cleanup.push(() => { scheduler.dispose(); db.sql.close(); fs.rmSync(dir, { recursive: true }); });
  const config = { projectId: project.projectId, name: "检查", cron: options.cron ?? "* * * * *", entryId: "entry",
    prompt: "检查工作区", autoArchiveOnSuccess: true };
  const schedule = scheduler.create(config);
  return { dir, db, deps, scheduler, schedule, config };
}

it("claims a slot once, skips active predecessors, and always allows manual launches", async () => {
  const { scheduler, deps, db, schedule } = fixture();
  const id = schedule.scheduleId;
  await Promise.all([scheduler.tick(sunday), scheduler.tick(sunday)]);
  await scheduler.tick(sunday);
  expect(deps.startScheduledThread).toHaveBeenCalledTimes(1);
  deps.isThreadActive.mockReturnValue(true);
  const later = new Date(+sunday + 60000);
  await scheduler.tick(later);
  expect(db.schedule(id)).toMatchObject({ lastRunSlot: minuteSlot(later), lastRunAt: sunday.toISOString() });
  deps.isThreadActive.mockReturnValue(false);
  await scheduler.tick(later);
  expect(deps.startScheduledThread).toHaveBeenCalledTimes(1);
  scheduler.update(id, { enabled: false });
  deps.isThreadActive.mockReturnValue(true);
  const manual = await scheduler.runNow(id);
  expect(db.schedule(id).lastThreadId).toBe(manual.threadId);
  expect(deps.startScheduledThread).toHaveBeenCalledTimes(2);
});

it("validates edits and announces completion or failure", async () => {
  const { scheduler, schedule, deps, config, db } = fixture();
  const id = schedule.scheduleId;
  expect(() => scheduler.create({ ...config, projectId: "missing" })).toThrow();
  expect(() => scheduler.update(id, { cron: "invalid" })).toThrow();
  expect(scheduler.update(id, { cron: "@daily" }).cronText).toBe("每天 00:00");
  const thread = await scheduler.runNow(id);
  await scheduler.onThreadSettled(thread, "ok");
  expect(deps.archiveThread).toHaveBeenCalledWith(thread.threadId);
  for (const outcome of ["error", "cancelled"] as const) {
    const failed = await scheduler.runNow(id);
    await scheduler.onThreadSettled(failed, outcome);
    expect(db.schedule(id).lastOutcome).toBe(outcome);
    expect(deps.archiveThread).not.toHaveBeenCalledWith(failed.threadId);
    expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "schedule-err:" + id, threadId: failed.threadId, level: "error",
    }));
  }
  scheduler.delete(id);
  expect(scheduler.list()).toEqual([]);
});

it("records enqueue failures and allows the same schedule to retry on a later slot", async () => {
  const { scheduler, schedule, deps, db } = fixture();
  let failuresRemaining = 1;
  deps.enqueueSlot = vi.fn(() => {
    if (failuresRemaining-- > 0) throw new Error("enqueue-temporary-failure");
  });

  await scheduler.tick(sunday);
  expect(db.schedule(schedule.scheduleId)).toMatchObject({
    lastOutcome: "error",
    lastRunSlot: null,
  });
  expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({
    dedupKey: `schedule-err:${schedule.scheduleId}`,
    message: "enqueue-temporary-failure",
    level: "error",
  }));

  await scheduler.tick(new Date(+sunday + 60_000));
  expect(deps.enqueueSlot).toHaveBeenCalledTimes(2);
  expect(db.schedule(schedule.scheduleId)?.lastRunSlot).toBe(minuteSlot(new Date(2026, 2, 1, 8, 11)));
});

it.each([
  { label: "执行失败后紧接排队失败", successfulRunBetween: false },
  { label: "执行失败后成功运行再排队失败", successfulRunBetween: true },
])("persists both schedule errors and screens them after $label", async ({ successfulRunBetween }) => {
  const { scheduler, schedule, deps, db } = fixture({ timezone: "UTC", systemNotifications: true });
  const firstFailure = await scheduler.runQueued(schedule.scheduleId, "job-t1");
  if (!firstFailure.threadId) throw new Error("T1 did not start");
  db.update(firstFailure.threadId, { status: "error", errorMessage: "T1 execution failed" });
  const firstThread = db.thread(firstFailure.threadId);
  await scheduler.onThreadSettled(firstThread, "error");

  let successfulThreadId: string | undefined;
  if (successfulRunBetween) {
    const secondRun = await scheduler.runQueued(schedule.scheduleId, "job-t2");
    if (!secondRun.threadId) throw new Error("T2 did not start");
    successfulThreadId = secondRun.threadId;
    await scheduler.onThreadSettled(db.thread(secondRun.threadId), "ok");
  }

  const dueAt = new Date();
  scheduler.update(schedule.scheduleId, { cron: `${dueAt.getUTCMinutes()} * * * *` });
  deps.enqueueSlot = vi.fn(() => { throw new Error("enqueue failed before thread start"); });
  await scheduler.tick(dueAt);

  const notices = db.notifications().filter((note) => note.dedupKey === `schedule-err:${schedule.scheduleId}`);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ message: "enqueue failed before thread start", level: "error" });
  expect(notices[0]?.threadId).toBeNull();

  const nowMs = Date.now() + 60_000;
  const dateParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const part = (type: string) => dateParts.find((value) => value.type === type)!.value;
  const day = `${part("year")}-${part("month")}-${part("day")}`;
  const risks = collectMorningScheduleRisks({
    schedules: db.schedules(), threads: db.threads(), notifications: db.notifications(),
  }, "machine", "测试节点", day, nowMs);

  expect(risks).toHaveLength(2);
  expect(risks.map((risk) => risk.summary).join("\n")).toContain("T1 execution failed");
  expect(risks.map((risk) => risk.summary).join("\n")).toContain("enqueue failed before thread start");
  if (successfulThreadId) {
    expect(risks.flatMap((risk) => risk.evidence)).not.toContain(`threadId=${successfulThreadId}`);
  }
});

it("retrying a failed queued run starts exactly one replacement thread", async () => {
  const { scheduler, schedule, deps, db } = fixture();
  let attempts = 0;
  deps.startScheduledThread.mockImplementation(async (s: ScheduleRecord) => {
    attempts += 1;
    if (attempts === 1) throw new Error("first-run-failed");
    return db.createThread(s.projectId, s.entryId, `${s.name}-retry`, s.modelId, { originId: s.scheduleId, originKind: "schedule" });
  });

  await expect(scheduler.runQueued(schedule.scheduleId, "job-failed")).rejects.toThrow("first-run-failed");
  expect(db.schedule(schedule.scheduleId).lastOutcome).toBe("error");
  const retry = await scheduler.runQueued(schedule.scheduleId, "job-retry");
  expect(retry).toMatchObject({ threadId: expect.any(String) });
  expect(attempts).toBe(2);
  expect(db.schedule(schedule.scheduleId).lastThreadId).toBe(retry.threadId);
});

it("blocks a cron tick while an older run is active and recovers only the interrupted latest outcome", async () => {
  const { scheduler, db, schedule, deps, dir } = fixture();
  const id = schedule.scheduleId;
  const older = await scheduler.runNow(id);
  const latest = await scheduler.runNow(id);
  deps.isThreadActive.mockImplementation(tid => tid === older.threadId);
  await scheduler.tick(sunday);
  expect(deps.startScheduledThread).toHaveBeenCalledTimes(2);
  await scheduler.onThreadSettled(latest, "ok");
  await scheduler.onThreadSettled(older, "error");
  expect(db.schedule(id).lastOutcome).toBe("ok");
  expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({threadId: older.threadId}));
  db.update(latest.threadId, { status: "waiting_approval" });
  db.recoverInterruptedThreads(new TranscriptStore(dir));
  expect(db.schedule(id).lastOutcome).toBe("error");
});
