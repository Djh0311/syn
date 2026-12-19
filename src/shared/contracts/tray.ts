import { formatBytes } from "../format";
import type { KernelSnapshot } from "../protocol";

export type TrayThreadStatus = "running" | "approval" | "error";

export interface TrayThread {
  nodeId: string;
  threadId: string;
  title: string;
  status: TrayThreadStatus;
  machineLabel?: string;
}

export interface AppMemory {
  mainBytes?: number;
  rendererBytes?: number;
  gpuBytes?: number;
  totalBytes?: number;
}

export interface TrayMemory {
  desktopBytes?: number;
  kernelBytes?: number;
  agentBytes?: number;
  agentCount?: number;
  machineLabel?: string;
  observedAt?: string;
  error?: string;
}

export interface TrayPresentation {
  title: string;
  tooltip: string;
  status: string;
}

export interface TrayMenuActions {
  open(): void;
  spotlight(): void;
  mascot?: () => void;
  mascotVisible?: boolean;
  release(): void;
  quit(): void;
  locate(t: TrayThread): void;
}

export function trayPresentation(threads: TrayThread[], unknown = false): TrayPresentation {
  if (unknown) return { title: "Syn", tooltip: "Syn · 状态未知（主窗口已关闭）", status: "状态未知（主窗口已关闭）" };
  const running = threads.filter((t) => t.status === "running").length;
  const approval = threads.filter((t) => t.status === "approval").length;
  const status = `${running} 跑中 · ${approval} 待批`;
  return { title: running || approval ? `Syn · ${status}` : "Syn", tooltip: `Syn · ${status}`, status };
}

function formatObservedTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function trayMemoryLabel(memory: TrayMemory = {}): string {
  const format = (n?: number) => (n === undefined ? "—" : formatBytes(n));
  const prefix = memory.machineLabel ? `[${memory.machineLabel}] ` : "";
  const observedTime = formatObservedTime(memory.observedAt);
  const timeSuffix = observedTime ? ` · 读于 ${observedTime}` : "";
  if (memory.error) {
    const hasPrevious =
      memory.kernelBytes !== undefined || memory.agentBytes !== undefined || memory.desktopBytes !== undefined;
    if (!hasPrevious) {
      return `${prefix}内存读取失败：${memory.error}${timeSuffix}`;
    }
    const parts = [memory.desktopBytes, memory.kernelBytes, memory.agentBytes];
    const total = parts.every((n) => n !== undefined) ? parts.reduce<number>((a, b) => a + b!, 0) : undefined;
    return `${prefix}内存 ≈ ${format(total)}（桌面 ${format(memory.desktopBytes)} · 主服务 ${format(memory.kernelBytes)} · Agent ${memory.agentCount ?? "—"} 个 ${format(memory.agentBytes)}）· 刷新失败：${memory.error}${timeSuffix}`;
  }
  const parts = [memory.desktopBytes, memory.kernelBytes, memory.agentBytes];
  const total = parts.every((n) => n !== undefined) ? parts.reduce<number>((a, b) => a + b!, 0) : undefined;
  return `${prefix}内存 ≈ ${format(total)}（桌面 ${format(memory.desktopBytes)} · 主服务 ${format(memory.kernelBytes)} · Agent ${memory.agentCount ?? "—"} 个 ${format(memory.agentBytes)}）${timeSuffix}`;
}

export function trayMenu(
  threads: TrayThread[],
  actions: TrayMenuActions,
  memory: TrayMemory = {},
  unknown = false,
): { label: string; enabled?: boolean; click?: () => void }[] {
  return [
    { label: trayPresentation(threads, unknown).tooltip, enabled: false },
    { label: trayMemoryLabel(memory), enabled: false },
    ...threads.slice(0, 30).map((t) => ({
      label: `${t.status === "running" ? "跑中" : t.status === "approval" ? "待批" : "报错"} · ${t.machineLabel ? `[${t.machineLabel}] ` : ""}${t.title}`,
      click: () => actions.locate(t),
    })),
    { label: "释放空闲内存", click: actions.release },
    { label: "打开主窗口", click: actions.open },
    { label: "唤起悬浮窗 Spotlight", click: actions.spotlight },
    ...(actions.mascot ? [{ label: actions.mascotVisible ? "隐藏桌面小桌宠" : "显示桌面小桌宠", click: actions.mascot }] : []),
    { label: "退出", click: actions.quit },
  ];
}

export function trayThreadsFromSnapshot(snapshot: KernelSnapshot, _now = Date.now()): TrayThread[] {
  const approvals = new Set(snapshot.pendingApprovals.map((a) => a.threadId));
  return snapshot.threads.flatMap((t) => {
    const status: TrayThreadStatus | undefined = approvals.has(t.threadId)
      ? "approval"
      : t.status === "running"
        ? "running"
        : t.status === "error" && !t.archived
          ? "error"
          : undefined;
    return status
      ? [
          {
            nodeId: snapshot.machine.machineId,
            threadId: t.threadId,
            title: t.title.slice(0, 512),
            status,
            machineLabel: snapshot.machine.displayName.slice(0, 128),
          },
        ]
      : [];
  });
}

export function sustainedAbove(samples: (number | undefined)[], threshold: number, n: number): boolean {
  return (
    n > 0 &&
    samples.length >= n &&
    samples.slice(-n).every((v) => v !== undefined && Number.isFinite(v) && v >= threshold)
  );
}
