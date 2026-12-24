import { execFile, spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { assertDowngradeDataCompatible } from "../../shared/downgradeDataGuard";
import { applyVersion, readUpgradeState } from "../../shared/selfUpgrade";
import {
  findMissingRequiredBundlesInDir,
  inspectStagedVersionAgainstCandidate,
  isModernWorkerRequiredVersion,
} from "../../shared/stagedVersionCheck";
import { resolveUserEnvConfig } from "../userEnvConfig";

const execFileAsync = promisify(execFile);

export const WSL_ALLOWED_SERVICES = new Set([
  "syn-account-gateway.service",
  "syn-kernel.service",
  "syn-bridge.service",
]);

export const WSL_DEFAULT_RESTART_SERVICES = [
  "syn-account-gateway.service",
  "syn-kernel.service",
] as const;

const FORBIDDEN_TARGET_RE = /poracode|clash|agy-entry-guard/i;
function matchesForbiddenWslTarget(text: string, dataDir?: string): boolean {
  if (FORBIDDEN_TARGET_RE.test(text)) return true;
  if (!dataDir) return false;
  const ops = resolveUserEnvConfig(dataDir).ops;
  const lower = text.toLowerCase();
  return [...ops.protectedServices, ...ops.protectedPaths].some((entry) => {
    const trimmed = entry.trim().toLowerCase();
    return Boolean(trimmed) && lower.includes(trimmed);
  });
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type SpawnDetachedFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => { pid?: number; unref(): void; once(event: "spawn" | "error", listener: (...a: unknown[]) => void): unknown };

export interface WslDetachedLaunchOptions {
  jobId: string;
  nodePath: string;
  updaterScriptPath: string;
  jobFile: string;
  extraArgs?: string[];
  spawnImpl?: SpawnDetachedFn;
}

export interface WslDetachedLaunchResult {
  unitName: string;
  command: string;
  args: string[];
  pid?: number;
}

export interface WslSwitchOptions {
  dataDir: string;
  targetVersion: string;
  previousVersion?: string | null;
  candidateDir?: string;
  updateServiceFiles?: boolean;
  nodeBin?: string;
  healthUrl?: string;
  services?: readonly string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  execFileImpl?: ExecFileFn;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  fileExistsImpl?: (filePath: string) => boolean;
  applyVersionImpl?: typeof applyVersion;
  readUpgradeStateImpl?: (dataDir: string) => { activeVersion: string | null; previousVersion?: string | null };
  beforeSwitch?: () => Promise<void>;
  onStep?: (step: string, detail?: string) => void | Promise<void>;
}

export interface WslSwitchResult {
  ok: boolean;
  rolledBack: boolean;
  rollbackOk?: boolean;
  targetVersion: string;
  previousVersion: string | null;
  activeVersion: string | null;
  health?: { ok: boolean; version?: string };
  steps: string[];
  error?: string;
  rollbackError?: string;
}

export function sanitizeSystemdUnitSuffix(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "job").slice(0, 64);
}

export function assertAllowedWslService(serviceName: string, dataDir?: string): void {
  if (matchesForbiddenWslTarget(serviceName, dataDir) || !WSL_ALLOWED_SERVICES.has(serviceName)) {
    throw new Error(`禁止操作非 Syn 白名单服务: ${serviceName}`);
  }
}

export function assertSafeWslPath(targetPath: string, label: string, dataDir?: string): string {
  if (!targetPath || !path.isAbsolute(targetPath) || /[\0\r\n]/.test(targetPath)) {
    throw new Error(`${label} 必须为合法绝对路径: ${targetPath}`);
  }
  if (matchesForbiddenWslTarget(targetPath, dataDir)) {
    throw new Error(`${label} 禁止指向受保护宿主或外部服务路径: ${targetPath}`);
  }
  return path.resolve(targetPath);
}

export function buildWslSystemdRunArgs(opts: {
  jobId: string;
  nodePath: string;
  updaterScriptPath: string;
  jobFile: string;
  extraArgs?: string[];
}): { unitName: string; args: string[] } {
  const nodePath = assertSafeWslPath(opts.nodePath, "nodePath");
  const updaterScriptPath = assertSafeWslPath(opts.updaterScriptPath, "updaterScriptPath");
  const jobFile = assertSafeWslPath(opts.jobFile, "jobFile");
  const unitName = `syn-updater-${sanitizeSystemdUnitSuffix(opts.jobId)}`;
  const args = [
    "--user",
    `--unit=${unitName}`,
    "--collect",
    "--property=Type=oneshot",
    "--property=KillMode=process",
    "--",
    nodePath,
    updaterScriptPath,
    "--job-file",
    jobFile,
    ...(opts.extraArgs ?? []),
  ];
  return { unitName, args };
}

export async function launchWslDetachedUpdater(
  opts: WslDetachedLaunchOptions,
): Promise<WslDetachedLaunchResult> {
  const { unitName, args } = buildWslSystemdRunArgs(opts);
  const spawnFn = opts.spawnImpl ?? ((cmd, cmdArgs, spawnOpts) => spawn(cmd, cmdArgs, spawnOpts));
  const child = spawnFn("systemd-run", args, {
    detached: true,
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
  child.unref();
  return { unitName, command: "systemd-run", args, pid: child.pid };
}

async function defaultExecFile(
  file: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, args, {
    encoding: "utf8",
    timeout: options?.timeoutMs ?? 20_000,
    env: options?.env ?? process.env,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

async function pollKernelHealth(opts: {
  healthUrl: string;
  targetVersion: string;
  timeoutMs: number;
  pollIntervalMs: number;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  nowImpl: () => number;
}): Promise<{ ok: boolean; version?: string }> {
  const deadline = opts.nowImpl() + opts.timeoutMs;
  let lastError = "未收到健康响应";
  while (opts.nowImpl() <= deadline) {
    try {
      const remaining = Math.max(200, Math.min(3000, deadline - opts.nowImpl() + 200));
      const response = await opts.fetchImpl(opts.healthUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(remaining),
      });
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown; version?: unknown };
        if (body?.ok === true && body?.version === opts.targetVersion) {
          return { ok: true, version: String(body.version) };
        }
        lastError = `健康接口返回 version=${String(body?.version ?? "unknown")}，期望 ${opts.targetVersion}`;
      } else {
        lastError = `健康接口返回 HTTP ${response.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (opts.nowImpl() >= deadline) break;
    await opts.sleepImpl(opts.pollIntervalMs);
  }
  throw new Error(`WSL 升级探活超时或版本不符 (${opts.timeoutMs}ms): ${lastError}`);
}

export async function runWslDetachedSwitch(opts: WslSwitchOptions): Promise<WslSwitchResult> {
  const rawDataDir = assertSafeWslPath(opts.dataDir, "dataDir");
  const dataDir = assertSafeWslPath(rawDataDir, "dataDir", rawDataDir);
  const services = [...(opts.services ?? WSL_DEFAULT_RESTART_SERVICES)];
  for (const svc of services) assertAllowedWslService(svc, dataDir);

  const execFn = opts.execFileImpl ?? defaultExecFile;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const sleepFn = opts.sleepImpl ?? ((ms: number) => delay(ms));
  const nowFn = opts.nowImpl ?? (() => Date.now());
  const fileExists = opts.fileExistsImpl ?? ((p: string) => fs.existsSync(p));
  const applyFn = opts.applyVersionImpl ?? applyVersion;
  const readStateFn = opts.readUpgradeStateImpl ?? ((d: string) => readUpgradeState(d));
  const nodeBin = opts.nodeBin ?? process.execPath;
  const healthUrl = opts.healthUrl ?? "http://127.0.0.1:18940/api/health";
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 500;
  let previousVersion = opts.previousVersion ?? null;
  const steps: string[] = [];

  const stagedVersionDir = path.join(dataDir, "versions", opts.targetVersion);
  let activeVersion: string | null = null;
  let statePreviousVersion: string | null = null;
  try {
    const st = readStateFn(dataDir);
    activeVersion = st.activeVersion;
    statePreviousVersion = st.previousVersion ?? null;
  } catch (err) {
    console.warn("[wsl-updater] 读取 versions/state.json 失败，将按未激活处理:", err);
  }
  try {
    assertDowngradeDataCompatible({ targetVersion: opts.targetVersion, dataDir });
  } catch (dgErr) {
    return {
      ok: false,
      rolledBack: false,
      targetVersion: opts.targetVersion,
      previousVersion,
      activeVersion,
      steps,
      error: dgErr instanceof Error ? dgErr.message : String(dgErr),
    };
  }
  const stagedExists = fileExists(stagedVersionDir);
  const candidateDir = opts.candidateDir ? assertSafeWslPath(opts.candidateDir, "candidateDir", dataDir) : undefined;
  const hasDistinctCandidate = Boolean(candidateDir && path.resolve(candidateDir) !== path.resolve(stagedVersionDir));
  let sourceDir = !stagedExists && hasDistinctCandidate ? candidateDir : undefined;
  let overwriteStaged = false;
  const requireModernWorker = isModernWorkerRequiredVersion(opts.targetVersion);

  if (stagedExists && hasDistinctCandidate && candidateDir) {
    const check = inspectStagedVersionAgainstCandidate({
      dataDir,
      version: opts.targetVersion,
      candidateDir,
      platform: process.platform,
      ...(opts.readUpgradeStateImpl
        ? { stateOverride: { activeVersion, previousVersion: statePreviousVersion ?? previousVersion } }
        : {}),
    });
    if (!check.ok) {
      if (check.candidateMissingFiles.length > 0) {
        return {
          ok: false,
          rolledBack: false,
          targetVersion: opts.targetVersion,
          previousVersion,
          activeVersion,
          steps,
          error: `拒绝切换至 ${opts.targetVersion}：候选目录缺少必需产物 (${check.candidateMissingFiles.join("、")})，且已暂存目录不完整：${check.reasons.join("；")}`,
        };
      }
      const protectedByOption = Boolean(previousVersion && previousVersion === opts.targetVersion);
      if (!check.canOverwrite || protectedByOption) {
        const whyProtected =
          check.protected || protectedByOption ? "该目录为当前活跃或回退保护版本" : "未登记活跃版本，禁止覆盖";
        return {
          ok: false,
          rolledBack: false,
          targetVersion: opts.targetVersion,
          previousVersion,
          activeVersion,
          steps,
          error: `拒绝复用不完整或摘要失配的已暂存目录 versions/${opts.targetVersion}（${whyProtected}）：${check.reasons.join("；")}`,
        };
      }
      sourceDir = candidateDir;
      overwriteStaged = true;
      steps.push(`restage:${opts.targetVersion}`);
    }
  } else if (stagedExists && requireModernWorker) {
    const check = inspectStagedVersionAgainstCandidate({
      dataDir,
      version: opts.targetVersion,
      platform: process.platform,
      ...(opts.readUpgradeStateImpl
        ? { stateOverride: { activeVersion, previousVersion: statePreviousVersion ?? previousVersion } }
        : {}),
    });
    if (!check.ok) {
      return {
        ok: false,
        rolledBack: false,
        targetVersion: opts.targetVersion,
        previousVersion,
        activeVersion,
        steps,
        error: `拒绝切换至 ${opts.targetVersion}：已暂存目录缺少必需产物且无完整候选来源可重新暂存：${check.reasons.join("；")}`,
      };
    }
  } else if (!stagedExists && sourceDir && requireModernWorker) {
    const missing = findMissingRequiredBundlesInDir(sourceDir, opts.targetVersion);
    if (missing.length > 0) {
      return {
        ok: false,
        rolledBack: false,
        targetVersion: opts.targetVersion,
        previousVersion,
        activeVersion,
        steps,
        error: `拒绝切换至 ${opts.targetVersion}：候选目录缺少必需产物 (${missing.join("、")})`,
      };
    }
  } else if (!stagedExists && !sourceDir && requireModernWorker) {
    return {
      ok: false,
      rolledBack: false,
      targetVersion: opts.targetVersion,
      previousVersion,
      activeVersion,
      steps,
      error: `拒绝切换至 ${opts.targetVersion}：缺少已暂存目录与完整候选来源（目标版本 >=0.3.8 强制要求 codemode-worker.mjs）`,
    };
  }
  const needsApply = Boolean(sourceDir) || (stagedExists && activeVersion !== opts.targetVersion);

  await opts.beforeSwitch?.();
  // The data schema can change during the idle wait.
  if (opts.beforeSwitch) assertDowngradeDataCompatible({ targetVersion: opts.targetVersion, dataDir });
  if (needsApply) {
    try {
      await opts.onStep?.(
        overwriteStaged ? "restage-version" : "apply-version",
        overwriteStaged
          ? `检测到已暂存版本 ${opts.targetVersion} 不完整，重新暂存并应用`
          : `应用版本 ${opts.targetVersion}`,
      );
      const applied = await applyFn({
        dataDir,
        version: opts.targetVersion,
        ...(sourceDir ? { sourceDir } : {}),
        ...(overwriteStaged ? { overwrite: true } : {}),
        updateServiceFiles: opts.updateServiceFiles ?? true,
        nodeBin,
      });
      const transition = applied.state?.history.at(-1);
      if (transition) previousVersion = transition.fromVersion ?? null;
      steps.push(`applyVersion:${opts.targetVersion}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        rolledBack: false,
        targetVersion: opts.targetVersion,
        previousVersion,
        activeVersion: previousVersion,
        steps,
        error: msg,
      };
    }
  }

  try {
    await opts.onStep?.("daemon-reload", "systemctl --user daemon-reload");
    await execFn("systemctl", ["--user", "daemon-reload"], { timeoutMs: 15_000 });
    steps.push("systemctl:daemon-reload");

    for (const svc of services) {
      await opts.onStep?.("restart-service", `systemctl --user restart ${svc}`);
      await execFn("systemctl", ["--user", "restart", svc], { timeoutMs: 120_000 });
      steps.push(`systemctl:restart:${svc}`);
    }

    await opts.onStep?.("health-probe", `轮询 ${healthUrl} 核验 ${opts.targetVersion}`);
    const health = await pollKernelHealth({
      healthUrl,
      targetVersion: opts.targetVersion,
      timeoutMs,
      pollIntervalMs,
      fetchImpl: fetchFn,
      sleepImpl: sleepFn,
      nowImpl: nowFn,
    });
    steps.push(`health:ok:${opts.targetVersion}`);

    return {
      ok: true,
      rolledBack: false,
      targetVersion: opts.targetVersion,
      previousVersion,
      activeVersion: opts.targetVersion,
      health,
      steps,
    };
  } catch (err) {
    const failureMsg = err instanceof Error ? err.message : String(err);
    if (!needsApply || !previousVersion || previousVersion === opts.targetVersion) {
      return {
        ok: false, rolledBack: false, rollbackOk: false,
        targetVersion: opts.targetVersion, previousVersion, activeVersion: null, steps, error: failureMsg,
        rollbackError: "未确认本轮发生后台版本变化，未调用上一次的回退脚本",
      };
    }
    const rollbackLauncher = path.join(dataDir, "rollback-launcher.mjs");
    try {
      assertDowngradeDataCompatible({ targetVersion: previousVersion, dataDir });
      await opts.onStep?.("rollback", `触发自动回滚: ${rollbackLauncher}`);
      if (!fileExists(rollbackLauncher)) {
        return {
          ok: false,
          rolledBack: false,
          rollbackOk: false,
          targetVersion: opts.targetVersion,
          previousVersion,
          activeVersion: null,
          steps,
          error: failureMsg,
          rollbackError: `缺少回滚脚本: ${rollbackLauncher}`,
        };
      }
      await execFn(nodeBin, [rollbackLauncher, "--reload"], { timeoutMs: 30_000 });
      steps.push("rollback-launcher:--reload");
      await pollKernelHealth({
        healthUrl, targetVersion: previousVersion, timeoutMs, pollIntervalMs,
        fetchImpl: fetchFn, sleepImpl: sleepFn, nowImpl: nowFn,
      });
      steps.push(`rollback:health:ok:${previousVersion}`);
      return {
        ok: false,
        rolledBack: true,
        rollbackOk: true,
        targetVersion: opts.targetVersion,
        previousVersion,
        activeVersion: previousVersion,
        steps,
        error: failureMsg,
      };
    } catch (rbErr) {
      const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
      return {
        ok: false,
        rolledBack: false,
        rollbackOk: false,
        targetVersion: opts.targetVersion,
        previousVersion,
        activeVersion: null,
        steps,
        error: failureMsg,
        rollbackError: rbMsg,
      };
    }
  }
}
