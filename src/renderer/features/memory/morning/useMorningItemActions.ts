import { useCallback, useState } from "react";
import { toast } from "sonner";
import type { MorningDecisionReceipt } from "../../../../shared/protocol";
import { buildFallbackMorningReceipt, useMorningSessionStore } from "../../../store/morningSessionStore";
import * as wb from "../../../store/workbenchStore";
import { extractHighRiskErrorReason } from "./morningTextHelpers";

export type MorningItemActionMode = "instruct" | "defer" | "amend" | "revoke";

export interface UseMorningItemActionsParams {
  reportNodeId: string;
  reportDate: string;
  decisionId: string;
  source: "companion" | "shelved" | "overview_md" | "ledger";
  projectName: string;
  projectCardPath: string | null;
  title: string;
  expectedFileHash?: string;
  readOnly?: boolean;
  isShelved?: boolean;
  onSettled: (decisionId: string, receipt: MorningDecisionReceipt) => void;
  onCompleted?: (mode: MorningItemActionMode, receipt: MorningDecisionReceipt) => void;
}

export function useMorningItemActions({
  reportNodeId,
  reportDate,
  decisionId,
  source,
  projectName,
  projectCardPath,
  title,
  expectedFileHash,
  readOnly = false,
  isShelved = false,
  onSettled,
  onCompleted,
}: UseMorningItemActionsParams) {
  const setReceiptOverride = useMorningSessionStore((s) => s.setReceiptOverride);
  const [submitting, setSubmitting] = useState(false);
  const [highRiskReason, setHighRiskReason] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");

  const reportKey = `${reportNodeId}:${reportDate}`;

  const clearFeedback = useCallback(() => {
    setHighRiskReason(null);
    setErrorMessage("");
  }, []);

  const runInstruct = useCallback(
    async (
      mode: MorningItemActionMode,
      instructionText: string,
      highRiskConfirmed = false,
    ): Promise<boolean> => {
      if (submitting || readOnly) return false;
      setSubmitting(true);
      setErrorMessage("");
      setHighRiskReason(null);
      try {
        const result = await wb.instructMorningItem(reportNodeId, {
          decisionId,
          instructionText,
          reportDate,
          mode,
          source,
          projectName,
          projectCardPath,
          title,
          ...(expectedFileHash ? { expectedFileHash } : {}),
          ...(highRiskConfirmed ? { highRiskConfirmed: true } : {}),
        });

        if (result.highRiskRequired && !highRiskConfirmed) {
          setHighRiskReason(result.highRiskReason || "该批示涉及高风险动作，请二次确认后再执行。");
          return false;
        }

        if (result.kbSync?.status === "failed" && result.followUp?.phase !== "dispatched") {
          setErrorMessage(
            result.kbSync.detail
              ? `写入远端知识主本失败：${result.kbSync.detail}`
              : "未能同步到远端知识主本，请稍后重试",
          );
          return false;
        }

        const fallbackDeferText = isShelved ? "最近先不管这项，两周内别提醒我" : "先放放，过几天再说";
        const nextReceipt: MorningDecisionReceipt =
          result.decisionReceipt ??
          buildFallbackMorningReceipt({
            decisionId,
            kind: mode === "revoke" ? "revoke" : "decide",
            decisionText: instructionText || (mode === "defer" ? fallbackDeferText : "已撤回"),
            userVerbatim: instructionText,
            ownerVerbatim: result.ownerVerbatim ?? instructionText,
            routedAction: result.routedAction,
            routedSummary: result.routedSummary,
            projectName,
            projectCardPath,
            writtenTo: result.writtenTo,
            changeId: result.changeId,
            followUp: result.followUp,
          });

        const enriched: MorningDecisionReceipt = {
          ...nextReceipt,
          ownerVerbatim: nextReceipt.ownerVerbatim ?? result.ownerVerbatim ?? instructionText,
          routedAction: nextReceipt.routedAction ?? result.routedAction,
          routedSummary: nextReceipt.routedSummary ?? result.routedSummary,
          ...(mode === "defer" ? { status: "deferred" as const } : {}),
          ...(mode === "revoke" ? { status: "revoked" as const, revokedAt: nextReceipt.revokedAt ?? new Date().toISOString() } : {}),
        };

        setReceiptOverride(reportKey, decisionId, enriched);
        onCompleted?.(mode, enriched);
        onSettled(decisionId, enriched);
        window.dispatchEvent(new Event("syn:inbox-sync"));

        if (mode === "revoke") {
          toast.success(isShelved ? "已撤回沉底项批示" : "已撤回该条批示");
        } else if (mode === "defer") {
          toast.success(isShelved ? "已静默两周，期间不再提醒" : "已暂缓，近期不再打扰");
        } else {
          toast.success(enriched.routedSummary || (isShelved ? "已记录沉底项处理意见" : "已发送批示"));
        }
        return true;
      } catch (err) {
        const hr = extractHighRiskErrorReason(err);
        if (hr && !highRiskConfirmed) {
          setHighRiskReason(hr);
          return false;
        }
        setErrorMessage(wb.errorLabel(err));
        return false;
      } finally {
        setSubmitting(false);
      }
    },
    [
      decisionId,
      expectedFileHash,
      isShelved,
      onCompleted,
      onSettled,
      projectCardPath,
      projectName,
      readOnly,
      reportDate,
      reportKey,
      reportNodeId,
      setReceiptOverride,
      source,
      submitting,
      title,
    ],
  );

  return {
    submitting,
    highRiskReason,
    errorMessage,
    setHighRiskReason,
    setErrorMessage,
    clearFeedback,
    runInstruct,
  };
}
