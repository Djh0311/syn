import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { redactSecrets } from "./blackbox";
import { GatewayPluginsStatusResponse } from "./protocol";
import { GatewayNativeIdentity } from "./gatewayVaultProtocol";
import { readRenewalOwnershipStatus } from "./renewalOwnership";
import { renderBridgeSwitch,inspectWindowsBridge,updateWindowsBridgeFromWsl,resolveStableNodeBin, resolveRealHome, renderService, mergeServiceDefinition, renderBridgeTaskUpdate, getAppVersion } from "./serviceUnit";
import {
  normalizeProbeTimeoutMs as normalizeProbeTimeoutMsStrict,
  MIN_PROBE_TIMEOUT_MS as SHARED_MIN_PROBE_TIMEOUT_MS,
  MAX_PROBE_TIMEOUT_MS as SHARED_MAX_PROBE_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS as SHARED_DEFAULT_PROBE_TIMEOUT_MS,
} from "./probeTimeout";
import {
  BACKEND_CORE_BUNDLES,
  BACKEND_OPTIONAL_BUNDLES,
  BACKEND_VERSION_BUNDLES,
} from "./releaseArtifacts";
import { assertDowngradeDataCompatible, isVersionAtLeast038 } from "./downgradeDataGuard";

function readDatabaseSchemaVersion(dir: string): { version: number } {
  const file = path.join(dir, "kernel.sqlite");
  if (fs.statSync(file, { throwIfNoEntry: false }) === undefined) return { version: 0 };
  const readVersion = (source: string) => {
    const reader = new DatabaseSync(source, { readOnly: true });
    try {
      return Number(reader.prepare("PRAGMA user_version").get()!.user_version);
    } finally {
      reader.close();
    }
  };
  const hasJournal = () => fs.existsSync(file + "-wal") || fs.existsSync(file + "-journal");
  const readJournaledVersion = () => {
    if (!fs.existsSync(file + "-wal") || fs.existsSync(file + "-shm")) return readVersion(file);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "syn-db-inspect-"));
    try {
      const copy = path.join(scratch, "kernel.sqlite");
      const stamp = (source: string) => {
        const stat = fs.statSync(source, { bigint: true });
        return [stat.ino, stat.size, stat.ctimeNs].join(":");
      };
      const before = [stamp(file), stamp(file + "-wal")];
      fs.copyFileSync(file, copy);
      fs.copyFileSync(file + "-wal", copy + "-wal");
      if (before[0] !== stamp(file) || before[1] !== stamp(file + "-wal")) {
        throw new Error("检查期间数据库已更改，请重试");
      }
      return readVersion(copy);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  };
  if (hasJournal()) return { version: readJournaledVersion() };
  const version = readVersion(pathToFileURL(file).href + "?immutable=1");
  return { version: hasJournal() ? readJournaledVersion() : version };
}

function resolvePsExecutable(): string {
  for (const candidate of ["/bin/ps", "/usr/bin/ps"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "ps";
}

function listTreePids(rootPid: number): number[] {
  if (process.platform === "win32") return [];
  const psArgs = ["-eo", process.platform === "linux" ? "pid=,ppid=,pgid=,sess=,stat=" : "pid=,ppid=,pgid=,stat="];
  const output = execFileSync(resolvePsExecutable(), psArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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
        state: tail.at(-1) ?? "",
      };
    });
  const owned = new Set<number>([rootPid]);
  let size = 0;
  do {
    size = owned.size;
    for (const r of rows) {
      if ((process.platform === "linux" && r.sess === rootPid) || r.group === rootPid || owned.has(r.parent)) {
        owned.add(r.pid);
      }
    }
  } while (size !== owned.size);
  return rows.filter((r) => owned.has(r.pid) && !r.state.startsWith("Z")).map((r) => r.pid);
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }
    return;
  }
  const signal = (pid: number, sig: NodeJS.Signals) => {
    try { process.kill(pid, sig); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
  };
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    const pids = listTreePids(child.pid);
    if (!pids.length) return;
    signal(-child.pid, sig);
    for (const pid of pids) signal(pid, sig);
    const end = Date.now() + 1500;
    do {
      await delay(30);
      if (!listTreePids(child.pid).length) return;
    } while (Date.now() < end);
  }
  throw Error("Probe child process tree is still running");
}

export const VERSION_BUNDLE_FILES = BACKEND_CORE_BUNDLES;
export const OPTIONAL_VERSION_BUNDLE_FILES = BACKEND_OPTIONAL_BUNDLES;
export { BACKEND_VERSION_BUNDLES };
export const DEFAULT_PROBE_TIMEOUT_MS = SHARED_DEFAULT_PROBE_TIMEOUT_MS as number;
export const MIN_PROBE_TIMEOUT_MS = SHARED_MIN_PROBE_TIMEOUT_MS as number;
export const MAX_PROBE_TIMEOUT_MS = SHARED_MAX_PROBE_TIMEOUT_MS as number;
export function normalizeProbeTimeoutMs(value: unknown): number {
  return normalizeProbeTimeoutMsStrict(value) as number;
}
export type BundleFile = typeof VERSION_BUNDLE_FILES[number];
export type OptionalBundleFile = typeof OPTIONAL_VERSION_BUNDLE_FILES[number];
const versionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/).refine(
  v => v.toLowerCase() !== "state.json" && !/[.\s]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v),
  "版本号与保留路径冲突",
);
const bundleFileEntrySchema = z.object({ size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const manifestSchema = z.object({
  version: versionId, bridgeVersion:versionId.optional(), stagedAt: z.iso.datetime(),
  files: z.record(z.enum(VERSION_BUNDLE_FILES), bundleFileEntrySchema),
  optionalFiles: z.object({ "codemode-worker.mjs": bundleFileEntrySchema.optional() }).optional(),
});
export type VersionManifest = z.infer<typeof manifestSchema>;
const stateSchema = z.object({
  schemaVersion: z.literal(1), bridgeVersion:versionId.optional(),previousBridgeVersion:versionId.optional(), activeVersion: versionId.nullable(), previousVersion: versionId.nullable(), updatedAt: z.iso.datetime(),
  history: z.array(z.object({ action: z.enum(["stage", "apply", "rollback"]), version: versionId, fromVersion: versionId.nullable().optional(),
    at: z.iso.datetime(), ok: z.boolean(), bridgeVersion:versionId.optional(),fromBridgeVersion:versionId.optional(),fromBridgeHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),wslBridge:z.boolean().optional(), serviceFiles: z.boolean().optional(), note: z.string().optional() })),
});
export type UpgradeState = z.infer<typeof stateSchema>;
type Entry = UpgradeState["history"][number];
const now = () => new Date().toISOString();
const root = (dataDir: string) => path.resolve(dataDir, "versions");
function directory(dir: string, create = false) {
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw Error("需要普通目录 " + dir);
  return dir;
}
function versionDir(dataDir: string, version: string) {
  if (!versionId.safeParse(version).success) throw Error("非法版本号");
  return path.join(directory(root(dataDir)), version);
}
function regularFile(file: string) {
  if (!fs.lstatSync(file).isFile()) throw Error("需要普通文件 " + path.basename(file));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error("需要普通文件 " + path.basename(file));
    const bytes = fs.readFileSync(fd);
    if (!bytes.length) throw Error("空文件 " + path.basename(file));
    return bytes;
  } finally { fs.closeSync(fd); }
}
function present(file: string) { return !!fs.lstatSync(file, { throwIfNoEntry: false }); }
function json(file: string) { return JSON.parse(regularFile(file).toString("utf8")); }
function storedUpgradeState(dataDir: string): UpgradeState {
  const versions = root(dataDir);
  const file = path.join(versions, "state.json");
  if (present(versions)) {
    directory(versions);
    if (present(file)) return stateSchema.parse(json(file));
  }
  return { schemaVersion: 1, activeVersion: null, previousVersion: null, updatedAt: new Date(0).toISOString(), history: [] };
}
function rescueCommand(dataDir: string) {
  const launcher = path.resolve(dataDir, "rollback-launcher.mjs");
  const escaped = process.platform === "win32" ? launcher.replaceAll("'", "''") : launcher.replaceAll("'", "'\\''");
  return "node '" + escaped + "' --reload";
}
export function readUpgradeState(dataDir: string) {
  return { ...storedUpgradeState(dataDir), rescueCommand: rescueCommand(dataDir) };
}
export function inferBaselineVersion(dataDir: string, platform = process.platform): string | null {
  try {
    const bin = directory(path.resolve(dataDir, "bin"));
    const windows = platform === "win32";
    const shim = regularFile(path.join(bin, windows ? "syn.cmd" : "syn")).toString("utf8");
    const args = windows
      ? /^@echo off\r?\nsetlocal DisableDelayedExpansion\r?\n(?:set "ELECTRON_RUN_AS_NODE=1"\r?\n)?"([^"\r\n]+)" "([^"\r\n]+)" %\*(?:\r?\n)?$/.exec(shim)
      : /^#!\/bin\/sh\n(?:export ELECTRON_RUN_AS_NODE=1\n)?exec '([^'\n]+)' '([^'\n]+)' "\$@"\n?$/.exec(shim);
    if (!args) return null;
    const script = windows ? args[2].replaceAll("%%", "%") : args[2];
    const version = path.basename(path.dirname(script));
    const dir = versionDir(dataDir, version);
    if (path.normalize(script) !== path.join(dir, "syn.cjs")) return null;
    directory(dir);
    return version;
  } catch { return null; }
}
export function listInstalledVersions(dataDir: string): string[] {
  const versions = root(dataDir);
  if (!present(versions)) return [];
  const history = readUpgradeState(dataDir).history;
  const times = new Map(history.filter(e => e.ok).map(e => [e.version, Date.parse(e.at)]));
  return fs.readdirSync(directory(versions), { withFileTypes: true })
    .filter(e => e.isDirectory() && versionId.safeParse(e.name).success)
    .map(e => ({ version: e.name, time: times.get(e.name) ?? fs.statSync(path.join(versions, e.name)).mtimeMs }))
    .sort((a,b) => b.time - a.time || b.version.localeCompare(a.version)).map(e => e.version);
}
type Check = { stage: string; ok: boolean; detail?: string };
// Check only the worker bootstrap contract, which predates newer quota DTO
// fields (wrote, quotaRevision). Older rollback candidates must still probe.
const bootstrapUsageResponse = z.object({ results: z.array(z.object({ source: z.string(), ok: z.boolean(),
  data: z.object({ pid: z.int().positive().optional(), remaining: z.number().optional(), limit: z.number().optional() }).optional(),
})) });
function describe(error: unknown) { return redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 2000); }
function scan(dir: string, version: string, checks: Check[], destination?: string, verify = true): VersionManifest {
  directory(dir);
  const file = path.join(dir, "manifest.json");
  const expected = verify && present(file) ? manifestSchema.parse(json(file)) : undefined;
  if (expected && expected.version !== version) throw Error("manifest 版本号不匹配");
  const files = {} as VersionManifest["files"];
  for (const name of VERSION_BUNDLE_FILES) {
    const bytes = regularFile(path.join(dir, name));
    const size = bytes.length, sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expected && (expected.files[name].sha256 !== sha256 || expected.files[name].size !== size))
      throw Error(name + " 大小或 SHA256 不匹配");
    if (destination) fs.writeFileSync(path.join(destination, name), bytes, { mode: 0o600, flag: "wx" });
    files[name] = { size, sha256 };
    checks.push({ stage: name, ok: true });
  }
  const requireOptionalBundles = isVersionAtLeast038(version);
  const optionalFiles: NonNullable<VersionManifest["optionalFiles"]> = {};
  for (const name of OPTIONAL_VERSION_BUNDLE_FILES) {
    const expectedEntry = expected?.optionalFiles?.[name];
    const full = path.join(dir, name);
    if (!requireOptionalBundles && !expectedEntry && !present(full)) continue;
    if (requireOptionalBundles && expected && !expectedEntry) {
      throw Error(name + " 缺失（0.3.8+ manifest 必需产物）");
    }
    if (requireOptionalBundles && !present(full)) {
      throw Error("缺失 0.3.8+ 必需产物 " + name);
    }
    const bytes = regularFile(full);
    const size = bytes.length, sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expectedEntry && (expectedEntry.sha256 !== sha256 || expectedEntry.size !== size))
      throw Error(name + " 大小或 SHA256 不匹配");
    if (destination) fs.writeFileSync(path.join(destination, name), bytes, { mode: 0o600, flag: "wx" });
    optionalFiles[name] = { size, sha256 };
    checks.push({ stage: name, ok: true });
  }
  return {
    version,
    bridgeVersion: version,
    stagedAt: now(),
    files,
    ...(Object.keys(optionalFiles).length ? { optionalFiles } : {}),
  };
}
export function verifyVersionIntegrity(dataDir: string, version: string) {
  const checks: Check[] = [];
  try {
    scan(versionDir(dataDir, version), version, checks);
    return { ok: true as const, version, checks };
  } catch (e) {
    const error = describe(e);
    checks.push({ stage: "integrity", ok: false, detail: error });
    return { ok: false as const, version, error, checks };
  }
}

function tempName(dir: string) { return path.join(dir, ".upgrade-" + randomUUID()); }
function writeAtomic(file: string, bytes: Buffer | string, mode: number) {
  const tmp = tempName(directory(path.dirname(file), true));
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx", mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
function record(state: UpgradeState, entry: Entry) {
  state.updatedAt = entry.at;
  state.history.push(entry);
  return JSON.stringify(state, null, 2) + "\n";
}
function lock(dataDir: string) {
  const file = path.join(directory(root(dataDir), true), ".upgrade-lock.sqlite");
  // SQLite releases the writer lock even when an updater exits unexpectedly.
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  fs.closeSync(fd);
  if (!fs.lstatSync(file).isFile()) throw Error("升级锁文件异常");
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); }
  catch (e) {
    db.close();
    if ((e as { errcode?: number }).errcode === 5) throw Error("另一个升级操作正在运行");
    throw e;
  }
  return () => db.close();
}
// fs.rename cannot replace a populated directory. Use the OS exchange
// primitive for overwrites so readers always see a complete directory.
function exchangeDirectories(left: string, right: string) {
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw Error("此平台无法原子覆盖已有版本目录，请使用新的版本号");
  const helper = [
    "import ctypes, os, sys",
    "lib = ctypes.CDLL(None, use_errno=True)",
    "a, b = map(os.fsencode, sys.argv[1:])",
    "rc = lib.renameat2(-100, a, -100, b, 2) if sys.platform == 'linux' else lib.renamex_np(a, b, 2)",
    "if rc: raise OSError(ctypes.get_errno(), 'directory exchange failed')",
  ].join("\n");
  try { execFileSync("/usr/bin/python3", ["-I", "-S", "-c", helper, left, right], { stdio: "ignore" }); }
  catch { throw Error("目录原子交换失败，请确认系统 Python 3 和文件系统支持目录交换，或使用新的版本号"); }
}
interface StageOptions { dataDir: string; version: string; sourceDir: string; overwrite?: boolean }
function stageLocked({ dataDir, version, sourceDir, overwrite }: StageOptions) {
  const target = versionDir(dataDir, version), state = storedUpgradeState(dataDir);
  const exists = present(target);
  if (exists) {
    if (overwrite && state.activeVersion === null) throw Error("未登记在用版本，请改用新版本号");
    directory(target);
    const protecting = [state.activeVersion, state.previousVersion, inferBaselineVersion(dataDir)].some(v => v &&
      present(path.join(root(dataDir), v)) && fs.realpathSync.native(target) === fs.realpathSync.native(path.join(root(dataDir), v)));
    if (!overwrite || protecting) throw Error("版本已存在或正在使用");
  }
  const tmp = fs.mkdtempSync(path.join(root(dataDir), ".stage-"));
  let published = false, keepBackup = false;
  try {
    const manifest = scan(sourceDir, version, [], tmp, false);
    fs.writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    if (exists) exchangeDirectories(tmp, target);
    else fs.renameSync(tmp, target);
    published = true;
    writeAtomic(path.join(root(dataDir), "state.json"), record(state, { action: "stage", version, at: manifest.stagedAt, ok: true }), 0o600);
    return manifest;
  } catch (e) {
    if (published && exists) {
      keepBackup = true;
      exchangeDirectories(tmp, target);
      keepBackup = false;
    } else if (published) fs.renameSync(target, tmp);
    throw e;
  } finally {
    if (!keepBackup) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
export function stageVersion(options: StageOptions) {
  const release = lock(options.dataDir);
  try { return stageLocked(options); } finally { release(); }
}

async function freePorts() {
  const servers: net.Server[] = [];
  try {
    while (servers.length < 4) {
      const s = net.createServer();
      await new Promise<void>((resolve, reject) => s.once("error", reject).listen(0, "127.0.0.1", resolve));
      if ([3425, 3430, 3446].includes((s.address() as net.AddressInfo).port)) {
        await new Promise<void>(resolve => s.close(() => resolve()));
      } else servers.push(s);
    }
    return servers.map(s => String((s.address() as net.AddressInfo).port));
  } finally { await Promise.all(servers.map(s => new Promise<void>(resolve => s.close(() => resolve())))); }
}
// A single signal may interrupt several probes in the same process. Exit only
// after the last probe has closed its children and removed its scratch space.
const probeStops = new Set<() => void>();
let exitSignal: "SIGINT" | "SIGTERM" | undefined;
function interruptProbes(signal: "SIGINT" | "SIGTERM") {
  exitSignal ??= signal;
  for (const stop of probeStops) stop();
}
function registerProbe(stop: () => void) {
  if (!probeStops.size) {
    process.on("SIGINT", interruptProbes);
    process.on("SIGTERM", interruptProbes);
  }
  probeStops.add(stop);
  return () => {
    probeStops.delete(stop);
    if (!probeStops.size) {
      process.off("SIGINT", interruptProbes);
      process.off("SIGTERM", interruptProbes);
      if (exitSignal) process.exit(exitSignal === "SIGINT" ? 130 : 143);
    }
  };
}
interface ProbeOptions {
  dataDir: string;
  version: string;
  nodeBin?: string;
  timeoutMs?: number;
  inspectSchemaVersion?: (dir: string) => { version: number };
  killTree?: (child: ChildProcess) => Promise<void>;
}
export async function probeVersion({
  dataDir,
  version,
  nodeBin,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  inspectSchemaVersion = readDatabaseSchemaVersion,
  killTree = terminateProcessTree,
}: ProbeOptions) {
  timeoutMs = normalizeProbeTimeoutMs(timeoutMs);
  const integrity = verifyVersionIntegrity(dataDir, version);
  if (!integrity.ok) return { ...integrity, stage: "integrity", timeoutMs };
  const { checks } = integrity;
  let stage = "integrity", tmp: string | undefined;
  const children: ReturnType<typeof start>[] = [];
  function start(name: BundleFile, args: string[], env: NodeJS.ProcessEnv, nodeArgs: string[] = []) {
    if (exitSignal) throw Error("试运行已中断");
    const child = spawn(resolveStableNodeBin(nodeBin), [...nodeArgs, path.join(tmp!, "bundle", name), ...args], {
      env, cwd: tmp, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => { /* Early exit is checked by the probe. */ });
    child.stdin.end(name === "syn-mcp.cjs" ? JSON.stringify({jsonrpc:"2.0", id:1, method:"ping"}) + "\n" : undefined);
    let stdout = "", stderr = "", failure = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += String(chunk).slice(0, 8192 - stdout.length); });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += String(chunk).slice(0, 8192 - stderr.length); });
    child.once("error", e => { failure = e.message; });
    let ended = false;
    const closed = new Promise<void>(resolve => child.once("close", () => { ended = true; resolve(); }));
    return { child, closed, ended: () => ended, name, stdout: () => stdout, stderr: () => stderr, failure: () => failure };
  }
  const interrupted = new AbortController();
  const unregister = registerProbe(() => {
    interrupted.abort();
    for (const { child, name } of children) {
      if (!child.pid) continue;
      try {
        // Let the gateway close and reap its detached plugin workers. On
        // Windows the finally block terminates the entire tree via taskkill.
        if (name === "account-gateway.cjs") {
          if (process.platform !== "win32") child.kill("SIGTERM");
        } else if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch { /* A child may already be gone. Final teardown also checks its tree. */ }
    }
  });
  try {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "syn-upgrade-probe-")));
    const bundle = directory(path.join(tmp, "bundle"), true);
    scan(versionDir(dataDir, version), version, [], bundle);
    stage = "ports";
    const [gw, mcp, kernel, bridgePort] = await freePorts();
    const url = (port: string) => "http://127.0.0.1:" + port;
    const env = { HOME: tmp, USERPROFILE: tmp, APPDATA: tmp, LOCALAPPDATA: tmp, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      SystemRoot: process.env.SystemRoot, PATH: path.dirname(resolveStableNodeBin(nodeBin)), SYN_V2_DATA_DIR: tmp,
      SYN_SECRET_STORE: "file",
      SYN_V2_DISABLE_AUTO_MAGPIE: "1", SYN_V2_DISABLE_AUTO_PROBE: "1", SYN_V2_DISABLE_DEFAULT_MCP: "1",
      SYN_GATEWAY_BACKEND: "own", SYN_V2_RADAR_DIR: path.join(tmp, "radar"),
      SYN_OWN_GATEWAY_URL: url(gw), SYN_OWN_MCP_URL: url(mcp) };
    const deadline = Date.now() + timeoutMs;
    function checkRunning() {
      if (exitSignal) throw Error("试运行已中断");
      for (const p of children) {
        if (p.failure() || p.child.signalCode || (p.child.exitCode !== null && (["kernel.cjs", "account-gateway.cjs"].includes(p.name) || p.child.exitCode !== 0)))
          throw Error(p.name + " 提前退出 " + (p.failure() || p.child.signalCode || p.child.exitCode));
      }
      if (!Number.isFinite(deadline) || Date.now() >= deadline) throw Error("试运行超时");
    }
    async function health(port: string, endpoint: string, backend?: string) {
      for (;;) {
        checkRunning();
        let response: Response;
        try {
          response = await fetch(url(port) + endpoint, { redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(500, deadline - Date.now()))) });
        } catch { await delay(30); continue; }
        if (response.status !== 200) throw Error(endpoint + " HTTP " + response.status);
        const body = await response.json();
        if (body?.ok !== true || (backend && body.backend !== backend)) throw Error(endpoint + " 健康响应异常");
        if (body.degraded || body.database?.degraded) throw Error("数据库降级");
        if (endpoint === "/api/health" && body.version !== version)
          throw Error("候选内核自报版本与目标版本不一致");
        checkRunning();
        return typeof body.version === "string" ? body.version : undefined;
      }
    }
    stage = "cli";
    const cli = start("syn.cjs", ["--help"], env);
    children.push(cli);
    while (cli.child.exitCode === null) { checkRunning(); await delay(20); }
    await Promise.race([cli.closed, delay(20)]);
    checkRunning();
    if (!/syn/i.test(cli.stdout() + cli.stderr())) throw Error("帮助输出缺少 syn");
    checks.push({ stage, ok: true });
    for (const name of ["syn-mcp.cjs", "bridge.cjs"] as const) {
      stage = name === "syn-mcp.cjs" ? "mcp" : "bridge";
      const proc = start(name, [], env, name === "bridge.cjs" ? ["--check"] : []);
      children.push(proc);
      while (!proc.ended()) { checkRunning(); await delay(20); }
      checkRunning();
      if (name === "syn-mcp.cjs") {
        const pong = JSON.parse(proc.stdout());
        if (pong?.jsonrpc !== "2.0" || pong.id !== 1 || !pong.result || pong.error) throw Error("MCP ping 失败");
      }
      checks.push({ stage, ok: true });
    }
    stage = "bridge_e2e";
    const challenge = randomUUID(), answer = randomUUID();
    const mock = net.createServer(socket => {
      let request = "";
      socket.setTimeout(500,()=>socket.destroy()).on("error",()=>{}).on("data",chunk=>{
        request += chunk;
        if (request === challenge) socket.end(answer);
      });
    });
    await new Promise<void>((resolve,reject)=>mock.once("error",reject).listen(0,"127.0.0.1",resolve));
    try {
      const target = String((mock.address() as net.AddressInfo).port);
      const forwarder = start("bridge.cjs",["--listen-host","127.0.0.1","--listen-port",bridgePort,
        "--target-host","127.0.0.1","--target-port",target,"--log-dir",tmp],env);
      children.push(forwarder);
      for (;;) {
        checkRunning();
        if (forwarder.ended()) throw Error("Bridge 在完成回环验证前退出");
        const reply = await new Promise<string>(resolve=>{
          const socket = net.connect(Number(bridgePort),"127.0.0.1",()=>socket.write(challenge));
          let result = "";
          socket.setTimeout(500,()=>socket.destroy()).on("error",()=>{}).on("data",chunk=>{result += chunk;})
            .on("close",()=>resolve(result));
        });
        if (reply === answer) break;
        await delay(20);
      }
      checks.push({stage,ok:true});
    } finally { await new Promise<void>(resolve=>mock.close(()=>resolve())); }
    stage = "gateway";
    const gatewayProcess = start("account-gateway.cjs", ["--host", "127.0.0.1", "--port", gw, "--mcp-port", mcp,
      "--state-dir", path.join(tmp, "account-gateway"), "--lenny-home", path.join(tmp, "lenny"), "--config-home", path.join(tmp, "magpie")], env);
    children.push(gatewayProcess);
    const gatewayVersion = await health(gw, "/status", "syn-account-gateway");
    if (gatewayVersion !== undefined && gatewayVersion !== version) throw Error("候选网关自报版本与目标版本不一致");
    checks.push({ stage, ok: true });
    stage = "plugin_worker";
    const plugin = directory(path.join(tmp, "magpie/plugins/opencode-warp-oz"), true);
    fs.writeFileSync(path.join(plugin, "index.mjs"), `
      import { realpathSync } from "node:fs";
      import { resolve } from "node:path";
      export default () => ({ auth: { usage: async () => {
        if (!process.argv.includes("--plugin-worker") ||
            realpathSync(process.argv[1]) !== realpathSync(resolve("bundle/account-gateway.cjs")))
          throw Error("Expected the bundled plugin-worker entrypoint");
        return { remaining: 88, limit: 100, pid: process.pid };
      } } });
    `, { flag: "wx", mode: 0o600 });
    async function pluginRequest(endpoint: string, init?: RequestInit) {
      checkRunning();
      const response = await fetch(url(gw) + endpoint, { ...init, redirect: "error",
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) });
      if (!response.ok) throw Error(endpoint + " HTTP " + response.status);
      return await response.json();
    }
    const collected = await pluginRequest("/api/plugins/usage/collect", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sources: ["warp"] }),
    });
    // The current gateway reports aggregate transport success via HTTP 200;
    // if a candidate also reports a top-level ok, it must not contradict it.
    const result = bootstrapUsageResponse.safeParse(collected);
    const usage = result.data?.results.find(row => row.source === "warp");
    const workerPid = usage?.data?.pid;
    if ((collected?.ok !== undefined && collected.ok !== true) || usage?.ok !== true || !workerPid ||
        workerPid === gatewayProcess.child.pid || usage.data?.remaining !== 88 || usage.data?.limit !== 100)
      throw Error("Warp 插件子进程用量采集验证失败");
    const status = GatewayPluginsStatusResponse.safeParse(await pluginRequest("/api/plugins/status"));
    const worker = status.data?.plugins.find(row => row.source === "warp");
    if (!worker || worker.lastOkAt === null || worker.crashCount !== 0 || worker.timeoutCount !== 0 ||
        !((worker.state === "idle" && worker.pid === workerPid) || (worker.state === "stopped" && worker.pid === null)))
      throw Error("Warp 插件子进程状态验证失败");
    checks.push({ stage, ok: true });
    stage = "kernel";
    const kernelProcess = start("kernel.cjs", ["--host", "127.0.0.1", "--port", kernel, "--data-dir", tmp], env);
    children.push(kernelProcess);
    const kernelVersion = await health(kernel, "/api/health");
    checks.push({ stage, ok: true });
    stage = "database";
    const db = fs.lstatSync(path.join(tmp, "kernel.sqlite"));
    if (!db.isFile() || db.size === 0 || /DB_VERSION_TOO_NEW|DatabaseDowngradeError|数据库版本.*高于/.test(kernelProcess.stderr()))
      throw Error("数据库初始化失败或触发降级保护");
    const supported = inspectSchemaVersion(tmp).version;
    const live = path.resolve(dataDir, "kernel.sqlite");
    if (present(live) && !fs.lstatSync(live).isFile()) throw Error("需要普通 SQLite 文件");
    if (inspectSchemaVersion(dataDir).version > supported) throw Error("当前 SQLite user_version 高于候选版本");
    checks.push({ stage, ok: true });
    stage = "plugin_worker_reap";
    checkRunning();
    // The host keeps an idle worker for reuse. Shut down the isolated gateway
    // before asserting the observed PID is gone; never signal a PID from HTTP.
    if (process.platform === "win32") await killTree(gatewayProcess.child);
    else gatewayProcess.child.kill("SIGTERM");
    const workerAlive = () => {
      try { process.kill(workerPid, 0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    };
    while (!gatewayProcess.ended() || workerAlive()) {
      if (exitSignal || Date.now() >= deadline) throw Error("Warp 插件子进程未在网关关闭后回收");
      await delay(20);
    }
    if (process.platform !== "win32" && gatewayProcess.child.exitCode !== 0)
      throw Error("账号网关未正常关闭");
    checks.push({ stage, ok: true });
    return { ok: true as const, version, checks, kernelVersion, gatewayVersion, timeoutMs };
  } catch (e) {
    const details = children.map(p => redactSecrets(p.stderr()).slice(-500)).filter(Boolean);
    const error = [describe(e), ...details].join("\n");
    checks.push({ stage, ok: false, detail: error });
    return { ok: false as const, version, stage, error, checks, timeoutMs };
  } finally {
    try {
      const results = await Promise.allSettled(children.map(async p => {
        let killError: unknown;
        try {
          await killTree(p.child);
        } catch (err) {
          killError = err;
        }
        const timeout = new AbortController();
        try {
          await Promise.race([p.closed, delay(5000, undefined, { signal: timeout.signal }).then(() => {
            p.child.stdout.destroy();
            p.child.stderr.destroy();
            throw Error(p.name + " 关闭等待超时");
          })]);
        } finally { timeout.abort(); }
        if (killError !== undefined) throw killError;
      }));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      try { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
      finally { unregister(); }
    }
    if (exitSignal) throw Error("试运行已中断");
  }
}

interface SwitchOptions {
  updateWindowsBridge?:boolean;
  probeTimeoutMs?: number;
  lennyHome?: string;
  configHome?: string;
  dataDir: string; nodeBin?: string; skipProbe?: boolean; home?: string; updateServiceFiles?: boolean; platform?: NodeJS.Platform;
}
interface OutputFile { file: string; content: string; mode: number }
function publish(files: OutputFile[], afterInstall?: () => void) {
  // Prepare every output before replacing the first live file. Keep the old inode
  // until state.json (the final rename) has been published successfully.
  const pending: { file: string; tmp: string; backup?: string; installed: boolean }[] = [];
  try {
    for (const { file, content, mode } of files) {
      const dir = directory(path.dirname(file), true);
      const item: typeof pending[number] = { file, tmp: tempName(dir), installed: false };
      pending.push(item);
      fs.writeFileSync(item.tmp, content, { mode, flag: "wx" });
      fs.chmodSync(item.tmp, mode);
      if (present(file)) {
        if (!fs.lstatSync(file).isFile()) throw Error("无法替换非常规文件 " + file);
        const backup = tempName(dir);
        fs.linkSync(file, backup);
        item.backup = backup;
      }
    }
    for (const item of pending) {
      fs.renameSync(item.tmp, item.file);
      item.installed = true;
    }
    afterInstall?.();
  } catch (e) {
    for (const item of pending.slice().reverse()) {
      if (!item.installed) continue;
      if (item.backup) fs.renameSync(item.backup, item.file);
      else fs.unlinkSync(item.file);
    }
    throw e;
  } finally {
    for (const item of pending) {
      fs.rmSync(item.tmp, { force: true });
      if (item.backup) fs.rmSync(item.backup, { force: true });
    }
  }
}
export function serviceOutputs(
  platform: NodeJS.Platform,
  home: string,
  dataDir: string,
  version: string,
  node: string,
  paths?: { lennyHome?: string; configHome?: string },
) {
  if (platform === "win32") {
    const dir = versionDir(dataDir, version);
    const bridge = path.join(directory(path.join(directory(dir), "dist"), true), "main", "bridge.cjs");
    const update = path.join(dataDir, "upgrade", "SynV2Bridge.ps1");
    return { files: [
      {file: bridge, content: regularFile(path.join(dir, "bridge.cjs")).toString("utf8"), mode: 0o600},
      {file: update, content: "\uFEFF" + renderBridgeTaskUpdate(node, path.win32.normalize(bridge)), mode: 0o600},
    ], reloadHint: "SynV2Bridge 任务定义将在下次启动时生效" };
  }
  if (platform !== "linux" && platform !== "darwin") throw Error("未知服务平台");
  const launchd = platform === "darwin";
  const files = (launchd ? ["account-gateway", "kernel", "bridge"] as const : ["account-gateway", "kernel"] as const).map(name => {
    const file = launchd ? path.join(home, "Library/LaunchAgents", "syn." + name + ".plist") :
      path.join(home, ".config/systemd/user", "syn-" + name + ".service");
    const args = name === "bridge" ? ["--watch", "--listen-port", "18940", "--target-host", "127.0.0.1", "--target-port", "18940", "--data-dir", dataDir, "--already-running-ok"] : name === "kernel" ? ["--data-dir", dataDir] : [
      "--state-dir", path.join(dataDir, "account-gateway"),
      ...(paths?.lennyHome ? ["--lenny-home", paths.lennyHome] : []),
      ...(paths?.configHome ? ["--config-home", paths.configHome] : []),
    ];
    const format = launchd ? "launchd" : "systemd";
    const generated = renderService(name, { "print-service": format, version, "node-bin": node }, home, dataDir, args);
    const content = present(file) ? mergeServiceDefinition(format, regularFile(file).toString("utf8"), generated) : generated;
    return { file, mode: 0o600, content: content.trimEnd() + "\n" };
  });
  return { files, reloadHint: launchd ? "请在授权后用 launchctl 重新加载syn.account-gateway、syn.kernel、syn.bridge 三个 LaunchAgent" : "请执行 systemctl --user daemon-reload，并在授权后重启对应服务" };
}
function shimOutput(dataDir: string, version: string, node: string, platform: NodeJS.Platform) {
  const windows = platform === "win32";
  const shimPath = path.join(dataDir, "bin", windows ? "syn.cmd" : "syn");
  const script = path.join(versionDir(dataDir, version), "syn.cjs");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  if (windows && [node, script].some(s => /["\r\n]/.test(s))) throw Error("Windows 命令路径非法");
  const content = windows ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + node.replaceAll("%", "%%") + '" "' +
    script.replaceAll("%", "%%") + '" %*\r\n' : "#!/bin/sh\nexec " + quote(node) + " " + quote(script) + ' "$@"\n';
  return {file: shimPath, mode: 0o755, content};
}
async function switchLocked(action: "apply" | "rollback", version: string, options: SwitchOptions) {
  const dataDir = path.resolve(options.dataDir), platform = options.platform ?? process.platform;
  assertDowngradeDataCompatible({ targetVersion: version, dataDir });
  const node = resolveStableNodeBin(options.nodeBin, platform, { realHome: options.home });
  const state = storedUpgradeState(dataDir), fromVersion = state.activeVersion ?? inferBaselineVersion(dataDir, platform);
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const result = options.skipProbe
    ? verifyVersionIntegrity(dataDir, version)
    : await probeVersion({ dataDir, version, nodeBin: node, timeoutMs: probeTimeoutMs });
  const stateFile = path.join(root(dataDir), "state.json");
  if (!result.ok) {
    // Only legal identifiers can appear in the state file.
    if (versionId.safeParse(version).success) writeAtomic(stateFile, record(state, {
      action, version, fromVersion, at: now(), ok: false, note: result.error,
    }), 0o600);
    throw Error("拒绝切换，版本校验或试运行失败：" + result.error);
  }
  const services = options.updateServiceFiles
    ? serviceOutputs(platform, resolveRealHome(options.home), dataDir, version, node, {
        lennyHome: options.lennyHome,
        configHome: options.configHome,
      })
    : { files: [], reloadHint: undefined };
  const wslBridge = options.updateWindowsBridge === true;
  if (wslBridge && (process.platform !== "linux" || !/microsoft/i.test(os.release())))
    throw Error("Windows Bridge 跨系统更新需要 WSL");
  const updateBridge = wslBridge || (platform === "win32" && !!services.files.length);
  const priorBridge = wslBridge ? inspectWindowsBridge() : undefined;
  const fromBridgeVersion = priorBridge?.version ?? state.bridgeVersion;
  const transition = state.history.findLast(e=>e.ok && e.action !== "stage");
  const restoreBridge = wslBridge && action === "rollback" && transition?.fromVersion === version &&
    transition.version === fromVersion && transition.wslBridge && transition.fromBridgeVersion && transition.fromBridgeHash
      ? {version:transition.fromBridgeVersion,sha256:transition.fromBridgeHash} : undefined;
  const bridgeVersion = restoreBridge?.version ?? (updateBridge ? version : state.bridgeVersion);
  const source = path.join(versionDir(dataDir,version),"bridge.cjs");
  const nextBridge = priorBridge && (restoreBridge ?? {version,sha256:createHash("sha256").update(regularFile(source)).digest("hex")});
  if (updateBridge) {
    state.previousBridgeVersion = fromBridgeVersion;
    state.bridgeVersion = bridgeVersion;
  }
  const shim = shimOutput(dataDir, version, node, platform);
  const shimPath = shim.file;
  if (version !== fromVersion) state.previousVersion = fromVersion;
  state.activeVersion = version;
  const previous = state.previousVersion;
  const recovery = {
    activeVersion: version, previousVersion: previous, platform, bridgeVersion, previousBridgeVersion:fromBridgeVersion,wslBridge,
    wslBridgeHash:nextBridge?.sha256, previousBridgeHash:priorBridge?.sha256,
    shim: previous && shimOutput(dataDir, previous, node, platform),
    units: platform === "win32" ? [] : services.files.map(f => f.file),
    windowsTask: previous && services.files.length && platform === "win32" ?
      renderBridgeTaskUpdate(node, path.win32.join(dataDir, "versions", previous, "dist/main/bridge.cjs")) : undefined,
  };
  publish([...services.files, shim, {file: path.join(dataDir, "upgrade/state.json"), mode: 0o600, content: JSON.stringify(recovery)}, { file: stateFile, mode: 0o600,
    content: record(state, { action, version, fromVersion, at: now(), ok: true,
      bridgeVersion,fromBridgeVersion,fromBridgeHash:priorBridge?.sha256,wslBridge, ...(services.files.length ? { serviceFiles: true } : {}) }) }], process.platform === "win32" && platform === "win32" && services.files.length ?
    () => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive","-InputFormat","None", "-File", services.files[1].file], {stdio:"ignore",timeout:30_000}) : priorBridge && nextBridge ?
      () => updateWindowsBridgeFromWsl(priorBridge,nextBridge,restoreBridge ? undefined : source) : undefined);
  return { state, rescueCommand: rescueCommand(dataDir), shimPath, serviceFiles: services.files.map(s => s.file), reloadHint: services.reloadHint };
}
export async function applyVersion(options: SwitchOptions & { version: string; sourceDir?: string; overwrite?: boolean }) {
  const release = lock(options.dataDir);
  try {
    ensureRollbackLauncher(options.dataDir);
    if (options.sourceDir !== undefined) {
      stageLocked({ ...options, sourceDir: options.sourceDir, overwrite: options.overwrite });
    }
    return await switchLocked("apply", options.version, options);
  } finally { release(); }
}
// Version IDs can also be arbitrary build labels. Do not assume an unknown
// target supports the vault when there are live renewal assignments at stake.
function isOwnershipSensitiveRollback(target: string, ...baselines: (string | null)[]) {
  const parts = (value: string | null) => value && /^v?(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?(?:\+[a-z0-9.-]+)?$/i.exec(value);
  const to = parts(target);
  if (!to) return true;
  for (const baseline of baselines) {
    const from = parts(baseline);
    if (!from) continue;
    for (let i = 1; i <= 4; i++) {
      if (to[i] === from[i]) continue;
      if (i < 4) {
        const a = BigInt(to[i]), b = BigInt(from[i]);
        if (a === b) continue;
        if (a < b) return true;
        break;
      }
      if (to[4] && (!from[4] || to[4] !== from[4])) return true;
    }
  }
  return false;
}
function assertRollbackOwnership(dataDir: string, target: string, active: string | null) {
  if (!isOwnershipSensitiveRollback(target, "0.1.8", getAppVersion(), active)) return;
  const ownership = readRenewalOwnershipStatus(dataDir);
  if (!ownership.valid || !ownership.policy) throw Error("拒绝切换：无法核对账号续期归属，请先修复归属文件。");
  const accounts = ownership.policy.accounts.filter(account => account.owner === "syn-gateway");
  if (!accounts.length) return;
  const commands = accounts.map(({ provider, accountId }) => {
    const identity = GatewayNativeIdentity.safeParse({ provider, accountId });
    return identity.success ? "syn gateway accounts-migrate-rollback --provider " + provider + " --account-id " + accountId
      : "有账号标识不符合迁移命令格式，请在账号库中核对后回滚该账号迁移。";
  });
  throw Error("拒绝切换：仍有账号由 Syn 托管续期，请先逐个执行迁移回滚并完成落槌：\n" + commands.join("\n"));
}
export async function rollbackVersion(options: SwitchOptions & { targetVersion?: string }) {
  const release = lock(options.dataDir);
  try {
    const state = storedUpgradeState(options.dataDir);
    const lastApply = state.history.findLast(entry => entry.ok && entry.action === "apply");
    const active = state.activeVersion ?? inferBaselineVersion(options.dataDir, options.platform);
    const version = options.targetVersion ?? state.previousVersion ?? lastApply?.fromVersion ?? listInstalledVersions(options.dataDir)
      .find(v => v !== active && verifyVersionIntegrity(options.dataDir, v).ok);
    if (!version) throw Error("没有可回退的历史版本");
    assertRollbackOwnership(options.dataDir, version, active);
    return await switchLocked("rollback", version, { ...options, updateWindowsBridge:options.updateWindowsBridge ?? lastApply?.wslBridge, updateServiceFiles: options.updateServiceFiles || lastApply?.serviceFiles });
  } finally { release(); }
}

type VersionSource = "live_health" | "cached_probe" | "snapshot" | "cli";
interface VersionComparison {
  cliVersion?:string; observedAt?:string;
  runningVersion: string; activeVersion?: string | null; gatewayVersion?: string | null; kernelVersion?: string | null;
  nodes?: ReadonlyArray<{ nodeId?: string; id?: string; label?: string; version?: string | null; online?: boolean; source?:VersionSource; observedAt?:string }>;
}
export function detectVersionMismatch({ runningVersion, activeVersion, gatewayVersion, kernelVersion, cliVersion, observedAt = now(), nodes = [] }: VersionComparison) {
  const mismatches: { component: string; version: string; source:VersionSource; observedAt:string }[] = [];
  function compare(component: string, version?: string | null, source:VersionSource="live_health", at=observedAt) {
    if (version && version !== runningVersion) mismatches.push({ component, version, source, observedAt:at });
  }
  compare("激活版本", activeVersion,"snapshot");
  compare("本地 CLI", cliVersion,"cli");
  compare("网关", gatewayVersion);
  compare("内核", kernelVersion);
  for (const node of nodes) compare("节点 " + (node.label ?? node.nodeId ?? node.id ?? "未知"), node.version,node.source,node.observedAt);
  return { consistent: !mismatches.length, runningVersion, activeVersion, mismatches, summary: mismatches.length ?
    "运行版本 " + runningVersion + "，版本不一致：" + mismatches.map(m => m.component + " " + m.version).join("、") :
    "可见组件版本一致（" + runningVersion + "）" };
}

// This source is installed verbatim. It must run even if every file in the
// active bundle is missing, and shares the SQLite writer lock with the updater.
export function ensureRollbackLauncher(dataDir: string) {
  const file = path.resolve(dataDir, "rollback-launcher.mjs");
  writeAtomic(file, String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const data = path.dirname(fileURLToPath(import.meta.url));
const versions = path.join(data, "versions");
const statePath = path.join(versions, "state.json");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const lock = new DatabaseSync(path.join(versions, ".upgrade-lock.sqlite"));
const installed = [];
const parseSemver = v => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(String(v || "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const isAtMost037 = v => { const s = parseSemver(v); return !!s && (s[0] !== 0 ? s[0] < 0 : s[1] !== 3 ? s[1] < 3 : s[2] <= 7); };
const isAtLeast038 = v => { const s = parseSemver(v); return !!s && (s[0] !== 0 ? s[0] > 0 : s[1] !== 3 ? s[1] > 3 : s[2] >= 8); };
function assertRollbackDataCompatible(target) {
  if (!isAtMost037(target)) return;
  const hint = "请先还原升级 0.3.8 前通过 syn backup run 生成的 0.3.7 备份（syn backup restore）后再执行回退。";
  const dbFile = path.join(data, "kernel.sqlite");
  if (fs.existsSync(dbFile)) {
    let ro;
    try {
      ro = new DatabaseSync(dbFile, { readOnly: true });
      const hasTbl = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
      if (hasTbl && ro.prepare("PRAGMA table_info(threads)").all().some(c => c.name === "origin_kind")) {
        const cnt = Number(ro.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE origin_kind = 'room'").get()?.cnt ?? 0);
        if (cnt > 0) throw Error("拒绝回退到 " + target + "：kernel.sqlite 含 " + cnt + ' 条 originKind="room" 讨论组线程。' + hint);
      }
    } catch (e) {
      if (String(e?.message || "").startsWith("拒绝回退到 ")) throw e;
      throw Error("拒绝回退到 " + target + "：无法只读校验 kernel.sqlite。" + hint);
    } finally { ro?.close(); }
  }
  const metaFile = path.join(data, "account-gateway", "api-key-providers.json");
  const metaMap = new Map();
  const metaExists = fs.existsSync(metaFile);
  let metaMtimeMs = null;
  if (metaExists) {
    let parsed;
    try {
      metaMtimeMs = fs.statSync(metaFile).mtimeMs;
      const raw = fs.readFileSync(metaFile, "utf8").trim();
      parsed = raw ? JSON.parse(raw) : null;
    } catch { throw Error("拒绝回退到 " + target + "：无法解析 api-key-providers.json。" + hint); }
    const list = parsed && typeof parsed === "object" && Array.isArray(parsed.providers) ? parsed.providers : [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.providerId !== "string" || !item.providerId.trim())
        throw Error("拒绝回退到 " + target + "：api-key-providers.json 含无法识别的扩展渠道结构。" + hint);
      const pid = item.providerId.trim().toLowerCase();
      metaMap.set(pid, { hasApiKey: item.hasApiKey === true });
      const badKeys = Array.isArray(item.keys) && (item.keys.length > 1 || item.keys.some(k => !k || typeof k !== "object" || k.id !== "default"));
      if ((typeof item.keyCount === "number" && item.keyCount > 1) || badKeys || item.group !== undefined || item.autoRotate !== undefined || item.urgencyTier !== undefined || item.requiresNonUsNode !== undefined || item.skipReason !== undefined)
        throw Error("拒绝回退到 " + target + "：api-key-providers.json 含 0.3.8 多密钥或扩展配置（" + pid + "）。" + hint);
    }
  }
  const secFile = path.join(data, "secrets", "api-key-providers.enc.json");
  if (fs.existsSync(secFile)) {
    let encSha, encDataLen, encMtimeMs;
    try {
      const st = fs.lstatSync(secFile);
      if (!st.isFile()) throw Error("非普通文件");
      encMtimeMs = st.mtimeMs;
      const rawBytes = fs.readFileSync(secFile);
      const box = JSON.parse(rawBytes.toString("utf8").trim());
      if (!box || box.v !== 1 || typeof box.nonce !== "string" || typeof box.tag !== "string" || typeof box.data !== "string") throw Error("信封异常");
      const n = Buffer.from(box.nonce, "base64"), t = Buffer.from(box.tag, "base64"), d = Buffer.from(box.data, "base64");
      if (n.length !== 12 || t.length !== 16 || !d.length) throw Error("密文长度异常");
      encSha = createHash("sha256").update(rawBytes).digest("hex");
      encDataLen = d.length;
    } catch {
      throw Error("拒绝回退到 " + target + "：存在 api-key-providers.enc.json 但无法校验其 0.3.7 兼容性。" + hint);
    }
    const fmtFile = path.join(data, "secrets", "api-key-providers.format.json");
    if (fs.existsSync(fmtFile)) {
      let fmt;
      try { fmt = JSON.parse(fs.readFileSync(fmtFile, "utf8").trim()); }
      catch { throw Error("拒绝回退到 " + target + "：无法解析 api-key-providers.format.json。" + hint); }
      if (!fmt || fmt.secretsSha256 !== encSha)
        throw Error("拒绝回退到 " + target + "：api-key-providers.enc.json 与格式摘要不一致。" + hint);
      if (fmt.hasMultiKeyOrExtended || (Array.isArray(fmt.multiOrExtendedIds) && fmt.multiOrExtendedIds.length > 0))
        throw Error("拒绝回退到 " + target + "：api-key-providers.enc.json 含 0.3.8 多密钥或扩展结构。" + hint);
      const secIds = new Set((Array.isArray(fmt.providerIds) ? fmt.providerIds : []).map(x => String(x).trim().toLowerCase()).filter(Boolean));
      for (const pid of secIds) {
        if (!metaExists || !metaMap.get(pid)?.hasApiKey)
          throw Error("拒绝回退到 " + target + "：密钥文件与 api-key-providers.json 元数据不一致（" + pid + "）。" + hint);
      }
      for (const [pid, info] of metaMap.entries()) {
        if (info.hasApiKey && !secIds.has(pid))
          throw Error("拒绝回退到 " + target + "：密钥文件与 api-key-providers.json 元数据不一致（" + pid + "）。" + hint);
      }
    } else if (encDataLen > 2) {
      const anyKey = [...metaMap.values()].some(m => m.hasApiKey);
      if (!metaExists || !anyKey || (metaMtimeMs !== null && encMtimeMs > metaMtimeMs + 10))
        throw Error("拒绝回退到 " + target + "：密钥文件与 api-key-providers.json 元数据不一致。" + hint);
    }
  }
}
function replace(file, bytes, mode) {
  const tmp = path.join(path.dirname(file), ".rollback-" + randomUUID());
  const exists = fs.existsSync(file);
  if (exists && !fs.lstatSync(file).isFile()) throw Error("Unexpected rollback destination");
  const old = exists && fs.readFileSync(file);
  const oldMode = exists && fs.statSync(file).mode;
  try {
    fs.writeFileSync(tmp, bytes, {mode, flag:"wx"});
    fs.renameSync(tmp, file);
    installed.push({file, old, oldMode});
  } finally { fs.rmSync(tmp, {force:true}); }
}
try {
  lock.exec("BEGIN IMMEDIATE");
  const state = read(statePath);
  const planPath = path.join(data, "upgrade/state.json");
  const plan = read(planPath);
  const from = state.activeVersion, to = state.previousVersion;
  if (!plan.shim || !to || from === to || from !== plan.activeVersion || to !== plan.previousVersion ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(to)) throw Error("没有匹配的回退目标");
  assertRollbackDataCompatible(to);
  const dir = path.join(versions, to);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("回退版本目录异常");
  const manifestPath = path.join(dir, "manifest.json");
  const manifest = fs.existsSync(manifestPath) && read(manifestPath);
  for (const name of ["kernel", "account-gateway", "syn", "syn-mcp", "bridge"]) {
    const file = path.join(dir, name + ".cjs");
    if (!fs.lstatSync(file).isFile() || !fs.statSync(file).size) throw Error("回退版本文件异常");
    if (manifest && createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== manifest.files[name + ".cjs"].sha256)
      throw Error("回退版本校验失败");
  }
  const workerFile = path.join(dir, "codemode-worker.mjs");
  const workerMeta = manifest?.optionalFiles?.["codemode-worker.mjs"];
  if (isAtLeast038(to) || workerMeta) {
    if (isAtLeast038(to) && manifest && !workerMeta) throw Error("回退版本缺失 0.3.8+ worker 清单");
    if (!fs.existsSync(workerFile) || !fs.lstatSync(workerFile).isFile() || !fs.statSync(workerFile).size)
      throw Error("回退版本缺失必需产物 codemode-worker.mjs");
    if (workerMeta && createHash("sha256").update(fs.readFileSync(workerFile)).digest("hex") !== workerMeta.sha256)
      throw Error("回退版本 codemode-worker.mjs 校验失败");
  }
  for (const file of plan.units) {
    const name = path.basename(file).includes("account-gateway") ? "account-gateway" : path.basename(file).includes("bridge") ? "bridge" : "kernel";
    const extension = "/" + name + ".cjs";
    const before = "/versions/" + from + extension;
    const unit = fs.readFileSync(file, "utf8");
    const launcher = plan.platform === "darwin"
      ? /<key>ProgramArguments<\/key>\s*<array>\s*<string>[^<]*<\/string>\s*<string>[^<]*<\/string>/
      : /^[ \t]*ExecStart[ \t]*=.*$/m;
    const command = unit.match(launcher)?.[0];
    if (!command || !command.includes(before)) throw Error("服务定义与回退记录不匹配");
    replace(file, unit.replace(launcher, () => command.replace(before, () => "/versions/" + to + extension)), 0o600);
  }
  if (plan.windowsTask) {
    const target = path.join(dir, "dist/main/bridge.cjs");
    fs.mkdirSync(path.dirname(target), {recursive:true});
    replace(target, fs.readFileSync(path.join(dir, "bridge.cjs")), 0o600);
    replace(path.join(data, "upgrade/SynV2Bridge.ps1"), "\uFEFF" + plan.windowsTask, 0o600);
  }
  replace(plan.shim.file, plan.shim.content, plan.shim.mode);
  if (plan.windowsTask || plan.wslBridge || plan.bridgeVersion || state.bridgeVersion) {
    state.previousBridgeVersion = plan.bridgeVersion ?? state.bridgeVersion;
    state.bridgeVersion = plan.previousBridgeVersion ?? manifest?.bridgeVersion ?? to;
  }
  state.activeVersion = to;
  state.previousVersion = from;
  state.updatedAt = new Date().toISOString();
  state.history.push({action:"rollback", version:to, fromVersion:from, at:state.updatedAt, ok:true,
    bridgeVersion:state.bridgeVersion,fromBridgeVersion:plan.bridgeVersion ?? state.previousBridgeVersion,wslBridge:plan.wslBridge,
    serviceFiles:Boolean(plan.units.length || plan.windowsTask)});
  replace(planPath, JSON.stringify({
    activeVersion:to,
    previousVersion:from,
    bridgeVersion:state.bridgeVersion,
    previousBridgeVersion:state.previousBridgeVersion,
    shim:null,
  }), 0o600);
  replace(statePath, JSON.stringify(state, null, 2) + "\n", 0o600);
  if (plan.wslBridge) {
    const values = {BridgeCurrent:plan.bridgeVersion,BridgePrevious:plan.previousBridgeVersion,
      ['a'.repeat(64)]:plan.wslBridgeHash,['b'.repeat(64)]:plan.previousBridgeHash};
    if (process.platform !== "linux" || ![plan.bridgeVersion,plan.previousBridgeVersion].every(v=>typeof v === "string" && /^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(v))
        || ![plan.wslBridgeHash,plan.previousBridgeHash].every(h=>typeof h === "string" && /^[a-f0-9]{64}$/.test(h))) throw Error("桥回退记录无效");
    const command = ${JSON.stringify(renderBridgeSwitch({version:"BridgeCurrent",sha256:"a".repeat(64)},
      {version:"BridgePrevious",sha256:"b".repeat(64)}))}.replace(/BridgeCurrent|BridgePrevious|a{64}|b{64}/g,key=>values[key]);
    execFileSync("powershell.exe", ["-NoProfile","-NonInteractive","-InputFormat","None","-EncodedCommand",
      Buffer.from(command,"utf16le").toString("base64")],{stdio:"ignore",timeout:8000});
  }
  if (plan.windowsTask && process.platform === "win32")
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive","-InputFormat","None", "-File", path.join(data, "upgrade/SynV2Bridge.ps1")], {stdio:"ignore",timeout:30_000});
  installed.length = 0;
  if (process.argv.includes("--reload") && plan.units.length) {
    if (plan.platform === "linux") {
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      execFileSync("systemctl", ["--user", "restart", ...plan.units.map(file => path.basename(file))]);
    }
    else for (const file of plan.units) {
      const domain = "gui/" + process.getuid();
      try { execFileSync("launchctl", ["bootout", domain, file]); }
      catch { /* The previous agent may already be unloaded. */ }
      execFileSync("launchctl", ["bootstrap", domain, file]);
    }
  }
  console.log("已回退到 " + to);
} catch (error) {
  for (const {file, old, oldMode} of installed.reverse()) {
    if (old === false) fs.unlinkSync(file);
    else { fs.writeFileSync(file, old); fs.chmodSync(file, oldMode); }
  }
  throw error;
} finally { lock.close(); }
`, 0o700);
  return file;
}
