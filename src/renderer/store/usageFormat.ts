import type { TurnUsageRecord } from "../../shared/protocol";
import { formatCompactTokens } from "../../shared/format";

/**
 * Pure usage formatters shared by the usage page and the chat route metadata,
 * so `widgets/ChatCore/RouteMetadata` never reaches into `features/usage/`.
 */
export type Metric = "usd" | "tokens";

export function usdLabel(value: number | null | undefined) {
  if (value == null) return "未知";
  if (value > 0 && value < 0.0001) return "< $0.0001";
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

function tokenCount(u: TurnUsageRecord) {
  if (u.totalTokens != null) return { count: u.totalTokens, composed: false };
  if (u.inputTokens != null && u.outputTokens != null) return { count: u.inputTokens + u.outputTokens, composed: true };
  return { count: null, composed: false };
}

export function tokensLabel(u: TurnUsageRecord) {
  const { count, composed } = tokenCount(u);
  if (count != null) return `${formatCompactTokens(count)} Token${composed && count < 1000 ? "（输入 + 输出）" : ""}`;
  if (u.inputTokens != null) return `输入 ${formatCompactTokens(u.inputTokens)} Token · 输出未知`;
  if (u.outputTokens != null) return `输入未知 · 输出 ${formatCompactTokens(u.outputTokens)} Token`;
  return "用量未知";
}

const exactTokens = (n: number) => n.toLocaleString("en-US");
export function tokensDetailTitle(u: TurnUsageRecord) {
  const { count } = tokenCount(u);
  const parts = [
    u.inputTokens != null ? `输入 ${exactTokens(u.inputTokens)}` : "",
    u.cacheReadTokens != null ? `缓存命中 ${exactTokens(u.cacheReadTokens)}` : "",
    u.cacheWriteTokens != null ? `缓存写入 ${exactTokens(u.cacheWriteTokens)}` : "",
    u.outputTokens != null ? `输出 ${exactTokens(u.outputTokens)}` : "",
  ].filter(Boolean);
  if (count != null) return `共 ${exactTokens(count)} Token${parts.length ? `（${parts.join(" · ")}）` : ""}`;
  return parts.length ? parts.join(" · ") + " Token" : "用量未知";
}

export const formatUsage = (n: number, metric: Metric) => (metric === "usd" ? "$" + n.toFixed(2) : formatCompactTokens(n));
export const valueOf = (r: { estimatedUsd: number; totalTokens: number }, m: Metric) => (m === "usd" ? r.estimatedUsd : r.totalTokens);
