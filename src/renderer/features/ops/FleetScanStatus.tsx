import type { MissedJobAlert } from "../../../shared/protocol";
import { formatRelativeTime } from "../../../shared/format";
import { AlertBanner } from "../../ui/AlertBanner";
export const freshnessLabel = {
  fresh: "最新",
  stale: "已过期",
  missing: "暂无扫描",
} as const;
export const kumaLabel = {
  ok: "正常",
  reachable_no_status_page: "可连接，未取得公开状态页",
  unreachable: "无法连接",
  not_configured: "未配置",
} as const;
function elapsed(scannedAt: string | null | undefined, now: number) {
  const ms = scannedAt ? now - Date.parse(scannedAt) : NaN;
  return Number.isFinite(ms) && ms >= -600000 ? Math.max(0, ms) : null;
}
export function freshnessAt(scannedAt: string | null | undefined, now?: number) {
  if (!scannedAt) return freshnessLabel.missing;
  if (now === undefined) return freshnessLabel.fresh;
  const ms = elapsed(scannedAt, now);
  return freshnessLabel[
    ms === null ? "missing" : ms <= 26 * 3600000 ? "fresh" : "stale"
  ];
}
export function scanAge(scannedAt?: string | null, now?: number) {
  if (!scannedAt) return freshnessLabel.missing;
  return now !== undefined ? formatRelativeTime(scannedAt, { now, fallback: freshnessLabel.missing }) : scannedAt;
}
export const missedJobNames: Record<string, string> = {
  backup_daily: "增量备份",
  daily_refresh_0800: "8 点刷新",
  sunday_health: "周日体检",
  intel_radar: "情报雷达",
};
export function MissedJobs({ jobs }: { jobs: MissedJobAlert[] }) {
  const names = missedJobNames;
  return (
    <AlertBanner variant="warning" className="px-3 py-2 text-xs" dismissLabel="关闭未按时运行提示">
      <div className="space-y-1">
        {jobs.map((j) => (
          <p key={j.job}>
            <span className="font-medium text-warn">没按时运行 · {names[j.job]}</span>
            {j.reason && <span className="text-muted-foreground"> — {j.reason}</span>}
          </p>
        ))}
      </div>
    </AlertBanner>
  );
}
