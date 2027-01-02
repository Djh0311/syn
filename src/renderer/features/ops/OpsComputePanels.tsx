import { useCallback, useEffect, useState } from "react";
import { Box, Cpu, Play, RefreshCw, Server, Square, Zap } from "lucide-react";
import { toast } from "sonner";
import type { OpsComputePool, OpsComputeStatusResponse } from "../../../shared/protocol";
import { errorLabel, useWorkbench } from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, Dot, EmptyState, LevelBar, Tag, cn, formatTime, useConfirm } from "../../ui";
import { isGavelRequiredError, readComputeStatus, safeGovernanceClient } from "./opsShared";

const POOL_RUNNING_STATES = new Set(["running", "active", "ready", "online", "busy", "burn"]);
const POOL_ERROR_STATES = new Set(["error", "failed", "unreachable", "stop_unconfirmed", "degraded"]);
const IDLE_WARNING_SECONDS = 5 * 60;

function isPoolRunning(status: string): boolean {
  return POOL_RUNNING_STATES.has(status.trim().toLowerCase());
}

function isPoolError(status: string): boolean {
  const s = status.trim().toLowerCase();
  return POOL_ERROR_STATES.has(s) || s.includes("err") || s.includes("unconfirmed");
}

function formatMoney(val: number | null | undefined, currency?: string | null): string {
  if (val == null || !Number.isFinite(val)) return "—";
  const prefix = currency?.trim() ?? "";
  return `${prefix}${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatPoolLeaseLine(pool: OpsComputePool): { text: string; heldIdle: boolean } {
  const leaseList = pool.leases ?? [];
  const owners = [...new Set(leaseList.map((l) => l.owner.trim()).filter(Boolean))];
  const hasLease = Boolean(pool.held || leaseList.length > 0);
  const leaseCount = leaseList.length;
  const ownerText =
    owners.length > 0
      ? owners.join("、")
      : hasLease
        ? "未知"
        : pool.leases !== undefined || pool.held === false
          ? "无"
          : "未知";
  const completedText = pool.lastCompletedAt ? formatTime(pool.lastCompletedAt) : "未知";
  const active = pool.activeJobs;
  const queued = pool.queuedJobs;
  const heldIdle = hasLease && active === 0 && queued === 0;
  const heldSuffix = hasLease
    ? leaseCount > 0
      ? `（${heldIdle ? "仍占用" : "占用中"}，${leaseCount} 份租约）`
      : " · 仍占用（租约明细待同步）"
    : "";
  let queueText: string;
  if (active != null || queued != null) {
    queueText = `队列 ${queued ?? "未知"} / 运行 ${active ?? "未知"}${heldSuffix}`;
  } else {
    queueText = hasLease ? `队列未知${heldSuffix}` : "队列未知";
  }
  return {
    text: `当前占用项目 ${ownerText} · 上一单完成 ${completedText} · ${queueText}`,
    heldIdle,
  };
}

export function OpsComputePanels({ id }: { id: string }) {
  const opsVersion = useWorkbench((s) => s.opsVersion);
  const [data, setData] = useState<OpsComputeStatusResponse | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [autoProbe, setAutoProbe] = useState<boolean>(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmUi, askConfirm] = useConfirm();

  const load = useCallback(
    async (refresh = false) => {
      const api = safeGovernanceClient(id);
      if (!api) return;
      setLoading(true);
      try {
        setData(await readComputeStatus(api, refresh));
        setError("");
      } catch (err) {
        setError(errorLabel(err));
      } finally {
        setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    if (!id) {
      setData(null);
      return;
    }
    void load(false);
  }, [id, opsVersion, load]);

  useEffect(() => {
    if (!id || !autoProbe) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void load(true);
    }, 30_000);
    return () => clearInterval(timer);
  }, [id, autoProbe, load]);

  async function runG4Action(pool: OpsComputePool, action: "wake" | "stop" | "health") {
    if (action === "stop") {
      const confirmed = await askConfirm({
        title: `确认停止实例池 ${pool.name}？`,
        consequence: (
          <span>将停止「{pool.name}」池中的显卡，可能中断正在运行的工作。</span>
        ),
        confirmLabel: "停止实例池",
        tone: "danger",
      });
      if (!confirmed) return;
    }
    const api = safeGovernanceClient(id);
    if (!api || typeof api.g4Call !== "function") {
      toast.error("当前节点暂不支持 G4 控制操作");
      return;
    }
    const key = `g4:${pool.id}:${action}`;
    setBusyKey(key);
    try {
      const res = await api.g4Call(action === "health" ? { action } : { action, pool: pool.id });
      if (res.ok) {
        toast.success(res.summary || `${pool.name} ${action} 已执行`);
      } else {
        toast.warning(res.summary || "操作返回异常");
      }
      await load(true);
    } catch (err) {
      if (isGavelRequiredError(err)) {
        toast.info("已生成落槌确认单，请在确认弹窗中核准后继续");
      } else {
        toast.error(errorLabel(err));
      }
    } finally {
      setBusyKey(null);
    }
  }

  async function stopG4Instance(instance: Instance) {
    if (!isUniqueTarget(instance)) return;
    const confirmed = await askConfirm({
      title: `确认停止实例 ${instance.endpoint}？`,
      consequence: (
        <span>仅向网关发送这张卡的停止指令，卡上的工作可能中断。</span>
      ),
      confirmLabel: "停止实例",
      tone: "danger",
    });
    if (!confirmed) return;
    const api = safeGovernanceClient(id);
    if (!api || typeof api.g4Call !== "function") {
      toast.error("当前节点没有 G4 实例停止接口");
      return;
    }
    const key = `g4-instance:${instance.endpoint}`;
    setBusyKey(key);
    try {
      const res = await api.g4Call({
        action: "stop",
        endpoint: instance.endpoint,
      });
      if (res.ok) toast.success(res.summary || `实例 ${instance.endpoint} 停止指令已提交`);
      else toast.warning(res.summary || "实例停止未获确认");
      await load(true);
    } catch (err) {
      if (isGavelRequiredError(err)) toast.info("已生成落槌确认单，请在确认弹窗中核准后继续");
      else toast.error(errorLabel(err));
    } finally {
      setBusyKey(null);
    }
  }

  const g4 = data?.g4;
  const simular = data?.simularBox;
  const instabox = data?.instabox;
  const activePoolsCount = (g4?.pools ?? []).filter((p) => isPoolRunning(p.status)).length;
  const errorPoolsCount = (g4?.pools ?? []).filter((p) => isPoolError(p.status)).length;
  const accounts = g4?.accounts ?? [];
  const instances = g4?.instances ?? [];
  type Instance = typeof instances[number];
  const isActive = (item: Instance) => isPoolRunning(item.status) || item.status.toLowerCase() === "idle";
  const isUniqueTarget = (item: Instance) => item.managed && item.canStop && item.endpoint !== "unknown" &&
    instances.filter((other) => other.endpoint === item.endpoint).length === 1;
  const runningInstances = instances.filter(isActive);
  const idleInstances = runningInstances.filter((item) => item.idleSeconds != null && Number.isFinite(item.idleSeconds) && item.idleSeconds >= IDLE_WARNING_SECONDS);
  const unmanagedCount = g4?.unmanagedCount;
  const totalCards = accounts.length && accounts.every((a) => a.activeGpus != null)
    ? accounts.reduce((n, a) => n + (a.activeGpus ?? 0), 0) : null;
  const pools = g4?.pools ?? [];
  const startingInstances = instances.some((item) => item.status.trim().toLowerCase() === "starting");
  const runningPools = pools.filter((pool) => isPoolRunning(pool.status));
  const confirmedIdleZero = totalCards === 0 && unmanagedCount === 0 && runningInstances.length === 0 &&
    !startingInstances && runningPools.length === 0;
  const accountDetailsComplete = totalCards != null && accounts.every((account) => account.activeGpus != null &&
    runningInstances.filter((item) => item.account === account.id).length === account.activeGpus);
  const unmanagedDetailsComplete = unmanagedCount != null &&
    runningInstances.filter((item) => !item.managed).length === unmanagedCount;
  const instanceDetailsMapped = runningInstances.every((item) => !item.managed
    ? unmanagedCount != null
    : item.account != null && accounts.some((account) => account.id === item.account));
  const poolDetailsComplete = runningPools.every((pool) => pool.count != null && pool.count > 0 &&
    runningInstances.filter((item) => item.pool === pool.id || item.pool === pool.name).length === pool.count);
  const idleKnown = confirmedIdleZero || (g4?.instances !== undefined && accountDetailsComplete &&
    unmanagedDetailsComplete && instanceDetailsMapped && poolDetailsComplete && !startingInstances &&
    runningInstances.every((item) => item.idleSeconds != null && Number.isFinite(item.idleSeconds)));
  const limits = [
    ...pools.map((p) => ({ kind: "池", name: p.name, limit: p.concurrencyLimit })),
    ...accounts.map((a) => ({ kind: "账号", name: a.id, limit: a.maxConcurrent })),
  ];
  const multi = limits.filter((row) => (row.limit ?? 0) > 1);
  const multiSummary = ["池", "账号"].map((kind) => {
    const group = limits.filter((row) => row.kind === kind);
    if (!group.length || group.every((row) => row.limit == null)) return `${kind}上限未测`;
    if (group.every((row) => row.limit === 1)) return `每个${kind}限 1 卡`;
    return group.map((row) => `${row.name} 上限 ${row.limit ?? "未测"}`).join("、");
  }).concat("多卡需本人确认").join(" · ");

  return (
    <section className="space-y-3" data-testid="ops-compute-panels">
      {confirmUi}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[13px] font-semibold">按需云算力 &amp; 云端 Box</h2>
          <span className="text-xs text-muted-foreground">按需 GPU 算力池与云端沙盒实例 · 实时探活防忘停</span>
        </div>
        {data?.updatedAt && (
          <span className="text-[11px] text-muted-foreground">更新于 {formatTime(data.updatedAt)}</span>
        )}
      </div>

      {error && (
        <AlertBanner variant="error" compact>
          算力状态读取失败：{error}
        </AlertBanner>
      )}

      {/* 1. G4 GPU 算力集群 */}
      <Card className="space-y-3 p-4" data-testid="compute-g4-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="grid size-8 shrink-0 place-items-center rounded-lg border bg-secondary/70 text-foreground">
              <Cpu size={15} aria-hidden />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[13.5px] font-semibold">G4 GPU 算力集群</h3>
                {g4 && (
                  <Tag className={cn(g4.configured ? (g4.reachable ? "border-ok/30 text-ok" : "border-warn/40 text-warn") : "")}>
                    {!g4.configured ? "未配置" : g4.reachable ? "已连通" : "暂不可达"}
                  </Tag>
                )}
              </div>
              <p className="text-[11.5px] text-muted-foreground">按需 GPU 算力池状态、余额、小时费率与显存实况</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Btn
              size="xs"
              variant="outline"
              pressed={autoProbe}
              data-testid="g4-auto-probe-toggle"
              onClick={() => setAutoProbe((v) => !v)}
            >
              <Dot c={autoProbe ? "bg-ok" : "bg-muted-foreground/50"} />
              {autoProbe ? "每 30s 自动探活" : "自动探活已暂停"}
            </Btn>
            <Btn
              size="xs"
              variant="outline"
              loading={loading}
              disabled={!id}
              data-testid="g4-refresh-btn"
              onClick={() => void load(true)}
            >
              <RefreshCw size={11} aria-hidden />
              立即刷新
            </Btn>
          </div>
        </div>

        {!g4 ? (
          <p className="text-xs text-muted-foreground">{loading ? "正在读取算力集群状态…" : "等待读取算力状态"}</p>
        ) : !g4.configured ? (
          <EmptyState
            icon={<Cpu size={18} />}
            title="未配置 G4 算力集群"
            hint="在后端配置 G4 服务地址或 CLI 后，这里会展示余额、小时费率与各池显存占用。"
            className="py-5"
          />
        ) : (
          <>
            {g4.error && (
              <AlertBanner variant="warning" compact>
                {g4.error}
              </AlertBanner>
            )}

            <div className="grid gap-3 rounded-lg border bg-background/50 px-3.5 py-2.5 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
              <div>
                <p className="text-[11px] text-muted-foreground">实时余额</p>
                <p className="num text-base font-semibold text-foreground">{formatMoney(g4.balance, g4.currency)}</p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">当前消耗速率</p>
                <p className={cn("num text-base font-semibold", (g4.accountRate ?? 0) > 0 ? "text-warn" : "text-foreground")}>
                  {g4.accountRate != null ? `${formatMoney(g4.accountRate, g4.currency)}/hr` : "—"}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">算力池态势</p>
                <p className={cn("text-sm font-medium", errorPoolsCount > 0 ? "text-destructive" : "text-foreground")}>
                  {g4.pools.length === 0
                    ? "暂无池记录"
                    : `${activePoolsCount}/${g4.pools.length} 运行中${errorPoolsCount > 0 ? ` · ${errorPoolsCount} 池异常` : ""}`}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">显卡占用</p>
                <p className="num text-base font-semibold text-foreground">
                  {totalCards != null ? `${totalCards} 卡` : g4.instances ? `${runningInstances.length} 个运行实例` : "未上报"}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">异常空转</p>
                <p className={cn("num text-base font-semibold", idleInstances.length > 0 ? "text-warn" : "text-foreground")}>
                  {idleKnown ? `${idleInstances.length} 张（≥5 分钟）` : idleInstances.length > 0 ? `至少 ${idleInstances.length} 张（≥5 分钟）` : "未测"}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">未归属显卡</p>
                <p className={cn("num text-base font-semibold", (unmanagedCount ?? 0) > 0 ? "text-destructive" : "text-foreground")}>
                  {unmanagedCount == null ? "未上报" : `${unmanagedCount} 张`}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground">双卡限制</p>
                <p className={cn("num text-base font-semibold", multi.length > 0 ? "text-warn" : "text-foreground")}>
                  {multiSummary}
                </p>
              </div>
            </div>

            <div className="space-y-2 rounded-lg border bg-background/30 p-3" data-testid="g4-account-balances">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold">Google 账号余量</h4>
                  <p className="text-[11px] text-muted-foreground">Colab 由边缘网关选择账号，余额单位为 CU。</p>
                </div>
                {accounts.length > 0 && <Tag>{accounts.length} 个账号</Tag>}
              </div>
              {accounts.length === 0 ? (
                <p className="text-xs text-muted-foreground">网关未返回账号余额。</p>
              ) : (
                <div className="grid gap-2 md:grid-cols-3">
                  {accounts.map((account) => (
                    <div key={account.id} className="rounded-md border bg-background/50 px-2.5 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11px] font-medium">{account.id}</span>
                        <Tag className={cn(isPoolRunning(account.status) ? "border-ok/30 text-ok" : "")}>{account.status === "ready" ? "可用" : account.status === "low_balance" ? "余额不足" : account.status}</Tag>
                      </div>
                      <p className="num mt-1 text-sm font-semibold">{formatMoney(account.balance, account.currency)}</p>
                      <p className="text-[10.5px] text-muted-foreground">已占 {account.activeGpus ?? "—"} 卡{account.maxConcurrent != null ? ` · 上限 ${account.maxConcurrent} 卡` : ""}{account.allowedGpus?.length ? ` · 可用 ${account.allowedGpus.join(", ")}` : ""}</p>
                      {account.detail && <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground">{account.detail}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {g4.pools.length > 0 && (
              <div className={cn("grid gap-2.5", g4.pools.length <= 2 ? "md:grid-cols-2" : "md:grid-cols-3")}>
                {g4.pools.map((pool) => {
                  const running = isPoolRunning(pool.status);
                  const err = isPoolError(pool.status);
                  const hasVram =
                    pool.vramTotalGb != null &&
                    pool.vramTotalGb > 0 &&
                    pool.vramUsedGb != null &&
                    Number.isFinite(pool.vramUsedGb);
                  const vramPct = hasVram ? Math.min(100, Math.round((pool.vramUsedGb! / pool.vramTotalGb!) * 100)) : null;

                  return (
                    <div
                      key={pool.id}
                      data-g4-pool={pool.id}
                      className={cn(
                        "flex flex-col justify-between gap-2.5 rounded-xl border bg-background/40 p-3",
                        err && "border-destructive/40 bg-destructive/5",
                      )}
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 font-mono text-[13px] font-semibold">
                              <Dot c={err ? "bg-destructive" : running ? "bg-ok" : "bg-muted-foreground/45"} />
                              <span className="truncate">{pool.name}</span>
                            </div>
                            <p className="text-[11px] text-muted-foreground">
                              {[pool.gpuType, pool.count != null ? `${pool.count} 卡` : undefined].filter(Boolean).join(" · ") || "算力池"}
                            </p>
                          </div>
                          <Tag
                            className={cn(
                              err
                                ? "border border-destructive/40 bg-destructive/10 text-destructive"
                                : running
                                  ? "border border-ok/30 bg-ok/10 text-ok"
                                  : "",
                            )}
                          >
                            {pool.status}
                          </Tag>
                        </div>

                        {(() => {
                          const leaseLine = formatPoolLeaseLine(pool);
                          return (
                            <p
                              data-testid={`g4-pool-lease-${pool.id}`}
                              title={leaseLine.text}
                              className={cn(
                                "num truncate text-[11.5px]",
                                leaseLine.heldIdle ? "font-medium text-warn" : "text-muted-foreground",
                              )}
                            >
                              {leaseLine.text}
                            </p>
                          );
                        })()}

                        {hasVram && (
                          <LevelBar
                            label="VRAM"
                            pct={vramPct}
                            tone={running ? "ok" : "idle"}
                            value={`${pool.vramUsedGb!.toFixed(1)} / ${pool.vramTotalGb!.toFixed(0)} GB`}
                          />
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 border-t pt-2">
                        <Btn
                          size="xs"
                          variant="outline"
                          disabled={!id || running || busyKey !== null}
                          loading={busyKey === `g4:${pool.id}:wake`}
                          onClick={() => void runG4Action(pool, "wake")}
                        >
                          <Play size={10} aria-hidden />
                          唤醒
                        </Btn>
                        <Btn
                          size="xs"
                          variant={running && (g4.accountRate ?? 0) > 0 ? "warn" : "outline"}
                          disabled={!id || (!running && !err) || busyKey !== null}
                          loading={busyKey === `g4:${pool.id}:stop`}
                          onClick={() => void runG4Action(pool, "stop")}
                        >
                          <Square size={10} aria-hidden />
                          停止实例池
                        </Btn>
                        <Btn
                          size="xs"
                          variant="ghost"
                          disabled={!id || busyKey !== null}
                          loading={busyKey === `g4:${pool.id}:health`}
                          onClick={() => void runG4Action(pool, "health")}
                        >
                          <Zap size={10} aria-hidden />
                          网关探活
                        </Btn>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {instances.length > 0 && (
              <div className="space-y-2 rounded-lg border bg-background/30 p-3" data-testid="g4-instances">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold">G4 实例占用与停止入口</h4>
                    <p className="text-[11px] text-muted-foreground">仅可停止网关已托管且能唯一识别的显卡。</p>
                  </div>
                  <Tag>{runningInstances.length}/{instances.length} 运行中</Tag>
                </div>
                <div className="space-y-1.5">
                  {instances.map((instance) => {
                    const running = isActive(instance);
                    const idle = running && (instance.idleSeconds ?? 0) >= IDLE_WARNING_SECONDS;
                    const instanceKey = `g4-instance:${instance.endpoint}`;
                    return (
                      <div key={`${instance.endpoint}:${instance.account ?? ""}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/50 px-2.5 py-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                            <Dot c={!instance.managed ? "bg-destructive" : idle ? "bg-warn" : running ? "bg-ok" : "bg-muted-foreground/45"} />
                            <span className="truncate font-mono">{instance.endpoint}</span>
                            {!instance.managed && <Tag className="border-destructive/40 text-destructive">未归属</Tag>}
                            {idle && <Tag className="border-warn/40 text-warn">空转 ≥5 分钟</Tag>}
                          </div>
                          <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
                            {(() => {
                              const matchedPool = instance.pool
                                ? pools.find((p) => p.id === instance.pool || p.name === instance.pool)
                                : undefined;
                              const leaseList = instance.leases ?? matchedPool?.leases;
                              const held = instance.held ?? matchedPool?.held ?? false;
                              const owners = [...new Set((leaseList ?? []).map((l) => l.owner.trim()).filter(Boolean))];
                              const completedAt = instance.lastCompletedAt ?? matchedPool?.lastCompletedAt ?? null;
                              const hasLease = Boolean(held || (leaseList && leaseList.length > 0));
                              const heldIdle = hasLease && matchedPool?.activeJobs === 0 && matchedPool?.queuedJobs === 0;
                              return [
                                instance.gpuType,
                                instance.account ? `账号 ${instance.account}` : undefined,
                                instance.pool ? `池 ${instance.pool}` : undefined,
                                owners.length ? `占用 ${owners.join("、")}` : hasLease ? "占用 未知" : undefined,
                                completedAt ? `上单完成 ${formatTime(completedAt)}` : undefined,
                                heldIdle ? "仍占用" : undefined,
                                instance.idleSeconds != null ? `空闲 ${Math.round(instance.idleSeconds / 60)} 分钟` : undefined,
                              ].filter(Boolean).join(" · ") || "网关未提供实例细节";
                            })()}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Tag className={cn(running && "border-ok/30 bg-ok/10 text-ok")}>{instance.status}</Tag>
                          <Btn
                            size="xs"
                            variant="danger"
                            disabled={!running || !isUniqueTarget(instance) || busyKey !== null}
                            loading={busyKey === instanceKey}
                            title={!isUniqueTarget(instance) ? "无法确认唯一托管目标" : "停止这张显卡"}
                            onClick={() => void stopG4Instance(instance)}
                          >
                            <Square size={10} aria-hidden />
                            停止实例
                          </Btn>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

          </>
        )}
      </Card>

      {/* 2. Simular Box & InstaBox */}
      <div className="grid gap-3 md:grid-cols-2">
        <Card className="space-y-3 p-4" data-testid="compute-simular-card">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <Box size={14} className="text-muted-foreground" aria-hidden />
                <h3 className="text-[13.5px] font-semibold">Simular Box</h3>
              </div>
              <p className="mt-0.5 text-[11.5px] text-muted-foreground">云端桌面与自动化验收沙盒</p>
            </div>
            {simular && (
              <Tag className={cn(simular.configured ? (simular.reachable ? "border-ok/30 text-ok" : "border-warn/40 text-warn") : "")}>
                {!simular.configured ? "未配置" : simular.reachable ? "已连通" : "不可达"}
              </Tag>
            )}
          </div>

          {!simular ? (
            <p className="text-xs text-muted-foreground">{loading ? "正在读取…" : "等待状态"}</p>
          ) : !simular.configured ? (
            <EmptyState
              title="未配置 Simular Box"
              hint="在服务配置中接入 Simular Box 后，这里将实时显示沙盒实例状态。"
              className="py-4"
            />
          ) : simular.error ? (
            <AlertBanner variant="warning" compact>
              {simular.error}
            </AlertBanner>
          ) : simular.boxes.length === 0 ? (
            <p className="text-xs text-muted-foreground">当前没有活跃或已登记的 Simular Box 实例。</p>
          ) : (
            <div className="space-y-2">
              {simular.boxes.map((box) => {
                const running = isPoolRunning(box.status);
                const showId = Boolean(box.id && box.id !== box.name);
                return (
                  <div
                    key={box.id}
                    data-simular-box={box.id}
                    className="flex items-center justify-between gap-2 rounded-lg border bg-background/50 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-medium">
                        <Dot c={running ? "bg-ok" : "bg-muted-foreground/45"} />
                        <span className="truncate">{box.name}</span>
                        {showId && (
                          <span className="shrink-0 font-mono text-[10.5px] font-normal text-muted-foreground">
                            {box.id}
                          </span>
                        )}
                      </div>
                      {box.detail && <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{box.detail}</p>}
                    </div>
                    <Tag className={cn(running && "border border-ok/30 bg-ok/10 text-ok")}>{box.status}</Tag>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card className="space-y-3 p-4" data-testid="compute-instabox-card">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <Server size={14} className="text-muted-foreground" aria-hidden />
                <h3 className="text-[13.5px] font-semibold">InstaBox</h3>
              </div>
              <p className="mt-0.5 text-[11.5px] text-muted-foreground">云端容器开发盒实例</p>
            </div>
            {instabox && (
              <Tag className={cn(instabox.configured ? (instabox.reachable ? "border-ok/30 text-ok" : "border-warn/40 text-warn") : "")}>
                {!instabox.configured ? "未配置" : instabox.reachable ? "已连通" : "不可达"}
              </Tag>
            )}
          </div>

          {!instabox ? (
            <p className="text-xs text-muted-foreground">{loading ? "正在读取…" : "等待状态"}</p>
          ) : !instabox.configured ? (
            <EmptyState
              title="未配置 InstaBox"
              hint="在服务配置中接入 InstaBox 后，这里将实时显示云端开发盒状态。"
              className="py-4"
            />
          ) : instabox.error ? (
            <AlertBanner variant="warning" compact>
              {instabox.error}
            </AlertBanner>
          ) : instabox.instances.length === 0 ? (
            <p className="text-xs text-muted-foreground">当前没有活跃或已登记的 InstaBox 实例。</p>
          ) : (
            <div className="space-y-2">
              {instabox.instances.map((inst) => {
                const running = isPoolRunning(inst.status);
                const showId = Boolean(inst.id && inst.id !== inst.name);
                return (
                  <div
                    key={inst.id}
                    data-instabox-instance={inst.id}
                    className="flex items-center justify-between gap-2 rounded-lg border bg-background/50 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-medium">
                        <Dot c={running ? "bg-ok" : "bg-muted-foreground/45"} />
                        <span className="truncate">{inst.name}</span>
                        {showId && (
                          <span className="shrink-0 font-mono text-[10.5px] font-normal text-muted-foreground">
                            {inst.id}
                          </span>
                        )}
                      </div>
                      {(inst.detail || inst.url) && (
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {[inst.detail, inst.url].filter(Boolean).join(" · ")}
                        </p>
                      )}
                    </div>
                    <Tag className={cn(running && "border border-ok/30 bg-ok/10 text-ok")}>{inst.status}</Tag>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>
    </section>
  );
}
