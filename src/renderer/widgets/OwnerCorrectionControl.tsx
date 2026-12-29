import { useState } from "react";
import { toast } from "sonner";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import * as wb from "../store/workbenchStore";
import { Btn, cn } from "../ui";

type CorrectionResult = Awaited<ReturnType<RemoteKernelClient["evolutionOwnerCorrection"]>>;

export interface OwnerCorrectionControlProps {
  nodeId: string;
  sourceRef: string;
  decisionId?: string;
  disabled?: boolean;
  compact?: boolean;
  onCorrected?: (result: CorrectionResult) => void | Promise<void>;
}

export function correctionSourceRef(
  decisionId: string,
  locator?: { threadId?: string | null; itemId?: string | null },
  receipt?: { sourceThreadId?: string | null; sourceItemId?: string | null },
) {
  const threadId = locator?.threadId?.trim() || receipt?.sourceThreadId?.trim() || undefined;
  const receiptMatchesThread = !receipt?.sourceThreadId?.trim() || receipt.sourceThreadId.trim() === threadId;
  const itemId =
    locator?.itemId?.trim() ||
    (receiptMatchesThread ? receipt?.sourceItemId?.trim() : undefined) ||
    undefined;
  return threadId ? `thread:${threadId}${itemId ? "#" + itemId : ""}` : decisionId;
}

function correctionSummary(result: CorrectionResult) {
  const entries = result.affectedEvolutionIds.length;
  const facts = result.affectedFactIds.length;
  const status = entries || facts ? "已标为待重核" : "未找到关联记录，未作更改";
  return `${status}。进化条目 ${entries} 条，项目进展 ${facts} 条，已自动恢复待决通知 ${result.restoredNotificationIds.length} 条。`;
}

function previewLines(result: CorrectionResult) {
  const count = result.affectedEvolutionIds.length + result.affectedFactIds.length;
  const matching = result.recheckLines.filter(line => line.endsWith(result.reason));
  return (matching.length ? matching : result.recheckLines).slice(0, Math.min(3, count));
}

export function OwnerCorrectionControl(props: OwnerCorrectionControlProps) {
  return <CorrectionForm key={JSON.stringify([props.nodeId, props.sourceRef, props.decisionId ?? ""])} {...props} />;
}

function CorrectionForm({ nodeId, sourceRef, decisionId, disabled, compact, onCorrected }: OwnerCorrectionControlProps) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CorrectionResult>();
  const [error, setError] = useState("");
  const locked = busy || disabled || !sourceRef.trim();

  async function submit() {
    const correctionReason = reason.trim();
    if (locked || !correctionReason) return;
    setBusy(true);
    setError("");
    try {
      const cleanDecisionId = decisionId?.trim();
      const body = {
        sourceRef,
        correctionReason,
        ...(cleanDecisionId && cleanDecisionId !== sourceRef ? { decisionId: cleanDecisionId } : {}),
      };
      const res = await wb.governanceClient(nodeId).evolutionOwnerCorrection(body);
      setResult(res);
      setReason("");
      setOpen(false);
      toast.success(correctionSummary(res));
      window.dispatchEvent(new Event("syn:inbox-sync"));
      try {
        await onCorrected?.(res);
      } catch {
        setError("纠偏结果已返回，收件箱刷新失败，请手动刷新。");
      }
    } catch (err) {
      const status = (err as { status?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      setError(status === 403 || /403|仅本人/.test(String(err))
        ? "仅本人可在桌面端直连纠偏，请检查登录身份和机器是否只读。"
        : status === 400 ? "请检查来源和纠偏说明后重试。" : "纠偏未完成，请检查机器连接并刷新后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-2 text-xs leading-5 text-foreground [overflow-wrap:anywhere]"
      onClick={event => event.stopPropagation()}>
      <Btn size={compact ? "xs" : "sm"} variant="outline" data-testid="owner-correction-btn"
        aria-expanded={open} disabled={locked} onClick={() => {
          setOpen(!open);
          setReason("");
          setError("");
          setResult(undefined);
        }}>
        纠偏 / 标为待重核
      </Btn>
      {open && (
        <div className={cn("space-y-2 rounded-lg hairline bg-card", compact ? "p-2" : "p-3")}>
          <p>关联的项目进展和进化条目将标为「待重核」，误核销的待决通知会自动恢复。</p>
          <textarea required maxLength={600} rows={2} aria-label="纠偏说明" placeholder="简要说明哪里有误（必填）"
            data-testid="owner-correction-reason-input" value={reason} disabled={locked}
            onChange={event => setReason(event.target.value)}
            className="block w-full min-w-0 resize-y rounded-md hairline bg-background px-2 py-1.5 text-foreground focus:border-ring" />
          <div className="flex flex-wrap items-center gap-2">
            <Btn size="xs" variant="solid" data-testid="owner-correction-submit-btn"
              loading={busy} disabled={locked || !reason.trim()} onClick={() => void submit()}>确认纠偏</Btn>
            <Btn size="xs" disabled={busy} onClick={() => { setOpen(false); setReason(""); setError(""); }}>取消</Btn>
          </div>
        </div>
      )}
      {result && (
        <div role="status" data-testid="owner-correction-result" className="space-y-1 rounded-lg bg-secondary p-2">
          <p className="font-medium">{correctionSummary(result)}</p>
          {previewLines(result).map((line, index) =>
            <p key={index} className="text-muted-foreground">{line}</p>)}
        </div>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}
