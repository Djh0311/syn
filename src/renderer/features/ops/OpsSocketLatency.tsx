import { useStore } from "zustand";
import { heartbeatLatencyStore } from "../../store/nodeConnectionStore";

export function OpsSocketLatency({
  nodeId,
  peer,
  compact = false,
}: {
  nodeId: string;
  peer: string;
  compact?: boolean;
}) {
  const sample = useStore(heartbeatLatencyStore, (samples) => samples[nodeId]);
  return (
    <div
      className={compact
        ? "flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
        : "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border bg-background/50 px-3 py-2 text-xs text-muted-foreground"}
      data-testid={`socket-latency-${nodeId}`}
    >
      <span className="font-medium text-foreground">WebSocket 往返</span>
      <span className="truncate">本机 → {peer}</span>
      {sample && Date.now() - sample.sampledAt < 90_000 ? (
        <>
          <strong className="text-foreground">{Math.round(sample.rttMs)} ms</strong>
          <span>采样时间 {new Date(sample.sampledAt).toLocaleString()}</span>
        </>
      ) : (
        <span>延迟未测</span>
      )}
    </div>
  );
}
