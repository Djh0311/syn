import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AcpEngine } from "../acpEngine";

const exec = promisify(execFile);
export function kernelMemory() {
  const {rss, heapUsed} = process.memoryUsage();
  return {rssBytes: rss, heapUsedBytes: heapUsed};
}
export function processMemory(text: string, agentPids: number[], kernelPid = process.pid) {
  const rows = text.split("\n").flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    return m ? [{pid: +m[1], parent: +m[2], rss: +m[3] * 1024, command: m[4]}] : [];
  });
  const descendants = (roots: number[]) => {
    const ids = new Set(roots);
    let changed = true;
    while (changed) { changed = false; for (const r of rows) if (ids.has(r.parent) && !ids.has(r.pid)) { ids.add(r.pid); changed = true; } }
    return ids;
  };
  const agents = descendants(agentPids);
  const owned = descendants([kernelPid]);
  // Standalone Syn gateway services can be siblings of the kernel. Match their exact executable basename; this is accounting only.
  const gateways = descendants(rows.filter(r => !agents.has(r.pid) &&
    ((owned.has(r.pid) && /(?:account-gateway|syn-gateway)/.test(r.command)) ||
      /(?:^|\s)\S*[\/]account-gateway\.cjs(?:\s|$)/.test(r.command))).map(r => r.pid));
  const total = (ids: Set<number>) => {
    const selected = rows.filter(r => ids.has(r.pid));
    return {processCount: selected.length, rssBytes: selected.reduce((n,r) => n+r.rss,0)};
  };
  return {agents: total(agents), gateway: total(gateways)};
}
export async function memoryBill(engine: Pick<AcpEngine, "memoryStats">) {
  const sessions = engine.memoryStats();
  let processMetricsAvailable = true, output = "";
  try { output = (await exec("ps", ["-axo", "pid=,ppid=,rss=,args="], {timeout: 3000, maxBuffer: 4 * 1024 * 1024})).stdout; }
  catch { processMetricsAvailable = false; }
  return {kernel: kernelMemory(), ...processMemory(output, sessions.pids), ...sessions, processMetricsAvailable, observedAt: new Date().toISOString()};
}
export async function releaseIdleMemory(engine: Pick<AcpEngine, "memoryStats" | "hibernateIdleSessions">, prune = () => {}) {
  const before = { ...engine.memoryStats(), kernel: kernelMemory() };
  const releasedSessions = await engine.hibernateIdleSessions();
  prune();
  // GC is optional and only acts on this kernel.
  const gc = (globalThis as {gc?: () => void}).gc;
  gc?.();
  return {releasedSessions, before, after: {...engine.memoryStats(), kernel: kernelMemory()}, gcAvailable: !!gc};
}
