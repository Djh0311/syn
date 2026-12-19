import { type PointerEventHandler, type ReactNode, useState } from "react";
import {
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  GitBranch,
  GripVertical,
  Lock,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Star,
  Unlock,
} from "lucide-react";
import type { z } from "zod";
import { toast } from "sonner";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import {
  SafeSettings,
  resolveLennyAutoResume,
  type GatewayAccount,
  type GatewayRoutingResponse,
  type QuotaSource,
  type RenewalItem,
  type RoutingStrategyId,
  type ConversationThreadRecord,
} from "../../../shared/protocol";
import { applyWorkbenchEvent, errorLabel, governanceClient, useWorkbench } from "../../store/workbenchStore";
import { entryLabel, readAgeLabel, resetLabel, stateLabel } from "../../store/gatewayLabels";
import {
  displayQuotaWindows,
  isValidResetAt,
  planBadgeClass,
  quotaSummary,
  resolveDisplayPlanLabel,
  resolvePrimaryRemainingPct,
  resolveServablePct,
  tierWeightingNote,
} from "../../store/quotaDisplay";
import { healthDot, type AccountPoolGroup, type UnifiedAccountItem } from "../../store/accountDisplay";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { QuotaMeter } from "../../widgets/AccountCard/QuotaMeter";
import { ResetCardBadge, formatResetExpiry } from "../../widgets/AccountCard/ResetCardModal";
import { AlertBanner, AppleSortable, Bar, Btn, Card, Dot, Tag, TruncatedText, Switch, cn, reorderById } from "../../ui";
import { AccountRoutingSvgPanel, resolveAccountRoutedThreadsSummary } from "./InlineAccountRoutingSvg";
import { AccountQuotaRows } from "./AccountQuotaRows";
import { compactQuotaWindowLabel, POOL_MICRO_STRATEGIES, supportsAccountLogin } from "./usageHelpers";

type Account = z.infer<typeof GatewayAccount>;
type QuotaRow = QuotaSource["accounts"][number];

export type ResetCardTarget = {
  agent: string;
  email: string;
  label: string;
  plan?: string;
  resetCards: NonNullable<QuotaRow["resetCards"]>;
  windows?: { id: string; label: string; leftPct: number | null }[];
};

export type OpenMoreMenuState = {
  key: string;
  nodeId: string;
  triggerEl: HTMLButtonElement;
};

const OWNER_LABEL: Record<string, string> = {
  "syn-gateway": "续期：Syn 托管",
  magpie: "续期：外部托管",
  "claude-cli": "续期：官方命令行",
  external: "续期：外部管理",
};

export interface UsageAccountPoolSectionProps {
  nodeId: string;
  pool: AccountPoolGroup;
  density?: "comfortable" | "compact";
  isOpen: boolean;
  isHighlighted: boolean;
  showDisabled: boolean;
  routingData?: GatewayRoutingResponse;
  routingDisabled: boolean;
  arrangeDisabled: boolean;
  arrangeWhy?: string;
  online: boolean;
  busy: boolean;
  locked: boolean;
  loginRunning: boolean;
  refreshingClaude: boolean;
  pendingOps: Set<string>;
  openMoreMenuKey?: string;
  snapshotThreads: readonly ConversationThreadRecord[];
  agentFor: (id: string) => string;
  quotaMessage: (key: string) => ReactNode;
  resolveItemHealth: (item: UnifiedAccountItem, fallbackReadAt?: string | null) => {
    label: string;
    dot: string;
    issue: boolean;
    effectiveState: string;
  };
  resolveRenewal: (item: UnifiedAccountItem) => RenewalItem | undefined;
  resolveTopThreads: (item: UnifiedAccountItem) => { threadId: string; title: string; tokens: number }[];
  onTogglePool: () => void;
  onOpenLogin: (agent: string) => void;
  onRefreshQuota: (agent: string) => void;
  onRefreshClaude: () => void;
  onOpenClaudeLogin: () => void;
  onSetStrategy: (engine: "agy" | "codex", strategy: RoutingStrategyId) => void;
  onSetFirst: (engine: "agy" | "codex", user: string) => void;
  onMoveOrder: (engine: "agy" | "codex", user: string, delta: number) => void;
  onReorderOrder: (engine: "agy" | "codex", nextOrder: string[]) => void;
  onToggleVendorAutoSwitch?: (poolId: string, nextEnabled: boolean) => void;
  onToggleAccountAutoSwitch?: (provider: string, account: string, nextEnabled: boolean) => void;
  onToggleLock: (key: string, acc: Account) => void;
  onSetPreferred: (key: string, acc: Account) => void;
  onTogglePoolMembership: (acc: Account, nextRemoved: boolean, opKey: string) => void;
  onRelogin: (acc: Account) => void;
  onOpenResetCard: (target: ResetCardTarget) => void;
  onToggleMoreMenu: (state: OpenMoreMenuState) => void;
  onOpenThread: (threadId: string) => void;
}

const getItemKey = (item: UnifiedAccountItem) => item.key;

function canonicalAutoSwitchProvider(rawId: string): string {
  const brand = normalizeBrandId(rawId);
  if (brand === "agy") return "antigravity";
  return brand && brand !== "unknown" ? brand : rawId.trim().toLowerCase().replace(/^plugin:/, "");
}

function resolveVendorAutoSwitchEnabled(
  vendorAutoSwitch: Record<string, boolean> | undefined,
  poolId: string,
): boolean {
  if (!vendorAutoSwitch) return true;
  const canonical = canonicalAutoSwitchProvider(poolId);
  if (canonical in vendorAutoSwitch) return vendorAutoSwitch[canonical] !== false;
  if (poolId in vendorAutoSwitch) return vendorAutoSwitch[poolId] !== false;
  const lower = poolId.toLowerCase();
  if (lower in vendorAutoSwitch) return vendorAutoSwitch[lower] !== false;
  return true;
}

function resolveAccountAutoSwitchEnabled(
  acc: Account | undefined,
  routingData: GatewayRoutingResponse | undefined,
  agent: string,
  email: string,
): boolean {
  if (typeof acc?.autoSwitchEnabled === "boolean") return acc.autoSwitchEnabled;
  const excluded = routingData?.autoSwitchExcluded;
  if (!excluded?.length) return true;
  const targetProvider = canonicalAutoSwitchProvider(agent);
  const targetAccount = email.trim().toLowerCase();
  return !excluded.some(
    (entry) =>
      canonicalAutoSwitchProvider(entry.provider) === targetProvider &&
      entry.account.trim().toLowerCase() === targetAccount,
  );
}

export function UsageAccountPoolSection(props: UsageAccountPoolSectionProps) {
  const {
    nodeId,
    pool,
    density = "comfortable",
    isOpen,
    isHighlighted,
    showDisabled,
    routingData,
    routingDisabled,
    arrangeDisabled,
    arrangeWhy,
    online,
    busy,
    locked,
    loginRunning,
    refreshingClaude,
    pendingOps,
    openMoreMenuKey,
    snapshotThreads,
    agentFor,
    quotaMessage,
    resolveItemHealth,
    resolveRenewal,
    resolveTopThreads,
    onTogglePool,
    onOpenLogin,
    onRefreshQuota,
    onRefreshClaude,
    onOpenClaudeLogin,
    onSetStrategy,
    onSetFirst,
    onMoveOrder,
    onReorderOrder,
    onToggleVendorAutoSwitch,
    onToggleAccountAutoSwitch,
    onToggleLock,
    onSetPreferred,
    onTogglePoolMembership,
    onRelogin,
    onOpenResetCard,
    onToggleMoreMenu,
    onOpenThread,
  } = props;

  const [expandedRoutingKeys, setExpandedRoutingKeys] = useState<Record<string, boolean>>({});
  const [enablingGlobalAutoResume, setEnablingGlobalAutoResume] = useState(false);
  const rawAutoResumeSettings = useWorkbench((s) => s.nodes[nodeId]?.snapshot?.settings?.lennyAutoResume);
  const globalAutoResumeEnabled = resolveLennyAutoResume(rawAutoResumeSettings).enabled;

  const enableGlobalAutoResume = async (quiet = false) => {
    const client = governanceClient(nodeId);
    if (typeof client?.updateSettings !== "function") return;
    setEnablingGlobalAutoResume(true);
    try {
      const updated = await client.updateSettings({ lennyAutoResume: { enabled: true } });
      applyWorkbenchEvent(nodeId, { type: "settings-updated", settings: SafeSettings.parse(updated) });
      if (!quiet) toast.success("已开启全局自动续跑");
    } catch (err) {
      toast.error(errorLabel(err));
    } finally {
      setEnablingGlobalAutoResume(false);
    }
  };
  const compact = density === "compact";
  const qSrc = pool.qSource;
  const poolPct = qSrc ? resolvePrimaryRemainingPct(qSrc) : null;
  const weighting = qSrc ? tierWeightingNote(qSrc) : null;
  const age = qSrc ? readAgeLabel(qSrc.readAt) : null;
  const orderedPoolWindows =
    qSrc && (qSrc.pools.length > 0 || pool.id === "agy")
      ? displayQuotaWindows(
          qSrc.id,
          qSrc.pools.map((w) => ({
            id: w.id,
            label: w.label,
            leftPct: w.remainingPct,
            resetsAt: w.resetText ?? w.resetsAt,
          })),
        )
      : [];
  const anyPoolReset = orderedPoolWindows.some((w) => isValidResetAt(w.resetsAt) && !w.resetsAt.includes("各账号"));
  const isRoutedEngine = pool.id === "agy" || pool.id === "codex";
  const engineId = isRoutedEngine ? (pool.id as "agy" | "codex") : undefined;
  const supportsAutoSwitch = !pool.isClaude && pool.id !== "opencode" && pool.id !== "omp" && pool.id !== "apikey";
  const vendorAutoSwitchEnabled = resolveVendorAutoSwitchEnabled(routingData?.vendorAutoSwitch, pool.id);
  const currentStrategy = engineId && routingData ? routingData[engineId].strategy : "";
  const routingOrder = pool.routingEngine?.accounts.map((r) => r.user) ?? [];
  const routingUsers = routingOrder.map((u) => u.toLowerCase());
  const orderableUserByKey = new Map<string, string>();
  for (const item of pool.items) {
    const rr = item.routingRow;
    if (!engineId || !rr || item.isDisabled) continue;
    const idx = routingUsers.indexOf(rr.user.toLowerCase());
    if (idx >= 0) orderableUserByKey.set(item.key, routingOrder[idx]);
  }

  const handleCardReorder = (activeKey: string, overKey: string) => {
    const fromUser = orderableUserByKey.get(activeKey);
    const toUser = orderableUserByKey.get(overKey);
    if (!engineId || arrangeDisabled || !fromUser || !toUser || fromUser === toUser) return;
    onReorderOrder(engineId, reorderById(routingOrder, fromUser, toUser));
  };

  return (
    <Card
      id={`quota-src-${nodeId}-${pool.id}`}
      data-testid="account-group"
      data-source={pool.id}
      data-density={density}
      data-focused={isHighlighted ? "true" : undefined}
      className={cn(
        "@container scroll-mt-4 transition-shadow",
        compact ? "space-y-2 p-3" : "space-y-2.5 p-3.5",
        isHighlighted && "ring-2 ring-primary/50",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <ProviderBrandIcon id={pool.id} className="size-4 shrink-0" />
        <h3 className="text-[13px] font-semibold text-foreground">{pool.displayName}</h3>
        {pool.isClaude && <Tag>官方直连</Tag>}
        {qSrc && <Dot c={healthDot(qSrc.health, qSrc.stale)} />}
        {poolPct !== null && <span className="num text-xs font-semibold text-foreground">{Math.round(poolPct)}%</span>}
        {qSrc && <Tag>{qSrc.stale && qSrc.health === "unknown" ? "读数较旧" : stateLabel(qSrc.health)}</Tag>}
        {weighting && (
          <span
            data-testid="quota-tier-weighted"
            className="rounded bg-accent/70 px-1.5 py-0.5 text-[10px] text-muted-foreground"
            title={weighting.title}
          >
            {weighting.label}
          </span>
        )}
        <span className="num text-[11px] text-muted-foreground">
          {pool.items.length} 账号{!showDisabled && pool.disabledCount > 0 ? ` · ${pool.disabledCount} 已停用` : ""}
        </span>
        {age && (
          <span className={cn("text-[11px]", qSrc?.stale ? "text-warn" : "text-muted-foreground")}>
            {qSrc?.stale ? "读于 " : "更新于 "}
            {age}
          </span>
        )}

        {/* 多号池标题内联微策略胶囊：[均衡消耗 / 优先用满 / 固定主力] */}
        {engineId && routingData && (
          <div
            role="group"
            aria-label={`${pool.displayName} 号池微策略`}
            data-testid={`pool-micro-strategy-${pool.id}`}
            className="inline-flex items-center rounded-lg hairline bg-secondary/65 p-0.5"
          >
            {POOL_MICRO_STRATEGIES.map((st) => {
              const active = currentStrategy === st.value;
              return (
                <button
                  key={st.value}
                  type="button"
                  data-testid={`pool-strategy-pill-${pool.id}-${st.value}`}
                  aria-pressed={active}
                  disabled={routingDisabled}
                  title={st.title}
                  onClick={() => !active && onSetStrategy(engineId, st.value)}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-[10.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                    active
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {st.label}
                </button>
              );
            })}
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {supportsAutoSwitch && (
            <div className="inline-flex shrink-0 items-center gap-1.5 rounded-lg hairline bg-secondary/45 px-2 py-0.5 text-[11px]">
              <span className={cn(vendorAutoSwitchEnabled ? "text-foreground/90" : "text-muted-foreground")}>
                自动换号
              </span>
              <Switch
                size="sm"
                checked={vendorAutoSwitchEnabled}
                data-testid={`vendor-auto-switch-${pool.id}`}
                aria-label={`${pool.displayName} 自动换号`}
                title={
                  vendorAutoSwitchEnabled
                    ? `关闭 ${pool.displayName} 自动换号（手动切换仍可用）`
                    : `开启 ${pool.displayName} 自动换号`
                }
                disabled={routingDisabled}
                onCheckedChange={(next) => {
                  onToggleVendorAutoSwitch?.(pool.id, next);
                  if (next && !globalAutoResumeEnabled) {
                    void enableGlobalAutoResume(true);
                  }
                }}
              />
              {!globalAutoResumeEnabled && (
                <button
                  type="button"
                  data-testid={`global-auto-resume-off-${pool.id}`}
                  disabled={routingDisabled || enablingGlobalAutoResume}
                  onClick={() => void enableGlobalAutoResume(false)}
                  className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn transition-colors hover:bg-warn/25 disabled:cursor-not-allowed disabled:opacity-50"
                  title="历史设置中全局自动续跑已关闭，点击立即开启以使厂商自动换号生效"
                >
                  全局自动续跑已关（点击开启）
                </button>
              )}
            </div>
          )}
          {pool.isClaude ? (
            <>
              <Btn size="xs" variant="outline" disabled={!online} onClick={onOpenClaudeLogin}>
                在终端里登录
              </Btn>
              <Btn
                size="xs"
                variant="outline"
                loading={refreshingClaude}
                disabled={busy || refreshingClaude || !online}
                onClick={onRefreshClaude}
              >
                刷新额度
              </Btn>
            </>
          ) : (
            <>
              <Btn
                size="xs"
                variant="outline"
                disabled={locked || loginRunning}
                onClick={() => onOpenLogin(agentFor(pool.id))}
              >
                <Plus size={11} aria-hidden />
                添加
              </Btn>
              <Btn
                size="xs"
                title={`刷新 ${pool.displayName} 的额度`}
                disabled={locked}
                onClick={() => onRefreshQuota(agentFor(pool.id))}
              >
                <RefreshCw size={12} aria-hidden />
              </Btn>
            </>
          )}
          {pool.items.length > 0 && (
            <Btn size="xs" data-testid={`toggle-accounts-${pool.id}`} aria-expanded={isOpen} onClick={onTogglePool}>
              <span>{isOpen ? "收起" : `展开 ${pool.items.length} 个账号`}</span>
              <ChevronDown size={12} className={cn("transition-transform", isOpen && "rotate-180")} />
            </Btn>
          )}
        </div>
      </div>

      {qSrc?.note && <p className="text-xs text-muted-foreground">{qSrc.note}</p>}
      {quotaMessage(agentFor(pool.id))}
      {engineId && pool.routingEngine?.error && <AlertBanner variant="warning" compact>{pool.routingEngine.error}</AlertBanner>}

      {orderedPoolWindows.length > 0 && (
        <div
          className={cn(
            "grid grid-cols-2 items-start rounded-lg bg-sidebar/45 sm:grid-cols-4",
            compact ? "gap-1.5 p-1.5" : "gap-2 p-2",
          )}
        >
          {orderedPoolWindows.map((w) => (
            <QuotaMeter
              key={w.id}
              windowId={w.id}
              compact
              reserveResetSlot={anyPoolReset}
              label={compactQuotaWindowLabel(w.label)}
              pct={w.leftPct}
              reset={w.resetsAt}
            />
          ))}
        </div>
      )}

      {isOpen && pool.items.length > 0 && (
        <div
          data-testid="account-pool-grid"
          className={cn(
            "grid grid-cols-1 @[680px]:grid-cols-2 @[1050px]:grid-cols-3",
            compact ? "gap-2" : "gap-3",
          )}
        >
          <AppleSortable
            layout="grid"
            items={pool.items}
            getId={getItemKey}
            dragHandleOnly
            disabled={arrangeDisabled || !engineId}
            isItemLocked={(key) => !orderableUserByKey.has(key)}
            onReorder={(_next, activeKey, overKey) => handleCardReorder(activeKey, overKey)}
            itemClassName="min-w-0"
            className="!contents"
            renderItem={(item, ctx) => {
              const acc = item.gatewayAccount;
              const q = item.quotaRow;
              const rr = item.routingRow;
              const accountAutoSwitchEnabled = resolveAccountAutoSwitchEnabled(acc, routingData, item.agent, item.email);
              const health = resolveItemHealth(item, qSrc?.readAt);
              const rawPlanValue = q?.planLabel ?? q?.planTier ?? q?.plan ?? rr?.planLabel ?? rr?.planTier ?? rr?.plan;
              const plan = resolveDisplayPlanLabel({
                planLabel: q?.planLabel ?? rr?.planLabel,
                planTier: q?.planTier ?? rr?.planTier,
                plan: q?.plan ?? rr?.plan,
                hasQuotaOrAccount: Boolean(!item.isDisabled && (q || acc || rr)),
              });
              const orderedWindows =
                q && (q.windows.length > 0 || (q.summaryWindows?.length ?? 0) > 0)
                  ? displayQuotaWindows(pool.id, q.summaryWindows ?? quotaSummary(pool.id, q.windows).summaryWindows, q.windows)
                  : [];
              const servablePct = q ? resolveServablePct(q) : rr ? resolveServablePct(rr) : null;
              const isPartial = health.effectiveState === "partial";
              const isNeedsLogin = health.effectiveState === "needsLogin";
              const resetCards = q?.resetCards && q.resetCards.count > 0 ? q.resetCards : undefined;
              const resetWindows = orderedWindows.map((w) => ({
                id: w.id,
                label: compactQuotaWindowLabel(w.label),
                leftPct: w.leftPct,
              }));
              const earliestExp = resetCards ? formatResetExpiry(resetCards.until ?? resetCards.cards[0]?.until) : undefined;
              const matchedRenewal = resolveRenewal(item);
              const topThreads = resolveTopThreads(item);
              const routedSummary = resolveAccountRoutedThreadsSummary({
                agent: item.agent,
                email: item.email,
                alias: acc?.alias,
                threads: snapshotThreads,
                fallbackTopThreads: topThreads,
              });
              const routedThreads = routedSummary.items;
              const activeRoutedCount = routedSummary.liveTotal;
              const routingOpen = Boolean(expandedRoutingKeys[item.key]);
              const routeIdx = engineId && rr ? routingUsers.findIndex((u) => u === rr.user.toLowerCase()) : -1;
              const canOrderCard = Boolean(engineId && rr && !item.isDisabled && routeIdx >= 0);
              const canDragCard = canOrderCard && !arrangeDisabled && !ctx.locked;
              const { onPointerDown: cardPointerDown, ...gripKeyboardProps }: Record<string, unknown> = canDragCard
                ? ctx.handleProps
                : {};
              const warn = rr?.skipReasons?.length
                ? "暂时跳过 · " + rr.skipReasons.join("，")
                : rr?.exhaustedUntil
                  ? "预计恢复 " + resetLabel(rr.exhaustedUntil)
                  : "";
              const storageRenewalTitle = acc
                ? [
                    acc.storage ? (acc.storage === "vault" ? "Syn 加密保存" : "外部保存") : null,
                    acc.renewalNote ?? (acc.nativeRefresh ? "网关持有授权" : OWNER_LABEL[acc.renewalOwner ?? ""] ?? "续期：未设置"),
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : undefined;
              return (
                <div
                  key={item.key}
                  data-testid="gateway-account-card"
                  data-pool-removed={Boolean(acc?.poolRemoved || item.isDisabled)}
                  data-status={health.issue ? "issue" : "ok"}
                  data-effective-state={health.effectiveState}
                  onPointerDown={cardPointerDown as PointerEventHandler<HTMLDivElement> | undefined}
                  className={cn(
                    "flex h-full min-w-0 flex-col rounded-xl hairline bg-card/90 text-xs transition-colors hover:border-ring/40",
                    compact ? "gap-1.5 p-2.5" : "gap-2 p-3",
                    item.isDisabled && "opacity-75",
                    ctx.isDragging && "border-primary/70 bg-accent/50",
                  )}
                >
                  <div className="space-y-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {canOrderCard && (
                        <span
                          ref={canDragCard ? ctx.setActivatorNodeRef : undefined}
                          {...gripKeyboardProps}
                          className={cn(
                            "inline-flex shrink-0 items-center gap-0.5 rounded text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring",
                            canDragCard && "cursor-grab active:cursor-grabbing",
                          )}
                          title={arrangeWhy ?? "拖拽调整分流顺序"}
                        >
                          <GripVertical size={12} aria-hidden />
                          <span className={cn("num rounded px-1.5 py-0.5 text-[10.5px] font-semibold",routeIdx ? "bg-secondary" : "bg-primary text-primary-foreground")}>
                            #{routeIdx + 1}
                          </span>
                        </span>
                      )}
                      <ProviderBrandIcon id={normalizeBrandId(pool.id)} className="size-3.5 shrink-0" />
                      <span className="sr-only">{entryLabel(item.agent)}</span>
                      <Dot c={health.dot} />
                      <div className="flex min-w-0 flex-1 items-baseline gap-1">
                        <TruncatedText
                          as="span"
                          text={item.displayName}
                          title={acc?.alias ? `${item.displayName} · ${item.email}` : item.email}
                          className="min-w-0 font-medium text-foreground"
                        />
                      </div>
                      {canOrderCard && engineId && rr && (
                        <Btn
                          size="xs"
                          className="px-1"
                          disabled={arrangeDisabled || rr.first || routeIdx === 0}
                          onClick={() => onSetFirst(engineId, rr.user)}
                          title={arrangeWhy ?? (rr.first ? "已经是首选账号" : "置顶：设为首选")}
                        >
                          <ArrowUpToLine size={11} aria-hidden />
                          <span className="sr-only">置顶</span>
                        </Btn>
                      )}
                      {item.canManage && acc && (
                        <Switch size="md" checked={!acc.poolRemoved} data-testid="account-pool-toggle"
                          disabled={!online || pendingOps.has(`pool:${item.key}`)}
                          label={acc.poolRemoved ? "重新启用" : "停用"}
                          title={acc.poolRemoved ? "将这个账号放回号池" : "停用并移出号池，保留账号和历史对话"}
                          onCheckedChange={enabled => onTogglePoolMembership(acc, !enabled, `pool:${item.key}`)}
                        />
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {plan && (
                        <Tag
                          className={cn(
                            "max-w-full [white-space:normal] px-1.5 py-0 text-[10px] font-medium [overflow-wrap:anywhere]",
                            planBadgeClass(plan === "档位待同步" ? undefined : rawPlanValue, pool.id),
                          )}
                        >
                          {plan}
                        </Tag>
                      )}
                      <span
                        title={health.label}
                        className={cn(
                          "min-w-0 text-[10.5px] [overflow-wrap:anywhere]",
                          isNeedsLogin
                            ? "text-destructive"
                            : isPartial
                              ? "text-warn"
                              : health.issue
                                ? item.isDisabled
                                  ? "text-muted-foreground"
                                  : "text-warn"
                                : "text-muted-foreground",
                        )}
                      >
                        {health.label}
                      </span>
                      {(acc?.preferred || rr?.first) && (
                        <Tag className="border-ok/40 px-1.5 py-0 text-[10px] text-ok">首选</Tag>
                      )}
                      {acc?.locked && (
                        <span data-testid="account-locked-badge">
                          <Tag className="border-warn/40 bg-warn/10 px-1.5 py-0 text-[10px] text-warn">已锁定</Tag>
                        </span>
                      )}
                      {isNeedsLogin && (
                        <Tag className="border-destructive/40 bg-destructive/10 px-1.5 py-0 text-[10px] text-destructive">
                          待重登
                        </Tag>
                      )}
                      {matchedRenewal && (
                        <Tag
                          data-testid="account-renewal-due"
                          className="px-1.5 py-0 text-[10px]"
                          title={`${matchedRenewal.name}${matchedRenewal.alertReason ? " · " + matchedRenewal.alertReason : ""}`}
                        >
                          到期 {matchedRenewal.nextDueDate}
                        </Tag>
                      )}
                    </div>
                  </div>

                  {orderedWindows.length > 0 ? (
                    <AccountQuotaRows source={pool.id} windows={orderedWindows} />
                  ) : servablePct !== null ? (
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <Bar
                          pct={Math.max(0, Math.min(100, servablePct))}
                          c={
                            isPartial
                              ? "bg-warn"
                              : servablePct <= 15
                                ? "bg-destructive"
                                : servablePct <= 35
                                  ? "bg-warn"
                                  : "bg-ok"
                          }
                        />
                      </div>
                      <span
                        className={cn(
                          "num shrink-0 text-right text-[10.5px]",
                          isPartial ? "font-medium text-warn" : "text-muted-foreground",
                        )}
                      >
                        剩 {Math.round(servablePct)}%
                      </span>
                    </div>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">
                      {item.isDisabled ? "已停用 · 不刷新额度" : "暂无窗口额度读数"}
                    </p>
                  )}

                  {(rr || warn) && (
                    <div className="flex flex-wrap items-center gap-2 text-[10.5px] leading-tight text-muted-foreground">
                      {rr && (
                        <span title="今日 / 近 7 天的调用次数">
                          今日 <b className="num font-medium text-foreground/90">{rr.today}</b> · 7天{" "}
                          <b className="num font-medium text-foreground/90">{rr.week}</b>
                          {rr.bound > 0 && ` · 使用中 ${rr.bound}`}
                        </span>
                      )}
                      {warn && <TruncatedText as="span" text={warn} className="text-warn" />}
                    </div>
                  )}

                  {/* 标志性交互：每张账号卡自带小「分流」按钮，点击原地展开 SVG 贝塞尔连线分流视图 */}
                  {routingOpen && (
                    <AccountRoutingSvgPanel
                      accountLabel={item.displayName}
                      threads={routedThreads}
                      totalCount={routedSummary.boundTotal}
                      liveCount={routedSummary.liveTotal}
                      usingFallback={routedSummary.usingFallback}
                      onOpenThread={onOpenThread}
                    />
                  )}

                  {supportsAutoSwitch && (
                    <div
                      data-testid="account-auto-switch-row"
                      className={cn(
                        "mt-auto flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-0.5 text-[11px]",
                        !vendorAutoSwitchEnabled && "opacity-75",
                      )}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground">参与自动换号</span>
                        {!vendorAutoSwitchEnabled && (
                          <span className="rounded bg-secondary/70 px-1 py-0 text-[10px] text-muted-foreground">
                            厂商总开关已关
                          </span>
                        )}
                      </div>
                      <Switch
                        size="sm"
                        checked={accountAutoSwitchEnabled}
                        data-testid="account-auto-switch-toggle"
                        aria-label={`${item.displayName} 参与自动换号`}
                        title={
                          !vendorAutoSwitchEnabled
                            ? "厂商自动换号总开关已关，仍可预先设置该账号是否参与自动换号"
                            : accountAutoSwitchEnabled
                              ? "允许自动换号选中该账号"
                              : "已禁止自动换号选中该账号（仍可手动切换）"
                        }
                        disabled={routingDisabled}
                        onCheckedChange={(next) => onToggleAccountAutoSwitch?.(item.agent, item.email, next)}
                      />
                    </div>
                  )}

                  {resetCards && (
                    <div
                      data-testid="account-reset-card-row"
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-0.5",
                        !supportsAutoSwitch && "mt-auto",
                      )}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <ResetCardBadge resetCards={resetCards} />
                        {earliestExp && (
                          <span className={cn("text-[10.5px] leading-tight", earliestExp.urgent ? "text-warn" : "text-muted-foreground")}>
                            {earliestExp.text}
                          </span>
                        )}
                      </div>
                      <Btn
                        size="xs"
                        variant="outline"
                        data-testid="use-reset-card-btn"
                        className="shrink-0 whitespace-nowrap"
                        disabled={locked}
                        title="消耗 1 张重置卡"
                        onClick={() =>
                          onOpenResetCard({
                            agent: item.agent,
                            email: item.email,
                            label: item.displayName,
                            plan: plan ?? undefined,
                            resetCards,
                            windows: resetWindows,
                          })
                        }
                      >
                        <RotateCcw size={11} aria-hidden />
                        用重置卡
                      </Btn>
                    </div>
                  )}

                  <div
                    className={cn(
                      "flex flex-wrap items-center border-t pt-1.5",
                      !supportsAutoSwitch && !resetCards && "mt-auto",
                      compact ? "gap-1" : "gap-1.5",
                    )}
                    data-testid="account-card-actions"
                  >
                    <div className="mr-auto flex shrink-0 items-center gap-0.5">
                      {canOrderCard && engineId && rr && (
                        <>
                          <Btn
                            size="xs"
                            className="px-1"
                            disabled={arrangeDisabled || routeIdx === 0}
                            onClick={() => onMoveOrder(engineId, rr.user, -1)}
                            title={arrangeWhy ?? "上移一位"}
                          >
                            <ChevronUp size={12} aria-hidden />
                            <span className="sr-only">上移</span>
                          </Btn>
                          <Btn
                            size="xs"
                            className="px-1"
                            disabled={arrangeDisabled || routeIdx === routingUsers.length - 1}
                            onClick={() => onMoveOrder(engineId, rr.user, 1)}
                            title={arrangeWhy ?? "下移一位"}
                          >
                            <ChevronDown size={12} aria-hidden />
                            <span className="sr-only">下移</span>
                          </Btn>
                        </>
                      )}
                      {item.canManage && acc ? (
                        <>
                          <Btn
                            size="xs"
                            className={cn("px-1", !acc.locked && "opacity-55 hover:opacity-100")}
                            data-testid="account-lock-btn"
                            pressed={Boolean(acc.locked)}
                            disabled={!online || pendingOps.has(`lock:${item.key}`) || (!acc.locked && acc.poolRemoved)}
                            title={
                              pool.id === "agy"
                                ? acc.locked
                                  ? "已锁定账号（AGY 仅对新开对话生效；进行中的 AGY 对话保持原账号绑定、绝不中途切换）· 点击解锁"
                                  : "锁定此账号：仅对新开对话生效；进行中的 AGY 对话保持原账号绑定、绝不中途切换"
                                : acc.locked
                                  ? "已手动锁定：不自动切换同来源其他账号 · 点击解锁"
                                  : "手动锁定此账号：新请求固定使用该账号，不自动切号"
                            }
                            onClick={() => onToggleLock(item.key, acc)}
                          >
                            {acc.locked ? (
                              <Lock size={12} aria-hidden className="text-warn" />
                            ) : (
                              <Unlock size={12} aria-hidden className="text-muted-foreground" />
                            )}
                            <span className="sr-only">{acc.locked ? "解锁账号" : "锁定账号"}</span>
                          </Btn>
                          {!(canOrderCard && engineId && rr) && (
                            <Btn
                              size="xs"
                              className="px-1"
                              disabled={!online || pendingOps.has(`pref:${item.key}`) || acc.preferred}
                              title={acc.preferred ? "已经是首选账号" : "设为首选"}
                              onClick={() => onSetPreferred(item.key, acc)}
                            >
                              <Star size={12} aria-hidden className={acc.preferred ? "fill-current text-warn" : ""} />
                              <span className="sr-only">{acc.preferred ? "首选" : "设首选"}</span>
                            </Btn>
                          )}
                        </>
                      ) : (
                        <>
                          {acc?.locked && <Lock size={12} aria-label="已锁定" className="text-warn" />}
                          {acc?.preferred && <Star size={12} aria-label="首选" className="fill-current text-warn" />}
                        </>
                      )}
                      {acc && (
                        <span
                          data-testid="renewal-owner"
                          title={storageRenewalTitle}
                          aria-label={storageRenewalTitle}
                          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground/65 hover:text-foreground"
                        >
                          <ShieldCheck size={11} aria-hidden />
                        </span>
                      )}
                    </div>

                    {item.canManage && acc && (
                      <>
                        {supportsAccountLogin(acc.agent) && (acc.needsReauth || isNeedsLogin || q?.state === "needsLogin") && (
                          <Btn
                            size="xs"
                            variant="solid"
                            className="shrink-0 whitespace-nowrap"
                            disabled={locked || loginRunning}
                            onClick={() => onRelogin(acc)}
                          >
                            重新登录
                          </Btn>
                        )}
                        <button
                          type="button"
                          data-testid="account-more-menu"
                          aria-label="更多账号操作"
                          aria-haspopup="menu"
                          aria-expanded={openMoreMenuKey === item.key}
                          onClick={(e) =>
                            onToggleMoreMenu({
                              key: item.key,
                              nodeId,
                              triggerEl: e.currentTarget,
                            })
                          }
                          className="inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground"
                        >
                          <MoreHorizontal size={12} aria-hidden />
                          <span className={compact ? "sr-only" : undefined}>更多</span>
                        </button>
                      </>
                    )}
                      <Btn
                        size="xs"
                        variant={routingOpen ? "solid" : "outline"}
                        pressed={routingOpen}
                        data-testid="account-routing-btn"
                        className="shrink-0 whitespace-nowrap"
                        aria-expanded={routingOpen}
                        title="查看这个账号关联的对话"
                        onClick={() =>
                          setExpandedRoutingKeys((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                        }
                      >
                        <GitBranch size={11} aria-hidden />
                        <span>分流</span>
                        {activeRoutedCount > 0 && <span className="num rounded bg-secondary px-1 text-foreground">{activeRoutedCount}</span>}
                      </Btn>
                  </div>

                  {quotaMessage(item.agent + ":" + item.email)}
                  {acc?.scopeNote && <AlertBanner compact variant="warning">{acc.scopeNote}</AlertBanner>}
                </div>
              );
            }}
          />
        </div>
      )}
    </Card>
  );
}
