import type { OpsKomariNodeItem, OpsKomariResponse } from "../../../shared/protocol";
import { LevelBar, Tag, cn } from "../../ui";
import { bytes, time } from "./opsShared";

type ProbeRead = { data?: OpsKomariResponse; error?: string } | undefined;

function pct(used: number | null | undefined, total: number | null | undefined): number | null {
  if (used == null || total == null || total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function rate(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "未测" : `${bytes(value)}/s`;
}

function uptime(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "未测";
  const days = Math.floor(value / 86400);
  const hours = Math.floor((value % 86400) / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  return days ? `${days} 天 ${hours} 小时` : `${hours} 小时 ${minutes} 分钟`;
}

function sampleAge(node?: OpsKomariNodeItem): number | undefined {
  if (!node?.sampledAt) return undefined;
  const sampledAt = Date.parse(node.sampledAt);
  return Number.isFinite(sampledAt) ? Date.now() - sampledAt : undefined;
}

export function OpsProbeMetrics({
  node,
  read,
  compact = false,
}: {
  node?: OpsKomariNodeItem;
  read: ProbeRead;
  compact?: boolean;
}) {
  const response = read?.data;
  const readFailure = read?.error || response?.error || (response?.configured && !response.reachable ? "Komari 当前不可达" : undefined);
  const missing: string[] = [];
  if (node) {
    if (node.cpuPct == null) missing.push("CPU");
    if (node.memUsedBytes == null || node.memTotalBytes == null) missing.push("内存");
    if (node.diskUsedBytes == null || node.diskTotalBytes == null) missing.push("磁盘");
    if (node.netInBps == null || node.netOutBps == null) missing.push("网络速率");
    if (node.trafficUsedBytes == null || node.trafficLimitBytes == null) missing.push("流量额度");
    if (node.trafficPeriodStart == null && node.trafficPeriodEnd == null) missing.push("流量周期");
    if (node.probeLatencyMs == null || !node.probePath) missing.push("延迟路径");
    if (node.uptimeSec == null) missing.push("运行时长");
    if (!node.sampledAt) missing.push("采样时间");
  }
  const age = sampleAge(node);
  const expired = age != null && age > 300_000;
  const status = !response
    ? read?.error ? "读取失败" : "正在读取探针"
    : !response.configured
      ? "未配置"
      : readFailure
        ? "读取失败"
        : !node
          ? "未匹配"
          : "已匹配";

  const cpuPct = node?.cpuPct == null ? null : Math.min(100, Math.max(0, Math.round(node.cpuPct)));
  const memPct = pct(node?.memUsedBytes, node?.memTotalBytes);
  const diskPct = pct(node?.diskUsedBytes, node?.diskTotalBytes);
  const trafficPct = pct(node?.trafficUsedBytes, node?.trafficLimitBytes);
  const metricValue = (used?: number | null, total?: number | null, percent?: number | null) =>
    `${used == null ? "未测" : bytes(used)} / ${total == null ? "未测" : bytes(total)}${percent == null ? "" : ` · ${percent}%`}`;

  return (
    <div className={cn("space-y-2 rounded-lg border bg-background/50 p-2.5", compact && "p-2")} data-testid="ops-probe-metrics">
      <div className="flex flex-wrap items-center gap-1.5">
        <Tag
          className={cn(
            status === "读取失败" ? "border-destructive/40 bg-destructive/10 text-destructive" :
              status === "未配置" || status === "未匹配" ? "border-warn/40 bg-warn/10 text-warn" : "",
          )}
          title={readFailure}
        >
          {status}
        </Tag>
        {node && (
          <Tag className={cn(node.online === false ? "border-destructive/40 bg-destructive/10 text-destructive" : node.online ? "border-ok/40 bg-ok/10 text-ok" : "border-warn/40 bg-warn/10 text-warn")}>
            {node.online === true ? "在线" : node.online === false ? "离线" : "状态未知"}
          </Tag>
        )}
        {expired && <Tag className="border-warn/40 bg-warn/10 text-warn">数据过期（超过 5 分钟）</Tag>}
        {!!missing.length && <Tag title={`缺少：${missing.join("、")}`}>部分数据缺失</Tag>}
      </div>

      {node ? (
        <>
          {node.failureReason && <p className="break-words text-[11px] text-warn">探针报告：{node.failureReason}</p>}
          <div className={cn("space-y-1.5", compact && "space-y-1")}>
            <LevelBar label="CPU" pct={cpuPct} value={cpuPct == null ? "未测" : `${cpuPct}%`} />
            <LevelBar label="内存" pct={memPct} value={metricValue(node.memUsedBytes, node.memTotalBytes, memPct)} />
            <LevelBar label="磁盘" pct={diskPct} value={metricValue(node.diskUsedBytes, node.diskTotalBytes, diskPct)} />
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
            <p><span className="text-muted-foreground">上传：</span>{rate(node.netOutBps)}</p>
            <p><span className="text-muted-foreground">下载：</span>{rate(node.netInBps)}</p>
            <p className="col-span-2">
              <span className="text-muted-foreground">流量：</span>
              {node.trafficUsedBytes == null ? "未测" : bytes(node.trafficUsedBytes)}
              {node.trafficLimitBytes != null ? ` / ${bytes(node.trafficLimitBytes)}${trafficPct == null ? "" : ` · ${trafficPct}%`}` : " / 总量未测"}
              {` · 周期 ${node.trafficPeriodStart || node.trafficPeriodEnd ? `${time(node.trafficPeriodStart)} – ${time(node.trafficPeriodEnd)}` : "未提供"}`}
            </p>
            <p><span className="text-muted-foreground">运行时长：</span>{uptime(node.uptimeSec)}</p>
            <p><span className="text-muted-foreground">探针延迟：</span>{node.probeLatencyMs == null ? "未测" : `${node.probeLatencyMs} ms`}</p>
            <p className="col-span-2 break-all"><span className="text-muted-foreground">延迟路径：</span>{node.probePath ? `${node.name} → ${node.probePath}` : "未测"}</p>
            <p><span className="text-muted-foreground">采样时间：</span>{node.sampledAt ? time(node.sampledAt) : "未测"}</p>
            <p><span className="text-muted-foreground">列表更新时间：</span>{response?.updatedAt ? time(response.updatedAt) : "未测"}</p>
          </div>
        </>
      ) : (
        <p role="status" className="text-[11px] text-muted-foreground">
          {readFailure || (!response ? "正在读取探针数据" : !response.configured ? "请先配置 Komari 探针" : "当前设备没有唯一对应的探针节点")}
        </p>
      )}
    </div>
  );
}
