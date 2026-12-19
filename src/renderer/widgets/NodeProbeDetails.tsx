import { formatTime } from "../ui";
import type { NodeObservation } from "../store/workbenchStore";

const guidance = {
  address_restricted: "这个地址不允许连接，请改用本机地址或你信任的内网地址。",
  unreachable: "连不上这台机器：可能网络断了，或者机器上的 Syn 没有运行。",
  auth_failed: "连接口令不对或已失效，请点「编辑」重新填写口令。",
  protocol_error: "这个地址上运行的不是 Syn，或者两边版本不兼容，请检查端口和版本。",
};
export function NodeProbeDetails({ probe }: { probe?: NodeObservation }) {
  const time = (value?: string | null) => value ? formatTime(value) : "";
  return (
    <span className="block break-words text-xs text-muted-foreground" title={probe?.checkedAt ? "最近检查：" + time(probe.checkedAt) : undefined}>
      最近连通检测：{probe?.lastProbedAt ? time(probe.lastProbedAt) : "尚未检测"}
      {probe?.cachedAt && <> · 状态记录于 {time(probe.cachedAt)}</>}
      {probe?.failureKind && (
        <span className="block text-warn">{guidance[probe.failureKind]}</span>
      )}
    </span>
  );
}
