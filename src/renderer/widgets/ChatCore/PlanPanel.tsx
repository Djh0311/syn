import { useEffect, useRef, useState } from "react";
import { formatCompactTokens, formatDuration } from "../../../shared/format";
import type { AgentPlanEntry, TranscriptItem } from "../../../shared/protocol";
import { AnchoredPopover } from "../../ui";

export function PlanPanel({plan}: {plan?: AgentPlanEntry[]}) {
  if (!plan?.length) return null;
  return <details open className="mb-2 rounded-xl bg-background/85 dark:bg-card px-3 py-2 text-xs ring-1 ring-border/75">
    <summary>计划 · 已完成 {plan.filter(step => step.status === "completed").length}/{plan.length}</summary>
    <ul className="mt-2 max-h-32 space-y-1 overflow-auto">{plan.map((step,i) =>
      <li key={step.id ?? i} className={step.status === "in_progress" ? "font-medium text-primary" : "text-muted-foreground"}>
        {{completed:"✓ 已完成", in_progress:"● 进行中", pending:"○ 待办"}[step.status]} · {step.content}
      </li>)}</ul>
  </details>;
}

export function ContextUsage({
  used,
  size,
  onCompact,
  onHandoff,
  estimated = false,
  tooltip,
}: {
  used?: number | null;
  size?: number | null;
  onCompact?: () => void;
  onHandoff?: () => void;
  estimated?: boolean;
  tooltip?: string;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (used == null) return null;
  const percent = size && size > 0 ? (100 * used) / size : undefined;
  const usedLabel = formatCompactTokens(used);
  const sizeLabel = size && size > 0 ? formatCompactTokens(size) : undefined;
  const tip = tooltip ?? (
    percent === undefined
      ? `上下文已用 ${usedLabel} tokens，总容量未知`
      : `上下文已用 ${Number(percent.toFixed(2))}%（${usedLabel} / ${sizeLabel} tokens）${percent >= 80 ? "，建议输入 /compact 压缩上下文" : ""}`);
  const tone =
    estimated || percent === undefined
      ? "text-muted-foreground"
      : percent >= 95
        ? "text-destructive"
        : percent >= 80
          ? "text-warn"
          : "text-primary";
  const ring = (
    <span role="img" aria-label={tip} title={tip} className={`inline-flex items-center gap-1 ${tone}`}>
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
        <circle cx="10" cy="10" r="7" opacity=".25" strokeDasharray={estimated ? "2 2" : undefined} />
        {percent !== undefined && (
          <circle
            cx="10"
            cy="10"
            r="7"
            pathLength="100"
            strokeDasharray={estimated ? "2 2" : `${Math.min(100, Math.max(0, percent))} 100`}
            opacity={estimated ? ".5" : undefined}
            transform="rotate(-90 10 10)"
          />
        )}
      </svg>
      <span className="text-[11px] tabular-nums">
        {estimated ? `~${percent === undefined ? `${usedLabel} tokens` : `${Number(percent.toFixed(2))}%`} 估算` : percent === undefined ? usedLabel : `${Number(percent.toFixed(2))}%`}
      </span>
    </span>
  );
  const hasQuickActions = !estimated && percent !== undefined && percent >= 80 && Boolean(onCompact || onHandoff);
  if (!hasQuickActions) return ring;
  return (
    <span className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        title="上下文占比偏高，点击可执行压缩或交接"
        onClick={() => setMenuOpen((open) => !open)}
        className="inline-flex items-center rounded px-0.5 transition-colors hover:bg-accent"
      >
        {ring}
      </button>
      <AnchoredPopover
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRef={triggerRef}
        placement="top"
        align="end"
        gap={6}
        topSafeInset={40}
        role="menu"
        ariaLabel="上下文快捷操作"
        className="w-44 rounded-lg border bg-card p-1 text-xs text-foreground shadow-xl"
      >
        {onCompact && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onCompact();
            }}
            className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
          >
            压缩上下文 (/compact)
          </button>
        )}
        {onHandoff && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onHandoff();
            }}
            className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
          >
            交接新开 (/handoff)
          </button>
        )}
      </AnchoredPopover>
    </span>
  );
}

/** Lightweight CJK + Latin token estimator for streaming and unmeasured fallback. */
export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.max(0, Math.round(cjk * 0.7 + other * 0.25));
}

export interface LiveTokenStream {
  estimatedTokens: number;
  elapsedMs: number;
}

export interface ThreadTokenSpeed {
  tokPerSec: number;
  estimated: boolean;
  isLive: boolean;
  turns: number;
  totalTokens: number;
  totalDurationMs: number;
  lastTurnTokPerSec?: number;
  liveTokPerSec?: number;
}

export function computeThreadTokenSpeed(
  items: readonly TranscriptItem[],
  liveStream?: LiveTokenStream | null,
): ThreadTokenSpeed | null {
  let measuredTokens = 0;
  let measuredMs = 0;
  let measuredTurns = 0;
  let lastMeasuredSpeed: number | undefined;

  let estTokens = 0;
  let estMs = 0;
  let estTurns = 0;
  let lastEstSpeed: number | undefined;

  for (const item of items) {
    if (item.type !== "assistant") continue;
    const u = item.turnUsage;
    const durMs = (u && u.durationMs > 0 ? u.durationMs : item.durationMs) ?? 0;
    if (durMs <= 0) continue;

    if (u && (u.outputTokens != null || u.reasoningTokens != null)) {
      const out = u.outputTokens ?? 0;
      const reason = u.reasoningTokens ?? 0;
      const includesSeparateReasoning =
        out > 0 &&
        reason > 0 &&
        u.totalTokens != null &&
        u.inputTokens != null &&
        u.totalTokens >= u.inputTokens + out + reason;
      const turnOut = includesSeparateReasoning ? out + reason : out > 0 ? out : reason;
      if (turnOut > 0) {
        measuredTokens += turnOut;
        measuredMs += durMs;
        measuredTurns++;
        lastMeasuredSpeed = turnOut / (durMs / 1000);
        continue;
      }
    }

    if (item.status !== "streaming" && item.text.trim()) {
      const approx = estimateTokenCount(item.text);
      if (approx > 0) {
        estTokens += approx;
        estMs += durMs;
        estTurns++;
        lastEstSpeed = approx / (durMs / 1000);
      }
    }
  }

  const validLive = liveStream && liveStream.elapsedMs >= 300 && liveStream.estimatedTokens > 0
    ? liveStream.estimatedTokens / (liveStream.elapsedMs / 1000)
    : undefined;

  if (measuredTokens > 0 && measuredMs > 0) {
    return {
      tokPerSec: measuredTokens / (measuredMs / 1000),
      estimated: false,
      isLive: validLive !== undefined,
      turns: measuredTurns,
      totalTokens: measuredTokens,
      totalDurationMs: measuredMs,
      lastTurnTokPerSec: lastMeasuredSpeed,
      liveTokPerSec: validLive,
    };
  }
  if (validLive !== undefined && liveStream) {
    return {
      tokPerSec: validLive,
      estimated: true,
      isLive: true,
      turns: 1,
      totalTokens: liveStream.estimatedTokens,
      totalDurationMs: liveStream.elapsedMs,
      liveTokPerSec: validLive,
    };
  }
  if (estTokens > 0 && estMs > 0) {
    return {
      tokPerSec: estTokens / (estMs / 1000),
      estimated: true,
      isLive: false,
      turns: estTurns,
      totalTokens: estTokens,
      totalDurationMs: estMs,
      lastTurnTokPerSec: lastEstSpeed,
    };
  }
  return null;
}

export function formatTokSpeed(tokPerSec: number, estimated = false): string {
  const safe = Math.max(0.1, tokPerSec);
  const num = safe >= 100 ? String(Math.round(safe)) : safe.toFixed(1);
  return `${estimated ? "~" : ""}${num} tok/s`;
}

interface LiveStreamBaseline {
  key: string;
  startAt: number | null;
  baseTokens: number;
}

export function useLiveTokenStream(running: boolean, items: readonly TranscriptItem[]): LiveTokenStream | null {
  const baselineRef = useRef<LiveStreamBaseline | null>(null);
  const [liveStream, setLiveStream] = useState<LiveTokenStream | null>(null);
  useEffect(() => {
    if (!running) {
      baselineRef.current = null;
      setLiveStream(null);
      return;
    }
    const lastUserIdx = items.findLastIndex((x) => x.type === "user");
    const activeItems = lastUserIdx >= 0 ? items.slice(lastUserIdx + 1) : items;
    const lastUser = lastUserIdx >= 0 ? items[lastUserIdx] : undefined;
    const firstStreamItem = activeItems.find((x) => x.type === "assistant" || x.type === "thought");
    const itemKey = (x: TranscriptItem | undefined) => (x ? x.itemId ?? (x as { id?: string }).id ?? "" : "");
    const streamKey = lastUser
      ? `${lastUser.threadId ?? ""}::u:${itemKey(lastUser)}`
      : `${firstStreamItem?.threadId ?? ""}::a:${itemKey(firstStreamItem)}`;
    const text = activeItems
      .filter((x): x is Extract<typeof x, { type: "assistant" | "thought" }> => x.type === "assistant" || x.type === "thought")
      .map((x) => x.text)
      .join("");
    const est = estimateTokenCount(text);
    const now = Date.now();
    const prev = baselineRef.current;
    if (!prev || prev.key !== streamKey || est < prev.baseTokens) {
      baselineRef.current =
        est > 0
          ? { key: streamKey, startAt: now, baseTokens: est }
          : { key: streamKey, startAt: null, baseTokens: 0 };
      setLiveStream(null);
      return;
    }
    if (est <= 0) {
      setLiveStream(null);
      return;
    }
    if (prev.startAt === null) {
      prev.startAt = now;
    }
    const deltaTokens = est - prev.baseTokens;
    if (deltaTokens <= 0) {
      setLiveStream(null);
      return;
    }
    setLiveStream({ estimatedTokens: deltaTokens, elapsedMs: now - prev.startAt });
  }, [running, items]);
  return liveStream;
}

export function TokenSpeedBadge({
  items,
  liveStream,
  fallback,
  className,
}: {
  items: readonly TranscriptItem[];
  liveStream?: LiveTokenStream | null;
  fallback?: string;
  className?: string;
}) {
  const speed = computeThreadTokenSpeed(items, liveStream);
  if (!speed) {
    return fallback ? (
      <span data-testid="composer-token-speed" className={className ?? "whitespace-nowrap tabular-nums text-muted-foreground"}>
        {fallback}
      </span>
    ) : null;
  }
  const label = formatTokSpeed(speed.tokPerSec, speed.estimated);
  const parts = [
    speed.estimated
      ? speed.isLive
        ? `当前实时估算速率：${label}`
        : `平均输出速率（按输出文本估算）：${label}`
      : `本对话平均输出速率：${label}`,
    `共 ${speed.turns} 轮 · 输出 ${formatCompactTokens(speed.totalTokens)} tokens · 累计 ${formatDuration(speed.totalDurationMs, { subSecondUnit: "s" })}`,
  ];
  if (speed.lastTurnTokPerSec != null && speed.turns > 1) {
    parts.push(`最近一轮 ${formatTokSpeed(speed.lastTurnTokPerSec, speed.estimated)}`);
  }
  if (speed.liveTokPerSec != null && !speed.estimated) {
    parts.push(`本轮实时估算 ${formatTokSpeed(speed.liveTokPerSec, true)}`);
  }
  return (
    <span
      data-testid="composer-token-speed"
      title={parts.join(" · ")}
      className={className ?? "whitespace-nowrap tabular-nums text-foreground"}
    >
      {label}
    </span>
  );
}
