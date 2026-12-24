import type { KbSyncPublishResult } from "../../../../shared/protocol";
import { ShieldAlert } from "lucide-react";
import { Btn } from "../../../ui";

export interface InboxHighRiskConfirmBarProps {
  decisionText: string;
  reason?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export async function submitInboxDecisionWithGuard<
  T extends { kbSync?: KbSyncPublishResult; auditId?: string } | undefined,
>(params: {
  text: string;
  highRiskConfirmed: boolean;
  onSubmit: (text: string, opts?: { highRiskConfirmed?: boolean }) => Promise<T>;
  onSyncFailed: (detail: string) => void;
  onRequireHighRisk: (reason: string) => void;
  onSuccess: () => void;
  formatError: (err: unknown) => string;
}): Promise<T | undefined> {
  try {
    const res = await params.onSubmit(params.text, params.highRiskConfirmed ? { highRiskConfirmed: true } : undefined);
    if (res?.kbSync?.status === "failed") {
      params.onSyncFailed(`未写入远端知识主本（本机没有改动）：${res.kbSync.detail ?? "同步失败"}`);
      return res;
    }
    params.onSuccess();
    return res;
  } catch (err) {
    if ((err as { status?: number })?.status === 409 && !params.highRiskConfirmed) {
      params.onRequireHighRisk(params.formatError(err));
      return undefined;
    }
    throw err;
  }
}

export function InboxHighRiskConfirmBar({
  decisionText,
  reason,
  busy,
  onConfirm,
  onCancel,
}: InboxHighRiskConfirmBarProps) {
  return (
    <div
      data-testid="inbox-high-risk-confirm"
      className="space-y-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs"
    >
      <div className="flex items-start gap-1.5 text-warn">
        <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>
          {reason || "该决定涉及费用或高风险单次授权"}：{decisionText}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Btn
          type="button"
          size="xs"
          variant="solid"
          data-testid="inbox-high-risk-confirm-btn"
          loading={busy}
          disabled={busy}
          onClick={onConfirm}
        >
          确认仅允许本次
        </Btn>
        <Btn type="button" size="xs" disabled={busy} onClick={onCancel}>
          取消
        </Btn>
      </div>
    </div>
  );
}
