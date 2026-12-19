import type { KernelSnapshot, MachineNodeConfig } from "../shared/protocol";
import {
  sustainedAbove,
  trayMemoryLabel,
  trayMenu,
  trayPresentation,
  trayThreadsFromSnapshot,
  type AppMemory,
  type TrayMemory,
  type TrayMenuActions,
  type TrayPresentation,
  type TrayThread,
} from "../shared/contracts/tray";

export {
  sustainedAbove,
  trayMemoryLabel,
  trayMenu,
  trayPresentation,
  trayThreadsFromSnapshot,
  type AppMemory,
  type TrayMemory,
  type TrayMenuActions,
  type TrayPresentation,
  type TrayThread,
};

export const TRAY_OFFLINE_BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000] as const;

export interface TrayNodeBackoffState {
  failures: number;
  nextRetryAt: number;
}

export class TrayNodeBackoffTracker {
  private readonly states = new Map<string, TrayNodeBackoffState>();
  private readonly scheduleMs: readonly number[];

  constructor(scheduleMs: readonly number[] = TRAY_OFFLINE_BACKOFF_SCHEDULE_MS) {
    this.scheduleMs = scheduleMs.length ? scheduleMs : TRAY_OFFLINE_BACKOFF_SCHEDULE_MS;
  }

  isInBackoff(nodeId: string, now = Date.now()): boolean {
    const state = this.states.get(nodeId);
    return Boolean(state && now < state.nextRetryAt);
  }

  getState(nodeId: string): TrayNodeBackoffState | undefined {
    const state = this.states.get(nodeId);
    return state ? { ...state } : undefined;
  }

  recordFailure(nodeId: string, now = Date.now()): TrayNodeBackoffState {
    const prev = this.states.get(nodeId);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = this.scheduleMs[Math.min(failures - 1, this.scheduleMs.length - 1)]!;
    const next: TrayNodeBackoffState = { failures, nextRetryAt: now + delayMs };
    this.states.set(nodeId, next);
    return { ...next };
  }

  recordSuccess(nodeId: string): void {
    this.states.delete(nodeId);
  }

  markOnline(nodeId: string): boolean {
    return this.states.delete(nodeId);
  }

  clear(): void {
    this.states.clear();
  }
}

const defaultTrayBackoff = new TrayNodeBackoffTracker();

export function markTrayNodeOnline(nodeId: string): boolean {
  return defaultTrayBackoff.markOnline(nodeId);
}

export function resetTrayNodeBackoffForTest(): void {
  defaultTrayBackoff.clear();
}

export interface MultiNodeTrayPollResult {
  threads: TrayThread[];
  succeededNodes: number;
  totalNodes: number;
  failedNodeIds: string[];
  skippedNodeIds: string[];
}

export async function fetchAllNodesTrayThreads(
  listNodes: () => Promise<MachineNodeConfig[]>,
  fetchNodeSnapshot: (node: MachineNodeConfig) => Promise<KernelSnapshot>,
  now = Date.now(),
  opts?: { backoff?: TrayNodeBackoffTracker },
): Promise<MultiNodeTrayPollResult> {
  const nodes = await listNodes();
  if (!nodes.length) {
    throw Error("没有已配置节点");
  }
  const backoff = opts?.backoff ?? defaultTrayBackoff;
  const skippedNodeIds: string[] = [];
  const activeNodes: MachineNodeConfig[] = [];
  for (const node of nodes) {
    if (!node.isLocal && backoff.isInBackoff(node.nodeId, now)) {
      skippedNodeIds.push(node.nodeId);
      continue;
    }
    activeNodes.push(node);
  }
  const results = await Promise.allSettled(
    activeNodes.map(async (node) => ({
      node,
      snapshot: await fetchNodeSnapshot(node),
    })),
  );
  const threads: TrayThread[] = [];
  const failedNodeIds: string[] = [];
  let succeededNodes = 0;
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    const node = activeNodes[i];
    if (res.status === "fulfilled") {
      succeededNodes++;
      if (!node.isLocal) backoff.recordSuccess(node.nodeId);
      const label = (node.label || res.value.snapshot.machine.displayName).slice(0, 128);
      for (const row of trayThreadsFromSnapshot(res.value.snapshot, now)) {
        threads.push({
          ...row,
          nodeId: node.nodeId,
          machineLabel: label,
        });
      }
    } else {
      failedNodeIds.push(node.nodeId);
      if (!node.isLocal) backoff.recordFailure(node.nodeId, now);
    }
  }
  if (succeededNodes === 0) {
    throw Error("所有节点均不可达");
  }
  return { threads, succeededNodes, totalNodes: nodes.length, failedNodeIds, skippedNodeIds };
}

export async function releaseIdleAcrossNodes(
  listNodes: () => Promise<MachineNodeConfig[]>,
  releaseNode: (node: MachineNodeConfig) => Promise<void>,
): Promise<{ totalNodes: number; succeededNodes: number; failedNodeIds: string[] }> {
  const nodes = await listNodes();
  if (!nodes.length) throw Error("释放空闲内存失败");
  const results = await Promise.allSettled(nodes.map((node) => releaseNode(node)));
  const failedNodeIds: string[] = [];
  let succeededNodes = 0;
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === "fulfilled") succeededNodes++;
    else failedNodeIds.push(nodes[i].nodeId);
  }
  if (succeededNodes === 0) throw Error("释放空闲内存失败");
  return { totalNodes: nodes.length, succeededNodes, failedNodeIds };
}

export function startTrayFallback<T>({
  fetchSnapshot,
  onUpdate,
  onUnknown,
  intervalMs = 10000,
}: {
  fetchSnapshot(): Promise<T>;
  onUpdate(snapshot: T): void;
  onUnknown(): void;
  intervalMs?: number;
}) {
  let stopped = false,
    pending = false;
  const tick = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      const value = await fetchSnapshot();
      if (!stopped) onUpdate(value);
    } catch {
      if (!stopped) onUnknown();
    } finally {
      pending = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

type ProcessMetric = { pid: number; type: string; memory?: { workingSetSize?: number } };

export function electronMemory(metrics: ProcessMetric[], ids: { mainPid: number; rendererPid?: number }): AppMemory {
  const bytes = (m?: ProcessMetric) =>
    typeof m?.memory?.workingSetSize === "number" &&
    Number.isFinite(m.memory.workingSetSize) &&
    m.memory.workingSetSize >= 0
      ? m.memory.workingSetSize * 1024
      : undefined;
  const sum = (rows: ProcessMetric[]) => {
    const values = rows.map(bytes).filter((n): n is number => n !== undefined);
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  return {
    mainBytes: bytes(metrics.find((m) => m.pid === ids.mainPid)),
    rendererBytes: bytes(metrics.find((m) => m.pid === ids.rendererPid)),
    gpuBytes: sum(metrics.filter((m) => m.type === "GPU")),
    totalBytes: sum(metrics),
  };
}
