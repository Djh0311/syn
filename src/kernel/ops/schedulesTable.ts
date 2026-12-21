import { createHash } from "node:crypto";
import path from "node:path";
import { yieldToEventLoop } from "../eventLoopYield";
import { singleflight, SingleflightSwrCache } from "../../infra/singleflight";
import { matchesCron } from "../cron";
import { normalizeTaskExitStatus } from "../../shared/taskExitCode";
import type { Scheduler } from "../scheduler";
import type { JobQueue } from "../jobQueue";
import { redactValue } from "../../shared/redaction";
import {
  run,
  runDetailed,
  readCrontab,
  entriesAsync,
  launchdRows,
  windowsTaskRows,
  isWsl,
  isMicrosoftSystemTaskPath,
  type Runner,
} from "./io";
export { isMicrosoftSystemTaskPath };
import { inventoryLines, isCredentialPath } from "./opsSanitizeGuard";
import type { FleetDeviceDetail, UnifiedScheduleEntry } from "./types";

const SCHEDULE_CACHE_TTL_MS = 30_000;
const WSL_TASK_CACHE_TTL_MS = 60_000;
const WSL_TASK_STALE_TTL_MS = 300_000;
let activeScheduleClockMs = Date.now();
const scheduleCache = new SingleflightSwrCache<string, UnifiedScheduleEntry[]>({
  ttlMs: SCHEDULE_CACHE_TTL_MS,
  swr: false,
  maxEntries: 32,
  now: () => activeScheduleClockMs,
});
const wslTaskCache = new SingleflightSwrCache<string, string[]>({
  ttlMs: WSL_TASK_CACHE_TTL_MS,
  staleTtlMs: WSL_TASK_STALE_TTL_MS,
  swr: true,
  maxEntries: 16,
});
const scheduleInFlight = new Map<string, Promise<UnifiedScheduleEntry[]>>();
const knownCacheKeys = new Set<string>();
const runnerIds = new WeakMap<Runner, number>();
let nextRunnerId = 1;
function getRunnerKey(runner?: Runner): string {
  if (!runner || runner === run) return "default";
  let id = runnerIds.get(runner);
  if (!id) {
    id = nextRunnerId++;
    runnerIds.set(runner, id);
  }
  return `custom-${id}`;
}

export function invalidateUnifiedSchedulesCache(dataDir?: string): void {
  wslTaskCache.clear();
  if (!dataDir) {
    scheduleCache.clear();
    knownCacheKeys.clear();
    return;
  }
  const resolved = path.resolve(dataDir);
  for (const key of knownCacheKeys) {
    if (key.startsWith(dataDir + ":") || key.startsWith(resolved + ":")) {
      scheduleCache.invalidate(key);
      knownCacheKeys.delete(key);
    }
  }
}
const TZ_OFFSETS: Record<string, string> = {
  UTC: "+00:00",
  GMT: "+00:00",
  CST: "+08:00",
  HKT: "+08:00",
  SGT: "+08:00",
  JST: "+09:00",
  KST: "+09:00",
  PST: "-08:00",
  PDT: "-07:00",
  MST: "-07:00",
  MDT: "-06:00",
  EST: "-05:00",
  EDT: "-04:00",
  CET: "+01:00",
  CEST: "+02:00",
};
function parseSystemdTimestamp(datePart: string, timePart: string, tz?: string): string | null {
  if (!tz) {
    const ms = Date.parse(`${datePart} ${timePart}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const offset = TZ_OFFSETS[tz.toUpperCase()];
  if (offset) {
    const ms = Date.parse(`${datePart}T${timePart}${offset}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(`${datePart} ${timePart} ${tz}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function extractFailedUnits(lines: string[]): Set<string> {
  const failed = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim().replace(/^●\s*/, "");
    if (!/\bfailed\b/i.test(line)) continue;
    const unit = line.split(/\s+/)[0];
    if (/^[\w][\w@.-]*\.(?:service|timer)$/.test(unit)) {
      failed.add(unit);
      failed.add(unit.replace(/\.(?:service|timer)$/, ""));
    }
  }
  return failed;
}
const noise =
  /com\.apple\.|apt-daily|fstrim|man-db|logrotate|systemd-tmpfiles|dpkg-db-backup|ua-license-check|GoogleUpdate|MicrosoftEdge|RazerCortex|Razer(?:Central|Synapse)|OneDrive|UUYCInstall|Adobe(?:GC|Update|Acrobat)|NvTmRep|Nvidia(?:App|Container|WebHelper)|Dropbox|iCloud|LogiOptions|360(?:Safe|Tray)|BaiduNetdisk|Sogou|Xunlei/i;
// Follow the kernel scheduler's local calendar, including DST transitions.
function nextOccurrence(schedule: string, now: Date) {
  const aliases: Record<string, string> = {
    "@daily": "0 0 * * *",
    "@hourly": "0 * * * *",
    "@weekly": "0 0 * * 0",
  };
  const fields = (aliases[schedule] ?? schedule).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const calendar = "* * " + fields.slice(2).join(" ");
  const clock = fields.slice(0, 2).join(" ") + " * * *";
  const cursor = new Date(Math.floor(now.valueOf() / 60000) * 60000 + 60000),
    end = new Date(cursor);
  end.setFullYear(end.getFullYear() + 5);
  try {
    while (cursor < end) {
      if (!matchesCron(calendar, cursor)) {
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
        continue;
      }
      if (matchesCron(clock, cursor)) return cursor.toISOString();
      cursor.setTime(cursor.getTime() + 60000);
    }
  } catch {
    /* Platform-specific cron expressions may exceed the Syn dialect. */
  }
  return null;
}
export async function getUnifiedSchedules(
  opts: {
    scheduler?: Pick<Scheduler, "list">;
    queue?: Pick<JobQueue, "list">;
    devices?: FleetDeviceDetail[] | (() => FleetDeviceDetail[]);
    timerNames?: (scope: "system" | "user") => Promise<string[]>;
    now?: Date;
    platform?: NodeJS.Platform;
    windowsLocal?: boolean;
    machine?: string;
    runner?: Runner;
    poracode?: () => Promise<UnifiedScheduleEntry[]> | UnifiedScheduleEntry[];
    dataDir?: string;
    osKind?: string;
    refresh?: boolean;
    cache?: boolean;
  } = {},
) {
  const machine = opts.machine ?? "local",
    platform = opts.platform ?? process.platform;
  const hasCustomRunner = Boolean(opts.runner && opts.runner !== run) || Boolean(opts.timerNames);
  const canCache = Boolean(opts.dataDir) && (!hasCustomRunner || opts.cache === true);
  const nowMs = (opts.now ?? new Date()).getTime();
  const osKey = opts.osKind ?? platform;
  const cacheKey = opts.dataDir ? `${path.resolve(opts.dataDir)}:${osKey}` : "";

  const compute = async (): Promise<UnifiedScheduleEntry[]> => {
    const yieldSchedLoop = yieldToEventLoop;
    let sliceStart = performance.now();
    const yieldIfBudget = async () => {
      if (performance.now() - sliceStart >= 5) {
        await yieldSchedLoop();
        sliceStart = performance.now();
      }
    };
    const rows: UnifiedScheduleEntry[] = [];
    const windowsLocal = opts.windowsLocal ?? (platform === "win32" || (platform === "linux" && isWsl()));
    function parse(
      targetMachine: string,
      source: UnifiedScheduleEntry["source"],
      line: string,
      scope = "",
      failedUnits?: Set<string>,
    ) {
      if (noise.test(line) || !line.trim() || line.startsWith("#")) return;
      const fields = line.trim().split(/\s+/);
      let name = line,
        schedule: string | null = null,
        lastRunAt: string | null = null,
        nextRunAt: string | null = null,
        lastStatus: string | null = null,
        lastExitCode: number | null = null,
        failed = false,
        suppressFailed = false;
      let enabled: boolean | null = null;
      if (source === "windows-task") {
        if (line.startsWith("{")) {
          try {
            const task = JSON.parse(line);
            if (typeof task.name !== "string" || !task.name) return;
            name = task.name;
            enabled = task.state !== "Disabled";
            const stamp = (v: unknown) =>
              typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
            lastRunAt = stamp(task.lastRunAt);
            nextRunAt = stamp(task.nextRunAt);
            lastStatus = task.lastStatus == null ? null : String(task.lastStatus);
            const isMsSystem = isMicrosoftSystemTaskPath(typeof task.path === "string" ? task.path : null);
            if (lastStatus !== null && /^-?\d+$/.test(lastStatus.trim())) {
              const code = Number(lastStatus.trim());
              lastExitCode = code;
              if (isMsSystem) {
                failed = false;
                suppressFailed = true;
              } else {
                failed = !["0", "267009", "267011", "267014"].includes(lastStatus.trim());
              }
            } else if (isMsSystem) {
              failed = false;
              suppressFailed = true;
            }
          } catch {
            return;
          }
        } else enabled = !/disabled|已禁用/i.test(line);
      } else if (source === "cron") {
        const count = line.startsWith("@") ? 1 : 5;
        if (fields.length <= count || !/^[@\d*]/.test(line)) return;
        schedule = fields.slice(0, count).join(" ");
        nextRunAt = nextOccurrence(schedule, opts.now ?? new Date());
        name = fields.slice(count).join(" ");
      } else if (source === "launchd") {
        if (line.startsWith("PID")) return;
        name = fields.length >= 3 ? fields[2] : line.split("|")[0].trim();
        const [label, pid, exit] = line.split("|");
        if (exit !== undefined) {
          name = label;
          lastStatus = "PID " + pid + " / LastExitStatus " + exit;
          const exitTrimmed = exit.trim();
          if (/^-?\d+$/.test(exitTrimmed)) {
            lastExitCode = Number(exitTrimmed);
          }
          const norm = normalizeTaskExitStatus({ source: "launchd", lastStatus, lastExitCode });
          failed = norm.failed;
          if (!norm.failed && lastExitCode !== null && lastExitCode !== 0) suppressFailed = true;
        } else if (/^-?\d+$/.test(fields[1])) {
          lastStatus = fields[1];
          lastExitCode = Number(fields[1]);
          const norm = normalizeTaskExitStatus({ source: "launchd", lastStatus, lastExitCode });
          failed = norm.failed;
          if (!norm.failed && lastExitCode !== 0) suppressFailed = true;
        }
      } else if (source === "systemd") {
        name = fields.find((s) => s.endsWith(".timer")) ?? line;
        const dates = [...line.matchAll(/(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d:\d\d)(?:\s+([A-Z]{2,5})\b)?/g)].map(
          (m) => parseSystemdTimestamp(m[1], m[2], m[3]),
        );
        nextRunAt = dates[0] ?? null;
        lastRunAt = dates[1] ?? null;
        const unitMatches = fields.filter((s) => /\.(?:timer|service)$/.test(s));
        const matchedFailed =
          /\bfailed\b/i.test(line) ||
          unitMatches.some((u) => failedUnits?.has(u) || failedUnits?.has(u.replace(/\.(?:timer|service)$/, "")));
        if (matchedFailed) {
          failed = true;
          lastStatus = "failed";
        }
      }
      const id = [
        targetMachine,
        source,
        scope,
        createHash("sha256")
          .update(name + " " + (schedule ?? ""))
          .digest("hex")
          .slice(0, 16),
      ].join(":");
      rows.push({
        id,
        machine: targetMachine,
        source,
        name,
        schedule,
        lastRunAt,
        nextRunAt,
        lastStatus,
        ...(lastExitCode !== null ? { lastExitCode } : {}),
        ...(failed ? { failed: true } : suppressFailed ? { failed: false } : {}),
        enabled,
        detail: source === "cron" && targetMachine !== (opts.machine ?? "local") ? line + "（按本机时区推算）" : line,
      });
    }
    for (const s of opts.scheduler?.list() ?? [])
      rows.push({
        id: s.scheduleId,
        machine,
        source: "syn",
        name: s.name,
        schedule: s.cron,
        lastRunAt: s.lastRunAt ?? null,
        nextRunAt: s.enabled ? nextOccurrence(s.cron, opts.now ?? new Date()) : null,
        lastStatus: s.lastOutcome ?? null,
        enabled: s.enabled,
        detail: s.cronText,
      });
    const jobs =
      opts.queue
        ?.list()
        .filter((j) => j.kind === "schedule.run")
        .sort((a, b) => b.updatedAt - a.updatedAt) ?? [];
    for (const row of rows) {
      const job = jobs.find(
        (j) =>
          j.payload && typeof j.payload === "object" && !Array.isArray(j.payload) && j.payload.id === row.id,
      );
      if (job) {
        if (job.startedAt) row.lastRunAt = new Date(job.startedAt).toISOString();
        if (job.status === "queued") row.nextRunAt = new Date(job.nextRunAt).toISOString();
        if (job.status === "queued" || job.status === "running") row.lastStatus = job.status;
      }
    }
    const local = async (
      source: UnifiedScheduleEntry["source"],
      file: string,
      args: string[],
      scope = "",
      failedUnits?: Set<string>,
    ) => {
      const output = await (opts.runner ?? run)(file, args).catch(() => "");
      sliceStart = performance.now();
      for (const line of inventoryLines(output)) {
        parse(machine, source, line, scope, failedUnits);
        await yieldIfBudget();
      }
    };
    if (platform === "linux")
      for (const scope of ["user", "system"] as const) {
        let names: string[] = [];
        if (opts.timerNames) names = await opts.timerNames(scope);
        else {
          const paths = await (opts.runner ?? run)("systemd-analyze", ["--" + scope, "unit-paths"]).catch(
            () => "",
          );
          const unitDirs = inventoryLines(paths).filter((dir) => dir.startsWith("/"));
          sliceStart = performance.now();
          for (let dIdx = 0; dIdx < unitDirs.length; dIdx++) {
            if (dIdx > 0) await yieldIfBudget();
            const dir = unitDirs[dIdx]!;
            try {
              names.push(...(await entriesAsync(dir)).map((e) => e.name));
              sliceStart = performance.now();
            } catch {
              /* A search directory may be inaccessible. */
            }
          }
        }
        const timers = [...new Set(names)].filter(
          (name) => /^[\w][\w@.-]*\.timer$/.test(name) && !noise.test(name) && inventoryLines(name).length,
        );
        const failedOut = await (opts.runner ?? run)("systemctl", [
          "--" + scope,
          "list-units",
          "--state=failed",
          "--no-legend",
          "--no-pager",
        ]).catch(() => "");
        const failedUnits = extractFailedUnits(inventoryLines(failedOut));
        if (timers.length)
          await local(
            "systemd",
            "systemctl",
            ["--" + scope, "list-timers", "--all", "--no-legend", "--no-pager", ...timers],
            scope,
            failedUnits,
          );
      }
    if (platform === "darwin")
      for (const label of await launchdRows(opts.runner ?? run, true)) parse(machine, "launchd", label);
    if (platform === "linux" || platform === "darwin") {
      const exec = opts.runner ?? run;
      const cronRes = await readCrontab(exec, !opts.runner || opts.runner === run ? runDetailed : undefined);
      if (cronRes.status === "ok") {
        sliceStart = performance.now();
        for (const line of cronRes.lines) {
          parse(machine, "cron", line);
          await yieldIfBudget();
        }
      } else if (cronRes.status === "error") {
        rows.push({
          id: "cron:unavailable",
          machine,
          source: "cron",
          name: "系统 Crontab",
          schedule: null,
          lastRunAt: null,
          nextRunAt: null,
          lastStatus: "error",
          lastExitCode: null,
          failed: true,
          enabled: null,
          detail: "crontab 读取失败" + (cronRes.error ? "：" + cronRes.error : ""),
        });
      }
    }
    const windows = windowsLocal
      ? !hasCustomRunner
        ? await wslTaskCache
            .getOrLoad(`${cacheKey || "local"}:windows`, () => windowsTaskRows(run), {
              force: Boolean(opts.refresh),
            })
            .catch(() => null)
        : await windowsTaskRows(opts.runner ?? run).catch(() => null)
      : null;
    if (windows) {
      sliceStart = performance.now();
      for (let i = 0; i < windows.length; i++) {
        parse("windows-tasks", "windows-task", windows[i]);
        if ((i & 3) === 3 || performance.now() - sliceStart >= 5) {
          await yieldSchedLoop();
          sliceStart = performance.now();
        }
      }
    }
    await yieldSchedLoop();
    const fleetDevices = typeof opts.devices === "function" ? opts.devices() : (opts.devices ?? []);
    await yieldSchedLoop();
    let deviceLineCount = 0;
    sliceStart = performance.now();
    for (const d of fleetDevices) {
      if (windows?.length && d.id === "windows-tasks") continue;
      const failedUnits = extractFailedUnits([...d.issues, ...Object.values(d.services).flat()]);
      for (const line of d.timers) {
        parse(
          d.id,
          d.id === "windows-tasks" ? "windows-task" : d.id === "mac" ? "launchd" : "systemd",
          line,
          "",
          failedUnits,
        );
        if ((++deviceLineCount & 3) === 3 || performance.now() - sliceStart >= 5) {
          await yieldSchedLoop();
          sliceStart = performance.now();
        }
      }
      for (const line of d.crons) {
        parse(d.id, "cron", line);
        if ((++deviceLineCount & 3) === 3 || performance.now() - sliceStart >= 5) {
          await yieldSchedLoop();
          sliceStart = performance.now();
        }
      }
    }
    if (opts.poracode) {
      await yieldSchedLoop();
      rows.push(...(await opts.poracode()));
    }
    await yieldSchedLoop();
    const sanitized: UnifiedScheduleEntry[] = [];
    sliceStart = performance.now();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!isCredentialPath(JSON.stringify(r))) {
        sanitized.push(redactValue(r));
      }
      if ((i & 3) === 3 || performance.now() - sliceStart >= 5) {
        await yieldSchedLoop();
        sliceStart = performance.now();
      }
    }
    return sanitized;
  };

  if (canCache && cacheKey) {
    knownCacheKeys.add(cacheKey);
    activeScheduleClockMs = nowMs;
    return scheduleCache.getOrLoad(cacheKey, compute, { force: Boolean(opts.refresh) });
  }
  const flightKey = `${osKey}:${machine}:${getRunnerKey(opts.runner)}`;
  return singleflight(scheduleInFlight, flightKey, compute);
}
