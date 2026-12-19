import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import type { GatewayMcpConnection } from "../../../shared/protocol";
import * as workbenchApi from "../../store/workbenchStore";
import { Btn } from "../../ui";

export interface McpTransportConflict {
  localTransport: "stdio";
  remoteTransport: "http" | "sse";
  remoteUrl: string;
  remoteEnabled: boolean;
  updatedAt: string;
}

function formatSafeHostPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function McpTransportConflictBanner({
  nodeId,
  connection,
  available,
  onAligned,
}: {
  nodeId: string;
  connection: GatewayMcpConnection & { transportConflict?: McpTransportConflict };
  available: boolean;
  onAligned: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const conflict = connection.transportConflict;
  if (!conflict) return null;

  const remoteLabel = conflict.remoteTransport.toUpperCase();
  const safeHostPath = formatSafeHostPath(conflict.remoteUrl);

  async function handleAlign() {
    if (busy || !available) return;
    setBusy(true);
    try {
      await workbenchApi.invokeCapability(nodeId, "gateway_mcp_align_remote", { id: connection.id });
      toast.success(`已将 ${connection.name} 对齐为远端 ${remoteLabel}`);
      onAligned();
    } catch (err) {
      toast.error(workbenchApi.errorLabel(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid={`mcp-transport-conflict-${connection.id}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] text-foreground"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-warn">
        <AlertTriangle size={12} className="shrink-0" aria-hidden />
        <span className="truncate" title={`${connection.name}：本机 stdio vs 远端 ${remoteLabel} (${safeHostPath})`}>
          两端传输方式不同：本机为本地命令（stdio），另一端为远端 {remoteLabel}（{safeHostPath}）
        </span>
      </span>
      <Btn size="xs" variant="outline" data-testid={`mcp-align-remote-${connection.id}`} loading={busy} disabled={!available || busy} onClick={() => void handleAlign()}>
        两端传输方式不同 · 一键对齐为远端 {remoteLabel}
      </Btn>
    </div>
  );
}
