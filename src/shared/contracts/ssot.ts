import { z } from "zod";

export const AGY_CODEX_STRATEGIES = [
  "",
  "order",
  "drain",
  "rotate",
  "usage",
  "pace",
] as const;

export const LENNY_STRATEGIES = [
  ...AGY_CODEX_STRATEGIES,
  "free",
  "fast",
  "cheap",
] as const;

export const ROUTING_LABELS: Record<(typeof LENNY_STRATEGIES)[number], string> = {
  "": "智能",
  order: "按顺序",
  drain: "用完再换",
  rotate: "轮流",
  usage: "用量少的优先",
  pace: "到期前用完",
  free: "免费优先",
  fast: "速度优先",
  cheap: "最便宜优先",
};

export const AFFINITY_LABELS = {
  "": "自动",
  session: "整个会话",
  turn: "一轮之内",
  off: "关闭",
} as const;

export const LENNY_AFFINITIES = ["", "session", "turn", "off"] as const;

export const EffectiveAccountStateSchema = z.enum([
  "ready",
  "partial",
  "exhausted",
  "needsLogin",
  "stopped",
  "unknown",
]);
export type EffectiveAccountState = z.infer<typeof EffectiveAccountStateSchema>;

export const AccountAuthStateSchema = z.enum(["ok", "expired"]);
export type AccountAuthState = z.infer<typeof AccountAuthStateSchema>;

export const QuotaErrorCodeSchema = z.enum([
  "auth_expired",
  "timeout",
  "upstream_error",
]);
export type QuotaErrorCode = z.infer<typeof QuotaErrorCodeSchema>;

export const FamilyPoolSummarySchema = z.object({
  familyId: z.string().min(1),
  label: z.string().min(1),
  pct7d: z.number().nullable(),
  pct5h: z.number().nullable().optional(),
  primaryPct: z.number().nullable().optional(),
  periodLabel: z.string().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  resetText: z.string().nullable().optional(),
  exhausted: z.boolean(),
});
export type FamilyPoolSummary = z.infer<typeof FamilyPoolSummarySchema>;

export const RingSliceSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  familyId: z.string().optional(),
  remainingPct: z.number().nullable(),
  resetsAt: z.string().nullable().optional(),
  exhausted: z.boolean(),
});
export type RingSlice = z.infer<typeof RingSliceSchema>;

export interface QuotaSummaryWindow {
  id: string;
  label: string;
  leftPct: number | null;
  resetsAt?: string | null;
  resetExpired?: boolean;
}

export type QuotaTierWeights = Record<string, Record<string, number>>;

export interface QuotaTierInfo {
  key: string;
  planLabel: string;
  planTier: string;
  tierRank: number;
  weight: number;
}
