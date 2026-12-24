import { useState } from "react";
import type { LedgerItem, MorningAcceptanceBinding } from "../../../../shared/protocol";
import type { UnifiedInboxItem } from "../../../store/unifiedInbox";
import * as wb from "../../../store/workbenchStore";
import { Btn, Card, Tag } from "../../../ui";
import { shortInboxTitle, type RunDetail } from "./inboxHelpers";
import { stripInlineMarkdown } from "./InboxQueueStrip";

export function InboxAcceptanceDetail({
  item, ledgerItem, morningAcceptance, run, busy, openOverview, onHandled,
}: {
  item: UnifiedInboxItem;
  ledgerItem: LedgerItem;
  morningAcceptance?: MorningAcceptanceBinding;
  run: RunDetail;
  busy?: string;
  openOverview: () => void;
  onHandled: (item: UnifiedInboxItem, message: string, opts?: { undoable?: boolean; auditId?: string }) => void;
}) {
  const [note, setNote] = useState("");
  const [feedback, setFeedback] = useState("");
  const [actionError, setActionError] = useState("");
  const evidence = ledgerItem.deliveryEvidence;

  async function submit(kind: "accept" | "reject") {
    setActionError("");
    const feedbackText = feedback.trim();
    const response = await wb.decideMorningItem(
      item.nodeId,
      morningAcceptance
        ? {
            source: "companion",
            decisionId: morningAcceptance.decisionId,
            reportDate: morningAcceptance.reportDate,
            artifactVersion: morningAcceptance.artifactVersion,
            kind: kind === "accept" ? "accept_artifact" : "reject_artifact",
            decision: kind === "accept"
              ? `验收通过${note.trim() ? `：${note.trim()}` : ""}`
              : `驳回：${feedbackText}`,
          }
        : {
            source: "overview_md",
            decisionId: ledgerItem.itemId,
            projectName: ledgerItem.projectName,
            kind: kind === "accept" ? "accept_artifact" : "reject_artifact",
            decision: kind === "accept"
              ? `验收通过${note.trim() ? `：${note.trim()}` : ""}`
              : `驳回：${feedbackText}`,
            ...(evidence.artifacts[0] ? { artifactRelPath: evidence.artifacts[0] } : {}),
            ...(kind === "reject" && feedbackText ? { reason: feedbackText } : {}),
            ...(evidence.dispatchedThreadId ? { targetThreadId: evidence.dispatchedThreadId } : {}),
          },
    );
    const result = response && "decisionId" in response ? response : undefined;
    const delivery = result?.decisionReceipt?.threadDelivery;
    const returnFailed = Boolean(
      morningAcceptance && delivery && !delivery.delivered &&
      (delivery.attempted || (delivery.skippedReason && delivery.skippedReason !== "no_thread")),
    );
    if (result?.kbSync?.status === "failed" || returnFailed) {
      setActionError(
        result?.kbSync?.status === "failed"
          ? `知识库同步失败：${result.kbSync.detail ?? "请重试"}`
          : "决定已记录，回传失败。请在晨报原卡上重试回传。",
      );
      return response;
    }
    const message = result?.alreadyDecided
      ? "该成品已在晨报处理，结果已同步"
      : kind === "accept"
        ? `已验收通过：${shortInboxTitle(item.title)}`
        : `已驳回：${shortInboxTitle(item.title)}`;
    onHandled(item, message, {
      undoable: !result?.alreadyDecided && Boolean(result?.auditId),
      auditId: result?.auditId,
    });
    return response;
  }

  return (
    <Card className="space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="num">#{ledgerItem.number}</span>
        <span>{ledgerItem.projectName}</span>
        <Tag>待验收</Tag>
      </div>
      {ledgerItem.detail.trim() !== ledgerItem.title.trim() && (
        <p className="whitespace-pre-wrap text-xs leading-5 text-muted-foreground">{stripInlineMarkdown(ledgerItem.detail)}</p>
      )}
      {ledgerItem.decisionBasis?.summary && (
        <p className="rounded-md bg-sidebar/60 px-2.5 py-1 text-xs">已定：{ledgerItem.decisionBasis.summary}</p>
      )}
      <div className="space-y-1 text-xs text-muted-foreground">
        {evidence.claimedSummary && <p>完成说明：{evidence.claimedSummary}</p>}
        {evidence.artifacts.map((artifact) => <p key={artifact} className="break-all">产物：{artifact}</p>)}
      </div>
      {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}
      <div className="space-y-2">
        <input
          className="field w-full"
          aria-label="验收备注"
          placeholder="验收备注（可选）"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <div className="flex flex-wrap gap-2">
          <Btn
            variant="solid"
            loading={busy === "accept"}
            onClick={() => void run("accept", () => submit("accept"), { reload: false, kbSyncToast: true })}
          >
            验收通过
          </Btn>
          <input
            className="field min-w-0 flex-1"
            aria-label="驳回意见"
            placeholder="驳回意见"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
          />
          <Btn
            variant="danger"
            loading={busy === "reject"}
            disabled={!feedback.trim()}
            onClick={() => void run("reject", () => submit("reject"), { reload: false, kbSyncToast: true })}
          >
            驳回
          </Btn>
        </div>
      </div>
      <div className="flex justify-end">
        <Btn size="xs" variant="outline" onClick={openOverview}>打开完整详情</Btn>
      </div>
    </Card>
  );
}
