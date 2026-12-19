import { useState } from "react";
import { ArrowLeft, CheckCircle2, FileCheck2, X } from "lucide-react";
import { toast } from "sonner";
import type { MorningDecisionReceipt } from "../../../shared/protocol";
import { buildFallbackMorningReceipt, useMorningSessionStore } from "../../store/morningSessionStore";
import * as wb from "../../store/workbenchStore";
import { Btn, Tag } from "../../ui";

export interface MorningReturnBarProps {
  view?: string;
  onReturnToMorning?: (reportNodeId: string) => void;
}

export function MorningReturnBar({ view, onReturnToMorning }: MorningReturnBarProps) {
  const returnContext = useMorningSessionStore((s) => s.returnContext);
  const activeMemoryTab = useMorningSessionStore((s) => s.activeMemoryTab);
  const triggerReturnToMorning = useMorningSessionStore((s) => s.triggerReturnToMorning);
  const clearReturnContext = useMorningSessionStore((s) => s.clearReturnContext);
  const setReceiptOverride = useMorningSessionStore((s) => s.setReceiptOverride);

  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState("");
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [settledLabel, setSettledLabel] = useState<string | null>(null);
  const [settledSeq, setSettledSeq] = useState<number>(0);

  if (!returnContext) return null;
  const visibleForView =
    !view || view === "chat" || view === "bots" || (view === "memory" && activeMemoryTab === "kb");
  if (!visibleForView) return null;

  const isCurrentSettled = settledSeq === returnContext.seq && settledLabel !== null;
  const reportKey = `${returnContext.reportNodeId}:${returnContext.reportDate}`;

  const handleReturn = () => {
    const ctx = triggerReturnToMorning();
    setRejectOpen(false);
    setRejectFeedback("");
    if (ctx) onReturnToMorning?.(ctx.reportNodeId);
  };

  const submitArtifactVerdict = async (kind: "accept_artifact" | "reject_artifact", decisionText: string) => {
    if (busy || !decisionText.trim()) return;
    setBusy(kind === "accept_artifact" ? "accept" : "reject");
    try {
      const targetNode = returnContext.reportNodeId || returnContext.targetNodeId || "";
      const result = await wb.decideMorningItem(targetNode, {
        source: "companion",
        reportDate: returnContext.reportDate,
        decisionId: returnContext.decisionId,
        overviewDecisionId: returnContext.overviewDecisionId,
        kind,
        decision: decisionText.trim(),
        userVerbatim: decisionText.trim(),
        reason: kind === "reject_artifact" ? decisionText.trim() : undefined,
        artifactRelPath: returnContext.artifactRelPath,
        artifactVersion: returnContext.artifactVersion,
        projectName: returnContext.projectName,
        projectCardPath: returnContext.projectCardPath ?? undefined,
        targetNodeId: returnContext.targetNodeId,
        targetThreadId: returnContext.targetThreadId,
        targetItemId: returnContext.targetItemId,
      });
      if (result.kbSync?.status === "failed") {
        toast.error(`未写入远端知识主本（本机没有改动）：${result.kbSync.detail ?? "同步失败"}`);
        return;
      }
      const receipt: MorningDecisionReceipt =
        result.decisionReceipt ??
        buildFallbackMorningReceipt({
          decisionId: returnContext.decisionId ?? result.decisionId,
          overviewDecisionId: returnContext.overviewDecisionId,
          kind,
          decisionText: decisionText.trim(),
          userVerbatim: decisionText.trim(),
          artifactRelPath: returnContext.artifactRelPath,
          artifactVersion: returnContext.artifactVersion,
          projectName: returnContext.projectName,
          projectCardPath: returnContext.projectCardPath ?? undefined,
          sourceNodeId: returnContext.targetNodeId,
          sourceThreadId: returnContext.targetThreadId,
          sourceItemId: returnContext.targetItemId,
          writtenTo: result.writtenTo,
          fallbackReason: result.fallbackReason,
          changeId: result.changeId,
        });
      if (returnContext.decisionId) {
        setReceiptOverride(reportKey, returnContext.decisionId, receipt);
      }
      wb.useWorkbench.setState((s) => ({ memoryVersion: s.memoryVersion + 1 }));
      window.dispatchEvent(new Event("syn:inbox-sync"));
      if (result.alreadyDecided) {
        toast.info("该项已在其他入口处理，已同步最新结果");
      } else {
        toast.success(kind === "accept_artifact" ? "已验收通过" : "已退回修改");
      }
      setSettledSeq(returnContext.seq);
      setSettledLabel(receipt.decisionText);
      setRejectOpen(false);
      setRejectFeedback("");
    } catch (e) {
      toast.error(wb.errorLabel(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-testid="morning-return-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-secondary/65 px-4 py-2 text-xs text-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Btn
          size="xs"
          variant="outline"
          data-testid="morning-return-btn"
          onClick={handleReturn}
        >
          <ArrowLeft className="size-3" aria-hidden />
          返回晨报
        </Btn>
        <span className="truncate font-medium">
          来自晨报 · {returnContext.projectName}：{returnContext.title}
        </span>
        {returnContext.subsequentChangesSummary && (
          <span data-testid="morning-subsequent-changes-note">
            <Tag className="border border-warn/30 bg-warn/12 text-warn">
              提问后后续变化：{returnContext.subsequentChangesSummary}
            </Tag>
          </span>
        )}
        {returnContext.targetKind === "inspect_artifact" && (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {returnContext.artifactVersion && (
              <span
                data-testid="morning-return-artifact-version"
                className="inline-block min-w-0 max-w-full rounded-md bg-card px-1.5 py-0.5 text-left text-[10.5px] leading-relaxed whitespace-normal break-all text-foreground"
              >
                <FileCheck2 className="mr-1 inline size-3 align-[-2px]" aria-hidden />
                核对版本：{returnContext.artifactVersion}（预览打开当前工作区文件）
              </span>
            )}
            {returnContext.artifactComparisonNote && (
              <span
                data-testid="morning-return-artifact-comparison"
                className="text-[11px] text-muted-foreground"
              >
                对照说明：{returnContext.artifactComparisonNote}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {returnContext.targetKind === "inspect_artifact" && (
          isCurrentSettled ? (
            <Tag className="bg-ok/15 text-ok">
              <CheckCircle2 className="mr-1 size-3" aria-hidden />
              已处理：{settledLabel}
            </Tag>
          ) : (
            <>
              <Btn
                size="xs"
                variant="solid"
                data-testid="morning-return-accept-btn"
                loading={busy === "accept"}
                disabled={busy !== null}
                onClick={() =>
                  void submitArtifactVerdict(
                    "accept_artifact",
                    `验收通过${returnContext.artifactVersion ? `（${returnContext.artifactVersion}）` : ""}`,
                  )
                }
              >
                验收通过
              </Btn>
              {!rejectOpen ? (
                <Btn
                  size="xs"
                  variant="outline"
                  data-testid="morning-return-reject-btn"
                  disabled={busy !== null}
                  onClick={() => setRejectOpen(true)}
                >
                  退回修改
                </Btn>
              ) : (
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    void submitArtifactVerdict("reject_artifact", rejectFeedback);
                  }}
                >
                  <input
                    autoFocus
                    aria-label="退回修改意见"
                    data-testid="morning-return-reject-input"
                    value={rejectFeedback}
                    disabled={busy !== null}
                    placeholder="填写退回修改意见…"
                    onChange={(ev) => setRejectFeedback(ev.target.value)}
                    className="w-44 rounded-md hairline bg-background px-2 py-1 text-xs outline-none focus:border-ring"
                  />
                  <Btn
                    type="submit"
                    size="xs"
                    variant="danger"
                    data-testid="morning-return-reject-submit"
                    loading={busy === "reject"}
                    disabled={!rejectFeedback.trim() || busy !== null}
                  >
                    确认退回
                  </Btn>
                  <Btn
                    size="xs"
                    disabled={busy !== null}
                    onClick={() => {
                      setRejectOpen(false);
                      setRejectFeedback("");
                    }}
                  >
                    取消
                  </Btn>
                </form>
              )}
            </>
          )
        )}
        <button
          type="button"
          aria-label="收起晨报返回条"
          data-testid="morning-return-dismiss"
          onClick={() => {
            setRejectOpen(false);
            clearReturnContext();
          }}
          className="grid size-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
    </div>
  );
}
