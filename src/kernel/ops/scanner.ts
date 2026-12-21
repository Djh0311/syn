import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { singleflight, SingleflightSwrCache } from "../../infra/singleflight";
import {
  maskKnownSecrets,
  assertPublishable,
  assertSafeTarget,
  inventoryLines,
} from "./opsSanitizeGuard";
import { collectAllowedOpsHosts, resolveUserEnvConfig } from "../userEnvConfig";
import {
  day,
  launchdRows,
  windowsTaskRows,
  isWsl,
  machines,
  readCrontab,
  run,
  runDetailed,
  safePath,
  sshArgs,
  SSH_TAILSCALE_FALLBACK,
  type Runner,
} from "./io";
import type { CronReadStatus, FleetScanRunResult, PortCollectorKind, ScanTransport } from "./types";
// Inventory names can be discovered without opening config or credential files.
// Query state only for selected non-credential names.
const scanInFlight = new Map<string, Promise<FleetScanRunResult>>();
const wslScanTaskCache = new SingleflightSwrCache<string, string[]>({
  ttlMs: 60_000,
  staleTtlMs: 300_000,
  swr: true,
  maxEntries: 8,
});

export async function runFleetScan(opts: {
  machine: (typeof machines)[number];
  local?: boolean;
  units?: string[];
  timers?: string[];
  dataDir?: string;
  fallbackHost?: string;
  now?: Date;
  runner?: Runner;
  knownSecrets?: string[];
}): Promise<FleetScanRunResult> {
  const allowed = collectAllowedOpsHosts(opts.dataDir);
  if (!allowed.has(opts.machine)) throw Error("未知扫描主机");
  if (!opts.runner || opts.runner === run) {
    const key = JSON.stringify([
      opts.machine,
      Boolean(opts.local),
      opts.dataDir ? path.resolve(opts.dataDir) : "",
      opts.units ?? [],
      opts.timers ?? [],
    ]);
    return singleflight(scanInFlight, key, () => executeFleetScan(opts));
  }
  return executeFleetScan(opts);
}

async function executeFleetScan(opts: {
  machine: (typeof machines)[number];
  local?: boolean;
  units?: string[];
  timers?: string[];
  dataDir?: string;
  fallbackHost?: string;
  now?: Date;
  runner?: Runner;
  knownSecrets?: string[];
}): Promise<FleetScanRunResult> {
  const now = opts.now ?? new Date(),
    runner = opts.runner ?? run;
  const isLocal = !!opts.local || (opts.machine === "windows-tasks" && isWsl());
  let activeHost: string = opts.machine;
  let transport: ScanTransport = isLocal ? "local" : "direct";
  let portCollector: PortCollectorKind = "none";
  let cronStatus: CronReadStatus | undefined;
  const sections: string[] = [];
  const execute = (file: string, args: string[]) =>
    isLocal
      ? runner(file, args)
      : runner("ssh", sshArgs(activeHost, [file, ...args], { dataDir: opts.dataDir }));
  const executeDetailed =
    !opts.runner || opts.runner === run
      ? (file: string, args: string[]) =>
          isLocal
            ? runDetailed(file, args)
            : runDetailed("ssh", sshArgs(activeHost, [file, ...args], { dataDir: opts.dataDir }))
      : undefined;
  const collect = async (heading: string, file: string, args: string[]) => {
    const output = await execute(file, args);
    sections.push("### " + heading, ...inventoryLines(output));
  };
  const units = [...(opts.units ?? [])],
    timers = [...(opts.timers ?? [])];
  for (const name of [...units, ...timers]) {
    assertSafeTarget(name);
    if (!/^[\w][\w@.-]*\.(?:service|timer)$/.test(name)) throw Error("无效单元名称");
  }
  if (opts.machine === "windows-tasks") {
    const taskRows =
      !opts.runner || opts.runner === run
        ? await wslScanTaskCache.getOrLoad("windows-tasks", () => windowsTaskRows(execute))
        : await windowsTaskRows(execute);
    sections.push("### 计划任务", ...taskRows);
  } else {
    let uptimeOutput: string;
    if (isLocal) {
      uptimeOutput = await execute("uptime", []);
    } else {
      try {
        uptimeOutput = await runner("ssh", sshArgs(opts.machine, ["uptime"], { dataDir: opts.dataDir }));
      } catch (err) {
        const envFallbacks = resolveUserEnvConfig(opts.dataDir).ops.sshFallbackHosts;
        const fallback = opts.fallbackHost ?? envFallbacks[opts.machine] ?? SSH_TAILSCALE_FALLBACK[opts.machine];
        if (!fallback) throw err;
        uptimeOutput = await runner("ssh", sshArgs(fallback, ["uptime"], { dataDir: opts.dataDir }));
        activeHost = fallback;
        transport = "tailscale";
      }
    }
    sections.push("### uptime", ...inventoryLines(uptimeOutput));
    if (opts.machine === "mac") sections.push("### launchd", ...(await launchdRows(execute, !!opts.local)));
    else {
      const format = "{{.Names}} {{.Image}}";
      await collect("容器", "docker", ["ps", "--format", opts.local ? format : "'" + format + "'"]).catch(
        () => sections.push("不对劲：容器清单不可用"),
      );
      // Restrict the state query to user units discovered by name first.
      const files = await execute("systemctl", [
        "--user",
        "list-unit-files",
        "--type=service",
        "--no-legend",
        "--no-pager",
      ]).catch(() => null);
      const names = inventoryLines(files ?? "")
        .map((s) => s.split(/\s+/)[0])
        .filter((s) => /^[\w][\w@.-]*\.service$/.test(s));
      if (names.length)
        await collect("用户服务", "systemctl", [
          "--user",
          "list-units",
          "--type=service",
          "--no-legend",
          "--no-pager",
          ...names,
        ]).catch(() => sections.push("不对劲：用户服务清单不可用"));
      else sections.push(files === null ? "不对劲：用户服务清单不可用" : "### 用户服务");
      await collect("用户定时器", "systemctl", [
        "--user",
        "list-timers",
        "--all",
        "--no-legend",
        "--no-pager",
      ]).catch(() => {});
      // Directory listings reveal unit names without opening their files or asking systemd for state.
      if (!opts.units || !opts.timers) {
        const discovered = new Set<string>();
        for (const dir of ["/etc/systemd/system", "/usr/lib/systemd/system"]) {
          const unitFiles = await execute("ls", ["-1", dir]).catch(() => "");
          for (const name of inventoryLines(unitFiles)) {
            if (/^[a-zA-Z0-9_][\w@.-]*\.(service|timer)$/.test(name)) discovered.add(name);
          }
        }
        for (const name of discovered) {
          if (!opts.units && name.endsWith(".service")) units.push(name);
          if (!opts.timers && name.endsWith(".timer")) timers.push(name);
        }
      }
      if (units.length)
        await collect("系统服务", "systemctl", ["list-units", "--no-legend", "--no-pager", ...units]);
      if (timers.length)
        await collect("定时器", "systemctl", [
          "list-timers",
          "--all",
          "--no-legend",
          "--no-pager",
          ...timers,
        ]);
      const failedLines: string[] = [];
      for (const args of [
        ["list-units", "--state=failed", "--no-legend", "--no-pager"],
        ["--user", "list-units", "--state=failed", "--no-legend", "--no-pager"],
      ]) {
        const out = await execute("systemctl", args).catch(() => "");
        for (const line of inventoryLines(out)) {
          if (/\bfailed\b/i.test(line)) failedLines.push(line);
        }
      }
      if (failedLines.length) sections.push("### 失败单元", ...failedLines);
    }
    // Prefer ss on Linux; fall back to ps + batched lsof when ss is unavailable.
    let ssOutput: string | null = null;
    if (opts.machine !== "mac") {
      try {
        ssOutput = await execute("ss", ["-H", "-tlnp"]);
      } catch {
        try {
          ssOutput = await execute("ss", ["-tlnp"]);
        } catch {
          ssOutput = null;
        }
      }
    }
    sections.push("### ports");
    if (ssOutput !== null) {
      portCollector = "ss";
      for (const line of inventoryLines(ssOutput)) {
        if (/^(?:State|Netid)\b/i.test(line)) continue;
        sections.push(line);
      }
    } else {
      portCollector = "lsof";
      let incomplete = false;
      const unavailable = () => {
        incomplete = true;
        return "";
      };
      const processNames = await execute("ps", ["-A", "-o", "pid=,comm="]).catch(unavailable);
      const pids = inventoryLines(processNames)
        .filter((line) => !/poracode|watchdog|bridge/i.test(line))
        .flatMap((line) => {
          const match = /^(\d+)\s+(.+)$/.exec(line);
          return match ? [match[1]] : [];
        });
      for (let start = 0; start < pids.length; start += 128) {
        const list = pids.slice(start, start + 128).join(",");
        const sockets = await execute("lsof", ["-nP", "-a", "-p", list, "-iTCP", "-sTCP:LISTEN"]).catch(
          unavailable,
        );
        for (const line of inventoryLines(sockets)) {
          const match = /\bTCP\s+\S*:(\d+)\s+\(LISTEN\)/.exec(line);
          if (match) sections.push(match[1] + " " + line.split(/\s+/)[0]);
        }
      }
      if (incomplete) sections.push("不对劲：监听端口采集不完整");
    }
    const cron = await readCrontab(execute, executeDetailed);
    cronStatus = cron.status;
    sections.push("### cron");
    if (cron.status === "ok") sections.push(...cron.lines);
    else if (cron.status === "empty") sections.push("（无）");
    else sections.push("不对劲：crontab 读取失败");
  }
  const header = [
    "# machine: " + opts.machine,
    "# host: " + activeHost,
    "# transport: " + transport,
    "# scannedAt: " + now.toISOString(),
    "# portCollector: " + portCollector,
    ...(cronStatus ? ["# cronStatus: " + cronStatus] : []),
  ];
  const text = maskKnownSecrets([...header, ...sections].join("\n") + "\n", opts.knownSecrets);
  let scanFile: string | null = null;
  if (opts.dataDir) {
    assertPublishable(text);
    scanFile = safePath(
      path.join(opts.dataDir, "modules/ops/scans", day(now).replaceAll("-", ""), opts.machine + ".txt"),
    );
    await fs.mkdir(path.dirname(scanFile), { recursive: true });
    const tmp = scanFile + "." + randomUUID();
    try {
      await fs.writeFile(tmp, text, { flag: "wx", mode: 0o600 });
      await fs.rename(tmp, scanFile);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
  return {
    machine: opts.machine,
    scannedAt: now.toISOString(),
    text,
    scanFile,
    host: activeHost,
    transport,
    portCollector,
    ...(cronStatus ? { cronStatus } : {}),
  };
}
