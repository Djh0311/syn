import { useCallback, useEffect, useRef, useState } from "react";
import { Compass, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { AffinityId, GatewayRoutingResponse, RoutingStrategyId } from "../../../shared/protocol";
import { GatewayRoutingResponse as GatewayRoutingResponseSchema } from "../../../shared/protocol";
import * as api from "../../store/workbenchStore";
import { isResourceFresh, readResource, useModuleInvalidation, writeResource } from "../../store/resourceStore";
import { stateLabel } from "../../store/gatewayLabels";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { SelectorDiagnostic } from "../../widgets/AccountCard/SelectorDiagnostic";
import { LennyChannelControlSection } from "./LennyChannelControlSection";
import { LiveRoutingFeed } from "./LiveRoutingFeed";
import { AlertBanner, Btn, Dot, EmptyState, SideDrawer, Switch, cn } from "../../ui";

const GLOBAL_STRATEGIES: { id: RoutingStrategyId; name: string }[] = [
  { id: "", name: "余量优先" },
  { id: "order", name: "按顺位" },
  { id: "drain", name: "锁定首选" },
];

const AFFINITY_SCOPES: { value: AffinityId; label: string }[] = [
  { value: "", label: "自动" },
  { value: "session", label: "整个会话" },
  { value: "turn", label: "一轮之内" },
];

const healthTone = (h: string) =>
  h === "ready" || h === "ok" ? "text-ok" : h === "unknown" ? "text-muted-foreground" : "text-warn";

export function GlobalRoutingDrawer({
  open,
  onClose,
  nodeId,
  refreshKey = 0,
  onOpenChannel,
}: {
  open: boolean;
  onClose: () => void;
  nodeId: string;
  refreshKey?: number;
  onOpenChannel?: (channelId: string) => void;
}) {
  const revision = api.useWorkbench((s) => s.gatewayRevision);
  const online = api.useWorkbench((s) => {
    const n = s.nodes[nodeId];
    return n?.status === "online" || (n?.status === "reconnecting" && Boolean(n.snapshot));
  });
  const status = api.useNodeRead(
    open && online ? nodeId : "",
    revision,
    useCallback((signal) => api.governanceClient(nodeId).gatewayStatus(signal), [nodeId]),
  );

  const routingInvalidation = useModuleInvalidation(nodeId, "routing");
  const routingRev = `${revision}#${routingInvalidation}`;
  const [routingData, setRoutingData] = useState<GatewayRoutingResponse | undefined>(
    () => readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev)?.data,
  );
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [routingError, setRoutingError] = useState("");
  const [migrationNotice, setMigrationNotice] = useState("");
  const lockRef = useRef(false);
  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const refreshRouting = useCallback(async () => {
    if (!nodeId || !online) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++genRef.current;
    setLoading(true);
    setRoutingError("");
    try {
      const r = await api.loadGatewayRouting(nodeId, ctrl.signal);
      if (seq === genRef.current && !ctrl.signal.aborted) {
        setRoutingData(r);
        writeResource(nodeId, "routing", routingRev, r);
      }
    } catch (e) {
      if (seq === genRef.current && !ctrl.signal.aborted) setRoutingError(api.errorLabel(e));
    } finally {
      if (seq === genRef.current) setLoading(false);
    }
  }, [nodeId, online, routingRev]);

  useEffect(() => {
    if (!open || !nodeId || !online) return;
    const cached = readResource<GatewayRoutingResponse>(nodeId, "routing", routingRev);
    if (cached && isResourceFresh(cached, 30_000) && !refreshKey) {
      setRoutingData(cached.data);
      return;
    }
    if (cached) setRoutingData(cached.data);
    void refreshRouting();
    return () => {
      genRef.current++;
      abortRef.current?.abort();
    };
  }, [open, nodeId, online, routingRev, refreshKey, refreshRouting]);

  async function saveRouting(task: () => Promise<unknown>, okMsg = "跨渠道全局规则已保存") {
    if (lockRef.current) return;
    lockRef.current = true;
    setBusy(true);
    setMigrationNotice("");
    try {
      const parsed = GatewayRoutingResponseSchema.safeParse(await task());
      if (parsed.success) {
        genRef.current++;
        setRoutingData(parsed.data);
        writeResource(nodeId, "routing", routingRev, parsed.data);
        if (parsed.data.warning) toast.warning(parsed.data.warning, { id: "routing-save" });
        else toast.success(okMsg, { id: "routing-save" });
      } else {
        await refreshRouting();
        toast.success(okMsg, { id: "routing-save" });
      }
    } catch (e) {
      const code = api.conflictCodeOf(e);
      const label = api.errorLabel(e);
      if (code === "MIGRATION_PENDING") setMigrationNotice(label);
      (code === "REVISION_CONFLICT" ? toast.warning : toast.error)(label);
      if (code !== "MIGRATION_PENDING") await refreshRouting();
    } finally {
      lockRef.current = false;
      setBusy(false);
    }
  }

  const routingDisabled = busy || !online || (routingData ? !routingData.canChange : false);
  const magpie = status?.data?.magpie;
  const stickyOn = routingData ? routingData.lenny.affinity !== "off" : true;

  const toggleSticky = () => {
    if (!routingData) return;
    void saveRouting(
      () =>
        api.setRoutingStrategy(nodeId, {
          engine: "lenny",
          affinity: (stickyOn ? "off" : "session") as AffinityId,
          revision: routingData.revision,
        }),
      stickyOn ? "已关闭会话保持" : "已开启会话保持",
    );
  };

  return (
    <SideDrawer
      open={open}
      onClose={onClose}
      title="跨渠道全局规则"
      className="max-w-2xl"
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs" data-testid="usage-global-rules-drawer">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl hairline bg-secondary/45 px-3 py-2">
          <div className="space-y-0.5">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <Dot c={magpie?.running ? "bg-ok" : "bg-warn"} />
              账号网关 {magpie?.running ? "运行中" : "未运行"}
            </span>
            <p className="text-[11px] text-muted-foreground">会话保持、跨渠道聚合优先顺位与实时分流记录</p>
          </div>
          <div className="flex items-center gap-2">
            <Btn size="xs" variant="outline" loading={loading} disabled={!online} onClick={() => void refreshRouting()}>
              <RefreshCw size={12} aria-hidden />
              刷新
            </Btn>
            <Btn size="xs" variant="solid" onClick={onClose}>
              完成
            </Btn>
          </div>
        </div>
        {!nodeId || !online ? (
          <EmptyState title="没有在线的机器" hint="机器连上后，可在这里配置跨渠道全局分流规则。" />
        ) : (
          <div className="space-y-4">
          {migrationNotice && (
            <AlertBanner variant="warning" role="alert" data-testid="routing-migration-pending">
              {migrationNotice}
            </AlertBanner>
          )}
          {routingError && (
            <AlertBanner
              variant="warning"
              role="alert"
              action={<Btn size="xs" variant="outline" onClick={() => void refreshRouting()}>重试</Btn>}
            >
              分流规则读取失败：{routingError}
            </AlertBanner>
          )}

          {routingData ? (
            <>
              <div className="divide-y rounded-xl hairline bg-card" data-testid="lenny-routing-card">
                <div className="flex flex-wrap items-start justify-between gap-3 p-3.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-[13px] font-medium text-foreground">会话保持</div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      让连续对话留在同一账号，减少上下文缓存失效；仅在冷却或不可用时自动切走。
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <div
                      className={cn(
                        "inline-flex rounded-lg hairline bg-secondary/75 p-0.5",
                        !stickyOn && "pointer-events-none opacity-45",
                      )}
                      role="group"
                      aria-label="会话保持模式"
                    >
                      {AFFINITY_SCOPES.map((opt) => (
                        <button
                          key={opt.value || "auto"}
                          type="button"
                          disabled={routingDisabled}
                          onClick={() =>
                            void saveRouting(() =>
                              api.setRoutingStrategy(nodeId, {
                                engine: "lenny",
                                affinity: opt.value,
                                revision: routingData.revision,
                              }),
                            )
                          }
                          className={cn(
                            "rounded-md px-2 py-1 text-[11px] transition-colors",
                            routingData.lenny.affinity === opt.value
                              ? "bg-card font-medium text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {routingData.affinityLabels?.[opt.value] ?? opt.label}
                        </button>
                      ))}
                    </div>
                    <Switch
                      size="md"
                      checked={stickyOn}
                      disabled={routingDisabled}
                      label="全局会话保持"
                      testId="routing-session-sticky-toggle"
                      onCheckedChange={() => toggleSticky()}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-start justify-between gap-3 p-3.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-[13px] font-medium text-foreground">跨渠道聚合避让策略</div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      控制聚合渠道的默认选号策略，低余量或冷却中的渠道会自动避让。
                    </p>
                  </div>
                  <div className="inline-flex rounded-lg hairline bg-secondary/75 p-0.5" role="group" aria-label="聚合选号策略">
                    {GLOBAL_STRATEGIES.map((st) => (
                      <button
                        key={st.id || "quota"}
                        type="button"
                        disabled={routingDisabled}
                        onClick={() =>
                          void saveRouting(() =>
                            api.setRoutingStrategy(nodeId, {
                              engine: "lenny",
                              routing: st.id,
                              revision: routingData.revision,
                            }),
                          )
                        }
                        className={cn(
                          "rounded-md px-2.5 py-1 text-[11px] transition-colors",
                          routingData.lenny.routing === st.id
                            ? "bg-card font-medium text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {st.name}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-xl hairline bg-secondary/45 px-3.5 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
                <Compass size={14} className="mt-0.5 shrink-0" aria-hidden />
                <p>
                  当前聚合策略：
                  <strong className="font-medium text-foreground">
                    {routingData.routingLabels?.[routingData.lenny.routing] ??
                      (GLOBAL_STRATEGIES.find((s) => s.id === routingData.lenny.routing)?.name ?? "智能")}
                  </strong>
                  ，{stickyOn ? "同一对话保持原账号绑定。" : "每次请求按顺位重新选号。"}
                </p>
              </div>

              <LennyChannelControlSection
                routingData={routingData}
                disabled={routingDisabled}
                onSaveOrder={(nextOrder) =>
                  void saveRouting(
                    () =>
                      api.setRoutingStrategy(nodeId, {
                        engine: "lenny",
                        lennyChannelOrder: nextOrder,
                        revision: routingData.revision,
                      }),
                    "渠道优先级已更新",
                  )
                }
                onTogglePause={(sourceId, paused) => {
                  const prev = routingData.lennyPausedSources ?? [];
                  const nextPaused = paused
                    ? [...new Set([...prev, sourceId])]
                    : prev.filter((s) => s.toLowerCase() !== sourceId.toLowerCase());
                  void saveRouting(
                    () =>
                      api.setRoutingStrategy(nodeId, {
                        engine: "lenny",
                        lennyPausedSources: nextPaused,
                        revision: routingData.revision,
                      }),
                    paused ? `已暂停渠道 ${sourceId}` : `已恢复渠道 ${sourceId}`,
                  );
                }}
                onClearCooldown={(cd) =>
                  void saveRouting(
                    () =>
                      api.governanceClient(nodeId).clearLennyCooldown({
                        source: cd.source,
                        ...(cd.accountId ? { accountId: cd.accountId } : {}),
                        ...(cd.modelId ? { modelId: cd.modelId } : {}),
                      }),
                    `已解除 ${cd.source} 冷却`,
                  )
                }
              />

              {([
                { id: "agy", label: "AGY", engine: routingData.agy },
                { id: "codex", label: "Codex", engine: routingData.codex },
              ] as const).some((item) => item.engine.nextPools?.length || item.engine.nextSummary) && (
                <section className="space-y-2" data-testid="global-routing-next-pools">
                  <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-muted-foreground">
                    <span>号池下一跳（后端实时决策）</span>
                  </div>
                  <div className="divide-y rounded-xl hairline bg-card">
                    {(
                      [
                        { id: "agy", label: "AGY", engine: routingData.agy },
                        { id: "codex", label: "Codex", engine: routingData.codex },
                      ] as const
                    ).map(({ id, label, engine }) => {
                      const nextPools = engine.nextPools ?? [];
                      if (!nextPools.length && !engine.nextSummary) return null;
                      return (
                        <div key={id} className="space-y-1.5 px-3 py-2.5" data-testid={`global-next-pool-${id}`}>
                          <div className="flex items-center gap-2">
                            <ProviderBrandIcon id={id} className="size-3.5 shrink-0" />
                            <span className="font-medium text-foreground">{label}</span>
                            {engine.nextSummary && !nextPools.length && (
                              <span className="text-[11px] text-muted-foreground">{engine.nextSummary}</span>
                            )}
                          </div>
                          {nextPools.length > 0 && (
                            <div className="space-y-1 pl-5">
                              {nextPools.map((p) => (
                                <div key={`${id}:${p.pool}`} className="flex flex-wrap items-center gap-2 text-[11px]">
                                  <span className="rounded bg-secondary px-1.5 py-0.5 font-medium text-foreground">
                                    {p.pool}
                                  </span>
                                  <span className="font-medium text-ok">{p.name ?? p.user ?? "可用账号"}</span>
                                  {p.why && <span className="text-muted-foreground">{p.why}</span>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {routingData.lenny.sources.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between px-0.5 text-[11px] font-medium text-muted-foreground">
                    <span>已接入聚合渠道</span>
                    <span className="num">{routingData.lenny.sources.length} 项</span>
                  </div>
                  <div className="divide-y rounded-xl hairline bg-card">
                    {routingData.lenny.sources.map((src, idx) => (
                      <div key={src.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="num w-5 text-[11px] text-muted-foreground">#{idx + 1}</span>
                          <ProviderBrandIcon id={src.id} className="size-3.5 shrink-0" />
                          <span className="truncate font-medium text-foreground">{src.name}</span>
                          <span className={cn("text-[11px]", healthTone(src.health))}>
                            {src.stale && src.health === "unknown" ? "读数较旧" : stateLabel(src.health)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-[11px]">
                          <span className="num text-muted-foreground">{src.modelCount} 模型</span>
                          {onOpenChannel && (
                            <Btn
                              size="xs"
                              variant="ghost"
                              onClick={() => {
                                onOpenChannel(src.id);
                                onClose();
                              }}
                            >
                              查看
                            </Btn>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : (
            <div className="rounded-xl hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground">
              {loading ? "正在读取跨渠道分流规则…" : "等待分流数据就绪…"}
            </div>
          )}

          <section className="space-y-2 pt-1">
            <h3 className="text-[11px] font-medium text-muted-foreground">最近流向记录与选号诊断</h3>
            <LiveRoutingFeed nodeId={nodeId} refreshKey={refreshKey} />
            <SelectorDiagnostic nodeId={nodeId} />
          </section>
          </div>
        )}
      </div>
    </SideDrawer>
  );
}
