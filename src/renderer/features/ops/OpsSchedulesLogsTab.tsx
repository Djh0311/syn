import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, HardDrive } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import { sustainedAbove, type AppMemory } from "../../../shared/contracts/tray";
import { formatBytes } from "../../../shared/format";
import {
  OpsMachineIds,
  type OpsLogQuery,
  type ResticAssetGroupStatus,
  type ServiceLogTailResult,
  type UnifiedScheduleEntry,
} from "../../../shared/protocol";
import type { RemoteKernelClient } from "../../../shared/remoteClient";
import { errorLabel, governanceClient, releaseFrontendIdleMemory, useWorkbench, WorkbenchInputError } from "../../store/workbenchStore";
import { useClock } from "../../widgets/GavelModal";
import {
  deduplicateSchedules,
  humanizeScheduleFreq,
  humanizeScheduleName,
  humanizeScheduleStatus,
  isSystemOrThirdPartyNoise,
  machineDisplayName,
  scheduleSourceLabels,
} from "../../widgets/opsHumanize";
import { AlertBanner, Btn, Card, EmptyState, SelectMenu, Tag, cn, formatTime, useUiPersistedState } from "../../ui";
import { DevStateCard } from "./DevStateCard";
import { freshnessAt, freshnessLabel, scanAge } from "./FleetScanStatus";
import { ModulesJobsPanel } from "./ModulesJobsPanel";
import { StatTile, toneBg, toneBorder, toneText, type Tone } from "./OpsCharts";
import {
  Action,
  bytes,
  maybeTime,
  options,
  Pill,
  readDevices, findFleetDeviceForSynNode,
  Result,
  runTone,
  Section,
  time,
  useRead,
  type OpsLogPreset,
  type OpsMachineId,
  type Panel,
  type ServiceLogKind,
} from "./opsShared";

const schedules = (api: RemoteKernelClient) => api.opsSchedules();

function ScheduleCard({ r, showMachine }: { r: UnifiedScheduleEntry; showMachine: boolean }) {
  const statusInfo = humanizeScheduleStatus(r.lastStatus, r.enabled, r.source);
  const tone = statusInfo?.tone ?? "idle";
  const { title, subtitle } = humanizeScheduleName(r);
  const freq = humanizeScheduleFreq(r.schedule);
  const hasRunTimes = !!(r.lastRunAt || r.nextRunAt);
  const rawTip = [
    r.name !== title ? `原始名称：${r.name}` : "",
    r.schedule && freq !== r.schedule ? `原始规则：${r.schedule}` : "",
    r.lastStatus && statusInfo?.label !== r.lastStatus ? `原始状态：${r.lastStatus}` : "",
    r.detail,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div
      data-schedule={r.id}
      title={rawTip || undefined}
      className={cn("relative space-y-1 overflow-hidden rounded-xl bg-secondary/55 py-2 pl-3.5 pr-2.5", r.enabled === false && "opacity-60")}
    >
      <span aria-hidden className={cn("absolute inset-y-0 left-0 w-1", toneBg[tone])} />
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p title={title} className="truncate text-[12.5px] font-medium">
            {title}
          </p>
          {subtitle && (
            <p title={subtitle} className="truncate text-[11px] text-muted-foreground">
              {subtitle}
            </p>
          )}
        </div>
        <Tag className="shrink-0">{scheduleSourceLabels[r.source] ?? r.source}</Tag>
      </div>
      <p className="flex flex-wrap items-center gap-1 text-xs">
        {freq && <span className="rounded bg-accent/60 px-1.5 py-px text-[11px] text-foreground/90">{freq}</span>}
        {showMachine && <Tag>{machineDisplayName(r.machine)}</Tag>}
        {statusInfo && <Tag className={cn(toneText[tone], toneBorder[tone])}>{statusInfo.label}</Tag>}
      </p>
      {hasRunTimes && (
        <p className="text-[10.5px] text-muted-foreground">
          {[r.lastRunAt && `上次 ${maybeTime(r.lastRunAt)}`, r.nextRunAt && `下次 ${maybeTime(r.nextRunAt)}`].filter(Boolean).join(" · ")}
        </p>
      )}
    </div>
  );
}

function Schedules({ id }: Panel) {
  const result = useRead(id, schedules);
  const [source, setSource] = useUiPersistedState<string>("syn-ui:ops-schedules-source", "全部");
  const [machine, setMachine] = useUiPersistedState<string>("syn-ui:ops-schedules-machine", "全部");
  const [showSystem, setShowSystem] = useUiPersistedState<boolean>("syn-ui:ops-schedules-show-system", false);
  return (
    <Result result={result} loading="正在读取服务器上的定时任务…">
      {(rawRows) => {
        const deduped = deduplicateSchedules(rawRows);
        const systemCount = deduped.filter(isSystemOrThirdPartyNoise).length;
        const rows = showSystem ? deduped : deduped.filter((r) => !isSystemOrThirdPartyNoise(r));
        const sourcesSeen = [...new Set(rows.map((r) => r.source))];
        const machinesSeen = [...new Set(rows.map((r) => r.machine))];
        const effectiveSource = source !== "全部" && (sourcesSeen as string[]).includes(source) ? source : "全部";
        const effectiveMachine = machine !== "全部" && machinesSeen.includes(machine) ? machine : "全部";
        const visible = rows.filter(
          (r) =>
            (effectiveSource === "全部" || r.source === effectiveSource) &&
            (effectiveMachine === "全部" || r.machine === effectiveMachine),
        );
        const failed = rows.filter((r) => runTone(r.lastStatus) === "bad").length;
        return (
          <Section
            title="跨机定时任务清单"
            hint={
              rows.length ? (
                <>
                  {rows.length} 个任务{failed > 0 && <span className="text-destructive"> · {failed} 个上次失败</span>}
                </>
              ) : undefined
            }
            right={
              <>
                {sourcesSeen.length > 1 && (
                  <SelectMenu
                    size="xs"
                    ariaLabel="来源"
                    value={effectiveSource}
                    onChange={setSource}
                    options={options(["全部", ...sourcesSeen], { 全部: "全部来源", ...scheduleSourceLabels })}
                  />
                )}
                {machinesSeen.length > 1 && (
                  <SelectMenu
                    size="xs"
                    ariaLabel="服务器"
                    value={effectiveMachine}
                    onChange={setMachine}
                    options={options(["全部", ...machinesSeen], {
                      全部: "全部服务器",
                      ...Object.fromEntries(machinesSeen.map((m) => [m, machineDisplayName(m)])),
                    })}
                  />
                )}
                {systemCount > 0 && (
                  <Btn size="xs" variant="ghost" pressed={showSystem} onClick={() => setShowSystem((v) => !v)}>
                    {showSystem ? "隐藏系统自带任务" : `显示系统自带任务（${systemCount}）`}
                  </Btn>
                )}
              </>
            }
          >
            {!visible.length ? (
              <EmptyState title="没有发现定时任务" className="py-6" />
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {visible.map((r) => (
                  <ScheduleCard key={r.machine + "/" + r.source + "/" + r.id} r={r} showMachine={machinesSeen.length > 1} />
                ))}
              </div>
            )}
          </Section>
        );
      }}
    </Result>
  );
}

const backup = (api: RemoteKernelClient) => api.opsBackupCard();
const sources = ["syn-blackbox", "systemd-user", "systemd-system", "docker", "launchd", "remote-ssh"];
const sourceLabels: Record<string, string> = {
  "syn-blackbox": "Syn 自身日志",
  "systemd-user": "Linux 用户服务",
  "systemd-system": "Linux 系统服务",
  docker: "Docker 容器",
  launchd: "Mac 后台服务",
  "remote-ssh": "远程服务器",
};
const synLogLabels: Record<string, string> = {
  "kernel.log": "核心后台日志（kernel.log）",
  "desktop-main.log": "桌面端日志（desktop-main.log）",
  "account-gateway.log": "账号网关日志（account-gateway.log）",
  "bridge.log": "跨机桥接日志（bridge.log）",
};
const logTransportMeta: Record<NonNullable<ServiceLogTailResult["transport"]>, { label: string; warn?: boolean }> = {
  local: { label: "本机" },
  direct: { label: "SSH 直连" },
  tailscale: { label: "Tailscale 回退", warn: true },
};
const LOG_LINES_OPTIONS = new Set(["50", "100", "250", "500"]);
const isLogSource = (v: unknown): v is string => typeof v === "string" && sources.includes(v);
const isLogKind = (v: unknown): v is string => typeof v === "string" && sources.slice(1, 4).includes(v);
const isLogHost = (v: unknown): v is string => typeof v === "string" && (OpsMachineIds as readonly string[]).includes(v);
const isLogLines = (v: unknown): v is string => typeof v === "string" && LOG_LINES_OPTIONS.has(v);

function LogReader({ id, initialPreset }: Panel & { initialPreset?: OpsLogPreset }) {
  const [source, setSource] = useUiPersistedState<string>(
    "syn-ui:ops-log-source",
    initialPreset ? (initialPreset.kind === "launchd" ? "launchd" : "remote-ssh") : sources[0],
    isLogSource,
  );
  const [target, setTarget] = useUiPersistedState<string>("syn-ui:ops-log-target", initialPreset?.target ?? "kernel.log");
  const [lines, setLines] = useUiPersistedState<string>("syn-ui:ops-log-lines", "100", isLogLines);
  const [host, setHost] = useUiPersistedState<string>("syn-ui:ops-log-host", initialPreset?.host ?? "mac", isLogHost);
  const [kind, setKind] = useUiPersistedState<string>(
    "syn-ui:ops-log-kind",
    initialPreset && initialPreset.kind !== "launchd" ? initialPreset.kind : "systemd-user",
    isLogKind,
  );
  const [custom, setCustom] = useUiPersistedState<string>("syn-ui:ops-log-custom", "");

  const applyPreset = useCallback(
    (preset: { host: OpsMachineId; kind: ServiceLogKind; target: string }) => {
      if (preset.kind === "launchd") {
        setSource("launchd");
      } else {
        setSource("remote-ssh");
        setHost(preset.host);
        setKind(preset.kind);
      }
      setTarget(preset.target);
      setCustom("");
    },
    [setCustom, setHost, setKind, setSource, setTarget],
  );

  useEffect(() => {
    if (initialPreset) {
      applyPreset(initialPreset);
    }
  }, [initialPreset, applyPreset]);

  const fleet = useRead(id, readDevices);
  const fleetDevices = fleet?.data?.devices ?? [];
  const quickPresets: {
    label: string;
    host: OpsMachineId;
    kind: ServiceLogKind;
    target: string;
  }[] = [];
  const seenPresetKeys = new Set<string>();
  for (const dev of fleetDevices) {
    for (const svc of Object.values(dev.services ?? {}).flat()) {
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(svc)) continue;
      const presetKind: ServiceLogKind = dev.id === "mac" ? "launchd" : "systemd-system";
      const key = `${dev.id}:${presetKind}:${svc}`;
      if (seenPresetKeys.has(key)) continue;
      seenPresetKeys.add(key);
      const label = svc.replace(/\.service$/i, "");
      quickPresets.push({ label, host: dev.id, kind: presetKind, target: svc });
      if (quickPresets.length >= 6) break;
    }
    if (quickPresets.length >= 6) break;
  }

  const remoteHostOptions = [
    ...new Set([
      ...fleetDevices.map((d) => d.id).filter((hid) => hid !== "windows-tasks"),
      ...(host ? [host] : []),
      ...(fleetDevices.length === 0 ? ["mac", "win-wsl"] : []),
    ]),
  ];
  const serviceNames =
    source === "syn-blackbox"
      ? ["kernel.log", "desktop-main.log", "account-gateway.log", "bridge.log"]
      : [
          ...new Set(
            fleetDevices
              .filter((d) => source !== "remote-ssh" || d.id === host)
              .flatMap((d) => Object.values(d.services).flat())
              .filter((v) => /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(v)),
          ),
        ];
  const effectiveServiceNames =
    source !== "syn-blackbox" && target && target !== "custom" && !serviceNames.includes(target)
      ? [target, ...serviceNames]
      : serviceNames;
  const nodes = useWorkbench(s => s.nodes);
  const logHost = source === "launchd" ? "mac" : source === "remote-ssh" ? host : undefined;
  const matches = logHost ? Object.values(nodes).filter(n =>
    findFleetDeviceForSynNode(n, fleetDevices, id)?.id === logHost || n.config.nodeId === logHost) : [];
  const owner = matches.length === 1 ? matches[0].config.nodeId : id;
  const unavailableMac = source === "launchd" && nodes[owner]?.snapshot?.machine.osKind !== "mac";
  const query: OpsLogQuery = {
    source: (source === "remote-ssh" ? kind : source) as OpsLogQuery["source"],
    host: source === "remote-ssh" && matches.length !== 1 ? (host as OpsLogQuery["host"]) : undefined,
    target: target === "custom" ? custom : target,
    lines: Number(lines),
  };

  return (
    <Section title="快速查看服务日志" hint="日志仅临时只读展示，绝不落盘；随主容器自然展开，无双滚轮嵌套">
      {quickPresets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="log-quick-presets">
          <span className="text-[11px] text-muted-foreground">快捷预设：</span>
          {quickPresets.map((preset) => {
            const active =
              source === "remote-ssh" &&
              host === preset.host &&
              kind === preset.kind &&
              target === preset.target;
            return (
              <Btn
                key={`${preset.host}:${preset.target}`}
                size="xs"
                variant="outline"
                pressed={active}
                onClick={() => applyPreset(preset)}
              >
                {preset.label}
              </Btn>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SelectMenu
          ariaLabel="日志来源"
          value={source}
          onChange={(v) => {
            setSource(v);
            setTarget(v === "syn-blackbox" ? "kernel.log" : "custom");
          }}
          options={options(sources, sourceLabels)}
        />
        {source === "remote-ssh" && (
          <>
            <SelectMenu
              ariaLabel="远程服务器"
              value={host}
              options={options(remoteHostOptions, Object.fromEntries(remoteHostOptions.map((h) => [h, machineDisplayName(h)])))}
              onChange={setHost}
            />
            <SelectMenu
              ariaLabel="远程日志类型"
              value={kind}
              options={options(sources.slice(1, 4), sourceLabels)}
              onChange={setKind}
            />
          </>
        )}
        <SelectMenu
          ariaLabel="目标服务名"
          value={target}
          onChange={setTarget}
          options={[
            ...options(effectiveServiceNames, source === "syn-blackbox" ? synLogLabels : {}),
            { value: "custom", label: "手动输入服务名…" },
          ]}
        />
        {target === "custom" && (
          <input
            aria-label="服务名"
            placeholder="输入服务名"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            className="field w-48"
          />
        )}
        <SelectMenu
          ariaLabel="行数"
          value={lines}
          options={["50", "100", "250", "500"].map((v) => ({ value: v, label: "最近 " + v + " 行" }))}
          onChange={setLines}
        />
      </div>
      {unavailableMac ? <span>请连接对应的 Mac 主控节点后查看日志</span>
        : <LogOutput key={owner + JSON.stringify(query)} id={owner} query={query} />}
    </Section>
  );
}

function LogOutput({ id, query }: Panel & { query: OpsLogQuery }) {
  const [result, setResult] = useState<ServiceLogTailResult>();
  const transportInfo = result?.transport ? logTransportMeta[result.transport] : undefined;
  return (
    <>
      <div>
        <Action
          done="已读取日志"
          run={async () => {
            if (!query.target.trim()) throw new WorkbenchInputError("请先输入服务名");
            setResult(undefined);
            setResult(await governanceClient(id).opsServiceLogs(query));
          }}
        >
          读取日志
        </Action>
      </div>
      {result && (
        <>
          {result.redactionDegraded && (
            <AlertBanner variant="warning" compact>
              {result.warning}
            </AlertBanner>
          )}
          {(result.ephemeral || result.doNotPersist || transportInfo) && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {(result.ephemeral || result.doNotPersist) && (
                <p className="text-warn">仅内存只读展示，绝不落盘</p>
              )}
              {transportInfo && (
                <Tag
                  className={transportInfo.warn ? "border-warn/40 text-warn" : undefined}
                  title={result.resolvedHost ? `主机：${result.resolvedHost}` : undefined}
                >
                  {transportInfo.label}
                </Tag>
              )}
            </div>
          )}
          <pre className="whitespace-pre-wrap break-words rounded-lg bg-zinc-950 p-3 font-mono text-[11.5px] leading-relaxed text-zinc-100">
            {result.lines.join("\n") || "（没有日志）"}
          </pre>
        </>
      )}
    </>
  );
}

const ASSET_MODE_LABEL: Record<ResticAssetGroupStatus["mode"], string> = {
  restic: "restic",
  git: "Git",
  excluded: "明确排除",
};

const ASSET_STATUS_META: Record<ResticAssetGroupStatus["status"], { label: string; tone?: Tone }> = {
  ok: { label: "正常", tone: "ok" },
  stale: { label: "超期", tone: "warn" },
  missing: { label: "缺失", tone: "bad" },
  excluded: { label: "已排除" },
  unconfigured: { label: "未接入" },
};

export function Backup({ id, logPreset }: Panel & { logPreset?: OpsLogPreset }) {
  const result = useRead(id, backup);
  const now = useClock(true, 60000);
  const [backupBusy, setBackupBusy] = useState(false);
  const stale = (at: string | null | undefined) => !!at && freshnessAt(at, now) !== freshnessLabel.fresh;
  const repos = result?.data?.unbackedRepos ?? [];

  async function triggerBackup() {
    let api: RemoteKernelClient | undefined;
    try {
      api = typeof governanceClient === "function" ? governanceClient(id) : undefined;
    } catch {
      api = undefined;
    }
    if (!api || typeof api.opsBackupRun !== "function") {
      toast.error("当前机器连接暂不支持立即触发备份");
      return;
    }
    setBackupBusy(true);
    try {
      const res = await api.opsBackupRun({ verify: true });
      const msg = res.summary || `已备份至 ${res.destDir}`;
      if (res.ok) toast.success(msg);
      else toast.warning(msg);
      useWorkbench.setState((s) => ({ opsVersion: s.opsVersion + 1 }));
    } catch (e) {
      toast.error(errorLabel(e));
    } finally {
      setBackupBusy(false);
    }
  }

  function jumpToDevState() {
    document.querySelector('[data-testid="dev-state-card"]')?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }

  return (
    <div className="space-y-4">
      {/* 1. 4 Core Backup Cards */}
      <Section
        title="备份总览"
        hint="4 张核心备份卡"
        right={
          <Btn
            size="xs"
            variant="outline"
            disabled={!id || backupBusy}
            loading={backupBusy}
            onClick={() => void triggerBackup()}
          >
            <HardDrive size={12} aria-hidden />
            立即触发备份
          </Btn>
        }
      >
        <Result result={result}>
          {(b) => {
            const syn = b.syn ?? {};
            const wsl = b.wsl ?? { failed: false, lastOkAt: null };
            const restic = b.restic;
            const resticConfigured = Boolean(restic?.configured);
            const resticOnline = Boolean(resticConfigured && restic?.reachable);

            const snapCount = restic?.snapshotCount ?? 0;
            const dedupPct =
              restic?.rawBytes && restic.dedupBytes != null && restic.rawBytes > 0 && restic.rawBytes >= restic.dedupBytes
                ? Math.round((1 - restic.dedupBytes / restic.rawBytes) * 100)
                : null;
            const resticSub = !resticConfigured
              ? "未接入 restic 统一去重仓"
              : !resticOnline
                ? restic?.error || "无法连接远端备份仓"
                : [
                    restic?.dedupBytes != null ? `实占 ${formatBytes(restic.dedupBytes)}` : undefined,
                    dedupPct != null ? `去重 ${dedupPct}%` : undefined,
                    restic?.recentAddedBytes7d != null ? `7d +${formatBytes(restic.recentAddedBytes7d)}` : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "远端统一 restic 仓";

            const card1: { tone: Tone; value: ReactNode; sub: string } = !resticConfigured
              ? { tone: "idle", value: "未接入", sub: resticSub }
              : !resticOnline
                ? { tone: "warn", value: "暂不可达", sub: resticSub }
                : { tone: snapCount > 0 ? "ok" : "warn", value: `${snapCount} 快照`, sub: resticSub };

            const shortHostLabels: Record<string, string> = { "win-wsl": "WSL", mac: "Mac" };
            const sourceStatuses = Object.entries(restic?.latestByHost ?? {}).map(([key, info]) => {
              const label = shortHostLabels[key] ?? machineDisplayName(key);
              const mark = !info ? "✗" : info.ok ? "✓" : "⚠";
              const cls = !info ? "text-destructive" : info.ok ? "text-ok" : "text-warn";
              return { key, label, info, mark, cls };
            });
            const synSummary =
              syn.integrityOk === false
                ? "Syn 校验未通过"
                : syn.backedUpAt
                  ? `Syn ${scanAge(syn.backedUpAt, now)}`
                  : "Syn 暂无记录";
            const wslSummary = wsl.failed ? "04:15 失败" : wsl.lastOkAt ? `04:15 ${scanAge(wsl.lastOkAt, now)}` : "04:15 无记录";
            const card2Tone: Tone =
              syn.integrityOk === false || wsl.failed || sourceStatuses.some((s) => !s.info)
                ? "bad"
                : stale(syn.backedUpAt) || stale(wsl.lastOkAt) || sourceStatuses.some((s) => !s.info?.ok)
                  ? "warn"
                  : syn.backedUpAt || sourceStatuses.length > 0
                    ? "ok"
                    : "idle";
            const card2Value: ReactNode =
              sourceStatuses.length > 0 ? (
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] font-medium">
                  {sourceStatuses.map((s) => (
                    <span key={s.key} className="inline-flex items-center gap-0.5 whitespace-nowrap">
                      <span className="text-foreground">{s.label}</span>
                      <span className={s.cls}>{s.mark}</span>
                    </span>
                  ))}
                </span>
              ) : syn.backedUpAt ? (
                scanAge(syn.backedUpAt, now)
              ) : (
                "暂无记录"
              );

            const offsite = restic?.offsite;
            let card3: { tone: Tone; value: ReactNode; sub: string };
            if (!resticConfigured || !offsite?.configured) {
              card3 = {
                tone: "idle",
                value: "未接入",
                sub: resticConfigured ? "未配置异地云盘副本" : "需先接入 restic 主仓",
              };
            } else if (offsite.lastCopyOk === false || offsite.lastCheckOk === false) {
              card3 = {
                tone: "bad",
                value: offsite.lastCheckOk === false ? "校验异常" : "复制失败",
                sub: offsite.detail || "请检查 rclone 与云盘副本状态",
              };
            } else {
              const refAt = offsite.lastCheckAt || offsite.lastCopyAt;
              const refMs = refAt ? Date.parse(refAt) : Number.NaN;
              const daysAgo = Number.isFinite(refMs) ? Math.max(0, Math.floor((now - refMs) / 86_400_000)) : null;
              const dayText = daysAgo === null ? null : daysAgo === 0 ? "今天" : `${daysAgo} 天前`;
              const overdue = daysAgo !== null && daysAgo > 12;
              card3 = {
                tone: overdue ? "warn" : dayText ? "ok" : "idle",
                value: overdue
                  ? `${dayText} · 已超期`
                  : dayText
                    ? `${dayText} · ${offsite.lastCheckOk ? "检查通过" : "已复制"}`
                    : "待首轮复制",
                sub:
                  offsite.detail ||
                  (offsite.lastCheckAt
                    ? "上次校验 " + time(offsite.lastCheckAt)
                    : offsite.lastCopyAt
                      ? "上次复制 " + time(offsite.lastCopyAt)
                      : "定期异地校验"),
              };
            }

            const assetGroups = restic?.assetGroups ?? [];

            return (
              <div className="space-y-3">
                <div data-testid="backup-4-cards" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <StatTile label="Restic 统一仓" tone={card1.tone} value={card1.value} sub={card1.sub} />
                  <StatTile
                    label="双机最近备份"
                    tone={card2Tone}
                    value={card2Value}
                    sub={`${synSummary} · ${wslSummary}`}
                  />
                  <StatTile label="异地云盘副本" tone={card3.tone} value={card3.value} sub={card3.sub} />
                  <StatTile
                    label="未同步代码仓"
                    tone={repos.length ? "warn" : "ok"}
                    value={repos.length}
                    sub={
                      repos.length ? (
                        <span className="inline-flex items-center gap-1">
                          <span>有未提交或未推送改动</span>
                          <button type="button" onClick={jumpToDevState} className="underline hover:text-foreground">
                            查看下方开发态
                          </button>
                        </span>
                      ) : (
                        "所有代码仓库均已同步"
                      )
                    }
                  />
                </div>

                <details data-testid="restic-asset-tree" className="rounded-xl bg-secondary/55 px-3 py-2 text-xs">
                  <summary className="cursor-pointer select-none font-medium text-foreground">
                    按来源看（资产保护树）
                    {assetGroups.length > 0 && (
                      <span className="ml-2 font-normal text-muted-foreground">{assetGroups.length} 组</span>
                    )}
                  </summary>
                  {!resticConfigured || !assetGroups.length ? (
                    <p className="mt-2 text-muted-foreground">
                      未接入 restic 资产保护仓；接入后将按来源列出各主机的备份与排除状态。
                    </p>
                  ) : (
                    <div className="mt-2.5 divide-y">
                      {assetGroups.map((g) => {
                        const statusMeta = ASSET_STATUS_META[g.status];
                        return (
                          <div key={g.id} className="space-y-1 py-2 first:pt-0 last:pb-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">{g.label}</span>
                              <Pill>{ASSET_MODE_LABEL[g.mode]}</Pill>
                              <Pill tone={statusMeta.tone}>{statusMeta.label}</Pill>
                              <span className="text-[11px] text-muted-foreground">{g.hosts.join(" / ")}</span>
                              {g.lastBackupAt && (
                                <span className="ml-auto text-[11px] text-muted-foreground">{time(g.lastBackupAt)}</span>
                              )}
                            </div>
                            {g.detail && <p className="text-[11.5px] leading-5 text-muted-foreground">{g.detail}</p>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </details>
              </div>
            );
          }}
        </Result>
      </Section>

      {/* 2. 开发态临时副本/工作树清理 */}
      <DevStateCard id={id} />

      {/* 3. 1 行 Syn 健康/内存摘要 + 可折叠后台模块与定时任务 */}
      <MemoryBill key={id} id={id} />

      {/* 4. 快速查看服务日志 */}
      <LogReader id={id} initialPreset={logPreset} />
    </div>
  );
}

const memorySchema = z.object({
  kernel: z.object({ rssBytes: z.number(), heapUsedBytes: z.number() }),
  agents: z.object({ rssBytes: z.number(), processCount: z.number() }),
  gateway: z.object({ rssBytes: z.number(), processCount: z.number() }),
  runningSessions: z.number(),
  idleSessions: z.number(),
  processMetricsAvailable: z.boolean(),
  observedAt: z.string().optional(),
});
const readMemory = async (api: RemoteKernelClient) =>
  typeof api?.request === "function" ? api.request("/api/ops/memory", memorySchema) : undefined;

export function MemoryBill({ id }: Panel) {
  const result = useRead(id, readMemory);
  const [busy, setBusy] = useState(false);
  const [showModules, setShowModules] = useState(false);
  const [snapshot, setSnapshot] = useState<z.infer<typeof memorySchema>>();
  const [memError, setMemError] = useState("");
  const [desktop, setDesktop] = useState<AppMemory>();
  const [samples, setSamples] = useState<(number | undefined)[]>([]);

  useEffect(() => {
    let active = true;
    let pending = false;
    const sample = async () => {
      if (pending) return;
      pending = true;
      let value: AppMemory | undefined;
      try {
        value = await window.synDesktop?.appMemory?.();
      } catch {
        /* Unavailable is not zero RSS. */
      } finally {
        pending = false;
        if (active) {
          setDesktop(value);
          setSamples((previous) => [...previous.slice(-2), value?.rendererBytes]);
        }
      }
    };
    void sample();
    const timer = setInterval(() => {
      void sample();
    }, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!id) return;
    let active = true;
    let pending = false;
    const timer = setInterval(() => {
      if (pending || document.visibilityState === "hidden") return;
      pending = true;
      void readMemory(governanceClient(id))
        .then((value) => {
          if (active && value) {
            setSnapshot(value);
            setMemError("");
          }
        })
        .catch((err) => {
          if (active) setMemError(errorLabel(err));
        })
        .finally(() => {
          pending = false;
        });
    }, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [id]);

  const data = snapshot ?? result?.data;
  const memObservedAt = (data as (typeof data & { observedAt?: string }) | undefined)?.observedAt;
  const renderer = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  const hasDesktopBridge = typeof window !== "undefined" && typeof window.synDesktop?.appMemory === "function";

  return (
    <Card className="space-y-2.5 p-3.5" data-testid="syn-health-memory-summary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
          <span className="text-[13px] font-semibold text-foreground">Syn 健康与内存</span>
          <span className="num text-muted-foreground">
            主服务 RSS {bytes(data?.kernel.rssBytes)} · 网关{" "}
            {data?.processMetricsAvailable ? bytes(data.gateway.rssBytes) : "暂不可用"} · 活跃会话{" "}
            {data?.runningSessions ?? "—"} / 空闲 {data?.idleSessions ?? "—"} · 前端 JS 堆估算 {bytes(renderer)}
            {hasDesktopBridge
              ? ` · Electron 主进程 ${desktop?.mainBytes === undefined ? "暂不可用" : bytes(desktop.mainBytes)} · 渲染进程 ${desktop?.rendererBytes === undefined ? "暂不可用" : bytes(desktop.rendererBytes)}`
              : ""}
            {memObservedAt ? ` · ${formatTime(memObservedAt)}` : ""}
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Btn
            size="xs"
            variant="outline"
            disabled={busy || !id}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const caches = releaseFrontendIdleMemory();
                const released = await governanceClient(id).request(
                  "/api/ops/memory/release-idle",
                  z.object({ releasedSessions: z.number() }),
                  { method: "POST" },
                );
                const next = await readMemory(governanceClient(id));
                if (next) setSnapshot(next);
                toast.success(`已释放 ${released.releasedSessions} 个空闲子进程、${caches} 个对话缓存`);
              } catch (error) {
                toast.error(errorLabel(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            释放空闲内存
          </Btn>
          <Btn
            size="xs"
            variant="ghost"
            aria-expanded={showModules}
            onClick={() => setShowModules((v) => !v)}
          >
            <ChevronDown size={12} className={cn("transition-transform", showModules && "rotate-180")} />
            {showModules ? "收起模块与定时清单" : "模块与跨机定时清单"}
          </Btn>
        </div>
      </div>

      {memError && (
        <AlertBanner variant="warning" compact>
          内存指标刷新失败：{memError}
        </AlertBanner>
      )}
      {sustainedAbove(samples, 800 * 1024 * 1024, 3) && (
        <AlertBanner variant="warning" compact>
          渲染进程内存持续较高，可以点击「释放空闲内存」回收空闲缓存。
        </AlertBanner>
      )}

      {showModules && (
        <div className="space-y-3 border-t pt-3">
          <ModulesJobsPanel key={id} nodeId={id} />
          <Schedules id={id} />
        </div>
      )}
    </Card>
  );
}
