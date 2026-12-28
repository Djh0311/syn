import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { resolveDefaultBackupLogPath } from "../userEnvConfig";
import { entries, optionalText, safePath, day } from "./io";
import type { MissedJobAlert, SynBackupState } from "./types";
const hour = 3600000;
function defaultBackupLogPath(): string | undefined {
  return resolveDefaultBackupLogPath();
}
export function wslLogApplicable(file?: string) {
  const defaultLog = defaultBackupLogPath();
  return (
    !!file ||
    (process.platform === "linux" && /microsoft/i.test(os.release()) && Boolean(defaultLog && fs.existsSync(defaultLog)))
  );
}
export function readBackupLog(file?: string) {
  let lastOkAt: string | null = null,
    failed = false;
  if (!wslLogApplicable(file)) return { lastOkAt, failed };
  const targetFile = file ?? defaultBackupLogPath();
  if (!targetFile) return { lastOkAt, failed };
  for (const line of (optionalText(targetFile) ?? "").split(/\r?\n/)) {
    const stamp = /BACKUP_OK_(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(line);
    if (stamp) {
      const [, y, m, d, h, min, s] = stamp,
        date = new Date(y + "-" + m + "-" + d + "T" + h + ":" + min + ":" + s);
      if (Number.isFinite(date.valueOf())) {
        lastOkAt = date.toISOString();
        failed = false;
      }
    } else if (/BACKUP_(?:FAIL|ERROR)|^rsync error:/i.test(line)) failed = true;
  }
  return { lastOkAt, failed };
}
export function assessMissedJobs(opts: {
  kbDir: string;
  now?: Date;
  backup: SynBackupState | (() => SynBackupState);
  backupLog?: string;
  dailyDir?: string;
  radarDir?: string | null;
  healthFile?: string;
  sundayToleranceMs?: number;
}): MissedJobAlert[] {
  const now = opts.now ?? new Date(),
    time = now.getTime(),
    alerts: MissedJobAlert[] = [];
  const old = (date: string | null, max: number) =>
    !date || !Number.isFinite(Date.parse(date)) || Date.parse(date) > time || time - Date.parse(date) > max;
  const backup = typeof opts.backup === "function" ? opts.backup() : opts.backup,
    wsl = readBackupLog(opts.backupLog);
  const reasons = [];
  if (backup.exists === false || backup.integrityOk === false || old(backup.backedUpAt, 26 * hour))
    reasons.push("Syn 增量备份失败、缺失或超过 26 小时");
  if (wslLogApplicable(opts.backupLog) && (wsl.failed || old(wsl.lastOkAt, 26 * hour)))
    reasons.push("WSL 04:15 备份失败、缺失或超过 26 小时");
  if (reasons.length)
    alerts.push({ job: "backup_daily", reason: reasons.join("；"), lastRunAt: wsl.lastOkAt });
  function daily(
    job: "daily_refresh_0800" | "intel_radar",
    folders: Array<{ dir: string; pattern: RegExp }>,
    deadline: number,
  ) {
    const reports = folders
      .flatMap(({ dir, pattern }) =>
        entries(dir).flatMap((e) => {
          const match = pattern.exec(e.name);
          if (!e.isFile() || !match) return [];
          const date = match.slice(1, 4).join("-");
          if (date > day(now)) return [];
          const mtime = fs.statSync(safePath(path.join(dir, e.name))).mtime;
          const stamp =
            day(mtime) <= date
              ? mtime
              : new Date(date + "T" + (job === "intel_radar" ? "09:00" : "07:35") + ":00");
          return Number.isFinite(stamp.valueOf()) ? [{ date, stamp }] : [];
        }),
      )
      .sort((a, b) => b.stamp.valueOf() - a.stamp.valueOf());
    const latest = reports[0],
      last = latest?.stamp.toISOString() ?? null;
    if (
      (now.getHours() * 60 + now.getMinutes() >= deadline && latest?.date !== day(now)) ||
      !last ||
      old(last, 26 * hour)
    )
      alerts.push({
        job,
        reason: job === "intel_radar" ? "情报雷达日报缺失或过期" : "第二大脑每日任务记录缺失或过期",
        lastRunAt: last,
      });
  }
  // Legacy job ID. Only the 07:35 background receipt is evidence of this job.
  daily(
    "daily_refresh_0800",
    [{ dir: opts.dailyDir ?? path.join(opts.kbDir, "工具/每日任务记录"), pattern: /^(\d{4})(\d\d)(\d\d)\.md$/ }],
    525,
  );
  const radarDir = opts.radarDir === undefined ? path.resolve(opts.kbDir, "../02-Topics/情报雷达") : opts.radarDir;
  daily(
    "intel_radar",
    radarDir === null
      ? []
      : [
          { dir: radarDir, pattern: /(\d{4})-?(\d\d)-?(\d\d).*\.md$/i },
          { dir: path.join(radarDir, "日报"), pattern: /(\d{4})-?(\d\d)-?(\d\d).*\.md$/i },
        ],
    540,
  );
  const file = opts.healthFile ?? path.join(opts.kbDir, "体检.md"),
    content = optionalText(file);
  const updatedLines = content
    ?.split(/\r?\n/)
    .filter((s) => /更新|最近体检|上次体检/.test(s))
    .join("\n");
  const dates = ((updatedLines || content)?.match(/\b\d{4}-\d\d-\d\d\b/g) ?? [])
    .filter((d) => d <= day(now))
    .sort();
  const last = dates.at(-1),
    mtime = content === null ? null : fs.statSync(file).mtime;
  const health = last ? new Date(last + "T20:30:00") : mtime;
  const due = new Date(now);
  due.setDate(due.getDate() - due.getDay());
  due.setHours(20, 30, 0, 0);
  if (time < due.valueOf() + (opts.sundayToleranceMs ?? hour)) due.setDate(due.getDate() - 7);
  if (
    !health ||
    !Number.isFinite(health.valueOf()) ||
    day(health) < day(due) ||
    time - health.getTime() > 8 * 24 * hour
  )
    alerts.push({
      job: "sunday_health",
      reason: "周日体检缺失或过期",
      lastRunAt: health && Number.isFinite(health.valueOf()) ? health.toISOString() : null,
    });
  return alerts;
}
