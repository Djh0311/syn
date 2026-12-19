import { useState } from "react";
import { GitBranch } from "lucide-react";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { ConversationThreadRecord } from "../../../shared/protocol";
import { Dot, cn } from "../../ui";

export interface AccountRoutedThreadItem {
  threadId: string;
  title: string;
  status: string;
  modelId?: string;
  why?: string;
  isLive: boolean;
}

const SVG_W = 112;
const SLOT_H = 40;
const ROW_GAP = 6;

function threadStatusMeta(status: string): { label: string; dot: string; stroke: string } {
  if (status === "running") {
    return { label: "运行中", dot: "bg-ok animate-pulse", stroke: "var(--ok)" };
  }
  if (status === "waiting_approval") {
    return { label: "待确认", dot: "bg-warn", stroke: "var(--warn)" };
  }
  if (status === "error") {
    return { label: "异常", dot: "bg-destructive", stroke: "var(--destructive)" };
  }
  return { label: "已绑定", dot: "bg-muted-foreground/55", stroke: "var(--muted-foreground)" };
}

export interface AccountRoutedThreadsSummary {
  items: AccountRoutedThreadItem[];
  liveTotal: number;
  boundTotal: number;
  usingFallback: boolean;
}

/**
 * Resolve threads currently attributed to or bound to a specific account, keeping the real
 * un-sliced live/bound totals separate from the max-5 display list shown in the inline SVG.
 */
export function resolveAccountRoutedThreadsSummary({
  agent,
  email,
  alias,
  threads,
  fallbackTopThreads = [],
}: {
  agent: string;
  email: string;
  alias?: string | null;
  threads: readonly ConversationThreadRecord[];
  fallbackTopThreads?: readonly { threadId: string; title: string; tokens: number }[];
}): AccountRoutedThreadsSummary {
  const brand = normalizeBrandId(agent);
  const emailLower = email.trim().toLowerCase();
  const aliasLower = alias?.trim().toLowerCase() ?? "";

  const allMatched = threads
    .filter((t) => {
      if (t.archived) return false;
      const attr = t.lastRouteAttribution;
      if (!attr) return false;
      const attrBrand = normalizeBrandId(attr.source ?? t.entryId);
      if (brand !== "unknown" && attrBrand !== "unknown" && attrBrand !== brand) return false;
      const accLower = attr.account?.trim().toLowerCase() ?? "";
      const alLower = attr.alias?.trim().toLowerCase() ?? "";
      return (Boolean(emailLower) && accLower === emailLower) || (Boolean(aliasLower) && alLower === aliasLower);
    })
    .sort((a, b) => {
      const aLive = a.status === "running" || a.status === "waiting_approval" ? 0 : 1;
      const bLive = b.status === "running" || b.status === "waiting_approval" ? 0 : 1;
      if (aLive !== bLive) return aLive - bLive;
      return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
    });

  const liveTotal = allMatched.filter((t) => t.status === "running" || t.status === "waiting_approval").length;
  const boundTotal = allMatched.length;

  if (allMatched.length > 0) {
    return {
      items: allMatched.slice(0, 5).map((t) => ({
        threadId: t.threadId,
        title: t.title || "未命名对话",
        status: t.status,
        modelId: t.modelId,
        why: t.lastRouteAttribution?.why ?? undefined,
        isLive: t.status === "running" || t.status === "waiting_approval",
      })),
      liveTotal,
      boundTotal,
      usingFallback: false,
    };
  }

  const threadById = new Map(threads.map((t) => [t.threadId, t]));
  const fallbackItems = fallbackTopThreads.slice(0, 3).map((top) => {
    const t = threadById.get(top.threadId);
    return {
      threadId: top.threadId,
      title: top.title || t?.title || "近期对话",
      status: t?.status ?? "idle",
      modelId: t?.modelId,
      why: "近 24h 消耗命中",
      isLive: t?.status === "running" || t?.status === "waiting_approval",
    };
  });
  return {
    items: fallbackItems,
    liveTotal: 0,
    boundTotal: 0,
    usingFallback: fallbackItems.length > 0,
  };
}

/**
 * Resolve threads currently attributed to or bound to a specific account.
 * Running and waiting threads sort first so active flows appear at the top.
 */
export function resolveAccountRoutedThreads(
  args: Parameters<typeof resolveAccountRoutedThreadsSummary>[0],
): AccountRoutedThreadItem[] {
  return resolveAccountRoutedThreadsSummary(args).items;
}

export function AccountRoutingSvgPanel({
  accountLabel,
  threads,
  totalCount,
  liveCount,
  usingFallback = false,
  onOpenThread,
}: {
  accountLabel: string;
  threads: readonly AccountRoutedThreadItem[];
  totalCount?: number;
  liveCount?: number;
  usingFallback?: boolean;
  onOpenThread: (threadId: string) => void;
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const count = Math.max(threads.length, 1);
  const stageH = count * SLOT_H + Math.max(0, count - 1) * ROW_GAP;
  const originY = 18;
  const realTotal = totalCount ?? threads.length;
  const realLive = liveCount ?? threads.filter((t) => t.isLive).length;
  const headerMeta = usingFallback
    ? `近 24h 命中 ${threads.length} 个（无活跃对话）`
    : realTotal > 0
      ? realLive > 0
        ? realTotal > threads.length
          ? `${realLive} 活跃 / 共 ${realTotal} 个关联对话（展示前 ${threads.length} 个）`
          : `${realLive} 活跃 · ${realTotal} 个关联对话`
        : realTotal > threads.length
          ? `共 ${realTotal} 个绑定对话（展示前 ${threads.length} 个）`
          : `${realTotal} 个关联对话`
      : "等待新对话命中";

  return (
    <div
      data-testid="account-routing-svg-panel"
      className="mt-1.5 rounded-lg border border-border/70 bg-secondary/35 p-2.5 text-[11px]"
    >
      <div className="mb-2 flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <GitBranch size={11} className="text-ok" aria-hidden />
          实时分流连线
        </span>
        <span className="num">{headerMeta}</span>
      </div>

      <div className="grid grid-cols-[auto_96px_minmax(0,1fr)] items-stretch gap-1">
        <div className="flex items-start pt-1.5">
          <span
            title={accountLabel}
            className="inline-flex max-w-[84px] items-center gap-1 truncate rounded-md border border-ok/35 bg-ok/10 px-1.5 py-1 text-[10px] font-medium text-foreground"
          >
            <Dot c="bg-ok" className="shrink-0" />
            <span className="truncate">{accountLabel}</span>
          </span>
        </div>

        <div className="relative w-full" style={{ height: `${stageH}px` }}>
          <svg
            data-testid="account-routing-svg"
            viewBox={`0 0 ${SVG_W} ${stageH}`}
            preserveAspectRatio="none"
            className="h-full w-full overflow-visible"
            aria-hidden="true"
          >
            {threads.length === 0 ? (
              <g data-testid="account-routing-bezier-empty">
                <path
                  data-testid="account-routing-bezier"
                  d={`M 4 ${originY} C 42 ${originY}, 68 ${stageH / 2}, ${SVG_W - 4} ${stageH / 2}`}
                  fill="none"
                  stroke="var(--muted-foreground)"
                  strokeWidth={1.25}
                  strokeDasharray="3 3"
                  strokeOpacity={0.45}
                />
                <circle cx={4} cy={originY} r={2.2} fill="var(--ok)" fillOpacity={0.75} />
                <circle cx={SVG_W - 4} cy={stageH / 2} r={2.2} fill="var(--muted-foreground)" fillOpacity={0.5} />
              </g>
            ) : (
              threads.map((t, idx) => {
                const targetY = idx * (SLOT_H + ROW_GAP) + SLOT_H / 2;
                const d = `M 4 ${originY} C 42 ${originY}, 68 ${targetY}, ${SVG_W - 4} ${targetY}`;
                const meta = threadStatusMeta(t.status);
                const hl = hoveredId === t.threadId || (hoveredId === null && t.isLive);
                return (
                  <g key={t.threadId}>
                    <path
                      data-testid="account-routing-bezier"
                      d={d}
                      fill="none"
                      stroke={meta.stroke}
                      strokeWidth={hl ? 1.85 : 1.25}
                      strokeOpacity={hoveredId && hoveredId !== t.threadId ? 0.2 : hl ? 0.9 : 0.48}
                      strokeLinecap="round"
                    />
                    <circle cx={4} cy={originY} r={2.3} fill={meta.stroke} fillOpacity={0.85} />
                    <circle cx={SVG_W - 4} cy={targetY} r={2.4} fill={meta.stroke} fillOpacity={hl ? 0.95 : 0.65} />
                  </g>
                );
              })
            )}
          </svg>
        </div>

        <div className="flex flex-col" style={{ gap: `${ROW_GAP}px` }}>
          {threads.length === 0 ? (
            <div className="flex h-[40px] items-center rounded-md border border-dashed border-border/80 bg-card/70 px-2 text-[10.5px] text-muted-foreground">
              暂无活跃对话，新会话将按号池策略路由到此账号
            </div>
          ) : (
            threads.map((t) => {
              const meta = threadStatusMeta(t.status);
              return (
                <button
                  key={t.threadId}
                  type="button"
                  data-testid="account-routing-target-thread"
                  onMouseEnter={() => setHoveredId(t.threadId)}
                  onMouseLeave={() => setHoveredId(null)}
                  onClick={() => onOpenThread(t.threadId)}
                  title={`点击打开对话：${t.title}${t.why ? ` · ${t.why}` : ""}`}
                  className="flex h-[40px] w-full flex-col justify-center rounded-md hairline bg-card px-2 text-left transition-colors hover:border-primary/40 hover:bg-accent/65"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Dot c={meta.dot} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">{t.title}</span>
                    <span className="shrink-0 text-[9.5px] text-muted-foreground">{meta.label}</span>
                  </div>
                  {(t.modelId || t.why) && (
                    <span className="truncate pl-3 text-[9.5px] text-muted-foreground">
                      {[t.modelId, t.why].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
