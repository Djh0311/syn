import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, CheckCircle2, Loader2, MessageSquare, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import { toast } from "sonner";
import { isStoppedRenewal, RENEWAL_CONTRADICTION_ANOMALY_KINDS } from "../../../shared/alertRules";
import {
  CreateRenewalRequest,
  OpsRenewalSourcesResponse,
  RenewalCategory,
  type OpsRenewalSourceItem,
  type RenewalsPayload,
} from "../../../shared/protocol";
import { RemoteHttpError } from "../../../shared/remoteClient";
import { invalidateModule, writeResource } from "../../store/resourceStore";
import { refreshRenewals, useRenewals } from "../../store/useRenewals";
import * as wb from "../../store/workbenchStore";
import {
  Btn,
  Card,
  EmptyState,
  PageHeader,
  PageShell,
  SearchInput,
  Seg,
  cn,
  useUiPersistedState,
} from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { NodePicker } from "../../widgets/NodePicker";
import { toastKbWriteOutcome } from "../../widgets/kbSyncToast";
import {
  PendingConfirmInline,
  RenewalForm,
  SOURCE_BADGE_LABEL,
  addCycleDays,
  countdownBarPct,
  emptyRenewalInput,
  humanizeRenewalAnomalyReason,
  isPayAsYouGoRenewal,
  matchRenewalSource,
  nonZeroMoneyList,
  normalizeRenewal,
  recomputeRenewalSummary,
  renewalFailureMessage,
  resolveRenewalCardPrimaryDisplay,
  stripPendingConfirmPrefix,
  visibleRenewalNotes,
} from "./RenewalParts";

export { matchRenewalSource };

type RenewalViewFilter = "all" | "urgent" | "auto" | "manual" | "pending" | "anomaly";
const isRenewalViewFilter = (v: unknown): v is RenewalViewFilter =>
  v === "all" || v === "urgent" || v === "auto" || v === "manual" || v === "pending" || v === "anomaly";
const isRenewalCategoryFilter = (v: unknown): v is string =>
  typeof v === "string" && (v === "全部" || (RenewalCategory.options as readonly string[]).includes(v));
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

const UNDO_HINT = "可在「知识」页的变更记录里一键退回";

export function RenewalsView({ openChat, embedded = false }: { openChat?: () => void; embedded?: boolean } = {}) {
  const page = wb.usePageNode();
  return (
    <RenewalPage
      key={JSON.stringify([page.nodeId, page.online.find((n) => n.config.nodeId === page.nodeId)?.config.baseUrl])}
      page={page}
      openChat={openChat}
      embedded={embedded}
    />
  );
}

function RenewalPage({
  page,
  openChat,
  embedded = false,
}: {
  page: ReturnType<typeof wb.usePageNode>;
  openChat?: () => void;
  embedded?: boolean;
}) {
  const { nodeId } = page;
  const nodeUrl = page.online.find((n) => n.config.nodeId === nodeId)?.config.baseUrl ?? "";
  const result = useRenewals(page);
  const [optimisticData, setOptimisticData] = useState<RenewalsPayload | null>(null);
  const data = optimisticData ?? result?.data;
  const writeSeqRef = useRef(0);
  const pendingWritesRef = useRef(0);
  const commitSeqRef = useRef(0);
  const confirmedDataRef = useRef<RenewalsPayload | null>(null);
  const optimisticDataRef = useRef<RenewalsPayload | null>(null);

  useEffect(() => {
    if (result?.data && pendingWritesRef.current === 0) {
      confirmedDataRef.current = result.data;
    }
  }, [result?.data]);

  const [category, setCategory] = useUiPersistedState<string>(
    "syn-ui:renewals-category",
    "全部",
    isRenewalCategoryFilter,
  );
  const [viewFilter, setViewFilter] = useUiPersistedState<RenewalViewFilter>(
    "syn-ui:renewals-view-filter",
    "all",
    isRenewalViewFilter,
  );
  const [noticeDismissed, setNoticeDismissed] = useUiPersistedState<boolean>(
    "syn-ui:renewals-notice-dismissed",
    false,
    isBool,
  );
  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<{ id?: string; input: CreateRenewalRequest }>();
  const [error, setError] = useState("");
  const [syncState, setSyncState] = useState<{ status: "idle" | "syncing" | "pending" | "done"; label: string }>({
    status: "idle",
    label: "",
  });
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [reconciling, setReconciling] = useState(false);

  // Stage 1 GET /api/ops/renewals-sources
  const [sourcesData, setSourcesData] = useState<OpsRenewalSourcesResponse | null>(null);
  const [sourcesLoading, setSourcesLoading] = useState(false);

  const loadSources = useCallback(
    async (refresh = false) => {
      if (!nodeId) {
        setSourcesData(null);
        return;
      }
      setSourcesLoading(true);
      try {
        const client = wb.governanceClient(nodeId) as {
          request?: <T>(path: string, schema: unknown) => Promise<T>;
        } | undefined;
        if (!client || typeof client.request !== "function") return;
        const res = await client.request<OpsRenewalSourcesResponse>(
          "/api/ops/renewals-sources" + (refresh ? "?refresh=1" : ""),
          OpsRenewalSourcesResponse,
        );
        setSourcesData(res);
      } catch {
        // Silent when unconfigured or offline
      } finally {
        setSourcesLoading(false);
      }
    },
    [nodeId],
  );

  useEffect(() => {
    void loadSources(false);
  }, [loadSources]);

  useEffect(() => () => clearTimeout(syncTimerRef.current), []);

  const ledgerSync = result?.data?.kbSync;
  const pendingReceipt = ledgerSync?.status === "pending" && Boolean(ledgerSync.queueId);
  useEffect(() => {
    if (ledgerSync?.status === "ok" || ledgerSync?.status === "failed") {
      setSyncState(current => current.status === "pending" ? { status: "idle", label: "" } : current);
    }
  }, [ledgerSync]);

  function clearOptimisticState() {
    optimisticDataRef.current = null;
    setOptimisticData(null);
  }

  function applyReturnedRenewals(payload: RenewalsPayload | undefined) {
    clearOptimisticState();
    if (!payload || !Array.isArray(payload.items) || !payload.summary) {
      refreshRenewals();
      return;
    }
    confirmedDataRef.current = payload;
    commitSeqRef.current += 1;
    const nextVersion = wb.useWorkbench.getState().overviewVersion + 1;
    writeResource(nodeId, "renewals", nextVersion, payload, nodeUrl);
    wb.useWorkbench.setState({ overviewVersion: nextVersion });
  }

  function showSyncPill(status: typeof syncState.status, label: string) {
    clearTimeout(syncTimerRef.current);
    setSyncState({ status, label });
    if (status === "done") {
      syncTimerRef.current = setTimeout(() => {
        setSyncState({ status: "idle", label: "" });
      }, 2200);
    }
  }

  function showPendingWrite(error: unknown) {
    if (!(error instanceof RemoteHttpError) || error.code !== "unknown_outcome") return false;
    showSyncPill("pending", "主本写入待确认");
    refreshRenewals();
    return true;
  }

  function showIncompleteReceipt(payload: RenewalsPayload) {
    const sync = payload?.kbSync;
    if (sync?.status !== "pending" && sync?.status !== "failed") return;
    clearOptimisticState();
    refreshRenewals();
    const pending = sync.status === "pending";
    showSyncPill(pending ? "pending" : "idle", pending ? "主本写入待确认" : "");
    toastKbWriteOutcome(payload, "");
    if (!pending) setError(`同步失败：${sync.detail}`);
    return sync.status;
  }

  async function runOptimisticWrite(
    optimisticLabel: string,
    buildOptimistic: (prev: RenewalsPayload) => RenewalsPayload,
    fn: () => Promise<RenewalsPayload>,
    done: (payload: RenewalsPayload) => string,
  ) {
    if (pendingReceipt || syncState.status === "pending") return false;
    const seq = ++writeSeqRef.current;
    const commitSeqAtStart = commitSeqRef.current;
    pendingWritesRef.current += 1;
    const baseSnapshot = confirmedDataRef.current ?? result?.data ?? null;
    const optimisticBase = optimisticDataRef.current ?? baseSnapshot;
    setError("");
    if (optimisticBase) {
      const nextOptimistic = buildOptimistic(optimisticBase);
      optimisticDataRef.current = nextOptimistic;
      setOptimisticData(nextOptimistic);
    }
    showSyncPill("syncing", `正在同步：${optimisticLabel}`);
    try {
      const payload = await fn();
      const incomplete = showIncompleteReceipt(payload);
      if (incomplete) return incomplete === "pending";
      if (seq === writeSeqRef.current) {
        applyReturnedRenewals(payload);
      } else {
        if (payload && Array.isArray(payload.items) && payload.summary) {
          confirmedDataRef.current = payload;
          commitSeqRef.current += 1;
        }
        refreshRenewals();
      }
      showSyncPill("done", "已同步至台账");
      toastKbWriteOutcome(payload, done(payload), { description: UNDO_HINT });
      return true;
    } catch (e) {
      clearOptimisticState();
      if (showPendingWrite(e)) return true;
      if (
        !(seq === writeSeqRef.current && pendingWritesRef.current === 1 && commitSeqAtStart === commitSeqRef.current)
      ) {
        invalidateModule("renewals", nodeId);
        refreshRenewals();
      }
      showSyncPill("idle", "");
      const msg = renewalFailureMessage(e);
      setError(`同步失败，已自动回滚：${msg}`);
      toast.error(`同步失败，已回滚：${msg}`);
      return false;
    } finally {
      pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
    }
  }

  async function reconcileFromGateway() {
    if (pendingReceipt || syncState.status === "pending") return;
    setReconciling(true);
    setError("");
    showSyncPill("syncing", "正在从网关对账…");
    try {
      const payload = await wb.reconcileGatewayRenewals(nodeId);
      if (showIncompleteReceipt(payload)) return;
      applyReturnedRenewals(payload);
      setEdit(undefined);
      showSyncPill("done", "对账已同步");
      const r = payload?.reconcile;
      const summaryText = r
        ? r.createdCount > 0
          ? `已从网关对账：新增 ${r.createdCount} 项待确认，已匹配 ${r.matchedCount} 项`
          : `网关对账完成：已匹配 ${r.matchedCount} 项，无新增待确认`
        : "网关对账完成";
      const detail = r
        ? `扫描 ${r.scannedAccounts} 个账号（已匹配 ${r.matchedCount}、跳过免费 ${r.skippedFree}、停用 ${r.skippedDisabled}、已忽略 ${r.skippedIgnored}）`
        : undefined;
      if (!r || r.createdCount === 0) {
        toast.info(summaryText, detail ? { description: detail } : undefined);
      } else {
        toastKbWriteOutcome(payload, summaryText, { description: UNDO_HINT });
      }
      if (r?.warnings.length) toast.warning(`网关对账提示：${r.warnings.join("；")}`);
    } catch (e) {
      if (showPendingWrite(e)) return;
      showSyncPill("idle", "");
      const msg = renewalFailureMessage(e);
      setError(msg);
      toast.error(msg);
    } finally {
      setReconciling(false);
    }
  }

  async function askAiToAuditRenewals() {
    if (!openChat) return;
    const node = page.online.find((n) => n.config.nodeId === nodeId) ?? page.online[0];
    if (!node) {
      toast.error("请先连接一台在线机器");
      return;
    }
    const projects = (node.snapshot?.projects ?? []).filter((p) => !p.isSystem);
    const sel = wb.useWorkbench.getState().selected;
    const activeProjectId =
      sel?.nodeId === node.config.nodeId
        ? node.snapshot?.threads.find((t) => t.threadId === sel.threadId)?.projectId
        : undefined;
    const project =
      (activeProjectId ? projects.find((p) => p.projectId === activeProjectId) : undefined) ?? projects[0];
    const entry = (node.snapshot?.entries ?? []).find((e) => e.installed);
    if (!project || !entry) {
      toast.error("请先添加项目并安装至少一个智能体");
      return;
    }
    try {
      const thread = await wb.createThread(node.config.nodeId, {
        projectId: project.projectId,
        entryId: entry.id,
        title: "核对续费台账待补项",
      });
      if (thread) {
        wb.setThreadDraft(
          node.config.nodeId + ":" + thread.threadId,
          `请帮我核对当前续费台账中「${pendingConfirmCount} 项待确认」和「${anomalyCount} 项异常/缺字段」条目，逐项列出缺失的到期日、费用或矛盾点，并给我整理一份可直接确认修改的清单。`,
        );
        openChat();
      }
    } catch (e) {
      toast.error(wb.errorLabel(e));
    }
  }

  const sourceList = sourcesData?.items ?? [];
  const autoSourceCount = sourceList.filter((s) => s.sourceKind !== "manual").length;

  const parseAnomalies = data?.parseAnomalies ?? [];
  const normalizedItems = useMemo(() => data?.items.map(normalizeRenewal), [data?.items]);
  const itemSourcesMap = useMemo(() => {
    const map = new Map<string, OpsRenewalSourceItem>();
    for (const item of normalizedItems ?? []) {
      const matched = matchRenewalSource(item, sourceList);
      if (matched) map.set(item.id, matched);
    }
    return map;
  }, [normalizedItems, sourceList]);

  const anomalyCount =
    data?.summary?.anomalyCount ?? normalizedItems?.filter((i) => (i.anomalies?.length ?? 0) > 0).length ?? 0;
  const pendingConfirmCount =
    data?.summary?.pendingConfirmCount ?? normalizedItems?.filter((i) => i.pendingConfirm).length ?? 0;
  const summary =
    data?.summary && normalizedItems
      ? recomputeRenewalSummary(normalizedItems, data.summary, itemSourcesMap)
      : data?.summary;
  const urgentCount = (summary?.redCount ?? 0) + (summary?.yellowCount ?? 0);
  const hasTopWarnings = parseAnomalies.length > 0 || anomalyCount > 0 || pendingConfirmCount > 0;

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return normalizedItems?.filter((i) => {
      if (category !== "全部" && i.category !== category) return false;
      const matchedSrc = itemSourcesMap.get(i.id);
      if (viewFilter === "urgent" && i.alertLevel !== "red" && i.alertLevel !== "yellow") return false;
      if (viewFilter === "auto" && !matchedSrc) return false;
      if (viewFilter === "manual" && matchedSrc) return false;
      if (viewFilter === "pending" && !i.pendingConfirm) return false;
      if (viewFilter === "anomaly" && !(i.anomalies?.length ?? 0)) return false;
      if (!q) return true;
      return [i.name, i.purpose, i.notes, i.category, i.method, i.costRaw].some((s) =>
        s.toLowerCase().includes(q),
      );
    });
  }, [normalizedItems, category, viewFilter, query, itemSourcesMap]);

  const isFiltered = category !== "全部" || viewFilter !== "all" || !!query.trim();

  const body = (
    <div data-testid="renewals-view" className="@container w-full space-y-4">
      {error && !edit && (
        <AlertBanner variant="error" data-testid="renewals-error-banner" onDismiss={() => setError("")}>
          {error}
        </AlertBanner>
      )}

      {!data ? (
        nodeId ? (
          result?.error ? (
            <EmptyState
              title="续费台账暂时读不出来"
              hint={result.error}
              action={
                <Btn variant="outline" onClick={refreshRenewals}>
                  重试
                </Btn>
              }
            />
          ) : (
            <p className="text-xs text-muted-foreground">正在读取续费台账…</p>
          )
        ) : (
          <EmptyState icon={<CalendarClock size={22} />} title="没有在线的机器" hint="机器连上后自动显示" />
        )
      ) : !data.initialized ? (
        <Card className="space-y-3 p-4">
          <h2 className="font-medium">还没有续费台账</h2>
          <p className="text-xs text-muted-foreground">
            域名、服务器、订阅的费用与到期日集中一处，临近到期亮灯提醒。
          </p>
          <div className="flex flex-wrap gap-2">
            <Btn
              variant="solid"
              onClick={() =>
                void runOptimisticWrite(
                  "初始化台账",
                  (prev) => ({ ...prev, initialized: true }),
                  () => wb.seedRenewals(nodeId),
                  () => "续费台账已生成",
                )
              }
            >
              初始化续费台账
            </Btn>
            <Btn variant="outline" loading={reconciling} onClick={() => void reconcileFromGateway()}>
              从网关对账
            </Btn>
          </div>
        </Card>
      ) : (
        summary && (
          <>
            <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-4">
              <Card data-testid="renewals-kpi-monthly" className="px-3.5 py-3">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>每月固定支出</span>
                  <span>已确认金额</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-2.5">
                  {nonZeroMoneyList([
                    { label: "CNY", amount: summary.monthlyFixedCny },
                    { label: "USD", amount: summary.monthlyFixedUsd },
                  ]).map((v) => (
                    <strong key={v} className="num text-lg font-semibold text-foreground">
                      {v}
                    </strong>
                  ))}
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">已停用项不计入</p>
              </Card>

              <Card data-testid="renewals-kpi-credit" className="px-3.5 py-3">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>按量 / 赠金实余</span>
                  <span>可用余额</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-2.5">
                  {nonZeroMoneyList([
                    { label: "USD", amount: summary.activeCreditUsd },
                    { label: "CNY", amount: summary.activeCreditCny },
                  ]).map((v) => (
                    <strong key={v} className="num text-lg font-semibold text-foreground">
                      {v}
                    </strong>
                  ))}
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">汇总已确认的美元与人民币余额</p>
              </Card>

              <Card className="px-3.5 py-3">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>两周内需关注</span>
                  <span>红灯 {summary.redCount} · 黄灯 {summary.yellowCount}</span>
                </div>
                <div className="mt-1">
                  <strong
                    className={cn(
                      "num text-lg font-semibold",
                      summary.redCount > 0
                        ? "text-destructive"
                        : summary.yellowCount > 0
                          ? "text-warn"
                          : "text-foreground",
                    )}
                  >
                    {urgentCount} 项
                  </strong>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {urgentCount > 0 ? "操作本地毫秒生效，后台同步" : "近期无紧急到期项"}
                </p>
              </Card>

              <Card className="px-3.5 py-3">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>自动实况数据源</span>
                  <Zap size={12} className="text-muted-foreground" aria-hidden="true" />
                </div>
                <div className="mt-1">
                  <strong className="num text-lg font-semibold text-foreground">{autoSourceCount} 项</strong>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {autoSourceCount > 0 ? "⚡实时 / ⚡网关 / ⚡探测" : "未配置外部探测源（静默）"}
                </p>
              </Card>
            </div>

            {hasTopWarnings ? (
              <AlertBanner
                variant="warning"
                compact
                data-testid="renewals-warnings-banner"
                action={
                  anomalyCount > 0 || pendingConfirmCount > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {pendingConfirmCount > 0 && (
                        <Btn
                          size="xs"
                          variant={viewFilter === "pending" ? "solid" : "warn"}
                          onClick={() => setViewFilter(viewFilter === "pending" ? "all" : "pending")}
                        >
                          只看待确认 ({pendingConfirmCount})
                        </Btn>
                      )}
                      {anomalyCount > 0 && (
                        <Btn
                          size="xs"
                          variant={viewFilter === "anomaly" ? "solid" : "warn"}
                          onClick={() => setViewFilter(viewFilter === "anomaly" ? "all" : "anomaly")}
                        >
                          只看矛盾项 ({anomalyCount})
                        </Btn>
                      )}
                      {openChat && (
                        <Btn size="xs" variant="outline" onClick={() => void askAiToAuditRenewals()}>
                          <MessageSquare size={11} aria-hidden="true" />
                          让 AI 核对
                        </Btn>
                      )}
                    </div>
                  ) : undefined
                }
              >
                {parseAnomalies.length > 0 && (
                  <span data-testid="renewals-parse-anomaly-banner">
                    <strong>格式待修正（{parseAnomalies.length} 行已跳过）：</strong>
                    {parseAnomalies
                      .slice(0, 2)
                      .map((a) => `第 ${a.line} 行：${humanizeRenewalAnomalyReason(a.reason)}`)
                      .join("；")}
                  </span>
                )}
                {parseAnomalies.length > 0 && (anomalyCount > 0 || pendingConfirmCount > 0) && (
                  <span className="mx-1.5 opacity-50">·</span>
                )}
                {(anomalyCount > 0 || pendingConfirmCount > 0) && (
                  <span data-testid="renewals-anomaly-banner">
                    <strong>台账待核对：</strong>
                    {[
                      pendingConfirmCount > 0 ? `${pendingConfirmCount} 项网关同步待确认` : null,
                      anomalyCount > 0 ? `${anomalyCount} 项存在矛盾` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </AlertBanner>
            ) : !noticeDismissed ? (
              <AlertBanner variant="info" compact showIcon onDismiss={() => setNoticeDismissed(true)}>
                <strong>数据源与极速同步：</strong>
                带 ⚡实时 / ⚡网关 / ⚡探测 的条目来自自动数据源；仅临期或耗尽项保留左侧细警示边，改动本地乐观生效并后台同步。
              </AlertBanner>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {["全部", ...RenewalCategory.options].map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    className={cn(
                      "inline-flex h-7 items-center rounded-full px-2.5 text-xs transition-colors",
                      category === cat
                        ? "hairline bg-card font-semibold text-foreground shadow-xs"
                        : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                    )}
                  >
                    {cat}
                    {cat === "全部" && (
                      <span className="num ml-1 text-[11px] opacity-70">({normalizedItems?.length ?? 0})</span>
                    )}
                  </button>
                ))}
                <Seg
                  value={viewFilter}
                  onChange={setViewFilter}
                  options={[
                    { v: "all" as const, l: "全部" },
                    { v: "urgent" as const, l: `需关注 (${urgentCount})` },
                    ...(pendingConfirmCount > 0 || viewFilter === "pending"
                      ? [{ v: "pending" as const, l: `待确认 (${pendingConfirmCount})` }]
                      : []),
                    ...(anomalyCount > 0 || viewFilter === "anomaly"
                      ? [{ v: "anomaly" as const, l: `有矛盾 (${anomalyCount})` }]
                      : []),
                    { v: "auto" as const, l: "自动源" },
                    { v: "manual" as const, l: "手动" },
                  ]}
                />
              </div>

              <div className="ml-auto flex flex-wrap items-center gap-2">
                {(syncState.status !== "idle" || pendingReceipt) && (
                  <span
                    role="status"
                    aria-live="polite"
                    data-testid="renewals-sync-pill"
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium",
                      syncState.status === "pending" || pendingReceipt
                        ? "border-warn/35 bg-warn/10 text-warn"
                        : syncState.status === "done"
                        ? "border-ok/35 bg-ok/10 text-ok"
                        : "border-border bg-card text-foreground",
                    )}
                  >
                    {syncState.status === "syncing" ? (
                      <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                    ) : syncState.status === "pending" || pendingReceipt ? (
                      <CalendarClock size={12} aria-hidden="true" />
                    ) : (
                      <CheckCircle2 size={12} aria-hidden="true" />
                    )}
                    <span>{pendingReceipt ? "主本写入待确认" : syncState.label}</span>
                  </span>
                )}

                <SearchInput
                  value={query}
                  onChange={setQuery}
                  placeholder="搜索资产名称或备注…"
                  aria-label="搜索条目"
                  className="w-44 sm:w-48"
                />
                <Btn
                  size="sm"
                  variant="outline"
                  data-testid="renewals-refresh-sources-btn"
                  loading={sourcesLoading}
                  onClick={() => void loadSources(true)}
                >
                  {!sourcesLoading && <RefreshCw size={12} aria-hidden="true" />}
                  刷新实况
                </Btn>
                {nodeId && (
                  <Btn size="sm" variant="outline" loading={reconciling} onClick={() => void reconcileFromGateway()}>
                    从网关对账
                  </Btn>
                )}
                <Btn
                  size="sm"
                  variant="solid"
                  data-testid="renewal-add-btn"
                  onClick={() => {
                    setError("");
                    setEdit({ input: emptyRenewalInput });
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  添加条目
                </Btn>
              </div>
            </div>

            {!items?.length ? (
              <Card>
                <EmptyState
                  title={isFiltered ? "没有符合筛选条件的条目" : "台账里还没有条目"}
                  action={
                    isFiltered ? (
                      <Btn
                        variant="outline"
                        onClick={() => {
                          setCategory("全部");
                          setViewFilter("all");
                          setQuery("");
                        }}
                      >
                        清除筛选
                      </Btn>
                    ) : undefined
                  }
                />
              </Card>
            ) : (
              <div
                data-testid="renewals-grid"
                className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
              >
                {items.map((i) => {
                  const matchedSource = itemSourcesMap.get(i.id);
                  const isErr = i.alertLevel === "red";
                  const isWarn = i.alertLevel === "yellow";
                  const isFree = i.method === "永久免费";
                  const isPayAsYouGo = isPayAsYouGoRenewal(i);
                  const isStopped = isStoppedRenewal(i);
                  const primaryDisplay = resolveRenewalCardPrimaryDisplay(i, matchedSource);
                  const barPct = countdownBarPct(i);
                  const noteText = visibleRenewalNotes(i.notes);
                  const extraNote =
                    primaryDisplay.extraCostNote &&
                    !noteText.includes(primaryDisplay.extraCostNote) &&
                    !i.purpose.includes(primaryDisplay.extraCostNote)
                      ? primaryDisplay.extraCostNote
                      : "";
                  const combinedNote = [i.purpose, extraNote, noteText].filter(Boolean).join(" · ") || "手动登记续费条目";
                  const contradictionAnomalies = (i.anomalies ?? []).filter((a) =>
                    RENEWAL_CONTRADICTION_ANOMALY_KINDS.has(a.kind),
                  );

                  const openEditModal = () => {
                    setError("");
                    setEdit({
                      id: i.id,
                      input: CreateRenewalRequest.strip().parse(i),
                    });
                  };

                  return (
                    <article
                      key={i.id}
                      data-renewal-id={i.id}
                      className={cn(
                        "flex flex-col gap-2.5 rounded-xl border border-border/80 bg-card p-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border dark:shadow-none",
                        isErr && "border-l-[3px] border-l-destructive",
                        !isErr && isWarn && "border-l-[3px] border-l-warn",
                      )}
                    >
                      {/* Tier 1: Name + Category + Auto Source Micro-Badge */}
                      <div data-testid="renewal-tier-1" className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-[10.5px] font-medium text-muted-foreground">{i.category}</div>
                          <h3 className="truncate text-[13.5px] font-semibold text-foreground" title={i.name}>
                            {i.name}
                          </h3>
                        </div>
                        {matchedSource && SOURCE_BADGE_LABEL[matchedSource.sourceKind] && (
                          <span
                            data-testid={`renewal-source-badge-${i.id}`}
                            title={matchedSource.summary ?? matchedSource.label}
                            className="inline-flex shrink-0 items-center rounded-full border border-border bg-secondary px-2 py-0.5 text-[10.5px] font-semibold text-foreground"
                          >
                            {SOURCE_BADGE_LABEL[matchedSource.sourceKind]}
                          </span>
                        )}
                      </div>

                      {/* Tier 2: Large tabular-nums cost/balance + countdown bar */}
                      <div data-testid="renewal-tier-2" className="space-y-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span
                            title={primaryDisplay.primaryTitle}
                            className={cn(
                              "num truncate text-[17px] font-semibold tracking-tight",
                              isErr ? "text-destructive" : "text-foreground",
                            )}
                          >
                            {primaryDisplay.primary}
                          </span>
                          <span
                            className={cn(
                              "num shrink-0 text-[11.5px]",
                              isErr
                                ? "font-semibold text-destructive"
                                : isWarn
                                  ? "font-semibold text-warn"
                                  : "text-muted-foreground",
                            )}
                          >
                            {primaryDisplay.countdownText}
                          </span>
                        </div>
                        {!isFree &&
                          !isStopped &&
                          /^\d{4}-\d{2}-\d{2}$/.test(i.nextDueDate) && (
                            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                              <span className="whitespace-nowrap">到期日 {i.nextDueDate}</span>
                              {i.alertReason &&
                                (i.missingDate ? (
                                  <button
                                    type="button"
                                    onClick={openEditModal}
                                    className="truncate text-right text-warn underline-offset-2 hover:underline"
                                  >
                                    {i.alertReason}
                                  </button>
                                ) : (
                                  <span className="truncate text-right">{i.alertReason}</span>
                                ))}
                            </div>
                          )}
                        {!isFree &&
                          !/^\d{4}-\d{2}-\d{2}$/.test(i.nextDueDate) &&
                          i.alertReason && (
                            <div className="text-[11px]">
                              {i.missingDate ? (
                                <button
                                  type="button"
                                  onClick={openEditModal}
                                  className="text-warn underline-offset-2 hover:underline"
                                >
                                  {i.alertReason}
                                </button>
                              ) : (
                                <span className="text-muted-foreground">{i.alertReason}</span>
                              )}
                            </div>
                          )}
                        {barPct !== null && (
                          <div className="h-1 w-full overflow-hidden rounded-full bg-secondary">
                            <div
                              className={cn(
                                "h-full rounded-full transition-all",
                                isErr ? "bg-destructive" : isWarn ? "bg-warn" : "bg-foreground/45",
                              )}
                              style={{ width: `${barPct}%` }}
                            />
                          </div>
                        )}
                      </div>

                      {isFree && (i.anomalies?.length ?? 0) > 0 && (
                        <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-warn/30 bg-warn/10 px-2 py-1.5 text-[11px]">
                          <div className="flex items-center gap-1.5 text-foreground">
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden="true" />
                            <span>
                              {[
                                i.costRaw && i.costRaw !== "免费" ? `费用 ${i.costRaw}` : null,
                                i.nextDueDate && i.nextDueDate !== "长期" ? `到期日 ${i.nextDueDate}` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "免费条目存在冗余字段"}
                            </span>
                          </div>
                          <Btn
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              void runOptimisticWrite(
                                `清空 ${i.name}`,
                                (prev) => {
                                  const itemsNext = prev.items.map((row) =>
                                    row.id === i.id
                                      ? normalizeRenewal({
                                          ...row,
                                          nextDueDate: "长期",
                                          costRaw: "免费",
                                          anomalies: [],
                                        })
                                      : row,
                                  );
                                  return {
                                    ...prev,
                                    items: itemsNext,
                                    summary: recomputeRenewalSummary(itemsNext, prev.summary),
                                  };
                                },
                                () => wb.updateRenewal(nodeId, i.id, { nextDueDate: "长期", costRaw: "免费" }),
                                () => `已清空「${i.name}」的冗余到期日与费用`,
                              )
                            }
                          >
                            一键清空到期日/费用
                          </Btn>
                        </div>
                      )}

                      {contradictionAnomalies.length > 0 && (
                        <div className="space-y-1 rounded-md bg-warn/10 px-2 py-1 text-[11px] text-warn">
                          {contradictionAnomalies.map((a, idx) => (
                            <div key={`${a.kind}-${idx}`}>{a.message}</div>
                          ))}
                        </div>
                      )}

                      {i.pendingConfirm && (
                        <PendingConfirmInline
                          key={[i.id, i.costRaw, i.cycle, i.nextDueDate].join(":")}
                          item={i}
                          onConfirm={(patch) =>
                            runOptimisticWrite(
                              `确认 ${i.name}`,
                              (prev) => prev,
                              () => wb.updateRenewal(nodeId, i.id, patch),
                              () => `已确认入账「${i.name}」`,
                            )
                          }
                          onMarkFree={(strippedNotes) =>
                            runOptimisticWrite(
                              `设为免费 ${i.name}`,
                              (prev) => prev,
                              () =>
                                wb.updateRenewal(nodeId, i.id, {
                                  method: "永久免费",
                                  costRaw: "免费",
                                  cycle: "长期",
                                  nextDueDate: "长期",
                                  notes: strippedNotes,
                                }),
                              () => `已将「${i.name}」标为永久免费`,
                            )
                          }
                        />
                      )}

                      {/* Tier 3: One-line purpose/notes + quick actions */}
                      <div
                        data-testid="renewal-tier-3"
                        className="mt-auto space-y-2 border-t border-border/60 pt-2.5"
                      >
                        <p
                          className="truncate text-[11.5px] text-muted-foreground"
                          title={combinedNote.replace(/`([^`]+)`/g, "$1")}
                        >
                          {combinedNote.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1")}
                        </p>
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1">
                            {!isFree &&
                              !isStopped &&
                              (i.canQuickRenew ? (
                                <Btn
                                  size="xs"
                                  variant="outline"
                                  data-testid={`renewal-mark-renewed-${i.id}`}
                                  onClick={() =>
                                    void runOptimisticWrite(
                                      `续费 ${i.name}`,
                                      (prev) => {
                                        const addDays = addCycleDays(i.cycle);
                                        const itemsNext = prev.items.map((row) =>
                                          row.id === i.id
                                            ? {
                                                ...row,
                                                daysUntil: (row.daysUntil ?? 0) + addDays,
                                                alertLevel: "green" as const,
                                                alertReason: null,
                                              }
                                            : row,
                                        );
                                        return {
                                          ...prev,
                                          items: itemsNext,
                                          summary: recomputeRenewalSummary(itemsNext, prev.summary, itemSourcesMap),
                                        };
                                      },
                                      () =>
                                        wb.markRenewalRenewed(nodeId, i.id, {
                                          expectedDueDate: i.nextDueDate,
                                        }),
                                      (payload) => {
                                        const date = payload.items.find((x) => x.id === i.id)?.nextDueDate;
                                        return date ? `已登记续费，下次到期 ${date}` : "已标记为已续费";
                                      },
                                    )
                                  }
                                >
                                  标记已续费
                                </Btn>
                              ) : !isPayAsYouGo && !i.nextDueDate ? (
                                <Btn size="xs" variant="outline" onClick={openEditModal}>
                                  补填到期日
                                </Btn>
                              ) : null)}
                            <Btn size="xs" variant="ghost" onClick={openEditModal}>
                              编辑
                            </Btn>
                          </div>
                          <Btn
                            size="xs"
                            variant="danger"
                            data-testid={`renewal-delete-${i.id}`}
                            onClick={() =>
                              void runOptimisticWrite(
                                `删除 ${i.name}`,
                                (prev) => {
                                  const itemsNext = prev.items.filter((row) => row.id !== i.id);
                                  return {
                                    ...prev,
                                    items: itemsNext,
                                    summary: recomputeRenewalSummary(itemsNext, prev.summary),
                                  };
                                },
                                () => wb.deleteRenewal(nodeId, i.id),
                                () => `已删除「${i.name}」`,
                              )
                            }
                          >
                            <Trash2 size={11} aria-hidden="true" />
                            删除
                          </Btn>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )
      )}

      {edit && (
        <RenewalForm
          initial={edit.input}
          isEdit={Boolean(edit.id)}
          error={error}
          close={() => {
            setEdit(undefined);
            setError("");
          }}
          save={async (input) => {
            const targetId = edit.id;
            const patch = targetId
              ? (Object.fromEntries(
                  Object.entries(input).filter(([k, v]) => v !== edit.input[k as keyof CreateRenewalRequest]),
                ) as Partial<CreateRenewalRequest>)
              : undefined;
            if (
              targetId &&
              patch &&
              edit.input.notes.includes("[待确认") &&
              input.costRaw.trim() !== "" &&
              input.costRaw.trim() !== "待补" &&
              input.cycle.trim() !== "" &&
              input.cycle.trim() !== "待确认" &&
              patch.notes === undefined
            ) {
              const stripped = stripPendingConfirmPrefix(input.notes);
              if (stripped !== edit.input.notes) patch.notes = stripped;
            }
            const saved = await runOptimisticWrite(
              targetId ? `保存 ${input.name}` : `添加 ${input.name}`,
              (prev) => {
                const itemsNext = targetId
                  ? prev.items.map((row) => (row.id === targetId ? normalizeRenewal({ ...row, ...input }) : row))
                  : [
                      normalizeRenewal({
                        ...input,
                        id: `opt-${Date.now()}`,
                        daysUntil: null,
                        missingDate: input.nextDueDate === "待补",
                        lowBalance: false,
                        alertLevel: "none",
                        alertReason: null,
                        canQuickRenew: input.method !== "永久免费" && input.nextDueDate !== "待补",
                        monthlyCostCny: null,
                        monthlyCostUsd: null,
                        creditAmountCny: null,
                        creditAmountUsd: null,
                        anomalies: [],
                      }),
                      ...prev.items,
                    ];
                return {
                  ...prev,
                  items: itemsNext,
                  summary: recomputeRenewalSummary(itemsNext, prev.summary),
                };
              },
              () => (targetId ? wb.updateRenewal(nodeId, targetId, patch ?? {}) : wb.createRenewal(nodeId, input)),
              () => {
                if (!targetId) return `已添加「${input.name}」`;
                if (patch?.nextDueDate === "已停订") return `已登记「${input.name}」停订`;
                if (patch?.method !== undefined || patch?.cycle !== undefined || patch?.costRaw !== undefined) {
                  return `已登记「${input.name}」续费方案变更`;
                }
                return "已保存修改";
              },
            );
            if (saved) setEdit(current => current === edit ? undefined : current);
          }}
        />
      )}
    </div>
  );

  if (embedded) return body;

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-[13px]">
      <PageShell header={<PageHeader title="续费" right={<NodePicker page={page} />} />}>
        {body}
      </PageShell>
    </main>
  );
}
