import { deduplicateSchedules, humanizeScheduleStatus, scheduleSourceLabels } from "../../widgets/opsHumanize";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Bot, Pencil, RotateCw, ScrollText, Terminal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { FleetDeviceDetail, OpsKomariNodeItem, OpsKomariResponse, OpsRemoteMachine, ScheduleRecord, UnifiedScheduleEntry } from "../../../shared/protocol";
import type { RemoteKernelClient } from "../../../shared/remoteClient";
import { errorLabel, governanceClient, statusLabel, useNodeRead, useWorkbench, WorkbenchInputError, type NodeView } from "../../store/workbenchStore";
import { AlertBanner, Btn, Dot, SideDrawer, Tag, cn, useConfirm } from "../../ui";
import { ServiceDiagnosis } from "./ServiceDiagnosis";
import { freshnessAt } from "./FleetScanStatus";
import { toneBorder, toneText, type Tone } from "./OpsCharts";
import { OpsProbeMetrics } from "./OpsProbeMetrics";
import { OpsSocketLatency } from "./OpsSocketLatency";
import {
  deviceWork, KomariLink, Pill,
  formatTransport,
  isGavelRequiredError,
  safeGovernanceClient,
  serverTone,
  stripMarkdownText,
  time,
  type OpenServiceLogFn,
  type ServiceLogKind,
} from "./opsShared";

const SERVICE_TARGET_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/;
const UNIT_SUFFIX_RE = /\.(?:service|timer|socket|target|plist)$/i;

/** Parse a raw scanned service line into a protocol-safe target token and log source kind. */
export function parseServiceEntry(
  deviceId: string,
  group: string,
  rawSvc: string,
): { target: string | null; kind: ServiceLogKind } {
  const cleaned = rawSvc.trim().replace(/^[●*\-|`_\s]+/, "");
  const firstToken = (cleaned.split(/\s+/)[0] ?? "").replace(/[`*_|,:;()（）]+$/g, "");
  const firstCandidate = SERVICE_TARGET_RE.test(firstToken) ? firstToken : null;
  const backtickUnit = /`([a-zA-Z0-9_][a-zA-Z0-9_.@-]*\.(?:service|timer|socket|target|plist))`/i.exec(rawSvc)?.[1];
  const target =
    backtickUnit && SERVICE_TARGET_RE.test(backtickUnit) && !(firstCandidate && UNIT_SUFFIX_RE.test(firstCandidate))
      ? backtickUnit
      : firstCandidate;

  let kind: ServiceLogKind;
  if (deviceId === "mac") {
    kind = "launchd";
  } else if (
    /docker|容器/i.test(group) ||
    /docker/i.test(rawSvc) ||
    (target !== null && !/\.(?:service|timer|socket|target)$/i.test(target) && /\s+\S+:\S+/.test(rawSvc))
  ) {
    kind = "docker";
  } else if (/用户服务|systemd-user|--user/i.test(group) || /--user/i.test(rawSvc)) {
    kind = "systemd-user";
  } else {
    kind = "systemd-system";
  }
  return { target, kind };
}

/** Render inline Markdown (`code`, **bold**, links, table pipes) safely as React nodes with zero raw backticks. */
export function renderFormattedServiceText(raw: string): ReactNode {
  const normalized = raw
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*•●]+\s+)/, "")
    .replace(/^\s*\|+/, "")
    .replace(/\|+\s*$/, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!normalized) return null;

  const nodes: ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(normalized)) !== null) {
    if (match.index > lastIdx) {
      const plain = normalized.slice(lastIdx, match.index).replace(/`/g, "");
      if (plain) nodes.push(plain);
    }
    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] font-medium text-foreground"
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      nodes.push(
        <strong key={key++} className="font-semibold text-foreground">
          {match[2].replace(/`/g, "")}
        </strong>,
      );
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < normalized.length) {
    const tail = normalized.slice(lastIdx).replace(/`/g, "");
    if (tail) nodes.push(tail);
  }
  return nodes;
}

const transportMeta: Record<NonNullable<FleetDeviceDetail["transport"]>, { label: string; tone?: Tone }> = {
  local: { label: "本机" },
  direct: { label: "直连" },
  tailscale: { label: "Tailscale 回退", tone: "warn" },
};

export function ScanProvenance({
  device: d,
}: {
  device: Pick<FleetDeviceDetail, "transport" | "host" | "portCollector" | "cronStatus">;
}) {
  const t = d.transport ? transportMeta[d.transport] : undefined;
  const hasPort = d.portCollector === "ss" || d.portCollector === "lsof";
  const showCron = d.cronStatus === "empty" || d.cronStatus === "error";
  const showHost = !!d.host && d.transport !== "tailscale" && d.transport !== "local";
  if (!t && !hasPort && !showCron && !showHost) return null;
  return (
    <>
      {t && (
        <Pill tone={t.tone} title={d.host ? `主机：${d.host}` : undefined}>
          {t.label}
          {d.transport === "tailscale" && d.host ? ` · ${d.host}` : ""}
        </Pill>
      )}
      {showHost && <Pill title="扫描目标主机">{d.host}</Pill>}
      {hasPort && (
        <Pill title={`端口采集方式（${d.portCollector}）`}>
          {d.portCollector === "ss" ? "端口已探测 (Linux)" : "端口已探测 (macOS)"}
        </Pill>
      )}
      {d.cronStatus === "empty" && <Pill title="Crontab 状态">Crontab 为空</Pill>}
      {d.cronStatus === "error" && <Pill tone="bad" title="Crontab 读取失败">Crontab 读取失败</Pill>}
    </>
  );
}

interface InlineLogState {
  loading: boolean;
  lines?: string[];
  error?: string;
  transport?: string;
}

export function OpsDeviceDrawer({
  id,
  device,
  fleetDeviceId,
  komariNode,
  probeRead,
  komariUrl,
  synNode,
  remoteMachine,
  onEditRemoteMachine,
  schedules,
  scheduleError,
  platformLabel,
  close,
  now,
  onOpenServiceLog,
  onActionDone,
}: {
  id: string;
  device?: string;
  fleetDeviceId?: string | null;
  komariNode?: OpsKomariNodeItem;
  probeRead?: { data?: OpsKomariResponse; error?: string };
  komariUrl?: string | null;
  synNode?: NodeView;
  remoteMachine?: OpsRemoteMachine;
  onEditRemoteMachine?: (machine: OpsRemoteMachine) => void;
  schedules?: readonly UnifiedScheduleEntry[];
  scheduleError?: string;
  platformLabel?: string;
  close: () => void;
  now: number;
  onOpenServiceLog: OpenServiceLogFn;
  onActionDone?: () => void;
}) {
  // When fleetDeviceId is omitted (undefined), fall back to device for standalone callers; null explicitly disables Fleet lookup (e.g., pure Komari/unmatched Syn node).
  const effectiveFleetDeviceId = fleetDeviceId === undefined ? device : fleetDeviceId ?? undefined;
  const opsVersion = useWorkbench((s) => s.opsVersion);
  const detailKey = id && effectiveFleetDeviceId ? `${id}::${effectiveFleetDeviceId}` : "";
  const detail = useNodeRead(
    detailKey,
    opsVersion,
    useCallback(
      async (signal: AbortSignal) => {
        const expectedId = effectiveFleetDeviceId!;
        const data = await governanceClient(id).opsDeviceDetail(expectedId);
        if (signal.aborted) {
          throw new DOMException("已切换设备", "AbortError");
        }
        if (!data || data.id !== expectedId) {
          throw new WorkbenchInputError("返回设备与当前选中设备不匹配");
        }
        return data;
      },
      [id, effectiveFleetDeviceId],
    ),
  );
  const [expandedLogs, setExpandedLogs] = useState<Record<string, InlineLogState>>({});
  const [busySvc, setBusySvc] = useState<string | null>(null);
  const [diagnosing, setDiagnosing] = useState<Record<string, boolean>>({});
  const [removingServer, setRemovingServer] = useState(false);
  const [confirmUi, askConfirm] = useConfirm();

  useEffect(() => {
    setExpandedLogs({});
    setDiagnosing({});
  }, [id, device, effectiveFleetDeviceId]);

  const d =
    effectiveFleetDeviceId &&
    detail?.key === detailKey &&
    detail.data &&
    detail.data.id === effectiveFleetDeviceId
      ? detail.data
      : undefined;
  const actionDeviceId = effectiveFleetDeviceId ?? d?.id ?? "";
  const title = stripMarkdownText(d?.name ?? komariNode?.name ?? synNode?.config.label ?? (device || "机器详情")) || "机器详情";
  const scheduleIds = new Set(
    [
      device,
      effectiveFleetDeviceId,
      d?.id,
      d?.name,
      d?.host,
      synNode?.config.nodeId,
      synNode?.config.label,
      synNode?.snapshot?.machine.machineId,
      synNode?.snapshot?.machine.hostname,
      synNode?.snapshot?.machine.displayName,
    ]
      .map((value) => value?.trim().toLocaleLowerCase())
      .filter((value): value is string => Boolean(value)),
  );
  if (synNode) scheduleIds.add("local");
  if (synNode?.snapshot?.machine.osKind === "wsl") scheduleIds.add("windows-tasks");
  const deviceSchedules = deduplicateSchedules((schedules ?? []).filter((entry) =>
    !(entry.source === "syn" && synNode?.snapshot) && scheduleIds.has(entry.machine.trim().toLowerCase())));
  const threadRows = deviceWork(synNode);
  const backgroundRows = threadRows.filter(({ thread, wait, status }) =>
    status === "background_waiting" || thread.backgroundWaiting || wait?.waiting || wait?.tasks.length);
  const scheduleState = (schedule: ScheduleRecord) => {
    const thread = threadRows.find((row) => row.thread.threadId === schedule.lastThreadId);
    if (thread?.status === "waiting_approval") return "待确认";
    if (thread?.status === "running") return "运行中";
    if (thread?.status === "background_waiting") return "等后台";
    const job = schedules?.find((entry) => entry.source === "syn" && entry.id === schedule.scheduleId);
    return humanizeScheduleStatus(job?.lastStatus ?? schedule.lastOutcome, schedule.enabled, "syn")?.label ?? "已启用";
  };

  async function toggleServiceLog(
    hostId: string,
    target: string,
    kind: ServiceLogKind,
    logKey: string,
  ) {
    if (expandedLogs[logKey]) {
      setExpandedLogs((prev) => {
        const next = { ...prev };
        delete next[logKey];
        return next;
      });
      return;
    }
    const owner = synNode?.config.nodeId ?? id;
    const local = synNode?.snapshot?.machine ?? useWorkbench.getState().nodes[owner]?.snapshot?.machine;
    if (hostId === "mac" && local?.osKind !== "mac") {
      toast.error("未连接该 Mac 的主控节点，无法读取 launchd 日志");
      return;
    }
    const api = safeGovernanceClient(owner);
    if (!api || typeof api.opsServiceLogs !== "function") {
      toast.error("当前节点连接暂不支持实时日志");
      return;
    }
    setExpandedLogs((prev) => ({ ...prev, [logKey]: { loading: true } }));
    try {
      const res = await api.opsServiceLogs({
        source: hostId === "mac" ? "launchd" : kind,
        host: synNode || hostId === "mac" || d?.transport === "local" ? undefined : hostId,
        target,
        lines: 80,
      });
      setExpandedLogs((prev) => ({
        ...prev,
        [logKey]: { loading: false, lines: res.lines, transport: res.transport },
      }));
    } catch (err) {
      setExpandedLogs((prev) => ({
        ...prev,
        [logKey]: { loading: false, error: errorLabel(err) },
      }));
    }
  }

  async function restartService(hostId: string, target: string, kind: ServiceLogKind, svcKey: string) {
    const api = safeGovernanceClient(id);
    if (!api || typeof api.opsServiceAction !== "function") {
      toast.error("当前节点连接暂不支持服务动作");
      return;
    }
    const key = `restart:${svcKey}`;
    setBusySvc(key);
    try {
      const res = await api.opsServiceAction({
        host: hostId,
        source: kind,
        target,
        action: "restart",
      });
      if (res.ok) {
        toast.success(`${target} 已重启（${formatTransport(res.transport)}）`);
      } else {
        toast.warning(res.summary || `${target} 重启返回异常`);
      }
      if (onActionDone) onActionDone();
      else useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
    } catch (err) {
      if (isGavelRequiredError(err)) {
        toast.info("已生成落槌确认单，请在确认弹窗中核准后继续");
      } else {
        toast.error(errorLabel(err));
      }
    } finally {
      setBusySvc(null);
    }
  }

  const allServices = d
    ? Object.entries(d.services ?? {}).flatMap(([group, items]) =>
        items.map((svc) => ({ group, svc })),
      )
    : [];

  return (
    <SideDrawer open={!!device} onClose={close} title={title}>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-sm" data-testid="ops-device-drawer">
        {/* Syn node summary if matched */}
        {synNode && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-background/50 px-3 py-2 text-xs">
            <Dot c={synNode.status === "online" ? "bg-ok" : "bg-warn"} />
            <span className="font-medium">Syn 节点 · {statusLabel[synNode.status]}</span>
            {platformLabel && <Tag>{platformLabel}</Tag>}
            {synNode.snapshot?.version && <Tag>v{synNode.snapshot.version}</Tag>}
            {synNode.snapshot?.machine.hostname && (
              <span className="font-mono text-muted-foreground">{synNode.snapshot.machine.hostname}</span>
            )}
          </div>
        )}
        {!synNode && platformLabel && <Tag>{platformLabel}</Tag>}

        {remoteMachine && (
          <div
            data-testid="drawer-remote-machine-meta"
            className="flex flex-wrap items-start justify-between gap-2 rounded-lg border bg-background/50 px-3 py-2.5 text-xs"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground">已登记服务器</span>
                {remoteMachine.host && (
                  <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-secondary-foreground">
                    {remoteMachine.host}
                  </code>
                )}
              </div>
              {remoteMachine.note && (
                <p className="break-words text-muted-foreground">{remoteMachine.note}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onEditRemoteMachine && (
                <Btn size="xs" variant="outline" onClick={() => onEditRemoteMachine(remoteMachine)}>
                  <Pencil size={11} aria-hidden />
                  编辑
                </Btn>
              )}
              <Btn
                size="xs"
                variant="ghost"
                loading={removingServer}
                onClick={async () => {
                  const ok = await askConfirm({
                    title: `移除服务器「${remoteMachine.name ?? remoteMachine.id}」？`,
                    consequence: "仅从 Syn 设备页配置移除，不会连接或改动远程服务器本身。",
                    confirmLabel: "移除",
                    tone: "danger",
                  });
                  if (!ok) return;
                  setRemovingServer(true);
                  try {
                    await governanceClient(id).opsRemoteMachineDelete(remoteMachine.id);
                    toast.success(`已移除服务器「${remoteMachine.name ?? remoteMachine.id}」`);
                    if (onActionDone) onActionDone();
                    else useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
                    close();
                  } catch (err) {
                    toast.error(errorLabel(err));
                  } finally {
                    setRemovingServer(false);
                  }
                }}
              >
                <Trash2 size={11} aria-hidden />
                移除
              </Btn>
            </div>
          </div>
        )}
        {confirmUi}

        {synNode && <OpsSocketLatency nodeId={synNode.config.nodeId} peer={synNode.config.label} />}
        <div data-testid="drawer-komari-stats"><OpsProbeMetrics node={komariNode} read={probeRead} /></div>
        <KomariLink url={komariUrl} />

        {/* FleetDeviceDetail */}
        {!effectiveFleetDeviceId && (
          <AlertBanner variant="info" compact data-testid="drawer-no-fleet-notice">
            该主机暂未接入巡检服务列表，当前仅展示实时探针或节点状态。
          </AlertBanner>
        )}

        {effectiveFleetDeviceId && !detail && (
          <p role="status" data-testid="drawer-detail-loading" className="text-xs text-muted-foreground">
            正在读取该机器的巡检详情…
          </p>
        )}

        {effectiveFleetDeviceId && detail?.error && !d && (
          <AlertBanner variant="warning" compact>
            未读取到该机器的巡检详情：{detail.error}
          </AlertBanner>
        )}

        {synNode && (synNode.status !== "online" || synNode.snapshot?.stale) && <AlertBanner variant="warning" compact>以下工作来自上次快照，当前状态未确认。</AlertBanner>}
        <section className="space-y-2" data-testid="drawer-device-threads">
          <h3 className="text-xs font-semibold">对话状态 · {threadRows.length}</h3>
          {!synNode ? (
            <p className="text-xs text-muted-foreground">未匹配到 Syn 节点，当前没有该设备的对话快照。</p>
          ) : !synNode.snapshot ? (
            <p className="text-xs text-muted-foreground">Syn 快照尚未提供对话信息。</p>
          ) : threadRows.length === 0 ? (
            <p className="text-xs text-muted-foreground">当前没有运行中、待确认或排队中的对话。</p>
          ) : (
            <div className="space-y-1.5">
              {threadRows.map(({ thread, status }) => {
                const state = status === "waiting_approval" ? "待确认" : status === "running" ? "运行中" : thread.queuedCount > 0 ? "排队中" : "后台等待";
                return (
                  <div key={thread.threadId} className="rounded-lg border bg-background/50 p-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 flex-1 break-words text-xs font-medium">{thread.title || "未命名对话"}</span>
                      <Tag className={state === "待确认" ? "border-warn/40 bg-warn/10 text-warn" : state === "运行中" ? "border-ok/40 bg-ok/10 text-ok" : ""}>{state}</Tag>
                    </div>

                    <p className="text-[10px] text-muted-foreground">
                      最近活动：{time(thread.lastActivityAt)}{thread.queuedCount > 0 ? ` · 排队 ${thread.queuedCount} 项` : ""}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="space-y-2" data-testid="drawer-background-work">
          <h3 className="text-xs font-semibold">后台工作 · {backgroundRows.length}</h3>
          {!synNode?.snapshot ? (
            <p className="text-xs text-muted-foreground">当前没有可用快照，后台工作详情未提供。</p>
          ) : backgroundRows.length === 0 ? (
            <p className="text-xs text-muted-foreground">快照中没有运行或等待中的后台任务。</p>
          ) : (
            <div className="space-y-1.5">
              {backgroundRows.map(({ thread, wait, status }) => (
                <div key={thread.threadId} className="rounded-lg border bg-background/50 p-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 flex-1 break-words text-xs font-medium">{thread.title}</span>
                    <Tag className={status === "waiting_approval" ? "border-warn/40 bg-warn/10 text-warn" : "border-ok/40 bg-ok/10 text-ok"}>
                      {status === "waiting_approval" ? "待确认" : "运行 / 等待"}
                    </Tag>
                  </div>
                  {wait?.tasks.length ? (
                    <ul className="mt-1 space-y-1">
                      {wait.tasks.map((task) => (
                        <li key={task.id} className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="min-w-0 max-w-full truncate" title={task.label}>{task.label}</span><Tag>{task.kind}</Tag>
                          {task.startedAt && <span className="shrink-0 text-muted-foreground">开始于 {time(task.startedAt)}</span>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 truncate text-[11px] text-muted-foreground" title={wait?.primaryLabel || undefined}>{wait?.primaryLabel || "任务名称未提供"} · {wait?.count ?? 0} 项</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-2" data-testid="drawer-device-schedules">
          <h3 className="text-xs font-semibold">定时工作</h3>
          {scheduleError && <AlertBanner variant="warning" compact>主机定时任务读取失败：{scheduleError}</AlertBanner>}
          {!scheduleError && schedules === undefined && <p className="text-xs text-muted-foreground">正在读取主机定时任务…</p>}
          {synNode?.snapshot?.schedules.map((schedule) => (
            <div key={schedule.scheduleId} className="rounded-lg border bg-background/50 p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="min-w-0 flex-1 break-words text-xs font-medium">{schedule.name}</span>
                <Tag>{scheduleState(schedule)}</Tag>
                <Tag>Syn 计划</Tag>
              </div>
              <p className="text-[11px] text-muted-foreground">计划：{schedule.cronText || schedule.cron || "未提供"} · 最近运行：{schedule.lastRunAt ? time(schedule.lastRunAt) : "暂无记录"}</p>
            </div>
          ))}
          {deviceSchedules.length > 0 && <details className="space-y-2" open={deviceSchedules.length <= 3}>
            <summary className="cursor-pointer text-xs">系统定时工作 · {deviceSchedules.length} 项{deviceSchedules.some((row) => row.failed) ? " · 有失败" : ""}</summary>
          {deviceSchedules.map((entry) => (
            <div key={`${entry.source}:${entry.id}`} className="rounded-lg border bg-background/50 p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="min-w-0 flex-1 break-words text-xs font-medium">{entry.name}</span>
                <Tag>{entry.failed ? "失败" : humanizeScheduleStatus(entry.lastStatus, entry.enabled, entry.source)?.label ?? "状态未提供"}</Tag>
                <Tag>{entry.source === "windows-task" ? "Windows 宿主计划" : scheduleSourceLabels[entry.source]}</Tag>
              </div>
              <p className="text-[11px] text-muted-foreground">计划：{entry.schedule || "未提供"} · 下次运行：{entry.nextRunAt ? time(entry.nextRunAt) : "未提供"}</p>
              <p className="text-[11px] text-muted-foreground">最近运行：{entry.lastRunAt ? time(entry.lastRunAt) : "暂无记录"}</p>
            </div>
          ))}
          </details>}
          {schedules && !scheduleError && deviceSchedules.length === 0 && !synNode?.snapshot?.schedules.length && (
            <p className="text-xs text-muted-foreground">已读取数据，未找到与此设备精确匹配的定时工作。</p>
          )}
          {synNode?.snapshot && !synNode.snapshot.schedules.length && schedules === undefined && !scheduleError && (
            <p className="text-[11px] text-muted-foreground">Syn 计划任务快照为空。</p>
          )}
        </section>

        {d && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {d.scannedAt ? (
                <>
                  <Tag className={cn(toneText[serverTone(d, now)], toneBorder[serverTone(d, now)])}>
                    {freshnessAt(d.scannedAt, now)}
                  </Tag>
                  <span>扫描于 {time(d.scannedAt)}</span>
                </>
              ) : (
                <span>还没扫描过，点「立即扫描」获取</span>
              )}
              <Tag className="ml-auto">
                {{ kb_summary: "来自知识库摘要", raw_scan: "来自原始扫描", running_doc: "来自运行清单" }[d.source]}
              </Tag>
            </div>

            {(d.transport || d.host || d.portCollector === "ss" || d.portCollector === "lsof" || d.cronStatus === "empty" || d.cronStatus === "error") && (
              <div className="flex flex-wrap gap-1.5">
                <ScanProvenance device={d} />
              </div>
            )}

            {d.issues.length > 0 && (
              <AlertBanner variant="warning" compact>
                <div className="space-y-1">
                  {d.issues.map((issue) => (
                    <p key={issue} className="flex items-start gap-1.5">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      <span className="min-w-0 break-words">{renderFormattedServiceText(issue)}</span>
                    </p>
                  ))}
                </div>
              </AlertBanner>
            )}

            {/* Running services with inline real-time log, restart, AI troubleshoot */}
            <section className="space-y-2.5" data-testid="drawer-services-list">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-foreground">
                  托管运行服务（{allServices.length} 项）
                </h3>
              </div>

              {allServices.length === 0 ? (
                <p className="text-xs text-muted-foreground">没有发现运行中的服务</p>
              ) : (
                <div className="space-y-2">
                  {allServices.map(({ group, svc }) => {
                    const { target, kind } = parseServiceEntry(actionDeviceId, group, svc);
                    const logKey = `${id}:${actionDeviceId}:${group}:${svc}`;
                    const logState = expandedLogs[logKey];
                    const restartBusy = busySvc === `restart:${logKey}`;
                    const invalidTitle = target ? undefined : "非标准服务标识行，无法直接操作";
                    return (
                      <div
                        key={`${group}:${svc}`}
                        data-drawer-service={target ?? svc}
                        className="space-y-2 rounded-xl border bg-background/50 p-3"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {SERVICE_TARGET_RE.test(svc.trim()) ? (
                                <span className="font-mono text-xs font-semibold text-foreground">{svc.trim()}</span>
                              ) : (
                                <span className="min-w-0 break-words text-xs leading-relaxed text-foreground">
                                  {renderFormattedServiceText(svc)}
                                </span>
                              )}
                              <Tag>{stripMarkdownText(group) || group}</Tag>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Btn
                              size="xs"
                              variant="outline"
                              loading={logState?.loading}
                              disabled={!target}
                              title={invalidTitle}
                              onClick={() => target && void toggleServiceLog(actionDeviceId, target, kind, logKey)}
                            >
                              <ScrollText size={11} aria-hidden />
                              {logState ? "收起实时日志" : "实时日志"}
                            </Btn>
                            <Btn
                              size="xs"
                              variant="outline"
                              loading={restartBusy}
                              disabled={busySvc !== null || !target}
                              title={invalidTitle}
                              onClick={() => target && void restartService(actionDeviceId, target, kind, logKey)}
                            >
                              <RotateCw size={11} aria-hidden />
                              重启
                            </Btn>
                            <Btn
                              size="xs"
                              variant="ghost"
                              disabled={!target}
                              title={invalidTitle}
                              aria-expanded={Boolean(diagnosing[logKey])}
                              onClick={() => setDiagnosing((prev) => ({ ...prev, [logKey]: !prev[logKey] }))}
                            >
                              <Bot size={11} aria-hidden />
                              AI 排查
                            </Btn>
                            <Btn
                              size="xs"
                              variant="ghost"
                              disabled={!target}
                              title={invalidTitle ?? "在备份与维护完整日志阅读器中查看"}
                              onClick={() => {
                                if (!target) return;
                                close();
                                onOpenServiceLog({
                                  host: actionDeviceId,
                                  kind,
                                  target,
                                });
                              }}
                            >
                              <Terminal size={11} aria-hidden />
                              完整日志
                            </Btn>
                          </div>
                        </div>

                        {logState && !logState.loading && (
                          <div className="space-y-1">
                            {logState.error ? (
                              <AlertBanner variant="error" compact>
                                日志读取失败：{logState.error}
                              </AlertBanner>
                            ) : (
                              <pre
                                data-testid={`drawer-service-log-${target ?? svc}`}
                                className="whitespace-pre-wrap break-all rounded-lg bg-zinc-950 p-2.5 font-mono text-[11px] leading-relaxed text-zinc-100"
                              >
                                {logState.lines?.join("\n") || "（暂无日志输出）"}
                              </pre>
                            )}
                          </div>
                        )}

                        {target && diagnosing[logKey] && (
                          <ServiceDiagnosis
                            key={logKey}
                            nodeId={id}
                            host={actionDeviceId}
                            source={kind}
                            target={target}
                            dismiss={() => setDiagnosing((prev) => ({ ...prev, [logKey]: false }))}
                            close={close}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Scan diff */}
            <section className="space-y-1.5">
              <h3 className="text-xs font-medium text-muted-foreground">
                {d.diff.prevScanDate ? `与 ${d.diff.prevScanDate} 的扫描对比` : "首次扫描，暂无可比基线"}
              </h3>
              {d.diff.prevScanDate &&
                (d.diff.added.length + d.diff.removed.length === 0 ? (
                  <p className="text-xs text-muted-foreground">没有变化</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {d.diff.added.map((s) => (
                      <Pill key={"+" + s} tone="ok" title="这次扫描新出现">
                        + {s}
                      </Pill>
                    ))}
                    {d.diff.removed.map((s) => (
                      <Pill key={"-" + s} tone="bad" title="这次扫描不见了">
                        − {s}
                      </Pill>
                    ))}
                  </div>
                ))}
            </section>

            {/* Unclaimed ports */}
            <section className="space-y-1.5">
              <h3 className="text-xs font-medium text-muted-foreground" title="有程序在监听，但不属于任何已知项目的端口">
                无主端口
              </h3>
              {d.unclaimedPorts.length === 0 ? (
                <p className="text-xs text-muted-foreground">无</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {d.unclaimedPorts.map((p) => (
                    <Pill key={p} tone="warn">
                      {p}
                    </Pill>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </SideDrawer>
  );
}
