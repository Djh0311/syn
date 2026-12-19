import type { RemoteConnectionProbeStage, RemoteConnectionProbeResult } from "../shared/remoteClient/transport";

export const probeStageLabels: Record<RemoteConnectionProbeStage | "authentication", string> = {
  authentication: "鉴权",
  snapshot: "快照",
  "ws-ticket": "连接票据",
  websocket: "实时通道握手",
  roundtrip: "双向通信",
};

export function probeFailureStage(report: RemoteConnectionProbeResult) {
  if (report.failedStage !== "authentication") return probeStageLabels[report.failedStage ?? "snapshot"];
  const stage = report.steps.at(-1)?.stage ?? "snapshot";
  return `鉴权（${probeStageLabels[stage]}）`;
}
