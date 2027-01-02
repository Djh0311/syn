import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadRuntimeSettings } from "../config";
import { execCommandDetailed, isIsolatedTestRuntime, type CommandExecResult, type DetailedRunner, type Runner } from "./io";
import { executeG4Call } from "./serviceActions";
import type { G4CallRequest, G4CallResponse } from "../../shared/protocol";

export interface CloudAdapterDeps { dataDir: string; runner?: Runner; detailedRunner?: DetailedRunner; timeoutMs?: number; binPaths?: string[]; }
const home = () => os.homedir();
export function isSafeCloudCliPath(raw: string | undefined): raw is string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || /[\s\x00-\x1f\x7f;&|\x60$<>()[\]{}'"\\]/.test(trimmed)) return false;
  return /^[a-zA-Z0-9_./:@+-]+$/.test(trimmed);
}
function configured(dataDir: string, provider: "simularBox" | "instabox" | "g4"): string | undefined {
  const raw = loadRuntimeSettings(dataDir).ops?.remoteServices?.[provider]?.cliCommand?.trim();
  if (!raw) return undefined;
  return isSafeCloudCliPath(raw) ? raw : undefined;
}
function executableFile(candidate: string): boolean {
  if (!isSafeCloudCliPath(candidate)) return false;
  try {
    const st = fs.statSync(candidate);
    return st.isFile();
  } catch (err) {
    void err;
    return false;
  }
}
function discover(dataDir: string, key: "simularBox" | "instabox" | "g4", defaults: string[], overrides?: string[]): string | null {
  const explicit = configured(dataDir, key);
  if (explicit) return explicit;
  if (overrides) return overrides.find((item) => isSafeCloudCliPath(item) && (!item.includes("/") || executableFile(item))) ?? null;
  if (isIsolatedTestRuntime()) return null;
  return defaults.find(executableFile) ?? null;
}
export function resolveSimularBoxBin(dataDir: string, overridePaths?: string[]): string | null {
  return discover(dataDir, "simularBox", [path.join(home(), ".local/node24/bin/simular-box"), path.join(home(), ".local/bin/simular-box"), path.join(home(), ".local/bin/sbox"), "/usr/local/bin/simular-box"], overridePaths);
}
export function resolveInstaboxBin(dataDir: string, overridePaths?: string[]): string | null {
  const defaults = [path.join(home(), ".local/bin/instabox"), "/usr/local/bin/instabox"];
  if (!isIsolatedTestRuntime() && !overridePaths) {
    const updateCheckPath = path.join(home(), ".config/instabox/update-check.json");
    if (fs.existsSync(updateCheckPath)) {
      const parsed = json(fs.readFileSync(updateCheckPath, "utf8")) as { exe?: unknown } | undefined;
      if (typeof parsed?.exe === "string" && executableFile(parsed.exe)) defaults.push(parsed.exe);
    }
  }
  return discover(dataDir, "instabox", defaults, overridePaths);
}
export function resolveG4CallBin(dataDir: string, overridePaths?: string[]): string | null {
  return discover(dataDir, "g4", [path.join(home(), ".local/bin/g4-call"), "/usr/local/bin/g4-call"], overridePaths);
}

export function assertCloudToken(value: string, label = "target"): string {
  if (!value || value.startsWith("-") || value.includes("..") || /[\s\x00-\x1f\x7f;&|\x60$<>()[\]{}'"\\]/.test(value) || !/^[A-Za-z0-9_./:@+-]+$/.test(value)) {
    throw Object.assign(new Error(label + " 包含非法字符"), { statusCode: 400 });
  }
  return value;
}
export function assertCloudPath(value: string, label = "path"): string {
  assertCloudToken(value, label);
  if (value.split(/[\\/]/).includes("..")) throw Object.assign(new Error(label + " 不允许路径穿越"), { statusCode: 400 });
  return value;
}
function binOrThrow(bin: string | null, name: string): string {
  if (!bin || !isSafeCloudCliPath(bin)) throw Object.assign(new Error("未找到或拒绝不安全的 " + name + " CLI"), { statusCode: 503 });
  return bin;
}
function checked(result: CommandExecResult, label: string): CommandExecResult {
  if (!result.ok) throw Object.assign(new Error(result.stderr || result.stdout || label + " 执行失败"), { statusCode: result.timedOut ? 503 : 502, result });
  return result;
}
function withTimeout(deps: CloudAdapterDeps, timeoutMs: number): CloudAdapterDeps {
  return { ...deps, timeoutMs };
}
async function simular(dataDir: string, args: string[], deps: CloudAdapterDeps): Promise<CommandExecResult> {
  return execCommandDetailed(binOrThrow(resolveSimularBoxBin(dataDir, deps.binPaths), "simular-box"), args, deps);
}
async function instabox(dataDir: string, args: string[], deps: CloudAdapterDeps): Promise<CommandExecResult> {
  return execCommandDetailed(binOrThrow(resolveInstaboxBin(dataDir, deps.binPaths), "instabox"), args, deps);
}
const json = (raw: string): unknown => { try { return JSON.parse(raw); } catch (err) { void err; return undefined; } };
export async function listSimularBoxes(dataDir: string, deps: CloudAdapterDeps) {
  const first = await simular(dataDir, ["ls", "--json"], deps);
  return first.ok ? first : simular(dataDir, ["ls"], deps);
}
export async function wakeSimularBox(dataDir: string, box: string, deps: CloudAdapterDeps) {
  const wakeDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 100_000));
  return checked(await simular(dataDir, ["wake", assertCloudToken(box, "box"), "--timeout", "90s"], wakeDeps), "wake box");
}
export async function pushSimularDir(dataDir: string, box: string, src: string, remote: string, deps: CloudAdapterDeps) {
  const id = assertCloudToken(box, "box");
  const remotePath = assertCloudPath(remote, "remoteWorkDir");
  const bin = binOrThrow(resolveSimularBoxBin(dataDir, deps.binPaths), "simular-box");
  const pushDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 120_000));
  checked(await simular(dataDir, ["exec", "--box", id, "--", "mkdir", "-p", "--", remotePath], pushDeps), "prepare box workdir");
  const remoteShell = bin + " rsh --box " + id;
  return checked(await execCommandDetailed("rsync", ["-rz", "--no-links", "--no-devices", "--no-specials", "--exclude=.git", "-e", remoteShell, src.replace(/[\\/]+$/, "") + "/", id + ":" + remotePath + "/"], pushDeps), "push box files");
}
export async function execSimularBox(dataDir: string, box: string, command: string, args: string[] | undefined, deps: CloudAdapterDeps, remoteWorkDir?: string) {
  const id = assertCloudToken(box, "box");
  const workDir = remoteWorkDir ? assertCloudPath(remoteWorkDir, "remoteWorkDir") : undefined;
  const checkParts = args?.length ? [command, ...args] : [command];
  if (checkParts.some((part) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(part))) {
    throw Object.assign(new Error("命令参数包含控制字符"), { statusCode: 400 });
  }
  const argv = args?.length
    ? workDir
      ? ["exec", "--box", id, "--", "sh", "-c", "mkdir -p -- \"$1\" && cd -- \"$1\" && shift && exec \"$@\"", "syn-box", workDir, command, ...args]
      : ["exec", "--box", id, "--", command, ...args]
    : ["exec", "--box", id, "-c", workDir ? `mkdir -p -- '${workDir}' && cd -- '${workDir}' && ${command}` : command];
  return simular(dataDir, argv, deps);
}
export async function pullSimularPath(dataDir: string, box: string, remote: string, local: string, deps: CloudAdapterDeps) {
  const bin = binOrThrow(resolveSimularBoxBin(dataDir, deps.binPaths), "simular-box");
  const remoteShell = bin + " rsh --box " + assertCloudToken(box, "box");
  const pullDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 120_000));
  return checked(await execCommandDetailed("rsync", ["-rz", "--no-links", "--no-devices", "--no-specials", "-e", remoteShell, box + ":" + assertCloudPath(remote), local.replace(/[\\/]+$/, "") + "/"], pullDeps), "pull box files");
}
export async function sleepSimularBox(dataDir: string, box: string, deps: CloudAdapterDeps) { return checked(await simular(dataDir, ["sleep", assertCloudToken(box, "box")], deps), "sleep box"); }

export async function listInstaboxSandboxes(dataDir: string, deps: CloudAdapterDeps) { return instabox(dataDir, ["ls", "--json"], deps); }
export async function wakeInstaboxSandbox(dataDir: string, box: string, deps: CloudAdapterDeps) {
  const id = assertCloudToken(box, "box");
  const wakeDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 100_000));
  const got = await instabox(dataDir, ["get", id, "--json"], wakeDeps);
  const payload = json(got.stdout) as Record<string, unknown> | undefined; const state = String(payload?.status ?? payload?.state ?? "").toLowerCase();
  if (got.ok && /^(running|active|ready)$/.test(state)) return got;
  if (/^(paused|suspended)$/.test(state)) return checked(await instabox(dataDir, ["resume", id], wakeDeps), "resume sandbox");
  if (/^stopped$/.test(state)) return checked(await instabox(dataDir, ["start", id], wakeDeps), "start sandbox");
  return checked(await instabox(dataDir, ["wake", id], wakeDeps), "wake sandbox");
}
export async function pushInstaboxDir(dataDir: string, box: string, local: string, remote: string, deps: CloudAdapterDeps) {
  const id = assertCloudToken(box, "box");
  const remotePath = assertCloudPath(remote, "remoteWorkDir");
  const pushDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 120_000));
  checked(await instabox(dataDir, ["exec", id, "--json", "--", "mkdir", "-p", "--", remotePath], pushDeps), "prepare sandbox workdir");
  return checked(await instabox(dataDir, ["push", id, assertCloudPath(local), remotePath], pushDeps), "push sandbox files");
}
export async function execInstabox(dataDir: string, box: string, command: string, args: string[] | undefined, background: boolean, deps: CloudAdapterDeps, remoteWorkDir?: string, timeoutSec?: number) {
  const workDir = remoteWorkDir ? assertCloudPath(remoteWorkDir, "remoteWorkDir") : undefined;
  const rawTail = args?.length ? [command, ...args] : [command];
  if (rawTail.some((part) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(part))) {
    throw Object.assign(new Error("命令参数包含控制字符"), { statusCode: 400 });
  }
  const tail = workDir
    ? args?.length
      ? ["sh", "-c", "mkdir -p -- \"$1\" && cd -- \"$1\" && shift && exec \"$@\"", "syn-box", workDir, command, ...args]
      : [`mkdir -p -- '${workDir}' && cd -- '${workDir}' && ${command}`]
    : rawTail;
  const timeoutFlag = !background && timeoutSec ? ["--timeout", String(Math.min(600, Math.max(1, Math.round(timeoutSec))))] : [];
  const result = await instabox(dataDir, ["exec", ...(background ? ["--background"] : []), assertCloudToken(box, "box"), ...timeoutFlag, "--json", "--", ...tail], deps);
  const payload = json(result.stdout) as Record<string, unknown> | undefined; const rawId = payload?.jobId ?? payload?.job_id ?? payload?.id;
  return { result, jobId: typeof rawId === "string" ? assertCloudToken(rawId, "jobId") : undefined, payload };
}
export async function listInstaboxJobs(dataDir: string, box: string, deps: CloudAdapterDeps) { return instabox(dataDir, ["jobs", "ls", assertCloudToken(box, "box"), "--json"], deps); }
export async function killInstaboxJob(dataDir: string, box: string, jobId: string, deps: CloudAdapterDeps) { return checked(await instabox(dataDir, ["jobs", "kill", assertCloudToken(box, "box"), assertCloudToken(jobId, "jobId")], deps), "kill sandbox job"); }
export async function pullInstaboxPath(dataDir: string, box: string, remote: string, local: string, deps: CloudAdapterDeps) {
  const pullDeps = withTimeout(deps, Math.max(deps.timeoutMs ?? 0, 120_000));
  return checked(await instabox(dataDir, ["pull", assertCloudToken(box, "box"), assertCloudPath(remote), assertCloudPath(local)], pullDeps), "pull sandbox files");
}
export async function suspendInstaboxSandbox(dataDir: string, box: string, deps: CloudAdapterDeps) { return checked(await instabox(dataDir, ["suspend", assertCloudToken(box, "box")], deps), "suspend sandbox"); }

export function executeCloudG4Call(input: G4CallRequest, deps: CloudAdapterDeps & { fetchFn?: typeof fetch }): Promise<G4CallResponse> {
  const bin = resolveG4CallBin(deps.dataDir, deps.binPaths);
  return executeG4Call(input, { ...deps, binPaths: deps.binPaths ?? (bin ? [bin] : []), fetchFn: deps.fetchFn });
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function firstString(raw: Record<string, unknown>, names: string[]): string | undefined { for (const name of names) if (typeof raw[name] === "string" && (raw[name] as string).trim()) return (raw[name] as string).trim(); return undefined; }
export function parseG4LeaseList(raw: unknown): Array<{ owner: string; acquiredAt?: string | null; expiresAt?: string | null }> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const items = Array.isArray(raw) ? raw : typeof raw === "object" ? [raw] : typeof raw === "string" ? [raw] : undefined;
  if (!items) return undefined;
  const out: Array<{ owner: string; acquiredAt?: string | null; expiresAt?: string | null }> = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.push({ owner: item.trim(), acquiredAt: null, expiresAt: null });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const owner = firstString(rec, ["owner", "project", "holder", "client", "name"]);
    if (!owner) continue;
    out.push({
      owner,
      acquiredAt: firstString(rec, ["acquiredAt", "acquired_at", "since", "createdAt", "created_at"]) ?? null,
      expiresAt: firstString(rec, ["expiresAt", "expires_at", "until"]) ?? null,
    });
  }
  return out;
}
export function parseExplicitUnmanagedCount(value: unknown): number | null | "invalid" {
  const root = record(value);
  const data = record(root.data ?? root.result ?? root.describe ?? root);
  for (const container of [data, root]) {
    for (const key of ["unmanagedCount", "unmanaged_count", "unmanaged"] as const) {
      if (Object.prototype.hasOwnProperty.call(container, key)) {
        const raw = container[key];
        if (raw === undefined || raw === null) continue;
        if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
        if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
        return "invalid";
      }
    }
  }
  return null;
}
export function parseG4DescribePayload(value: unknown): Record<string, unknown> {
  const root = record(value); const data = record(root.data ?? root.result ?? root.describe ?? root);
  const parsedUnmanaged = parseExplicitUnmanagedCount(value);
  return { ...data, gatewayVersion: firstString(data, ["gatewayVersion", "gateway_version", "version", "build"]) ?? null, unmanagedCount: typeof parsedUnmanaged === "number" ? parsedUnmanaged : 0 };
}
export function inspectG4InstancesPayload(value: unknown): {
  valid: boolean;
  instances: Array<Record<string, unknown>>;
  unmanagedCount: number;
} {
  if (value === undefined || value === null || (typeof value !== "object" && !Array.isArray(value))) {
    return { valid: false, instances: [], unmanagedCount: 0 };
  }
  const explicitUnmanaged = parseExplicitUnmanagedCount(value);
  if (explicitUnmanaged === "invalid") return { valid: false, instances: [], unmanagedCount: 0 };
  const root = record(value);
  const data = record(root.data ?? root.result ?? root);
  const hasListField = Array.isArray(value) || ["instances", "items", "nodes", "gpus"].some((key) => Object.prototype.hasOwnProperty.call(data, key));
  if (!hasListField) return { valid: false, instances: [], unmanagedCount: 0 };
  const rawList = Array.isArray(value) ? value : data.instances ?? data.items ?? data.nodes ?? data.gpus;
  if (rawList !== null && !Array.isArray(rawList)) return { valid: false, instances: [], unmanagedCount: 0 };
  const listArr = Array.isArray(rawList) ? rawList : [];
  if (listArr.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    return { valid: false, instances: [], unmanagedCount: 0 };
  }
  const instances = (listArr as Record<string, unknown>[]).map((item) => {
    const rawIdle = item.idleSeconds ?? item.idle_seconds;
    const managed = !(item.managed === false || item.unmanaged === true || item.rogue === true);
    const leases = parseG4LeaseList(item.leases ?? item.lease);
    const held = typeof item.held === "boolean" ? item.held : leases && leases.length > 0 ? true : undefined;
    const lastCompletedAt = firstString(item, ["lastCompletedAt", "last_completed_at"]) ?? null;
    const lastActiveAt = firstString(item, ["lastActiveAt", "last_active_at"]) ?? null;
    return {
      endpoint: firstString(item, ["endpoint", "url", "id", "name"]) ?? "unknown",
      canStop: managed && (item.managed === true || item.unmanaged === false) && typeof item.endpoint === "string" && !!item.endpoint.trim(),
      account: firstString(item, ["account", "accountId", "account_id"]) ?? null,
      pool: firstString(item, ["pool", "poolId", "pool_id"]) ?? null,
      gpuType: firstString(item, ["gpuDisplay", "gpu_display", "gpuType", "gpu_type", "gpu"]) ?? null,
      status: firstString(item, ["status", "state", "phase"]) ?? "unknown",
      managed,
      idleSeconds: rawIdle !== undefined && rawIdle !== null && Number.isFinite(Number(rawIdle)) ? Number(rawIdle) : null,
      detail: firstString(item, ["detail", "message", "current_job_id", "worker_id"]) ?? null,
      ...(held !== undefined ? { held } : {}),
      ...(leases !== undefined ? { leases } : {}),
      ...(lastCompletedAt ? { lastCompletedAt } : {}),
      ...(lastActiveAt ? { lastActiveAt } : {}),
    };
  });
  const derivedUnmanaged = instances.filter((inst) => inst.managed === false).length;
  return { valid: true, instances, unmanagedCount: Math.max(explicitUnmanaged ?? 0, derivedUnmanaged) };
}
export function parseG4InstancesPayload(value: unknown): Array<Record<string, unknown>> {
  return inspectG4InstancesPayload(value).instances;
}
export function parseG4JobStatusPayload(value: unknown, expectedClientId?: string): { status: string; remoteJobId?: string; detail?: string } {
  const root = record(value);
  const listRaw = Array.isArray(value) ? value : Array.isArray(root.jobs) ? root.jobs : Array.isArray(root.items) ? root.items : undefined;
  if (listRaw) {
    const rows = listRaw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
    if (expectedClientId) {
      const matched = rows.filter((item) => firstString(item, ["clientId", "client_id", "client"]) === expectedClientId);
      if (matched.length !== 1) return { status: "uncertain", detail: matched.length > 1 ? "队列返回多条匹配记录，无法唯一归属" : "队列中未找到匹配的 clientId" };
      const row = matched[0]!;
      return { status: firstString(row, ["status", "state", "phase", "job_status"]) ?? "uncertain", remoteJobId: firstString(row, ["jobId", "job_id", "id"]), detail: firstString(row, ["detail", "message", "error"]) };
    }
    const row = rows[0] ? rows[0] : {};
    return { status: firstString(row, ["status", "state", "phase", "job_status"]) ?? "uncertain", remoteJobId: firstString(row, ["jobId", "job_id", "id"]), detail: firstString(row, ["detail", "message", "error"]) };
  }
  const data = record(root.job ?? root.data ?? root.result ?? root);
  if (expectedClientId) {
    const returnedClient = firstString(data, ["clientId", "client_id", "client"]) ?? firstString(root, ["clientId", "client_id", "client"]);
    if (returnedClient && returnedClient !== expectedClientId) {
      return { status: "uncertain", detail: "远端记录的 clientId 与当前任务不匹配" };
    }
  }
  return { status: firstString(data, ["status", "state", "phase", "job_status"]) ?? "uncertain", remoteJobId: firstString(data, ["jobId", "job_id", "id"]) ?? firstString(root, ["jobId", "job_id"]), detail: firstString(data, ["detail", "message", "error"]) };
}
