import { isOfficialAccountEntry, OfficialAccountList } from "../../../shared/contracts/officialAccounts";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { OfficialAccountChoices } from "../AccountCard/OfficialAccountChoices";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeftRight, Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { evaluateCandidateEligibility, resolveGatewayCooldownFact } from "../../../shared/contracts/lenny";
import { LEGACY_PLUGIN_SOURCES } from "../../../shared/gatewayVaultProtocol";
import type { GatewayRoutingResponse, QuotaAccount, QuotaSource } from "../../../shared/protocol";
import { errorLabel, invokeCapability, loadGatewayQuotas, loadGatewayRouting, switchThreadAccount, useWorkbench } from "../../store/workbenchStore";
import { AnchoredPopover } from "../../ui";
import { cn, Tag } from "../../ui";

const SWITCHABLE_ENTRIES = new Set(["agy", "antigravity", "codex", "devin", "devin-cli", "factory", "droid", "cursor", "cursor-agent", "lenny"]);
const LENNY_SOURCE_SET = new Set<string>(LEGACY_PLUGIN_SOURCES);

export function isThreadAccountSwitchEligible(opts: {
  threadId?: string | null;
  entryId?: string | null;
  isDraft?: boolean;
}): boolean {
  if (opts.isDraft) return false;
  if (!opts.threadId?.trim()) return false;
  if (!opts.entryId) return false;
  return isOfficialAccountEntry(opts.entryId) || SWITCHABLE_ENTRIES.has(opts.entryId.toLowerCase());
}

/** Mask email / long account IDs for safe, distinguishable UI display. */
export function maskAccountDisplay(raw?: string | null): string {
  const clean = raw?.trim();
  if (!clean) return "网关默认路由";
  const sep = clean.indexOf(" · ");
  if (sep > 0) {
    const head = clean.slice(0, sep).trim();
    const tail = clean.slice(sep);
    if (head.indexOf("@") > 0) {
      return `${maskAccountDisplay(head)}${tail}`;
    }
  }
  const at = clean.indexOf("@");
  if (at > 0) {
    const local = clean.slice(0, at);
    const domain = clean.slice(at);
    if (local.length <= 2) return `${local[0]}***${domain}`;
    return `${local.slice(0, 2)}***${local.slice(-1)}${domain}`;
  }
  if (clean.length > 14) {
    return `${clean.slice(0, 4)}***${clean.slice(-3)}`;
  }
  return clean;
}

function poolMatchesEntry(source: QuotaSource, entryId: string): boolean {
  const norm = entryId.toLowerCase();
  const id = source.id.toLowerCase();
  const brand = (source.canonicalBrandId ?? "").toLowerCase();
  if (norm === "agy" || norm === "antigravity") {
    return id === "agy" || id === "antigravity" || brand === "agy";
  }
  if (norm === "codex") {
    return id === "codex" || brand === "codex";
  }
  if (norm === "devin" || norm === "devin-cli") {
    return id === "devin" || brand === "devin";
  }
  if (norm === "factory" || norm === "droid") {
    return id === "factory" || brand === "factory";
  }
  if (norm === "cursor" || norm === "cursor-agent") {
    return id === "cursor" || brand === "cursor";
  }
  if (norm === "lenny") {
    return LENNY_SOURCE_SET.has(id) || id.startsWith("apikey");
  }
  return false;
}

function accountQuotaLabel(acc: QuotaAccount): string {
  const pct = acc.servablePct ?? acc.primaryRemainingPct ?? acc.bottleneckPct;
  if (pct != null && Number.isFinite(pct)) {
    return `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
  }
  if (acc.state === "exhausted") return "已用尽";
  if (acc.state === "needsLogin") return "需重登";
  if (acc.state === "cooldown") return "冷却中";
  if (acc.state === "off") return "已停用";
  return acc.available ? "可用" : "不可用";
}

interface SwitchCandidate {
  key: string;
  targetValue: string;
  displayLabel: string;
  poolLabel?: string;
  quotaLabel: string;
  pct: number | null;
  disabled: boolean;
  isCurrent: boolean;
}

export function ThreadAccountSwitchRow({
  nodeId,
  threadId,
  entryId,
  modelId,
  threadStatus,
  currentAccount,
  accountOverride,
  isDraft = false,
  onSwitched,
}: {
  nodeId?: string;
  threadId?: string;
  entryId?: string;
  modelId?: string | null;
  threadStatus?: string;
  currentAccount?: string | null;
  accountOverride?: { needsReselect?: boolean; reselectReason?: string } | null;
  isDraft?: boolean;
  onSwitched?: (nextAccount: string) => void;
}) {
  const eligible = isThreadAccountSwitchEligible({ threadId, entryId, isDraft });
  const snapshotThread = useWorkbench((s) =>
    nodeId && threadId ? s.nodes[nodeId]?.snapshot?.threads.find((t) => t.threadId === threadId) : undefined,
  );
  const snapshotModelId = snapshotThread?.modelId;
  const threadUpdatedAt = snapshotThread?.updatedAt;
  const effectiveModelId = modelId ?? snapshotModelId;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [sources, setSources] = useState<QuotaSource[] | null>(null);
  const [routing, setRouting] = useState<GatewayRoutingResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [probedNeedsReselect, setProbedNeedsReselect] = useState<{ active: boolean; reason?: string }>({ active: false });
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setOpen(false);
    setSources(null);
    setRouting(null);
    setLoadError("");
    setSwitchingKey(null);
    setProbedNeedsReselect({ active: false });
  }, [nodeId, threadId]);

  useEffect(() => {
    if (!eligible || !nodeId || !threadId || entryId !== "omp") {
      setProbedNeedsReselect({ active: false });
      return;
    }
    let alive = true;
    void invokeCapability(nodeId, "official_accounts", { entryId: "omp", threadId })
      .then((res) => {
        if (!alive) return;
        const parsed = OfficialAccountList.safeParse(res?.result);
        if (parsed.success && parsed.data.needsReselect) {
          setProbedNeedsReselect({ active: true, reason: parsed.data.warning });
        } else if (parsed.success) {
          setProbedNeedsReselect({ active: false });
        }
      })
      .catch(() => {
        if (alive) setProbedNeedsReselect({ active: false });
      });
    return () => {
      alive = false;
    };
  }, [eligible, nodeId, threadId, entryId, threadUpdatedAt, currentAccount]);

  useEffect(() => {
    if (!open || !nodeId || isOfficialAccountEntry(entryId)) return;
    let alive = true;
    setLoading(true);
    setSources(null);
    setRouting(null);
    setLoadError("");
    void Promise.allSettled([
      Promise.resolve().then(() => loadGatewayQuotas(nodeId)),
      Promise.resolve().then(() => loadGatewayRouting(nodeId)),
    ])
      .then(([quotasRes, routingRes]) => {
        if (!alive) return;
        if (routingRes.status === "fulfilled") setRouting(routingRes.value);
        if (quotasRes.status === "fulfilled") {
          setSources(quotasRes.value.sources);
        } else {
          // A combined quota ribbon cannot authorize candidates for one specific node.
          setSources([]);
          setLoadError(errorLabel(quotasRes.reason));
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, nodeId, threadId, entryId]);

  const candidates = useMemo<SwitchCandidate[]>(() => {
    if (!entryId) return [];
    const poolSources = (sources ?? []).filter((s) => poolMatchesEntry(s, entryId));
    const isLenny = entryId.toLowerCase() === "lenny";
    const normCurrent = currentAccount?.trim().toLowerCase() ?? "";
    const baseAccount = (s: string) => {
      const lower = s.trim().toLowerCase();
      const idx = lower.indexOf(" · ");
      return (idx > 0 ? lower.slice(0, idx) : lower).trim();
    };
    const baseCurrent = normCurrent ? baseAccount(normCurrent) : "";
    const pausedSet = new Set((routing?.lennyPausedSources ?? []).map((s) => s.toLowerCase()));
    const excludedSet = new Set(
      (routing?.poolExcluded ?? []).map((x) => `${x.provider.toLowerCase()}:${x.account.toLowerCase()}`),
    );
    const autoSwitchExcludedSet = new Set(
      (routing?.autoSwitchExcluded ?? []).map(
        (x) => `${normalizeBrandId(x.provider)}:${x.account.trim().toLowerCase()}`,
      ),
    );
    const nowMs = Date.now();
    const rows: SwitchCandidate[] = [];
    for (const src of poolSources) {
      const srcLower = src.id.toLowerCase();
      const brandLower = (src.canonicalBrandId ?? "").toLowerCase();
      const sourceBrand = normalizeBrandId(src.canonicalBrandId || src.id);
      const pausedSource = pausedSet.has(srcLower) || (Boolean(brandLower) && pausedSet.has(brandLower));
      for (const acc of src.accounts) {
        const rawLabel = acc.label?.trim() || acc.id;
        const displayLabel = maskAccountDisplay(rawLabel);
        const pct = acc.servablePct ?? acc.primaryRemainingPct ?? acc.bottleneckPct;
        const accIdLower = acc.id.toLowerCase();
        const rawLabelLower = rawLabel.toLowerCase();
        const isCurrent =
          Boolean(normCurrent) &&
          (accIdLower === normCurrent ||
            rawLabelLower === normCurrent ||
            `${src.id}:${acc.id}`.toLowerCase() === normCurrent ||
            ((!normCurrent.includes(" · ") || (!accIdLower.includes(" · ") && !rawLabelLower.includes(" · "))) &&
              (baseAccount(accIdLower) === baseCurrent || baseAccount(rawLabelLower) === baseCurrent)));
        const removedFromPool =
          excludedSet.has(`${srcLower}:${accIdLower}`) ||
          (Boolean(brandLower) && excludedSet.has(`${brandLower}:${accIdLower}`));
        const excludedFromAutoSwitch =
          autoSwitchExcludedSet.has(`${sourceBrand}:${accIdLower}`) ||
          autoSwitchExcludedSet.has(`${srcLower}:${accIdLower}`);
        const gwCd = resolveGatewayCooldownFact(routing?.lennyCooldowns, {
          source: src.id,
          accountId: acc.id,
          modelId: effectiveModelId,
          nowMs,
        });
        const cooldownUntilMs = gwCd.cooldownUntilMs ?? (acc.state === "cooldown" ? nowMs + 60_000 : undefined);
        const elig = evaluateCandidateEligibility({
          source: src.id,
          accountId: acc.id,
          modelId: effectiveModelId ?? undefined,
          nowMs,
          enabled: acc.state !== "off",
          removed: removedFromPool,
          pausedSource,
          authState: acc.needsReauth ? "expired" : acc.authState,
          accountState: acc.state,
          remainingPct: pct ?? undefined,
          quotaCollectionTimedOut: acc.lastErrorCode === "timeout",
          cooldownUntilMs,
          isApiKeyPool: srcLower.startsWith("apikey"),
          allowApiKeyPool: false,
        });
        // Manual switching keeps highest authority: only invalid credentials, pay-per-use API key pools,
        // disabled/removed Factory/Cursor accounts (rejected by prepare-home), or current account stay disabled.
        const authInvalid = Boolean(acc.needsReauth) || elig.reasons.includes("auth_invalid");
        const nativePoolBlocked =
          (srcLower === "factory" || srcLower === "cursor") && (removedFromPool || acc.state === "off");
        const blocked = authInvalid || elig.reasons.includes("api_key_isolated") || nativePoolBlocked;
        const quotaLabel = authInvalid
          ? "需重登"
          : pausedSource
            ? "已暂停"
            : removedFromPool || acc.state === "off"
              ? "已移出"
              : gwCd.cooldownUntilMs != null || acc.state === "cooldown"
                ? "冷却中"
                : excludedFromAutoSwitch
                  ? "不自动换"
                  : accountQuotaLabel(acc);
        rows.push({
          key: `${src.id}:${acc.id}`,
          targetValue: isLenny ? `${src.id}:${acc.id}` : acc.id,
          displayLabel,
          poolLabel: isLenny ? src.name : undefined,
          quotaLabel,
          pct: pct ?? null,
          disabled: blocked || isCurrent,
          isCurrent,
        });
      }
    }
    return rows;
  }, [sources, routing, effectiveModelId, entryId, currentAccount]);

  if (!eligible || !threadId || !nodeId || !entryId) return null;

  const isRunning = threadStatus === "running" || threadStatus === "waiting_approval";
  const official = isOfficialAccountEntry(entryId);
  const currentMasked = official ? currentAccount || "尚无记录" : maskAccountDisplay(currentAccount);
  const needsReselect = Boolean(accountOverride?.needsReselect || probedNeedsReselect.active);
  const reselectReason = accountOverride?.reselectReason || probedNeedsReselect.reason || "原配置已移除，请重选";

  async function handlePick(c: SwitchCandidate) {
    if (!nodeId || !threadId || switchingKey) return;
    setSwitchingKey(c.key);
    try {
      const res = await switchThreadAccount(nodeId, threadId, c.targetValue);
      setOpen(false);
      const shown = maskAccountDisplay(res.account);
      if (res.mode === "clean_session_bootstrap") {
        toast.success(`已切换至 ${shown}，下轮将用全新会话继承完整上下文`);
      } else {
        toast.success(`已切换至 ${shown}，下轮将使用该账号继续对话`);
      }
      onSwitched?.(res.account);
    } catch (err) {
      toast.error(errorLabel(err));
    } finally {
      setSwitchingKey(null);
    }
  }

  return (
    <div
      data-testid="thread-account-switch-row"
      data-needs-reselect={needsReselect ? "true" : undefined}
      className={cn(
        "flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-[11px]",
        needsReselect ? "border border-warn/45 bg-warn/10" : "bg-card dark:bg-secondary/60",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {needsReselect ? (
            <button
              type="button"
              data-testid="thread-account-needs-reselect"
              disabled={isRunning}
              title={reselectReason}
              onClick={() => setOpen(true)}
              className="inline-flex min-w-0 items-center gap-1 rounded-md bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn transition-colors hover:bg-warn/25 disabled:cursor-not-allowed"
            >
              <AlertTriangle size={11} className="shrink-0" aria-hidden />
              <span className="truncate">原配置已移除，请重选</span>
            </button>
          ) : (
            <>
              <span className="shrink-0 text-[10px] text-muted-foreground">{official ? "上轮账号" : "当前账号"}</span>
              <span
                data-testid="thread-current-account"
                title={currentMasked}
                className="min-w-0 truncate font-medium text-foreground/90"
              >
                {currentMasked}
              </span>
            </>
          )}
        </div>
        <button
          ref={triggerRef}
          type="button"
          data-testid="thread-account-switch-btn"
          disabled={isRunning}
          aria-expanded={open}
          aria-haspopup="menu"
          title={
            isRunning
              ? "对话运行中，请等待完成或取消后再换号"
              : needsReselect
                ? reselectReason
                : "为当前老对话手动切换账号"
          }
          onClick={() => setOpen((v) => !v)}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[10.5px] font-medium transition-colors",
            isRunning
              ? "cursor-not-allowed text-muted-foreground/55"
              : needsReselect
                ? "bg-warn/20 text-warn hover:bg-warn/30"
                : "bg-secondary/80 text-foreground/85 hover:bg-accent hover:text-foreground",
          )}
        >
          <ArrowLeftRight size={10} aria-hidden />
          <span>{needsReselect ? "重选配置" : "换号"}</span>
        </button>
      </div>

      <AnchoredPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorEl={triggerRef.current}
        placement="bottom"
        align="end"
        className={cn("rounded-xl border bg-popover p-1.5 text-xs shadow-lg", official ? "max-h-[65vh] w-72 overflow-y-auto" : "w-64")}
      >
        {official ? (
          <OfficialAccountChoices
            key={effectiveModelId}
            nodeId={nodeId}
            threadId={threadId}
            entryId={entryId}
            onSwitched={(id) => {
              setProbedNeedsReselect({ active: false });
              setOpen(false);
              onSwitched?.(id);
            }}
          />
        ) : (
        <div role="menu" aria-label="选择同池可用账号" className="space-y-1">
          <div className="flex items-center justify-between px-2 py-1 text-[10.5px] text-muted-foreground">
            <span>同池可用账号</span>
            {loading && <Loader2 size={11} className="animate-spin" />}
          </div>
          {loadError ? (
            <p className="px-2 py-2 text-[11px] text-destructive">{loadError}</p>
          ) : loading && candidates.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-muted-foreground">正在读取网关账号池…</p>
          ) : candidates.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-muted-foreground">当前网关池暂无可切换账号</p>
          ) : (
            <div className="max-h-56 space-y-0.5 overflow-y-auto">
              {candidates.map((c) => {
                const busy = switchingKey === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    role="menuitem"
                    disabled={c.disabled || Boolean(switchingKey)}
                    onClick={() => void handlePick(c)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] transition-colors",
                      c.isCurrent
                        ? "bg-accent/70 font-medium text-foreground"
                        : c.disabled
                          ? "cursor-not-allowed text-muted-foreground/55"
                          : "text-foreground/90 hover:bg-accent",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{c.displayLabel}</span>
                    {c.poolLabel && <Tag className="shrink-0 text-[9.5px]">{c.poolLabel}</Tag>}
                    {c.isCurrent && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-primary">
                        <Check size={10} aria-hidden /> 当前
                      </span>
                    )}
                    <span
                      className={cn(
                        "num shrink-0 text-[10.5px]",
                        c.pct == null
                          ? "text-muted-foreground"
                          : c.pct <= 15
                            ? "text-destructive"
                            : c.pct <= 35
                              ? "text-warn"
                              : "text-ok",
                      )}
                    >
                      {busy ? "切换中…" : c.quotaLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        )}
      </AnchoredPopover>
    </div>
  );
}
