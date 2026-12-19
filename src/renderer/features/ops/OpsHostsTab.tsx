import { useCallback, useMemo } from "react";
import { ChevronRight, Laptop, Plus, Server } from "lucide-react";
import type { FleetDeviceDetail, OpsKomariNodeItem, OpsKomariResponse, OpsRemoteMachine } from "../../../shared/protocol";
import type { RemoteKernelClient } from "../../../shared/remoteClient";
import { statusColor, statusLabel, useWorkbench } from "../../store/workbenchStore";

import { useClock } from "../../widgets/GavelModal";
import { NodeProbeDetails } from "../../widgets/NodeProbeDetails";
import { Btn, Card, Dot, EmptyState, Tag, cn } from "../../ui";
import { freshnessAt, freshnessLabel, MissedJobs, scanAge } from "./FleetScanStatus";
import { OpsComputePanels } from "./OpsComputePanels";
import { OpsDeviceDrawer } from "./OpsDeviceDrawer";
import { OpsProbeMetrics } from "./OpsProbeMetrics";
import { OpsSocketLatency } from "./OpsSocketLatency";
import {
  devicePlatformLabel, deviceWork,
  assignProbes,
  findFleetDeviceForSynNode,
  isSynDesktopDevice,
  isWindowsHostProbe,
  readDevices,
  readKomari,
  readRemoteMachines,
  readSchedules,
  serverTone,
  stripMarkdownText,
  summarizeDeviceServices,
  useProbeRead,
  time,
  useRead,
  type OpenServiceLogFn,
  type Panel,
} from "./opsShared";

const serviceCount = (d: Pick<FleetDeviceDetail, "services">) =>
  Object.values(d.services ?? {}).reduce((n, list) => n + list.length, 0);

function ServiceBadges({ labels, fallback }: { labels: string[]; fallback: string }) {
  if (!labels.length) return <span className="min-w-0 truncate text-[11px] text-muted-foreground">{fallback}</span>;
  return (
    <span className="flex min-w-0 items-center gap-1 overflow-hidden" aria-label="运行服务">
      {labels.map((label) => (
        <span
          key={label}
          data-service-badge={label}
          className="min-w-0 max-w-32 truncate rounded bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-secondary-foreground"
          title={label}
        >
          {label}
        </span>
      ))}
    </span>
  );
}

type ProbeRead = { data?: OpsKomariResponse; error?: string } | undefined;


function SynMachineCards({
  fleetNodeId,
  fleetDevices,
  probeMatches,
  probeRead,
  onSelect,
  edit,
  upgrade,
}: {
  fleetNodeId: string;
  fleetDevices: readonly FleetDeviceDetail[];
  probeMatches: ReadonlyMap<string, OpsKomariNodeItem>;
  probeRead: ProbeRead;
  onSelect: (nodeId: string) => void;
  edit: (nodeId: string) => void;
  upgrade: (nodeId: string) => void;
}) {
  const nodes = Object.values(useWorkbench((s) => s.nodes)).sort(
    (a, b) => Number(b.config.isLocal) - Number(a.config.isLocal) || Number(b.status === "online") - Number(a.status === "online"),
  );
  if (!nodes.length) {
    return (
      <EmptyState
        icon={<Server size={22} />}
        title="还没有连接机器"
        hint="点右上角「添加机器」，填入那台电脑上 Syn 显示的连接地址和口令。"
        className="py-6"
      />
    );
  }
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {nodes.map((n) => {
        const online = n.status === "online";
        const version = n.observedVersion ?? n.snapshot?.version;
        const activeThreads = deviceWork(n);
        const running = activeThreads.filter((thread) => thread.status === "running").length;
        const awaiting = activeThreads.filter((thread) => thread.status === "waiting_approval").length;
        const matchedDevice = findFleetDeviceForSynNode(n, fleetDevices, fleetNodeId);
        const komariMatch = probeMatches.get(n.config.nodeId);
        const platform = devicePlatformLabel(matchedDevice?.id, n.snapshot?.machine.osKind, n.snapshot?.machine.wslDistro);
        const svcTotal = matchedDevice ? serviceCount(matchedDevice) : 0;
        const svcHighlights = matchedDevice ? summarizeDeviceServices(matchedDevice.services, 2) : [];
        const issueCount = matchedDevice?.scannedAt ? matchedDevice.issues.length : 0;

        return (
          <Card
            key={n.config.nodeId}
            data-syn-machine={n.config.nodeId}
            role="button"
            tabIndex={0}
            onClick={() => onSelect(n.config.nodeId)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(n.config.nodeId);
              }
            }}
            className={cn(
              "flex cursor-pointer flex-col gap-2.5 p-3.5 text-left transition-shadow hover:shadow-md",
              !online && "ring-1 ring-warn/45",
              online && issueCount > 0 && "ring-1 ring-warn/40",
            )}
          >
            <div className="flex items-start gap-2.5">
              <div className="grid size-8 shrink-0 place-items-center rounded-lg border bg-secondary/70 text-foreground">
                <Laptop size={15} aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                  <Dot c={statusColor[n.status]} />
                  <span title={n.config.label} className="truncate">
                    {n.config.label}
                  </span>
                  {n.config.isLocal && <Tag>本机</Tag>}
                  {platform && <Tag>{platform}</Tag>}
                  {issueCount > 0 && (
                    <Tag className="ml-auto border-warn/40 bg-warn/10 text-warn">{issueCount} 个异常</Tag>
                  )}
                </div>
                <p
                  title={`${statusLabel[n.status]}${n.snapshot?.machine.hostname ? " · " + n.snapshot.machine.hostname : ""}`}
                  className="truncate text-xs text-muted-foreground"
                >
                  {statusLabel[n.status]}
                  {n.snapshot?.machine.hostname ? " · " + n.snapshot.machine.hostname : ""}
                  {version ? ` · Syn v${version}` : ""}

                </p>
              </div>
            </div>

            <OpsSocketLatency nodeId={n.config.nodeId} peer={n.config.label} compact />
            {n.snapshot?.machine.osKind === "wsl" && (
              <span className="text-[11px] text-muted-foreground">
                {isWindowsHostProbe(komariMatch)
                  ? "探针读数来自 Windows 宿主整机，Syn 对话运行于 WSL 环境"
                  : "仅 WSL 环境，不代表 Windows 宿主整机"}
              </span>
            )}
            <OpsProbeMetrics node={komariMatch} read={probeRead} compact />
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">

              <span>{online ? <>运行中对话<strong>{running}</strong> · 待确认 {awaiting}</> : "节点离线，状态未刷新"}</span>
            </div>

            {!online && <NodeProbeDetails probe={n.probe} />}

            <div className="mt-auto flex items-center justify-between gap-2 border-t pt-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {svcTotal > 0 && <Tag className="shrink-0">{svcTotal} 个服务</Tag>}
                <ServiceBadges labels={svcHighlights} fallback="点击卡片查看运行服务与日志" />
              </div>
              <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                <Btn
                  size="xs"
                  variant="outline"
                  disabled={!online}
                  onClick={() => upgrade(n.config.nodeId)}
                >
                  版本升级
                </Btn>
                <Btn
                  size="xs"
                  variant="ghost"
                  onClick={() => edit(n.config.nodeId)}
                >
                  编辑连接
                </Btn>
              </div>
            </div>
          </Card>
        );
      })}
    </div>
  );
}

interface VpsCardRow {
  id: string;
  name: string;
  device?: FleetDeviceDetail;
  komari?: OpsKomariNodeItem;
}

export function Hosts({
  id,
  device,
  choose,
  editMachine,
  upgradeMachine,
  addServer,
  editServer,
  onOpenServiceLog,
  onActionDone,
}: Panel & {
  device?: string;
  choose: (v?: string) => void;
  editMachine: (nodeId: string) => void;
  upgradeMachine: (nodeId: string) => void;
  addServer?: () => void;
  editServer?: (machine: OpsRemoteMachine) => void;
  onOpenServiceLog: OpenServiceLogFn;
  onActionDone?: () => void;
}) {
  const devices = useRead(id, readDevices);
  const remoteMachinesRead = useRead(id, readRemoteMachines);
  const now = useClock(true, 60_000);
  const { sample, result: komariRead } = useProbeRead(
    id,
    useCallback((api: RemoteKernelClient) => readKomari(api, false), []),
  );

  const nodes = Object.values(useWorkbench((s) => s.nodes));
  const close = useCallback(() => choose(undefined), [choose]);

  const komariNodes = komariRead?.data?.nodes ?? [];
  const allFleetDevices = useMemo(
    () => (devices?.data?.devices ?? []).filter((dev) => dev.id !== "windows-tasks"),
    [devices?.data?.devices],
  );
  const missedJobsCount = devices?.data?.missedJobs.length ?? 0;

  const probeMatches = assignProbes(nodes, allFleetDevices, id, komariNodes);
  const vpsCards = useMemo<VpsCardRow[]>(() => {
    const rows: VpsCardRow[] = [];
    const claimed = new Set(probeMatches.values());
    const reserved = new Set([...nodes.map((n) => n.config.nodeId), ...allFleetDevices.map((d) => d.id)]);
    for (const dev of allFleetDevices) {
      if (isSynDesktopDevice(dev, nodes, allFleetDevices, id)) continue;
      const k = probeMatches.get(dev.id);
      rows.push({
        id: dev.id,
        name: stripMarkdownText(dev.name || dev.id) || dev.id,
        device: dev,
        komari: k,
      });
    }

    for (const k of komariNodes) {
      if (claimed.has(k)) continue;
      rows.push({
        id: reserved.has(k.id) ? `probe:${k.id}` : k.id,
        name: stripMarkdownText(k.name || k.id) || k.id,
        komari: k,
      });
    }
    return rows;
  }, [allFleetDevices, komariNodes, nodes, probeMatches, id]);

  const probedCount = vpsCards.filter((r) => r.komari && r.komari.online !== null).length;
  const issueServerCount = vpsCards.filter(
    (r) => (r.device && serverTone(r.device, now) === "warn") || r.komari?.online === false,
  ).length;

  const selectedRow = device ? vpsCards.find((r) => r.id === device) : undefined;
  const directFleetDevice = device ? allFleetDevices.find((dev) => dev.id === device) : undefined;
  const selectedSynNode = useMemo(() => {
    if (!device) return undefined;
    const byNodeId = nodes.find((n) => n.config.nodeId === device);
    if (byNodeId) return byNodeId;
    if (!directFleetDevice) return undefined;
    return nodes.find((n) => findFleetDeviceForSynNode(n, allFleetDevices, id)?.id === directFleetDevice.id);
  }, [device, nodes, directFleetDevice, allFleetDevices, id]);
  const scheduleRead = useRead(device ? selectedSynNode?.config.nodeId ?? id : "", readSchedules, sample);
  const matchedSynFleetDevice = useMemo(
    () => (selectedSynNode ? findFleetDeviceForSynNode(selectedSynNode, allFleetDevices, id) : undefined),
    [selectedSynNode, allFleetDevices, id],
  );
  const remoteMachines = remoteMachinesRead?.data?.machines ?? [];
  const remoteMachineById = useMemo(
    () => new Map(remoteMachines.map((m) => [m.id, m])),
    [remoteMachines],
  );
  const selectedFleetDeviceId = selectedRow?.device?.id ?? directFleetDevice?.id ?? matchedSynFleetDevice?.id;
  const selectedKomari = selectedRow?.komari ?? probeMatches.get(selectedSynNode?.config.nodeId ?? device ?? "");
  const selectedRemoteMachine = selectedFleetDeviceId
    ? remoteMachineById.get(selectedFleetDeviceId)
    : device
      ? remoteMachineById.get(device)
      : undefined;

  return (
    <div className="space-y-6">
      {/* Section 1: 主力电脑（Syn 节点） */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[13px] font-semibold">主力电脑（Syn 节点）</h2>
          {nodes.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {nodes.filter((n) => n.status === "online").length}/{nodes.length} 在线 · 探针每 15 秒共享读取 · 点击查看运行服务与日志
            </span>
          )}
        </div>
        <SynMachineCards
          fleetNodeId={id}
          fleetDevices={allFleetDevices}
          probeMatches={probeMatches}
          probeRead={komariRead}
          onSelect={(nodeId) => choose(nodeId)}
          edit={editMachine}
          upgrade={upgradeMachine}
        />
      </section>

      {/* Section 2: 云服务器 & VPS（Komari 探针面板） */}
      <section className="space-y-2.5" data-testid="ops-vps-section">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[13px] font-semibold">云服务器 &amp; VPS（Komari 探针面板）</h2>
          <span className="text-xs text-muted-foreground">探针数据由列表每 15 秒共享刷新，抽屉复用此读数</span>
          {vpsCards.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {vpsCards.length} 台主机 · {probedCount} 台已接入实时探针
              {issueServerCount > 0 ? ` · ${issueServerCount} 台待关注` : ""}
              {missedJobsCount > 0 ? ` · ${missedJobsCount} 项定时任务待关注` : ""}
            </span>
          )}
        </div>

        {!id ? (
          <EmptyState
            icon={<Server size={22} />}
            title="还没有在线的机器"
            hint="连上一台机器后，就能在这里查看它管理的服务器与探针。"
            className="py-6"
          />
        ) : devices?.error && vpsCards.length === 0 ? (
          <p role="status" className="text-xs text-destructive">
            {devices.error}
          </p>
        ) : !devices && !komariRead ? (
          <p role="status" className="text-xs text-muted-foreground">
            正在读取服务器与 Komari 探针…
          </p>
        ) : (
          <>
            {(devices?.data?.missedJobs.length ?? 0) > 0 && <MissedJobs jobs={devices!.data!.missedJobs} />}
            {vpsCards.length === 0 ? (
              <EmptyState
                icon={<Server size={22} />}
                title="还没有服务器或 Komari 探针节点"
                hint="点「+ 添加服务器」填入显示名和 SSH 别名/IP，也可直接对 Syn 说：帮我把这台服务器加进设备页。"
                action={
                  addServer ? (
                    <Btn variant="outline" onClick={addServer}>
                      <Plus size={13} aria-hidden />
                      添加服务器
                    </Btn>
                  ) : undefined
                }
              />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {vpsCards.map(({ id: cardId, name, device: m, komari: k }) => {
                  const tone = m ? serverTone(m, now) : k?.online === false ? "bad" : k?.online ? "ok" : "idle";
                  const stale = Boolean(m?.scannedAt && freshnessAt(m.scannedAt, now) !== freshnessLabel.fresh);
                  const issueCount = m?.scannedAt ? m.issues.length : 0;
                  const probeOffline = k?.online === false;
                  const isBad = tone === "bad" || probeOffline;
                  const isWarn = !isBad && (tone === "warn" || issueCount > 0 || stale);
                  const platform = devicePlatformLabel(cardId);
                  const svcTotal = m ? serviceCount(m) : 0;
                  const svcHighlights = m ? summarizeDeviceServices(m.services, 3) : [];

                  return (
                    <button
                      type="button"
                      key={cardId}
                      aria-label={name}
                      data-ops-device={cardId}
                      data-tone={tone}
                      onClick={() => choose(cardId)}
                      className={cn(
                        "flex flex-col justify-between gap-2.5 overflow-hidden rounded-xl bg-card p-3.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all hover:bg-accent/35 hover:shadow-md dark:shadow-none",
                        isBad && "ring-1 ring-destructive/40",
                        isWarn && "ring-1 ring-warn/40",
                      )}
                    >
                      {/* Layer 1: Header (name + muted host slug on left; quiet/anomaly pill on right) */}
                      <div className="flex w-full items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <strong title={name} className="truncate text-[13px] font-semibold text-foreground">
                              {name}
                            </strong>
                            {platform && <Tag>{platform}</Tag>}
                            {(isBad || isWarn) && (
                              <Dot c={isBad ? "bg-destructive" : "bg-warn"} />
                            )}
                          </div>
                          <p
                            title={m?.host && m.host !== cardId ? `${cardId} · ${m.host}` : cardId}
                            className="truncate font-mono text-[11px] text-muted-foreground"
                          >
                            {m?.host && m.host !== cardId ? `${cardId} · ${m.host}` : cardId}
                          </p>
                          {(m?.note || remoteMachineById.get(cardId)?.note) && (
                            <p
                              title={m?.note ?? remoteMachineById.get(cardId)?.note ?? undefined}
                              className="mt-0.5 truncate text-[11px] text-muted-foreground"
                            >
                              {m?.note ?? remoteMachineById.get(cardId)?.note}
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {issueCount > 0 ? (
                            <Tag className="border border-warn/40 bg-warn/10 text-warn">{issueCount} 个异常</Tag>
                          ) : stale && m?.scannedAt ? (
                            <Tag className="border border-warn/40 bg-warn/10 text-warn" title="超过 26 小时没扫描">
                              {freshnessAt(m.scannedAt, now)}
                            </Tag>
                          ) : m?.scannedAt ? (
                            <span className="text-[11px] text-muted-foreground" title={time(m.scannedAt)}>
                              {scanAge(m.scannedAt, now)}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      {!k && komariRead?.data?.configured && komariRead.data.reachable && !komariRead.data.error && <span className="text-xs text-muted-foreground" data-testid={`unprobed-${cardId}`}>未接探针 · 点击查看服务详情</span>}
                      <OpsProbeMetrics node={k} read={komariRead} compact />

                      <div className="flex w-full items-center justify-between gap-2 border-t pt-2">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                          <Tag className="shrink-0">{m ? `${svcTotal} 个服务` : "仅探针"}</Tag>
                          <ServiceBadges labels={svcHighlights} fallback="点击查看服务详情" />
                        </div>
                        <ChevronRight size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>

      {/* Section 3: 按需云算力 & 云端 Box */}
      {id && <OpsComputePanels key={id} id={id} />}

      {/* Right Slide-Over Device & Service Drawer */}
      {id && (
        <OpsDeviceDrawer
          id={id}
          device={device}
          fleetDeviceId={selectedFleetDeviceId ?? null}
          komariNode={selectedKomari}
          probeRead={komariRead}
          komariUrl={komariRead?.data?.url}
          synNode={selectedSynNode}
          remoteMachine={selectedRemoteMachine}
          onEditRemoteMachine={editServer}
          schedules={scheduleRead?.data}
          scheduleError={scheduleRead?.error}
          platformLabel={devicePlatformLabel(
            selectedFleetDeviceId,
            selectedSynNode?.snapshot?.machine.osKind,
            selectedSynNode?.snapshot?.machine.wslDistro,
          )}
          close={close}
          now={now}
          onOpenServiceLog={onOpenServiceLog}
          onActionDone={onActionDone}
        />
      )}
    </div>
  );
}
