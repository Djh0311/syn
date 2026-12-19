import { resolveThreadUnifiedStatus } from "../../store/threadActivityState";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  OpsComputeStatusResponse,
  OpsKomariResponse,
  type FleetDeviceDetail,
  type OpsKomariNodeItem,
  type OpsMachineIds,
  type UnifiedScheduleEntry,
} from "../../../shared/protocol";
import { RemoteHttpError, type RemoteKernelClient } from "../../../shared/remoteClient";
import { errorLabel, governanceClient, useNodeRead, useWorkbench, type NodeView } from "../../store/workbenchStore";
import { freshnessAt, freshnessLabel } from "./FleetScanStatus";
import { toneBorder, toneText, type Tone } from "./OpsCharts";
import { humanizeScheduleStatus } from "../../widgets/opsHumanize";
import { Btn, Card, cn, formatTime, useConfirm, type ConfirmOptions } from "../../ui";

export const opsTabs = ["机器与算力", "监控与告警", "备份与维护"] as const;
export type OpsTab = (typeof opsTabs)[number];
export type OpsMachineId = (typeof OpsMachineIds)[number];
export type ServiceLogKind = "systemd-system" | "systemd-user" | "docker" | "launchd";

const LEGACY_OPS_TAB_MAP: Record<string, OpsTab> = {
  "主机与机器": "机器与算力",
  "机器与算力": "机器与算力",
  "监控图表": "监控与告警",
  "告警与证书": "监控与告警",
  "监控与告警": "监控与告警",
  "定时与后台": "备份与维护",
  "备份与日志": "备份与维护",
  "备份与维护": "备份与维护",
};

export function normalizeOpsTab(v: unknown): OpsTab | undefined {
  if (typeof v !== "string") return undefined;
  return LEGACY_OPS_TAB_MAP[v];
}

export const isOpsTab = (v: unknown): v is OpsTab => typeof v === "string" && (opsTabs as readonly string[]).includes(v);

export interface OpsLogPreset {
  host: OpsMachineId;
  kind: ServiceLogKind;
  target: string;
  seq: number;
}

export type OpenServiceLogFn = (preset: {
  host: OpsMachineId;
  kind: ServiceLogKind;
  target: string;
}) => void;

export type Panel = { id: string };

export const options = (values: readonly string[], labels: Record<string, string> = {}) =>
  values.map((value) => ({ value, label: labels[value] ?? value }));

export const time = (value: string | null | undefined) => (value ? formatTime(value) : "暂无记录");

export const maybeTime = (value: string | null | undefined) => {
  if (!value) return "未知";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? formatTime(parsed) : value;
};

export function bytes(n: number | null | undefined) {
  if (n == null) return "未知";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (i ? v.toFixed(1) : String(v)) + " " + units[i];
}

export function safeGovernanceClient(nodeId: string): RemoteKernelClient | undefined {
  if (!nodeId || typeof governanceClient !== "function") return undefined;
  try {
    return governanceClient(nodeId);
  } catch {
    return undefined;
  }
}

export function isGavelRequiredError(error: unknown): boolean {
  return error instanceof RemoteHttpError && (error.status === 428 || error.code === "GAVEL_REQUIRED");
}

export function formatTransport(transport: string | undefined): string {
  if (!transport) return "本机";
  if (transport === "local" || transport === "local-cli") return "本机";
  if (transport === "direct") return "直连";
  if (transport === "tailscale" || transport === "http-tailscale") return "Tailscale";
  return transport;
}

export function Section({
  title,
  hint,
  right,
  children,
  className,
}: {
  title: ReactNode;
  hint?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("space-y-2.5 p-3.5", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[13px] font-medium">{title}</h2>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
        {right && <div className="ml-auto flex flex-wrap items-center gap-1.5">{right}</div>}
      </div>
      {children}
    </Card>
  );
}

/** Rounded chip used for service groups, ports and diffs. */
export function Pill({ children, tone, title }: { children: ReactNode; tone?: Tone; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center rounded-full hairline px-2 py-0.5 text-[11px]",
        tone
          ? cn(
              toneText[tone],
              toneBorder[tone],
              tone === "ok" ? "bg-ok/10" : tone === "bad" ? "bg-destructive/10" : tone === "warn" ? "bg-warn/10" : "",
            )
          : "text-foreground/90",
      )}
    >
      {children}
    </span>
  );
}

export function useProbeRead<T>(id: string, read: (api: RemoteKernelClient) => Promise<T>) {
  const [sample, setSample] = useState(Date.now);
  const result = useRead(id, read, sample);
  useEffect(() => {
    const update = () => { if (!document.hidden) setSample(Date.now()); };
    // The shared cache TTL starts on receipt. Schedule the next poll from receipt too.
    const timer = result ? window.setTimeout(update, 15_000) : undefined;
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [result]);
  return { sample, result };
}

export function KomariLink({ url }: { url?: string | null }) {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return <a className="text-xs text-primary hover:underline" href={parsed.href} target="_blank" rel="noopener noreferrer"
    onClick={(event) => {
      if (!window.synDesktop?.openExternal) return;
      event.preventDefault();
      void window.synDesktop.openExternal(parsed.href).catch(() => toast.error("无法打开 Komari 面板"));
    }}>打开 Komari 面板 ↗</a>;
}

export function useRead<T>(id: string, read: (api: RemoteKernelClient) => Promise<T>, refreshSeq = 0) {
  const version = useWorkbench((s) => s.opsVersion);
  return useNodeRead(
    id,
    version + refreshSeq,
    useCallback(() => read(governanceClient(id)), [id, read]),
  );
}

export function Result<T>({
  result,
  children,
  loading = "正在读取…",
}: {
  result: { data?: T; error?: string } | undefined;
  children: (data: T) => ReactNode;
  loading?: string;
}) {
  return result?.data !== undefined ? (
    <>{children(result.data)}</>
  ) : (
    <p role="status" className={cn("text-xs", result?.error ? "text-destructive" : "text-muted-foreground")}>
      {result?.error ?? loading}
    </p>
  );
}

export function Action({
  children,
  run,
  title,
  done,
  confirm,
  variant = "outline",
  disabled,
}: {
  children: string;
  run: () => Promise<unknown>;
  title?: string;
  /** Success toast; defaults to 「…完成」. */
  done?: string;
  /** Ask first for actions that drop saved data. */
  confirm?: ConfirmOptions;
  variant?: "outline" | "danger" | "ghost";
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmUi, ask] = useConfirm();
  return (
    <>
      <Btn
        variant={variant}
        loading={busy}
        disabled={disabled}
        title={title}
        onClick={async () => {
          if (confirm && !(await ask(confirm))) return;
          setBusy(true);
          try {
            await run();
            toast.success(done ?? children + "完成");
          } catch (e) {
            toast.error(errorLabel(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {children}
      </Btn>
      {confirmUi}
    </>
  );
}

export const readDevices = (api: RemoteKernelClient) => api.opsDevices();
export const readRemoteMachines = (api: RemoteKernelClient) =>
  typeof api.opsRemoteMachinesList === "function"
    ? api.opsRemoteMachinesList()
    : Promise.resolve({ machines: [] });
export const readSchedules = (api: RemoteKernelClient): Promise<UnifiedScheduleEntry[]> => api.opsSchedules();

export const readKomari = (api: RemoteKernelClient, refresh = false) =>
  typeof api.request === "function"
    ? api.request(`/api/ops/komari${refresh ? "?refresh=1" : ""}`, OpsKomariResponse)
    : Promise.resolve({ configured: false, reachable: false, url: null, nodes: [], updatedAt: new Date().toISOString() });

export const readComputeStatus = (api: RemoteKernelClient, refresh = false) =>
  typeof api.request === "function"
    ? api.request(`/api/ops/compute-status${refresh ? "?refresh=1" : ""}`, OpsComputeStatusResponse)
    : Promise.resolve({
        g4: { configured: false, reachable: false, balance: null, accountRate: null, pools: [], updatedAt: new Date().toISOString() },
        simularBox: { configured: false, reachable: false, boxes: [], updatedAt: new Date().toISOString() },
        instabox: { configured: false, reachable: false, instances: [], updatedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      });

/** Left color strip of a server card: yellow when something is wrong, gray when never / not recently scanned. */
export function serverTone(d: Pick<FleetDeviceDetail, "scannedAt" | "issues" | "status">, now: number): Tone {
  if (!d.scannedAt) return "idle";
  if (d.issues.length || d.status === "issue") return "warn";
  return freshnessAt(d.scannedAt, now) === freshnessLabel.fresh ? "ok" : "idle";
}

export function runTone(status: string | null | undefined): Tone {
  return humanizeScheduleStatus(status)?.tone ?? "idle";
}

export function extractSelectedInboxAlertKey(id: string, nodeIds: readonly string[]): string {
  for (const prefix of ["ops-alert:", "missed-job:"]) {
    if (!id.startsWith(prefix)) continue;
    const rest = id.slice(prefix.length);
    const scopes = prefix === "ops-alert:" ? ["shared", ...nodeIds] : nodeIds;
    for (const scope of scopes) {
      if (rest.startsWith(scope + ":")) {
        const key = rest.slice(scope.length + 1);
        return prefix === "missed-job:" && !key.startsWith("job:") ? `job:${key}` : key;
      }
    }
    const colon = rest.indexOf(":");
    const fallback = colon >= 0 ? rest.slice(colon + 1) : rest;
    return prefix === "missed-job:" && !fallback.startsWith("job:") ? `job:${fallback}` : fallback;
  }
  return id;
}

export function isBackupOpsAlertKey(key: string): boolean {
  return /^(?:backup:|restic:|job:backup)/i.test(key);
}

/** Strip Markdown syntax, backticks, links and table pipes into a single plain-text line. */
export function stripMarkdownText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, " "))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2")
    .replace(/^\s*(?:#{1,6}\s+|[>*•●\-]+\s*)+/g, "")
    .replace(/^\s*\|+/, "")
    .replace(/\|+\s*$/, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const GENERIC_SERVICE_GROUPS = new Set(["已登记", "未分组", "core", "edge", "services", "default", "other", "notes"]);

/** Extract a concise, backtick-free label for a service row to fit on a single-line card footer. */
export function extractShortServiceLabel(raw: string, maxLen = 22): string {
  const plain = stripMarkdownText(raw);
  if (!plain) return "";

  const systemdMatch = /^([a-zA-Z0-9_][a-zA-Z0-9_.@-]*\.(?:service|timer|socket|target|plist))\b(?:\s+(?:loaded|active|inactive|failed)\b)?/i.exec(
    plain,
  );
  let label = systemdMatch ? systemdMatch[1] : "";

  if (!label) {
    const dockerMatch = /^([a-zA-Z0-9_][a-zA-Z0-9_.-]*)\s+[a-z0-9._/-]+:[a-z0-9._-]+(?:\s|$)/i.exec(plain);
    if (dockerMatch) label = dockerMatch[1];
  }

  if (!label) {
    const head = plain
      .split(/\s+[—–-]{1,2}\s+|：\s*|:\s+|\s+·\s+|[，。；;]/)[0]
      ?.trim() ?? plain;
    // Drop verbose parenthetical unit echoes when a clear name precedes them (e.g. "web-api (web-api.service)").
    const beforeParen = head.replace(/\s*[（(][^()（）]{3,}[)）]\s*$/, "").trim();
    label = beforeParen.length >= 2 ? beforeParen : head;
  }

  label = label.replace(/^[*_~\s]+|[*_~\s]+$/g, "");
  if (!label) return "";
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

/** Produce up to `maxItems` deduplicated short service highlights from a device's service map. */
export function summarizeDeviceServices(
  services: Record<string, string[]> | undefined,
  maxItems = 3,
): string[] {
  if (!services) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  for (const [group, items] of Object.entries(services)) {
    const cleanGroup = stripMarkdownText(group);
    for (const item of items) {
      if (out.length >= maxItems) return out;
      const short = extractShortServiceLabel(item);
      if (short && !/^https?:\/\//i.test(short)) {
        push(short);
      } else if (cleanGroup && !GENERIC_SERVICE_GROUPS.has(cleanGroup.toLowerCase())) {
        push(cleanGroup.length > 22 ? `${cleanGroup.slice(0, 21)}…` : cleanGroup);
      }
    }
  }
  return out;
}

const LOCAL_DESKTOP_IDS = new Set(["mac", "macos", "darwin", "win-wsl", "wsl", "windows-tasks", "local", "localhost"]);
function extractNonLoopbackHost(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const host = new URL(baseUrl).hostname.trim().toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1") return null;
    return host;
  } catch {
    return null;
  }
}

const PROBE_TRAILING_PAREN_RE = /[（(]\s*([^()（）]+?)\s*[)）]\s*$/;
const PROBE_EDGE_DECOR_RE =
  /^[\p{Regional_Indicator}\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\s]+|[\p{Regional_Indicator}\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\s]+$/gu;

function extractProbeParenTag(name?: string | null): string {
  const m = PROBE_TRAILING_PAREN_RE.exec(name?.trim() ?? "");
  return m?.[1]?.trim().toLowerCase() ?? "";
}

function stripProbeDisplayName(name?: string | null): string {
  const withoutParen = (name ?? "").trim().replace(PROBE_TRAILING_PAREN_RE, "").trim();
  return withoutParen.replace(PROBE_EDGE_DECOR_RE, "").trim().toLowerCase();
}

const HOME_WINDOWS_EXCLUDE_RE = /\b(?:wsl|vps|cloud|server)\b|云服务器/i;
const HOME_WINDOWS_NAME_RE = /(?:家里主机|家里电脑|家里台式|家庭主机|家庭电脑|家用主机|主力台式|windows\s*宿主)/i;
const HOME_WINDOWS_SLUG_RE =
  /(?:^|[\s(（_-])(?:win-(?:desktop|home|pc|host|workstation|laptop|\d{4,5}[a-z0-9]{0,3})|home-pc|desktop-win)(?:$|[\s)）_-])/i;

/** Whether a Komari probe reports metrics for the home Windows desktop host rather than a WSL-only probe or cloud VPS. */
export function isWindowsHostProbe(probe?: Pick<OpsKomariNodeItem, "id" | "name"> | null): boolean {
  if (!probe) return false;
  const name = probe.name?.trim() ?? "";
  const id = probe.id?.trim() ?? "";
  const combined = `${name} ${id}`;
  if (HOME_WINDOWS_EXCLUDE_RE.test(combined) || id.toLowerCase() === "win-wsl") return false;
  return HOME_WINDOWS_NAME_RE.test(name) || HOME_WINDOWS_SLUG_RE.test(combined);
}

/** Resolve all claims together. A name must never steal a stronger ID match. */
export function assignProbes(nodes: NodeView[], fleet: FleetDeviceDetail[], owner: string, probes: OpsKomariNodeItem[]) {
  const norm = (v?: string | null) => v?.trim().toLowerCase() ?? "";
  const candidates = new Map<string, string[][]>();
  for (const node of nodes) {
    const d = findFleetDeviceForSynNode(node, fleet, owner);
    const m = node.snapshot?.machine;
    candidates.set(node.config.nodeId, [
      [m?.machineId, node.config.nodeId, d?.id].map(norm),
      [m?.hostname, extractNonLoopbackHost(node.config.baseUrl), d?.host].map(norm),
      [m?.displayName, node.config.label, d?.name].map(norm),
    ]);
  }
  for (const d of fleet) {
    if (!isSynDesktopDevice(d, nodes, fleet, owner)) {
      candidates.set(d.id, [[norm(d.id)], [norm(d.host)], [norm(d.name)]]);
    }
  }
  const matches = new Map<string, OpsKomariNodeItem>();
  const remaining = new Set(probes);
  const runTier = (matchValues: (groups: string[][]) => Set<string>, probeKey: (probe: OpsKomariNodeItem) => string) => {
    const claims = new Map<OpsKomariNodeItem, string | null>();
    for (const [key, groups] of candidates) {
      const values = matchValues(groups);
      if (!values.size) continue;
      const possible = [...remaining].filter((probe) => {
        const pk = probeKey(probe);
        return Boolean(pk && values.has(pk));
      });
      if (!possible.length) continue;
      candidates.delete(key);
      for (const probe of possible) {
        claims.set(probe, possible.length === 1 && !claims.has(probe) ? key : null);
      }
    }
    for (const [probe, key] of claims) {
      remaining.delete(probe);
      if (key) matches.set(key, probe);
    }
  };

  // Tier 0-2: exact probe.id (by id, then host) and exact probe.name
  runTier((groups) => new Set(groups[0].filter(Boolean)), (probe) => norm(probe.id));
  runTier((groups) => new Set(groups[1].filter(Boolean)), (probe) => norm(probe.id));
  runTier((groups) => new Set(groups.flat().filter(Boolean)), (probe) => norm(probe.name));

  // Tier 3: trailing parenthetical host identifier in probe.name (e.g. "🇸🇬 Edge Node (vps-edge-1)" -> "vps-edge-1")
  runTier((groups) => new Set([...groups[0], ...groups[1]].filter(Boolean)), (probe) => extractProbeParenTag(probe.name));

  // Tier 4: stripped display name (without leading/trailing flag emoji and trailing parenthetical)
  runTier(
    (groups) => new Set([...groups.flat(), ...groups[2].map(stripProbeDisplayName)].filter(Boolean)),
    (probe) => stripProbeDisplayName(probe.name),
  );

  // Tier 5: unique WSL/Windows primary Syn node <-> unique home Windows host probe (e.g. "🏠 Home Host (win-host)")
  const desktopHostNodes = nodes.filter((node) => {
    const osKind = node.snapshot?.machine.osKind;
    if (osKind === "wsl" || osKind === "win") return true;
    const d = findFleetDeviceForSynNode(node, fleet, owner);
    return d?.id === "win-wsl" || d?.id === "wsl";
  });
  const desktopHostProbes = [...remaining].filter((probe) => isWindowsHostProbe(probe));
  if (desktopHostNodes.length === 1 && desktopHostProbes.length === 1) {
    const targetNodeId = desktopHostNodes[0]!.config.nodeId;
    if (candidates.has(targetNodeId)) {
      candidates.delete(targetNodeId);
      remaining.delete(desktopHostProbes[0]!);
      matches.set(targetNodeId, desktopHostProbes[0]!);
    }
  }

  return matches;
}

export function deviceWork(node?: NodeView) {
  const snapshot = node?.snapshot;
  if (!snapshot) return [];
  const approvals = new Set(snapshot.pendingApprovals?.map((entry) => entry.threadId));
  return snapshot.threads.flatMap((thread) => {
    if (thread.archived) return [];
    const wait = thread.backgroundWait ?? snapshot.threadRuntimeByThread?.[thread.threadId]?.backgroundWait;
    const status = resolveThreadUnifiedStatus({
      thread: { ...thread, backgroundWait: wait },
      hasPendingApproval: approvals.has(thread.threadId),
    });
    if (status === "running" || status === "waiting_approval" || status === "background_waiting" || thread.queuedCount > 0) {
      return [{ thread, wait, status }];
    }
    return [];
  });
}

export const devicePlatformLabel = (id?: string, osKind?: string, wslDistro?: string) => {
  if (id === "windows-tasks" || osKind === "win") return "Windows 宿主";
  if (id === "win-wsl" || id === "wsl" || osKind === "wsl") {
    return wslDistro ? `WSL · ${wslDistro}` : "WSL";
  }
  if (osKind === "mac") return "macOS";
  if (osKind === "linux") return "Linux";
  return undefined;
};

/** Resolve the matching FleetDeviceDetail for a Syn desktop node (local or remote). */
export function findFleetDeviceForSynNode(
  synNode: NodeView,
  devices: readonly FleetDeviceDetail[],
  fleetNodeId?: string,
): FleetDeviceDetail | undefined {
  // Labels, local flags and OS families can be shared by several machines.
  // These two reserved local IDs mirror serviceActions.defaultLocalMachine.
  // They apply only to the kernel that served this Fleet snapshot.
  const os = synNode.snapshot?.machine.osKind;
  const localId = fleetNodeId === synNode.config.nodeId && fleetNodeId
    ? os === "wsl" ? "win-wsl" : os === "mac" ? "mac" : undefined
    : undefined;
  const normalize = (value?: string | null) => value?.trim().toLowerCase() || "";
  const ids = [synNode.snapshot?.machine.machineId, synNode.config.nodeId].map(normalize).filter(Boolean);
  const hosts = [synNode.snapshot?.machine.hostname, extractNonLoopbackHost(synNode.config.baseUrl)]
    .map(normalize).filter((host) => host && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host));
  const matches = devices.filter((dev) =>
    ids.includes(normalize(dev.id)) || hosts.includes(normalize(dev.host)) || hosts.includes(normalize(dev.id)) ||
    (localId != null && dev.id === localId && dev.transport === "local" && !normalize(dev.host)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Identify primary Syn desktop / local machines so they are not duplicated in the cloud VPS grid. */
export function isSynDesktopDevice(
  device: FleetDeviceDetail,
  synNodes: readonly NodeView[],
  fleet: readonly FleetDeviceDetail[] = [device],
  owner?: string,
): boolean {
  if (LOCAL_DESKTOP_IDS.has(device.id.trim().toLowerCase()) || device.transport === "local") return true;
  // Keep SSH hosts visible unless the same identity check used by service controls resolves them.
  return synNodes.some((n) => findFleetDeviceForSynNode(n, fleet, owner) === device);
}
