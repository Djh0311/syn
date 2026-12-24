import { execFile } from "node:child_process";
import { probePureLaborSandbox } from "./agent/pureLaborIsolation";
import { promisify } from "node:util";
import { resolveExecutableAsync, yieldToEventLoop } from "./eventLoopYield";
import { selectorDiagnostic } from "./gateway/selectorDiagnostic";
import {pathToFileURL} from "node:url";
import fs from "node:fs";
import { readGatewayStorageId } from "./gateway/ownGatewayBackend";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import * as P from "../shared/protocol";
import { doctorOrigin } from "../shared/remoteClient";
import { redactSecrets } from "../shared/blackbox";
import { inspectDatabaseSchemaVersion } from "./db";
import { detectVersionMismatch, readUpgradeState } from "../shared/selfUpgrade";
import { readRenewalOwnershipStatus, renewalOwnershipPath } from "../shared/renewalOwnership";
import { AGY_NATIVE_REFRESH_NOTE, readAgyNativeRefreshState } from "../adapters/legacy-magpie/agyNativeRefreshState";
import { inspectWindowsBridge, parseBridgeInspectionOutput, inspectNodeBinStability, getAppVersion } from "../shared/serviceUnit";
import {
  getLastSettingsLoadIssue,
  isFatalKbSettingsIssue,
  isReadOnlyMachine,
  loadRuntimeSettings,
  resolveKbWriteMode,
} from "./config";
import { refreshKbSyncStatus } from "./memory/kbGitSync";
import { inspectMigrationDiagnostics } from "../adapters/external-bridges/lennyMigrationBridge";
import { SYN_WSL_BRIDGE_TASK_NAME } from "../adapters/external-bridges/winWslPaths";
import { SingleflightSwrCache } from "../infra/singleflight";
import { resolveMainBundleFile } from "./nodeRuntime";

const DOCTOR_CACHE_TTL_MS = 60_000;
const DOCTOR_CACHE_STALE_TTL_MS = 300_000;
const logDoctorCacheError = (cacheName: string) => (key: string, error: { message: string }) => {
  console.warn(`[doctor] ${cacheName} refresh failed for ${key}: ${error.message}`);
};
const remoteProbeCache = new SingleflightSwrCache<
  string,
  { label: string; ok: boolean; version?: string; observedAt?: string; statusCode?: number; error?: string }
>({
  ttlMs: DOCTOR_CACHE_TTL_MS,
  staleTtlMs: DOCTOR_CACHE_STALE_TTL_MS,
  swr: true,
  maxEntries: 64,
  onError: logDoctorCacheError("remoteProbeCache"),
});
const bridgeInspectCache = new SingleflightSwrCache<
  string,
  Pick<ReturnType<typeof inspectWindowsBridge>, "version" | "logonType"> | undefined
>({
  ttlMs: DOCTOR_CACHE_TTL_MS,
  staleTtlMs: DOCTOR_CACHE_STALE_TTL_MS,
  swr: true,
  maxEntries: 8,
  onError: logDoctorCacheError("bridgeInspectCache"),
});
const migrationDiagCache = new SingleflightSwrCache<
  string,
  Awaited<ReturnType<typeof inspectMigrationDiagnostics>>
>({
  ttlMs: 30_000,
  staleTtlMs: DOCTOR_CACHE_STALE_TTL_MS,
  swr: true,
  maxEntries: 16,
  onError: logDoctorCacheError("migrationDiagCache"),
});
const installedEntriesCache = new SingleflightSwrCache<
  string,
  Awaited<ReturnType<typeof installedEntriesAsync>>
>({
  ttlMs: DOCTOR_CACHE_TTL_MS,
  staleTtlMs: DOCTOR_CACHE_STALE_TTL_MS,
  swr: true,
  maxEntries: 16,
  onError: logDoctorCacheError("installedEntriesCache"),
});
const pureLaborSandboxCache = new SingleflightSwrCache<string, Awaited<ReturnType<typeof probePureLaborSandbox>>>({
  ttlMs: DOCTOR_CACHE_TTL_MS,
  staleTtlMs: DOCTOR_CACHE_STALE_TTL_MS,
  swr: true,
  maxEntries: 8,
  onError: logDoctorCacheError("pureLaborSandboxCache"),
});
const dbSchemaOkCache = new Map<string, { stamp: string; ok: boolean }>();
const doctorReportCache = new SingleflightSwrCache<string, P.DoctorReport>({
  ttlMs: 5000,
  swr: false,
  maxEntries: 16,
  onError: logDoctorCacheError("doctorReportCache"),
});

function statSignature(targetPath: string): string {
  try {
    const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.isSymbolicLink() ? "l" : "f"}` : "missing";
  } catch {
    return "missing";
  }
}

const execFileAsync = promisify(execFile);
const BRIDGE_INSPECT_SCRIPT = String.raw`$ErrorActionPreference='Stop'
$task=Get-ScheduledTask -TaskPath '\' -TaskName 'SynV2Bridge'
if ($task.Actions.Count -ne 1) { throw 'Unexpected SynV2Bridge actions' }
$action=$task.Actions[0]
$m=[regex]::Match($action.Arguments,'^(?:"([^"]+)"|(\S+))(?=\s|$)')
$script=($m.Groups[1].Value+$m.Groups[2].Value)
$v=[regex]::Match($script,'(?i)^(.*\\versions\\)([a-z0-9][a-z0-9._+-]{0,63})\\((?:dist\\main\\)?bridge\.cjs)$')
if (!$v.Success) { throw 'Unversioned SynV2Bridge action' }
[Console]::Write($v.Groups[2].Value+' '+(Get-FileHash -LiteralPath $script).Hash+' '+$task.Principal.LogonType)`;

async function inspectWindowsBridgeAsync(): Promise<Pick<ReturnType<typeof inspectWindowsBridge>, "version" | "logonType"> | undefined> {
  try {
    const psBin = await resolveExecutableAsync("powershell.exe");
    if (!psBin) return undefined;
    const encoded = Buffer.from(BRIDGE_INSPECT_SCRIPT, "utf16le").toString("base64");
    const { stdout } = await execFileAsync(
      psBin,
      ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 8000, windowsHide: true },
    );
    return parseBridgeInspectionOutput(stdout.trim());
  } catch {
    return undefined;
  }
}

export function clearDoctorCaches(): void {
  remoteProbeCache.clear();
  bridgeInspectCache.clear();
  migrationDiagCache.clear();
  installedEntriesCache.clear();
  pureLaborSandboxCache.clear();
  dbSchemaOkCache.clear();
  doctorReportCache.clear();
}

function isLoopbackEndpoint(raw: string): boolean {
  try {
    return /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

interface DoctorDeps {
  readOnly?:boolean;
  modules?:P.ModuleState[];
  dataDir: string;
  kernelUrl: string;
  machine?: P.MachineDescriptor;
  entries?: Array<Pick<P.AcpEntryDescriptor, "label" | "authState"> & { id?: string }>;
  nodes?: (Pick<P.KernelNodeStatus, "label" | "online" | "version" | "lastProbedAt"> & { nodeId?: string; baseUrl?: string })[];
  remoteNodes?: { nodeId?: string; label: string; baseUrl: string; token?: string }[];
  inspectBridge?: () => Pick<ReturnType<typeof inspectWindowsBridge>, "version" | "logonType"> | undefined;
  bridgeEndpoints?: (string | { nodeId?: string; label: string; baseUrl: string; token?: string })[];
  kernelMode?: string;
  gatewayUrl?: string;
  mcpUrl?: string;
  home?: string;
  userHome?: string;
  magpieConfigDir?: string;
  lennyDir?: string;
  accountStrategyPath?: string;
  magpieBin?: string;
  hasInjectedCliExecutor?: boolean;
  fast?: boolean;
  force?: boolean;
  envPath?: string;
  entriesFile?: string;
  entryEnvRows?: ReadonlyArray<{ id: string; env?: NodeJS.ProcessEnv }>;
  kbDir?: string;
  kbWriteMode?: P.KbWriteMode;
  backupRoot?: string;
  doctorError?: string;
  nodeTableUnobserved?: boolean;
}

// Observe TCP connect independently of headers (including stalled and malformed HTTP).
async function probe(
  raw: string,
  endpoint: string,
  token?: string,
): Promise<{ alive: boolean; body?: unknown; statusCode?: number; error?: string }> {
  let alive = false;
  let statusCode: number | undefined;
  try {
    const url = new URL(endpoint, doctorOrigin(raw));
    const body = await new Promise<unknown>((resolve, reject) => {
      const req = (url.protocol === "https:" ? https : http).get(url, {
        agent: false,
        signal: AbortSignal.timeout(isLoopbackEndpoint(raw) ? 1500 : 5000),
        headers: {
          accept: "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      }, res => {
        statusCode = res.statusCode;
        if (res.statusCode !== 200) { res.destroy(); resolve(undefined); return; }
        let length = 0;
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 512 * 1024) res.destroy(Error("oversize"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { resolve(undefined); }
        });
      });
      req.on("socket", socket => socket.once("connect", () => { alive = true; }));
      req.on("error", reject);
    });
    return {
      alive,
      body,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(statusCode !== undefined && statusCode !== 200 ? { error: `HTTP ${statusCode}` } : {}),
    };
  } catch (err) {
    return {
      alive,
      ...(statusCode !== undefined ? { statusCode } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Only open regular files at their expected paths. A replaced shim may point at a credential.
function read(file: string, limit = 128 * 1024) {
  if (fs.lstatSync(file).isSymbolicLink()) throw Error("Unexpected link");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error("Invalid diagnostic file");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
export function localMachine(dir: string): P.MachineDescriptor {
  try { return P.MachineDescriptor.parse(JSON.parse(read(path.join(dir, "machine.json")))); } catch {
    const hostname = os.hostname();
    return { hostname, displayName: hostname, machineId: hostname,
      osKind: /microsoft/i.test(os.release()) ? "wsl" : process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux" };
  }
}
function database(dir: string, readOnly:boolean) {
  const file = path.resolve(dir, "kernel.sqlite");
  if (!fs.lstatSync(file).isFile()) throw Error();
  const db = new DatabaseSync(readOnly ? pathToFileURL(file).href+"?immutable=1" : file, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") throw Error();
    for (const table of ["projects", "threads", "idempotency_requests", "touched_files", "schedules", "toolbox_items", "bots", "notifications"]) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table)) throw Error();
      db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get();
    }
  } finally { db.close(); }
}
function regular(file: string) { return fs.statSync(file, {throwIfNoEntry:false})?.isFile() === true; }
function executable(file: string) {
  if (!regular(file)) return false;
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
}
async function installedEntriesAsync(dir: string, home: string) {
  const errors: string[] = [], warnings: string[] = [], versions: string[] = [], missing: string[] = [];
  let inspected = 0;
  if (Number(process.versions.node.split(".")[0]) < 22) errors.push("运行中的 Node 低于 22");
  const cliName = process.platform === "win32" ? "syn.cmd" : "syn";
  const shim = path.resolve(dir, "bin", cliName);
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  let cli: string | undefined;
  for (let i = 0; i < pathDirs.length; i++) {
    if (i > 0 && (i & 3) === 0) await yieldDoctorLoop();
    const candidate = path.resolve(pathDirs[i]!, cliName);
    try {
      await fs.promises.lstat(candidate);
      cli = candidate;
      break;
    } catch {
      /* Missing on this PATH directory. */
    }
  }
  function validRuntime(file: string) {
    if (!executable(file)) return false;
    if (fs.realpathSync(file) === fs.realpathSync(process.execPath)) return true;
    if (!/^node(?:\.exe)?$/.test(path.basename(file))) return false;
    warnings.push("入口使用另一份 Node，请核实其主版本至少为 22");
    return true;
  }
  function expected(script: string, name: string) {
    const version = path.basename(path.dirname(script));
    if (path.resolve(script) === path.resolve(dir, "versions", version, name)) {
      if (!versions.includes(version)) versions.push(version);
      return true;
    }
    return path.resolve(script) === path.resolve(resolveMainBundleFile(name));
  }
  for (const file of new Set([shim, ...(cli ? [cli] : [])])) {
    if (!fs.lstatSync(file, {throwIfNoEntry:false})) {
      if (file === shim && fs.existsSync(path.join(dir,"kernel.sqlite"))) errors.push("数据目录中的 syn 命令缺失");
      continue;
    }
    inspected++;
    try {
      const target = fs.realpathSync(file);
      if (target !== file && expected(target, "syn.cjs") && executable(target)) continue;
      if (target !== fs.realpathSync(path.dirname(shim)) + path.sep + cliName || !executable(file)) throw Error();
      const content = read(shim);
      const args = /^#!\/bin\/sh\n(?:export ELECTRON_RUN_AS_NODE=1\n)?exec '([^'\n]+)' '([^'\n]+)' "\$@"\n?$/.exec(content) ??
        /^@echo off\r?\nsetlocal DisableDelayedExpansion\r?\n(?:set "ELECTRON_RUN_AS_NODE=1"\r?\n)?"([^"]+)" "([^"]+)" %\*(?:\r?\n)?$/.exec(content);
      if (!args || !validRuntime(args[1]) || !expected(args[2], "syn.cjs") || !regular(args[2]) || fs.lstatSync(args[2]).isSymbolicLink()) throw Error();
    } catch { errors.push("syn 命令已被替换或目标失效"); }
  }
  for (const name of ["kernel", "account-gateway"]) {
    for (const file of [path.join(home, ".config/systemd/user", "syn-" + name + ".service"),
      path.join(home, "Library/LaunchAgents", "syn." + name + ".plist")]) {
      if (!fs.lstatSync(file, {throwIfNoEntry:false})) {
        if (name === "kernel" && ((process.platform === "linux" && file.endsWith(".service")) ||
            (process.platform === "darwin" && file.endsWith(".plist")))) warnings.push("未找到内核常驻服务定义");
        continue;
      }
      inspected++;
      try {
        const unit = read(file);
        const launch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(unit);
        const args = launch ? [...launch[1].matchAll(/<string>(.*?)<\/string>/g)].map(m => m[1]
          .replaceAll("&apos;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")) :
          [...(/^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "").matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)]
            .map(m => (m[1] ?? m[2]).replace(/\\(["\\])/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
        const [node, script] = args;
        const warning = node && inspectNodeBinStability(node).warning;
        if (warning) warnings.push(name + " 服务：" + warning);
        if (script && path.basename(script) === name + ".cjs" &&
            path.dirname(path.dirname(script)) === path.resolve(dir, "versions")) {
          const version = path.basename(path.dirname(script));
          versions.push(version);
          if (!fs.statSync(path.dirname(script), {throwIfNoEntry:false})?.isDirectory()) missing.push(version);
        }
        if (!node || !script || !validRuntime(node) ||
            !expected(script, name + ".cjs") || !regular(script) || fs.lstatSync(script).isSymbolicLink()) throw Error();
      } catch { errors.push(name + " 服务启动路径失效或已被替换"); }
    }
  }
  return { errors, warnings, versions, missing, inspected };
}

export async function runDoctorChecks(d: DoctorDeps): Promise<P.DoctorReport> {
  if (d.fast === true && d.force !== true && !d.inspectBridge && !d.doctorError && !d.hasInjectedCliExecutor) {
    const resolvedHome = path.resolve(d.home ?? d.userHome ?? process.env.HOME ?? os.homedir());
    const resolvedLennyRoot = path.resolve(
      d.lennyDir ?? process.env.LENNY_HOME ?? path.join(resolvedHome, ".local/share/lenny"),
    );
    const dataRoot = path.resolve(d.dataDir);
    const reportKey = [
      dataRoot,
      d.kernelUrl,
      process.env.SYN_PURE_LABOR_IMAGE ?? "",
      d.gatewayUrl ?? "",
      d.mcpUrl ?? "",
      d.kbDir ?? "",
      d.readOnly ? "1" : "0",
      d.kernelMode ?? "",
      d.nodeTableUnobserved ? "1" : "0",
      (d.entries ?? []).map((e) => `${e.label}:${e.authState ?? ""}`).join(","),
      (d.modules ?? []).map((m) => `${m.id}:${m.status}:${m.degradedReason ?? ""}`).join(","),
      (d.nodes ?? []).map((n) => `${n.nodeId}:${n.online}:${n.version ?? ""}`).join(","),
      (d.remoteNodes ?? []).map((n) => `${n.nodeId}:${n.baseUrl}`).join(","),
      (d.bridgeEndpoints ?? []).map((n) => (typeof n === "string" ? n : `${n.nodeId}:${n.baseUrl}`)).join(","),
      statSignature(path.join(dataRoot, "settings.json")),
      statSignature(path.join(dataRoot, "kernel.sqlite")),
      statSignature(path.join(dataRoot, "kernel.sqlite-wal")),
      statSignature(path.join(dataRoot, "renewal-ownership.json")),
      statSignature(path.join(dataRoot, "agy-native-refresh.json")),
      statSignature(path.join(dataRoot, "gateway", "active-versions.json")),
      statSignature(path.join(dataRoot, "modules", "migrations", "v025-receipts.json")),
      statSignature(path.join(dataRoot, "logs", "crashes.log")),
      statSignature(path.join(dataRoot, "versions", "state.json")),
      d.entriesFile ? statSignature(d.entriesFile) : "noentries",
      statSignature(path.join(resolvedLennyRoot, "scripts", "account_strategy.py")),
    ].join("\0");
    return doctorReportCache.getOrLoad(reportKey, () => runDoctorChecksUncached(d));
  }
  return runDoctorChecksUncached(d);
}

const yieldDoctorLoop = yieldToEventLoop;

async function runDoctorChecksUncached(d: DoctorDeps): Promise<P.DoctorReport> {
  const machine = d.machine ?? localMachine(d.dataDir), version = getAppVersion();
  const settings = loadRuntimeSettings(d.dataDir);
  const settingsIssue = getLastSettingsLoadIssue(d.dataDir);
  const fatalKbSettingsIssue = isFatalKbSettingsIssue(settingsIssue);
  const gatewayUrl = d.gatewayUrl ?? process.env.SYN_OWN_GATEWAY_URL ?? settings.ownGatewayUrl ?? "http://127.0.0.1:3460";
  const [kernel, gateway, vault, mcp] = await Promise.all([
    probe(d.kernelUrl, "/api/health"),
    probe(gatewayUrl, "/status"),
    probe(gatewayUrl, "/api/vault/status"),
    probe(d.mcpUrl ?? process.env.SYN_OWN_MCP_URL ?? settings.ownMcpUrl ?? "http://127.0.0.1:3450", "/api/mcp/connections"),
  ]);
  const checks: P.DoctorCheckItem[] = [];
  function add(id: string, label: string, category: P.DoctorCheckItem["category"], status: P.DoctorCheckStatus,
    summary: string, suggestion?: string, alive?: boolean, ready?: boolean) {
    checks.push({ id, label, category, status, summary, suggestion, alive, ready });
  }
  const health = P.KernelHealth.safeParse(kernel.body).data;
  const kernelReady = !!health?.ok && !d.doctorError && (!d.machine || health.machine.machineId === machine.machineId);
  add("kernel_port", "内核端口与响应", "liveness", kernelReady ? "ok" : "fail",
    kernelReady ? "内核健康且自检接口可用" : !kernel.alive ? "无法连接内核端口" : d.doctorError && health?.ok ? d.doctorError : "端口已连接，健康接口没有返回有效的 Syn 状态",
    kernelReady ? undefined : "检查内核地址、启动日志和 CLI 鉴权设置", kernel.alive, kernelReady);
  const status = z.object({ selectorMode:z.enum(["hybrid","own","magpie"]).optional(),selectorModeOverride:z.boolean().optional(), backend: z.literal("syn-account-gateway"), ok: z.boolean(), mcpRunning: z.boolean(), storageId: z.uuid().optional(), renewalOwnership: z.unknown().optional(), routing: z.string().optional(), version: z.string().optional() }).safeParse(gateway.body).data;
  const connections = z.object({connections:z.array(P.GatewayMcpConnection)}).safeParse(mcp.body).data?.connections;
  const gatewayReady = !!(status?.ok && status.mcpRunning && connections);
  const routingUnavailable = status?.routing === "unavailable";
  add("gateway_service", "自有账号网关", "readiness", !gatewayReady ? "fail" : routingUnavailable ? "warn" : "ok",
    gatewayReady && routingUnavailable ? "网关在线，路由快照暂不可用" : gatewayReady ? "网关和 MCP 状态接口均可用" : !gateway.alive ? "网关端口无法连接" : !status?.ok ? "网关端口已连接，状态接口异常" : "MCP 未运行或连接列表不可读",
    gatewayReady && routingUnavailable ? "检查网关日志后重新自检" : gatewayReady ? undefined : "核对自有网关和 MCP 的地址及服务日志", gateway.alive, gatewayReady);
  await yieldDoctorLoop();
  const selector = selectorDiagnostic({
    userHome: d.userHome ?? d.home,
    magpieConfigDir: d.magpieConfigDir,
    dataDir: d.dataDir,
    lennyDir: d.lennyDir,
    accountStrategyPath: d.accountStrategyPath,
    magpieBin: d.magpieBin,
    hasInjectedCliExecutor: d.hasInjectedCliExecutor,
    envPath: d.envPath,
    entriesFile: d.entriesFile,
    entries: d.entryEnvRows,
    kernelMode: d.kernelMode,
    diskMode: settings.gatewayBackend,
    gatewayMode: status?.selectorMode,
    gatewayOverride: status?.selectorModeOverride,
    storageMatches: !!status?.storageId && status.storageId === readGatewayStorageId(d.dataDir),
  });
  add("selector_strategy","原生入口选号策略","readiness",selector.warning ? "warn" : "ok",selector.summary,selector.warning);
  if (status?.ok) {
    const local = readGatewayStorageId(d.dataDir);
    const match = !!local && local === status.storageId;
    add("gateway_storage_identity", "账号网关存储身份", "readiness", match ? "ok" : "warn",
      match ? "网关与本机使用同一持久存储" : "无法确认与本机使用同一存储；不回退本机账号管理");
    const check = P.GatewayVaultStatus.safeParse(vault.body);
    add("gateway_vault", "账号加密库", "readiness", check.success ? "ok" : status.storageId ? "fail" : "warn",
      check.success ? "加密库可用 · " + check.data.backend : "无法读取加密库状态");
  }
  const isForce = d.force === true;
  const isFast = d.fast !== undefined ? d.fast : !isForce;
  const sandbox = await (isFast && !isForce
    ? pureLaborSandboxCache.getOrLoad(process.env.SYN_PURE_LABOR_IMAGE?.trim() || "syn-pure-labor:local", probePureLaborSandbox)
    : probePureLaborSandbox());
  add("pure_labor_sandbox", "苦力 Docker 隔离沙箱", "readiness", sandbox.ok ? "ok" : "warn",
    sandbox.summary, sandbox.suggestion);
  await yieldDoctorLoop();
  try {
    const dbFile = path.join(d.dataDir, "kernel.sqlite");
    if (!fs.lstatSync(dbFile).isFile()) throw Error();
    const immutable = d.readOnly || isReadOnlyMachine(d.dataDir);
    if (immutable && ["-wal","-journal"].some(s=>(fs.statSync(path.join(d.dataDir,"kernel.sqlite"+s),{throwIfNoEntry:false})?.size ?? 0)>0))
      throw Error("数据库存在未归并日志");
    const dbStamp = `${immutable ? 1 : 0}:${statSignature(dbFile)}:${statSignature(dbFile + "-wal")}:${statSignature(dbFile + "-journal")}`;
    const dbCacheKey = path.resolve(d.dataDir);
    const cachedDbOk = isFast && !isForce ? dbSchemaOkCache.get(dbCacheKey) : undefined;
    if (cachedDbOk && cachedDbOk.stamp === dbStamp && cachedDbOk.ok) {
      add("database","内核数据库","integrity","ok","只读完整性检查通过，八张索引表可读",undefined,undefined,true);
    } else {
      const schema = inspectDatabaseSchemaVersion(d.dataDir);
      if (!schema.compatible) {
        add("database", "内核数据库", "integrity", "fail",
          `数据库版本 v${schema.version} 高于当前 Syn 支持的 v${schema.supportedVersion}，已拒绝打开以保护数据`,
          "使用支持该数据库版本的 Syn", undefined, false);
      } else {
        database(d.dataDir,immutable);
        dbSchemaOkCache.set(dbCacheKey, { stamp: dbStamp, ok: true });
        add("database","内核数据库","integrity","ok","只读完整性检查通过，八张索引表可读",undefined,undefined,true);
      }
    }
  } catch { add("database","内核数据库","integrity","fail","数据库无法打开、已损坏或核心索引表缺失","核对数据目录并检查备份",undefined,false); }
  const resolvedHomeForEntries = d.home ?? os.homedir();
  await yieldDoctorLoop();
  let installed: Awaited<ReturnType<typeof installedEntriesAsync>>;
  try {
    const cliName = process.platform === "win32" ? "syn.cmd" : "syn";
    const entriesCacheKey = [
      path.resolve(d.dataDir),
      path.resolve(resolvedHomeForEntries),
      statSignature(path.resolve(d.dataDir, "bin", cliName)),
      statSignature(path.join(resolvedHomeForEntries, ".config/systemd/user/syn-kernel.service")),
      statSignature(path.join(resolvedHomeForEntries, ".config/systemd/user/syn-account-gateway.service")),
    ].join("\0");
    installed = isFast && !isForce
      ? await installedEntriesCache.getOrLoad(entriesCacheKey, () => installedEntriesAsync(d.dataDir, resolvedHomeForEntries))
      : await installedEntriesAsync(d.dataDir, resolvedHomeForEntries);
  }
  catch { installed = { inspected: 0, errors: ["无法读取安装路径"], warnings: [], versions: [], missing: [] }; }
  let expectedBridgeVersion = version;
  const slots = path.join(d.dataDir, "versions");
  let activeVersion: string | null | undefined;
  let upgradeStateReadFailed = false;
  try {
    activeVersion = readUpgradeState(d.dataDir).activeVersion;
    expectedBridgeVersion = activeVersion ?? version;
  } catch {
    upgradeStateReadFailed = true;
  }
  const versionCheckIndex = checks.length;
  // Populated after bridge_e2e probes finish so live remote health versions supersede stale cached node probes.
  checks.push({
    id: "version_consistency",
    label: "组件版本",
    category: "integrity",
    status: "ok",
    summary: "",
  });
  const ownership = readRenewalOwnershipStatus(d.dataDir);
  await yieldDoctorLoop();
  const errors = [...ownership.errors];
  if (status?.renewalOwnership !== undefined) {
    const remote = z.record(z.string(), z.unknown()).safeParse(status.renewalOwnership).data;
    if (!remote || Object.entries(ownership.summary).some(([key, value]) => key !== "errors" && remote[key] !== value))
      errors.push("网关续期归属摘要与本机规则不一致");
  }
  let agyNativeSummary = "";
  try {
    const agyState = readAgyNativeRefreshState(d.dataDir);
    if (agyState.exists && agyState.state.enabled && agyState.state.accounts.some(a => a.nativeRefresh && !a.needsReauth)) {
      agyNativeSummary = `；AGY：${AGY_NATIVE_REFRESH_NOTE}`;
    }
  } catch { errors.push("AGY 原生自刷状态文件无法解析"); }
  const lockWarnings: string[] = [];
  const lockSuggestions: string[] = [];
  const lockCandidates = Array.from(
    new Set([
      `${renewalOwnershipPath(d.dataDir)}.lock`,
      path.join(path.resolve(d.dataDir), "renewal-ownership.json.lock"),
    ]),
  );
  for (const lockPath of lockCandidates) {
    try {
      const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (!st) continue;
      const ageSec = Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000));
      let pidInfo = "";
      let livePid = false;
      if (st.isFile() && st.size > 0 && st.size <= 4096) {
        try {
          const raw = fs.readFileSync(lockPath, "utf8").trim();
          let pidNum: number | null = null;
          if (/^\d+$/.test(raw)) {
            pidNum = Number(raw);
          } else if (raw.startsWith("{")) {
            const parsed = JSON.parse(raw) as { pid?: unknown };
            if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              pidNum = parsed.pid;
            }
          }
          if (pidNum !== null && Number.isInteger(pidNum) && pidNum > 0) {
            try {
              process.kill(pidNum, 0);
              livePid = true;
              pidInfo = `，PID ${pidNum} 仍在运行`;
            } catch (err) {
              const code = (err as NodeJS.ErrnoException).code;
              if (code === "EPERM") {
                livePid = true;
                pidInfo = `，PID ${pidNum} 仍在运行`;
              } else {
                pidInfo = `，原持有进程 PID ${pidNum} 已退出`;
              }
            }
          }
        } catch {
          /* ignore unreadable lock payload */
        }
      }
      if (!livePid) {
        lockWarnings.push(`检测到疑似孤儿锁文件 ${lockPath}（已存在 ${ageSec}s${pidInfo}）`);
        lockSuggestions.push(`确认无账号网关写入后执行 rm -f "${lockPath}" 清理残留锁文件`);
      } else if (ageSec >= 30) {
        lockWarnings.push(`检测到长时间未释放的锁文件 ${lockPath}（已存在 ${ageSec}s${pidInfo}）`);
        lockSuggestions.push(`检查对应进程状态，若卡死可排查后清理 ${lockPath}`);
      }
    } catch {
      /* read-only stat best-effort */
    }
  }
  const ownershipStatus: P.DoctorCheckStatus = errors.length ? "fail" : lockWarnings.length ? "warn" : "ok";
  const baseSummary =
    errors.join("、") ||
    `默认归属 ${ownership.summary.defaultOwner}，显式规则 ${ownership.policy?.accounts.length ?? 0} 条${agyNativeSummary}`;
  const fullSummary = lockWarnings.length ? `${baseSummary}；${lockWarnings.join("；")}` : baseSummary;
  const suggestion = errors.length
    ? ["检查本机与网关的账号续期归属规则", ...lockSuggestions].join("；")
    : lockSuggestions.length
      ? lockSuggestions.join("；")
      : undefined;
  add(
    "renewal_ownership",
    "账号续期归属",
    "integrity",
    ownershipStatus,
    fullSummary,
    suggestion,
    undefined,
    !errors.length,
  );
  let interop = true;
  if (machine.osKind === "wsl") {
    interop = ["WSLInterop","WSLInterop-late"].some(name => {
      try { return /^enabled$/m.test(read("/proc/sys/fs/binfmt_misc/" + name)); } catch { return false; }
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([fs.promises.access("/mnt/c", fs.constants.R_OK | fs.constants.X_OK),
        new Promise<never>((_,reject) => { timeout = setTimeout(reject, 1000); })]);
    } catch { interop = false; } finally { clearTimeout(timeout); }
  }
  let bridge: ReturnType<NonNullable<DoctorDeps["inspectBridge"]>>;
  if (d.inspectBridge) {
    try { bridge = d.inspectBridge(); } catch { /* Task may be absent. */ }
  } else if (machine.osKind === "wsl" && interop && /microsoft/i.test(os.release())) {
    try {
      bridge = await bridgeInspectCache.getOrLoad(
        "wsl",
        () => inspectWindowsBridgeAsync(),
        { force: isForce },
      );
    } catch {
      /* Task may be absent. */
    }
  }
  const taskVersion = bridge?.version;
  if (bridge) {
    const aligned = bridge.version === expectedBridgeVersion;
    add("bridge_version", "Bridge 任务版本", "integrity", aligned ? "ok" : "warn",
      '任务版本 ' + bridge.version + '，当前版本 ' + expectedBridgeVersion,
      aligned ? undefined : "运行 syn upgrade apply --version " + expectedBridgeVersion + " --apply-service --windows-bridge");
    add("bridge_logon_type", "Bridge 任务登录类型", "readiness", bridge.logonType === "S4U" ? "ok" : "warn",
      "登录类型 " + (bridge.logonType ?? "未知"), bridge.logonType === "S4U" ? undefined : "将计划任务切换为 S4U 无黑框模式");
  }
  add("wsl_windows_interop","WSL 与 Windows 互通","readiness",interop ? "ok" : "fail",
    machine.osKind !== "wsl" ? "当前机器无需检查 WSL 互通" : interop ? `互通已启用，Windows 挂载可访问，${SYN_WSL_BRIDGE_TASK_NAME} 注册版本 ` + (taskVersion ?? "未取得") : "互通未启用或 Windows 挂载不可访问",
    interop ? undefined : "检查 WSL 互通设置与 /mnt/c 挂载");
  const endpoints = [...(d.bridgeEndpoints ?? []), ...(d.remoteNodes ?? []).filter(node => {
    try { return !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(new URL(node.baseUrl).hostname); }
    catch { return true; }
  })];
  const nodeIdFor = (endpoint: { nodeId?: string; baseUrl: string }) => {
    if (endpoint.nodeId) return endpoint.nodeId;
    const matches = d.nodes?.filter(n => n.baseUrl === endpoint.baseUrl);
    return matches?.length === 1 ? matches[0].nodeId : undefined;
  };
  const cachedNodesById = new Map(
    (d.nodes ?? [])
      .filter((n) => n.lastProbedAt && Number.isFinite(Date.parse(n.lastProbedAt)) && Date.now() - Date.parse(n.lastProbedAt) < DOCTOR_CACHE_TTL_MS)
      .filter(n => n.nodeId).map((n) => [n.nodeId, n]),
  );
  type BridgeProbeResult = {
    nodeId?: string;
    label: string;
    ok: boolean;
    version?: string;
    observedAt?: string;
    statusCode?: number;
    error?: string;
    stale?: boolean;
    fromWarmCache?: boolean;
  };
  const bridges: BridgeProbeResult[] = await Promise.all(endpoints.map(async (endpoint): Promise<BridgeProbeResult> => {
    const baseUrl = typeof endpoint === "string" ? endpoint : endpoint.baseUrl;
    const nodeId = typeof endpoint === "string" ? undefined : nodeIdFor(endpoint);
    const token = typeof endpoint === "string" ? undefined : endpoint.token;
    let label = typeof endpoint === "string" ? "无效的桥端点地址" : endpoint.label;
    if (typeof endpoint === "string") {
      try { label = doctorOrigin(endpoint); } catch { /* Never display an unsafe URL. */ }
    }
    if (!isForce && (!isLoopbackEndpoint(baseUrl) || d.fast === true)) {
      const cacheKey = `${path.resolve(d.dataDir)}:${nodeId ?? ""}:${baseUrl}`;
      const existingMeta = remoteProbeCache.inspect(cacheKey);
      if (existingMeta?.hasValue && existingMeta.value && existingMeta.storedAt !== undefined) {
        return {
          ...existingMeta.value, nodeId, label,
          observedAt: new Date(existingMeta.storedAt).toISOString(),
          stale: Boolean(existingMeta.isStale),
          ...(existingMeta.isStale && existingMeta.lastError ? { error: existingMeta.lastError.message } : {}),
        };
      }
      const warmNode = nodeId && cachedNodesById.get(nodeId);
      if (isFast && warmNode) {
        return {
          label, nodeId,
          ok: warmNode.online === true,
          version: warmNode.version ?? undefined,
          observedAt: warmNode.lastProbedAt ?? undefined,
          fromWarmCache: true,
        };
      }
      const loaded = await remoteProbeCache.loadWithMeta(
        cacheKey,
        async () => {
          const { body, statusCode, error } = await probe(baseUrl, "/api/health", token);
          const health = P.KernelHealth.safeParse(body).data;
          return {
            label,
            ok: health?.ok === true,
            version: health?.version,
            observedAt: new Date().toISOString(),
            statusCode,
            error,
          };
        },
        { force: isForce },
      );
      return {
        ...loaded.value, nodeId, label,
        observedAt: new Date(loaded.storedAt).toISOString(),
        stale: Boolean(loaded.isStale),
        ...(loaded.isStale && loaded.lastError ? { error: loaded.lastError.message } : {}),
      };
    }
    const { body, statusCode, error } = await probe(baseUrl, "/api/health", token);
    const health = P.KernelHealth.safeParse(body).data;
    return {
      label, nodeId,
      ok: health?.ok === true,
      version: health?.version,
      observedAt: new Date().toISOString(),
      statusCode,
      error,
      stale: false,
    };
  }));
  const down = bridges.filter(b => !b.ok);
  const bridgeStaleNote = bridges
    .filter(b => b.observedAt)
    .map(b => `${b.label} 观测时间 ${b.observedAt}${b.error ? `（${b.error}）` : ""}`);
  add("bridge_e2e", "远端节点可达", "readiness", !bridges.length || down.length || (taskVersion && taskVersion !== expectedBridgeVersion) ? "warn" : "ok",
    !bridges.length
      ? "未配置远端节点，未验证"
      : down.length
        ? "远端节点不可达：" + down.map(b => b.label + (b.statusCode ? `(HTTP ${b.statusCode})` : b.error ? `(${b.error})` : "")).join("、")
        : bridges.map(b => b.label + " 健康接口可达，内核 " + (b.version ?? "未知") + (b.observedAt ? `（观测时间 ${b.observedAt}）` : "")).join("、") + (taskVersion ? "；桥任务版本 " + taskVersion : ""),
    !bridges.length || down.length ? (bridgeStaleNote.length ? bridgeStaleNote.join("；") : undefined) : undefined);
  if (upgradeStateReadFailed) {
    checks[versionCheckIndex] = {
      id: "version_consistency",
      label: "组件版本",
      category: "integrity",
      status: "fail",
      summary: "无法读取当前版本目录或 versions/state.json",
    };
  } else {
    try {
      const isFreshBridgeOverride = (bridgeObservedAt?: string, nodeObservedAt?: string | null): boolean => {
        if (!nodeObservedAt) return true;
        const nodeMs = Date.parse(nodeObservedAt);
        if (!Number.isFinite(nodeMs)) return true;
        if (!bridgeObservedAt) return false;
        const bridgeMs = Date.parse(bridgeObservedAt);
        return Number.isFinite(bridgeMs) && bridgeMs >= nodeMs;
      };
      const liveBridgeById = new Map<string, BridgeProbeResult>();
      const liveBridgeByLabel = new Map<string, BridgeProbeResult>();
      for (const b of bridges) {
        if (b.ok && b.version && !b.stale && !b.fromWarmCache) {
          if (b.nodeId) liveBridgeById.set(b.nodeId, b);
          if (b.label) liveBridgeByLabel.set(b.label, b);
        }
      }
      const remoteNodeIds = new Set((d.remoteNodes ?? []).map(nodeIdFor));
      const coveredNodeIds = new Set<string>();
      const coveredNodeLabels = new Set<string>();
      const mergedNodes: Array<{
        label: string;
        version?: string | null;
        online?: boolean;
        source: "live_health" | "cached_probe";
        observedAt?: string;
      }> = (d.nodes ?? [])
        .filter((n) => n.online)
        .map((n) => {
          if (n.nodeId) coveredNodeIds.add(n.nodeId);
          else if (n.label) coveredNodeLabels.add(n.label);
          const live = n.nodeId ? liveBridgeById.get(n.nodeId) : liveBridgeByLabel.get(n.label);
          return live?.ok && live.version && !live.stale && isFreshBridgeOverride(live.observedAt, n.lastProbedAt)
            ? { label: n.label, online: n.online, version: live.version, source: "live_health" as const, observedAt: live.observedAt ?? n.lastProbedAt ?? undefined }
            : { label: n.label, online: n.online, version: n.version, source: "cached_probe" as const, observedAt: n.lastProbedAt ?? undefined };
        });
      for (const [nodeId, live] of liveBridgeById) {
        if (!coveredNodeIds.has(nodeId) && !coveredNodeLabels.has(live.label) && remoteNodeIds.has(nodeId)) {
          mergedNodes.push({ label: live.label, online: true, version: live.version, source: "live_health" as const, observedAt: live.observedAt });
        }
      }
      const comparison = detectVersionMismatch({
        runningVersion: version,
        activeVersion,
        gatewayVersion: status?.version,
        kernelVersion: health?.version,
        nodes: [
          ...mergedNodes,
          ...installed.versions.map((v) => ({ label: "服务入口", version: v, source: "snapshot" as const })),
        ],
      });
      const missing = new Set(installed.missing);
      for (const v of [activeVersion, version]) {
        if (v && fs.existsSync(slots) && !fs.statSync(path.join(slots, v), { throwIfNoEntry: false })?.isDirectory()) missing.add(v);
      }
      const details = [comparison.summary];
      if (missing.size) details.push("版本目录缺失：" + [...missing].join("、"));
      const unresolvedNodeTable = Boolean(d.nodeTableUnobserved && liveBridgeById.size === 0);
      if (unresolvedNodeTable) details.push("已保存机器表，本次启动后尚未取得节点在线版本");
      const severity = missing.size ? "fail" : !comparison.consistent || unresolvedNodeTable ? "warn" : "ok";
      checks[versionCheckIndex] = {
        id: "version_consistency",
        label: "组件版本",
        category: "integrity",
        status: severity,
        summary: details.join("。"),
        suggestion: severity === "ok" ? undefined : "核对版本目录、服务启动路径和在线机器的版本",
      };
    } catch {
      checks[versionCheckIndex] = {
        id: "version_consistency",
        label: "组件版本",
        category: "integrity",
        status: "fail",
        summary: "无法读取当前版本目录或 versions/state.json",
      };
    }
  }
  // The own gateway serves its existing quota snapshot here without contacting a provider.
  const quotasProbe = status?.ok ? await probe(gatewayUrl, "/api/quotas") : undefined;
  const quotas = quotasProbe?.body;
  const sources = z.object({ sources: z.array(z.object({ name: z.string(),
    accounts: z.array(z.object({
      label: z.string(),
      state: z.string(),
      stale: z.boolean().optional(),
      available: z.boolean().optional(),
      detail: z.string().optional(),
      lastError: z.string().optional(),
    })) })) }).safeParse(quotas).data?.sources;
  const isUnhealthyAccount = (a: { state: string; stale?: boolean; available?: boolean }) =>
    a.state === "needsLogin" ||
    a.state === "needsReauth" ||
    a.state === "error" ||
    (a.stale === true && a.state === "unknown") ||
    a.available === false;
  const formatAccountIssue = (sourceName: string, a: { label: string; state: string; stale?: boolean; detail?: string; lastError?: string }) => {
    const suffix =
      a.state === "needsLogin"
        ? "需要登录"
        : a.state === "needsReauth"
          ? "需要重新授权"
          : a.state === "error"
            ? `账号异常${a.lastError || a.detail ? `（${a.lastError ?? a.detail}）` : ""}`
            : a.stale && a.state === "unknown"
              ? "配额状态已过期且状态未知"
              : "不可用";
    return `${sourceName} · ${a.label} ${suffix}`;
  };
  const accountIssues = (sources ?? []).flatMap(source =>
    source.accounts.filter(isUnhealthyAccount).map(a => formatAccountIssue(source.name, a)),
  );
  const sourceUnavailable = sources?.some(s => s.accounts.length > 0 && s.accounts.every(isUnhealthyAccount));
  // Claude's official subscription and OpenCode's optional external providers may simply be logged out.
  // Those are calm, informational states — not outage alarms.
  const isClaudeEntry = (e: { id?: string; label: string }) => e.id === "claude" || /^claude\b/i.test(e.label);
  const isOpenCodeEntry = (e: { id?: string; label: string }) =>
    e.id === "opencode" || /^opencode[:-]/i.test(e.id ?? "") || /^opencode\b/i.test(e.label);
  const isOptionalDirectEntry = (e: { id?: string; label: string }) => isClaudeEntry(e) || isOpenCodeEntry(e);
  const loggedOutEntries = (d.entries ?? []).filter(e => e.authState === "logged_out");
  const optionalLoggedOut = loggedOutEntries.filter(isOptionalDirectEntry);
  const blockingLoggedOut = loggedOutEntries.filter(e => !isOptionalDirectEntry(e));
  const issues = [...accountIssues, ...blockingLoggedOut.map(e => e.label + " 已退出登录"),
    ...(connections ?? []).filter(c => c.enabled && c.status === "needs_auth").map(c => c.name + " 需要登录")];
  const incomplete = !d.entries || !connections || !sources;
  const quotasFailureNote = !sources && quotasProbe?.error ? `（网关配额接口失败：${quotasProbe.error}）` : "";
  const optionalNote = optionalLoggedOut.length
    ? optionalLoggedOut
        .map((e) =>
          isOpenCodeEntry(e)
            ? `${e.label} 未登录外部供应商：已自带内置免费模型，如需登录外部账号可执行 opencode auth login`
            : `${e.label} 未登录：官方订阅停用时不参与网关轮换，属正常停用状态`,
        )
        .join("、")
    : "";
  add("external_tools_auth","外部工具和账号","readiness",issues.length || incomplete ? "warn" : "ok",
    issues.join("、") || optionalNote || (incomplete ? `部分入口、账号或 MCP 状态不可用${quotasFailureNote}` : "已有状态中未发现登录过期、异常或长期失联"),
    issues.length ? "在对应工具中重新登录或检查连接" : incomplete ? "恢复服务后重新自检" : undefined,
    undefined, sourceUnavailable ? false : incomplete ? undefined : true);
  add("entry_integrity","命令和服务入口","integrity",installed.errors.length ? "fail" : installed.inspected && !installed.warnings.length ? "ok" : "warn",
    [...installed.errors, ...new Set(installed.warnings)].join("、") || (installed.inspected ? "已找到的启动入口和路径有效" : "未找到已安装的命令或服务入口"),
    installed.errors.length || !installed.inspected ? "核对 Syn 命令和服务安装路径" : undefined);
  try {
    const logs = path.join(d.dataDir,"logs"), file = path.join(logs,"crashes.log");
    if (!fs.statSync(logs).isDirectory()) throw Error();
    fs.accessSync(logs,fs.constants.W_OK | fs.constants.X_OK);
    let crashLogText = "";
    const crashStat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (crashStat) {
      if (crashStat.isSymbolicLink() || !crashStat.isFile() || crashStat.size > 6 * 1024 * 1024) {
        throw Error("Invalid diagnostic file");
      }
      crashLogText = await fs.promises.readFile(file, "utf8");
    }
    const recent = crashLogText ? [...crashLogText
      .matchAll(/^(\S+) \[crashes\] \[[^\]]+\] component=([\w.-]+)/gm)].filter(m => Date.now()-Date.parse(m[1]) <= 86400000 && Date.parse(m[1]) <= Date.now()) : [];
    add("blackbox_logs","黑匣子日志","integrity",recent.length ? "warn" : "ok",recent.length ?
      "24 小时内崩溃：" + recent.slice(-5).map(m => m[2]+" "+m[1]).join("、") : "日志目录可写，24 小时内未发现崩溃",
      recent.length ? "按组件和时间核对崩溃日志" : undefined);
  } catch { add("blackbox_logs","黑匣子日志","integrity","fail","日志目录不可写、不存在或崩溃记录不可读","检查日志目录和权限"); }
  const kbSyncStatus = await refreshKbSyncStatus(
    d.kbDir ?? settings.kbDir,
    d.dataDir,
    resolveKbWriteMode(d.dataDir),
    { force: isForce },
  );
  const kbSeverity: P.DoctorCheckStatus =
    fatalKbSettingsIssue && !d.kbDir && !process.env.SYN_V2_KB_DIR
      ? "fail"
      : kbSyncStatus.healthy
        ? "ok"
        : "warn";
  add(
    "kb_sync",
    "知识库同步状态",
    "integrity",
    kbSeverity,
    kbSyncStatus.summary,
    kbSyncStatus.actionHint ?? undefined,
    true,
    kbSyncStatus.state !== "inspect_failed" && kbSeverity !== "fail",
  );
  if (settingsIssue) {
    add(
      "settings_config",
      "运行时配置文件",
      "integrity",
      fatalKbSettingsIssue ? "fail" : "warn",
      settingsIssue.message,
      `请检查并修复 ${settingsIssue.file} 中的 JSON 语法或 kbDir / kbPrimary 等配置字段后重启内核`,
      undefined,
      !fatalKbSettingsIssue,
    );
  }
  const resolvedHome = path.resolve(d.home ?? process.env.HOME ?? os.homedir());
  const resolvedLennyRoot = path.resolve(
    d.lennyDir ?? process.env.LENNY_HOME ?? path.join(resolvedHome, ".local/share/lenny"),
  );
  const resolvedBackupRoot = path.resolve(
    d.backupRoot ?? path.join(d.dataDir, "modules", "migrations", "backups"),
  );
  await yieldDoctorLoop();
  const migKey = [
    resolvedHome,
    resolvedLennyRoot,
    path.resolve(d.dataDir),
    resolvedBackupRoot,
    statSignature(path.join(d.dataDir, "modules", "migrations", "v025-receipts.json")),
    statSignature(path.join(resolvedLennyRoot, "scripts", "account_strategy.py")),
    statSignature(path.join(resolvedLennyRoot, "scripts", "start_agy.py")),
    statSignature(path.join(resolvedLennyRoot, "adapters", "agy", "magpie_accounts.py")),
    statSignature(path.join(resolvedLennyRoot, "adapters", "agy", "agy_account_router.py")),
    statSignature(path.join(resolvedLennyRoot, "adapters", "agy", "acp_bridge.py")),
    statSignature(path.join(resolvedLennyRoot, "bin", "lenny-pi-acp")),
    statSignature(path.join(resolvedLennyRoot, "adapters", "pi", "lenny-magpie.mjs")),
    statSignature(resolvedLennyRoot),
  ].join("\0");
  const migrationsDiag = isFast && !isForce
    ? await migrationDiagCache.getOrLoad(migKey, () =>
        inspectMigrationDiagnostics({
          home: resolvedHome,
          lennyRoot: resolvedLennyRoot,
          dataDir: path.resolve(d.dataDir),
          backupRoot: resolvedBackupRoot,
          platform: process.platform,
        }),
      )
    : await inspectMigrationDiagnostics({
        home: resolvedHome,
        lennyRoot: resolvedLennyRoot,
        dataDir: path.resolve(d.dataDir),
        backupRoot: resolvedBackupRoot,
        platform: process.platform,
      });
  if (
    migrationsDiag.interrupted ||
    migrationsDiag.items.some((item) => item.state !== "not-applicable") ||
    Boolean(d.lennyDir || process.env.LENNY_HOME || fs.existsSync(resolvedLennyRoot))
  ) {
    const hasHardIssue = migrationsDiag.interrupted;
    const hasAttention =
      migrationsDiag.interrupted ||
      migrationsDiag.items.some((item) => item.state === "drifted" || item.state === "blocked");
    const hasPending = migrationsDiag.items.some((item) => item.state === "pending");
    const migStatus: P.DoctorCheckStatus = hasHardIssue ? "fail" : hasAttention || hasPending ? "warn" : "ok";
    const migParts = [
      ...(migrationsDiag.interrupted && migrationsDiag.interruptedReason
        ? [`中断未收口：${migrationsDiag.interruptedReason}`]
        : []),
      ...migrationsDiag.items.map((item) => `#${item.id} ${item.name}=${item.state}（${item.reason}）`),
    ];
    const shellQuote = (value: string) => JSON.stringify(value);
    const migSuggestion = migrationsDiag.receiptCorrupt
      ? `迁移回执已损坏。请执行：syn migrate reconcile --from-backups --lenny-home ${shellQuote(resolvedLennyRoot)} --backup-root ${shellQuote(resolvedBackupRoot)} --data-dir ${shellQuote(path.resolve(d.dataDir))}（原回执将隔离为 .corrupt-<ts>，再从备份重建）`
      : migrationsDiag.interrupted
      ? `请执行：syn migrate reconcile --lenny-home ${shellQuote(resolvedLennyRoot)} --backup-root ${shellQuote(resolvedBackupRoot)} --data-dir ${shellQuote(path.resolve(d.dataDir))}（核对摘要并逆序回退）`
      : hasAttention
        ? "请暂停发布窗口迁移，并核查漂移或受阻的 Lenny 启动器/策略文件；确认真实状态后再决定是否 reconcile 或重新 apply，切勿强行覆盖"
        : hasPending
          ? "待在 v0.2.5 发布窗口按 #1→#2→#3 顺序执行迁移"
          : undefined;
    add("c4_migrations", "C4 迁移注册表", "integrity", migStatus, migParts.join("；"), migSuggestion);
  }
  const degraded=d.modules?.filter(m=>m.status==="degraded") ?? [];
  if(degraded.length) add("module_health","内核模块","readiness","warn",degraded.map(m=>m.name+" · "+m.degradedReason).join("、"));
  const overall = checks.some(c => c.status === "fail") ? "fail" : checks.some(c => c.status === "warn") ? "warn" : "ok";
  const report = { modules:d.modules, kbSyncStatus, migrations: migrationsDiag, overall, ok: overall !== "fail", alive: kernel.alive, ready: overall !== "fail" && !checks.some(c => c.ready === false), checkedAt: new Date().toISOString(),
    machine, version, summary: { ok:"自检通过",warn:"有项目需要留意",fail:"有项目无法正常工作" }[overall], checks };
  await yieldDoctorLoop();
  return P.DoctorReport.parse(JSON.parse(JSON.stringify(report, (_,v) => typeof v === "string" ? redactSecrets(v) : v)));
}
export function runOfflineDoctor(deps: DoctorDeps) {
  return runDoctorChecks({ ...deps, doctorError: deps.doctorError ?? "健康接口可用，但自检接口未成功返回" });
}
