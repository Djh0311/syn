import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { RemoteHttpError } from "../../shared/remoteClient";
import {
  MANAGED_AGENT_METADATA,
  type AgentUpdateItem,
  type AgentUpgradeHistoryEntry,
  type AgentUpdatesSnapshot,
  type AgentUpdatesUpgradeResult,
  type AgentUpgradePolicy,
  type ManagedAgentFamily,
  type ManagedAgentId,
} from "../../shared/contracts/agentUpdates";
import * as api from "../store/workbenchStore";
import { invalidateProbedEntries } from "../store/modelProbe";
import { AlertBanner } from "../ui/AlertBanner";
import { Btn, Card, Dot, Switch, Tag, cn, formatTime } from "../ui";

const FAMILY_LABELS = new Map(MANAGED_AGENT_METADATA.map((m) => [m.id, m.familyLabel]));

const AGENT_TO_ENTRY_IDS: Record<string, readonly string[]> = {
  agy: ["agy", "lenny"],
  codex: ["codex", "lenny"],
  "codex-acp": ["codex", "lenny"],
  claude: ["claude"],
  devin: ["devin", "lenny"],
  opencode: ["opencode"],
  omp: ["omp"],
  pi: ["lenny"],
  "pi-acp": ["lenny"],
};

function isCapabilityUnsupportedError(err: unknown): boolean {
  if (!(err instanceof RemoteHttpError)) return false;
  if (err.status === 404 || err.status === 501) return true;
  const text = `${err.code ?? ""} ${err.detail ?? ""} ${err.message ?? ""}`;
  return /unknown capability|capability.*not found|not_found|unsupported/i.test(text);
}

function historyEntryKey(entry?: AgentUpgradeHistoryEntry): string {
  if (!entry) return "";
  return `${entry.at}|${entry.agentId}|${entry.fromVersion ?? ""}|${entry.toVersion ?? ""}|${entry.ok}|${entry.rolledBack}`;
}

function collectNewHistoryEntries(
  history: readonly AgentUpgradeHistoryEntry[],
  prevTopKey: string,
  agentId?: ManagedAgentId,
): AgentUpgradeHistoryEntry[] {
  if (history.length === 0) return [];
  const fresh: AgentUpgradeHistoryEntry[] = [];
  for (const row of history) {
    if (prevTopKey && historyEntryKey(row) === prevTopKey) break;
    if (!agentId || row.agentId === agentId) fresh.push(row);
    if (!prevTopKey && fresh.length >= 1) break;
  }
  return fresh;
}

export function AgentAutoUpgradeCard({
  nodeId,
  focusFamily = null,
  onSnapshotChange,
}: {
  nodeId: string;
  focusFamily?: ManagedAgentFamily | null;
  onSnapshotChange?: (snapshot: AgentUpdatesSnapshot | null) => void;
}) {
  const node = api.useWorkbench((s) => s.nodes[nodeId]);
  const online = node?.status === "online";
  const [snapshot, setSnapshot] = useState<AgentUpdatesSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [awaitingStatusConfirm, setAwaitingStatusConfirm] = useState(false);
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const alive = useRef(true);
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;

  const commitSnapshot = useCallback((next: AgentUpdatesSnapshot | null) => {
    setSnapshot(next);
    onSnapshotChangeRef.current?.(next);
  }, []);

  const refreshUpgradedEntries = useCallback(
    (succeeded: readonly AgentUpgradeHistoryEntry[]) => {
      if (succeeded.length === 0) return;
      const affectedEntryIds = [
        ...new Set(succeeded.flatMap((u) => AGENT_TO_ENTRY_IDS[u.agentId] ?? [u.agentId])),
      ];
      invalidateProbedEntries(nodeId, affectedEntryIds);
      const installedEntries = new Set(
        (api.useWorkbench.getState().nodes[nodeId]?.snapshot?.entries ?? [])
          .filter((e) => e.installed)
          .map((e) => e.id),
      );
      for (const entryId of affectedEntryIds) {
        if (installedEntries.has(entryId)) {
          void api.refreshModels(nodeId, entryId).catch(() => {
            /* Best-effort model catalog refresh after upgrade. */
          });
        }
      }
      api.applyWorkbenchEvent(nodeId, { type: "gateway-updated", at: new Date().toISOString() });
    },
    [nodeId],
  );

  const loadStatus = useCallback(
    async (explicit = false) => {
      if (!online) return;
      setLoading(true);
      if (explicit) setError("");
      try {
        const res = await api.invokeCapability(nodeId, "agent_updates_status", {});
        if (!alive.current) return;
        commitSnapshot(res.result as AgentUpdatesSnapshot);
        setAwaitingStatusConfirm(false);
        setUnsupported(false);
        setError("");
      } catch (err) {
        if (!alive.current) return;
        if (!explicit && isCapabilityUnsupportedError(err)) {
          setUnsupported(true);
        } else {
          setUnsupported(false);
          setError(api.errorLabel(err));
        }
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    [nodeId, online, commitSnapshot],
  );

  useEffect(() => {
    alive.current = true;
    commitSnapshot(null);
    setAwaitingStatusConfirm(false);
    setError("");
    setUnsupported(false);
    void loadStatus(false);
    return () => {
      alive.current = false;
    };
  }, [loadStatus, commitSnapshot]);

  async function handleCheck() {
    if (!online || busyKey) return;
    setBusyKey("check");
    setError("");
    try {
      const res = await api.invokeCapability(nodeId, "agent_updates_check", {});
      if (!alive.current) return;
      commitSnapshot(res.result as AgentUpdatesSnapshot);
      setUnsupported(false);
      toast.success("已联网检查全家 Agent 最新版本");
    } catch (err) {
      if (!alive.current) return;
      const msg = api.errorLabel(err);
      setError(msg);
      toast.error(msg);
    } finally {
      if (alive.current) setBusyKey(null);
    }
  }

  async function handlePolicyToggle(patch: {
    autoUpgradeEnabled?: boolean;
    lockAgentId?: ManagedAgentId;
    locked?: boolean;
  }) {
    if (!online || busyKey) return;
    const key = patch.lockAgentId ? `lock:${patch.lockAgentId}` : "auto";
    setBusyKey(key);
    setError("");
    try {
      const res = await api.invokeCapability(nodeId, "agent_updates_policy_set", patch as Record<string, unknown>);
      if (!alive.current) return;
      const nextPolicy = res.result as AgentUpgradePolicy;
      setSnapshot((prev) => {
        const next = prev
          ? {
              ...prev,
              policy: nextPolicy,
              items: prev.items.map((item) => ({
                ...item,
                locked: nextPolicy.lockedIds.includes(item.id),
              })),
            }
          : prev;
        onSnapshotChangeRef.current?.(next);
        return next;
      });
      toast.success(
        patch.lockAgentId
          ? patch.locked
            ? `已锁定 ${patch.lockAgentId} 版本`
            : `已解锁 ${patch.lockAgentId} 版本`
          : nextPolicy.autoUpgradeEnabled
            ? "已开启空闲自动升级"
            : "已关闭空闲自动升级",
      );
    } catch (err) {
      if (!alive.current) return;
      const msg = api.errorLabel(err);
      setError(msg);
      toast.error(msg);
    } finally {
      if (alive.current) setBusyKey(null);
    }
  }

  async function handleUpgrade(agentId?: ManagedAgentId) {
    if (!online || busyKey || awaitingStatusConfirm || snapshot?.busy) return;
    const key = agentId ? `upgrade:${agentId}` : "upgrade-all";
    const prevTopKey = historyEntryKey(snapshot?.history[0]);
    setBusyKey(key);
    setError("");
    try {
      const payload = agentId ? { agentId } : {};
      const res = await api.invokeCapability(nodeId, "agent_updates_upgrade", payload);
      if (!alive.current) return;
      const out = res.result as AgentUpdatesUpgradeResult;
      commitSnapshot(out.snapshot);
      setAwaitingStatusConfirm(false);
      if (out.upgraded.length > 0) {
        const succeeded = out.upgraded.filter((u) => u.ok);
        const failed = out.upgraded.filter((u) => !u.ok);
        refreshUpgradedEntries(succeeded);
        if (failed.length === 0) {
          toast.success(`已完成 ${out.upgraded.length} 项 Agent 升级并通过冒烟自检`);
        } else if (failed.some((u) => u.rolledBack)) {
          toast.warning(failed.map((f) => `${f.agentId}: ${f.summary}`).join("；"));
        } else {
          toast.error(failed.map((f) => `${f.agentId}: ${f.summary}`).join("；"));
        }
      } else if (out.skipped.length > 0) {
        toast.info(out.skipped[0]?.reason ?? "暂无可升级项");
      }
    } catch (err) {
      if (!alive.current) return;
      // After a disconnect or timeout, reconcile live backend status & history before allowing retries.
      try {
        const statusRes = await api.invokeCapability(nodeId, "agent_updates_status", {});
        if (!alive.current) return;
        const latestSnap = statusRes.result as AgentUpdatesSnapshot;
        commitSnapshot(latestSnap);
        setAwaitingStatusConfirm(false);
        if (latestSnap.busy) {
          const reason = latestSnap.activeReason ?? "后台仍在执行升级";
          const warnMsg = `升级请求连接中断，但后台仍在运行（${reason}），已锁定重试以防重复安装`;
          setError(warnMsg);
          toast.warning(warnMsg);
          return;
        }
        const freshEntries = collectNewHistoryEntries(latestSnap.history, prevTopKey, agentId);
        if (freshEntries.length > 0) {
          const succeeded = freshEntries.filter((u) => u.ok);
          const failed = freshEntries.filter((u) => !u.ok);
          refreshUpgradedEntries(succeeded);
          if (failed.length === 0) {
            setError("");
            toast.success(`连接曾中断，但后台已完成 ${succeeded.length} 项 Agent 升级并通过冒烟自检`);
          } else {
            const summaryText = failed.map((f) => `${f.agentId}: ${f.summary}`).join("；");
            setError(summaryText);
            if (failed.some((u) => u.rolledBack)) toast.warning(summaryText);
            else toast.error(summaryText);
          }
          return;
        }
        const msg = api.errorLabel(err);
        setError(msg);
        toast.error(msg);
      } catch (statusErr) {
        if (!alive.current) return;
        setAwaitingStatusConfirm(true);
        const msg = `升级请求中断且暂无法确认后台状态（${api.errorLabel(statusErr)}），请先点击「重试读取」确认空闲后再重试，以防重复安装`;
        setError(msg);
        toast.error(msg);
      }
    } finally {
      if (alive.current) setBusyKey(null);
    }
  }

  const orderedItems = useMemo<AgentUpdateItem[]>(() => {
    const raw = snapshot?.items ?? [];
    if (!focusFamily) return raw;
    return [...raw].sort((a, b) => {
      const aMatch = a.family === focusFamily ? 0 : 1;
      const bMatch = b.family === focusFamily ? 0 : 1;
      return aMatch - bMatch;
    });
  }, [snapshot?.items, focusFamily]);

  if (unsupported && !snapshot) return null;

  const history = snapshot?.history ?? [];
  const updatableUnlockedCount = orderedItems.filter((i) => i.updateAvailable && !i.locked).length;
  const disabled = !online || !!busyKey;

  return (
    <Card className="space-y-3 p-4 text-xs" data-testid="agent-auto-upgrade-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-medium">全家 Agent &amp; ACP 版本与空闲自动升级</h3>
            {snapshot && (
              <Tag className={snapshot.busy ? "text-warn" : "text-ok"} data-testid="agent-updates-idle-status">
                <Dot c={snapshot.busy ? "bg-warn" : "bg-ok"} />
                {snapshot.busy ? `忙碌中：${snapshot.activeReason ?? "存在运行中任务"}` : "本机空闲 · 允许自动升级"}
              </Tag>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            统一纳管 AGY、Codex (+acp)、Devin、OpenCode、OMP、Pi (+acp)、Claude Code。升级前留备份，冒烟失败自动回退
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snapshot && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-foreground">
              <Switch
                label="空闲自动升级"
                on={snapshot.policy.autoUpgradeEnabled}
                disabled={disabled}
                onChange={(next) => void handlePolicyToggle({ autoUpgradeEnabled: next })}
              />
              <span>空闲自动升级</span>
            </label>
          )}
          <Btn
            size="xs"
            variant="outline"
            data-testid="agent-updates-check-btn"
            loading={busyKey === "check" || loading}
            disabled={disabled}
            onClick={() => void handleCheck()}
          >
            检查新版本
          </Btn>
          {updatableUnlockedCount > 0 && (
            <Btn
              size="xs"
              variant="solid"
              data-testid="agent-updates-upgrade-all-btn"
              loading={busyKey === "upgrade-all"}
              disabled={disabled || awaitingStatusConfirm || Boolean(snapshot?.busy)}
              onClick={() => void handleUpgrade()}
            >
              升级全部未锁定 ({updatableUnlockedCount})
            </Btn>
          )}
        </div>
      </div>

      {error && (
        <AlertBanner
          variant="warning"
          action={
            <Btn size="xs" variant="outline" disabled={loading || !online} onClick={() => void loadStatus(true)}>
              重试读取
            </Btn>
          }
        >
          {error}
        </AlertBanner>
      )}

      {!snapshot ? (
        <p className="text-muted-foreground">
          {!online ? "目标机器当前离线，连接恢复后可检查和升级 Agent。" : loading ? "正在读取全家 Agent 版本…" : "暂未读到 Agent 版本状态，可点击「重试读取」或「检查新版本」。"}
        </p>
      ) : (
        <div className="divide-y rounded-lg border bg-background/40">
          {orderedItems.map((item) => {
            const family = FAMILY_LABELS.get(item.id) ?? item.family;
            const isFocused = Boolean(focusFamily && item.family === focusFamily);
            const upgradeDisabled =
              disabled ||
              awaitingStatusConfirm ||
              !item.installed ||
              item.locked ||
              snapshot.busy ||
              !item.updateAvailable;
            return (
              <div
                key={item.id}
                data-testid={`agent-update-row-${item.id}`}
                data-focused={isFocused ? "true" : undefined}
                className={cn(
                  "flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between",
                  isFocused && "bg-accent/45",
                )}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Tag>{family}</Tag>
                    <span className="font-medium text-foreground">{item.name}</span>
                    {isFocused && <Tag className="border-primary/40 bg-primary/10 text-foreground">当前定位</Tag>}
                    {item.kind === "acp-adapter" && <Tag>ACP 转接件</Tag>}
                    {item.updateAvailable && (
                      <span data-testid={`agent-update-badge-${item.id}`}>
                        <Tag className="bg-warn/15 font-medium text-warn">有新版本</Tag>
                      </span>
                    )}
                    {item.locked && <Tag className="text-muted-foreground">已锁版本</Tag>}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                    <span>
                      当前：{item.installed ? (item.currentVersion ?? "未知") : "未安装"}
                    </span>
                    <span>
                      官方最新：{item.latestVersion ?? "未检测"}
                    </span>
                    {item.wrapperSafeNote && (
                      <span className="text-ok" data-testid={`agent-safe-note-${item.id}`}>
                        {item.wrapperSafeNote}
                      </span>
                    )}
                  </div>
                  {(item.error || item.lastUpgradeSummary) && (
                    <p className={item.error || item.lastUpgradeOk === false ? "text-[11px] text-warn" : "text-[11px] text-muted-foreground"}>
                      {item.error ?? item.lastUpgradeSummary}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2.5">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Switch
                      label={`锁定 ${item.name} 版本`}
                      on={item.locked}
                      disabled={disabled}
                      onChange={(next) => void handlePolicyToggle({ lockAgentId: item.id, locked: next })}
                    />
                    <span>锁版本</span>
                  </label>
                  <Btn
                    size="xs"
                    variant={item.updateAvailable && !item.locked ? "solid" : "outline"}
                    data-testid={`agent-upgrade-btn-${item.id}`}
                    loading={busyKey === `upgrade:${item.id}`}
                    disabled={upgradeDisabled}
                    title={
                      awaitingStatusConfirm
                        ? "上次升级请求中断，请先点击「重试读取」确认后台空闲后再重试"
                        : item.locked
                          ? "已锁版本，需先解锁"
                          : snapshot.busy
                            ? "本机忙碌中，请空闲后升级"
                            : !item.installed
                              ? "本机未安装"
                              : !item.updateAvailable
                                ? "已是最新版或尚未检测到新版本"
                                : "升级并执行冒烟自检（失败自动回退）"
                    }
                    onClick={() => void handleUpgrade(item.id)}
                  >
                    立即升级
                  </Btn>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {history.length > 0 && (
        <details className="text-xs" data-testid="agent-updates-history">
          <summary className="cursor-pointer text-muted-foreground">
            最近 {Math.min(history.length, 20)} 次 Agent 升级与回退历史
          </summary>
          <div className="mt-1.5 space-y-1">
            {history.slice(0, 20).map((h, i) => (
              <p key={`${h.at}-${h.agentId}-${i}`} className="text-[11px] text-muted-foreground">
                {formatTime(h.at)} · {h.agentId} · {h.trigger === "idle-auto" ? "空闲自动" : "手动"} ·{" "}
                {h.fromVersion ?? "?"} → {h.toVersion ?? "?"} ·{" "}
                <span className={h.ok ? "text-ok" : h.rolledBack ? "text-warn" : "text-destructive"}>
                  {h.ok ? "成功" : h.rolledBack ? "已自动回退" : "失败"}
                </span>
                {h.summary ? ` · ${h.summary}` : ""}
              </p>
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}
