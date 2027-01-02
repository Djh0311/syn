import type { MorningMissingSource } from "./contracts/morningCompanion";

export type MorningMissingFailureKind = NonNullable<MorningMissingSource["failureKind"]>;

export const MORNING_FAILURE_LABELS: Record<MorningMissingFailureKind, string> = {
  unreachable: "合盖不可达",
  unauthorized: "鉴权失败",
  timeout: "在线取材超时",
  partial: "局部缺项",
};

/** Classify an existing preflight/collection failure without extra probes or waits. */
export function morningFailureKind(error: unknown, online: boolean): MorningMissingFailureKind {
  const e = error as { status?: number; code?: string; name?: string; message?: string; failureKind?: string | null; failureDetail?: string | null } | undefined;
  if (e?.failureKind === "auth_failed" || e?.failureKind === "address_restricted") return "unauthorized";
  const detail = typeof error === "string" ? error : `${e?.name ?? ""} ${e?.code ?? ""} ${e?.message ?? ""} ${e?.failureDetail ?? ""}`;
  if (e?.status === 401 || e?.status === 403 || /auth|鉴权|授权|unauthorized|forbidden|\b40[13]\b/i.test(detail)) {
    return "unauthorized";
  }
  if (!online) return "unreachable";
  return /timeout|timed.?out|abort|超时|ETIMEDOUT/i.test(detail) ? "timeout" : "partial";
}

export function formatMorningMissingSource(source: MorningMissingSource): string {
  const failureLabel = source.failureKind
    ? MORNING_FAILURE_LABELS[source.failureKind]
    : source.sourceKind === "remote_node"
      ? "暂不可达"
      : MORNING_FAILURE_LABELS.partial;
  const last = source.lastSuccessAt && Number.isFinite(Date.parse(source.lastSuccessAt)) ? source.lastSuccessAt : "未知";
  const unread = source.unreadSummary?.length
    ? source.unreadSummary.join("；")
    : source.sourceKind === "remote_node"
      ? "昨夜具体事项未知"
      : `「${source.label}」昨夜具体事项未知`;
  const targetName = source.machineLabel?.trim() || source.label;
  return `${targetName} · ${failureLabel} · ${source.reason} · 最后成功时间：${last} · 未读到的昨夜项：${unread}（未查到不代表没干活）`;
}
