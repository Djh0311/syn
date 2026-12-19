import { randomUUID } from "node:crypto";
import { withModuleFileLock } from "./moduleHost";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { redactSecrets, redactValue } from "../shared/redaction";
import { redactGovernanceJson } from "./auditStore";
import { createModuleStorage, type SyncOnlyResult } from "../infra/gateway/moduleStorage";
import { defaultGovernanceDataDir } from "./gavelGate";

import { SettingsManager } from "./settingsManager";
import { runIsolatedWriteTransaction } from "./memory/markdownStore";
export { clampClaudeThrottle } from "./settingsManager";
export interface JobHandlerContext {
  signal: AbortSignal;
}
const jobSchema = z.object({
  id: z.string(),
  kind: z.string(),
  dedupeKey: z.string(),
  payload: z.json(),
  status: z.enum(["queued", "running", "completed", "failed", "dead", "cancelled"]),
  attempts: z.int(),
  maxAttempts: z.int().positive(),
  nextRunAt: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  leaseExpiresAt: z.number().optional(),
  workerBootId: z.string().optional(),
  result: z.json().optional(),
  lastError: z.string().optional(),
  accountKey: z.string().optional(),
});
export type BackgroundJob = z.infer<typeof jobSchema>;
interface ThrottleOptions {
  minIntervalMs?: number;
  maxPerMinute?: number;
  maxPerHour?: number;
  minuteMs?: number;
  hourMs?: number;
}
const natural = z.int().nonnegative();
export class ClaudeAutomationThrottler {
  private store;
  private limits;
  constructor(dataDir = defaultGovernanceDataDir(), options: ThrottleOptions = {}) {
    this.store = createModuleStorage(dataDir, "jobs");
    this.limits = {
      gap: natural.parse(options.minIntervalMs ?? 15000),
      minute: natural.positive().parse(options.minuteMs ?? 60000),
      hour: natural.positive().parse(options.hourMs ?? 3600000),
      perMinute: natural.positive().parse(options.maxPerMinute ?? 2),
      perHour: natural.positive().parse(options.maxPerHour ?? 20),
    };
  }
  private check(key: string, now: number, record: boolean) {
    if (!key.trim() || key === "__proto__" || redactSecrets(key) !== key) throw Error("Invalid account key");
    natural.parse(now);
    const file = "claude-throttle.json",
      l = this.limits;
    return withModuleFileLock(this.store, file, () => {
      const accounts = new Map(
        Object.entries(this.store.readJson(file, z.record(z.string(), z.array(z.number()))) ?? {}),
      );
      const times = (accounts.get(key) ?? []).filter((t) => t > now - Math.max(l.hour, l.minute, l.gap));
      const deadlines = [
        { reason: "minInterval", at: (times.at(-1) ?? -Infinity) + l.gap },
        {
          reason: "maxPerMinute",
          at: (times.at(-l.perMinute) ?? -Infinity) + l.minute,
        },
        {
          reason: "maxPerHour",
          at: (times.at(-l.perHour) ?? -Infinity) + l.hour,
        },
      ].sort((a, b) => b.at - a.at);
      if (deadlines[0].at > now)
        return {
          allowed: false,
          reason: deadlines[0].reason,
          retryAfterMs: deadlines[0].at - now,
        };
      if (record) {
        accounts.set(key, [...times, now]);
        this.store.writeJson(file, Object.fromEntries(accounts));
      }
      return { allowed: true, retryAfterMs: 0 };
    });
  }
  inspect(accountKey = "default", now = Date.now()) {
    return this.check(accountKey, now, false);
  }
  checkAndRecord(accountKey = "default", now = Date.now()) {
    return this.check(accountKey, now, true);
  }
}
export interface QueueOptions {
  tickMs?: number;
  leaseMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  throttle?: ThrottleOptions;
  retention?: {
    completedMaxAgeMs?: number;
    completedMaxCount?: number;
    deadMaxPerKind?: number;
    cancelledMaxCount?: number;
  };
  now?: () => number;
  onJobDead?(job: BackgroundJob): unknown;
  onError?(error: unknown): void;
}
export class JobQueue {
  readonly bootId = randomUUID();
  readonly throttler;
  private store;
  private handlers = new Map<string, (job: BackgroundJob, ctx: JobHandlerContext) => unknown>();
  private active = new Map<string, AbortController>();
  private claudeKinds = new Set<string>();
  private periods = new Map<string, { intervalMs: number; next: number; run: () => unknown }>();
  private timer?: NodeJS.Timeout;
  private workers = new Map<string, Promise<void>>();
  private scans = new Map<string, Promise<void>>();
  private recovered = false;
  private disposed = false;
  private now;
  constructor(
    dataDir = defaultGovernanceDataDir(),
    private options: QueueOptions = {},
  ) {
    this.store = createModuleStorage(dataDir, "jobs");
    const throttle = options.throttle ?? new SettingsManager(dataDir).readClaudeThrottle();
    this.throttler = new ClaudeAutomationThrottler(dataDir, throttle);
    this.now = options.now ?? Date.now;
    for (const n of [options.tickMs, options.leaseMs, options.baseBackoffMs, options.maxBackoffMs])
      if (n !== undefined) natural.positive().parse(n);
    for (const n of [
      options.retention?.completedMaxAgeMs,
      options.retention?.completedMaxCount,
      options.retention?.deadMaxPerKind,
      options.retention?.cancelledMaxCount,
    ])
      if (n !== undefined) natural.parse(n);
  }
  private rows() {
    return this.store.readJson("jobs.json", jobSchema.array()) ?? [];
  }
  private change<T>(fn: (rows: BackgroundJob[]) => SyncOnlyResult<T>): T {
    return withModuleFileLock(this.store, "jobs.json", () => {
      const rows = this.rows(),
        before = JSON.stringify(rows);
      const result = fn(rows);
      if (JSON.stringify(rows) !== before) this.store.writeJson("jobs.json", rows);
      return result;
    });
  }
  private prune(rows: BackgroundJob[], now: number) {
    const retention = this.options.retention ?? {};
    const completedMaxAgeMs = retention.completedMaxAgeMs ?? 24 * 60 * 60 * 1000;
    const completedMaxCount = retention.completedMaxCount ?? 20;
    const deadMaxPerKind = retention.deadMaxPerKind ?? 5;
    const cancelledMaxCount = retention.cancelledMaxCount ?? 20;
    const time = (job: BackgroundJob) => job.finishedAt ?? job.updatedAt;
    const newestFirst = (
      a: { job: BackgroundJob; index: number },
      b: { job: BackgroundJob; index: number },
    ) => time(b.job) - time(a.job) || b.index - a.index;
    const remove = new Set<number>();
    const indexed = rows.flatMap((job, index) => [{ job, index }]);
    const completed = indexed.filter(({ job }) => job.status === "completed");
    const completedCutoff = now - completedMaxAgeMs;
    for (const item of completed) if (time(item.job) < completedCutoff) remove.add(item.index);
    const retainedCompleted = completed.filter((item) => !remove.has(item.index)).sort(newestFirst);
    for (const item of retainedCompleted.slice(completedMaxCount)) remove.add(item.index);

    const deadByKind = new Map<string, { job: BackgroundJob; index: number }[]>();
    for (const item of indexed.filter(({ job }) => job.status === "dead")) {
      const batch = deadByKind.get(item.job.kind) ?? [];
      batch.push(item);
      deadByKind.set(item.job.kind, batch);
    }
    for (const batch of deadByKind.values())
      for (const item of batch.sort(newestFirst).slice(deadMaxPerKind)) remove.add(item.index);

    const cancelled = indexed
      .filter(({ job }) => job.status === "cancelled")
      .sort(newestFirst);
    for (const item of cancelled.slice(cancelledMaxCount)) remove.add(item.index);

    if (!remove.size) return 0;
    let write = 0;
    for (let read = 0; read < rows.length; read++) {
      if (!remove.has(read)) rows[write++] = rows[read];
    }
    rows.length = write;
    return remove.size;
  }
  registerHandler(
    kind: string,
    handler: (job: BackgroundJob, ctx: JobHandlerContext) => unknown,
    options: { claudeAutomation?: boolean } = {},
  ) {
    this.handlers.set(kind, handler);
    if (options.claudeAutomation) this.claudeKinds.add(kind);
    else this.claudeKinds.delete(kind);
  }
  enqueue(input: {
    kind: string;
    dedupeKey: string;
    payload?: unknown;
    maxAttempts?: number;
    delayMs?: number;
    accountKey?: string;
  }) {
    const key = z.string().min(1).parse(input.dedupeKey);
    if ([key, input.kind, input.accountKey ?? ""].some((s) => redactSecrets(s) !== s))
      throw Error("Sensitive job identifier");
    return this.change((rows) => {
      this.prune(rows, this.now());
      const prior = rows.find(
        (j) => j.dedupeKey === key && ["queued", "running", "completed", "failed"].includes(j.status),
      );
      if (prior) return { job: prior, deduplicated: true };
      const now = this.now();
      const job = jobSchema.parse({
        id: randomUUID(),
        kind: input.kind,
        dedupeKey: key,
        payload: input.payload ?? null,
        status: "queued",
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        nextRunAt: now + natural.parse(input.delayMs ?? 0),
        createdAt: now,
        updatedAt: now,
        ...(input.accountKey === undefined ? {} : { accountKey: input.accountKey }),
      });
      rows.push(job);
      return { job, deduplicated: false };
    });
  }
  get(id: string) {
    return this.rows().find((j) => j.id === id);
  }
  list(filter: Partial<Pick<BackgroundJob, "status" | "kind" | "accountKey">> = {}) {
    return this.rows().filter((job) =>
      Object.entries(filter).every(([k, v]) => job[k as keyof typeof filter] === v),
    );
  }
  clearHistory(opts: { statuses?: Array<"dead" | "completed" | "cancelled"> } = {}) {
    const statuses = z
      .array(z.enum(["dead", "completed", "cancelled"]))
      .optional()
      .parse(opts.statuses);
    const wanted = new Set(statuses ?? ["dead", "cancelled"]);
    return this.change((rows) => {
      let removed = 0;
      for (let index = rows.length - 1; index >= 0; index--) {
        if (!wanted.has(rows[index].status as "dead" | "completed" | "cancelled")) continue;
        rows.splice(index, 1);
        removed++;
      }
      return { removed };
    });
  }
  retry(id: string) {
    return this.change((rows) => {
      const j = rows.find((j) => j.id === id);
      if (!j || !["dead", "cancelled", "failed"].includes(j.status)) throw Error("Job cannot be retried");
      if (
        rows.some(
          (other) =>
            other !== j && other.dedupeKey === j.dedupeKey && !["dead", "cancelled"].includes(other.status),
        )
      )
        throw Error("Duplicate job");
      Object.assign(j, {
        status: "queued",
        attempts: 0,
        nextRunAt: this.now(),
        updatedAt: this.now(),
        finishedAt: undefined,
        lastError: undefined,
      });
      return j;
    });
  }
  cancel(id: string) {
    const job = this.change((rows) => {
      const j = rows.find((j) => j.id === id);
      if (!j || !["queued", "failed", "running"].includes(j.status)) throw Error("Job cannot be cancelled");
      Object.assign(j, {
        status: "cancelled",
        leaseExpiresAt: undefined,
        workerBootId: undefined,
        finishedAt: this.now(),
        updatedAt: this.now(),
      });
      this.prune(rows, this.now());
      return j;
    });
    this.active.get(id)?.abort();
    return job;
  }
  registerPeriodic({ id, intervalMs, run }: { id: string; intervalMs: number; run: () => unknown }) {
    natural.positive().parse(intervalMs);
    this.periods.set(id, { intervalMs, next: this.now() + intervalMs, run });
  }
  start() {
    if (this.disposed) throw Error("Queue disposed");
    if (!this.timer)
      this.timer = setInterval(() => {
        void this.tick().catch((e) => this.options.onError?.(e));
      }, this.options.tickMs ?? 250).unref();
    return this.tick();
  }
  pausedForUpgrade = false;
  hasActiveWork() { return this.workers.size > 0 || this.scans.size > 0 || this.active.size > 0; }
  async tick() {
    if (this.disposed || this.pausedForUpgrade) return;
    const scans = this.scanPeriods();
    const { dead, kinds } = this.change((rows) => {
      const now = this.now();
      const expired = rows.filter(
        (j) =>
          j.status === "running" &&
          !this.active.has(j.id) &&
          ((!this.recovered && j.workerBootId !== this.bootId) || (j.leaseExpiresAt ?? 0) <= now),
      );
      for (const j of expired) {
        Object.assign(j, {
          status: j.attempts >= j.maxAttempts ? "dead" : "queued",
          nextRunAt: now,
          updatedAt: now,
          leaseExpiresAt: undefined,
          workerBootId: undefined,
        });
        if (j.status === "dead") Object.assign(j, { finishedAt: now, lastError: "Worker lease lost" });
      }
      this.prune(rows, now);
      const grouped = new Map<string, BackgroundJob[]>();
      for (const job of rows) {
        if (
          this.workers.has(job.kind) ||
          !["queued", "failed"].includes(job.status) ||
          job.nextRunAt > now
        )
          continue;
        const batch = grouped.get(job.kind) ?? [];
        batch.push(job);
        grouped.set(job.kind, batch);
      }
      return { dead: expired.filter((j) => j.status === "dead"), kinds: grouped };
    });
    this.recovered = true;
    const launched = [...kinds].map(([kind, batch]) => {
      const work = Promise.resolve()
        .then(() => this.work(batch))
        .finally(() => this.workers.delete(kind));
      this.workers.set(kind, work);
      return work;
    });
    await Promise.all([...scans, ...launched, ...dead.map((job) => this.options.onJobDead?.(job))]);
  }
  private scanPeriods() {
    const scans: Promise<void>[] = [];
    const now = this.now();
    for (const [id, period] of this.periods) {
      if (period.next > now || this.scans.has(id)) continue;
      period.next = now + period.intervalMs;
      const scan = Promise.resolve()
        .then(async () => {
          if (!this.disposed) await period.run();
        })
        .catch((error) => this.options.onError?.(error))
        .finally(() => this.scans.delete(id));
      this.scans.set(id, scan);
      scans.push(scan);
    }
    return scans;
  }
  private recover() {
    const now = this.now();
    const dead = this.change((rows) => {
      const expired = rows.filter(
        (j) =>
          j.status === "running" &&
          !this.active.has(j.id) &&
          ((!this.recovered && j.workerBootId !== this.bootId) || (j.leaseExpiresAt ?? 0) <= now),
      );
      for (const j of expired) {
        Object.assign(j, {
          status: j.attempts >= j.maxAttempts ? "dead" : "queued",
          nextRunAt: now,
          updatedAt: now,
          leaseExpiresAt: undefined,
          workerBootId: undefined,
        });
        if (j.status === "dead") Object.assign(j, { finishedAt: now, lastError: "Worker lease lost" });
      }
      this.prune(rows, now);
      return expired.filter((j) => j.status === "dead");
    });
    this.recovered = true;
    return dead;
  }
  private async work(batch: BackgroundJob[]) {
    for (const candidate of batch) {
      if (this.disposed) break;
      const job = this.change((rows) => {
        const j = rows.find((j) => j.id === candidate.id),
          at = this.now();
        if (!j || !["queued", "failed"].includes(j.status) || j.nextRunAt > at) return;
        if (j.accountKey !== undefined || this.claudeKinds.has(j.kind)) {
          const limit = this.throttler.checkAndRecord(j.accountKey, at);
          if (!limit.allowed) {
            j.nextRunAt = at + limit.retryAfterMs;
            j.updatedAt = at;
            return;
          }
        }
        j.attempts++;
        Object.assign(j, {
          status: "running",
          startedAt: at,
          updatedAt: at,
          workerBootId: this.bootId,
          leaseExpiresAt: at + (this.options.leaseMs ?? 300000),
        });
        return j;
      });
      if (!job) continue;
      const attempt = job.attempts,
        id = job.id;
      let result: BackgroundJob["result"], failure: string | undefined;
      let retryAfterMs: number | undefined;
      const controller = new AbortController();
      this.active.set(id, controller);
      try {
        const handler = this.handlers.get(job.kind);
        if (!handler) throw Error("Unknown job kind");
        const value = await runIsolatedWriteTransaction(() => handler(job, { signal: controller.signal }));
        if (value !== undefined) {
          result = z.json().parse(redactGovernanceJson(value));
          const summary = JSON.stringify(result);
          if (summary.length > 8192) result = { summary: summary.slice(0, 8192), truncated: true };
        }
      } catch (error) {
        const retry = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
        if (typeof retry === "number" && Number.isSafeInteger(retry) && retry > 0) retryAfterMs = retry;
        failure = redactSecrets(error instanceof Error ? error.message : String(error));
      } finally {
        this.active.delete(id);
      }
      const finished = this.change((rows) => {
        const j = rows.find((j) => j.id === id);
        if (!j || j.status !== "running" || j.workerBootId !== this.bootId || j.attempts !== attempt) return;
        const at = this.now();
        Object.assign(j, {
          updatedAt: at,
          lastError: failure,
          result,
          workerBootId: undefined,
          leaseExpiresAt: undefined,
        });
        if (retryAfterMs !== undefined) {
          j.attempts--;
          j.status = "queued";
          j.nextRunAt = at + retryAfterMs;
          return j;
        }
        j.status = failure === undefined ? "completed" : attempt >= j.maxAttempts ? "dead" : "failed";
        if (j.status === "failed")
          j.nextRunAt =
            at +
            Math.min(
              (this.options.baseBackoffMs ?? 1000) * 2 ** (attempt - 1),
              this.options.maxBackoffMs ?? 60000,
            );
        else j.finishedAt = at;
        this.prune(rows, at);
        return j;
      });
      if (finished?.status === "dead") await this.options.onJobDead?.(finished);
    }
  }
  async waitFor(id: string, timeoutMs = 30000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const job = this.get(id);
      if (!job) throw Error("Unknown job");
      if (["completed", "dead", "cancelled"].includes(job.status)) return job;
      if (Date.now() >= end) throw Error("Job wait timed out");
      await delay(Math.min(25, end - Date.now()));
    }
  }
  async dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.periods.clear();
    await Promise.allSettled([...this.workers.values(), ...this.scans.values()]);
  }
}
