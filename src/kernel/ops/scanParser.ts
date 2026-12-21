import path from "node:path";
import fs from "node:fs";
import { loadRuntimeSettings } from "../config";
import { resolveUserEnvConfig, type UserEnvRemoteMachine } from "../userEnvConfig";
import { entries, isMicrosoftSystemTaskPath, machines, optionalText, day } from "./io";
import {
  inventoryLines,
  isCredentialPath,
  redactSecrets,
} from "./opsSanitizeGuard";
import type {
  CronReadStatus,
  FleetDeviceDetail,
  PortCollectorKind,
  ScanTransport,
} from "./types";
import { KbScanSummaryPayload as summarySchema } from "../../shared/protocol";
export { summarySchema };
export function scanFreshness(scannedAt: string | null, now = new Date()) {
  const delta = scannedAt === null ? NaN : now.getTime() - Date.parse(scannedAt);
  const ageMs = !Number.isFinite(delta) || delta < -600000 ? null : Math.max(0, delta);
  return {
    ageMs,
    freshness:
      ageMs === null ? ("missing" as const) : ageMs <= 26 * 3600000 ? ("fresh" as const) : ("stale" as const),
  };
}
const LOCAL_MACHINE_ALIASES: Array<[RegExp, string]> = [
  [/mac/i, "mac"],
  [/win-wsl|wsl/i, "win-wsl"],
  [/windows|计划任务/i, "windows-tasks"],
];
function escapeAliasRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function buildAliasMatchers(remoteMachines: readonly UserEnvRemoteMachine[]): Array<[RegExp, string]> {
  const matchers: Array<[RegExp, string]> = [...LOCAL_MACHINE_ALIASES];
  for (const m of remoteMachines) {
    const terms = [m.id, m.name, m.host, ...(m.aliases ?? [])]
      .map((s) => s?.trim())
      .filter((s): s is string => Boolean(s));
    if (terms.length > 0) {
      matchers.push([new RegExp(terms.map(escapeAliasRegExp).join("|"), "i"), m.id]);
    }
  }
  return matchers;
}
function runningDoc(text: string, remoteMachines: readonly UserEnvRemoteMachine[]) {
  const matchers = buildAliasMatchers(remoteMachines);
  const records = new Map<string, { name: string; issues: string[]; projects: Map<string, string[]> }>();
  let section: ReturnType<typeof records.get>,
    project = "已登记";
  // Process headings before filtering so a blocked heading cannot leak its body into the previous group.
  for (const raw of redactSecrets(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^#{1,3} /.test(line)) {
      section = undefined;
      project = "已登记";
      const matched = matchers.find(([re]) => re.test(line));
      if (matched && inventoryLines(line).length) {
        const id = matched[1];
        section = records.get(id) ?? { name: line.replace(/^#+\s*/, ""), issues: [], projects: new Map() };
        records.set(id, section);
      }
    } else if (section && /^#### /.test(line)) project = line.slice(5).trim();
    else if (section && inventoryLines(line).length && inventoryLines(project).length) {
      const issue = /^-?\s*不对劲[：:]\s*(.+)/.exec(line);
      if (issue) section.issues.push(issue[1]);
      else if (/^[-*|]/.test(line) && !/^[|\s:-]+$/.test(line)) {
        const row = line.replace(/^[-*]\s*/, "");
        section.projects.set(project, [...(section.projects.get(project) ?? []), row]);
      }
    }
  }
  return records;
}
function parseRaw(text: string, id: string) {
  let section = "",
    uptime: string | null = null,
    sawCronSection = false,
    sawEmptyCron = false,
    sawCronError = false;
  const meta: {
    host: string | null;
    transport?: ScanTransport;
    scannedAt?: string;
    portCollector?: PortCollectorKind;
    cronStatus?: CronReadStatus;
  } = { host: null };
  const services: string[] = [],
    timers: string[] = [],
    crons: string[] = [],
    ports = new Set<number>(),
    issues: string[] = [];
  const identities = new Map<string, Set<string>>([["", new Set()]]),
    listeners = new Map<number, string[]>();
  for (const raw of redactSecrets(text).split(/\r?\n/)) {
    const line = raw.trim();
    const metaMatch = /^#\s*(machine|host|transport|scannedAt|portCollector|cronStatus):\s*(.*)$/i.exec(line);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === "host" && val) meta.host = val;
      else if (key === "transport" && (val === "local" || val === "direct" || val === "tailscale"))
        meta.transport = val;
      else if (key === "scannedat" && val) meta.scannedAt = val;
      else if (key === "portcollector" && (val === "ss" || val === "lsof" || val === "none"))
        meta.portCollector = val;
      else if (
        key === "cronstatus" &&
        (val === "ok" || val === "empty" || val === "error" || val === "unknown")
      )
        meta.cronStatus = val;
      continue;
    }
    if (/^#/.test(line)) {
      section = line.replace(/^#+\s*/, "").trim();
      if (/cron/i.test(section)) sawCronSection = true;
      if (!identities.has(section)) identities.set(section, new Set());
      continue;
    }
    if (!inventoryLines(line).length || isCredentialPath(section)) continue;
    if (/cron/i.test(section) && /^[（(]无[）)]$/.test(line)) sawEmptyCron = true;
    if (/^(?:CONTAINER ID|NAMES\b|UNIT\b|NEXT\b|NAME\b|PID\s|[-|\s]+$|[（(]无[）)]|scannedAt:)/i.test(line))
      continue;
    if (
      /^不对劲[:：]|^error\b|^failed\b/i.test(line) ||
      /\bloaded\s+failed\b/i.test(line) ||
      /失败单元/i.test(section) ||
      (/cron/i.test(section) && /^(?:无法读取\s*crontab|crontab\s*读取失败)/i.test(line))
    ) {
      issues.push(line);
      if (/cron/i.test(section) || /crontab/i.test(line)) sawCronError = true;
    } else if (/^uptime[:：]|load average/.test(line) || /uptime|运行时间/i.test(section)) uptime = line;
    else if (/端口|ports/i.test(section) || /^LISTEN\b/.test(line)) {
      const n = Number(/(?:^|\s)(?:\S*:)(\d+)(?=\s|$)/.exec(line)?.[1] ?? /^(\d+)\b/.exec(line)?.[1]);
      if (n > 0 && n <= 65535) {
        ports.add(n);
        identities.get(section)!.add("port " + n);
        listeners.set(n, [...(listeners.get(n) ?? []), line]);
      }
    } else if (/cron/i.test(section)) {
      crons.push(line);
      identities.get(section)!.add(line);
    } else if (
      /timer|定时器|计划任务|launchd/i.test(section) ||
      id === "windows-tasks" ||
      (id === "mac" && /^(local\.|com\.local\.)/.test(line))
    ) {
      timers.push(line);
      let taskName;
      if (id === "windows-tasks" && line.startsWith("{")) {
        try {
          const task = JSON.parse(line);
          taskName = task.name;
          const statusStr = task.lastStatus == null ? "" : String(task.lastStatus).trim();
          const isMsSystem = isMicrosoftSystemTaskPath(typeof task.path === "string" ? task.path : null);
          if (
            !isMsSystem &&
            typeof taskName === "string" &&
            /^-?\d+$/.test(statusStr) &&
            !["0", "267009", "267011", "267014"].includes(statusStr)
          ) {
            issues.push(`定时任务 ${taskName} 上次非零退出（退出码 ${statusStr}）`);
          }
        } catch {
          /* Older snapshots use plain task names. */
        }
      } else {
        const launchdParts = line.split("|");
        if (launchdParts.length >= 3) {
          const [label, pid, exit] = launchdParts;
          const pidActive = /^[1-9]\d*$/.test(pid.trim());
          const exitTrimmed = exit.trim();
          if (!pidActive && /^-?\d+$/.test(exitTrimmed) && Number(exitTrimmed) !== 0) {
            issues.push(`定时任务 ${label.trim()} 上次非零退出（退出码 ${exitTrimmed}）`);
          }
        }
      }
      identities
        .get(section)!
        .add(
          typeof taskName === "string"
            ? taskName
            : (line.match(/[\w@.-]+\.timer\b/)?.[0] ?? line.split("|")[0].trim()),
        );
    } else if (/服务|容器|docker|service/i.test(section)) {
      services.push(line);
      identities.get(section)!.add(line.split(/\s+/)[0]);
    }
  }
  return {
    meta,
    sawCronSection,
    sawEmptyCron,
    sawCronError,
    services,
    timers,
    crons,
    ports: [...ports].sort((a, b) => a - b),
    issues,
    uptime,
    identities,
    listeners,
  };
}
function countRunning(file: string, content: string) {
  const lines = inventoryLines(content);
  if (file === "mac") {
    const labels = lines.map((line) =>
      line
        .split("|", 1)[0]
        .trim()
        .replace(/\.plist$/, ""),
    );
    return new Set(labels.filter((s) => /^(local\.|com\.local\.|com\.yetone\.)/.test(s))).size;
  }
  if (file === "windows-tasks")
    return lines.filter(
      (l) =>
        l.trim() &&
        !/Google|MicrosoftEdge|Mozilla|NVIDIA|NvProfile|OneDrive|Overwolf|Quark|Razer|UUYC|Wps|iTop|KuGou|Agent Activation|已禁用|Disabled/i.test(
          l,
        ),
    ).length;
  let runningSection = false,
    count = 0;
  for (const line of lines) {
    if (line.startsWith("### ")) runningSection = /容器|系统服务|用户服务|定时器/.test(line);
    else if (runningSection) {
      const row = line.trim().replace(/^\|\s*/, "");
      if (!row || /^(?:[`#]|[-:| ]+$|[（(]无[）)]|错误|失败|无法|未安装)/.test(row)) continue;
      if (
        /^(?:CONTAINER ID|NAMES|UNIT|NEXT|NAME|LISTEN|error|failed|cannot|permission denied|system has not been booted)\b|command not found|not found$|^(?:bash|sh):/i.test(
          row,
        )
      )
        continue;
      if (!/launchpadlib-cache-clean|ua-license-check|unified-monitoring-agent_config_downloader/.test(row))
        count++;
    }
  }
  return count;
}
export function readFleetDevices({
  kbDir,
  dataDir,
  now = new Date(),
}: {
  kbDir: string;
  dataDir?: string;
  now?: Date;
}): FleetDeviceDetail[] {
  const tools = path.join(kbDir, "工具");
  const sources = [{ dir: tools, pattern: /^扫描结果-\d{8}$/ }];
  if (dataDir) sources.push({ dir: path.join(dataDir, "modules/ops/scans"), pattern: /^\d{8}$/ });
  const scans = sources
    .flatMap(({ dir, pattern }) =>
      entries(dir)
        .filter((e) => e.isDirectory() && pattern.test(e.name))
        .map((e) => ({ date: e.name.slice(-8), dir: path.join(dir, e.name) })),
    )
    .sort((a, b) => a.date.localeCompare(b.date));
  const cached = new Map<string, FleetDeviceDetail>();
  {
    const text = optionalText(path.join(tools, "扫描摘要.md")) ?? "";
    const block = /<!-- syn-ops-v1\r?\n([\s\S]*?)\r?\n-->/.exec(text);
    if (block) {
      if (isCredentialPath(block[1]) || redactSecrets(block[1]) !== block[1])
        throw Error("扫描摘要含受限数据");
      try {
        for (const d of summarySchema.parse(JSON.parse(block[1])).devices)
          cached.set(d.id, { ...d, ...scanFreshness(d.scannedAt, now), source: "kb_summary" });
      } catch {
        throw Error("扫描摘要格式无效");
      }
    }
  }
  const userEnv = resolveUserEnvConfig(dataDir);
  const remoteById = new Map(userEnv.ops.remoteMachines.map((m) => [m.id, m]));
  const doc = runningDoc(optionalText(path.join(kbDir, "在跑的东西.md")) ?? "", userEnv.ops.remoteMachines);
  const opsSettings = loadRuntimeSettings(dataDir).ops;
  const configuredTargets = opsSettings?.scanTargets ?? [];
  const discoveredScanIds = scans.flatMap((s) =>
    entries(s.dir)
      .filter((e) => e.isFile() && e.name.endsWith(".txt"))
      .map((e) => e.name.slice(0, -4)),
  );
  const hasExplicitRemoteInventory = Array.isArray(opsSettings?.remoteMachines);
  const machineIds = [
    ...new Set([
      ...machines,
      ...configuredTargets,
      ...userEnv.ops.remoteMachines.map((m) => m.id),
      ...doc.keys(),
      ...(hasExplicitRemoteInventory ? [] : [...cached.keys(), ...discoveredScanIds]),
    ]),
  ];
  return machineIds.map((id) => {
    const file = id + ".txt",
      record = doc.get(id),
      configuredMeta = remoteById.get(id),
      configuredHost = configuredMeta?.host?.trim() || null,
      configuredNote = configuredMeta?.note?.trim() || null;
    // Keep one observation per day. An explicit engine scan wins same-day ties.
    const available = new Map<string, string>();
    for (const scan of scans) {
      const candidate = path.join(scan.dir, file);
      if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) available.set(scan.date, candidate);
    }
    const dates = [...available.keys()],
      latest = dates.at(-1),
      previous = dates.at(-2);
    const target = latest ? available.get(latest) : undefined;
    const raw = target ? optionalText(target) : null,
      before = previous ? optionalText(available.get(previous)!) : null;
    const summary = cached.get(id);
    const current = parseRaw(raw ?? "", id),
      prior = parseRaw(before ?? "", id),
      services = Object.fromEntries(record?.projects ?? []);
    for (const service of current.services) {
      const key =
        Object.keys(services).find((k) => services[k].some((row) => row.includes(service.split(/\s+/)[0]))) ??
        "未分组";
      (services[key] ??= []).push(service);
    }
    let scannedAt: string | null = null;
    if (raw !== null && target && latest) {
      const date = latest.slice(-8).replace(/^(.{4})(..)(..)$/, "$1-$2-$3");
      const stamp = current.meta.scannedAt ?? raw.match(/^(?:#\s*)?scannedAt:\s*(\S+)/m)?.[1],
        mtime = fs.statSync(target).mtime;
      const time =
        stamp && Number.isFinite(Date.parse(stamp))
          ? new Date(stamp)
          : day(mtime) === date
            ? mtime
            : new Date(date + "T00:00:00");
      if (Number.isFinite(time.valueOf())) scannedAt = time.toISOString();
    }
    if (
      summary &&
      (raw === null ||
        (summary.scannedAt && (!scannedAt || Date.parse(summary.scannedAt) > Date.parse(scannedAt))))
    ) {
      const mergedSummary: FleetDeviceDetail = {
        ...summary,
        ...(configuredMeta?.name && summary.name === id ? { name: configuredMeta.name } : {}),
        ...(configuredHost && (!summary.host || summary.host === id) ? { host: configuredHost } : {}),
        ...(configuredNote ? { note: configuredNote } : {}),
      };
      return mergedSummary;
    }
    function difference(a: typeof current, b: typeof prior) {
      return [
        ...new Set(
          [...a.identities].flatMap(([section, items]) => {
            const previous = b.identities.get(section);
            return previous ? [...items].filter((item) => !previous.has(item)) : [];
          }),
        ),
      ];
    }
    function issueDedupeKey(issue: string): string {
      const normalized = issue.trim().replace(/^●\s*/, "").replace(/\s+/g, " ");
      const unitMatch = /^([a-zA-Z0-9_][\w@.-]*\.(?:service|timer|socket|target|mount|path))\b(.*)$/i.exec(
        normalized,
      );
      if (
        unitMatch &&
        (/\bloaded\s+failed\b/i.test(unitMatch[2]) || /\bfailed\b/i.test(unitMatch[2]) || unitMatch[2].trim() === "")
      ) {
        return "systemd:" + unitMatch[1].toLowerCase();
      }
      return "text:" + normalized;
    }
    const seenIssues = new Set<string>();
    const issues: string[] = [];
    for (const issue of [...(record?.issues ?? []), ...current.issues]) {
      const key = issueDedupeKey(issue);
      if (seenIssues.has(key)) continue;
      seenIssues.add(key);
      issues.push(issue);
    }
    const registered = Object.values(services).flat();
    const names = new Set(
      registered
        .flatMap((row) => row.toLowerCase().match(/[a-z][a-z0-9_.@-]+/g) ?? [])
        .map((s) => s.replace(/\.service$/, "")),
    );
    function claimed(port: number) {
      if (registered.some((row) => new RegExp("\\b" + port + "\\b").test(row))) return true;
      return current.listeners.get(port)?.some((line) => {
        const ssOwners = [...line.matchAll(/users:\(\("([^"]+)"/g)].map((m) => m[1]);
        if (ssOwners.length) return ssOwners.some((owner) => names.has(owner.toLowerCase()));
        const lsofOwner = /^\d+\s+([^\s]+)$/.exec(line)?.[1];
        return lsofOwner !== undefined && names.has(lsofOwner.toLowerCase());
      });
    }
    const cronStatus: CronReadStatus = current.sawCronError
      ? "error"
      : current.meta.cronStatus
        ? current.meta.cronStatus
        : current.crons.length > 0
          ? "ok"
          : current.sawEmptyCron || current.sawCronSection
            ? "empty"
            : "unknown";
    const compare = before !== null && raw !== null;
    const scannedHost = raw === null ? null : current.meta.host;
    return {
      id,
      name: record?.name ?? configuredMeta?.name ?? id,
      runningCount: raw === null ? null : countRunning(id, raw),
      source: raw === null ? "running_doc" : "raw_scan",
      scanFile: raw === null ? null : file,
      scannedAt,
      ...scanFreshness(scannedAt, now),
      status: issues.length ? "issue" : raw?.trim() ? "ok" : "unknown",
      issues,
      services,
      uptime: current.uptime,
      timers: current.timers,
      crons: current.crons,
      ports: current.ports,
      unclaimedPorts: current.ports.filter((n) => !claimed(n)),
      host: scannedHost && scannedHost !== id ? scannedHost : (configuredHost ?? scannedHost),
      ...(configuredNote ? { note: configuredNote } : {}),
      ...(current.meta.transport ? { transport: current.meta.transport } : {}),
      cronStatus,
      ...(current.meta.portCollector ? { portCollector: current.meta.portCollector } : {}),
      diff: {
        prevScanDate: compare ? previous!.slice(-8) : null,
        added: compare ? difference(current, prior) : [],
        removed: compare ? difference(prior, current) : [],
      },
    };
  });
}
