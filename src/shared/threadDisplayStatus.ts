export type UnifiedThreadStatus =
  | "waiting_approval"
  | "running"
  | "background_waiting"
  | "error"
  | "completed_unread"
  | "idle";

export interface UnifiedThreadStatusInput {
  status?: string | null;
  hasPendingApproval?: boolean;
  waitingQuestion?: boolean;
  backgroundWaiting?: boolean;
  backgroundWait?: { waiting: boolean } | null;
  hasRunningSubagent?: boolean;
  hasPendingAutoResume?: boolean;
  unreadCompleted?: boolean;
}

export const RECENT_ACTIVITY_WINDOW_MS = 48 * 60 * 60 * 1000;

export function resolveUnifiedThreadStatus(
  input: UnifiedThreadStatusInput,
): UnifiedThreadStatus {
  const status = input.status ?? "idle";
  const backgroundWaiting = Boolean(
    input.backgroundWaiting || input.backgroundWait?.waiting,
  );

  // 1. waiting_approval（黄色问号）：最高优先级，永不被后台任务盖住
  if (
    input.hasPendingApproval ||
    input.waitingQuestion ||
    status === "waiting_approval"
  ) {
    return "waiting_approval";
  }

  // 2. running（蓝色旋转）：模型正在思考或输出
  if (status === "running" && !backgroundWaiting) {
    return "running";
  }

  // 3. background_waiting（深灰色同心圆缓慢闪烁）：模型已停下但仍有真实后台任务未完成
  if (
    (status === "running" && backgroundWaiting) ||
    backgroundWaiting ||
    input.hasRunningSubagent ||
    input.hasPendingAutoResume
  ) {
    return "background_waiting";
  }

  // 4. error（红色感叹号）
  if (status === "error" || status === "load_error") {
    return "error";
  }

  // 5. completed_unread（绿色对勾）
  if (input.unreadCompleted) {
    return "completed_unread";
  }

  // 6. idle（时间/空闲）
  return "idle";
}
