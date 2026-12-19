import { useEffect, useState } from "react";
import { RotateCcw, Sparkles } from "lucide-react";
import type { z } from "zod";
import type { ResetCardSummary } from "../../../shared/protocol";
import { Btn, Modal, Tag, cn } from "../../ui";
import { AlertBanner } from "../../ui";

type ResetCards = z.infer<typeof ResetCardSummary>;

export function formatResetExpiry(iso?: string | null, refNow?: number): { text: string; urgent: boolean } {
  if (!iso) return { text: "有效期未知", urgent: false };
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { text: iso, urgent: false };
  const d = new Date(ts);
  const dateText = `${d.getMonth() + 1}月${d.getDate()}日`;
  if (refNow === undefined) return { text: `${dateText}到期`, urgent: false };
  const diffMs = ts - refNow;
  const days = Math.ceil(diffMs / 86_400_000);
  if (diffMs <= 0) return { text: "即将过期", urgent: true };
  if (days <= 1) return { text: `明天到期（${dateText}）`, urgent: true };
  if (days <= 3) return { text: `${days} 天后到期（${dateText}）`, urgent: true };
  return { text: `${dateText}到期`, urgent: false };
}

export function ResetCardBadge({ resetCards, className }: { resetCards: ResetCards; className?: string }) {
  if (!resetCards.count) return null;
  const earliest = formatResetExpiry(resetCards.until ?? resetCards.cards[0]?.until);
  const tooltipLines = [
    `可用 GPT 用量重置卡：${resetCards.count} 张`,
    ...resetCards.cards.map((c, i) => `第 ${i + 1} 张：${formatResetExpiry(c.until).text}`),
  ];
  return (
    <span
      data-testid="reset-card-badge"
      title={tooltipLines.join("\n")}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] font-medium leading-none",
        earliest.urgent
          ? "border-warn/50 bg-warn/10 text-warn"
          : "border-primary/35 bg-primary/8 text-foreground/85",
        className,
      )}
    >
      <Sparkles size={10} className="shrink-0" aria-hidden />
      <span>重置卡 ×{resetCards.count}</span>
    </span>
  );
}

export function ResetCardModal({
  open,
  accountLabel,
  plan,
  resetCards,
  windows,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  accountLabel: string;
  plan?: string;
  resetCards?: ResetCards;
  windows?: { id: string; label: string; leftPct: number | null }[];
  busy: boolean;
  onClose: () => void;
  onConfirm: (selection: { cardIndex: number; cardId?: string }) => void;
}) {
  const [selectedIndex, setSelectedIndex] = useState(1);
  useEffect(() => {
    if (open) setSelectedIndex(1);
  }, [open, accountLabel]);

  if (!open || !resetCards) return null;
  const cards = resetCards.cards.length
    ? resetCards.cards
    : Array.from({ length: resetCards.count }, (_, idx) => ({
        id: undefined as string | undefined,
        until: idx === 0 ? resetCards.until : undefined,
      }));
  const safeIndex = Math.min(Math.max(1, selectedIndex), Math.max(1, cards.length));
  const chosen = cards[safeIndex - 1];

  return (
    <Modal
      open={open}
      title="使用 GPT 用量重置卡"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Btn variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Btn>
          <Btn
            variant="solid"
            loading={busy}
            data-testid="confirm-reset-card-btn"
            onClick={() => onConfirm({ cardIndex: safeIndex, cardId: chosen?.id })}
          >
            {!busy && <RotateCcw size={12} aria-hidden />}
            确认使用重置卡
          </Btn>
        </>
      }
    >
      <div className="space-y-3 text-[13px]" data-testid="reset-card-modal">
        <div className="flex flex-wrap items-center gap-2 rounded-lg hairline bg-sidebar/50 px-3 py-2">
          <span className="font-medium">{accountLabel}</span>
          {plan && <Tag>{plan}</Tag>}
          <span className="ml-auto text-xs text-muted-foreground">
            可用 <b className="num text-foreground">{resetCards.count}</b> 张
          </span>
        </div>

        {windows && windows.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>当前剩余：</span>
            {windows.map((w) => (
              <span key={w.id} className="inline-flex items-center gap-1">
                <span>{w.label}</span>
                <b className="num text-foreground">{w.leftPct == null ? "—" : `${Math.round(w.leftPct)}%`}</b>
              </span>
            ))}
          </div>
        )}

        {cards.length > 1 ? (
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">选择要消耗的重置卡（默认优先用最早过期的）</p>
            <div className="space-y-1.5" role="radiogroup" aria-label="选择重置卡">
              {cards.map((card, i) => {
                const index = i + 1;
                const active = safeIndex === index;
                const exp = formatResetExpiry(card.until);
                return (
                  <button
                    key={card.id ?? index}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={busy}
                    onClick={() => setSelectedIndex(index)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
                      active
                        ? "border-primary/60 bg-accent text-foreground"
                        : "border-border bg-background/50 text-foreground/85 hover:bg-accent/50",
                    )}
                  >
                    <span className="font-medium">第 {index} 张</span>
                    <span className={exp.urgent ? "text-warn" : "text-muted-foreground"}>{exp.text}</span>
                    {index === 1 && (
                      <Tag className="ml-auto border-ok/35 text-ok">推荐 · 最早过期</Tag>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            将使用当前重置卡（{formatResetExpiry(chosen?.until ?? resetCards.until).text}）。
          </p>
        )}

        {!chosen?.id && <p className="text-xs text-warn">此卡缺少 cardId；账号库托管号请先刷新额度后再使用。</p>}
        <AlertBanner variant="warning" role="note" className="border-warn/40">
          消耗 1 张重置卡后不可撤销，会立即清空并重置该账号的 5 小时和 7 天用量窗口。
        </AlertBanner>
      </div>
    </Modal>
  );
}
