import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, GripVertical, Lock } from "lucide-react";
import { toast } from "sonner";
import {
  type ApiKeyGroupModelOrderEntry,
  type ApiKeyGroupPolicy,
  type ApiKeyGroupPolicyUpdateResult,
  type ApiKeyProviderPublic,
} from "../../../shared/contracts/apiKeyProviders";
import { isEligibleAutoPureLaborModel, isEligibleAutoPureLaborProvider, type BillingPolicy } from "../../../shared/contracts/paidBillingPolicy";
import { resolvePureLaborDefaultsHotConfig, type ResolvedPureLaborDefaultsHotConfig } from "../../../shared/contracts/unifiedConfig";
import * as api from "../../store/workbenchStore";
import { AppleSortable, Tag, cn } from "../../ui";

export interface PureLaborModelOrderBarProps {
  nodeId: string;
  providers: readonly ApiKeyProviderPublic[];
  policy?: ApiKeyGroupPolicy;
  billingPolicy?: BillingPolicy;
  pureLaborDefaults?: ResolvedPureLaborDefaultsHotConfig;
  disabled?: boolean;
  onPolicyUpdated?: (nextPolicy: ApiKeyGroupPolicy) => void;
}

interface OrderChipItem {
  id: string;
  entry: ApiKeyGroupModelOrderEntry;
  displayLabel: string;
  effortLabel?: string;
}

function formatEffortLabel(effort?: string): string | undefined {
  if (!effort) return undefined;
  const lower = effort.trim().toLowerCase();
  if (lower === "xhigh") return "xHigh";
  if (lower === "high") return "High";
  if (lower === "medium") return "Medium";
  if (lower === "low") return "Low";
  return effort.trim();
}

function humanizeModelLabel(modelId: string, displayNameById: ReadonlyMap<string, string>): string {
  const mapped = displayNameById.get(modelId.toLowerCase());
  if (mapped) return mapped;
  return modelId;
}

const defaultLabor = resolvePureLaborDefaultsHotConfig();
export const isEligiblePureLaborProvider = isEligibleAutoPureLaborProvider;

export function mergePureLaborModelOrder(
  policyOrder: readonly ApiKeyGroupModelOrderEntry[] | undefined,
  providers: readonly ApiKeyProviderPublic[],
  billingPolicy?: BillingPolicy,
  pureLaborDefaults = defaultLabor,
): OrderChipItem[] {
  const baseOrder = policyOrder && policyOrder.length > 0 ? policyOrder : pureLaborDefaults.modelOrder;
  const displayNameById = new Map<string, string>();
  const enabledByLower = new Map<string, string>();
  const discoveryOrder: string[] = [];

  for (const provider of providers) {
    if (!isEligiblePureLaborProvider(provider, billingPolicy)) continue;
    for (const model of provider.models) {
      if (!isEligibleAutoPureLaborModel(provider, model, billingPolicy)) continue;
      const cleanId = model.id.trim();
      const key = cleanId.toLowerCase();
      if (!key) continue;
      if (model.displayName?.trim() && !displayNameById.has(key)) {
        displayNameById.set(key, model.displayName.trim());
      }
      if (!enabledByLower.has(key)) {
        enabledByLower.set(key, cleanId);
        discoveryOrder.push(key);
      }
    }
  }

  if (enabledByLower.size === 0) return [];

  const seen = new Set<string>();
  const items: OrderChipItem[] = [];

  for (const entry of baseOrder) {
    const key = entry.modelId.trim().toLowerCase();
    const canonical = enabledByLower.get(key);
    if (!canonical || seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: key,
      entry: { modelId: canonical, ...(entry.effort ? { effort: entry.effort } : {}) },
      displayLabel: humanizeModelLabel(canonical, displayNameById),
      effortLabel: formatEffortLabel(entry.effort),
    });
  }

  for (const key of discoveryOrder) {
    if (seen.has(key)) continue;
    const canonical = enabledByLower.get(key);
    if (!canonical) continue;
    seen.add(key);
    items.push({
      id: key,
      entry: { modelId: canonical },
      displayLabel: humanizeModelLabel(canonical, displayNameById),
    });
  }

  return items;
}

/**
 * Sortable model invocation order bar for the Pure Labor pool.
 * Uses AppleSortable (@dnd-kit) + keyboard nudge buttons without native HTML5 drag-and-drop.
 */
export function PureLaborModelOrderBar({
  nodeId,
  providers,
  policy,
  billingPolicy,
  pureLaborDefaults = defaultLabor,
  disabled = false,
  onPolicyUpdated,
}: PureLaborModelOrderBarProps) {
  const configured = policy?.modelOrder?.length ? policy.modelOrder : pureLaborDefaults.modelOrder;
  const merged = useMemo(
    () => mergePureLaborModelOrder(configured, providers, billingPolicy, pureLaborDefaults),
    [configured, providers, billingPolicy, pureLaborDefaults],
  );
  const unservedConfigured = useMemo(() => {
    const activeIds = new Set(merged.map((m) => m.id));
    return configured
      .map((entry) => entry.modelId.trim())
      .filter((id) => id && !activeIds.has(id.toLowerCase()));
  }, [merged, configured]);
  const [items, setItems] = useState<OrderChipItem[]>(merged);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setItems(merged);
  }, [merged]);

  async function commitOrder(nextItems: OrderChipItem[], prevItems: OrderChipItem[]) {
    setItems(nextItems);
    setSaving(true);
    const modelOrder = nextItems.map((item) => item.entry);
    try {
      const res = await api.invokeCapability(nodeId, "gateway_apikey_group_policy_update", {
        groupId: "pure_labor",
        modelOrder,
        cascadeEnabled: true,
      });
      const updated = (res.result as ApiKeyGroupPolicyUpdateResult | undefined)?.policy;
      onPolicyUpdated?.(
        updated ?? {
          modelOrder,
          cascadeEnabled: true,
          updatedAt: new Date().toISOString(),
        },
      );
      toast.success("已更新纯苦力池模型调用顺序");
    } catch (err) {
      setItems(prevItems);
      toast.error(`保存模型调用顺序失败：${api.errorLabel(err)}`);
    } finally {
      setSaving(false);
    }
  }

  function handleReorder(nextIds: string[]) {
    if (disabled || saving) return;
    const byId = new Map(items.map((item) => [item.id, item]));
    const nextItems = nextIds.map((id) => byId.get(id)).filter((item): item is OrderChipItem => Boolean(item));
    if (nextItems.length !== items.length) return;
    void commitOrder(nextItems, items);
  }

  function handleNudge(index: number, delta: -1 | 1) {
    if (disabled || saving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    const nextItems = [...items];
    const [moved] = nextItems.splice(index, 1);
    nextItems.splice(targetIndex, 0, moved);
    void commitOrder(nextItems, items);
  }

  const isLocked = disabled || saving;

  return (
    <div data-testid="pure-labor-model-order-bar" className="space-y-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0 font-semibold text-foreground">模型调用顺序</span>
        {items.length > 0 ? (
          <>
            <AppleSortable
              items={items}
              getId={(item) => item.id}
              onReorder={handleReorder}
              layout="horizontal"
              disabled={isLocked}
              dragHandleOnly
              renderItem={(item, ctx) => (
                <div
                  data-testid={`pure-labor-order-chip-${item.entry.modelId}`}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-lg hairline bg-card px-2 py-1 text-[11px] shadow-2xs transition-colors",
                    ctx.isDragging && "border-primary/60 bg-accent/60",
                  )}
                >
                  <button
                    type="button"
                    ref={ctx.setActivatorNodeRef}
                    {...ctx.handleProps}
                    disabled={isLocked}
                    aria-label={`拖动调整 ${item.displayLabel} 顺序`}
                    title="按住拖动调整顺序"
                    className="inline-flex cursor-grab items-center text-muted-foreground hover:text-foreground active:cursor-grabbing disabled:cursor-not-allowed"
                  >
                    <GripVertical size={12} aria-hidden />
                  </button>
                  <span className="num rounded bg-secondary px-1 py-px text-[10px] font-semibold text-foreground">
                    {ctx.index + 1}
                  </span>
                  <span className="font-medium text-foreground">{item.displayLabel}</span>
                  {item.effortLabel && (
                    <span className="rounded bg-accent/80 px-1 py-px text-[10px] text-muted-foreground">
                      {item.effortLabel}
                    </span>
                  )}
                  <div className="ml-0.5 inline-flex items-center gap-0.5">
                    <button
                      type="button"
                      data-testid={`pure-labor-order-left-${item.entry.modelId}`}
                      aria-label={`前移 ${item.displayLabel}`}
                      title="前移"
                      disabled={isLocked || ctx.index === 0}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleNudge(ctx.index, -1);
                      }}
                      className="grid size-4 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ArrowLeft size={10} aria-hidden />
                    </button>
                    <button
                      type="button"
                      data-testid={`pure-labor-order-right-${item.entry.modelId}`}
                      aria-label={`后移 ${item.displayLabel}`}
                      title="后移"
                      disabled={isLocked || ctx.index === items.length - 1}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleNudge(ctx.index, 1);
                      }}
                      className="grid size-4 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ArrowRight size={10} aria-hidden />
                    </button>
                  </div>
                </div>
              )}
            />
            <span className="text-[10.5px] text-muted-foreground">
              {saving ? "正在保存顺序…" : "从左到右，拖动或点箭头调整"}
            </span>
          </>
        ) : (
          <span data-testid="pure-labor-order-empty" className="text-[10.5px] text-muted-foreground">
            当前暂无已启用且参与轮换的苦力模型，请先启用渠道并开启模型
          </span>
        )}
      </div>

      {unservedConfigured.length > 0 && (
        <div data-testid="pure-labor-order-unserved" className="text-[10.5px] text-muted-foreground">
          暂未加入活跃顺序（当前无可用轮换渠道）：{unservedConfigured.join("、")}
        </div>
      )}

      {pureLaborDefaults.ownSubscriptionFallbacks.length > 0 && <div
        data-testid="pure-labor-fixed-fallbacks"
        className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-1.5 text-[10.5px] text-muted-foreground"
      >
        <span className="inline-flex items-center gap-1 font-medium">
          <Lock size={10} aria-hidden />
          苦力用完交回主管改派 · 固定在后：
        </span>
        {pureLaborDefaults.ownSubscriptionFallbacks.map((fb, idx) => (
          <span key={fb.entryId + idx} className="inline-flex items-center gap-1">
            {idx > 0 && <span aria-hidden>→</span>}
            <Tag className="border border-dashed border-border/80 bg-background/60 text-muted-foreground">
              {fb.label}{fb.effort && " · " + formatEffortLabel(fb.effort)}
            </Tag>
          </span>
        ))}
      </div>}
    </div>
  );
}
