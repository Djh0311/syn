import { entryLabel } from "../../store/gatewayLabels";
import { useCallback, useState } from "react";
import { ChevronRight, Puzzle } from "lucide-react";
import { toast } from "sonner";
import * as api from "../../store/workbenchStore";
import { ProviderBrandIcon } from "../BrandIcons";
import { SelectMenu, Btn, Tag, cn } from "../../ui";
import { AlertBanner } from "../../ui";

export { strategies } from "./RoutingStrategyCards";

export function MachineSelector({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const nodes = api.useWorkbench((s) => s.nodes);
  return (
    <SelectMenu
      ariaLabel="选择机器"
      placeholder="选择机器"
      value={value}
      onChange={onChange}
      options={Object.values(nodes).map((n) => ({
        value: n.config.nodeId,
        label: n.config.label + " · " + api.statusLabel[n.status],
      }))}
    />
  );
}

export function PluginStatusCard({ nodeId, revision, online }: { nodeId: string; revision: number; online: boolean }) {
  const [localRevision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const status = api.useNodeRead(
    online && nodeId ? nodeId : "",
    revision + localRevision,
    useCallback((signal) => api.governanceClient(nodeId).getPluginStatuses(signal), [nodeId]),
  );
  async function collect() {
    setBusy(true);
    try {
      const result = await api.governanceClient(nodeId).collectPluginUsage();
      if (result.results.some((row) => row.ok && row.wrote)) {
        api.applyWorkbenchEvent(nodeId, { type: "gateway-updated", at: new Date().toISOString() });
      }
      const failed = result.results.filter((row) => !row.ok).length;
      if (failed) toast.error(failed + " 项额度采集失败，其余来源不受影响");
      else if (result.results.some((row) => row.ok && row.wrote)) toast.success("已刷新订阅插件或原生账号额度");
      else toast.info("未取得新额度");
    } catch (error) {
      toast.error(api.errorLabel(error));
    } finally {
      setRevision((v) => v + 1);
      setBusy(false);
    }
  }
  const labels = { idle: "空闲", running: "运行中", degraded: "部分异常", stopped: "已停止" };
  const plugins = status?.data?.plugins ?? [];
  const troubled = plugins.filter((p) => p.state === "degraded" || p.state === "stopped").length;
  return (
    <details className="group/inner rounded-lg hairline bg-card" data-testid="plugin-status">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-xs font-medium">
        <ChevronRight size={13} className="text-muted-foreground transition-transform group-open/inner:rotate-90" />
        <Puzzle size={13} className="text-muted-foreground" />
        订阅插件运行状态
        {plugins.length > 0 && <Tag>{plugins.length} 个</Tag>}
        {troubled > 0 && <Tag className="border-warn/40 text-warn">{troubled} 个异常</Tag>}
      </summary>
      <div className="space-y-2 border-t px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">各插件独立运行，互不影响</span>
          <Btn
            variant="outline"
            size="xs"
            loading={busy}
            disabled={!online || !status?.data}
            onClick={() => void collect()}
            title="重新读取各订阅插件和账号的额度"
          >
            刷新插件额度
          </Btn>
        </div>
        {!online ? (
          <p className="text-xs text-muted-foreground">机器离线，暂无法读取插件状态</p>
        ) : status?.error ? (
          <AlertBanner
            variant="warning"
            action={
              <Btn size="xs" variant="outline" onClick={() => setRevision((v) => v + 1)}>
                重试
              </Btn>
            }
          >
            插件状态读取失败：{status.error}
          </AlertBanner>
        ) : !status ? (
          <p className="text-xs text-muted-foreground">正在读取插件状态…</p>
        ) : null}
        {status?.data?.plugins.length === 0 && <p className="text-xs text-muted-foreground">这台机器还没有安装订阅插件</p>}
        <div className="grid gap-1.5 sm:grid-cols-2">
          {plugins.map((worker) => (
            <div
              key={worker.source}
              className="flex flex-wrap items-center gap-2 rounded-md bg-sidebar/60 px-2 py-1.5 text-xs"
              title={worker.pid == null ? "未运行" : "进程号 " + worker.pid}
            >
              <ProviderBrandIcon id={worker.source} className="size-3.5" />
              <span className="font-medium">{entryLabel(worker.source)}</span>
              <Tag className={worker.state === "degraded" || worker.state === "stopped" ? "border-warn/40 text-warn" : ""}>
                {labels[worker.state]}
              </Tag>
              <span className="ml-auto text-[11px] text-muted-foreground">
                超时 {worker.timeoutCount} · 崩溃 {worker.crashCount}
              </span>
            </div>
          ))}
        </div>
      </div>
    </details>
  );
}
