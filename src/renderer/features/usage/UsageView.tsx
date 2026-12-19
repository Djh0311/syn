import { useVendorOrder } from "./vendorOrder";
import {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { RefreshCw, SlidersHorizontal } from "lucide-react";
import { useUsageAccountExtras } from "./useUsageAccountExtras";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import type { GatewayQuotasResponse, UsageRange } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { isResourceFresh, readResource, useModuleInvalidation, useResourceMeta, writeResource } from "../../store/resourceStore";
import { invalidateNodeQuotas, mergeOnlineQuotaSources, publishNodeQuota, publishNodeQuotaError, selectVisibleQuotas, useQuotaStore } from "../../store/quotaStore";
import { buildCrossSubscriptionGuidance, parseBackendGuidance } from "../../store/crossSubscriptionGuidance";
import { AgentUpgradeTrigger } from "../../widgets/AgentUpgradeTrigger";
import { visibleQuotaSources } from "../../store/quotaDisplay";
import { AlertBanner, Btn, EmptyState, PageHeader, PageShell, PageSubBar, Seg, SelectMenu, useUiPersistedState } from "../../ui";
import { AccountManagerPanel, type AccountStatusFilter } from "./AccountManagerPanel";
import { GlobalRoutingDrawer } from "./GlobalRoutingDrawer";
import { ModelSwitchboardView } from "./ModelSwitchboardView";
import { CrossSubscriptionGuidanceCard, UnifiedAccountQuickBoard, UsageAnomaliesCard } from "./UnifiedAccountQuickBoard";
import { UnifiedQuotaRibbon, type WorkbenchChannelId } from "./UnifiedQuotaRibbon";
import { mergeUsageSummaries, type Metric } from "./UsageCharts";
import { UsagePeriodControls, OverviewSummary, UsageLedgerDetails, UsageOverviewPanel } from "./UsageOverviewPanel";
import { UsageProjectPanel } from "./UsageProjectPanel";
import { UsageVendorStage } from "./UsageVendorStage";
import { invalidateHistoricalUsage, MAX_PARTIAL_RETRIES, useHistoricalUsageCache } from "./useHistoricalUsageCache";
import {
  clearLegacyUsageLayoutStorage,
  DEFAULT_ACCOUNT_SOURCES,
  isAccountStatusFilter,
  isBoolean,
  isChannelId,
  isMainTab,
  isString,
  isUsageMetric,
  isUsageRange,
  isUsageScope,
  vendorLabel,
  normalizeUsageTab,
  resolveNodeRecentTurns,
  useApiKeyChannelCounts,
  USAGE_TABS,
  type MainTab,
  type UsageScope,
  type UsageTab,
} from "./usageHelpers";

export { MAX_PARTIAL_RETRIES, USAGE_TABS, normalizeUsageTab, type UsageTab };
export { compactPlan, planBadgeClass, sortQuotaAccounts } from "../../store/quotaDisplay";
export { UsageBlock } from "./UsageOverviewPanel";

type QuotaCacheEntry = {
  quotas?: GatewayQuotasResponse[];
  quotaErrors?: string[];
};

export function UsageView({
  initialTab,
  openRenewals,
  openOps,
  backendGuidance,
}: {
  initialTab?: UsageTab | "up" | { tab: UsageTab; seq: number };
  openRenewals?: () => void;
  openOps?: (nodeId?: string) => void;
  backendGuidance?: unknown;
}) {
  const gatewayRevision = api.useWorkbench((s) => s.gatewayRevision);
  const nodes = api.useWorkbench((s) => s.nodes);
  const rawInitialTab = typeof initialTab === "object" ? initialTab.tab : initialTab;
  const targetTab = normalizeUsageTab(rawInitialTab);
  const [tab, setTab] = useUiPersistedState<MainTab>("syn-ui:usage-tab", targetTab ?? "overview", isMainTab);
  const [activeChannel, setActiveChannel] = useUiPersistedState<WorkbenchChannelId>(
    "syn-ui:usage-active-channel",
    "overview",
    isChannelId,
  );
  const [accountsFocus, setAccountsFocus] = useUiPersistedState<AccountStatusFilter>(
    "syn-ui:usage-accounts-focus",
    "all",
    isAccountStatusFilter,
  );
  const [globalRulesOpen, setGlobalRulesOpen] = useState(
    () => rawInitialTab === "routing" || rawInitialTab === "route",
  );
  const [focusedPool, setFocusedPool] = useState<{ sourceId: string; seq: number } | null>(null);
  const [reloginRequest, setReloginRequest] = useState<{ sourceId: string; seq: number } | null>(null);
  const [scope, setScope] = useUiPersistedState<UsageScope>("syn-ui:usage-scope", "all", isUsageScope);
  const [range, setRange] = useUiPersistedState<UsageRange>("syn-ui:usage-range", "7d", isUsageRange);
  const [metric, setMetric] = useUiPersistedState<Metric>("syn-ui:usage-metric", "usd", isUsageMetric);
  const [machine, setMachine] = useUiPersistedState<string>("syn-ui:usage-machine", "all", isString);
  const [accountNodeOverride, setAccountNodeOverride] = useUiPersistedState<string>(
    "syn-ui:usage-account-node",
    "",
    isString,
  );
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | undefined>();
  const [refreshTick, setRefreshTick] = useState(0);
  const [vendorOrder, setVendorOrder] = useVendorOrder();
  const [ledgerOpen, setLedgerOpen] = useUiPersistedState<boolean>("syn-ui:usage-ledger-open", false, isBoolean);
  const lowerStageReady = useDeferredValue(true, false);
  const forceRefreshRef = useRef(false);
  const overviewScrollTopRef = useRef(0);
  const prevOverviewModeRef = useRef(true);

  useEffect(() => {
    clearLegacyUsageLayoutStorage();
  }, []);

  useEffect(() => {
    if (targetTab) setTab(targetTab);
    if (rawInitialTab === "routing" || rawInitialTab === "route") {
      setGlobalRulesOpen(true);
    } else if (
      rawInitialTab === "usage" ||
      rawInitialTab === "overview" ||
      rawInitialTab === "slim" ||
      rawInitialTab === "accounts" ||
      rawInitialTab === "quota" ||
      rawInitialTab === "quotas" ||
      rawInitialTab === "services" ||
      rawInitialTab === "up"
    ) {
      setGlobalRulesOpen(false);
      setActiveChannel("overview");
    } else if (rawInitialTab === "models") {
      setGlobalRulesOpen(false);
    }
  }, [initialTab, rawInitialTab, targetTab, setTab, setActiveChannel]);

  useEffect(() => {
    if (machine !== "all" && !nodes[machine]) setMachine("all");
  }, [machine, nodes, setMachine]);

  const nodeList = Object.values(nodes);
  const onlineNodes = nodeList.filter((n) => n.status === "online");
  const primaryOnlineNode = onlineNodes.find((n) => n.config.isLocal) ?? onlineNodes[0] ?? nodeList[0];
  const primaryNodeId = primaryOnlineNode?.config.nodeId ?? "";

  useEffect(() => {
    if (nodeList.length > 0 && accountNodeOverride && !nodes[accountNodeOverride]) setAccountNodeOverride("");
  }, [accountNodeOverride, nodeList.length, nodes, setAccountNodeOverride]);

  const selectedSpecificMachine = machine !== "all" && Boolean(nodes[machine]) ? machine : "";
  const routeNodeId =
    selectedSpecificMachine || (accountNodeOverride && nodes[accountNodeOverride] ? accountNodeOverride : primaryNodeId);
  const activeNode = routeNodeId ? nodes[routeNodeId] : undefined;
  const activeNodeReachable = Boolean(activeNode && activeNode.status !== "unauthorized" && (activeNode.status === "online" || activeNode.snapshot));

  const focusedVendorMode = tab === "overview" && activeChannel !== "overview";
  const overviewMode = tab === "overview" && activeChannel === "overview";
  const needsUsageOrQuotaFetch = tab === "overview";
  const effectiveMachine = focusedVendorMode ? routeNodeId || "all" : machine;
  const relevantNodes =
    effectiveMachine === "all"
      ? nodeList
      : nodeList.filter((n) => n.config.nodeId === effectiveMachine);

  const baseOverviewQuotaNodes = selectedSpecificMachine
    ? relevantNodes
    : primaryOnlineNode
      ? [primaryOnlineNode, ...onlineNodes.filter((n) => n.config.nodeId !== primaryOnlineNode.config.nodeId)]
      : onlineNodes;
  const quotaFetchNodes = focusedVendorMode
    ? relevantNodes
    : activeNodeReachable && activeNode && !baseOverviewQuotaNodes.some((n) => n.config.nodeId === activeNode.config.nodeId)
      ? [...baseOverviewQuotaNodes, activeNode]
      : baseOverviewQuotaNodes;

  const nodeKey = JSON.stringify(quotaFetchNodes.map(n => [n.config.nodeId, n.connectionGeneration, n.status]));
  const connectionKey = JSON.stringify(quotaFetchNodes.map(n => [n.config.nodeId, n.connectionGeneration]));
  const invalidationTick = useModuleInvalidation(effectiveMachine, "quotas");
  const quotaStoreByNode = useQuotaStore((s) => s.byNode);
  const resourceInvalidations = useResourceMeta((s) => s.invalidations);
  const quotaInvalidationToken = quotaFetchNodes
    .map((n) => `${n.config.nodeId}:${resourceInvalidations[`${n.config.nodeId}::quotas`] ?? 0}`)
    .join(",");
  const effectiveRevision = `${gatewayRevision}#${nodeKey}#${invalidationTick}#${quotaInvalidationToken}`;
  const scopeKey = `quotas:${effectiveMachine}:${connectionKey}`;
  const cacheKey = `${scopeKey}#${effectiveRevision}`;

  const [loaded, setLoaded] = useState<{
    key: string;
    scopeKey: string;
    fetchedAt: number;
    quotas: GatewayQuotasResponse[];
    quotaErrors: string[];
  }>(() => {
    const c = readResource<QuotaCacheEntry>(effectiveMachine, "quotas", effectiveRevision)?.data;
    return {
      key: cacheKey,
      scopeKey,
      fetchedAt: 0,
      quotas: c?.quotas ?? [],
      quotaErrors: c?.quotaErrors ?? [],
    };
  });
  const appliedGatewayRevision = useRef(gatewayRevision);
  const appliedQuotaTokenRef = useRef(quotaInvalidationToken);
  const reloadBusyRef = useRef(false);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const extrasByNode = useUsageAccountExtras(
    needsUsageOrQuotaFetch ? quotaFetchNodes : [], routeNodeId, gatewayRevision, refreshTick,
  );
  const { counts: apiKeyCounts, syncProviders: syncApiKeyProviders } = useApiKeyChannelCounts(
    routeNodeId, needsUsageOrQuotaFetch && activeNodeReachable, gatewayRevision, refreshTick,
  );

  const summarySelected = useMemo(
    () => nodeList.filter((n) => (effectiveMachine === "all" ? n.status === "online" : n.config.nodeId === effectiveMachine)),
    [nodeList, effectiveMachine],
  );
  const historicalNodes = useMemo(
    () => (focusedVendorMode ? (activeNode ? [activeNode] : []) : summarySelected),
    [focusedVendorMode, activeNode, summarySelected],
  );
  const historical = useHistoricalUsageCache({
    enabled: needsUsageOrQuotaFetch,
    nodes: historicalNodes,
    range: focusedVendorMode ? "24h" : range,
  });

  useEffect(() => {
    const onFocus = () => {
      const c = readResource<QuotaCacheEntry>(effectiveMachine, "quotas", effectiveRevision);
      if (!c || !isResourceFresh(c)) setRefreshTick((v) => v + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [effectiveMachine, effectiveRevision]);

  useEffect(() => {
    if (!needsUsageOrQuotaFetch) {
      reloadBusyRef.current = false;
      return;
    }
    let current = true;
    const abort = new AbortController();
    const cached = readResource<QuotaCacheEntry>(effectiveMachine, "quotas", effectiveRevision);
    const gatewayChanged = appliedGatewayRevision.current !== gatewayRevision;
    const quotaTokenChanged = appliedQuotaTokenRef.current !== quotaInvalidationToken;
    appliedQuotaTokenRef.current = quotaInvalidationToken;
    const force = forceRefreshRef.current || gatewayChanged || quotaTokenChanged;
    forceRefreshRef.current = false;

    if (cached && !force) {
      setLoaded({
        key: cacheKey,
        scopeKey,
        fetchedAt: cached.fetchedAt,
        quotas: cached.data.quotas ?? [],
        quotaErrors: cached.data.quotaErrors ?? [],
      });
      if (isResourceFresh(cached) && !(cached.data.quotaErrors?.length)) {
        setQuotaBusy(false);
        reloadBusyRef.current = false;
        return () => {
          current = false;
          abort.abort();
        };
      }
    } else if (!cached) {
      setLoaded((prev) =>
        prev.scopeKey === scopeKey ? prev : { key: cacheKey, scopeKey, fetchedAt: 0, quotas: [], quotaErrors: [] },
      );
    }

    setQuotaBusy(true);
    void Promise.allSettled(
      quotaFetchNodes.map(async (n) => {
        if (n.status !== "online" && !n.snapshot) {
          throw new Error(`${n.config.label} · 机器离线，请在「设置」检查连接`);
        }
        try {
          const quota = await api.loadGatewayQuotas(n.config.nodeId, abort.signal);
          return { nodeId: n.config.nodeId, quota };
        } catch (err) {
          if (abort.signal.aborted) throw err;
          throw new Error(`${n.config.label} · ${api.errorLabel(err)}`);
        }
      }),
    ).then((results) => {
      if (!current || abort.signal.aborted) return;
      appliedGatewayRevision.current = gatewayRevision;
      const nextQuotas: GatewayQuotasResponse[] = [];
      const nextQuotaErrors: string[] = [];
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const targetNodeId = quotaFetchNodes[i]?.config.nodeId ?? "";
        if (r.status === "rejected") {
          const msg = String(r.reason?.message ?? "暂时无法获取数据，请点击「刷新」重试");
          nextQuotaErrors.push(msg);
          if (targetNodeId) publishNodeQuotaError(targetNodeId, msg);
          continue;
        }
        const nid = r.value.nodeId || targetNodeId;
        nextQuotas.push(r.value.quota);
        if (nid) publishNodeQuota(nid, `${gatewayRevision}#${invalidationTick}`, r.value.quota);
      }
      startTransition(() =>
        setLoaded({
          key: cacheKey,
          scopeKey,
          fetchedAt: Date.now(),
          quotas: nextQuotas,
          quotaErrors: nextQuotaErrors,
        }),
      );
      if (!nextQuotaErrors.length && nextQuotas.length) {
        writeResource(effectiveMachine, "quotas", effectiveRevision, { quotas: nextQuotas, quotaErrors: [] });
      }
      setQuotaBusy(false);
      reloadBusyRef.current = false;
    });
    return () => {
      current = false;
      abort.abort();
      reloadBusyRef.current = false;
    };
  }, [cacheKey, effectiveMachine, effectiveRevision, refreshTick, needsUsageOrQuotaFetch, gatewayRevision, initialTab]);

  const cachedNow = readResource<QuotaCacheEntry>(effectiveMachine, "quotas", effectiveRevision)?.data;
  const matched = loaded.key === cacheKey;
  const sameScope = loaded.scopeKey === scopeKey;
  const visibleSummaries = overviewMode ? historical.summaries.filter(s => s.overview?.totals) : [];
  const missingOverview = overviewMode && visibleSummaries.length !== historical.summaries.length;
  const baseQuotas = matched || sameScope ? loaded.quotas : cachedNow?.quotas ?? [];
  const baseFetchedAt = matched || sameScope ? loaded.fetchedAt : 0;
  const busy = quotaBusy || (overviewMode && historical.busy);
  const partialExhausted = historical.partialExhausted;

  const primaryMachineId = primaryOnlineNode?.snapshot?.machine.machineId ?? primaryNodeId;
  const visibleQuotas = useMemo(
    () => selectVisibleQuotas(quotaFetchNodes, quotaStoreByNode, baseFetchedAt, baseQuotas, primaryMachineId),
    [quotaFetchNodes, quotaStoreByNode, baseFetchedAt, baseQuotas, primaryMachineId],
  );

  const mergedQuotas = useMemo(
    () => mergeOnlineQuotaSources(visibleQuotas, (list) => visibleQuotaSources(list).sources),
    [visibleQuotas],
  );

  const errors = overviewMode ? historical.errors : [];
  const quotaErrors = matched || sameScope ? loaded.quotaErrors : cachedNow?.quotaErrors ?? [];
  const summary = effectiveMachine === "all" && (visibleSummaries.length || !missingOverview)
    ? mergeUsageSummaries(visibleSummaries, range) : visibleSummaries[0];

  function reloadCurrentPage() {
    if (busy || reloadBusyRef.current) return;
    if (needsUsageOrQuotaFetch) {
      reloadBusyRef.current = true;
      forceRefreshRef.current = true;
      invalidateHistoricalUsage(historicalNodes.map((n) => n.config.nodeId));
      for (const n of quotaFetchNodes) invalidateNodeQuotas(n.config.nodeId);
    }
    setRefreshTick((v) => v + 1);
  }

  const [loginBannerHost, setLoginBannerHost] = useState<HTMLDivElement | null>(null);
  const consumeFocusedPool = useCallback(() => setFocusedPool(null), []);
  const consumeReloginRequest = useCallback(() => setReloginRequest(null), []);

  function getPageShellBody(): HTMLElement | null {
    return typeof document === "undefined"
      ? null
      : document.querySelector<HTMLElement>('[data-testid="usage-view"] [data-page-shell-body]');
  }

  function resetToOverview() {
    setFocusedPool(null);
    setReloginRequest(null);
    setAccountsFocus("all");
    setActiveChannel("overview");
    setTab("overview");
  }

  function openChannelStage(channel: WorkbenchChannelId, focus: AccountStatusFilter = "all") {
    if (overviewMode) {
      const body = getPageShellBody();
      if (body) overviewScrollTopRef.current = body.scrollTop;
    }
    setAccountsFocus(focus);
    if (channel === "all-accounts" || channel === "overview") {
      resetToOverview();
      return;
    }
    setFocusedPool(null);
    setActiveChannel(channel);
    setTab("overview");
  }

  function handleReloginAnomaly(channel: WorkbenchChannelId) {
    openChannelStage(channel, "issue");
    if (!["overview", "all-accounts", "opencode", "omp", "apikey", "pure-labor"].includes(channel)) {
      setReloginRequest({ sourceId: normalizeBrandId(channel), seq: Date.now() });
    }
  }

  useLayoutEffect(() => {
    const enteringOverview = overviewMode && !prevOverviewModeRef.current;
    prevOverviewModeRef.current = overviewMode;
    if (!enteringOverview) return;
    const savedTop = overviewScrollTopRef.current;
    const restore = () => {
      const body = getPageShellBody();
      if (body && Math.abs(body.scrollTop - savedTop) > 1) {
        body.scrollTop = savedTop;
      }
    };
    restore();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(restore) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [overviewMode]);

  const activeMachineId = activeNode?.snapshot?.machine.machineId;
  const activeQuota = activeNode
    ? activeMachineId
      ? visibleQuotas.find((v) => v.machine?.machineId === activeMachineId)
      : undefined
    : visibleQuotas[0];
  const activeQuotaMeta = activeQuota as
    | (typeof activeQuota & { generatedAt?: string; stale?: boolean; crossSubscriptionGuidance?: unknown; backendGuidance?: unknown })
    | undefined;
  const effectiveBackendGuidance =
    backendGuidance ?? activeQuotaMeta?.crossSubscriptionGuidance ?? activeQuotaMeta?.backendGuidance;
  // Keep the ribbon's existing filter. The account summary also needs the
  // selected node's explicit pause when no machine supplies a live Claude row.
  const pausedDirect = mergedQuotas.sources.some(s => s.kind === "claude")
    ? undefined : activeQuota?.sources.find(s => s.kind === "claude" && s.health === "paused");
  const activeShownSources = activeQuota ? visibleQuotaSources(activeQuota.sources).sources : [];
  const guidance = activeQuota
    ? buildCrossSubscriptionGuidance(
        activeShownSources,
        activeNode ? extrasByNode[activeNode.config.nodeId]?.accounts : undefined,
        {
          cacheStale: activeQuotaMeta?.stale,
          error: activeQuota.error,
          backendGuidance: effectiveBackendGuidance,
        },
      )
    : parseBackendGuidance(effectiveBackendGuidance);

  const activeGatewaySources = (activeQuota?.sources ?? [])
    .filter((src) => src.kind !== "claude")
    .map((src) => ({ id: src.id, name: src.name }));

  const scanAt = summary?.generatedAt;
  const metering = visibleSummaries.map((item) => item.agyMetering).find(Boolean);
  const unmetered = metering?.unmeteredModels ?? [];
  const meteringWarnings = metering?.warnings ?? [];

  const subtleAccountNodeSwitcher =
    nodeList.length > 1 && activeNode ? (
      <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="accounts-node-corner-switcher">
        <span>节点</span>
        <SelectMenu
          size="xs"
          ariaLabel="查看节点账号"
          value={routeNodeId}
          onChange={(nextNodeId) => {
            setFocusedPool(null);
            setReloginRequest(null);
            setAccountNodeOverride(nextNodeId);
            if (machine !== "all") setMachine(nextNodeId);
          }}
          options={nodeList.map((n) => ({
            value: n.config.nodeId,
            label:
              n.config.label +
              (n.config.nodeId === primaryNodeId ? "（主）" : "") +
              (n.status !== "online" ? " · 离线" : ""),
          }))}
        />
      </div>
    ) : undefined;

  const agentUpgradeButton = <AgentUpgradeTrigger nodeId={routeNodeId} activeChannel={activeChannel} />;

  const renderAccountManager = (focusSource?: string) => (
    <div className="space-y-3" data-testid="usage-accounts-stage">
      {activeQuota?.error && <AlertBanner variant="warning">{activeQuota.error}</AlertBanner>}
      {!activeNodeReachable || !activeNode ? (
        <EmptyState title="没有在线的机器" hint="机器连上后，这里统一管理它的账号、额度与号池。" />
      ) : (
        <AccountManagerPanel
          key={JSON.stringify([activeNode.config.nodeId, activeNode.connectionGeneration])}
          nodeId={activeNode.config.nodeId}
          sources={activeGatewaySources.length ? activeGatewaySources : DEFAULT_ACCOUNT_SOURCES}
          quotaSources={activeQuota?.sources ?? []}
          initialStatus={accountsFocus}
          recentTurns={resolveNodeRecentTurns(historical.summaries, activeMachineId, historicalNodes.some((n) => n.config.nodeId === activeNode.config.nodeId))}
          renewals={extrasByNode[activeNode.config.nodeId]?.renewals}
          bannerHost={loginBannerHost}
          focusedPool={focusedPool}
          onFocusPoolConsumed={consumeFocusedPool}
          reloginRequest={reloginRequest}
          onReloginRequestConsumed={consumeReloginRequest}
          focusSource={focusSource}
          refreshKey={refreshTick}
          onRefreshQuotas={reloadCurrentPage}
          nodeSwitcher={subtleAccountNodeSwitcher}
          hideEmbeddedRouting
          embeddedScroll={false}
        />
      )}
    </div>
  );

  const refreshButton = (
    <Btn title={busy ? "正在读取最新数据" : "重新读取最新数据"} disabled={busy} onClick={reloadCurrentPage}>
      <RefreshCw size={13} className={busy ? "animate-spin" : ""} />
    </Btn>
  );
  const chartControls = (
    <UsagePeriodControls range={range} metric={metric} onRange={setRange} onMetric={setMetric} refresh={refreshButton} />
  );

  function focusAccountGroup(channel: WorkbenchChannelId) {
    const owner = mergedQuotas.ownerByBrand.get(channel);
    const node = nodeList.find(n => n.snapshot?.machine.machineId === owner);
    if (!owner || !node || ["opencode", "omp", "apikey", "pure-labor"].includes(channel)) return openChannelStage(channel);
    setAccountNodeOverride(node.config.nodeId);
    setFocusedPool({sourceId: channel, seq: Date.now()});
  }

  const activeVendorLabel = vendorLabel(activeChannel);

  return (
    <>
      <PageShell
        data-testid="usage-view"
        scroll={tab === "overview"}
        className="text-[13px]"
        contentClassName={tab === "models" ? "px-5 py-3" : "space-y-4 px-6 pt-4 pb-8"}
        header={<PageHeader title="用量" />}
        subBar={
          <>
            <PageSubBar
              left={
                <Seg
                  value={tab}
                  onChange={(next) =>
                    startTransition(() => {
                      if (next === "overview") {
                        resetToOverview();
                      } else {
                        if (overviewMode) {
                          const body = getPageShellBody();
                          if (body) overviewScrollTopRef.current = body.scrollTop;
                        }
                        setTab(next);
                      }
                    })
                  }
                  options={USAGE_TABS}
                />
              }
              right={
                <>
                  {overviewMode && nodeList.length > 1 && (
                    <Seg
                      value={machine}
                      onChange={(nextMachine) => {
                        setFocusedPool(null);
                        setReloginRequest(null);
                        setMachine(nextMachine);
                        if (nextMachine !== "all") setAccountNodeOverride(nextMachine);
                      }}
                      options={[
                        { v: "all", l: "全部机器" },
                        ...nodeList.map((n) => ({
                          v: n.config.nodeId,
                          l: n.config.label + (n.status !== "online" ? " · 离线" : ""),
                        })),
                      ]}
                    />
                  )}
                  <Btn
                    size="xs"
                    variant={globalRulesOpen ? "solid" : "outline"}
                    data-testid="usage-global-rules-btn"
                    onClick={() => setGlobalRulesOpen(true)}
                  >
                    <SlidersHorizontal size={12} aria-hidden />
                    跨渠道全局规则
                  </Btn>
                  {!overviewMode && refreshButton}
                </>
              }
            />
            {tab === "overview" && (
              <div
                ref={setLoginBannerHost}
                data-testid="usage-login-banner-slot"
                className="shrink-0 px-6 pt-2 empty:hidden"
              />
            )}
          </>
        }
      >
        {tab === "models" ? (
          <ModelSwitchboardView
            nodeId={routeNodeId}
            nodeSwitcher={subtleAccountNodeSwitcher}
            refreshKey={refreshTick}
            onOpenApiKey={() => openChannelStage("apikey")}
            onOpenPureLabor={() => openChannelStage("pure-labor")}
          />
        ) : (
          <div data-testid="usage-overview-stage" data-density="comfortable" className="space-y-4">
            {missingOverview && <AlertBanner variant="warning">部分机器没有返回用量合计，未计入本页统计</AlertBanner>}
            {visibleSummaries.map(s => s.scanMeta?.cacheWriteError && (
              <AlertBanner key={s.machine.machineId} variant="warning">
                {s.machine.displayName} · {s.scanMeta.cacheWriteError}
              </AlertBanner>
            ))}
            {visibleSummaries.some((s) => s.scanMeta?.partial) && (
              <p data-testid="usage-partial-note" className="text-xs text-muted-foreground">
                {partialExhausted
                  ? "部分历史记录仍在整理中，可点图表里的「刷新」继续补齐"
                  : "正在补齐更早的用量记录…"}
              </p>
            )}

            {errors.map((e) => (
              <AlertBanner variant="warning" key={e}>
                {e}
                {nodeList.length > 1 ? " · 只显示读取成功的机器" : " · 请点击「刷新」重试"}
              </AlertBanner>
            ))}

            {guidance && (
              <CrossSubscriptionGuidanceCard
                guidance={guidance}
                onSelectSource={(src) => openChannelStage(src)}
              />
            )}

            <UnifiedQuotaRibbon channelOrder={vendorOrder} onChannelOrderChange={setVendorOrder}
              sources={mergedQuotas.sources}
              activeChannel={activeChannel}
              generatedAt={mergedQuotas.generatedAt}
              stale={mergedQuotas.stale}
              quotaErrors={quotaErrors}
              busy={busy}
              hasQuotaPayload={visibleQuotas.length > 0}
              apiKeyCounts={apiKeyCounts}
              toolbarExtra={agentUpgradeButton}
              onSelectChannel={(ch) => openChannelStage(ch)}
            />

            {overviewMode && summary && (
              <OverviewSummary summary={summary} summaries={visibleSummaries} range={range} metric={metric} />
            )}

            {lowerStageReady && activeChannel === "overview" && (
              <>
                <div
                  data-testid="usage-slim-main"
                  className={
                    scope === "proj"
                      ? "space-y-3.5"
                      : "grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(236px,260px)]"
                  }
                >
                  <div className="min-w-0 space-y-3.5">
                    {(!summary || scope === "proj") && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {scope === "proj" && <Btn size="xs" variant="outline" onClick={() => setScope("all")}>返回合计</Btn>}
                        {chartControls}
                      </div>
                    )}
                    {!summary && busy ? (
                      <p className="text-xs text-muted-foreground">正在读取用量…</p>
                    ) : summary ? (
                      <section data-testid="usage-slim-chart" className="space-y-3.5">
                        {scope === "proj" ? (
                          <UsageProjectPanel
                            projects={summary.projects}
                            totalUsage={summary.overview.totals}
                            metric={metric}
                            selectedKey={selectedProjectKey}
                            onSelectKey={setSelectedProjectKey}
                          />
                        ) : (
                          <UsageOverviewPanel
                            controls={chartControls}
                            summary={summary}
                            metric={metric}
                            scanAt={scanAt}
                            onSelectProject={(key) => {
                              setSelectedProjectKey(key);
                              setScope("proj");
                            }}
                            onSelectChannel={(ch) => openChannelStage(ch)}
                            onViewAllProjects={() => setScope("proj")}
                          />
                        )}
                      </section>
                    ) : (
                      <EmptyState title={missingOverview ? "暂时无法读取用量" : "这段时间还没有用量"} hint={missingOverview ? "请刷新重试。" : "可以试试更长的时间范围。"} />
                    )}
                  </div>

                  {scope === "all" && (
                    <UnifiedAccountQuickBoard channelOrder={vendorOrder} apiKeyCounts={apiKeyCounts}
                      sources={(pausedDirect ? [...mergedQuotas.sources, pausedDirect] : mergedQuotas.sources).map(source => {
                        const owner = mergedQuotas.ownerByBrand.get(normalizeBrandId(source.id));
                        const node = owner && quotaFetchNodes.find(n => n.snapshot?.machine.machineId === owner);
                        return node && extrasByNode[node.config.nodeId]?.stale ? { ...source, stale: true } : source;
                      })}
                      accounts={quotaFetchNodes.flatMap(n => (extrasByNode[n.config.nodeId]?.accounts ?? []).filter(a => {
                        const brand = normalizeBrandId(a.agent);
                        const owner = mergedQuotas.ownerByBrand.get(brand);
                        if (owner) return owner === n.snapshot?.machine.machineId;
                        return quotaFetchNodes.length === 1 || (n.config.nodeId === routeNodeId
                          && !mergedQuotas.sources.some(s => normalizeBrandId(s.id) === brand));
                      }))}
                      onSelectChannel={focusAccountGroup}
                    />
                  )}
                </div>

                {renderAccountManager(undefined)}

                <UsageAnomaliesCard
                  errors={errors}
                  quotaErrors={quotaErrors}
                  visibleQuotas={visibleQuotas}
                  sources={mergedQuotas.sources}
                  meteringWarnings={meteringWarnings}
                  unmetered={unmetered}
                  onOpenChannel={(ch) => openChannelStage(ch)}
                  onRetryQuotas={reloadCurrentPage}
                  onReloginChannel={handleReloginAnomaly}
                  onOpenMachineOps={openOps}
                />

                {summary && (
                  <UsageLedgerDetails
                    summaries={visibleSummaries}
                    scanAt={scanAt}
                    unmetered={unmetered}
                    meteringWarnings={meteringWarnings}
                    open={ledgerOpen}
                    onToggle={setLedgerOpen}
                    openRenewals={openRenewals}
                  />
                )}
              </>
            )}

            {lowerStageReady && activeChannel !== "overview" && (
              <UsageVendorStage
                activeChannel={activeChannel}
                activeVendorLabel={activeVendorLabel}
                activeNodeId={activeNode?.config.nodeId}
                isOnlineActiveNode={activeNodeReachable}
                refreshTick={refreshTick}
                nodeSwitcher={subtleAccountNodeSwitcher}
                renderAccountManager={renderAccountManager}
                onOpenAllModels={() => setTab("models")}
                onApiKeyProvidersChange={syncApiKeyProviders}
              />
            )}
          </div>
        )}
      </PageShell>

      <GlobalRoutingDrawer
        open={globalRulesOpen}
        onClose={() => setGlobalRulesOpen(false)}
        nodeId={routeNodeId}
        refreshKey={refreshTick}
        onOpenChannel={(ch) => openChannelStage(ch)}
      />
    </>
  );
}
