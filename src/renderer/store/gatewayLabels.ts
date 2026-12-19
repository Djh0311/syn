import { getBrandCatalogEntry } from "../../shared/brandCatalog";
import { formatRelativeTime } from "../../shared/format";
export const stateLabel = (s: string) => ({warn:"需关注 / 无可用账号",lapsed:"需重登",ineligible:"不可用",held:"已暂停",ok:"正常",partial:"部分可用",exhausted:"已用尽",attention:"需关注",paused:"已暂停",unknown:"未知",ready:"可用",needsLogin:"需重登",off:"已停用",cooldown:"冷却中",configured:"已配置",connected:"已连接",needs_auth:"需重新登录",stopped:"已停止",needs_login:"需重新登录",disabled:"已停用",degraded:"部分异常",idle:"空闲",running:"运行中"} as Record<string,string>)[s] ?? "状态未知";
const MIN_VALID_RESET_MS = 86_400_000;
/** Reject epoch-0 / pre-1970-01-02 sentinel timestamps (e.g. AGY returns 1970-01-01T00:00:00Z for unused pools). */
export function isValidResetAt(s: string | null | undefined): s is string {
  if (!s) return false;
  if (/^\d{4}-\d\d-\d\dT/.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) && ms > MIN_VALID_RESET_MS;
  }
  return true;
}
export function resetLabel(s: string | null | undefined) {
  if (!isValidResetAt(s)) return "未知";
  if (!/^\d{4}-\d\d-\d\dT/.test(s)) return s;
  const d = new Date(s); if (!Number.isFinite(+d)) return s;
  const pad = (n:number) => String(n).padStart(2,"0");
  return `${pad(d.getMonth()+1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function readAgeLabel(readAt?:string|null):string|null {
  if (!readAt || !Number.isFinite(Date.parse(readAt))) return null;
  return formatRelativeTime(readAt);
}

export function vaultBackendLabel(backend: string) {
  return ({ "macos-keychain": "macOS 钥匙串", "macos-protected-file": "macOS 受保护文件", "wsl-protected-file": "WSL 受保护存储",
    "linux-protected-file": "Linux 受保护存储" } as Record<string, string>)[backend] ?? backend;
}

/** Non-subscription entries that are not part of the shared brand catalog. */
const NON_BRAND_ENTRY_LABELS: Record<string, string> = {
  lenny: "聚合渠道", copilot: "Copilot", "github-copilot": "Copilot", gemini: "Gemini", kiro: "Kiro",
  opencode: "OpenCode", omp: "OMP", hermes: "Hermes（已下线）", apikey: "API Key 网关",
};

/**
 * Human name for an agent/provider id (codex, agy, lenny …). Subscription brands resolve through the shared
 * `brandCatalog` (single source of truth for names/aliases); never shows a raw id when a name is known.
 */
export function entryLabel(id: string | null | undefined): string {
  if (!id) return "未知";
  const key = id.replace(/^plugin:/, "").toLowerCase();
  if (key.startsWith("apikey/") || key.startsWith("apikey:")) return "API Key 网关";
  if (key.startsWith("hermes-") || key.startsWith("hermes:")) return "Hermes（已下线）";
  if (NON_BRAND_ENTRY_LABELS[key]) return NON_BRAND_ENTRY_LABELS[key];
  const brand = getBrandCatalogEntry(key);
  if (brand) return brand.id === "claude" ? "Claude Team" : brand.shortLabel;
  return id.charAt(0).toUpperCase() + id.slice(1);
}

/** Translate a free-form request/turn status into a short Chinese label. */
export function runStatusLabel(status: string | null | undefined): string {
  if (!status) return "—";
  const s = status.toLowerCase();
  if (["ok", "success", "succeeded", "completed", "end_turn", "done", "measured", "200"].includes(s)) return "成功";
  if (["bound", "routed", "selected"].includes(s)) return "已分配";
  if (["error", "failed", "failure", "refusal"].includes(s) || /^5\d\d$/.test(s)) return "失败";
  if (["cancelled", "canceled", "aborted", "interrupted"].includes(s)) return "已取消";
  if (["429", "rate_limited", "ratelimited", "throttled"].includes(s)) return "被限流";
  if (["retry", "retried", "failover", "switched"].includes(s)) return "已重试";
  if (["timeout", "timed_out"].includes(s)) return "超时";
  if (["running", "pending", "in_progress", "streaming"].includes(s)) return "进行中";
  if (/^4\d\d$/.test(s)) return "请求被拒";
  return /[\u4e00-\u9fff]/.test(status) ? status : "其他";
}

export const upgradeActionLabel = (action: string) =>
  ({ check: "检查版本", verify_and_switch: "自检并切换", rollback: "退回上版", auto_rollback: "自检失败自动退回" } as Record<string, string>)[action] ?? "版本操作";
