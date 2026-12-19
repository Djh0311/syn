import { AtSign, MessageSquareQuote, X } from "lucide-react";
import type { RoomMember, RoomMessage, RoomMode } from "../../../../shared/contracts/rooms";
import { ThreadBrandIcon } from "../../../widgets/BrandIcons";
import { cn } from "../../../ui";
import type { RoomMentionCandidate } from "./RoomGroupAvatar";

interface RoomQuoteComposerBarProps {
  viewMode: RoomMode;
  archived: boolean;
  members: readonly RoomMember[];
  memberById: ReadonlyMap<string, RoomMember>;
  quotedRoundId: string | null;
  quotedRoundIndex?: number;
  quotedRoundTargetMemberId: string | null;
  quotedMessages: readonly RoomMessage[];
  onClearQuotedRound: () => void;
  onRemoveQuotedMessage: (messageId: string) => void;
  onClearAllQuotes: () => void;
  mentionMatch: { start: number; end: number; query: string } | null;
  mentionCandidates: readonly RoomMentionCandidate[];
  mentionIdx: number;
  onApplyMentionCandidate: (cand: RoomMentionCandidate) => void;
  onInsertMentionChip: (token: string) => void;
  computedSpeakers: readonly RoomMember[];
}

export function RoomQuoteComposerBar({
  viewMode,
  archived,
  members,
  memberById,
  quotedRoundId,
  quotedRoundIndex,
  quotedRoundTargetMemberId,
  quotedMessages,
  onClearQuotedRound,
  onRemoveQuotedMessage,
  onClearAllQuotes,
  mentionMatch,
  mentionCandidates,
  mentionIdx,
  onApplyMentionCandidate,
  onInsertMentionChip,
  computedSpeakers,
}: RoomQuoteComposerBarProps) {
  const hasQuotes = Boolean(quotedRoundId) || quotedMessages.length > 0;
  const targetMember = quotedRoundTargetMemberId ? memberById.get(quotedRoundTargetMemberId) : undefined;

  return (
    <>
      {mentionMatch && mentionCandidates.length > 0 && (
        <div
          role="listbox"
          aria-label="@成员补全"
          data-testid="room-mention-autocomplete"
          className="absolute bottom-full left-4 right-4 z-30 mb-2 max-h-56 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-xl"
        >
          {mentionCandidates.map((cand, idx) => (
            <button
              key={cand.id}
              type="button"
              role="option"
              aria-selected={idx === mentionIdx}
              onMouseDown={(e) => {
                e.preventDefault();
                onApplyMentionCandidate(cand);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                idx === mentionIdx ? "bg-accent text-foreground" : "hover:bg-accent/60",
              )}
            >
              {cand.entryId ? (
                <ThreadBrandIcon entryId={cand.entryId} modelId={cand.modelId} className="size-3.5 shrink-0" />
              ) : (
                <AtSign size={13} className="shrink-0 text-primary" />
              )}
              <span title={cand.label} className="truncate font-medium">
                {cand.label}
              </span>
              <span title={cand.description} className="ml-auto max-w-[240px] truncate text-[11px] text-muted-foreground">
                {cand.description}
              </span>
            </button>
          ))}
        </div>
      )}

      {hasQuotes && (
        <div
          data-testid="room-quote-bar"
          className="mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-secondary/55 px-2.5 py-2 text-[11px]"
        >
          {quotedRoundId && (
            <span
              data-testid="quoted-round-pill"
              className="inline-flex items-center gap-1.5 rounded-lg border border-primary/35 bg-card px-2 py-1 text-foreground"
            >
              <MessageSquareQuote size={12} className="shrink-0 text-primary" />
              <span>
                引用整张话题卡 #{quotedRoundIndex ?? "?"}
                {targetMember ? ` → 定向交给 ${targetMember.label} 深挖` : " → 交给全组"}
              </span>
              <button
                type="button"
                aria-label="清除话题卡引用"
                onClick={onClearQuotedRound}
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X size={11} />
              </button>
            </span>
          )}

          {quotedMessages.map((msg) => {
            const label = (msg.memberId ? memberById.get(msg.memberId)?.label : undefined) ?? msg.memberLabel ?? msg.memberId ?? "AI";
            return (
              <span
                key={msg.messageId}
                data-testid={`quoted-msg-chip-${msg.messageId}`}
                className="inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1 text-foreground"
              >
                <ThreadBrandIcon entryId={msg.entryId ?? ""} modelId={msg.modelId} className="size-3 shrink-0" />
                <span className="shrink-0 font-medium">{label}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {msg.content.replace(/\s+/g, " ").slice(0, 40)}
                </span>
                <button
                  type="button"
                  aria-label={`移除引用 ${label}`}
                  onClick={() => onRemoveQuotedMessage(msg.messageId)}
                  className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X size={11} />
                </button>
              </span>
            );
          })}

          {(quotedMessages.length > 1 || (quotedRoundId && quotedMessages.length > 0)) && (
            <button
              type="button"
              onClick={onClearAllQuotes}
              className="ml-auto rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              清空引用
            </button>
          )}
        </div>
      )}

      {!archived && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {viewMode === "mention" ? (
            <>
              <button
                type="button"
                onClick={() => onInsertMentionChip("@全体")}
                className="rounded-full border border-border bg-secondary px-2.5 py-0.5 font-medium text-foreground/85 hover:bg-accent"
              >
                @全体
              </button>
              {members.map((m) => (
                <button
                  key={m.memberId}
                  type="button"
                  title={`插入 @${m.label}`}
                  onClick={() => onInsertMentionChip(`@${m.label}`)}
                  className="inline-flex max-w-[160px] items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-foreground/85 hover:bg-accent"
                >
                  <span className="truncate">@{m.label}</span>
                </button>
              ))}
            </>
          ) : computedSpeakers.length > 0 ? (
            <span>
              本轮发言成员：<strong className="font-medium text-foreground">{computedSpeakers.map((m) => m.label).join("、")}</strong>
            </span>
          ) : (
            <span className="text-warn">请在右侧至少开启 1 位发言成员</span>
          )}
        </div>
      )}
    </>
  );
}
