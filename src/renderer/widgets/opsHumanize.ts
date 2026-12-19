import type { UnifiedScheduleEntry } from "../../shared/protocol";
import { normalizeTaskExitStatus } from "../../shared/taskExitCode";
import { describeScheduleUi, parseCronToScheduleUi } from "./ScheduleFrequencyPicker";
import type { Tone } from "../ui";
import { formatTime } from "../ui";

export const scheduleSourceLabels: Record<string, string> = {
  syn: "Syn 定时",
  systemd: "Linux 定时",
  cron: "系统计划任务",
  launchd: "Mac 后台服务",
  "windows-task": "Windows 计划任务",
  poracode: "Poracode 定时",
};

export const opsMachineLabels: Record<string, string> = {
  local: "本机",
  mac: "Mac",
  "win-wsl": "Windows (WSL)",
  "windows-tasks": "Windows 本机",
};

export const machineDisplayName = (machine: string) => opsMachineLabels[machine] ?? machine;

const KNOWN_TASK_TITLES: [RegExp, string, string][] = [
  [/^(?:com\.)?syn\.kernel$/i, "Syn 核心后台服务", "常驻运行，负责对话、记忆与任务调度"],
  [/^(?:com\.)?syn\.account-gateway$/i, "Syn 账号网关服务", "管理订阅账号、额度采集与模型分流"],
  [/^(?:com\.)?syn\.bridge$|^\\?SynV2Bridge$/i, "Syn 跨机连接桥接", "打通 Windows 与 WSL / 局域网连接"],
  [/^local\.lenny\.dashboard$/i, "账号网关控制台", "常驻后台服务"],
  [/^local\.lenny\.catalog$|^lenny-catalog\.timer$/i, "模型清单定时同步", "定时更新各家模型列表"],
  [/^local\.lenny\.mcp-hub-watchdog$|^lenny-mcp-hub-watchdog\.timer$/i, "外部工具（MCP）保活巡检", "检查并拉起异常断开的 MCP 汇总服务"],
  [/^local\.lenny\.agy-entry-guard$/i, "AGY 入口守护进程", "保持 AGY 智能体入口可用"],
  [/^com\.yetone\.magpie$/i, "Magpie 账号代理（旧版）", "旧版账号池代理服务"],
  [/^local\.claude-privacy\.selfcheck$|^\\?ClaudePrivacyDailyCheck$/i, "Claude 隐私与锁区每日自检", "检查网络出口与配置合规"],
  [/^intel-radar-collect\.timer$/i, "情报雷达 · 定时采集", "定时抓取最新情报源"],
  [/^intel-radar-claim-worker\.timer$|^intel-radar-claim-watch\.timer$/i, "情报雷达 · 任务领取巡检", "自动认领并处理待办采集任务"],
  [/^intel-radar-archive-retry\.timer$/i, "情报雷达 · 归档失败重试", "补跑未成功归档的条目"],
  [/^intel-radar-x-discovery\.timer$/i, "情报雷达 · X 热点发现", "定时发现 X 平台热点线索"],
  [/^wsl-mem-guard\.timer$/i, "WSL 内存自动保护", "定时检测并防止 WSL 内存占满"],
  [/^\\?Poracode Watchdog$/i, "Poracode 宿主守护", "保障 Poracode 桌面进程稳定运行"],
  [/^\\?G4 Comfy Desktop Gateway$/i, "ComfyUI 桌面网关", "本地出图网关服务"],
  [/^\\?NetWatch-WLAN-Recovery$/i, "无线网络断线自恢复", "检测到 Wi-Fi 断网时自动重连"],
  [/^\\?CrawlerWSL2/i, "爬虫辅助服务", "WSL2 采集辅助任务"],
];

/** OS built-in housekeeping and unrelated third-party software updaters, hidden by default unless toggled on. */
const SYSTEM_NOISE_PATTERNS = [
  /^com\.apple\./i,
  /\.ShipIt$/i,
  /^com\.google\.keystone\./i,
  /^com\.docker\.(socket|vmnetd)$/i,
  /^com\.netease\.uuremote\./i,
  /^launchpadlib-cache-clean\.timer$/i,
  /^motd-news\.timer$/i,
  /^e2scrub_all\.timer$/i,
  /^apport-autoreport\.timer$/i,
  /^snapd\.snap-repair\.timer$/i,
  /^ua-timer\.timer$/i,
  /^unified-monitoring-agent_config_downloader\.timer$/i,
  /^\\?Agent Activation Runtime\\/i,
  /^\\?Mozilla\\Firefox/i,
  /^\\?NVIDIA App SelfUpdate/i,
  /^\\?NvProfileUpdater/i,
  /^\\?OneDrive\s/i,
  /^\\?Overwolf Updater/i,
  /^\\?QuarkUpdater/i,
  /^\\?RazerCortex/i,
  /^\\?WpsUpdate/i,
  /^\\?KuGou Service/i,
  /^\\?UUYCInstall/i,
  /^\\?iTop BF/i,
];

function stripNoiseSuffix(raw: string): string {
  return raw
    .trim()
    .replace(/\.plist$/i, "")
    .replace(/\s*\|\s*(已禁用|就绪|正在运行|Disabled|Ready|Running)\s*$/i, "")
    .trim();
}

export function isSystemOrThirdPartyNoise(r: UnifiedScheduleEntry): boolean {
  if (r.source === "syn" || r.source === "poracode") return false;
  const cleaned = stripNoiseSuffix(r.name);
  return SYSTEM_NOISE_PATTERNS.some((re) => re.test(cleaned));
}

export function humanizeScheduleName(r: UnifiedScheduleEntry): { title: string; subtitle?: string } {
  const cleaned = stripNoiseSuffix(r.name);
  for (const [pattern, title, subtitle] of KNOWN_TASK_TITLES) {
    if (pattern.test(cleaned)) return { title, subtitle };
  }
  if (r.source === "cron" && /^\//.test(cleaned)) {
    const cmd = cleaned.split(/\s*(?:>>|>|2>&1|&&|\|)\s*/)[0]?.trim() ?? cleaned;
    const base = cmd.split("/").pop()?.replace(/\.(sh|py|mjs|js)$/i, "") || cmd;
    return { title: base, subtitle: "定时脚本" };
  }
  if (r.source === "windows-task") {
    const parts = cleaned.replace(/^\\+/, "").split("\\").filter(Boolean);
    const tail = parts[parts.length - 1] ?? cleaned;
    return { title: tail.replace(/_?\{[0-9a-f-]+\}/gi, "").trim() || cleaned };
  }
  if (r.source === "systemd") {
    return { title: cleaned.replace(/\.timer$/i, "") };
  }
  return { title: cleaned || r.name };
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function humanizeScheduleFreq(schedule: string | null | undefined): string | null {
  if (!schedule) return null;
  const raw = schedule.trim();
  if (!raw) return null;
  // Poracode JSON recurrence format
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const kind = String(obj.kind ?? "");
      const time =
        typeof obj.time === "string"
          ? obj.time
          : obj.hour != null && Number.isFinite(Number(obj.hour))
            ? `${String(Number(obj.hour)).padStart(2, "0")}:${String(Number(obj.minute ?? 0)).padStart(2, "0")}`
            : "";
      if (kind === "hourly") {
        const min = Number(obj.minute ?? 0);
        return Number.isFinite(min) && min > 0 ? `每小时第 ${min} 分` : "每小时整点";
      }
      if (kind === "daily") return time ? `每天 ${time}` : "每天";
      if (kind === "interval") {
        const m = Number(obj.minutes ?? obj.intervalMinutes ?? 0);
        if (m > 0) return m >= 60 && m % 60 === 0 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`;
      }
      if (kind === "once") {
        const at = typeof obj.runAt === "string" ? formatTime(obj.runAt) : "";
        return at ? `单次定时 · ${at}` : "单次定时";
      }
      if (kind === "weekly") {
        const days = Array.isArray(obj.days)
          ? [...new Set(obj.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort((a, b) => a - b)
          : [];
        if (days.length === 7) return time ? `每天 ${time}` : "每天";
        if (days.length === 5 && days.join(",") === "1,2,3,4,5") return time ? `工作日 ${time}` : "每个工作日";
        if (days.length > 0) {
          const dayStr = days.map((d) => WEEKDAYS[d]).join("、");
          return time ? `每${dayStr} ${time}` : `每${dayStr}`;
        }
        return time ? `每周 ${time}` : "每周";
      }
    } catch {
      /* fall through */
    }
  }
  const aliases: Record<string, string> = {
    "@daily": "每天 00:00",
    "@hourly": "每小时整点",
    "@weekly": "每周日 00:00",
    "@monthly": "每月 1 日 00:00",
    "@reboot": "开机时运行",
  };
  if (aliases[raw.toLowerCase()]) return aliases[raw.toLowerCase()];
  // Standard 5-field cron expression
  if (raw.split(/\s+/).length === 5 && /^[\d*,/-]+(\s+[\d*,/-]+){4}$/.test(raw)) {
    const parsed = parseCronToScheduleUi(raw);
    if (parsed.kind !== "custom") {
      const described = describeScheduleUi(parsed);
      if (described && described !== raw) return described;
    }
    return `按自定义规则（${raw}）`;
  }
  return raw;
}

export function humanizeScheduleStatus(
  status: string | null | undefined,
  enabled?: boolean | null,
  source?: string | null,
): { label: string; tone: Tone } | null {
  if (enabled === false) return { label: "已停用", tone: "idle" };
  if (!status || !status.trim()) return null;
  const normalized = normalizeTaskExitStatus({ source, lastStatus: status, enabled });
  return { label: normalized.label, tone: normalized.tone };
}

/** Deduplicate .plist shadows and local/mac overlaps from the same host scan. */
export function deduplicateSchedules(rows: UnifiedScheduleEntry[]): UnifiedScheduleEntry[] {
  const seen = new Map<string, UnifiedScheduleEntry>();
  const score = (r: UnifiedScheduleEntry) =>
    (r.name.endsWith(".plist") ? 0 : 4) +
    (r.lastStatus ? 2 : 0) +
    (r.lastRunAt || r.nextRunAt ? 1 : 0) +
    (r.machine === "local" ? 1 : 0);

  for (const r of rows) {
    const cleanName = stripNoiseSuffix(r.name);
    // On Mac, `local` launchd and `mac` SSH scan report the exact same services.
    const machineKey = r.source === "launchd" && (r.machine === "local" || r.machine === "mac") ? "mac-host" : r.machine;
    const key = `${machineKey}|${r.source}|${cleanName}`;
    const prev = seen.get(key);
    if (!prev || score(r) > score(prev)) {
      seen.set(key, r);
    }
  }
  return [...seen.values()];
}
