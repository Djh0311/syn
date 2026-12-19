import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Settings, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import type { OpsConfig, OpsConfigUpdate } from "../../../shared/protocol";
import type { RemoteKernelClient } from "../../../shared/remoteClient";
import { errorLabel, governanceClient, useWorkbench } from "../../store/workbenchStore";
import { AlertBanner, Btn, Card, Dot, Modal, Tag, cn, formatTime } from "../../ui";
import { kumaLabel, missedJobNames } from "./FleetScanStatus";
import { CountdownBar, DonutGauge, LevelBar, StatTile, StatusStrip, toneBg, toneText, type Tone } from "./OpsCharts";
import { renderFormattedServiceText } from "./OpsDeviceDrawer";
import { Action, KomariLink, useProbeRead, bytes, maybeTime, Result, Section, useRead, type Panel } from "./opsShared";

const readMonitors = (api: RemoteKernelClient) => api.opsMonitors();
const readAlerts = (api: RemoteKernelClient) => api.opsAlerts();
const readPush = (api: RemoteKernelClient) =>
  api.replayNotificationDeliveries({ eventTypes: ["ops.alerts"], limit: 50 });
const readConfig = (api: RemoteKernelClient) => api.opsConfigGet();

const kumaTone = (s: number | null): Tone => (s === 1 ? "ok" : s === 0 ? "bad" : s === 2 ? "warn" : "idle");
const kumaState = (s: number | null) => (s === 1 ? "在线" : s === 0 ? "离线" : s === 2 ? "等待中" : s === 3 ? "维护中" : "未知");
const ratio = (part: number, total: number) => (total ? (100 * part) / total : null);

const monitorFields = {
  komariUrl: "Komari 探针地址",
  uptimeKumaUrl: "Uptime Kuma 地址",
  uptimeKumaSlug: "Uptime Kuma 状态页标识",
  sentryOrg: "Sentry 组织名",
} as const;

function MonitorSettingsModal({
  id,
  open,
  onClose,
  data,
}: {
  id: string;
  open: boolean;
  onClose: () => void;
  data?: OpsConfig;
}) {
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  return (
    <Modal open={open} wide title="监控源设置" onClose={onClose}>
      {!data ? (
        <p className="text-xs text-muted-foreground">正在读取当前监控配置…</p>
      ) : (
        <div className="space-y-4">
          {data.credentialsUnavailable && (
            <AlertBanner variant="warning">
              已保存的密钥无法读取。重新填写 Sentry 访问令牌后保存即可覆盖。
            </AlertBanner>
          )}
          <AlertBanner variant="info">
            飞书告警推送统一在「设置 → 通知与飞书」配置，此处不再重复维护飞书 Webhook 与签名密钥。
          </AlertBanner>
          <form
            ref={formRef}
            className="grid gap-3 sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const values = new FormData(form);
              const update: OpsConfigUpdate = {
                watchedDomains: String(values.get("domains") ?? "")
                  .split(/[，,\s]+/)
                  .filter(Boolean),
              };
              for (const k of Object.keys(monitorFields) as (keyof typeof monitorFields)[]) {
                const v = String(values.get(k) ?? "").trim();
                update[k] = v || null;
              }
              const tokenVal = String(values.get("sentryToken") ?? "");
              if (tokenVal) update.sentryToken = tokenVal;

              setBusy(true);
              try {
                await governanceClient(id).opsConfigUpdate(update);
                const tokenEl = form.elements.namedItem("sentryToken");
                if (tokenEl instanceof HTMLInputElement) tokenEl.value = "";
                useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
                toast.success("监控源配置已保存");
                onClose();
              } catch (err) {
                toast.error("没能保存：" + errorLabel(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            {(Object.keys(monitorFields) as (keyof typeof monitorFields)[]).map((k) => (
              <label key={k} className="grid gap-1 text-xs">
                <span className="font-medium text-foreground">{monitorFields[k]}</span>
                <input name={k} defaultValue={data[k]} className="field font-mono" />
              </label>
            ))}

            <div className="grid gap-1 text-xs sm:col-span-2">
              <label className="grid gap-1">
                <span className="flex items-center gap-2 font-medium text-foreground">
                  Sentry 访问令牌
                  <Tag>{data.sentry.configured ? "已保存" : "未填写"}</Tag>
                </span>
                <input
                  name="sentryToken"
                  type="password"
                  autoComplete="new-password"
                  placeholder={data.sentry.configured ? "留空保留原值" : "留空表示不填"}
                  className="field font-mono"
                />
              </label>
              {data.sentry.configured && (
                <div>
                  <Action
                    variant="ghost"
                    done="已清除 Sentry 访问令牌"
                    confirm={{
                      title: "清除 Sentry 访问令牌？",
                      consequence: "清除后将无法读取 Sentry 未解决报错，需要时请重新填写。",
                      confirmLabel: "清除",
                    }}
                    run={async () => {
                      await governanceClient(id).opsConfigUpdate({ sentryToken: null });
                      const field = formRef.current?.elements.namedItem("sentryToken");
                      if (field instanceof HTMLInputElement) field.value = "";
                      useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
                    }}
                  >
                    清除 Sentry 访问令牌
                  </Action>
                </div>
              )}
            </div>

            <label className="grid gap-1 text-xs sm:col-span-2">
              <span className="font-medium text-foreground">关注到期时间的域名（逗号分隔）</span>
              <input
                name="domains"
                defaultValue={data.watchedDomains?.join(", ")}
                className="field font-mono"
                placeholder="example.com, example.org"
              />
            </label>

            <div className="flex justify-end gap-2 border-t pt-3 sm:col-span-2">
              <Btn variant="outline" disabled={busy} onClick={onClose}>
                取消
              </Btn>
              <Btn type="submit" loading={busy} variant="solid">
                保存配置
              </Btn>
            </div>
          </form>
        </div>
      )}
    </Modal>
  );
}

export function MonitorsAndAlerts({
  id,
  onSelectDevice,
}: Panel & {
  onSelectDevice?: (deviceId: string) => void;
}) {
  const monitorsResult = useProbeRead(id, readMonitors).result;
  const alertsResult = useRead(id, readAlerts);
  const pushResult = useRead(id, readPush);
  const configResult = useRead(id, readConfig);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cert, setCert] = useState<Awaited<ReturnType<RemoteKernelClient["opsCertsCheck"]>>>();
  const [certObservedAt, setCertObservedAt] = useState<string>("");
  const [dispatching, setDispatching] = useState(false);

  const feishuOn = !!configResult?.data?.feishu?.enabled;
  const watched = configResult?.data?.watchedDomains?.length ?? 0;

  async function dispatchAlerts() {
    if (!configResult?.data?.feishu.enabled) {
      toast.error("飞书推送尚未开启，请先前往「设置 → 通知与飞书」开启");
      return;
    }
    setDispatching(true);
    try {
      const r = await governanceClient(id).opsAlertsDispatch();
      if (!r.configured) {
        toast.error("飞书推送尚未配置，请先前往「设置 → 通知与飞书」配置");
        return;
      }
      const sentCount = r.sent.length;
      const recoveredCount = r.recovered.length;
      const failedCount = r.failed.length;
      const rawSkipped = r.skipped as unknown;
      const skippedCount = Array.isArray(rawSkipped) ? rawSkipped.length : Number(rawSkipped ?? 0);
      if (failedCount > 0) {
        toast.error(
          sentCount + recoveredCount > 0
            ? `部分推送失败：成功 ${sentCount + recoveredCount} 条，失败 ${failedCount} 条，请检查 Webhook 地址`
            : `推送失败（${failedCount} 条），请检查 Webhook 地址`,
        );
      } else if (sentCount > 0 || recoveredCount > 0) {
        const parts = [
          sentCount ? `发送 ${sentCount} 条告警` : "",
          recoveredCount ? `补发 ${recoveredCount} 条恢复` : "",
          skippedCount ? `跳过重复 ${skippedCount} 条` : "",
        ].filter(Boolean);
        toast.success(`已推送：${parts.join("，")}`);
      } else if (skippedCount > 0) {
        toast.info(`本次检查未新发告警（跳过/静默 ${skippedCount} 项）`);
      } else {
        toast.info("当前无告警，未触发推送");
      }
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setDispatching(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Top KPI + Settings Modal trigger */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[13px] font-semibold">监控总览与告警</h2>
          <span className="text-xs text-muted-foreground">Uptime Kuma · Komari · Sentry · 域名证书</span>
        </div>
        <Btn
          size="sm"
          variant="outline"
          data-testid="ops-monitor-settings-btn"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings size={13} aria-hidden />
          监控源设置
        </Btn>
      </div>

      {/* KPI Strip */}
      <Result result={monitorsResult}>
        {(m) => {
          const kuma = m.uptimeKuma ?? { status: "not_configured" as const, monitors: [] };
          const kumaStatus = kuma.status ?? "not_configured";
          const monitors = kuma.monitors ?? [];
          const komariNodes = m.komari?.nodes ?? [];
          const komariOn = !!m.komari?.configured;
          const sentryOn = !!m.sentry?.configured;
          const issues = m.sentry?.issues ?? [];
          const up = monitors.filter((n) => n.status === 1).length;
          const nodesUp = komariNodes.filter((n) => n.online).length;
          const monitorsObservedAt =
            (m as typeof m & { observedAt?: string; generatedAt?: string }).observedAt ??
            (m as typeof m & { generatedAt?: string }).generatedAt;

          return (
            <div className="space-y-4">
              {monitorsObservedAt && (
                <p className="text-[11px] text-muted-foreground">监控观测于 {formatTime(monitorsObservedAt)}</p>
              )}
              <div className="grid gap-2.5 sm:grid-cols-3">
                <Card className="px-3.5 py-3">
                  <DonutGauge
                    label="服务可用率 · Uptime Kuma"
                    pct={monitors.length ? ratio(up, monitors.length) : null}
                    sub={
                      kumaStatus === "not_configured"
                        ? "未配置 · 点击右上「监控源设置」"
                        : monitors.length
                          ? `${up}/${monitors.length} 个服务在线`
                          : kumaLabel[kumaStatus] ?? "暂无数据"
                    }
                  />
                </Card>
                <Card className="px-3.5 py-3">
                  <DonutGauge
                    label="探针在线 · Komari"
                    pct={komariNodes.length ? ratio(nodesUp, komariNodes.length) : null}
                    sub={
                      !komariOn
                        ? "未配置 · 点击右上「监控源设置」"
                        : komariNodes.length
                          ? `${nodesUp}/${komariNodes.length} 台在线`
                          : "暂无数据"
                    }
                  />
                </Card>
                <StatTile
                  icon={sentryOn && !issues.length ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                  label="未解决报错 · Sentry"
                  value={sentryOn ? issues.length : "—"}
                  tone={!sentryOn ? "idle" : issues.length ? "bad" : "ok"}
                  sub={sentryOn ? (issues.length ? "来自 Sentry" : "没有未解决的问题") : "Sentry 未配置"}
                />
              </div>

              {/* Active Alerts (Deduped) */}
              <Section
                title="正在发生的告警"
                hint={
                  (alertsResult?.data as { observedAt?: string } | undefined)?.observedAt
                    ? `观测于 ${formatTime((alertsResult!.data as { observedAt?: string }).observedAt!)}`
                    : "已按主机与服务去重"
                }
                right={
                  <div className="flex flex-wrap items-center gap-2">
                    {alertsResult?.data && (
                      <Tag className={alertsResult.data.alerts.length ? "border-warn/40 text-warn" : "border-ok/30 text-ok"}>
                        {alertsResult.data.alerts.length ? `${alertsResult.data.alerts.length} 条` : "正常"}
                      </Tag>
                    )}
                    <Btn
                      size="xs"
                      variant="outline"
                      loading={dispatching}
                      disabled={!feishuOn}
                      title={feishuOn ? "立刻检查一次告警并推送到飞书" : "请先在「设置 → 通知与飞书」开启飞书推送"}
                      onClick={() => void dispatchAlerts()}
                    >
                      立即检查并推送
                    </Btn>
                  </div>
                }
              >
                <Result result={alertsResult}>
                  {(a) =>
                    a.alerts.length ? (
                      <div className="space-y-1.5">
                        {a.alerts.map((n) => {
                          const deviceMatch = n.alertKey.startsWith("device:")
                            ? n.alertKey.slice("device:".length).split(":")[0]
                            : undefined;
                          return (
                            <div
                              key={n.alertKey}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn"
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-2">
                                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                                <span className="min-w-0 break-words">
                                  {n.alertKey.startsWith("job:") ? (
                                    <>
                                      <b className="font-medium">
                                        没按时运行 · {missedJobNames[n.alertKey.slice(4)] ?? n.alertKey.slice(4)}
                                      </b>{" "}
                                      — {renderFormattedServiceText(n.message)}
                                    </>
                                  ) : (
                                    renderFormattedServiceText(n.message)
                                  )}
                                </span>
                              </div>
                              {deviceMatch && onSelectDevice && (
                                <Btn
                                  size="xs"
                                  variant="outline"
                                  onClick={() => onSelectDevice(deviceMatch)}
                                >
                                  查看所属机器 ›
                                </Btn>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="flex items-center gap-2 text-xs text-ok">
                        <CheckCircle2 size={14} />
                        一切正常，没有正在发生的告警
                      </p>
                    )
                  }
                </Result>
              </Section>

              {/* 2-Column Grid: Uptime Kuma + Certs & Sentry */}
              <div className="grid gap-4 lg:grid-cols-2">
                <Section
                  title="网站与服务可用性"
                  hint="Uptime Kuma"
                  right={
                    kumaStatus !== "not_configured" && (
                      <Tag
                        className={
                          kumaStatus === "ok"
                            ? "border-ok/30 text-ok"
                            : kumaStatus === "unreachable"
                              ? "border-destructive/40 text-destructive"
                              : ""
                        }
                      >
                        {kumaLabel[kumaStatus]}
                      </Tag>
                    )
                  }
                >
                  {kumaStatus === "not_configured" ? (
                    <p className="text-xs text-muted-foreground">未配置 · 点击右上「监控源设置」填写 Uptime Kuma 地址</p>
                  ) : monitors.length === 0 ? (
                    <p className="text-xs text-muted-foreground">没有读到监控项</p>
                  ) : (
                    <>
                      <StatusStrip
                        label="服务状态"
                        items={monitors.map((n) => ({
                          key: n.id,
                          name: n.name,
                          tone: kumaTone(n.status),
                          state: kumaState(n.status),
                        }))}
                      />
                      <div className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
                        {monitors.map((n) => (
                          <p key={n.id} className="flex items-center gap-1.5">
                            <Dot c={toneBg[kumaTone(n.status)]} />
                            <span title={n.name} className="min-w-0 truncate">
                              {n.name}
                            </span>
                            <span className={cn("ml-auto shrink-0", toneText[kumaTone(n.status)])}>
                              {kumaState(n.status)}
                            </span>
                          </p>
                        ))}
                      </div>
                    </>
                  )}
                </Section>

                <div className="space-y-4">
                  <Section
                    title="证书与域名到期"
                    hint={
                      [watched ? `关注 ${watched} 个域名` : "", certObservedAt ? `观测于 ${formatTime(certObservedAt)}` : ""]
                        .filter(Boolean)
                        .join(" · ") || undefined
                    }
                    right={
                      <Action
                        done="检查完成"
                        run={async () => {
                          const next = await governanceClient(id).opsCertsCheck();
                          setCert(next);
                          setCertObservedAt(
                            (next as { observedAt?: string; checkedAt?: string }).observedAt ??
                              (next as { checkedAt?: string }).checkedAt ??
                              new Date().toISOString(),
                          );
                        }}
                      >
                        立即复查
                      </Action>
                    }
                  >
                    {!cert ? (
                      <p className="text-xs text-muted-foreground">
                        {configResult?.data && !watched
                          ? "还没有关注的域名，点右上「监控源设置」填写关注域名。"
                          : "点「立即复查」查看 HTTPS 证书与域名注册剩余天数。"}
                      </p>
                    ) : cert.results.length === 0 ? (
                      <p className="text-xs text-muted-foreground">还没有关注的域名，请在「监控源设置」填写。</p>
                    ) : (
                      <div className="space-y-3">
                        {cert.results.map((r) => (
                          <div key={r.domain} data-cert={r.domain} className="space-y-2 rounded-xl bg-secondary/55 p-3">
                            <p className="flex items-center gap-2 text-xs font-medium">
                              <ShieldCheck size={13} className="text-muted-foreground" />
                              {r.domain}
                            </p>
                            {r.error && <p className="text-xs text-warn">{r.error}</p>}
                            <CountdownBar
                              label="HTTPS 证书"
                              days={r.tls.daysRemaining}
                              at={r.tls.validTo ? maybeTime(r.tls.validTo) : undefined}
                              error={r.tls.error}
                              span={90}
                            />
                            <CountdownBar
                              label="域名注册"
                              days={r.registration.daysRemaining}
                              at={r.registration.expiresAt ? maybeTime(r.registration.expiresAt) : undefined}
                              error={r.registration.error}
                              span={365}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </Section>

                  <Section title="未解决的程序报错" hint="Sentry">
                    {!sentryOn ? (
                      <p className="text-xs text-muted-foreground">未配置 · 在「监控源设置」填入 Sentry 组织与令牌</p>
                    ) : issues.length === 0 ? (
                      <p className="text-xs text-ok">没有未解决的问题</p>
                    ) : (
                      <ul className="space-y-1 text-xs">
                        {issues.map((n) => (
                          <li key={n.id} className="flex gap-1.5">
                            <Dot c="bg-destructive" className="mt-1.5" />
                            <span className="min-w-0 break-words">{n.title}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Section>
                </div>
              </div>

              <KomariLink url={m.komari?.url} />
              {komariOn && komariNodes.length > 0 && (
                <Section title="Komari 节点水位总览" hint="实时探针快照">
                  <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {komariNodes.map((n) => (
                      <div key={n.uuid} className="space-y-2 rounded-xl bg-secondary/55 p-3">
                        <p className="flex items-center gap-2">
                          <strong title={n.name} className="min-w-0 truncate font-medium">
                            {n.name}
                          </strong>
                          <Tag
                            className={cn(
                              "ml-auto",
                              n.online ? "border-ok/30 text-ok" : n.online === false ? "border-destructive/30 text-destructive" : "",
                            )}
                          >
                            {n.online === null ? "未知" : n.online ? "在线" : "离线"}
                          </Tag>
                        </p>
                        {n.failureReason && <p className="break-words text-xs text-warn">{n.failureReason}</p>}
                        <p className="text-xs text-muted-foreground">采样时间：{n.sampledAt ? maybeTime(n.sampledAt) : "未测"}</p>
                        <LevelBar label="CPU" pct={n.cpu} />
                        <LevelBar
                          label="内存"
                          pct={n.ramUsed !== null && n.ramTotal ? (100 * n.ramUsed) / n.ramTotal : null}
                        />
                        <LevelBar label="磁盘" pct={n.diskPercent} />
                        <LevelBar label="流量额度" pct={n.trafficPercent} title={"累计流量 " + bytes(n.traffic)} />
                      </div>
                    ))}
                  </div>
                </Section>
              )}

              {/* Push History */}
              <Section title="飞书推送记录" hint="同一问题每天最多推一次，恢复时补发">
                <Result result={pushResult}>
                  {(p) =>
                    p.entries.length ? (
                      <ol className="space-y-1.5 border-l pl-3 text-xs">
                        {p.entries
                          .slice()
                          .reverse()
                          .map((n) => (
                            <li key={n.cursor} className="relative">
                              <span aria-hidden className="absolute -left-[16.5px] top-1.5 size-1.5 rounded-full bg-muted-foreground/60" />
                              <span className="text-muted-foreground">{formatTime(n.createdAt)}</span> ·{" "}
                              <span className="font-medium">{n.title}</span> · {n.body}
                            </li>
                          ))}
                      </ol>
                    ) : (
                      <p className="text-xs text-muted-foreground">还没有推送过</p>
                    )
                  }
                </Result>
              </Section>

              {(m.warnings ?? []).map((w, i) => (
                <AlertBanner key={i} variant="warning" compact>
                  {w}
                </AlertBanner>
              ))}
            </div>
          );
        }}
      </Result>

      <MonitorSettingsModal
        id={id}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        data={configResult?.data}
      />
    </div>
  );
}

export const Monitors = MonitorsAndAlerts;
export const Alerts = MonitorsAndAlerts;
