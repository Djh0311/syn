import { ArrowDown, ArrowUp, Clock, Pause, Play, RotateCcw } from "lucide-react";
import type { LennyChannelCooldown } from "../../../shared/contracts/lenny";
import type { GatewayRoutingResponse } from "../../../shared/protocol";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { Btn, Tag, cn } from "../../ui";

const TIER_LABELS: Record<LennyChannelCooldown["tier"], string> = {
  quota_exhausted: "额度耗尽",
  transient_502: "上游波动",
  protocol_error: "协议/权限",
  auth_invalid: "认证失效",
};

export interface LennyChannelControlSectionProps {
  routingData: GatewayRoutingResponse;
  disabled?: boolean;
  onSaveOrder: (nextOrder: string[]) => void;
  onTogglePause: (sourceId: string, paused: boolean) => void;
  onClearCooldown: (cooldown: LennyChannelCooldown) => void;
}

export function LennyChannelControlSection({
  routingData,
  disabled = false,
  onSaveOrder,
  onTogglePause,
  onClearCooldown,
}: LennyChannelControlSectionProps) {
  const sources = routingData.lenny.sources;
  const pausedSet = new Set((routingData.lennyPausedSources ?? []).map((s) => s.toLowerCase()));
  const order = routingData.lennyChannelOrder?.length
    ? routingData.lennyChannelOrder
    : sources.map((s) => s.id);
  const orderedSources = [...sources].sort((a, b) => {
    const ia = order.indexOf(a.id);
    const ib = order.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return 0;
  });
  const cooldowns = routingData.lennyCooldowns ?? [];

  const moveChannel = (idx: number, delta: number) => {
    const ids = orderedSources.map((s) => s.id);
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= ids.length) return;
    const copy = [...ids];
    [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
    onSaveOrder(copy);
  };

  return (
    <div className="space-y-4" data-testid="lenny-channel-control-section">
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-muted-foreground">
          <span>渠道优先级与开关</span>
          <span className="num">{orderedSources.length} 个渠道</span>
        </div>
        <div className="divide-y rounded-xl hairline bg-card">
          {orderedSources.map((src, idx) => {
            const isPaused = pausedSet.has(src.id.toLowerCase());
            return (
              <div
                key={src.id}
                data-testid={`lenny-channel-row-${src.id}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="num w-5 text-[11px] text-muted-foreground">#{idx + 1}</span>
                  <ProviderBrandIcon id={src.id} className="size-3.5 shrink-0" />
                  <span className={cn("font-medium", isPaused && "text-muted-foreground line-through")}>
                    {src.name}
                  </span>
                  {isPaused && <Tag className="border-warn/40 text-warn">已暂停</Tag>}
                </div>
                <div className="flex items-center gap-1">
                  <Btn
                    size="xs"
                    variant="ghost"
                    disabled={disabled || idx === 0}
                    aria-label={`上移 ${src.name}`}
                    onClick={() => moveChannel(idx, -1)}
                  >
                    <ArrowUp size={11} />
                  </Btn>
                  <Btn
                    size="xs"
                    variant="ghost"
                    disabled={disabled || idx === orderedSources.length - 1}
                    aria-label={`下移 ${src.name}`}
                    onClick={() => moveChannel(idx, 1)}
                  >
                    <ArrowDown size={11} />
                  </Btn>
                  <Btn
                    size="xs"
                    variant={isPaused ? "outline" : "ghost"}
                    disabled={disabled}
                    data-testid={`lenny-channel-pause-${src.id}`}
                    onClick={() => onTogglePause(src.id, !isPaused)}
                  >
                    {isPaused ? <Play size={11} /> : <Pause size={11} />}
                    {isPaused ? "恢复" : "暂停"}
                  </Btn>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-muted-foreground">
          <span>熔断与冷却清单</span>
          <span className="num">{cooldowns.length} 项</span>
        </div>
        {cooldowns.length === 0 ? (
          <div className="rounded-xl border border-dashed px-3 py-3 text-center text-[11px] text-muted-foreground">
            当前无冷却中的渠道或模型
          </div>
        ) : (
          <div className="divide-y rounded-xl hairline bg-card">
            {cooldowns.map((cd) => (
              <div
                key={cd.key}
                data-testid="lenny-cooldown-row"
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Clock size={12} className="text-warn" />
                    <span className="font-medium">{cd.source}</span>
                    {cd.accountId && <Tag>{cd.accountId}</Tag>}
                    {cd.modelId && <Tag>{cd.modelId}</Tag>}
                    <Tag className="border-warn/40 text-warn">{TIER_LABELS[cd.tier]}</Tag>
                  </div>
                  <p className="truncate text-[11px] text-muted-foreground" title={cd.reason}>
                    {cd.reason}
                  </p>
                </div>
                <Btn
                  size="xs"
                  variant="outline"
                  disabled={disabled}
                  data-testid={`lenny-uncooldown-${cd.source}`}
                  onClick={() => onClearCooldown(cd)}
                >
                  <RotateCcw size={11} />
                  解除冷却
                </Btn>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
