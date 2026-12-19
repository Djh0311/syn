const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CLOCK_DRIFT_TOLERANCE_MS = 10 * MINUTE_MS;
const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;
const TB = GB * 1024;

type TimeValue = string | number | Date | null | undefined;

function parseTime(value: TimeValue): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function precision(value: number | undefined, fallback: number) {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.trunc(value)));
}

function trimZeros(value: string) {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

function decimal(value: number, places: number, trim: boolean) {
  const fixed = value.toFixed(places);
  return trim ? trimZeros(fixed) : fixed;
}

function twoDigits(value: number) {
  return String(value).padStart(2, "0");
}

function hourMinute(date: Date) {
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
}

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** K / M / B 大写紧凑 Token 格式化。 */
export function formatCompactTokens(
  count: number | null | undefined,
  opts?: { fallback?: string; trimTrailingZero?: boolean; decimals?: number },
): string {
  const fallback = opts?.fallback ?? "0";
  if (count == null || !Number.isFinite(count) || count < 0) return fallback;
  if (count < 1000) return String(Math.round(count));
  const places = precision(opts?.decimals, 1);
  const trim = opts?.trimTrailingZero === true;
  const units = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1000, "K"],
  ] as const;
  let unitIndex = count >= 1_000_000_000 ? 0 : count >= 1_000_000 ? 1 : 2;
  if (unitIndex > 0 && Number((count / units[unitIndex][0]).toFixed(places)) >= 1000) unitIndex -= 1;
  return decimal(count / units[unitIndex][0], places, trim) + units[unitIndex][1];
}

/** 相对时间（含 -10min 跨机时钟漂移容忍，漂移期内显示 "刚刚"）。 */
export function formatRelativeTime(
  value: TimeValue,
  opts?: { now?: number; style?: "long" | "short"; fallback?: string },
): string {
  const fallback = opts?.fallback ?? "—";
  const date = parseTime(value);
  const now = opts?.now ?? Date.now();
  if (!date || !Number.isFinite(now)) return fallback;
  const elapsedRaw = now - date.getTime();
  if (elapsedRaw < -CLOCK_DRIFT_TOLERANCE_MS) return fallback;
  const elapsed = Math.max(0, elapsedRaw);
  if (elapsed < MINUTE_MS) return "刚刚";
  const short = opts?.style === "short";
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 60) return short ? `${minutes}分` : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return short ? `${hours}时` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return short ? `${days}天` : `${days} 天前`;
  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30));
    return short ? `${months}月` : `${months} 个月前`;
  }
  const years = Math.max(1, Math.floor(days / 365));
  return short ? `${years}年` : `${years} 年前`;
}

/** 耗时格式化。 */
export function formatDuration(
  ms: number | null | undefined,
  opts?: { fallback?: string; subSecondUnit?: "ms" | "s" },
): string {
  const fallback = opts?.fallback ?? "";
  if (ms == null || !Number.isFinite(ms) || ms < 0) return fallback;
  if (ms < 1000) {
    if (opts?.subSecondUnit === "s") {
      if (ms === 0) return "0s";
      return decimal(ms / 1000, 1, true) + "s";
    }
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) return decimal(ms / 1000, 1, true) + "s";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** 回复结尾统一简洁日期时间：11/29 03:50（跨年加年份 2025/11/29 03:50）。 */
export function formatFooterDateTime(value: TimeValue, now = new Date()): string {
  const date = parseTime(value);
  if (!date) return "";
  const md = `${twoDigits(date.getMonth() + 1)}/${twoDigits(date.getDate())}`;
  const hm = hourMinute(date);
  return date.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${date.getFullYear()}/${md} ${hm}`;
}

/** 消息轻时间戳（UX-02）。 */
export function formatMessageTime(value: TimeValue, now = new Date()): string {
  const date = parseTime(value);
  if (!date) return "";
  const hm = hourMinute(date);
  if (sameDay(date, now)) return hm;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `昨天 ${hm}`;
  const md = `${twoDigits(date.getMonth() + 1)}/${twoDigits(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${date.getFullYear()}/${md} ${hm}`;
}

/** 全站中文时间：今天 16:21 / 昨天 16:21 / 11月26日 16:21 / 2025年11月26日 16:21。 */
export function formatTime(value: TimeValue, fallback = "", now = new Date()): string {
  if (value == null || value === "") return fallback;
  const date = parseTime(value);
  if (!date) return fallback || String(value);
  const hm = hourMinute(date);
  if (sameDay(date, now)) return `今天 ${hm}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `昨天 ${hm}`;
  const md = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${date.getFullYear()}年${md} ${hm}`;
}

/** 字节与内存容量格式化。 */
export function formatBytes(
  bytes: number | null | undefined,
  opts?: { fallback?: string; mbPrecision?: number; gbPrecision?: number },
): string {
  const fallback = opts?.fallback ?? "";
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return fallback;
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return decimal(bytes / KB, 1, true) + " KB";
  if (bytes < GB) return decimal(bytes / MB, precision(opts?.mbPrecision, 1), true) + " MB";
  const largePlaces = precision(opts?.gbPrecision, 1);
  if (bytes < TB) return decimal(bytes / GB, largePlaces, true) + " GB";
  return decimal(bytes / TB, largePlaces, true) + " TB";
}

/** 额度重置倒计时格式化（如 "<1m 后重置" / "15m 后重置" / "2h 10m 后重置" / "3d 后重置"）。 */
export function formatResetCountdown(iso: string, nowMs = Date.now()): string | null {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return null;
  const diff = targetMs - nowMs;
  if (diff <= 0) return null;
  if (diff < MINUTE_MS) return "<1m 后重置";
  if (diff < HOUR_MS) return `${Math.ceil(diff / MINUTE_MS)}m 后重置`;
  if (diff < DAY_MS) {
    const h = Math.floor(diff / HOUR_MS);
    const m = Math.floor((diff % HOUR_MS) / MINUTE_MS);
    return m === 0 ? `${h}h 后重置` : `${h}h ${m}m 后重置`;
  }
  const d = Math.floor(diff / DAY_MS);
  const h = Math.floor((diff % DAY_MS) / HOUR_MS);
  return h === 0 ? `${d}d 后重置` : `${d}d ${h}h 后重置`;
}
