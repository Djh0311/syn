import { useEffect, useMemo, useState } from "react";
import { ArrowUpCircle } from "lucide-react";
import { normalizeBrandId } from "../../shared/brandCatalog";
import {
  MANAGED_AGENT_METADATA,
  type AgentUpdatesSnapshot,
  type ManagedAgentFamily,
} from "../../shared/contracts/agentUpdates";
import * as api from "../store/workbenchStore";
import { Btn, Dot, Modal, SelectMenu, cn } from "../ui";
import { AgentAutoUpgradeCard } from "./AgentAutoUpgradeCard";

const MANAGED_FAMILIES = new Set<ManagedAgentFamily>(MANAGED_AGENT_METADATA.map((m) => m.family));
const FAMILY_SHORT_LABELS: Record<ManagedAgentFamily, string> = {
  agy: "AGY",
  codex: "Codex",
  claude: "Claude",
  devin: "Devin",
  opencode: "OpenCode", omp: "OMP",
  pi: "Pi",
};

export function resolveManagedAgentFamily(channel?: string | null): ManagedAgentFamily | null {
  if (!channel || channel === "overview" || channel === "all-accounts" || channel === "apikey") return null;
  const canonical = normalizeBrandId(channel);
  return MANAGED_FAMILIES.has(canonical as ManagedAgentFamily) ? (canonical as ManagedAgentFamily) : null;
}

export function AgentUpgradeTrigger({
  nodeId,
  activeChannel,
  className,
}: {
  nodeId: string;
  activeChannel?: string;
  className?: string;
}) {
  const nodes = api.useWorkbench((s) => s.nodes);
  const nodeList = Object.values(nodes);
  const [open, setOpen] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState(nodeId);
  const [snapshotByNode, setSnapshotByNode] = useState<Record<string, AgentUpdatesSnapshot | null>>({});

  useEffect(() => {
    if (!open) setSelectedNodeId(nodeId);
  }, [nodeId, open]);

  const effectiveNodeId =
    selectedNodeId && nodes[selectedNodeId]
      ? selectedNodeId
      : nodeId && nodes[nodeId]
        ? nodeId
        : nodeList.find((n) => n.status === "online")?.config.nodeId ?? nodeList[0]?.config.nodeId ?? "";

  const targetOnline = Boolean(effectiveNodeId && nodes[effectiveNodeId]?.status === "online");
  const focusFamily = resolveManagedAgentFamily(activeChannel);

  useEffect(() => {
    if (!effectiveNodeId || !targetOnline) return;
    let alive = true;
    void Promise.resolve()
      .then(() => api.invokeCapability(effectiveNodeId, "agent_updates_status", {}))
      .then((res) => {
        if (!alive) return;
        setSnapshotByNode((prev) => ({ ...prev, [effectiveNodeId]: res.result as AgentUpdatesSnapshot }));
      })
      .catch(() => {
        /* Keep trigger visible even when status prefetch fails. */
      });
    return () => {
      alive = false;
    };
  }, [effectiveNodeId, targetOnline]);

  const activeSnapshot = effectiveNodeId ? snapshotByNode[effectiveNodeId] : null;
  const hasUpdates = useMemo(() => {
    const items = activeSnapshot?.items ?? [];
    const relevant = focusFamily ? items.filter((i) => i.family === focusFamily) : items;
    return relevant.some((i) => i.updateAvailable && !i.locked);
  }, [activeSnapshot, focusFamily]);

  const buttonLabel = focusFamily ? `${FAMILY_SHORT_LABELS[focusFamily]} 升级` : "Agent 升级";
  const selectedNode = effectiveNodeId ? nodes[effectiveNodeId] : undefined;

  return (
    <>
      <Btn
        size="xs"
        variant="outline"
        data-testid="usage-agent-upgrade-trigger"
        title={
          focusFamily
            ? `打开 Agent 升级管理面板并定位 ${FAMILY_SHORT_LABELS[focusFamily]}`
            : "打开 Agent 与 ACP 版本升级管理面板"
        }
        onClick={() => {
          setSelectedNodeId(nodeId);
          setOpen(true);
        }}
        className={cn("relative", className)}
      >
        <ArrowUpCircle size={12} aria-hidden className="text-muted-foreground" />
        <span>{buttonLabel}</span>
        {hasUpdates && (
          <span
            data-testid="usage-agent-upgrade-dot"
            aria-label="有可升级版本"
            className="inline-block size-1.5 rounded-full bg-warn"
          />
        )}
      </Btn>

      <Modal
        open={open}
        wide
        title="Agent 与 ACP 版本升级"
        onClose={() => setOpen(false)}
      >
        <div className="space-y-3" data-testid="agent-upgrade-modal-body">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg hairline bg-secondary/45 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Dot c={selectedNode?.status === "online" ? "bg-ok" : "bg-warn"} />
              <span className="font-medium text-foreground">目标机器</span>
              {nodeList.length <= 1 && (
                <span className="text-muted-foreground" data-testid="agent-upgrade-target-label">
                  {selectedNode?.config.label ?? "未连接机器"}
                  {selectedNode && selectedNode.status !== "online" ? " · 离线" : ""}
                </span>
              )}
            </div>
            {nodeList.length > 1 && (
              <SelectMenu
                size="xs"
                ariaLabel="选择升级目标机器"
                value={effectiveNodeId}
                onChange={setSelectedNodeId}
                options={nodeList.map((n) => ({
                  value: n.config.nodeId,
                  label:
                    n.config.label +
                    (n.config.isLocal ? "（本机）" : "") +
                    (n.status !== "online" ? " · 离线" : ""),
                }))}
              />
            )}
          </div>

          {effectiveNodeId ? (
            <AgentAutoUpgradeCard
              nodeId={effectiveNodeId}
              focusFamily={focusFamily}
              onSnapshotChange={(next) =>
                setSnapshotByNode((prev) => ({ ...prev, [effectiveNodeId]: next }))
              }
            />
          ) : (
            <p className="text-xs text-muted-foreground">暂无已连接的机器，请先连接节点后再管理 Agent 升级。</p>
          )}
        </div>
      </Modal>
    </>
  );
}
