import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowRight, RefreshCw } from "lucide-react";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { GatewayQuotasResponse, QuotaSource } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import {
  clearQuotaStore,
  invalidateNodeQuotas,
  mergeOnlineQuotaSources,
  publishNodeQuota,
  publishNodeQuotaError,
  useQuotaStore,
} from "../../store/quotaStore";
import {
  readResource,
  useModuleInvalidation,
  useResourceMeta,
} from "../../store/resourceStore";
import { ProviderBrandIcon } from "../BrandIcons";
import { readAgeLabel, resetLabel, stateLabel } from "../../store/gatewayLabels";
import {
  displayQuotaWindows,
  quotaSummary,
  resolveFamilyPools,
  resolvePrimaryRemainingPct,
  tierWeightingNote,
  visibleQuotaSources,
} from "../../store/quotaDisplay";
import { TruncatedText } from "../../ui";
import { cn } from "../../ui";

function compactWindowLabel(label: string) {
  return label
    .replace(/Claude\s*&\s*GPT/i, "Claude/GPT")
    .replace(/\s*·\s*/g, " ")
    .replace(/5\s*小时/, "5h")
    .replace(/7\s*天/, "7d")
    .replace(/30\s*天/, "30d");
}

function dotTone(pct: number | null, health: string, stale?: boolean) {
  if (health === "exhausted" || health === "needsLogin" || (pct !== null && pct <= 15)) return "bg-destructive";
  if (health === "partial" || health === "attention" || health === "cooldown" || stale || (pct !== null && pct <= 35)) return "bg-warn";
  if (health === "ok" || health === "ready") return "bg-ok";
  return "bg-muted-foreground/45";
}

function sourcePct(s: QuotaSource): number | null {
  return resolvePrimaryRemainingPct(s);
}

function useQuotaData() {
  const nodes = api.useWorkbench((s) => s.nodes);
  const selectedNodeId = api.useWorkbench((s) => s.selected?.nodeId);
  const pageNodeChoice = api.useWorkbench((s) => s.pageNodeChoice);
  const gatewayRevision = api.useWorkbench((s) => s.gatewayRevision);

  const onlineNodes = useMemo(
    () => Object.values(nodes).filter((n) => n.status === "online"),
    [nodes],
  );
  const targetNode = useMemo(() => {
    if (!onlineNodes.length) return undefined;
    return (
      onlineNodes.find((n) => n.config.nodeId === selectedNodeId) ??
      onlineNodes.find((n) => n.config.nodeId === pageNodeChoice) ??
      onlineNodes.find((n) => n.config.isLocal) ??
      onlineNodes[0]
    );
  }, [onlineNodes, selectedNodeId, pageNodeChoice]);

  const orderedOnlineNodes = useMemo(() => {
    if (!targetNode) return onlineNodes;
    return [targetNode, ...onlineNodes.filter((n) => n.config.nodeId !== targetNode.config.nodeId)];
  }, [onlineNodes, targetNode]);
  const onlineIdsKey = useMemo(
    () => JSON.stringify(orderedOnlineNodes.map(n => [n.config.nodeId, n.connectionGeneration])),
    [orderedOnlineNodes],
  );

  const targetNodeId = targetNode?.config.nodeId ?? "";
  const invalidationTick = useModuleInvalidation(targetNodeId, "quotas");
  const effectiveRev = `${gatewayRevision}#${invalidationTick}`;
  const quotasByNode = useQuotaStore((s) => s.byNode);

  const [fetchError, setFetchError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const refreshLock = useRef(false);
  const appliedRev = useRef(effectiveRev);
  const orderedIdsRef = useRef<string[]>([]);
  orderedIdsRef.current = orderedOnlineNodes.map((n) => n.config.nodeId);

  const fetchQuota = useCallback(
    async (force: boolean, invalidateExisting = force) => {
      if (refreshLock.current || (request.current && !request.current.signal.aborted)) return;
      const nodeIds = orderedIdsRef.current;
      if (!nodeIds.length) {
        clearQuotaStore();
        return;
      }
      if (invalidateExisting) {
        for (const nid of nodeIds) invalidateNodeQuotas(nid);
      }
      const currentTick = useResourceMeta.getState().invalidations[`${targetNodeId}::quotas`] ?? invalidationTick;
      const writeRev = `${gatewayRevision}#${currentTick}`;
      appliedRev.current = writeRev;

      if (!force) {
        const currentByNode = useQuotaStore.getState().byNode;
        const allSatisfied = nodeIds.every((nid) => {
          const storeEntry = currentByNode[nid];
          const resEntry = readResource<GatewayQuotasResponse>(nid, "quotas", writeRev);
          return Boolean(resEntry?.data || (storeEntry?.quota && !storeEntry.invalidatedAt && storeEntry.fetchedAt > 0));
        });
        if (allSatisfied) {
          setBusy(false);
          return;
        }
      }
      refreshLock.current = true;
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setBusy(true);
      try {
        const results = await Promise.allSettled(
          nodeIds.map(async (nid) => ({ nid, res: await api.loadGatewayQuotas(nid, signal) })),
        );
        if (signal.aborted) return;
        const errors: string[] = [];
        for (let i = 0; i < results.length; i++) {
          const nid = nodeIds[i];
          const item = results[i];
          if (item.status === "fulfilled") {
            publishNodeQuota(nid, writeRev, item.value.res);
            if (item.value.res.error) errors.push(item.value.res.error);
          } else {
            const msg = api.errorLabel(item.reason);
            publishNodeQuotaError(nid, msg);
            errors.push(msg);
          }
        }
        setFetchError(errors.length === nodeIds.length ? errors[0] : "");
      } catch (err) {
        if (!signal.aborted) setFetchError(api.errorLabel(err));
      } finally {
        if (request.current === controller) {
          request.current = undefined;
          refreshLock.current = false;
        }
        if (!signal.aborted) setBusy(false);
      }
    },
    [gatewayRevision, invalidationTick, targetNodeId],
  );

  useEffect(() => () => {
    request.current?.abort();
    request.current = undefined;
    refreshLock.current = false;
  }, [onlineIdsKey]);

  useEffect(() => {
    if (!targetNodeId) {
      setBusy(false);
      setFetchError("");
      return;
    }
    const revChanged = appliedRev.current !== effectiveRev;
    appliedRev.current = effectiveRev;
    void fetchQuota(revChanged, false);

    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchQuota(true, false);
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, [targetNodeId, onlineIdsKey, effectiveRev, fetchQuota]);

  const { sources, generatedAt, stale, effectiveError } = useMemo(() => {
    const collected: GatewayQuotasResponse[] = [];
    const errors: string[] = [];
    for (const n of orderedOnlineNodes) {
      const nid = n.config.nodeId;
      const entry = quotasByNode[nid];
      const quotaRes = entry?.quota ?? readResource<GatewayQuotasResponse>(nid, "quotas", effectiveRev)?.data;
      if (quotaRes) collected.push(quotaRes);
      if (entry?.error) errors.push(entry.error);
    }
    const merged = mergeOnlineQuotaSources(collected, (list) => visibleQuotaSources(list).sources);
    const targetQuotaErr = quotasByNode[targetNodeId]?.error || "";
    const resolvedErr =
      fetchError ||
      (collected.length === 0 ? targetQuotaErr || errors[0] || "" : "");
    return { ...merged, effectiveError: resolvedErr };
  }, [orderedOnlineNodes, quotasByNode, effectiveRev, fetchError, targetNodeId]);

  const fallback = !!targetNode && !!selectedNodeId && targetNodeId !== selectedNodeId;
  return { fallback, sources, onlineNodes, targetNode, busy, fetchError: effectiveError, stale, generatedAt, fetchQuota };
}

export const QuotaContext = createContext<ReturnType<typeof useQuotaData> | null>(null);

export function QuotaProvider({ children }: { children?: ReactNode }) {
  return <QuotaContext.Provider value={useQuotaData()}>{children}</QuotaContext.Provider>;
}

/** Viewport-clamped hover popover showing period labels, all sub-windows (5h/7d/30d), family breakdown & reset times. */
function QuotaHoverPopover({
  source,
  anchorRect,
  onClose,
}: {
  source: QuotaSource;
  anchorRect: DOMRect;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: Math.max(8, anchorRect.left),
    top: Math.max(8, anchorRect.bottom + 6),
  });

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const margin = 8;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const w = el.offsetWidth || 240;
    const h = el.offsetHeight || 160;
    const left = Math.max(margin, Math.min(anchorRect.left, vw - w - margin));
    const belowTop = anchorRect.bottom + 6;
    const aboveTop = anchorRect.top - h - 6;
    const top =
      belowTop + h <= vh - margin
        ? belowTop
        : aboveTop >= margin
          ? aboveTop
          : Math.max(margin, vh - h - margin);
    setPos({ left, top });
  }, [anchorRect]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [onClose]);

  const canonical = normalizeBrandId(source.id);
  const displayName = source.kind === "claude" ? "Claude Team" : source.name;
  const windows = displayQuotaWindows(
    source.id,
    source.summaryWindows ?? quotaSummary(source.id, source.pools).summaryWindows,
    source.pools,
  );
  const families = resolveFamilyPools(source.id, source.familyPools, source.summaryWindows, source.pools);
  const weighting = tierWeightingNote(source);
  const age = readAgeLabel(source.readAt);

  const content = (
    <div
      ref={popoverRef}
      role="tooltip"
      data-testid="quota-hover-tooltip"
      data-source={canonical}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-[120] max-h-[min(320px,calc(100vh-48px))] w-60 overflow-y-auto rounded-xl hairline bg-popover/98 p-2.5 text-xs text-popover-foreground shadow-xl backdrop-blur-sm syn-modal-in"
    >
      <div className="flex items-center gap-1.5 border-b pb-1.5">
        <ProviderBrandIcon id={canonical} className="size-3.5 shrink-0" />
        <TruncatedText text={displayName} className="min-w-0 flex-1 font-medium" />
        <span className="shrink-0 text-[10.5px] text-muted-foreground">{stateLabel(source.health)}</span>
      </div>

      {families.length > 0 && (
        <div className="mt-2 space-y-1">
          {families.map((f) => {
            const p7 = f.pct7d ?? f.primaryPct;
            return (
              <div key={f.familyId} className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-muted-foreground">
                  {f.label}
                  {f.periodLabel ? ` · ${f.periodLabel}` : ""}
                </span>
                <span className={cn("num font-medium", f.exhausted ? "text-destructive" : "text-foreground")}>
                  {p7 == null ? "—" : `${Math.round(p7)}%`}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {windows.length > 0 && (
        <div className="mt-2 space-y-1 border-t pt-1.5">
          {windows.map((w) => (
            <div key={w.id} className="flex items-center justify-between gap-2 text-[10.5px]">
              <TruncatedText text={w.label} className="min-w-0 flex-1 text-muted-foreground" />
              <span className="num shrink-0 font-medium">
                {w.leftPct == null ? "—" : `${Math.round(w.leftPct)}%`}
              </span>
              {w.resetsAt && (
                <span className="num shrink-0 text-[10px] text-muted-foreground/80">
                  {resetLabel(w.resetsAt)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {(weighting || age || source.stale) && (
        <div className="mt-2 border-t pt-1.5 text-[10px] text-muted-foreground">
          {weighting && <p>{weighting.title}</p>}
          {(age || source.stale) && (
            <p className={source.stale ? "text-warn" : undefined}>
              {age ? `更新于 ${age}` : "更新时间未知"}
              {source.stale ? " · 数据已过期" : ""}
            </p>
          )}
        </div>
      )}
    </div>
  );

  if (typeof document === "undefined" || !document.body) return content;
  return createPortal(content, document.body);
}

function ringStrokeTone(pct: number | null, health: string, inner = false) {
  if (health === "exhausted" || health === "needsLogin" || (pct !== null && pct <= 15)) return "stroke-destructive";
  if (health === "partial" || health === "cooldown" || (pct !== null && pct <= 35)) return "stroke-warn";
  if (inner && (health === "ok" || health === "ready")) return "stroke-foreground/55";
  return "stroke-foreground/80";
}

function ringTrackTone(pct: number | null, health: string) {
  if (pct === null) {
    if (health === "needsLogin") return "stroke-warn/45 dark:stroke-warn/55";
    return "stroke-foreground/25 dark:stroke-foreground/30";
  }
  if (pct === 0 || health === "exhausted") return "stroke-destructive/35";
  return "stroke-foreground/12";
}

interface QuotaRingSlice {
  id: string;
  label: string;
  pct: number | null;
}

export function extractQuotaRingSlices(s: QuotaSource): QuotaRingSlice[] {
  if (s.ringSlices?.length) {
    return s.ringSlices.map((r) => ({
      id: r.id,
      label: r.label,
      pct: r.remainingPct === null ? null : Math.max(0, Math.min(100, Math.round(r.remainingPct))),
    }));
  }
  const canonical = normalizeBrandId(s.id);
  if (canonical === "agy") {
    const families = resolveFamilyPools(s.id, s.familyPools, s.summaryWindows, s.pools);
    if (families.length >= 2) {
      return families.slice(0, 2).map((f) => {
        const pct = f.pct7d ?? f.primaryPct;
        return {
          id: f.familyId,
          label: f.label,
          pct: pct == null ? null : Math.max(0, Math.min(100, Math.round(pct))),
        };
      });
    }
  }
  const windows = displayQuotaWindows(
    s.id,
    s.summaryWindows ?? quotaSummary(s.id, s.pools).summaryWindows,
    s.pools,
  );
  if (windows.length >= 2) {
    const readable = windows.filter((w) => w.leftPct !== null);
    const chosen = readable.length >= 2 ? readable.slice(0, 2) : windows.slice(0, 2);
    return chosen.map((w) => ({
      id: w.id,
      label: compactWindowLabel(w.label),
      pct: w.leftPct === null ? null : Math.max(0, Math.min(100, Math.round(w.leftPct))),
    }));
  }
  if (windows.length === 1) {
    const w = windows[0];
    return [
      {
        id: w.id,
        label: compactWindowLabel(w.label),
        pct: w.leftPct === null ? null : Math.max(0, Math.min(100, Math.round(w.leftPct))),
      },
    ];
  }
  const pct = sourcePct(s);
  return [
    {
      id: "overall",
      label: "剩余",
      pct: pct === null ? null : Math.max(0, Math.min(100, Math.round(pct))),
    },
  ];
}

export function FloatingQuotaRings({
  onOpenUsage,
  className,
}: {
  onOpenUsage?: () => void;
  className?: string;
}) {
  const data = useContext(QuotaContext);
  const sources = data?.sources ?? [];
  const busy = data?.busy ?? false;
  const fetchError = data?.fetchError ?? "";
  const stale = data?.stale ?? false;
  const age = readAgeLabel(data?.generatedAt);
  const targetNode = data?.targetNode;
  const fetchQuota = data?.fetchQuota;
  const [hovered, setHovered] = useState<{ id: string; rect: DOMRect } | null>(null);

  const items = useMemo(
    () =>
      sources.map((s) => {
        const canonical = normalizeBrandId(s.id);
        const displayName = s.kind === "claude" ? "Claude" : s.name;
        const rings = extractQuotaRingSlices(s);
        const detail = rings
          .map((r) => `${r.label} ${r.pct === null ? "—" : `${r.pct}%`}`)
          .join(" · ");
        return { source: s, canonical, displayName, rings, detail };
      }),
    [sources],
  );

  const hoveredItem = hovered ? items.find((item) => item.source.id === hovered.id) : undefined;
  const statusLabelText = fetchError ? "额度读取失败" : stale ? "额度待更新" : "实时额度";
  const nodeSuffix =
    targetNode && ((data?.onlineNodes.length ?? 0) > 1 || data?.fallback)
      ? ` · ${targetNode.config.label}${data?.fallback ? "（当前机器离线）" : ""}`
      : "";
  const headerText = `${statusLabelText}${age ? ` · ${age}` : ""}${nodeSuffix}`;

  return (
    <div
      data-testid="floating-quota-rings"
      className={cn("rounded-xl bg-card px-2.5 py-2 dark:bg-secondary/60", className)}
    >
      <div className="flex items-center justify-between gap-1.5 text-[10px] text-muted-foreground">
        <span className={cn("min-w-0 truncate", fetchError && "text-warn")} title={hoveredItem ? `${hoveredItem.displayName} · ${hoveredItem.detail}` : (fetchError || headerText)} aria-live="polite">
          {hoveredItem ? (
            <span className="text-foreground/90">
              <span className="font-medium">{hoveredItem.displayName}</span>
              <span className="num text-muted-foreground"> · {hoveredItem.detail}</span>
            </span>
          ) : (
            <span>{headerText}</span>
          )}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {fetchQuota && (
            <button
              type="button"
              aria-label="刷新实时额度"
              title="刷新实时额度"
              disabled={busy || !targetNode}
              aria-busy={busy || undefined}
              onClick={() => void fetchQuota(true)}
              className="grid size-4 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-45"
            >
              <RefreshCw size={10} className={busy ? "animate-spin" : ""} />
            </button>
          )}
          {onOpenUsage && (
            <button
              type="button"
              aria-label="查看全部订阅额度"
              title="查看全部订阅额度"
              onClick={onOpenUsage}
              className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            >
              用量 <ArrowRight size={9} aria-hidden />
            </button>
          )}
        </div>
      </div>

      {items.length > 0 ? (
        <div
          className="mt-2 grid grid-cols-4 justify-items-center gap-1.5"
          onMouseLeave={() => setHovered(null)}
        >
          {items.map(({ source: s, canonical, displayName, rings, detail }) => {
            const dual = rings.length >= 2;
            const outer = rings[0];
            const inner = dual ? rings[1] : undefined;
            const outerRadius = dual ? 18.5 : 18;
            const outerStroke = dual ? 2.7 : 2.8;
            const innerRadius = 13.6;
            const innerStroke = 2.2;

            return (
              <button
                key={s.id}
                type="button"
                data-testid="floating-quota-ring"
                data-source={canonical}
                data-ring-count={rings.length}
                aria-label={`${displayName} ${detail}`}
                onMouseEnter={(e) => setHovered({ id: s.id, rect: e.currentTarget.getBoundingClientRect() })}
                onFocus={(e) => setHovered({ id: s.id, rect: e.currentTarget.getBoundingClientRect() })}
                onBlur={() => setHovered((prev) => (prev?.id === s.id ? null : prev))}
                onClick={onOpenUsage}
                className="group relative grid size-10 shrink-0 place-items-center rounded-full transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <svg viewBox="0 0 44 44" className="size-10" aria-hidden="true">
                  <circle
                    cx="22"
                    cy="22"
                    r={outerRadius}
                    fill="none"
                    strokeWidth={outerStroke}
                    strokeDasharray={outer.pct === null ? "2.5 2.5" : undefined}
                    className={ringTrackTone(outer.pct, s.health)}
                  />
                  {outer.pct !== null && (
                    <circle
                      cx="22"
                      cy="22"
                      r={outerRadius}
                      fill="none"
                      strokeWidth={outerStroke}
                      pathLength={100}
                      strokeDasharray={`${outer.pct === 0 ? 1.5 : outer.pct} 100`}
                      strokeLinecap={outer.pct >= 99.5 ? "butt" : "round"}
                      transform="rotate(-90 22 22)"
                      className={cn("transition-all", ringStrokeTone(outer.pct, s.health))}
                    />
                  )}
                  {inner && (
                    <>
                      <circle
                        cx="22"
                        cy="22"
                        r={innerRadius}
                        fill="none"
                        strokeWidth={innerStroke}
                        strokeDasharray={inner.pct === null ? "2.5 2.5" : undefined}
                        className={ringTrackTone(inner.pct, s.health)}
                      />
                      {inner.pct !== null && (
                        <circle
                          cx="22"
                          cy="22"
                          r={innerRadius}
                          fill="none"
                          strokeWidth={innerStroke}
                          pathLength={100}
                          strokeDasharray={`${inner.pct === 0 ? 1.5 : inner.pct} 100`}
                          strokeLinecap={inner.pct >= 99.5 ? "butt" : "round"}
                          transform="rotate(-90 22 22)"
                          className={cn("transition-all", ringStrokeTone(inner.pct, s.health, true))}
                        />
                      )}
                    </>
                  )}
                </svg>
                <span className="pointer-events-none absolute inset-0 grid place-items-center opacity-85 transition-opacity group-hover:opacity-100">
                  <ProviderBrandIcon id={canonical} className={dual ? "size-3.5" : "size-4"} />
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpenUsage}
          className="mt-1.5 flex w-full items-center justify-between text-[11px] text-muted-foreground hover:text-foreground"
        >
          <span>{busy ? "正在读取额度…" : "暂无可用额度读数"}</span>
        </button>
      )}
      {hoveredItem && hovered && (
        <QuotaHoverPopover
          source={hoveredItem.source}
          anchorRect={hovered.rect}
          onClose={() => setHovered(null)}
        />
      )}
    </div>
  );
}
