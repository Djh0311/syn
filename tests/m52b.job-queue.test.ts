import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobQueue, ClaudeAutomationThrottler } from "../src/kernel/jobQueue";
import { createModuleStorage } from "../src/infra/gateway/moduleStorage";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "queue-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("deduplicates and persists redacted payloads, results and retry deadlines", async () => {
  let now = 100;
  const onJobDead = vi.fn(),
    q = new JobQueue(dir, { now: () => now, baseBackoffMs: 10, onJobDead });
  const input = {
    kind: "work",
    dedupeKey: "1",
    payload: { password: "sampleValue" },
  };
  q.registerHandler("work", () => ({ token: "sampleValue" }));
  const { job } = q.enqueue(input);
  expect(q.enqueue(input)).toMatchObject({ job, deduplicated: true });
  await q.tick();
  expect(await q.waitFor(job.id)).toMatchObject({
    status: "completed",
    result: { token: "[REDACTED]" },
  });
  expect(q.get(job.id)?.payload).toEqual({ password: "sampleValue" });
  expect(readFileSync(join(dir, "modules/jobs/jobs.json"), "utf8")).not.toContain('"token": "sampleValue"');
  q.registerHandler("work", () => {
    throw Error("token=sampleValue");
  });
  const fail = q.enqueue({ ...input, dedupeKey: "2" }).job;
  for (const [at, next] of [
    [100, 110],
    [109, 110],
    [110, 130],
  ]) {
    now = at;
    await q.tick();
    expect(q.get(fail.id)).toMatchObject({ status: "failed", nextRunAt: next });
  }
  now = 130;
  await q.tick();
  expect(q.get(fail.id)).toMatchObject({
    attempts: 3,
    status: "dead",
    lastError: "token=[REDACTED]",
  });
  expect(onJobDead).toHaveBeenCalledTimes(1);
  expect(q.retry(fail.id).attempts).toBe(0);
  expect(q.cancel(fail.id).status).toBe("cancelled");
});

it("prunes pre-existing dead history during boot recovery", async () => {
  const now = 1000;
  createModuleStorage(dir, "jobs").writeJson(
    "jobs.json",
    Array.from({ length: 8 }, (_, index) => ({
      id: "dead-" + index,
      kind: "renewals.sync",
      dedupeKey: "dead-" + index,
      payload: null,
      status: "dead" as const,
      attempts: 3,
      maxAttempts: 3,
      nextRunAt: 0,
      createdAt: index,
      updatedAt: 900 + index,
      finishedAt: 900 + index,
      lastError: "boom",
    })),
  );
  const q = new JobQueue(dir, { now: () => now });
  await q.start();
  await q.dispose();
  const retained = q.list({ status: "dead", kind: "renewals.sync" });
  expect(retained).toHaveLength(5);
  expect(retained.map((job) => job.id)).toEqual(["dead-3", "dead-4", "dead-5", "dead-6", "dead-7"]);
});

it("recovers an interrupted lease and fences the earlier worker's completion", async () => {
  const first = new JobQueue(dir),
    next = new JobQueue(dir);
  let release!: (result: string) => void, signalStarted!: () => void;
  const interrupted = new Promise<string>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  first.registerHandler("task", (j) => {
    if (j.dedupeKey === "done") return "done";
    signalStarted();
    return interrupted;
  });
  first.enqueue({ kind: "task", dedupeKey: "done" });
  const live = first.enqueue({ kind: "task", dedupeKey: "unfinished" }).job;
  const run = first.tick();
  await started;
  const handler = vi.fn(() => "recovered");
  next.registerHandler("task", handler);
  try {
    await next.start();
    expect(next.enqueue({ kind: "task", dedupeKey: "done" }).deduplicated).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    release("stale");
    await run;
    await next.dispose();
  }
  expect(first.get(live.id)).toMatchObject({
    status: "completed",
    attempts: 2,
    result: "recovered",
  });
});
it("uses one scheduler and stops periodic work on dispose", async () => {
  vi.useFakeTimers();
  try {
    const q = new JobQueue(dir, { tickMs: 5 });
    const run = vi.fn();
    q.registerPeriodic({ id: "ping", intervalMs: 10, run });
    await q.start();
    await vi.advanceTimersByTimeAsync(21);
    expect(run).toHaveBeenCalledTimes(2);
    await q.dispose();
    await vi.advanceTimersByTimeAsync(50);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it("persists account windows and delays jobs without spending an attempt", async () => {
  let now = 100;
  const throttle = {
    minuteMs: 30,
    hourMs: 100,
    maxPerMinute: 2,
    maxPerHour: 3,
    minIntervalMs: 5,
  };
  const q = new JobQueue(dir, { now: () => now, throttle });
  q.registerHandler("review", () => true, { claudeAutomation: true });
  q.enqueue({ kind: "review", dedupeKey: "one" });
  const two = q.enqueue({ kind: "review", dedupeKey: "two" }).job;
  await q.tick();
  expect(q.get(two.id)).toMatchObject({ attempts: 0, nextRunAt: 105 });
  now = 105;
  await q.tick();
  const t = new ClaudeAutomationThrottler(dir, throttle);
  expect(t.inspect("default", 106)).toMatchObject({
    allowed: false,
    retryAfterMs: 24,
  });
  expect(t.checkAndRecord("another", 106).allowed).toBe(true);
  expect(t.checkAndRecord("default", 130).allowed).toBe(true);
  expect(t.checkAndRecord("default", 135)).toMatchObject({
    allowed: false,
    retryAfterMs: 65,
  });
});
it("signals a running handler and preserves its durable cancellation", async () => {
  const q = new JobQueue(dir);
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  q.registerHandler(
    "abort",
    (_job, { signal }) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        ready();
      }),
  );
  const { job } = q.enqueue({ kind: "abort", dedupeKey: "cancel" });
  const running = q.tick();
  await started;
  expect(q.cancel(job.id).status).toBe("cancelled");
  await running;
  expect((await q.waitFor(job.id)).status).toBe("cancelled");
});

it("keeps periodic scans and other kinds running while one kind crosses a minute boundary", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T07:59:50Z"));
  const q = new JobQueue(dir, { tickMs: 1000, leaseMs: 5000 });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const slow = vi.fn(() => gate),
    scheduled = vi.fn();
  try {
    q.registerHandler("slow", slow);
    q.registerHandler("schedule", scheduled);
    q.registerPeriodic({
      id: "scan",
      intervalMs: 5000,
      run: () => {
        if (new Date().getUTCMinutes() === 0) q.enqueue({ kind: "schedule", dedupeKey: "08:00" });
      },
    });
    q.enqueue({ kind: "slow", dedupeKey: "first" });
    q.enqueue({ kind: "slow", dedupeKey: "second" });
    const started = q.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(slow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(165000);
    expect(slow).toHaveBeenCalledTimes(1);
    finish();
    await started;
    expect(slow).toHaveBeenCalledTimes(2);
  } finally {
    finish();
    await q.dispose();
    vi.useRealTimers();
  }
});
it("reschedules retryAfterMs without occupying a worker or consuming an attempt", async () => {
  let now = 100;
  const q = new JobQueue(dir, { now: () => now });
  const run = vi
    .fn()
    .mockImplementationOnce(() => {
      throw Object.assign(Error("rate limited"), { retryAfterMs: 70 });
    })
    .mockReturnValue("ok");
  q.registerHandler("review", run);
  const first = q.enqueue({ kind: "review", dedupeKey: "one", maxAttempts: 1 }).job;
  const second = q.enqueue({ kind: "review", dedupeKey: "two" }).job;
  await q.tick();
  expect(q.get(first.id)).toMatchObject({ status: "queued", nextRunAt: 170, attempts: 0 });
  expect(q.get(second.id)?.status).toBe("completed");
  now = 169;
  await q.tick();
  expect(run).toHaveBeenCalledTimes(2);
  now = 170;
  await q.tick();
  expect(q.get(first.id)?.status).toBe("completed");
});
it("clamps saved throttle limits including legacy settings, keeping stricter choices", async () => {
  const { SettingsManager } = await import("../src/kernel/settingsManager");
  const settings = new SettingsManager(dir);
  expect(
    settings.update({ claudeThrottle: { maxPerMinute: 10, maxPerHour: 1, minIntervalMs: 1 } }).after
      .claudeThrottle,
  ).toEqual({ maxPerMinute: 2, maxPerHour: 1, minIntervalMs: 15000 });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ claudeThrottle: { maxPerMinute: 10 } }));
  const { throttler } = new JobQueue(dir);
  expect(throttler.checkAndRecord("fixture", 0).allowed).toBe(true);
  expect(throttler.checkAndRecord("fixture", 15000).allowed).toBe(true);
  expect(throttler.inspect("fixture", 30000)).toMatchObject({
    allowed: false,
    reason: "maxPerMinute",
    retryAfterMs: 30000,
  });
});
