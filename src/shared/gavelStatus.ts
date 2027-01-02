export type GavelConfirmationStatus = "pending" | "approved" | "rejected" | "expired";
export type GavelExecutionStatus = "running" | "succeeded" | "failed" | "not_executed" | "unknown";

export const GAVEL_CONFIRMATION_LABELS: Record<GavelConfirmationStatus, string> = {
  pending: "待确认",
  approved: "已批",
  rejected: "已拒",
  expired: "已过期",
};

export const GAVEL_EXECUTION_LABELS: Record<GavelExecutionStatus, string> = {
  running: "执行中",
  succeeded: "成功",
  failed: "失败",
  not_executed: "未执行",
  unknown: "未知",
};

export interface GavelTwoColumnProjection {
  confirmationStatus: GavelConfirmationStatus;
  executionStatus: GavelExecutionStatus;
  confirmationLabel: string;
  executionLabel: string;
  executionDetail?: string;
}

/**
 * Pure read-only two-column projection for 428 confirmation tickets.
 * Never treats `status === "consumed"` without an execution receipt as succeeded.
 */
export function projectGavelTwoColumnStatus(
  ticket: {
    status: "pending" | "confirmed" | "rejected" | "consumed" | "expired";
    expiresAt?: number;
    confirmationStatus?: GavelConfirmationStatus;
    executionStatus?: GavelExecutionStatus;
    execution?: {
      status: "running" | "succeeded" | "failed" | "skipped_legacy";
      summary?: string;
      error?: string;
    } | null;
  },
  nowMs = Date.now(),
): GavelTwoColumnProjection {
  let confirmationStatus: GavelConfirmationStatus;
  if (ticket.status === "pending") {
    confirmationStatus = ticket.expiresAt !== undefined && ticket.expiresAt <= nowMs ? "expired" : "pending";
  } else if (ticket.status === "confirmed" || ticket.status === "consumed") {
    confirmationStatus = "approved";
  } else if (ticket.status === "rejected") {
    confirmationStatus = "rejected";
  } else {
    confirmationStatus = "expired";
  }

  let executionStatus: GavelExecutionStatus;
  let executionDetail: string | undefined;
  const exec = ticket.execution ?? undefined;
  if (exec) {
    if (exec.status === "running") {
      executionStatus = "running";
      executionDetail = exec.summary || "后台执行中";
    } else if (exec.status === "succeeded") {
      executionStatus = "succeeded";
      executionDetail = exec.summary;
    } else if (exec.status === "failed") {
      executionStatus = "failed";
      executionDetail = exec.error ?? exec.summary;
    } else {
      executionStatus = "not_executed";
      executionDetail = exec.summary || "旧票未执行，需由原发起方重新执行";
    }
  } else if (ticket.status === "consumed") {
    executionStatus = "unknown";
    executionDetail = "确认票已核销，但未记录执行回执";
  } else if (ticket.status === "confirmed") {
    executionStatus = "not_executed";
    executionDetail = "已确认，尚未自动执行";
  } else if (ticket.status === "rejected") {
    executionStatus = "not_executed";
    executionDetail = "已拒绝，未执行";
  } else if (confirmationStatus === "expired") {
    executionStatus = "not_executed";
    executionDetail = "确认已超时失效，未执行";
  } else {
    executionStatus = "not_executed";
  }

  return {
    confirmationStatus,
    executionStatus,
    confirmationLabel: GAVEL_CONFIRMATION_LABELS[confirmationStatus],
    executionLabel: GAVEL_EXECUTION_LABELS[executionStatus],
    ...(executionDetail ? { executionDetail } : {}),
  };
}
