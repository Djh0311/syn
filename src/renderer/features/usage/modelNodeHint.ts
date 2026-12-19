import type { NodeView } from "../../store/nodeConnectionStore";

export function modelNodeHint(node?: NodeView): string | undefined {
  if (!node || node.status === "offline") return "当前机器离线";
  if (node.status === "unauthorized") return "当前机器未授权，请重新连接";
  if (node.status === "reconnecting" && !node.snapshot) return "正在重新连接当前机器";
  if (!node.snapshot) return "等待当前机器返回模型目录";
}
