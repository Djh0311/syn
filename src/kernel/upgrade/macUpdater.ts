import { execFile, spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { assertDowngradeDataCompatible } from "../../shared/downgradeDataGuard";
import { applyVersion, readUpgradeState } from "../../shared/selfUpgrade";
import {
  findMissingRequiredBundlesInDir,
  inspectStagedVersionAgainstCandidate,
  isModernWorkerRequiredVersion,
  type StagedCandidateFileReader,
} from "../../shared/stagedVersionCheck";
import { resolveUserEnvConfig } from "../userEnvConfig";

const execFileAsync = promisify(execFile);

export const MAC_LSREGISTER_PATH =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
export const MAC_DEFAULT_TARGET_APP = "/Applications/syn-v2.app";
export const MAC_DESKTOP_BUNDLE_ID = "com.syn.v2";
export const MAC_ALLOWED_LAUNCH_AGENTS = new Set(["syn.account-gateway", "syn.kernel", "syn.bridge"]);
export const MAC_DEFAULT_LAUNCH_AGENTS = ["syn.account-gateway", "syn.kernel", "syn.bridge"] as const;

const FORBIDDEN_MAC_RE = /local\.lenny\.agy-entry-guard|agy-entry-guard|poracode|clash/i;
function matchesProtectedMacTarget(text: string, dataDir?: string): boolean {
  if (FORBIDDEN_MAC_RE.test(text)) return true;
  if (!dataDir) return false;
  const ops = resolveUserEnvConfig(dataDir).ops;
  const lower = text.toLowerCase();
  return [...ops.protectedServices, ...ops.protectedPaths].some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    return Boolean(trimmed) && lower.includes(trimmed);
  });
}
const SYN_DUPLICATE_NAME_RE = /^syn[-_ ]?v2(?:[-_ .\s()0-9a-z]*)?\.app$/i;

export type MacDesktopRestartStatus = "restarted" | "not_running" | "failed";
export interface MacProcessInfo {
  pid: number;
  ppid?: number;
  command: string;
  bundleId?: string;
}
export interface MacDesktopRestartResult {
  desktopStatus: MacDesktopRestartStatus;
  detail: string;
  restartedPids?: number[];
}

export type MacExecResult = { stdout: string; stderr: string; exitCode: number };
export type MacExecFn = (file: string, args: string[], options?: { timeoutMs?: number; allowNonZero?: boolean }) => Promise<MacExecResult>;
export type MacSpawnFn = (command: string, args: string[], options: SpawnOptions) => {
  pid?: number; unref(): void; once(event: "spawn" | "error", listener: (...a: unknown[]) => void): unknown;
};

export interface MacFsOps {
  existsSync(p: string): boolean;
  isDirectory(p: string): boolean;
  isSymlink(p: string): boolean;
  renameSync(from: string, to: string): void;
  rmSync(p: string, opts: { recursive?: boolean; force?: boolean }): void;
  readdirNames(dir: string): string[];
  readTextIfExists(p: string): string | null;
  readFileBytesIfExists?: (p: string) => Buffer | null;
}

export interface MacDetachedLaunchOptions {
  jobId?: string;
  nodePath: string;
  updaterScriptPath: string;
  jobFile: string;
  extraArgs?: string[];
  useNohup?: boolean;
  platform?: NodeJS.Platform;
  uid?: number;
  launchAgentsDir?: string;
  spawnImpl?: MacSpawnFn;
  execImpl?: MacExecFn;
  writePlistImpl?: (plistPath: string, xml: string) => void;
}

export interface MacSwitchOptions {
  sourceAppPath: string;
  targetAppPath?: string;
  targetVersion: string;
  previousVersion?: string | null;
  dataDir?: string;
  candidateDir?: string;
  nodeBin?: string;
  updateServiceFiles?: boolean;
  extraCleanupDirs?: string[];
  homeDir?: string;
  launchAgentsDir?: string;
  launchAgentLabels?: readonly string[];
  uid?: number;
  healthUrl?: string;
  lsregisterPath?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  bootoutWaitTimeoutMs?: number;
  bootoutPollIntervalMs?: number;
  keepPrevBackup?: boolean;
  restartDesktop?: boolean;
  additionalAllowedAppPaths?: readonly string[];
  desktopQuitTimeoutMs?: number;
  desktopSigtermTimeoutMs?: number;
  desktopPollIntervalMs?: number;
  execImpl?: MacExecFn;
  fsImpl?: MacFsOps;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  applyVersionImpl?: typeof applyVersion;
  readUpgradeStateImpl?: (dataDir: string) => { activeVersion: string | null; previousVersion?: string | null };
  listProcessesImpl?: () => Promise<MacProcessInfo[]>;
  killPidImpl?: (pid: number, signal: NodeJS.Signals) => void;
  beforeSwitch?: () => Promise<void>;
  onStep?: (step: string, detail?: string) => void | Promise<void>;
}

export interface MacSwitchResult {
  ok: boolean;
  rolledBack: boolean;
  rollbackOk?: boolean;
  desktopRestored?: boolean;
  targetAppPath: string;
  targetVersion: string;
  previousVersion: string | null;
  activeVersion: string | null;
  removedDuplicates: string[];
  health?: { ok: boolean; version?: string };
  desktopStatus?: MacDesktopRestartStatus;
  desktopDetail?: string;
  restartedPids?: number[];
  steps: string[];
  error?: string;
  rollbackError?: string;
}

export function assertAllowedMacLaunchAgent(label: string, dataDir?: string): void {
  if (matchesProtectedMacTarget(label, dataDir) || !MAC_ALLOWED_LAUNCH_AGENTS.has(label)) {
    throw new Error(`禁止操作非 Syn 白名单 LaunchAgent: ${label}`);
  }
}

export function validateMacAppPaths(
  sourceAppPath: string,
  targetAppPath = MAC_DEFAULT_TARGET_APP,
  dataDir?: string,
) {
  for (const [label, raw] of [["sourceAppPath", sourceAppPath], ["targetAppPath", targetAppPath]] as const) {
    if (!raw || !path.posix.isAbsolute(raw) || /[\0\r\n]/.test(raw)) {
      throw new Error(`${label} 必须为合法绝对路径: ${raw}`);
    }
    if (raw.split(/[\\/]+/).includes("..")) throw new Error(`${label} 禁止包含路径穿越 (..): ${raw}`);
    if (matchesProtectedMacTarget(raw, dataDir)) throw new Error(`${label} 禁止涉及受保护路径: ${raw}`);
  }
  const sourceResolved = path.posix.resolve(sourceAppPath);
  const targetResolved = path.posix.resolve(targetAppPath);
  if (!sourceResolved.endsWith(".app")) throw new Error(`sourceAppPath 必须指向 .app 目录: ${sourceResolved}`);
  const protectedDirs = new Set(["/", "/Applications", "/System", "/usr", "/Library", "/bin", "/sbin"]);
  if (protectedDirs.has(targetResolved) || !/^syn-v2\.app$/i.test(path.posix.basename(targetResolved))) {
    throw new Error(`targetAppPath 必须为合法 syn-v2.app 目标路径: ${targetResolved}`);
  }
  if (sourceResolved === targetResolved) throw new Error("sourceAppPath 与 targetAppPath 不能相同");
  return { sourceAppPath: sourceResolved, targetAppPath: targetResolved };
}

export function isForbiddenMacProcessText(text: string): boolean {
  return FORBIDDEN_MAC_RE.test(text);
}

export function parsePsOutput(stdout: string): MacProcessInfo[] {
  const rows: MacProcessInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const command = match[3].trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || !command) continue;
    rows.push({ pid, ppid: Number.isSafeInteger(ppid) ? ppid : undefined, command });
  }
  return rows;
}

export function isSafeTargetSynDesktopProcess(
  proc: MacProcessInfo,
  targetAppPath = MAC_DEFAULT_TARGET_APP,
  additionalAllowedAppPaths?: readonly string[],
): boolean {
  if (!Number.isSafeInteger(proc.pid) || proc.pid <= 1 || proc.pid === process.pid) return false;
  if (!proc.command || /[\0\r\n]/.test(proc.command)) return false;
  if (isForbiddenMacProcessText(proc.command)) return false;
  if (proc.bundleId && isForbiddenMacProcessText(proc.bundleId)) return false;
  if (/--type=/.test(proc.command) || /\/Contents\/Frameworks\//.test(proc.command)) return false;

  const normalizedTarget = path.posix.resolve(targetAppPath);
  if (isForbiddenMacProcessText(normalizedTarget) || !/^syn-v2\.app$/i.test(path.posix.basename(normalizedTarget))) {
    return false;
  }

  const allowedAppPaths: string[] = [normalizedTarget];
  for (const extra of additionalAllowedAppPaths ?? []) {
    if (!extra || /[\0\r\n]/.test(extra) || extra.split(/[\\/]+/).includes("..")) continue;
    const normalizedExtra = path.posix.resolve(extra);
    if (isForbiddenMacProcessText(normalizedExtra)) continue;
    if (!SYN_DUPLICATE_NAME_RE.test(path.posix.basename(normalizedExtra))) continue;
    allowedAppPaths.push(normalizedExtra);
  }

  const lowerCmd = proc.command.toLowerCase();
  for (const appPath of allowedAppPaths) {
    const expectedMacOsPrefix = `${appPath}/Contents/MacOS/`;
    if (lowerCmd.startsWith(expectedMacOsPrefix.toLowerCase())) {
      const rest = proc.command.slice(expectedMacOsPrefix.length);
      return rest.length > 0 && !rest.split(/[\\/]+/).includes("..");
    }
  }

  if (proc.bundleId === MAC_DESKTOP_BUNDLE_ID && proc.command.includes("/Contents/MacOS/")) {
    const appDirIdx = proc.command.indexOf(".app/Contents/MacOS/");
    if (appDirIdx > 0) {
      const appName = path.posix.basename(proc.command.slice(0, appDirIdx + 4));
      return SYN_DUPLICATE_NAME_RE.test(appName);
    }
  }
  return false;
}

export function filterSynDesktopMainProcesses(
  procs: readonly MacProcessInfo[],
  targetAppPath = MAC_DEFAULT_TARGET_APP,
  additionalAllowedAppPaths?: readonly string[],
): MacProcessInfo[] {
  return procs.filter((proc) => isSafeTargetSynDesktopProcess(proc, targetAppPath, additionalAllowedAppPaths));
}

export function assertSafeTargetDesktopPid(
  pid: number,
  allowedProcs: readonly MacProcessInfo[],
  targetAppPath = MAC_DEFAULT_TARGET_APP,
  additionalAllowedAppPaths?: readonly string[],
): MacProcessInfo {
  const found = allowedProcs.find((p) => p.pid === pid);
  if (!found || !isSafeTargetSynDesktopProcess(found, targetAppPath, additionalAllowedAppPaths)) {
    throw new Error(`拒绝向非 Syn 桌面白名单进程发送信号: pid=${pid}`);
  }
  return found;
}

export async function restartMacDesktopWindow(opts: {
  targetAppPath?: string;
  additionalAllowedAppPaths?: readonly string[];
  quitTimeoutMs?: number;
  sigtermTimeoutMs?: number;
  pollIntervalMs?: number;
  execImpl?: MacExecFn;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  listProcessesImpl?: () => Promise<MacProcessInfo[]>;
  killPidImpl?: (pid: number, signal: NodeJS.Signals) => void;
  steps?: string[];
  onStep?: (step: string, detail?: string) => void | Promise<void>;
}): Promise<MacDesktopRestartResult> {
  const targetAppPath = path.posix.resolve(opts.targetAppPath ?? MAC_DEFAULT_TARGET_APP);
  if (isForbiddenMacProcessText(targetAppPath) || !/^syn-v2\.app$/i.test(path.posix.basename(targetAppPath))) {
    throw new Error(`targetAppPath 不符合 Syn Mac 桌面白名单: ${targetAppPath}`);
  }
  const execFn = opts.execImpl ?? defaultMacExec;
  const sleepFn = opts.sleepImpl ?? ((ms: number) => delay(ms));
  const nowFn = opts.nowImpl ?? (() => Date.now());
  const quitTimeoutMs = opts.quitTimeoutMs ?? 8_000;
  const sigtermTimeoutMs = opts.sigtermTimeoutMs ?? 5_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const steps = opts.steps ?? [];
  const listProcs = opts.listProcessesImpl ?? (async () => {
    const res = await execFn("ps", ["-axo", "pid=,ppid=,command="], { allowNonZero: true, timeoutMs: 5_000 });
    return parsePsOutput(res.stdout);
  });
  const killPid = opts.killPidImpl ?? ((pid: number, sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  });

  const additionalAllowedAppPaths = opts.additionalAllowedAppPaths;
  const initialMatched = filterSynDesktopMainProcesses(await listProcs(), targetAppPath, additionalAllowedAppPaths);
  if (initialMatched.length === 0) {
    steps.push("desktop:not-running");
    return {
      desktopStatus: "not_running",
      detail: "后台服务已切换，桌面窗口未运行无需重启",
    };
  }

  for (const proc of initialMatched) {
    assertSafeTargetDesktopPid(proc.pid, initialMatched, targetAppPath, additionalAllowedAppPaths);
  }
  const targetPids = new Set(initialMatched.map((p) => p.pid));

  await opts.onStep?.("desktop-quit", "通知 Mac 桌面窗口优雅退出");
  await execFn("osascript", ["-e", `tell application id "${MAC_DESKTOP_BUNDLE_ID}" to quit`], {
    allowNonZero: true,
    timeoutMs: 5_000,
  });
  steps.push("desktop:osascript-quit");

  const waitUntilExited = async (timeoutMs: number): Promise<number[]> => {
    const deadline = nowFn() + timeoutMs;
    while (true) {
      const current = filterSynDesktopMainProcesses(await listProcs(), targetAppPath, additionalAllowedAppPaths);
      const remaining = current.filter((p) => targetPids.has(p.pid)).map((p) => p.pid);
      if (remaining.length === 0) return [];
      if (nowFn() >= deadline) return remaining;
      await sleepFn(pollIntervalMs);
    }
  };

  let remaining = await waitUntilExited(quitTimeoutMs);
  if (remaining.length > 0) {
    await opts.onStep?.("desktop-sigterm", `优雅退出超时，向旧 Syn 桌面主进程发送 SIGTERM (${remaining.join(", ")})`);
    for (const pid of remaining) {
      assertSafeTargetDesktopPid(pid, initialMatched, targetAppPath, additionalAllowedAppPaths);
      killPid(pid, "SIGTERM");
      steps.push(`desktop:sigterm:${pid}`);
    }
    remaining = await waitUntilExited(sigtermTimeoutMs);
    if (remaining.length > 0) {
      throw new Error(`旧 Mac 桌面窗口 (PID ${remaining.join(", ")}) 在 SIGTERM 超时 (${sigtermTimeoutMs}ms) 后仍未退出`);
    }
  }

  await opts.onStep?.("desktop-open", `拉起新版本 Mac 桌面窗口 ${targetAppPath}`);
  await execFn("open", ["-a", targetAppPath], { timeoutMs: 15_000 });
  steps.push("desktop:open-app");

  return {
    desktopStatus: "restarted",
    detail: "已优雅重启 Mac 桌面窗口并加载新版本",
    restartedPids: [...targetPids],
  };
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function renderTransientUpdaterPlist(label: string, args: string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${escapeXml(label)}</string>`,
    "<key>ProgramArguments</key><array>", ...args.map((a) => `<string>${escapeXml(a)}</string>`), "</array>",
    "<key>RunAtLoad</key><true/><key>KeepAlive</key><false/></dict></plist>\n",
  ].join("\n");
}

export async function launchMacDetachedUpdater(opts: MacDetachedLaunchOptions): Promise<{
  command: string; args: string[]; pid?: number; label?: string; plistPath?: string;
}> {
  if (!path.posix.isAbsolute(opts.nodePath) || !path.posix.isAbsolute(opts.updaterScriptPath) || !path.posix.isAbsolute(opts.jobFile)) {
    throw new Error("Mac updater 启动路径必须为绝对路径");
  }
  if ((opts.platform ?? process.platform) === "darwin") {
    const suffix = (opts.jobId ?? "job").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "job";
    const label = `local.syn.updater.${suffix}`;
    if (FORBIDDEN_MAC_RE.test(label)) throw new Error(`禁止创建受保护 LaunchAgent: ${label}`);
    const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
    const launchAgentsDir = opts.launchAgentsDir ?? path.posix.join(os.homedir(), "Library", "LaunchAgents");
    const plistPath = path.posix.join(launchAgentsDir, `${label}.plist`);
    const programArgs = [
      opts.nodePath, opts.updaterScriptPath, "--job-file", opts.jobFile,
      "--cleanup-plist", plistPath, "--cleanup-launchd-label", label, ...(opts.extraArgs ?? []),
    ];
    const xml = renderTransientUpdaterPlist(label, programArgs);
    const writePlist = opts.writePlistImpl ?? ((p: string, body: string) => {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
      fs.writeFileSync(p, body, { mode: 0o600 });
    });
    writePlist(plistPath, xml);
    const execFn = opts.execImpl ?? defaultMacExec;
    await execFn("launchctl", ["bootout", `gui/${uid}/${label}`], { allowNonZero: true, timeoutMs: 10_000 });
    await execFn("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { timeoutMs: 15_000 });
    return { command: "launchctl", args: ["bootstrap", `gui/${uid}`, plistPath], label, plistPath };
  }
  const spawnFn = opts.spawnImpl ?? ((cmd, cmdArgs, spawnOpts) => spawn(cmd, cmdArgs, spawnOpts));
  const rawArgs = [opts.updaterScriptPath, "--job-file", opts.jobFile, ...(opts.extraArgs ?? [])];
  const command = opts.useNohup ? "nohup" : opts.nodePath;
  const args = opts.useNohup ? [opts.nodePath, ...rawArgs] : rawArgs;
  const child = spawnFn(command, args, { detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    child.once("spawn", () => { if (!settled) { settled = true; resolve(); } });
    child.once("error", (err) => { if (!settled) { settled = true; reject(err instanceof Error ? err : new Error(String(err))); } });
  });
  child.unref();
  return { command, args, pid: child.pid };
}

const defaultMacFs: MacFsOps = {
  existsSync: (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined,
  isDirectory: (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true,
  isSymlink: (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() === true,
  renameSync: (from, to) => fs.renameSync(from, to),
  rmSync: (p, opts) => fs.rmSync(p, opts),
  readdirNames: (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).map((e) => e.name).sort() : []),
  readTextIfExists: (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null),
  readFileBytesIfExists: (p) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const bytes = fs.readFileSync(p);
    return bytes.length > 0 ? bytes : null;
  },
};

async function defaultMacExec(file: string, args: string[], options?: { timeoutMs?: number; allowNonZero?: boolean }): Promise<MacExecResult> {
  try {
    const res = await execFileAsync(file, args, { encoding: "utf8", timeout: options?.timeoutMs ?? 60_000 });
    return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: unknown; stderr?: unknown; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    if (options?.allowNonZero) return { stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? ""), exitCode };
    throw new Error(`${file} ${args.join(" ")} 失败 (exit=${exitCode}): ${String(e.stderr || e.message || err)}`);
  }
}

async function restartMacLaunchAgents(opts: {
  labels: readonly string[]; uid: number; launchAgentsDir: string; bootoutWaitTimeoutMs: number;
  bootoutPollIntervalMs: number; dataDir?: string; execFn: MacExecFn; fsOps: MacFsOps; sleepFn: (ms: number) => Promise<void>;
  nowFn: () => number; steps: string[]; onStep?: (step: string, detail?: string) => void | Promise<void>;
}): Promise<void> {
  for (const label of opts.labels) {
    assertAllowedMacLaunchAgent(label, opts.dataDir);
    const plistPath = path.posix.join(opts.launchAgentsDir, `${label}.plist`);
    if (!opts.fsOps.existsSync(plistPath)) continue;
    const serviceTarget = `gui/${opts.uid}/${label}`;
    const domainTarget = `gui/${opts.uid}`;

    await opts.onStep?.("launchctl-bootout", `bootout ${serviceTarget}`);
    await opts.execFn("launchctl", ["bootout", serviceTarget], { allowNonZero: true, timeoutMs: 15_000 });
    opts.steps.push(`launchctl:bootout:${label}`);

    const deadline = opts.nowFn() + opts.bootoutWaitTimeoutMs;
    let unloaded = false;
    while (opts.nowFn() <= deadline) {
      const printRes = await opts.execFn("launchctl", ["print", serviceTarget], { allowNonZero: true, timeoutMs: 5_000 });
      if (printRes.exitCode !== 0) { unloaded = true; break; }
      if (opts.nowFn() >= deadline) break;
      await opts.sleepFn(opts.bootoutPollIntervalMs);
    }
    if (!unloaded) throw new Error(`launchctl bootout 后 ${serviceTarget} 在 ${opts.bootoutWaitTimeoutMs}ms 内仍未卸载`);
    opts.steps.push(`launchctl:unloaded:${label}`);

    await opts.execFn("launchctl", ["bootstrap", domainTarget, plistPath], { timeoutMs: 15_000 });
    opts.steps.push(`launchctl:bootstrap:${label}`);
    await opts.execFn("launchctl", ["kickstart", "-k", serviceTarget], { timeoutMs: 15_000 });
    opts.steps.push(`launchctl:kickstart:${label}`);
  }
}

async function pollMacHealth(opts: {
  healthUrl: string; targetVersion: string; timeoutMs: number; pollIntervalMs: number;
  fetchFn: typeof fetch; sleepFn: (ms: number) => Promise<void>; nowFn: () => number;
}): Promise<{ ok: boolean; version?: string }> {
  const deadline = opts.nowFn() + opts.timeoutMs;
  let lastError = "未收到健康响应";
  while (opts.nowFn() <= deadline) {
    try {
      const remaining = Math.max(200, Math.min(3000, deadline - opts.nowFn() + 200));
      const res = await opts.fetchFn(opts.healthUrl, { redirect: "error", signal: AbortSignal.timeout(remaining) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: unknown; version?: unknown };
        if (body?.ok === true && body?.version === opts.targetVersion) return { ok: true, version: String(body.version) };
        lastError = `健康接口返回 version=${String(body?.version ?? "unknown")}，期望 ${opts.targetVersion}`;
      } else {
        lastError = `健康接口返回 HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (opts.nowFn() >= deadline) break;
    await opts.sleepFn(opts.pollIntervalMs);
  }
  throw new Error(`Mac 升级探活超时或版本不符 (${opts.timeoutMs}ms): ${lastError}`);
}

function cleanupDuplicateSynApps(opts: {
  targetAppPath: string;
  protectedPaths: Set<string>;
  extraCleanupDirs: string[];
  fsOps: MacFsOps;
}): string[] {
  const removed: string[] = [];
  for (const dir of [...new Set([path.posix.dirname(opts.targetAppPath), ...opts.extraCleanupDirs])]) {
    if (!opts.fsOps.isDirectory(dir) || opts.fsOps.isSymlink(dir)) continue;
    for (const name of opts.fsOps.readdirNames(dir)) {
      if (!SYN_DUPLICATE_NAME_RE.test(name)) continue;
      const candidate = path.posix.join(dir, name);
      if (opts.protectedPaths.has(candidate) || opts.fsOps.isSymlink(candidate) || !opts.fsOps.isDirectory(candidate)) continue;
      const plist = opts.fsOps.readTextIfExists(path.posix.join(candidate, "Contents", "Info.plist"));
      if (!plist || !plist.includes("com.syn.v2")) continue;
      opts.fsOps.rmSync(candidate, { recursive: true, force: false });
      removed.push(candidate);
    }
  }
  return removed;
}

export async function runMacDetachedSwitch(opts: MacSwitchOptions): Promise<MacSwitchResult> {
  const { sourceAppPath, targetAppPath } = validateMacAppPaths(opts.sourceAppPath, opts.targetAppPath, opts.dataDir);
  const labels = [...(opts.launchAgentLabels ?? MAC_DEFAULT_LAUNCH_AGENTS)];
  for (const label of labels) assertAllowedMacLaunchAgent(label, opts.dataDir);

  const fsOps = opts.fsImpl ?? defaultMacFs;
  const execFn = opts.execImpl ?? defaultMacExec;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const sleepFn = opts.sleepImpl ?? ((ms: number) => delay(ms));
  const nowFn = opts.nowImpl ?? (() => Date.now());
  const applyFn = opts.applyVersionImpl ?? applyVersion;
  const homeDir = opts.homeDir ?? os.homedir();
  const launchAgentsDir = opts.launchAgentsDir ?? path.posix.join(homeDir, "Library", "LaunchAgents");
  const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  const lsregisterPath = opts.lsregisterPath ?? MAC_LSREGISTER_PATH;
  const healthUrl = opts.healthUrl ?? "http://127.0.0.1:18940/api/health";
  const previousVersion = opts.previousVersion ?? null;
  const nextAppPath = `${targetAppPath}.next`;
  const prevAppPath = `${targetAppPath}.prev`;
  const steps: string[] = [];
  const baseFail = (error: string, extra: Partial<MacSwitchResult> = {}): MacSwitchResult => ({
    ok: false, rolledBack: false, targetAppPath, targetVersion: opts.targetVersion,
    previousVersion, activeVersion: previousVersion, removedDuplicates: [], steps, error, ...extra,
  });

  if (!fsOps.existsSync(sourceAppPath) || fsOps.isSymlink(sourceAppPath) || !fsOps.isDirectory(sourceAppPath)) {
    return baseFail(`源 .app 不存在或不是常规目录: ${sourceAppPath}`);
  }
  if (!fsOps.existsSync(path.posix.join(sourceAppPath, "Contents", "Info.plist"))) {
    return baseFail(`源 .app 缺少 Contents/Info.plist: ${sourceAppPath}`);
  }
  if (opts.dataDir) {
    try {
      assertDowngradeDataCompatible({ targetVersion: opts.targetVersion, dataDir: opts.dataDir });
    } catch (dgErr) {
      return baseFail(dgErr instanceof Error ? dgErr.message : String(dgErr));
    }
  }

  try {
    if (fsOps.existsSync(nextAppPath)) fsOps.rmSync(nextAppPath, { recursive: true, force: true });
    await opts.onStep?.("ditto", `ditto ${sourceAppPath} -> ${nextAppPath}`);
    await execFn("ditto", [sourceAppPath, nextAppPath], { timeoutMs: 120_000 });
    steps.push("ditto");

    await opts.onStep?.("codesign", `codesign --force --deep --sign - ${nextAppPath}`);
    await execFn("codesign", ["--force", "--deep", "--sign", "-", nextAppPath], { timeoutMs: 60_000 });
    steps.push("codesign:sign");

    await execFn("codesign", ["--verify", "--deep", "--strict", nextAppPath], { timeoutMs: 30_000 });
    steps.push("codesign:verify");
    await opts.beforeSwitch?.();
    if (opts.beforeSwitch && opts.dataDir) {
      assertDowngradeDataCompatible({ targetVersion: opts.targetVersion, dataDir: opts.dataDir });
      await execFn("codesign", ["--verify", "--deep", "--strict", nextAppPath], { timeoutMs: 30_000 });
    }
  } catch (err) {
    if (fsOps.existsSync(nextAppPath)) { fsOps.rmSync(nextAppPath, { recursive: true, force: true }); steps.push("cleanup:next"); }
    return baseFail(err instanceof Error ? err.message : String(err));
  }

  const hadExistingTarget = fsOps.existsSync(targetAppPath);
  if (hadExistingTarget) {
    if (fsOps.existsSync(prevAppPath)) fsOps.rmSync(prevAppPath, { recursive: true, force: true });
    fsOps.renameSync(targetAppPath, prevAppPath);
  }
  try {
    fsOps.renameSync(nextAppPath, targetAppPath);
    steps.push("swap:target");
  } catch (swapErr) {
    if (hadExistingTarget && fsOps.existsSync(prevAppPath) && !fsOps.existsSync(targetAppPath)) fsOps.renameSync(prevAppPath, targetAppPath);
    if (fsOps.existsSync(nextAppPath)) fsOps.rmSync(nextAppPath, { recursive: true, force: true });
    return baseFail(swapErr instanceof Error ? swapErr.message : String(swapErr), { rolledBack: hadExistingTarget, rollbackOk: hadExistingTarget });
  }

  const removedDuplicates = cleanupDuplicateSynApps({
    targetAppPath,
    protectedPaths: new Set([targetAppPath, prevAppPath, nextAppPath]),
    extraCleanupDirs: opts.extraCleanupDirs ?? [path.posix.join(homeDir, "Applications")],
    fsOps,
  });
  if (removedDuplicates.length) steps.push(`cleanup:duplicates:${removedDuplicates.length}`);

  let backendApplied = false;
  let backendFrom = previousVersion;
  let restarting = false;
  let desktopRestored = false;
  try {
    await opts.onStep?.("lsregister", `${lsregisterPath} -f ${targetAppPath}`);
    await execFn(lsregisterPath, ["-f", targetAppPath], { timeoutMs: 15_000 });
    steps.push("lsregister");

    if (opts.dataDir) {
      const unpackedMain = path.posix.join(targetAppPath, "Contents", "Resources", "app.asar.unpacked", "dist", "main");
      const stagedVersionDir = path.posix.join(opts.dataDir, "versions", opts.targetVersion);
      const hasStaged = fsOps.existsSync(stagedVersionDir);
      const rawSourceDir = opts.candidateDir && fsOps.existsSync(opts.candidateDir)
        ? opts.candidateDir
        : fsOps.existsSync(unpackedMain)
          ? unpackedMain
          : undefined;
      const hasDistinctSource = Boolean(
        rawSourceDir && path.posix.resolve(rawSourceDir) !== path.posix.resolve(stagedVersionDir),
      );
      let effectiveSourceDir = !hasStaged && hasDistinctSource ? rawSourceDir : undefined;
      let overwriteStaged = false;
      const requireModernWorker = isModernWorkerRequiredVersion(opts.targetVersion);
      let stateOverride: { activeVersion: string | null; previousVersion?: string | null } | undefined;
      if (opts.readUpgradeStateImpl) {
        try {
          const st = opts.readUpgradeStateImpl(opts.dataDir);
          stateOverride = {
            activeVersion: st.activeVersion,
            previousVersion: st.previousVersion ?? previousVersion,
          };
        } catch (stateErr) {
          console.warn("[mac-updater] 读取 versions/state.json 失败:", stateErr);
        }
      }
      const customReader: StagedCandidateFileReader | undefined = opts.fsImpl
        ? {
            existsSync: (p) => fsOps.existsSync(p),
            readBytesIfRegularFile: (p) => {
              if (fsOps.readFileBytesIfExists) return fsOps.readFileBytesIfExists(p);
              if (!fsOps.existsSync(p) || fsOps.isDirectory(p) || fsOps.isSymlink(p)) return null;
              const text = fsOps.readTextIfExists(p);
              return text !== null && text.length > 0 ? Buffer.from(text, "utf8") : null;
            },
            readTextIfExists: (p) => fsOps.readTextIfExists(p),
          }
        : undefined;

      if (hasStaged && hasDistinctSource && rawSourceDir) {
        const check = inspectStagedVersionAgainstCandidate({
          dataDir: opts.dataDir,
          version: opts.targetVersion,
          candidateDir: rawSourceDir,
          platform: "darwin",
          ...(stateOverride ? { stateOverride } : {}),
          ...(customReader ? { reader: customReader } : {}),
        });
        if (!check.ok) {
          if (check.candidateMissingFiles.length > 0) {
            throw new Error(
              `拒绝切换至 ${opts.targetVersion}：候选目录缺少必需产物 (${check.candidateMissingFiles.join("、")})，且已暂存目录不完整：${check.reasons.join("；")}`,
            );
          }
          const protectedByOption = Boolean(previousVersion && previousVersion === opts.targetVersion);
          if (!check.canOverwrite || protectedByOption) {
            const whyProtected =
              check.protected || protectedByOption ? "该目录为当前活跃或回退保护版本" : "未登记活跃版本，禁止覆盖";
            throw new Error(
              `拒绝复用不完整或摘要失配的已暂存目录 versions/${opts.targetVersion}（${whyProtected}）：${check.reasons.join("；")}`,
            );
          }
          effectiveSourceDir = rawSourceDir;
          overwriteStaged = true;
          steps.push(`restage:${opts.targetVersion}`);
        }
      } else if (hasStaged && requireModernWorker) {
        const check = inspectStagedVersionAgainstCandidate({
          dataDir: opts.dataDir,
          version: opts.targetVersion,
          platform: "darwin",
          ...(stateOverride ? { stateOverride } : {}),
          ...(customReader ? { reader: customReader } : {}),
        });
        if (!check.ok) {
          throw new Error(
            `拒绝切换至 ${opts.targetVersion}：已暂存目录缺少必需产物且无完整候选来源可重新暂存：${check.reasons.join("；")}`,
          );
        }
      } else if (!hasStaged && effectiveSourceDir && requireModernWorker) {
        const missing = findMissingRequiredBundlesInDir(effectiveSourceDir, opts.targetVersion, customReader);
        if (missing.length > 0) {
          throw new Error(`拒绝切换至 ${opts.targetVersion}：候选目录缺少必需产物 (${missing.join("、")})`);
        }
      } else if (!hasStaged && !effectiveSourceDir && requireModernWorker) {
        throw new Error(
          `拒绝切换至 ${opts.targetVersion}：缺少已暂存目录与完整候选来源（目标版本 >=0.3.8 强制要求 codemode-worker.mjs）`,
        );
      }

      if (effectiveSourceDir || hasStaged || opts.applyVersionImpl) {
        await opts.onStep?.(
          overwriteStaged ? "restage-version" : "apply-version",
          overwriteStaged
            ? `检测到 versions/${opts.targetVersion} 不完整，重新暂存并同步 LaunchAgent plist`
            : `同步 versions/${opts.targetVersion} 与 LaunchAgent plist`,
        );
        const applied = await applyFn({
          dataDir: opts.dataDir, version: opts.targetVersion,
          ...(effectiveSourceDir ? { sourceDir: effectiveSourceDir } : {}),
          ...(overwriteStaged ? { overwrite: true } : {}),
          platform: "darwin", home: homeDir, updateServiceFiles: opts.updateServiceFiles ?? true, nodeBin: opts.nodeBin,
        });
        backendApplied = true;
        const transition = applied.state?.history.at(-1);
        if (transition) backendFrom = transition.fromVersion ?? null;
        steps.push(`applyVersion:${opts.targetVersion}`);
      }
    }

    restarting = true;
    await restartMacLaunchAgents({
      labels, uid, launchAgentsDir,
      bootoutWaitTimeoutMs: opts.bootoutWaitTimeoutMs ?? 10_000,
      bootoutPollIntervalMs: opts.bootoutPollIntervalMs ?? 150,
      dataDir: opts.dataDir,
      execFn, fsOps, sleepFn, nowFn, steps, onStep: opts.onStep,
    });

    await opts.onStep?.("health-probe", `轮询 ${healthUrl} 核验 ${opts.targetVersion}`);
    const health = await pollMacHealth({
      healthUrl, targetVersion: opts.targetVersion,
      timeoutMs: opts.timeoutMs ?? 30_000, pollIntervalMs: opts.pollIntervalMs ?? 500,
      fetchFn, sleepFn, nowFn,
    });
    steps.push(`health:ok:${opts.targetVersion}`);

    if (!opts.keepPrevBackup && fsOps.existsSync(prevAppPath)) fsOps.rmSync(prevAppPath, { recursive: true, force: true });

    let desktopOutcome: MacDesktopRestartResult = {
      desktopStatus: "not_running",
      detail: "已跳过桌面窗口重启",
    };
    if (opts.restartDesktop !== false) {
      try {
        desktopOutcome = await restartMacDesktopWindow({
          targetAppPath,
          additionalAllowedAppPaths: [...(opts.additionalAllowedAppPaths ?? []), ...removedDuplicates],
          quitTimeoutMs: opts.desktopQuitTimeoutMs,
          sigtermTimeoutMs: opts.desktopSigtermTimeoutMs,
          pollIntervalMs: opts.desktopPollIntervalMs,
          execImpl: execFn,
          sleepImpl: sleepFn,
          nowImpl: nowFn,
          listProcessesImpl: opts.listProcessesImpl,
          killPidImpl: opts.killPidImpl,
          steps,
          onStep: opts.onStep,
        });
      } catch (desktopErr) {
        const msg = desktopErr instanceof Error ? desktopErr.message : String(desktopErr);
        return {
          ok: false,
          rolledBack: false,
          targetAppPath,
          targetVersion: opts.targetVersion,
          previousVersion,
          activeVersion: opts.targetVersion,
          removedDuplicates,
          health,
          desktopStatus: "failed",
          desktopDetail: msg,
          steps,
          error: `后台服务已切换至 ${opts.targetVersion}，但 Mac 桌面窗口重启失败: ${msg}`,
        };
      }
    }

    return {
      ok: true, rolledBack: false, targetAppPath, targetVersion: opts.targetVersion,
      previousVersion, activeVersion: opts.targetVersion, removedDuplicates, health,
      desktopStatus: desktopOutcome.desktopStatus,
      desktopDetail: desktopOutcome.detail,
      ...(desktopOutcome.restartedPids ? { restartedPids: desktopOutcome.restartedPids } : {}),
      steps,
    };
  } catch (err) {
    const failureMsg = err instanceof Error ? err.message : String(err);
    if (!hadExistingTarget || !fsOps.existsSync(prevAppPath)) {
      return baseFail(failureMsg, { rollbackOk: false, activeVersion: null, removedDuplicates, rollbackError: "无可用的 .prev 备份包可回退" });
    }
    try {
      let rollbackTargetVersion = backendFrom ?? previousVersion;
      if (!rollbackTargetVersion && opts.dataDir) {
        try {
          rollbackTargetVersion = opts.readUpgradeStateImpl
            ? opts.readUpgradeStateImpl(opts.dataDir).activeVersion
            : readUpgradeState(opts.dataDir).activeVersion;
        } catch (stateErr) {
          console.warn("[mac-updater] 回退前读取 versions/state.json 失败:", stateErr);
        }
      }
      if (opts.dataDir && rollbackTargetVersion) {
        assertDowngradeDataCompatible({ targetVersion: rollbackTargetVersion, dataDir: opts.dataDir });
      }
      await opts.onStep?.("rollback", `回退至 ${prevAppPath}`);
      const failedPath = `${targetAppPath}.failed`;
      if (fsOps.existsSync(failedPath)) fsOps.rmSync(failedPath, { recursive: true, force: true });
      if (fsOps.existsSync(targetAppPath)) fsOps.renameSync(targetAppPath, failedPath);
      fsOps.renameSync(prevAppPath, targetAppPath);
      desktopRestored = true;
      steps.push("rollback:prev-restored");
      if (fsOps.existsSync(failedPath)) fsOps.rmSync(failedPath, { recursive: true, force: true });
      await execFn(lsregisterPath, ["-f", targetAppPath], { timeoutMs: 15_000, allowNonZero: true });
      // The launcher refers to the last committed transition. Before apply
      // commits (or on a same-version refresh) it can undo an unrelated upgrade.
      if (backendApplied && opts.dataDir) {
        if (backendFrom === opts.targetVersion) throw Error("本次重装版本相同，无法确认后台已还原，未调用旧回退脚本");
        if (!backendFrom) throw Error("无法确认本轮切换前的后台版本，未执行回退");
        const rollbackLauncher = path.posix.join(opts.dataDir, "rollback-launcher.mjs");
        if (!fsOps.existsSync(rollbackLauncher)) throw Error(`缺少后台回退脚本 ${rollbackLauncher}`);
        const restored = await execFn(opts.nodeBin ?? process.execPath, [rollbackLauncher, "--reload"], { timeoutMs: 30_000 });
        if (restored.exitCode !== 0) throw Error(`后台回退失败 (${restored.exitCode}) ${restored.stderr}`);
        steps.push("rollback-launcher:--reload");
      }
      if (restarting && opts.dataDir) {
        if (!backendFrom) throw Error("无法核验回退后的后台版本");
        await pollMacHealth({
          healthUrl, targetVersion: backendFrom,
          timeoutMs: opts.timeoutMs ?? 30_000, pollIntervalMs: opts.pollIntervalMs ?? 500,
          fetchFn, sleepFn, nowFn,
        });
        steps.push(`rollback:health:ok:${backendFrom}`);
      }
      return baseFail(failureMsg, {
        rolledBack: true, rollbackOk: true, desktopRestored, removedDuplicates, activeVersion: backendFrom,
        desktopDetail: restarting ? "Mac 应用已还原" : "Mac 应用已还原，后台未切换",
      });
    } catch (rbErr) {
      return baseFail(failureMsg, {
        rollbackOk: false, activeVersion: null, removedDuplicates, desktopRestored,
        rollbackError: rbErr instanceof Error ? rbErr.message : String(rbErr),
      });
    }
  }
}
