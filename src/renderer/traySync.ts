import { z } from "zod";
import { toast } from "sonner";
import { useWorkbench, governanceClient } from "./store/workbenchStore";
import { trayThreadsFromSnapshot, type TrayThread } from "../shared/contracts/tray";
export function startTraySync() {
  const api = window.synDesktop;
  if (!api?.syncTray) return () => {};
  let last = "";
  const sync = () => {
    const threads: TrayThread[] = [];
    for (const node of Object.values(useWorkbench.getState().nodes)) {
      if (node.status !== "online") continue;
      if (node.snapshot) {
        const snapshotAt = node.snapshotObservedAt ? Date.parse(node.snapshotObservedAt) : Date.now();
        const refNow = Number.isFinite(snapshotAt) ? snapshotAt : Date.now();
        threads.push(
          ...trayThreadsFromSnapshot(node.snapshot, refNow).map((t) => ({
            ...t,
            nodeId: node.config.nodeId,
            machineLabel: node.config.label.slice(0, 128),
          })),
        );
      }
    }
    const next = JSON.stringify(threads);
    if (last !== next) { last = next; void api.syncTray(threads).catch(() => { last = ""; }); }
  };
  sync();
  const unsubscribe = useWorkbench.subscribe(sync);
  let releasing = false;
  const off = api.onReleaseIdle(() => {
    if (releasing) return;
    releasing = true;
    window.dispatchEvent(new Event("syn:release-idle-memory"));
    void Promise.allSettled(Object.values(useWorkbench.getState().nodes).filter(n => n.status === "online").map(n =>
      governanceClient(n.config.nodeId).request("/api/ops/memory/release-idle", z.unknown(), { method: "POST", signal: AbortSignal.timeout(30000) }),
    )).then(results => { if (results.some(r => r.status === "rejected")) toast.error("部分节点未能释放空闲内存"); }).finally(() => { releasing = false; });
  });
  return () => { unsubscribe(); off(); };
}
