import fs from "node:fs";
import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export function spawnDetachedProcess(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv: NodeJS.ProcessEnv = {},
  fullEnv = false,
) {
  const env: NodeJS.ProcessEnv = { ...(fullEnv ? {} : process.env), ...extraEnv };
  delete env.SYN_V2_AUTH_TOKEN;
  if (process.platform === "darwin") {
    const cur = env.PATH ?? "";
    const extra = ["/opt/homebrew/bin", "/usr/local/bin"].filter((p) => !cur.split(":").includes(p));
    if (extra.length) env.PATH = [...extra, cur].filter(Boolean).join(":");
  }
  return spawn(cmd, args, {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const known = new WeakMap<ChildProcess, Map<number, string | null>>();
const psArgs = ["-eo", process.platform === "linux" ? "pid=,ppid=,pgid=,sess=,stat=" : "pid=,ppid=,pgid=,stat="];
const psOptions = { encoding: "utf8" as const, maxBuffer: 16 * 1024 * 1024 };
const execAsync = promisify(execFile);

function readProcStartIdentity(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // field[19] after comm is starttime (clock ticks since boot)
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function recordTree(child: ChildProcess, output: string) {
  let owned = known.get(child);
  if (!owned) {
    owned = new Map<number, string | null>();
    known.set(child, owned);
  }
  const rows = output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pid, parent, group, ...tail] = line.trim().split(/\s+/);
      return {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        sess: process.platform === "linux" ? Number(tail[0]) : undefined,
        state: tail.at(-1)!,
      };
    });
  const live = new Set(rows.map((r) => r.pid));
  for (const [pid, recordedStart] of owned.entries()) {
    if (!live.has(pid)) {
      owned.delete(pid);
      continue;
    }
    if (recordedStart !== null) {
      const currentStart = readProcStartIdentity(pid);
      if (currentStart !== null && currentStart !== recordedStart) {
        // PID was recycled by the OS; never kill an unrelated process.
        owned.delete(pid);
      }
    }
  }
  let size;
  do {
    size = owned.size;
    for (const r of rows) {
      if (owned.has(r.pid)) continue;
      if ((process.platform === "linux" && r.sess === child.pid) || r.group === child.pid || owned.has(r.parent)) {
        owned.set(r.pid, readProcStartIdentity(r.pid));
      }
    }
  } while (size !== owned.size);
  return rows.filter((r) => owned.has(r.pid) && !r.state.startsWith("Z"));
}

export function captureTree(child: ChildProcess) {
  if (!child.pid || process.platform === "win32") return [];
  return recordTree(child, execFileSync("ps", psArgs, psOptions));
}

let inFlightPs: Promise<string> | undefined;

function readProcessSnapshotAsync(): Promise<string> {
  if (!inFlightPs) {
    inFlightPs = execAsync("ps", psArgs, psOptions)
      .then((res) => res.stdout)
      .finally(() => {
        inFlightPs = undefined;
      });
  }
  return inFlightPs;
}

export async function captureTreeAsync(child: ChildProcess) {
  if (!child.pid || process.platform === "win32") return [];
  return recordTree(child, await readProcessSnapshotAsync());
}

export function watchProcessTree(child: ChildProcess, intervalMs = 2000) {
  if (!child.pid || process.platform === "win32") return;
  const timer = setInterval(() => void captureTreeAsync(child).catch(() => {}), intervalMs).unref();
  const stop = () => clearInterval(timer);
  child.once("exit", stop);
  child.once("close", stop);
}

function signal(pid: number, sig: NodeJS.Signals, expectedStart?: string | null) {
  if (expectedStart !== undefined && expectedStart !== null && pid > 0) {
    const liveStart = readProcStartIdentity(pid);
    if (liveStart !== null && liveStart !== expectedStart) return;
  }
  try {
    process.kill(pid, sig);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

export async function killProcessTree(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      await execAsync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    }
    return;
  }
  const ownedStarts = known.get(child);
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const rows = await captureTreeAsync(child);
    if (!rows.length) return;
    const leaderStart = ownedStarts?.get(child.pid) ?? undefined;
    signal(-child.pid, sig, leaderStart);
    for (const r of rows) {
      if (r.group !== child.pid) {
        signal(r.pid, sig, ownedStarts?.get(r.pid) ?? undefined);
      }
    }
    const end = Date.now() + 1500;
    do {
      await delay(30);
      if (!(await captureTreeAsync(child)).length) return;
    } while (Date.now() < end);
  }
  throw Error("ACP process tree is still running");
}
