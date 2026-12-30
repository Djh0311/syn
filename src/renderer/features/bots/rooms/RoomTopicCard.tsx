import { useRef, useState } from "react";
import { Check, CheckCheck, ChevronDown, FolderOutput, MessageSquareQuote, Quote, RotateCcw, Scale, Sparkles, Square, Users } from "lucide-react";
import {
  ROOM_CANCELLED_MESSAGE,
  ROOM_ERROR_CATEGORY_LABELS,
  ROOM_SEAT_STOPPED_MESSAGE,
  type ActiveRoomMemberStream,
  type RoomApprovalRecord,
  type RoomConclusionExportReceipt,
  type RoomDispatchStatus,
  type RoomErrorCategory,
  type RoomMember,
  type RoomMessage,
  type StewardFollowUpChip,
  type StewardStructuredSummary,
} from "../../../../shared/contracts/rooms";
import { formatRelativeTime } from "../../../../shared/format";
import type { AcpEntryDescriptor } from "../../../../shared/protocol";
import type { RoomLayoutMode } from "../../../store/roomsClient";
import { ThreadBrandIcon } from "../../../widgets/BrandIcons";
import MarkdownBody from "../../../widgets/ChatCore/MarkdownBody";
import { Btn, Tag, cn, formatTime, useDismiss } from "../../../ui";
import { roomModelEffort, formatEffortLabel, formatRoomLatency, resolveEntryLabel, shortModelLabel, type RoomRoundGroup } from "./RoomGroupAvatar";

interface DisplayReplyItem {
  replyKey: string;
  memberId: string;
  memberLabel: string;
  entryId: string;
  modelId?: string;
  effort?: string;
  account?: string | null;
  content: string;
  streaming: boolean;
  masked: boolean;
  phase?: ActiveRoomMemberStream["phase"];
  status: "ok" | "error";
  error?: string;
  errorCategory?: RoomErrorCategory;
  latencyMs?: number;
  message?: RoomMessage;
}

interface RoomTopicCardProps {
  round: RoomRoundGroup;
  topicIndex: number;
  layoutMode: RoomLayoutMode;
  members: readonly RoomMember[];
  memberById: ReadonlyMap<string, RoomMember>;
  entriesById: ReadonlyMap<string, AcpEntryDescriptor>;
  activeStreamsForRound: readonly ActiveRoomMemberStream[];
  isUnrevealedBlind?: boolean;
  stewardEnabled?: boolean;
  highlighted?: boolean;
  approvalForRound?: RoomApprovalRecord;
  exportsForRound?: readonly RoomConclusionExportReceipt[];
  archived: boolean;
  submitting: boolean;
  canStartRound?: boolean;
  judgingRound: string | null;
  quotedMessageIds: readonly string[];
  quotedRoundId: string | null;
  allMessagesById: ReadonlyMap<string, RoomMessage>;
  allRoundIndexById: ReadonlyMap<string, number>;
  onFocusMemberConfig: (memberId: string) => void;
  onToggleQuoteMessage: (msg: RoomMessage) => void;
  onQuoteRound: (roundId: string, targetMemberId?: string) => void;
  onControlRound: (roundId: string, action: "retry" | "cancel") => void;
  onRunJudge: (roundId: string, judgeMemberId: string) => void;
  onStopSeat?: (roundId: string, memberId: string) => void;
  onSummarizeReady?: (roundId: string, opts?: { partial?: boolean; stewardMemberId?: string }) => void;
  onRetrySeat?: (roundId: string, memberId: string) => void;
  onApproveConclusion?: (roundId: string, summary?: { messageId: string; summaryHash?: string }) => void;
  onOpenExportModal?: (
    roundId: string,
    steward?: StewardStructuredSummary,
    fallbackText?: string,
    summaryMeta?: { messageId?: string; summaryHash?: string },
  ) => void;
  onPickFollowUpChip?: (roundId: string, chip: StewardFollowUpChip) => void;
  onOpenDispatchedThread?: (threadId: string) => void;
  onRetryDispatch?: (receipt: RoomConclusionExportReceipt) => void;
}

export function resolveExportDispatchDisplay(rec: RoomConclusionExportReceipt): {
  status: RoomDispatchStatus;
  label: string;
  toneClass: string;
} {
  const status: RoomDispatchStatus =
    rec.dispatchStatus ??
    (rec.mode === "dispatch_supervisor"
      ? rec.dispatchedThreadId
        ? "accepted"
        : "unverified"
      : "not_dispatched");
  if (status === "running") return { status, label: "执行中", toneClass: "bg-primary/12 text-primary" };
  if (status === "completed") return { status, label: "已完成", toneClass: "bg-ok/12 text-ok" };
  if (status === "accepted") return { status, label: "已派发主管", toneClass: "bg-ok/12 text-ok" };
  if (status === "queued") return { status, label: "排队待受理", toneClass: "bg-primary/12 text-primary" };
  if (status === "failed") return { status, label: "派发失败", toneClass: "bg-destructive/12 text-destructive" };
  if (status === "unverified") return { status, label: "待核实", toneClass: "bg-warn/15 text-warn" };
  return { status, label: "已保存（未派发）", toneClass: "" };
}

const gridColsClass = () => "grid-cols-[repeat(auto-fit,minmax(220px,1fr))]";

function resolveErrorCategory(error?: string, errorCategory?: RoomErrorCategory): RoomErrorCategory {
  if (errorCategory) return errorCategory;
  if (error === ROOM_CANCELLED_MESSAGE || error === ROOM_SEAT_STOPPED_MESSAGE) return "cancelled";
  return "unknown";
}

function maskSeatAccount(raw?: string | null): string {
  const clean = raw?.trim();
  if (!clean) return "";
  const at = clean.indexOf("@");
  if (at > 0) {
    const local = clean.slice(0, at);
    const domain = clean.slice(at);
    return local.length <= 2 ? `${local[0]}***${domain}` : `${local.slice(0, 2)}***${local.slice(-1)}${domain}`;
  }
  return clean.length > 16 ? `${clean.slice(0, 4)}***${clean.slice(-3)}` : clean;
}

function SeatAccountTag({ roundId, memberId, account }: { roundId: string; memberId: string; account?: string | null }) {
  const masked = maskSeatAccount(account);
  if (!masked) return null;
  return (
    <span data-testid={`seat-account-tag-${roundId}-${memberId}`}>
      <Tag className="text-[10px]">{masked}</Tag>
    </span>
  );
}

function ReplyContent({
  memberId, content, streaming, masked, status, error,
}: {
  memberId: string; content: string; streaming: boolean; masked: boolean; status: "ok" | "error"; error?: string;
}) {
  if (status === "error" && (error === ROOM_CANCELLED_MESSAGE || error === ROOM_SEAT_STOPPED_MESSAGE)) {
    return <span className="text-xs text-muted-foreground">{error}</span>;
  }
  if (status === "error") {
    return (
      <div className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
        {error ?? (content || "成员执行失败")}
      </div>
    );
  }
  if (masked) {
    return (
      <span data-testid={`blind-masked-${memberId}`} className="text-xs italic text-muted-foreground">
        {streaming ? "独立作答中…（盲评全员交卷后统一揭晓）" : "已交卷 · 待全员揭晓"}
      </span>
    );
  }
  if (streaming && !content) return <span className="text-xs italic text-muted-foreground">正在思考…</span>;
  return <MarkdownBody text={content} isStreaming={streaming} allowRemoteImages />;
}

function ReplyStatus({ roundId, memberId, streaming, masked, status, latencyMs, error, errorCategory }: DisplayReplyItem & { roundId: string }) {
  const latency = formatRoomLatency(latencyMs);
  if (streaming) {
    return (
      <span className="inline-flex items-center gap-1.5 text-ok">
        <span className="size-1.5 animate-pulse rounded-full bg-ok" />
        实时输出中…
      </span>
    );
  }
  if (masked && status === "ok") {
    return <Tag className="bg-secondary text-muted-foreground">已交卷 · 待全员揭晓</Tag>;
  }
  if (status === "error") {
    const cat = resolveErrorCategory(error, errorCategory);
    return (
      <span data-testid={`seat-error-cat-${roundId}-${memberId}`}>
        <Tag className="bg-destructive/12 text-destructive">
          {ROOM_ERROR_CATEGORY_LABELS[cat]}
        </Tag>
      </span>
    );
  }
  return latency ? <span className="num">{latency}</span> : null;
}

function StewardSectionBlock({ title, items, tone }: { title: string; items: readonly string[]; tone?: "ok" | "warn" | "muted" }) {
  if (items.length === 0) return null;
  const titleCls = tone === "ok" ? "text-ok" : tone === "warn" ? "text-warn" : "text-muted-foreground";
  return (
    <div className="space-y-1">
      <div className={cn("text-[11px] font-semibold", titleCls)}>{title}</div>
      <ul className="list-disc space-y-0.5 pl-4 text-[12px] leading-relaxed text-foreground">
        {items.map((item, idx) => (
          <li key={idx}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function RoomTopicCard({
  round, topicIndex, layoutMode, members, memberById, entriesById, activeStreamsForRound,
  isUnrevealedBlind = false, stewardEnabled: _stewardEnabled = false, highlighted = false, approvalForRound, exportsForRound = [],
  archived, submitting, canStartRound = true, judgingRound, quotedMessageIds, quotedRoundId,
  allMessagesById, allRoundIndexById,
  onFocusMemberConfig, onToggleQuoteMessage, onQuoteRound, onRunJudge, onControlRound,
  onStopSeat, onSummarizeReady, onRetrySeat, onApproveConclusion, onOpenExportModal,
  onPickFollowUpChip, onOpenDispatchedThread, onRetryDispatch,
}: RoomTopicCardProps) {
  const [quoteMenuOpen, setQuoteMenuOpen] = useState(false);
  const quoteMenuRef = useRef<HTMLDivElement>(null);
  useDismiss(quoteMenuOpen, () => setQuoteMenuOpen(false), [quoteMenuRef]);

  const latest = new Map((round.mode === "blind" ? round.answers : round.mentions).map((m) => [m.memberId ?? m.messageId, m]));
  const streamingReplies = activeStreamsForRound.filter(
    (s) => s.kind !== "judge_summary" && s.kind !== "steward_summary" && latest.get(s.memberId)?.status !== "ok",
  );
  for (const stream of streamingReplies) latest.delete(stream.memberId);
  const settledReplies = [...latest.values()];

  const successful = settledReplies.filter((m) => m.status === "ok" && (m.content.trim() || (isUnrevealedBlind && m.kind === "blind_answer"))).length;
  const maskedDoneStreams = streamingReplies.filter((s) => s.phase === "done").length;
  const answeredCount = successful + maskedDoneStreams;
  const runningSeatsCount = streamingReplies.filter((s) => s.phase === "started" || s.phase === "delta").length;
  const cancelled = settledReplies.filter((m) => m.status === "error" && m.error === ROOM_CANCELLED_MESSAGE).length;
  const stopped = settledReplies.filter((m) => m.status === "error" && m.error === ROOM_SEAT_STOPPED_MESSAGE).length;
  const failed = settledReplies.length - successful - cancelled - stopped;
  const canRetry = settledReplies.some((m) => {
    const member = m.memberId && memberById.get(m.memberId);
    return m.status === "error" && member && member.enabled !== false;
  });
  const retryableSeatBusy = settledReplies.some(
    (m) =>
      m.status === "error" &&
      Boolean(m.memberId) &&
      activeStreamsForRound.some(
        (s) => s.memberId === m.memberId && (s.phase === "started" || s.phase === "delta"),
      ),
  );
  const expected = Math.max(latest.size + streamingReplies.length, round.user?.targetMemberIds?.length ?? 0);
  const streamingSummary = activeStreamsForRound.find((s) => s.kind === "steward_summary" || s.kind === "judge_summary");
  const summaryMsgs = [...(round.stewards ?? []), ...round.judges];
  const hasAnySummary = summaryMsgs.some((j) => j.status === "ok");
  const hasLateArrival =
    settledReplies.some((m) => m.lateArrival) ||
    summaryMsgs.some((s) => Boolean(s.steward?.lateUpdatedFromSeats?.length));

  const resolveLiveMemberLabel = (memberId?: string, snapshotLabel?: string) =>
    (memberId ? memberById.get(memberId)?.label : undefined) ?? snapshotLabel ?? (memberId === "__steward__" ? "AI 大管家" : memberId) ?? "成员";

  const displayReplies: DisplayReplyItem[] = [
    ...settledReplies.map((msg) => ({
      replyKey: msg.messageId,
      memberId: msg.memberId ?? msg.messageId,
      memberLabel: resolveLiveMemberLabel(msg.memberId, msg.memberLabel),
      entryId: msg.entryId ?? "",
      modelId: msg.modelId,
      effort: msg.effort,
      account: msg.account,
      content: msg.content,
      streaming: false,
      masked: Boolean(isUnrevealedBlind && msg.kind === "blind_answer" && msg.status === "ok"),
      status: msg.status,
      error: msg.error,
      errorCategory: msg.errorCategory,
      latencyMs: msg.latencyMs,
      message: msg,
    })),
    ...streamingReplies.map((s) => ({
      replyKey: `stream-${s.roundId}-${s.memberId}`,
      memberId: s.memberId,
      memberLabel: resolveLiveMemberLabel(s.memberId, s.memberLabel),
      entryId: s.entryId,
      modelId: s.modelId,
      effort: s.effort,
      account: s.account,
      content: s.content,
      streaming: s.phase === "started" || s.phase === "delta",
      masked: Boolean(s.masked || (isUnrevealedBlind && round.mode === "blind")),
      phase: s.phase,
      status: (s.phase === "error" ? "error" : "ok") as "ok" | "error",
      error: s.error,
      errorCategory: s.errorCategory,
      latencyMs: s.latencyMs,
    })),
  ];

  const allDone = runningSeatsCount === 0 && !streamingSummary;
  const isRoundQuoted = quotedRoundId === round.roundId;
  const userQuotedRound = round.user?.quotedRoundId;
  const userQuotedMsgs = (round.user?.quotedMessageIds ?? []).map((id) => allMessagesById.get(id)).filter((m): m is RoomMessage => Boolean(m));

  const renderQuoteBtn = (msg?: RoomMessage, masked?: boolean) => {
    if (!msg || masked || msg.status !== "ok" || !msg.content.trim()) return null;
    const isQuoted = quotedMessageIds.includes(msg.messageId);
    return (
      <button
        type="button" data-testid={`quote-msg-btn-${msg.messageId}`} onClick={() => onToggleQuoteMessage(msg)}
        className={cn(
          "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] transition-opacity",
          isQuoted ? "border-primary/40 bg-primary/10 text-foreground opacity-100" : "border-border bg-card/95 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100",
        )}
      >
        {isQuoted ? <Check size={10} /> : <Quote size={10} />}
        {isQuoted ? "已引用" : "引用此条回复"}
      </button>
    );
  };

  const renderSeatActions = (rep: DisplayReplyItem) => (
    <>
      {rep.streaming && !archived && !round.roundId.startsWith("rnd_opt_") && onStopSeat && (
        <button
          type="button"
          data-testid={`stop-seat-btn-${round.roundId}-${rep.memberId}`}
          onClick={() => onStopSeat(round.roundId, rep.memberId)}
          className="inline-flex items-center gap-1 rounded-md border border-destructive/35 bg-destructive/8 px-1.5 py-0.5 text-[10.5px] font-medium text-destructive hover:bg-destructive/15"
        >
          <Square size={9} />
          停掉这一席
        </button>
      )}
      {rep.status === "error" && !rep.streaming && !archived && onRetrySeat && (
        <button
          type="button"
          disabled={submitting}
          data-testid={`retry-seat-btn-${round.roundId}-${rep.memberId}`}
          onClick={() => onRetrySeat(round.roundId, rep.memberId)}
          className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary hover:bg-primary/15 disabled:opacity-50"
        >
          <RotateCcw size={10} />
          原位补答
        </button>
      )}
    </>
  );

  const latestSteward = summaryMsgs.filter((m) => m.status === "ok").at(-1);

  return (
    <article
      data-testid={`topic-card-${round.roundId}`}
      className={cn(
        "overflow-hidden rounded-2xl border bg-card shadow-xs transition-shadow",
        highlighted ? "border-primary ring-2 ring-primary/30" : "border-border",
      )}
    >
      <header className="border-b border-border bg-secondary/45 px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            {(userQuotedRound || userQuotedMsgs.length > 0) && (
              <div data-testid={`round-quote-provenance-${round.roundId}`} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1 rounded-md bg-card px-1.5 py-0.5 text-muted-foreground ring-1 ring-border">
                  <MessageSquareQuote size={11} />
                  {userQuotedRound ? `引用话题 #${allRoundIndexById.get(userQuotedRound) ?? userQuotedRound}` : "引用回复"}
                </span>
                {userQuotedMsgs.map((qm) => (
                  <span key={qm.messageId} title={qm.content} className="inline-flex max-w-[240px] items-center gap-1 truncate rounded-md bg-card/80 px-1.5 py-0.5 text-muted-foreground ring-1 ring-border">
                    <ThreadBrandIcon entryId={qm.entryId ?? ""} modelId={qm.modelId} className="size-3 shrink-0" />
                    <span className="font-medium text-foreground/85">{resolveLiveMemberLabel(qm.memberId, qm.memberLabel)}:</span>
                    <span className="truncate">{qm.content.replace(/\s+/g, " ").slice(0, 36)}</span>
                  </span>
                ))}
              </div>
            )}
            <p className="min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[13.5px] font-semibold leading-relaxed text-foreground">{round.user?.content ?? ""}</p>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground/80">话题 #{topicIndex}</span>
              <Tag className="bg-card/85">{round.mode === "blind" ? "并行盲评" : "@追问"}</Tag>
              {(round.user?.targetMemberIds ?? []).map((id) => <Tag key={id}>@{memberById.get(id)?.label ?? id}</Tag>)}
              <span title={formatTime(round.createdAt)}>{formatRelativeTime(round.createdAt)} · {answeredCount} 人作答</span>
              {hasLateArrival && (
                <span data-testid={`late-arrival-badge-${round.roundId}`}>
                  <Tag className="bg-ok/12 text-ok">慢席已补齐并更新总结</Tag>
                </span>
              )}
            </div>
          </div>

          {!archived && successful > 0 && !isUnrevealedBlind && (
            <div ref={quoteMenuRef} className="relative shrink-0">
              <button
                type="button" data-testid={`quote-round-btn-${round.roundId}`} aria-expanded={quoteMenuOpen} aria-haspopup="menu"
                onClick={() => setQuoteMenuOpen((v) => !v)}
                className={cn("inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors", isRoundQuoted ? "border-primary/45 bg-primary/10 text-foreground" : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground")}
              >
                <MessageSquareQuote size={12} />
                <span>{isRoundQuoted ? "已引用整卡" : "引用整张话题卡"}</span>
                <ChevronDown size={11} />
              </button>
              {quoteMenuOpen && (
                <div role="menu" aria-label="引用整张话题卡" className="absolute right-0 top-full z-20 mt-1 w-56 rounded-xl border border-border bg-popover p-1 shadow-xl">
                  <button type="button" role="menuitem" onClick={() => { onQuoteRound(round.roundId); setQuoteMenuOpen(false); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-accent">
                    <Users size={13} className="shrink-0 text-muted-foreground" /><span>交给全组继续讨论</span>
                  </button>
                  <div className="my-1 border-t border-border px-2 pt-1 text-[10px] font-medium text-muted-foreground">交给某 1 位 AI 深挖</div>
                  {members.map((m) => (
                    <button key={m.memberId} type="button" role="menuitem" onClick={() => { onQuoteRound(round.roundId, m.memberId); setQuoteMenuOpen(false); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-accent">
                      <ThreadBrandIcon entryId={m.entryId} modelId={m.modelId} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{m.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      <div
        data-testid={layoutMode === "chat" ? `topic-body-chat-${round.roundId}` : `topic-body-grid-${round.roundId}`}
        className={layoutMode === "chat" ? "flex flex-col gap-3.5 p-4" : cn("grid gap-2.5 p-4", gridColsClass())}
      >
        {displayReplies.map((rep) => {
          const entryObj = entriesById.get(rep.entryId);
          const effortLabel = formatEffortLabel(roomModelEffort(entryObj, rep.modelId, rep.effort));
          const chipLabel = `${resolveEntryLabel(entriesById, rep.entryId)} · ${shortModelLabel(entryObj, rep.modelId)} · ${effortLabel}`;
          if (layoutMode === "grid") {
            return (
              <div key={rep.replyKey} data-testid={`room-grid-tile-${rep.memberId}`} className="group/msg flex min-w-0 flex-col rounded-xl border border-border bg-sidebar p-3">
                <div className="mb-2 flex flex-col gap-1.5">
                  <div className="flex items-start gap-1.5 text-xs">
                    <button type="button" title={`配置 ${rep.memberLabel}`} onClick={() => onFocusMemberConfig(rep.memberId)} className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-border bg-card hover:bg-accent">
                      <ThreadBrandIcon entryId={rep.entryId} modelId={rep.modelId} className="size-3.5" />
                    </button>
                    <button type="button" onClick={() => onFocusMemberConfig(rep.memberId)} className="min-w-0 flex-1 break-words text-left font-semibold leading-snug text-foreground hover:underline">
                      {rep.memberLabel}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate">{shortModelLabel(entryObj, rep.modelId)} · {effortLabel}</span>
                      <SeatAccountTag roundId={round.roundId} memberId={rep.memberId} account={rep.account} />
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {renderQuoteBtn(rep.message, rep.masked)}
                      {renderSeatActions(rep)}
                      <ReplyStatus {...rep} roundId={round.roundId} />
                    </div>
                  </div>
                </div>
                <div className="text-[12.5px] leading-relaxed text-foreground">
                  <ReplyContent memberId={rep.memberId} content={rep.content} streaming={rep.streaming} masked={rep.masked} status={rep.status} error={rep.error} />
                </div>
              </div>
            );
          }
          return (
            <div key={rep.replyKey} data-testid={`room-reply-${rep.memberId}`} className="group/msg flex items-start gap-2.5">
              <button type="button" title={`配置 ${rep.memberLabel}`} onClick={() => onFocusMemberConfig(rep.memberId)} className="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-secondary transition-colors hover:bg-accent">
                <ThreadBrandIcon entryId={rep.entryId} modelId={rep.modelId} className="size-4" />
              </button>
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11.5px]">
                  <button type="button" onClick={() => onFocusMemberConfig(rep.memberId)} className="font-semibold text-foreground hover:underline">{rep.memberLabel}</button>
                  <button type="button" onClick={() => onFocusMemberConfig(rep.memberId)} className="rounded-md bg-secondary px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground">{chipLabel}</button>
                  <SeatAccountTag roundId={round.roundId} memberId={rep.memberId} account={rep.account} />
                  <div className="ml-auto flex flex-wrap items-center gap-2 text-[10.5px] text-muted-foreground">
                    {renderQuoteBtn(rep.message, rep.masked)}
                    {renderSeatActions(rep)}
                    <ReplyStatus {...rep} roundId={round.roundId} />
                  </div>
                </div>
                <div className="rounded-[4px_12px_12px_12px] border border-border bg-sidebar px-3.5 py-2.5 text-[13px] leading-relaxed text-foreground">
                  <ReplyContent memberId={rep.memberId} content={rep.content} streaming={rep.streaming} masked={rep.masked} status={rep.status} error={rep.error} />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {summaryMsgs.map((summary) => {
        const latency = formatRoomLatency(summary.latencyMs);
        const label = resolveLiveMemberLabel(summary.memberId, summary.memberLabel);
        const isSteward = summary.kind === "steward_summary";
        const s = summary.steward;
        const hasStructured = Boolean(s && (s.consensus.length || s.divergences.length || s.pendingDecisions.length || s.suggestions.length));
        return (
          <div
            key={summary.messageId}
            data-testid={isSteward ? `steward-card-${summary.roundId}` : `judge-card-${summary.roundId}`}
            className={cn("mx-4 mb-3.5 space-y-2.5 rounded-xl border px-3.5 py-3 text-[12.5px] leading-relaxed", summary.status === "ok" ? "border-ok/35 bg-ok/8" : "border-border")}
          >
            <div className="flex flex-wrap items-center gap-2">
              <ThreadBrandIcon entryId={summary.entryId ?? ""} modelId={summary.modelId} className="size-3.5 shrink-0" />
              {isSteward ? <Sparkles size={13} className="shrink-0 text-ok" /> : <Scale size={13} className={cn("shrink-0", summary.status === "ok" && "text-ok")} />}
              <span className="text-xs font-semibold text-foreground">
                {isSteward ? label : `裁判综合 · ${label}`}
              </span>
              {summary.modelId && <Tag className="max-w-[150px] truncate text-[10px]">{shortModelLabel(entriesById.get(summary.entryId ?? ""), summary.modelId)}</Tag>}
              {summary.effort && <Tag className="text-[10px]">{formatEffortLabel(summary.effort)}</Tag>}
              {s?.isPartial && <Tag className="bg-warn/12 text-warn text-[10px]">部分席位先行总结</Tag>}
              {Boolean(s?.lateUpdatedFromSeats?.length) && <Tag className="bg-ok/12 text-ok text-[10px]">慢席已补齐并更新总结</Tag>}
              {latency && <span className="num ml-auto text-[10.5px] text-muted-foreground">{latency}</span>}
            </div>

            {hasStructured && s ? (
              <div className="space-y-2">
                <StewardSectionBlock title="共识" items={s.consensus} tone="ok" />
                <StewardSectionBlock title="分歧（保留少数派）" items={s.divergences} tone="warn" />
                <StewardSectionBlock title="待拍板" items={s.pendingDecisions} />
                <StewardSectionBlock title="仅建议" items={s.suggestions} tone="muted" />
              </div>
            ) : (
              <ReplyContent memberId={summary.memberId ?? "steward"} content={summary.content} streaming={false} masked={false} status={summary.status} error={summary.error} />
            )}

            {!archived && s && s.suggestedFollowUps.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {s.suggestedFollowUps.map((chip, idx) => (
                  <button
                    key={`${chip.label}-${idx}`}
                    type="button"
                    data-testid={`steward-followup-chip-${round.roundId}-${idx}`}
                    onClick={() => onPickFollowUpChip?.(round.roundId, chip)}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] text-foreground hover:bg-accent"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}

            {!archived && !isUnrevealedBlind && summary.status === "ok" && (
              <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                {onApproveConclusion && (
                  <Btn
                    size="xs"
                    variant="outline"
                    data-testid={`approve-conclusion-btn-${round.roundId}`}
                    onClick={() =>
                      onApproveConclusion(round.roundId, {
                        messageId: summary.messageId,
                        summaryHash: summary.summaryHash,
                      })
                    }
                  >
                    <CheckCheck size={12} />
                    方案没问题（全部拍板）
                  </Btn>
                )}
                {onOpenExportModal && (
                  <Btn
                    size="xs"
                    variant="solid"
                    data-testid={`export-conclusion-btn-${round.roundId}`}
                    onClick={() =>
                      onOpenExportModal(round.roundId, summary.steward, summary.content, {
                        messageId: summary.messageId,
                        summaryHash: summary.summaryHash,
                      })
                    }
                  >
                    <FolderOutput size={12} />
                    转出结论到项目…
                  </Btn>
                )}
              </div>
            )}
          </div>
        );
      })}

      {streamingSummary && (
        <div data-testid={`judge-card-streaming-${round.roundId}`} className="mx-4 mb-3.5 rounded-xl border border-ok/35 bg-ok/8 px-3.5 py-2.5 text-[12.5px] leading-relaxed">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <ThreadBrandIcon entryId={streamingSummary.entryId} modelId={streamingSummary.modelId} className="size-3.5 shrink-0" />
            {streamingSummary.kind === "steward_summary" ? (
              <Sparkles size={13} className="shrink-0 text-ok" />
            ) : (
              <Scale size={13} className="shrink-0 text-ok" />
            )}
            <span className="text-xs font-semibold text-foreground">
              {streamingSummary.kind === "steward_summary"
                ? resolveLiveMemberLabel(streamingSummary.memberId, streamingSummary.memberLabel)
                : `裁判综合 · ${resolveLiveMemberLabel(streamingSummary.memberId, streamingSummary.memberLabel)}`}
            </span>
            <span className="ml-auto inline-flex items-center gap-1.5 text-[10.5px] text-ok"><span className="size-1.5 animate-pulse rounded-full bg-ok" />实时输出中…</span>
          </div>
          <ReplyContent memberId={streamingSummary.memberId} content={streamingSummary.content} streaming={streamingSummary.phase === "started" || streamingSummary.phase === "delta"} masked={false} status={streamingSummary.phase === "error" ? "error" : "ok"} error={streamingSummary.error} />
        </div>
      )}

      {((round.approvals ?? []).length > 0 || Boolean(approvalForRound)) && (
        <div data-testid={`round-approved-banner-${round.roundId}`} className="mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-ok/35 bg-ok/10 px-3 py-2 text-[11.5px] text-foreground">
          <CheckCheck size={13} className="shrink-0 text-ok" />
          <span className="font-medium">已拍板</span>
          <span className="text-muted-foreground">
            {(round.approvals ?? [])[(round.approvals ?? []).length - 1]?.content ??
              (approvalForRound ? `已拍板 ${approvalForRound.approvedItems.length} 项` : "")}
          </span>
        </div>
      )}

      {exportsForRound.length > 0 && (
        <div className="mx-4 mb-3 flex flex-wrap items-center gap-2">
          {exportsForRound.map((rec) => {
            const disp = resolveExportDispatchDisplay(rec);
            const dispatchTs = rec.dispatchCompletedAt || rec.dispatchUpdatedAt;
            return (
              <div key={rec.exportId} data-testid={`export-receipt-chip-${rec.exportId}`} className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-border bg-secondary/70 px-3 py-1.5 text-[11px]">
                <FolderOutput size={12} className="shrink-0 text-primary" />
                <span className="font-medium text-foreground">{rec.targetProjectName ?? rec.targetProjectId}</span>
                <code className="font-mono text-[10.5px] text-muted-foreground">{rec.fileRelPath}</code>
                <Tag className={cn("text-[10px]", disp.toneClass)}>{disp.label}</Tag>
                {dispatchTs && (
                  <span title={formatTime(dispatchTs)} className="text-[10.5px] text-muted-foreground">
                    {formatRelativeTime(dispatchTs)}
                  </span>
                )}
                {disp.status === "completed" && rec.dispatchSummary && (
                  <span title={rec.dispatchSummary} className="max-w-[240px] truncate text-[10.5px] text-muted-foreground">
                    {rec.dispatchSummary}
                  </span>
                )}
                {rec.dispatchError && (disp.status === "failed" || disp.status === "unverified") && (
                  <span title={rec.dispatchError} className="max-w-[200px] truncate text-[10.5px] text-destructive">
                    {rec.dispatchError}
                  </span>
                )}
                {rec.dispatchedThreadId && (disp.status === "queued" || disp.status === "accepted" || disp.status === "running" || disp.status === "completed" || disp.status === "failed") && onOpenDispatchedThread && (
                  <button
                    type="button"
                    data-testid={`open-dispatched-thread-${rec.exportId}`}
                    onClick={() => onOpenDispatchedThread(rec.dispatchedThreadId!)}
                    className="font-medium text-primary hover:underline"
                  >
                    查看主管执行
                  </button>
                )}
                {!archived && onRetryDispatch && (disp.status === "failed" || disp.status === "unverified" || disp.status === "queued") && (
                  <button
                    type="button"
                    data-testid={`retry-dispatch-btn-${rec.exportId}`}
                    onClick={() => onRetryDispatch(rec)}
                    className="font-medium text-primary hover:underline"
                  >
                    {disp.status === "failed" ? "重试派发" : "核实状态"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-sidebar px-4 py-2 text-[11px] text-muted-foreground">
        <span>
          {!allDone
            ? (streamingSummary ? "正在综合…" : "成员正在作答…")
            : successful && successful === expected
              ? "本话题全部回复已到位"
              : `${answeredCount}/${expected} 人有效作答${failed ? ` · ${failed} 人失败` : ""}${cancelled ? ` · ${cancelled} 人已取消` : ""}${stopped ? ` · ${stopped} 人已停掉` : ""}`}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {!archived && runningSeatsCount > 0 && answeredCount > 0 && !streamingSummary && onSummarizeReady && (
            <button
              type="button"
              data-testid={`summarize-ready-btn-${round.roundId}`}
              onClick={() => onSummarizeReady(round.roundId, { partial: true })}
              className="rounded-md border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary hover:bg-primary/15"
            >
              先按已答完的总结
            </button>
          )}
          {allDone && !archived && successful > 0 && !isUnrevealedBlind && !streamingSummary && onSummarizeReady && (!hasAnySummary || Boolean(latestSteward?.steward?.isPartial)) && (
            <button
              type="button"
              disabled={submitting || judgingRound !== null || !canStartRound}
              data-testid={`summon-steward-btn-${round.roundId}`}
              onClick={() => onSummarizeReady(round.roundId, { partial: false })}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-ok/40 bg-ok/10 px-2 text-[10.5px] font-medium text-ok transition-colors hover:bg-ok/15 disabled:opacity-50"
            >
              <Sparkles size={11} />
              喊大管家总结
            </button>
          )}
          {!archived && allDone && canRetry && (
            <button type="button" disabled={submitting || judgingRound !== null || retryableSeatBusy} onClick={() => onControlRound(round.roundId, "retry")} className="text-primary">
              {cancelled || stopped ? (failed || successful ? "重试未完成成员" : "重新发起") : "重试失败成员"}
            </button>
          )}
          {allDone && !hasAnySummary && !archived && successful > 0 && !isUnrevealedBlind && (
            <div className="flex flex-wrap items-center gap-1.5">
              {members.map((m) => (
                <button
                  key={m.memberId} type="button" disabled={submitting || judgingRound !== null || !canStartRound} onClick={() => onRunJudge(round.roundId, m.memberId)}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                >
                  让 {m.label} 综合
                </button>
              ))}
              {onOpenExportModal && (
                <button
                  type="button"
                  data-testid={`export-conclusion-btn-${round.roundId}`}
                  onClick={() =>
                    onOpenExportModal(round.roundId, latestSteward?.steward, latestSteward?.content, {
                      messageId: latestSteward?.messageId,
                      summaryHash: latestSteward?.summaryHash,
                    })
                  }
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[10.5px] font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <FolderOutput size={11} />
                  转出结论到项目…
                </button>
              )}
            </div>
          )}
        </div>
      </footer>
    </article>
  );
}
