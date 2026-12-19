import { RemoteHttpError } from "../../../shared/remoteClient";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { safeLoginUrl } from "../../store/gatewayLoginUrl";
export { safeLoginUrl } from "../../store/gatewayLoginUrl";
export {
  ACCOUNT_SOURCE_ORDER,
  accountHealth,
  importPaths,
  isGatewaySource,
  matchAccountRenewal,
  top24hThreadsForAccount,
  type AccountStatusFilter,
} from "../../store/accountDisplay";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { z } from "zod";
import type {
  GatewayAccount,
  GatewayCliDiscoveryItem,
  GatewayRoutingResponse,
  QuotaSource,
  RenewalItem,
  TurnUsageRecord,
} from "../../../shared/protocol";
import { GatewayRoutingResponse as GatewayRoutingResponseSchema } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { supportsAccountLogin } from "./usageHelpers";
import { usePersistedState } from "../../store/persistedState";
import { isResourceFresh, readResource, useModuleInvalidation, writeResource } from "../../store/resourceStore";
import { entryLabel, readAgeLabel, stateLabel, vaultBackendLabel } from "../../store/gatewayLabels";
import { humanizeError } from "../../store/errorHumanize";
import { Btn, EmptyState, cn } from "../../ui";
import { AlertBanner } from "../../ui/AlertBanner";
import { UsageAccountPoolSection, type OpenMoreMenuState, type ResetCardTarget } from "./UsageAccountPools";
import { formatFamilyPoolSummaryText, quotaSourceId, resolveEffectiveAccountState } from "../../store/quotaDisplay";
import { ResetCardModal } from "../../widgets/AccountCard/ResetCardModal";
import {
  accountHealth,
  buildAccountPools,
  healthDot,
  importPaths,
  isGatewaySource,
  matchAccountRenewal,
  top24hThreadsForAccount,
  type AccountStatusFilter,
} from "../../store/accountDisplay";
import { AccountAliasModal, AccountLoginBanner, AccountLoginModal } from "../../widgets/AccountCard/AccountLoginModal";
import { AccountMoreMenuPopover } from "../../widgets/AccountCard/AccountMoreMenuPopover";
import { getDesktopRelayApi, startAccountLoginWithRelay } from "../../widgets/AccountCard/oauthRelay";

type Account = z.infer<typeof GatewayAccount>;
type QuotaRow = QuotaSource["accounts"][number];

const FALLBACK_LOGIN_SOURCES: { id: string; name: string }[] = [
  { id: "antigravity", name: "AGY" },
  { id: "devin", name: "Devin" },
  { id: "codex", name: "Codex" },
  { id: "cursor", name: "Cursor" },
  { id: "factory", name: "Factory" },
  { id: "warp", name: "Warp" },
];
const isRotatingCliSource = (id: string) => /codex|factory/i.test(id);
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
const isBooleanRecord = (v: unknown): v is Record<string, boolean> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "boolean");
function boundedPoolMap(map: Record<string, boolean>, max = 200): Record<string, boolean> {
  const entries = Object.entries(map);
  return entries.length <= max ? map : Object.fromEntries(entries.slice(-max));
}

function accountActionError(error: unknown): string {
  const label = api.errorLabel(error);
  if (!(error instanceof RemoteHttpError) || [401, 403].includes(error.status)) return label;
  const detail = error.reason?.trim() || error.detail?.trim() || error.errorEnvelope?.redactedText?.trim() || label;
  if (detail === "Antigravity OAuth client configuration is incomplete") {
    return "这台机器的 AGY 登录配置不完整，请补全配置后再重新登录。";
  }
  if (detail === "Antigravity OAuth client configuration is unavailable") return "这台机器读不到 AGY 登录配置。";
  if (detail === "Codex OAuth 未返回可识别账号邮箱" || detail === "Google OAuth 未返回账号邮箱") return detail;
  if (error.status !== 409) return label;
  if (detail === "Account operation in progress") return "此账号有操作正在进行，完成后可重试。";
  if (detail === "Account renewal still in progress") return "此账号正在续期，完成后可重试。";
  return error.reason || error.detail || error.errorEnvelope?.redactedText
    ? label : "账号状态冲突，请刷新账号后再试。";
}

export function AccountManagerPanel({
  nodeId,
  sources,
  quotaSources = [],
  quotaRows = quotaSources.flatMap((s) => s.accounts.map((quota) => ({ source: s.id, quota }))),
  initialStatus = "all",
  recentTurns,
  renewals,
  bannerHost,
  focusedPool,
  onFocusPoolConsumed,
  reloginRequest,
  onReloginRequestConsumed,
  focusSource,
  refreshKey,
  onRefreshQuotas,
  nodeSwitcher,
  showDiagnostics = false,
  hideEmbeddedRouting = false,
  channelOrder,
  hiddenChannels,
  density = "comfortable",
  toolbarExtra,
  extraAccountSection,
  embeddedScroll = false,
}: {
  nodeId: string;
  sources: { id: string; name: string }[];
  quotaSources?: QuotaSource[];
  quotaRows?: { source: string; quota: QuotaRow }[];
  initialStatus?: AccountStatusFilter;
  recentTurns?: TurnUsageRecord[];
  renewals?: RenewalItem[];
  bannerHost?: HTMLElement | null;
  focusedPool?: { sourceId: string; seq: number } | null;
  onFocusPoolConsumed?: () => void;
  reloginRequest?: { sourceId: string; seq: number } | null;
  onReloginRequestConsumed?: () => void;
  focusSource?: string | null;
  refreshKey?: number;
  onRefreshQuotas?: () => void;
  nodeSwitcher?: ReactNode;
  showDiagnostics?: boolean;
  hideEmbeddedRouting?: boolean;
  channelOrder?: readonly string[];
  hiddenChannels?: ReadonlySet<string>;
  density?: "comfortable" | "compact";
  toolbarExtra?: ReactNode;
  extraAccountSection?: ReactNode;
  embeddedScroll?: boolean;
}) {
  const revision = api.useWorkbench((s) => s.gatewayRevision);
  const nodeConfig = api.useWorkbench((s) => s.nodes[nodeId]?.config);
  const online = api.useWorkbench((s) => {
    const n = s.nodes[nodeId];
    return n?.status === "online" || (n?.status === "reconnecting" && Boolean(n.snapshot));
  });
  const snapshotThreads = api.useWorkbench((s) => s.nodes[nodeId]?.snapshot?.threads) ?? [];
  const threadTitleMap = useMemo(() => new Map(snapshotThreads.map((t) => [t.threadId, t.title])), [snapshotThreads]);
  const status = api.useNodeRead(online ? nodeId : "", revision, useCallback((signal) => api.governanceClient(nodeId).gatewayStatus(signal), [nodeId]));

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [fetchedTurns, setFetchedTurns] = useState<TurnUsageRecord[]>([]);
  const [fetchedRenewals, setFetchedRenewals] = useState<RenewalItem[]>([]);
  const effectiveTurns = recentTurns ?? fetchedTurns;
  const effectiveRenewals = renewals ?? fetchedRenewals;

  const routingInvalidation = useModuleInvalidation(nodeId, "routing");
  const routingRev = `${revision}#${routingInvalidation}`;
  const [routingData, setRoutingData] = useState<GatewayRoutingResponse | undefined>(
    () => readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev)?.data,
  );
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingError, setRoutingError] = useState("");
  const [migrationNotice, setMigrationNotice] = useState("");
  const [migrationDoctorHint, setMigrationDoctorHint] = useState("");
  const routingLock = useRef(false);
  const routingGen = useRef(0);
  const routingAbortRef = useRef<AbortController | null>(null);

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"login" | "import" | null>(null);
  const options = sources.filter((s) => isGatewaySource(s.id) && supportsAccountLogin(s.id));
  const effectiveOptions = options.length ? options : FALLBACK_LOGIN_SOURCES;
  const [source, setSource] = useState(effectiveOptions[0]?.id ?? "");
  const [host, setHost] = useState("");
  const [files, setFiles] = useState("");
  const [accessOnly, setAccessOnly] = useState(() => isRotatingCliSource(effectiveOptions[0]?.id ?? ""));
  const [discovery, setDiscovery] = useState<{ items: GatewayCliDiscoveryItem[]; warnings?: string[] }>({ items: [] });
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [deletingKeys, setDeletingKeys] = useState<Set<string>>(() => new Set());
  const deletingKeysRef = useRef<Set<string>>(new Set());
  const [pendingOps, setPendingOps] = useState<Set<string>>(() => new Set());
  const pendingOpsRef = useRef<Set<string>>(new Set());
  const session = api.useWorkbench((s) => s.activeLoginSessions[nodeId]);
  const [notice, setNotice] = useState("");
  const [loginError, setLoginError] = useState("");
  const [modalLoginWait, setModalLoginWait] = useState(false);
  const runLockRef = useRef(false);
  const [quotaFeedback, setQuotaFeedback] = useState<{ key: string; message: string; failed: boolean }>();
  const [alias, setAlias] = useState<{ agent: string; email: string; value: string }>();
  const [resetTarget, setResetTarget] = useState<ResetCardTarget>();
  const [menuRequest, setOpenMoreMenu] = useState<OpenMoreMenuState | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingClaude, setRefreshingClaude] = useState(false);
  const claudeRefreshLock = useRef(false);
  const [showDisabled, setShowDisabled] = usePersistedState<boolean>("syn-ui:accounts-show-disabled", false, isBoolean);
  const [collapsedPools, setCollapsedPools] = usePersistedState<Record<string, boolean>>("syn-ui:accounts-collapsed-pools", {}, isBooleanRecord);
  const [highlightedPool, setHighlightedPool] = useState<string | null>(null);

  const handledReloginSeqRef = useRef<number | null>(null);

  const remote = () => api.governanceClient(nodeId);
  const accountGeneration = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; accountGeneration.current++; };
  }, [nodeId]);

  async function refreshAccounts(signal?: AbortSignal) {
    const request = ++accountGeneration.current;
    const r = await remote().gatewayAccounts(signal);
    if (mounted.current && request === accountGeneration.current && !signal?.aborted) { setAccounts(r.accounts); setError(r.error ?? ""); setAccountsLoaded(true); }
  }
  function changed() {
    api.applyWorkbenchEvent(nodeId, { type: "gateway-updated", at: new Date().toISOString() });
  }

  async function refreshRouting() {
    if (!nodeId || !online) return;
    routingAbortRef.current?.abort();
    const controller = new AbortController();
    routingAbortRef.current = controller;
    const seq = ++routingGen.current;
    setRoutingError("");
    try {
      const r = await api.loadGatewayRouting(nodeId, controller.signal);
      if (seq === routingGen.current && !controller.signal.aborted) {
        setRoutingData(r);
        setRoutingError("");
        writeResource(nodeId, "routing", routingRev, r);
      }
    } catch (e) {
      if (seq === routingGen.current && !controller.signal.aborted) setRoutingError(api.errorLabel(e));
    }
  }

  useEffect(() => {
    if (!nodeId || !online) return;
    const cached = readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev);
    if (cached && isResourceFresh(cached, 30_000) && !refreshKey) {
      setRoutingData(cached.data);
      return () => { routingGen.current++; routingAbortRef.current?.abort(); };
    }
    if (cached) setRoutingData(cached.data);
    void refreshRouting();
    return () => { routingGen.current++; routingAbortRef.current?.abort(); };
  }, [nodeId, routingRev, online, refreshKey]);

  async function saveRouting(task: () => Promise<unknown>): Promise<boolean> {
    if (routingLock.current) return false;
    routingLock.current = true;
    setRoutingBusy(true);
    setMigrationNotice("");
    setMigrationDoctorHint("");
    try {
      const result = GatewayRoutingResponseSchema.safeParse(await task());
      if (!mounted.current) return false;
      if (result.success) {
        routingGen.current++;
        setRoutingData(result.data);
        writeResource(nodeId, "routing", routingRev, result.data);
        if (result.data.warning) toast.warning(result.data.warning);
        else toast.success("已保存，对新会话生效");
        return true;
      } else {
        await refreshRouting();
        if (mounted.current) toast.warning("没有收到有效的保存回执，请核对当前设置");
        return false;
      }
    } catch (e) {
      if (!mounted.current) return false;
      const conflictCode = api.conflictCodeOf(e);
      const label = api.errorLabel(e);
      if (conflictCode === "MIGRATION_PENDING") { setMigrationNotice(label); toast.error(label); }
      else if (conflictCode === "REVISION_CONFLICT") { toast.warning(label); await refreshRouting(); }
      else { toast.error(label); await refreshRouting(); }
      return false;
    } finally {
      routingLock.current = false;
      setRoutingBusy(false);
    }
  }

  async function inspectMigrationFix() {
    try {
      const report = await remote().doctor();
      const check = report.checks.find((c) => c.id === "selector_strategy");
      setMigrationDoctorHint(check ? [check.summary, check.suggestion].filter(Boolean).join(" · ") : "请在终端运行 `syn doctor` 检查并升级迁移项");
    } catch (err) {
      setMigrationDoctorHint(api.errorLabel(err));
    }
  }

  async function refreshQuota(provider: string, account?: string) {
    await run(async () => {
      const result = await remote().gatewayQuotaRefresh({ provider, ...(account && { account }) });
      const state = result.refresh;
      setQuotaFeedback({
        key: account ? provider + ":" + account : provider,
        message: state === "failed" ? "额度刷新失败" : state === "no-new-quota" ? "未取得新额度" : state === "updated" ? "额度已刷新" : "已提交额度刷新",
        failed: state === "failed",
      });
      return result;
    });
  }

  async function refreshClaude() {
    if (claudeRefreshLock.current || !online) return;
    claudeRefreshLock.current = true;
    setRefreshingClaude(true);
    try {
      const result = await remote().gatewayQuotaRefresh({ provider: "claude" });
      if (result.refresh === "failed") toast.error("Claude Team 额度刷新失败");
      else if (result.refresh === "no-new-quota") toast.info("Claude Team 未取得新读数，保留上次额度");
      else if (result.refresh === "updated") toast.success("Claude Team 额度已刷新");
      onRefreshQuotas?.();
    } catch (e) {
      toast.error(api.errorLabel(e));
    } finally {
      setRefreshingClaude(false);
      claudeRefreshLock.current = false;
    }
  }

  const quotaMessage = (key: string) =>
    quotaFeedback?.key === key && (
      <AlertBanner variant={quotaFeedback.failed ? "error" : "info"} role={quotaFeedback.failed ? "alert" : "status"} compact className="text-[11px]">
        {quotaFeedback.message}
      </AlertBanner>
    );

  async function run(task: () => Promise<unknown>, invalidate = true) {
    if (busy || runLockRef.current) return;
    runLockRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    setQuotaFeedback(undefined);
    try {
      const result = await task();
      if (result && typeof result === "object") {
        const notes = ["warning", "scopeNote"].flatMap((k) =>
          k in result && typeof result[k as keyof typeof result] === "string" ? [String(result[k as keyof typeof result])] : [],
        );
        setNotice(notes.join(" · "));
      }
      if (invalidate && !(result && typeof result === "object" && "refresh" in result && result.refresh !== "updated")) changed();
    } catch (e) {
      setError(accountActionError(e));
    } finally {
      runLockRef.current = false;
      setBusy(false);
    }
  }

  useEffect(() => { setAccountsLoaded(false); }, [nodeId]);
  useEffect(() => {
    if (!nodeId || !online) return;
    const c = new AbortController();
    void refreshAccounts(c.signal).catch((e) => {
      if (!c.signal.aborted) { setError(api.errorLabel(e)); setAccountsLoaded(true); }
    });
    return () => c.abort();
  }, [nodeId, revision, online, refreshKey]);

  const hasTurnsProp = recentTurns !== undefined;
  const hasRenewalsProp = renewals !== undefined;
  useEffect(() => {
    if (!nodeId || !online || (hasTurnsProp && hasRenewalsProp)) return;
    const c = new AbortController();
    if (!hasTurnsProp) {
      void Promise.resolve().then(() => api.loadUsageSummary(nodeId, "24h", c.signal))
        .then((res) => { if (!c.signal.aborted) setFetchedTurns(res.ledger?.recentTurns ?? []); })
        .catch(() => { /* optional enrichment */ });
    }
    if (!hasRenewalsProp) {
      void Promise.resolve().then(() => api.getRenewals(nodeId, c.signal))
        .then((res) => { if (!c.signal.aborted) setFetchedRenewals(res.items ?? []); })
        .catch(() => { /* optional enrichment */ });
    }
    return () => c.abort();
  }, [nodeId, revision, online, hasTurnsProp, hasRenewalsProp]);

  useEffect(() => {
    if (session?.state !== "running" || !online) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const poll = async () => {
      try {
        const next = await remote().gatewayLoginStatus(session.sessionId);
        const current = api.useWorkbench.getState().activeLoginSessions[nodeId];
        if (!active || current?.sessionId !== session.sessionId || current.state !== "running") return;
        api.saveGatewayLoginSession(nodeId, session.agent, next);
        failures = 0;
        setLoginError("");
        if (next.state === "completed") { setModalLoginWait(false); setMode((cur) => (cur === "login" ? null : cur)); changed(); }
        else if (next.state === "running") timer = setTimeout(poll, 3000);
        else setModalLoginWait(false);
      } catch (e) {
        if (!active) return;
        if (e instanceof RemoteHttpError && e.status === 404) {
          api.clearGatewayLoginSession(nodeId, session.sessionId);
          setLoginError("登录会话已失效，请重新登录");
          return;
        }
        setLoginError("暂时无法读取登录状态，保留会话并自动重试");
        timer = setTimeout(poll, Math.min(30000, 3000 * 2 ** Math.min(failures++, 4)));
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [session?.sessionId, session?.state, nodeId, online]);

  async function cancelLogin() {
    if (!session) return;
    if (session.relayId && api.finishGatewayLoginRelay(nodeId, session.relayId)) {
      void getDesktopRelayApi()?.oauthRelayCancel?.(session.relayId).catch(() => {});
    }
    try {
      const next = await remote().gatewayLoginStatus(session.sessionId, true);
      const current = api.useWorkbench.getState().activeLoginSessions[nodeId];
      if (current?.sessionId !== session.sessionId || current.state !== "running") return;
      api.saveGatewayLoginSession(nodeId, session.agent, next);
      return next;
    } catch (e) {
      if (e instanceof RemoteHttpError && e.status === 404) {
        api.clearGatewayLoginSession(nodeId, session.sessionId);
        setLoginError("登录会话已失效，请重新登录");
      } else throw e;
    }
  }

  const locked = busy || !online;
  useEffect(() => {
    if (mode !== "import" || locked) return;
    let active = true;
    setDiscoveryLoading(true);
    void remote().gatewayAccountsDiscover().then(
      (result) => { if (active) setDiscovery({ items: result.items ?? [], warnings: result.warnings }); },
      () => { if (active) setDiscovery({ items: [], warnings: ["暂时无法扫描本机厂商凭据"] }); },
    ).finally(() => { if (active) setDiscoveryLoading(false); });
    return () => { active = false; };
  }, [mode, locked, nodeId]);

  async function importDiscovered(item: GatewayCliDiscoveryItem) {
    await run(async () => {
      const result = await remote().gatewayAccountImport({
        agent: item.provider,
        files: [item.filePath],
        ...(item.recommendedAccessOnly ? { accessOnly: true } : {}),
        source: item.source,
      });
      toast.success(`已导入 ${item.accountHint || item.provider}`);
      return result;
    });
  }

  const vault = status?.data?.vault;
  const own = status?.data?.backendMode === "own";
  const magpie = status?.data?.magpie;
  const url = safeLoginUrl(session?.url);
  const rejectedLoginUrl = Boolean((session?.url || session?.urlRejected) && !url);

  const sourceChoices = useMemo(() => {
    const byBrand = new Map<string, { id: string; name: string }>();
    const candidates = [
      ...effectiveOptions,
      ...accounts.filter((a) => isGatewaySource(a.agent)).map((a) => ({ id: a.agent, name: entryLabel(a.agent) })),
    ];
    for (const s of candidates) {
      const brand = normalizeBrandId(s.id);
      const key = brand || s.id.toLowerCase();
      const displayName = brand === "agy" ? "AGY" : (s.name || entryLabel(s.id));
      const existing = byBrand.get(key);
      if (!existing) byBrand.set(key, { id: s.id, name: displayName });
      else if (brand === "agy" && s.id.toLowerCase() === "antigravity" && existing.id.toLowerCase() === "agy") {
        byBrand.set(key, { id: s.id, name: "AGY" });
      }
    }
    return [...byBrand.values()];
  }, [effectiveOptions, accounts]);

  useEffect(() => {
    if (!source || !sourceChoices.some((s) => s.id === source)) {
      if (sourceChoices[0]?.id) setSource(sourceChoices[0].id);
    }
  }, [source, sourceChoices]);
  useEffect(() => { if (isRotatingCliSource(source)) setAccessOnly(true); }, [source]);

  async function runCardOp(opKey: string, task: () => Promise<unknown>) {
    if (!online || pendingOpsRef.current.has(opKey)) return;
    pendingOpsRef.current.add(opKey);
    setPendingOps(new Set(pendingOpsRef.current));
    setError("");
    setNotice("");
    try {
      const result = await task();
      if (result && typeof result === "object") {
        const notes = ["warning", "scopeNote"].flatMap((k) =>
          k in result && typeof result[k as keyof typeof result] === "string" ? [String(result[k as keyof typeof result])] : [],
        );
        if (notes.length) setNotice(notes.join(" · "));
      }
      await refreshAccounts().catch(() => {});
      changed();
    } catch (e) {
      setError(accountActionError(e));
    } finally {
      pendingOpsRef.current.delete(opKey);
      setPendingOps(new Set(pendingOpsRef.current));
    }
  }

  function togglePoolMembership(a: Account, nextPoolRemoved: boolean, opKey = `pool:${a.agent}:${a.email}`) {
    void runCardOp(opKey, () => remote().gatewayAccountPool({ agent: a.agent, email: a.email, poolRemoved: nextPoolRemoved }));
  }

  async function deleteAccount(a: Account) {
    const key = a.agent + ":" + a.email;
    if (deletingKeysRef.current.has(key)) return;
    deletingKeysRef.current.add(key);
    setDeletingKeys((current) => new Set(current).add(key));
    try {
      await run(async () => {
        try {
          const receipt = await remote().gatewayAccountDelete({ agent: a.agent, email: a.email });
          if (!receipt.ok) throw new api.WorkbenchInputError(receipt.warning || "未确认删除，请重试");
          // The initiating popover closed on click. A different account may be open by now.
          return receipt;
        } catch (error) {
          if (mounted.current) setQuotaFeedback({ key, failed: true, message: accountActionError(error) });
          throw error;
        }
      });
    } finally {
      deletingKeysRef.current.delete(key);
      setDeletingKeys((current) => { const next = new Set(current); next.delete(key); return next; });
    }
  }

  const doRelayLogin = (opts: { agent: string; email?: string; host?: string }) =>
    startAccountLoginWithRelay({
      nodeId,
      nodeConfig,
      opts,
      onError: setError,
      onLoginError: setLoginError,
      onRelayCompleted: () => {
        if (!mounted.current) return;
        setModalLoginWait(false);
        setMode((cur) => (cur === "login" ? null : cur));
        void refreshAccounts().catch(() => {});
        changed();
      },
    });

  async function reloginAccount(a: Account) {
    await run(() => doRelayLogin({ agent: a.agent, email: a.email }));
  }

  useEffect(() => {
    if (!reloginRequest?.sourceId || handledReloginSeqRef.current === reloginRequest.seq || !online) return;
    const canonical = normalizeBrandId(reloginRequest.sourceId);
    if (canonical === "claude") {
      handledReloginSeqRef.current = reloginRequest.seq;
      onReloginRequestConsumed?.();
      void api.openClaudeLoginTerminal(nodeId, {}).catch((e) => toast.error(api.errorLabel(e)));
      return;
    }
    if (!accountsLoaded) return;
    handledReloginSeqRef.current = reloginRequest.seq;
    onReloginRequestConsumed?.();
    const targetAcc = accounts.find((a) => {
      if (a.poolRemoved || normalizeBrandId(a.agent) !== canonical) return false;
      const qRow = quotaRows.find((r) => normalizeBrandId(r.source) === canonical && r.quota.id.toLowerCase() === a.email.toLowerCase())?.quota;
      return Boolean(a.needsReauth || resolveEffectiveAccountState(qRow ?? {}) === "needsLogin");
    });
    if (targetAcc && targetAcc.canManage && isGatewaySource(targetAcc.agent)) {
      void reloginAccount(targetAcc);
    } else {
      openLogin(canonical);
    }
  }, [reloginRequest?.seq, reloginRequest?.sourceId, online, accountsLoaded, accounts, quotaRows, nodeId, onReloginRequestConsumed]);

  function openLogin(id?: string) {
    if (id) {
      const matched = sourceChoices.find((o) => normalizeBrandId(o.id) === normalizeBrandId(id));
      setSource(matched ? matched.id : id);
    }
    setModalLoginWait(false);
    setMode("login");
  }

  async function startLoginForVendor(targetAgent: string) {
    await run(async () => {
      const result = await doRelayLogin({
        agent: targetAgent,
        ...(targetAgent.includes("copilot") && host.trim() ? { host: host.trim() } : {}),
      });
      if (result.state === "running") setModalLoginWait(true);
      else { setModalLoginWait(false); setMode(null); }
      return result;
    });
  }

  const shownGatewayAccounts = accounts.filter((a) => isGatewaySource(a.agent) || a.renewalOwner === "claude-cli");
  const focusBrand = focusSource ? normalizeBrandId(focusSource) : null;
  const { pools, totalActiveCount, totalDisabledCount, issueCount } = useMemo(
    () =>
      buildAccountPools({
        shownGatewayAccounts,
        quotaSources,
        quotaRows,
        routingData,
        showDisabled,
        claudeInstalled: status?.data?.claude?.installed,
        focusBrand,
        channelOrder,
        hiddenChannels,
      }),
    [shownGatewayAccounts, quotaSources, quotaRows, routingData, showDisabled, status?.data?.claude?.installed, focusBrand, channelOrder, hiddenChannels],
  );

  // Derive the current target from the stable account ID. Refresh may have changed
  // its alias, login state, authority or even removed the original card.
  const menuItem = menuRequest && menuRequest.nodeId === nodeId && online
    ? pools.flatMap(p => p.items).find(i => i.canManage && i.key === menuRequest.key)
    : undefined;
  const openMoreMenu = menuRequest && menuItem?.gatewayAccount ? {
    ...menuRequest,
    acc: menuItem.gatewayAccount,
    needsReloginInBar: Boolean(menuItem.gatewayAccount.needsReauth || menuItem.quotaRow?.state === "needsLogin"
      || accountHealth(menuItem.gatewayAccount, menuItem.quotaRow).effectiveState === "needsLogin"),
  } : null;
  useEffect(() => {
    if (menuRequest && !menuItem) setOpenMoreMenu(null);
  }, [menuRequest, menuItem]);

  const focusId = focusedPool?.sourceId && normalizeBrandId(focusedPool.sourceId);
  const focusReady = !!focusId && pools.some(pool => pool.id === focusId);
  useEffect(() => {
    if (!focusReady || !focusId) return;
    const key = nodeId + ":" + focusId;
    setCollapsedPools(prev => prev[key] ? boundedPoolMap({...prev, [key]:false}) : prev);
    setHighlightedPool(focusId);
    const timer = setTimeout(() => {
      const target = document.getElementById("quota-src-" + nodeId + "-" + focusId);
      const body = target?.closest<HTMLElement>("[data-page-shell-body]");
      if (target && body && typeof body.scrollTo === "function") {
        const top = Math.max(0, body.scrollTop + target.getBoundingClientRect().top - body.getBoundingClientRect().top - 16);
        body.scrollTo({ top, behavior: "smooth" });
      }
      onFocusPoolConsumed?.();
    }, 30);
    return () => clearTimeout(timer);
  }, [focusReady, focusId, focusedPool?.seq, nodeId, onFocusPoolConsumed, setCollapsedPools]);

  useEffect(() => {
    if (!highlightedPool) return;
    const timer = setTimeout(() => setHighlightedPool(null), 2200);
    return () => clearTimeout(timer);
  }, [highlightedPool, focusedPool?.seq]);

  const gatewaySourceIds = pools.map((p) => p.id).filter((id) => isGatewaySource(id));
  const agentFor = (id: string) =>
    shownGatewayAccounts.find((a) => quotaSourceId(a.agent) === id)?.agent ??
    quotaSources.find((s) => normalizeBrandId(s.id) === id)?.id ??
    id;

  async function refreshAll() {
    const targets = gatewaySourceIds.length ? gatewaySourceIds : effectiveOptions.map((o) => normalizeBrandId(o.id));
    if (!targets.length || busy || runLockRef.current) return;
    setRefreshingAll(true);
    try {
      await run(async () => {
        const results = await Promise.allSettled(targets.map((id) => remote().gatewayQuotaRefresh({ provider: agentFor(id) })));
        const failed = results.filter((r) => r.status === "rejected" || r.value.refresh === "failed").length;
        setQuotaFeedback({ key: "all", failed: failed > 0, message: failed ? `${failed} 个来源刷新失败` : `已提交 ${targets.length} 个来源的额度刷新` });
      });
      onRefreshQuotas?.();
    } finally {
      setRefreshingAll(false);
    }
  }

  const isPoolOpen = (poolKey: string) => (poolKey in collapsedPools ? !collapsedPools[poolKey] : true);
  function togglePool(poolKey: string) {
    const currentlyOpen = isPoolOpen(poolKey);
    setCollapsedPools((prev) => boundedPoolMap({ ...prev, [poolKey]: currentlyOpen }));
  }

  const routingDisabled = routingBusy || !online || (routingData ? !routingData.canChange : false);
  const arrangeDisabled = routingDisabled || (routingData ? !routingData.canArrangeAccounts : false);
  const arrangeWhy = !online ? "机器离线，暂时不能调整" : routingData && !routingData.canChange ? "这台机器暂时不允许修改设置" : routingData && !routingData.canArrangeAccounts ? "这台机器还没装好账号排序功能" : routingBusy ? "正在保存…" : undefined;

  function moveRoutingAccount(engine: "agy" | "codex", user: string, delta: number) {
    if (!routingData || !routingData.canArrangeAccounts) return;
    const users = routingData[engine].accounts.map((a) => a.user);
    const idx = users.findIndex((u) => u.toLowerCase() === user.toLowerCase());
    if (idx < 0 || idx + delta < 0 || idx + delta >= users.length) return;
    [users[idx], users[idx + delta]] = [users[idx + delta], users[idx]];
    void saveRouting(() => api.setRoutingOrder(nodeId, { engine, users, revision: routingData.revision }));
  }

  function reorderRoutingAccounts(engine: "agy" | "codex", nextOrder: string[]) {
    if (!routingData || !routingData.canArrangeAccounts) return;
    const current = routingData[engine].accounts.map((a) => a.user);
    const byLower = new Map(current.map((u) => [u.toLowerCase(), u]));
    const users = nextOrder.map((u) => byLower.get(u.toLowerCase())).filter((u): u is string => Boolean(u));
    if (users.length !== current.length || new Set(users).size !== current.length) return;
    if (users.every((u, i) => u === current[i])) return;
    void saveRouting(() => api.setRoutingOrder(nodeId, { engine, users, revision: routingData.revision }));
  }

  async function submitAutoSwitchRouting(
    sourceId: string,
    payload: {
      vendorAutoSwitch?: Record<string, boolean>;
      accountAutoSwitch?: { provider: string; account: string; enabled: boolean };
    },
  ) {
    const brand = normalizeBrandId(sourceId);
    const engine = brand === "agy" ? "agy" : brand === "codex" ? "codex" : "lenny";
    const ok = await saveRouting(() =>
      api.setRoutingStrategy(nodeId, { engine, ...payload, revision: routingData?.revision }),
    );
    if (ok) {
      await refreshAccounts().catch(() => {
        /* Account list refresh is best-effort; gateway revision tick will resync. */
      });
    }
  }

  function toggleVendorAutoSwitch(poolId: string, nextEnabled: boolean) {
    const brand = normalizeBrandId(poolId);
    const canonical = brand === "agy" ? "antigravity" : brand && brand !== "unknown" ? brand : poolId.trim().toLowerCase().replace(/^plugin:/, "");
    void submitAutoSwitchRouting(poolId, { vendorAutoSwitch: { [canonical]: nextEnabled } });
  }

  function toggleAccountAutoSwitch(provider: string, account: string, nextEnabled: boolean) {
    void submitAutoSwitchRouting(provider, { accountAutoSwitch: { provider, account, enabled: nextEnabled } });
  }

  const loginBanner = session ? (
    <AccountLoginBanner
      session={session}
      safeUrl={url}
      rejectedLoginUrl={rejectedLoginUrl}
      locked={locked}
      onOpenExternalError={(err) => setError(api.errorLabel(err))}
      onCancel={() => void run(cancelLogin)}
    />
  ) : null;

  const hasGatewayIssue = Boolean((magpie && !magpie.running) || issueCount > 0);

  return (
    <div
      className={cn(
        "m54-panel flex flex-col gap-2.5",
        embeddedScroll && "min-h-0 flex-1 overflow-hidden",
      )}
      data-testid="account-manager"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {!focusSource && <h2 className="text-sm font-semibold">全部账号</h2>}
        <div data-testid="account-status-line" className={cn("flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-4", hasGatewayIssue ? "text-warn" : "text-muted-foreground")}>
          {magpie || vault || own ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className={cn("size-1.5 rounded-full", magpie?.running ? "bg-ok" : "bg-warn")} />
                Syn 自建网关（{magpie?.running ? "运行中" : "未运行"}）
              </span>
              {vault && (
                <span data-testid="vault-backend">
                  {totalActiveCount > vault.accountCount
                    ? `共 ${totalActiveCount} 个启用账号（${vault.accountCount} 个加密保存于 ${vaultBackendLabel(vault.backend)}）`
                    : `加密保存于 ${vaultBackendLabel(vault.backend)} · ${vault.accountCount} 个账号`}
                </span>
              )}
              {issueCount > 0 && <span className="rounded bg-warn/10 px-1.5 py-0.5 text-warn">{issueCount} 个账号需关注</span>}
            </>
          ) : (
            <span className="text-muted-foreground/70">{status?.error ? "网关状态暂不可读，仍可操作账号" : `共 ${totalActiveCount} 个启用账号`}</span>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {nodeSwitcher}
          {toolbarExtra}
          {totalDisabledCount > 0 && (
            <Btn size="xs" variant={showDisabled ? "solid" : "outline"} pressed={showDisabled} data-testid="toggle-disabled-accounts" onClick={() => setShowDisabled((v) => !v)}>
              已停用账号 ({totalDisabledCount})
            </Btn>
          )}
          <Btn size="xs" variant="solid" data-testid="add-account-btn" disabled={locked || session?.state === "running" || !effectiveOptions.length} onClick={() => openLogin(focusBrand ?? undefined)}>
            <Plus size={12} aria-hidden />添加账号
          </Btn>
          <Btn size="xs" variant="outline" loading={refreshingAll} disabled={locked || !effectiveOptions.length} onClick={() => void refreshAll()}>
            <RefreshCw size={12} aria-hidden />刷新额度
          </Btn>
        </div>
      </div>

      {loginBanner && (bannerHost ? createPortal(loginBanner, bannerHost) : <div className="shrink-0">{loginBanner}</div>)}
      {(notice || session?.warning) && <AlertBanner variant="warning" compact className="shrink-0">{[notice, session?.warning].filter((v, i, a) => v && a.indexOf(v) === i).join(" · ")}</AlertBanner>}
      {(loginError || session?.relayError) && <AlertBanner variant="warning" compact className="shrink-0">{loginError || session?.relayError}</AlertBanner>}
      {!!routingData?.auxiliaryAlerts?.length && (
        <AlertBanner variant="warning" className="shrink-0">
          {routingData.auxiliaryAlerts.map((a) => <p key={a.id}>{a.detail}</p>)}
        </AlertBanner>
      )}
      {migrationNotice && (
        <AlertBanner variant="warning" role="alert" data-testid="routing-migration-pending" showIcon className="shrink-0 border-warn/40" action={<Btn size="xs" variant="outline" onClick={() => void inspectMigrationFix()}>检查迁移状态</Btn>}>
          <div className="space-y-0.5">
            <p className="font-medium text-foreground">{migrationNotice}</p>
            {migrationDoctorHint && <p className="text-[11px] text-muted-foreground">{migrationDoctorHint}</p>}
          </div>
        </AlertBanner>
      )}
      {routingError && !routingData && !hideEmbeddedRouting && (
        <AlertBanner variant="warning" role="alert" data-testid="routing-load-error" className="shrink-0 border-warn/40" action={<Btn size="xs" variant="outline" onClick={() => void refreshRouting()}>重试</Btn>}>
          分流与模型路由读取失败：{routingError}
        </AlertBanner>
      )}
      {error && (() => {
        const h = humanizeError(error);
        return (
          <AlertBanner variant="error" className="shrink-0 border-destructive/30 bg-destructive/5">
            <div className="space-y-1">
              <p className="font-medium text-destructive">{h.headline}</p>
              {h.guidance && <p className="text-muted-foreground">{h.guidance}</p>}
              {h.hasRawDetails && (
                <details className="text-[11px] text-muted-foreground">
                  <summary className="w-fit cursor-pointer select-none hover:text-foreground">查看原始技术详情</summary>
                  <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-background/60 px-2 py-1 font-mono text-[11px]">{error}</pre>
                </details>
              )}
            </div>
          </AlertBanner>
        );
      })()}
      {quotaMessage("all")}

      <div className={cn("space-y-2.5", embeddedScroll && "min-h-0 flex-1 overflow-y-auto pb-8")}>
        {extraAccountSection}

        {!accountsLoaded && online && !error && !quotaSources.length ? (
          <div data-testid="accounts-loading-skeleton" className={cn("grid grid-cols-1 gap-2.5 md:grid-cols-2", density === "compact" ? "lg:grid-cols-3 2xl:grid-cols-4" : "xl:grid-cols-3")} aria-label="正在读取账号">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-28 animate-pulse rounded-lg hairline bg-card/70 p-3">
                <div className="h-3.5 w-32 rounded bg-accent/70" />
                <div className="mt-2.5 h-2.5 w-48 rounded bg-accent/50" />
                <div className="mt-6 h-2 w-full rounded bg-accent/40" />
              </div>
            ))}
          </div>
        ) : pools.length === 0 ? (
          <EmptyState
            title={totalDisabledCount > 0 ? "所有账号均已停用" : focusBrand ? `暂无 ${entryLabel(focusBrand)} 账号` : "还没有接入账号"}
            hint={
              totalDisabledCount > 0
                ? `当前有 ${totalDisabledCount} 个已停用账号，点上方「已停用账号 (${totalDisabledCount})」可查看并一键重新启用。`
                : "点「添加账号」登录或导入订阅账号，即可在这里统一管理额度与号池。"
            }
            action={
              totalDisabledCount > 0 ? (
                <Btn size="xs" variant="outline" onClick={() => setShowDisabled(true)}>查看已停用账号 ({totalDisabledCount})</Btn>
              ) : (
                <Btn size="xs" variant="solid" disabled={locked || session?.state === "running"} onClick={() => openLogin(focusBrand ?? undefined)}>添加账号</Btn>
              )
            }
          />
        ) : (
          <div className="space-y-3">
            {pools.map((pool) => {
              const poolKey = `${nodeId}:${pool.id}`;
              return (
                <UsageAccountPoolSection
                  key={pool.id}
                  nodeId={nodeId}
                  pool={pool}
                  density={density}
                  isOpen={isPoolOpen(poolKey)}
                  isHighlighted={highlightedPool === pool.id || focusBrand === pool.id}
                  showDisabled={showDisabled}
                  routingData={routingData}
                  routingDisabled={routingDisabled}
                  arrangeDisabled={arrangeDisabled}
                  arrangeWhy={arrangeWhy}
                  online={online}
                  busy={busy}
                  locked={locked}
                  loginRunning={session?.state === "running"}
                  refreshingClaude={refreshingClaude}
                  pendingOps={pendingOps}
                  openMoreMenuKey={openMoreMenu?.key}
                  snapshotThreads={snapshotThreads}
                  agentFor={agentFor}
                  quotaMessage={quotaMessage}
                  resolveItemHealth={(item, fallbackReadAt) => {
                    if (item.gatewayAccount) return accountHealth(item.gatewayAccount, item.quotaRow, fallbackReadAt);
                    const eff = resolveEffectiveAccountState(item.quotaRow ?? item.routingRow ?? {});
                    const fallbackAge = readAgeLabel(item.quotaRow?.readAt ?? fallbackReadAt);
                    return {
                      label: eff === "partial" ? formatFamilyPoolSummaryText(item.quotaRow?.familyPools ?? item.routingRow?.familyPools) || "部分可用" : eff === "unknown" && item.quotaRow?.stale && fallbackAge ? `额度读于 ${fallbackAge}` : stateLabel(eff),
                      dot: healthDot(eff, item.quotaRow?.stale ?? item.routingRow?.stale),
                      issue: eff === "needsLogin" || eff === "exhausted" || eff === "stopped",
                      effectiveState: eff,
                    };
                  }}
                  resolveRenewal={(item) => matchAccountRenewal({ agent: item.agent, email: item.email, alias: item.gatewayAccount?.alias, renewals: effectiveRenewals })}
                  resolveTopThreads={(item) => top24hThreadsForAccount({ agent: item.agent, email: item.email, alias: item.gatewayAccount?.alias, recentTurns: effectiveTurns, threads: snapshotThreads, threadMap: threadTitleMap })}
                  onTogglePool={() => togglePool(poolKey)}
                  onOpenLogin={(agent) => openLogin(agent)}
                  onRefreshQuota={(agent) => void refreshQuota(agent)}
                  onRefreshClaude={() => void refreshClaude()}
                  onOpenClaudeLogin={() => void api.openClaudeLoginTerminal(nodeId, {}).catch((e) => toast.error(api.errorLabel(e)))}
                  onSetStrategy={(engine, strategy) => routingData && void saveRouting(() => api.setRoutingStrategy(nodeId, { engine, routing: strategy, revision: routingData.revision }))}
                  onSetFirst={(engine, user) => routingData && void saveRouting(() => api.setRoutingFirst(nodeId, { engine, user, revision: routingData.revision }))}
                  onMoveOrder={moveRoutingAccount}
                  onReorderOrder={reorderRoutingAccounts}
                  onToggleVendorAutoSwitch={(poolId, nextEnabled) => void toggleVendorAutoSwitch(poolId, nextEnabled)}
                  onToggleAccountAutoSwitch={(provider, account, nextEnabled) => void toggleAccountAutoSwitch(provider, account, nextEnabled)}
                  onToggleLock={(key, acc) => void runCardOp(`lock:${key}`, () => remote().gatewayAccountLock({ agent: acc.agent, email: acc.email, locked: !acc.locked }))}
                  onSetPreferred={(key, acc) => void runCardOp(`pref:${key}`, () => remote().gatewayAccountPreferred({ agent: acc.agent, email: acc.email }))}
                  onTogglePoolMembership={togglePoolMembership}
                  onRelogin={(acc) => void reloginAccount(acc)}
                  onOpenResetCard={setResetTarget}
                  onToggleMoreMenu={(st) => setOpenMoreMenu((cur) => (cur?.key === st.key ? null : st))}
                  onOpenThread={(threadId) => void api.openBotThreadInMain(nodeId, threadId).catch((e) => toast.error(api.errorLabel(e)))}
                />
              );
            })}
          </div>
        )}
      </div>

      <AccountLoginModal
        mode={mode}
        setMode={setMode}
        modalLoginWait={modalLoginWait}
        setModalLoginWait={setModalLoginWait}
        session={session}
        rejectedLoginUrl={rejectedLoginUrl}
        source={source}
        setSource={setSource}
        sourceChoices={sourceChoices}
        host={host}
        setHost={setHost}
        files={files}
        setFiles={setFiles}
        accessOnly={accessOnly}
        setAccessOnly={setAccessOnly}
        isRotatingSource={isRotatingCliSource(source)}
        discovery={discovery}
        discoveryLoading={discoveryLoading}
        busy={busy}
        locked={locked}
        canSubmitImport={importPaths(files).length > 0}
        isValidSource={isGatewaySource(source)}
        onCancelLogin={() => void run(cancelLogin)}
        onConfirmImport={() =>
          void run(async () => {
            const result = await remote().gatewayAccountImport({
              agent: source,
              files: importPaths(files),
              ...(isRotatingCliSource(source) ? { accessOnly: true } : {}),
            });
            setMode(null);
            setFiles("");
            return result;
          })
        }
        onConfirmLogin={() => void startLoginForVendor(source)}
        onImportDiscovered={(item) => void importDiscovered(item)}
      />

      <AccountAliasModal
        alias={alias}
        busy={busy}
        locked={locked}
        onChange={(value) => setAlias((a) => a && { ...a, value })}
        onClose={() => setAlias(undefined)}
        onSave={() =>
          alias &&
          void run(async () => {
            await remote().gatewayAccountAlias({
              agent: alias.agent,
              email: alias.email,
              ...(alias.value.trim() ? { alias: alias.value.trim() } : { clear: true }),
            });
            setAlias(undefined);
          })
        }
      />

      <ResetCardModal
        open={!!resetTarget}
        accountLabel={resetTarget?.label ?? ""}
        plan={resetTarget?.plan}
        resetCards={resetTarget?.resetCards}
        windows={resetTarget?.windows}
        busy={busy}
        onClose={() => setResetTarget(undefined)}
        onConfirm={(sel) => {
          if (!resetTarget) return;
          const target = resetTarget;
          void run(async () => {
            const result = await api.resetGatewayAccountQuota(nodeId, {
              agent: target.agent,
              email: target.email,
              cardIndex: sel.cardIndex,
              ...(sel.cardId ? { cardId: sel.cardId } : {}),
            });
            toast.success(`已为「${target.label}」使用第 ${sel.cardIndex} 张重置卡，额度已重置`);
            setResetTarget(undefined);
            onRefreshQuotas?.();
            return result;
          });
        }}
      />

      {openMoreMenu && (
        <AccountMoreMenuPopover
          triggerEl={openMoreMenu.triggerEl}
          locked={locked}
          deleting={deletingKeys.has(openMoreMenu.key)}
          loginRunning={session?.state === "running"}
          needsReloginButton={supportsAccountLogin(openMoreMenu.acc.agent) && !openMoreMenu.needsReloginInBar}
          onClose={() => setOpenMoreMenu(null)}
          onRefresh={() => void refreshQuota(openMoreMenu.acc.agent, openMoreMenu.acc.email)}
          onAlias={() => setAlias({ agent: openMoreMenu.acc.agent, email: openMoreMenu.acc.email, value: openMoreMenu.acc.alias ?? "" })}
          onRelogin={() => void reloginAccount(openMoreMenu.acc)}
          onDelete={() => void deleteAccount(openMoreMenu.acc)}
        />
      )}
    </div>
  );
}
