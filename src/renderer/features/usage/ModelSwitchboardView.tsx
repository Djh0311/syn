import { modelNodeHint } from "./modelNodeHint";
import { resolveBillingPolicyHotConfig, PermissionsDomainSchema } from "../../../shared/contracts/unifiedConfig";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, ChevronRight, KeyRound, LayoutGrid, Plus, RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal, Sparkles, XCircle } from "lucide-react";
import { toast } from "sonner";
import { sortModelsForDisplay, vendorDisplayRank } from "../../../shared/modelSorting";
import * as api from "../../store/workbenchStore";
import { usePersistedState } from "../../store/persistedState";
import { ModelVendorIcon } from "../../widgets/BrandIcons";
import { AlertBanner, Btn, EmptyState, SearchInput, Seg, SelectMenu, cn, useConfirm } from "../../ui";
import { aggregateModelRows, apiModelRows, directEntryLabel, DIRECT_ENTRY_ORDER, entryModelRows, filterModelParts, type ManagedModel } from "./managedModels";
import { ManagedModelRow } from "./ManagedModelRow";
import { useModelManagement } from "./useModelManagement";
import { ModelReadWarnings } from "./ModelReadWarnings";
import { summarizeTargets } from "./modelChanges";

type StatusFilter = "all" | "enabled" | "disabled" | "promo";
const isStatusFilter = (v: unknown): v is StatusFilter =>
  v === "all" || v === "enabled" || v === "disabled" || v === "promo";
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isString = (v: unknown): v is string => typeof v === "string";
function sortVendors<T extends { vendor: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => vendorDisplayRank(a.vendor) - vendorDisplayRank(b.vendor) || a.vendor.localeCompare(b.vendor, "en"));
}

interface SwitchboardProps {
  nodeId: string;
  nodeSwitcher?: ReactNode;
  refreshKey?: number;
  onOpenApiKey?: () => void;
  onOpenPureLabor?: () => void;
}

export function ModelSwitchboardView(props: SwitchboardProps) {
  const node = api.useWorkbench((state) => state.nodes[props.nodeId]);
  const unavailable = modelNodeHint(node);
  if (unavailable) return <>{props.nodeSwitcher}<EmptyState title={unavailable} /></>;
  return <NodeSwitchboard key={JSON.stringify([props.nodeId, node.connectionGeneration, node.snapshot?.epoch])} {...props} />;
}

function NodeSwitchboard({
  nodeId, nodeSwitcher, refreshKey = 0, onOpenApiKey, onOpenPureLabor,
}: SwitchboardProps) {
  const [search, setSearch] = usePersistedState<string>("syn-ui:models-query", "", isString);
  const [sourceFilter, setSourceFilter] = usePersistedState<string>("syn-ui:models-source-filter", "all", isNonEmptyString);
  const [statusFilter, setStatusFilter] = usePersistedState<StatusFilter>("syn-ui:models-status-filter", "all", isStatusFilter);
  const [activeVendor, setActiveVendor] = usePersistedState<string>("syn-ui:models-active-vendor", "all", isNonEmptyString);
  const [manualProviderId, setManualProviderId] = useState("");
  const [manualModelId, setManualModelId] = useState("");
  const [manualDisplayName, setManualDisplayName] = useState("");
  const [confirmUi, askConfirm] = useConfirm();

  const scope = JSON.stringify([search, sourceFilter, statusFilter, activeVendor]);
  const settings = api.useWorkbench(state => state.nodes[nodeId]?.snapshot?.settings);
  const config = api.useNodeRead(nodeId + ":model-billing", refreshKey, useCallback(
    () => api.governanceClient(nodeId).getUnifiedConfig({ includeRevisions: false, includeGlobalRules: false }),
    [nodeId, settings],
  ));
  const billingPolicy = useMemo(() => {
    const domains = config?.data?.domains as Record<string, unknown> | undefined;
    return resolveBillingPolicyHotConfig(PermissionsDomainSchema.safeParse(domains?.permissions).data);
  }, [config?.data]);
  const management = useModelManagement(nodeId, refreshKey, scope, true);
  const { machine, online, snapshotEntries, routingData, enabledProviders, entryOverrides,
    mutating, syncingCatalog, providersLoading, handleSyncCatalog, addModel, save, blocked } = management;

  const directEntries = useMemo(() => {
    const rank = (id: string) => { const idx = DIRECT_ENTRY_ORDER.indexOf(id.toLowerCase()); return idx === -1 ? 99 : idx; };
    return snapshotEntries
      .filter((e) => e.id !== "lenny" && !/^hermes(?:[:-]|$)/i.test(e.id) && (e.models.length > 0 || e.installed))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  }, [snapshotEntries]);

  const directEntryModels = useMemo(
    () => directEntries.flatMap((entry) => entryModelRows(entry, entryOverrides[entry.id])),
    [directEntries, entryOverrides],
  );
  const allModels = useMemo(() => {
    const isDirtyMagpiePart = (id: string, enabled: boolean) =>
      !enabled && /(?:^|\/)custom:magpie(?:\/|:|$)/i.test(id);
    return [
      ...aggregateModelRows(routingData),
      ...enabledProviders.flatMap(provider => apiModelRows(provider, billingPolicy)),
      ...directEntryModels,
    ].flatMap((row) => {
      if (!row.parts.some((p) => isDirtyMagpiePart(p.id, p.enabled))) return [row];
      const keptParts = row.parts.filter((p) => !isDirtyMagpiePart(p.id, p.enabled));
      return keptParts.length > 0
        ? [{ ...row, parts: keptParts, enabled: keptParts.some((p) => p.enabled) }]
        : [];
    });
  }, [routingData, enabledProviders, directEntryModels, billingPolicy]);
  const providerById = useMemo(
    () => new Map(enabledProviders.map((p) => [p.providerId, p])),
    [enabledProviders],
  );
  const sourceTabs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of allModels) counts.set(row.sourceKey, (counts.get(row.sourceKey) ?? 0) + 1);
    return [
      { key: "all", label: "全部", count: allModels.length, isPureLabor: false },
      { key: "gateway", label: "聚合渠道", count: counts.get("gateway") ?? 0, isPureLabor: false },
      ...enabledProviders.map(p => ({
        key: `apikey:${p.providerId}`,
        label: p.displayName,
        count: counts.get(`apikey:${p.providerId}`) ?? 0,
        isPureLabor: p.group === "pure_labor",
      })),
      ...directEntries.map(e => ({ key: `entry:${e.id}`, label: directEntryLabel(e), count: counts.get(`entry:${e.id}`) ?? 0, isPureLabor: false })),
    ];
  }, [allModels, enabledProviders, directEntries]);

  const effectiveSourceFilter = useMemo(
    () => (sourceFilter === "all" || sourceTabs.some((t) => t.key === sourceFilter) ? sourceFilter : "all"),
    [sourceFilter, sourceTabs],
  );

  useEffect(() => {
    if (effectiveSourceFilter.startsWith("apikey:")) setManualProviderId(effectiveSourceFilter.slice("apikey:".length));
    else if (!manualProviderId || !enabledProviders.some((p) => p.providerId === manualProviderId)) {
      setManualProviderId(enabledProviders[0]?.providerId ?? "");
    }
  }, [effectiveSourceFilter, enabledProviders, manualProviderId]);

  const sourceModels = useMemo(
    () => (effectiveSourceFilter === "all" ? allModels : allModels.filter((m) => m.sourceKey === effectiveSourceFilter)),
    [allModels, effectiveSourceFilter],
  );
  const promoInSource = useMemo(() => sourceModels.filter((m) => m.isFree), [sourceModels]);

  const sidebarVendors = useMemo(() => {
    const map = new Map<string, { vendor: string; enabled: number; total: number }>();
    for (const m of sourceModels) {
      const b = map.get(m.vendor) ?? { vendor: m.vendor, enabled: 0, total: 0 };
      b.total += 1;
      if (m.enabled) b.enabled += 1;
      map.set(m.vendor, b);
    }
    return sortVendors([...map.values()]);
  }, [sourceModels]);

  const effectiveVendor = useMemo(() => {
    if (activeVendor === "all") return "all";
    if (activeVendor === "promo") return promoInSource.length > 0 ? "promo" : "all";
    return sidebarVendors.some((v) => v.vendor === activeVendor) ? activeVendor : "all";
  }, [activeVendor, promoInSource.length, sidebarVendors]);

  const visibleModels = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return sourceModels.flatMap(m => {
      if ((effectiveVendor === "promo" || statusFilter === "promo") && !m.isFree) return [];
      if (effectiveVendor !== "all" && effectiveVendor !== "promo" && m.vendor !== effectiveVendor) return [];
      const filtered = filterModelParts(m, needle, statusFilter);
      return filtered ? [filtered] : [];
    });
  }, [sourceModels, effectiveVendor, statusFilter, search]);

  const groupedVisible = useMemo(() => {
    const map = new Map<string, ManagedModel[]>();
    for (const m of visibleModels) {
      const list = map.get(m.vendor);
      if (list) list.push(m); else map.set(m.vendor, [m]);
    }
    return sortVendors(
      [...map.entries()].map(([vendor, models]) => ({
        vendor,
        models: sortModelsForDisplay(models, (m) => ({
          id: m.id,
          name: m.name,
          vendor: m.vendor,
          isFree: m.isFree,
        })),
      })),
    );
  }, [visibleModels]);

  const selectable = visibleModels.filter(m => !blocked(m));
  const toDisable = selectable.filter(m => m.enabled);
  const toEnable = selectable.filter(m => m.parts.some(p => !p.enabled));
  const toReset = selectable.filter(m => m.entryId);
  const targetKey = JSON.stringify(toDisable.flatMap(m =>
    m.parts.map(p => [m.sourceKey, p.source, p.id, p.enabled])));
  const targetsRef = useRef(targetKey);
  targetsRef.current = targetKey;
  async function handleDisableGroup() {
    if (!toDisable.length) return;
    if (toDisable.length > 1) {
      const ok = await askConfirm({
        title: `确认关闭本组 ${toDisable.length} 个模型？`,
        consequence: `${machine} · ${summarizeTargets(toDisable)}。直连模型会从选模列表隐藏，聚合渠道只关闭列出的供应来源。`,
        confirmLabel: "确认全部关闭",
        tone: "danger",
      });
      if (!ok) return;
      if (targetsRef.current !== targetKey) {
        toast.warning("当前目录或筛选范围已变化，请重新核对");
        return;
      }
    }
    await save(toDisable, false);
  }

  async function handleManualAdd(e: FormEvent) {
    e.preventDefault();
    if (await addModel(manualProviderId, manualModelId.trim(), manualDisplayName.trim())) {
      setManualModelId("");
      setManualDisplayName("");
    }
  }

  const visibleOnCount = visibleModels.filter(m => m.enabled).length;
  const mixedCount = visibleModels.filter(m => m.enabled && m.parts.some(p => !p.enabled)).length;
  const sourceTotalOn = sourceModels.filter((m) => m.enabled).length;
  const promoOnCount = promoInSource.filter((m) => m.enabled).length;
  const showSourceTag = effectiveSourceFilter === "all";
  const activeSourceLabel = sourceTabs.find((t) => t.key === effectiveSourceFilter)?.label ?? "全部";
  const activeSourceProvider = effectiveSourceFilter.startsWith("apikey:")
    ? providerById.get(effectiveSourceFilter.slice("apikey:".length))
    : undefined;
  const activeSourceIsPureLabor = activeSourceProvider?.group === "pure_labor";
  const manualProvider = providerById.get(manualProviderId);
  const manualProviderIsPureLabor = manualProvider ? manualProvider.group === "pure_labor" : activeSourceIsPureLabor;
  const vendorTitle = effectiveVendor === "all" ? "全部厂商" : effectiveVendor === "promo" ? "限免推荐" : effectiveVendor;
  const panelTitle = effectiveSourceFilter === "all" ? vendorTitle : effectiveVendor === "all" ? activeSourceLabel : `${activeSourceLabel} · ${vendorTitle}`;
  const showGroupHeaders = effectiveVendor === "all" && groupedVisible.length > 1;
  const renderModelRow = (row: ManagedModel) => (
    <ManagedModelRow key={row.key} row={row} machine={machine} disabled={blocked(row)} showSource={showSourceTag}
      onChange={(target, value) => void save([target], value, `已${value ? "开启" : "关闭"} ${target.name} · ${summarizeTargets([target])}`)} />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden" data-testid="model-switchboard-view">
      {!online && <AlertBanner variant="warning">正在重新连接，显示所选机器上次的模型目录，暂不可修改</AlertBanner>}
      <header className="shrink-0 space-y-2 rounded-xl hairline bg-sidebar/80 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground"><SlidersHorizontal size={14} aria-hidden />模型开关</h2>
            <span className="text-[11.5px] text-muted-foreground">“全部”只筛选列表，直连开关控制聊天选模。</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {nodeSwitcher}
            {onOpenApiKey && (
              <Btn size="xs" variant="outline" data-testid="switchboard-open-apikey" onClick={onOpenApiKey}>
                <KeyRound size={12} aria-hidden />管理自有 API Key
              </Btn>
            )}
            {onOpenPureLabor && (
              <Btn
                size="xs"
                variant="outline"
                data-testid="switchboard-open-pure-labor"
                onClick={onOpenPureLabor}
                className="border-warn/40 text-warn hover:bg-warn/10"
              >
                <ShieldAlert size={12} aria-hidden />管理纯苦力池
              </Btn>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            size="sm"
            aria-label="搜索模型名或 ID"
            data-testid="switchboard-search"
            placeholder="搜索模型名或 ID…"
            value={search}
            onChange={setSearch}
            className="min-w-[180px] flex-1 sm:max-w-[260px]"
          />
          <div role="tablist" aria-label="模型来源" data-testid="switchboard-source-tabs" className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-secondary/90 p-0.5">
            {sourceTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={effectiveSourceFilter === tab.key}
                data-testid={`switchboard-source-${tab.key}`}
                data-provider-group={tab.isPureLabor ? "pure_labor" : tab.key.startsWith("apikey:") ? "standard" : undefined}
                onClick={() => setSourceFilter(tab.key)}
                className={cn(
                  "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs transition-all",
                  effectiveSourceFilter === tab.key
                    ? tab.isPureLabor
                      ? "bg-warn/15 font-medium text-warn shadow-xs"
                      : "bg-card font-medium text-foreground shadow-xs"
                    : tab.isPureLabor
                      ? "text-warn/85 hover:text-warn"
                      : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.isPureLabor && <ShieldAlert size={11} className="shrink-0 text-warn" aria-hidden />}
                <span>{tab.label}</span>
                {tab.isPureLabor && (
                  <span className="rounded bg-warn/15 px-1 text-[9.5px] font-medium text-warn">纯苦力</span>
                )}
                <span className="num text-[10.5px] text-muted-foreground">{tab.count}</span>
              </button>
            ))}
          </div>
          <Seg className="ml-auto" value={statusFilter} onChange={setStatusFilter} options={[{ v: "all", l: "全部" }, { v: "enabled", l: "已开启" }, { v: "disabled", l: "已关闭" }, { v: "promo", l: "限免" }]} />
        </div>
      </header>

      <ModelReadWarnings management={management} models={allModels} />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl hairline bg-background sm:flex-row">
        <aside aria-label="上游厂商目录" data-testid="switchboard-vendor-sidebar" className="flex max-h-48 w-full shrink-0 flex-col overflow-hidden border-b bg-sidebar/75 sm:max-h-none sm:min-h-0 sm:w-[192px] sm:border-r sm:border-b-0">
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
            <button type="button" data-testid="switchboard-vendor-all" aria-current={effectiveVendor === "all" ? "true" : undefined} onClick={() => setActiveVendor("all")}
              className={cn("flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors", effectiveVendor === "all" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground")}>
              <span className="inline-flex min-w-0 items-center gap-2"><LayoutGrid size={13} className="shrink-0" aria-hidden /><span className="truncate">全部厂商</span></span>
              <span className="num shrink-0 text-[11px] text-muted-foreground">{sourceTotalOn}/{sourceModels.length}</span>
            </button>
            {promoInSource.length > 0 && (
              <button type="button" data-testid="switchboard-vendor-promo" aria-current={effectiveVendor === "promo" ? "true" : undefined} onClick={() => setActiveVendor("promo")}
                className={cn("flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors", effectiveVendor === "promo" ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground")}>
                <span className="inline-flex min-w-0 items-center gap-2"><Sparkles size={13} className="shrink-0 text-ok" aria-hidden /><span className="truncate">限免推荐</span></span>
                <span className="num shrink-0 text-[11px] font-medium text-ok">{promoOnCount}/{promoInSource.length}</span>
              </button>
            )}
            {sidebarVendors.length > 0 && (
              <>
                <div className="my-1.5 border-t" />
                <div className="px-2.5 py-1 text-[10.5px] font-semibold text-muted-foreground">上游厂商</div>
                {sidebarVendors.map((v) => (
                  <button key={v.vendor} type="button" data-testid={`switchboard-vendor-${v.vendor}`} aria-current={effectiveVendor === v.vendor ? "true" : undefined} onClick={() => setActiveVendor(v.vendor)}
                    className={cn("flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors", effectiveVendor === v.vendor ? "bg-card font-semibold text-foreground shadow-xs" : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground")}>
                    <span className="inline-flex min-w-0 items-center gap-2"><ModelVendorIcon group={v.vendor} name={v.vendor} className="size-3.5 shrink-0" /><span className="truncate" title={v.vendor}>{v.vendor}</span></span>
                    <span className="num shrink-0 text-[11px] text-muted-foreground">{v.enabled}/{v.total}</span>
                  </button>
                ))}
              </>
            )}
          </div>
          <div className="shrink-0 border-t p-2">
            <Btn size="xs" variant="outline" className="w-full justify-center" disabled={!online || mutating} loading={syncingCatalog || providersLoading} onClick={() => void handleSyncCatalog()}>
              <RefreshCw size={12} aria-hidden />同步 API 目录
            </Btn>
          </div>
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
              <h3 className="truncate text-[13.5px] font-semibold text-foreground" data-testid="switchboard-panel-title" title={panelTitle}>{panelTitle}</h3>
              {activeSourceIsPureLabor && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
                  <ShieldAlert size={11} aria-hidden />纯苦力池
                </span>
              )}
              <span className="num shrink-0 text-xs text-muted-foreground" data-testid="switchboard-panel-count">已开 <strong className="font-semibold text-foreground">{visibleOnCount}</strong> / {visibleModels.length}{mixedCount > 0 && ` · ${mixedCount} 个部分开启`}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {(effectiveSourceFilter.startsWith("entry:") || (effectiveSourceFilter === "all" && directEntries.length > 0)) && (
                <Btn size="xs" variant="outline" data-testid="switchboard-reset-curated" disabled={!toReset.length} title={`恢复当前可见直连模型 · ${summarizeTargets(toReset)}`} onClick={() => void save(toReset, "reset")}>
                  <RotateCcw size={12} aria-hidden />恢复默认精选
                </Btn>
              )}
              <Btn size="xs" variant="outline" data-testid="switchboard-enable-group" disabled={!toEnable.length} title={summarizeTargets(toEnable)} onClick={() => void save(toEnable, true)}><Check size={12} aria-hidden />本组全开</Btn>
              <Btn size="xs" variant="danger" data-testid="switchboard-disable-group" disabled={!toDisable.length} title={summarizeTargets(toDisable)} onClick={() => void handleDisableGroup()}><XCircle size={12} aria-hidden />本组全关</Btn>
            </div>
          </div>

          {visibleModels.length > 0 && (
            <div data-testid="model-target-scope" className="shrink-0 px-4 pt-2 text-[11px] text-muted-foreground">
              {machine} · {selectable.length ? summarizeTargets(selectable) : mutating ? "保存中" : "暂不可修改"}
              {!mutating && visibleModels.length > selectable.length && ` · 跳过 ${visibleModels.length - selectable.length} 行不可修改的模型`}
              {toReset.length > 0 && " · 恢复精选只影响当前筛选内的直连模型"}
            </div>
          )}
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
            {allModels.length === 0 && !providersLoading ? (
              <EmptyState
                title="还没有可管理的模型"
                hint="聚合渠道接入厂商，或在「纯 API Key（常规自有）」/「纯苦力池」保存渠道 Key 后，模型列表会自动同步到这里。"
                action={
                  onOpenApiKey || onOpenPureLabor ? (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {onOpenApiKey && (
                        <Btn size="xs" variant="solid" onClick={onOpenApiKey}>
                          前往配置自有 API Key
                        </Btn>
                      )}
                      {onOpenPureLabor && (
                        <Btn
                          size="xs"
                          variant="outline"
                          onClick={onOpenPureLabor}
                          className="border-warn/40 text-warn hover:bg-warn/10"
                        >
                          <ShieldAlert size={12} aria-hidden />前往配置纯苦力池
                        </Btn>
                      )}
                    </div>
                  ) : undefined
                }
              />
            ) : visibleModels.length === 0 ? (
              <EmptyState
                title="当前筛选下没有匹配的模型"
                hint={
                  activeSourceIsPureLabor
                    ? "该纯苦力池渠道当前没有匹配模型，可重置筛选或前往「纯苦力池」同步与配置。"
                    : "可以清空搜索词，或切回「全部」来源与状态查看。"
                }
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Btn size="xs" variant="outline" onClick={() => { setSearch(""); setSourceFilter("all"); setStatusFilter("all"); setActiveVendor("all"); }}>重置筛选</Btn>
                    {activeSourceIsPureLabor && onOpenPureLabor && (
                      <Btn size="xs" variant="outline" onClick={onOpenPureLabor} className="border-warn/40 text-warn hover:bg-warn/10">
                        <ShieldAlert size={12} aria-hidden />前往纯苦力池管理
                      </Btn>
                    )}
                    {!activeSourceIsPureLabor && activeSourceProvider && onOpenApiKey && (
                      <Btn size="xs" variant="outline" onClick={onOpenApiKey}>
                        <KeyRound size={12} aria-hidden />前往自有 API Key 管理
                      </Btn>
                    )}
                  </div>
                }
              />
            ) : !showGroupHeaders ? (
              <div className="divide-y overflow-hidden rounded-xl hairline bg-card">{visibleModels.map(renderModelRow)}</div>
            ) : (
              groupedVisible.map((g) => (
                <div key={g.vendor} className="space-y-1.5" data-testid={`switchboard-group-${g.vendor}`}>
                  <div className="flex items-center justify-between px-1">
                    <button type="button" onClick={() => setActiveVendor(g.vendor)} className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground">
                      <ModelVendorIcon group={g.vendor} name={g.vendor} className="size-3.5 shrink-0" /><span>{g.vendor}</span>
                    </button>
                    <span className="num text-[11px] text-muted-foreground">{g.models.filter((m) => m.enabled).length}/{g.models.length}</span>
                  </div>
                  <p className="px-1 text-[11px] text-muted-foreground">{g.vendor} 的模型按接入渠道分列，可展开查看档位和来源。</p>
                  <div className="divide-y overflow-hidden rounded-xl hairline bg-card">{g.models.map(renderModelRow)}</div>
                </div>
              ))
            )}

            <details data-testid="switchboard-manual-details" className="group overflow-hidden rounded-xl hairline bg-card/60">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3.5 py-2.5 text-xs text-muted-foreground hover:text-foreground">
                <ChevronRight size={13} className="shrink-0 transition-transform group-open:rotate-90" />
                <span>
                  {manualProviderIsPureLabor
                    ? "高级：手动补充纯苦力池模型 ID（保存 Key 后已自动全量拉取，常规无需填写）"
                    : "高级：手动补充纯 API Key 模型 ID（保存 Key 后已自动全量拉取，常规无需填写）"}
                </span>
              </summary>
              <div className="space-y-2.5 border-t bg-card px-3.5 py-3 text-xs">
                {enabledProviders.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                    <span>当前没有已启用的自有 API Key 或纯苦力池渠道。配置并保存 Key 后会自动拉取模型目录。</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onOpenApiKey && <Btn size="xs" variant="outline" onClick={onOpenApiKey}>前往配置自有 API Key</Btn>}
                      {onOpenPureLabor && (
                        <Btn size="xs" variant="outline" onClick={onOpenPureLabor} className="border-warn/40 text-warn hover:bg-warn/10">
                          <ShieldAlert size={12} aria-hidden />前往配置纯苦力池
                        </Btn>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {manualProviderIsPureLabor && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/35 bg-warn/5 px-2.5 py-1.5 text-[11px] text-warn">
                        <span className="inline-flex items-center gap-1.5">
                          <ShieldAlert size={12} className="shrink-0" aria-hidden />
                          当前渠道属于「纯苦力池」（外部高危中转），与常规自有 API Key 隔离管理。
                        </span>
                        {onOpenPureLabor && (
                          <button type="button" onClick={onOpenPureLabor} className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80">
                            前往纯苦力池
                          </button>
                        )}
                      </div>
                    )}
                    <form onSubmit={(e) => void handleManualAdd(e)} className="flex flex-wrap items-end gap-2">
                      <div className="grid gap-1">
                        <span className="text-[11px] text-muted-foreground">渠道来源</span>
                        <SelectMenu
                          size="xs"
                          ariaLabel="渠道来源"
                          value={manualProviderId}
                          onChange={setManualProviderId}
                          options={enabledProviders.map((p) => ({
                            value: p.providerId,
                            label: p.group === "pure_labor" ? `${p.displayName}（纯苦力池）` : `${p.displayName}（常规自有）`,
                          }))}
                        />
                      </div>
                      <label className="grid min-w-[180px] flex-1 gap-1">
                        <span className="text-[11px] text-muted-foreground">模型 ID（必填）</span>
                        <input data-testid="switchboard-manual-model-id" className="field h-7 font-mono text-xs" placeholder="例如 anthropic/claude-opus-4.6" value={manualModelId} onChange={(e) => setManualModelId(e.target.value)} />
                      </label>
                      <label className="grid min-w-[130px] gap-1">
                        <span className="text-[11px] text-muted-foreground">显示名称（选填）</span>
                        <input data-testid="switchboard-manual-display-name" className="field h-7 text-xs" placeholder="留空按 ID 显示" value={manualDisplayName} onChange={(e) => setManualDisplayName(e.target.value)} />
                      </label>
                      <Btn type="submit" size="xs" variant="solid" data-testid="switchboard-manual-submit" disabled={!online || mutating || syncingCatalog || providersLoading || !manualModelId.trim()}>
                        <Plus size={12} aria-hidden />补充并开启
                      </Btn>
                    </form>
                  </div>
                )}
              </div>
            </details>
          </div>
        </section>
      </div>
      {confirmUi}
    </div>
  );
}
